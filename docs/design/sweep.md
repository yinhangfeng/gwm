# gwm sweep：机器级产物回收（设计草案）

状态：已实现。默认不安装定时任务；手动 `clean` 默认 dry-run，`--yes` 才执行。显式 `schedule` 直接注册并启用每日任务，停止用 `unschedule`。

本文保留早期设计记录；当前产物选择、阈值与 worktree 回收契约见 [sweep 使用指南](../../packages/gwm/skill/references/sweep.md) 和 [吸收 gc 的设计记录](sweep-absorb-gc.md)。下文的调度接口与执行授权已同步为当前契约，其余早期形状不作为操作指南。

## 1. 目标与非目标

### 目标

用户要的是**一台机器上的定时任务**：自动找出"很久没动过"的 Git 项目，回收其中可再生成的产物目录（`node_modules`、`dist`、`target`、`.venv` 等），把磁盘还给用户。

三条硬约束：

1. **范围是机器上的任意 Git 仓库与 worktree**，不限于 gwm 配置里声明的 `repos`/`cloneDir`。
2. **只删产物**，不删 worktree 目录、不删 branch ref、不删任何 tracked 内容。
3. **无人值守**，由 cron 驱动，可离线运行。

### 非目标

- 不回收整棵 linked worktree（那是 `gwm gc --worktrees` 的领域，需要远端证明）。
- 不删除本地命名分支、不做 `git worktree prune`、不碰 Git 对象。
- 不做 `git fetch`，不需要任何远端证明，因此可完全离线。
- 不清理机器级包缓存（pnpm store、Go mod cache、npm cache）、Docker、AI 模型、Xcode。见 §11 的理由。
- 不接管或修改 `.gwm-config.json`，不复用 `gc.auto` 开关。
- 不监听进程、不做常驻 daemon；只用 cron。

### 早期与 `gwm gc` 的关系（历史对照）

以下是吸收 gc 之前的对照；`gwm gc` 已移除，不代表当前命令或授权模型：

|          | `gwm gc`                                | `gwm sweep`                    |
| -------- | --------------------------------------- | ------------------------------ |
| 范围     | 生效配置的 `cloneDir` + 配置声明的仓库  | 显式 `roots` 下的任意 Git 仓库 |
| 驱动     | 前台命令后的机会式后台 child            | OS cron                        |
| 身份要求 | 必须有 gwm `gwm/checkouts/*.json` token | 无，只认 Git 自身结构          |
| 状态     | 按 `configIdentity` 分文件，持久基线    | 按 host 一个文件，只记运行记录 |
| 可删     | 产物 + （显式授权）整棵 worktree        | 仅产物                         |
| 联网     | 整删路径需要 fetch                      | 从不联网                       |

不复用 `gwm gc` 的 state 目录、consent、锁命名空间。理由：机器级任务的开关不能因为换 cwd 或改配置而失效，也不能被仓库级 `gc.auto:false` 误关。

## 2. 命令面

顶层命令 `gwm sweep`，不挂在 `gc` 下。

```bash
gwm sweep scan    [--root <dir>]... [--days 30] [--all] [--json]
gwm sweep clean   [--root <dir>]... [--older-than 90d] [--tier <t>]... [--yes] [--permanent] [--json]
gwm sweep status  [--json]
gwm sweep log     [--tail 50] [--json]
gwm sweep schedule   [--at HH:MM] [--every N] [--cron EXPR] [--backend auto|systemd|launchd|crontab]
                     [--config <file>] [--dry-run] [--no-verify] [--json]
gwm sweep unschedule [--dry-run] [--json]
```

命名理由见 §12。

### `scan`

只读。扫描、量体积、按 tier 与闲置天数打标签，**不写盘、不建基线、不改 Git 索引**。所有 Git 调用带 `--no-optional-locks` 与 `GIT_OPTIONAL_LOCKS=0`。

- `--root` 可重复；省略时取机器配置里的 `roots`；两者都为空则报错，**不默认 `$HOME`**。
- `--days N`：判定 dormant 的阈值，默认 30，比较用 `>=`。
- `--all`：连 `ACTIVE` 项一起列出。
- 输出按项目分组，标注 `REMOVABLE` / `REVIEW` / `ACTIVE` / `ORPHAN` 与原因。

### `clean`

**默认 dry-run**，打印计划后退出 0。加 `--yes` 才执行。

- `--older-than`：第二道闸，默认 90d，必须 `>=` 配置的扫描窗口；比较用 `>=`。未知年龄一律不删。
- `--tier`：可重复，默认仅 `regenerable`（重建代价低的产物，含依赖树）。`regenerable_expensive`（重建代价高，目前只有 Unity 引擎产物）需显式传入。
- `--permanent`：直接删除而非移入回收站。cron 场景需要显式配置。
- **不复用 `scan` 的报告**：`clean` 自己做一次完整发现与分析，避免陈旧计划。见 §6。
- `--auto`：保留的隐藏定时运行模式，使用已有机器配置直接执行，不需要 `allowUnattended`；仍受失败冷却与既有 offline 规则约束（拒绝 `--offline`）。整棵 worktree 回收只在 `worktrees.enabled: true` 时纳入。

