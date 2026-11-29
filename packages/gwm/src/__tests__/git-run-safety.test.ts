import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { sweepGit } from '../git-run.js';

const parent = resolve('.scratch/fix-mr6/git-run-fixtures');
const fixtures: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const path of fixtures.splice(0)) {
    const rel = relative(parent, path);
    if (!rel || rel.startsWith('..')) throw new Error('Unsafe fixture cleanup');
    rmSync(path, { recursive: true, force: true });
  }
});

it('rejects clean filters before status can execute repository commands', () => {
  mkdirSync(parent, { recursive: true });
  const repo = mkdtempSync(join(parent, 'run-'));
  fixtures.push(repo);
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
  vi.stubEnv('GIT_CONFIG_SYSTEM', '/dev/null');
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
      { cwd: repo, encoding: 'utf8', env: process.env },
    );
  git('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'tracked.txt'), 'original\n');
  git('add', '-A');
  git('commit', '-qm', 'initial');
  writeFileSync(join(repo, '.gitattributes'), 'tracked.txt filter=review\n');
  const filter = join(repo, 'filter.cjs');
  writeFileSync(
    filter,
    "require('node:fs').writeFileSync(process.argv[2], 'executed'); process.stdin.pipe(process.stdout);\n",
  );
  const nativeMarker = join(repo, 'native-marker');
  git(
    'config',
    'filter.review.clean',
    `node ${JSON.stringify(filter)} ${JSON.stringify(nativeMarker)}`,
  );
  writeFileSync(join(repo, 'tracked.txt'), 'changed!\n');
  git('status', '--porcelain');
  expect(existsSync(nativeMarker)).toBe(true);
  const sweepMarker = join(repo, 'sweep-marker');
  git(
    'config',
    'filter.review.clean',
    `node ${JSON.stringify(filter)} ${JSON.stringify(sweepMarker)}`,
  );
  writeFileSync(join(repo, 'tracked.txt'), 'sweep edit requires hashing\n');
  expect(() => sweepGit(repo, ['status', '--porcelain'])).toThrow();
  expect(existsSync(sweepMarker)).toBe(false);
});

it('ignores filters configured outside the repository', () => {
  // `git lfs install` 默认把 filter.lfs.* 写进 system/global config。这类配置属于
  // 用户自己，不构成"不可信仓库可执行任意命令"的风险；若一并拒绝，装了 lfs 的机器
  // 上所有 dormant 项目都会变成"读不到 status"，sweep 静默失去回收能力。
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, 'run-global-'));
  fixtures.push(root);
  const repo = join(root, 'repo');
  mkdirSync(repo);
  const globalConfig = join(root, 'gitconfig');
  writeFileSync(globalConfig, '[filter "lfs"]\n\tclean = git-lfs clean -- %f\n\trequired = true\n');
  vi.stubEnv('GIT_CONFIG_GLOBAL', globalConfig);
  vi.stubEnv('GIT_CONFIG_SYSTEM', '/dev/null');
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
      { cwd: repo, encoding: 'utf8', env: process.env },
    );
  git('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'tracked.txt'), 'original\n');
  git('add', '-A');
  git('commit', '-qm', 'initial');

  expect(() => sweepGit(repo, ['status', '--porcelain'])).not.toThrow();

  // 仓库自己声明的 filter 仍然被拒绝。
  git('config', 'filter.review.clean', 'cat');
  expect(() => sweepGit(repo, ['status', '--porcelain'])).toThrow();
});

it('rejects filters a repository pulls in through include', () => {
  mkdirSync(parent, { recursive: true });
  const repo = mkdtempSync(join(parent, 'run-include-'));
  fixtures.push(repo);
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
  vi.stubEnv('GIT_CONFIG_SYSTEM', '/dev/null');
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
      { cwd: repo, encoding: 'utf8', env: process.env },
    );
  git('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'tracked.txt'), 'original\n');
  git('add', '-A');
  git('commit', '-qm', 'initial');
  const included = join(repo, 'included.config');
  writeFileSync(included, '[filter "review"]\n\tclean = cat\n');
  git('config', 'include.path', included);

  // `git config --local` 不读 include，只有全作用域查询才能看到这条 filter。
  expect(() => sweepGit(repo, ['status', '--porcelain'])).toThrow();
});

it('rejects filters a repository pulls in through config.worktree', () => {
  mkdirSync(parent, { recursive: true });
  const repo = mkdtempSync(join(parent, 'run-worktree-config-'));
  fixtures.push(repo);
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
  vi.stubEnv('GIT_CONFIG_SYSTEM', '/dev/null');
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
      { cwd: repo, encoding: 'utf8', env: process.env },
    );
  git('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'tracked.txt'), 'original\n');
  git('add', '-A');
  git('commit', '-qm', 'initial');
  git('config', 'extensions.worktreeConfig', 'true');
  writeFileSync(join(repo, '.git', 'config.worktree'), '[filter "review"]\n\tclean = cat\n');

  expect(() => sweepGit(repo, ['status', '--porcelain'])).toThrow();
});
