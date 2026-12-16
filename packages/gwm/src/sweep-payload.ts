import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  opendirSync,
  readlinkSync,
  readSync,
  type Stats,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { TextDecoder } from 'node:util';
import { GwmError } from './errors.js';
import { assertSafeAncestors, isWithin, mountPoints } from './manifest.js';

export interface PayloadSnapshot {
  /**
   * 1 = digest 覆盖 `{path,kind,mode,size,digest,link}`；
   * 2 = 额外覆盖 `nlink`。
   *
   * 版本必须随 digest 输入的变化一起前进：digest 是 `JSON.stringify(entries)` 的
   * 哈希，多一个字段就换一个值。0.3.2 给条目加了 `nlink` 却仍写 `version: 1`，
   * 结果**所有历史清单再也校验不过**（报「payload 与清理前快照不一致」），
   * 既清不掉也恢复不了。校验必须按快照自身的 version 选投影。
   */
  version: 1 | 2;
  rootKind: 'file' | 'directory' | 'symlink';
  entries: {
    path: string;
    kind: 'file' | 'directory' | 'symlink';
    mode: number;
    /** 硬链接数；pnpm 的 `node_modules` 几乎全是到全局 store 的硬链接。仅 version 2。 */
    nlink?: number;
    size?: number;
    digest?: string;
    link?: string;
  }[];
  digest: string;
  bytes: number;
}

const MAX_ENTRIES = 100_000;
const MAX_DEPTH = 256;
const MAX_BYTES = 64 * 1024 ** 3;
const MAX_MS = 60_000;
const DIGEST = /^[0-9a-f]{64}$/;

function invalid(message: string, path?: string): never {
  throw new GwmError('STATE_INVALID', message, { path });
}

function utf8(text: string): boolean {
  return !text.includes('\0') && Buffer.from(text, 'utf8').toString('utf8') === text;
}

function stable(a: Stats, b: Stats): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.mode === b.mode &&
    a.nlink === b.nlink &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs
  );
}

const SNAPSHOT_VERSION = 2;

function digestOf(entries: PayloadSnapshot['entries']): string {
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}

/**
 * 快照摘要是否与条目一致。
 *
 * version 2 固定覆盖 `nlink`。version 1 有两代：≤0.3.1 的条目不含 `nlink`；
 * 0.3.2–0.3.8 的条目带 `nlink` 且 digest 覆盖它（当时忘了推进 version）。
 * 因此 v1 同时接受两个投影——只认其中一种，必有一代历史清单校验不过。
 */
function snapshotDigestMatches(
  entries: PayloadSnapshot['entries'],
  version: PayloadSnapshot['version'],
  digest: string,
): boolean {
  if (version === 2) return digestOf(entries) === digest;
  const withoutNlink = entries.map(({ nlink: _nlink, ...rest }) => rest);
  return digestOf(entries) === digest || digestOf(withoutNlink) === digest;
}

