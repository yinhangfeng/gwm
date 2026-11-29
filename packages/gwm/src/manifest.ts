import { lstatSync, opendirSync, readFileSync, realpathSync, type Stats } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { TextDecoder } from 'node:util';

export function directoryName(name: unknown): string {
  if (!Buffer.isBuffer(name)) throw new InspectionError('path_encoding_uncertain');
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(name);
  } catch {
    throw new InspectionError('path_encoding_uncertain');
  }
}

export interface ManifestEntry {
  path: string;
  type: 'file' | 'directory' | 'symlink';
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}
export interface ScanOptions {
  maxEntries?: number;
  maxMs?: number;
  /**
   * 硬上限。默认 20 万条 / 60 秒。
   *
   * 这些上限原本以 `Math.min` 静默钳制，导致配置里的 `limits.maxEntries` /
   * `limits.maxMsPerRoot` 完全不生效——用户以为调大了，实际还是 60 秒。
   * 需要更大预算的调用方（sweep 的机器级扫描）显式传入自己的硬上限。
   */
  maxEntriesLimit?: number;
  maxMsLimit?: number;
  clock?: () => number;
  platform?: string;
  mountInfo?: string;
}
export interface Manifest {
  complete: boolean;
  entries: ManifestEntry[];
  logicalBytes: number;
  /** False when a directory was recorded without enumerating its contents. */
  bytesComplete?: boolean;
  sharedBytesUncertain: boolean;
  reason?: string;
  error?: string;
}
export class InspectionError extends Error {
  constructor(
    public readonly reason: string,
    message = reason,
  ) {
    super(message);
  }
}
export function isWithin(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}
export function manifestEntry(path: string, stat: Stats): ManifestEntry {
  const type = stat.isSymbolicLink()
    ? 'symlink'
    : stat.isDirectory()
      ? 'directory'
      : stat.isFile()
        ? 'file'
        : undefined;
  if (!type) throw new InspectionError('unsupported_entry', path);
  if (
    ![stat.dev, stat.ino, stat.size].every(Number.isSafeInteger) ||
    ![stat.mtimeMs, stat.ctimeMs].every(Number.isFinite)
  )
    throw new InspectionError('metadata_uncertain', path);
  return {
    path,
    type,
    dev: stat.dev,
    ino: stat.ino,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
  };
}
export function readableNode(path: string, stat: Stats): void {
  // Also conservative under privileged execution: inaccessible mode must not become permission proof.
  if (
    !stat.isSymbolicLink() &&
    ((stat.mode & 0o444) === 0 || (stat.isDirectory() && (stat.mode & 0o111) === 0))
  )
    throw new InspectionError('permission_denied', path);
}
/** Lexical checks precede realpath; never erase evidence of a symlink ancestor. */
export function assertSafeAncestors(path: string): void {
  const absolute = resolve(path);
  let current = parse(absolute).root;
  for (const part of absolute.slice(current.length).split(sep).filter(Boolean)) {
    current = join(current, part);
    const stat = lstatSync(current);
    if (stat.isSymbolicLink()) throw new InspectionError('symlink_boundary', current);
    if (!stat.isDirectory()) throw new InspectionError('path_boundary', current);
    readableNode(current, stat);
  }
}
export class ScanBudget {
  readonly clock: () => number;
  readonly started: number;
  readonly maxEntries: number;
  readonly maxMs: number;
  count = 0;
  constructor(options: ScanOptions = {}) {
    this.clock = options.clock ?? (() => performance.now());
    this.started = this.clock();
    const entriesLimit = options.maxEntriesLimit ?? 200_000;
    const msLimit = options.maxMsLimit ?? 60_000;
    this.maxEntries = Math.min(options.maxEntries ?? entriesLimit, entriesLimit);
    this.maxMs = Math.min(options.maxMs ?? msLimit, msLimit);
    if (
      !Number.isSafeInteger(this.maxEntries) ||
      this.maxEntries <= 0 ||
      !Number.isFinite(this.maxMs) ||
      this.maxMs <= 0
    )
      throw new InspectionError('scan_bounds_invalid');
  }
  check(): void {
    const elapsed = this.clock() - this.started;
    if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed >= this.maxMs)
      throw new InspectionError('time_limit');
  }
  add(): void {
    this.check();
    if (++this.count > this.maxEntries) throw new InspectionError('entry_limit');
  }
  remainingMs(): number {
    this.check();
    return Math.max(1, Math.floor(this.maxMs - (this.clock() - this.started)));
  }
}
/** Linux mountinfo, not st_dev alone: same-device bind mounts are boundaries too. */
export function mountPoints(options: ScanOptions = {}): string[] {
  if ((options.platform ?? process.platform) !== 'linux')
    throw new InspectionError('mount_unsupported');
  const text = options.mountInfo ?? readFileSync('/proc/self/mountinfo', 'utf8');
  const points: string[] = [];
  for (const line of text.trim().split('\n')) {
    const fields = line.split(' ');
    const separator = fields.indexOf('-');
    if (
      separator < 6 ||
      fields.length < separator + 4 ||
      !/^\d+$/.test(fields[0]!) ||
      !/^\d+:\d+$/.test(fields[2]!) ||
      !fields[4]?.startsWith('/')
    )
      throw new InspectionError('mount_uncertain');
    const point = fields[4].replace(/\\(040|011|012|134)/g, (_, octal: string) =>
      String.fromCharCode(parseInt(octal, 8)),
    );
    if (/\\[0-9]/.test(point)) throw new InspectionError('mount_uncertain');
    points.push(resolve(point));
  }
  if (!points.includes('/')) throw new InspectionError('mount_uncertain');
  return points;
}
export interface TreeScan extends Manifest {
  /** Original root descriptor, including the otherwise omitted worktree path ''. */
  root?: ManifestEntry;
  protectedPaths: { path: string; reason: string }[];
  /** Directory roots whose children were deliberately not inspected. */
  prunedPaths?: string[];
}
export type DirectoryPrune = ReadonlySet<string> | ((entry: ManifestEntry) => boolean);
/** Complete external traversal; optional directory pruning never follows links or visits .git. */
export function scanTree(
  worktree: string,
  root: string,
  options: ScanOptions = {},
  budget = new ScanBudget(options),
  gitlinks = new Set<string>(),
  pruneDirectories?: DirectoryPrune,
): TreeScan {
  const entries: ManifestEntry[] = [];
  const protectedPaths: TreeScan['protectedPaths'] = [];
  const prunedPaths: string[] = [];
  let logicalBytes = 0;
  let sharedBytesUncertain = false;
  let originalRoot: ManifestEntry | undefined;
  try {
    budget.check();
    const base = resolve(worktree);
    const target = resolve(root);
    if (!isWithin(base, target)) throw new InspectionError('path_boundary');
    assertSafeAncestors(base);
    assertSafeAncestors(dirname(target));
    const rootStat = lstatSync(target);
    if (rootStat.isSymbolicLink()) throw new InspectionError('symlink_boundary', target);
    if (realpathSync(base) !== base || realpathSync(target) !== target)
      throw new InspectionError('path_boundary');
    const device = lstatSync(base).dev;
    const mounts = mountPoints(options);
    if (
      mounts.some(
        point =>
          point !== '/' &&
          isWithin(base, point) &&
          (isWithin(point, target) || isWithin(target, point)),
      )
    )
      throw new InspectionError('mount_boundary', target);
    const visit = (path: string): void => {
      budget.check();
      const rel = relative(base, path);
      const stat = lstatSync(path);
      readableNode(path, stat);
      if (stat.dev !== device || mounts.some(point => point !== '/' && point === path))
        throw new InspectionError('mount_boundary', path);
      const entry = manifestEntry(rel, stat);
      if (path === target) originalRoot = entry;
      budget.add();
      if (rel) entries.push(entry);
      if (entry.type === 'file') {
        logicalBytes += stat.size;
        if (!Number.isSafeInteger(logicalBytes)) throw new InspectionError('size_limit');
        if (stat.nlink > 1) sharedBytesUncertain = true;
      }
      if (entry.type === 'symlink') {
        sharedBytesUncertain = true;
        return;
      }
      if (gitlinks.has(rel)) {
        protectedPaths.push({ path: rel, reason: 'gitlink' });
        return;
      }
      if (entry.type !== 'directory') return;
      // A nested repository is a boundary, not an invitation to inspect its source or .git.
      if (rel && lstatSync(join(path, '.git'), { throwIfNoEntry: false })) {
        protectedPaths.push({ path: rel, reason: 'nested_git' });
        return;
      }
      if (
        typeof pruneDirectories === 'function'
          ? pruneDirectories(entry)
          : pruneDirectories?.has(rel)
      ) {
        prunedPaths.push(rel);
        return;
      }
      const dir = opendirSync(path, { encoding: 'buffer' as BufferEncoding });
      try {
        for (let child = dir.readSync(); child; child = dir.readSync()) {
          budget.check();
          const name = directoryName(child.name);
          if (name === '.git') {
            if (rel)
              protectedPaths.push({
                path: relative(base, join(path, name)),
                reason: 'nested_git',
              });
            continue;
          }
          visit(join(path, name));
        }
      } finally {
        dir.closeSync();
      }
      // Reject a directory mutated while enumerating, including newly inserted unlisted children.
      const after = lstatSync(path);
      if (JSON.stringify(manifestEntry(rel, after)) !== JSON.stringify(entry))
        throw new InspectionError('scan_changed', path);
    };
    visit(target);
    budget.check();
    entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    budget.check();
    protectedPaths.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    budget.check();
    return {
      complete: true,
      root: originalRoot,
      entries,
      logicalBytes,
      bytesComplete: prunedPaths.length === 0,
      sharedBytesUncertain,
      protectedPaths,
      prunedPaths,
    };
  } catch (error) {
    return {
      complete: false,
      entries: [],
      logicalBytes: 0,
      bytesComplete: false,
      sharedBytesUncertain,
      protectedPaths,
      prunedPaths,
      reason:
        error instanceof InspectionError
          ? error.reason
          : (error as NodeJS.ErrnoException).code === 'EACCES'
            ? 'permission_denied'
            : 'scan_failed',
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
/** Revalidate external inventory and pruned root identities; internal directory writes are allowed. */
export function assertTreeUnchanged(
  worktree: string,
  tree: TreeScan,
  options: ScanOptions,
  budget: ScanBudget,
): void {
  budget.check();
  if (!tree.complete || !tree.root) throw new InspectionError('scan_incomplete');
  const base = resolve(worktree);
  const mounts = new Set(mountPoints(options));
  budget.check();
  if ([...mounts].some(point => point !== '/' && isWithin(base, point)))
    throw new InspectionError('mount_boundary');
  // Ancestor re-validation is per-DIRECTORY, not per-entry: every file in one directory
  // shares the same ancestor chain. Without this cache the loop re-walked the full path
  // from the filesystem root for every entry, which is ~20x the cost of the per-entry
  // lstat it protects (measured: 0.39s vs 0.02s on a 13.7k-entry checkout).
  const pruned = new Set(tree.prunedPaths);
  // Compare fields directly: stringifying every entry twice dominated the re-check.
  const sameEntry = (entry: ManifestEntry, current: ManifestEntry): boolean =>
    current.path === entry.path &&
    current.type === entry.type &&
    current.dev === entry.dev &&
    current.ino === entry.ino &&
    current.size === entry.size &&
    current.mtimeMs === entry.mtimeMs &&
    current.ctimeMs === entry.ctimeMs;
  const matches = (entry: ManifestEntry, stat: Stats): boolean => {
    const current = manifestEntry(entry.path, stat);
    return pruned.has(entry.path)
      ? current.type === entry.type && current.dev === entry.dev && current.ino === entry.ino
      : sameEntry(entry, current);
  };
  // One full ancestor walk per distinct parent directory. Caching verified *prefixes* across
  // the loop was measurably faster but also meant an ancestor swapped for a symlink after its
  // first check was never re-verified, so the walk stays per directory.
  const verifiedAncestors = new Set<string>();
  const assertAncestorsOnce = (absolute: string): void => {
    const parent = dirname(absolute);
    if (verifiedAncestors.has(parent)) return;
    assertSafeAncestors(parent);
    verifiedAncestors.add(parent);
  };
  for (const entry of [tree.root, ...tree.entries]) {
    budget.check();
    const absolute = join(base, entry.path);
    assertAncestorsOnce(absolute);
    const stat = lstatSync(absolute, { throwIfNoEntry: false });
    if (!stat || !matches(entry, stat)) throw new InspectionError('scan_changed', entry.path);
    readableNode(absolute, stat);
    if (stat.dev !== tree.root.dev || (absolute !== '/' && mounts.has(absolute)))
      throw new InspectionError('mount_boundary', entry.path);
    if (
      entry.path &&
      entry.type === 'directory' &&
      lstatSync(join(absolute, '.git'), { throwIfNoEntry: false })
    )
      throw new InspectionError('scan_changed', entry.path);
  }
  const finalRoot = lstatSync(join(base, tree.root.path), { throwIfNoEntry: false });
  if (!finalRoot || !matches(tree.root, finalRoot))
    throw new InspectionError('scan_changed', tree.root.path);
  budget.check();
}
export function scanManifest(
  worktree: string,
  candidate: string,
  options: ScanOptions = {},
): Manifest {
  try {
    const budget = new ScanBudget(options);
    budget.check();
    assertSafeAncestors(dirname(candidate));
    const result = scanTree(worktree, candidate, options, budget, new Set(), () => true);
    if (!result.complete) return result;
    budget.check();
    const protection = result.protectedPaths[0];
    if (result.complete && protection)
      return { ...result, complete: false, reason: protection.reason };
    return result;
  } catch (error) {
    return {
      complete: false,
      entries: [],
      logicalBytes: 0,
      sharedBytesUncertain: false,
      bytesComplete: false,
      reason: error instanceof InspectionError ? error.reason : 'scan_failed',
      error: String(error),
    };
  }
}
