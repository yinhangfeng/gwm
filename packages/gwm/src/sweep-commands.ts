/**
 * `gwm sweep` 的 CLI 命令注册。
 *
 * `clean` 默认预览，`--yes` 才执行；`schedule`/`unschedule` 管理周期执行。
 * 整棵 worktree 回收仍由独立配置 `worktrees.enabled` 决定。
 */
import { Option, type Command } from 'commander';
import { readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { GwmError } from './errors.js';
import { parseDuration } from './duration.js';
import { artifactSpec } from './artifact-registry.js';
import type { ArtifactGuard } from './artifact-registry.js';
import {
  SWEEP_DEFAULT_TRASH_RETENTION,
  effectiveSweepConfig,
  parseSweepArtifacts,
  sweepConfigPath,
  validateSweepRoot,
} from './sweep-config.js';
import {
  assertSchedulerSafe,
  buildSweepCronEntry,
  parseEveryDays,
  planInstall,
  planUninstall,
  readCrontab,
  resolveSweepSchedule,
  sweepCronInstalled,
  writeCrontab,
} from './sweep-cron.js';
import {
  SWEEP_LAUNCHD_LABEL,
  installSweepLaunchdAgent,
  readSweepLaunchdStatus,
  sweepLaunchdAvailable,
  uninstallSweepLaunchdAgent,
} from './sweep-launchd.js';
import {
  SWEEP_SYSTEMD_TIMER,
  buildSweepSystemdUnits,
  installSweepSystemdTimer,
  readSweepSystemdStatus,
  sweepLogFreshness,
  sweepSystemdAvailable,
  uninstallSweepSystemdTimer,
  verifySweepSystemdInstall,
} from './sweep-systemd.js';
import { sweepDelete } from './sweep-delete.js';
import { renderSweepRootSuggestions, suggestSweepRoots } from './sweep-roots.js';
import { recoveryPendingReason, restoreJournalStore } from './sweep-restore-journal.js';
import {
  planRestore,
  type RestoreDecision,
  type RestorePlan,
  type RestorePlanItem,
} from './sweep-restore.js';
import { runRestoreSession } from './sweep-restore-session.js';
import { sweepScan } from './sweep-scan.js';
import {
  createTrashBatchSet,
  listPurgingLeftovers,
  listTrashBatches,
  purgeTrashBatches,
  trashRootsFor,
  type TrashBatch,
} from './sweep-trash.js';
import { removeSweepWorktree, resolvePrimaryOfWorktree } from './sweep-worktree.js';
import {
  SWEEP_STATE_VERSION,
  createSweepStateRepository,
  defaultSweepStateRoot,
  readSweepLogTail,
  sweepCooldownActive,
  sweepHome,
  withSweepInstanceLock,
} from './sweep-state.js';
import type {
  ResolvedSweepArtifact,
  ResolvedSweepConfig,
  SweepReport,
  SweepTier,
} from './sweep-types.js';

export interface SweepCommandDependencies {
  json: (data: unknown) => void;
  text: (text: string) => void;
  /** 测试注入。 */
  state?: ReturnType<typeof createSweepStateRepository>;
  now?: () => number;
  isInteractive?: () => boolean;
  /** 恢复交互测试：undefined 表示 EOF，不能当作空选择后继续。 */
  question?: (prompt: string) => Promise<string | undefined>;
  /** 测试注入：替代真实扫描。 */
  scan?: (config: ResolvedSweepConfig) => SweepReport;
  /** 测试注入：替代真实 crontab 读写。 */
  crontab?: { read(): string; write(content: string): void };
}

/** 可用的定时任务后端。`launchd` 仅 macOS，`systemd` 仅 Linux（用户会话）。 */
export type SweepSchedulerBackend = 'systemd' | 'crontab' | 'launchd';

const DEFAULT_CRON_AT = '03:30';
const COOLDOWN_MS = 24 * 3_600_000;

async function confirm(prompt: string): Promise<boolean> {
  const reader = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await new Promise<string>(resolveLine => {
      let settled = false;
      const finish = (value: string) => {
        if (settled) return;
        settled = true;
        resolveLine(value.trim());
      };
      reader.once('close', () => finish(''));
      void reader.question(prompt).then(finish, () => finish(''));
    });
    return /^(y|yes)$/i.test(answer);
  } finally {
    reader.close();
  }
}

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

/** CLI `--artifact` 的值：名字/模式，或 JSON 规则对象（定时任务固化用）。 */
function parseCliArtifact(value: string): unknown {
  if (!value.trimStart().startsWith('{')) return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new GwmError('INVALID_ARGUMENT', `--artifact 的 JSON 规则解析失败：${value}`, {
      artifact: value,
    });
  }
}

/**
 * 执行前必须告知的风险。`--yes` 跳过询问但不跳过告知。
 *
 * 这段文本刻意具体：笼统地说"可能丢失数据"不会让人停下来，列出 `.env`、
 * 本地数据库这些具体类别才会。
 */
export function buildSweepRiskNotice(config: ResolvedSweepConfig): string {
  const mode = config.mode === 'permanent' ? '永久删除，不可恢复' : '移入回收站，保留期后自动清理';
  return [
    `即将删除以下范围内的 git-ignored 产物。删除方式：${mode}。`,
    ...config.roots.map(root => `  ${root}`),
    `Tier：${config.tiers.length ? config.tiers.join(', ') : '（空）'}`,
    ...(config.artifacts.length
      ? [
          `附加产物：${config.artifacts
            .map(artifact => `${artifact.name}${artifact.enabled ? '' : '（禁用）'}`)
            .join(', ')}`,
        ]
      : []),
    `闲置阈值：${Math.round(config.idleForMs / 86_400_000)}d`,
    '',
    '产物目录是整体删除的，其中的 ignored 内容会一起消失，包括：',
    '  .env / .env.local 等本地配置、本地数据库、日志、e2e 凭证、手改过的依赖。',
    'tracked 内容、含 .git 的目录、symlink、跨挂载点内容不受影响。',
    ...(config.worktrees.enabled
      ? [
          '',
          `整棵 worktree 回收：${config.worktrees.mode === 'trash' ? '移入回收站后 prune 注册' : 'git worktree remove'}，` +
            `闲置阈值 ${Math.round(config.worktrees.idleForMs / 86_400_000)}d。`,
          '  只回收工作区干净的 linked worktree；branch ref 与 Git 对象保留。',
          '  但 ignored 内容（.env、本地数据库、日志、e2e 凭证）会随目录一起消失，报告里给出条目数。',
          config.worktrees.remoteProof
            ? '  删除前会定向 fetch 一个分支，要求本地 HEAD 已被 origin 同名分支包含。'
            : '  未开启远端证明：不检查本地提交是否已推送到远端。',
        ]
      : []),
  ].join('\n');
}

function renderJournalSummary(summary: {
  batchId: string;
  guarded: boolean;
  items: { itemId: string; phase: string; originalPath: string; error?: string }[];
}): string {
  const lines = [`批次 ${summary.batchId}：${summary.items.length} 条恢复记录`];
  for (const item of summary.items)
    lines.push(
      `  ${item.itemId} [${item.phase}] ${item.originalPath}${item.error ? ` — ${item.error}` : ''}`,
    );
  return lines.join('\n');
}

/** 恢复计划的文本总览：先让用户看到全部结论，再决定是否执行。 */
export function renderRestorePlan(plan: RestorePlan): string {
  const lines = [`批次 ${plan.batchId}：${plan.items.length} 项`];
  for (const item of plan.items) {
    const tag =
      item.verdict === 'ready' ? '可恢复' : item.verdict === 'blocked' ? '不可恢复' : '需确认';
    lines.push(`  [${tag}] ${item.originalPath}`);
    lines.push(`    ${item.kind} → ${item.targetPath}`);
    lines.push(
      `    备份完整性：${item.payloadDigest ? '快照校验通过' : '未通过'}，写入量 ${formatSweepBytes(item.payloadBytes ?? 0)}`,
    );
    if (item.resume)
      lines.push(`    可信续跑：${item.restoreMode ?? 'branch'}（已核对目标与恢复日志）`);
    if (item.branch)
      lines.push(
        `    分支 ${item.branch}，原提交 ${item.originalOid ?? '未知'}，当前 tip ${item.branchTip ?? '不存在'}`,
      );
    if (item.occupiedBy) lines.push(`    分支持有者 ${item.occupiedBy}`);
    if (item.objectArchive) lines.push('    必要时导入已校验的对象存档，不修改分支引用');
    if (item.reason) lines.push(`    ${item.reason}`);
  }
  return lines.join('\n');
}

