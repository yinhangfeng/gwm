/**
 * `gwm sweep` 的共享类型：机器级产物回收（sweep）。
 *
 * 独立于 `.gwm-config.json`：不共享配置、状态目录或锁命名空间。
 * 见 docs/superpowers/specs/2026-11-25-gwm-sweep-machine-design.md。
 */
import type { ArtifactGuard } from './artifact-registry.js';

/** 产物分档：`regenerable` 重建代价低（默认回收），`regenerable_expensive` 重建代价高（需显式开启）。 */
export type SweepTier = 'regenerable' | 'regenerable_expensive';

/**
 * `sweep.artifacts` 的单条规则。
 *
 * 字符串是只写 `name` 的简写；对象可覆盖内置注册表的 `tier` / `guard`，
 * 或用 `enabled: false` 显式禁用某个名字。
 */
export interface SweepArtifactRule {
  /** 目录名或 `*.suffix` 模式。 */
  name: string;
  /** 覆盖分档；省略时沿用内置注册表，自定义名默认 `regenerable`。 */
  tier?: SweepTier;
  /** 覆盖守卫；`null` 显式去掉守卫，省略时沿用内置注册表。 */
  guard?: ArtifactGuard | null | false;
  /** `false` 显式禁用该名字；默认 `true`。 */
  enabled?: boolean;
}

export type SweepArtifactEntry = string | SweepArtifactRule;

/** 校验并解析后的产物规则：`tier` / `guard` 已按注册表补全。 */
export interface ResolvedSweepArtifact {
  name: string;
  tier: SweepTier;
  guard?: ArtifactGuard;
  enabled: boolean;
}

/** 项目与产物的安全标签。`ORPHAN` 表示父仓库已不可定位。 */
export type SweepStatus = 'REMOVABLE' | 'REVIEW' | 'ACTIVE' | 'ORPHAN';

/** 删除方式：进回收站或永久删除。 */
export type SweepMode = 'trash' | 'permanent';

/** 固定的跳过理由集合，供脚本稳定判断。 */
export type SweepSkipReason =
  | 'no_activity'
  | 'clock_invalid'
  | 'not_idle'
  | 'tracked_content'
  | 'not_ignored'
  | 'contains_git_checkout'
  | 'symlink_boundary'
  | 'mount_boundary'
  | 'nested_worktree'
  | 'changed_since_scan'
  | 'trash_unavailable'
  | 'permission_denied'
  | 'scope_incomplete'
  /**
   * 被 `exclude` 或内置 fixture 规则排除。只用于"用户/规则主动排除"，
   * 不要拿来表达"没有可删产物"——那会让报告把正常闲置项目说成被排除。
   */
  | 'excluded'
  /** 闲置达标，但项目内确实没有可回收产物。 */
  | 'no_artifact'
  | 'tier_disabled'
  | 'bare_repository'
  | 'submodule'
  | 'unreadable';

/** 整棵 linked worktree 的删除方式。 */
export type SweepWorktreeMode = 'remove' | 'trash';

/** `sweep.worktrees` 的原始形状。 */
export interface SweepWorktreesConfigFile {
  /** 显式授权整棵 worktree 回收；默认 false。 */
  enabled?: boolean;
  /** 整棵回收的独立闲置阈值；默认 28d。 */
  idleFor?: string;
  /** `remove` 走 `git worktree remove`；`trash` 移入回收站后 `git worktree prune`。 */
  mode?: string;
  /** 删除前是否要求 origin 分支包含本地 HEAD（需要联网 fetch）；默认 true。 */
  remoteProof?: boolean;
}

