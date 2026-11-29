/**
 * 仓库身份：恢复时必须能证明"还是清理时的那个仓库"。
 *
 * 只看路径或 `dev:ino` 不够——删掉重建很可能复用同一个 inode（实测出现过），
 * 于是"换了个仓库"会被误判成"同一个"。这里把三者组合起来：
 *
 * - common 目录的 `dev:ino`（同一目录内被整体替换能发现）
 * - common 目录的真实路径（移动/软链变化能发现）
 * - `remote.origin.url`（路径被另一个仓库占用时，来源不同必然不同）
 *
 * 三者任一不同就当作"不是同一个仓库"，恢复直接拒绝。
 */
import { lstatSync, realpathSync } from 'node:fs';
import { sweepGit } from './git-run.js';
import type { ScanBudget } from './manifest.js';

export function repoIdentity(primary: string, budget: ScanBudget): string | undefined {
  try {
    const commonDir = sweepGit(
      primary,
      ['rev-parse', '--path-format=absolute', '--git-common-dir'],
      budget,
      false,
    ).trim();
    if (!commonDir) return undefined;
    const stat = lstatSync(commonDir, { throwIfNoEntry: false });
    if (!stat) return undefined;
    let real = commonDir;
    try {
      real = realpathSync(commonDir);
    } catch {
      // 真实路径取不到就退回原路径：身份仍然包含 dev:ino 与来源。
    }
    let origin = '';
    try {
      origin = sweepGit(primary, ['config', '--get', 'remote.origin.url'], budget, true).trim();
    } catch {
      origin = '';
    }
    return `${stat.dev}:${stat.ino}|${real}|${origin}`;
  } catch {
    return undefined;
  }
}
