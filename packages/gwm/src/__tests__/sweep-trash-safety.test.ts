import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  addToTrashBatch,
  createTrashBatch,
  dropTrashBatchItem,
  finalizeTrashBatch,
  listTrashBatches,
  nextTrashItemName,
  purgeTrashBatches,
  type TrashBatch,
} from '../sweep-trash.js';
import * as sweepPayload from '../sweep-payload.js';
import { assertPayloadSnapshot, snapshotPayload, verifyPayloadSnapshot } from '../sweep-payload.js';
import {
  recoveryPendingReason,
  restoreJournalStore,
  type RestoreJournal,
} from '../sweep-restore-journal.js';

const FIXTURES = resolve('.scratch/fix-mr6/trash');
const runs: string[] = [];
const NOW = Date.parse('2026-01-01T00:00:00.000Z');

function assertFixture(path: string): void {
  const absolute = resolve(path);
  const rel = relative(FIXTURES, absolute);
  if (absolute !== path || !rel || rel === '..' || rel.startsWith(`..${sep}`))
    throw new Error(`Refuse non-fixture operation: ${path}`);
}

function removeFixtureFile(path: string): void {
  assertFixture(path);
  fs.unlinkSync(path);
}

function fixture() {
  fs.mkdirSync(FIXTURES, { recursive: true, mode: 0o700 });
  const base = fs.mkdtempSync(join(FIXTURES, 'run-'));
  assertFixture(base);
  runs.push(base);
  const root = join(base, 'Trash');
  const batch = createTrashBatch({
    location: {
      kind: 'freedesktop',
      filesDir: join(root, 'files'),
      infoDir: join(root, 'info'),
      home: true,
    },
    roots: [base],
    now: NOW,
    runId: 'abcdef',
  });
  const source = join(base, 'payload');
  fs.mkdirSync(source, { mode: 0o755 });
  fs.writeFileSync(join(source, 'saved.txt'), 'unique saved bytes\n');
  const state = join(base, 'state');
  return { base, root, batch, source, state };
}

function stored() {
  const f = fixture();
  const item = addToTrashBatch(f.batch, f.source, { originalPath: f.source, kind: 'artifact' });
  return { ...f, item, backup: join(f.batch.filesDir, item.name) };
}

function journal(
  f: ReturnType<typeof fixture>,
  phase: 'planned' | 'committed' | 'failed' = 'planned',
) {
  const store = restoreJournalStore(f.state, f.batch.manifest.batchId);
  store.beginGuard(NOW);
  const value: RestoreJournal = {
    version: 1,
    batchId: f.batch.manifest.batchId,
    batchDir: f.batch.filesDir,
    operationId: store.guardOperationId()!,
    createdAt: new Date(NOW).toISOString(),
    updatedAt: new Date(NOW).toISOString(),
    items: [{ itemId: 'payload', kind: 'artifact', originalPath: f.source, phase }],
  };
  store.write(value);
  return { store, value };
}

function writeManifest(batch: TrashBatch, value: unknown): void {
  assertFixture(batch.manifestPath);
  fs.writeFileSync(batch.manifestPath, `${JSON.stringify(value)}\n`, { mode: 0o600 });
}

function purge(f: ReturnType<typeof fixture>, explicit = false) {
  assertFixture(f.batch.filesDir);
  return purgeTrashBatches({
    roots: [f.root],
    now: NOW + 10_000,
    retentionMs: 1,
    ...(explicit ? { batchId: f.batch.manifest.batchId } : {}),
  });
}

function injectedError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`fixture injected ${code}`), { code });
}

afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  for (const base of runs.splice(0)) {
    assertFixture(base);
    // Only the exact mkdtemp-created absolute fixture root is ever recursively removed.
    fs.rmSync(base, { recursive: true, force: true });
  }
});

