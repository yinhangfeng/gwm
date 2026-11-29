# gwm 空串 alias 扁平化设计

## 背景与目标

gwm 当前把仓库固定 clone 到 `<cloneDir>/<host|alias>/<owner>/<repo>` 三级结构。
`aliases` 表把 host 映射为短名（如 `git.example.com → example`）以缩短路径，但 host 这一级始终存在。

目标：允许把某个 host 的 alias 配置为**空字符串**，表示该 host 的仓库**省略 host 这一级目录**，
落到 `<cloneDir>/<owner>/<repo>`，从而减少常用私有托管仓库的目录嵌套。

## 核心决策（头脑风暴结论）

1. **空串语义**：`aliases` 中某 host 的值为 `""` 表示该 host 扁平化，写入路径省略 host 层。
2. **身份 vs 布局分离**：仓库“身份”（host/owner/repo）以 **git remote 解析**为权威来源；
   “布局”（落到磁盘哪一级）由**配置文件的 aliases 表**决定。
3. **`gwm list` 改用 remote 解析身份**：扫描到 primary 后用 `git remote get-url origin` +
   `parseGitUrl` 得到身份；路径段仅用于定位候选目录。无 origin 时**回退路径段解析**，
   `remote=undefined`，不丢条目。
4. **alias 按 host 键**（机制不变）：同一仓库的 `https://` 与 `git@` 两种形态解析出相同 host，
   共用同一条 alias，无需分别配置。
5. **每 cloneDir 至多一个空串 host**：避免多个 host 都省略后 `<cloneDir>/<owner>/<repo>` 无法区分、路径碰撞。
6. **同 cloneDir 内 alias 唯一**：按每层**最终生效的 cloneDir** 分组，组内同一 host 不能声明不同 alias 值
   （值相同不算冲突）；不同 cloneDir 分组各自独立。
7. **冲突 fail-fast**：违反 5 或 6 在配置加载时抛稳定错误码 `ALIAS_CONFLICT`，
   message 指明 host、冲突值、涉及的配置文件。

## 架构与改动点

### 1. 写入路径（`paths.ts`）

`repoDir` 现为 `join(cloneDir, applyAlias(host, aliases), owner, repo)`。
`node:path` 的 `join` 天然忽略空字符串段，`alias=""` 时自动得到 `<cloneDir>/<owner>/<repo>`。

- 改动：保持行为，但**显式处理空串并加注释**，防止后续被“修复”掉空段行为。
- 影响面：`primaryDir` / `branchWorktreeDir` / `slotWorktreeDir` 都基于 `repoDir` 产出的 `repoRoot`，
  自动继承扁平化，无需单独改。

示例（`aliases: { "git.example.com": "" }`）：

```
git@git.example.com:acme/cli.git      → <cloneDir>/acme/cli
https://git.example.com/acme/cli.git  → <cloneDir>/acme/cli   # 同 host，共用 alias
git@github.com:facebook/react.git       → <cloneDir>/github.com/facebook/react
```

### 2. `list` 身份解析（`repo.ts`）

`toListedRepo` 当前按路径段拆 `host/owner/repo`（`rel.length < 3` 直接丢弃），扁平化后会失真。

改为：

- 已读取的 `remoteOriginUrl(primary)` 若存在，用 `parseGitUrl(remote)` 得到权威 host/owner/repo。
- 无 origin：回退现有路径段解析（能拆几段算几段），`remote=undefined`，**不丢条目**。
- 扫描 `walk` 逻辑不变（靠 `.git` / `@main` 标记终止，天然兼容 2 级与 3 级深度）。

### 3. alias 冲突校验（`config.ts`）

在配置加载（`loadConfig` / `mergeConfigs` 附近）新增校验：

- 计算每层配置**最终生效的 cloneDir**（复用 cloneDir 继承逻辑），按 cloneDir 分组。
- 每组内：
  - 同一 host 出现两个不同 alias 值 → `ALIAS_CONFLICT`；
  - 出现两个及以上空串 host → `ALIAS_CONFLICT`。
- 值相同、或分属不同 cloneDir 分组 → 不报错。
- fail-fast：加载即校验，任何命中该配置的命令统一失败。

### 4. 错误码（`errors.ts`）

新增稳定错误码 `ALIAS_CONFLICT`。两类冲突（同 host 不同值、多个空串 host）**共用该码**，
用 message 区分；`details` 携带 `cloneDir` / `host` / 冲突值 / 涉及文件。

## 错误处理

- `ALIAS_CONFLICT` 在配置加载阶段抛出，CLI 层走既有 JSON envelope（`ok:false, error.code`）。
- 校验信息需可操作：指出是哪个 cloneDir 分组、哪个 host、冲突的值、来自哪些配置文件路径。

## 测试计划（vitest）

- **paths.test**：空串 alias → `repoDir` 产出 `<cloneDir>/<owner>/<repo>`；非空 alias 与无 alias 照旧。
- **config.test**：
  - 同 cloneDir 分组内同 host 两个不同 alias → `ALIAS_CONFLICT`；相同值不报错。
  - 同 cloneDir 分组内两个空串 host → `ALIAS_CONFLICT`。
  - 不同 cloneDir 分组各自有冲突/各有一个空串 host → 不报错（分组隔离）。
- **repo.test（listRepos）**：扁平化仓库（2 级路径）被正确识别，身份来自 remote；
  无 origin 时回退路径解析、`remote=undefined` 不丢条目。
- **端到端（cli-json.test）**：一个 host 配空串 alias，`get` 落到扁平路径；
  `list` 正确还原 host/owner/repo；`config list` / `path` 的路径字段正确。

## 文档改动

- **skill-doc.ts（core 文档）**：配置/目录布局章节补充空串 alias 扁平化语义、每 cloneDir 至多一个空串 host、
  同 cloneDir 内 alias 唯一；配置示例加空串 alias 行；错误码表新增 `ALIAS_CONFLICT`。
- **README.md**：aliases 说明段同步规则与示例、错误码说明。

## 不做（YAGNI）

- 不引入 origin 级 / 单仓库级 alias（仍按 host 键）。
- 不为无 origin 的仓库额外落地元数据来反推 host。
- 不改动 `resolveRepoContext` 的“就近声明”继承模型（仅新增 alias 校验这一约束）。
