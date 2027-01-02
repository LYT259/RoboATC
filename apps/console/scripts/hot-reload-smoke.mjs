/**
 * hot-reload-smoke —— §9.2 排练期路径热重载端到端无头静音 GUI 冒烟（Wave 2）。
 *
 * 运行纪律：
 *  - 全程强制无头 `--mute-audio`，绝不改动系统音量；
 *  - 默认隔离端口 `18673`，兼容 `scripts/regression.mjs` 注入 `E2E_URL`；
 *  - `finally` 等待子进程 `exit`（2s `SIGKILL` 兜底），零 `/tmp` 残留、零端口泄漏；
 *  - 验证：lazy 挂载至路径编排侧栏（1100×820 画布 ≥200px 不塌陷）→ FileSystemFileHandle 模拟监听变更
 *    → diff 与膨胀 OBB-SAT 干涉/四区红牌警告 → 空闲态一键应用与精确回滚 → 损坏文件 fail-closed 拒收保留旧版
 *    → 全局急停下自动模式硬拦截挂 pending 并提示「有新版待应用，请先停演进入空闲态」
 *    → `en-US` 与 `he-IL` (RTL) 零中文残留 → 全程 0 `pageerror`。
 *
 * 用法：node apps/console/scripts/hot-reload-smoke.mjs
 */
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChromium } from './smoke-browser.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONSOLE_DIR = resolve(HERE, '..');
const ISOLATED_PORT = 18673;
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

const initialShow = {
  id: 'hot-reload-smoke-show',
  durationShowUs: 4_000_000,
  paths: [
    {
      robot: 9001,
      waypoints: [
        { xM: -2.0, yM: -1.2, headingRad: 0, tShowUs: 0 },
        { xM: 2.0, yM: -1.2, headingRad: 0, tShowUs: 4_000_000 },
      ],
    },
    {
      robot: 9002,
      waypoints: [
        { xM: -2.0, yM: 1.2, headingRad: 0, tShowUs: 0 },
        { xM: 2.0, yM: 1.2, headingRad: 0, tShowUs: 4_000_000 },
      ],
    },
  ],
};

const safeV2Json = JSON.stringify({
  robot: 9001,
  waypoints: [
    { xM: -1.5, yM: -1.2, headingRad: 0, tShowUs: 0 },
    { xM: 0.0, yM: -1.2, headingRad: 0, tShowUs: 1_500_000 },
    { xM: 2.5, yM: -1.2, headingRad: 0, tShowUs: 3_000_000 },
  ],
});

const riskyV3Json = JSON.stringify({
  robot: 9001,
  waypoints: [
    { xM: 2.0, yM: 1.2, headingRad: Math.PI, tShowUs: 0 },
    { xM: -5.6, yM: 1.2, headingRad: Math.PI, tShowUs: 4_000_000 },
  ],
});

const blockedV4Json = JSON.stringify({
  robot: 9001,
  waypoints: [
    { xM: -1.2, yM: -1.2, headingRad: 0, tShowUs: 0 },
    { xM: 1.2, yM: -1.2, headingRad: 0, tShowUs: 3_500_000 },
  ],
});

const corruptJson = '{"robot": 9001, "waypoints": [BROKEN_SYNTAX';

