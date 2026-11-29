import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const packageRoot = fileURLToPath(new URL('../../', import.meta.url));
const packageJsonPath = new URL('../../package.json', import.meta.url);

describe('包与命令身份', () => {
  it('发布为 @vuact/gwm且只暴露 gwm 命令', () => {
    const manifest = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as {
      name: string;
      description: string;
      bin: Record<string, string>;
    };

    expect(packageRoot).toContain('/packages/gwm/');
    expect(manifest.name).toBe('@vuact/gwm');
    expect(manifest.description).toContain('Git Workspace Manager');
    expect(manifest.bin).toEqual({ gwm: './dist/cli.js' });
    expect(manifest.bin['grm']).toBeUndefined();
    expect(manifest.bin['git-repo-manager']).toBeUndefined();
  });
});