### `status`

只读。输出机器配置路径、生效 `roots`、阈值、tier、模式、上次运行结果、冷却状态，以及 systemd / launchd / crontab 的调度状态。不做任何扫描。

### `log`

读追加式动作日志（§7）。`--tail N` 默认 50。

### `schedule` / `unschedule`

`schedule` 显式命令直接注册并启用每日任务：无需 `--yes`、无交互确认、无需预先启用授权。

- `--at HH:MM` 默认本地时间 `03:30`；`--every N` 每 N 天运行一次（1-31，默认 1 即每日）；`--cron EXPR` 与 `--at`/`--every` 互斥，只支持有限 5 段表达式（分钟/小时单个整数、月字段 `*`、日字段支持整数/列表/范围/步长、周字段支持整数/列表/范围且 `0`/`7` 为周日、不能同时限制日与周），分别转换为 systemd `OnCalendar`、launchd `StartCalendarInterval` 与 crontab 表达式。
- `--backend auto|systemd|launchd|crontab` 默认 `auto`：macOS 选 launchd，Linux 优先 systemd user timer，不可用时回退 crontab。
- `--config` 固定已有机器配置文件；该文件必须含显式 roots，调度命令不创建或改写配置。
- `--dry-run` 只打印计划，不注册、启用或注销任务；`--json` 输出稳定 envelope。
- 保留安装后只读 `sweep scan --json` 自检与失败回滚；`--no-verify` 可显式跳过自检。
- `unschedule` 沿用原卸载实现，同时注销 systemd、launchd、crontab 中本工具的任务，保留其它任务。
- 两个调度命令均保持 `worktrees.enabled` 原值；整棵回收须单独显式配置 `worktrees.enabled: true`。

crontab 后端仍使用唯一 marker，重跑原地替换而非追加；从当前 shell 推导 `node` 与
`gwm` 的绝对路径写进 `PATH=`（优先取 gwm 同目录的 `node`），避免 cron 找不到 nvm runtime。

生成的 crontab 条目形如：

```cron
# gwm sweep: reclaim idle build artifacts daily at 03:30 Asia/Shanghai.
30 3 * * * cd <home> && PATH=<gwm_bin>:<node_bin>:/usr/local/bin:/usr/bin:/bin gwm sweep clean --auto --json >> <state>/cron.log 2>&1
```

## 3. 机器配置

独立文件 `~/.gwm-sweep.json`（`SWEEP_CONFIG` 可覆盖路径）。**不复用 `.gwm-config.json`**：后者的发现链按 cwd 向上查找，机器级任务不能因为 cron 的 cwd 不同而换一份配置。

```json
{
  "version": 1,
  "roots": ["/home/me/code", "/home/me/work"],
  "scanWindow": "30d",
  "olderThan": "90d",
  "tiers": ["regenerable"],
  "mode": "trash",
  "exclude": [".Trash", "Library", "node_modules"],
  "maxDepth": 16,
  "artifactDepth": 3,
  "checkoutDepth": 2,
  "repositoryLimits": { "maxEntries": 200000, "maxMs": 60000 },
  "sizeLimits": { "maxEntries": 50000, "maxMs": 2000 },
  "limits": { "maxEntries": 3000000, "maxMsPerRoot": 300000 },
  "trashRetention": "30d"
}
```

字段约束：

- `roots` 必须是**绝对路径**、存在、不是 `/`、不是 `$HOME` 本身、不是顶层系统目录（`/usr`、`/etc`、`/var`、`/opt`、`/System`、`/Library`、`/Applications`）。任一不满足 → `CONFIG_INVALID`，不降级为跳过。
- `roots` 之间不得互相嵌套（`/a` 与 `/a/b` 同时出现 → 报错）。
- `scanWindow` / `olderThan` / `trashRetention`：正整数 + `ms|s|m|h|d`，复用 `parseGcDuration`。
- `olderThan >= scanWindow`，否则报错。
- `tiers` 只能取 `regenerable` / `regenerable_expensive`；允许空数组（`tiers: []` 配合 `artifacts` 表示只回收显式列出的产物）。
- `mode` 只能取 `trash` / `permanent`。定时执行永久删除仍须显式配置 `mode: "permanent"`，不再附加无人值守授权开关。
- `exclude`：目录名（任意深度）或相对 root 的路径前缀。内置排除见 §5，不可被配置移除。
- 旧配置 `allowUnattended` 兼容读取但忽略，不进入生效配置，也不是执行或调度授权开关。

