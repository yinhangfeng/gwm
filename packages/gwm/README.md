# @vuact/gwm

Git Workspace Manager：定位、获取 Git 仓库，默认返回普通 Git primary，按需创建分支绑定或命名 slot worktree。

## 安装与开始

```bash
npm i -g @vuact/gwm
gwm --cwd /path/to/context path acme/xxx --json
gwm --cwd /path/to/context get acme/xxx --json
gwm get acme/xxx --worktree feat/demo --from main --json
gwm status acme/xxx --worktree feat/demo --json
```

`get` 接受完整 Git URL、唯一 exact 仓库名、group/repo、host/group/repo；bare 名必须命中配置/本地唯一候选，defaultHost 只为 group/repo 补 host，不猜 group。`ensure` 保留兼容，接受同样 URL/exact-ref 和 checkout 选项，额外返回 repoRef。不确定时 `search <query> --json` 搜索**配置与本地**候选，选择 exact 身份再获取；同仓库多个本地路径返回 `REPO_PLACEMENT_CONFLICT` 与候选路径；用完整 URL 选择当前配置布局，或 `--cwd` 选择配置上下文，不接管任意候选或自动迁移。不同仓库身份才是 `AMBIGUOUS_REPO_REF`。

完整工作流文档（兼容 core 入口）：

```bash
gwm skills get core
```

按需加载而非复制命令目录：

| 主题                    | 触发                                       | 源指南                                   |
| ----------------------- | ------------------------------------------ | ---------------------------------------- |
| `gwm skills get core`   | 定位/get/刷新/任务/收尾                    | [核心工作流](skill/references/core.md)   |
| `gwm skills get config` | 配置链、布局/编码、packages、安装          | [配置与安装](skill/references/config.md) |
| `gwm skills get import` | 已有 clone、清单、批量/导出                | [导入与清单](skill/references/import.md) |
| `gwm skills get safety` | dirty/force、碰撞、锁、switch/remove/prune | [安全与恢复](skill/references/safety.md) |
| `gwm skills get sweep`  | 产物与闲置 worktree 回收、cron 定时任务    | [清理与回收](skill/references/sweep.md)  |

参数详情用 `gwm <command> --help`；引导 skill 保持名称 gwm。

## checkout 与引用

- primary：普通 clone，默认开发入口；已有 primary 返回实际分支，不自动切到 preferredBranch。
- branch：`get <repo-ref> --worktree <branch>` 分支绑定 worktree。
- slot：`get <repo-ref> --slot <name> [--branch <branch>]` 命名可切换 worktree；已有 slot 不隐式切换。

worktree/slot 互斥。`--from <start-point>` 表示新建目标分支，branch 目标来自 --worktree，slot 目标来自 --branch；支持 Git ref/tag/commit/revision，缺失远端跟踪 start point 可针对性 fetch。使用 `-b` 不覆盖旧分支，目标已存在返回 `BRANCH_ALREADY_EXISTS`，来源缺失 `BRANCH_NOT_FOUND`。重入已有任务去掉 --from；get 创建 worktree 优先复用本地分支，包括未 push 分支，不要求远端同名 ref。占用返回 `BRANCH_ALREADY_CHECKED_OUT` 和 details.holder，而非降级 detached。

branch worktree 的 HEAD 被 detach 后身份仍在：`worktree list` 仍按 branch 归类，`branch` 报 `HEAD` 并带 `detached:true`；`status`/`doctor` 仍报 `BRANCH_MISMATCH`（诊断不变）。删除时按分支名仍可定位这棵树，也可按目录路径删；`--worktree HEAD` 这类字面量不是有效选择器，直接返回 `INVALID_ARGUMENT`。

`worktree remove` 的选择器和 Git 对齐：位置参数 `<dir>`（等价 `--path <dir>`）按目录寻址，语义同 `git worktree remove <path>`；`--worktree <branch>` / `--slot <name>` 按名字寻址。三者互斥。

`resolve --package <name>` / `resolve --import <specifier>` 使用配置 packages（最长 package 边界前缀），返回 gitUrl、repoRoot、primary，**worktree=primary**。preferredBranch 与兼容字段 branch 只是偏好，不能推断 worktree 已存在或当前分支。grouped 的 repoRoot 是容器，primary 才是真正 Git 工作目录。

