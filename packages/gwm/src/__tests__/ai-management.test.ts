import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { git } from '../git.js';
import { doctorRepo, getRepo, getRepoStatus, updateRepo } from '../repo.js';

const roots: string[] = [];

function makeRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function createSourceRepo(root: string): { source: string; url: string } {
  const source = join(root, 'source', 'owner', 'repo');
  git(['init', '-b', 'main', source]);
  git(['config', 'user.name', 'gwm test'], { cwd: source });
  git(['config', 'user.email', 'gwm-test@example.com'], { cwd: source });
  writeFileSync(join(source, 'README.md'), 'v1\n');
  git(['add', 'README.md'], { cwd: source });
  git(['commit', '-m', 'init'], { cwd: source });
  git(['checkout', '-b', 'release'], { cwd: source });
  writeFileSync(join(source, 'RELEASE.md'), 'release\n');
  git(['add', 'RELEASE.md'], { cwd: source });
  git(['commit', '-m', 'release'], { cwd: source });
  git(['checkout', 'main'], { cwd: source });
  return { source, url: pathToFileURL(source).href };
}

function commitReadme(source: string, text: string): void {
  writeFileSync(join(source, 'README.md'), text);
  git(['add', 'README.md'], { cwd: source });
  git(['commit', '-m', `update ${text.trim()}`], { cwd: source });
}

function writeConfig(root: string): void {
  writeFileSync(
    join(root, '.gwm-config.json'),
    JSON.stringify({ cloneDir: join(root, 'managed') }),
  );
}

describe('Task 3 commit and query boundaries', () => {
  it('preserves failed remote shorthand queries rather than reporting branch absence', () => {
    const root = makeRoot('gwm-from-remote-failure-');
    const { source, url } = createSourceRepo(root);
    writeConfig(root);
    const primary = getRepo(url, undefined, root);
    git(['remote', 'add', 'upstream', pathToFileURL(join(source, 'missing')).href], {
      cwd: primary.path,
    });
    expect(() => getRepo(url, 'new-task', root, { from: 'upstream/missing' })).toThrowError(
      expect.objectContaining({ code: 'GIT_FAILED' }),
    );
  });
  it('reports failed remote branch queries instead of branch absence', () => {
    const root = makeRoot('gwm-from-query-failure-');
    const { source, url } = createSourceRepo(root);
    writeConfig(root);
    getRepo(url, undefined, root);
    rmSync(source, { recursive: true, force: true });
    expect(() => getRepo(url, 'new-task', root, { from: 'main' })).toThrowError(
      expect.objectContaining({ code: 'GIT_FAILED' }),
    );
  });

  it('update of an unborn primary gives initial commit guidance before network', () => {
    const root = makeRoot('gwm-update-empty-');
    const source = join(root, 'source/owner/empty.git');
    git(['init', '--bare', '-b', 'trunk', source]);
    const url = pathToFileURL(source).href;
    writeConfig(root);
    getRepo(url, undefined, root);
    expect(() => updateRepo(url, undefined, root)).toThrowError(
      expect.objectContaining({ code: 'EMPTY_REPOSITORY' }),
    );
  });
});

describe('update dirty worktree 保护', () => {
  it('primary clean 时正常 fetch 并 reset 当前分支', () => {
    const root = makeRoot('gwm-update-primary-clean-');
    const { source, url } = createSourceRepo(root);
    writeConfig(root);
    const initial = getRepo(url, undefined, root);

    commitReadme(source, 'v2\n');
    const updated = updateRepo(url, undefined, root);

    expect(updated).toMatchObject({
      checkoutKind: 'primary',
      branch: 'main',
      dirty: false,
      forced: false,
    });
    expect(updated.worktree).toBe(initial.worktree);
    expect(readFileSync(join(updated.worktree, 'README.md'), 'utf8')).toBe('v2\n');
  });

  it('dirty primary 默认拒绝 reset，并给出稳定错误码和 --force 提示', () => {
    const root = makeRoot('gwm-update-dirty-');
    const { source, url } = createSourceRepo(root);
    writeConfig(root);
    const repo = getRepo(url, undefined, root);
    writeFileSync(join(repo.worktree, 'README.md'), 'local change\n');
    commitReadme(source, 'remote change\n');

    expect(() => updateRepo(url, undefined, root)).toThrowError(
      expect.objectContaining({ code: 'WORKTREE_DIRTY' }),
    );
    expect(readFileSync(join(repo.worktree, 'README.md'), 'utf8')).toBe('local change\n');
  });

  it('dirty primary 在 --force 下允许强制 reset', () => {
    const root = makeRoot('gwm-update-force-');
    const { source, url } = createSourceRepo(root);
    writeConfig(root);
    const repo = getRepo(url, undefined, root);
    writeFileSync(join(repo.worktree, 'README.md'), 'local change\n');
    commitReadme(source, 'remote change\n');

    const updated = updateRepo(url, undefined, root, { force: true });

    expect(updated).toMatchObject({ checkoutKind: 'primary', dirty: true, forced: true });
    expect(readFileSync(join(repo.worktree, 'README.md'), 'utf8')).toBe('remote change\n');
  });
});

