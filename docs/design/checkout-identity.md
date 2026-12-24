# checkout 身份元数据与 detached worktree 回收

## 背景

`gwm get` 创建 branch / slot worktree 时写两份身份凭据：

- `<git-common-dir>/gwm/checkouts/<sha256(canonicalPath)>.json`：记录 `path`、`kind`（`branch` / `slot`）、
  `name`（原始分支名或 slot 名）、`gitDir`、`token`。
- `<git-dir>/gwm-checkout-id`：`token` 明文，用来证明这份元数据确实由本站 checkout 的创建流程写出。

两份凭据合起来回答"这个目录是谁"，避免按目录名猜类型后接管别的 checkout。历史遗留的无元数据 checkout
只在能自证的情况下放行（`legacy` 编码下名以 `@` 开头的 branch），其余一律 `PATH_COLLISION`。

## 问题

1. **detached 后不可删**：identity 校验对 `kind: "branch"` 强制
   `git symbolic-ref --short HEAD === name`。branch worktree 被 detach（`git checkout --detach`、
   工具链切到游离提交）后选择器与不变量冲突，`worktree remove --worktree <branch>` 报
   `BRANCH_MISMATCH`，`DETACHED_HEAD_UNPROTECTED` 保护永远不可达。
2. **list 给出不可用身份**：列表对 detached 的 branch worktree 回落到字面量 `HEAD`，但
   `--worktree HEAD` 会被解析成 `<repoRoot>@HEAD` 并报 `WORKTREE_MISSING`。
3. **元数据无回收路径**：绕开 gwm 手工 `git worktree remove --force` 后，Git 注册表里查不到该目录，
   `prune` 只遍历仍注册且 prunable 的条目，孤儿 JSON 永久残留；下次在同一路径重建 checkout 时会被
   旧元数据当成碰撞。

## 契约

### 1. HEAD 比对策略

身份校验把「这棵树是谁」（元数据）与「它现在停在哪个分支」（HEAD）分开：
`assertCheckoutIdentity(primary, path, kind, name, encoding, { head })`，
`head` 取 `exact`（默认）/ `allow-detached` / `allow-any`。

| 调用方 | 策略 | `branch` 型的行为 |
| --- | --- | --- |
| get / update / status / doctor | `exact` | 必须停在 `name` 分支，否则 `BRANCH_MISMATCH` |
| remove 的 `--worktree <branch>` | `allow-detached` | 额外放行 detached HEAD；另一个真实分支仍 `BRANCH_MISMATCH` |
| remove 的路径寻址（`<dir>` / `--path`） | `allow-any` | 不比对 HEAD，只看元数据 |

`slot` 型任何策略下都不比对 symbolic-ref（既有语义不变）。无论哪种策略，
`gitDir`、creation token、`kind`、`name` 都必须与元数据一致，不一致仍是 `PATH_COLLISION`。
`status` / `doctor` 保持 `exact`，所以 detached 的 branch worktree 仍被诊断为
`BRANCH_MISMATCH` —— 诊断结论和「是否允许清理」是两件事。

### 2. remove 的三个互斥选择器

```bash
gwm worktree remove <repo-ref> <dir> [--force]            # 与 git worktree remove <path> 一致
gwm worktree remove <repo-ref> --path <dir> [--force]     # 等价写法，便于脚本
gwm worktree remove <repo-ref> --worktree <branch> [--force]
gwm worktree remove <repo-ref> --slot <name> [--force]
```

- 路径寻址：先确认目录是注册 worktree，再读身份元数据判定 `kind`/`name`，以 `allow-any` 校验。
  删除对象是目录本身，因此目录停在 detached、甚至被切到另一个真实分支都能删；
  目录未注册、无元数据、元数据无法验证（含 token/gitDir 不符）都是 `PATH_COLLISION`；
  路径指向 primary 本身则报 `INVALID_ARGUMENT`（primary 不是可删除的 worktree）。
- 名字寻址：走原有路径推导 + `assertExistingCheckout`，HEAD 策略为 `allow-detached`；
  目录挂在另一个真实分支上属于身份错位，`--force` 也不放行，需改用路径寻址。
- 位置参数 `<dir>` 与 `--path` 同时给出返回 `INVALID_ARGUMENT`；路径与 `--worktree`/`--slot`
  同时给出也返回 `INVALID_ARGUMENT`。
- `HEAD` 不是合法选择器：`--worktree HEAD` 等字面量返回 `INVALID_ARGUMENT`。

删除顺序对所有选择器一致：注册校验 → 身份校验 → `DETACHED_HEAD_UNPROTECTED`
（detached 且不被其他 ref 包含，仅 `--force` 放行）→ `WORKTREE_DIRTY`（仅 `--force` 放行）→
`git worktree remove` → 删除身份元数据。命名分支 ref 永远保留。

### 3. list 显式标记 detached

`worktree list` 对 HEAD 游离的条目继续输出 `branch: "HEAD"`，并新增 `detached: true`。
列表本身仍是只读诊断；删除入口是按路径或按名字，不是把 `HEAD` 当分支名。

### 4. 孤儿身份元数据

`prune` 每次都扫描 `<git-common-dir>/gwm/checkouts/*.json`，与当前注册 worktree 比对：

- `path` 已不在注册表 → `reason: "unregistered"`；
- JSON 无法解析 → `reason: "unreadable"`。

结果放 `orphanIdentities`（含 `file`、`path`、`kind`、`name`、`reason`）。默认只报告，
`purgedOrphans: false`；显式 `--purge-orphans` 才删除元数据文件并把 `purgedOrphans` 置为 `true`。
`--purge-orphans` 与 `--dry-run` 互斥（`INVALID_ARGUMENT`），避免"预览却删了"。
`--force` 与孤儿清理无关：它只放宽 stale detached 注册条目的清理。

`doctor` 在同一判定下追加 `WORKTREE_UNREGISTERED` 建议，携带
`argv: ["gwm", "worktree", "prune", "--purge-orphans"]` 与 `requiresConfirmation: true`；
建议不是授权，删除仍需用户确认后执行。

## 测试

- `repo.test.ts`：branch worktree detach 后按名字删除成功且元数据清空；`--worktree HEAD`
  为 `INVALID_ARGUMENT`；切到另一个真实分支时名字入口报 `BRANCH_MISMATCH`（force 也不放行）、
  路径入口可删且两个分支 ref 都保留；detached 游离提交仍 `DETACHED_HEAD_UNPROTECTED`；
  路径寻址拒绝未注册目录与无元数据 checkout；孤儿元数据 dry-run/默认只报告、
  `--purge-orphans` 才删除；slot 切分支仍可删、在册元数据不被孤儿清理误删。
- `cli-json.test.ts`：`worktree remove <repo-ref> <dir>` 位置参数端到端可删。
- `standard-grouped-layout.test.ts`：branch worktree 切到其他分支的状态诊断保持
  `BRANCH_MISMATCH`。
- `repo.test.ts` 既有 detached slot 用例：无 ref 保护的 detached slot 仍需 `--force`。