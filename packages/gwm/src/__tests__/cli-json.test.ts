import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { git } from '../git.js';
import { parseGitUrl } from '../paths.js';

const cliEntry = fileURLToPath(new URL('../../dev-bin/gwm-src.mjs', import.meta.url));
const roots: string[] = [];

function makeRoot(prefix: string): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  roots.push(root);
  mkdirSync(join(root, 'home'));
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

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
    data: Record<string, unknown> | null;
    error: { code: string; message: string; details?: unknown } | null;
  };
}

function createSourceRepo(root: string): { source: string; url: string } {
  const source = join(root, 'source', 'owner', 'repo');
  mkdirSync(source, { recursive: true });
  git(['init', '-b', 'main'], { cwd: source });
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

function createManagedRepoWithRemote(root: string, remote: string): string {
  const managedPath = join(root, 'managed', 'acme', 'tui');
  mkdirSync(managedPath, { recursive: true });
  git(['init', '-b', 'main'], { cwd: managedPath });
  git(['config', 'user.name', 'gwm test'], { cwd: managedPath });
  git(['config', 'user.email', 'gwm-test@example.com'], { cwd: managedPath });
  git(['remote', 'add', 'origin', remote], { cwd: managedPath });
  writeFileSync(join(managedPath, 'README.md'), 'tui\n');
  git(['add', 'README.md'], { cwd: managedPath });
  git(['commit', '-m', 'init'], { cwd: managedPath });
  return managedPath;
}

describe('workspace init', () => {
  const defaults = {
    root: true,
    cloneDir: '.',
    defaultHost: 'github.com',
    aliases: { 'github.com': 'github' },
  };

  it('仅在 --cwd 指定目录初始化，子目录可发现，重入不改文件', () => {
    const root = makeRoot('gwm-workspace-init-');
    const workspace = join(root, 'workspace');
    const child = join(workspace, 'child');
    mkdirSync(child, { recursive: true });
    const parentConfig = join(root, '.gwm-config.json');
    const globalConfig = join(root, 'home', '.gwm-config.json');
    const outer = '{ "cloneDir": "elsewhere" }\n';
    writeFileSync(parentConfig, outer);
    writeFileSync(globalConfig, outer);
    const configFile = join(workspace, '.gwm-config.json');
    const agentsFile = join(workspace, 'AGENTS.md');
    const args = ['--cwd', workspace, 'workspace', 'init', '--json'];

    const preview = runCli(root, [...args, '--dry-run']);
    expect(preview.status).toBe(0);
    expect(parseJson(preview.stdout)).toMatchObject({
      ok: true,
      data: { root: workspace, dryRun: true, created: [configFile, agentsFile], kept: [] },
    });
    expect(existsSync(configFile)).toBe(false);
    expect(existsSync(agentsFile)).toBe(false);

    const actual = runCli(root, args);
    expect(actual.status).toBe(0);
    expect(parseJson(actual.stdout)).toMatchObject({
      ok: true,
      data: { root: workspace, dryRun: false, created: [configFile, agentsFile], kept: [] },
    });
    expect(JSON.parse(readFileSync(configFile, 'utf8'))).toMatchObject(defaults);
    const guide = readFileSync(agentsFile, 'utf8');
    expect(guide).toMatch(/^# Multi-repository workspace\n/);
    expect(guide).toContain('gwm skills get core');
    expect(guide).toContain('Confirm the target with the user before creating a worktree');
    expect(guide).toContain("Put task files and artifacts in the owning repository's checkout.");
    expect(existsSync(join(workspace, '.git'))).toBe(false);
    expect(readFileSync(parentConfig, 'utf8')).toBe(outer);
    expect(readFileSync(globalConfig, 'utf8')).toBe(outer);

    const located = runCli(root, ['--cwd', child, 'path', 'acme/web', '--json']);
    expect(located.status).toBe(0);
    expect(parseJson(located.stdout).data).toMatchObject({
      path: join(workspace, 'github', 'acme', 'web'),
      configRoot: configFile,
      globalLoaded: false,
    });

    const customizedGuide = '# 我的工作区指南\n';
    writeFileSync(agentsFile, customizedGuide);
    const repeat = runCli(root, args);
    expect(repeat.status).toBe(0);
    expect(parseJson(repeat.stdout).data).toMatchObject({
      created: [],
      kept: [configFile, agentsFile],
    });
    expect(readFileSync(agentsFile, 'utf8')).toBe(customizedGuide);
  });

  it.each(['config', 'guide'])('保留已有 %s，只补另一份文件', existing => {
    const root = makeRoot('gwm-workspace-keep-');
    const configFile = join(root, '.gwm-config.json');
    const agentsFile = join(root, 'AGENTS.md');
    const config = '{ "root": true, "cloneDir": ".", "defaultHost": "git.example.com" }\n';
    const file = existing === 'config' ? configFile : agentsFile;
    const content = existing === 'config' ? config : '# 已有指南\n';
    writeFileSync(file, content);

    const result = runCli(root, ['workspace', 'init', '--json']);
    expect(result.status).toBe(0);
    expect(parseJson(result.stdout).data).toMatchObject({
      created: [existing === 'config' ? agentsFile : configFile],
      kept: [file],
    });
    expect(readFileSync(file, 'utf8')).toBe(content);
  });

  it('已有配置不是工作区根时拒绝，不生成指南', () => {
    const root = makeRoot('gwm-workspace-not-root-');
    const config = join(root, '.gwm-config.json');
    const content = '{ "cloneDir": "repos" }\n';
    writeFileSync(config, content);

    const result = runCli(root, ['workspace', 'init', '--json']);
    expect(result.status).not.toBe(0);
    expect(parseJson(result.stdout)).toMatchObject({
      ok: false,
      error: { code: 'CONFIG_ROOT_INVALID', details: { file: config } },
    });
    expect(readFileSync(config, 'utf8')).toBe(content);
    expect(existsSync(join(root, 'AGENTS.md'))).toBe(false);
  });

  it('拒绝 HOME，避免把全局配置当作工作区配置', () => {
    const root = makeRoot('gwm-workspace-home-');
    const home = join(root, 'home');
    const result = runCli(root, ['--cwd', home, 'workspace', 'init', '--json']);
    expect(result.status).not.toBe(0);
    expect(parseJson(result.stdout).error).toMatchObject({ code: 'CONFIG_ROOT_INVALID' });
    expect(existsSync(join(home, '.gwm-config.json'))).toBe(false);
    expect(existsSync(join(home, 'AGENTS.md'))).toBe(false);
  });

  it.each([true, false])('拒绝全局配置链接的物理目标（目标已存在：%s）', existing => {
    const root = makeRoot('gwm-workspace-global-link-');
    const parent = join(root, 'outer');
    const workspace = join(parent, 'workspace');
    mkdirSync(workspace, { recursive: true });
    const config = join(workspace, '.gwm-config.json');
    const parentConfig = join(parent, '.gwm-config.json');
    const homeConfig = join(root, 'home', '.gwm-config.json');
    const original = '{ "root": true, "cloneDir": "." }\n';
    writeFileSync(parentConfig, original);
    if (existing) writeFileSync(config, original);
    const redirect = join(root, 'config-link');
    symlinkSync('outer/workspace/.gwm-config.json', redirect, 'file');
    symlinkSync('../config-link', homeConfig, 'file');

    for (const flags of [['--dry-run'], []]) {
      const result = runCli(root, ['--cwd', workspace, 'workspace', 'init', '--json', ...flags]);
      expect(result.status).not.toBe(0);
      expect(parseJson(result.stdout).error).toMatchObject({
        code: 'CONFIG_ROOT_INVALID',
        details: { file: config },
      });
      expect(existsSync(config)).toBe(existing);
      if (existing) expect(readFileSync(config, 'utf8')).toBe(original);
      expect(readFileSync(parentConfig, 'utf8')).toBe(original);
      expect(readlinkSync(homeConfig)).toBe('../config-link');
      expect(existsSync(join(workspace, 'AGENTS.md'))).toBe(false);
    }
  });

  it('保留指向普通文件的指南链接并补齐配置', () => {
    const root = makeRoot('gwm-workspace-guide-link-');
    const agents = join(root, 'AGENTS.md');
    const target = join(root, 'CLAUDE.md');
    const content = '# 已有指南\n';
    writeFileSync(target, content);
    symlinkSync('CLAUDE.md', agents, 'file');

    for (const flags of [['--dry-run'], []]) {
      const result = runCli(root, ['workspace', 'init', '--json', ...flags]);
      expect(result.status).toBe(0);
      expect(parseJson(result.stdout).data).toMatchObject({
        created: [join(root, '.gwm-config.json')],
        kept: [agents],
      });
      expect(existsSync(join(root, '.gwm-config.json'))).toBe(flags.length === 0);
      expect(readlinkSync(agents)).toBe('CLAUDE.md');
      expect(readFileSync(target, 'utf8')).toBe(content);
    }
  });

  it('拒绝配置链接、悬空指南链接或目录，不生成另一份文件', () => {
    const root = makeRoot('gwm-workspace-collision-');
    const config = join(root, '.gwm-config.json');
    const agents = join(root, 'AGENTS.md');
    const target = join(root, 'missing-config');
    symlinkSync(target, config, 'file');

    const result = runCli(root, ['workspace', 'init', '--json']);
    expect(result.status).not.toBe(0);
    expect(parseJson(result.stdout).error).toMatchObject({
      code: 'PATH_COLLISION',
      details: { file: config },
    });
    expect(existsSync(target)).toBe(false);
    expect(existsSync(agents)).toBe(false);

    const other = makeRoot('gwm-workspace-directory-');
    const otherAgents = join(other, 'AGENTS.md');
    mkdirSync(otherAgents);
    const preview = runCli(other, ['workspace', 'init', '--dry-run', '--json']);
    expect(preview.status).not.toBe(0);
    expect(parseJson(preview.stdout).error).toMatchObject({
      code: 'PATH_COLLISION',
      details: { file: otherAgents },
    });
    expect(existsSync(join(other, '.gwm-config.json'))).toBe(false);

    const dangling = makeRoot('gwm-workspace-dangling-guide-');
    const danglingGuide = join(dangling, 'AGENTS.md');
    symlinkSync('missing.md', danglingGuide, 'file');
    const refused = runCli(dangling, ['workspace', 'init', '--json']);
    expect(refused.status).not.toBe(0);
    expect(parseJson(refused.stdout).error).toMatchObject({
      code: 'PATH_COLLISION',
      details: { file: danglingGuide },
    });
    expect(readlinkSync(danglingGuide)).toBe('missing.md');
    expect(existsSync(join(dangling, '.gwm-config.json'))).toBe(false);
  });
});

describe('final forced switch CLI regression', () => {
  it('invalid --force --from target returns one error and preserves staged and working bytes', () => {
    const root = makeRoot('gwm-cli-invalid-switch-');
    const { url } = createSourceRepo(root);
    writeFileSync(
      join(root, '.gwm-config.json'),
      JSON.stringify({ root: true, cloneDir: 'managed' }),
    );
    const acquired = runCli(root, [
      'get',
      url,
      '--slot',
      'task',
      '--branch',
      'base',
      '--from',
      'main',
      '--json',
    ]);
    expect(acquired.status).toBe(0);
    const path = parseJson(acquired.stdout).data!.path as string;
    const head = git(['rev-parse', 'HEAD'], { cwd: path }).stdout;
    writeFileSync(join(path, 'README.md'), 'staged');
    git(['add', 'README.md'], { cwd: path });
    writeFileSync(join(path, 'README.md'), 'working');
    const result = runCli(root, [
      'switch',
      url,
      '--slot',
      'task',
      '--branch',
      'bad..branch',
      '--from',
      'main',
      '--force',
      '--json',
    ]);
    expect(result.status).not.toBe(0);
    expect(parseJson(result.stdout)).toMatchObject({ ok: false, error: { code: 'GIT_FAILED' } });
    expect(git(['show', ':README.md'], { cwd: path }).stdout).toBe('staged');
    expect(readFileSync(join(path, 'README.md'), 'utf8')).toBe('working');
    expect(git(['rev-parse', 'HEAD'], { cwd: path }).stdout).toBe(head);
    expect(git(['branch', '--show-current'], { cwd: path }).stdout).toBe('base');
    expect(
      git(['show-ref', '--verify', 'refs/heads/bad..branch'], { cwd: path, allowFail: true })
        .status,
    ).not.toBe(0);
  });
});

describe('final explicit installer CLI guards', () => {
  it.each([
    ['--scope', 'project', '--', '-g'],
    ['--scope', 'user', '--', '--project'],
    ['--agent', 'codex', '--', '-acursor'],
    ['--scope', 'project', '--', '-gy'],
    ['--agent', 'codex', '--', '-yaother'],
  ])(
    'rejects ordinary -- passthrough and ambiguous selectors %j with no runner effects',
    (...args) => {
      const root = makeRoot('gwm-cli-install-reject-');
      const bin = join(root, 'bin');
      mkdirSync(bin);
      const marker = join(root, 'runner-effect');
      writeFileSync(join(bin, 'npx'), `#!/bin/sh\nprintf bad > '${marker}'\n`, { mode: 0o755 });
      const result = spawnSync(
        process.execPath,
        [cliEntry, 'skills', 'install', '--json', ...args],
        {
          cwd: root,
          env: { ...process.env, HOME: join(root, 'home'), PATH: `${bin}:${process.env.PATH}` },
          encoding: 'utf8',
        },
      );
      expect(result.status).not.toBe(0);
      expect(parseJson(result.stdout)).toMatchObject({
        ok: false,
        data: null,
        error: { code: 'INVALID_ARGUMENT' },
      });
      expect(existsSync(marker)).toBe(false);
      expect(existsSync(join(root, 'home', '.agents'))).toBe(false);
    },
  );
});

describe('Task 2 CLI options', () => {
  it('configures top-level and per-repo encoding with dry-run previews', () => {
    const root = makeRoot('gwm-cli-encoding-');
    const url = 'git@example.com:owner/repo.git';
    expect(runCli(root, ['config', 'set-worktree-encoding', 'escaped', '--json']).status).toBe(0);
    expect(
      parseJson(runCli(root, ['path', url, '--worktree', 'feat/a', '--json']).stdout).data?.path,
    ).toContain('feat%2Fa');
    const preview = runCli(root, [
      'config',
      'add',
      url,
      '--worktree-encoding',
      'legacy',
      '--dry-run',
      '--json',
    ]);
    expect(preview.status).toBe(0);
    expect(parseJson(preview.stdout).data?.config).toEqual(
      expect.objectContaining({ repos: { [url]: { worktreeEncoding: 'legacy' } } }),
    );
    expect(
      runCli(root, ['config', 'add', url, '--worktree-encoding', 'legacy', '--json']).status,
    ).toBe(0);
    expect(
      parseJson(runCli(root, ['path', url, '--worktree', 'feat/a', '--json']).stdout).data?.path,
    ).toContain('feat__a');
  });
  it('prune supports dry-run and candidates without removing stale records', () => {
    const root = makeRoot('gwm-cli-prune-preview-');
    const { url } = createSourceRepo(root);
    writeFileSync(
      join(root, '.gwm-config.json'),
      JSON.stringify({ root: true, cloneDir: 'managed' }),
    );
    const acquired = runCli(root, ['get', url, '--worktree', 'release', '--json']);
    const data = parseJson(acquired.stdout).data!;
    rmSync(data.path as string, { recursive: true, force: true });
    const preview = runCli(root, ['worktree', 'prune', url, '--dry-run', '--json']);
    expect(preview.status).toBe(0);
    expect(parseJson(preview.stdout).data).toEqual(
      expect.objectContaining({
        dryRun: true,
        pruned: false,
        candidates: expect.arrayContaining([
          expect.objectContaining({ path: data.path, protected: true }),
        ]),
      }),
    );
    expect(runCli(root, ['worktree', 'prune', url, '--force', '--json']).status).toBe(0);
  });

  it('worktree remove 接受位置参数目录，语义同 git worktree remove <path>', () => {
    const root = makeRoot('gwm-cli-remove-path-');
    const { url } = createSourceRepo(root);
    writeFileSync(
      join(root, '.gwm-config.json'),
      JSON.stringify({ root: true, cloneDir: 'managed' }),
    );
    const acquired = parseJson(
      runCli(root, ['get', url, '--worktree', 'release', '--json']).stdout,
    ).data!;
    const dir = acquired.path as string;
    // 目录已切到另一个真实分支：名字入口拒绝，位置参数按路径删
    git(['checkout', '-b', 'other'], { cwd: dir });
    const byName = runCli(root, ['worktree', 'remove', url, '--worktree', 'release', '--json']);
    expect(byName.status).not.toBe(0);
    expect(parseJson(byName.stdout).error?.code).toBe('BRANCH_MISMATCH');

    const removed = runCli(root, ['worktree', 'remove', url, dir, '--json']);
    expect(removed.status).toBe(0);
    expect(parseJson(removed.stdout).data).toEqual(
      expect.objectContaining({
        removed: true,
        checkoutKind: 'branch',
        branch: 'release',
        path: dir,
      }),
    );
    expect(existsSync(dir)).toBe(false);
  });
});

describe('Task 1 machine contracts', () => {
  it('description-only updates preserve packages and explicit clear removes them', () => {
    const root = makeRoot('gwm-preserve-packages-');
    const url = 'git@example.com:owner/repo.git';
    const file = join(root, '.gwm-config.json');
    writeFileSync(file, JSON.stringify({ repos: { [url]: { packages: ['@scope/pkg'] } } }));
    expect(runCli(root, ['config', 'add', url, '--desc', 'new', '--json']).status).toBe(0);
    expect(JSON.parse(readFileSync(file, 'utf8')).repos[url].packages).toEqual(['@scope/pkg']);
    expect(runCli(root, ['config', 'add', url, '--clear-packages', '--json']).status).toBe(0);
    expect(JSON.parse(readFileSync(file, 'utf8')).repos[url].packages).toEqual([]);
  });

  it('cwd selects context and config dry-run previews without writing', () => {
    const root = makeRoot('gwm-config-preview-');
    const project = join(root, 'project');
    mkdirSync(project);
    const file = join(project, '.gwm-config.json');
    writeFileSync(file, JSON.stringify({ root: true, cloneDir: 'old' }));
    const before = readFileSync(file, 'utf8');
    const preview = runCli(root, [
      '--cwd',
      project,
      'config',
      'set-dir',
      'new',
      '--dry-run',
      '--json',
    ]);
    expect(preview.status).toBe(0);
    expect(parseJson(preview.stdout).data).toMatchObject({
      file,
      dryRun: true,
      config: { cloneDir: 'new' },
      effectiveConfig: { cloneDir: join(project, 'new') },
    });
    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(runCli(root, ['--cwd', project, 'config', 'set-dir', 'new', '--json']).status).toBe(0);
    expect(JSON.parse(readFileSync(file, 'utf8')).cloneDir).toBe('new');
    expect(existsSync(join(root, '.gwm-config.json'))).toBe(false);
  });

  it.each([
    ['config', 'init', '--local'],
    ['config', 'add', 'git@example.com:o/r.git', '--desc', 'new'],
    ['config', 'set-alias', 'example.com', 'example'],
    ['config', 'unset-alias', 'missing'],
    ['config', 'remove', 'git@example.com:o/missing.git'],
    ['config', 'set-default-host', 'example.com'],
    ['config', 'set-clone-mode', 'grouped'],
  ])('all config mutations preview effective config without creating files: %j', (...args) => {
    const root = makeRoot('gwm-all-previews-');
    const result = runCli(root, [...args, '--dry-run', '--json']);
    expect(result.status).toBe(0);
    expect(parseJson(result.stdout).data).toMatchObject({
      file: join(root, '.gwm-config.json'),
      dryRun: true,
      config: expect.any(Object),
      effectiveConfig: expect.any(Object),
    });
    expect(existsSync(join(root, '.gwm-config.json'))).toBe(false);
  });

  it('text config dry-run prints effective preview rather than claiming a write', () => {
    const root = makeRoot('gwm-text-preview-');
    const result = runCli(root, ['config', 'set-dir', 'managed', '--dry-run']);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('effectiveConfig');
    expect(result.stdout).not.toContain('已写入');
    expect(existsSync(join(root, '.gwm-config.json'))).toBe(false);
  });

  it('global config preview reports the active cwd context even when root isolates it', () => {
    const root = makeRoot('gwm-global-preview-context-');
    const project = join(root, 'project');
    mkdirSync(project);
    writeFileSync(join(project, '.gwm-config.json'), JSON.stringify({ root: true, cloneDir: '.' }));
    const result = runCli(root, [
      '--cwd',
      project,
      'config',
      'set-dir',
      'global',
      '--global',
      '--dry-run',
      '--json',
    ]);
    expect(result.status).toBe(0);
    expect(parseJson(result.stdout).data).toMatchObject({
      file: join(root, 'home', '.gwm-config.json'),
      config: { cloneDir: 'global' },
      effectiveConfig: { cloneDir: join(root, 'project') },
    });
    expect(existsSync(join(root, 'home', '.gwm-config.json'))).toBe(false);
  });

  it('skills get core JSON contains one envelope', () => {
    const root = makeRoot('gwm-skill-get-json-');
    const result = runCli(root, ['skills', 'get', 'core', '--json']);
    expect(result.status).toBe(0);
    expect(parseJson(result.stdout).data).toMatchObject({
      name: 'core',
      content: expect.stringContaining('# gwm AI'),
    });
  });

  it.each(['1junk', '-1', '1.5', 'NaN', '9007199254740992'])(
    'rejects invalid numeric inputs %s',
    value => {
      const root = makeRoot('gwm-numbers-');
      for (const args of [['import', root, '--dry-run', '--max-depth', value]]) {
        const result = runCli(root, [...args, '--json']);
        expect(result.status).not.toBe(0);
        expect(parseJson(result.stdout).error).toMatchObject({ code: 'INVALID_ARGUMENT' });
      }
    },
  );

  it('skills captures subprocess logs and explicitly selects project and agent', () => {
    const root = makeRoot('gwm-skill-clean-');
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'npx'),
      '#!/bin/sh\nprintf "installer stdout\\n"\nprintf "installer stderr\\n" >&2\nprintf "%s\\n" "$@" > "$HOME/args"\n',
      { mode: 0o755 },
    );
    const result = spawnSync(
      process.execPath,
      [cliEntry, 'skills', 'install', '--scope', 'project', '--agent', 'codex', '--json'],
      {
        cwd: root,
        env: { ...process.env, HOME: join(root, 'home'), PATH: `${bin}:${process.env.PATH}` },
        encoding: 'utf8',
      },
    );
    expect(result.status).toBe(0);
    expect(parseJson(result.stdout).data).toMatchObject({
      scope: 'project',
      agent: 'codex',
      scopeSource: 'explicit',
    });
    expect(result.stderr).toContain('installer stdout');
    expect(result.stderr).toContain('installer stderr');
    expect(readFileSync(join(root, 'home', 'args'), 'utf8')).not.toContain('\n-g\n');
  });
});