let viteProc = null;
let browser = null;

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

  browser = await launchChromium({ args: ['--mute-audio'] });
  const pageErrors = [];

  // ============================================================
  // 1. 中文主流程（1100×820 布局不塌陷 + 句柄监听 + 风险红牌 + 一键应用/回滚 + 损坏拒收 + 急停拦截）
  // ============================================================
  const ctx = await browser.newContext({ viewport: { width: 1100, height: 820 }, colorScheme: 'dark' });
  await ctx.addInitScript(
    ({ showSeed, firstDiskText }) => {
      localStorage.setItem('roboatc.lang', 'zh-CN');
      localStorage.setItem('roboatc.firstrun.v1', 'done');
      localStorage.setItem('roboatc.audio.muted', 'on');
      localStorage.setItem('roboatc.video.muted', 'on');
      localStorage.setItem('roboatc.robots.active', '[9001,9002]');
      localStorage.setItem('roboatc.show.autosave', JSON.stringify(showSeed));
      localStorage.removeItem('roboatc.robots.footprints.v1');

      // 注入可控 File System Access API 模拟句柄用于真实浏览器端轮询热重载测试
      window.__HR_MOCK_DISK__ = { name: 'stage_lead.json', text: firstDiskText, mtime: Date.now() };
      window.showOpenFilePicker = async () => [
        {
          name: window.__HR_MOCK_DISK__.name,
          kind: 'file',
          async getFile() {
            const d = window.__HR_MOCK_DISK__;
            return {
              name: d.name,
              size: d.text.length,
              lastModified: d.mtime,
              async text() {
                return d.text;
              },
            };
          },
        },
      ];
    },
    { showSeed: initialShow, firstDiskText: riskyV3Json },
  );

  const page = await ctx.newPage();
  page.on('pageerror', (err) => pageErrors.push(`zh-CN: ${err.message}`));

  await page.goto(`${BASE_URL}/?muteAudio=1&muteVideo=1`, { waitUntil: 'domcontentloaded' });
  await page.locator('.workspace-nav.rail').waitFor({ state: 'visible', timeout: 15_000 });
  await page.locator('.workspace-nav .rail-btn', { hasText: '路径编排' }).click();
  await page.locator('.editor-bar').waitFor({ state: 'visible', timeout: 10_000 });
  await page.locator('[data-testid="inspector-tab-import"]').click();

  const hrBar = page.locator('[data-testid="path-hot-reload-bar"]');
  await hrBar.waitFor({ state: 'visible', timeout: 12_000 });
  ok('PathHotReloadSection 经 React.lazy 挂载至路径编排侧栏 hotReloadSlot', await hrBar.isVisible());

  const stageBox = await page.locator('svg.stage').boundingBox();
  const timelineBox = await page.locator('.show-timeline').boundingBox();
  ok(
    `1100×820 路径编排画布未被挤压（height=${stageBox ? Math.round(stageBox.height) : 0}px >= 200px）`,
    Boolean(stageBox && stageBox.height >= 200 && stageBox.width >= 300),
    JSON.stringify(stageBox),
  );
  ok(
    `1100×820 时间轴完整落在视口内（bottom=${timelineBox ? Math.round(timelineBox.y + timelineBox.height) : -1} <= 820）`,
    Boolean(timelineBox && timelineBox.y >= 0 && timelineBox.y + timelineBox.height <= 820),
    JSON.stringify(timelineBox),
  );
  const lastJsonInputTestId = await page.locator('input[type="file"][accept*="json"]').last().getAttribute('data-testid');
  ok('末尾 json file input 保持为演出配置包入口（兼容 showbundle-smoke）', lastJsonInputTestId === null, `data-testid=${lastJsonInputTestId}`);

  // 1a. 启动 FileSystemFileHandle 监听并检出新干涉 + 舞台安全区违例红牌
  await hrBar.locator('[data-testid="phr-watch-file-btn"]').click();
  await hrBar.locator('[data-testid="phr-pending-card-9001"]').waitFor({ state: 'visible', timeout: 8_000 });
  const riskCard = hrBar.locator('[data-testid="phr-risk-alert-9001"]');
  await riskCard.waitFor({ state: 'visible', timeout: 5_000 });
  const riskText = (await hrBar.locator('[data-testid="phr-pending-card-9001"]').textContent()) ?? '';
  ok(
    'FileSystemFileHandle 监听检出新版路径，精准展示 OBB-SAT 干涉 0 → 1 与四区违例红牌告警',
    /监听 1 个文件/.test((await hrBar.locator('[data-testid="phr-watch-count"]').textContent()) ?? '') &&
      /0 → 1/.test(riskText) &&
      /违例/.test(riskText) &&
      (await riskCard.isVisible()),
    riskText.slice(0, 180),
  );

  // 1b. 模拟外部编辑器保存安全 3 航点版本并轮询刷新 → 验证 diff 摘要 → 一键应用 → 一键回滚
  await page.evaluate((nextText) => {
    window.__HR_MOCK_DISK__ = { name: 'stage_lead.json', text: nextText, mtime: Date.now() + 1000 };
  }, safeV2Json);
  await hrBar.locator('[data-testid="phr-poll-now-btn"]').click();
  await page.waitForTimeout(200);
  const safeCardText = (await hrBar.locator('[data-testid="phr-pending-card-9001"]').textContent()) ?? '';
  ok(
    '安全改版更新后 diff 摘要精确展示航点 2 → 3、时长 4.0s → 3.0s、漂移 0.50m / 0.50m 与全部合规',
    /2 → 3/.test(safeCardText) &&
      /4\.0s → 3\.0s/.test(safeCardText) &&
      /0\.50m \/ 0\.50m/.test(safeCardText) &&
      /0 → 0/.test(safeCardText) &&
      /全部合规/.test(safeCardText) &&
      (await hrBar.locator('[data-testid="phr-risk-alert-9001"]').count()) === 0,
    safeCardText.slice(0, 220),
  );

  await hrBar.locator('[data-testid="phr-apply-9001"]').click();
  await hrBar.locator('[data-testid="phr-rollback-strip"]').waitFor({ state: 'visible', timeout: 5_000 });
  const showAfterApply = await page.evaluate(() => JSON.parse(localStorage.getItem('roboatc.show.autosave') ?? '{}'));
  const wpAfterApply = showAfterApply.paths?.find((p) => p.robot === 9001)?.waypoints ?? [];
  ok(
    '空闲态一键应用成功写入编辑器 Show（#9001 航点数 3，起点 x=-1.5m）并显示回滚条',
    wpAfterApply.length === 3 && Math.abs(wpAfterApply[0].xM - -1.5) < 1e-5,
    JSON.stringify(wpAfterApply),
  );

  await hrBar.locator('[data-testid="phr-rollback-btn"]').click();
  await page.waitForTimeout(200);
  const showAfterRollback = await page.evaluate(() => JSON.parse(localStorage.getItem('roboatc.show.autosave') ?? '{}'));
  const wpAfterRollback = showAfterRollback.paths?.find((p) => p.robot === 9001)?.waypoints ?? [];
  ok(
    '一键回滚精确恢复上一版路径（#9001 航点数 2，起点 x=-2.0m）',
    wpAfterRollback.length === 2 && Math.abs(wpAfterRollback[0].xM - -2.0) < 1e-5,
    JSON.stringify(wpAfterRollback),
  );

  // 1c. 损坏 JSON 经手动导入检测被 fail-closed 拒收并保留旧版路径
  await hrBar.locator('[data-testid="phr-manual-file-input"]').setInputFiles({
    name: 'broken.path',
    mimeType: 'application/json',
    buffer: Buffer.from(corruptJson, 'utf8'),
  });
  await hrBar.locator('[data-testid="phr-error-banner"]').waitFor({ state: 'visible', timeout: 5_000 });
  const errText = (await hrBar.locator('[data-testid="phr-error-banner"]').textContent()) ?? '';
  const showAfterCorrupt = await page.evaluate(() => JSON.parse(localStorage.getItem('roboatc.show.autosave') ?? '{}'));
  const wpAfterCorrupt = showAfterCorrupt.paths?.find((p) => p.robot === 9001)?.waypoints ?? [];
  ok(
    '损坏文件 fail-closed 拒收（INVALID_JSON）且完整保留上一版已知良好路径',
    /INVALID_JSON/.test(errText) &&
      /保留上一版已知良好路径/.test(errText) &&
      wpAfterCorrupt.length === 2 &&
      Math.abs(wpAfterCorrupt[0].xM - -2.0) < 1e-5,
    errText.slice(0, 180),
  );
  await hrBar.locator('[data-testid="phr-clear-errors-btn"]').click();
  await ctx.close();

  // ============================================================
  // 2. en-US 与 he-IL (RTL) 零中文残留与方向校验（在触发共享 :5899 全局急停之前执行，Fixes #61）
  // ============================================================
  for (const localeCase of [
    { lang: 'en-US', navRegex: /Choreography/, expectedDir: 'ltr' },
    { lang: 'he-IL', navRegex: /עיצוב מסלולים/, expectedDir: 'rtl' },
  ]) {
    const lCtx = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'dark' });
    await lCtx.addInitScript(
      ({ lang, showSeed }) => {
        localStorage.setItem('roboatc.lang', lang);
        localStorage.setItem('roboatc.firstrun.v1', 'done');
        localStorage.setItem('roboatc.audio.muted', 'on');
        localStorage.setItem('roboatc.video.muted', 'on');
        localStorage.setItem('roboatc.robots.active', '[9001,9002]');
        localStorage.setItem('roboatc.show.autosave', JSON.stringify(showSeed));
      },
      { lang: localeCase.lang, showSeed: initialShow },
    );
    const lPage = await lCtx.newPage();
    lPage.on('pageerror', (err) => pageErrors.push(`${localeCase.lang}: ${err.message}`));

    await lPage.goto(`${BASE_URL}/?muteAudio=1&muteVideo=1`, { waitUntil: 'domcontentloaded' });
    await lPage.locator('.workspace-nav.rail').waitFor({ state: 'visible', timeout: 15_000 });
    await lPage.locator('.workspace-nav .rail-btn', { hasText: localeCase.navRegex }).click();
    await lPage.locator('[data-testid="inspector-tab-import"]').waitFor({ state: 'visible', timeout: 10_000 });
    await lPage.locator('[data-testid="inspector-tab-import"]').click();

    const bar = lPage.locator('[data-testid="path-hot-reload-bar"]');
    await bar.waitFor({ state: 'visible', timeout: 12_000 });
    // 手动加载一条安全变更以渲染完整 diff 卡片、徽章与操作按钮，再应用验证回滚条也 0 中文残留
    await bar.locator('[data-testid="phr-manual-file-input"]').setInputFiles({
      name: 'locale-v2.json',
      mimeType: 'application/json',
      buffer: Buffer.from(safeV2Json, 'utf8'),
    });
    await bar.locator('[data-testid="phr-pending-card-9001"]').waitFor({ state: 'visible', timeout: 5_000 });
    const pendingBarText = (await bar.textContent()) ?? '';
    await bar.locator('[data-testid="phr-apply-9001"]').click();
    await bar.locator('[data-testid="phr-rollback-strip"]').waitFor({ state: 'visible', timeout: 5_000 });
    const appliedBarText = (await bar.textContent()) ?? '';

    const dir = await lPage.evaluate(() => document.documentElement.dir || 'ltr');
    const combinedText = `${pendingBarText}\n${appliedBarText}`;
    const hasChinese = HAN_RE.test(combinedText);
    ok(
      `${localeCase.lang} 渲染完整热重载面板、diff 卡片与回滚条：dir="${dir}" 且 0 中文残留`,
      dir === localeCase.expectedDir && !hasChinese && pendingBarText.length > 30 && appliedBarText.length > 30,
      hasChinese ? `中文残留: ${combinedText}` : `dir=${dir}`,
    );
    await lCtx.close();
  }

  // ============================================================
  // 3. 全局急停收尾验证：开启自动模式 + 触发真实全场急停 → 自动模式仍被 evaluateHotReloadGate 硬拦截入 pending，绝不覆写轨迹
  //    （置末执行，避免向全量回归共享 :5899 multi-ds 污染同脚本前序空闲态步骤；套件结束后由 regression.mjs 统一复位）
  // ============================================================
  const estopCtx = await browser.newContext({ viewport: { width: 1100, height: 820 }, colorScheme: 'dark' });
  await estopCtx.addInitScript(
    ({ showSeed, initialDiskText }) => {
      localStorage.setItem('roboatc.lang', 'zh-CN');
      localStorage.setItem('roboatc.firstrun.v1', 'done');
      localStorage.setItem('roboatc.audio.muted', 'on');
      localStorage.setItem('roboatc.video.muted', 'on');
      localStorage.setItem('roboatc.robots.active', '[9001,9002]');
      localStorage.setItem('roboatc.show.autosave', JSON.stringify(showSeed));
      localStorage.removeItem('roboatc.robots.footprints.v1');
      window.__HR_MOCK_DISK__ = { name: 'stage_lead.json', text: initialDiskText, mtime: Date.now() };
      window.showOpenFilePicker = async () => [
        {
          name: window.__HR_MOCK_DISK__.name,
          kind: 'file',
          async getFile() {
            const d = window.__HR_MOCK_DISK__;
            return {
              name: d.name,
              size: d.text.length,
              lastModified: d.mtime,
              async text() {
                return d.text;
              },
            };
          },
        },
      ];
    },
    { showSeed: initialShow, initialDiskText: safeV2Json },
  );
  const estopPage = await estopCtx.newPage();
  estopPage.on('pageerror', (err) => pageErrors.push(`zh-CN-estop: ${err.message}`));

  await estopPage.goto(`${BASE_URL}/?muteAudio=1&muteVideo=1`, { waitUntil: 'domcontentloaded' });
  await estopPage.locator('.workspace-nav.rail').waitFor({ state: 'visible', timeout: 15_000 });
  await estopPage.locator('.workspace-nav .rail-btn', { hasText: '路径编排' }).click();
  await estopPage.locator('[data-testid="inspector-tab-import"]').waitFor({ state: 'visible', timeout: 10_000 });
  await estopPage.locator('[data-testid="inspector-tab-import"]').click();
  const estopBar = estopPage.locator('[data-testid="path-hot-reload-bar"]');
  await estopBar.waitFor({ state: 'visible', timeout: 12_000 });

  await estopBar.locator('[data-testid="phr-watch-file-btn"]').click();
  await estopBar.locator('[data-testid="phr-pending-card-9001"]').waitFor({ state: 'visible', timeout: 8_000 });
  await estopBar.locator('[data-testid="phr-mode-auto"]').click();
  await estopPage.locator('.estop-btn.global-estop').click();
  await estopPage.waitForTimeout(250);

  await estopPage.evaluate((nextText) => {
    window.__HR_MOCK_DISK__ = { name: 'stage_lead.json', text: nextText, mtime: Date.now() + 2000 };
  }, blockedV4Json);
  await estopBar.locator('[data-testid="phr-poll-now-btn"]').click();
  await estopBar.locator('[data-testid="phr-gate-blocked-banner"]').waitFor({ state: 'visible', timeout: 5_000 });

  const blockedBannerText = (await estopBar.locator('[data-testid="phr-gate-blocked-banner"]').textContent()) ?? '';
  const applyDisabledInEstop = await estopBar.locator('[data-testid="phr-apply-9001"]').isDisabled();
  const showDuringEstop = await estopPage.evaluate(() => JSON.parse(localStorage.getItem('roboatc.show.autosave') ?? '{}'));
  const wpDuringEstop = showDuringEstop.paths?.find((p) => p.robot === 9001)?.waypoints ?? [];
  ok(
    '全局急停下自动模式被安全门硬拦截：挂入 pending、显示「有新版待应用，请先停演进入空闲态」、禁用应用且未覆写轨迹',
    blockedBannerText.includes('有新版待应用，请先停演进入空闲态') &&
      applyDisabledInEstop === true &&
      wpDuringEstop.length === 2 &&
      Math.abs(wpDuringEstop[0].xM - -2.0) < 1e-5,
    `banner=${blockedBannerText}, disabled=${applyDisabledInEstop}`,
  );
  await estopCtx.close();

  ok('全程零未捕获页面异常（pageerror=0）', pageErrors.length === 0, pageErrors.join('; '));
} finally {
  if (browser) {
    await browser.close().catch(() => {});
  }
  await stopChildProcess(viteProc);
}

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