/** 路径与注册模式必须同时明确：换路径不会暗中授权 detached。 */
async function chooseRestoreAction(
  item: RestorePlanItem,
  question: (prompt: string) => Promise<string | undefined>,
): Promise<RestoreDecision | 'stop'> {
  const choices: { key: string; label: string; decision: RestoreDecision | 'stop' | 'custom' }[] = [
    { key: 's', label: '跳过（默认，保留备份）', decision: { action: 'skip' } },
    { key: 'q', label: '停止本次恢复', decision: 'stop' },
  ];
  const alternative = item.alternativePath ?? item.targetPath;
  const branchProblem = item.problems.some(problem =>
    ['branch_occupied', 'branch_tip_changed', 'branch_missing', 'original_oid_missing'].includes(
      problem,
    ),
  );
  if (
    item.actions.includes('restore_to_new_path') &&
    alternative !== item.originalPath &&
    !branchProblem
  )
    choices.push({
      key: 'n',
      label: `恢复到 ${alternative}（保持原分支模式）`,
      decision: { action: 'restore_to_new_path', path: alternative, mode: 'branch' },
    });
  if (item.actions.includes('restore_detached'))
    choices.push({
      key: 'd',
      label: `明确按 ${item.originalOid} detached 恢复到 ${alternative}${item.objectArchive ? '（导入对象存档）' : ''}`,
      decision: { action: 'restore_detached', path: alternative },
    });
  if (item.actions.includes('restore_to_new_path'))
    choices.push({
      key: 'c',
      label: '指定另一个绝对空路径（注册模式另行确认）',
      decision: 'custom',
    });
  const menu = choices.map(choice => `  ${choice.key}) ${choice.label}`).join('\n');
  for (;;) {
    const answer = await question(
      `${item.originalPath}\n${item.reason ?? ''}\n${menu}\n选择 [s]: `,
    );
    if (answer === undefined) return 'stop';
    const value = answer.trim().toLowerCase() || 's';
    const picked = choices.find(choice => choice.key === value);
    if (!picked) continue;
    if (picked.decision !== 'custom') return picked.decision;
    const answerPath = await question('请输入新的绝对空路径（留空跳过）：');
    if (answerPath === undefined) return 'stop';
    const path = answerPath.trim();
    if (!path) return { action: 'skip' };
    if (!isAbsolute(path) || path.includes('\0')) continue;
    let mode: 'branch' | 'detached' = 'branch';
    if (item.kind === 'worktree') {
      const answerMode = await question(
        `注册模式：${branchProblem ? '' : 'b) 原分支；'}d) 明确按原提交 detached；s) 跳过 [s]: `,
      );
      if (answerMode === undefined) return 'stop';
      const selected = answerMode.trim().toLowerCase();
      if (selected === 'd' && item.actions.includes('restore_detached')) mode = 'detached';
      else if (selected !== 'b' || branchProblem) return { action: 'skip' };
    }
    return { action: 'restore_to_new_path', path: resolve(path), mode };
  }
}

/** 人类可读的字节数。 */
export function formatSweepBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

/** 文本渲染：按项目分组，逐项给出状态、体积、tier 与跳过理由。 */
export function renderSweepReport(report: SweepReport): string {
  const { summary } = report;
  const lines: string[] = [];
  const scope =
    summary.scannedProjects > summary.projects
      ? `${summary.projects} 个仓库（共扫描 ${summary.scannedProjects} 个，其余为 ACTIVE）`
      : `${summary.projects} 个仓库`;
  // 有候选的体积被预算截断时，汇总数是**下界**而不是精确值。只在逐项行标 `+`
  // 不够——用户看汇总行就会当成精确值。这里显式标注，并说明原因。
  const incomplete = report.projects
    .flatMap(project => project.artifacts)
    .filter(artifact => artifact.status === 'REMOVABLE' && artifact.sizeComplete === false).length;
  const amount = `${formatSweepBytes(summary.reclaimableBytes)}${incomplete > 0 ? '+' : ''}`;
  lines.push(
    report.mode === 'dry-run'
      ? `将回收 ${amount}（${summary.candidates} 项，${scope}）`
      : `已回收 ${amount}（${summary.removed} 项，${scope}）`,
  );
  // 硬链接共享的空间必须单独说清楚：`reclaimableBytes` 是 `du` 语义的占用，
  // 但 pnpm 的 `node_modules` 几乎全是到全局 store 的硬链接——删掉目录项只把
  // `nlink` 减 1，那些块在 store 里还在，一个字节都不会回来。不说明这一点，
  // 用户会以为"已回收 60 GB"而 `df` 毫无变化。
  const shared = summary.sharedBytes ?? 0;
  if (shared > 0) {
    const own = summary.reclaimableBytes - shared;
    lines.push(
      `  其中 ${formatSweepBytes(shared)} 与树外硬链接共享（pnpm store 等），` +
        `删除本项不会释放；真正能立刻释放的是 ${formatSweepBytes(own)}`,
    );
    lines.push('    要让共享部分回到磁盘：先等回收站 purge，再跑 `pnpm store prune`');
  }
  if (report.deletions?.length) {
    const removed = report.deletions.filter(item => item.disposition === 'removed').length;
    const skipped = report.deletions.filter(item => item.disposition === 'skipped');
    const failed = report.deletions.filter(item => item.disposition === 'failed');
    lines.push(`  删除结果：${removed} 项完成，${skipped.length} 项跳过，${failed.length} 项失败`);
    // 跳过的原因分布比逐条列出更有信息量（几十项时逐条会淹没报告）。
    const reasons = new Map<string, number>();
    for (const item of skipped)
      reasons.set(item.reason ?? 'unknown', (reasons.get(item.reason ?? 'unknown') ?? 0) + 1);
    for (const [reason, count] of reasons) lines.push(`    ${count} 项跳过：${reason}`);
    for (const item of failed.slice(0, 3))
      lines.push(`    失败 ${item.path}: ${item.reason ?? 'unknown'}`);
  }
  if (report.trashPruned && report.trashPruned.removed > 0)
    // 过期清理与本轮删了多少无关：即使这次没删东西，也可能清掉了旧批次。
    lines.push(
      `  回收站过期清理：${report.trashPruned.removed} 个批次已删除` +
        (report.trashPruned.errors > 0 ? `，${report.trashPruned.errors} 个失败` : ''),
    );
  if (incomplete > 0)
    lines.push(`  其中 ${incomplete} 项体积为下界（测量预算内未数完）；实际可回收空间不小于此值。`);
  if (report.disposition === 'partial') {
    // 降级范围已收窄到"包含中断点的项目"，预算场景可能一个都没降级（中断点落在
    // 尚未枚举出项目的容器目录里）。报数字而不是断言"已降级"，避免文案失真。
    const downgraded = report.projects.filter(
      item => item.skipReason === 'scope_incomplete',
    ).length;
    lines.push(
      downgraded > 0
        ? `范围不完整：结果可能遗漏，${downgraded} 个项目已降级为 REVIEW。`
        : '范围不完整：结果可能遗漏（没有项目受影响，只是覆盖面不全）。',
    );
    for (const issue of report.scopeIssues.slice(0, 10))
      lines.push(`  ! ${issue.path}: ${issue.reason} — ${issue.message}`);
  }
  if (report.skipped.missingRoots.length)
    lines.push(`  缺失的 root：${report.skipped.missingRoots.join(', ')}`);
  // 挂载点与 bare 仓库是预期内边界、不降级 partial，但用户需要知道
  // "这台机器上某块盘的项目没被扫"。
  if (report.mountBoundaries?.length)
    lines.push(`  跳过 ${report.mountBoundaries.length} 个挂载点（跨文件系统不进入）`);
  if (report.bareRepositories?.length)
    lines.push(`  跳过 ${report.bareRepositories.length} 个 bare 仓库（无工作区）`);
  // 深度截断不使报告 partial，但必须可见：用户需要知道哪些目录没被看。
  if (report.depthTruncatedTotal > 0) {
    lines.push(
      `  深度限制（maxDepth=${report.depthTruncated[0]?.maxDepth ?? '?'}）：${report.depthTruncatedTotal} 个目录未继续遍历`,
    );
    for (const item of report.depthTruncated) lines.push(`    ${item.path}（depth ${item.depth}）`);
    if (report.depthTruncatedTotal > report.depthTruncated.length)
      lines.push(`    … 仅列出最浅的 ${report.depthTruncated.length} 个`);
    lines.push('    调大配置里的 maxDepth 可覆盖更深的结构。');
  }

  const worktrees = report.worktrees?.candidates ?? [];
  if (worktrees.length) {
    const removable = worktrees.filter(item => item.status === 'REMOVABLE');
    lines.push(
      '',
      `  worktree：${worktrees.length} 个已评估，${removable.length} 个可整棵回收` +
        (report.worktrees.removed ? `，本轮已回收 ${report.worktrees.removed} 个` : ''),
    );
    for (const item of worktrees) {
      if (item.status === 'ACTIVE') continue;
      const idle = item.idleDays === null ? '?' : `${item.idleDays}d`;
      const branch = item.branch ? ` [${item.branch}]` : '';
      const remote = item.remote ? ` ahead=${item.remote.ahead} behind=${item.remote.behind}` : '';
      const outcome = item.disposition ? ` → ${item.disposition}` : '';
      const ignored =
        item.ignoredEntries === undefined ? '' : ` ignored=${item.ignoredEntries}（随目录删除）`;
      lines.push(
        `    ${item.status.padEnd(9)} ${item.path}${branch} (idle ${idle})${remote}${outcome}${ignored}`,
      );
      if (item.reason && item.reason !== 'idle') lines.push(`               ${item.reason}`);
      if (item.recovery) lines.push(`               恢复：${item.recovery}`);
    }
  }

  for (const project of report.projects) {
    if (project.status === 'ACTIVE' && project.artifacts.length === 0) continue;
    const idle = project.idleDays === null ? '?' : `${project.idleDays}d`;
    lines.push('', `  ${project.status.padEnd(9)} ${project.path}  (idle ${idle})`);
    if (project.reason) lines.push(`             ${project.reason}`);
    for (const artifact of project.artifacts) {
      const size = artifact.sizeComplete
        ? formatSweepBytes(artifact.sizeBytes)
        : `${formatSweepBytes(artifact.sizeBytes)}+`;
      lines.push(
        `    ${artifact.status.padEnd(9)} ${size.padStart(10)}  ${artifact.tier.padEnd(20)} ${artifact.relativePath}${
          artifact.skipReason ? `  [${artifact.skipReason}]` : ''
        }`,
      );
    }
  }
  if (report.mode === 'dry-run' && summary.candidates > 0)
    lines.push('', '未做任何改动。加 --yes 执行。');
  return lines.join('\n');
}

