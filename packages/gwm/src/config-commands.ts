import { withOperationLock } from './operation-lock.js';
import { existsSync } from 'node:fs';
import {
  globalConfigPath,
  isCloneMode,
  isWorktreeEncoding,
  loadConfig,
  loadConfigChain,
  readConfigForEdit,
  resolveLocalConfigPath,
  writeConfigFile,
  type ConfigWriteOptions,
} from './config.js';
import { repoLocalPlacement } from './repo.js';
import { GwmError } from './errors.js';
import type {
  CloneMode,
  WorktreeEncoding,
  LoadedConfig,
  RepoCategory,
  RepoEntry,
  RepoManagerConfig,
} from './types.js';

const VALID_CATEGORIES = new Set<RepoCategory>(['backend', 'internal', 'opensource']);

type ConfigInitPreset = 'default';
type ConfigInitScope = 'global' | 'local';

interface ConfigInitOptions extends ConfigWriteOptions {
  preset?: ConfigInitPreset;
  local?: boolean;
  force?: boolean;
  dryRun?: boolean;
  onPreview?: ConfigWriteOptions['onPreview'];
}

interface ConfigInitResult {
  file: string;
  preset: ConfigInitPreset;
  scope: ConfigInitScope;
  overwritten: boolean;
  config: RepoManagerConfig;
}

const DEFAULT_PRESET_CONFIG: RepoManagerConfig = {
  aliases: {
    'github.com': 'github',
  },
};

function assertRepoCategory(value: RepoCategory | undefined): void {
  if (value !== undefined && !VALID_CATEGORIES.has(value)) {
    throw new GwmError(
      'INVALID_ARGUMENT',
      `category 只能是 backend、internal 或 opensource，当前为: ${String(value)}`,
    );
  }
}

/** 目标配置文件：本地（默认）或全局 */
function targetPath(useGlobal: boolean, startDir?: string): string {
  return useGlobal ? globalConfigPath() : resolveLocalConfigPath(startDir);
}

/** 输出给用户查看的仓库条目。 */
function normalizeRepoEntry(entry: RepoEntry): RepoEntry {
  const normalized: RepoEntry = { ...entry };
  return normalized;
}

/** config init：显式初始化配置文件；不会在普通命令路径中隐式创建配置。 */
export function configInit(options: ConfigInitOptions = {}, startDir?: string): ConfigInitResult {
  const preset = options.preset ?? 'default';
  if (preset !== 'default') {
    throw new GwmError('INVALID_ARGUMENT', `未知 config preset: ${String(preset)}`, { preset });
  }

  const scope: ConfigInitScope = options.local ? 'local' : 'global';
  const file = options.local ? resolveLocalConfigPath(startDir) : globalConfigPath();
  return withOperationLock(file, () => {
    const existed = existsSync(file);
    if (existed && !options.force) {
      throw new GwmError('CONFIG_EXISTS', `配置文件已存在：${file}；如需覆盖请显式添加 --force`, {
        file,
        preset,
        scope,
      });
    }

    // 返回与落盘都使用新对象，避免调用方意外修改共享 preset 常量。
    const config: RepoManagerConfig = {
      aliases: { ...DEFAULT_PRESET_CONFIG.aliases },
    };
    writeConfigFile(file, config, { ...options, startDir: startDir ?? options.startDir });
    return { file, preset, scope, overwritten: existed, config };
  });
}

/**
 * config add：新增/更新一条 repo 条目。
 */
