import { describe, expect, it } from 'vitest';

import {
  assertHasPublishablePackages,
  buildVersionUpdates,
  assertLockstepVersions,
  assertStableReleaseBranch,
  bumpStableVersion,
  createReleasePlan,
  formatReleaseEnvironmentLines,
  formatSemver,
  getDistTagForReleaseTag,
  getReleaseEnvironment,
  getNextPrereleaseVersion,
  getReleaseKind,
  normalizeTagName,
  parseSemver,
  resolveExplicitVersion,
  selectPublishablePackages,
  sortPackagesForPublish,
  toWorkspacePackage,
  validatePackageName,
  validateChannelName,
  validateReleaseKind,
  validateReleaseTagMatchesPackages,
} from '../../tools/release-core.mjs';

describe('release semver helpers', () => {
  it('解析 stable 与 prerelease semver', () => {
    expect(parseSemver('1.2.3')).toEqual({
      major: 1,
      minor: 2,
      patch: 3,
      prerelease: null,
    });
    expect(parseSemver('1.2.3-beta.4')).toEqual({
      major: 1,
      minor: 2,
      patch: 3,
      prerelease: { name: 'beta', number: 4 },
    });
  });

  it('拒绝非法 semver', () => {
    for (const version of ['1.2', '1.2.3-', '1.2.3-BETA.1', 'v1.2.3']) {
      expect(() => parseSemver(version)).toThrow(/Invalid semver/);
    }
  });

  it('格式化 semver', () => {
    expect(formatSemver({ major: 1, minor: 2, patch: 3, prerelease: null })).toBe('1.2.3');
    expect(
      formatSemver({ major: 1, minor: 2, patch: 3, prerelease: { name: 'rc', number: 0 } }),
    ).toBe('1.2.3-rc.0');
  });
});

describe('release kind 与版本计算', () => {
  it('校验 stable kind 与 prerelease channel', () => {
    for (const kind of ['patch', 'minor', 'major', 'beta', 'alpha', 'rc', 'next', 'rc-2']) {
      expect(validateReleaseKind(kind)).toBe(kind);
    }
    expect(validateChannelName('beta')).toBe('beta');
  });

  it('拒绝 latest 和非法 channel', () => {
    for (const kind of ['latest', 'Beta', '1x', '-beta', 'beta.1', 'be_ta', '']) {
      expect(() => validateReleaseKind(kind)).toThrow(/Release kind/);
    }
  });

  it('计算 stable bump', () => {
    expect(bumpStableVersion('0.1.0', 'patch')).toBe('0.1.1');
    expect(bumpStableVersion('0.1.0', 'minor')).toBe('0.2.0');
    expect(bumpStableVersion('0.1.0', 'major')).toBe('1.0.0');
    expect(() => bumpStableVersion('0.1.1-beta.0', 'patch')).toThrow(/prerelease/);
  });

  it('计算 prerelease 版本并按 channel 独立递增', () => {
    expect(getNextPrereleaseVersion('0.1.0', [], 'beta')).toBe('0.1.1-beta.0');
    expect(
      getNextPrereleaseVersion(
        '0.1.0',
        ['v0.1.1-beta.0', 'v0.1.1-beta.1', 'v0.1.1-alpha.5', 'garbage'],
        'beta',
      ),
    ).toBe('0.1.1-beta.2');
    expect(getNextPrereleaseVersion('0.1.0', ['v0.1.1-beta.2'], 'alpha')).toBe('0.1.1-alpha.0');
  });
});

