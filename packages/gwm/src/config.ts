import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from 'node:path';
import { writeAtomicText } from './atomic-write.js';
import { canonicalPath, withOperationLock } from './operation-lock.js';
import { GwmError, hasErrorCode } from './errors.js';
import type {
  CloneMode,
  LoadedConfig,
  RepoManagerConfig,
  ResolvedConfig,
  WorktreeEncoding,
} from './types.js';

/** 配置文件固定名 */
export const CONFIG_FILE_NAME = '.gwm-config.json';

/** cloneDir 默认值（未展开） */
export const DEFAULT_CLONE_DIR = '~/.gwm/repos';

/** 默认仓库布局模式：主仓库优先，适合 AI 直接打开开发。 */
export const DEFAULT_CLONE_MODE: CloneMode = 'standard';

export function isWorktreeEncoding(value: unknown): value is WorktreeEncoding {
  return value === 'legacy' || value === 'escaped';
}

const VALID_CLONE_MODES = new Set<CloneMode>(['standard', 'grouped']);

/** 校验任意配置值是否是支持的 cloneMode。 */
export function isCloneMode(value: unknown): value is CloneMode {
  return typeof value === 'string' && VALID_CLONE_MODES.has(value as CloneMode);
}

/**
 * 展开以 ~ 开头的路径。
 */
export function expandHome(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return join(homedir(), p.slice(2));
  return p;
}

/**
 * 将配置中的 cloneDir 解析为绝对的逻辑路径。
 * 相对路径以配置文件所在目录为基准，避免同一配置在不同 cwd 下输出不同路径。
 */
function resolveCloneDir(cloneDir: string, configFilePath?: string): string {
  const expanded = expandHome(cloneDir);
  return configFilePath ? resolve(dirname(configFilePath), expanded) : resolve(expanded);
}

/**
 * 宽松解析 jsonc：去除行注释、块注释与尾逗号后按 JSON 解析。
 * 仅用于本工具的配置文件，不追求完整 jsonc 规范。
 */
export function parseJsoncValue(text: string): unknown {
  const withoutComments = text
    // 块注释
    .replace(/\/\*[\s\S]*?\*\//g, '')
    // 行注释（避免误伤 http:// 这类，要求 // 前是行首或空白）
    .replace(/(^|\s)\/\/.*$/gm, '$1')
    // 尾逗号
    .replace(/,(\s*[}\]])/g, '$1');
  return JSON.parse(withoutComments) as unknown;
}

