# gwm 性能审查（v0.2.3）

- 对象：`packages/gwm`（v0.2.3 基线）
- 环境：Linux，git 2.39.5，Node v24.16.0
- 规模样本：cloneDir 下 125 个 checkout（17 个 primary + 108 个 linked worktree）；`gwm sweep` 在一个真实工作区下发现 1009 个 checkout、90 个 bare Git 目录

## 1. 结论摘要

gwm 当前的性能瓶颈**不是算法，也不是文件系统遍历，而是 git 子进程调用次数**。所有 git 调用都走 `spawnSync`（同步、串行），一次 fork+exec 在本机约 2~7 ms，于是"每个目录 3 次 `rev-parse`"、"每个 checkout 1 次 `git log`"直接变成秒级墙钟。

| 命令                         | 当前耗时    | git 调用数 | 主要成本                                    | 可达耗时        |
| ---------------------------- | ----------- | ---------- | ------------------------------------------- | --------------- |
| `gwm list --json`            | **820 ms**  | 392        | `scanCheckouts`：每目录 3 次 `rev-parse`    | **~80 ms**      |
| `gwm path <repo>`            | **1328 ms** | 488        | 扫描 375 + 每配置仓库 `validatePrimary` ~96 | **~120 ms**     |
| `gwm search <q>`             | **1295 ms** | 476        | 同上（扫描）                                | **~120 ms**     |
| `gwm status <repo>`          | **1319 ms** | 488        | 同上（扫描）                                | **~120 ms**     |
| `gwm get <repo>`（已存在）   | **1001 ms** | —          | 扫描 + worktree 探测                        | ~200 ms         |
| `gwm sweep scan --root <ws>` | **6839 ms** | 1009       | 每 checkout 1 次 `git log -1 --format=%ct`  | **~300–800 ms** |
| `gwm --version`              | **70 ms**   | 0          | Node 启动 22 ms + 模块图 ~48 ms             | ~40 ms          |

关键量化证据：

- `node --cpu-prof` 采样 `gwm list`：833 ms 采样中 **~99% 自耗在 `spawnSync`**，JS 逻辑（配置解析、匹配、排序）合计 < 3%。
- 线性回归（合成 cloneDir，dummy 仓库）：50 / 100 / 200 / 400 个仓库 → 436 / 783 / 1476 / 2860 ms，即 **≈7 ms/checkout**，与仓库大小无关。1000 个 worktree 的机器，每条命令都要付 ~7 s。
- `gwm sweep scan` 的 1009 次 git 调用**全部**是 `git log -1 --format=%ct`，cwd 互不重复（1009 个不同 checkout），即 1 checkout = 1 spawn。

## 2. 证据等级说明

| 标记     | 含义                                                              |
| -------- | ----------------------------------------------------------------- |
| **实测** | 本机直接测量（`/usr/bin/time`、git argv shim 计数、`--cpu-prof`） |
| **探针** | 子审查在 `/tmp` 合成工作区上做的量化探针，未在本机工作区复现      |
| **阅读** | 仅由代码阅读推断，未量化                                          |

## 3. P0 发现

### P0-1 每个目录 3 次 `rev-parse`，其中 2 次只为区分 linked worktree（实测）

`packages/gwm/src/repo.ts:391-396`

```ts
function isPrimaryGitWorkTree(dir: string): boolean {
  if (!isGitWorkTree(dir)) return false; // spawn 1: rev-parse --is-inside-work-tree
  const gd = gitDir(dir); // spawn 2: rev-parse --git-dir
  const common = gitCommonDir(dir); // spawn 3: rev-parse --git-common-dir
  return Boolean(gd && common && samePath(gd, common));
}
```

`scanCheckouts`（`repo.ts:1837`）对 cloneDir 下每个含 `.git` 的目录无条件调用它，再加每个 primary 一次 `config --get remote.origin.url`（`repo.ts:406`）。125 个目录 → 375 + 17 = 392 次 spawn，占 `list` 全部耗时的 ~91%。

**这三个问题都能用纯文件系统读替代，且语义等价**：

| git 探测                | FS 等价                                                                                             |
| ----------------------- | --------------------------------------------------------------------------------------------------- |
| `--is-inside-work-tree` | `.git` 存在且 `<gitdir>/config` 里没有 `core.bare = true`                                           |
| `--git-dir`             | `.git` 是目录 → 它自己；`.git` 是文件 → 首行 `gitdir: <path>`（相对路径相对"含 `.git` 的目录"解析） |
| `--git-common-dir`      | `<gitdir>/commondir` 存在则按其内容 resolve，否则等于 gitdir                                        |
| `remote.origin.url`     | 解析 `<commondir>/config` 的 `[remote "origin"] url`（取最后一个值）                                |

**本机对拍结果（实测，125 个 checkout）**：

- primary / linked worktree 判定：FS 规则与 git 判定 **125/125 完全一致**（17 primary + 108 linked，0 mismatch）。
- `remote.origin.url`：FS 解析与 `git config --get` **125/125 一致**（本机无 `include`/`includeIf`）。

**必须保留的降级分支**（否则会误判）：

1. `core.bare = true`（bare 仓库经 gitfile 暴露）——naive 规则会误判成 primary，必须读 config；
2. `core.worktree` / `--separate-git-dir`——`--show-toplevel` 与目录不一致，降级到 git；
3. gitfile 损坏 / 目标不存在 / 相对路径（本机已出现 `gitdir: ./.bare`）——降级；
4. config 含 `include`/`includeIf`、`url` 多值、引号/转义、文件 > 1 MB——降级到 `git config --get`；
5. 环境变量 `GIT_DIR`/`GIT_COMMON_DIR`/`GIT_CONFIG*` 被注入——整体降级（`git()` 目前不清理环境，只有 sweep 的 `rawGit` 会 `rejectGitRedirects`）。

