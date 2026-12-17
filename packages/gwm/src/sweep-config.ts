/**
 * `gwm sweep` 的机器级配置：独立文件 `~/.gwm-sweep.json`。
 *
 * 刻意不复用 `.gwm-config.json`：后者的发现链按 cwd 逐级向上查找，而 cron 的 cwd
 * 与交互式 shell 不同，会让机器级任务读到另一份配置。机器级开关必须与 cwd 无关。
 */
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { GwmError } from './errors.js';
import { artifactSpec, type ArtifactGuard } from './artifact-registry.js';
import { parseDuration } from './duration.js';
import { withOperationLock } from './operation-lock.js';
import type {
  ResolvedSweepArtifact,
  ResolvedSweepConfig,
  ResolvedSweepWorktrees,
  SweepConfigFile,
  SweepMode,
  SweepTier,
  SweepWorktreeMode,
} from './sweep-types.js';

export const SWEEP_CONFIG_FILE_NAME = '.gwm-sweep.json';
export const SWEEP_CONFIG_VERSION = 2;
/** 默认闲置阈值：项目闲置 30 天以上才回收。`scan` 与 `clean` 用同一个值。 */
export const SWEEP_DEFAULT_IDLE = '30d';
/** 默认回收站批次保留期。 */
export const SWEEP_DEFAULT_TRASH_RETENTION = '15d';
/** 整棵 worktree 回收的默认闲置阈值：45 天，比产物更保守。 */
export const SWEEP_DEFAULT_WORKTREE_IDLE = '45d';
/**
 * 默认遍历深度。
 *
 * 从 8 提到 16：实测家目录扫描在 `maxDepth: 8` 下产生 23,560 条截断记录，
 * `~/work/projects/team/mono/packages/x/repo` 这类结构轻松超过 8 层。
 * 深度限制是预算保护而非安全边界，配得太浅只会让工具在真实机器上漏扫。
 */
export const SWEEP_DEFAULT_MAX_DEPTH = 16;

/**
 * 产物遍历的默认嵌套深度。
 *
 * 3 覆盖两种常见布局：
 *
 *   2 层：`packages/web/dist`（标准 pnpm monorepo）
 *   3 层：`packages/group/web/dist`、`apps/<domain>/<app>/dist`（分组布局）
 *
 * 实测在 107 个项目的真实工作区上，3 与 2 的耗时无差别（10.0s vs 8.7s，在噪声内），
 * 因为真正限制遍历量的是"更深层目录必须含 manifest"这道门禁，而不是深度本身。
 * 因此默认取更宽的 3，减少"产物在 3 层却扫不到"的静默漏报。
 */
export const SWEEP_DEFAULT_ARTIFACT_DEPTH = 3;

/**
 * 进入一个 Git checkout 之后还允许再下探几层。
 *
 * 容器布局（根仓库 + 平铺的项目 clone）只需要 1-2 层，而每多一层都要遍历该层
 * 的全部子目录。实测一个 840 仓库的 root 在无上限下探时扫了 100 万条目、撞上
 * 预算上限并把整份报告变成 `partial`；限制到 2 层后同一 root 23.6 秒完成。
 *
 * 达到上限时会记录 `depthTruncated`（`reason: 'checkout_depth'`），不静默漏报。
 */
export const SWEEP_DEFAULT_CHECKOUT_DEPTH = 2;

/**
 * 单个仓库的扫描预算。
 *
 * 每个 checkout 独立，避免一个巨大 monorepo 吃光整个 root 的额度。
 */
export const SWEEP_DEFAULT_REPOSITORY_ENTRIES = 200_000;
export const SWEEP_DEFAULT_REPOSITORY_MS = 60_000;

/**
 * 单个产物的体积测量预算。
 *
 * 刻意远小于仓库预算：体积只是报告信息，删除安全不依赖它。超限时报告下界。
 * 实测一个 root 的 1530 个产物根共 377 万条目，全量精确测量要十几秒。
 */
export const SWEEP_DEFAULT_SIZE_ENTRIES = 50_000;
export const SWEEP_DEFAULT_SIZE_MS = 2_000;
export const SWEEP_DEFAULT_MAX_ENTRIES = 3_000_000;
export const SWEEP_DEFAULT_MAX_MS_PER_ROOT = 300_000;

