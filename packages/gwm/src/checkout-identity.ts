import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { GwmError } from './errors.js';
import { git } from './git.js';
import { canonicalPath } from './operation-lock.js';
import type { CheckoutKind, WorktreeEncoding } from './types.js';

export interface CheckoutIdentity {
  path: string;
  kind: Exclude<CheckoutKind, 'primary'>;
  name: string;
  gitDir: string;
  token: string;
}

export function commonGitDirectory(checkout: string): string {
  return canonicalPath(
    resolve(checkout, git(['rev-parse', '--git-common-dir'], { cwd: checkout }).stdout.trim()),
  );
}

function identityDirectory(primary: string): string {
  return join(commonGitDirectory(primary), 'gwm', 'checkouts');
}

function identityFile(primary: string, path: string): string {
  const hash = createHash('sha256').update(canonicalPath(path)).digest('hex');
  return join(identityDirectory(primary), `${hash}.json`);
}

/** 单条身份元数据；identity 缺失表示文件不可解析。 */
export interface CheckoutIdentityEntry {
  file: string;
  identity?: CheckoutIdentity;
}

function parseIdentityFile(file: string): CheckoutIdentity | undefined {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8')) as Partial<CheckoutIdentity>;
    if (
      typeof value.path !== 'string' ||
      !['branch', 'slot'].includes(value.kind as string) ||
      typeof value.name !== 'string' ||
      typeof value.gitDir !== 'string' ||
      typeof value.token !== 'string'
    )
      return undefined;
    return value as CheckoutIdentity;
  } catch {
    return undefined;
  }
}

/** 扫描已登记的身份元数据，供孤儿回收判定：worktree 已被 Git 删除后条目仍会留在这里。 */
export function scanCheckoutIdentities(primary: string): CheckoutIdentityEntry[] {
  const directory = identityDirectory(primary);
  if (!existsSync(directory)) return [];
  return readdirSync(directory)
    .filter(name => name.endsWith('.json'))
    .sort()
    .map(name => ({
      file: join(directory, name),
      identity: parseIdentityFile(join(directory, name)),
    }));
}

export function readCheckoutIdentity(primary: string, path: string): CheckoutIdentity | undefined {
  const file = identityFile(primary, path);
  if (!existsSync(file)) return undefined;
  try {
    const value = JSON.parse(readFileSync(file, 'utf8')) as CheckoutIdentity;
    if (
      value.path !== canonicalPath(path) ||
      !['branch', 'slot'].includes(value.kind) ||
      typeof value.name !== 'string' ||
      typeof value.gitDir !== 'string' ||
      typeof value.token !== 'string'
    )
      throw new Error('invalid metadata');
    return value;
  } catch {
    throw new GwmError('PATH_COLLISION', 'checkout 身份元数据无法验证', { path, file });
  }
}

/** Record creation identity only; never silently adopt or migrate an existing checkout. */
export function recordCheckoutIdentity(
  primary: string,
  path: string,
  kind: CheckoutIdentity['kind'],
  name: string,
): void {
  const gitDir = canonicalPath(
    resolve(path, git(['rev-parse', '--git-dir'], { cwd: path }).stdout.trim()),
  );
  const token = randomUUID();
  writeFileSync(join(gitDir, 'gwm-checkout-id'), token, { flag: 'wx', mode: 0o600 });
  const file = identityFile(primary, path);
  mkdirSync(resolve(file, '..'), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(
      temporary,
      JSON.stringify({ path: canonicalPath(path), kind, name, gitDir, token }),
      { flag: 'wx', mode: 0o600 },
    );
    renameSync(temporary, file);
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

export function forgetCheckoutIdentity(primary: string, path: string): void {
  const file = identityFile(primary, path);
  if (existsSync(file)) unlinkSync(file);
}

/**
 * HEAD 与身份的比对策略。
 * - `exact`（默认）：branch 型必须停在 `name` 分支上，用于按名字寻址的读写操作。
 * - `allow-detached`：额外放行 detached HEAD（身份仍由元数据证明）。
 * - `allow-any`：完全不比对 HEAD，只校验 gitDir/token/kind/name；用于按路径寻址的删除。
 */
export type CheckoutHeadPolicy = 'exact' | 'allow-detached' | 'allow-any';

/** 身份校验开关。 */
export interface AssertCheckoutIdentityOptions {
  /** HEAD 比对策略，默认 exact。 */
  head?: CheckoutHeadPolicy;
}

/**
 * Registration, actual branch, kind/name, and creation token must agree before mutation.
 * `head` 只放宽「HEAD 现在停在哪个分支」这一维；gitDir/token/kind/name 永远必须一致。
 */
export function assertCheckoutIdentity(
  primary: string,
  path: string,
  kind: CheckoutIdentity['kind'],
  name: string,
  encoding: WorktreeEncoding = 'legacy',
  options: AssertCheckoutIdentityOptions = {},
): void {
  const identity = readCheckoutIdentity(primary, path);
  const actual = git(['symbolic-ref', '--quiet', '--short', 'HEAD'], {
    cwd: path,
    allowFail: true,
  }).stdout.trim();
  const gitDir = canonicalPath(
    resolve(path, git(['rev-parse', '--git-dir'], { cwd: path }).stdout.trim()),
  );
  const common = commonGitDirectory(path);
  if (common !== commonGitDirectory(primary) || gitDir === common) {
    throw new GwmError('PATH_COLLISION', '目标不是此仓库的 linked checkout', { path });
  }
  if (identity) {
    const tokenFile = join(gitDir, 'gwm-checkout-id');
    if (
      identity.kind !== kind ||
      identity.name !== name ||
      identity.gitDir !== gitDir ||
      !existsSync(tokenFile) ||
      readFileSync(tokenFile, 'utf8') !== identity.token
    ) {
      throw new GwmError('PATH_COLLISION', 'checkout 类型、原始名称或创建身份与请求不一致', {
        path,
        kind,
        name,
        identity,
      });
    }
  } else if (kind === 'slot' || (encoding === 'legacy' && name.startsWith('@'))) {
    throw new GwmError(
      'PATH_COLLISION',
      'legacy checkout 无元数据，无法证明 branch/slot 类型；拒绝猜测接管',
      { path, kind, name },
    );
  }
  const policy = options.head ?? 'exact';
  const headMatches =
    actual === name || policy === 'allow-any' || (policy === 'allow-detached' && actual === '');
  if (kind === 'branch' && !headMatches) {
    throw new GwmError('BRANCH_MISMATCH', 'checkout 真实分支与请求不一致', {
      path,
      branch: name,
      currentBranch: actual || 'HEAD',
    });
  }
}

export function detachedHeadProtected(primary: string, head: string | undefined): boolean {
  if (!head || /^0+$/.test(head)) return false;
  return Boolean(
    git(['for-each-ref', '--format=%(refname)', `--contains=${head}`], {
      cwd: primary,
    }).stdout.trim(),
  );
}