/** Validate untrusted persisted snapshots before using them as integrity evidence. */
export function assertPayloadSnapshot(value: unknown): asserts value is PayloadSnapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('payload 快照格式无效');
  const snapshot = value as PayloadSnapshot;
  if (
    Object.keys(snapshot).some(
      key => !['version', 'rootKind', 'entries', 'digest', 'bytes'].includes(key),
    ) ||
    (snapshot.version !== 1 && snapshot.version !== 2) ||
    !['file', 'directory', 'symlink'].includes(snapshot.rootKind) ||
    !Array.isArray(snapshot.entries) ||
    snapshot.entries.length === 0 ||
    snapshot.entries.length > MAX_ENTRIES ||
    typeof snapshot.digest !== 'string' ||
    !DIGEST.test(snapshot.digest) ||
    !Number.isSafeInteger(snapshot.bytes) ||
    snapshot.bytes < 0 ||
    snapshot.bytes > MAX_BYTES
  )
    invalid('payload 快照字段无效');
  const paths = new Map<string, PayloadSnapshot['entries'][number]>();
  let bytes = 0;
  let previous: string | undefined;
  for (const entry of snapshot.entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry))
      invalid('payload 快照条目无效');
    if (
      Object.keys(entry).some(
        key => !['path', 'kind', 'mode', 'nlink', 'size', 'digest', 'link'].includes(key),
      ) ||
      typeof entry.path !== 'string' ||
      !utf8(entry.path) ||
      (entry.path !== '' &&
        entry.path.split('/').some(part => !part || part === '.' || part === '..')) ||
      entry.path.includes('\\') ||
      !['file', 'directory', 'symlink'].includes(entry.kind) ||
      !Number.isSafeInteger(entry.mode) ||
      entry.mode < 0 ||
      entry.mode > 0o7777 ||
      (entry.nlink !== undefined && (!Number.isSafeInteger(entry.nlink) || entry.nlink < 1)) ||
      (previous !== undefined && entry.path <= previous)
    )
      invalid('payload 快照路径或类型无效');
    if (entry.path !== '') {
      const parent = entry.path.includes('/')
        ? entry.path.slice(0, entry.path.lastIndexOf('/'))
        : '';
      if (paths.get(parent)?.kind !== 'directory') invalid('payload 快照父目录无效');
    }
    if (entry.kind === 'directory') {
      if (entry.size !== undefined || entry.digest !== undefined || entry.link !== undefined)
        invalid('payload 目录快照字段无效');
    } else {
      if (!Number.isSafeInteger(entry.size) || entry.size! < 0 || entry.size! > MAX_BYTES)
        invalid('payload 快照大小无效');
      if (entry.kind === 'file') {
        if (
          typeof entry.digest !== 'string' ||
          !DIGEST.test(entry.digest) ||
          entry.link !== undefined
        )
          invalid('payload 文件摘要无效');
        bytes += entry.size!;
      } else if (
        typeof entry.link !== 'string' ||
        !utf8(entry.link) ||
        entry.size !== Buffer.byteLength(entry.link, 'utf8') ||
        entry.digest !== undefined
      ) {
        invalid('payload 链接快照无效');
      }
    }
    paths.set(entry.path, entry);
    previous = entry.path;
  }
  if (
    snapshot.entries[0]!.path !== '' ||
    snapshot.entries[0]!.kind !== snapshot.rootKind ||
    (snapshot.rootKind !== 'directory' && snapshot.entries.length !== 1) ||
    bytes !== snapshot.bytes ||
    !snapshotDigestMatches(snapshot.entries, snapshot.version, snapshot.digest)
  )
    invalid('payload 快照摘要或根节点无效');
}

