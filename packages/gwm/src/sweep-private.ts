import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fsyncSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeSync,
  type Stats,
} from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, isAbsolute, resolve } from 'node:path';
import { TextDecoder } from 'node:util';
import { GwmError } from './errors.js';
import { assertStateAncestors, assertStateDirectory } from './state-dir.js';

const MAX_JSON_BYTES = 32 * 1024 * 1024;

export function privateError(path: string, message: string): never {
  throw new GwmError('STATE_INVALID', message, { file: path });
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function validTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
}

export function validAbsolutePath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    isAbsolute(value) &&
    resolve(value) === value &&
    !value.includes('\0') &&
    Buffer.from(value, 'utf8').toString('utf8') === value
  );
}

export function validBatchId(value: unknown): value is string {
  if (typeof value !== 'string' || !/^gwm-\d{8}T\d{6}Z-[0-9a-f]{6}$/.test(value)) return false;
  const stamp = value.slice(4, 20);
  return validTimestamp(
    `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T${stamp.slice(9, 11)}:${stamp.slice(11, 13)}:${stamp.slice(13, 15)}.000Z`,
  );
}

export function validItemName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    Buffer.byteLength(value) <= 255 &&
    value !== '.' &&
    value !== '..' &&
    value !== '.git' &&
    !value.startsWith('.gwm-') &&
    !value.startsWith('.purging-') &&
    !value.includes('/') &&
    !value.includes('\\') &&
    !Array.from(value).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) &&
    Buffer.from(value, 'utf8').toString('utf8') === value
  );
}

export function validIdentity(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d+:[1-9]\d*$/.test(value)) return false;
  return value.split(':').every(part => Number.isSafeInteger(Number(part)));
}

export function validCommonIdentity(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 16_384) return false;
  const parts = value.split('|');
  return (
    parts.length === 3 &&
    validIdentity(parts[0]) &&
    validAbsolutePath(parts[1]) &&
    !Array.from(parts[2]!).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) &&
    Buffer.from(parts[2]!, 'utf8').toString('utf8') === parts[2]
  );
}

export function assertPrivateDirectory(path: string): boolean {
  return assertStateDirectory(path, userInfo().uid, true);
}

function same(a: Stats, b: Stats): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.mode === b.mode &&
    a.uid === b.uid &&
    a.nlink === b.nlink &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs
  );
}

function assertFile(path: string, stat: Stats): void {
  const uid = userInfo().uid;
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.nlink !== 1 ||
    (uid !== -1 && stat.uid !== uid) ||
    (stat.mode & 0o7777) !== 0o600 ||
    ![stat.dev, stat.ino, stat.size].every(Number.isSafeInteger) ||
    ![stat.mtimeMs, stat.ctimeMs].every(Number.isFinite) ||
    stat.ino <= 0 ||
    stat.size < 0 ||
    stat.size > MAX_JSON_BYTES
  )
    privateError(path, '私有状态文件必须是当前用户拥有的单链接 0600 普通文件且大小有限');
}

/** Missing is distinct from corrupt: all existing unsafe/unreadable data throws. */
export function readPrivateText(path: string): string | undefined {
  assertStateAncestors(dirname(path));
  if (!assertPrivateDirectory(dirname(path))) return undefined;
  const before = lstatSync(path, { throwIfNoEntry: false });
  if (!before) return undefined;
  assertFile(path, before);
  const directoryFd = openSync(
    dirname(path),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY,
  );
  const directoryBefore = fstatSync(directoryFd);
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const opened = fstatSync(fd);
    assertFile(path, opened);
    if (!same(before, opened)) privateError(path, '私有状态文件在打开时变化');
    const buffer = Buffer.alloc(opened.size);
    let offset = 0;
    while (offset < buffer.length) {
      const count = readSync(fd, buffer, offset, buffer.length - offset, null);
      if (count === 0) privateError(path, '私有状态文件读取不完整');
      offset += count;
    }
    if (
      readSync(fd, Buffer.alloc(1), 0, 1, null) !== 0 ||
      !same(opened, fstatSync(fd)) ||
      !same(before, lstatSync(path)) ||
      !same(directoryBefore, fstatSync(directoryFd)) ||
      !same(directoryBefore, lstatSync(dirname(path)))
    )
      privateError(path, '私有状态文件或父目录在读取时变化');
    assertStateAncestors(dirname(path));
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    } catch {
      privateError(path, '私有状态文件编码损坏，保留现场并拒绝操作');
    }
  } finally {
    if (fd !== undefined) closeSync(fd);
    closeSync(directoryFd);
  }
}

export function readPrivateJson(path: string): unknown | undefined {
  const text = readPrivateText(path);
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    privateError(path, '私有状态 JSON 损坏，保留现场并拒绝操作');
  }
}

export function fsyncPrivateDirectory(path: string): void {
  if (!assertPrivateDirectory(path)) privateError(path, '私有状态目录不存在');
  const before = lstatSync(path);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
  try {
    if (!same(before, fstatSync(fd))) privateError(path, '私有目录在打开时变化');
    fsyncSync(fd);
    if (!same(before, fstatSync(fd)) || !same(before, lstatSync(path)))
      privateError(path, '私有目录在同步时变化');
  } finally {
    closeSync(fd);
  }
}

/** Durable replacement; errors never remove the previous metadata or any payload. */
export function writePrivateJsonDurable(path: string, value: unknown): void {
  if (!assertPrivateDirectory(dirname(path))) privateError(path, '私有状态目录不存在');
  const previous = lstatSync(path, { throwIfNoEntry: false });
  if (previous) assertFile(path, previous);
  const text = Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
  if (text.length > MAX_JSON_BYTES) privateError(path, '私有状态 JSON 超过大小限制');
  const temporary = `${path}.${randomUUID()}.tmp`;
  let created: Stats | undefined;
  try {
    const fd = openSync(
      temporary,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      created = fstatSync(fd);
      let offset = 0;
      while (offset < text.length) {
        const count = writeSync(fd, text, offset, text.length - offset);
        if (count <= 0) privateError(path, '私有状态写入不完整');
        offset += count;
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    assertStateAncestors(dirname(path));
    if (!assertPrivateDirectory(dirname(path))) privateError(path, '私有状态目录不存在');
    const current = lstatSync(path, { throwIfNoEntry: false });
    if (previous ? !current || !same(previous, current) : Boolean(current))
      privateError(path, '私有状态文件在替换前变化');
    renameSync(temporary, path);
    created = undefined;
    fsyncPrivateDirectory(dirname(path));
  } finally {
    if (created) {
      const current = lstatSync(temporary, { throwIfNoEntry: false });
      if (
        current?.isFile() &&
        current.nlink === 1 &&
        current.dev === created.dev &&
        current.ino === created.ino
      )
        unlinkSync(temporary);
    }
  }
}

/** Only an already validated private JSON file may be unlinked. */
export function unlinkPrivateText(path: string): void {
  const before = lstatSync(path, { throwIfNoEntry: false });
  if (!before) return;
  readPrivateText(path);
  if (!same(before, lstatSync(path))) privateError(path, '私有状态文件在删除前变化');
  unlinkSync(path);
  fsyncPrivateDirectory(dirname(path));
}

export function unlinkPrivateJson(path: string): void {
  readPrivateJson(path);
  unlinkPrivateText(path);
}
