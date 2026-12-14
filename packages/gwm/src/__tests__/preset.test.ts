import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadPackagedPreset, resolveConfigPreset } from '../preset.js';

/** 写一个临时 preset 文件并跑回调，结束后清理目录。 */
function withPresetFile<T>(content: string, run: (file: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'gwm-preset-'));
  try {
    const file = join(dir, 'preset.json');
    writeFileSync(file, content);
    return run(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('config preset', () => {
  it('没有随包 preset 时只用内置默认', () => {
    // 公开包不带 preset.json：解析结果必须与内置默认完全一致。
    expect(loadPackagedPreset('/nonexistent/preset.json')).toEqual({});
    expect(resolveConfigPreset('/nonexistent/preset.json')).toEqual({
      aliases: { 'github.com': 'github' },
    });
  });

  it('随包 preset 追加别名，不覆盖内置项', () => {
    withPresetFile(JSON.stringify({ aliases: { 'git.example.com': '' } }), file => {
      expect(resolveConfigPreset(file)).toEqual({
        aliases: { 'github.com': 'github', 'git.example.com': '' },
      });
    });
  });

  it('同名别名由随包 preset 覆盖', () => {
    withPresetFile(JSON.stringify({ aliases: { 'github.com': 'gh' } }), file => {
      expect(resolveConfigPreset(file).aliases).toEqual({ 'github.com': 'gh' });
    });
  });

  it('空 aliases 时仍是内置默认', () => {
    withPresetFile(JSON.stringify({ aliases: {} }), file => {
      expect(resolveConfigPreset(file)).toEqual({ aliases: { 'github.com': 'github' } });
    });
  });

  it('非法 JSON 直接失败，不静默退化成默认值', () => {
    withPresetFile('{ not json', file => {
      expect(() => loadPackagedPreset(file)).toThrowError(
        expect.objectContaining({ code: 'INVALID_ARGUMENT' }),
      );
    });
  });

  it('别名值必须是字符串', () => {
    withPresetFile(JSON.stringify({ aliases: { 'git.example.com': 1 } }), file => {
      expect(() => loadPackagedPreset(file)).toThrowError(
        expect.objectContaining({ code: 'INVALID_ARGUMENT' }),
      );
    });
  });

  it('不认识的字段直接报错，避免打包的人以为它生效了', () => {
    withPresetFile(JSON.stringify({ aliases: {}, cloneDir: '/tmp/x' }), file => {
      expect(() => loadPackagedPreset(file)).toThrowError(
        expect.objectContaining({ code: 'INVALID_ARGUMENT' }),
      );
    });
  });
});
