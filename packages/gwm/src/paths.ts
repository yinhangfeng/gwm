import { join } from 'node:path';
import type { CloneMode, WorktreeEncoding } from './types.js';

/**
 * 解析后的 git 地址组成部分。
 */
export interface ParsedGitUrl {
  host: string;
  owner: string;
  repo: string;
}

/**
 * 解析各种形态的 git 地址为 host/owner/repo。
 * 支持：
 * - ssh: git@git.example.com:acme/xxx.git
 * - ssh URL: ssh://git@host:port/owner/repo.git
 * - https: https://github.com/aaa/bbb.git
 */
export function parseGitUrl(gitUrl: string): ParsedGitUrl {
  let host: string;
  let path: string;

  const scpLike = gitUrl.match(/^[\w.-]+@([^:]+):(.+)$/);
  if (scpLike) {
    // scp 风格：user@host:owner/repo.git
    host = scpLike[1];
    path = scpLike[2];
  } else {
    // 带协议的 URL
    const url = new URL(gitUrl);
    // file:// 等本地协议 hostname 为空，归入 local
    host = url.hostname || 'local';
    path = url.pathname.replace(/^\/+/, '');
  }

  // 去掉结尾 .git 与多余斜杠
  path = path.replace(/\.git$/, '').replace(/\/+$/, '');
  const segments = path.split('/').filter(Boolean);
  if (segments.length < 2) {
    throw new Error(`无法从 git 地址解析 owner/repo: ${gitUrl}`);
  }
  const repo = segments[segments.length - 1];
  const owner = segments.slice(0, -1).join('/');

  return { host, owner, repo };
}

/**
 * 应用 host 别名：命中则替换为短名。
 */
export function applyAlias(host: string, aliases: Record<string, string>): string {
  return aliases[host] ?? host;
}

/**
 * 将分支名转义为 worktree 目录名：`/` -> `__`
 */
export function branchToDir(branch: string, encoding: WorktreeEncoding = 'legacy'): string {
  return encoding === 'escaped'
    ? encodeURIComponent(branch).replace(/@/g, '%40')
    : branch.replace(/\//g, '__');
}

/**
 * 将 slot 名转义为目录名：`/` -> `__`。
 */
export function slotToDir(slot: string, encoding: WorktreeEncoding = 'legacy'): string {
  return branchToDir(slot, encoding);
}

/**
 * 计算 host/owner 在磁盘上的路径前缀段。
 *
 * `aliases` 的 key 既可以是 host（如 `git.example.com`），也可以是
 * `host/owner` 组前缀（如 `git.example.com/net`）。匹配采用最长段前缀优先：
 * - 命中后，value 替换命中的前缀段；
 * - value 为空字符串时省略命中的前缀（可省略 host 层，也可同时省略 owner 组层）；
 * - 未命中的剩余 owner 段原样追加。
 */
export function repoPathPrefixSegments(
  host: string,
  owner: string,
  aliases: Record<string, string>,
): string[] {
  const fullSegments = [host, ...owner.split('/').filter(Boolean)];
  let matchedLength = 0;
  let replacement: string | undefined;

  for (const [key, value] of Object.entries(aliases)) {
    const keySegments = key.split('/').filter(Boolean);
    if (keySegments.length === 0 || keySegments.length > fullSegments.length) continue;
    if (!keySegments.every((segment, index) => segment === fullSegments[index])) continue;
    // 最长前缀优先，保证 host/owner 组别名可以覆盖 host 级别名。
    if (keySegments.length > matchedLength) {
      matchedLength = keySegments.length;
      replacement = value;
    }
  }

  if (replacement === undefined) return fullSegments;
  return [...replacement.split('/').filter(Boolean), ...fullSegments.slice(matchedLength)];
}

/**
 * 计算仓库根目录：<cloneDir>/<host|alias>/<owner>/<repo>
 * 特例：alias 显式为空字符串时省略对应前缀段：
 * - host alias 为空 → <cloneDir>/<owner>/<repo>；
 * - host/owner 组 alias 为空 → <cloneDir>/<repo>（直接落到 cloneDir 下）。
 */
export function repoDir(cloneDir: string, gitUrl: string, aliases: Record<string, string>): string {
  const { host, owner, repo } = parseGitUrl(gitUrl);
  return join(cloneDir, ...repoPathPrefixSegments(host, owner, aliases), repo);
}

/**
 * primary 主仓库目录。
 * - standard：repoRoot 本身就是普通 Git 仓库。
 * - grouped：repoRoot 是容器，@main 是普通 Git 仓库。
 */
export function primaryDir(repoRoot: string, cloneMode: CloneMode): string {
  return cloneMode === 'grouped' ? join(repoRoot, '@main') : repoRoot;
}

/**
 * 分支绑定 worktree 目录。
 */
export function branchWorktreeDir(
  repoRoot: string,
  cloneMode: CloneMode,
  branch: string,
  encoding: WorktreeEncoding = 'legacy',
): string {
  const dirName = branchToDir(branch, encoding);
  return cloneMode === 'grouped' ? join(repoRoot, dirName) : `${repoRoot}@${dirName}`;
}

/**
 * slot worktree 目录。
 */
export function slotWorktreeDir(
  repoRoot: string,
  cloneMode: CloneMode,
  slot: string,
  encoding: WorktreeEncoding = 'legacy',
): string {
  const dirName = slotToDir(slot, encoding);
  return cloneMode === 'grouped' ? join(repoRoot, `@${dirName}`) : `${repoRoot}@@${dirName}`;
}
