import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const rootPackageJsonPath = new URL('../../../../package.json', import.meta.url);
const gwmPackageJsonPath = new URL('../../package.json', import.meta.url);

describe('gwm 根脚本', () => {
  it('提供稳定全局安装与本地源码开发入口，不再暴露默认源码软链脚本', () => {
    const manifest = JSON.parse(readFileSync(rootPackageJsonPath, 'utf8')) as {
      scripts: Record<string, string>;
    };

    expect(manifest.scripts['link:gwm']).toBeUndefined();
    // 安装走独立脚本：构建不按包名过滤（改名后会静默跳过），`--active` 能装到
    // `which gwm` 实际解析的那份安装，而不是 PATH 里可能被压住的全局前缀。
    expect(manifest.scripts['install:gwm']).toBe('node tools/install-gwm.mjs');
    expect(manifest.scripts['install:gwm:active']).toBe('node tools/install-gwm.mjs --active');
    expect(manifest.scripts['dev:gwm']).toBe('tsx packages/gwm/src/cli.ts');
    expect(manifest.scripts['link:gwm:dev']).toBe(
      'mkdir -p "$HOME/.local/bin" && ln -sf "$PWD/packages/gwm/dev-bin/gwm-src.mjs" "$HOME/.local/bin/gwm" && chmod +x "$HOME/.local/bin/gwm" && npx --yes skills add "$PWD/packages/gwm/skill" -g -a \'*\' -y',
    );
  });

  it('gwm npm 包发布时携带 skill 目录', () => {
    const manifest = JSON.parse(readFileSync(gwmPackageJsonPath, 'utf8')) as {
      files: string[];
    };

    expect(manifest.files).toContain('skill');
  });
});
