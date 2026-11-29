# Security Policy

## 报告问题

**不要**用公开 issue 报告安全问题。请通过 GitHub 的
[私密漏洞报告](https://github.com/yinhangfeng/gwm/security/advisories/new) 提交，或在必要时直接联系维护者。

请尽量包含：受影响的版本、复现步骤、实际影响，以及你建议的修复方向。我们会在确认后同步修复版本。

## 安全边界

gwm 会**删除文件**，因此这些行为属于设计层面的安全契约，任何绕过都应视为漏洞：

- `gwm sweep clean` 默认 dry-run，真实删除必须显式 `--yes`；删除前在锁内重新完整扫描并复核每个候选的
  `dev`/`ino`/`size`/`mtime`/`ctime`，任一变化即跳过。
- 删除的产物与 worktree 进入回收站（按批次），`trash restore` 可整批回退，目标已存在时不覆盖。
- 整棵 worktree 回收需要 `worktrees.enabled: true` 显式授权，并逐项校验干净、非 detached、未 lock、
  无嵌套 worktree、无 submodule、未跨挂载点、闲置达标、本地 HEAD 已被远端包含。
- `remove` / `prune` 不会用递归删除兜底；无其他 ref 保护的 detached HEAD 默认 `DETACHED_HEAD_UNPROTECTED` 拒绝。
- 配置写入先完整校验再持锁原子写入；遇到 symlink 配置直接拒绝（`CONFIG_INVALID`）。

细节见 [回收站恢复协议](docs/design/restore-protocol.md) 与 [sweep 设计](docs/design/sweep.md)。

## 支持范围

只对最新发布版本接受安全修复。gwm 不做网络服务，攻击面集中在本地文件系统与 Git 子进程调用。
