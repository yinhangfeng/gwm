import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { git } from '../git.js';
import {
  branchToDir,
  branchWorktreeDir,
  primaryDir,
  repoDir,
  slotToDir,
  slotWorktreeDir,
} from '../paths.js';
import { getRepo, getRepoStatus, repoPathInfo } from '../repo.js';

const roots: string[] = [];

function makeRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function createSourceRepo(root: string): { source: string; url: string } {
  const source = join(root, 'source', 'owner', 'repo');
  mkdirSync(source, { recursive: true });
  git(['init', '-b', 'main'], { cwd: source });
  git(['config', 'user.name', 'gwm test'], { cwd: source });
  git(['config', 'user.email', 'gwm-test@example.com'], { cwd: source });
  writeFileSync(join(source, 'README.md'), 'main\n');
  git(['add', 'README.md'], { cwd: source });
  git(['commit', '-m', 'init'], { cwd: source });
  git(['checkout', '-b', 'feat/demo'], { cwd: source });
  writeFileSync(join(source, 'FEATURE.md'), 'feature\n');
  git(['add', 'FEATURE.md'], { cwd: source });
  git(['commit', '-m', 'feature'], { cwd: source });
  git(['checkout', 'main'], { cwd: source });
  return { source, url: pathToFileURL(source).href };
}

function createBranch(source: string, branch: string, fileName: string): void {
  git(['checkout', '-b', branch], { cwd: source });
  writeFileSync(join(source, fileName), `${branch}\n`);
  git(['add', fileName], { cwd: source });
  git(['commit', '-m', branch], { cwd: source });
  git(['checkout', 'main'], { cwd: source });
}

function writeConfig(root: string, cloneMode?: 'standard' | 'grouped'): string {
  const cloneDir = join(root, 'managed');
  writeFileSync(
    join(root, '.gwm-config.json'),
    JSON.stringify({ cloneDir, ...(cloneMode ? { defaultCloneMode: cloneMode } : {}) }),
  );
  return cloneDir;
}

describe('standard/grouped 路径模型', () => {
  it('空串 alias 省略 host 目录层', () => {
    const flat = repoDir('/repos', 'git@git.example.com:acme/cli.git', {
      'git.example.com': '',
    });
    expect(flat).toBe('/repos/acme/cli');

    // https 与 git@ 解析出相同 host，共用同一条空串 alias。
    const flatHttps = repoDir('/repos', 'https://git.example.com/acme/cli.git', {
      'git.example.com': '',
    });
    expect(flatHttps).toBe('/repos/acme/cli');

    const normal = repoDir('/repos', 'git@github.com:facebook/react.git', {
      'git.example.com': '',
    });
    expect(normal).toBe('/repos/github.com/facebook/react');
  });

  it('standard 使用主仓库同级 worktree 路径', () => {
    const base = repoDir('/repos', 'git@example.com:owner/repo.git', {});

    expect(primaryDir(base, 'standard')).toBe('/repos/example.com/owner/repo');
    expect(branchToDir('feat/demo')).toBe('feat__demo');
    expect(slotToDir('ai/demo')).toBe('ai__demo');
    expect(branchWorktreeDir(base, 'standard', 'feat/demo')).toBe(
      '/repos/example.com/owner/repo@feat__demo',
    );
    expect(slotWorktreeDir(base, 'standard', 'ai/demo')).toBe(
      '/repos/example.com/owner/repo@@ai__demo',
    );
  });

  it('grouped 使用仓库容器内 worktree 路径', () => {
    const base = repoDir('/repos', 'git@example.com:owner/repo.git', {});

    expect(primaryDir(base, 'grouped')).toBe('/repos/example.com/owner/repo/@main');
    expect(branchWorktreeDir(base, 'grouped', 'feat/demo')).toBe(
      '/repos/example.com/owner/repo/feat__demo',
    );
    expect(slotWorktreeDir(base, 'grouped', 'ai/demo')).toBe(
      '/repos/example.com/owner/repo/@ai__demo',
    );
  });
});

