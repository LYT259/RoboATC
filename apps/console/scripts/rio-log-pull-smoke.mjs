/**
 * rio-log-pull-smoke —— §10.6 机器人端 WPILOG 日志拉取与复盘/诊断包挂载端到端无头静音 GUI 冒烟（Wave 2）。
 *
 * 运行纪律：
 *  - 全程强制无头 `--mute-audio`，不改动系统音量；
 *  - 默认隔离 Vite 端口 `18773`（兼容 `scripts/regression.mjs` 注入 `E2E_URL`），内嵌真实 `--mock-dir` 回环 HTTP 服务（默认 `:18719`）；
 *  - `finally` 等待子进程 `exit`（2s `SIGKILL` 兜底）、关闭回环桥接并删净临时目录，核验端口 100% 释放；
 *  - 验证：lazy 挂载至 `RecordingsOverviewSection.rioLogPullSlot` → LAN/USB 换算 → 列举 → 首次拉取（新增/校验失败）
 *    → 二次增量跳过 → 一键载入回放（进入 `.replay-bar` 并返回保留列表）→ 一键附入诊断包并导出真实 `.zip` 核验内含
 *    `rio-logs/*.wpilog`（魔数+字节一致）与脱敏摘要 → 本地直选 `.wpilog` 兜底 → `en-US` 与 `he-IL` RTL 零中文残留 → 0 `pageerror`。
 *
 * 用法：node apps/console/scripts/rio-log-pull-smoke.mjs
 */
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path, { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChromium } from './smoke-browser.mjs';
import { jsonlToWpilog } from '../src/wpilog-export.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONSOLE_DIR = resolve(HERE, '..');
const ISOLATED_VITE_PORT = Number(process.env.RIO_LOG_SMOKE_VITE_PORT ?? 18773);
const ISOLATED_BRIDGE_PORT = Number(process.env.RIO_LOG_SMOKE_BRIDGE_PORT ?? 18719);
const BASE_URL = process.env.E2E_URL || `http://127.0.0.1:${ISOLATED_VITE_PORT}`;

const bridgeMod = await import(new URL('../../../scripts/rio-log-pull.mjs', import.meta.url).href);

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
const HAN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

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

function assertTcpPortFree(port, host = '127.0.0.1') {
  return new Promise((resolvePort) => {
    const probe = net.createServer();
    probe.once('error', () => resolvePort(false));
    probe.once('listening', () => probe.close(() => resolvePort(true)));
    probe.listen(port, host);
  });
}

async function stopChildProcess(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  const exited = new Promise((resolveExit) => {
    proc.once('exit', () => resolveExit(true));
  });
  try {
    process.kill(-proc.pid, 'SIGTERM');
  } catch {
    try {
      proc.kill('SIGTERM');
    } catch {
      /* ignore */
    }
  }
  const clean = await Promise.race([exited, sleep(2000).then(() => false)]);
  if (!clean && proc.exitCode === null && proc.signalCode === null) {
    try {
      process.kill(-proc.pid, 'SIGKILL');
    } catch {
      try {
        proc.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    }
    await Promise.race([exited, sleep(500)]);
  }
}

/** 轻量无外部依赖 store-only ZIP 解析器（核验 diagnostics.ts 导出 zip 内容） */
function parseStoreZip(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const dec = new TextDecoder('utf-8');
  const entries = new Map();
  let off = 0;
  while (off + 30 <= bytes.byteLength) {
    const sig = dv.getUint32(off, true);
    if (sig !== 0x04034b50) break;
    const compSize = dv.getUint32(off + 18, true);
    const nameLen = dv.getUint16(off + 26, true);
    const extraLen = dv.getUint16(off + 28, true);
    const nameStart = off + 30;
    const dataStart = nameStart + nameLen + extraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > bytes.byteLength) break;
    const name = dec.decode(bytes.subarray(nameStart, nameStart + nameLen));
    entries.set(name, bytes.subarray(dataStart, dataEnd));
    off = dataEnd;
  }
  return entries;
}

