import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { withOperationLock } from '../operation-lock.js';
import { commonGitDirectory } from '../checkout-identity.js';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { git } from '../git.js';
import { loadConfig } from '../config.js';
import { resolveRepoRef } from '../repo-ref.js';
import {
  determineBranch,
  doctorRepo,
  fetchRepo,
  getRepoStatus,
  getRepo,
  isInitialized,
  listWorktrees,
  listRepos,
  removeWorktree,
  pruneWorktrees,
  repoPathInfo,
  repoLocalPlacement,
  switchSlotBranch,
  updateRepo,
  worktreeExists,
} from '../repo.js';
import type { RepoResolution } from '../repo.js';

const roots: string[] = [];
const originalHome = process.env.HOME;

function makeRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  const home = join(root, 'home');
  mkdirSync(home);
  process.env.HOME = home;
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
});

function createSourceRepo(root: string): { source: string; url: string } {
  const source = join(root, 'source', 'owner', 'repo');
  mkdirSync(source, { recursive: true });
  git(['init', '-b', 'main'], { cwd: source });
  git(['config', 'user.name', 'gwm test'], { cwd: source });
  git(['config', 'user.email', 'gwm-test@example.com'], { cwd: source });
  writeFileSync(join(source, 'README.md'), '# repo\n');
  git(['add', 'README.md'], { cwd: source });
  git(['commit', '-m', 'init'], { cwd: source });
  git(['checkout', '-b', 'release'], { cwd: source });
  writeFileSync(join(source, 'RELEASE.md'), 'release\n');
  git(['add', 'RELEASE.md'], { cwd: source });
  git(['commit', '-m', 'release'], { cwd: source });
  git(['checkout', 'main'], { cwd: source });
  return { source, url: pathToFileURL(source).href };
}

function createAlternateRemote(root: string): { upstream: string; upstreamUrl: string } {
  const upstream = join(root, 'source', 'owner', 'upstream');
  mkdirSync(upstream, { recursive: true });
  git(['init', '-b', 'main'], { cwd: upstream });
  git(['config', 'user.name', 'gwm test'], { cwd: upstream });
  git(['config', 'user.email', 'gwm-test@example.com'], { cwd: upstream });
  writeFileSync(join(upstream, 'UPSTREAM.md'), 'upstream\n');
  git(['add', 'UPSTREAM.md'], { cwd: upstream });
  git(['commit', '-m', 'upstream init'], { cwd: upstream });
  return { upstream, upstreamUrl: pathToFileURL(upstream).href };
}

function writeConfig(root: string, cloneMode?: 'standard' | 'grouped'): string {
  const cloneDir = join(root, 'managed');
  writeFileSync(
    join(root, '.gwm-config.json'),
    JSON.stringify({ cloneDir, ...(cloneMode ? { defaultCloneMode: cloneMode } : {}) }),
  );
  return cloneDir;
}

function resolution(repoRoot: string): RepoResolution {
  return {
    gitUrl: 'git@example.com:owner/repo.git',
    repoRoot,
    cloneDir: join(repoRoot, '..'),
    aliases: {},
    cloneMode: 'standard',
  };
}

describe('final switch regressions', () => {
  it('invalid forced new branch preserves index, working bytes and refs', () => {
    const root = makeRoot('gwm-invalid-switch-');
    const { url } = createSourceRepo(root);
    writeConfig(root);
    const slot = getRepo(url, 'base', root, { slot: 'task', from: 'main' });
    const head = git(['rev-parse', 'HEAD'], { cwd: slot.path }).stdout;
    writeFileSync(join(slot.path, 'README.md'), 'staged');
    git(['add', 'README.md'], { cwd: slot.path });
    writeFileSync(join(slot.path, 'README.md'), 'working');
    expect(() =>
      switchSlotBranch(url, 'task', 'bad..branch', root, { from: 'main', force: true }),
    ).toThrow();
    expect(git(['show', ':README.md'], { cwd: slot.path }).stdout).toBe('staged');
    expect(readFileSync(join(slot.path, 'README.md'), 'utf8')).toBe('working');
    expect(git(['rev-parse', 'HEAD'], { cwd: slot.path }).stdout).toBe(head);
    expect(git(['branch', '--show-current'], { cwd: slot.path }).stdout).toBe('base');
    expect(
      git(['show-ref', '--verify', 'refs/heads/bad..branch'], { cwd: slot.path, allowFail: true })
        .status,
    ).not.toBe(0);
  });

  it('forced switch refuses a local ref namespace conflict before discard', () => {
    const root = makeRoot('gwm-switch-ref-namespace-');
    const { source, url } = createSourceRepo(root);
    git(['branch', 'topic/child'], { cwd: source });
    writeConfig(root);
    const slot = getRepo(url, 'base', root, { slot: 'task', from: 'main' });
    git(['branch', 'topic'], { cwd: slot.primary });
    writeFileSync(join(slot.path, 'README.md'), 'staged');
    git(['add', 'README.md'], { cwd: slot.path });
    writeFileSync(join(slot.path, 'README.md'), 'working');
    expect(() => switchSlotBranch(url, 'task', 'topic/child', root, { force: true })).toThrow();
    expect(git(['show', ':README.md'], { cwd: slot.path }).stdout).toBe('staged');
    expect(readFileSync(join(slot.path, 'README.md'), 'utf8')).toBe('working');
    expect(git(['branch', '--show-current'], { cwd: slot.path }).stdout).toBe('base');
  });

  it('switches to unpushed local branch without an accessible origin', () => {
    const root = makeRoot('gwm-local-switch-');
    const { source, url } = createSourceRepo(root);
    writeConfig(root);
    const slot = getRepo(url, 'base', root, { slot: 'task', from: 'main' });
    git(['branch', 'local/task', 'refs/remotes/origin/release'], { cwd: slot.primary });
    const head = git(['rev-parse', 'refs/heads/local/task'], { cwd: slot.primary }).stdout;
    // Only the verified disposable source fixture is removed.
    rmSync(source, { recursive: true, force: true });
    expect(switchSlotBranch(url, 'task', 'local/task', root)).toMatchObject({
      branch: 'local/task',
      created: false,
    });
    expect(git(['rev-parse', 'HEAD'], { cwd: slot.path }).stdout).toBe(head);
    expect(existsSync(join(slot.primary, '.git', 'FETCH_HEAD'))).toBe(false);
  });

  it('rejects a deleted remote branch replaced by a same-name tag despite stale tracking ref', () => {
    const root = makeRoot('gwm-tag-switch-');
    const { source, url } = createSourceRepo(root);
    writeConfig(root);
    const slot = getRepo(url, 'base', root, { slot: 'task', from: 'main' });
    const head = git(['rev-parse', 'HEAD'], { cwd: slot.path }).stdout;
    git(['branch', '-D', 'release'], { cwd: source });
    git(['tag', 'release'], { cwd: source });
    writeFileSync(join(slot.path, 'README.md'), 'staged');
    git(['add', 'README.md'], { cwd: slot.path });
    writeFileSync(join(slot.path, 'README.md'), 'working');
    expect(() => switchSlotBranch(url, 'task', 'release', root, { force: true })).toThrow();
    expect(git(['show', ':README.md'], { cwd: slot.path }).stdout).toBe('staged');
    expect(readFileSync(join(slot.path, 'README.md'), 'utf8')).toBe('working');
    expect(git(['rev-parse', 'HEAD'], { cwd: slot.path }).stdout).toBe(head);
    expect(
      git(['show-ref', '--verify', 'refs/heads/release'], { cwd: slot.primary, allowFail: true })
        .status,
    ).not.toBe(0);
  });
});

