import { Command } from 'commander';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GwmError } from '../errors.js';
import { registerSweepCommands } from '../sweep-commands.js';
import { resolveSweepConfig } from '../sweep-config.js';
import { createSweepStateRepository } from '../sweep-state.js';
import type { SweepConfigFile } from '../sweep-types.js';
import * as systemd from '../sweep-systemd.js';
import * as launchd from '../sweep-launchd.js';

// 只替换调度器的外部操作；配置校验、命令注册、计划生成与状态写入走真实实现。
// 测试绝不注册本机定时任务，也不调用真实 clean。
vi.mock('../sweep-systemd.js', async importOriginal => {
  const original = await importOriginal<typeof import('../sweep-systemd.js')>();
  return {
    ...original,
    installSweepSystemdTimer: vi.fn(),
    uninstallSweepSystemdTimer: vi.fn(),
    verifySweepSystemdInstall: vi.fn(),
    sweepSystemdAvailable: vi.fn(),
  };
});
vi.mock('../sweep-launchd.js', async importOriginal => {
  const original = await importOriginal<typeof import('../sweep-launchd.js')>();
  return {
    ...original,
    installSweepLaunchdAgent: vi.fn(),
    uninstallSweepLaunchdAgent: vi.fn(),
    sweepLaunchdAvailable: vi.fn(),
  };
});

const roots: string[] = [];
const originalExitCode = process.exitCode;
beforeEach(() => {
  vi.mocked(systemd.verifySweepSystemdInstall).mockReturnValue({ ok: true });
  vi.mocked(systemd.uninstallSweepSystemdTimer).mockReturnValue({
    removed: false,
    serviceFile: '/test/gwm-sweep.service',
    timerFile: '/test/gwm-sweep.timer',
  });
  vi.mocked(launchd.uninstallSweepLaunchdAgent).mockReturnValue({
    removed: false,
    plistPath: '/test/dev.gwm.sweep.plist',
  });
});
afterEach(() => {
  vi.resetAllMocks();
  process.exitCode = originalExitCode;
  for (const root of roots.splice(0)) {
    if (!root.startsWith(`${realpathSync(tmpdir())}/gwm-schedule-`))
      throw new Error(`拒绝清理意外测试路径：${root}`);
    rmSync(root, { recursive: true, force: true });
  }
});

function fixture(overrides: Partial<SweepConfigFile> = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gwm-schedule-')));
  roots.push(root);
  const configFile = join(root, 'sweep.json');
  const raw = { version: 2, roots: [root], idleFor: '30d', ...overrides };
  writeFileSync(configFile, JSON.stringify(raw));
  const originalConfig = readFileSync(configFile, 'utf8');
  const state = createSweepStateRepository(join(root, 'state'));
  const initialCrontab = '0 1 * * * /usr/bin/keep-me\n';
  let currentCrontab = initialCrontab;
  const writes: string[] = [];
  const crontab = {
    read: () => currentCrontab,
    write: (text: string) => {
      writes.push(text);
      currentCrontab = text;
    },
  };
  const program = new Command().exitOverride();
  program.configureOutput({ writeOut: () => {}, writeErr: () => {} });
  const json: unknown[] = [];
  const text: string[] = [];
  const scan = vi.fn();
  registerSweepCommands(program, {
    state,
    crontab,
    scan,
    json: data => json.push(data),
    text: data => text.push(data),
    isInteractive: () => false,
  });
  const sweep = program.commands.find(command => command.name() === 'sweep')!;
  const run = (args: string[]) =>
    program.parseAsync(['node', 'gwm', 'sweep', ...args, '--config', configFile, '--json']);
  return {
    root,
    configFile,
    originalConfig,
    state,
    initialCrontab,
    writes,
    crontab,
    sweep,
    run,
    json,
    text,
    scan,
  };
}

function scheduleArgs(extra: string[] = []) {
  return ['schedule', '--backend', 'crontab', '--no-verify', ...extra];
}