describe('trash pending transaction and fail-closed purge', () => {
  it('persists pending before real rename, survives post-rename lstat EIO and finalize', () => {
    const f = fixture();
    const destination = join(f.batch.filesDir, 'payload');
    const realRename = fs.renameSync;
    const realLstat = fs.lstatSync;
    let moved = false;
    let fault = false;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (from === f.source) {
        expect(JSON.parse(fs.readFileSync(f.batch.manifestPath, 'utf8')).items[0].status).toBe(
          'pending',
        );
        expect(fs.existsSync(join(f.batch.filesDir, '.gwm-pending.json'))).toBe(true);
        assertFixture(resolve(String(from)));
        assertFixture(resolve(String(to)));
        realRename(from, to);
        moved = true;
        return;
      }
      return realRename(from, to);
    });
    vi.spyOn(fs, 'lstatSync').mockImplementation(((path: fs.PathLike, options?: unknown) => {
      if (moved && !fault && path === destination) {
        fault = true;
        throw injectedError('EIO');
      }
      return realLstat(path, options as never);
    }) as typeof fs.lstatSync);
    syncBuiltinESMExports();
    expect(() =>
      addToTrashBatch(f.batch, f.source, { originalPath: f.source, kind: 'artifact' }),
    ).toThrow('EIO');
    expect(moved).toBe(true);
    expect(fault).toBe(true);
    expect(fs.existsSync(f.source)).toBe(false);
    finalizeTrashBatch(f.batch);
    expect(fs.readFileSync(join(destination, 'saved.txt'), 'utf8')).toBe('unique saved bytes\n');
    const durable = listTrashBatches([f.root])[0]!;
    expect(durable.manifest.items[0]).toMatchObject({ status: 'pending', originalPath: f.source });
    expect(purge(f, true).removed).toBe(0);
  });

  it('keeps readable pending and a source/backup after post-rename manifest ENOSPC', () => {
    const f = fixture();
    const realRename = fs.renameSync;
    const realOpen = fs.openSync;
    let moved = false;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (from === f.source) {
        assertFixture(resolve(String(from)));
        assertFixture(resolve(String(to)));
        moved = true;
      }
      return realRename(from, to);
    });
    vi.spyOn(fs, 'openSync').mockImplementation((path, flags, mode) => {
      if (moved && String(path).startsWith(`${f.batch.manifestPath}.`))
        throw injectedError('ENOSPC');
      return realOpen(path, flags, mode);
    });
    syncBuiltinESMExports();
    expect(() =>
      addToTrashBatch(f.batch, f.source, { originalPath: f.source, kind: 'artifact' }),
    ).toThrow('ENOSPC');
    expect(fs.existsSync(f.source) || fs.existsSync(join(f.batch.filesDir, 'payload'))).toBe(true);
    expect(JSON.parse(fs.readFileSync(f.batch.manifestPath, 'utf8')).items[0].status).toBe(
      'pending',
    );
    expect(listTrashBatches([f.root])[0]!.manifest.items[0]!.status).toBe('pending');
    finalizeTrashBatch(f.batch);
    expect(fs.readFileSync(join(f.batch.filesDir, 'payload', 'saved.txt'), 'utf8')).toContain(
      'unique',
    );
    expect(purge(f).batches[0]?.reason).toBe('batch_pending_or_uncertain');
  });

  it('keeps intent pending when stored manifest rename is visible but directory fsync fails', () => {
    const f = fixture();
    const realRename = fs.renameSync;
    const realFsync = fs.fsyncSync;
    let moved = false;
    let storedVisible = false;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      realRename(from, to);
      if (from === f.source) moved = true;
      if (moved && to === f.batch.manifestPath) storedVisible = true;
    });
    vi.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
      if (storedVisible && fs.fstatSync(fd).isDirectory()) throw injectedError('EIO');
      return realFsync(fd);
    });
    syncBuiltinESMExports();
    expect(() =>
      addToTrashBatch(f.batch, f.source, { originalPath: f.source, kind: 'artifact' }),
    ).toThrow('EIO');
    expect(storedVisible).toBe(true);
    expect(fs.existsSync(join(f.batch.filesDir, '.gwm-pending.json'))).toBe(true);
    expect(listTrashBatches([f.root])[0]!.manifest.items[0]!.status).toBe('pending');
    expect(purge(f, true).removed).toBe(0);
    expect(fs.existsSync(join(f.batch.filesDir, 'payload', 'saved.txt'))).toBe(true);
  });

  it('does not delete unknown payload even with logical and persisted items empty', () => {
    const f = fixture();
    fs.mkdirSync(join(f.batch.filesDir, 'unknown'));
    fs.writeFileSync(join(f.batch.filesDir, 'unknown', 'only.txt'), 'only copy');
    finalizeTrashBatch(f.batch);
    expect(fs.readFileSync(join(f.batch.filesDir, 'unknown', 'only.txt'), 'utf8')).toBe(
      'only copy',
    );
    expect(fs.existsSync(f.batch.manifestPath)).toBe(true);
    expect(purge(f, true)).toMatchObject({ removed: 0, errors: 1 });
  });

  it('only finalizes physically empty metadata-only batches', () => {
    const f = fixture();
    finalizeTrashBatch(f.batch);
    expect(fs.existsSync(f.batch.filesDir)).toBe(false);
    expect(fs.existsSync(f.batch.infoPath!)).toBe(false);
    expect(fs.readFileSync(join(f.source, 'saved.txt'), 'utf8')).toContain('unique');
  });

  it('purges a verified stored batch through the real public call', () => {
    const f = stored();
    const result = purge(f, true);
    expect(result).toMatchObject({ removed: 1, errors: 0 });
    expect(result.batches[0]?.disposition).toBe('purged');
    expect(fs.existsSync(f.backup)).toBe(false);
    expect(fs.existsSync(f.batch.filesDir)).toBe(false);
  });

  it('purges a large batch without a whole-tree content snapshot', () => {
    // 真实事故：18 GB / 3 万文件的批次到期后永远清不掉——purge 在 rename 前对整棵
    // 物理树做逐文件哈希快照，撞上 60 秒预算后抛「payload 校验超过时间预算」，于是
    // 回收站只增不减。逐条目的内容完整性已由 verifyBatchPayloads 校验过；rename 前后
    // 需要证明的是"结构没变"，用粗粒度摘要即可，不必重新哈希整棵树。
    const f = stored();
    const realSnapshot = sweepPayload.snapshotPayload;
    const spy = vi.spyOn(sweepPayload, 'snapshotPayload');
    spy.mockImplementation((path, options) => {
      // 只拦截整棵 filesDir 的全量快照；条目级校验走 verifyPayloadEvidence。
      if (resolve(String(path)) === resolve(f.batch.filesDir))
        throw Object.assign(new Error('payload 校验超过时间预算'), { code: 'PAYLOAD_INVALID' });
      return realSnapshot(path, options);
    });

    const result = purge(f, true);

    expect(result).toMatchObject({ removed: 1, errors: 0 });
    expect(result.batches[0]?.disposition).toBe('purged');
    expect(fs.existsSync(f.batch.filesDir)).toBe(false);
  });

  it('reports retained unknown audit when purge callback refuses discard', () => {
    const f = stored();
    const { store } = journal(f, 'committed');
    store.releaseGuard({ verified: true });
    fs.mkdirSync(join(store.dir, 'import-scratch'));
    fs.writeFileSync(join(store.dir, 'import-scratch', 'only.txt'), 'unique audit bytes');
    assertFixture(f.batch.filesDir);
    const result = purgeTrashBatches({
      roots: [f.root],
      now: NOW + 10_000,
      retentionMs: 1,
      batchId: f.batch.manifest.batchId,
      onPurged: () => store.discard(),
    });
    expect(result).toMatchObject({ removed: 1, errors: 1 });
    expect(result.batches[0]).toMatchObject({
      disposition: 'purged',
      reason: expect.stringContaining('audit_cleanup_failed'),
    });
    expect(fs.readFileSync(join(store.dir, 'import-scratch', 'only.txt'), 'utf8')).toBe(
      'unique audit bytes',
    );
    expect(fs.existsSync(store.journalPath)).toBe(true);
  });

  it.each([false, true])(
    'protects pending, uncertain and legacy records (explicit=%s)',
    explicit => {
      for (const status of ['pending', 'uncertain', undefined] as const) {
        const f = stored();
        f.batch.manifest.items[0]!.status = status;
        writeManifest(f.batch, f.batch.manifest);
        const result = purge(f, explicit);
        expect(result.removed).toBe(0);
        expect(result.batches[0]?.reason).toBe('batch_pending_or_uncertain');
        expect(fs.readFileSync(join(f.backup, 'saved.txt'), 'utf8')).toContain('unique');
      }
    },
  );

  it('refuses snapshot changes and unknown namespace/symlink during purge', () => {
    for (const change of ['changed', 'unknown', 'namespace-symlink']) {
      const f = stored();
      if (change === 'changed') fs.writeFileSync(join(f.backup, 'saved.txt'), 'new unique bytes');
      if (change === 'unknown')
        fs.writeFileSync(join(f.batch.filesDir, 'unknown'), 'external unique');
      if (change === 'namespace-symlink')
        fs.symlinkSync(f.source, join(f.batch.filesDir, '.gwm-admin'));
      expect(purge(f, true)).toMatchObject({ removed: 0, errors: 1 });
      expect(fs.existsSync(f.backup)).toBe(true);
    }
  });

  it('reports all purging leftovers without deleting even a name-shaped directory', () => {
    const f = fixture();
    for (const name of [`.purging-${f.batch.manifest.batchId}`, '.purging-untrusted']) {
      const path = join(f.root, 'files', name);
      fs.mkdirSync(path);
      fs.writeFileSync(join(path, 'only.txt'), 'unique residual');
      const result = purge(f);
      expect(
        result.batches.some(entry => entry.reason?.startsWith('purging_leftover_untrusted')),
      ).toBe(true);
      expect(fs.readFileSync(join(path, 'only.txt'), 'utf8')).toBe('unique residual');
    }
  });

  it('does not drop pending/available backups or traverse auxiliary fields', () => {
    const f = stored();
    expect(() => dropTrashBatchItem(f.batch, 'payload')).toThrow('仍有备份');
    expect(() => dropTrashBatchItem(f.batch, '../../elsewhere')).toThrow();
    const victim = join(f.base, 'victim');
    fs.mkdirSync(victim);
    fs.writeFileSync(join(victim, 'only.txt'), 'unique victim');
    f.batch.manifest.items[0]!.adminArchive = '../../victim';
    expect(() => dropTrashBatchItem(f.batch, 'payload')).toThrow();
    expect(fs.readFileSync(join(victim, 'only.txt'), 'utf8')).toBe('unique victim');
    expect(fs.existsSync(f.backup)).toBe(true);
  });
});

