import { existsSync, mkdirSync, readdirSync, realpathSync, statSync, unlinkSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { loadConfig, resolveRepoContext } from './config.js';
import { withOperationLock } from './operation-lock.js';
import {
  assertCheckoutIdentity,
  commonGitDirectory,
  detachedHeadProtected,
  forgetCheckoutIdentity,
  readCheckoutIdentity,
  recordCheckoutIdentity,
  scanCheckoutIdentities,
  type CheckoutHeadPolicy,
  type CheckoutIdentity,
} from './checkout-identity.js';
import { GwmError, type GwmErrorCode } from './errors.js';
import { detectDefaultBranch, git, GitError } from './git.js';
import { inspectGitLayout } from './git-layout.js';
import { resolveRepoRef } from './repo-ref.js';
import { branchWorktreeDir, parseGitUrl, primaryDir, repoDir, slotWorktreeDir } from './paths.js';
import type { CheckoutKind, CloneMode, ResolvedConfig, WorktreeEncoding } from './types.js';

/**
 * 解析某 gitUrl 在当前生效配置下的关键路径与分支偏好来源。
 */
export interface RepoResolution {
  gitUrl: string;
  /** 仓库逻辑根：standard 下是 primary；grouped 下是容器目录。 */
  repoRoot: string;
  cloneDir: string;
  aliases: Record<string, string>;
  cloneMode: CloneMode;
  preferredBranch?: string;
  worktreeEncoding?: WorktreeEncoding;
}

/** 当前 checkout 的提交状态；empty 不等于仓库缺失。 */
export interface RepositoryHeadState {
  empty: boolean;
  unborn: boolean;
  head: string | null;
}

export interface GetRepoResult extends RepositoryHeadState {
  url: string;
  repoRoot: string;
  cloneMode: CloneMode;
  checkoutKind: CheckoutKind;
  primary: string;
  path: string;
  worktree: string;
  branch: string;
  slot?: string;
  created: boolean;
  dirty: boolean;
}

/** update 命令结果；dirty 表示 reset 前是否检测到本地改动。 */
export interface UpdateRepoResult {
  url: string;
  repoRoot: string;
  cloneMode: CloneMode;
  checkoutKind: CheckoutKind;
  primary: string;
  path: string;
  worktree: string;
  branch: string;
  slot?: string;
  dirty: boolean;
  forced: boolean;
  ahead: number;
  behind: number;
  fastForward: boolean;
}

/** 路径查询结构化结果。 */
export interface RepoPathInfo {
  url: string;
  repoRoot: string;
  cloneMode: CloneMode;
  checkoutKind: CheckoutKind;
  primary: string;
  branch?: string;
  slot?: string;
  worktree?: string;
  path: string;
  /** 目标 checkout 路径是否已存在于本地且为 Git 工作区（可直接读源码）。 */
  cloned: boolean;
  /** 生效配置链的 root 文件路径；未声明 root 时为 null。 */
  configRoot: string | null;
  /** 本次定位是否加载了全局 `~/.gwm-config.json`。 */
  globalLoaded: boolean;
}

/** 仓库状态问题。 */
export interface RepoStatusIssue {
  code: GwmErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

/** 布局状态。保留旧字段名，便于 JSON 消费方稳定读取。 */
export interface RepoLayoutStatus {
  cloneMode: CloneMode;
  exists: boolean;
  directory: boolean;
  primaryGitValid: boolean;
  valid: boolean;
  reason?: string;
}

/** 单个 checkout/worktree 状态。 */
export interface WorktreeStatus {
  path: string;
  exists: boolean;
  directory: boolean;
  registered: boolean;
  dirty: boolean;
}

/** status 命令结构化结果。 */
export interface RepoStatus extends RepositoryHeadState {
  url: string;
  branch: string;
  /** 当前分支跟踪的 upstream，例如 origin/main；无 upstream 时不返回。 */
  upstream?: string;
  /** 当前 HEAD 相对 upstream 的本地领先提交数；无 upstream 时不返回。 */
  ahead?: number;
  /** 当前 HEAD 相对 upstream 的本地落后提交数；无 upstream 时不返回。 */
  behind?: number;
  repoRoot: string;
  cloneMode: CloneMode;
  checkoutKind: CheckoutKind;
  primary: string;
  slot?: string;
  worktree: string;
  layout: RepoLayoutStatus;
  worktreeStatus: WorktreeStatus;
  dirty: boolean;
  issues: RepoStatusIssue[];
}

/** doctor 给出的非破坏性建议。 */
export interface DoctorRecommendation {
  code: GwmErrorCode | 'OK';
  message: string;
  command?: string;
  destructive: boolean;
  argv: string[];
  requiresConfirmation: boolean;
}

/** doctor 命令结构化结果。 */
export interface DoctorResult {
  healthy: boolean;
  status: RepoStatus;
  recommendations: DoctorRecommendation[];
}

/** 已注册 worktree 的结构化信息。 */
export interface ListedWorktree {
  checkoutKind: CheckoutKind;
  path: string;
  branch: string;
  slot?: string;
  /** HEAD 处于 detached 状态：branch 报 HEAD，按名字或按路径都能删。 */
  detached?: boolean;
  dirty: boolean;
  prunable: boolean;
  prunableReason?: string;
}

/** worktree 列表结果。 */
export interface ListWorktreesResult {
  url: string;
  repoRoot: string;
  cloneMode: CloneMode;
  primary: string;
  worktrees: ListedWorktree[];
}

/** remove worktree 结果。 */
export interface RemoveWorktreeResult {
  url: string;
  repoRoot: string;
  cloneMode: CloneMode;
  checkoutKind: Exclude<CheckoutKind, 'primary'>;
  path: string;
  branch?: string;
  slot?: string;
  removed: boolean;
  pruned: boolean;
}

/** slot 分支切换结果。 */
export interface SwitchSlotBranchResult {
  url: string;
  repoRoot: string;
  cloneMode: CloneMode;
  checkoutKind: 'slot';
  primary: string;
  path: string;
  worktree: string;
  slot: string;
  previousBranch: string;
  branch: string;
  dirty: boolean;
  created: boolean;
}

/** 孤儿身份元数据：对应目录已不是注册 worktree。 */
export interface OrphanIdentity {
  /** 元数据文件绝对路径。 */
  file: string;
  /** 元数据里记录的 checkout 路径；文件不可解析时不返回。 */
  path?: string;
  kind?: 'branch' | 'slot';
  name?: string;
  /** unregistered：记录合法但目录已不是注册 worktree；unreadable：元数据无法解析。 */
  reason: 'unregistered' | 'unreadable';
}

/** prune 结果。 */
export interface PruneWorktreesResult {
  url: string;
  repoRoot: string;
  cloneMode: CloneMode;
  primary: string;
  pruned: boolean;
  dryRun: boolean;
  candidates: Array<{ path: string; head?: string; protected: boolean; branch?: string }>;
  /** 孤儿身份元数据；默认只报告，purgedOrphans 表示本次是否真的删掉了孤儿元数据。 */
  orphanIdentities: OrphanIdentity[];
  purgedOrphans: boolean;
}

/** get 行为选项。 */
export interface GetRepoOptions {
  /** 命名工作区槽位；传入后目录名不再绑定分支。 */
  slot?: string;
  /** 新建目标分支时使用的来源分支；传入后 get 不再把目标分支当作已存在分支。 */
  from?: string;
  /** 临时覆盖布局模式，不写入配置。 */
  cloneMode?: CloneMode;
  /** 临时覆盖 primary 初始化分支，不写入配置。 */
  preferredBranch?: string;
}

/** update 行为选项。 */
export interface UpdateRepoOptions {
  /** dirty worktree 时是否允许丢弃本地改动并强制 reset。 */
  force?: boolean;
  /** 更新 slot 当前分支。 */
  slot?: string;
  /** 临时覆盖布局模式，不写入配置。 */
  cloneMode?: CloneMode;
}

/** 切换 slot 的行为选项。 */
export interface SwitchSlotOptions {
  /** dirty slot 时是否允许强制切换。 */
  force?: boolean;
  /** 从已有分支切出目标新分支。 */
  from?: string;
  /** 临时覆盖布局模式，不写入配置。 */
  cloneMode?: CloneMode;
}

/** status/path 行为选项。 */
export interface CheckoutQueryOptions {
  slot?: string;
  /** 显式更新远端引用，不改变 checkout。 */
  refresh?: boolean;
  /** 临时覆盖布局模式，不写入配置。 */
  cloneMode?: CloneMode;
}

interface CheckoutRequest {
  kind: CheckoutKind;
  branch?: string;
  slot?: string;
  from?: string;
}

/**
 * 依据生效配置解析某仓库的上下文（就近声明模型）。
 */
export function resolveRepo(gitUrl: string, resolved: ResolvedConfig): RepoResolution {
  const { cloneDir, aliases, defaultCloneMode, worktreeEncoding } = resolveRepoContext(
    resolved,
    gitUrl,
  );
  const root = repoDir(cloneDir, gitUrl, aliases);
  const entry = resolved.repos[gitUrl];
  return {
    gitUrl,
    repoRoot: root,
    cloneDir,
    aliases,
    cloneMode: entry?.cloneMode ?? defaultCloneMode,
    preferredBranch: entry?.preferredBranch,
    worktreeEncoding,
  };
}

/**
 * 确定要使用的分支：显式 > 配置 preferredBranch > 探测远端 HEAD。
 * @param symbolicHead 已探测到的远端 symbolic HEAD，可省去一次 HEAD 查询
 */
export function determineBranch(
  gitUrl: string,
  explicit: string | undefined,
  resolution: RepoResolution,
  symbolicHead?: string,
): string {
  if (explicit) return explicit;
  if (resolution.preferredBranch) return resolution.preferredBranch;
  if (symbolicHead) return symbolicHead;
  return detectDefaultBranch(gitUrl);
}

function checkoutRequest(
  branch: string | undefined,
  options: CheckoutQueryOptions & { from?: string } = {},
): CheckoutRequest {
  if (branch === 'HEAD')
    throw new GwmError(
      'INVALID_ARGUMENT',
      'HEAD 不是可用的 worktree 选择器：detached worktree 请用 gwm worktree remove <repo-ref> <dir> 定位，其余命令请改用 --slot 或分支名',
      { branch },
    );
  if (options.from && !branch) {
    throw new GwmError('INVALID_ARGUMENT', '--from 需要配合目标分支使用');
  }
  if (options.slot) return { kind: 'slot', branch, slot: options.slot, from: options.from };
  if (branch) return { kind: 'branch', branch, from: options.from };
  return { kind: 'primary' };
}

function primaryPath(resolution: RepoResolution): string {
  return primaryDir(resolution.repoRoot, resolution.cloneMode);
}

function checkoutPath(resolution: RepoResolution, request: CheckoutRequest): string {
  if (request.kind === 'primary') return primaryPath(resolution);
  if (request.kind === 'slot') {
    if (!request.slot) throw new GwmError('INVALID_ARGUMENT', 'slot worktree 需要 slot 名称');
    validateSlotName(resolution, request.slot);
    return slotWorktreeDir(
      resolution.repoRoot,
      resolution.cloneMode,
      request.slot,
      resolution.worktreeEncoding,
    );
  }
  if (!request.branch) throw new GwmError('INVALID_ARGUMENT', 'branch worktree 需要分支名');
  return branchWorktreeDir(
    resolution.repoRoot,
    resolution.cloneMode,
    request.branch,
    resolution.worktreeEncoding,
  );
}

function validateSlotName(resolution: RepoResolution, slot: string): void {
  if (resolution.cloneMode === 'grouped' && slot === 'main') {
    throw new GwmError('INVALID_ARGUMENT', 'grouped 模式下 slot 名不能为 main，避免与 @main 冲突', {
      slot,
      cloneMode: resolution.cloneMode,
    });
  }
}

function isEmptyDirectory(dir: string): boolean {
  if (!existsSync(dir)) return true;
  return readdirSync(dir).length === 0;
}

function samePath(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return resolve(a) === resolve(b);
  }
}

function isGitWorkTree(dir: string): boolean {
  const inside = git(['rev-parse', '--is-inside-work-tree'], { cwd: dir, allowFail: true });
  return inside.status === 0 && inside.stdout.trim() === 'true';
}

/**
 * 目标路径是否是本地 Git 工作区根目录，且 origin 与请求仓库一致。
 * 与 isInitialized 不同：这里对任何异常都返回 false，不抛错，适合状态查询。
 */
function isCheckoutPresent(dir: string, gitUrl: string): boolean {
  try {
    if (!existsSync(dir) || !statSync(dir).isDirectory() || !isGitWorkTree(dir)) return false;
    const top = git(['rev-parse', '--show-toplevel'], { cwd: dir, allowFail: true });
    return top.status === 0 && samePath(dir, top.stdout.trim()) && remoteOriginUrl(dir) === gitUrl;
  } catch {
    return false;
  }
}

function gitDir(dir: string): string | undefined {
  const res = git(['rev-parse', '--git-dir'], { cwd: dir, allowFail: true });
  if (res.status !== 0) return undefined;
  return resolve(dir, res.stdout.trim());
}

function gitCommonDir(dir: string): string | undefined {
  const res = git(['rev-parse', '--git-common-dir'], { cwd: dir, allowFail: true });
  if (res.status !== 0) return undefined;
  return resolve(dir, res.stdout.trim());
}

/** 子进程版 primary 判定；只在文件系统形态无法证明时使用。 */
function gitPrimaryWorkTree(dir: string): boolean {
  if (!isGitWorkTree(dir)) return false;
  const gd = gitDir(dir);
  const common = gitCommonDir(dir);
  return Boolean(gd && common && samePath(gd, common));
}

/**
 * 判断目录是否是普通 primary checkout（不是 linked worktree、不是 bare）。
 *
 * 先走纯文件系统探测（`inspectGitLayout`）：linked worktree 的 `.git` 是
 * gitfile，`commondir` 指向共享目录，与 primary 的差别一眼可见。只有形态无法
 * 证明时才回退到三次 `rev-parse`，语义与 `gitPrimaryWorkTree` 完全一致。
 */
function isPrimaryGitWorkTree(dir: string): boolean {
  const inspected = inspectGitLayout(dir);
  if (inspected.kind === 'checkout') return inspected.layout.primary;
  if (inspected.kind === 'absent') return false;
  return gitPrimaryWorkTree(dir);
}

function currentBranch(dir: string): string {
  const branch = git(['branch', '--show-current'], { cwd: dir, allowFail: true });
  if (branch.status === 0 && branch.stdout.trim()) return branch.stdout.trim();

  const abbrev = git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir, allowFail: true });
  return abbrev.stdout.trim() || 'HEAD';
}

