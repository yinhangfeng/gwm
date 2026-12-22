/**
 * `gwm sweep` 的机器级状态：运行记录、动作日志、单实例锁、失败冷却。
 *
 * 状态目录：`~/.gwm-sweep-<host hash>/`。
 * 这里的记录**只用于运行审计与冷却，从不参与删除资格判定**——资格永远现场重算，
 * 因为机器级扫描不可能为每个陌生仓库维护可信基线。
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { hostname, userInfo } from 'node:os';
import { dirname, isAbsolute, join, sep } from 'node:path';
import { GwmError } from './errors.js';
import { ensurePrivateStateDirectory, isStateObject } from './state-dir.js';
import { withOperationLock } from './operation-lock.js';

export const SWEEP_LOG_LIMIT_BYTES = 1024 * 1024;
export const SWEEP_STATE_ROOT_ENV = 'SWEEP_STATE_ROOT';
export const SWEEP_LOG_KEEP = 5;
export const SWEEP_STATE_VERSION = 1;

export interface SweepRunRecord {
  startedAt: string;
  finishedAt?: string;
  status: 'running' | 'completed' | 'partial' | 'failed' | 'skipped';
  reason?: string;
  removed?: number;
  errors?: number;
  reclaimableBytes?: number;
  projects?: number;
  candidates?: number;
}

export interface SweepState {
  version: number;
  lastRun?: SweepRunRecord;
  failureCount?: number;
  /** 冷却截止时间（ISO）；`--auto` 在此之前直接跳过。 */
  cooldownUntil?: string;
  /** 定时任务安装时间（ISO）；用于 `status` 判断"装了却从未运行"。 */
  schedulerInstalledAt?: string;
  [key: string]: unknown;
}

/** 一条动作日志：删除前 `attempt`，删除后 `done`/`skipped`/`failed`。 */
export interface SweepLogEntry {
  ts: string;
  phase: 'attempt' | 'done' | 'skipped' | 'failed';
  /** 缺省为产物回收；整棵 worktree 回收标 `remove_worktree`。 */
  action?: 'remove_worktree';
  path: string;
  branch?: string;
  remote?: { ahead: number; behind: number; tip: string; fetchedAt: string };
  outcome?: 'trashed' | 'removed' | 'skipped' | 'failed';
  reason?: string;
  size?: number;
  tier?: string;
  dev?: number;
  ino?: number;
  idleDays?: number | null;
  trashPath?: string;
  error?: string;
  actor?: string;
}

export interface SweepStateRepository {
  root: string;
  stateFile: string;
  logFile: string;
  cronLog: string;
  read(): SweepState;
  update(change: (state: SweepState) => SweepState): SweepState;
  appendLog(entry: SweepLogEntry): void;
}

/** 物理家目录：不用 `$HOME`，避免进程环境变量切换导致状态目录分裂。 */
export function sweepHome(): string {
  const user = userInfo();
  try {
    return realpathSync(user.homedir);
  } catch {
    return user.homedir;
  }
}

export function defaultSweepStateRoot(): string {
  const override = process.env[SWEEP_STATE_ROOT_ENV];
  if (override) {
    if (!isAbsolute(override))
      throw new GwmError('CONFIG_INVALID', 'SWEEP_STATE_ROOT 必须是绝对路径', {
        env: SWEEP_STATE_ROOT_ENV,
        value: override,
      });
    return override;
  }
  const hash = createHash('sha256').update(hostname()).digest('hex').slice(0, 16);
  return join(sweepHome(), `.gwm-sweep-${hash}`);
}

/**
 * 逐级确认从根到 `dir` 的每一段都不是 symlink。
 *
 * 只查叶子文件挡不住"把状态目录本身换成链接"：那会把读写重定向到任意位置。
 * 与 `state-dir.ts` 的私有目录校验同构。
 */
function assertSweepAncestors(dir: string): void {
  const absolute = realpathSync(dir);
  const parts = absolute.split(sep).filter(Boolean);
  let current: string = sep;
  for (const part of parts) {
    current = join(current, part);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat) return;
    if (stat.isSymbolicLink()) stateError(current);
  }
}

function stateError(file: string): never {
  throw new GwmError('STATE_INVALID', 'sweep 状态无法安全验证；不会覆盖，请人工检查', { file });
}

