# gwm sweep 吸收 gc：产物名单与 worktree 回收

状态：已实现。决策：`gwm gc` 整体删除，不做兼容层、不分阶段退场。

## 1. 结论

`gwm gc` 的两项能力搬进 `gwm sweep`：

1. **产物名单可配置**：新增 `artifacts`（附加规则，允许空数组），与 `tiers` 叠加；条目可覆盖内置的 tier/guard 或显式禁用。
2. **整棵 linked worktree 回收**：新增 `worktrees` 配置块与 `sweep clean --worktrees`，把
   `git worktree remove` 纳入同一轮扫描、同一把机器级锁、同一份报告。

gc 作为命令、引擎、调度器、状态机、文档与测试**全部删除**；sweep 继续使用的那部分原语
从 `gc-*` 模块搬出并改名。

## 2. 目标与非目标

### 目标

- 一个清理入口（sweep）、一套执行边界（手动 `clean --yes`、显式 `schedule` 注册定时任务、独立配置 `worktrees.enabled`）、一套状态与报告。
- 消除"同一批目录被两套相反默认策略覆盖"：gc 默认删 `node_modules`（14d、永久 `rm`），
  sweep 早期默认不删（当时 `node_modules` 在 `regenerable_expensive`、90d、回收站）；
  该差异已收敛——`node_modules` 现在属默认回收档，两者都删，差别只在回收站与阈值。

### 非目标

- 不移植 gc 的**基线 idle**（`baselineEstablishedAt`）、`pin` / `touch --active-for`、
  gwm 身份校验（`gwm/checkouts` token）、机会式 detached 触发。
- 不做 `gc.*` → sweep 配置的自动迁移，不留 deprecation 期。

## 3. 决策记录

| #   | 决策                                                                    | 理由                                                                                                                    |
| --- | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| D1  | gc 直接删除；`.gwm-config.json` 出现 `gc` 键时报 `CONFIG_INVALID`       | 静默忽略会让人以为开关生效；一行显式报错不算兼容层                                                                      |
| D2  | `artifacts` 与 `tiers` 叠加；条目可覆盖 tier/guard 或 `enabled: false`；允许 `[]` | 配置可追加自定义产物并覆盖内置定义，不必改源码发版；空数组对应"只按 `tiers` 选择"，`tiers: []` + `artifacts` 对应"只回收列出的产物" |
| D3  | worktree 回收挂在 `sweep clean --worktrees`，不新开子命令               | 同轮扫描、同锁、同报告、同冷却，少一个入口                                                                              |
| D4  | 删除方式默认 `git worktree remove`，`trash` 可选                        | refs 与对象都保留，恢复只需 `gwm get --worktree`；trash 会留下 stale 注册                                               |
| D5  | 不引入基线 idle，也不加 `minAge`                                        | `git worktree add` 会写 admin 目录的 `HEAD`/`index`，新建 worktree 天然不会被判闲置；真正的保护是"工作区干净 + ahead=0" |
| D6  | `remoteProof` 默认开；`--offline` 降级必须配 `--yes`；`--auto` 拒绝降级 | 无人值守时不能放弃"分支已推送到远端"这一证据                                                                            |
| D7  | `worktrees.enabled` 是持久授权，`--worktrees` 不能替代                  | 整棵 checkout 的删除必须有一次写进配置的明确授权                                                                        |
| D8  | 保护手段只有 `exclude`                                                  | 不把 gwm 的身份状态引入机器级任务                                                                                       |
| D9  | 机会式触发不移植                                                        | 频率交给 cron/systemd；`gc-scheduler` 的 reserved/orphaned 状态机是纯成本                                               |
| D10 | sweep 复用的原语改名搬出 `gc-*`                                         | gc 消失后不能留下"只剩 sweep 一个消费者、却还叫 gc"的模块                                                               |

## 4. 配置

### 4.1 新形状

```json
{
  "version": 1,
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
  "exclude": [],
  "trash": { "retention": "15d" }
}
```

### 4.2 校验规则

