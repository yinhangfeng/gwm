export const STABLE_RELEASE_KINDS = new Set(['patch', 'minor', 'major']);
export const STABLE_RELEASE_BRANCH = 'master';

const CHANNEL_NAME_PATTERN = /^[a-z][a-z0-9-]*$/;
const RESERVED_DIST_TAG = 'latest';
const SEMVER_PATTERN = /^(\d+)\.(\d+)\.(\d+)(?:-([a-z][a-z0-9-]*)\.(\d+))?$/;

export function validateChannelName(channel) {
  if (typeof channel !== 'string' || !CHANNEL_NAME_PATTERN.test(channel)) {
    throw new Error(
      `Invalid prerelease channel "${String(channel)}": must match ${CHANNEL_NAME_PATTERN}`,
    );
  }
  if (channel === RESERVED_DIST_TAG) {
    throw new Error(`Prerelease channel "${RESERVED_DIST_TAG}" is reserved for stable releases`);
  }
  return channel;
}

export function validateReleaseKind(kind) {
  if (STABLE_RELEASE_KINDS.has(kind)) {
    return kind;
  }
  try {
    return validateChannelName(kind);
  } catch {
    throw new Error(
      'Release kind must be one of: patch, minor, major, or a valid prerelease channel name',
    );
  }
}

export function parseSemver(version) {
  const match = String(version).match(SEMVER_PATTERN);
  if (!match) {
    throw new Error(`Invalid semver version: ${String(version)}`);
  }
  const [, major, minor, patch, prereleaseName, prereleaseNumber] = match;
  return {
    major: Number(major),
    minor: Number(minor),
    patch: Number(patch),
    prerelease: prereleaseName ? { name: prereleaseName, number: Number(prereleaseNumber) } : null,
  };
}

export function formatSemver({ major, minor, patch, prerelease }) {
  for (const [name, value] of [
    ['major', major],
    ['minor', minor],
    ['patch', patch],
  ]) {
    if (!Number.isInteger(value) || value < 0) {
      throw new Error(`Invalid ${name} version component`);
    }
  }
  const base = `${major}.${minor}.${patch}`;
  if (!prerelease) {
    return base;
  }
  if (
    !CHANNEL_NAME_PATTERN.test(prerelease.name) ||
    prerelease.name === RESERVED_DIST_TAG ||
    !Number.isInteger(prerelease.number) ||
    prerelease.number < 0
  ) {
    throw new Error('Invalid prerelease metadata');
  }
  return `${base}-${prerelease.name}.${prerelease.number}`;
}

export function bumpStableVersion(currentVersion, kind) {
  if (!STABLE_RELEASE_KINDS.has(kind)) {
    throw new Error('Stable bumps only support patch, minor, or major');
  }
  const parsed = parseSemver(currentVersion);
  if (parsed.prerelease) {
    throw new Error('Cannot bump stable version from prerelease');
  }
  if (kind === 'patch') {
    return formatSemver({ ...parsed, patch: parsed.patch + 1 });
  }
  if (kind === 'minor') {
    return formatSemver({ ...parsed, minor: parsed.minor + 1, patch: 0 });
  }
  return formatSemver({ major: parsed.major + 1, minor: 0, patch: 0, prerelease: null });
}

export function getNextPrereleaseVersion(currentVersion, existingTags, channel) {
  validateChannelName(channel);
  const parsed = parseSemver(currentVersion);
  if (parsed.prerelease) {
    throw new Error('Prerelease cannot be based on a prerelease version');
  }

  const nextBase = `${parsed.major}.${parsed.minor}.${parsed.patch + 1}`;
  let highest = -1;
  for (const tag of existingTags) {
    const normalized = String(tag).startsWith('v') ? String(tag).slice(1) : String(tag);
    try {
      const candidate = parseSemver(normalized);
      const candidateBase = `${candidate.major}.${candidate.minor}.${candidate.patch}`;
      if (candidateBase === nextBase && candidate.prerelease?.name === channel) {
        highest = Math.max(highest, candidate.prerelease.number);
      }
    } catch {
      // 忽略不符合本工具 semver 规则的历史 tag。
    }
  }
  return `${nextBase}-${channel}.${highest + 1}`;
}

export function normalizeTagName(versionOrTag) {
  return String(versionOrTag).startsWith('v') ? String(versionOrTag) : `v${versionOrTag}`;
}

