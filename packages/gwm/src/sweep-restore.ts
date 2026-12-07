/** Fail-closed, non-atomic restore. No failure path deletes targets or releases backups. */
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  copyFileSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  chmodSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  readlinkSync,
  symlinkSync,
  writeSync,
  type Stats,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { GwmError } from './errors.js';
import { sweepGit } from './git-run.js';
import { assertSafeAncestors, ScanBudget } from './manifest.js';
import {
  assertObjectArchiveSourceSupported,
  checkObjectArchiveDigest,
  importObjectArchive,
  objectArchivePath,
} from './sweep-object-archive.js';
import {
  assertPayloadEvidence,
  isCoarsePayload,
  snapshotPayload,
  verifyCoarsePayloadSnapshot,
  verifyPayloadEvidence,
  type CoarsePayloadSnapshot,
  type PayloadSnapshot,
} from './sweep-payload.js';
import { validAbsolutePath, validCommonIdentity, validItemName } from './sweep-private.js';
import { repoIdentity } from './sweep-repo-identity.js';
import {
  restoreJournalStore,
  type RestoreItemRecord,
  type RestoreJournal,
  type RestoreJournalStore,
  type RestorePhase,
} from './sweep-restore-journal.js';
import type { TrashBatch, TrashBatchItem } from './sweep-trash.js';

export type RestoreVerdict = 'ready' | 'needs_decision' | 'blocked';
export type RestoreMode = 'branch' | 'detached';
export type RestoreProblem =
  | 'invalid_manifest'
  | 'root_not_authorized'
  | 'payload_missing'
  | 'payload_changed'
  | 'target_exists'
  | 'suffix_exists'
  | 'unsupported_entry'
  | 'repo_identity_unverifiable'
  | 'repo_identity_changed'
  | 'original_oid_missing'
  | 'branch_occupied'
  | 'branch_tip_changed'
  | 'branch_missing'
  | 'object_archive_invalid'
  | 'recovery_conflict'
  | 'target_conflict'
  | 'resume_unverifiable';
export type RestoreAction = 'restore' | 'restore_detached' | 'restore_to_new_path' | 'skip';

export interface RestorePlanItem {
  itemId: string;
  name: string;
  kind: 'artifact' | 'worktree';
  originalPath: string;
  targetPath: string;
  alternativePath?: string;
  verdict: RestoreVerdict;
  problems: RestoreProblem[];
  actions: RestoreAction[];
  hasBackup: boolean;
  reason?: string;
  branch?: string;
  originalOid?: string;
  branchTip?: string;
  occupiedBy?: string;
  objectArchive?: string;
  payloadBytes?: number;
  payloadDigest?: string;
  resume?: boolean;
  restoreMode?: RestoreMode;
}
export interface RestorePlan {
  batchId: string;
  items: RestorePlanItem[];
  /** Captured current authorization, never copied from manifest.roots. */
  roots?: readonly string[];
  onConflict?: 'skip' | 'suffix';
}
export interface RestorePlanOptions {
  item?: string;
  onConflict?: 'skip' | 'suffix';
  roots: readonly string[];
  /** Read-only during planning. */
  store?: RestoreJournalStore;
}
export type RestoreDecision =
  | { action: 'restore' }
  | { action: 'restore_detached'; path?: string }
  | { action: 'restore_to_new_path'; path: string; mode?: RestoreMode }
  | { action: 'skip' };
