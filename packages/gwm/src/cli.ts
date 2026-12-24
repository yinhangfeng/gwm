#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { Command, CommanderError } from 'commander';
import {
  configAdd,
  configGetDir,
  configInit,
  configList,
  configRemove,
  configSetDefaultHost,
  configSetAlias,
  configSetDefaultCloneMode,
  configSetDir,
  configSetWorktreeEncoding,
  configShowChain,
  configUnsetAlias,
  configValidate,
} from './config-commands.js';
import type { ConfigWriteOptions, ConfigWritePreview } from './config.js';
import { GwmError, hasErrorCode } from './errors.js';
import {
  importInventory,
  importRepos,
  inventoryFromConfig,
  inventoryFromFile,
  inventoryFromList,
  inventoryFromScan,
  writeInventoryFile,
} from './import.js';
import {
  doctorRepo,
  formatRepoLine,
  fetchRepo,
  getRepo,
  getRepoStatus,
  listWorktrees,
  listRepos,
  pruneWorktrees,
  removeWorktree,
  repoPathInfo,
  switchSlotBranch,
  updateRepo,
  type DoctorResult,
  type RepoStatus,
} from './repo.js';
import { resolveRepoRef, searchRepos, type SearchReposResult } from './repo-ref.js';
import { resolveImportSpecifier, resolvePackageName, type ResolveResult } from './resolve.js';
import { installBundledSkill } from './skill-install.js';
import { getSkillDoc } from './skill-doc.js';
import type { CloneMode, RepoCategory, WorktreeEncoding } from './types.js';
import { workspaceInit } from './workspace-init.js';

interface JsonEnvelope<T> {
  ok: boolean;
  data: T | null;
  error: { code: string; message: string; details?: unknown } | null;
}

function outputJson<T>(data: T): void {
  const envelope: JsonEnvelope<T> = { ok: true, data, error: null };
  console.log(JSON.stringify(envelope, null, 2));
}

function outputJsonError(error: unknown): void {
  const envelope: JsonEnvelope<never> = {
    ok: false,
    data: null,
    error: {
      code: hasErrorCode(error) ? error.code : 'UNKNOWN_ERROR',
      message: error instanceof Error ? error.message : String(error),
      details: hasErrorCode(error) ? error.details : undefined,
    },
  };
  console.log(JSON.stringify(envelope, null, 2));
}

function wantsJson(options?: Record<string, unknown>): boolean {
  return Boolean(options?.json) || process.argv.includes('--json');
}

function addJsonOption(command: Command): Command {
  return command.option('--json', '输出稳定 JSON envelope');
}

function addCheckoutOptions(command: Command): Command {
  return command
    .option('--worktree <branch>', '指定分支绑定 worktree')
    .option('--slot <name>', '指定 slot worktree');
}