/**
 * `remote.origin.url`。
 *
 * 先读仓库自己的 config（一次小文件读）；config 带 `include` 等无法本地证明的
 * 形态才回退到 `git config --get`。
 */
function remoteOriginUrl(dir: string): string | undefined {
  const inspected = inspectGitLayout(dir);
  if (inspected.kind === 'checkout') {
    const { origin } = inspected.layout;
    if (origin.kind === 'url') return origin.url;
  }
  const remote = git(['config', '--get', 'remote.origin.url'], { cwd: dir, allowFail: true });
  if (remote.status !== 0) return undefined;
  return remote.stdout.trim();
}

function validatePrimary(resolution: RepoResolution): string | undefined {
  const primary = primaryPath(resolution);
  if (!existsSync(primary)) return '目标路径不存在';
  if (!statSync(primary).isDirectory()) return `目标路径已存在但不是目录: ${primary}`;
  if (!isGitWorkTree(primary)) return '目标路径不是合法的普通 Git 工作区';
  const top = git(['rev-parse', '--show-toplevel'], { cwd: primary, allowFail: true });
  if (top.status !== 0 || !samePath(primary, top.stdout)) return '目标路径不是 Git 工作区根目录';
  if (!isPrimaryGitWorkTree(primary)) return '目标路径是 linked checkout，不是普通 primary';
  if (remoteOriginUrl(primary) !== resolution.gitUrl) {
    return `origin URL 与目标不一致: ${remoteOriginUrl(primary) ?? '未配置 origin'}`;
  }
  return undefined;
}

/** 判断 primary 是否已初始化。 */
export function isInitialized(resolution: RepoResolution): boolean {
  const primary = primaryPath(resolution);
  if (!existsSync(primary)) return false;
  if (!statSync(primary).isDirectory()) {
    throw new GwmError('LAYOUT_INVALID', `目标路径已存在但不是目录: ${primary}`, {
      path: primary,
      cloneMode: resolution.cloneMode,
    });
  }
  if (isEmptyDirectory(primary)) return false;

  const invalidReason = validatePrimary(resolution);
  if (invalidReason) {
    throw new GwmError(
      'LAYOUT_INVALID',
      `目标目录不是 gwm ${resolution.cloneMode} 布局: ${invalidReason}`,
      {
        path: primary,
        cloneMode: resolution.cloneMode,
      },
    );
  }
  return true;
}

function withRepoOperation<T>(resolution: RepoResolution, action: () => T): T {
  const primary = primaryPath(resolution);
  return withOperationLock(primary, () => {
    const common =
      existsSync(primary) && isGitWorkTree(primary) ? commonGitDirectory(primary) : undefined;
    return common ? withOperationLock(common, action) : action();
  });
}

/**
 * 远端探测结果：只保留判定 primary 初始化策略所需的引用信息。
 */
interface RemotePrimaryProbe {
  /** 远端 symbolic HEAD 指向的分支名（无 symbolic HEAD 时为 undefined）。 */
  symbolicHead?: string;
  /** 远端存在的 `refs/heads/<name>` 分支名集合（精确比较用）。 */
  heads: Set<string>;
  /** 远端是否存在 tag 引用。 */
  hasTags: boolean;
}

/** ls-remote 中一行 `<oid>\t<refname>` 的解析。 */
const LS_REMOTE_REF_LINE = /^[0-9a-f]+\s+(\S+)$/;
/** ls-remote --symref 的 symbolic HEAD 行：`ref: refs/heads/<name>\tHEAD`。 */
const LS_REMOTE_SYMBOLIC_HEAD = /^ref:\s+refs\/heads\/(\S+)\s+HEAD$/;

/**
 * 定向探测远端的分支/标签与 symbolic HEAD。
 *
 * 只请求 `HEAD`、`refs/heads/*`、`refs/tags/*`，不拉全量引用：真实远端可能有
 * 数万个 MR / 临时引用（例如 acme/big-repo 有 31,877 个），全量 ls-remote 输出会
 * 达到数 MiB。带 pattern 的查询在这些远端上仍然只有分支数量级的输出。
 *
 * `--exit-code` 在「远端可访问但没有匹配引用」时返回 2，这是空仓库的合法信号，
 * 不是网络失败；其余非零退出码仍按 Git 错误抛出，避免把网络/权限问题误判为空仓库。
 */
function probeRemotePrimary(gitUrl: string): RemotePrimaryProbe {
  const res = git(
    ['ls-remote', '--symref', '--exit-code', gitUrl, 'HEAD', 'refs/heads/*', 'refs/tags/*'],
    { allowFail: true },
  );
  if (res.status !== 0 && res.status !== 2) {
    // 保留原始 git 诊断：网络/权限问题不能被误判成空仓库，也不能只剩一句概括。
    throw new GitError(`远端引用探测失败:\n${res.stderr || res.stdout}`, res, 'git', [
      'git',
      'ls-remote',
      '--symref',
      '--exit-code',
      gitUrl,
      'HEAD',
      'refs/heads/*',
      'refs/tags/*',
    ]);
  }
  const probe: RemotePrimaryProbe = { heads: new Set(), hasTags: false };
  for (const line of res.stdout.split('\n')) {
    if (!line) continue;
    const symbolic = line.match(LS_REMOTE_SYMBOLIC_HEAD);
    if (symbolic) {
      probe.symbolicHead = symbolic[1];
      continue;
    }
    const ref = line.match(LS_REMOTE_REF_LINE);
    if (!ref) continue;
    const refname = ref[1];
    // 裸 HEAD 行（detached HEAD 远端）不需要单独记录：heads/tags 都为空时
    // 会走空仓库分支，clone 后由 Git 自行得到 detached checkout，与既有行为一致。
    if (refname.startsWith('refs/heads/')) probe.heads.add(refname.slice('refs/heads/'.length));
    else if (refname.startsWith('refs/tags/')) probe.hasTags = true;
  }
  return probe;
}

function clonePrimary(resolution: RepoResolution): void {
  const primary = primaryPath(resolution);
  if (resolution.preferredBranch) {
    git(['check-ref-format', '--branch', resolution.preferredBranch]);
  }
  // 一次定向探测同时拿到 symbolic HEAD、分支集合与 tag 是否存在，避免全量引用。
  const probe = probeRemotePrimary(resolution.gitUrl);
  // 只有非 heads/tags 引用（如纯 refs/merge-requests/*）的远端按空仓库处理：
  // 这与 `git clone` 一致（git 会提示 cloned an empty repository）。
  const hasRefs = probe.heads.size > 0 || probe.hasTags;
  mkdirSync(dirname(primary), { recursive: true });
  if (hasRefs) {
    // 优先级保持：显式 > 配置 preferredBranch > 探测到的远端 symbolic HEAD > 单独探测。
    const branch = determineBranch(resolution.gitUrl, undefined, resolution, probe.symbolicHead);
    // 精确比较 refname，不用 includes：ls-remote 的 pattern 是后缀/组件边界匹配，
    // `refs/heads/x` 可能同时命中 `refs/heads/a/refs/heads/x`。
    if (!probe.heads.has(branch)) {
      throw new GwmError('BRANCH_NOT_FOUND', '远端没有请求的 primary 分支；不会改用同名 tag', {
        gitUrl: resolution.gitUrl,
        branch,
      });
    }
    git(['clone', '--branch', branch, resolution.gitUrl, primary]);
  } else {
    const branch = resolution.preferredBranch ?? probe.symbolicHead;
    if (branch && !resolution.preferredBranch) git(['check-ref-format', '--branch', branch]);
    git(['clone', resolution.gitUrl, primary]);
    if (branch && !repositoryHeadState(primary).head) {
      git(['symbolic-ref', 'HEAD', `refs/heads/${branch}`], { cwd: primary });
    }
  }
}

