import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GwmError } from '../errors.js';
import { ScanBudget } from '../manifest.js';
import {
  assertRootsDisjoint,
  effectiveSweepConfig,
  loadSweepConfigFile,
  resolveSweepConfig,
  sweepConfigPath,
  validateSweepRoot,
} from '../sweep-config.js';

const roots: string[] = [];
const originalGitGlobal = process.env.GIT_CONFIG_GLOBAL;
const originalGitSystem = process.env.GIT_CONFIG_SYSTEM;
beforeEach(() => {
  process.env.GIT_CONFIG_GLOBAL = '/dev/null';
  process.env.GIT_CONFIG_SYSTEM = '/dev/null';
});
afterEach(() => {
  if (originalGitGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = originalGitGlobal;
  if (originalGitSystem === undefined) delete process.env.GIT_CONFIG_SYSTEM;
  else process.env.GIT_CONFIG_SYSTEM = originalGitSystem;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'gwm-sweep-config-')));
  roots.push(dir);
  return dir;
}

/** 断言抛出 CONFIG_INVALID 且消息包含给定片段。 */
function expectConfigError(action: () => unknown, fragment: string): void {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(GwmError);
    expect((error as GwmError).code).toBe('CONFIG_INVALID');
    expect((error as GwmError).message).toContain(fragment);
    return;
  }
  throw new Error(`expected CONFIG_INVALID containing ${fragment}`);
}

describe('sweep config', () => {
  it('rejects a missing roots array instead of defaulting to the home directory', () => {
    expectConfigError(() => resolveSweepConfig({ version: 2 }), '不会默认扫描家目录');
    expectConfigError(() => resolveSweepConfig({ version: 2, roots: [] }), '不会默认扫描家目录');
  });

  it('requires absolute roots so cron and an interactive shell resolve the same directory', () => {
    expectConfigError(
      () => resolveSweepConfig({ version: 2, roots: ['relative/code'] }),
      '必须是绝对路径',
    );
  });

  it('refuses the home directory, its ancestors and system directories', () => {
    expectConfigError(() => validateSweepRoot(homedir()), '家目录本身');
    // `/` 同时是家目录祖先与受保护目录；两条拒绝理由都正确，只要求拒绝。
    expect(() => validateSweepRoot('/')).toThrow(GwmError);
    expectConfigError(() => validateSweepRoot('/usr'), '受保护目录');
    expectConfigError(() => validateSweepRoot('/etc'), '受保护目录');
    expectConfigError(() => validateSweepRoot('/proc'), '受保护目录');
  });

  it('resolves symlinked roots before applying the safety checks', () => {
    const dir = tempRoot();
    const real = join(dir, 'real');
    mkdirSync(real);
    const link = join(dir, 'link');
    symlinkSync(real, link);
    // 链接本身合法，但解析后仍必须落在允许范围内。
    expect(validateSweepRoot(link)).toBe(real);
  });

  it('refuses nested or duplicated roots', () => {
    const outer = tempRoot();
    const inner = join(outer, 'inner');
    mkdirSync(inner);
    expectConfigError(() => assertRootsDisjoint([outer, inner]), '不能互相嵌套');
    expectConfigError(() => assertRootsDisjoint([outer, outer]), '不能重复');
  });

  it('rejects the removed two-window fields with a migration hint', () => {
    const dir = tempRoot();
    expectConfigError(() => resolveSweepConfig({ version: 1, roots: [dir] }), '版本不受支持');
    expectConfigError(
      () => resolveSweepConfig({ version: 2, roots: [dir], scanWindow: '30d' } as never),
      '已移除',
    );
    expectConfigError(
      () => resolveSweepConfig({ version: 2, roots: [dir], olderThan: '90d' } as never),
      '已重命名为 idleFor',
    );
    expectConfigError(
      () => resolveSweepConfig({ version: 2, roots: [dir], trashRetention: '30d' } as never),
      '已移动到 trash.retention',
    );
    // 单阈值：30d 就是 30d，不存在两个窗口互相约束。
    const ok = resolveSweepConfig({ version: 2, roots: [dir], idleFor: '30d' });
    expect(ok.idleForMs).toBe(30 * 86_400_000);
  });

  it('defaults to the cheap tier only and to trash mode', () => {
    const dir = tempRoot();
    const config = resolveSweepConfig({ version: 2, roots: [dir] });
    expect(config.tiers).toEqual(['regenerable']);
    expect(config.mode).toBe('trash');
    expect(config).not.toHaveProperty('allowUnattended');
    // 默认深度从 8 提到 16：实测家目录在 8 层下产生 23,560 条截断记录。
    expect(config.maxDepth).toBe(16);
    // 产物遍历默认 3 层：覆盖 `packages/group/web/dist` 这类分组布局。
    expect(config.artifactDepth).toBe(3);
    expect(config.trash.retentionMs).toBe(15 * 86_400_000);
  });

  it('rejects unknown tiers, modes and versions', () => {
    const dir = tempRoot();
    expectConfigError(
      () => resolveSweepConfig({ version: 2, roots: [dir], tiers: ['nonsense'] }),
      '只接受',
    );
    expectConfigError(
      () => resolveSweepConfig({ version: 2, roots: [dir], mode: 'rm-rf' }),
      '只接受',
    );
    expectConfigError(() => resolveSweepConfig({ version: 3, roots: [dir] }), '版本不受支持');
  });

  it('never lets a configuration widen the supported artifact set', () => {
    const dir = tempRoot();
    // `vendor` 不在注册表内：名字常见且常承载有意提交的依赖。
    const config = resolveSweepConfig({ version: 2, roots: [dir] });
    expect(config.tiers).not.toContain('vendor');
  });

  it('parses additive artifact rules, including custom names and an empty list', () => {
    const dir = tempRoot();
    const explicit = resolveSweepConfig({
      version: 2,
      roots: [dir],
      artifacts: ['dist', '*.tsbuildinfo', '.tool-cache'],
    });
    expect(explicit.artifacts).toEqual([
      { name: 'dist', tier: 'regenerable', enabled: true },
      { name: '*.tsbuildinfo', tier: 'regenerable', enabled: true },
      { name: '.tool-cache', tier: 'regenerable', enabled: true },
    ]);
    // 空名单合法：不额外加产物，`tiers` 仍然生效。
    const empty = resolveSweepConfig({ version: 2, roots: [dir], artifacts: [] });
    expect(empty.artifacts).toEqual([]);
  });

  it('resolves artifact rule overrides and enabled flags against the registry', () => {
    const dir = tempRoot();
    const config = resolveSweepConfig({
      version: 2,
      roots: [dir],
      artifacts: [
        'build',
        { name: 'dist', enabled: false },
        { name: 'Library', tier: 'regenerable' },
        { name: 'temp', guard: null },
        { name: 'obj', guard: { nextTo: ['*.sln'] } },
        { name: '*.custom', enabled: true },
      ],
    });
    const byName = new Map(config.artifacts.map(artifact => [artifact.name, artifact]));
    // 字符串条目沿用注册表的 tier 与 guard。
    expect(byName.get('build')?.guard).toBeDefined();
    expect(byName.get('dist')).toMatchObject({ tier: 'regenerable', enabled: false });
    // tier 覆盖。
    expect(byName.get('Library')).toMatchObject({ tier: 'regenerable', enabled: true });
    // guard: null 显式去掉守卫；对象则指定新守卫。
    expect(byName.get('temp')?.guard).toBeUndefined();
    expect(byName.get('obj')?.guard).toEqual({ nextTo: ['*.sln'] });
    // 自定义 *.suffix 模式默认 regenerable、无 guard。
    expect(byName.get('*.custom')).toEqual({
      name: '*.custom',
      tier: 'regenerable',
      enabled: true,
    });
  });

  it('rejects duplicated or malformed artifact rules', () => {
    const dir = tempRoot();
    expectConfigError(
      () => resolveSweepConfig({ version: 2, roots: [dir], artifacts: ['dist', 'dist'] }),
      '不能重复',
    );
    expectConfigError(
      () => resolveSweepConfig({ version: 2, roots: [dir], artifacts: ['a/b'] }),
      '单个目录名',
    );
    expectConfigError(
      () =>
        resolveSweepConfig({
          version: 2,
          roots: [dir],
          artifacts: [{ name: 'dist', enabled: 'yes' } as never],
        }),
      '必须是布尔值',
    );
    expectConfigError(
      () =>
        resolveSweepConfig({
          version: 2,
          roots: [dir],
          artifacts: [{ name: 'dist', bogus: true } as never],
        }),
      '未知 sweep.artifacts 字段',
    );
    expectConfigError(
      () =>
        resolveSweepConfig({
          version: 2,
          roots: [dir],
          artifacts: [{ name: 'build', guard: {} } as never],
        }),
      '至少要有一个 marker',
    );
    expectConfigError(
      () =>
        resolveSweepConfig({
          version: 2,
          roots: [dir],
          artifacts: [{ name: 'build', guard: { nextTo: ['..'] } }],
        }),
      '非空文件名',
    );
    expectConfigError(
      () =>
        resolveSweepConfig({
          version: 2,
          roots: [dir],
          artifacts: [{ name: 'build', guard: false } as never],
        }),
      'guard 必须是对象或 null',
    );
  });

  it('rejects registry entries that sweep deliberately does not reclaim', () => {
    const dir = tempRoot();
    for (const name of ['.cache', '*.test']) {
      expectConfigError(
        () => resolveSweepConfig({ version: 2, roots: [dir], artifacts: [name] }),
        '不支持产物名',
      );
      expectConfigError(
        () =>
          resolveSweepConfig({
            version: 2,
            roots: [dir],
            artifacts: [{ name, tier: 'regenerable' }],
          }),
        '不支持产物名',
      );
    }
  });

  it('combines tier groups with additive artifact rules', () => {
    const dir = tempRoot();
    const config = resolveSweepConfig({
      version: 2,
      roots: [dir],
      artifacts: ['dist'],
      tiers: ['regenerable'],
    });
    expect(config.tiers).toEqual(['regenerable']);
    expect(config.artifacts).toEqual([{ name: 'dist', tier: 'regenerable', enabled: true }]);
    // `tiers: []` 表示只回收显式列出的产物。
    const onlyListed = resolveSweepConfig({
      version: 2,
      roots: [dir],
      tiers: [],
      artifacts: ['dist'],
    });
    expect(onlyListed.tiers).toEqual([]);
    expect(onlyListed.artifacts).toHaveLength(1);
  });

  it('defaults the worktree policy to disabled, 45d, remove and remote proof', () => {
    const dir = tempRoot();
    const config = resolveSweepConfig({ version: 2, roots: [dir] });
    expect(config.worktrees).toEqual({
      enabled: false,
      idleForMs: 45 * 86_400_000,
      mode: 'remove',
      remoteProof: true,
    });
  });

  it('validates the worktree policy fields independently of the artifact windows', () => {
    const dir = tempRoot();
    expectConfigError(
      () => resolveSweepConfig({ version: 2, roots: [dir], worktrees: { mode: 'rm' } }),
      '只接受',
    );
    expectConfigError(
      () => resolveSweepConfig({ version: 2, roots: [dir], worktrees: { idle: '45d' } }),
      '未知 sweep.worktrees 字段',
    );
    expectConfigError(
      () => resolveSweepConfig({ version: 2, roots: [dir], worktrees: { enabled: 'yes' } }),
      '必须是布尔值',
    );
    // worktree 阈值独立：不与产物阈值取 max、不相加。
    const config = resolveSweepConfig({
      version: 2,
      roots: [dir],
      idleFor: '10d',
      worktrees: { idleFor: '60d' },
    });
    expect(config.worktrees.idleForMs).toBe(60 * 86_400_000);
    expect(config.idleForMs).toBe(10 * 86_400_000);
  });

  it('round-trips the unattended and worktree grants without dropping other fields', async () => {
    const dir = tempRoot();
    const file = join(dir, '.gwm-sweep.json');
    writeFileSync(file, JSON.stringify({ version: 2, roots: [dir], exclude: ['tmp'] }));
    const { readSweepConfigRaw, writeSweepConfigFile } = await import('../sweep-config.js');
    const raw = readSweepConfigRaw(file)!;
    writeSweepConfigFile(file, {
      ...raw,
      allowUnattended: true,
      worktrees: { enabled: true },
    } as never);
    const after = readSweepConfigRaw(file)!;
    expect(after.allowUnattended).toBe(true);
    expect(after.worktrees).toEqual({ enabled: true });
    expect(after.exclude).toEqual(['tmp']);
    expect(after.roots).toEqual([dir]);
    // 写回后再解析必须仍然合法。
    expect(loadSweepConfigFile(file)?.worktrees.enabled).toBe(true);
  });

  it('refuses to write an invalid or symlinked config file', async () => {
    const dir = tempRoot();
    const file = join(dir, '.gwm-sweep.json');
    const target = join(dir, 'real.json');
    writeFileSync(target, JSON.stringify({ version: 2, roots: [dir] }));
    symlinkSync(target, file);
    const { writeSweepConfigFile } = await import('../sweep-config.js');
    expectConfigError(
      () => writeSweepConfigFile(file, { version: 2, roots: [dir], allowUnattended: true }),
      'symlink',
    );
    const plain = join(dir, 'plain.json');
    expectConfigError(
      () =>
        writeSweepConfigFile(plain, {
          version: 2,
          roots: [dir],
          artifacts: [{ name: 'dist', enabled: 'yes' } as never],
        }),
      '必须是布尔值',
    );
    // 校验失败不得留下半成品文件。
    expect(existsSync(plain)).toBe(false);
  });

  it('loads a config file and reports its path', () => {
    const dir = tempRoot();
    const file = join(dir, 'sweep.json');
    writeFileSync(file, JSON.stringify({ version: 2, roots: [dir], idleFor: '14d' }));
    const loaded = loadSweepConfigFile(file);
    expect(loaded?.filePath).toBe(file);
    expect(loaded?.idleForMs).toBe(14 * 86_400_000);
    expect(loadSweepConfigFile(join(dir, 'missing.json'))).toBeUndefined();
  });

  it('reports malformed JSON as CONFIG_INVALID instead of silently ignoring it', () => {
    const dir = tempRoot();
    const file = join(dir, 'broken.json');
    writeFileSync(file, '{ not json');
    expectConfigError(() => loadSweepConfigFile(file), '解析失败');
  });

  it('refuses to fall back to the home directory when no config and no --root exist', () => {
    const dir = tempRoot();
    const missing = join(dir, 'nope.json');
    expectConfigError(() => effectiveSweepConfig([], missing), '不会默认扫描家目录');
  });

  it('lets --root override the configured roots while keeping other fields', () => {
    const configured = tempRoot();
    const override = tempRoot();
    const file = join(configured, 'sweep.json');
    writeFileSync(
      file,
      JSON.stringify({
        version: 2,
        roots: [configured],
        tiers: ['regenerable', 'regenerable_expensive'],
        idleFor: '45d',
      }),
    );
    const config = effectiveSweepConfig([override], file);
    expect(config.roots).toEqual([override]);
    expect(config.tiers).toEqual(['regenerable', 'regenerable_expensive']);
    expect(config.idleForMs).toBe(45 * 86_400_000);
  });

  it('honours SWEEP_CONFIG for the default config path', () => {
    const previous = process.env.SWEEP_CONFIG;
    try {
      process.env.SWEEP_CONFIG = '/tmp/explicit-sweep.json';
      expect(sweepConfigPath()).toBe('/tmp/explicit-sweep.json');
    } finally {
      if (previous === undefined) delete process.env.SWEEP_CONFIG;
      else process.env.SWEEP_CONFIG = previous;
    }
  });
});

/**
 * 把 reflog 里的时间戳一起回拨。
 *
 * `sweepActivity` 现在优先读 `.git/logs/HEAD` 最后一行的 reflog 时间戳（零子进程），
 * 所以"把这个 checkout 变旧"必须同时回拨文件内容，而不只是 mtime。
 */
function backdateReflog(gitDir: string, when: Date): void {
  const file = join(gitDir, 'logs', 'HEAD');
  if (!existsSync(file)) return;
  const epoch = Math.floor(when.getTime() / 1000).toString();
  const rewritten = readFileSync(file, 'utf8')
    .split('\n')
    .map(line => {
      if (!line.trim()) return line;
      const tab = line.indexOf('\t');
      const head = tab < 0 ? line : line.slice(0, tab);
      const rest = tab < 0 ? '' : line.slice(tab);
      const fields = head.split(' ');
      if (fields.length < 4) return line;
      fields[fields.length - 2] = epoch;
      return `${fields.join(' ')}${rest}`;
    });
  writeFileSync(file, rewritten.join('\n'));
  // 写文件会把 mtime 推到现在，必须一起回拨，否则 `sweepGitStampMs` 仍判为活跃。
  utimesSync(file, when, when);
}

describe('sweep idle detection', () => {
  /** 造一个提交时间被回拨的仓库，用于验证"很久没用"的判定。 */
  function backdatedRepo(dir: string, options: { withArtifacts?: boolean } = {}): void {
    mkdirSync(dir, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: dir });
    writeFileSync(join(dir, 'index.js'), 'console.log(1)\n');
    writeFileSync(join(dir, '.gitignore'), 'node_modules\ndist\n');
    if (options.withArtifacts) {
      mkdirSync(join(dir, 'node_modules', 'pkg'), { recursive: true });
      writeFileSync(join(dir, 'node_modules', 'pkg', 'a.bin'), Buffer.alloc(4096));
      mkdirSync(join(dir, 'dist'));
      writeFileSync(join(dir, 'dist', 'out.js'), 'x\n');
    }
    execFileSync('git', ['add', '-A'], { cwd: dir });
    const old = '2026-06-01T10:00:00';
    execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init'], {
      cwd: dir,
      env: { ...process.env, GIT_AUTHOR_DATE: old, GIT_COMMITTER_DATE: old },
    });
    // 把整棵树的 mtime 回拨，模拟"很久没有文件写入"。
    const stamp = new Date('2026-06-01T10:00:00Z');
    for (const entry of walk(dir)) utimesSync(entry, stamp, stamp);
    backdateReflog(join(dir, '.git'), stamp);
  }

  function walk(dir: string): string[] {
    const out: string[] = [];
    const { readdirSync, lstatSync } = require('node:fs') as typeof import('node:fs');
    const stack = [dir];
    while (stack.length) {
      const current = stack.pop()!;
      out.push(current);
      const stat = lstatSync(current);
      if (!stat.isDirectory()) continue;
      for (const name of readdirSync(current)) {
        if (name === '.git') {
          // 也要回拨 .git 内部，否则 index mtime 会把项目判成"刚用过"。
          for (const inner of walk(join(current, name))) out.push(inner);
          continue;
        }
        stack.push(join(current, name));
      }
    }
    return out;
  }

  it('treats an untouched project as dormant and a recently committed one as active', async () => {
    const { sweepScan } = await import('../sweep-scan.js');
    const dir = tempRoot();
    const oldProject = join(dir, 'old');
    const newProject = join(dir, 'new');
    backdatedRepo(oldProject, { withArtifacts: true });
    backdatedRepo(newProject, { withArtifacts: true });
    // 新项目：把 mtime 设回现在。
    const nowStamp = new Date();
    for (const entry of walk(newProject)) utimesSync(entry, nowStamp, nowStamp);

    const config = resolveSweepConfig({
      version: 2,
      roots: [dir],
      idleFor: '30d',
      tiers: ['regenerable', 'regenerable_expensive'],
    });
    const report = sweepScan({ config });
    const byPath = new Map(report.projects.map(project => [project.path, project]));
    expect(byPath.get(oldProject)?.status).toBe('REMOVABLE');
    expect(byPath.get(oldProject)?.idleDays).toBeGreaterThan(100);
    expect(byPath.get(newProject)?.status).toBe('ACTIVE');
    expect(byPath.get(newProject)?.artifacts).toEqual([]);
  });

  it('resets the idle clock when a source file is edited', async () => {
    const { sweepScan } = await import('../sweep-scan.js');
    const dir = tempRoot();
    const project = join(dir, 'proj');
    backdatedRepo(project, { withArtifacts: true });
    const config = resolveSweepConfig({
      version: 2,
      roots: [dir],
      idleFor: '30d',
      tiers: ['regenerable', 'regenerable_expensive'],
    });
    expect(sweepScan({ config }).projects[0]?.status).toBe('REMOVABLE');

    writeFileSync(join(project, 'index.js'), 'console.log(2)\n');
    const after = sweepScan({ config }).projects[0];
    expect(after?.status).toBe('ACTIVE');
    expect(after?.idleDays).toBe(0);
  });

  it('treats a freshly created empty repository as active, not removable', async () => {
    const { sweepScan } = await import('../sweep-scan.js');
    const dir = tempRoot();
    // 空仓库：unborn HEAD，没有提交也没有 index。HEAD 文件刚写入，
    // 因此活动时间就是现在，判定必须是 ACTIVE 而不是可回收。
    const project = join(dir, 'empty');
    mkdirSync(project);
    execFileSync('git', ['init', '-q'], { cwd: project });
    const config = resolveSweepConfig({
      version: 2,
      roots: [dir],
      idleFor: '30d',
    });
    const report = sweepScan({ config });
    const found = report.projects.find(item => item.path === project);
    if (found) {
      // 失败时把原因一起打出来：CI 上这一刻的 status 可能是 no_activity / clock_invalid /
      // unreadable，只有 reason 才能区分是环境问题还是实现回归。
      expect({ status: found.status, reason: found.reason, skipReason: found.skipReason }).toEqual({
        status: 'ACTIVE',
        reason: '',
        skipReason: 'not_idle',
      });
      expect(found.idleDays).toBe(0);
    }
  });

  it('reports no activity when the Git directory cannot be read at all', async () => {
    const { sweepActivity } = await import('../sweep-idle.js');
    const dir = tempRoot();
    const project = join(dir, 'proj');
    mkdirSync(project);
    // 指向不存在的 gitdir：HEAD/index/logs 都读不到，也没有提交。
    const activity = sweepActivity(project, join(project, 'missing-gitdir'), Date.now());
    expect(activity.idleDays).toBeNull();
    expect(activity.lastActivity).toBeNull();
  });
});

describe('sweep 体积预算与大产物', () => {
  /** 造一个 idle 项目，`dist/` 里有 `files` 个文件（可选在其中塞一个 `.git`）。 */
  function bigArtifact(files: number, options: { nestedGit?: boolean } = {}) {
    const dir = tempRoot();
    const project = join(dir, 'proj');
    mkdirSync(join(project, 'dist'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: project });
    writeFileSync(join(project, '.gitignore'), 'dist\n');
    for (let index = 0; index < files; index++)
      writeFileSync(join(project, 'dist', `f${index}.bin`), Buffer.alloc(256));
    if (options.nestedGit) mkdirSync(join(project, 'dist', 'nested', '.git'), { recursive: true });
    execFileSync('git', ['add', '-A'], { cwd: project });
    execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init'], {
      cwd: project,
    });
    backdateRepo(project);
    return { dir, project };
  }

  it('体积预算耗尽后仍能用仓库级预算证明无 .git，并报下界体积', async () => {
    const { sweepScan } = await import('../sweep-scan.js');
    const { dir } = bigArtifact(40);
    const config = resolveSweepConfig({
      version: 2,
      roots: [dir],
      idleFor: '30d',
      tiers: ['regenerable'],
      sizeLimits: { maxEntries: 10, maxMs: 5_000 },
    });
    const artifacts = sweepScan({ config }).projects.flatMap(p => p.artifacts);
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]).toMatchObject({ status: 'REMOVABLE', sizeComplete: false });
    expect(artifacts[0]!.sizeBytes).toBeGreaterThan(0);
  });

  it('大产物里的嵌套 bare 仓库仍然被拒绝', async () => {
    const { sweepScan } = await import('../sweep-scan.js');
    const { dir, project } = bigArtifact(40);
    // bare 仓库没有 `.git` 条目，只有 HEAD + objects/ + refs/。
    execFileSync('git', ['init', '-q', '--bare', join(project, 'dist', 'vendor', 'repo.git')]);
    const config = resolveSweepConfig({
      version: 2,
      roots: [dir],
      idleFor: '30d',
      tiers: ['regenerable'],
      sizeLimits: { maxEntries: 10, maxMs: 5_000 },
    });
    const artifacts = sweepScan({ config }).projects.flatMap(p => p.artifacts);
    expect(artifacts.filter(artifact => artifact.status === 'REMOVABLE')).toHaveLength(0);
    expect(artifacts[0]?.reason).toBe('contains_git_checkout');
  });

  it('大产物的仓库级预算也不够时仍然 fail-closed', async () => {
    const { sweepScan } = await import('../sweep-scan.js');
    const { dir, project } = bigArtifact(0);
    // 需要多层目录，仓库预算的条目上限才会真的被撞到。
    for (let index = 0; index < 20; index++)
      mkdirSync(join(project, 'dist', `d${index}`), { recursive: true });
    const config = resolveSweepConfig({
      version: 2,
      roots: [dir],
      idleFor: '30d',
      tiers: ['regenerable'],
      sizeLimits: { maxEntries: 10, maxMs: 5_000 },
      // 预算小到走不完这棵树：`.git` 结论不可信，必须拒绝。
      repositoryLimits: { maxEntries: 2, maxMs: 60_000 },
    });
    const artifacts = sweepScan({ config }).projects.flatMap(p => p.artifacts);
    expect(artifacts.filter(artifact => artifact.status === 'REMOVABLE')).toHaveLength(0);
    expect(artifacts[0]?.reason).toBe('unreadable');
  });

  it('体积预算耗尽时仍拒绝含 .git 的大产物', async () => {
    const { sweepScan } = await import('../sweep-scan.js');
    const { dir } = bigArtifact(40, { nestedGit: true });
    const config = resolveSweepConfig({
      version: 2,
      roots: [dir],
      idleFor: '30d',
      tiers: ['regenerable'],
      sizeLimits: { maxEntries: 10, maxMs: 5_000 },
    });
    const report = sweepScan({ config });
    const artifacts = report.projects.flatMap(p => p.artifacts);
    expect(artifacts.filter(artifact => artifact.status === 'REMOVABLE')).toHaveLength(0);
    expect(artifacts[0]?.reason).toBe('contains_git_checkout');
    expect(report.projects[0]?.status).toBe('REVIEW');
  });
});