function shellQuoteArg(arg: string): string {
  if (/^[A-Za-z0-9_./:=@%+-]+$/u.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

function formatCommand(command: string[]): string {
  return command.map(shellQuoteArg).join(' ');
}

/**
 * 找出第一个非选项参数（跳过全局选项及其取值）。
 *
 * 只用于决定"要不要加载 sweep 命令树"，不参与解析：`--cwd <dir>` 是唯一的带值
 * 全局选项，其余全局开关没有取值。
 */
function firstCommandToken(argv: readonly string[]): string | undefined {
  for (let index = 2; index < argv.length; index += 1) {
    const arg = argv[index] ?? '';
    if (arg === '--') return argv[index + 1];
    if (arg === '--cwd') {
      index += 1;
      continue;
    }
    if (arg.startsWith('-')) continue;
    return arg;
  }
  return undefined;
}

/**
 * 本次调用是否需要 `sweep` 命令树。
 *
 * `sweep-commands.js` 是启动期最贵的一块（实测约 24 ms，占模块加载的一半），而
 * 只有 `gwm sweep …` 需要它。帮助输出要列全命令，所以 `-h`/`--help` 一律加载；
 * 没有子命令（顶层帮助）同理；`--version` 不需要任何命令树。
 */
/**
 * 顶层命令名；未知名字要交给 commander 生成 did-you-mean，因此需要完整命令树。
 *
 * 这是注册表的副本，方向是安全的（漏同步只会**多**加载 sweep，不会少加载），
 * 但漏同步会让 `gwm help <新命令>` 静默退化成顶层帮助。`cli-json.test.ts` 用
 * 真实注册结果校验这张表，新增命令时测试会失败。
 */
export const KNOWN_COMMANDS: ReadonlySet<string> = new Set([
  'sweep',
  'get',
  'ensure',
  'update',
  'fetch',
  'list',
  'search',
  'import',
  'export',
  'path',
  'status',
  'doctor',
  'resolve',
  'worktree',
  'switch',
  'workspace',
  'config',
  'skills',
  'help',
]);

function needsSweepCommands(argv: readonly string[]): boolean {
  if (argv.includes('-h') || argv.includes('--help')) return true;
  const token = firstCommandToken(argv);
  if (token === undefined) return !argv.includes('-V') && !argv.includes('--version');
  if (token === 'sweep') return true;
  // `gwm help` / `gwm help sweep` 都要完整命令树，否则会打印顶层帮助。
  if (token === 'help') return true;
  // 拼写错误时 commander 的 "(Did you mean sweep?)" 也依赖命令树。
  return !KNOWN_COMMANDS.has(token);
}

function readPackageVersion(): string {
  // dist/cli.js 与 package.json 同属包根，编译产物在 dist/ 下，故上溯一级
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    version?: string;
  };
  return pkg.version ?? '0.0.0';
}

/** 供测试核对命令注册表；生产入口只有 `main`。 */
export async function createProgram(): Promise<Command> {
  const program = new Command();
  program
    .name('gwm')
    .version(readPackageVersion())
    .option('--cwd <dir>', '固定配置上下文与项目目录')
    .exitOverride();
  program.hook('preAction', () => {
    const cwd = program.opts().cwd as string | undefined;
    if (cwd) {
      try {
        process.chdir(cwd);
      } catch (error) {
        throw new GwmError('INVALID_ARGUMENT', '--cwd 不是可访问的目录', {
          cwd,
          cause: error instanceof Error ? error.message : String(error),
        });
      }
    }
  });
  program.configureOutput({
    writeErr: str => {
      if (!wantsJson()) process.stderr.write(str);
    },
    outputError: str => str,
  });

  // 按需加载：只有 `gwm sweep …`（以及帮助/无子命令）需要整棵 sweep 命令树。
  if (needsSweepCommands(process.argv)) {
    const { registerSweepCommands } = await import('./sweep-commands.js');
    registerSweepCommands(program, {
      json: data => outputJson(data),
      text: text => console.log(text),
    });
  }

  // ---- 仓库操作 ----

  addJsonOption(
    program
      .command('get')
      .description('获取仓库；默认返回 primary，可按 --worktree 或 --slot 创建 worktree')
      .argument('<repo-ref>', 'Git URL、exact repo、group/repo 或 host/group/repo')
      .option('--worktree <branch>', '创建绑定该分支的 worktree（如需会先 clone primary）')
      .option('--slot <name>', '创建可切换分支的命名 slot worktree（如需会先 clone primary）')
      .option('--branch <branch>', '仅配合 --slot：指定 slot 中要新建或获取的目标分支')
      .option('--from <branch>', '从已有分支切出目标分支；需配合 --worktree 或 --slot --branch'),
  ).action((url: string, options: Record<string, unknown>) => {
    const branch = resolveGetBranch(options);
    const repoRef = resolveRepoRef(url);
    const result = getRepo(repoRef.gitUrl, branch, undefined, {
      slot: options.slot as string | undefined,
      from: options.from as string | undefined,
    });
    if (wantsJson(options)) {
      outputJson(result);
      return;
    }
    if (result.created) {
      console.log(`已获取 ${url} [${result.checkoutKind}:${result.branch}]`);
    } else {
      console.log(
        `已存在 ${url} [${result.checkoutKind}:${result.branch}]（未更新，如需更新执行 gwm update）`,
      );
    }
    console.log(result.path);
  });

  addJsonOption(
    addCheckoutOptions(
      program
        .command('ensure')
        .description('按已配置或可精确解析的 repo-ref 获取仓库')
        .argument('<repo-ref>', 'Git URL、exact repo、group/repo 或 host/group/repo'),
    )
      .option('--branch <branch>', '仅配合 --slot：目标分支')
      .option('--from <branch>', '从已有分支切出目标分支'),
  ).action((ref: string, options: Record<string, unknown>) => {
    const branch = resolveGetBranch(options);
    const slot = options.slot as string | undefined;
    const repoRef = resolveRepoRef(ref);
    const result = getRepo(repoRef.gitUrl, branch, undefined, {
      slot,
      from: options.from as string | undefined,
    });
    const data = { ...result, repoRef };
    if (wantsJson(options)) {
      outputJson(data);
      return;
    }
    console.log(result.path);
  });

  addJsonOption(
    addCheckoutOptions(
      program
        .command('update')
        .description('安全更新到远端；dirty worktree 默认拒绝，--force 才 reset --hard')
        .argument('<repo-ref>', 'Git URL、exact repo、group/repo 或 host/group/repo'),
    ).option('--force', '允许丢弃 dirty worktree 的本地改动并强制 reset'),
  ).action((repoRefInput: string, options: Record<string, unknown>) => {
    const { branch, slot } = resolveCheckoutTarget(options);
    const repoRef = resolveRepoRef(repoRefInput);
    if (!repoRef.cloned) {
      throw new GwmError('REPO_MISSING', `仓库尚未获取，无法更新: ${repoRefInput}`, {
        repoRef: repoRefInput,
        gitUrl: repoRef.gitUrl,
        repoRoot: repoRef.repoRoot,
      });
    }
    const result = updateRepo(repoRef.gitUrl, branch, undefined, {
      force: Boolean(options.force),
      slot,
    });
    if (wantsJson(options)) {
      outputJson(result);
      return;
    }
    console.log(`已更新 ${repoRef.gitUrl} [${result.branch}] 到远端最新`);
    if (result.forced && result.dirty) {
      console.log('注意：已按 --force 丢弃更新前的本地改动。');
    }
    console.log(result.path);
  });

  addJsonOption(
    program.command('fetch').description('只更新远端引用，不改变 checkout').argument('<repo-ref>'),
  ).action((ref: string, options: Record<string, unknown>) => {
    const repoRef = resolveRepoRef(ref);
    const result = fetchRepo(repoRef.gitUrl);
    if (wantsJson(options)) outputJson(result);
    else console.log(result.primary);
  });

  addJsonOption(
    program.command('list').description('列出符合 gwm 布局的已 clone 仓库（扫描 cloneDir）'),
  ).action((options: Record<string, unknown>) => {
    const repos = listRepos().sort((a, b) => a.path.localeCompare(b.path));
    if (wantsJson(options)) {
      outputJson({ repos });
      return;
    }
    if (repos.length === 0) {
      console.log('（无已托管仓库）');
      return;
    }
    for (const r of repos) {
      console.log(formatRepoLine(r));
    }
  });

  addJsonOption(
    program.command('search').description('搜索本地已管理仓库候选').argument('<query>'),
  ).action((query: string, options: Record<string, unknown>) => {
    const result = searchRepos(query);
    if (wantsJson(options)) {
      outputJson(result);
      return;
    }
    console.log(formatSearchText(result));
  });

  addJsonOption(
    program
      .command('import')
      .description('从目录、文件或当前配置导入仓库到 gwm cloneDir')
      .argument('[sourceDir]', '源目录')
      .option('--scan <dir>', '扫描目录并导入（等价于位置参数 sourceDir）')
      .option('--file <file>', '从 inventory v1 或 .gwm-config.json 风格文件导入')
      .option('--config', '从当前生效配置 repos 批量导入')
      .option('--dry-run', '只输出导入计划，不创建目标仓库或 worktree')
      .option('--max-depth <n>', '扫描最大深度，默认 8')
      .option('--mode <mode>', '临时使用布局模式：standard | grouped（不写配置）'),
  ).action((sourceDir: string | undefined, options: Record<string, unknown>) => {
    const maxDepth = parseNonnegativeInteger(options.maxDepth, '--max-depth');
    const importOptions = {
      dryRun: Boolean(options.dryRun),
      maxDepth,
      mode: options.mode as CloneMode | undefined,
    };
    const sources = [sourceDir, options.scan, options.file, options.config ? 'config' : undefined]
      .filter(value => value !== undefined)
      .filter(Boolean);
    if (sources.length !== 1) {
      throw new GwmError(
        'INVALID_ARGUMENT',
        'import 需要且只能提供一个来源：<sourceDir>、--scan、--file 或 --config',
      );
    }
    const result = options.file
      ? importInventory(inventoryFromFile(options.file as string), {
          ...importOptions,
          sourceLabel: options.file as string,
        })
      : options.config
        ? importInventory(inventoryFromConfig(), { ...importOptions, sourceLabel: 'config' })
        : importRepos((options.scan as string | undefined) ?? sourceDir!, importOptions);
    if (result.status !== 'completed') process.exitCode = 1;
    if (wantsJson(options)) {
      if (result.status === 'completed') outputJson(result);
      else
        console.log(
          JSON.stringify(
            {
              ok: false,
              data: result,
              error: {
                code: 'IMPORT_FAILED',
                message: '部分或全部仓库导入失败',
                details: { failed: result.failed, status: result.status },
              },
            },
            null,
            2,
          ),
        );
      return;
    }
    console.log(
      `扫描 ${result.scannedSources} 个源仓库，导入 ${result.imported} 个，已存在 ${result.alreadyExists} 个，跳过 ${result.skipped} 个，失败 ${result.failed} 个。`,
    );
  });

  addJsonOption(
    program
      .command('export')
      .description('导出仓库清单为 inventory v1 文件')
      .argument('<outputFile>', '输出文件')
      .option('--config', '导出当前生效配置 repos')
      .option('--list', '导出当前已管理仓库')
      .option('--scan <dir>', '扫描目录并导出')
      .option('--force', '允许覆盖已存在清单'),
  ).action((outputFile: string | undefined, options: Record<string, unknown>) => {
    const sources = [
      options.config ? 'config' : undefined,
      options.list ? 'list' : undefined,
      options.scan,
    ]
      .filter(value => value !== undefined)
      .filter(Boolean);
    if (sources.length !== 1) {
      throw new GwmError(
        'INVALID_ARGUMENT',
        'export 需要且只能提供一个来源：--config、--list 或 --scan <dir>',
      );
    }
    const inventory = options.config
      ? inventoryFromConfig()
      : options.list
        ? inventoryFromList()
        : inventoryFromScan(options.scan as string);
    const written = writeInventoryFile(inventory, outputFile!, { force: Boolean(options.force) });
    if (wantsJson(options)) {
      outputJson({ outputFile, inventory: written });
      return;
    }
    console.log(`已导出 ${written.repos.length} 个仓库到 ${outputFile}`);
  });

  addJsonOption(
    addCheckoutOptions(
      program
        .command('path')
        .description('打印仓库或指定 worktree 的本地路径')
        .argument('<repo-ref>', 'Git URL、exact repo、group/repo 或 host/group/repo'),
    ).option('--branch <branch>', '仅配合 --slot：缺失 slot 的已知目标分支'),
  ).action((url: string, options: Record<string, unknown>) => {
    const { branch, slot } = resolveCheckoutTarget(options);
    const repoRef = resolveRepoRef(url);
    const info = repoPathInfo(repoRef.gitUrl, branch, undefined, { slot });
    if (wantsJson(options)) {
      outputJson({ ...info, repoRef });
      return;
    }
    console.log(info.path);
  });

  addJsonOption(
    addCheckoutOptions(
      program
        .command('status')
        .description('检查 gwm 仓库布局、worktree 注册与 dirty 状态')
        .argument('<repo-ref>', 'Git URL、exact repo、group/repo 或 host/group/repo'),
    )
      .option('--branch <branch>', '仅配合 --slot：缺失 slot 的已知目标分支')
      .option('--refresh', '先 fetch 远端引用，不改变 checkout'),
  ).action((url: string, options: Record<string, unknown>) => {
    const { branch, slot } = resolveCheckoutTarget(options);
    const repoRef = resolveRepoRef(url);
    const status = {
      ...getRepoStatus(repoRef.gitUrl, branch, undefined, {
        slot,
        refresh: Boolean(options.refresh),
      }),
      repoRef,
    };
    if (wantsJson(options)) {
      outputJson(status);
      return;
    }
    console.log(formatStatusText(status));
  });

  addJsonOption(
    addCheckoutOptions(
      program
        .command('doctor')
        .description('诊断 gwm 仓库异常并给出非破坏性建议')
        .argument('<repo-ref>', 'Git URL、exact repo、group/repo 或 host/group/repo'),
    ).option('--branch <branch>', '仅配合 --slot：缺失 slot 的已知目标分支'),
  ).action((url: string, options: Record<string, unknown>) => {
    const { branch, slot } = resolveCheckoutTarget(options);
    const repoRef = resolveRepoRef(url);
    const diagnosis = doctorRepo(repoRef.gitUrl, branch, undefined, { slot });
    const output = {
      ...diagnosis,
      status: { ...diagnosis.status, repoRef },
    };
    if (wantsJson(options)) {
      outputJson(output);
      return;
    }
    console.log(formatDoctorText(output));
  });

  addJsonOption(
    program
      .command('resolve')
      .description('从配置中的 packages 元数据解析 package/import 对应仓库')
      .option('--package <name>', '按 npm package 名精确解析')
      .option('--import <specifier>', '按 import specifier 最长 package 前缀解析'),
  ).action((options: Record<string, unknown>) => {
    const packageName = options.package as string | undefined;
    const importSpecifier = options.import as string | undefined;
    if (Boolean(packageName) === Boolean(importSpecifier)) {
      throw new GwmError(
        'INVALID_ARGUMENT',
        'resolve 需要且只能提供 --package <name> 或 --import <specifier>',
      );
    }
    const result = packageName
      ? resolvePackageName(packageName)
      : resolveImportSpecifier(importSpecifier!);
    if (wantsJson(options)) {
      outputJson(result);
      return;
    }
    console.log(formatResolveText(result));
  });

  const worktree = program.command('worktree').description('worktree 生命周期管理');
  addJsonOption(
    worktree
      .command('list')
      .description('列出仓库 primary、branch worktree 与 slot worktree')
      .argument('<repo-ref>', 'Git URL、exact repo、group/repo 或 host/group/repo'),
  ).action((ref: string, options: Record<string, unknown>) => {
    const repoRef = resolveRepoRef(ref);
    const result = { ...listWorktrees(repoRef.gitUrl), repoRef };
    if (wantsJson(options)) outputJson(result);
    else console.log(JSON.stringify(result, null, 2));
  });

  addJsonOption(
    addCheckoutOptions(
      worktree
        .command('remove')
        .description('删除 branch/slot worktree：按名字或按目录')
        .argument('<repo-ref>', 'Git URL、exact repo、group/repo 或 host/group/repo')
        .argument('[dir]', '按路径删除，语义同 git worktree remove <path>'),
    )
      .option('--force', '允许删除 dirty worktree 或无 ref 保护的 detached 提交')
      .option('--path <dir>', '等价的位置参数写法，便于脚本显式表达'),
  ).action((ref: string, dir: string | undefined, options: Record<string, unknown>) => {
    const { branch, slot } = resolveCheckoutTarget(options);
    const path = dir ?? (options.path as string | undefined);
    if (dir && options.path) {
      throw new GwmError('INVALID_ARGUMENT', '位置参数 dir 与 --path 只能选择其一');
    }
    if (!branch && !slot && !path) {
      throw new GwmError('INVALID_ARGUMENT', 'worktree remove 需要 --worktree、--slot 或目录路径');
    }
    const repoRef = resolveRepoRef(ref);
    const result = {
      ...removeWorktree(repoRef.gitUrl, branch, undefined, {
        slot,
        path,
        force: Boolean(options.force),
      }),
      repoRef,
    };
    if (wantsJson(options)) outputJson(result);
    else console.log(result.path);
  });

  addJsonOption(
    worktree
      .command('prune')
      .description('清理 stale worktree 注册信息与孤儿身份元数据')
      .argument('<repo-ref>', 'Git URL、exact repo、group/repo 或 host/group/repo')
      .option('--dry-run', '预览候选，不清理记录')
      .option('--force', '显式允许清理未保护 detached HEAD')
      .option('--purge-orphans', '删除已失去注册 worktree 的孤儿身份元数据'),
  ).action((ref: string, options: Record<string, unknown>) => {
    const repoRef = resolveRepoRef(ref);
    const result = {
      ...pruneWorktrees(repoRef.gitUrl, undefined, {
        dryRun: Boolean(options.dryRun),
        force: Boolean(options.force),
        purgeOrphans: Boolean(options.purgeOrphans),
      }),
      repoRef,
    };
    if (wantsJson(options)) outputJson(result);
    else {
      console.log(result.primary);
      for (const orphan of result.orphanIdentities) {
        const label =
          orphan.path ??
          `${orphan.file}${orphan.reason === 'unreadable' ? '（元数据无法解析）' : ''}`;
        console.log(`${result.purgedOrphans ? 'purged' : 'orphan'}: ${label}`);
      }
    }
  });

  addJsonOption(
    program
      .command('switch')
      .description('切换已有 slot worktree 的分支')
      .argument('<repo-ref>', 'Git URL、exact repo、group/repo 或 host/group/repo')
      .requiredOption('--slot <name>', '目标 slot worktree')
      .requiredOption('--branch <branch>', '目标分支')
      .option('--from <branch>', '从已有分支切出目标新分支')
      .option('--force', '丢弃 tracked 改动后切换；不 clean 未跟踪文件，冲突仍失败'),
  ).action((ref: string, options: Record<string, unknown>) => {
    const repoRef = resolveRepoRef(ref);
    const result = {
      ...switchSlotBranch(
        repoRef.gitUrl,
        options.slot as string,
        options.branch as string,
        undefined,
        {
          from: options.from as string | undefined,
          force: Boolean(options.force),
        },
      ),
      repoRef,
    };
    if (wantsJson(options)) outputJson(result);
    else console.log(result.path);
  });

  const workspace = program.command('workspace').description('多仓库工作区管理');
  addJsonOption(
    workspace
      .command('init')
      .description('在当前目录初始化多仓库工作区，保留已有配置和指南')
      .option('--dry-run', '只校验并预览，不写入工作区'),
  ).action((options: Record<string, unknown>) => {
    const result = workspaceInit(process.cwd(), Boolean(options.dryRun));
    if (wantsJson(options)) {
      outputJson(result);
      return;
    }
    if (result.created.length === 0) console.log(`工作区已就绪：${result.root}`);
    for (const file of result.created)
      console.log(`${result.dryRun ? '将创建' : '已创建'} ${file}`);
    for (const file of result.kept) console.log(`保留 ${file}`);
  });

  // ---- 配置管理 ----

  const config = program.command('config').description('配置管理');
  addJsonOption(
    config
      .command('init')
      .description('显式初始化配置文件；默认写入 HOME 全局配置，随包 preset.json 会并入默认值')
      .option('--preset <name>', '初始化模板：default', 'default')
      .option('--local', '写入当前目录最近的本地 .gwm-config.json')
      .option('--force', '覆盖已有配置文件')
      .option('--dry-run', '校验并预览，不写配置'),
  ).action((options: Record<string, unknown>) => {
    const mutation = configMutation(options);
    const result = configInit({
      ...mutation.writeOptions,
      preset: options.preset as 'default' | undefined,
      local: Boolean(options.local),
      force: Boolean(options.force),
    });
    if (wantsJson(options)) outputJson(mutation.result(result));
    else if (!options.dryRun) console.log(`已初始化 ${result.file}`);
  });

  addConfigWriteOptions(
    addJsonOption(config.command('add').description('新增或更新仓库配置').argument('<url>')),
  ).action((url: string, options: Record<string, unknown>) => {
    if (options.clearPackages && options.package)
      throw new GwmError('INVALID_ARGUMENT', '--clear-packages 与 --package 互斥');
    const packages = options.clearPackages
      ? []
      : options.package
        ? ([] as string[]).concat(options.package as string | string[])
        : undefined;
    const mutation = configMutation(options);
    const file = configAdd(
      url,
      {
        branch: options.branch as string | undefined,
        desc: options.desc as string | undefined,
        category: options.category as RepoCategory | undefined,
        packages,
        cloneNote: options.cloneNote as string | undefined,
        cloneMode: options.cloneMode as CloneMode | undefined,
        worktreeEncoding: options.worktreeEncoding as WorktreeEncoding | undefined,
      },
      Boolean(options.global),
      undefined,
      mutation.writeOptions,
    );
    if (wantsJson(options)) outputJson(mutation.result({ file }));
    else if (!options.dryRun) console.log(`已写入 ${file}`);
  });

  addJsonOption(
    config
      .command('remove')
      .description('删除仓库配置')
      .argument('<url>')
      .option('--global', '写入 HOME 全局配置')
      .option('--dry-run', '校验并预览，不写配置'),
  ).action((url: string, options: Record<string, unknown>) => {
    const mutation = configMutation(options);
    const result = configRemove(url, Boolean(options.global), undefined, mutation.writeOptions);
    if (wantsJson(options)) outputJson(mutation.result(result));
    else if (!options.dryRun)
      console.log(result.removed ? `已从 ${result.file} 删除` : `${result.file} 中未找到该条目`);
  });

  addJsonOption(config.command('list').description('列出当前生效配置')).action(
    (options: Record<string, unknown>) => {
      const currentConfig = configList();
      if (wantsJson(options)) outputJson(currentConfig);
      else console.log(JSON.stringify(currentConfig, null, 2));
    },
  );

  addJsonOption(
    config
      .command('set-alias')
      .description('设置 host 或 host/owner 组路径 alias')
      .argument('<key>', 'host 或 host/owner 组前缀')
      .argument('<short>', '路径替代值；空串表示省略该前缀层')
      .option('--global', '写入 HOME 全局配置')
      .option('--dry-run', '校验并预览，不写配置'),
  ).action((key: string, short: string, options: Record<string, unknown>) => {
    const mutation = configMutation(options);
    const file = configSetAlias(
      key,
      short,
      Boolean(options.global),
      undefined,
      mutation.writeOptions,
    );
    if (wantsJson(options)) outputJson(mutation.result({ file }));
    else if (!options.dryRun) console.log(`已写入 ${file}`);
  });

  addJsonOption(
    config
      .command('unset-alias')
      .description('删除 host 或 host/owner 组路径 alias')
      .argument('<key>', 'host 或 host/owner 组前缀')
      .option('--global', '写入 HOME 全局配置')
      .option('--dry-run', '校验并预览，不写配置'),
  ).action((key: string, options: Record<string, unknown>) => {
    const mutation = configMutation(options);
    const result = configUnsetAlias(key, Boolean(options.global), undefined, mutation.writeOptions);
    if (wantsJson(options)) outputJson(mutation.result(result));
    else if (!options.dryRun)
      console.log(result.removed ? `已从 ${result.file} 删除` : `${result.file} 中未找到该 alias`);
  });

  addJsonOption(
    config
      .command('set-dir')
      .description('设置 cloneDir')
      .argument('<path>')
      .option('--global', '写入 HOME 全局配置')
      .option('--dry-run', '校验并预览，不写配置'),
  ).action((path: string, options: Record<string, unknown>) => {
    const mutation = configMutation(options);
    const file = configSetDir(path, Boolean(options.global), undefined, mutation.writeOptions);
    if (wantsJson(options)) outputJson(mutation.result({ file }));
    else if (!options.dryRun) console.log(`已写入 ${file}`);
  });

  addJsonOption(
    config
      .command('set-default-host')
      .description('设置 defaultHost')
      .argument('<host>')
      .option('--global', '写入 HOME 全局配置')
      .option('--dry-run', '校验并预览，不写配置'),
  ).action((host: string, options: Record<string, unknown>) => {
    const mutation = configMutation(options);
    const file = configSetDefaultHost(
      host,
      Boolean(options.global),
      undefined,
      mutation.writeOptions,
    );
    if (wantsJson(options)) outputJson(mutation.result({ file }));
    else if (!options.dryRun) console.log(`已写入 ${file}`);
  });

  addJsonOption(
    config
      .command('set-clone-mode')
      .description('设置默认仓库布局模式')
      .argument('<mode>')
      .option('--global', '写入 HOME 全局配置')
      .option('--dry-run', '校验并预览，不写配置'),
  ).action((mode: string, options: Record<string, unknown>) => {
    const mutation = configMutation(options);
    const file = configSetDefaultCloneMode(
      mode as CloneMode,
      Boolean(options.global),
      undefined,
      mutation.writeOptions,
    );
    if (wantsJson(options)) outputJson(mutation.result({ file }));
    else if (!options.dryRun) console.log(`已写入 ${file}`);
  });

  addJsonOption(
    config
      .command('set-worktree-encoding')
      .description('设置 worktree 路径编码；不迁移已有目录')
      .argument('<encoding>')
      .option('--global', '写入 HOME 全局配置')
      .option('--dry-run', '校验并预览，不写配置'),
  ).action((encoding: string, options: Record<string, unknown>) => {
    const mutation = configMutation(options);
    const file = configSetWorktreeEncoding(
      encoding as WorktreeEncoding,
      Boolean(options.global),
      undefined,
      mutation.writeOptions,
    );
    if (wantsJson(options)) outputJson(mutation.result({ file }));
    else if (!options.dryRun) console.log(`已写入 ${file}`);
  });

  addJsonOption(config.command('get-dir').description('输出当前生效 cloneDir')).action(
    (options: Record<string, unknown>) => {
      const cloneDir = configGetDir();
      if (wantsJson(options)) outputJson({ cloneDir });
      else console.log(cloneDir);
    },
  );

  addJsonOption(config.command('validate').description('校验当前配置链')).action(
    (options: Record<string, unknown>) => {
      const result = configValidate();
      if (wantsJson(options)) outputJson(result);
      else console.log('配置有效');
    },
  );

  addJsonOption(config.command('show-chain').description('输出配置发现链')).action(
    (options: Record<string, unknown>) => {
      const result = configShowChain();
      if (wantsJson(options)) outputJson(result);
      else console.log(JSON.stringify(result, null, 2));
    },
  );

  // ---- skill 文档 ----

  const skills = program.command('skills').description('内置文档');
  addJsonOption(skills.command('get').description('输出内置文档').argument('<name>')).action(
    (name: string, options: Record<string, unknown>) => {
      const content = getSkillDoc(name);
      if (wantsJson(options)) outputJson({ name, content });
      else console.log(content);
    },
  );
  addJsonOption(
    skills
      .command('install')
      .description('调用 npx skills 安装 gwm 引导 skill')
      .option('--dry-run', '只打印将执行的 npx skills 命令')
      .option('--scope <scope>', '安装范围 user | project；兼容默认 user')
      .option('--agent <agent>', '目标 agent；兼容默认所有 agent')
      .allowUnknownOption(true)
      .allowExcessArguments(true),
  ).action((options: Record<string, unknown>, command: Command) => {
    const passthroughArgs = command.args;
    const result = installBundledSkill({
      dryRun: Boolean(options.dryRun),
      passthroughArgs,
      scope: options.scope as 'user' | 'project' | undefined,
      agent: options.agent as string | undefined,
      cwd: process.cwd(),
    });
    if (wantsJson(options)) outputJson(result);
    else console.log(formatCommand(result.command));
  });

  return program;
}

function parseNonnegativeInteger(value: unknown, flag: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^\d+$/u.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new GwmError('INVALID_ARGUMENT', `${flag} 必须是非负安全整数`, { value });
  }
  return Number(value);
}

