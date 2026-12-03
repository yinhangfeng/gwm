#!/usr/bin/env node
/**
 * 把 `packages/gwm` 构建并安装到本机。
 *
 *   node tools/install-gwm.mjs                 装到 npm 全局前缀（npm root -g）
 *   node tools/install-gwm.mjs --active        装到「`gwm` 实际解析到的那份安装」
 *   node tools/install-gwm.mjs --dry-run       只打印计划，不写盘
 *   node tools/install-gwm.mjs --skill         顺带把 skill 装到全局 agent 目录
 *
 * 为什么要 `--active`：在版本管理器之类环境里，`npm install -g` 装到的目录不一定
 * 在 PATH 最前面。例如 `which -a gwm` 的第一顺位可能是一个包装脚本，它 exec 到某个
 * profile 下的 `node_modules/<pkg>/dist/cli.js`，于是 `npm install -g` 装完
 * `gwm --version` 还是旧版本。`--active` 解析包装脚本找到真正生效的安装目录并
 * 替换它，替换前先备份。
 *
 * 构建一律用 `pnpm --dir packages/gwm`，不按包名过滤：包改名后
 * `pnpm --filter <旧名>` 会「No projects matched the filters」并**以退出码 0 结束**，
 * `&&` 链照常往下走，等于静默跳过构建。
 *
 * 这个脚本是仓库内的开发便利工具，不进发布包。
 */

import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PKG_DIR = join(ROOT, 'packages', 'gwm');
const argv = process.argv.slice(2);
const dryRun = argv.includes('--dry-run');
const active = argv.includes('--active');
const withSkill = argv.includes('--skill');

function log(message) {
  console.log(`[install-gwm] ${message}`);
}
function fail(message) {
  console.error(`[install-gwm] 失败：${message}`);
  process.exit(1);
}
function run(file, args, options = {}) {
  const result = execFileSync(file, args, {
    cwd: options.cwd ?? ROOT,
    encoding: 'utf8',
    stdio: options.capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
  });
  return options.capture ? result : '';
}

const manifest = JSON.parse(readFileSync(join(PKG_DIR, 'package.json'), 'utf8'));
const name = manifest.name;
const version = manifest.version;

/** 解析 `gwm` 实际解析到的安装目录（来自 wrapper 里的 dist/cli.js 路径）。 */
function resolveActiveInstall() {
  let wrapper;
  try {
    wrapper = run('sh', ['-c', 'command -v gwm'], { capture: true }).trim();
  } catch {
    fail('PATH 里找不到 gwm，无法用 --active；去掉 --active 装到全局前缀');
  }
  let content;
  try {
    content = readFileSync(wrapper, 'utf8');
  } catch {
    fail(`读不到 ${wrapper}，它可能不是文本 wrapper；去掉 --active 装到全局前缀`);
  }
  const match = content.match(/["']([^"']*node_modules\/[^"']*\/dist\/cli\.js)["']/);
  if (!match) fail(`${wrapper} 里没找到 node_modules/…/dist/cli.js，无法推断安装目录`);
  return { wrapper, dir: resolve(dirname(dirname(match[1]))) };
}

/** 目标目录的现有版本；不存在时返回 null。 */
function installedVersion(dir) {
  const file = join(dir, 'package.json');
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8')).version;
  } catch {
    return null;
  }
}

function build() {
  log(`构建 ${name}@${version}`);
  run('pnpm', ['--dir', 'packages/gwm', 'run', 'build']);
}

/** 打包成 tarball，返回解包后的目录（就是发布包里该有的文件）。 */
function pack() {
  const stage = mkdtempSync(join(tmpdir(), 'gwm-install-'));
  const packed = JSON.parse(
    run('npm', ['pack', '--json', '--pack-destination', stage], { capture: true, cwd: PKG_DIR }),
  );
  const tarball = join(stage, packed[0].filename);
  run('tar', ['-xzf', tarball, '-C', stage]);
  const unpacked = join(stage, 'package');
  if (!existsSync(join(unpacked, 'dist', 'cli.js'))) fail('打包产物里没有 dist/cli.js');
  return unpacked;
}

/** 用包内容整体替换目标目录，替换前备份到 ~/backups。 */
function replaceDir(target, unpacked) {
  const previous = installedVersion(target);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const backupRoot = join(homedir(), 'backups');
  const backup = join(backupRoot, `${name.replace('/', '-')}-${previous ?? 'none'}-${stamp}`);
  if (dryRun) {
    log(`[dry-run] 将备份 ${target}（当前 ${previous ?? '未安装'}）→ ${backup}`);
    log(`[dry-run] 将用 ${unpacked} 覆盖 ${target}`);
    return;
  }
  if (existsSync(target)) {
    mkdirSync(backupRoot, { recursive: true });
    cpSync(target, backup, { recursive: true });
    log(`已备份 ${previous ?? '?'} → ${backup}`);
  }
  rmSync(join(target, 'dist'), { recursive: true, force: true });
  rmSync(join(target, 'skill'), { recursive: true, force: true });
  rmSync(join(target, 'README.md'), { force: true });
  mkdirSync(target, { recursive: true });
  cpSync(unpacked, target, { recursive: true });
}

function verify(dir) {
  const cli = join(dir, 'dist', 'cli.js');
  if (!existsSync(cli)) fail(`${cli} 不存在，安装不完整`);
  const reported = run('node', [cli, '--version'], { capture: true }).trim();
  if (reported !== version) fail(`安装后版本是 ${reported}，期望 ${version}`);
  log(`校验通过：${dir} 报告 ${reported}`);
}

function main() {
  build();
  const unpacked = pack();

  if (active) {
    const { wrapper, dir } = resolveActiveInstall();
    log(`生效入口：${wrapper}`);
    log(`安装目标：${dir}（当前 ${installedVersion(dir) ?? '未安装'}）`);
    replaceDir(dir, unpacked);
    if (!dryRun) verify(dir);
  } else {
    const root = run('npm', ['root', '-g'], { capture: true }).trim();
    const dir = join(root, name);
    log(`安装目标：${dir}（当前 ${installedVersion(dir) ?? '未安装'}）`);
    if (dryRun) {
      log(`[dry-run] 将执行 npm install -g ${unpacked}`);
    } else {
      run('npm', ['install', '-g', '--install-links', unpacked]);
      verify(dir);
      log('提示：如果 `which gwm` 的第一顺位不是这里，用 --active 重装');
    }
  }

  if (withSkill) {
    if (dryRun) log('[dry-run] 将同步全局 agent skill');
    else run('npx', ['--yes', 'skills', 'add', join(PKG_DIR, 'skill'), '-g', '-a', '*', '-y']);
  }
}

main();