describe('final primary and diagnostic regressions', () => {
  it.each(['standard', 'grouped'] as const)('rejects linked primary coherently in %s', mode => {
    const root = makeRoot('gwm-linked-primary-');
    const { source, url } = createSourceRepo(root);
    writeConfig(root, mode);
    const path = repoPathInfo(url, undefined, root).path;
    mkdirSync(join(path, '..'), { recursive: true });
    git(['remote', 'add', 'origin', url], { cwd: source });
    git(['worktree', 'add', path, 'release'], { cwd: source });
    writeFileSync(join(path, 'user.txt'), 'preserve');
    expect(repoPathInfo(url, undefined, root).cloned).toBe(false);
    expect(repoLocalPlacement(url, loadConfig(root)).cloned).toBe(false);
    expect(getRepoStatus(url, undefined, root).layout.valid).toBe(false);
    for (const action of [
      () => getRepo(url, undefined, root),
      () => fetchRepo(url, root),
      () => updateRepo(url, undefined, root),
      () => pruneWorktrees(url, root),
    ]) {
      expect(action).toThrowError(expect.objectContaining({ code: 'LAYOUT_INVALID' }));
    }
    expect(readFileSync(join(path, 'user.txt'), 'utf8')).toBe('preserve');
    expect(git(['branch', '--show-current'], { cwd: path }).stdout).toBe('release');
  });

  it.each(['standard', 'grouped'] as const)(
    'rejects nested-root primary coherently in %s',
    mode => {
      const root = makeRoot('gwm-nested-primary-');
      const { url } = createSourceRepo(root);
      writeConfig(root, mode);
      const path = repoPathInfo(url, undefined, root).path;
      const parent = join(path, '..');
      mkdirSync(parent, { recursive: true });
      git(['clone', url, parent]);
      mkdirSync(path);
      writeFileSync(join(path, 'user.txt'), 'preserve');
      expect(repoPathInfo(url, undefined, root).cloned).toBe(false);
      expect(repoLocalPlacement(url, loadConfig(root)).cloned).toBe(false);
      expect(getRepoStatus(url, undefined, root).layout.valid).toBe(false);
      expect(() => getRepo(url, undefined, root)).toThrowError(
        expect.objectContaining({ code: 'LAYOUT_INVALID' }),
      );
      expect(() => fetchRepo(url, root)).toThrowError(
        expect.objectContaining({ code: 'LAYOUT_INVALID' }),
      );
      expect(readFileSync(join(path, 'user.txt'), 'utf8')).toBe('preserve');
    },
  );

  it.each(['wrong-kind', 'wrong-name', 'token', 'missing-metadata'] as const)(
    'queries refuse certification without adoption for %s',
    defect => {
      const root = makeRoot('gwm-query-identity-');
      const { url } = createSourceRepo(root);
      writeConfig(root);
      const checkout =
        defect === 'wrong-kind'
          ? getRepo(url, '@task', root, { from: 'main' })
          : getRepo(url, 'base', root, { slot: 'task', from: 'main' });
      const common = commonGitDirectory(checkout.primary);
      const metadataDir = join(common, 'gwm', 'checkouts');
      const files = readdirSync(metadataDir);
      const file = join(metadataDir, files[0]!);
      if (defect === 'wrong-name') {
        const data = JSON.parse(readFileSync(file, 'utf8'));
        data.name = 'other';
        writeFileSync(file, JSON.stringify(data));
      } else if (defect === 'token') {
        const admin = git(['rev-parse', '--absolute-git-dir'], { cwd: checkout.path }).stdout;
        writeFileSync(join(admin, 'gwm-checkout-id'), 'successor-token');
      } else if (defect === 'missing-metadata') {
        // Verified identity file in this disposable fixture only.
        rmSync(file);
      }
      const before = readdirSync(metadataDir).map(name => [
        name,
        readFileSync(join(metadataDir, name), 'utf8'),
      ]);
      const status = getRepoStatus(url, undefined, root, { slot: 'task' });
      expect(status.branch).toBe(defect === 'wrong-kind' ? '@task' : 'base');
      expect(status.issues).toContainEqual(expect.objectContaining({ code: 'PATH_COLLISION' }));
      expect(repoPathInfo(url, undefined, root, { slot: 'task' }).cloned).toBe(false);
      const doctor = doctorRepo(url, undefined, root, { slot: 'task' });
      expect(doctor.healthy).toBe(false);
      expect(doctor.recommendations.some(item => item.code === 'OK' || item.argv.length)).toBe(
        false,
      );
      expect(
        readdirSync(metadataDir).map(name => [name, readFileSync(join(metadataDir, name), 'utf8')]),
      ).toEqual(before);
    },
  );

  it('dirty colliding identity never recommends force update remediation', () => {
    const root = makeRoot('gwm-dirty-query-collision-');
    const { url } = createSourceRepo(root);
    writeConfig(root);
    const checkout = getRepo(url, '@task', root, { from: 'main' });
    writeFileSync(join(checkout.path, 'README.md'), 'dirty');
    const doctor = doctorRepo(url, undefined, root, { slot: 'task' });
    expect(doctor.healthy).toBe(false);
    expect(doctor.status.dirty).toBe(true);
    expect(doctor.recommendations.every(item => item.argv.length === 0 && !item.command)).toBe(
      true,
    );
  });

  it('old metadata-less feat/a legacy checkout supports exact reuse, read-only certification and removal', () => {
    const root = makeRoot('gwm-legacy-control-');
    const { url } = createSourceRepo(root);
    writeConfig(root);
    const primary = getRepo(url, undefined, root);
    const path = `${primary.path}@feat__a`;
    git(['worktree', 'add', '-b', 'feat/a', path, 'main'], { cwd: primary.path });
    expect(getRepo(url, 'feat/a', root)).toMatchObject({ path, created: false, branch: 'feat/a' });
    expect(repoPathInfo(url, 'feat/a', root).cloned).toBe(true);
    expect(doctorRepo(url, 'feat/a', root).healthy).toBe(true);
    expect(existsSync(join(commonGitDirectory(primary.path), 'gwm'))).toBe(false);
    expect(removeWorktree(url, 'feat/a', root).removed).toBe(true);
    expect(git(['show-ref', '--verify', 'refs/heads/feat/a'], { cwd: primary.path }).status).toBe(
      0,
    );
  }, 60000);
});

describe('final placement regression', () => {
  it('distinguishes same-repository placement conflict from different-repository ambiguity', () => {
    const root = makeRoot('gwm-placement-');
    const { url } = createSourceRepo(root);
    const cloneDir = writeConfig(root);
    const primary = getRepo(url, undefined, root);
    const duplicate = join(cloneDir, 'duplicate');
    git(['clone', url, duplicate]);
    expect(() => resolveRepoRef('repo', root)).toThrowError(
      expect.objectContaining({
        code: 'REPO_PLACEMENT_CONFLICT',
        message: expect.stringContaining('--cwd'),
        details: expect.objectContaining({
          candidates: expect.arrayContaining([
            expect.objectContaining({ path: primary.path }),
            expect.objectContaining({ path: duplicate }),
          ]),
        }),
      }),
    );
    expect(getRepo(url, undefined, root)).toMatchObject({ path: primary.path, created: false });
    expect(resolveRepoRef(url, root)).toMatchObject({ primary: primary.path });
    const other = 'git@different.example:other/repo.git';
    writeFileSync(
      join(root, '.gwm-config.json'),
      JSON.stringify({ root: true, cloneDir, repos: { [other]: {} } }),
    );
    expect(() => resolveRepoRef('repo', root)).toThrowError(
      expect.objectContaining({ code: 'AMBIGUOUS_REPO_REF' }),
    );
  });
});

describe('cloned 身份校验', () => {
  it('嵌套 aliases 路径碰撞时只将 origin 匹配的仓库标记为 cloned', () => {
    const root = makeRoot('gwm-cloned-collision-');
    const cloneDir = join(root, 'managed');
    const actual = 'git@git.example.com:team/demo.git';
    const other = 'git@git.example.com:acme/team/demo.git';
    writeFileSync(
      join(root, '.gwm-config.json'),
      JSON.stringify({
        cloneDir,
        aliases: { 'git.example.com': '', 'git.example.com/acme': '' },
        repos: { [actual]: {}, [other]: {} },
      }),
    );
    const dir = join(cloneDir, 'team', 'demo');
    mkdirSync(dir, { recursive: true });
    git(['init', '-b', 'main'], { cwd: dir });
    git(['remote', 'add', 'origin', actual], { cwd: dir });
    const config = loadConfig(root);
    expect(repoPathInfo(actual, undefined, root).cloned).toBe(true);
    expect(repoLocalPlacement(actual, config).cloned).toBe(true);
    expect(repoPathInfo(other, undefined, root).cloned).toBe(false);
    expect(repoLocalPlacement(other, config).cloned).toBe(false);
    git(['remote', 'remove', 'origin'], { cwd: dir });
    expect(repoPathInfo(actual, undefined, root).cloned).toBe(false);
    expect(repoLocalPlacement(actual, config).cloned).toBe(false);
  });

  it('目标只是父仓库的子目录时，即使 origin 匹配也不能标记为 cloned', () => {
    const root = makeRoot('gwm-cloned-parent-');
    const cloneDir = writeConfig(root);
    const url = 'git@example.com:owner/repo.git';
    mkdirSync(join(cloneDir, 'example.com', 'owner', 'repo'), { recursive: true });
    git(['init', '-b', 'main'], { cwd: root });
    git(['remote', 'add', 'origin', url], { cwd: root });
    expect(repoPathInfo(url, undefined, root).cloned).toBe(false);
    expect(repoLocalPlacement(url, loadConfig(root)).cloned).toBe(false);
  });
});

describe('listRepos', () => {
  it('扁平化（空串 alias）仓库仍被 list 识别，身份来自 remote', () => {
    const root = makeRoot('gwm-list-flat-');
    const cloneDir = join(root, 'managed');
    writeFileSync(
      join(root, '.gwm-config.json'),
      JSON.stringify({ cloneDir, aliases: { 'git.example.com': '' } }),
    );
    const repoPath = join(cloneDir, 'owner', 'repo');
    const remote = 'git@git.example.com:owner/repo.git';
    mkdirSync(repoPath, { recursive: true });
    git(['init', '-b', 'main'], { cwd: repoPath });
    git(['remote', 'add', 'origin', remote], { cwd: repoPath });

    const repos = listRepos(root);
    const found = repos.find(repo => repo.remote === remote);
    expect(found).toBeDefined();
    expect(found?.host).toBe('git.example.com');
    expect(found?.owner).toBe('owner');
    expect(found?.repo).toBe('repo');
  });

  it('host/owner 组空串 alias 的仓库直接位于 cloneDir 下，仍被 list 识别', () => {
    const root = makeRoot('gwm-list-group-flat-');
    const cloneDir = join(root, 'managed');
    writeFileSync(
      join(root, '.gwm-config.json'),
      JSON.stringify({ cloneDir, aliases: { 'git.example.com/acme': '' } }),
    );
    const repoPath = join(cloneDir, 'workspace');
    const remote = 'git@git.example.com:acme/workspace.git';
    mkdirSync(repoPath, { recursive: true });
    git(['init', '-b', 'main'], { cwd: repoPath });
    git(['remote', 'add', 'origin', remote], { cwd: repoPath });

    const repos = listRepos(root);
    const found = repos.find(repo => repo.remote === remote);
    expect(found).toBeDefined();
    expect(found).toMatchObject({
      host: 'git.example.com',
      owner: 'acme',
      repo: 'workspace',
      path: repoPath,
    });
  });

  it('cloneDir 本身是 git 仓库时仍继续扫描子目录', () => {
    const root = makeRoot('gwm-list-root-repo-');
    const cloneDir = join(root, 'managed');
    mkdirSync(cloneDir, { recursive: true });
    const rootRemote = 'git@git.example.com:yinhangfeng/workspace.git';
    git(['init', '-b', 'main'], { cwd: cloneDir });
    git(['remote', 'add', 'origin', rootRemote], { cwd: cloneDir });

    const childPath = join(cloneDir, 'git.example.com', 'acme', 'workspace');
    const childRemote = 'git@git.example.com:acme/workspace.git';
    mkdirSync(childPath, { recursive: true });
    git(['init', '-b', 'main'], { cwd: childPath });
    git(['remote', 'add', 'origin', childRemote], { cwd: childPath });

    writeFileSync(join(root, '.gwm-config.json'), JSON.stringify({ cloneDir }));

    const repos = listRepos(root);
    expect(repos.some(repo => repo.remote === childRemote)).toBe(true);
    expect(repos.some(repo => repo.remote === rootRemote)).toBe(true);
  });

  it('无 origin 的两段路径回退解析时不丢条目', () => {
    const root = makeRoot('gwm-list-flat-no-origin-');
    const cloneDir = join(root, 'managed');
    writeFileSync(join(root, '.gwm-config.json'), JSON.stringify({ cloneDir }));
    const repoPath = join(cloneDir, 'owner', 'repo');
    mkdirSync(repoPath, { recursive: true });
    git(['init', '-b', 'main'], { cwd: repoPath });

    const repos = listRepos(root);
    const found = repos.find(repo => repo.path === repoPath);
    expect(found).toMatchObject({
      host: '',
      owner: 'owner',
      repo: 'repo',
      remote: undefined,
    });
  });

  it('列出 standard 与 grouped 两种受管仓库，不把普通冲突目录当作受管仓库', () => {
    const root = makeRoot('gwm-list-new-');
    const { url } = createSourceRepo(root);
    const cloneDir = writeConfig(root);
    getRepo(url, undefined, root);

    const groupedRoot = makeRoot('gwm-list-grouped-');
    const { url: groupedUrl } = createSourceRepo(groupedRoot);
    writeFileSync(
      join(groupedRoot, '.gwm-config.json'),
      JSON.stringify({ cloneDir, defaultCloneMode: 'grouped' }),
    );
    getRepo(groupedUrl, undefined, groupedRoot);

    mkdirSync(join(cloneDir, 'x', 'owner', 'not-managed', '.git'), { recursive: true });

    const repos = listRepos(root);
    expect(repos.map(repo => repo.cloneMode).sort()).toEqual(['grouped', 'standard']);
    expect(repos.some(repo => repo.repo === 'not-managed')).toBe(false);

    const standardRepo = repos.find(repo => repo.cloneMode === 'standard');
    const groupedRepo = repos.find(repo => repo.cloneMode === 'grouped');
    // list 需自带 remote，才能把结果直接回喂 get/status/update。
    expect(standardRepo?.remote).toBe(url);
    expect(groupedRepo?.remote).toBe(groupedUrl);
    // primary 指向真正的 Git 工作目录：standard 等于 path，grouped 位于 @main。
    expect(standardRepo?.primary).toBe(standardRepo?.path);
    expect(groupedRepo?.primary).toBe(join(groupedRepo!.path, '@main'));
  });

  it('linked worktree 是扫描边界：内部嵌套仓库不算受管仓库', () => {
    const root = makeRoot('gwm-list-linked-');
    const { url } = createSourceRepo(root);
    writeConfig(root);
    const primary = getRepo(url, undefined, root);
    const worktree = getRepo(url, 'task', root, { from: 'main' });

    const nested = join(worktree.path, 'docs', 'fixture-repo');
    mkdirSync(nested, { recursive: true });
    git(['init', '-b', 'main'], { cwd: nested });
    git(['remote', 'add', 'origin', 'git@git.example.com:fixture/fixture-repo.git'], {
      cwd: nested,
    });

    const repos = listRepos(root);
    expect(repos.some(repo => repo.path === nested)).toBe(false);
    // linked worktree 本身不是 primary，也不作为受管仓库返回。
    expect(repos.some(repo => repo.path === worktree.path)).toBe(false);
    expect(repos.some(repo => repo.path === primary.path)).toBe(true);
  });

  it('bare 仓库不是受管仓库，也不下钻其内部', () => {
    const root = makeRoot('gwm-list-bare-');
    const cloneDir = writeConfig(root);
    const bare = join(cloneDir, 'git.example.com', 'owner', 'bare.git');
    mkdirSync(bare, { recursive: true });
    git(['init', '--bare', '-b', 'main'], { cwd: bare });

    const nested = join(bare, 'nested-repo');
    mkdirSync(nested, { recursive: true });
    git(['init', '-b', 'main'], { cwd: nested });

    const repos = listRepos(root);
    expect(repos.some(repo => repo.path === bare)).toBe(false);
    expect(repos.some(repo => repo.path === nested)).toBe(false);
  });

  it('origin 与布局路径不一致的 checkout 不算受管仓库', () => {
    const root = makeRoot('gwm-list-placement-');
    const cloneDir = writeConfig(root);
    const stray = join(cloneDir, 'scratch', 'repo');
    mkdirSync(stray, { recursive: true });
    git(['init', '-b', 'main'], { cwd: stray });
    git(['remote', 'add', 'origin', 'git@git.example.com:owner/repo.git'], { cwd: stray });

    const repos = listRepos(root);
    expect(repos.some(repo => repo.path === stray)).toBe(false);
  });
});

