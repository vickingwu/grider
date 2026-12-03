#!/usr/bin/env node
/**
 * 把 Pyodide 运行时与 PYODIDE_PACKAGES 的依赖闭包落到 dist/engine/pyodide/，供 Pages 构建**同源**发布。
 *
 * 动机：此前 worker 从 cdn.jsdelivr.net 加载 13MB 运行时，国内网络常在 runtime 阶段
 * `importScripts(... pyodide.asm.js)` 直接失败，整个在线版不可用。同源发布后，只要能打开站点就能起引擎。
 *
 * - 核心文件（PYODIDE_RUNTIME_FILES）从 node_modules/pyodide 复制：版本由 package.json 锁定
 * - 官方包 wheel 按 pyodide-lock.json 的 depends 闭包解析，npm 包内没有的从 CDN 下载并用 lock 里的
 *   sha256 校验（校验失败 → exit 1，不信任任何未锁定的字节），已校验副本缓存在
 *   node_modules/.cache/grider-pyodide/
 * - dist/ 不提交，仓库体积不变；构建期需要网络的只有首次 wheel 下载
 *
 * 用法：node scripts/fetch-pyodide.mjs [--out <dir>]
 */
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import {
  PYODIDE_CDN_INDEX_URL,
  PYODIDE_DIR,
  PYODIDE_PACKAGES,
  PYODIDE_RUNTIME_FILES,
  PYODIDE_VERSION,
} from '../src/shared/services/engine/engineConfig.js';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_DIR = path.resolve(SCRIPT_DIR, '..');
const CACHE_DIR = path.join(FRONTEND_DIR, 'node_modules', '.cache', 'grider-pyodide');
const LOCK_FILE = 'pyodide-lock.json';
const DOWNLOAD_TIMEOUT_MS = 120_000;

/**
 * @param {string[]} argv
 * @returns {string} <out>/pyodide 的父目录
 */
function parseOutDir(argv) {
  const idx = argv.indexOf('--out');
  if (idx === -1) return path.join(FRONTEND_DIR, 'dist', 'engine');
  const value = argv[idx + 1];
  if (!value) {
    console.error('[fetch-pyodide] --out 需要一个目录参数');
    process.exit(2);
  }
  return path.resolve(value);
}

/**
 * node_modules/pyodide 的目录（版本必须等于 PYODIDE_VERSION）。
 * @returns {string}
 */
function resolvePyodideDir() {
  const require = createRequire(import.meta.url);
  const pkgPath = require.resolve('pyodide/package.json', { paths: [FRONTEND_DIR] });
  const version = JSON.parse(readFileSync(pkgPath, 'utf-8')).version;
  if (version !== PYODIDE_VERSION) {
    throw new Error(`node_modules/pyodide 版本 ${version} ≠ PYODIDE_VERSION ${PYODIDE_VERSION}（先 npm ci）`);
  }
  return path.dirname(pkgPath);
}

/**
 * 按 lock 的 depends 解析官方包闭包。
 * @param {object} lock - pyodide-lock.json
 * @param {string[]} roots
 * @returns {Array<{name: string, version: string, fileName: string, sha256: string}>}
 */
function resolveClosure(lock, roots) {
  const byName = new Map();
  for (const entry of Object.values(lock.packages)) byName.set(entry.name.toLowerCase(), entry);

  const seen = new Set();
  const out = [];
  const pending = roots.map((name) => name.toLowerCase());
  while (pending.length) {
    const name = pending.shift();
    if (seen.has(name)) continue;
    const entry = byName.get(name);
    if (!entry) throw new Error(`pyodide-lock.json 中没有包 ${name}`);
    seen.add(name);
    out.push({ name: entry.name, version: entry.version, fileName: entry.file_name, sha256: entry.sha256 });
    for (const dep of entry.depends || []) pending.push(dep.toLowerCase());
  }
  return out.sort((a, b) => a.fileName.localeCompare(b.fileName));
}

/**
 * @param {Uint8Array} bytes
 * @returns {string}
 */
function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * 按 sha256 取可信字节：npm 包内副本 → 缓存 → CDN 下载。任何来源都必须通过校验。
 * @param {{fileName: string, sha256: string}} pkg
 * @param {string} pyodideDir
 * @returns {Promise<{bytes: Uint8Array, origin: string}>}
 */
async function trustedBytes(pkg, pyodideDir) {
  for (const [origin, file] of [
    ['npm', path.join(pyodideDir, pkg.fileName)],
    ['cache', path.join(CACHE_DIR, pkg.fileName)],
  ]) {
    if (!existsSync(file)) continue;
    const bytes = new Uint8Array(readFileSync(file));
    if (sha256Hex(bytes) === pkg.sha256) return { bytes, origin };
    console.error(`[fetch-pyodide] 忽略 sha256 不匹配的${origin}副本: ${file}`);
  }

  const url = `${PYODIDE_CDN_INDEX_URL}${pkg.fileName}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`HTTP ${response.status} ${url}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const actual = sha256Hex(bytes);
  if (actual !== pkg.sha256) {
    throw new Error(`sha256 不匹配 ${pkg.fileName}: 期望 ${pkg.sha256} 实际 ${actual}`);
  }
  mkdirSync(CACHE_DIR, { recursive: true });
  writeFileSync(path.join(CACHE_DIR, pkg.fileName), bytes);
  return { bytes, origin: 'download' };
}

async function main() {
  const outDir = path.join(parseOutDir(process.argv.slice(2)), PYODIDE_DIR);
  const pyodideDir = resolvePyodideDir();
  mkdirSync(outDir, { recursive: true });

  let total = 0;
  for (const name of PYODIDE_RUNTIME_FILES) {
    const src = path.join(pyodideDir, name);
    if (!existsSync(src)) throw new Error(`node_modules/pyodide/${name} 不存在`);
    copyFileSync(src, path.join(outDir, name));
    total += statSync(src).size;
  }
  console.error(`[fetch-pyodide] 运行时核心 ${PYODIDE_RUNTIME_FILES.length} 个文件已复制（pyodide ${PYODIDE_VERSION}）`);

  const lock = JSON.parse(readFileSync(path.join(pyodideDir, LOCK_FILE), 'utf-8'));
  const closure = resolveClosure(lock, PYODIDE_PACKAGES);
  for (const pkg of closure) {
    const { bytes, origin } = await trustedBytes(pkg, pyodideDir);
    writeFileSync(path.join(outDir, pkg.fileName), bytes);
    total += bytes.length;
    console.error(`[fetch-pyodide] ${pkg.name} ${pkg.version} ${bytes.length} bytes (${origin}) sha256 OK`);
  }

  console.error(
    `[fetch-pyodide] OK: ${outDir} 共 ${PYODIDE_RUNTIME_FILES.length + closure.length} 个文件 ${(total / 1048576).toFixed(1)} MB`,
  );
}

main().catch((err) => {
  console.error(`[fetch-pyodide] 失败: ${err.message || err}`);
  process.exit(1);
});