/**
 * 绝不允许作为 `--root` 的路径：文件系统根与顶层系统目录。
 * 这些路径一旦被整树遍历，会进入系统组件或应用包内部。
 */
const FORBIDDEN_ROOTS = [
  '/',
  '/usr',
  '/etc',
  '/var',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/boot',
  '/dev',
  '/proc',
  '/sys',
  '/run',
  '/opt',
  '/srv',
  '/System',
  '/Library',
  '/Applications',
  '/private',
  '/Volumes',
];

/** 配置里唯一允许的 tier 取值。 */
const ALLOWED_TIERS: readonly SweepTier[] = ['regenerable', 'regenerable_expensive'];
const ALLOWED_MODES: readonly SweepMode[] = ['trash', 'permanent'];
const ALLOWED_WORKTREE_MODES: readonly SweepWorktreeMode[] = ['remove', 'trash'];

export function sweepConfigPath(): string {
  const override = process.env.SWEEP_CONFIG;
  if (override) return resolve(override);
  return join(homedir(), SWEEP_CONFIG_FILE_NAME);
}

function configError(message: string, details: Record<string, unknown> = {}): never {
  throw new GwmError('CONFIG_INVALID', message, details);
}

/** 词法归一化：只消除 `.`/`..` 与重复分隔符，不解析 symlink。 */
function lexical(path: string): string {
  return resolve(path);
}

