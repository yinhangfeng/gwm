---
name: gwm
description: 用 gwm 初始化多仓库工作区，定位、获取和刷新 Git 仓库，管理 AI 任务 worktree。查看/开发仓库（含短名、group/repo）、从 npm 包或 import 反查仓库、导入/导出清单、配置布局或处理 dirty/碰撞/清理时使用。也覆盖产物与闲置 worktree 回收（gwm sweep）与定时任务。
allowed-tools: Bash(gwm:*)
---

# gwm

先加载当前 CLI 的版本匹配工作流：

```bash
gwm skills get core
```

## 主路径

1. **定位**：固定 `--cwd <context-dir>`，用 `path <repo-ref> --json` 验证身份与路径；短名必须唯一精确匹配。无匹配/多候选用 search 展示候选再确认。包名/import 用 resolve 获得 gitUrl，不把同名目录当仓库。
2. **获取**：`get <repo-ref> --json` 返回 primary；ensure 是兼容入口。使用 `data.path`，检查 checkoutKind、dirty、empty/unborn/head。已有 checkout 不隐式更新或切换。
3. **刷新**：只更新引用用 fetch；查看最新远端关系用 status --refresh。用户明确要更新 checkout 才 update（默认 fast-forward）。
4. **worktree 与 slot**：`--worktree` 是分支绑定 checkout，`--slot` 是可切换分支的命名 checkout，两者互斥。需要独立 checkout 时用 `get <repo-ref> --worktree <new-branch> --from <start-point> --json`；命名槽位用 `--slot <task-name> --branch <new-branch> --from <start-point>`。重入已有 checkout 去掉 --from，get 优先本地分支。已有 slot 不隐式切换。
5. **检查/收尾**：status、worktree list、doctor 确认实际状态；删除前加载 safety，保存需要保留的内容并确认目标，再 worktree remove。

## 按触发分支加载

- 初始化多仓库工作区、配置上下文、路径/alias/编码、packages 元数据或 skill 安装范围：`gwm skills get config`。
- 导入现有 clone、清单、按配置批量 clone 或导出：`gwm skills get import`。
- dirty/force、身份/布局碰撞、锁、slot 切换、删除或 prune：`gwm skills get safety`。
- 产物回收、整棵闲置 worktree 回收、定时任务 schedule/unschedule、`~/.gwm-sweep.json`、sweep scan/clean/status/log：`gwm skills get sweep`。

## 硬安全规则

自动化读取 --json 的 ok/data/error 与退出码；批量失败也要保留逐项结果。遇到异常保持现场，先诊断而非覆盖/接管。force 只在用户明确授权具体损失后使用；不自动抢锁或迁移旧目录。空仓库交给用户创建初始提交，绝不自动造提交。