/** Bounded, streaming integrity snapshot. Only the root .git may be omitted. */
export function snapshotPayload(
  path: string,
  options: { skipRootGit?: boolean } = {},
): PayloadSnapshot {
  if (!utf8(path)) invalid('payload 路径不是有效 UTF-8', path);
  const root = resolve(path);
  assertSafeAncestors(dirname(root));
  const mounts = mountPoints();
  if (mounts.some(point => point !== root && isWithin(root, point)))
    invalid('payload 内含嵌套挂载点', root);
  const rootStat = lstatSync(root);
  const entries: PayloadSnapshot['entries'] = [];
  let bytes = 0;
  const started = performance.now();
  const check = () => {
    if (performance.now() - started >= MAX_MS) invalid('payload 校验超过时间预算', root);
    if (bytes > MAX_BYTES) invalid('payload 校验超过字节预算', root);
  };
  const visit = (current: string, relativePath: string): void => {
    check();
    if (relativePath.split('/').length > MAX_DEPTH) invalid('payload 校验超过深度预算', current);
    if (entries.length >= MAX_ENTRIES) invalid('payload 校验超过条目预算', root);
    const before = lstatSync(current);
    if (
      ![before.dev, before.ino, before.size].every(Number.isSafeInteger) ||
      ![before.mtimeMs, before.ctimeMs].every(Number.isFinite) ||
      before.ino <= 0
    )
      invalid('payload 节点身份或元数据不确定', current);
    if (before.dev !== rootStat.dev) invalid('payload 内含跨设备节点', current);
    const kind = before.isSymbolicLink()
      ? 'symlink'
      : before.isDirectory()
        ? 'directory'
        : before.isFile()
          ? 'file'
          : undefined;
    if (!kind) invalid('payload 内含不支持的节点', current);
    const entry: PayloadSnapshot['entries'][number] = {
      path: relativePath,
      kind,
      mode: before.mode & 0o7777,
      // 硬链接本身不是删除风险：同一设备内 rename 保留链接，删除只减少引用计数，
      // pnpm store 里那份不受影响。记录 nlink 让"遍历期间链接数变化"仍可被检出。
      ...(kind === 'directory' ? {} : { nlink: before.nlink }),
    };
    entries.push(entry);
    if (kind === 'file') {
      if (!Number.isSafeInteger(before.size) || before.size < 0 || before.size > MAX_BYTES - bytes)
        invalid('payload 文件超过字节预算', current);
      const fd = openSync(
        current,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const opened = fstatSync(fd);
        if (!opened.isFile() || !stable(before, opened))
          invalid('payload 文件在打开时变化', current);
        const hash = createHash('sha256');
        const buffer = Buffer.allocUnsafe(1024 * 1024);
        let count = 0;
        for (;;) {
          check();
          const read = readSync(fd, buffer, 0, buffer.length, null);
          if (read === 0) break;
          count += read;
          if (count > before.size) invalid('payload 文件在读取时增长', current);
          hash.update(buffer.subarray(0, read));
        }
        if (
          count !== before.size ||
          !stable(opened, fstatSync(fd)) ||
          !stable(before, lstatSync(current))
        )
          invalid('payload 文件在读取时变化', current);
        entry.size = count;
        entry.digest = hash.digest('hex');
        bytes += count;
      } finally {
        closeSync(fd);
      }
    } else if (kind === 'symlink') {
      const raw = readlinkSync(current, { encoding: 'buffer' });
      try {
        entry.link = new TextDecoder('utf-8', { fatal: true }).decode(raw);
      } catch {
        invalid('payload 链接不是有效 UTF-8', current);
      }
      entry.size = raw.length;
      if (!utf8(entry.link!) || !stable(before, lstatSync(current)))
        invalid('payload 链接在读取时变化', current);
    } else {
      const fd = openSync(
        current,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY,
      );
      try {
        if (!stable(before, fstatSync(fd))) invalid('payload 目录在打开时变化', current);
        const names: string[] = [];
        // Node supports buffer names; its opendir declaration omits this overload (as in manifest.ts).
        const directory = opendirSync(current, { encoding: 'buffer' as BufferEncoding });
        try {
          for (;;) {
            check();
            const child = directory.readSync();
            if (!child) break;
            if (names.length >= MAX_ENTRIES - entries.length)
              invalid('payload 目录超过条目预算', current);
            try {
              const raw = child.name as unknown;
              if (!Buffer.isBuffer(raw)) invalid('payload 文件名编码不确定', current);
              const name = new TextDecoder('utf-8', { fatal: true }).decode(raw);
              if (!utf8(name) || name.includes('/') || name.includes('\\'))
                invalid('payload 文件名无效', current);
              names.push(name);
            } catch {
              invalid('payload 文件名不是有效 UTF-8', current);
            }
          }
        } finally {
          directory.closeSync();
        }
        names.sort();
        for (const name of names) {
          if (relativePath === '' && name === '.git' && options.skipRootGit) continue;
          if (!stable(before, lstatSync(current))) invalid('payload 目录在遍历时变化', current);
          visit(join(current, name), relativePath ? `${relativePath}/${name}` : name);
        }
        if (!stable(before, fstatSync(fd)) || !stable(before, lstatSync(current)))
          invalid('payload 目录在遍历时变化', current);
      } finally {
        closeSync(fd);
      }
    }
  };
  visit(root, '');
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const snapshot: PayloadSnapshot = {
    version: SNAPSHOT_VERSION,
    rootKind: entries[0]!.kind,
    entries,
    digest: digestOf(entries),
    bytes,
  };
  assertPayloadSnapshot(snapshot);
  return snapshot;
}