describe('仓库布局校验', () => {
  it('目标路径已是文件时拒绝初始化', () => {
    const root = makeRoot('gwm-layout-file-');
    const repoRoot = join(root, 'file-target');
    writeFileSync(repoRoot, 'not a directory');

    expect(() => isInitialized(resolution(repoRoot))).toThrow(/不是目录/);
  });

  it('目标目录非空但不是普通 Git 主仓库时拒绝接管', () => {
    const root = makeRoot('gwm-layout-non-git-');
    const repoRoot = join(root, 'non-git');
    mkdirSync(repoRoot, { recursive: true });
    writeFileSync(join(repoRoot, 'README.md'), '# existing files');

    expect(() => isInitialized(resolution(repoRoot))).toThrowError(
      expect.objectContaining({ code: 'LAYOUT_INVALID' }),
    );
  });

  it('分支 worktree 目标路径存在但未注册时拒绝复用', () => {
    const root = makeRoot('gwm-layout-unregistered-');
    const { url } = createSourceRepo(root);
    writeConfig(root);
    const primary = getRepo(url, undefined, root);
    const repoRoot = primary.repoRoot;
    mkdirSync(`${repoRoot}@release`);

    expect(() => worktreeExists(resolution(repoRoot), 'release')).toThrowError(
      expect.objectContaining({ code: 'WORKTREE_UNREGISTERED' }),
    );
  });
});

describe('getRepo / repoPathInfo', () => {
  it('首次 get 默认 clone 到 standard primary，不写内部 .gwm-config.json', () => {
    const root = makeRoot('gwm-get-standard-');
    const { url } = createSourceRepo(root);
    writeConfig(root);

    const result = getRepo(url, undefined, root);

    expect(result.checkoutKind).toBe('primary');
    expect(result.cloneMode).toBe('standard');
    expect(existsSync(join(result.path, '.git'))).toBe(true);
    expect(existsSync(join(result.path, '.gwm-config.json'))).toBe(false);
  });

  it('请求不同分支时创建 branch worktree，不自动切换 primary', () => {
    const root = makeRoot('gwm-get-branch-');
    const { url } = createSourceRepo(root);
    writeConfig(root);
    const primary = getRepo(url, undefined, root);

    const branch = getRepo(url, 'release', root);

    expect(branch.checkoutKind).toBe('branch');
    expect(branch.path).toBe(`${primary.repoRoot}@release`);
    expect(git(['branch', '--show-current'], { cwd: primary.path }).stdout).toBe('main');
    expect(git(['branch', '--show-current'], { cwd: branch.path }).stdout).toBe('release');
  });

  it('branch worktree 支持从已有分支切出新分支', () => {
    const root = makeRoot('gwm-get-branch-from-');
    const { url } = createSourceRepo(root);
    writeConfig(root);
    const primary = getRepo(url, undefined, root);

    const branch = getRepo(url, 'feat/from-release', root, { from: 'release' });

    expect(branch.checkoutKind).toBe('branch');
    expect(branch.branch).toBe('feat/from-release');
    expect(branch.path).toBe(`${primary.repoRoot}@feat__from-release`);
    expect(git(['branch', '--show-current'], { cwd: branch.path }).stdout).toBe(
      'feat/from-release',
    );
    expect(existsSync(join(branch.path, 'RELEASE.md'))).toBe(true);
    expect(git(['branch', '--show-current'], { cwd: primary.path }).stdout).toBe('main');
  });

  it('branch worktree 的 --from 接受 Git start point，包括非 origin 远端跟踪分支', () => {
    const root = makeRoot('gwm-get-branch-from-upstream-');
    const { url } = createSourceRepo(root);
    const { upstreamUrl } = createAlternateRemote(root);
    writeConfig(root);
    const primary = getRepo(url, undefined, root);
    git(['remote', 'add', 'upstream', upstreamUrl], { cwd: primary.path });

    const branch = getRepo(url, 'uceclaw-main', root, { from: 'upstream/main' });

    expect(branch.checkoutKind).toBe('branch');
    expect(branch.branch).toBe('uceclaw-main');
    expect(git(['branch', '--show-current'], { cwd: branch.path }).stdout).toBe('uceclaw-main');
    expect(existsSync(join(branch.path, 'UPSTREAM.md'))).toBe(true);
  });

  it('slot worktree 支持从已有分支切出指定新分支', () => {
    const root = makeRoot('gwm-get-slot-from-');
    const { url } = createSourceRepo(root);
    writeConfig(root);

    const slot = getRepo(url, 'feat/slot-from-release', root, {
      slot: 'task',
      from: 'release',
    });

    expect(slot.checkoutKind).toBe('slot');
    expect(slot.slot).toBe('task');
    expect(slot.branch).toBe('feat/slot-from-release');
    expect(git(['branch', '--show-current'], { cwd: slot.path }).stdout).toBe(
      'feat/slot-from-release',
    );
    expect(existsSync(join(slot.path, 'RELEASE.md'))).toBe(true);
  });

  it('branch worktree 已存在时使用 --from 不静默复用旧分支', () => {
    const root = makeRoot('gwm-get-branch-from-existing-');
    const { url } = createSourceRepo(root);
    writeConfig(root);
    getRepo(url, 'release', root);

    expect(() => getRepo(url, 'release', root, { from: 'main' })).toThrowError(
      expect.objectContaining({ code: 'BRANCH_ALREADY_EXISTS' }),
    );
  });

  it('请求的分支已被 primary 占用时报 BRANCH_ALREADY_CHECKED_OUT，不静默降级', () => {
    const root = makeRoot('gwm-get-held-');
    const { url } = createSourceRepo(root);
    writeConfig(root);
    // primary clone 后停在 main；再请求 main 的 branch worktree 必然与 primary 冲突。
    getRepo(url, undefined, root);

    expect(() => getRepo(url, 'main', root)).toThrowError(
      expect.objectContaining({ code: 'BRANCH_ALREADY_CHECKED_OUT' }),
    );
  });

  it('请求的分支已被 slot worktree 占用时报 BRANCH_ALREADY_CHECKED_OUT，而非 git 原始错误', () => {
    const root = makeRoot('gwm-get-held-slot-');
    const { url } = createSourceRepo(root);
    writeConfig(root);
    getRepo(url, undefined, root); // primary 停在 main
    // 让 slot 停在 release 分支，占用它。
    getRepo(url, 'release', root, { slot: 'task' });

    let caught: unknown;
    try {
      getRepo(url, 'release', root);
    } catch (error) {
      caught = error;
    }
    expect(caught).toEqual(expect.objectContaining({ code: 'BRANCH_ALREADY_CHECKED_OUT' }));
    expect((caught as { details: { heldBy: string } }).details.heldBy).toBe('worktree');
  });

  it('slot 获取已有分支且该分支被其它 worktree 占用时直接失败并返回占用路径', () => {
    const root = makeRoot('gwm-slot-held-worktree-');
    const { url } = createSourceRepo(root);
    writeConfig(root);
    const branch = getRepo(url, 'release', root);

    let caught: unknown;
    try {
      getRepo(url, 'release', root, { slot: 'task' });
    } catch (error) {
      caught = error;
    }

    expect(caught).toEqual(expect.objectContaining({ code: 'BRANCH_ALREADY_CHECKED_OUT' }));
    expect(
      (caught as { details: { branch: string; heldBy: string; holder: string } }).details,
    ).toMatchObject({
      branch: 'release',
      heldBy: 'worktree',
      holder: branch.path,
    });
  });

  it('slot 获取已有分支且该分支被 primary 占用时直接失败并返回 primary 路径', () => {
    const root = makeRoot('gwm-slot-held-primary-');
    const { url } = createSourceRepo(root);
    writeConfig(root);
    const primary = getRepo(url, undefined, root);

    let caught: unknown;
    try {
      getRepo(url, 'main', root, { slot: 'task' });
    } catch (error) {
      caught = error;
    }

    expect(caught).toEqual(expect.objectContaining({ code: 'BRANCH_ALREADY_CHECKED_OUT' }));
    expect(
      (caught as { details: { branch: string; heldBy: string; holder: string } }).details,
    ).toMatchObject({
      branch: 'main',
      heldBy: 'primary',
      holder: primary.path,
    });
  });

  it('path 默认返回 primary，分支参数返回 branch worktree 路径', () => {
    const root = makeRoot('gwm-path-new-');
    const { url } = createSourceRepo(root);
    writeConfig(root);

    expect(repoPathInfo(url, undefined, root)).toMatchObject({ checkoutKind: 'primary' });
    expect(repoPathInfo(url, 'release', root)).toMatchObject({
      checkoutKind: 'branch',
      branch: 'release',
      path: expect.stringContaining('@release'),
    });
  });
});

