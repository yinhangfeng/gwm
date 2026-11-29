/**
 * `gwm sweep` 的整棵 linked worktree 回收。
 *
 * 与产物回收共享同一次发现、同一把机器级锁与同一份报告，但门禁更严：worktree
 * 目录里可能有 `.env`、日志、未跟踪的本地数据，删掉就是删掉。因此这里逐条要求
 * "干净工作区 + 非 detached + 未被 lock + 没有嵌套 worktree + 闲置达标"，
 * 并且在 `remoteProof` 打开时还要求"本地 HEAD 已被 origin 同名分支包含"。
 *
 * 删除语义：
 *
 * - `mode: "remove"`：`git worktree remove`，**保留 branch ref 与 Git 对象**，
 *   恢复只需 `gwm get <repo> --worktree <branch>`（普通仓库用 `git worktree add`）。
 * - `mode: "trash"`：目录移入回收站，再 `git worktree prune` 清掉 stale 注册。
 *
 * 不做的两件事：不 `fetch --all`（只定向一个分支），不递归 `rm` 兜底。
 */
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { GwmError } from './errors.js';
import { sweepGit } from './git-run.js';
import { assertSafeAncestors, ScanBudget } from './manifest.js';
import {
  OBJECT_ARCHIVE_DIR,
  createObjectArchive,
  objectArchivePath,
} from './sweep-object-archive.js';
import { sweepActivity, sweepIsIdle } from './sweep-idle.js';
import { repoIdentity } from './sweep-repo-identity.js';
import { assertPrivateDirectory } from './sweep-private.js';
import { nextTrashItemName } from './sweep-trash.js';
import { addToTrashBatch, createTrashBatchSet, type TrashBatchSet } from './sweep-trash.js';
import type {
  ResolvedSweepConfig,
  SweepCheckout,
  SweepRepository,
  SweepWorktreeCandidate,
  SweepWorktreeRemoteProof,
  SweepWorktreeSkipReason,
} from './sweep-types.js';

/** `git worktree list --porcelain` 里的一条注册记录。 */
interface WorktreeRecord {
  path: string;
  head?: string;
  branch?: string;
  locked: boolean;
  prunable: boolean;
}

export interface SweepWorktreePlanInput {
  checkout: SweepCheckout;
  repository: SweepRepository;
  config: ResolvedSweepConfig;
  now: number;
  budget: ScanBudget;
  /**
   * 远端证明的强度：
   * - `skip`：不检查（`--offline` 且未授权无证明删除）；
   * - `cached`：只用上次 fetch 留下的 `refs/remotes/origin/*`，不联网；
   * - `fresh`：定向 fetch 后再比较（只有 `clean` 会走到这里）。
   */
  remote: 'skip' | 'cached' | 'fresh';
}