## 4. 闲置判定

采用 lysosome 已验证的四时间戳模型，但**不持久化基线**。

### 4.1 项目最后活动时间

```
lastActivity(project) = max(
  mtime(<gitdir>/index),
  mtime(<gitdir>/logs/HEAD),
  mtime(<gitdir>/HEAD),
  <最后一次 commit 的 committer time>
)
```

`<gitdir>` 对 primary 是 `<project>/.git`，对 linked worktree 是 `.git` 文件指向的 `<common>/worktrees/<name>`。

选这三者而非"目录 mtime"的理由：`git checkout` / `add` / `stash` / `rebase` 会碰 index 或 reflog，而构建产物内部的文件抖动不会。跑一次 `pnpm install` 不应把"这个项目还在用"的时钟重置。

**安全规则一：时间戳必须在任何 Git 进程运行之前读取**，避免 Git 自己刷新 index 而把"最后使用"往前推。

**安全规则二：所有 Git 调用必须带 `GIT_OPTIONAL_LOCKS=0`。**

这条不是优化，是正确性前提。默认情况下 `git status` 会回写 `.git/index`（更新 stat cache），把 index 的 mtime 推到"现在"。而 index mtime 正是 `lastActivity` 的一项，于是：

```
第 1 天  idle 2520d  → 判定可删，但扫描本身把 index 更新了
第 2 天  idle 0d     → 判定在用，不删，又更新了 index
第 3 天  idle 0d     → 永远如此
```

项目会**永久免疫**，且报告只显示"idle 0 天"，看不出任何异常。实测对照：

| 调用                                              | `.git/index` mtime |
| ------------------------------------------------- | ------------------ |
| 裸 `git status --porcelain`                       | 被推到"现在"       |
| `GIT_OPTIONAL_LOCKS=0 git status --porcelain`     | 保持不变           |
| `GIT_OPTIONAL_LOCKS=0 git status`（有未跟踪文件） | 保持不变           |

实现上由 `gcRawGit` 统一设置该环境变量，sweep 的**全部** Git 调用都经过它（`gcSweepGit` 只是在其参数前注入安全配置）。规则一只是让单次扫描正确，规则二才解决跨次扫描的自我强化。重构 `gcRawGit` 时必须保留这一行。

同理，`git log` 在 `GIT_OPTIONAL_LOCKS=0` 下不产生任何文件变更，也不会触发 `git gc --auto`（实测确认）。

### 4.2 dirty 感知的额外提升

只有看起来 dormant 的项目才做这一步（`git status` 昂贵）：

```
activity = max(lastActivity, newestMtime(changed ∪ untracked 文件))
activity = min(activity, now)   // 未来时间戳钳制为 now
```

细节：

- 未跟踪目录要进去走一遍（改文件不动目录 mtime），预算 20000 条目；超预算视为"正在使用"（`f64::MAX` 语义），fail-closed。
- 遍历时跳过产物目录与嵌套 `.git`，避免被依赖内部 churn 干扰。
- 已删除/改名走的文件，取最近存在的祖先目录 mtime。
- `git status` 失败 → `REVIEW`，不是 `ACTIVE`。

这条规则解决"昨天还在改的项目不会被当成 30 天没用"。

### 4.3 边界

- `idleDays = floor((now - activity) / 86400)`，比较用 `>=`。
- 完全找不到活动时间（`activity <= 0`）→ `REVIEW`，理由 `no_activity`，永不删。
- 时钟异常（时间在未来、`now` 非安全整数）→ 全部跳过并报 `clock_invalid`，不删任何东西。
- 首次观察不建基线，直接按上述公式算。**这与 `gwm gc` 的"首次只建基线、必须等满窗口"不同**，因为全机扫描不可能给每个陌生仓库预建基线。代价是失去了"内容变了但 mtime 没变"的检测能力，由 §6 的删除前复核与 §5 的 `git check-ignore` 门禁补偿。

## 5. 候选与安全门禁

### 5.1 发现

从每个 root 向下遍历，识别 Git 仓库：

- 目录含 `.git` 子目录 → primary。
- 目录含 `.git` 文件（`gitdir:` 指针）→ linked worktree，归属到其 `<common>`。
- bare 仓库（`HEAD` + `objects` + `refs` 而无工作区）→ 跳过，理由 `bare`。
- submodule / gitlink → 记为边界，不进入，不删其内部任何东西。
- 不跟随任何 symlink。symlink 出现在 root 或祖先路径 → 整条 root 跳过并报错；出现在内部 → 记为 `symlink_boundary` 边界，不进入。
- 不跨挂载点（比对 `dev`，并读 `/proc/self/mountinfo`）。
- `maxDepth` 默认 16（仓库**发现**的深度），超出的目录不进入并记入 `depthTruncated`。
- `artifactDepth` 默认 3（**产物遍历**的嵌套深度）：

  | 值  | 覆盖的布局                                                    |
  | --- | ------------------------------------------------------------- |
  | 0   | 只看项目根：`dist/`                                           |
  | 1   | `packages/dist`                                               |
  | 2   | `packages/web/dist`（标准 pnpm monorepo）                     |
  | 3   | `packages/group/web/dist`、`apps/<domain>/<app>/dist`（默认） |

  深度本身不是遍历量的主要限制——更深层目录必须含 manifest 才进入，那道门禁才是。实测在 107 个项目的真实工作区上，3 与 2 的耗时在噪声内（10.0s vs 8.7s），因此默认取更宽的 3，减少"产物在第 3 层却扫不到"的静默漏报。