/** `inner` 是否等于 `outer` 或位于其下（纯词法比较）。 */
function isWithinLexical(outer: string, inner: string): boolean {
  const rel = relative(outer, inner);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * 家目录的**全部**形态。
 *
 * 必须同时包含 `homedir()`（读 `$HOME`）与 `userInfo().homedir`（读 passwd）：
 * 当进程的 `HOME` 被改写（容器、cron 的 `HOME=` 前缀、`sudo -E`、某些 CI），
 * 只保护 `$HOME` 会让**真实家目录**变成合法 root。`sweep-state.ts` 的状态目录
 * 用 `userInfo().homedir`，两处定义必须一致，否则"状态写在哪"与"哪些路径禁止"
 * 会指向不同的家目录。
 */
function homeForms(): string[] {
  const forms = new Set<string>();
  const candidates: string[] = [];
  try {
    candidates.push(homedir());
  } catch {
    // 忽略
  }
  try {
    candidates.push(userInfo().homedir);
  } catch {
    // 忽略
  }
  for (const candidate of candidates) {
    if (!candidate) continue;
    forms.add(lexical(candidate));
    try {
      forms.add(realpathSync(candidate));
    } catch {
      // 不可解析时只保留词法形态
    }
  }
  return [...forms];
}

/**
 * 校验并解析一个 root，返回**物理绝对路径**（已解析 symlink）。
 *
 * 拒绝项按顺序检查，错误信息与 `details` 都指明具体原因。
 * 不存在性不在此处拒绝：发现阶段把缺失 root 记入 `skipped.missingRoots` 并标 `partial`，
 * 这样一台机器上某个挂载盘临时离线不会让整个 cron 任务失败。
 */
export function validateSweepRoot(input: string): string {
  if (typeof input !== 'string' || input.trim() === '')
    configError('sweep root 必须是非空字符串', { root: input });
  if (!isAbsolute(input))
    configError(
      'sweep root 必须是绝对路径（不按 cwd 解析，避免 cron 与交互式 shell 读到不同目录）',
      {
        root: input,
      },
    );
  if (input.includes('\0')) configError('sweep root 不能包含 NUL', { root: input });
  const path = lexical(input);
  if (path.split(sep).some(part => part === '..'))
    configError('sweep root 不能包含 `..` 段', { root: input });

  // 解析 symlink 后再做全部安全判断：符号链接不能把禁止目录伪装成允许目录。
  let physical = path;
  if (existsSync(path)) {
    try {
      physical = realpathSync(path);
    } catch (error) {
      configError('sweep root 无法解析（权限或损坏的链接）', {
        root: path,
        cause: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const homes = homeForms();
  for (const home of homes) {
    if (physical === home)
      configError('sweep root 不能是家目录本身；请显式指定子目录（例如 ~/code）', { root: path });
    if (isWithinLexical(physical, home))
      configError('sweep root 不能是家目录的祖先目录', { root: path, home });
  }

  for (const forbidden of FORBIDDEN_ROOTS) {
    // `/` 是所有路径的祖先，只按精确相等拒绝；其它条目按前缀拒绝。
    const blocked =
      forbidden === '/'
        ? physical === '/'
        : physical === forbidden || isWithinLexical(forbidden, physical);
    if (blocked)
      configError(`sweep root 不能位于受保护目录内：${forbidden}`, {
        root: path,
        forbidden,
      });
  }

  if (physical.split(sep).filter(Boolean).length < 2)
    configError('sweep root 层级过浅；请指定具体的工作目录', { root: path });

  return physical;
}

/** 拒绝互相嵌套或重复的 roots：外层已覆盖内层，重复遍历会重复计数并放大删除面。 */
export function assertRootsDisjoint(roots: readonly string[]): void {
  const sorted = [...roots].sort((a, b) => a.length - b.length || (a < b ? -1 : 1));
  for (let index = 0; index < sorted.length; index++) {
    for (let other = index + 1; other < sorted.length; other++) {
      const outer = sorted[index]!;
      const inner = sorted[other]!;
      if (outer === inner) configError('sweep roots 不能重复', { root: outer });
      if (isWithinLexical(outer, inner)) configError('sweep roots 不能互相嵌套', { outer, inner });
    }
  }
}

function parseTiers(value: unknown): SweepTier[] {
  if (value === undefined) return ['regenerable'];
  if (!Array.isArray(value)) configError('sweep.tiers 必须是数组', { tiers: value });
  const tiers: SweepTier[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || !ALLOWED_TIERS.includes(entry as SweepTier))
      configError(`sweep.tiers 只接受 ${ALLOWED_TIERS.join(' / ')}`, { tier: entry });
    if (!tiers.includes(entry as SweepTier)) tiers.push(entry as SweepTier);
  }
  return tiers;
}

const ARTIFACT_RULE_FIELDS = new Set(['name', 'tier', 'guard', 'enabled']);

type ArtifactError = (message: string, details?: Record<string, unknown>) => never;

function validateArtifactName(name: unknown, error: ArtifactError): string {
  if (typeof name !== 'string' || name.length === 0)
    error('sweep.artifacts 的 name 必须是非空字符串', { artifact: name });
  if (
    name === '.' ||
    name === '..' ||
    name.includes('/') ||
    name.includes('\\') ||
    name.includes('\0')
  )
    error('sweep.artifacts 的 name 必须是单个目录名或 *.suffix 模式', { artifact: name });
  if (name.includes('*') && !/^\*\.[^*]+$/.test(name))
    error('sweep.artifacts 的 name 只能是目录名或 *.suffix 模式', { artifact: name });
  return name;
}

function validateArtifactMarker(marker: unknown, field: string, error: ArtifactError): string {
  if (
    typeof marker !== 'string' ||
    marker.length === 0 ||
    marker === '.' ||
    marker === '..' ||
    marker.includes('/') ||
    marker.includes('\\') ||
    marker.includes('\0')
  )
    error(`sweep.artifacts 的 guard.${field} 必须是非空文件名`, { marker });
  if (marker.includes('*') && !/^\*\.[^*]+$/.test(marker))
    error(`sweep.artifacts 的 guard.${field} 只能是文件名或 *.suffix 模式`, { marker });
  return marker;
}

function parseArtifactMarkers(value: unknown, field: string, error: ArtifactError): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value))
    error(`sweep.artifacts 的 guard.${field} 必须是字符串数组`, { field: value });
  const markers: string[] = [];
  for (const marker of value) markers.push(validateArtifactMarker(marker, field, error));
  return markers;
}

function parseArtifactGuard(value: unknown, error: ArtifactError): ArtifactGuard | undefined {
  if (value === null) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value))
    error('sweep.artifacts 的 guard 必须是对象或 null', { guard: value });
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record))
    if (key !== 'nextTo' && key !== 'nextToDirectory')
      error(`未知 sweep.artifacts.guard 字段: ${key}`, { field: key });
  const nextTo = parseArtifactMarkers(record.nextTo, 'nextTo', error);
  const nextToDirectory = parseArtifactMarkers(record.nextToDirectory, 'nextToDirectory', error);
  if (nextTo.length === 0 && nextToDirectory.length === 0)
    error('sweep.artifacts 的 guard 至少要有一个 marker', { guard: value });
  return {
    ...(nextTo.length ? { nextTo } : {}),
    ...(nextToDirectory.length ? { nextToDirectory } : {}),
  };
}