**收益**：392 → 0 次 spawn，`list` 820 ms → ~80 ms（≈10×），`path`/`status`/`search` 1.3 s → ~0.1 s（≈13×）。**风险**：中低；建议加 `GWM_STRICT_GIT_PROBE=1` 强制走 git 以便对拍，并保留 `pnpm test` 里既有的 bare/submodule/worktree fixture。

### P0-2 `path` / `status` / `search` 为每个配置仓库再跑一遍 `validatePrimary`（实测）

`path` 比 `list` 多 96 次 git 调用，逐项对账后来源是 `allCandidates`（`repo-ref.ts:100-112`）→ `candidateFromUrl` → `repoLocalPlacement`（`repo.ts:1696`）→ `validatePrimary`（`repo.ts:412`）：

```
is-inside-work-tree + show-toplevel + is-inside-work-tree(重复) + git-dir + git-common-dir + config origin
= 6 spawn / 配置仓库 × 15~17 个 ≈ 96 次
```

而 `path` 最终只用到 `gitUrl` 一个字段。注：`repoPathInfo`（`repo.ts:1673`）里为 `cloned` 布尔值跑的 `inspectRepoStatus` 只占 5 次调用（`git status` 在实测仓库上仅 3 ms），**不是**主要成本——与 P0-2 的量级差一个数量级。

**收益**：与 P0-1 一起做，96 → 0~5 次。**风险**：低（`repoLocalPlacement` 的 `cloned` 语义等价于 `validatePrimary(resolution) === undefined`）。

### P0-3 `gwm sweep scan` 每个 checkout 一次 `git log -1`（实测）

`packages/gwm/src/sweep-idle.ts:49-59`

```ts
const raw = sweepGit(worktree, ['log', '-1', '--format=%ct'], budget, true).trim();
```

唯一调用点 `sweep-scan.ts:253`（粗判，`checkDirty:false`）与 `sweep-worktree.ts:313`（worktree 策略）。本机 1009 个 checkout → 1009 次 spawn → 6.8 s，其中目录遍历 + 全部 FS 统计只占很小一部分。

**三条可选路线（可叠加）**：

1. **零 spawn 快路径**：committer time 可从 `.git` 直接推导——`HEAD`/`packed-refs` → OID → loose object（`objects/xx/yy`）zlib inflate 解析 `committer` 行；或读 `.git/logs/HEAD` 最后一行的 reflog 时间戳。探针实测 120 个仓库 8.7 ms（0.07 ms/个，25× 于 spawn）。**本机实测**：1009 个 checkout 用 FS 读 `.git` + `logs/HEAD` 共 **167 ms**，其中 731 个命中 reflog，278 个（多为无提交的 fixture）需回退。
2. **按仓库批量化**：同一仓库的 W 个 worktree 可从 `.git/worktrees/<n>/HEAD` 直接读 ref/OID，再对 primary 跑 1 次 `git log --no-walk --format=%ct <oid>...` 或 `git cat-file --batch`。典型布局（70 仓库 / 1000 checkout）可把 1009 次降到 ~70 次。
3. **有界并发**：探针实测 120 次探测串行 223 ms → 并发 16 的异步 `spawn` 108 ms（2.1×）；保留全同步代码的话，用 `worker_threads` 池（worker 内继续 `spawnSync`）改动最小。

**语义风险**：reflog 时间戳 = 最后一次 ref 更新（含 checkout/fetch），通常 ≥ committer time，方向是"判得更活跃"（fail-safe，不会误删），但会改变 `lastActivity` 的精确含义；`core.logAllRefUpdates=false` 或 reflog 缺失时必须回退。若要保持"严格等于 committer time"，就走路线 1 的 loose-object 解析（需处理 SHA-256 仓库、`packed-refs` 的 peeled 行、packfile 回退）。

## 4. P1 发现

### P1-1 启动期 eager import 整个 sweep 栈（实测）

`packages/gwm/src/cli.ts:21` 静态 import `sweep-commands.js`，`cli.ts:142` 无条件 `registerSweepCommands`。实测模块加载：`node` 基线 22 ms，`import('repo.js')` 41 ms，`import('sweep-commands.js')` 60 ms，CLI 全依赖图 ~70 ms。即 **~48 ms 是模块图**，其中 sweep 栈约 20~38 ms。

**建议**：`sweep` / `import` / `resolve` / `skill-install` 改为 action 内 `await import()`；`--help` 分支保留 eager 以维持帮助文本完整。收益 70 ms → ~40 ms，风险低（`sweep` 已有 `parseAsync`）。

### P1-2 `clean` 的逐候选复核把项目级不变量按候选重算（探针）

`packages/gwm/src/sweep-delete.ts:237-289` `recheck()` 对**每个候选**执行：`sweepIsIgnored`（1 spawn）+ `sweepHasTrackedContent`（1 spawn）+ `sweepContainsGitCheckout`（整棵树再走一遍）+ `sweepActivity(checkDirty:true)`（`git log` + filter 探测 + `git status` = 3 spawn）。探针实测：1 个候选 10 次 git，5 个候选 30 次（`5 + 5N`）。而 scan 侧已有批量版本 `sweepIgnoredSubset` / `sweepTrackedSubset`（`sweep-candidates.ts:278/318`，每项目仅 2 次）。