function ensurePrimary(resolution: RepoResolution): { path: string; created: boolean } {
  const primary = primaryPath(resolution);
  if (!isInitialized(resolution)) {
    clonePrimary(resolution);
    return { path: primary, created: true };
  }
  return { path: primary, created: false };
}

function repositoryHeadState(dir: string): RepositoryHeadState {
  const commit = git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], {
    cwd: dir,
    allowFail: true,
  });
  const head = commit.status === 0 ? commit.stdout : null;
  if (head !== null) return { head, unborn: false, empty: false };
  const symbolic = git(['symbolic-ref', '--quiet', 'HEAD'], { cwd: dir, allowFail: true });
  return {
    head,
    unborn: head === null && symbolic.status === 0,
    empty: head === null && !hasAnyCommit(dir),
  };
}

function assertRepositoryHasCommits(primary: string): void {
  if (repositoryHeadState(primary).empty) {
    throw new GwmError(
      'EMPTY_REPOSITORY',
      '仓库没有提交，无法创建依赖提交的 worktree；请先由用户创建初始提交',
      { primary },
    );
  }
}

function registeredWorktreePaths(primary: string): string[] {
  const res = git(['worktree', 'list', '--porcelain'], { cwd: primary, allowFail: true });
  if (res.status !== 0) return [];
  return res.stdout
    .split('\n')
    .filter(line => line.startsWith('worktree '))
    .map(line => line.slice('worktree '.length).trim());
}

interface RegisteredWorktree {
  path: string;
  head?: string;
  branch?: string;
  prunable: boolean;
  prunableReason?: string;
}