/**
 * 解析产物规则。
 *
 * 字符串是 `{ name }` 的简写：命中内置注册表时沿用其 tier/guard，不在注册表里
 * 则按 `regenerable` 目录、无守卫处理。对象可覆盖 tier/guard，或 `enabled: false`
 * 禁用某个名字。`error` 允许 CLI 复用同一套校验并抛 `INVALID_ARGUMENT`。
 */
export function parseSweepArtifacts(
  value: unknown,
  error: ArtifactError = configError,
): ResolvedSweepArtifact[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) error('sweep.artifacts 必须是数组', { artifacts: value });
  const artifacts: ResolvedSweepArtifact[] = [];
  const names = new Set<string>();
  for (const entry of value) {
    let name: string;
    let tier: SweepTier | undefined;
    let guard: ArtifactGuard | undefined;
    let guardSpecified = false;
    let enabled = true;
    if (typeof entry === 'string') {
      name = validateArtifactName(entry, error);
    } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const record = entry as Record<string, unknown>;
      for (const key of Object.keys(record))
        if (!ARTIFACT_RULE_FIELDS.has(key))
          error(`未知 sweep.artifacts 字段: ${key}`, { field: key });
      name = validateArtifactName(record.name, error);
      if (record.tier !== undefined) {
        if (typeof record.tier !== 'string' || !ALLOWED_TIERS.includes(record.tier as SweepTier))
          error(`sweep.artifacts.tier 只接受 ${ALLOWED_TIERS.join(' / ')}`, { tier: record.tier });
        tier = record.tier as SweepTier;
      }
      if ('guard' in record) {
        guardSpecified = true;
        guard = parseArtifactGuard(record.guard, error);
      }
      if (record.enabled !== undefined) {
        if (typeof record.enabled !== 'boolean')
          error('sweep.artifacts.enabled 必须是布尔值', { enabled: record.enabled });
        enabled = record.enabled;
      }
    } else {
      error('sweep.artifacts 条目必须是字符串或对象', { artifact: entry });
    }
    if (names.has(name)) error('sweep.artifacts 不能重复', { artifact: name });
    names.add(name);
    const spec = artifactSpec(name);
    // 注册表里显式留空 `sweepTier` 的名字（`.cache`、`*.test`）是故意不回收的，
    // 不能因为写进配置或对象覆盖 tier 就变成可回收产物。
    if (spec && spec.sweepTier === undefined)
      error(`sweep 不支持产物名：${name}`, { artifact: name });
    const resolvedTier = tier ?? spec?.sweepTier ?? 'regenerable';
    const resolvedGuard = guardSpecified ? guard : spec?.guard;
    artifacts.push({
      name,
      tier: resolvedTier,
      ...(resolvedGuard ? { guard: resolvedGuard } : {}),
      enabled,
    });
  }
  return artifacts;
}

function parseWorktrees(value: unknown): ResolvedSweepWorktrees {
  if (value === undefined)
    return {
      enabled: false,
      idleForMs: parseDuration(SWEEP_DEFAULT_WORKTREE_IDLE),
      mode: 'remove',
      remoteProof: true,
    };
  if (!value || typeof value !== 'object' || Array.isArray(value))
    configError('sweep.worktrees 必须是对象', { worktrees: value });
  const section = value as Record<string, unknown>;
  const KNOWN = new Set(['enabled', 'idleFor', 'mode', 'remoteProof']);
  for (const key of Object.keys(section))
    if (!KNOWN.has(key)) configError(`未知 sweep.worktrees 字段: ${key}`, { field: key });
  if (section.enabled !== undefined && typeof section.enabled !== 'boolean')
    configError('sweep.worktrees.enabled 必须是布尔值', { enabled: section.enabled });
  if (section.remoteProof !== undefined && typeof section.remoteProof !== 'boolean')
    configError('sweep.worktrees.remoteProof 必须是布尔值', { remoteProof: section.remoteProof });
  if (
    section.mode !== undefined &&
    (typeof section.mode !== 'string' ||
      !ALLOWED_WORKTREE_MODES.includes(section.mode as SweepWorktreeMode))
  )
    configError(`sweep.worktrees.mode 只接受 ${ALLOWED_WORKTREE_MODES.join(' / ')}`, {
      mode: section.mode,
    });
  return {
    enabled: section.enabled ?? false,
    idleForMs: parseDuration(section.idleFor ?? SWEEP_DEFAULT_WORKTREE_IDLE),
    mode: (section.mode as SweepWorktreeMode | undefined) ?? 'remove',
    remoteProof: section.remoteProof ?? true,
  };
}