describe('payload integrity contract', () => {
  it('supports a single regular file without whole-file readFileSync hashing', () => {
    const f = fixture();
    const path = join(f.base, 'build.tsbuildinfo');
    fs.writeFileSync(path, 'single file\n');
    const realReadFile = fs.readFileSync;
    vi.spyOn(fs, 'readFileSync').mockImplementation(((
      input: fs.PathOrFileDescriptor,
      options?: unknown,
    ) => {
      if (input === path) throw new Error('Whole-file payload hashing is forbidden');
      return realReadFile(input, options as never);
    }) as typeof fs.readFileSync);
    syncBuiltinESMExports();
    const snapshot = snapshotPayload(path);
    expect(snapshot.rootKind).toBe('file');
    expect(snapshot.entries).toHaveLength(1);
    expect(snapshot.entries[0]).toMatchObject({ path: '', kind: 'file', size: 12 });
    expect(snapshot.bytes).toBe(12);
    expect(() => verifyPayloadSnapshot(path, snapshot)).not.toThrow();
    fs.writeFileSync(path, 'changed file\n');
    expect(() => verifyPayloadSnapshot(path, snapshot)).toThrow('不一致');
  });

  it('rejects simulated nested mounts and file changes during streaming reads before moving', () => {
    const f = fixture();
    const nested = join(f.source, 'nested');
    fs.mkdirSync(nested);
    const realReadFile = fs.readFileSync;
    vi.spyOn(fs, 'readFileSync').mockImplementation(((
      path: fs.PathOrFileDescriptor,
      options?: unknown,
    ) => {
      const original = realReadFile(path, options as never);
      if (path === '/proc/self/mountinfo')
        return `${String(original).trim()}\n99999 1 0:1 / ${nested} rw - tmpfs tmpfs rw\n`;
      return original;
    }) as typeof fs.readFileSync);
    syncBuiltinESMExports();
    expect(() =>
      addToTrashBatch(f.batch, f.source, { originalPath: f.source, kind: 'artifact' }),
    ).toThrow('嵌套挂载');
    expect(fs.existsSync(f.source)).toBe(true);
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    const file = join(f.source, 'saved.txt');
    const realOpen = fs.openSync;
    const realRead = fs.readSync;
    let fileFd: number | undefined;
    let changed = false;
    vi.spyOn(fs, 'openSync').mockImplementation((path, flags, mode) => {
      const fd = realOpen(path, flags, mode);
      if (path === file) {
        fileFd = fd;
        expect(Number(flags) & fs.constants.O_NOFOLLOW).not.toBe(0);
      }
      return fd;
    });
    vi.spyOn(fs, 'readSync').mockImplementation(((
      fd: number,
      buffer: NodeJS.ArrayBufferView,
      offset: number,
      length: number,
      position: number | null,
    ) => {
      const count = realRead(fd, buffer, offset, length, position);
      if (fd === fileFd && count > 0 && !changed) {
        changed = true;
        fs.appendFileSync(file, 'new unique bytes');
      }
      return count;
    }) as typeof fs.readSync);
    syncBuiltinESMExports();
    expect(() => snapshotPayload(f.source)).toThrow(/变化|增长/);
    expect(fs.readFileSync(file, 'utf8')).toContain('new unique bytes');
  });

  it('omits only root .git and preserves nested .git in snapshot and moved backup', () => {
    const f = fixture();
    fs.mkdirSync(join(f.source, '.git'));
    fs.writeFileSync(join(f.source, '.git', 'root'), 'root ignored');
    fs.mkdirSync(join(f.source, 'nested'));
    fs.mkdirSync(join(f.source, 'nested', '.git'));
    fs.writeFileSync(join(f.source, 'nested', '.git', 'config'), 'nested unique');
    const snapshot = snapshotPayload(f.source, { skipRootGit: true });
    expect(snapshot.entries.some(entry => entry.path === '.git')).toBe(false);
    expect(snapshot.entries.some(entry => entry.path === 'nested/.git/config')).toBe(true);
    const item = addToTrashBatch(f.batch, f.source, { originalPath: f.source, kind: 'worktree' });
    expect(item.status).toBe('stored');
    expect(
      fs.readFileSync(join(f.batch.filesDir, item.name, 'nested', '.git', 'config'), 'utf8'),
    ).toBe('nested unique');
    expect(() =>
      verifyPayloadSnapshot(join(f.batch.filesDir, item.name), item.payloadSnapshot!, {
        skipRootGit: true,
      }),
    ).not.toThrow();
  });

  it('supports a symlink root without following its target', () => {
    const f = fixture();
    const path = join(f.base, 'link');
    fs.symlinkSync('missing-target', path);
    const snapshot = snapshotPayload(path);
    expect(snapshot).toMatchObject({
      rootKind: 'symlink',
      bytes: 0,
      entries: [{ path: '', kind: 'symlink', link: 'missing-target' }],
    });
    expect(() => verifyPayloadSnapshot(path, snapshot)).not.toThrow();
  });

  it('records hardlinks instead of refusing them, and still rejects bad names and forged snapshots', () => {
    const f = fixture();
    // pnpm 的 node_modules 几乎全是到全局 store 的硬链接。硬链接不是删除风险：
    // 同设备 rename 保留链接，删除只减少引用计数。快照记录 nlink 以便发现链接变化。
    fs.linkSync(join(f.source, 'saved.txt'), join(f.source, 'hardlink'));
    const linked = snapshotPayload(f.source);
    expect(linked.entries.find(entry => entry.path === 'hardlink')?.nlink).toBe(2);
    expect(linked.entries.find(entry => entry.path === 'saved.txt')?.nlink).toBe(2);
    removeFixtureFile(join(f.source, 'hardlink'));
    const raw = Buffer.concat([Buffer.from(`${f.source}/`), Buffer.from([0xff])]);
    fs.writeFileSync(raw, 'invalid filename');
    expect(() => snapshotPayload(f.source)).toThrow('UTF-8');
    const single = join(f.base, 'single');
    fs.writeFileSync(single, 'safe');
    const snapshot = snapshotPayload(single);
    expect(() =>
      assertPayloadSnapshot({
        ...snapshot,
        entries: [{ ...snapshot.entries[0], path: '../../escape' }],
      }),
    ).toThrow();
    fs.symlinkSync(f.source, join(f.base, 'alias'));
    expect(() => snapshotPayload(join(f.base, 'alias', 'saved.txt'))).toThrow();
  });
});

