import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GwmError } from './errors.js';

export interface SkillInstallPlan {
  args: string[];
  command: 'npx';
  skillDir: string;
  scope: 'user' | 'project';
  scopeSource: 'explicit' | 'passthrough' | 'compatibility-default';
  agent: string;
}

export interface SkillInstallResult {
  command: string[];
  dryRun: boolean;
  exitCode: number;
  skillDir: string;
  scope: 'user' | 'project';
  scopeSource: 'explicit' | 'passthrough' | 'compatibility-default';
  agent: string;
}

export interface SkillInstallOptions {
  dryRun?: boolean;
  scope?: 'user' | 'project';
  agent?: string;
  cwd?: string;
  passthroughArgs?: string[];
  runCommand?: (
    command: string,
    args: string[],
  ) => Pick<SpawnSyncReturns<Buffer>, 'error' | 'status'>;
  skillDir?: string;
  startDir?: string;
}

function hasValueOption(args: string[], names: string[]): boolean {
  return args.some((arg, index) => {
    if (names.includes(arg)) return true;
    // 支持 --agent=cursor 这类长参数写法；短参数 -a=cursor 虽少见，也按覆盖处理。
    if (names.some(name => arg.startsWith(`${name}=`))) return true;
    // 支持 -acursor 这种短参数粘连写法，避免重复追加默认 -a '*'。
    return names.includes('-a') && index >= 0 && /^-a.+/u.test(arg);
  });
}

function hasFlag(args: string[], names: string[]): boolean {
  return args.some(arg => names.includes(arg) || names.some(name => arg.startsWith(`${name}=`)));
}

function defaultArgs(passthroughArgs: string[], explicitScope?: 'user' | 'project'): string[] {
  const args: string[] = [];
  if (!explicitScope && !hasFlag(passthroughArgs, ['-g', '--global', '--project', '-p'])) {
    args.push('-g');
  }
  if (!hasValueOption(passthroughArgs, ['-a', '--agent'])) {
    args.push('-a', '*');
  }
  if (!hasFlag(passthroughArgs, ['-y', '--yes', '--no-yes'])) {
    args.push('-y');
  }
  return args;
}

export function resolveBundledSkillDir(startDir = dirname(fileURLToPath(import.meta.url))): string {
  let cursor = resolve(startDir);
  while (true) {
    const skillDir = join(cursor, 'skill');
    if (existsSync(join(skillDir, 'SKILL.md'))) return skillDir;

    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  throw new GwmError(
    'SKILL_DIR_NOT_FOUND',
    '未找到 gwm skill 目录，请确认 @vuact/gwm 包包含 skill/SKILL.md',
    {
      startDir,
    },
  );
}

export function buildSkillInstallPlan(options: SkillInstallOptions = {}): SkillInstallPlan {
  const skillDir = options.skillDir ?? resolveBundledSkillDir(options.startDir);
  const passthroughArgs = options.passthroughArgs ?? [];
  if (options.scope !== undefined && options.scope !== 'user' && options.scope !== 'project') {
    throw new GwmError('INVALID_ARGUMENT', '--scope 只能是 user 或 project');
  }
  if (
    (options.scope !== undefined || options.agent !== undefined) &&
    passthroughArgs.some(arg => /^-[^-].+/u.test(arg) && !/^-a(?:=)?.+/u.test(arg))
  ) {
    throw new GwmError(
      'INVALID_ARGUMENT',
      '显式 scope/agent 不接受含义不明确的 compact 短参数；请使用独立选项',
    );
  }
  const global = hasFlag(passthroughArgs, ['-g', '--global']);
  const project = hasFlag(passthroughArgs, ['-p', '--project']);
  if ((global && project) || (options.scope && (global || project))) {
    throw new GwmError('INVALID_ARGUMENT', '安装 scope 参数冲突');
  }
  if (
    options.agent !== undefined &&
    (!options.agent.trim() || hasValueOption(passthroughArgs, ['-a', '--agent']))
  ) {
    throw new GwmError('INVALID_ARGUMENT', '安装 agent 参数为空或冲突');
  }
  const scope = options.scope ?? (project ? 'project' : 'user');
  const scopeSource = options.scope
    ? 'explicit'
    : global || project
      ? 'passthrough'
      : 'compatibility-default';
  const forwarded = [
    ...(options.scope === 'user' ? ['-g'] : []),
    ...(options.agent ? ['-a', options.agent] : []),
    ...passthroughArgs,
  ];
  const agentIndex = passthroughArgs.findIndex(arg => arg === '-a' || arg === '--agent');
  const agent =
    options.agent ??
    (agentIndex >= 0
      ? passthroughArgs[agentIndex + 1]
      : (passthroughArgs.find(arg => arg.startsWith('--agent='))?.slice(8) ??
        passthroughArgs
          .find(arg => /^-a.+/u.test(arg))
          ?.slice(2)
          .replace(/^=/u, ''))) ??
    '*';
  return {
    command: 'npx',
    args: [
      '--yes',
      'skills',
      'add',
      skillDir,
      ...defaultArgs(forwarded, options.scope),
      ...forwarded,
    ],
    skillDir,
    scope,
    scopeSource,
    agent,
  };
}

export function installBundledSkill(options: SkillInstallOptions = {}): SkillInstallResult {
  const plan = buildSkillInstallPlan(options);
  const command = [plan.command, ...plan.args];
  const metadata = { scope: plan.scope, scopeSource: plan.scopeSource, agent: plan.agent };
  if (options.dryRun) {
    return { command, dryRun: true, exitCode: 0, skillDir: plan.skillDir, ...metadata };
  }

  const runCommand =
    options.runCommand ??
    ((cmd: string, args: string[]) => {
      const result = spawnSync(cmd, args, { stdio: 'pipe', cwd: options.cwd });
      if (result.stdout?.length) process.stderr.write(result.stdout);
      if (result.stderr?.length) process.stderr.write(result.stderr);
      return result;
    });
  const result = runCommand(plan.command, plan.args);
  if (result.error) {
    throw new GwmError('SKILL_INSTALL_FAILED', 'npx skills add 执行失败', {
      command,
      cause: result.error.message,
    });
  }
  const exitCode = result.status ?? 1;
  if (exitCode !== 0) {
    throw new GwmError('SKILL_INSTALL_FAILED', 'npx skills add 执行失败', {
      command,
      exitCode,
    });
  }
  return { command, dryRun: false, exitCode, skillDir: plan.skillDir, ...metadata };
}
