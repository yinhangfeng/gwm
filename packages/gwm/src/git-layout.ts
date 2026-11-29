/**
 * 纯文件系统的 Git 布局探测。
 *
 * `git rev-parse` 每次调用都要 fork+exec（本机实测 2~7 ms）。gwm 的 checkout
 * 扫描要对 cloneDir 下每个目录问三个问题（是不是工作区 / git-dir /
 * git-common-dir），再对每个 primary 问一次 origin。这些答案在文件系统上是
 * 确定的，因此这里用一次 lstat 加两次小文件读替代四次子进程。
 *
 * 设计原则：**只在能证明时给结论**。任何无法用文件系统证明的形态（仓库 config
 * 里带 `include`、`core.worktree`、`extensions.worktreeConfig`、损坏的 gitfile、
 * 缺失的 commondir、被注入的 `GIT_*` 重定向环境变量）都返回 `unknown`，由调用方
 * 回退到 `git`。等价性由 `__tests__/git-layout.test.ts` 覆盖。
 */
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

/**
 * 会改写 Git 目标或注入配置的环境变量。
 *
 * 与 `git-run.ts` 的同名清单保持一致：命中时文件系统的结论与 Git 实际操作的
 * 仓库可能不是同一个，必须整体回退。
 */
const REDIRECT_ENV: readonly string[] = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_CEILING_DIRECTORIES',
  'GIT_DISCOVERY_ACROSS_FILESYSTEM',
  'GIT_CONFIG',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_PARAMETERS',
];

/** 单个 config 文件的读取上限；超过即认为形态不可验证。 */
const MAX_CONFIG_BYTES = 1024 * 1024;

/**
 * 远端 origin 的解析结果。
 *
 * 只有两种确定结论：仓库 config 里没有 origin，或者拿到了它的值。任何无法用
 * 本地文件证明的情形（`include`、`core.worktree`、config 解析失败等）都在
 * `inspectGitLayout` 这一层返回 `unknown`，由调用方整体回退到 git，因此这里
 * 不需要第三个变体——留一个永不出现的 `unknown` 只会让回退逻辑看起来比实际更安全。
 */
export type OriginInspection = { kind: 'url'; url: string } | { kind: 'absent' };

/** 一个 checkout 的文件系统形态。 */
export interface GitLayout {
  /** checkout 工作目录。 */
  dir: string;
  /** `.git` 目录，或 gitfile 指向的目标。 */
  gitDir: string;
  /** worktree 共享的 Git 目录；primary 下等于 `gitDir`。 */
  commonDir: string;
  /** `core.bare = true`。 */
  bare: boolean;
  /** 是否普通 primary：非 bare 且 `gitDir` 与 `commonDir` 相同。 */
  primary: boolean;
  /** `remote.origin.url`；未配置或无法证明时给出对应变体。 */
  origin: OriginInspection;
}

export type GitLayoutInspection =
  | { kind: 'checkout'; layout: GitLayout }
  /** 目录下没有 `.git` 条目。 */
  | { kind: 'absent' }
  /** 形态无法用文件系统证明，调用方必须回退到 `git`。 */
  | { kind: 'unknown'; reason: string };

/** 当前进程里被注入的 Git 重定向环境变量。 */
export function gitRedirectEnvKeys(): string[] {
  const keys = REDIRECT_ENV.filter(key => process.env[key] !== undefined);
  for (const key of Object.keys(process.env))
    if (/^GIT_CONFIG_(KEY|VALUE)_/.test(key)) keys.push(key);
  return keys;
}

/**
 * 探测目录的 Git 布局。
 *
 * `absent` 是确定的否；`unknown` 只表示"文件系统证明不了"，不代表不是仓库。
 */
export function inspectGitLayout(dir: string): GitLayoutInspection {
  const redirects = gitRedirectEnvKeys();
  if (redirects.length > 0) return { kind: 'unknown', reason: `redirect_env:${redirects[0]}` };

  const marker = join(dir, '.git');
  const entry = safeStat(marker);
  if (!entry) return { kind: 'absent' };
  // symlink 由 statSync 跟随：Git 接受 `.git` 指向目录的 symlink。
  if (entry.isDirectory()) return layoutFrom(dir, marker);
  if (!entry.isFile()) return { kind: 'unknown', reason: 'git_entry_unexpected' };

  const gitFile = readGitFile(marker);
  if (gitFile.kind !== 'ok') return gitFile;
  return layoutFrom(dir, gitFile.gitDir);
}

