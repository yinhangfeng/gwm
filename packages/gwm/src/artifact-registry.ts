/**
 * 产物名字的单一来源（artifact registry）。
 *
 * `gwm sweep` 按**重建代价**把名字分成 `regenerable` / `regenerable_expensive`
 * 两档，并给歧义名字加上文守卫。名字、匹配类型、tier 与守卫全部集中在这里，
 * 扫描层只做派生：名单漂移会让"配置里写了 `node_modules` 却永远扫不到"变成
 * 一个只能靠读代码才能发现的问题。
 *
 * 分档判据是"删了之后重建有多贵"，不是"是不是依赖目录"。依赖树
 * （`node_modules`、`.venv`、`Pods`）与普通构建输出都能在几十秒到几分钟内重建，
 * 靠闲置门槛与回收站兜底就够了，因此都在 `regenerable`；`regenerable_expensive`
 * 只留给代价真正高的少数——目前是 Unity 的 `Library`/`Saved`/`DerivedDataCache`
 * （完整 reimport 是小时级，`Saved` 还存着编辑器状态）。
 *
 * 新增产物名只需改这里；`artifact-registry.test.ts` 会校验两个消费者的派生结果
 * 与注册表一致。
 */

/**
 * sweep 的重建代价分档。
 *
 * - `regenerable`：重建代价低，默认回收。
 * - `regenerable_expensive`：重建代价高（目前只有 Unity 引擎产物），需显式开启。
 */
export type ArtifactTier = 'regenerable' | 'regenerable_expensive';

/** 匹配类型：目录名精确、目录名后缀、单文件。 */
export type ArtifactKind = 'directory' | 'directory-suffix' | 'file';

/**
 * 歧义名字的上下文守卫。
 *
 * `build`、`bin`、`obj` 这类名字在真实项目里既可能是构建输出，也可能是源码目录或
 * 发布产物。只有同级存在对应 marker 时才允许当作产物。
 */
export interface ArtifactGuard {
  /**
   * 同级必须存在其中任意一个文件。
   *
   * 支持 `*.suffix` 后缀形式（例如 `*.csproj`）：单个项目文件名带工程名，
   * 无法用精确名表达。
   */
  nextTo?: readonly string[];
  /** 同级必须存在其中任意一个目录。 */
  nextToDirectory?: readonly string[];
}

export interface ArtifactSpec {
  name: string;
  kind: ArtifactKind;
  /**
   * sweep 的 tier；`undefined` 表示 sweep **不**回收该名字。
   *
   * 只有确实不适合机器级回收的名字才留空，例如 `.cache`（名字过于通用，
   * 在机器级范围下可能命中工具自己的状态目录）与 `*.test`（后缀会命中
   * `.env.test` 这类手写配置）。
   */
  sweepTier?: ArtifactTier;
  /** 仅 sweep 使用：歧义名字的上下文守卫。 */
  guard?: ArtifactGuard;
}

/**
 * 注册表：名字、匹配类型、tier 与上下文守卫的唯一来源。
 *
 * 顺序即 `sweepArtifactNames()` 的顺序（golden 测试锁定）。
 */
