/**
 * `gwm sweep` 的产物候选判定：产物集、tier 分档、上下文守卫、Git 门禁。
 *
 * 产物名单见 `artifact-registry.ts`；本文件只做 tier 与上下文守卫的派生判定，
 * 以及 Git 门禁与体积测量。机器级包缓存（pnpm store、Go mod cache、npm cache）
 * 刻意不纳入：它们的 mtime 随时在被写，实测无法用于"闲置"判定。
 */
import { lstatSync, opendirSync, readdirSync, type Dirent } from 'node:fs';
import { join } from 'node:path';
import { ARTIFACT_REGISTRY, artifactNameMatches, artifactSpec } from './artifact-registry.js';
import type { ArtifactGuard } from './artifact-registry.js';
import { sweepGit } from './git-run.js';
import { ScanBudget, InspectionError } from './manifest.js';
import type {
  ResolvedSweepArtifact,
  ResolvedSweepConfig,
  SweepEntryStat,
  SweepTier,
} from './sweep-types.js';

/**
 * 产物名字、tier 与上下文守卫全部来自 `artifact-registry.ts` 的单一注册表。
 *
 * 这里只做派生，不再维护第二份名单；派生结果由 `artifact-registry.test.ts`
 * 校验，避免"注册表里有、扫描层却永远命中不了"的漂移。
 */

/** `regenerable`：构建输出，重建便宜，默认删除。 */
export const SWEEP_CHEAP_ARTIFACTS: readonly string[] = ARTIFACT_REGISTRY.filter(
  spec => spec.sweepTier === 'regenerable' && spec.guard === undefined,
).map(spec => spec.name as string);

/**
 * 歧义名字：有 `guard` 的条目必须同级 marker 佐证才可能是产物。
 *
 * 守卫不通过时直接不算候选，而不是降级为 `REVIEW`——在无关目录上产生噪声
 * 比漏报更糟，用户会开始忽略报告。
 */
export const SWEEP_AMBIGUOUS_ARTIFACTS: readonly string[] = ARTIFACT_REGISTRY.filter(
  spec => spec.sweepTier !== undefined && spec.guard !== undefined,
).map(spec => spec.name as string);

/** 歧义名字的 tier 由注册表决定，而不是一律当成昂贵项。 */
export function sweepGuardTier(name: string): SweepTier | undefined {
  return artifactSpec(name)?.sweepTier;
}

/**
 * 把扫描层看到的 tier 解析成注册表里的真实档位。
 *
 * `sweepArtifactTier()` 对带上下文守卫的名字返回 `'ambiguous'`——那只表示"要先过
 * 守卫"，**不代表档位**。真实档位始终来自注册表；查不到时按昂贵档 fail-closed。
 * 扫描层与配置判定都必须走这里，避免两处各写一遍三元表达式而漂移。
 */
export function resolveSweepTier(name: string, tier: SweepTier | 'ambiguous'): SweepTier {
  if (tier !== 'ambiguous') return tier;
  return sweepGuardTier(name) ?? 'regenerable_expensive';
}

/** 所有 sweep 认识的产物名对应的 tier；不认识返回 undefined。 */
export function sweepArtifactTier(name: string): SweepTier | 'ambiguous' | undefined {
  // 精确名字优先（`temp` 与 `Temp` 是两个不同条目）。
  const exact = artifactSpec(name);
  if (exact) {
    if (exact.sweepTier === undefined) return undefined; // 支持但 sweep 不回收
    if (exact.guard) return 'ambiguous';
    return exact.sweepTier;
  }
  // 后缀形式（`*.tsbuildinfo`、`*.egg-info` 等）。
  for (const spec of ARTIFACT_REGISTRY) {
    if (spec.sweepTier === undefined || spec.guard !== undefined) continue;
    if (!spec.name.startsWith('*.')) continue;
    if (name.endsWith(spec.name.slice(1))) return spec.sweepTier;
  }
  return undefined;
}

/** 该档位在当前启用的 tier 里是否可回收。档位须是 `resolveSweepTier()` 的结果。 */
export function sweepTierEnabled(tier: SweepTier, enabled: readonly SweepTier[]): boolean {
  return enabled.includes(tier);
}