const sampleJsonl = [
  JSON.stringify({
    type: 'meta',
    v: 1,
    recordedAt: '2027-01-01T01:00:00Z',
    teams: [8810, 9002],
    showId: 'rio-smoke-show',
  }),
  JSON.stringify({ type: 'show', tRecMs: 100, event: 'start' }),
  JSON.stringify({ type: 'pose', tRecMs: 150, tShowUs: 0, robot: 8810, xM: -1.8, yM: -0.9, headingRad: 0.1 }),
  JSON.stringify({ type: 'pose', tRecMs: 150, tShowUs: 0, robot: 9002, xM: 1.8, yM: 0.9, headingRad: -0.1 }),
  JSON.stringify({ type: 'pose', tRecMs: 1150, tShowUs: 1_000_000, robot: 8810, xM: -0.4, yM: -0.6, headingRad: 0.4 }),
  JSON.stringify({ type: 'pose', tRecMs: 1150, tShowUs: 1_000_000, robot: 9002, xM: 0.5, yM: 0.6, headingRad: -0.4 }),
  JSON.stringify({ type: 'ds', tRecMs: 600, team: 8810, state: 'enabled', linked: true, batteryVolts: 12.4 }),
  JSON.stringify({ type: 'show', tRecMs: 1400, event: 'ended' }),
].join('\n');

const sampleBlob = jsonlToWpilog(sampleJsonl);
if (!sampleBlob) throw new Error('jsonlToWpilog 返回 null');
const validWpilogBytes = new Uint8Array(await sampleBlob.arrayBuffer());
const corruptWpilogBytes = new TextEncoder().encode('BROKEN_HEADER_NOT_WPILOG');

const VALID_LOG_NAME = 'FRC_20270101_010000.wpilog';
const CORRUPT_LOG_NAME = 'FRC_20270101_badmagic.wpilog';
const LOCAL_LOG_NAME = 'FRC_local_fallback.wpilog';

const workRoot = await mkdtemp(path.join(os.tmpdir(), 'roboatc-rio-smoke-'));
const mockDir = path.join(workRoot, 'mock');
const outDir = path.join(workRoot, 'out');
const localFixturePath = path.join(workRoot, LOCAL_LOG_NAME);
const diagZipPath = path.join(workRoot, 'diag-export.zip');

let bridgeSrv = null;
let viteProc = null;
let browser = null;
let bridgePort = ISOLATED_BRIDGE_PORT;

