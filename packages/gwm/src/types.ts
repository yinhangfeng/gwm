/**
 * 仓库分类：业务后端 / 自有仓库 / 开源库
 */
export type RepoCategory = 'backend' | 'internal' | 'opensource';

/**
 * 仓库本地布局模式。
 * - standard：默认布局，主仓库是普通 Git 工作区，worktree 与主仓库同级。
 * - grouped：集中布局，主仓库与 worktree 放在同一个仓库容器目录内。
 */
export type CloneMode = 'standard' | 'grouped';

export type WorktreeEncoding = 'legacy' | 'escaped';

/**
 * checkout 类型。
 * - primary：主仓库，默认开发入口。
 * - branch：与指定分支绑定的 worktree。
 * - slot：命名工作区槽位，允许内部切换分支。
 */
export type CheckoutKind = 'primary' | 'branch' | 'slot';

/**
 * 单个仓库条目配置。
 * 仅 gitUrl（作为 map 的 key）必填，其余全部可选。
 */
export interface RepoEntry {
  /**
   * gwm 在未显式传 branch 时优先使用的分支。
   * 未配置时探测远端 HEAD。
   */
  preferredBranch?: string;
  /**
   * 仓库默认开发入口的偏好分支。
   */
  /** 人读描述 */
  description?: string;
  /** 分类标签 */
  category?: RepoCategory;
  /** 关联的 npm 包名，用于从 import 反查仓库 */
  packages?: string[];
  /** 特殊 clone 说明（sparse / 代理 / 权限等） */
  cloneNote?: string;
  /**
   * 该仓库的本地布局模式。未配置时继承生效的 defaultCloneMode。
   */
  cloneMode?: CloneMode;
  worktreeEncoding?: WorktreeEncoding;
}

/**
 * 配置文件结构（.gwm-config.json）。
 * 所有顶层字段均可选。
 */
export interface RepoManagerConfig {
  /**
   * 是否为配置链根（类似 ESLint 的 root: true）。
   * 为 true 时停止向更上层发现配置，且不加载全局 `~/.gwm-config.json`；
   * root 配置必须显式设置 cloneDir，因为不再向全局继承。
   */
  root?: boolean;
  /** clone 根目录；未配置时默认 ~/.gwm/repos。相对路径按配置文件所在目录解析。 */
  cloneDir?: string;
  /** 默认本地布局模式；未配置时默认 standard。 */
  defaultCloneMode?: CloneMode;
  worktreeEncoding?: WorktreeEncoding;
  /** 缺省 host；仅用于 group/repo 这类显式 group 的仓库引用补全，不用于 bare repo 猜 group。 */
  defaultHost?: string;
  /**
   * 路径前缀别名映射：key 为 `host` 或 `host/owner` 组前缀，value 为磁盘路径替代值。
   * value 为空字符串时省略命中的前缀段（`host` 为空省略 host 层，`host/owner` 为空则仓库直接落到 cloneDir 下）。
   */
  aliases?: Record<string, string>;
  /** 仓库清单，以 gitUrl 为 key */
  repos?: Record<string, RepoEntry>;
}

/**
 * 一份被加载的配置文件（含其来源路径与层级）。
 */
export interface LoadedConfig {
  /** 配置文件绝对路径 */
  filePath: string;
  /** 是否为 HOME 全局配置 */
  isGlobal: boolean;
  /** 解析后的配置内容 */
  config: RepoManagerConfig;
}

/**
 * 合并后的生效配置视图。
 */
export interface ResolvedConfig {
  /** 生效的 clone 根目录（已展开 ~，且为绝对逻辑路径） */
  cloneDir: string;
  /** 合并后的别名表 */
  aliases: Record<string, string>;
  /** 生效的默认本地布局模式 */
  defaultCloneMode: CloneMode;
  worktreeEncoding?: WorktreeEncoding;
  /** 生效的缺省 host。 */
  defaultHost?: string;
  /** 合并后的仓库清单 */
  repos: Record<string, RepoEntry>;
  /** 参与合并的配置链，越靠前越靠近 cwd（优先级越高） */
  chain: LoadedConfig[];
}