**建议**：复核按 `project.path` 分组——每项目 1 次 `sweepActivity(checkDirty:true)`、1 次批量 `check-ignore --stdin`、1 次批量 `ls-files`；`.git` 检测复用 scan 已完成的遍历结果（`containsGit` / `gitScanComplete` 随候选传递，仅在 stat 元组变化时重走）。收益：`5+5N` → `5+O(项目数)`，1500 候选约省 7000 次 spawn、树遍历 3 遍 → 1 遍。**风险**：必须保留"任一批量查询失败 → 全批 REVIEW"的 fail-closed 行为。

### P1-3 trash 清单 O(N²) 写 + 每条目 2 次全量哈希 + 32 MiB 上限（阅读 + 探针）

`packages/gwm/src/sweep-trash.ts:717-760` `addToTrashBatch`：每条目 `snapshotPayload`（全量 SHA-256）→ `writeManifest`（整份清单 `JSON.stringify(..., null, 2)` + fsync）→ rename → `verifyPayloadSnapshot`（第二次全量 SHA-256）→ `writeManifest`（再整份重写）。`nextTrashItemName`（`sweep-trash.ts:699-708`）对 `manifest.items` 线性查找，`writeManifest` 每次全量 `validateManifest`，于是 N 条目总写入/校验量 O(N²)。探针实测清单 ≈250 B/条目（5 条目 105 文件 → 26 KB），32 MiB 上限（`sweep-private.ts:21`）约合 13 万条目/批次，超过直接 `privateError` 中止整轮 clean。

**建议**：清单改 append-only（每条目一行 JSON）+ 收尾汇总；或把 `payloadSnapshot` 拆到 `<batch>/files/<name>.snapshot.json`；写入前只校验新增条目；rename 前后用 `(dev,ino,mtime,size)` 元组证明同一 inode，避免两次全量哈希。收益：clean 的 I/O 从 ~5× 数据量降到 1~2×，清单写入 O(N²) → O(N)。**风险**：涉及恢复可信链（`sourceDigest`、pending intent 语义），必须保持"备份产生前已有 durable intent"与 32 MiB 的 fail-closed 行为。

### P1-4 发现阶段未剪枝 `build` / `dist` / `target` 等重目录（探针 + 阅读）

`sweep-discovery.ts:28-72` 的内置排除只有 `.git`/`node_modules`/`.cache`/`.local`/`.config` 等，`NEVER_DESCEND`（`sweep-discovery.ts:93`）只有 4 项；`maxDepth` 默认 **16**（`sweep-config.ts:48`）。探针实测同样 5221 个目录：`node_modules`/`.cache` 命中剪枝 +0 ms，而 `build/` **+55 ms**（≈10.5 µs/目录），`target/`、`vendor/`、`out/`、`.next`、`.gradle`、`.m2` 同类。截断点还会跑 `mightContainRepository`（`sweep-discovery.ts:564-610`，opendir + 逐项 lstat + 再探一层），本机本次扫描产生 `depthTruncatedTotal: 43`。

**建议**：把 `ARTIFACT_REGISTRY` 里的重目录名加入发现层剪枝（保留 `prunedPaths` 诊断），并评估把 `maxDepth` 默认降到 8~10。收益：构建产物密集的机器可省数十万次 readdir/lstat。**风险**：会漏掉"产物目录里塞了真仓库"的异常布局，属行为变更，需要 golden 测试与 release note。

### P1-5 `sizeLimits` 同时充当准入闸门，大产物永远不可回收（阅读）

`sweep-scan.ts:550-573`：`sweepInspectArtifact` 的预算默认 50 000 条目 / 2000 ms（`sweep-config.ts:89-90`），预算耗尽 → `gitScanComplete=false` → `reject('unreadable')`。探针实测 6 万文件的 `node_modules` 判为 `REVIEW/unreadable`，且这遍 stat 走查仍花 ~215 ms。即"越大越该删"的候选恰好被判不可回收，同时白付一次 `du` 级遍历。

**建议**：把"体积测量预算"与"`.git` 结论可信度"解耦——体积允许 `complete:false` 报下界（字段已存在），`.git` 检测改为"预算内未发现 + clean 复核阶段完整确认"，并把 `sizeLimits` 默认提到与 `repositoryLimits` 同量级。**风险**：放宽 `.git` 判定会削弱"不删含 Git 仓库的产物"，必须保留复核阶段的完整 `sweepContainsGitCheckout`。

## 5. P2 发现

### P2-1 `status` 前置 filter 探测读的是全局 config（实测）

`packages/gwm/src/git-run.ts:66-77`：

```ts
if (args[0] === 'status') {
  const conversion = rawGit(
    primary,
    [...SAFE_GIT_CONFIG, 'config', '--get-regexp', '^(filter\\..*|core\\.attributesfile)$'],
    budget,
    true,
  );
  if (conversion.trim()) throw new InspectionError('git_filter_unverifiable');
}
```

没有 `--local`。实测仓库的 **local** config 里有 `filter.lfs.*`（`git lfs install` 的典型结果），于是该探测直接抛错 → `sweepActivity(checkDirty:true)` 返回 `idleDays:null` → 该项目的所有 dormant 判定退化为 `REVIEW/no_activity`。若用户把 lfs 装到 **global**（`git lfs install --global` 的默认行为），则**所有**仓库的 dirty 判定都会失效，sweep 静默变成 no-op。这既是每次 `status` 多 1 次 spawn 的成本，也是一个会让"整机回收"永久失效的地雷。

