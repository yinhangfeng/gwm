import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { git } from '../git.js';
import {
  executeImportPlan,
  inventoryFromConfig,
  inventoryFromFile,
  inventoryFromScan,
  planImport,
  planInventoryImport,
  writeInventoryFile,
  scanImportSources,
  type ImportReport,
} from '../import.js';

const cliEntry = fileURLToPath(new URL('../../dev-bin/gwm-src.mjs', import.meta.url));
const roots: string[] = [];

function makeRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function initRemote(root: string, name: string): { remote: string; url: string } {
  const remote = join(root, 'remotes', name);
  mkdirSync(remote, { recursive: true });
  git(['init', '-b', 'main'], { cwd: remote });
  git(['config', 'user.name', 'gwm test'], { cwd: remote });
  git(['config', 'user.email', 'gwm-test@example.com'], { cwd: remote });
  writeFileSync(join(remote, 'README.md'), `${name} main\n`);
  git(['add', 'README.md'], { cwd: remote });
  git(['commit', '-m', 'init'], { cwd: remote });
  git(['checkout', '-b', 'release'], { cwd: remote });
  writeFileSync(join(remote, 'RELEASE.md'), `${name} release\n`);
  git(['add', 'RELEASE.md'], { cwd: remote });
  git(['commit', '-m', 'release'], { cwd: remote });
  git(['checkout', '-b', 'fix/login'], { cwd: remote });
  writeFileSync(join(remote, 'FIX.md'), `${name} fix\n`);
  git(['add', 'FIX.md'], { cwd: remote });
  git(['commit', '-m', 'fix'], { cwd: remote });
  git(['checkout', 'main'], { cwd: remote });
  return { remote, url: pathToFileURL(remote).href };
}

function cloneAt(url: string, dest: string, branch: string): void {
  git(['clone', '--branch', branch, url, dest]);
}

function writeConfig(root: string, extra: Record<string, unknown> = {}): string {
  const cloneDir = join(root, 'managed');
  writeFileSync(join(root, '.gwm-config.json'), JSON.stringify({ cloneDir, ...extra }));
  return cloneDir;
}

function runCli(root: string, args: string[]) {
  return spawnSync(process.execPath, [cliEntry, ...args], {
    cwd: root,
    env: { ...process.env, HOME: join(root, 'home') },
    encoding: 'utf8',
  });
}

function parseJson(stdout: string) {
  return JSON.parse(stdout) as {
    ok: boolean;
    data: ImportReport | null;
    error: { code: string; message: string } | null;
  };
}

describe('final empty inventory regression', () => {
  it.each(['standard', 'grouped'] as const)(
    'imports URL-only empty and normal items with structured failed batch in %s',
    mode => {
      const root = makeRoot('gwm-empty-inventory-');
      writeConfig(root, { root: true });
      const empty = join(root, 'remotes', 'empty.git');
      git(['init', '--bare', '-b', 'trunk', empty]);
      const emptyUrl = pathToFileURL(empty).href;
      const normal = initRemote(root, 'normal');
      const missing = pathToFileURL(join(root, 'remotes', 'missing.git')).href;
      const inventory = {
        version: 1 as const,
        repos: [{ gitUrl: emptyUrl }, { gitUrl: normal.url }, { gitUrl: missing }],
      };
      const preview = planInventoryImport(inventory, { startDir: root, mode, dryRun: true });
      expect(preview.repos.map(repo => repo.branchResolution)).toEqual([
        'unresolved',
        'unresolved',
        'unresolved',
      ]);
      expect(existsSync(join(root, 'managed'))).toBe(false);
      const result = executeImportPlan(planInventoryImport(inventory, { startDir: root, mode }), {
        startDir: root,
      });
      expect(result).toMatchObject({ status: 'partial', imported: 2, failed: 1 });
      expect(result.repos[0]).toMatchObject({
        primaryBranch: 'trunk',
        branchResolution: 'resolved',
        branches: [{ branch: 'trunk', status: 'imported' }],
      });
      expect(result.repos[1]).toMatchObject({
        primaryBranch: 'main',
        branchResolution: 'resolved',
      });
      expect(result.repos[2]!.branches[0]!.error).toMatchObject({ code: 'GIT_FAILED' });
      const path = result.repos[0]!.branches[0]!.targetPath;
      expect(git(['for-each-ref'], { cwd: path }).stdout).toBe('');
      expect(
        git(['rev-parse', '--verify', 'HEAD'], { cwd: path, allowFail: true }).status,
      ).not.toBe(0);
      expect(git(['symbolic-ref', 'HEAD'], { cwd: path }).stdout).toBe('refs/heads/trunk');
      // Remove only the known disposable bare remote, proving reuse is offline.
      rmSync(empty, { recursive: true, force: true });
      const repeated = executeImportPlan(
        planInventoryImport(
          { version: 1, repos: [{ gitUrl: emptyUrl }] },
          { startDir: root, mode },
        ),
      );
      expect(repeated).toMatchObject({ status: 'completed', alreadyExists: 1, failed: 0 });
      expect(repeated.repos[0]).toMatchObject({
        primaryBranch: 'trunk',
        branchResolution: 'resolved',
        branches: [{ branch: 'trunk', status: 'already_exists' }],
      });
      expect(git(['for-each-ref'], { cwd: path }).stdout).toBe('');
    },
  );
});

