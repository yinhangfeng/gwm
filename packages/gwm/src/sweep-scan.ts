/**
 * `gwm sweep` 的扫描与计划：把发现、闲置判定、候选评估组合成一份报告。
 *
 * `scan` 与 `clean` 都走这里。`clean` 不消费旧的 `scan` 结果，而是自己完整跑一遍，
 * 避免用陈旧计划执行删除。
 */
import { lstatSync, readdirSync, type Dirent } from 'node:fs';
import { join, relative } from 'node:path';
import { GwmError } from './errors.js';
import { ScanBudget, InspectionError, isWithin, mountPoints } from './manifest.js';
import {
  sweepArtifactTier,
  sweepContextAllowed,
  sweepDirectoryName,
  sweepEntryStat,
  resolveSweepTier,
  sweepIgnoredSubset,
  sweepInspectArtifact,
  sweepArtifactEnabled,
  sweepTrackedSubset,
} from './sweep-candidates.js';
import { discoverSweepRepositories, isConfiguredExcluded } from './sweep-discovery.js';
import { planSweepWorktree } from './sweep-worktree.js';
import { sweepActivity, sweepClockValid, sweepIsIdle } from './sweep-idle.js';
import type {
  ResolvedSweepConfig,
  SweepCandidate,
  SweepWorktreeCandidate,
  SweepDepthTruncation,
  SweepProjectReport,
  SweepReport,
  SweepScopeIssue,
  SweepSkipReason,
  SweepStatus,
  SweepTier,
} from './sweep-types.js';

export interface SweepScanInput {
  config: ResolvedSweepConfig;
  now?: number;
  platform?: string;
  mountInfo?: string;
  /** 是否评估整棵 worktree 回收；`--worktrees` 或配置已授权时为 true。 */
  includeWorktrees?: boolean;
  /**
   * worktree 远端证明强度。默认 `cached`：`scan` 只读，不联网、不写引用。
   * `clean` 传 `fresh`，在锁内定向 fetch 后再判定。
   */
  worktreeRemote?: 'skip' | 'cached' | 'fresh';
}

/**
 * 完整扫描并生成计划。
 *
 * 决策顺序：项目 idle -> 候选门禁 -> 体积。idle 不达标的项目**不枚举产物**，
 * 因为 `git status` 与目录遍历都是主要成本；这也保证"正在用的项目"不会出现在
 * 计划里被误删。
 */