**建议**（已按此实现）：保留**全作用域**查询，但给这次子进程注入 `GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null`。这样仓库自带的 filter（含 `include.path` 与 `.git/config.worktree` 引入的）仍然命中并被拒绝，而用户级/系统级（`git lfs install` 的默认落点）的 filter 不再阻塞。

> 注意：**不要**改成 `config --local`。`include.*` 与 `extensions.worktreeConfig` 的 `.git/config.worktree` 都不在 local 作用域内，`--local` 会让不可信仓库绕过这道门禁、在扫描时执行自带命令（已实测复现）。

### P2-2 `repositoryHeadState` 的 per-ref spawn（阅读）

`repo.ts:567-580`：`HEAD^{commit}` 失败时（unborn / 悬空 HEAD），`for-each-ref` 列出全部 ref 后 `.some(ref => isResolvableStartPoint(dir, ref))` **每个 ref 一次 spawn**。正常情况第一次命中，但"所有 ref 都不是 commit"或悬空 HEAD + 大量 ref（实测某大仓有 31,877 个引用）会退化成数万次 spawn。

**建议**：改为一次 `git rev-list -1 --all`，或 `for-each-ref --format='%(objecttype) %(objectname)'` 本地过滤 `commit`。

### P2-3 restore / trash 的 fsync 粒度与重复全量哈希（阅读 + 探针）

- `sweep-restore.ts:927/934`：每个文件一次 `fsyncSync(file)` + 一次 `syncDirectory(dirname)`，10 万文件树 ≈ 20 万次 fsync。
- `sweep-restore.ts:1047/1142/1145` 与 `sweep-object-archive.ts:264-292`：一个产物在生命周期内被全量 SHA-256 读 ~5 遍（clean 2 遍 + purge/restore 3 遍）；worktree 回收还要 `git bundle create HEAD`（全可达历史）+ `fsck`。
- `sweep-worktree.ts:283` 每个 worktree 都跑一次 `git worktree list --porcelain`，且 `ls-files -v` 与 `ls-files --stage` 分成两次全量输出（可合并为一次 `ls-files -v --stage -z`），同一仓库 W 个 worktree 时该仓库总代价 O(W²)。

**建议**：digest 只在调用链上传一次；fsync 改为按目录批量（或对 `restore` 的显式交互路径提供 `--fast`，`--auto`/cron 保持严格）；`worktree list`/`remote get-url`/`transport override` 按 `repository.common` 在单次运行内缓存。**风险**：fsync 语义与崩溃一致性相关，任何放宽都必须在文档里显式披露。

### P2-4 若干内存侧二次方折叠（阅读）

`sweep-scan.ts:467-472`（`kept.some(parent => path.startsWith(...))`）、`sweep-candidates.ts:333-339`（每个 tracked 文件线性扫所有候选）、`sweep-commands.ts:743/759`（`pairs.find` / `removedRoots.some`）、`sweep-discovery.ts:312-336`（`register()` 里 `checkouts.some`）。量级 ms~几十 ms，在 1500 候选时可测。**建议**：按路径排序后单次前缀比较 / 用 `Map`/`Set`。风险低。

## 6. 落地顺序建议

| 步骤 | 内容                                                                                                                                              | 预期收益                                   | 风险                                                    | 验证                                                 |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ | ------------------------------------------------------- | ---------------------------------------------------- |
| 1    | 合并 `rev-parse` 为一次调用（`--is-inside-work-tree --absolute-git-dir --git-common-dir --show-toplevel`），并去掉 `validatePrimary` 里的重复探测 | 392 → ~135 spawn，`list` 820 → ~350 ms     | 极低                                                    | 现有 `repo.test.ts` / `cli-json.test.ts`             |
| 2    | 扫描 FS 化（P0-1）+ `path`/`status` 不再逐仓库 `validatePrimary`（P0-2）                                                                          | `list` → ~80 ms，`path`/`status` → ~120 ms | 中低（bare / `core.worktree` / include / gitfile 降级） | 新增 FS↔git 对拍测试 + `GWM_STRICT_GIT_PROBE=1` 双跑 |
| 3    | sweep activity 零 spawn 快路径 / 按仓库批量 / 有界并发（P0-3）                                                                                    | `sweep scan` 6.8 s → ~0.3–0.8 s            | 中（reflog 语义、budget 语义）                          | 1009 checkout 工作区前后对比 + 现有 `sweep.test.ts`  |
| 4    | `clean` 复核按项目分组（P1-2）                                                                                                                    | `5+5N` → `5+O(项目数)`                     | 中（fail-closed 语义）                                  | 现有 `sweep-*-safety.test.ts`                        |
| 5    | sweep 栈懒加载（P1-1）                                                                                                                            | 所有命令 −20~30 ms                         | 低                                                      | 手工核对 `--help` 文本                               |
| 6    | P1-3 / P1-4 / P1-5 / P2-* 按需                                                                                                                    | 大产物与大目录场景                         | 中                                                      | 各自 golden 测试                                     |

## 7. 不建议做

- **把 `spawnSync` 全面异步化**：FS 化之后核心命令不再需要 spawn，收益远小于改动面（`repo.ts` 全量 async）。
- **把 `*Sync` 文件系统调用异步化**：单次 readdir/lstat ≈10 µs，相对 spawn 的 2~7 ms 可忽略。
- **`readdirSync` → `withFileTypes` 省 stat**：实测两者都是 4.9 ms（143 目录 / 4298 entry），占 `list` 的 0.6%。
- **换掉 commander**：~3 ms，风险高。
- **为 packed object 手写 packfile 解析**：复杂度高；"loose 快路径 + reflog/commit-graph 回退 + 最后 spawn"已能覆盖绝大多数场景。
- **`restore-journal` 的 fsync**：记录量小且是崩溃一致性核心，不动。