describe('Task 1 import contracts', () => {
  it.each([true, false])(
    'directory scan preserves malformed-origin failures and valid items (dryRun=%s)',
    dryRun => {
      const root = makeRoot('gwm-scan-plan-failure-');
      const cloneDir = writeConfig(root);
      const sourceDir = join(root, 'sources');
      const { url } = initRemote(root, 'good');
      const badPath = join(sourceDir, 'bad');
      cloneAt(url, badPath, 'release');
      git(['remote', 'set-url', 'origin', 'not-a-url'], { cwd: badPath });
      cloneAt(url, join(sourceDir, 'good'), 'main');

      const result = runCli(root, [
        'import',
        sourceDir,
        ...(dryRun ? ['--dry-run'] : []),
        '--json',
      ]);
      expect(result.status).not.toBe(0);
      const envelope = parseJson(result.stdout);
      expect(envelope.ok).toBe(false);
      expect(envelope.data).toMatchObject({ status: 'partial', failed: 1, scannedSources: 2 });
      expect(envelope.data?.repos).toHaveLength(2);
      expect(envelope.data?.repos.find(repo => repo.gitUrl === 'not-a-url')).toMatchObject({
        primaryBranch: 'release',
        targetPrimary: '',
        branches: [
          {
            branch: 'release',
            checkoutKind: 'primary',
            targetPath: '',
            status: 'failed',
            sourcePaths: [badPath],
            error: { code: expect.any(String), message: expect.any(String) },
          },
        ],
      });
      const good = envelope.data?.repos.find(repo => repo.gitUrl === url)?.branches[0];
      expect(good?.status).toBe(dryRun ? 'planned' : 'imported');
      expect(existsSync(cloneDir)).toBe(!dryRun);
      expect(git(['config', '--get', 'remote.origin.url'], { cwd: badPath }).stdout).toBe(
        'not-a-url',
      );
    },
    // Real Git clones + worktree creation; a slow CI runner needs more than 5s.
    60000,
  );

  it('planning failure preserves other inventory results', () => {
    const root = makeRoot('gwm-plan-failure-');
    writeConfig(root);
    const file = join(root, 'inventory.json');
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        repos: [
          { gitUrl: 'not-a-url' },
          { gitUrl: 'https://example.com/o/r.git', preferredBranch: 'main' },
        ],
      }),
    );
    const result = runCli(root, ['import', '--file', file, '--dry-run', '--json']);
    expect(result.status).not.toBe(0);
    const report = parseJson(result.stdout).data;
    expect(report?.repos).toHaveLength(2);
    expect(report?.repos[0].branches[0]).toMatchObject({
      status: 'failed',
      error: { code: expect.any(String), message: expect.any(String) },
    });
    expect(report?.repos[1].branches[0].status).toBe('planned');
  });

  it.each([-1, 1.5, NaN, Infinity])('library scan rejects invalid maxDepth %s', maxDepth => {
    const root = makeRoot('gwm-scan-depth-');
    expect(() => scanImportSources(root, { maxDepth })).toThrowError(
      expect.objectContaining({ code: 'INVALID_ARGUMENT' }),
    );
  });
  it('dry-run missing branches stays unresolved without running ls-remote', () => {
    const root = makeRoot('gwm-offline-plan-');
    writeConfig(root);
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'git'), '#!/bin/sh\nprintf called > "$HOME/git-called"\nexit 1\n', {
      mode: 0o755,
    });
    const file = join(root, 'inventory.json');
    writeFileSync(
      file,
      JSON.stringify({ version: 1, repos: [{ gitUrl: 'https://example.com/owner/repo.git' }] }),
    );
    const result = spawnSync(
      process.execPath,
      [cliEntry, 'import', '--file', file, '--dry-run', '--json'],
      {
        cwd: root,
        env: { ...process.env, HOME: root, PATH: `${bin}:${process.env.PATH}` },
        encoding: 'utf8',
      },
    );
    expect(result.status).toBe(0);
    expect(parseJson(result.stdout).data).toMatchObject({
      status: 'completed',
      repos: [{ primaryReason: 'unresolved', branchResolution: 'unresolved' }],
    });
    expect(existsSync(join(root, 'git-called'))).toBe(false);
  });

  it.each([false, true])(
    'batch failure returns full report and nonzero status (partial=%s)',
    partial => {
      const root = makeRoot('gwm-batch-fail-');
      writeConfig(root);
      const missing = pathToFileURL(join(root, 'missing', 'repo')).href;
      const repos = [{ gitUrl: missing, preferredBranch: 'main' }];
      if (partial) repos.push({ gitUrl: initRemote(root, 'good').url, preferredBranch: 'main' });
      const file = join(root, 'inventory.json');
      writeFileSync(file, JSON.stringify({ version: 1, repos }));
      const result = runCli(root, ['import', '--file', file, '--json']);
      expect(result.status).not.toBe(0);
      const envelope = parseJson(result.stdout);
      expect(envelope.ok).toBe(false);
      expect(envelope.data).toMatchObject({ status: partial ? 'partial' : 'failed', failed: 1 });
      expect(envelope.data?.repos).toHaveLength(partial ? 2 : 1);
      expect(envelope.data?.repos[0].branches[0]).toMatchObject({
        status: 'failed',
        error: {
          code: 'GIT_FAILED',
          details: { argv: expect.any(Array), status: expect.any(Number) },
        },
      });
    },
  );

  it('export refuses overwrite unless force is explicit', () => {
    const root = makeRoot('gwm-export-safe-');
    const file = join(root, 'out.json');
    writeFileSync(file, 'existing');
    expect(() => writeInventoryFile({ version: 1, repos: [] }, file)).toThrowError(
      expect.objectContaining({ code: 'EXPORT_EXISTS' }),
    );
    expect(readFileSync(file, 'utf8')).toBe('existing');
    writeConfig(root);
    expect(runCli(root, ['export', file, '--config', '--force', '--json']).status).toBe(0);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ version: 1, repos: [] });
  });

  it('planning resolves explicit inventory branches without needing remote head', () => {
    const root = makeRoot('gwm-known-branch-');
    writeConfig(root);
    expect(
      planInventoryImport(
        {
          version: 1,
          repos: [{ gitUrl: 'https://example.com/o/r.git', preferredBranch: 'release' }],
        },
        { startDir: root, dryRun: true },
      ).repos[0].primaryBranch,
    ).toBe('release');
  });
});