function registeredWorktrees(primary: string): RegisteredWorktree[] {
  const res = git(['worktree', 'list', '--porcelain'], { cwd: primary, allowFail: true });
  if (res.status !== 0) return [];
  const result: RegisteredWorktree[] = [];
  let currentPath: string | undefined;
  let currentHead: string | undefined;
  let currentBranchName: string | undefined;
  let currentPrunable = false;
  let currentPrunableReason: string | undefined;

  const flushCurrent = (): void => {
    if (!currentPath) return;
    result.push({
      path: currentPath,
      head: currentHead,
      branch: currentBranchName,
      prunable: currentPrunable,
      prunableReason: currentPrunableReason,
    });
  };

  for (const line of res.stdout.split('\n')) {
    if (line === '') {
      flushCurrent();
      currentPath = undefined;
      currentBranchName = undefined;
      currentHead = undefined;
      currentPrunable = false;
      currentPrunableReason = undefined;
      continue;
    }
    if (line.startsWith('worktree ')) {
      flushCurrent();
      currentPath = line.slice('worktree '.length).trim();
      currentBranchName = undefined;
      currentHead = undefined;
      currentPrunable = false;
      currentPrunableReason = undefined;
    } else if (line.startsWith('HEAD ')) {
      currentHead = line.slice(5).trim();
    } else if (line.startsWith('branch ')) {
      const ref = line.slice('branch '.length).trim();
      currentBranchName = ref.replace(/^refs\/heads\//, '');
    } else if (line.startsWith('prunable')) {
      currentPrunable = true;
      currentPrunableReason = line.slice('prunable'.length).trim() || undefined;
    }
  }
  flushCurrent();
  return result;
}

function isRegisteredWorktree(primary: string, dir: string): boolean {
  return registeredWorktreePaths(primary).some(path => samePath(path, dir));
}

interface WorktreeBranchHolder {
  path: string;
  heldBy: 'primary' | 'worktree';
  prunable: boolean;
  prunableReason?: string;
}

/**
 * 找出当前把 `branch` checkout 出去的 worktree（若有）。
 * Git 不允许同一分支被多个 worktree 同时 checkout，据此可在创建前预判冲突。
 * 返回目标既可能是 primary，也可能是某个 slot / 用户手建 worktree；stale 记录也要返回，
 * 否则后续 `git worktree add` 会报底层错误，用户看不到是哪条注册信息占用了分支。
 */
function worktreeHoldingBranch(primary: string, branch: string): WorktreeBranchHolder | undefined {
  const res = git(['worktree', 'list', '--porcelain'], { cwd: primary, allowFail: true });
  if (res.status !== 0) return undefined;
  let currentPath: string | undefined;
  let currentBranchName: string | undefined;
  let currentPrunable = false;
  let currentPrunableReason: string | undefined;

  const flushCurrent = (): WorktreeBranchHolder | undefined => {
    if (currentPath && currentBranchName === branch) {
      return {
        path: currentPath,
        heldBy: samePath(currentPath, primary) ? 'primary' : 'worktree',
        prunable: currentPrunable,
        prunableReason: currentPrunableReason,
      };
    }
    return undefined;
  };

  for (const line of res.stdout.split('\n')) {
    if (line === '') {
      const holder = flushCurrent();
      if (holder) return holder;
      currentPath = undefined;
      currentBranchName = undefined;
      currentPrunable = false;
      currentPrunableReason = undefined;
      continue;
    }
    if (line.startsWith('worktree ')) {
      const holder = flushCurrent();
      if (holder) return holder;
      currentPath = line.slice('worktree '.length).trim();
      currentBranchName = undefined;
      currentPrunable = false;
      currentPrunableReason = undefined;
    } else if (line.startsWith('branch ')) {
      // 形如：branch refs/heads/feat/x
      const ref = line.slice('branch '.length).trim();
      currentBranchName = ref.replace(/^refs\/heads\//, '');
    } else if (line.startsWith('prunable')) {
      currentPrunable = true;
      currentPrunableReason = line.slice('prunable'.length).trim() || undefined;
    }
  }
  return flushCurrent();
}

function branchAlreadyCheckedOutError(
  branch: string,
  holder: WorktreeBranchHolder,
  checkoutKind: CheckoutKind,
): GwmError {
  const holderText = holder.heldBy === 'primary' ? 'primary 主仓库' : `worktree ${holder.path}`;
  const staleText = holder.prunable ? '（该 worktree 记录可 prune，可能是残留注册信息）' : '';
  const actionText = checkoutKind === 'slot' ? '创建 slot worktree' : '创建同名 branch worktree';
  return new GwmError(
    'BRANCH_ALREADY_CHECKED_OUT',
    `分支 ${branch} 已被 ${holderText} 占用${staleText}，无法${actionText}。请先释放占用方后重试。`,
    {
      branch,
      heldBy: holder.heldBy,
      holder: holder.path,
      prunable: holder.prunable,
      ...(holder.prunableReason ? { prunableReason: holder.prunableReason } : {}),
    },
  );
}

/** 检测 worktree 是否存在未提交、暂存或未跟踪改动。 */
export function isWorktreeDirty(dir: string): boolean {
  const res = git(['status', '--porcelain'], { cwd: dir });
  return res.stdout.trim().length > 0;
}

/**
 * 某分支的 worktree 是否已存在。
 */
export function worktreeExists(resolution: RepoResolution, branch: string): boolean {
  const primary = primaryPath(resolution);
  const dir = branchWorktreeDir(
    resolution.repoRoot,
    resolution.cloneMode,
    branch,
    resolution.worktreeEncoding,
  );
  if (!existsSync(dir)) return false;
  if (!statSync(dir).isDirectory()) {
    throw new GwmError('LAYOUT_INVALID', `分支 worktree 目标路径已存在但不是目录: ${dir}`, {
      worktree: dir,
      branch,
    });
  }
  if (!isRegisteredWorktree(primary, dir)) {
    throw new GwmError(
      'WORKTREE_UNREGISTERED',
      `分支 worktree 目标路径已存在但不是注册 worktree: ${dir}`,
      {
        worktree: dir,
        branch,
      },
    );
  }
  assertCheckoutIdentity(primary, dir, 'branch', branch, resolution.worktreeEncoding);
  return true;
}

function localBranchExists(primary: string, branch: string): boolean {
  const res = git(['show-ref', '--verify', `refs/heads/${branch}`], {
    cwd: primary,
    allowFail: true,
  });
  return res.status === 0;
}

function remoteBranchExists(primary: string, remote: string, branch: string): boolean {
  // pattern 用完整 refname 而不是裸分支名：ls-remote 的 pattern 是后缀/组件边界匹配，
  // 裸名 `x` 会同时匹配 `refs/heads/a/x`，多返回无关引用。这里只为减少输出，
  // 存在性判断仍以精确 refname 比较为准。
  const pattern = `refs/heads/${branch}`;
  const res = git(['ls-remote', '--exit-code', '--heads', remote, pattern], {
    cwd: primary,
    allowFail: true,
  });
  if (res.status !== 0 && res.status !== 2) {
    throw new GitError(
      '远端分支查询失败',
      res,
      'git',
      ['git', 'ls-remote', '--exit-code', '--heads', remote, pattern],
      primary,
    );
  }
  return res.stdout.split('\n').some(line => line.split(/\s+/)[1] === pattern);
}

function remoteNames(primary: string): string[] {
  const res = git(['remote'], { cwd: primary, allowFail: true });
  if (res.status !== 0 || !res.stdout) return [];
  return res.stdout
    .split(/\s+/)
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
}

function resolveRemoteBranchShorthand(
  primary: string,
  startPoint: string,
): { remote: string; branch: string } | undefined {
  const remotesPrefix = 'refs/remotes/';
  const short = startPoint.startsWith(remotesPrefix)
    ? startPoint.slice(remotesPrefix.length)
    : startPoint;
  for (const remote of remoteNames(primary)) {
    const prefix = `${remote}/`;
    if (short.startsWith(prefix) && short.length > prefix.length) {
      return { remote, branch: short.slice(prefix.length) };
    }
  }
  return undefined;
}

function canFallbackToOriginBranch(startPoint: string): boolean {
  return (
    !startPoint.startsWith('refs/') &&
    !startPoint.includes('@{') &&
    !startPoint.includes('~') &&
    !startPoint.includes('^')
  );
}

/**
 * 仓库里是否有任何可达的 commit。
 *
 * 原来对 `for-each-ref` 的**每个 ref** 跑一次 `rev-parse --verify`，在引用很多的
 * 仓库（实测有 31 877 个引用的远端）会退化成数万次子进程。`rev-list -1 --all`
 * 一次就能回答；只有它自己失败（例如某个 ref 损坏）时才回退到逐个探测。
 */
function hasAnyCommit(primary: string): boolean {
  const reachable = git(['rev-list', '-1', '--all'], { cwd: primary, allowFail: true });
  if (reachable.status === 0) return reachable.stdout.trim().length > 0;
  const refs = git(['for-each-ref', '--format=%(objectname)'], { cwd: primary, allowFail: true });
  return refs.stdout
    .split('\n')
    .filter(Boolean)
    .some(ref => isResolvableStartPoint(primary, ref));
}

function isResolvableStartPoint(primary: string, startPoint: string): boolean {
  const res = git(['rev-parse', '--verify', '--quiet', `${startPoint}^{commit}`], {
    cwd: primary,
    allowFail: true,
  });
  return res.status === 0;
}

function resolveBranchStartPoint(primary: string, startPoint: string): string {
  if (isResolvableStartPoint(primary, startPoint)) return startPoint;

  const remoteBranch = resolveRemoteBranchShorthand(primary, startPoint);
  if (remoteBranch) {
    // 远端跟踪分支可能尚未 fetch 到本地；先按 Git remote/branch 语义补一次。
    git(['fetch', remoteBranch.remote, remoteBranch.branch], { cwd: primary });
    if (isResolvableStartPoint(primary, startPoint)) return startPoint;
  }

  if (canFallbackToOriginBranch(startPoint) && remoteBranchExists(primary, 'origin', startPoint)) {
    git(['fetch', 'origin', startPoint], { cwd: primary });
    return `origin/${startPoint}`;
  }

  throw new GwmError('BRANCH_NOT_FOUND', `来源 start point 不存在: ${startPoint}`, {
    startPoint,
  });
}

function assertBranchRefAvailable(primary: string, branch: string): void {
  git(['check-ref-format', '--branch', branch], { cwd: primary });
  git(['check-ref-format', `refs/heads/${branch}`], { cwd: primary });
  const refs = git(['for-each-ref', '--format=%(refname)', 'refs/heads'], { cwd: primary })
    .stdout.split('\n')
    .filter(Boolean);
  const target = `refs/heads/${branch}`;
  if (refs.some(ref => ref.startsWith(`${target}/`) || target.startsWith(`${ref}/`))) {
    throw new GwmError('BRANCH_ALREADY_EXISTS', '目标分支与现有分支 ref 命名空间冲突', { branch });
  }
}

function assertNewBranchAvailable(
  primary: string,
  branch: string,
  checkoutKind: CheckoutKind,
): void {
  assertBranchRefAvailable(primary, branch);
  if (localBranchExists(primary, branch) || remoteBranchExists(primary, 'origin', branch)) {
    throw new GwmError('BRANCH_ALREADY_EXISTS', `目标分支已存在，不能从 --from 新建: ${branch}`, {
      branch,
      checkoutKind,
    });
  }
}

function addBranchWorktree(
  resolution: RepoResolution,
  primary: string,
  branch: string,
  from?: string,
): string {
  const dir = branchWorktreeDir(
    resolution.repoRoot,
    resolution.cloneMode,
    branch,
    resolution.worktreeEncoding,
  );
  if (from) {
    // --from 表示从已有分支切出一个全新的目标分支，不再拉取同名远端分支。
    const startPoint = resolveBranchStartPoint(primary, from);
    git(['worktree', 'add', '-b', branch, dir, startPoint], { cwd: primary });
    return dir;
  }
  if (localBranchExists(primary, branch)) {
    git(['worktree', 'add', dir, branch], { cwd: primary });
  } else {
    git(['fetch', 'origin', `refs/heads/${branch}:refs/remotes/origin/${branch}`], {
      cwd: primary,
    });
    git(['worktree', 'add', '-b', branch, dir, `origin/${branch}`], { cwd: primary });
  }
  return dir;
}

function addSlotWorktree(
  resolution: RepoResolution,
  primary: string,
  slot: string,
  initialBranch: string,
  from?: string,
): string {
  validateSlotName(resolution, slot);
  const dir = slotWorktreeDir(
    resolution.repoRoot,
    resolution.cloneMode,
    slot,
    resolution.worktreeEncoding,
  );
  if (from) {
    // slot 的 --from 也表示从已有分支切出目标分支；slot 名只决定目录。
    const startPoint = resolveBranchStartPoint(primary, from);
    git(['worktree', 'add', '-b', initialBranch, dir, startPoint], { cwd: primary });
    return dir;
  }

  // slot 不是分支绑定 worktree，但初始化时仍应停在用户指定的分支上。
  // 分支占用冲突在调用方预检查并以 BRANCH_ALREADY_CHECKED_OUT 失败。
  if (localBranchExists(primary, initialBranch)) {
    git(['worktree', 'add', dir, initialBranch], { cwd: primary });
  } else {
    git(['fetch', 'origin', `refs/heads/${initialBranch}:refs/remotes/origin/${initialBranch}`], {
      cwd: primary,
    });
    git(['worktree', 'add', '-b', initialBranch, dir, `origin/${initialBranch}`], {
      cwd: primary,
    });
  }
  return dir;
}

function ensureExistingWorktree(primary: string, dir: string, kind: CheckoutKind): void {
  if (!existsSync(dir)) return;
  if (!statSync(dir).isDirectory()) {
    throw new GwmError('LAYOUT_INVALID', `${kind} worktree 目标路径已存在但不是目录: ${dir}`, {
      worktree: dir,
      checkoutKind: kind,
    });
  }
  if (!isRegisteredWorktree(primary, dir)) {
    throw new GwmError(
      'WORKTREE_UNREGISTERED',
      `${kind} worktree 目标路径已存在但不是注册 worktree: ${dir}`,
      {
        worktree: dir,
        checkoutKind: kind,
      },
    );
  }
}

/**
 * get：确保 primary、branch worktree 或 slot worktree 存在。命中已存在时不更新。
 */
export function getRepo(
  gitUrl: string,
  branch: string | undefined,
  startDir?: string,
  options: GetRepoOptions = {},
): GetRepoResult {
  gitUrl = resolveRepoRef(gitUrl, startDir).gitUrl;
  const resolved = loadConfig(startDir);
  const resolution = resolveRepo(gitUrl, resolved);
  if (options.cloneMode) resolution.cloneMode = options.cloneMode;
  return withRepoOperation(resolution, () => {
    if (options.preferredBranch) resolution.preferredBranch = options.preferredBranch;
    const request = checkoutRequest(branch, options);
    if (request.kind === 'slot') validateSlotName(resolution, request.slot!);
    const primary = ensurePrimary(resolution);
    return withOperationLock(commonGitDirectory(primary.path), () => {
      if (request.kind === 'primary') {
        const actualBranch = currentBranch(primary.path);
        return {
          url: gitUrl,
          repoRoot: resolution.repoRoot,
          cloneMode: resolution.cloneMode,
          checkoutKind: 'primary',
          primary: primary.path,
          path: primary.path,
          worktree: primary.path,
          branch: actualBranch,
          created: primary.created,
          dirty: isWorktreeDirty(primary.path),
          ...repositoryHeadState(primary.path),
        };
      }

      assertRepositoryHasCommits(primary.path);
      if (request.kind === 'branch') {
        const targetBranch = request.branch!;
        const dir = branchWorktreeDir(
          resolution.repoRoot,
          resolution.cloneMode,
          targetBranch,
          resolution.worktreeEncoding,
        );
        ensureExistingWorktree(primary.path, dir, 'branch');
        if (existsSync(dir))
          assertCheckoutIdentity(
            primary.path,
            dir,
            'branch',
            targetBranch,
            resolution.worktreeEncoding,
          );
        const created = !existsSync(dir);
        if (request.from && !created) {
          throw new GwmError(
            'BRANCH_ALREADY_EXISTS',
            `目标分支 worktree 已存在，不能从 --from 新建: ${targetBranch}`,
            { branch: targetBranch, worktree: dir, checkoutKind: 'branch' },
          );
        }
        if (created) {
          // 目录尚不存在时才需要新建 worktree。Git 不允许同一分支被多个 worktree 同时 checkout，
          // 若该分支已被 primary 或其它 worktree（slot / 用户手建）占用，提前报明确错误，
          // 避免把 git 的原始失败透传成 UNKNOWN_ERROR。
          if (request.from) assertNewBranchAvailable(primary.path, targetBranch, 'branch');
          const holder = worktreeHoldingBranch(primary.path, targetBranch);
          if (holder && !samePath(holder.path, dir)) {
            throw branchAlreadyCheckedOutError(targetBranch, holder, 'branch');
          }
          addBranchWorktree(resolution, primary.path, targetBranch, request.from);
          recordCheckoutIdentity(primary.path, dir, 'branch', targetBranch);
        }
        const actualBranch = currentBranch(dir);
        if (actualBranch !== targetBranch) {
          throw new GwmError(
            'BRANCH_MISMATCH',
            `branch worktree 当前分支为 ${actualBranch || '未知'}，请求分支为 ${targetBranch}`,
            { branch: targetBranch, currentBranch: actualBranch, worktree: dir },
          );
        }
        return {
          url: gitUrl,
          repoRoot: resolution.repoRoot,
          cloneMode: resolution.cloneMode,
          checkoutKind: 'branch',
          primary: primary.path,
          path: dir,
          worktree: dir,
          branch: targetBranch,
          created,
          dirty: isWorktreeDirty(dir),
          ...repositoryHeadState(dir),
        };
      }

      const slot = request.slot!;
      const initialBranch =
        request.branch ?? resolution.preferredBranch ?? currentBranch(primary.path);
      const dir = slotWorktreeDir(
        resolution.repoRoot,
        resolution.cloneMode,
        slot,
        resolution.worktreeEncoding,
      );
      ensureExistingWorktree(primary.path, dir, 'slot');
      if (existsSync(dir))
        assertCheckoutIdentity(primary.path, dir, 'slot', slot, resolution.worktreeEncoding);
      const created = !existsSync(dir);
      if (request.from && !created) {
        throw new GwmError(
          'BRANCH_ALREADY_EXISTS',
          `slot worktree 已存在，不能从 --from 新建目标分支: ${initialBranch}`,
          { branch: initialBranch, slot, worktree: dir, checkoutKind: 'slot' },
        );
      }
      if (created) {
        if (request.from) assertNewBranchAvailable(primary.path, initialBranch, 'slot');
        const holder = worktreeHoldingBranch(primary.path, initialBranch);
        if (holder) throw branchAlreadyCheckedOutError(initialBranch, holder, 'slot');
        addSlotWorktree(resolution, primary.path, slot, initialBranch, request.from);
        recordCheckoutIdentity(primary.path, dir, 'slot', slot);
      }
      return {
        url: gitUrl,
        repoRoot: resolution.repoRoot,
        cloneMode: resolution.cloneMode,
        checkoutKind: 'slot',
        primary: primary.path,
        path: dir,
        worktree: dir,
        branch: currentBranch(dir),
        slot,
        created,
        dirty: isWorktreeDirty(dir),
        ...repositoryHeadState(dir),
      };
    });
  });
}

/** fetch refs only; never checkout, merge, reset or initialize missing repositories. */
export function fetchRepo(gitUrl: string, startDir?: string): RepoStatus {
  const resolution = resolveRepo(gitUrl, loadConfig(startDir));
  return withRepoOperation(resolution, () => {
    fetchResolvedRepo(resolution);
    return inspectRepoStatus(resolution, { kind: 'primary' });
  });
}

function fetchResolvedRepo(resolution: RepoResolution): void {
  if (!isInitialized(resolution))
    throw new GwmError('REPO_MISSING', '仓库尚未获取，请先执行 gwm get', {
      gitUrl: resolution.gitUrl,
    });
  git(['fetch', 'origin'], { cwd: primaryPath(resolution) });
}

interface UpdatePlan {
  dirty: boolean;
  ahead: number;
  behind: number;
  fastForward: boolean;
}

function parseAheadBehind(stdout: string): { ahead: number; behind: number } {
  const [aheadText = '0', behindText = '0'] = stdout.trim().split(/\s+/);
  return {
    ahead: Number.parseInt(aheadText, 10) || 0,
    behind: Number.parseInt(behindText, 10) || 0,
  };
}

function trackingStatus(dir: string): { upstream?: string; ahead?: number; behind?: number } {
  const upstream = git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], {
    cwd: dir,
    allowFail: true,
  });
  if (upstream.status !== 0 || !upstream.stdout.trim()) return {};

  const counts = git(['rev-list', '--left-right', '--count', `HEAD...${upstream.stdout.trim()}`], {
    cwd: dir,
    allowFail: true,
  });
  if (counts.status !== 0) {
    return { upstream: upstream.stdout.trim(), ahead: 0, behind: 0 };
  }
  return {
    upstream: upstream.stdout.trim(),
    ...parseAheadBehind(counts.stdout),
  };
}