export type RestoreStatus = 'restored' | 'skipped' | 'failed' | 'pending' | 'cleanup_pending';
export interface RestoreItemResult {
  itemId: string;
  name: string;
  kind: 'artifact' | 'worktree';
  outcome: RestoreStatus;
  reason?: string;
  path?: string;
  registered?: boolean;
  backupReleased?: boolean;
  phase: RestorePhase;
}
export interface RestoreOutcome {
  batchId: string;
  results: RestoreItemResult[];
  interrupted: boolean;
  error?: string;
  status: 'completed' | 'partial' | 'failed' | 'interrupted' | 'empty';
}
export function retainedAfterRestore(outcome: RestoreOutcome): RestoreItemResult[] {
  return outcome.results.filter(result => result.backupReleased !== true);
}
export function deriveRestoreStatus(
  results: readonly RestoreItemResult[],
  interrupted = false,
): RestoreOutcome['status'] {
  if (interrupted) return 'interrupted';
  if (!results.length) return 'empty';
  if (results.some(result => result.outcome === 'failed')) return 'failed';
  if (results.some(result => result.outcome === 'skipped' || result.outcome === 'pending'))
    return 'partial';
  return 'completed';
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
function invalid(message: string, path?: string): never {
  throw new GwmError('STATE_INVALID', message, { path });
}
function isWithinPath(outer: string, inner: string): boolean {
  const rel = relative(outer, inner);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}
function overlaps(a: string, b: string): boolean {
  return isWithinPath(a, b) || isWithinPath(b, a);
}
function identity(stat: Stats): string {
  return `${stat.dev}:${stat.ino}`;
}
function present(path: string): boolean {
  return Boolean(lstatSync(path, { throwIfNoEntry: false }));
}
function payloadPath(batch: TrashBatch, item: TrashBatchItem): string {
  return join(batch.filesDir, item.name);
}
function shortBranch(branch: unknown): branch is string {
  return (
    typeof branch === 'string' &&
    Boolean(branch) &&
    !branch.startsWith('-') &&
    !branch.startsWith('refs/') &&
    !branch.includes('..') &&
    !branch.endsWith('.') &&
    !branch.endsWith('/') &&
    !branch.includes('//') &&
    !branch.includes('@{') &&
    !branch.split('/').some(part => part.startsWith('.') || part.endsWith('.lock')) &&
    !/[\s~^:?*\\]/.test(branch) &&
    !branch.includes('[') &&
    !Array.from(branch).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) &&
    branch !== '@'
  );
}
function validName(name: unknown): name is string {
  return validItemName(name);
}
function assertAdminTree(path: string, budget = new ScanBudget()): void {
  assertSafeAncestors(path);
  for (const name of readdirSync(path)) {
    budget.add();
    const child = join(path, name);
    const stat = lstatSync(child);
    if (stat.isSymbolicLink() || (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1)))
      invalid('admin 包含未知类型或链接', child);
    if (stat.isDirectory()) assertAdminTree(child, budget);
  }
}
function validateAuxiliary(batch: TrashBatch, item: TrashBatchItem): void {
  if (item.kind === 'artifact') {
    for (const key of [
      'adminArchive',
      'adminPath',
      'objectArchive',
      'objectArchiveDigest',
      'objectArchiveBytes',
      'primary',
      'commonIdentity',
      'branch',
      'originalOid',
    ] as const)
      if (item[key] !== undefined) invalid('artifact 不允许携带 worktree 辅助字段');
    return;
  }
  if (
    item.adminPath !== undefined &&
    (typeof item.adminPath !== 'string' || !isAbsolute(item.adminPath))
  )
    invalid('admin 原路径不是绝对路径');
  for (const [value, expected, kind] of [
    [item.adminArchive, join('.gwm-admin', item.name), 'directory'],
    [item.objectArchive, objectArchivePath(item.name), 'file'],
  ] as const) {
    if (value === undefined) continue;
    if (typeof value !== 'string' || value !== expected)
      invalid('辅助存档类型/命名空间或条目绑定无效');
    const path = join(batch.filesDir, value);
    assertSafeAncestors(dirname(path));
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || (kind === 'directory' ? !stat.isDirectory() : !stat.isFile()))
      invalid('辅助存档类型无效或包含链接', path);
    if (kind === 'directory') assertAdminTree(path);
  }
  if (
    item.objectArchive === undefined &&
    (item.objectArchiveDigest !== undefined || item.objectArchiveBytes !== undefined)
  )
    invalid('没有对象存档却携带对象摘要');
}
function validateManifest(batch: TrashBatch, item: TrashBatchItem): void {
  if (
    !validName(item.name) ||
    !validAbsolutePath(item.originalPath) ||
    !validName(item.originalPath.split('/').at(-1))
  )
    invalid('清单条目名或原始绝对路径无效');
  if (item.kind !== 'artifact' && item.kind !== 'worktree') invalid('清单条目类型无效');
  if (
    !isAbsolute(batch.filesDir) ||
    !isWithinPath(resolve(batch.filesDir), resolve(payloadPath(batch, item)))
  )
    invalid('备份路径越出批次');
  assertSafeAncestors(batch.filesDir);
  if (item.status !== 'stored' || !item.payloadSnapshot)
    invalid('缺少完整 stored 状态或清理前快照（旧批次不自动恢复）');
  assertPayloadEvidence(item.payloadSnapshot);
  validateAuxiliary(batch, item);
  if (item.kind === 'worktree') {
    if (isCoarsePayload(item.payloadSnapshot))
      invalid('worktree 条目必须是完整快照，拒绝粗粒度证据');
    if (item.payloadSnapshot.rootKind !== 'directory') invalid('worktree payload 必须是目录');
    if (!item.originalOid || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(item.originalOid))
      invalid('没有合法的原提交');
    if (item.branch !== undefined && !shortBranch(item.branch)) invalid('分支必须是合法短名');
    if (!validCommonIdentity(item.commonIdentity))
      invalid('旧 worktree 缺少真实完整仓库身份，拒绝猜测');
    if (!validAbsolutePath(item.primary)) invalid('缺少规范仓库绝对路径');
    if (
      item.payloadSnapshot.entries.some(
        entry => entry.path === '.git' || entry.path.startsWith('.git/'),
      )
    )
      invalid('worktree 快照不得包含根 .git；nested .git 属于数据');
  }
}
function authorize(
  roots: readonly string[],
  target: string,
  batch: TrashBatch,
  store?: RestoreJournalStore,
): void {
  if (!isAbsolute(target) || target.includes('\0')) invalid('恢复目标必须是绝对路径', target);
  let authorized = false;
  for (const root of roots) {
    if (typeof root !== 'string' || !isAbsolute(root)) invalid('授权根必须是当前配置的绝对目录');
    assertSafeAncestors(root);
    if (resolve(root) !== resolve(target) && isWithinPath(resolve(root), resolve(target)))
      authorized = true;
  }
  if (!authorized) invalid('恢复目标不在当前授权根内', target);
  assertSafeAncestors(dirname(target));
  if (
    overlaps(resolve(target), resolve(batch.filesDir)) ||
    (store && overlaps(resolve(target), resolve(store.dir)))
  )
    invalid('恢复目标与备份/恢复状态目录重叠', target);
}
function git(cwd: string, args: string[], budget: ScanBudget, allowNoMatch = false): string {
  return sweepGit(cwd, args, budget, allowNoMatch);
}
interface WorktreeFacts {
  common: string;
  commonIdentity: string;
  branchTip?: string;
  occupiedBy?: string;
  originalOidExists: boolean;
  listing: string;
}
function inspectWorktree(item: TrashBatchItem, budget: ScanBudget): WorktreeFacts {
  const primary = item.primary!;
  assertSafeAncestors(primary);
  const common = git(
    primary,
    ['rev-parse', '--path-format=absolute', '--git-common-dir'],
    budget,
  ).trim();
  assertSafeAncestors(common);
  const commonIdentity = repoIdentity(primary, budget);
  if (!commonIdentity) invalid('无法核验仓库 common identity', primary);
  if (commonIdentity !== item.commonIdentity) invalid('仓库 common identity 与清理时不同', primary);
  let originalOidExists = false;
  try {
    git(primary, ['cat-file', '-e', `${item.originalOid}^{commit}`], budget);
    originalOidExists = true;
  } catch {
    /* The only supported fallback is an integrity-checked archive. */
  }
  // Check config even when the original OID is absent (git grep needs an existing commit).
  if (originalOidExists) assertObjectArchiveSourceSupported(primary, item.originalOid!, budget);
  else {
    const head = git(primary, ['rev-parse', 'HEAD'], budget).trim();
    assertObjectArchiveSourceSupported(primary, head, budget);
  }
  const listing = git(primary, ['worktree', 'list', '--porcelain'], budget);
  let branchTip: string | undefined;
  let occupiedBy: string | undefined;
  if (item.branch) {
    git(primary, ['check-ref-format', '--branch', item.branch], budget);
    branchTip =
      git(
        primary,
        ['rev-parse', '--verify', '--quiet', `refs/heads/${item.branch}`],
        budget,
        true,
      ).trim() || undefined;
    let path: string | undefined;
    for (const line of listing.split('\n')) {
      if (line.startsWith('worktree ')) path = line.slice(9);
      if (line === `branch refs/heads/${item.branch}` && path) occupiedBy = path;
    }
  }
  return { common, commonIdentity, branchTip, occupiedBy, originalOidExists, listing };
}