export function getReleaseKind(tagName) {
  const version = String(tagName).startsWith('v') ? String(tagName).slice(1) : String(tagName);
  try {
    const parsed = parseSemver(version);
    return parsed.prerelease ? parsed.prerelease.name : 'stable';
  } catch {
    throw new Error(`Unsupported release tag: ${String(tagName)}`);
  }
}

export function getDistTagForReleaseTag(tagName) {
  const kind = getReleaseKind(tagName);
  return kind === 'stable' ? 'latest' : kind;
}

export function assertStableReleaseBranch(kind, branchName) {
  validateReleaseKind(kind);
  if (STABLE_RELEASE_KINDS.has(kind) && branchName !== STABLE_RELEASE_BRANCH) {
    throw new Error(
      `Stable releases must run on ${STABLE_RELEASE_BRANCH}; current branch is ${branchName}`,
    );
  }
  return true;
}

export function buildPrereleaseBranchName(version, channel) {
  validateChannelName(channel);
  return `release-${channel}/v${version}`;
}

/**
 * 校验显式指定的版本号：去掉可选的 v 前缀、解析 semver，并确认通道与 kind 一致。
 * 预发布必须带 -<channel>.N，且 channel 必须等于发布类型（alpha/beta/rc/next）。
 */
export function resolveExplicitVersion(rawVersion, kind) {
  validateReleaseKind(kind);
  if (typeof rawVersion !== 'string' || rawVersion.trim() === '') {
    throw new Error('--version 需要一个版本号，例如 0.3.0-alpha.1');
  }
  const trimmed = rawVersion.trim().replace(/^v/u, '');
  const parsed = parseSemver(trimmed);
  const isStable = STABLE_RELEASE_KINDS.has(kind);
  if (isStable) {
    if (parsed.prerelease) {
      throw new Error(`稳定版发布不支持预发布版本号: ${trimmed}`);
    }
    return formatSemver(parsed);
  }
  if (!parsed.prerelease) {
    throw new Error(`预发布版本必须带 -${kind}.N 后缀: ${trimmed}`);
  }
  if (parsed.prerelease.name !== kind) {
    throw new Error(`版本 ${trimmed} 的通道与发布类型 ${kind} 不一致`);
  }
  return formatSemver(parsed);
}

export function createReleasePlan({
  kind,
  currentVersion,
  existingTags,
  currentBranch,
  explicitVersion,
}) {
  validateReleaseKind(kind);
  assertStableReleaseBranch(kind, currentBranch);

  const isStable = STABLE_RELEASE_KINDS.has(kind);
  const version = explicitVersion
    ? resolveExplicitVersion(explicitVersion, kind)
    : isStable
      ? bumpStableVersion(currentVersion, kind)
      : getNextPrereleaseVersion(currentVersion, existingTags, kind);
  const tagName = normalizeTagName(version);

  return {
    kind,
    version,
    tagName,
    distTag: getDistTagForReleaseTag(tagName),
    temporaryBranch: isStable ? null : buildPrereleaseBranchName(version, kind),
  };
}

const PLACEHOLDER_PACKAGE_NAMES = new Set(['TODO_PROJECT_NAME', 'TODO_PACKAGE_NAME']);
const INTERNAL_DEPENDENCY_FIELDS = ['dependencies', 'peerDependencies', 'optionalDependencies'];

export function isPlaceholderPackageName(name) {
  if (PLACEHOLDER_PACKAGE_NAMES.has(name)) {
    return true;
  }
  return /(^|\/)TODO_[A-Z_]*PACKAGE_NAME$/u.test(name);
}

export function validatePackageName(name) {
  if (typeof name !== 'string' || name.trim() === '') {
    throw new Error('Package name must be a non-empty string');
  }
  if (isPlaceholderPackageName(name)) {
    throw new Error(`Package name ${name} is a placeholder and cannot be released`);
  }
  return name;
}

export function toWorkspacePackage({ dir, manifest }) {
  const name = manifest.name;
  const version = manifest.version;
  const isPrivate = manifest.private === true;

  if (!isPrivate) {
    validatePackageName(name);
    parseSemver(version);
  }

  return {
    dir,
    manifest,
    name: typeof name === 'string' ? name : '',
    version: typeof version === 'string' ? version : '',
    private: isPrivate,
  };
}

export function selectPublishablePackages(packages) {
  return packages.filter(pkg => !pkg.private);
}

export function assertHasPublishablePackages(packages) {
  if (packages.length === 0) {
    throw new Error(
      'No publishable workspace packages found. Create at least one workspace package with private !== true, name, and version.',
    );
  }
  return true;
}