function updateTargetRef(
  dir: string,
  branch: string,
): { ref: string; remoteBranch?: { remote: string; branch: string } } {
  const upstream = git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], {
    cwd: dir,
    allowFail: true,
  });
  if (upstream.status === 0 && upstream.stdout.trim()) {
    const ref = upstream.stdout.trim();
    return { ref, remoteBranch: resolveRemoteBranchShorthand(dir, ref) };
  }
  return { ref: `origin/${branch}`, remoteBranch: { remote: 'origin', branch } };
}

function ensureFetchedReset(dir: string, branch: string, force: boolean): UpdatePlan {
  assertRepositoryHasCommits(dir);
  const dirty = isWorktreeDirty(dir);
  if (dirty && !force) {
    throw new GwmError(
      'WORKTREE_DIRTY',
      `目标 worktree 存在本地改动，默认拒绝执行会丢弃改动的 reset --hard。请先检查 ${dir}，确认可丢弃后再显式使用 --force。`,
      { branch, worktree: dir },
    );
  }
  const target = updateTargetRef(dir, branch);
  if (target.remoteBranch) {
    git(['fetch', target.remoteBranch.remote, target.remoteBranch.branch], { cwd: dir });
  }
  const counts = git(['rev-list', '--left-right', '--count', `HEAD...${target.ref}`], {
    cwd: dir,
  });
  const { ahead, behind } = parseAheadBehind(counts.stdout);
  if ((ahead > 0 || (ahead === 0 && behind > 0)) && !force) {
    if (ahead > 0) {
      throw new GwmError(
        'UPDATE_NOT_FAST_FORWARD',
        `目标 worktree 存在本地提交，默认拒绝 reset --hard 覆盖历史。请先检查 ${dir}，确认可丢弃后再显式使用 --force。`,
        { branch, worktree: dir, ahead, behind },
      );
    }
    git(['merge', '--ff-only', target.ref], { cwd: dir });
    return { dirty, ahead, behind, fastForward: true };
  }
  if (force) {
    git(['reset', '--hard', target.ref], { cwd: dir });
    return { dirty, ahead, behind, fastForward: false };
  }
  return { dirty, ahead, behind, fastForward: false };
}

function assertExistingCheckout(
  resolution: RepoResolution,
  request: CheckoutRequest,
  primary: string,
  head: CheckoutHeadPolicy = 'exact',
): string {
  const dir = checkoutPath(resolution, request);
  if (!existsSync(dir) || !statSync(dir).isDirectory() || !isRegisteredWorktree(primary, dir)) {
    throw new GwmError(
      'WORKTREE_MISSING',
      `目标 ${request.kind} worktree 尚未获取，请先执行 gwm get`,
      {
        checkoutKind: request.kind,
        worktree: dir,
        branch: request.branch,
        slot: request.slot,
      },
    );
  }
  if (request.kind !== 'primary') {
    assertCheckoutIdentity(
      primary,
      dir,
      request.kind,
      request.kind === 'slot' ? request.slot! : request.branch!,
      resolution.worktreeEncoding,
      { head },
    );
  }
  return dir;
}

/** update：默认保护 dirty worktree；显式 force 时才 reset --hard 丢弃改动。 */
export function updateRepo(
  gitUrl: string,
  branch: string | undefined,
  startDir?: string,
  options: UpdateRepoOptions = {},
): UpdateRepoResult {
  const resolved = loadConfig(startDir);
  const resolution = resolveRepo(gitUrl, resolved);
  if (options.cloneMode) resolution.cloneMode = options.cloneMode;
  return withRepoOperation(resolution, () => {
    const request = checkoutRequest(branch, options);
    if (!isInitialized(resolution)) {
      throw new GwmError(
        'REPO_MISSING',
        `仓库尚未获取，无法更新: ${gitUrl}\n请先执行 gwm get ${gitUrl}`,
        {
          gitUrl,
          repoRoot: resolution.repoRoot,
          cloneMode: resolution.cloneMode,
        },
      );
    }
    const primary = primaryPath(resolution);
    assertRepositoryHasCommits(primary);

    if (request.kind === 'primary') {
      const actualBranch = currentBranch(primary);
      const plan = ensureFetchedReset(primary, actualBranch, Boolean(options.force));
      return {
        url: gitUrl,
        repoRoot: resolution.repoRoot,
        cloneMode: resolution.cloneMode,
        checkoutKind: 'primary',
        primary,
        path: primary,
        worktree: primary,
        branch: actualBranch,
        dirty: plan.dirty,
        forced: Boolean(options.force),
        ahead: plan.ahead,
        behind: plan.behind,
        fastForward: plan.fastForward,
      };
    }

    if (request.kind === 'branch') {
      const targetBranch = request.branch!;
      const dir = assertExistingCheckout(resolution, request, primary);
      if (currentBranch(dir) !== targetBranch) {
        throw new GwmError(
          'BRANCH_MISMATCH',
          `branch worktree 当前分支与请求分支不一致: ${targetBranch}`,
          {
            branch: targetBranch,
            worktree: dir,
          },
        );
      }
      const plan = ensureFetchedReset(dir, targetBranch, Boolean(options.force));
      return {
        url: gitUrl,
        repoRoot: resolution.repoRoot,
        cloneMode: resolution.cloneMode,
        checkoutKind: 'branch',
        primary,
        path: dir,
        worktree: dir,
        branch: targetBranch,
        dirty: plan.dirty,
        forced: Boolean(options.force),
        ahead: plan.ahead,
        behind: plan.behind,
        fastForward: plan.fastForward,
      };
    }

    const dir = assertExistingCheckout(resolution, request, primary);
    const actualBranch = currentBranch(dir);
    const plan = ensureFetchedReset(dir, actualBranch, Boolean(options.force));
    return {
      url: gitUrl,
      repoRoot: resolution.repoRoot,
      cloneMode: resolution.cloneMode,
      checkoutKind: 'slot',
      primary,
      path: dir,
      worktree: dir,
      branch: actualBranch,
      slot: request.slot,
      dirty: plan.dirty,
      forced: Boolean(options.force),
      ahead: plan.ahead,
      behind: plan.behind,
      fastForward: plan.fastForward,
    };
  });
}

function slotFromPath(resolution: RepoResolution, path: string): string | undefined {
  if (resolution.cloneMode === 'grouped') {
    const parent = dirname(path);
    const name = basename(path);
    if (samePath(parent, resolution.repoRoot) && name.startsWith('@') && name !== '@main') {
      return resolution.worktreeEncoding === 'escaped'
        ? decodeURIComponent(name.slice(1))
        : name.slice(1).replace(/__/g, '/');
    }
    return undefined;
  }
  const prefix = `${resolution.repoRoot}@@`;
  return path.startsWith(prefix)
    ? resolution.worktreeEncoding === 'escaped'
      ? decodeURIComponent(path.slice(prefix.length))
      : path.slice(prefix.length).replace(/__/g, '/')
    : undefined;
}

function classifyRegisteredWorktree(
  resolution: RepoResolution,
  primary: string,
  item: RegisteredWorktree,
): Pick<ListedWorktree, 'checkoutKind' | 'slot'> {
  if (samePath(item.path, primary)) return { checkoutKind: 'primary' };
  const identity = readCheckoutIdentity(primary, item.path);
  if (identity)
    return identity.kind === 'slot'
      ? { checkoutKind: 'slot', slot: identity.name }
      : { checkoutKind: 'branch' };
  const slot = slotFromPath(resolution, item.path);
  if (slot) return { checkoutKind: 'slot', slot };
  return { checkoutKind: 'branch' };
}

/** 列出 primary 管理的所有注册 worktree，包含 gwm branch 与 slot。 */
export function listWorktrees(gitUrl: string, startDir?: string): ListWorktreesResult {
  const resolved = loadConfig(startDir);
  const resolution = resolveRepo(gitUrl, resolved);
  if (!isInitialized(resolution)) {
    throw new GwmError('REPO_MISSING', `仓库尚未获取，无法列出 worktree: ${gitUrl}`, {
      gitUrl,
      repoRoot: resolution.repoRoot,
      cloneMode: resolution.cloneMode,
    });
  }
  const primary = primaryPath(resolution);
  const worktrees = registeredWorktrees(primary).map(item => {
    const classified = classifyRegisteredWorktree(resolution, primary, item);
    const branch = item.branch ?? (existsSync(item.path) ? currentBranch(item.path) : 'HEAD');
    return {
      checkoutKind: classified.checkoutKind,
      path: item.path,
      branch,
      ...(item.branch === undefined && existsSync(item.path) && branch === 'HEAD'
        ? { detached: true }
        : {}),
      slot: classified.slot,
      dirty:
        existsSync(item.path) && statSync(item.path).isDirectory()
          ? isWorktreeDirty(item.path)
          : false,
      prunable: item.prunable,
      ...(item.prunableReason ? { prunableReason: item.prunableReason } : {}),
    };
  });
  return {
    url: gitUrl,
    repoRoot: resolution.repoRoot,
    cloneMode: resolution.cloneMode,
    primary,
    worktrees,
  };
}

/** remove 行为选项。 */
export interface RemoveWorktreeOptions extends CheckoutQueryOptions {
  force?: boolean;
  /** 按路径定位 checkout（等价于位置参数 dir）；detached 或已切到其它分支时用它。 */
  path?: string;
}

/**
 * 按路径解析待删除 checkout：身份元数据是唯一依据，未注册、无元数据或不可验证一律拒绝。
 * 与 git worktree remove <path> 一致，删除对象是目录本身，因此不比对 HEAD 停在哪个分支；
 * 目录是否 dirty、detached 提交是否受保护由后续保护检查决定。
 */
function resolveRemoveTargetByPath(
  resolution: RepoResolution,
  primary: string,
  input: string,
): { kind: CheckoutIdentity['kind']; name: string; dir: string } {
  const dir = resolve(input);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new GwmError(
      'WORKTREE_MISSING',
      '路径不存在；残留的 stale 注册信息请用 gwm worktree prune 清理',
      { path: dir },
    );
  }
  if (samePath(dir, primary)) {
    throw new GwmError('INVALID_ARGUMENT', 'primary 不能通过 worktree remove 删除', {
      path: dir,
    });
  }
  if (!isRegisteredWorktree(primary, dir)) {
    throw new GwmError('PATH_COLLISION', '路径未指向此仓库注册的 worktree', { path: dir });
  }
  const identity = readCheckoutIdentity(primary, dir);
  if (!identity) {
    throw new GwmError(
      'PATH_COLLISION',
      'checkout 无身份元数据，无法证明 branch/slot 类型；拒绝按路径删除',
      { path: dir },
    );
  }
  assertCheckoutIdentity(primary, dir, identity.kind, identity.name, resolution.worktreeEncoding, {
    head: 'allow-any',
  });
  return { kind: identity.kind, name: identity.name, dir };
}

