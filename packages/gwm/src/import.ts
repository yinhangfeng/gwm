import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadConfig, parseJsonc, parseJsoncValue } from './config.js';
import { GwmError, hasErrorCode } from './errors.js';
import { git } from './git.js';
import { branchWorktreeDir, primaryDir } from './paths.js';
import { getRepo, listRepos, repoPathInfo, resolveRepo } from './repo.js';
import type { CheckoutKind, CloneMode, RepoCategory, ResolvedConfig } from './types.js';

export interface RepoInventory {
  version: 1;
  repos: RepoInventoryRepo[];
}

export interface RepoInventoryRepo {
  gitUrl: string;
  preferredBranch?: string;
  branches?: string[];
  cloneMode?: CloneMode;
  description?: string;
  category?: RepoCategory;
  packages?: string[];
}

export type ImportStatus =
  | 'planned'
  | 'imported'
  | 'already_exists'
  | 'duplicate_branch_skipped'
  | 'skipped_no_origin'
  | 'skipped_detached_head'
  | 'skipped_conflict'
  | 'failed';

export interface ImportSource {
  sourcePath: string;
  gitUrl: string;
  normalizedGitUrl: string;
  branch: string;
  dirty: boolean;
}

export interface SkippedImportSource {
  sourcePath: string;
  status: ImportStatus;
  reason: string;
  branch?: string;
  gitUrl?: string;
  dirty?: boolean;
}

export interface ImportScanResult {
  sourceDir: string;
  sources: ImportSource[];
  skipped: SkippedImportSource[];
}

export interface ImportBranchReport {
  branch: string;
  checkoutKind: CheckoutKind;
  targetPath: string;
  status: ImportStatus;
  sourcePaths: string[];
  dirtySource: boolean;
  reason?: string;
  error?: { code: string; message: string; details?: unknown };
}

export interface ImportRepoReport {
  gitUrl: string;
  normalizedGitUrl: string;
  cloneMode: CloneMode;
  primaryBranch: string;
  primaryReason: string;
  branchResolution?: 'resolved' | 'unresolved';
  targetPrimary: string;
  branches: ImportBranchReport[];
  skippedSources: SkippedImportSource[];
}

export interface ImportReport {
  status: 'completed' | 'partial' | 'failed';
  sourceDir: string;
  startDir?: string;
  cloneDir: string;
  cloneMode: CloneMode;
  mode?: CloneMode;
  dryRun: boolean;
  scannedSources: number;
  imported: number;
  alreadyExists: number;
  skipped: number;
  failed: number;
  repos: ImportRepoReport[];
  skippedSources: SkippedImportSource[];
}

export interface ImportOptions {
  startDir?: string;
  dryRun?: boolean;
  maxDepth?: number;
  mode?: CloneMode;
}

export interface InventoryImportOptions extends ImportOptions {
  sourceLabel?: string;
}

interface SourceGroup {
  gitUrl: string;
  normalizedGitUrl: string;
  sources: ImportSource[];
  skippedSources: SkippedImportSource[];
}

const DEFAULT_MAX_DEPTH = 8;

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function isGitWorkTree(path: string): boolean {
  const result = git(['rev-parse', '--is-inside-work-tree'], { cwd: path, allowFail: true });
  return result.status === 0 && result.stdout.trim() === 'true';
}

function hasGitMarker(path: string): boolean {
  return existsSync(`${path}/.git`);
}

function currentBranch(path: string): string | undefined {
  const result = git(['branch', '--show-current'], { cwd: path, allowFail: true });
  const branch = result.stdout.trim();
  return branch || undefined;
}

function remoteOriginUrl(path: string): string | undefined {
  const result = git(['config', '--get', 'remote.origin.url'], { cwd: path, allowFail: true });
  if (result.status !== 0) return undefined;
  return result.stdout.trim() || undefined;
}

function isDirty(path: string): boolean {
  const result = git(['status', '--porcelain'], { cwd: path, allowFail: true });
  return result.status === 0 && result.stdout.trim().length > 0;
}

function parseJsoncObject(filePath: string): unknown {
  return parseJsoncValue(readFileSync(filePath, 'utf8'));
}

function assertCloneMode(value: unknown, field: string): CloneMode | undefined {
  if (value === undefined) return undefined;
  if (value === 'standard' || value === 'grouped') return value;
  throw new GwmError(
    'INVALID_ARGUMENT',
    `${field} 只能是 standard 或 grouped，当前为: ${String(value)}`,
  );
}

