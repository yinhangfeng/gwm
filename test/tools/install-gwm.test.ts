import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(import.meta.dirname, '../..');
const SCRIPT = join(ROOT, 'tools', 'install-gwm.mjs');

/** 跑安装脚本，返回退出码与输出。 */
function runInstall(args: string[]): { code: number; stdout: string; stderr: string } {
  const result = spawnSync('node', [SCRIPT, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 120_000,
  });
  return { code: result.status ?? -1, stdout: result.stdout, stderr: result.stderr };
}

describe('install-gwm 脚本', () => {
  it('--dry-run 只打印计划，不构建也不安装', () => {
    const dist = join(ROOT, 'packages', 'gwm', 'dist', 'cli.js');
    const before = existsSync(dist) ? statSync(dist).mtimeMs : null;

    const { code, stdout } = runInstall(['--dry-run']);
    expect(code).toBe(0);
    // 计划里必须出现真实安装目标与两条关键命令，否则用户无从判断要装到哪。
    const { name } = JSON.parse(
      readFileSync(join(ROOT, 'packages', 'gwm', 'package.json'), 'utf8'),
    );
    expect(stdout).toContain('安装目标：');
    expect(stdout).toContain(`node_modules/${name}`);
    expect(stdout).toContain('pnpm --dir packages/gwm run build');
    expect(stdout).toContain('npm install -g --install-links');

    // 真正的契约是"不写盘"：构建产物不该被动过。
    const after = existsSync(dist) ? statSync(dist).mtimeMs : null;
    expect(after).toBe(before);
  }, 180_000);

  it('--no-skill 时计划里不出现 skill 注册', () => {
    const { code, stdout } = runInstall(['--dry-run', '--no-skill']);
    expect(code).toBe(0);
    expect(stdout).not.toContain('skills add');
  }, 180_000);

  it('构建不按包名过滤，避免改名后静默跳过', () => {
    // 回归护栏：`pnpm --filter <包名>` 在匹配不到时以退出码 0 结束，
    // `&&` 链会照常往下走，装出过期 dist。
    const source = readFileSync(SCRIPT, 'utf8');
    expect(source).toContain("'--dir', 'packages/gwm'");
    // 只查代码里的参数字面量，注释里提到 `--filter` 是解释原因，不算违规。
    expect(source).not.toContain("'--filter'");
  });

  it('安装走 npm，而不是手工拷贝包内容', () => {
    // 手工 `cpSync` 会漏掉运行时依赖（`commander`），干净环境装完跑不起来。
    const source = readFileSync(SCRIPT, 'utf8');
    expect(source).toContain("'install', '-g', '--install-links'");
    expect(source).not.toContain('cpSync');
  });

  it('临时目录不残留', () => {
    // 脚本已不再自己打包，这里确认它没有引入 mkdtemp 之类的中转目录。
    const source = readFileSync(SCRIPT, 'utf8');
    expect(source).not.toContain('mkdtempSync');
    expect(existsSync(join(tmpdir(), 'gwm-install-'))).toBe(false);
  });
});
