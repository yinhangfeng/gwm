import { randomUUID } from 'node:crypto';
import { lstatSync, readdirSync, rmdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ensurePrivateStateDirectory } from './state-dir.js';
import {
  assertPrivateDirectory,
  fsyncPrivateDirectory,
  isRecord,
  privateError,
  readPrivateJson,
  unlinkPrivateJson,
  validAbsolutePath,
  validBatchId,
  validIdentity,
  validItemName,
  validTimestamp,
  writePrivateJsonDurable,
} from './sweep-private.js';

export const RESTORE_JOURNAL_VERSION = 1;

export type RestorePhase =
  | 'planned'
  | 'payload_ready'
  | 'registered'
  | 'verified'
  | 'committed'
  | 'cleanup_pending'
  | 'failed'
  | 'interrupted';

const PHASES: ReadonlySet<string> = new Set([
  'planned',
  'payload_ready',
  'registered',
  'verified',
  'committed',
  'cleanup_pending',
  'failed',
  'interrupted',
]);
const TERMINAL_OK: ReadonlySet<RestorePhase> = new Set(['committed', 'cleanup_pending']);

export interface RestoreItemRecord {
  itemId: string;
  kind: 'artifact' | 'worktree';
  originalPath: string;
  phase: RestorePhase;
  targetPath?: string;
  payloadStage?: string;
  registeredStage?: string;
  adminPath?: string;
  adminIdentity?: string;
  targetIdentity?: string;
  originalOid?: string;
  branch?: string;
  error?: string;
  restoreMode?: 'branch' | 'detached';
  sourceDigest?: string;
  lastSafePhase?: RestorePhase;
}

export interface RestoreJournal {
  version: 1;
  operationId: string;
  batchId: string;
  batchDir: string;
  createdAt: string;
  updatedAt: string;
  items: RestoreItemRecord[];
  graceUntil?: string;
  /** 显式 unprotect 的审计标记；保留失败历史而非删除日志。 */
  abandonedAt?: string;
}

interface RecoveryGuard {
  version: 1;
  operationId: string;
  batchId: string;
  createdAt: string;
}

function validOperationId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
}

function validateGuard(value: unknown, path: string, batchId: string): RecoveryGuard {
  if (
    !isRecord(value) ||
    Object.keys(value).some(
      key => !['version', 'operationId', 'batchId', 'createdAt'].includes(key),
    ) ||
    value.version !== 1 ||
    value.batchId !== batchId ||
    !validOperationId(value.operationId) ||
    !validTimestamp(value.createdAt)
  )
    privateError(path, '恢复保护文件字段或批次绑定无效');
  return value as unknown as RecoveryGuard;
}

