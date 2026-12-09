import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createObjectArchive,
  objectArchiveDigest,
  objectArchivePath,
  verifyObjectArchive,
} from '../sweep-object-archive.js';
import { isCoarsePayload, snapshotPayload, snapshotPayloadCoarse } from '../sweep-payload.js';
import { repoIdentity } from '../sweep-repo-identity.js';
import { ScanBudget } from '../manifest.js';
import { executeRestore, planRestore, type RestoreDecision } from '../sweep-restore.js';
import { restoreJournalStore, type RestoreJournalStore } from '../sweep-restore-journal.js';
import {
  addToTrashBatch,
  createTrashBatch,
  type TrashBatch,
  type TrashBatchItem,
} from '../sweep-trash.js';

// Fixtures live in the task checkout so evidence stays inspectable, never in real HOME or /tmp.
// 通过的用例在 afterEach 里删除自己的目录；失败的保留现场供排查。
const FIXTURES = resolve('.scratch/fix-mr6/engine');
/** 每个用例创建过的 fixture；afterEach 负责回收。 */
const created: string[] = [];
function fixture(): string {
  mkdirSync(FIXTURES, { recursive: true, mode: 0o700 });
  const path = mkdtempSync(join(FIXTURES, 'case-'));
  created.push(path);
  mkdirSync(join(path, 'home'), { mode: 0o700 });
  mkdirSync(join(path, 'tmp'), { mode: 0o700 });
  writeFileSync(join(path, 'gitconfig'), '', { mode: 0o600 });
  return path;
}

/**
 * 递归删除 fixture。部分用例会把目录改成只读来测边界，`rmSync` 直接删不掉，
 * 所以先自底向上把权限放开。
 */
function removeFixture(path: string): void {
  if (resolve(path) === FIXTURES || !resolve(path).startsWith(`${FIXTURES}/`))
    throw new Error(`拒绝清理 engine 命名空间之外的路径：${path}`);
  const open = (dir: string): void => {
    try {
      chmodSync(dir, 0o700);
    } catch {
      /* 已可写或已消失 */
    }
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const child = join(dir, name);
      let stat;
      try {
        stat = lstatSync(child);
      } catch {
        continue;
      }
      // 不跟随符号链接：fixture 里有指向外部目录的链接，删链接本身即可。
      if (stat.isDirectory()) open(child);
    }
  };
  open(path);
  rmSync(path, { recursive: true, force: true, maxRetries: 3 });
}

