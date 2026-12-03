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
    // 安装走独立脚本：构建不按包名过滤（改名后 pnpm 会以退出码 0 静默跳过），
    // 安装交给 npm 全局前缀，依赖与 files 白名单都由 npm 处理。
    expect(manifest.scripts['install:gwm']).toBe('node tools/install-gwm.mjs');
    expect(manifest.scripts['install:gwm:active']).toBeUndefined();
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
