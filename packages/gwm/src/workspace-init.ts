import { lstatSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { writeAtomicText } from './atomic-write.js';
import { CONFIG_FILE_NAME, readConfigForEdit, validateConfigWrite } from './config.js';
import { GwmError, hasErrorCode } from './errors.js';
import { withOperationLock } from './operation-lock.js';
import { resolveConfigPreset } from './preset.js';

const WORKSPACE_GUIDE = `# 多仓库工作区

本目录是 gwm 的工作区根；各仓库独立开发和提交。

1. 需要定位、获取、刷新仓库或管理 worktree 时，先运行 \`gwm skills get core\`。
2. 用 \`gwm --cwd <工作区根> path <repo-ref> --json\` 定位仓库。确认 \`cloned: true\` 后使用 \`data.path\`；尚未克隆时按核心工作流获取。
3. 参考仓库只读。改动前阅读目标仓库及相关子目录的 \`AGENTS.md\`（如有）；在选定的 checkout 中修改、测试和提交，需要隔离时在目标仓库创建 worktree。
`;

function hasRegularFile(file: string, allowLinkedGuide = false): boolean {
  const entry = lstatSync(file, { throwIfNoEntry: false });
  if (!entry) return false;
  if (entry.isFile()) return true;
  if (allowLinkedGuide && entry.isSymbolicLink()) {
    try {
      if (statSync(file, { throwIfNoEntry: false })?.isFile()) return true;
    } catch (error) {
      if (!hasErrorCode(error) || !['ELOOP', 'ENOTDIR'].includes(error.code)) throw error;
    }
  }
  throw new GwmError('PATH_COLLISION', `目标不是可保留的普通文件：${file}`, { file });
}

export function workspaceInit(directory: string, dryRun: boolean) {
  const root = realpathSync(directory);
  const configFile = join(root, CONFIG_FILE_NAME);
  const agentsFile = join(root, 'AGENTS.md');
  return withOperationLock(configFile, () => {
    const existingConfig = hasRegularFile(configFile);
    const existingGuide = hasRegularFile(agentsFile, true);
    const config = existingConfig
      ? readConfigForEdit(configFile)
      : { ...resolveConfigPreset(), root: true, cloneDir: '.', defaultHost: 'github.com' };
    if (config.root !== true) {
      throw new GwmError(
        'CONFIG_ROOT_INVALID',
        `已有配置不是工作区根：${configFile}；请检查布局后显式设置 root: true 和 cloneDir`,
        { file: configFile },
      );
    }
    validateConfigWrite(configFile, config, root);

    const created: string[] = [];
    const kept: string[] = [];
    for (const [file, exists, content, mode] of [
      [configFile, existingConfig, `${JSON.stringify(config, null, 2)}\n`, 0o600],
      [agentsFile, existingGuide, WORKSPACE_GUIDE, 0o666],
    ] as const) {
      if (exists) {
        kept.push(file);
        continue;
      }
      if (!dryRun) {
        try {
          writeAtomicText(file, content, mode, 'create');
        } catch (error) {
          const collision = hasErrorCode(error) && error.code === 'EEXIST';
          throw new GwmError(
            collision ? 'PATH_COLLISION' : 'CONFIG_WRITE_FAILED',
            collision ? `目标已存在，未覆盖：${file}` : `工作区文件写入失败：${file}`,
            { file, created, cause: error instanceof Error ? error.message : String(error) },
          );
        }
      }
      created.push(file);
    }
    return { root, dryRun, created, kept };
  });
}