describe('updateRepo 安全更新', () => {
  it('默认 fast-forward only：本地有未推送提交时拒绝 hard reset', () => {
    const root = makeRoot('gwm-update-ahead-');
    const { url } = createSourceRepo(root);
    writeConfig(root);
    const primary = getRepo(url, undefined, root);
    git(['config', 'user.name', 'gwm test'], { cwd: primary.path });
    git(['config', 'user.email', 'gwm-test@example.com'], { cwd: primary.path });
    writeFileSync(join(primary.path, 'LOCAL.md'), 'local commit\n');
    git(['add', 'LOCAL.md'], { cwd: primary.path });
    git(['commit', '-m', 'local ahead'], { cwd: primary.path });

    expect(() => updateRepo(url, undefined, root)).toThrowError(
      expect.objectContaining({
        code: 'UPDATE_NOT_FAST_FORWARD',
        details: expect.objectContaining({ ahead: 1, behind: 0 }),
      }),
    );
  });

  it('更新缺失的 branch worktree 时不隐式创建，而是提示先 get', () => {
    const root = makeRoot('gwm-update-missing-worktree-');
    const { url } = createSourceRepo(root);
    writeConfig(root);
    getRepo(url, undefined, root);

    expect(() => updateRepo(url, 'release', root)).toThrowError(
      expect.objectContaining({ code: 'WORKTREE_MISSING' }),
    );
  });

  it('branch worktree 按当前分支 upstream 更新，而不是固定 origin/同名分支', () => {
    const root = makeRoot('gwm-update-upstream-');
    const { url } = createSourceRepo(root);
    const { upstream, upstreamUrl } = createAlternateRemote(root);
    writeConfig(root);
    const primary = getRepo(url, undefined, root);
    git(['remote', 'add', 'upstream', upstreamUrl], { cwd: primary.path });
    const branch = getRepo(url, 'uceclaw-main', root, { from: 'upstream/main' });
    git(['branch', '--set-upstream-to', 'upstream/main'], { cwd: branch.path });

    writeFileSync(join(upstream, 'UPSTREAM.md'), 'upstream changed\n');
    git(['add', 'UPSTREAM.md'], { cwd: upstream });
    git(['commit', '-m', 'upstream change'], { cwd: upstream });

    const updated = updateRepo(url, 'uceclaw-main', root);

    expect(updated.branch).toBe('uceclaw-main');
    expect(updated.fastForward).toBe(true);
    expect(updated.behind).toBe(1);
    expect(existsSync(join(branch.path, 'UPSTREAM.md'))).toBe(true);
    expect(git(['show', 'HEAD:UPSTREAM.md'], { cwd: branch.path }).stdout).toBe('upstream changed');
  });
});

describe('worktree 与 slot 生命周期', () => {
  it('列出、切换 slot、删除 branch worktree', () => {
    const root = makeRoot('gwm-worktree-lifecycle-');
    const { url } = createSourceRepo(root);
    writeConfig(root);
    getRepo(url, undefined, root);
    const branch = getRepo(url, 'release', root);
    const slot = getRepo(url, 'feat/slot-base', root, { slot: 'task', from: 'main' });

    expect(listWorktrees(url, root).worktrees).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ checkoutKind: 'primary', branch: 'main' }),
        expect.objectContaining({ checkoutKind: 'branch', branch: 'release' }),
        expect.objectContaining({ checkoutKind: 'slot', slot: 'task', branch: 'feat/slot-base' }),
      ]),
    );

    const switched = switchSlotBranch(url, 'task', 'feat/switch-from-release', root, {
      from: 'release',
    });
    expect(switched).toMatchObject({
      checkoutKind: 'slot',
      slot: 'task',
      branch: 'feat/switch-from-release',
      previousBranch: 'feat/slot-base',
    });
    expect(existsSync(join(slot.path, 'RELEASE.md'))).toBe(true);

    const removed = removeWorktree(url, 'release', root);
    expect(removed).toMatchObject({
      checkoutKind: 'branch',
      branch: 'release',
      removed: true,
      path: branch.path,
    });
    expect(existsSync(branch.path)).toBe(false);
  });
});

describe('determineBranch', () => {
  it('显式分支优先于 preferredBranch', () => {
    expect(
      determineBranch('git@example.com:owner/repo.git', 'feature', {
        ...resolution('/tmp/repo'),
        preferredBranch: 'release',
      }),
    ).toBe('feature');
  });

  it('未传显式分支时使用 preferredBranch', () => {
    expect(
      determineBranch('git@example.com:owner/repo.git', undefined, {
        ...resolution('/tmp/repo'),
        preferredBranch: 'release',
      }),
    ).toBe('release');
  });
});

