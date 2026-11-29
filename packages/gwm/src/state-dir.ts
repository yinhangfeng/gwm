import { lstatSync, mkdirSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, join, parse, resolve } from 'node:path';
import { GwmError } from './errors.js';

function stateError(file: string): never {
  throw new GwmError('STATE_INVALID', '状态目录无法安全验证；不会覆盖或授权，请人工检查', {
    file,
  });
}

export function isStateObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Reject lexical symlink ancestors before opening a state path. */
export function assertStateAncestors(path: string): void {
  const absolute = resolve(path);
  const root = parse(absolute).root;
  let current = root;
  for (const part of absolute.slice(root.length).split('/').filter(Boolean)) {
    current = join(current, part);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) stateError(current);
  }
}

/** Read-only validation: missing directories are not created or repaired. */
export function assertStateDirectory(
  path: string,
  uid = userInfo().uid,
  privateMode = true,
): boolean {
  assertStateAncestors(dirname(path));
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (uid !== -1 && stat.uid !== uid) ||
    (stat.mode & (privateMode ? 0o077 : 0o022)) !== 0
  )
    stateError(path);
  return true;
}

export function ensurePrivateStateDirectory(path: string, uid = userInfo().uid): void {
  assertStateAncestors(dirname(path));
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  if (!assertStateDirectory(path, uid)) stateError(path);
}
