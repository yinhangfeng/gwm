/**
 * `gwm sweep` 的 systemd user timer 管理。
 *
 * 首选 systemd 而非 crontab：`Persistent=true` 原生解决"关机/休眠错过运行"的补跑，
 * 且 `systemctl --user list-timers` 能直接回答"下次什么时候跑、上次跑没跑"。
 *
 * 单位名固定为 `gwm-sweep.service` / `gwm-sweep.timer`，不随配置路径变化：
 * 一台机器只装一个机器级 sweep 任务，多份配置没有意义，也会让状态查询歧义。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { GwmError } from './errors.js';
import {
  assertSchedulerSafe,
  parseCronTime,
  parseEveryDays,
  resolveGwmBinary,
  sweepCronPath,
} from './sweep-cron.js';

export const SWEEP_SYSTEMD_SERVICE = 'gwm-sweep.service';
export const SWEEP_SYSTEMD_TIMER = 'gwm-sweep.timer';
/** systemd 的 `%` 是指令前缀，字面量必须写成 `%%`。 */
function escapeUnitValue(value: string): string {
  return value.replace(/%/g, '%%');
}

/** 用户级 systemd 单位目录：`$XDG_CONFIG_HOME/systemd/user` 或 `~/.config/systemd/user`。 */
export function sweepSystemdUnitDir(): string {
  const xdg = process.env.XDG_CONFIG_HOME;
  const base = xdg && xdg.startsWith('/') ? xdg : join(homedir(), '.config');
  return join(base, 'systemd', 'user');
}

/**
 * 探测用户级 systemd 是否可用。
 *
 * 只看 `systemctl --user is-system-running`：返回 `running` / `degraded` 都算可用
 * （degraded 表示有别的单元失败，不影响本工具）；`offline` 或命令不存在则不可用。
 */
