# gwm remove 功能设计

## 背景

`gwm` 目前支持创建和定位 primary、branch worktree、slot worktree，但缺少安全删除 worktree 的命令。用户需要手动使用 `git worktree remove`，容易出现两个问题：一是误用 `rm -rf` 导致 Git worktree 注册信息残留；二是删除 dirty worktree 或 detached HEAD worktree 时丢失未保存代码。

本设计新增 `gwm remove`，专门用于删除 branch worktree / slot worktree，不删除 primary 主仓库。

## 目标

- 支持通过路径、完整 worktree 文件夹名、`--worktree`、`--slot` 删除受管 worktree。
- 删除动作必须通过 `git worktree remove` 完成，禁止使用 `rm -rf`。
- 默认保护 dirty worktree，只有 `--force` 才允许丢弃本地改动。
- 默认保护无分支保护的 detached HEAD，只有 `--force` 才允许删除。
- 禁止删除 primary 主仓库。
- JSON 输出遵循现有 `{ ok, data, error }` envelope。

## 非目标

- 第一版不支持删除 primary 主仓库。
- 第一版不支持裸短名 positional 参数，例如 `gwm remove <url> change`。
- 第一版不删除本地分支 ref，只删除 worktree 工作目录。
- 第一版不自动运行 `git worktree prune`，仅在诊断信息中提示。

## 命令形态

### 直接路径

```bash
gwm remove /data00/home/yinhangfeng/work/acme/workspace@@change
gwm remove ./workspace@@change
```

行为：

1. 将路径解析为绝对路径。
2. 判断目标是否为 Git worktree。
3. 通过 `git rev-parse --git-common-dir` 找到归属的 common git dir，并识别 primary。
4. 校验目标是 primary 注册的 worktree。
5. 禁止删除 primary。
6. 通过安全检查后执行 `git -C <primary> worktree remove <target>`。

### URL + 完整 worktree 文件夹名

```bash
gwm remove git@git.example.com:acme/workspace.git workspace@@change
gwm remove git@git.example.com:acme/workspace.git workspace@feat__demo
```

行为：

1. 用 URL 加载 gwm 配置并定位 primary / repoRoot。
2. 将第二个 positional 参数视为完整文件夹名或路径。
3. 如果是完整文件夹名，则按 cloneMode 在 repoRoot 附近解析：
   - `standard`: worktree 与 repoRoot 同级，路径为 `dirname(repoRoot) / folderName`。
   - `grouped`: worktree 位于 repoRoot 内，路径为 `repoRoot / folderName`。
4. 校验解析出的路径是该 primary 注册的 worktree。
5. 通过安全检查后删除。

不支持裸短名：

```bash
gwm remove <url> change      # INVALID_ARGUMENT
gwm remove <url> feat/demo   # INVALID_ARGUMENT，改用 --worktree
```

### URL + selector

```bash
gwm remove git@git.example.com:acme/workspace.git --worktree feat/change-dev
gwm remove git@git.example.com:acme/workspace.git --slot change
```

行为：

- `--worktree` 复用 `branchWorktreeDir` 定位目标。
- `--slot` 复用 `slotWorktreeDir` 定位目标。
- 两者互斥。
- 不允许同时传第二个 positional 参数和 selector。

### 禁止只传 URL

```bash
gwm remove git@git.example.com:acme/workspace.git
```

返回 `INVALID_ARGUMENT`，避免被误解为删除 primary。

## 安全策略

### 禁止删除 primary

无论通过路径、文件夹名还是 selector 定位，只要目标是 primary，就返回：

```text
PRIMARY_REMOVE_NOT_ALLOWED
```

错误详情包含：

- `primary`
- `worktree`
- `url`（如果可解析）

### dirty worktree 默认拒绝

如果目标 worktree 存在未暂存修改、已暂存修改或未跟踪文件，默认返回：

```text
WORKTREE_DIRTY
```

提示用户确认可丢弃后使用：

```bash
gwm remove <target> --force
```

`--force` 下执行：

```bash
git -C <primary> worktree remove --force <target>
```

### detached HEAD 安全保护

如果目标 worktree 是 detached HEAD，且当前 HEAD 没有任何本地分支包含，则默认返回：

```text
DETACHED_HEAD_UNSAVED
```

判断方式：

```bash
git -C <target> branch --contains HEAD
```

如果没有本地分支输出，则认为当前提交没有分支保护，有丢失风险。错误提示用户先创建分支：

