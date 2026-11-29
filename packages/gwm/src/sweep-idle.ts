/**
 * `gwm sweep` 的闲置判定：四时间戳模型 + dirty 感知。
 *
 * 语义来自对 lysosome 0.4.1 的源码调研与实测（见设计文档 §4）：
 *
 *   lastActivity = max(mtime(gitdir/index), mtime(gitdir/logs/HEAD),
 *                      mtime(gitdir/HEAD), 最后一次 ref 活动时间)
 *
 * 选 index / logs/HEAD / HEAD 而不是"目录 mtime"：`git checkout` / `add` / `stash`
 * / `rebase` 会碰这三者，而构建产物内部的文件抖动不会。跑一次 `pnpm install`
 * 不应该把"这个项目还在用"的时钟重置。
 *
 * 第四个信号默认读 `.git/logs/HEAD` 最后一行的 reflog 时间戳（纯文件读，零子进程）。
 * 它是"最后一次 ref 更新"的时间，与 committer time 在"刚提交完"时相等，且对
 * `checkout` / `reset` / `fetch` 这类不产生提交的活动更敏感——方向是判得更活跃
 * （fail-safe，不会误删）。reflog 缺失、被截断或 `core.logAllRefUpdates=false` 时
 * 回退到 `git log -1 --format=%ct`，语义与旧实现完全一致。
 *
 * **不持久化基线**：全机扫描不可能给每个陌生仓库预建基线，
 * 因此每次现场从文件系统推导。代价是失去"内容变了但 mtime 没变"的检测能力，
 * 由删除前复核与 `git check-ignore` 门禁补偿。
 */
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  opendirSync,
  readFileSync,
  readSync,
} from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { ScanBudget, directoryName, InspectionError } from './manifest.js';
import { sweepGit } from './git-run.js';
import type { SweepActivity } from './sweep-types.js';

const CLOCK_TOLERANCE_MS = 5 * 60 * 1000;
const DAY_MS = 86_400_000;
/** 单个未跟踪目录内部最多检查的条目数；超出即视为"正在使用"。 */
export const SWEEP_UNTRACKED_SCAN_BUDGET = 20_000;
/** `ScanBudget` 的上限是 200000；这里用一个显式常量表达意图。 */
const UNTRACKED_OVERFLOW = Number.MAX_SAFE_INTEGER;
/** reflog 只需要最后一行；读尾部即可，避免把长历史的整个文件读进来。 */
const REFLOG_TAIL_BYTES = 8192;

/**
 * 在**任何 Git 进程运行之前**读取的时间戳。
 *
 * 安全规则：Git 自己会刷新 index，先跑 git 再把 index mtime 当成"用户活动"是错的。
 */
export function sweepGitStampMs(gitDir: string): number {
  return ['index', 'logs/HEAD', 'HEAD']
    .map(file => sweepMtimeNoFollow(join(gitDir, file)))
    .reduce((max, value) => Math.max(max, value), 0);
}

/** 不跟随 symlink 的 mtime；不可读或不存在返回 0。 */
export function sweepMtimeNoFollow(path: string): number {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return 0;
  const mtime = stat.mtimeMs;
  return Number.isFinite(mtime) && mtime > 0 ? mtime : 0;
}

/** 最后一次 commit 的 committer time（秒 -> 毫秒）；无提交或读取失败返回 0。 */
export function sweepLastCommitMs(worktree: string, budget = new ScanBudget()): number {
  try {
    const raw = sweepGit(worktree, ['log', '-1', '--format=%ct'], budget, true).trim();
    if (!raw) return 0;
    const seconds = Number(raw);
    return Number.isSafeInteger(seconds) && seconds > 0 ? seconds * 1000 : 0;
  } catch {
    // 无提交（unborn）或 Git 读取失败：保留时间戳证据，不伪造活动时间。
    return 0;
  }
}

/**
 * 最后一次 ref 活动时间（毫秒），优先走零子进程的文件系统路径。
 *
 * 顺序：
 * 1. `.git/logs/HEAD` 最后一行的 reflog 时间戳（一次 8 KiB 尾部读）；
 * 2. HEAD 指向的 ref 不存在且没有 packed-refs -> unborn，返回 0；
 * 3. 其余情况（reflog 被禁用 / 被截断 / detached HEAD）回退 `git log`。
 */