/** 删除指定 branch/slot worktree；primary 不能通过该命令删除。 */
export function removeWorktree(
  gitUrl: string,
  branch: string | undefined,
  startDir?: string,
  options: RemoveWorktreeOptions = {},
): RemoveWorktreeResult {
  const resolved = loadConfig(startDir);
  const resolution = resolveRepo(gitUrl, resolved);
  if (options.cloneMode) resolution.cloneMode = options.cloneMode;
  return withRepoOperation(resolution, () => {
    if (!isInitialized(resolution)) {
      throw new GwmError('REPO_MISSING', `仓库尚未获取，无法删除 worktree: ${gitUrl}`, {
        gitUrl,
        repoRoot: resolution.repoRoot,
      });
    }
    const primary = primaryPath(resolution);
    const target = (() => {
      if (options.path) {
        if (branch || options.slot)
          throw new GwmError('INVALID_ARGUMENT', '目录与 --worktree/--slot 互斥，只能选择其一', {
            path: options.path,
          });
        return resolveRemoveTargetByPath(resolution, primary, options.path);
      }
      const request = checkoutRequest(branch, options);
      if (request.kind === 'primary') {
        throw new GwmError(
          'INVALID_ARGUMENT',
          'removeWorktree 需要指定 --worktree、--slot 或 worktree 目录',
        );
      }
      // 按名字寻址只放宽 detached：目录被切到另一个真实分支仍算身份错位。
      const dir = assertExistingCheckout(resolution, request, primary, 'allow-detached');
      const name = (request.kind === 'slot' ? request.slot : request.branch)!;
      return { kind: request.kind, name, dir };
    })();
    const dir = target.dir;
    const attachedBranch = currentBranch(dir);
    const item = registeredWorktrees(primary).find(item => samePath(item.path, dir));
    if (item && !item.branch && !detachedHeadProtected(primary, item.head) && !options.force) {
      throw new GwmError(
        'DETACHED_HEAD_UNPROTECTED',
        'detached HEAD 未受其他 ref 保护；仅显式 --force 允许清理',
        { path: dir, head: item.head },
      );
    }
    const dirty = isWorktreeDirty(dir);
    if (dirty && !options.force) {
      throw new GwmError(
        'WORKTREE_DIRTY',
        `目标 worktree 存在本地改动，默认拒绝删除。请先检查 ${dir}，确认可丢弃后再显式使用 --force。`,
        { worktree: dir, branch, slot: options.slot },
      );
    }
    git(['worktree', 'remove', ...(options.force ? ['--force'] : []), dir], { cwd: primary });
    forgetCheckoutIdentity(primary, dir);
    return {
      url: gitUrl,
      repoRoot: resolution.repoRoot,
      cloneMode: resolution.cloneMode,
      checkoutKind: target.kind,
      path: dir,
      branch:
        target.kind === 'branch'
          ? target.name
          : attachedBranch === 'HEAD'
            ? undefined
            : attachedBranch,
      slot: target.kind === 'slot' ? target.name : undefined,
      removed: true,
      pruned: false,
    };
  });
}

/** 找出已失去注册 worktree 的身份元数据；Git 侧删干净后注册表里查不到，只能靠元数据反查。 */
function collectOrphanIdentities(
  primary: string,
  registered: RegisteredWorktree[] = registeredWorktrees(primary),
): OrphanIdentity[] {
  const result: OrphanIdentity[] = [];
  for (const entry of scanCheckoutIdentities(primary)) {
    if (!entry.identity) {
      result.push({ file: entry.file, reason: 'unreadable' });
      continue;
    }
    const { path, kind, name } = entry.identity;
    if (registered.some(item => samePath(item.path, path))) continue;
    result.push({ file: entry.file, path, kind, name, reason: 'unregistered' });
  }
  return result;
}

/** 清理 stale worktree 注册信息，并识别已失去注册 worktree 的孤儿身份元数据。 */
export function pruneWorktrees(
  gitUrl: string,
  startDir?: string,
  options: { dryRun?: boolean; force?: boolean; purgeOrphans?: boolean } = {},
): PruneWorktreesResult {
  const resolved = loadConfig(startDir);
  const resolution = resolveRepo(gitUrl, resolved);
  return withRepoOperation(resolution, () => {
    if (!isInitialized(resolution)) {
      throw new GwmError('REPO_MISSING', `仓库尚未获取，无法 prune worktree: ${gitUrl}`, {
        gitUrl,
        repoRoot: resolution.repoRoot,
      });
    }
    if (options.purgeOrphans && options.dryRun)
      throw new GwmError('INVALID_ARGUMENT', '--purge-orphans 与 --dry-run 互斥，只能选择其一');
    const primary = primaryPath(resolution);
    const registered = registeredWorktrees(primary);
    const candidates = registered
      .filter(item => item.prunable)
      .map(item => ({
        path: item.path,
        head: item.head,
        branch: item.branch,
        protected: Boolean(item.branch) || detachedHeadProtected(primary, item.head),
      }));
    // Git 侧删干净后注册表里查不到，只能靠元数据反查：path 不再是注册 worktree 即为孤儿。
    const orphanIdentities = collectOrphanIdentities(primary, registered);
    let purged = 0;
    if (!options.dryRun) {
      const unsafe = candidates.filter(item => !item.protected);
      if (unsafe.length && !options.force)
        throw new GwmError(
          'DETACHED_HEAD_UNPROTECTED',
          'prune 候选包含未保护 detached HEAD；先检查 dry-run 或显式 --force',
          { candidates: unsafe },
        );
      git(['worktree', 'prune', '--expire=now'], { cwd: primary });
      for (const item of candidates) forgetCheckoutIdentity(primary, item.path);
      for (const orphan of options.purgeOrphans ? orphanIdentities : [])
        if (existsSync(orphan.file)) {
          unlinkSync(orphan.file);
          purged += 1;
        }
    }
    return {
      url: gitUrl,
      repoRoot: resolution.repoRoot,
      cloneMode: resolution.cloneMode,
      primary,
      pruned: !options.dryRun,
      dryRun: Boolean(options.dryRun),
      candidates,
      orphanIdentities,
      purgedOrphans: purged > 0,
    };
  });
}

function assertSwitchTargetSafe(dir: string, target: string): void {
  // Preflight untracked path/file-directory conflicts before any authorized tracked discard.
  const untracked = git(['ls-files', '--others', '-z'], { cwd: dir, raw: true })
    .stdout.split('\0')
    .filter(Boolean);
  const targetFiles = git(['ls-tree', '-r', '--name-only', '-z', target], { cwd: dir, raw: true })
    .stdout.split('\0')
    .filter(Boolean);
  const conflicts = untracked.filter(path =>
    targetFiles.some(
      file => file === path || file.startsWith(`${path}/`) || path.startsWith(`${file}/`),
    ),
  );
  if (conflicts.length)
    throw new GwmError('GIT_FAILED', '未跟踪文件与目标分支冲突，未丢弃任何文件', {
      worktree: dir,
      conflicts,
    });
}

/** 在已有 slot worktree 内安全切换或创建目标分支。 */
export function switchSlotBranch(
  gitUrl: string,
  slot: string,
  branch: string,
  startDir?: string,
  options: SwitchSlotOptions = {},
): SwitchSlotBranchResult {
  const resolved = loadConfig(startDir);
  const resolution = resolveRepo(gitUrl, resolved);
  if (options.cloneMode) resolution.cloneMode = options.cloneMode;
  return withRepoOperation(resolution, () => {
    validateSlotName(resolution, slot);
    if (!isInitialized(resolution)) {
      throw new GwmError('REPO_MISSING', `仓库尚未获取，无法切换 slot: ${gitUrl}`, {
        gitUrl,
        repoRoot: resolution.repoRoot,
      });
    }
    const primary = primaryPath(resolution);
    const request = checkoutRequest(undefined, { slot });
    const dir = assertExistingCheckout(resolution, request, primary);
    const dirty = isWorktreeDirty(dir);
    if (dirty && !options.force) {
      throw new GwmError(
        'WORKTREE_DIRTY',
        `slot worktree 存在本地改动，默认拒绝切换分支。请先检查 ${dir}，确认可丢弃后再显式使用 --force。`,
        { worktree: dir, slot, branch },
      );
    }
    if (options.from) assertNewBranchAvailable(primary, branch, 'slot');
    const holder = worktreeHoldingBranch(primary, branch);
    if (holder && !samePath(holder.path, dir))
      throw branchAlreadyCheckedOutError(branch, holder, 'slot');
    const previousBranch = currentBranch(dir);
    let created = false;
    if (options.from) {
      const startPoint = resolveBranchStartPoint(primary, options.from);
      assertSwitchTargetSafe(dir, startPoint);
      if (options.force && dirty)
        git(['restore', '--source=HEAD', '--staged', '--worktree', '.'], { cwd: dir });
      git(['checkout', '--no-overwrite-ignore', '-b', branch, startPoint], { cwd: dir });
      created = true;
    } else {
      assertBranchRefAvailable(primary, branch);
      const local = localBranchExists(primary, branch);
      if (!local) {
        git(['fetch', 'origin', `refs/heads/${branch}:refs/remotes/origin/${branch}`], {
          cwd: primary,
        });
      }
      const target = local ? `refs/heads/${branch}` : `refs/remotes/origin/${branch}`;
      assertSwitchTargetSafe(dir, target);
      if (options.force && dirty)
        git(['restore', '--source=HEAD', '--staged', '--worktree', '.'], { cwd: dir });
      if (local) {
        git(['checkout', '--no-overwrite-ignore', branch], { cwd: dir });
      } else {
        git(['checkout', '--no-overwrite-ignore', '-b', branch, target], { cwd: dir });
        created = true;
      }
    }
    return {
      url: gitUrl,
      repoRoot: resolution.repoRoot,
      cloneMode: resolution.cloneMode,
      checkoutKind: 'slot',
      primary,
      path: dir,
      worktree: dir,
      slot,
      previousBranch,
      branch: currentBranch(dir),
      dirty,
      created,
    };
  });
}

/** path：打印仓库、分支 worktree 或 slot worktree 的本地路径。 */
export function repoPath(
  gitUrl: string,
  branch: string | undefined,
  startDir?: string,
  options: CheckoutQueryOptions = {},
): string {
  return repoPathInfo(gitUrl, branch, startDir, options).path;
}

/** path 命令的结构化结果。 */
export function repoPathInfo(
  gitUrl: string,
  branch: string | undefined,
  startDir?: string,
  options: CheckoutQueryOptions = {},
): RepoPathInfo {
  const resolved = loadConfig(startDir);
  const resolution = resolveRepo(gitUrl, resolved);
  if (options.cloneMode) resolution.cloneMode = options.cloneMode;
  const request = checkoutRequest(branch, options);
  const path = checkoutPath(resolution, request);
  const rootEntry = resolved.chain.find(loaded => loaded.config.root === true);
  return {
    url: gitUrl,
    repoRoot: resolution.repoRoot,
    cloneMode: resolution.cloneMode,
    checkoutKind: request.kind,
    primary: primaryPath(resolution),
    branch:
      request.kind === 'slot' && isCheckoutPresent(path, gitUrl)
        ? currentBranch(path)
        : request.branch,
    slot: request.slot,
    worktree: path,
    path,
    cloned: inspectRepoStatus(resolution, request).issues.every(
      issue => issue.code === 'WORKTREE_DIRTY',
    ),
    configRoot: rootEntry?.filePath ?? null,
    globalLoaded: resolved.chain.some(loaded => loaded.isGlobal),
  };
}