describe('strict private manifest and journal data', () => {
  it('rejects a foreign owner and inode replacement during a private manifest read', () => {
    const f = stored();
    const realLstat = fs.lstatSync;
    vi.spyOn(fs, 'lstatSync').mockImplementation(((path: fs.PathLike, options?: unknown) => {
      const stat = realLstat(path, options as never);
      if (path === f.batch.manifestPath && stat) return Object.assign(stat, { uid: stat.uid + 1 });
      return stat;
    }) as typeof fs.lstatSync);
    syncBuiltinESMExports();
    expect(() => listTrashBatches([f.root])).toThrow('当前用户');
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    const realOpen = fs.openSync;
    const realRead = fs.readSync;
    let manifestFd: number | undefined;
    let swapped = false;
    vi.spyOn(fs, 'openSync').mockImplementation((path, flags, mode) => {
      const fd = realOpen(path, flags, mode);
      if (path === f.batch.manifestPath) {
        manifestFd = fd;
        expect(Number(flags) & fs.constants.O_NOFOLLOW).not.toBe(0);
      }
      return fd;
    });
    vi.spyOn(fs, 'readSync').mockImplementation(((
      fd: number,
      buffer: NodeJS.ArrayBufferView,
      offset: number,
      length: number,
      position: number | null,
    ) => {
      const count = realRead(fd, buffer, offset, length, position);
      if (fd === manifestFd && count > 0 && !swapped) {
        swapped = true;
        const replacement = join(f.batch.filesDir, '.fixture-replacement');
        fs.writeFileSync(replacement, JSON.stringify(f.batch.manifest), { mode: 0o600 });
        assertFixture(replacement);
        assertFixture(f.batch.manifestPath);
        fs.renameSync(replacement, f.batch.manifestPath);
      }
      return count;
    }) as typeof fs.readSync);
    syncBuiltinESMExports();
    expect(() => listTrashBatches([f.root])).toThrow('变化');
    expect(swapped).toBe(true);
    expect(fs.existsSync(f.backup)).toBe(true);
  });

  it.each(['symlink', 'hardlink', 'mode', 'oversize', 'directory'])(
    'refuses manifest %s without silently returning empty',
    change => {
      const f = stored();
      if (change === 'symlink') {
        removeFixtureFile(f.batch.manifestPath);
        fs.symlinkSync(join(f.backup, 'saved.txt'), f.batch.manifestPath);
      }
      if (change === 'hardlink') fs.linkSync(f.batch.manifestPath, join(f.base, 'manifest-link'));
      if (change === 'mode') fs.chmodSync(f.batch.manifestPath, 0o644);
      if (change === 'oversize') fs.truncateSync(f.batch.manifestPath, 32 * 1024 * 1024 + 1);
      if (change === 'directory') {
        removeFixtureFile(f.batch.manifestPath);
        fs.mkdirSync(f.batch.manifestPath);
      }
      expect(() => listTrashBatches([f.root])).toThrow();
      expect(purge(f, true)).toMatchObject({ removed: 0, errors: 1 });
      expect(fs.readFileSync(join(f.backup, 'saved.txt'), 'utf8')).toContain('unique');
    },
  );

  it.each([
    'unknown',
    'timestamp',
    'duplicate',
    'reserved',
    'identity',
    'traversal',
    'bad-kind',
    'bad-root',
    'outside-roots',
  ])('refuses manifest bad field %s', change => {
    const f = stored();
    const value = structuredClone(f.batch.manifest);
    if (change === 'unknown') Object.assign(value, { unexpected: true });
    if (change === 'timestamp') value.createdAt = '2026-02-30T00:00:00.000Z';
    if (change === 'duplicate') value.items.push(structuredClone(value.items[0]!));
    if (change === 'reserved') value.items[0]!.name = '.gwm-batch.json';
    if (change === 'identity') value.items[0]!.commonIdentity = 'not-an-identity';
    if (change === 'traversal') value.items[0]!.adminArchive = '../../../victim';
    if (change === 'bad-kind') Object.assign(value.items[0]!, { kind: 'other' });
    if (change === 'bad-root') value.trashRoot = dirname(f.root);
    if (change === 'outside-roots')
      value.items[0]!.originalPath = join(FIXTURES, 'not-this-run', 'payload');
    writeManifest(f.batch, value);
    expect(() => listTrashBatches([f.root])).toThrow();
    expect(purge(f, true).removed).toBe(0);
    expect(fs.existsSync(f.backup)).toBe(true);
  });

  it('rejects invalid batch IDs and reserved source/item names before side effects', () => {
    const f = fixture();
    expect(() => restoreJournalStore(f.state, '../../escape')).toThrow();
    expect(() => restoreJournalStore(f.state, 'gwm-20260230T000000Z-abcdef')).toThrow();
    expect(() => nextTrashItemName(f.batch, '.gwm-objects')).toThrow();
    expect(() => nextTrashItemName(f.batch, '../escape')).toThrow();
    expect(
      purgeTrashBatches({ roots: [f.root], now: NOW, retentionMs: 0, batchId: '../escape' })
        .removed,
    ).toBe(0);
    expect(fs.existsSync(f.source)).toBe(true);
  });

  it.each([
    'symlink',
    'mode',
    'hardlink',
    'oversize',
    'phase',
    'timestamp',
    'identity',
    'operation',
    'duplicate',
    'traversal',
  ])('refuses journal %s and retains guard/audit', change => {
    const f = fixture();
    const { store } = journal(f);
    const value = store.read()!;
    if (change === 'symlink') {
      removeFixtureFile(store.journalPath);
      fs.symlinkSync(join(f.source, 'saved.txt'), store.journalPath);
    }
    if (change === 'mode') fs.chmodSync(store.journalPath, 0o644);
    if (change === 'hardlink') fs.linkSync(store.journalPath, join(f.base, 'journal-link'));
    if (change === 'oversize') fs.truncateSync(store.journalPath, 32 * 1024 * 1024 + 1);
    if (change === 'phase') Object.assign(value.items[0]!, { phase: 'published_pending_repair' });
    if (change === 'timestamp') value.updatedAt = 'not a date';
    if (change === 'identity') value.items[0]!.targetIdentity = 'NaN:0';
    if (change === 'operation') value.operationId = 'other-valid-operation';
    if (change === 'duplicate') value.items.push(structuredClone(value.items[0]!));
    if (change === 'traversal') value.items[0]!.targetPath = `${f.base}/../outside`;
    if (!['symlink', 'mode', 'hardlink', 'oversize'].includes(change))
      fs.writeFileSync(store.journalPath, JSON.stringify(value));
    expect(() => store.read()).toThrow();
    expect(() => store.beginGuard(NOW)).toThrow();
    expect(() => store.releaseGuard({ verified: true })).toThrow();
    expect(() => store.discard()).toThrow();
    expect(fs.existsSync(store.guardPath)).toBe(true);
    expect(fs.lstatSync(store.journalPath)).toBeTruthy();
  });

  it('rejects corrupt or foreign guard and never treats begin existing as success', () => {
    const f = fixture();
    const { store } = journal(f);
    fs.writeFileSync(store.guardPath, '{ broken');
    expect(() => store.beginGuard(NOW)).toThrow();
    expect(recoveryPendingReason(f.state, f.batch.manifest.batchId)).toBe('recovery_guard_corrupt');
    fs.writeFileSync(
      store.guardPath,
      JSON.stringify({
        version: 1,
        operationId: 'foreign',
        batchId: 'gwm-20260101T000000Z-aaaaaa',
        createdAt: new Date(NOW).toISOString(),
      }),
    );
    expect(() => store.guardOperationId()).toThrow();
    removeFixtureFile(store.guardPath);
    fs.symlinkSync(join(f.source, 'saved.txt'), store.guardPath);
    expect(() => store.beginGuard(NOW)).toThrow();
    expect(() => store.abandonGuard()).toThrow();
    expect(fs.lstatSync(store.guardPath).isSymbolicLink()).toBe(true);
  });

  it('rejects symlink/private-mode directory ancestors for manifest and journal', () => {
    const f = stored();
    const { store } = journal(f);
    fs.chmodSync(join(f.state, 'restore'), 0o755);
    expect(() => store.read()).toThrow();
    fs.chmodSync(join(f.state, 'restore'), 0o700);
    fs.symlinkSync(f.root, join(f.base, 'alias'));
    expect(() => listTrashBatches([join(f.base, 'alias')])).toThrow();
    fs.symlinkSync(f.state, join(f.base, 'state-alias'));
    expect(() =>
      restoreJournalStore(join(f.base, 'state-alias'), f.batch.manifest.batchId).read(),
    ).toThrow();
  });

  it('only explicitly releases a current durable terminal journal and preserves operation ID', () => {
    const f = fixture();
    const { store, value } = journal(f, 'committed');
    const id = store.guardOperationId();
    store.beginGuard(NOW + 1000);
    expect(store.guardOperationId()).toBe(id);
    expect(() => store.releaseGuard()).toThrow('显式');
    expect(() =>
      restoreJournalStore(f.state, f.batch.manifest.batchId).releaseGuard({ verified: true }),
    ).toThrow('本实例');
    expect(() => store.write({ ...value, operationId: 'new-operation' })).toThrow('身份');
    store.releaseGuard({ verified: true });
    expect(store.guardOperationId()).toBeUndefined();
    expect(store.read()?.items[0]?.phase).toBe('committed');
  });

  it('explicit abandon clears grace and guard while preserving failed history; unknown audit prevents discard', () => {
    const f = fixture();
    const { store, value } = journal(f, 'failed');
    store.write({ ...value, graceUntil: new Date(Date.now() + 100_000).toISOString() });
    store.abandonGuard();
    expect(store.guardOperationId()).toBeUndefined();
    expect(store.read()).toMatchObject({
      items: [{ phase: 'failed' }],
      abandonedAt: expect.any(String),
    });
    expect(store.read()?.graceUntil).toBeUndefined();
    expect(recoveryPendingReason(f.state, f.batch.manifest.batchId)).toBeUndefined();
    fs.writeFileSync(join(store.dir, 'unknown-audit.txt'), 'unique audit');
    expect(() => store.discard()).toThrow('未知');
    expect(fs.existsSync(store.journalPath)).toBe(true);
    expect(fs.readFileSync(join(store.dir, 'unknown-audit.txt'), 'utf8')).toBe('unique audit');
  });

  it('abandon handles grace-only journal with no guard without deleting audit', () => {
    const f = fixture();
    const { store, value } = journal(f, 'committed');
    store.releaseGuard({ verified: true });
    store.write({ ...value, items: [], graceUntil: new Date(Date.now() + 100_000).toISOString() });
    expect(recoveryPendingReason(f.state, f.batch.manifest.batchId)).toBe('recovery_grace');
    store.abandonGuard();
    expect(recoveryPendingReason(f.state, f.batch.manifest.batchId)).toBeUndefined();
    expect(fs.existsSync(store.journalPath)).toBe(true);
  });
});