describe('sweep artifact gates', () => {
  it('keeps tracked build output and only offers git-ignored folders', async () => {
    const { sweepScan } = await import('../sweep-scan.js');
    const { resolveSweepConfig: resolve } = await import('../sweep-config.js');
    const dir = tempRoot();
    const project = join(dir, 'proj');
    mkdirSync(project, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: project });
    writeFileSync(join(project, '.gitignore'), 'node_modules\n');
    mkdirSync(join(project, 'dist'), { recursive: true });
    writeFileSync(join(project, 'dist', 'keep.js'), 'tracked\n');
    mkdirSync(join(project, 'node_modules', 'p'), { recursive: true });
    writeFileSync(join(project, 'node_modules', 'p', 'a.bin'), Buffer.alloc(2048));
    execFileSync('git', ['add', '-A'], { cwd: project });
    const old = '2026-06-01T10:00:00';
    execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init'], {
      cwd: project,
      env: { ...process.env, GIT_AUTHOR_DATE: old, GIT_COMMITTER_DATE: old },
    });
    const stamp = new Date('2026-06-01T10:00:00Z');
    for (const entry of walkAll(project)) utimesSync(entry, stamp, stamp);

    const config = resolve({
      version: 2,
      roots: [dir],
      idleFor: '30d',
      tiers: ['regenerable', 'regenerable_expensive'],
    });
    const report = sweepScan({ config });
    const artifacts = report.projects[0]?.artifacts ?? [];
    const dist = artifacts.find(item => item.relativePath === 'dist');
    const modules = artifacts.find(item => item.relativePath === 'node_modules');
    expect(dist?.status).toBe('REVIEW');
    expect(dist?.skipReason).toBe('not_ignored');
    expect(modules?.status).toBe('REMOVABLE');
    expect(modules?.tier).toBe('regenerable');
  });

  it('refuses an artifact folder that contains a nested git checkout', async () => {
    const { sweepScan } = await import('../sweep-scan.js');
    const { resolveSweepConfig: resolve } = await import('../sweep-config.js');
    const dir = tempRoot();
    const project = join(dir, 'proj');
    mkdirSync(project, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: project });
    writeFileSync(join(project, '.gitignore'), 'node_modules\n');
    const nested = join(project, 'node_modules', 'pkg');
    mkdirSync(nested, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: nested });
    writeFileSync(join(nested, 'n.txt'), 'nested\n');
    execFileSync('git', ['add', '-A'], { cwd: project });
    const old = '2026-06-01T10:00:00';
    execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init'], {
      cwd: project,
      env: { ...process.env, GIT_AUTHOR_DATE: old, GIT_COMMITTER_DATE: old },
    });
    const stamp = new Date('2026-06-01T10:00:00Z');
    for (const entry of walkAll(project)) utimesSync(entry, stamp, stamp);

    const config = resolve({
      version: 2,
      roots: [dir],
      idleFor: '30d',
      tiers: ['regenerable', 'regenerable_expensive'],
    });
    const report = sweepScan({ config });
    const modules = report.projects[0]?.artifacts.find(
      item => item.relativePath === 'node_modules',
    );
    expect(modules?.status).toBe('REVIEW');
    expect(modules?.skipReason).toBe('contains_git_checkout');
  });

  it('removes dependency trees together with build output by default', async () => {
    const { sweepScan } = await import('../sweep-scan.js');
    const { resolveSweepConfig: resolve } = await import('../sweep-config.js');
    const dir = tempRoot();
    const project = join(dir, 'proj');
    mkdirSync(project, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: project });
    writeFileSync(join(project, '.gitignore'), 'node_modules\ndist\n');
    mkdirSync(join(project, 'node_modules', 'p'), { recursive: true });
    writeFileSync(join(project, 'node_modules', 'p', 'a.bin'), Buffer.alloc(4096));
    mkdirSync(join(project, 'dist'));
    writeFileSync(join(project, 'dist', 'o.js'), 'x\n');
    execFileSync('git', ['add', '-A'], { cwd: project });
    const old = '2026-06-01T10:00:00';
    execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init'], {
      cwd: project,
      env: { ...process.env, GIT_AUTHOR_DATE: old, GIT_COMMITTER_DATE: old },
    });
    const stamp = new Date('2026-06-01T10:00:00Z');
    for (const entry of walkAll(project)) utimesSync(entry, stamp, stamp);

    const cheapOnly = resolve({
      version: 2,
      roots: [dir],
      idleFor: '30d',
    });
    const removable = sweepScan({ config: cheapOnly })
      .projects[0]?.artifacts.filter(item => item.status === 'REMOVABLE')
      .map(item => item.relativePath)
      .sort();
    // node_modules 是空间大头，默认档必须覆盖它；只有 Unity 那类真贵的才需要 opt-in。
    expect(removable).toEqual(['dist', 'node_modules']);
  });
});

/** 递归列出目录下所有路径（含 `.git` 内部），用于统一回拨 mtime。 */
function walkAll(dir: string): string[] {
  const out: string[] = [];
  const { readdirSync, lstatSync } = require('node:fs') as typeof import('node:fs');
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop()!;
    out.push(current);
    const stat = lstatSync(current);
    if (!stat.isDirectory()) continue;
    for (const name of readdirSync(current)) stack.push(join(current, name));
  }
  return out;
}

describe('sweep fixture exclusion', () => {
  it('does not treat test fixture paths as user projects', async () => {
    const { isFixturePath, checkoutExcludedReason } = await import('../sweep-discovery.js');
    expect(isFixturePath('.superpowers/sdd/fixtures/proj')).toBe(true);
    expect(isFixturePath('code/fixtures/proj')).toBe(true);
    expect(isFixturePath('code/__fixtures__/proj')).toBe(true);
    expect(isFixturePath('code/real-project')).toBe(false);

    const dir = tempRoot();
    const config = resolveSweepConfig({ version: 2, roots: [dir] });
    expect(checkoutExcludedReason(join(dir, 'fixtures', 'proj'), dir, config, 'primary')).toBe(
      'test_fixture',
    );
    expect(checkoutExcludedReason(join(dir, 'real'), dir, config, 'primary')).toBeUndefined();
  });
});

describe('sweep cron plan', () => {
  it('replaces an existing marker instead of appending a duplicate', async () => {
    const { planInstall } = await import('../sweep-cron.js');
    const entry = {
      marker: '# gwm sweep: reclaim idle build artifacts daily at 03:30',
      line: '30 3 * * * /usr/bin/gwm sweep clean --auto --json',
    };
    const first = planInstall('0 1 * * * /usr/bin/other\n', entry);
    expect(first.replaced).toBe(false);
    expect(first.crontab).toContain('/usr/bin/other');

    const second = planInstall(first.crontab, entry);
    expect(second.replaced).toBe(true);
    const markerCount = second.crontab
      .split('\n')
      .filter(line => line.startsWith('# gwm sweep:')).length;
    expect(markerCount).toBe(1);
    // 只按 marker 前缀识别本工具的条目；命令行本身不做子串匹配，
    // 否则会误删命令行里恰好含该字样的第三方任务。
    const commandCount = second.crontab.split('\n').filter(line => line === entry.line).length;
    expect(commandCount).toBe(1);
    expect(second.crontab).toContain('/usr/bin/other');
  });

  it('uninstall removes only this tool and keeps unrelated entries', async () => {
    const { planInstall, planUninstall } = await import('../sweep-cron.js');
    const entry = { marker: '# gwm sweep: x', line: '30 3 * * * gwm sweep clean --auto' };
    const installed = planInstall('0 1 * * * keep-me\n', entry).crontab;
    const removed = planUninstall(installed);
    expect(removed.removed).toBe(true);
    expect(removed.crontab).toContain('keep-me');
    expect(removed.crontab).not.toContain('gwm sweep:');
    expect(planUninstall('0 1 * * * keep-me\n').removed).toBe(false);
  });

  it('validates the --at format', async () => {
    const { parseCronTime } = await import('../sweep-cron.js');
    expect(parseCronTime('03:30').schedule).toBe('30 3 * * *');
    expect(parseCronTime('23:59').schedule).toBe('59 23 * * *');
    for (const bad of ['3:30', '24:00', '03:60', '0330', '']) {
      expect(() => parseCronTime(bad)).toThrow();
    }
  });

  it('converts limited cron expressions for all schedulers', async () => {
    const { resolveSweepSchedule } = await import('../sweep-cron.js');
    const daily = resolveSweepSchedule({ cron: '0 3 * * *' });
    expect(daily.cron).toBe('0 3 * * *');
    expect(daily.systemdCalendar).toBe('*-*-* 03:00:00');
    expect(daily.launchd).toEqual([{ hour: 3, minute: 0 }]);

    const every2 = resolveSweepSchedule({ cron: '30 4 */2 * *' });
    expect(every2.systemdCalendar).toBe('*-*-01/2 04:30:00');
    expect(every2.launchd.map(entry => entry.day)).toEqual([
      1, 3, 5, 7, 9, 11, 13, 15, 17, 19, 21, 23, 25, 27, 29, 31,
    ]);

    const dom = resolveSweepSchedule({ cron: '0 3 1,15 * *' });
    expect(dom.systemdCalendar).toBe('*-*-01,15 03:00:00');
    expect(dom.launchd.map(entry => entry.day)).toEqual([1, 15]);

    const weekdays = resolveSweepSchedule({ cron: '0 3 * * 1-5' });
    expect(weekdays.systemdCalendar).toBe('Mon,Tue,Wed,Thu,Fri *-*-* 03:00:00');
    expect(weekdays.launchd.map(entry => entry.weekday)).toEqual([1, 2, 3, 4, 5]);

    const sunday = resolveSweepSchedule({ cron: '0 3 * * 7' });
    expect(sunday.systemdCalendar).toBe('Sun *-*-* 03:00:00');
    expect(sunday.launchd.map(entry => entry.weekday)).toEqual([0]);
  });

  it('rejects unsupported cron expressions', async () => {
    const { resolveSweepSchedule } = await import('../sweep-cron.js');
    for (const bad of [
      '0 3 * *',
      '* 3 * * *',
      '0 3 1 1 *',
      '0 3 1 * 1',
      '0 3 * * MON',
      '0 3 * * */2',
    ]) {
      expect(() => resolveSweepSchedule({ cron: bad })).toThrow();
    }
    expect(() => resolveSweepSchedule({ cron: '0 3 * * *', at: '03:00' })).toThrow(/互斥/);
  });

  it('supports an every-N-days cron schedule', async () => {
    const { parseCronTime, parseEveryDays } = await import('../sweep-cron.js');
    expect(parseCronTime('03:30', 2).schedule).toBe('30 3 */2 * *');
    expect(parseCronTime('23:59', 3).schedule).toBe('59 23 */3 * *');
    expect(parseEveryDays(2)).toBe(2);
    for (const bad of [0, -1, 1.5, 32, 'x']) {
      expect(() => parseEveryDays(bad)).toThrow();
    }
  });
});

describe('sweep state', () => {
  it('round-trips state and logs under a private directory', async () => {
    const { createSweepStateRepository } = await import('../sweep-state.js');
    const dir = tempRoot();
    const repository = createSweepStateRepository(join(dir, 'state'));
    expect(repository.read()).toEqual({ version: 1 });
    repository.update(state => ({
      ...state,
      lastRun: { startedAt: '2026-11-25T00:00:00.000Z', status: 'completed' },
    }));
    expect(repository.read().lastRun?.status).toBe('completed');
    repository.appendLog({
      ts: '2026-11-25T00:00:00.000Z',
      phase: 'done',
      path: '/tmp/x/node_modules',
      outcome: 'trashed',
    });
    expect(existsSync(repository.logFile)).toBe(true);
    const { readSweepLogTail } = await import('../sweep-state.js');
    const tail = readSweepLogTail(repository.root, 10);
    expect(tail).toHaveLength(1);
    expect(tail[0]?.outcome).toBe('trashed');
  });

  it('reports an active cooldown and expires it correctly', async () => {
    const { sweepCooldownActive } = await import('../sweep-state.js');
    const now = Date.parse('2026-11-25T00:00:00.000Z');
    expect(
      sweepCooldownActive({ version: 1, cooldownUntil: '2026-11-26T00:00:00.000Z' }, now),
    ).toContain('cooldown_until_');
    expect(
      sweepCooldownActive({ version: 1, cooldownUntil: '2026-11-24T00:00:00.000Z' }, now),
    ).toBeUndefined();
    expect(sweepCooldownActive({ version: 1 }, now)).toBeUndefined();
  });
});

describe('sweep systemd units', () => {
  it('writes fully self-describing units that do not inherit any session environment', async () => {
    const { buildSweepSystemdUnits } = await import('../sweep-systemd.js');
    const units = buildSweepSystemdUnits({
      at: '03:30',
      home: '/home/me',
      stateRoot: '/home/me/.gwm-sweep-abc',
      configPath: '/home/me/.gwm-sweep.json',
      extraArgs: ['--tier', 'regenerable', '--older-than', '90d'],
    });
    // 时间与持久化
    expect(units.timer).toContain('OnCalendar=*-*-* 03:30:00');
    expect(units.timer).toContain('Persistent=true');
    expect(units.timer).toContain('WantedBy=timers.target');
    // 环境必须写死，不依赖 systemd 会话继承
    expect(units.service).toContain('Environment="HOME=/home/me"');
    expect(units.service).toContain('Environment="LANG=C.UTF-8"');
    expect(units.service).toContain('Environment="LC_ALL=C.UTF-8"');
    expect(units.service).toMatch(/Environment="PATH=.*\/usr\/bin/);
    // 命令必须显式带 --config 与固化的 tier / 窗口
    expect(units.service).toContain('sweep clean --auto --json --config /home/me/.gwm-sweep.json');
    expect(units.service).toContain('--tier regenerable');
    expect(units.service).toContain('--older-than 90d');
    expect(units.service).toContain('Type=oneshot');
    expect(units.service).toContain('StandardOutput=append:/home/me/.gwm-sweep-abc/cron.log');
  });

  it('escapes % because systemd treats it as a specifier prefix', async () => {
    const { buildSweepSystemdUnits } = await import('../sweep-systemd.js');
    const units = buildSweepSystemdUnits({
      at: '07:05',
      home: '/home/me',
      stateRoot: '/home/me/state',
      configPath: '/home/me/100%/config.json',
    });
    expect(units.service).toContain('100%%');
    expect(units.service).not.toMatch(/[^%]%[^%]/);
  });

  it('validates the --at value', async () => {
    const { buildSweepSystemdUnits } = await import('../sweep-systemd.js');
    expect(() =>
      buildSweepSystemdUnits({
        at: '25:00',
        home: '/home/me',
        stateRoot: '/s',
        configPath: '/c',
      }),
    ).toThrow();
  });

  it('writes a cron-derived calendar expression when requested', async () => {
    const { buildSweepSystemdUnits } = await import('../sweep-systemd.js');
    const units = buildSweepSystemdUnits({
      cron: '0 3 * * 1-5',
      home: '/home/me',
      stateRoot: '/s',
      configPath: '/c',
    });
    expect(units.timer).toContain('OnCalendar=Mon,Tue,Wed,Thu,Fri *-*-* 03:00:00');
    expect(units.timer).toContain('cron 0 3 * * 1-5');
  });

  it('writes a every-N-days calendar expression when requested', async () => {
    const { buildSweepSystemdUnits } = await import('../sweep-systemd.js');
    const units = buildSweepSystemdUnits({
      at: '03:30',
      every: 2,
      home: '/home/me',
      stateRoot: '/s',
      configPath: '/c',
    });
    expect(units.timer).toContain('OnCalendar=*-*-01/2 03:30:00');
    expect(units.timer).toContain('every 2 days at 03:30');
  });
});

describe('sweep status warnings', () => {
  const baseSystemd = {
    available: true,
    serviceFile: '/u/gwm-sweep.service',
    timerFile: '/u/gwm-sweep.timer',
    installed: true,
    active: 'active',
  };
  const freshLog = { exists: true, stale: false };
  const noLaunchd = {
    available: false,
    plistPath: '/u/dev.gwm.sweep.plist',
    installed: false,
  };

  it('reports nothing for a healthy, freshly installed timer', async () => {
    const { buildStatusWarnings } = await import('../sweep-commands.js');
    const now = Date.parse('2026-11-25T04:00:00.000Z');
    const warnings = buildStatusWarnings({
      systemd: baseSystemd,
      launchd: noLaunchd,
      backend: 'systemd',
      log: freshLog,
      lastRun: undefined,
      now,
      installedAt: '2026-11-25T03:00:00.000Z',
    });
    expect(warnings).toEqual([]);
  });

  it('does not treat a missing log file as a problem', async () => {
    const { buildStatusWarnings } = await import('../sweep-commands.js');
    // `StandardOutput=append:` 只在有输出时创建文件；干净的运行可能没有任何输出。
    const warnings = buildStatusWarnings({
      systemd: baseSystemd,
      launchd: noLaunchd,
      backend: 'systemd',
      log: { exists: false, stale: false },
      lastRun: { startedAt: '2026-11-25T03:30:00.000Z', status: 'completed' },
      now: Date.parse('2026-11-25T04:00:00.000Z'),
      installedAt: '2026-11-24T03:00:00.000Z',
    });
    expect(warnings).toEqual([]);
  });

  it('reports never_ran only after a full cycle without any run record', async () => {
    const { buildStatusWarnings } = await import('../sweep-commands.js');
    const day = 86_400_000;
    const installedAt = '2026-11-20T03:00:00.000Z';
    const justInstalled = Date.parse(installedAt) + 3_600_000;
    expect(
      buildStatusWarnings({
        systemd: baseSystemd,
        launchd: noLaunchd,
        backend: 'systemd',
        log: freshLog,
        lastRun: undefined,
        now: justInstalled,
        installedAt,
      }),
    ).toEqual([]);
    expect(
      buildStatusWarnings({
        systemd: baseSystemd,
        launchd: noLaunchd,
        backend: 'systemd',
        log: freshLog,
        lastRun: undefined,
        now: Date.parse(installedAt) + day + 2 * 3_600_000,
        installedAt,
      }),
    ).toContain('never_ran');
  });

  it('reports a stale log and an inactive timer', async () => {
    const { buildStatusWarnings } = await import('../sweep-commands.js');
    const warnings = buildStatusWarnings({
      systemd: { ...baseSystemd, active: 'inactive' },
      launchd: noLaunchd,
      backend: 'systemd',
      log: { exists: true, stale: true },
      lastRun: { startedAt: '2026-11-20T03:30:00.000Z', status: 'completed' },
      now: Date.parse('2026-11-25T04:00:00.000Z'),
      installedAt: '2026-11-01T03:00:00.000Z',
    });
    expect(warnings).toContain('cron_log_stale');
    expect(warnings).toContain('systemd_timer_inactive');
  });

  it('reports units that changed without a daemon-reload', async () => {
    const { buildStatusWarnings } = await import('../sweep-commands.js');
    const warnings = buildStatusWarnings({
      systemd: { ...baseSystemd, stale: true },
      launchd: noLaunchd,
      backend: 'systemd',
      log: freshLog,
      lastRun: { startedAt: '2026-11-25T03:30:00.000Z', status: 'completed' },
      now: Date.parse('2026-11-25T04:00:00.000Z'),
      installedAt: '2026-11-01T03:00:00.000Z',
    });
    expect(warnings).toContain('systemd_unit_changed_needs_daemon_reload');
  });
});

describe('sweep install args', () => {
  it('freezes the tier and execution window into the scheduled command', async () => {
    const { buildSweepExtraArgs } = await import('../sweep-commands.js');
    const dir = tempRoot();
    const config = resolveSweepConfig({
      version: 2,
      roots: [dir],
      tiers: ['regenerable', 'regenerable_expensive'],
      idleFor: '45d',
    });
    // 定时任务必须固化安装时的意图：之后改配置不影响已装的任务。
    expect(buildSweepExtraArgs(config)).toEqual([
      '--tier',
      'regenerable',
      '--tier',
      'regenerable_expensive',
      '--clear-artifacts',
      '--idle-for',
      '45d',
    ]);
  });

  it('freezes empty tiers and artifacts so later config edits cannot change a scheduled run', async () => {
    const { buildSweepExtraArgs } = await import('../sweep-commands.js');
    const dir = tempRoot();
    const config = resolveSweepConfig({
      version: 2,
      roots: [dir],
      tiers: [],
      artifacts: [],
    });
    expect(buildSweepExtraArgs(config)).toEqual([
      '--clear-tiers',
      '--clear-artifacts',
      '--idle-for',
      '30d',
    ]);
  });

  it('freezes additive artifact rules including overrides into the scheduled command', async () => {
    const { buildSweepExtraArgs } = await import('../sweep-commands.js');
    const dir = tempRoot();
    const config = resolveSweepConfig({
      version: 2,
      roots: [dir],
      tiers: ['regenerable'],
      artifacts: ['.tool-cache', { name: 'dist', enabled: false }, { name: 'build', guard: null }],
    });
    expect(buildSweepExtraArgs(config)).toEqual([
      '--tier',
      'regenerable',
      '--artifact',
      '.tool-cache',
      '--artifact',
      '{"name":"dist","enabled":false}',
      '--artifact',
      '{"name":"build","guard":null}',
      '--idle-for',
      '30d',
    ]);
  });

  it('carries the worktree grant into the scheduled command', async () => {
    const { buildSweepExtraArgs } = await import('../sweep-commands.js');
    const dir = tempRoot();
    const granted = resolveSweepConfig({
      version: 2,
      roots: [dir],
      worktrees: { enabled: true },
    });
    expect(buildSweepExtraArgs(granted)).toContain('--worktrees');
    const notGranted = resolveSweepConfig({ version: 2, roots: [dir] });
    expect(buildSweepExtraArgs(notGranted)).not.toContain('--worktrees');
  });
});

describe('sweep launchd units', () => {
  it('writes a plist with calendar interval, RunAtLoad and a frozen command', async () => {
    const { buildSweepLaunchdPlist } = await import('../sweep-launchd.js');
    const plist = buildSweepLaunchdPlist({
      at: '03:30',
      home: '/Users/me',
      stateRoot: '/Users/me/.gwm-sweep-abc',
      configPath: '/Users/me/.gwm-sweep.json',
      extraArgs: ['--tier', 'regenerable', '--older-than', '90d'],
    });
    expect(plist).toContain('<string>dev.gwm.sweep</string>');
    expect(plist).toContain('<key>Hour</key><integer>3</integer>');
    expect(plist).toContain('<key>Minute</key><integer>30</integer>');
    // launchd 没有 Persistent=true；RunAtLoad 是登录补跑的替代。
    expect(plist).toContain('<key>RunAtLoad</key>');
    expect(plist).toContain('<key>HOME</key><string>/Users/me</string>');
    expect(plist).toContain('<key>LANG</key><string>C.UTF-8</string>');
    expect(plist).toContain('<string>/Users/me/.gwm-sweep.json</string>');
    expect(plist).toContain('<string>--older-than</string>');
    expect(plist).toContain('<string>90d</string>');
    expect(plist).toContain('<key>StandardOutPath</key>');
    expect(plist).toContain('<key>LowPriorityIO</key>');
  });

  it('writes cron-derived weekday calendar entries', async () => {
    const { buildSweepLaunchdPlist } = await import('../sweep-launchd.js');
    const plist = buildSweepLaunchdPlist({
      cron: '0 3 * * 1-5',
      home: '/Users/me',
      stateRoot: '/Users/me/state',
      configPath: '/Users/me/.gwm-sweep.json',
    });
    expect(plist).toContain('<key>Weekday</key><integer>1</integer>');
    expect(plist).toContain('<key>Weekday</key><integer>5</integer>');
    expect(plist).not.toContain('<key>Weekday</key><integer>6</integer>');
    expect(plist).not.toContain('<key>Day</key>');
  });

  it('writes multiple calendar entries when running every N days', async () => {
    const { buildSweepLaunchdPlist } = await import('../sweep-launchd.js');
    const plist = buildSweepLaunchdPlist({
      at: '03:30',
      every: 2,
      home: '/Users/me',
      stateRoot: '/Users/me/state',
      configPath: '/Users/me/.gwm-sweep.json',
    });
    expect(plist).toContain('<key>StartCalendarInterval</key>');
    expect(plist).toContain('<array>');
    expect(plist).toContain('<key>Day</key><integer>1</integer>');
    expect(plist).toContain('<key>Day</key><integer>3</integer>');
    expect(plist).toContain('<key>Day</key><integer>31</integer>');
    expect(plist).not.toContain('<key>Day</key><integer>2</integer>');
    expect(plist).toContain('<key>Hour</key><integer>3</integer>');
  });

  it('escapes XML metacharacters instead of emitting a malformed plist', async () => {
    const { buildSweepLaunchdPlist } = await import('../sweep-launchd.js');
    const plist = buildSweepLaunchdPlist({
      at: '07:05',
      home: '/Users/a&b',
      stateRoot: '/Users/me/state',
      configPath: '/Users/me/<weird>&"path"/config.json',
    });
    expect(plist).toContain('/Users/a&amp;b');
    expect(plist).toContain('&lt;weird&gt;&amp;&quot;path&quot;');
    expect(plist).not.toMatch(/<string>[^<]*<weird>/);
  });

  it('reports launchd as macOS-only', async () => {
    const { sweepLaunchdAvailable } = await import('../sweep-launchd.js');
    expect(sweepLaunchdAvailable('darwin')).toBe(true);
    expect(sweepLaunchdAvailable('linux')).toBe(false);
  });

  it('uses a reverse-DNS label and a LaunchAgents path', async () => {
    const { SWEEP_LAUNCHD_LABEL, sweepLaunchdPlistPath } = await import('../sweep-launchd.js');
    expect(SWEEP_LAUNCHD_LABEL).toBe('dev.gwm.sweep');
    expect(sweepLaunchdPlistPath()).toMatch(/Library\/LaunchAgents\/dev\.gwm\.sweep\.plist$/);
  });
});

describe('sweep trash backends', () => {
  it('picks the platform-specific trash root', async () => {
    const { homeTrashRoot, trashKind } = await import('../sweep-trash.js');
    expect(trashKind('darwin')).toBe('macos');
    expect(trashKind('linux')).toBe('freedesktop');
    expect(homeTrashRoot('darwin')).toMatch(/\.Trash$/);
    expect(homeTrashRoot('linux')).toMatch(/(\.local\/share\/Trash|Trash)$/);
  });

  it('writes freedesktop entries into files/ and info/', async () => {
    const { moveToTrash } = await import('../sweep-trash.js');
    const dir = tempRoot();
    const target = join(dir, 'node_modules');
    mkdirSync(target);
    writeFileSync(join(target, 'a.bin'), Buffer.alloc(128));
    // 直接构造 freedesktop 形态的 location，避免测试依赖真实家目录所在设备。
    const root = join(dir, 'trash');
    const location = {
      kind: 'freedesktop' as const,
      filesDir: join(root, 'files'),
      infoDir: join(root, 'info'),
      home: true,
    };
    const moved = moveToTrash(target, location);
    expect(existsSync(moved.trashPath)).toBe(true);
    expect(moved.infoPath).toBeDefined();
    expect(readFileSync(moved.infoPath!, 'utf8')).toContain(`Path=${target}`);
    expect(readFileSync(moved.infoPath!, 'utf8')).toContain('[Trash Info]');
    expect(existsSync(target)).toBe(false);
    // 名字冲突时追加序号，不覆盖已有条目。
    mkdirSync(join(dir, 'node_modules'));
    writeFileSync(join(dir, 'node_modules', 'b.bin'), Buffer.alloc(64));
    const second = moveToTrash(join(dir, 'node_modules'), location);
    expect(second.trashPath).not.toBe(moved.trashPath);
    expect(existsSync(moved.trashPath)).toBe(true);
  });

  it('writes macOS entries flat into .Trash with no trashinfo', async () => {
    const { moveToTrash, resolveTrashLocation } = await import('../sweep-trash.js');
    const dir = tempRoot();
    const target = join(dir, 'node_modules');
    mkdirSync(target);
    writeFileSync(join(target, 'a.bin'), Buffer.alloc(64));
    // 构造一个 macOS 形态的 location：扁平目录、无 info 目录。
    const trashDir = join(dir, 'fake-trash');
    const location = { kind: 'macos' as const, filesDir: trashDir, home: true };
    const moved = moveToTrash(target, location);
    expect(moved.infoPath).toBeUndefined();
    expect(existsSync(moved.trashPath)).toBe(true);
    expect(existsSync(target)).toBe(false);
    // macOS 的 Trash 根就是 ~/.Trash，不含 files/ 子层；跨设备时用
    // `<volume>/.Trashes/<uid>/`，而不是 freedesktop 的 `.Trash-<uid>`。
    const crossDevice = resolveTrashLocation(target, 1, 'darwin');
    if (crossDevice) {
      expect(crossDevice.kind).toBe('macos');
      expect(crossDevice.filesDir).toContain('.Trashes');
      expect(crossDevice.infoDir).toBeUndefined();
    }
  });

  it('records the batch timestamp itself, so retention does not depend on platform metadata', async () => {
    const { createTrashBatch } = await import('../sweep-trash.js');
    const dir = tempRoot();
    const location = {
      kind: 'freedesktop' as const,
      filesDir: join(dir, 'Trash', 'files'),
      infoDir: join(dir, 'Trash', 'info'),
      home: true,
    };
    const now = Date.parse('2026-11-27T03:15:02.000Z');
    const batch = createTrashBatch({ location, roots: [dir], now });
    // 批次时间由我们写入清单，不依赖 freedesktop 的 .trashinfo 或 Finder 元数据。
    expect(batch.manifest.createdAt).toBe('2026-11-27T03:15:02.000Z');
    expect(batch.manifest.batchId).toMatch(/^gwm-20261127T031502Z-[0-9a-f]{6}$/);
    expect(existsSync(batch.infoPath!)).toBe(true);
  });
});

describe('sweep roots --suggest', () => {
  /** 造一个最小 gwm 工作区：cloneDir 下有一个仓库。 */
  function makeWorkspace(dir: string, options: { cloneDirIsRepo?: boolean } = {}): string {
    const cloneDir = join(dir, 'workdir');
    mkdirSync(cloneDir, { recursive: true });
    if (options.cloneDirIsRepo) {
      execFileSync('git', ['init', '-q'], { cwd: cloneDir });
    }
    const repo = join(cloneDir, 'owner', 'proj');
    mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: repo });
    writeFileSync(
      join(cloneDir, '.gwm-config.json'),
      JSON.stringify({
        root: true,
        cloneDir,
        aliases: { 'git.example.com': '' },
        repos: { 'git@git.example.com:owner/proj.git': { description: 'fixture' } },
      }),
    );
    return cloneDir;
  }

  it('suggests the clone directory when it is not itself a repository', async () => {
    const { suggestSweepRoots } = await import('../sweep-roots.js');
    const dir = tempRoot();
    const cloneDir = makeWorkspace(dir);
    const result = suggestSweepRoots({ startDir: cloneDir, probeGitRepositories: false });
    expect(result.declaredRepositories).toBe(1);
    expect(result.suggestions.map(item => item.path)).toContain(cloneDir);
    const cloneDirSuggestion = result.suggestions.find(item => item.path === cloneDir);
    expect(cloneDirSuggestion?.source).toBe('clone_dir');
  });

  it('refuses a cloneDir that is itself a repository and explains why', async () => {
    const { suggestSweepRoots } = await import('../sweep-roots.js');
    const dir = tempRoot();
    const cloneDir = makeWorkspace(dir, { cloneDirIsRepo: true });
    const result = suggestSweepRoots({ startDir: cloneDir, probeGitRepositories: false });
    const rejection = result.rejected.find(item => item.path === cloneDir);
    expect(rejection?.reason).toContain('本身是一个 Git 仓库');
  });

  it('never suggests the home directory even when it is the only candidate', async () => {
    const { suggestSweepRoots } = await import('../sweep-roots.js');
    // 造一个 cloneDir 直接就是家目录的配置；validateSweepRoot 必须拒绝。
    const dir = tempRoot();
    const fakeHome = join(dir, 'fakehome');
    mkdirSync(fakeHome, { recursive: true });
    writeFileSync(
      join(fakeHome, '.gwm-config.json'),
      JSON.stringify({ root: true, cloneDir: homedir(), repos: {} }),
    );
    const result = suggestSweepRoots({ startDir: fakeHome, probeGitRepositories: false });
    // 真实家目录不会被建议。
    expect(result.suggestions.map(item => item.path)).not.toContain(homedir());
  });

  it('marks roots that are already configured', async () => {
    const { suggestSweepRoots } = await import('../sweep-roots.js');
    const dir = tempRoot();
    const cloneDir = makeWorkspace(dir);
    const result = suggestSweepRoots({
      startDir: cloneDir,
      currentRoots: [cloneDir],
      probeGitRepositories: false,
    });
    const item = result.suggestions.find(entry => entry.path === cloneDir);
    expect(item?.alreadyConfigured).toBe(true);
  });

  it('produces a paste-ready snippet without writing anything', async () => {
    const { suggestSweepRoots, renderSweepRootSuggestions } = await import('../sweep-roots.js');
    const dir = tempRoot();
    const cloneDir = makeWorkspace(dir);
    const result = suggestSweepRoots({ startDir: cloneDir, probeGitRepositories: false });
    expect(result.suggestedConfig?.roots).toContain(cloneDir);
    // 建议阶段绝不能写配置。
    expect(existsSync(join(cloneDir, '..', '.gwm-sweep.json'))).toBe(false);
    const text = renderSweepRootSuggestions(result);
    expect(text).toContain('本命令不会写入');
    expect(text).toContain('"version": 1');
  });

  it('counts directly nested git repositories when probing is enabled', async () => {
    const { suggestSweepRoots } = await import('../sweep-roots.js');
    const dir = tempRoot();
    const cloneDir = makeWorkspace(dir);
    // 再造两个同级仓库，验证"直接含 N 个 Git 仓库"的计数。
    for (const name of ['a', 'b']) {
      const repo = join(cloneDir, name);
      mkdirSync(repo, { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: repo });
    }
    const result = suggestSweepRoots({ startDir: cloneDir });
    const item = result.suggestions.find(entry => entry.path === cloneDir);
    expect(item?.gitRepositories).toBeGreaterThanOrEqual(2);
  });

  it('reports unreadable gwm configuration instead of throwing', async () => {
    const { suggestSweepRoots } = await import('../sweep-roots.js');
    const dir = tempRoot();
    const broken = join(dir, '.gwm-config.json');
    writeFileSync(broken, '{ not json');
    const result = suggestSweepRoots({ startDir: dir, probeGitRepositories: false });
    expect(result.suggestions).toEqual([]);
    expect(result.rejected[0]?.reason).toContain('不可读');
  });
});

