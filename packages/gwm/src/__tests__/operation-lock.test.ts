import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { withOperationLock } from '../operation-lock.js';
import { configSetDir } from '../config-commands.js';
import { writeFileSync, readFileSync } from 'node:fs';

function child(key: string, env: NodeJS.ProcessEnv = process.env) {
  const entry = pathToFileURL(resolve('packages/gwm/src/operation-lock.ts')).href;
  return spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { tsImport } from 'tsx/esm/api';
    const { withOperationLock } = await tsImport(${JSON.stringify(entry)}, import.meta.url);
    try { withOperationLock(${JSON.stringify(key)}, () => {}); console.log('OK'); }
    catch(e) { console.log(e.code); console.error(e.details?.lock ?? ''); process.exitCode = 1; }
  `,
    ],
    { encoding: 'utf8', env },
  );
}

describe('operation locks', () => {
  it('blocks another process on the same canonical key, permits independent keys and reentrancy', () => {
    const root = mkdtempSync(join(tmpdir(), 'gwm-lock-'));
    try {
      mkdirSync(join(root, 'real'));
      symlinkSync(join(root, 'real'), join(root, 'alias'));
      withOperationLock(join(root, 'real', 'target'), () => {
        expect(withOperationLock(join(root, 'alias', 'target'), () => 42)).toBe(42);
        expect(child(join(root, 'alias', 'target')).stdout.trim()).toBe('RESOURCE_BUSY');
        expect(child(join(root, 'other')).stdout.trim()).toBe('OK');
      });
      expect(child(join(root, 'real', 'target')).stdout.trim()).toBe('OK');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('blocks the same resource across different TMPDIR and HOME environments', () => {
    const root = mkdtempSync(join(tmpdir(), 'gwm-lock-env-'));
    try {
      const alternate = join(root, 'alternate');
      mkdirSync(alternate);
      const key = join(root, 'resource');
      withOperationLock(key, () => {
        const result = child(key, { ...process.env, TMPDIR: alternate, HOME: alternate });
        expect(result.stdout.trim()).toBe('RESOURCE_BUSY');
        expect(result.status).toBe(1);
        const lock = result.stderr.trim();
        expect(statSync(dirname(lock)).mode & 0o777).toBe(0o700);
        expect(statSync(lock).mode & 0o777).toBe(0o700);
        expect(statSync(join(lock, 'owner')).mode & 0o777).toBe(0o600);
      });
      expect(child(key, { ...process.env, TMPDIR: alternate, HOME: alternate }).status).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('does not release or steal an unknown existing lock', () => {
    const key = join(tmpdir(), `gwm-unknown-${process.pid}`);
    let lock = '';
    withOperationLock(key, () => {
      lock = child(key).stderr.trim();
      expect(lock).not.toBe('');
    });
    mkdirSync(lock, { mode: 0o700 });
    const owner = join(lock, 'owner');
    writeFileSync(owner, 'unknown owner');
    try {
      expect(() => withOperationLock(key, () => {})).toThrowError(
        expect.objectContaining({ code: 'RESOURCE_BUSY' }),
      );
      expect(child(key).stdout.trim()).toBe('RESOURCE_BUSY');
      expect(readFileSync(owner, 'utf8')).toBe('unknown owner');
    } finally {
      rmSync(lock, { recursive: true, force: true });
    }
  });
  it('configuration mutation holds the file lock through preview and atomic write', () => {
    const root = mkdtempSync(join(tmpdir(), 'gwm-config-lock-'));
    try {
      const file = join(root, '.gwm-config.json');
      writeFileSync(file, JSON.stringify({ root: true, cloneDir: '.' }));
      configSetDir('new', false, root, {
        onPreview: () => {
          expect(child(file).stdout.trim()).toBe('RESOURCE_BUSY');
        },
      });
      expect(JSON.parse(readFileSync(file, 'utf8')).cloneDir).toBe('new');
      expect(child(file).stdout.trim()).toBe('OK');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('symlink config refusal preserves physical alias exclusion and releases afterward', () => {
    const root = mkdtempSync(join(tmpdir(), 'gwm-symlink-config-lock-'));
    try {
      const target = join(root, 'original.json');
      const file = join(root, '.gwm-config.json');
      writeFileSync(target, JSON.stringify({ root: true, cloneDir: 'old' }));
      symlinkSync(target, file);
      withOperationLock(target, () => {
        expect(child(file).stdout.trim()).toBe('RESOURCE_BUSY');
        expect(() => configSetDir('new', false, root, { dryRun: true })).toThrowError(
          expect.objectContaining({ code: 'CONFIG_INVALID' }),
        );
        expect(child(target).stdout.trim()).toBe('RESOURCE_BUSY');
        expect(child(file).stdout.trim()).toBe('RESOURCE_BUSY');
      });
      expect(child(file).stdout.trim()).toBe('OK');
      expect(child(target).stdout.trim()).toBe('OK');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('releases after an exception without swallowing the error', () => {
    const key = join(tmpdir(), `gwm-exception-${process.pid}`);
    expect(() =>
      withOperationLock(key, () => {
        throw new Error('failure');
      }),
    ).toThrow('failure');
    expect(child(key).stdout.trim()).toBe('OK');
  });
});
