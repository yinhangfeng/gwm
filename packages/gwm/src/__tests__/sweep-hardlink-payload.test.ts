import { Command } from 'commander';
import fs from 'node:fs';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { registerSweepCommands } from '../sweep-commands.js';
import {
  isCoarsePayload,
  snapshotPayloadCoarse,
  verifyCoarsePayloadSnapshot,
} from '../sweep-payload.js';
import { createSweepStateRepository } from '../sweep-state.js';
import { addToTrashBatch, createTrashBatch, listTrashBatches } from '../sweep-trash.js';

const runs: string[] = [];
const originalXdg = process.env.XDG_DATA_HOME;
afterEach(() => {
  if (originalXdg === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = originalXdg;
  for (const run of runs.splice(0)) {
    if (!run.startsWith(`${realpathSync(tmpdir())}/gwm-hardlink-`))
      throw new Error(`拒绝清理意外测试路径：${run}`);
    rmSync(run, { recursive: true, force: true });
  }
});

/**
 * 造一个 pnpm 形状的产物：`node_modules` 里全是到全局 store 的硬链接。
 * 这正是本机 44 GB 依赖树的样子，也是原先被 `payload 不支持硬链接` 全量拒绝的场景。
 */
function pnpmShapedFixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'gwm-hardlink-')));
  runs.push(base);
  const store = join(base, 'store');
  const source = join(base, 'node_modules');
  mkdirSync(join(source, 'pkg-a'), { recursive: true });
  mkdirSync(join(store, 'files'), { recursive: true });
  for (let index = 0; index < 40; index++) {
    const stored = join(store, 'files', `f${index}.bin`);
    writeFileSync(stored, Buffer.alloc(512, index));
    // 硬链接：内容与 store 共享同一个 inode。
    fs.linkSync(stored, join(source, 'pkg-a', `f${index}.bin`));
  }
  writeFileSync(join(source, 'pkg-a', 'package.json'), '{"name":"pkg-a"}\n');
  // CLI 按 freedesktop 约定从 XDG_DATA_HOME 找回收站，fixture 必须放在同一位置。
  const xdg = join(base, 'xdg');
  process.env.XDG_DATA_HOME = xdg;
  const batch = createTrashBatch({
    location: {
      kind: 'freedesktop',
      filesDir: join(xdg, 'Trash', 'files'),
      infoDir: join(xdg, 'Trash', 'info'),
      home: true,
    },
    roots: [base],
    now: Date.now(),
  });
  return { base, store, source, batch };
}

describe('hard-linked artifact payload', () => {
  it('trashes a pnpm-shaped node_modules with coarse evidence instead of refusing', () => {
    const f = pnpmShapedFixture();
    const before = statSync(join(f.source, 'pkg-a', 'f0.bin'));
    expect(before.nlink).toBe(2);

    const item = addToTrashBatch(f.batch, f.source, {
      originalPath: f.source,
      kind: 'artifact',
    });

    // 产物用粗粒度证据：没有逐文件条目表，因此不受 10 万条目预算限制。
    expect(isCoarsePayload(item.payloadSnapshot)).toBe(true);
    expect(item.status).toBe('stored');
    expect(item.payloadSnapshot?.version).toBe(2);
    expect(item.payloadSnapshot?.entryCount).toBeGreaterThan(40);

    // 源已移入回收站，store 里的原件仍在（删除只减少引用计数）。
    expect(fs.existsSync(f.source)).toBe(false);
    expect(fs.existsSync(join(f.batch.filesDir, item.name, 'pkg-a', 'package.json'))).toBe(true);
    expect(fs.readFileSync(join(f.store, 'files', 'f0.bin'))).toEqual(Buffer.alloc(512, 0));
  });

  it('detects a structurally changed payload before recording it as stored', () => {
    const f = pnpmShapedFixture();
    const snapshot = snapshotPayloadCoarse(f.source);
    rmSync(join(f.source, 'pkg-a', 'f39.bin'));
    // 校验必须按同一算法重算，少一个条目就要报不一致。
    expect(() => verifyCoarsePayloadSnapshot(f.source, snapshot)).toThrow(/不一致/);
  });

  it('restores a coarse payload back through the trash CLI', async () => {
    const f = pnpmShapedFixture();
    const state = createSweepStateRepository(join(f.base, 'state'));
    const config = join(f.base, 'sweep.json');
    writeFileSync(config, JSON.stringify({ version: 2, roots: [f.base], artifacts: [] }));
    const item = addToTrashBatch(f.batch, f.source, {
      originalPath: f.source,
      kind: 'artifact',
    });

    const program = new Command().exitOverride();
    program.configureOutput({ writeOut: () => {}, writeErr: () => {} });
    const json: unknown[] = [];
    registerSweepCommands(program, {
      state,
      json: value => json.push(value),
      text: () => {},
      isInteractive: () => false,
    });
    await program.parseAsync([
      'node',
      'gwm',
      'sweep',
      'trash',
      'restore',
      f.batch.manifest.batchId,
      '--yes',
      '--json',
      '--config',
      config,
    ]);

    // 恢复到原路径，内容与硬链接结构都在。
    expect(readFileSync(join(f.source, 'pkg-a', 'package.json'), 'utf8')).toBe(
      '{"name":"pkg-a"}\n',
    );
    expect(readFileSync(join(f.source, 'pkg-a', 'f0.bin'))).toEqual(Buffer.alloc(512, 0));
    // 备份仍保留，批次条目为 stored（恢复不释放备份）。
    expect(listTrashBatches([f.batch.root])[0]?.manifest.items[0]?.status).toBe('stored');
    expect(item.status).toBe('stored');
  });
});