```bash
git -C <target> switch -c <branch-name>
```

或明确使用 `--force` 删除。

### registered worktree 校验

目标必须存在于 primary 的注册列表中：

```bash
git -C <primary> worktree list --porcelain
```

否则返回 `WORKTREE_UNREGISTERED`，不接管、不删除目录。

## 错误码

新增错误码：

- `PRIMARY_REMOVE_NOT_ALLOWED`: 目标是 primary，禁止删除。
- `DETACHED_HEAD_UNSAVED`: 目标是 detached HEAD，且 HEAD 没有本地分支保护。

复用错误码：

- `WORKTREE_DIRTY`: dirty worktree 默认拒绝删除。
- `WORKTREE_MISSING`: 目标 worktree 不存在。
- `WORKTREE_UNREGISTERED`: 目录存在但不是 primary 注册 worktree。
- `INVALID_ARGUMENT`: 参数组合非法，或 positional 裸短名不被支持。
- `LAYOUT_INVALID`: primary 布局非法或 origin 不匹配。

## JSON 输出

成功：

```json
{
  "ok": true,
  "data": {
    "url": "git@git.example.com:acme/workspace.git",
    "checkoutKind": "slot",
    "primary": "/data00/home/yinhangfeng/work/acme/workspace",
    "worktree": "/data00/home/yinhangfeng/work/acme/workspace@@change",
    "branch": "feat/change-dev",
    "slot": "change",
    "dirty": false,
    "forced": false,
    "removed": true
  },
  "error": null
}
```

Dirty 失败：

```json
{
  "ok": false,
  "data": null,
  "error": {
    "code": "WORKTREE_DIRTY",
    "message": "目标 worktree 存在本地改动，默认拒绝删除。确认可丢弃后使用 --force。",
    "details": {
      "worktree": "/path/to/worktree",
      "dirty": true
    }
  }
}
```

Detached 失败：

```json
{
  "ok": false,
  "data": null,
  "error": {
    "code": "DETACHED_HEAD_UNSAVED",
    "message": "目标 worktree 是 detached HEAD，且 HEAD 没有本地分支保护，默认拒绝删除。",
    "details": {
      "worktree": "/path/to/worktree",
      "head": "8ed016987cb9dbbc1288704b9629d8594eba5473"
    }
  }
}
```

## 文档与 skill 更新

需要更新：

- `packages/gwm/README.md`
- `packages/gwm/src/skill-doc.ts`
- `packages/gwm/skill/SKILL.md`

新增命令模板：

```bash
gwm remove <worktree-path> --json
gwm remove <url> <worktree-folder-name> --json
gwm remove <url> --worktree <branch> --json
gwm remove <url> --slot <name> --json
gwm remove ... --force --json
```

AI 规则：

- 不要用 `rm -rf` 删除 worktree。
- dirty / unsafe detached 默认不加 `--force`。
- 只有用户明确允许丢弃本地改动或未保护 detached commit 时，才使用 `--force`。
- 删除 primary 不在第一版能力范围内。

## 测试计划

1. `gwm remove <url> --slot <name>` 删除 clean slot。
2. `gwm remove <url> --worktree <branch>` 删除 clean branch worktree。
3. `gwm remove <url> <folder-name>` 删除完整文件夹名匹配的 worktree。
4. `gwm remove <worktree-path>` 删除直接路径。
5. `gwm remove <url>` 返回 `INVALID_ARGUMENT`。
6. 删除 primary 路径返回 `PRIMARY_REMOVE_NOT_ALLOWED`。
7. dirty worktree 默认返回 `WORKTREE_DIRTY`，`--force` 成功。
8. detached HEAD 且无本地分支保护时默认返回 `DETACHED_HEAD_UNSAVED`，`--force` 成功。
9. unregistered 目录返回 `WORKTREE_UNREGISTERED`，目录保留。
10. JSON envelope 成功 / 失败字段稳定。
11. README 与 `gwm skills get core` 文档包含 remove 命令和安全规则。

## 实现提示

建议在 `packages/gwm/src/repo.ts` 中新增核心函数：

```ts
removeRepoWorktree(input, options): RemoveRepoResult
```

并将定位拆成小函数：

- URL + selector 定位。
- URL + folderName 定位。
- path 定位。
- primary 禁删校验。
- dirty / detached 安全校验。
- `git worktree remove` 执行。

CLI 在 `packages/gwm/src/cli.ts` 中新增 `remove` command，复用现有 JSON envelope 与错误处理。