| 规则                                                                  | 结果                                                         |
| --------------------------------------------------------------------- | ------------------------------------------------------------ |
| `artifacts` 条目必须是字符串或对象；对象字段限 `name`/`tier`/`guard`/`enabled` | `CONFIG_INVALID`                                             |
| `artifacts` 的 `name` 必须是单个目录名或 `*.suffix` 模式              | `CONFIG_INVALID`                                             |
| `artifacts` 名字重复                                                   | `CONFIG_INVALID`                                             |
| `artifacts` 与 `tiers` 同时出现                                       | 合法：两者叠加                                               |
| `artifacts: []`                                                       | 合法：不额外加产物（`tiers` 仍生效）                         |
| `idleFor` / `worktrees.idleFor` / `trash.retention` 为正数时长        | `CONFIG_INVALID`                                             |
| `worktrees.mode ∈ {remove, trash}`；`trash` 时 `trash.retention` 生效 | `CONFIG_INVALID`                                             |
| `worktrees.enabled: true`                                           | 手动 `clean --yes` 与定时 `--auto` 均可评估整棵回收；仍须通过全部门禁 |
| 旧配置 `allowUnattended`                                            | 兼容读取但忽略，不进入生效配置，也不是执行或调度授权开关 |
| 未知字段                                                              | `CONFIG_INVALID`（沿用现状）                                 |

### 4.3 候选集合

- `tiers`：按内置注册表分组选择未在 `artifacts` 中出现的名字。
- `artifacts`：显式条目与 `tiers` 叠加；条目默认 `enabled: true`（不受 `tiers` 过滤），
  `enabled: false` 显式禁用；字符串条目沿用注册表 tier/guard，自定义名按 `regenerable`
  目录、无守卫；对象可覆盖 `tier`/`guard`（`guard: null` 去掉守卫）。注册表中
  `sweepTier` 为空的名字（如 `.cache`、`*.test`）仍拒绝，不能通过对象覆盖启用。
- `tiers: []` + `artifacts`：只回收显式列出的产物。

## 5. 命令面

```bash
gwm sweep scan    [--root <dir>]... [--days N] [--all] [--worktrees] [--json]
gwm sweep clean   [--root <dir>]... [--older-than D] [--tier T]... [--artifact NAME]...
                  [--worktrees] [--yes] [--permanent] [--offline] [--json]
gwm sweep status  [--json]
gwm sweep log     [--tail N]
gwm sweep roots   --suggest
gwm sweep schedule [--at HH:MM] [--every N] [--cron EXPR] [--backend auto|systemd|launchd|crontab]
                   [--config <file>] [--dry-run] [--no-verify] [--json]
gwm sweep unschedule [--dry-run] [--json]
```

变化点：

- `scan --worktrees`：把闲置 worktree 列进报告；默认不列，避免噪声。
- `clean --worktrees`：同一轮执行；无 `--yes` 仍只预览。
- `--artifact <name|json>`：单次附加规则（名字或 JSON 对象），与 `--tier` 叠加；覆盖配置里的 `artifacts`。
- `--offline`：禁止任何 fetch；远端证明降级为本地已有的 `refs/remotes/origin/<branch>`，报告里标 `remote.source: "cached"`。`--auto` 拒绝 `--offline`。
- 旧 `enable` / `disable` 命令已移除，sweep 不再通过它们写配置授权。

调度契约：

1. `schedule` 使用已有、完整校验的机器配置与显式 roots，直接注册并启用每日任务；无需 `--yes`、无交互确认、无需预先启用授权。
2. `--at` 默认本地时间 `03:30`；`--every N` 每 N 天运行一次（1-31，默认 1）；`--cron EXPR` 接受有限 5 段表达式并转换到各后端；保留 `--backend`、`--config`、`--dry-run`、`--no-verify`、`--json`。默认仍做安装后只读扫描自检，失败回滚。
3. `unschedule` 沿用原卸载实现，同时注销 systemd、launchd、crontab 的 sweep 任务，保留其它任务。
4. 两个调度命令均不改写配置；`worktrees.enabled` 仍是独立的显式配置，不会被自动开启或关闭。
5. 手动 `clean` 默认 dry-run，`--yes` 才执行；保留隐藏的定时运行模式 `--auto`，不再检查旧无人值守授权字段，冷却与既有 offline 规则保持不变。

## 6. 执行流水线

```
发现 → 产物分析 → worktree 分析 → 复核 → 执行 → 记录
```

- 全程持 `withSweepInstanceLock`（机器级单锁）；锁内重新扫描，不消费旧报告。
- `scan` 保持只读：不 fetch、不写 Git（`GIT_OPTIONAL_LOCKS=0`）。
- 只有 `clean --worktrees` 且 `remoteProof` 时才会 `git fetch`——这是 sweep"从不联网"承诺的**唯一例外**，必须在 `sweep.md` 改写。
- **执行顺序**：先回收 worktree，再删产物；被判 `REMOVABLE` 的 worktree 内部产物从产物候选中剔除，避免"先删产物再删目录"的浪费与报告重复计数。