function parseTrash(value: unknown): { retentionMs: number } {
  if (value === undefined) return { retentionMs: parseDuration(SWEEP_DEFAULT_TRASH_RETENTION) };
  if (!value || typeof value !== 'object' || Array.isArray(value))
    configError('sweep.trash 必须是对象', { trash: value });
  const section = value as Record<string, unknown>;
  for (const key of Object.keys(section))
    if (key !== 'retention') configError(`未知 sweep.trash 字段: ${key}`, { field: key });
  return { retentionMs: parseDuration(section.retention ?? SWEEP_DEFAULT_TRASH_RETENTION) };
}

function parseMode(value: unknown): SweepMode {
  if (value === undefined) return 'trash';
  if (typeof value !== 'string' || !ALLOWED_MODES.includes(value as SweepMode))
    configError(`sweep.mode 只接受 ${ALLOWED_MODES.join(' / ')}`, { mode: value });
  return value as SweepMode;
}

function parseExclude(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) configError('sweep.exclude 必须是字符串数组', { exclude: value });
  const patterns: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.trim() === '')
      configError('sweep.exclude 每项都必须是非空字符串', { entry });
    if (entry.includes('\0') || entry.split('/').includes('..'))
      configError('sweep.exclude 不能包含 NUL 或 `..` 段', { entry });
    patterns.push(entry);
  }
  return patterns;
}

function parsePositiveInt(value: unknown, field: string, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || (value as number) <= 0)
    configError(`sweep.${field} 必须是正整数`, { field, value });
  return value as number;
}

/** 允许 0 的整数（`artifactDepth: 0` = 只看项目根）。 */
function parseNonNegativeInt(value: unknown, field: string, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || (value as number) < 0)
    configError(`sweep.${field} 必须是非负整数`, { field, value });
  return value as number;
}

/**
 * 解析并校验配置对象。`filePath` 只用于报告，不参与校验。
 *
 * 所有拒绝都是 `CONFIG_INVALID`；配置错误绝不降级为"跳过该项继续跑"，
 * 否则一个写错的 root 会静默变成空扫描，看起来像"没有可清理的东西"。
 */
