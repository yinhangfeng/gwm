import {
  existsSync,
  linkSync,
  lstatSync,
  symlinkSync,
  readlinkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  configAdd,
  configGetDir,
  configInit,
  configList,
  configSetDefaultCloneMode,
  configSetAlias,
  configSetDir,
} from '../config-commands.js';
import {
  CONFIG_FILE_NAME,
  discoverConfigs,
  expandHome,
  findOwningConfig,
  loadConfig,
  mergeConfigs,
  parseJsonc,
  resolveLocalConfigPath,
  resolveRepoContext,
} from '../config.js';
import { repoDir } from '../paths.js';
import type { LoadedConfig } from '../types.js';

describe('worktree encoding configuration', () => {
  it('inherits encoding from repository owner, ignoring closer unrelated defaults', () => {
    const chain: LoadedConfig[] = [
      {
        filePath: '/root/near/.gwm-config.json',
        isGlobal: false,
        config: { worktreeEncoding: 'legacy' },
      },
      {
        filePath: '/root/.gwm-config.json',
        isGlobal: false,
        config: {
          worktreeEncoding: 'escaped',
          repos: { url: {}, override: { worktreeEncoding: 'legacy' } },
        },
      },
    ];
    const resolved = mergeConfigs(chain);
    expect(resolved.worktreeEncoding).toBe('legacy');
    expect(resolveRepoContext(resolved, 'url').worktreeEncoding).toBe('escaped');
    expect(resolveRepoContext(resolved, 'override').worktreeEncoding).toBe('legacy');
    expect(resolveRepoContext(resolved, 'unknown').worktreeEncoding).toBe('legacy');
  });
  it.each(['{"worktreeEncoding":"bad"}', '{"repos":{"url":{"worktreeEncoding":"bad"}}}'])(
    'rejects invalid encoding %s',
    text => {
      expect(() => parseJsonc(text)).toThrowError(
        expect.objectContaining({ code: 'CONFIG_INVALID' }),
      );
    },
  );
});