## 7. worktree 资格门禁

本地（不联网，任一不通过即 `REVIEW`）：

| #   | 条件                                                                            | 失败理由                              |
| --- | ------------------------------------------------------------------------------- | ------------------------------------- |
| 1   | 是 linked worktree（`path !== primary`，gitdir 在 `<common>/worktrees/<name>`） | `not_a_worktree`                      |
| 2   | 未被 `exclude` 命中                                                             | `excluded`                            |
| 3   | `worktrees.enabled: true`                                                       | `worktrees_disabled`                  |
| 4   | 无 tracked 修改、无未忽略的未跟踪文件                                           | `dirty`                               |
| 5   | 非 detached、非 unborn                                                          | `detached_head`                       |
| 6   | 未被 `git worktree lock`、非 prunable                                           | `locked` / `prunable`                 |
| 7   | 目录内无嵌套已注册 worktree                                                     | `nested_worktree`                     |
| 8   | 无 index 隐藏态（assume-unchanged / skip-worktree / sparse / fsmonitor-valid）  | `index_hidden_state`                  |
| 9   | 无 submodule/gitlink、无外部嵌套 Git                                            | `submodule` / `nested_git`            |
| 10  | 未跨挂载点、路径无 symlink                                                      | `mount_boundary` / `symlink_boundary` |
| 11  | 闲置 ≥ `worktrees.idleFor`                                                      | `not_idle`                            |
| 12  | 发现到执行之间元组未变                                                          | `changed_since_scan`                  |

远端（仅 `remoteProof: true`）：

| #   | 条件                                                    | 失败理由                                                  |
| --- | ------------------------------------------------------- | --------------------------------------------------------- |
| 13  | upstream 可解析到 origin                                | `unsupported_upstream`                                    |
| 14  | 无 `url.*.insteadOf` / `remote.*.uploadpack` 等传输覆盖 | `git_transport_unverifiable`                              |
| 15  | 定向 fetch 成功且未出现远端并发变更                     | `remote_missing` / `remote_unverified` / `remote_changed` |
| 16  | 本地 HEAD 被远端 tip 包含（ahead=0），允许 behind>0     | `unpushed_commits`                                        |

闲置判定沿用 sweep 现有公式：`max(gitdir 的 HEAD/index/logs/HEAD mtime, 最后一次 commit 时间)`，只对看起来 dormant 的项目跑 `git status` 并把 dirty/untracked 的最新 mtime 并入；阈值换成 `worktrees.idleFor`。

嵌套的 Git checkout 没有单独门禁：未被忽略时它让工作区变脏（`dirty`），被忽略时由
`ignoredEntries` 披露——两种情况下用户都能在删除前看到。

**为什么不建基线（D5）**：`git worktree add` 会写 admin 目录下的 `HEAD`/`index`，新建 worktree 的 gitdir 时间戳是新的，不可能一上来就被判闲置；而"很久没动"正是要回收的目标。残余风险（`rsync -a` 搬目录、备份还原导致时间戳偏旧）由第 4 / 16 条兜住：工作区干净 + 分支已推送到远端。

## 8. 执行与恢复

- `mode: "remove"`（默认）：`git worktree remove <已验证绝对路径>`；保留 branch ref 与 Git 对象；报告给 `recovery`。
- `mode: "trash"`：目录移入回收站，随后 `git worktree prune` 清掉 stale 注册；报告给 `trashPath`，并注明"文件在回收站、注册已清，恢复需重新 `git worktree add`"。
- 失败如实报告，不回滚已成功项，不递归 `rm` 兜底。
- 执行前后各取一次安全快照（dirty 状态、HEAD、注册），任一项变化 → `changed_since_scan`。

## 9. 状态、审计、报告

`state.json`：

```json
{ "lastRun": { "removed": 3, "removedWorktrees": 1, "worktreeCandidates": 4 } }
```

`actions.log` 新增记录：

```json
{
  "ts": "...",
  "actor": "gwm-sweep",
  "action": "remove_worktree",
  "phase": "done",
  "path": "/home/me/code/app@feat__x",
  "branch": "feat/x",
  "remote": { "ahead": 0, "behind": 3, "tip": "abc1234", "fetchedAt": "..." }
}
```

`SweepReport` 新增：

