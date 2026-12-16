/**
 * `gwm sweep` 的仓库发现：在显式 roots 下识别任意 Git checkout。
 *
 * 不依赖 gwm 配置、不依赖 checkout 身份元数据、不假设 `<host>/<owner>/<repo>`
 * 布局：只认 Git 自身的结构证据，因为扫描范围是机器上任意仓库。
 *
 * 所有遍历都是只读的，且不跟随任何 symlink。
 */
import { lstatSync, opendirSync, readdirSync, readFileSync, type Dirent } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { ARTIFACT_REGISTRY, artifactNameMatches } from './artifact-registry.js';
import { ScanBudget, directoryName, InspectionError } from './manifest.js';
import type {
  ResolvedSweepArtifact,
  ResolvedSweepConfig,
  SweepCheckout,
  SweepDepthTruncation,
  SweepRepository,
  SweepScopeIssue,
} from './sweep-types.js';

/**
 * 内置排除：目录名匹配，任意深度，**不可被配置移除**。
 *
 * 这些目录要么是版本控制元数据、要么是回收站/系统目录、要么是包管理器与
 * 运行时自己的缓存。进入它们既无收益（里面没有"用户的 Git 项目"），
 * 又有实际风险（`~/.nvm` 里的 node 源码树、Docker 的 overlay 层）。
 */
export const SWEEP_BUILTIN_EXCLUDES: readonly string[] = [
  // 版本控制元数据
  '.git',
  '.hg',
  '.svn',
  '.fossil',
  // 回收站与系统卷
  '.Trash',
  '.Trashes',
  '.Trash-1000',
  '$RECYCLE.BIN',
  'System Volume Information',
  '.Spotlight-V100',
  '.fseventsd',
  // 依赖目录：内部不可能有用户项目的 primary
  'node_modules',
  '.venv',
  'venv',
  // 语言运行时与包管理器
  '.nvm',
  '.rvm',
  '.rustup',
  '.pyenv',
  '.rbenv',
  '.asdf',
  '.deno',
  '.volta',
  '.bun',
  '.cargo',
  '.npm',
  '.pnpm-store',
  '.yarn',
  // 通用缓存与配置
  '.cache',
  '.local',
  '.config',
  // gwm 自己的私有状态与锁目录
  '.gwm-gc-state-',
  '.gwm-operation-locks-',
  '.gwm-sweep-',
  // 系统应用目录
  'Library',
  'Applications',
  'System',
];

/**
 * 构建产物目录：遍历时直接剪枝，不下探。
 *
 * 只收录**不可能承载用户仓库**的名字：包管理器与工具链的缓存目录（`.gradle`、
 * `.m2`、`.turbo`、`Pods`、`__pycache__` 等）。它们的体量通常是源码树的几倍到
 * 几十倍，而里面不会有 Git 项目。
 *
 * **故意不含** `build` / `dist` / `out` / `obj` / `target` / `vendor` / `coverage`：
 * 这些名字虽然也常是构建输出，但同样被用户拿来放仓库——`build/<repo>`、
 * `vendor/<lib>/<sub>` 都是真实布局（后者正是 `checkoutDepth` 存在的理由）。
 * 无条件剪枝会静默漏掉它们，而报告仍宣称 `complete`。要缩小范围请用配置里的
 * `exclude`，那是显式且可见的。
 *
 * 与 `ARTIFACT_REGISTRY` 分开维护：注册表新增产物不应该隐式改变扫描范围。
 */
export const SWEEP_BUILD_OUTPUT_EXCLUDES: readonly string[] = [
  '__pycache__',
  'Pods',
  'htmlcov',
  'storybook-static',
  'cdk.out',
  '.gradle',
  '.m2',
  '.next',
  '.nuxt',
  '.turbo',
  '.parcel-cache',
  '.output',
  '.svelte-kit',
  '.angular',
  '.astro',
  '.expo',
  '.serverless',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.tox',
  '.nox',
  '.hypothesis',
  '.nyc_output',
  '.ipynb_checkpoints',
];