/** 机器级配置文件的原始形状。 */
export interface SweepConfigFile {
  version?: number;
  roots?: string[];
  /**
   * 项目闲置多久才回收。`scan` 与 `clean` 用同一个阈值——预览即真实执行。
   *
   * 早期版本有 `scanWindow` + `olderThan` 两个窗口，双闸带来的只是"空壳预览"，
   * 已合并为单阈值；闲置判定本身仍是分层的（先读时间戳，够格才跑 `git status`）。
   */
  idleFor?: string;
  tiers?: string[];
  /**
   * 附加产物规则，与 `tiers` 叠加。
   *
   * 字符串是 `{ name }` 的简写；对象可覆盖内置注册表的 tier/guard，或用
   * `enabled: false` 禁用某个名字。不在注册表里的名字按 `regenerable` 目录处理。
   */
  artifacts?: SweepArtifactEntry[];
  /** 整棵 linked worktree 回收策略。 */
  worktrees?: SweepWorktreesConfigFile;
  /** 回收站保留策略。 */
  trash?: SweepTrashConfigFile;
  mode?: string;
  /** @deprecated 仅兼容旧配置；定时清理由 schedule/unschedule 管理，此字段不再生效。 */
  allowUnattended?: boolean;
  exclude?: string[];
  maxDepth?: number;
  /**
   * 产物遍历的嵌套深度。
   *
   * 0 只看项目根，1 额外看 `packages/dist`，2 看 `packages/web/dist`（默认），
   * 3 看 `packages/group/web/dist`。更深的层级需要显式提高。
   */
  artifactDepth?: number;
  /**
   * 进入一个 Git checkout 之后还允许再下探几层。
   *
   * 容器布局（根仓库下平铺项目 clone）只需要 1-2 层；再深就是仓库自己的源码树。
   * 默认 2 覆盖 `repo/vendor/<lib>` 与 `repo@branch/sub` 这类结构，更深的
   * 容器布局需要显式提高。
   */
  checkoutDepth?: number;
  /**
   * 单个仓库的扫描预算。
   *
   * 每个 checkout 独立，避免一个巨大 monorepo 吃光整个 root 的额度。超限时该
   * 项目判 `REVIEW`，不影响同 root 的其它项目。
   */
  repositoryLimits?: { maxEntries?: number; maxMs?: number };
  /**
   * 单个产物的体积测量预算。
   *
   * 刻意远小于仓库预算：体积只是报告信息，删除安全不依赖它。超限时报告下界
   * （`sizeComplete: false`），**不再因此拒绝候选**。
   *
   * `.git` 检测与体积测量在同一次遍历里完成，但用两个预算：体积预算耗尽只冻结
   * 计数，遍历继续到 `repositoryLimits` 为止，由后者决定 `.git` 结论是否可信
   * （`gitScanComplete`）。所以：
   * - 体积预算小 ⇒ 只是数字变成下界，不影响能否回收；
   * - 仓库预算不够 ⇒ 候选判 `unreadable`（fail-closed）；
   * - 想回收超大产物（`node_modules` 常态）可以调大 `sizeLimits`，代价是扫描
   *   需要走完整棵树来证明 `.git` 结论。
   */
  sizeLimits?: { maxEntries?: number; maxMs?: number };
  limits?: { maxEntries?: number; maxMsPerRoot?: number };
}

/** `sweep.trash` 的原始形状。 */
export interface SweepTrashConfigFile {
  /** 批次保留期；过期后整个批次一起清理。默认 15d。 */
  retention?: string;
}

/** 校验并解析后的 worktree 回收策略。 */
export interface ResolvedSweepWorktrees {
  enabled: boolean;
  idleForMs: number;
  mode: SweepWorktreeMode;
  remoteProof: boolean;
}

