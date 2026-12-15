# gwm 产品需求文档 (PRD)

> 状态：v0.3.0
> 归属包：`packages/gwm`（`@vuact/gwm`）

## 1. 背景与动机

AI 与开发者经常需要在多个 Git 仓库之间切换：获取仓库、查看分支、创建任务工作区、定位本地路径、复用已 clone 的源码、更新到远端状态，或从 package/import 找到源码仓库。缺少统一机制时，容易遇到三个问题：

- **该用哪个仓库**：某模块 / 某 import 对应哪个源码仓库，应该查看哪个分支。
- **clone 到哪**：手工 `git clone` 散落各处，多个工作区之间无法共享同一份本地仓库。
- **怎么适配 AI 开发流**：AI Agent 通常期望打开一个普通 Git 仓库，再按需使用 worktree；如果入口就是某个分支 worktree，切换分支和隔离开发都会变得别扭。

目标是提供一个**通用 Git 工作区管理工具**：按可预测的 `host/owner/repo` 结构管理仓库，默认提供普通 Git primary 主仓库作为开发入口，并按需创建 branch worktree 或可切换分支的 slot worktree。

## 2. 目标与非目标

### 目标

- 提供 `gwm` CLI：获取 primary、创建 branch worktree、创建 slot worktree、导入已有 clone、更新、发现、定位、诊断。
- 配置文件 `.gwm-config.json`：向上查找 + 全局继承合并，仓库路径归属采用「就近声明」模型。
- `cloneMode` 只支持 `standard | grouped`，默认 `standard`。
- AI 常用命令支持稳定 JSON envelope 与错误码。
- 以极薄 skill 发现存根 + CLI 内置 AI-first playbook 避免文档漂移。

### 非目标

- 不通过 BAM，也不直接依赖 ghq。
- 不做 `look` / `create` / `import` 子命令。
- 不做旧布局兼容迁移；包尚未发布，最终文档只保留当前模型。
- 不在第一版写内部元信息文件；优先使用 Git remote 与 `git worktree list` 作为权威来源。

## 3. 核心概念

### 3.1 checkout 类型

| 类型      | 含义                                               |
| --------- | -------------------------------------------------- |
| `primary` | 主仓库，普通 Git clone，默认开发入口               |
| `branch`  | 分支绑定 worktree，目录名与目标分支绑定            |
| `slot`    | 命名工作区槽位，目录名不绑定分支，允许内部切换分支 |

`branch` worktree 当前分支如果不等于请求分支，`status/doctor` 返回 `BRANCH_MISMATCH`。`slot` worktree 只报告当前实际分支，不把分支变化视为异常。

### 3.2 `standard` 布局

```text
<cloneDir>/<host>/<owner>/
  <repo>/                  # primary
  <repo>@<branch-dir>/      # branch worktree
  <repo>@@<slot-dir>/       # slot worktree
```

这是默认布局。优点是 `<repo>/` 本身就是普通 Git 仓库，最适合 AI Agent 直接打开。

### 3.3 `grouped` 布局

```text
<cloneDir>/<host>/<owner>/<repo>/
  @main/                   # primary
  <branch-dir>/            # branch worktree
  @<slot-dir>/             # slot worktree
```

`grouped` 适合希望同一仓库所有 checkout 都收敛在一个容器目录里的用户。`@main` 是保留 primary 目录名，slot 原始名不能为 `main`。

### 3.4 路径命名

分支名和 slot 名中的 `/` 转为 `__`：

```text
feat/login -> feat__login
```

该规则可读性好，但存在理论碰撞；若目标路径已存在但不是期望的 registered worktree，系统拒绝接管。

### 3.5 配置模型

```jsonc
{
  "cloneDir": "~/.gwm/repos",
  "defaultCloneMode": "standard",
  "defaultHost": "git.example.com",
  "aliases": { "github.com": "github" },
  "repos": {
    "git@git.example.com:acme/xxx.git": {
      "cloneMode": "grouped",
      "preferredBranch": "master",
      "description": "xxx 服务仓库",
      "category": "internal",
      "packages": ["@acme/xxx"],
    },
  },
}
```

