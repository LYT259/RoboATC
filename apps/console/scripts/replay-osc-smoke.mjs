/**
 * replay-osc-smoke —— §9.4 回放音视频同步复盘 + §10.2 OSC 1.0 时间码输出端到端无头静音 GUI 冒烟。
 *
 * 运行纪律：
 *  - 全程无头强制 `--mute-audio`，绝不改动系统音量；
 *  - 兼容 `scripts/regression.mjs` 注入 `E2E_URL`；独立运行时自动在隔离端口 `18373` 启动 Vite dev，
 *    退出时在 `finally` 等待子进程 `exit`（2s `SIGKILL` 兜底），绝不争抢 `5173`；
 *  - 内嵌本地临时 `osc-udp-bridge.mjs` 与 UDP 接收端使用系统临时空闲端口（port 0），
 *    在真实浏览器内验证 QLab 预设、真实 UDP 发包、急停 `/panic` Fail-Closed 锁存、回放音视频复盘条与双语/RTL，
 *    退出 100% 释放全部端口且零 `/tmp` 残留。
 *
 * 用法：node apps/console/scripts/replay-osc-smoke.mjs
 */
import dgram from 'node:dgram';
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeOscPacket } from '@roboatc/field-model';
import { launchChromium } from './smoke-browser.mjs';
import { startOscUdpBridge } from '../../../scripts/osc-udp-bridge.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONSOLE_DIR = resolve(HERE, '..');
const ISOLATED_PORT = 18373;
const BASE_URL = process.env.E2E_URL || `http://127.0.0.1:${ISOLATED_PORT}`;

