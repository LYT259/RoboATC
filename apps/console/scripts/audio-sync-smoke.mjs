/**
 * audio-sync-smoke —— §10.11 本地音乐导入、波形解码、排练倍率与卡点触发无头静音冒烟。
 *
 * 铁律：
 *  - 浏览器层强制 `--mute-audio` + 应用内 `roboatc.audio.muted = 'on'`，全程静音、绝不改系统音量。
 *  - 内存现场合成标准 16-bit PCM WAV，不向仓库提交二进制音频样片。
 */
import { launchChromium } from './smoke-browser.mjs';
import { readFileSync } from 'node:fs';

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

/** 合成标准单声道 16-bit PCM WAV 缓冲（纯正弦包络，便于验证真实波形峰值） */
function makeSyntheticWav(durationS = 4.0, sampleRate = 8000) {
  const numSamples = Math.round(durationS * sampleRate);
  const dataBytes = numSamples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); // PCM chunk size
  buf.writeUInt16LE(1, 20);  // PCM format
  buf.writeUInt16LE(1, 22);  // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // byte rate
  buf.writeUInt16LE(2, 32);  // block align
  buf.writeUInt16LE(16, 34); // bits per sample
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    const env = 0.25 + 0.65 * Math.abs(Math.sin(Math.PI * t));
    const sample = Math.round(env * 28000 * Math.sin(2 * Math.PI * 440 * t));
    buf.writeInt16LE(Math.max(-32768, Math.min(32767, sample)), 44 + i * 2);
  }
  return buf;
}

const BASE_URL = process.env.E2E_URL || 'http://localhost:5173';
const demoShowJson = readFileSync(new URL('./fixtures/demo-show.json', import.meta.url), 'utf8');
const wavBuffer = makeSyntheticWav(4.0, 8000);

const browser = await launchChromium({ args: ['--mute-audio'] });
const pageErrors = [];