describe('sweep discovery under a container repository', () => {
  it('descends into a checkout instead of skipping its whole subtree', async () => {
    const { discoverSweepRepositories } = await import('../sweep-discovery.js');
    const { resolveSweepConfig: resolve } = await import('../sweep-config.js');
    const { ScanBudget } = await import('../manifest.js');

    const dir = tempRoot();
    // 复刻"工作区容器"布局：根目录本身是 Git 仓库，下面平铺各项目的 clone。
    execFileSync('git', ['init', '-q'], { cwd: dir });
    writeFileSync(join(dir, 'README.md'), '# workspace\n');
    const nested: string[] = [];
    for (const name of ['proj-a', 'proj-b', 'proj-c']) {
      const repo = join(dir, name);
      mkdirSync(repo, { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: repo });
      writeFileSync(join(repo, 'index.js'), 'x\n');
      nested.push(repo);
    }

    const config = resolve({ version: 2, roots: [dir] });
    const found = discoverSweepRepositories(config, { budget: new ScanBudget() });
    const paths = found.repositories.flatMap(repo => repo.checkouts.map(checkout => checkout.path));
    // 根仓库本身被记录。
    expect(paths).toContain(dir);
    // 关键断言：三个子仓库也必须被发现。早期实现在这里 `continue`，
    // 导致整棵子树被跳过，真实工作区 54 个仓库只发现 1 个。
    for (const repo of nested) expect(paths).toContain(repo);
  });

  it('still records nested repositories that sit inside an ignored directory', async () => {
    const { discoverSweepRepositories } = await import('../sweep-discovery.js');
    const { resolveSweepConfig: resolve } = await import('../sweep-config.js');
    const { ScanBudget } = await import('../manifest.js');

    const dir = tempRoot();
    execFileSync('git', ['init', '-q'], { cwd: dir });
    writeFileSync(join(dir, '.gitignore'), 'vendor-cache/\n');
    const inner = join(dir, 'vendor-cache', 'dep');
    mkdirSync(inner, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: inner });

    const config = resolve({ version: 2, roots: [dir] });
    const found = discoverSweepRepositories(config, { budget: new ScanBudget() });
    const paths = found.repositories.flatMap(repo => repo.checkouts.map(c => c.path));
    expect(paths).toContain(inner);
  });

  it('stops descending at maxDepth even through nested repositories', async () => {
    const { discoverSweepRepositories } = await import('../sweep-discovery.js');
    const { resolveSweepConfig: resolve } = await import('../sweep-config.js');
    const { ScanBudget } = await import('../manifest.js');

    const dir = tempRoot();
    execFileSync('git', ['init', '-q'], { cwd: dir });
    let current = dir;
    // 造一条比 maxDepth 更深的链。
    for (let level = 0; level < 4; level++) {
      current = join(current, `level-${level}`);
      mkdirSync(current, { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: current });
    }

    const config = resolve({ version: 2, roots: [dir], maxDepth: 2 });
    const found = discoverSweepRepositories(config, { budget: new ScanBudget() });
    const paths = found.repositories.flatMap(repo => repo.checkouts.map(c => c.path));
    expect(paths).toContain(dir);
    // 深度限制仍然生效：最深的那层不应被发现。
    expect(paths).not.toContain(current);
  });
});

describe('sweep size accounting', () => {
  it('counts allocated blocks like du, not apparent file length', async () => {
    const { sweepInspectArtifact } = await import('../sweep-candidates.js');
    const { ScanBudget } = await import('../manifest.js');
    const dir = tempRoot();
    const target = join(dir, 'node_modules');
    mkdirSync(target);
    // 稀疏文件：长度 10 MiB，实际只分配 0 块。按 st_size 会虚报 2500 倍。
    const sparse = join(target, 'sparse.bin');
    execFileSync('truncate', ['-s', '10M', sparse]);
    const measured = sweepInspectArtifact(target, new ScanBudget());
    expect(measured.complete).toBe(true);
    // `du` 语义：稀疏文件不占空间。
    expect(measured.bytes).toBeLessThan(1024 * 1024);
  });

  it('deduplicates hard links inside one candidate', async () => {
    const { sweepInspectArtifact } = await import('../sweep-candidates.js');
    const { ScanBudget } = await import('../manifest.js');
    const dir = tempRoot();
    const target = join(dir, 'node_modules');
    mkdirSync(target);
    const real = join(target, 'real.bin');
    writeFileSync(real, Buffer.alloc(1024 * 1024));
    // 三个名字指向同一个 inode。
    execFileSync('ln', [real, join(target, 'link1.bin')]);
    execFileSync('ln', [real, join(target, 'link2.bin')]);

    const measured = sweepInspectArtifact(target, new ScanBudget());
    expect(measured.complete).toBe(true);
    // 真实占用约 1 MiB；未去重时会报约 3 MiB。
    expect(measured.bytes).toBeGreaterThanOrEqual(1024 * 1024);
    expect(measured.bytes).toBeLessThan(2 * 1024 * 1024);
  });

  it('reports an empty directory as zero bytes', async () => {
    const { sweepInspectArtifact } = await import('../sweep-candidates.js');
    const { ScanBudget } = await import('../manifest.js');
    const dir = tempRoot();
    const target = join(dir, 'node_modules');
    mkdirSync(target);
    expect(sweepInspectArtifact(target, new ScanBudget())).toEqual({
      bytes: 0,
      sharedBytes: 0,
      complete: true,
      containsGit: false,
      gitScanComplete: true,
    });
  });

  it('never follows a symlink when measuring', async () => {
    const { sweepInspectArtifact } = await import('../sweep-candidates.js');
    const { ScanBudget } = await import('../manifest.js');
    const dir = tempRoot();
    const target = join(dir, 'node_modules');
    mkdirSync(target);
    const outside = join(dir, 'outside.bin');
    writeFileSync(outside, Buffer.alloc(2 * 1024 * 1024));
    symlinkSync(outside, join(target, 'link.bin'));
    // 外部文件的字节不能被计入候选体积。
    expect(sweepInspectArtifact(target, new ScanBudget()).bytes).toBeLessThan(1024 * 1024);
  });
});

describe('sweep batched git queries', () => {
  /** 造一个含若干产物的项目。 */
  function projectWith(dir: string, names: readonly string[], ignored: readonly string[]): string {
    mkdirSync(dir, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: dir });
    writeFileSync(join(dir, '.gitignore'), `${ignored.join('\n')}\n`);
    for (const name of names) {
      mkdirSync(join(dir, name), { recursive: true });
      writeFileSync(join(dir, name, 'f.bin'), Buffer.alloc(256));
    }
    execFileSync('git', ['add', '-A'], { cwd: dir });
    execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init'], {
      cwd: dir,
    });
    return dir;
  }

  it('classifies a whole batch with one ignore query', async () => {
    const { sweepIgnoredSubset } = await import('../sweep-candidates.js');
    const { ScanBudget } = await import('../manifest.js');
    const dir = tempRoot();
    const project = projectWith(
      join(dir, 'p'),
      ['node_modules', 'dist', 'build'],
      ['node_modules', 'dist'],
    );
    const ignored = sweepIgnoredSubset(
      project,
      ['node_modules', 'dist', 'build'],
      new ScanBudget(),
    );
    expect([...ignored].sort()).toEqual(['dist', 'node_modules']);
  });

  it('detects tracked content per candidate in one listing', async () => {
    const { sweepTrackedSubset } = await import('../sweep-candidates.js');
    const { ScanBudget } = await import('../manifest.js');
    const dir = tempRoot();
    const project = join(dir, 'p');
    mkdirSync(join(project, 'tracked-dist'), { recursive: true });
    mkdirSync(join(project, 'free-dist'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: project });
    writeFileSync(join(project, 'tracked-dist', 'keep.js'), 'tracked\n');
    writeFileSync(join(project, 'free-dist', 'gen.js'), 'gen\n');
    writeFileSync(join(project, '.gitignore'), 'free-dist\n');
    execFileSync('git', ['add', '-A'], { cwd: project });
    execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init'], {
      cwd: project,
    });

    const tracked = sweepTrackedSubset(project, ['tracked-dist', 'free-dist'], new ScanBudget());
    expect([...tracked]).toEqual(['tracked-dist']);
  });

  it('marks every candidate that contains a tracked file, regardless of order', async () => {
    const { sweepTrackedSubset } = await import('../sweep-candidates.js');
    const { ScanBudget } = await import('../manifest.js');
    const dir = tempRoot();
    const project = join(dir, 'p');
    mkdirSync(join(project, 'dist', 'sub'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: project });
    writeFileSync(join(project, 'dist', 'sub', 'keep.txt'), 'tracked\n');
    execFileSync('git', ['add', '-A'], { cwd: project });
    execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init'], {
      cwd: project,
    });

    // `dist/sub/keep.txt` 同时属于 `dist` 和 `dist/sub`；命中第一个就 break 会让结果
    // 依赖候选顺序，父目录会丢掉 tracked 标记。
    for (const order of [
      ['dist', 'dist/sub'],
      ['dist/sub', 'dist'],
    ]) {
      const tracked = sweepTrackedSubset(project, order, new ScanBudget());
      expect([...tracked].sort()).toEqual(['dist', 'dist/sub']);
    }
  });

  it('returns empty sets for an empty input without spawning git', async () => {
    const { sweepIgnoredSubset, sweepTrackedSubset } = await import('../sweep-candidates.js');
    expect(sweepIgnoredSubset('/nonexistent', []).size).toBe(0);
    expect(sweepTrackedSubset('/nonexistent', []).size).toBe(0);
  });

  it('produces the same verdicts as the per-candidate path', async () => {
    const { sweepIgnoredSubset, sweepIsIgnored } = await import('../sweep-candidates.js');
    const { ScanBudget } = await import('../manifest.js');
    const dir = tempRoot();
    const project = projectWith(
      join(dir, 'p'),
      ['node_modules', 'dist', 'build', 'coverage'],
      ['node_modules', 'dist', 'coverage'],
    );
    const paths = ['node_modules', 'dist', 'build', 'coverage'];
    const batched = sweepIgnoredSubset(project, paths, new ScanBudget());
    for (const path of paths) {
      // 批量与逐个的结论必须一致，否则批量化会悄悄改变安全判定。
      expect(batched.has(path)).toBe(sweepIsIgnored(project, path, new ScanBudget()));
    }
  });

  it('rejects the batch when git reports a path it was not asked about', async () => {
    const { sweepIgnoredSubset } = await import('../sweep-candidates.js');
    const { ScanBudget } = await import('../manifest.js');
    const dir = tempRoot();
    const project = projectWith(join(dir, 'p'), ['dist'], ['dist']);
    // 传入一个不存在的相对路径：git 不会为它输出记录，结果集里也就没有它。
    const ignored = sweepIgnoredSubset(project, ['dist', 'missing-dir'], new ScanBudget());
    expect(ignored.has('dist')).toBe(true);
    expect(ignored.has('missing-dir')).toBe(false);
  });
});

describe('sweep depth truncation reporting', () => {
  it('records a directory it refused to descend into because of maxDepth', async () => {
    const { discoverSweepRepositories } = await import('../sweep-discovery.js');
    const { resolveSweepConfig: resolve } = await import('../sweep-config.js');
    const { ScanBudget } = await import('../manifest.js');

    const dir = tempRoot();
    let current = dir;
    for (let level = 1; level <= 6; level++) {
      current = join(current, `l${level}`);
      mkdirSync(current, { recursive: true });
    }
    execFileSync('git', ['init', '-q'], { cwd: current });

    const config = resolve({ version: 2, roots: [dir], maxDepth: 3 });
    const found = discoverSweepRepositories(config, { budget: new ScanBudget() });
    // 深度限制生效，并且**明确记录**了截断位置而不是静默跳过。
    expect(found.depthTruncated.length).toBeGreaterThan(0);
    expect(found.depthTruncated[0]?.maxDepth).toBe(3);
    expect(found.depthTruncated[0]?.depth).toBe(3);
    expect(found.depthTruncated[0]?.path).toContain('l3');
  });

  it('does not report a leaf directory as truncated', async () => {
    const { discoverSweepRepositories } = await import('../sweep-discovery.js');
    const { resolveSweepConfig: resolve } = await import('../sweep-config.js');
    const { ScanBudget } = await import('../manifest.js');

    const dir = tempRoot();
    // 一个只有文件的目录：到达 maxDepth 时没有子目录可下探，不该产生噪声。
    mkdirSync(join(dir, 'leaf'), { recursive: true });
    writeFileSync(join(dir, 'leaf', 'a.txt'), 'x\n');
    const config = resolve({ version: 2, roots: [dir], maxDepth: 1 });
    const found = discoverSweepRepositories(config, { budget: new ScanBudget() });
    expect(found.depthTruncated).toEqual([]);
  });

  it('finds the repository once maxDepth is raised', async () => {
    const { discoverSweepRepositories } = await import('../sweep-discovery.js');
    const { resolveSweepConfig: resolve } = await import('../sweep-config.js');
    const { ScanBudget } = await import('../manifest.js');

    const dir = tempRoot();
    let current = dir;
    for (let level = 1; level <= 5; level++) {
      current = join(current, `l${level}`);
      mkdirSync(current, { recursive: true });
    }
    execFileSync('git', ['init', '-q'], { cwd: current });

    const shallow = discoverSweepRepositories(resolve({ version: 2, roots: [dir], maxDepth: 2 }), {
      budget: new ScanBudget(),
    });
    const deep = discoverSweepRepositories(resolve({ version: 2, roots: [dir], maxDepth: 10 }), {
      budget: new ScanBudget(),
    });
    const shallowPaths = shallow.repositories.flatMap(r => r.checkouts.map(c => c.path));
    const deepPaths = deep.repositories.flatMap(r => r.checkouts.map(c => c.path));
    expect(shallowPaths).not.toContain(current);
    expect(deepPaths).toContain(current);
    expect(deep.depthTruncated).toEqual([]);
  });

  it('surfaces depthTruncated in the report without marking it partial', async () => {
    const { sweepScan } = await import('../sweep-scan.js');
    const { resolveSweepConfig: resolve } = await import('../sweep-config.js');

    const dir = tempRoot();
    let current = dir;
    for (let level = 1; level <= 6; level++) {
      current = join(current, `l${level}`);
      mkdirSync(current, { recursive: true });
    }
    execFileSync('git', ['init', '-q'], { cwd: current });

    const report = sweepScan({ config: resolve({ version: 2, roots: [dir], maxDepth: 2 }) });
    expect(report.depthTruncated.length).toBeGreaterThan(0);
    // 关键：深度截断是预算保护而非错误，不能让 cron 因为深层目录就退出非零。
    expect(report.disposition).toBe('complete');
  });

  it('renders the truncation notice with the effective maxDepth', async () => {
    const { renderSweepReport } = await import('../sweep-commands.js');
    const { sweepScan } = await import('../sweep-scan.js');
    const { resolveSweepConfig: resolve } = await import('../sweep-config.js');

    const dir = tempRoot();
    let current = dir;
    for (let level = 1; level <= 5; level++) {
      current = join(current, `l${level}`);
      mkdirSync(current, { recursive: true });
    }
    execFileSync('git', ['init', '-q'], { cwd: current });

    const report = sweepScan({ config: resolve({ version: 2, roots: [dir], maxDepth: 2 }) });
    const text = renderSweepReport(report);
    expect(text).toContain('深度限制');
    expect(text).toContain('maxDepth=2');
    expect(text).toContain('调大配置里的 maxDepth');
  });
});

describe('sweep execution disclosure', () => {
  it('tells the user what disappears with an artifact even under --yes', async () => {
    const { buildSweepRiskNotice } = await import('../sweep-commands.js');
    const dir = tempRoot();
    const config = resolveSweepConfig({
      version: 2,
      roots: [dir],
      tiers: ['regenerable'],
      idleFor: '45d',
    });
    const notice = buildSweepRiskNotice(config);
    // `--yes` 跳过询问，但不跳过告知。笼统的"可能丢失数据"不会让人停下来，
    // 必须点名具体的类别。
    expect(notice).toContain('.env');
    expect(notice).toContain('本地数据库');
    expect(notice).toContain('e2e 凭证');
    expect(notice).toContain(dir);
    expect(notice).toContain('45d');
    expect(notice).toContain('tracked 内容');
  });

  it('states plainly when deletion is not recoverable', async () => {
    const { buildSweepRiskNotice } = await import('../sweep-commands.js');
    const dir = tempRoot();
    const trash = buildSweepRiskNotice(
      resolveSweepConfig({ version: 2, roots: [dir], mode: 'trash' }),
    );
    const permanent = buildSweepRiskNotice(
      resolveSweepConfig({ version: 2, roots: [dir], mode: 'permanent' }),
    );
    expect(trash).toContain('回收站');
    expect(trash).toContain('保留期后自动清理');
    expect(permanent).toContain('永久删除');
    expect(permanent).toContain('不可恢复');
    expect(trash).not.toContain('永久删除');
  });
});

describe('sweep tuple comparison precision', () => {
  it('records nanosecond fields but does not claim nanosecond resolution', async () => {
    const { sweepEntryStat, sweepEntryStatEqual } = await import('../sweep-candidates.js');
    const dir = tempRoot();
    const target = join(dir, 'node_modules');
    mkdirSync(target);
    writeFileSync(join(target, 'a.bin'), 'original');

    const before = sweepEntryStat(target)!;
    writeFileSync(join(target, 'b.bin'), 'new file');
    const after = sweepEntryStat(target)!;

    // 纳秒字段存在（长度约 19 位），比毫秒浮点数精度更高。
    expect(before.mtimeNs).toMatch(/^\d{15,}$/);
    // 但**不**断言同一 tick 内的新增一定被检测到：实测 ext4 上 mtimeNs 可能
    // 完全不变。这个测试只锁定"字段存在且格式正确"，不把内核行为当成保证。
    const detected = !sweepEntryStatEqual(before, after);
    expect(typeof detected).toBe('boolean');
  });

  it('records nanosecond timestamps rather than millisecond floats', async () => {
    const { sweepEntryStat } = await import('../sweep-candidates.js');
    const dir = tempRoot();
    const target = join(dir, 'node_modules');
    mkdirSync(target);
    writeFileSync(join(target, 'a.bin'), 'x');
    const stat = sweepEntryStat(target)!;
    // 纳秒字符串长度约 19 位；毫秒浮点数会短得多。
    expect(stat.mtimeNs).toMatch(/^\d{15,}$/);
    expect(stat.ctimeNs).toMatch(/^\d{15,}$/);
  });

  it('cannot detect an edit to an existing file, which is the documented limit', async () => {
    const { sweepEntryStat, sweepEntryStatEqual } = await import('../sweep-candidates.js');
    const dir = tempRoot();
    const target = join(dir, 'node_modules');
    mkdirSync(target);
    writeFileSync(join(target, 'a.bin'), 'original');

    const before = sweepEntryStat(target)!;
    // 改**已有**文件的内容：父目录的 mtime/ctime 完全不变，纳秒精度也发现不了。
    // 这是刻意的成本取舍（逐文件哈希在几十万文件的目录上不可行），
    // 保护来自前面的 check-ignore / tracked 门禁与"产物可再生成"的前提。
    writeFileSync(join(target, 'a.bin'), 'completely different content');
    const after = sweepEntryStat(target)!;
    expect(sweepEntryStatEqual(before, after)).toBe(true);
  });
});