beforeEach(() => {
  const environment = fixture();
  vi.stubEnv('HOME', join(environment, 'home'));
  vi.stubEnv('TMPDIR', join(environment, 'tmp'));
  vi.stubEnv('XDG_CONFIG_HOME', join(environment, 'home', 'config'));
  vi.stubEnv('XDG_DATA_HOME', join(environment, 'home', 'data'));
  vi.stubEnv('XDG_STATE_HOME', join(environment, 'home', 'state'));
  vi.stubEnv('GIT_CONFIG_GLOBAL', join(environment, 'gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
});
afterEach(context => {
  vi.unstubAllEnvs();
  const failed = context.task.result?.state === 'fail';
  for (const path of created.splice(0)) {
    // 失败用例保留现场：这些 fixture 就是为了能事后复现问题。
    if (failed) continue;
    removeFixture(path);
  }
});

function git(root: string, cwd: string, args: string[]): string {
  // Resolve before Git deletion/prune/gc or any mutation: never operate outside this fixture.
  if (
    !resolve(root).startsWith(`${FIXTURES}/`) ||
    (resolve(cwd) !== resolve(root) && !resolve(cwd).startsWith(`${resolve(root)}/`))
  )
    throw new Error('Git fixture path is outside the exclusive engine namespace');
  const result = spawnSync(
    'git',
    ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args],
    {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: join(root, 'home'),
        TMPDIR: join(root, 'tmp'),
        GIT_CONFIG_GLOBAL: join(root, 'gitconfig'),
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0',
      },
    },
  );
  if (result.status !== 0 || result.error)
    throw new Error(
      `git ${args.join(' ')} exit=${result.status}: ${result.stderr || result.error}`,
    );
  return result.stdout.trim();
}
function batch(root: string): TrashBatch {
  const trash = join(root, 'Trash');
  return createTrashBatch({
    location: {
      kind: 'freedesktop',
      filesDir: join(trash, 'files'),
      infoDir: join(trash, 'info'),
      home: true,
    },
    roots: [root],
    now: Date.now(),
  });
}
function store(root: string, value: TrashBatch): RestoreJournalStore {
  const actual = restoreJournalStore(join(root, 'state'), value.manifest.batchId);
  actual.beginGuard(Date.now());
  return actual;
}
function execute(
  root: string,
  value: TrashBatch,
  actual: RestoreJournalStore,
  decision: RestoreDecision = { action: 'restore' },
) {
  const plan = planRestore(value, { roots: [root], store: actual });
  return executeRestore({
    batch: value,
    plan,
    store: actual,
    decisions: new Map(plan.items.map(item => [item.itemId, decision])),
    now: Date.now(),
  });
}
function artifact(kind: 'file' | 'directory' | 'symlink' = 'directory') {
  const root = fixture();
  const value = batch(root);
  const target = join(root, 'output');
  if (kind === 'file') {
    writeFileSync(target, 'cache bytes\n');
    chmodSync(target, 0o640);
  } else if (kind === 'symlink') symlinkSync('relative-target', target);
  else {
    mkdirSync(target);
    mkdirSync(join(target, 'nested'));
    writeFileSync(join(target, 'a.txt'), 'old a\n');
    writeFileSync(join(target, 'nested', 'b.txt'), 'old b\n');
    // Nested repositories are user data, including their .git directory.
    mkdirSync(join(target, 'nested', '.git'));
    writeFileSync(join(target, 'nested', '.git', 'config'), 'nested repo\n');
  }
  const item = addToTrashBatch(value, target, { originalPath: target, kind: 'artifact' });
  return { root, value, target, item, actual: store(root, value) };
}
function worktree(archive = false) {
  const root = fixture();
  const primary = join(root, 'primary');
  mkdirSync(primary);
  git(root, primary, ['init', '-q', '--initial-branch=main']);
  git(root, primary, ['config', 'user.email', 'fixture@example.invalid']);
  git(root, primary, ['config', 'user.name', 'fixture']);
  writeFileSync(join(primary, 'a.txt'), 'tracked a\n');
  git(root, primary, ['add', 'a.txt']);
  git(root, primary, ['commit', '-qm', 'initial']);
  let oid = git(root, primary, ['rev-parse', 'HEAD']);
  git(root, primary, ['branch', 'feature']);
  const target = join(root, 'wt');
  git(root, primary, ['worktree', 'add', '-q', target, 'feature']);
  if (archive) {
    writeFileSync(join(target, 'local-only.txt'), 'unreachable after branch removal\n');
    git(root, target, ['add', 'local-only.txt']);
    git(root, target, ['commit', '-qm', 'branch-only commit']);
    oid = git(root, target, ['rev-parse', 'HEAD']);
  }
  const value = batch(root);
  const meta: Omit<TrashBatchItem, 'name'> = {
    kind: 'worktree',
    originalPath: target,
    primary,
    branch: 'feature',
    originalOid: oid,
    commonIdentity: repoIdentity(primary, new ScanBudget())!,
  };
  if (archive) {
    mkdirSync(join(value.filesDir, '.gwm-objects'), { mode: 0o700 });
    const relative = objectArchivePath('wt');
    const saved = createObjectArchive({
      worktree: target,
      oid,
      destination: join(value.filesDir, relative),
      scratch: join(root, 'bundle-proof'),
    });
    meta.objectArchive = relative;
    meta.objectArchiveDigest = saved.digest;
    meta.objectArchiveBytes = saved.bytes;
  }
  const item = addToTrashBatch(value, target, meta);
  git(root, primary, ['worktree', 'prune']);
  return { root, value, target, item, primary, oid, actual: store(root, value) };
}
function failAfterRecordedTarget(
  actual: RestoreJournalStore,
  phase: 'payload_ready' | 'registered',
): RestoreJournalStore {
  let fired = false;
  return {
    ...actual,
    write(journal) {
      actual.write(journal);
      if (
        !fired &&
        journal.items.some(
          item =>
            item.phase === phase &&
            item.targetIdentity &&
            (phase !== 'registered' || item.adminIdentity),
        )
      ) {
        fired = true;
        throw Object.assign(new Error('injected durable journal return EIO'), { code: 'EIO' });
      }
    },
  };
}