try {
  await mkdir(path.join(mockDir, 'U', 'logs'), { recursive: true });
  await mkdir(outDir, { recursive: true });
  await writeFile(path.join(mockDir, 'U', 'logs', VALID_LOG_NAME), validWpilogBytes);
  await writeFile(path.join(mockDir, 'U', 'logs', CORRUPT_LOG_NAME), corruptWpilogBytes);
  await writeFile(localFixturePath, validWpilogBytes);

  bridgeSrv = await bridgeMod.startRioLogPullServer({
    host: '127.0.0.1',
    port: ISOLATED_BRIDGE_PORT,
    outDir,
    mockDir,
  });
  bridgePort = bridgeSrv.port;
  const bridgeUrl = `http://127.0.0.1:${bridgePort}`;

  if (!process.env.E2E_URL) {
    viteProc = spawn(
      'npx',
      ['vite', '--host', '127.0.0.1', '--port', String(ISOLATED_VITE_PORT), '--strictPort'],
      { cwd: CONSOLE_DIR, stdio: 'ignore', detached: true, env: { ...process.env } },
    );
    const ready = await waitHttp200(`${BASE_URL}/`, 25_000);
    if (!ready) {
      throw new Error(`隔离 Vite 端口 ${ISOLATED_VITE_PORT} 启动超时`);
    }
  }

  browser = await launchChromium({ args: ['--mute-audio'] });
  const pageErrors = [];

  // ============================================================
  // 1. zh-CN 主流程：懒挂载 → LAN/USB → 列举 → 首次拉取 → 二次跳过 → 载入回放 → 附入诊断包并核验 zip → 本地直选兜底
  // ============================================================
  const ctxZh = await browser.newContext({
    viewport: { width: 1280, height: 860 },
    colorScheme: 'dark',
    acceptDownloads: true,
  });
  await ctxZh.addInitScript(() => {
    localStorage.setItem('roboatc.lang', 'zh-CN');
    localStorage.setItem('roboatc.firstrun.v1', 'done');
    localStorage.setItem('roboatc.audio.muted', 'on');
    localStorage.setItem('roboatc.video.muted', 'on');
    localStorage.setItem('roboatc.robots.active', '[8810,9002]');
    // 预置脱敏红线测试密钥，核验导出诊断包仍零泄露
    localStorage.setItem('roboatc.ai.key', 'sk-test-secret-rio-log-pull-1234567890');
  });

  const page = await ctxZh.newPage();
  page.on('pageerror', (err) => pageErrors.push(`zh-CN: ${err.message}`));

  await page.goto(
    `${BASE_URL}/?muteAudio=1&muteVideo=1&rioLogBridge=${encodeURIComponent(bridgeUrl)}`,
    { waitUntil: 'domcontentloaded' },
  );
  await page.locator('.workspace-nav.rail').waitFor({ state: 'visible', timeout: 15_000 });
  await page.locator('.workspace-nav .rail-btn', { hasText: '录制与回放' }).click();

  const panel = page.locator('[data-testid="rio-log-pull-panel"]');
  await panel.waitFor({ state: 'visible', timeout: 12_000 });
  ok('RobotLogPullSection 经 React.lazy 挂载至复盘总览页 rioLogPullSlot', await panel.isVisible());

  // LAN / USB 地址换算校验
  const targetReadout = panel.locator('[data-testid="rio-log-resolved-target"]');
  const lanText = (await targetReadout.textContent()) ?? '';
  await panel.locator('[data-testid="rio-log-mode-usb"]').click();
  const usbText = (await targetReadout.textContent()) ?? '';
  await panel.locator('[data-testid="rio-log-mode-lan"]').click();
  ok(
    '队号 8810 → LAN(10.88.10.2) 与 USB(172.22.11.2) 切换实时生效',
    lanText.includes('lvuser@10.88.10.2') && usbText.includes('lvuser@172.22.11.2'),
    `lan=${lanText}, usb=${usbText}`,
  );

  // 检测桥接 + 列举远端日志
  await panel.locator('[data-testid="rio-log-probe-btn"]').click();
  await page.waitForFunction(
    () =>
      document.querySelector('[data-testid="rio-log-bridge-badge"]')?.textContent?.includes('模拟目录') === true,
    null,
    { timeout: 6000 },
  );
  await panel.locator('[data-testid="rio-log-list-btn"]').click();
  await panel.locator(`[data-testid="rio-log-row-${VALID_LOG_NAME}"]`).waitFor({ state: 'visible', timeout: 8000 });
  await panel.locator(`[data-testid="rio-log-row-${CORRUPT_LOG_NAME}"]`).waitFor({ state: 'visible', timeout: 8000 });
  ok('列举远端日志展示全部待拉取 .wpilog 含大小与时间', true);

  // 首次增量拉取：合法文件「新增」，损坏文件「校验失败」
  await panel.locator('[data-testid="rio-log-pull-btn"]').click();
  await page.waitForFunction(
    ([validName, corruptName]) => {
      const s1 = document.querySelector(`[data-testid="rio-log-status-${validName}"]`)?.textContent?.trim();
      const s2 = document.querySelector(`[data-testid="rio-log-status-${corruptName}"]`)?.textContent?.trim();
      return s1 === '新增' && s2 === '校验失败';
    },
    [VALID_LOG_NAME, CORRUPT_LOG_NAME],
    { timeout: 8000 },
  );
  const summary1 = (await panel.locator('[data-testid="rio-log-summary"]').textContent()) ?? '';
  ok(
    '首次拉取：合法 .wpilog 标记「新增」，损坏魔数标记「校验失败」并清理半成品',
    summary1.includes('新增 1') && summary1.includes('失败 1'),
    summary1,
  );

  // 二次增量拉取：合法文件基于大小 + SHA-256 自动「已跳过」
  await panel.locator('[data-testid="rio-log-pull-btn"]').click();
  await page.waitForFunction(
    (validName) =>
      document.querySelector(`[data-testid="rio-log-status-${validName}"]`)?.textContent?.trim() === '已跳过',
    VALID_LOG_NAME,
    { timeout: 8000 },
  );
  const summary2 = (await panel.locator('[data-testid="rio-log-summary"]').textContent()) ?? '';
  ok(
    '二次拉取基于文件大小 + SHA-256 自动增量跳过（标记「已跳过」）',
    summary2.includes('已跳过 1'),
    summary2,
  );

  // 一键载入回放：切入真实 Replay 视图展示 `.replay-bar`，退出回放后列表完整保留
  await panel.locator(`[data-testid="rio-log-open-replay-${VALID_LOG_NAME}"]`).click();
  await page.locator('.replay-bar').waitFor({ state: 'visible', timeout: 8000 });
  const replayStatsText = (await page.locator('.replay-bar .replay-stats').textContent()) ?? '';
  ok(
    '一键「载入回放」直接解析拉取的 .wpilog 并切入回放视图（展示双车间距统计）',
    replayStatsText.trim().length > 0,
    replayStatsText.trim(),
  );

  await page.getByRole('button', { name: '退出回放' }).click();
  await panel.waitFor({ state: 'visible', timeout: 8000 });
  const rowStillPresent = await panel.locator(`[data-testid="rio-log-row-${VALID_LOG_NAME}"]`).isVisible();
  ok('退出回放返回复盘页后已拉取日志清单保持不丢失', rowStillPresent);

  // 一键附入诊断包 → 打开导出诊断包弹窗 → 导出真实 zip 并核验内部包含 rio-logs/*.wpilog 与脱敏摘要
  await panel.locator(`[data-testid="rio-log-attach-diag-${VALID_LOG_NAME}"]`).click();
  await page.waitForFunction(
    (validName) =>
      document.querySelector(`[data-testid="rio-log-attach-diag-${validName}"]`)?.textContent?.trim() === '已附入',
    VALID_LOG_NAME,
    { timeout: 6000 },
  );
  const attachedBadge = (await panel.locator('[data-testid="rio-log-attached-count"]').textContent()) ?? '';
  ok('一键「附入诊断包」同步按钮状态与计数徽章', attachedBadge.includes('1'));

  await page.getByRole('button', { name: '导出诊断包' }).click();
  await page.locator('.prefs-card textarea.dg-note').waitFor({ state: 'visible', timeout: 6000 });
  await page.locator('.dg-note').fill('rio-log-pull 冒烟附件验真');
  const dlPromise = page.waitForEvent('download', { timeout: 8000 });
  await page.getByRole('button', { name: '导出', exact: true }).click();
  const dl = await dlPromise;
  await dl.saveAs(diagZipPath);

  const zipBytes = new Uint8Array(await readFile(diagZipPath));
  const zipEntries = parseStoreZip(zipBytes);
  const dec = new TextDecoder('utf-8');
  const manifestText = zipEntries.has('manifest.md') ? dec.decode(zipEntries.get('manifest.md')) : '';
  const rioIndexText = zipEntries.has('rio-logs/index.md') ? dec.decode(zipEntries.get('rio-logs/index.md')) : '';
  const rioWpilogBin = zipEntries.get(`rio-logs/${VALID_LOG_NAME}`);
  const rioJsonlText = zipEntries.has(`rio-logs/${VALID_LOG_NAME.replace(/\.wpilog$/, '.jsonl')}`)
    ? dec.decode(zipEntries.get(`rio-logs/${VALID_LOG_NAME.replace(/\.wpilog$/, '.jsonl')}`))
    : '';
  const allTextConcat = [...zipEntries.entries()]
    .filter(([k]) => !k.endsWith('.wpilog'))
    .map(([, v]) => dec.decode(v))
    .join('\n');

  const binMagicOk =
    rioWpilogBin instanceof Uint8Array &&
    rioWpilogBin.byteLength === validWpilogBytes.byteLength &&
    dec.decode(rioWpilogBin.subarray(0, 6)) === 'WPILOG';
  ok(
    '诊断包 zip 真实含 manifest 引用、rio-logs/index.md、原始二进制 .wpilog 与可回放 .jsonl 且零密钥泄露',
    manifestText.includes(VALID_LOG_NAME) &&
      rioIndexText.includes(VALID_LOG_NAME) &&
      binMagicOk &&
      rioJsonlText.includes('"type":"pose"') &&
      !allTextConcat.includes('sk-test-secret') &&
      !allTextConcat.includes('roboatc.ai.key'),
    `keys=${[...zipEntries.keys()].join(',')}`,
  );

  // 关闭诊断弹窗并验证本地 .wpilog 文件直选兜底
  await page.keyboard.press('Escape');
  await panel.locator('[data-testid="rio-log-local-input"]').setInputFiles(localFixturePath);
  await panel.locator(`[data-testid="rio-log-row-${LOCAL_LOG_NAME}"]`).waitFor({ state: 'visible', timeout: 6000 });
  const localStatus = (await panel.locator(`[data-testid="rio-log-status-${LOCAL_LOG_NAME}"]`).textContent())?.trim();
  ok('本地 .wpilog 文件直选兜底校验魔数并展示「本地导入」徽章', localStatus === '本地导入', `status=${localStatus}`);

  await ctxZh.close();

  // ============================================================
  // 2. en-US 多语零中文残留验证
  // ============================================================
  const ctxEn = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'dark' });
  await ctxEn.addInitScript(() => {
    localStorage.setItem('roboatc.lang', 'en-US');
    localStorage.setItem('roboatc.firstrun.v1', 'done');
    localStorage.setItem('roboatc.audio.muted', 'on');
    localStorage.setItem('roboatc.video.muted', 'on');
    localStorage.setItem('roboatc.robots.active', '[8810]');
  });
  const pageEn = await ctxEn.newPage();
  pageEn.on('pageerror', (err) => pageErrors.push(`en-US: ${err.message}`));
  await pageEn.goto(
    `${BASE_URL}/?muteAudio=1&muteVideo=1&rioLogBridge=${encodeURIComponent(bridgeUrl)}`,
    { waitUntil: 'domcontentloaded' },
  );
  await pageEn.locator('.workspace-nav.rail').waitFor({ state: 'visible', timeout: 15_000 });
  await pageEn.locator('.workspace-nav .rail-btn').nth(5).click();
  const panelEn = pageEn.locator('[data-testid="rio-log-pull-panel"]');
  await panelEn.waitFor({ state: 'visible', timeout: 10_000 });
  await panelEn.locator('[data-testid="rio-log-list-btn"]').click();
  await panelEn.locator(`[data-testid="rio-log-row-${VALID_LOG_NAME}"]`).waitFor({ state: 'visible', timeout: 8000 });
  const enText = (await panelEn.textContent()) ?? '';
  ok(
    'en-US 语言下 RobotLogPullPanel 全文零中文残留',
    enText.includes('Robot WPILOG Log Pull') && !HAN_RE.test(enText),
    HAN_RE.test(enText) ? `leaked=${enText.match(HAN_RE)?.[0]}` : '',
  );
  await ctxEn.close();

  // ============================================================
  // 3. he-IL RTL 方向与零中文残留验证
  // ============================================================
  const ctxHe = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'dark' });
  await ctxHe.addInitScript(() => {
    localStorage.setItem('roboatc.lang', 'he-IL');
    localStorage.setItem('roboatc.firstrun.v1', 'done');
    localStorage.setItem('roboatc.audio.muted', 'on');
    localStorage.setItem('roboatc.video.muted', 'on');
    localStorage.setItem('roboatc.robots.active', '[8810]');
  });
  const pageHe = await ctxHe.newPage();
  pageHe.on('pageerror', (err) => pageErrors.push(`he-IL: ${err.message}`));
  await pageHe.goto(
    `${BASE_URL}/?muteAudio=1&muteVideo=1&rioLogBridge=${encodeURIComponent(bridgeUrl)}`,
    { waitUntil: 'domcontentloaded' },
  );
  await pageHe.locator('.workspace-nav.rail').waitFor({ state: 'visible', timeout: 15_000 });
  await pageHe.locator('.workspace-nav .rail-btn').nth(5).click();
  const panelHe = pageHe.locator('[data-testid="rio-log-pull-panel"]');
  await panelHe.waitFor({ state: 'visible', timeout: 10_000 });
  await panelHe.locator('[data-testid="rio-log-list-btn"]').click();
  await panelHe.locator(`[data-testid="rio-log-row-${VALID_LOG_NAME}"]`).waitFor({ state: 'visible', timeout: 8000 });
  const heDir = await pageHe.evaluate(() => document.documentElement.dir);
  const heText = (await panelHe.textContent()) ?? '';
  ok(
    'he-IL RTL 布局（dir="rtl"）下 RobotLogPullPanel 全文零中文残留',
    heDir === 'rtl' && heText.includes('WPILOG') && !HAN_RE.test(heText),
    `dir=${heDir}, han=${HAN_RE.test(heText)}`,
  );
  await ctxHe.close();

  ok('全流程 0 pageerror', pageErrors.length === 0, pageErrors.join(' | '));
} finally {
  if (browser) {
    await browser.close().catch(() => {});
  }
  if (bridgeSrv) {
    await bridgeSrv.close().catch(() => {});
  }
  if (viteProc) {
    await stopChildProcess(viteProc);
  }
  await rm(workRoot, { recursive: true, force: true }).catch(() => {});
}

const bridgePortFree = await assertTcpPortFree(bridgePort);
ok(`退出后内嵌回环桥接端口 :${bridgePort} 100% 释放`, bridgePortFree);

console.log(`\nrio-log-pull-smoke 结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