export function parseJsonc(text: string): RepoManagerConfig {
  try {
    const parsed = parseJsoncValue(text);
    validateConfigShape(parsed);
    return parsed;
  } catch (error) {
    if (error instanceof GwmError) throw error;
    throw new GwmError('CONFIG_INVALID', error instanceof Error ? error.message : String(error));
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function validateConfigShape(value: unknown): asserts value is RepoManagerConfig {
  const fail = (message: string): never => {
    throw new GwmError('CONFIG_INVALID', message);
  };
  if (!isObject(value)) fail('配置必须是对象');
  const config = value as Record<string, unknown>;
  if (config.gc !== undefined)
    fail(
      'gc 配置已移除：产物回收与整棵 worktree 回收统一由 gwm sweep 负责（~/.gwm-sweep.json），请删除该配置段',
    );
  if (config.root !== undefined && typeof config.root !== 'boolean') fail('root 必须是布尔值');
  for (const field of ['cloneDir', 'defaultHost']) {
    if (config[field] !== undefined && (typeof config[field] !== 'string' || !config[field].trim()))
      fail(`${field} 必须是非空字符串`);
  }
  if (config.defaultCloneMode !== undefined && !isCloneMode(config.defaultCloneMode))
    fail('defaultCloneMode 只能是 standard 或 grouped');
  if (config.worktreeEncoding !== undefined && !isWorktreeEncoding(config.worktreeEncoding))
    fail('worktreeEncoding 只能是 legacy 或 escaped');
  if (config.aliases !== undefined) {
    if (!isObject(config.aliases)) fail('aliases 必须是对象');
    for (const [key, alias] of Object.entries(config.aliases as Record<string, unknown>)) {
      if (!key || typeof alias !== 'string') fail('aliases 的 key 必须非空且 value 必须是字符串');
    }
  }
  if (config.repos !== undefined) {
    if (!isObject(config.repos)) fail('repos 必须是对象');
    for (const [url, value] of Object.entries(config.repos as Record<string, unknown>)) {
      if (!url || !isObject(value)) fail('repos 条目必须是对象且 URL 必须非空');
      const entry = value as Record<string, unknown>;
      for (const field of ['preferredBranch', 'description', 'cloneNote']) {
        if (entry[field] !== undefined && typeof entry[field] !== 'string')
          fail(`repos[${url}].${field} 必须是字符串`);
      }
      if (
        entry.packages !== undefined &&
        (!Array.isArray(entry.packages) || entry.packages.some(pkg => typeof pkg !== 'string'))
      )
        fail(`repos[${url}].packages 必须是字符串数组`);
      if (
        entry.category !== undefined &&
        !['backend', 'internal', 'opensource'].includes(entry.category as string)
      )
        fail(`repos[${url}].category 无效`);
      if (entry.worktreeEncoding !== undefined && !isWorktreeEncoding(entry.worktreeEncoding))
        fail(`repos[${url}].worktreeEncoding 只能是 legacy 或 escaped`);
      if (entry.cloneMode !== undefined && !isCloneMode(entry.cloneMode))
        fail(`repos[${url}].cloneMode 只能是 standard 或 grouped`);
    }
  }
}

/**
 * 全局配置文件路径 ~/.gwm-config.json
 */
export function globalConfigPath(): string {
  return join(homedir(), CONFIG_FILE_NAME);
}

/**
 * 读取单个配置文件；不存在或解析失败返回 undefined。
 */
function readConfigFile(filePath: string): RepoManagerConfig | undefined {
  if (!existsSync(filePath)) return undefined;
  try {
    return parseJsonc(readFileSync(filePath, 'utf8'));
  } catch (error) {
    throw new GwmError(
      'CONFIG_INVALID',
      `配置文件解析失败: ${filePath}\n${(error as Error).message}`,
      { file: filePath },
    );
  }
}

function isSamePath(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return resolve(a) === resolve(b);
  }
}

/**
 * 发现配置链：从 startDir 逐级向上查找 .gwm-config.json，
 * 最后叠加 HOME 全局配置。
 * 返回顺序：越靠前越靠近 cwd（优先级越高），全局配置在最后。
 * 若遇到 `root: true` 的配置，则以其为链根：停止向上发现，且不加载全局配置。
 */
export function discoverConfigs(
  startDir: string = process.cwd(),
  candidate?: LoadedConfig,
): LoadedConfig[] {
  const replacement = candidate;
  const result: LoadedConfig[] = [];
  const globalPath = globalConfigPath();

  let current = resolve(startDir);
  const { root } = parse(current);
  let stoppedByRoot = false;
  // 逐级向上，直到文件系统根
  while (true) {
    const candidate = join(current, CONFIG_FILE_NAME);
    // 跳过与全局同一文件的情况（HOME 下 cwd 时），全局稍后统一追加
    if (!isSamePath(candidate, globalPath)) {
      const config =
        replacement && isSamePath(candidate, replacement.filePath)
          ? replacement.config
          : readConfigFile(candidate);
      if (config) {
        result.push({ filePath: candidate, isGlobal: false, config });
        // root 是配置链天花板：命中后不再向上，也不加载全局配置。
        if (config.root === true) {
          stoppedByRoot = true;
          break;
        }
      }
    }
    if (current === root) break;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }

  if (stoppedByRoot) return result;

  // 追加全局配置；全局配置不能声明自己为 root。
  const globalConfig = replacement?.isGlobal ? replacement.config : readConfigFile(globalPath);
  if (globalConfig) {
    if (globalConfig.root === true) {
      throw new GwmError('CONFIG_ROOT_INVALID', `全局配置不能设置 root: true：${globalPath}`, {
        file: globalPath,
      });
    }
    result.push({ filePath: globalPath, isGlobal: true, config: globalConfig });
  }

  return result;
}

/**
 * 在最近一个 `root: true` 配置处截断配置链。
 * root 必须是本地配置，且必须显式设置 cloneDir——因为不再向全局或更远层继承。
 */
function truncateAtRoot(chain: LoadedConfig[]): LoadedConfig[] {
  const rootIndex = chain.findIndex(loaded => loaded.config.root === true);
  if (rootIndex === -1) return chain;

  const rootConfig = chain[rootIndex]!;
  if (rootConfig.isGlobal) {
    throw new GwmError(
      'CONFIG_ROOT_INVALID',
      `全局配置不能设置 root: true：${rootConfig.filePath}`,
      {
        file: rootConfig.filePath,
      },
    );
  }
  if (!rootConfig.config.cloneDir) {
    throw new GwmError(
      'CONFIG_ROOT_INVALID',
      `root 配置必须显式设置 cloneDir（相对路径按配置文件所在目录解析）：${rootConfig.filePath}`,
      { file: rootConfig.filePath },
    );
  }

  return chain.slice(0, rootIndex + 1);
}

/**
 * 发现并校验配置链（含 root 截断），供 show-chain 等诊断命令复用。
 */
export function loadConfigChain(startDir?: string): LoadedConfig[] {
  return truncateAtRoot(discoverConfigs(startDir));
}

/**
 * 合并配置链为生效配置。
 * - 标量 cloneDir：近者（chain 靠前）整体覆盖
 * - map aliases：逐键合并，近者覆盖同名键
 * - repos：逐条合并，近者覆盖同 key 条目
 */
export function mergeConfigs(chain: LoadedConfig[]): ResolvedConfig {
  // 防御性截断：即使调用方传入越过 root 的链，也只在 root 范围内合并。
  const effectiveChain = truncateAtRoot(chain);
  validateAliases(effectiveChain);
  let cloneDir: string | undefined;
  let defaultCloneMode: CloneMode | undefined;
  let worktreeEncoding: WorktreeEncoding | undefined;
  let defaultHost: string | undefined;
  const aliases: Record<string, string> = {};
  const repos: ResolvedConfig['repos'] = {};

  // 从远到近遍历（reverse），让近者的写入覆盖远者
  for (const loaded of [...effectiveChain].reverse()) {
    const { config } = loaded;
    if (config.cloneDir) cloneDir = resolveCloneDir(config.cloneDir, loaded.filePath);
    if (config.defaultCloneMode) defaultCloneMode = config.defaultCloneMode;
    if (config.worktreeEncoding) worktreeEncoding = config.worktreeEncoding;
    if (config.defaultHost) defaultHost = config.defaultHost;
    if (config.aliases) Object.assign(aliases, config.aliases);
    if (config.repos) Object.assign(repos, config.repos);
  }

  return {
    cloneDir: cloneDir ?? resolveCloneDir(DEFAULT_CLONE_DIR),
    aliases,
    defaultCloneMode: defaultCloneMode ?? DEFAULT_CLONE_MODE,
    worktreeEncoding: worktreeEncoding ?? 'legacy',
    defaultHost,
    repos,
    chain: effectiveChain,
  };
}

/**
 * 计算某层配置最终生效的 cloneDir：从当前层向更远层扫描第一个显式 cloneDir。
 */
function effectiveCloneDirForLayer(chain: LoadedConfig[], index: number): string {
  for (let i = index; i < chain.length; i += 1) {
    const cloneDir = chain[i]?.config.cloneDir;
    if (cloneDir) return resolveCloneDir(cloneDir, chain[i]?.filePath);
  }
  return resolveCloneDir(DEFAULT_CLONE_DIR);
}

/**
 * 校验 aliases 在每个实际可生效上下文中不会产生不可判定布局。
 *
 * 实际运行存在两类上下文：
 * - 未登记仓库：使用整条配置链合并后的 cloneDir + aliases；
 * - 已登记仓库：使用仓库 owner 层到全局的 cloneDir + aliases。
 *
 * 因此这里不能按「alias 声明所在层的 cloneDir」分组，而要按上述实际上下文校验。
 */
export function validateAliases(chain: LoadedConfig[]): void {
  // 未登记仓库使用最终合并视图。
  validateAliasContext(chain, 0);

  // 已登记仓库只会由实际声明了 repos 条目的配置层作为 owner：
  // 中间层若没有 repos 声明，不会成为任何仓库的 owner 上下文，不能单独校验，
  // 否则会把不存在的继承视图误判为冲突。
  const ownerIndexes = new Set<number>();
  chain.forEach((loaded, index) => {
    if (Object.keys(loaded.config.repos ?? {}).length > 0) ownerIndexes.add(index);
  });
  for (const index of ownerIndexes) {
    validateAliasContext(chain, index);
  }
}

/**
 * 校验从 startIndex 到更远层合并出的实际 alias 上下文。
 *
 * 同一 alias key（host 或 host/owner 组前缀）不同值必须在合并过程中检查；
 * 只看最终 aliases object 会漏掉近层覆盖远层的冲突。
 */
function validateAliasContext(chain: LoadedConfig[], startIndex: number): void {
  const contextChain = chain.slice(startIndex);
  const cloneDir = effectiveCloneDirForLayer(chain, startIndex);
  const aliases: Record<string, string> = {};
  const byKey = new Map<string, Map<string, string[]>>();

  for (const loaded of [...contextChain].reverse()) {
    for (const [key, value] of Object.entries(loaded.config.aliases ?? {})) {
      const byValue = byKey.get(key) ?? new Map<string, string[]>();
      const files = byValue.get(value) ?? [];
      files.push(loaded.filePath);
      byValue.set(value, files);
      byKey.set(key, byValue);
      aliases[key] = value;
    }
  }

  for (const [key, byValue] of byKey) {
    if (byValue.size <= 1) continue;

    const values = [...byValue.keys()];
    const files = [...new Set([...byValue.values()].flat())];
    throw new GwmError(
      'ALIAS_CONFLICT',
      `cloneDir ${cloneDir} 下 alias ${key} 声明了不同值：${values
        .map(formatAliasValue)
        .join('、')}，请统一配置来源：${files.join('、')}`,
      // host 字段保留 host 部分，兼容只关注 host 的调用方。
      { cloneDir, key, host: key.split('/')[0], values, files },
    );
  }

  const emptyAliases = Object.entries(aliases)
    .filter(([, value]) => value === '')
    .map(([key]) => key);
  // 空串前缀必须位于同一条嵌套链；兄弟组或不同 host 仍可能折叠到同一路径。
  const ordered = [...emptyAliases].sort((a, b) => a.length - b.length);
  if (ordered.every((key, index) => index === 0 || key.startsWith(`${ordered[index - 1]}/`))) {
    return;
  }

  const files = [...new Set(emptyAliases.flatMap(key => byKey.get(key)?.get('') ?? []))];
  throw new GwmError(
    'ALIAS_CONFLICT',
    `cloneDir ${cloneDir} 下有多个 alias 使用空串：${emptyAliases.join(
      '、',
    )}；每个实际上下文的空串 aliases 必须位于同一条嵌套前缀链。配置来源：${files.join('、')}`,
    {
      cloneDir,
      emptyAliases,
      // emptyHosts 只包含 host 级 key，保留旧字段方便既有调用方读取。
      emptyHosts: emptyAliases.filter(key => !key.includes('/')),
      files,
    },
  );
}

/** 将空串 alias 格式化为更易读的中文错误信息。 */
function formatAliasValue(value: string): string {
  return value === '' ? '空串' : value;
}

/**
 * 加载并合并生效配置。
 */
export function loadConfig(startDir?: string): ResolvedConfig {
  return mergeConfigs(discoverConfigs(startDir));
}

/**
 * 就近声明模型：找到声明了某 gitUrl 的最近配置。
 * 返回该配置；若无人声明返回 undefined（未登记仓库）。
 */
export function findOwningConfig(chain: LoadedConfig[], gitUrl: string): LoadedConfig | undefined {
  // chain 已按「近者在前」排序，第一个命中即为最近声明者
  return chain.find(loaded => loaded.config.repos?.[gitUrl] !== undefined);
}

/**
 * 计算某个 gitUrl 应使用的 cloneDir 与别名（就近声明模型）。
 * - 若仓库被某配置声明：用「拥有它的那层配置」的 cloneDir/aliases，
 *   未设字段向全局（更远层）继承。
 * - 若无人声明（未登记）：用合并后的生效配置。
 */
export function resolveRepoContext(
  resolved: ResolvedConfig,
  gitUrl: string,
): {
  cloneDir: string;
  aliases: Record<string, string>;
  defaultCloneMode: CloneMode;
  worktreeEncoding: WorktreeEncoding;
} {
  const owner = findOwningConfig(resolved.chain, gitUrl);
  if (!owner) {
    // 未登记仓库走合并后的生效配置
    return {
      cloneDir: resolved.cloneDir,
      aliases: resolved.aliases,
      defaultCloneMode: resolved.defaultCloneMode,
      worktreeEncoding: resolved.worktreeEncoding ?? 'legacy',
    };
  }

  // 从 owner 层开始，向更远层（含全局）继承缺省字段
  const ownerIndex = resolved.chain.indexOf(owner);
  // 取 owner 及其之后（更远）的配置链
  const fromOwner = resolved.chain.slice(ownerIndex);

  let cloneDir: string | undefined;
  let defaultCloneMode: CloneMode | undefined;
  let worktreeEncoding: WorktreeEncoding | undefined;
  const aliases: Record<string, string> = {};
  for (const loaded of [...fromOwner].reverse()) {
    if (loaded.config.cloneDir) cloneDir = resolveCloneDir(loaded.config.cloneDir, loaded.filePath);
    if (loaded.config.defaultCloneMode) defaultCloneMode = loaded.config.defaultCloneMode;
    if (loaded.config.worktreeEncoding) worktreeEncoding = loaded.config.worktreeEncoding;
    if (loaded.config.aliases) Object.assign(aliases, loaded.config.aliases);
  }

  return {
    cloneDir: cloneDir ?? resolveCloneDir(DEFAULT_CLONE_DIR),
    aliases,
    defaultCloneMode: defaultCloneMode ?? DEFAULT_CLONE_MODE,
    worktreeEncoding:
      owner.config.repos?.[gitUrl]?.worktreeEncoding ?? worktreeEncoding ?? 'legacy',
  };
}

/**
 * 写入一个配置文件（保留为标准 JSON，两空格缩进）。
 */
export interface ConfigWritePreview {
  file: string;
  dryRun: boolean;
  config: RepoManagerConfig;
  effectiveConfig: ResolvedConfig;
}

export interface ConfigWriteOptions {
  dryRun?: boolean;
  startDir?: string;
  onPreview?: (preview: ConfigWritePreview) => void;
}

/** 解析全局配置链接的目标，即使最后一段尚未创建。 */
function prospectiveGlobalConfigPath(file: string): string | undefined {
  const seen = new Set<string>();
  for (;;) {
    try {
      const parent = realpathSync.native(dirname(file));
      const path = join(parent, basename(file));
      if (seen.has(path)) return undefined;
      seen.add(path);
      if (!lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) return path;
      const target = readlinkSync(path);
      // 保留 target 中的 `..`，由文件系统解析它前面的目录链接。
      file = isAbsolute(target) ? target : `${parent}${sep}${target}`;
    } catch (error) {
      if (hasErrorCode(error) && ['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) {
        return undefined;
      }
      throw error;
    }
  }
}

/** 按写入后的配置文件身份校验，再从实际上下文模拟发现链。 */
export function validateConfigWrite(
  file: string,
  config: RepoManagerConfig,
  startDir = dirname(file),
): ResolvedConfig {
  validateConfigShape(config);
  const global = globalConfigPath();
  const isGlobal =
    isSamePath(file, global) ||
    (config.root === true && prospectiveGlobalConfigPath(global) === canonicalPath(file));
  const candidate = { filePath: file, isGlobal, config };
  mergeConfigs([candidate]);
  return mergeConfigs(discoverConfigs(startDir, candidate));
}

/** Validate the candidate in its actual discovery context before atomic replacement. */
export function writeConfigFile(
  filePath: string,
  config: RepoManagerConfig,
  options: ConfigWriteOptions = {},
): void {
  const file = resolve(filePath);
  return withOperationLock(file, () => {
    if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new GwmError(
        'CONFIG_INVALID',
        '配置文件是 symlink，拒绝写入或预览；请显式编辑物理目标文件',
        { file },
      );
    }
    const effectiveConfig = validateConfigWrite(file, config, options.startDir);
    const preview = { file, dryRun: Boolean(options.dryRun), config, effectiveConfig };
    if (!options.dryRun) {
      try {
        const mode = existsSync(file) ? statSync(file).mode & 0o777 : 0o600;
        writeAtomicText(file, `${JSON.stringify(config, null, 2)}\n`, mode, 'replace');
      } catch (error) {
        throw new GwmError('CONFIG_WRITE_FAILED', `配置写入失败: ${file}`, {
          file,
          cause: error instanceof Error ? error.message : String(error),
        });
      }
    }
    options.onPreview?.(preview);
  });
}

/**
 * 定位「最近的本地配置文件」路径用于写入：
 * - 若向上查找命中本地配置，用最近那个
 * - 否则在 cwd 创建
 */
export function resolveLocalConfigPath(startDir: string = process.cwd()): string {
  const chain = discoverConfigs(startDir);
  const nearestLocal = chain.find(c => !c.isGlobal);
  return nearestLocal?.filePath ?? join(resolve(startDir), CONFIG_FILE_NAME);
}

/**
 * 读取指定路径的配置用于修改；不存在返回空配置。
 */
export function readConfigForEdit(filePath: string): RepoManagerConfig {
  return readConfigFile(filePath) ?? {};
}