function listWorktrees(primary: string, budget: ScanBudget): WorktreeRecord[] {
  const raw = sweepGit(primary, ['worktree', 'list', '--porcelain', '-z'], budget);
  const records: WorktreeRecord[] = [];
  let current: WorktreeRecord | undefined;
  for (const token of raw.split('\0')) {
    if (token === '') continue;
    if (token.startsWith('worktree ')) {
      current = { path: token.slice('worktree '.length), locked: false, prunable: false };
      records.push(current);
      continue;
    }
    if (!current) continue;
    if (token.startsWith('HEAD ')) current.head = token.slice('HEAD '.length);
    else if (token.startsWith('branch '))
      current.branch = token.slice('branch '.length).replace(/^refs\/heads\//, '');
    else if (token === 'locked' || token.startsWith('locked ')) current.locked = true;
    else if (token.startsWith('prunable')) current.prunable = true;
  }
  return records;
}

/**
 * 工作区里被忽略的条目数。
 *
 * `git worktree remove` 会把它们一起删掉（`.env`、本地数据库、日志、e2e 凭证），
 * 所以必须能报出来。只数顶层条目，不递归——数量级足够让人判断风险。
 */
function countIgnored(path: string, budget: ScanBudget): number | undefined {
  try {
    const raw = sweepGit(
      path,
      ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'],
      budget,
      true,
    );
    return raw.split('\0').filter(Boolean).length;
  } catch {
    return undefined;
  }
}

/** 工作区是否干净：tracked 修改与未忽略的未跟踪文件都算脏；ignored 文件不算。 */
function isClean(path: string, budget: ScanBudget): boolean {
  return sweepGit(path, ['status', '--porcelain', '-z', '--untracked-files=normal'], budget) === '';
}

/** assume-unchanged / skip-worktree 会让 `git status` 漏报改动，这里一票否决。 */
function hasHiddenIndexState(path: string, budget: ScanBudget): boolean {
  const raw = sweepGit(path, ['ls-files', '-v', '-z'], budget);
  for (const record of raw.split('\0')) {
    if (!record) continue;
    if (!record.startsWith('H ')) return true;
  }
  return false;
}

/** submodule / gitlink 的 checkout 有自己的生命周期，不跟着父 worktree 走。 */
function hasGitlink(path: string, budget: ScanBudget): boolean {
  const raw = sweepGit(path, ['ls-files', '--stage', '-z'], budget);
  for (const record of raw.split('\0')) if (record.startsWith('160000 ')) return true;
  return false;
}

/**
 * 仓库**本地**配置里的传输覆盖。
 *
 * 只查 `--local`：`.git/config` 属于被扫描的仓库（可能来自解压的 tarball），
 * 而全局配置是用户自己的选择。两类都要挡：
 *
 * - 重定向：`url.*.insteadOf` / `remote.*.{uploadpack,receivepack,vcs,proxy}`
 * - 代码执行：`core.sshCommand` / `core.gitProxy` / `remote.*.exec` /
 *   `protocol.*.allow`（`ext::` 传输会执行任意命令）
 *
 * 命中任何一条都无法证明"我 fetch 的是这个仓库的 origin"，直接跳过。
 */
function hasTransportOverride(primary: string, budget: ScanBudget): boolean {
  const raw = sweepGit(primary, ['config', '--local', '--list', '-z'], budget, true);
  for (const record of raw.split('\0')) {
    if (!record) continue;
    const key = record.slice(0, record.indexOf('\n') === -1 ? undefined : record.indexOf('\n'));
    const lower = key.toLowerCase();
    if (/^url\..*\.(insteadof|pushinsteadof)$/.test(lower)) return true;
    if (/^remote\..*\.(uploadpack|receivepack|vcs|proxy|exec)$/.test(lower)) return true;
    if (/^core\.(sshcommand|gitproxy)$/.test(lower)) return true;
    if (/^protocol\..*\.allow$/.test(lower)) return true;
  }
  const url = sweepGit(primary, ['config', '--local', '--get', 'remote.origin.url'], budget, true);
  if (/^ext::/i.test(url.trim())) return true;
  return false;
}

function branchOf(path: string, budget: ScanBudget): string | undefined {
  const name = sweepGit(path, ['symbolic-ref', '--quiet', '--short', 'HEAD'], budget, true).trim();
  return name || undefined;
}

/**
 * 解析用于证明的远端引用：**只接受 origin 的同名分支**。
 *
 * 不能接受任意 `refs/remotes/origin/*`：upstream 配成 `origin/main` 的分支会让
 * fetch 的 refspec `+refs/heads/<branch>:refs/remotes/origin/main` 覆写共享的
 * tracking ref，既污染用户的 pull/rebase，又让"HEAD 被远端包含"变成自证。
 * 没有 upstream 的本地分支（`git worktree add -b` 的常见结果）退回同名引用。
 */
function upstreamOf(primary: string, branch: string, budget: ScanBudget): string | undefined {
  const expected = `refs/remotes/origin/${branch}`;
  const ref = sweepGit(
    primary,
    ['for-each-ref', '--format=%(upstream)', `refs/heads/${branch}`],
    budget,
  ).trim();
  if (ref && ref !== expected) return undefined;
  const exists = sweepGit(primary, ['rev-parse', '--verify', '--quiet', expected], budget, true);
  return exists.trim() ? expected : undefined;
}

interface RemoteOutcome {
  proof?: SweepWorktreeRemoteProof;
  reason?: SweepWorktreeSkipReason;
}

function remoteProof(
  worktree: string,
  primary: string,
  branch: string,
  source: 'cached' | 'fresh',
  budget: ScanBudget,
  now: number,
): RemoteOutcome {
  if (hasTransportOverride(primary, budget)) return { reason: 'git_transport_unverifiable' };
  const upstream = upstreamOf(primary, branch, budget);
  if (!upstream) return { reason: 'unsupported_upstream' };
  if (source === 'fresh') {
    try {
      // 只定向取这一个分支：不碰 tags / submodule / maintenance，也不写 FETCH_HEAD。
      // 用 remote 名而不是 URL，凭据不会进入子进程 argv。
      sweepGit(
        primary,
        [
          'fetch',
          '--no-tags',
          '--no-recurse-submodules',
          '--no-auto-maintenance',
          '--no-write-fetch-head',
          '--refmap=',
          'origin',
          `+refs/heads/${branch}:${upstream}`,
        ],
        budget,
      );
    } catch (error) {
      if (error instanceof GwmError) return { reason: 'remote_unverified' };
      return { reason: 'remote_unverified' };
    }
  }
  let counts: string;
  let tip: string;
  try {
    // 必须在 worktree 里比较：primary 的 HEAD 通常是 main，用它算 ahead 会得出相反的结论。
    tip = sweepGit(worktree, ['rev-parse', upstream], budget).trim();
    counts = sweepGit(
      worktree,
      ['rev-list', '--left-right', '--count', `HEAD...${upstream}`],
      budget,
    );
    // fetch 与比较之间远端又被推了一次：这一轮的证据自相矛盾，跳过。
    if (sweepGit(worktree, ['rev-parse', upstream], budget).trim() !== tip)
      return { reason: 'remote_changed' };
  } catch {
    return { reason: source === 'fresh' ? 'remote_unverified' : 'remote_missing' };
  }
  // 只接受严格的 `<ahead> <behind>`：空输出或多余字段一律当作无法证明。
  const match = /^(\d+)\s+(\d+)$/.exec(counts.trim());
  if (!match) return { reason: 'remote_unverified' };
  const ahead = Number(match[1]);
  const behind = Number(match[2]);
  if (!Number.isSafeInteger(ahead) || !Number.isSafeInteger(behind))
    return { reason: 'remote_unverified' };
  return {
    proof: { ahead, behind, tip, fetchedAt: new Date(now).toISOString(), source },
  };
}

/** 评估一个 linked worktree；返回的报告项同时用于预览与执行。 */
export function planSweepWorktree(input: SweepWorktreePlanInput): SweepWorktreeCandidate {
  const { checkout, repository, config, now, budget } = input;
  const policy = config.worktrees;
  const skip = (
    reason: SweepWorktreeSkipReason,
    extra: Partial<SweepWorktreeCandidate> = {},
  ): SweepWorktreeCandidate => ({
    path: checkout.path,
    idleDays: null,
    lastActivity: null,
    status: 'REVIEW',
    reason,
    skipReason: reason,
    ...extra,
  });

  if (checkout.kind !== 'worktree') return skip('not_a_worktree');
  if (checkout.excludedReason) return skip('excluded');
  if (!policy.enabled) return skip('worktrees_disabled');
  if (!repository.primary) return skip('orphan_repository');

  try {
    assertSafeAncestors(checkout.path);
    const stat = lstatSync(checkout.path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return skip('symlink_boundary');
    // 跨设备意味着跨挂载点：worktree 与 primary 不在同一个文件系统时不做整棵删除。
    if (stat.dev !== lstatSync(repository.primary).dev) return skip('mount_boundary');
  } catch {
    return skip('unreadable');
  }

  let records: WorktreeRecord[];
  try {
    records = listWorktrees(repository.primary, budget);
  } catch {
    return skip('unreadable');
  }
  const record = records.find(item => item.path === checkout.path);
  if (!record) return skip('changed_since_scan');
  if (record.locked) return skip('locked');
  if (record.prunable) return skip('prunable');
  const nested = records.some(
    item =>
      item.path !== checkout.path &&
      item.path !== repository.primary &&
      item.path.startsWith(`${checkout.path}/`),
  );
  if (nested) return skip('nested_worktree');

  const branch = record.branch ?? branchOf(checkout.path, budget);
  const head = record.head;
  if (!head) return skip('unborn', { branch });
  if (!branch) return skip('detached_head', { head });

  try {
    if (!isClean(checkout.path, budget)) return skip('dirty', { branch, head });
    if (hasHiddenIndexState(checkout.path, budget))
      return skip('index_hidden_state', { branch, head });
    if (hasGitlink(checkout.path, budget)) return skip('submodule', { branch, head });
  } catch {
    return skip('unreadable', { branch, head });
  }

  const activity = sweepActivity(checkout.path, checkout.gitDir, now, { budget });
  if (activity.idleDays === null) return skip('no_activity', { branch, head });
  if (activity.idleDays < 0) return skip('clock_invalid', { branch, head });
  // 恢复指引用 origin URL 而不是本地路径：`gwm get` 接受仓库引用，本地路径不一定可解析。
  const originUrl = sweepGit(
    repository.primary,
    ['remote', 'get-url', 'origin'],
    budget,
    true,
  ).trim();
  const common = {
    branch,
    head,
    idleDays: activity.idleDays,
    lastActivity: activity.lastActivity,
    recovery: `gwm get ${originUrl || repository.primary} --worktree ${branch}`,
  };
  if (!sweepIsIdle(activity.idleDays, policy.idleForMs)) return skip('not_idle', common);

  const ignored = countIgnored(checkout.path, budget);
  const disclosed = ignored === undefined ? {} : { ignoredEntries: ignored };
  if (!policy.remoteProof)
    return { path: checkout.path, status: 'REMOVABLE', reason: 'idle', ...common, ...disclosed };
  if (input.remote === 'skip') return skip('remote_unverified', common);
  const outcome = remoteProof(
    checkout.path,
    repository.primary,
    branch,
    input.remote === 'fresh' ? 'fresh' : 'cached',
    budget,
    now,
  );
  if (!outcome.proof)
    return skip(outcome.reason ?? 'remote_unverified', { ...common, remote: undefined });
  if (outcome.proof.ahead > 0)
    return skip('unpushed_commits', { ...common, remote: outcome.proof });
  return {
    path: checkout.path,
    status: 'REMOVABLE',
    reason: 'idle',
    ...common,
    ...disclosed,
    remote: outcome.proof,
  };
}

export interface SweepWorktreeRemoval {
  path: string;
  disposition: 'removed' | 'skipped' | 'failed';
  reason?: string;
  trashPath?: string;
}

/** 从任意 worktree 反查 primary：`git worktree list` 的第一条就是主工作区。 */
export function resolvePrimaryOfWorktree(
  path: string,
  budget = new ScanBudget(),
): string | undefined {
  try {
    const records = listWorktrees(path, budget);
    return records[0]?.path;
  } catch {
    return undefined;
  }
}

/**
 * 执行整棵回收。
 *
 * 动手前重新取一次注册表与干净状态：扫描与删除之间的任何变化都按
 * `changed_since_scan` 跳过，不用旧结论删目录。
 */
export function removeSweepWorktree(input: {
  candidate: SweepWorktreeCandidate;
  primary: string;
  config: ResolvedSweepConfig;
  now: number;
  /** 与产物共用的批次集合；`mode: "trash"` 时条目落在同设备的批次里。 */
  batches?: TrashBatchSet;
  /** 隔离对象校验现场；不放在可自动 purge 的批次内部。 */
  stateRoot?: string;
  log?: (entry: {
    phase: 'attempt' | 'done' | 'skipped' | 'failed';
    outcome?: 'removed' | 'skipped' | 'failed';
    reason?: string;
    trashPath?: string;
    error?: string;
  }) => void;
}): SweepWorktreeRemoval {
  const { candidate, primary, config } = input;
  const path = candidate.path;
  const budget = new ScanBudget();
  const log = input.log ?? (() => {});
  log({ phase: 'attempt' });
  const done = (
    disposition: SweepWorktreeRemoval['disposition'],
    reason?: string,
    trashPath?: string,
  ): SweepWorktreeRemoval => {
    if (disposition === 'removed')
      log({ phase: 'done', outcome: 'removed', ...(trashPath ? { trashPath } : {}) });
    else if (disposition === 'skipped') log({ phase: 'skipped', outcome: 'skipped', reason });
    else log({ phase: 'failed', outcome: 'failed', error: reason });
    return {
      path,
      disposition,
      ...(reason ? { reason } : {}),
      ...(trashPath ? { trashPath } : {}),
    };
  };
  try {
    const record = listWorktrees(primary, budget).find(item => item.path === path);
    if (!record) return done('skipped', 'changed_since_scan');
    if (record.locked) return done('skipped', 'locked');
    if (record.prunable) return done('skipped', 'prunable');
    // 扫描与执行之间可能被 `update-index --assume-unchanged` 等手法藏起改动，
    // 复核必须重跑全部本地门禁，而不只是 `git status`。
    if (!isClean(path, budget)) return done('skipped', 'changed_since_scan');
    if (hasHiddenIndexState(path, budget)) return done('skipped', 'index_hidden_state');
    if (hasGitlink(path, budget)) return done('skipped', 'submodule');
    if (candidate.head && record.head !== candidate.head)
      return done('skipped', 'changed_since_scan');
  } catch {
    return done('skipped', 'unreadable');
  }

  if (config.worktrees.mode === 'trash') {
    try {
      const batchSet =
        input.batches ?? createTrashBatchSet({ roots: config.roots, now: input.now });
      const batch = batchSet.batchFor(path);
      if (!batch) return done('skipped', 'trash_unavailable');
      {
        // worktree 的"删除"不只是删目录：Git 还有一份 admin 目录
        // （`<common>/worktrees/<name>`，存 HEAD/index/gitdir 链接）。目录搬走后
        // `git worktree prune` 会把它删掉，所以先把它一起存进批次，还原时才能
        // 让 Git 重新认领这个 worktree。
        const adminPath = sweepGit(path, ['rev-parse', '--absolute-git-dir'], budget, true).trim();
        // 条目名先定下来：对象/admin 存档都按它命名，避免同名 worktree 互相覆盖。
        const itemName = nextTrashItemName(batch, basename(path));
        // 仓库身份：恢复时必须能证明"还是同一个仓库"，不能只看路径还在。
        const commonIdentity = repoIdentity(primary, budget);
        let adminArchive: string | undefined;
        if (adminPath && existsSync(adminPath)) {
          const relative = join('.gwm-admin', itemName);
          try {
            mkdirSync(join(batch.filesDir, '.gwm-admin'), { recursive: true, mode: 0o700 });
            cpSync(adminPath, join(batch.filesDir, relative), { recursive: true });
            adminArchive = relative;
          } catch {
            // 存档失败不阻断删除：还原时退化为"目录回来了但需要重新注册"。
            adminArchive = undefined;
          }
        }
        // 原提交的自包含存档：分支被删除并 GC 之后仍能恢复。
        // 存档失败必须放弃清理——否则"可恢复"只是口头承诺。
        let objectArchive: ReturnType<typeof createObjectArchive> | undefined;
        if (!commonIdentity || !candidate.head) return done('skipped', 'unreadable');
        if (candidate.head) {
          const relative = objectArchivePath(itemName);
          const destination = join(batch.filesDir, relative);
          mkdirSync(join(batch.filesDir, OBJECT_ARCHIVE_DIR), { recursive: true, mode: 0o700 });
          const validationRoot = join(input.stateRoot ?? batch.root, '.gwm-object-validation');
          assertSafeAncestors(input.stateRoot ?? batch.root);
          if (!existsSync(validationRoot)) mkdirSync(validationRoot, { mode: 0o700 });
          assertSafeAncestors(validationRoot);
          assertPrivateDirectory(validationRoot);
          objectArchive = createObjectArchive({
            worktree: path,
            oid: candidate.head,
            destination,
            scratch: join(validationRoot, `.verify-${itemName}-${randomUUID()}`),
            budget,
          });
        }
        const entry = addToTrashBatch(batch, path, {
          originalPath: path,
          kind: 'worktree',
          primary,
          // 存档按条目唯一名命名：两个仓库的同名 worktree 不能共用一个存档。
          ...(objectArchive
            ? {
                objectArchive: objectArchivePath(itemName),
                objectArchiveBytes: objectArchive.bytes,
                objectArchiveDigest: objectArchive.digest,
              }
            : {}),
          // 仓库身份：恢复时用它证明"还是同一个仓库"，而不是只看路径还在。
          ...(commonIdentity ? { commonIdentity } : {}),
          // 记录清理时的提交：恢复时用它判断分支是否漂移，以及能否 detached 恢复。
          ...(candidate.head ? { originalOid: candidate.head } : {}),
          ...(candidate.branch ? { branch: candidate.branch } : {}),
          ...(adminPath && adminArchive ? { adminPath, adminArchive } : {}),
        });
        sweepGit(primary, ['worktree', 'prune'], budget);
        return done('removed', undefined, `${batch.manifest.batchId}/${entry.name}`);
      }
    } catch (error) {
      return done('failed', error instanceof Error ? error.message : String(error));
    }
  }

  try {
    // 不带 `--force`：Git 自己会再拒绝一次 dirty / 被 lock 的 worktree。
    sweepGit(primary, ['worktree', 'remove', path], budget);
    return done('removed');
  } catch (error) {
    return done('failed', error instanceof Error ? error.message : String(error));
  }
}