describe('Task 2 checkout safety', () => {
  it('initialization and all repository mutations honor child-process contention', () => {
    const root = makeRoot('gwm-repo-lock-');
    const { url } = createSourceRepo(root);
    writeConfig(root);
    const cli = fileURLToPath(new URL('../../dev-bin/gwm-src.mjs', import.meta.url));
    const run = (args: string[]) =>
      spawnSync(process.execPath, [cli, ...args, '--json'], {
        cwd: root,
        env: process.env,
        encoding: 'utf8',
      });
    const path = repoPathInfo(url, undefined, root).path;
    withOperationLock(path, () => {
      expect(JSON.parse(run(['get', url]).stdout).error.code).toBe('RESOURCE_BUSY');
      expect(existsSync(path)).toBe(false);
    });
    const primary = getRepo(url, undefined, root);
    withOperationLock(commonGitDirectory(primary.path), () => {
      for (const args of [
        ['get', url, '--worktree', 'new', '--from', 'main'],
        ['update', url],
        ['fetch', url],
        ['status', url, '--refresh'],
        ['switch', url, '--slot', 'task', '--branch', 'new'],
        ['worktree', 'remove', url, '--worktree', 'release'],
        ['worktree', 'prune', url],
      ]) {
        expect(JSON.parse(run(args).stdout).error.code).toBe('RESOURCE_BUSY');
      }
      expect(git(['branch', '--show-current'], { cwd: primary.path }).stdout).toBe('main');
    });
  });
  it('concurrent --from creators never reset a same-name branch', async () => {
    const root = makeRoot('gwm-concurrent-create-');
    const { url } = createSourceRepo(root);
    writeConfig(root);
    const primary = getRepo(url, undefined, root);
    const cli = fileURLToPath(new URL('../../dev-bin/gwm-src.mjs', import.meta.url));
    const run = (from: string) =>
      new Promise<{ status: number | null; data: { ok: boolean; error?: { code: string } } }>(
        (resolve, reject) => {
          const child = spawn(
            process.execPath,
            [cli, 'get', url, '--worktree', 'new', '--from', from, '--json'],
            { cwd: root, env: process.env },
          );
          let output = '';
          child.stdout.on('data', chunk => {
            output += chunk;
          });
          child.on('error', reject);
          child.on('close', status => {
            try {
              resolve({ status, data: JSON.parse(output) });
            } catch (error) {
              reject(error);
            }
          });
        },
      );
    const results = await Promise.all([run('main'), run('release')]);
    expect(results.filter(result => result.status === 0)).toHaveLength(1);
    const failed = results.find(result => result.status !== 0)!;
    expect(['RESOURCE_BUSY', 'BRANCH_ALREADY_EXISTS']).toContain(failed.data.error?.code);
    const winningFrom = results[0].status === 0 ? 'main' : 'release';
    expect(git(['rev-parse', 'new'], { cwd: primary.path }).stdout).toBe(
      git(['rev-parse', `origin/${winningFrom}`], { cwd: primary.path }).stdout,
    );
  });
  it('concurrent removers remove only the intended checkout and keep its branch ref', async () => {
    const root = makeRoot('gwm-concurrent-remove-');
    const { url } = createSourceRepo(root);
    writeConfig(root);
    const checkout = getRepo(url, 'release', root);
    const cli = fileURLToPath(new URL('../../dev-bin/gwm-src.mjs', import.meta.url));
    const run = () =>
      new Promise<{ ok: boolean; error?: { code: string } }>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [cli, 'worktree', 'remove', url, '--worktree', 'release', '--json'],
          { cwd: root, env: process.env },
        );
        let output = '';
        child.stdout.on('data', chunk => {
          output += chunk;
        });
        child.on('error', reject);
        child.on('close', () => {
          try {
            resolve(JSON.parse(output));
          } catch (error) {
            reject(error);
          }
        });
      });
    const results = await Promise.all([run(), run()]);
    expect(results.filter(result => result.ok)).toHaveLength(1);
    expect(['RESOURCE_BUSY', 'WORKTREE_MISSING']).toContain(
      results.find(result => !result.ok)?.error?.code,
    );
    expect(existsSync(checkout.path)).toBe(false);
    expect(
      git(['show-ref', '--verify', 'refs/heads/release'], { cwd: checkout.primary }).status,
    ).toBe(0);
    expect(git(['branch', '--show-current'], { cwd: checkout.primary }).stdout).toBe('main');
  });
  it('a successor checkout at the same path cannot inherit stale identity', () => {
    const root = makeRoot('gwm-successor-');
    const { url } = createSourceRepo(root);
    writeConfig(root);
    const checkout = getRepo(url, 'base', root, { slot: 'task', from: 'main' });
    git(['worktree', 'remove', checkout.path], { cwd: checkout.primary });
    git(['worktree', 'add', checkout.path, 'base'], { cwd: checkout.primary });
    expect(repoPathInfo(url, undefined, root, { slot: 'task' }).cloned).toBe(false);
    expect(doctorRepo(url, undefined, root, { slot: 'task' })).toMatchObject({
      healthy: false,
      status: { branch: 'base', issues: [expect.objectContaining({ code: 'PATH_COLLISION' })] },
    });
    expect(() => removeWorktree(url, undefined, root, { slot: 'task', force: true })).toThrowError(
      expect.objectContaining({ code: 'PATH_COLLISION' }),
    );
    expect(existsSync(join(checkout.path, 'README.md'))).toBe(true);
  });
  it('changing encoding never adopts an unrecorded legacy branch as a slot', () => {
    const root = makeRoot('gwm-encoding-old-');
    const { url } = createSourceRepo(root);
    writeConfig(root);
    const primary = getRepo(url, undefined, root);
    const path = `${primary.path}@@task`;
    git(['worktree', 'add', '-b', '@task', path, 'main'], { cwd: primary.path });
    writeFileSync(
      join(root, '.gwm-config.json'),
      JSON.stringify({ root: true, cloneDir: 'managed', worktreeEncoding: 'escaped' }),
    );
    expect(() => removeWorktree(url, undefined, root, { slot: 'task', force: true })).toThrowError(
      expect.objectContaining({ code: 'PATH_COLLISION' }),
    );
    expect(existsSync(path)).toBe(true);
  });
  it('escaped configured lifecycle separates branch/slot and literal underscores', () => {
    const root = makeRoot('gwm-escaped-');
    const { url } = createSourceRepo(root);
    writeFileSync(
      join(root, '.gwm-config.json'),
      JSON.stringify({ root: true, cloneDir: 'managed', worktreeEncoding: 'escaped' }),
    );
    const slash = getRepo(url, 'feat/a', root, { from: 'main' });
    const literal = getRepo(url, 'feat__a', root, { from: 'main' });
    const branch = getRepo(url, '@task', root, { from: 'main' });
    const slot = getRepo(url, 'base', root, { slot: 'task', from: 'main' });
    expect(slash.path).toContain('feat%2Fa');
    expect(literal.path).not.toBe(slash.path);
    expect(branch.path).not.toBe(slot.path);
    expect(listWorktrees(url, root).worktrees).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: branch.path, checkoutKind: 'branch' }),
        expect.objectContaining({ path: slot.path, slot: 'task', checkoutKind: 'slot' }),
      ]),
    );
    expect(removeWorktree(url, '@task', root).removed).toBe(true);
    expect(existsSync(slot.path)).toBe(true);
  });
  it.each(['standard', 'grouped'] as const)(
    'legacy refuses wrong kind and colliding name in %s',
    mode => {
      const root = makeRoot('gwm-identity-');
      const { url } = createSourceRepo(root);
      writeConfig(root, mode);
      const branch = getRepo(url, '@task', root, { from: 'main' });
      for (const force of [false, true]) {
        expect(() => removeWorktree(url, undefined, root, { slot: 'task', force })).toThrowError(
          expect.objectContaining({ code: 'PATH_COLLISION' }),
        );
      }
      expect(() => getRepo(url, undefined, root, { slot: 'task' })).toThrowError(
        expect.objectContaining({ code: 'PATH_COLLISION' }),
      );
      expect(existsSync(branch.path)).toBe(true);
      const slash = getRepo(url, 'feat/a', root, { from: 'main' });
      expect(() => removeWorktree(url, 'feat__a', root, { force: true })).toThrowError(
        expect.objectContaining({ code: 'PATH_COLLISION' }),
      );
      expect(existsSync(slash.path)).toBe(true);
    },
  );
  it('refuses branch mismatch without metadata, preserving checkout files', () => {
    const root = makeRoot('gwm-old-identity-');
    const { url } = createSourceRepo(root);
    writeConfig(root);
    const primary = getRepo(url, undefined, root);
    const path = `${primary.path}@release`;
    git(['worktree', 'add', '-b', 'other', path, 'main'], { cwd: primary.path });
    expect(() => removeWorktree(url, 'release', root, { force: true })).toThrowError(
      expect.objectContaining({ code: 'BRANCH_MISMATCH' }),
    );
    expect(existsSync(join(path, 'README.md'))).toBe(true);
    expect(git(['branch', '--show-current'], { cwd: path }).stdout).toBe('other');
  });
  it('force switch discards tracked edits but retains untracked files', () => {
    const root = makeRoot('gwm-force-switch-');
    const { url } = createSourceRepo(root);
    writeConfig(root);
    const slot = getRepo(url, 'base', root, { slot: 'task', from: 'main' });
    writeFileSync(join(slot.path, 'README.md'), 'dirty');
    writeFileSync(join(slot.path, 'keep.txt'), 'untracked');
    expect(() => switchSlotBranch(url, 'task', 'new', root, { from: 'release' })).toThrowError(
      expect.objectContaining({ code: 'WORKTREE_DIRTY' }),
    );
    expect(readFileSync(join(slot.path, 'README.md'), 'utf8')).toBe('dirty');
    switchSlotBranch(url, 'task', 'new', root, { from: 'release', force: true });
    expect(readFileSync(join(slot.path, 'README.md'), 'utf8')).toBe('# repo\n');
    expect(readFileSync(join(slot.path, 'keep.txt'), 'utf8')).toBe('untracked');
  });
  it('force switch untracked conflict fails with HEAD and files preserved', () => {
    const root = makeRoot('gwm-force-conflict-');
    const { url } = createSourceRepo(root);
    writeConfig(root);
    const slot = getRepo(url, 'base', root, { slot: 'task', from: 'main' });
    writeFileSync(join(slot.path, 'RELEASE.md'), 'keep');
    writeFileSync(join(slot.path, 'README.md'), 'tracked keep');
    const head = git(['rev-parse', 'HEAD'], { cwd: slot.path }).stdout;
    expect(() =>
      switchSlotBranch(url, 'task', 'new', root, { from: 'release', force: true }),
    ).toThrowError(expect.objectContaining({ code: 'GIT_FAILED' }));
    expect(git(['rev-parse', 'HEAD'], { cwd: slot.path }).stdout).toBe(head);
    expect(git(['branch', '--show-current'], { cwd: slot.path }).stdout).toBe('base');
    expect(readFileSync(join(slot.path, 'RELEASE.md'), 'utf8')).toBe('keep');
    expect(readFileSync(join(slot.path, 'README.md'), 'utf8')).toBe('tracked keep');
  });
  it.each([
    { force: false, from: undefined },
    { force: true, from: undefined },
    { force: false, from: 'release' },
    { force: true, from: 'release' },
  ])('protects ignored-only collision with switch options %j', options => {
    const root = makeRoot('gwm-ignored-conflict-');
    const { url } = createSourceRepo(root);
    writeConfig(root);
    const slot = getRepo(url, 'base', root, { slot: 'task', from: 'main' });
    const exclude = git(['rev-parse', '--git-path', 'info/exclude'], { cwd: slot.path }).stdout;
    writeFileSync(exclude, 'RELEASE.md\n');
    writeFileSync(join(slot.path, 'RELEASE.md'), 'ignored keep');
    expect(git(['status', '--porcelain'], { cwd: slot.path }).stdout).toBe('');
    const head = git(['rev-parse', 'HEAD'], { cwd: slot.path }).stdout;
    expect(() =>
      switchSlotBranch(url, 'task', options.from ? 'new' : 'release', root, options),
    ).toThrowError(expect.objectContaining({ code: 'GIT_FAILED' }));
    expect(git(['rev-parse', 'HEAD'], { cwd: slot.path }).stdout).toBe(head);
    expect(git(['branch', '--show-current'], { cwd: slot.path }).stdout).toBe('base');
    expect(readFileSync(join(slot.path, 'RELEASE.md'), 'utf8')).toBe('ignored keep');
    expect(
      git(['show-ref', '--verify', '--quiet', 'refs/heads/new'], {
        cwd: slot.path,
        allowFail: true,
      }).status,
    ).toBe(1);
  });
  it('force switch leading-space NUL paths preserves staged and working edits on collision', () => {
    const root = makeRoot('gwm-space-conflict-');
    const { source, url } = createSourceRepo(root);
    git(['checkout', 'release'], { cwd: source });
    writeFileSync(join(source, ' conflict.txt'), 'target');
    git(['add', ' conflict.txt'], { cwd: source });
    git(['commit', '-m', 'space filename'], { cwd: source });
    git(['checkout', 'main'], { cwd: source });
    writeConfig(root);
    const slot = getRepo(url, 'base', root, { slot: 'task', from: 'main' });
    writeFileSync(join(slot.path, 'README.md'), 'staged keep');
    git(['add', 'README.md'], { cwd: slot.path });
    writeFileSync(join(slot.path, 'README.md'), 'working keep');
    writeFileSync(join(slot.path, ' aaa.txt'), 'aaa keep');
    writeFileSync(join(slot.path, ' conflict.txt'), 'conflict keep');
    const head = git(['rev-parse', 'HEAD'], { cwd: slot.path }).stdout;
    expect(() =>
      switchSlotBranch(url, 'task', 'new', root, { from: 'release', force: true }),
    ).toThrowError(expect.objectContaining({ code: 'GIT_FAILED' }));
    expect(git(['rev-parse', 'HEAD'], { cwd: slot.path }).stdout).toBe(head);
    expect(git(['branch', '--show-current'], { cwd: slot.path }).stdout).toBe('base');
    expect(readFileSync(join(slot.path, 'README.md'), 'utf8')).toBe('working keep');
    expect(git(['show', ':README.md'], { cwd: slot.path }).stdout).toBe('staged keep');
    expect(readFileSync(join(slot.path, ' aaa.txt'), 'utf8')).toBe('aaa keep');
    expect(readFileSync(join(slot.path, ' conflict.txt'), 'utf8')).toBe('conflict keep');
    expect(
      git(['show-ref', '--verify', '--quiet', 'refs/heads/new'], {
        cwd: slot.path,
        allowFail: true,
      }).status,
    ).toBe(1);
  }, 60000);
  it('protects detached unique commits on remove and stale prune, with dry-run candidates', () => {
    const root = makeRoot('gwm-detached-');
    const { url } = createSourceRepo(root);
    writeConfig(root);
    const slot = getRepo(url, 'base', root, { slot: 'task', from: 'main' });
    git(['checkout', '--detach'], { cwd: slot.path });
    git(
      [
        '-c',
        'user.name=test',
        '-c',
        'user.email=test@example.com',
        'commit',
        '--allow-empty',
        '-m',
        'detached',
      ],
      { cwd: slot.path },
    );
    const head = git(['rev-parse', 'HEAD'], { cwd: slot.path }).stdout;
    expect(() => removeWorktree(url, undefined, root, { slot: 'task' })).toThrowError(
      expect.objectContaining({ code: 'DETACHED_HEAD_UNPROTECTED' }),
    );
    expect(git(['rev-parse', 'HEAD'], { cwd: slot.path }).stdout).toBe(head);
    rmSync(slot.path, { recursive: true, force: true });
    expect(pruneWorktrees(url, root, { dryRun: true }).candidates).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: slot.path, protected: false })]),
    );
    expect(() => pruneWorktrees(url, root)).toThrowError(
      expect.objectContaining({ code: 'DETACHED_HEAD_UNPROTECTED' }),
    );
    expect(listWorktrees(url, root).worktrees.some(item => item.path === slot.path)).toBe(true);
    expect(pruneWorktrees(url, root, { force: true }).pruned).toBe(true);
  });
});