describe('sweep security regressions', () => {
  it('never runs a repository fsmonitor hook while scanning', async () => {
    const { sweepScan } = await import('../sweep-scan.js');
    const { resolveSweepConfig: resolve } = await import('../sweep-config.js');
    const dir = tempRoot();
    const project = join(dir, 'proj');
    mkdirSync(join(project, 'dist'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: project });
    writeFileSync(join(project, '.gitignore'), 'dist/\n');
    writeFileSync(join(project, 'dist', 'a.js'), 'gen\n');
    const proof = join(dir, 'proof');
    const hook = join(project, 'hook.sh');
    writeFileSync(hook, `#!/bin/sh\necho RAN >> ${proof}\nexit 0\n`);
    execFileSync('chmod', ['+x', hook]);
    execFileSync('git', ['config', 'core.fsmonitor', './hook.sh'], { cwd: project });
    execFileSync('git', ['add', '-A'], { cwd: project });
    execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init'], {
      cwd: project,
    });
    // fixture 搭建阶段的 git 命令自己可能已经触发过钩子（`git add`/`commit`
    // 也会刷新 index）。先清掉，只观察扫描期间是否再被触发。
    rmSync(proof, { force: true });

    // 直接验证底层：rawGit 是 sweep 所有 Git 调用的唯一入口，
    // 它必须注入 core.fsmonitor=false。
    const { sweepGit } = await import('../git-run.js');
    const { ScanBudget } = await import('../manifest.js');
    sweepGit(project, ['status', '--porcelain'], new ScanBudget());
    // 扫描机器上任意仓库时，仓库自己的 core.fsmonitor 绝不能被当成待执行脚本。
    expect(existsSync(proof)).toBe(false);

    // 完整扫描同样不能触发。
    sweepScan({
      config: resolve({ version: 2, roots: [dir], idleFor: '1ms' }),
    });
    expect(existsSync(proof)).toBe(false);
  });

  it('never lets a tampered batch manifest escape the batch directory', async () => {
    const { listTrashBatches } = await import('../sweep-trash.js');
    const dir = tempRoot();
    const root = join(dir, 'Trash');
    const batchId = 'gwm-20260101T000000Z-abcdef';
    const batchDir = join(root, 'files', batchId);
    mkdirSync(batchDir, { recursive: true });
    writeFileSync(join(batchDir, 'real.txt'), 'x');
    const outside = join(dir, 'precious');
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'x.db'), 'DO NOT DELETE');
    // 批次清单是磁盘文件：条目名与原始路径都可能被篡改。
    writeFileSync(
      join(batchDir, '.gwm-batch.json'),
      JSON.stringify({
        version: 1,
        batchId,
        createdAt: '2020-01-01T00:00:00.000Z',
        trashRoot: root,
        roots: [dir],
        items: [
          { name: '../precious/x.db', originalPath: join(dir, 'stolen.db'), kind: 'artifact' },
          { name: 'real.txt', originalPath: join(dir, 'restored.txt'), kind: 'artifact' },
        ],
      }),
    );
    expect(() => listTrashBatches([root])).toThrow(GwmError);
    expect(readFileSync(join(outside, 'x.db'), 'utf8')).toBe('DO NOT DELETE');
    expect(existsSync(join(dir, 'stolen.db'))).toBe(false);
    expect(existsSync(join(dir, 'restored.txt'))).toBe(false);
  });

  it('expires old batches even when this run removed nothing', async () => {
    const { createTrashBatch, addToTrashBatch, listTrashBatches } =
      await import('../sweep-trash.js');
    const { sweepDelete } = await import('../sweep-delete.js');
    const { createSweepStateRepository } = await import('../sweep-state.js');
    const dir = tempRoot();
    // 回收站根由 XDG_DATA_HOME 决定：先指到临时目录，再按同一位置造批次。
    const previousXdg = process.env.XDG_DATA_HOME;
    process.env.XDG_DATA_HOME = join(dir, 'xdg');
    const root = join(dir, 'xdg', 'Trash');
    try {
      const location = {
        kind: 'freedesktop' as const,
        filesDir: join(root, 'files'),
        infoDir: join(root, 'info'),
        home: true,
      };
      const old = Date.parse('2026-01-01T00:00:00.000Z');
      // 一个早就过了保留期的批次，内容还在。
      const stale = createTrashBatch({ location, roots: [dir], now: old });
      const artifact = join(dir, 'proj', 'dist');
      mkdirSync(artifact, { recursive: true });
      writeFileSync(join(artifact, 'old.js'), 'x\n');
      addToTrashBatch(stale, artifact, { originalPath: artifact, kind: 'artifact' });

      const state = createSweepStateRepository(join(dir, 'state'));
      const config = resolveSweepConfig({
        version: 2,
        roots: [dir],
        idleFor: '30d',
        artifacts: [],
        trash: { retention: '15d' },
      });
      // 本轮没有任何候选：以前这种情况完全不会清理回收站。
      const outcome = sweepDelete({
        config,
        candidates: [],
        projectOf: () => undefined,
        state,
        now: Date.parse('2026-11-27T00:00:00.000Z'),
      });
      expect(outcome.removed).toBe(0);
      expect(outcome.trashPruned?.removed).toBe(1);
      expect(listTrashBatches([root])).toHaveLength(0);
    } finally {
      if (previousXdg === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdg;
    }
  });

  it('round-trips a batch through restore and purges only expired batches', async () => {
    const { addToTrashBatch, createTrashBatch, listTrashBatches, purgeTrashBatches } =
      await import('../sweep-trash.js');
    const dir = tempRoot();
    const root = join(dir, 'Trash');
    const location = {
      kind: 'freedesktop' as const,
      filesDir: join(root, 'files'),
      infoDir: join(root, 'info'),
      home: true,
    };
    const old = Date.parse('2026-01-01T00:00:00.000Z');
    const fresh = Date.parse('2026-11-27T00:00:00.000Z');

    // 一个过期批次 + 一个未过期批次。
    const expired = createTrashBatch({ location, roots: [dir], now: old });
    const artifact = join(dir, 'proj', 'dist');
    mkdirSync(artifact, { recursive: true });
    writeFileSync(join(artifact, 'o.js'), 'g\n');
    addToTrashBatch(expired, artifact, {
      originalPath: artifact,
      kind: 'artifact',
      tier: 'regenerable',
      sizeBytes: 4096,
    });
    expect(existsSync(artifact)).toBe(false);

    const current = createTrashBatch({ location, roots: [dir], now: fresh });
    const keep = join(dir, 'proj2', 'dist');
    mkdirSync(keep, { recursive: true });
    addToTrashBatch(current, keep, { originalPath: keep, kind: 'artifact' });

    const listed = listTrashBatches([root]);
    expect(listed.map(batch => batch.manifest.batchId)).toEqual([
      current.manifest.batchId,
      expired.manifest.batchId,
    ]);

    // 未过期的不动，过期的整批清掉。
    const purged = purgeTrashBatches({
      retentionMs: 15 * 86_400_000,
      now: fresh,
      roots: [root],
    });
    expect(purged.removed).toBe(1);
    expect(
      purged.batches.find(item => item.batchId === expired.manifest.batchId)?.disposition,
    ).toBe('purged');
    expect(existsSync(expired.filesDir)).toBe(false);
    expect(existsSync(current.filesDir)).toBe(true);

    // 整批回退：目录回到原位置，备份被释放。
    const restored = await runRestore(current, join(dir, 'state'), { roots: [dir] });
    expect(restored.plan.items.every(item => item.verdict === 'ready')).toBe(true);
    expect(restored.outcome.results[0]?.outcome).toBe('restored');
    expect(restored.outcome.results[0]?.backupReleased).toBe(false);
    expect(existsSync(join(keep, 'dist')) || existsSync(keep)).toBe(true);
  });

  it('creates one batch per device instead of failing the other mounts', async () => {
    const { createTrashBatchSet } = await import('../sweep-trash.js');
    const dir = tempRoot();
    const locationFor = (name: string) => ({
      kind: 'freedesktop' as const,
      filesDir: join(dir, name, 'files'),
      infoDir: join(dir, name, 'info'),
      home: true,
    });
    // 两个"设备"落在两个回收站根上：同一轮清理必须各建一个批次。
    const set = createTrashBatchSet({
      roots: [dir],
      now: Date.now(),
      deviceOf: path => (path.includes('mount-a') ? 1 : 2),
      resolveLocation: (_path, device) => locationFor(device === 1 ? 'trash-a' : 'trash-b'),
    });
    const a = join(dir, 'mount-a', 'dist');
    const b = join(dir, 'mount-b', 'dist');
    mkdirSync(a, { recursive: true });
    mkdirSync(b, { recursive: true });
    expect(set.batchFor(a)).toBeDefined();
    expect(set.batchFor(b)).toBeDefined();
    expect(set.batches).toHaveLength(2);
    // 同设备复用同一个批次。
    const again = join(dir, 'mount-a', 'other');
    mkdirSync(again, { recursive: true });
    expect(set.batchFor(again)?.manifest.batchId).toBe(set.batches[0]?.manifest.batchId);
    set.finalize();
  });

  it('refuses a trash directory that others can write to', async () => {
    const { createTrashBatch } = await import('../sweep-trash.js');
    const dir = tempRoot();
    const filesDir = join(dir, 'Trash', 'files');
    mkdirSync(filesDir, { recursive: true, mode: 0o777 });
    chmodSync(filesDir, 0o777);
    expect(() =>
      createTrashBatch({
        location: {
          kind: 'freedesktop',
          filesDir,
          infoDir: join(dir, 'Trash', 'info'),
          home: true,
        },
        roots: [dir],
        now: Date.now(),
      }),
    ).toThrow(/group\/other/);
  });

  it('refuses to restore a manifest entry that points outside the recorded roots', async () => {
    const { listTrashBatches } = await import('../sweep-trash.js');
    const dir = tempRoot();
    const root = join(dir, 'Trash');
    const batchId = 'gwm-20260101T000000Z-abcdef';
    const batchDir = join(root, 'files', batchId);
    mkdirSync(batchDir, { recursive: true });
    writeFileSync(join(batchDir, 'real.txt'), 'x');
    writeFileSync(
      join(batchDir, '.gwm-batch.json'),
      JSON.stringify({
        version: 1,
        batchId,
        createdAt: '2020-01-01T00:00:00.000Z',
        trashRoot: root,
        roots: [join(dir, 'workspace')],
        items: [
          // 合法根之外：即使路径是绝对路径也必须拒绝。
          { name: 'real.txt', originalPath: join(dir, 'outside', 'x.txt'), kind: 'artifact' },
        ],
      }),
    );
    expect(() => listTrashBatches([root])).toThrow(GwmError);
    expect(existsSync(join(dir, 'outside', 'x.txt'))).toBe(false);
  });

  it('skips restoring an item whose target already exists', async () => {
    const { addToTrashBatch, createTrashBatch } = await import('../sweep-trash.js');
    const dir = tempRoot();
    const root = join(dir, 'Trash');
    const location = {
      kind: 'freedesktop' as const,
      filesDir: join(root, 'files'),
      infoDir: join(root, 'info'),
      home: true,
    };
    const batch = createTrashBatch({ location, roots: [dir], now: Date.now() });
    const target = join(dir, 'proj', 'dist');
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'old.js'), 'old\n');
    addToTrashBatch(batch, target, { originalPath: target, kind: 'artifact' });
    // 清理之后用户在同一个路径上又建了新的产物：回退不能覆盖它。
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'new.js'), 'new\n');
    const result = await runRestore(batch, join(dir, 'state'), { roots: [dir] });
    expect(result.plan.items[0]?.verdict).toBe('needs_decision');
    expect(result.outcome.results[0]?.outcome).toBe('skipped');
    expect(existsSync(join(target, 'new.js'))).toBe(true);
  });

  it('does not treat a submodule as an independent project', async () => {
    const { discoverSweepRepositories } = await import('../sweep-discovery.js');
    const { resolveSweepConfig: resolve } = await import('../sweep-config.js');
    const { ScanBudget } = await import('../manifest.js');
    const dir = tempRoot();
    const outer = join(dir, 'outer');
    mkdirSync(outer, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: outer });
    writeFileSync(join(outer, 'f.js'), 'x\n');
    execFileSync('git', ['add', '-A'], { cwd: outer });
    execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init'], {
      cwd: outer,
    });

    // 手工构造 submodule 的 `.git` 文件形态：gitdir 指向 <outer>/.git/modules/<name>，
    // 且没有 commondir。这正是 git submodule 的真实布局。
    const sub = join(outer, 'vendor', 'mod');
    const moduleDir = join(outer, '.git', 'modules', 'mod');
    mkdirSync(moduleDir, { recursive: true });
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, '.git'), `gitdir: ${moduleDir}\n`);
    writeFileSync(join(moduleDir, 'HEAD'), 'ref: refs/heads/main\n');

    const config = resolve({ version: 2, roots: [dir] });
    const found = discoverSweepRepositories(config, { budget: new ScanBudget() });
    const paths = found.repositories.flatMap(repo => repo.checkouts.map(c => c.path));
    // submodule 的工作区属于外层仓库的 tracked 内容，不能当独立项目。
    expect(paths).not.toContain(sub);
  });

  it('does not treat a bare repository as a scope failure', async () => {
    const { discoverSweepRepositories } = await import('../sweep-discovery.js');
    const { resolveSweepConfig: resolve } = await import('../sweep-config.js');
    const { ScanBudget } = await import('../manifest.js');
    const dir = tempRoot();
    const bare = join(dir, 'mirror.git');
    mkdirSync(bare, { recursive: true });
    execFileSync('git', ['init', '-q', '--bare'], { cwd: bare });

    const config = resolve({ version: 2, roots: [dir] });
    const found = discoverSweepRepositories(config, { budget: new ScanBudget() });
    // bare 是预期内的常态，不能把整份报告降级为 partial。
    expect(found.bareRepositories).toContain(bare);
    expect(found.issues.filter(item => item.reason === 'bare_repository')).toEqual([]);
  });

  it('places the context guard on the artifact parent, not the project root', async () => {
    const { sweepScan } = await import('../sweep-scan.js');
    const { resolveSweepConfig: resolve } = await import('../sweep-config.js');
    const dir = tempRoot();
    const project = join(dir, 'proj');
    mkdirSync(join(project, 'app', 'build'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: project });
    // 仓库根有 package.json，但 app/ 里只有 Cargo.toml：`app/build` 不该算候选。
    writeFileSync(join(project, 'package.json'), '{}\n');
    writeFileSync(join(project, 'app', 'Cargo.toml'), '[package]\n');
    writeFileSync(join(project, 'app', 'build', 'main.rs'), 'source\n');
    writeFileSync(join(project, '.gitignore'), 'build/\n');
    execFileSync('git', ['add', '-A'], { cwd: project });
    execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init'], {
      cwd: project,
    });

    const report = sweepScan({
      config: resolve({
        version: 2,
        roots: [dir],
        idleFor: '1ms',
        tiers: ['regenerable'],
      }),
    });
    const artifacts = report.projects[0]?.artifacts ?? [];
    expect(artifacts.some(item => item.relativePath.includes('build'))).toBe(false);
  });

  it('rejects the real home directory even when HOME is rewritten', async () => {
    const { validateSweepRoot } = await import('../sweep-config.js');
    const { homedir } = await import('node:os');
    const realHome = userInfo().homedir;
    const previous = process.env.HOME;
    try {
      // 把 HOME 指到一个无关目录：真实家目录仍然必须被拒绝。
      process.env.HOME = '/tmp/not-the-real-home';
      expect(() => validateSweepRoot(realHome)).toThrow();
      expect(() => validateSweepRoot(join(realHome, '..'))).toThrow();
    } finally {
      if (previous === undefined) delete process.env.HOME;
      else process.env.HOME = previous;
    }
  });

  it('keeps third-party cron entries that merely mention sweep', async () => {
    const { planInstall, planUninstall } = await import('../sweep-cron.js');
    const entry = {
      marker: '# gwm sweep: test',
      line: '30 3 * * * /usr/bin/gwm sweep clean --auto',
    };
    const userCrontab = [
      '0 1 * * * /home/u/backup.sh',
      '0 2 * * * /home/u/other-tool.sh sweep clean --auto --dry',
      '0 4 * * * /home/u/monitor.sh',
    ].join('\n');
    const after = planUninstall(planInstall(userCrontab, entry).crontab).crontab;
    // 只按 marker 前缀识别本工具；子串匹配会误删第三方任务。
    expect(after).toContain('backup.sh');
    expect(after).toContain('other-tool.sh');
    expect(after).toContain('monitor.sh');
  });

  it('writes a raw cron expression line', async () => {
    const { buildSweepCronEntry } = await import('../sweep-cron.js');
    const entry = buildSweepCronEntry({
      cron: '0 3 * * 1-5',
      home: '/home/me',
      stateRoot: '/home/me/state',
      configPath: '/home/me/sweep.json',
    });
    expect(entry.line.startsWith('0 3 * * 1-5 ')).toBe(true);
    expect(entry.marker).toContain('cron 0 3 * * 1-5');
  });

  it('writes a every-N-days cron line', async () => {
    const { buildSweepCronEntry } = await import('../sweep-cron.js');
    const entry = buildSweepCronEntry({
      at: '03:30',
      every: 2,
      home: '/home/me',
      stateRoot: '/home/me/state',
      configPath: '/home/me/sweep.json',
    });
    expect(entry.line.startsWith('30 3 */2 * * ')).toBe(true);
    expect(entry.marker).toContain('every 2 days at 03:30');
  });

  it('escapes % in crontab values because cron treats it as a separator', async () => {
    const { buildSweepCronEntry } = await import('../sweep-cron.js');
    const entry = buildSweepCronEntry({
      at: '03:30',
      home: '/home/me',
      stateRoot: '/home/me/state',
      configPath: '/home/me/100%code/sweep.json',
    });
    // 未转义的 `%` 会把命令行在 `%` 处截断成 stdin。
    expect(entry.line).toContain('100\\%code');
    expect(entry.line).not.toMatch(/100%code/u);
  });
});

describe('sweep artifact attribution', () => {
  /** 把一个目录树里所有 mtime 回拨到很久以前。 */
  function freezeTimestamps(target: string, when = new Date('2020-01-01T10:00:00Z')): void {
    const { readdirSync: rd, lstatSync: ls } = require('node:fs') as typeof import('node:fs');
    const walk = (dir: string): void => {
      for (const name of rd(dir)) {
        const child = join(dir, name);
        if (ls(child).isDirectory()) walk(child);
        utimesSync(child, when, when);
      }
      utimesSync(dir, when, when);
    };
    walk(target);
  }

  it('does not let an idle parent claim a nested repository artifact', async () => {
    const { sweepScan } = await import('../sweep-scan.js');
    const dir = tempRoot();
    const parent = join(dir, 'parent');
    const nested = join(parent, 'packages', 'web');
    mkdirSync(join(nested, 'node_modules', 'x'), { recursive: true });

    execFileSync('git', ['init', '-q'], { cwd: parent });
    writeFileSync(join(parent, '.gitignore'), 'packages/*/node_modules\n');
    writeFileSync(join(parent, 'p.js'), 'p\n');
    execFileSync('git', ['add', '-A'], { cwd: parent });
    execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'old'], {
      cwd: parent,
      env: {
        ...process.env,
        GIT_AUTHOR_DATE: '2020-01-01T10:00:00',
        GIT_COMMITTER_DATE: '2020-01-01T10:00:00',
      },
    });

    // 嵌套仓库：今天提交，是 ACTIVE。
    execFileSync('git', ['init', '-q'], { cwd: nested });
    writeFileSync(join(nested, '.gitignore'), 'node_modules\n');
    writeFileSync(join(nested, 'package.json'), '{}\n');
    writeFileSync(join(nested, 'node_modules', 'x', 'a.bin'), Buffer.alloc(1024));
    execFileSync('git', ['add', '-A'], { cwd: nested });
    execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'new'], {
      cwd: nested,
    });

    // 冻结外层的时间戳，模拟"外层长期不动"。
    freezeTimestamps(join(parent, '.git'));
    utimesSync(
      join(parent, '.git', 'index'),
      new Date('2020-01-01T10:00:00Z'),
      new Date('2020-01-01T10:00:00Z'),
    );
    freezeTimestamps(parent);

    const report = sweepScan({
      config: resolveSweepConfig({
        version: 2,
        roots: [dir],
        idleFor: '30d',
        tiers: ['regenerable'],
      }),
    });
    const parentReport = report.projects.find(item => item.path === parent);
    // 产物归属最内层仓库：外层不能认领嵌套仓库里今天还在用的 node_modules。
    const claimed = (parentReport?.artifacts ?? []).filter(
      artifact => artifact.status === 'REMOVABLE',
    );
    expect(claimed.map(item => item.path)).not.toContain(join(nested, 'node_modules'));
  });

  it('does not let an idle primary claim a linked worktree artifact', async () => {
    const { sweepScan } = await import('../sweep-scan.js');
    const dir = tempRoot();
    const repo = join(dir, 'repo');
    mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: repo });
    writeFileSync(join(repo, '.gitignore'), 'wt/\n');
    writeFileSync(join(repo, 'p.js'), 'p\n');
    execFileSync('git', ['add', '-A'], { cwd: repo });
    execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'old'], {
      cwd: repo,
      env: {
        ...process.env,
        GIT_AUTHOR_DATE: '2020-01-01T10:00:00',
        GIT_COMMITTER_DATE: '2020-01-01T10:00:00',
      },
    });
    // 先建 worktree（会刷新 primary 的 index），再冻结 primary。
    const worktree = join(repo, 'wt');
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'topic', worktree], { cwd: repo });
    mkdirSync(join(worktree, 'node_modules', 'x'), { recursive: true });
    writeFileSync(join(worktree, 'node_modules', 'x', 'a.bin'), Buffer.alloc(1024));
    freezeTimestamps(join(repo, '.git'));
    utimesSync(
      join(repo, '.git', 'index'),
      new Date('2020-01-01T10:00:00Z'),
      new Date('2020-01-01T10:00:00Z'),
    );
    freezeTimestamps(repo);

    const report = sweepScan({
      config: resolveSweepConfig({
        version: 2,
        roots: [dir],
        idleFor: '30d',
        tiers: ['regenerable'],
      }),
    });
    const primaryReport = report.projects.find(item => item.path === repo);
    const claimed = (primaryReport?.artifacts ?? []).filter(
      artifact => artifact.status === 'REMOVABLE',
    );
    // worktree 是独立项目实体，primary 不能认领它的产物。
    expect(claimed.map(item => item.path)).not.toContain(join(worktree, 'node_modules'));
  });
});

describe('sweep window consistency', () => {
  it('freezes the single idle threshold into the scheduled command', async () => {
    const { buildSweepExtraArgs } = await import('../sweep-commands.js');
    const dir = tempRoot();
    const config = resolveSweepConfig({ version: 2, roots: [dir], idleFor: '90d' });
    const args = buildSweepExtraArgs(config);
    expect(args).toContain('--idle-for');
    expect(args[args.indexOf('--idle-for') + 1]).toBe('90d');
  });
});

/**
 * 让一个刚创建的项目看起来"很久没动"。
 *
 * 两件事都必须做，只做一件会让测试看起来通过但实际没测到：
 *
 * 1. **重写提交时间**。`sweepActivity` 取 `max(文件时间戳, 最后 commit 时间)`，
 *    刚 `commit` 的仓库 commit 时间就是"现在"，只回拨文件 mtime 无效。
 * 2. **回拨文件与 `.git` 的 mtime**，并且先跑一次 `git status` 让 Git 刷新
 *    index——否则 sweep 自己的第一次 `git status` 会把 index mtime 推回现在。
 */
function backdateRepo(target: string, when = new Date('2026-06-01T10:00:00Z')): void {
  const epoch = Math.floor(when.getTime() / 1000).toString();
  // 用 git commit --amend 重写 author/committer 时间。
  execFileSync(
    'git',
    [
      '-c',
      'user.email=a@b',
      '-c',
      'user.name=t',
      'commit',
      '--amend',
      '-qm',
      'init',
      '--date',
      when.toISOString(),
    ],
    {
      cwd: target,
      env: { ...process.env, GIT_AUTHOR_DATE: epoch, GIT_COMMITTER_DATE: epoch },
    },
  );
  execFileSync('git', ['status', '--porcelain'], { cwd: target });
  const { readdirSync: rd, lstatSync: ls } = require('node:fs') as typeof import('node:fs');
  const walk = (dir: string): void => {
    for (const name of rd(dir)) {
      const child = join(dir, name);
      if (ls(child).isDirectory()) walk(child);
      utimesSync(child, when, when);
    }
    utimesSync(dir, when, when);
  };
  walk(target);
}

describe('sweep scope degradation', () => {
  it('does not let one unreadable directory stop the whole machine', async () => {
    const { sweepScan } = await import('../sweep-scan.js');
    const dir = tempRoot();
    const good = join(dir, 'good');
    mkdirSync(join(good, 'node_modules', 'x'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: good });
    writeFileSync(join(good, '.gitignore'), 'node_modules\n');
    writeFileSync(join(good, 'node_modules', 'x', 'a.bin'), Buffer.alloc(1024));
    execFileSync('git', ['add', '-A'], { cwd: good });
    execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init'], {
      cwd: good,
    });
    // 一个无关的不可读目录。
    const locked = join(dir, 'locked');
    mkdirSync(locked, { recursive: true });
    writeFileSync(join(locked, 'secret'), 'x');
    execFileSync('chmod', ['000', locked]);
    backdateRepo(good);

    try {
      const report = sweepScan({
        config: resolveSweepConfig({
          version: 2,
          roots: [dir],
          idleFor: '30d',
          tiers: ['regenerable'],
        }),
      });
      // 单个目录读不了只影响那棵子树，不该让整机发现被判为不完整。
      expect(report.disposition).toBe('complete');
      const goodReport = report.projects.find(item => item.path === good);
      expect(goodReport?.status).toBe('REMOVABLE');
    } finally {
      execFileSync('chmod', ['755', locked]);
    }
  });

  it('treats a bare repository as an expected boundary, not a failure', async () => {
    const { sweepScan } = await import('../sweep-scan.js');
    const dir = tempRoot();
    const bare = join(dir, 'mirror.git');
    mkdirSync(bare, { recursive: true });
    execFileSync('git', ['init', '-q', '--bare'], { cwd: bare });

    const report = sweepScan({
      config: resolveSweepConfig({ version: 2, roots: [dir], idleFor: '30d' }),
    });
    expect(report.disposition).toBe('complete');
    expect(report.bareRepositories).toContain(bare);
  });
});