it('purges a batch whose stale pending item is gone from both sides', () => {
  // 真实事故：12-07 一次「无法移入回收站」的干净失败留下了 pending 记录，
  // 后来源目录被清理、回收站里也没有 payload——两边都不存在，却因为 pending
  // 让整批 6.1 GB 永远 purge 不掉。两边都空时该记录只是陈旧证据，标 stale 即可。
  const f = stored();
  const manifest = JSON.parse(fs.readFileSync(f.batch.manifestPath, 'utf8'));
  manifest.items[0].status = 'pending';
  writeManifest(f.batch, manifest);
  // `stored()` 已把源 rename 进批次，所以源本就不存在；再删掉 payload 就是"两边都空"。
  expect(fs.existsSync(f.source)).toBe(false);
  assertFixture(f.backup);
  fs.rmSync(f.backup, { recursive: true, force: true });
  // 真实的陈旧 pending 还带着 intent 文件，它同样属于"应存在的元数据"。
  assertFixture(join(f.batch.filesDir, '.gwm-pending.json'));
  fs.writeFileSync(
    join(f.batch.filesDir, '.gwm-pending.json'),
    JSON.stringify({
      version: 1,
      batchId: f.batch.manifest.batchId,
      name: manifest.items[0].name,
      sourceDigest: f.item.payloadSnapshot!.digest,
    }),
    { mode: 0o600 },
  );

  const result = purge(f, true);

  expect(result).toMatchObject({ removed: 1, errors: 0 });
  expect(result.batches[0]?.disposition).toBe('purged');
});