```json
"worktrees": {
  "policy": {"enabled":true,"idleForMs":2419200000,"mode":"remove","remoteProof":true},
  "candidates": [{
    "path": "/home/me/code/app@feat__x",
    "branch": "feat/x",
    "idleDays": 41,
    "status": "REMOVABLE",
    "reason": "idle",
    "remote": {"ahead":0,"behind":3,"tip":"abc1234","fetchedAt":"..."},
    "recovery": "gwm get <repo-ref> --worktree feat/x"
  }],
  "removed": 1
}
```

`summary` 增加 `removedWorktrees`；`disposition` 语义不变（范围不完整 → `partial`，退出码 1）。

## 10. gc 删除清单

### 10.1 整文件删除（源码约 3 895 行）

| 文件                    | 行数 | 说明                                  |
| ----------------------- | ---- | ------------------------------------- |
| `cache-gc.ts`           | 927  | gc 的产物扫描引擎                     |
| `gc-scheduler.ts`       | 990  | 机会式触发与调度状态机                |
| `gc-worktree.ts`        | 419  | worktree 本地资格（能力移植到 sweep） |
| `gc-worktree-remote.ts` | 423  | 远端证明（能力移植到 sweep）          |
| `gc-delete.ts`          | 409  | gc 的删除执行                         |
| `gc-commands.ts`        | 229  | `gwm gc` 命令面                       |
| `worktree-activity.ts`  | 498  | 基线 idle / pin / sweep marker        |

### 10.2 部分保留并改名