/** 配置里匹配该名字的产物规则：精确名优先，其次第一个匹配的 `*.suffix` 模式。 */
export function configuredSweepArtifact(
  name: string,
  artifacts: readonly ResolvedSweepArtifact[],
): ResolvedSweepArtifact | undefined {
  let suffix: ResolvedSweepArtifact | undefined;
  for (const rule of artifacts) {
    if (rule.name.startsWith('*.')) {
      if (!suffix && artifactNameMatches(name, rule.name)) suffix = rule;
    } else if (rule.name === name) {
      return rule;
    }
  }
  return suffix;
}

/** 一个名字在当前配置下的生效产物定义。 */
export interface EffectiveSweepArtifact {
  tier: SweepTier;
  guard?: ArtifactGuard;
  enabled: boolean;
}

/**
 * 解析一个目录/文件名是否产物、以及它的生效 tier / guard / 启用状态。
 *
 * 配置规则优先于内置注册表：显式列出的名字默认启用（不受 `tiers` 过滤），
 * 可用 `enabled: false` 禁用；未列出的内置名字仍按 `tiers` 分组判定。
 */
export function resolveSweepArtifact(
  name: string,
  config: Pick<ResolvedSweepConfig, 'tiers' | 'artifacts'>,
): EffectiveSweepArtifact | undefined {
  const rule = configuredSweepArtifact(name, config.artifacts);
  if (rule) {
    return {
      tier: rule.tier,
      ...(rule.guard ? { guard: rule.guard } : {}),
      enabled: rule.enabled,
    };
  }
  const tier = sweepArtifactTier(name);
  if (tier === undefined) return undefined;
  const resolved = resolveSweepTier(name, tier);
  const guard = artifactSpec(name)?.guard;
  return {
    tier: resolved,
    ...(guard ? { guard } : {}),
    enabled: sweepTierEnabled(resolved, config.tiers),
  };
}

/**
 * 该名字在当前配置下是否可回收（仅看配置选择，不含安全门禁）。
 *
 * 配置规则优先；否则按内置注册表的 tier 与 `tiers` 判定。
 */
export function sweepArtifactEnabled(
  name: string,
  tier: SweepTier | 'ambiguous',
  config: Pick<ResolvedSweepConfig, 'tiers' | 'artifacts'>,
): boolean {
  const rule = configuredSweepArtifact(name, config.artifacts);
  if (rule) return rule.enabled;
  // 守卫名字的真实档位在注册表里，不能因为"带守卫"就默认按昂贵档关闭。
  return sweepTierEnabled(resolveSweepTier(name, tier), config.tiers);
}

/**
 * 上下文守卫判定：`parent` 是同级的项目根目录。
 * 无守卫定义的歧义名字一律不通过（fail-closed）。
 */
export function sweepContextAllowed(
  name: string,
  parent: string,
  guard: ArtifactGuard | undefined = artifactSpec(name)?.guard,
): boolean {
  if (!guard) return false;
  const files = guard.nextTo ?? [];
  const directories = guard.nextToDirectory ?? [];
  if (files.length === 0 && directories.length === 0) return false;

  // 后缀形式的 marker（`*.csproj`、`*.sln`）需要列一次目录才能匹配；
  // 精确名走 `lstat` 更快，所以只在确实有后缀项时才读目录。
  const suffixes = files.filter(file => file.startsWith('*.')).map(file => file.slice(1));
  const exacts = files.filter(file => !file.startsWith('*.'));

  for (const file of exacts) {
    const stat = lstatSync(join(parent, file), { throwIfNoEntry: false });
    if (stat?.isFile()) return true;
  }
  if (suffixes.length) {
    let entries: Dirent<string>[] = [];
    try {
      entries = readdirSync(parent, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const entryName = entry.name;
      if (typeof entryName === 'string' && suffixes.some(suffix => entryName.endsWith(suffix)))
        return true;
    }
  }
  for (const directory of directories) {
    const stat = lstatSync(join(parent, directory), { throwIfNoEntry: false });
    if (stat?.isDirectory()) return true;
  }
  return false;
}

/**
 * 记录一个目录的元组，供删除前复核对比。
 *
 * 用 `bigint: true` 读取以获得纳秒时间戳字段。注意**纳秒字段不等于纳秒分辨率**：
 * 实测 ext4 上同一时钟 tick 内的多次写入共享同一个值，所以"扫描后立刻新增文件"
 * 仍可能逃过对比。元组对比缩小窗口但不消除窗口；安全依赖的是前置门禁。
 */
export function sweepEntryStat(path: string): SweepEntryStat | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false, bigint: true });
  if (!stat) return undefined;
  const dev = Number(stat.dev);
  const ino = Number(stat.ino);
  const size = Number(stat.size);
  if (![dev, ino, size].every(Number.isSafeInteger)) return undefined;
  if (typeof stat.mtimeNs !== 'bigint' || typeof stat.ctimeNs !== 'bigint') return undefined;
  return {
    dev,
    ino,
    size,
    mtimeNs: stat.mtimeNs.toString(),
    ctimeNs: stat.ctimeNs.toString(),
  };
}