## 刷新与空仓库

`get` 不隐式更新已有 checkout。`fetch <repo-ref>` 只更新 origin 引用；`status --refresh` 显式 fetch 后检查，均不改变 checkout。普通 status 的 upstream/ahead/behind 基于本地引用，可能陈旧。用户要求更新时 `update` 刷新更新目标后只 fast-forward；dirty/ahead/diverged 默认拒绝。

空远端可 clone 成合法 primary，get/status 返回 empty/unborn/head（无提交 head:null）。初始 unborn 分支优先 preferredBranch，再用可见远端 symbolic HEAD；远端不暴露时保留 Git clone 选择。网络错误不是空仓库，不以 master 回退掩盖。依赖提交的 worktree/更新返回 `EMPTY_REPOSITORY`，由用户先创建初始提交；gwm 绝不自动造提交。status 同时检查 layout，head:null 不能单独当成仓库缺失。

远端引用数量很大时（例如 `acme/big-repo` 有 3.1 万个引用，其中 2.8 万个 MR 引用），gwm 用带 refspec 过滤的定向 `ls-remote`（只查 `HEAD`、`refs/heads/*`、`refs/tags/*`）判断默认分支与空仓库，不拉全量引用，也不会因输出超过子进程缓冲上限而失败。只有非分支/标签引用（如纯 `refs/merge-requests/*`）的远端按空仓库处理，与 `git clone` 行为一致。

## 配置与布局

```bash
mkdir -p ~/code

gwm --cwd ~/code workspace init --dry-run --json  # 预览

gwm --cwd ~/code workspace init                  # 实际写入
```

`workspace init` 只在当前目录（或 `--cwd` 指定的目录）补齐 `.gwm-config.json` 和 `AGENTS.md`，不向上查找写入目标。新配置为 `root: true`、`cloneDir: "."`、`defaultHost: "github.com"`，别名复用 `config init` 的预设。已有普通文件保留，指向普通文件的 `AGENTS.md` 软链也保留。配置软链、无效的指南软链或目录占位返回 `PATH_COLLISION`；已有配置不是有效根配置，或目标同时是 HOME 全局配置（包括全局软链指向目标）时，需先手动调整。`--json` 返回 `root`、`dryRun`、`created` 和 `kept`；预览时 `created` 表示计划创建的路径。

配置由 `--cwd` 固定的目录逐级向上发现，再叠加 HOME，全局默认 cloneDir 为 `~/.gwm/repos`。仓库归最近声明其 URL 的配置所有，缺失字段向外继承；仅全局声明的仓库保留全局路径。相对路径按配置文件目录解析。本地 root:true 阻断更上层与全局，必须自带 cloneDir，全局 root 拒绝。普通命令不自动写配置。

`config` 写命令返回目标 `file`，`--dry-run` 预览 `config` 与 `effectiveConfig`；先完整校验再持配置锁原子写入。通过 `config` 子命令尝试写入配置软链（含预览）会返回 `CONFIG_INVALID`，保留链接和目标；只读发现仍支持。`config` 写命令一般默认最近本地配置，`--global` 才写 HOME；**`config init` 默认写 HOME**，写本地用 `--local`，覆盖需明确 `--force`。config add 省略字段保留旧值；--package 可重复并替换列表，--clear-packages 显式清空，不能同时提供。

standard（默认）：primary=`<repoRoot>`，branch=`<repoRoot>@<encoded>`，slot=`<repoRoot>@@<encoded>`。grouped：primary=`<repoRoot>/@main`，branch=`<repoRoot>/<encoded>`，slot=`<repoRoot>/@<encoded>`；slot main 保留。aliases 最长段前缀替换，空串省去命中层；同实际 cloneDir 内空串 aliases 必须是一条嵌套段链，同 key 值必须唯一。

worktreeEncoding 默认 legacy（/ → __），可在配置层或单仓库设 escaped（encodeURIComponent 并额外转义 @）。旧目录/元数据不自动迁移。身份记录校验原始名称、branch/slot 类型、Git dir 与创建 token；无法验证时拒绝碰撞/接管，无记录旧 slot 两种编码下都拒绝。