function validateJournal(value: unknown, path: string, batchId: string): RestoreJournal {
  const fail = () => privateError(path, '恢复日志字段或批次绑定无效，保留审计');
  if (
    !isRecord(value) ||
    Object.keys(value).some(
      key =>
        ![
          'version',
          'operationId',
          'batchId',
          'batchDir',
          'createdAt',
          'updatedAt',
          'items',
          'graceUntil',
          'abandonedAt',
        ].includes(key),
    ) ||
    value.version !== 1 ||
    value.batchId !== batchId ||
    !validOperationId(value.operationId) ||
    !validAbsolutePath(value.batchDir) ||
    !validTimestamp(value.createdAt) ||
    !validTimestamp(value.updatedAt) ||
    Date.parse(value.updatedAt) < Date.parse(value.createdAt) ||
    !Array.isArray(value.items) ||
    value.items.length > 100_000 ||
    (value.graceUntil !== undefined && !validTimestamp(value.graceUntil)) ||
    (value.abandonedAt !== undefined && !validTimestamp(value.abandonedAt))
  )
    fail();
  const journal = value as unknown as RestoreJournal;
  const ids = new Set<string>();
  const sources = new Set<string>();
  for (const item of journal.items) {
    if (
      !isRecord(item) ||
      Object.keys(item).some(
        key =>
          ![
            'itemId',
            'kind',
            'originalPath',
            'phase',
            'targetPath',
            'payloadStage',
            'registeredStage',
            'adminPath',
            'adminIdentity',
            'targetIdentity',
            'originalOid',
            'branch',
            'error',
            'restoreMode',
            'sourceDigest',
            'lastSafePhase',
          ].includes(key),
      ) ||
      !validItemName(item.itemId) ||
      !['artifact', 'worktree'].includes(item.kind) ||
      !validAbsolutePath(item.originalPath) ||
      !validItemName(item.originalPath.split('/').at(-1)) ||
      !PHASES.has(item.phase) ||
      ids.has(item.itemId) ||
      sources.has(item.originalPath)
    )
      fail();
    ids.add(item.itemId);
    sources.add(item.originalPath);
    for (const key of ['targetPath', 'payloadStage', 'registeredStage', 'adminPath'] as const)
      if (item[key] !== undefined && !validAbsolutePath(item[key])) fail();
    for (const key of ['adminIdentity', 'targetIdentity'] as const)
      if (item[key] !== undefined && !validIdentity(item[key])) fail();
    if (item.originalOid !== undefined && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(item.originalOid))
      fail();
    if (item.restoreMode !== undefined && !['branch', 'detached'].includes(item.restoreMode))
      fail();
    if (item.kind === 'artifact' && item.restoreMode === 'detached') fail();
    if (item.sourceDigest !== undefined && !/^[0-9a-f]{64}$/.test(item.sourceDigest)) fail();
    if (item.lastSafePhase !== undefined && !PHASES.has(item.lastSafePhase)) fail();
    for (const key of ['branch', 'error'] as const)
      if (item[key] !== undefined && (typeof item[key] !== 'string' || item[key].includes('\0')))
        fail();
    if (
      item.kind === 'artifact' &&
      ['registeredStage', 'adminPath', 'adminIdentity', 'originalOid', 'branch'].some(
        key => item[key as keyof RestoreItemRecord] !== undefined,
      )
    )
      fail();
  }
  return journal;
}

export interface RestoreJournalStore {
  dir: string;
  guardPath: string;
  journalPath: string;
  beginGuard(now: number): void;
  guardOperationId(): string | undefined;
  write(journal: RestoreJournal): void;
  read(): RestoreJournal | undefined;
  /** 显式确认且本实例 durable 写成功的 terminal journal 才能解除。无参数一律拒绝。 */
  releaseGuard(confirmation?: { verified: true }): void;
  /** 显式 unprotect：清 grace、持久 abandonedAt，保留所有失败审计，随后解除 guard。 */
  abandonGuard(now?: number): void;
  /** 仅批次实际 purge 后可调用；不删除仍受保护、损坏或含未知文件的审计。 */
  discard(): void;
}