/** Read a regular admin pointer without following links or reading unbounded foreign files. */
function readPointer(path: string): string {
  assertSafeAncestors(dirname(path));
  const before = lstatSync(path);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > 16_384)
    invalid('Git 注册指针不是独占普通文件', path);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    if (identity(opened) !== identity(before)) invalid('Git 注册指针身份变化', path);
    const buffer = Buffer.alloc(before.size + 1);
    const count = readSync(fd, buffer, 0, buffer.length, 0);
    const after = fstatSync(fd);
    if (
      count !== before.size ||
      after.size !== before.size ||
      after.mtimeMs !== before.mtimeMs ||
      after.ctimeMs !== before.ctimeMs ||
      identity(lstatSync(path)) !== identity(before)
    )
      invalid('Git 注册指针读取时变化', path);
    const text = buffer.subarray(0, count).toString('utf8');
    if (Buffer.from(text).length !== count || text.includes('\0'))
      invalid('Git 注册指针编码无效', path);
    return text.trim();
  } finally {
    closeSync(fd);
  }
}
function registrationIdentity(
  target: string,
  facts: WorktreeFacts,
): { adminPath: string; adminIdentity: string; targetIdentity: string } {
  const targetStat = lstatSync(target);
  if (!targetStat.isDirectory() || targetStat.isSymbolicLink())
    invalid('worktree 目标不是无链接目录', target);
  const pointer = readPointer(join(target, '.git'));
  if (!pointer.startsWith('gitdir: ')) invalid('worktree .git 指针无效', target);
  const adminPath = resolve(target, pointer.slice(8));
  const namespace = join(facts.common, 'worktrees');
  if (dirname(adminPath) !== namespace)
    invalid('目标 admin 越出当前仓库 worktrees 命名空间', adminPath);
  assertSafeAncestors(adminPath);
  const admin = lstatSync(adminPath);
  if (!admin.isDirectory() || admin.isSymbolicLink()) invalid('目标 admin 不是目录', adminPath);
  if (readPointer(join(adminPath, 'gitdir')) !== join(target, '.git'))
    invalid('admin 没有反向绑定目标', adminPath);
  if (resolve(adminPath, readPointer(join(adminPath, 'commondir'))) !== facts.common)
    invalid('admin common 指针不符', adminPath);
  return { adminPath, adminIdentity: identity(admin), targetIdentity: identity(targetStat) };
}
function verifyIndex(target: string, adminPath: string, oid: string, budget: ScanBudget): void {
  const index = join(adminPath, 'index');
  if (!present(index)) return; // Fresh --no-checkout registration has no index yet.
  const parse = (text: string, indexEntries: boolean): string[] =>
    text
      .split('\0')
      .filter(Boolean)
      .map(entry => {
        const split = entry.indexOf('\t');
        if (split < 0) invalid('index/tree 输出无法验证', target);
        const fields = entry.slice(0, split).split(' ');
        if (indexEntries && fields[2] !== '0') invalid('index 有未合并或未知状态', target);
        return `${fields[0]} ${fields[indexEntries ? 1 : 2]}\t${entry.slice(split + 1)}`;
      })
      .sort();
  const actual = parse(git(target, ['ls-files', '--stage', '-z'], budget), true);
  const expected = parse(git(target, ['ls-tree', '-r', '-z', oid], budget), false);
  if (actual.length !== expected.length || actual.some((entry, index) => entry !== expected[index]))
    invalid('index 存在新增/不同 staged 内容，不能自动 read-tree', target);
}
function verifyRegistration(
  target: string,
  item: TrashBatchItem,
  mode: RestoreMode,
  expected: Pick<RestoreItemRecord, 'targetIdentity' | 'adminIdentity' | 'adminPath'>,
  budget: ScanBudget,
): void {
  const facts = inspectWorktree(item, budget);
  const current = registrationIdentity(target, facts);
  if (
    current.targetIdentity !== expected.targetIdentity ||
    current.adminIdentity !== expected.adminIdentity ||
    current.adminPath !== expected.adminPath
  )
    invalid('目标或 admin 身份变化，保留现场', target);
  assertAdminTree(current.adminPath, budget);
  const headPointer = readPointer(join(current.adminPath, 'HEAD'));
  if (headPointer !== (mode === 'branch' ? `ref: refs/heads/${item.branch}` : item.originalOid))
    invalid('admin HEAD 指针模式或提交变化，保留注册', target);
  if (repoIdentity(target, budget) !== item.commonIdentity)
    invalid('目标 common identity 不符', target);
  const registered = facts.listing
    .split('\n\n')
    .some(block => block.split('\n').includes(`worktree ${target}`));
  if (!registered) invalid('Git worktree 列表没有绑定该目标', target);
  const head = git(target, ['rev-parse', 'HEAD'], budget).trim();
  if (head !== item.originalOid) invalid('目标 HEAD 已漂移，保留注册', target);
  const symbolic = git(target, ['symbolic-ref', '-q', 'HEAD'], budget, true).trim();
  if (mode === 'branch') {
    if (
      !item.branch ||
      symbolic !== `refs/heads/${item.branch}` ||
      facts.branchTip !== item.originalOid ||
      facts.occupiedBy !== target
    )
      invalid('目标没有检出原短分支或分支已漂移', target);
  } else if (symbolic !== '') invalid('目标不是显式 detached 模式', target);
  verifyIndex(target, current.adminPath, item.originalOid!, budget);
}
function sameEntry(
  a: PayloadSnapshot['entries'][number],
  b: PayloadSnapshot['entries'][number],
): boolean {
  return (
    a.path === b.path &&
    a.kind === b.kind &&
    a.mode === b.mode &&
    a.nlink === b.nlink &&
    a.size === b.size &&
    a.digest === b.digest &&
    a.link === b.link
  );
}
/**
 * 粗粒度证据没有逐文件快照，但可以拿备份本身当参照：目标里出现的每个条目都必须在
 * 备份里存在且类型/大小/权限一致，就证明目标只是备份的子集，认领是安全的。
 */
