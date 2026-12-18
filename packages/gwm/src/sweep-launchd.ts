/**
 * `gwm sweep` 的 launchd 调度（macOS）。
 *
 * 与 Linux 的 systemd timer 结构对称：同样生成一个完全自描述的调度单元，
 * 同样在安装后自检、失败回滚。差异只在格式与生命周期命令：
 *
 * | | systemd | launchd |
 * | --- | --- | --- |
 * | 单元 | `.service` + `.timer` | 单个 `.plist` |
 * | 位置 | `~/.config/systemd/user/` | `~/Library/LaunchAgents/` |
 * | 加载 | `systemctl --user enable --now` | `launchctl bootstrap gui/<uid>` |
 * | 卸载 | `systemctl --user disable --now` | `launchctl bootout gui/<uid>` |
 * | 补跑 | `Persistent=true` | 无等价物（见下） |
 * | 输出 | `StandardOutput=append:` | `StandardOutPath` |
 *
 * **补跑**：launchd 没有 systemd 的 `Persistent=true`。`StartCalendarInterval`
 * 只在机器醒着且到点时触发；休眠错过的那次不会补。因此 macOS 上额外用
 * `RunAtLoad` 在登录时跑一次，配合 `sweep` 自身的失败冷却与 `minInterval`
 * 语义，避免重复删除。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { GwmError } from './errors.js';
import {
  assertSchedulerSafe,
  resolveGwmBinary,
  resolveSweepSchedule,
  sweepCronPath,
} from './sweep-cron.js';

/** launchd 标签：反向域名，与可执行文件名一致，便于 `launchctl list | grep gwm`。 */
export const SWEEP_LAUNCHD_LABEL = 'dev.gwm.sweep';

/** `~/Library/LaunchAgents`。 */
export function sweepLaunchdDir(): string {
  return join(homedir(), 'Library', 'LaunchAgents');
}

export function sweepLaunchdPlistPath(): string {
  return join(sweepLaunchdDir(), `${SWEEP_LAUNCHD_LABEL}.plist`);
}

/** launchd 只在 macOS 上可用。 */
export function sweepLaunchdAvailable(platform = process.platform): boolean {
  return platform === 'darwin';
}

/** plist 字符串转义：XML 文本节点。 */
function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * 生成 LaunchAgent plist。
 *
 * `ProgramArguments` 逐项列出，不经过 shell：这样含空格的路径不会被词法拆分，
 * 也不需要处理引号转义。`EnvironmentVariables` 显式写死 `HOME`/`PATH`/`LANG`，
 * 与 systemd 后端保持同样的"完全自描述"约束。
 */