export function sweepScan(input: SweepScanInput): SweepReport {
  const now = input.now ?? Date.now();
  if (!Number.isSafeInteger(now) || now < 0)
    // 用 `GwmError` 而不是 `InspectionError`：后者没有 `code` 字段，
    // 逃到 CLI 会被转成 `UNKNOWN_ERROR`，脚本无法按码分支。
    throw new GwmError('CLOCK_INVALID', 'now 不是有效时间戳', { now });

  const mounts = safeMountPoints(input);
  const discovery = discoverSweepRepositories(input.config, mounts ? { mountPoints: mounts } : {});

  const scopeIssues: SweepScopeIssue[] = [...discovery.issues];
  const projects: SweepProjectReport[] = [];
  const worktreeCandidates: SweepWorktreeCandidate[] = [];
  const evaluateWorktrees = Boolean(input.includeWorktrees) || input.config.worktrees.enabled;

  for (const repository of discovery.repositories) {
    for (const checkout of repository.checkouts) {
      if (evaluateWorktrees && checkout.kind === 'worktree' && !checkout.excludedReason) {
        const budget = new ScanBudget({
          maxMs: input.config.repositoryLimits.maxMs,
          maxEntries: input.config.repositoryLimits.maxEntries,
          maxEntriesLimit: input.config.repositoryLimits.maxEntries,
          maxMsLimit: input.config.repositoryLimits.maxMs,
        });
        try {
          worktreeCandidates.push(
            planSweepWorktree({
              checkout,
              repository,
              config: input.config,
              now,
              budget,
              remote: input.worktreeRemote ?? 'cached',
            }),
          );
        } catch (cause) {
          worktreeCandidates.push({
            path: checkout.path,
            idleDays: null,
            lastActivity: null,
            status: 'REVIEW',
            reason: cause instanceof Error ? cause.message : String(cause),
            skipReason: 'unreadable',
          });
        }
      }
      // 发现阶段命中的排除（测试 fixture、配置 exclude）不进入评估：
      // 它们不是"用户的项目"，评估其闲置时间与产物毫无意义。
      if (checkout.excludedReason) continue;
      const budget = new ScanBudget({
        maxMs: input.config.repositoryLimits.maxMs,
        maxEntries: input.config.repositoryLimits.maxEntries,
        // 硬上限即配置值：sweep 的 `ScanBudget` 不再有独立的、不可配置的天花板。
        maxEntriesLimit: input.config.repositoryLimits.maxEntries,
        maxMsLimit: input.config.repositoryLimits.maxMs,
      });
      try {
        projects.push(evaluateProject(checkout.path, checkout.gitDir, input.config, now, budget));
      } catch (cause) {
        projects.push({
          path: checkout.path,
          kind: checkout.kind,
          status: 'REVIEW',
          reason: cause instanceof Error ? cause.message : String(cause),
          idleDays: null,
          lastActivity: null,
          skipReason:
            cause instanceof InspectionError && cause.reason === 'clock_invalid'
              ? 'clock_invalid'
              : 'unreadable',
          artifacts: [],
        });
      }
    }
  }

  projects.sort((a, b) => (a.path < b.path ? -1 : 1));

  const blocks = sweepScopeBlocks(scopeIssues, discovery.missingRoots);

  // 项目归属：取能包含它的最长 root 前缀。
  const rootOf = (projectPath: string): string | undefined => {
    let best: string | undefined;
    for (const root of input.config.roots) {
      if (!isWithin(root, projectPath)) continue;
      if (!best || root.length > best.length) best = root;
    }
    return best;
  };

  for (const project of projects) {
    if (project.status !== 'REMOVABLE') continue;
    const root = rootOf(project.path);
    if (root === undefined || !sweepProjectBlocked(project.path, root, blocks)) continue;
    project.status = 'REVIEW';
    project.reason = 'scope_incomplete';
    project.skipReason = 'scope_incomplete';
    for (const artifact of project.artifacts) {
      artifact.status = 'REVIEW';
      artifact.skipReason = 'scope_incomplete';
    }
  }

  // 预算耗尽仍然让整份报告 `partial`：这个 root 确实没扫完，事实要如实上报。
  // 它只影响健康信号（`schedule` 自检、cron 退出码），不影响已扫过部分的资格。
  const partial = blocks.rootWide.size > 0 || blocks.budgetRoots.size > 0;

  const candidates = projects.flatMap(project =>
    project.artifacts.filter(artifact => artifact.status === 'REMOVABLE'),
  );
  const byTier: Record<'regenerable' | 'regenerable_expensive', number> = {
    regenerable: 0,
    regenerable_expensive: 0,
  };
  for (const candidate of candidates) byTier[candidate.tier] += candidate.sizeBytes;

  return {
    schemaVersion: 1,
    mode: 'dry-run',
    disposition: partial ? 'partial' : 'complete',
    scannedRoots: input.config.roots,
    scannedAt: new Date(now).toISOString(),
    thresholds: { idleForMs: input.config.idleForMs },
    tiers: input.config.tiers,
    deleteMode: input.config.mode,
    summary: {
      reclaimableBytes: candidates.reduce((sum, candidate) => sum + candidate.sizeBytes, 0),
      sharedBytes: candidates.reduce((sum, candidate) => sum + candidate.sharedBytes, 0),
      byTier,
      projects: projects.length,
      scannedProjects: projects.length,
      candidates: candidates.length,
      removed: 0,
      removedWorktrees: 0,
      errors: scopeIssues.length,
    },
    projects,
    worktrees: { policy: input.config.worktrees, candidates: worktreeCandidates, removed: 0 },
    scopeIssues,
    // 深度截断不使报告 partial：它是预算保护而非错误。但必须在报告里可见，
    // 否则用户不知道"还有更深的东西没看"。
    depthTruncated: summarizeDepthTruncation(discovery.depthTruncated),
    depthTruncatedTotal: discovery.depthTruncated.length,
    // 挂载点与 bare 仓库是预期内的边界，只做诊断展示，不影响 disposition。
    mountBoundaries: discovery.mountBoundaries,
    bareRepositories: discovery.bareRepositories,
    skipped: {
      permissionDenied: scopeIssues.filter(item => item.reason === 'permission_denied').length,
      otherErrors: scopeIssues.filter(item => item.reason !== 'permission_denied').length,
      missingRoots: discovery.missingRoots,
    },
  };
}