describe('CLI JSON envelope', () => {
  it('--help/help 输出帮助且退出码为 0，不泄漏 commander 内部文本', () => {
    const root = makeRoot('gwm-cli-help-');

    const direct = runCli(root, ['config', 'add', '--help']);

    expect(direct.status).toBe(0);
    expect(direct.stdout).toContain('Usage: gwm config add');
    expect(direct.stdout).not.toContain('(outputHelp)');
    expect(direct.stdout).not.toContain('undefined');
    expect(direct.stderr).toBe('');

    const rootHelp = runCli(root, ['--help']);

    expect(rootHelp.status).toBe(0);
    expect(rootHelp.stdout).toContain('Usage: gwm');
    expect(rootHelp.stdout).not.toContain('(outputHelp)');
    expect(rootHelp.stdout).not.toContain('undefined');
    expect(rootHelp.stderr).toBe('');

    const helpCommand = runCli(root, ['help', 'config']);

    expect(helpCommand.status).toBe(0);
    expect(helpCommand.stdout).toContain('Usage: gwm config');
    expect(helpCommand.stdout).not.toContain('(outputHelp)');
    expect(helpCommand.stdout).not.toContain('undefined');
    expect(helpCommand.stderr).toBe('');
  });

  it('get/path/list/config list 成功时输出 primary/branch/slot AI 字段', () => {
    const root = makeRoot('gwm-cli-json-success-');
    const { source, url } = createSourceRepo(root);
    git(['checkout', '-b', 'slot-start'], { cwd: source });
    writeFileSync(join(source, 'SLOT.md'), 'slot\n');
    git(['add', 'SLOT.md'], { cwd: source });
    git(['commit', '-m', 'slot'], { cwd: source });
    git(['checkout', 'main'], { cwd: source });
    const cloneDir = join(root, 'managed');
    writeFileSync(join(root, '.gwm-config.json'), JSON.stringify({ cloneDir }));

    const get = runCli(root, ['get', url, '--json']);
    expect(get.status).toBe(0);
    const getEnvelope = parseJson(get.stdout);
    expect(getEnvelope).toMatchObject({ ok: true, error: null });
    expect(getEnvelope.data).toMatchObject({
      url,
      checkoutKind: 'primary',
      cloneMode: 'standard',
      branch: 'main',
      primary: expect.any(String),
      worktree: expect.any(String),
      created: true,
      dirty: false,
    });

    const branch = runCli(root, ['get', url, '--worktree', 'release', '--json']);
    expect(branch.status).toBe(0);
    expect(parseJson(branch.stdout).data).toMatchObject({
      checkoutKind: 'branch',
      branch: 'release',
      worktree: expect.stringContaining('@release'),
    });

    const slot = runCli(root, [
      'get',
      url,
      '--slot',
      'ai-task',
      '--branch',
      'feat/slot-task',
      '--from',
      'slot-start',
      '--json',
    ]);
    expect(slot.status).toBe(0);
    expect(parseJson(slot.stdout).data).toMatchObject({
      checkoutKind: 'slot',
      slot: 'ai-task',
      branch: 'feat/slot-task',
      worktree: expect.stringContaining('@@ai-task'),
    });

    const path = runCli(root, ['path', url, '--json']);
    expect(path.status).toBe(0);
    expect(parseJson(path.stdout).data).toMatchObject({
      checkoutKind: 'primary',
      primary: expect.any(String),
      cloned: true,
    });

    const list = runCli(root, ['list', '--json']);
    expect(list.status).toBe(0);
    expect(parseJson(list.stdout).data).toMatchObject({
      repos: [
        expect.objectContaining({
          repo: 'repo',
          cloneMode: 'standard',
          remote: url,
          primary: expect.any(String),
        }),
      ],
    });

    const config = runCli(root, ['config', 'list', '--json']);
    expect(config.status).toBe(0);
    expect(parseJson(config.stdout).data).toMatchObject({ cloneDir, defaultCloneMode: 'standard' });
  });

  it('失败时输出 JSON error envelope 并设置非零退出码', () => {
    const root = makeRoot('gwm-cli-json-failure-');
    const { url } = createSourceRepo(root);
    writeFileSync(join(root, '.gwm-config.json'), JSON.stringify({ cloneDir: join(root, 'm') }));
    const get = runCli(root, ['get', url, '--json']);
    const worktree = (parseJson(get.stdout).data as { worktree: string }).worktree;
    writeFileSync(join(worktree, 'README.md'), 'local dirty\n');

    const update = runCli(root, ['update', url, '--json']);

    expect(update.status).not.toBe(0);
    expect(parseJson(update.stdout)).toMatchObject({
      ok: false,
      data: null,
      error: { code: 'WORKTREE_DIRTY', message: expect.stringContaining('--force') },
    });
    expect(update.stderr).toBe('');
  });

  it('status/doctor/resolve 支持 JSON 输出', () => {
    const root = makeRoot('gwm-cli-json-extra-');
    const { url } = createSourceRepo(root);
    writeFileSync(
      join(root, '.gwm-config.json'),
      JSON.stringify({
        cloneDir: join(root, 'managed'),
        repos: { [url]: { preferredBranch: 'main', packages: ['@scope/pkg'] } },
      }),
    );
    runCli(root, ['get', url, '--json']);

    expect(parseJson(runCli(root, ['status', url, '--json']).stdout).data).toMatchObject({
      url,
      checkoutKind: 'primary',
      branch: 'main',
      upstream: 'origin/main',
      ahead: 0,
      behind: 0,
      dirty: false,
    });
    expect(parseJson(runCli(root, ['doctor', url, '--json']).stdout).data).toMatchObject({
      healthy: true,
    });
    expect(
      parseJson(runCli(root, ['resolve', '--import', '@scope/pkg/sub/path', '--json']).stdout).data,
    ).toMatchObject({ gitUrl: url, packageName: '@scope/pkg', importSubpath: 'sub/path' });
  });

  it('config list 的 repos 附带本地路径与 cloned；path 对未 clone 目标返回 cloned=false', () => {
    const root = makeRoot('gwm-cli-json-config-placement-');
    const { url } = createSourceRepo(root);
    writeFileSync(
      join(root, '.gwm-config.json'),
      JSON.stringify({
        cloneDir: join(root, 'managed'),
        repos: {
          [url]: { description: '后端服务', category: 'backend', packages: ['@scope/api'] },
        },
      }),
    );

    // 尚未 clone：config list 里 cloned=false，path 也报 cloned=false
    const before = parseJson(runCli(root, ['config', 'list', '--json']).stdout).data as {
      repos: Record<string, { description: string; primary: string; cloned: boolean }>;
    };
    expect(before.repos[url]).toMatchObject({
      description: '后端服务',
      primary: expect.any(String),
      cloned: false,
    });
    expect(parseJson(runCli(root, ['path', url, '--json']).stdout).data).toMatchObject({
      cloned: false,
    });

    // clone 后：cloned=true，且 primary 指向真实工作目录
    runCli(root, ['get', url, '--json']);
    const after = parseJson(runCli(root, ['config', 'list', '--json']).stdout).data as {
      repos: Record<string, { primary: string; cloned: boolean }>;
    };
    expect(after.repos[url].cloned).toBe(true);
    expect(existsSync(join(after.repos[url].primary, '.git'))).toBe(true);
  });

  it('path/status/doctor 支持 exact repo、group/repo 与 host/group/repo 仓库引用', () => {
    const root = makeRoot('gwm-cli-repo-ref-');
    const remote = 'git@git.example.com:acme/tui.git';
    const managedPath = createManagedRepoWithRemote(root, remote);
    writeFileSync(
      join(root, '.gwm-config.json'),
      JSON.stringify({ cloneDir: join(root, 'managed'), aliases: { 'git.example.com': '' } }),
    );

    const byRepo = runCli(root, ['path', 'tui', '--json']);
    expect(byRepo.status).toBe(0);
    expect(parseJson(byRepo.stdout).data).toMatchObject({
      url: remote,
      path: managedPath,
      cloned: true,
      repoRef: expect.objectContaining({ input: 'tui', matchedBy: 'repo' }),
    });

    const byGroup = runCli(root, ['status', 'acme/tui', '--json']);
    expect(byGroup.status).toBe(0);
    expect(parseJson(byGroup.stdout).data).toMatchObject({
      url: remote,
      worktree: managedPath,
      dirty: false,
      repoRef: expect.objectContaining({ input: 'acme/tui', matchedBy: 'owner-repo' }),
    });

    const byHost = runCli(root, ['doctor', 'git.example.com/acme/tui', '--json']);
    expect(byHost.status).toBe(0);
    expect(parseJson(byHost.stdout).data).toMatchObject({
      healthy: true,
      status: expect.objectContaining({ url: remote }),
    });
  });

  it('repo-ref 只做精确解析：模糊、package/import、无匹配和多匹配返回稳定错误', () => {
    const root = makeRoot('gwm-cli-repo-ref-errors-');
    createManagedRepoWithRemote(root, 'git@git.example.com:acme/tui.git');
    const otherPath = join(root, 'managed', 'other', 'tui');
    mkdirSync(otherPath, { recursive: true });
    git(['init', '-b', 'main'], { cwd: otherPath });
    git(['remote', 'add', 'origin', 'git@git.example.com:other/tui.git'], {
      cwd: otherPath,
    });
    writeFileSync(
      join(root, '.gwm-config.json'),
      JSON.stringify({ cloneDir: join(root, 'managed'), aliases: { 'git.example.com': '' } }),
    );

    const fuzzy = runCli(root, ['status', 'tu', '--json']);
    expect(fuzzy.status).not.toBe(0);
    expect(parseJson(fuzzy.stdout)).toMatchObject({
      ok: false,
      error: { code: 'NO_REPO_REF_MATCH', details: { repoRef: 'tu' } },
    });

    const packageLike = runCli(root, ['status', '@vuact/tui', '--json']);
    expect(packageLike.status).not.toBe(0);
    expect(parseJson(packageLike.stdout)).toMatchObject({
      ok: false,
      error: { code: 'NO_REPO_REF_MATCH', details: { repoRef: '@vuact/tui' } },
    });

    const ambiguous = runCli(root, ['path', 'tui', '--json']);
    expect(ambiguous.status).not.toBe(0);
    expect(parseJson(ambiguous.stdout)).toMatchObject({
      ok: false,
      error: { code: 'AMBIGUOUS_REPO_REF', details: { repoRef: 'tui' } },
    });
  });

  it('search 搜索本地已管理仓库候选且不产生副作用', () => {
    const root = makeRoot('gwm-cli-search-');
    const remote = 'git@git.example.com:acme/tui.git';
    const managedPath = createManagedRepoWithRemote(root, remote);
    writeFileSync(
      join(root, '.gwm-config.json'),
      JSON.stringify({ cloneDir: join(root, 'managed') }),
    );

    const result = runCli(root, ['search', 'TUI', '--json']);

    expect(result.status).toBe(0);
    expect(parseJson(result.stdout)).toMatchObject({
      ok: true,
      error: null,
      data: {
        query: 'TUI',
        matches: [
          expect.objectContaining({
            host: 'git.example.com',
            owner: 'acme',
            repo: 'tui',
            remote,
            path: managedPath,
          }),
        ],
      },
    });
    expect(existsSync(join(root, 'managed', 'TUI'))).toBe(false);
  });

  it('defaultHost 只用于 group/repo 补全，不用于 bare repo 或 update 未 clone 仓库', () => {
    const root = makeRoot('gwm-cli-default-host-');
    writeFileSync(
      join(root, '.gwm-config.json'),
      JSON.stringify({
        cloneDir: join(root, 'managed'),
        defaultHost: 'git.example.com',
        aliases: { 'git.example.com': '' },
      }),
    );

    const byGroup = runCli(root, ['path', 'acme/tui', '--json']);
    expect(byGroup.status).toBe(0);
    expect(parseJson(byGroup.stdout).data).toMatchObject({
      url: 'git@git.example.com:acme/tui.git',
      path: join(root, 'managed', 'acme', 'tui'),
      cloned: false,
      repoRef: expect.objectContaining({ input: 'acme/tui', source: 'default-host' }),
    });

    const byBareRepo = runCli(root, ['path', 'tui', '--json']);
    expect(byBareRepo.status).not.toBe(0);
    expect(parseJson(byBareRepo.stdout)).toMatchObject({
      ok: false,
      error: { code: 'NO_REPO_REF_MATCH' },
    });

    const update = runCli(root, ['update', 'acme/tui', '--json']);
    expect(update.status).not.toBe(0);
    expect(parseJson(update.stdout)).toMatchObject({
      ok: false,
      error: { code: 'REPO_MISSING' },
    });
  });

  it('get 拒绝无法精确解析的 repo-ref，不猜测 URL clone', () => {
    const root = makeRoot('gwm-cli-get-ref-reject-');
    writeFileSync(
      join(root, '.gwm-config.json'),
      JSON.stringify({ cloneDir: join(root, 'managed') }),
    );

    const byRepo = runCli(root, ['get', 'tui', '--json']);
    expect(byRepo.status).not.toBe(0);
    expect(parseJson(byRepo.stdout)).toMatchObject({
      ok: false,
      error: { code: 'NO_REPO_REF_MATCH' },
    });

    const byGroup = runCli(root, ['get', 'acme/tui', '--json']);
    expect(byGroup.status).not.toBe(0);
    expect(parseJson(byGroup.stdout)).toMatchObject({
      ok: false,
      error: { code: 'NO_REPO_REF_MATCH' },
    });
    expect(existsSync(join(root, 'managed'))).toBe(false);
  });

  it('get 要求 --from 与目标分支成对使用', () => {
    const root = makeRoot('gwm-cli-json-exclusive-');
    const { url } = createSourceRepo(root);
    writeFileSync(join(root, '.gwm-config.json'), JSON.stringify({ cloneDir: join(root, 'm') }));

    const both = runCli(root, ['get', url, '--worktree', 'release', '--slot', 'x', '--json']);
    expect(both.status).not.toBe(0);
    expect(parseJson(both.stdout)).toMatchObject({
      ok: false,
      error: { code: 'INVALID_ARGUMENT' },
    });

    const onlyFrom = runCli(root, ['get', url, '--from', 'release', '--json']);
    expect(onlyFrom.status).not.toBe(0);
    expect(parseJson(onlyFrom.stdout)).toMatchObject({
      ok: false,
      error: { code: 'INVALID_ARGUMENT' },
    });

    const slotWithoutBranch = runCli(root, [
      'get',
      url,
      '--slot',
      'x',
      '--from',
      'release',
      '--json',
    ]);
    expect(slotWithoutBranch.status).not.toBe(0);
    expect(parseJson(slotWithoutBranch.stdout)).toMatchObject({
      ok: false,
      error: { code: 'INVALID_ARGUMENT' },
    });
  });

  it('空串 alias 让 CLI get 使用扁平路径，list/path JSON 仍可识别仓库', () => {
    const root = makeRoot('gwm-cli-json-flat-alias-');
    const { url } = createSourceRepo(root);
    const cloneDir = join(root, 'managed');
    const parsed = parseGitUrl(url);
    writeFileSync(
      join(root, '.gwm-config.json'),
      JSON.stringify({ cloneDir, aliases: { [parsed.host]: '' } }),
    );

    const get = runCli(root, ['get', url, '--json']);
    expect(get.status).toBe(0);
    const expectedPrimary = join(cloneDir, parsed.owner, parsed.repo);
    expect(parseJson(get.stdout).data).toMatchObject({
      primary: expectedPrimary,
      path: expectedPrimary,
      repoRoot: expectedPrimary,
    });

    const list = runCli(root, ['list', '--json']);
    expect(list.status).toBe(0);
    const listData = parseJson(list.stdout).data as {
      repos: Array<{ repo: string; remote?: string }>;
    };
    const found = listData.repos.find(repo => repo.remote === url);
    expect(found).toBeDefined();
    expect(found).toMatchObject({ repo: 'repo', remote: url });

    const path = runCli(root, ['path', url, '--json']);
    expect(path.status).toBe(0);
    expect(parseJson(path.stdout).data).toMatchObject({ cloned: true });
  });

  it('host/owner 组空串 alias 让 CLI get 直接落到 cloneDir 下', () => {
    const root = makeRoot('gwm-cli-json-group-flat-alias-');
    const { url } = createSourceRepo(root);
    const cloneDir = join(root, 'workdir');
    const parsed = parseGitUrl(url);
    writeFileSync(
      join(root, '.gwm-config.json'),
      JSON.stringify({ cloneDir, aliases: { [`${parsed.host}/${parsed.owner}`]: '' } }),
    );

    const get = runCli(root, ['get', url, '--json']);
    expect(get.status).toBe(0);
    const expectedPrimary = join(cloneDir, parsed.repo);
    expect(parseJson(get.stdout).data).toMatchObject({
      primary: expectedPrimary,
      path: expectedPrimary,
      repoRoot: expectedPrimary,
    });

    const list = runCli(root, ['list', '--json']);
    expect(list.status).toBe(0);
    const listData = parseJson(list.stdout).data as {
      repos: Array<{ repo: string; remote?: string }>;
    };
    expect(listData.repos.find(repo => repo.remote === url)).toMatchObject({ repo: 'repo' });
  });

  it('root: true 截断全局配置，组级 alias 不与全局 host 空串冲突', () => {
    const root = makeRoot('gwm-cli-root-config-');
    const { url } = createSourceRepo(root);
    const parsed = parseGitUrl(url);
    const workdir = join(root, 'workdir');
    mkdirSync(workdir, { recursive: true });
    writeFileSync(
      join(workdir, '.gwm-config.json'),
      JSON.stringify({
        root: true,
        cloneDir: '.',
        aliases: { [`${parsed.host}/${parsed.owner}`]: '' },
      }),
    );
    // 全局配置里的 host 空串若不隔离，会与本地的组空串触发 ALIAS_CONFLICT。
    writeFileSync(
      join(root, 'home', '.gwm-config.json'),
      JSON.stringify({ cloneDir: join(root, 'global-repos'), aliases: { [parsed.host]: '' } }),
    );

    const get = runCli(workdir, ['get', url, '--json']);
    expect(get.status).toBe(0);
    const expectedPrimary = join(workdir, parsed.repo);
    expect(parseJson(get.stdout).data).toMatchObject({ primary: expectedPrimary });

    const path = runCli(workdir, ['path', url, '--json']);
    expect(path.status).toBe(0);
    expect(parseJson(path.stdout).data).toMatchObject({
      path: expectedPrimary,
      configRoot: join(workdir, '.gwm-config.json'),
      globalLoaded: false,
    });

    const chain = runCli(workdir, ['config', 'show-chain', '--json']);
    expect(chain.status).toBe(0);
    expect(parseJson(chain.stdout).data).toMatchObject({
      root: join(workdir, '.gwm-config.json'),
      stoppedByRoot: true,
      globalLoaded: false,
    });
  }, 20000); // CI 慢环境要起 3 个 CLI 子进程，默认 5s 容易超时。

  it('root 配置缺少 cloneDir 时返回 CONFIG_ROOT_INVALID', () => {
    const root = makeRoot('gwm-cli-root-no-dir-');
    writeFileSync(join(root, '.gwm-config.json'), JSON.stringify({ root: true }));

    const validate = runCli(root, ['config', 'validate', '--json']);
    expect(validate.status).not.toBe(0);
    expect(parseJson(validate.stdout).error).toMatchObject({ code: 'CONFIG_ROOT_INVALID' });
  });

  it('全局配置声明 root 时返回 CONFIG_ROOT_INVALID', () => {
    const root = makeRoot('gwm-cli-global-root-');
    writeFileSync(
      join(root, 'home', '.gwm-config.json'),
      JSON.stringify({ root: true, cloneDir: join(root, 'global-repos') }),
    );

    const validate = runCli(root, ['config', 'validate', '--json']);
    expect(validate.status).not.toBe(0);
    expect(parseJson(validate.stdout).error).toMatchObject({ code: 'CONFIG_ROOT_INVALID' });
  });

  it('config set-alias 允许通过 CLI 写入空串 alias', () => {
    const root = makeRoot('gwm-cli-json-set-empty-alias-');
    const setAlias = runCli(root, ['config', 'set-alias', 'git.example.com', '', '--json']);

    expect(setAlias.status).toBe(0);
    expect(parseJson(setAlias.stdout)).toMatchObject({
      ok: true,
      error: null,
      data: { file: join(root, '.gwm-config.json') },
    });

    const config = runCli(root, ['config', 'list', '--json']);
    expect(config.status).toBe(0);
    expect(parseJson(config.stdout).data).toMatchObject({
      aliases: { 'git.example.com': '' },
    });
  });

  it('config init 显式初始化 default preset，默认写全局，--local 写本地，已存在需 force', () => {
    const root = makeRoot('gwm-cli-config-init-');
    const globalFile = join(root, 'home', '.gwm-config.json');
    const localFile = join(root, '.gwm-config.json');

    const first = runCli(root, ['config', 'init', '--preset', 'default', '--json']);
    expect(first.status).toBe(0);
    expect(parseJson(first.stdout)).toMatchObject({
      ok: true,
      error: null,
      data: {
        file: globalFile,
        preset: 'default',
        scope: 'global',
        overwritten: false,
        config: {
          aliases: {
            'github.com': 'github',
          },
        },
      },
    });
    expect(JSON.parse(readFileSync(globalFile, 'utf8'))).toMatchObject({
      aliases: {
        'github.com': 'github',
      },
    });

    const duplicate = runCli(root, ['config', 'init', '--preset', 'default', '--json']);
    expect(duplicate.status).not.toBe(0);
    expect(parseJson(duplicate.stdout)).toMatchObject({
      ok: false,
      data: null,
      error: { code: 'CONFIG_EXISTS', details: { file: globalFile } },
    });

    writeFileSync(globalFile, JSON.stringify({ aliases: { 'github.com': 'gh' } }));
    const forced = runCli(root, ['config', 'init', '--preset', 'default', '--force', '--json']);
    expect(forced.status).toBe(0);
    expect(parseJson(forced.stdout).data).toMatchObject({ overwritten: true });
    expect(JSON.parse(readFileSync(globalFile, 'utf8')).aliases).toMatchObject({
      'github.com': 'github',
    });

    const local = runCli(root, ['config', 'init', '--preset', 'default', '--local', '--json']);
    expect(local.status).toBe(0);
    expect(parseJson(local.stdout).data).toMatchObject({
      file: localFile,
      scope: 'local',
      overwritten: false,
    });
    expect(JSON.parse(readFileSync(localFile, 'utf8')).aliases).toMatchObject({
      'github.com': 'github',
    });
  });

  it('config 子命令树支持 add/list/get-dir/set-alias/set-clone-mode/remove', () => {
    const root = makeRoot('gwm-cli-config-subcommands-');
    const url = 'git@example.com:owner/repo.git';

    const add = runCli(root, [
      'config',
      'add',
      url,
      '--branch',
      'release',
      '--desc',
      '示例仓库',
      '--category',
      'internal',
      '--package',
      '@scope/pkg',
      '--clone-mode',
      'grouped',
      '--json',
    ]);
    expect(add.status).toBe(0);
    expect(parseJson(add.stdout)).toMatchObject({
      ok: true,
      error: null,
      data: { file: join(root, '.gwm-config.json') },
    });

    const list = runCli(root, ['config', 'list', '--json']);
    expect(list.status).toBe(0);
    expect(parseJson(list.stdout).data).toMatchObject({
      repos: {
        [url]: {
          preferredBranch: 'release',
          description: '示例仓库',
          category: 'internal',
          packages: ['@scope/pkg'],
          cloneMode: 'grouped',
        },
      },
    });

    const getDir = runCli(root, ['config', 'get-dir', '--json']);
    expect(getDir.status).toBe(0);
    expect(parseJson(getDir.stdout).data).toMatchObject({
      cloneDir: expect.stringContaining('.gwm/repos'),
    });

    const setAlias = runCli(root, ['config', 'set-alias', 'github.com', 'github', '--json']);
    expect(setAlias.status).toBe(0);
    expect(parseJson(runCli(root, ['config', 'list', '--json']).stdout).data).toMatchObject({
      aliases: { 'github.com': 'github' },
    });

    const setCloneMode = runCli(root, ['config', 'set-clone-mode', 'standard', '--json']);
    expect(setCloneMode.status).toBe(0);
    expect(parseJson(runCli(root, ['config', 'list', '--json']).stdout).data).toMatchObject({
      defaultCloneMode: 'standard',
    });

    const remove = runCli(root, ['config', 'remove', url, '--json']);
    expect(remove.status).toBe(0);
    expect(parseJson(remove.stdout).data).toMatchObject({ removed: true });
  });

  it('config 支持 set-dir、set-default-host、unset-alias、validate 与 cloneNote', () => {
    const root = makeRoot('gwm-cli-config-complete-');
    const url = 'git@example.com:owner/repo.git';

    expect(runCli(root, ['config', 'set-dir', 'managed', '--json']).status).toBe(0);
    expect(runCli(root, ['config', 'set-default-host', 'git.example.com', '--json']).status).toBe(
      0,
    );
    expect(runCli(root, ['config', 'set-alias', 'github.com', 'github', '--json']).status).toBe(0);
    expect(runCli(root, ['config', 'add', url, '--clone-note', '需要权限', '--json']).status).toBe(
      0,
    );

    const unset = runCli(root, ['config', 'unset-alias', 'github.com', '--json']);
    expect(unset.status).toBe(0);
    expect(parseJson(unset.stdout).data).toMatchObject({ removed: true });

    const validate = runCli(root, ['config', 'validate', '--json']);
    expect(validate.status).toBe(0);
    expect(parseJson(validate.stdout).data).toMatchObject({ valid: true });

    expect(parseJson(runCli(root, ['config', 'list', '--json']).stdout).data).toMatchObject({
      cloneDir: join(root, 'managed'),
      defaultHost: 'git.example.com',
      aliases: {},
      repos: { [url]: { cloneNote: '需要权限' } },
    });
  });

  it('ensure 允许通过 defaultHost 明确获取 group/repo', () => {
    const root = makeRoot('gwm-cli-ensure-');
    const { url } = createSourceRepo(root);
    const cloneDir = join(root, 'managed');
    writeFileSync(
      join(root, '.gwm-config.json'),
      JSON.stringify({ cloneDir, repos: { [url]: {} } }),
    );

    const result = runCli(root, ['ensure', 'repo', '--json']);

    expect(result.status).toBe(0);
    expect(parseJson(result.stdout).data).toMatchObject({
      checkoutKind: 'primary',
      created: true,
      repoRef: expect.objectContaining({ source: 'config' }),
    });
  });

  it('skills get core 使用多级子命令输出内置文档', () => {
    const root = makeRoot('gwm-cli-skills-subcommands-');

    const result = runCli(root, ['skills', 'get', 'core']);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('# gwm AI 核心工作流');
    expect(result.stdout).toContain('gwm get <url> --json');
    expect(result.stdout).not.toContain('cac');
  });

  it('skills install --dry-run 输出将执行的 npx skills add 命令', () => {
    const root = makeRoot('gwm-cli-skills-install-dry-run-');

    const result = runCli(root, ['skills', 'install', '--dry-run']);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('npx --yes skills add');
    expect(result.stdout).toContain('packages/gwm/skill');
    expect(result.stdout).toContain("-g -a '*' -y");
    expect(result.stderr).toBe('');
  });

  it('skills install 支持 -- 后参数透传给 npx skills add', () => {
    const root = makeRoot('gwm-cli-skills-install-passthrough-');

    const result = runCli(root, ['skills', 'install', '--dry-run', '--', '-a', 'cursor']);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('-g -y -a cursor');
    expect(result.stdout).not.toContain("-a '*'");
    expect(result.stderr).toBe('');
  });

  it('skills install --json --dry-run 输出 JSON envelope', () => {
    const root = makeRoot('gwm-cli-skills-install-json-');

    const result = runCli(root, ['skills', 'install', '--dry-run', '--json']);

    expect(result.status).toBe(0);
    const envelope = parseJson(result.stdout);
    expect(envelope).toMatchObject({
      ok: true,
      error: null,
      data: {
        dryRun: true,
        exitCode: 0,
      },
    });
    const data = envelope.data as { command: string[] };
    expect(data.command.slice(0, 4)).toEqual(['npx', '--yes', 'skills', 'add']);
  });

  it('JSON 模式下解析错误也输出 error envelope', () => {
    const root = makeRoot('gwm-cli-json-parse-error-');

    const result = runCli(root, ['config', 'add', '--json']);

    expect(result.status).not.toBe(0);
    expect(parseJson(result.stdout)).toMatchObject({
      ok: false,
      data: null,
      error: { code: expect.any(String), message: expect.stringContaining('url') },
    });
    expect(result.stderr).toBe('');
  });

  it('grouped cloneMode 在 JSON 输出中返回 @main primary', () => {
    const root = makeRoot('gwm-cli-json-grouped-');
    const { url } = createSourceRepo(root);
    const cloneDir = join(root, 'managed');
    writeFileSync(
      join(root, '.gwm-config.json'),
      JSON.stringify({ cloneDir, defaultCloneMode: 'grouped' }),
    );

    const get = runCli(root, ['get', url, '--json']);
    expect(get.status).toBe(0);
    const data = parseJson(get.stdout).data as { cloneMode: string; path: string; primary: string };
    expect(data).toMatchObject({ cloneMode: 'grouped' });
    expect(data.path).toBe(data.primary);
    expect(data.path.endsWith('/@main')).toBe(true);

    expect(parseJson(runCli(root, ['config', 'list', '--json']).stdout).data).toMatchObject({
      cloneDir,
      defaultCloneMode: 'grouped',
    });
  });
});

