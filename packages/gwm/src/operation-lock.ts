import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  lstatSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { hostname, userInfo } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { GwmError } from './errors.js';

/** Resolve existing ancestors too, so not-yet-created targets behind symlinks agree. */
export function canonicalPath(path: string): string {
  const absolute = resolve(path);
  if (existsSync(absolute)) return realpathSync(absolute);
  const parent = dirname(absolute);
  return parent === absolute ? absolute : join(canonicalPath(parent), basename(absolute));
}

const held = new Set<string>();

function lockRoot(): string {
  // userInfo uses the OS account database, not per-process HOME/TMPDIR overrides.
  // Refuse an unavailable account home rather than silently split the lock namespace.
  const user = userInfo();
  const host = createHash('sha256').update(hostname()).digest('hex');
  const root = join(realpathSync(user.homedir), `.gwm-operation-locks-${host}`);
  try {
    mkdirSync(root, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const stat = lstatSync(root);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (user.uid !== -1 && stat.uid !== user.uid) ||
    (stat.mode & 0o077) !== 0
  ) {
    throw new GwmError('RESOURCE_BUSY', '操作锁目录必须是当前用户拥有的私有目录，请检查权限', {
      lock: root,
    });
  }
  return root;
}

/** 锁目录路径（诊断与测试用）：同一 key 恒定映射到同一目录。 */
export function operationLockPath(key: string): string {
  const canonical = canonicalPath(key);
  return join(lockRoot(), createHash('sha256').update(canonical).digest('hex'));
}

/** Synchronous, process-reentrant exclusion. Unknown/stale owners are never stolen. */
export function withOperationLock<T>(key: string, action: () => T): T {
  const canonical = canonicalPath(key);
  if (held.has(canonical)) return action();
  const hash = createHash('sha256').update(canonical).digest('hex');
  const directory = join(lockRoot(), hash);
  const ownerFile = join(directory, 'owner');
  const token = `${process.pid}:${randomUUID()}`;
  try {
    mkdirSync(directory, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new GwmError('RESOURCE_BUSY', '另一个进程持有操作锁；不会自动抢占，请检查持有者', {
        key: canonical,
        lock: directory,
      });
    }
    throw error;
  }
  try {
    writeFileSync(ownerFile, token, { flag: 'wx', mode: 0o600 });
    held.add(canonical);
    return action();
  } finally {
    held.delete(canonical);
    // Remove only our owner record, never recursively remove an unknown lock.
    if (existsSync(ownerFile) && readFileSync(ownerFile, 'utf8') === token) {
      unlinkSync(ownerFile);
      rmdirSync(directory);
    }
  }
}