export function configAdd(
  gitUrl: string,
  fields: {
    branch?: string;
    desc?: string;
    category?: RepoCategory;
    packages?: string[];
    cloneNote?: string;
    cloneMode?: CloneMode;
    worktreeEncoding?: WorktreeEncoding;
  },
  useGlobal = false,
  startDir?: string,
  writeOptions: ConfigWriteOptions = {},
): string {
  const file = targetPath(useGlobal, startDir);
  return withOperationLock(file, () => {
    const config = readConfigForEdit(file);
    config.repos ??= {};
    assertRepoCategory(fields.category);

    const entry: RepoEntry = { ...config.repos[gitUrl] };
    if (fields.branch !== undefined) {
      entry.preferredBranch = fields.branch;
    }
    if (fields.desc !== undefined) entry.description = fields.desc;
    if (fields.category !== undefined) entry.category = fields.category;
    if (fields.packages !== undefined) entry.packages = fields.packages;
    if (fields.cloneNote !== undefined) entry.cloneNote = fields.cloneNote;
    if (fields.cloneMode !== undefined) {
      if (!isCloneMode(fields.cloneMode)) {
        throw new GwmError(
          'INVALID_ARGUMENT',
          `cloneMode 只能是 standard 或 grouped，当前为: ${String(fields.cloneMode)}`,
        );
      }
      entry.cloneMode = fields.cloneMode;
    }

    if (fields.worktreeEncoding !== undefined) {
      if (!isWorktreeEncoding(fields.worktreeEncoding))
        throw new GwmError('INVALID_ARGUMENT', 'worktreeEncoding 只能是 legacy 或 escaped');
      entry.worktreeEncoding = fields.worktreeEncoding;
    }
    config.repos[gitUrl] = entry;
    writeConfigFile(file, config, { ...writeOptions, startDir: startDir ?? writeOptions.startDir });
    return file;
  });
}

/** config set-dir：设置 cloneDir。 */
export function configSetDir(
  path: string,
  useGlobal = false,
  startDir?: string,
  writeOptions: ConfigWriteOptions = {},
): string {
  const file = targetPath(useGlobal, startDir);
  return withOperationLock(file, () => {
    const config = readConfigForEdit(file);
    config.cloneDir = path;
    writeConfigFile(file, config, { ...writeOptions, startDir: startDir ?? writeOptions.startDir });
    return file;
  });
}

/** config set-default-host：设置 defaultHost。 */
export function configSetDefaultHost(
  host: string,
  useGlobal = false,
  startDir?: string,
  writeOptions: ConfigWriteOptions = {},
): string {
  const file = targetPath(useGlobal, startDir);
  return withOperationLock(file, () => {
    const config = readConfigForEdit(file);
    config.defaultHost = host;
    writeConfigFile(file, config, { ...writeOptions, startDir: startDir ?? writeOptions.startDir });
    return file;
  });
}

/** config unset-alias：删除 host 或 host/owner 组 alias。 */
export function configUnsetAlias(
  host: string,
  useGlobal = false,
  startDir?: string,
  writeOptions: ConfigWriteOptions = {},
): { file: string; removed: boolean } {
  const file = targetPath(useGlobal, startDir);
  return withOperationLock(file, () => {
    const config = readConfigForEdit(file);
    const removed = Boolean(config.aliases?.[host] !== undefined);
    if (config.aliases) {
      delete config.aliases[host];
    }
    if (removed || writeOptions.dryRun)
      writeConfigFile(file, config, {
        ...writeOptions,
        startDir: startDir ?? writeOptions.startDir,
      });
    return { file, removed };
  });
}

/**
 * config remove：删除一条 repo 条目。
 */
export function configRemove(
  gitUrl: string,
  useGlobal = false,
  startDir?: string,
  writeOptions: ConfigWriteOptions = {},
): { file: string; removed: boolean } {
  const file = targetPath(useGlobal, startDir);
  return withOperationLock(file, () => {
    const config = readConfigForEdit(file);
    const removed = Boolean(config.repos?.[gitUrl]);
    if (config.repos) {
      delete config.repos[gitUrl];
    }
    if (removed || writeOptions.dryRun)
      writeConfigFile(file, config, {
        ...writeOptions,
        startDir: startDir ?? writeOptions.startDir,
      });
    return { file, removed };
  });
}

/**
 * config set-alias：设置 host 或 host/owner 组路径别名。
 */
export function configSetAlias(
  host: string,
  short: string,
  useGlobal = false,
  startDir?: string,
  writeOptions: ConfigWriteOptions = {},
): string {
  const file = targetPath(useGlobal, startDir);
  return withOperationLock(file, () => {
    const config = readConfigForEdit(file);
    config.aliases ??= {};
    config.aliases[host] = short;
    writeConfigFile(file, config, { ...writeOptions, startDir: startDir ?? writeOptions.startDir });
    return file;
  });
}

/**
 * config set-clone-mode：设置默认仓库布局模式。
 */