/** 校验并解析后的生效配置。 */
export interface ResolvedSweepConfig {
  /** 配置文件路径；使用内置默认时为空。 */
  filePath?: string;
  roots: string[];
  idleForMs: number;
  tiers: SweepTier[];
  /** 附加产物规则（与 `tiers` 叠加）；空数组表示只按 `tiers` 选择。 */
  artifacts: ResolvedSweepArtifact[];
  /** 整棵 linked worktree 回收策略。 */
  worktrees: ResolvedSweepWorktrees;
  mode: SweepMode;
  exclude: string[];
  maxDepth: number;
  /** 产物遍历的嵌套深度（见 `SweepConfigFile.artifactDepth`）。 */
  artifactDepth: number;
  /** checkout 内的嵌套下探深度（见 `SweepConfigFile.checkoutDepth`）。 */
  checkoutDepth: number;
  /** 单个仓库的扫描预算（已解析，含默认值）。 */
  repositoryLimits: { maxEntries: number; maxMs: number };
  /** 单个产物的体积测量预算（已解析，含默认值）。 */
  sizeLimits: { maxEntries: number; maxMs: number };
  maxEntries: number;
  maxMsPerRoot: number;
  trash: { retentionMs: number };
}

/** 整棵 worktree 回收的跳过理由（稳定取值）。 */
export type SweepWorktreeSkipReason =
  | 'not_a_worktree'
  | 'worktrees_disabled'
  | 'orphan_repository'
  | 'excluded'
  | 'dirty'
  | 'detached_head'
  | 'unborn'
  | 'locked'
  | 'prunable'
  | 'nested_worktree'
  | 'index_hidden_state'
  | 'submodule'
  | 'symlink_boundary'
  | 'mount_boundary'
  | 'no_activity'
  | 'clock_invalid'
  | 'not_idle'
  | 'unsupported_upstream'
  | 'git_transport_unverifiable'
  | 'remote_missing'
  | 'remote_unverified'
  | 'remote_changed'
  | 'unpushed_commits'
  | 'changed_since_scan'
  | 'trash_unavailable'
  | 'permission_denied'
  | 'unreadable';

/** 远端证明：本地 HEAD 相对 origin 同名分支的关系。 */
export interface SweepWorktreeRemoteProof {
  /** 本地领先远端的提交数；`0` 才允许整棵回收。 */
  ahead: number;
  behind: number;
  tip: string;
  fetchedAt: string;
  /** `fresh` 表示本轮真的 fetch 过；`cached` 是上次 fetch 留下的引用。 */
  source: 'fresh' | 'cached';
}

/** 单个闲置 worktree 的评估结果。 */
export interface SweepWorktreeCandidate {
  path: string;
  branch?: string;
  head?: string;
  idleDays: number | null;
  lastActivity: string | null;
  status: SweepStatus;
  reason: string;
  skipReason?: SweepWorktreeSkipReason;
  remote?: SweepWorktreeRemoteProof;
  /** 目录内被 Git 忽略的条目数；这些内容会随整棵删除一起消失。 */
  ignoredEntries?: number;
  /** 执行结果；仅 `clean` 填充。 */
  disposition?: 'removed' | 'skipped' | 'failed';
  dispositionReason?: string;
  /** 恢复指引：删除后如何重新得到这个 worktree。 */
  recovery?: string;
}

/** `sweep.worktrees` 的报告段。 */
export interface SweepWorktreeReport {
  policy: ResolvedSweepWorktrees;
  candidates: SweepWorktreeCandidate[];
  removed: number;
}

/** 一个 Git checkout（primary 或 linked worktree）。 */
export interface SweepCheckout {
  path: string;
  kind: 'primary' | 'worktree';
  /** 该 checkout 自己的 Git 目录（worktree 为 common 下的 worktrees/<name>）。 */
  gitDir: string;
  /** 是否命中排除名单（仍会被发现，但不作为候选）。 */
  excludedReason?: string;
}

/** 同一 common Git 目录下的所有 checkout。 */
export interface SweepRepository {
  /** primary 工作区路径；无法定位时为 undefined（ORPHAN）。 */
  primary?: string;
  /** common Git 目录。 */
  common: string;
  checkouts: SweepCheckout[];
}