function normalizeInventoryRepo(value: unknown): RepoInventoryRepo {
  if (!value || typeof value !== 'object') {
    throw new GwmError('INVALID_ARGUMENT', 'inventory repos 条目必须是对象');
  }
  const repo = value as Record<string, unknown>;
  if (typeof repo.gitUrl !== 'string' || repo.gitUrl.length === 0) {
    throw new GwmError('INVALID_ARGUMENT', 'inventory repos 条目必须包含 gitUrl');
  }
  const branches = Array.isArray(repo.branches)
    ? repo.branches.map(branch => {
        if (typeof branch !== 'string') {
          throw new GwmError('INVALID_ARGUMENT', 'branches 必须是字符串数组');
        }
        return branch;
      })
    : undefined;
  const packages = Array.isArray(repo.packages)
    ? repo.packages.map(pkg => {
        if (typeof pkg !== 'string') {
          throw new GwmError('INVALID_ARGUMENT', 'packages 必须是字符串数组');
        }
        return pkg;
      })
    : undefined;
  return {
    gitUrl: repo.gitUrl,
    preferredBranch: typeof repo.preferredBranch === 'string' ? repo.preferredBranch : undefined,
    branches,
    cloneMode: assertCloneMode(repo.cloneMode, 'cloneMode'),
    description: typeof repo.description === 'string' ? repo.description : undefined,
    category: repo.category as RepoCategory | undefined,
    packages,
  };
}

function normalizeInventory(inventory: RepoInventory): RepoInventory {
  const seen = new Set<string>();
  return {
    version: 1,
    repos: inventory.repos.filter(repo => {
      if (seen.has(repo.gitUrl)) return false;
      seen.add(repo.gitUrl);
      return true;
    }),
  };
}

function inventoryFromConfigObject(config: ReturnType<typeof parseJsonc>): RepoInventory {
  const repos = Object.entries(config.repos ?? {}).map(([gitUrl, entry]) =>
    normalizeInventoryRepo({
      gitUrl,
      preferredBranch: entry.preferredBranch,
      cloneMode: entry.cloneMode,
      description: entry.description,
      category: entry.category,
      packages: entry.packages,
    }),
  );
  return normalizeInventory({ version: 1, repos });
}

/** 从 inventory v1 或 .gwm-config.json 风格文件读取仓库清单。 */
export function inventoryFromFile(filePath: string): RepoInventory {
  const parsed = parseJsoncObject(filePath);
  if (!parsed || typeof parsed !== 'object') {
    throw new GwmError('INVALID_ARGUMENT', `无法识别仓库清单文件: ${filePath}`);
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.version === 1 && Array.isArray(obj.repos)) {
    return normalizeInventory({
      version: 1,
      repos: obj.repos.map(normalizeInventoryRepo),
    });
  }
  if (obj.repos && typeof obj.repos === 'object' && !Array.isArray(obj.repos)) {
    return inventoryFromConfigObject(parseJsonc(readFileSync(filePath, 'utf8')));
  }
  throw new GwmError('INVALID_ARGUMENT', `无法识别仓库清单文件格式: ${filePath}`);
}

/** 从当前生效配置生成 inventory。 */
export function inventoryFromConfig(startDir?: string): RepoInventory {
  const resolved = loadConfig(startDir);
  const repos = Object.entries(resolved.repos).map(([gitUrl, entry]) =>
    normalizeInventoryRepo({
      gitUrl,
      preferredBranch: entry.preferredBranch,
      cloneMode: entry.cloneMode,
      description: entry.description,
      category: entry.category,
      packages: entry.packages,
    }),
  );
  return normalizeInventory({ version: 1, repos });
}

/** 第一版只做轻量规范化，避免把明显相同的 URL 分成两组。 */
export function normalizeGitUrl(gitUrl: string): string {
  return gitUrl
    .trim()
    .replace(/\/+$/, '')
    .replace(/\.git$/, '');
}