/**
 * 范围问题造成的阻塞面。
 *
 * 降级按 **root 归属** 进行，不是全局。机器级扫描跨越整个 `$HOME`（实测 186 个
 * root / 26 万目录），任何"整机一票否决"的规则都会让 cron 在真实机器上永远不删
 * 东西：一个 `chmod 700` 的无关目录、一个超时的 root、一个挂载点，都足以让全部
 * 候选变成 REVIEW。
 *
 * 因此只有**确实会让发现不完整**的问题才降级，且降级范围按问题类型区分：
 * - `time_limit` / `entry_limit`：只降级**包含中断点**的项目（中断点自身若是项目，
 *   就是它；嵌套仓库场景下还包括它的祖先项目）。预算截断的是"发现覆盖"（还有
 *   目录没枚举），不是已发现项目的可信度——每个项目的产物门禁（正向
 *   `git check-ignore`、无 tracked 内容、无嵌套 `.git`）都是逐项独立验证的，截断
 *   只会漏候选，不会多删。真正不确定的只有中断点所在的那棵子树：它下面可能还有
 *   没枚举到的嵌套仓库。
 * - `missingRoots`：root 不存在，其下的项目本来就没扫到。
 * - 其它（`scan_failed` 等）：定位不到中断点，保守降级整个 root。
 * - `unreadable` / `permission_denied` / `mount_boundary` / `bare_repository`：
 *   只影响那棵子树，不降级任何项目。
 */
export interface SweepScopeBlocks {
  /** 定位不到中断点的问题：整个 root 下的项目都不可信。 */
  rootWide: Set<string>;
  /** 撞预算的 root。只用于 `disposition`，不决定降级范围。 */
  budgetRoots: Set<string>;
  /** 遍历中断的目录：只有包含它的项目才降级。 */
  budgetPaths: string[];
}

const NON_BLOCKING_SCOPE_REASONS = new Set([
  'unreadable',
  'permission_denied',
  'mount_boundary',
  'bare_repository',
  'path_encoding_uncertain',
]);

const BUDGET_SCOPE_REASONS = new Set(['time_limit', 'entry_limit']);

export function sweepScopeBlocks(
  scopeIssues: readonly SweepScopeIssue[],
  missingRoots: readonly string[],
): SweepScopeBlocks {
  const blocks: SweepScopeBlocks = {
    rootWide: new Set<string>(),
    budgetRoots: new Set<string>(),
    budgetPaths: [],
  };
  for (const item of scopeIssues) {
    if (NON_BLOCKING_SCOPE_REASONS.has(item.reason)) continue;
    if (BUDGET_SCOPE_REASONS.has(item.reason)) {
      if (item.root) blocks.budgetRoots.add(item.root);
      blocks.budgetPaths.push(item.path);
      continue;
    }
    if (item.root) blocks.rootWide.add(item.root);
  }
  for (const missing of missingRoots) blocks.rootWide.add(missing);
  return blocks;
}

/** 该项目是否应因范围问题降级为 `REVIEW`。 */
export function sweepProjectBlocked(
  projectPath: string,
  root: string,
  blocks: SweepScopeBlocks,
): boolean {
  if (blocks.rootWide.has(root)) return true;
  if (!blocks.budgetRoots.has(root)) return false;
  return blocks.budgetPaths.some(path => isWithin(projectPath, path));
}

function safeMountPoints(input: SweepScanInput): string[] | undefined {
  if ((input.platform ?? process.platform) !== 'linux') return undefined;
  try {
    return input.mountInfo ? mountPoints({ mountInfo: input.mountInfo }) : mountPoints();
  } catch {
    return undefined;
  }
}

