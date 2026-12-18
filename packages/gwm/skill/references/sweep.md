# gwm sweep（产物与闲置 worktree 回收）

`gwm sweep` 是**机器级、显式 roots、可定时（`schedule` / `unschedule`）**的清理入口，负责两件事：

1. **产物回收**：任意 Git 仓库里闲置且可再生成的构建产物（默认进回收站）。
2. **整棵 linked worktree 回收**：闲置、干净、已推送的 worktree 目录与 Git 注册
   （需 `worktrees.enabled: true` 显式授权）。

`gwm gc` 已移除。产物名单、consent、状态与锁只有 sweep 一套。

## 主路径

```bash
gwm sweep scan   --root ~/code --json          # 只读预览，不写盘不删除
gwm sweep scan   --root ~/code --worktrees     # 同时评估整棵 worktree（只读）
gwm sweep scan   --root ~/code --idle-for 7d   # 单次改阈值，只看 7 天没动的
gwm sweep clean  --root ~/code                 # 默认 dry-run，只打印计划
gwm sweep clean  --root ~/code --yes           # 执行，默认进回收站
gwm sweep clean  --worktrees --yes             # 同时整棵回收闲置 worktree
gwm sweep status --json                        # 配置/阈值/上次运行/调度状态
gwm sweep log --tail 50                        # 动作日志（JSONL）
gwm sweep roots --suggest                      # 从现有 gwm 配置反推候选扫描根

gwm sweep trash list                           # 回收站里的清理批次
gwm sweep trash restore latest --yes           # 整批回退最近一次清理
gwm sweep trash restore <batch> --item dist    # 只回退批次里的单项
gwm sweep trash purge --dry-run                # 看哪些批次已过期
```

`roots --suggest` 是**只读诊断**，不会写入配置。它从 `cloneDir`、每个已声明仓库的
owner-resolved `cloneDir`、以及仓库 primary 的父目录推导候选，每个候选都过一遍
`validateSweepRoot` 与去重。被拒绝的候选会连同原因一起报告——例如 `cloneDir` 本身
是 Git 仓库（sweep 的 root 应当是仓库之上的一层）、或父目录正好是家目录。

去重时**保留内层而非外层**：`cloneDir` 是用户明确配置的范围，而由仓库父目录推导出的
候选往往更宽。建议更宽的范围会悄悄扩大删除面，方向是错的。

用户明确要求启用定时清理时，执行 `schedule` 即直接注册并启用每日任务；无需 `--yes`、交互确认或另一个授权开关：

```bash
gwm sweep schedule --at 03:30
gwm sweep schedule --at 03:30 --every 2           # 每 2 天运行一次
gwm sweep schedule --cron '0 3 * * 1-5'           # 有限 cron 表达式（工作日 03:00）
gwm sweep schedule --dry-run                        # 只看将写入的 unit / 条目
gwm sweep schedule --backend crontab                # 强制用 crontab
gwm sweep schedule --config /path/to/sweep.json      # 固定机器配置路径
gwm sweep schedule --no-verify                      # 跳过安装后自检
gwm sweep unschedule                                # 注销所有后端的 sweep 定时任务
```

`--at` 默认本地时间 `03:30`；`--every <days>` 默认 `1`（每日），设为 `N` 时每 N 天运行一次；`--cron <expr>` 接受有限 5 段 cron（与 `--at`/`--every` 互斥；分钟/小时为单个整数，月字段必须 `*`，日字段支持整数/列表/范围/步长，周字段支持整数/列表/范围，不能同时限制日与周），并转换到 systemd/launchd；`--json` 输出稳定 envelope。`unschedule` 同时清理本工具在
systemd、launchd、crontab 的注册，保留其它任务，支持 `--dry-run` / `--json`。
调度命令只管理任务，保持 `worktrees.enabled` 原值；整棵 worktree 回收仍须单独显式配置。

**后端选择**（`--backend auto|systemd|crontab|launchd`，默认 `auto`）：

