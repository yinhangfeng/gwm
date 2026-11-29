#!/usr/bin/env node
// 本地开发专用入口：通过 tsx 直接运行 gwm 的 TS 源码。
// 注意：该文件不在 @vuact/gwm 的 files 白名单内，不会进入发布包；
// 发布态仍使用 package.json#bin 指向的 dist/cli.js。
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve } from 'node:path';
import { tsImport } from 'tsx/esm/api';

const here = dirname(fileURLToPath(import.meta.url));
const srcEntry = resolve(here, '../src/cli.ts');

await tsImport(pathToFileURL(srcEntry).href, import.meta.url);