/** 配置中声明仓库的本地落地信息。 */
export interface RepoLocalPlacement {
  /** 仓库逻辑根：standard 下是 primary；grouped 下是容器目录。 */
  repoRoot: string;
  /** primary 工作目录路径。 */
  primary: string;
  cloneMode: CloneMode;
  /** primary 是否是本地 Git 工作区根目录且 origin 匹配。 */
  cloned: boolean;
}

/**
 * 计算某个已声明 gitUrl 在当前生效配置下的本地落地信息，供 config list 复用。
 * 只做只读定位与存在性判断，不 clone、不抛错。
 */
export function repoLocalPlacement(gitUrl: string, resolved: ResolvedConfig): RepoLocalPlacement {
  const resolution = resolveRepo(gitUrl, resolved);
  const primary = primaryPath(resolution);
  return {
    repoRoot: resolution.repoRoot,
    primary,
    cloneMode: resolution.cloneMode,
    cloned: isPrimaryCheckout(resolution),
  };
}

/**
 * 低成本的"目标路径就是本仓库 primary"判定。
 *
 * `resolveRepoRef` 会对**每个已声明仓库**调用一次 `repoLocalPlacement`；用
 * `validatePrimary` 意味着每个仓库 6 次子进程（`path`/`status`/`search` 因此多付
 * 约 96 次）。文件系统能证明时这里零子进程，证明不了才回退 `validatePrimary`。
 */
function isPrimaryCheckout(resolution: RepoResolution): boolean {
  const primary = primaryPath(resolution);
  let stat: ReturnType<typeof statSync> | undefined;
  try {
    stat = statSync(primary, { throwIfNoEntry: false });
  } catch {
    return validatePrimary(resolution) === undefined;
  }
  if (!stat?.isDirectory()) return false;

  const inspected = inspectGitLayout(primary);
  if (inspected.kind === 'checkout') {
    if (!inspected.layout.primary) return false;
    const { origin } = inspected.layout;
    return origin.kind === 'url' && origin.url === resolution.gitUrl;
  }
  return validatePrimary(resolution) === undefined;
}

/** 已托管仓库信息。 */
export interface ListedRepo {
  host: string;
  owner: string;
  repo: string;
  /** 仓库逻辑根：standard 下等于 primary；grouped 下是容器目录。 */
  path: string;
  repoRoot: string;
  cloneMode: CloneMode;
  /** 真正的 Git 工作目录：standard 下等于 path；grouped 下位于 @main。 */
  primary: string;
  /** origin 远端 URL；缺失 origin 时为 undefined。可直接回喂 get/status/update。 */
  remote?: string;
}

function relParts(root: string, dir: string): string[] {
  return dir
    .slice(root.length + 1)
    .split(/[\\/]/)
    .filter(Boolean);
}

/**
 * Git 目录形态（bare 仓库或 admin dir）：没有 .git 条目，但内部是 Git 数据库。
 * 它不是受管 primary，也不能当作承载其他仓库的容器继续扫描。
 */
function isBareGitDirectory(dir: string): boolean {
  return (
    existsSync(join(dir, 'HEAD')) &&
    existsSync(join(dir, 'config')) &&
    existsSync(join(dir, 'objects')) &&
    existsSync(join(dir, 'refs'))
  );
}

/**
 * 候选 primary 是否位于当前配置为它计算出的布局路径上。
 * cloneMode 取磁盘实际布局：list 描述本地状态，不要求与配置偏好一致。
 * origin 缺失或无法解析时无法判定，保留路径回退身份，不在此处排除。
 */
function isLayoutPlacement(
  resolved: ResolvedConfig,
  remote: string | undefined,
  cloneMode: CloneMode,
  primary: string,
): boolean {
  if (!remote) return true;
  try {
    const resolution = resolveRepo(remote, resolved);
    resolution.cloneMode = cloneMode;
    return samePath(primaryPath(resolution), primary);
  } catch {
    return true;
  }
}

function toListedRepo(
  root: string,
  repoRootPath: string,
  cloneMode: CloneMode,
  primaryPathValue: string,
  remote: string | undefined,
): ListedRepo | undefined {
  if (remote) {
    try {
      // 仓库身份以 origin 为权威，避免空串 alias 扁平化后路径缺少 host 导致身份失真。
      const { host, owner, repo } = parseGitUrl(remote);
      return {
        host,
        owner,
        repo,
        path: repoRootPath,
        repoRoot: repoRootPath,
        cloneMode,
        primary: primaryPathValue,
        remote,
      };
    } catch {
      // remote 可能是无法解析的本地/特殊地址，继续回退到路径段解析。
    }
  }

  const rel = relParts(root, repoRootPath);
  // 组级 alias 空串时仓库可能直接位于 cloneDir 下（只有 1 段），仍应作为条目返回；
  // 此时 host/owner 为空，真实身份由 origin remote 提供。
  if (rel.length < 1) return undefined;
  const repo = rel[rel.length - 1] ?? '';
  const owner = rel.length >= 3 ? rel.slice(1, -1).join('/') : rel.slice(0, -1).join('/');
  const host = rel.length >= 3 ? (rel[0] ?? '') : '';
  return {
    host,
    owner,
    repo,
    path: repoRootPath,
    repoRoot: repoRootPath,
    cloneMode,
    primary: primaryPathValue,
    remote: undefined,
  };
}

/**
 * list：扫描 cloneDir，只列出符合 gwm 布局规范的 standard/grouped primary 仓库。
 *
 * - 任何 Git checkout（primary、linked worktree、子模块）都是扫描边界：受管仓库不会
 *   嵌套在另一个 checkout 内，继续下钻只会把 fixture/临时仓库误认成受管仓库。
 * - bare 仓库或 Git admin dir 不是受管 primary，也不作为容器继续扫描。
 * - 能解析 origin 的仓库还必须落在当前配置为它计算出的布局路径上。
 * - cloneDir 本身是仓库（工作区容器）时仍列出，并继续扫描其子目录。
 */
export function listRepos(startDir?: string): ListedRepo[] {
  return scanCheckouts(loadConfig(startDir))
    .filter(candidate => candidate.managed)
    .map(candidate => candidate.repo);
}

/**
 * 本地 checkout 扫描：与 list 共用边界规则，但保留未落在配置布局上的 clone，
 * 供 search 与仓库引用冲突检测使用（同一仓库的多处落地需要报冲突，而不是静默选一个）。
 */
export function listLocalCheckouts(startDir?: string): ListedRepo[] {
  return scanCheckouts(loadConfig(startDir)).map(candidate => candidate.repo);
}

interface ScannedCheckout {
  repo: ListedRepo;
  /** 是否落在当前配置为该 origin 计算出的布局路径上。 */
  managed: boolean;
}

/**
 * 扫描阶段的 checkout 判定：一次文件系统探测同时得到 primary 与 origin。
 *
 * 旧实现对每个目录跑 3 次 `rev-parse`、对每个 primary 再跑 1 次
 * `git config --get`；现在只有形态无法用文件系统证明时才回退，回退路径与旧实现
 * 逐字一致。
 */
function inspectScannedCheckout(dir: string): { isPrimary: boolean; remote: string | undefined } {
  const inspected = inspectGitLayout(dir);
  if (inspected.kind === 'absent') return { isPrimary: false, remote: undefined };
  if (inspected.kind === 'unknown') {
    const isPrimary = gitPrimaryWorkTree(dir);
    return { isPrimary, remote: isPrimary ? remoteOriginUrl(dir) : undefined };
  }
  const { layout } = inspected;
  if (!layout.primary) return { isPrimary: false, remote: undefined };
  const { origin } = layout;
  return { isPrimary: true, remote: origin.kind === 'url' ? origin.url : undefined };
}

function scanCheckouts(resolved: ResolvedConfig): ScannedCheckout[] {
  const root = resolved.cloneDir;
  if (!existsSync(root)) return [];

  const results: ScannedCheckout[] = [];
  const MAX_DEPTH = 10;

  const walk = (dir: string, depth: number): void => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }

    if (entries.includes('.git')) {
      // 该目录是 checkout 根（primary、linked worktree 或子模块），必须停止下钻。
      const { isPrimary, remote } = inspectScannedCheckout(dir);
      const namedAsWorktree = dir.split(/[\\/]/).pop()?.includes('@') ?? false;
      if (isPrimary && !namedAsWorktree) {
        const listed = toListedRepo(root, dir, 'standard', dir, remote);
        if (listed) {
          results.push({
            repo: listed,
            // cloneDir 本身可能是一个承载仓库的工作区（例如 git workdir），按容器条目保留。
            managed: dir === root || isLayoutPlacement(resolved, remote, 'standard', dir),
          });
        }
      }
      // 不要下钻 checkout 内部，但 cloneDir 本身例外：它可能承载其他受管仓库。
      if (dir !== root) return;
    } else if (isBareGitDirectory(dir)) {
      // bare 仓库或 Git admin dir：不是受管 primary，也不作为容器继续扫描。
      return;
    } else {
      const groupedPrimary = join(dir, '@main');
      if (
        entries.includes('@main') &&
        existsSync(groupedPrimary) &&
        isPrimaryGitWorkTree(groupedPrimary)
      ) {
        const remote = remoteOriginUrl(groupedPrimary);
        const listed = toListedRepo(root, dir, 'grouped', groupedPrimary, remote);
        if (listed) {
          results.push({
            repo: listed,
            managed: isLayoutPlacement(resolved, remote, 'grouped', groupedPrimary),
          });
        }
        return;
      }
    }

    if (depth >= MAX_DEPTH) return;
    for (const entry of entries) {
      if (entry === 'node_modules' || entry.startsWith('.')) continue;
      const full = join(dir, entry);
      try {
        if (statSync(full).isDirectory()) walk(full, depth + 1);
      } catch {
        // 忽略无法访问的目录。
      }
    }
  };

  walk(root, 0);
  return results;
}

function inspectLayout(resolution: RepoResolution): RepoLayoutStatus {
  const primary = primaryPath(resolution);
  const exists = existsSync(primary);
  const directory = exists && statSync(primary).isDirectory();
  const reason = validatePrimary(resolution);
  const primaryGitValid = reason === undefined;
  const valid = primaryGitValid;

  return {
    cloneMode: resolution.cloneMode,
    exists,
    directory,
    primaryGitValid,
    valid,
    reason,
  };
}

function inspectWorktree(
  resolution: RepoResolution,
  request: CheckoutRequest,
  layout: RepoLayoutStatus,
): WorktreeStatus {
  const primary = primaryPath(resolution);
  // 不再把「分支被 primary 占用」的情况静默指向 primary；
  // 该冲突由 inspectRepoStatus 报成 BRANCH_HELD_BY_PRIMARY issue。
  const path = checkoutPath(resolution, request);
  const exists = existsSync(path);
  const directory = exists && statSync(path).isDirectory();
  const registered =
    request.kind === 'primary' || samePath(path, primary)
      ? layout.valid
      : layout.valid && isRegisteredWorktree(primary, path);
  const dirty = registered && isWorktreeDirty(path);
  return { path, exists, directory, registered, dirty };
}