| 现状                                         | 处理                                                                                                                                                  |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gc-manifest.ts`                             | → `manifest.ts`：`GcScanBudget`→`ScanBudget`、`GcInspectionError`→`InspectionError`、`gcDirectoryName`、`gcMountPoints`、`GcManifestEntry`            |
| `gc-inspect.ts`                              | 只保留 Git 调用层 → `git-run.ts`：`gcRawGit`→`rawGit`、`gcSweepGit`→`sweepGit`、`SWEEP_GIT_SAFETY_CONFIG`；身份校验、注册查询、树扫描、dirty 快照删除 |
| `gc-state.ts`                                | 只保留 `ensurePrivateStateDirectory`、`isStateObject` → `state-dir.ts`；调度状态模型删除                                                              |
| `gc-policy.ts`                               | `parseGcDuration` → `duration.ts` 的 `parseDuration`；产物判定函数与 `GC_*` 常量 → `artifact-policy.ts`（或并入注册表）                               |
| `artifact-registry.ts`                       | 保留；删除 `gcSupported` / `gcDefault` 字段（gc 消失后无消费者），`sweepTier` 成为唯一 tier 来源                                                      |
| `checkout-identity.ts` / `operation-lock.ts` | 保留（gwm 核心与 sweep 都在用）                                                                                                                       |

### 10.3 命令、配置、文档、测试

- `cli.ts`：删 `registerGcCommands`、`runGcOpportunityHook`、`formatMaintenanceNotice`；删 `worktree touch|pin|unpin` 三个子命令。
- `repo.ts`：删 `recordWorktreeUse` / `setWorktreePin` 及其 target 组装。
- `config.ts`：删 `GcConfig` 类型与 `validateGcConfig` 调用；`gc` 键改为显式报错。
- `skill/references/gc.md` 删除；`skill-doc.ts` 的 topic 集合去掉 `gc`；`SKILL.md` / `README.md` 表格去掉 gc 行；`sweep.md` 重写安全规则与"与 gc 的关系"。
- 测试删除：`cache-gc-cli`、`cache-gc-delete`、`cache-gc-fix1`、`cache-gc-inspect`、`gc-backend-artifacts`、`gc-scheduler`、`gc-state`、`gc-worktree`、`gc-worktree-remote`、`worktree-activity`；`gc-manifest` / `gc-policy` 中针对保留原语的用例随改名迁移。

## 11. 阈值语义（只写文档，不做迁移）

| gc                                | sweep               | 差异                                                              |
| --------------------------------- | ------------------- | ----------------------------------------------------------------- |
| `gc.artifacts`                    | `artifacts`         | 一一对应                                                          |
| `gc.worktrees`                    | `worktrees.enabled` | 相同                                                              |
| `gc.worktreeIdleFor`              | `worktrees.idleFor` | 相同                                                              |
| `gc.idleFor` / `dirtyIdleFor`     | `idleFor`           | gc 是"gwm 观察基线闲置"，sweep 是"Git 文件活动"；**不能直接换算** |
| `gc.auto`                         | 显式 `schedule`    | 旧机会式开关已移除；当前由用户显式注册 OS 每日任务，无配置授权开关 |
| `gc.interval` / `failureCooldown` | —                   | 频率交给调度器；冷却固定 24h                                      |
| `pin` / `touch --active-for`      | `exclude`           | 保护粒度下降                                                      |

## 11.1 实施记录

实际落地与草案的差异：

1. **没有新建 `artifact-policy.ts`**：产物判定常量与谓词只被 gc 使用，随 gc 一起删除；
   sweep 从注册表派生（`sweepArtifactNames()` + `artifactSpec`），少一个模块。
2. **错误码去掉 `GC_` 前缀**：`GC_STATE_INVALID` → `STATE_INVALID`、
   `GC_CLOCK_INVALID` → `CLOCK_INVALID`、`GC_IDENTITY_UNVERIFIABLE` 删除。
3. **`scan` 用本地已有引用做远端证明**（`cached`），`clean` 才定向 fetch（`fresh`）：
   保持"`scan` 只读不联网"这条承诺，同时让预览能看到 ahead/behind。
4. **无 upstream 时退回 `refs/remotes/origin/<branch>`**（存在才用），其它 remote 或
   多值 upstream 仍然跳过：`git worktree add -b` 造出来的本地分支没有 upstream，
   直接跳过会让整棵回收在实际使用中几乎永不生效。
5. **`.gwm-config.json` 里的 `gc` 键直接报 `CONFIG_INVALID`**，不是静默忽略：升级后
   第一条命令就会失败，提示改成 sweep 配置。这是有意的破坏性变更。

## 12. 测试计划

1. 配置与调度：未知字段、`artifacts` 与 `tiers` 叠加、`artifacts` 条目覆盖/禁用、`artifacts: []`、旧 `allowUnattended` 兼容忽略、`worktrees.enabled` 的独立门禁、`--auto` 拒绝降级；`schedule` 无额外确认并直接启用，`unschedule` 清理所有后端且不改配置。
2. 门禁：16 条各一个 fixture（复用现有 gc-worktree 测试的构造方式）。
3. 远端：本地 bare 仓库模拟 ahead=0 / ahead>0 / fetch 失败 / `insteadOf` 覆盖（全程不联网）。
4. 执行：`remove` 后 branch ref 与对象仍在；`trash` 后注册已 prune；`recovery` 命令可复现。
5. 幂等与并发：锁冲突退出 0；重复运行不重复删；`changed_since_scan` 生效。
6. 回归：现有 `sweep.test.ts` 全绿；`pnpm check` 通过。

## 13. 实施任务拆分

| #   | 任务                                                                                              | 依赖  |
| --- | ------------------------------------------------------------------------------------------------- | ----- |
| T1  | 原语搬迁与改名（manifest / git-run / state-dir / duration / artifact-policy），注册表去掉 gc 字段 | —     |
| T2  | sweep 配置：`artifacts`、`worktrees`、校验与独立显式的 `worktrees.enabled`                       | T1    |
| T3  | worktree 候选发现（复用 `sweep-discovery` 的 common/worktree 解析）                               | T1    |
| T4  | 资格门禁移植（本地 12 条）                                                                        | T3    |
| T5  | 远端证明移植（定向 fetch + containment + 传输覆盖检测）                                           | T4    |
| T6  | 执行与恢复（remove / trash + prune）、审计、报告字段                                              | T5    |
| T7  | 删除 gc：源码、命令、配置、skill、README、测试                                                    | T1–T6 |
| T8  | 文档：重写 `sweep.md` 安全规则、删除 `gc.md`、更新 SKILL / README                                 | T7    |
| T9  | 全量验证：`pnpm check`、真实目录 dry-run、bare 仓库远端用例                                       | T8    |

## 14. 风险与局限

1. **sweep 首次联网**：`clean --worktrees` 会 fetch。文档要把"从不联网"改成"只有整棵 worktree 回收会定向 fetch 一个分支"。
2. **删除是永久的**（`mode: remove`）：refs 与对象保留，但 ignored 文件（`.env`、日志、e2e 凭证）随目录消失，报告必须逐项披露。
3. **无基线**：不做 `seenAt` 预热，依赖 gitdir 时间戳的真实性（D5）。
4. **trash 模式的半成品**：目录进回收站、注册被 prune，恢复要手工 re-register；`recovery` 只能给"重新 add"的指引。
5. **孤儿状态**：删除 gc 后 `~/.gwm-gc-state-*` 与各仓库 `gwm/` 活动状态不再被读写，不做自动清理，在文档里给手工删除说明。

## 15. 后续调整：单阈值与批次化回收站

### 15.1 配置改名与合并

| 旧                         | 新                | 默认            |
| -------------------------- | ----------------- | --------------- |
| `scanWindow` + `olderThan` | `idleFor`         | `30d`           |
| `worktrees.idleFor`        | 不变              | `45d`（原 28d） |
| `trashRetention`           | `trash.retention` | `15d`（原 30d） |

`scanWindow` 是**实现里的性能闸门**，不该暴露成配置：它当时只决定"要不要跑 `git status`"，
而过不了 `olderThan` 的项目返回的 `artifacts` 是空数组——所谓"预警窗口"看不到任何候选。
合并后 `scan` 是 `clean` 的精确预览；分层评估仍然保留（先读时间戳，够格才跑 `git status`，
再够格才枚举产物）。配置版本升到 `2`，旧字段名报 `CONFIG_INVALID` 并给出改名提示。

代价：闲置 30–90 天的项目从"只看一眼"变成"完整扫描"。这是阈值从 90d 降到 30d 的必然结果，
不是删掉 `scanWindow` 造成的——闸门本身还在，只是阈值与回收阈值统一了。

### 15.2 回收站按批次组织

一次清理 = 回收站里的一个时间命名目录：

```
<root>/files/gwm-20261127T031502Z-7f3a1c/   ← 批次目录
  dist/                                     ← 条目保持原名
  .gwm-batch.json                           ← 清单：原路径 / 类型 / tier / 体积
