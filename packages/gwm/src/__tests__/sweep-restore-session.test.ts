import { Command } from 'commander';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { registerSweepCommands } from '../sweep-commands.js';
import { createSweepStateRepository } from '../sweep-state.js';
import {
  addToTrashBatch,
  createTrashBatch,
  listTrashBatches,
  purgeTrashBatches,
} from '../sweep-trash.js';
import { recoveryPendingReason, restoreJournalStore } from '../sweep-restore-journal.js';

const parent = resolve('.scratch/fix-mr6/session-fixtures');
const fixtures: string[] = [];
const oldXdg = process.env.XDG_DATA_HOME;
const oldExit = process.exitCode;
afterEach(() => {
  if (oldXdg === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = oldXdg;
  process.exitCode = oldExit;
  for (const path of fixtures.splice(0)) {
    const rel = relative(parent, path);
    if (!rel || rel.startsWith('..')) throw new Error('Unsafe fixture cleanup');
    rmSync(path, { recursive: true, force: true });
  }
});

function fixture(names = ['dist']) {
  mkdirSync(parent, { recursive: true });
  const base = mkdtempSync(join(parent, 'run-'));
  fixtures.push(base);
  process.env.XDG_DATA_HOME = join(base, 'xdg');
  const root = join(base, 'xdg', 'Trash');
  const batch = createTrashBatch({
    roots: [base],
    now: Date.now(),
    location: {
      kind: 'freedesktop',
      filesDir: join(root, 'files'),
      infoDir: join(root, 'info'),
      home: true,
    },
  });
  for (const name of names) {
    const target = join(base, name);
    mkdirSync(target);
    writeFileSync(join(target, 'saved.txt'), `${name}\n`);
    addToTrashBatch(batch, target, { originalPath: target, kind: 'artifact' });
  }
  const state = createSweepStateRepository(join(base, 'state'));
  const config = join(base, 'sweep.json');
  writeFileSync(config, JSON.stringify({ version: 2, roots: [base], artifacts: [] }));
  return { base, root, batch, state, config };
}

function cli(
  f: ReturnType<typeof fixture>,
  answers: (string | undefined)[] = [],
  onQuestion?: (prompt: string) => void,
) {
  const program = new Command();
  const json: unknown[] = [];
  const text: string[] = [];
  const prompts: string[] = [];
  registerSweepCommands(program, {
    state: f.state,
    json: value => json.push(value),
    text: value => text.push(value),
    isInteractive: () => true,
    question: async prompt => {
      prompts.push(prompt);
      onQuestion?.(prompt);
      return answers.shift();
    },
  });
  const run = (args: string[]) =>
    program.parseAsync(['node', 'gwm', 'sweep', 'trash', ...args, '--config', f.config]);
  return { run, json, text, prompts };
}

describe('restore session safety and result contract', () => {
  it('emits one JSON result and nonzero partial exit when every item is skipped', async () => {
    const f = fixture();
    mkdirSync(join(f.base, 'dist'));
    writeFileSync(join(f.base, 'dist', 'new.txt'), 'new');
    const c = cli(f);
    await c.run(['restore', f.batch.manifest.batchId, '--yes', '--json']);
    expect(c.text).toEqual([]);
    expect(c.json).toHaveLength(1);
    expect(c.json[0]).toMatchObject({
      status: 'partial',
      outcome: { results: [{ outcome: 'skipped' }] },
    });
    expect(process.exitCode).toBe(1);
    expect(c.prompts).toEqual([]);
    const reason = recoveryPendingReason(f.state.root, f.batch.manifest.batchId);
    expect(reason).toBe('recovery_grace');
    const purged = purgeTrashBatches({
      retentionMs: 0,
      now: Date.now(),
      roots: [f.root],
      protectedReason: id => recoveryPendingReason(f.state.root, id),
    });
    expect(purged.removed).toBe(0);
    expect(readFileSync(join(f.base, 'dist', 'new.txt'), 'utf8')).toBe('new');
  });

  it('resumes through the real CLI from an execution-generated failure journal', async () => {
    const f = fixture();
    const { executeRestore, planRestore } = await import('../sweep-restore.js');
    const store = restoreJournalStore(f.state.root, f.batch.manifest.batchId);
    store.beginGuard(Date.now());
    let injected = false;
    const faultingStore = {
      ...store,
      write: (journal: Parameters<typeof store.write>[0]) => {
        store.write(journal);
        if (!injected && journal.items[0]?.targetIdentity) {
          injected = true;
          throw Object.assign(new Error('injected EIO after root creation'), { code: 'EIO' });
        }
      },
    };
    const plan = planRestore(f.batch, { roots: [f.base], store });
    const first = executeRestore({
      batch: f.batch,
      plan,
      decisions: new Map([['dist', { action: 'restore' }]]),
      store: faultingStore,
      now: Date.now(),
    });
    expect(first.results[0].outcome).toBe('failed');
    expect(store.read()?.items[0].targetIdentity).toBeDefined();
    expect(existsSync(join(f.base, 'dist', 'saved.txt'))).toBe(false);
    const c = cli(f);
    await c.run(['restore', f.batch.manifest.batchId, '--yes', '--json']);
    expect(c.text).toEqual([]);
    expect(c.json[0]).toMatchObject({
      status: 'completed',
      outcome: { results: [{ outcome: 'restored' }] },
    });
    expect(readFileSync(join(f.base, 'dist', 'saved.txt'), 'utf8')).toBe('dist\n');
    expect(existsSync(join(f.batch.filesDir, 'dist', 'saved.txt'))).toBe(true);
  });

  it('stops on EOF at an issue and leaves later READY items untouched', async () => {
    const f = fixture(['a', 'b']);
    mkdirSync(join(f.base, 'a'));
    const c = cli(f, ['y', undefined]);
    await c.run(['restore', f.batch.manifest.batchId]);
    expect(c.text.join('\n')).toContain('已取消');
    expect(process.exitCode).toBe(1);
    expect(existsSync(join(f.base, 'b'))).toBe(false);
    expect(listTrashBatches([f.root])[0].manifest.items).toHaveLength(2);
  });

  it('protects an accepted batch while asking and requires explicit alternative confirmation', async () => {
    const f = fixture();
    mkdirSync(join(f.base, 'dist'));
    let blocked = false;
    const c = cli(f, ['y', 'n', 'y'], prompt => {
      if (!prompt.includes('选择 [s]')) return;
      const purged = purgeTrashBatches({
        retentionMs: 0,
        now: Date.now(),
        roots: [f.root],
        batchId: f.batch.manifest.batchId,
        protectedReason: id => recoveryPendingReason(f.state.root, id),
      });
      blocked = purged.removed === 0;
    });
    await c.run(['restore', f.batch.manifest.batchId]);
    expect(blocked).toBe(true);
    expect(c.prompts.some(p => p.includes('恢复模式'))).toBe(true);
    expect(c.text.join('\n')).toContain('成功 1');
    const restored = `${join(f.base, 'dist')}.restored-${f.batch.manifest.batchId.slice(-6)}`;
    expect(readFileSync(join(restored, 'saved.txt'), 'utf8')).toBe('dist\n');
    // Verified restore keeps the only original backup until retention purge, not immediate unlink.
    expect(existsSync(join(f.batch.filesDir, 'dist', 'saved.txt'))).toBe(true);
  });

  it('accepts a custom empty path when original and suffix are both occupied', async () => {
    const f = fixture();
    mkdirSync(join(f.base, 'dist'));
    const suffix = `${join(f.base, 'dist')}.restored-${f.batch.manifest.batchId.slice(-6)}`;
    mkdirSync(suffix);
    writeFileSync(join(suffix, 'user.txt'), 'keep');
    const custom = join(f.base, 'chosen-empty-target');
    const c = cli(f, ['y', 'c', custom, 'y']);
    await c.run(['restore', f.batch.manifest.batchId]);
    expect(c.prompts.some(prompt => prompt.includes('新的绝对空路径'))).toBe(true);
    expect(readFileSync(join(custom, 'saved.txt'), 'utf8')).toBe('dist\n');
    expect(readFileSync(join(suffix, 'user.txt'), 'utf8')).toBe('keep');
    expect(existsSync(join(f.base, 'dist'))).toBe(true);
  });

  it('keeps completed item data in one JSON result when final state writing fails', async () => {
    const f = fixture();
    const store = restoreJournalStore(f.state.root, f.batch.manifest.batchId);
    const rename = fs.renameSync;
    let injected = false;
    fs.renameSync = ((from, to) => {
      if (String(to) === store.journalPath && !injected) {
        const data = JSON.parse(readFileSync(from, 'utf8'));
        if (
          data.graceUntil &&
          data.items.some((item: { phase: string }) => item.phase === 'committed')
        ) {
          injected = true;
          throw Object.assign(new Error('injected final grace EIO'), { code: 'EIO' });
        }
      }
      return rename(from, to);
    }) as typeof fs.renameSync;
    syncBuiltinESMExports();
    const c = cli(f);
    try {
      await c.run(['restore', f.batch.manifest.batchId, '--yes', '--json']);
    } finally {
      fs.renameSync = rename;
      syncBuiltinESMExports();
    }
    expect(injected).toBe(true);
    expect(c.text).toEqual([]);
    expect(c.json).toHaveLength(1);
    expect(c.json[0]).toMatchObject({
      status: 'interrupted',
      outcome: {
        error: expect.stringContaining('final grace EIO'),
        protected: true,
        results: [{ outcome: 'restored', backupReleased: false }],
      },
    });
    expect(process.exitCode).toBe(1);
    expect(readFileSync(join(f.base, 'dist', 'saved.txt'), 'utf8')).toBe('dist\n');
    expect(existsSync(join(f.batch.filesDir, 'dist', 'saved.txt'))).toBe(true);
  });

  it('pauses on a newly blocked payload and can stop before later READY items', async () => {
    const f = fixture(['a', 'b', 'c']);
    const store = restoreJournalStore(f.state.root, f.batch.manifest.batchId);
    const rename = fs.renameSync;
    let changed = false;
    fs.renameSync = ((from, to) => {
      const result = rename(from, to);
      if (String(to) === store.journalPath && !changed) {
        const data = JSON.parse(readFileSync(to, 'utf8'));
        if (
          data.items.some(
            (item: { itemId: string; phase: string }) =>
              item.itemId === 'a' && item.phase === 'committed',
          )
        ) {
          changed = true;
          writeFileSync(join(f.batch.filesDir, 'b', 'saved.txt'), 'changed during execution\n');
        }
      }
      return result;
    }) as typeof fs.renameSync;
    syncBuiltinESMExports();
    const c = cli(f, ['y', 'q']);
    try {
      await c.run(['restore', f.batch.manifest.batchId]);
    } finally {
      fs.renameSync = rename;
      syncBuiltinESMExports();
    }
    expect(changed).toBe(true);
    expect(c.prompts).toHaveLength(2);
    expect(c.text.join('\n')).toContain('已取消');
    expect(readFileSync(join(f.base, 'a', 'saved.txt'), 'utf8')).toBe('a\n');
    expect(existsSync(join(f.base, 'b'))).toBe(false);
    expect(existsSync(join(f.base, 'c'))).toBe(false);
  });

  it('preserves committed outcomes when releasing the execution lock fails', async () => {
    const f = fixture(['a', 'b']);
    const store = restoreJournalStore(f.state.root, f.batch.manifest.batchId);
    const lockHome = mkdtempSync(join(parent, 'lock-home-'));
    fixtures.push(lockHome);
    const userInfo = os.userInfo;
    const rmdir = fs.rmdirSync;
    let injected = false;
    os.userInfo = (() => ({ ...userInfo(), homedir: lockHome })) as typeof os.userInfo;
    fs.rmdirSync = ((path, options) => {
      if (!injected && String(path).startsWith(lockHome) && existsSync(store.journalPath)) {
        const data = JSON.parse(readFileSync(store.journalPath, 'utf8'));
        if (
          data.items.some(
            (item: { itemId: string; phase: string }) =>
              item.itemId === 'a' && item.phase === 'committed',
          )
        ) {
          injected = true;
          throw Object.assign(new Error('injected execution unlock EIO'), { code: 'EIO' });
        }
      }
      return rmdir(path, options);
    }) as typeof fs.rmdirSync;
    syncBuiltinESMExports();
    const c = cli(f);
    try {
      await c.run(['restore', f.batch.manifest.batchId, '--yes', '--json']);
    } finally {
      fs.rmdirSync = rmdir;
      os.userInfo = userInfo;
      syncBuiltinESMExports();
    }
    expect(injected).toBe(true);
    expect(c.text).toEqual([]);
    expect(c.json).toHaveLength(1);
    expect(c.json[0]).toMatchObject({
      status: 'interrupted',
      outcome: {
        error: expect.stringContaining('execution unlock EIO'),
        results: [
          { itemId: 'a', outcome: 'restored', phase: 'committed', path: join(f.base, 'a') },
          { itemId: 'b', outcome: 'pending' },
        ],
      },
    });
    expect(process.exitCode).toBe(1);
    expect(readFileSync(join(f.base, 'a', 'saved.txt'), 'utf8')).toBe('a\n');
    expect(existsSync(join(f.base, 'b'))).toBe(false);
    expect(store.read()?.items[0].phase).toBe('committed');
    expect(existsSync(join(f.batch.filesDir, 'a', 'saved.txt'))).toBe(true);
    expect(store.guardOperationId()).toBeDefined();
  });

  it('does not create locks or journals in dry-run mode', async () => {
    const f = fixture();
    const c = cli(f);
    await c.run(['restore', f.batch.manifest.batchId, '--dry-run', '--json']);
    expect(c.json).toHaveLength(1);
    expect(c.prompts).toEqual([]);
    expect(existsSync(f.state.root)).toBe(false);
    expect(existsSync(join(f.base, 'dist'))).toBe(false);
  });

  it('preserves failed history when explicitly abandoning recovery protection', async () => {
    const f = fixture();
    const store = restoreJournalStore(f.state.root, f.batch.manifest.batchId);
    store.beginGuard(Date.now());
    store.write({
      version: 1,
      operationId: store.guardOperationId()!,
      batchId: f.batch.manifest.batchId,
      batchDir: f.batch.filesDir,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      items: [
        { itemId: 'dist', kind: 'artifact', originalPath: join(f.base, 'dist'), phase: 'failed' },
      ],
    });
    const c = cli(f);
    await c.run(['unprotect', f.batch.manifest.batchId, '--yes', '--json']);
    expect(c.text).toEqual([]);
    expect(c.json[0]).toMatchObject({ released: true });
    expect(existsSync(join(f.base, 'dist'))).toBe(false);
    expect(store.guardOperationId()).toBeUndefined();
  });
});