export function sweepEntryStatEqual(a: SweepEntryStat, b: SweepEntryStat): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

/**
 * 把 `opendirSync({ encoding: 'buffer' })` 给出的原始目录名解码为字符串。
 *
 * 用 buffer 形态是刻意的：Node 的字符串形态在非法 UTF-8 上会静默替换字符，
 * 而静默替换会让两个不同目录名变成同一个路径，进而让"这个产物是哪一个"不可判定。
 * 非法编码返回 `undefined`，调用方应跳过该项而不是猜测。
 */
export function sweepDirectoryName(name: unknown): string | undefined {
  if (!Buffer.isBuffer(name)) return undefined;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(name);
  } catch {
    return undefined;
  }
}

/**
 * 目录内是否含 `.git`（目录或文件），任意深度，不跟随 symlink。
 *
 * 命中即拒绝回收：`.venv/src` 里的可编辑安装、`node_modules` 里的
 * `npm install -e` checkout 都可能带 `.git`，删掉会丢失本地工作。
 */
/**
 * 目录是否像一个 **bare** 仓库（没有 `.git` 条目，但自己就是 Git 数据库）。
 *
 * `.git` 条目判据抓不到这种形态：`dist/vendor/repo.git` 是真实 bare 仓库，里面
 * 只有 `HEAD` / `objects/` / `refs/`。只看名字以 `.git` 结尾就做三次 lstat，
 * 成本可忽略；`HEAD` + `objects/` 同时存在即认定（reftable 后端可能没有 `refs/`）。
 */
function sweepLooksBare(dir: string, name: string): boolean {
  if (!name.endsWith('.git')) return false;
  const candidate = join(dir, name);
  if (!lstatSync(join(candidate, 'HEAD'), { throwIfNoEntry: false })?.isFile()) return false;
  return Boolean(lstatSync(join(candidate, 'objects'), { throwIfNoEntry: false })?.isDirectory());
}

export function sweepContainsGitCheckout(root: string, budget = new ScanBudget()): boolean {
  const stack = [root];
  while (stack.length) {
    const current = stack.pop()!;
    budget.check();
    budget.add();
    let handle;
    try {
      handle = opendirSync(current, { encoding: 'buffer' as BufferEncoding });
    } catch {
      // 不可读的目录：无法证明安全，交给调用方判 REVIEW。
      throw new InspectionError('permission_denied', current);
    }
    try {
      for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
        budget.check();
        const name = sweepDirectoryName(entry.name);
        if (name === undefined) throw new InspectionError('path_encoding_uncertain', current);
        if (name === '.git') return true;
        const child = join(current, name);
        const stat = lstatSync(child, { throwIfNoEntry: false });
        if (stat?.isDirectory() && !stat.isSymbolicLink()) {
          if (sweepLooksBare(current, name)) return true;
          stack.push(child);
        }
      }
    } finally {
      handle.closeSync();
    }
  }
  return false;
}

/**
 * `git check-ignore` 是否正向命中该路径。
 *
 * `path` 必须是**相对 worktree 的路径**：Git 的 pathspec 与 `-z --stdin` 输出都以
 * worktree 为基准，传绝对路径会命中 `fatal: ... is outside repository`。
 * `--no-index` 让未被跟踪但被忽略的路径也能命中。
 */
