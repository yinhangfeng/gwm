/** Self-contained Git object bundles. Failed scratch directories are evidence, never garbage. */
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  unlinkSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { GwmError } from './errors.js';
import { sweepGit } from './git-run.js';
import { assertSafeAncestors, ScanBudget } from './manifest.js';

export const OBJECT_ARCHIVE_MAX_BYTES = 512 * 1024 * 1024;
export const OBJECT_ARCHIVE_DIR = '.gwm-objects';

export interface ObjectArchiveDigest {
  sha256: string;
  bytes: number;
}

export interface ObjectArchive {
  path: string;
  bytes: number;
  digest: ObjectArchiveDigest;
}

function invalid(message: string, path?: string): never {
  throw new GwmError('INVALID_ARGUMENT', message, path ? { path } : undefined);
}

function validOid(oid: string): void {
  if (typeof oid !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(oid))
    invalid('对象名必须是完整的 SHA-1 或 SHA-256');
}

function absent(path: string): void {
  if (!isAbsolute(path)) invalid('对象存档和 scratch 必须使用绝对路径', path);
  assertSafeAncestors(dirname(path));
  if (lstatSync(path, { throwIfNoEntry: false })) invalid('目标必须不存在；保留已有现场', path);
}

function syncDirectory(path: string): void {
  assertSafeAncestors(path);
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Read-only, bounded, no-follow hash: safe for dry-run (does not create a scratch repo). */
export function objectArchiveDigest(archive: string): ObjectArchiveDigest {
  if (!isAbsolute(archive)) invalid('对象存档必须使用绝对路径', archive);
  assertSafeAncestors(dirname(archive));
  const before = lstatSync(archive);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1)
    invalid('对象存档不是独占普通文件', archive);
  if (before.size > OBJECT_ARCHIVE_MAX_BYTES) invalid('对象存档超过体积上限', archive);
  const fd = openSync(archive, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const hash = createHash('sha256');
  let bytes = 0;
  try {
    const opened = fstatSync(fd);
    if (opened.dev !== before.dev || opened.ino !== before.ino)
      invalid('对象存档身份变化', archive);
    const buffer = Buffer.alloc(128 * 1024);
    for (let count = readSync(fd, buffer); count; count = readSync(fd, buffer)) {
      bytes += count;
      if (bytes > OBJECT_ARCHIVE_MAX_BYTES) invalid('对象存档超过体积上限', archive);
      hash.update(buffer.subarray(0, count));
    }
    const after = fstatSync(fd);
    const current = lstatSync(archive);
    if (
      current.dev !== before.dev ||
      current.ino !== before.ino ||
      after.size !== before.size ||
      after.mtimeMs !== before.mtimeMs ||
      after.ctimeMs !== before.ctimeMs ||
      bytes !== before.size
    )
      invalid('读取时对象存档发生变化', archive);
  } finally {
    closeSync(fd);
  }
  return { sha256: hash.digest('hex'), bytes };
}

export function checkObjectArchiveDigest(archive: string, expected: ObjectArchiveDigest): void {
  if (
    !expected ||
    typeof expected.sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(expected.sha256) ||
    !Number.isSafeInteger(expected.bytes) ||
    expected.bytes < 0
  )
    invalid('对象存档没有可信摘要', archive);
  const actual = objectArchiveDigest(archive);
  if (actual.sha256 !== expected.sha256 || actual.bytes !== expected.bytes)
    invalid('对象存档摘要不符，保留备份', archive);
}

/** Never invoke foreign clean/smudge/LFS filters. Unknown partial/sparse conversions fail closed. */
export function assertObjectArchiveSourceSupported(
  primary: string,
  oid: string,
  budget = new ScanBudget(),
): void {
  validOid(oid);
  assertSafeAncestors(resolve(primary));
  const unsupported = sweepGit(
    primary,
    [
      'config',
      '--get-regexp',
      '^(filter\\..*|extensions\\.partialclone|remote\\..*\\.(promisor|partialclonefilter)|core\\.(attributesfile|sparsecheckout.*)|extensions\\.worktreeconfig)$',
    ],
    budget,
    true,
  );
  if (unsupported.trim())
    invalid('filter/LFS、partial/sparse 或外部 attributes 配置尚不支持', primary);
  const common = sweepGit(
    primary,
    ['rev-parse', '--path-format=absolute', '--git-common-dir'],
    budget,
  ).trim();
  assertSafeAncestors(common);
  assertSafeAncestors(join(common, 'objects'));
  assertSafeAncestors(join(common, 'objects', 'info'));
  const objectDirectory = join(common, 'objects');
  checkScratch({ path: objectDirectory, identity: identityOf(lstatSync(objectDirectory)) }, budget);
  if (lstatSync(join(common, 'objects', 'info', 'alternates'), { throwIfNoEntry: false }))
    invalid('外部 alternate 对象库尚不支持', common);
  const tree = sweepGit(primary, ['ls-tree', '-r', '-z', oid], budget);
  if (tree.split('\0').some(entry => entry.startsWith('160000 ') || entry.endsWith('\t.lfsconfig')))
    invalid('submodule/LFS 配置尚不支持', primary);
  const infoAttributes = join(common, 'info', 'attributes');
  if (lstatSync(infoAttributes, { throwIfNoEntry: false }))
    invalid('仓库私有 attributes 尚不支持', infoAttributes);
  // `git grep` reads blobs, not the working tree, and does not execute attribute filters.
  const attributes = sweepGit(
    primary,
    [
      'grep',
      '-I',
      '-n',
      '-E',
      '-e',
      'filter([=[:space:]]|$)|working-tree-encoding',
      oid,
      '--',
      '.gitattributes',
      '**/.gitattributes',
    ],
    budget,
    true,
  );
  if (attributes.trim()) invalid('提交含有尚不支持的 filter/LFS 或编码 attributes', primary);
}

function scratchRoot(path: string): { path: string; identity: string } {
  absent(path);
  // Caller supplies an absent namespace; UUID child prevents two verifiers sharing a repo.
  const exclusive = `${path}.${randomUUID()}`;
  absent(exclusive);
  mkdirSync(exclusive, { mode: 0o700 });
  const stat = lstatSync(exclusive);
  return { path: exclusive, identity: `${stat.dev}:${stat.ino}` };
}

function checkScratch(root: { path: string; identity: string }, budget: ScanBudget): void {
  assertSafeAncestors(root.path);
  if (identityOf(lstatSync(root.path)) !== root.identity) invalid('scratch 根身份变化', root.path);
  const walk = (path: string) => {
    assertSafeAncestors(path);
    for (const name of readdirSync(path)) {
      budget.add();
      const child = join(path, name);
      const stat = lstatSync(child);
      if (stat.isSymbolicLink() || (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1)))
        invalid('scratch 含链接/未知类型，保留现场', child);
      if (stat.isDirectory()) walk(child);
    }
  };
  walk(root.path);
}
function identityOf(stat: { dev: number; ino: number }): string {
  return `${stat.dev}:${stat.ino}`;
}

