import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
    if (!root.startsWith(`${realpathSync(tmpdir())}/gwm-skip-reason-`))
      throw new Error(`拒绝清理意外测试路径：${root}`);
    rmSync(root, { recursive: true, force: true });
  }
});

/** 造一个闲置项目；`artifact` 决定是否留下可回收产物。 */
function idleProject(root: string, name: string, artifact: boolean): string {
  const project = join(root, name);
  mkdirSync(project, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: project });
  if (artifact) {
    mkdirSync(join(project, 'dist'), { recursive: true });
    writeFileSync(join(project, '.gitignore'), 'dist/\n');
    writeFileSync(join(project, 'dist', 'o.js'), 'x\n');
  } else {
    writeFileSync(join(project, 'README.md'), 'no artifacts here\n');
  }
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
  return project;
}

describe('sweep skip reasons distinguish exclusion from having nothing to delete', () => {
  it('labels an idle project without artifacts as no_artifact, not excluded', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'gwm-skip-reason-')));
    roots.push(root);
    const bare = idleProject(root, 'bare', false);
    const withArtifact = idleProject(root, 'has-dist', true);

    const report = sweepScan({
      config: resolveSweepConfig({ version: 2, roots: [root], idleFor: '30d' }),
    });
    const bareReport = report.projects.find(item => item.path === bare);
    const distReport = report.projects.find(item => item.path === withArtifact);

    // 闲置但没有可删产物：这是正常结果，不是"被排除"。
    expect(bareReport?.status).toBe('REVIEW');
    expect(bareReport?.skipReason).toBe('no_artifact');
    expect(bareReport?.reason).toBe('idle, but no removable artifact');
    // 有产物的项目照常可回收，不带跳过理由。
    expect(distReport?.status).toBe('REMOVABLE');
    expect(distReport?.skipReason).toBeUndefined();
  });

  it('keeps excluded for projects the config actually excludes', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'gwm-skip-reason-')));
    roots.push(root);
    const excluded = idleProject(root, 'excluded-by-config', true);

    const report = sweepScan({
      config: resolveSweepConfig({
        version: 2,
        roots: [root],
        idleFor: '30d',
        exclude: ['excluded-by-config'],
      }),
    });
    // 配置排除的项目根本不进入评估，所以既不是 no_artifact，也不会被误当成可回收。
    expect(report.projects.some(item => item.path === excluded)).toBe(false);
    expect(report.summary.candidates).toBe(0);
  });
});
