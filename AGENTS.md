## 项目简介

本仓库是 `gwm`（Git Workspace Manager）的 monorepo。`packages/gwm` 是唯一可发布的包，
其余目录服务于它的构建、测试与文档。

## 核心文档

开始复杂改动、依赖安装或跨包重构之前先读：

- **[仓库架构与开发规范](docs/architecture.md)**：工具链、TypeScript 配置分层、测试与发布流程。
- **[产品需求文档](docs/gwm-prd.md)**：gwm 的目标、命令面与行为契约。

## 关键约定

- 只使用 `pnpm`；给指定包装依赖用 `--filter`，例如 `pnpm add lodash --filter @vuact/gwm`。
- 禁止引入 `eslint` / `prettier`，统一使用 `oxlint` + `oxfmt`。
- 新增包必须按 `docs/architecture.md` 第 3 节接入 tsconfig References 体系。
- 交付前执行 `pnpm check`（lint → format:check → typecheck → test）。
- 修改核心行为后同步更新 `packages/gwm/README.md` 与相关 `docs/`。
- Git 提交信息遵循 Angular 规范（`feat:`、`fix:`、`docs:`、`chore:` 等）。

## 写作规范

- 对外文案、文档、提交信息使用中文；代码注释只在关键逻辑或易误读处添加。
- 设计文档写在 `docs/design/`，描述**已经实现的契约**，不是提案；提案走 issue。
- 文档里出现的仓库示例统一用 `acme/*`、`git.example.com` 这类占位，不要写真实主机或组织名。

## 测试

- 单测在 `packages/*/src/__tests__/*.test.ts`，仓库脚本测试在 `test/tools/`。
- 覆盖真实 Git 行为的用例（clone、worktree、锁、回收站）优先补「能复现原问题」的用例，而不是只改实现。
- 写功能代码与测试时遵循 Red-Green-Refactor：先在 `__tests__` 写出失败用例，再做最小实现，最后重构。