`list` 只列出符合上述布局的 primary：扫描在任一 Git checkout（primary、linked worktree、子模块）处停止，嵌套在 checkout 内的仓库不当作受管仓库；bare 仓库与 Git admin dir 既不算 primary 也不下钻；能解析 origin 的仓库还必须落在当前配置为它算出的布局路径上（alias/cloneMode 变化后留在旧路径的 clone 不算受管）。cloneDir 本身是仓库（工作区容器）时仍作为条目列出，并继续扫描其子目录。`search` 与仓库引用解析另用本地 checkout 扫描，保留非布局路径的 clone，以便同一仓库多处落地时报 `REPO_PLACEMENT_CONFLICT` 而不是静默选一个。

## 安全与清理

primary 校验精确 Git 根及普通 Git dir/common dir 身份，拒绝 linked 或祖先仓库子目录。path 的 cloned 和 status/doctor 同样校验请求名称、类型及 token；身份失败不认证为健康，也不查询接管/补写元数据。异常先 status/doctor/worktree list，保留现场。doctor JSON 给出 argv、destructive、requiresConfirmation；建议不是授权。

- update --force 仅经授权才 reset --hard，可能丢弃 tracked 改动与本地提交。
- switch --force 仅丢弃 tracked 改动，保留未跟踪/ignored 文件，不 clean；目标冲突预检后仍可失败。不带 --from 的 switch 优先本地分支（无需远端），缺失时只 fetch 精确 refs/heads，不接受同名 tag/陈旧引用；目标分支语法和冲突先校验再丢弃。
- remove 使用 Git worktree remove，无递归删除失败兜底，保留命名分支 ref；成功 removed:true、**pruned:false**。选择器有三个：位置参数 `<dir>` / `--path <dir>`、`--worktree <branch>`、`--slot <name>`，三者互斥。force 删除 worktree 可能丢失其中未跟踪/ignored 文件，不能套用 switch 的保留保证。
- 两种寻址的校验强度不同：**按路径**只认身份元数据（目录已注册 + kind/name/gitDir/token 一致，否则 `PATH_COLLISION`；指向 primary 为 `INVALID_ARGUMENT`），不比对 HEAD 停在哪个分支，与 `git worktree remove <path>` 一致；**按名字**比对原分支，允许 detached HEAD，但目录挂在另一个真实分支上仍报 `BRANCH_MISMATCH`（force 也不放行）。slot 不比对 symbolic-ref 的既有语义不变。
- 无其他 ref 保护的 detached HEAD 默认 `DETACHED_HEAD_UNPROTECTED` 拒绝删除/prune，明确确认丢弃孤立提交才 --force。prune 先 --dry-run 看 candidates 的 path/head/branch/protected；预览 pruned:false，执行 pruned:true 表示运行过，不代表非空。force 不绕过 checkout 身份检查。
- 孤儿身份元数据：绕开 gwm 用 `git worktree remove` 后，`.git/gwm/checkouts/<sha256(path)>.json` 失去对应注册，`git worktree list` 里查不到，prune 因此永远发现不了。现在 prune 每次扫元数据目录，`path` 不再是注册 worktree（或文件无法解析）即列为 `orphanIdentities`；dry-run 与默认执行都只报告（`purgedOrphans:false`），确认后 `prune --purge-orphans` 才删除，且与 `--dry-run` 互斥。doctor 发现孤儿时追加 `WORKTREE_UNREGISTERED` 建议（`requiresConfirmation:true`）。

仓库变更锁覆盖预检/执行，规范目标与真实 Git common directory 标识；配置按文件持锁。锁根在 OS 账号真实 physical-home、hostname 隔离的私有目录，不随 HOME/TMPDIR 分裂。`RESOURCE_BUSY` 检查 details.lock/key，未知/失效锁由用户手动确认恢复，**不自动抢锁**。旧 temp 锁版本不互通，升级前结束旧进程；锁不保护原生 Git/编辑器。骤停可能留下锁/未完成身份记录，保留人工恢复。

## 批量导入与 JSON

import 选目录、--file 或 --config 唯一来源，先 --dry-run。预览不探测网络，缺分支标 branchResolution:unresolved；URL-only 执行交给 get 初始化/复用 primary（含 empty/unborn），从实际 checkout 填分支，不造提交；只有预览不创建 checkout，导入不写配置。目录导入只读源，从 origin 重 clone，不移动/改动源或复制本地改动/未 push 提交。报告重复、无 origin、detached、dirty 与冲突。

