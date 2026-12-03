#!/usr/bin/env node
/**
 * 把 `packages/gwm` 构建后安装到 Node 全局前缀（`npm root -g`）。
 *
 *   node tools/install-gwm.mjs              构建 → 全局安装 → 校验 → 注册 skill
 *   node tools/install-gwm.mjs --dry-run    只打印计划；不构建、不写盘
 *   node tools/install-gwm.mjs --no-skill   跳过 skill 注册
 *
 * 构建用 `pnpm --dir packages/gwm`，**不按包名过滤**：包改名后
 * `pnpm --filter <旧名>` 会输出「No projects matched the filters」并**以退出码 0
 * 结束**，`&&` 链照常往下走，等于静默跳过构建、装的是过期 `dist`。
 *
 * 安装交给 `npm install -g --install-links`：依赖（`commander`）与 `files` 白名单
 * 都由 npm 处理。手工拷贝包内容会漏掉依赖，在干净环境里装完就跑不起来。
 *
 * 这个脚本是仓库内的开发便利工具，不进发布包。
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PKG_DIR = join(ROOT, 'packages', 'gwm');
const argv = process.argv.slice(2);
const dryRun = argv.includes('--dry-run');
const withSkill = !argv.includes('--no-skill');

function log(message) {
  console.log(`[install-gwm] ${message}`);
}

function fail(message) {
  console.error(`[install-gwm] 失败：${message}`);
  process.exit(1);
}

/**
 * 跑一条命令；`capture` 时返回 stdout，否则直接透传输出。
 *
 * 失败时转成 `fail()`：`execFileSync` 的原始异常会带一整段 Node 栈，对"装不上"
 * 这种可预期的失败毫无信息量，真正有用的是哪条命令失败了。
 */
function run(file, args, options = {}) {
  try {
    const output = execFileSync(file, args, {
      cwd: options.cwd ?? ROOT,
      encoding: 'utf8',
      stdio: options.capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    });
    return options.capture ? output : '';
  } catch (error) {
    const command = [file, ...args].join(' ');
    const detail =
      options.capture && error && typeof error === 'object' && 'stderr' in error
        ? String(error.stderr).trim()
        : '';
    fail(`命令失败：${command}${detail ? `\n${detail}` : ''}`);
  }
}

const manifest = JSON.parse(readFileSync(join(PKG_DIR, 'package.json'), 'utf8'));
const { name, version } = manifest;

/** 全局安装目标目录。 */
function globalTarget() {
  return join(run('npm', ['root', '-g'], { capture: true }).trim(), name);
}

/** 目标目录当前装的版本；未安装返回 null。 */
function installedVersion(dir) {
  const file = join(dir, 'package.json');
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8')).version ?? null;
  } catch {
    return null;
  }
}

/** 安装后校验：包内 CLI 自报的版本必须与 package.json 一致。 */
function verify(dir) {
  const cli = join(dir, 'dist', 'cli.js');
  if (!existsSync(cli)) fail(`${cli} 不存在，安装不完整`);
  const reported = run('node', [cli, '--version'], { capture: true }).trim();
  if (reported !== version) fail(`安装后版本是 ${reported}，期望 ${version}`);
  log(`校验通过：${dir} 报告 ${reported}`);
}

function main() {
  const target = globalTarget();
  const previous = installedVersion(target);
  log(`安装目标：${target}（当前 ${previous ?? '未安装'}）`);

  if (dryRun) {
    log(`[dry-run] 将执行 pnpm --dir packages/gwm run build`);
    log(`[dry-run] 将执行 npm install -g --install-links ${PKG_DIR}`);
    if (withSkill) log('[dry-run] 将执行 npx --yes skills add packages/gwm/skill -g');
    return;
  }

  log(`构建 ${name}@${version}`);
  run('pnpm', ['--dir', 'packages/gwm', 'run', 'build']);

  run('npm', ['install', '-g', '--install-links', PKG_DIR]);
  verify(target);

  // `gwm` 可能被 PATH 里更靠前的包装脚本遮蔽（版本管理器之类）。
  // 这里只提示，不判失败：全局安装本身是成功的，遮蔽是环境问题。
  try {
    const resolved = run('sh', ['-c', 'command -v gwm'], { capture: true }).trim();
    if (resolved && resolve(resolved) !== resolve(join(dirname(dirname(target)), 'bin', 'gwm')))
      log(`提示：PATH 里的 gwm 是 ${resolved}，可能不是这次安装的那份`);
  } catch {
    // PATH 里没有 gwm 不影响安装结果。
  }

  if (withSkill) {
    log('注册随包 AI skill');
    run('npx', ['--yes', 'skills', 'add', join(PKG_DIR, 'skill'), '-g', '-a', '*', '-y']);
  }
}

main();