export function sweepLastRefActivityMs(
  gitDir: string,
  worktree: string,
  budget = new ScanBudget(),
): number {
  const reflog = sweepReflogActivityMs(gitDir);
  if (reflog !== undefined) return reflog;
  if (sweepHeadKind(gitDir) === 'unborn') return 0;
  return sweepLastCommitMs(worktree, budget);
}

/**
 * 读 `.git/logs/HEAD` 最后一行的 reflog 时间戳。
 *
 * 行格式：`<old> <new> <ident> <timestamp> <tz>\t<message>`。文件缺失、为空、
 * 或最后一行解析不出合法秒数时返回 undefined（调用方回退到 git）。
 */
export function sweepReflogActivityMs(gitDir: string): number | undefined {
  const file = join(gitDir, 'logs', 'HEAD');
  let fd: number;
  try {
    // O_NONBLOCK：`.git/logs/HEAD` 被换成 FIFO 时，普通 open 会永久阻塞（cron 会挂死）。
    fd = openSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch {
    return undefined;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0) return undefined;
    const length = Math.min(stat.size, REFLOG_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    const read = readSync(fd, buffer, 0, length, stat.size - length);
    const text = buffer.subarray(0, read).toString('utf8');
    const lines = text.split('\n').filter(line => line.trim().length > 0);
    const last = lines.at(-1);
    if (!last) return undefined;
    return parseReflogTimestamp(last);
  } catch {
    return undefined;
  } finally {
    try {
      closeSync(fd);
    } catch {
      /* 已经关闭或无法关闭：不影响只读结论 */
    }
  }
}

/**
 * 严格解析一行 reflog：`<old> <new> <ident> <timestamp> <tz>\t<message>`。
 *
 * 尾部窗口可能把超长行截断，所以必须校验前两个字段是 OID、时区是 `±HHMM`。
 * 否则会把消息里的数字当成时间戳——那是"判更旧"的方向，也是最危险的方向。
 */
function parseReflogTimestamp(line: string): number | undefined {
  const tab = line.indexOf('\t');
  const head = (tab < 0 ? line : line.slice(0, tab)).trim();
  const fields = head.split(/\s+/);
  if (fields.length < 4) return undefined;
  if (!/^[0-9a-f]{40,64}$/i.test(fields[0] ?? '')) return undefined;
  if (!/^[0-9a-f]{40,64}$/i.test(fields[1] ?? '')) return undefined;
  const secondsText = fields[fields.length - 2];
  const zone = fields[fields.length - 1];
  if (!secondsText || !/^\d{1,12}$/.test(secondsText)) return undefined;
  if (!zone || !/^[+-]\d{4}$/.test(zone)) return undefined;
  const seconds = Number(secondsText);
  return Number.isSafeInteger(seconds) && seconds > 0 ? seconds * 1000 : undefined;
}

/**
 * HEAD 的可判定状态：`unborn`（指向的 ref 不存在且没有 packed-refs）、
 * `resolved`（ref 或 detached commit 存在）、`unknown`（读不到，必须回退 git）。
 *
 * linked worktree 的 refs 在 **common** 目录里，worktree 自己的 gitdir 下既没有
 * `refs/` 也没有 `packed-refs`；直接在本目录找会把它们误判成 unborn。
 */
function sweepHeadKind(gitDir: string): 'unborn' | 'resolved' | 'unknown' {
  const text = sweepReadText(join(gitDir, 'HEAD'));
  if (text === undefined) return 'unknown';
  const head = text.trim();
  if (!head) return 'unknown';
  if (!head.startsWith('ref: ')) return 'resolved';
  const ref = head.slice(5).trim();
  if (!ref.startsWith('refs/')) return 'unknown';
  const common = sweepCommonDir(gitDir);
  if (common === undefined) return 'unknown';
  if (sweepRefExists(common, ref)) return 'resolved';
  // reftable 后端不维护 refs/ 与 packed-refs：无法证明 unborn，交回 git。
  if (lstatSync(join(common, 'reftable'), { throwIfNoEntry: false })?.isDirectory())
    return 'unknown';
  return 'unborn';
}

/**
 * 共享 Git 目录：`<gitDir>/commondir` 存在则按其内容解析，否则就是 gitDir 自己。
 * 读不到或目标不存在时返回 undefined（调用方回退到 git）。
 */
function sweepCommonDir(gitDir: string): string | undefined {
  const file = join(gitDir, 'commondir');
  if (!lstatSync(file, { throwIfNoEntry: false })) return gitDir;
  const text = sweepReadText(file);
  if (text === undefined) return undefined;
  const value = text.trim();
  if (!value) return undefined;
  const candidate = isAbsolute(value) ? value : resolve(gitDir, value);
  return lstatSync(candidate, { throwIfNoEntry: false })?.isDirectory() ? candidate : undefined;
}

/** 宽松存在性判断：loose ref 或 packed-refs 里的同名条目。 */
function sweepRefExists(commonDir: string, ref: string): boolean {
  if (existsSync(join(commonDir, ref))) return true;
  const packed = sweepReadText(join(commonDir, 'packed-refs'));
  if (!packed) return false;
  const escaped = ref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^[0-9a-f]{40,64} ${escaped}$`, 'm').test(packed);
}

function sweepReadText(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

/**
 * 读取 `git status --porcelain -z` 中所有改动/未跟踪条目的最新 mtime。
 *
 * 返回 `undefined` 表示 `git status` 失败（调用方应把项目判为 `REVIEW`）；
 * 返回 `UNTRACKED_OVERFLOW` 表示有目录大到无法在预算内检查（视为正在使用）。
 */
export function sweepChangesMs(worktree: string, budget = new ScanBudget()): number | undefined {
  let raw: string;
  try {
    raw = sweepGit(
      worktree,
      ['status', '--porcelain', '-z', '--untracked-files=normal', '--ignore-submodules=none'],
      budget,
    );
  } catch {
    return undefined;
  }
  let newest = 0;
  const records = raw.split('\0').filter(Boolean);
  for (let index = 0; index < records.length; index++) {
    const record = records[index]!;
    if (record.length < 4) continue;
    const flags = record.slice(0, 2);
    let path = record.slice(3);
    // 重命名/复制会把原路径作为下一条记录。
    if (flags.includes('R') || flags.includes('C')) index++;
    let isDirectory = false;
    if (path.endsWith('/')) {
      path = path.slice(0, -1);
      isDirectory = true;
    }
    const absolute = join(worktree, path);
    const stat = lstatSync(absolute, { throwIfNoEntry: false });
    if (isDirectory) {
      const inside = sweepNewestInside(absolute);
      if (inside === UNTRACKED_OVERFLOW) return UNTRACKED_OVERFLOW;
      newest = Math.max(newest, inside);
      continue;
    }
    if (!stat) {
      // 已删除或改名离开：取最近存在的祖先目录 mtime。
      newest = Math.max(newest, sweepNearestAncestorMtime(worktree, absolute));
      continue;
    }
    newest = Math.max(newest, sweepMtimeNoFollow(absolute));
  }
  return newest;
}

/** 最近存在的祖先（不超过 `root`）的 mtime。 */
function sweepNearestAncestorMtime(root: string, path: string): number {
  let current = path;
  for (let depth = 0; depth < 64; depth++) {
    const parent = join(current, '..');
    if (parent === current || !parent.startsWith(root)) return 0;
    current = parent;
    const mtime = sweepMtimeNoFollow(current);
    if (mtime > 0) return mtime;
    if (current === root) return 0;
  }
  return 0;
}

/**
 * 未跟踪目录内最新的 mtime。
 *
 * 改文件不会碰目录 mtime，所以必须进去走。超过预算返回 `UNTRACKED_OVERFLOW`
 * （fail-closed：宁可判为"在用"而不删）。
 */
function sweepNewestInside(directory: string): number {
  let newest = sweepMtimeNoFollow(directory);
  const stack = [directory];
  let seen = 0;
  while (stack.length) {
    const current = stack.pop()!;
    let handle;
    try {
      handle = opendirSync(current, { encoding: 'buffer' as BufferEncoding });
    } catch {
      continue;
    }
    try {
      for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
        seen += 1;
        if (seen > SWEEP_UNTRACKED_SCAN_BUDGET) return UNTRACKED_OVERFLOW;
        let name: string;
        try {
          name = directoryName(entry.name);
        } catch {
          continue;
        }
        const child = join(current, name);
        newest = Math.max(newest, sweepMtimeNoFollow(child));
        if (name === '.git' || sweepHeavyDirectory(name)) continue;
        const stat = lstatSync(child, { throwIfNoEntry: false });
        if (stat?.isDirectory()) stack.push(child);
      }
    } finally {
      handle.closeSync();
    }
  }
  return newest;
}

/**
 * 遍历未跟踪目录时跳过的重目录：依赖/构建产物/版本控制元数据。
 * 它们的内部 churn 不是用户的编辑行为。
 */
function sweepHeavyDirectory(name: string): boolean {
  return SWEEP_HEAVY_NAMES.has(name);
}

const SWEEP_HEAVY_NAMES = new Set([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  'dist',
  'build',
  'target',
  '.venv',
  'venv',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  '.gradle',
  'Pods',
  '__pycache__',
]);

/**
 * 计算一个 checkout 的活动时间与闲置天数。
 *
 * `activityMs <= 0` 表示完全找不到活动证据 -> `idleDays: null`，调用方判 `REVIEW`。
 * `dirty` 检查只在调用方认为"看起来 dormant"时才执行（`git status` 昂贵）。
 */
export function sweepActivity(
  worktree: string,
  gitDir: string,
  now: number,
  options: {
    checkDirty?: boolean;
    budget?: ScanBudget;
    /**
     * 上一轮已经读到的粗判结果。传入时复用它的时间戳与 commit 时间，
     * 只补跑 `git status`——避免为同一个项目重复读 3 次 lstat 与 1 次 `git log`。
     */
    base?: { activityMs: number };
  } = {},
): SweepActivity {
  const budget = options.budget ?? new ScanBudget();
  let activity: number;
  if (options.base && options.base.activityMs > 0) {
    activity = options.base.activityMs;
  } else {
    const stamp = sweepGitStampMs(gitDir);
    const commit = sweepLastRefActivityMs(gitDir, worktree, budget);
    activity = Math.max(stamp, commit);
  }

  if (options.checkDirty) {
    const changes = sweepChangesMs(worktree, budget);
    if (changes === undefined) {
      // git status 失败：无法证明空闲。用 null 表达"不确定"。
      return { activityMs: 0, idleDays: null, lastActivity: null };
    }
    // 未来时间戳（时钟漂移或被伪造）钳制为 now，避免把项目永久判为在用。
    const clamped = changes === UNTRACKED_OVERFLOW ? now : Math.min(changes, now);
    activity = Math.max(activity, clamped);
  }

  if (!Number.isFinite(activity) || activity <= 0)
    return { activityMs: 0, idleDays: null, lastActivity: null };

  // 容器化 CI 上文件系统 mtime 可能比进程时钟快几秒（overlayfs / 时钟源漂移），
  // 刚写出的 HEAD 就会「来自未来」，把活跃仓库误判成 clock_invalid。
  // 和 dirty 文件时间戳一样做钳制：容忍窗口内视为"就是现在"，超出窗口仍判无效。
  if (activity > now && activity - now <= CLOCK_TOLERANCE_MS) {
    activity = now;
  }
  const idleDays = sweepIdleDays(now, activity);
  return {
    activityMs: activity,
    // 时钟回拨会让 idleDays 为负；保留负值以便调用方识别 clock_invalid。
    idleDays,
    lastActivity: new Date(activity).toISOString(),
  };
}

/** 由活动时间算闲置天数（与 `sweepActivity` 同一套取整规则）。 */
export function sweepIdleDays(now: number, activityMs: number): number {
  return Math.floor((now - activityMs) / DAY_MS);
}

/** 判定是否达到闲置阈值。边界为 `>=`，与 lysosome 的语义一致。 */
export function sweepIsIdle(idleDays: number | null, thresholdMs: number): boolean {
  if (idleDays === null) return false;
  const thresholdDays = Math.ceil(thresholdMs / DAY_MS);
  return idleDays >= thresholdDays;
}

/** 时钟合理性：now 必须是安全整数，且所有已知活动时间不得在未来。 */
export function sweepClockValid(now: number, activityMs: number): boolean {
  if (!Number.isSafeInteger(now) || now < 0) return false;
  // 容忍窗口内的"未来"由 sweepActivity 钳制为 now；这里只拒绝真正荒谬的时间戳。
  if (activityMs > now + CLOCK_TOLERANCE_MS) return false;
  return true;
}

export { InspectionError };
