/**
 * `gwm sweep` 的 crontab 管理：安装、卸载、状态查询。
 *
 * 沿用工作区 `scripts/install-sync-cron.sh` 的范式：
 * - 唯一 marker 行标识条目，重跑原地替换而不是追加；
 * - 从当前 shell 推导 `node` 与 `gwm` 的绝对路径写进 `PATH=`，因为 cron 环境
 *   够不到 nvm 的 transient runtime；
 * - 优先取 gwm 同目录的 `node`。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { GwmError } from './errors.js';

export const SWEEP_CRON_MARKER_PREFIX = '# gwm sweep:';
export const SWEEP_DEFAULT_CRON_AT = '03:30';

export interface SweepCronEntry {
  marker: string;
  line: string;
}

export interface SweepCronPlan {
  entry: SweepCronEntry;
  /** 安装后的完整 crontab 内容。 */
  crontab: string;
  /** 是否替换了已有条目。 */
  replaced: boolean;
}

/**
 * 读取当前 crontab。
 *
 * **只有"确实没有 crontab"才返回空串**；其它任何失败（权限不足、spool 不可读、
 * 二进制异常）都必须抛错。把错误当成空 crontab 会让 `schedule` 生成"只有
 * 新条目"的内容并覆盖，一次瞬时故障就清空用户全部定时任务，而 crontab 没有备份。
 */
export function readCrontab(): string {
  try {
    return execFileSync('crontab', ['-l'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    const stderr = (error as { stderr?: unknown }).stderr;
    const text = typeof stderr === 'string' ? stderr : '';
    // `crontab -l` 对"该用户没有 crontab"的固定措辞。
    if (/no crontab for/i.test(text)) return '';
    // 容器/CI 里常常没有 crontab 二进制：这就是"没有定时任务"，
    // 不能让只读的 `sweep status` 整体失败。安装时会因写失败而明确报错。
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw new GwmError('INVALID_ARGUMENT', '无法读取现有 crontab；为避免清空用户定时任务，已中止', {
      cause: error instanceof Error ? error.message : String(error),
      stderr: text.slice(0, 500),
    });
  }
}

export function writeCrontab(content: string): void {
  try {
    execFileSync('crontab', ['-'], { input: content, encoding: 'utf8' });
  } catch (error) {
    throw new GwmError('INVALID_ARGUMENT', '无法写入 crontab', {
      cause: error instanceof Error ? error.message : String(error),
    });
  }
}

/** 校验并解析 `--every`：每 N 天执行一次（1-31）。 */
export function parseEveryDays(value: unknown): number {
  const every = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(every) || every < 1 || every > 31)
    throw new GwmError('INVALID_ARGUMENT', `--every 需为 1-31 的整数天数，收到：${String(value)}`, {
      every: value,
    });
  return every;
}

/** 校验 `HH:MM` 并转换成 cron 的 `M H * * *`（或按天数步进的日字段）。 */
export function parseCronTime(value: string, every = 1): { at: string; schedule: string } {
  const match = /^([0-2][0-9]):([0-5][0-9])$/.exec(value);
  if (!match)
    throw new GwmError('INVALID_ARGUMENT', `--at 需为 HH:MM，收到：${value}`, { at: value });
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23)
    throw new GwmError('INVALID_ARGUMENT', `--at 小时超出范围：${value}`, { at: value });
  const days = parseEveryDays(every);
  const dayField = days === 1 ? '*' : `*/${days}`;
  return { at: value, schedule: `${minute} ${hour} ${dayField} * *` };
}

export interface LaunchdCalendarEntry {
  minute: number;
  hour: number;
  day?: number;
  weekday?: number;
}

export interface ResolvedSweepSchedule {
  at: string;
  cron: string;
  systemdCalendar: string;
  launchd: LaunchdCalendarEntry[];
  label: string;
}

const CRON_WEEKDAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

function cronError(expr: string, message: string, details: Record<string, unknown> = {}): never {
  throw new GwmError('INVALID_ARGUMENT', `${message}（--cron ${expr}）`, {
    cron: expr,
    ...details,
  });
}

function parseCronFixedField(
  expr: string,
  value: string,
  field: string,
  min: number,
  max: number,
): number {
  if (!/^\d+$/.test(value))
    cronError(expr, `--cron 的 ${field} 字段仅支持单个整数`, { field, value });
  const number = Number(value);
  if (number < min || number > max)
    cronError(expr, `--cron 的 ${field} 字段超出范围 ${min}-${max}`, { field, value });
  return number;
}

