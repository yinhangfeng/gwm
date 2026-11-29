import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { gitRedirectEnvKeys, inspectGitLayout } from '../git-layout.js';

const roots: string[] = [];

function makeRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** 只读测试用 git 调用；屏蔽 global/system 配置，保证与纯文件系统结论可比。 */
function runGit(cwd: string, args: string[]): { status: number; stdout: string } {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
  });
  return { status: result.status ?? 1, stdout: (result.stdout ?? '').trim() };
}

/** 真实仓库的 git 侧事实：primary 判定与 origin。 */
function gitFacts(dir: string): { primary: boolean; origin: string | undefined } {
  const inside = runGit(dir, ['rev-parse', '--is-inside-work-tree']);
  const dirs = runGit(dir, ['rev-parse', '--git-dir', '--git-common-dir']);
  const [gitDir, commonDir] = dirs.stdout.split('\n');
  const primary =
    inside.status === 0 &&
    inside.stdout === 'true' &&
    Boolean(gitDir) &&
    Boolean(commonDir) &&
    gitDir === commonDir;
  const origin = runGit(dir, ['config', '--get', 'remote.origin.url']);
  return { primary, origin: origin.status === 0 ? origin.stdout : undefined };
}

function initRepo(dir: string, origin?: string): void {
  mkdirSync(dir, { recursive: true });
  runGit(dir, ['init', '-b', 'main']);
  runGit(dir, [
    '-c',
    'user.email=a@b.c',
    '-c',
    'user.name=t',
    'commit',
    '--allow-empty',
    '-m',
    'init',
  ]);
  if (origin) runGit(dir, ['remote', 'add', 'origin', origin]);
}

/** 手工构造 gitfile：`<dir>/.git` 指向一个 admin 目录。 */
function writeGitFile(dir: string, target: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '.git'), `gitdir: ${target}\n`);
}

function writeAdminDir(admin: string, options: { commondir?: string; config?: string } = {}): void {
  mkdirSync(join(admin, 'objects'), { recursive: true });
  mkdirSync(join(admin, 'refs'), { recursive: true });
  writeFileSync(join(admin, 'HEAD'), 'ref: refs/heads/main\n');
  if (options.commondir !== undefined)
    writeFileSync(join(admin, 'commondir'), `${options.commondir}\n`);
  if (options.config !== undefined) writeFileSync(join(admin, 'config'), options.config);
}

describe('inspectGitLayout：真实仓库对拍', () => {
  it('primary 与 linked worktree 的 primary 判定和 origin 都与 git 一致', () => {
    const root = makeRoot('gwm-layout-diff-');
    const primary = join(root, 'work', 'owner', 'repo');
    initRepo(primary, 'git@git.example.com:owner/repo.git');
    const worktree = join(root, 'work', 'owner', 'repo@task');
    const added = runGit(primary, ['worktree', 'add', '-b', 'task', worktree]);
    expect(added.status).toBe(0);

    for (const dir of [primary, worktree]) {
      const facts = gitFacts(dir);
      const inspected = inspectGitLayout(dir);
      expect(inspected.kind).toBe('checkout');
      if (inspected.kind !== 'checkout') return;
      expect(inspected.layout.primary).toBe(facts.primary);
      expect(inspected.layout.origin).toEqual(
        facts.origin === undefined ? { kind: 'absent' } : { kind: 'url', url: facts.origin },
      );
    }
    // worktree 的 origin 来自共享 gitdir。
    const worktreeLayout = inspectGitLayout(worktree);
    expect(worktreeLayout.kind === 'checkout' && worktreeLayout.layout.origin).toEqual({
      kind: 'url',
      url: 'git@git.example.com:owner/repo.git',
    });
  });

  it('bare 仓库经 gitfile 暴露时不是 primary，且保留 bare 标记', () => {
    const root = makeRoot('gwm-layout-bare-');
    const bare = join(root, 'store', 'repo.git');
    mkdirSync(bare, { recursive: true });
    runGit(bare, ['init', '--bare', '-b', 'main']);
    const worktree = join(root, 'work', 'repo');
    writeGitFile(worktree, '../../store/repo.git');

    const inspected = inspectGitLayout(worktree);
    expect(inspected.kind).toBe('checkout');
    if (inspected.kind !== 'checkout') return;
    expect(inspected.layout.bare).toBe(true);
    expect(inspected.layout.primary).toBe(false);
    expect(inspected.layout.gitDir).toBe(bare);
  });

  it('gitfile 的相对路径相对 .git 所在目录解析', () => {
    const root = makeRoot('gwm-layout-relative-');
    const admin = join(root, 'shared', 'admin');
    writeAdminDir(admin, { commondir: '.', config: '[remote "origin"]\n\turl = git@h:o/r.git\n' });
    const checkout = join(root, 'deep', 'checkout');
    writeGitFile(checkout, '../../shared/admin');

    const inspected = inspectGitLayout(checkout);
    expect(inspected.kind).toBe('checkout');
    if (inspected.kind !== 'checkout') return;
    expect(inspected.layout.gitDir).toBe(admin);
    expect(inspected.layout.commonDir).toBe(admin);
    expect(inspected.layout.origin).toEqual({ kind: 'url', url: 'git@h:o/r.git' });
  });
});