检查 status 和逐项结果：completed 仍可能有跳过；partial/failed **非零退出且 ok:false**，data 保留报告，error 为 IMPORT_FAILED。dry-run 也可能部分失败。export 输出 inventory v1（无本机 cloneDir），已有文件默认拒绝，用户明确确认 --force 才覆盖。

自动化 --json stdout 仅一份 ok/data/error envelope；失败通常 data:null，批量 import 例外如上。外部工具日志捕获/转 stderr；Git/配置错误用稳定代码和原始诊断，不按文本猜权限。

```bash
gwm --cwd /path/to/project skills install --scope project --agent cursor --dry-run --json
```

scope project/user、agent 显式指定；省略兼容默认 user + 所有 agent（*）。结果 command/scope/scopeSource/agent/skillDir/exitCode 可检查；确认后执行 npx skills，捕获子进程 stdout/stderr 到 stderr，JSON 保持干净。不混用冲突的旧 passthrough scope/agent；有显式选择时，含义不明确的 compact 短参数也拒绝，改用独立选项。dry-run 不安装。

## 清理：产物与闲置 worktree（sweep）

`gwm sweep` 是唯一的清理入口，做两件事：回收任意 Git 仓库里闲置且可再生成的产物，
以及（显式授权后）整棵回收闲置、干净、已推送的 linked worktree。

```bash
gwm sweep scan   --root ~/code --json           # 只读预览
gwm sweep scan   --root ~/code --worktrees      # 同时评估整棵 worktree（只读）
gwm sweep clean  --root ~/code                   # 默认 dry-run
gwm sweep clean  --root ~/code --yes             # 产物进回收站
gwm sweep clean  --worktrees --yes               # 同时整棵回收闲置 worktree
gwm sweep status --json                          # 配置/阈值/上次运行/调度状态
gwm sweep log --tail 50                          # 动作日志
gwm sweep roots --suggest                        # 从现有 gwm 配置反推候选 roots（只读）
gwm sweep schedule --at 03:30                    # 直接注册并启用每日任务
gwm sweep schedule --at 03:30 --every 2          # 每 2 天运行一次
gwm sweep schedule --cron '0 3 * * 1-5'          # 有限 cron 表达式（工作日 03:00）
gwm sweep schedule --dry-run                    # 只预览调度计划
gwm sweep unschedule                             # 注销所有后端的 sweep 定时任务

gwm sweep trash list                             # 回收站批次
gwm sweep trash restore latest --yes             # 整批回退最近一次清理
gwm sweep trash purge --dry-run                  # 哪些批次已过期
```

回收站按**批次**组织：一次清理一个时间命名目录（`gwm-<UTC 时间>-<随机>`），批次清单记录
每项的原始路径，`trash restore` 按清单回退、目标已存在时跳过不覆盖（`--on-conflict suffix`
则还原成 `<原名>.restored-<批次后缀>` 并存）；worktree 条目会把 Git 的 admin 目录一起
存档，还原后自动重新注册。`trash.retention`（默认 15d）到期后整批清理，跨设备的
`.Trash-<uid>` 也参与清理。

`schedule` 是显式启用命令，无需 `--yes`、交互确认或预先授权；`--at` 默认本地时间
`03:30`，`--every <days>` 默认 `1`（每日，可设为每 N 天一次），支持 `--config`、
`--dry-run`、`--no-verify` 与 `--json`。`--cron <expr>` 接受有限的 5 段 cron 表达式
（与 `--at`/`--every` 互斥）：分钟/小时为单个整数，月字段必须为 `*`，日字段支持整数、
列表、范围与 `*/N`，周字段支持整数、列表与范围（`0`/`7` 均为周日），不能同时限制日
与周；systemd/launchd 会转换为对应的 `OnCalendar`/`StartCalendarInterval`，crontab
直接写入表达式。`unschedule` 同时
注销 systemd、launchd、crontab 中本工具的任务，支持 `--dry-run` / `--json`；两者均
不修改 `worktrees.enabled`。

