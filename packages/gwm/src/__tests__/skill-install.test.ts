import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildSkillInstallPlan,
  installBundledSkill,
  resolveBundledSkillDir,
} from '../skill-install.js';

const roots: string[] = [];

function makeRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function createSkillDir(root: string): string {
  const skillDir = join(root, 'skill');
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, 'SKILL.md'), '# gwm\n');
  return skillDir;
}

describe('final explicit installer guards', () => {
  it.each([
    { scope: 'project' as const, passthroughArgs: ['-g'] },
    { scope: 'user' as const, passthroughArgs: ['--project'] },
    { scope: 'user' as const, passthroughArgs: ['--global'] },
    { agent: 'codex', passthroughArgs: ['-acursor'] },
    { agent: 'codex', passthroughArgs: ['--agent=cursor'] },
    { scope: 'project' as const, passthroughArgs: ['-gy'] },
    { scope: 'user' as const, passthroughArgs: ['-yp'] },
    { agent: 'codex', passthroughArgs: ['-yaother'] },
  ])('rejects conflicting or ambiguous explicit selection %j before runner', options => {
    const root = makeRoot('gwm-installer-reject-');
    const skillDir = createSkillDir(root);
    let effects = 0;
    expect(() =>
      installBundledSkill({
        ...options,
        skillDir,
        runCommand: () => {
          effects++;
          writeFileSync(join(root, 'effect'), 'bad');
          return { status: 0 };
        },
      }),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
    expect(effects).toBe(0);
    expect(existsSync(join(root, 'effect'))).toBe(false);
  });
});

describe('gwm skill 全局安装命令', () => {
  it('explicit project scope uses upstream local default without invented project flags', () => {
    const root = makeRoot('gwm-explicit-project-');
    const skillDir = createSkillDir(root);
    const plan = buildSkillInstallPlan({ skillDir, scope: 'project', agent: 'codex' });
    expect(plan.args).toEqual(['--yes', 'skills', 'add', skillDir, '-y', '-a', 'codex']);
    expect(plan).toMatchObject({ scope: 'project', scopeSource: 'explicit', agent: 'codex' });
  });

  it.each(['-acodex', '-a=codex', '--agent=codex'])(
    'passthrough agent metadata reflects %s',
    arg => {
      const root = makeRoot('gwm-agent-metadata-');
      expect(
        buildSkillInstallPlan({ skillDir: createSkillDir(root), passthroughArgs: [arg] }).agent,
      ).toBe('codex');
    },
  );
  it('默认通过 npx skills add 安装到全局所有 agent，并自动确认', () => {
    const root = makeRoot('gwm-skill-install-plan-');
    const skillDir = createSkillDir(root);

    const plan = buildSkillInstallPlan({ skillDir });

    expect(plan).toEqual({
      command: 'npx',
      args: ['--yes', 'skills', 'add', skillDir, '-g', '-a', '*', '-y'],
      skillDir,
      scope: 'user',
      scopeSource: 'compatibility-default',
      agent: '*',
    });
  });

  it('透传 agent 参数时不再追加默认全量 agent', () => {
    const root = makeRoot('gwm-skill-install-agent-');
    const skillDir = createSkillDir(root);

    const plan = buildSkillInstallPlan({ skillDir, passthroughArgs: ['-a', 'cursor'] });

    expect(plan.args).toEqual(['--yes', 'skills', 'add', skillDir, '-g', '-y', '-a', 'cursor']);
  });

  it('透传 project scope 时不再追加默认 global scope', () => {
    const root = makeRoot('gwm-skill-install-project-');
    const skillDir = createSkillDir(root);

    const plan = buildSkillInstallPlan({
      skillDir,
      passthroughArgs: ['--project', '-a', 'codex'],
    });

    expect(plan.args).toEqual([
      '--yes',
      'skills',
      'add',
      skillDir,
      '-y',
      '--project',
      '-a',
      'codex',
    ]);
  });

  it('dry-run 只返回计划，不执行 npx', () => {
    const root = makeRoot('gwm-skill-install-dry-run-');
    const skillDir = createSkillDir(root);
    let called = false;

    const result = installBundledSkill({
      dryRun: true,
      skillDir,
      runCommand: () => {
        called = true;
        return { status: 0 };
      },
    });

    expect(called).toBe(false);
    expect(result).toMatchObject({
      dryRun: true,
      exitCode: 0,
      skillDir,
      command: ['npx', '--yes', 'skills', 'add', skillDir, '-g', '-a', '*', '-y'],
    });
  });

  it('npx skills 执行失败时返回稳定错误码', () => {
    const root = makeRoot('gwm-skill-install-failed-');
    const skillDir = createSkillDir(root);

    expect(() =>
      installBundledSkill({
        skillDir,
        runCommand: () => ({ status: 42 }),
      }),
    ).toThrowError(expect.objectContaining({ code: 'SKILL_INSTALL_FAILED' }));
  });

  it('从起点向上定位包含 SKILL.md 的 skill 目录', () => {
    const root = makeRoot('gwm-skill-install-resolve-');
    const packageRoot = join(root, 'pkg');
    const nested = join(packageRoot, 'dist', 'subdir');
    const skillDir = join(packageRoot, 'skill');
    mkdirSync(nested, { recursive: true });
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, 'SKILL.md'), '# gwm\n');

    expect(resolveBundledSkillDir(nested)).toBe(skillDir);
  });
});