/** 单个 checkout 的完整评估。 */
function evaluateProject(
  path: string,
  gitDir: string,
  config: ResolvedSweepConfig,
  now: number,
  budget: ScanBudget,
): SweepProjectReport {
  const kind = gitDir === join(path, '.git') ? 'primary' : 'worktree';
  const activity = sweepActivity(path, gitDir, now, {
    // 先按扫描窗口粗判；只有"看起来 dormant"才值得付 `git status` 的成本。
    checkDirty: false,
    budget,
  });

  if (activity.idleDays === null)
    return {
      path,
      kind,
      status: 'REVIEW',
      reason: 'no git activity found',
      idleDays: null,
      lastActivity: null,
      skipReason: 'no_activity',
      artifacts: [],
    };

  if (!sweepClockValid(now, activity.activityMs))
    return {
      path,
      kind,
      status: 'REVIEW',
      reason: 'activity timestamp is in the future',
      idleDays: activity.idleDays,
      lastActivity: activity.lastActivity,
      skipReason: 'clock_invalid',
      artifacts: [],
    };

  // 未达到闲置阈值：直接 ACTIVE。这里只读了 gitdir 时间戳与最后一次 commit，
  // 既没跑 `git status`，也没遍历产物——这是扫描成本的主要闸门。
  if (!sweepIsIdle(activity.idleDays, config.idleForMs))
    return {
      path,
      kind,
      status: 'ACTIVE',
      reason: '',
      idleDays: activity.idleDays,
      lastActivity: activity.lastActivity,
      skipReason: 'not_idle',
      artifacts: [],
    };

  // 看起来 dormant：现在才做 dirty 检查，并把 dirty 文件的最新 mtime 并入活动时间。
  // 复用粗判结果，只补 `git status`：同一项目不重复读时间戳、不重复 `git log`。
  const refined = sweepActivity(path, gitDir, now, {
    checkDirty: true,
    budget,
    base: { activityMs: activity.activityMs },
  });
  if (refined.idleDays === null)
    return {
      path,
      kind,
      status: 'REVIEW',
      reason: 'could not read git status',
      idleDays: null,
      lastActivity: null,
      skipReason: 'no_activity',
      artifacts: [],
    };
  if (!sweepClockValid(now, refined.activityMs))
    return {
      path,
      kind,
      status: 'REVIEW',
      reason: 'activity timestamp is in the future',
      idleDays: refined.idleDays,
      lastActivity: refined.lastActivity,
      skipReason: 'clock_invalid',
      artifacts: [],
    };
  // 粗判过闸后 dirty 文件可能把活动时间推到"刚刚"，必须按同一阈值再判一次。
  if (!sweepIsIdle(refined.idleDays, config.idleForMs))
    return {
      path,
      kind,
      status: 'ACTIVE',
      reason: '',
      idleDays: refined.idleDays,
      lastActivity: refined.lastActivity,
      skipReason: 'not_idle',
      artifacts: [],
    };

  const artifacts = collectArtifacts(path, config, budget);
  const removable = artifacts.filter(artifact => artifact.status === 'REMOVABLE');
  const status: SweepStatus = removable.length ? 'REMOVABLE' : 'REVIEW';
  const reason = removable.length
    ? `git-ignored; project idle ${refined.idleDays} days`
    : 'idle, but no removable artifact';
  return {
    path,
    kind,
    status,
    reason,
    idleDays: refined.idleDays,
    lastActivity: refined.lastActivity,
    // 闲置达标但没有可回收产物，与"被 exclude 排除"是两回事，必须分开标注。
    ...(removable.length ? {} : { skipReason: 'no_artifact' as const }),
    artifacts,
  };
}

/**
 * 枚举一个项目下的产物候选。
 *
 * 只遍历项目根的直接子目录与一层嵌套（monorepo 的 `packages/*`），
 * 不做全树遍历：产物总是紧邻 manifest 或在其一层内，全树遍历在大型
 * monorepo 上会超过预算且收益很小。
 */
