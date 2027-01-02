/**
 * video-sync-smoke —— §10.11 真实视频同步播放、格式/损坏文件拦截、时间轴与卡点区段、
 * 独立舞台 LED 大屏（?stageVideo=1）BroadcastChannel 同步与急停黑屏保护无头静音冒烟。
 *
 * 铁律：
 *  - 浏览器层强制 `--mute-audio` + 应用内 `roboatc.video.muted = 'on'` / `roboatc.audio.muted = 'on'`，
 *    全程静音、绝不改系统音量；
 *  - 独立运行时使用隔离 Vite 端口（16273），退出自动清理子进程并释放端口；
 *  - 内存现场经 Canvas + MediaRecorder 合成真实可播 H.264 MP4（ftypisom），不向仓库提交二进制视频样片。
 */
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChromium } from './smoke-browser.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONSOLE_DIR = resolve(HERE, '..');
const VITE_PORT = 16273;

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

const demoShowJson = readFileSync(new URL('./fixtures/demo-show.json', import.meta.url), 'utf8');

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

/** 构造真实可播 H.264 MP4（ftypisom，约 2.6s、320×180）并返回 Buffer */
async function synthesizePlayableMp4(browser) {
  const tmpCtx = await browser.newContext();
  const tmpPage = await tmpCtx.newPage();
  try {
    const res = await tmpPage.evaluate(async () => {
      const candidates = ['video/mp4;codecs=avc1.42E01E', 'video/mp4'];
      const mime = candidates.find(
        (t) => typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(t),
      );
      if (!mime) return { ok: false, reason: 'no_mp4_mediarecorder' };

      const canvas = document.createElement('canvas');
      canvas.width = 320;
      canvas.height = 180;
      const ctx = canvas.getContext('2d');
      let frame = 0;
      const draw = () => {
        if (!ctx) return;
        ctx.fillStyle = frame % 2 === 0 ? '#123a6d' : '#1b5e20';
        ctx.fillRect(0, 0, 320, 180);
        ctx.fillStyle = '#ffffff';
        ctx.font = 'bold 28px monospace';
        ctx.fillText(`FRAME ${frame}`, 24, 96);
        frame++;
      };
      draw();
      const timer = window.setInterval(draw, 50);

      const rec = new MediaRecorder(canvas.captureStream(20), { mimeType: mime });
      const chunks = [];
      rec.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) chunks.push(e.data);
      };
      const stopped = new Promise((r) => {
        rec.onstop = r;
      });
      rec.start();
      await new Promise((r) => setTimeout(r, 2600));
      rec.stop();
      await stopped;
      window.clearInterval(timer);

      const blob = new Blob(chunks, { type: 'video/mp4' });
      const arr = new Uint8Array(await blob.arrayBuffer());
      return { ok: true, bytes: Array.from(arr) };
    });
    if (!res.ok) throw new Error(`合成 MP4 失败：${res.reason}`);
    return Buffer.from(res.bytes);
  } finally {
    await tmpCtx.close();
  }
}

/** 构造带合法 MP4 ftyp 头但后续流损坏的 64 字节样本（验证离屏解码错误拦截） */
function makeCorruptStreamMp4() {
  const buf = Buffer.alloc(64, 0xff);
  buf.writeUInt32BE(24, 0);
  buf.write('ftyp', 4, 'ascii');
  buf.write('isom', 8, 'ascii');
  return buf;
}

const browser = await launchChromium({ args: ['--mute-audio'] });
const masterErrors = [];
const stageErrors = [];

