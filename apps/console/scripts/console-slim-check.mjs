/**
 * console-slim-check —— 路线 4（第二轮深度瘦身）静态契约 + 真实生产构建 3D 异步分包实测校验脚本。
 *
 * 验证内容（零磁盘残留，不生成临时 `.bundle.mjs`）：
 *  1. `Stage3DLazy.tsx` 静态契约：无顶层静态运行时 `Stage3D`/`three`/`@react-three/fiber` 依赖、
 *     仅经 `React.lazy(() => import('./Stage3D')...)` + `Suspense` 包装、纯中性灰 CSS token 无硬编码色值；
 *  2. `App.tsx` 与 `appSections/` 第二轮深度模块化静态契约与无悬空引用：
 *     - `App.tsx` 行数压至 ≤ 2,000 行，零静态运行时导入 `Stage3D`，完整接入全部 `appSections/*` 切片与懒加载面板；
 *     - `appSections/*` 全部相对导入存在、零循环回指 `App.tsx`、零静态直连 `Stage3D`（仅 `PerformStageSection` 经 `Stage3DLazy` 懒加载）；
 *     - 100% 保留原 DOM 结构、安全门禁、Wave 1 槽位及新增 Wave 2 槽位（`hotReloadSlot` / `rioLogPullSlot`）；
 *  3. 真实 Vite 生产构建分包与 3D 首屏剥离实测校验（内存 `write: false`）：
 *     - `Stage3D` 独立拆为非入口动态 chunk，且 `three`（含 `examples/jsm`）、`r3f-vendor`、`opencc`、
 *       `react-vendor`、`i18n-locales` 独立成包；
 *     - 入口主 chunk 传递静态依赖图零包含 `Stage3D` / `three` / `r3f-vendor`；
 *     - 生产 `index.html` 不对 `Stage3D` / `three` / `r3f-vendor` 发 `modulepreload`；
 *     - 入口主 chunk 经 `dynamicImports` 按需拉取 `Stage3D` 异步块及其依赖的 `three` + `r3f-vendor`（> 850 kB 剥离首屏）；
 *     - 入口主 chunk 体积较 `beta@9673622` 基线（1,268.89 kB）显著瘦身（< 750 kB，0 分包告警）；
 *     - 全 chunk 依赖图零循环导入；`index.html` 引用资产零悬空。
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

const BASELINE_ENTRY_KB = 1268.89;
const MAX_APP_LINES = 2000;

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

/** 提取相对静态与动态导入路径（排除 `import type` / `export type`） */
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

/** 计算从指定 chunk 出发静态可达的全部 chunk 及其聚合 dynamicImports */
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
  const state = new Map();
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
const appPath = join(SRC_DIR, 'App.tsx');
check('Stage3DLazy.tsx 文件存在', existsSync(lazyPath));
const lazySrc = readFileSync(lazyPath, 'utf8');
const stage3dSrc = readFileSync(stage3dPath, 'utf8');
const appSrc = readFileSync(appPath, 'utf8');
const appLineCount = appSrc.split('\n').length;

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