function collectArtifacts(
  projectPath: string,
  config: ResolvedSweepConfig,
  budget: ScanBudget,
): SweepCandidate[] {
  // 阶段一：只做纯文件系统遍历，收集"名字命中产物集、tier 启用、非 symlink、
  // 守卫通过"的候选路径。这一阶段不跑任何 Git 子进程。
  const named: { path: string; name: string; tier: SweepTier }[] = [];
  const visited = new Set<string>();
  const queue: { path: string; depth: number }[] = [{ path: projectPath, depth: 0 }];

  while (queue.length) {
    const { path, depth } = queue.shift()!;
    if (visited.has(path)) continue;
    visited.add(path);
    budget.check();

    // 一层子包目录必须自身含 manifest 才继续枚举产物：`packages/web` 会进入，
    // `docs/`、`scripts/` 不会。判断用的是下面马上要读的 entries，无额外 I/O。
    let entriesForDepth: Dirent<Buffer>[] | undefined;

    try {
      entriesForDepth = readdirSync(path, {
        withFileTypes: true,
        encoding: 'buffer',
      }) as Dirent<Buffer>[];
    } catch {
      continue;
    }
    {
      for (const entry of entriesForDepth) {
        budget.check();
        const name = sweepDirectoryName(entry.name);
        if (name === undefined) continue;
        const child = join(path, name);
        let isDirEntry = entry.isDirectory();
        const isLinkEntry = entry.isSymbolicLink();
        if (isLinkEntry) continue;
        if (!isDirEntry && !entry.isFile()) {
          // `DT_UNKNOWN`（NFS/FUSE/部分 overlayfs）：`Dirent` 的三种类型判断
          // 全返回 false，必须回退 `lstat` 并**采用它的结果**。原实现丢弃了
          // 回退结果，于是所有条目都被当成文件，子目录永远不被进入——在那种
          // 文件系统上只有项目根目录的产物能被发现。
          const fallback = lstatSync(child, { throwIfNoEntry: false });
          if (!fallback || fallback.isSymbolicLink()) continue;
          isDirEntry = fallback.isDirectory();
        }
        const stat = { isDirectory: () => isDirEntry, isFile: () => !isDirEntry };

        const tier = sweepArtifactTier(name);
        if (tier && (stat.isDirectory() || stat.isFile())) {
          // `exclude` 必须同时作用于产物，否则用户写 `"exclude": ["dist"]`
          // 以为保护了它，实际照删。发现阶段只用它挡项目，这里补上产物这一层。
          if (isConfiguredExcluded(child, projectPath, name, config.exclude)) continue;
          if (!sweepArtifactEnabled(name, tier, config)) {
            // tier 关闭是策略选择而非安全问题，不产生噪声。
            continue;
          }
          // 歧义名字先过守卫，避免在无关目录上做 Git 查询。
          // 守卫的 parent 必须是**产物的同级目录**，不是项目根：`app/build` 的
          // marker 在 `app/` 里，用项目根判断会让仓库根的 `package.json`
          // 误放行 `app/build`（里面可能是 Rust 源码）。
          if (tier === 'ambiguous' && !sweepContextAllowed(name, path)) continue;
          named.push({ path: child, name, tier: resolveSweepTier(name, tier) });
          // 产物目录内部不再继续找：嵌套产物折叠到外层。
          continue;
        }

        // 继续向下：进入 monorepo 的容器目录（`packages/`、`apps/`）与子包。
        //
        // 深度上限来自 `config.artifactDepth`（默认 2）：
        //   0 -> 只看项目根
        //   1 -> `packages/dist`
        //   2 -> `packages/web/dist`（标准 pnpm monorepo）
        //   3 -> `packages/group/web/dist`（分组布局，需显式提高）
        //
        // 原实现 `depth >= 1` 直接 `continue`，导致**标准 monorepo 布局下一个产物
        // 都发现不了**——`packages/` 与 `apps/` 本身通常没有 manifest，产物在更深处。
        if (depth >= config.artifactDepth) continue;
        if (!stat.isDirectory()) continue;
        if (name === '.git' || name === 'node_modules') continue;
        if (sweepArtifactTier(name)) continue;
        // depth 0 的容器目录（`packages/`、`apps/`）通常没有 manifest，必须进入；
        // 更深的目录要求含 manifest，这样 `docs/`、`scripts/` 不会被无谓遍历。
        // 这是遍历爆炸的唯一防线：容器目录数量有限，而子目录数量没有上限。
        if (depth >= 1 && !hasManifestIn(child)) continue;
        // **不进入另一个 Git 仓库**。产物归属到最内层仓库：如果这里继续下探，
        // 一个长期闲置的外层仓库会"认领"嵌套仓库里今天还在用的 `node_modules`，
        // 用外层的 idle 判定把它删掉。实测在本仓库自己的 workspace 布局下
        // （根仓库 + 平铺的 24 个项目 clone）这条路径必然触发。
        if (lstatSync(join(child, '.git'), { throwIfNoEntry: false })) continue;
        // 这里**不**探测子目录是否含 manifest（原实现要 11 次 lstat + 1 次
        // readdir）。改为入队后在下一层用已经读到的 entries 判断，零额外 I/O。
        queue.push({ path: child, depth: depth + 1 });
      }
    }
  }

  // 折叠：如果某个候选的祖先也在候选里，丢弃内层。
  const sortedByName = [...named].sort((a, b) => a.path.length - b.path.length);
  const kept: typeof named = [];
  for (const candidate of sortedByName) {
    if (kept.some(parent => candidate.path.startsWith(`${parent.path}/`))) continue;
    kept.push(candidate);
  }
  if (kept.length === 0) return [];

  // 阶段二：一次 `git check-ignore` + 一次 `git ls-files` 处理全部候选。
  // 逐候选调用在 10 个产物的项目上要 20 次子进程；批量化降到 2 次。
  const relativePaths = kept.map(candidate => relative(projectPath, candidate.path));
  let ignored: Set<string>;
  let tracked: Set<string>;
  try {
    ignored = sweepIgnoredSubset(projectPath, relativePaths, budget);
    tracked = sweepTrackedSubset(projectPath, relativePaths, budget);
  } catch {
    // 批量查询失败：无法证明任何候选安全，全部判 REVIEW。
    return kept.map(candidate => ({
      path: candidate.path,
      relativePath: relative(projectPath, candidate.path),
      kind: candidate.name,
      sharedBytes: 0,
      tier: candidate.tier,
      sizeBytes: 0,
      sizeComplete: false,
      stat: sweepEntryStat(candidate.path) ?? {
        dev: 0,
        ino: 0,
        size: 0,
        mtimeNs: '0',
        ctimeNs: '0',
      },
      status: 'REVIEW' as const,
      reason: 'not_ignored',
      skipReason: 'not_ignored' as const,
    }));
  }

  // 阶段三：对通过批量门禁的候选做剩余检查与体积测量。
  const found: SweepCandidate[] = [];
  for (const candidate of kept) {
    const relativePath = relative(projectPath, candidate.path);
    const stat = sweepEntryStat(candidate.path);
    if (!stat) continue;

    const reject = (skipReason: SweepSkipReason): void => {
      found.push({
        path: candidate.path,
        relativePath,
        kind: candidate.name,
        tier: candidate.tier,
        sharedBytes: 0,
        sizeBytes: 0,
        sizeComplete: false,
        stat,
        status: 'REVIEW',
        reason: skipReason,
        skipReason,
      });
    };

    if (!ignored.has(relativePath)) {
      reject('not_ignored');
      continue;
    }
    if (tracked.has(relativePath)) {
      reject('tracked_content');
      continue;
    }
    // 单文件产物（`*.tsbuildinfo`）不可能是目录树，跳过 `.git` 检测：
    // 对它调 `opendirSync` 会抛 ENOTDIR，被误判成 unreadable。
    // 一次遍历同时得到体积与 `.git` 结论：分别走两遍整棵树实测要 2 倍时间。
    //
    // 体积测量用**独立的小预算**：精确体积只影响报告里的"能回收多少"，不影响
    // 删除安全（安全靠 check-ignore / tracked / 无 `.git`）。而一个 root 的产物
    // 内部可能有几百万条目——实测 1530 个产物根共 377 万条目，按 20 万条的
    // 仓库预算逐项测完要十几秒。超预算时如实报告下界（`complete: false`）。
    let inspected: {
      bytes: number;
      sharedBytes: number;
      complete: boolean;
      containsGit: boolean;
      gitScanComplete: boolean;
    };
    try {
      // 体积预算只决定"字节数是下界"；`.git` 结论用仓库级预算在同一次遍历里得出。
      // 两遍遍历（先量体积、再补查 `.git`）在大产物上要多付一遍全树 stat。
      inspected = sweepInspectArtifact(
        candidate.path,
        new ScanBudget({
          maxEntries: config.sizeLimits.maxEntries,
          maxMs: config.sizeLimits.maxMs,
          maxEntriesLimit: config.sizeLimits.maxEntries,
          maxMsLimit: config.sizeLimits.maxMs,
        }),
        new ScanBudget({
          maxEntries: config.repositoryLimits.maxEntries,
          maxMs: config.repositoryLimits.maxMs,
          maxEntriesLimit: config.repositoryLimits.maxEntries,
          maxMsLimit: config.repositoryLimits.maxMs,
        }),
      );
    } catch {
      reject('unreadable');
      continue;
    }
    if (inspected.containsGit) {
      reject('contains_git_checkout');
      continue;
    }
    // 连仓库级预算都跑不完：`.git` 结论不可信，必须拒绝候选（fail-closed）。
    if (!inspected.gitScanComplete) {
      reject('unreadable');
      continue;
    }
    const measured = { bytes: inspected.bytes, complete: inspected.complete };
    found.push({
      path: candidate.path,
      relativePath,
      kind: candidate.name,
      tier: candidate.tier,
      sizeBytes: measured.bytes,
      sharedBytes: inspected.sharedBytes,
      sizeComplete: measured.complete,
      stat,
      status: 'REMOVABLE',
      reason: 'git-ignored',
    });
  }
  return found.sort((a, b) => (a.path < b.path ? -1 : 1));
}

