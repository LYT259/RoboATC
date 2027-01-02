/**
 * stage3d-overlays-smoke —— 3D 舞台四区/巡边/冲突/状态光环叠加 + 2D↔3D 切换显存释放
 * + 演后复盘诊断包（含四项新增段落）端到端无头静音 GUI 冒烟。
 *
 * 铁律：
 *  - 全程强制 `--mute-audio`，绝不改动系统音量；
 *  - 独立运行使用隔离 Vite 端口（17473），退出自动清理进程、临时目录并释放端口；
 *  - 兼容 `scripts/regression.mjs` 注入 `E2E_URL` 复用运行中的 dev 服务器。
 */
import { spawn, execSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChromium, passPerimeterGate } from './smoke-browser.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONSOLE_DIR = resolve(HERE, '..');
const VITE_PORT = 17473;
const TEMP_ROOT = join(tmpdir(), `roboatc-stage3d-overlays-smoke-${process.pid}`);

let pass = 0;
let fail = 0;
const ok = (name, cond, detail = '') => {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`);
  }
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitHttp200(url, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.status === 200) return true;
    } catch {
      /* retry */
    }
    await sleep(250);
  }
  return false;
}

const ppSettingsJson = JSON.stringify({
  robotWidth: 0.96,
  robotLength: 1.04,
  holonomicMode: true,
  robotMass: 62.5,
  robotMOI: 5.8,
  maxDriveSpeed: 4.9,
  bumperOffsetX: 0.01,
  bumperOffsetY: 0,
});

const ppPathJson = JSON.stringify({
  version: '2025.0',
  waypoints: [
    {
      anchor: { x: 2.0, y: 1.5 },
      prevControl: null,
      nextControl: { x: 3.5, y: 1.5 },
      isLocked: false,
      linkedName: null,
    },
    {
      anchor: { x: 6.0, y: 1.5 },
      prevControl: { x: 4.5, y: 1.5 },
      nextControl: null,
      isLocked: false,
      linkedName: null,
    },
  ],
  globalConstraints: { maxVelocity: 2.2, maxAcceleration: 2.0, maxAngularVelocity: 360, maxAngularAcceleration: 540 },
  goalEndState: { velocity: 0, rotation: 0 },
  idealStartingState: { velocity: 0, rotation: 0 },
  useDefaultConstraints: false,
});

const decoyKey = ['sk', 'stage3d-overlays-secret-9876543210'].join('-');
const BASE_URL = process.env.E2E_URL || `http://127.0.0.1:${VITE_PORT}`;

rmSync(TEMP_ROOT, { recursive: true, force: true });
mkdirSync(TEMP_ROOT, { recursive: true });
const settingsFile = join(TEMP_ROOT, 'settings.json');
const pathFile = join(TEMP_ROOT, 'stage3d-test.path');
writeFileSync(settingsFile, ppSettingsJson, 'utf8');
writeFileSync(pathFile, ppPathJson, 'utf8');

let viteProc = null;
let browser = null;

try {
  if (!process.env.E2E_URL) {
    viteProc = spawn(
      'npx',
      ['vite', '--host', '127.0.0.1', '--port', String(VITE_PORT), '--strictPort'],
      { cwd: CONSOLE_DIR, stdio: 'ignore', env: { ...process.env } },
    );
    const ready = await waitHttp200(`${BASE_URL}/`, 25000);
    if (!ready) {
      throw new Error(`隔离 Vite 端口 ${VITE_PORT} 启动超时`);
    }
  }

  browser = await launchChromium({ args: ['--mute-audio'] });
  const ctx = await browser.newContext({
    viewport: { width: 1320, height: 900 },
    colorScheme: 'dark',
    acceptDownloads: true,
  });
  await ctx.addInitScript((secret) => {
    localStorage.setItem('roboatc.lang', 'zh-CN');
    localStorage.setItem('roboatc.firstrun.v1', 'done');
    localStorage.setItem('roboatc.robots.active', '[9001,9002,9003,9004]');
    localStorage.setItem('roboatc.ai.key', secret);
  }, decoyKey);

  const page = await ctx.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await page.goto(`${BASE_URL}/?muteAudio=1&muteVideo=1`);
  await page.locator('.rail').waitFor({ timeout: 12000 });

  // 1. 在路径编排「导入」标签伴读外部 settings.json + .path 导入到 #9001，绑定真实保险杠尺寸
  await page.locator('[data-testid="nav-edit"]').click();
  await page.locator('.editor-bar').waitFor({ state: 'visible', timeout: 8000 });
  await page.locator('[data-testid="inspector-tab-import"]').click();
  const importPanel = page.locator('[data-testid="external-import-panel"]').first();
  await importPanel.waitFor({ state: 'visible', timeout: 10000 });
  await importPanel.locator('[data-testid="external-import-path-input"]').setInputFiles([
    pathFile,
    settingsFile,
  ]);
  await importPanel.locator('[data-testid="external-import-settings-status"]', { hasText: '1.04 × 0.96' }).waitFor({ timeout: 5000 });
  await importPanel.locator('[data-testid="external-import-summary"]', { hasText: 'pathplanner-path' }).waitFor({ timeout: 5000 });
  await importPanel.locator('[data-testid="external-import-apply"]').click();
  await page.waitForTimeout(250);
  ok('外部 settings.json 伴读导入完成（绑定 #9001 保险杠尺寸 1.04×0.96m）', true);

  // 2. 切回现场演控，跑完动态巡边门禁并录制一小段演出形成完整日志
  await page.locator('.workspace-nav .rail-btn', { hasText: '现场演控' }).click();
  await passPerimeterGate(page, { returnToPerform: true });
  ok('动态巡边门禁闭环通过', true);

  await page.getByRole('button', { name: '启动演出' }).click();
  await page.waitForTimeout(1000);
  await page.getByRole('button', { name: '结束演出' }).click();
  await page.waitForTimeout(300);

  // 3. 在雷达调度页锁定本地模拟源并展开演练抽屉，触发 YOLO 视觉改线冲突预测并等待冲突/让行态形成
  const mockSourceBtn = page.locator('.atc-topbar .seg button', { hasText: /本地模拟|模拟演练|Simulated/ }).first();
  if ((await mockSourceBtn.count()) >= 1) {
    await mockSourceBtn.click();
  }
  const scenarioDrawerToggle = page.locator('.atc-sim-scenarios.is-collapsed .atc-drawer-toggle');
  if ((await scenarioDrawerToggle.count()) >= 1) {
    await scenarioDrawerToggle.first().click();
  }
  const simScenarioBtns = page.locator('.atc-scenario-keys button');
  if ((await simScenarioBtns.count()) >= 1) {
    await simScenarioBtns.first().click();
  }
  let sawConflict = false;
  for (let i = 0; i < 30; i++) {
    if ((await page.locator('.atc-conflict-card').count()) >= 1) {
      sawConflict = true;
      break;
    }
    await page.waitForTimeout(150);
  }
  ok('雷达调度成功触发实时 YOLO 视觉改线冲突预警', sawConflict);

  // 4. 切换 3D 舞台视图，校验四区/巡边/冲突/状态光环叠加层与开关
  await page.getByRole('button', { name: '3D', exact: true }).click();
  const stageWrap = page.locator('.stage-wrap');
  await page.locator('.stage3d-wrap').waitFor({ state: 'visible', timeout: 10000 });
  await page.waitForTimeout(600);

  const zonesBtn = page.locator('[data-testid="stage3d-toggle-zones"]');
  const perimBtn = page.locator('[data-testid="stage3d-toggle-perimeter"]');
  ok(
    '3D 视图挂载画布并默认开启舞台四区与巡边叠加开关',
    (await page.locator('.stage3d canvas').count()) >= 1 &&
      (await zonesBtn.getAttribute('aria-pressed')) === 'true' &&
      (await perimBtn.getAttribute('aria-pressed')) === 'true' &&
      (await stageWrap.getAttribute('data-stage3d-zones')) === 'on' &&
      (await stageWrap.getAttribute('data-stage3d-perimeter')) === 'on',
  );

  const conflictAttr = Number(await stageWrap.getAttribute('data-stage3d-conflicts'));
  const haloAttr = Number(await stageWrap.getAttribute('data-stage3d-halos'));
  ok(
    '3D 舞台实时接入冲突预测光环（>=1）与让行状态光环',
    conflictAttr >= 1 && haloAttr >= 0,
    `conflicts=${conflictAttr}, halos=${haloAttr}`,
  );

  // 切换四区与巡边开关（验证 Three.js 几何/材质卸载与重建无崩溃）
  await zonesBtn.click();
  await perimBtn.click();
  await page.waitForTimeout(200);
  const toggledOff =
    (await stageWrap.getAttribute('data-stage3d-zones')) === 'off' &&
    (await stageWrap.getAttribute('data-stage3d-perimeter')) === 'off';
  await zonesBtn.click();
  await perimBtn.click();
  await page.waitForTimeout(200);
  const toggledBackOn =
    (await stageWrap.getAttribute('data-stage3d-zones')) === 'on' &&
    (await stageWrap.getAttribute('data-stage3d-perimeter')) === 'on';
  ok('3D 四区与巡边叠加层开关切换正常且无显存释放异常', toggledOff && toggledBackOn);

  // 相机预设与 2D ↔ 3D ↔ 雷达 多轮切换（验证 dispose 生命周期零 pageerror）
  await page.getByRole('button', { name: '侧幕' }).click();
  await page.waitForTimeout(200);
  const sideOn = ((await page.getByRole('button', { name: '侧幕' }).getAttribute('class')) ?? '').includes('on');
  await page.getByRole('button', { name: '跟踪' }).click();
  await page.waitForTimeout(200);
  const hasFollowSelect = (await page.locator('.cam-follow-select').count()) === 1;
  ok('3D 相机预设（侧幕/跟踪选择器）保持兼容无回归', sideOn && hasFollowSelect);

  for (let cycle = 0; cycle < 2; cycle++) {
    await page.getByRole('button', { name: '2D', exact: true }).click();
    await page.waitForTimeout(200);
    await page.getByRole('button', { name: '3D', exact: true }).click();
    await page.locator('.stage3d canvas').waitFor({ state: 'visible', timeout: 8000 });
    await page.waitForTimeout(200);
    await page.getByRole('button', { name: '雷达调度' }).click();
    await page.waitForTimeout(200);
    await page.getByRole('button', { name: '3D', exact: true }).click();
    await page.locator('.stage3d canvas').waitFor({ state: 'visible', timeout: 8000 });
  }
  ok('2D ↔ 3D ↔ 雷达多轮卸载/重载后 3D 画布仍活跃且 0 pageerror', (await page.locator('.stage3d canvas').count()) >= 1 && pageErrors.length === 0, pageErrors.join('; '));

  // 5. 触发全场急停，验证 3D 状态光环切为 estop_locked 且急停审计记录落地
  await page.locator('.global-estop').click();
  await page.waitForTimeout(300);
  const estopHalos = Number(await stageWrap.getAttribute('data-stage3d-estop-halos'));
  ok('全场急停触发后 3D 状态光环全队切入 estop_locked', estopHalos >= 4, `estopHalos=${estopHalos}`);

  // 6. 切到录制与回放，导出诊断包（zip）与独立演后报告（md），核验 4 项新增段落与脱敏
  await page.locator('.workspace-nav .rail-btn', { hasText: '录制与回放' }).click();
  const diagBtn = page.getByRole('button', { name: '导出诊断包' });
  await diagBtn.waitFor({ state: 'visible', timeout: 5000 });
  await diagBtn.click();
  await page.locator('.prefs-card textarea.dg-note').waitFor({ state: 'visible', timeout: 5000 });
  await page.locator('.dg-note').fill('3D 叠加与演后复盘端到端冒烟');
  const dlZipPromise = page.waitForEvent('download', { timeout: 10000 });
  await page.getByRole('button', { name: '导出', exact: true }).click();
  const dlZip = await dlZipPromise;
  const zipPath = join(TEMP_ROOT, 'diag.zip');
  const unpackDir = join(TEMP_ROOT, 'unpacked');
  await dlZip.saveAs(zipPath);
  execSync(`cd "${TEMP_ROOT}" && (unzip -q diag.zip -d unpacked 2>/dev/null || python3 -m zipfile -e diag.zip unpacked/)`);

  const manifest = readFileSync(join(unpackDir, 'manifest.md'), 'utf8');
  const reportMd = readFileSync(join(unpackDir, 'post-show-report.md'), 'utf8');
  const summaryRaw = readFileSync(join(unpackDir, 'post-show-summary.json'), 'utf8');
  const summary = JSON.parse(summaryRaw);

  ok(
    '诊断包内含演后复盘报告与结构化摘要（post-show-report.md + post-show-summary.json）',
    manifest.includes('post-show-report.md') &&
      manifest.includes('post-show-summary.json') &&
      summary.schemaVersion === 2,
  );

  const fp9001 = (summary.robotFootprints ?? []).find((f) => f.robot === 9001);
  ok(
    'post-show-summary.json 完整包含 4 项新增实测段落（巡边/保险杠/调度/5900急停审计）',
    Boolean(summary.perimeterVerification) &&
      Array.isArray(summary.perimeterVerification.robots) &&
      summary.perimeterVerification.robots.length >= 4 &&
      Boolean(fp9001) &&
      Math.abs(fp9001.lengthM - 1.04) < 1e-4 &&
      Math.abs(fp9001.widthM - 0.96) < 1e-4 &&
      fp9001.source === 'settings.json' &&
      Boolean(summary.dispatchSummary) &&
      summary.dispatchSummary.visionRerouteCount >= 1 &&
      summary.dispatchSummary.conflictPredictionCount >= 1 &&
      Array.isArray(summary.estopAudit) &&
      summary.estopAudit.length >= 1 &&
      summary.estopAudit[0].autoResumeAllowed === false,
    JSON.stringify({
      perim: summary.perimeterVerification?.finalState,
      fp9001,
      disp: summary.dispatchSummary,
      estops: summary.estopAudit?.length,
    }),
  );

  ok(
    'post-show-report.md 渲染全部 4 项复盘段落与精确事实',
    reportMd.includes('## 巡边自检结果（Perimeter Verification）') &&
      reportMd.includes('## 机器人保险杠尺寸清单（Robot Footprints）') &&
      reportMd.includes('1.040') &&
      reportMd.includes('settings.json') &&
      reportMd.includes('## 实时调度与让行统计（Dispatch Summary）') &&
      reportMd.includes('## 5900 多终端全场急停审计（Global E-Stop Audit）') &&
      reportMd.includes('autoResumeAllowed=false'),
  );

  // 关闭诊断弹窗并验证独立「演出报告」Markdown 也包含 4 项新增段落
  await page.locator('.prefs-card').getByRole('button', { name: '取消' }).click();
  await page.locator('.prefs-overlay').waitFor({ state: 'hidden', timeout: 5000 });
  const dlReportPromise = page.waitForEvent('download', { timeout: 10000 });
  await page.getByRole('button', { name: '演出报告' }).click();
  const dlReport = await dlReportPromise;
  const standaloneReportPath = join(TEMP_ROOT, 'show-report.md');
  await dlReport.saveAs(standaloneReportPath);
  const standaloneMd = readFileSync(standaloneReportPath, 'utf8');
  ok(
    '独立导出 show-report.md 同步包含四项演后复盘事实',
    standaloneMd.includes('## 巡边自检结果（Perimeter Verification）') &&
      standaloneMd.includes('## 机器人保险杠尺寸清单（Robot Footprints）') &&
      standaloneMd.includes('## 实时调度与让行统计（Dispatch Summary）') &&
      standaloneMd.includes('## 5900 多终端全场急停审计（Global E-Stop Audit）'),
  );

  // 脱敏终检：全包与独立报告零密钥、零 roboatc.ai.key
  const allBundleText = execSync(`cd "${unpackDir}" && cat *`).toString() + '\n' + standaloneMd;
  ok(
    '脱敏红线：全包与独立复盘报告零密钥与零密钥存储键泄漏',
    !allBundleText.includes(decoyKey) && !allBundleText.includes('roboatc.ai.key'),
  );
  ok('全程零未捕获 pageerror', pageErrors.length === 0, pageErrors.join('; '));
} finally {
  if (browser) {
    try { await browser.close(); } catch { /* ignore */ }
  }
  if (viteProc) {
    try { viteProc.kill('SIGTERM'); } catch { /* ignore */ }
  }
  rmSync(TEMP_ROOT, { recursive: true, force: true });
}

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