/** 扫描指定目录下的普通 Git 工作区。 */
export function scanImportSources(
  sourceDir: string,
  options: { maxDepth?: number } = {},
): ImportScanResult {
  const root = resolve(sourceDir);
  if (!existsSync(root) || !isDirectory(root)) {
    throw new GwmError('INVALID_ARGUMENT', `源目录不存在或不是目录: ${sourceDir}`, { sourceDir });
  }

  const sources: ImportSource[] = [];
  const skipped: SkippedImportSource[] = [];
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
  if (!Number.isSafeInteger(maxDepth) || maxDepth < 0)
    throw new GwmError('INVALID_ARGUMENT', 'maxDepth 必须是非负安全整数', { maxDepth });

  const walk = (dir: string, depth: number): void => {
    // 大目录扫描时避免对每个普通目录执行 git 命令；只有看到 .git 标记才确认工作区。
    if (hasGitMarker(dir) && isGitWorkTree(dir)) {
      const gitUrl = remoteOriginUrl(dir);
      const branch = currentBranch(dir);
      const dirty = isDirty(dir);
      if (!gitUrl) {
        skipped.push({
          sourcePath: dir,
          status: 'skipped_no_origin',
          reason: '缺少 origin remote',
          dirty,
        });
      } else if (!branch) {
        skipped.push({
          sourcePath: dir,
          status: 'skipped_detached_head',
          reason: '源仓库处于 detached HEAD',
          gitUrl,
          dirty,
        });
      } else {
        sources.push({
          sourcePath: dir,
          gitUrl,
          normalizedGitUrl: normalizeGitUrl(gitUrl),
          branch,
          dirty,
        });
      }
      return;
    }

    if (depth >= maxDepth) return;

    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }

    for (const entry of entries) {
      if (entry === 'node_modules' || entry.startsWith('.')) continue;
      const full = `${dir}/${entry}`;
      if (isDirectory(full)) walk(full, depth + 1);
    }
  };

  walk(root, 0);
  return { sourceDir: root, sources, skipped };
}

/** 将目录扫描结果转换为可导出的 inventory。 */
export function inventoryFromScan(sourceDir: string, options: ImportOptions = {}): RepoInventory {
  const plan = planImport(sourceDir, { ...options, dryRun: true });
  return normalizeInventory({
    version: 1,
    repos: plan.repos.map(repo => ({
      gitUrl: repo.gitUrl,
      preferredBranch: repo.primaryBranch,
      branches: repo.branches
        .filter(branch => branch.checkoutKind === 'branch')
        .map(branch => branch.branch),
      cloneMode: repo.cloneMode,
    })),
  });
}

/** 从当前已管理仓库列表生成 inventory。 */
export function inventoryFromList(startDir?: string): RepoInventory {
  const repos = listRepos(startDir).flatMap(repo => {
    // listRepos 已解析每个 primary 的 origin remote，无需再重复调 git。
    if (!repo.remote) return [];
    return [normalizeInventoryRepo({ gitUrl: repo.remote, cloneMode: repo.cloneMode })];
  });
  return normalizeInventory({ version: 1, repos });
}

function groupSources(scan: ImportScanResult): SourceGroup[] {
  const groups = new Map<string, SourceGroup>();
  for (const source of scan.sources) {
    const current = groups.get(source.normalizedGitUrl);
    if (current) {
      current.sources.push(source);
    } else {
      groups.set(source.normalizedGitUrl, {
        gitUrl: source.gitUrl,
        normalizedGitUrl: source.normalizedGitUrl,
        sources: [source],
        skippedSources: [],
      });
    }
  }
  return [...groups.values()];
}

function selectPrimaryBranch(
  group: SourceGroup,
  resolved: ResolvedConfig,
): { branch: string; reason: string } {
  const branches = group.sources.map(source => source.branch);
  const unique = [...new Set(branches)];
  const configured = resolved.repos[group.gitUrl]?.preferredBranch;
  if (configured && unique.includes(configured))
    return { branch: configured, reason: 'preferredBranch' };

  // 目录扫描 import 面向大批量本地仓库迁移，不能在规划阶段对每个 origin 联网探测。
  // 这里只基于已扫描到的本地分支做确定性选择。
  if (unique.includes('main')) return { branch: 'main', reason: 'commonMain' };
  if (unique.includes('master')) return { branch: 'master', reason: 'commonMaster' };
  return { branch: unique[0], reason: 'firstScannedBranch' };
}

function effectiveResolvedConfig(
  startDir: string | undefined,
  mode: CloneMode | undefined,
): ResolvedConfig {
  const resolved = loadConfig(startDir);
  if (!mode) return resolved;
  return { ...resolved, defaultCloneMode: mode };
}