function layoutFrom(dir: string, gitDir: string): GitLayoutInspection {
  const headFile = join(gitDir, 'HEAD');
  const head = readText(headFile);
  if (head === undefined) {
    return safeStat(headFile) ? { kind: 'unknown', reason: 'head_unreadable' } : { kind: 'absent' };
  }
  // Git 只认 `ref: refs/...` 或 40/64 位十六进制；其它内容它直接报 not a git repository。
  if (!isValidHead(head)) return { kind: 'unknown', reason: 'head_invalid' };

  const commonFile = join(gitDir, 'commondir');
  const commonEntry = safeStat(commonFile);
  let commonDir = gitDir;
  if (commonEntry) {
    if (!commonEntry.isFile()) return { kind: 'unknown', reason: 'commondir_unexpected' };
    const text = readText(commonFile);
    if (text === undefined) return { kind: 'unknown', reason: 'commondir_unreadable' };
    const value = text.trim();
    if (!value) return { kind: 'unknown', reason: 'commondir_empty' };
    const candidate = isAbsolute(value) ? value : resolve(gitDir, value);
    if (!safeStat(candidate)?.isDirectory())
      return { kind: 'unknown', reason: 'commondir_missing' };
    commonDir = candidate;
  } else if (!hasGitObjectStore(gitDir)) {
    // 没有 commondir 的 gitdir 必须是自包含的 Git 目录（HEAD + objects + refs）。
    // 空 `.git` 目录、只剩残骸的目录都不是仓库：Git 会报 "not a git repository"。
    return { kind: 'absent' };
  }

  const config = readGitConfig(join(commonDir, 'config'));
  if (config.kind === 'unknown') return config;
  const view = config.kind === 'ok' ? config.view : undefined;
  if (view?.worktree !== undefined) return { kind: 'unknown', reason: 'core_worktree' };
  if (view?.worktreeConfig === true)
    return { kind: 'unknown', reason: 'extensions_worktree_config' };

  const bare = view?.bare ?? false;
  return {
    kind: 'checkout',
    layout: {
      dir,
      gitDir,
      commonDir,
      bare,
      primary: !bare && samePath(gitDir, commonDir),
      origin: view?.origin === undefined ? { kind: 'absent' } : { kind: 'url', url: view.origin },
    },
  };
}

function readGitFile(
  marker: string,
): { kind: 'ok'; gitDir: string } | { kind: 'unknown'; reason: string } {
  const text = readText(marker);
  if (text === undefined) return { kind: 'unknown', reason: 'gitfile_unreadable' };
  const first = text.split(/\r?\n/, 1)[0]?.trim() ?? '';
  const match = /^gitdir:\s*(.+)$/.exec(first);
  if (!match?.[1]) return { kind: 'unknown', reason: 'gitfile_malformed' };
  // gitfile 里的相对路径相对"含 `.git` 的目录"解析，不是相对 cwd。
  const target = isAbsolute(match[1]) ? match[1] : resolve(resolve(marker, '..'), match[1]);
  if (!safeStat(target)?.isDirectory())
    return { kind: 'unknown', reason: 'gitfile_target_missing' };
  return { kind: 'ok', gitDir: target };
}

interface GitConfigView {
  bare: boolean;
  worktree?: string;
  worktreeConfig?: boolean;
  origin?: string;
}

type GitConfigRead =
  | { kind: 'ok'; view: GitConfigView }
  | { kind: 'absent' }
  | { kind: 'unknown'; reason: string };

/**
 * 解析仓库自己的 config。
 *
 * 只覆盖 gwm 需要的三个键（`core.bare` / `core.worktree` / `remote.origin.url`）
 * 与一个否决条件（`include`/`includeIf`：被包含的文件可能改写上述任一键）。
 *
 * 原则：**解析不了就 unknown**。给出一个确定的错误结论（比如把带注释的
 * `[remote "origin"] # note` 当成没有 origin）会让 `cloned` 变成 false，进而让
 * `gwm get/update` 对已 clone 的仓库报 LAYOUT_INVALID。
 */
function readGitConfig(file: string): GitConfigRead {
  const stat = safeStat(file);
  if (!stat) return { kind: 'absent' };
  if (!stat.isFile()) return { kind: 'unknown', reason: 'config_unexpected' };
  if (stat.size > MAX_CONFIG_BYTES) return { kind: 'unknown', reason: 'config_too_large' };
  const text = readText(file);
  if (text === undefined) return { kind: 'unknown', reason: 'config_unreadable' };

  const view: GitConfigView = { bare: false };
  let section = '';
  let subsection: string | undefined;
  let inOrigin = false;

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    // 续行（行尾反斜杠）需要跨行拼接才能得到最终值，这里不实现，直接回退。
    if (line.endsWith('\\')) return { kind: 'unknown', reason: 'config_continued' };

    const header = /^\[([^\]]*)\]\s*(?:[#;].*)?$/.exec(line);
    if (header) {
      const parsed = parseSectionHeader(header[1]);
      if (!parsed) return { kind: 'unknown', reason: 'config_unparsed' };
      section = parsed.section;
      subsection = parsed.subsection;
      // 被包含的 config 可能定义任意键，无法用本地文件证明最终值。
      if (section === 'include' || section === 'includeif')
        return { kind: 'unknown', reason: 'config_include' };
      inOrigin = section === 'remote' && subsection === 'origin';
      continue;
    }

    const separator = line.indexOf('=');
    const key = (separator < 0 ? line : line.slice(0, separator)).trim().toLowerCase();
    // Git 的变量名只能是字母开头、字母/数字/短横线组成；其它内容说明这份 config
    // 本身是非法的（git 会直接报错），不能拿来下结论。
    if (!/^[a-z][a-z0-9-]*$/i.test(key)) return { kind: 'unknown', reason: 'config_unparsed' };
    const value = parseConfigValue(separator < 0 ? 'true' : line.slice(separator + 1));
    if (value === undefined) return { kind: 'unknown', reason: 'config_unparsed' };
    if (section === 'core') {
      if (key === 'bare') {
        const bare = parseBool(value);
        if (bare === undefined) return { kind: 'unknown', reason: 'config_bool_invalid' };
        view.bare = bare;
      } else if (key === 'worktree') view.worktree = value;
    } else if (section === 'extensions') {
      if (key === 'worktreeconfig') {
        const worktreeConfig = parseBool(value);
        if (worktreeConfig === undefined) return { kind: 'unknown', reason: 'config_bool_invalid' };
        view.worktreeConfig = worktreeConfig;
      }
    } else if (inOrigin && key === 'url') {
      // 多值时 `git config --get` 返回最后一个，保持一致。
      view.origin = value;
    }
  }
  return { kind: 'ok', view };
}

