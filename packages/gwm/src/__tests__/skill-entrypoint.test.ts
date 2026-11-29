import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CORE_SKILL_DOC } from '../skill-doc.js';

const cliEntry = fileURLToPath(new URL('../../dev-bin/gwm-src.mjs', import.meta.url));
const skillPath = new URL('../../skill/SKILL.md', import.meta.url);

function runTopic(topic: string, json = false) {
  return spawnSync(
    process.execPath,
    [cliEntry, 'skills', 'get', topic, ...(json ? ['--json'] : [])],
    {
      encoding: 'utf8',
    },
  );
}

// Catch missing/wrong topic dispatch, broken packaged resource loading, and stdout pollution.
describe('bundled skill topic CLI', () => {
  it.each(['core', 'config', 'import', 'safety', 'sweep'])(
    'renders %s as Markdown and one JSON envelope',
    topic => {
      const plain = runTopic(topic);
      const json = runTopic(topic, true);
      expect(plain.status, plain.stderr).toBe(0);
      expect(json.status, json.stderr).toBe(0);
      const envelope = JSON.parse(json.stdout);
      expect(envelope).toEqual({
        ok: true,
        data: { name: topic, content: expect.any(String) },
        error: null,
      });
      const resource = topic === 'core' ? 'core.md' : `${topic}.md`;
      const bundled = readFileSync(
        new URL(`../../skill/references/${resource}`, import.meta.url),
        'utf8',
      );
      expect(envelope.data.content).toBe(bundled);
      expect(plain.stdout.trimEnd()).toBe(bundled.trimEnd());
      expect(bundled).toMatch(/^# gwm /u);
      expect(bundled.match(/^```/gmu)?.length ?? 0).toBeGreaterThan(0);
      expect((bundled.match(/^```/gmu)?.length ?? 0) % 2).toBe(0);
      expect(json.stderr).toBe('');
    },
  );

  it('preserves the exported core entrypoint content', () => {
    const json = runTopic('core', true);
    expect(json.status).toBe(0);
    expect(JSON.parse(json.stdout).data.content).toBe(CORE_SKILL_DOC);
  });

  it.each(['unknown', '../README', '__proto__'])(
    'refuses non-topic %s without reading arbitrary files',
    topic => {
      const result = runTopic(topic, true);
      expect(result.status).toBe(1);
      expect(JSON.parse(result.stdout)).toEqual({
        ok: false,
        data: null,
        error: expect.objectContaining({ code: 'INVALID_ARGUMENT', message: expect.any(String) }),
      });
    },
  );

  it('loads every topic reachable from the installed skill router', () => {
    const skill = readFileSync(skillPath, 'utf8');
    const metadata = skill.match(/^---\n([\s\S]*?)\n---/u)?.[1];
    expect(metadata).toMatch(/^name: gwm$/mu);
    const topics = [
      ...new Set([...skill.matchAll(/gwm skills get (\w+)/gu)].map(match => match[1])),
    ];
    expect(topics.sort()).toEqual(['config', 'core', 'import', 'safety', 'sweep']);
    for (const topic of topics) {
      const result = runTopic(topic, true);
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout).data.name).toBe(topic);
    }
  });
});