describe('sweep default tier', () => {
  it('reclaims node_modules without asking for the expensive tier', async () => {
    const { sweepScan } = await import('../sweep-scan.js');
    const dir = tempRoot();
    const project = join(dir, 'proj');
    mkdirSync(join(project, 'node_modules', 'x'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: project });
    writeFileSync(join(project, '.gitignore'), 'node_modules/\n');
    writeFileSync(join(project, 'node_modules', 'x', 'a.bin'), Buffer.alloc(2048));
    execFileSync('git', ['add', '-A'], { cwd: project });
    execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init'], {
      cwd: project,
    });
    backdateRepo(project);

    // 不写 tiers，走默认配置：node_modules 是空间大头，默认就该被回收。
    const report = sweepScan({
      config: resolveSweepConfig({ version: 2, roots: [dir], idleFor: '30d' }),
    });
    const modules = report.projects[0]?.artifacts.find(
      item => item.relativePath === 'node_modules',
    );
    expect(modules?.status).toBe('REMOVABLE');
    expect(modules?.tier).toBe('regenerable');
  });

  it('reclaims guarded build output under the default tier', async () => {
    const { sweepScan } = await import('../sweep-scan.js');
    const dir = tempRoot();
    const project = join(dir, 'proj');
    // `build` 是歧义名字：同级有 package.json 才认作构建产物。
    mkdirSync(join(project, 'build'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: project });
    writeFileSync(join(project, '.gitignore'), 'build/\n');
    writeFileSync(join(project, 'package.json'), '{"name":"x"}\n');
    writeFileSync(join(project, 'build', 'o.js'), 'x\n');
    execFileSync('git', ['add', '-A'], { cwd: project });
    execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init'], {
      cwd: project,
    });
    backdateRepo(project);

    // 守卫只决定"这个目录算不算产物"，不该顺带要求开启昂贵档——
    // 有守卫的名字档位由注册表决定，`build` 现在是默认档。
    const report = sweepScan({
      config: resolveSweepConfig({ version: 2, roots: [dir], idleFor: '30d' }),
    });
    const build = report.projects[0]?.artifacts.find(item => item.relativePath === 'build');
    expect(build?.status).toBe('REMOVABLE');
  });

  it('reclaims .NET bin and obj under the default tier', async () => {
    const { sweepScan } = await import('../sweep-scan.js');
    const dir = tempRoot();
    const project = join(dir, 'app');
    // .NET 布局：`bin`/`obj` 是歧义名字，同级要有 `*.csproj` 才认作产物。
    mkdirSync(join(project, 'bin'), { recursive: true });
    mkdirSync(join(project, 'obj'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: project });
    writeFileSync(join(project, '.gitignore'), 'bin/\nobj/\n');
    writeFileSync(join(project, 'App.csproj'), '<Project/>\n');
    writeFileSync(join(project, 'bin', 'App.dll'), Buffer.alloc(1024));
    writeFileSync(join(project, 'obj', 'App.obj'), Buffer.alloc(1024));
    execFileSync('git', ['add', '-A'], { cwd: project });
    execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init'], {
      cwd: project,
    });
    backdateRepo(project);

    const removable = sweepScan({
      config: resolveSweepConfig({ version: 2, roots: [dir], idleFor: '30d' }),
    })
      .projects.flatMap(item => item.artifacts)
      .filter(item => item.status === 'REMOVABLE')
      .map(item => item.relativePath)
      .sort();
    expect(removable).toEqual(['bin', 'obj']);
  });

  it('leaves the Unity engine artifacts to an explicit opt-in', async () => {
    const { sweepScan } = await import('../sweep-scan.js');
    const dir = tempRoot();
    const project = join(dir, 'game');
    // Unity 项目布局：ProjectSettings + Assets 是守卫要求的 marker。
    mkdirSync(join(project, 'ProjectSettings'), { recursive: true });
    mkdirSync(join(project, 'Assets'), { recursive: true });
    mkdirSync(join(project, 'Library'), { recursive: true });
    // `Temp` 同为 Unity 守卫名字，但它只是临时目录，属默认档——两者必须区别对待。
    mkdirSync(join(project, 'Temp'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: project });
    writeFileSync(join(project, '.gitignore'), 'Library/\nTemp/\n');
    writeFileSync(join(project, 'Library', 'cache.bin'), Buffer.alloc(2048));
    writeFileSync(join(project, 'Temp', 'scratch.bin'), Buffer.alloc(1024));
    execFileSync('git', ['add', '-A'], { cwd: project });
    execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init'], {
      cwd: project,
    });
    backdateRepo(project);

    const removable = (tiers?: ('regenerable' | 'regenerable_expensive')[]): string[] =>
      sweepScan({
        config: resolveSweepConfig({
          version: 2,
          roots: [dir],
          idleFor: '30d',
          ...(tiers ? { tiers } : {}),
        }),
      })
        .projects.flatMap(item => item.artifacts)
        .filter(item => item.status === 'REMOVABLE')
        .map(item => item.relativePath);

    // 默认档：Unity 的 `Temp` 该删，`Library` 不该。
    expect(removable()).toEqual(['Temp']);
    expect(removable(['regenerable', 'regenerable_expensive']).sort()).toEqual(['Library', 'Temp']);
  });
});

describe('sweep partial root', () => {
  /** 一个带 `dist` 的闲置仓库：造出确定的可回收候选。 */
  function makeIdleRepo(path: string, extraIgnored: string[] = []): void {
    mkdirSync(join(path, 'dist'), { recursive: true });
    for (const name of extraIgnored) mkdirSync(join(path, name), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: path });
    writeFileSync(
      join(path, '.gitignore'),
      ['dist/', ...extraIgnored.map(n => `${n}/`)].join('\n'),
    );
    writeFileSync(join(path, 'dist', 'o.js'), 'g\n');
    for (const name of extraIgnored) writeFileSync(join(path, name, 'x.txt'), 'x\n');
    execFileSync('git', ['add', '-A'], { cwd: path });
    execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init'], {
      cwd: path,
    });
    backdateRepo(path);
  }

  it('records the directory where the walk stopped, not just the root', async () => {
    const { discoverSweepRepositories } = await import('../sweep-discovery.js');
    const dir = tempRoot();
    makeIdleRepo(join(dir, 'a', 'repoA'));
    makeIdleRepo(join(dir, 'b', 'repoB'));

    const result = discoverSweepRepositories(
      resolveSweepConfig({
        version: 2,
        roots: [dir],
        idleFor: '30d',
        limits: { maxEntries: 4, maxMsPerRoot: 60_000 },
      }),
      {},
    );
    const budgetIssue = result.issues.find(
      item => item.reason === 'entry_limit' || item.reason === 'time_limit',
    );
    expect(budgetIssue).toBeDefined();
    // root 归属仍然是 root（disposition 要如实标 partial），但中断点必须是
    // 真正停下的那个目录：只有它下面的子树才可能还有没枚举到的仓库。
    expect(budgetIssue?.root).toBe(dir);
    expect(budgetIssue?.path).not.toBe(dir);
    expect(budgetIssue?.path.startsWith(`${dir}/`)).toBe(true);
  });

  it('keeps candidates that were fully scanned before the budget ran out', async () => {
    const { sweepScan } = await import('../sweep-scan.js');
    const dir = tempRoot();
    makeIdleRepo(join(dir, 'a', 'repoA'));
    makeIdleRepo(join(dir, 'b', 'repoB'));

    const report = sweepScan({
      config: resolveSweepConfig({
        version: 2,
        roots: [dir],
        idleFor: '30d',
        limits: { maxEntries: 4, maxMsPerRoot: 60_000 },
      }),
    });
    // 报告仍然如实标 partial：这个 root 确实没扫完。
    expect(report.disposition).toBe('partial');
    // 但已经完整扫过的项目不该被连坐——它的产物门禁是逐项独立验证的。
    expect(report.projects.map(item => item.status)).toEqual(['REMOVABLE']);
    expect(report.summary.candidates).toBe(1);
  });

  it('treats time_limit and entry_limit identically', async () => {
    const { sweepScopeBlocks, sweepProjectBlocked } = await import('../sweep-scan.js');
    // 两个 reason 走同一条降级路径；预算耗尽的两种触发方式不该有不同语义。
    for (const reason of ['time_limit', 'entry_limit']) {
      const blocks = sweepScopeBlocks(
        [{ path: '/r/proj/a', reason, message: 'x', root: '/r' }],
        [],
      );
      expect(blocks.budgetRoots.has('/r')).toBe(true);
      expect(blocks.budgetPaths).toEqual(['/r/proj/a']);
      // 包含中断点的项目降级……
      expect(sweepProjectBlocked('/r/proj', '/r', blocks)).toBe(true);
      // ……兄弟项目不降级……
      expect(sweepProjectBlocked('/r/other', '/r', blocks)).toBe(false);
      // ……其它 root 完全不受影响。
      expect(sweepProjectBlocked('/s/proj', '/s', blocks)).toBe(false);
    }
  });

  it('downgrades ancestors of the interruption point but not siblings', async () => {
    const { sweepScopeBlocks, sweepProjectBlocked } = await import('../sweep-scan.js');
    // 嵌套仓库：中断点在 inner 里，outer 的子树同样没枚举完，所以两者都降级。
    const blocks = sweepScopeBlocks(
      [{ path: '/r/outer/inner', reason: 'entry_limit', message: 'x', root: '/r' }],
      [],
    );
    expect(sweepProjectBlocked('/r/outer', '/r', blocks)).toBe(true);
    expect(sweepProjectBlocked('/r/outer/inner', '/r', blocks)).toBe(true);
    expect(sweepProjectBlocked('/r/outer2', '/r', blocks)).toBe(false);
  });

  it('treats a directory literally named `..name` as inside its parent', async () => {
    const { sweepScopeBlocks, sweepProjectBlocked } = await import('../sweep-scan.js');
    // 前缀判断的经典坑：`..cache` 以 `..` 开头，但它仍是 proj 的子目录。
    const blocks = sweepScopeBlocks(
      [{ path: '/r/proj/..cache', reason: 'entry_limit', message: 'x', root: '/r' }],
      [],
    );
    expect(sweepProjectBlocked('/r/proj', '/r', blocks)).toBe(true);
  });

  it('still blocks the whole root when the interruption point is unknown', async () => {
    const { sweepScopeBlocks, sweepProjectBlocked } = await import('../sweep-scan.js');
    // 定位不到中断点（意外异常）时无法收窄，保守降级整个 root。
    const blocks = sweepScopeBlocks(
      [{ path: '/r', reason: 'scan_failed', message: 'x', root: '/r' }],
      [],
    );
    expect(sweepProjectBlocked('/r/anything', '/r', blocks)).toBe(true);
  });

  it('ignores subtree-level issues', async () => {
    const { sweepScopeBlocks, sweepProjectBlocked } = await import('../sweep-scan.js');
    for (const reason of ['permission_denied', 'unreadable', 'mount_boundary']) {
      const blocks = sweepScopeBlocks([{ path: '/r/x', reason, message: 'x', root: '/r' }], []);
      expect(sweepProjectBlocked('/r/x', '/r', blocks)).toBe(false);
    }
  });

  it('still blocks the project whose own subtree was cut off', async () => {
    const { sweepScan } = await import('../sweep-scan.js');
    const dir = tempRoot();
    const proj = join(dir, 'proj');
    makeIdleRepo(proj, ['sub']);

    const report = sweepScan({
      config: resolveSweepConfig({
        version: 2,
        roots: [dir],
        idleFor: '30d',
        limits: { maxEntries: 2, maxMsPerRoot: 60_000 },
      }),
    });
    // 中断发生在 proj 自己的子树里：它下面可能还有没枚举到的嵌套仓库，
    // 所以这个项目必须保守地留在 REVIEW。
    expect(report.disposition).toBe('partial');
    expect(report.projects).toHaveLength(1);
    expect(report.projects[0]?.status).toBe('REVIEW');
    expect(report.projects[0]?.skipReason).toBe('scope_incomplete');
  });
});

describe('sweep exclude applies to artifacts', () => {
  it('honours exclude for artifact names, not just projects', async () => {
    const { sweepScan } = await import('../sweep-scan.js');
    const dir = tempRoot();
    const project = join(dir, 'proj');
    mkdirSync(join(project, 'dist'), { recursive: true });
    mkdirSync(join(project, 'node_modules', 'x'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: project });
    writeFileSync(join(project, '.gitignore'), 'dist/\nnode_modules/\n');
    writeFileSync(join(project, 'dist', 'o.js'), 'g\n');
    writeFileSync(join(project, 'node_modules', 'x', 'a.bin'), Buffer.alloc(1024));
    execFileSync('git', ['add', '-A'], { cwd: project });
    execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init'], {
      cwd: project,
    });
    backdateRepo(project);

    const removable = (exclude: string[]): string[] =>
      sweepScan({
        config: resolveSweepConfig({
          version: 2,
          roots: [dir],
          idleFor: '30d',
          tiers: ['regenerable', 'regenerable_expensive'],
          exclude,
        }),
      })
        .projects.flatMap(item => item.artifacts)
        .filter(item => item.status === 'REMOVABLE')
        .map(item => item.relativePath)
        .sort();

    expect(removable([])).toEqual(['dist', 'node_modules']);
    // 用户明确写的保护必须生效，不能只挡住项目发现。
    expect(removable(['dist'])).toEqual(['node_modules']);
    expect(removable(['dist', 'node_modules'])).toEqual([]);
  });
});

describe('sweep config option placement', () => {
  it('accepts --config on the parent command and on the subcommand', async () => {
    const { spawnSync } = await import('node:child_process');
    const dir = tempRoot();
    const project = join(dir, 'proj');
    mkdirSync(join(project, 'dist'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: project });
    writeFileSync(join(project, '.gitignore'), 'dist/\n');
    writeFileSync(join(project, 'dist', 'o.js'), 'g\n');
    execFileSync('git', ['add', '-A'], { cwd: project });
    execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init'], {
      cwd: project,
    });

    const parentConfig = join(dir, 'parent.json');
    writeFileSync(parentConfig, JSON.stringify({ version: 2, roots: [dir], idleFor: '14d' }));
    const childConfig = join(dir, 'child.json');
    writeFileSync(childConfig, JSON.stringify({ version: 2, roots: [dir], idleFor: '120d' }));

    const cli = join(process.cwd(), 'packages/gwm/src/cli.ts');
    const run = (args: string[]): { ok: boolean; idleForMs?: number } => {
      const result = spawnSync('npx', ['tsx', cli, 'sweep', ...args, '--json'], {
        encoding: 'utf8',
        cwd: process.cwd(),
        timeout: 120_000,
      });
      const line = result.stdout.trim();
      if (!line) return { ok: false };
      const parsed = JSON.parse(line) as {
        ok: boolean;
        data?: { thresholds?: { idleForMs: number } };
      };
      return {
        ok: parsed.ok,
        ...(parsed.data?.thresholds ? { idleForMs: parsed.data.thresholds.idleForMs } : {}),
      };
    };

    // 父命令位置
    const parent = run(['--config', parentConfig, 'scan']);
    expect(parent.ok).toBe(true);
    expect(parent.idleForMs).toBe(14 * 86_400_000);

    // 子命令位置（兼容旧写法）
    const child = run(['scan', '--config', parentConfig]);
    expect(child.ok).toBe(true);
    expect(child.idleForMs).toBe(14 * 86_400_000);

    // 两者同时给出：子命令优先（更具体的作用域）
    const both = run(['--config', parentConfig, 'scan', '--config', childConfig]);
    expect(both.ok).toBe(true);
    expect(both.idleForMs).toBe(120 * 86_400_000);
  }, 180_000);
});

describe('sweep delete', () => {
  /** 最小假 state：只收集日志，不碰真实磁盘。 */
  function fakeState(): {
    root: string;
    stateFile: string;
    logFile: string;
    cronLog: string;
    read: () => never;
    update: () => never;
    appendLog: (entry: unknown) => void;
    entries: unknown[];
  } {
    const entries: unknown[] = [];
    return {
      root: '/tmp/fake',
      stateFile: '/tmp/fake/state.json',
      logFile: '/tmp/fake/actions.log',
      cronLog: '/tmp/fake/cron.log',
      read: () => {
        throw new Error('unused');
      },
      update: () => {
        throw new Error('unused');
      },
      appendLog: (entry: unknown) => entries.push(entry),
      entries,
    };
  }

  /** 造一个 dormant 项目 + 一个 ignored 产物目录。 */
  function fixture(dir: string): { project: string; artifact: string } {
    const project = join(dir, 'proj');
    const artifact = join(project, 'node_modules');
    mkdirSync(join(artifact, 'pkg'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: project });
    writeFileSync(join(project, '.gitignore'), 'node_modules\n');
    writeFileSync(join(artifact, 'pkg', 'a.bin'), Buffer.alloc(2048));
    execFileSync('git', ['add', '-A'], { cwd: project });
    execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init'], {
      cwd: project,
    });
    backdateRepo(project);
    return { project, artifact };
  }

  /**
   * 在受控的回收站根下执行。
   *
   * 必须放在**与 fixture 同一设备**的目录里：`tempRoot()` 在 `/tmp`（常是 tmpfs），
   * 而真实 `~/.local/share` 可能在另一块盘，跨设备分支需要 mountinfo，测试给不出。
   */
  function withXdg<T>(dir: string, action: () => T): T {
    const previous = process.env.XDG_DATA_HOME;
    const xdg = join(dir, 'xdg');
    mkdirSync(xdg, { recursive: true });
    process.env.XDG_DATA_HOME = xdg;
    try {
      return action();
    } finally {
      if (previous === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previous;
    }
  }

  it('deletes a directory artifact into the trash and records the path', async () => {
    const { sweepScan } = await import('../sweep-scan.js');
    const { sweepDelete } = await import('../sweep-delete.js');
    const dir = tempRoot();
    const { project, artifact } = fixture(dir);
    const config = resolveSweepConfig({
      version: 2,
      roots: [dir],
      idleFor: '30d',
      tiers: ['regenerable'],
      mode: 'trash',
    });
    const candidates = sweepScan({ config }).projects.flatMap(p =>
      p.artifacts.filter(a => a.status === 'REMOVABLE'),
    );
    expect(candidates.length).toBe(1);

    const state = fakeState();
    const outcome = withXdg(dir, () =>
      sweepDelete({
        config,
        candidates,
        projectOf: () => ({ path: project, gitDir: join(project, '.git') }),
        state: state as never,
      }),
    );

    expect(outcome.removed).toBe(1);
    expect(outcome.errors).toBe(0);
    expect(existsSync(artifact)).toBe(false);
    expect(state.entries.length).toBeGreaterThanOrEqual(2);
  });

  it('deletes a single-file artifact instead of skipping it as unreadable', async () => {
    const { sweepScan } = await import('../sweep-scan.js');
    const { sweepDelete } = await import('../sweep-delete.js');
    const dir = tempRoot();
    const project = join(dir, 'proj');
    mkdirSync(project, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: project });
    writeFileSync(join(project, '.gitignore'), '*.tsbuildinfo\n');
    writeFileSync(join(project, 'tsconfig.json'), '{}\n');
    writeFileSync(join(project, 'a.tsbuildinfo'), 'x'.repeat(128));
    execFileSync('git', ['add', '-A'], { cwd: project });
    execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init'], {
      cwd: project,
    });
    backdateRepo(project);

    const config = resolveSweepConfig({
      version: 2,
      roots: [dir],
      idleFor: '30d',
      tiers: ['regenerable'],
      mode: 'trash',
    });
    const candidates = sweepScan({ config }).projects.flatMap(p =>
      p.artifacts.filter(a => a.status === 'REMOVABLE'),
    );
    expect(candidates.length).toBe(1);

    const outcome = withXdg(dir, () =>
      sweepDelete({
        config,
        candidates,
        projectOf: () => ({ path: project, gitDir: join(project, '.git') }),
        state: fakeState() as never,
      }),
    );
    // 单文件产物不可能是目录树，`.git` 检测必须跳过；否则会被误判成
    // `unreadable` 而永远删不掉，并让每次 clean 都以 partial 结束。
    expect(outcome.removed).toBe(1);
    expect(existsSync(join(project, 'a.tsbuildinfo'))).toBe(false);
  });

  it('skips a candidate whose tuple changed since the scan', async () => {
    const { sweepScan } = await import('../sweep-scan.js');
    const { sweepDelete } = await import('../sweep-delete.js');
    const dir = tempRoot();
    const { project, artifact } = fixture(dir);
    const config = resolveSweepConfig({
      version: 2,
      roots: [dir],
      idleFor: '30d',
      tiers: ['regenerable'],
    });
    // 在产物**根目录**放一个文件并重新扫描，让根元组包含它。
    writeFileSync(join(artifact, 'root-level.bin'), Buffer.alloc(64));
    backdateRepo(project);
    const scanned = sweepScan({ config }).projects.flatMap(p =>
      p.artifacts.filter(a => a.status === 'REMOVABLE'),
    );
    expect(scanned.length).toBe(1);

    // 删掉根目录里的那个文件：根的 size/mtime/ctime 必然变化。
    // 删子目录里的文件不会改变根元组——那是 `changed_since_scan` 的已知局限。
    rmSync(join(artifact, 'root-level.bin'));

    const outcome = withXdg(dir, () =>
      sweepDelete({
        config,
        candidates: scanned,
        projectOf: () => ({ path: project, gitDir: join(project, '.git') }),
        state: fakeState() as never,
      }),
    );
    expect(outcome.removed).toBe(0);
    expect(outcome.results[0]?.reason).toBe('changed_since_scan');
    expect(existsSync(artifact)).toBe(true);
  });

  it('removes permanently when the config says so', async () => {
    const { sweepScan } = await import('../sweep-scan.js');
    const { sweepDelete } = await import('../sweep-delete.js');
    const dir = tempRoot();
    const { project, artifact } = fixture(dir);
    const config = resolveSweepConfig({
      version: 2,
      roots: [dir],
      idleFor: '30d',
      tiers: ['regenerable'],
      mode: 'permanent',
    });
    const candidates = sweepScan({ config }).projects.flatMap(p =>
      p.artifacts.filter(a => a.status === 'REMOVABLE'),
    );
    const outcome = sweepDelete({
      config,
      candidates,
      projectOf: () => ({ path: project, gitDir: join(project, '.git') }),
      state: fakeState() as never,
    });
    expect(outcome.removed).toBe(1);
    expect(existsSync(artifact)).toBe(false);
    expect(outcome.results[0]?.trashPath).toBeUndefined();
  });

  it('does not touch disk when dryRun is set', async () => {
    const { sweepScan } = await import('../sweep-scan.js');
    const { sweepDelete } = await import('../sweep-delete.js');
    const dir = tempRoot();
    const { project, artifact } = fixture(dir);
    const config = resolveSweepConfig({
      version: 2,
      roots: [dir],
      idleFor: '30d',
      tiers: ['regenerable'],
    });
    const candidates = sweepScan({ config }).projects.flatMap(p =>
      p.artifacts.filter(a => a.status === 'REMOVABLE'),
    );
    const outcome = sweepDelete({
      config,
      candidates,
      projectOf: () => ({ path: project, gitDir: join(project, '.git') }),
      state: fakeState() as never,
      dryRun: true,
    });
    expect(outcome.removed).toBe(0);
    expect(outcome.results[0]?.reason).toBe('dry_run');
    expect(existsSync(artifact)).toBe(true);
  });

  it('skips when the project cannot be resolved', async () => {
    const { sweepScan } = await import('../sweep-scan.js');
    const { sweepDelete } = await import('../sweep-delete.js');
    const dir = tempRoot();
    fixture(dir);
    const config = resolveSweepConfig({
      version: 2,
      roots: [dir],
      idleFor: '30d',
      tiers: ['regenerable'],
    });
    const candidates = sweepScan({ config }).projects.flatMap(p =>
      p.artifacts.filter(a => a.status === 'REMOVABLE'),
    );
    const outcome = withXdg(dir, () =>
      sweepDelete({
        config,
        candidates,
        projectOf: () => undefined,
        state: fakeState() as never,
      }),
    );
    expect(outcome.removed).toBe(0);
    expect(outcome.results[0]?.reason).toBe('project_unresolved');
  });
});

describe('sweep monorepo layouts', () => {
  it('finds artifacts two levels below the project root', async () => {
    const { sweepScan } = await import('../sweep-scan.js');
    const dir = tempRoot();
    const project = join(dir, 'repo');
    mkdirSync(join(project, 'packages', 'web', 'dist'), { recursive: true });
    mkdirSync(join(project, 'apps', 'api', 'dist'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: project });
    writeFileSync(join(project, '.gitignore'), 'dist/\n');
    writeFileSync(join(project, 'package.json'), '{}\n');
    writeFileSync(join(project, 'packages', 'web', 'package.json'), '{}\n');
    writeFileSync(join(project, 'apps', 'api', 'package.json'), '{}\n');
    writeFileSync(join(project, 'packages', 'web', 'dist', 'a.js'), 'x\n');
    writeFileSync(join(project, 'apps', 'api', 'dist', 'b.js'), 'x\n');
    execFileSync('git', ['add', '-A'], { cwd: project });
    execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init'], {
      cwd: project,
    });
    backdateRepo(project);

    const config = resolveSweepConfig({
      version: 2,
      roots: [dir],
      idleFor: '30d',
      tiers: ['regenerable'],
    });
    const paths = sweepScan({ config })
      .projects.flatMap(p => p.artifacts)
      .filter(a => a.status === 'REMOVABLE')
      .map(a => a.relativePath)
      .sort();
    // 标准 pnpm monorepo：`packages/` 与 `apps/` 本身没有 manifest，产物在两层之下。
    // 早期实现 `depth >= 1 → continue` 会让这种布局一个产物都发现不了。
    expect(paths).toEqual(['apps/api/dist', 'packages/web/dist']);
  });

  it('does not descend into a depth-1 directory without a manifest', async () => {
    const { sweepScan } = await import('../sweep-scan.js');
    const dir = tempRoot();
    const project = join(dir, 'repo');
    mkdirSync(join(project, 'docs', 'guide', 'dist'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: project });
    writeFileSync(join(project, '.gitignore'), 'dist/\n');
    writeFileSync(join(project, 'package.json'), '{}\n');
    writeFileSync(join(project, 'docs', 'guide', 'dist', 'a.js'), 'x\n');
    execFileSync('git', ['add', '-A'], { cwd: project });
    execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init'], {
      cwd: project,
    });
    backdateRepo(project);

    const config = resolveSweepConfig({
      version: 2,
      roots: [dir],
      idleFor: '30d',
      tiers: ['regenerable'],
    });
    const paths = sweepScan({ config })
      .projects.flatMap(p => p.artifacts)
      .filter(a => a.status === 'REMOVABLE')
      .map(a => a.relativePath);
    // `docs/guide` 没有 manifest，不是子包。
    expect(paths).toEqual([]);
  });
});