describe('restore source kinds and durable real-journal resumes', () => {
  it.each(['file', 'directory', 'symlink'] as const)(
    'restores a real stored %s root without creating a file-shaped directory',
    kind => {
      const { root, value, target, item, actual } = artifact(kind);
      const before = item.payloadSnapshot!;
      expect(planRestore(value, { roots: [root], store: actual }).items[0]?.verdict).toBe('ready');
      const outcome = execute(root, value, actual);
      expect(outcome.results[0]).toMatchObject({
        outcome: 'restored',
        backupReleased: false,
        phase: 'committed',
      });
      // 产物用粗粒度证据：用同一算法重算目标摘要。
      expect(
        isCoarsePayload(before)
          ? snapshotPayloadCoarse(target).digest
          : snapshotPayload(target).digest,
      ).toBe(before.digest);
      expect(lstatSync(join(value.filesDir, item.name), { throwIfNoEntry: false })).toBeDefined();
      if (kind === 'file') expect(lstatSync(target).isFile()).toBe(true);
      if (kind === 'symlink') expect(readlinkSync(target)).toBe('relative-target');
      const repeat = planRestore(value, { roots: [root], store: actual });
      expect(repeat.items[0]).toMatchObject({
        verdict: 'ready',
        resume: true,
        payloadDigest: before.digest,
      });
      expect(execute(root, value, actual).results[0]?.reason).toBe('already_restored_retained');
    },
  );

  it('actual execute failure writes identity/digest/mode then plans READY resume and completes', () => {
    const { root, value, target, item, actual } = artifact();
    const first = execute(root, value, failAfterRecordedTarget(actual, 'payload_ready'));
    expect(first.results[0]?.outcome).toBe('failed');
    expect(actual.read()?.items[0]).toMatchObject({
      phase: 'failed',
      lastSafePhase: 'payload_ready',
      sourceDigest: item.payloadSnapshot!.digest,
      restoreMode: 'branch',
      originalPath: target,
    });
    const resumed = planRestore(value, { roots: [root], store: actual });
    expect(resumed.items[0]).toMatchObject({ verdict: 'ready', resume: true });
    const operation = actual.read()!.operationId;
    expect(execute(root, value, actual).results[0]?.outcome).toBe('restored');
    expect(readFileSync(join(target, 'nested', '.git', 'config'), 'utf8')).toBe('nested repo\n');
    expect(actual.read()?.operationId).toBe(operation);
    expect(existsSync(join(value.filesDir, item.name))).toBe(true);
  });

  it('real registered worktree failure resumes only with admin/common/HEAD/mode binding', () => {
    const { root, value, target, primary, actual } = worktree();
    const first = execute(root, value, failAfterRecordedTarget(actual, 'registered'));
    expect(first.results[0]?.outcome).toBe('failed');
    expect(actual.read()?.items[0]).toMatchObject({
      phase: 'failed',
      lastSafePhase: 'registered',
      restoreMode: 'branch',
    });
    expect(planRestore(value, { roots: [root], store: actual }).items[0]).toMatchObject({
      verdict: 'ready',
      resume: true,
    });
    expect(execute(root, value, actual).results[0]?.outcome).toBe('restored');
    expect(git(root, target, ['symbolic-ref', '--short', 'HEAD'])).toBe('feature');
    expect(git(root, primary, ['worktree', 'list', '--porcelain'])).toContain(`worktree ${target}`);
  });

  it('a commit journal write failure retains target/backup and records verified as last safe phase', () => {
    const { root, value, target, item, actual } = artifact('file');
    let fired = false;
    const injecting: RestoreJournalStore = {
      ...actual,
      write(journal) {
        actual.write(journal);
        if (!fired && journal.items.some(item => item.phase === 'committed')) {
          fired = true;
          throw new Error('commit durable return EIO');
        }
      },
    };
    expect(execute(root, value, injecting).results[0]?.outcome).toBe('failed');
    expect(actual.read()?.items[0]).toMatchObject({ phase: 'failed', lastSafePhase: 'verified' });
    expect(readFileSync(target, 'utf8')).toBe('cache bytes\n');
    expect(existsSync(join(value.filesDir, item.name))).toBe(true);
    expect(planRestore(value, { roots: [root], store: actual }).items[0]).toMatchObject({
      verdict: 'ready',
      resume: true,
    });
    expect(execute(root, value, actual).results[0]?.outcome).toBe('restored');
  });

  it('single-item execute calls preserve earlier item journal history', () => {
    const { root, value, actual } = artifact('file');
    const second = join(root, 'second');
    writeFileSync(second, 'second bytes\n');
    addToTrashBatch(value, second, { originalPath: second, kind: 'artifact' });
    const op = actual.guardOperationId();
    for (const entry of value.manifest.items) {
      const plan = planRestore(value, { roots: [root], store: actual, item: entry.name });
      const outcome = executeRestore({
        batch: value,
        plan,
        store: actual,
        decisions: new Map([[entry.name, { action: 'restore' }]]),
        now: Date.now(),
      });
      expect(outcome.results[0]?.outcome).toBe('restored');
    }
    expect(actual.read()?.operationId).toBe(op);
    expect(actual.read()?.items).toHaveLength(2);
    expect(actual.read()?.items.every(item => item.phase === 'committed')).toBe(true);
  });

  it('does not infer ownership from inode if sourceDigest or originalPath binding is missing', () => {
    const { root, value, target, actual } = artifact();
    execute(root, value, failAfterRecordedTarget(actual, 'payload_ready'));
    const journal = actual.read()!;
    delete journal.items[0]!.sourceDigest;
    actual.write(journal);
    expect(planRestore(value, { roots: [root], store: actual }).items[0]?.verdict).toBe(
      'needs_decision',
    );
    expect(execute(root, value, actual).results[0]).toMatchObject({
      outcome: 'skipped',
      reason: 'needs_decision',
    });
    expect(existsSync(target)).toBe(true);
  });
});

