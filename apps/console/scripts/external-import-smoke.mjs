/**
 * external-import-smoke —— §10.9 外部路径导入、PathPlanner settings.json 伴读、
 * 损坏文件结构化拦截、多机保险杠安全裕度干涉与舞台四区安全区复核无头静音冒烟。
 *
 * 铁律：
 *  - 全程强制 `--mute-audio` + 应用内音视频静音，绝不改系统音量；
 *  - 独立运行使用隔离 Vite 端口（16473），退出自动清理进程并释放端口。
 */
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChromium } from './smoke-browser.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONSOLE_DIR = resolve(HERE, '..');
const VITE_PORT = 16473;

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

let viteProc = null;
const BASE_URL = process.env.E2E_URL || `http://127.0.0.1:${VITE_PORT}`;

if (!process.env.E2E_URL) {
  viteProc = spawn(
    'npx',
    ['vite', '--host', '127.0.0.1', '--port', String(VITE_PORT), '--strictPort'],
    { cwd: CONSOLE_DIR, stdio: 'ignore', env: { ...process.env } },
  );
  const ready = await waitHttp200(`${BASE_URL}/`, 25000);
  if (!ready) {
    try { viteProc.kill('SIGTERM'); } catch { /* ignore */ }
    console.error(`隔离 Vite 端口 ${VITE_PORT} 启动超时`);
    process.exit(1);
  }
}

const initialShow = {
  id: 'ext-import-smoke-show',
  durationShowUs: 4_000_000,
  paths: [
    {
      robot: 9001,
      waypoints: [
        { xM: -2.0, yM: 0.0, headingRad: 0, tShowUs: 0 },
        { xM: 2.0, yM: 0.0, headingRad: 0, tShowUs: 4_000_000 },
      ],
    },
    {
      robot: 9002,
      waypoints: [
        { xM: -2.0, yM: 1.8, headingRad: 0, tShowUs: 0 },
        { xM: 2.0, yM: 1.8, headingRad: 0, tShowUs: 4_000_000 },
      ],
    },
  ],
};

const ppSettings2025 = JSON.stringify({
  robotWidth: 0.96,
  robotLength: 1.04,
  holonomicMode: true,
  robotMass: 68.5,
  robotMOI: 6.4,
  maxDriveSpeed: 4.8,
  driveWheelRadius: 0.0508,
  defaultMaxVel: 2.0,
  defaultMaxAccel: 1.5,
});

const ppPath2025 = JSON.stringify({
  version: '2025.0',
  name: 'GuestEntrance',
  waypoints: [
    { anchor: { x: 4.0, y: 4.0 }, prevControl: null, nextControl: { x: 5.5, y: 4.0 } },
    { anchor: { x: 8.0, y: 4.0 }, prevControl: { x: 6.5, y: 4.0 }, nextControl: null },
  ],
  eventMarkers: [
    {
      name: 'Raise Arm',
      waypointRelativePos: 0.5,
      endWaypointRelativePos: null,
      command: { type: 'named', data: { name: 'arm_up' } },
    },
  ],
  globalConstraints: { maxVelocity: 2.0, maxAcceleration: 1.0, maxAngularVelocity: 540, maxAngularAcceleration: 720 },
  idealStartingState: { velocity: 0, rotation: 0 },
  goalEndState: { velocity: 0, rotation: 90 },
  reversed: false,
  useDefaultConstraints: false,
});

const choreoV3Traj = JSON.stringify({
  name: 'ChoreoGuest',
  version: 3,
  trajectory: {
    sampleType: 'Swerve',
    config: { bumper: { front: 0.48, back: 0.40, side: 0.44 } },
    waypoints: [0.0, 2.0],
    splits: [0, 2],
    samples: [
      { t: 0.0, x: -1.5, y: -1.4, heading: 0.0, vx: 1.0, vy: 0.0, omega: 0.0 },
      { t: 1.0, x: 0.0, y: -1.4, heading: 0.0, vx: 1.5, vy: 0.0, omega: 0.0 },
      { t: 2.0, x: 1.5, y: -1.4, heading: 0.0, vx: 0.0, vy: 0.0, omega: 0.0 },
    ],
  },
  events: [
    {
      name: 'ChoreoCue',
      from: { target: 0, targetTimestamp: 0.0, offset: { exp: '0.5 s', val: 0.5 } },
      event: { type: 'named', data: { name: 'flash_led' } },
    },
  ],
});