/** A failed verify always retains its exclusive scratch; existing paths are never initialized/deleted. */
export function verifyObjectArchive(input: {
  archive: string;
  oid: string;
  scratch: string;
  budget?: ScanBudget;
  expectedDigest?: ObjectArchiveDigest;
}): void {
  validOid(input.oid);
  const budget = input.budget ?? new ScanBudget();
  const digest = objectArchiveDigest(input.archive);
  if (input.expectedDigest) checkObjectArchiveDigest(input.archive, input.expectedDigest);
  const scratch = scratchRoot(input.scratch);
  checkScratch(scratch, budget);
  sweepGit(
    scratch.path,
    [
      'init',
      '--bare',
      '-q',
      '--template=',
      `--object-format=${input.oid.length === 64 ? 'sha256' : 'sha1'}`,
      '.',
    ],
    budget,
  );
  checkScratch(scratch, budget);
  sweepGit(scratch.path, ['bundle', 'unbundle', input.archive], budget);
  checkScratch(scratch, budget);
  sweepGit(scratch.path, ['fsck', '--full', '--strict', '--no-reflogs', input.oid], budget);
  checkScratch(scratch, budget);
  const type = sweepGit(scratch.path, ['cat-file', '-t', input.oid], budget).trim();
  if (type !== 'commit') invalid('对象存档里找不到原提交', input.archive);
  checkObjectArchiveDigest(input.archive, digest);
  // Retain even successful scratch until batch retention purge. An inode cannot prove
  // ownership of newly inserted children, so no recursive scratch cleanup is attempted.
  const current = lstatSync(scratch.path);
  if (
    !current.isDirectory() ||
    current.isSymbolicLink() ||
    `${current.dev}:${current.ino}` !== scratch.identity
  )
    invalid('scratch 身份发生变化，保留现场', scratch.path);
}