describe('no destructive failure cleanup and explicit branch/detached choices', () => {
  it('concurrent user content after registration is retained with target and backup', () => {
    const { root, value, target, item, primary, actual } = worktree();
    let changed = false;
    const injecting: RestoreJournalStore = {
      ...actual,
      write(journal) {
        actual.write(journal);
        if (
          !changed &&
          journal.items.some(item => item.phase === 'registered' && item.adminIdentity)
        ) {
          changed = true;
          writeFileSync(join(target, '.env.local'), 'UNIQUE USER DATA\n');
        }
      },
    };
    const outcome = execute(root, value, injecting);
    expect(outcome.results[0]?.outcome).toBe('failed');
    expect(readFileSync(join(target, '.env.local'), 'utf8')).toBe('UNIQUE USER DATA\n');
    expect(existsSync(join(value.filesDir, item.name, 'a.txt'))).toBe(true);
    expect(git(root, primary, ['worktree', 'list', '--porcelain'])).toContain(`worktree ${target}`);
    expect(actual.read()?.items[0]).toMatchObject({ phase: 'failed', lastSafePhase: 'registered' });
    expect(planRestore(value, { roots: [root], store: actual }).items[0]?.verdict).toBe(
      'needs_decision',
    );
    expect(execute(root, value, actual).results[0]?.reason).toBe('needs_decision');
    expect(readFileSync(join(target, '.env.local'), 'utf8')).toBe('UNIQUE USER DATA\n');
  });

  it('normal branch restore uses short name and verifies symbolic HEAD', () => {
    const { root, value, target, item, oid, actual } = worktree();
    expect(execute(root, value, actual).results[0]).toMatchObject({
      outcome: 'restored',
      registered: true,
      backupReleased: false,
    });
    expect(git(root, target, ['symbolic-ref', 'HEAD'])).toBe('refs/heads/feature');
    expect(git(root, target, ['rev-parse', 'HEAD'])).toBe(oid);
    expect(snapshotPayload(target, { skipRootGit: true }).digest).toBe(
      item.payloadSnapshot!.digest,
    );
  });

  it('replans an explicit suffix policy without reverting to the occupied original path', () => {
    const { root, value, target, item, actual } = artifact('file');
    writeFileSync(target, 'NEW USER CACHE\n');
    const plan = planRestore(value, { roots: [root], store: actual, onConflict: 'suffix' });
    expect(plan.items[0]?.verdict).toBe('ready');
    const restored = plan.items[0]!.targetPath;
    const outcome = executeRestore({
      batch: value,
      plan,
      store: actual,
      decisions: new Map([[item.name, { action: 'restore' }]]),
      now: Date.now(),
    });
    expect(outcome.results[0]?.outcome).toBe('restored');
    expect(readFileSync(restored, 'utf8')).toBe('cache bytes\n');
    expect(readFileSync(target, 'utf8')).toBe('NEW USER CACHE\n');
  });

  it('preserves a live historical target binding instead of overwriting it with a new attempt', () => {
    const { root, value, target, actual } = artifact();
    execute(root, value, failAfterRecordedTarget(actual, 'payload_ready'));
    writeFileSync(join(target, '.env.local'), 'unique\n');
    const alternative = join(root, 'alternative');
    const previous = actual.read()!;
    expect(
      execute(root, value, actual, { action: 'restore_to_new_path', path: alternative }).results[0]
        ?.reason,
    ).toBe('needs_decision');
    expect(existsSync(alternative)).toBe(false);
    expect(actual.read()).toEqual(previous);
    expect(readFileSync(join(target, '.env.local'), 'utf8')).toBe('unique\n');
  });

  it.each([
    'restoreMode',
    'sourceDigest',
    'adminIdentity',
    'targetIdentity',
    'originalPath',
  ] as const)('refuses resume when %s does not bind a real registered attempt', field => {
    const { root, value, actual } = worktree();
    execute(root, value, failAfterRecordedTarget(actual, 'registered'));
    const journal = actual.read()!;
    const entry = journal.items[0]!;
    if (field === 'restoreMode') entry.restoreMode = 'detached';
    else if (field === 'sourceDigest') entry.sourceDigest = 'f'.repeat(64);
    else if (field === 'originalPath') entry.originalPath = join(root, 'other-original');
    else entry[field] = '0:1';
    actual.write(journal);
    expect(planRestore(value, { roots: [root], store: actual }).items[0]?.verdict).toBe(
      'needs_decision',
    );
    expect(execute(root, value, actual).results[0]?.reason).toBe('needs_decision');
  });

  it('never read-tree overwrites new staged index contents on resume', () => {
    const { root, value, target, primary, oid, actual } = worktree();
    execute(root, value, failAfterRecordedTarget(actual, 'registered'));
    const foreign = join(root, 'unique-index-bytes');
    writeFileSync(foreign, 'UNIQUE STAGED BYTES\n');
    const blob = git(root, primary, ['hash-object', '-w', foreign]);
    git(root, target, ['read-tree', oid]);
    git(root, target, ['update-index', '--add', '--cacheinfo', '100644', blob, 'a.txt']);
    const before = git(root, target, ['ls-files', '--stage']);
    expect(planRestore(value, { roots: [root], store: actual }).items[0]?.verdict).toBe(
      'needs_decision',
    );
    expect(execute(root, value, actual).results[0]?.reason).toBe('needs_decision');
    expect(git(root, target, ['ls-files', '--stage'])).toBe(before);
  });

  it('occupied branch plus new path without explicit detached is skipped, never implicitly detached', () => {
    const { root, value, primary, oid, actual } = worktree();
    const holder = join(root, 'holder');
    git(root, primary, ['worktree', 'add', '-q', holder, 'feature']);
    const target = join(root, 'new-path');
    const before = git(root, primary, ['show-ref']);
    const result = execute(root, value, actual, { action: 'restore_to_new_path', path: target });
    expect(result.results[0]).toMatchObject({ outcome: 'skipped', reason: 'needs_decision' });
    expect(existsSync(target)).toBe(false);
    expect(git(root, primary, ['show-ref'])).toBe(before);
    expect(git(root, holder, ['rev-parse', 'HEAD'])).toBe(oid);
    expect(actual.read()?.items ?? []).toHaveLength(0);
    expect(
      execute(root, value, actual, { action: 'restore_detached', path: target }).results[0]
        ?.outcome,
    ).toBe('restored');
    expect(git(root, target, ['rev-parse', 'HEAD'])).toBe(oid);
    const symbolic = spawnSync('git', ['symbolic-ref', '-q', 'HEAD'], {
      cwd: target,
      encoding: 'utf8',
    });
    expect(symbolic.status).toBe(1);
    expect(git(root, holder, ['symbolic-ref', '--short', 'HEAD'])).toBe('feature');
  });

  it('branch tip drift is not solved by a new path unless detached is explicit', () => {
    const { root, value, primary, actual } = worktree();
    git(root, primary, ['checkout', '-q', 'feature']);
    writeFileSync(join(primary, 'a.txt'), 'new tip\n');
    git(root, primary, ['commit', '-qam', 'new tip']);
    git(root, primary, ['checkout', '-q', 'main']);
    const target = join(root, 'new-path');
    expect(
      execute(root, value, actual, { action: 'restore_to_new_path', path: target }).results[0]
        ?.reason,
    ).toBe('needs_decision');
    expect(existsSync(target)).toBe(false);
    expect(
      execute(root, value, actual, {
        action: 'restore_to_new_path',
        path: target,
        mode: 'detached',
      }).results[0]?.outcome,
    ).toBe('restored');
  });

  it('registration HEAD drift stops before read-tree and keeps the registration', () => {
    const { root, value, target, primary, item, actual } = worktree();
    writeFileSync(join(primary, 'a.txt'), 'second commit\n');
    git(root, primary, ['commit', '-qam', 'second']);
    const other = git(root, primary, ['rev-parse', 'HEAD']);
    let fired = false;
    const injecting: RestoreJournalStore = {
      ...actual,
      write(journal) {
        actual.write(journal);
        const registered = journal.items.find(item => item.phase === 'registered');
        if (!fired && registered?.adminPath) {
          fired = true;
          writeFileSync(join(registered.adminPath, 'HEAD'), `${other}\n`);
        }
      },
    };
    expect(execute(root, value, injecting).results[0]?.outcome).toBe('failed');
    expect(git(root, target, ['rev-parse', 'HEAD'])).toBe(other);
    expect(git(root, primary, ['worktree', 'list', '--porcelain'])).toContain(`worktree ${target}`);
    expect(existsSync(join(value.filesDir, item.name))).toBe(true);
    expect(planRestore(value, { roots: [root], store: actual }).items[0]?.verdict).toBe(
      'needs_decision',
    );
  });

  it('invalid API decisions and changed execution roots skip without touching refs', () => {
    const { root, value, target, primary, actual } = worktree();
    const before = git(root, primary, ['show-ref']);
    const invalid = {
      action: 'restore_to_new_path',
      path: target,
      mode: 'guess',
    } as unknown as RestoreDecision;
    expect(execute(root, value, actual, invalid).results[0]?.reason).toBe('needs_decision');
    const plan = planRestore(value, { roots: [root], store: actual });
    plan.roots = [join(root, 'home')];
    const outcome = executeRestore({
      batch: value,
      plan,
      store: actual,
      decisions: new Map([[plan.items[0]!.itemId, { action: 'restore' }]]),
      now: Date.now(),
    });
    expect(outcome.results[0]?.reason).toBe('needs_decision');
    expect(existsSync(target)).toBe(false);
    expect(git(root, primary, ['show-ref'])).toBe(before);
  });
});