/**
 * 解析 section header：支持 `[section]`、`[section "subsection"]`（可带尾部注释）
 * 与老式的 `[section.subsection]`。返回 undefined 表示这份 config 无法确定解析。
 */
function parseSectionHeader(
  body: string,
): { section: string; subsection: string | undefined } | undefined {
  const text = body.trim();
  const quoted = /^([A-Za-z0-9.-]+)\s+"((?:[^"\\]|\\.)*)"$/.exec(text);
  if (quoted) {
    const subsection = unescape(quoted[2]);
    if (subsection === undefined) return undefined;
    return { section: quoted[1].toLowerCase(), subsection };
  }
  if (!/^[A-Za-z0-9.-]+$/.test(text)) return undefined;
  const dot = text.indexOf('.');
  if (dot < 0) return { section: text.toLowerCase(), subsection: undefined };
  // 老式语法：第一个点之前是 section，之后整段（可含点）是 subsection。
  return { section: text.slice(0, dot).toLowerCase(), subsection: text.slice(dot + 1) };
}

/**
 * 解析一个 config 值：去引号与转义，去掉行内注释。
 *
 * 返回 undefined 表示这份 config 无法确定解析（未闭合引号、未知转义）——调用方
 * 必须回退到 git，而不是拿着截断的值下结论。
 */
function parseConfigValue(input: string): string | undefined {
  const text = input.trim();
  if (text.startsWith('"')) {
    let out = '';
    let index = 1;
    while (index < text.length) {
      const char = text[index];
      if (char === '\\') {
        const escaped = escapeChar(text[index + 1]);
        if (escaped === undefined) return undefined;
        out += escaped;
        index += 2;
        continue;
      }
      if (char === '"') return out;
      out += char;
      index += 1;
    }
    return undefined;
  }
  const comment = text.search(/[#;]/);
  return (comment < 0 ? text : text.slice(0, comment)).trim();
}

function escapeChar(char: string | undefined): string | undefined {
  switch (char) {
    case 'n':
      return '\n';
    case 't':
      return '\t';
    case 'b':
      return '\b';
    case '\\':
      return '\\';
    case '"':
      return '"';
    default:
      return undefined;
  }
}

function unescape(text: string): string | undefined {
  let out = '';
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    if (char !== '\\') {
      out += char;
      continue;
    }
    const escaped = escapeChar(text[index + 1]);
    if (escaped === undefined) return undefined;
    out += escaped;
    index += 1;
  }
  return out;
}

/**
 * Git 的布尔解析：空值、true/yes/on/1、非零整数为真；false/no/off/0 为假；
 * 其余（如 `maybe`）git 会直接报错，这里返回 undefined 让调用方回退。
 */
function parseBool(value: string): boolean | undefined {
  const text = value.trim().toLowerCase();
  if (text === '') return true;
  if (['true', 'yes', 'on'].includes(text)) return true;
  if (['false', 'no', 'off'].includes(text)) return false;
  if (/^-?\d+$/.test(text)) return Number(text) !== 0;
  return undefined;
}

function safeStat(path: string) {
  try {
    return statSync(path, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

/**
 * 自包含 Git 目录的判据：`objects/` 是目录，且 refs 存储存在
 * （files 后端的 `refs/`，或 reftable 后端的 `reftable/`）。HEAD 由调用方检查。
 */
function hasGitObjectStore(gitDir: string): boolean {
  if (!safeStat(join(gitDir, 'objects'))?.isDirectory()) return false;
  return Boolean(
    safeStat(join(gitDir, 'refs'))?.isDirectory() ||
    safeStat(join(gitDir, 'reftable'))?.isDirectory(),
  );
}

/** Git 接受的 HEAD 内容形态。 */
function isValidHead(text: string): boolean {
  const head = text.trim();
  if (/^ref:\s+refs\/\S+$/.test(head)) return true;
  return /^[0-9a-f]{40}$/i.test(head) || /^[0-9a-f]{64}$/i.test(head);
}

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

function samePath(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return resolve(a) === resolve(b);
  }
}
