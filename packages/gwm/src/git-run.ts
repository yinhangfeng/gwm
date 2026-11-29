import { spawnSync } from 'node:child_process';
import { TextDecoder } from 'node:util';
import { InspectionError, ScanBudget } from './manifest.js';

/**
 * 会改写 Git 目标或注入配置的环境变量。
 *
 * 扫描任意仓库时这些变量都可能把 `git` 导向另一个目录或另一份配置，从而让
 * "我检查的这个仓库"和"Git 实际操作的仓库"不是同一个。
 */
const redirects = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_CEILING_DIRECTORIES',
  'GIT_DISCOVERY_ACROSS_FILESYSTEM',
  'GIT_CONFIG',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_PARAMETERS',
];

export function rejectGitRedirects(): void {
  for (const key of Object.keys(process.env))
    if (redirects.includes(key) || /^GIT_CONFIG_(KEY|VALUE)_/.test(key))
      throw new InspectionError('git_environment_redirect', key);
}

/**
 * 扫描任意仓库时必须注入的 Git 配置覆盖。
 *
 * `core.fsmonitor` 指向一个可执行文件，`git status` 会**运行它**。sweep 的威胁
 * 模型是"扫描机器上任意 Git 仓库"——包括从 tarball/备份解压出来的、带
 * `.git/config` 的目录（`git clone` 不复制 config，但解压会）。不覆盖这个配置，
 * 等于把任意仓库的 config 当成待执行脚本，cron 每天以用户身份在 `$HOME` 下遍历。
 *
 * 同一个钩子还能伪造"干净工作区"：配合 `git update-index --fsmonitor-valid`，
 * 返回空即可让 `git status` 把已修改的 tracked 文件报成 clean，从而把正在编辑的
 * 项目判成 dormant。
 *
 * 只由 `sweepGit` 显式启用，不注入到 `rawGit`：读取 Git 配置指纹的调用方需要
 * 未改写的配置视图。
 */
export const SAFE_GIT_CONFIG: readonly string[] = [
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.untrackedCache=false',
  '-c',
  'core.pager=cat',
];

/**
 * filter 探测用的环境：把 global/system 配置指向空文件。
 *
 * 只影响这一次查询，不影响 `git status` 本身——用户自己安装的 lfs filter 仍然会
 * 在 status 里正常执行，被拒的只有"仓库自带"的 filter。
 */
const FILTER_PROBE_ENV = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };

/** 在参数前注入安全配置的 Git 调用，供扫描机器上任意仓库的路径使用。 */
export function sweepGit(
  primary: string,
  args: string[],
  budget = new ScanBudget(),
  allowNoMatch = false,
  input?: string,
): string {
  if (args[0] === 'status') {
    // status hashes tracked contents and can execute clean/process filters. Unknown
    // repository conversions are rejected before invoking them, not after cleanup.
    //
    // 探测必须看到**仓库能定义的全部** filter，同时忽略用户自己的 global/system：
    // - `--local` 不够：`include.path` 与 `.git/config.worktree`
    //   （`extensions.worktreeConfig=true`）都能定义 filter，而它们不在 local
    //   作用域里，会让不可信仓库绕过这道门禁去执行自带命令。
    // - 全作用域又不行：`git lfs install` 默认把 `filter.lfs.*` 写进 system/global，
    //   那会让装了 lfs 的机器上每个仓库都被判成"读不到 status"，sweep 静默失效。
    // 因此用全作用域查询 + 把 global/system 指向空文件：仓库自带（含 include 与
    // config.worktree）的 filter 仍然命中，用户级 filter 不再阻塞。
    const conversion = rawGit(
      primary,
      [...SAFE_GIT_CONFIG, 'config', '--get-regexp', '^(filter\\..*|core\\.attributesfile)$'],
      budget,
      true,
      undefined,
      FILTER_PROBE_ENV,
    );
    if (conversion.trim()) throw new InspectionError('git_filter_unverifiable');
  }
  return rawGit(primary, [...SAFE_GIT_CONFIG, ...args], budget, allowNoMatch, input);
}

/** Dedicated raw bounded subprocess; never trim NUL data or swallow Git failure. */
export function rawGit(
  primary: string,
  args: string[],
  budget = new ScanBudget(),
  allowNoMatch = false,
  input?: string,
  env?: Record<string, string>,
): string {
  rejectGitRedirects();
  budget.check();
  const proc = spawnSync('git', args, {
    cwd: primary,
    input,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', ...env },
    timeout: budget.remainingMs(),
    maxBuffer: 64 * 1024 * 1024,
  });
  budget.check();
  if (
    allowNoMatch &&
    !proc.error &&
    proc.status === 1 &&
    proc.stdout.length === 0 &&
    proc.stderr.length === 0
  )
    return '';
  if (proc.error || proc.status !== 0)
    throw new InspectionError(
      (proc.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT'
        ? 'time_limit'
        : 'git_failed',
      proc.error?.message ?? proc.stderr?.toString() ?? 'Git failed',
    );
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(proc.stdout);
  } catch {
    throw new InspectionError('git_output_unverifiable');
  }
}
