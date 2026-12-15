import { randomUUID } from 'node:crypto';
import { closeSync, linkSync, openSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

/** 暂存完整内容；create 模式用 link 原子发布，避免覆盖预检后出现的目标。 */
export function writeAtomicText(
  file: string,
  content: string,
  mode: number,
  publish: 'create' | 'replace',
): void {
  const temporary = join(dirname(file), `.${basename(file)}.${randomUUID()}.tmp`);
  const fd = openSync(temporary, 'wx', mode);
  let renamed = false;
  try {
    try {
      writeFileSync(fd, content, 'utf8');
    } finally {
      closeSync(fd);
    }
    if (publish === 'create') linkSync(temporary, file);
    else {
      renameSync(temporary, file);
      renamed = true;
    }
  } finally {
    if (!renamed) {
      // 暂存清理失败不能掩盖写入错误，也不能把已发布的文件报成未写入。
      try {
        unlinkSync(temporary);
      } catch {
        // 保留暂存文件供排查。
      }
    }
  }
}