## 8. 附：本次审查未覆盖

- `gwm update` / `gwm fetch` / `gwm status --refresh` 的网络路径（受远端延迟支配，与本地开销无关）。
- `gwm sweep clean` 的端到端删除耗时（会写盘，本审查未执行写操作）。
- `gwm import` 这类一次性命令。
- macOS / systemd / launchd 平台路径。

## 9. 复现命令

```bash
# 命令耗时基线（在 125 checkout 的 cloneDir 上）
/usr/bin/time -f "%e s" gwm --cwd <context> list --json
/usr/bin/time -f "%e s" gwm --cwd <context> path <owner/repo> --json
/usr/bin/time -f "%e s" gwm sweep scan --root <dir> --json

# git 调用计数（把 git 包一层记录 argv）
mkdir -p /tmp/gitshim
printf '#!/bin/bash\nprintf "%%s\\t%%s\\n" "$PWD" "$*" >> /tmp/git-calls.log\nexec /usr/bin/git "$@"\n' \
  > /tmp/gitshim/git && chmod +x /tmp/gitshim/git
PATH=/tmp/gitshim:$PATH gwm --cwd <context> list --json > /dev/null
cut -f2 /tmp/git-calls.log | awk '{print $1,$2}' | sort | uniq -c | sort -rn

# CPU 归因
node --cpu-prof --cpu-prof-dir=/tmp/prof <gwm dist>/cli.js --cwd <context> list --json > /dev/null
```

## 10. 已实现

| 提交                   | 内容                                                                                      | 收益（实测）                                                                                        |
| ---------------------- | ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `c080226`              | P0-1/P0-2：扫描 FS 化 + 去掉逐仓库 `validatePrimary`                                      | `list` 828→114ms、`path` 1005→130ms、`status` 999→132ms、`search` 975→111ms                         |
| `4a181d2`              | filter 探测修"装了 lfs 就永远不回收"（最终形态见第 11 节：全作用域 + 屏蔽 global/system） | 行为修复                                                                                            |
| `f6f5327`              | P0-3：sweep 活动时间改读 reflog（零子进程）                                               | `sweep scan` 8.2s→5.6s，子进程 1136→318（剩余为 `.scratch` 里的假 gitdir）；400 个仓库 1897ms→116ms |
| `56af2ac`              | `clean` 复核按项目分组                                                                    | `clean --yes`（20 候选）348ms→130ms，子进程 84→8                                                    |
| `48895a6` → 复核后修正 | sweep 发现阶段剪枝**工具链缓存**（`.gradle`/`.m2`/`.next`/`Pods`/`__pycache__` 等）       | 家目录型 fixture `sweep scan` 123ms→109ms；不含 `build`/`vendor`/`target`（原因见第 13 节）         |
| `3ef7a90`              | 一次 `rev-list -1 --all` 判定仓库是否有提交                                               | 消除悬空 HEAD 场景下 O(refs) 次子进程                                                               |

### P0-1 + P0-2（扫描 FS 化）

### 变更

- 新增 `packages/gwm/src/git-layout.ts`：纯文件系统的 Git 布局探测。
  - 从 `.git` 形态（目录 / gitfile）、`commondir`、仓库自己的 `config` 推导 `gitDir` / `commonDir` / `bare` / `primary` / `remote.origin.url`。
  - 只在能证明时给结论；`include`/`includeIf`、`core.worktree`、`extensions.worktreeConfig`、损坏或缺失目标的 gitfile、缺失 `commondir`、空 `.git` 目录、注入的 `GIT_*` 重定向环境变量一律返回 `unknown`，由调用方回退到 `git`。
- `packages/gwm/src/repo.ts`：
  - `scanCheckouts` 每目录一次 `inspectGitLayout`，替代 3 次 `rev-parse` + 每 primary 1 次 `git config`。
  - `remoteOriginUrl` / `isPrimaryGitWorkTree` 改为 FS 优先、`unknown` 回退（回退实现与旧代码逐字一致）。
  - `repoLocalPlacement` 改用 `isPrimaryCheckout`（`existsSync` + FS 判定 + origin 比对），不再对每个已声明仓库跑 `validatePrimary`（6 次子进程）。
- 新增 `packages/gwm/src/__tests__/git-layout.test.ts`（15 个用例）：真实仓库 primary/worktree 与 git 对拍、bare 经 gitfile、相对 gitfile、空 `.git`、损坏 gitfile、`include`、`core.worktree`、`extensions.worktreeConfig`、`commondir` 缺失、多值/带引号/带注释的 config、`GIT_DIR` 注入。

### 实测对比（同一工作区，125 个 checkout）

| 命令                                | v0.2.3  | 本分支     | git 子进程 |
| ----------------------------------- | ------- | ---------- | ---------- |
| `gwm list --json`                   | 828 ms  | **114 ms** | 395 → 4    |
| `gwm path <repo>`                   | 1005 ms | **130 ms** | 491 → 12   |
| `gwm status <repo>`                 | 999 ms  | **132 ms** | 491 → 12   |
| `gwm search <query>`                | 975 ms  | **111 ms** | 479 → 4    |
| `gwm list --json`（400 个合成仓库） | 3426 ms | **120 ms** | —          |

剩余调用是：目标仓库自己的状态查询（`status`/`path` 必然要跑），以及 1 个带 `extensions.worktreeConfig = true` 的仓库按设计回退（4 次）。125 个 checkout 里 124 个完全零子进程。