export function registerSweepCommands(program: Command, deps: SweepCommandDependencies): void {
  const state = deps.state ?? createSweepStateRepository();
  const now = deps.now ?? (() => Date.now());
  const crontab = deps.crontab ?? { read: readCrontab, write: writeCrontab };
  const interactive =
    deps.isInteractive ?? (() => Boolean(process.stdin.isTTY && process.stderr.isTTY));

  const sweep = program
    .command('sweep')
    .description(
      '机器级回收：扫描任意 Git 仓库的闲置可再生成产物；可选整棵回收闲置 linked worktree（保留分支与 Git 对象）',
    )
    // 父命令级 `--config`：允许 `gwm sweep --config <file> scan` 这种写法。
    // 子命令各自仍保留同名选项，以兼容 `gwm sweep scan --config <file>`；
    // 两者同时给出时子命令优先（更具体的作用域）。
    .option('--config <file>', '显式指定 sweep 配置文件（可提到父命令，子命令同名选项优先）');

  /**
   * 解析配置文件路径：子命令 `--config` 优先于父命令 `--config`，再回落到
   * 环境变量 / 默认路径。
   */
  const configPathOf = (options: Record<string, unknown>): string => {
    const own = options.config as string | undefined;
    const inherited = sweep.opts().config as string | undefined;
    const chosen = own ?? inherited ?? sweepConfigPath();
    // 必须绝对化：`--config ./cfg.json` 被写进 crontab 后，运行时 cwd 是 `$HOME`
    // 而安装自检的 cwd 是安装目录，同一个相对路径指向不同文件——自检通过、
    // 定时任务每晚 `CONFIG_INVALID`。systemd 单位也没有 WorkingDirectory。
    // 复用调度器的同一道校验：控制字符（尤其换行）会破坏 crontab / unit / plist。
    assertSchedulerSafe(chosen, 'config');
    return resolve(chosen);
  };

  /** 把 CLI 选项合并进生效配置。 */
  const resolveConfig = (options: Record<string, unknown>): ResolvedSweepConfig => {
    const roots = (options.root as string[] | undefined) ?? [];
    const config = effectiveSweepConfig(roots, configPathOf(options));
    const tiers = (options.tier as string[] | undefined) ?? [];
    for (const tier of tiers)
      if (!['regenerable', 'regenerable_expensive'].includes(tier))
        throw new GwmError('INVALID_ARGUMENT', `未知 tier：${tier}`, { tier });
    const clearTiers = options.clearTiers === true;
    if (tiers.length && clearTiers)
      throw new GwmError('INVALID_ARGUMENT', '--tier 与 --clear-tiers 互斥', { tiers });
    const rawArtifacts = (options.artifact as string[] | undefined) ?? [];
    const clearArtifacts = options.clearArtifacts === true;
    if (rawArtifacts.length && clearArtifacts)
      throw new GwmError('INVALID_ARGUMENT', '--artifact 与 --clear-artifacts 互斥', {
        artifacts: rawArtifacts,
      });
    const artifacts = rawArtifacts.length
      ? parseSweepArtifacts(rawArtifacts.map(parseCliArtifact), (message, details = {}) => {
          throw new GwmError('INVALID_ARGUMENT', message, details);
        })
      : clearArtifacts
        ? []
        : undefined;
    // 单次覆盖：只影响本轮，不改配置。`scan` 与 `clean` 用同一个阈值，
    // 因此预览结论与真实执行始终一致。
    const idleForMs =
      options.idleFor === undefined ? config.idleForMs : parseDuration(String(options.idleFor));
    if (options.permanent && config.mode !== 'permanent')
      throw new GwmError(
        'CONFIRMATION_REQUIRED',
        '--permanent 需要配置里 mode: "permanent"；不会用命令行开关把可恢复删除变成永久删除',
        { configFile: config.filePath ?? sweepConfigPath(), mode: config.mode },
      );
    return {
      ...config,
      idleForMs,
      ...(tiers.length ? { tiers: tiers as SweepTier[] } : clearTiers ? { tiers: [] } : {}),
      ...(artifacts !== undefined ? { artifacts } : {}),
      // `--permanent` 只能**收窄**（把配置已允许的 permanent 保持住），不能把
      // trash 提升成永久删除。设计文档明确要求"仅当配置显式设置时可用"：一个
      // 命令行开关不该把可恢复操作变成不可恢复，也不该绕过配置这层审计痕迹。
      ...(options.permanent && config.mode === 'permanent' ? { mode: 'permanent' as const } : {}),
    };
  };

  /**
   * 扫描并按 `--all` 过滤输出项。
   *
   * 过滤后必须同步 `summary.projects`，否则报告自相矛盾：`summary.projects`
   * 说 104 个而 `projects` 是空数组。用户（和脚本）无从判断哪个是对的。
   * `summary.scannedProjects` 保留过滤前的总数，让"有多少个是 ACTIVE"仍可推断。
   */
  const runScan = (
    config: ResolvedSweepConfig,
    options: Record<string, unknown>,
    scanOptions: { includeWorktrees?: boolean; worktreeRemote?: 'skip' | 'cached' | 'fresh' } = {},
  ): SweepReport => {
    const report = deps.scan
      ? deps.scan(config)
      : sweepScan({ config, now: now(), ...scanOptions });
    if (options.all) return report;
    const visible = report.projects.filter(project => project.status !== 'ACTIVE');
    return {
      ...report,
      projects: visible,
      summary: { ...report.summary, projects: visible.length },
    };
  };

  const emit = (report: SweepReport, options: Record<string, unknown>): void => {
    if (options.json) deps.json(report);
    else deps.text(renderSweepReport(report));
  };

  /** 选择调度后端：auto 在 macOS 优先 launchd、Linux 优先 systemd，都不可用回退 crontab。 */
  const resolveSchedulerBackend = (requested: string): SweepSchedulerBackend => {
    if (!['auto', 'systemd', 'crontab', 'launchd'].includes(requested))
      throw new GwmError(
        'INVALID_ARGUMENT',
        '--backend 只接受 auto / systemd / crontab / launchd',
        { backend: requested },
      );
    if (requested === 'launchd') {
      if (!sweepLaunchdAvailable())
        throw new GwmError('INVALID_ARGUMENT', 'launchd 只在 macOS 上可用', {
          backend: requested,
          platform: process.platform,
        });
      return 'launchd';
    }
    if (requested === 'systemd') {
      if (!sweepSystemdAvailable())
        throw new GwmError(
          'INVALID_ARGUMENT',
          '用户级 systemd 不可用；改用 --backend crontab，或启用 lingering：loginctl enable-linger <user>',
          { backend: requested },
        );
      return 'systemd';
    }
    if (requested === 'crontab') return 'crontab';
    // auto：macOS 优先 launchd，其它平台优先 systemd，都不可用才回退 crontab。
    if (sweepLaunchdAvailable()) return 'launchd';
    return sweepSystemdAvailable() ? 'systemd' : 'crontab';
  };

  sweep
    .command('roots')
    .description('从现有 gwm 配置反推候选扫描根（只读诊断，不写入配置）')
    .option('--suggest', '输出建议的 roots 与可粘贴片段')
    .option('--start-dir <dir>', 'gwm 配置发现起点，默认 cwd')
    .option(
      '--scan-dir <dir>',
      '额外从这个目录浅层发现含 Git 仓库的父目录（可重复）；用 --scan-dir ~ 覆盖 gwm 之外的项目',
      collect,
      [] as string[],
    )
    .option('--scan-depth <n>', '--scan-dir 的枚举深度', (value: string) => Number(value), 2)
    .option('--config <file>', '当前 sweep 配置文件，用于标注已配置项')
    .option('--json', '输出稳定 JSON envelope')
    .action((options: Record<string, unknown>) => {
      if (!options.suggest)
        throw new GwmError('INVALID_ARGUMENT', 'roots 目前只支持 --suggest（只读诊断）', {
          hint: 'gwm sweep roots --suggest',
        });
      // 读取当前 sweep 配置的 roots；配置缺失不算错误（用户可能还没建）。
      let currentRoots: string[] = [];
      let sweepConfigFile: string | undefined;
      try {
        const loaded = effectiveSweepConfig([], configPathOf(options));
        currentRoots = loaded.roots;
        sweepConfigFile = loaded.filePath;
      } catch {
        // 没有配置或配置非法：建议仍然有用，只是没有"已配置"标注。
      }
      const scanDirs = (options.scanDir as string[] | undefined) ?? [];
      const result = suggestSweepRoots({
        ...(options.startDir ? { startDir: String(options.startDir) } : {}),
        currentRoots,
        ...(scanDirs.length ? { scanDirs } : {}),
        ...(options.scanDepth !== undefined ? { scanDepth: Number(options.scanDepth) } : {}),
      });
      const data = { ...result, ...(sweepConfigFile ? { sweepConfigFile } : {}) };
      if (options.json) deps.json(data);
      else deps.text(renderSweepRootSuggestions(result));
    });

  sweep
    .command('scan')
    .description('只读扫描并列出可回收产物（不写盘、不删除、不改 Git 索引）')
    .option('--root <dir>', '扫描根目录，可重复；省略时用配置里的 roots', collect, [] as string[])
    .option('--config <file>', '显式指定配置文件，不依赖 cwd 或 SWEEP_CONFIG')
    .option('--idle-for <duration>', '本轮闲置阈值，覆盖配置；正整数 + ms/s/m/h/d')
    .option('--all', '同时列出 ACTIVE 项')
    .option('--worktrees', '同时评估整棵 worktree 回收（只读；远端证明用本地已有引用）')
    .option('--json', '输出稳定 JSON envelope')
    .action((options: Record<string, unknown>) => {
      emit(
        runScan(resolveConfig(options), options, {
          includeWorktrees: Boolean(options.worktrees),
          worktreeRemote: 'cached',
        }),
        options,
      );
    });

  sweep
    .command('clean')
    .description('回收闲置产物；默认 dry-run，加 --yes 执行')
    .option('--root <dir>', '扫描根目录，可重复；省略时用配置里的 roots', collect, [] as string[])
    .option('--config <file>', '显式指定配置文件，不依赖 cwd 或 SWEEP_CONFIG')
    .option('--idle-for <duration>', '本轮闲置阈值，覆盖配置；未知年龄一律不删')
    .option('--tier <tier>', '可重复：regenerable / regenerable_expensive', collect, [] as string[])
    .option(
      '--artifact <name>',
      '可重复：产物名或 JSON 规则；覆盖配置里的 artifacts，与 --tier 叠加',
      collect,
      [] as string[],
    )
    .addOption(new Option('--clear-tiers').hideHelp())
    .addOption(new Option('--clear-artifacts').hideHelp())
    .option('--yes', '确认执行删除')
    .option('--worktrees', '同时整棵回收闲置的 linked worktree（需配置 worktrees.enabled）')
    .option('--offline', '禁止任何 fetch：远端证明降级为本地已有引用，无法证明的跳过')
    .option('--permanent', '直接删除而非移入回收站')
    .option('--json', '输出稳定 JSON envelope')
    .addOption(new Option('--auto').hideHelp())
    .action(async (options: Record<string, unknown>) => {
      const config = resolveConfig(options);
      const auto = Boolean(options.auto);
      // `--worktrees` 不能替代持久授权；授权后 `enabled` 本身就够，`scan` 与 `clean`
      // 因此看到同一批候选（预览即真实执行）。
      if (options.worktrees && !config.worktrees.enabled)
        throw new GwmError(
          'CONFIRMATION_REQUIRED',
          '整棵 worktree 回收需要配置里 worktrees.enabled: true；请显式设置该字段，schedule 不会自动开启',
          { configFile: config.filePath ?? sweepConfigPath() },
        );
      const reclaimWorktrees = config.worktrees.enabled;
      if (auto && options.offline)
        throw new GwmError(
          'CONFIRMATION_REQUIRED',
          '无人值守时不能关闭远端证明：--offline 只允许手动执行',
          {},
        );

      if (auto) {
        const reason = sweepCooldownActive(state.read(), now());
        if (reason) {
          if (options.json) deps.json({ skipped: true, reason });
          else deps.text(`跳过：${reason}`);
          return;
        }
      }

      // 没有 --yes 且非 --auto：只预览，绝不删除。
      if (!options.yes && !auto) {
        emit(runScan(config, options), options);
        return;
      }

      // `--yes` 跳过**询问**，但不跳过**告知**。产物目录整体删除，其中的 .env、
      // 本地数据库、日志等 ignored 内容会一起消失；用户必须看到这一点。
      // 文本模式打印到 stdout；`--json` 模式下放进报告的 warnings，不污染 envelope。
      const riskNotice = buildSweepRiskNotice(config);

      const startedAt = new Date(now()).toISOString();
      state.update(current => ({
        ...current,
        version: SWEEP_STATE_VERSION,
        lastRun: { startedAt, status: 'running' },
      }));

      if (!options.json && !auto) deps.text(riskNotice);

      let outcome: ReturnType<typeof sweepDelete>;
      let report: SweepReport;
      try {
        ({ outcome, report } = withSweepInstanceLock(state.root, () => {
          // 不消费旧报告：在锁内重新完整扫描，避免用陈旧计划执行删除。
          const planned = runScan(config, options, {
            includeWorktrees: reclaimWorktrees,
            worktreeRemote: options.offline ? 'cached' : 'fresh',
          });
          // 一次清理 = 回收站里的时间命名批次；跨设备时每个设备各一个批次
          // （回收站必须与目标同设备才能 rename）。
          const batches = createTrashBatchSet({ roots: config.roots, now: now() });

          if (reclaimWorktrees) {
            for (const candidate of planned.worktrees.candidates) {
              if (candidate.status !== 'REMOVABLE') continue;
              const primary = resolvePrimaryOfWorktree(candidate.path);
              if (!primary) {
                candidate.status = 'REVIEW';
                candidate.reason = 'orphan_repository';
                candidate.skipReason = 'orphan_repository';
                continue;
              }
              const removal = removeSweepWorktree({
                candidate,
                primary,
                config,
                now: now(),
                batches,
                stateRoot: state.root,
                log: entry =>
                  state.appendLog({
                    ts: new Date(now()).toISOString(),
                    actor: 'gwm-sweep',
                    action: 'remove_worktree',
                    path: candidate.path,
                    ...(candidate.branch ? { branch: candidate.branch } : {}),
                    ...(candidate.remote
                      ? {
                          remote: {
                            ahead: candidate.remote.ahead,
                            behind: candidate.remote.behind,
                            tip: candidate.remote.tip,
                            fetchedAt: candidate.remote.fetchedAt,
                          },
                        }
                      : {}),
                    ...entry,
                  }),
              });
              candidate.disposition = removal.disposition;
              if (removal.reason) candidate.dispositionReason = removal.reason;
              if (removal.disposition === 'failed') break;
            }
            if (planned.worktrees.candidates.some(item => item.disposition === 'failed')) {
              for (const item of planned.worktrees.candidates)
                if (item.status === 'REMOVABLE' && item.disposition === undefined) {
                  item.disposition = 'skipped';
                  item.dispositionReason = 'interrupted';
                }
            }
            planned.worktrees.removed = planned.worktrees.candidates.filter(
              item => item.disposition === 'removed',
            ).length;
            // 被整棵回收的 worktree 内部产物不再单独删：目录已经不在了。
            for (const project of planned.projects) {
              if (
                project.path !== undefined &&
                planned.worktrees.candidates.some(
                  item => item.disposition === 'removed' && item.path === project.path,
                )
              ) {
                project.artifacts = [];
                project.status = 'REVIEW';
                project.reason = 'worktree_removed';
              }
            }
          }
          const removedRoots = planned.worktrees.candidates
            .filter(item => item.disposition === 'removed')
            .map(item => item.path);
          const pairs = planned.projects
            .flatMap(project =>
              project.artifacts
                .filter(artifact => artifact.status === 'REMOVABLE')
                .map(artifact => ({ artifact, project })),
            )
            .filter(
              pair =>
                !removedRoots.some(
                  root => pair.artifact.path === root || pair.artifact.path.startsWith(`${root}/`),
                ),
            );
          const gitDirOf = new Map(
            planned.projects.map(project => [
              project.path,
              project.kind === 'primary'
                ? `${project.path}/.git`
                : readWorktreeGitDir(project.path),
            ]),
          );
          const result = sweepDelete({
            config,
            candidates: pairs.map(pair => pair.artifact),
            projectOf: candidate => {
              const pair = pairs.find(item => item.artifact.path === candidate.path);
              if (!pair) return undefined;
              const gitDir = gitDirOf.get(pair.project.path);
              if (!gitDir) return undefined;
              return { path: pair.project.path, gitDir };
            },
            state,
            now: now(),
            batches,
            stopReason: planned.worktrees.candidates.some(item => item.disposition === 'failed')
              ? 'worktree_failed'
              : undefined,
          });
          batches.finalize();
          const written = batches.batches.filter(batch => batch.manifest.items.length > 0);
          if (written.length)
            planned.trashBatches = written.map(batch => ({
              batchId: batch.manifest.batchId,
              items: batch.manifest.items.length,
            }));
          return { outcome: result, report: planned };
        }));
      } catch (error) {
        // 并发不是失败：另一个 sweep 正在跑，后到者应当安静退出。
        // 把它记成失败会连带触发 24h 冷却——一次手动执行就能停掉一整天的定时回收。
        if (error instanceof GwmError && error.code === 'RESOURCE_BUSY') {
          if (options.json) deps.json({ skipped: true, reason: 'resource_busy' });
          else deps.text('跳过：另一个 sweep 正在运行');
          return;
        }
        state.update(current => ({
          ...current,
          version: SWEEP_STATE_VERSION,
          failureCount: (current.failureCount ?? 0) + 1,
          cooldownUntil: new Date(now() + COOLDOWN_MS).toISOString(),
          lastRun: {
            startedAt,
            finishedAt: new Date(now()).toISOString(),
            status: 'failed',
            reason: error instanceof Error ? error.message : String(error),
          },
        }));
        throw error;
      }

      report.mode = 'execute';
      report.warnings = [...(report.warnings ?? []), riskNotice];
      // 逐项结果单独成表，而不是改写 `artifacts[].status`：`status` 是**扫描判定**
      // （这个产物该不该删），`deletions[].disposition` 是**执行结果**（删没删成）。
      // 混在一起会让"扫描时判 REMOVABLE、执行时因 trash_unavailable 跳过"变成
      // 一个自相矛盾的字段。
      report.deletions = outcome.results;
      report.summary.removed = outcome.removed;
      report.summary.errors += outcome.errors;
      report.summary.reclaimableBytes = outcome.reclaimedBytes;
      // 执行后只统计**真正删掉的那些**候选的共享部分：跳过的候选没进回收站，
      // 把它们算进来会让"共享"这个数字失去意义。
      const removedPaths = new Set(
        outcome.results.filter(item => item.disposition === 'removed').map(item => item.path),
      );
      report.summary.sharedBytes = report.projects
        .flatMap(project => project.artifacts)
        .filter(artifact => removedPaths.has(artifact.path))
        .reduce((sum, artifact) => sum + (artifact.sharedBytes ?? 0), 0);
      report.summary.removedWorktrees = report.worktrees.removed;
      if (outcome.trashPruned) report.trashPruned = outcome.trashPruned;
      const failedWorktrees = report.worktrees.candidates.filter(
        item => item.disposition === 'failed',
      ).length;
      const skippedWorktrees = report.worktrees.candidates.filter(
        item => item.disposition === 'skipped',
      ).length;
      report.summary.errors += failedWorktrees;
      if (outcome.errors || outcome.skipped || failedWorktrees || skippedWorktrees)
        report.disposition = 'partial';

      state.update(current => ({
        ...current,
        version: SWEEP_STATE_VERSION,
        failureCount: outcome.errors ? (current.failureCount ?? 0) + 1 : 0,
        cooldownUntil: outcome.errors ? new Date(now() + COOLDOWN_MS).toISOString() : undefined,
        lastRun: {
          startedAt,
          finishedAt: new Date(now()).toISOString(),
          status: outcome.errors ? 'partial' : 'completed',
          removed: outcome.removed,
          errors: outcome.errors,
          reclaimableBytes: outcome.reclaimedBytes,
          projects: report.summary.projects,
          candidates: report.summary.candidates,
          worktreeCandidates: report.worktrees.candidates.length,
          removedWorktrees: report.summary.removedWorktrees,
        },
      }));

      emit(report, options);
      if (report.disposition === 'partial') process.exitCode = 1;
    });

  sweep
    .command('status')
    .description('只读：配置、roots、阈值、上次运行结果与定时任务状态')
    .option('--root <dir>', '扫描根目录，可重复；省略时用配置里的 roots', collect, [] as string[])
    .option('--config <file>', '显式指定配置文件')
    .option('--json', '输出稳定 JSON envelope')
    .action((options: Record<string, unknown>) => {
      const configPath = configPathOf(options);
      let config: ResolvedSweepConfig | null = null;
      let configError: string | undefined;
      try {
        config = effectiveSweepConfig(options.root as string[], configPath);
      } catch (cause) {
        configError = cause instanceof Error ? cause.message : String(cause);
      }
      const current = state.read();
      const systemd = readSweepSystemdStatus();
      const launchd = readSweepLaunchdStatus();
      const log = sweepLogFreshness(join(state.root, 'cron.log'), now());
      const crontabInstalled = sweepCronInstalled(crontab.read());
      // 后端按平台优先级报告：launchd（macOS）> systemd（Linux）> crontab。
      const backend: SweepSchedulerBackend | null = launchd.installed
        ? 'launchd'
        : systemd.installed
          ? 'systemd'
          : crontabInstalled
            ? 'crontab'
            : null;
      const data = {
        configFile: configPath,
        config,
        ...(configError ? { configError } : {}),
        stateRoot: state.root,
        lastRun: current.lastRun ?? null,
        failureCount: current.failureCount ?? 0,
        cooldownUntil: current.cooldownUntil ?? null,
        scheduler: { backend, systemd, launchd, crontab: { installed: crontabInstalled } },
        cronLog: log,
        warnings: buildStatusWarnings({
          systemd,
          launchd,
          backend,
          log,
          lastRun: current.lastRun,
          now: now(),
          ...(current.schedulerInstalledAt ? { installedAt: current.schedulerInstalledAt } : {}),
        }),
      };
      if (options.json) deps.json(data);
      else deps.text(JSON.stringify(data, null, 2));
    });

  sweep
    .command('log')
    .description('读取动作日志尾部')
    .option('--tail <n>', '显示最近多少条', (value: string) => Number(value), 50)
    .option('--json', '输出稳定 JSON envelope')
    .action((options: Record<string, unknown>) => {
      const entries = readSweepLogTail(state.root, Number(options.tail ?? 50));
      if (options.json) deps.json({ entries });
      else
        deps.text(
          entries
            .map(
              entry =>
                `${entry.ts} ${entry.phase.padEnd(7)} ${entry.outcome ?? '-'} ${entry.path}${
                  entry.reason ? ` [${entry.reason}]` : ''
                }`,
            )
            .join('\n') || '（日志为空）',
        );
    });

  sweep
    .command('schedule')
    .description('注册并启用定时清理（按平台选择 systemd / launchd / crontab）')
    .option('--config <file>', '显式指定配置文件；会写进定时任务条目')
    .option('--at <HH:MM>', '执行时间（本地时间，默认 03:30）')
    .option('--every <days>', '每 N 天执行一次；默认 1（每日）')
    .option('--cron <expr>', '5 段 cron 表达式（与 --at/--every 互斥）')
    .option('--backend <kind>', 'auto | systemd | launchd | crontab（默认 auto）', 'auto')
    .option('--no-verify', '跳过安装后的自检扫描')
    .option('--dry-run', '只打印将写入的条目，不修改任何调度器')
    .option('--json', '输出稳定 JSON envelope')
    .action(async (options: Record<string, unknown>) => {
      const configPath = configPathOf(options);
      const config = effectiveSweepConfig([], configPath);
      const cron = typeof options.cron === 'string' ? options.cron : undefined;
      const atOption = typeof options.at === 'string' ? options.at : undefined;
      const everyOption = typeof options.every === 'string' ? options.every : undefined;
      if (cron !== undefined && (atOption !== undefined || everyOption !== undefined))
        throw new GwmError('INVALID_ARGUMENT', '--cron 与 --at/--every 互斥', {
          cron,
          at: atOption,
          every: everyOption,
        });
      const scheduleOptions: { at?: string; every?: number; cron?: string } =
        cron !== undefined
          ? { cron }
          : { at: atOption ?? DEFAULT_CRON_AT, every: parseEveryDays(everyOption ?? 1) };
      const resolved = resolveSweepSchedule(scheduleOptions);
      const cadence =
        cron !== undefined
          ? `cron ${resolved.cron}`
          : (scheduleOptions.every ?? 1) === 1
            ? `每天 ${resolved.at}`
            : `每 ${scheduleOptions.every} 天 ${resolved.at}`;
      const backend = resolveSchedulerBackend(String(options.backend ?? 'auto'));
      const home = sweepHome();
      const extraArgs = buildSweepExtraArgs(config);

      // 先生成计划（两种后端都生成，便于 --dry-run 展示与错误时给出替代方案）。
      const systemdUnits = buildSweepSystemdUnits({
        ...scheduleOptions,
        home,
        stateRoot: state.root,
        configPath,
        extraArgs,
      });
      const cronEntry = buildSweepCronEntry({
        ...scheduleOptions,
        home,
        stateRoot: state.root,
        configPath,
        extraArgs,
      });

      // 安装后自检：用与定时任务相同的环境跑一次只读 scan。失败则回滚。
      const verify = () => {
        if (options.dryRun || options.verify === false) return undefined;
        return verifySweepSystemdInstall({ stateRoot: state.root, configPath });
      };

      if (backend === 'systemd') {
        // 自检交给 installSweepSystemdTimer 内部执行：只有它持有安装前的原始内容，
        // 失败时能恢复而不是删除用户原本已装好的任务。
        let verification: { ok: boolean; reason?: string; detail?: string } | undefined;
        const result = installSweepSystemdTimer({
          ...scheduleOptions,
          home,
          stateRoot: state.root,
          configPath,
          extraArgs,
          dryRun: Boolean(options.dryRun),
          ...(options.verify === false || options.dryRun
            ? {}
            : {
                verify: () => {
                  verification = verify();
                  return verification!;
                },
              }),
        });
        if (result.written)
          state.update(current => ({
            ...current,
            version: SWEEP_STATE_VERSION,
            schedulerInstalledAt: new Date(now()).toISOString(),
          }));
        const data = {
          backend,
          ...result,
          dryRun: Boolean(options.dryRun),
          written: result.written,
          ...(verification ? { verification } : {}),
        };
        if (options.json) deps.json(data);
        else
          deps.text(
            options.dryRun
              ? `${systemdUnits.timer}\n${systemdUnits.service}`
              : `已安装 ${SWEEP_SYSTEMD_TIMER}（${cadence}）\n${result.timerFile}\n${result.serviceFile}`,
          );
        return;
      }

      if (backend === 'launchd') {
        // 与 systemd 分支同样的结构：自检在 install 内部执行，失败回滚到安装前状态。
        let verification: { ok: boolean; reason?: string; detail?: string } | undefined;
        const result = installSweepLaunchdAgent({
          ...scheduleOptions,
          home,
          stateRoot: state.root,
          configPath,
          extraArgs,
          dryRun: Boolean(options.dryRun),
          ...(options.verify === false || options.dryRun
            ? {}
            : {
                verify: () => {
                  verification = verify();
                  return verification!;
                },
              }),
        });
        if (result.written)
          state.update(current => ({
            ...current,
            version: SWEEP_STATE_VERSION,
            schedulerInstalledAt: new Date(now()).toISOString(),
          }));
        const data = {
          backend,
          ...result,
          dryRun: Boolean(options.dryRun),
          written: result.written,
          ...(verification ? { verification } : {}),
        };
        if (options.json) deps.json(data);
        else
          deps.text(
            options.dryRun
              ? result.plist
              : `已安装 ${SWEEP_LAUNCHD_LABEL}（${cadence}）\n${result.plistPath}`,
          );
        return;
      }

      const previousCrontab = crontab.read();
      const plan = planInstall(previousCrontab, cronEntry);
      if (!options.dryRun) crontab.write(plan.crontab);
      const verification = verify();
      if (verification && !verification.ok && !options.dryRun) {
        // 更新已有任务也必须恢复原条目，不能把旧任务一并删除。
        crontab.write(previousCrontab);
        throw new GwmError('INVALID_ARGUMENT', '安装后自检失败，已恢复原 crontab', {
          backend,
          verification,
        });
      }
      if (!options.dryRun)
        state.update(current => ({
          ...current,
          version: SWEEP_STATE_VERSION,
          schedulerInstalledAt: new Date(now()).toISOString(),
        }));
      const data = {
        backend,
        ...plan,
        dryRun: Boolean(options.dryRun),
        written: !options.dryRun,
        ...(verification ? { verification } : {}),
      };
      if (options.json) deps.json(data);
      else deps.text(`${cronEntry.marker}\n${cronEntry.line}`);
    });

  sweep
    .command('unschedule')
    .description('停用并移除本工具的定时清理（systemd / launchd / crontab）')
    .option('--dry-run', '只打印结果，不修改任何调度器')
    .option('--json', '输出稳定 JSON envelope')
    .action((options: Record<string, unknown>) => {
      const systemd = uninstallSweepSystemdTimer({ dryRun: Boolean(options.dryRun) });
      const launchd = uninstallSweepLaunchdAgent({ dryRun: Boolean(options.dryRun) });
      const plan = planUninstall(crontab.read());
      if (!options.dryRun && plan.removed) crontab.write(plan.crontab);
      if (!options.dryRun && (systemd.removed || launchd.removed || plan.removed))
        state.update(current => ({
          ...current,
          version: SWEEP_STATE_VERSION,
          schedulerInstalledAt: undefined,
        }));
      const data = {
        systemd,
        launchd,
        crontab: { removed: plan.removed, content: plan.crontab },
        dryRun: Boolean(options.dryRun),
      };
      if (options.json) deps.json(data);
      else {
        const removed: string[] = [];
        if (systemd.removed) removed.push('systemd timer');
        if (launchd.removed) removed.push('launchd agent');
        if (plan.removed) removed.push('crontab 条目');
        deps.text(removed.length ? `已移除：${removed.join('、')}` : '没有找到 sweep 定时任务');
      }
    });

  // ---- 回收站批次 ----

  const trash = sweep.command('trash').description('回收站批次：列出、整批回退、按批次清理');

  /** 回收站根：显式 --root 优先，否则用配置 roots；配置不可用时只查家目录回收站。 */
  const trashRootsOf = (options: Record<string, unknown>): string[] => {
    const explicit = (options.root as string[] | undefined) ?? [];
    if (explicit.length) return trashRootsFor(explicit);
    try {
      return trashRootsFor(effectiveSweepConfig([], configPathOf(options)).roots);
    } catch {
      return trashRootsFor([]);
    }
  };

  /**
   * 把 `<batch>` 参数解析成唯一批次：支持完整 id、唯一前缀与 `latest`。
   *
   * 预览与执行必须选中同一个批次，所以解析只做一次，后续按完整 id 处理。
   */
  const resolveBatchRef = (batches: readonly TrashBatch[], ref: string): TrashBatch => {
    if (ref === 'latest') {
      if (batches[0]) return batches[0];
      throw new GwmError('INVALID_ARGUMENT', '回收站里没有批次');
    }
    const exact = batches.filter(batch => batch.manifest.batchId === ref);
    if (exact.length > 1)
      // 跨设备回收站里可能有同 id 的批次：不能 first-match 猜一个。
      throw new GwmError('INVALID_ARGUMENT', `批次 id 在多块盘上都存在，请用 --root 指定：${ref}`, {
        roots: exact.map(batch => batch.root),
      });
    if (exact[0]) return exact[0];
    const matches = batches.filter(batch => batch.manifest.batchId.startsWith(ref));
    if (matches.length === 1) return matches[0]!;
    throw new GwmError(
      'INVALID_ARGUMENT',
      matches.length > 1 ? `批次前缀不唯一：${ref}` : `未找到批次：${ref}`,
      { known: batches.map(batch => batch.manifest.batchId) },
    );
  };

  /**
   * 恢复的授权根：显式 `--root` 优先，否则当前配置的 roots。
   *
   * 绝不用批次清单里的 roots——那份文件谁都能改，不能自证授权。
   */
  const authorizedRootsOf = (options: Record<string, unknown>): string[] => {
    const explicit = (options.root as string[] | undefined) ?? [];
    if (explicit.length) return explicit.map(root => validateSweepRoot(root));
    try {
      return effectiveSweepConfig([], configPathOf(options)).roots.map(root => resolve(root));
    } catch {
      return [];
    }
  };

  const retentionMsOf = (options: Record<string, unknown>): number => {
    try {
      return effectiveSweepConfig([], configPathOf(options)).trash.retentionMs;
    } catch {
      return parseDuration(SWEEP_DEFAULT_TRASH_RETENTION);
    }
  };

  trash
    .command('list')
    .description('列出回收站里的清理批次（按时间倒序）')
    .option('--root <dir>', '扫描根，可重复；用于定位跨设备回收站', collect, [] as string[])
    .option('--config <file>', '显式指定配置文件')
    .option('--json', '输出稳定 JSON envelope')
    .action((options: Record<string, unknown>) => {
      const roots = trashRootsOf(options);
      const retentionMs = retentionMsOf(options);
      const current = now();
      const leftovers = listPurgingLeftovers(roots);
      const batches = listTrashBatches(roots).map(batch => {
        const created = Date.parse(batch.manifest.createdAt);
        return {
          batchId: batch.manifest.batchId,
          createdAt: batch.manifest.createdAt,
          trashRoot: batch.root,
          roots: batch.manifest.roots,
          items: batch.manifest.items.length,
          bytes: batch.manifest.items.reduce((sum, item) => sum + (item.sizeBytes ?? 0), 0),
          // 与 scan/clean 一致：体积可能只是下界（`sizeComplete: false`），
          // 直接把下界当精确值会让 `trash list --json` 的消费者算错。
          bytesComplete: batch.manifest.items.every(item => item.sizeComplete !== false),
          expired: Number.isFinite(created) && current - created >= retentionMs,
          recoveryPending: recoveryPendingReason(state.root, batch.manifest.batchId),
          entries: batch.manifest.items.map(item => ({
            name: item.name,
            originalPath: item.originalPath,
            kind: item.kind,
            ...(item.tier ? { tier: item.tier } : {}),
            ...(item.sizeBytes === undefined ? {} : { sizeBytes: item.sizeBytes }),
            ...(item.branch ? { branch: item.branch } : {}),
          })),
        };
      });
      if (options.json) deps.json({ roots, retentionMs, batches, leftovers });
      else if (batches.length === 0 && leftovers.length === 0) deps.text('回收站里没有清理批次');
      else
        deps.text(
          [
            ...batches.map(batch => {
              const size = formatSweepBytes(batch.bytes);
              const flag = batch.recoveryPending
                ? '（有未完成恢复，暂不清理）'
                : batch.expired
                  ? '（已过期）'
                  : '';
              return [
                `${batch.batchId}  ${batch.createdAt}${flag}`,
                `  ${batch.items} 项 / ${size}，扫描根 ${batch.roots.join(', ')}`,
                ...batch.entries.map(entry => `    ${entry.originalPath}`),
              ].join('\n');
            }),
            ...(leftovers.length > 0
              ? [
                  '',
                  `上次清理中断的残留目录 ${leftovers.length} 个（保留，需人工检查）：`,
                  ...leftovers.map(item => `  ${item.path}`),
                ]
              : []),
          ]
            .filter(Boolean)
            .join('\n\n'),
        );
    });

  trash
    .command('restore')
    .description('回退一个批次（或批次里的单项）；目标已存在时跳过，不覆盖')
    .argument('<batch>', "批次 id（可前缀匹配）或 'latest'")
    .option('--item <name>', '只回退批次里的这一项')
    .option(
      '--on-conflict <policy>',
      '目标已存在时：skip（默认，跳过）或 suffix（还原到 <原名>.restored-<批次后缀>）',
      'skip',
    )
    .option('--root <dir>', '扫描根，可重复；用于定位跨设备回收站', collect, [] as string[])
    .option('--config <file>', '显式指定配置文件')
    .option('--dry-run', '只打印将要恢复的路径')
    .option('--yes', '确认写回文件')
    .option('--json', '输出稳定 JSON envelope')
    .action(async (batchRef: string, options: Record<string, unknown>) => {
      const dryRun = Boolean(options.dryRun);
      const automatic = Boolean(options.yes);
      const interactiveRun = !dryRun && !automatic && !options.json && interactive();
      const onConflict = String(options.onConflict ?? 'skip');
      if (onConflict !== 'skip' && onConflict !== 'suffix')
        throw new GwmError('INVALID_ARGUMENT', '--on-conflict 只接受 skip / suffix', {
          onConflict,
        });
      const roots = authorizedRootsOf(options);
      // Resolving latest/prefix is read-only; freeze the physical batch for all later reads.
      const batch = resolveBatchRef(listTrashBatches(trashRootsOf(options)), batchRef);
      const store = restoreJournalStore(state.root, batch.manifest.batchId);
      const loadBatch = (): TrashBatch => {
        const found = listTrashBatches([batch.root]).find(
          item =>
            item.manifest.batchId === batch.manifest.batchId && item.filesDir === batch.filesDir,
        );
        if (!found) throw new GwmError('STATE_INVALID', '选中的批次已经改变或无法读取，请重新预检');
        return found;
      };
      const itemName = options.item ? String(options.item) : undefined;
      if (itemName && !batch.manifest.items.some(item => item.name === itemName))
        throw new GwmError('INVALID_ARGUMENT', `批次里没有这一项：${itemName}`, {
          batchId: batch.manifest.batchId,
          items: batch.manifest.items.map(item => item.name),
        });
      const planOptions = {
        ...(itemName ? { item: itemName } : {}),
        onConflict: onConflict as 'skip' | 'suffix',
        roots,
        store,
      };
      const plan = planRestore(batch, planOptions);
      if (dryRun) {
        if (options.json) deps.json({ plan, dryRun: true });
        else deps.text(renderRestorePlan(plan));
        return;
      }
      if (!automatic && !interactiveRun)
        throw new GwmError('CONFIRMATION_REQUIRED', '回退会写回文件：确认后加 --yes 执行', {
          plan,
        });

      const reader =
        interactiveRun && !deps.question
          ? createInterface({ input: process.stdin, output: process.stderr })
          : undefined;
      const lines: string[] = [];
      const waiters: ((line: string | undefined) => void)[] = [];
      let closed = false;
      reader?.on('line', line => {
        const waiter = waiters.shift();
        if (waiter) waiter(line);
        else lines.push(line);
      });
      reader?.on('close', () => {
        closed = true;
        for (let waiter = waiters.shift(); waiter; waiter = waiters.shift()) waiter(undefined);
      });
      const question =
        deps.question ??
        ((prompt: string): Promise<string | undefined> => {
          process.stderr.write(prompt);
          const buffered = lines.shift();
          if (buffered !== undefined) return Promise.resolve(buffered.trim());
          if (closed) return Promise.resolve(undefined);
          return new Promise(resolveLine => waiters.push(resolveLine));
        });
      try {
        const outcome = await runRestoreSession({
          loadBatch,
          initialPlan: plan,
          options: planOptions,
          store,
          withLock: action => withSweepInstanceLock(state.root, action),
          now,
          retentionMs: retentionMsOf(options),
          automatic,
          confirmPlan: async (current, changed) => {
            deps.text(
              `${changed ? '计划已变化，请重新确认。\n' : ''}${renderRestorePlan(current)}`,
            );
            const answer = await question('执行以上恢复计划？[y/N] ');
            return answer !== undefined && /^(y|yes)$/i.test(answer.trim());
          },
          decide: item => chooseRestoreAction(item, question),
          confirmAlternative: async (item, decision) => {
            const path =
              decision.action === 'restore_to_new_path'
                ? decision.path
                : decision.action === 'restore_detached'
                  ? (decision.path ?? item.targetPath)
                  : item.targetPath;
            const mode =
              decision.action === 'restore_detached' ||
              (decision.action === 'restore_to_new_path' && decision.mode === 'detached')
                ? 'detached'
                : '原分支';
            deps.text(`新计划：${path}，${mode}，提交 ${item.originalOid ?? '不适用'}`);
            const answer = await question('确认这个路径和恢复模式？[y/N] ');
            return answer !== undefined && /^(y|yes)$/i.test(answer.trim());
          },
        });
        // Every branch emits one envelope in JSON mode, including all-skipped/cancelled.
        if (options.json) deps.json({ plan, outcome, status: outcome.status });
        else {
          const count = (status: string) =>
            outcome.results.filter(result => result.outcome === status).length;
          const text = [
            outcome.status === 'cancelled'
              ? '已取消；未开始的条目保持不动。'
              : `恢复：成功 ${count('restored')}，清理延后 ${count('cleanup_pending')}，跳过 ${count('skipped')}，失败 ${count('failed')}，未开始 ${count('pending')}`,
            ...outcome.results.map(
              result =>
                `  ${result.outcome} ${result.name}${result.path ? ` → ${result.path}` : ''}${result.reason ? `：${result.reason}` : ''}`,
            ),
            ...(outcome.graceUntil ? [`备份保留到 ${outcome.graceUntil} 之后才可能被清理。`] : []),
            ...(outcome.error ? [`执行/收尾异常：${outcome.error}`] : []),
            ...(outcome.protected ? ['恢复保护仍有效；失败现场与备份都已保留。'] : []),
            ...(outcome.protectionUnknown
              ? ['恢复保护状态无法读取；保留现场，需人工检查日志。']
              : []),
          ];
          deps.text(text.join('\n'));
        }
        if (outcome.status !== 'completed' && outcome.status !== 'empty') process.exitCode = 1;
      } finally {
        reader?.close();
      }
    });

  trash
    .command('unprotect')
    .description('解除某个批次的恢复保护（用于放弃一次中断的恢复）')
    .argument('<batch>', '批次 id、唯一前缀或 latest')
    .option('--root <dir>', '扫描根，可重复；用于定位跨设备回收站', collect, [] as string[])
    .option('--config <file>', '显式指定配置文件')
    .option('--yes', '不询问，直接解除保护')
    .option('--json', '输出稳定 JSON envelope')
    .action(async (batchRef: string, options: Record<string, unknown>) => {
      const initial = withSweepInstanceLock(state.root, () => {
        const batch = resolveBatchRef(listTrashBatches(trashRootsOf(options)), batchRef);
        const store = restoreJournalStore(state.root, batch.manifest.batchId);
        return { batch, store, journal: store.read(), guard: store.guardOperationId() };
      });
      const { batch, store, journal, guard } = initial;
      const summary = {
        batchId: batch.manifest.batchId,
        guarded: Boolean(guard),
        items:
          journal?.items.map(item => ({
            itemId: item.itemId,
            phase: item.phase,
            originalPath: item.originalPath,
            targetPath: item.targetPath,
            error: item.error,
          })) ?? [],
      };
      if (!guard && !journal) {
        if (options.json) deps.json({ ...summary, released: false });
        else deps.text('这个批次没有恢复保护');
        return;
      }
      if (!options.yes) {
        if (options.json || !interactive())
          throw new GwmError('CONFIRMATION_REQUIRED', '解除恢复保护需要 --yes', summary);
        deps.text(renderJournalSummary(summary));
        if (!(await confirm('解除保护后，这个批次会重新参与过期清理。继续？[y/N] ')))
          throw new GwmError('CONFIRMATION_REQUIRED', '已取消');
      }
      withSweepInstanceLock(state.root, () => {
        const current = listTrashBatches([batch.root]).find(
          item => item.filesDir === batch.filesDir,
        );
        if (
          !current ||
          JSON.stringify(store.read()) !== JSON.stringify(journal) ||
          store.guardOperationId() !== guard
        )
          throw new GwmError('CONFIRMATION_REQUIRED', '确认期间恢复记录发生变化，请重新检查后解除');
        state.appendLog({
          ts: new Date(now()).toISOString(),
          phase: 'skipped',
          path: batch.manifest.batchId,
          reason: 'restore_unprotected',
          ...(summary.items.length
            ? { error: summary.items.map(item => `${item.itemId}:${item.phase}`).join(',') }
            : {}),
        });
        // Explicit abandonment archives the diagnostic history; it does not delete user targets.
        store.abandonGuard();
      });
      if (options.json) deps.json({ ...summary, released: true });
      else deps.text(`已解除 ${batch.manifest.batchId} 的恢复保护；诊断记录保留，目标目录未动。`);
    });

  trash
    .command('purge')
    .description('按批次清理回收站：整批过期才整批删')
    .option('--batch <id>', '只清理这一批（忽略保留期）')
    .option('--root <dir>', '扫描根，可重复；用于定位跨设备回收站', collect, [] as string[])
    .option('--config <file>', '显式指定配置文件')
    .option('--dry-run', '只列出会清理的批次')
    .option('--yes', '确认执行')
    .option('--json', '输出稳定 JSON envelope')
    .action((options: Record<string, unknown>) => {
      const roots = trashRootsOf(options);
      const retentionMs = retentionMsOf(options);
      const current = now();
      // 预览与执行必须选中同一批：先统一把前缀解析成完整 id，再按 id 处理。
      const selected = options.batch
        ? resolveBatchRef(listTrashBatches(roots), String(options.batch)).manifest.batchId
        : undefined;
      if (options.dryRun) {
        const planned = listTrashBatches(roots)
          .filter(batch => {
            if (selected) return batch.manifest.batchId === selected;
            const created = Date.parse(batch.manifest.createdAt);
            return Number.isFinite(created) && current - created >= retentionMs;
          })
          .map(batch => ({
            batchId: batch.manifest.batchId,
            createdAt: batch.manifest.createdAt,
            items: batch.manifest.items.length,
          }));
        if (options.json) deps.json({ dryRun: true, retentionMs, batches: planned });
        else
          deps.text(
            planned.length
              ? planned
                  .map(item => `${item.batchId}  ${item.createdAt}  ${item.items} 项`)
                  .join('\n')
              : '没有过期批次',
          );
        return;
      }
      if (!options.yes)
        throw new GwmError('CONFIRMATION_REQUIRED', '清理回收站需要 --yes', { retentionMs });
      const result = withSweepInstanceLock(state.root, () =>
        purgeTrashBatches({
          retentionMs,
          now: current,
          roots,
          ...(selected ? { batchId: selected } : {}),
          protectedReason: batchId => recoveryPendingReason(state.root, batchId),
          onPurged: batchId => restoreJournalStore(state.root, batchId).discard(),
        }),
      );
      if (options.json) deps.json(result);
      else {
        const purged = result.batches.filter(item => item.disposition === 'purged');
        const failed = result.batches.filter(item => item.disposition === 'failed');
        const lines = [`已清理 ${purged.length} 个批次`];
        for (const item of purged) lines.push(`  ${item.batchId}（${item.items} 项）`);
        for (const item of failed)
          lines.push(`  失败 ${item.batchId}：${item.reason ?? 'unknown'}`);
        // pnpm 的 node_modules 是到全局 store 的硬链接：purge 只删掉目录项，
        // store 里那份还在，所以磁盘占用不会明显下降。真正释放要 prune store。
        if (purged.length)
          lines.push(
            '如果这批里有 pnpm 安装的 node_modules，磁盘占用不会立刻下降：' +
              '这些文件是到全局 store 的硬链接，还需要 `pnpm store prune` 才会真正释放。',
          );
        deps.text(lines.join('\n'));
      }
    });
}

