/**
 * console-slim-check —— 路线 4（Wave 1）静态契约 + Vite 分包与 3D 懒加载实测校验脚本。
 *
 * 验证内容（零磁盘残留，不生成临时 `.bundle.mjs`）：
 *  1. `Stage3DLazy.tsx` 静态契约：无顶层静态运行时 `Stage3D`/`three`/`@react-three/fiber` 依赖、
 *     仅经 `React.lazy(() => import('./Stage3D')...)` + `Suspense` 包装、纯 CSS token 占位无硬编码色值；
 *  2. `appSections/` 模块静态契约与无悬空引用：校验全部相对导入存在、零循环回指 `App.tsx`、
 *     保留原 DOM 结构 / className / `data-testid` / 安全门禁 / Wave 2 扩展槽位；
 *  3. 真实 Vite 生产构建分包校验（内存 `write: false`）：
 *     - `three`（含 `three/examples/jsm`）、`r3f-vendor`、`opencc`、`react-vendor`、`i18n-locales` 独立成包；
 *     - 入口主 chunk 较优化前基线（1,191.87 kB）显著瘦身（< 750 kB，且无 `three`/`@react-three/fiber` 混入）；
 *     - 全 chunk 依赖图零循环导入；`index.html` 引用资产零悬空；
 *  4. 真实 Vite `Stage3DLazy` 懒加载验证（内存虚拟入口 `write: false`）：
 *     - 证明接入 `Stage3DLazy` 后，`Stage3D` / `stage3dOverlays` / `three` / `r3f-vendor` 完整拆入动态异步 chunk，
 *       首屏入口静态 `imports` 零包含 `three` 与 `r3f-vendor`；
 *  5. 同时编译打包 `appSections/index.ts`（内存 `write: false`），确认零悬空依赖与零构建错误。
 *
 * 运行：node apps/console/scripts/console-slim-check.mjs
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONSOLE_DIR = resolve(HERE, '..');
const SRC_DIR = join(CONSOLE_DIR, 'src');
const SECTIONS_DIR = join(SRC_DIR, 'appSections');
const VITE_CONFIG_FILE = join(CONSOLE_DIR, 'vite.config.ts');

const BASELINE_ENTRY_KB = 1191.87;

let pass = 0;
let fail = 0;
function check(name, cond, detail = '') {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}${detail ? ` (${detail})` : ''}`);
  } else {
    fail++;
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

/** 提取相对静态导入路径（排除 `import type` / `export type`） */
function extractRelativeImports(source) {
  const specs = [];
  const re = /(?:^|\n)\s*(?:import|export)\s+(?!type\b)[\s\S]*?\sfrom\s+['"](\.[^'"]+)['"]/g;
  let m;
  while ((m = re.exec(source)) !== null) {
    specs.push(m[1]);
  }
  const dynRe = /import\(\s*['"](\.[^'"]+)['"]\s*\)/g;
  while ((m = dynRe.exec(source)) !== null) {
    specs.push(m[1]);
  }
  return specs;
}

function resolveTsRelative(fromFile, spec) {
  const base = resolve(dirname(fromFile), spec);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    `${base}.mjs`,
    join(base, 'index.ts'),
    join(base, 'index.tsx'),
  ];
  return candidates.find((p) => existsSync(p)) ?? null;
}

/** 计算从入口 chunk 出发静态可达的全部 chunk 及其聚合 dynamicImports */
function collectReachable(chunks, entryFileName) {
  const byFile = new Map(chunks.map((c) => [c.fileName, c]));
  const staticSet = new Set();
  const dynamicSet = new Set();
  const queue = [entryFileName];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (!cur || staticSet.has(cur)) continue;
    staticSet.add(cur);
    const chunk = byFile.get(cur);
    if (!chunk) continue;
    for (const dep of chunk.imports ?? []) {
      if (!staticSet.has(dep)) queue.push(dep);
    }
    for (const dyn of chunk.dynamicImports ?? []) {
      dynamicSet.add(dyn);
    }
  }
  return { staticSet, dynamicSet };
}

