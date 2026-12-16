/**
 * `gwm sweep` 的回收站实现。
 *
 * 无人值守场景下可恢复性比不可恢复重要一个量级，因此默认走回收站。
 * 跨设备且目标设备没有可写的回收站目录时**跳过**而不是降级为永久删除。
 *
 * 两套语义：
 * - **freedesktop**（Linux）：`$XDG_DATA_HOME/Trash` 或 `~/.local/share/Trash`，
 *   分 `files/` 与 `info/`，每个条目配一个 `.trashinfo` 记录原始路径与删除时间。
 * - **macOS**：`~/.Trash` 是扁平目录，没有 `files/`/`info/` 分层，也没有
 *   `.trashinfo`。原始路径只能靠动作日志（`actions.log` 的 `trashPath`）追溯。
 *   外接卷用 `.Trashes/<uid>/`。
 */
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { TextDecoder } from 'node:util';
import { GwmError } from './errors.js';
import { isWithin, mountPoints } from './manifest.js';
import { assertStateAncestors } from './state-dir.js';
import {
  assertPayloadEvidence,
  snapshotPayload,
  snapshotPayloadCoarse,
  verifyCoarsePayloadSnapshot,
  verifyPayloadEvidence,
  verifyPayloadSnapshot,
  type CoarsePayloadSnapshot,
  type PayloadSnapshot,
} from './sweep-payload.js';
import {
  assertPrivateDirectory,
  fsyncPrivateDirectory,
  isRecord,
  privateError,
  readPrivateJson,
  readPrivateText,
  unlinkPrivateJson,
  unlinkPrivateText,
  validAbsolutePath,
  validBatchId,
  validCommonIdentity,
  validItemName,
  validTimestamp,
  writePrivateJsonDurable,
} from './sweep-private.js';

/** 回收站语义。决定是否需要 `.trashinfo` 以及目录布局。 */
export type TrashKind = 'freedesktop' | 'macos';

export interface TrashLocation {
  kind: TrashKind;
  /** 存放被删文件的目录。freedesktop 是 `files/`，macOS 直接是 `~/.Trash`。 */
  filesDir: string;
  /** freedesktop 的 `info/`；macOS 为 undefined（没有元数据目录）。 */
  infoDir?: string;
  /** 是否是家目录回收站（同设备）。 */
  home: boolean;
}

export interface TrashMoveResult {
  /** 移动后的实际路径。 */
  trashPath: string;
  /** 对应的 `.trashinfo` 路径；macOS 没有该文件，为 undefined。 */
  infoPath?: string;
}

/** 当前平台的回收站语义。 */
export function trashKind(platform = process.platform): TrashKind {
  return platform === 'darwin' ? 'macos' : 'freedesktop';
}

/**
 * 家目录回收站根目录。
 *
 * - freedesktop：`$XDG_DATA_HOME/Trash`，默认 `~/.local/share/Trash`
 * - macOS：`~/.Trash`
 *
 * 家目录本身常常是符号链接（例如 `/home/u -> /mnt/data/home/u`）。这里先解析成
 * 物理路径，否则后面的"祖先不得是 symlink"校验会把系统布局当成攻击而整体拒绝，
 * 让 `trash list`/`restore` 在这类机器上完全不可用。
 */
export function homeTrashRoot(platform = process.platform): string {
  if (platform === 'darwin') return join(canonicalExistingPath(homedir()), '.Trash');
  const xdg = process.env.XDG_DATA_HOME;
  if (xdg && xdg.startsWith('/')) return join(canonicalExistingPath(xdg), 'Trash');
  return join(canonicalExistingPath(homedir()), '.local', 'share', 'Trash');
}

/** 解析已存在部分的符号链接；不存在时保留原样，交给后续祖先校验处理。 */
function canonicalExistingPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * 递归创建回收站目录。
 *
 * `files/` 与 `info/` 的父目录（`~/.local/share`）在全新机器上可能不存在，
 * 因此必须用 `recursive: true`；但创建后仍要逐级确认没有 symlink，
 * 否则一个被替换成链接的 `~/.local` 会让删除写到别处。
 */
