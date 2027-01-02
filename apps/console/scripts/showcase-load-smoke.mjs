/**
 * showcase-load-smoke —— Stage 5 一键载入 2.5 分钟（150s）6 机示范演出端到端无头静音 GUI 冒烟。
 *
 * 覆盖：
 *  1. 初始单机空工程 → 项目准备页点击一键「载入 2.5 分钟 6 机示范演出」；
 *  2. 核验机队自动扩展至 6 机（9001–9006）、总时长 150s、舞台四区落盘、应用内音视频默认静音；
 *  3. 核验 16 个音频卡点（marker/hold/mech/segment）与 11 个视频卡点（chapter/overlay/blackout/marker）完整生效；
 *  4. 切到路径编排页验证 6 机标签、150s 时间轴、画布无塌陷（≥ 200px）与 0 碰撞告警；
 *  5. 切到现场演控 3D 视图验证四区/巡边叠加层正常挂载，全程 0 pageerror，退出释放隔离端口。
 *
 * 铁律：
 *  - 全程强制 `--mute-audio` + `?muteAudio=1&muteVideo=1`，绝不改动系统音量；
 *  - 独立运行使用隔离 Vite 端口（17673），兼容 `scripts/regression.mjs` 注入 `E2E_URL`。
 */
import net from 'node:net';
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChromium } from './smoke-browser.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONSOLE_DIR = resolve(HERE, '..');
const VITE_PORT = 17673;
const BASE_URL = process.env.E2E_URL || `http://127.0.0.1:${VITE_PORT}`;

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