| 平台                      | auto 的选择 | 单元                           | 位置                      |
| ------------------------- | ----------- | ------------------------------ | ------------------------- |
| macOS                     | launchd     | `dev.gwm.sweep.plist`          | `~/Library/LaunchAgents/` |
| Linux（有用户级 systemd） | systemd     | `gwm-sweep.timer` + `.service` | `~/.config/systemd/user/` |
| Linux（无 systemd）       | crontab     | marker + 命令行                | `crontab -e`              |

systemd 优先的原因是 `Persistent=true` 原生补跑错过的运行（关机/休眠），且
`systemctl --user list-timers` 能直接回答下次/上次触发时间。

**macOS 的补跑差异**：launchd 没有 `Persistent=true` 的等价物，`StartCalendarInterval`
在休眠期间不触发也不会补。因此 plist 额外设 `RunAtLoad`，登录时跑一次作为最接近的
替代；重复执行由 `sweep` 自身的失败冷却与状态判定兜住。plist 还设 `LowPriorityIO` 与
`Nice=10`，因为磁盘扫描是 I/O 密集但优先级低的任务。

**macOS 的回收站差异**：`~/.Trash` 是扁平目录，没有 `files/`/`info/` 分层，也没有
`.trashinfo`。原始路径只能靠 `actions.log` 的 `trashPath` 追溯（`gwm sweep log` 可查）。
外接卷用 `.Trashes/<uid>/`。**保留期清理在 macOS 上刻意不做**：`~/.Trash` 由 Finder
管理，没有删除时间元数据，按 mtime 推断会误删用户手动丢进回收站、只是很久没碰的文件。

**单位完全自描述**：service 里写死 `HOME`、`PATH`、`LANG`、`LC_ALL` 与 `--config`，
不依赖 systemd 会话继承的环境。tier / 名单与 `--idle-for` 也固化进 `ExecStart`——
之后修改已固化的 tier / 名单或 `idleFor`，需重跑 `schedule` 更新任务参数。

**安装后自检**：装完立即用同一份环境跑一次只读 `sweep scan --json`。不只看退出码，
还检查 `disposition`——root 缺失或权限不足时 `scan` 仍以 0 退出但整体是 `partial`，
那种任务装上也做不了事。自检失败会**回滚到安装前的单位文件与启用状态**（不是删除：
用户原本可能已经装好了）。

## 配置

`~/.gwm-sweep.json`（`SWEEP_CONFIG` 可覆盖）。

`--config` 可以写在父命令或子命令位置，两者等价；同时给出时子命令优先：

```bash
gwm sweep --config /path/to/sweep.json scan
gwm sweep scan --config /path/to/sweep.json
```

`scan` / `clean` 没有配置文件也能用：传 `--root` 即可，其它字段走内置默认，
隐藏的 `clean --auto` 模式同样遵循该规则。`schedule` 需要已有的机器配置文件与显式 roots。**不复用** `.gwm-config.json`：后者按
cwd 向上发现，定时任务的 cwd 与交互式 shell 不同会读到另一份配置。

```json
{
  "version": 2,
  "roots": ["/home/me/code"],
  "idleFor": "30d",
  "tiers": ["regenerable"],
  "worktrees": {
    "enabled": false,
    "idleFor": "45d",
    "mode": "remove",
    "remoteProof": true
  },
  "mode": "trash",
  "trash": { "retention": "15d" },
  "exclude": ["vendor-snapshots"],
  "maxDepth": 16,
  "artifactDepth": 3,
  "checkoutDepth": 2,
  "repositoryLimits": { "maxEntries": 200000, "maxMs": 60000 },
  "sizeLimits": { "maxEntries": 50000, "maxMs": 2000 },
  "limits": { "maxEntries": 3000000, "maxMsPerRoot": 300000 }
}
```

- `roots` **必须显式给**，绝不默认 `$HOME`。拒绝 `/`、家目录本身、家目录祖先、顶层
  系统目录、相对路径、互相嵌套；symlink 解析后再判断。