function ensureDirectory(path: string, mode = 0o700): void {
  assertStateAncestors(dirname(path));
  try {
    mkdirSync(path, { recursive: true, mode });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw new GwmError('STATE_INVALID', '回收站目录必须是普通目录', { path });
}

/**
 * 回收站目录：普通目录、非 symlink、属主是自己、**group/other 不可写**。
 *
 * 共享卷上的 `.Trash-<uid>` 可能被别人预先建成 0777，那样任何人都能往里塞
 * 伪造的批次清单，等着我们 restore 时把它写到任意路径。这里 fail-closed：
 * 权限不对就当作"回收站不可用"，该候选按 `trash_unavailable` 跳过。
 */
function ensureTrashDirectory(path: string, uid = userInfo().uid): void {
  ensureDirectory(path);
  const stat = lstatSync(path);
  if (uid !== -1 && stat.uid !== uid)
    throw new GwmError('STATE_INVALID', '回收站目录属主不是当前用户', { path });
  if ((stat.mode & 0o077) !== 0)
    throw new GwmError('STATE_INVALID', '回收站目录必须私有，不允许 group/other 访问', {
      path,
      mode: (stat.mode & 0o777).toString(8),
    });
}

/**
 * 解析 `target` 应该进哪个回收站。
 *
 * 同设备 -> 家目录回收站；跨设备 -> 目标设备根下的 `.Trash-<uid>`。
 * 后者不可写时返回 `undefined`，调用方应跳过该项。
 */
export function resolveTrashLocation(
  target: string,
  device: number,
  platform = process.platform,
  mounts?: readonly string[],
): TrashLocation | undefined {
  const kind = trashKind(platform);
  const home = homeTrashRoot(platform);
  let homeDevice: number | undefined;
  try {
    // 用最近存在的祖先推断家目录回收站所在设备。
    let current = home;
    for (let depth = 0; depth < 64; depth++) {
      const stat = lstatSync(current, { throwIfNoEntry: false });
      if (stat) {
        homeDevice = stat.dev;
        break;
      }
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  } catch {
    return undefined;
  }
  if (homeDevice === undefined) return undefined;

  if (homeDevice === device) {
    if (kind === 'macos') return { kind, filesDir: home, home: true };
    return { kind, filesDir: join(home, 'files'), infoDir: join(home, 'info'), home: true };
  }

  // 跨设备：目标所在**挂载点**根目录的回收站。
  //
  // 不能用"一路 dirname 到 /"——那恒定得到 `/`，于是跨设备分支永远在根文件系统
  // 上建 `.Trash-<uid>`，与目标不在同一设备，`rename` 必然失败。必须找到目标
  // 实际所在的挂载点。
  const uid = userInfo().uid;
  if (uid < 0) return undefined;
  const mountRoot = findMountRoot(target, mounts);
  if (mountRoot === undefined) return undefined;
  const current = mountRoot;
  if (kind === 'macos') {
    // macOS 外接卷：`<volume>/.Trashes/<uid>/`，扁平布局。
    const root = join(current, '.Trashes', String(uid));
    try {
      ensureTrashDirectory(root, uid);
    } catch {
      return undefined;
    }
    return { kind, filesDir: root, home: false };
  }
  const root = join(current, `.Trash-${uid}`);
  try {
    ensureTrashDirectory(root, uid);
  } catch {
    return undefined;
  }
  return { kind, filesDir: join(root, 'files'), infoDir: join(root, 'info'), home: false };
}

/**
 * 目标所在的最长挂载点前缀。
 *
 * 从 `/proc/self/mountinfo` 解析出的挂载点里找 `target` 的最长祖先；找不到
 * 就返回 `undefined`（调用方跳过，不降级为永久删除）。
 */
function findMountRoot(target: string, mounts?: readonly string[]): string | undefined {
  let points: readonly string[];
  if (mounts) {
    points = mounts;
  } else {
    try {
      points = mountPoints();
    } catch {
      return undefined;
    }
  }
  const absolute = resolve(target);
  let best: string | undefined;
  for (const point of points) {
    const candidate = resolve(point);
    const rel = relative(candidate, absolute);
    if (rel !== '' && (rel.startsWith('..') || isAbsolute(rel))) continue;
    if (!best || candidate.length > best.length) best = candidate;
  }
  return best;
}

/** 在回收站目录下找一个不冲突的名字：`name`、`name.2`、`name.3`… */
function uniqueTrashName(filesDir: string, infoDir: string | undefined, name: string): string {
  const taken = (candidate: string): boolean =>
    existsSync(join(filesDir, candidate)) ||
    (infoDir !== undefined && existsSync(join(infoDir, `${candidate}.trashinfo`)));
  if (!taken(name)) return name;
  for (let suffix = 2; suffix < 10_000; suffix++) {
    const candidate = `${name}.${suffix}`;
    if (!taken(candidate)) return candidate;
  }
  // 极少见：用随机后缀兜底，避免死循环。
  return `${name}.${randomBytes(6).toString('hex')}`;
}

/** 按 freedesktop 规范转义 trashinfo 的 `Path=` 值。 */
function escapeTrashPath(path: string): string {
  return path.replace(/[\\"]/g, match => `\\${match}`);
}

/**
 * 把一个文件或目录移入回收站。
 *
 * 顺序：先写 `.trashinfo`，再 `rename`。这样即使 rename 失败也不会留下
 * "回收站里有文件但没有记录"的孤儿（那会导致无法还原原始路径）。
 */
export function moveToTrash(target: string, location: TrashLocation): TrashMoveResult {
  ensureTrashDirectory(location.filesDir);
  const name = uniqueTrashName(location.filesDir, location.infoDir, basename(target));
  const trashPath = join(location.filesDir, name);

  if (location.kind === 'macos') {
    // macOS 没有 `.trashinfo`：Finder 靠自身的元数据数据库识别条目。
    // 原始路径由动作日志记录，`gwm sweep log` 可追溯。
    moveEntry(target, trashPath);
    return { trashPath };
  }

  const infoDir = location.infoDir!;
  // `files/` 也必须存在：`moveEntry` 的父目录缺失会 ENOENT。
  ensureTrashDirectory(location.filesDir);
  ensureTrashDirectory(infoDir);
  const infoPath = join(infoDir, `${name}.trashinfo`);
  const deletionDate = new Date().toISOString().replace(/\.\d{3}Z$/, '');
  const info = `[Trash Info]\nPath=${escapeTrashPath(resolve(target))}\nDeletionDate=${deletionDate}\n`;
  try {
    writeFileSync(infoPath, info, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    throw new GwmError('STATE_INVALID', '无法写入回收站记录', {
      infoPath,
      cause: error instanceof Error ? error.message : String(error),
    });
  }
  try {
    moveEntry(target, trashPath);
  } catch (error) {
    // 移动失败：清掉刚写的记录，避免留下指向不存在文件的 trashinfo。
    try {
      unlinkSync(infoPath);
    } catch {
      // 清理失败不掩盖原始错误
    }
    throw error;
  }
  return { trashPath, infoPath };
}

/**
 * 把条目移动到回收站内的目标路径。
 *
 * 名字冲突窗口：`uniqueTrashName` 的 `existsSync` 探测与 rename 之间存在竞态，
 * 而 Node 没有 `RENAME_NOREPLACE`（`renameSync` 会静默覆盖已存在的文件）。
 * 这里用"再确认一次 + rename 后校验 inode"：rename 成功后目标 inode 必须与源
 * 相同；不同说明被抢占并覆盖了别人的文件，报错让调用方跳过（fail-closed）。
 */
function moveEntry(target: string, destination: string): void {
  const sourceStat = lstatSync(target, { throwIfNoEntry: false });
  if (!sourceStat || lstatSync(destination, { throwIfNoEntry: false }))
    throw new GwmError('STATE_INVALID', '回收站目标名已被占用', {
      target,
      trashPath: destination,
    });
  try {
    renameSync(target, destination);
  } catch (error) {
    throw new GwmError('STATE_INVALID', '无法移入回收站', {
      target,
      trashPath: destination,
      cause: error instanceof Error ? error.message : String(error),
    });
  }
  const placed = lstatSync(destination, { throwIfNoEntry: false });
  if (!placed || placed.ino !== sourceStat.ino || placed.dev !== sourceStat.dev)
    throw new GwmError('STATE_INVALID', '回收站条目校验失败', {
      target,
      trashPath: destination,
    });
}

/** 永久删除一个文件或目录，不跟随 symlink。 */
/**
 * 永久删除一个文件或目录，不跟随 symlink。
 *
 * **先证明整棵树可枚举，再开始删除**。`readdirSync` 的字符串编码会把非法 UTF-8
 * 名字替换成 U+FFFD，拼回去的路径不存在，`lstat` 返回 undefined 后循环 `continue`，
 * 于是 `rmdir` 在兄弟文件已被 unlink 之后抛 `ENOTEMPTY`——目录半删、且因为
 * `ctime` 变了，之后每次 `recheck` 都判 `changed_since_scan`，永远修不好。
 *
 * 因此分两步：先用 buffer 编码走一遍确认所有名字可解码，任一项不可解码就整体
 * 放弃（fail-closed），全部通过后才真正删除。
 */
export function removePermanently(target: string): void {
  const stat = lstatSync(target, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    unlinkSync(target);
    return;
  }
  assertTreeDecodable(target);
  const stack = [target];
  while (stack.length) {
    const current = stack.pop()!;
    const currentStat = lstatSync(current, { throwIfNoEntry: false });
    if (!currentStat) continue;
    if (!currentStat.isDirectory() || currentStat.isSymbolicLink()) {
      unlinkSync(current);
      continue;
    }
    let emptied = true;
    for (const entry of readDirectoryNames(current)) {
      const child = join(current, entry);
      const childStat = lstatSync(child, { throwIfNoEntry: false });
      if (!childStat) continue;
      if (childStat.isDirectory() && !childStat.isSymbolicLink()) {
        stack.push(current);
        stack.push(child);
        emptied = false;
        break;
      }
      unlinkSync(child);
    }
    if (emptied) rmdirSync(current);
  }
}

/** 目录名一律用 buffer 解码；非法 UTF-8 直接抛错，不做静默替换。 */
function readDirectoryNames(path: string): string[] {
  const names: string[] = [];
  for (const entry of readdirSync(path, { encoding: 'buffer' })) {
    let decoded: string;
    try {
      decoded = new TextDecoder('utf-8', { fatal: true }).decode(entry);
    } catch {
      throw new GwmError('INVALID_ARGUMENT', '目录内有无法解码的文件名，已放弃删除', {
        path,
      });
    }
    names.push(decoded);
  }
  return names;
}

/**
 * 删除前先确认整棵树的名字都可解码。
 *
 * 只为在**动手之前**失败：一旦开始 unlink 就无法回退。
 */
function assertTreeDecodable(root: string): void {
  const stack = [root];
  while (stack.length) {
    const current = stack.pop()!;
    for (const name of readDirectoryNames(current)) {
      const child = join(current, name);
      const childStat = lstatSync(child, { throwIfNoEntry: false });
      if (childStat?.isDirectory() && !childStat.isSymbolicLink()) stack.push(child);
    }
  }
}

/* ------------------------------------------------------------------ *
 * 批次：一次清理 = 回收站里的一个时间命名目录
 *
 * 目录布局（freedesktop）：
 *
 *   <root>/files/gwm-20261127T031502Z-7f3a1c/
 *     dist/                    ← 被删条目，保持原名
 *     .gwm-batch.json          ← 批次清单（还原依据）
 *   <root>/info/gwm-20261127T031502Z-7f3a1c.trashinfo   ← 规范条目
 *
 * 批次是"回退"和"过期清理"的单位：还原按批次、清理按批次，都不会留下半批。
 * ------------------------------------------------------------------ */

/** 批次目录名：`gwm-<UTC 时间>-<6 位随机>`。只接受这个形状。 */
const BATCH_MANIFEST = '.gwm-batch.json';
const BATCH_PENDING = '.gwm-pending.json';

export interface TrashBatchItem {
  /** 批次目录内的条目名。 */
  name: string;
  /** 原始绝对路径，还原目标。 */
  originalPath: string;
  kind: 'artifact' | 'worktree';
  tier?: string;
  sizeBytes?: number;
  /** `sizeBytes` 是否精确；false 表示扫描预算耗尽，只是下界。 */
  sizeComplete?: boolean;
  /** worktree 条目：清理时的分支名。 */
  branch?: string;
  /** worktree 条目：清理时的 HEAD 提交，恢复时用它判定分支是否漂移。 */
  originalOid?: string;
  /** worktree 条目：所属仓库的 primary 工作区路径。 */
  primary?: string;
  /** worktree 条目：清理时 common 目录的设备:inode，用于证明还是同一个仓库。 */
  commonIdentity?: string;
  /** worktree 条目：原提交的自包含对象存档（批次内相对路径）。 */
  objectArchive?: string;
  /** worktree 条目：对象存档字节数。 */
  objectArchiveBytes?: number;
  /** worktree 条目：Git 的 admin 目录绝对路径（`.git/worktrees/<name>`）。 */
  adminPath?: string;
  /** worktree 条目：批次内保存 admin 目录的相对路径。 */
  adminArchive?: string;
  /**
   * 副作用之前持久 pending；完整校验与 durable 记账后才 stored。
   *
   * `stale` 用于"源与批次内 payload 都不存在"的历史 pending：移动从未发生（或源已被
   * 另行清理），没有任何数据可保护，也不该再阻塞整批 purge。旧条目不可推断为 stored。
   */
  status?: 'pending' | 'stored' | 'uncertain' | 'stale';
  /** 产物用粗粒度证据（允许硬链接、不逐文件哈希）；worktree 用完整快照。 */
  payloadSnapshot?: PayloadSnapshot | CoarsePayloadSnapshot;
  objectArchiveDigest?: { sha256: string; bytes: number };
}

export interface TrashBatchManifest {
  version: 1;
  batchId: string;
  createdAt: string;
  /** 批次所在的回收站根，用于跨设备清理时定位。 */
  trashRoot: string;
  /** 本次清理的扫描根。 */
  roots: string[];
  items: TrashBatchItem[];
}

export interface TrashBatch {
  manifest: TrashBatchManifest;
  /** `<root>/files/<batchId>`；macOS 是 `<~/.Trash>/<batchId>`。 */
  filesDir: string;
  manifestPath: string;
  /** freedesktop 的 `.trashinfo`；macOS 为 undefined。 */
  infoPath?: string;
  root: string;
}

/** 批次所在的回收站根（不是 `files/` 子目录）。 */
export function trashRootOf(location: TrashLocation): string {
  return location.kind === 'freedesktop' ? dirname(location.filesDir) : location.filesDir;
}

function batchIdFor(now: number, runId?: string): string {
  const stamp = new Date(now)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z');
  const suffix = (runId ?? randomBytes(3).toString('hex')).toLowerCase().replace(/[^0-9a-f]/g, '');
  return `gwm-${stamp}-${suffix.slice(0, 6).padEnd(6, '0')}`;
}

function assertBatchLayout(batch: TrashBatch): void {
  if (
    !validAbsolutePath(batch.root) ||
    !validBatchId(batch.manifest.batchId) ||
    ![
      join(batch.root, 'files', batch.manifest.batchId),
      join(batch.root, batch.manifest.batchId),
    ].includes(batch.filesDir) ||
    batch.manifestPath !== join(batch.filesDir, BATCH_MANIFEST)
  )
    privateError(batch.manifestPath, '批次路径与标识不匹配');
  for (const directory of new Set([batch.root, dirname(batch.filesDir), batch.filesDir])) {
    if (!assertPrivateDirectory(directory)) privateError(directory, '批次私有目录不存在');
  }
  if (
    batch.infoPath !== undefined &&
    batch.infoPath !== join(batch.root, 'info', `${batch.manifest.batchId}.trashinfo`)
  )
    privateError(batch.infoPath, '批次 trashinfo 路径不匹配');
}

function validateManifest(
  value: unknown,
  root: string,
  batchId: string,
  path: string,
): TrashBatchManifest {
  const fail = () => privateError(path, '批次清单字段或路径无效，保留现场');
  if (
    !isRecord(value) ||
    Object.keys(value).some(
      key => !['version', 'batchId', 'createdAt', 'trashRoot', 'roots', 'items'].includes(key),
    ) ||
    value.version !== 1 ||
    value.batchId !== batchId ||
    !validBatchId(batchId) ||
    !validTimestamp(value.createdAt) ||
    value.trashRoot !== root ||
    !validAbsolutePath(root) ||
    !Array.isArray(value.roots) ||
    value.roots.some(entry => !validAbsolutePath(entry)) ||
    new Set(value.roots).size !== value.roots.length ||
    !Array.isArray(value.items) ||
    value.items.length > 100_000
  )
    fail();
  const manifest = value as unknown as TrashBatchManifest;
  const names = new Set<string>();
  const sources = new Set<string>();
  for (const item of manifest.items) {
    if (
      !isRecord(item) ||
      Object.keys(item).some(
        key =>
          ![
            'name',
            'originalPath',
            'kind',
            'tier',
            'sizeBytes',
            'sizeComplete',
            'branch',
            'originalOid',
            'primary',
            'commonIdentity',
            'objectArchive',
            'objectArchiveBytes',
            'adminPath',
            'adminArchive',
            'status',
            'payloadSnapshot',
            'objectArchiveDigest',
          ].includes(key),
      ) ||
      !validItemName(item.name) ||
      !validAbsolutePath(item.originalPath) ||
      !validItemName(basename(item.originalPath)) ||
      !manifest.roots.some(root => isWithin(root, item.originalPath)) ||
      isWithin(root, item.originalPath) ||
      !['artifact', 'worktree'].includes(item.kind) ||
      names.has(item.name) ||
      sources.has(item.originalPath)
    )
      fail();
    names.add(item.name);
    sources.add(item.originalPath);
    for (const key of ['tier', 'branch'] as const) {
      if (
        item[key] !== undefined &&
        (typeof item[key] !== 'string' || item[key].length === 0 || item[key].includes('\0'))
      )
        fail();
    }
    for (const key of ['sizeBytes', 'objectArchiveBytes'] as const) {
      if (item[key] !== undefined && (!Number.isSafeInteger(item[key]) || item[key]! < 0)) fail();
    }
    if (item.sizeComplete !== undefined && typeof item.sizeComplete !== 'boolean') fail();
    if (
      item.status !== undefined &&
      !['pending', 'stored', 'uncertain', 'stale'].includes(item.status)
    )
      fail();
    if (item.originalOid !== undefined && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(item.originalOid))
      fail();
    if (item.primary !== undefined && !validAbsolutePath(item.primary)) fail();
    if (item.adminPath !== undefined && !validAbsolutePath(item.adminPath)) fail();
    if (item.commonIdentity !== undefined && !validCommonIdentity(item.commonIdentity)) fail();
    if (
      item.objectArchive !== undefined &&
      item.objectArchive !== `.gwm-objects/${item.name}.bundle`
    )
      fail();
    if (item.adminArchive !== undefined && item.adminArchive !== `.gwm-admin/${item.name}`) fail();
    if (
      item.kind === 'artifact' &&
      [
        'branch',
        'originalOid',
        'primary',
        'commonIdentity',
        'objectArchive',
        'objectArchiveBytes',
        'objectArchiveDigest',
        'adminPath',
        'adminArchive',
      ].some(key => item[key as keyof TrashBatchItem] !== undefined)
    )
      fail();
    if (
      item.objectArchiveDigest !== undefined &&
      (!isRecord(item.objectArchiveDigest) ||
        Object.keys(item.objectArchiveDigest).some(key => !['sha256', 'bytes'].includes(key)) ||
        typeof item.objectArchiveDigest.sha256 !== 'string' ||
        !/^[0-9a-f]{64}$/.test(item.objectArchiveDigest.sha256) ||
        !Number.isSafeInteger(item.objectArchiveDigest.bytes) ||
        item.objectArchiveDigest.bytes < 0 ||
        item.objectArchive === undefined ||
        (item.objectArchiveBytes !== undefined &&
          item.objectArchiveBytes !== item.objectArchiveDigest.bytes))
    )
      fail();
    if (item.payloadSnapshot !== undefined) assertPayloadEvidence(item.payloadSnapshot);
    if (item.status === 'stored' && item.payloadSnapshot === undefined) fail();
  }
  return manifest;
}

function writeManifest(batch: TrashBatch): void {
  assertBatchLayout(batch);
  validateManifest(batch.manifest, batch.root, batch.manifest.batchId, batch.manifestPath);
  const previous = readPrivateJson(batch.manifestPath);
  if (previous !== undefined)
    validateManifest(previous, batch.root, batch.manifest.batchId, batch.manifestPath);
  writePrivateJsonDurable(batch.manifestPath, batch.manifest);
}

/** 创建批次：建目录、写清单、写规范条目。回收站不可用时抛错，由调用方跳过。 */
export function createTrashBatch(input: {
  location: TrashLocation;
  roots: readonly string[];
  now: number;
  runId?: string;
}): TrashBatch {
  const { location, roots, now } = input;
  ensureTrashDirectory(trashRootOf(location));
  ensureTrashDirectory(location.filesDir);
  const batchId = batchIdFor(now, input.runId);
  const filesDir = join(location.filesDir, batchId);
  const root = trashRootOf(location);
  const createdAt = new Date(now).toISOString();
  const manifest: TrashBatchManifest = {
    version: 1,
    batchId,
    createdAt,
    trashRoot: root,
    roots: [...roots],
    items: [],
  };
  mkdirSync(filesDir, { mode: 0o700 });
  const batch: TrashBatch = {
    manifest,
    filesDir,
    root,
    manifestPath: join(filesDir, BATCH_MANIFEST),
  };
  if (location.kind === 'freedesktop' && location.infoDir) {
    ensureTrashDirectory(location.infoDir);
    const infoPath = join(location.infoDir, `${batchId}.trashinfo`);
    const info = `[Trash Info]\nPath=${escapeTrashPath(roots[0] ?? root)}\nDeletionDate=${createdAt.replace(/\.\d{3}Z$/, '')}\nX-Gwm-Batch=${batchId}\n`;
    writeFileSync(infoPath, info, { flag: 'wx', mode: 0o600 });
    batch.infoPath = infoPath;
  }
  writeManifest(batch);
  return batch;
}

/** 把条目移进批次目录并登记到清单。 */
/**
 * 批次内可用的条目名：同名条目（不同仓库的 `wt`）必须各自独立。
 *
 * 对象存档、admin 存档都按这个名字命名，否则两个同名 worktree 会互相覆盖对方的
 * 唯一恢复凭据。
 */
export function nextTrashItemName(batch: TrashBatch, base: string): string {
  assertBatchLayout(batch);
  if (!validItemName(base))
    privateError(batch.manifestPath, '源条目名称属于保留元数据或无效命名空间');
  const taken = (name: string) =>
    batch.manifest.items.some(item => item.name === name) ||
    Boolean(lstatSync(join(batch.filesDir, name), { throwIfNoEntry: false }));
  let name = base;
  for (let suffix = 2; taken(name); suffix++) {
    if (suffix > 10_000) privateError(batch.manifestPath, '批次名称冲突过多');
    name = `${base}.${suffix}`;
  }
  if (!validItemName(name)) privateError(batch.manifestPath, '批次条目名称过长');
  return name;
}

export function addToTrashBatch(
  batch: TrashBatch,
  target: string,
  item: Omit<TrashBatchItem, 'name'>,
): TrashBatchItem {
  if (
    !validAbsolutePath(target) ||
    target !== item.originalPath ||
    isWithin(target, batch.filesDir) ||
    isWithin(batch.root, target)
  )
    privateError(batch.manifestPath, '移动源与清单原路径不匹配或包含回收站');
  const name = nextTrashItemName(batch, basename(target));
  const options = { skipRootGit: item.kind === 'worktree' };
  const payloadSnapshot =
    item.kind === 'artifact'
      ? snapshotPayloadCoarse(target, options)
      : snapshotPayload(target, options);
  const entry: TrashBatchItem = { ...item, name, payloadSnapshot, status: 'pending' };
  batch.manifest.items.push(entry);
  // 唯一备份产生前必须已有 durable intent。此写入失败时源完全未移动。
  writeManifest(batch);
  const pendingPath = join(batch.filesDir, BATCH_PENDING);
  if (lstatSync(pendingPath, { throwIfNoEntry: false }))
    privateError(pendingPath, '存在未完成移动，停止后续批次副作用');
  const intent = {
    version: 1,
    batchId: batch.manifest.batchId,
    name,
    sourceDigest: payloadSnapshot.digest,
  };
  writePrivateJsonDurable(pendingPath, intent);
  try {
    moveEntry(target, join(batch.filesDir, name));
    fsyncPrivateDirectory(batch.filesDir);
    // 必须**无条件**重算整棵树的摘要。
    //
    // 曾经想用"rename 前后根目录的 (dev,ino,size,mtime) 不变"来省掉这一遍，但那个
    // 证明是错的：实测在快照遍历期间原地改写 `dist/a/b/c.bin`（大小不变），根的
    // 元组逐字段完全相同，而整棵树的摘要已经变了。根元组只能证明"目录 inode 没
    // 换"，不能证明"树没变"。而这一遍正是唯一能抓住"快照窗口内被并发改写"的门禁，
    // 去掉它会让坏备份被记成 `stored`、本轮继续删除，事后 restore 与 purge 双双
    // 拒绝——工具既恢复不了也清不掉。
    verifyPayloadEvidence(join(batch.filesDir, name), payloadSnapshot, options);
    entry.status = 'stored';
    writeManifest(batch);
    unlinkPrivateJson(pendingPath);
    return entry;
  } catch (error) {
    // 判断这次失败到底有没有动过东西：rename 失败时源仍在，回收站里也不会出现目标。
    // 这种情况没有任何副作用，可以把 pending 证据撤干净，让调用方安全地继续处理
    // 后续候选——否则一个无权限的目录就能让整轮清理停摆。
    const sourceIntact = lstatSync(target, { throwIfNoEntry: false }) !== undefined;
    const payloadAbsent =
      lstatSync(join(batch.filesDir, name), { throwIfNoEntry: false }) === undefined;
    if (sourceIntact && payloadAbsent) {
      const snapshot = [...batch.manifest.items];
      batch.manifest.items = batch.manifest.items.filter(item => item.name !== name);
      let rolledBack = false;
      try {
        writeManifest(batch);
        rolledBack = true;
      } catch {
        // 撤回失败：恢复内存状态，按"可能已有副作用"处理。
        batch.manifest.items = snapshot;
      }
      if (rolledBack) {
        try {
          unlinkPrivateJson(pendingPath);
        } catch {
          /* pending 可能尚未写入 */
        }
        throw Object.assign(error instanceof Error ? error : new Error(String(error)), {
          recoverableTrashFailure: true,
        });
      }
    }
    entry.status = 'pending';
    // rename/final fsync 可能已生效：绝不删除源、payload或辅助存档。
    // 旧 durable 清单已包含 pending；若最终 rename 已可见则尽力恢复 pending。
    try {
      writePrivateJsonDurable(pendingPath, intent);
    } catch {
      /* 已有 intent 留在原地 */
    }
    try {
      writeManifest(batch);
    } catch {
      /* 保留原错误及已有 pending/备份现场 */
    }
    throw error;
  }
}

/** 失败但源与回收站都没有被改动，调用方可以继续处理后续候选。 */
export function isRecoverableTrashFailure(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === 'object' &&
    (error as { recoverableTrashFailure?: boolean }).recoverableTrashFailure,
  );
}

/**
 * 按设备分组的批次集合。
 *
 * 一次清理可能跨多个挂载点（`/`、`/data`、外接盘），而回收站必须与目标**同一设备**
 * 才能 `rename`。整轮只建一个批次会让其余设备的候选全部 EXDEV 失败，所以在设备维度
 * 懒创建：同一个设备复用同一个批次，不同设备各建一个。
 */
export interface TrashBatchSet {
  /** 已创建的批次（按创建顺序）。 */
  readonly batches: TrashBatch[];
  /** 取该路径所在设备的批次；回收站不可用时返回 undefined。 */
  batchFor(path: string): TrashBatch | undefined;
  /** 丢掉空批次。 */
  finalize(): void;
}

export function createTrashBatchSet(input: {
  roots: readonly string[];
  now: number;
  runId?: string;
  /** 仅用于测试注入。 */
  resolveLocation?: (path: string, device: number) => TrashLocation | undefined;
  /** 仅用于测试注入：多挂载点行为难以在单机稳定复现。 */
  deviceOf?: (path: string) => number | undefined;
}): TrashBatchSet {
  const byDevice = new Map<number, TrashBatch | null>();
  const batches: TrashBatch[] = [];
  const resolveLocation =
    input.resolveLocation ?? ((path: string, device: number) => resolveTrashLocation(path, device));
  return {
    batches,
    batchFor(path) {
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (!stat) return undefined;
      const device = input.deviceOf ? input.deviceOf(path) : stat.dev;
      if (device === undefined) return undefined;
      const cached = byDevice.get(device);
      if (cached !== undefined) return cached ?? undefined;
      const location = resolveLocation(path, device);
      if (!location) {
        byDevice.set(device, null);
        return undefined;
      }
      try {
        const batch = createTrashBatch({
          location,
          roots: input.roots,
          now: input.now,
          ...(input.runId ? { runId: input.runId } : {}),
        });
        byDevice.set(device, batch);
        batches.push(batch);
        return batch;
      } catch {
        byDevice.set(device, null);
        return undefined;
      }
    },
    finalize() {
      for (const batch of batches) finalizeTrashBatch(batch);
    },
  };
}

/**
 * 从批次里移除一个已经成功恢复的条目并重写清单。
 *
 * 备份释放之后必须记账：否则 `trash list` 会继续列出内容已经不存在的条目。
 * 批次空了就整批收尾。
 */
export function dropTrashBatchItem(batch: TrashBatch, name: string): void {
  assertBatchLayout(batch);
  validateManifest(batch.manifest, batch.root, batch.manifest.batchId, batch.manifestPath);
  if (!validItemName(name)) privateError(batch.manifestPath, '非法条目标识');
  const index = batch.manifest.items.findIndex(item => item.name === name);
  if (index === -1) return;
  const item = batch.manifest.items[index]!;
  // 此入口不删除备份。辅助路径只能是验证后的派生 namespace；仍存在则不得丢恢复账。
  if (
    item.status !== 'stored' ||
    [name, item.adminArchive, item.objectArchive].some(
      path =>
        path !== undefined &&
        Boolean(lstatSync(join(batch.filesDir, path), { throwIfNoEntry: false })),
    )
  )
    privateError(batch.manifestPath, '条目仍有备份或未完成，拒绝移除恢复记录');
  batch.manifest.items.splice(index, 1);
  try {
    writeManifest(batch);
  } catch (error) {
    batch.manifest.items.splice(index, 0, item);
    throw error;
  }
  if (batch.manifest.items.length === 0) finalizeTrashBatch(batch);
}

/** 批次空了就删掉目录与规范条目，避免留下空壳。 */
export function finalizeTrashBatch(batch: TrashBatch): void {
  if (batch.manifest.items.length > 0) return;
  assertBatchLayout(batch);
  const persisted = readPrivateJson(batch.manifestPath);
  if (
    persisted !== undefined &&
    validateManifest(persisted, batch.root, batch.manifest.batchId, batch.manifestPath).items
      .length > 0
  )
    return;
  // 逻辑空不代表物理空；未知payload、存档、tmp或审计全部保留，绝无递归删除。
  const names = readDirectoryNames(batch.filesDir);
  if (names.some(name => name !== BATCH_MANIFEST)) return;
  if (persisted !== undefined) unlinkPrivateJson(batch.manifestPath);
  // rmdir 会再次验证实际空目录；竞态产生外来内容只会 ENOTEMPTY，不会损失数据。
  try {
    rmdirSync(batch.filesDir);
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code === 'ENOTEMPTY' ||
      (error as NodeJS.ErrnoException).code === 'EEXIST'
    )
      return;
    throw error;
  }
  fsyncPrivateDirectory(dirname(batch.filesDir));
  if (batch.infoPath) unlinkPrivateText(batch.infoPath);
}

/**
 * 批次目录：freedesktop 在 `<root>/files/<id>`，macOS 直接是 `<root>/<id>`
 * （`~/.Trash` 本身没有 `files/` 分层）。
 */
function batchFilesDir(root: string, batchId: string): string | undefined {
  const candidates = [join(root, 'files', batchId), join(root, batchId)].filter(candidate =>
    Boolean(lstatSync(candidate, { throwIfNoEntry: false })),
  );
  if (candidates.length > 1) privateError(root, '同一批次有多个物理目录，拒绝猜测');
  return candidates[0];
}

function readBatch(root: string, batchId: string): TrashBatch | undefined {
  if (!validBatchId(batchId)) privateError(root, '非法批次标识');
  if (!assertPrivateDirectory(root)) return undefined;
  const filesDir = batchFilesDir(root, batchId);
  if (!filesDir) return undefined;
  const manifestPath = join(filesDir, BATCH_MANIFEST);
  for (const directory of new Set([dirname(filesDir), filesDir])) {
    if (!assertPrivateDirectory(directory)) privateError(directory, '批次私有目录不存在');
  }
  const parsed = readPrivateJson(manifestPath);
  if (parsed === undefined) privateError(manifestPath, '批次清单缺失，保留未知目录');
  const manifest = validateManifest(parsed, root, batchId, manifestPath);
  const pending = readPrivateJson(join(filesDir, BATCH_PENDING));
  if (pending !== undefined) {
    if (
      !isRecord(pending) ||
      Object.keys(pending).some(
        key => !['version', 'batchId', 'name', 'sourceDigest'].includes(key),
      ) ||
      pending.version !== 1 ||
      pending.batchId !== batchId ||
      !validItemName(pending.name) ||
      typeof pending.sourceDigest !== 'string' ||
      !/^[0-9a-f]{64}$/.test(pending.sourceDigest)
    )
      privateError(manifestPath, 'pending intent 损坏，拒绝猜测移动结果');
    const item = manifest.items.find(item => item.name === pending.name);
    if (!item || item.payloadSnapshot?.digest !== pending.sourceDigest)
      privateError(manifestPath, 'pending intent 与清单未绑定');
    // stored rename已可见但fsync失败时，预先落盘的intent仍阻止误判完成。
    item.status = 'pending';
  }
  const infoPath = join(root, 'info', `${batchId}.trashinfo`);
  const batch: TrashBatch = {
    manifest,
    filesDir,
    manifestPath,
    root,
    ...(lstatSync(infoPath, { throwIfNoEntry: false }) ? { infoPath } : {}),
  };
  assertBatchLayout(batch);
  return batch;
}

function trashDirectoryNames(root: string): string[] {
  if (!validAbsolutePath(root)) privateError(root, '回收站根必须是规范绝对路径');
  if (!assertPrivateDirectory(root)) return [];
  const names = new Set<string>();
  for (const directory of [join(root, 'files'), root]) {
    if (!assertPrivateDirectory(directory)) continue;
    for (const name of readDirectoryNames(directory)) names.add(name);
  }
  return [...names];
}

/** 列出若干回收站根下的批次，按创建时间倒序。 */
export function listTrashBatches(roots: readonly string[]): TrashBatch[] {
  const batches: TrashBatch[] = [];
  for (const root of new Set(roots)) {
    for (const name of trashDirectoryNames(root)) {
      if (!name.startsWith('gwm-')) continue;
      const batch = readBatch(root, name);
      if (batch) batches.push(batch);
    }
  }
  // 同一时间戳（跨设备同批）时按 batchId 兜底：`latest` 必须可复现。
  return batches.sort((a, b) => {
    if (a.manifest.createdAt !== b.manifest.createdAt)
      return a.manifest.createdAt < b.manifest.createdAt ? 1 : -1;
    return a.manifest.batchId < b.manifest.batchId ? 1 : -1;
  });
}

/**
 * 与给定 roots 相关的回收站根：家目录回收站 + 每个 root 所在挂载点的回收站。
 *
 * 跨设备的 `.Trash-<uid>` 之前从不参与清理，导致删到别的盘上的条目永远留着。
 */
export function trashRootsFor(roots: readonly string[], platform = process.platform): string[] {
  const found = new Set<string>([homeTrashRoot(platform)]);
  for (const root of roots) {
    const stat = lstatSync(root, { throwIfNoEntry: false });
    if (!stat) continue;
    const location = resolveTrashLocation(root, stat.dev, platform);
    if (location) found.add(trashRootOf(location));
  }
  return [...found];
}

/**
 * 上次清理中断留下的 `.purging-<batchId>` 目录。
 *
 * 递归删除没有原子性：中途失败会留下"清单还在、内容已经删了一半"的目录。
 * 这里只做识别与报告，具体重试由 purge 负责。
 */
export function listPurgingLeftovers(
  roots: readonly string[],
): { path: string; batchId: string }[] {
  const found: { path: string; batchId: string }[] = [];
  for (const root of new Set(roots)) {
    if (!validAbsolutePath(root)) privateError(root, '回收站根必须是规范绝对路径');
    if (!assertPrivateDirectory(root)) continue;
    for (const directory of [join(root, 'files'), root]) {
      if (!assertPrivateDirectory(directory)) continue;
      for (const name of readDirectoryNames(directory)) {
        if (!name.startsWith('.purging-')) continue;
        found.push({ path: join(directory, name), batchId: name.slice('.purging-'.length) });
      }
    }
  }
  return found;
}

export interface TrashPurgeResult {
  batches: {
    batchId: string;
    createdAt: string;
    items: number;
    disposition: 'purged' | 'skipped' | 'failed';
    reason?: string;
  }[];
  removed: number;
  errors: number;
}

/**
 * 按批次清理回收站：**整批过期才整批删**，不按单条。
 *
 * 先把批次目录改名成 `.purging-<id>` 再递归删。改名本身是原子的，但**递归删除
 * 不是**：中途失败会留下半删目录，改回名字也救不回已经删掉的内容。因此这里只承诺
 * "先隔离再删除"。残留的 `.purging-*` 仅报告；没有完整可信 tombstone 时绝不重试删除。
 */
function assertKnownBatchContents(batch: TrashBatch): void {
  assertBatchLayout(batch);
  // stale 条目的 payload 本就不存在，不该计入"应存在的名字"。
  const expected = new Set([
    BATCH_MANIFEST,
    ...batch.manifest.items.filter(item => item.status !== 'stale').map(item => item.name),
  ]);
  for (const [namespace, key] of [
    ['.gwm-admin', 'adminArchive'],
    ['.gwm-objects', 'objectArchive'],
  ] as const) {
    const paths = batch.manifest.items
      .map(item => item[key])
      .filter((path): path is string => path !== undefined);
    if (paths.length === 0) continue;
    expected.add(namespace);
    const directory = join(batch.filesDir, namespace);
    if (!assertPrivateDirectory(directory)) privateError(directory, '辅助存档目录缺失');
    const children = readDirectoryNames(directory);
    const wanted = new Set(paths.map(path => basename(path)));
    if (children.length !== wanted.size || children.some(name => !wanted.has(name)))
      privateError(directory, '辅助存档命名空间存在未知或缺失条目');
  }
  const actual = readDirectoryNames(batch.filesDir);
  if (actual.length !== expected.size || actual.some(name => !expected.has(name)))
    privateError(batch.filesDir, '批次含未知或缺失 payload/元数据，拒绝清理');
}

/**
 * 把"源与批次内 payload 都不存在"的历史 pending 标为 stale。
 *
 * 旧版本在干净失败（rename 失败、源完好）时也会留下 pending 记录；如果那之后源被
 * 另行清理，这条记录既没有数据可保护，又会让整批永远 purge 不掉。这里只在**两边都
 * 空**时归并——源还在就说明可能只是记账没走完，必须保留现场。
 */
function reconcileStalePending(batch: TrashBatch): void {
  const stale = batch.manifest.items.filter(
    item =>
      item.status === 'pending' &&
      lstatSync(join(batch.filesDir, item.name), { throwIfNoEntry: false }) === undefined &&
      lstatSync(item.originalPath, { throwIfNoEntry: false }) === undefined,
  );
  if (stale.length === 0) return;
  for (const item of stale) item.status = 'stale';
  writeManifest(batch);
  // intent 是批次级的，只有它指向的条目确实被归并成 stale 时才撤掉；指向别的
  // pending 条目时那份 intent 仍有效，误删会让那条记录失去 durable 绑定。
  const pendingPath = join(batch.filesDir, BATCH_PENDING);
  const intent = readPrivateJson(pendingPath);
  if (
    isRecord(intent) &&
    typeof intent.name === 'string' &&
    stale.some(item => item.name === intent.name)
  )
    unlinkPrivateJson(pendingPath);
}

function verifyBatchPayloads(batch: TrashBatch): void {
  assertKnownBatchContents(batch);
  for (const item of batch.manifest.items) {
    // stale 条目两边都不存在，没有 payload 可校验。
    if (item.status === 'stale') continue;
    if (item.status !== 'stored' || !item.payloadSnapshot)
      privateError(batch.manifestPath, 'pending/uncertain 或旧缺快照条目拒绝清理');
    verifyPayloadEvidence(join(batch.filesDir, item.name), item.payloadSnapshot, {
      skipRootGit: item.kind === 'worktree',
    });
    if (item.objectArchive) {
      if (!item.objectArchiveDigest) privateError(batch.manifestPath, '对象存档缺少可信摘要');
      const archive = snapshotPayload(join(batch.filesDir, item.objectArchive));
      if (
        archive.rootKind !== 'file' ||
        archive.bytes !== item.objectArchiveDigest.bytes ||
        archive.entries[0]!.digest !== item.objectArchiveDigest.sha256
      )
        privateError(batch.manifestPath, '对象存档完整性校验失败');
    }
    if (item.adminArchive) snapshotPayload(join(batch.filesDir, item.adminArchive));
  }
  if (batch.infoPath) readPrivateText(batch.infoPath);
}

export function purgeTrashBatches(input: {
  retentionMs: number;
  now: number;
  roots: readonly string[];
  batchId?: string;
  protectedReason?: (batchId: string) => string | undefined;
  onPurged?: (batchId: string) => void;
}): TrashPurgeResult {
  const result: TrashPurgeResult = { batches: [], removed: 0, errors: 0 };
  const failed = (batchId: string, reason: string) => {
    result.batches.push({ batchId, createdAt: '', items: 0, disposition: 'failed', reason });
    result.errors += 1;
  };
  if (input.batchId !== undefined && !validBatchId(input.batchId)) {
    failed(input.batchId, 'invalid_batch_id');
    return result;
  }
  if (!Number.isFinite(input.now) || !Number.isFinite(input.retentionMs) || input.retentionMs < 0) {
    failed(input.batchId ?? '', 'invalid_purge_budget');
    return result;
  }
  for (const root of new Set(input.roots)) {
    let names: string[];
    try {
      names = trashDirectoryNames(root);
    } catch (error) {
      failed(input.batchId ?? '', error instanceof Error ? error.message : String(error));
      continue;
    }
    for (const name of names) {
      if (name.startsWith('.purging-')) {
        const batchId = name.slice('.purging-'.length);
        if (!input.batchId || input.batchId === batchId)
          failed(
            batchId,
            'purging_leftover_untrusted: 保留残留；没有完整可信 tombstone 不重试删除',
          );
        continue;
      }
      if (!name.startsWith('gwm-') || (input.batchId && input.batchId !== name)) continue;
      let batch: TrashBatch | undefined;
      try {
        batch = readBatch(root, name);
      } catch (error) {
        failed(name, error instanceof Error ? error.message : String(error));
        continue;
      }
      if (!batch) continue;
      const entry: TrashPurgeResult['batches'][number] = {
        batchId: name,
        createdAt: batch.manifest.createdAt,
        items: batch.manifest.items.length,
        disposition: 'skipped',
      };
      try {
        const protectedReason = input.protectedReason?.(name);
        if (protectedReason) {
          entry.reason = protectedReason;
          result.batches.push(entry);
          continue;
        }
        // 只在批次真正到期（或显式指定）时才归并陈旧 pending：例行 purge 会遍历
        // 所有批次，未过期的批次不该被改写清单或删掉 intent。
        if (
          input.batchId !== undefined ||
          input.now - Date.parse(batch.manifest.createdAt) >= input.retentionMs
        )
          reconcileStalePending(batch);
        if (
          batch.manifest.items.some(
            item =>
              (item.status !== 'stored' && item.status !== 'stale') ||
              (item.status === 'stored' && !item.payloadSnapshot),
          )
        ) {
          entry.reason = 'batch_pending_or_uncertain';
          result.batches.push(entry);
          continue;
        }
        assertKnownBatchContents(batch);
        if (
          !input.batchId &&
          input.now - Date.parse(batch.manifest.createdAt) < input.retentionMs
        ) {
          entry.reason = 'not_expired';
          result.batches.push(entry);
          continue;
        }
        verifyBatchPayloads(batch);
        const purging = join(dirname(batch.filesDir), `.purging-${name}`);
        if (lstatSync(purging, { throwIfNoEntry: false }))
          privateError(purging, 'purging 目标已存在，拒绝覆盖');
        // rename 前后要证明的是"整棵树没被改动"：mount 边界、跨设备节点、文件名编码、
        // 条目与字节数这些结构事实。这里**不能**用逐文件哈希的全量快照——实测 18 GB /
        // 3 万文件的批次会撞上 60 秒预算而永远清不掉，回收站只增不减。条目级的内容
        // 完整性已由上面的 verifyBatchPayloads 校验过，所以整树用粗粒度摘要即可。
        const whole = snapshotPayloadCoarse(batch.filesDir);
        renameSync(batch.filesDir, purging);
        fsyncPrivateDirectory(dirname(purging));
        verifyCoarsePayloadSnapshot(purging, whole);
        removePermanently(purging);
        fsyncPrivateDirectory(dirname(purging));
        if (batch.infoPath) unlinkPrivateText(batch.infoPath);
        entry.disposition = 'purged';
        result.removed += 1;
        try {
          input.onPurged?.(name);
        } catch (error) {
          // payload确已purge；审计目录仍在，明确报告而非静默丢诊断。
          entry.reason = `audit_cleanup_failed: ${error instanceof Error ? error.message : String(error)}`;
          result.errors += 1;
        }
      } catch (error) {
        entry.disposition = 'failed';
        entry.reason = error instanceof Error ? error.message : String(error);
        result.errors += 1;
        // 递归删除失败不恢复名字、不伪造完整清单；.purging 只能留给人工诊断。
      }
      result.batches.push(entry);
    }
  }
  return result;
}