function parseCronNumberList(
  expr: string,
  value: string,
  field: string,
  min: number,
  max: number,
  normalize: (value: number) => number,
): number[] {
  const values = new Set<number>();
  for (const token of value.split(',')) {
    const range = /^(\d+)(?:-(\d+))?$/.exec(token);
    if (!range) cronError(expr, `--cron 的 ${field} 字段格式无效`, { field, value, token });
    const start = Number(range[1]);
    const end = range[2] === undefined ? start : Number(range[2]);
    if (start < min || end > max || start > end)
      cronError(expr, `--cron 的 ${field} 字段超出范围 ${min}-${max}`, { field, value, token });
    for (let current = start; current <= end; current++) values.add(normalize(current));
  }
  return [...values].sort((a, b) => a - b);
}

function parseCronDayOfMonth(
  expr: string,
  value: string,
): { days: number[]; step?: number; all: boolean } {
  if (value === '*') return { days: [], all: true };
  const stepMatch = /^\*\/(\d+)$/.exec(value);
  if (stepMatch) {
    const step = Number(stepMatch[1]);
    if (!Number.isInteger(step) || step < 1 || step > 31)
      cronError(expr, '--cron 的 day-of-month 步长必须在 1-31', { field: 'day-of-month', value });
    const days: number[] = [];
    for (let day = 1; day <= 31; day += step) days.push(day);
    return { days, step, all: step === 1 };
  }
  const days = parseCronNumberList(expr, value, 'day-of-month', 1, 31, day => day);
  return { days, all: days.length === 31 && days.every((day, index) => day === index + 1) };
}

function parseCronDayOfWeek(expr: string, value: string): { weekdays: number[]; all: boolean } {
  if (value === '*') return { weekdays: [], all: true };
  if (value.includes('/'))
    cronError(expr, '--cron 的 day-of-week 字段不支持步长', { field: 'day-of-week', value });
  const weekdays = parseCronNumberList(expr, value, 'day-of-week', 0, 7, day =>
    day === 7 ? 0 : day,
  );
  return { weekdays, all: weekdays.length === 7 };
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function resolveCronExpression(expr: string): ResolvedSweepSchedule {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) cronError(expr, '--cron 需要 5 段表达式（分 时 日 月 周）');
  const [minuteField, hourField, dayField, monthField, weekdayField] = fields as [
    string,
    string,
    string,
    string,
    string,
  ];
  for (const [field, value] of [
    ['minute', minuteField],
    ['hour', hourField],
    ['day-of-month', dayField],
    ['month', monthField],
    ['day-of-week', weekdayField],
  ] as const) {
    if (!/^[0-9*/,+-]+$/.test(value))
      cronError(expr, `--cron 的 ${field} 字段含不支持的字符`, { field, value });
  }
  const minute = parseCronFixedField(expr, minuteField, 'minute', 0, 59);
  const hour = parseCronFixedField(expr, hourField, 'hour', 0, 23);
  if (monthField !== '*')
    cronError(expr, '--cron 的 month 字段仅支持 *', { field: 'month', value: monthField });
  const dayOfMonth = parseCronDayOfMonth(expr, dayField);
  const dayOfWeek = parseCronDayOfWeek(expr, weekdayField);
  if (!dayOfMonth.all && !dayOfWeek.all)
    cronError(
      expr,
      '--cron 不支持同时限制 day-of-month 与 day-of-week（cron 的 OR 语义无法安全映射）',
    );
  const at = `${pad2(hour)}:${pad2(minute)}`;
  const time = `${at}:00`;
  let systemdCalendar: string;
  let launchd: LaunchdCalendarEntry[];
  if (!dayOfMonth.all) {
    const daySpec = dayOfMonth.step ? `01/${dayOfMonth.step}` : dayOfMonth.days.map(pad2).join(',');
    systemdCalendar = `*-*-${daySpec} ${time}`;
    launchd = dayOfMonth.days.map(day => ({ day, hour, minute }));
  } else if (!dayOfWeek.all) {
    const names = dayOfWeek.weekdays.map(day => CRON_WEEKDAY_NAMES[day]!).join(',');
    systemdCalendar = `${names} *-*-* ${time}`;
    launchd = dayOfWeek.weekdays.map(weekday => ({ weekday, hour, minute }));
  } else {
    systemdCalendar = `*-*-* ${time}`;
    launchd = [{ hour, minute }];
  }
  return {
    at,
    cron: fields.join(' '),
    systemdCalendar,
    launchd,
    label: `cron ${fields.join(' ')}`,
  };
}

/**
 * 解析 `--at` / `--every` 或 `--cron`，产出三个调度后端都能使用的计划。
 *
 * `--cron` 只支持有限子集：分钟/小时为单个整数、月字段必须为 `*`、日或周字段
 * 支持整数/列表/范围，日字段额外支持星号斜杠步长；不同时限制日与周（cron 的 OR 语义
 * 无法安全映射到 launchd/systemd）。
 */