function checkoutPath(
  gitUrl: string,
  branch: string,
  kind: CheckoutKind,
  resolved: ResolvedConfig,
): string {
  const resolution = resolveRepo(gitUrl, resolved);
  if (kind === 'primary') return primaryDir(resolution.repoRoot, resolution.cloneMode);
  return branchWorktreeDir(
    resolution.repoRoot,
    resolution.cloneMode,
    branch,
    resolution.worktreeEncoding,
  );
}

function countReport(report: ImportReport): ImportReport {
  let imported = 0;
  let alreadyExists = 0;
  let skipped = report.skippedSources.length;
  let failed = 0;
  let planned = 0;
  for (const repo of report.repos) {
    for (const branch of repo.branches) {
      if (branch.status === 'imported') imported += 1;
      else if (branch.status === 'already_exists') alreadyExists += 1;
      else if (branch.status === 'failed') failed += 1;
      else if (branch.status === 'planned') planned += 1;
      else skipped += 1;
    }
    skipped += repo.skippedSources.length;
  }
  report.imported = imported;
  report.alreadyExists = alreadyExists;
  report.skipped = skipped;
  report.failed = failed;
  const conflicts = report.repos.some(repo =>
    repo.branches.some(branch => branch.status === 'skipped_conflict'),
  );
  report.status =
    failed || conflicts
      ? imported || alreadyExists || planned
        ? 'partial'
        : 'failed'
      : 'completed';
  return report;
}

/** 生成导入计划；dryRun=true 时不会创建任何目标路径。 */
export function planImport(sourceDir: string, options: ImportOptions = {}): ImportReport {
  if (options.mode && !['standard', 'grouped'].includes(options.mode)) {
    throw new GwmError(
      'INVALID_ARGUMENT',
      `--mode 只能是 standard 或 grouped，当前为: ${options.mode}`,
    );
  }
  const scan = scanImportSources(sourceDir, { maxDepth: options.maxDepth });
  const resolved = effectiveResolvedConfig(options.startDir, options.mode);
  const groups = groupSources(scan);

  const repos: ImportRepoReport[] = groups.map(group => {
    const primary = selectPrimaryBranch(group, resolved);
    const byBranch = new Map<string, ImportSource[]>();
    for (const source of group.sources) {
      byBranch.set(source.branch, [...(byBranch.get(source.branch) ?? []), source]);
    }

    try {
      const resolution = resolveRepo(group.gitUrl, resolved);
      const skippedSources: SkippedImportSource[] = [];
      const branches: ImportBranchReport[] = [];
      for (const [branch, sources] of byBranch) {
        const [first, ...duplicates] = sources;
        for (const duplicate of duplicates) {
          skippedSources.push({
            sourcePath: duplicate.sourcePath,
            gitUrl: duplicate.gitUrl,
            branch: duplicate.branch,
            dirty: duplicate.dirty,
            status: 'duplicate_branch_skipped',
            reason: '同一 origin 和分支已由另一源目录导入',
          });
        }
        const checkoutKind: CheckoutKind = branch === primary.branch ? 'primary' : 'branch';
        branches.push({
          branch,
          checkoutKind,
          targetPath: checkoutPath(group.gitUrl, branch, checkoutKind, resolved),
          status: 'planned',
          sourcePaths: [first.sourcePath],
          dirtySource: sources.some(source => source.dirty),
        });
      }

      branches.sort((a, b) =>
        a.checkoutKind === b.checkoutKind
          ? a.branch.localeCompare(b.branch)
          : a.checkoutKind === 'primary'
            ? -1
            : 1,
      );

      return {
        gitUrl: group.gitUrl,
        normalizedGitUrl: group.normalizedGitUrl,
        cloneMode: resolution.cloneMode,
        primaryBranch: primary.branch,
        primaryReason: primary.reason,
        branchResolution:
          primary.reason === 'unresolved' ? ('unresolved' as const) : ('resolved' as const),
        targetPrimary: primaryDir(resolution.repoRoot, resolution.cloneMode),
        branches,
        skippedSources,
      };
    } catch (error) {
      return {
        gitUrl: group.gitUrl,
        normalizedGitUrl: group.normalizedGitUrl,
        cloneMode: resolved.repos[group.gitUrl]?.cloneMode ?? resolved.defaultCloneMode,
        primaryBranch: primary.branch,
        primaryReason: primary.reason,
        branchResolution: 'resolved',
        targetPrimary: '',
        skippedSources: [],
        branches: [...byBranch].map(([branch, sources]) => ({
          branch,
          checkoutKind: branch === primary.branch ? 'primary' : 'branch',
          targetPath: '',
          status: 'failed',
          sourcePaths: sources.map(source => source.sourcePath),
          dirtySource: sources.some(source => source.dirty),
          reason: error instanceof Error ? error.message : String(error),
          error: structuredImportError(error),
        })),
      };
    }
  });

  return countReport({
    status: 'completed',
    sourceDir: scan.sourceDir,
    startDir: options.startDir,
    cloneDir: resolved.cloneDir,
    cloneMode: options.mode ?? resolved.defaultCloneMode,
    mode: options.mode,
    dryRun: Boolean(options.dryRun),
    scannedSources: scan.sources.length,
    imported: 0,
    alreadyExists: 0,
    skipped: 0,
    failed: 0,
    repos,
    skippedSources: scan.skipped,
  });
}