- `idleFor` 是**唯一**的闲置阈值：`scan` 报可删、`clean` 真删都用它，所以预览与真实执行一致。
- **产物选择可叠加**：`tiers`（分组，默认 `["regenerable"]`，含 `node_modules`/`.venv`/`Pods`
  等依赖树；`regenerable_expensive` 只装 Unity 的 `Library`/`Saved`/`DerivedDataCache`）
  与 `artifacts`（附加规则）叠加，不再互斥。`artifacts` 条目是字符串（目录名或
  `*.suffix` 模式）或对象 `{ "name", "tier"?, "guard"?, "enabled"? }`：字符串命中内置
  注册表时沿用 tier/guard，自定义名按 `regenerable` 目录、无守卫；对象可覆盖 tier/guard
  （`"guard": null` 显式去掉守卫）或用 `"enabled": false` 禁用；注册表中故意不回收的
  名字（如 `.cache`、`*.test`）仍拒绝。显式条目不受 `tiers` 过滤；`tiers: []` +
  `artifacts` 表示只回收列出的产物，**允许空数组**。
- `worktrees.enabled` 默认 `false`；`idleFor` 默认 `45d`，与产物阈值独立（比产物更保守）；
  `mode` 默认 `remove`（`git worktree remove`），可改 `trash`；`remoteProof` 默认
  `true`（删除前定向 fetch 一个分支）。
- `trash.retention` 默认 `15d`：回收站里的**批次**超过它整体清理。
- `mode` 默认 `trash`。`permanent` 直接删除，不可恢复，且必须配置里显式允许。
- 旧配置 `allowUnattended` 兼容读取但忽略，不进入生效配置，也不是执行或调度授权开关。

## 会删什么、不会删什么

### 产物

**会删**：项目根与一层子包内、命中产物名（或 `artifacts` 名单）、被 `git check-ignore`
正向忽略、无 tracked 内容、目录内无 `.git` 的产物目录。

**绝不删**：

- worktree 目录、branch ref、Git 对象（整棵回收见下一节，且必须显式授权）
- tracked 内容（包括 tracked 的 `dist/`）
- 含 `.git` 的产物目录（`.venv/src` 里的可编辑安装、`node_modules` 里的 `npm install -e` checkout）
- symlink 产物、跨挂载点内容
- 机器级缓存（pnpm store、Go mod cache、npm cache、Docker、AI 模型、Xcode）
- 测试 fixture 路径（`.superpowers`/`fixtures`/`test-fixtures`/`__fixtures__`/`__tests__`）

产物目录是**整体**删除的，其中的 ignored 内容会一起消失：`.env`、本地数据库、日志、
e2e 凭证、手改过的依赖。默认进回收站所以可恢复，但 `mode: "permanent"` 或
`--permanent` 下不可恢复。

`changed_since_scan` 的边界：删除前对比产物根的 `dev`/`ino`/`size`/`mtime`/`ctime`
元组，它**缩小**但不消除竞态窗口——内部已有文件被改写时父目录元组不变，同一时钟
tick 内的目录项增删也可能共享同一个 `mtimeNs`。真正的保护来自前置门禁（正向
`git check-ignore`、无 tracked 内容、无嵌套 `.git`）与"产物可再生成"这个前提。

### 整棵 worktree

只有 `worktrees.enabled: true` 才授权。授权后 `scan` 与 `clean` 都自动包含 worktree
（预览即真实执行）；`--worktrees` 只用于未授权时预览候选，`clean` 带它会直接拒绝。删除方式：

- `mode: "remove"`（默认）：`git worktree remove`，**保留 branch ref 与 Git 对象**，
  恢复只需 `gwm get <repo-ref> --worktree <branch>`。
- `mode: "trash"`：目录移入回收站，随后 `git worktree prune` 清掉 stale 注册；
  文件在回收站里，恢复要重新 `git worktree add`。

删除前必须全部通过：

1. 是 linked worktree（primary 永不整棵回收）
2. 未被 `exclude` 命中
3. 工作区干净：无 tracked 修改、无未忽略的未跟踪文件（ignored 文件**不阻止**，会随目录消失）
4. 非 detached、非 unborn
5. 未被 `git worktree lock`、非 prunable
6. 目录内没有其它已注册 worktree
7. 无 index 隐藏态（assume-unchanged / skip-worktree / sparse / fsmonitor-valid）
8. 无 submodule/gitlink
9. 未跨挂载点、路径无 symlink
10. 闲置 ≥ `worktrees.idleFor`
11. 发现到执行之间状态未变（`changed_since_scan`）
12. `remoteProof: true` 时：upstream 可解析到 origin、无传输覆盖、定向 fetch 成功、
    本地 HEAD 已被远端 tip 包含（ahead=0，允许 behind>0）