/**
 * 从生效配置推导 `clean` 的显式参数。
 *
 * 定时任务必须**不依赖配置文件里可能被后续修改的默认值**：把 tier 与执行窗口
 * 固化进条目，这样即使有人改了 `~/.gwm-sweep.json`，已安装的定时任务行为不变，
 * 想改就重跑 `schedule`。这是"安装时的意图"与"运行时的配置"分离。
 */
export function buildSweepExtraArgs(config: ResolvedSweepConfig): string[] {
  const args: string[] = [];
  if (config.tiers.length) for (const tier of config.tiers) args.push('--tier', tier);
  else args.push('--clear-tiers');
  if (config.artifacts.length)
    for (const artifact of config.artifacts)
      args.push('--artifact', formatSweepArtifactArg(artifact));
  else args.push('--clear-artifacts');
  // 与安装时配置一致；运行时仍须 worktrees.enabled，不因条目里的参数绕过授权。
  if (config.worktrees.enabled) args.push('--worktrees');
  const days = Math.round(config.idleForMs / 86_400_000);
  if (days > 0) args.push('--idle-for', `${days}d`);
  return args;
}

/** 守卫按集合比较，避免配置里 marker 顺序不同被误判成覆盖。 */
function sameSweepArtifactGuard(a?: ArtifactGuard, b?: ArtifactGuard): boolean {
  if (!a || !b) return a === b;
  const normalize = (guard: ArtifactGuard): string =>
    JSON.stringify({
      nextTo: [...(guard.nextTo ?? [])].sort(),
      nextToDirectory: [...(guard.nextToDirectory ?? [])].sort(),
    });
  return normalize(a) === normalize(b);
}