export function resolveSweepSchedule(input: {
  at?: string;
  every?: number;
  cron?: string;
}): ResolvedSweepSchedule {
  if (input.cron !== undefined) {
    if (input.at !== undefined || input.every !== undefined)
      throw new GwmError('INVALID_ARGUMENT', '--cron 与 --at/--every 互斥', {
        cron: input.cron,
        at: input.at,
        every: input.every,
      });
    return resolveCronExpression(input.cron);
  }
  const every = parseEveryDays(input.every ?? 1);
  const atInput = input.at ?? SWEEP_DEFAULT_CRON_AT;
  const { at, schedule } = parseCronTime(atInput, every);
  const [hour, minute] = at.split(':').map(Number) as [number, number];
  const time = `${pad2(hour)}:${pad2(minute)}:00`;
  if (every === 1) {
    return {
      at,
      cron: schedule,
      systemdCalendar: `*-*-* ${time}`,
      launchd: [{ hour, minute }],
      label: `daily at ${at}`,
    };
  }
  const days: number[] = [];
  for (let day = 1; day <= 31; day += every) days.push(day);
  return {
    at,
    cron: schedule,
    systemdCalendar: `*-*-01/${every} ${time}`,
    launchd: days.map(day => ({ day, hour, minute })),
    label: `every ${every} days at ${at}`,
  };
}

/** 从当前 shell 推导 cron 需要的最小 PATH。 */
export function sweepCronPath(binDir: string): string {
  // 优先取 gwm 同目录的 node：调用方 PATH 里的 node 可能来自 cron 够不到的临时运行时。
  const nodeDir = existsSync(join(binDir, 'node')) ? binDir : dirname(process.execPath);
  const parts: string[] = [];
  for (const part of [binDir, nodeDir, '/usr/local/bin', '/usr/bin', '/bin']) {
    if (part && !parts.includes(part)) parts.push(part);
  }
  return parts.join(delimiter);
}

/**
 * 当前 `gwm` 可执行文件的绝对路径。
 *
 * 优先取 PATH 里的 `gwm`：全局安装时 `argv[1]` 是 `.../dist/cli.js`，直接调用它虽然
 * 能跑，但生成的条目会绕开 bin 包装层（例如 nvm 的 shim）。只有在 PATH 找不到时
 * 才回落到 `argv[1]`，并用 `node` 显式调用脚本。
 */
export function resolveGwmBinary(): { command: string[]; binDir: string } {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, 'gwm');
    if (existsSync(candidate)) {
      let resolved = candidate;
      try {
        resolved = realpathSync(candidate);
      } catch {
        // 用未解析的路径
      }
      return { command: [resolved], binDir: dir };
    }
  }
  const argv1 = process.argv[1];
  if (argv1 && existsSync(argv1)) {
    let resolved = resolve(argv1);
    try {
      resolved = realpathSync(argv1);
    } catch {
      // 用未解析的路径
    }
    // 脚本入口需要 node 显式执行；`binDir` 仍报脚本目录，便于诊断。
    return { command: [process.execPath, resolved], binDir: dirname(resolved) };
  }
  throw new GwmError('INVALID_ARGUMENT', '无法定位 gwm 可执行文件，无法生成 crontab 条目', {
    argv1,
  });
}

/**
 * 生成 cron 条目。
 *
 * 命令用绝对路径调用 gwm，并把日志追加到状态目录的 `cron.log`。
 * `--auto` 是隐藏的定时运行模式，保留失败冷却，不额外要求授权开关。
 */
/**
 * 拒绝会破坏调度器文件结构的字符。
 *
 * 换行在 crontab 里能插入一条新任务、在 systemd unit 里能伪造一条指令、在 plist
 * 里直接让 XML 非法。引号与转义都挡不住它，必须在生成之前拒绝。
 */
export function assertSchedulerSafe(value: string, field: string): void {
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if (code < 0x20 || code === 0x7f)
      throw new GwmError('INVALID_ARGUMENT', `${field} 不能包含控制字符（含换行）`, {
        field,
        value,
      });
  }
}