describe('Task 3 acquisition and empty repositories', () => {
  it('rejects a tag-only preferred primary branch instead of silently cloning detached', () => {
    const root = makeRoot('gwm-preferred-tag-');
    const { source, url } = createSourceRepo(root);
    writeConfig(root);
    git(['tag', 'tag-only', 'main'], { cwd: source });
    expect(() => getRepo(url, undefined, root, { preferredBranch: 'tag-only' })).toThrowError(
      expect.objectContaining({ code: 'BRANCH_NOT_FOUND' }),
    );
  });
  it.each([false, true])(
    'does not substitute a same-name remote tag or stale tracking ref for a missing branch (slot=%s)',
    slot => {
      const root = makeRoot('gwm-strict-remote-branch-');
      const { source, url } = createSourceRepo(root);
      writeConfig(root);
      const primary = getRepo(url, undefined, root);
      git(['branch', '-D', 'release'], { cwd: source });
      git(['tag', 'release', 'main'], { cwd: source });
      expect(() => getRepo(url, 'release', root, slot ? { slot: 'agent' } : {})).toThrowError(
        expect.objectContaining({ code: 'GIT_FAILED' }),
      );
      expect(git(['branch', '--show-current'], { cwd: primary.path }).stdout).toBe('main');
    },
  );
  it('library get accepts a unique exact configured ref with --from', () => {
    const root = makeRoot('gwm-library-ref-');
    const { url } = createSourceRepo(root);
    writeFileSync(
      join(root, '.gwm-config.json'),
      JSON.stringify({ cloneDir: join(root, 'managed'), repos: { [url]: {} } }),
    );
    expect(getRepo('repo', 'task', root, { from: 'main' })).toMatchObject({ url, branch: 'task' });
  });
  it.each(['standard', 'grouped'] as const)(
    'clones and reuses empty bare remote in %s without creating commits',
    mode => {
      const root = makeRoot('gwm-empty-');
      writeConfig(root, mode);
      const source = join(root, 'source/owner/empty.git');
      git(['init', '--bare', '-b', 'trunk', source]);
      const url = pathToFileURL(source).href;
      const first = getRepo(url, undefined, root);
      expect(first).toMatchObject({
        empty: true,
        unborn: true,
        head: null,
        branch: 'trunk',
        created: true,
      });
      expect(getRepo(url, undefined, root)).toMatchObject({
        created: false,
        head: null,
        branch: 'trunk',
      });
      expect(getRepoStatus(url, undefined, root)).toMatchObject({
        empty: true,
        unborn: true,
        head: null,
        issues: [],
      });
      expect(getRepoStatus(url, 'task', root).issues).toEqual([
        expect.objectContaining({ code: 'EMPTY_REPOSITORY' }),
      ]);
      expect(repoPathInfo(url, undefined, root).cloned).toBe(true);
      expect(listRepos(root).some(repo => repo.remote === url)).toBe(true);
      expect(listWorktrees(url, root).worktrees).toEqual([
        expect.objectContaining({ branch: 'trunk' }),
      ]);
      expect(() => getRepo(url, 'task', root, { from: 'HEAD' })).toThrowError(
        expect.objectContaining({ code: 'EMPTY_REPOSITORY' }),
      );
      expect(() => getRepo(url, 'task', root, { slot: 'agent', from: 'HEAD' })).toThrowError(
        expect.objectContaining({ code: 'EMPTY_REPOSITORY' }),
      );
    },
  );

  it.each([
    { kind: 'primary', branch: undefined, options: {} },
    { kind: 'branch', branch: 'task', options: {} },
    { kind: 'slot', branch: undefined, options: { slot: 'agent' } },
  ])('empty $kind update rejects before checkout lookup or fetch', ({ branch, options }) => {
    const root = makeRoot('gwm-empty-update-');
    writeConfig(root);
    const source = join(root, 'source/owner/empty.git');
    git(['init', '--bare', '-b', 'trunk', source]);
    const url = pathToFileURL(source).href;
    const primary = getRepo(url, undefined, root);
    const target = repoPathInfo(url, branch, root, options).path;
    writeFileSync(join(primary.path, 'user.txt'), 'preserve me');
    // Keep origin identity valid while making any attempted fetch fail offline.
    const unavailableUrl = pathToFileURL(join(root, 'missing.git')).href;
    git(['config', `url.${unavailableUrl}.insteadOf`, url], { cwd: primary.path });
    expect(() => updateRepo(url, branch, root, options)).toThrowError(
      expect.objectContaining({
        code: 'EMPTY_REPOSITORY',
        message: expect.stringContaining('初始提交'),
      }),
    );
    expect(git(['symbolic-ref', 'HEAD'], { cwd: primary.path }).stdout).toBe('refs/heads/trunk');
    expect(git(['for-each-ref'], { cwd: primary.path }).stdout).toBe('');
    expect(
      git(['rev-parse', '--verify', 'HEAD'], { cwd: primary.path, allowFail: true }).status,
    ).not.toBe(0);
    expect(existsSync(join(primary.path, '.git', 'FETCH_HEAD'))).toBe(false);
    expect(readFileSync(join(primary.path, 'user.txt'), 'utf8')).toBe('preserve me');
    expect(listWorktrees(url, root).worktrees).toEqual([
      expect.objectContaining({ path: primary.path, branch: 'trunk' }),
    ]);
    if (branch || options.slot) expect(existsSync(target)).toBe(false);
  });

  it.each(['configured', 'explicit'] as const)(
    'invalid %s initial branch fails repeated gets without creating a checkout',
    preference => {
      const root = makeRoot('gwm-empty-invalid-preferred-');
      const cloneDir = writeConfig(root);
      const source = join(root, 'source/owner/empty.git');
      git(['init', '--bare', '-b', 'trunk', source]);
      const url = pathToFileURL(source).href;
      if (preference === 'configured') {
        writeFileSync(
          join(root, '.gwm-config.json'),
          JSON.stringify({ cloneDir, repos: { [url]: { preferredBranch: 'bad..branch' } } }),
        );
      }
      const primary = repoPathInfo(url, undefined, root).path;
      const attempts = [1, 2].map(() => {
        let failure: unknown;
        try {
          getRepo(
            url,
            undefined,
            root,
            preference === 'explicit' ? { preferredBranch: 'bad..branch' } : {},
          );
        } catch (error) {
          failure = error;
        }
        return { failure, checkoutExists: existsSync(primary) };
      });
      expect(attempts).toEqual([
        { failure: expect.objectContaining({ code: 'GIT_FAILED' }), checkoutExists: false },
        { failure: expect.objectContaining({ code: 'GIT_FAILED' }), checkoutExists: false },
      ]);
      expect(git(['symbolic-ref', 'HEAD'], { cwd: source }).stdout).toBe('refs/heads/trunk');
      expect(git(['for-each-ref'], { cwd: source }).stdout).toBe('');
    },
  );

  it('initial branch preference does not switch or refresh an existing checkout', () => {
    const root = makeRoot('gwm-existing-initial-preference-');
    const { source, url } = createSourceRepo(root);
    const cloneDir = writeConfig(root);
    const primary = getRepo(url, undefined, root);
    const head = git(['rev-parse', 'HEAD'], { cwd: primary.path }).stdout;
    writeFileSync(join(primary.path, 'README.md'), 'local edits');
    git(['commit', '--allow-empty', '-m', 'remote advance'], { cwd: source });
    writeFileSync(
      join(root, '.gwm-config.json'),
      JSON.stringify({ cloneDir, repos: { [url]: { preferredBranch: 'release' } } }),
    );
    expect(getRepo(url, undefined, root)).toMatchObject({
      created: false,
      branch: 'main',
      head,
      dirty: true,
    });
    expect(getRepo(url, undefined, root, { preferredBranch: 'release' })).toMatchObject({
      created: false,
      branch: 'main',
      head,
      dirty: true,
    });
    expect(git(['rev-parse', 'origin/main'], { cwd: primary.path }).stdout).toBe(head);
    expect(readFileSync(join(primary.path, 'README.md'), 'utf8')).toBe('local edits');
  });

  it('uses configured preferred initial unborn branch', () => {
    const root = makeRoot('gwm-empty-preferred-');
    writeConfig(root);
    const source = join(root, 'source/owner/empty.git');
    git(['init', '--bare', '-b', 'trunk', source]);
    const result = getRepo(pathToFileURL(source).href, undefined, root, {
      preferredBranch: 'preferred',
    });
    expect(result).toMatchObject({ branch: 'preferred', head: null, unborn: true });
  });

  it.each([false, true])(
    'reattaches an unpushed local branch without querying an unavailable origin (slot=%s)',
    slot => {
      const root = makeRoot('gwm-local-first-');
      const { source, url } = createSourceRepo(root);
      writeConfig(root);
      const first = getRepo(url, 'local/task', root, {
        from: 'main',
        ...(slot ? { slot: 'agent' } : {}),
      });
      git(['config', 'user.name', 'test'], { cwd: first.path });
      git(['config', 'user.email', 'test@example.com'], { cwd: first.path });
      writeFileSync(join(first.path, 'local.txt'), 'local');
      git(['add', '.'], { cwd: first.path });
      git(['commit', '-m', 'local'], { cwd: first.path });
      const oid = git(['rev-parse', 'HEAD'], { cwd: first.path }).stdout;
      removeWorktree(url, slot ? undefined : 'local/task', root, slot ? { slot: 'agent' } : {});
      // Remove only this test fixture; origin remains configured to its now-unavailable path.
      rmSync(source, { recursive: true, force: true });
      const attached = getRepo(url, 'local/task', root, slot ? { slot: 'agent' } : {});
      expect(git(['rev-parse', 'HEAD'], { cwd: attached.path }).stdout).toBe(oid);
      expect(attached).toMatchObject({ head: oid, empty: false, unborn: false });
    },
  );

  it('fetch updates remote refs without altering dirty files or HEAD', () => {
    const root = makeRoot('gwm-fetch-');
    const { source, url } = createSourceRepo(root);
    writeConfig(root);
    const first = getRepo(url, undefined, root);
    const oid = git(['rev-parse', 'HEAD'], { cwd: first.path }).stdout;
    writeFileSync(join(first.path, 'README.md'), 'dirty');
    writeFileSync(join(source, 'README.md'), 'remote');
    git(['add', '.'], { cwd: source });
    git(['commit', '-m', 'remote'], { cwd: source });
    fetchRepo(url, root);
    expect(git(['rev-parse', 'origin/main'], { cwd: first.path }).stdout).toBe(
      git(['rev-parse', 'HEAD'], { cwd: source }).stdout,
    );
    expect(git(['rev-parse', 'HEAD'], { cwd: first.path }).stdout).toBe(oid);
    expect(readFileSync(join(first.path, 'README.md'), 'utf8')).toBe('dirty');
    expect(getRepoStatus(url, undefined, root, { refresh: true })).toMatchObject({
      behind: 1,
      dirty: true,
      head: oid,
    });
  });

  it('does not hide failed remote queries behind a master fallback', () => {
    const root = makeRoot('gwm-query-failure-');
    writeConfig(root);
    const url = pathToFileURL(join(root, 'missing/owner/repo.git')).href;
    expect(() => determineBranch(url, undefined, resolution(root))).toThrowError(
      expect.objectContaining({ code: 'GIT_FAILED' }),
    );
    expect(() => getRepo(url, undefined, root)).toThrowError(
      expect.objectContaining({ code: 'GIT_FAILED' }),
    );
  });
});

