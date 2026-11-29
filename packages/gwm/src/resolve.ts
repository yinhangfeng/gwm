import { loadConfig } from './config.js';
import { GwmError } from './errors.js';
import { resolveRepo } from './repo.js';
import { primaryDir } from './paths.js';
import type { CloneMode, RepoEntry, WorktreeEncoding } from './types.js';

/** resolve 命令匹配结果。 */
export interface ResolveResult {
  kind: 'package' | 'import';
  query: string;
  gitUrl: string;
  packageName: string;
  importSubpath?: string;
  repo: RepoEntry;
  cloneMode: CloneMode;
  branch?: string;
  preferredBranch?: string;
  primary: string;
  repoRoot: string;
  worktree?: string;
}

interface PackageCandidate {
  gitUrl: string;
  packageName: string;
  entry: RepoEntry;
}

/** 读取配置中显式声明的 package -> repo 候选。 */
function packageCandidates(
  startDir?: string,
): Array<
  PackageCandidate & { repoRoot: string; cloneMode: CloneMode; worktreeEncoding?: WorktreeEncoding }
> {
  const resolved = loadConfig(startDir);
  return Object.entries(resolved.repos).flatMap(([gitUrl, entry]) => {
    const packages = entry.packages ?? [];
    const resolution = resolveRepo(gitUrl, resolved);
    return packages.map(packageName => ({
      gitUrl,
      packageName,
      entry,
      repoRoot: resolution.repoRoot,
      cloneMode: resolution.cloneMode,
      worktreeEncoding: resolution.worktreeEncoding,
    }));
  });
}

function toResult(
  kind: ResolveResult['kind'],
  query: string,
  candidate: PackageCandidate & {
    repoRoot: string;
    cloneMode: CloneMode;
    worktreeEncoding?: WorktreeEncoding;
  },
  importSubpath?: string,
): ResolveResult {
  const branch = candidate.entry.preferredBranch;
  const worktree = primaryDir(candidate.repoRoot, candidate.cloneMode);
  return {
    kind,
    query,
    gitUrl: candidate.gitUrl,
    packageName: candidate.packageName,
    importSubpath,
    repo: { ...candidate.entry, preferredBranch: branch },
    cloneMode: candidate.cloneMode,
    branch,
    preferredBranch: branch,
    primary: worktree,
    repoRoot: candidate.repoRoot,
    worktree,
  };
}

/** 按 package 精确匹配仓库；没有唯一结果时抛稳定错误码。 */
export function resolvePackageName(packageName: string, startDir?: string): ResolveResult {
  const matches = packageCandidates(startDir).filter(
    candidate => candidate.packageName === packageName,
  );
  if (matches.length === 0) {
    throw new GwmError('NO_MATCH', `没有在配置 repos[*].packages 中找到 package: ${packageName}`, {
      packageName,
    });
  }
  if (matches.length > 1) {
    throw new GwmError('AMBIGUOUS_MATCH', `package 匹配到多个仓库，无法唯一解析: ${packageName}`, {
      packageName,
      candidates: matches.map(match => ({ gitUrl: match.gitUrl, packageName: match.packageName })),
    });
  }
  return toResult('package', packageName, matches[0]);
}

/** import specifier 是否命中 package 边界。 */
function matchImportPackage(specifier: string, packageName: string): string | undefined {
  if (specifier === packageName) return '';
  if (specifier.startsWith(`${packageName}/`)) return specifier.slice(packageName.length + 1);
  return undefined;
}

/** 按最长 package 前缀匹配 import specifier。 */
export function resolveImportSpecifier(specifier: string, startDir?: string): ResolveResult {
  const matches = packageCandidates(startDir)
    .map(candidate => ({
      ...candidate,
      importSubpath: matchImportPackage(specifier, candidate.packageName),
    }))
    .filter(
      (
        candidate,
      ): candidate is PackageCandidate & {
        repoRoot: string;
        cloneMode: CloneMode;
        importSubpath: string;
      } => candidate.importSubpath !== undefined,
    )
    .sort((a, b) => b.packageName.length - a.packageName.length);

  if (matches.length === 0) {
    throw new GwmError('NO_MATCH', `没有在配置 repos[*].packages 中找到 import: ${specifier}`, {
      specifier,
    });
  }

  const longestLength = matches[0].packageName.length;
  const longest = matches.filter(match => match.packageName.length === longestLength);
  if (longest.length > 1) {
    throw new GwmError('AMBIGUOUS_MATCH', `import 匹配到多个仓库，无法唯一解析: ${specifier}`, {
      specifier,
      candidates: longest.map(match => ({ gitUrl: match.gitUrl, packageName: match.packageName })),
    });
  }

  return toResult('import', specifier, longest[0], longest[0].importSubpath || undefined);
}