function configMutation(options: Record<string, unknown>): {
  writeOptions: ConfigWriteOptions;
  result: <T>(data: T) => T | (T & ConfigWritePreview);
} {
  let preview: ConfigWritePreview | undefined;
  return {
    writeOptions: {
      startDir: process.cwd(),
      dryRun: Boolean(options.dryRun),
      onPreview: value => {
        preview = value;
        if (options.dryRun && !wantsJson(options)) console.log(JSON.stringify(value, null, 2));
      },
    },
    result: data => (preview ? { ...data, ...preview } : data),
  };
}

function addConfigWriteOptions(command: Command): Command {
  return command
    .option('--branch <branch>', '偏好分支：未显式传 branch 时优先使用')
    .option('--desc <desc>', '描述')
    .option('--category <category>', '分类：backend | internal | opensource')
    .option('--package <package>', 'npm 包名，可重复', collectOption)
    .option('--clear-packages', '显式清空关联包列表')
    .option('--clone-note <note>', 'clone 说明：权限、代理或 sparse clone 提示')
    .option('--clone-mode <mode>', '仓库布局模式：standard | grouped')
    .option('--worktree-encoding <encoding>', 'worktree 路径编码：legacy | escaped')
    .option('--global', '写入 HOME 全局配置')
    .option('--dry-run', '校验并预览，不写配置');
}