export const ARTIFACT_REGISTRY: readonly ArtifactSpec[] = [
  // ---- JavaScript / TypeScript 安装树与构建输出 ----
  {
    name: 'node_modules',
    kind: 'directory',
    sweepTier: 'regenerable',
  },
  { name: 'dist', kind: 'directory', sweepTier: 'regenerable' },
  {
    name: 'build',
    kind: 'directory',
    sweepTier: 'regenerable',
    guard: {
      nextTo: [
        'build.gradle',
        'build.gradle.kts',
        'settings.gradle',
        'CMakeLists.txt',
        'package.json',
      ],
    },
  },
  {
    name: '.next',
    kind: 'directory',
    sweepTier: 'regenerable',
  },
  { name: 'temp', kind: 'directory', sweepTier: 'regenerable' },
  {
    name: '*.tsbuildinfo',
    kind: 'file',
    sweepTier: 'regenerable',
  },
  // ---- JavaScript / TypeScript 框架缓存与构建输出 ----
  {
    name: '.turbo',
    kind: 'directory',
    sweepTier: 'regenerable',
  },
  { name: '.nx', kind: 'directory', sweepTier: 'regenerable' },
  {
    name: '.parcel-cache',
    kind: 'directory',
    sweepTier: 'regenerable',
  },
  {
    name: '.nuxt',
    kind: 'directory',
    sweepTier: 'regenerable',
  },
  {
    name: '.output',
    kind: 'directory',
    sweepTier: 'regenerable',
  },
  {
    name: '.svelte-kit',
    kind: 'directory',
    sweepTier: 'regenerable',
  },
  {
    name: '.angular',
    kind: 'directory',
    sweepTier: 'regenerable',
  },
  {
    name: '.astro',
    kind: 'directory',
    sweepTier: 'regenerable',
  },
  {
    name: '.docusaurus',
    kind: 'directory',
    sweepTier: 'regenerable',
  },
  {
    name: 'storybook-static',
    kind: 'directory',
    sweepTier: 'regenerable',
  },
  {
    name: 'cdk.out',
    kind: 'directory',
    sweepTier: 'regenerable',
  },
  // ---- JavaScript / TypeScript 记账型缓存与部署状态 ----
  // 这一段里除 `.cache` 之外的条目都是 `regenerable`，**默认会回收**。
  {
    name: 'coverage',
    kind: 'directory',
    sweepTier: 'regenerable',
  },
  {
    name: '.nyc_output',
    kind: 'directory',
    sweepTier: 'regenerable',
  },
  {
    name: '.eslintcache',
    kind: 'file',
    sweepTier: 'regenerable',
  },
  {
    name: '.stylelintcache',
    kind: 'file',
    sweepTier: 'regenerable',
  },
  // `.cache` 名字过于通用：机器级范围下可能命中工具自己的状态目录，
  // 因此 sweep 不回收它，即使写进 `artifacts` 名单也会被拒绝。
  { name: '.cache', kind: 'directory' },
  {
    name: '.expo',
    kind: 'directory',
    sweepTier: 'regenerable',
  },
  {
    name: '.serverless',
    kind: 'directory',
    sweepTier: 'regenerable',
  },
  // ---- 本地索引与工具状态 ----
  // CodeGraph 在项目根生成的索引目录：删掉后下次索引时重建。
  {
    name: '.codegraph',
    kind: 'directory',
    sweepTier: 'regenerable',
  },
  // ---- Python ----
  {
    name: '__pycache__',
    kind: 'directory',
    sweepTier: 'regenerable',
  },
  {
    name: '.pytest_cache',
    kind: 'directory',
    sweepTier: 'regenerable',
  },
  {
    name: '.mypy_cache',
    kind: 'directory',
    sweepTier: 'regenerable',
  },
  {
    name: '.ruff_cache',
    kind: 'directory',
    sweepTier: 'regenerable',
  },
  {
    name: '.venv',
    kind: 'directory',
    sweepTier: 'regenerable',
  },
  {
    name: 'venv',
    kind: 'directory',
    sweepTier: 'regenerable',
  },
  { name: '.tox', kind: 'directory', sweepTier: 'regenerable' },
  { name: '.nox', kind: 'directory', sweepTier: 'regenerable' },
  {
    name: '.hypothesis',
    kind: 'directory',
    sweepTier: 'regenerable',
  },
  {
    name: '.ipynb_checkpoints',
    kind: 'directory',
    sweepTier: 'regenerable',
  },
  {
    name: 'htmlcov',
    kind: 'directory',
    sweepTier: 'regenerable',
  },
  {
    name: '*.egg-info',
    kind: 'directory-suffix',
    sweepTier: 'regenerable',
  },
  {
    name: '.coverage',
    kind: 'file',
    sweepTier: 'regenerable',
  },
  {
    name: 'coverage.xml',
    kind: 'file',
    sweepTier: 'regenerable',
  },
  // ---- Go ----
  {
    name: 'bin',
    kind: 'directory',
    sweepTier: 'regenerable',
    // `bin` 在 Maven 与 .NET 项目里都是构建输出，两种 marker 都要认。
    guard: { nextTo: ['pom.xml', '*.csproj', '*.sln'] },
  },
  // `*.test` 会命中 `.env.test`、`Dockerfile.test` 这类手写配置，机器级范围下
  // 误删代价太高，因此 sweep 不支持它。
  { name: '*.test', kind: 'file' },
  {
    name: 'coverage.out',
    kind: 'file',
    sweepTier: 'regenerable',
  },
  {
    name: '*.coverprofile',
    kind: 'file',
    sweepTier: 'regenerable',
  },

  // ---- 以下仅 sweep 支持：本组织技术栈之外的项目类型 ----
  // Rust
  {
    name: 'target',
    kind: 'directory',
    sweepTier: 'regenerable',
  },
  // Java / Kotlin / Android
  {
    name: '.gradle',
    kind: 'directory',
    sweepTier: 'regenerable',
  },
  // Swift / CocoaPods
  {
    name: 'Pods',
    kind: 'directory',
    sweepTier: 'regenerable',
  },
  // Python（pixi）
  {
    name: '.pixi',
    kind: 'directory',
    sweepTier: 'regenerable',
  },
  // Python venv 的另一种命名
  {
    name: 'env',
    kind: 'directory',
    sweepTier: 'regenerable',
  },
  // Zig
  {
    name: 'zig-out',
    kind: 'directory',
    sweepTier: 'regenerable',
  },
  {
    name: '.zig-cache',
    kind: 'directory',
    sweepTier: 'regenerable',
  },
  {
    name: 'zig-cache',
    kind: 'directory',
    sweepTier: 'regenerable',
  },
  // Haskell
  {
    name: '.stack-work',
    kind: 'directory',
    sweepTier: 'regenerable',
  },
  {
    name: 'dist-newstyle',
    kind: 'directory',
    sweepTier: 'regenerable',
  },
  // Elixir
  {
    name: '_build',
    kind: 'directory',
    sweepTier: 'regenerable',
  },
  // Terraform
  {
    name: '.terraform',
    kind: 'directory',
    sweepTier: 'regenerable',
  },
  // .NET
  {
    name: 'obj',
    kind: 'directory',
    sweepTier: 'regenerable',
    // `obj/` 是 .NET 的中间产物目录；Maven 没有这个概念。
    guard: { nextTo: ['*.csproj', '*.sln'] },
  },
  // Unity / Unreal：名字在项目外也可能出现，需要同级 ProjectSettings/Assets 佐证。
  {
    name: 'Library',
    kind: 'directory',
    sweepTier: 'regenerable_expensive',
    guard: { nextToDirectory: ['ProjectSettings', 'Assets'] },
  },
  {
    name: 'Temp',
    kind: 'directory',
    sweepTier: 'regenerable',
    guard: { nextToDirectory: ['ProjectSettings', 'Assets'] },
  },
  {
    name: 'Saved',
    kind: 'directory',
    sweepTier: 'regenerable_expensive',
    guard: { nextToDirectory: ['ProjectSettings', 'Assets'] },
  },
  {
    name: 'DerivedDataCache',
    kind: 'directory',
    sweepTier: 'regenerable_expensive',
    guard: { nextToDirectory: ['ProjectSettings', 'Assets'] },
  },
];

