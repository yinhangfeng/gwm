/**
 * `gwm config init` 写入的默认配置（preset）。
 *
 * 内置默认只有 `github.com → github`。发行版可以**不改代码**地追加自己的默认值：
 * 在包根（与 `package.json` 同级）放一个可选的 `preset.json`：
 *
 *   { "aliases": { "git.example.com": "" } }
 *
 * 自建 GitLab 希望仓库少一层 host 目录、企业发行版要把内部 host 扁平化，都只需要
 * 随包带一个文件。公开包不带这个文件，行为与内置默认一致。
 *
 * 文件不存在 ⇒ 用内置默认；文件存在但格式不对 ⇒ loud fail。这是打包错误，静默
 * 退化会让发行版的默认值悄悄失效，而用户只会觉得"init 出来的东西不对"。
 */
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { GwmError } from './errors.js';
import type { RepoManagerConfig } from './types.js';

/** 内置默认：`github.com` 的仓库落在 `<cloneDir>/github/<owner>/<repo>`。 */
export const DEFAULT_PRESET_CONFIG: RepoManagerConfig = {
  aliases: { 'github.com': 'github' },
};

/** 随包 preset 的位置：与 `package.json` 同级（`dist/` 的上一级）。 */
const PACKAGED_PRESET_FILE = fileURLToPath(new URL('../preset.json', import.meta.url));

function invalid(file: string, message: string): never {
  throw new GwmError('INVALID_ARGUMENT', `preset 文件不可用：${message}`, { file });
}

/**
 * 读取随包 preset；文件不存在时返回空对象。
 *
 * `file` 只供测试注入，生产路径固定为包根的 `preset.json`。
 */
export function loadPackagedPreset(
  file: string = PACKAGED_PRESET_FILE,
): Partial<RepoManagerConfig> {
  if (!existsSync(file)) return {};

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    invalid(file, `不是合法 JSON（${(error as Error).message}）`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    invalid(file, '顶层必须是对象');
  }

  const record = parsed as Record<string, unknown>;
  const unknownKeys = Object.keys(record).filter(key => key !== 'aliases');
  if (unknownKeys.length > 0) {
    // 只支持 aliases：多出来的字段多半是拼错或误解了 preset 的作用，
    // 静默忽略等于让打包的人以为它生效了。
    invalid(file, `目前只支持 aliases 字段，多出 ${unknownKeys.join(', ')}`);
  }
  if (record.aliases === undefined) return {};

  const aliases = record.aliases;
  if (typeof aliases !== 'object' || aliases === null || Array.isArray(aliases)) {
    invalid(file, 'aliases 必须是对象');
  }
  for (const [prefix, value] of Object.entries(aliases as Record<string, unknown>)) {
    if (typeof value !== 'string') {
      invalid(file, `aliases.${prefix} 必须是字符串（空串表示省略该层）`);
    }
  }
  return { aliases: aliases as Record<string, string> };
}

/** 内置默认与随包 preset 合并后的结果；同名 aliases 由随包文件覆盖。 */
export function resolveConfigPreset(file: string = PACKAGED_PRESET_FILE): RepoManagerConfig {
  const packaged = loadPackagedPreset(file);
  return { aliases: { ...DEFAULT_PRESET_CONFIG.aliases, ...packaged.aliases } };
}
