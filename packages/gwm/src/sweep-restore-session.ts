import { GwmError } from './errors.js';
import type { RestoreJournalStore } from './sweep-restore-journal.js';
import {
  executeRestore,
  planRestore,
  type RestoreDecision,
  type RestoreItemResult,
  type RestorePlan,
  type RestorePlanItem,
  type RestorePlanOptions,
} from './sweep-restore.js';
import type { TrashBatch } from './sweep-trash.js';

export interface RestoreSessionResult {
  batchId: string;
  status: 'completed' | 'partial' | 'empty' | 'cancelled' | 'interrupted';
  results: RestoreItemResult[];
  interrupted: boolean;
  error?: string;
  graceUntil?: string;
  protected: boolean;
  /** 状态读取也失败时如实报告未知，不宣称已经解除或仍有 guard。 */
  protectionUnknown?: boolean;
}

export interface RestoreSessionInput {
  /** Frozen physical batch, not a second resolution of `latest`. */
  loadBatch: () => TrashBatch;
  initialPlan: RestorePlan;
  options: RestorePlanOptions;
  store: RestoreJournalStore;
  withLock: <T>(action: () => T) => T;
  now: () => number;
  retentionMs: number;
  automatic: boolean;
  confirmPlan: (plan: RestorePlan, changed: boolean) => Promise<boolean>;
  decide: (item: RestorePlanItem) => Promise<RestoreDecision | 'stop'>;
  /** Display an explicit alternative path/registration mode before executing. */
  confirmAlternative: (item: RestorePlanItem, decision: RestoreDecision) => Promise<boolean>;
}

function pending(item: RestorePlanItem, reason: string): RestoreItemResult {
  return {
    itemId: item.itemId,
    name: item.name,
    kind: item.kind,
    outcome: 'pending',
    phase: 'planned',
    reason,
  };
}

/**
 * All confirmations happen outside the execution lock. Once any execution starts,
 * a durable guard remains while waiting for later decisions. A changed plan is
 * never executed under a previous confirmation.
 */