function probePortFree(port) {
  return new Promise((resolveProbe) => {
    const srv = net.createServer();
    srv.once('error', () => resolveProbe(false));
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolveProbe(true)));
  });
}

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
  });
  await ctx.addInitScript(() => {
    localStorage.setItem('roboatc.lang', 'zh-CN');
    localStorage.setItem('roboatc.firstrun.v1', 'done');
    // 从单机空白初始态出发，验证一键载入示范演出能平滑扩展至 6 机
    localStorage.setItem('roboatc.robots.active', '[9001]');
    localStorage.removeItem('roboatc.show.autosave');
  });

  const page = await ctx.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await page.goto(`${BASE_URL}/?muteAudio=1&muteVideo=1`);
  await page.locator('.rail').waitFor({ timeout: 12000 });

  // 1. 项目准备页可见一键载入示范演出卡片与按钮
  const card = page.locator('[data-testid="showcase-template-card"]');
  const loadBtn = page.locator('[data-testid="load-showcase-btn"]');
  await card.waitFor({ state: 'visible', timeout: 8000 });
  ok('项目准备页展示一键载入 2.5 分钟 6 机示范演出入口', await loadBtn.isVisible());

  // 2. 点击一键载入并核验提示、时长、6 机、音视频槽位与静音状态
  await loadBtn.click();
  await page.waitForTimeout(450);

  const statusMsg = (await page.locator('.editor-msg').textContent().catch(() => '')) ?? '';
  ok(
    '一键载入后提示包含 6 机 · 150s · 音频卡点 16 · 视频卡点 11',
    /6 机.*150s.*16.*11/.test(statusMsg),
    statusMsg,
  );

  const metricsTexts = await page.locator('.project-metrics dd').allTextContents();
  ok(
    '项目概览指标刷新为 6 机 / 6 条路径 / 150.0 s',
    metricsTexts.length >= 3 &&
      /(?:^|\/\s*)6$/.test(metricsTexts[0]?.trim() ?? '') &&
      metricsTexts[1]?.trim() === '6' &&
      /150\.0\s*s/.test(metricsTexts[2]?.trim() ?? ''),
    JSON.stringify(metricsTexts),
  );

  const fourKpi = page.locator('[data-testid="project-four-kpi"]');
  const fourValid = await fourKpi.getAttribute('data-valid');
  const fourOkPills = await fourKpi.locator('.four-pill.is-ok').count();
  ok(
    '项目概览四要素状态卡已点亮路线/音轨/视频/巡边状态',
    fourValid === 'true' && fourOkPills >= 3,
    `valid=${fourValid}, okPills=${fourOkPills}`,
  );

  // 3. 切到路径编排页验证 6 机标签、150s 时间轴、画布无塌陷、0 碰撞告警，以及音/视频标签内 16+11 个卡点
  await page.locator('[data-testid="nav-edit"]').click();
  await page.locator('.editor-bar').waitFor({ state: 'visible', timeout: 8000 });
  await page.waitForTimeout(300);

  const tabCount = await page.locator('.editor-robot-tabs button').count();
  const lastTick = (await page.locator('.show-timeline .timeline-tick').last().textContent().catch(() => ''))?.trim();
  const canvasBox = await page.locator('.editor-canvas-wrap').boundingBox();
  const violationCount = await page.locator('.editor-violation').count();
  ok(
    '路径编排页展示 6 机标签、150s 末刻度、画布未塌陷且零碰撞告警',
    tabCount === 6 &&
      lastTick === '150s' &&
      Boolean(canvasBox && canvasBox.height >= 200) &&
      violationCount === 0,
    `tabs=${tabCount}, lastTick=${lastTick}, canvasH=${canvasBox?.height?.toFixed(0)}, violations=${violationCount}`,
  );

  await page.locator('[data-testid="inspector-tab-audio"]').click();
  await page.locator('.audio-panel').waitFor({ state: 'visible', timeout: 6000 });
  const audioTitle = (await page.locator('.audio-panel-title').textContent()) ?? '';
  const audioChipCount = await page.locator('.audio-cue-chip').count();
  const audioActionCoverage = await page.evaluate(() => ({
    marker: document.querySelectorAll('.audio-cue-chip.act-marker').length,
    hold: document.querySelectorAll('.audio-cue-chip.act-hold').length,
    mech: document.querySelectorAll('.audio-cue-chip.act-mech').length,
    segment: document.querySelectorAll('.audio-cue-chip.act-segment').length,
  }));
  ok(
    '音频轨标签生效示范 WAV 与 16 个卡点且覆盖 marker/hold/mech/segment 四类',
    audioTitle.includes('showcase-6bot-150s-clicktrack.wav') &&
      audioChipCount === 16 &&
      audioActionCoverage.marker > 0 &&
      audioActionCoverage.hold > 0 &&
      audioActionCoverage.mech > 0 &&
      audioActionCoverage.segment > 0,
    `title=${audioTitle}, count=${audioChipCount} ${JSON.stringify(audioActionCoverage)}`,
  );

  await page.locator('[data-testid="inspector-tab-video"]').click();
  await page.locator('.video-panel').waitFor({ state: 'visible', timeout: 6000 });
  const videoTitle = (await page.locator('.video-panel-title').textContent()) ?? '';
  const videoChipCount = await page.locator('.video-cue-chip').count();
  const videoKindCoverage = await page.evaluate(() => ({
    chapter: document.querySelectorAll('.video-cue-chip.kind-chapter').length,
    overlay: document.querySelectorAll('.video-cue-chip.kind-overlay').length,
    blackout: document.querySelectorAll('.video-cue-chip.kind-blackout').length,
    marker: document.querySelectorAll('.video-cue-chip.kind-marker').length,
  }));
  ok(
    '视频轨标签生效示范 LED MP4 与 11 个卡点且覆盖 chapter/overlay/blackout/marker',
    videoTitle.includes('showcase-6bot-150s-stage-led.mp4') &&
      videoChipCount === 11 &&
      videoKindCoverage.chapter === 4 &&
      videoKindCoverage.overlay === 4 &&
      videoKindCoverage.blackout === 2 &&
      videoKindCoverage.marker === 1,
    `title=${videoTitle}, count=${videoChipCount} ${JSON.stringify(videoKindCoverage)}`,
  );

  // 4. 核验持久化状态（机队、150s Show、舞台四区、应用内默认静音）
  const persisted = await page.evaluate(() => ({
    active: JSON.parse(localStorage.getItem('roboatc.robots.active') ?? '[]'),
    show: JSON.parse(localStorage.getItem('roboatc.show.autosave') ?? '{}'),
    zones: JSON.parse(localStorage.getItem('roboatc.stageZones.v1') ?? '{}'),
    fieldMap: JSON.parse(localStorage.getItem('roboatc.fieldmap') ?? '{}'),
    audioMuted: localStorage.getItem('roboatc.audio.muted'),
    videoMuted: localStorage.getItem('roboatc.video.muted'),
  }));
  ok(
    '持久化状态完整（6 机、150s Show、4 分区且应用内音视频默认静音）',
    Array.isArray(persisted.active) &&
      persisted.active.length === 6 &&
      persisted.show?.durationShowUs === 150_000_000 &&
      Array.isArray(persisted.show?.paths) &&
      persisted.show.paths.length === 6 &&
      Array.isArray(persisted.zones?.zones) &&
      persisted.zones.zones.length === 4 &&
      Array.isArray(persisted.fieldMap?.stageZones?.zones) &&
      persisted.fieldMap.stageZones.zones.length === 4 &&
      persisted.audioMuted === 'on' &&
      persisted.videoMuted === 'on',
    JSON.stringify({
      activeLen: persisted.active?.length,
      durUs: persisted.show?.durationShowUs,
      pathsLen: persisted.show?.paths?.length,
      zonesLen: persisted.zones?.zones?.length,
      fieldZonesLen: persisted.fieldMap?.stageZones?.zones?.length,
      audioMuted: persisted.audioMuted,
      videoMuted: persisted.videoMuted,
    }),
  );

  // 6. 切到现场演控 3D 视图确认四区与巡边叠加层正常渲染且全程 0 pageerror
  await page.locator('.workspace-nav .rail-btn', { hasText: '现场演控' }).click();
  await page.getByRole('button', { name: '3D', exact: true }).click();
  await page.locator('.stage3d canvas').waitFor({ state: 'visible', timeout: 10000 });
  await page.waitForTimeout(400);
  const stageWrap = page.locator('.stage-wrap');
  ok(
    '现场演控 3D 视图正常渲染四区与巡边叠加层且全程 0 pageerror',
    (await stageWrap.getAttribute('data-stage3d-zones')) === 'on' &&
      (await stageWrap.getAttribute('data-stage3d-perimeter')) === 'on' &&
      pageErrors.length === 0,
    pageErrors.join('; '),
  );
} finally {
  if (browser) {
    await browser.close().catch(() => {});
  }
  if (viteProc) {
    viteProc.kill('SIGTERM');
    await sleep(300);
    if (viteProc.exitCode === null) {
      viteProc.kill('SIGKILL');
    }
  }
}

if (!process.env.E2E_URL) {
  await sleep(200);
  const free = await probePortFree(VITE_PORT);
  ok(`隔离 Vite 端口 ${VITE_PORT} 退出后已完全释放`, free);
}

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