try {
  const mp4Buffer = await synthesizePlayableMp4(browser);
  const corruptMp4 = makeCorruptStreamMp4();

  const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 }, colorScheme: 'dark' });
  await ctx.addInitScript(() => {
    localStorage.setItem('roboatc.lang', 'zh-CN');
    localStorage.setItem('roboatc.firstrun.v1', 'done');
    localStorage.setItem('roboatc.audio.muted', 'on');
    localStorage.setItem('roboatc.video.muted', 'on');
    localStorage.removeItem('roboatc.video.track.v1');
    localStorage.setItem('roboatc.robots.active', '[9001,9002,9003,9004,9005,9006]');
  });
  await ctx.addInitScript((d) => localStorage.setItem('roboatc.show.autosave', d), demoShowJson);

  const page = await ctx.newPage();
  page.on('pageerror', (err) => masterErrors.push(err.message));

  await page.goto(`${BASE_URL}/?muteAudio=1&muteVideo=1`);
  await page.locator('.rail').waitFor();

  // ---- 1. 项目准备页四要素状态卡 → 切至路径编排「视频大屏」标签验证默认态、静音与急停黑屏 ----
  const fourKpi = page.locator('[data-testid="project-four-kpi"]');
  await fourKpi.waitFor();
  ok('项目准备页展示四要素状态卡（兼容四要素门禁）', (await fourKpi.getAttribute('data-valid')) === 'true');

  await page.locator('[data-testid="nav-edit"]').click();
  await page.locator('.show-timeline').waitFor();
  await page.locator('[data-testid="inspector-tab-video"]').click();
  await page.locator('.video-panel').waitFor();

  const mutePressed = await page.locator('.video-panel .video-mute-btn').getAttribute('aria-pressed');
  ok('视频轨默认应用内静音（不碰系统音量）', mutePressed === 'true', `aria-pressed=${mutePressed}`);
  const estopBkChecked = await page.locator('.video-estop-blackout-toggle input[type="checkbox"]').isChecked();
  ok('急停自动黑屏默认开启', estopBkChecked);

  // ---- 2. 非法格式 / 伪装头 / 损坏流容错拦截且不崩溃 ----
  await page.locator('.video-file-input').setInputFiles({
    name: 'notes.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('not a video'),
  });
  await page.locator('.video-error').waitFor({ timeout: 3000 });
  const errTxt1 = (await page.locator('.video-error').textContent()) ?? '';
  ok('未知扩展名返回明确错误提示', errTxt1.includes('unsupported_video_format'), errTxt1);

  await page.locator('.video-file-input').setInputFiles({
    name: 'disguised.mp4',
    mimeType: 'video/mp4',
    buffer: Buffer.from('plain text masquerading as an mp4 file!!'),
  });
  await page.waitForFunction(
    () => (document.querySelector('.video-error')?.textContent ?? '').includes('corrupt_header'),
    undefined,
    { timeout: 3000 },
  );
  ok('伪装 MP4 魔数头被安全拦截（corrupt_header）', true);

  await page.locator('.video-file-input').setInputFiles({
    name: 'broken-stream.mp4',
    mimeType: 'video/mp4',
    buffer: corruptMp4,
  });
  await page.waitForFunction(
    () => (document.querySelector('.video-error')?.textContent ?? '').includes('video_decode_error'),
    undefined,
    { timeout: 6000 },
  );
  ok('损坏视频流在元数据探测期报错且不崩溃（video_decode_error）', true);

  // ---- 3. 导入真实合成 MP4（ftypisom 320×180 ~2.6s）----
  await page.locator('.video-file-input').setInputFiles({
    name: 'stage-led.mp4',
    mimeType: 'video/mp4',
    buffer: mp4Buffer,
  });
  await page.waitForFunction(
    () => {
      const txt = document.querySelector('.video-panel-title')?.textContent ?? '';
      return txt.includes('stage-led.mp4') && txt.includes('320×180');
    },
    undefined,
    { timeout: 6000 },
  );
  const titleTxt = (await page.locator('.video-panel-title').textContent()) ?? '';
  ok('真实 MP4 导入成功并解析时长与分辨率（320×180）', titleTxt.includes('stage-led.mp4') && titleTxt.includes('320×180'), titleTxt);
  ok('导入合法视频后错误提示自动清空', (await page.locator('.video-error').count()) === 0);

  // ---- 4. 路径编排页：时间轴视频行、偏移、排练倍率与多类视频卡点 ----
  await page.locator('.show-timeline-video-row').waitFor();
  ok('统一时间轴绘制视频轨与播放区间', (await page.locator('.timeline-video-span').count()) === 1);

  await page.locator('.video-offset-input').fill('0.3');
  await page.locator('.video-offset-input').blur();

  const addVideoCue = async (atS, endS, kind, label, text = '') => {
    await page.locator('.video-cue-at-input').fill(String(atS));
    await page.locator('.video-cue-end-input').fill(endS === '' ? '' : String(endS));
    await page.locator('.video-cue-kind-select').selectOption(kind);
    await page.locator('.video-cue-label-input').fill(label);
    if (kind === 'overlay' && text) {
      await page.locator('.video-cue-text-input').fill(text);
    }
    await page.locator('.video-add-cue-btn').click();
  };
  await addVideoCue(0.05, '', 'chapter', '序幕');
  await addVideoCue(0.1, 1.0, 'overlay', '主字幕', 'ROBOATC STAGE LED');
  await addVideoCue(1.2, 1.7, 'blackout', '换场黑屏');

  ok('添加 3 条视频卡点（chapter/overlay/blackout）', (await page.locator('.video-cue-chip').count()) === 3);
  ok('时间轴同步绘制 3 条视频卡点与区段', (await page.locator('.timeline-video-cue').count()) === 3);

  // 排练速度缩放联动
  await page.locator('.rh-speed select').selectOption('0.5');
  const speedText = (await page.locator('.video-panel-title').textContent()) ?? '';
  ok('排练速度 0.5× 与视频轨播放倍率联动', speedText.includes('0.50×'), speedText);
  await page.locator('.rh-speed select').selectOption('1');

  // ---- 5. 弹出独立舞台 LED 大屏窗口（?stageVideo=1）并校验跨窗同步 ----
  const popupPromise = ctx.waitForEvent('page');
  await page.locator('.video-stage-open-btn').click();
  const stagePage = await popupPromise;
  stagePage.on('pageerror', (err) => stageErrors.push(err.message));

  await stagePage.locator('.stage-video-root').waitFor({ timeout: 8000 });
  ok('弹出窗口 URL 含 ?stageVideo=1', stagePage.url().includes('stageVideo=1'), stagePage.url());
  ok('舞台 LED 大屏无主控侧栏/多余 DOM', (await stagePage.locator('.rail').count()) === 0);
  const stageBg = await stagePage.evaluate(() => getComputedStyle(document.querySelector('.stage-video-root')).backgroundColor);
  ok('舞台 LED 大屏为纯净纯黑底', stageBg === 'rgb(0, 0, 0)', stageBg);

  await stagePage.waitForFunction(
    () => document.querySelector('.stage-video-root')?.getAttribute('data-stage-connected') === 'true',
    undefined,
    { timeout: 6000 },
  );
  await page.waitForFunction(
    () => (document.querySelector('.video-stage-pill')?.textContent ?? '').includes('LED 大屏已同步'),
    undefined,
    { timeout: 6000 },
  );
  ok('主控窗与舞台 LED 大屏经 BroadcastChannel 完成双向握手同步', true);

  const stageMuted = await stagePage.evaluate(() => document.querySelector('video.stage-video-player')?.muted === true);
  ok('舞台 LED 大屏视频保持应用内静音', stageMuted);

  // 向大屏频道注入非同源与恶意 URL 脏消息，验证被静默拦截不污染状态
  await stagePage.evaluate(() => {
    const ch = new BroadcastChannel('roboatc-stage-video');
    ch.postMessage({
      protocol: 'roboatc-stage-video',
      v: 1,
      type: 'stage-sync',
      senderId: 'evil-sender',
      origin: 'https://evil.example',
      seq: 999,
      sentAtMs: Date.now(),
      mediaUrl: 'javascript:alert(1)',
      mediaRef: 'evil.mp4',
      tShowUs: 0,
      offsetS: 0,
      targetTimeS: 0,
      durationS: 10,
      fps: 30,
      inRange: true,
      showActive: true,
      playing: true,
      speedScale: 1,
      estopActive: false,
      blackoutOnEstop: true,
      blackoutWhenStopped: true,
      manualBlackout: false,
      fitMode: 'contain',
      muted: false,
      volume: 1,
      activeOverlayText: 'HACKED',
      activeChapterLabel: null,
      cueBlackout: false,
    });
    ch.close();
  });
  await sleep(300);
  const stageOverlayAfterEvil = (await stagePage.locator('.stage-video-overlay').textContent().catch(() => '')) ?? '';
  ok('非同源/恶意 BroadcastChannel 脏消息被大屏严格拒绝', !stageOverlayAfterEvil.includes('HACKED'));

  // 启动仿真预演：经过 offsetS=0.3s 后大屏出画并显示字幕 ROBOATC STAGE LED，随后进入黑屏卡点段
  await page.locator('.editor-bar.local-preview button', { hasText: '预演' }).click();

  await stagePage.waitForFunction(
    () =>
      document.querySelector('.stage-video-root')?.getAttribute('data-stage-blackout') === 'false' &&
      (document.querySelector('.stage-video-overlay')?.textContent ?? '').includes('ROBOATC STAGE LED'),
    undefined,
    { timeout: 5000 },
  );
  ok('预演时钟跨过 offsetS 后大屏解除黑屏并同步显示字幕区段', true);

  // 等待进入黑屏卡点区段（video 1.2s + offset 0.3s = show 1.5s）
  await stagePage.waitForFunction(
    () =>
      document.querySelector('.stage-video-root')?.getAttribute('data-stage-blackout') === 'true' &&
      document.querySelector('.stage-video-root')?.getAttribute('data-blackout-reason') === 'cue-blackout',
    undefined,
    { timeout: 5000 },
  );
  ok('命中 blackout 视频卡点区段时大屏自动黑屏并隐藏字幕', (await stagePage.locator('.stage-video-overlay').count()) === 0);

  // 等待跨出黑屏卡点区段（show > 2.0s），大屏自动恢复出画
  await stagePage.waitForFunction(
    () => document.querySelector('.stage-video-root')?.getAttribute('data-stage-blackout') === 'false',
    undefined,
    { timeout: 5000 },
  );
  ok('黑屏卡点区段结束后大屏无缝恢复视频画面', true);

  // ---- 6. 急停即时暂停 + 舞台大屏立即黑屏保护 + 解除后绝不自动续播 ----
  // 将预演重置并重新启动至有效播放区间，随即触发全局空格急停
  await page.locator('.editor-bar.local-preview button[title="归零"], .editor-bar.local-preview button', { hasText: '⟲' }).first().click();
  await page.locator('.editor-bar.local-preview button', { hasText: '预演' }).click();
  await stagePage.waitForFunction(
    () => document.querySelector('.stage-video-root')?.getAttribute('data-stage-blackout') === 'false',
    undefined,
    { timeout: 5000 },
  );

  // 确保焦点不在输入框，按下空格触发全局急停
  await page.locator('.video-panel-title').click();
  await page.keyboard.press('Space');

  await stagePage.waitForFunction(
    () =>
      document.querySelector('.stage-video-root')?.getAttribute('data-stage-blackout') === 'true' &&
      document.querySelector('.stage-video-root')?.getAttribute('data-blackout-reason') === 'estop',
    undefined,
    { timeout: 3000 },
  );
  const stagePausedOnEstop = await stagePage.evaluate(
    () => document.querySelector('video.stage-video-player')?.paused === true,
  );
  const previewStoppedOnEstop = await page.locator('.editor-bar.local-preview button', { hasText: '预演' }).isVisible();
  ok('全局急停立即暂停大屏视频并切换 estop 纯黑保护', stagePausedOnEstop && previewStoppedOnEstop);

  // 切到现场演控雷达页：验证 44px 命令栏紧凑视频芯片与急停黑屏状态，再执行两步确认解除急停
  await page.locator('[data-testid="nav-perform"]').click();
  await page.locator('[data-testid="video-chip-mode"]').waitFor({ state: 'visible', timeout: 8000 });
  const chipExpandTxt = (await page.locator('[data-testid="video-chip-expand"]').textContent()) ?? '';
  await page.locator('[data-testid="video-chip-expand"]').click();
  await page.locator('[data-testid="video-chip-popover"]').waitFor({ state: 'visible', timeout: 4000 });
  const popTxt = (await page.locator('[data-testid="video-chip-popover"]').textContent()) ?? '';
  ok(
    '现场演控页显示紧凑视频同步芯片与急停黑屏状态',
    popTxt.includes('stage-led.mp4') && (chipExpandTxt.includes('急停黑屏保护') || popTxt.includes('急停黑屏保护')),
    `chip=${chipExpandTxt} | pop=${popTxt}`,
  );
  // 收起浮层避免遮挡两步解除急停按钮
  await page.keyboard.press('Escape');

  // 切到雷达调度子视图执行真实两步确认解除全局急停
  const radarTab = page.locator('button', { hasText: /空管雷达|雷达/ }).first();
  if ((await radarTab.count()) > 0 && (await radarTab.isVisible())) {
    await radarTab.click();
  }
  const clearStep1 = page.locator('.atc-estop-latch-panel .atc-estop-clear-req');
  await clearStep1.waitFor({ state: 'visible', timeout: 5000 });
  await clearStep1.click();
  const clearStep2 = page.locator('.atc-estop-latch-panel button.show-start');
  await clearStep2.waitFor({ state: 'visible', timeout: 3000 });
  await clearStep2.click();
  await page.waitForFunction(
    () => document.querySelectorAll('.atc-estop-latch-panel').length === 0,
    undefined,
    { timeout: 3000 },
  );
  ok('主控两步确认真实解除全局急停锁存', true);

  await sleep(600);
  const stageStillPausedAfterClear = await stagePage.evaluate(
    () => document.querySelector('video.stage-video-player')?.paused === true,
  );
  ok('解除急停后舞台视频保持暂停态（绝不自动续播）', stageStillPausedAfterClear);

  // ---- 7. 真实关闭主控窗口：大屏经 beforeunload/pagehide 立即切入 disconnected 黑屏保护 ----
  await page.close();
  await stagePage.waitForFunction(
    () =>
      document.querySelector('.stage-video-root')?.getAttribute('data-stage-connected') === 'false' &&
      document.querySelector('.stage-video-root')?.getAttribute('data-stage-blackout') === 'true' &&
      document.querySelector('.stage-video-root')?.getAttribute('data-blackout-reason') === 'disconnected',
    undefined,
    { timeout: 4000 },
  );
  ok('主控窗口真实关闭时舞台 LED 大屏立即切入断链黑屏保护', true);

  await stagePage.close();
  ok('主控页与大屏页全程零未捕获页面异常', masterErrors.length === 0 && stageErrors.length === 0,
    [...masterErrors, ...stageErrors].join('; '));

  await ctx.close();
} finally {
  await browser.close();
  if (viteProc) {
    try { viteProc.kill('SIGTERM'); } catch { /* ignore */ }
    await sleep(300);
    if (viteProc.exitCode === null) {
      try { viteProc.kill('SIGKILL'); } catch { /* ignore */ }
    }
  }
}

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
