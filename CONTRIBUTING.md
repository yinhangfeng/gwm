# Contributing

## 开发环境

```bash
git clone https://github.com/yinhangfeng/gwm.git
cd gwm
corepack enable pnpm          # pnpm 版本由 package.json 的 packageManager 锁定
pnpm install --frozen-lockfile
pnpm build                    # 产出 packages/gwm/dist
pnpm check                    # lint -> format:check -> typecheck -> test
```

只想跑 CLI 而不安装全局命令：

```bash
pnpm dev:gwm -- path acme/web --json
# 或把本地构建挂到 PATH
pnpm link:gwm:dev
# 或构建后全局安装
pnpm install:gwm
```

`install:gwm` 安装到 Node 全局前缀，默认会用 `npx --yes skills add` 把随包的 AI skill 注册到本地 agent（不需要预先全局安装 `skills`）；加 `--no-skill` 可跳过，`--dry-run` 只打印计划。`link:gwm:dev` 同样会注册 skill。

## 测试

gwm 的测试会真实创建 Git 仓库、clone、worktree、锁文件和回收站目录，全部在临时目录内完成，
不会碰你的实际工作区。单个测试默认超时 60s（Git 子进程 + 文件系统操作）。

```bash
pnpm test                                     # 全量
pnpm test packages/gwm/src/__tests__/sweep    # 单个文件
pnpm test:coverage                            # 覆盖率
```

改动涉及 Git 操作、配置写入或删除路径时，请补一个能复现原问题的用例，而不是只改实现。

## 提交

- 提交信息遵循 Angular 规范：`feat:`、`fix:`、`docs:`、`chore:`、`perf:`、`test:`。
- 由 commitlint 在 `pre-commit` / `commit-msg` 钩子里校验。
- 提交前跑通 `pnpm check`；CI 会对 PR 执行同样的链路。

## 发布（维护者）

版本号是 lockstep 的：`packages/gwm` 与后续新增的可发布包必须同版本。

```bash
pnpm release            # 正式版，仅 master 分支，打 vX.Y.Z tag 并推送
pnpm release:beta       # 预发版，任意分支，发布到 beta dist-tag
```

推送 tag 后由 `.github/workflows/release.yml` 校验 tag 与包版本一致，再发布到 npm。
需要人工回滚 dist-tag 时，跑 `.github/workflows/npm-dist-tag.yml`。

## 设计文档

对行为契约的改动（尤其是删除、回收、恢复这类不可逆操作），请同步更新 `docs/design/` 下对应文档。
设计文档描述的是**已经实现的契约**，不是提案；提案请走 issue。
