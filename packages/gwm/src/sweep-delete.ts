/**
 * `gwm sweep` 的删除执行：完整复核后再动手。
 *
 * `clean` **不消费** `scan` 的旧报告，而是自己重新扫描一遍。这里再做第三次复核，
 * 逐项确认发现时的元组仍然成立。三层检查是刻意的：机器级无人值守删除没有回滚。
 */
import { lstatSync } from 'node:fs';
import { ScanBudget } from './manifest.js';
import {
  sweepContainsGitCheckout,
  sweepEntryStat,
  sweepEntryStatEqual,
  sweepIgnoredSubset,
  sweepTrackedSubset,
} from './sweep-candidates.js';
import {
  sweepActivity,
  sweepClockValid,
  sweepGitStampMs,
  sweepIdleDays,
  sweepIsIdle,
} from './sweep-idle.js';
import { recoveryPendingReason, restoreJournalStore } from './sweep-restore-journal.js';
import {
  addToTrashBatch,
  createTrashBatchSet,
  purgeTrashBatches,
  removePermanently,
  trashRootsFor,
  type TrashBatchSet,
} from './sweep-trash.js';
import type {
  ResolvedSweepConfig,
  SweepActivity,
  SweepCandidate,
  SweepDeletionResult,
} from './sweep-types.js';
import type { SweepLogEntry, SweepStateRepository } from './sweep-state.js';

export interface SweepDeleteInput {
  config: ResolvedSweepConfig;
  /** 已通过扫描判定的候选，必须来自同一次运行的报告。 */
  candidates: readonly SweepCandidate[];
  /** 候选所属项目根，用于复核时重算 idle 与相对路径。 */
  projectOf: (candidate: SweepCandidate) => { path: string; gitDir: string } | undefined;
  state: SweepStateRepository;
  now?: number;
  actor?: string;
  /** 仅用于测试注入。 */
  dryRun?: boolean;
  /**
   * 本轮共用的批次集合（按设备分组）。由编排层创建，让产物与 worktree 落在
   * 同一批批次里；未提供时内部懒创建（单独调用 sweepDelete 的场景）。
   */
  batches?: TrashBatchSet;
  /** 前置 worktree 操作发生系统错误：本轮不得继续产物删除或 purge。 */
  stopReason?: string;
}

export interface SweepDeleteOutcome {
  results: SweepDeletionResult[];
  removed: number;
  errors: number;
  skipped: number;
  reclaimedBytes: number;
  /** 本轮写入的回收站批次（跨设备会有多个）。 */
  batchIds?: string[];
  /** 批次过期清理的结果。 */
  trashPruned?: { removed: number; errors: number };
}

/**
 * 执行删除。每个候选独立复核；门禁拒绝可继续，但执行/记账失败停止本轮其余删除。
 *
 * 复核清单（全部通过才动手）：
 * 1. 路径仍存在、仍是目录/文件、仍非 symlink
 * 2. `dev`/`ino`/`size`/`mtime`/`ctime` 与发现时完全一致
 * 3. 仍被 `git check-ignore` 正向命中
 * 4. 产物内仍无 tracked 内容
 * 5. 产物内仍无 `.git`
 * 6. 项目 idle 仍达到 `olderThan`
 */