/** 按名字查注册表项。 */
const BY_NAME = new Map<string, ArtifactSpec>(
  ARTIFACT_REGISTRY.map(spec => [spec.name as string, spec]),
);

export function artifactSpec(name: string): ArtifactSpec | undefined {
  return BY_NAME.get(name);
}

/**
 * 名字是否命中某个模式。`*.suffix` 按后缀匹配，其它按精确相等。
 *
 * 注意 `*.egg-info` 是**目录后缀**模式，`*.tsbuildinfo` 是**单文件**后缀模式：
 * 两者靠 `ArtifactKind` 区分，不能只看模式本身。
 */
export function artifactNameMatches(name: string, pattern: string): boolean {
  return pattern.startsWith('*.') ? name.endsWith(pattern.slice(1)) : name === pattern;
}

/**
 * 配置规则里匹配该名字的条目：精确名优先，其次第一个匹配的 `*.suffix` 模式。
 *
 * 扫描层与发现层共用同一套优先级，避免两处各写一遍匹配逻辑。
 */
export function artifactRuleForName<T extends { name: string }>(
  name: string,
  rules: readonly T[],
): T | undefined {
  let suffix: T | undefined;
  for (const rule of rules) {
    if (rule.name.startsWith('*.')) {
      if (!suffix && artifactNameMatches(name, rule.name)) suffix = rule;
    } else if (rule.name === name) {
      return rule;
    }
  }
  return suffix;
}

/** 所有 sweep 支持的名字（含目录、后缀模式与单文件），供配置白名单校验。 */
export function sweepArtifactNames(): string[] {
  return ARTIFACT_REGISTRY.filter(spec => spec.sweepTier !== undefined).map(
    spec => spec.name as string,
  );
}

/** 所有 sweep 支持的目录名（精确匹配）。 */
export function sweepDirectoryNames(): string[] {
  return ARTIFACT_REGISTRY.filter(
    spec =>
      spec.sweepTier !== undefined && spec.kind === 'directory' && !spec.name.startsWith('*.'),
  ).map(spec => spec.name as string);
}

/** 所有 sweep 支持的目录后缀模式。 */
export function sweepDirectorySuffixPatterns(): string[] {
  return ARTIFACT_REGISTRY.filter(
    spec => spec.sweepTier !== undefined && spec.kind === 'directory-suffix',
  ).map(spec => spec.name as string);
}

/** 所有 sweep 支持的单文件模式。 */
export function sweepFilePatterns(): string[] {
  return ARTIFACT_REGISTRY.filter(spec => spec.sweepTier !== undefined && spec.kind === 'file').map(
    spec => spec.name as string,
  );
}