### 后续两项的细节

**filter 探测（`4a181d2`）**：`git-run.ts` 的 `config --get-regexp` 补 `--local`。
system/global 的 `filter.*` 属于用户自己的配置（`git lfs install` 默认写 system），
不再触发 `git_filter_unverifiable`；仓库自带 filter 仍然被拒绝。

**sweep 活动时间（`f6f5327`）**：第四个信号从 `git log -1 --format=%ct` 改为读
`.git/logs/HEAD` 最后一行的 reflog 时间戳（尾部 8 KiB，零子进程）。reflog 缺失、
被禁用或 detached HEAD 时按 HEAD 形态判断：ref 不存在且没有 packed-refs 视为
unborn 返回 0，其余回退到 `git log`。语义方向是判得更活跃（fail-safe）。

**clean 复核（`56af2ac`）**：`planProjectRecheck` 按项目预计算批量 `check-ignore`、
批量 `ls-files`（256 条分块）与一次 `sweepActivity`；`recheck` 保持原有检查顺序与
拒绝理由，批量查询失败整批按旧语义拒绝。

### 等价性验证

- 上述 5 条命令（含 `config list`）的 `--json` 输出与 v0.2.3 **逐字节一致**。
- `pnpm check` 通过：lint + format:check + typecheck + 27 个测试文件 / 678 个用例（含新增 15 个）。
- sweep 的三个改动（`4a181d2`/`f6f5327`/`56af2ac`）输出与旧实现一致：`sweep scan --json` 除 `scannedAt` 外逐字节相同；`clean` 的 20 个候选处置相同。

## 11. 独立复核（subagent）与修复

实现完成后用两个独立 subagent 做只读复核（一个看核心扫描，一个看 sweep），并做了旧版 v0.2.3 与新版的差分验证。复核发现了 3 个真问题，均已修复。

### 修复项

| 严重度 | 问题                                                                                                                                                                         | 修复                                                                                                                      |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| P0     | `config --local` 看不到 `include.path` 与 `.git/config.worktree` 引入的 filter，不可信仓库可借此让 `git status` 执行自带命令                                                 | 改回**全作用域**查询，并给该子进程注入 `GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null`（`4a181d2` → `a55089e`） |
| P1     | config 解析对 `[remote "origin"] # note`、老式 `[remote.origin]`、续行、未知转义给出"确定没有 origin"的错结论，导致 `cloned=false`、`get/update` 报 LAYOUT_INVALID           | 支持前两种写法，其余一律 `unknown` 回退 git；`core.bare` 接受非零整数；HEAD 内容与 refs 存储（含 reftable）显式校验       |
| P1     | linked worktree 的 refs 在 common 目录，worktree 自己的 gitdir 里找不到 refs → reflog 缺失时被误判 unborn，丢掉 commit 时间信号（唯一能捕捉"commit 不改 index mtime"的信号） | 先读 `commondir` 再查 refs；reftable 无法证明时回退 git                                                                   |
| P2     | reflog 尾部 8 KiB 窗口截断超长行时会把消息里的数字当时间戳（判更旧）                                                                                                         | 严格校验 OID / 秒数 / 时区，不满足即回退                                                                                  |
| P2     | `clean` 的项目级 idle 快照提前到本轮所有删除之前，TOCTOU 窗口变大                                                                                                            | 每个候选动手前用零子进程的 gitdir 时间戳复核一次                                                                          |
| P2     | `sweepTrackedSubset` 的归属命中第一个候选就 `break`，嵌套候选的父目录会丢 tracked 标记                                                                                       | 标记所有包含该文件的候选                                                                                                  |
| P3     | `.git/logs/HEAD` 被换成 FIFO 时 `openSync` 永久阻塞（cron 会挂死）                                                                                                           | `O_NONBLOCK` + `fstatSync().isFile()` 校验                                                                                |
| P3     | 项目级共享预算可能让大项目永久不可回收；批量失败会把整个项目连带拒绝                                                                                                         | 每块独立预算；按路径记录拒绝理由                                                                                          |

### 复核后确认无问题的部分

- 活动时间方向：`gc` / `reflog expire` 把 `logs/HEAD` 截断 → 解析失败 → 正确回退 `git log`；未来时间戳仍能触发 `clock_invalid`；tarball / `cp -a` 保留 mtime 与 reflog 文本时新旧结论一致。
- `sweepIgnoredSubset` 与 `sweepIsIgnored` 在 11 组特殊路径（`*`、`:`、空格、换行、前缀）上逐路径等价；分块 256 无漏配。
- primary / linked worktree / bare 经 gitfile / submodule / grouped `@main` / `.git` symlink / gitfile 相对路径 / `GIT_*` 注入等形态与 git 对拍一致。

### 差分验证（旧版 v0.2.3 vs 本分支）

- CLI：96 条命令（`list`、`config list/show-chain/validate`、17 个仓库 × `path`/`status`/`doctor`/`worktree list`、6 个 `search` 查询、3 个错误场景、worktree 选择器、grouped 布局、特殊仓库形态）输出**逐字节一致**。
- `sweep scan`：4 个 fixture（100 个已提交仓库、20 个候选、特殊形态、grouped）在屏蔽 system config 后输出**完全一致**；不屏蔽时唯一的差异是 `4a181d2` 修掉的 filter bug（旧版把 dormant 项目全判成"读不到 status"）。

### 需要在发布说明里写明的行为变化