let pass = 0;
let fail = 0;
const ok = (name, cond, detail = '') => {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitHttp200(url, timeoutMs = 25_000) {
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

async function waitUntil(pred, timeoutMs = 4_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await sleep(30);
  }
  return false;
}

function buildSyntheticReplayJsonl() {
  const lines = [
    JSON.stringify({ type: 'meta', v: 1, recordedAt: '2026-12-31T00:00:00Z', teams: [9001, 9002], showId: 'smoke-show' }),
    JSON.stringify({ type: 'show', tRecMs: 0, event: 'start' }),
  ];
  for (let i = 0; i <= 40; i++) {
    const tRecMs = i * 500;
    const tShowUs = tRecMs * 1000;
    const x = -3.0 + (i / 40) * 6.0;
    lines.push(JSON.stringify({ type: 'pose', tRecMs, tShowUs, robot: 9001, xM: x, yM: -1.0, headingRad: 0 }));
    lines.push(JSON.stringify({ type: 'pose', tRecMs, tShowUs, robot: 9002, xM: x, yM: 1.0, headingRad: 0 }));
  }
  lines.push(JSON.stringify({ type: 'note', tRecMs: 6000, tShowUs: 6_000_000, text: 'Chorus Formation Lock' }));
  lines.push(JSON.stringify({ type: 'note', tRecMs: 12000, tShowUs: 12_000_000, text: 'Finale Center Cue' }));
  lines.push(JSON.stringify({ type: 'show', tRecMs: 20000, event: 'ended' }));
  return lines.join('\n');
}

let viteProc = null;
let browser = null;
let bridge = null;
let udpReceiver = null;

try {
  if (!process.env.E2E_URL) {
    viteProc = spawn(
      'npx',
      ['vite', '--host', '127.0.0.1', '--port', String(ISOLATED_PORT), '--strictPort'],
      { cwd: CONSOLE_DIR, stdio: 'ignore', detached: true, env: { ...process.env } },
    );
    const ready = await waitHttp200(`${BASE_URL}/`, 25_000);
    if (!ready) {
      throw new Error(`隔离 Vite 端口 ${ISOLATED_PORT} 启动超时`);
    }
  }

  // 启动临时本地 UDP 接收端与 osc-udp-bridge（全用 OS 临时空闲端口防冲突）
  const udpReceived = [];
  udpReceiver = dgram.createSocket('udp4');
  await new Promise((resolveBind, rejectBind) => {
    udpReceiver.once('error', rejectBind);
    udpReceiver.bind(0, '127.0.0.1', () => resolveBind());
  });
  const udpReceiverPort = udpReceiver.address().port;
  udpReceiver.on('message', (buf) => {
    try {
      const u8 = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      udpReceived.push(decodeOscPacket(u8));
    } catch {
      /* ignore */
    }
  });

  bridge = await startOscUdpBridge({
    wsHost: '127.0.0.1',
    wsPort: 0,
    targetHost: '127.0.0.1',
    targetPort: udpReceiverPort,
  });

  browser = await launchChromium({ args: ['--mute-audio'] });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript(() => {
    localStorage.setItem('roboatc.lang', 'zh-CN');
    localStorage.setItem('roboatc.firstrun.v1', 'done');
    localStorage.setItem('roboatc.robots.active', '[9001,9002]');
  });

  const page = await ctx.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.goto(`${BASE_URL}/`, { waitUntil: 'domcontentloaded' });
  await page.locator('.workspace-nav.rail').waitFor({ state: 'visible', timeout: 15_000 });

  // 1. 装载示范演出剧本以生成真实音视频卡点
  await page.locator('[data-testid="load-showcase-btn"]').waitFor({ state: 'visible', timeout: 10_000 });
  await page.locator('[data-testid="load-showcase-btn"]').click();
  await page.waitForTimeout(300);

  // 2. 切至「开演检查」验证 OscOutputPanel 默认折叠仍暴露急停按钮，展开后预设切换、真实 UDP 桥联调与急停 Fail-Closed 锁存
  await page.locator('.workspace-nav .rail-btn', { hasText: /开演检查|Preflight/ }).click();
  const oscPanel = page.locator('[data-testid="osc-output-panel"]');
  await oscPanel.waitFor({ state: 'visible', timeout: 12_000 });
  const estopVisibleCollapsed = await page.locator('[data-testid="osc-estop-panic"]').isVisible();
  const oscToggle = page.locator('[data-testid="osc-collapse-toggle"]');
  if ((await oscToggle.count()) > 0 && (await oscToggle.getAttribute('aria-expanded')) === 'false') {
    await oscToggle.click();
  }
  ok('OscOutputPanel 懒加载挂载至开演检查页 oscOutputSlot（折叠态急停可达且可展开）', (await oscPanel.isVisible()) && estopVisibleCollapsed);

  const portInput = page.locator('[data-testid="osc-port-input"]');
  await page.locator('[data-testid="osc-preset-roboatc"]').click();
  const lightingPort = await portInput.inputValue();
  await page.locator('[data-testid="osc-preset-qlab"]').click();
  const qlabPort = await portInput.inputValue();
  await page.locator('[data-testid="osc-preset-dual"]').click();
  const dualPort = await portInput.inputValue();
  ok(
    'OSC 预设切换准确联动默认 UDP 端口（灯光台 8000 / QLab 53000 / 双通道 53000）',
    lightingPort === '8000' && qlabPort === '53000' && dualPort === '53000',
    `lighting=${lightingPort}, qlab=${qlabPort}, dual=${dualPort}`,
  );

  // 连接本地临时 osc-udp-bridge，校验真实浏览器 → WS → UDP 回环发包
  await page.locator('[data-testid="osc-bridge-url-input"]').fill(`ws://127.0.0.1:${bridge.wsPort}`);
  await portInput.fill(String(udpReceiverPort));
  await page.locator('[data-testid="osc-connect-btn"]').click();
  await page.locator('[data-testid="osc-disconnect-btn"]').waitFor({ state: 'visible', timeout: 6_000 });
  const statusConnectedText = (await page.locator('[data-testid="osc-bridge-status"]').textContent())?.trim() ?? '';
  ok('OscOutputPanel 成功连接本地 osc-udp-bridge 侧车', statusConnectedText.includes('已连接'), statusConnectedText);

  await page.locator('[data-testid="osc-test-cue"]').click();
  const gotTestCueUdp = await waitUntil(
    () =>
      udpReceived.some((p) => p.kind === 'message' && p.message.address === '/roboatc/cue/marker') &&
      udpReceived.some((p) => p.kind === 'message' && p.message.address === '/cue/test-1/start'),
    4_000,
  );
  ok('点击「发测试卡点」经真实 UDP 收到 /roboatc/cue/marker 与 QLab /cue/test-1/start', gotTestCueUdp);

  // 触发急停 / QLab /panic：瞬发 /roboatc/estop + /panic + 锁存禁止自动恢复
  await page.locator('[data-testid="osc-estop-panic"]').click();
  const gotEstopUdp = await waitUntil(
    () =>
      udpReceived.some((p) => p.kind === 'message' && p.message.address === '/roboatc/estop') &&
      udpReceived.some((p) => p.kind === 'message' && p.message.address === '/panic'),
    4_000,
  );
  const estopBannerVisible = await page.locator('[data-testid="osc-estop-latched"]').isVisible();
  const testCueDisabled = await page.locator('[data-testid="osc-test-cue"]').isDisabled();
  const unlockDisabledWhileGlobalEstop = await page.locator('[data-testid="osc-unlock-step1"]').isDisabled();
  ok(
    '急停 / QLab /panic 瞬发真实 UDP /roboatc/estop + /panic、锁存横幅可见且拦截测试卡点与提前解锁',
    gotEstopUdp && estopBannerVisible && testCueDisabled && unlockDisabledWhileGlobalEstop,
    `udp=${gotEstopUdp}, banner=${estopBannerVisible}, cueDis=${testCueDisabled}, unlockDis=${unlockDisabledWhileGlobalEstop}`,
  );

  await page.locator('[data-testid="osc-disconnect-btn"]').click();
  await page.locator('[data-testid="osc-connect-btn"]').waitFor({ state: 'visible', timeout: 5_000 });
  ok('断开 OSC UDP 桥接恢复离线态正常', await page.locator('[data-testid="osc-connect-btn"]').isVisible());

  // 3. 切至「录制与回放」加载内存 JSONL 录像，验证 ReplayMediaBar 懒加载挂载、默认静音、卡点跳时与拖拽
  await page.locator('.workspace-nav .rail-btn', { hasText: /录制与回放|Recording|Review|Replay/ }).click();
  await page.locator('.recordings-page').waitFor({ state: 'visible', timeout: 10_000 });

  const replayJsonl = buildSyntheticReplayJsonl();
  const jsonlInput = page.locator('.workspace-content > input[type="file"][accept*=".jsonl"]');
  await jsonlInput.setInputFiles({
    name: 'smoke-replay.jsonl',
    mimeType: 'text/plain',
    buffer: Buffer.from(replayJsonl, 'utf8'),
  });

  const mediaBar = page.locator('[data-testid="replay-media-bar"]');
  await mediaBar.waitFor({ state: 'visible', timeout: 12_000 });
  ok('ReplayMediaBar 懒加载挂载至回放视图 mediaSyncSlot', await mediaBar.isVisible());

  const audioMutedAttr = await page.locator('[data-testid="replay-audio-mute"]').getAttribute('aria-pressed');
  const videoMutedAttr = await page.locator('[data-testid="replay-video-mute"]').getAttribute('aria-pressed');
  ok(
    '回放音视频轨默认应用内静音（aria-pressed="true"，不碰系统音量）',
    audioMutedAttr === 'true' && videoMutedAttr === 'true',
    `audio=${audioMutedAttr}, video=${videoMutedAttr}`,
  );

  // 展开默认折叠的 ReplayMediaBar 以验证对齐卡点与同步拖拽标尺
  const mediaToggle = page.locator('[data-testid="replay-media-collapse-toggle"]');
  if ((await mediaToggle.count()) > 0 && (await mediaToggle.getAttribute('aria-expanded')) === 'false') {
    await mediaToggle.click();
  }

  const cueChips = page.locator('[data-testid="replay-aligned-cues"] .ro-cue-chip');
  const cueCount = await cueChips.count();
  ok('对齐卡点条呈现工程音视频卡点与回放笔记', cueCount >= 2, `cueCount=${cueCount}`);

  // 点击 6.00s 的回放笔记卡点，验证时间码跳转
  const noteChip = page.locator('[data-testid="replay-aligned-cues"] .ro-cue-chip', { hasText: 'Chorus Formation Lock' });
  await noteChip.click();
  await page.waitForTimeout(150);
  const tcAfterCue = (await page.locator('[data-testid="replay-media-timecode"]').textContent())?.trim() ?? '';
  ok('点击对齐卡点精确驱动回放时钟跳转到 00:00:06:00', tcAfterCue === '00:00:06:00', tcAfterCue);

  // 点击同步波形标尺中间位置拖拽 seek
  const scrubSvg = page.locator('[data-testid="replay-media-scrub"]');
  const box = await scrubSvg.boundingBox();
  if (box && box.width > 10) {
    await page.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.5);
    await page.waitForTimeout(150);
  }
  const tcAfterScrub = (await page.locator('[data-testid="replay-media-timecode"]').textContent())?.trim() ?? '';
  ok(
    '拖拽/点击音视频同步标尺即时更新回放时间码',
    tcAfterScrub !== '' && tcAfterScrub !== tcAfterCue && tcAfterScrub !== '00:00:00:00',
    `before=${tcAfterCue}, after=${tcAfterScrub}`,
  );

  // 切换时钟基准（演出时钟 ↔ 录制时间轴）
  const showClockBtn = mediaBar.locator('.ro-seg button', { hasText: '演出时钟' });
  await showClockBtn.click();
  const showClockPressed = await showClockBtn.getAttribute('aria-pressed');
  ok('回放时钟基准切换（录制时间轴 / 演出时钟）生效', showClockPressed === 'true');

  // 退出回放，验证 ReplayMediaBar 干净卸载
  await page.locator('.session-transport button', { hasText: /退出回放|Exit Replay/ }).click();
  await page.locator('.recordings-page').waitFor({ state: 'visible', timeout: 8_000 });
  ok('退出回放后 ReplayMediaBar 干净卸载', (await mediaBar.count()) === 0);

  // 4. 双语与 he-IL RTL 实浏览器抽检（零中文残留）
  for (const [lang, expectedOscTitle, expectedDir] of [
    ['en-US', 'OSC 1.0 Timecode & QLab Output', 'ltr'],
    ['he-IL', 'קוד זמן OSC 1.0 ופלט QLab', 'rtl'],
  ]) {
    const langCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await langCtx.addInitScript((l) => {
      localStorage.setItem('roboatc.lang', l);
      localStorage.setItem('roboatc.firstrun.v1', 'done');
    }, lang);
    const lp = await langCtx.newPage();
    lp.on('pageerror', (err) => pageErrors.push(`${lang}: ${err.message}`));
    await lp.goto(`${BASE_URL}/`, { waitUntil: 'domcontentloaded' });
    await lp.locator('.workspace-nav.rail').waitFor({ state: 'visible', timeout: 12_000 });
    const dir = await lp.evaluate(() => document.documentElement.getAttribute('dir') || 'ltr');
    // 第 4 个导航按钮为「开演检查 / Preflight」
    await lp.locator('.workspace-nav .rail-btn').nth(3).click();
    await lp.locator('[data-testid="osc-output-panel"]').waitFor({ state: 'visible', timeout: 10_000 });
    const title = (await lp.locator('[data-testid="osc-output-panel"] .ro-title').textContent())?.trim() ?? '';
    const panelText = (await lp.locator('[data-testid="osc-output-panel"]').textContent()) ?? '';
    const hasHan = /[\u4e00-\u9fff]/.test(panelText);
    ok(
      `${lang}（dir=${dir}）多语面板标题准确且零中文残留`,
      dir === expectedDir && title === expectedOscTitle && !hasHan,
      `dir=${dir}, title=${title}, hasHan=${hasHan}`,
    );
    await langCtx.close();
  }

  ok('全程零未捕获 pageerror', pageErrors.length === 0, pageErrors.join('; '));
  await ctx.close();
} catch (err) {
  fail++;
  console.error(`  ✗ 异常中断: ${err instanceof Error ? err.message : String(err)}`);
} finally {
  if (browser) {
    try { await browser.close(); } catch { /* ignore */ }
  }
  if (bridge) {
    try { await bridge.close(); } catch { /* ignore */ }
  }
  if (udpReceiver) {
    await new Promise((resolveClose) => {
      try { udpReceiver.close(() => resolveClose()); } catch { resolveClose(); }
    });
  }
  if (viteProc && viteProc.pid) {
    const waitExit = new Promise((resolveExit) => {
      if (viteProc.exitCode !== null || viteProc.killed) {
        resolveExit();
        return;
      }
      const timer = setTimeout(() => {
        try { process.kill(-viteProc.pid, 'SIGKILL'); } catch { /* ignore */ }
        resolveExit();
      }, 2_000);
      viteProc.once('exit', () => {
        clearTimeout(timer);
        resolveExit();
      });
    });
    try { process.kill(-viteProc.pid, 'SIGTERM'); } catch { /* ignore */ }
    try { viteProc.kill('SIGTERM'); } catch { /* ignore */ }
    await waitExit;
  }
}

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