describe('inspectGitLayout：必须回退到 git 的形态', () => {
  it('空 .git 目录不是仓库', () => {
    const root = makeRoot('gwm-layout-empty-');
    const dir = join(root, 'not-managed');
    mkdirSync(join(dir, '.git'), { recursive: true });
    expect(inspectGitLayout(dir)).toEqual({ kind: 'absent' });
  });

  it('没有 .git 条目时是 absent', () => {
    const root = makeRoot('gwm-layout-none-');
    const dir = join(root, 'plain');
    mkdirSync(dir, { recursive: true });
    expect(inspectGitLayout(dir)).toEqual({ kind: 'absent' });
  });

  it('gitfile 目标不存在时返回 unknown', () => {
    const root = makeRoot('gwm-layout-missing-');
    const checkout = join(root, 'checkout');
    writeGitFile(checkout, '../nope/admin');
    const inspected = inspectGitLayout(checkout);
    expect(inspected.kind).toBe('unknown');
  });

  it('gitfile 内容不合法时返回 unknown', () => {
    const root = makeRoot('gwm-layout-malformed-');
    const checkout = join(root, 'checkout');
    mkdirSync(checkout, { recursive: true });
    writeFileSync(join(checkout, '.git'), 'not a gitdir line\n');
    expect(inspectGitLayout(checkout).kind).toBe('unknown');
  });

  it('config 带 include 时返回 unknown（被包含文件可能改写 origin 或 core.bare）', () => {
    const root = makeRoot('gwm-layout-include-');
    const admin = join(root, 'admin');
    writeAdminDir(admin, {
      config: '[include]\n\tpath = extra.config\n[remote "origin"]\n\turl = git@h:o/r.git\n',
    });
    const checkout = join(root, 'checkout');
    writeGitFile(checkout, '../admin');
    const inspected = inspectGitLayout(checkout);
    expect(inspected).toEqual({ kind: 'unknown', reason: 'config_include' });
  });

  it('core.worktree 让 toplevel 不再是目录本身，返回 unknown', () => {
    const root = makeRoot('gwm-layout-core-worktree-');
    const admin = join(root, 'admin');
    writeAdminDir(admin, { config: '[core]\n\tworktree = ../elsewhere\n' });
    const checkout = join(root, 'checkout');
    writeGitFile(checkout, '../admin');
    expect(inspectGitLayout(checkout)).toEqual({ kind: 'unknown', reason: 'core_worktree' });
  });

  it('extensions.worktreeConfig 可能改写 origin，返回 unknown', () => {
    const root = makeRoot('gwm-layout-wt-config-');
    const admin = join(root, 'admin');
    writeAdminDir(admin, {
      config: '[extensions]\n\tworktreeConfig = true\n[remote "origin"]\n\turl = git@h:o/r.git\n',
    });
    const checkout = join(root, 'checkout');
    writeGitFile(checkout, '../admin');
    expect(inspectGitLayout(checkout)).toEqual({
      kind: 'unknown',
      reason: 'extensions_worktree_config',
    });
  });

  it('commondir 指向不存在的目录时返回 unknown', () => {
    const root = makeRoot('gwm-layout-commondir-');
    const admin = join(root, 'admin');
    writeAdminDir(admin, { commondir: '../gone' });
    const checkout = join(root, 'checkout');
    writeGitFile(checkout, '../admin');
    expect(inspectGitLayout(checkout).kind).toBe('unknown');
  });
});

describe('config 值解析', () => {
  it('多条 url 取最后一个，并去掉引号与转义', () => {
    const root = makeRoot('gwm-layout-values-');
    const admin = join(root, 'admin');
    writeAdminDir(admin, {
      config: [
        '[remote "origin"]',
        '\turl = git@first:o/r.git',
        '\turl = "git@second:o/r.git"',
        '[core]',
        '\tbare = false',
        '',
      ].join('\n'),
    });
    const checkout = join(root, 'checkout');
    writeGitFile(checkout, '../admin');
    const inspected = inspectGitLayout(checkout);
    expect(inspected.kind).toBe('checkout');
    if (inspected.kind !== 'checkout') return;
    expect(inspected.layout.origin).toEqual({ kind: 'url', url: 'git@second:o/r.git' });
    expect(inspected.layout.bare).toBe(false);
  });

  it('非 origin 远端与行内注释不影响结果', () => {
    const root = makeRoot('gwm-layout-comments-');
    const admin = join(root, 'admin');
    writeAdminDir(admin, {
      config: [
        '# 注释',
        '[remote "upstream"]',
        '\turl = git@upstream:o/r.git',
        '[remote "origin"]',
        '\turl = git@origin:o/r.git ; 行内注释',
        '',
      ].join('\n'),
    });
    const checkout = join(root, 'checkout');
    writeGitFile(checkout, '../admin');
    const inspected = inspectGitLayout(checkout);
    expect(inspected.kind).toBe('checkout');
    if (inspected.kind !== 'checkout') return;
    expect(inspected.layout.origin).toEqual({ kind: 'url', url: 'git@origin:o/r.git' });
  });

  it('没有 origin 时是 absent', () => {
    const root = makeRoot('gwm-layout-no-origin-');
    const admin = join(root, 'admin');
    writeAdminDir(admin, { config: '[core]\n\trepositoryformatversion = 0\n' });
    const checkout = join(root, 'checkout');
    writeGitFile(checkout, '../admin');
    const inspected = inspectGitLayout(checkout);
    expect(inspected.kind).toBe('checkout');
    if (inspected.kind !== 'checkout') return;
    expect(inspected.layout.origin).toEqual({ kind: 'absent' });
  });
});