/** 只读校验状态文件：普通文件、非 symlink、单链接、属主正确、权限私有。 */
function readStateFile(file: string, uid: number): SweepState {
  // 祖先目录也必须逐级确认非 symlink：只查叶子文件挡不住"把状态目录本身换成
  // 链接"，那会把读取重定向到别处。与 `state-dir.ts` 的校验对齐。
  assertSweepAncestors(dirname(file));
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return { version: SWEEP_STATE_VERSION };
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.nlink !== 1 ||
    (uid !== -1 && stat.uid !== uid) ||
    (stat.mode & 0o077) !== 0 ||
    stat.size > 4 * 1024 * 1024
  )
    stateError(file);
  let text: string;
  try {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const opened = fstatSync(fd);
      if (opened.ino !== stat.ino || opened.dev !== stat.dev) stateError(file);
      text = readFileSync(fd, 'utf8');
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if (error instanceof GwmError) throw error;
    stateError(file);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    stateError(file);
  }
  if (!isStateObject(parsed) || parsed.version !== SWEEP_STATE_VERSION) stateError(file);
  return parsed as SweepState;
}

function writeStateFile(file: string, state: SweepState): void {
  const temporary = `${file}.${randomUUID()}.tmp`;
  let created = false;
  try {
    writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, {
      flag: 'wx',
      mode: 0o600,
    });
    created = true;
    renameSync(temporary, file);
    created = false;
  } finally {
    if (created) {
      try {
        unlinkSync(temporary);
      } catch {
        // 清理失败不掩盖原始错误
      }
    }
  }
}

/** 日志轮转：超过上限时把 `.log` 变成 `.log.1`，旧份向后顺移，只保留 KEEP 份。 */
function rotateLog(file: string): void {
  if (!existsSync(file)) return;
  let size: number;
  try {
    size = statSync(file).size;
  } catch {
    return;
  }
  if (size < SWEEP_LOG_LIMIT_BYTES) return;
  for (let index = SWEEP_LOG_KEEP - 1; index >= 1; index--) {
    const from = `${file}.${index}`;
    const to = `${file}.${index + 1}`;
    if (!existsSync(from)) continue;
    try {
      if (existsSync(to)) unlinkSync(to);
      renameSync(from, to);
    } catch {
      // 轮转是尽力而为
    }
  }
  try {
    if (existsSync(`${file}.1`)) unlinkSync(`${file}.1`);
    renameSync(file, `${file}.1`);
  } catch {
    // 轮转失败不应阻断清理
  }
}

export function createSweepStateRepository(root = defaultSweepStateRoot()): SweepStateRepository {
  const uid = userInfo().uid;
  const stateFile = join(root, 'state.json');
  const logFile = join(root, 'actions.log');
  const cronLog = join(root, 'cron.log');

  const ensure = () => {
    ensurePrivateStateDirectory(root, uid);
  };

  return {
    root,
    stateFile,
    logFile,
    cronLog,
    read() {
      if (!existsSync(root)) return { version: SWEEP_STATE_VERSION };
      return readStateFile(stateFile, uid);
    },
    update(change) {
      ensure();
      return withOperationLock(join(root, 'state'), () => {
        const current = readStateFile(stateFile, uid);
        const next = change(current);
        writeStateFile(stateFile, next);
        return next;
      });
    },
    appendLog(entry) {
      ensure();
      rotateLog(logFile);
      // 用 `O_NOFOLLOW` 打开：`appendFileSync` 会跟随 symlink，任何能在状态目录
      // 里建链接的进程都能把动作日志追加到任意文件（日志伪造/覆盖）。
      try {
        const fd = openSync(
          logFile,
          constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW,
          0o600,
        );
        try {
          writeSync(fd, `${JSON.stringify(entry)}\n`);
        } finally {
          closeSync(fd);
        }
      } catch {
        // 日志失败不能阻断已经完成的删除；状态文件仍记录汇总。
      }
    },
  };
}

/** 单实例锁：cron 与手动同时触发时，后到者应当直接退出而不是删东西。 */
export function withSweepInstanceLock<T>(root: string, action: () => T): T {
  return withOperationLock(join(root, 'instance'), action);
}

/** 冷却是否仍然有效。 */
export function sweepCooldownActive(state: SweepState, now: number): string | undefined {
  const until = state.cooldownUntil;
  if (!until) return undefined;
  const parsed = Date.parse(until);
  if (!Number.isFinite(parsed)) return 'cooldown_unparseable';
  if (parsed <= now) return undefined;
  return `cooldown_until_${until}`;
}

/** 读日志尾部若干条；`--tail` 的默认实现。 */
export function readSweepLogTail(root: string, limit: number): SweepLogEntry[] {
  const file = join(root, 'actions.log');
  if (!existsSync(file)) return [];
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const lines = text.split('\n').filter(Boolean);
  const tail = lines.slice(-Math.max(1, limit));
  const entries: SweepLogEntry[] = [];
  for (const line of tail) {
    try {
      const parsed = JSON.parse(line);
      if (isStateObject(parsed)) entries.push(parsed as unknown as SweepLogEntry);
    } catch {
      // 忽略损坏行
    }
  }
  return entries;
}