describe('gwm import 扫描与规划', () => {
  it('扫描普通 Git 仓库，记录 origin、当前分支和 dirty 状态，并跳过无 origin 与 detached HEAD', () => {
    const root = makeRoot('gwm-import-scan-');
    const sourceDir = join(root, 'sources');
    const { url } = initRemote(root, 'repo');
    cloneAt(url, join(sourceDir, 'repo-main'), 'main');
    cloneAt(url, join(sourceDir, 'repo-release'), 'release');
    writeFileSync(join(sourceDir, 'repo-release', 'LOCAL.md'), 'dirty\n');

    const noOrigin = join(sourceDir, 'no-origin');
    mkdirSync(noOrigin, { recursive: true });
    git(['init', '-b', 'main'], { cwd: noOrigin });

    cloneAt(url, join(sourceDir, 'detached'), 'main');
    git(['checkout', 'HEAD~0'], { cwd: join(sourceDir, 'detached') });

    const scan = scanImportSources(sourceDir);

    expect(scan.sources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sourcePath: join(sourceDir, 'repo-main'), branch: 'main' }),
        expect.objectContaining({
          sourcePath: join(sourceDir, 'repo-release'),
          branch: 'release',
          dirty: true,
        }),
      ]),
    );
    expect(scan.skipped).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sourcePath: noOrigin, status: 'skipped_no_origin' }),
        expect.objectContaining({
          sourcePath: join(sourceDir, 'detached'),
          status: 'skipped_detached_head',
        }),
      ]),
    );
  });

  it('按 origin 聚合，同一仓库不同分支规划为 primary 与 branch worktree，重复分支跳过', () => {
    const root = makeRoot('gwm-import-plan-');
    const sourceDir = join(root, 'sources');
    const { url } = initRemote(root, 'repo');
    const cloneDir = writeConfig(root);
    cloneAt(url, join(sourceDir, 'repo-main-a'), 'main');
    cloneAt(url, join(sourceDir, 'repo-main-b'), 'main');
    cloneAt(url, join(sourceDir, 'repo-release'), 'release');
    cloneAt(url, join(sourceDir, 'repo-fix'), 'fix/login');

    const report = planImport(sourceDir, { startDir: root, dryRun: true });
    const repo = report.repos[0];

    expect(report).toMatchObject({
      sourceDir,
      cloneDir,
      cloneMode: 'standard',
      scannedSources: 4,
    });
    expect(repo).toMatchObject({ gitUrl: url, primaryBranch: 'main' });
    expect(repo.branches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          branch: 'main',
          checkoutKind: 'primary',
          targetPath: expect.stringContaining('/repo'),
          status: 'planned',
        }),
        expect.objectContaining({
          branch: 'release',
          checkoutKind: 'branch',
          targetPath: expect.stringContaining('repo@release'),
          status: 'planned',
        }),
        expect.objectContaining({
          branch: 'fix/login',
          checkoutKind: 'branch',
          targetPath: expect.stringContaining('repo@fix__login'),
          status: 'planned',
        }),
      ]),
    );
    expect(repo.skippedSources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          branch: 'main',
          status: 'duplicate_branch_skipped',
        }),
      ]),
    );
    expect(existsSync(join(cloneDir, 'local'))).toBe(false);
  }, 60000);
});

