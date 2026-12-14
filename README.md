# gwm

**Git Workspace Manager** — 把散落各处的 Git 仓库收进一个可预测的结构，并按需派生 worktree 给分支或任务用。

[English](README.en.md)

[![CI](https://github.com/yinhangfeng/gwm/actions/workflows/ci.yml/badge.svg)](https://github.com/yinhangfeng/gwm/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@vuact/gwm)](https://www.npmjs.com/package/@vuact/gwm)
[![node](https://img.shields.io/node/v/@vuact/gwm)](https://www.npmjs.com/package/@vuact/gwm)
[![license](https://img.shields.io/npm/l/@vuact/gwm)](LICENSE)

同时维护多个仓库和多个分支时，麻烦的从来不是 `git clone`，而是**下次还要找得到**：

- 这个模块的代码在哪个仓库、哪个分支？
- 上次 clone 的那份在哪，为什么又 clone 了一份？
- 开个任务分支，怎么不打断当前工作目录？
- 一堆闲置的 worktree 和 `node_modules`，哪些能删？

gwm 用 `host/owner/repo` 的固定布局管理仓库（默认 `~/.gwm/repos`），默认给你一个普通 Git primary 作为开发入口，需要隔离时用 branch worktree 或可切换分支的 slot worktree。所有面向自动化的命令都有稳定的 `--json` envelope 与错误码，便于脚本和 AI Agent 驱动。

## 安装

```bash
npm i -g @vuact/gwm       # 需要 Node >= 24
```

装完可以顺手给本机的 AI Agent 注册引导 skill（可选）：

```bash
gwm skills install        # --scope user|project，--agent <name>，--dry-run 可预览
```

这一步调 [`vercel-labs/skills`](https://github.com/vercel-labs/skills)（`npx --yes skills add`）把随包的
`skill/` 注册到各 agent 目录，**需要联网**。不想跑第三方 CLI 就手动装，效果一样——把包里的
skill 目录复制到 agent 的 skills 目录即可，例如 Claude Code：

```bash
cp -r "$(npm root -g)/@vuact/gwm/skill" ~/.claude/skills/gwm
```

## 快速开始

```bash
gwm config set-default-host github.com --global   # 一次即可，之后 acme/web 这类简写可解析

gwm get acme/web                        # 没有就 clone，有就返回本地路径
gwm get acme/web --worktree feat/login  # 为分支开一个 worktree，不打断当前目录
gwm status acme/web --worktree feat/login
```

```
URL: git@github.com:acme/web.git
Checkout: branch
Branch: feat/login
Upstream: origin/feat/login
Ahead/behind: 2/0
Primary: /Users/me/.gwm/repos/github/acme/web
Repo root: /Users/me/.gwm/repos/github/acme/web
Worktree: /Users/me/.gwm/repos/github/acme/web@feat__login
Layout: OK
Worktree registered: yes
Dirty: no
```

所有仓库落在 `~/.gwm/repos/<host>/<owner>/<repo>`；不想用简写就直接给 `host/owner/repo` 或完整 URL。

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

## 回收：产物与闲置 worktree（sweep）

仓库和分支一多，真正占地的不是源码，而是**闲置项目里那些删了还能再生成的东西**：
`node_modules`、`dist`、`target`、各种工具缓存，以及不再使用的 linked worktree。

```bash
gwm sweep scan   --root ~/code             # 只读预览：哪些项目闲置、能回收多少
gwm sweep clean  --root ~/code             # 默认 dry-run，打印计划后退出
gwm sweep clean  --root ~/code --yes       # 执行：产物移入回收站
gwm sweep trash restore latest --yes       # 反悔：整批回退最近一次清理
gwm sweep schedule --at 03:30              # 注册每日定时清理
```

分档看的是**重建代价**，不是"是不是依赖目录"：几十秒就能装回来的（`node_modules`、
`dist`、`.venv`、`target`）在默认档 `regenerable`；Unity 的 `Library`/`Saved` 这类需要
重新 import 数小时的在 `regenerable_expensive`，必须显式开启。整棵 linked worktree 的
回收是另一个开关（`worktrees.enabled`），默认关闭，只回收闲置、干净、已推送的。

几个刻意的默认值：年龄未知一律不删、含 `.git` 的目录不会被当成产物、删除先经过回收站
（默认保留 15 天）、`clean` 与 `scan` 共用同一套阈值——预览就是真实结果。

## 给 AI Agent 用

- 命令都有 `--json`，输出稳定的 `{ ok, data, error }` envelope 与错误码，不用解析人类可读文本。
- 随包分发的 playbook 按需加载：`gwm skills get core`，另有 `sweep` / `config` / `import` / `safety`。
- 完整命令行说明见 [`packages/gwm/README.md`](packages/gwm/README.md)。

## License

[MIT](LICENSE)