export async function runRestoreSession(input: RestoreSessionInput): Promise<RestoreSessionResult> {
  const { initialPlan, store, withLock, loadBatch, options, now } = input;
  const result: RestoreSessionResult = {
    batchId: initialPlan.batchId,
    status: 'completed',
    results: [],
    interrupted: false,
    protected: false,
  };
  let accepted = initialPlan;
  if (!input.automatic && !(await input.confirmPlan(accepted, false))) {
    result.status = 'cancelled';
    result.results = accepted.items.map(item => pending(item, 'cancelled'));
    return result;
  }

  // Recheck the complete plan after the initial confirmation and before any writes.
  for (let attempts = 0; ; attempts++) {
    const current = withLock(() => {
      const batch = loadBatch();
      const replanned = planRestore(batch, { ...options, store });
      if (JSON.stringify(replanned) === JSON.stringify(accepted) && replanned.items.length > 0) {
        // Protect the accepted batch before releasing the lock for the first issue prompt.
        store.beginGuard(now());
        if (!store.read())
          store.write({
            version: 1,
            operationId: store.guardOperationId()!,
            batchId: batch.manifest.batchId,
            batchDir: batch.filesDir,
            createdAt: new Date(now()).toISOString(),
            updatedAt: new Date(now()).toISOString(),
            items: [],
          });
      }
      return replanned;
    });
    if (JSON.stringify(current) === JSON.stringify(accepted)) break;
    accepted = current;
    if (attempts >= 8)
      throw new GwmError('CONFIRMATION_REQUIRED', '恢复计划持续变化，请稍后重试', {
        plan: current,
      });
    if (!input.automatic && !(await input.confirmPlan(current, true))) {
      result.status = 'cancelled';
      result.results = current.items.map(item => pending(item, 'cancelled'));
      return result;
    }
  }

  let stopped = false;
  let started = false;
  for (const original of accepted.items) {
    if (stopped) {
      result.results.push(
        pending(original, result.status === 'cancelled' ? 'cancelled' : 'interrupted'),
      );
      continue;
    }
    let executedOutcome: ReturnType<typeof executeRestore> | undefined;
    try {
      for (let attempts = 0; ; attempts++) {
        executedOutcome = undefined;
        const currentPlan = withLock(() => planRestore(loadBatch(), { ...options, store }));
        const item = currentPlan.items.find(candidate => candidate.itemId === original.itemId);
        if (!item)
          throw new GwmError('STATE_INVALID', '批次条目在执行前消失', { itemId: original.itemId });
        let decision: RestoreDecision | 'stop';
        if (item.verdict === 'blocked') {
          const changed = JSON.stringify(item) !== JSON.stringify(original);
          decision = !input.automatic && changed ? await input.decide(item) : { action: 'skip' };
          // A new blocker can be acknowledged or stop the run, never bypassed.
          if (decision !== 'stop') decision = { action: 'skip' };
        } else if (item.verdict === 'ready') decision = { action: 'restore' };
        else decision = input.automatic ? { action: 'skip' } : await input.decide(item);
        if (decision === 'stop') {
          result.status = 'cancelled';
          stopped = true;
          result.results.push(pending(item, 'cancelled'));
          break;
        }
        if (decision.action === 'skip') {
          result.results.push({
            itemId: item.itemId,
            name: item.name,
            kind: item.kind,
            outcome: 'skipped',
            phase: 'planned',
            reason: item.reason ?? (input.automatic ? 'safe_default_skip' : 'user_skipped'),
          });
          break;
        }
        if (
          decision.action !== 'restore' &&
          !input.automatic &&
          !(await input.confirmAlternative(item, decision))
        ) {
          result.status = 'cancelled';
          stopped = true;
          result.results.push(pending(item, 'cancelled'));
          break;
        }
        const captured = JSON.stringify(item);
        const execution = withLock(() => {
          const currentBatch = loadBatch();
          const latest = planRestore(currentBatch, { ...options, store });
          const refreshed = latest.items.find(candidate => candidate.itemId === item.itemId);
          if (!refreshed || JSON.stringify(refreshed) !== captured)
            return { changed: true as const };
          store.beginGuard(now());
          started = true;
          // Persist a real operation-bound journal even when execution later skips.
          const existing = store.read();
          if (!existing)
            store.write({
              version: 1,
              operationId: store.guardOperationId()!,
              batchId: latest.batchId,
              batchDir: currentBatch.filesDir,
              createdAt: new Date(now()).toISOString(),
              updatedAt: new Date(now()).toISOString(),
              items: [],
            });
          const single = { ...latest, items: [refreshed] };
          // Capture before the lock wrapper's finally runs. Unlock I/O can throw
          // after the action completed and must not erase committed item results.
          executedOutcome = executeRestore({
            batch: currentBatch,
            plan: single,
            decisions: new Map([[item.itemId, decision]]),
            store,
            now: now(),
          });
          return { changed: false as const, outcome: executedOutcome };
        });
        if (execution.changed) {
          if (attempts >= 8) {
            result.results.push({
              itemId: item.itemId,
              name: item.name,
              kind: item.kind,
              outcome: 'skipped',
              phase: 'planned',
              reason: 'changed_repeatedly',
            });
            break;
          }
          // Loop outside the lock: reclassify and ask about every newly observed problem.
          continue;
        }
        result.results.push(...execution.outcome.results);
        if (
          execution.outcome.interrupted ||
          execution.outcome.results.some(entry => entry.outcome === 'failed')
        ) {
          stopped = true;
          result.interrupted = true;
          result.status = 'interrupted';
          result.error = execution.outcome.error;
        } else if (
          execution.outcome.results.some(entry => entry.outcome === 'skipped') &&
          !input.automatic
        ) {
          // An execution-time conflict is not silently consumed. Ask on the new facts.
          result.results = result.results.filter(entry => entry.itemId !== item.itemId);
          if (attempts < 8) continue;
          result.results.push({
            itemId: item.itemId,
            name: item.name,
            kind: item.kind,
            outcome: 'skipped',
            phase: 'planned',
            reason: 'changed_repeatedly',
          });
        }
        break;
      }
    } catch (error) {
      stopped = true;
      result.interrupted = true;
      result.status = 'interrupted';
      result.error = error instanceof Error ? error.message : String(error);
      if (executedOutcome) {
        const reported = new Set(result.results.map(entry => entry.itemId));
        result.results.push(
          ...executedOutcome.results.filter(entry => !reported.has(entry.itemId)),
        );
      } else {
        result.results.push({
          itemId: original.itemId,
          name: original.name,
          kind: original.kind,
          outcome: 'failed',
          phase: 'failed',
          reason: result.error,
        });
      }
    }
  }

  // Final state writes and guard release must share the purge/restore lock.
  // A bookkeeping failure must not discard the already executed per-item results.
  try {
    withLock(() => {
      const batch = loadBatch();
      const journal = store.read();
      const existingGuard = store.guardOperationId();
      const retained = batch.manifest.items.length > 0;
      if (started || retained || journal || existingGuard) {
        if (!existingGuard) store.beginGuard(now());
        const current = store.read() ?? {
          version: 1 as const,
          operationId: store.guardOperationId()!,
          batchId: batch.manifest.batchId,
          batchDir: batch.filesDir,
          createdAt: new Date(now()).toISOString(),
          updatedAt: new Date(now()).toISOString(),
          items: [],
        };
        if (retained) {
          current.graceUntil = new Date(now() + input.retentionMs).toISOString();
          result.graceUntil = current.graceUntil;
        }
        store.write(current);
        const historicalFailure = current.items.some(
          item => item.phase !== 'committed' && item.phase !== 'cleanup_pending',
        );
        if (!result.interrupted && !historicalFailure) store.releaseGuard({ verified: true });
        result.protected = Boolean(store.guardOperationId());
      }
    });
  } catch (error) {
    result.interrupted = true;
    result.status = 'interrupted';
    const message = error instanceof Error ? error.message : String(error);
    result.error = result.error
      ? `${result.error}；恢复收尾失败：${message}`
      : `恢复收尾失败：${message}`;
    // Do not retry release/discard after an uncertain final write. Inspect only.
    try {
      result.protected = Boolean(store.guardOperationId());
    } catch {
      result.protectionUnknown = true;
    }
  }
  if (result.status !== 'cancelled' && !result.interrupted) {
    result.status =
      result.results.length === 0
        ? 'empty'
        : result.results.some(item => item.outcome !== 'restored')
          ? 'partial'
          : 'completed';
  }
  return result;
}
