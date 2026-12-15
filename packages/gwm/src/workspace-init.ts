import { lstatSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { writeAtomicText } from './atomic-write.js';
import { CONFIG_FILE_NAME, readConfigForEdit, validateConfigWrite } from './config.js';
import { GwmError, hasErrorCode } from './errors.js';
import { withOperationLock } from './operation-lock.js';
import { resolveConfigPreset } from './preset.js';

const WORKSPACE_GUIDE = `# Multi-repository workspace

This directory is the workspace root, not the default target for code changes.
Each repository has its own instructions, tests, and Git history.

## Find the right repository

For repository or worktree operations, start with \`gwm skills get core\`.
Use \`gwm --cwd <workspace-root>\` to keep the workspace context fixed, and
use the checkout path reported by gwm. Confirm which repositories are in
scope before editing; treat reference repositories as read-only.

## Choose a checkout before editing

Read the target repository's \`AGENTS.md\` and any instructions in the
directories you will change. Prefer an isolated checkout for a new task.
If the user hasn't chosen how to work, offer a new branch and worktree
or reuse of a clean slot. Confirm the target with the user before creating a worktree
or switching a slot, unless they already authorized that action. Preserve existing changes.

## Keep work in the owning repository

Put task files and artifacts in the owning repository's checkout.
Run its tests and Git commands there. Reserve the workspace root for
workspace configuration and explicitly shared materials.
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