- `lastActivity` 的第四个信号从"最后一次 commit 时间"变成"最后一次 ref 更新（reflog 时间）"：`git checkout` / `reset` / `pull` 之后 `lastActivity` 会更接近"现在"，方向是判得更活跃（更保守）。
- 父仓库内部残留的空 `.git` 目录不再被当成独立仓库（旧实现会把父仓库的身份错记到子目录上）。
- `remote.origin.url` 只读仓库自己的 config，不再读 global/system 作用域。

## 12. 第二轮优化（启动与 sweep 深水区）

| 提交      | 内容                              | 收益                                                             |
| --------- | --------------------------------- | ---------------------------------------------------------------- |
| `96ea6be` | `sweep` 命令树按需加载            | `--version` 70→56ms、`list` 114→99ms、`path` 130→115ms           |
| `5c73d7f` | 体积预算不再兼作大产物准入闸门    | 超过 `sizeLimits` 的产物不再永远 `unreadable`；体积按下界报告    |
| `2f8d76d` | 去掉回收/恢复路径上的重复全量校验 | trash 每条目少一遍全树 SHA-256；restore 每个文件少一次目录 fsync |

### 仍未做：trash 清单的 O(N²) 写入（设计稿）

**现状**：`addToTrashBatch` 每条目写两次全量清单（pending / stored），每次 `JSON.stringify` + fsync，`writeManifest` 内部还要读回旧清单并各自全量校验。N 个条目 ≈ 4N 次全量校验、2N 次全量写，字节数随 N² 增长（250 B/条目）。

**设计（append-only）**：

1. 批次目录下新增 `items/`，每个条目一个 `<name>.json`（与 payload 同名），写入即 fsync；`manifest.json` 只在批次收尾写一次（条目名列表 + 汇总摘要）。
2. 恢复路径：优先读 `manifest.json`；缺失（崩溃在收尾前）时枚举 `items/*.json` 并用 `pending` intent 重建，缺 `stored` 标记的条目按 pending 处理——与现有 intent 语义一致。
3. `validateManifest` 保留在**读取**路径（恢复时全量校验一次）；写入路径只校验新增条目。
4. 32 MiB 上限从"整份清单"移到"单条目文件"，不再限制批次条目数。

**风险**：触及恢复可信链（`sourceDigest`、pending intent、purge 过期判定）。落地前需要 crash-recovery 测试矩阵（现有 `sweep-trash-safety` / `sweep-restore-safety` 是基础），并保证"备份产生前已有 durable intent"这条不变量不变。

**2026-11-28 尝试记录（已回滚）**：日志版实现（`appendPrivateJsonLine` + `foldBatchLog` + 清单只留表头）编译通过，但 `sweep-trash-safety.test.ts` 里有 4 个故障注入用例把"durable intent 写在哪"写死了：

- `persists pending before real rename…` 在 `renameSync` 钩子里读 `.gwm-batch.json` 断言 `items[0].status === 'pending'`；
- `keeps readable pending … post-rename manifest ENOSPC` / `… directory fsync fails` 把故障注入点放在清单的 `writeSync`/`renameSync`/`fsyncSync` 上。

换成 append-only 日志后，这些注入点整体位移，需要按新协议重新推导一遍故障矩阵（每一步崩溃后的可恢复状态），不是机械改断言。因为这是无人值守删除的安全网，**先回滚、不改协议**。

**若要继续**，建议：

1. 先补"每个 fs 步骤崩溃后的可恢复状态"矩阵（写日志 → rename → 校验 → 写 stored → 删 intent），再改实现；
2. 或者接受 O(N²)，但给批次设上限（例如每 200 条滚动一个新批次），把 N² 压到常数级——不改协议，只需在 `createTrashBatchSet` 里加滚动逻辑。
3. 数据量参考：250 B/条目，N 条目的写入总量约 `500·N²` 字节 —— N=100 约 5 MB（可忽略），N=1000 约 500 MB，N=5000 约 12.5 GB。

## 13. 第三轮：独立复核（第二轮改动）与修复

第二轮改动又用两个 subagent 做只读复核。核心发现：**发现阶段的剪枝会静默漏掉仓库**，以及**懒加载改变了 `help`/拼写建议的行为**。两处都已修。

### 修复项

| 严重度 | 问题                                                                                                                       | 修复                                                                                                                                                                                                  |
| ------ | -------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1     | `96ea6be` 懒加载：`gwm help sweep` 打印成顶层帮助且输出流从 stdout 变成 stderr；`gwm swee` 的 `(Did you mean sweep?)` 消失 | `help` 与"不在已知命令表里"的名字都加载完整命令树（`a4daed4`）。29 种调用形态与旧版逐字节一致                                                                                                         |
| P1     | `48895a6` 歧义名剪枝：`build/<repo>`、`vendor/<lib>/<sub>`、`target/<repo>` 等嵌套仓库被静默漏掉，报告仍称 `complete`      | **彻底移除歧义名剪枝**。只剪工具链缓存（`.gradle`/`.m2`/`.next`/`Pods`/`__pycache__` 等），`build`/`dist`/`out`/`obj`/`target`/`vendor`/`coverage` 一律不剪。要缩小范围请用配置 `exclude`（显式可见） |
| P2     | 歧义名下的 bare 仓库诊断消失                                                                                               | 同上，随歧义名剪枝一起移除；`bareRepositories` 恢复                                                                                                                                                   |
| P2     | 浅探用 `readdirSync` 全量列举，比 `lstatSync` 慢 65×；"歧义名目录本身是 checkout"时反而慢 60%                              | 同上，浅探整体移除                                                                                                                                                                                    |
| P3     | `KNOWN_COMMANDS` 是注册表硬编码副本，无测试绑定                                                                            | 导出 `createProgram`/`KNOWN_COMMANDS`，新增用例断言两者严格相等                                                                                                                                       |

