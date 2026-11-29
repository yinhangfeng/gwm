# gwm 导入与清单

## 预览 → 确认 → 执行

选一个来源：目录（位置参数或 --scan）、--file（inventory v1/config 风格）或 --config（有效配置 repos）。先离线预览：

```bash
gwm import <source-dir> --dry-run --json
gwm import --file <inventory-file> --dry-run --json
gwm import --config --dry-run --json
```

dry-run 读取本地信息并规划，不探测网络，不 clone/创建 worktree/写配置。缺少 preferredBranch 或清单分支的目标标 `branchResolution:unresolved`；这不是远端已验证可访问的承诺，执行交给 get 初始化/复用 primary，从实际 checkout 填分支；URL-only 空仓库可导入为 unborn primary，无假提交，已存在 primary 不依赖远端。依赖提交的额外 worktree 仍为 `EMPTY_REPOSITORY`。检查 repos、branches、逐项 error、skippedSources、dirty 源、重复项与冲突；用户确认具体计划后去掉 dry-run。`--mode standard|grouped` 是临时布局覆盖；`--max-depth` 必须为非负安全整数（默认 8）。

目录导入只读源 origin、当前分支与 dirty，从 origin 重新 clone。源目录/文件不会移动、删除、checkout、clean 或复制本地改动/未 push 提交。同 normalized origin 聚合，不同分支规划 primary + branch worktrees，同分支重复跳过。无 origin/detached 源跳过并记录；冲突拒绝接管，错误逐项保存。sourceDir 可以与 cloneDir 相同，但仍按规范目标重建，不是原目录自动迁移。清单导入只 clone，不写配置；要登记 metadata 另走 config 主题。

## 诚实的批量结果

完成不等于每项都导入。始终检查 `status`、imported/alreadyExists/skipped/failed 和每项状态：

- completed：没有执行失败/目标冲突，仍可能有无 origin、detached 或重复等跳过项。
- partial/failed：CLI 非零退出、`ok:false`、`error.code:IMPORT_FAILED`，**data 保留完整逐项报告**。规划也可能 partial/failed，dry-run 并不保证零退出。
- 顶层参数/读取错误通常 `data:null`。Git 错误保留原始诊断，网络失败不归为空仓库。

报告成功项与失败/跳过项，不能把非零批量结果或 unresolved 计划称为全部成功。修正来源/配置再重试，不清理已成功 checkout 或源目录。

## 导出

选择唯一来源，输出 inventory v1，不包含本机 cloneDir：

```bash
gwm export <output-file> --config --json
gwm export <output-file> --list --json
gwm export <output-file> --scan <source-dir> --json
```

已存在输出默认 `EXPORT_EXISTS` 拒绝；用户明确确认覆盖才 `--force`。检查返回 outputFile 与 inventory，再交付清单。