export function restoreJournalStore(root: string, batchId: string): RestoreJournalStore {
  if (!validAbsolutePath(root) || !validBatchId(batchId))
    privateError(root, '非法恢复状态根或批次标识');
  const dir = join(root, 'restore', batchId);
  const guardPath = join(dir, 'guard.json');
  const journalPath = join(dir, 'journal.json');
  const levels = [root, join(root, 'restore'), dir];
  const ensure = () => {
    for (const level of levels) ensurePrivateStateDirectory(level);
  };
  const check = () => {
    for (const level of levels) if (!assertPrivateDirectory(level)) return false;
    return true;
  };
  let durableJournal: string | undefined;
  const guard = (): RecoveryGuard | undefined => {
    if (!check()) return undefined;
    const value = readPrivateJson(guardPath);
    return value === undefined ? undefined : validateGuard(value, guardPath, batchId);
  };
  const read = (): RestoreJournal | undefined => {
    if (!check()) return undefined;
    const value = readPrivateJson(journalPath);
    const activeGuard = guard();
    if (value === undefined) return undefined;
    const journal = validateJournal(value, journalPath, batchId);
    if (activeGuard && journal.operationId !== activeGuard.operationId)
      privateError(journalPath, '恢复日志与 guard 的操作标识不匹配');
    return journal;
  };
  return {
    dir,
    guardPath,
    journalPath,
    beginGuard(now) {
      ensure();
      const existingGuard = guard();
      const existingJournal = read();
      // existing corrupt 从未等同成功；重复进入必须验证日志与guard绑定。
      if (existingGuard) return;
      const next: RecoveryGuard = {
        version: 1,
        operationId: existingJournal?.operationId ?? randomUUID(),
        batchId,
        createdAt: new Date(now).toISOString(),
      };
      validateGuard(next, guardPath, batchId);
      writePrivateJsonDurable(guardPath, next);
    },
    guardOperationId() {
      return guard()?.operationId;
    },
    write(journal) {
      ensure();
      const previous = read();
      const activeGuard = guard();
      const next: RestoreJournal = { ...journal, updatedAt: new Date(Date.now()).toISOString() };
      if (activeGuard) delete next.abandonedAt;
      validateJournal(next, journalPath, batchId);
      if (
        (activeGuard && next.operationId !== activeGuard.operationId) ||
        (previous &&
          (next.operationId !== previous.operationId ||
            next.batchDir !== previous.batchDir ||
            next.createdAt !== previous.createdAt))
      )
        privateError(journalPath, '不得覆盖已有恢复操作的身份');
      durableJournal = undefined;
      writePrivateJsonDurable(journalPath, next);
      durableJournal = JSON.stringify(next);
    },
    read,
    releaseGuard(confirmation) {
      if (confirmation?.verified !== true)
        privateError(guardPath, '解除 guard 需要显式 verified 确认或 abandonGuard');
      const activeGuard = guard();
      const journal = read();
      if (!activeGuard) return;
      if (
        !journal ||
        journal.items.some(item => !TERMINAL_OK.has(item.phase)) ||
        durableJournal !== JSON.stringify(journal)
      )
        privateError(guardPath, '恢复尚未完成或本实例未验证 durable journal 写入，拒绝解除 guard');
      unlinkPrivateJson(guardPath);
    },
    abandonGuard(now = Date.now()) {
      if (!check()) return;
      const activeGuard = guard();
      const previous = read();
      // 没有 journal 也要留下显式弃置记录，而非静默销毁唯一审计。
      const journal: RestoreJournal = previous ?? {
        version: 1,
        operationId: activeGuard?.operationId ?? randomUUID(),
        batchId,
        batchDir: dir,
        createdAt: activeGuard?.createdAt ?? new Date(now).toISOString(),
        updatedAt: new Date(now).toISOString(),
        items: [],
      };
      const next = {
        ...journal,
        updatedAt: new Date(now).toISOString(),
        abandonedAt: new Date(now).toISOString(),
      };
      delete next.graceUntil;
      validateJournal(next, journalPath, batchId);
      writePrivateJsonDurable(journalPath, next);
      durableJournal = JSON.stringify(next);
      if (activeGuard) unlinkPrivateJson(guardPath);
    },
    discard() {
      if (!check()) return;
      const names = readdirSync(dir);
      if (names.some(name => name !== 'journal.json' && name !== 'guard.json'))
        privateError(dir, '审计目录含未知文件，拒绝清理');
      const activeGuard = guard();
      const journal = read();
      if (
        activeGuard ||
        (journal &&
          !journal.abandonedAt &&
          journal.items.some(item => !TERMINAL_OK.has(item.phase)))
      )
        privateError(dir, '恢复仍受保护，拒绝销毁审计');
      if (journal) unlinkPrivateJson(journalPath);
      // 从不 unlink symlink/未知guard；rmdir仅空目录。
      if (lstatSync(guardPath, { throwIfNoEntry: false }))
        privateError(guardPath, '未知恢复保护残留');
      rmdirSync(dir);
      fsyncPrivateDirectory(dirname(dir));
    },
  };
}

export function recoveryPendingReason(
  root: string,
  batchId: string,
  now = Date.now(),
): string | undefined {
  let store: RestoreJournalStore;
  try {
    store = restoreJournalStore(root, batchId);
  } catch {
    return 'recovery_guard_corrupt';
  }
  let activeGuard: string | undefined;
  try {
    activeGuard = store.guardOperationId();
  } catch {
    return 'recovery_guard_corrupt';
  }
  if (activeGuard) return 'recovery_in_progress';
  let journal: RestoreJournal | undefined;
  try {
    journal = store.read();
  } catch {
    return 'recovery_journal_corrupt';
  }
  if (!journal || journal.abandonedAt) return undefined;
  if (journal.items.some(item => !TERMINAL_OK.has(item.phase))) return 'recovery_incomplete';
  if (journal.graceUntil && now < Date.parse(journal.graceUntil)) return 'recovery_grace';
  return undefined;
}