/**
 * 测试 fixture 路径组件：命中时不把该目录当作项目候选。
 *
 * 这不是理论洁癖。实测 lysosome 0.4.1 在本机把 gwm 测试套件自己造的
 * `.superpowers/sdd/.../review-incarnation-fixture-<随机后缀>/primary@task`
 * 当成真实 worktree 并建议 `git worktree remove`。这类目录里的 Git 仓库是
 * 测试产物，生命周期由测试框架管理。
 *
 * 注意：只排除"作为项目候选"，仍会向下遍历寻找真实仓库。
 */
export const SWEEP_FIXTURE_COMPONENTS: readonly string[] = [
  '.superpowers',
  'fixtures',
  'test-fixtures',
  '__fixtures__',
  '__tests__',
];

/** 遍历时永远不进入的目录名（与内置排除分开，语义不同）。 */
const NEVER_DESCEND = new Set(['.git', '.hg', '.svn', 'node_modules']);

/**
 * 所有产物名（含 sweep 不支持的那些）。
 *
 * 只在"这个目录是不是产物、从而不值得继续下探"的判断里用，所以取注册表的全集，
 * 而不是 sweep 当前启用的子集：`bin` 默认不删，但它下面的目录同样不可能是
 * Git 项目，值得据此剪枝。
 */
const ARTIFACT_NAMES = new Set<string>(ARTIFACT_REGISTRY.map(spec => spec.name as string));

/**
 * sweep 允许的条目硬上限。
 *
 * 实测参考：`~/oneteam_workspaces` 一个 root 含 1446 个 Git 仓库、遍历约 100 万
 * 条目（72 秒）。把硬上限放到 500 万，让这类"每个 task 一个 workdir"的容器目录
 * 能一次扫完，而不是被判 partial 后整份报告降级。
 *
 * 这个值不是安全边界，是"防止误配一个巨大 root 时无限跑"的保护。真正的成本
 * 控制靠 `limits.maxMsPerRoot` 与用户把 roots 拆细。
 */
export const SWEEP_HARD_MAX_ENTRIES = 5_000_000;
/** sweep 允许的单 root 时间硬上限（20 分钟）。 */
export const SWEEP_HARD_MAX_MS = 1_200_000;

export interface SweepDiscoveryOptions {
  /** 用于测试注入挂载点；生产从 `/proc/self/mountinfo` 读。 */
  mountPoints?: string[];
}

export interface SweepDiscoveryResult {
  repositories: SweepRepository[];
  issues: SweepScopeIssue[];
  missingRoots: string[];
  /** 因 maxDepth 未被遍历的目录；不使报告降级为 partial。 */
  depthTruncated: SweepDepthTruncation[];
  /** 跳过的 bare 仓库；预期内的边界，不使报告降级。 */
  bareRepositories: string[];
  /** 跳过的挂载点；预期内的边界，不使报告降级。 */
  mountBoundaries: string[];
  /** 遍历过的目录数，用于诊断与测试。 */
  visited: number;
}

function issue(path: string, reason: string, message: string, root?: string): SweepScopeIssue {
  return { path, reason, message, ...(root ? { root } : {}) };
}

/** 目录名是否命中内置排除（支持前缀形式如 `.gwm-sweep-`）。 */
export function isBuiltinExcluded(name: string): boolean {
  for (const pattern of SWEEP_BUILTIN_EXCLUDES) {
    if (pattern.endsWith('-')) {
      if (name.startsWith(pattern)) return true;
      continue;
    }
    if (name === pattern) return true;
  }
  return SWEEP_BUILD_OUTPUT_EXCLUDES.includes(name);
}

/** 路径是否含测试 fixture 组件。 */
export function isFixturePath(path: string): boolean {
  const parts = path.split('/').filter(Boolean);
  return parts.some(part => SWEEP_FIXTURE_COMPONENTS.includes(part));
}