const appHasStaticStage3d = /(?:^|\n)\s*import\s+(?!type\b)[^;]*from\s+['"]\.\/Stage3D(?:\.tsx)?['"]/.test(appSrc);
check(`App.tsx 行数收敛至 ≤ ${MAX_APP_LINES} 行`, appLineCount <= MAX_APP_LINES, `${appLineCount} 行`);
check('App.tsx 零静态运行时导入 ./Stage3D 且经 PerformStageSection / Stage3DLazy 懒加载 3D', !appHasStaticStage3d && appSrc.includes('<PerformStageSection'));
check(
  'App.tsx 已接入全部 appSections 切片并保留 RadioFlasherPanelLazy 与懒加载工作区/面板',
  appSrc.includes("from './appSections'") &&
    appSrc.includes('<ProjectSetupSection') &&
    appSrc.includes('<EditorWorkspaceSectionLazy') &&
    appSrc.includes('<PreflightChecksSection') &&
    appSrc.includes('<LinkQualityDiagSlot') &&
    appSrc.includes('<TopicBrowserDiagSlot') &&
    appSrc.includes('<PerformStageSection') &&
    appSrc.includes('<RobotsFleetSection') &&
    appSrc.includes('<SessionTransportBar') &&
    appSrc.includes('<WorkspaceModalsSection') &&
    appSrc.includes('<AppOverlaysSection') &&
    appSrc.includes('<RecordingsOverviewSection') &&
    appSrc.includes('<ReplayBarSection') &&
    appSrc.includes('<RadioFlasherPanelLazy') &&
    appSrc.includes('<ManagedSimSectionLazy') &&
    appSrc.includes('<OscOutputPanelLazy') &&
    appSrc.includes('<ReplayMediaPanelLazy') &&
    appSrc.includes('<SectionErrorBoundary'),
);

console.log('\n== 2. appSections/ 静态契约与无悬空引用检查 ==');
const sectionFiles = [
  'index.ts',
  'ProjectSetupSection.tsx',
  'EditorInspectorSection.tsx',
  'EditorWorkspaceSection.tsx',
  'PreflightChecksSection.tsx',
  'DiagnosticsSlotsSection.tsx',
  'PerformStageSection.tsx',
  'RobotsFleetSection.tsx',
  'SessionTransportBar.tsx',
  'AppModalsSection.tsx',
  'ReplayViewSection.tsx',
  'exportHelpers.ts',
  'useRobotFootprints.ts',
  'useDispatchEstopAudit.ts',
  'useDiagnosticsFeed.ts',
  'useStage3DViewData.ts',
  'usePreflightGate.ts',
  'useAppTauriBindings.ts',
  'buildAppAiContext.ts',
];
const sectionContents = new Map();
for (const f of sectionFiles) {
  const full = join(SECTIONS_DIR, f);
  const okExists = existsSync(full);
  check(`存在 appSections/${f}`, okExists);
  if (okExists) sectionContents.set(f, readFileSync(full, 'utf8'));
}

const danglingImports = [];
const circularToApp = [];
const directStage3dImport = [];
for (const [f, src] of sectionContents) {
  const full = join(SECTIONS_DIR, f);
  for (const spec of extractRelativeImports(src)) {
    const resolved = resolveTsRelative(full, spec);
    if (!resolved) danglingImports.push(`${f} -> ${spec}`);
    if (/\/App(?:\.tsx)?$/.test(spec) || spec === '../App') circularToApp.push(`${f} -> ${spec}`);
    if (/(?:^|\/)Stage3D(?:\.tsx)?$/.test(spec)) directStage3dImport.push(`${f} -> ${spec}`);
  }
}
check('appSections 全部相对导入均可解析（无悬空引用）', danglingImports.length === 0, danglingImports.join(', '));
check('appSections 零反向依赖 App.tsx', circularToApp.length === 0, circularToApp.join(', '));
check('appSections 零静态直连 Stage3D（仅允许经 Stage3DLazy 按需加载）', directStage3dImport.length === 0, directStage3dImport.join(', '));

const projSrc = sectionContents.get('ProjectSetupSection.tsx') ?? '';
check(
  'ProjectSetupSection 保留 1 屏双栏总览与示范演出入口契约',
  projSrc.includes('data-testid="showcase-template-card"') &&
    projSrc.includes('data-testid="load-showcase-btn"') &&
    projSrc.includes('<ProjectOverview') &&
    projSrc.includes('fourStatus=') &&
    projSrc.includes('rightColumnExtra='),
);

const edSrc = sectionContents.get('EditorInspectorSection.tsx') ?? '';
const edWsSrc = sectionContents.get('EditorWorkspaceSection.tsx') ?? '';
check(
  'EditorInspectorSection / EditorWorkspaceSection 保留 4 标签检查器、三模式画布工具栏与 hotReloadSlot 契约',
  edSrc.includes('<aside className="editor-inspector" aria-label={S.wsInspector}>') &&
    edSrc.includes('data-testid="inspector-tab-path"') &&
    edSrc.includes('data-testid="inspector-tab-import"') &&
    edSrc.includes('data-testid="inspector-tab-audio"') &&
    edSrc.includes('data-testid="inspector-tab-video"') &&
    edSrc.includes('<ExternalImportPanelLazy') &&
    edSrc.includes('className="wp-event-editor"') &&
    edSrc.includes('className="formation-select"') &&
    edSrc.includes('className="inspector-aux-panels"') &&
    edSrc.includes('afterToolsSlot') &&
    edSrc.includes('hotReloadSlot') &&
    edSrc.includes('extraAuxPanelsSlot') &&
    edWsSrc.includes('className="editor-workspace"') &&
    edWsSrc.includes('data-testid="editor-mode-zones"') &&
    edWsSrc.includes('className="editor-bar local-preview"') &&
    edWsSrc.includes('hotReloadSlot={hotReloadSlot}'),
);

const pfSrc = sectionContents.get('PreflightChecksSection.tsx') ?? '';
check(
  'PreflightChecksSection 保留 2 列发车台、安全阶梯/干测试/只读/回位门禁与 oscOutputSlot 契约',
  pfSrc.includes('<PreflightPanel') &&
    pfSrc.includes('<PerimeterCheckPanel') &&
    pfSrc.includes('className="ladder-card"') &&
    pfSrc.includes('className="ladder-bar"') &&
    pfSrc.includes('className="rehearsal-panel"') &&
    pfSrc.includes('disabled={showRunning || dryTest || globalEstopLatched || readonlyMode}') &&
    pfSrc.includes('oscOutputSlot'),
);

const diagSlotsSrc = sectionContents.get('DiagnosticsSlotsSection.tsx') ?? '';
check(
  'DiagnosticsSlotsSection 保留懒加载链路/Topic 诊断槽与置顶 MechanismChart（已移除冗余旧 TopicBrowser）',
  diagSlotsSrc.includes('LinkQualityPanelLazy') &&
    diagSlotsSrc.includes('TopicBrowserPanelLazy') &&
    diagSlotsSrc.includes('data-testid="tb-pinned-chart"') &&
    diagSlotsSrc.includes('<MechanismChart') &&
    !diagSlotsSrc.includes("from '../TopicBrowser'"),
);

const performSrc = sectionContents.get('PerformStageSection.tsx') ?? '';
check(
  'PerformStageSection 保留雷达/2D/3D 切换、懒加载 RadarDispatchView / Stage3DLazy、3D 叠加层开关与 2D SVG 舞台契约',
  performSrc.includes("from '../Stage3DLazy'") &&
    performSrc.includes('<Stage3DLazy') &&
    performSrc.includes('preloadStage3D') &&
    performSrc.includes('className="canvas-bar"') &&
    performSrc.includes('data-testid="stage3d-toggle-zones"') &&
    performSrc.includes('data-testid="stage3d-toggle-perimeter"') &&
    performSrc.includes('data-stage3d-estop-halos=') &&
    performSrc.includes('<RadarDispatchViewLazy') &&
    performSrc.includes('commandBarLeadingSlot=') &&
    performSrc.includes('fillContainer') &&
    performSrc.includes('className="stage"'),
);

const robotsSrc = sectionContents.get('RobotsFleetSection.tsx') ?? '';
check(
  'RobotsFleetSection 保留 3 子页签机队枢纽（机队/托管仿真/链路诊断）与干测试/急停/Radio 刷写安全门禁',
  robotsSrc.includes('className="panel robots-panel"') &&
    robotsSrc.includes('data-testid="robots-tab-fleet"') &&
    robotsSrc.includes('data-testid="robots-tab-sim"') &&
    robotsSrc.includes('data-testid="robots-tab-diag"') &&
    robotsSrc.includes('managedSimSlot') &&
    robotsSrc.includes('linkQualitySlot') &&
    robotsSrc.includes('topicBrowserSlot') &&
    robotsSrc.includes('className="rm-connect-all"') &&
    robotsSrc.includes('className="rf-inline-btn"') &&
    robotsSrc.includes('disabled={showRunning || anyRobotEnabled}') &&
    robotsSrc.includes("disabled={(dryTest || globalEstopLatched) && ds?.state !== 'enabled'}"),
);

const barSrc = sectionContents.get('SessionTransportBar.tsx') ?? '';
check(
  'SessionTransportBar 保留走带栏、动态巡边+预检+只读硬门禁与全局急停按键契约',
  barSrc.includes('<header className="session-transport"') &&
    barSrc.includes("data-perimeter-ready={perimeterReady ? 'true' : 'false'}") &&
    barSrc.includes('dryTest || globalEstopLatched || readonlyMode || !perimeterReady || startBlockedByPreflight') &&
    barSrc.includes('disabled={startDisabled}') &&
    barSrc.includes('className="estop-btn global-estop"') &&
    barSrc.includes('<ReplayTransportControls'),
);

const modalsSrc = sectionContents.get('AppModalsSection.tsx') ?? '';
check(
  'AppModalsSection 保留懒加载安全阶梯/首启向导/AI/偏好/场地弹窗与非阻塞排练笔记浮层契约',
  modalsSrc.includes('export function WorkspaceModalsSection') &&
    modalsSrc.includes('export function AppOverlaysSection') &&
    modalsSrc.includes('<LadderCeremonyLazy') &&
    modalsSrc.includes('<FirstRunGuideLazy') &&
    modalsSrc.includes('data-testid="rehearsal-note-overlay"') &&
    modalsSrc.includes('className="ai-drawer"') &&
    modalsSrc.includes('<PreferencesLazy') &&
    modalsSrc.includes('<FieldMapDialogLazy'),
);

const rpSrc = sectionContents.get('ReplayViewSection.tsx') ?? '';
check(
  'ReplayViewSection 保留录播/回放 DOM 契约与 Wave 2 槽位（含 rioLogPullSlot）',
  rpSrc.includes('export function RecordingsOverviewSection') &&
    rpSrc.includes('export function ReplayBarSection') &&
    rpSrc.includes('export function ReplayTransportControls') &&
    rpSrc.includes('className="recordings-page"') &&
    rpSrc.includes('className="replay-bar"') &&
    rpSrc.includes('className="replay-speed"') &&
    rpSrc.includes('rioLogPullSlot') &&
    rpSrc.includes('mediaSyncSlot') &&
    rpSrc.includes('afterReplayBarSlot') &&
    rpSrc.includes('extraExportsSlot'),
);

console.log('\n== 3. Vite 真实生产构建 3D 异步分包与依赖图实测校验 ==');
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
const stage3dChunk = prodChunks.find((c) =>
  Object.keys(c.modules).some((m) => m.endsWith('/Stage3D.tsx')),
);
const threeChunk = prodChunks.find((c) => c.name === 'three');
const r3fChunk = prodChunks.find((c) => c.name === 'r3f-vendor');
const reactChunk = prodChunks.find((c) => c.name === 'react-vendor');
const openccChunk = prodChunks.find((c) => c.name === 'opencc');
const localesChunk = prodChunks.find((c) => c.name === 'i18n-locales');

check('生产入口 chunk 存在', Boolean(entryChunk), entryChunk?.fileName);
check('Stage3D 拆为独立非入口动态 chunk', Boolean(stage3dChunk) && !stage3dChunk.isEntry, `${stage3dChunk?.fileName} (${viteKb(stage3dChunk).toFixed(2)} kB)`);
check('three 独立 vendor chunk 存在', Boolean(threeChunk), `${threeChunk?.fileName} (${viteKb(threeChunk).toFixed(2)} kB)`);
check('r3f-vendor 独立 chunk 存在', Boolean(r3fChunk), `${r3fChunk?.fileName} (${viteKb(r3fChunk).toFixed(2)} kB)`);
check('react-vendor 独立 chunk 存在', Boolean(reactChunk), `${reactChunk?.fileName} (${viteKb(reactChunk).toFixed(2)} kB)`);
check('opencc 独立 chunk 存在', Boolean(openccChunk), `${openccChunk?.fileName} (${viteKb(openccChunk).toFixed(2)} kB)`);
check('i18n-locales 独立 chunk 存在', Boolean(localesChunk), `${localesChunk?.fileName} (${viteKb(localesChunk).toFixed(2)} kB)`);

const threeModules = Object.keys(threeChunk?.modules ?? {});
const r3fModules = Object.keys(r3fChunk?.modules ?? {});
const entryModules = Object.keys(entryChunk?.modules ?? {});

check(
  'three chunk 覆盖 three 核心与 examples/jsm（OrbitControls）',
  threeModules.some((m) => m.includes('OrbitControls')),
);
check(
  'r3f-vendor chunk 覆盖 @react-three/fiber 与 react-reconciler',
  r3fModules.some((m) => m.includes('@react-three/fiber')) && r3fModules.some((m) => m.includes('react-reconciler')),
);
check(
  '入口 chunk 零包含 Stage3D / stage3dOverlays / three / @react-three/fiber',
  !entryModules.some(
    (m) =>
      m.endsWith('/Stage3D.tsx') ||
      m.endsWith('/stage3dOverlays.ts') ||
      m.includes('/node_modules/three/') ||
      m.includes('/node_modules/@react-three/'),
  ),
);

const entryReach = entryChunk ? collectReachable(prodChunks, entryChunk.fileName) : { staticSet: new Set(), dynamicSet: new Set() };
const stage3dReach = stage3dChunk ? collectReachable(prodChunks, stage3dChunk.fileName) : { staticSet: new Set(), dynamicSet: new Set() };

check(
  '首屏入口传递静态依赖图完全剥离 Stage3D / three / r3f-vendor',
  Boolean(entryChunk) &&
    !entryReach.staticSet.has(stage3dChunk?.fileName) &&
    !entryReach.staticSet.has(threeChunk?.fileName) &&
    !entryReach.staticSet.has(r3fChunk?.fileName),
  `staticGraph=${JSON.stringify([...entryReach.staticSet])}`,
);
check(
  '首屏入口经 dynamicImports 按需加载 Stage3D 异步块并拉取 three + r3f-vendor',
  Boolean(
    stage3dChunk &&
      entryReach.dynamicSet.has(stage3dChunk.fileName) &&
      stage3dReach.staticSet.has(threeChunk?.fileName) &&
      stage3dReach.staticSet.has(r3fChunk?.fileName),
  ),
  `stage3dDynamic=${stage3dChunk?.fileName}`,
);

const deferred3dKb = viteKb(stage3dChunk) + viteKb(threeChunk) + viteKb(r3fChunk);
check(
  '首屏异步剥离的 3D 载荷 > 850 kB',
  deferred3dKb > 850,
  `Stage3D ${viteKb(stage3dChunk).toFixed(1)} kB + three ${viteKb(threeChunk).toFixed(1)} kB + r3f ${viteKb(r3fChunk).toFixed(1)} kB = ${deferred3dKb.toFixed(1)} kB`,
);

const entryKb = viteKb(entryChunk);
const dropPct = ((BASELINE_ENTRY_KB - entryKb) / BASELINE_ENTRY_KB) * 100;
check(
  '入口主 chunk 体积显著下降且低于 750 kB 警戒线',
  entryKb > 0 && entryKb < 750 && dropPct >= 40,
  `${entryKb.toFixed(2)} kB (UTF-8 ${utf8Kb(entryChunk).toFixed(2)} kB) vs 9673622 基线 ${BASELINE_ENTRY_KB.toFixed(2)} kB (-${dropPct.toFixed(1)}%)`,
);

const cycles = findChunkCycles(prodChunks);
check('生产 chunk 静态导入图零循环依赖', cycles.length === 0, cycles.join(' | '));

const indexHtmlAsset = prodAssets.find((a) => a.fileName === 'index.html');
const indexHtml = typeof indexHtmlAsset?.source === 'string' ? indexHtmlAsset.source : '';
const emittedFiles = new Set(prodOutput.map((o) => o.fileName));
const htmlRefs = [...indexHtml.matchAll(/(?:src|href)="\/(assets\/[^"]+)"/g)].map((m) => m[1]);
const missingHtmlRefs = htmlRefs.filter((r) => !emittedFiles.has(r));
check('index.html 引用的全部资产均已产出（无悬空引用）', htmlRefs.length > 0 && missingHtmlRefs.length === 0, `${htmlRefs.length} refs`);

const htmlPreloads3d = htmlRefs.filter(
  (r) => r === stage3dChunk?.fileName || r === threeChunk?.fileName || r === r3fChunk?.fileName,
);
check(
  'index.html 首屏不预加载 Stage3D / three / r3f-vendor',
  htmlPreloads3d.length === 0,
  htmlPreloads3d.length === 0 ? `preloads=${JSON.stringify(htmlRefs)}` : `unexpected=${JSON.stringify(htmlPreloads3d)}`,
);

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
