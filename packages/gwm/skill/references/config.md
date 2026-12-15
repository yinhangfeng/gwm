# gwm 配置与安装

## 确认上下文与写入目标

```bash
gwm --cwd <project-dir> config show-chain --json
gwm --cwd <project-dir> config list --json
gwm --cwd <project-dir> config validate --json
```

配置从 cwd 向上发现，再叠加 HOME 全局配置，近层优先。仓库归最近声明该 URL 的配置所有，未设置的路径字段再向外继承；仅全局声明的仓库沿用全局路径。本地 `root:true` 停止向上及全局加载，必须显式提供 cloneDir；全局 root 拒绝。相对 cloneDir 按配置文件目录解析，默认 `~/.gwm/repos`。以 path/show-chain 的 `configRoot/globalLoaded` 或 `stoppedByRoot` 确认边界。

用户要初始化多仓库工作区时，先用 `gwm --cwd <工作区目录> workspace init --dry-run --json` 确认目标和 `created` / `kept`，再执行同一命令去掉 `--dry-run`。它只在该目录补齐根配置与 `AGENTS.md`；已有配置不是合法的工作区根时，先检查布局，请用户明确调整，不覆盖。

普通仓库命令不会自动创建配置。除 `config init` 外，`config` 写命令默认写最近本地配置（没有则 cwd），`--global` 明确写 HOME；**`config init` 兼容默认写 HOME**，项目初始化用 `--local`。`config` 写命令支持 `--dry-run`，返回 `file/config/effectiveConfig/dryRun`，预览校验后再确认执行。写入先验证整条有效配置链，再持配置文件锁原子替换；非法配置不覆盖原有效文件。symlink 配置写入和 dry-run 返回 `CONFIG_INVALID`，写入/回调前拒绝并保留链接及目标；只读发现仍可用，需显式编辑物理目标。

```bash
gwm --cwd <project-dir> config init --preset default --local --dry-run --json
gwm --cwd <project-dir> config add <url> --desc <description> --dry-run --json
```

init default 的内置 aliases 只有 `github.com` 一项（映射到 `github`）。发行版可以在包根放一个可选的 `preset.json`（只支持 `aliases`，例如 `{"aliases": {"<host>": ""}}`）追加自己的默认，`config init` 会把它合并进来——所以实际写出的 aliases 可能比内置默认多，判断默认值请读返回的 `config` 字段，不要假设只有 github。preset 格式错误直接报错，不会静默退化成内置默认。目标存在默认 `CONFIG_EXISTS`，只有用户明确要求替换才 `--force`。config add 未提供字段保留旧值；重复 `--package` 替换包列表，省略保留，`--clear-packages` 显式清空，与 `--package` 互斥。

```bash
gwm config add <url> --package <package-a> --package <package-b> --dry-run --json
gwm config add <url> --clear-packages --dry-run --json
```

packages 供 resolve 查找；preferredBranch（CLI `--branch`）是初始化/默认选择偏好，不是现有 checkout 状态。category 取 backend/internal/opensource；cloneNote 是权限/代理/sparse 提示，不自动执行。

## 布局、alias 与编码

standard（默认）：primary 为 `<repoRoot>`，branch 为 `<repoRoot>@<encoded-name>`，slot 为 `<repoRoot>@@<encoded-name>`。grouped：primary 为 `<repoRoot>/@main`，branch 为 `<repoRoot>/<encoded-name>`，slot 为 `<repoRoot>/@<encoded-name>`；slot main 禁止。

defaultCloneMode（standard/grouped）与 worktreeEncoding（legacy/escaped）可在配置层设置，单仓库 cloneMode/worktreeEncoding 就近覆盖。alias 最长段前缀优先：host 空串省 host 层，host/owner 空串同时省组前缀；非空值替换该前缀。相同实际 cloneDir 中空串 aliases 必须为一条嵌套段链，同 key 不可跨层不同值，否则 `ALIAS_CONFLICT`。

```bash
gwm config set-worktree-encoding escaped --dry-run --json
gwm config add <url> --worktree-encoding escaped --dry-run --json
```

legacy 默认 `/` → `__`，例如 feat/a 与 feat__a 可能碰撞；escaped 使用 encodeURIComponent 并额外转义 @，无歧义区分原始名与 branch/slot。变更配置不移动已有目录，也不迁移身份记录。遇到碰撞/旧 slot 请加载 `gwm skills get safety`，由用户选择新目标或手动处理旧布局。

## 安装引导 skill

先预览明确的 scope 与 agent，得到批准后去掉 dry-run；此操作调用外部 npx skills，不是内置独立安装系统。

```bash
gwm --cwd <project-dir> skills install --scope project --agent <agent> --dry-run --json
```

scope 为 project/user；省略时兼容默认 user（全局），agent 省略默认 `*`（所有 agent）。结果返回 command、scope、scopeSource（explicit/passthrough/compatibility-default）、agent、skillDir、exitCode。project 使用 cwd；user 传 -g。不要混用显式 scope/agent 与旧 passthrough 的对应选择器；冲突拒绝；有显式选择时含义不明确的 compact 短参数也拒绝，请改用独立选项。执行时捕获外部 stdout/stderr 到 stderr，gwm stdout 仍只有一份 JSON，失败为 `SKILL_INSTALL_FAILED` 并非零退出。安装 dry-run 不启动子进程、不改变用户/profile。
