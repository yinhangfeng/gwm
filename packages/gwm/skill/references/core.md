# gwm AI 核心工作流

## 定位 → 获取

1. 固定配置上下文：在后续命令前使用 `gwm --cwd <context-dir>`。同一 URL 在不同配置链可能对应不同路径，使用返回路径，不拼目录名。
2. 用户给 URL、exact repo 名、`group/repo` 或 `host/group/repo`：先 `gwm path <repo-ref> --json`。bare repo 必须匹配唯一配置/本地候选；`group/repo` 可由 defaultHost 补 host。遇到 `NO_REPO_REF_MATCH` / `AMBIGUOUS_REPO_REF`，用 `gwm search <query> --json` 展示配置和本地候选，再确定 exact 身份；search 不是自动选择器。同身份多落地为 `REPO_PLACEMENT_CONFLICT`：展示候选路径，用完整 URL 选择当前配置布局，或 --cwd 选择配置上下文；不靠追加 host/group 消歧，不自动迁移。
3. 仅有包名/import：用下列 resolve 命令获得 `gitUrl`，再定位。`primary` 与 `worktree` 均指向 primary；`repoRoot` 保留仓库根/容器路径。`preferredBranch` 和兼容字段 `branch` 只是配置偏好，不代表现有 checkout 分支或另一个 worktree 已存在。
4. 明确需要获取时执行 `get`，读取 `data.path`，确认 checkout 类型和状态后打开。`ensure` 接受相同 URL/exact-ref 与 checkout 选项（额外返回 repoRef），作为兼容入口。

```bash
gwm path <repo-ref> --json
gwm search <query> --json
gwm resolve --package <name> --json
gwm resolve --import <specifier> --json
gwm get <url> --json
```

`get` 默认返回普通 Git primary。配置 preferredBranch 影响新 primary 的初始化；已存在 primary 返回实际分支，不自动切到偏好分支。`path` 的 `cloned` 表示目标根、origin、类型及请求身份已验证；status/doctor 报身份问题而不认证健康，查询不接管/补写 checkout 身份元数据（成功目标命令会记录 GC 活动时间，属独立活动状态）。路径本身不是存在证明。用 `list --json` 枚举本地已管理仓库（只含布局合规的 primary；嵌套在 checkout 内、bare/admin dir 与非布局路径的 clone 不列出），`config list --json` 查看配置元数据与 cloned 状态。

## 显式刷新

`gwm get` 不会隐式更新已有 checkout。读取代码不需要 update。只想刷新引用用 `fetch`；检查最新远端关系用 `status --refresh`，两者 fetch origin，但都不 merge/reset/切换 checkout。普通 status 使用已有本地引用，可能陈旧。

```bash
gwm fetch <repo-ref> --json
gwm status <repo-ref> --worktree <branch> --refresh --json
gwm update <repo-ref> --worktree <branch> --json
```

`status` 的 `upstream/ahead/behind/dirty/issues` 是更新决策依据。缺失 upstream/计数表示未知而非零；用户说有未 push 提交不等于测得 ahead。用户明确要求更新时，`update` 自行刷新更新目标，默认仅 fast-forward；dirty/ahead/diverged 拒绝。需要 force 或遇到异常时加载 `gwm skills get safety`。

## worktree 与 slot

`primary` 是默认入口；`--worktree` 是分支绑定 checkout；`--slot` 是可切换分支的命名 checkout，两者互斥。是否需要独立 checkout、何时创建、如何命名，由调用方的开发流程决定；本工具只提供机制和错误语义。

创建绑定新分支的 checkout：

```bash
gwm get <repo-ref> --worktree <new-branch> --from <start-point> --json
gwm get <repo-ref> --slot <task-name> --branch <new-branch> --from <start-point> --json
```

`--from` 只用于新建目标分支（Git `-b`，不覆盖已有分支），支持 Git ref/tag/commit/revision；缺失 remote-tracking start point 可能触发针对性 fetch。目标已存在返回 `BRANCH_ALREADY_EXISTS`，重新进入已有任务时去掉 `--from`：

```bash
gwm get <repo-ref> --worktree <existing-branch> --json
gwm get <repo-ref> --slot <task-name> --json
```

get 创建 worktree 时优先复用本地分支，包括未 push 分支；无需远端同名 ref。分支被占用时查看 `BRANCH_ALREADY_CHECKED_OUT` 的 `details.holder`，使用已确认的持有 checkout 或选择新分支。已有 slot 返回实际分支，不按 `--branch` 隐式切换；要切换先加载 safety，再使用显式 `switch`。

## 空仓库

查看 get/status 的 `empty`、`unborn`、`head`。空 clone 可以是合法 primary，`head:null` 不是缺失仓库的充分证据（同时检查 layout/存在状态）。无提交时创建依赖提交的 worktree 返回 `EMPTY_REPOSITORY`：把 primary 路径交给用户，由用户决定内容并创建初始提交，再继续；绝不自动造提交。unborn 名优先配置 preferredBranch，再用可见远端 symbolic HEAD；远端未暴露时保留 Git clone 的 unborn 选择，不用 master 回退掩盖网络失败。

远端引用很多时（如 `acme/big-repo` 有 3.1 万个引用、2.8 万个 MR 引用）get 仍应成功：gwm 用带 refspec 过滤的定向 `ls-remote` 探测，不拉全量引用。这类失败若报 `GIT_FAILED`，先确认是否旧版本的全量 `ls-remote` 输出超限，不要误判成权限或网络问题。

## 检查 → 收尾

```bash
gwm status <repo-ref> --worktree <branch> --json
gwm worktree list <repo-ref> --json
gwm doctor <repo-ref> --worktree <branch> --json
```

确认实际 checkout、布局、注册、dirty 与待保留提交。删除 worktree 前加载 safety，用户确认目标和保存状态后：

```bash
gwm worktree remove <repo-ref> --worktree <branch> --json
gwm worktree remove <repo-ref> --slot <name> --json
gwm worktree remove <repo-ref> <dir> --json
```

slot 用 `--slot <name>` 替代 `--worktree`。位置参数 `<dir>`（等价 `--path <dir>`）按路径删除，语义同 `git worktree remove <path>`：只校验身份元数据，不看 HEAD 停在哪个分支，所以 detached 或已切到别的分支都能删；`--worktree <branch>` 按名字删除，允许 detached，但目录挂在另一个真实分支上仍 `BRANCH_MISMATCH`。`--worktree HEAD` 直接 `INVALID_ARGUMENT`。remove 不删除命名分支 ref，返回 `pruned:false`；stale 记录与孤儿元数据清理是独立的 prune 流程。

## 按需主题与输出

- 配置路径/alias/编码、package 元数据或 skill 安装：`gwm skills get config`。
- 导入现有 clone、清单、批量 clone/导出：`gwm skills get import`。
- force、dirty、身份/布局碰撞、锁、slot 切换或删除/prune：`gwm skills get safety`。

自动化读取 `--json` 的一份 `ok/data/error` envelope，同时检查进程退出码。失败通常 `data:null`；批量 import 失败保留 `data` 逐项报告并非零退出。外部工具诊断在 stderr；`--help` 是参数源，不在本指南复制命令目录。