export function sweepIsIgnored(
  worktree: string,
  relativePath: string,
  budget = new ScanBudget(),
): boolean {
  const raw = sweepGit(
    worktree,
    ['check-ignore', '--no-index', '-v', '-z', '--stdin'],
    budget,
    true,
    `${relativePath}\0`,
  );
  if (!raw) return false;
  if (!raw.endsWith('\0')) throw new InspectionError('ignored_output_incomplete');
  const records = raw.slice(0, -1).split('\0');
  // `-v -z` 每条命中输出 4 个 NUL 分隔字段：source / linenum / pattern / pathname。
  if (records.length !== 4) throw new InspectionError('ignored_output_invalid');
  const [source, line, pattern, name] = records as [string, string, string, string];
  if (!source || !/^\d+$/.test(line) || !pattern || name !== relativePath)
    throw new InspectionError('ignored_output_invalid');
  // 否定规则（`!pattern`）意味着"明确不忽略"，不算候选。
  return !pattern.startsWith('!');
}

/**
 * 批量判定一组路径是否被忽略：一次 `git check-ignore` 调用处理整批。
 *
 * 单个候选一次调用的成本是真实的：一个有 10 个产物的项目要跑 10 次子进程，
 * 而 `git check-ignore` 支持 `-z --stdin` 批量输入。lysosome 也是这么做的。
 *
 * 返回 Map 中只包含**确认被忽略**的路径（与 `sweepIsIgnored` 的语义一致：
 * 否定规则 `!pattern` 不算忽略）。
 */
/**
 * 把候选路径变成**字面量** pathspec。
 *
 * Git 的 pathspec 语法会解释 `*`、`?`、`[`，以及首字符 `:` 的 magic 前缀：
 *
 * - 名为 `star*` 的候选会匹配 `starX/` 下的文件，于是**别的**候选的 tracked 文件
 *   会把这一项判成 `tracked_content`（归属错位）。
 * - 首字符是 `:` 的路径（如 `:cache/dist`）会让 `git ls-files` / `check-ignore`
 *   直接失败，整个项目的批量查询降级为 `REVIEW`，项目再也无法回收。
 *
 * `:(literal)` 前缀让 Git 跳过全部 pathspec 解析。
 */
function literalPathspec(path: string): string {
  return `:(literal)${path}`;
}

export function sweepIgnoredSubset(
  worktree: string,
  relativePaths: readonly string[],
  budget = new ScanBudget(),
): Set<string> {
  const ignored = new Set<string>();
  if (relativePaths.length === 0) return ignored;
  const wanted = new Set(relativePaths);
  const input = relativePaths.map(path => `${path}\0`).join('');
  const raw = sweepGit(
    worktree,
    ['check-ignore', '--no-index', '-v', '-z', '--stdin'],
    budget,
    true,
    input,
  );
  if (!raw) return ignored;
  if (!raw.endsWith('\0')) throw new InspectionError('ignored_output_incomplete');
  const records = raw.slice(0, -1).split('\0');
  // `-v -z` 每条命中输出 4 个字段：source / linenum / pattern / pathname。
  if (records.length % 4 !== 0) throw new InspectionError('ignored_output_invalid');
  for (let index = 0; index < records.length; index += 4) {
    const source = records[index];
    const line = records[index + 1];
    const pattern = records[index + 2];
    const name = records[index + 3];
    if (!source || !line || !/^\d+$/.test(line) || !pattern || !name)
      throw new InspectionError('ignored_output_invalid');
    if (!wanted.has(name)) throw new InspectionError('ignored_output_invalid');
    // 否定规则（`!pattern`）意味着"明确不忽略"，不算候选。
    if (!pattern.startsWith('!')) ignored.add(name);
  }
  return ignored;
}

/**
 * 批量判定一组路径内是否有 tracked 文件：一次 `git ls-files` 调用。
 *
 * 返回 Map 中只包含**含 tracked 内容**的路径。
 */