/** 配置里的 exclude：目录名（任意深度）或相对 root 的路径前缀。 */
export function isConfiguredExcluded(
  path: string,
  root: string,
  name: string,
  patterns: readonly string[],
): boolean {
  if (patterns.length === 0) return false;
  const rel = relative(root, path).split('/').filter(Boolean).join('/');
  for (const pattern of patterns) {
    if (pattern.includes('/')) {
      const normalized = pattern.replace(/^\.\//, '').replace(/\/+$/, '');
      if (rel === normalized || rel.startsWith(`${normalized}/`)) return true;
      continue;
    }
    if (name === pattern) return true;
  }
  return false;
}

/** 解析 `.git` 文件（worktree 指针）里的 gitdir 行；格式非法返回 undefined。 */
function readGitPointer(file: string): string | undefined {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
  const match = /^gitdir: ([^\r\n]+)\n?$/.exec(text);
  if (!match || text.includes('\0')) return undefined;
  return match[1]!;
}

/** 从 worktree 的 gitdir 解析 common Git 目录。 */
function readCommonDir(gitDir: string): string | undefined {
  const file = join(gitDir, 'commondir');
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  return isAbsolute(trimmed) ? resolve(trimmed) : resolve(gitDir, trimmed);
}

/**
 * 判定一个目录是否是 Git checkout，并返回其 Git 目录与 common 目录。
 *
 * - `.git` 是目录 -> primary；该目录即 common（除非它自己也是某个 worktree 的 gitdir，
 *   那种情况由 `.git` 文件形态覆盖）。
 * - `.git` 是文件 -> linked worktree；从 `commondir` 解析 common。
 * - bare 仓库（无 `.git` 但有 `HEAD`/`objects`/`refs`）-> 跳过。
 */
/**
 * gitdir 是否指向一个 submodule 的元数据目录。
 *
 * 只认两种结构，避免路径里恰好含 `modules` 时误判：
 *
 * - `<...>/.git/modules/<path>`
 * - `<...>/.git/worktrees/<name>/modules/<path>`
 *
 * 两者都是"`.git` 之下、紧跟（或经 `worktrees/<name>` 之后紧跟）`modules`"。
 */
function isSubmoduleGitDir(gitDir: string): boolean {
  const segments = gitDir.split(sep).filter(Boolean);
  // 从**最后**一个 `.git` 段开始看：工作区的 `.git` 才是元数据的锚点。
  let anchor = -1;
  for (let index = segments.length - 1; index >= 0; index -= 1)
    if (segments[index] === '.git') {
      anchor = index;
      break;
    }
  if (anchor < 0) return false;
  const rest = segments.slice(anchor + 1);
  if (rest[0] === 'modules') return rest.length >= 2;
  if (rest[0] === 'worktrees' && rest.length >= 4 && rest[2] === 'modules') return true;
  return false;
}

export function classifyCheckout(
  path: string,
  /**
   * 本目录已枚举到的条目名集合。给出时可以跳过大部分 `lstat`：没有 `.git`
   * 且没有 `HEAD`/`objects`/`refs` 三件套就确定不是 checkout。
   */
  entryNames?: ReadonlySet<string>,
):
  | { kind: 'primary' | 'worktree'; gitDir: string; common: string }
  | 'bare'
  | 'submodule'
  | undefined {
  if (entryNames) {
    // 绝大多数目录在这里就返回：一次 Set 查询替代 1-4 次 lstat。
    const hasGit = entryNames.has('.git');
    const maybeBare = entryNames.has('HEAD') && entryNames.has('objects') && entryNames.has('refs');
    if (!hasGit && !maybeBare) return undefined;
  }
  const pointer = `${path}/.git`;
  const stat = lstatSync(pointer, { throwIfNoEntry: false });
  if (stat?.isDirectory() && !stat.isSymbolicLink()) {
    return { kind: 'primary', gitDir: pointer, common: pointer };
  }
  if (stat?.isFile() && !stat.isSymbolicLink()) {
    const gitDir = readGitPointer(pointer);
    if (!gitDir) return undefined;
    const absoluteGitDir = isAbsolute(gitDir) ? resolve(gitDir) : resolve(path, gitDir);
    const commondir = readCommonDir(absoluteGitDir);
    // submodule 的 gitdir 有两种形状：
    //
    //   1. 普通：`<outer>/.git/modules/<path>`，无 commondir。
    //   2. linked worktree 内：`<outer>/.git/worktrees/<wt>/modules/<path>`，
    //      **有** commondir（指向 `<...>/worktrees/<wt>/modules`）。
    //
    // 第 2 种不含 `/.git/modules/` 中缀，早期的 `includes()` 判断漏掉它，于是它
    // 回落到 `dirname(dirname(gitDir))`、被注册成外层仓库的一个 worktree，随后
    // 当成独立项目枚举产物并标 REMOVABLE——而 submodule 的工作区是外层仓库的
    // tracked 内容（gitlink），设计明确要求不进入、不删其内部任何东西。
    //
    // 因此结构判断必须**先于** commondir 判断。
    if (isSubmoduleGitDir(absoluteGitDir)) return 'submodule';
    const common = commondir ?? dirname(dirname(absoluteGitDir));
    return { kind: 'worktree', gitDir: absoluteGitDir, common };
  }
  // bare 仓库：有 HEAD/objects/refs 而无工作区。
  if (
    lstatSync(join(path, 'HEAD'), { throwIfNoEntry: false }) &&
    lstatSync(join(path, 'objects'), { throwIfNoEntry: false })?.isDirectory() &&
    lstatSync(join(path, 'refs'), { throwIfNoEntry: false })?.isDirectory()
  )
    return 'bare';
  return undefined;
}

/**
 * 一次 root 遍历的可变状态。
 *
 * 预算耗尽靠抛异常中止遍历，而异常本身不携带"停在哪"的信息。用这个出参把中断
 * 目录带回调用方，`scopeIssue.path` 才能指向真正没枚举完的子树，而不是整个 root。
 */
interface SweepWalkState {
  /** 当前正在处理的目录；遍历抛错时它就是中断点。 */
  stoppedAt: string;
}

/**
 * 在 roots 下发现所有 Git checkout。
 *
 * 一个 root 的问题（权限、预算耗尽、symlink 边界）只让该 root 标 `partial`，
 * 不影响其它 root——一台机器上某个挂载盘异常不应该让整个 cron 任务失效。
 */
export function discoverSweepRepositories(
  config: ResolvedSweepConfig,
  options: SweepDiscoveryOptions,
): SweepDiscoveryResult {
  const repositories = new Map<string, SweepRepository>();
  const issues: SweepScopeIssue[] = [];
  const missingRoots: string[] = [];
  const depthTruncated: SweepDepthTruncation[] = [];
  const bareRepositories: string[] = [];
  const mountBoundaries: string[] = [];
  let visited = 0;

  const register = (
    path: string,
    classified: { kind: 'primary' | 'worktree'; gitDir: string; common: string },
    excludedReason?: string,
  ): void => {
    const existing = repositories.get(classified.common);
    const checkout: SweepCheckout = {
      path,
      kind: classified.kind,
      gitDir: classified.gitDir,
      ...(excludedReason ? { excludedReason } : {}),
    };
    if (existing) {
      // 同一 common 下先出现的 worktree 可能早于 primary；不覆盖已有条目。
      if (!existing.checkouts.some(item => item.path === checkout.path))
        existing.checkouts.push(checkout);
      if (classified.kind === 'primary') existing.primary = path;
      return;
    }
    repositories.set(classified.common, {
      ...(classified.kind === 'primary' ? { primary: path } : {}),
      common: classified.common,
      checkouts: [checkout],
    });
  };

  for (const root of config.roots) {
    const rootStat = lstatSync(root, { throwIfNoEntry: false });
    if (!rootStat || !rootStat.isDirectory()) {
      missingRoots.push(root);
      continue;
    }
    const rootBudget = new ScanBudget({
      maxEntries: config.maxEntries,
      maxMs: config.maxMsPerRoot,
      // 机器级扫描需要比默认值（20 万条 / 60 秒）更大的预算：
      // 实测家目录 26 万目录会撞条目上限，5 分钟也会撞时间上限。
      // 配置里的值必须真的生效，不能被 `Math.min` 静默钳掉。
      maxEntriesLimit: SWEEP_HARD_MAX_ENTRIES,
      maxMsLimit: SWEEP_HARD_MAX_MS,
    });
    // 记录遍历真正停下的目录。预算耗尽时只有它的子树还有没枚举到的仓库，
    // 把整份降级摊到整个 root 会连坐已经完整扫过的项目——那些项目的产物门禁
    // 是逐项独立验证的，截断只会漏候选，不会多删。
    const walkState: SweepWalkState = { stoppedAt: root };
    try {
      walkRoot(root, config, rootBudget, register, issues, walkState);
    } catch (cause) {
      issues.push(
        issue(
          walkState.stoppedAt,
          cause instanceof InspectionError ? cause.reason : 'scan_failed',
          // 附上实际消耗，便于判断是"目录太多"还是"预算太小"。
          `${cause instanceof Error ? cause.message : String(cause)} (entries=${rootBudget.count}/${rootBudget.maxEntries}, ms=${Math.round(rootBudget.clock() - rootBudget.started)}/${rootBudget.maxMs})`,
          root,
        ),
      );
    }
  }

  function walkRoot(
    root: string,
    cfg: ResolvedSweepConfig,
    rootBudget: ScanBudget,
    onCheckout: typeof register,
    onIssue: SweepScopeIssue[],
    state: SweepWalkState,
  ): void {
    // 挂载点集合预先规范化一次。原实现在**每个访问目录**上对 41 个挂载点各调
    // 两次 `resolve`（`some` 内部反复求值），真实工作区 18 万目录 ≈ 1470 万次
    // 路径规范化，单这一条占了 discovery 总耗时的一半。
    // `path` 由 `join(root, ...)` 链生成，始终是规范化绝对路径，直接 `has` 等价。
    const mountSet = new Set(
      (options.mountPoints ?? []).filter(point => point !== '/').map(point => resolve(point)),
    );
    const rootDevice = lstatSync(root)!.dev;
    // `checkoutDepth` 记录"当前路径位于第几层 checkout 之内"。容器布局里嵌套
    // 仓库总是浅层的，用这个计数把下探限制在 `cfg.checkoutDepth` 层之内，
    // 避免遍历每个仓库的完整源码树。
    // 父目录枚举时已经知道每个子项的名字与类型，这里把"本目录含哪些条目名"
    // 传下去，`classifyCheckout` 就能跳过 4 次 `lstat`（profile 里 lstat 占 20.9%）。
    const stack: { path: string; depth: number; checkoutDepth: number }[] = [
      { path: root, depth: 0, checkoutDepth: 0 },
    ];

    while (stack.length) {
      const { path, depth, checkoutDepth } = stack.pop()!;
      // 先记账再检查：预算在这里抛错时，真正没枚举完的是这个目录的子树。
      state.stoppedAt = path;
      // 排除名单在**入栈时**已经过滤过，这里再确认一次：被排除的目录不消耗预算。
      // 否则 `.agent_context`、`.cursor`、`.multica` 这类每个 workdir 都有的隐藏
      // 目录会白吃预算——实测一个 840 仓库的 root 因此撞上 100 万条目上限。
      if (depth > 0 && isBuiltinExcluded(basename(path))) continue;
      rootBudget.check();
      rootBudget.add();
      visited += 1;

      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) continue;
      // 挂载点是**预期内的正常边界**，不是范围错误。把它记成 scopeIssue 会让
      // 整份报告变 partial，从而任何"root 在独立数据盘上"的机器永远不删东西，
      // 也会让 schedule 的自检失败回滚。
      // 只有**严格后代**才可能是边界。root 自身若正好是一个挂载点（独立数据盘、
      // bind mount 的 `$HOME/code`），它的 `dev` 就是基线，跳过整个 root 会让
      // `disposition` 报 `complete` 却一个项目都没有——而 `schedule` 的自检
      // 只看 `partial`，于是装上一个永远不会回收任何东西的定时任务。
      if (path !== root && (stat.dev !== rootDevice || mountSet.has(path))) {
        mountBoundaries.push(path);
        continue;
      }

      // 先读本目录的条目：既用于 checkout 快速判定，也用于下面的子项枚举。
      // 原实现先 classify（最多 4 次 lstat）再 readdir，等于把目录读两遍。
      let entries: Dirent<Buffer>[] | undefined;
      if (depth <= cfg.maxDepth) {
        try {
          entries = readdirSync(path, {
            withFileTypes: true,
            encoding: 'buffer',
          }) as Dirent<Buffer>[];
        } catch (cause) {
          onIssue.push(
            issue(
              path,
              'permission_denied',
              cause instanceof Error ? cause.message : String(cause),
              root,
            ),
          );
          continue;
        }
      }
      const selfNames = entries
        ? new Set(
            entries
              .map(entry => directoryName(entry.name))
              .filter((name): name is string => name !== undefined),
          )
        : undefined;

      // 判定本目录是否是 checkout；是则记录但**不**阻止继续向下
      // （monorepo 里可能嵌套独立仓库，各自都是合法的 Git 项目）。
      let classified: ReturnType<typeof classifyCheckout>;
      try {
        classified = classifyCheckout(path, selfNames);
      } catch (cause) {
        onIssue.push(
          issue(path, 'unreadable', cause instanceof Error ? cause.message : String(cause), root),
        );
        continue;
      }
      if (classified === 'bare') {
        // bare 仓库是**预期内的常态**（gwm 自己的布局就是 bare + worktree），
        // 不是范围异常。把它记成 scopeIssue 会让整份报告变 partial，从而
        // 在任何典型开发机上永远不删任何东西，也让 schedule 的自检失败。
        bareRepositories.push(path);
        continue;
      }
      if (classified === 'submodule') {
        // submodule 的工作区属于外层仓库的 tracked 内容（gitlink），
        // 不进入、不枚举、不删除其内部任何东西。
        continue;
      }
      if (classified) {
        const excluded = checkoutExcludedReason(path, root, cfg, classified.kind);
        onCheckout(path, classified, excluded);
        // 记录后**有限下探**：一个 Git 仓库下面完全可能有其它独立仓库（"工作区
        // 容器"布局——根仓库本身是 Git 仓库，下面平铺各项目的 clone；实测真实
        // 工作区根仓库下就有 54 个仓库）。在这里直接 `continue` 会漏掉它们。
        //
        // 但也不能按 maxDepth 无限下探：那会遍历每个仓库的完整源码树
        // （`src/`、`packages/*/src/**`），实测一个 840 仓库的 root 因此扫了
        // 100 万条目、撞上预算上限并把整份报告变成 partial。嵌套仓库在容器
        // 布局里总是浅层的，所以进入 checkout 后只再枚举 `cfg.checkoutDepth` 层。
        //
        // 注意这里**不** `continue`：要继续往下走枚举本目录的子目录，只是把
        // `checkoutDepth` 加一传给子项。达到上限时停止下探，但**必须记录**——
        // 静默漏掉比明确告知更糟：`repo@branch` worktree 套 `vendor/<lib>/<sub>`
        // 这类结构会在这里被截断，而报告仍宣称 `complete`。
        if (checkoutDepth >= cfg.checkoutDepth) {
          if (!isFixturePath(path) && mightContainRepository(path, cfg.artifacts))
            depthTruncated.push({
              path,
              depth,
              maxDepth: cfg.maxDepth,
              reason: 'checkout_depth',
            });
          continue;
        }
      }

      if (depth >= cfg.maxDepth) {
        // 不静默丢弃：记录"这里因为深度限制没有继续"。
        //
        // 但只在**可能藏着 Git 项目**时才记录。实测真实工作区会产生上万条记录，
        // 几乎全部来自 `node_modules` 内的生成目录、测试 fixture、构建产物——
        // 那些目录本来就不是 sweep 的目标，为它们报警会把真正需要关注的截断
        // 淹没掉。
        if (!isFixturePath(path) && mightContainRepository(path, cfg.artifacts))
          depthTruncated.push({ path, depth, maxDepth: cfg.maxDepth });
        continue;
      }

      if (!entries) continue;
      for (const entry of entries) {
        rootBudget.check();
        let name: string;
        try {
          name = directoryName(entry.name);
        } catch {
          onIssue.push(issue(path, 'path_encoding_uncertain', '目录名不是合法 UTF-8', root));
          continue;
        }
        if (NEVER_DESCEND.has(name) || isBuiltinExcluded(name)) continue;
        // `join` 在 profile 里占 22.8%：这里路径已经是规范化的绝对路径，
        // 直接字符串拼接即可，`join` 的段分割与归一化都是白费。
        const child = `${path}/${name}`;
        if (cfg.exclude.length && isConfiguredExcluded(child, root, name, cfg.exclude)) continue;
        // `d_type` 已知时直接用 `Dirent`，避免一次 `lstat`。
        let isDirectory = entry.isDirectory();
        let isSymlink = entry.isSymbolicLink();
        if (!isDirectory && !isSymlink && !entry.isFile()) {
          // `DT_UNKNOWN`（少数文件系统）：回退到 `lstat` 才能判定类型。
          const childStat = lstatSync(child, { throwIfNoEntry: false });
          if (!childStat) continue;
          isSymlink = childStat.isSymbolicLink();
          isDirectory = childStat.isDirectory();
        }
        // symlink 一律不进入：跟随可能越出 root，且无法保证删除安全。
        if (isSymlink || !isDirectory) continue;
        stack.push({
          path: child,
          depth: depth + 1,
          checkoutDepth: classified ? checkoutDepth + 1 : checkoutDepth,
        });
      }
    }
  }

  return {
    repositories: [...repositories.values()].sort((a, b) =>
      (a.primary ?? a.common) < (b.primary ?? b.common) ? -1 : 1,
    ),
    issues,
    missingRoots,
    depthTruncated,
    bareRepositories,
    mountBoundaries,
    visited,
  };
}

