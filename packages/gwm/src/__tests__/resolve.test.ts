import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveImportSpecifier, resolvePackageName } from '../resolve.js';

const roots: string[] = [];

function makeRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function writeRepos(
  root: string,
  repos: Record<string, unknown>,
  extra: Record<string, unknown> = {},
): void {
  writeFileSync(
    join(root, '.gwm-config.json'),
    JSON.stringify({ cloneDir: join(root, 'managed'), repos, ...extra }),
  );
}

describe('package/import 解析', () => {
  it('package 唯一匹配返回仓库元数据和 standard primary 路径', () => {
    const root = makeRoot('gwm-resolve-package-');
    const gitUrl = 'git@example.com:owner/repo.git';
    writeRepos(root, {
      [gitUrl]: {
        preferredBranch: 'main',
        description: 'repo desc',
        category: 'internal',
        packages: ['@scope/pkg'],
      },
    });

    const result = resolvePackageName('@scope/pkg', root);

    expect(result).toMatchObject({
      kind: 'package',
      query: '@scope/pkg',
      gitUrl,
      packageName: '@scope/pkg',
      cloneMode: 'standard',
      repo: { description: 'repo desc', category: 'internal' },
      branch: 'main',
      repoRoot: expect.stringContaining('/example.com/owner/repo'),
      worktree: expect.stringContaining('/example.com/owner/repo'),
      primary: join(root, 'managed/example.com/owner/repo'),
      preferredBranch: 'main',
    });
  });

  it('grouped cloneMode 下 resolve 返回容器内 primary 路径', () => {
    const root = makeRoot('gwm-resolve-grouped-');
    const gitUrl = 'git@example.com:owner/repo.git';
    writeRepos(
      root,
      {
        [gitUrl]: { preferredBranch: 'main', packages: ['@scope/pkg'] },
      },
      { defaultCloneMode: 'grouped' },
    );

    const result = resolvePackageName('@scope/pkg', root);

    expect(result).toMatchObject({ gitUrl, cloneMode: 'grouped' });
    expect(result.worktree).toBe(join(root, 'managed/example.com/owner/repo/@main'));
    expect(result.primary).toBe(result.worktree);
  });

  it('package 无匹配和多匹配返回稳定错误码', () => {
    const root = makeRoot('gwm-resolve-errors-');
    writeRepos(root, {
      'git@example.com:owner/a.git': { packages: ['dup'] },
      'git@example.com:owner/b.git': { packages: ['dup'] },
    });

    expect(() => resolvePackageName('missing', root)).toThrowError(
      expect.objectContaining({ code: 'NO_MATCH' }),
    );
    expect(() => resolvePackageName('dup', root)).toThrowError(
      expect.objectContaining({ code: 'AMBIGUOUS_MATCH' }),
    );
  });

  it('import 按 package 边界和最长前缀匹配，支持 scope 包子路径', () => {
    const root = makeRoot('gwm-resolve-import-');
    writeRepos(root, {
      'git@example.com:owner/pkg.git': { packages: ['pkg'] },
      'git@example.com:owner/pkg-extra.git': { packages: ['pkg-extra'] },
      'git@example.com:owner/scoped.git': { packages: ['@scope/pkg'] },
    });

    expect(resolveImportSpecifier('pkg-extra/sub/path', root).gitUrl).toBe(
      'git@example.com:owner/pkg-extra.git',
    );
    expect(resolveImportSpecifier('@scope/pkg/sub/path', root)).toMatchObject({
      gitUrl: 'git@example.com:owner/scoped.git',
      packageName: '@scope/pkg',
      importSubpath: 'sub/path',
    });
  });
});