- `repositoryLimits` / `sizeLimits` 是**每个仓库**与**每个产物**的预算，与 `limits`（每个 root）分开：
  - `repositoryLimits` 默认 `200000` 条目 / `60s`。超限时该项目判 `REVIEW`，不影响同 root 的其它项目。
  - `sizeLimits` 默认 `50000` 条目 / `2s`，刻意远小于仓库预算——体积只是报告信息，删除安全不依赖它，超限时报告下界（`sizeComplete: false`）。`.git` 检测与体积共用这次遍历，因此超限会让候选被拒绝而不是误报 `REMOVABLE`。
- `checkoutDepth` 默认 2（进入一个 checkout 后还能再下探几层，用于发现容器仓库里的嵌套仓库）。每多一层都要遍历该层全部子目录，成本远高于 `artifactDepth`：实测一个 840 仓库的 root 在无上限下探时扫了 100 万条目、撞上预算并把报告变成 `partial`，限制到 2 层后 23.6 秒完成。达到上限时记录 `depthTruncated`（`reason: 'checkout_depth'`），不静默漏报。

产物归属到**最内层**仓库。嵌套产物（`a/node_modules/b/node_modules`）折叠到外层。

### 5.2 内置排除（不可被配置移除）

目录名匹配，任意深度：

```
.git  .hg  .svn
.Trash  .Trashes  .Trash-*  $RECYCLE.BIN
node_modules  .venv  venv
.nvm  .rvm  .rustup  .pyenv  .rbenv  .asdf  .deno  .volta  .bun
.cargo  .cache  .local  .config  .npm  .pnpm-store
gwm-gc-state-*  .gwm-gc-state-*  .gwm-operation-locks-*  .gwm-sweep-*
Library  Applications  System
```

另加一条**测试 fixture 排除**：路径中包含以下任一组件时不作为项目候选（仍会向下遍历找真实仓库）：

```
.superpowers  .agents/worktrees  fixtures  test-fixtures  __fixtures__
```

这条不是理论洁癖。实测 lysosome 在本机把 gwm 测试套件自己造的 fixture worktree 当成真实项目，并给出了 `git worktree remove` 建议：

```
REMOVABLE  12.3 KB  11d  task
  .../workspace@feat__cache-recovery/.cache/review-fixture-633Dao/primary@task
```

### 5.3 候选根必须全部通过

1. 名字命中内置产物集（复用 `isGcDirectoryArtifact` / `isGcFileArtifact`，见 §5.4），且该名字在当前启用的 tier 里。
2. `git check-ignore` **正向命中**。tracked 的 `build/` 永不算候选。
3. `git ls-files -- <path>` 为空（产物内无 tracked 文件）。
4. 产物目录内任意深度**没有** `.git`（目录或文件）。有则 `REVIEW`，理由 `contains_git_checkout`。
5. 产物根及其祖先路径无 symlink。
6. 产物根是真实目录（非 symlink、非挂载点）。
7. 不在另一个产物候选内部（折叠到外层）。
8. 所在项目 idle 达到阈值。
9. 项目本身不是 bare、不是 submodule、不在排除名单。

任一不通过 → 该项 `REVIEW` 或跳过，附机器可读理由。**不确定一律不删。**

### 5.4 tier 与产物集

复用 `gc-policy.ts` 的 `GC_SUPPORTED_ARTIFACTS` 与三类匹配函数，但**不引入机器级缓存**（`~/.npm`、`pnpm store`、`~/.cache/*`、Docker、AI 模型、Xcode）。新增一张 tier 映射。

分档判据是**删了之后重建有多贵**，不是"是不是依赖目录"：依赖树与普通构建输出都能在几十秒到几分钟内重建，靠闲置门槛与回收站兜底就够，所以都在 `regenerable`。

`regenerable_expensive`（重建代价高，需显式开启）：

```
Library  Saved  DerivedDataCache          # Unity：完整 reimport 是小时级，Saved 还存着编辑器状态
```

`regenerable`（默认删）：