/**
 * 截断的目录是否值得报告。
 *
 * 判据：下面至少还有一层**非产物、非依赖**的子目录，或者直接含 manifest。
 * 这过滤掉了绝大多数噪声——`node_modules/foo/lib/dist/...` 这类路径被截断时
 * 报告它没有任何信息量，因为那些目录本来就不该被当作 Git 项目搜索。
 */
function mightContainRepository(
  path: string,
  artifacts: readonly ResolvedSweepArtifact[],
): boolean {
  let handle;
  try {
    handle = opendirSync(path, { encoding: 'buffer' as BufferEncoding });
  } catch {
    return false;
  }
  try {
    for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
      const name = directoryName(entry.name);
      if (NEVER_DESCEND.has(name) || isBuiltinExcluded(name)) continue;
      const child = join(path, name);
      const stat = lstatSync(child, { throwIfNoEntry: false });
      if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) continue;
      // 子目录本身是产物或依赖：不是仓库候选，不报告。
      if (sweepArtifactTierName(name, artifacts)) continue;
      if (isFixtureComponent(name)) continue;
      // 再往下看一层：还有非产物、非依赖的目录，就值得报告。
      if (hasPlainSubdirectory(child, artifacts)) return true;
    }
    return false;
  } finally {
    handle.closeSync();
  }
}

