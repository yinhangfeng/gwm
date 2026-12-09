import { execFileSync } from 'node:child_process';
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { renderSweepReport } from '../sweep-commands.js';
import { resolveSweepConfig } from '../sweep-config.js';
import { sweepScan } from '../sweep-scan.js';

const roots: string[] = [];
const originalGitGlobal = process.env.GIT_CONFIG_GLOBAL;
const originalGitSystem = process.env.GIT_CONFIG_SYSTEM;
beforeEach(() => {
  process.env.GIT_CONFIG_GLOBAL = '/dev/null';
  process.env.GIT_CONFIG_SYSTEM = '/dev/null';
});
afterEach(() => {
  if (originalGitGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = originalGitGlobal;
  if (originalGitSystem === undefined) delete process.env.GIT_CONFIG_SYSTEM;
  else process.env.GIT_CONFIG_SYSTEM = originalGitSystem;
  for (const root of roots.splice(0)) {
    if (!root.startsWith(`${realpathSync(tmpdir())}/gwm-shared-bytes-`))
      throw new Error(`拒绝清理意外测试路径：${root}`);
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * 造一个 pnpm 形状的项目：`dist` 里的文件是到项目外 store 的硬链接。
 * 删除这些目录项不会释放空间——store 仍持有同一个 inode。
 */
function linkedProject(root: string): { project: string; sharedFile: string; ownFile: string } {
  const project = join(root, 'linked');
  const store = join(root, 'store');
  mkdirSync(join(project, 'dist'), { recursive: true });
  mkdirSync(store, { recursive: true });
  const sharedFile = join(store, 'pkg.bin');
  writeFileSync(sharedFile, Buffer.alloc(256 * 1024, 7));
  linkSync(sharedFile, join(project, 'dist', 'pkg.bin'));
  const ownFile = join(project, 'dist', 'own.bin');
  writeFileSync(ownFile, Buffer.alloc(128 * 1024, 3));
  writeFileSync(join(project, '.gitignore'), 'dist/\n');
  execFileSync('git', ['init', '-q'], { cwd: project });
  execFileSync('git', ['add', '-A'], { cwd: project });
  const when = new Date('2026-09-01T10:00:00Z');
  const epoch = Math.floor(when.getTime() / 1000).toString();
  execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init'], {
    cwd: project,
    env: { ...process.env, GIT_AUTHOR_DATE: epoch, GIT_COMMITTER_DATE: epoch },
  });
  for (const entry of execFileSync('find', [project], { encoding: 'utf8' })
    .split('\n')
    .filter(Boolean))
    utimesSync(entry, when, when);
  utimesSync(project, when, when);
  return { project, sharedFile, ownFile };
}

describe('hard-linked space is reported as shared, not as reclaimable', () => {
  it('separates bytes shared with an external hard link from bytes actually freed', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'gwm-shared-bytes-')));
    roots.push(root);
    linkedProject(root);

    const report = sweepScan({
      config: resolveSweepConfig({ version: 2, roots: [root], idleFor: '30d' }),
    });
    const candidate = report.projects
      .flatMap(project => project.artifacts)
      .find(artifact => artifact.kind === 'dist');

    expect(candidate?.status).toBe('REMOVABLE');
    // 总体积照旧按 `du` 语义统计：两个文件都算进候选体积。
    expect(candidate?.sizeBytes).toBeGreaterThan(300 * 1024);
    // 其中与外部硬链接共享的部分单独标出——删除候选不会释放这些块。
    expect(candidate?.sharedBytes).toBeGreaterThan(200 * 1024);
    expect(candidate?.sharedBytes).toBeLessThan(candidate!.sizeBytes);
    // 报告汇总同样区分两者。
    expect(report.summary.sharedBytes).toBe(candidate?.sharedBytes);
  });

  it('reports no shared bytes for a plain tree without hard links', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'gwm-shared-bytes-')));
    roots.push(root);
    const project = join(root, 'plain');
    mkdirSync(join(project, 'dist'), { recursive: true });
    writeFileSync(join(project, 'dist', 'a.bin'), Buffer.alloc(64 * 1024, 1));
    writeFileSync(join(project, '.gitignore'), 'dist/\n');
    execFileSync('git', ['init', '-q'], { cwd: project });
    execFileSync('git', ['add', '-A'], { cwd: project });
    const when = new Date('2026-09-01T10:00:00Z');
    const epoch = Math.floor(when.getTime() / 1000).toString();
    execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init'], {
      cwd: project,
      env: { ...process.env, GIT_AUTHOR_DATE: epoch, GIT_COMMITTER_DATE: epoch },
    });
    for (const entry of execFileSync('find', [project], { encoding: 'utf8' })
      .split('\n')
      .filter(Boolean))
      utimesSync(entry, when, when);
    utimesSync(project, when, when);

    const report = sweepScan({
      config: resolveSweepConfig({ version: 2, roots: [root], idleFor: '30d' }),
    });
    const candidate = report.projects
      .flatMap(item => item.artifacts)
      .find(artifact => artifact.kind === 'dist');
    expect(candidate?.sizeBytes).toBeGreaterThan(0);
    expect(candidate?.sharedBytes).toBe(0);
    expect(report.summary.sharedBytes).toBe(0);
  });

  it('tells the user that shared bytes need a store prune to come back', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'gwm-shared-bytes-')));
    roots.push(root);
    linkedProject(root);

    const report = sweepScan({
      config: resolveSweepConfig({ version: 2, roots: [root], idleFor: '30d' }),
    });
    const text = renderSweepReport(report);
    // 只报"将回收 N"会让用户以为 df 会立刻变化；必须点明共享部分和补救动作。
    expect(text).toContain('与树外硬链接共享');
    expect(text).toContain('pnpm store prune');
    expect(text).toContain('真正能立刻释放');
  });
});