`repos` 条目仅 URL key 必填。`defaultCloneMode` 与 `repos[*].cloneMode` 只支持 `standard | grouped`。`defaultHost` 仅用于 `group/repo` repo-ref 补 host，不用于 bare repo 猜 group。

`aliases` 的 key 支持 host 与 `host/owner` 组前缀两种粒度，value 为磁盘路径替代值。host 空串省略 host 层（`<cloneDir>/<owner>/<repo>`）；组空串同时省略 host 与 owner 组层（`<cloneDir>/<repo>`），可满足「把某个 group 下的仓库直接 clone 到 workdir」的需求；组别名也支持替换为自定义目录名。匹配采用最长段前缀优先，剩余 owner 段原样保留。

本地配置可设置 `"root": true` 作为配置链根：停止向上发现更上层配置，且不加载 `~/.gwm-config.json` 全局配置。root 必须显式设置 `cloneDir`（相对路径按配置文件所在目录解析），且只能出现在本地配置中；违反时返回 `CONFIG_ROOT_INVALID`。`config show-chain` / `config list` / `path` 输出 `root`、`stoppedByRoot`、`globalLoaded`、`configRoot` 等字段便于确认边界。

## 4. 命令面

| 命令                                                               | 作用                                      |
| ------------------------------------------------------------------ | ----------------------------------------- |
| `gwm workspace init [--dry-run] [--json]`                          | 初始化当前多仓库工作区，补齐根配置和 Agent 指南 |
| `gwm get <url>`                                                    | 获取或返回 primary                        |
| `gwm get <url> --worktree <branch>`                                | 获取或返回 branch worktree                |
| `gwm get <url> --worktree <branch> --from <base>`                  | 从已有 base 分支切出新 branch worktree    |
| `gwm get <url> --slot <slot> [--branch <branch>]`                  | 获取或返回 slot worktree                  |
| `gwm get <url> --slot <slot> --branch <branch> --from <base>`      | 创建 slot 并从已有 base 分支切出目标分支  |
| `gwm update <url-or-repo-ref> [branch] [--slot <slot>] [--force]`  | 安全更新目标 checkout                     |
| `gwm status <url-or-repo-ref> [branch] [--slot <slot>]`            | 检查布局、注册状态、当前分支与 dirty 状态 |
| `gwm doctor <url-or-repo-ref> [branch] [--slot <slot>]`            | 输出非破坏性诊断建议                      |
| `gwm path <url-or-repo-ref> [branch] [--slot <slot>]`              | 打印结构化本地路径                        |
| `gwm list`                                                         | 扫描 cloneDir，列出托管仓库               |
| `gwm search <query>`                                               | 搜索本地已管理仓库候选                    |
| `gwm resolve --package <name>`                                     | 基于配置 `packages` 反查仓库              |
| `gwm resolve --import <specifier>`                                 | 按最长 package 前缀从 import 反查仓库     |
| `gwm config add\|remove\|list\|set-alias\|set-clone-mode\|get-dir` | 命令式维护配置                            |
| `gwm skills get core`                                              | 输出随包版本匹配的 AI 工作流文档          |

`path/status/doctor` 支持 repo-ref：完整 git URL、exact 仓库名、`group/repo`、`host/group/repo`。repo-ref 只做精确匹配，不做模糊匹配；`gwm search <query>` 可做本地候选搜索，但不会自动选中目标。`gwm get` 仍只接受完整 git URL。

`gwm get` 中的 `--from <base>` 统一表示“从已有 base 分支切出新目标分支”。branch worktree 的目标分支由 `--worktree <branch>` 指定；slot worktree 的目标分支由 `--branch <branch>` 指定，slot 名只决定目录。slot 场景不再兼容旧的“`--from` 表示初始 checkout 到已有分支”语义。

## 5. RepoInventory 导入与导出