/**
 * 构造引用数量很大的 bare 远端：用批量 update-ref 写入 MR 引用，
 * 让 `git ls-remote --symref <url>` 全量输出超过 spawnSync 默认 1 MiB。
 * 真实场景对应 acme/big-repo（31,877 个引用，ls-remote 约 2.1 MiB）。
 */
function createBigRefsRemote(root: string, count: number): { source: string; url: string } {
  const source = join(root, 'source', 'owner', 'repo');
  mkdirSync(source, { recursive: true });
  git(['init', '-b', 'main'], { cwd: source });
  git(['config', 'user.name', 'gwm test'], { cwd: source });
  git(['config', 'user.email', 'gwm-test@example.com'], { cwd: source });
  writeFileSync(join(source, 'README.md'), '# repo\n');
  git(['add', 'README.md'], { cwd: source });
  git(['commit', '-m', 'init'], { cwd: source });
  git(['checkout', '-b', 'release'], { cwd: source });
  writeFileSync(join(source, 'RELEASE.md'), 'release\n');
  git(['add', 'RELEASE.md'], { cwd: source });
  git(['commit', '-m', 'release'], { cwd: source });
  git(['checkout', 'main'], { cwd: source });

  const remote = join(root, 'source', 'owner', 'big.git');
  git(['clone', '--bare', source, remote]);
  const oid = git(['rev-parse', 'HEAD'], { cwd: source }).stdout;
  // Long unique path segments keep the ref COUNT low while the ls-remote output
  // still crosses 1 MiB. 18k short refs cost >220s on a slow CI runner purely in
  // per-ref file creation; ~4k long-named refs produce the same size in ~0.25s.
  const fillerLength = 200;
  const updates = Array.from({ length: count }, (_, index) => {
    const filler = Array.from({ length: fillerLength }, (_, offset) =>
      String.fromCharCode(97 + ((index * 7 + offset) % 26)),
    ).join('');
    return `update refs/merge-requests/${index}/${filler}/head ${oid}\n`;
  }).join('');
  const proc = spawnSync('git', ['update-ref', '--stdin'], {
    cwd: remote,
    input: updates,
    encoding: 'utf8',
  });
  expect(proc.status, proc.stderr).toBe(0);
  return { source: remote, url: pathToFileURL(remote).href };
}

/**
 * 读取 GIT_TRACE2_EVENT 文件里记录的 git 子进程 argv 列表。
 */
