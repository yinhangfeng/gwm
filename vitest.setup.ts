/**
 * 全局测试隔离：任何测试都不得读写真实家目录、真实回收站或真实 sweep 状态目录。
 *
 * - HOME 指向临时目录：隔离 ~/.gwm-config.json、~/.gwm-sweep.json、git 全局配置等。
 * - XDG_DATA_HOME 指向临时目录：隔离 Linux freedesktop 回收站（`$XDG_DATA_HOME/Trash`）。
 * - SWEEP_STATE_ROOT 指向临时目录：隔离默认 sweep 状态（`~/.gwm-sweep-<host hash>`）。
 * - GIT_CONFIG_GLOBAL / GIT_CONFIG_SYSTEM 指向空配置：避免继承本机 Git 身份与别名。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';

const base = mkdtempSync(join(tmpdir(), 'gwm-test-env-'));
const home = join(base, 'home');
const xdgData = join(base, 'xdg-data');
const state = join(base, 'sweep-state');
const gitConfig = join(base, 'gitconfig');

mkdirSync(home, { recursive: true, mode: 0o700 });
mkdirSync(xdgData, { recursive: true, mode: 0o700 });
mkdirSync(state, { recursive: true, mode: 0o700 });
writeFileSync(gitConfig, '');

process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.XDG_DATA_HOME = xdgData;
process.env.SWEEP_STATE_ROOT = state;
process.env.GIT_CONFIG_GLOBAL = gitConfig;
process.env.GIT_CONFIG_SYSTEM = '/dev/null';

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});