<root>/info/gwm-20261127T031502Z-7f3a1c.trashinfo
```

产物与 worktree 落在**同一个批次**里（`clean` 的编排层创建，传给两条删除路径）。
新增 `gwm sweep trash list|restore|purge`：

- `restore` 按清单还原，目标已存在时**跳过不覆盖**（`--on-conflict suffix` 可还原到
  `<原名>.restored-<批次后缀>` 并存）；批次清单是不可信输入，条目名必须是
  纯 basename、解析后仍在批次目录内、原始路径必须是绝对路径，否则按 `invalid_manifest` 跳过。
- `purge` 按批次整体清理（`trash.retention` 到期才删），先把批次目录原子改名成
  `.purging-<id>` 再递归删，失败改回去，不留半删批次。
- 跨设备的 `.Trash-<uid>` 一并参与清理——之前的实现只清家目录回收站。
- worktree 条目在删除时把 Git 的 admin 目录（`<common>/worktrees/<name>`）一起存进批次
  （`.gwm-admin/`），还原回原路径时一并搬回，worktree 重新被 Git 认领；存档缺失或
  还原到别的路径时，才输出重新注册的手工步骤。

### 15.3 安全审查后的加固

1. **远端证明只认同名分支**：upstream 指向 `origin/main` 的分支会让 fetch refspec 覆写
   共享 tracking ref，并让"HEAD 被远端包含"变成自证。现在只接受
   `refs/remotes/origin/<branch>`，其它一律 `unsupported_upstream`。
2. **传输覆盖检测扩到本地配置**：`core.sshCommand`、`core.gitProxy`、`remote.*.exec`、
   `protocol.*.allow`、`ext::` URL 全部拒绝（只查 `--local`，全局配置属于用户自己的环境）。
3. **ignored 内容披露**：worktree 候选新增 `ignoredEntries`，报告与风险告知都明示这些内容
   会随整棵目录消失。
4. **按设备分批次**：一次清理跨多个挂载点时每个设备各建一个批次，避免其余设备 `rename`
   EXDEV 失败（之前整轮只建一个批次）。
5. **回收站目录校验**：必须是自己的目录且 group/other 不可写；`restore` 的原始路径必须落在
   批次记录的 roots 内、祖先无 symlink、字段类型正确，否则按 `invalid_manifest` 跳过。
6. **purge 失败补清单**：递归删除中途失败时把清单写回去，避免"没有清单的半批"永远不可见。
7. **复核补齐**：删除前重跑隐藏 index 态、gitlink 与 HEAD 比对；fetch 前后各取一次远端 tip
   检测并发变更（`remote_changed`）。

### 15.4 文档外的小改动

- `import.test.ts` 显式传 `startDir`：删掉 gc 后测试不再依赖宿主机的父级配置。
- `trash purge --batch` 忽略保留期（手动指定批次即视为显式清理）。
- `restore` 遇到跨设备批次时用 `cpSync` 回退再删源（批次被手工移动过的场景）。
