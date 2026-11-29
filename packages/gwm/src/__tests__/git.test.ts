import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { git } from '../git.js';

/**
 * 构造一个引用数量很大的 bare 远端。
 *
 * 用 `update-ref --stdin` 批量写入 merge-request 引用，模拟真实远端
 * （例如 acme/big-repo 有 2.8 万个 MR 引用）导致 ls-remote 输出超过 1 MiB 的场景。
 */

function createBigRefsRemote(root: string, count: number, segmentLength = 200): string {
  const source = join(root, 'source');
  mkdirSync(source, { recursive: true });
  git(['init', '-b', 'main'], { cwd: source });
  git(['config', 'user.name', 'gwm test'], { cwd: source });
  git(['config', 'user.email', 'gwm-test@example.com'], { cwd: source });
  writeFileSync(join(source, 'README.md'), '# repo\n');
  git(['add', 'README.md'], { cwd: source });
  git(['commit', '-m', 'init'], { cwd: source });

  const remote = join(root, 'remote.git');
  git(['clone', '--bare', source, remote]);
  const oid = git(['rev-parse', 'HEAD'], { cwd: source }).stdout;
  // A unique long path segment per ref keeps the ref count low while the total
  // output still crosses the 1 MiB maxBuffer boundary this fixture exercises:
  // 4000 refs x 200-char unique segment = ~1.03 MiB in ~0.25s, versus 18k short
  // refs = ~1.3 MiB but ~3.4s locally and >220s on a slow CI runner (the ref
  // FILES are what cost time, and the test only needs the output SIZE).
  const updates = Array.from({ length: count }, (_, index) => {
    const filler = Array.from({ length: segmentLength }, (_, offset) =>
      String.fromCharCode(97 + (((index * 7 + offset) % 26) + 1) - 1),
    ).join('');
    return `update refs/merge-requests/${index}/${filler}/head ${oid}\n`;
  }).join('');
  const proc = spawnSync('git', ['update-ref', '--stdin'], {
    cwd: remote,
    input: updates,
    encoding: 'utf8',
  });
  expect(proc.status, proc.stderr).toBe(0);
  return pathToFileURL(remote).href;
}

it('raw Git output preserves filename whitespace and NUL delimiters without changing default trimming', () => {
  const root = mkdtempSync(join(tmpdir(), 'gwm-git-raw-'));
  try {
    git(['init', '-b', 'main'], { cwd: root });
    writeFileSync(join(root, ' leading.txt'), 'keep');
    writeFileSync(join(root, 'trailing \n'), 'keep');
    expect(git(['ls-files', '--others', '-z'], { cwd: root, raw: true }).stdout).toBe(
      ' leading.txt\0trailing \n\0',
    );
    expect(git(['rev-parse', '--show-toplevel'], { cwd: root }).stdout).toBe(root);
    expect(git(['rev-parse', '--show-toplevel'], { cwd: root, raw: true }).stdout).toBe(
      `${root}\n`,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('reads git output larger than the default 1 MiB maxBuffer without truncation', () => {
  const root = mkdtempSync(join(tmpdir(), 'gwm-git-big-output-'));
  try {
    const url = createBigRefsRemote(root, 5000);
    // 默认 maxBuffer 只有 1 MiB；这里输出约 1.30 MiB（5000 refs），必须完整读到。
    // 余量刻意保持很小，正是要证明跨过 1 MiB 边界时不会被截断。
    const res = git(['ls-remote', '--symref', url]);
    expect(res.status).toBe(0);
    expect(res.stdout.length).toBeGreaterThan(1024 * 1024);
    expect(res.stdout).toContain('refs/merge-requests/4999/');
    expect(res.stdout).toContain('refs/heads/main');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 60000);

it('reports buffer overflow as a diagnosable output-overflow failure instead of a bare git failure', () => {
  const root = mkdtempSync(join(tmpdir(), 'gwm-git-overflow-'));
  try {
    const url = createBigRefsRemote(root, 5000);
    // 注入极小的 maxBuffer 触发 ENOBUFS；生产路径默认 64 MiB，不会走到这里。
    expect(() => git(['ls-remote', '--symref', url], { maxBuffer: 1024 })).toThrowError(
      expect.objectContaining({
        code: 'GIT_FAILED',
        message: expect.stringContaining('输出超过缓冲上限'),
        details: expect.objectContaining({ argv: ['git', 'ls-remote', '--symref', url] }),
      }),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 60000);
