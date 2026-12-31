/**
 * radio-flasher-smoke —— ADR-0032 单台 Radio 一键刷写（OM5P / VH-109 / WCP V2 / Cudy TR1200）
 * 全链路无头静音 GUI 冒烟测试。
 *
 * 铁律：
 *  - 全程 `--mute-audio` 无头静默运行，绝不改动系统音量；
 *  - 使用隔离端口启动 `@roboatc/radio-flasher --mock`（port=15898）与 Vite（独立运行用 16479），
 *    退出时可靠清理全部子进程并释放端口。
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChromium } from './smoke-browser.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONSOLE_DIR = resolve(HERE, '..');
const REPO_ROOT = resolve(CONSOLE_DIR, '../..');
const VITE_PORT = 16479;
const RADIO_PORT = 15898;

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
    await sleep(200);
  }
  return false;
}

const radioUrl = `http://127.0.0.1:${RADIO_PORT}`;
const radioProc = spawn(
  'node',
  [join(REPO_ROOT, 'packages/radio-flasher/src/main.ts'), '--port', String(RADIO_PORT), '--mock', '--mock-model', 'vh109'],
  { cwd: REPO_ROOT, stdio: 'ignore', env: { ...process.env } },
);

let viteProc = null;
const BASE_URL = process.env.E2E_URL || `http://127.0.0.1:${VITE_PORT}`;

const cleanup = () => {
  try { radioProc.kill('SIGTERM'); } catch { /* ignore */ }
  if (viteProc) {
    try { viteProc.kill('SIGTERM'); } catch { /* ignore */ }
  }
};

const tmpDir = mkdtempSync(join(os.tmpdir(), 'roboatc-rf-smoke-'));
let browser = null;

