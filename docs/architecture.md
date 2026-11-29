# 仓库架构与开发规范

本仓库是 `gwm` 的 monorepo：根目录负责编排，真正发布的代码在 `packages/gwm`。

## 1. 目录结构

```text
packages/gwm/          可发布的 CLI 包（@vuact/gwm，bin: gwm）
packages/gwm/skill/    随包分发的 AI skill（gwm 自身按需加载的 playbook）
docs/                  产品与设计文档
tools/                 release 与 tag 校验脚本
tsconfig/              TypeScript 共享配置
test/tools/            仓库脚本的单元测试
```

## 2. 工具链

| 职责 | 选型 | 说明 |
| --- | --- | --- |
| 包管理 | pnpm 12（workspace） | 版本由根 `package.json` 的 `packageManager` 锁定，用 `corepack enable pnpm` 获取 |
| 语言 | TypeScript 7 | 严格模式，TypeScript Project References（`composite: true`） |
| 构建 | `tsc -p tsconfig.build.json` | 直接产出 ESM，不引入打包器 |
| Lint | oxlint | 不使用 eslint |
| Format | oxfmt | 不使用 prettier |
| 测试 | vitest | 单测覆盖 CLI 行为与真实 Git 操作 |
| 提交规范 | commitlint + husky | Angular 风格（`feat:` / `fix:` / `docs:` / `chore:`） |

## 3. TypeScript 配置分层

新增包必须接入这套体系，否则 `pnpm typecheck` 会漏检：

- `tsconfig/tsconfig.base.json`：只放公共严格性开关，不含 `target` / `module` / `include`。
- `tsconfig.tooling.json`：仓库工具配置文件的类型检查入口（`vitest.config.ts` 等）。
- `tsconfig/tsconfig.lib-node.json`：Node 向库的基准配置（`declaration` / `emitDeclarationOnly`）。
- `tsconfig/tsconfig.app-node.json`：Node 应用的基准配置（本仓库当前未使用，保留给未来 `apps/`）。
- 根 `tsconfig.json`：solution-style，只用 `references` 索引子项目。

新增包的清单：

1. 在包内 `tsconfig.json` 中 `extends` 对应基准配置。
2. 在根 `tsconfig.json` 的 `references` 里注册该包路径。

## 4. 测试

根 `vitest.config.ts` 用 `projects` 组织测试：

- `packages`：统一扫描 `packages/**/src/**/*.{test,spec}.{ts,tsx}`。gwm 的测试会真实创建 Git 仓库、clone、worktree 与锁文件，因此 `testTimeout` 放宽到 60s。
- `tools`：`test/**` 下的仓库脚本测试（release 版本计算、tag 校验）。

提交前跑 `pnpm check`（lint → format:check → typecheck → test）。

## 5. 常用脚本

| 脚本 | 作用 |
| --- | --- |
| `pnpm build` | 递归构建所有包，产物在各包 `dist/` |
| `pnpm check` | 完整校验链，CI 与提交前使用 |
| `pnpm typecheck` | `tsc --build`，基于 Project References 的全量检查 |
| `pnpm test` | 全量 vitest |
| `pnpm lint` / `pnpm format` | oxlint / oxfmt |
| `pnpm release` | 正式版：bump 版本 → release commit → tag → push，由 CI 发布 |
| `pnpm release:beta` | 预发版：在临时分支上打 tag，发布到对应 dist-tag |

## 6. 发布

采用 lockstep 发布：所有 `private !== true` 的 workspace 包必须同版本。当前只有 `packages/gwm` 一个可发布包。

- **正式版**：只能在 `master` 执行，`pnpm release` 打 `vX.Y.Z` tag 并原子推送 `master` 与 tag，由 `.github/workflows/release.yml` 发布到 npm 的 `latest`。
- **预发版**：任意分支可执行，`pnpm release:beta`（或 `alpha` / `rc` / `next`）在临时分支上创建 tag，发布到同名 dist-tag。
- **显式版本号**：默认按 patch+1 推算预发版本（`0.3.0` → `0.3.1-alpha.0`）；需要精确指定时加
  `--version 0.3.0-alpha.1`，版本号必须与发布类型同通道，否则直接拒绝。
- **指定远端**：`--remote github` 可把 tag 推到非 origin 的远端，便于双仓（内部 fork + 公开仓）场景。
- **校验**：release workflow 会先跑 `pnpm check` 与 `pnpm build`，并用 `tools/verify-release-tag.mjs` 校验 tag 与包版本严格一致，不一致则 fail-closed。
- **回滚**：`.github/workflows/npm-dist-tag.yml` 可把 `latest` 指回已验证的旧版本，不重发版本、完全可逆。

本仓库不引入 changesets，不生成 changelog，也不支持包级独立版本。