```
node_modules  .venv  venv  env  .pixi  .gradle  Pods
dist  .next  .nuxt  .output  .svelte-kit  .angular  .astro  .docusaurus  storybook-static  cdk.out
.turbo  .nx  .parcel-cache  temp  *.tsbuildinfo  .codegraph
target  zig-out  .zig-cache  .stack-work  dist-newstyle  _build
__pycache__  .tox  .nox  .mypy_cache  .pytest_cache  .ruff_cache  .hypothesis
coverage  .coverage  coverage.xml  coverage.out  *.coverprofile  htmlcov  .nyc_output
.eslintcache  .stylelintcache  .terraform  .expo  .serverless
*.egg-info  .ipynb_checkpoints  zig-cache
```

歧义名字（`build`/`bin`/`obj`/`Temp`/`Library`/`Saved`/`DerivedDataCache`）需要同级 marker 守卫才可能是候选；**守卫只决定"算不算产物"，不决定档位**——档位仍看注册表，所以 `build`/`bin`/`obj`/`Temp` 属默认档，只有 Unity 三个需要 opt-in。

`vendor` 保持 `gwm gc` 的结论：名字在 Go/PHP/Ruby 都常见且常承载有意提交的依赖，**不进入支持集**，配置写它会报 `CONFIG_INVALID`。

`build` / `bin` / `obj` / `Library` 这类歧义名加**上下文守卫**（借鉴 npkill 的 `nextTo`/`contains`）：

| 名字             | 守卫                                                                                |
| ---------------- | ----------------------------------------------------------------------------------- |
| `build`          | 同级有 `build.gradle` / `build.gradle.kts` / `CMakeLists.txt` / `package.json` 之一 |
| `bin`            | 同级有 `*.csproj` / `*.sln` / `pom.xml` 之一                                        |
| `obj`            | 同级有 `*.csproj` / `*.sln` 之一                                                    |
| `Library`        | 同级有 `ProjectSettings/` 或 `Assets/`                                              |
| `Temp` / `Saved` | 同级有 `ProjectSettings/`                                                           |

守卫不通过 → 不算候选，而不是 `REVIEW`（避免噪声）。

## 6. 删除前复核

`clean` 的流程是 **发现 → 分析 → 复核 → 删除**，不是消费一份旧报告。

复核阶段对每个已选中的候选重新验证，全部通过才动手：

1. 路径仍存在、仍是目录、仍非 symlink。
2. `dev` / `ino` / `mtime` / `ctime` 与发现阶段记录的元组**完全一致**（`GcManifestEntry` 对比）。
3. 重新跑 `git check-ignore` 仍正向命中。
4. 重新检查产物内无 `.git`。
5. 重新计算项目 idle 仍 `>= olderThan`。
6. 仍未被排除名单命中。
7. 目标不与另一个已选中候选互为祖先/后代。

任一条变化 → 跳过该项，理由 `changed_since_scan`，其余项继续。

单次运行的删除不是事务：失败项如实报告，不回滚已成功的项，不递归 `rm` 兜底。

## 7. 状态、日志与锁

### 7.1 状态目录

默认 `~/.gwm-sweep-<host hash>/`；可用 `SWEEP_STATE_ROOT` 指定绝对路径覆盖。

```
<realpath($HOME)>/.gwm-sweep-<sha256(hostname)[:16]>/
├── state.json        # 运行记录：上次开始/完成/失败时间、冷却、计数
├── actions.log       # 追加式 JSONL，每次动作前后各一行
├── cron.log          # cron 的 stdout/stderr
└── instance.lock/    # 单实例锁
```

目录权限 `0700`，必须属于当前用户、非 symlink。用 `userInfo().homedir` 而非 `$HOME`，避免进程环境变量切换导致命名空间分裂（沿用 `operation-lock.ts` 的做法）。

`state.json` **只用于运行记录与冷却，不参与删除资格判定**。删除资格永远现场重算。

### 7.2 动作日志

每次删除写两条 JSONL：

```json
{"ts":"2026-11-25T03:30:12Z","phase":"attempt","path":"/home/me/code/a/node_modules","size":1800000000,"tier":"regenerable","dev":66305,"ino":123456,"idleDays":467}
{"ts":"2026-11-25T03:30:14Z","phase":"done","path":"...","outcome":"trashed","trashPath":"/home/me/.local/share/Trash/files/node_modules.2"}
```

失败写 `outcome: "skipped" | "failed"` 加 `reason` / `error`。

日志按 1 MiB 轮转、保留 5 份，沿用 `gc-scheduler.ts` 的 `GC_LOG_LIMIT_BYTES` / `GC_LOG_KEEP` 常量语义。

### 7.3 锁与并发

单一机器级锁 `<state>/instance`，`withOperationLock` 实现。cron 与手动同时触发时，后到者报 `RESOURCE_BUSY` 并退出 0（不是失败）。