### 为什么最终不剪 `build` / `vendor`

它们是真实存在的仓库容器布局（`vendor/<lib>/<sub>` 正是 `checkoutDepth` 与 `depthTruncated` 存在的理由）。硬剪枝的代价是"报告宣称 complete 但少扫了东西"，这比多花几十毫秒更糟。最终选择：只剪**不可能承载仓库**的工具链缓存，其余交给配置 `exclude`。

### 复核确认无问题的部分

- 懒加载：`gwm`/`--help`/`--version`/`help *`/拼写错误/`path sweep`/`--cwd sweep`/`--cwd=sweep`/`-V sweep`/`-- sweep` 等 39 种形态 exit+stdout+stderr 全等价。
- `rev-list -1 --all`：13 种 ref 布局（空仓库、只有 annotated tag、blob-only、tree-only、tag→blob、损坏 ref、detached、`refs/bisect`、`refs/replace`、shallow、1000 refs）下 `status`/`doctor`/`path` 的 `head`/`unborn`/`empty`/`issues` 与旧版一致。
- 剪枝后：linked worktree 名 `dist`、大小写变体、符号链接、`node_modules` 内同名目录均与旧版一致。

### 已知未修（记录）

- 单个损坏 ref 会让 `rev-list -1 --all` 返回 128 并回退到逐 ref 探测（行为与旧版一致，但优化失效）。Gerrit 的 `refs/merge-requests/*` 死 ref 是最常见诱因。
- `rev-list` 回退路径、blob/tree-only ref、`refs/replace` 仍无用例。

## 14. 第四轮：复核第二轮 sweep 改动与修复

### 修复项

| 严重度 | 问题                                                                                                                                                                                                                                                                   | 修复                                                                                                                                                                              |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1     | `2f8d76d` trash 部分：用"rename 前后根目录 `(dev,ino,size,mtime)` 不变"省掉整树校验，而根元组**不能**证明树未变。实测快照窗口内原地改写深层文件（大小不变），根元组逐字段相同、整树摘要已变；改动后坏备份被记成 `stored`、本轮继续删除，事后 restore 与 purge 双双拒绝 | **回滚该优化**，恢复无条件 `verifyPayloadSnapshot`，并把"根元组 ≠ 树未变"写进注释。新增用例：快照期间改写深层文件必须拒绝、条目留在 `pending`                                     |
| P2     | `5c73d7f`：`sweepContainsGitCheckout` 只认 `.git` 条目，抓不到 bare 仓库（`dist/vendor/repo.git` 只有 `HEAD`+`objects/`+`refs/`），而该改动把缺口从"小产物"扩大到"所有大产物"                                                                                          | 新增 `sweepLooksBare`（名字以 `.git` 结尾 + `HEAD` 是文件 + `objects/` 是目录），`sweepInspectArtifact` 与 `sweepContainsGitCheckout` 都接入                                      |
| P2     | 两遍遍历：体积预算耗尽后另起一次只查 `.git` 的遍历，预算单位与归属都错位（`maxEntries` 实际计目录、单产物可占 60 s、预算不足时白付一遍仍 `unreadable`）                                                                                                                | 改为**一次遍历、两个预算**：体积预算耗尽只冻结计数，遍历继续到 `repositoryLimits`；`.git` 预算按目录计（与 `sweepContainsGitCheckout` 一致），超时/超量才 `gitScanComplete=false` |
| P3     | `sizeLimits` 的文档与实际行为相反                                                                                                                                                                                                                                      | 重写注释，说明两个预算的分工与"调大 `sizeLimits` 可回收超大产物"的代价                                                                                                            |
| P3     | `sweep trash list --json` 把下界体积当精确值                                                                                                                                                                                                                           | `TrashBatchItem` 增加 `sizeComplete`，JSON 增加 `bytesComplete`                                                                                                                   |
| P3     | restore 去掉逐文件目录 fsync 后的崩溃语义未文档化                                                                                                                                                                                                                      | 注释补"多复制、不会多丢"                                                                                                                                                          |

### 大产物回收的代价（如实记录）

单遍遍历后，超大产物会走完整棵树来证明 `.git` 结论：

| fixture                    | v0.2.3                                  | 现在                                   |
| -------------------------- | --------------------------------------- | -------------------------------------- |
| 500k 条目 / 2 GB 的 `dist` | 860 ms，判 `unreadable`（永远不可回收） | 2241 ms，判 `REMOVABLE`（2.0 GB 下界） |

即：**scan 在超大产物上变慢约 2.6×，换来这些产物第一次变得可回收**。想避免这笔开销就把 `sizeLimits` 保持默认（届时又回到"大产物不可回收"）。cron 每晚一次，2 s 量级可以接受。

### 复核确认无问题

- `5c73d7f` 的三类失败模式仍 fail-closed（不可读子目录 / 非 UTF-8 名字 / 预算耗尽 → `unreadable`）。
- `sizeComplete: false` 不影响 `recheck` / `restore` / `purge`（它们分别用 stat 元组与 `payloadSnapshot`）。
- restore 末尾逆序目录 fsync 覆盖每个被写文件的父目录（strace 验证），含嵌套空目录与 symlink。
- 失败路径（`moveEntry` 抛错 / `fsyncPrivateDirectory` 抛错）语义不变，3 个故障注入用例全绿。