export function sweepDelete(input: SweepDeleteInput): SweepDeleteOutcome {
  const now = input.now ?? Date.now();
  const actor = input.actor ?? 'gwm-sweep';
  const results: SweepDeletionResult[] = [];
  let reclaimedBytes = 0;
  // 只有 trash 模式才需要批次；懒创建，避免 dry-run 或 permanent 模式留下空目录。
  const batchSet =
    input.batches ??
    (input.config.mode === 'trash'
      ? createTrashBatchSet({ roots: input.config.roots, now })
      : undefined);

  // 复核用的项目级事实（idle、批量 check-ignore、批量 ls-files）每个项目只算一次。
  // 旧实现按候选各算一遍：`5 + 5N` 次子进程，1500 个候选约 7500 次。
  const projectOfCandidate = new Map<SweepCandidate, { path: string; gitDir: string }>();
  const candidatesByProject = new Map<string, SweepCandidate[]>();
  for (const candidate of input.candidates) {
    const project = input.projectOf(candidate);
    if (!project) continue;
    projectOfCandidate.set(candidate, project);
    const list = candidatesByProject.get(project.path);
    if (list) list.push(candidate);
    else candidatesByProject.set(project.path, [candidate]);
  }
  const projectRechecks = new Map<string, ProjectRecheck>();
  for (const [path, candidates] of candidatesByProject) {
    const project = projectOfCandidate.get(candidates[0]!);
    if (!project) continue;
    projectRechecks.set(path, planProjectRecheck(project, candidates, now));
  }

  let stopReason = input.stopReason;
  for (const candidate of input.candidates) {
    if (stopReason) {
      results.push({
        path: candidate.path,
        disposition: 'skipped',
        reason: 'interrupted',
        sizeBytes: candidate.sizeBytes,
      });
      continue;
    }
    const project = projectOfCandidate.get(candidate);
    const log = (entry: Omit<SweepLogEntry, 'ts' | 'actor'>) =>
      input.state.appendLog({ ts: new Date(now).toISOString(), actor, ...entry });

    log({
      phase: 'attempt',
      path: candidate.path,
      size: candidate.sizeBytes,
      tier: candidate.tier,
      dev: candidate.stat.dev,
      ino: candidate.stat.ino,
    });

    const rejection = recheck(
      candidate,
      project,
      project ? projectRechecks.get(project.path) : undefined,
      input.config,
      now,
    );
    if (rejection) {
      log({ phase: 'skipped', path: candidate.path, outcome: 'skipped', reason: rejection });
      results.push({
        path: candidate.path,
        disposition: 'skipped',
        reason: rejection,
        sizeBytes: candidate.sizeBytes,
      });
      continue;
    }

    if (input.dryRun) {
      log({ phase: 'skipped', path: candidate.path, outcome: 'skipped', reason: 'dry_run' });
      results.push({
        path: candidate.path,
        disposition: 'skipped',
        reason: 'dry_run',
        sizeBytes: candidate.sizeBytes,
      });
      continue;
    }

    try {
      if (input.config.mode === 'permanent') {
        removePermanently(candidate.path);
        log({ phase: 'done', path: candidate.path, outcome: 'removed', size: candidate.sizeBytes });
        results.push({
          path: candidate.path,
          disposition: 'removed',
          sizeBytes: candidate.sizeBytes,
        });
        reclaimedBytes += candidate.sizeBytes;
        continue;
      }

      const batch = batchSet?.batchFor(candidate.path);
      if (!batch) {
        log({
          phase: 'skipped',
          path: candidate.path,
          outcome: 'skipped',
          reason: 'trash_unavailable',
        });
        results.push({
          path: candidate.path,
          disposition: 'skipped',
          reason: 'trash_unavailable',
          sizeBytes: candidate.sizeBytes,
        });
        continue;
      }
      const entry = addToTrashBatch(batch, candidate.path, {
        originalPath: candidate.path,
        kind: 'artifact',
        tier: candidate.tier,
        sizeBytes: candidate.sizeBytes,
        sizeComplete: candidate.sizeComplete,
      });
      log({
        phase: 'done',
        path: candidate.path,
        outcome: 'trashed',
        size: candidate.sizeBytes,
        trashPath: `${batch.manifest.batchId}/${entry.name}`,
      });
      results.push({
        path: candidate.path,
        disposition: 'removed',
        sizeBytes: candidate.sizeBytes,
        trashPath: `${batch.manifest.batchId}/${entry.name}`,
      });
      reclaimedBytes += candidate.sizeBytes;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log({ phase: 'failed', path: candidate.path, outcome: 'failed', error: message });
      results.push({
        path: candidate.path,
        disposition: 'failed',
        reason: message,
        sizeBytes: candidate.sizeBytes,
      });
      // A failed move/metadata write may have side effects. Preserve pending evidence
      // and do not keep deleting other candidates or purge backups in this run.
      stopReason = message;
    }
  }

  const removed = results.filter(item => item.disposition === 'removed').length;
  const errors = results.filter(item => item.disposition === 'failed').length;
  const skipped = results.filter(item => item.disposition === 'skipped').length;

  // 编排层传入的批次集合由编排层收尾（worktree 条目也在里面），这里只收尾自建的。
  if (!input.dryRun && !input.batches) batchSet?.finalize();

  // 批次过期清理：只要本轮真的执行（非 dry-run）就做，**与本轮是否删了东西无关**。
  // 过期清理是"到点就该发生"的事：如果只在有新增删除时才跑，一台长期没有可回收
  // 产物的机器会永远不清回收站。dry-run 仍然完全不碰磁盘。
  // 按批次整体清理（见 purgeTrashBatches），跨设备回收站也一起处理。
  let trashPruned: { removed: number; errors: number } | undefined;
  if (!input.dryRun && !stopReason && input.config.mode === 'trash') {
    try {
      const purged = purgeTrashBatches({
        retentionMs: input.config.trash.retentionMs,
        now,
        roots: trashRootsFor(input.config.roots),
        // 有未完成恢复的批次是唯一备份，绝不因到期被清掉。
        protectedReason: batchId => recoveryPendingReason(input.state.root, batchId),
        onPurged: batchId => restoreJournalStore(input.state.root, batchId).discard(),
      });
      trashPruned = { removed: purged.removed, errors: purged.errors };
    } catch {
      // 回收站清理是尽力而为，不影响删除结果
    }
  }

  return {
    results,
    removed,
    errors,
    skipped,
    reclaimedBytes,
    ...(batchSet && batchSet.batches.length
      ? { batchIds: batchSet.batches.map(batch => batch.manifest.batchId) }
      : {}),
    ...(trashPruned ? { trashPruned } : {}),
  };
}