describe('tag 与 release plan', () => {
  it('规范化 tag 并推导 release kind 和 dist-tag', () => {
    expect(normalizeTagName('1.0.0')).toBe('v1.0.0');
    expect(normalizeTagName('v1.0.0')).toBe('v1.0.0');
    expect(getReleaseKind('v1.0.0')).toBe('stable');
    expect(getReleaseKind('v1.0.1-beta.0')).toBe('beta');
    expect(getDistTagForReleaseTag('v1.0.0')).toBe('latest');
    expect(getDistTagForReleaseTag('v1.0.1-rc.0')).toBe('rc');
  });

  it('stable release 必须在 master 分支执行', () => {
    expect(assertStableReleaseBranch('patch', 'master')).toBe(true);
    expect(() => assertStableReleaseBranch('patch', 'feature/x')).toThrow(/must run on master/);
    expect(assertStableReleaseBranch('beta', 'feature/x')).toBe(true);
  });

  it('创建 stable 和 prerelease plan', () => {
    expect(
      createReleasePlan({
        kind: 'minor',
        currentVersion: '0.1.0',
        existingTags: [],
        currentBranch: 'master',
      }),
    ).toEqual({
      kind: 'minor',
      version: '0.2.0',
      tagName: 'v0.2.0',
      distTag: 'latest',
      temporaryBranch: null,
    });

    expect(
      createReleasePlan({
        kind: 'beta',
        currentVersion: '0.1.0',
        existingTags: ['v0.1.1-beta.0'],
        currentBranch: 'feature/x',
      }),
    ).toEqual({
      kind: 'beta',
      version: '0.1.1-beta.1',
      tagName: 'v0.1.1-beta.1',
      distTag: 'beta',
      temporaryBranch: 'release-beta/v0.1.1-beta.1',
    });
  });

  it('显式版本号覆盖 patch+1 的默认推算', () => {
    // 0.3.0 已在 master 定稿时，默认预发布会算出 0.3.1-alpha.N；
    // 指定 --version 后可以精确发布 0.3.0-alpha.1。
    expect(
      createReleasePlan({
        kind: 'alpha',
        currentVersion: '0.3.0',
        existingTags: ['v0.3.0-alpha.0'],
        currentBranch: 'master',
        explicitVersion: '0.3.0-alpha.1',
      }),
    ).toEqual({
      kind: 'alpha',
      version: '0.3.0-alpha.1',
      tagName: 'v0.3.0-alpha.1',
      distTag: 'alpha',
      temporaryBranch: 'release-alpha/v0.3.0-alpha.1',
    });

    expect(resolveExplicitVersion('v0.3.0-alpha.2', 'alpha')).toBe('0.3.0-alpha.2');
    expect(resolveExplicitVersion('0.3.0', 'patch')).toBe('0.3.0');
  });

  it('显式版本号与发布类型不一致时拒绝', () => {
    expect(() => resolveExplicitVersion('0.3.0-beta.1', 'alpha')).toThrow(/通道与发布类型/);
    expect(() => resolveExplicitVersion('0.3.0', 'alpha')).toThrow(/必须带 -alpha.N/);
    expect(() => resolveExplicitVersion('0.3.0-alpha.1', 'patch')).toThrow(/不支持预发布/);
    expect(() => resolveExplicitVersion('', 'alpha')).toThrow(/需要一个版本号/);
  });
});

describe('workspace package selection', () => {
  it('过滤 private 包并拒绝占位包名', () => {
    const packages = [
      toWorkspacePackage({
        dir: 'packages/core',
        manifest: { name: '@scope/core', version: '0.1.0' },
      }),
      toWorkspacePackage({
        dir: 'packages/private',
        manifest: { name: '@scope/private', version: '0.1.0', private: true },
      }),
    ];

    expect(selectPublishablePackages(packages).map(pkg => pkg.name)).toEqual(['@scope/core']);
    expect(() => validatePackageName('TODO_PROJECT_NAME')).toThrow(/placeholder/);
    expect(() => validatePackageName('TODO_PACKAGE_NAME')).toThrow(/placeholder/);
    expect(() => validatePackageName('@scope/TODO_PACKAGE_NAME')).toThrow(/placeholder/);
  });

  it('没有可发布包时失败', () => {
    const packages = [
      toWorkspacePackage({
        dir: 'packages/private',
        manifest: { name: '@scope/private', version: '0.1.0', private: true },
      }),
    ];
    expect(() => assertHasPublishablePackages(selectPublishablePackages(packages))).toThrow(
      /No publishable workspace packages/,
    );
  });

  it('校验所有可发布包版本 lockstep 一致', () => {
    const okPackages = [
      toWorkspacePackage({
        dir: 'packages/core',
        manifest: { name: '@scope/core', version: '0.1.0' },
      }),
      toWorkspacePackage({ dir: 'packages/ui', manifest: { name: '@scope/ui', version: '0.1.0' } }),
    ];
    expect(assertLockstepVersions(okPackages)).toBe('0.1.0');

    const badPackages = [
      toWorkspacePackage({
        dir: 'packages/core',
        manifest: { name: '@scope/core', version: '0.1.0' },
      }),
      toWorkspacePackage({ dir: 'packages/ui', manifest: { name: '@scope/ui', version: '0.2.0' } }),
    ];
    expect(() => assertLockstepVersions(badPackages)).toThrow(/版本不一致|not lockstep/);
  });
});