/** 从已解析上下文检查仓库状态。 */
export function inspectRepoStatus(
  resolution: RepoResolution,
  request: CheckoutRequest,
): RepoStatus {
  const layout = inspectLayout(resolution);
  const worktreeStatus = inspectWorktree(resolution, request, layout);
  const issues: RepoStatusIssue[] = [];
  const path = worktreeStatus.path;

  if (!layout.valid) {
    const code = layout.exists ? 'LAYOUT_INVALID' : 'REPO_MISSING';
    issues.push({
      code,
      message: layout.reason ?? '仓库布局异常',
      details: {
        repoRoot: resolution.repoRoot,
        primary: primaryPath(resolution),
        cloneMode: resolution.cloneMode,
      },
    });
  }

  // 请求 branch worktree 但目录尚不存在时，检查该分支是否已被其它 worktree（primary/slot/手建）占用。
  const branchHolder =
    layout.valid && request.kind === 'branch' && request.branch && !worktreeStatus.exists
      ? worktreeHoldingBranch(primaryPath(resolution), request.branch)
      : undefined;

  if (
    layout.valid &&
    request.kind !== 'primary' &&
    !worktreeStatus.exists &&
    repositoryHeadState(primaryPath(resolution)).empty
  ) {
    issues.push({
      code: 'EMPTY_REPOSITORY',
      message: '仓库没有提交，无法创建 worktree；请先由用户创建初始提交',
      details: { primary: primaryPath(resolution) },
    });
  } else if (branchHolder) {
    // 分支已被占用，无法创建同名 branch worktree：报专用 issue，避免误报成 WORKTREE_MISSING。
    issues.push({
      code: 'BRANCH_ALREADY_CHECKED_OUT',
      message: `分支 ${request.branch} 已被 ${branchHolder.heldBy === 'primary' ? 'primary 主仓库' : `worktree ${branchHolder.path}`} 占用，无法创建同名 branch worktree`,
      details: {
        branch: request.branch,
        heldBy: branchHolder.heldBy,
        holder: branchHolder.path,
        prunable: branchHolder.prunable,
        ...(branchHolder.prunableReason ? { prunableReason: branchHolder.prunableReason } : {}),
      },
    });
  } else if (layout.valid && request.kind !== 'primary' && !worktreeStatus.exists) {
    issues.push({
      code: 'WORKTREE_MISSING',
      message: `worktree 不存在: ${path}`,
      details: { worktree: path, checkoutKind: request.kind },
    });
  } else if (
    layout.valid &&
    request.kind !== 'primary' &&
    worktreeStatus.exists &&
    !worktreeStatus.registered
  ) {
    issues.push({
      code: 'WORKTREE_UNREGISTERED',
      message: `worktree 目录存在，但不是 primary 注册的 worktree: ${path}`,
      details: { worktree: path, checkoutKind: request.kind },
    });
  }

  const actualBranch =
    worktreeStatus.exists && worktreeStatus.directory
      ? currentBranch(path)
      : (request.branch ?? '');
  const gitTracking =
    worktreeStatus.exists && worktreeStatus.directory && isGitWorkTree(path)
      ? trackingStatus(path)
      : {};
  if (layout.valid && request.kind !== 'primary' && worktreeStatus.registered) {
    try {
      if (!isCheckoutPresent(path, resolution.gitUrl)) {
        throw new GwmError('PATH_COLLISION', '目标不是请求仓库的工作区根目录', { path });
      }
      assertCheckoutIdentity(
        primaryPath(resolution),
        path,
        request.kind,
        (request.kind === 'slot' ? request.slot : request.branch)!,
        resolution.worktreeEncoding,
      );
    } catch (error) {
      if (!(error instanceof GwmError)) throw error;
      issues.push({ code: error.code, message: error.message, details: error.details });
    }
  }

  if (worktreeStatus.dirty) {
    issues.push({
      code: 'WORKTREE_DIRTY',
      message: `worktree 存在本地改动: ${path}`,
      details: { branch: actualBranch, worktree: path },
    });
  }

  return {
    url: resolution.gitUrl,
    branch: actualBranch,
    ...gitTracking,
    ...(layout.valid && worktreeStatus.registered
      ? repositoryHeadState(path)
      : { empty: false, unborn: false, head: null }),
    repoRoot: resolution.repoRoot,
    cloneMode: resolution.cloneMode,
    checkoutKind: request.kind,
    primary: primaryPath(resolution),
    slot: request.slot,
    worktree: path,
    layout,
    worktreeStatus,
    dirty: worktreeStatus.dirty,
    issues,
  };
}

/** status 命令：解析 URL 后报告布局与 worktree 状态。 */
export function getRepoStatus(
  gitUrl: string,
  branch: string | undefined,
  startDir?: string,
  options: CheckoutQueryOptions = {},
): RepoStatus {
  const resolved = loadConfig(startDir);
  const resolution = resolveRepo(gitUrl, resolved);
  if (options.cloneMode) resolution.cloneMode = options.cloneMode;
  const request = checkoutRequest(branch, options);
  if (options.refresh)
    return withRepoOperation(resolution, () => {
      fetchResolvedRepo(resolution);
      return inspectRepoStatus(resolution, request);
    });
  return inspectRepoStatus(resolution, request);
}

function recommendationsFor(status: RepoStatus): DoctorRecommendation[] {
  const unsafeIdentity = status.issues.some(issue =>
    ['PATH_COLLISION', 'BRANCH_MISMATCH', 'LAYOUT_INVALID', 'WORKTREE_UNREGISTERED'].includes(
      issue.code,
    ),
  );
  if (unsafeIdentity) {
    return status.issues.map(issue => ({
      code: issue.code,
      message: `${issue.message}；身份未验证，请人工检查，勿自动更新或接管。`,
      destructive: false,
      argv: [],
      requiresConfirmation: false,
    }));
  }
  if (status.issues.length === 0) {
    return [
      {
        code: 'OK',
        message: '仓库布局和目标 checkout 正常，可安全读取或按需更新。',
        destructive: false,
        argv: [],
        requiresConfirmation: false,
      },
    ];
  }

  return status.issues
    .map((issue): DoctorRecommendation => {
      switch (issue.code) {
        case 'REPO_MISSING':
          return {
            code: issue.code,
            message: '仓库尚未由 gwm 获取；如需使用该仓库，请运行 get 创建 primary。',
            command: `gwm get ${status.url}`,
            destructive: false,
            argv: [],
            requiresConfirmation: false,
          };
        case 'LAYOUT_INVALID':
          return {
            code: issue.code,
            message: '目标目录不是合法 gwm 布局。不要自动删除或覆盖；请先人工确认目录归属。',
            destructive: false,
            argv: [],
            requiresConfirmation: false,
          };
        case 'WORKTREE_MISSING':
          return {
            code: issue.code,
            message: '目标 worktree 缺失；可运行 get 补建。',
            command:
              status.checkoutKind === 'slot'
                ? `gwm get ${status.url} --slot ${status.slot}`
                : `gwm get ${status.url} --worktree ${status.branch}`,
            destructive: false,
            argv: [],
            requiresConfirmation: false,
          };
        case 'WORKTREE_UNREGISTERED':
          return {
            code: issue.code,
            message:
              '目标目录存在但不是 primary 注册 worktree。不要覆盖该目录；请人工确认后移动冲突目录。',
            destructive: false,
            argv: [],
            requiresConfirmation: false,
          };
        case 'WORKTREE_DIRTY':
          return {
            code: issue.code,
            message:
              'worktree 有本地改动，默认不要 update。确认可丢弃时才显式使用 update --force。',
            command:
              status.checkoutKind === 'slot'
                ? `gwm update ${status.url} --slot ${status.slot} --force`
                : status.checkoutKind === 'branch'
                  ? `gwm update ${status.url} --worktree ${status.branch} --force`
                  : `gwm update ${status.url} --force`,
            destructive: false,
            argv: [],
            requiresConfirmation: false,
          };
        case 'BRANCH_MISMATCH':
          return {
            code: issue.code,
            message:
              'branch worktree 当前分支与目录绑定分支不一致。不要自动 checkout，请用户确认后处理。',
            destructive: false,
            argv: [],
            requiresConfirmation: false,
          };
        case 'BRANCH_ALREADY_CHECKED_OUT': {
          return {
            code: issue.code,
            message:
              issue.details?.prunable === true
                ? '目标分支已被 stale worktree 记录占用，无法创建目标 checkout。请确认占用路径后考虑运行 git worktree prune，再重试。'
                : '目标分支已被 primary 或其它 worktree 占用，无法创建目标 checkout。请先释放占用方或换分支后重试。',
            destructive: false,
            argv: [],
            requiresConfirmation: false,
          };
        }
        default:
          return {
            code: issue.code,
            message: issue.message,
            destructive: false,
            argv: [],
            requiresConfirmation: false,
          };
      }
    })
    .map(item => {
      if (item.code === 'REPO_MISSING') item.argv = ['gwm', 'get', status.url];
      if (item.code === 'WORKTREE_MISSING' || item.code === 'WORKTREE_DIRTY') {
        const dirty = item.code === 'WORKTREE_DIRTY';
        item.argv = ['gwm', dirty ? 'update' : 'get', status.url];
        if (status.checkoutKind === 'slot') {
          item.argv.push('--slot', status.slot!);
          if (!dirty && status.branch) item.argv.push('--branch', status.branch);
        } else if (status.checkoutKind === 'branch') item.argv.push('--worktree', status.branch);
        if (dirty) item.argv.push('--force');
        item.destructive = dirty;
        item.requiresConfirmation = dirty;
      }
      if (item.argv.length)
        item.command = item.argv
          .map(arg =>
            /^[A-Za-z0-9_./:=@%+-]+$/u.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`,
          )
          .join(' ');
      return item;
    });
}

/** doctor：可传 URL 或已解析 resolution；只诊断并给建议，不做破坏性修复。 */
export function doctorRepo(
  input: string | RepoResolution,
  branch: string | undefined,
  startDir?: string,
  options: CheckoutQueryOptions = {},
): DoctorResult {
  let resolution: RepoResolution;
  if (typeof input === 'string') {
    const resolved = loadConfig(startDir);
    resolution = resolveRepo(input, resolved);
    if (options.cloneMode) resolution.cloneMode = options.cloneMode;
  } else {
    resolution = input;
  }
  const status = inspectRepoStatus(resolution, checkoutRequest(branch, options));
  const recommendations = recommendationsFor(status);
  const orphans = status.layout.valid ? collectOrphanIdentities(primaryPath(resolution)) : [];
  if (orphans.length) {
    const argv = ['gwm', 'worktree', 'prune', '--purge-orphans'];
    recommendations.push({
      code: 'WORKTREE_UNREGISTERED',
      message: `发现 ${orphans.length} 条孤儿 checkout 身份元数据（对应目录已不是注册 worktree）；确认后用 ${argv.join(' ')} 清理。`,
      command: argv.join(' '),
      destructive: false,
      argv,
      requiresConfirmation: true,
    });
  }
  return {
    healthy: status.issues.length === 0,
    status,
    recommendations,
  };
}

/** 供 list 输出前排序用。 */
export function formatRepoLine(r: ListedRepo): string {
  return `${r.host}/${r.owner}/${r.repo}\t${r.remote ?? '(无 origin)'}\t${r.path}`;
}

// 保留 parseGitUrl 以便外部按需引用。
export { parseGitUrl };