export function resolveSweepConfig(input: SweepConfigFile, filePath?: string): ResolvedSweepConfig {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    configError('sweep 配置必须是对象', { file: filePath });
  // 未知字段一律拒绝。
  // 这台机器的配置文件决定**删除哪些文件**，`{"artefacts": [...]}` 这种拼写错误
  // 被静默忽略的后果是"用户以为收窄了范围，实际全量删除"。
  const KNOWN_FIELDS = new Set([
    'version',
    'roots',
    'idleFor',
    'tiers',
    'artifacts',
    'worktrees',
    'trash',
    'mode',
    'allowUnattended',
    'exclude',
    'maxDepth',
    'artifactDepth',
    'checkoutDepth',
    'repositoryLimits',
    'sizeLimits',
    'limits',
  ]);
  const REMOVED_FIELDS: Record<string, string> = {
    scanWindow: '已合并进 idleFor：扫描与执行使用同一个闲置阈值',
    olderThan: '已重命名为 idleFor',
    trashRetention: '已移动到 trash.retention',
  };
  for (const key of Object.keys(input)) {
    if (REMOVED_FIELDS[key])
      configError(`sweep.${key} 已移除：${REMOVED_FIELDS[key]}`, {
        file: filePath,
        field: key,
        version: SWEEP_CONFIG_VERSION,
      });
    if (!KNOWN_FIELDS.has(key))
      configError(`未知 sweep 配置字段: ${key}`, {
        file: filePath,
        field: key,
        known: [...KNOWN_FIELDS],
      });
  }
  const limitsInput = input.limits;
  if (limitsInput && typeof limitsInput === 'object' && !Array.isArray(limitsInput)) {
    for (const key of Object.keys(limitsInput)) {
      if (!['maxEntries', 'maxMsPerRoot'].includes(key))
        configError(`未知 sweep.limits 字段: ${key}`, { file: filePath, field: key });
    }
  }
  // `repositoryLimits` / `sizeLimits` 的未知字段同样拒绝。
  for (const section of ['repositoryLimits', 'sizeLimits'] as const) {
    const value = input[section];
    if (value === undefined) continue;
    if (typeof value !== 'object' || Array.isArray(value))
      configError(`sweep.${section} 必须是对象`, { file: filePath, field: section });
    for (const key of Object.keys(value))
      if (!['maxEntries', 'maxMs'].includes(key))
        configError(`未知 sweep.${section} 字段: ${key}`, {
          file: filePath,
          field: `${section}.${key}`,
        });
  }

  if (input.version !== undefined && input.version !== SWEEP_CONFIG_VERSION)
    configError(`sweep 配置版本不受支持：${String(input.version)}`, {
      file: filePath,
      expected: SWEEP_CONFIG_VERSION,
    });

  if (!Array.isArray(input.roots) || input.roots.length === 0)
    configError('sweep.roots 必须是非空数组；不会默认扫描家目录', { file: filePath });
  const roots = input.roots.map(validateSweepRoot);
  assertRootsDisjoint(roots);

  const idleForMs = parseDuration(input.idleFor ?? SWEEP_DEFAULT_IDLE);
  const trash = parseTrash(input.trash);

  const tiers = parseTiers(input.tiers);
  const artifacts = parseSweepArtifacts(input.artifacts);
  const worktrees = parseWorktrees(input.worktrees);
  const mode = parseMode(input.mode);
  // 兼容已有配置，但自动运行不再额外要求授权字段。
  if (input.allowUnattended !== undefined && typeof input.allowUnattended !== 'boolean')
    configError('旧字段 sweep.allowUnattended 必须是布尔值', {
      allowUnattended: input.allowUnattended,
    });

  const maxDepth = parsePositiveInt(input.maxDepth, 'maxDepth', SWEEP_DEFAULT_MAX_DEPTH);
  const artifactDepth = parseNonNegativeInt(
    input.artifactDepth,
    'artifactDepth',
    SWEEP_DEFAULT_ARTIFACT_DEPTH,
  );
  const checkoutDepth = parseNonNegativeInt(
    input.checkoutDepth,
    'checkoutDepth',
    SWEEP_DEFAULT_CHECKOUT_DEPTH,
  );
  const repositoryLimitsInput = input.repositoryLimits ?? {};
  const sizeLimitsInput = input.sizeLimits ?? {};
  const repositoryLimits = {
    maxEntries: parsePositiveInt(
      repositoryLimitsInput.maxEntries,
      'repositoryLimits.maxEntries',
      SWEEP_DEFAULT_REPOSITORY_ENTRIES,
    ),
    maxMs: parsePositiveInt(
      repositoryLimitsInput.maxMs,
      'repositoryLimits.maxMs',
      SWEEP_DEFAULT_REPOSITORY_MS,
    ),
  };
  const sizeLimits = {
    maxEntries: parsePositiveInt(
      sizeLimitsInput.maxEntries,
      'sizeLimits.maxEntries',
      SWEEP_DEFAULT_SIZE_ENTRIES,
    ),
    maxMs: parsePositiveInt(sizeLimitsInput.maxMs, 'sizeLimits.maxMs', SWEEP_DEFAULT_SIZE_MS),
  };
  const limits = input.limits ?? {};
  if (limits && (typeof limits !== 'object' || Array.isArray(limits)))
    configError('sweep.limits 必须是对象', { limits });
  const maxEntries = parsePositiveInt(
    limits.maxEntries,
    'limits.maxEntries',
    SWEEP_DEFAULT_MAX_ENTRIES,
  );
  const maxMsPerRoot = parsePositiveInt(
    limits.maxMsPerRoot,
    'limits.maxMsPerRoot',
    SWEEP_DEFAULT_MAX_MS_PER_ROOT,
  );

  return {
    ...(filePath ? { filePath } : {}),
    roots,
    idleForMs,
    tiers,
    artifacts,
    worktrees,
    mode,
    exclude: parseExclude(input.exclude),
    maxDepth,
    artifactDepth,
    checkoutDepth,
    repositoryLimits,
    sizeLimits,
    maxEntries,
    maxMsPerRoot,
    trash,
  };
}