describe('gwm import 执行与 CLI', () => {
  it('执行导入时创建 primary 与多个 branch worktree，源仓库保持不变', () => {
    const root = makeRoot('gwm-import-exec-');
    const sourceDir = join(root, 'sources');
    const { url } = initRemote(root, 'repo');
    writeConfig(root);
    cloneAt(url, join(sourceDir, 'repo-main'), 'main');
    cloneAt(url, join(sourceDir, 'repo-release'), 'release');

    const beforeBranch = git(['branch', '--show-current'], {
      cwd: join(sourceDir, 'repo-release'),
    }).stdout;
    const report = executeImportPlan(planImport(sourceDir, { startDir: root, dryRun: false }));

    const repo = report.repos[0];
    const primary = repo.branches.find(branch => branch.checkoutKind === 'primary')!;
    const release = repo.branches.find(branch => branch.branch === 'release')!;
    expect(primary.status).toBe('imported');
    expect(release.status).toBe('imported');
    expect(existsSync(join(primary.targetPath, '.git'))).toBe(true);
    expect(git(['branch', '--show-current'], { cwd: release.targetPath }).stdout).toBe('release');
    expect(git(['branch', '--show-current'], { cwd: join(sourceDir, 'repo-release') }).stdout).toBe(
      beforeBranch,
    );
  }, 60000);

  it('目标路径冲突时跳过，不覆盖已有目录', () => {
    const root = makeRoot('gwm-import-conflict-');
    const sourceDir = join(root, 'sources');
    const { url } = initRemote(root, 'repo');
    const cloneDir = writeConfig(root);
    cloneAt(url, join(sourceDir, 'repo-main'), 'main');
    mkdirSync(join(cloneDir, 'local', root.slice(1), 'remotes', 'repo'), { recursive: true });
    writeFileSync(join(cloneDir, 'local', root.slice(1), 'remotes', 'repo', 'KEEP.md'), 'keep\n');

    const report = executeImportPlan(planImport(sourceDir, { startDir: root, dryRun: false }));

    expect(report.repos[0].branches[0]).toMatchObject({ status: 'skipped_conflict' });
    expect(existsSync(join(cloneDir, 'local', root.slice(1), 'remotes', 'repo', 'KEEP.md'))).toBe(
      true,
    );
  });

  it('CLI 支持 dry-run 与 JSON 报告', () => {
    const root = makeRoot('gwm-import-cli-');
    mkdirSync(join(root, 'home'));
    const sourceDir = join(root, 'sources');
    const { url } = initRemote(root, 'repo');
    writeConfig(root);
    cloneAt(url, join(sourceDir, 'repo-main'), 'main');

    const result = runCli(root, ['import', sourceDir, '--dry-run', '--json']);

    expect(result.status).toBe(0);
    const envelope = parseJson(result.stdout);
    expect(envelope).toMatchObject({ ok: true, error: null });
    expect(envelope.data).toMatchObject({
      dryRun: true,
      scannedSources: 1,
      repos: [expect.objectContaining({ gitUrl: url, primaryBranch: 'main' })],
    });
    expect(existsSync(join(root, 'managed'))).toBe(false);
  });

  it('CLI --mode 可临时使用 grouped 布局且不写配置', () => {
    const root = makeRoot('gwm-import-cli-mode-');
    mkdirSync(join(root, 'home'));
    const sourceDir = join(root, 'sources');
    const { url } = initRemote(root, 'repo');
    writeConfig(root);
    cloneAt(url, join(sourceDir, 'repo-main'), 'main');

    const result = runCli(root, ['import', sourceDir, '--mode', 'grouped', '--json']);

    expect(result.status).toBe(0);
    const data = parseJson(result.stdout).data!;
    expect(data.cloneMode).toBe('grouped');
    expect(data.repos[0].branches[0].targetPath.endsWith('/@main')).toBe(true);
    expect(existsSync(data.repos[0].branches[0].targetPath)).toBe(true);
  });

  it('允许 sourceDir 与 cloneDir 相同，用于把非标准仓库导入到标准路径', () => {
    const root = makeRoot('gwm-import-same-dir-');
    mkdirSync(join(root, 'home'));
    const { url } = initRemote(root, 'repo');
    writeConfig(root, { cloneDir: root });
    cloneAt(url, join(root, 'legacy-repo'), 'main');

    const result = runCli(root, ['import', root, '--json']);

    expect(result.status).toBe(0);
    const data = parseJson(result.stdout).data!;
    const primary = data.repos[0].branches.find(branch => branch.checkoutKind === 'primary')!;
    expect(primary.status).toBe('imported');
    expect(primary.targetPath).toBe(join(root, 'local', root.slice(1), 'remotes', 'repo'));
    expect(existsSync(join(root, 'legacy-repo', '.git'))).toBe(true);
    expect(existsSync(join(primary.targetPath, '.git'))).toBe(true);
  });
});

