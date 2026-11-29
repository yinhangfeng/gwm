#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  assertLockstepVersions,
  STABLE_RELEASE_BRANCH,
  buildVersionUpdates,
  createReleasePlan,
  selectPublishablePackages,
  toWorkspacePackage,
  validateReleaseKind,
} from './release-core.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ROOT = resolve(__dirname, '..');

function runGit(args, options = {}) {
  const output = execFileSync('git', args, {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: options.stdio ?? ['ignore', 'pipe', 'pipe'],
  });
  return output === null ? '' : output.trim();
}

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

function writeJson(filePath, value) {
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function readWorkspacePatterns() {
  const content = readFileSync(resolve(ROOT, 'pnpm-workspace.yaml'), 'utf8');
  const patterns = [];
  let inPackages = false;
  for (const line of content.split(/\r?\n/u)) {
    if (/^packages:\s*$/u.test(line)) {
      inPackages = true;
      continue;
    }
    if (inPackages && /^[A-Za-z0-9_-]+:/u.test(line)) {
      break;
    }
    const match = inPackages ? line.match(/^\s*-\s+(.+)\s*$/u) : null;
    if (match) {
      patterns.push(match[1].replace(/^['"]|['"]$/gu, ''));
    }
  }
  return patterns;
}

function expandOneLevelPattern(pattern) {
  const starIndex = pattern.indexOf('*');
  if (starIndex === -1) {
    const dir = resolve(ROOT, pattern);
    return statSync(dir, { throwIfNoEntry: false })?.isDirectory() ? [dir] : [];
  }
  const beforeStar = pattern.slice(0, starIndex).replace(/\/$/u, '');
  const afterStar = pattern.slice(starIndex + 1).replace(/^\//u, '');
  const baseDir = resolve(ROOT, beforeStar || '.');
  if (!statSync(baseDir, { throwIfNoEntry: false })?.isDirectory()) {
    return [];
  }
  return readdirSync(baseDir)
    .map(entry => resolve(baseDir, entry, afterStar))
    .filter(dir => statSync(dir, { throwIfNoEntry: false })?.isDirectory());
}

function collectWorkspacePackages() {
  return readWorkspacePatterns()
    .flatMap(expandOneLevelPattern)
    .map(dir => ({ dir, manifestPath: resolve(dir, 'package.json') }))
    .filter(({ manifestPath }) => statSync(manifestPath, { throwIfNoEntry: false })?.isFile())
    .map(({ dir, manifestPath }) => ({
      absoluteDir: dir,
      package: toWorkspacePackage({
        dir: dir.slice(ROOT.length + 1),
        manifest: readJson(manifestPath),
      }),
    }));
}

function assertCleanWorkingTree() {
  const status = runGit(['status', '--porcelain']);
  if (status) {
    throw new Error('Working tree must be clean before running release');
  }
}

function getCurrentBranch() {
  return runGit(['branch', '--show-current']);
}

function getExistingTags() {
  const output = runGit(['tag', '--list', 'v*']);
  return output ? output.split('\n').filter(Boolean) : [];
}

function assertTagDoesNotExist(tagName, remote) {
  if (runGit(['tag', '--list', tagName])) {
    throw new Error(`Tag already exists locally: ${tagName}`);
  }
  if (runGit(['ls-remote', '--tags', remote, tagName])) {
    throw new Error(`Tag already exists on ${remote}: ${tagName}`);
  }
}

function writePackageVersions(collectedPackages, updates) {
  const byDir = new Map(collectedPackages.map(item => [item.package.dir, item.absoluteDir]));
  for (const update of updates) {
    const absoluteDir = byDir.get(update.dir);
    if (!absoluteDir) {
      throw new Error(`Cannot find package directory for ${update.name}: ${update.dir}`);
    }
    const packageJsonPath = resolve(absoluteDir, 'package.json');
    const manifest = readJson(packageJsonPath);
    manifest.version = update.version;
    writeJson(packageJsonPath, manifest);
  }
}

function commitRelease(version, packageDirs) {
  const paths = packageDirs.map(dir => `${dir}/package.json`);
  runGit(['add', ...paths], { stdio: 'inherit' });
  runGit(['commit', '-m', `chore(release): v${version}`], { stdio: 'inherit' });
}

function tagRelease(tagName) {
  runGit(['tag', tagName], { stdio: 'inherit' });
}

function runStableRelease(plan, collectedPackages, updates, remote) {
  let stage = 'preparing files';
  try {
    writePackageVersions(collectedPackages, updates);
    stage = 'creating release commit';
    commitRelease(
      plan.version,
      updates.map(update => update.dir),
    );
    stage = 'creating release tag';
    tagRelease(plan.tagName);
    stage = `pushing ${STABLE_RELEASE_BRANCH} and tag`;
    runGit(['push', '--atomic', remote, STABLE_RELEASE_BRANCH, plan.tagName], {
      stdio: 'inherit',
    });
  } catch (error) {
    if (stage === 'creating release commit') {
      console.error(
        'Release file updates were written, but commit failed. Inspect: git status --short',
      );
    }
    if (stage === 'creating release tag') {
      console.error('Release commit was created, but tag failed. Inspect: git log --oneline -1');
    }
    if (stage === `pushing ${STABLE_RELEASE_BRANCH} and tag`) {
      console.error(
        `Release commit and tag were created, but push failed. Retry: git push --atomic ${remote} ${STABLE_RELEASE_BRANCH} ${plan.tagName}`,
      );
    }
    throw error;
  }
}

function runPrerelease(
  plan,
  originalBranch,
  collectedPackages,
  updates,
  { keepRemoteBranch, remote },
) {
  const branch = plan.temporaryBranch;
  let branchCreated = false;
  let tagCreated = false;
  let tagPushed = false;

  try {
    runGit(['checkout', '-b', branch], { stdio: 'inherit' });
    branchCreated = true;
    writePackageVersions(collectedPackages, updates);
    commitRelease(
      plan.version,
      updates.map(update => update.dir),
    );
    tagRelease(plan.tagName);
    tagCreated = true;
    runGit(['push', '--atomic', remote, branch, plan.tagName], { stdio: 'inherit' });
    tagPushed = true;

    if (keepRemoteBranch) {
      console.error(
        `Keeping remote branch ${branch}. Delete manually when done: git push ${remote} --delete ${branch}`,
      );
    } else {
      runGit(['push', remote, '--delete', branch], { stdio: 'inherit' });
    }

    runGit(['checkout', originalBranch], { stdio: 'inherit' });
    runGit(['branch', '-D', branch], { stdio: 'inherit' });
  } catch (error) {
    if (branchCreated) {
      try {
        runGit(['checkout', originalBranch], { stdio: 'inherit' });
      } catch {
        console.error(`Failed to checkout original branch ${originalBranch}.`);
      }
      console.error(`Temporary branch ${branch} was kept for inspection.`);
      if (tagCreated && !tagPushed) {
        console.error(
          `Local tag ${plan.tagName} exists but was not pushed. Inspect: git show ${plan.tagName}`,
        );
      }
    }
    throw error;
  }
}

function parseArgs(argv) {
  const positional = [];
  let remote = 'origin';
  let keepRemoteBranch = false;
  let explicitVersion;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--keep-remote-branch') {
      keepRemoteBranch = true;
      continue;
    }
    if (arg === '--version') {
      explicitVersion = argv[index + 1];
      index += 1;
      continue;
    }
    if (arg.startsWith('--version=')) {
      explicitVersion = arg.slice('--version='.length);
      continue;
    }
    if (arg === '--remote') {
      remote = argv[index + 1] ?? '';
      index += 1;
      continue;
    }
    if (arg.startsWith('--remote=')) {
      remote = arg.slice('--remote='.length);
      continue;
    }
    positional.push(arg);
  }
  if (!remote) {
    throw new Error('--remote 需要一个 remote 名称，例如 --remote github');
  }
  return { kindArg: positional[0] ?? 'patch', remote, keepRemoteBranch, explicitVersion };
}

function main() {
  const { kindArg, remote, keepRemoteBranch, explicitVersion } = parseArgs(process.argv.slice(2));
  const kind = validateReleaseKind(kindArg);

  assertCleanWorkingTree();
  const originalBranch = getCurrentBranch();
  const collectedPackages = collectWorkspacePackages();
  const publishablePackages = selectPublishablePackages(
    collectedPackages.map(item => item.package),
  );
  const currentVersion = assertLockstepVersions(publishablePackages);
  const plan = createReleasePlan({
    kind,
    currentVersion,
    existingTags: getExistingTags(),
    currentBranch: originalBranch,
    explicitVersion,
  });
  assertTagDoesNotExist(plan.tagName, remote);
  const updates = buildVersionUpdates(publishablePackages, plan.version);

  if (plan.temporaryBranch) {
    runPrerelease(plan, originalBranch, collectedPackages, updates, { keepRemoteBranch, remote });
  } else {
    runStableRelease(plan, collectedPackages, updates, remote);
  }

  console.log(
    `Release prepared: ${plan.tagName} (${plan.distTag}) on ${remote}. GitHub Actions publishes workspace packages on tag push.`,
  );
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