const conflictPathJson = JSON.stringify({
  robot: 9002,
  waypoints: [
    { xM: -2.0, yM: 0.94, headingRad: 0, tShowUs: 0 },
    { xM: 2.0, yM: 0.94, headingRad: 0, tShowUs: 4_000_000 },
  ],
});

const zoneIntrusionPathJson = JSON.stringify({
  robot: 9002,
  waypoints: [
    { xM: 2.0, yM: -1.6, headingRad: 0, tShowUs: 0 },
    { xM: 4.75, yM: -1.6, headingRad: 0, tShowUs: 4_000_000 },
  ],
});

const safePathJson = JSON.stringify({
  robot: 9002,
  waypoints: [
    { xM: -2.0, yM: -1.1, headingRad: 0, tShowUs: 0 },
    { xM: 2.0, yM: -1.1, headingRad: 0, tShowUs: 4_000_000 },
  ],
});

const browser = await launchChromium({ args: ['--mute-audio'] });
const pageErrors = [];

try {
  const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 }, colorScheme: 'dark' });
  await ctx.addInitScript((showStr) => {
    localStorage.setItem('roboatc.lang', 'zh-CN');
    localStorage.setItem('roboatc.firstrun.v1', 'done');
    localStorage.setItem('roboatc.audio.muted', 'on');
    localStorage.setItem('roboatc.video.muted', 'on');
    localStorage.setItem('roboatc.robots.active', '[9001,9002]');
    localStorage.setItem('roboatc.show.autosave', showStr);
    localStorage.removeItem('roboatc.robots.footprints.v1');
  }, JSON.stringify(initialShow));

  const page = await ctx.newPage();
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.goto(`${BASE_URL}/?muteAudio=1&muteVideo=1`);
  await page.locator('.rail').waitFor();
  // Wave 2 Phase B：外部路径导入单一归口至「路径编排 → 导入」检查器标签
  await page.locator('[data-testid="nav-edit"]').click();
  await page.locator('.editor-bar').waitFor();
  await page.locator('[data-testid="inspector-tab-import"]').click();

  const panel = page.locator('[data-testid="external-import-panel"]').first();
  await panel.waitFor({ state: 'visible', timeout: 10000 });
  ok('路径编排页导入标签渲染外部路径导入面板', await panel.isVisible());

  const marginVal = await panel.locator('[data-testid="external-import-margin-input"]').inputValue();
  ok('默认保险杠安全裕度为 0.15m', Number(marginVal) === 0.15, `value=${marginVal}`);

  // ---- 1. 损坏文件结构化拦截 ----
  await panel.locator('[data-testid="external-import-path-input"]').setInputFiles({
    name: 'broken.path',
    mimeType: 'application/json',
    buffer: Buffer.from('{"waypoints": [{"anchor": {', 'utf8'),
  });
  const errText = await panel.locator('[data-testid="external-import-error"]').textContent();
  ok('损坏 JSON 返回结构化 INVALID_JSON 错误且不崩溃', /INVALID_JSON/.test(errText ?? ''), errText ?? '');
  ok('损坏路径时禁止导入按钮', await panel.locator('[data-testid="external-import-apply"]').isDisabled());

  // ---- 2. PathPlanner .path + settings.json 一次伴读导入 ----
  await panel.locator('[data-testid="external-import-path-input"]').setInputFiles([
    { name: 'GuestEntrance.path', mimeType: 'application/json', buffer: Buffer.from(ppPath2025, 'utf8') },
    { name: 'settings.json', mimeType: 'application/json', buffer: Buffer.from(ppSettings2025, 'utf8') },
  ]);
  await panel.locator('[data-testid="external-import-settings-status"]', { hasText: '1.04 × 0.96' }).waitFor({ timeout: 5000 });
  const settingsStatus = await panel.locator('[data-testid="external-import-settings-status"]').textContent();
  ok('伴读 settings.json 自动分流并显示真实保险杠 1.04 × 0.96 m', /1\.04 × 0\.96/.test(settingsStatus ?? ''), settingsStatus ?? '');

  await panel.locator('[data-testid="external-import-summary"]', { hasText: 'pathplanner-path' }).waitFor({ timeout: 5000 });
  const ppSummary = await panel.locator('[data-testid="external-import-summary"]').textContent();
  ok('识别 PathPlanner .path (2025.0)', /pathplanner-path/.test(ppSummary ?? '') && /2025\.0/.test(ppSummary ?? ''), ppSummary ?? '');
  ok('绑定 settings.json 实测外廓与质量 68.5 kg', /1\.04×0\.96 m/.test(ppSummary ?? '') && /68\.5 kg/.test(ppSummary ?? ''), ppSummary ?? '');
  ok('提取 PathPlanner eventMarkers（Raise Arm）', /Raise Arm/.test(ppSummary ?? ''), ppSummary ?? '');

  // 输入自定义借车队号 8810 并导入当前编排
  await panel.locator('[data-testid="external-import-align-mode"]').selectOption('identity');
  await panel.locator('[data-testid="external-import-custom-team"]').fill('8810');
  await panel.locator('[data-testid="external-import-apply"]').click();
  await page.locator('.editor-msg', { hasText: '#8810' }).first().waitFor({ timeout: 5000 });
  const importedToast = await page.locator('.editor-msg').first().textContent().catch(() => '');
  ok('应用导入后提示已绑定 #8810 与真实保险杠尺寸', /#8810/.test(importedToast ?? '') && /1\.04 × 0\.96/.test(importedToast ?? ''), importedToast ?? '');

  const persistedFp = await page.evaluate(() => JSON.parse(localStorage.getItem('roboatc.robots.footprints.v1') ?? '{}'));
  ok('真实保险杠尺寸持久化写入 roboatc.robots.footprints.v1', persistedFp['8810']?.lengthM === 1.04 && persistedFp['8810']?.widthM === 0.96, JSON.stringify(persistedFp));

  // ---- 3. Choreo .traj (v3 内嵌 bumper + events) 导入 ----
  await panel.locator('[data-testid="external-import-custom-team"]').fill('');
  await panel.getByRole('button', { name: '移除伴读' }).click();
  await panel.locator('[data-testid="external-import-path-input"]').setInputFiles({
    name: 'ChoreoGuest.traj',
    mimeType: 'application/json',
    buffer: Buffer.from(choreoV3Traj, 'utf8'),
  });
  await panel.locator('[data-testid="external-import-summary"]', { hasText: 'choreo-traj' }).waitFor({ timeout: 5000 });
  const choreoSummary = await panel.locator('[data-testid="external-import-summary"]').textContent();
  ok('识别 Choreo .traj (v3) 与内嵌保险杠 0.88×0.88 m', /choreo-traj/.test(choreoSummary ?? '') && /0\.88×0\.88 m/.test(choreoSummary ?? ''), choreoSummary ?? '');
  ok('提取 Choreo events（ChoreoCue）', /ChoreoCue/.test(choreoSummary ?? ''), choreoSummary ?? '');

  // ---- 4. 多机保险杠安全裕度干涉预检（裕度侵入 → 安全区越界 → 全部通过） ----
  await panel.locator('[data-testid="external-import-team-select"]').selectOption('9002');
  await panel.locator('[data-testid="external-import-align-mode"]').selectOption('identity');

  // 4a. #9001 在 y=0 (默认宽 0.80m，上沿 0.40m)，#9002 在 y=0.94 (默认宽 0.80m，下沿 0.54m) → 实际净距 0.14m < 0.15m 裕度侵入！
  await panel.locator('[data-testid="external-import-path-input"]').setInputFiles({
    name: 'close-lane.json',
    mimeType: 'application/json',
    buffer: Buffer.from(conflictPathJson, 'utf8'),
  });
  await panel.locator('[data-testid="external-import-summary"]', { hasText: 'roboatc-path' }).waitFor({ timeout: 5000 });
  await panel.locator('[data-testid="external-import-run-check"]').click();
  const conflictRep = await panel.locator('[data-testid="external-import-report"]').textContent();
  ok('多机裕度干涉预检检出 #9001↔#9002 裕度侵入（实际净距 0.140 m < 0.15m）',
    /发现干涉/.test(conflictRep ?? '') && /裕度侵入/.test(conflictRep ?? '') && /0\.140 m/.test(conflictRep ?? ''),
    conflictRep ?? '');

  // 4b. 舞台四区安全区入侵检出：#9002 贴近右侧安全区边界 x=4.75 (右沿 5.20m，触及安全区)
  await panel.locator('[data-testid="external-import-path-input"]').setInputFiles({
    name: 'edge-zone.json',
    mimeType: 'application/json',
    buffer: Buffer.from(zoneIntrusionPathJson, 'utf8'),
  });
  await page.waitForTimeout(150);
  await panel.locator('[data-testid="external-import-run-check"]').click();
  const zoneRep = await panel.locator('[data-testid="external-import-report"]').textContent();
  ok('舞台四区复核检出 #9002 安全区违例',
    /发现干涉/.test(zoneRep ?? '') && /#9002:\s*违例/.test(zoneRep ?? ''),
    zoneRep ?? '');

  // 4c. 切回安全居中路径（先将前面导入的 #8810 更新到表演区 y=1.6m 安全路径，再将 #9002 放在表演区 y=-1.1m 复核全绿）
  await panel.locator('[data-testid="external-import-custom-team"]').fill('8810');
  await panel.locator('[data-testid="external-import-path-input"]').setInputFiles({
    name: 'guest-safe.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({
      robot: 8810,
      waypoints: [
        { xM: -2.0, yM: 1.6, headingRad: 0, tShowUs: 0 },
        { xM: 2.0, yM: 1.6, headingRad: 0, tShowUs: 4_000_000 },
      ],
    }), 'utf8'),
  });
  await page.waitForTimeout(150);
  await panel.locator('[data-testid="external-import-apply"]').click();
  await panel.locator('[data-testid="external-import-custom-team"]').fill('');
  await panel.locator('[data-testid="external-import-team-select"]').selectOption('9002');
  await panel.locator('[data-testid="external-import-path-input"]').setInputFiles({
    name: 'safe-lane.json',
    mimeType: 'application/json',
    buffer: Buffer.from(safePathJson, 'utf8'),
  });
  await page.waitForTimeout(150);
  await panel.locator('[data-testid="external-import-run-check"]').click();
  const safeRep = await panel.locator('[data-testid="external-import-report"]').textContent();
  ok('全队安全路线 + 舞台四区达标时预检全绿通过', /预检通过/.test(safeRep ?? ''), safeRep ?? '');

  // ---- 5. 切至 1100×820 窄视口核验一屏画布/时间轴不塌陷（Fixes #33）与配置包 file input 兼容性 ----
  await page.setViewportSize({ width: 1100, height: 820 });
  await page.locator('.editor-bar').waitFor();
  ok('1100×820 窄视口下路径编排页导入面板保持可见', await page.locator('[data-testid="external-import-panel"]').isVisible());

  const stageBox = await page.locator('svg.stage').boundingBox();
  const timelineBox = await page.locator('.show-timeline').boundingBox();
  ok(
    `1100×820 视口路径编排页画布保持充足可视高度（${stageBox ? Math.round(stageBox.height) : 0}px >= 200px）`,
    Boolean(stageBox && stageBox.height >= 200 && stageBox.width >= 300),
    JSON.stringify(stageBox),
  );
  ok(
    `1100×820 视口统一时间轴完整落在视口内（bottom=${timelineBox ? Math.round(timelineBox.y + timelineBox.height) : -1} <= 820）`,
    Boolean(timelineBox && timelineBox.y >= 0 && timelineBox.y + timelineBox.height <= 820),
    JSON.stringify(timelineBox),
  );

  const lastJsonInputTestId = await page.locator('input[type="file"][accept*="json"]').last().getAttribute('data-testid');
  ok('末尾 json file input 保持为演出配置包入口（兼容 showbundle-smoke）', lastJsonInputTestId === null, `data-testid=${lastJsonInputTestId}`);

  // ---- 6. MAX_ROBOTS（9 台上限）防第 10 台幽灵路径拦截 ----
  const capCtx = await browser.newContext({ viewport: { width: 1360, height: 900 }, colorScheme: 'dark' });
  await capCtx.addInitScript(() => {
    localStorage.setItem('roboatc.lang', 'zh-CN');
    localStorage.setItem('roboatc.firstrun.v1', 'done');
    localStorage.setItem('roboatc.audio.muted', 'on');
    localStorage.setItem('roboatc.video.muted', 'on');
    localStorage.setItem('roboatc.robots.active', '[9001,9002,9003,9004,9005,9006,9007,9008,9009]');
    localStorage.removeItem('roboatc.robots.footprints.v1');
    localStorage.removeItem('roboatc.show.autosave');
  });
  const capPage = await capCtx.newPage();
  capPage.on('pageerror', (err) => pageErrors.push(err.message));
  await capPage.goto(`${BASE_URL}/?muteAudio=1&muteVideo=1`);
  await capPage.locator('.rail').waitFor();
  await capPage.locator('[data-testid="nav-edit"]').click();
  await capPage.locator('.editor-bar').waitFor();
  await capPage.locator('[data-testid="inspector-tab-import"]').click();
  const capPanel = capPage.locator('[data-testid="external-import-panel"]').first();
  await capPanel.waitFor({ state: 'visible', timeout: 10000 });
  await capPanel.locator('[data-testid="external-import-path-input"]').setInputFiles({
    name: 'tenth-robot.json',
    mimeType: 'application/json',
    buffer: Buffer.from(safePathJson, 'utf8'),
  });
  await capPanel.locator('[data-testid="external-import-summary"]', { hasText: 'roboatc-path' }).waitFor({ timeout: 5000 });
  await capPanel.locator('[data-testid="external-import-custom-team"]').fill('8810');
  await capPanel.locator('[data-testid="external-import-apply"]').click();
  await capPage.locator('.editor-msg', { hasText: '上限' }).first().waitFor({ timeout: 5000 });
  const capState = await capPage.evaluate(() => ({
    active: JSON.parse(localStorage.getItem('roboatc.robots.active') ?? '[]'),
    fp: JSON.parse(localStorage.getItem('roboatc.robots.footprints.v1') ?? '{}'),
    show: JSON.parse(localStorage.getItem('roboatc.show.autosave') ?? '{"paths":[]}'),
  }));
  ok('已达 9 台上限时拒绝第 10 台自定义队号且不写入幽灵路径或足迹',
    capState.active.length === 9 &&
      !capState.active.includes(8810) &&
      !('8810' in capState.fp) &&
      !capState.show.paths.some((p) => p.robot === 8810),
    JSON.stringify(capState));
  await capCtx.close();

  ok('全程零未捕获页面异常', pageErrors.length === 0, pageErrors.join('; '));
} finally {
  await browser.close();
  if (viteProc) {
    try { viteProc.kill('SIGTERM'); } catch { /* ignore */ }
    await sleep(300);
  }
}

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