/**
 * 是否是值得继续下探的 monorepo 子包目录。
 *
 * 判据是"含 manifest 文件"：这样 `packages/web`、`apps/api` 会被进入，
 * 而 `docs/`、`scripts/` 这类不会。避免对无关目录做全树遍历。
 */
/**
 * 目录名是否像一个项目根（含 manifest）。
 *
 * 原实现对每个候选子目录做最多 11 次 `lstat` 再加一次目录列举——1477 个项目的
 * root 上这是数万次多余系统调用。这里改成纯名字判断：调用方已经把父目录的
 * `entries` 读进内存，只需看其中有没有 manifest 文件名，零额外 I/O。
 *
 * 代价是"子目录里含 manifest"这个信息被忽略了——但产物枚举只下探一层，子目录
 * 的 manifest 本来也不影响判定。
 */
const PACKAGE_MANIFESTS = new Set([
  'package.json',
  'Cargo.toml',
  'go.mod',
  'pyproject.toml',
  'setup.py',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'CMakeLists.txt',
  'pubspec.yaml',
  'composer.json',
]);

/** 目录里是否有 manifest 文件（一次 readdir）。 */
function hasManifestIn(path: string): boolean {
  let entries: Dirent<Buffer>[];
  try {
    entries = readdirSync(path, { withFileTypes: true, encoding: 'buffer' }) as Dirent<Buffer>[];
  } catch {
    return false;
  }
  for (const entry of entries) {
    const name = sweepDirectoryName(entry.name);
    if (name !== undefined && isManifestName(name)) return true;
  }
  return false;
}

/** 名字是否命中 manifest 集合（含 `*.csproj` 后缀）。 */
function isManifestName(name: string): boolean {
  return PACKAGE_MANIFESTS.has(name) || name.endsWith('.csproj');
}

/**
 * 采样深度截断记录：按路径深度升序取前 N 条。
 *
 * 最浅的截断点信息量最大——它告诉你"从这里开始就没往下看"，而深层的那几千条
 * 只是同一个原因的重复。
 */
export function summarizeDepthTruncation(
  truncations: readonly SweepDepthTruncation[],
  limit = 10,
): SweepDepthTruncation[] {
  if (truncations.length <= limit) return [...truncations];
  return [...truncations]
    .sort((a, b) => a.depth - b.depth || (a.path < b.path ? -1 : 1))
    .slice(0, limit);
}
