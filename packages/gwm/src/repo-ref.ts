import { loadConfig } from './config.js';
import { GwmError } from './errors.js';
import { parseGitUrl } from './paths.js';
import { listLocalCheckouts, repoLocalPlacement, type ListedRepo } from './repo.js';
import type { CloneMode, ResolvedConfig } from './types.js';

export type RepoRefMatchedBy = 'url' | 'repo' | 'owner-repo' | 'host-owner-repo';
export type RepoRefSource = 'input-url' | 'config' | 'local-list' | 'default-host';

export interface RepoRefCandidate {
  host: string;
  owner: string;
  repo: string;
  gitUrl: string;
  repoRoot: string;
  path: string;
  primary: string;
  cloneMode: CloneMode;
  cloned: boolean;
  remote?: string;
  source: RepoRefSource;
}

export interface ResolvedRepoRef extends RepoRefCandidate {
  input: string;
  matchedBy: RepoRefMatchedBy;
}

export interface SearchReposResult {
  query: string;
  matches: RepoRefCandidate[];
}

function isFullGitUrl(value: string): boolean {
  return /^[\w.-]+@[^:]+:.+/.test(value) || /^[a-z][a-z0-9+.-]*:\/\//i.test(value);
}

function isPackageLike(value: string): boolean {
  return value.startsWith('@') || value.includes('/node_modules/') || value.includes('/src/');
}

function normalizeHost(value: string): string {
  return value.toLowerCase();
}

function candidateKey(candidate: RepoRefCandidate): string {
  return `${candidate.gitUrl}\0${candidate.path}`;
}

function dedupeCandidates(candidates: RepoRefCandidate[]): RepoRefCandidate[] {
  const seen = new Set<string>();
  const unique: RepoRefCandidate[] = [];
  for (const candidate of candidates) {
    const key = candidateKey(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(candidate);
  }
  return unique;
}

function candidateFromUrl(
  gitUrl: string,
  resolved: ResolvedConfig,
  source: RepoRefSource,
): RepoRefCandidate {
  const parsed = parseGitUrl(gitUrl);
  const placement = repoLocalPlacement(gitUrl, resolved);
  return {
    host: parsed.host,
    owner: parsed.owner,
    repo: parsed.repo,
    gitUrl,
    repoRoot: placement.repoRoot,
    path: placement.repoRoot,
    primary: placement.primary,
    cloneMode: placement.cloneMode,
    cloned: placement.cloned,
    remote: gitUrl,
    source,
  };
}

function candidateFromListed(repo: ListedRepo): RepoRefCandidate | undefined {
  if (!repo.remote) return undefined;
  return {
    host: repo.host,
    owner: repo.owner,
    repo: repo.repo,
    gitUrl: repo.remote,
    repoRoot: repo.repoRoot,
    path: repo.path,
    primary: repo.primary,
    cloneMode: repo.cloneMode,
    cloned: true,
    remote: repo.remote,
    source: 'local-list',
  };
}

function allCandidates(startDir?: string): RepoRefCandidate[] {
  const resolved = loadConfig(startDir);
  const configured = Object.keys(resolved.repos).map(gitUrl =>
    candidateFromUrl(gitUrl, resolved, 'config'),
  );
  const local = listLocalCheckouts(startDir).flatMap(repo => {
    const candidate = candidateFromListed(repo);
    return candidate ? [candidate] : [];
  });
  return dedupeCandidates([...configured, ...local]);
}

function matchCandidate(candidate: RepoRefCandidate, ref: string): RepoRefMatchedBy | undefined {
  const parts = ref.split('/').filter(Boolean);
  if (parts.length === 1) {
    return candidate.repo === ref ? 'repo' : undefined;
  }
  if (parts.length === 2) {
    const [owner, repo] = parts;
    return candidate.owner === owner && candidate.repo === repo ? 'owner-repo' : undefined;
  }
  if (parts.length >= 3) {
    const [host, ...rest] = parts;
    const repo = rest.at(-1);
    const owner = rest.slice(0, -1).join('/');
    return normalizeHost(candidate.host) === normalizeHost(host) &&
      candidate.owner === owner &&
      candidate.repo === repo
      ? 'host-owner-repo'
      : undefined;
  }
  return undefined;
}

function defaultHostCandidate(ref: string, resolved: ResolvedConfig): RepoRefCandidate | undefined {
  const parts = ref.split('/').filter(Boolean);
  if (parts.length !== 2 || !resolved.defaultHost || isPackageLike(ref)) return undefined;
  const [owner, repo] = parts;
  const gitUrl = `git@${resolved.defaultHost}:${owner}/${repo}.git`;
  return candidateFromUrl(gitUrl, resolved, 'default-host');
}

export function resolveRepoRef(ref: string, startDir?: string): ResolvedRepoRef {
  const resolved = loadConfig(startDir);
  if (isFullGitUrl(ref)) {
    return { ...candidateFromUrl(ref, resolved, 'input-url'), input: ref, matchedBy: 'url' };
  }

  if (isPackageLike(ref)) {
    throw new GwmError('NO_REPO_REF_MATCH', `没有找到仓库引用: ${ref}`, { repoRef: ref });
  }

  const matches = allCandidates(startDir)
    .map(candidate => ({ candidate, matchedBy: matchCandidate(candidate, ref) }))
    .filter((item): item is { candidate: RepoRefCandidate; matchedBy: RepoRefMatchedBy } =>
      Boolean(item.matchedBy),
    );

  if (matches.length === 0) {
    const inferred = defaultHostCandidate(ref, resolved);
    if (inferred) {
      return {
        ...inferred,
        input: ref,
        matchedBy: 'owner-repo',
      };
    }
    throw new GwmError('NO_REPO_REF_MATCH', `没有找到仓库引用: ${ref}`, { repoRef: ref });
  }

  const unique = dedupeCandidates(matches.map(item => item.candidate));
  if (unique.length > 1) {
    const identities = new Set(
      unique.map(
        candidate => `${normalizeHost(candidate.host)}\0${candidate.owner}\0${candidate.repo}`,
      ),
    );
    if (identities.size === 1) {
      throw new GwmError(
        'REPO_PLACEMENT_CONFLICT',
        `仓库引用 ${ref} 是同一仓库的多个落地路径；请使用完整 URL 选择当前配置布局，或 --cwd 选择配置上下文；不会迁移或接管任意候选路径`,
        { repoRef: ref, candidates: unique },
      );
    }
    throw new GwmError('AMBIGUOUS_REPO_REF', `仓库引用 ${ref} 命中多个候选，请补充 group 或 host`, {
      repoRef: ref,
      candidates: unique,
    });
  }

  return { ...unique[0], input: ref, matchedBy: matches[0].matchedBy };
}

export function assertFullGitUrlForGet(target: string): void {
  if (isFullGitUrl(target)) return;
  throw new GwmError(
    'GET_REQUIRES_GIT_URL',
    'gwm get 需要完整 git URL，不接受仓库短名或 group/repo',
    {
      target,
    },
  );
}

export function searchRepos(query: string, startDir?: string): SearchReposResult {
  const needle = query.toLowerCase();
  const matches = allCandidates(startDir)
    .filter(candidate =>
      [
        candidate.host,
        candidate.owner,
        candidate.repo,
        candidate.gitUrl,
        candidate.remote ?? '',
        candidate.path,
        candidate.primary,
      ].some(value => value.toLowerCase().includes(needle)),
    )
    .sort((a, b) =>
      `${a.host}/${a.owner}/${a.repo}`.localeCompare(`${b.host}/${b.owner}/${b.repo}`),
    );
  return { query, matches };
}
