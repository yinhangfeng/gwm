#!/usr/bin/env node

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  formatReleaseEnvironmentLines,
  getReleaseEnvironment,
  toWorkspacePackage,
  validateReleaseTagMatchesPackages,
} from './release-core.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ROOT = resolve(__dirname, '..');

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'));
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
    .map(({ dir, manifestPath }) =>
      toWorkspacePackage({
        dir: dir.slice(ROOT.length + 1),
        manifest: readJson(manifestPath),
      }),
    );
}

function main() {
  const { tagName } = getReleaseEnvironment(process.env);
  const validation = validateReleaseTagMatchesPackages({
    tagName,
    packages: collectWorkspacePackages(),
  });
  for (const line of formatReleaseEnvironmentLines(validation)) {
    console.log(line);
  }
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
