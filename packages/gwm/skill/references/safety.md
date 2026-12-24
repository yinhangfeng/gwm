# gwm 安全与恢复

## 先检查，后授权

```bash
gwm status <repo-ref> --slot <name> --json
gwm doctor <repo-ref> --slot <name> --json
gwm worktree list <repo-ref> --json
```

定位返回路径并检查实际分支、布局、注册、dirty、提交与身份。doctor 只建议、不执行；读取 JSON recommendations 的 `argv/destructive/requiresConfirmation`，危险建议先说明具体损失并获得用户批准，不能照单自动运行。缺失 slot 可用查询 `--branch` 说明待创建目标；已存在 slot 仍报告实际分支，不隐式切换。

## force 的边界

- update 默认保护 dirty/ahead/diverged（`WORKTREE_DIRTY` / `UPDATE_NOT_FAST_FORWARD`）；确认可丢弃 tracked 改动及本地提交后，`--force` 才 reset --hard 到目标。update 优先当前 upstream，否则 origin/branch，按目标刷新，再只做 fast-forward。
- switch 默认拒绝 dirty。用户授权 `--force` 后只丢弃 tracked 改动再切换；未跟踪和 ignored 文件保留，不运行 clean；目标路径冲突仍失败，冲突预检在丢弃 tracked 前进行。
- remove --force 与切换不同：删除整个目标 worktree，可能连其中未跟踪/ignored 文件一起丢失。先保存所有需保留文件及提交再确认删除。

```bash
gwm switch <repo-ref> --slot <name> --branch <target> --json
```

switch `--from` 新建目标分支，先校验目标语法、ref 命名空间、来源及文件冲突，再丢弃 tracked；目标已存在拒绝。不带 --from 优先复用本地分支，无需远端；缺失时 fetch 精确 refs/heads，不接受同名 tag 或陈旧 remote-tracking ref。分支占用 `BRANCH_ALREADY_CHECKED_OUT`：检查 `details.holder/heldBy/prunable`，由用户决定释放或新分支；prunable 也要先走下方预览，不直接手动 Git prune。

## 身份与编码碰撞

primary 必须是匹配 origin 的精确 Git 根且 Git dir 等于 common dir，拒绝 linked 或祖先 clone 子目录；linked checkout 必须属于同一 Git common directory 且有正确 worktree 注册。创建时在 common Git directory 的 gwm/checkouts 记录原始 name、branch/slot kind、Git dir 和 token；checkout Git dir 的 token 同时校验，防止旧元数据接管替代目录。

legacy 默认斜杠转 __，feat/a 与 feat__a、branch/slot 命名空间可能相撞。`PATH_COLLISION`、`BRANCH_MISMATCH`、`WORKTREE_UNREGISTERED`、`LAYOUT_INVALID` 时保持现场，展示 path/status/doctor 证据，用户选择新名称/配置或手动恢复。无元数据旧 branch 仅在真实分支及类型可验证时复用；**无记录 slot 在两种编码下都拒绝**，不根据目录猜测接管。escaped 是可配置的无碰撞编码，不自动迁移旧目录/记录。请加载 config 主题预览设置。

## 操作锁

仓库锁覆盖预检与执行，按规范目标和真实 Git common directory 标识；配置按配置文件持锁。锁位于 OS 账号的真实 physical-home 下、按 hostname 隔离的私有目录，不受进程 HOME/TMPDIR 切换影响。碰到 `RESOURCE_BUSY` 检查 `details.lock/key` 和持有者，由用户手动确认恢复：不自动抢占未知或失效锁，也不递归删锁目录。

锁只协调同版本/新版本 cooperating gwm；旧 temp 锁版本不共享命名空间，升级前结束旧进程。普通 Git/编辑器不受 gwm 锁管辖；Git 原子操作与同步校验仍必要。进程突然终止可能留下锁；创建/记录身份中断可能留下无法验证 checkout，均保留现场供人工恢复。

## 删除与 prune

先确认 checkout 目标与用户保存状态：

```bash
gwm worktree remove <repo-ref> --worktree <branch> --json
gwm worktree remove <repo-ref> --slot <name> --json
gwm worktree remove <repo-ref> <dir> --json
gwm worktree prune <repo-ref> --dry-run --json
gwm worktree prune <repo-ref> --purge-orphans --json
```

remove 只用 Git worktree remove，不在失败后递归删除兜底，不移除命名分支 ref，成功 `removed:true, pruned:false`。选择器分两类：位置参数 `<dir>` / `--path <dir>` 按路径删（语义同 `git worktree remove <path>`，只认身份元数据，不看 HEAD 停在哪个分支）；`--worktree <branch>` / `--slot <name>` 按名字删（允许 detached，目录挂在另一个真实分支上仍 `BRANCH_MISMATCH`，force 不放行）。路径未注册、无元数据或元数据不可验证一律 `PATH_COLLISION`；路径指向 primary 报 `INVALID_ARGUMENT`。已验证 slot 的 detached HEAD 若无其他 ref 保护返回 `DETACHED_HEAD_UNPROTECTED`；只有明确允许丢弃孤立提交才 --force。force 是数据丢失授权，不是身份错位授权。

prune dry-run 返回 candidates（path/head/branch/protected）且 `pruned:false`。检查每个候选，尤其 `protected:false` 的 detached HEAD。执行默认拒绝未保护 detached；用户确认孤立提交可丢弃后才 `--force`。正常执行 `pruned:true` 表示运行过 prune，不保证候选非空。保留命名 branch refs，不自动清理用户文件。

prune 还返回 `orphanIdentities`：`git worktree list` 已查不到、但 `.git/gwm/checkouts/*.json` 仍残留的身份元数据（例如绕开 gwm 手工 `git worktree remove --force` 后的残留）。dry-run 与默认执行都只报告，`purgedOrphans:false`；确认候选后 `--purge-orphans` 才删除文件，且与 `--dry-run` 互斥。doctor 发现孤儿时追加 `WORKTREE_UNREGISTERED` 建议，`requiresConfirmation:true`。

## 错误诊断

`GIT_FAILED` / 配置错误读取结构化 details 中原退出码和诊断，不按文本猜认证/权限类别。`EMPTY_REPOSITORY` 将 primary 交给用户创建初始提交；`BRANCH_ALREADY_EXISTS` 重新进入去掉 --from；`BRANCH_NOT_FOUND` 确认 start point（必要时经批准 fetch）。异常目标保留原状，不自动覆盖、迁移或造提交。