it('keeps the intent when it belongs to another pending item', () => {
  // intent 是批次级的；只应在它指向的条目被归并成 stale 时撤掉。指向别的 pending
  // 条目时仍有效，误删会让那条记录失去 durable 绑定。
  const f = fixture();
  const second = join(f.base, 'payload2');
  fs.mkdirSync(second, { mode: 0o755 });
  fs.writeFileSync(join(second, 'other.txt'), 'second unique bytes\n');
  const first = addToTrashBatch(f.batch, f.source, { originalPath: f.source, kind: 'artifact' });
  const other = addToTrashBatch(f.batch, second, { originalPath: second, kind: 'artifact' });
  const manifest = JSON.parse(fs.readFileSync(f.batch.manifestPath, 'utf8'));
  for (const item of manifest.items) item.status = 'pending';
  writeManifest(f.batch, manifest);
  // first 两边都空 → 可归并 stale
  assertFixture(join(f.batch.filesDir, first.name));
  fs.rmSync(join(f.batch.filesDir, first.name), { recursive: true, force: true });
  // other 的源仍存在，且 intent 指向它
  fs.mkdirSync(second, { mode: 0o755 });
  fs.writeFileSync(join(second, 'other.txt'), 'second unique bytes\n');
  const pendingPath = join(f.batch.filesDir, '.gwm-pending.json');
  assertFixture(pendingPath);
  fs.writeFileSync(
    pendingPath,
    JSON.stringify({
      version: 1,
      batchId: f.batch.manifest.batchId,
      name: other.name,
      sourceDigest: other.payloadSnapshot!.digest,
    }),
    { mode: 0o600 },
  );

  const result = purge(f, true);

  expect(result.batches[0]).toMatchObject({
    disposition: 'skipped',
    reason: 'batch_pending_or_uncertain',
  });
  expect(fs.existsSync(pendingPath)).toBe(true);
});