function verifyPartialCoarseTarget(target: string, source: string): void {
  const walk = (current: string, relativePath: string): void => {
    const stat = lstatSync(current);
    const mirror = relativePath ? join(source, relativePath) : source;
    const other = lstatSync(mirror, { throwIfNoEntry: false });
    if (!other) invalid('目标有新增内容，拒绝自动认领或覆盖', current);
    const kind = stat.isSymbolicLink() ? 'symlink' : stat.isDirectory() ? 'directory' : 'file';
    const otherKind = other.isSymbolicLink()
      ? 'symlink'
      : other.isDirectory()
        ? 'directory'
        : 'file';
    if (kind !== otherKind) invalid('目标内容与备份不同，拒绝自动认领或覆盖', current);
    if (
      kind !== 'directory' &&
      (stat.size !== other.size || (stat.mode & 0o7777) !== (other.mode & 0o7777))
    )
      invalid('目标内容与备份不同，拒绝自动认领或覆盖', current);
    if (kind !== 'directory') return;
    for (const name of readdirSync(current).sort())
      walk(join(current, name), relativePath ? `${relativePath}/${name}` : name);
  };
  walk(target, '');
}

function verifyPartialTarget(
  target: string,
  snapshot: PayloadSnapshot | CoarsePayloadSnapshot,
  kind: TrashBatchItem['kind'],
  complete = false,
  source?: string,
): void {
  if (isCoarsePayload(snapshot)) {
    // 已完成的目标必须与快照完全一致；部分目标退化为"备份的子集"校验。
    if (complete || source === undefined)
      verifyCoarsePayloadSnapshot(target, snapshot, { skipRootGit: kind === 'worktree' });
    else verifyPartialCoarseTarget(target, source);
    return;
  }
  const actual = snapshotPayload(target, { skipRootGit: kind === 'worktree' });
  const expected = new Map(snapshot.entries.map(entry => [entry.path, entry]));
  if (
    actual.rootKind !== snapshot.rootKind ||
    actual.entries.some(
      entry => !expected.has(entry.path) || !sameEntry(entry, expected.get(entry.path)!),
    )
  )
    invalid('目标有新增/不同内容，拒绝自动认领或覆盖', target);
  if (complete && actual.digest !== snapshot.digest) invalid('已提交目标不再完整', target);
}
function boundRecord(
  previous: RestoreItemRecord | undefined,
  item: TrashBatchItem,
  target: string,
  mode: RestoreMode,
): previous is RestoreItemRecord {
  return Boolean(
    previous &&
    previous.itemId === item.name &&
    previous.kind === item.kind &&
    previous.originalPath === resolve(item.originalPath) &&
    previous.targetPath === target &&
    previous.sourceDigest === item.payloadSnapshot?.digest &&
    previous.restoreMode === mode &&
    previous.targetIdentity &&
    previous.originalOid === item.originalOid &&
    previous.branch === item.branch,
  );
}
function canResume(
  previous: RestoreItemRecord | undefined,
  item: TrashBatchItem,
  target: string,
  mode: RestoreMode,
  budget: ScanBudget,
  source: string,
): boolean {
  if (!boundRecord(previous, item, target, mode) || !present(target)) return false;
  const stat = lstatSync(target);
  if (identity(stat) !== previous.targetIdentity) return false;
  if (item.kind === 'worktree') {
    if (!previous.adminIdentity || !previous.adminPath) return false;
    if (
      (previous.phase === 'committed' || previous.phase === 'cleanup_pending') &&
      !present(join(previous.adminPath, 'index'))
    )
      invalid('已提交 worktree 的 index 消失，拒绝自动认领', target);
    verifyRegistration(target, item, mode, previous, budget);
  }
  verifyPartialTarget(
    target,
    item.payloadSnapshot!,
    item.kind,
    previous.phase === 'committed' || previous.phase === 'cleanup_pending',
    source,
  );
  return true;
}
interface PlanningContext {
  journal?: RestoreJournal;
  others: RestoreItemRecord[];
  problem?: string;
}
function readPlanningContext(batch: TrashBatch, store?: RestoreJournalStore): PlanningContext {
  if (!store) return { others: [] };
  try {
    const journal = store.read();
    const guard = store.guardOperationId();
    if (
      journal &&
      (journal.batchId !== batch.manifest.batchId ||
        resolve(journal.batchDir) !== resolve(batch.filesDir) ||
        !journal.operationId ||
        (guard && guard !== journal.operationId))
    )
      invalid('journal 与批次/guard 身份不符');
    const others: RestoreItemRecord[] = [];
    const directory = dirname(store.dir);
    if (present(directory)) {
      assertSafeAncestors(directory);
      for (const name of readdirSync(directory)) {
        if (name === batch.manifest.batchId) continue;
        const path = join(directory, name);
        const stat = lstatSync(path);
        if (!stat.isDirectory() || stat.isSymbolicLink())
          invalid('restore 状态命名空间含未知路径', path);
        const siblingStore = restoreJournalStore(dirname(directory), name);
        const sibling = siblingStore.read();
        if (siblingStore.guardOperationId() && !sibling)
          invalid('关联恢复 guard 尚无可核验 journal', path);
        if (sibling)
          others.push(
            ...sibling.items.filter(
              entry => entry.phase !== 'committed' && entry.phase !== 'cleanup_pending',
            ),
          );
      }
    }
    return { journal, others };
  } catch (error) {
    return { others: [], problem: errorText(error) };
  }
}
function conflictGraph(
  batch: TrashBatch,
  item: TrashBatchItem,
  target: string,
  context: PlanningContext,
): string | undefined {
  for (const other of batch.manifest.items) {
    if (other === item) continue;
    if (other.name === item.name) return '批次条目标识重复';
    if (typeof other.originalPath !== 'string' || !isAbsolute(other.originalPath))
      return '批次含非法关联目标';
    const previous = context.journal?.items.find(entry => entry.itemId === other.name);
    if (
      overlaps(target, resolve(other.originalPath)) ||
      (previous?.targetPath && overlaps(target, resolve(previous.targetPath)))
    )
      return '批次恢复目标重复或父子包含';
  }
  const records = [
    ...context.others,
    ...(context.journal?.items.filter(
      entry =>
        entry.itemId !== item.name &&
        !batch.manifest.items.some(candidate => candidate.name === entry.itemId),
    ) ?? []),
  ];
  if (
    records.some(
      entry =>
        (entry.targetPath && overlaps(target, resolve(entry.targetPath))) ||
        (item.kind === 'worktree' &&
          item.branch &&
          entry.branch === item.branch &&
          entry.adminPath &&
          item.commonIdentity &&
          isWithinPath(item.commonIdentity.split('|')[1]!, entry.adminPath)),
    )
  )
    return '相关批次存在未完成的目标/分支恢复记录';
  return undefined;
}
function evaluateItem(
  batch: TrashBatch,
  item: TrashBatchItem,
  options: RestorePlanOptions,
  context: PlanningContext,
  choice?: { target: string; mode: RestoreMode; explicit: boolean },
): RestorePlanItem {
  const original = typeof item.originalPath === 'string' ? resolve(item.originalPath) : '';
  const source = validName(item.name) ? payloadPath(batch, item) : '';
  const result: RestorePlanItem = {
    itemId: item.name,
    name: item.name,
    kind: item.kind,
    originalPath: original,
    targetPath: original,
    verdict: 'ready',
    problems: [],
    actions: ['restore', 'skip'],
    hasBackup: Boolean(source && present(source)),
    branch: item.branch,
    originalOid: item.originalOid,
  };
  const blocked = (problem: RestoreProblem, reason: string) => {
    result.verdict = 'blocked';
    result.problems.push(problem);
    result.actions = ['skip'];
    result.reason = reason;
    return result;
  };
  try {
    validateManifest(batch, item);
  } catch (error) {
    return blocked('invalid_manifest', `批次清单不可信：${errorText(error)}`);
  }
  if (context.problem) return blocked('recovery_conflict', context.problem);
  try {
    authorize(options.roots, original, batch, options.store);
  } catch (error) {
    return blocked('root_not_authorized', errorText(error));
  }
  if (!result.hasBackup) return blocked('payload_missing', '回收站缺少源备份');
  try {
    verifyPayloadEvidence(source, item.payloadSnapshot!, {
      skipRootGit: item.kind === 'worktree',
    });
  } catch (error) {
    return blocked('payload_changed', errorText(error));
  }
  result.payloadDigest = item.payloadSnapshot!.digest;
  result.payloadBytes = item.payloadSnapshot!.bytes;
  if (item.objectArchive) {
    try {
      checkObjectArchiveDigest(join(batch.filesDir, item.objectArchive), item.objectArchiveDigest!);
    } catch (error) {
      return blocked('object_archive_invalid', errorText(error));
    }
    result.objectArchive = join(batch.filesDir, item.objectArchive);
  }
  const previous = context.journal?.items.find(entry => entry.itemId === item.name);
  const preferred =
    previous?.originalPath === original &&
    previous.kind === item.kind &&
    previous.sourceDigest === result.payloadDigest &&
    previous.originalOid === item.originalOid &&
    previous.branch === item.branch &&
    (previous.restoreMode === 'branch' || previous.restoreMode === 'detached');
  const mode: RestoreMode = choice?.mode ?? (preferred ? previous.restoreMode! : 'branch');
  result.restoreMode = mode;
  let target =
    choice?.target ?? (preferred && previous.targetPath ? previous.targetPath : original);
  const suffix = `${original}.restored-${batch.manifest.batchId.slice(-6)}`;
  if (!present(suffix)) result.alternativePath = suffix;
  // --on-conflict suffix resolves only location, never branch/detached mode.
  if (!choice && !preferred && present(target) && options.onConflict === 'suffix') target = suffix;
  result.targetPath = target;
  if (previous && !preferred) result.problems.push('resume_unverifiable');
  // A single item record cannot erase a live historical target/admin binding to reroute it.
  // Unknown/failed resources must remain auditable until explicit manual reconciliation.
  if (previous?.targetIdentity && previous.targetPath !== target)
    result.problems.push('resume_unverifiable');
  try {
    authorize(options.roots, target, batch, options.store);
  } catch (error) {
    return blocked('root_not_authorized', errorText(error));
  }
  const graph = conflictGraph(batch, item, target, context);
  if (graph) return blocked('target_conflict', graph);
  let facts: WorktreeFacts | undefined;
  if (item.kind === 'worktree') {
    try {
      facts = inspectWorktree(item, new ScanBudget());
    } catch (error) {
      return blocked('repo_identity_unverifiable', errorText(error));
    }
    result.branchTip = facts.branchTip;
    result.occupiedBy = facts.occupiedBy;
    if (!facts.originalOidExists) {
      if (!result.objectArchive)
        return blocked('original_oid_missing', '原提交缺失且无完整性可验证的对象存档');
      if (!choice?.explicit && !preferred) result.problems.push('original_oid_missing');
      if (mode !== 'detached') result.problems.push('original_oid_missing');
    }
    if (mode === 'branch') {
      if (!item.branch || !facts.branchTip) result.problems.push('branch_missing');
      else if (facts.branchTip !== item.originalOid) result.problems.push('branch_tip_changed');
      else if (facts.occupiedBy && facts.occupiedBy !== target)
        result.problems.push('branch_occupied');
    }
  }
  if (present(target)) {
    try {
      if (canResume(previous, item, target, mode, new ScanBudget(), payloadPath(batch, item)))
        result.resume = true;
      else result.problems.push('target_exists');
    } catch (error) {
      result.problems.push('resume_unverifiable');
      result.reason = errorText(error);
    }
  } else if (preferred && previous.targetPath === target && previous.targetIdentity) {
    // A disappeared target cannot be automatically re-created using a historic registration.
    result.problems.push('resume_unverifiable');
  }
  if (result.problems.length) {
    result.problems = [...new Set(result.problems)];
    result.verdict = 'needs_decision';
    result.actions =
      item.kind === 'worktree'
        ? ['restore_detached', 'restore_to_new_path', 'skip']
        : ['restore_to_new_path', 'skip'];
    result.reason ??= `${result.problems.join('；')}：需要明确路径/注册模式决策；不会覆盖或隐式 detached`;
  }
  return result;
}