export function assertLockstepVersions(packages) {
  assertHasPublishablePackages(packages);
  const byVersion = new Map();
  for (const pkg of packages) {
    parseSemver(pkg.version);
    const list = byVersion.get(pkg.version) ?? [];
    list.push(`${pkg.name} (${pkg.dir})`);
    byVersion.set(pkg.version, list);
  }
  if (byVersion.size !== 1) {
    const details = [...byVersion.entries()]
      .map(([version, names]) => `${version}: ${names.join(', ')}`)
      .join('; ');
    throw new Error(`Publishable workspace packages are not lockstep versions: ${details}`);
  }
  return packages[0].version;
}

function getInternalDependencyNames(pkg, packageNames) {
  const names = new Set();
  for (const field of INTERNAL_DEPENDENCY_FIELDS) {
    const deps = pkg.manifest[field];
    if (!deps || typeof deps !== 'object') {
      continue;
    }
    for (const [depName, range] of Object.entries(deps)) {
      if (
        packageNames.has(depName) &&
        typeof range === 'string' &&
        range.startsWith('workspace:')
      ) {
        names.add(depName);
      }
    }
  }
  return [...names].sort();
}

export function sortPackagesForPublish(packages) {
  const byName = new Map(packages.map(pkg => [pkg.name, pkg]));
  const sorted = [];
  const visiting = new Set();
  const visited = new Set();

  function visit(pkg, stack) {
    if (visited.has(pkg.name)) {
      return;
    }
    if (visiting.has(pkg.name)) {
      throw new Error(
        `Circular workspace dependency detected: ${[...stack, pkg.name].join(' -> ')}`,
      );
    }

    visiting.add(pkg.name);
    for (const depName of getInternalDependencyNames(pkg, byName)) {
      visit(byName.get(depName), [...stack, pkg.name]);
    }
    visiting.delete(pkg.name);
    visited.add(pkg.name);
    sorted.push(pkg);
  }

  for (const pkg of [...packages].sort((a, b) => a.dir.localeCompare(b.dir))) {
    visit(pkg, []);
  }

  return sorted;
}

export function getReleaseEnvironment(env) {
  // GitHub Actions 只提供 GITHUB_REF_NAME，其余变量是历史 CI 的兼容来源。
  const tagName =
    env.CI_COMMIT_TAG || env.CI_TAG || env.CI_REF_NAME || env.GIT_TAG || env.GITHUB_REF_NAME;
  if (!tagName) {
    throw new Error(
      'No release tag found in CI_COMMIT_TAG, CI_TAG, CI_REF_NAME, GIT_TAG, or GITHUB_REF_NAME',
    );
  }
  return { tagName };
}

export function validateReleaseTagMatchesPackages({ tagName, packages }) {
  const version = String(tagName).startsWith('v') ? String(tagName).slice(1) : String(tagName);
  parseSemver(version);

  const publishable = sortPackagesForPublish(selectPublishablePackages(packages));
  assertHasPublishablePackages(publishable);

  for (const pkg of publishable) {
    if (pkg.version !== version) {
      throw new Error(
        `Package ${pkg.name} (${pkg.dir}) version ${pkg.version} does not match release tag ${tagName}`,
      );
    }
  }

  return {
    version,
    distTag: getDistTagForReleaseTag(tagName),
    releaseKind: getReleaseKind(tagName),
    packages: publishable.map(pkg => ({ dir: pkg.dir, name: pkg.name, version: pkg.version })),
  };
}

function quoteEnvList(values) {
  return `"${values.join(' ')}"`;
}

export function formatReleaseEnvironmentLines(validation) {
  return [
    `RELEASE_VERSION=${validation.version}`,
    `NPM_DIST_TAG=${validation.distTag}`,
    `RELEASE_KIND=${validation.releaseKind}`,
    `RELEASE_PACKAGE_COUNT=${validation.packages.length}`,
    `RELEASE_PACKAGE_DIRS=${quoteEnvList(validation.packages.map(pkg => pkg.dir))}`,
    `RELEASE_PACKAGE_NAMES=${quoteEnvList(validation.packages.map(pkg => pkg.name))}`,
  ];
}

export function buildVersionUpdates(packages, nextVersion) {
  parseSemver(nextVersion);
  return sortPackagesForPublish(selectPublishablePackages(packages)).map(pkg => ({
    dir: pkg.dir,
    name: pkg.name,
    version: nextVersion,
  }));
}
