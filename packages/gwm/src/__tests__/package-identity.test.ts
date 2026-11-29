import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const packageRoot = fileURLToPath(new URL('../../', import.meta.url));
const packageJsonPath = new URL('../../package.json', import.meta.url);

describe('包与命令身份', () => {
  it('发布为 @<scope>/gwm 且只暴露 gwm 命令', () => {
    const manifest = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as {
      name: string;
      description: string;
      bin: Record<string, string>;
    };

    expect(packageRoot).toContain('/packages/gwm/');
    // 只约束「带 scope + 以 gwm 结尾」，不锁死具体 scope：
    // 换 scope 重新发布（fork 等场景）时仍要满足同样的身份约束。
    expect(manifest.name).toMatch(/^@[a-z0-9][a-z0-9._-]*\/gwm$/);
    expect(manifest.description).toContain('Git Workspace Manager');
    expect(manifest.bin).toEqual({ gwm: './dist/cli.js' });
    expect(manifest.bin['grm']).toBeUndefined();
    expect(manifest.bin['git-repo-manager']).toBeUndefined();
  });
});