describe('doctor machine safety', () => {
  it.each(['release', undefined])(
    'missing slot recommendation preserves only an explicitly requested branch (%s)',
    branch => {
      const root = makeRoot('gwm-doctor-missing-slot-');
      const { url } = createSourceRepo(root);
      writeConfig(root);
      getRepo(url, undefined, root);
      const diagnosis = doctorRepo(url, branch, root, { slot: 'ai-task' });
      expect(diagnosis.status.branch).toBe(branch ?? '');
      const recommendation = diagnosis.recommendations.find(
        item => item.code === 'WORKTREE_MISSING',
      );
      expect(recommendation).toMatchObject({
        argv: ['gwm', 'get', url, '--slot', 'ai-task', ...(branch ? ['--branch', 'release'] : [])],
        command: `gwm get ${url} --slot ai-task${branch ? ' --branch release' : ''}`,
        destructive: false,
        requiresConfirmation: false,
      });
      if (branch) {
        const cliEntry = fileURLToPath(new URL('../../dev-bin/gwm-src.mjs', import.meta.url));
        const recreated = spawnSync(
          process.execPath,
          [cliEntry, ...recommendation!.argv.slice(1), '--json'],
          {
            cwd: root,
            env: { ...process.env, HOME: join(root, 'home') },
            encoding: 'utf8',
          },
        );
        expect(recreated.status).toBe(0);
        expect(JSON.parse(recreated.stdout).data).toMatchObject({
          checkoutKind: 'slot',
          slot: 'ai-task',
          branch: 'release',
        });
      }
    },
  );

  it('dirty force recommendation requires confirmation and carries exact argv', () => {
    const root = makeRoot('gwm-doctor-safety-');
    const { url } = createSourceRepo(root);
    writeConfig(root);
    const repo = getRepo(url, undefined, root);
    writeFileSync(join(repo.path, 'README.md'), 'dirty\n');
    const recommendation = doctorRepo(url, undefined, root).recommendations.find(
      item => item.code === 'WORKTREE_DIRTY',
    );
    expect(recommendation).toMatchObject({
      destructive: true,
      requiresConfirmation: true,
      argv: ['gwm', 'update', url, '--force'],
    });
  });

  it('Git errors retain raw diagnostics and argv without guessing permission categories', () => {
    const root = makeRoot('gwm-git-error-');
    const args = ['-C', join(root, 'permission denied'), 'status'];
    expect(() => git(args)).toThrowError(
      expect.objectContaining({
        code: 'GIT_FAILED',
        kind: 'git',
        details: expect.objectContaining({
          argv: ['git', ...args],
          status: 128,
          stderr: expect.any(String),
        }),
      }),
    );
  });
});