`--offline` 禁止任何 fetch，远端证明降级为本地已有的 `refs/remotes/origin/*`；无法
证明的一律跳过。`--auto`（无人值守）**拒绝** `--offline`。

## 闲置判定

产物用 `idleFor`（默认 30d）：`scan` 里标 `REMOVABLE` 与 `clean` 真正删除是同一个阈值，
预览即真实执行。worktree 用独立的 `worktrees.idleFor`（默认 45d），比产物更保守——
删整棵目录比删 `dist/` 影响大。

活动时间统一为：

```
lastActivity = max(.git/index mtime, .git/logs/HEAD mtime, .git/HEAD mtime, 最后 commit 时间)
```

在**任何 Git 进程运行之前**读取。只有看起来 dormant 的项目才跑 `git status`，并把
dirty/untracked 文件的最新 mtime 并入活动时间——昨天还在改的项目不会被当成 30 天没用。
边界为 `>=`。

不持久化基线：全机扫描无法为每个陌生仓库预建基线，因此**每次运行都现场重算**，
`clean` 在锁内重新完整扫描而不是消费旧报告。`git worktree add` 会写 admin 目录的
`HEAD`/`index`，所以新建 worktree 天然不会被判闲置。

## 删除前复核

每个候选在动手前重新验证：路径仍存在、仍非 symlink、`dev`/`ino`/`size`/`mtime`/`ctime`
与发现时完全一致、仍被忽略、仍无 tracked 内容、仍无 `.git`、项目 idle 仍达标。任一
变化 → `changed_since_scan` 跳过，其余项继续。worktree 额外重查注册表与干净状态。

## 回收站与回退

默认 `mode: "trash"`：**一次清理 = 回收站里的一个批次目录**，按时间命名。

```
~/.local/share/Trash/                       # macOS 是 ~/.Trash
├── files/gwm-20261127T031502Z-7f3a1c/      # 批次目录（UTC 时间 + 6 位随机）
│   ├── dist/                               # 条目保持原名，重名加 .2
│   └── .gwm-batch.json                     # 批次清单：原路径 / 类型 / tier / 体积
└── info/gwm-20261127T031502Z-7f3a1c.trashinfo
```

跨设备的条目落在目标挂载点的 `.Trash-<uid>/`，布局相同。批次清单是**回退的唯一依据**，
所以条目名与原始路径都要经过校验（纯 basename、解析后仍在批次目录内、绝对路径），
清单或恢复日志损坏、权限不安全、字段越界时整份拒绝，不把无法读取当作空批次。移动前持久写入 `pending` 清单与 intent；校验和记账完成后才标为 `stored`。`pending`/`uncertain` 批次不会自动清理；但若 pending 条目的源与批次内 payload 都已不存在（移动从未发生或源已被另行清理），到期清理时会把它归并为 `stale` 并继续清理整批，源仍存在时维持拒绝。

```bash
gwm sweep trash list                            # 批次、时间、体积、原始路径
gwm sweep trash restore latest --yes            # 整批回退
gwm sweep trash restore <batch> --item dist     # 单条回退
gwm sweep trash purge --dry-run                 # 哪些批次已过期
gwm sweep trash purge --yes                     # 整批清理
gwm sweep trash unprotect latest --yes          # 放弃一次中断的恢复，解除保护
```

- **回退不覆盖**：目标已存在时跳过该条并报告（`target_exists`），没有 `--force`。
  确实要两份并存时用 `--on-conflict suffix`，旧内容还原到
  `<原名>.restored-<批次后缀>`，新生成的那份原封不动。