describe('complete dry-run integrity and auxiliary namespace validation', () => {
  it('source changed after a ready plan is reverified before execute without touching target', () => {
    const { root, value, target, item, actual } = artifact('file');
    const plan = planRestore(value, { roots: [root], store: actual });
    writeFileSync(join(value.filesDir, item.name), 'new source after plan\n');
    const outcome = executeRestore({
      batch: value,
      plan,
      store: actual,
      decisions: new Map([[item.name, { action: 'restore' }]]),
      now: Date.now(),
    });
    expect(outcome.results[0]).toMatchObject({ outcome: 'skipped', reason: 'needs_decision' });
    expect(existsSync(target)).toBe(false);
    expect(actual.read()).toBeUndefined();
  });

  it('related unfinished batch target records block a new batch plan', () => {
    const { root, value, target, actual } = artifact();
    execute(root, value, failAfterRecordedTarget(actual, 'payload_ready'));
    const other = batch(root);
    const source = join(target, 'child');
    mkdirSync(source);
    writeFileSync(join(source, 'a'), 'a\n');
    addToTrashBatch(other, source, { kind: 'artifact', originalPath: source });
    const otherStore = store(root, other);
    expect(planRestore(other, { roots: [root], store: otherStore }).items[0]?.verdict).toBe(
      'blocked',
    );
    expect(actual.read()?.items[0]?.phase).toBe('failed');
    expect(existsSync(target)).toBe(true);
  });

  it('missing original OID uses verified bundle only after explicit detached decision', () => {
    const { root, value, primary, oid, item, actual } = worktree(true);
    git(root, primary, ['branch', '-D', 'feature']);
    git(root, primary, ['reflog', 'expire', '--expire=now', '--all']);
    git(root, primary, ['gc', '--prune=now']);
    const absent = spawnSync('git', ['cat-file', '-e', `${oid}^{commit}`], {
      cwd: primary,
      encoding: 'utf8',
    });
    expect(absent.status).toBe(128);
    expect(planRestore(value, { roots: [root], store: actual }).items[0]?.verdict).toBe(
      'needs_decision',
    );
    const target = join(root, 'detached-target');
    expect(
      execute(root, value, actual, { action: 'restore_to_new_path', path: target }).results[0]
        ?.reason,
    ).toBe('needs_decision');
    expect(existsSync(target)).toBe(false);
    expect(
      execute(root, value, actual, { action: 'restore_detached', path: target }).results[0]
        ?.outcome,
    ).toBe('restored');
    expect(git(root, target, ['rev-parse', 'HEAD'])).toBe(oid);
    expect(readFileSync(join(target, 'local-only.txt'), 'utf8')).toBe(
      'unreachable after branch removal\n',
    );
    expect(existsSync(join(value.filesDir, item.name))).toBe(true);
    expect(readdirSync(actual.dir).some(name => name.startsWith('.objects-'))).toBe(true);
  });

  it('snapshot content corruption blocks plan without creating target or changing journal', () => {
    const { root, value, target, item, actual } = artifact('file');
    writeFileSync(join(value.filesDir, item.name), 'tampered\n');
    const plan = planRestore(value, { roots: [root], store: actual });
    expect(plan.items[0]).toMatchObject({ verdict: 'blocked', problems: ['payload_changed'] });
    expect(existsSync(target)).toBe(false);
    expect(actual.read()).toBeUndefined();
  });

  it('artifact cannot smuggle an out-of-batch adminArchive deletion path', () => {
    const { root, value, item, actual } = artifact();
    const unrelated = join(root, 'unrelated');
    mkdirSync(unrelated);
    writeFileSync(join(unrelated, 'unique'), 'unique\n');
    item.adminArchive = '../../../unrelated';
    expect(planRestore(value, { roots: [root], store: actual }).items[0]?.verdict).toBe('blocked');
    expect(execute(root, value, actual).results[0]?.outcome).toBe('skipped');
    expect(readFileSync(join(unrelated, 'unique'), 'utf8')).toBe('unique\n');
  });

  it('worktree auxiliary paths must be item-bound and symlink-free', () => {
    const { root, value, item, actual } = worktree();
    const unrelated = join(root, 'unrelated');
    mkdirSync(unrelated);
    writeFileSync(join(unrelated, 'unique'), 'unique\n');
    item.adminArchive = '../../../unrelated';
    expect(planRestore(value, { roots: [root], store: actual }).items[0]?.verdict).toBe('blocked');
    mkdirSync(join(value.filesDir, '.gwm-admin'));
    item.adminArchive = join('.gwm-admin', item.name);
    symlinkSync(unrelated, join(value.filesDir, item.adminArchive));
    expect(planRestore(value, { roots: [root], store: actual }).items[0]?.verdict).toBe('blocked');
    expect(readFileSync(join(unrelated, 'unique'), 'utf8')).toBe('unique\n');
  });

  it('bad bundle hash blocks dry-run even while original OID exists', () => {
    const { root, value, item, actual } = worktree(true);
    const archive = join(value.filesDir, item.objectArchive!);
    writeFileSync(archive, 'corrupt bundle\n');
    const before = readdirSync(value.filesDir);
    expect(planRestore(value, { roots: [root], store: actual }).items[0]).toMatchObject({
      verdict: 'blocked',
      problems: ['object_archive_invalid'],
    });
    expect(readdirSync(value.filesDir)).toEqual(before);
    expect(actual.read()).toBeUndefined();
  });

  it('missing archive hash and missing source snapshot/status fail closed', () => {
    const { root, value, item, actual } = worktree(true);
    delete item.objectArchiveDigest;
    expect(planRestore(value, { roots: [root], store: actual }).items[0]?.verdict).toBe('blocked');
    delete item.payloadSnapshot;
    expect(planRestore(value, { roots: [root], store: actual }).items[0]?.verdict).toBe('blocked');
    item.status = 'pending';
    expect(planRestore(value, { roots: [root], store: actual }).items[0]?.verdict).toBe('blocked');
  });

  it('missing worktree identity is never synthesized from current repository', () => {
    const { root, value, item, actual } = worktree();
    delete item.commonIdentity;
    expect(planRestore(value, { roots: [root], store: actual }).items[0]?.verdict).toBe('blocked');
  });

  it('duplicate and parent/child targets are blocked as a whole batch, including filtered plans', () => {
    const { root, value, item, actual } = artifact();
    value.manifest.items.push({
      ...item,
      name: 'child',
      originalPath: join(item.originalPath, 'child'),
    });
    mkdirSync(join(value.filesDir, 'child'));
    const child = value.manifest.items[1]!;
    child.payloadSnapshot = snapshotPayload(join(value.filesDir, 'child'));
    expect(
      planRestore(value, { roots: [root], store: actual }).items.every(
        item => item.verdict === 'blocked',
      ),
    ).toBe(true);
    expect(
      planRestore(value, { roots: [root], store: actual, item: item.name }).items[0]?.verdict,
    ).toBe('blocked');
  });

  it('safe archive verifier never initializes/deletes an existing or symlink scratch', () => {
    const { root, value, item, oid } = worktree(true);
    const scratch = join(root, 'foreign-scratch');
    mkdirSync(scratch);
    writeFileSync(join(scratch, 'unique'), 'unique\n');
    const archive = join(value.filesDir, item.objectArchive!);
    expect(() => verifyObjectArchive({ archive, oid, scratch })).toThrow();
    expect(readFileSync(join(scratch, 'unique'), 'utf8')).toBe('unique\n');
    const linked = join(root, 'linked-scratch');
    symlinkSync(scratch, linked);
    expect(() => verifyObjectArchive({ archive, oid, scratch: linked })).toThrow();
    expect(readFileSync(join(scratch, 'unique'), 'utf8')).toBe('unique\n');
    expect(() =>
      verifyObjectArchive({ archive, oid: 'a'.repeat(41), scratch: join(root, 'unused') }),
    ).toThrow();
    expect(existsSync(join(root, 'unused'))).toBe(false);
  });

  it('failed corrupt bundle verifier preserves its exclusive scratch rather than recursive cleanup', () => {
    const root = fixture();
    const archive = join(root, 'bad.bundle');
    writeFileSync(archive, 'bad bundle\n');
    const prefix = join(root, 'proof');
    expect(() => verifyObjectArchive({ archive, oid: 'a'.repeat(40), scratch: prefix })).toThrow();
    expect(readdirSync(root).some(name => name.startsWith('proof.'))).toBe(true);
    expect(objectArchiveDigest(archive).bytes).toBe(11);
  });

  it('foreign filter config is rejected without executing the filter', () => {
    const { root, value, primary, actual } = worktree();
    const marker = join(root, 'filter-ran');
    git(root, primary, ['config', 'filter.foreign.clean', `touch ${marker}`]);
    expect(planRestore(value, { roots: [root], store: actual }).items[0]?.verdict).toBe('blocked');
    expect(existsSync(marker)).toBe(false);
  });
});