function primaryBranchForInventoryRepo(repo: RepoInventoryRepo): {
  branch: string;
  reason: string;
} {
  if (repo.preferredBranch) return { branch: repo.preferredBranch, reason: 'preferredBranch' };
  if (repo.branches?.[0]) return { branch: repo.branches[0], reason: 'firstInventoryBranch' };
  return { branch: '', reason: 'unresolved' };
}

/** 从 inventory 生成导入计划。 */
export function planInventoryImport(
  inventory: RepoInventory,
  options: InventoryImportOptions = {},
): ImportReport {
  if (options.mode && !['standard', 'grouped'].includes(options.mode)) {
    throw new GwmError(
      'INVALID_ARGUMENT',
      `--mode 只能是 standard 或 grouped，当前为: ${options.mode}`,
    );
  }
  const resolved = effectiveResolvedConfig(options.startDir, options.mode);
  const repos = normalizeInventory(inventory).repos.map((repo): ImportRepoReport => {
    const cloneMode = options.mode ?? repo.cloneMode ?? resolved.defaultCloneMode;
    const primary = primaryBranchForInventoryRepo(repo);
    try {
      const resolution = resolveRepo(repo.gitUrl, {
        ...resolved,
        repos: {
          ...resolved.repos,
          [repo.gitUrl]: { ...resolved.repos[repo.gitUrl], cloneMode },
        },
      });
      const branches = [...new Set([primary.branch, ...(repo.branches ?? [])])].map(branch => {
        const checkoutKind: CheckoutKind = branch === primary.branch ? 'primary' : 'branch';
        return {
          branch,
          checkoutKind,
          targetPath:
            checkoutKind === 'primary'
              ? primaryDir(resolution.repoRoot, cloneMode)
              : branchWorktreeDir(
                  resolution.repoRoot,
                  cloneMode,
                  branch,
                  resolution.worktreeEncoding,
                ),
          status: 'planned' as ImportStatus,
          sourcePaths: [],
          dirtySource: false,
        };
      });
      return {
        gitUrl: repo.gitUrl,
        normalizedGitUrl: normalizeGitUrl(repo.gitUrl),
        cloneMode,
        primaryBranch: primary.branch,
        primaryReason: primary.reason,
        branchResolution:
          primary.reason === 'unresolved' ? ('unresolved' as const) : ('resolved' as const),
        targetPrimary: primaryDir(resolution.repoRoot, cloneMode),
        branches,
        skippedSources: [],
      };
    } catch (error) {
      return {
        gitUrl: repo.gitUrl,
        normalizedGitUrl: normalizeGitUrl(repo.gitUrl),
        cloneMode,
        primaryBranch: primary.branch,
        primaryReason: primary.reason,
        branchResolution: primary.reason === 'unresolved' ? 'unresolved' : 'resolved',
        targetPrimary: '',
        skippedSources: [],
        branches: [
          {
            branch: primary.branch,
            checkoutKind: 'primary',
            targetPath: '',
            status: 'failed',
            sourcePaths: [],
            dirtySource: false,
            reason: error instanceof Error ? error.message : String(error),
            error: structuredImportError(error),
          },
        ],
      };
    }
  });

  return countReport({
    status: 'completed',
    sourceDir: options.sourceLabel ?? 'inventory',
    startDir: options.startDir,
    cloneDir: resolved.cloneDir,
    cloneMode: options.mode ?? resolved.defaultCloneMode,
    mode: options.mode,
    dryRun: Boolean(options.dryRun),
    scannedSources: inventory.repos.length,
    imported: 0,
    alreadyExists: 0,
    skipped: 0,
    failed: 0,
    repos,
    skippedSources: [],
  });
}