describe('standard/grouped 仓库操作', () => {
  it('standard 默认 get 返回普通 primary，branch 与 slot 位于同级目录', () => {
    const root = makeRoot('gwm-standard-get-');
    const { source, url } = createSourceRepo(root);
    createBranch(source, 'feat/slot', 'SLOT.md');
    const cloneDir = writeConfig(root);

    const primary = getRepo(url, undefined, root);
    expect(primary).toMatchObject({
      cloneMode: 'standard',
      checkoutKind: 'primary',
      branch: 'main',
      created: true,
    });
    expect(primary.path).toBe(join(cloneDir, 'local', root.slice(1), 'source', 'owner', 'repo'));
    expect(existsSync(join(primary.path, '.git'))).toBe(true);

    const branch = getRepo(url, 'feat/demo', root);
    expect(branch).toMatchObject({
      cloneMode: 'standard',
      checkoutKind: 'branch',
      branch: 'feat/demo',
    });
    expect(branch.path).toBe(`${primary.repoRoot}@feat__demo`);
    expect(existsSync(join(branch.path, 'FEATURE.md'))).toBe(true);

    const slot = getRepo(url, 'feat/slot', root, { slot: 'ai/demo' });
    expect(slot).toMatchObject({
      cloneMode: 'standard',
      checkoutKind: 'slot',
      slot: 'ai/demo',
    });
    expect(slot.branch).toBe('feat/slot');
    expect(slot.path).toBe(`${primary.repoRoot}@@ai__demo`);
    expect(dirname(slot.path)).toBe(dirname(primary.repoRoot));
  });

  it('grouped 默认 get 返回 @main primary，branch 与 slot 位于仓库容器内', () => {
    const root = makeRoot('gwm-grouped-get-');
    const { source, url } = createSourceRepo(root);
    createBranch(source, 'feat/slot', 'SLOT.md');
    const cloneDir = writeConfig(root, 'grouped');

    const primary = getRepo(url, undefined, root);
    expect(primary).toMatchObject({
      cloneMode: 'grouped',
      checkoutKind: 'primary',
      branch: 'main',
    });
    expect(primary.repoRoot).toBe(
      join(cloneDir, 'local', root.slice(1), 'source', 'owner', 'repo'),
    );
    expect(primary.path).toBe(join(primary.repoRoot, '@main'));

    const branch = getRepo(url, 'feat/demo', root);
    expect(branch).toMatchObject({ checkoutKind: 'branch', branch: 'feat/demo' });
    expect(branch.path).toBe(join(primary.repoRoot, 'feat__demo'));

    const slot = getRepo(url, 'feat/slot', root, { slot: 'ai/demo' });
    expect(slot).toMatchObject({ checkoutKind: 'slot', slot: 'ai/demo' });
    expect(slot.branch).toBe('feat/slot');
    expect(slot.path).toBe(join(primary.repoRoot, '@ai__demo'));
  });

  it('slot 已存在时不会因为再次传入分支而隐式切换', () => {
    const root = makeRoot('gwm-slot-no-switch-');
    const { source, url } = createSourceRepo(root);
    createBranch(source, 'task/one', 'TASK_ONE.md');
    createBranch(source, 'task/two', 'TASK_TWO.md');
    writeConfig(root);

    const slot = getRepo(url, 'task/one', root, { slot: 'ai-task' });

    const reused = getRepo(url, 'task/two', root, { slot: 'ai-task' });

    expect(reused.checkoutKind).toBe('slot');
    expect(reused.branch).toBe('task/one');
    expect(reused.path).toBe(slot.path);
  });

  it('branch worktree 切到其他分支时报 BRANCH_MISMATCH，slot 不报', () => {
    const root = makeRoot('gwm-branch-slot-status-');
    const { source, url } = createSourceRepo(root);
    createBranch(source, 'task/one', 'TASK_ONE.md');
    createBranch(source, 'task/two', 'TASK_TWO.md');
    writeConfig(root);

    const branch = getRepo(url, 'task/one', root);
    git(['checkout', 'task/two'], { cwd: branch.path });
    const branchStatus = getRepoStatus(url, 'task/one', root);
    expect(branchStatus.issues.map(issue => issue.code)).toContain('BRANCH_MISMATCH');

    getRepo(url, 'feat/demo', root, { slot: 'ai-task' });
    const slotStatus = getRepoStatus(url, 'task/one', root, { slot: 'ai-task' });
    expect(slotStatus.checkoutKind).toBe('slot');
    expect(slotStatus.branch).toBe('feat/demo');
    expect(slotStatus.issues.map(issue => issue.code)).not.toContain('BRANCH_MISMATCH');
  });

  it('path 默认返回 primary，slot 名 main 在 grouped 中被拒绝', () => {
    const root = makeRoot('gwm-path-slot-main-');
    const { url } = createSourceRepo(root);
    writeConfig(root, 'grouped');

    const path = repoPathInfo(url, undefined, root);
    expect(path.checkoutKind).toBe('primary');
    expect(path.path.endsWith('/@main')).toBe(true);

    expect(() => getRepo(url, 'main', root, { slot: 'main' })).toThrowError(
      expect.objectContaining({ code: 'INVALID_ARGUMENT' }),
    );
  });
});