it('does not reconcile stale pending before the batch expires', () => {
  // 例行 purge 会遍历所有批次；未过期的批次不该被改写清单或删掉 intent。
  const f = stored();
  const manifest = JSON.parse(fs.readFileSync(f.batch.manifestPath, 'utf8'));
  manifest.items[0].status = 'pending';
  writeManifest(f.batch, manifest);
  assertFixture(f.backup);
  fs.rmSync(f.backup, { recursive: true, force: true });
  const pendingPath = join(f.batch.filesDir, '.gwm-pending.json');
  assertFixture(pendingPath);
  fs.writeFileSync(
    pendingPath,
    JSON.stringify({
      version: 1,
      batchId: f.batch.manifest.batchId,
      name: manifest.items[0].name,
      sourceDigest: f.item.payloadSnapshot!.digest,
    }),
    { mode: 0o600 },
  );
  const before = fs.readFileSync(f.batch.manifestPath, 'utf8');

  const result = purgeTrashBatches({
    roots: [f.root],
    now: NOW + 10_000,
    retentionMs: 1_000_000_000,
  });

  expect(result.batches[0]).toMatchObject({
    disposition: 'skipped',
    reason: 'batch_pending_or_uncertain',
  });
  expect(fs.readFileSync(f.batch.manifestPath, 'utf8')).toBe(before);
  expect(fs.existsSync(pendingPath)).toBe(true);
});

it('still refuses to purge a pending item whose source survives', () => {
  // 源还在 = 可能只是记账没完成，数据仍在原处，必须保留现场交给人工。
  const f = stored();
  const manifest = JSON.parse(fs.readFileSync(f.batch.manifestPath, 'utf8'));
  manifest.items[0].status = 'pending';
  writeManifest(f.batch, manifest);
  // 源还在原处：可能是记账没走完，数据仍在那里，不能当陈旧证据丢掉。
  fs.mkdirSync(f.source, { mode: 0o755 });
  fs.writeFileSync(join(f.source, 'saved.txt'), 'still here\n');

  const result = purge(f, true);

  expect(result.errors).toBe(0);
  expect(result.batches[0]).toMatchObject({
    disposition: 'skipped',
    reason: 'batch_pending_or_uncertain',
  });
  expect(fs.existsSync(f.source)).toBe(true);
  expect(fs.existsSync(f.backup)).toBe(true);
});