/**
 * 项目级复核结论。
 *
 * 复核里有三件事只依赖"项目 + 本次候选集合"，与单个候选无关：项目是否仍 idle、
 * 候选是否仍被忽略、候选内是否仍无 tracked 内容。把它们按项目算一次，避免
 * `clean` 变成 `5 + 5N` 次子进程。
 */
type ProjectRecheck = {
  /** 确认被忽略的候选（相对路径）。 */
  ignored: Set<string>;
  /** 确认含 tracked 内容的候选（相对路径）。 */
  tracked: Set<string>;
  /** 批量查询失败时按路径记录拒绝理由（fail-closed，只影响该块）。 */
  rejected: Map<string, string>;
  activity: SweepActivity;
};

/** 单次批量调用的路径上限：避免 `ls-files` 的 pathspec 撑爆 argv。 */
const RECHECK_BATCH_SIZE = 256;

function* chunked<T>(items: readonly T[], size: number): Generator<T[]> {
  for (let index = 0; index < items.length; index += size) yield items.slice(index, index + size);
}

/** 按项目预计算复核事实；批量查询失败时只拒绝该块的候选。 */
function planProjectRecheck(
  project: { path: string; gitDir: string },
  candidates: readonly SweepCandidate[],
  now: number,
): ProjectRecheck {
  const relativePaths = candidates.map(candidate => candidate.path.slice(project.path.length + 1));
  const ignored = new Set<string>();
  const tracked = new Set<string>();
  const rejected = new Map<string, string>();

  // 每块一个独立预算：一个坏块不该耗尽整项目的额度，也不该让大项目永远超时。
  for (const chunk of chunked(relativePaths, RECHECK_BATCH_SIZE)) {
    try {
      for (const path of sweepIgnoredSubset(project.path, chunk, new ScanBudget()))
        ignored.add(path);
    } catch {
      for (const path of chunk) if (!rejected.has(path)) rejected.set(path, 'not_ignored');
    }
  }
  for (const chunk of chunked(relativePaths, RECHECK_BATCH_SIZE)) {
    try {
      for (const path of sweepTrackedSubset(project.path, chunk, new ScanBudget()))
        tracked.add(path);
    } catch {
      for (const path of chunk) if (!rejected.has(path)) rejected.set(path, 'tracked_content');
    }
  }

  const activity = sweepActivity(project.path, project.gitDir, now, {
    checkDirty: true,
    budget: new ScanBudget(),
  });
  return { ignored, tracked, rejected, activity };
}

/** 删除前复核；返回拒绝理由，通过时返回 undefined。 */
function recheck(
  candidate: SweepCandidate,
  project: { path: string; gitDir: string } | undefined,
  plan: ProjectRecheck | undefined,
  config: ResolvedSweepConfig,
  now: number,
): string | undefined {
  if (!project) return 'project_unresolved';

  const stat = lstatSync(candidate.path, { throwIfNoEntry: false });
  if (!stat) return 'changed_since_scan';
  if (stat.isSymbolicLink()) return 'symlink_boundary';

  const current = sweepEntryStat(candidate.path);
  if (!current || !sweepEntryStatEqual(current, candidate.stat)) return 'changed_since_scan';

  if (!plan) return 'project_unresolved';

  const relativePath = candidate.path.slice(project.path.length + 1);
  const batchRejection = plan.rejected.get(relativePath);
  if (batchRejection) return batchRejection;
  if (!plan.ignored.has(relativePath)) return 'not_ignored';
  if (plan.tracked.has(relativePath)) return 'tracked_content';

  // 单文件产物（`*.tsbuildinfo`、`.eslintcache` 等）不可能是目录树，跳过
  // `.git` 检测：对文件调 `opendirSync` 会抛 ENOTDIR，被误判成 `unreadable`
  // 后永远删不掉，还会让每次 clean 都以 `partial` / 退出码 1 结束。
  // scan 侧（`sweep-scan.ts`）早已这样跳过，这里必须对齐。
  if (stat.isDirectory()) {
    try {
      if (sweepContainsGitCheckout(candidate.path, new ScanBudget()))
        return 'contains_git_checkout';
    } catch {
      return 'unreadable';
    }
  }

  // 项目 idle 是"本轮所有删除之前"的快照；动手前用零子进程的 gitdir 时间戳再确认
  // 一次，避免把 clean 期间刚开始使用的项目当成闲置。
  if (plan.activity.idleDays === null) return 'no_activity';
  const activityMs = Math.max(plan.activity.activityMs, sweepGitStampMs(project.gitDir));
  if (!sweepClockValid(now, activityMs)) return 'clock_invalid';
  if (!sweepIsIdle(sweepIdleDays(now, activityMs), config.idleForMs)) return 'not_idle';

  return undefined;
}
