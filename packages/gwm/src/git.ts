import { AsyncLocalStorage } from 'node:async_hooks';
import { spawnSync } from 'node:child_process';
import { GwmError } from './errors.js';

const readBoundary = new AsyncLocalStorage<() => number>();
/** GC identity/activity helpers share the caller's time budget without changing ordinary Git calls. */
export function withGitReadBoundary<T>(remainingMs: () => number, action: () => T): T {
  const parent = readBoundary.getStore();
  const remaining = parent ? () => Math.min(parent(), remainingMs()) : remainingMs;
  return readBoundary.run(remaining, () => {
    remaining();
    const result = action();
    remaining();
    return result;
  });
}

/**
 * 子进程 stdout/stderr 的缓冲上限。
 *
 * `spawnSync` 默认 maxBuffer 只有 1 MiB；一旦 git 的输出超过它，Node 会以
 * `ENOBUFS` 杀掉子进程并截断 stdout。实测真实远端（如 acme/big-repo，31,877 个引用）
 * 的 `git ls-remote --symref` 输出约 2.1 MiB，`git for-each-ref`、日志类命令
 * 也可能轻松越过 1 MiB。因此这里显式放大到 64 MiB，避免把「输出太大」误报成
 * 「git 执行失败 / 权限问题」。
 */
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

/**
 * 从子进程错误中提取 errno 风格的错误码（如 ENOBUFS）。
 */
function errorCode(error: unknown): string | undefined {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return undefined;
}

/**
 * git 命令执行结果。
 */
export interface GitResult {
  status: number;
  stdout: string;
  stderr: string;
}

/**
 * git 调用错误，携带原始 stderr 与问题分类，便于上层区分处理。
 */
export class GitError extends GwmError {
  constructor(
    message: string,
    public readonly result: GitResult,
    public readonly kind: 'network' | 'permission' | 'git' | 'unknown',
    public readonly argv: string[] = [],
    cwd?: string,
  ) {
    super('GIT_FAILED', message, { argv, cwd, ...result });
    this.name = 'GitError';
  }
}

/**
 * 执行一条 git 命令。
 * @param args git 参数
 * @param options.cwd 工作目录
 * @param options.allowFail 为 true 时失败不抛错，返回结果由调用方判断
 * @param options.raw 保留 stdout 原始空白（例如 NUL 分隔文件列表），默认仍 trim
 * @param options.maxBuffer 仅供测试注入的缓冲上限；生产路径始终使用 GIT_MAX_BUFFER
 */
export function git(
  args: string[],
  options: {
    cwd?: string;
    allowFail?: boolean;
    raw?: boolean;
    /** 仅供测试触发 ENOBUFS 诊断分支，业务代码不要传。 */
    maxBuffer?: number;
  } = {},
): GitResult {
  const remaining = readBoundary.getStore();
  const proc = spawnSync('git', args, {
    cwd: options.cwd,
    encoding: 'utf8',
    maxBuffer: options.maxBuffer ?? GIT_MAX_BUFFER,
    // GC read boundary (inspection only): share the caller's budget and never refresh the index.
    ...(remaining
      ? { timeout: remaining(), env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }
      : {}),
  });
  remaining?.();

  const result: GitResult = {
    status: proc.status ?? 1,
    stdout: options.raw ? (proc.stdout ?? '') : (proc.stdout ?? '').trim(),
    stderr: (proc.stderr ?? proc.error?.message ?? '').trim(),
  };

  // ENOBUFS：输出超过 maxBuffer，子进程被 Node 终止，stdout 已被截断。
  // 这类失败必须与普通 git 失败区分，否则用户会误以为是权限/网络问题。
  // 即使调用方传了 allowFail 也照常抛错：截断的 stdout 无法被安全地当作结果使用。
  const spawnCode = errorCode(proc.error);
  const bufferOverflow = spawnCode === 'ENOBUFS';

  if (bufferOverflow) {
    throw new GitError(
      `git ${args.join(' ')} 执行失败 (output-overflow): 子进程输出超过缓冲上限` +
        `（${options.maxBuffer ?? GIT_MAX_BUFFER} 字节），stdout 已被截断；` +
        `请缩小查询范围或提高 maxBuffer`,
      result,
      'unknown',
      ['git', ...args],
      options.cwd,
    );
  }

  // In GC, allowFail is not proof of a detached HEAD: only Git's documented quiet
  // symbolic-ref no-match (exit 1, empty output, no process error) is expected.
  const detached =
    remaining &&
    !proc.error &&
    !proc.signal &&
    proc.status === 1 &&
    proc.stdout === '' &&
    proc.stderr === '' &&
    args[0] === 'symbolic-ref' &&
    args.includes('--quiet') &&
    args.at(-1) === 'HEAD';
  if (
    (remaining && (proc.error || proc.signal || (result.status !== 0 && !detached))) ||
    (result.status !== 0 && !options.allowFail)
  ) {
    const kind = proc.error ? 'unknown' : 'git';
    throw new GitError(
      `git ${args.join(' ')} 执行失败 (${kind}):\n${result.stderr || result.stdout}`,
      result,
      kind,
      ['git', ...args],
      options.cwd,
    );
  }

  return result;
}

/**
 * 探测远端默认分支（origin/HEAD 指向）。
 * 查询失败保留 Git 错误；无 symbolic HEAD 时不猜测 master。
 */
export function detectDefaultBranch(gitUrl: string): string {
  const res = git(['ls-remote', '--symref', gitUrl, 'HEAD']);
  const match = res.stdout.match(/ref:\s+refs\/heads\/(\S+)\s+HEAD/);
  if (match) return match[1];
  throw new GwmError('BRANCH_NOT_FOUND', '远端未提供可解析的默认分支；请指定 preferredBranch', {
    gitUrl,
  });
}