失败冷却：连续失败后 `failureCooldown`（默认 24h）内 `--auto` 直接跳过，避免每小时的 cron 反复撞同一个错误。

### 7.4 回收站

`mode: "trash"`（默认）走 freedesktop.org Trash 规范：

- 同设备：移到 `$XDG_DATA_HOME/Trash/files/<name>.<n>`，同时写 `$XDG_DATA_HOME/Trash/info/<name>.<n>.trashinfo`（`[Trash Info]` + `Path=` + `DeletionDate=`）。
- 跨设备：目标设备根目录的 `.Trash-<uid>/`；不可写则跳过，理由 `trash_unavailable`，**不降级为永久删除**。
- `mode: "permanent"` 直接删除，仅当配置显式设置时可用。
- `trashRetention`：`clean` 顺带清理回收站中超过保留期的条目（默认 30d），避免回收站无限膨胀把磁盘又占满。

macOS 走 `~/.Trash`，但本设计的首要目标是 Linux 开发机；macOS 支持列为后续。

## 8. 输出契约

沿用 gwm 现有 envelope：

```json
{ "ok": true, "data": { ... }, "error": null }
{ "ok": false, "data": null, "error": { "code": "...", "message": "...", "details": { ... } } }
```

失败设非零退出码。`clean` 出现部分失败时 `ok: true` 但 `data.disposition: "partial"` 且退出码 1。

`data` 结构（`scan` 与 `clean` 共用）：

```json
{
  "schemaVersion": 1,
  "mode": "dry-run | execute",
  "scannedRoots": ["/home/me/code"],
  "scannedAt": "2026-11-25T03:30:00Z",
  "thresholds": { "scanWindowMs": 2592000000, "olderThanMs": 7776000000 },
  "tiers": ["regenerable"],
  "summary": {
    "reclaimableBytes": 6100000000,
    "byTier": { "regenerable": 6100000000, "regenerable_expensive": 0 },
    "projects": 81,
    "candidates": 383,
    "removed": 0,
    "errors": 0
  },
  "projects": [
    {
      "path": "/home/me/code/augie",
      "kind": "repo | worktree",
      "status": "REMOVABLE | REVIEW | ACTIVE | ORPHAN",
      "reason": "git-ignored; project idle 467 days",
      "idleDays": 467,
      "lastActivity": "2025-06-30T17:12:40Z",
      "artifacts": [
        {
          "path": "/home/me/code/augie/node_modules",
          "kind": "node_modules",
          "sizeBytes": 1800000000,
          "tier": "regenerable",
          "status": "REMOVABLE",
          "reason": "git-ignored; project idle 467 days",
          "disposition": "planned | removed | skipped",
          "skipReason": null
        }
      ]
    }
  ],
  "skipped": { "permissionDenied": 0, "otherErrors": 0, "missingRoots": [] }
}
```

`skipReason` 取值集合固定（便于脚本判断）：`no_activity`、`clock_invalid`、`not_idle`、`tracked_content`、`not_ignored`、`contains_git_checkout`、`symlink_boundary`、`mount_boundary`、`nested_worktree`、`changed_since_scan`、`trash_unavailable`、`permission_denied`、`scope_incomplete`、`excluded`、`no_artifact`。`excluded` 只用于配置/内置规则主动排除；闲置达标但无可回收产物是 `no_artifact`。

## 9. 验收

### 闲置判定

- `idleDays = 29` + 阈值 30 → `ACTIVE`；`= 30` → `REMOVABLE`（边界 `>=`）。
- commit 时间回拨 100 天且所有 mtime 回拨 → `REMOVABLE`，`idleDays ≈ 100`。
- 在回拨项目里 `touch` 一个源文件 → 变 `ACTIVE`，`idleDays = 0`（dirty 感知生效）。
- 未跟踪目录内改一个文件 → 同样重置时钟。
- 未跟踪目录超过 20000 条目 → 视为在用，不删。
- 无任何活动时间 → `REVIEW` / `no_activity`。
- `now` 非法或时间戳在未来 → 全部跳过，`clock_invalid`。

### 候选门禁

- tracked 的 `dist/` 不被删（`git check-ignore` 不命中）。
- `node_modules` 内含 `.git` 文件（`npm install -e` 场景）→ `REVIEW` / `contains_git_checkout`。
- 产物根是 symlink → 不进入。
- 嵌套 `a/node_modules/b/node_modules` → 只报外层一次。
- 跨挂载点 → `mount_boundary`。
- submodule 内部产物 → 不动。
- `.superpowers/` 下的 fixture worktree → 不列为候选。
- `build` 无 `package.json`/`CMakeLists.txt` 等守卫文件 → 不算候选；有则算。

### 复核

- 发现与删除之间改产物内容（`mtime` 变）→ `changed_since_scan` 跳过。
- 发现与删除之间 `git add` 产物内文件 → `tracked_content` 跳过。
- 发现与删除之间项目被编辑 → `not_idle` 跳过。