/** 定时任务里固化的 `--artifact` 值：无覆盖时用名字，否则用 JSON 规则。 */
function formatSweepArtifactArg(artifact: ResolvedSweepArtifact): string {
  const spec = artifactSpec(artifact.name);
  const defaultTier = spec?.sweepTier ?? 'regenerable';
  const defaultGuard = spec?.guard;
  const plain =
    artifact.enabled &&
    artifact.tier === defaultTier &&
    sameSweepArtifactGuard(artifact.guard, defaultGuard);
  if (plain) return artifact.name;
  const rule: Record<string, unknown> = { name: artifact.name };
  if (artifact.tier !== defaultTier) rule.tier = artifact.tier;
  if (!sameSweepArtifactGuard(artifact.guard, defaultGuard)) rule.guard = artifact.guard ?? null;
  if (!artifact.enabled) rule.enabled = false;
  return JSON.stringify(rule);
}

/**
 * `status` 的可操作警告。
 *
 * 刻意不把"日志文件不存在"报成问题：`StandardOutput=append:` 只在有输出时才创建
 * 文件，而一次干净的运行（没有可回收项）本来就可能不产生任何 stdout。同理
 * "从未运行"只在 timer 已存在超过一个周期后才值得报警——刚装完说"从未运行"
 * 是噪声，不是问题。
 */