describe('Task 3 consistent CLI acquisition', () => {
  it.each(['get', 'ensure'])('%s accepts exact refs and matching checkout options', command => {
    const root = makeRoot('gwm-acquire-ref-');
    const { url } = createSourceRepo(root);
    writeFileSync(
      join(root, '.gwm-config.json'),
      JSON.stringify({ root: true, cloneDir: 'managed', repos: { [url]: {} } }),
    );
    const result = runCli(root, [
      command,
      'repo',
      '--worktree',
      'task',
      '--from',
      'main',
      '--json',
    ]);
    expect(parseJson(result.stdout)).toMatchObject({
      ok: true,
      data: { branch: 'task', checkoutKind: 'branch', empty: false, unborn: false },
    });
    expect(result.status).toBe(0);
    const slot = runCli(root, [
      command,
      url,
      '--slot',
      'agent',
      '--branch',
      'slot-task',
      '--from',
      'main',
      '--json',
    ]);
    expect(parseJson(slot.stdout)).toMatchObject({
      ok: true,
      data: { branch: 'slot-task', slot: 'agent' },
    });
  });

  it('ensure accepts an unconfigured full URL', () => {
    const root = makeRoot('gwm-ensure-url-');
    const { url } = createSourceRepo(root);
    writeFileSync(
      join(root, '.gwm-config.json'),
      JSON.stringify({ root: true, cloneDir: 'managed' }),
    );
    const result = runCli(root, ['ensure', url, '--json']);
    expect(parseJson(result.stdout)).toMatchObject({
      ok: true,
      data: { checkoutKind: 'primary', branch: 'main' },
    });
    // Real clone + subprocess spawn: CI runners need more than the 5s default.
  }, 60000);

  it.each(['doctor', 'status', 'path'])(
    '%s accepts slot branch selectors without switching existing slots',
    command => {
      const root = makeRoot('gwm-query-selector-');
      const { url } = createSourceRepo(root);
      writeFileSync(
        join(root, '.gwm-config.json'),
        JSON.stringify({ root: true, cloneDir: 'managed' }),
      );
      const missing = runCli(root, [
        command,
        url,
        '--slot',
        'agent',
        '--branch',
        'release',
        '--json',
      ]);
      const data = parseJson(missing.stdout).data!;
      expect(missing.status).toBe(0);
      expect(command === 'doctor' ? data.status : data).toMatchObject({ branch: 'release' });
      expect(
        runCli(root, ['get', url, '--slot', 'agent', '--branch', 'release', '--json']).status,
      ).toBe(0);
      const existing = parseJson(
        runCli(root, [command, url, '--slot', 'agent', '--branch', 'main', '--json']).stdout,
      ).data!;
      expect(command === 'doctor' ? existing.status : existing).toMatchObject({
        branch: 'release',
      });
      for (const flags of [
        ['--branch', 'main'],
        ['--slot', 'agent', '--worktree', 'release', '--branch', 'main'],
      ]) {
        expect(parseJson(runCli(root, [command, url, ...flags, '--json']).stdout)).toMatchObject({
          ok: false,
          error: { code: 'INVALID_ARGUMENT' },
        });
      }
    },
  );

  it('fetch and status --refresh update refs only', () => {
    const root = makeRoot('gwm-cli-freshness-');
    const { source, url } = createSourceRepo(root);
    writeFileSync(
      join(root, '.gwm-config.json'),
      JSON.stringify({ root: true, cloneDir: 'managed' }),
    );
    const first = parseJson(runCli(root, ['get', url, '--json']).stdout).data!;
    writeFileSync(join(first.path as string, 'README.md'), 'dirty');
    writeFileSync(join(source, 'README.md'), 'v2');
    git(['add', '.'], { cwd: source });
    git(['commit', '-m', 'v2'], { cwd: source });
    expect(parseJson(runCli(root, ['status', url, '--json']).stdout).data).toMatchObject({
      behind: 0,
    });
    const refreshed = runCli(root, ['status', url, '--refresh', '--json']);
    expect(parseJson(refreshed.stdout).data).toMatchObject({
      behind: 1,
      dirty: true,
      head: first.head,
    });
    expect(parseJson(runCli(root, ['fetch', url, '--json']).stdout)).toMatchObject({ ok: true });
    expect(readFileSync(join(first.path as string, 'README.md'), 'utf8')).toBe('dirty');
  });
});

describe('CLI 命令注册表', () => {
  it('KNOWN_COMMANDS 与真实注册的顶层命令一致', async () => {
    const { createProgram, KNOWN_COMMANDS } = await import('../cli.js');
    const program = await createProgram();
    const registered = new Set(program.commands.map(command => command.name()));
    // `help` 由 commander 内置，不在 commands 里。
    registered.add('help');
    // 懒加载只影响 sweep 是否注册，不影响这张表：漏同步会让 `gwm help <新命令>`
    // 退化成顶层帮助，所以这里要求两边严格相等。
    expect([...registered].sort()).toEqual([...KNOWN_COMMANDS].sort());
  });
});