### 执行

- `clean` 不带 `--yes` → 只打印计划，退出 0，磁盘不变（用全量 mtime+hash 快照对比验证）。
- `--tier regenerable` 时 `node_modules` 被回收。
- 未开启 `regenerable_expensive` 时 Unity 的 `Library` 保留；开启后成为候选。
- `mode: trash` 时文件出现在 `Trash/files` 且 `Trash/info` 有对应 `.trashinfo`，可从回收站恢复。
- 产物 payload 用粗粒度证据（结构摘要 + 条目数 + 字节数）；`node_modules` 这类全硬链接、
  几十万条目的目录可以正常回收与恢复。worktree payload 仍是逐文件完整快照（记录 `nlink`）。
- 完整快照的 `version` 随 digest 输入前进：当前写 2（覆盖 `nlink`）。校验按快照自身的
  version 选投影——version 1 同时接受「不含 `nlink`」（≤0.3.1）与「含 `nlink`」（0.3.2–0.3.8
  忘了推进 version 的那一代）两个摘要，否则必有一代历史清单校验不过。
- 过期回收站批次按**整批目录**删除：只检查恢复保护（未完成恢复的批次不删），不再逐项
  校验 payload 或做整树粗粒度结构扫描；`pending`/`uncertain` 记录、未知条目或批次内内容变化
  都不阻塞整批清理。rename 到 `.purging-<id>` 后直接递归删除。
- `sizeBytes` 是 `du` 语义的已分配字节；`sharedBytes` 是其中 `nlink > 1` 的部分，删除候选
  不会释放（store 等树外链接仍持有 inode）。报告必须同时给出两者，否则「已回收 N GB」
  与 `df` 不符。空间真正回来要 purge 回收站 + `pnpm store prune`。
- 跨设备且无 `.Trash-<uid>` → `trash_unavailable`，文件仍在。
- 显式配置 `mode: permanent` 后，`--auto` 不因旧授权字段缺省或为 false 而拒绝；其余门禁不变。
- 部分失败 → `disposition: "partial"`，退出码 1，其余项照常完成。
- 单项移入回收站失败但源与回收站均未改动 → 该项 `failed`，**本轮继续**；可能已有副作用
  的失败才 `interrupted` 后续项并保留 pending 现场。
- root 撞预算（`entry_limit` / `time_limit`）→ `disposition: "partial"`，但只把**中断点所在**的项目降级为 `scope_incomplete`；此前已完整扫过的项目仍是 `REMOVABLE`，可以被清理。

### 并发与调度

- 两个 `clean` 并发 → 后到者 `RESOURCE_BUSY`，退出 0，不删任何东西。
- `schedule --dry-run` 不改任何调度器或配置；正常 `schedule` 无 `--yes`、无交互确认即可注册并启用。
- `schedule --backend crontab` 重跑两次 → crontab 中只有一条 marker，不是两条。
- `unschedule` 后本工具的 systemd、launchd、crontab 注册均被清理，其它任务不受影响；`worktrees.enabled` 原值保留。
- 失败冷却期内 `--auto` 跳过并记录理由。

### 配置

- `roots` 含 `/` 或 `$HOME` → `CONFIG_INVALID`。
- `roots` 互相嵌套 → `CONFIG_INVALID`。
- `olderThan < scanWindow` → `CONFIG_INVALID`。
- `vendor` 出现在配置 → `CONFIG_INVALID`。
- `roots` 为空且未传 `--root` → 报错，**不默认 `$HOME`**。

## 10. 性能预算

- 每个 root 独立的条目与时间预算（默认 300 万条目 / 5 分钟，上限 500 万条目 / 20 分钟），单 root 超预算只让该 root `partial`，不影响其它 root。降级范围再收窄一层：只有**包含中断点**的项目（含其祖先项目）变成 `scope_incomplete`——预算截断的是发现覆盖（还有目录没枚举），不是已发现项目的可信度，所以扫过的部分照常可清理。
- 每个仓库独立的 Git 调用预算，避免一个巨大 monorepo 吃光全局额度。
- `git status` 只对"看起来 dormant"的项目跑。
- 体积统计用 `du` 语义的分配大小，硬链接去重域按文件系统划分。
- 已知局限：APFS clone 会高估；硬链接跨去重域会重复计数。

参考实测：lysosome 在一个包含 167,418 个目录、85 个 worktree 的工作区上用了 194 秒。`sweep` 只做产物、不做 worktree 整删与远端证明，应显著更快；但全机 `$HOME` 首次扫描预期仍是分钟级，这也是 `roots` 必须显式给的理由。

## 11. 为什么不直接用现成工具

调研过 6 个开源实现（2026-11-25 数据）：