function tracedGitArgv(traceFile: string): string[][] {
  if (!existsSync(traceFile)) return [];
  return readFileSync(traceFile, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map(line => {
      try {
        return JSON.parse(line) as { event?: string; argv?: string[] };
      } catch {
        return {};
      }
    })
    .filter(item => item.event === 'start' && Array.isArray(item.argv))
    .map(item => item.argv!);
}

describe('Task 3 large remote reference sets', () => {
  it('acquires a primary from a remote whose ls-remote output exceeds 1 MiB', () => {
    const root = makeRoot('gwm-big-refs-');
    writeConfig(root);
    const { url } = createBigRefsRemote(root, 4000);
    // 全量 ls-remote 输出约 1.04 MiB（4000 refs），修复前必然 ENOBUFS 失败（fixture 用少量长名
    // ref 达到同样输出体积，避免 CI 上为 18k 个 ref 文件付出数百秒磁盘 IO）。
    expect(git(['ls-remote', '--symref', url]).stdout.length).toBeGreaterThan(1024 * 1024);

    const primary = getRepo(url, undefined, root);
    expect(primary).toMatchObject({
      url,
      branch: 'main',
      created: true,
      empty: false,
      unborn: false,
    });
    expect(git(['branch', '--show-current'], { cwd: primary.path }).stdout).toBe('main');
    // clone 默认只按 refs/heads/* 建立 remote-tracking 引用，不会把 1.8 万个 MR 引用搬进本地。
    const remoteRefs = git(['for-each-ref', '--format=%(refname)', 'refs/remotes'], {
      cwd: primary.path,
    })
      .stdout.split('\n')
      .filter(Boolean);
    expect(remoteRefs).toEqual(
      expect.arrayContaining(['refs/remotes/origin/main', 'refs/remotes/origin/release']),
    );
    expect(remoteRefs.filter(ref => ref.includes('merge-requests'))).toEqual([]);
  }, 60000);

  it('never issues an unfiltered ls-remote when acquiring a large-reference remote', () => {
    const root = makeRoot('gwm-big-refs-trace-');
    writeConfig(root);
    const { url } = createBigRefsRemote(root, 4000);
    const traceFile = join(root, 'trace2.json');
    const previous = process.env.GIT_TRACE2_EVENT;
    process.env.GIT_TRACE2_EVENT = traceFile;
    try {
      getRepo(url, undefined, root);
    } finally {
      if (previous === undefined) delete process.env.GIT_TRACE2_EVENT;
      else process.env.GIT_TRACE2_EVENT = previous;
    }

    const lsRemoteArgv = tracedGitArgv(traceFile).filter(argv => argv[1] === 'ls-remote');
    // 至少发生过一次探测，且每次 ls-remote 都必须带 refspec/pattern 过滤，
    // 不允许再出现「只给 url、拉全量引用」的调用。
    expect(lsRemoteArgv.length).toBeGreaterThan(0);
    for (const argv of lsRemoteArgv) {
      const positional = argv.slice(2).filter(part => !part.startsWith('-'));
      // positional = [url, ...patterns]；只有 url 说明是未过滤的全量查询。
      expect(positional.length).toBeGreaterThan(1);
    }
  });

  it('treats a remote with only non-branch/tag refs as empty, matching git clone', () => {
    const root = makeRoot('gwm-exotic-refs-');
    writeConfig(root);
    const source = join(root, 'source/owner/repo');
    mkdirSync(source, { recursive: true });
    git(['init', '-b', 'main'], { cwd: source });
    git(['config', 'user.name', 'gwm test'], { cwd: source });
    git(['config', 'user.email', 'gwm-test@example.com'], { cwd: source });
    writeFileSync(join(source, 'README.md'), '# repo\n');
    git(['add', 'README.md'], { cwd: source });
    git(['commit', '-m', 'init'], { cwd: source });

    const remote = join(root, 'source/owner/exotic.git');
    git(['clone', '--bare', source, remote]);
    const oid = git(['rev-parse', 'HEAD'], { cwd: source }).stdout;
    git(['update-ref', '-d', 'refs/heads/main'], { cwd: remote });
    git(['update-ref', 'refs/merge-requests/1/head', oid], { cwd: remote });
    const url = pathToFileURL(remote).href;

    // git clone 对这种远端同样只得到空仓库（会打印 empty repository 警告）。
    expect(getRepo(url, undefined, root)).toMatchObject({
      branch: 'main',
      created: true,
      empty: true,
      unborn: true,
      head: null,
    });
  });

  it('reports unborn-but-not-empty when HEAD points at a missing branch', () => {
    const root = makeRoot('gwm-head-ghost-');
    const { url } = createSourceRepo(root);
    writeConfig(root);
    const repo = getRepo(url, undefined, root);

    // HEAD 指向不存在的分支：`HEAD^{commit}` 失败，但 refs 里仍有提交。
    git(['symbolic-ref', 'HEAD', 'refs/heads/ghost'], { cwd: repo.primary });

    expect(getRepoStatus(url, undefined, root)).toMatchObject({
      head: null,
      unborn: true,
      empty: false,
    });
  });

  it('keeps detached-HEAD-only remotes cloning into a detached primary', () => {
    const root = makeRoot('gwm-head-only-');
    writeConfig(root);
    const source = join(root, 'source/owner/repo');
    mkdirSync(source, { recursive: true });
    git(['init', '-b', 'main'], { cwd: source });
    git(['config', 'user.name', 'gwm test'], { cwd: source });
    git(['config', 'user.email', 'gwm-test@example.com'], { cwd: source });
    writeFileSync(join(source, 'README.md'), '# repo\n');
    git(['add', 'README.md'], { cwd: source });
    git(['commit', '-m', 'init'], { cwd: source });
    const oid = git(['rev-parse', 'HEAD'], { cwd: source }).stdout;

    // 只有裸 HEAD、没有 heads/tags 的远端：git clone 会得到 detached HEAD。
    const remote = join(root, 'source/owner/head-only.git');
    git(['clone', '--bare', source, remote]);
    git(['update-ref', '-d', 'refs/heads/main'], { cwd: remote });
    git(['update-ref', '--no-deref', 'HEAD', oid], { cwd: remote });
    const url = pathToFileURL(remote).href;

    // 保持既有行为：clone 成 detached primary，branch 字段回退为 'HEAD'。
    expect(getRepo(url, undefined, root)).toMatchObject({
      branch: 'HEAD',
      created: true,
      empty: false,
      unborn: false,
      head: oid,
    });
  });
});

describe('remote branch pattern precision', () => {
  it('does not treat a suffix-overlapping branch as the requested remote branch', () => {
    const root = makeRoot('gwm-remote-pattern-');
    writeConfig(root);
    const { source, url } = createSourceRepo(root);
    // 远端只保留 `a/feat/x`，请求 `feat/x`：裸分支名 pattern 会后缀误匹配，
    // 完整 refname pattern 不会。
    git(['branch', '-D', 'release'], { cwd: source });
    git(['branch', 'a/feat/x', 'main'], { cwd: source });
    getRepo(url, undefined, root);
    expect(() => getRepo(url, 'feat/x', root)).toThrowError(
      expect.objectContaining({ code: 'GIT_FAILED' }),
    );
  });
});

describe('detached branch worktree 与孤儿身份元数据', () => {
  it('detach 后的 branch worktree 按名字可删除，HEAD 不再是合法选择器', () => {
    const root = makeRoot('gwm-detached-branch-');
    const { url } = createSourceRepo(root);
    writeConfig(root);
    const primary = getRepo(url, undefined, root);
    const branch = getRepo(url, 'feat/x', root, { from: 'main' });
    git(['checkout', '--detach'], { cwd: branch.path });

    // list 仍按 branch 归类，但明确标记 detached
    expect(
      listWorktrees(url, root).worktrees.find(item => item.path === branch.path),
    ).toMatchObject({ checkoutKind: 'branch', detached: true });

    // HEAD 不是选择器；按分支名仍能定位这棵树（身份由元数据证明）
    expect(() => removeWorktree(url, 'HEAD', root)).toThrowError(
      expect.objectContaining({ code: 'INVALID_ARGUMENT' }),
    );
    const removed = removeWorktree(url, 'feat/x', root);
    expect(removed).toMatchObject({
      checkoutKind: 'branch',
      branch: 'feat/x',
      path: branch.path,
      removed: true,
    });
    expect(existsSync(branch.path)).toBe(false);
    expect(readdirSync(join(commonGitDirectory(primary.path), 'gwm', 'checkouts'))).toEqual([]);
    expect(git(['show-ref', '--verify', 'refs/heads/feat/x'], { cwd: primary.path }).status).toBe(
      0,
    );
  });

  it('按路径删除不比对 HEAD 停在哪个分支，按名字仍报 BRANCH_MISMATCH', () => {
    const root = makeRoot('gwm-detached-branch-other-');
    const { url } = createSourceRepo(root);
    writeConfig(root);
    const primary = getRepo(url, undefined, root);
    const branch = getRepo(url, 'feat/x', root, { from: 'main' });
    git(['checkout', '-b', 'feat/other'], { cwd: branch.path });

    // 名字入口：目录挂在另一个真实分支上属于身份错位，force 也不放行
    expect(() => removeWorktree(url, 'feat/x', root)).toThrowError(
      expect.objectContaining({ code: 'BRANCH_MISMATCH' }),
    );
    expect(() => removeWorktree(url, 'feat/x', root, { force: true })).toThrowError(
      expect.objectContaining({ code: 'BRANCH_MISMATCH' }),
    );
    expect(existsSync(join(branch.path, 'README.md'))).toBe(true);

    // 路径入口：删除对象是目录本身，与 git worktree remove <path> 一致
    const removed = removeWorktree(url, undefined, root, { path: branch.path });
    expect(removed).toMatchObject({
      checkoutKind: 'branch',
      branch: 'feat/x',
      path: branch.path,
      removed: true,
    });
    expect(existsSync(branch.path)).toBe(false);
    expect(
      git(['show-ref', '--verify', '--quiet', 'refs/heads/feat/x'], {
        cwd: primary.path,
        allowFail: true,
      }).status,
    ).toBe(0);
    expect(
      git(['show-ref', '--verify', '--quiet', 'refs/heads/feat/other'], {
        cwd: primary.path,
        allowFail: true,
      }).status,
    ).toBe(0);
  });

  it('--path 拒绝未注册目录与无身份元数据的 checkout', () => {
    const root = makeRoot('gwm-remove-by-path-reject-');
    const { url } = createSourceRepo(root);
    const cloneDir = writeConfig(root);
    const primary = getRepo(url, undefined, root);

    const stray = join(cloneDir, 'stray');
    mkdirSync(stray);
    expect(() => removeWorktree(url, undefined, root, { path: stray })).toThrowError(
      expect.objectContaining({ code: 'PATH_COLLISION' }),
    );
    expect(existsSync(stray)).toBe(true);

    const legacy = `${primary.path}@feat__legacy`;
    git(['worktree', 'add', '-b', 'feat/legacy', legacy, 'main'], { cwd: primary.path });
    expect(() => removeWorktree(url, undefined, root, { path: legacy })).toThrowError(
      expect.objectContaining({ code: 'PATH_COLLISION' }),
    );
    expect(existsSync(join(legacy, 'README.md'))).toBe(true);

    // primary 本身不是可删除的 worktree，语义上属于参数错误而不是身份冲突。
    expect(() => removeWorktree(url, undefined, root, { path: primary.path })).toThrowError(
      expect.objectContaining({ code: 'INVALID_ARGUMENT' }),
    );
    expect(existsSync(join(primary.path, 'README.md'))).toBe(true);

    // 路径与名字是互斥选择器，同时给出即拒绝。
    const branch = getRepo(url, 'feat/pick-one', root, { from: 'main' }).path;
    expect(() => removeWorktree(url, 'feat/pick-one', root, { path: branch })).toThrowError(
      expect.objectContaining({ code: 'INVALID_ARGUMENT' }),
    );
    expect(existsSync(join(branch, 'README.md'))).toBe(true);
  });

  it('detached branch worktree 的游离提交不受 ref 保护时仍需 --force', () => {
    const root = makeRoot('gwm-detached-branch-unprotected-');
    const { url } = createSourceRepo(root);
    writeConfig(root);
    getRepo(url, undefined, root);
    const branch = getRepo(url, 'feat/x', root, { from: 'main' });
    git(['checkout', '--detach'], { cwd: branch.path });
    git(
      [
        '-c',
        'user.name=test',
        '-c',
        'user.email=test@example.com',
        'commit',
        '--allow-empty',
        '-m',
        'detached',
      ],
      { cwd: branch.path },
    );

    expect(() => removeWorktree(url, 'feat/x', root)).toThrowError(
      expect.objectContaining({ code: 'DETACHED_HEAD_UNPROTECTED' }),
    );
    expect(existsSync(join(branch.path, 'README.md'))).toBe(true);
    expect(removeWorktree(url, 'feat/x', root, { force: true }).removed).toBe(true);
    expect(existsSync(branch.path)).toBe(false);
  });

  it('prune 识别孤儿身份元数据：默认只报告，--purge-orphans 才删除', () => {
    const root = makeRoot('gwm-orphan-identity-');
    const { url } = createSourceRepo(root);
    writeConfig(root);
    const primary = getRepo(url, undefined, root);
    const branch = getRepo(url, 'feat/x', root, { from: 'main' });
    const metadataDir = join(commonGitDirectory(primary.path), 'gwm', 'checkouts');
    expect(readdirSync(metadataDir)).toHaveLength(1);

    // 绕开 gwm 删除，模拟用户手工 git worktree remove --force 后的残留
    git(['worktree', 'remove', '--force', branch.path], { cwd: primary.path });
    const orphan = expect.objectContaining({ path: branch.path, kind: 'branch', name: 'feat/x' });

    const preview = pruneWorktrees(url, root, { dryRun: true });
    expect(preview.orphanIdentities).toEqual([orphan]);
    expect(preview.purgedOrphans).toBe(false);
    expect(readdirSync(metadataDir)).toHaveLength(1);

    const reported = pruneWorktrees(url, root);
    expect(reported.orphanIdentities).toEqual([orphan]);
    expect(reported.purgedOrphans).toBe(false);
    expect(readdirSync(metadataDir)).toHaveLength(1);

    expect(() => pruneWorktrees(url, root, { dryRun: true, purgeOrphans: true })).toThrowError(
      expect.objectContaining({ code: 'INVALID_ARGUMENT' }),
    );

    const purged = pruneWorktrees(url, root, { purgeOrphans: true });
    expect(purged.purgedOrphans).toBe(true);
    expect(readdirSync(metadataDir)).toEqual([]);
    expect(pruneWorktrees(url, root, { dryRun: true }).orphanIdentities).toEqual([]);
    // 没有孤儿可删时 purgedOrphans 必须为 false，否则输出会把空跑标成已清理
    expect(pruneWorktrees(url, root, { purgeOrphans: true }).purgedOrphans).toBe(false);
  });

  it('slot 既有语义不变：切分支仍可删除，在册元数据不被孤儿清理误删', () => {
    const root = makeRoot('gwm-slot-regression-');
    const { url } = createSourceRepo(root);
    writeConfig(root);
    const primary = getRepo(url, undefined, root);
    const slot = getRepo(url, 'feat/x', root, { slot: 'task', from: 'main' });
    const switched = git(['checkout', '-b', 'feat/slot-other'], { cwd: slot.path });
    expect(switched.status).toBe(0);
    // slot 不比对 symbolic-ref，切到别的分支仍是合法 slot
    expect(
      getRepoStatus(url, undefined, root, { slot: 'task' }).issues.map(i => i.code),
    ).not.toContain('BRANCH_MISMATCH');
    const metadataDir = join(commonGitDirectory(primary.path), 'gwm', 'checkouts');
    expect(pruneWorktrees(url, root, { purgeOrphans: true }).orphanIdentities).toEqual([]);
    expect(readdirSync(metadataDir)).toHaveLength(1);

    const removed = removeWorktree(url, undefined, root, { path: slot.path });
    expect(removed).toMatchObject({ checkoutKind: 'slot', slot: 'task', removed: true });
    expect(existsSync(slot.path)).toBe(false);
    expect(readdirSync(metadataDir)).toEqual([]);
  });
});