export function verifyPayloadSnapshot(
  path: string,
  snapshot: PayloadSnapshot,
  options: { skipRootGit?: boolean } = {},
): void {
  assertPayloadSnapshot(snapshot);
  const actual = snapshotPayload(path, options);
  if (
    !snapshotDigestMatches(actual.entries, snapshot.version, snapshot.digest) ||
    actual.bytes !== snapshot.bytes ||
    actual.rootKind !== snapshot.rootKind
  )
    invalid('payload 与清理前快照不一致', path);
}

/**
 * 粗粒度 payload 证据：只保留结构摘要、条目数与字节数，不保存每个文件的路径和哈希。
 *
 * 依赖目录（pnpm/npm 的 `node_modules`）动辄数十万条目、数 GiB，且几乎全是到全局
 * store 的硬链接。逐文件快照会让回收站清单膨胀到几百 MB，逐文件哈希也会让单次清理
 * 多花几分钟。产物本身可再生成，因此对产物只保留"结构没有被截断或替换"的证据：
 * 摘要覆盖每个条目的路径、类型、权限与大小，而同一设备内的 rename 不改变这些字段，
 * 所以移动前后可以直接比对。
 *
 * worktree 仍然用完整快照：它承载不可再生成的工作内容。
 */
export interface CoarsePayloadSnapshot {
  version: 2;
  rootKind: 'file' | 'directory' | 'symlink';
  entryCount: number;
  bytes: number;
  digest: string;
}

export type PayloadEvidence = PayloadSnapshot | CoarsePayloadSnapshot;

const MAX_COARSE_ENTRIES = 4_000_000;
const MAX_COARSE_MS = 300_000;

export function isCoarsePayload(value: unknown): value is CoarsePayloadSnapshot {
  // 完整快照与粗粒度证据都用 version 2（前者多带 `nlink`，后者改结构），
  // 所以必须按形状区分：粗粒度有 `entryCount`、没有逐条目 `entries`。
  if (!value || typeof value !== 'object') return false;
  const candidate = value as { version?: unknown; entries?: unknown; entryCount?: unknown };
  return (
    candidate.version === 2 &&
    !Array.isArray(candidate.entries) &&
    typeof candidate.entryCount === 'number'
  );
}

export function assertCoarsePayloadSnapshot(
  value: unknown,
): asserts value is CoarsePayloadSnapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('payload 证据格式无效');
  const snapshot = value as CoarsePayloadSnapshot;
  if (
    Object.keys(snapshot).some(
      key => !['version', 'rootKind', 'entryCount', 'bytes', 'digest'].includes(key),
    ) ||
    snapshot.version !== 2 ||
    !['file', 'directory', 'symlink'].includes(snapshot.rootKind) ||
    !Number.isSafeInteger(snapshot.entryCount) ||
    snapshot.entryCount < 1 ||
    !Number.isSafeInteger(snapshot.bytes) ||
    snapshot.bytes < 0 ||
    typeof snapshot.digest !== 'string' ||
    !DIGEST.test(snapshot.digest)
  )
    invalid('payload 证据字段无效');
}

/** 任一种 payload 证据都要先过各自的严格校验，再当作完整性依据。 */
export function assertPayloadEvidence(value: unknown): asserts value is PayloadEvidence {
  if (isCoarsePayload(value)) assertCoarsePayloadSnapshot(value);
  else assertPayloadSnapshot(value);
}

/**
 * 结构摘要：逐条编码 (类型, 相对路径, 权限, 大小)。排序保证同一棵树总是得到同一摘要。
 * 不读文件内容，因此对硬链接与超大目录同样适用。
 */