describe('status / doctor', () => {
  it('status 报告合法 primary、upstream、ahead/behind 与 dirty 状态', () => {
    const root = makeRoot('gwm-status-primary-');
    const { source, url } = createSourceRepo(root);
    writeConfig(root);
    const repo = getRepo(url, undefined, root);

    const clean = getRepoStatus(url, undefined, root);
    expect(clean).toMatchObject({
      url,
      checkoutKind: 'primary',
      branch: 'main',
      repoRoot: repo.repoRoot,
      worktree: repo.worktree,
      dirty: false,
      upstream: 'origin/main',
      ahead: 0,
      behind: 0,
      layout: { valid: true, primaryGitValid: true },
      worktreeStatus: { exists: true, registered: true, dirty: false },
    });

    commitReadme(source, 'remote ahead\n');
    git(['fetch', 'origin', 'main'], { cwd: repo.worktree });
    const behind = getRepoStatus(url, undefined, root);
    expect(behind).toMatchObject({
      upstream: 'origin/main',
      ahead: 0,
      behind: 1,
    });

    git(['config', 'user.name', 'gwm test'], { cwd: repo.worktree });
    git(['config', 'user.email', 'gwm-test@example.com'], { cwd: repo.worktree });
    writeFileSync(join(repo.worktree, 'LOCAL.md'), 'local commit\n');
    git(['add', 'LOCAL.md'], { cwd: repo.worktree });
    git(['commit', '-m', 'local ahead'], { cwd: repo.worktree });
    const diverged = getRepoStatus(url, undefined, root);
    expect(diverged).toMatchObject({
      upstream: 'origin/main',
      ahead: 1,
      behind: 1,
    });

    writeFileSync(join(repo.worktree, 'README.md'), 'dirty\n');
    const dirty = getRepoStatus(url, undefined, root);
    expect(dirty.dirty).toBe(true);
    expect(dirty.issues.map(issue => issue.code)).toContain('WORKTREE_DIRTY');
  });

  it('status 覆盖缺失 primary、冲突目录与未注册 worktree', () => {
    const root = makeRoot('gwm-status-invalid-');
    const cloneDir = join(root, 'managed');
    writeFileSync(join(root, '.gwm-config.json'), JSON.stringify({ cloneDir }));

    const missing = getRepoStatus('git@example.com:owner/missing.git', undefined, root);
    expect(missing.issues.map(issue => issue.code)).toContain('REPO_MISSING');

    const conflictPrimary = join(cloneDir, 'example.com', 'owner', 'conflict');
    git(['init', '-b', 'main', conflictPrimary]);
    git(['remote', 'add', 'origin', 'git@example.com:other/conflict.git'], {
      cwd: conflictPrimary,
    });
    const conflict = getRepoStatus('git@example.com:owner/conflict.git', undefined, root);
    expect(conflict.issues.map(issue => issue.code)).toContain('LAYOUT_INVALID');

    const { url } = createSourceRepo(root);
    const primary = getRepo(url, undefined, root);
    const badWorktree = `${primary.repoRoot}@release`;
    git(['init', '-b', 'release', badWorktree]);
    const unregistered = getRepoStatus(url, 'release', root);
    expect(unregistered.worktreeStatus.exists).toBe(true);
    expect(unregistered.issues.map(issue => issue.code)).toContain('WORKTREE_UNREGISTERED');
  });

  it('分支被 primary 占用时 status 报 BRANCH_ALREADY_CHECKED_OUT，doctor 要求先释放占用方', () => {
    const root = makeRoot('gwm-held-status-');
    const { url } = createSourceRepo(root);
    writeConfig(root);
    getRepo(url, undefined, root); // primary 停在 main

    const status = getRepoStatus(url, 'main', root);
    expect(status.issues.map(issue => issue.code)).toContain('BRANCH_ALREADY_CHECKED_OUT');
    expect(status.issues.map(issue => issue.code)).not.toContain('WORKTREE_MISSING');

    const diagnosis = doctorRepo(url, 'main', root);
    const held = diagnosis.recommendations.find(item => item.code === 'BRANCH_ALREADY_CHECKED_OUT');
    expect(held?.destructive).toBe(false);
    expect(held?.command).toBeUndefined();
    expect(held?.message).toContain('释放占用方');
  });

  it('doctor 基于 status 给出非破坏性建议且不修改文件', () => {
    const root = makeRoot('gwm-doctor-');
    writeConfig(root);
    const diagnosis = doctorRepo('git@example.com:owner/missing.git', undefined, root);

    expect(diagnosis.healthy).toBe(false);
    expect(diagnosis.recommendations.some(item => item.destructive)).toBe(false);
    expect(diagnosis.recommendations.map(item => item.code)).toContain('REPO_MISSING');
  });
});