/** Pure planning: current configured roots, source snapshots, archive hashes and actual journal facts. */
export function planRestore(batch: TrashBatch, options: RestorePlanOptions): RestorePlan {
  const context = readPlanningContext(batch, options.store);
  const items = batch.manifest.items
    .filter(item => !options.item || item.name === options.item)
    .map(item => evaluateItem(batch, item, options, context));
  return {
    batchId: batch.manifest.batchId,
    roots: [...options.roots],
    onConflict: options.onConflict,
    items,
  };
}
export interface ExecuteRestoreInput {
  batch: TrashBatch;
  plan: RestorePlan;
  decisions: Map<string, RestoreDecision>;
  store: RestoreJournalStore;
  now: number;
}
function loadJournal(batch: TrashBatch, store: RestoreJournalStore, now: number): RestoreJournal {
  const existing = store.read();
  const operationId = store.guardOperationId();
  if (!operationId) invalid('执行前缺少持久 guard');
  if (existing) {
    if (
      existing.batchId !== batch.manifest.batchId ||
      resolve(existing.batchDir) !== resolve(batch.filesDir) ||
      existing.operationId !== operationId
    )
      invalid('执行 journal 与批次/guard 身份不符');
    return existing;
  }
  return {
    version: 1,
    operationId,
    batchId: batch.manifest.batchId,
    batchDir: batch.filesDir,
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
    items: [],
  };
}
function record(
  journal: RestoreJournal,
  item: RestorePlanItem,
  phase: RestorePhase,
  extra: Partial<RestoreItemRecord> = {},
): RestoreItemRecord {
  const previous = journal.items.find(entry => entry.itemId === item.itemId);
  const next: RestoreItemRecord = {
    ...previous,
    itemId: item.itemId,
    kind: item.kind,
    originalPath: item.originalPath,
    targetPath: item.targetPath,
    phase,
    branch: item.branch,
    originalOid: item.originalOid,
    restoreMode: item.restoreMode,
    sourceDigest: item.payloadDigest,
    lastSafePhase:
      phase === 'failed' || phase === 'interrupted'
        ? (previous?.lastSafePhase ?? previous?.phase ?? 'planned')
        : phase,
    ...extra,
  };
  if (previous) {
    Object.assign(previous, next);
    return previous;
  }
  journal.items.push(next);
  return next;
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
function syncFile(path: string): void {
  assertSafeAncestors(dirname(path));
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1) invalid('fsync 目标不是独占普通文件', path);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (identity(fstatSync(fd)) !== identity(stat)) invalid('fsync 目标身份变化', path);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
/** Copy missing nodes only; every existing node must have identical snapshot content. */
function copyMissing(
  source: string,
  target: string,
  snapshot: PayloadSnapshot,
  kind: TrashBatchItem['kind'],
  rootCreated: () => void,
): void {
  const existing = present(target)
    ? snapshotPayload(target, { skipRootGit: kind === 'worktree' })
    : undefined;
  if (existing) verifyPartialTarget(target, snapshot, kind);
  const known = new Map(existing?.entries.map(entry => [entry.path, entry]) ?? []);
  for (const entry of snapshot.entries) {
    const src = entry.path ? join(source, entry.path) : source;
    const dst = entry.path ? join(target, entry.path) : target;
    assertSafeAncestors(dirname(dst));
    if (known.has(entry.path)) {
      if (!sameEntry(known.get(entry.path)!, entry)) invalid('已有目标内容不同', dst);
      continue;
    }
    if (entry.kind === 'directory') {
      mkdirSync(dst, { mode: entry.mode });
      if (entry.path === '') rootCreated();
      const directoryFd = openSync(
        dst,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      try {
        fchmodSync(directoryFd, entry.mode);
        fsyncSync(directoryFd);
      } finally {
        closeSync(directoryFd);
      }
      syncDirectory(dirname(dst));
    } else if (entry.kind === 'symlink') {
      if (readlinkSync(src) !== entry.link) invalid('复制前源链接变化', src);
      symlinkSync(entry.link!, dst);
      if (entry.path === '') rootCreated();
      syncDirectory(dirname(dst));
    } else {
      const before = lstatSync(src);
      if (!before.isFile() || before.nlink !== 1) invalid('源文件类型变化', src);
      const input = openSync(src, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        if (identity(fstatSync(input)) !== identity(before)) invalid('源文件身份变化', src);
        const output = openSync(
          dst,
          constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
          entry.mode,
        );
        try {
          if (entry.path === '') rootCreated();
          const hash = createHash('sha256');
          const buffer = Buffer.alloc(128 * 1024);
          let bytes = 0;
          for (let count = readSync(input, buffer); count; count = readSync(input, buffer)) {
            bytes += count;
            if (bytes > entry.size!) invalid('源文件复制时增长', src);
            hash.update(buffer.subarray(0, count));
            let written = 0;
            while (written < count) {
              const countWritten = writeSync(output, buffer, written, count - written);
              if (!countWritten) invalid('文件写入未前进', dst);
              written += countWritten;
            }
          }
          const after = fstatSync(input);
          if (
            bytes !== entry.size ||
            hash.digest('hex') !== entry.digest ||
            after.size !== before.size ||
            after.mtimeMs !== before.mtimeMs ||
            after.ctimeMs !== before.ctimeMs ||
            identity(lstatSync(src)) !== identity(before)
          )
            invalid('源文件复制时变化，保留目标与备份', src);
          fchmodSync(output, entry.mode);
          fsyncSync(output);
        } finally {
          closeSync(output);
        }
      } finally {
        closeSync(input);
      }
      // 目录项的持久化交给下面统一的目录遍历（按 snapshot 逆序 sync 每个目录，
      // 覆盖每个被写文件的父目录），这里逐文件再 sync 一次目录在 10 万文件规模上
      // 就是 10 万次多余 fsync。
      //
      // 代价是崩溃窗口：目录项从"每个文件写完立即持久"推迟到 `copyMissing` 结束。
      // 中途崩溃时已复制文件的目录项可能丢失，恢复会**重新复制**（`verifyPartialTarget`
      // 接受子集、`copyMissing` 补齐），不会出现"可见但内容错"的文件——多复制、
      // 不会多丢。
    }
  }
  // Reused files may have been copied just before a previous fsync failure; sync them again.
  for (const entry of snapshot.entries) {
    const path = entry.path ? join(target, entry.path) : target;
    if (entry.kind === 'file') syncFile(path);
  }
  for (const entry of [...snapshot.entries].reverse()) {
    const path = entry.path ? join(target, entry.path) : target;
    if (entry.kind === 'directory') syncDirectory(path);
  }
  syncDirectory(dirname(target));
}

/**
 * 粗粒度证据（产物条目）的恢复：整树复制，保留符号链接与权限，源备份保持不动。
 *
 * 产物没有逐文件快照，因此不做"已有目标逐文件比对"，只接受两种情况：目标不存在
 * （整树复制后按快照校验），或目标已与快照完全一致（重复恢复幂等）。目标有任何
 * 其它内容一律拒绝，绝不覆盖。
 */
function copyMissingCoarse(
  source: string,
  target: string,
  snapshot: CoarsePayloadSnapshot,
  rootCreated: () => void,
): void {
  const copy = (from: string, to: string, root: boolean): void => {
    assertSafeAncestors(dirname(to));
    const stat = lstatSync(from);
    const kind = stat.isSymbolicLink() ? 'symlink' : stat.isDirectory() ? 'directory' : 'file';
    const existing = lstatSync(to, { throwIfNoEntry: false });
    if (existing) {
      // 已存在的内容必须与备份一致，否则拒绝（绝不覆盖用户内容）。
      const existingKind = existing.isSymbolicLink()
        ? 'symlink'
        : existing.isDirectory()
          ? 'directory'
          : 'file';
      if (
        existingKind !== kind ||
        (kind !== 'directory' &&
          (existing.size !== stat.size || (existing.mode & 0o7777) !== (stat.mode & 0o7777)))
      )
        invalid('目标有新增/不同内容，拒绝自动认领或覆盖', to);
      if (kind === 'directory')
        for (const name of readdirSync(from).sort()) copy(join(from, name), join(to, name), false);
      return;
    }
    if (kind === 'symlink') {
      symlinkSync(readlinkSync(from), to);
      return;
    }
    if (kind === 'directory') {
      mkdirSync(to, { mode: stat.mode & 0o7777 });
      if (root) rootCreated();
      for (const name of readdirSync(from).sort()) copy(join(from, name), join(to, name), false);
      // 目录权限在子项写完后再收紧，避免只读目录挡住复制。
      chmodSync(to, stat.mode & 0o7777);
      return;
    }
    copyFileSync(from, to, constants.COPYFILE_EXCL);
    chmodSync(to, stat.mode & 0o7777);
  };
  copy(source, target, true);
  syncDirectory(dirname(target));
  verifyCoarsePayloadSnapshot(target, snapshot);
}

function skipped(item: RestorePlanItem, reason: string): RestoreItemResult {
  return {
    itemId: item.itemId,
    name: item.name,
    kind: item.kind,
    outcome: 'skipped',
    reason,
    phase: 'planned',
    backupReleased: false,
  };
}
function decide(
  item: RestorePlanItem,
  decision: RestoreDecision,
): { target: string; mode: RestoreMode; explicit: boolean } | undefined {
  if (!decision || typeof decision !== 'object') return undefined;
  if (decision.action === 'restore')
    return { target: item.targetPath, mode: item.restoreMode ?? 'branch', explicit: false };
  if (decision.action === 'restore_to_new_path') {
    if (
      typeof decision.path !== 'string' ||
      !isAbsolute(decision.path) ||
      (decision.mode !== undefined && decision.mode !== 'branch' && decision.mode !== 'detached')
    )
      return undefined;
    if (item.kind === 'artifact' && decision.mode === 'detached') return undefined;
    return { target: resolve(decision.path), mode: decision.mode ?? 'branch', explicit: true };
  }
  if (decision.action === 'restore_detached' && item.kind === 'worktree') {
    if (
      decision.path !== undefined &&
      (typeof decision.path !== 'string' || !isAbsolute(decision.path))
    )
      return undefined;
    return {
      target: decision.path === undefined ? item.targetPath : resolve(decision.path),
      mode: 'detached',
      explicit: true,
    };
  }
  return undefined;
}

/** Caller owns guard lifecycle. Each item is re-planned; journal history is never discarded. */
export function executeRestore(input: ExecuteRestoreInput): RestoreOutcome {
  const { batch, plan, decisions, store, now } = input;
  const results: RestoreItemResult[] = [];
  const outcome: RestoreOutcome = {
    batchId: batch.manifest.batchId,
    results,
    interrupted: false,
    status: 'completed',
  };
  let journal: RestoreJournal;
  try {
    journal = loadJournal(batch, store, now);
  } catch (error) {
    return {
      ...outcome,
      interrupted: true,
      status: 'interrupted',
      error: errorText(error),
      results: plan.items.map(item => skipped(item, 'needs_decision')),
    };
  }
  for (const planned of plan.items) {
    const decision = decisions.get(planned.itemId);
    if (!decision || decision.action === 'skip') {
      results.push(skipped(planned, decision ? 'user_skipped' : 'needs_decision'));
      continue;
    }
    const entry = batch.manifest.items.find(item => item.name === planned.itemId);
    if (!entry || plan.batchId !== batch.manifest.batchId || !plan.roots?.length) {
      results.push(skipped(planned, 'needs_decision'));
      continue;
    }
    const options = { roots: plan.roots, store, onConflict: plan.onConflict };
    const context = readPlanningContext(batch, store);
    const fresh = evaluateItem(batch, entry, options, context);
    const choice = decide(fresh, decision);
    if (!choice || (decision.action === 'restore' && fresh.verdict !== 'ready')) {
      results.push(skipped(fresh, 'needs_decision'));
      continue;
    }
    const item = evaluateItem(batch, entry, options, context, choice);
    if (item.verdict !== 'ready') {
      results.push(skipped(item, 'needs_decision'));
      continue;
    }
    const source = payloadPath(batch, entry);
    const target = item.targetPath;
    const mode = item.restoreMode!;
    const budget = new ScanBudget();
    let commitWritePending = false;
    try {
      // Verify again immediately before the first side effect; manifest is not authorization.
      authorize(plan.roots, item.originalPath, batch, store);
      authorize(plan.roots, target, batch, store);
      validateManifest(batch, entry);
      verifyPayloadEvidence(source, entry.payloadSnapshot!, {
        skipRootGit: item.kind === 'worktree',
      });
      const previous = journal.items.find(record => record.itemId === item.itemId);
      const resumed = item.resume && canResume(previous, entry, target, mode, budget, source);
      if (present(target) && !resumed) {
        results.push(skipped(item, 'needs_decision'));
        continue;
      }
      if (resumed && (previous?.phase === 'committed' || previous?.phase === 'cleanup_pending')) {
        // Fully verified committed target: no add, read-tree or refs mutation on repeated restore.
        results.push({
          itemId: item.itemId,
          name: item.name,
          kind: item.kind,
          outcome: 'restored',
          reason: 'already_restored_retained',
          path: target,
          registered: item.kind === 'worktree',
          backupReleased: false,
          phase: 'committed',
        });
        continue;
      }
      if (!resumed) {
        record(journal, item, 'payload_ready', { error: undefined });
        store.write(journal);
      }
      const rootCreated = () => {
        record(journal, item, item.kind === 'worktree' ? 'registered' : 'payload_ready', {
          targetIdentity: identity(lstatSync(target)),
          error: undefined,
        });
        store.write(journal);
      };
      if (item.kind === 'worktree') {
        // validateManifest 已保证 worktree 条目是完整快照；这里收窄类型供逐文件操作使用。
        const worktreeSnapshot = entry.payloadSnapshot as PayloadSnapshot;
        let facts = inspectWorktree(entry, budget);
        if (!facts.originalOidExists) {
          if (mode !== 'detached' || !entry.objectArchive || !entry.objectArchiveDigest)
            invalid('缺失原提交需要明确 detached 与完整存档');
          importObjectArchive({
            primary: entry.primary!,
            archive: join(batch.filesDir, entry.objectArchive),
            oid: entry.originalOid!,
            scratch: join(store.dir, `.objects-${item.itemId}-${randomUUID()}`),
            expectedDigest: entry.objectArchiveDigest,
            budget,
          });
          facts = inspectWorktree(entry, budget);
        }
        if (!resumed) {
          // No filters or hooks are run, and the short branch name preserves Git occupancy checks.
          git(
            entry.primary!,
            [
              'worktree',
              'add',
              '--no-checkout',
              ...(mode === 'detached' ? ['--detach'] : []),
              target,
              mode === 'detached' ? entry.originalOid! : entry.branch!,
            ],
            budget,
          );
          // Record target immediately even if discovering admin/HEAD subsequently fails.
          record(journal, item, 'registered', { targetIdentity: identity(lstatSync(target)) });
          store.write(journal);
          const rootFd = openSync(
            target,
            constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
          );
          try {
            if (
              identity(fstatSync(rootFd)) !==
              journal.items.find(candidate => candidate.itemId === item.itemId)!.targetIdentity
            )
              invalid('新目标身份变化', target);
            fchmodSync(rootFd, worktreeSnapshot.entries[0]!.mode);
            fsyncSync(rootFd);
          } finally {
            closeSync(rootFd);
          }
          syncDirectory(dirname(target));
          facts = inspectWorktree(entry, budget);
          const registration = registrationIdentity(target, facts);
          record(journal, item, 'registered', registration);
          store.write(journal);
        }
        const registration = journal.items.find(record => record.itemId === item.itemId)!;
        // Resume never modifies index before target/admin/common/HEAD/branch and partial contents prove ownership.
        verifyRegistration(target, entry, mode, registration, budget);
        verifyPartialTarget(target, entry.payloadSnapshot!, 'worktree');
        git(target, ['read-tree', entry.originalOid!], budget);
      }
      if (isCoarsePayload(entry.payloadSnapshot!))
        copyMissingCoarse(source, target, entry.payloadSnapshot!, rootCreated);
      else copyMissing(source, target, entry.payloadSnapshot!, item.kind, rootCreated);
      verifyPayloadEvidence(source, entry.payloadSnapshot!, {
        skipRootGit: item.kind === 'worktree',
      });
      verifyPayloadEvidence(target, entry.payloadSnapshot!, {
        skipRootGit: item.kind === 'worktree',
      });
      if (item.kind === 'worktree') {
        const registration = journal.items.find(record => record.itemId === item.itemId)!;
        verifyRegistration(target, entry, mode, registration, budget);
        syncFile(join(target, '.git'));
        syncFile(join(registration.adminPath!, 'HEAD'));
        syncFile(join(registration.adminPath!, 'index'));
        syncDirectory(registration.adminPath!);
        syncDirectory(dirname(registration.adminPath!));
      }
      record(journal, item, 'verified', {
        targetIdentity: identity(lstatSync(target)),
        error: undefined,
      });
      store.write(journal);
      record(journal, item, 'committed');
      commitWritePending = true;
      store.write(journal);
      commitWritePending = false;
      // Git registration/common ref durability cannot be proven atomically by this route.
      // Keep payload, admin archive, object archive and successful scratch until batch retention purge.
      results.push({
        itemId: item.itemId,
        name: item.name,
        kind: item.kind,
        outcome: 'restored',
        path: target,
        registered: item.kind === 'worktree',
        backupReleased: false,
        phase: 'committed',
      });
    } catch (error) {
      const message = errorText(error);
      record(journal, item, 'failed', {
        error: message,
        ...(commitWritePending ? { lastSafePhase: 'verified' as const } : {}),
      });
      try {
        store.write(journal);
      } catch {
        /* Persistent guard and last durable journal retain recovery protection. */
      }
      const progress = journal.items.find(record => record.itemId === item.itemId);
      results.push({
        itemId: item.itemId,
        name: item.name,
        kind: item.kind,
        outcome: 'failed',
        path: target,
        reason: message,
        registered:
          item.kind === 'worktree' &&
          Boolean(
            progress?.adminIdentity ||
            ['registered', 'verified', 'committed', 'cleanup_pending'].includes(
              progress?.lastSafePhase ?? 'planned',
            ),
          ),
        backupReleased: false,
        phase: 'failed',
      });
      // Absolutely no worktree remove, rm, unlink, reset or ref repair on failure/unknown content.
      outcome.interrupted = true;
      outcome.error = message;
      break;
    }
  }
  if (outcome.interrupted) {
    const started = new Set(results.map(result => result.itemId));
    for (const item of plan.items)
      if (!started.has(item.itemId))
        results.push({ ...skipped(item, 'interrupted'), outcome: 'pending' });
  }
  outcome.status = deriveRestoreStatus(results, outcome.interrupted);
  return outcome;
}