export function sweepTrackedSubset(
  worktree: string,
  relativePaths: readonly string[],
  budget = new ScanBudget(),
): Set<string> {
  const tracked = new Set<string>();
  if (relativePaths.length === 0) return tracked;
  const raw = sweepGit(
    worktree,
    ['ls-files', '-z', '--', ...relativePaths.map(literalPathspec)],
    budget,
  );
  if (!raw) return tracked;
  for (const file of raw.split('\0').filter(Boolean)) {
    // 归到**所有**包含它的候选路径下：`dist/sub/keep.txt` 既属于 `dist/sub`，
    // 也属于 `dist`。命中第一个就 break 会让结果依赖候选顺序，嵌套候选里父目录
    // 会丢掉 tracked 标记。
    for (const candidate of relativePaths)
      if (file === candidate || file.startsWith(`${candidate}/`)) tracked.add(candidate);
  }
  return tracked;
}

/**
 * 产物内是否有 tracked 文件。
 *
 * 同样用相对路径；`--` 之后是 pathspec，空输出表示该子树内没有 tracked 内容。
 */
export function sweepHasTrackedContent(
  worktree: string,
  relativePath: string,
  budget = new ScanBudget(),
): boolean {
  const raw = sweepGit(worktree, ['ls-files', '-z', '--', literalPathspec(relativePath)], budget);
  return raw.length > 0;
}

/**
 * 一次遍历同时完成两件事：测已分配体积 + 检查任意深度是否含 `.git`。
 *
 * `sweepContainsGitCheckout` 与 `sweepMeasure` 原本各走一遍整棵树。实测一个
 * 435,914 条目的 `node_modules`：分别跑 2,217ms + 2,500ms，合并后 2,504ms
 * （省 46%），字节数完全一致。
 *
 * `.git` 命中时立即返回 `containsGit: true` 且 `complete: false`——调用方会拒绝
 * 该候选，不需要再测体积。
 */