/** 一个 checkout 的活动时间与闲置天数。 */
export interface SweepActivity {
  /** 最后活动时间（毫秒时间戳）；0 表示无法确定。 */
  activityMs: number;
  /** 向下取整的闲置天数；无法确定时为 null。 */
  idleDays: number | null;
  /** ISO 时间串；无法确定时为 null。 */
  lastActivity: string | null;
}

/**
 * 发现阶段记录的目录元组，供删除前复核对比。
 *
 * 时间戳用**纳秒字符串**而不是毫秒浮点数，以避开 `Number` 对 1.7e18 量级整数
 * 无法精确表示的问题，并在文件系统确实提供纳秒分辨率时获得更细的检测。
 *
 * **这不是安全保证**。实测 ext4（`relatime`）上，同一系统时钟 tick 内的多次
 * 目录写入可能共享同一个 `mtimeNs`，因此"扫描后立刻往产物目录里加一个文件"
 * 仍可能逃过对比。真正的保护来自 `git check-ignore` 正向命中、无 tracked 内容、
 * 无嵌套 `.git` 这些前置门禁，以及"产物目录本身可再生成"这个设计前提。
 * 元组对比只是缩小窗口，不是消除窗口。
 */
export interface SweepEntryStat {
  dev: number;
  ino: number;
  size: number;
  /** 纳秒精度 mtime，字符串形式（bigint 序列化）。 */
  mtimeNs: string;
  /** 纳秒精度 ctime，字符串形式。 */
  ctimeNs: string;
}

/** 一个产物候选。 */
export interface SweepCandidate {
  /** 产物根绝对路径。 */
  path: string;
  /** 相对项目根的路径。 */
  relativePath: string;
  /** 目录名或文件名，即命中的产物名。 */
  kind: string;
  tier: SweepTier;
  /** 已分配字节数（`st_blocks * 512`，与 `du` 同语义）。 */
  sizeBytes: number;
  /**
   * 其中与树外硬链接共享的字节数。
   *
   * 硬链接指向同一个 inode：删除候选里的目录项只把 `nlink` 减 1。只要还有别的
   * 链接（pnpm 全局 store 最典型）指向这些块，它们就不会被释放。因此
   * `sizeBytes - sharedBytes` 才是"删了就能立刻回来"的部分。
   */
  sharedBytes: number;
  /** 是否完整测量（目录过大或不可读时为 false）。 */
  sizeComplete: boolean;
  /** 发现时的元组。 */
  stat: SweepEntryStat;
  status: SweepStatus;
  reason: string;
  skipReason?: SweepSkipReason;
}

/** 单个项目（primary 或 worktree）的报告。 */
export interface SweepProjectReport {
  path: string;
  kind: 'primary' | 'worktree';
  status: SweepStatus;
  reason: string;
  idleDays: number | null;
  lastActivity: string | null;
  skipReason?: SweepSkipReason;
  artifacts: SweepCandidate[];
}

/** 发现阶段的范围问题，会让整体 `partial`。 */
export interface SweepScopeIssue {
  /**
   * 出问题的具体路径。
   *
   * 预算类问题（`time_limit` / `entry_limit`）这里是**遍历中断的那个目录**，
   * 不是 root：只有它下面的子树才可能还有没枚举到的仓库。`unreadable` 等
   * 子树级问题同样指向具体目录。
   */
  path: string;
  reason: string;
  message: string;
  /**
   * 该问题所属的 root。
   *
   * 降级范围必须按 root 归属收敛：一个 root 超时不该让其它 185 个 root 的候选
   * 全部变成 REVIEW。实测家目录 186 个 root 时，`oneteam_workspaces` 单个
   * 撞 60 秒上限导致 108 个项目被全局降级、全机一个候选都扫不出来。
   */
  root?: string;
}

/**
 * 因 `maxDepth` 而未被遍历的目录。
 *
 * 与 `SweepScopeIssue` 分开是因为它**不代表错误**：深度限制是刻意的预算保护，
 * 大多数工作区都到不了。但静默漏掉比明确告知更糟——用户需要知道"这里还有
 * 更深的东西我没看"。它不把报告降级为 `partial`（否则每个超过 8 层的项目都会
 * 让 cron 退出码非零），只在 `depthTruncated` 里列出。
 */