- **worktree 条目**：还原用受支持的命令重新注册（`git worktree add --no-checkout` +
  `read-tree`），再把存档内容逐文件独占写入；不覆盖已存在的目录，也不改写任何分支。
  **注册与写入不是原子操作**：失败时保留目标目录、注册、原备份和日志，结果不是成功。
  原路径、目标/admin 身份、提交、分支模式、源快照全部验证一致才可续跑；出现新内容就暂停。
  恢复不会自动强制删除半成品。仅换路径不授权 detached：需要分别明确路径和注册模式。
  清理时还会把原提交打成自包含 bundle（`.gwm-objects/<item>.bundle`）并在空仓校验，
  所以分支删除并 GC 之后仍可按原提交 detached 恢复（需要显式选择，会先导入对象）。
- **执行流程**：先给整体计划（可恢复/需确认/不可恢复），确认后才写入；`--yes` 跳过询问，
  READY 项恢复、需要决策的项按安全默认跳过。确认之后会重取锁并**重新规划**，计划变了就
  要求重来，不会拿旧计划执行。
- **中断可续跑**：CLI 预检读取真实 journal；可信目标可在 `--yes` 下续跑，补齐缺失节点，
  完整且与原快照一致的文件保留。部分文件内容不同、未知新增内容或身份缺失时拒绝自动认领。
  EOF 或选择停止时，未开始项保持不动；执行前新增冲突会重新询问。
- **成功也保留备份**：完整校验并持久提交后报告 `restored`、`backupReleased:false`，原 payload、
  admin 与对象存档保留至批次保留期清理。重跑同一 committed 条目只验证并返回幂等结果。
- **输出契约**：`--json` 全程单份结果，包括全部跳过；部分、取消、中断为非零退出码。
  只读预检不写 journal、不取落盘锁，也不创建对象校验目录。
- **恢复保护**：有未完成恢复的批次不参与过期清理（`--batch` 也绕不过）；跳过的批次会给一个
  保留期缓冲。确实要放弃时用 `gwm sweep trash unprotect <batch> --yes` 显式解除。
- **过期清理按批次**：`trash.retention`（默认 15d）到期后**整批**删除，不按单条。
  每次真正执行的 `clean`（`--yes` 或 `--auto`）都会顺带做一次过期检查，**与本轮是否删了东西无关**；
  `--dry-run` 完全不碰磁盘。报告里会显示本轮清掉几个批次。
  清理先把批次目录改名成 `.purging-<id>` 再递归删；改名是原子的，**递归删除不是**：
  中途失败会留下半删目录，改回名字也救不回已删内容。残留 `.purging-*`、未知 payload 或损坏
  清单由 `trash list`/`purge` 报告并保留，不仅凭名字自动重试删除；需要人工检查真实内容。
  哈希、私有权限、目录 fsync 不提供跨 Git/文件系统事务或真实断电保证。
- 跨设备的 `.Trash-<uid>` 也参与清理（按 root 反查挂载点回收站），不再只清家目录。

## 状态与日志

`~/.gwm-sweep-<host hash>/`：

- `state.json`：上次运行结果（含 `removedWorktrees`）、失败计数、冷却截止时间。
  **只用于审计与冷却，从不参与删除资格判定。**
- `actions.log`：JSONL，每次删除前后各一行（`attempt` 然后 `done`/`skipped`/`failed`）。
  worktree 记录带 `action: "remove_worktree"`、`branch` 与 `remote` 证明。
- `cron.log`：定时后端的 stdout/stderr（crontab 与 launchd 都写这里）。
- `restore/<batchId>/`：guard、journal 和保留的验证现场；显式 unprotect 标记 abandoned，保留历史审计。
- `.gwm-object-validation/`：清理前对象验证现场；放在批次外，未知文件不自动删除。当前需人工确认后管理。

当前快照检查以 Linux 挂载信息为边界；未知平台、嵌套 mount 和无法安全验证的 filter/LFS、partial/sparse
配置拒绝自动回收/恢复。预算耗尽同样拒绝，不把不完整快照标为完整。

**硬链接**：产物条目用粗粒度证据（结构摘要 + 条目数 + 字节数，不逐文件哈希），
因此 pnpm/npm 那种全是到全局 store 硬链接的 `node_modules` 可以正常回收——同一设备内
rename 保留链接，删除只减少引用计数，store 不受影响。代价是产物快照不记录文件内容，
同尺寸的内容改写不会被发现（产物本身可再生成）。worktree 条目仍用逐文件完整快照。