function collectOption(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

/**
 * 解析 get 的 checkout 目标分支：
 * - 默认（无 --worktree / --slot）返回 undefined，即 primary；
 * - --worktree 与 --slot 互斥；
 * - --from 表示从已有分支切出目标分支，必须配合目标分支；
 * - slot 的目标分支由 --branch 指定，slot 名只决定目录。
 */
function resolveGetBranch(options: Record<string, unknown>): string | undefined {
  const worktree = options.worktree as string | undefined;
  const slot = options.slot as string | undefined;
  const branch = options.branch as string | undefined;
  const from = options.from as string | undefined;
  if (worktree && slot) {
    throw new GwmError('INVALID_ARGUMENT', '--worktree 与 --slot 互斥，只能选择其一');
  }
  if (branch && !slot) {
    throw new GwmError('INVALID_ARGUMENT', '--branch 只能配合 --slot 使用');
  }
  if (from && !worktree && !branch) {
    throw new GwmError('INVALID_ARGUMENT', '--from 需要配合目标分支使用');
  }
  if (slot && from && !branch) {
    throw new GwmError('INVALID_ARGUMENT', '--slot --from 需要通过 --branch 指定目标分支');
  }
  if (slot) return branch;
  return worktree;
}

/**
 * 解析查询/更新类命令的 checkout 目标：
 * - --worktree 与 --slot 互斥；
 * - 未传两者时定位 primary。
 */
function resolveCheckoutTarget(options: Record<string, unknown>): {
  branch: string | undefined;
  slot: string | undefined;
} {
  const worktree = options.worktree as string | undefined;
  const slot = options.slot as string | undefined;
  if (worktree && slot) {
    throw new GwmError('INVALID_ARGUMENT', '--worktree 与 --slot 互斥，只能选择其一');
  }
  const branch = options.branch as string | undefined;
  if (branch && !slot) throw new GwmError('INVALID_ARGUMENT', '--branch 只能配合 --slot 使用');
  return { branch: slot ? branch : worktree, slot };
}

function formatStatusText(status: RepoStatus): string {
  const lines = [
    `URL: ${status.url}`,
    `Checkout: ${status.checkoutKind}`,
    `Branch: ${status.branch}`,
    `Upstream: ${status.upstream ?? 'none'}`,
    `Ahead/behind: ${status.ahead ?? 0}/${status.behind ?? 0}`,
    `Primary: ${status.primary}`,
    `Repo root: ${status.repoRoot}`,
    `Worktree: ${status.worktree}`,
    `Layout: ${status.layout.valid ? 'OK' : `异常（${status.layout.reason ?? '未知原因'}）`}`,
    `Worktree registered: ${status.worktreeStatus.registered ? 'yes' : 'no'}`,
    `Dirty: ${status.dirty ? 'yes' : 'no'}`,
  ];
  if (status.issues.length > 0) {
    lines.push('Issues:');
    for (const issue of status.issues) lines.push(`- ${issue.code}: ${issue.message}`);
  }
  return lines.join('\n');
}

function formatDoctorText(diagnosis: DoctorResult): string {
  const lines = [
    formatStatusText(diagnosis.status),
    '',
    `Healthy: ${diagnosis.healthy ? 'yes' : 'no'}`,
    'Recommendations:',
  ];
  for (const item of diagnosis.recommendations) {
    lines.push(`- ${item.code}: ${item.message}`);
    if (item.command) lines.push(`  建议命令: ${item.command}`);
  }
  return lines.join('\n');
}

function formatResolveText(result: ResolveResult): string {
  const lines = [
    `Git URL: ${result.gitUrl}`,
    `Package: ${result.packageName}`,
    `Repo root: ${result.repoRoot}`,
  ];
  if (result.branch) lines.push(`Branch: ${result.branch}`);
  if (result.worktree) lines.push(`Worktree: ${result.worktree}`);
  if (result.importSubpath) lines.push(`Import subpath: ${result.importSubpath}`);
  if (result.repo.description) lines.push(`Description: ${result.repo.description}`);
  if (result.repo.category) lines.push(`Category: ${result.repo.category}`);
  return lines.join('\n');
}

function formatSearchText(result: SearchReposResult): string {
  if (result.matches.length === 0) return `未找到匹配仓库: ${result.query}`;
  return result.matches
    .map(
      item =>
        `${item.host}/${item.owner}/${item.repo}\t${item.remote ?? item.gitUrl}\t${item.path}`,
    )
    .join('\n');
}

function normalizeCommanderError(error: CommanderError): GwmError {
  return new GwmError('INVALID_ARGUMENT', error.message.replace(/^error: /, ''));
}

/**
 * 统一错误处理：打印友好信息并设置退出码。
 */
async function main(): Promise<void> {
  try {
    const program = await createProgram();
    await program.parseAsync(process.argv);
  } catch (error) {
    if (
      error instanceof CommanderError &&
      (error.code === 'commander.helpDisplayed' ||
        error.code === 'commander.help' ||
        error.code === 'commander.version')
    ) {
      // --help / --version 由 commander 自行输出内容，这里仅正常退出，避免重复打印
      process.exitCode = 0;
      return;
    }
    const normalized = error instanceof CommanderError ? normalizeCommanderError(error) : error;
    if (wantsJson()) {
      outputJsonError(normalized);
    } else {
      console.error(normalized instanceof Error ? normalized.message : String(normalized));
    }
    process.exitCode = 1;
  }
}

await main();