describe('sweep schedule CLI', () => {
  it('非交互环境无需 --yes 或预先 enable 就能启用周期任务', async () => {
    const f = fixture();
    await f.run(scheduleArgs(['--at', '04:15']));
    expect(f.writes).toHaveLength(1);
    expect(f.crontab.read()).toContain('15 4 * * *');
    expect(f.crontab.read()).toContain('/usr/bin/keep-me');
    expect(f.crontab.read()).toContain('sweep clean --auto --json --config');
    expect(f.json).toHaveLength(1);
    expect(f.json[0]).toMatchObject({ backend: 'crontab', written: true, dryRun: false });
    expect(f.scan).not.toHaveBeenCalled();
    expect(f.state.read().schedulerInstalledAt).toBeDefined();
    expect(readFileSync(f.configFile, 'utf8')).toBe(f.originalConfig);
  });

  it.each(['systemd', 'launchd'] as const)('%s 后端无需确认，仍传递自检回调', async backend => {
    const f = fixture();
    vi.mocked(launchd.sweepLaunchdAvailable).mockReturnValue(backend === 'launchd');
    vi.mocked(systemd.sweepSystemdAvailable).mockReturnValue(backend === 'systemd');
    vi.mocked(systemd.installSweepSystemdTimer).mockImplementation(options => {
      options.verify?.();
      return {
        units: systemd.buildSweepSystemdUnits(options),
        serviceFile: '/test/gwm-sweep.service',
        timerFile: '/test/gwm-sweep.timer',
        replaced: false,
        written: !options.dryRun,
      };
    });
    vi.mocked(launchd.installSweepLaunchdAgent).mockImplementation(options => {
      options.verify?.();
      return {
        plist: launchd.buildSweepLaunchdPlist(options),
        plistPath: '/test/dev.gwm.sweep.plist',
        replaced: false,
        written: !options.dryRun,
      };
    });
    await f.run(['schedule', '--backend', backend, '--at', '04:15']);
    const install =
      backend === 'systemd' ? systemd.installSweepSystemdTimer : launchd.installSweepLaunchdAgent;
    expect(install).toHaveBeenCalledWith(
      expect.objectContaining({
        at: '04:15',
        configPath: f.configFile,
        dryRun: false,
        verify: expect.any(Function),
      }),
    );
    expect(systemd.verifySweepSystemdInstall).toHaveBeenCalledWith({
      stateRoot: f.state.root,
      configPath: f.configFile,
    });
    expect(f.writes).toEqual([]);
    expect(f.scan).not.toHaveBeenCalled();
    expect(f.state.read().schedulerInstalledAt).toBeDefined();
    expect(f.json[0]).toMatchObject({ backend, written: true, verification: { ok: true } });
    expect(readFileSync(f.configFile, 'utf8')).toBe(f.originalConfig);
  });

  it('--every 传给调度器并写进 crontab 的日期字段', async () => {
    const f = fixture();
    await f.run(scheduleArgs(['--at', '04:15', '--every', '2']));
    expect(f.crontab.read()).toContain('15 4 */2 * *');
    expect(f.crontab.read()).toContain('every 2 days at 04:15');
  });

  it('--cron 写进 crontab 并拒绝与 --at/--every 混用', async () => {
    const f = fixture();
    await f.run(scheduleArgs(['--cron', '0 3 * * 1-5']));
    expect(f.crontab.read()).toContain('0 3 * * 1-5 ');
    await expect(
      f.run(scheduleArgs(['--cron', '0 3 * * 1-5', '--at', '03:30'])),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('真实 CLI 的 schedule --dry-run 无需 --yes，且保留单份 JSON 输出', () => {
    const f = fixture({ allowUnattended: false });
    const cli = new URL('../../dev-bin/gwm-src.mjs', import.meta.url);
    const bin = join(f.root, 'bin');
    mkdirSync(bin);
    const fakeCrontab = join(bin, 'crontab');
    writeFileSync(fakeCrontab, "#!/bin/sh\nprintf '%s\\n' '0 1 * * * keep-me'\n");
    chmodSync(fakeCrontab, 0o755);
    const result = spawnSync(
      process.execPath,
      [
        fileURLToPath(cli),
        'sweep',
        'schedule',
        '--config',
        f.configFile,
        '--backend',
        'crontab',
        '--at',
        '03:30',
        '--dry-run',
        '--json',
      ],
      { cwd: f.root, encoding: 'utf8', timeout: 60_000, env: { ...process.env, PATH: bin } },
    );
    expect(result.status, result.stderr).toBe(0);
    const envelope = JSON.parse(result.stdout);
    expect(envelope.ok).toBe(true);
    expect(envelope.data).toMatchObject({ backend: 'crontab', dryRun: true, written: false });
    expect(envelope.data.entry.line).toContain('sweep clean --auto --json --config');
    expect(readFileSync(f.configFile, 'utf8')).toBe(f.originalConfig);
  });

  it('旧 allowUnattended=false 字段兼容读取，不再阻止 schedule', async () => {
    const f = fixture({ allowUnattended: false });
    await f.run(scheduleArgs());
    expect(f.crontab.read()).toContain('30 3 * * *');
    expect(readFileSync(f.configFile, 'utf8')).toBe(f.originalConfig);
  });

  it('schedule --dry-run 仅输出计划，不改配置、调度器或状态', async () => {
    const f = fixture();
    const before = f.state.read();
    await f.run(scheduleArgs(['--dry-run']));
    expect(f.writes).toEqual([]);
    expect(f.crontab.read()).toBe(f.initialCrontab);
    expect(f.state.read()).toEqual(before);
    expect(readFileSync(f.configFile, 'utf8')).toBe(f.originalConfig);
    expect(f.json[0]).toMatchObject({ written: false, dryRun: true });
    expect(systemd.verifySweepSystemdInstall).not.toHaveBeenCalled();
    expect(f.scan).not.toHaveBeenCalled();
  });

  it('重复 schedule 原地更新任务而不是追加', async () => {
    const f = fixture();
    await f.run(scheduleArgs(['--at', '03:30']));
    await f.run(scheduleArgs(['--at', '05:20']));
    expect(f.crontab.read().match(/^# gwm sweep:/gm)).toHaveLength(1);
    expect(f.crontab.read()).toContain('20 5 * * *');
    expect(f.crontab.read()).not.toContain('30 3 * * *');
    expect(f.json[1]).toMatchObject({ replaced: true });
  });

  it('schedule 仍先校验时间与配置，失败时不写入', async () => {
    const f = fixture();
    await expect(f.run(scheduleArgs(['--at', '25:00']))).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    expect(f.writes).toEqual([]);
    writeFileSync(f.configFile, JSON.stringify({ version: 2, roots: [] }));
    await expect(f.run(scheduleArgs())).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    expect(f.writes).toEqual([]);
  });

  it('保留自检，失败时恢复原有任务与状态而不是删除旧任务', async () => {
    const f = fixture();
    await f.run(scheduleArgs(['--at', '01:10']));
    const beforeCrontab = f.crontab.read();
    const beforeState = f.state.read();
    vi.mocked(systemd.verifySweepSystemdInstall).mockReturnValue({
      ok: false,
      reason: 'verify_scope_partial',
    });
    await expect(
      f.run(['schedule', '--backend', 'crontab', '--at', '03:30']),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(systemd.verifySweepSystemdInstall).toHaveBeenCalled();
    expect(f.crontab.read()).toBe(beforeCrontab);
    expect(f.state.read()).toEqual(beforeState);
    expect(readFileSync(f.configFile, 'utf8')).toBe(f.originalConfig);
  });

  it('schedule 不会开启整棵 worktree 回收', async () => {
    const f = fixture({ worktrees: { enabled: false, idleFor: '45d' } });
    await f.run(scheduleArgs());
    expect(f.crontab.read()).not.toContain('--worktrees');
    expect(readFileSync(f.configFile, 'utf8')).toBe(f.originalConfig);
  });

  it('unschedule 只删除本工具任务，重复执行幂等且不改 worktree 授权', async () => {
    const f = fixture({ worktrees: { enabled: true, idleFor: '45d' } });
    await f.run(scheduleArgs());
    await f.run(['unschedule']);
    expect(f.crontab.read()).toBe(f.initialCrontab);
    expect(f.state.read().schedulerInstalledAt).toBeUndefined();
    expect(systemd.uninstallSweepSystemdTimer).toHaveBeenCalledWith({ dryRun: false });
    expect(launchd.uninstallSweepLaunchdAgent).toHaveBeenCalledWith({ dryRun: false });
    expect(readFileSync(f.configFile, 'utf8')).toBe(f.originalConfig);
    const count = f.writes.length;
    await f.run(['unschedule']);
    expect(f.writes).toHaveLength(count);
  });

  it('unschedule --dry-run 不移除已注册任务', async () => {
    const f = fixture();
    await f.run(scheduleArgs());
    const before = f.crontab.read();
    const beforeState = f.state.read();
    const count = f.writes.length;
    await f.run(['unschedule', '--dry-run']);
    expect(f.crontab.read()).toBe(before);
    expect(f.writes).toHaveLength(count);
    expect(f.state.read()).toEqual(beforeState);
    expect(systemd.uninstallSweepSystemdTimer).toHaveBeenCalledWith({ dryRun: true });
    expect(launchd.uninstallSweepLaunchdAgent).toHaveBeenCalledWith({ dryRun: true });
  });

  it('命令面移除旧名称与重复确认开关', () => {
    const f = fixture();
    const names = f.sweep.commands.map(command => command.name());
    expect(names).toContain('schedule');
    expect(names).toContain('unschedule');
    for (const name of ['install-cron', 'uninstall-cron', 'enable', 'disable'])
      expect(names).not.toContain(name);
    const schedule = f.sweep.commands.find(command => command.name() === 'schedule')!;
    expect(schedule.options.some(option => option.long === '--yes')).toBe(false);
  });

  it('clean 不带 --yes 仍然只预览', async () => {
    const f = fixture();
    const config = resolveSweepConfig({ version: 2, roots: [f.root], artifacts: [] });
    f.scan.mockReturnValue({
      mode: 'dry-run',
      disposition: 'complete',
      projects: [],
      worktrees: { candidates: [] },
      summary: { candidates: 0, scannedProjects: 0 },
    });
    await f.run(['clean']);
    expect(f.scan).toHaveBeenCalledWith(expect.objectContaining({ roots: config.roots }));
    expect(f.state.read()).toEqual({ version: 1 });
    expect(f.writes).toEqual([]);
  });

  it('--artifact 接受自定义名并与 --tier 叠加，JSON 规则可覆盖内置', async () => {
    const f = fixture();
    f.scan.mockReturnValue({
      mode: 'dry-run',
      disposition: 'complete',
      projects: [],
      worktrees: { candidates: [] },
      summary: { candidates: 0, scannedProjects: 0 },
    });
    await f.run([
      'clean',
      '--tier',
      'regenerable',
      '--artifact',
      '.tool-cache',
      '--artifact',
      '{"name":"dist","enabled":false}',
    ]);
    expect(f.scan).toHaveBeenCalledWith(
      expect.objectContaining({
        tiers: ['regenerable'],
        artifacts: [
          { name: '.tool-cache', tier: 'regenerable', enabled: true },
          { name: 'dist', tier: 'regenerable', enabled: false },
        ],
      }),
    );
  });

  it('--clear-tiers / --clear-artifacts 能把空规则固化进运行参数', async () => {
    const f = fixture({ tiers: ['regenerable'], artifacts: ['.tool-cache'] });
    f.scan.mockReturnValue({
      mode: 'dry-run',
      disposition: 'complete',
      projects: [],
      worktrees: { candidates: [] },
      summary: { candidates: 0, scannedProjects: 0 },
    });
    await f.run(['clean', '--clear-tiers', '--clear-artifacts']);
    expect(f.scan).toHaveBeenCalledWith(expect.objectContaining({ tiers: [], artifacts: [] }));
  });

  it('移除自动运行授权不影响 worktree 的独立授权检查', async () => {
    const f = fixture({ worktrees: { enabled: false } });
    await expect(f.run(['clean', '--worktrees', '--yes'])).rejects.toMatchObject({
      code: 'CONFIRMATION_REQUIRED',
    });
    expect(f.scan).not.toHaveBeenCalled();
    expect(f.state.read()).toEqual({ version: 1 });
  });

  it('自动运行无需 allowUnattended，仍遵守失败冷却并不触发扫描', async () => {
    const f = fixture({ allowUnattended: false });
    const cooldownUntil = new Date(Date.now() + 3_600_000).toISOString();
    f.state.update(current => ({ ...current, cooldownUntil }));
    await f.run(['clean', '--auto']);
    expect(f.json[0]).toEqual({ skipped: true, reason: `cooldown_until_${cooldownUntil}` });
    expect(f.scan).not.toHaveBeenCalled();
  });

  it.each(['--yes', '--auto'])('%s 进入执行路径，不因旧授权字段 false 而变成预览', async mode => {
    const f = fixture({ allowUnattended: false, artifacts: [] });
    // 在扫描边界中断，验证确实进入执行路径；不创建回收站或执行任何删除。
    const abort = new Error('测试在执行扫描入口停止');
    f.scan.mockImplementation(() => {
      throw abort;
    });
    await expect(f.run(['clean', mode])).rejects.toBe(abort);
    expect(f.scan).toHaveBeenCalledOnce();
    expect(f.state.read().lastRun).toMatchObject({ status: 'failed', reason: abort.message });
    expect(f.writes).toEqual([]);
  });

  it('旧授权字段不进入生效配置，其他配置错误仍拒绝', () => {
    const f = fixture();
    for (const value of [true, false]) {
      const resolved = resolveSweepConfig({ version: 2, roots: [f.root], allowUnattended: value });
      expect(resolved).not.toHaveProperty('allowUnattended');
      expect(resolved.worktrees.enabled).toBe(false);
    }
    expect(() => resolveSweepConfig({ version: 2, roots: [] })).toThrow(GwmError);
  });
});
