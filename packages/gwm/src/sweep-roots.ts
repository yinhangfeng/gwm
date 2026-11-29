/**
 * `gwm sweep roots --suggest`：从现有 gwm 配置反推候选扫描根。
 *
 * 只**建议**，不写入。`roots` 的语义是"我明确允许扫这些目录"，自动填会削弱
 * 这层授权。用户看到建议后自己决定是否抄进 `~/.gwm-sweep.json`。
 *
 * 推导来源，按可信度排序：
 *
 * 1. `cloneDir` 本身——如果它不是一个仓库、且通过了 sweep 的 root 安全校验。
 * 2. 每个已声明仓库的 owner-resolved `cloneDir`——多配置/多 layout 时会有多个。
 * 3. `cloneDir` 下每个仓库 primary 的父目录——当 cloneDir 本身太浅（例如直接
 *    是 `/home/me`）时，逐仓库的父目录是更精确的建议。
 *
 * 每个候选都过一遍 `validateSweepRoot` 与 `assertRootsDisjoint`：给出无法通过
 * sweep 自身校验的"建议"比不给建议更糟。被拒绝的候选连同原因一起报告，让用户
 * 知道为什么某个目录没有被建议。
 */
import { existsSync, lstatSync, opendirSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { loadConfig, resolveRepoContext } from './config.js';
import { sweepDirectoryName } from './sweep-candidates.js';
import { validateSweepRoot } from './sweep-config.js';

export interface SweepRootSuggestion {
  /** 建议的绝对路径。 */
  path: string;
  /** 推导来源，便于用户判断是否可信。 */
  source: 'clone_dir' | 'repository_owner' | 'repository_parent';
  /** 该候选覆盖的已声明仓库数；`clone_dir` 来源时为全部。 */
  repositories: number;
  /** 是否已出现在当前 sweep 配置的 roots 里。 */
  alreadyConfigured: boolean;
  /** 已存在且是目录。 */
  exists: boolean;
  /** 该目录下能直接看到的 Git 仓库数（只数一层，不递归）。 */
  gitRepositories?: number;
}

export interface SweepRootRejection {
  path: string;
  source: SweepRootSuggestion['source'];
  reason: string;
}

export interface SweepRootSuggestResult {
  /** 生效的 gwm 配置来源，用于让用户知道推导依据。 */
  gwmConfigFile?: string;
  cloneDir?: string;
  declaredRepositories: number;
  suggestions: SweepRootSuggestion[];
  rejected: SweepRootRejection[];
  /** 当前 sweep 配置文件路径；不存在时为 undefined。 */
  sweepConfigFile?: string;
  currentRoots: string[];
  /** 直接可粘贴的 JSON 片段。 */
  suggestedConfig?: { roots: string[] };
}

export interface SweepRootSuggestOptions {
  /** gwm 配置发现起点，默认 cwd。 */
  startDir?: string;
  /** 当前 sweep 配置里已有的 roots，用于标注 `alreadyConfigured`。 */
  currentRoots?: readonly string[];
  /** 仅用于测试：跳过真实目录探测。 */
  probeGitRepositories?: boolean;
  /**
   * 额外的扫描起点：从这些目录**浅层**发现含 Git 仓库的子目录作为 root。
   *
   * gwm 配置只覆盖它自己管理的仓库；机器上通常还有大量不在 gwm 里的项目
   * （实测家目录 32 个顶层目录里只有 3 个是 gwm 仓库）。这个选项让
   * `roots --suggest` 能覆盖那些地方，而不是让用户手写几十条 roots。
   */
  scanDirs?: readonly string[];
  /** `scanDirs` 的枚举深度，默认 2。 */
  scanDepth?: number;
}

/** 只数一层：目录的直接子目录里有多少个是 Git checkout。 */
function countGitRepositories(path: string): number {
  let handle;
  try {
    // buffer 形态是刻意的：字符串形态在非法 UTF-8 上会静默替换字符。
    handle = opendirSync(path, { encoding: 'buffer' as BufferEncoding });
  } catch {
    return 0;
  }
  let count = 0;
  try {
    for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
      const name = sweepDirectoryName(entry.name);
      if (name === undefined || name.startsWith('.')) continue;
      const child = resolve(path, name);
      const stat = lstatSync(child, { throwIfNoEntry: false });
      if (!stat?.isDirectory() || stat.isSymbolicLink()) continue;
      if (lstatSync(resolve(child, '.git'), { throwIfNoEntry: false })) count += 1;
    }
  } finally {
    handle.closeSync();
  }
  return count;
}

/** `cloneDir` 本身是否是一个仓库（是的话它不能当 root：sweep 需要项目之上的一层）。 */
function isRepositoryRoot(path: string): boolean {
  return lstatSync(resolve(path, '.git'), { throwIfNoEntry: false }) !== undefined;
}