export function buildSweepLaunchdPlist(options: {
  at?: string;
  /** 每 N 天执行一次；默认 1（每日）。 */
  every?: number;
  /** 5 段 cron 表达式；与 `at`/`every` 互斥。 */
  cron?: string;
  home: string;
  stateRoot: string;
  configPath: string;
  extraArgs?: readonly string[];
  label?: string;
}): string {
  const schedule = resolveSweepSchedule({
    at: options.at,
    every: options.every,
    cron: options.cron,
  });
  // 换行会让 plist 的 `<string>` 非法，launchd 直接拒绝加载。
  for (const [field, value] of [
    ['home', options.home],
    ['stateRoot', options.stateRoot],
    ['configPath', options.configPath],
  ] as const)
    assertSchedulerSafe(value, field);
  const label = options.label ?? SWEEP_LAUNCHD_LABEL;
  const gwm = resolveGwmBinary();
  const path = sweepCronPath(gwm.binDir);
  const log = join(options.stateRoot, 'cron.log');

  const args = [
    ...gwm.command,
    'sweep',
    'clean',
    '--auto',
    '--json',
    '--config',
    options.configPath,
    ...(options.extraArgs ?? []),
  ];

  const entries = schedule.launchd;
  const singleDaily =
    entries.length === 1 && entries[0]!.day === undefined && entries[0]!.weekday === undefined;
  const calendarLines = singleDaily
    ? [
        '  <key>StartCalendarInterval</key>',
        '  <dict>',
        `    <key>Hour</key><integer>${entries[0]!.hour}</integer>`,
        `    <key>Minute</key><integer>${entries[0]!.minute}</integer>`,
        '  </dict>',
      ]
    : [
        '  <key>StartCalendarInterval</key>',
        '  <array>',
        ...entries.flatMap(entry => [
          '    <dict>',
          ...(entry.day !== undefined
            ? [`      <key>Day</key><integer>${entry.day}</integer>`]
            : []),
          ...(entry.weekday !== undefined
            ? [`      <key>Weekday</key><integer>${entry.weekday}</integer>`]
            : []),
          `      <key>Hour</key><integer>${entry.hour}</integer>`,
          `      <key>Minute</key><integer>${entry.minute}</integer>`,
          '    </dict>',
        ]),
        '  </array>',
      ];

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${escapeXml(label)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...args.map(arg => `    <string>${escapeXml(arg)}</string>`),
    '  </array>',
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    `    <key>HOME</key><string>${escapeXml(options.home)}</string>`,
    `    <key>PATH</key><string>${escapeXml(path)}</string>`,
    '    <key>LANG</key><string>C.UTF-8</string>',
    '    <key>LC_ALL</key><string>C.UTF-8</string>',
    '  </dict>',
    ...calendarLines,
    // 登录时跑一次：launchd 没有 systemd 的 Persistent=true，休眠错过的运行不会补，
    // 这是最接近的替代。重复执行由 sweep 自身的冷却与状态判定兜住。
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>StandardOutPath</key>',
    `  <string>${escapeXml(log)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${escapeXml(log)}</string>`,
    '  <key>ProcessType</key>',
    '  <string>Background</string>',
    // 磁盘扫描是 I/O 密集但优先级低的任务；让系统知道不要为它拉起前台性能状态。
    '  <key>LowPriorityIO</key>',
    '  <true/>',
    '  <key>Nice</key>',
    '  <integer>10</integer>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

function launchctl(args: readonly string[]): { ok: boolean; output: string } {
  try {
    const output = execFileSync('launchctl', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, output: output.trim() };
  } catch (error) {
    const stderr = (error as { stderr?: unknown }).stderr;
    const stdout = (error as { stdout?: unknown }).stdout;
    return {
      ok: false,
      output:
        typeof stderr === 'string' && stderr.trim()
          ? stderr.trim()
          : typeof stdout === 'string'
            ? stdout.trim()
            : error instanceof Error
              ? error.message
              : String(error),
    };
  }
}

/** 当前用户的 launchd 域：`gui/<uid>`。 */
function launchdDomain(): string {
  return `gui/${userInfo().uid}`;
}

export interface SweepLaunchdStatus {
  available: boolean;
  plistPath: string;
  installed: boolean;
  /** `launchctl print` 是否报告该 job 已加载。 */
  loaded?: boolean;
  /** launchd 报告的 PID；未运行时为 undefined。 */
  pid?: number;
  /** 上次退出码；从未运行时为 undefined。 */
  lastExitStatus?: number;
}

export function readSweepLaunchdStatus(): SweepLaunchdStatus {
  const available = sweepLaunchdAvailable();
  const plistPath = sweepLaunchdPlistPath();
  const installed = existsSync(plistPath);
  if (!installed) return { available, plistPath, installed };
  const status: SweepLaunchdStatus = { available, plistPath, installed };
  const printed = launchctl(['print', `${launchdDomain()}/${SWEEP_LAUNCHD_LABEL}`]);
  if (!printed.ok) {
    status.loaded = false;
    return status;
  }
  status.loaded = true;
  const pid = /^\s*pid = (\d+)$/m.exec(printed.output);
  if (pid) status.pid = Number(pid[1]);
  const exit = /^\s*last exit code = (-?\d+)$/m.exec(printed.output);
  if (exit) status.lastExitStatus = Number(exit[1]);
  return status;
}

export interface SweepLaunchdInstallResult {
  plist: string;
  plistPath: string;
  replaced: boolean;
  written: boolean;
  status?: SweepLaunchdStatus;
}

/**
 * 安装并加载 LaunchAgent。
 *
 * 顺序：写 plist -> `bootout`（若已加载）-> `bootstrap` -> 回读状态。
 * 失败时恢复安装前的 plist 并重新加载，与 systemd 后端的回滚语义一致。
 *
 * `verify` 回调在加载成功后执行；返回失败会触发回滚。
 */
export function installSweepLaunchdAgent(options: {
  at?: string;
  every?: number;
  cron?: string;
  home: string;
  stateRoot: string;
  configPath: string;
  extraArgs?: readonly string[];
  dryRun?: boolean;
  verify?: () => { ok: boolean; reason?: string; detail?: string };
}): SweepLaunchdInstallResult {
  const plist = buildSweepLaunchdPlist(options);
  const plistPath = sweepLaunchdPlistPath();
  const replaced = existsSync(plistPath);

  if (options.dryRun) return { plist, plistPath, replaced, written: false };

  if (!sweepLaunchdAvailable())
    throw new GwmError('INVALID_ARGUMENT', 'launchd 只在 macOS 上可用', {
      platform: process.platform,
    });

  const previous = replaced ? readFileSync(plistPath, 'utf8') : undefined;
  const domain = launchdDomain();
  const target = `${domain}/${SWEEP_LAUNCHD_LABEL}`;

  const rollback = () => {
    try {
      launchctl(['bootout', target]);
      if (previous === undefined) {
        if (existsSync(plistPath)) unlinkSync(plistPath);
      } else {
        writeFileSync(plistPath, previous, { mode: 0o644 });
        launchctl(['bootstrap', domain, plistPath]);
      }
    } catch {
      // 回滚失败不应掩盖原始错误
    }
  };

  try {
    mkdirSync(sweepLaunchdDir(), { recursive: true, mode: 0o755 });
    writeFileSync(plistPath, plist, { mode: 0o644 });
    // 已加载时先卸载：`bootstrap` 对已存在的 job 会报 EEXIST。
    if (replaced) launchctl(['bootout', target]);
    const boot = launchctl(['bootstrap', domain, plistPath]);
    if (!boot.ok)
      throw new GwmError('INVALID_ARGUMENT', 'launchctl bootstrap 失败', {
        plistPath,
        output: boot.output,
      });
    const verification = options.verify?.();
    if (verification && !verification.ok)
      throw new GwmError('INVALID_ARGUMENT', '安装后自检失败，已回滚 launchd agent', {
        verification,
        plistPath,
      });
  } catch (error) {
    rollback();
    throw error;
  }

  return { plist, plistPath, replaced, written: true, status: readSweepLaunchdStatus() };
}

/** 卸载并移除 LaunchAgent。只删本工具自己的 plist。 */
export function uninstallSweepLaunchdAgent(options: { dryRun?: boolean } = {}): {
  removed: boolean;
  plistPath: string;
} {
  const plistPath = sweepLaunchdPlistPath();
  const removed = existsSync(plistPath);
  if (!removed || options.dryRun) return { removed, plistPath };
  launchctl(['bootout', `${launchdDomain()}/${SWEEP_LAUNCHD_LABEL}`]);
  try {
    unlinkSync(plistPath);
  } catch {
    // 文件删除失败时 job 已卸载，报告 removed 仍为 true
  }
  return { removed, plistPath };
}
