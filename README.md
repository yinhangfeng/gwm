# gwm

**Git Workspace Manager** — 把散落各处的 Git 仓库收进一个可预测的结构，并按需派生 worktree 给分支或任务用。

[English](README.en.md)

```bash
npm i -g @vuact/gwm

gwm get acme/web --json                       # 定位或 clone，返回 primary
gwm get acme/web --worktree feat/login        # 为分支开一个 worktree
gwm status acme/web --worktree feat/login     # 看它现在在哪个分支、落后多少
```

## 它解决什么问题

同时维护多个仓库和多个分支时，麻烦的从来不是 `git clone`，而是**下次还要找得到**：

- 这个模块的代码在哪个仓库、哪个分支？
- 上次 clone 的那份在哪，为什么又 clone 了一份？
- 开个任务分支，怎么不打断当前工作目录？
- 一堆闲置的 worktree 和 `node_modules`，哪些能删？

gwm 用 `host/owner/repo` 的固定布局管理仓库（默认 `~/.gwm/repos`），默认给你一个普通 Git primary 作为开发入口，需要隔离时用 branch worktree 或可切换分支的 slot worktree。所有 AI 常用命令都有稳定的 `--json` envelope 与错误码，便于 Agent 驱动。

## 主要能力

| 能力           | 命令                                      | 说明                                                          |
| -------------- | ----------------------------------------- | ------------------------------------------------------------- |
| 定位与获取     | `gwm get` / `path` / `search` / `resolve` | 支持 URL、`group/repo`、`host/group/repo`、包名与 import 反查 |
| worktree       | `gwm get --worktree` / `--slot`           | 分支绑定或命名 slot，重入不重复创建                           |
| 状态与更新     | `gwm status` / `fetch` / `update`         | 只 fast-forward，不隐式改写工作区                             |
| 删除与清理     | `gwm remove` / `prune`                    | 走 `git worktree remove`，detached HEAD 默认拒绝              |
| 批量导入导出   | `gwm import` / `export`                   | 接管已有 clone，先 `--dry-run` 预览                           |
| 产物与闲置回收 | `gwm sweep`                               | 可再生成产物进回收站，整棵 worktree 需显式授权                |
| 配置           | `gwm config` / `init`                     | 逐级向上发现 + 全局继承，写入前持锁校验                       |

完整命令行说明见 [`packages/gwm/README.md`](packages/gwm/README.md)；给 AI Agent 的工作流 playbook 随包分发，`gwm skills get core` 按需加载。

## 安装

```bash
npm i -g @vuact/gwm     # Node >= 24
```

从源码开发见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 文档

- [仓库架构与开发规范](docs/architecture.md)
- [产品需求文档](docs/gwm-prd.md)
- [性能审查](docs/gwm-perf-review.md)
- 设计文档：[worktree 布局](docs/design/worktree-layout.md) · [remove](docs/design/remove.md) · [sweep](docs/design/sweep.md) · [sweep 吸收 gc](docs/design/sweep-absorb-gc.md) · [回收站恢复协议](docs/design/restore-protocol.md)

## 仓库结构

```text
packages/gwm/      # @vuact/gwm，CLI 与 skill
docs/              # 产品与设计文档
tools/             # release 与 tag 校验脚本
```

## License

[MIT](LICENSE)
