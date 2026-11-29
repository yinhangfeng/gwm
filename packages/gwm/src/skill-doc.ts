import { readFileSync } from 'node:fs';
import { GwmError } from './errors.js';

const topics = new Set(['core', 'config', 'import', 'safety', 'sweep']);

/** Load the same resources shipped with the installed skill, in source or dist. */
export function getSkillDoc(name: string): string {
  if (!topics.has(name)) {
    throw new GwmError(
      'INVALID_ARGUMENT',
      '用法：gwm skills get <core|config|import|safety|sweep>',
    );
  }
  return readFileSync(new URL(`../skill/references/${name}.md`, import.meta.url), 'utf8');
}

/** Compatibility export for consumers of the original core entrypoint. */
export const CORE_SKILL_DOC = getSkillDoc('core');