function structuredImportError(error: unknown): NonNullable<ImportBranchReport['error']> {
  return {
    code: hasErrorCode(error) ? error.code : 'UNKNOWN_ERROR',
    message: error instanceof Error ? error.message : String(error),
    details: hasErrorCode(error) ? error.details : undefined,
  };
}

function isConflictError(error: unknown): boolean {
  return (
    error instanceof GwmError && ['LAYOUT_INVALID', 'WORKTREE_UNREGISTERED'].includes(error.code)
  );
}

/** 执行导入计划。 */
export function executeImportPlan(plan: ImportReport, options: ImportOptions = {}): ImportReport {
  if (plan.dryRun) return plan;
  const startDir = options.startDir ?? plan.startDir;
  const mode = options.mode ?? plan.mode;

  for (const repo of plan.repos) {
    const repoMode = mode ?? repo.cloneMode;
    let primaryBranch = repo.primaryBranch;
    for (const item of repo.branches) {
      if (item.status === 'failed') continue;
      try {
        const before = repoPathInfo(
          repo.gitUrl,
          item.checkoutKind === 'primary' ? undefined : item.branch,
          startDir,
          { cloneMode: repoMode },
        );
        const existed = existsSync(before.path);
        const result =
          item.checkoutKind === 'primary'
            ? getRepo(repo.gitUrl, undefined, startDir, {
                cloneMode: repoMode,
                preferredBranch: primaryBranch,
              })
            : getRepo(repo.gitUrl, item.branch, startDir, {
                cloneMode: repoMode,
                preferredBranch: primaryBranch,
              });
        if (item.checkoutKind === 'primary') {
          primaryBranch = result.branch;
          repo.primaryBranch = result.branch;
          item.branch = result.branch;
          if (repo.branchResolution === 'unresolved') {
            repo.primaryReason = 'remoteHead';
            repo.branchResolution = 'resolved';
          }
        }
        item.targetPath = result.path;
        item.status = existed ? 'already_exists' : 'imported';
      } catch (error) {
        item.error = structuredImportError(error);
        if (isConflictError(error)) {
          item.status = 'skipped_conflict';
          item.reason = error instanceof Error ? error.message : String(error);
        } else {
          item.status = 'failed';
          item.reason = error instanceof Error ? error.message : String(error);
        }
      }
    }
  }
  plan.dryRun = false;
  plan.startDir = startDir;
  plan.mode = mode;
  return countReport(plan);
}

/** 规划并按需执行 import。 */
export function importRepos(sourceDir: string, options: ImportOptions = {}): ImportReport {
  if (options.mode && !['standard', 'grouped'].includes(options.mode)) {
    throw new GwmError(
      'INVALID_ARGUMENT',
      `--mode 只能是 standard 或 grouped，当前为: ${options.mode}`,
    );
  }
  const plan = planImport(sourceDir, options);
  if (options.dryRun) return plan;
  return executeImportPlan(plan, options);
}

/** 从 inventory 导入。 */
export function importInventory(
  inventory: RepoInventory,
  options: InventoryImportOptions = {},
): ImportReport {
  const plan = planInventoryImport(inventory, options);
  if (options.dryRun) return plan;
  return executeImportPlan(plan, options);
}

export function writeInventoryFile(
  inventory: RepoInventory,
  outputFile: string,
  options: { force?: boolean } = {},
): RepoInventory {
  if (!options.force && existsSync(outputFile))
    throw new GwmError('EXPORT_EXISTS', '输出文件已存在，请显式使用 --force', {
      file: resolve(outputFile),
    });
  const normalized = normalizeInventory(inventory);
  writeFileSync(outputFile, `${JSON.stringify(normalized, null, 2)}\n`, {
    encoding: 'utf8',
    flag: options.force ? 'w' : 'wx',
  });
  return normalized;
}