定时任务按平台选后端（`--backend auto|systemd|crontab|launchd`）：macOS 用 **launchd**
（`~/Library/LaunchAgents/dev.gwm.sweep.plist`），Linux 用 **systemd user timer**
（`gwm-sweep.timer`），无用户级 systemd 时回退 crontab。选 systemd 是因为
`Persistent=true` 原生补跑错过的运行；launchd 没有等价物，因此 plist 用 `RunAtLoad`
在登录时补跑一次，并设 `LowPriorityIO`/`Nice=10`。

service 单位**完全自描述**：写死 `HOME`/`PATH`/`LANG`/`LC_ALL` 与 `--config`，不继承
systemd 会话环境；产物选择与 `--idle-for` 也固化进 `ExecStart`，修改这些已固化的
参数后需重跑 `schedule`。安装后立即用同一份环境跑一次只读
`sweep scan --json` 自检，失败则回滚到安装前的状态。

配置在 `~/.gwm-sweep.json`（`SWEEP_CONFIG` 可覆盖），状态目录在
`~/.gwm-sweep-<host hash>/`（`SWEEP_STATE_ROOT` 可覆盖），**不复用** `.gwm-config.json`：
后者的发现链按 cwd 向上查找，cron 的 cwd 与交互式 shell 不同会让机器级任务换一份配置。

```json
{
  "version": 2,
  "roots": ["/home/me/code"],
  "idleFor": "30d",
  "tiers": ["regenerable"],
  "worktrees": { "enabled": false, "idleFor": "45d", "mode": "remove", "remoteProof": true },
  "mode": "trash",
  "trash": { "retention": "15d" }
}
```

- **产物选择可叠加**：`tiers`（分组，默认 `["regenerable"]`）与 `artifacts`（附加规则）
  叠加，不再互斥。`artifacts` 条目可以是字符串（目录名或 `*.suffix` 模式）或对象
  `{ "name": "...", "tier"?, "guard"?, "enabled"? }`：
  - 字符串条目命中内置注册表时沿用其 tier/guard；不在注册表里的名字按 `regenerable`
    目录、无守卫处理；**允许空数组**；
  - 对象可覆盖 `tier`、覆盖守卫（`"guard": null` 显式去掉守卫）、`"enabled": false`
    显式禁用某个名字；注册表中故意不回收的名字（如 `.cache`、`*.test`）仍拒绝；
  - 显式列出的条目不受 `tiers` 过滤；`tiers: []` + `artifacts` 表示只回收列出的产物。
    内置产物名单集中在 [`artifact-registry.ts`](src/artifact-registry.ts)。
- **roots 必须显式给**，绝不默认 `$HOME`。`gwm sweep roots --suggest` 只建议不写入：
  roots 的语义是"我明确允许扫这些目录"，自动填会削弱这层授权。
- **路径校验**：拒绝 `/`、家目录本身、家目录祖先、顶层系统目录，拒绝互相嵌套与相对
  路径；symlink 解析后再判断。
- **闲置判定**取 `max(.git/index, .git/logs/HEAD, .git/HEAD 的 mtime, 最后一次 commit
  时间)`，在**任何 Git 进程运行之前**读取；只有看起来 dormant 的项目才跑 `git status`，
  并把 dirty/untracked 文件的最新 mtime 并入。不持久化基线——全机扫描无法为每个陌生
  仓库预建基线。产物用 `idleFor`（30d，预览与执行同一阈值）；worktree 用独立的
  `worktrees.idleFor`（45d，比产物更保守）。
- **tier 分档**：`regenerable`（重建代价低，默认删——包含 `dist` 等构建输出与
  `node_modules`/`.venv`/`Pods` 等依赖树）与 `regenerable_expensive`（重建代价高，
  需显式开启——目前只有 Unity 的 `Library`/`Saved`/`DerivedDataCache`）。歧义名字（`build`/`bin`/
  `obj`/`Library`/`Temp`/`Saved`）需要同级 marker 守卫才可能是候选。`vendor` 不支持。
- **候选门禁**：名字命中 -> tier/名单 -> 上下文守卫 -> 非 symlink -> `git check-ignore`
  正向命中 -> 无 tracked 内容 -> 目录内无 `.git` -> 体积。任一不通过即 `REVIEW` 并附
  固定 `skipReason`。
- **预算截断只影响中断点**：root 撞 `limits`（条目或时间）时整体报 `partial`，但降级
  只落在中断点所在的那个项目上；此前已完整扫过的项目照常进候选——产物门禁是逐项独立
  验证的，截断只会漏候选，不会多删。
