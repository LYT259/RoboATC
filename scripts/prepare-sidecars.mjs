#!/usr/bin/env node
/**
 * prepare-sidecars —— Tauri 构建前准备 sidecar 产物：
 *   1. esbuild 把 sim / multi-DS 入口打成单文件 CJS（含 workspace 源码依赖）；
 *   2. 准备独立可执行的 Node 运行时二进制（禁止把 Homebrew 动态链接 stub 静默打进 .app）；
 *   3. 全部按 Tauri externalBin 约定命名（-<triple> 后缀，Tauri 打包时去后缀收进 .app）。
 *
 * 产物目录 src-tauri/binaries/ 已 gitignore（二进制不入库）。
 * 用法：node scripts/prepare-sidecars.mjs   （tauri.conf 的 beforeDev/beforeBuild 自动调用）
 * 可选环境变量：ROBOATC_NODE_BIN=/path/to/standalone/node  显式指定本机架构独立版 Node。
 */
import { execFileSync, execSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 解析 macOS `otool -L` 输出，提取所有依赖的动态库路径（兼容单架构与 fat universal 输出）。
 */
export function parseOtoolDeps(stdout) {
  const deps = [];
  let skipNextSelfLine = false;
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.endsWith(':')) {
      skipNextSelfLine = false;
      continue;
    }
    if (skipNextSelfLine) {
      skipNextSelfLine = false;
      continue;
    }
    // `otool -L` 行格式：<path> (compatibility version ..., current version ...)
    const match = line.match(/^(.+?)\s+\(compatibility version /);
    if (match) {
      deps.push(match[1].trim());
    }
  }
  return deps;
}

/**
 * 返回所有非 macOS 系统自带的动态库依赖。
 * 独立版官方 Node 只链接 /System/Library/... 与 /usr/lib/...；
 * Homebrew 等动态链接构建会带 @rpath/libnode.*.dylib 或 /opt/homebrew/opt/...，打包后必崩溃。
 */
export function findNonSystemDylibs(deps) {
  const allowedPrefixes = ['/System/Library/', '/usr/lib/'];
  return [...new Set(deps.filter((dep) => !allowedPrefixes.some((p) => dep.startsWith(p))))];
}

function inspectStandaloneNode(binPath, { runVersionCheck = true } = {}) {
  if (!existsSync(binPath)) {
    return { ok: false, reason: `文件不存在: ${binPath}`, nonSystemDeps: [] };
  }
  const size = statSync(binPath).size;
  if (size === 0) {
    return { ok: false, reason: `文件为 0 字节: ${binPath}`, nonSystemDeps: [] };
  }
  let otoolOut;
  try {
    otoolOut = execFileSync('otool', ['-L', binPath], { encoding: 'utf8' });
  } catch (e) {
    return {
      ok: false,
      reason: `otool -L 失败 (${binPath}): ${e instanceof Error ? e.message : String(e)}`,
      nonSystemDeps: [],
    };
  }
  const nonSystemDeps = findNonSystemDylibs(parseOtoolDeps(otoolOut));
  if (nonSystemDeps.length > 0) {
    const preview = nonSystemDeps.slice(0, 5).join(', ');
    const more = nonSystemDeps.length > 5 ? ` 等共 ${nonSystemDeps.length} 项` : '';
    return {
      ok: false,
      reason: `检测到非系统动态库依赖（${preview}${more}）`,
      nonSystemDeps,
    };
  }
  let version = '';
  if (runVersionCheck) {
    try {
      version = execFileSync(binPath, ['-v'], { encoding: 'utf8' }).trim();
    } catch (e) {
      return {
        ok: false,
        reason: `独立运行 -v 失败 (${binPath}): ${e instanceof Error ? e.message : String(e)}`,
        nonSystemDeps: [],
      };
    }
  }
  return { ok: true, size, version, nonSystemDeps: [] };
}

function assertFile(path, label) {
  if (!existsSync(path)) throw new Error(`${label} 缺失: ${path}`);
  const size = statSync(path).size;
  if (size === 0) throw new Error(`${label} 为 0 字节: ${path}（构建中断,勿用陈旧产物继续打包）`);
  return size;
}