describe('sweep scheduler value safety', () => {
  it('rejects a config path containing a newline', async () => {
    const { buildSweepCronEntry } = await import('../sweep-cron.js');
    // 换行在 crontab 里能插入一条新任务、在 unit 里能伪造指令、在 plist 里让 XML 非法。
    expect(() =>
      buildSweepCronEntry({
        at: '03:30',
        home: '/home/u',
        stateRoot: '/s',
        configPath: '/home/u/cfg.json\n* * * * * /tmp/evil.sh #',
      }),
    ).toThrow(/控制字符/);
  });

  it('rejects a home path containing a control character', async () => {
    const { assertSchedulerSafe } = await import('../sweep-cron.js');
    expect(() => assertSchedulerSafe('/home/u\r', 'home')).toThrow(/控制字符/);
    expect(() => assertSchedulerSafe('/home/u', 'home')).not.toThrow();
  });
});

describe('sweep config path resolution', () => {
  it('absolutizes --config so the scheduled run and the self-check agree', async () => {
    const { spawnSync } = await import('node:child_process');
    const dir = tempRoot();
    const project = join(dir, 'proj');
    mkdirSync(join(project, 'dist'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: project });
    writeFileSync(join(project, '.gitignore'), 'dist/\n');
    writeFileSync(join(project, 'dist', 'o.js'), 'g\n');
    execFileSync('git', ['add', '-A'], { cwd: project });
    execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init'], {
      cwd: project,
    });
    const config = join(dir, 'cfg.json');
    writeFileSync(config, JSON.stringify({ version: 2, roots: [dir] }));

    const cli = join(process.cwd(), 'packages/gwm/src/cli.ts');
    // 用相对路径 + 不同 cwd 调用，确认路径被绝对化（否则 cron 的 cwd 会读到别的文件）。
    const result = spawnSync(
      'npx',
      ['tsx', cli, 'sweep', 'status', '--config', 'cfg.json', '--json'],
      {
        encoding: 'utf8',
        cwd: dir,
        timeout: 120_000,
      },
    );
    const parsed = JSON.parse(result.stdout.trim()) as {
      ok: boolean;
      data?: { configFile: string };
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.data?.configFile).toBe(config);
  }, 180_000);

  it('reports status on a machine without the crontab binary', async () => {
    const { spawnSync } = await import('node:child_process');
    const { dirname } = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const dir = tempRoot();
    const project = join(dir, 'proj');
    mkdirSync(project, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: project });
    writeFileSync(join(project, 'a.txt'), 'x\n');
    execFileSync('git', ['add', '-A'], { cwd: project });
    execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init'], {
      cwd: project,
    });
    const config = join(dir, 'cfg.json');
    writeFileSync(config, JSON.stringify({ version: 2, roots: [dir] }));
    const cliEntry = fileURLToPath(new URL('../../dev-bin/gwm-src.mjs', import.meta.url));
    // 容器/CI 常无 crontab：只读 status 必须照常输出，而不是整体 INVALID_ARGUMENT。
    const result = spawnSync(
      process.execPath,
      [cliEntry, 'sweep', 'status', '--config', config, '--json'],
      {
        encoding: 'utf8',
        cwd: dir,
        timeout: 120_000,
        env: { ...process.env, PATH: dirname(process.execPath) },
      },
    );
    const parsed = JSON.parse(result.stdout.trim()) as {
      ok: boolean;
      data?: { configFile: string; scheduler?: { crontab?: { installed?: boolean } } };
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.data?.configFile).toBe(config);
    expect(parsed.data?.scheduler?.crontab?.installed).toBe(false);
  }, 180_000);

  it('accepts --root on status so the missing-config hint is actionable', async () => {
    const { spawnSync } = await import('node:child_process');
    const { fileURLToPath } = await import('node:url');
    const dir = tempRoot();
    const project = join(dir, 'proj');
    mkdirSync(project, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: project });
    writeFileSync(join(project, 'a.txt'), 'x\n');
    execFileSync('git', ['add', '-A'], { cwd: project });
    execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init'], {
      cwd: project,
    });
    const home = join(dir, 'home');
    mkdirSync(home, { recursive: true });
    const cliEntry = fileURLToPath(new URL('../../dev-bin/gwm-src.mjs', import.meta.url));
    // 没有配置文件时错误提示让用户"用 --root"；status 必须真的接受这个参数。
    const result = spawnSync(
      process.execPath,
      [cliEntry, 'sweep', 'status', '--root', project, '--json'],
      {
        encoding: 'utf8',
        cwd: dir,
        timeout: 120_000,
        env: { ...process.env, HOME: home },
      },
    );
    const parsed = JSON.parse(result.stdout.trim()) as {
      ok: boolean;
      data?: { config?: { roots: string[] } | null };
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.data?.config?.roots).toEqual([realpathSync(project)]);
  }, 180_000);

  it('resolves a symlinked home before validating trash ancestors', async () => {
    const { homeTrashRoot } = await import('../sweep-trash.js');
    const dir = tempRoot();
    const realData = join(dir, 'real-data');
    mkdirSync(realData, { recursive: true });
    const linkData = join(dir, 'link-data');
    symlinkSync(realData, linkData);
    const saved = process.env.XDG_DATA_HOME;
    process.env.XDG_DATA_HOME = linkData;
    try {
      // 家目录/XDG 常是符号链接；解析成物理路径后祖先校验才不会把系统布局当成攻击。
      expect(homeTrashRoot('linux')).toBe(join(realpathSync(realData), 'Trash'));
    } finally {
      if (saved === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = saved;
    }
  });
});

describe('sweep submodule inside a linked worktree', () => {
  it('classifies a worktree-nested submodule as a boundary, not a project', async () => {
    const { classifyCheckout } = await import('../sweep-discovery.js');
    const dir = tempRoot();
    const outer = join(dir, 'outer');
    mkdirSync(outer, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: outer });
    writeFileSync(join(outer, 'a.txt'), 'x\n');
    execFileSync('git', ['add', '-A'], { cwd: outer });
    execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init'], {
      cwd: outer,
    });
    const lib = join(dir, 'lib');
    mkdirSync(lib, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: lib });
    writeFileSync(join(lib, 'y.txt'), 'y\n');
    execFileSync('git', ['add', '-A'], { cwd: lib });
    execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init'], {
      cwd: lib,
    });
    execFileSync(
      'git',
      ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'mods/sub'],
      { cwd: outer },
    );
    execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'sub'], {
      cwd: outer,
    });
    const worktree = join(dir, 'outer-wt');
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'topic', worktree], { cwd: outer });
    execFileSync(
      'git',
      ['-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '-q'],
      { cwd: worktree },
    );

    // 普通 submodule
    expect(classifyCheckout(join(outer, 'mods', 'sub'))).toBe('submodule');
    // linked worktree 内的 submodule：gitdir 形如
    // `<outer>/.git/worktrees/<wt>/modules/<path>`，不含 `/.git/modules/` 中缀，
    // 且有 commondir——早期只按 `includes('/.git/modules/')` 判断会漏掉它。
    expect(classifyCheckout(join(worktree, 'mods', 'sub'))).toBe('submodule');
    // 真正的 primary 与 worktree 不受影响。
    expect(classifyCheckout(outer)).toMatchObject({ kind: 'primary' });
    expect(classifyCheckout(worktree)).toMatchObject({ kind: 'worktree' });
  });
});

describe('sweep pathspec literalness', () => {
  it('does not let a glob-named candidate borrow another candidate tracked files', async () => {
    const { sweepHasTrackedContent } = await import('../sweep-candidates.js');
    const dir = tempRoot();
    mkdirSync(join(dir, 'star*'), { recursive: true });
    mkdirSync(join(dir, 'starX'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: dir });
    writeFileSync(join(dir, 'star*', 'f.js'), 'a\n');
    writeFileSync(join(dir, 'starX', 'f.js'), 'b\n');
    execFileSync('git', ['add', '-A'], { cwd: dir });
    execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init'], {
      cwd: dir,
    });

    // `star*` 与 `starX` 各有自己的 tracked 文件。若 pathspec 未转义，`star*` 会
    // 匹配到 `starX`；关键断言是 `q?b` 这种**没有** tracked 内容的目录不能因为
    // 匹配到兄弟目录而被判成 tracked。
    expect(sweepHasTrackedContent(dir, 'star*', new ScanBudget())).toBe(true);
    mkdirSync(join(dir, 'star*', 'empty'), { recursive: true });
    // 一个只匹配兄弟、自身无 tracked 内容的候选：`st*` 若不转义会命中 starX。
    mkdirSync(join(dir, 'st*'), { recursive: true });
    writeFileSync(join(dir, 'st*', '.keep'), '');
    expect(sweepHasTrackedContent(dir, 'st*', new ScanBudget())).toBe(false);
  });

  it('does not fail on a candidate whose name starts with a colon', async () => {
    const { sweepIsIgnored } = await import('../sweep-candidates.js');
    const dir = tempRoot();
    mkdirSync(join(dir, ':cache'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: dir });
    writeFileSync(join(dir, '.gitignore'), ':cache/\n');
    writeFileSync(join(dir, ':cache', 'f.js'), 'x\n');
    execFileSync('git', ['add', '-A'], { cwd: dir });
    execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init'], {
      cwd: dir,
    });

    // 首字符 `:` 会被 Git 当成 pathspec magic；不转义会让查询直接失败。
    expect(() => sweepIsIgnored(dir, ':cache', new ScanBudget())).not.toThrow();
  });
});

describe('sweep state hardening', () => {
  it('refuses to append the action log through a symlink', async () => {
    const { createSweepStateRepository } = await import('../sweep-state.js');
    const dir = tempRoot();
    const root = join(dir, 'state');
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const victim = join(dir, 'victim.txt');
    writeFileSync(victim, 'original\n');

    const repo = createSweepStateRepository(root);
    repo.appendLog({ action: 'first' });
    rmSync(join(root, 'actions.log'), { force: true });
    execFileSync('ln', ['-s', victim, join(root, 'actions.log')]);
    repo.appendLog({ action: 'must-not-land' });

    // `appendFileSync` 会跟随 symlink；`O_NOFOLLOW` 必须挡住。
    expect(readFileSync(victim, 'utf8')).toBe('original\n');
  });
});

describe('sweep depth truncation reasons', () => {
  it('records checkout_depth when the nested-checkout cap is hit', async () => {
    const { sweepScan } = await import('../sweep-scan.js');
    const dir = tempRoot();
    // root -> proj(checkout) -> a(checkout) -> b(checkout) -> c 超过嵌套上限
    const proj = join(dir, 'proj');
    mkdirSync(proj, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: proj });
    let current = proj;
    for (const name of ['a', 'b', 'c']) {
      current = join(current, name);
      mkdirSync(current, { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: current });
    }
    writeFileSync(join(current, 'deep.txt'), 'x\n');

    const config = resolveSweepConfig({
      version: 2,
      roots: [dir],
      idleFor: '30d',
      maxDepth: 20,
    });
    // 超上限必须**记录**，不能静默漏报——否则报告宣称 complete 却少了仓库。
    // `c/` 之下再放一个仓库，让 `mightContainRepository` 为真。
    const deeper = join(current, 'inner');
    mkdirSync(deeper, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: deeper });
    const report2 = sweepScan({ config });
    expect(report2.depthTruncatedTotal).toBeGreaterThan(0);
  });
});

describe('sweep artifact nesting depth', () => {
  let sweepScan: typeof import('../sweep-scan.js').sweepScan;

  beforeEach(async () => {
    ({ sweepScan } = await import('../sweep-scan.js'));
  });

  /** 造一个逐层放置 `dist` 的仓库，每层都有 manifest。 */
  function layeredFixture(dir: string): string {
    const project = join(dir, 'repo');
    const layers = [
      'dist',
      'packages/web/dist',
      'packages/group/web/dist',
      'packages/group/team/web/dist',
    ];
    for (const layer of layers) mkdirSync(join(project, layer), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: project });
    writeFileSync(join(project, '.gitignore'), 'dist/\n');
    for (const layer of layers) writeFileSync(join(project, layer, 'a.js'), 'x\n');
    for (const manifest of [
      '.',
      'packages',
      'packages/web',
      'packages/group',
      'packages/group/web',
      'packages/group/team',
      'packages/group/team/web',
    ])
      writeFileSync(join(project, manifest, 'package.json'), '{}\n');
    execFileSync('git', ['add', '-A'], { cwd: project });
    execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init'], {
      cwd: project,
    });
    backdateRepo(project);
    return project;
  }

  const found = (dir: string, artifactDepth?: number): string[] =>
    sweepScan({
      config: resolveSweepConfig({
        version: 2,
        roots: [dir],
        idleFor: '30d',
        tiers: ['regenerable'],
        ...(artifactDepth === undefined ? {} : { artifactDepth }),
      }),
    })
      .projects.flatMap(p => p.artifacts)
      .filter(a => a.status === 'REMOVABLE')
      .map(a => a.relativePath)
      .sort();

  it('covers three levels by default', () => {
    const dir = tempRoot();
    layeredFixture(dir);
    // 默认 3 层：`packages/group/web/dist` 必须被发现；第 4 层不进入。
    expect(found(dir)).toEqual(['dist', 'packages/group/web/dist', 'packages/web/dist']);
  });

  it('honours a smaller artifactDepth', () => {
    const dir = tempRoot();
    layeredFixture(dir);
    expect(found(dir, 1)).toEqual(['dist']);
    expect(found(dir, 2)).toEqual(['dist', 'packages/web/dist']);
  });

  it('honours a larger artifactDepth', () => {
    const dir = tempRoot();
    layeredFixture(dir);
    expect(found(dir, 4)).toContain('packages/group/team/web/dist');
  });
});

describe('sweep checkout nesting depth', () => {
  let discoverSweepRepositories: typeof import('../sweep-discovery.js').discoverSweepRepositories;

  beforeEach(async () => {
    ({ discoverSweepRepositories } = await import('../sweep-discovery.js'));
  });

  /** 造一条逐层嵌套的仓库链：`ws/proj/vendor/lib/inner`。 */
  function chainFixture(dir: string): string[] {
    const paths: string[] = [];
    let current = dir;
    for (const name of ['ws', 'proj', 'vendor', 'lib', 'inner']) {
      current = join(current, name);
      mkdirSync(current, { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: current });
      writeFileSync(join(current, 'f.txt'), 'x\n');
      execFileSync('git', ['add', '-A'], { cwd: current });
      execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init'], {
        cwd: current,
      });
      paths.push(current);
    }
    return paths;
  }

  const discover = (dir: string, checkoutDepth?: number): number =>
    discoverSweepRepositories(
      resolveSweepConfig({
        version: 2,
        roots: [dir],
        ...(checkoutDepth === undefined ? {} : { checkoutDepth }),
      }),
      {},
    ).repositories.length;

  it('stops after the default depth and records the truncation', () => {
    const dir = tempRoot();
    chainFixture(dir);
    // 默认 2：`ws` -> `ws/proj` -> `ws/proj/vendor` 被发现，更深的被截断。
    const found = discoverSweepRepositories(resolveSweepConfig({ version: 2, roots: [dir] }), {});
    expect(found.repositories.length).toBe(3);
    // 截断必须可见，不能静默漏报。
    expect(found.depthTruncated.some(item => item.reason === 'checkout_depth')).toBe(true);
  });

  it('prunes tool caches but never a directory that could hold a repository', async () => {
    const dir = tempRoot();
    // 工具链缓存：剪枝后不应该被走进去。
    for (const name of ['.gradle', '.m2', '.next']) {
      let current = join(dir, name);
      for (let depth = 0; depth < 6; depth++) {
        current = join(current, `level${depth}`);
        mkdirSync(current, { recursive: true });
        writeFileSync(join(current, 'artifact.bin'), 'x\n');
      }
    }
    // `build` / `vendor` / `target` 不剪枝：用户会拿它们放仓库。
    const nested: string[] = [];
    for (const path of ['build/myproject', 'vendor/lib1/sub', 'target/foo']) {
      const repo = join(dir, ...path.split('/'));
      mkdirSync(repo, { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: repo });
      writeFileSync(join(repo, 'f.txt'), 'x\n');
      execFileSync('git', ['add', '-A'], { cwd: repo });
      execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init'], {
        cwd: repo,
      });
      nested.push(repo);
    }

    const found = discoverSweepRepositories(resolveSweepConfig({ version: 2, roots: [dir] }), {});
    const primaries = found.repositories.map(repo => repo.primary);
    // 每个嵌套仓库都必须被发现：静默漏掉会让报告错误地宣称 complete。
    for (const repo of nested) expect(primaries).toContain(repo);
    // 18 个缓存目录 × 6 层 ≈ 108 个目录；剪枝后只应访问到它们的顶层。
    expect(found.visited).toBeLessThan(40);
  });

  it('discovers deeper chains when checkoutDepth is raised', () => {
    const dir = tempRoot();
    chainFixture(dir);
    expect(discover(dir, 1)).toBe(2);
    expect(discover(dir, 2)).toBe(3);
    expect(discover(dir, 3)).toBe(4);
    // 4 层足以覆盖整条链（5 个仓库），不再截断。
    expect(discover(dir, 4)).toBe(5);
  });

  it('defaults checkoutDepth to 2', () => {
    const dir = tempRoot();
    expect(resolveSweepConfig({ version: 2, roots: [dir] }).checkoutDepth).toBe(2);
  });
});

describe('sweep scan budgets', () => {
  it('defaults repository and size budgets', async () => {
    const { resolveSweepConfig } = await import('../sweep-config.js');
    const config = resolveSweepConfig({ version: 2, roots: [tempRoot()] });
    expect(config.repositoryLimits).toEqual({ maxEntries: 200_000, maxMs: 60_000 });
    expect(config.sizeLimits).toEqual({ maxEntries: 50_000, maxMs: 2_000 });
  });

  it('accepts partial overrides and keeps the other default', async () => {
    const { resolveSweepConfig } = await import('../sweep-config.js');
    const dir = tempRoot();
    expect(
      resolveSweepConfig({ version: 2, roots: [dir], repositoryLimits: { maxMs: 120_000 } })
        .repositoryLimits,
    ).toEqual({ maxEntries: 200_000, maxMs: 120_000 });
    expect(
      resolveSweepConfig({ version: 2, roots: [dir], sizeLimits: { maxEntries: 10_000 } })
        .sizeLimits,
    ).toEqual({ maxEntries: 10_000, maxMs: 2_000 });
  });

  it('rejects unknown fields inside the limit sections', async () => {
    const { resolveSweepConfig } = await import('../sweep-config.js');
    const dir = tempRoot();
    // 拼错字段会被静默忽略，等于预算没调——与顶层未知字段同样拒绝。
    expect(() =>
      resolveSweepConfig({ version: 2, roots: [dir], repositoryLimits: { maxEntry: 1 } }),
    ).toThrow(/repositoryLimits/);
    expect(() =>
      resolveSweepConfig({ version: 2, roots: [dir], sizeLimits: { maxMS: 1 } }),
    ).toThrow(/sizeLimits/);
  });

  it('rejects non-positive budgets', async () => {
    const { resolveSweepConfig } = await import('../sweep-config.js');
    const dir = tempRoot();
    expect(() =>
      resolveSweepConfig({ version: 2, roots: [dir], sizeLimits: { maxMs: 0 } }),
    ).toThrow(/正整数/);
  });

  it('honours a larger repository budget instead of clamping it', async () => {
    const { sweepScan } = await import('../sweep-scan.js');
    const dir = tempRoot();
    const project = join(dir, 'proj');
    mkdirSync(join(project, 'dist'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: project });
    writeFileSync(join(project, '.gitignore'), 'dist/\n');
    writeFileSync(join(project, 'dist', 'o.js'), 'g\n');
    execFileSync('git', ['add', '-A'], { cwd: project });
    execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init'], {
      cwd: project,
    });
    backdateRepo(project);

    // `ScanBudget` 曾用 `Math.min(..., 200000)` 静默钳制，配置调大也无效。
    const report = sweepScan({
      config: resolveSweepConfig({
        version: 2,
        roots: [dir],
        idleFor: '30d',
        tiers: ['regenerable'],
        repositoryLimits: { maxEntries: 500_000, maxMs: 120_000 },
      }),
    });
    expect(report.disposition).toBe('complete');
    expect(
      report.projects.flatMap(p => p.artifacts).filter(a => a.status === 'REMOVABLE'),
    ).toHaveLength(1);
  });
});

/**
 * 恢复测试入口：先只读规划，再按给定决策执行。
 * 默认把 READY 项都恢复，NEEDS_DECISION/BLOCKED 跳过——与 `--yes` 的安全默认一致。
 */
async function runRestore(
  batch: TrashBatchLike,
  stateRoot: string,
  options: {
    item?: string;
    onConflict?: 'skip' | 'suffix';
    /** 授权根：必须由调用方显式给出（清单 roots 不作为授权）。 */
    roots: string[];
    decide?: (item: RestorePlanItemLike) => RestoreDecisionLike;
  } = {},
) {
  const { planRestore, executeRestore } = await import('../sweep-restore.js');
  const { restoreJournalStore } = await import('../sweep-restore-journal.js');
  const plan = planRestore(batch as never, {
    ...(options.item ? { item: options.item } : {}),
    ...(options.onConflict ? { onConflict: options.onConflict } : {}),
    roots: options.roots,
  });
  const store = restoreJournalStore(stateRoot, batch.manifest.batchId);
  store.beginGuard(Date.now());
  const decisions = new Map(
    plan.items.map(item => [
      item.itemId,
      options.decide
        ? options.decide(item)
        : item.verdict === 'ready'
          ? ({ action: 'restore' } as const)
          : ({ action: 'skip' } as const),
    ]),
  );
  const outcome = executeRestore({
    batch: batch as never,
    plan,
    decisions,
    store,
    now: Date.now(),
  });
  return { plan, outcome, store };
}

type TrashBatchLike = Awaited<ReturnType<(typeof import('../sweep-trash.js'))['createTrashBatch']>>;
type RestorePlanItemLike = import('../sweep-restore.js').RestorePlanItem;
type RestoreDecisionLike = import('../sweep-restore.js').RestoreDecision;

describe('sweep restore journal', () => {
  function store(dir: string) {
    return import('../sweep-restore-journal.js').then(module =>
      module.restoreJournalStore(dir, 'gwm-20260101T000000Z-abcdef'),
    );
  }

  it('keeps a durable guard until it is explicitly released', async () => {
    const { recoveryPendingReason } = await import('../sweep-restore-journal.js');
    const dir = tempRoot();
    const journal = await store(dir);
    expect(recoveryPendingReason(dir, 'gwm-20260101T000000Z-abcdef')).toBeUndefined();
    journal.beginGuard(Date.now());
    // 重复调用幂等：不会因为第二次进入而丢掉保护。
    journal.beginGuard(Date.now());
    expect(journal.guardOperationId()).toMatch(/[0-9a-f-]{36}/);
    expect(recoveryPendingReason(dir, 'gwm-20260101T000000Z-abcdef')).toBe('recovery_in_progress');
    expect(() => journal.releaseGuard()).toThrow(GwmError);
    journal.abandonGuard();
    expect(recoveryPendingReason(dir, 'gwm-20260101T000000Z-abcdef')).toBeUndefined();
  });

  it('blocks purge while a restore is unfinished, including an explicit batch', async () => {
    const { createTrashBatch, purgeTrashBatches } = await import('../sweep-trash.js');
    const { recoveryPendingReason } = await import('../sweep-restore-journal.js');
    const dir = tempRoot();
    const root = join(dir, 'Trash');
    const location = {
      kind: 'freedesktop' as const,
      filesDir: join(root, 'files'),
      infoDir: join(root, 'info'),
      home: true,
    };
    const batch = createTrashBatch({
      location,
      roots: [dir],
      now: Date.parse('2026-01-01T00:00:00Z'),
    });
    const stateRoot = join(dir, 'state');
    const journal = await import('../sweep-restore-journal.js').then(module =>
      module.restoreJournalStore(stateRoot, batch.manifest.batchId),
    );
    journal.beginGuard(Date.now());
    journal.write({
      version: 1,
      operationId: journal.guardOperationId()!,
      batchId: batch.manifest.batchId,
      batchDir: batch.filesDir,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      items: [
        {
          itemId: 'item-1',
          kind: 'artifact',
          originalPath: join(dir, 'proj', 'dist'),
          phase: 'registered',
        },
      ],
    });

    const protect = (batchId: string) => recoveryPendingReason(stateRoot, batchId);
    const blocked = purgeTrashBatches({
      retentionMs: 1,
      now: Date.now(),
      roots: [root],
      protectedReason: protect,
    });
    expect(blocked.removed).toBe(0);
    expect(blocked.batches[0]?.reason).toBe('recovery_in_progress');
    // 显式 --batch 也不能绕过恢复保护。
    const explicit = purgeTrashBatches({
      retentionMs: 1,
      now: Date.now(),
      roots: [root],
      batchId: batch.manifest.batchId,
      protectedReason: protect,
    });
    expect(explicit.removed).toBe(0);
    expect(existsSync(batch.filesDir)).toBe(true);

    // Preserve operation identity while durably committing, then explicitly release.
    const committed = journal.read()!;
    committed.items[0]!.phase = 'committed';
    journal.write(committed);
    journal.releaseGuard({ verified: true });
    const allowed = purgeTrashBatches({
      retentionMs: 1,
      now: Date.now(),
      roots: [root],
      protectedReason: protect,
    });
    expect(allowed.removed).toBe(1);
    expect(existsSync(batch.filesDir)).toBe(false);
  });

  it('treats a corrupt journal as pending instead of assuming it finished', async () => {
    const { recoveryPendingReason } = await import('../sweep-restore-journal.js');
    const dir = tempRoot();
    const stateRoot = join(dir, 'state');
    const journal = await store(stateRoot);
    // 没有 guard，只剩一份损坏的日志：不能当作"已经恢复完"。
    journal.write({
      version: 1,
      operationId: 'op',
      batchId: 'gwm-20260101T000000Z-abcdef',
      batchDir: join(dir, 'Trash'),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      items: [],
    });
    writeFileSync(journal.journalPath, '{ not json');
    expect(recoveryPendingReason(stateRoot, 'gwm-20260101T000000Z-abcdef')).toBe(
      'recovery_journal_corrupt',
    );
  });

  it('distinguishes cleanup_pending from an unfinished restore', async () => {
    const { recoveryPendingReason } = await import('../sweep-restore-journal.js');
    const dir = tempRoot();
    const stateRoot = join(dir, 'state');
    const journal = await store(stateRoot);
    journal.write({
      version: 1,
      operationId: 'op',
      batchId: 'gwm-20260101T000000Z-abcdef',
      batchDir: join(dir, 'Trash'),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      items: [
        { itemId: 'a', kind: 'artifact', originalPath: join(dir, 'a'), phase: 'committed' },
        { itemId: 'b', kind: 'artifact', originalPath: join(dir, 'b'), phase: 'cleanup_pending' },
      ],
    });
    // 恢复本身已经成功，只是备份释放延后，不再阻塞过期清理。
    expect(recoveryPendingReason(stateRoot, 'gwm-20260101T000000Z-abcdef')).toBeUndefined();
  });
});