export function configSetDefaultCloneMode(
  mode: CloneMode,
  useGlobal = false,
  startDir?: string,
  writeOptions: ConfigWriteOptions = {},
): string {
  if (!isCloneMode(mode)) {
    throw new GwmError(
      'INVALID_ARGUMENT',
      `cloneMode 只能是 standard 或 grouped，当前为: ${String(mode)}`,
    );
  }
  const file = targetPath(useGlobal, startDir);
  return withOperationLock(file, () => {
    const config = readConfigForEdit(file);
    config.defaultCloneMode = mode;
    writeConfigFile(file, config, { ...writeOptions, startDir: startDir ?? writeOptions.startDir });
    return file;
  });
}

export function configSetWorktreeEncoding(
  encoding: WorktreeEncoding,
  useGlobal = false,
  startDir?: string,
  writeOptions: ConfigWriteOptions = {},
): string {
  if (!isWorktreeEncoding(encoding))
    throw new GwmError('INVALID_ARGUMENT', 'worktreeEncoding 只能是 legacy 或 escaped');
  const file = targetPath(useGlobal, startDir);
  return withOperationLock(file, () => {
    const config = readConfigForEdit(file);
    config.worktreeEncoding = encoding;
    writeConfigFile(file, config, { ...writeOptions, startDir: startDir ?? writeOptions.startDir });
    return file;
  });
}

/** 配置链的 root 元信息：root 文件路径、是否被 root 截断、全局配置是否加载。 */
function configChainInfo(chain: LoadedConfig[]): {
  root: string | null;
  stoppedByRoot: boolean;
  globalLoaded: boolean;
} {
  const rootEntry = chain.find(loaded => loaded.config.root === true);
  return {
    root: rootEntry?.filePath ?? null,
    stoppedByRoot: Boolean(rootEntry),
    globalLoaded: chain.some(loaded => loaded.isGlobal),
  };
}

/** config validate：加载配置链并返回可供机器消费的校验结果。 */
export function configValidate(startDir?: string): {
  valid: true;
  cloneDir: string;
  files: string[];
  repoCount: number;
  root: string | null;
  globalLoaded: boolean;
} {
  const resolved = loadConfig(startDir);
  const info = configChainInfo(resolved.chain);
  return {
    valid: true,
    cloneDir: resolved.cloneDir,
    files: resolved.chain.map(item => item.filePath),
    repoCount: Object.keys(resolved.repos).length,
    root: info.root,
    globalLoaded: info.globalLoaded,
  };
}

/** config show-chain：输出发现到的配置链及其 root 边界信息。 */
export function configShowChain(startDir?: string) {
  const chain = loadConfigChain(startDir);
  return {
    ...configChainInfo(chain),
    chain: chain.map(item => ({
      filePath: item.filePath,
      isGlobal: item.isGlobal,
      config: item.config,
    })),
  };
}

/**
 * config list：返回合并后的有效配置（用于打印）。
 * repos 每条附带本地落地信息（repoRoot/primary/cloned），便于消费方拿到仓库后直接定位源码。
 */
export function configList(startDir?: string) {
  const resolved = loadConfig(startDir);
  return {
    cloneDir: resolved.cloneDir,
    defaultCloneMode: resolved.defaultCloneMode,
    worktreeEncoding: resolved.worktreeEncoding,
    defaultHost: resolved.defaultHost,
    aliases: resolved.aliases,
    ...configChainInfo(resolved.chain),
    repos: Object.fromEntries(
      Object.entries(resolved.repos).map(([url, entry]) => {
        const placement = repoLocalPlacement(url, resolved);
        return [
          url,
          {
            ...normalizeRepoEntry(entry),
            repoRoot: placement.repoRoot,
            primary: placement.primary,
            cloneMode: placement.cloneMode,
            cloned: placement.cloned,
          },
        ];
      }),
    ),
    chain: resolved.chain.map(c => ({
      filePath: c.filePath,
      isGlobal: c.isGlobal,
    })),
  };
}

/**
 * config get-dir：打印生效的 cloneDir。
 */
export function configGetDir(startDir?: string): string {
  return loadConfig(startDir).cloneDir;
}