/** Vite 控制台口径 kB（code.length / 1000）与 UTF-8 字节 kB */
const viteKb = (chunk) => (chunk ? chunk.code.length / 1000 : 0);
const utf8Kb = (chunk) => (chunk ? Buffer.byteLength(chunk.code, 'utf8') / 1000 : 0);

/** 检测 Rollup chunk 静态 imports 图是否存在环 */
function findChunkCycles(chunks) {
  const byFile = new Map(chunks.map((c) => [c.fileName, c]));
  const state = new Map(); // 0=unvisited, 1=visiting, 2=done
  const cycles = [];
  const stack = [];

  function dfs(fileName) {
    state.set(fileName, 1);
    stack.push(fileName);
    const chunk = byFile.get(fileName);
    for (const dep of chunk?.imports ?? []) {
      if (!byFile.has(dep)) continue;
      const st = state.get(dep) ?? 0;
      if (st === 1) {
        const idx = stack.indexOf(dep);
        cycles.push([...stack.slice(idx), dep].join(' -> '));
      } else if (st === 0) {
        dfs(dep);
      }
    }
    stack.pop();
    state.set(fileName, 2);
  }

  for (const c of chunks) {
    if ((state.get(c.fileName) ?? 0) === 0) dfs(c.fileName);
  }
  return cycles;
}

console.log('== 1. Stage3DLazy.tsx 静态契约检查 ==');
const lazyPath = join(SRC_DIR, 'Stage3DLazy.tsx');
const stage3dPath = join(SRC_DIR, 'Stage3D.tsx');
check('Stage3DLazy.tsx 文件存在', existsSync(lazyPath));
const lazySrc = readFileSync(lazyPath, 'utf8');
const stage3dSrc = readFileSync(stage3dPath, 'utf8');

