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
  version: 1;
  rootKind: 'file' | 'directory' | 'symlink';
  entries: {
    path: string;
    kind: 'file' | 'directory' | 'symlink';
    mode: number;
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

function snapshotDigest(entries: PayloadSnapshot['entries']): string {
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}

/** Validate untrusted persisted snapshots before using them as integrity evidence. */
export function assertPayloadSnapshot(value: unknown): asserts value is PayloadSnapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('payload 快照格式无效');
  const snapshot = value as PayloadSnapshot;
  if (
    Object.keys(snapshot).some(
      key => !['version', 'rootKind', 'entries', 'digest', 'bytes'].includes(key),
    ) ||
    snapshot.version !== 1 ||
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
        key => !['path', 'kind', 'mode', 'size', 'digest', 'link'].includes(key),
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
    snapshotDigest(snapshot.entries) !== snapshot.digest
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
    if (kind !== 'directory' && before.nlink !== 1) invalid('payload 不支持硬链接', current);
    const entry: PayloadSnapshot['entries'][number] = {
      path: relativePath,
      kind,
      mode: before.mode & 0o7777,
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
    version: 1,
    rootKind: entries[0]!.kind,
    entries,
    digest: snapshotDigest(entries),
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
    actual.digest !== snapshot.digest ||
    actual.bytes !== snapshot.bytes ||
    actual.rootKind !== snapshot.rootKind
  )
    invalid('payload 与清理前快照不一致', path);
}