export function buildStatusWarnings(input: {
  systemd: ReturnType<typeof readSweepSystemdStatus>;
  launchd: ReturnType<typeof readSweepLaunchdStatus>;
  backend: SweepSchedulerBackend | null;
  log: ReturnType<typeof sweepLogFreshness>;
  lastRun: unknown;
  /** 当前时间，用于判断是否已过一个周期。 */
  now: number;
  /** 安装时间（ISO）；用于判断是否已过首次应触发时间。 */
  installedAt?: string;
}): string[] {
  const warnings: string[] = [];
  const installed = input.backend !== null;

  if (input.systemd.installed && !input.systemd.available)
    warnings.push('systemd_timer_installed_but_unavailable');
  if (input.systemd.installed && input.systemd.active && input.systemd.active !== 'active')
    warnings.push(`systemd_timer_${input.systemd.active}`);
  if (input.systemd.stale) warnings.push('systemd_unit_changed_needs_daemon_reload');

  // launchd：plist 在但没加载，说明 bootstrap 没成功或被 bootout 过。
  if (input.launchd.installed && !input.launchd.loaded) warnings.push('launchd_agent_not_loaded');
  if (
    input.launchd.installed &&
    input.launchd.lastExitStatus !== undefined &&
    input.launchd.lastExitStatus !== 0
  )
    warnings.push(`launchd_last_exit_${input.launchd.lastExitStatus}`);

  // 只有日志存在且过旧才算可疑；不存在不是问题（干净的运行没有输出）。
  if (installed && input.log.exists && input.log.stale) warnings.push('cron_log_stale');
  // 只有"装了超过一个周期仍无任何运行记录"才值得报。刚装完说从未运行是噪声。
  if (installed && !input.lastRun && input.installedAt !== undefined) {
    const installedAt = Date.parse(input.installedAt);
    if (Number.isFinite(installedAt) && input.now > installedAt + 86_400_000 + 3_600_000)
      warnings.push('never_ran');
  }
  return warnings;
}

/** linked worktree 的 Git 目录：从 `.git` 指针解析。 */
function readWorktreeGitDir(path: string): string {
  try {
    const text = readFileSync(`${path}/.git`, 'utf8');
    const match = /^gitdir: ([^\r\n]+)\n?$/.exec(text);
    if (!match) return `${path}/.git`;
    const target = match[1]!;
    return target.startsWith('/') ? target : `${path}/${target}`;
  } catch {
    return `${path}/.git`;
  }
}

export { defaultSweepStateRoot };