const staticRuntimeStage3dImport = /(?:^|\n)\s*import\s+(?!type\b)[^;]*from\s+['"]\.\/Stage3D(?:\.tsx)?['"]/.test(lazySrc);
const staticThreeImport = /(?:^|\n)\s*import\s+(?!type\b)[^;]*from\s+['"](?:three|@react-three\/fiber)[^'"]*['"]/.test(lazySrc);
const hasDynamicLazyImport = /lazy\(/.test(lazySrc) && /import\(\s*['"]\.\/Stage3D['"]\s*\)/.test(lazySrc);
const hasSuspense = /<Suspense\b/.test(lazySrc);
const hasNeutralTokens =
  lazySrc.includes('var(--bg)') &&
  lazySrc.includes('var(--bg-panel)') &&
  lazySrc.includes('var(--border)') &&
  lazySrc.includes('var(--text-dim)');
const hasHardcodedHex = /#[0-9a-fA-F]{3,8}\b/.test(lazySrc);
const stage3dHasNoBackRef = !stage3dSrc.includes('Stage3DLazy');

check('无静态运行时导入 ./Stage3D', !staticRuntimeStage3dImport);
check('无静态运行时导入 three / @react-three/fiber', !staticThreeImport);
check('使用 React.lazy + 动态 import("./Stage3D")', hasDynamicLazyImport);
check('使用 Suspense 包装加载占位', hasSuspense);
check('占位样式复用中性灰 CSS token 且无硬编码 hex 色值', hasNeutralTokens && !hasHardcodedHex);
check('透明透传 props 且导出类型与预加载方法', lazySrc.includes('{...stage3dProps}') && lazySrc.includes('export type {') && lazySrc.includes('export function preloadStage3D'));
check('Stage3D.tsx 未反向依赖 Stage3DLazy', stage3dHasNoBackRef);

console.log('\n== 2. appSections/ 静态契约与无悬空引用检查 ==');
const sectionFiles = [
  'index.ts',
  'ProjectSetupSection.tsx',
  'EditorInspectorSection.tsx',
  'PreflightChecksSection.tsx',
  'ReplayViewSection.tsx',
];
const sectionContents = new Map();
for (const f of sectionFiles) {
  const full = join(SECTIONS_DIR, f);
  const okExists = existsSync(full);
  check(`存在 appSections/${f}`, okExists);
  if (okExists) sectionContents.set(f, readFileSync(full, 'utf8'));
}

let danglingImports = [];
let circularToApp = [];
let directStage3dImport = [];
for (const [f, src] of sectionContents) {
  const full = join(SECTIONS_DIR, f);
  for (const spec of extractRelativeImports(src)) {
    const resolved = resolveTsRelative(full, spec);
    if (!resolved) danglingImports.push(`${f} -> ${spec}`);
    if (/\/App(?:\.tsx)?$/.test(spec) || spec === '../App') circularToApp.push(`${f} -> ${spec}`);
    if (/Stage3D/.test(spec)) directStage3dImport.push(`${f} -> ${spec}`);
  }
}
check('appSections 全部相对导入均可解析（无悬空引用）', danglingImports.length === 0, danglingImports.join(', '));
check('appSections 零反向依赖 App.tsx', circularToApp.length === 0, circularToApp.join(', '));
check('appSections 不直接静态引入 Stage3D', directStage3dImport.length === 0, directStage3dImport.join(', '));

const projSrc = sectionContents.get('ProjectSetupSection.tsx') ?? '';
check(
  'ProjectSetupSection 保留 DOM 契约与 Wave 2 槽位',
  projSrc.includes('data-testid="showcase-template-card"') &&
    projSrc.includes('data-testid="load-showcase-btn"') &&
    projSrc.includes('afterOverviewSlot') &&
    projSrc.includes('afterMediaSlot') &&
    projSrc.includes('footerSlot'),
);

const edSrc = sectionContents.get('EditorInspectorSection.tsx') ?? '';
check(
  'EditorInspectorSection 保留 DOM 契约与 Wave 2 槽位',
  edSrc.includes('<aside className="editor-inspector" aria-label={S.wsInspector}>') &&
    edSrc.includes('className="wp-event-editor"') &&
    edSrc.includes('className="formation-select"') &&
    edSrc.includes('className="inspector-aux-panels"') &&
    edSrc.includes('afterToolsSlot') &&
    edSrc.includes('extraAuxPanelsSlot'),
);

const pfSrc = sectionContents.get('PreflightChecksSection.tsx') ?? '';
check(
  'PreflightChecksSection 保留安全门禁 DOM 契约与 Wave 2 槽位',
  pfSrc.includes('<PreflightPanel') &&
    pfSrc.includes('<PerimeterCheckPanel') &&
    pfSrc.includes('className="ladder-bar"') &&
    pfSrc.includes('className="rehearsal-panel"') &&
    pfSrc.includes('disabled={showRunning || dryTest || globalEstopLatched}') &&
    pfSrc.includes('managedSimSlot') &&
    pfSrc.includes('oscOutputSlot') &&
    pfSrc.includes('linkQualitySlot') &&
    pfSrc.includes('topicBrowserSlot'),
);

const rpSrc = sectionContents.get('ReplayViewSection.tsx') ?? '';
check(
  'ReplayViewSection 保留录播/回放 DOM 契约与 Wave 2 槽位',
  rpSrc.includes('export function RecordingsOverviewSection') &&
    rpSrc.includes('export function ReplayBarSection') &&
    rpSrc.includes('export function ReplayTransportControls') &&
    rpSrc.includes('className="recordings-page"') &&
    rpSrc.includes('className="replay-bar"') &&
    rpSrc.includes('className="replay-speed"') &&
    rpSrc.includes('mediaSyncSlot') &&
    rpSrc.includes('afterReplayBarSlot') &&
    rpSrc.includes('extraExportsSlot'),
);

console.log('\n== 3. Vite 生产构建分包与依赖图实测校验 ==');
const prodRes = await build({
  configFile: VITE_CONFIG_FILE,
  root: CONSOLE_DIR,
  logLevel: 'silent',
  build: { write: false },
});
const prodOutput = (Array.isArray(prodRes) ? prodRes[0] : prodRes).output;
const prodChunks = prodOutput.filter((o) => o.type === 'chunk');
const prodAssets = prodOutput.filter((o) => o.type === 'asset');

const entryChunk = prodChunks.find((c) => c.isEntry);
const threeChunk = prodChunks.find((c) => c.name === 'three');
const r3fChunk = prodChunks.find((c) => c.name === 'r3f-vendor');
const reactChunk = prodChunks.find((c) => c.name === 'react-vendor');
const openccChunk = prodChunks.find((c) => c.name === 'opencc');
const localesChunk = prodChunks.find((c) => c.name === 'i18n-locales');

check('生产入口 chunk 存在', Boolean(entryChunk), entryChunk?.fileName);
check('three 独立 vendor chunk 存在', Boolean(threeChunk), `${threeChunk?.fileName} (${viteKb(threeChunk).toFixed(2)} kB)`);
check('r3f-vendor 独立 chunk 存在', Boolean(r3fChunk), `${r3fChunk?.fileName} (${viteKb(r3fChunk).toFixed(2)} kB)`);
check('react-vendor 独立 chunk 存在', Boolean(reactChunk), `${reactChunk?.fileName} (${viteKb(reactChunk).toFixed(2)} kB)`);
check('opencc 独立 chunk 存在', Boolean(openccChunk), `${openccChunk?.fileName} (${viteKb(openccChunk).toFixed(2)} kB)`);
check('i18n-locales 独立 chunk 存在', Boolean(localesChunk), `${localesChunk?.fileName} (${viteKb(localesChunk).toFixed(2)} kB)`);

const threeModules = Object.keys(threeChunk?.modules ?? {});
const r3fModules = Object.keys(r3fChunk?.modules ?? {});
const entryModules = Object.keys(entryChunk?.modules ?? {});

check(
  'three chunk 覆盖 three 核心与 examples/jsm（OrbitControls / GLTFLoader）',
  threeModules.some((m) => m.includes('OrbitControls')) && threeModules.some((m) => m.includes('GLTFLoader')),
);
check(
  'r3f-vendor chunk 覆盖 @react-three/fiber 与 react-reconciler',
  r3fModules.some((m) => m.includes('@react-three/fiber')) && r3fModules.some((m) => m.includes('react-reconciler')),
);
check(
  '入口 chunk 零包含 node_modules/three 与 @react-three/fiber',
  !entryModules.some((m) => m.includes('/node_modules/three/') || m.includes('/node_modules/@react-three/')),
);

const entryKb = viteKb(entryChunk);
const dropPct = ((BASELINE_ENTRY_KB - entryKb) / BASELINE_ENTRY_KB) * 100;
check(
  '入口主 chunk 体积显著下降且低于 750 kB 警戒线',
  entryKb > 0 && entryKb < 750 && dropPct >= 35,
  `${entryKb.toFixed(2)} kB (UTF-8 ${utf8Kb(entryChunk).toFixed(2)} kB) vs 基线 ${BASELINE_ENTRY_KB.toFixed(2)} kB (-${dropPct.toFixed(1)}%)`,
);

const cycles = findChunkCycles(prodChunks);
check('生产 chunk 静态导入图零循环依赖', cycles.length === 0, cycles.join(' | '));

const indexHtmlAsset = prodAssets.find((a) => a.fileName === 'index.html');
const indexHtml = typeof indexHtmlAsset?.source === 'string' ? indexHtmlAsset.source : '';
const emittedFiles = new Set(prodOutput.map((o) => o.fileName));
const htmlRefs = [...indexHtml.matchAll(/(?:src|href)="\/(assets\/[^"]+)"/g)].map((m) => m[1]);
const missingHtmlRefs = htmlRefs.filter((r) => !emittedFiles.has(r));
check('index.html 引用的全部资产均已产出（无悬空引用）', htmlRefs.length > 0 && missingHtmlRefs.length === 0, `${htmlRefs.length} refs`);

console.log('\n== 4. Stage3DLazy + appSections 虚拟入口真实懒拆验证 ==');
const VIRTUAL_ENTRY_ID = '\0virtual:console-slim-entry.tsx';
const lazyBuildRes = await build({
  configFile: VITE_CONFIG_FILE,
  root: CONSOLE_DIR,
  logLevel: 'silent',
  plugins: [
    {
      name: 'virtual-console-slim-probe',
      resolveId(id) {
        if (id === VIRTUAL_ENTRY_ID) return VIRTUAL_ENTRY_ID;
        return null;
      },
      load(id) {
        if (id !== VIRTUAL_ENTRY_ID) return null;
        return `
          import { Stage3DLazy, preloadStage3D } from ${JSON.stringify(join(SRC_DIR, 'Stage3DLazy.tsx'))};
          import {
            ProjectSetupSection,
            EditorInspectorSection,
            PreflightChecksSection,
            RecordingsOverviewSection,
            ReplayBarSection,
            ReplayTransportControls,
          } from ${JSON.stringify(join(SECTIONS_DIR, 'index.ts'))};
          export {
            Stage3DLazy,
            preloadStage3D,
            ProjectSetupSection,
            EditorInspectorSection,
            PreflightChecksSection,
            RecordingsOverviewSection,
            ReplayBarSection,
            ReplayTransportControls,
          };
        `;
      },
    },
  ],
  build: {
    write: false,
    rollupOptions: {
      input: VIRTUAL_ENTRY_ID,
      preserveEntrySignatures: 'strict',
    },
  },
});

const lazyOutput = (Array.isArray(lazyBuildRes) ? lazyBuildRes[0] : lazyBuildRes).output;
const lazyChunks = lazyOutput.filter((o) => o.type === 'chunk');
const lazyEntry = lazyChunks.find((c) => c.isEntry);
const lazyStage3dChunk = lazyChunks.find((c) =>
  Object.keys(c.modules).some((m) => m.endsWith('/Stage3D.tsx')),
);
const lazyThreeChunk = lazyChunks.find((c) => c.name === 'three');
const lazyR3fChunk = lazyChunks.find((c) => c.name === 'r3f-vendor');

const lazyReach = lazyEntry ? collectReachable(lazyChunks, lazyEntry.fileName) : { staticSet: new Set(), dynamicSet: new Set() };
const stage3dReach = lazyStage3dChunk
  ? collectReachable(lazyChunks, lazyStage3dChunk.fileName)
  : { staticSet: new Set(), dynamicSet: new Set() };

check('虚拟入口成功编译 Stage3DLazy + 全部 appSections', Boolean(lazyEntry));
check('Stage3D 拆为独立非入口动态 chunk', Boolean(lazyStage3dChunk) && !lazyStage3dChunk.isEntry, lazyStage3dChunk?.fileName);
check(
  '虚拟入口传递静态依赖图不含 three / r3f-vendor / Stage3D',
  Boolean(lazyEntry) &&
    !lazyReach.staticSet.has(lazyThreeChunk?.fileName) &&
    !lazyReach.staticSet.has(lazyR3fChunk?.fileName) &&
    !lazyReach.staticSet.has(lazyStage3dChunk?.fileName),
  `staticGraph=${JSON.stringify([...lazyReach.staticSet])}`,
);
check(
  '虚拟入口 dynamicImports 指向 Stage3D 异步 chunk，且由该动态块按需拉取 three + r3f-vendor',
  Boolean(
    lazyStage3dChunk &&
      lazyReach.dynamicSet.has(lazyStage3dChunk.fileName) &&
      stage3dReach.staticSet.has(lazyThreeChunk?.fileName) &&
      stage3dReach.staticSet.has(lazyR3fChunk?.fileName),
  ),
  `dynamicImports=${JSON.stringify([...lazyReach.dynamicSet])}`,
);

const deferred3dKb = viteKb(lazyStage3dChunk) + viteKb(lazyThreeChunk) + viteKb(lazyR3fChunk);
check(
  'Wave 2 接入后可从首屏剥离的 3D 异步载荷 > 800 kB',
  deferred3dKb > 800,
  `Stage3D ${viteKb(lazyStage3dChunk).toFixed(1)} kB + three ${viteKb(lazyThreeChunk).toFixed(1)} kB + r3f ${viteKb(lazyR3fChunk).toFixed(1)} kB = ${deferred3dKb.toFixed(1)} kB`,
);
const lazyCycles = findChunkCycles(lazyChunks);
check('Stage3DLazy + appSections 虚拟构建零循环 chunk', lazyCycles.length === 0, lazyCycles.join(' | '));

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