/**
 * 生成建议。
 *
 * 不抛错：gwm 配置缺失或不可读时返回空建议 + `reason`，因为这是诊断命令，
 * 用户可能只是想知道"为什么没有建议"。
 */
export function suggestSweepRoots(options: SweepRootSuggestOptions = {}): SweepRootSuggestResult {
  const currentRoots = [...(options.currentRoots ?? [])].map(root => resolve(root));
  const result: SweepRootSuggestResult = {
    declaredRepositories: 0,
    suggestions: [],
    rejected: [],
    currentRoots,
  };

  let config;
  try {
    config = loadConfig(options.startDir);
  } catch (error) {
    result.rejected.push({
      path: options.startDir ?? process.cwd(),
      source: 'clone_dir',
      reason: `gwm 配置不可读：${error instanceof Error ? error.message : String(error)}`,
    });
    return result;
  }

  result.gwmConfigFile = config.chain[0]?.filePath;
  result.cloneDir = config.cloneDir;
  result.declaredRepositories = Object.keys(config.repos).length;

  const candidates = new Map<
    string,
    { source: SweepRootSuggestion['source']; repositories: number }
  >();
  const addCandidate = (
    raw: string,
    source: SweepRootSuggestion['source'],
    repositories: number,
  ): void => {
    if (!isAbsolute(raw)) return;
    const path = resolve(raw);
    const existing = candidates.get(path);
    // 同一路径被多个来源推导时保留覆盖仓库数最多的那个。
    if (existing && existing.repositories >= repositories) return;
    candidates.set(path, { source, repositories });
  };

  // 1. cloneDir 本身。
  if (config.cloneDir) {
    const cloneDir = resolve(config.cloneDir);
    if (isRepositoryRoot(cloneDir)) {
      result.rejected.push({
        path: cloneDir,
        source: 'clone_dir',
        reason: 'cloneDir 本身是一个 Git 仓库；sweep 的 root 应当是仓库之上的一层',
      });
      // 退而建议它下面每个仓库的父目录。
      const parent = dirname(cloneDir);
      addCandidate(parent, 'repository_parent', 1);
    } else {
      addCandidate(cloneDir, 'clone_dir', result.declaredRepositories);
    }
  }

  // 2. 每个已声明仓库的 owner-resolved cloneDir。
  for (const gitUrl of Object.keys(config.repos)) {
    let ownerCloneDir: string;
    try {
      ownerCloneDir = resolveRepoContext(config, gitUrl).cloneDir;
    } catch {
      continue;
    }
    addCandidate(ownerCloneDir, 'repository_owner', 1);
  }

  // 3. 已声明仓库 primary 的父目录：cloneDir 太浅时的精确建议。
  for (const gitUrl of Object.keys(config.repos)) {
    let ownerCloneDir: string;
    try {
      ownerCloneDir = resolveRepoContext(config, gitUrl).cloneDir;
    } catch {
      continue;
    }
    if (!existsSync(ownerCloneDir)) continue;
    const parent = dirname(ownerCloneDir);
    // 只在其父目录比 cloneDir 更深时建议，否则与 clone_dir 候选重复。
    if (config.cloneDir && resolve(parent) === resolve(config.cloneDir)) continue;
    addCandidate(parent, 'repository_parent', 1);
  }

  // 4. 从 scanDirs 浅层发现含 Git 仓库的目录。
  for (const scanDir of options.scanDirs ?? []) {
    if (!isAbsolute(scanDir)) continue;
    for (const found of findRepositoryParents(scanDir, options.scanDepth ?? 2)) {
      addCandidate(found, 'repository_parent', 1);
    }
  }

  // 过滤：必须通过 sweep 自身的安全校验。
  const accepted: SweepRootSuggestion[] = [];
  for (const [path, meta] of candidates) {
    let validated: string;
    try {
      validated = validateSweepRoot(path);
    } catch (error) {
      result.rejected.push({
        path,
        source: meta.source,
        reason: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    const stat = lstatSync(validated, { throwIfNoEntry: false });
    if (!stat?.isDirectory()) {
      result.rejected.push({
        path,
        source: meta.source,
        reason: '目录不存在',
      });
      continue;
    }
    accepted.push({
      path: validated,
      source: meta.source,
      repositories: meta.repositories,
      alreadyConfigured: currentRoots.some(root => root === validated),
      exists: true,
      ...(options.probeGitRepositories === false
        ? {}
        : { gitRepositories: countGitRepositories(validated) }),
    });
  }

  // 去掉互相嵌套的候选。
  //
  // 关键：**保留内层而不是外层**。`cloneDir` 是用户明确配置的范围，而
  // `repository_parent` 推导出的父目录往往更宽（甚至可能是家目录的上一级）。
  // 建议一个更宽的范围会悄悄扩大删除面，方向是错的。
  //
  // 排序后逐个检查：若某个候选被一个**已保留且更精确**的候选包含，跳过它。
  // 精确度按来源优先级：clone_dir > repository_owner > repository_parent。
  const sourceRank: Record<SweepRootSuggestion['source'], number> = {
    clone_dir: 0,
    repository_owner: 1,
    repository_parent: 2,
  };
  accepted.sort((a, b) => {
    const rank = sourceRank[a.source] - sourceRank[b.source];
    if (rank !== 0) return rank;
    if (a.repositories !== b.repositories) return b.repositories - a.repositories;
    return a.path.length - b.path.length || (a.path < b.path ? -1 : 1);
  });
  const deduped: SweepRootSuggestion[] = [];
  for (const candidate of accepted) {
    // 已被某个更精确的候选完全包含（内层），跳过。
    const coveredByInner = deduped.some(inner => {
      const rel = relative(candidate.path, inner.path);
      return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
    });
    if (coveredByInner) continue;
    deduped.push(candidate);
  }
  result.suggestions = deduped.sort((a, b) => a.path.localeCompare(b.path));

  if (result.suggestions.length) {
    result.suggestedConfig = { roots: result.suggestions.map(item => item.path) };
  }
  return result;
}

/**
 * 只读诊断：把建议渲染成人类可读文本。
 *
 * 明确写出"不会自动写入"，避免用户以为命令已经改了什么。
 */
export function renderSweepRootSuggestions(result: SweepRootSuggestResult): string {
  const lines: string[] = [];
  lines.push(`gwm 配置：${result.gwmConfigFile ?? '(未找到)'}`);
  if (result.cloneDir) lines.push(`cloneDir：${result.cloneDir}`);
  lines.push(`已声明仓库：${result.declaredRepositories}`);
  lines.push('');

  if (!result.suggestions.length) {
    lines.push('没有可建议的扫描根。');
  } else {
    lines.push('建议的扫描根（按覆盖范围排序）：');
    for (const item of result.suggestions) {
      const bits: string[] = [];
      bits.push(`来源=${item.source}`);
      if (item.repositories > 1) bits.push(`覆盖 ${item.repositories} 个仓库`);
      if (item.gitRepositories !== undefined)
        bits.push(`直接含 ${item.gitRepositories} 个 Git 仓库`);
      if (item.alreadyConfigured) bits.push('已在配置中');
      lines.push(`  ${item.path}`);
      lines.push(`    ${bits.join(' · ')}`);
    }
  }

  if (result.rejected.length) {
    lines.push('');
    lines.push('未采纳的候选：');
    for (const item of result.rejected) lines.push(`  ${item.path} — ${item.reason}`);
  }

  if (result.suggestedConfig) {
    lines.push('');
    lines.push('可粘贴到 ~/.gwm-sweep.json 的片段（本命令不会写入）：');
    lines.push(
      JSON.stringify({ version: 1, roots: result.suggestedConfig.roots }, null, 2)
        .split('\n')
        .map(line => `  ${line}`)
        .join('\n'),
    );
    lines.push('');
    lines.push('提示：roots 表示"我明确允许扫这些目录"。确认后再手动写入。');
  }
  return lines.join('\n');
}

/**
 * 从一个目录浅层枚举"直接含 Git 仓库的子目录"，返回它们的父目录。
 *
 * 深度受限是刻意的：`roots` 应当是可读的短清单，而不是把每个仓库都列一遍。
 * 找到含 `.git` 的目录就停止下探——那是仓库边界。
 */
export function findRepositoryParents(root: string, maxDepth: number): string[] {
  const parents = new Set<string>();
  const stack: { path: string; depth: number }[] = [{ path: root, depth: 0 }];
  while (stack.length) {
    const { path, depth } = stack.pop()!;
    if (depth > maxDepth) continue;
    let handle;
    try {
      handle = opendirSync(path, { encoding: 'buffer' as BufferEncoding });
    } catch {
      continue;
    }
    try {
      for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
        const name = sweepDirectoryName(entry.name);
        if (name === undefined) continue;
        if (name.startsWith('.')) continue;
        if (SKIP_SCAN_NAMES.has(name)) continue;
        const child = join(path, name);
        const stat = lstatSync(child, { throwIfNoEntry: false });
        if (!stat?.isDirectory() || stat.isSymbolicLink()) continue;
        if (lstatSync(join(child, '.git'), { throwIfNoEntry: false })) {
          // 命中仓库：记它的父目录作为 root，不再下探。
          parents.add(path);
          continue;
        }
        stack.push({ path: child, depth: depth + 1 });
      }
    } finally {
      handle.closeSync();
    }
  }
  return [...parents];
}

/** 枚举时跳过的目录名：这些要么是产物，要么不可能含用户项目。 */
const SKIP_SCAN_NAMES = new Set([
  'node_modules',
  'Library',
  '.Trash',
  '.cache',
  '.local',
  '.npm',
  '.pnpm-store',
  '.cargo',
  '.rustup',
  '.nvm',
  '.venv',
  'venv',
  'dist',
  'build',
  'target',
]);