| 工具                                            | Stars | 最新提交   | 时间过滤   | Git 感知 | 调度 | 回收站                 |
| ----------------------------------------------- | ----- | ---------- | ---------- | -------- | ---- | ---------------------- |
| [npkill](https://github.com/voidcosmos/npkill)  | 9,647 | 2026-11-16 | 源码 mtime | 无       | 无   | 无（`rm -rf`）         |
| [kondo](https://github.com/tbillington/kondo)   | 2,603 | 2026-01-28 | 全树 mtime | 无       | 无   | 无（`remove_dir_all`） |
| [sweep](https://github.com/woubuc/sweep)        | 181   | 2024-07-10 | 目录 mtime | 无       | 无   | 无                     |
| [lysosome](https://github.com/lysosome-dev/cli) | 0     | 2026-11-18 | 四时间戳   | 有       | 无   | 有                     |
| [residue](https://crates.io/crates/residue)     | —     | —          | —          | 有       | 无   | —                      |
| [git-wipe](https://crates.io/crates/git-wipe)   | —     | —          | —          | 有       | 无   | —                      |

lysosome 是最接近的，实测 idle 判定准确（本机 85 个 worktree、阈值降到 10 天时正确识别出 9 个休眠项，dirty 判定也全对），但四个问题让它不适合当底座：

1. **没有调度**。而且"定时规则"是它 Mac app 的收费功能（$19 早鸟 / $29）。CLI 侧 grep 不到任何 `cron|schedule|daemon|launchd` 实现。
2. **机器级缓存不看 idle**。实测 `--days 90` 下 pnpm store（27.3 GB）、Go mod cache（11.3 GB）、npm cache（10.2 GB）全是 `0d` 就标 `REMOVABLE`。cron 跑起来第一个晚上就会清掉 pnpm store。这正是本设计**排除机器级缓存**的直接理由。
3. **成熟度**。6 周、0 star、0 fork、36 次 crate 下载、单人 17/20 提交。把无人值守删除权限交给这个成熟度，风险不对称。
4. **不认 gwm 布局与测试 fixture**。实测已误报一个 fixture worktree 并建议删除。

因此复用它的**设计语义**（四时间戳 idle、dirty 重置、`check-ignore` 门禁、fail-closed 到 REVIEW），但实现落在 gwm 已有的安全原语上：`GcScanBudget`、`assertGcAncestors`、`scanGcTree`、`gcDirtyEntries`、`isGcDirectoryArtifact`、`isGcFileArtifact`、`gcRegistrations`、`withOperationLock`、`GcManifestEntry`。

## 12. 命名

`gwm sweep`。

调研到的命名规律：单职责工具用裸动词/名词（`npkill`、`kondo`、`swp`、`residue`、`voom`、`purgeit`）；需要区分"看"和"删"时删除动作一律叫 `clean`（lysosome、gwx 都是 `scan`/`list` + `clean`）；寄生在宿主 CLI 的用宿主子命令式（`git wipe`、`cargo sweep`）。

gwm 属第三类。选 `sweep` 而非：

- `tidy` / `janitor`：不够具体，且 `janitor` 是名词不合惯例。
- `clean`：与 `git clean`、`gwm` 现有语义易混，且过于泛化。
- `reclaim`：与 `gwm gc` 的 reclaim 词汇重叠，反而更容易混淆。
- `gc machine`：用户明确排除；且机器级授权与仓库级 `gc.auto` 混在一条命令下会让 consent 语义纠缠。

早期命名对照中，`gc` = 配置驱动、仓库级、后台机会式；`sweep` = 机器级、显式 roots、cron 驱动、只删产物。该对照早于吸收 gc，不代表当前能力边界。

## 13. 早期待确认记录（历史）

1. ~~**默认 tier**~~。**已定**：`node_modules` 等依赖树移入默认档，`regenerable_expensive` 只保留 Unity 三个真正昂贵的名字。理由是分档判据应为"重建代价"而非"是否依赖目录"，而依赖树在闲置门槛 + 回收站之下已足够安全。
2. **`mode` 默认值**。当前草案是 `trash`。回收站会占双倍空间直到过期，`trashRetention` 默认 30d 是否合适？还是 cron 场景默认 `permanent` + 只靠日志审计？
3. **`roots` 的典型值**。是否需要一个 `gwm sweep roots --suggest` 从现有 `.gwm-config.json` 的 `cloneDir` 反推建议值（不自动写入）？
4. **macOS 支持**。当前草案先做 Linux（freedesktop Trash + crontab）。macOS 需要 `~/.Trash` + `launchd`，是否同批做？
5. **与 `gwm gc` 的产物集一致性**。两份 tier 映射如果漂移会很难查。是否把 tier 映射放进 `gc-policy.ts` 与 `GC_SUPPORTED_ARTIFACTS` 同源，让 `gc` 也受益？
