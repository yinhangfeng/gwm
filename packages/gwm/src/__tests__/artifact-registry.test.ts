import { describe, expect, it } from 'vitest';
import {
  ARTIFACT_REGISTRY,
  artifactNameMatches,
  artifactSpec,
  sweepArtifactNames,
  sweepDirectoryNames,
  sweepDirectorySuffixPatterns,
  sweepFilePatterns,
} from '../artifact-registry.js';
import {
  SWEEP_AMBIGUOUS_ARTIFACTS,
  SWEEP_CHEAP_ARTIFACTS,
  SWEEP_EXPENSIVE_ARTIFACTS,
  sweepArtifactTier,
  sweepContextAllowed,
  sweepGuardTier,
  sweepTierEnabled,
} from '../sweep-candidates.js';

describe('artifact registry', () => {
  it('has no duplicate names', () => {
    const names = ARTIFACT_REGISTRY.map(spec => spec.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it('gives every entry a coherent kind', () => {
    for (const spec of ARTIFACT_REGISTRY) {
      // `*.x` 必须是后缀/文件模式，不能是精确目录名。
      if (spec.name.startsWith('*.')) expect(spec.kind).not.toBe('directory');
      else expect(spec.kind).not.toBe('directory-suffix');
      // 有 guard 就必须有可判定的 marker，否则永远不通过。
      if (spec.guard) {
        const markers =
          (spec.guard.nextTo?.length ?? 0) + (spec.guard.nextToDirectory?.length ?? 0);
        expect(markers, `${spec.name} has an empty guard`).toBeGreaterThan(0);
      }
      // 有 guard 却 sweep 不支持，说明守卫是死代码。
      if (spec.guard) expect(spec.sweepTier, `${spec.name} guard without tier`).toBeDefined();
    }
  });

  it('excludes vendor from the registry entirely', () => {
    // `vendor` 在 Go/PHP/Ruby 都常见且常承载有意提交的依赖，sweep 不支持它。
    expect(artifactSpec('vendor')).toBeUndefined();
    expect(sweepArtifactTier('vendor')).toBeUndefined();
    expect(sweepArtifactNames()).not.toContain('vendor');
  });

  it('derives every sweep list from the registry', () => {
    const cheap = ARTIFACT_REGISTRY.filter(
      spec => spec.sweepTier === 'regenerable' && spec.guard === undefined,
    ).map(spec => spec.name);
    const expensive = ARTIFACT_REGISTRY.filter(
      spec => spec.sweepTier === 'regenerable_expensive' && spec.guard === undefined,
    ).map(spec => spec.name);
    const guarded = ARTIFACT_REGISTRY.filter(
      spec => spec.sweepTier !== undefined && spec.guard !== undefined,
    ).map(spec => spec.name);
    expect(SWEEP_CHEAP_ARTIFACTS).toEqual(cheap);
    expect(SWEEP_EXPENSIVE_ARTIFACTS).toEqual(expensive);
    expect(SWEEP_AMBIGUOUS_ARTIFACTS).toEqual(guarded);
    // 白名单就是"注册表里所有有 tier 的名字"，配置校验直接用它。
    expect(sweepArtifactNames()).toEqual(
      ARTIFACT_REGISTRY.filter(spec => spec.sweepTier !== undefined).map(spec => spec.name),
    );
  });

  it('classifies each supported name into exactly one sweep bucket', () => {
    const buckets = [
      ...SWEEP_CHEAP_ARTIFACTS,
      ...SWEEP_EXPENSIVE_ARTIFACTS,
      ...SWEEP_AMBIGUOUS_ARTIFACTS,
    ];
    expect(new Set(buckets).size).toBe(buckets.length);
    for (const name of buckets) {
      const sample = name.startsWith('*.') ? `sample${name.slice(1)}` : name;
      expect(sweepArtifactTier(sample), `${name} must resolve to a tier`).toBeDefined();
    }
  });

  it('returns undefined for names sweep deliberately does not reclaim', () => {
    // `.cache` 名字过于通用，机器级范围下可能命中工具自己的状态目录。
    expect(sweepArtifactTier('.cache')).toBeUndefined();
    expect(sweepArtifactNames()).not.toContain('.cache');
    // `*.test` 会命中 `.env.test`、`Dockerfile.test` 这类手写配置。
    expect(sweepArtifactTier('fake.test')).toBeUndefined();
    expect(sweepArtifactNames()).not.toContain('*.test');
  });

  it('reports suffix patterns by kind', () => {
    expect(sweepDirectorySuffixPatterns()).toEqual(['*.egg-info']);
    expect(sweepFilePatterns()).toContain('*.tsbuildinfo');
    expect(sweepDirectoryNames()).toContain('node_modules');
    expect(sweepDirectoryNames()).not.toContain('*.egg-info');
    expect(sweepFilePatterns()).not.toContain('*.egg-info');
  });

  it('matches suffix patterns and exact names distinctly', () => {
    expect(artifactNameMatches('foo.tsbuildinfo', '*.tsbuildinfo')).toBe(true);
    expect(artifactNameMatches('foo.egg-info', '*.egg-info')).toBe(true);
    expect(artifactNameMatches('dist', 'dist')).toBe(true);
    expect(artifactNameMatches('dist2', 'dist')).toBe(false);
    expect(artifactNameMatches('tsbuildinfo', '*.tsbuildinfo')).toBe(false);
  });

  it('keeps case-sensitive distinct entries', () => {
    // `temp`（通用临时目录）与 `Temp`（Unity）是不同条目，不能互相覆盖。
    expect(artifactSpec('temp')?.sweepTier).toBe('regenerable');
    expect(artifactSpec('temp')?.guard).toBeUndefined();
    // 两者现在同为默认回收档，但仍靠守卫区分：`Temp` 只在 Unity 项目里才算产物。
    expect(artifactSpec('Temp')?.sweepTier).toBe('regenerable');
    expect(artifactSpec('Temp')?.guard).toBeDefined();
  });

  it('only lets guarded names through when their markers exist', () => {
    // 无守卫的名字永远不通过 sweepContextAllowed。
    expect(sweepContextAllowed('dist', '/tmp')).toBe(false);
    expect(sweepContextAllowed('node_modules', '/tmp')).toBe(false);
    // 有守卫但 marker 不存在时不通过。
    expect(sweepContextAllowed('build', '/tmp/definitely-no-markers')).toBe(false);
  });

  it('keeps only the Unity engine artifacts in the expensive tier', () => {
    // 档位的判据是「删了之后重建有多贵」，不是「是不是依赖目录」。
    // 依赖目录（node_modules/.venv/Pods…）与普通构建输出都能在几十秒到几分钟内
    // 重建，靠 idle 门槛与回收站兜底就够了；只有 Unity 的 Library/DerivedDataCache
    // 要完整 reimport（小时级）、Saved 还存着编辑器状态，才配得上"昂贵"。
    const expensive = ARTIFACT_REGISTRY.filter(
      spec => spec.sweepTier === 'regenerable_expensive',
    ).map(spec => spec.name as string);
    expect(expensive.sort()).toEqual(['DerivedDataCache', 'Library', 'Saved']);
  });

  it('reclaims dependency trees under the default tier', () => {
    // 默认档必须覆盖依赖目录：它们才是空间大头，之前默认关掉等于把最大收益锁死。
    for (const name of ['node_modules', '.venv', 'venv', 'env', '.pixi', '.gradle', 'Pods']) {
      expect(sweepArtifactTier(name), name).toBe('regenerable');
      expect(sweepTierEnabled(sweepArtifactTier(name)!, ['regenerable']), name).toBe(true);
    }
    // 有守卫的名字由注册表决定档位（sweepArtifactTier 对它们返回 'ambiguous'）。
    for (const name of ['build', 'bin', 'obj', 'Temp']) {
      expect(sweepGuardTier(name), name).toBe('regenerable');
      expect(sweepTierEnabled(sweepGuardTier(name)!, ['regenerable']), name).toBe(true);
    }
  });

  it('still requires an explicit opt-in for the Unity artifacts', () => {
    for (const name of ['Library', 'Saved', 'DerivedDataCache']) {
      expect(sweepGuardTier(name), name).toBe('regenerable_expensive');
      expect(sweepTierEnabled(sweepGuardTier(name)!, ['regenerable']), name).toBe(false);
      expect(
        sweepTierEnabled(sweepGuardTier(name)!, ['regenerable', 'regenerable_expensive']),
        name,
      ).toBe(true);
    }
  });
});