describe('workspace publish order', () => {
  it('按内部依赖拓扑排序，被依赖包先发布', () => {
    const packages = [
      toWorkspacePackage({
        dir: 'apps/demo-package',
        manifest: {
          name: '@scope/demo-package',
          version: '0.1.0',
          dependencies: { '@scope/ui': 'workspace:*' },
        },
      }),
      toWorkspacePackage({
        dir: 'packages/ui',
        manifest: {
          name: '@scope/ui',
          version: '0.1.0',
          dependencies: { '@scope/core': 'workspace:^' },
        },
      }),
      toWorkspacePackage({
        dir: 'packages/core',
        manifest: { name: '@scope/core', version: '0.1.0' },
      }),
    ];

    expect(sortPackagesForPublish(packages).map(pkg => pkg.name)).toEqual([
      '@scope/core',
      '@scope/ui',
      '@scope/demo-package',
    ]);
  });

  it('检测 workspace 内部循环依赖', () => {
    const packages = [
      toWorkspacePackage({
        dir: 'packages/a',
        manifest: {
          name: '@scope/a',
          version: '0.1.0',
          dependencies: { '@scope/b': 'workspace:*' },
        },
      }),
      toWorkspacePackage({
        dir: 'packages/b',
        manifest: {
          name: '@scope/b',
          version: '0.1.0',
          dependencies: { '@scope/a': 'workspace:*' },
        },
      }),
    ];

    expect(() => sortPackagesForPublish(packages)).toThrow(/Circular workspace dependency/);
  });
});

describe('release tag validation for pipeline', () => {
  it('从 CI 环境变量读取 tag', () => {
    expect(getReleaseEnvironment({ CI_COMMIT_TAG: 'v1.0.0', CI_TAG: 'v9.9.9' })).toEqual({
      tagName: 'v1.0.0',
    });
    expect(getReleaseEnvironment({ GIT_TAG: 'v1.0.0-beta.0' })).toEqual({
      tagName: 'v1.0.0-beta.0',
    });
    // GitHub Actions 只提供 GITHUB_REF_NAME，这是发布 workflow 唯一能拿到 tag 的来源
    expect(getReleaseEnvironment({ GITHUB_REF_NAME: 'v1.0.0-alpha.0' })).toEqual({
      tagName: 'v1.0.0-alpha.0',
    });
    expect(() => getReleaseEnvironment({})).toThrow(/No release tag found/);
  });

  it('校验 tag 版本等于所有可发布包版本并输出 env lines', () => {
    const packages = [
      toWorkspacePackage({
        dir: 'packages/core',
        manifest: { name: '@scope/core', version: '0.2.0' },
      }),
      toWorkspacePackage({
        dir: 'packages/ui',
        manifest: {
          name: '@scope/ui',
          version: '0.2.0',
          dependencies: { '@scope/core': 'workspace:*' },
        },
      }),
    ];

    const validation = validateReleaseTagMatchesPackages({ tagName: 'v0.2.0', packages });
    expect(validation).toEqual({
      version: '0.2.0',
      distTag: 'latest',
      releaseKind: 'stable',
      packages: [
        { dir: 'packages/core', name: '@scope/core', version: '0.2.0' },
        { dir: 'packages/ui', name: '@scope/ui', version: '0.2.0' },
      ],
    });
    expect(formatReleaseEnvironmentLines(validation)).toEqual([
      'RELEASE_VERSION=0.2.0',
      'NPM_DIST_TAG=latest',
      'RELEASE_KIND=stable',
      'RELEASE_PACKAGE_COUNT=2',
      'RELEASE_PACKAGE_DIRS="packages/core packages/ui"',
      'RELEASE_PACKAGE_NAMES="@scope/core @scope/ui"',
    ]);
  });

  it('任一包版本与 tag 不一致时失败', () => {
    const packages = [
      toWorkspacePackage({
        dir: 'packages/core',
        manifest: { name: '@scope/core', version: '0.2.0' },
      }),
      toWorkspacePackage({ dir: 'packages/ui', manifest: { name: '@scope/ui', version: '0.2.1' } }),
    ];
    expect(() => validateReleaseTagMatchesPackages({ tagName: 'v0.2.0', packages })).toThrow(
      /does not match release tag/,
    );
  });
});

describe('release file update planning', () => {
  it('为所有可发布包生成 version 更新计划', () => {
    const packages = [
      toWorkspacePackage({
        dir: 'packages/core',
        manifest: { name: '@scope/core', version: '0.1.0' },
      }),
      toWorkspacePackage({ dir: 'packages/ui', manifest: { name: '@scope/ui', version: '0.1.0' } }),
    ];

    expect(buildVersionUpdates(packages, '0.1.1')).toEqual([
      { dir: 'packages/core', name: '@scope/core', version: '0.1.1' },
      { dir: 'packages/ui', name: '@scope/ui', version: '0.1.1' },
    ]);
  });
});