try {
  const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 }, colorScheme: 'dark' });
  await ctx.addInitScript(() => {
    localStorage.setItem('roboatc.lang', 'zh-CN');
    localStorage.setItem('roboatc.firstrun.v1', 'done');
    localStorage.setItem('roboatc.audio.muted', 'on');
    localStorage.removeItem('roboatc.audio.track.v1');
    localStorage.setItem('roboatc.robots.active', '[9001,9002,9003,9004,9005,9006]');
  });
  await ctx.addInitScript((d) => localStorage.setItem('roboatc.show.autosave', d), demoShowJson);

  const page = await ctx.newPage();
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.goto(`${BASE_URL}/?muteAudio=1`);
  await page.locator('.rail').waitFor();

  // ---- 1. 项目准备页：四要素 KPI 状态卡 → 切至路径编排「音轨」标签执行真实 WAV 导入 ----
  const fourKpi = page.locator('[data-testid="project-four-kpi"]');
  await fourKpi.waitFor();
  ok('项目准备页展示四要素状态卡（兼容四要素门禁）', (await fourKpi.getAttribute('data-valid')) === 'true');

  await page.locator('[data-testid="nav-edit"]').click();
  await page.locator('.show-timeline').waitFor();
  await page.locator('[data-testid="inspector-tab-audio"]').click();
  await page.locator('.audio-panel').waitFor();

  const mutePressed = await page.locator('.audio-panel .audio-mute-btn').getAttribute('aria-pressed');
  ok('自动化测试默认应用内静音', mutePressed === 'true', `aria-pressed=${mutePressed}`);

  // 1a. 尝试导入不支持的文本文件 -> 显式报错且不崩溃
  await page.locator('.audio-file-input').setInputFiles({
    name: 'bad-notes.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('not an audio file'),
  });
  await page.locator('.audio-error').waitFor({ timeout: 3000 });
  const errTxt = (await page.locator('.audio-error').textContent()) ?? '';
  ok('不支持的音频扩展名返回明确错误提示', errTxt.includes('unsupported_audio_format'), errTxt);

  // 1b. 导入真实 4.0s WAV -> 解码真实波形与时长，并同步时间轴波形
  await page.locator('.audio-file-input').setInputFiles({
    name: 'stage-bgm.wav',
    mimeType: 'audio/wav',
    buffer: wavBuffer,
  });
  await page.waitForFunction(
    () => document.querySelectorAll('.audio-wave-bar').length >= 80,
    undefined,
    { timeout: 6000 },
  );
  const waveBars = await page.locator('.audio-wave-bar').count();
  const titlePill = (await page.locator('.audio-panel-title').textContent()) ?? '';
  ok('真实 WAV 导入后绘制波形柱', waveBars >= 80, `bars=${waveBars}`);
  ok('解码出正确文件名与时长 (~4.0s)', titlePill.includes('stage-bgm.wav') && titlePill.includes('4.0s'), titlePill);
  ok('错误横幅自动清除', (await page.locator('.audio-error').count()) === 0);

  // ---- 2. 路径编排页：时间轴叠绘波形、偏移、排练倍率、卡点编辑与触发 ----
  const tlAudioBars = await page.locator('.timeline-audio-peak').count();
  ok('统一时间轴底部叠绘音频波形', tlAudioBars >= 80, `timelineBars=${tlAudioBars}`);

  // 设置音频起点偏移 = 0.2s
  await page.locator('.audio-offset-input').fill('0.2');
  await page.locator('.audio-offset-input').blur();

  // 添加 3 个卡点（marker / mech / hold）
  const addCue = async (atS, label, action, payload = '') => {
    await page.locator('.audio-cue-time-input').fill(String(atS));
    await page.locator('.audio-cue-label-input').fill(label);
    await page.locator('.audio-cue-action-select').selectOption(action);
    await page.locator('.audio-cue-payload-input').fill(payload);
    await page.locator('.audio-add-cue-btn').click();
  };
  await addCue(0.15, '开场鼓点', 'marker');
  await addCue(0.45, '炮塔展开', 'mech', 'turret:45');
  await addCue(0.8, '卡点定格', 'hold');

  const chipCount = await page.locator('.audio-cue-chip').count();
  const tlCueCount = await page.locator('.timeline-audio-cue').count();
  ok('手动添加 3 个卡点并显示卡点标签', chipCount === 3, `chips=${chipCount}`);
  ok('统一时间轴绘制 3 个卡点大头针', tlCueCount === 3, `tlCues=${tlCueCount}`);

  // 排练速度缩放校验：切 0.5× 面板即时联动，再切回 1× 跑完卡点触发
  await page.locator('.rh-speed select').selectOption('0.5');
  const speedText05 = (await page.locator('.audio-panel-title').textContent()) ?? '';
  ok('排练速度 0.5× 与音频面板播放倍率同步', speedText05.includes('0.50×'), speedText05);
  await page.locator('.rh-speed select').selectOption('1');

  // 启动仿真预演：0.15+0.2=0.35s 触发 marker，0.45+0.2=0.65s 触发 mech，0.80+0.2=1.00s 触发 hold 并自动暂停预演
  await page.locator('.editor-bar.local-preview button', { hasText: '预演' }).click();
  await page.waitForFunction(
    () => {
      const feed = document.querySelector('.audio-trigger-feed')?.textContent ?? '';
      return feed.includes('开场鼓点') && feed.includes('炮塔展开') && feed.includes('卡点定格');
    },
    undefined,
    { timeout: 5000 },
  );
  const feedText = (await page.locator('.audio-trigger-feed').textContent()) ?? '';
  ok('预演时钟按 offsetS 依次触发 marker/mech/hold 三类卡点',
    feedText.includes('开场鼓点') && feedText.includes('炮塔展开') && feedText.includes('卡点定格'),
    feedText);

  await page.waitForTimeout(250);
  const playBtnVisible = await page.locator('.editor-bar.local-preview button', { hasText: '预演' }).isVisible();
  ok('hold 卡点自动暂停预演（不越界继续跑完）', playBtnVisible);

  // 删除 1 个卡点并校验持久化
  await page.locator('.audio-cue-del').first().click();
  ok('删除卡点后剩余 2 条', (await page.locator('.audio-cue-chip').count()) === 2);

  const savedTrack = await page.evaluate(() => JSON.parse(localStorage.getItem('roboatc.audio.track.v1') ?? '{}'));
  ok('localStorage 持久化音频元数据（ref/offsetS/durationS/cues）',
    savedTrack.ref === 'stage-bgm.wav' &&
    Math.abs((savedTrack.offsetS ?? 0) - 0.2) < 1e-6 &&
    (savedTrack.durationS ?? 0) >= 3.9 &&
    Array.isArray(savedTrack.cues) &&
    savedTrack.cues.length === 2,
    JSON.stringify(savedTrack));

  // ---- 3. 现场演控页：44px 单行命令栏紧凑音频芯片与展开详情浮层 ----
  await page.locator('[data-testid="nav-perform"]').click();
  await page.locator('[data-testid="audio-chip-mode"]').waitFor({ state: 'visible', timeout: 8000 });
  const chipMuteTxt = (await page.locator('[data-testid="audio-chip-mute"]').textContent()) ?? '';
  await page.locator('[data-testid="audio-chip-expand"]').click();
  await page.locator('[data-testid="audio-chip-popover"]').waitFor({ state: 'visible', timeout: 4000 });
  const popText = (await page.locator('[data-testid="audio-chip-popover"]').textContent()) ?? '';
  ok('现场演控页显示紧凑音频同步芯片与已触发卡点浮层',
    popText.includes('stage-bgm.wav') && chipMuteTxt.includes('已静音') && popText.includes('卡点定格'),
    `chip=${chipMuteTxt} | pop=${popText}`);

  ok('全程无未捕获页面异常', pageErrors.length === 0, pageErrors.join('; '));
  await ctx.close();
} finally {
  await browser.close();
}

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