export function sweepInspectArtifact(
  root: string,
  budget = new ScanBudget(),
  gitBudget?: ScanBudget,
): {
  bytes: number;
  /**
   * 其中**与树外硬链接共享**的已分配字节数。
   *
   * 硬链接是多个目录项指向同一个 inode：删掉候选里的目录项只把 `nlink` 减 1，
   * 只要还有别的链接指向它（pnpm 的全局 store 就是典型），这些块一个都不会释放。
   * 所以 `bytes` 是"du 语义的占用"，`sharedBytes` 是"删了也不一定回来的那部分"。
   */
  sharedBytes: number;
  complete: boolean;
  containsGit: boolean;
  gitScanComplete: boolean;
} {
  const stat = lstatSync(root, { throwIfNoEntry: false });
  if (!stat)
    return {
      bytes: 0,
      sharedBytes: 0,
      complete: false,
      containsGit: false,
      gitScanComplete: false,
    };
  if (stat.isFile()) {
    const bytes = allocatedBytes(stat);
    return {
      bytes,
      // 单个文件候选：硬链接说明它自己就是共享的。
      sharedBytes: stat.nlink > 1 ? bytes : 0,
      complete: true,
      containsGit: false,
      gitScanComplete: true,
    };
  }
  if (!stat.isDirectory())
    return {
      bytes: 0,
      sharedBytes: 0,
      complete: false,
      containsGit: false,
      gitScanComplete: false,
    };

  // 体积预算与 `.git` 结论用**两个**预算、一次遍历。
  //
  // 体积预算耗尽只意味着"字节数是下界"，不该让遍历停下——否则 `.git` 结论也不
  // 可信，调用方只能拒绝候选，`node_modules` 这类大目录就永远删不掉。这里在体积
  // 预算耗尽后冻结计数、继续走完整棵树直到 `gitBudget`，一次遍历同时给出两个答案。
  const scanBudget = gitBudget ?? budget;
  let bytes = 0;
  let sharedBytes = 0;
  let complete = true;
  let bytesFrozen = false;
  let gitScanComplete = true;
  const seenInodes = new Set<string>();
  const stack = [root];
  while (stack.length) {
    const current = stack.pop()!;
    try {
      scanBudget.check();
      scanBudget.add();
    } catch {
      gitScanComplete = false;
      break;
    }
    if (!bytesFrozen) {
      try {
        budget.check();
      } catch {
        bytesFrozen = true;
        complete = false;
      }
    }
    // `.git` 在任意深度都拒绝：`npm install -e` 的 checkout、`.venv/src` 里的
    // 可编辑安装都靠这一条拦住。
    if (lstatSync(join(current, '.git'), { throwIfNoEntry: false }))
      return { bytes, sharedBytes, complete: false, containsGit: true, gitScanComplete: true };
    let entries: Dirent<Buffer>[];
    try {
      entries = readdirSync(current, {
        withFileTypes: true,
        encoding: 'buffer',
      }) as Dirent<Buffer>[];
    } catch {
      complete = false;
      continue;
    }
    for (const entry of entries) {
      // `.git` 遍历的预算按**目录**计（与 `sweepContainsGitCheckout` 一致）；
      // 按条目计会让"目录很少、文件很多"的大产物（`node_modules` 的常态）撞上限，
      // 又变成永远不可回收。真正的成本闸门是 `maxMs`。
      if (!bytesFrozen) {
        try {
          budget.add();
        } catch {
          bytesFrozen = true;
          complete = false;
        }
      }
      const name = sweepDirectoryName(entry.name);
      if (name === undefined) {
        complete = false;
        continue;
      }
      if (name === '.git')
        return { bytes, sharedBytes, complete: false, containsGit: true, gitScanComplete: true };
      const child = join(current, name);
      let isDirectory = entry.isDirectory();
      let isSymlink = entry.isSymbolicLink();
      let childStat:
        | { dev: number; ino: number; size: number; blocks: number; nlink: number }
        | undefined;
      if (!isDirectory && !isSymlink && !entry.isFile()) {
        const fallback = lstatSync(child, { throwIfNoEntry: false });
        if (!fallback) continue;
        isSymlink = fallback.isSymbolicLink();
        isDirectory = fallback.isDirectory();
        childStat = fallback;
      }
      if (isSymlink) continue;
      if (isDirectory) {
        if (sweepLooksBare(current, name))
          return { bytes, sharedBytes, complete: false, containsGit: true, gitScanComplete: true };
        stack.push(child);
        continue;
      }
      // 文件：需要 size/blocks/ino 才能统计，Dirent 不提供这些。
      const fileStat = childStat ?? lstatSync(child, { throwIfNoEntry: false });
      if (!fileStat) continue;
      if (fileStat.nlink > 1) {
        const key = `${fileStat.dev}:${fileStat.ino}`;
        // 同一 inode 在候选内出现多次时只计一次——`du` 语义。
        if (seenInodes.has(key)) continue;
        seenInodes.add(key);
        // 树内重复已去重，剩下的 `nlink` 减 1 就是树外的链接数：
        // 只要 `nlink > 1`，这个 inode 至少还有一份在候选之外（pnpm store 等），
        // 删除候选不会释放这些块。
        sharedBytes += allocatedBytes(fileStat);
      }
      bytes += allocatedBytes(fileStat);
    }
  }
  // `complete` 描述**体积**（可能是下界）；`gitScanComplete` 描述 `.git` 结论。
  // 只有整棵树的遍历在 `gitBudget` 内跑完，`gitScanComplete` 才为真。
  return { bytes, sharedBytes, complete, containsGit: false, gitScanComplete };
}

/**
 * 一个文件的**已分配**字节数（`st_blocks * 512`，与 `du` 同语义）。
 *
 * 用已分配而非 `st_size` 的理由：
 * - 稀疏文件：`st_size` 100 MiB 的文件实际只占 4 KiB，按长度算会虚报 25000 倍。
 * - 与用户 `du -sh` 看到的数字一致，报告才有意义。
 *
 * 硬链接去重由调用方按 `(dev, ino)` 处理。
 */
function allocatedBytes(stat: { blocks: number; size: number }): number {
  // `blocks: 0` 有两种含义：稀疏文件/空洞（确实没有分配块），或极少数文件系统
  // 不填充该字段。两者无法从 stat 区分，因此一律按 0 计——宁可少报，也不要把
  // "不填字段"误当成真实占用。`du` 对稀疏文件报的同样是已分配块数。
  const blocks = Number(stat.blocks);
  if (!Number.isSafeInteger(blocks)) return 0;
  return blocks > 0 ? blocks * 512 : 0;
}