describe('环境变量重定向', () => {
  it('注入 GIT_DIR 时所有结论都回退（unknown）', () => {
    const root = makeRoot('gwm-layout-env-');
    const repo = join(root, 'repo');
    initRepo(repo);
    const previous = process.env.GIT_DIR;
    process.env.GIT_DIR = join(root, 'elsewhere');
    try {
      expect(gitRedirectEnvKeys()).toContain('GIT_DIR');
      expect(inspectGitLayout(repo).kind).toBe('unknown');
    } finally {
      if (previous === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = previous;
    }
  });
});

describe('config 解析的宽松形态（解析不了必须 unknown，不能给错结论）', () => {
  function layoutWith(config: string) {
    const root = makeRoot('gwm-layout-lenient-');
    const admin = join(root, 'admin');
    writeAdminDir(admin, { config });
    const checkout = join(root, 'checkout');
    writeGitFile(checkout, '../admin');
    return inspectGitLayout(checkout);
  }

  it('section header 带尾部注释仍能解析 origin', () => {
    const inspected = layoutWith('[remote "origin"] # note\n\turl = git@h:o/r.git\n');
    expect(inspected.kind).toBe('checkout');
    if (inspected.kind !== 'checkout') return;
    expect(inspected.layout.origin).toEqual({ kind: 'url', url: 'git@h:o/r.git' });
  });

  it('老式 [remote.origin] 子段仍能解析 origin', () => {
    const inspected = layoutWith('[remote.origin]\n\turl = git@h:o/r.git\n');
    expect(inspected.kind).toBe('checkout');
    if (inspected.kind !== 'checkout') return;
    expect(inspected.layout.origin).toEqual({ kind: 'url', url: 'git@h:o/r.git' });
  });

  it('无法解析的行返回 unknown，而不是当作没有 origin', () => {
    const inspected = layoutWith('oops not a config\n[remote "origin"]\n\turl = git@h:o/r.git\n');
    expect(inspected.kind).toBe('unknown');
  });

  it('未知转义返回 unknown', () => {
    const inspected = layoutWith('[remote "origin"]\n\turl = "git@h:o/r\\.git"\n');
    expect(inspected.kind).toBe('unknown');
  });

  it('续行返回 unknown', () => {
    const inspected = layoutWith('[remote "origin"]\n\turl = git@h:o/\\\n\t\tr.git\n');
    expect(inspected.kind).toBe('unknown');
  });

  it('core.bare = 2 按 Git 语义视为 bare（非 primary）', () => {
    const inspected = layoutWith('[core]\n\tbare = 2\n');
    expect(inspected.kind).toBe('checkout');
    if (inspected.kind !== 'checkout') return;
    expect(inspected.layout.bare).toBe(true);
    expect(inspected.layout.primary).toBe(false);
  });

  it('无法解析的布尔值返回 unknown', () => {
    expect(layoutWith('[core]\n\tbare = maybe\n').kind).toBe('unknown');
  });
});

describe('HEAD 与 refs 存储形态', () => {
  it('HEAD 内容非法时返回 unknown（Git 会拒绝这个仓库）', () => {
    const root = makeRoot('gwm-layout-bad-head-');
    const admin = join(root, 'admin');
    writeAdminDir(admin);
    writeFileSync(join(admin, 'HEAD'), 'garbage\n');
    const checkout = join(root, 'checkout');
    writeGitFile(checkout, '../admin');
    expect(inspectGitLayout(checkout)).toEqual({ kind: 'unknown', reason: 'head_invalid' });
  });

  it('只有 reftable 目录（git ≥ 2.45 后端）也视为自包含 Git 目录', () => {
    const root = makeRoot('gwm-layout-reftable-');
    const admin = join(root, 'admin');
    mkdirSync(join(admin, 'objects'), { recursive: true });
    mkdirSync(join(admin, 'reftable'), { recursive: true });
    writeFileSync(join(admin, 'HEAD'), 'ref: refs/heads/main\n');
    const checkout = join(root, 'checkout');
    writeGitFile(checkout, '../admin');
    const inspected = inspectGitLayout(checkout);
    expect(inspected.kind).toBe('checkout');
    if (inspected.kind !== 'checkout') return;
    expect(inspected.layout.primary).toBe(true);
  });
});