describe('RepoInventory 文件、配置导入与导出', () => {
  it('同时支持 inventory v1 文件和 .gwm-config.json 风格文件', () => {
    const root = makeRoot('gwm-inventory-file-');
    const { url } = initRemote(root, 'repo');
    const inventoryFile = join(root, 'repos.inventory.json');
    const configFile = join(root, 'repos.gwm-config.json');
    writeFileSync(
      inventoryFile,
      JSON.stringify({
        version: 1,
        repos: [{ gitUrl: url, preferredBranch: 'main', branches: ['release'] }],
      }),
    );
    writeFileSync(
      configFile,
      JSON.stringify({
        repos: { [url]: { preferredBranch: 'main', cloneMode: 'grouped', packages: ['pkg'] } },
      }),
    );

    expect(inventoryFromFile(inventoryFile)).toMatchObject({
      version: 1,
      repos: [{ gitUrl: url, preferredBranch: 'main', branches: ['release'] }],
    });
    expect(inventoryFromFile(configFile)).toMatchObject({
      version: 1,
      repos: [{ gitUrl: url, preferredBranch: 'main', cloneMode: 'grouped', packages: ['pkg'] }],
    });
  });

  it('从 inventory 文件导入只 clone，不写 .gwm-config.json', () => {
    const root = makeRoot('gwm-import-file-');
    mkdirSync(join(root, 'home'));
    const { url } = initRemote(root, 'repo');
    const cloneDir = writeConfig(root);
    const inventoryFile = join(root, 'repos.json');
    writeFileSync(
      inventoryFile,
      JSON.stringify({
        version: 1,
        repos: [{ gitUrl: url, preferredBranch: 'main', branches: ['release'] }],
      }),
    );
    const beforeConfig = readFileSync(join(root, '.gwm-config.json'), 'utf8');

    const result = runCli(root, ['import', '--file', inventoryFile, '--json']);

    expect(result.status).toBe(0);
    const data = parseJson(result.stdout).data!;
    expect(data.imported).toBe(2);
    expect(existsSync(join(cloneDir, 'local', root.slice(1), 'remotes', 'repo'))).toBe(true);
    expect(readFileSync(join(root, '.gwm-config.json'), 'utf8')).toBe(beforeConfig);
  });

  it('从当前配置导入 repos 并支持 dry-run', () => {
    const root = makeRoot('gwm-import-config-');
    mkdirSync(join(root, 'home'));
    const { url } = initRemote(root, 'repo');
    writeConfig(root, { repos: { [url]: { preferredBranch: 'main' } } });

    const dryRun = runCli(root, ['import', '--config', '--dry-run', '--json']);

    expect(dryRun.status).toBe(0);
    expect(parseJson(dryRun.stdout).data).toMatchObject({
      dryRun: true,
      repos: [expect.objectContaining({ gitUrl: url, primaryBranch: 'main' })],
    });
    expect(inventoryFromConfig(root)).toMatchObject({
      version: 1,
      repos: [{ gitUrl: url, preferredBranch: 'main' }],
    });
  });

  it('来源参数冲突时报 INVALID_ARGUMENT', () => {
    const root = makeRoot('gwm-import-source-conflict-');
    mkdirSync(join(root, 'home'));
    const { url } = initRemote(root, 'repo');
    const inventoryFile = join(root, 'repos.json');
    writeConfig(root, { repos: { [url]: { preferredBranch: 'main' } } });
    writeFileSync(inventoryFile, JSON.stringify({ version: 1, repos: [{ gitUrl: url }] }));

    const result = runCli(root, ['import', '--config', '--file', inventoryFile, '--json']);

    expect(result.status).not.toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: false,
      error: { code: 'INVALID_ARGUMENT' },
    });
  });

  it('export 支持 config 与 scan，默认输出 inventory v1 且不包含 cloneDir', () => {
    const root = makeRoot('gwm-export-');
    mkdirSync(join(root, 'home'));
    const sourceDir = join(root, 'sources');
    const { url } = initRemote(root, 'repo');
    writeConfig(root, { repos: { [url]: { preferredBranch: 'main', packages: ['pkg'] } } });
    cloneAt(url, join(sourceDir, 'repo-release'), 'release');

    const configOut = join(root, 'config-inventory.json');
    const scanOut = join(root, 'scan-inventory.json');
    const configResult = runCli(root, ['export', '--config', configOut, '--json']);
    const scanResult = runCli(root, ['export', '--scan', sourceDir, scanOut, '--json']);

    expect(configResult.status).toBe(0);
    expect(scanResult.status).toBe(0);
    expect(JSON.parse(readFileSync(configOut, 'utf8'))).toMatchObject({
      version: 1,
      repos: [{ gitUrl: url, preferredBranch: 'main', packages: ['pkg'] }],
    });
    expect(readFileSync(configOut, 'utf8')).not.toContain('cloneDir');
    expect(JSON.parse(readFileSync(scanOut, 'utf8'))).toMatchObject({
      version: 1,
      repos: [{ gitUrl: url, preferredBranch: 'release' }],
    });
    expect(inventoryFromScan(sourceDir, { startDir: root }).repos[0]).toMatchObject({
      gitUrl: url,
      preferredBranch: 'release',
    });
  });
});
