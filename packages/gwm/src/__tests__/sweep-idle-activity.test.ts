import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { sweepLastCommitMs, sweepLastRefActivityMs, sweepReflogActivityMs } from '../sweep-idle.js';

const roots: string[] = [];

function makeRepo(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
  vi.stubEnv('GIT_CONFIG_SYSTEM', '/dev/null');
  return root;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
    { cwd, encoding: 'utf8', env: process.env },
  ).trim();
}

function commitWithDate(repo: string, iso: string): void {
  writeFileSync(join(repo, 'tracked.txt'), `${iso}\n`);
  git(repo, 'add', '-A');
  execFileSync(
    'git',
    [
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '-qm',
      'initial',
    ],
    {
      cwd: repo,
      encoding: 'utf8',
      env: { ...process.env, GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso },
    },
  );
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it('用 reflog 最后一行的时间戳，比 commit 时间更贴近实际活动', () => {
  const repo = makeRepo('gwm-idle-reflog-');
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  commitWithDate(repo, '2026-06-01T00:00:00');
  const commitMs = sweepLastCommitMs(repo);
  expect(commitMs).toBeGreaterThan(0);

  // 不产生提交的 ref 活动：切一个新分支会写 reflog。
  git(repo, 'checkout', '-q', '-b', 'side');

  const activity = sweepLastRefActivityMs(join(repo, '.git'), repo);
  expect(activity).toBeGreaterThan(commitMs);
  // 与直接读 reflog 的结果一致（说明没有走 git log）。
  expect(activity).toBe(sweepReflogActivityMs(join(repo, '.git')));
});

it('reflog 缺失但 ref 存在时回退到 commit 时间', () => {
  const repo = makeRepo('gwm-idle-fallback-');
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  commitWithDate(repo, '2026-06-01T00:00:00');
  const commitMs = sweepLastCommitMs(repo);
  rmSync(join(repo, '.git', 'logs', 'HEAD'));

  expect(sweepReflogActivityMs(join(repo, '.git'))).toBeUndefined();
  expect(sweepLastRefActivityMs(join(repo, '.git'), repo)).toBe(commitMs);
});

it('unborn 仓库直接返回 0，不产生 git 子进程', () => {
  const repo = makeRepo('gwm-idle-unborn-');
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');

  expect(sweepReflogActivityMs(join(repo, '.git'))).toBeUndefined();
  expect(sweepLastRefActivityMs(join(repo, '.git'), repo)).toBe(0);
});

it('detached HEAD 且没有 reflog 时回退到 commit 时间', () => {
  const repo = makeRepo('gwm-idle-detached-');
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  commitWithDate(repo, '2026-06-01T00:00:00');
  const commitMs = sweepLastCommitMs(repo);
  git(repo, 'checkout', '-q', '--detach', 'HEAD');
  rmSync(join(repo, '.git', 'logs', 'HEAD'));

  expect(sweepLastRefActivityMs(join(repo, '.git'), repo)).toBe(commitMs);
});

it('reflog 尾部读只解析最后一行，历史很长也不受影响', () => {
  const repo = makeRepo('gwm-idle-tail-');
  mkdirSync(join(repo, 'logs'), { recursive: true });
  const lines = [];
  for (let index = 0; index < 500; index++)
    lines.push(
      `0000000000000000000000000000000000000000 1111111111111111111111111111111111111111 Fixture <f@e.invalid> ${1700000000 + index} +0800\tcommit: entry ${index}`,
    );
  writeFileSync(join(repo, 'logs', 'HEAD'), `${lines.join('\n')}\n`);
  writeFileSync(join(repo, 'HEAD'), 'ref: refs/heads/main\n');

  expect(sweepReflogActivityMs(repo)).toBe((1700000000 + 499) * 1000);
});

it('worktree 没有 reflog 时不会误判 unborn，回退到 commit 时间', () => {
  const root = makeRepo('gwm-idle-wt-');
  const repo = join(root, 'repo');
  const wt = join(root, 'wt');
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  commitWithDate(repo, '2026-06-01T00:00:00');
  git(repo, 'worktree', 'add', '-q', '-b', 'feat/x', wt);
  const gitDir = join(repo, '.git', 'worktrees', 'wt');
  // worktree 自己的 gitdir 下没有 refs/ 与 packed-refs，ref 在 common 目录里。
  rmSync(join(gitDir, 'logs'), { recursive: true, force: true });

  const commitMs = sweepLastCommitMs(wt);
  expect(commitMs).toBeGreaterThan(0);
  expect(sweepReflogActivityMs(gitDir)).toBeUndefined();
  expect(sweepLastRefActivityMs(gitDir, wt)).toBe(commitMs);
});

it('ref 只在 packed-refs 里（无 reflog）时回退到 commit 时间', () => {
  const repo = makeRepo('gwm-idle-packed-');
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  commitWithDate(repo, '2026-06-01T00:00:00');
  const commitMs = sweepLastCommitMs(repo);
  git(repo, 'pack-refs', '--all');
  rmSync(join(repo, '.git', 'logs', 'HEAD'));

  expect(sweepLastRefActivityMs(join(repo, '.git'), repo)).toBe(commitMs);
});

it('reflog 末行超过尾部窗口时不猜时间戳，回退到 git', () => {
  const repo = makeRepo('gwm-idle-longline-');
  const gitDir = join(repo, '.git');
  mkdirSync(join(gitDir, 'logs'), { recursive: true });
  writeFileSync(join(gitDir, 'HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(
    join(gitDir, 'logs', 'HEAD'),
    `${'a'.repeat(40)} ${'b'.repeat(40)} Fixture <f@e.invalid> 1700000006 +0800\t${'x'.repeat(9000)} 1600000000 tail\n`,
  );
  expect(sweepReflogActivityMs(gitDir)).toBeUndefined();
});

it('logs/HEAD 是 FIFO 时不会挂死，直接回退', () => {
  const repo = makeRepo('gwm-idle-fifo-');
  const gitDir = join(repo, '.git');
  mkdirSync(join(gitDir, 'logs'), { recursive: true });
  execFileSync('mkfifo', [join(gitDir, 'logs', 'HEAD')]);
  expect(sweepReflogActivityMs(gitDir)).toBeUndefined();
});