**硬链接与空间释放**：删除硬链接**不释放空间**，除非它是最后一个链接。pnpm 的
`node_modules` 实测 94.9% 的文件是硬链接，所以「已回收 N GB」不等于 `df` 会增加 N GB。
报告用 `summary.sharedBytes` 标出其中与树外链接共享的部分（`sizeBytes - sharedBytes`
才是立刻能释放的量）。真正回到磁盘的路径是：

1. 回收站到期 purge（删掉目录项，非硬链接的 5% 立即释放）
2. `pnpm store prune`（清掉失去所有引用的 store 内容，这是大头）

回收站里的 `node_modules` 仍然算作链接，所以第 1 步之前 store 里的对应内容不会被判定
为孤儿。移入回收站再移回**仍然是硬链接**：同设备 `rename(2)` 只改目录项、不动 inode；
只有跨设备移动才是 copy + unlink，会断掉链接。

`--auto` 保留为隐藏的定时运行模式，使用已有机器配置直接执行。并发仍是单一机器级锁，
后到者 `RESOURCE_BUSY` 并退出 0；连续失败后 24h 冷却期内 `--auto` 跳过。

## 跳过理由（稳定取值）

产物：`no_activity`、`clock_invalid`、`not_idle`、`tracked_content`、`not_ignored`、
`contains_git_checkout`、`symlink_boundary`、`mount_boundary`、`nested_worktree`、
`changed_since_scan`、`trash_unavailable`、`permission_denied`、`scope_incomplete`、
`excluded`、`no_artifact`、`tier_disabled`、`bare_repository`、`submodule`、`unreadable`。

`excluded` 只表示"被 `exclude` 或内置 fixture 规则主动排除"；项目闲置达标但里面没有
可回收产物时是 `no_artifact`——这是正常结果，不是被排除。

worktree：`not_a_worktree`、`worktrees_disabled`、`orphan_repository`、`dirty`、
`detached_head`、`locked`、`prunable`、`nested_worktree`、`index_hidden_state`、
`submodule`、`symlink_boundary`、`mount_boundary`、`no_activity`、`clock_invalid`、
`not_idle`、`unsupported_upstream`、`git_transport_unverifiable`、`remote_missing`、
`remote_unverified`、`unpushed_commits`、`changed_since_scan`、`trash_unavailable`。

`disposition: "partial"` 表示范围不完整（权限、预算耗尽、缺失 root）或有删除失败，
退出码 1。预算耗尽（`time_limit` / `entry_limit`）只降级**包含中断点**的项目，已经完整
扫过的项目照常可回收；其它范围问题才降级整个 root。

## 安全规则

1. 扫描只读：`scan` 不写盘、不改 Git 索引、不联网（所有 Git 调用带
   `--no-optional-locks` 与 `GIT_OPTIONAL_LOCKS=0`）、不跟随 symlink。
2. **唯一的联网例外**：`clean --worktrees` 且 `remoteProof: true` 时，会对 origin
   定向 fetch **一个**分支（禁 tags/submodule/maintenance，不写 `FETCH_HEAD`）。
   存在 `url.*.insteadOf` 或 `remote.*.uploadpack` 等覆盖时拒绝执行。
3. `clean` 默认 dry-run，`--yes` 才执行。
4. 产物默认进回收站；跨设备且无 `.Trash-<uid>` 时跳过，不降级为永久删除。
5. worktree 整棵删除默认走 `git worktree remove`（不带 `--force`），refs 与对象保留。
6. 不确定一律 `REVIEW`，永不 `REMOVABLE`。
7. 整棵 worktree 回收仍要求独立显式配置 `worktrees.enabled: true`，`--worktrees` 只作
   未授权时的只读预览，不能替代这项配置。
8. 单次删除不是事务：失败项如实报告，不回滚已成功项，不递归 `rm` 兜底。若某项移入
   回收站失败但源与回收站都没被改动（例如无权限），本轮**继续**处理后续候选；只有可能
   已有副作用的失败才保留 pending 现场并停止整轮。
9. 回退同样不覆盖：目标存在就跳过，批次清单被篡改的条目一律拒绝。