/** 一层内是否还有非产物、非依赖的子目录。 */
function hasPlainSubdirectory(path: string, artifacts: readonly ResolvedSweepArtifact[]): boolean {
  let handle;
  try {
    handle = opendirSync(path, { encoding: 'buffer' as BufferEncoding });
  } catch {
    return false;
  }
  try {
    for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
      const name = directoryName(entry.name);
      if (NEVER_DESCEND.has(name) || isBuiltinExcluded(name)) continue;
      if (sweepArtifactTierName(name, artifacts)) continue;
      const stat = lstatSync(join(path, name), { throwIfNoEntry: false });
      if (stat?.isDirectory() && !stat.isSymbolicLink()) return true;
    }
    return false;
  } finally {
    handle.closeSync();
  }
}

function isFixtureComponent(name: string): boolean {
  return SWEEP_FIXTURE_COMPONENTS.includes(name);
}

/** 避免把 artifact-registry 的完整依赖拉进发现层。 */
function sweepArtifactTierName(name: string, artifacts: readonly ResolvedSweepArtifact[]): boolean {
  return ARTIFACT_NAMES.has(name) || artifacts.some(rule => artifactNameMatches(name, rule.name));
}

/**
 * 一个 checkout 的排除理由。
 *
 * 排除**不阻止发现**，只阻止它成为候选：这样报告里仍能看到"这里有个仓库但被排除了"，
 * 而不是静默消失。
 */
export function checkoutExcludedReason(
  path: string,
  root: string,
  config: ResolvedSweepConfig,
  kind: 'primary' | 'worktree',
): string | undefined {
  if (isFixturePath(relative(root, path))) return 'test_fixture';
  if (kind === 'worktree' && isFixturePath(path)) return 'test_fixture';
  const name = path.slice(path.lastIndexOf('/') + 1);
  if (isConfiguredExcluded(path, root, name, config.exclude)) return 'configured';
  return undefined;
}
