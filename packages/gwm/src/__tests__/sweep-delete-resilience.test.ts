import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sweepDelete } from '../sweep-delete.js';
import { resolveSweepConfig } from '../sweep-config.js';
import { sweepScan } from '../sweep-scan.js';
import { createSweepStateRepository } from '../sweep-state.js';

const runs: string[] = [];
const originalXdg = process.env.XDG_DATA_HOME;
const originalGitGlobal = process.env.GIT_CONFIG_GLOBAL;
const originalGitSystem = process.env.GIT_CONFIG_SYSTEM;
beforeEach(() => {
  process.env.GIT_CONFIG_GLOBAL = '/dev/null';
  process.env.GIT_CONFIG_SYSTEM = '/dev/null';
});
afterEach(() => {
  if (originalXdg === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = originalXdg;
  if (originalGitGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = originalGitGlobal;
  if (originalGitSystem === undefined) delete process.env.GIT_CONFIG_SYSTEM;
  else process.env.GIT_CONFIG_SYSTEM = originalGitSystem;
  for (const run of runs.splice(0)) {
    if (!run.startsWith(`${realpathSync(tmpdir())}/gwm-delete-resilience-`))
      throw new Error(`拒绝清理意外测试路径：${run}`);
    // 失败用例可能把父目录改成只读，清理前先恢复。
    try {
      chmodSync(run, 0o755);
      for (const name of ['blocked', 'open']) {
        const project = join(run, name);
        if (existsSync(project)) chmodSync(project, 0o755);
      }
    } catch {
      /* 已恢复 */
    }
    rmSync(run, { recursive: true, force: true });
  }
});

/** 造一个闲置项目，`dist` 是被忽略的产物。 */
function idleProject(root: string, name: string): string {
  const project = join(root, name);
  mkdirSync(join(project, 'dist'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: project });
  writeFileSync(join(project, '.gitignore'), 'dist/\n');
  writeFileSync(join(project, 'dist', 'o.js'), 'x\n');
  execFileSync('git', ['add', '-A'], { cwd: project });
  const when = new Date('2026-09-01T10:00:00Z');
  const epoch = Math.floor(when.getTime() / 1000).toString();
  execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init'], {
    cwd: project,
    env: { ...process.env, GIT_AUTHOR_DATE: epoch, GIT_COMMITTER_DATE: epoch },
  });
  const walk = (dir: string): void => {
    for (const entry of execFileSync('find', [dir], { encoding: 'utf8' })
      .split('\n')
      .filter(Boolean))
      utimesSync(entry, when, when);
    utimesSync(dir, when, when);
  };
  walk(project);
  return project;
}

describe('sweep delete resilience', () => {
  it('keeps deleting later candidates when a trash move failed without touching the source', () => {
    // 只有非 root 才能用只读父目录制造 rename 失败；root 下权限不生效。
    if (process.getuid?.() === 0) return;
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'gwm-delete-resilience-')));
    runs.push(root);
    process.env.XDG_DATA_HOME = join(root, 'xdg');
    const blocked = idleProject(root, 'blocked');
    const open = idleProject(root, 'open');
    const config = resolveSweepConfig({
      version: 2,
      roots: [root],
      idleFor: '30d',
      tiers: ['regenerable'],
      mode: 'trash',
    });
    const report = sweepScan({ config });
    const candidates = report.projects.flatMap(project =>
      project.artifacts.filter(artifact => artifact.status === 'REMOVABLE'),
    );
    expect(candidates).toHaveLength(2);

    // `dist` 的父目录只读：rename 会 EACCES，而源目录本身完全没被动过。
    chmodSync(blocked, 0o555);
    try {
      const outcome = sweepDelete({
        config,
        candidates,
        projectOf: candidate => {
          const project = report.projects.find(item => candidate.path.startsWith(`${item.path}/`));
          return project ? { path: project.path, gitDir: join(project.path, '.git') } : undefined;
        },
        state: createSweepStateRepository(join(root, 'state')),
      });

      const byPath = new Map(outcome.results.map(result => [result.path, result]));
      const blockedResult = byPath.get(join(blocked, 'dist'));
      const openResult = byPath.get(join(open, 'dist'));

      // 失败项如实报告……
      expect(blockedResult?.disposition).toBe('failed');
      // ……但不能连累后面的候选：源没被改动时继续删。
      expect(openResult?.disposition).toBe('removed');
      expect(outcome.removed).toBe(1);
      expect(outcome.errors).toBe(1);
      expect(existsSync(join(blocked, 'dist'))).toBe(true);
      expect(existsSync(join(open, 'dist'))).toBe(false);
    } finally {
      chmodSync(blocked, 0o755);
    }
  });

  it('records a clean per-item failure without leaving pending evidence behind', () => {
    if (process.getuid?.() === 0) return;
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'gwm-delete-resilience-')));
    runs.push(root);
    process.env.XDG_DATA_HOME = join(root, 'xdg');
    const blocked = idleProject(root, 'blocked');
    const config = resolveSweepConfig({
      version: 2,
      roots: [root],
      idleFor: '30d',
      tiers: ['regenerable'],
      mode: 'trash',
    });
    const report = sweepScan({ config });
    const candidates = report.projects.flatMap(project =>
      project.artifacts.filter(artifact => artifact.status === 'REMOVABLE'),
    );
    chmodSync(blocked, 0o555);
    try {
      const outcome = sweepDelete({
        config,
        candidates,
        projectOf: () => ({ path: blocked, gitDir: join(blocked, '.git') }),
        state: createSweepStateRepository(join(root, 'state')),
      });
      expect(outcome.errors).toBe(1);
      // 干净失败不该在批次里留下 pending 条目：后续运行不能被它永久挡住。
      const files = execFileSync('find', [join(root, 'xdg')], { encoding: 'utf8' });
      expect(files).not.toContain('pending');
    } finally {
      chmodSync(blocked, 0o755);
    }
  });
});