- 旧配置 `allowUnattended` 兼容读取但忽略，不进入生效配置，也不是执行或调度授权开关。
- **整棵 worktree 回收**需独立显式配置 `worktrees.enabled: true`；授权后 `scan`/`clean` 都自动包含
  worktree，`--worktrees` 只用于未授权时预览。默认 `git worktree remove`（保留 branch ref 与 Git 对象，恢复用
  `gwm get <repo> --worktree <branch>`），`mode: "trash"` 则移入回收站后 prune 注册。
  门禁：干净、非 detached、未 lock、无嵌套 worktree、无 index 隐藏态、无 submodule、
  未跨挂载点、闲置达标，且（默认）本地 HEAD 已被 origin 同名分支包含。
- **唯一的联网例外**：`clean --worktrees` 且 `remoteProof: true` 时定向 fetch 一个分支。
  存在 `url.*.insteadOf` 或 `remote.*.uploadpack` 覆盖时拒绝执行。`--offline` 降级为
  使用本地已有引用，无法证明的跳过；`--auto` 拒绝 `--offline`。
- **体积按已分配块统计**（`st_blocks * 512`，`du` 语义），同一候选内的硬链接按
  `(dev, ino)` 去重。
- **硬链接可回收**：pnpm 的 `node_modules` 几乎全是到全局 store 的硬链接，回收站对
  产物改用粗粒度证据（结构摘要 + 条目数 + 字节数），既不受逐文件哈希的时间/条目预算
  限制，也不会把回收站清单撑到几百 MB。worktree 仍用逐文件完整快照。
- **历史清单兼容**：完整快照 `version` 随 digest 输入前进（当前 2）；version 1 同时接受
  含/不含 `nlink` 两代摘要，旧批次仍可校验、恢复与清理。回收站批次到期后按整批目录删除，
  只保留恢复保护，不再做逐项 payload 校验或整树结构扫描。
- **硬链接共享的空间单独报告**：硬链接是多个目录项指向同一个 inode，删除目录项只把
  `nlink` 减 1。pnpm 的 `node_modules` 删掉后那些块还在 store 里，**磁盘占用不会下降**。
  所以报告用 `sharedBytes` 标出其中与树外链接共享的部分，并提示真正释放要等回收站
  purge 之后跑 `pnpm store prune`。`sizeBytes - sharedBytes` 才是立刻能回来的量。
- **深度与预算可配**：`maxDepth`（仓库发现深度，默认 16）、`checkoutDepth`（进入
  checkout 后再下探的层数，默认 2）、`artifactDepth`（产物遍历深度，默认 3）；
  `limits`/`repositoryLimits`/`sizeLimits` 三层预算彼此独立。
- **删除前复核**：`clean` 不消费旧报告，自己在锁内重新完整扫描；每个候选再比一次
  `dev`/`ino`/`size`/`mtime`/`ctime` 元组并重跑全部门禁，任一变化跳过该项。
- **单项失败不拖垮整轮**：移入回收站失败但源与回收站都未被改动时（典型是无权限的
  目录），记该项失败并继续处理后续候选；只有可能已有副作用的失败才保留 pending 现场
  并停止本轮。
- **不碰机器级缓存**：pnpm store、Go mod cache、npm cache、Docker、AI 模型、Xcode
  都不在范围内——这类目录的 mtime 随时在被写，无法用于闲置判定。
- **排除**：`.git`/`.hg`/`.svn`、回收站、`node_modules`/`.venv`、语言运行时、gwm 私有
  状态目录、测试 fixture 路径组件。内置排除不可被配置移除。
- **状态与日志**：`~/.gwm-sweep-<host hash>/` 下 `state.json`（运行记录与失败冷却）、
  `actions.log`（JSONL，1MiB 轮转保留 5 份）、`cron.log`。状态只用于审计与冷却，
  **从不参与删除资格判定**。
- **定时运行与并发**：保留隐藏的 `--auto` 模式，使用已有机器配置直接执行；单一
  机器级锁下，定时与手动同时触发时后到者 `RESOURCE_BUSY` 并退出 0。连续失败后
  24h 冷却期内 `--auto` 直接跳过。