export function sweepSystemdAvailable(): boolean {
  try {
    const output = execFileSync('systemctl', ['--user', 'is-system-running'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return output === 'running' || output === 'degraded' || output === 'starting';
  } catch (error) {
    // `is-system-running` 在 degraded 时以非零退出但 stdout 仍是 degraded。
    const stdout = (error as { stdout?: unknown }).stdout;
    if (typeof stdout === 'string') {
      const value = stdout.trim();
      if (value === 'degraded' || value === 'running' || value === 'starting') return true;
    }
    return false;
  }
}

export interface SweepSystemdUnits {
  service: string;
  timer: string;
}

/**
 * 生成 service 与 timer 的 unit 内容。
 *
 * service 是**完全自描述**的：显式写死 `HOME`、`PATH`、`LANG` 与 `--config`，
 * 不依赖 systemd 会话继承的任何环境变量。这样"交互式 shell 能跑、定时任务跑不了"
 * 这类问题在生成阶段就被排除。
 */
export function buildSweepSystemdUnits(options: {
  at: string;
  /** 每 N 天执行一次；默认 1（每日）。 */
  every?: number;
  home: string;
  stateRoot: string;
  configPath: string;
  /** 额外传给 `clean` 的参数，例如 tier 选择。 */
  extraArgs?: readonly string[];
}): SweepSystemdUnits {
  const every = parseEveryDays(options.every ?? 1);
  const { at } = parseCronTime(options.at);
  // 换行能伪造 systemd 指令；引号挡不住，必须在生成前拒绝。
  for (const [field, value] of [
    ['home', options.home],
    ['stateRoot', options.stateRoot],
    ['configPath', options.configPath],
  ] as const)
    assertSchedulerSafe(value, field);
  const [hour, minute] = at.split(':').map(Number) as [number, number];
  const gwm = resolveGwmBinary();
  const path = sweepCronPath(gwm.binDir);
  const log = join(options.stateRoot, 'cron.log');
  const invocation = gwm.command.map(quoteUnitArg).join(' ');
  const extra = (options.extraArgs ?? []).map(quoteUnitArg).join(' ');
  const command = [
    invocation,
    'sweep',
    'clean',
    '--auto',
    '--json',
    '--config',
    quoteUnitArg(options.configPath),
    ...(extra ? [extra] : []),
  ].join(' ');

  const service = [
    '[Unit]',
    'Description=gwm sweep: reclaim idle build artifacts',
    'Documentation=man:gwm(1)',
    '',
    '[Service]',
    'Type=oneshot',
    `Environment="HOME=${escapeUnitValue(options.home)}"`,
    `Environment="PATH=${escapeUnitValue(path)}"`,
    'Environment="LANG=C.UTF-8"',
    'Environment="LC_ALL=C.UTF-8"',
    `ExecStart=${command}`,
    `StandardOutput=append:${log}`,
    `StandardError=append:${log}`,
    '',
  ].join('\n');

  const dayField = every === 1 ? '*' : `01/${every}`;
  const cadence = every === 1 ? 'daily' : `every ${every} days`;
  const timer = [
    '[Unit]',
    `Description=gwm sweep: reclaim idle build artifacts ${cadence} at ${at}`,
    '',
    '[Timer]',
    `OnCalendar=*-*-${dayField} ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00`,
    // 错过运行（关机/休眠）时在下次启动后补跑一次；systemd 记录上次触发时间，
    // 不会因为多次重启重复执行。
    'Persistent=true',
    `Unit=${SWEEP_SYSTEMD_SERVICE}`,
    '',
    '[Install]',
    'WantedBy=timers.target',
    '',
  ].join('\n');

  return { service, timer };
}

/** systemd 的 ExecStart 分词：含空格或特殊字符时用双引号包裹。 */
function quoteUnitArg(value: string): string {
  if (/^[A-Za-z0-9_./:=@%+-]+$/u.test(value)) return escapeUnitValue(value);
  return `"${escapeUnitValue(value).replace(/"/g, '\\"')}"`;
}

export interface SweepSystemdStatus {
  available: boolean;
  serviceFile: string;
  timerFile: string;
  installed: boolean;
  /** `systemctl --user is-active` 的结果；未安装时为 undefined。 */
  active?: string;
  /** 下次触发时间（ISO）；无法解析时为 undefined。 */
  nextRun?: string;
  /** 上次触发时间（ISO）。 */
  lastRun?: string;
  /** 单位文件与已加载状态不一致时为 true，提示需要 daemon-reload。 */
  stale?: boolean;
}

function systemctl(args: readonly string[]): string | undefined {
  try {
    return execFileSync('systemctl', ['--user', ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return undefined;
  }
}

/** 读取 timer 的下次/上次触发时间。 */
function timerTimestamps(): { nextRun?: string; lastRun?: string } {
  const raw = systemctl([
    'show',
    SWEEP_SYSTEMD_TIMER,
    '-p',
    'NextElapseUSecRealtime',
    '-p',
    'LastTriggerUSec',
  ]);
  if (!raw) return {};
  const result: { nextRun?: string; lastRun?: string } = {};
  for (const line of raw.split('\n')) {
    const [key, value] = line.split('=', 2) as [string, string | undefined];
    if (!value || value === 'n/a') continue;
    const match = /^([A-Za-z]{3}) (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})/.exec(value);
    if (!match) continue;
    const iso = `${match[2]}T${match[3]}`;
    if (key === 'NextElapseUSecRealtime') result.nextRun = iso;
    if (key === 'LastTriggerUSec') result.lastRun = iso;
  }
  return result;
}

export function readSweepSystemdStatus(): SweepSystemdStatus {
  const dir = sweepSystemdUnitDir();
  const serviceFile = join(dir, SWEEP_SYSTEMD_SERVICE);
  const timerFile = join(dir, SWEEP_SYSTEMD_TIMER);
  const installed = existsSync(serviceFile) && existsSync(timerFile);
  const available = sweepSystemdAvailable();
  if (!installed) return { available, serviceFile, timerFile, installed };
  const status: SweepSystemdStatus = {
    available,
    serviceFile,
    timerFile,
    installed,
    ...timerTimestamps(),
  };
  const active = systemctl(['is-active', SWEEP_SYSTEMD_TIMER]);
  if (active) status.active = active;
  // 单位文件比已加载状态新，说明写完没 daemon-reload。
  const loaded = systemctl(['show', SWEEP_SYSTEMD_TIMER, '-p', 'FragmentPath']);
  if (loaded && !loaded.endsWith(timerFile)) status.stale = true;
  return status;
}

export interface SweepSystemdInstallResult {
  units: SweepSystemdUnits;
  serviceFile: string;
  timerFile: string;
  /** 安装前是否已存在（用于报告是替换还是新建）。 */
  replaced: boolean;
  /** 是否真的写入并启用。 */
  written: boolean;
  status?: SweepSystemdStatus;
}

/**
 * 安装并启用 timer。
 *
 * 顺序：写两个 unit -> `daemon-reload` -> `enable --now` -> 回读状态。
 * 任何一步失败都**回滚**（恢复原有文件或删除新建文件并再次 reload），
 * 避免留下"timer 已 enable 但 service 内容错误"的半装状态。
 */
export function installSweepSystemdTimer(options: {
  at: string;
  every?: number;
  home: string;
  stateRoot: string;
  configPath: string;
  extraArgs?: readonly string[];
  dryRun?: boolean;
  /**
   * 安装后自检。返回失败时安装会回滚到安装前的单位文件与启用状态。
   *
   * 自检必须放在这里而不是调用方：只有这个函数知道安装前的原始内容，
   * 在外面调用 `uninstallSweepSystemdTimer()` 会把"回滚"变成"删除"，
   * 反而丢掉用户原本已经装好的定时任务。
   */
  verify?: () => { ok: boolean; reason?: string; detail?: string };
}): SweepSystemdInstallResult {
  const units = buildSweepSystemdUnits(options);
  const dir = sweepSystemdUnitDir();
  const serviceFile = join(dir, SWEEP_SYSTEMD_SERVICE);
  const timerFile = join(dir, SWEEP_SYSTEMD_TIMER);
  const replaced = existsSync(serviceFile) || existsSync(timerFile);

  if (options.dryRun) return { units, serviceFile, timerFile, replaced, written: false };

  if (!sweepSystemdAvailable())
    throw new GwmError(
      'INVALID_ARGUMENT',
      '用户级 systemd 不可用（systemctl --user 无法连接）；请改用 gwm sweep schedule --backend crontab，或启用 lingering：loginctl enable-linger <user>',
      { unitDir: dir },
    );

  const previous = {
    service: existsSync(serviceFile) ? readFileSync(serviceFile, 'utf8') : undefined,
    timer: existsSync(timerFile) ? readFileSync(timerFile, 'utf8') : undefined,
  };

  const rollback = () => {
    try {
      if (previous.service === undefined) {
        if (existsSync(serviceFile)) unlinkSync(serviceFile);
      } else writeFileSync(serviceFile, previous.service, { mode: 0o644 });
      if (previous.timer === undefined) {
        if (existsSync(timerFile)) unlinkSync(timerFile);
      } else writeFileSync(timerFile, previous.timer, { mode: 0o644 });
      systemctl(['daemon-reload']);
      if (previous.timer === undefined) systemctl(['disable', '--now', SWEEP_SYSTEMD_TIMER]);
    } catch {
      // 回滚失败不应掩盖原始错误
    }
  };

  try {
    mkdirSync(dir, { recursive: true, mode: 0o755 });
    writeFileSync(serviceFile, units.service, { mode: 0o644 });
    writeFileSync(timerFile, units.timer, { mode: 0o644 });
    if (systemctl(['daemon-reload']) === undefined)
      throw new GwmError('INVALID_ARGUMENT', 'systemd daemon-reload 失败', { unitDir: dir });
    if (systemctl(['enable', '--now', SWEEP_SYSTEMD_TIMER]) === undefined)
      throw new GwmError('INVALID_ARGUMENT', 'systemd 启用 timer 失败', {
        timer: SWEEP_SYSTEMD_TIMER,
      });
    const verification = options.verify?.();
    if (verification && !verification.ok)
      throw new GwmError('INVALID_ARGUMENT', '安装后自检失败，已回滚 systemd timer', {
        verification,
        timerFile,
        serviceFile,
      });
  } catch (error) {
    rollback();
    throw error;
  }

  return {
    units,
    serviceFile,
    timerFile,
    replaced,
    written: true,
    status: readSweepSystemdStatus(),
  };
}

/** 停用并移除 timer 与 service。只删本工具自己的单位文件。 */
export function uninstallSweepSystemdTimer(options: { dryRun?: boolean } = {}): {
  removed: boolean;
  serviceFile: string;
  timerFile: string;
} {
  const dir = sweepSystemdUnitDir();
  const serviceFile = join(dir, SWEEP_SYSTEMD_SERVICE);
  const timerFile = join(dir, SWEEP_SYSTEMD_TIMER);
  const removed = existsSync(serviceFile) || existsSync(timerFile);
  if (!removed || options.dryRun) return { removed, serviceFile, timerFile };
  systemctl(['disable', '--now', SWEEP_SYSTEMD_TIMER]);
  for (const file of [timerFile, serviceFile]) {
    try {
      if (existsSync(file)) unlinkSync(file);
    } catch {
      // 单个文件删除失败继续尝试另一个
    }
  }
  systemctl(['daemon-reload']);
  return { removed, serviceFile, timerFile };
}

/**
 * 安装后自检：用与 timer 相同的环境跑一次只读 `scan`。
 *
 * 这是唯一能证明"定时任务真的能跑"的办法。失败时调用方应回滚安装。
 * `scan` 是只读的（不写盘、不删除），因此可以安全地在安装路径上执行。
 */
export function verifySweepSystemdInstall(options: { stateRoot: string; configPath: string }): {
  ok: boolean;
  reason?: string;
  detail?: string;
} {
  const gwm = resolveGwmBinary();
  const path = sweepCronPath(gwm.binDir);
  try {
    const stdout = execFileSync(
      gwm.command[0]!,
      [...gwm.command.slice(1), 'sweep', 'scan', '--json', '--config', options.configPath],
      {
        encoding: 'utf8',
        env: {
          HOME: homedir(),
          PATH: path,
          LANG: 'C.UTF-8',
          LC_ALL: 'C.UTF-8',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 120_000,
      },
    );
    // 退出码 0 不够：`scan` 在 root 缺失或权限不足时只把整体标为 partial 并仍以 0 退出。
    // 一个装完就 partial 的定时任务等于什么都没做，必须在安装阶段拦下来。
    const envelope = JSON.parse(stdout) as {
      ok?: boolean;
      data?: { disposition?: string; skipped?: { missingRoots?: string[] } };
    };
    if (envelope.ok !== true) return { ok: false, reason: 'verify_envelope_not_ok' };
    const disposition = envelope.data?.disposition;
    if (disposition === 'partial') {
      const missing = envelope.data?.skipped?.missingRoots ?? [];
      return {
        ok: false,
        reason: 'verify_scope_partial',
        detail: missing.length
          ? `以下 root 不存在或不可访问：${missing.join(', ')}`
          : '扫描范围不完整，定时任务无法可靠工作',
      };
    }
    if (envelope.data?.skipped?.missingRoots?.length)
      return {
        ok: false,
        reason: 'verify_missing_roots',
        detail: `以下 root 不存在或不可访问：${envelope.data.skipped.missingRoots.join(', ')}`,
      };
    return { ok: true };
  } catch (error) {
    const stderr = (error as { stderr?: unknown }).stderr;
    const stdout = (error as { stdout?: unknown }).stdout;
    const detail =
      typeof stderr === 'string' && stderr.trim()
        ? stderr.trim().slice(0, 500)
        : typeof stdout === 'string' && stdout.trim()
          ? stdout.trim().slice(0, 500)
          : error instanceof Error
            ? error.message
            : String(error);
    return { ok: false, reason: 'verify_scan_failed', detail };
  }
}

/** 供 `status` 使用：cron.log 的新鲜度。 */
export function sweepLogFreshness(
  logFile: string,
  now: number,
): { exists: boolean; mtime?: string; ageMs?: number; stale: boolean } {
  if (!existsSync(logFile)) return { exists: false, stale: false };
  try {
    const stat = execFileSync('stat', ['-c', '%Y', logFile], { encoding: 'utf8' }).trim();
    const seconds = Number(stat);
    if (!Number.isSafeInteger(seconds)) return { exists: true, stale: false };
    const ageMs = now - seconds * 1000;
    return {
      exists: true,
      mtime: new Date(seconds * 1000).toISOString(),
      ageMs,
      // 超过 48h 没有新日志视为可疑：要么没触发，要么触发了但没写日志。
      stale: ageMs > 48 * 3_600_000,
    };
  } catch {
    return { exists: true, stale: false };
  }
}