try {
  const radioReady = await waitHttp200(`${radioUrl}/api/health`, 15000);
  ok('Mock radio-flasher 服务启动就绪', radioReady);
  if (!radioReady) throw new Error('radio-flasher mock 启动失败');

  if (!process.env.E2E_URL) {
    viteProc = spawn(
      'npx',
      ['vite', '--host', '127.0.0.1', '--port', String(VITE_PORT), '--strictPort'],
      { cwd: CONSOLE_DIR, stdio: 'ignore', env: { ...process.env } },
    );
    const viteReady = await waitHttp200(`${BASE_URL}/`, 25000);
    if (!viteReady) throw new Error('隔离 Vite 启动超时');
  }

  browser = await launchChromium({ headless: true, args: ['--mute-audio'] });
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  await context.addInitScript(() => {
    localStorage.setItem('roboatc.firstrun.v1', 'done');
  });
  const page = await context.newPage();

  const consoleErrors = [];
  page.on('pageerror', (err) => consoleErrors.push(err.message));

  await page.goto(`${BASE_URL}/?radioUrl=${encodeURIComponent(radioUrl)}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.workspace-sidebar', { timeout: 15000 });

  // 1) 从左侧工具栏进入 Radio 刷写工作台
  await page.click('.radio-entry');
  await page.waitForSelector('[data-testid="radio-flasher-panel"]', { timeout: 10000 });
  ok('左侧工具栏进入 Radio 刷写工作台', true);

  await page.waitForFunction(
    () => document.querySelector('[data-testid="rf-service-pill"]')?.classList.contains('ok'),
    { timeout: 10000 },
  );
  ok('工作台连接本地 radio-flasher 服务在线', true);

  // 2) 五类机型卡片齐全（含 WCP V2 全球版 WCP-2212 与中国区版 WCP-2806）
  for (const id of ['om5p', 'vh109', 'wcp-v2', 'wcp-v2-cn', 'cudy-tr1200']) {
    const visible = await page.isVisible(`[data-testid="rf-model-${id}"]`);
    ok(`显示机型卡片 ${id}`, visible);
  }

  // 3) VH-109 自动识别 + 一键配置
  await page.click('[data-testid="rf-detect-btn"]');
  await page.waitForSelector('[data-testid="rf-detected-info"]', { timeout: 8000 });
  const detVh = await page.textContent('[data-testid="rf-detected-info"]');
  ok('自动识别 VH-109 硬件信息', Boolean(detVh && detVh.includes('VH-109')), detVh ?? '');

  await page.fill('[data-testid="rf-team-input"]', '8810');
  await page.fill('[data-testid="rf-wpa6-input"]', 'SmokeKey2026');
  await page.click('[data-testid="rf-start-btn"]');
  await page.waitForSelector('[data-testid="rf-job-state"][data-job-model="vh109"].ok', { timeout: 10000 });
  const vhLogs = await page.textContent('[data-testid="rf-log-box"]');
  ok('VH-109 一键配置成功且日志不泄漏明文密码', Boolean(vhLogs && !vhLogs.includes('SmokeKey2026')));

  // 4) 切 Mock 到 WCP V2：自动识别 WCP-2212 + 拦截 V1 固件防呆 + 通过 V2 固件升级
  await page.selectOption('[data-testid="rf-mock-select"]', 'wcp-v2');
  await page.click('[data-testid="rf-detect-btn"]');
  await page.waitForFunction(
    () => document.querySelector('[data-testid="rf-detected-info"]')?.textContent?.includes('WCP'),
    { timeout: 8000 },
  );
  ok('自动识别并切换至 WCP Robot Radio V2 (WCP-2212)', true);

  await page.click('[data-testid="rf-tab-firmware"]');
  const badV1File = join(tmpDir, 'VH-109_2.0.1.img.enc');
  writeFileSync(badV1File, Buffer.from('v1-wrong-image'));
  await page.setInputFiles('[data-testid="rf-fw-file-input"]', badV1File);
  await page.waitForSelector('[data-testid="rf-fw-inspect"]', { timeout: 8000 });
  const fwBadClass = await page.getAttribute('[data-testid="rf-fw-inspect"]', 'class');
  const fwBtnDisabled = await page.isDisabled('[data-testid="rf-fw-start-btn"]');
  ok('WCP V2 选入 VH-109 V1 固件时硬拦截并禁用刷写按钮', Boolean(fwBadClass?.includes('bad') && fwBtnDisabled));

  const goodV2File = join(tmpDir, 'WCP-2212_V2_2.3.0.img.enc');
  const v2Buf = Buffer.from('wcp-v2-valid-image-bytes');
  writeFileSync(goodV2File, v2Buf);
  const v2Sha = createHash('sha256').update(v2Buf).digest('hex');
  await page.fill('[data-testid="rf-sha-input"]', v2Sha);
  await page.setInputFiles('[data-testid="rf-fw-file-input"]', goodV2File);
  await page.waitForFunction(
    () => document.querySelector('[data-testid="rf-fw-inspect"]')?.classList.contains('ok'),
    { timeout: 8000 },
  );
  await page.click('[data-testid="rf-fw-start-btn"]');
  await page.waitForSelector('[data-testid="rf-job-state"][data-job-model="wcp-v2"].ok', { timeout: 10000 });
  ok('WCP V2 全球版固件 SHA-256 核验与一键升级成功', true);

  // 4b) 切 Mock 到 WCP V2 中国区版 (WCP-2806)：自动识别 CN、默认锁 5 GHz、拦截 WCP-2212 全球固件、通过 WCP-2806 配置与升级
  await page.click('[data-testid="rf-tab-configure"]');
  await page.selectOption('[data-testid="rf-mock-select"]', 'wcp-v2-cn');
  await page.click('[data-testid="rf-detect-btn"]');
  await page.waitForFunction(
    () => document.querySelector('[data-testid="rf-detected-info"]')?.textContent?.includes('WCP-2806'),
    { timeout: 8000 },
  );
  const cnNoticeVisible = await page.isVisible('[data-testid="rf-cn-notice"]');
  const cnBandVal = await page.inputValue('[data-testid="rf-vivid-band"]');
  const cnBandDisabled = await page.isDisabled('[data-testid="rf-vivid-band"]');
  ok(
    '自动识别 WCP-2806 中国区版并默认锁定 5 GHz 合规频段',
    Boolean(cnNoticeVisible && cnBandVal === '5GHz' && cnBandDisabled),
    `notice=${cnNoticeVisible} band=${cnBandVal} disabled=${cnBandDisabled}`,
  );

  await page.fill('[data-testid="rf-team-input"]', '8810');
  await page.fill('[data-testid="rf-wpa6-input"]', 'Cn5GKey2026');
  await page.click('[data-testid="rf-start-btn"]');
  await page.waitForSelector('[data-testid="rf-job-state"][data-job-model="wcp-v2-cn"][data-job-op="configure"].ok', { timeout: 10000 });
  ok('WCP-2806 中国区版 5 GHz 一键配网成功', true);

  await page.click('[data-testid="rf-tab-firmware"]');
  await page.setInputFiles('[data-testid="rf-fw-file-input"]', goodV2File);
  await page.waitForSelector('[data-testid="rf-fw-inspect"]', { timeout: 8000 });
  const cnGlobalBlocked = (await page.getAttribute('[data-testid="rf-fw-inspect"]', 'class'))?.includes('bad');
  ok('WCP-2806 中国区版硬拦 WCP-2212 全球版专属固件', Boolean(cnGlobalBlocked));

  const goodCnFile = join(tmpDir, 'WCP-2806_CN_2.3.1.img.enc');
  const cnBuf = Buffer.from('wcp-2806-cn-valid-image-bytes');
  writeFileSync(goodCnFile, cnBuf);
  const cnSha = createHash('sha256').update(cnBuf).digest('hex');
  await page.fill('[data-testid="rf-sha-input"]', cnSha);
  await page.setInputFiles('[data-testid="rf-fw-file-input"]', goodCnFile);
  await page.waitForFunction(
    () => document.querySelector('[data-testid="rf-fw-inspect"]')?.classList.contains('ok'),
    { timeout: 8000 },
  );
  await page.click('[data-testid="rf-fw-start-btn"]');
  await page.waitForSelector('[data-testid="rf-job-state"][data-job-model="wcp-v2-cn"][data-job-op="firmware"].ok', { timeout: 10000 });
  ok('WCP-2806 中国区版固件 SHA-256 核验与一键升级成功', true);

  // 5) Cudy AC1200 (TR1200)：5 位队号 12288 → 10.122.88.1/2 实时预览 + 一键全自动配网 + 00:80:2F 绑定
  await page.click('[data-testid="rf-tab-configure"]');
  await page.selectOption('[data-testid="rf-mock-select"]', 'cudy-tr1200');
  await page.click('[data-testid="rf-model-cudy-tr1200"]');
  await page.fill('[data-testid="rf-team-input"]', '12288');
  await page.fill('[data-testid="rf-cudy-group"]', 'GL2C');
  const subnetText = await page.textContent('[data-testid="rf-subnet-preview"]');
  const ssidText = await page.textContent('[data-testid="rf-cudy-ssid-code"]');
  ok(
    'Cudy TR1200 五位队号实时换算 10.122.88.1/2 与 GL2C-12288',
    Boolean(subnetText?.includes('10.122.88.1') && subnetText?.includes('10.122.88.2') && ssidText === 'GL2C-12288'),
    `${subnetText} | ${ssidText}`,
  );
  await page.click('[data-testid="rf-start-btn"]');
  await page.waitForSelector('[data-testid="rf-job-state"][data-job-model="cudy-tr1200"][data-job-team="12288"].ok', { timeout: 10000 });
  const cudyDet = await page.textContent('[data-testid="rf-detected-info"]');
  ok('Cudy TR1200 一键配网并自动绑定 roboRIO 00:80:2F → 10.122.88.2', Boolean(cudyDet?.includes('00:80:2F:17:AC:C7') && cudyDet?.includes('10.122.88.2')));

  // 查看内置 Cudy 接线手册页
  await page.click('[data-testid="rf-tab-guide"]');
  const guideText = await page.textContent('[data-testid="rf-guide-view"]');
  ok('内置 Cudy TR1200 接线与 DHCP 重开排障手册可见', Boolean(guideText && guideText.includes('LAN')));

  // 6) OpenMesh OM5P（验证 OM5P-AN / OM5P-AC / OM5P-AC-v2 三选项 + 一键配置 + 刷完回写机器人档案）
  await page.click('[data-testid="rf-tab-configure"]');
  await page.selectOption('[data-testid="rf-mock-select"]', 'om5p');
  await page.click('[data-testid="rf-model-om5p"]');
  const om5pOpts = await page.$$eval('[data-testid="rf-om5p-sub"] option', (els) => els.map((e) => e.getAttribute('value')));
  ok(
    'OpenMesh OM5P 下拉完整支持 OM5P-AN / OM5P-AC / OM5P-AC-v2 三款白色子型号',
    om5pOpts.includes('OM5P-AN') && om5pOpts.includes('OM5P-AC') && om5pOpts.includes('OM5P-AC-v2'),
    om5pOpts.join(','),
  );
  await page.selectOption('[data-testid="rf-om5p-sub"]', 'OM5P-AC-v2');
  await page.fill('[data-testid="rf-team-input"]', '9001');
  await page.fill('[data-testid="rf-om5p-wpa"]', 'Om5pTeam9001');
  await page.click('[data-testid="rf-start-btn"]');
  await page.waitForSelector('[data-testid="rf-job-state"][data-job-model="om5p"][data-job-team="9001"].ok', { timeout: 10000 });
  ok('OpenMesh OM5P-AC v2 一键 UCI 配置成功', true);

  const savedRadio = await page.evaluate(() => localStorage.getItem('roboatc.robots.radios'));
  ok('刷写结果已持久化回写至机器人 Radio 硬件档案', Boolean(savedRadio && savedRadio.includes('9001') && savedRadio.includes('om5p')));

  // 7) 回到机器人页核验卡片显示已回写的 Radio 型号标签，并支持一键跳回预填队号
  await page.locator('.workspace-nav .rail-btn').nth(1).click();
  await page.waitForSelector('.robots-panel', { timeout: 8000 });
  const cardTag = await page.textContent('.card-radio-tag');
  ok('机器人卡片正确展示已刷写的 Radio 硬件标签', Boolean(cardTag && cardTag.includes('OM5P')), cardTag ?? '');
  ok('全程零未捕获页面异常', consoleErrors.length === 0, consoleErrors.join('; '));

  console.log(`\n结果: ${fail === 0 ? 'PASS' : `FAIL（${fail} 项）`}（${pass}/${pass + fail}）`);
  process.exitCode = fail === 0 ? 0 : 1;
} catch (err) {
  console.error('冒烟执行异常:', err);
  process.exitCode = 1;
} finally {
  if (browser) await browser.close().catch(() => {});
  cleanup();
  rmSync(tmpDir, { recursive: true, force: true });
}