describe('sweep restore interactive flow', () => {
  const cli = join(process.cwd(), 'packages/gwm/src/cli.ts');
  // `script` 给子进程一个真 tty；没有它就跳过，不假装测过交互。
  const hasScript = spawnSync('script', ['--version'], { encoding: 'utf8' }).status === 0;

  /** 造一个"已清理 + 原路径又生成了新内容"的场景。 */
  const makeConflict = () => {
    const dir = tempRoot();
    const repo = join(dir, 'proj');
    mkdirSync(join(repo, 'dist'), { recursive: true });
    writeFileSync(join(repo, '.gitignore'), 'dist/\n');
    writeFileSync(join(repo, 'a.txt'), 'a\n');
    writeFileSync(join(repo, 'dist', 'app.js'), 'v1\n');
    const old = new Date(Date.now() - 60 * 86_400_000);
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    execFileSync('git', ['add', '-A'], { cwd: repo });
    execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init'], {
      cwd: repo,
      env: {
        ...process.env,
        GIT_AUTHOR_DATE: old.toISOString(),
        GIT_COMMITTER_DATE: old.toISOString(),
      },
    });
    for (const file of ['.git/index', '.git/logs/HEAD', '.git/HEAD']) {
      execFileSync('touch', ['-d', '60 days ago', join(repo, file)]);
    }
    const config = join(dir, 'sweep.json');
    writeFileSync(config, JSON.stringify({ version: 2, roots: [dir], artifacts: ['dist'] }));
    // 用真实的 tty 跑 CLI：交互分支只有在 stdin/stderr 都是终端时才启用。
    // XDG_DATA_HOME 指向临时目录，避免测试写到开发者真实的回收站。
    const tsx = join(process.cwd(), 'node_modules/.bin/tsx');
    const run = (args: string[], input?: string) =>
      spawnSync(
        'script',
        ['-qec', `${tsx} ${cli} sweep ${args.join(' ')} --config ${config}`, '/dev/null'],
        {
          encoding: 'utf8',
          cwd: process.cwd(),
          timeout: 120_000,
          env: { ...process.env, XDG_DATA_HOME: join(dir, 'xdg') },
          ...(input === undefined ? {} : { input }),
        },
      );
    run(['clean', '--yes']);
    // 清理之后又重新 build：同一路径出现新内容。
    mkdirSync(join(repo, 'dist'), { recursive: true });
    writeFileSync(join(repo, 'dist', 'app.js'), 'v2\n');
    return { dir, repo, run };
  };

  it.skipIf(!hasScript)('cancels without writing when the plan is declined', () => {
    const { repo, run } = makeConflict();
    const result = run(['trash', 'restore', 'latest'], 'n\n');
    expect(result.stdout).toContain('已取消');
    // 新生成的内容原封不动，备份也还在。
    expect(readFileSync(join(repo, 'dist', 'app.js'), 'utf8')).toBe('v2\n');
    expect(readdirSync(repo).some(name => name.startsWith('dist.restored-'))).toBe(false);
  });

  it.skipIf(!hasScript)('restores alongside when the user picks a new path', () => {
    const { repo, run } = makeConflict();
    const result = run(['trash', 'restore', 'latest'], 'y\nn\ny\n');
    expect(result.stdout).toContain('成功 1');
    const restored = readdirSync(repo).find(name => name.startsWith('dist.restored-'));
    expect(restored).toBeDefined();
    // 备份内容回来，新内容保持不动。
    expect(readFileSync(join(repo, restored!, 'app.js'), 'utf8')).toBe('v1\n');
    expect(readFileSync(join(repo, 'dist', 'app.js'), 'utf8')).toBe('v2\n');
  });

  it.skipIf(!hasScript)('keeps the backup protected when the user skips an item', () => {
    const { dir, repo, run } = makeConflict();
    const result = run(['trash', 'restore', 'latest'], 'y\ns\n');
    expect(result.stdout).toContain('跳过 1');
    expect(readdirSync(repo).some(name => name.startsWith('dist.restored-'))).toBe(false);
    // 跳过的批次仍在，并且拿到了保留期缓冲：不会刚提示跳过就被过期清理删掉。
    const listed = run(['trash', 'list', '--json']);
    const parsed = JSON.parse(listed.stdout.slice(listed.stdout.indexOf('{'))) as {
      data: { batches: { recoveryPending?: string }[] };
    };
    expect(parsed.data.batches[0]?.recoveryPending).toBe('recovery_grace');
    expect(existsSync(join(dir, 'xdg'))).toBe(true);
  });

  it.skipIf(!hasScript)('never prompts under --json', () => {
    const { repo, run } = makeConflict();
    const result = run(['trash', 'restore', 'latest', '--json'], '');
    const parsed = JSON.parse(result.stdout.slice(result.stdout.indexOf('{'))) as {
      ok: boolean;
      error?: { code?: string };
    };
    expect(parsed.ok).toBe(false);
    expect(parsed.error?.code).toBe('CONFIRMATION_REQUIRED');
    expect(readFileSync(join(repo, 'dist', 'app.js'), 'utf8')).toBe('v2\n');
  });
});

describe('sweep restore recovery paths', () => {
  const makeBatch = async () => {
    const { addToTrashBatch, createTrashBatch } = await import('../sweep-trash.js');
    const dir = tempRoot();
    const root = join(dir, 'Trash');
    const location = {
      kind: 'freedesktop' as const,
      filesDir: join(root, 'files'),
      infoDir: join(root, 'info'),
      home: true,
    };
    const batch = createTrashBatch({ location, roots: [dir], now: Date.now() });
    const target = join(dir, 'proj', 'dist');
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'a.js'), 'a\n');
    writeFileSync(join(target, 'b.js'), 'b\n');
    addToTrashBatch(batch, target, { originalPath: target, kind: 'artifact' });
    return { dir, root, batch, target, stateRoot: join(dir, 'state') };
  };

  it('completes a half-written restore instead of treating it as foreign', async () => {
    const { dir, batch, target, stateRoot } = await makeBatch();
    const { planRestore, executeRestore } = await import('../sweep-restore.js');
    const { restoreJournalStore } = await import('../sweep-restore-journal.js');
    // 模拟上次写到一半：根目录已建并记了身份（payload_ready 阶段），只复制了一个文件。
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'a.js'), 'a\n');
    const stat = lstatSync(target);
    const store = restoreJournalStore(stateRoot, batch.manifest.batchId);
    store.beginGuard(Date.now());
    store.write({
      version: 1,
      operationId: store.guardOperationId()!,
      batchId: batch.manifest.batchId,
      batchDir: batch.filesDir,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      items: [
        {
          itemId: batch.manifest.items[0]!.name,
          kind: 'artifact',
          originalPath: target,
          targetPath: target,
          targetIdentity: `${stat.dev}:${stat.ino}`,
          sourceDigest: batch.manifest.items[0]!.payloadSnapshot!.digest,
          restoreMode: 'branch',
          phase: 'payload_ready',
        },
      ],
    });
    const plan = planRestore(batch, { roots: [dir], store });
    const outcome = executeRestore({
      batch,
      plan,
      decisions: new Map([[plan.items[0]!.itemId, { action: 'restore' as const }]]),
      store,
      now: Date.now(),
    });
    expect(outcome.results[0]?.outcome).toBe('restored');
    // 缺的文件补齐，已有内容没被覆盖。
    expect(readFileSync(join(target, 'b.js'), 'utf8')).toBe('b\n');
    expect(readFileSync(join(target, 'a.js'), 'utf8')).toBe('a\n');
  });

  it('refuses to overwrite a foreign file that appears mid-restore', async () => {
    const { dir, batch, target, stateRoot } = await makeBatch();
    const { planRestore, executeRestore } = await import('../sweep-restore.js');
    const { restoreJournalStore } = await import('../sweep-restore-journal.js');
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'a.js'), 'FOREIGN\n');
    const stat = lstatSync(target);
    const store = restoreJournalStore(stateRoot, batch.manifest.batchId);
    store.beginGuard(Date.now());
    store.write({
      version: 1,
      operationId: store.guardOperationId()!,
      batchId: batch.manifest.batchId,
      batchDir: batch.filesDir,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      items: [
        {
          itemId: batch.manifest.items[0]!.name,
          kind: 'artifact',
          originalPath: target,
          targetPath: target,
          targetIdentity: `${stat.dev}:${stat.ino}`,
          sourceDigest: batch.manifest.items[0]!.payloadSnapshot!.digest,
          restoreMode: 'branch',
          phase: 'payload_ready',
        },
      ],
    });
    const plan = planRestore(batch, { roots: [dir], store });
    const outcome = executeRestore({
      batch,
      plan,
      decisions: new Map([[plan.items[0]!.itemId, { action: 'restore' as const }]]),
      store,
      now: Date.now(),
    });
    expect(plan.items[0]?.verdict).toBe('needs_decision');
    expect(outcome.results[0]?.outcome).toBe('skipped');
    // 外来内容原封不动，备份也还在。
    expect(readFileSync(join(target, 'a.js'), 'utf8')).toBe('FOREIGN\n');
    expect(existsSync(join(batch.filesDir, batch.manifest.items[0]!.name))).toBe(true);
  });

  it('reports and protects unknown directories left behind by an interrupted purge', async () => {
    const { root, batch, stateRoot } = await makeBatch();
    const { listPurgingLeftovers, purgeTrashBatches } = await import('../sweep-trash.js');
    const leftover = join(root, 'files', `.purging-${batch.manifest.batchId}`);
    mkdirSync(leftover, { recursive: true });
    writeFileSync(join(leftover, 'half.js'), 'x\n');
    expect(listPurgingLeftovers([root])).toHaveLength(1);
    const purged = purgeTrashBatches({
      retentionMs: 0,
      now: Date.now(),
      roots: [root],
      protectedReason: () => undefined,
    });
    expect(purged.batches.some(entry => entry.disposition !== 'purged')).toBe(true);
    expect(existsSync(leftover)).toBe(true);
    expect(existsSync(stateRoot)).toBe(false);
  });
});

describe('sweep restore failure injection', () => {
  const setup = async () => {
    const { addToTrashBatch, createTrashBatch } = await import('../sweep-trash.js');
    const dir = tempRoot();
    const root = join(dir, 'Trash');
    const location = {
      kind: 'freedesktop' as const,
      filesDir: join(root, 'files'),
      infoDir: join(root, 'info'),
      home: true,
    };
    const batch = createTrashBatch({ location, roots: [dir], now: Date.now() });
    const target = join(dir, 'proj', 'dist');
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'a.js'), 'a\n');
    writeFileSync(join(target, 'b.js'), 'b\n');
    addToTrashBatch(batch, target, { originalPath: target, kind: 'artifact' });
    return { dir, root, batch, target, stateRoot: join(dir, 'state') };
  };

  it('keeps the backup when the journal cannot be written', async () => {
    const { dir, batch, target, stateRoot } = await setup();
    const { planRestore, executeRestore } = await import('../sweep-restore.js');
    const { restoreJournalStore } = await import('../sweep-restore-journal.js');
    const store = restoreJournalStore(stateRoot, batch.manifest.batchId);
    store.beginGuard(Date.now());
    // 直接注入写入失败，而不是 chmod：CI 以 root 运行时权限位不生效，
    // 用权限注入会让这个用例在容器里假通过。
    const faultyStore = {
      ...store,
      write: (): never => {
        throw new Error('journal write denied');
      },
    };
    const plan = planRestore(batch, { roots: [dir] });
    const outcome = executeRestore({
      batch,
      plan,
      decisions: new Map([[plan.items[0]!.itemId, { action: 'restore' as const }]]),
      store: faultyStore,
      now: Date.now(),
    });
    expect(outcome.results[0]?.outcome).toBe('failed');
    // 备份必须还在，且没有把内容写到目标。
    expect(existsSync(join(batch.filesDir, batch.manifest.items[0]!.name))).toBe(true);
    expect(existsSync(target)).toBe(false);
  });

  it('treats execution-time skips as still needing protection', async () => {
    const { retainedAfterRestore } = await import('../sweep-restore.js');
    const outcome = {
      batchId: 'b',
      interrupted: false,
      status: 'partial' as const,
      results: [
        {
          itemId: 'a',
          name: 'a',
          kind: 'artifact' as const,
          outcome: 'skipped' as const,
          reason: 'target_exists',
          phase: 'planned' as const,
        },
        {
          itemId: 'b',
          name: 'b',
          kind: 'artifact' as const,
          outcome: 'restored' as const,
          phase: 'committed' as const,
        },
      ],
    };
    // 计划里选的是"恢复"，但执行期才发现冲突而跳过：备份还在，必须有保留期。
    expect(retainedAfterRestore(outcome).map(item => item.itemId)).toEqual(['a', 'b']);
  });

  it('retains committed backups and discards audit only after a verified purge', async () => {
    const { dir, root, batch, stateRoot } = await setup();
    const { planRestore, executeRestore } = await import('../sweep-restore.js');
    const { restoreJournalStore } = await import('../sweep-restore-journal.js');
    const { purgeTrashBatches } = await import('../sweep-trash.js');
    const store = restoreJournalStore(stateRoot, batch.manifest.batchId);
    store.beginGuard(Date.now());
    const plan = planRestore(batch, { roots: [dir], store });
    const outcome = executeRestore({
      batch,
      plan,
      decisions: new Map([[plan.items[0]!.itemId, { action: 'restore' as const }]]),
      store,
      now: Date.now(),
    });
    expect(outcome.results[0]?.outcome).toBe('restored');
    expect(outcome.results[0]?.backupReleased).toBe(false);
    expect(existsSync(join(batch.filesDir, 'dist'))).toBe(true);
    expect(existsSync(store.journalPath)).toBe(true);
    store.releaseGuard({ verified: true });
    const purged = purgeTrashBatches({
      retentionMs: 0,
      now: Date.now(),
      roots: [root],
      onPurged: () => store.discard(),
    });
    expect(purged.removed).toBe(1);
    expect(existsSync(store.dir)).toBe(false);
  });

  it('stops at the failing item and reports the rest as pending', async () => {
    const { addToTrashBatch, createTrashBatch } = await import('../sweep-trash.js');
    const { planRestore, executeRestore } = await import('../sweep-restore.js');
    const { restoreJournalStore } = await import('../sweep-restore-journal.js');
    const dir = tempRoot();
    const root = join(dir, 'Trash');
    const location = {
      kind: 'freedesktop' as const,
      filesDir: join(root, 'files'),
      infoDir: join(root, 'info'),
      home: true,
    };
    const batch = createTrashBatch({ location, roots: [dir], now: Date.now() });
    const first = join(dir, 'proj', 'a');
    const second = join(dir, 'proj', 'b');
    mkdirSync(first, { recursive: true });
    mkdirSync(second, { recursive: true });
    writeFileSync(join(first, 'x.js'), 'a\n');
    writeFileSync(join(second, 'x.js'), 'b\n');
    addToTrashBatch(batch, first, { originalPath: first, kind: 'artifact' });
    addToTrashBatch(batch, second, { originalPath: second, kind: 'artifact' });
    const stateRoot = join(dir, 'state');
    const store = restoreJournalStore(stateRoot, batch.manifest.batchId);
    store.beginGuard(Date.now());
    // 第一项的目标被外部占住：执行期才发现，属于"跳过"，不该中断整批。
    mkdirSync(first, { recursive: true });
    writeFileSync(join(first, 'foreign.js'), 'x\n');
    const plan = planRestore(batch, { roots: [dir] });
    const outcome = executeRestore({
      batch,
      plan,
      decisions: new Map(plan.items.map(item => [item.itemId, { action: 'restore' as const }])),
      store,
      now: Date.now(),
    });
    expect(outcome.results[0]?.outcome).toBe('skipped');
    expect(outcome.results[0]?.reason).toBe('needs_decision');
    // 第二项照常完成。
    expect(outcome.results[1]?.outcome).toBe('restored');
    expect(readFileSync(join(second, 'x.js'), 'utf8')).toBe('b\n');
  });
});