describe('final symlink config regression', () => {
  it.each([true, false])(
    'refuses symlink mutation before callback while preserving discovery and bytes (dryRun=%s)',
    dryRun => {
      const root = mkdtempSync(join(tmpdir(), 'gwm-symlink-config-'));
      try {
        const target = join(root, 'original.json');
        const file = join(root, CONFIG_FILE_NAME);
        const original = JSON.stringify({ root: true, cloneDir: 'old' });
        writeFileSync(target, original);
        symlinkSync(target, file);
        expect(configGetDir(root)).toBe(join(root, 'old'));
        let called = false;
        expect(() =>
          configSetDir('new', false, root, {
            dryRun,
            onPreview: () => {
              called = true;
            },
          }),
        ).toThrowError(expect.objectContaining({ code: 'CONFIG_INVALID' }));
        expect(called).toBe(false);
        expect(lstatSync(file).isSymbolicLink()).toBe(true);
        expect(readlinkSync(file)).toBe(target);
        expect(readFileSync(target, 'utf8')).toBe(original);
        expect(readFileSync(file, 'utf8')).toBe(original);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});

describe('validated config mutation', () => {
  it('atomic replacement leaves hardlinked original bytes intact', () => {
    const root = mkdtempSync(join(tmpdir(), 'gwm-atomic-config-'));
    try {
      const file = join(root, CONFIG_FILE_NAME);
      const original = JSON.stringify({ root: true, cloneDir: 'old' });
      writeFileSync(file, original);
      const snapshot = join(root, 'original');
      linkSync(file, snapshot);
      configSetDir('new', false, root);
      expect(readFileSync(snapshot, 'utf8')).toBe(original);
      expect(JSON.parse(readFileSync(file, 'utf8')).cloneDir).toBe('new');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('invalid inherited alias update is rejected in preview and execution', () => {
    const root = mkdtempSync(join(tmpdir(), 'gwm-chain-write-'));
    try {
      writeFileSync(
        join(root, CONFIG_FILE_NAME),
        JSON.stringify({ root: true, cloneDir: '.', aliases: { 'one.com': '' } }),
      );
      const nested = join(root, 'nested');
      mkdirSync(nested);
      const file = join(nested, CONFIG_FILE_NAME);
      writeFileSync(file, '{}');
      for (const dryRun of [true, false]) {
        expect(() => configSetAlias('two.com', '', false, nested, { dryRun })).toThrowError(
          expect.objectContaining({ code: 'ALIAS_CONFLICT' }),
        );
        expect(readFileSync(file, 'utf8')).toBe('{}');
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('rejects alias conflicts before replacing a valid file', () => {
    const root = mkdtempSync(join(tmpdir(), 'gwm-safe-config-'));
    try {
      const file = join(root, CONFIG_FILE_NAME);
      const before = JSON.stringify({ root: true, cloneDir: '.', aliases: { 'one.com': '' } });
      writeFileSync(file, before);
      expect(() => configSetAlias('two.com', '', false, root)).toThrowError(
        expect.objectContaining({ code: 'ALIAS_CONFLICT' }),
      );
      expect(readFileSync(file, 'utf8')).toBe(before);
      expect(() => configSetDir('', false, root)).toThrowError(
        expect.objectContaining({ code: 'CONFIG_INVALID' }),
      );
      expect(readFileSync(file, 'utf8')).toBe(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    '[]',
    'null',
    '{"cloneDir": 4}',
    '{"repos":{"url":null}}',
    '{"aliases":{"x":4}}',
    '{"repos":{"url":{"packages":[4]}}}',
  ])('rejects malformed config shape %s', text => {
    expect(() => parseJsonc(text)).toThrowError(
      expect.objectContaining({ code: 'CONFIG_INVALID' }),
    );
  });
});

describe('配置文件名', () => {
  it('使用 .gwm-config.json 作为本地配置文件名', () => {
    const root = mkdtempSync(join(tmpdir(), 'gwm-config-name-'));
    try {
      expect(CONFIG_FILE_NAME).toBe('.gwm-config.json');
      expect(resolveLocalConfigPath(root)).toBe(join(root, '.gwm-config.json'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

/** 构造一个 LoadedConfig */
function loaded(filePath: string, isGlobal: boolean, config: LoadedConfig['config']): LoadedConfig {
  return { filePath, isGlobal, config };
}

describe('parseJsonc', () => {
  it('去除行注释、块注释与尾逗号', () => {
    const text = `{
      // 行注释
      "cloneDir": "/x", /* 块注释 */
      "aliases": { "a.com": "a", },
    }`;
    expect(parseJsonc(text)).toEqual({
      cloneDir: '/x',
      aliases: { 'a.com': 'a' },
    });
  });

  it('不误伤 url 中的双斜杠', () => {
    const text = `{ "repos": { "https://github.com/a/b.git": {} } }`;
    expect(parseJsonc(text)).toEqual({
      repos: { 'https://github.com/a/b.git': {} },
    });
  });
});

describe('config add', () => {
  it('写入 preferredBranch', () => {
    const root = mkdtempSync(join(tmpdir(), 'gwm-config-add-'));
    try {
      const url = 'git@example.com:owner/repo.git';
      const file = configAdd(url, { branch: 'release' }, false, root);
      const json = JSON.parse(readFileSync(file, 'utf8'));

      expect(json.repos[url].preferredBranch).toBe('release');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('config init', () => {
  it('default preset 显式写入本地配置，已存在时默认拒绝覆盖，force 可覆盖', () => {
    const root = mkdtempSync(join(tmpdir(), 'gwm-config-init-'));
    try {
      const first = configInit({ local: true, preset: 'default' }, root);
      const file = join(root, '.gwm-config.json');

      expect(first).toMatchObject({
        file,
        preset: 'default',
        scope: 'local',
        overwritten: false,
        config: {
          aliases: {
            'github.com': 'github',
          },
        },
      });
      expect(existsSync(file)).toBe(true);
      // toMatchObject：只要求包含默认项，发行版的 preset 可以追加自己的 host
      expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({
        aliases: {
          'github.com': 'github',
        },
      });

      expect(() => configInit({ local: true, preset: 'default' }, root)).toThrowError(
        expect.objectContaining({
          code: 'CONFIG_EXISTS',
          details: expect.objectContaining({ file }),
        }),
      );

      writeFileSync(file, JSON.stringify({ aliases: { 'github.com': 'gh' } }));
      const forced = configInit({ local: true, preset: 'default', force: true }, root);

      expect(forced.overwritten).toBe(true);
      expect(JSON.parse(readFileSync(file, 'utf8')).aliases).toMatchObject({
        'github.com': 'github',
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('config get-dir', () => {
  it('输出相对 cloneDir 对应的绝对路径', () => {
    const root = mkdtempSync(join(tmpdir(), 'gwm-config-get-dir-'));
    try {
      const file = join(root, '.gwm-config.json');
      writeFileSync(file, JSON.stringify({ cloneDir: 'managed' }));

      expect(configGetDir(root)).toBe(join(root, 'managed'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('expandHome', () => {
  it('展开 ~ 前缀', () => {
    expect(expandHome('~/x')).toMatch(/\/x$/);
    expect(expandHome('~/x')).not.toContain('~');
  });
  it('非 ~ 路径原样返回', () => {
    expect(expandHome('/abs/path')).toBe('/abs/path');
  });
});

describe('mergeConfigs', () => {
  it('cloneDir 近者整体覆盖', () => {
    const chain = [
      loaded('/local', false, { cloneDir: '/B' }),
      loaded('/global', true, { cloneDir: '/A' }),
    ];
    expect(mergeConfigs(chain).cloneDir).toBe('/B');
  });

  it('相对 cloneDir 按配置文件所在目录解析为绝对路径', () => {
    const chain = [loaded('/tmp/project/.gwm-config.json', false, { cloneDir: 'managed' })];
    const cloneDir = mergeConfigs(chain).cloneDir;

    expect(isAbsolute(cloneDir)).toBe(true);
    expect(cloneDir).toBe('/tmp/project/managed');
  });

  it('aliases 逐键合并近者覆盖', () => {
    const chain = [
      loaded('/local', false, { aliases: { 'git.example.com': 'example' } }),
      loaded('/global', true, {
        aliases: { 'github.com': 'github', 'gitlab.com': 'gitlab' },
      }),
    ];
    expect(mergeConfigs(chain).aliases).toEqual({
      'git.example.com': 'example',
      'github.com': 'github',
      'gitlab.com': 'gitlab',
    });
  });

  it('未配置 cloneDir 用默认值', () => {
    expect(mergeConfigs([]).cloneDir).toMatch(/\.gwm\/repos$/);
  });

  it('defaultCloneMode 默认为 standard，且近者覆盖远者', () => {
    const chain = [
      loaded('/local', false, { defaultCloneMode: 'grouped' }),
      loaded('/global', true, { defaultCloneMode: 'standard' }),
    ];

    expect(mergeConfigs([]).defaultCloneMode).toBe('standard');
    expect(mergeConfigs(chain).defaultCloneMode).toBe('grouped');
  });
});

describe('alias 冲突校验', () => {
  it('同一 cloneDir 分组内同 host 不同 alias 抛 ALIAS_CONFLICT', () => {
    const chain: LoadedConfig[] = [
      loaded('/a/.gwm-config.json', false, { aliases: { 'git.example.com': '' } }),
      loaded('/root/.gwm-config.json', true, {
        cloneDir: '/repos',
        aliases: { 'git.example.com': 'example' },
      }),
    ];

    expect(() => mergeConfigs(chain)).toThrowError(
      expect.objectContaining({
        code: 'ALIAS_CONFLICT',
        details: expect.objectContaining({
          cloneDir: '/repos',
          host: 'git.example.com',
          values: expect.arrayContaining(['', 'example']),
          files: expect.arrayContaining(['/a/.gwm-config.json', '/root/.gwm-config.json']),
        }),
      }),
    );
  });

  it('同一 cloneDir 分组内两个空串 host 抛 ALIAS_CONFLICT', () => {
    const chain: LoadedConfig[] = [
      loaded('/root/.gwm-config.json', true, {
        cloneDir: '/repos',
        aliases: { 'git.example.com': '', 'gitlab.example.com': '' },
      }),
    ];

    try {
      mergeConfigs(chain);
      expect.fail('应该抛出 ALIAS_CONFLICT');
    } catch (error) {
      expect(error).toEqual(
        expect.objectContaining({
          code: 'ALIAS_CONFLICT',
          message: expect.stringContaining('/root/.gwm-config.json'),
          details: expect.objectContaining({
            cloneDir: '/repos',
            emptyHosts: expect.arrayContaining(['git.example.com', 'gitlab.example.com']),
            files: expect.arrayContaining(['/root/.gwm-config.json']),
          }),
        }),
      );
    }
  });

  it('同 host 相同 alias 不算冲突', () => {
    const chain: LoadedConfig[] = [
      loaded('/a/.gwm-config.json', false, { aliases: { 'git.example.com': '' } }),
      loaded('/root/.gwm-config.json', true, {
        cloneDir: '/repos',
        aliases: { 'git.example.com': '' },
      }),
    ];

    expect(() => mergeConfigs(chain)).not.toThrow();
  });

  it('本地实际上下文会合并远层 aliases，因此不同声明层 cloneDir 的多个空串 host 仍冲突', () => {
    const chain: LoadedConfig[] = [
      loaded('/a/.gwm-config.json', false, {
        cloneDir: '/repos-a',
        aliases: { 'github.com': '' },
      }),
      loaded('/root/.gwm-config.json', true, {
        cloneDir: '/repos-b',
        aliases: { 'git.example.com': '' },
      }),
    ];

    try {
      mergeConfigs(chain);
      expect.fail('应该抛出 ALIAS_CONFLICT');
    } catch (error) {
      expect(error).toEqual(
        expect.objectContaining({
          code: 'ALIAS_CONFLICT',
          message: expect.stringContaining('/a/.gwm-config.json'),
          details: expect.objectContaining({
            cloneDir: '/repos-a',
            emptyHosts: expect.arrayContaining(['github.com', 'git.example.com']),
            files: expect.arrayContaining(['/a/.gwm-config.json', '/root/.gwm-config.json']),
          }),
        }),
      );
    }
  });

  it('远层 owner 上下文不继承近层 aliases，因此不被近层空串 alias 污染', () => {
    const url = 'git@git.example.com:owner/repo.git';
    const chain: LoadedConfig[] = [
      loaded('/a/.gwm-config.json', false, {
        cloneDir: '/repos-a',
        aliases: { 'github.com': '' },
      }),
      loaded('/root/.gwm-config.json', true, {
        cloneDir: '/repos-b',
        aliases: { 'git.example.com': 'example' },
        repos: { [url]: {} },
      }),
    ];

    const resolved = mergeConfigs(chain);
    expect(resolveRepoContext(resolved, url)).toMatchObject({
      cloneDir: '/repos-b',
      aliases: { 'git.example.com': 'example' },
    });
  });

  it('同一 cloneDir 分组内同 host/owner 组 key 不同 alias 抛 ALIAS_CONFLICT', () => {
    const chain: LoadedConfig[] = [
      loaded('/a/.gwm-config.json', false, { aliases: { 'git.example.com/acme': '' } }),
      loaded('/root/.gwm-config.json', true, {
        cloneDir: '/repos',
        aliases: { 'git.example.com/acme': 'acme-flat' },
      }),
    ];

    expect(() => mergeConfigs(chain)).toThrowError(
      expect.objectContaining({
        code: 'ALIAS_CONFLICT',
        details: expect.objectContaining({
          cloneDir: '/repos',
          key: 'git.example.com/acme',
          host: 'git.example.com',
          values: expect.arrayContaining(['', 'acme-flat']),
          files: expect.arrayContaining(['/a/.gwm-config.json', '/root/.gwm-config.json']),
        }),
      }),
    );
  });

  it('host 与 host/owner 组 key 同时使用空串仍抛 ALIAS_CONFLICT', () => {
    const chain: LoadedConfig[] = [
      loaded('/root/.gwm-config.json', true, {
        cloneDir: '/repos',
        aliases: { 'git.example.com': '', 'github.com/acme': '' },
      }),
    ];

    try {
      mergeConfigs(chain);
      expect.fail('应该抛出 ALIAS_CONFLICT');
    } catch (error) {
      expect(error).toEqual(
        expect.objectContaining({
          code: 'ALIAS_CONFLICT',
          details: expect.objectContaining({
            cloneDir: '/repos',
            emptyAliases: expect.arrayContaining(['git.example.com', 'github.com/acme']),
            emptyHosts: ['git.example.com'],
            files: expect.arrayContaining(['/root/.gwm-config.json']),
          }),
        }),
      );
    }
  });

  it('嵌套空串 aliases 可跨配置层共存并按最长段前缀映射仓库', () => {
    const resolved = mergeConfigs([
      loaded('/local/.gwm-config.json', false, {
        aliases: { 'git.example.com/acme': '', 'git.example.com/acme/sub': '' },
      }),
      loaded('/root/.gwm-config.json', true, {
        cloneDir: '/repos',
        aliases: { 'git.example.com': '', 'github.com': 'github' },
      }),
    ]);
    expect(
      repoDir(resolved.cloneDir, 'git@git.example.com:acme/workspace.git', resolved.aliases),
    ).toBe('/repos/workspace');
    expect(
      repoDir(resolved.cloneDir, 'git@git.example.com:other/toolbox.git', resolved.aliases),
    ).toBe('/repos/other/toolbox');
    expect(
      repoDir(resolved.cloneDir, 'git@git.example.com:network/demo.git', resolved.aliases),
    ).toBe('/repos/network/demo');
    expect(
      repoDir(resolved.cloneDir, 'git@git.example.com:acme/sub/deep/demo.git', resolved.aliases),
    ).toBe('/repos/deep/demo');
    expect(repoDir(resolved.cloneDir, 'https://github.com/team/demo.git', resolved.aliases)).toBe(
      '/repos/github/team/demo',
    );
  });

  it.each([
    ['git.example.com/acme', 'git.example.com/network'],
    ['git.example.com/acme', 'git.example.com/other'],
    ['git.example.com', 'git.example.com/acme', 'git.example.com/other'],
  ])('无关空串前缀仍被拒绝：%s', (...keys) => {
    expect(() =>
      mergeConfigs([
        loaded('/root/.gwm-config.json', true, {
          cloneDir: '/repos',
          aliases: Object.fromEntries(keys.map(key => [key, ''])),
        }),
      ]),
    ).toThrowError(expect.objectContaining({ code: 'ALIAS_CONFLICT' }));
  });

  it('host 空串与 host/owner 组非空 alias 可共存', () => {
    const chain: LoadedConfig[] = [
      loaded('/root/.gwm-config.json', true, {
        cloneDir: '/repos',
        aliases: { 'git.example.com': '', 'git.example.com/acme': 'acme-flat' },
      }),
    ];

    expect(() => mergeConfigs(chain)).not.toThrow();
  });
});

describe('findOwningConfig / resolveRepoContext（就近声明模型）', () => {
  const url = 'git@x.com:a/b.git';

  it('本地声明的仓库用本地 cloneDir', () => {
    const chain = [
      loaded('/local', false, {
        cloneDir: '/local-root',
        repos: { [url]: {} },
      }),
      loaded('/global', true, { cloneDir: '/global-root' }),
    ];
    const resolved = mergeConfigs(chain);
    expect(findOwningConfig(chain, url)?.filePath).toBe('/local');
    expect(resolveRepoContext(resolved, url).cloneDir).toBe('/local-root');
  });

  it('就近声明仓库继承到的相对 cloneDir 也返回绝对路径', () => {
    const chain = [
      loaded('/tmp/project/.gwm-config.json', false, {
        cloneDir: 'managed',
        repos: { [url]: {} },
      }),
    ];
    const resolved = mergeConfigs(chain);

    expect(resolveRepoContext(resolved, url).cloneDir).toBe('/tmp/project/managed');
  });

  it('仅全局声明的仓库始终用全局 cloneDir（即便本地有不同 cloneDir）', () => {
    const chain = [
      loaded('/local', false, { cloneDir: '/local-root' }),
      loaded('/global', true, {
        cloneDir: '/global-root',
        repos: { [url]: {} },
      }),
    ];
    const resolved = mergeConfigs(chain);
    expect(findOwningConfig(chain, url)?.filePath).toBe('/global');
    expect(resolveRepoContext(resolved, url).cloneDir).toBe('/global-root');
  });

  it('未登记仓库用合并后的生效 cloneDir', () => {
    const chain = [
      loaded('/local', false, { cloneDir: '/local-root' }),
      loaded('/global', true, { cloneDir: '/global-root' }),
    ];
    const resolved = mergeConfigs(chain);
    expect(findOwningConfig(chain, url)).toBeUndefined();
    expect(resolveRepoContext(resolved, url).cloneDir).toBe('/local-root');
  });

  it('owner 层缺省 cloneDir 时向全局继承', () => {
    const chain = [
      loaded('/local', false, { repos: { [url]: {} } }),
      loaded('/global', true, { cloneDir: '/global-root' }),
    ];
    const resolved = mergeConfigs(chain);
    expect(resolveRepoContext(resolved, url).cloneDir).toBe('/global-root');
  });

  it('仓库就近声明时继承 owner 层 defaultCloneMode，并允许 repo cloneMode 覆盖', () => {
    const chain = [
      loaded('/local', false, {
        defaultCloneMode: 'grouped',
        repos: { [url]: { cloneMode: 'standard' } },
      }),
      loaded('/global', true, { defaultCloneMode: 'standard' }),
    ];

    const resolved = mergeConfigs(chain);

    expect(resolveRepoContext(resolved, url).defaultCloneMode).toBe('grouped');
    expect(resolved.repos[url].cloneMode).toBe('standard');
  });
});

describe('cloneMode 配置校验与写入', () => {
  it('非法 cloneMode 在解析配置时直接报错', () => {
    expect(() => parseJsonc('{ "defaultCloneMode": "bad" }')).toThrow(/defaultCloneMode/);
    expect(() =>
      parseJsonc('{ "repos": { "git@example.com:a/b.git": { "cloneMode": "bad" } } }'),
    ).toThrow(/cloneMode/);
  });

  it('config add 写入 repo cloneMode，set-clone-mode 写入 defaultCloneMode', () => {
    const root = mkdtempSync(join(tmpdir(), 'gwm-config-clone-mode-'));
    try {
      const url = 'git@example.com:owner/repo.git';
      configAdd(url, { cloneMode: 'grouped' }, false, root);
      const local = JSON.parse(readFileSync(join(root, '.gwm-config.json'), 'utf8'));
      expect(local.repos[url].cloneMode).toBe('grouped');

      configSetDefaultCloneMode('grouped', false, root);
      const updated = JSON.parse(readFileSync(join(root, '.gwm-config.json'), 'utf8'));
      expect(updated.defaultCloneMode).toBe('grouped');
      expect(configList(root).defaultCloneMode).toBe('grouped');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('root 配置（配置链根）', () => {
  it('root 必须是布尔值', () => {
    expect(() => parseJsonc('{ "root": "true" }')).toThrow(/root 必须是布尔值/);
  });

  it('root 配置截断祖先链，且不加载更上层配置', () => {
    const base = mkdtempSync(join(tmpdir(), 'gwm-config-root-chain-'));
    try {
      writeFileSync(
        join(base, CONFIG_FILE_NAME),
        JSON.stringify({ cloneDir: '/parent-repos', aliases: { 'parent.com': 'parent' } }),
      );
      const rootDir = join(base, 'a');
      const nested = join(rootDir, 'b');
      mkdirSync(nested, { recursive: true });
      writeFileSync(
        join(rootDir, CONFIG_FILE_NAME),
        JSON.stringify({ root: true, cloneDir: '.', aliases: { 'root.com': 'root' } }),
      );

      const chain = discoverConfigs(nested);
      expect(chain.map(item => item.filePath)).toEqual([join(rootDir, CONFIG_FILE_NAME)]);

      const resolved = loadConfig(nested);
      // 相对 cloneDir 以 root 配置文件所在目录为基准。
      expect(resolved.cloneDir).toBe(rootDir);
      expect(resolved.aliases).toEqual({ 'root.com': 'root' });
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('root 配置缺少 cloneDir 时 fail-fast', () => {
    const base = mkdtempSync(join(tmpdir(), 'gwm-config-root-no-dir-'));
    try {
      writeFileSync(join(base, CONFIG_FILE_NAME), JSON.stringify({ root: true }));
      expect(() => loadConfig(base)).toThrowError(
        expect.objectContaining({
          code: 'CONFIG_ROOT_INVALID',
          message: expect.stringContaining('cloneDir'),
        }),
      );
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('mergeConfigs 防御性截断越过 root 的链', () => {
    const chain: LoadedConfig[] = [
      loaded('/root/.gwm-config.json', false, {
        root: true,
        cloneDir: '/root-repos',
        aliases: { 'root.com': 'root' },
      }),
      loaded('/parent/.gwm-config.json', false, {
        cloneDir: '/parent-repos',
        aliases: { 'parent.com': 'parent' },
      }),
    ];

    const resolved = mergeConfigs(chain);
    expect(resolved.chain).toHaveLength(1);
    expect(resolved.cloneDir).toBe('/root-repos');
    expect(resolved.aliases).toEqual({ 'root.com': 'root' });
  });

  it('全局配置不能声明 root', () => {
    const chain: LoadedConfig[] = [
      loaded('/local/.gwm-config.json', false, { cloneDir: '/local-repos' }),
      loaded('/root/.gwm-config.json', true, { root: true, cloneDir: '/global-repos' }),
    ];

    expect(() => mergeConfigs(chain)).toThrowError(
      expect.objectContaining({
        code: 'CONFIG_ROOT_INVALID',
        message: expect.stringContaining('全局配置'),
      }),
    );
  });
});