export function buildSweepCronEntry(options: {
  at?: string;
  /** 每 N 天执行一次；默认 1（每日）。 */
  every?: number;
  /** 5 段 cron 表达式；与 `at`/`every` 互斥。 */
  cron?: string;
  home: string;
  stateRoot: string;
  /** 显式配置文件路径：cron 的 cwd 与 HOME 都可能与交互式 shell 不同。 */
  configPath: string;
  /** 固化进条目的额外参数（tier / idle-for），不依赖运行时的配置文件默认值。 */
  extraArgs?: readonly string[];
}): SweepCronEntry {
  const schedule = resolveSweepSchedule({
    at: options.at,
    every: options.every,
    cron: options.cron,
  });
  assertSchedulerSafe(options.home, 'home');
  assertSchedulerSafe(options.stateRoot, 'stateRoot');
  assertSchedulerSafe(options.configPath, 'configPath');
  const gwm = resolveGwmBinary();
  const path = sweepCronPath(gwm.binDir);
  const log = join(options.stateRoot, 'cron.log');
  const marker = `${SWEEP_CRON_MARKER_PREFIX} reclaim idle build artifacts ${schedule.label}`;
  const invocation = gwm.command.map(quoteCron).join(' ');
  const extra = (options.extraArgs ?? []).map(quoteCron).join(' ');
  // 完全自描述：显式 HOME/PATH/LANG 与 --config，不依赖 cron 继承的任何环境变量。
  const command = [
    invocation,
    'sweep',
    'clean',
    '--auto',
    '--json',
    '--config',
    quoteCron(options.configPath),
    ...(extra ? [extra] : []),
  ].join(' ');
  // `cd` 到家目录让相对路径行为稳定；`--auto` 不会因为 cwd 不同而改变 scope。
  // `PATH` 必须引号包裹：含空格的路径（`/Users/me/Library/Application Support`）
  // 会被 cron 按空格切分。crontab 里 `%` 是"命令结束 + stdin 开始"的分隔符，
  // 必须在引号内也转义为 `\%`。
  // 行内每个值都必须过 quoteCron：crontab 的 `%` 语义与 shell 不同，
  // 用普通 quote 会让含 `%` 的路径在 `%` 处被截断成 stdin。
  const line = `${schedule.cron} cd ${quoteCron(options.home)} && HOME=${quoteCron(options.home)} PATH=${quoteCron(path)} LANG=C.UTF-8 LC_ALL=C.UTF-8 ${command} >> ${quoteCron(log)} 2>&1`;
  return { marker, line };
}

/**
 * crontab 行的引号处理。
 *
 * 与 shell 不同，crontab 会把**未被引号包裹**的 `%` 当作命令结束符，即使包在
 * 引号里也仍然生效，必须写成 `\%`。所以含 `%` 的值一律转义后再决定是否加引号。
 */
function quoteCron(value: string): string {
  const escaped = value.replace(/%/g, '\\%');
  return /^[A-Za-z0-9_./:=@+-]+$/u.test(escaped) ? escaped : `'${escaped.replace(/'/g, `'\\''`)}'`;
}

/**
 * 本工具的条目占**两行**：marker 注释行 + 紧随其后的命令行。
 *
 * 删除时必须成对删。只删 marker 会让旧命令留在 crontab 里，重装后出现两条
 * 相同任务；只按命令行子串删会误删命令行里恰好含该字样的第三方任务
 * （实测会删掉别的工具的行）。
 */
function stripSweepEntries(lines: readonly string[]): { kept: string[]; removed: boolean } {
  const kept: string[] = [];
  let removed = false;
  let skippingCommand = false;
  for (const line of lines) {
    if (line.startsWith(SWEEP_CRON_MARKER_PREFIX)) {
      removed = true;
      // 下一行（如果存在且非空）是本条目的命令行，一并丢弃。
      skippingCommand = true;
      continue;
    }
    if (skippingCommand) {
      skippingCommand = false;
      if (line.trim() !== '') continue;
    }
    kept.push(line);
  }
  return { kept, removed };
}

/** 计算安装后的 crontab：替换同 marker 的旧条目，保留其它所有行。 */
export function planInstall(current: string, entry: SweepCronEntry): SweepCronPlan {
  const { kept, removed } = stripSweepEntries(current.split('\n'));
  // 去掉尾部空行，再追加新条目。
  while (kept.length && kept[kept.length - 1] === '') kept.pop();
  kept.push(entry.marker, entry.line);
  return { entry, crontab: `${kept.join('\n')}\n`, replaced: removed };
}

/** 计算卸载后的 crontab：只删本工具的条目（marker + 命令行成对）。 */
export function planUninstall(current: string): { crontab: string; removed: boolean } {
  const { kept, removed } = stripSweepEntries(current.split('\n'));
  while (kept.length && kept[kept.length - 1] === '') kept.pop();
  return { crontab: kept.length ? `${kept.join('\n')}\n` : '', removed };
}

/** 当前 crontab 里是否已安装本工具的条目。 */
export function sweepCronInstalled(current: string): boolean {
  return current.split('\n').some(line => line.startsWith(SWEEP_CRON_MARKER_PREFIX));
}