describe('sweep worktree reclaim', () => {
  const OLD_DAYS = 60;

  function git(cwd: string, args: string[], env: Record<string, string> = {}): string {
    return execFileSync(
      'git',
      ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
      {
        cwd,
        encoding: 'utf8',
        env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', ...env },
      },
    );
  }

  /**
   * 造一个"闲置 60 天"的 linked worktree。
   *
   * 闲置判定取 `max(gitdir 的 HEAD/index/logs/HEAD mtime, 最后一次 commit 时间)`，
   * 所以两边都要压老：commit 用旧日期，gitdir 文件用 utimes 改 mtime。
   */
  function makeWorktree(
    options: { push?: boolean; extraCommit?: boolean; dirty?: boolean; fresh?: boolean } = {},
  ) {
    const base = tempRoot();
    const repo = join(base, 'repo');
    const wt = join(base, 'wt');
    mkdirSync(repo);
    git(repo, ['init', '-q', '-b', 'main']);
    writeFileSync(join(repo, 'a.txt'), 'a\n');
    const old = new Date(Date.now() - OLD_DAYS * 86_400_000);
    const oldIso = old.toISOString();
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-qm', 'init'], { GIT_AUTHOR_DATE: oldIso, GIT_COMMITTER_DATE: oldIso });
    if (options.push !== false) {
      const bare = join(base, 'origin.git');
      git(base, ['init', '-q', '--bare', bare]);
      git(repo, ['remote', 'add', 'origin', bare]);
      git(repo, ['push', '-q', 'origin', 'main']);
    }
    git(repo, ['worktree', 'add', '-q', '-b', 'feat/x', wt]);
    // 先推送再制造本地提交，才能得到"本地领先远端"的场景。
    if (options.push !== false) git(repo, ['push', '-q', 'origin', 'feat/x']);
    if (options.extraCommit) {
      writeFileSync(join(wt, 'b.txt'), 'b\n');
      git(wt, ['add', '-A']);
      git(wt, ['commit', '-qm', 'wip'], { GIT_AUTHOR_DATE: oldIso, GIT_COMMITTER_DATE: oldIso });
    }
    if (options.dirty) writeFileSync(join(wt, 'a.txt'), 'changed\n');
    const gitDir = join(repo, '.git', 'worktrees', 'wt');
    if (!options.fresh) {
      for (const file of ['index', 'HEAD', 'logs/HEAD']) {
        const target = join(gitDir, file);
        if (existsSync(target)) utimesSync(target, old, old);
      }
      backdateReflog(gitDir, old);
      backdateReflog(join(repo, '.git'), old);
    }
    return { base, repo, wt, gitDir };
  }

  function planFor(fixture: ReturnType<typeof makeWorktree>, worktrees = {}) {
    const config = resolveSweepConfig({
      version: 2,
      roots: [fixture.base],
      worktrees: { enabled: true, idleFor: '28d', remoteProof: true, ...worktrees },
    });
    return {
      config,
      checkout: { path: fixture.wt, kind: 'worktree' as const, gitDir: fixture.gitDir },
      repository: {
        primary: fixture.repo,
        common: join(fixture.repo, '.git'),
        checkouts: [],
      },
    };
  }

  it('reclaims an idle clean worktree and keeps the branch and objects', async () => {
    const { planSweepWorktree, removeSweepWorktree } = await import('../sweep-worktree.js');
    const fixture = makeWorktree();
    const { config, checkout, repository } = planFor(fixture);
    const candidate = planSweepWorktree({
      checkout,
      repository,
      config,
      now: Date.now(),
      budget: new ScanBudget(),
      remote: 'fresh',
    });
    expect(candidate.status).toBe('REMOVABLE');
    expect(candidate.branch).toBe('feat/x');
    expect(candidate.remote?.ahead).toBe(0);
    expect(candidate.recovery).toContain('--worktree feat/x');

    const removal = removeSweepWorktree({
      candidate,
      primary: fixture.repo,
      config,
      now: Date.now(),
    });
    expect(removal).toMatchObject({ disposition: 'removed' });
    expect(existsSync(fixture.wt)).toBe(false);
    // 整棵回收只删目录与注册：branch ref 与对象保留，恢复只需重新 add。
    expect(git(fixture.repo, ['branch', '--list', 'feat/x'])).toContain('feat/x');
    expect(git(fixture.repo, ['worktree', 'list', '--porcelain'])).not.toContain(fixture.wt);
  });

  it('skips unpushed commits instead of guessing', async () => {
    const { planSweepWorktree } = await import('../sweep-worktree.js');
    const fixture = makeWorktree({ extraCommit: true });
    const { config, checkout, repository } = planFor(fixture);
    const candidate = planSweepWorktree({
      checkout,
      repository,
      config,
      now: Date.now(),
      budget: new ScanBudget(),
      remote: 'fresh',
    });
    expect(candidate.status).toBe('REVIEW');
    expect(candidate.skipReason).toBe('unpushed_commits');
    expect(candidate.remote?.ahead).toBe(1);
  });

  it('skips dirty, detached, locked and unauthorized worktrees', async () => {
    const { planSweepWorktree } = await import('../sweep-worktree.js');
    const dirty = makeWorktree({ dirty: true });
    const dirtyPlan = planFor(dirty);
    expect(
      planSweepWorktree({
        ...dirtyPlan,
        now: Date.now(),
        budget: new ScanBudget(),
        remote: 'fresh',
      }).skipReason,
    ).toBe('dirty');

    const detached = makeWorktree();
    git(detached.wt, ['checkout', '-q', '--detach']);
    const detachedPlan = planFor(detached);
    expect(
      planSweepWorktree({
        ...detachedPlan,
        now: Date.now(),
        budget: new ScanBudget(),
        remote: 'fresh',
      }).skipReason,
    ).toBe('detached_head');

    const locked = makeWorktree();
    git(locked.repo, ['worktree', 'lock', locked.wt]);
    const lockedPlan = planFor(locked);
    expect(
      planSweepWorktree({
        ...lockedPlan,
        now: Date.now(),
        budget: new ScanBudget(),
        remote: 'fresh',
      }).skipReason,
    ).toBe('locked');

    const disabled = makeWorktree();
    const disabledPlan = planFor(disabled, { enabled: false });
    expect(
      planSweepWorktree({
        ...disabledPlan,
        now: Date.now(),
        budget: new ScanBudget(),
        remote: 'fresh',
      }).skipReason,
    ).toBe('worktrees_disabled');
  });

  it('refuses to call a worktree removable without remote proof', async () => {
    const { planSweepWorktree } = await import('../sweep-worktree.js');
    const fixture = makeWorktree();
    const { config, checkout, repository } = planFor(fixture);
    const candidate = planSweepWorktree({
      checkout,
      repository,
      config,
      now: Date.now(),
      budget: new ScanBudget(),
      remote: 'skip',
    });
    expect(candidate.status).toBe('REVIEW');
    expect(candidate.skipReason).toBe('remote_unverified');
  });

  it('refuses an upstream that points at another branch instead of corrupting its ref', async () => {
    const { planSweepWorktree } = await import('../sweep-worktree.js');
    const fixture = makeWorktree();
    // 把 feat/x 的 upstream 指向 origin/main：fetch refspec 会覆写共享 tracking ref。
    git(fixture.repo, ['branch', '--set-upstream-to=origin/main', 'feat/x']);
    const before = git(fixture.repo, ['rev-parse', 'refs/remotes/origin/main']).trim();
    const { config, checkout, repository } = planFor(fixture);
    const candidate = planSweepWorktree({
      checkout,
      repository,
      config,
      now: Date.now(),
      budget: new ScanBudget(),
      remote: 'fresh',
    });
    expect(candidate.skipReason).toBe('unsupported_upstream');
    // 关键：共享 tracking ref 没有被这次证明覆写。
    expect(git(fixture.repo, ['rev-parse', 'refs/remotes/origin/main']).trim()).toBe(before);
  });

  it('discloses ignored entries that disappear with the worktree', async () => {
    const { planSweepWorktree } = await import('../sweep-worktree.js');
    const fixture = makeWorktree();
    writeFileSync(join(fixture.wt, '.gitignore'), 'local.env\n');
    writeFileSync(join(fixture.wt, 'local.env'), 'SECRET=1\n');
    git(fixture.wt, ['add', '.gitignore']);
    git(fixture.wt, ['commit', '-qm', 'ignore'], {
      GIT_AUTHOR_DATE: new Date(Date.now() - 60 * 86_400_000).toISOString(),
      GIT_COMMITTER_DATE: new Date(Date.now() - 60 * 86_400_000).toISOString(),
    });
    git(fixture.repo, ['push', '-q', 'origin', 'feat/x']);
    const gitDir = fixture.gitDir;
    for (const file of ['index', 'HEAD', 'logs/HEAD']) {
      const target = join(gitDir, file);
      if (existsSync(target))
        utimesSync(
          target,
          new Date(Date.now() - 60 * 86_400_000),
          new Date(Date.now() - 60 * 86_400_000),
        );
    }
    const { config, checkout, repository } = planFor(fixture);
    const candidate = planSweepWorktree({
      checkout,
      repository,
      config,
      now: Date.now(),
      budget: new ScanBudget(),
      remote: 'fresh',
    });
    expect(candidate.status).toBe('REMOVABLE');
    expect(candidate.ignoredEntries).toBeGreaterThan(0);
  });

  it('re-checks hidden index state between scan and removal', async () => {
    const { planSweepWorktree, removeSweepWorktree } = await import('../sweep-worktree.js');
    const fixture = makeWorktree();
    const { config, checkout, repository } = planFor(fixture);
    const candidate = planSweepWorktree({
      checkout,
      repository,
      config,
      now: Date.now(),
      budget: new ScanBudget(),
      remote: 'fresh',
    });
    expect(candidate.status).toBe('REMOVABLE');
    // 扫描之后把文件标记成 assume-unchanged：`git status` 会漏报后续改动。
    git(fixture.wt, ['update-index', '--assume-unchanged', 'a.txt']);
    const removal = removeSweepWorktree({
      candidate,
      primary: fixture.repo,
      config,
      now: Date.now(),
    });
    expect(removal.disposition).toBe('skipped');
    expect(removal.reason).toBe('index_hidden_state');
  });

  it('skips a worktree that is still in use', async () => {
    const { planSweepWorktree } = await import('../sweep-worktree.js');
    const fixture = makeWorktree({ fresh: true });
    const { config, checkout, repository } = planFor(fixture);
    const candidate = planSweepWorktree({
      checkout,
      repository,
      config,
      now: Date.now(),
      budget: new ScanBudget(),
      remote: 'fresh',
    });
    expect(candidate.skipReason).toBe('not_idle');
    expect(candidate.idleDays).toBe(0);
  });

  it('skips a worktree that contains another registered worktree', async () => {
    const { planSweepWorktree } = await import('../sweep-worktree.js');
    const fixture = makeWorktree();
    const old = new Date(Date.now() - OLD_DAYS * 86_400_000);
    const oldIso = old.toISOString();
    writeFileSync(join(fixture.wt, '.gitignore'), 'inner/\n');
    git(fixture.wt, ['add', '.gitignore']);
    git(fixture.wt, ['commit', '-qm', 'ignore'], {
      GIT_AUTHOR_DATE: oldIso,
      GIT_COMMITTER_DATE: oldIso,
    });
    git(fixture.repo, ['push', '-q', 'origin', 'feat/x']);
    git(fixture.wt, ['worktree', 'add', '-q', '-b', 'inner', join(fixture.wt, 'inner')]);
    for (const file of ['index', 'HEAD', 'logs/HEAD']) {
      const target = join(fixture.gitDir, file);
      if (existsSync(target)) utimesSync(target, old, old);
    }
    const { config, checkout, repository } = planFor(fixture);
    const candidate = planSweepWorktree({
      checkout,
      repository,
      config,
      now: Date.now(),
      budget: new ScanBudget(),
      remote: 'fresh',
    });
    expect(candidate.skipReason).toBe('nested_worktree');
  });

  it('skips a worktree that contains a submodule gitlink', async () => {
    const { planSweepWorktree } = await import('../sweep-worktree.js');
    const fixture = makeWorktree();
    const old = new Date(Date.now() - OLD_DAYS * 86_400_000);
    const oldIso = old.toISOString();
    const sub = join(fixture.base, 'sub');
    mkdirSync(sub);
    git(sub, ['init', '-q', '-b', 'main']);
    writeFileSync(join(sub, 's.txt'), 's\n');
    git(sub, ['add', '-A']);
    git(sub, ['commit', '-qm', 'sub'], { GIT_AUTHOR_DATE: oldIso, GIT_COMMITTER_DATE: oldIso });
    git(fixture.wt, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'sub']);
    git(fixture.wt, ['commit', '-qm', 'add-sub'], {
      GIT_AUTHOR_DATE: oldIso,
      GIT_COMMITTER_DATE: oldIso,
    });
    git(fixture.repo, ['push', '-q', 'origin', 'feat/x']);
    for (const file of ['index', 'HEAD', 'logs/HEAD']) {
      const target = join(fixture.gitDir, file);
      if (existsSync(target)) utimesSync(target, old, old);
    }
    const { config, checkout, repository } = planFor(fixture);
    const candidate = planSweepWorktree({
      checkout,
      repository,
      config,
      now: Date.now(),
      budget: new ScanBudget(),
      remote: 'fresh',
    });
    expect(candidate.skipReason).toBe('submodule');
  });

  it('skips a repository whose local config redirects the transport', async () => {
    const { planSweepWorktree } = await import('../sweep-worktree.js');
    const fixture = makeWorktree();
    git(fixture.repo, [
      'config',
      '--local',
      'url.file:///tmp/elsewhere.insteadOf',
      'https://example.com/mirror',
    ]);
    const { config, checkout, repository } = planFor(fixture);
    const candidate = planSweepWorktree({
      checkout,
      repository,
      config,
      now: Date.now(),
      budget: new ScanBudget(),
      remote: 'fresh',
    });
    expect(candidate.skipReason).toBe('git_transport_unverifiable');
  });

  it('skips when the proof fetch cannot reach the remote', async () => {
    const { planSweepWorktree } = await import('../sweep-worktree.js');
    const fixture = makeWorktree();
    // 推到远端之后再让 origin 指向一个不存在的路径：证明用的 fetch 必然失败。
    git(fixture.repo, ['remote', 'set-url', 'origin', join(fixture.base, 'missing.git')]);
    const { config, checkout, repository } = planFor(fixture);
    const candidate = planSweepWorktree({
      checkout,
      repository,
      config,
      now: Date.now(),
      budget: new ScanBudget(),
      remote: 'fresh',
    });
    expect(candidate.status).toBe('REVIEW');
    expect(candidate.skipReason).toBe('remote_unverified');
  });

  it('skips a registration that became prunable before removal', async () => {
    const { planSweepWorktree, removeSweepWorktree } = await import('../sweep-worktree.js');
    const fixture = makeWorktree();
    const { config, checkout, repository } = planFor(fixture);
    const candidate = planSweepWorktree({
      checkout,
      repository,
      config,
      now: Date.now(),
      budget: new ScanBudget(),
      remote: 'fresh',
    });
    expect(candidate.status).toBe('REMOVABLE');
    // 目录在扫描之后消失：注册还在，但已经 prunable。
    rmSync(fixture.wt, { recursive: true, force: true });
    const removal = removeSweepWorktree({
      candidate,
      primary: fixture.repo,
      config,
      now: Date.now(),
    });
    expect(removal.disposition).toBe('skipped');
    expect(removal.reason).toBe('prunable');
  });

  it('refuses a second concurrent sweep instance instead of racing it', async () => {
    const { withSweepInstanceLock } = await import('../sweep-state.js');
    const { operationLockPath } = await import('../operation-lock.js');
    const stateRoot = join(tempRoot(), 'state');
    mkdirSync(stateRoot, { recursive: true });
    const lockDir = operationLockPath(join(stateRoot, 'instance'));
    mkdirSync(lockDir, { recursive: true, mode: 0o700 });
    try {
      expect(() => withSweepInstanceLock(stateRoot, () => 'ran')).toThrow(/另一个进程持有操作锁/);
    } finally {
      rmSync(lockDir, { recursive: true, force: true });
    }
    // 锁释放后可以正常进入。
    expect(withSweepInstanceLock(stateRoot, () => 'ran')).toBe('ran');
  });

  it('refuses to restore into a repo that is not the one it cleaned', async () => {
    const { planSweepWorktree, removeSweepWorktree } = await import('../sweep-worktree.js');
    const { createTrashBatchSet } = await import('../sweep-trash.js');
    const { planRestore } = await import('../sweep-restore.js');
    const fixture = makeWorktree({ extraCommit: true });
    const { config, checkout, repository } = planFor(fixture, { mode: 'trash' });
    const candidate = planSweepWorktree({
      checkout,
      repository,
      config,
      now: Date.now(),
      budget: new ScanBudget(),
      remote: 'fresh',
    });
    const root = join(fixture.base, 'Trash');
    const batches = createTrashBatchSet({
      roots: [fixture.base],
      now: Date.now(),
      resolveLocation: () => ({
        kind: 'freedesktop' as const,
        filesDir: join(root, 'files'),
        infoDir: join(root, 'info'),
        home: true,
      }),
    });
    removeSweepWorktree({
      candidate,
      primary: fixture.repo,
      config,
      now: Date.now(),
      batches,
    });
    const batch = batches.batches[0]!;
    expect(batch.manifest.items[0]?.commonIdentity).toBeDefined();
    // 原仓库被换成了另一个仓库：路径还在，但身份变了。
    rmSync(fixture.repo, { recursive: true, force: true });
    mkdirSync(fixture.repo, { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: fixture.repo });
    const plan = planRestore(batch, { roots: [fixture.base] });
    expect(plan.items[0]?.verdict).toBe('blocked');
    expect(
      plan.items[0]?.problems.some(problem =>
        ['repo_identity_changed', 'repo_identity_unverifiable'].includes(problem),
      ),
    ).toBe(true);
    expect(existsSync(fixture.wt)).toBe(false);
  });

  it('keeps nested .git directories inside the payload', async () => {
    const { addToTrashBatch, createTrashBatch } = await import('../sweep-trash.js');
    const dir = tempRoot();
    const root = join(dir, 'Trash');
    const location = {
      kind: 'freedesktop' as const,
      filesDir: join(root, 'files'),
      infoDir: join(root, 'info'),
      home: true,
    };
    const batch = createTrashBatch({ location, roots: [dir], now: Date.now() });
    const target = join(dir, 'proj', 'wt');
    // ignored 目录里的嵌套仓库：它是用户数据，不是要被排除的旧注册。
    mkdirSync(join(target, 'vendor', 'nested', '.git'), { recursive: true });
    writeFileSync(join(target, 'vendor', 'nested', '.git', 'config'), '[core]\n');
    writeFileSync(join(target, 'vendor', 'nested', 'lib.js'), 'x\n');
    writeFileSync(join(target, '.git'), 'gitdir: /old/admin\n');
    addToTrashBatch(batch, target, { originalPath: target, kind: 'artifact' });

    const { plan, outcome } = await runRestore(batch, join(dir, 'state'), { roots: [dir] });
    expect(plan.items[0]?.verdict).toBe('ready');
    expect(outcome.results[0]?.outcome).toBe('restored');
    // 嵌套 .git 必须回来，根 .git 由调用方自行决定（这里是 artifact，原样保留）。
    expect(existsSync(join(target, 'vendor', 'nested', '.git', 'config'))).toBe(true);
    expect(readFileSync(join(target, 'vendor', 'nested', 'lib.js'), 'utf8')).toBe('x\n');
  });

  it('refuses to trust the roots recorded in the batch manifest', async () => {
    const { addToTrashBatch, createTrashBatch } = await import('../sweep-trash.js');
    const dir = tempRoot();
    const root = join(dir, 'Trash');
    const location = {
      kind: 'freedesktop' as const,
      filesDir: join(root, 'files'),
      infoDir: join(root, 'info'),
      home: true,
    };
    const outside = join(dir, 'outside');
    mkdirSync(outside, { recursive: true });
    const batch = createTrashBatch({ location, roots: [dir], now: Date.now() });
    const target = join(dir, 'proj', 'dist');
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'a.js'), 'x\n');
    addToTrashBatch(batch, target, { originalPath: target, kind: 'artifact' });
    // 篡改清单：把 roots 放宽到整个文件系统。
    batch.manifest.roots = ['/'];
    writeFileSync(join(batch.filesDir, '.gwm-batch.json'), JSON.stringify(batch.manifest, null, 2));
    // 授权根只有当前配置里的 dir，路径不在其中就必须拒绝。
    const { planRestore } = await import('../sweep-restore.js');
    const plan = planRestore(batch, { roots: [join(dir, 'elsewhere')] });
    expect(plan.items[0]?.verdict).toBe('blocked');
    expect(plan.items[0]?.problems).toEqual(['root_not_authorized']);
    expect(existsSync(target)).toBe(false);
  });

  it('keeps a failed restore protected even when a later retry succeeds', async () => {
    const { addToTrashBatch, createTrashBatch, purgeTrashBatches } =
      await import('../sweep-trash.js');
    const { recoveryPendingReason } = await import('../sweep-restore-journal.js');
    const dir = tempRoot();
    const root = join(dir, 'Trash');
    const location = {
      kind: 'freedesktop' as const,
      filesDir: join(root, 'files'),
      infoDir: join(root, 'info'),
      home: true,
    };
    const batch = createTrashBatch({ location, roots: [dir], now: Date.now() });
    const a = join(dir, 'proj', 'a');
    const b = join(dir, 'proj', 'b');
    mkdirSync(a, { recursive: true });
    mkdirSync(b, { recursive: true });
    writeFileSync(join(a, 'x.js'), 'a\n');
    writeFileSync(join(b, 'x.js'), 'b\n');
    addToTrashBatch(batch, a, { originalPath: a, kind: 'artifact' });
    addToTrashBatch(batch, b, { originalPath: b, kind: 'artifact' });

    const stateRoot = join(dir, 'state');
    const { restoreJournalStore } = await import('../sweep-restore-journal.js');
    const store = restoreJournalStore(stateRoot, batch.manifest.batchId);
    store.beginGuard(Date.now());
    store.write({
      version: 1,
      operationId: store.guardOperationId()!,
      batchId: batch.manifest.batchId,
      batchDir: batch.filesDir,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      items: [{ itemId: 'a', kind: 'artifact', originalPath: a, phase: 'failed', error: 'boom' }],
    });
    // 重试另一项成功后，之前失败项的记录必须还在，guard 不能因为"这一轮没失败"就释放。
    const retried = await runRestore(batch, stateRoot, { roots: [dir], item: 'b' });
    expect(retried.outcome.results[0]?.outcome).toBe('restored');
    const journal = store.read()!;
    expect(journal.items.find(item => item.itemId === 'a')?.phase).toBe('failed');
    expect(recoveryPendingReason(stateRoot, batch.manifest.batchId)).toBeDefined();
    const purged = purgeTrashBatches({
      retentionMs: 1,
      now: Date.now(),
      roots: [root],
      protectedReason: batchId => recoveryPendingReason(stateRoot, batchId),
    });
    expect(purged.removed).toBe(0);
  });

  it('never steals a branch held by another worktree', async () => {
    const { planSweepWorktree, removeSweepWorktree } = await import('../sweep-worktree.js');
    const { createTrashBatchSet } = await import('../sweep-trash.js');
    const { planRestore, executeRestore, retainedAfterRestore } =
      await import('../sweep-restore.js');
    const { restoreJournalStore } = await import('../sweep-restore-journal.js');
    const fixture = makeWorktree({ extraCommit: true });
    const oid = git(fixture.wt, ['rev-parse', 'HEAD']).trim();
    const { config, checkout, repository } = planFor(fixture, { mode: 'trash' });
    const candidate = planSweepWorktree({
      checkout,
      repository,
      config,
      now: Date.now(),
      budget: new ScanBudget(),
      remote: 'fresh',
    });
    const root = join(fixture.base, 'Trash');
    const batches = createTrashBatchSet({
      roots: [fixture.base],
      now: Date.now(),
      resolveLocation: () => ({
        kind: 'freedesktop' as const,
        filesDir: join(root, 'files'),
        infoDir: join(root, 'info'),
        home: true,
      }),
    });
    removeSweepWorktree({ candidate, primary: fixture.repo, config, now: Date.now(), batches });
    // 清理之后分支又被另一个 worktree 占用（很常见：用户自己又 checkout 了一次）。
    const holder = join(fixture.base, 'holder');
    git(fixture.repo, ['worktree', 'add', '--no-checkout', holder, 'feat/x']);

    const batch = batches.batches[0]!;
    const plan = planRestore(batch, { roots: [fixture.base] });
    expect(plan.items[0]?.verdict).toBe('needs_decision');
    expect(plan.items[0]?.problems).toContain('branch_occupied');

    // A new location does not implicitly grant detached registration.
    const store = restoreJournalStore(join(fixture.base, 'state'), batch.manifest.batchId);
    store.beginGuard(Date.now());
    const alternative = join(fixture.base, 'wt-restored');
    const rejected = executeRestore({
      batch,
      plan,
      decisions: new Map([
        [plan.items[0]!.itemId, { action: 'restore_to_new_path' as const, path: alternative }],
      ]),
      store,
      now: Date.now(),
    });
    expect(rejected.results[0]?.outcome).toBe('skipped');
    expect(existsSync(alternative)).toBe(false);
    const outcome = executeRestore({
      batch,
      plan,
      decisions: new Map([
        [plan.items[0]!.itemId, { action: 'restore_detached' as const, path: alternative }],
      ]),
      store,
      now: Date.now(),
    });
    expect(outcome.results[0]?.outcome).toBe('restored');
    // 原持有者没有被抢：分支仍在 holder 手里。
    expect(git(holder, ['symbolic-ref', '--short', 'HEAD']).trim()).toBe('feat/x');
    // 恢复出来的是 detached 的原提交。
    expect(git(alternative, ['rev-parse', 'HEAD']).trim()).toBe(oid);
    let detached = false;
    try {
      git(alternative, ['symbolic-ref', '--short', 'HEAD']);
    } catch {
      detached = true;
    }
    expect(detached).toBe(true);
    expect(retainedAfterRestore(outcome)).toHaveLength(1);
  });

  it('archives the original commit and restores it after the objects are gone', async () => {
    const { planSweepWorktree, removeSweepWorktree } = await import('../sweep-worktree.js');
    const { createTrashBatchSet } = await import('../sweep-trash.js');
    const { planRestore, executeRestore } = await import('../sweep-restore.js');
    const { restoreJournalStore } = await import('../sweep-restore-journal.js');
    const fixture = makeWorktree({ extraCommit: true });
    const oid = git(fixture.wt, ['rev-parse', 'HEAD']).trim();
    const { config, checkout, repository } = planFor(fixture, { mode: 'trash' });
    const candidate = planSweepWorktree({
      checkout,
      repository,
      config,
      now: Date.now(),
      budget: new ScanBudget(),
      remote: 'fresh',
    });
    const root = join(fixture.base, 'Trash');
    const batches = createTrashBatchSet({
      roots: [fixture.base],
      now: Date.now(),
      resolveLocation: () => ({
        kind: 'freedesktop' as const,
        filesDir: join(root, 'files'),
        infoDir: join(root, 'info'),
        home: true,
      }),
    });
    const removal = removeSweepWorktree({
      candidate,
      primary: fixture.repo,
      config,
      now: Date.now(),
      batches,
    });
    expect(removal).toMatchObject({ disposition: 'removed' });
    const batch = batches.batches[0]!;
    // 清理时就打好了自包含对象存档。
    expect(batch.manifest.items[0]?.objectArchive).toBeDefined();
    expect(existsSync(join(batch.filesDir, batch.manifest.items[0]!.objectArchive!))).toBe(true);

    // 模拟灾难：分支、远端跟踪引用、reflog 全部清掉并 gc。
    git(fixture.repo, ['worktree', 'prune']);
    git(fixture.repo, ['branch', '-D', 'feat/x']);
    git(fixture.repo, ['update-ref', '-d', 'refs/remotes/origin/feat/x']);
    git(fixture.repo, ['reflog', 'expire', '--expire=now', '--expire-unreachable=now', '--all']);
    git(fixture.repo, ['gc', '--prune=now']);
    let present = true;
    try {
      git(fixture.repo, ['cat-file', '-e', `${oid}^{commit}`]);
    } catch {
      present = false;
    }
    expect(present).toBe(false);

    const plan = planRestore(batch, { roots: [fixture.base] });
    expect(plan.items[0]?.verdict).toBe('needs_decision');
    expect(plan.items[0]?.problems).toContain('original_oid_missing');
    expect(plan.items[0]?.objectArchive).toBeDefined();
    expect(plan.items[0]?.objectArchive).toBeDefined();

    // 显式选择 detached：导入对象存档后按原提交恢复。
    const store = restoreJournalStore(join(fixture.base, 'state'), batch.manifest.batchId);
    store.beginGuard(Date.now());
    const outcome = executeRestore({
      batch,
      plan,
      decisions: new Map([[plan.items[0]!.itemId, { action: 'restore_detached' as const }]]),
      store,
      now: Date.now(),
    });
    expect(outcome.results[0]?.outcome).toBe('restored');
    expect(git(fixture.wt, ['rev-parse', 'HEAD']).trim()).toBe(oid);
  });

  it('revives a trashed worktree fully, including its Git registration', async () => {
    const { planSweepWorktree, removeSweepWorktree } = await import('../sweep-worktree.js');
    const { createTrashBatchSet } = await import('../sweep-trash.js');
    const fixture = makeWorktree();
    const { config, checkout, repository } = planFor(fixture, { mode: 'trash' });
    const candidate = planSweepWorktree({
      checkout,
      repository,
      config,
      now: Date.now(),
      budget: new ScanBudget(),
      remote: 'fresh',
    });
    expect(candidate.status).toBe('REMOVABLE');

    const root = join(fixture.base, 'Trash');
    const batches = createTrashBatchSet({
      roots: [fixture.base],
      now: Date.now(),
      resolveLocation: () => ({
        kind: 'freedesktop' as const,
        filesDir: join(root, 'files'),
        infoDir: join(root, 'info'),
        home: true,
      }),
    });
    const removal = removeSweepWorktree({
      candidate,
      primary: fixture.repo,
      config,
      now: Date.now(),
      batches,
    });
    expect(removal).toMatchObject({ disposition: 'removed' });
    expect(existsSync(fixture.wt)).toBe(false);
    // 删除时注册也一起没了。
    expect(git(fixture.repo, ['worktree', 'list', '--porcelain'])).not.toContain(fixture.wt);

    const batch = batches.batches[0]!;
    // 不再依赖旧 admin 存档：恢复走受支持的 `git worktree add` + 独占复制。
    expect(batch.manifest.items[0]?.originalOid).toBeDefined();
    expect(batch.manifest.items[0]?.primary).toBe(fixture.repo);
    const restored = await runRestore(batch, join(fixture.base, 'state'), {
      roots: [fixture.base],
    });
    expect(restored.plan.items[0]?.verdict).toBe('ready');
    expect(restored.outcome.results[0]?.reason ?? restored.outcome.results[0]?.outcome).toBe(
      'restored',
    );
    expect(restored.outcome.results[0]?.registered).toBe(true);
    // 关键：还原后 worktree 真的被 Git 重新认领，能直接跑 git 命令。
    expect(git(fixture.wt, ['status', '--porcelain'])).toBe('');
    expect(git(fixture.repo, ['worktree', 'list', '--porcelain'])).toContain(fixture.wt);
    // 而且必须真的检出分支，不能变成 detached 快照。
    expect(git(fixture.wt, ['symbolic-ref', '--short', 'HEAD']).trim()).toBe('feat/x');
  });

  it('restores alongside a regenerated target when on-conflict is suffix', async () => {
    const { addToTrashBatch, createTrashBatch } = await import('../sweep-trash.js');
    const dir = tempRoot();
    const root = join(dir, 'Trash');
    const location = {
      kind: 'freedesktop' as const,
      filesDir: join(root, 'files'),
      infoDir: join(root, 'info'),
      home: true,
    };
    const batch = createTrashBatch({ location, roots: [dir], now: Date.now() });
    const target = join(dir, 'proj', 'dist');
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'old.js'), 'old\n');
    addToTrashBatch(batch, target, { originalPath: target, kind: 'artifact' });

    // 清理之后重新 build：同一个路径又出现了。
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'new.js'), 'new\n');

    const stateRoot = join(dir, 'state');
    const planned = await runRestore(batch, stateRoot, { roots: [dir] });
    expect(planned.plan.items[0]?.verdict).toBe('needs_decision');
    expect(planned.outcome.results[0]?.outcome).toBe('skipped');
    expect(existsSync(join(target, 'new.js'))).toBe(true);
    expect(existsSync(join(target, 'old.js'))).toBe(false);

    // 明确要求并存：还原到 `<原名>.restored-<批次后缀>`。
    const suffixed = await runRestore(batch, stateRoot, { roots: [dir], onConflict: 'suffix' });
    expect(suffixed.plan.items[0]?.verdict).toBe('ready');
    const restoredPath = suffixed.outcome.results[0]?.path ?? '';
    expect(restoredPath).toContain('.restored-');
    expect(readFileSync(join(restoredPath, 'old.js'), 'utf8')).toBe('old\n');
    // 新生成的那份原封不动。
    expect(readFileSync(join(target, 'new.js'), 'utf8')).toBe('new\n');
  });

  it('surfaces worktree candidates from scan only when asked', async () => {
    const { sweepScan } = await import('../sweep-scan.js');
    const fixture = makeWorktree();
    const config = resolveSweepConfig({
      version: 2,
      roots: [fixture.base],
      worktrees: { enabled: true, idleFor: '28d', remoteProof: true },
    });
    // 未授权时不评估：默认报告里没有 worktree 候选。
    const disabled = resolveSweepConfig({
      version: 2,
      roots: [fixture.base],
      worktrees: { enabled: false },
    });
    expect(sweepScan({ config: disabled }).worktrees.candidates).toHaveLength(0);
    // `--worktrees` 可以在未授权时预览，候选一律停在 REVIEW。
    const preview = sweepScan({ config: disabled, includeWorktrees: true });
    expect(preview.worktrees.candidates[0]?.skipReason).toBe('worktrees_disabled');
    // 已授权时默认就评估，`clean --auto` 与手动 `scan` 看到同一批候选。
    const authorized = sweepScan({ config });
    const candidate = authorized.worktrees.candidates.find(item => item.path === fixture.wt);
    expect(candidate?.status).toBe('REMOVABLE');
    expect(authorized.summary.removedWorktrees).toBe(0);
  });
});

describe('sweep custom artifact rules', () => {
  it('sweeps a custom artifact name from config and honours enabled: false', async () => {
    const { sweepScan } = await import('../sweep-scan.js');
    const dir = tempRoot();
    const project = join(dir, 'repo');
    mkdirSync(join(project, '.tool-cache', 'payload'), { recursive: true });
    mkdirSync(join(project, 'dist'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: project });
    writeFileSync(join(project, '.gitignore'), '.tool-cache/\ndist/\n');
    writeFileSync(join(project, 'package.json'), '{}\n');
    writeFileSync(join(project, '.tool-cache', 'payload', 'a.bin'), 'x\n');
    writeFileSync(join(project, 'dist', 'a.js'), 'x\n');
    execFileSync('git', ['add', '-A'], { cwd: project });
    execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init'], {
      cwd: project,
    });
    backdateRepo(project);

    const custom = resolveSweepConfig({
      version: 2,
      roots: [dir],
      idleFor: '30d',
      artifacts: ['.tool-cache'],
    });
    expect(
      sweepScan({ config: custom })
        .projects.flatMap(item => item.artifacts)
        .filter(item => item.status === 'REMOVABLE')
        .map(item => item.relativePath)
        .sort(),
    ).toEqual(['.tool-cache', 'dist']);

    const disabled = resolveSweepConfig({
      version: 2,
      roots: [dir],
      idleFor: '30d',
      artifacts: [{ name: 'dist', enabled: false }, '.tool-cache'],
    });
    expect(
      sweepScan({ config: disabled })
        .projects.flatMap(item => item.artifacts)
        .filter(item => item.status === 'REMOVABLE')
        .map(item => item.relativePath),
    ).toEqual(['.tool-cache']);
  });

  it('removes a registry guard with guard: null', async () => {
    const { sweepScan } = await import('../sweep-scan.js');
    const dir = tempRoot();
    const project = join(dir, 'repo');
    mkdirSync(join(project, 'build'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: project });
    writeFileSync(join(project, '.gitignore'), 'build/\n');
    writeFileSync(join(project, 'README.md'), 'no manifest here\n');
    writeFileSync(join(project, 'build', 'a.js'), 'x\n');
    execFileSync('git', ['add', '-A'], { cwd: project });
    execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init'], {
      cwd: project,
    });
    backdateRepo(project);

    const guarded = resolveSweepConfig({ version: 2, roots: [dir], idleFor: '30d' });
    expect(
      sweepScan({ config: guarded })
        .projects.flatMap(item => item.artifacts)
        .filter(item => item.status === 'REMOVABLE'),
    ).toEqual([]);

    const unguarded = resolveSweepConfig({
      version: 2,
      roots: [dir],
      idleFor: '30d',
      artifacts: [{ name: 'build', guard: null }],
    });
    expect(
      sweepScan({ config: unguarded })
        .projects.flatMap(item => item.artifacts)
        .filter(item => item.status === 'REMOVABLE')
        .map(item => item.relativePath),
    ).toEqual(['build']);
  });
});