export interface SweepDepthTruncation {
  path: string;
  /** 该目录的深度（root 为 0）。 */
  depth: number;
  /** 生效的 maxDepth。 */
  maxDepth: number;
  /**
   * 截断原因。
   *
   * - `max_depth`（默认）：达到配置的 `maxDepth`。
   * - `checkout_depth`：已在一个 Git checkout 内，达到 `NESTED_CHECKOUT_DEPTH`
   *   的嵌套上限。`repo@branch` worktree 套 `vendor/<lib>/<sub>` 这类结构会命中。
   */
  reason?: 'max_depth' | 'checkout_depth';
}

/** `scan` 与 `clean` 共用的报告。 */
export interface SweepReport {
  schemaVersion: 1;
  mode: 'dry-run' | 'execute';
  disposition: 'complete' | 'partial';
  scannedRoots: string[];
  scannedAt: string;
  thresholds: { idleForMs: number };
  tiers: SweepTier[];
  deleteMode: SweepMode;
  summary: {
    /** 候选的 `du` 语义总体积。 */
    reclaimableBytes: number;
    /** 其中与树外硬链接共享、删除候选本身不会释放的字节数。 */
    sharedBytes: number;
    byTier: Record<SweepTier, number>;
    /** 本次报告里列出的项目数（`--all` 下等于扫描总数）。 */
    projects: number;
    /** 实际扫描到的项目总数，不受 `--all` 影响。 */
    scannedProjects: number;
    candidates: number;
    removed: number;
    /** 整棵回收的 worktree 数量。 */
    removedWorktrees: number;
    errors: number;
  };
  projects: SweepProjectReport[];
  /** 整棵 worktree 回收的评估与执行结果。 */
  worktrees: SweepWorktreeReport;
  /** 本轮写入的回收站批次（跨设备会有多个）；可用 `gwm sweep trash restore` 回退。 */
  trashBatches?: { batchId: string; items: number }[];
  /** 本轮顺带做掉的回收站过期清理（与"本轮删了多少"无关）。 */
  trashPruned?: { removed: number; errors: number };
  scopeIssues: SweepScopeIssue[];
  /**
   * 因 maxDepth 未被遍历的目录。
   *
   * 真实 monorepo 可能产生数千条（深层源码路径，例如
   * `apps/<app>/src/modules/<mod>/components`），逐条列出没有信息量。
   * 因此只保留**最浅的若干个**代表项，完整数量放在 `depthTruncatedTotal`。
   */
  depthTruncated: SweepDepthTruncation[];
  /** 被截断的目录总数（不受上面的采样限制）。 */
  depthTruncatedTotal: number;
  /** 跳过的挂载点；预期内边界，不影响 `disposition`。 */
  mountBoundaries?: string[];
  /** 跳过的 bare 仓库；预期内边界，不影响 `disposition`。 */
  bareRepositories?: string[];
  /** 执行时附带的风险告知；`scan` 与 dry-run 为空。 */
  warnings?: string[];
  /**
   * 逐项删除结果（仅 `clean --yes` 填充）。
   *
   * 没有这个字段时，`clean --json` 只能看到 `removed`/`errors` 的计数，
   * "哪一项因为什么被跳过""进了回收站后在哪"只能去 `actions.log` grep。
   */
  deletions?: SweepDeletionResult[];
  skipped: { permissionDenied: number; otherErrors: number; missingRoots: string[] };
}

/** 一次删除的执行结果。 */
export interface SweepDeletionResult {
  path: string;
  disposition: 'removed' | 'skipped' | 'failed';
  reason?: string;
  sizeBytes: number;
  /** 进回收站时的实际位置。 */
  trashPath?: string;
}

/** 扫描选项。 */