function coarseScan(path: string, options: { skipRootGit?: boolean } = {}): CoarsePayloadSnapshot {
  if (!utf8(path)) invalid('payload 路径不是有效 UTF-8', path);
  const root = resolve(path);
  assertSafeAncestors(dirname(root));
  const mounts = mountPoints();
  if (mounts.some(point => point !== root && isWithin(root, point)))
    invalid('payload 内含嵌套挂载点', root);
  const rootStat = lstatSync(root);
  const hash = createHash('sha256');
  let entryCount = 0;
  let bytes = 0;
  const started = performance.now();
  const visit = (current: string, relativePath: string): void => {
    if (performance.now() - started >= MAX_COARSE_MS) invalid('payload 校验超过时间预算', root);
    if (entryCount >= MAX_COARSE_ENTRIES) invalid('payload 校验超过条目预算', root);
    const stat = lstatSync(current);
    if (stat.dev !== rootStat.dev) invalid('payload 内含跨设备节点', current);
    const kind = stat.isSymbolicLink()
      ? 'symlink'
      : stat.isDirectory()
        ? 'directory'
        : stat.isFile()
          ? 'file'
          : undefined;
    if (!kind) invalid('payload 内含不支持的节点', current);
    const size = kind === 'file' ? stat.size : kind === 'symlink' ? stat.size : 0;
    hash.update(`${kind}\0${relativePath}\0${stat.mode & 0o7777}\0${size}\n`);
    entryCount += 1;
    if (kind === 'file') bytes += stat.size;
    if (kind !== 'directory') return;
    const names: string[] = [];
    const directory = opendirSync(current, { encoding: 'buffer' as BufferEncoding });
    try {
      for (;;) {
        const child = directory.readSync();
        if (!child) break;
        const raw = child.name as unknown;
        if (!Buffer.isBuffer(raw)) invalid('payload 文件名编码不确定', current);
        let name: string;
        try {
          name = new TextDecoder('utf-8', { fatal: true }).decode(raw);
        } catch {
          invalid('payload 文件名不是有效 UTF-8', current);
        }
        if (!utf8(name) || name.includes('/') || name.includes('\\'))
          invalid('payload 文件名无效', current);
        names.push(name);
      }
    } finally {
      directory.closeSync();
    }
    names.sort();
    for (const name of names) {
      if (relativePath === '' && name === '.git' && options.skipRootGit) continue;
      visit(join(current, name), relativePath ? `${relativePath}/${name}` : name);
    }
  };
  visit(root, '');
  const snapshot: CoarsePayloadSnapshot = {
    version: 2,
    rootKind: rootStat.isSymbolicLink() ? 'symlink' : rootStat.isDirectory() ? 'directory' : 'file',
    entryCount,
    bytes,
    digest: hash.digest('hex'),
  };
  assertCoarsePayloadSnapshot(snapshot);
  return snapshot;
}

/** 产物的粗粒度快照：不读文件内容，允许硬链接。 */
export function snapshotPayloadCoarse(
  path: string,
  options: { skipRootGit?: boolean } = {},
): CoarsePayloadSnapshot {
  return coarseScan(path, options);
}

export function verifyCoarsePayloadSnapshot(
  path: string,
  snapshot: CoarsePayloadSnapshot,
  options: { skipRootGit?: boolean } = {},
): void {
  assertCoarsePayloadSnapshot(snapshot);
  const actual = coarseScan(path, options);
  if (
    actual.digest !== snapshot.digest ||
    actual.bytes !== snapshot.bytes ||
    actual.entryCount !== snapshot.entryCount ||
    actual.rootKind !== snapshot.rootKind
  )
    invalid('payload 与清理前快照不一致', path);
}

/** 按证据类型分派校验。 */
export function verifyPayloadEvidence(
  path: string,
  evidence: PayloadEvidence,
  options: { skipRootGit?: boolean } = {},
): void {
  if (isCoarsePayload(evidence)) verifyCoarsePayloadSnapshot(path, evidence, options);
  else verifyPayloadSnapshot(path, evidence, options);
}