it('still verifies snapshots written before entries carried nlink', () => {
  // 真实事故：给条目加 `nlink` 后，完整快照的 digest 是 `JSON.stringify(entries)`，
  // 于是**所有历史清单都再也校验不过**——12-03 那个批次 703 个条目全部报
  // 「payload 与清理前快照不一致」，既清不掉也恢复不了。
  // 快照格式必须按自身 version 解释：v1 的 digest 不含 nlink。
  const f = stored();
  const current = sweepPayload.snapshotPayload(f.backup);
  const legacyEntries = current.entries.map(({ nlink: _nlink, ...rest }) => rest);
  const legacy = {
    ...current,
    version: 1 as const,
    entries: legacyEntries,
    digest: createHash('sha256').update(JSON.stringify(legacyEntries)).digest('hex'),
  };

  expect(() => sweepPayload.verifyPayloadSnapshot(f.backup, legacy)).not.toThrow();
  // 内容真变了仍然要报错，不能为了兼容旧清单把校验放空。
  fs.writeFileSync(join(f.backup, 'saved.txt'), 'tampered bytes\n');
  expect(() => sweepPayload.verifyPayloadSnapshot(f.backup, legacy)).toThrow(/不一致/);
});

it('verifies version 1 snapshots whose digest covers nlink (0.3.2–0.3.8)', () => {
  // 0.3.2 给条目加了 nlink 却没推进 version：那几版写出的完整快照是 version 1，
  // 但 digest 覆盖 nlink。只按"v1 剔除 nlink"校验会让这一代清单全部失败。
  const f = stored();
  const current = sweepPayload.snapshotPayload(f.backup);
  const legacy = { ...current, version: 1 as const };
  expect(legacy.entries.some(entry => entry.nlink !== undefined)).toBe(true);
  expect(() => sweepPayload.verifyPayloadSnapshot(f.backup, legacy)).not.toThrow();
});

it('rejects a payload modified while the full snapshot was being taken', () => {
  // 快照窗口就是整棵树被哈希的耗时（大产物是秒级），期间被并发改写是真实场景。
  // 这是 `verifyPayloadSnapshot` 唯一能抓的东西：根目录的 (dev,ino,size,mtime)
  // 在这种情况下完全不变，所以绝不能用根元组来省掉这次校验。
  const f = fixture();
  const deep = join(f.source, 'a', 'b');
  fs.mkdirSync(deep, { recursive: true });
  for (let index = 0; index < 200; index++)
    fs.writeFileSync(join(deep, `f${index}.bin`), Buffer.alloc(4096));
  const rootBefore = fs.lstatSync(f.source);

  const realSnapshot = sweepPayload.snapshotPayload;
  const spy = vi.spyOn(sweepPayload, 'snapshotPayload');
  spy.mockImplementationOnce((path, options) => {
    const snapshot = realSnapshot(path, options);
    // 快照刚做完，深层文件被原地改写（大小不变）。
    fs.writeFileSync(join(deep, 'f0.bin'), Buffer.alloc(4096, 0x41));
    return snapshot;
  });

  const rootAfter = fs.lstatSync(f.source);
  expect({
    dev: rootAfter.dev,
    ino: rootAfter.ino,
    size: rootAfter.size,
    mtimeMs: rootAfter.mtimeMs,
  }).toEqual({
    dev: rootBefore.dev,
    ino: rootBefore.ino,
    size: rootBefore.size,
    mtimeMs: rootBefore.mtimeMs,
  });

  const snapshot = sweepPayload.snapshotPayload(f.source);
  expect(() => sweepPayload.verifyPayloadSnapshot(f.source, snapshot)).toThrow(/不一致/);
});

it('rejects an artifact whose structure changed while the coarse snapshot was taken', () => {
  // 产物用粗粒度证据（不逐文件哈希），能抓的是结构变化：条目数、大小、类型。
  // 同尺寸的内容改写不在覆盖范围内——产物本身可再生成，这条取舍写在
  // `CoarsePayloadSnapshot` 的注释里。
  const f = fixture();
  const deep = join(f.source, 'a', 'b');
  fs.mkdirSync(deep, { recursive: true });
  for (let index = 0; index < 50; index++)
    fs.writeFileSync(join(deep, `f${index}.bin`), Buffer.alloc(4096));

  const realSnapshot = sweepPayload.snapshotPayloadCoarse;
  const spy = vi.spyOn(sweepPayload, 'snapshotPayloadCoarse');
  spy.mockImplementationOnce((path, options) => {
    const snapshot = realSnapshot(path, options);
    fs.writeFileSync(join(deep, 'f0.bin'), Buffer.alloc(8192, 0x41));
    return snapshot;
  });

  expect(() =>
    addToTrashBatch(f.batch, f.source, { originalPath: f.source, kind: 'artifact' }),
  ).toThrow(/不一致/);
  // 失败后条目必须留在 pending，本轮后续候选要停。
  expect(listTrashBatches([f.root])[0]?.manifest.items[0]?.status).toBe('pending');
});