/** 读取原始配置对象（读改写用），不做默认值填充；文件不存在返回 undefined。 */
export function readSweepConfigRaw(
  filePath = sweepConfigPath(),
): Record<string, unknown> | undefined {
  if (!existsSync(filePath)) return undefined;
  let text: string;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch (error) {
    throw new GwmError('CONFIG_INVALID', `sweep 配置读取失败：${filePath}`, {
      file: filePath,
      cause: error instanceof Error ? error.message : String(error),
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new GwmError('CONFIG_INVALID', `sweep 配置解析失败：${filePath}`, {
      file: filePath,
      cause: error instanceof Error ? error.message : String(error),
    });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new GwmError('CONFIG_INVALID', `sweep 配置必须是对象：${filePath}`, { file: filePath });
  return parsed as Record<string, unknown>;
}

/** 读取并解析配置文件；文件不存在返回 undefined（由调用方决定是否允许默认值）。 */
export function loadSweepConfigFile(filePath = sweepConfigPath()): ResolvedSweepConfig | undefined {
  const raw = readSweepConfigRaw(filePath);
  if (raw === undefined) return undefined;
  return resolveSweepConfig(raw as SweepConfigFile, filePath);
}

/**
 * 原子写入 sweep 配置。
 *
 * 先完整校验再落盘，避免写坏配置导致手动清理与定时任务均无法运行。
 * symlink 拒写，与 `.gwm-config.json` 的写入规则一致。
 */
export function writeSweepConfigFile(filePath: string, config: SweepConfigFile): void {
  const file = resolve(filePath);
  if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink())
    throw new GwmError('CONFIG_INVALID', '配置文件是 symlink，拒绝写入；请显式编辑物理目标文件', {
      file,
    });
  resolveSweepConfig(config, file);
  withOperationLock(file, () => {
    const temporary = `${file}.${randomUUID()}.tmp`;
    let created = false;
    try {
      const mode = existsSync(file) ? statSync(file).mode & 0o777 : 0o600;
      writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, {
        encoding: 'utf8',
        flag: 'wx',
        mode,
      });
      created = true;
      renameSync(temporary, file);
      created = false;
    } catch (error) {
      throw new GwmError('CONFIG_WRITE_FAILED', `sweep 配置写入失败：${file}`, {
        file,
        cause: error instanceof Error ? error.message : String(error),
      });
    } finally {
      if (created) {
        try {
          unlinkSync(temporary);
        } catch {
          // 清理失败不掩盖原始错误。
        }
      }
    }
  });
}

/**
 * 生效配置：`--root` 覆盖配置里的 roots，其余字段一律来自配置文件。
 *
 * 没有任何 root 时抛错而不是回落到家目录——这是本设计最重要的安全默认值。
 */
export function effectiveSweepConfig(
  overrideRoots: readonly string[] = [],
  filePath?: string,
): ResolvedSweepConfig {
  const target = filePath ?? sweepConfigPath();
  const loaded = loadSweepConfigFile(target);
  if (!loaded && overrideRoots.length === 0)
    throw new GwmError(
      'CONFIG_INVALID',
      `未找到 sweep 配置，且未传 --root。请创建 ${target} 或用 --root 显式指定目录；不会默认扫描家目录。`,
      { file: target },
    );
  if (overrideRoots.length === 0) return loaded!;
  const roots = overrideRoots.map(validateSweepRoot);
  assertRootsDisjoint(roots);
  const base = loaded ?? resolveSweepConfig({ version: SWEEP_CONFIG_VERSION, roots }, target);
  return { ...base, roots };
}