export function createObjectArchive(input: {
  worktree: string;
  oid: string;
  destination: string;
  /** Must not exist. Failures preserve it. */
  scratch: string;
  maxBytes?: number;
  budget?: ScanBudget;
}): ObjectArchive {
  validOid(input.oid);
  const budget = input.budget ?? new ScanBudget();
  assertObjectArchiveSourceSupported(input.worktree, input.oid, budget);
  const head = sweepGit(input.worktree, ['rev-parse', 'HEAD'], budget).trim();
  if (head !== input.oid) invalid('存档前 HEAD 已漂移', input.worktree);
  absent(input.destination);
  absent(input.scratch);
  const partial = `${input.destination}.${randomUUID()}.partial`;
  absent(partial);
  sweepGit(input.worktree, ['bundle', 'create', partial, 'HEAD'], budget);
  const digest = objectArchiveDigest(partial);
  if (digest.bytes > (input.maxBytes ?? OBJECT_ARCHIVE_MAX_BYTES))
    invalid('对象存档超过体积上限，保留现场并放弃清理', partial);
  verifyObjectArchive({
    archive: partial,
    oid: input.oid,
    scratch: input.scratch,
    budget,
    expectedDigest: digest,
  });
  checkObjectArchiveDigest(partial, digest);
  const fd = openSync(partial, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  // link is no-clobber, unlike rename. Publish never replaces an concurrently created archive.
  absent(input.destination);
  linkSync(partial, input.destination);
  const published = lstatSync(input.destination);
  const temporary = lstatSync(partial);
  if (!published.isFile() || published.dev !== temporary.dev || published.ino !== temporary.ino)
    invalid('发布对象存档的身份不符', input.destination);
  assertSafeAncestors(dirname(partial));
  unlinkSync(partial);
  syncDirectory(dirname(input.destination));
  checkObjectArchiveDigest(input.destination, digest);
  return { path: input.destination, bytes: digest.bytes, digest };
}

/** Imports objects only, never refs; validate in an independent exclusive repo before mutation. */
export function importObjectArchive(input: {
  primary: string;
  archive: string;
  oid: string;
  budget?: ScanBudget;
  scratch?: string;
  expectedDigest?: ObjectArchiveDigest;
}): void {
  const budget = input.budget ?? new ScanBudget();
  validOid(input.oid);
  assertSafeAncestors(resolve(input.primary));
  const primaryHead = sweepGit(input.primary, ['rev-parse', 'HEAD'], budget).trim();
  assertObjectArchiveSourceSupported(input.primary, primaryHead, budget);
  const digest = input.expectedDigest ?? objectArchiveDigest(input.archive);
  checkObjectArchiveDigest(input.archive, digest);
  verifyObjectArchive({
    archive: input.archive,
    oid: input.oid,
    scratch: input.scratch ?? join(dirname(input.archive), `.import-${randomUUID()}`),
    budget,
    expectedDigest: digest,
  });
  checkObjectArchiveDigest(input.archive, digest);
  sweepGit(input.primary, ['bundle', 'unbundle', input.archive], budget);
  const type = sweepGit(input.primary, ['cat-file', '-t', input.oid], budget).trim();
  if (type !== 'commit') invalid('导入后仍找不到原提交', input.primary);
  assertObjectArchiveSourceSupported(input.primary, input.oid, budget);
  checkObjectArchiveDigest(input.archive, digest);
}

export function objectArchivePath(itemName: string): string {
  if (
    !itemName ||
    itemName === '.' ||
    itemName === '..' ||
    itemName.startsWith('.gwm-') ||
    /[/\\\0]/.test(itemName)
  )
    invalid('对象存档条目名不合法');
  return join(OBJECT_ARCHIVE_DIR, `${itemName}.bundle`);
}