`gwm import` 面向迁移和批量 clone 场景：来源可以是目录扫描、inventory 文件或当前生效配置。内部统一使用 `RepoInventory` v1：`{ version: 1, repos: [{ gitUrl, preferredBranch, branches, cloneMode, description, category, packages }] }`。

目录扫描 import 不移动、不删除、不 checkout、不 clean 源仓库，也不复制本地改动；它只读取源仓库的 origin、当前分支和 dirty 状态，并从 origin 重新 clone。允许 sourceDir 与 cloneDir 相同，用于把同一工作目录中的非标准仓库整理到标准 gwm 路径。扫描结果按 origin URL 聚合，同一 origin 的不同当前分支会变成同一 gwm 仓库下的 primary + branch worktrees。

`gwm import --file <file>` 支持 inventory v1 和 `.gwm-config.json` 风格文件，默认只 clone，不写配置。`gwm import --config` 从当前生效配置的 repos 批量 clone。`gwm export --config|--list|--scan` 默认导出 inventory v1，不包含 cloneDir 等本机化路径。AI 使用时应先运行 `--dry-run --json`，展示计划和风险，再由用户确认是否执行。

## 6. 安全与诊断

- primary 必须是普通 Git 工作区，且 `origin` URL 与目标 URL 匹配。
- branch/slot worktree 必须出现在 primary 的 `git worktree list --porcelain` 中。
- 已存在冲突目录时拒绝接管，不自动删除、覆盖或 reset。
- `--from` 表示从已有分支切出新目标分支；目标分支已存在时返回 `BRANCH_ALREADY_EXISTS`，来源分支不存在时返回 `BRANCH_NOT_FOUND`。
- `update` 默认检测 dirty 状态并拒绝丢弃改动；只有显式 `--force` 才执行强制对齐。
- slot 已存在时，即使再次传入 `--branch`，也不会隐式切换该 slot 当前分支。

### 远端探测与空仓库判定

初始化 primary 前，gwm 用带 refspec 过滤的定向 `git ls-remote`（只请求 `HEAD`、`refs/heads/*`、`refs/tags/*`）判断远端默认分支与是否存在可用引用，不拉全量引用。这是必需的：真实远端可能有数万个 MR/临时引用（如 `acme/big-repo` 共 31,877 个引用，其中 28,793 个 MR 引用），全量 `ls-remote` 输出可达数 MiB，会超过子进程输出缓冲上限并让 get 误报 `GIT_FAILED`。

- 探测以 `--exit-code` 区分「可访问但无匹配引用」（退出码 2，空仓库信号）与网络/权限失败（其他非零退出码，仍返回 `GIT_FAILED`，不降级为空仓库）。
- 空远端 clone 成合法 empty/unborn primary；unborn 分支优先 `preferredBranch`，其次远端 symbolic HEAD，再保留 Git clone 的选择，绝不自动造提交。
- 远端有分支但缺目标分支时返回 `BRANCH_NOT_FOUND`，不会改用同名 tag 静默 clone 成 detached。
- 只有非分支/标签引用（如纯 `refs/merge-requests/*`）的远端按空仓库处理，与 `git clone` 一致。
- 子进程输出缓冲上限为 64 MiB；超限时抛带 `output-overflow` 诊断的 `GIT_FAILED`，不误报为权限或网络问题。

## 7. JSON 输出

AI 常用命令支持 `--json`，成功为 `{ ok: true, data, error: null }`，失败为 `{ ok: false, data: null, error: { code, message, details } }` 并设置非零退出码。

`get/update/path/status` 的结构化输出包含 `checkoutKind`、`cloneMode`、`primary`、`repoRoot`、`worktree`、`branch`、`slot`、`created`、`dirty` 等字段。

## 8. 未来规划

- slot 描述、任务归属、最后使用时间等增强元信息；若需要，放到 Git common dir 下的 `gwm/state.json`。
- 分支名转义可选升级为无损编码。
- `list` 增加按 category / host 过滤、输出 worktree 明细。
- 模块 ↔ 仓库关联能力作为上层知识关联功能单独演进。