function copyExecutable(src, dst) {
  // 旧文件可能是 Homebrew 复制出来的 0555 只读权限，先删再拷并设为 0755
  rmSync(dst, { force: true });
  cpSync(src, dst);
  chmodSync(dst, 0o755);
}

export function main() {
  if (process.platform !== 'darwin') {
    console.error('prepare-sidecars 目前仅支持 macOS（ADR-0007：Mac 优先;Linux/Windows triple 未映射）');
    process.exit(1);
  }

  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const outDir = join(root, 'apps/console/src-tauri/binaries');
  // Tauri/Rust target triple：node 的 arm64 在 Rust 里叫 aarch64；darwin → apple-darwin
  const rustArch = process.arch === 'arm64' ? 'aarch64' : process.arch;
  const tauriTriple = `${rustArch}-apple-darwin`;
  const otherArch = rustArch === 'aarch64' ? 'x86_64' : 'aarch64';
  const otherTriple = `${otherArch}-apple-darwin`;
  const uniTriple = 'universal-apple-darwin';
  const cjsEntries = [
    // .cjs 后缀：CJS 语义不受目录内 package.json 的 type:module 影响（repo 内与分发后一致）
    { src: 'sim/fake-robot/src/main.ts', name: 'roboatc-sim.cjs' },
    { src: 'packages/multi-ds/src/main.ts', name: 'roboatc-multids.cjs' },
    { src: 'packages/radio-flasher/src/main.ts', name: 'roboatc-radio.cjs' },
  ];
  const cjsNames = cjsEntries.map((e) => e.name);

  mkdirSync(outDir, { recursive: true });

  // ---- 1) 先打包本机架构的 .cjs（2026-09-18 修:此前"其他架构/universal 副本"在 esbuild 之前执行,
  //      干净树上会把尚不存在的源文件复制出去,留下 0 字节 sidecar;现在一律构建后再复制）----
  for (const e of cjsEntries) {
    const outfile = join(outDir, `${e.name}-${tauriTriple}`);
    execSync(
      `npx esbuild ${JSON.stringify(join(root, e.src))} --bundle --platform=node --format=cjs ` +
        `--outfile=${JSON.stringify(outfile)}`,
      { stdio: 'inherit', cwd: root },
    );
    console.log(`bundled ${e.name} → ${outfile} (${assertFile(outfile, `${e.name}-${tauriTriple}`)} B)`);
  }

  // ---- 2) Node 运行时（Issue #24 修复：必须为无外部动态库依赖的独立二进制，严禁把 Homebrew 动态 stub 打进 .app）----
  const nodeOut = join(outDir, `node-${tauriTriple}`);
  const explicitNode = process.env.ROBOATC_NODE_BIN?.trim();

  if (explicitNode) {
    const check = inspectStandaloneNode(explicitNode, { runVersionCheck: true });
    if (!check.ok) {
      throw new Error(
        `[prepare-sidecars] ROBOATC_NODE_BIN 指定的二进制不可独立打包（${explicitNode}）：${check.reason}`,
      );
    }
    copyExecutable(explicitNode, nodeOut);
    const copiedCheck = inspectStandaloneNode(nodeOut, { runVersionCheck: true });
    if (!copiedCheck.ok) {
      throw new Error(`[prepare-sidecars] 复制后的 node-${tauriTriple} 自检失败：${copiedCheck.reason}`);
    }
    console.log(
      `copied standalone node (ROBOATC_NODE_BIN) → ${nodeOut}（${copiedCheck.version}, ${copiedCheck.size} B）`,
    );
  } else {
    const hostCheck = inspectStandaloneNode(process.execPath, { runVersionCheck: true });
    if (hostCheck.ok) {
      copyExecutable(process.execPath, nodeOut);
      const copiedCheck = inspectStandaloneNode(nodeOut, { runVersionCheck: true });
      if (!copiedCheck.ok) {
        throw new Error(`[prepare-sidecars] 复制后的 node-${tauriTriple} 自检失败：${copiedCheck.reason}`);
      }
      console.log(`copied node runtime → ${nodeOut}（${copiedCheck.version}, ${copiedCheck.size} B）`);
    } else {
      // 当前 process.execPath 为动态链接版（常见于 Homebrew Node），若 binaries/ 中已有合法独立版则保留复用
      const existingCheck = inspectStandaloneNode(nodeOut, { runVersionCheck: true });
      if (existingCheck.ok) {
        console.log(
          `[prepare-sidecars] 当前 process.execPath（${process.execPath}）为动态链接版（${hostCheck.reason}）；` +
            `保留并沿用已有独立版 node-${tauriTriple}（${existingCheck.version}, ${existingCheck.size} B）`,
        );
      } else {
        const nodeArch = rustArch === 'aarch64' ? 'arm64' : 'x64';
        const msg =
          `当前 process.execPath（${process.execPath}）不是独立静态打包版（${hostCheck.reason}），` +
          `且已有 node-${tauriTriple} 不可用（${existingCheck.reason}）。` +
          `请从 nodejs.org 下载官方独立版 darwin-${nodeArch} 二进制放到 ${nodeOut}，` +
          `或通过 ROBOATC_NODE_BIN=/path/to/standalone/node 指定后重试`;
        writeFileSync(join(outDir, 'MISSING-node-runtime.txt'), `${msg}\n`);
        throw new Error(`[prepare-sidecars] ${msg}`);
      }
    }
  }

  // ---- 3) universal 支持(2026-08-30):.cjs 纯 JS 架构无关,直接按另一架构同名复制 ----
  for (const name of cjsNames) {
    assertFile(join(outDir, `${name}-${tauriTriple}`), `${name}-${tauriTriple}`);
    cpSync(join(outDir, `${name}-${tauriTriple}`), join(outDir, `${name}-${otherTriple}`));
    cpSync(join(outDir, `${name}-${tauriTriple}`), join(outDir, `${name}-${uniTriple}`));
    assertFile(join(outDir, `${name}-${otherTriple}`), `${name}-${otherTriple}`);
    assertFile(join(outDir, `${name}-${uniTriple}`), `${name}-${uniTriple}`);
  }

  // ---- 4) node 运行时需真实双架构:另一架构缺失或带外部动态库依赖即明说 ----
  const nodeOther = join(outDir, `node-${otherTriple}`);
  const nodeUni = join(outDir, `node-${uniTriple}`);
  if (!existsSync(nodeOther)) {
    const msg = `缺 node-${otherTriple}(universal 构建需要)——从 nodejs.org 下载对应架构后放置该名字的文件`;
    if (existsSync(nodeUni)) {
      const uniCheck = inspectStandaloneNode(nodeUni, { runVersionCheck: true });
      if (!uniCheck.ok) {
        throw new Error(`[prepare-sidecars] 已有 node-${uniTriple} 自检失败：${uniCheck.reason}`);
      }
      console.warn(`[prepare-sidecars] ${msg};沿用已有独立版 node-${uniTriple}（${uniCheck.version}）`);
    } else {
      writeFileSync(join(outDir, 'MISSING-node-runtime.txt'), `${msg}\n`);
      throw new Error(`[prepare-sidecars] ${msg}（已写 binaries/MISSING-node-runtime.txt,构建终止以免产出跑不起来的 .app）`);
    }
  } else {
    // 另一架构在无 Rosetta 环境可能无法直接执行 -v，因此用 otool -L 校验独立性
    const otherCheck = inspectStandaloneNode(nodeOther, { runVersionCheck: false });
    if (!otherCheck.ok) {
      throw new Error(`[prepare-sidecars] node-${otherTriple} 不可独立打包：${otherCheck.reason}`);
    }
    rmSync(nodeUni, { force: true });
    execFileSync('lipo', ['-create', nodeOut, nodeOther, '-output', nodeUni]);
    chmodSync(nodeUni, 0o755);
    const uniCheck = inspectStandaloneNode(nodeUni, { runVersionCheck: true });
    if (!uniCheck.ok) {
      throw new Error(`[prepare-sidecars] lipo 生成的 node-${uniTriple} 自检失败：${uniCheck.reason}`);
    }
    const archs = execFileSync('lipo', ['-archs', nodeUni], { encoding: 'utf8' }).trim();
    console.log(`lipo → node-${uniTriple}（${archs}, ${uniCheck.version}, ${uniCheck.size} B）`);
  }

  console.log(`sidecars 就绪：${[...cjsNames, 'node'].map((n) => `${n}-{${tauriTriple},${otherTriple},${uniTriple}}`).join(' ')}`);
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]));
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  main();
}
