/**
 * link-topic-smoke —— §10.6 链路质量诊断面板 + §8.5 通用 NT4 Topic 浏览器端到端无头静音 GUI 冒烟。
 *
 * 运行纪律：
 *  - 全程无头强制 `--mute-audio`，绝不改动系统音量；
 *  - 兼容 `scripts/regression.mjs` 注入 `E2E_URL`；独立运行时自动在隔离端口 `18273` 启动 Vite dev，
 *    退出时可靠清理子进程并释放端口，绝不争抢 `5173`；
 *  - CSV / JSON 导出下载通过内存流校验，不向 `/tmp` 写死或残留临时文件。
 *
 * 用法：node apps/console/scripts/link-topic-smoke.mjs
 */
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChromium } from './smoke-browser.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONSOLE_DIR = resolve(HERE, '..');
const ISOLATED_PORT = 18273;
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

async function readDownloadText(download) {
  const stream = await download.createReadStream();
  if (!stream) return '';
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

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
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true });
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

  // 1. 先切至「机器」页发起连接（在回归套件下连真模拟机获取实时 RTT/吞吐；独立无 sim 模式下触发真实 NT4 断连告警）
  await page.locator('.workspace-nav .rail-btn', { hasText: /机器|Robots/ }).click();
  await page.locator('.rm-connect-all').waitFor({ state: 'visible', timeout: 10_000 });
  await page.locator('.rm-connect-all').click();
  await page.waitForTimeout(800);

  // 2. 切至「开演检查」页并展开「诊断详情」折叠区
  await page.locator('.workspace-nav .rail-btn', { hasText: /开演检查|Preflight/ }).click();
  await page.locator('details.diagnostic-details > summary').waitFor({ state: 'visible', timeout: 10_000 });
  await page.locator('details.diagnostic-details > summary').click();

  // 3. 验证 §10.6 链路质量诊断面板
  await page.locator('[data-testid="link-quality-panel"]').waitFor({ state: 'visible', timeout: 12_000 });
  await page.waitForTimeout(1300); // 等待至少两拍采样（600ms 周期）

  const kpiCount = await page.locator('[data-testid="lq-kpi-grid"] .lq-kpi-card').count();
  const card9001 = await page.locator('[data-testid="lq-robot-card-9001"]').isVisible();
  const card9002 = await page.locator('[data-testid="lq-robot-card-9002"]').isVisible();
  const fleetGradeText = (await page.locator('[data-testid="lq-fleet-grade"]').textContent())?.trim() ?? '';
  ok('LinkQualityPanel 渲染 5 项全队 KPI 与双机诊断卡片', kpiCount === 5 && card9001 && card9002, `kpi=${kpiCount}`);

  const hasAlerts = await page.locator('[data-testid="lq-alerts"]').isVisible();
  const hasAllClear = await page.locator('[data-testid="lq-all-clear"]').isVisible();
  const hasSparklineOrWaiting =
    (await page.locator('[data-testid="link-quality-panel"] .sparkline').count()) >= 1 ||
    (await page.locator('[data-testid="link-quality-panel"] .lq-spark-empty').count()) >= 1;
  ok(
    '链路质量状态条（告警/正常）与趋势曲线槽位正确展示',
    Boolean(fleetGradeText) && (hasAlerts || hasAllClear) && hasSparklineOrWaiting,
    `grade=${fleetGradeText}, alerts=${hasAlerts}, clear=${hasAllClear}`,
  );

  // 事件筛选下拉框交互
  await page.locator('[data-testid="lq-filter-channel"]').selectOption('nt4');
  await page.locator('[data-testid="lq-filter-severity"]').selectOption('critical');
  await page.locator('[data-testid="lq-filter-channel"]').selectOption('all');
  await page.locator('[data-testid="lq-filter-severity"]').selectOption('all');
  ok('链路事件时间线筛选控件可交互', await page.locator('[data-testid="lq-events-section"]').isVisible());

  // 4. 验证 §8.5 通用 NT4 Topic 浏览器
  await page.locator('[data-testid="topic-browser-panel"]').waitFor({ state: 'visible', timeout: 12_000 });
  const countSummary = (await page.locator('[data-testid="tb-count-summary"]').textContent())?.trim() ?? '';
  ok('TopicBrowserPanel 渲染并发现活跃 Topic', /[1-9]\d*\s*\/\s*[1-9]\d*/.test(countSummary), countSummary);

  // 折叠全部 → 行数收敛；展开全部 → 嵌套叶节点可见
  await page.locator('[data-testid="tb-collapse-all"]').click();
  const collapsedCount = await page.locator('[data-testid="tb-tree"] .tb-row').count();
  await page.locator('[data-testid="tb-expand-all"]').click();
  const expandedCount = await page.locator('[data-testid="tb-tree"] .tb-row').count();
  ok(
    'Topic 分层树折叠与展开生效',
    collapsedCount >= 1 && expandedCount > collapsedCount,
    `collapsed=${collapsedCount}, expanded=${expandedCount}`,
  );

  // 关键字搜索命中 /roboatc/safety/ladder
  const searchInput = page.locator('[data-testid="tb-search-input"]');
  await searchInput.fill('ladder');
  const ladderRow = page.locator('[data-testid="tb-row-/roboatc/safety/ladder"]');
  await ladderRow.waitFor({ state: 'visible', timeout: 5_000 });
  ok('关键字搜索精准定位 /roboatc/safety/ladder 并自动展开目录', await ladderRow.isVisible());

  // 置顶观测清单（watch list）
  await page.locator('[data-testid="tb-watch-btn-/roboatc/safety/ladder"]').click();
  const watchCard = page.locator('[data-testid="tb-watch-card-/roboatc/safety/ladder"]');
  await watchCard.waitFor({ state: 'visible', timeout: 5_000 });
  ok('置顶观测条展示已置顶 Topic 实时卡片', await watchCard.isVisible());

  // 一键加图（onPinToChart → MechanismChart 实时曲线）
  await page.locator('[data-testid="tb-chart-btn-/roboatc/safety/ladder"]').click();
  const pinnedChart = page.locator('[data-testid="tb-pinned-chart"]');
  await pinnedChart.waitFor({ state: 'visible', timeout: 5_000 });
  await page.waitForTimeout(800);
  const hasMechCard = await pinnedChart.locator('.mech-card').isVisible();
  const hasChartSvg = (await pinnedChart.locator('svg.chart-svg path.mech-line').count()) >= 1;
  ok('一键加图真实联动 MechanismChart 绘制置顶数值曲线', hasMechCard && hasChartSvg, `mech=${hasMechCard}, svgPath=${hasChartSvg}`);

  // 清除搜索后验证 CSV / JSON 一键导出
  await searchInput.fill('');
  const [csvDl] = await Promise.all([
    page.waitForEvent('download', { timeout: 8_000 }),
    page.locator('[data-testid="tb-export-csv"]').click(),
  ]);
  const csvText = await readDownloadText(csvDl);
  ok(
    '一键导出 CSV 成功且表头与内容完整',
    csvDl.suggestedFilename().endsWith('.csv') &&
      csvText.startsWith('topic,robot,type,value,numeric_value,updated_at_ms,update_count,watched') &&
      csvText.includes('/roboatc/safety/ladder'),
    csvDl.suggestedFilename(),
  );

  const [jsonDl] = await Promise.all([
    page.waitForEvent('download', { timeout: 8_000 }),
    page.locator('[data-testid="tb-export-json"]').click(),
  ]);
  const jsonText = await readDownloadText(jsonDl);
  const parsedJson = JSON.parse(jsonText);
  ok(
    '一键导出 JSON 快照合法且包含置顶清单与 schemaVersion=1',
    jsonDl.suggestedFilename().endsWith('.json') &&
      parsedJson.schemaVersion === 1 &&
      Array.isArray(parsedJson.topics) &&
      parsedJson.topics.length >= 1 &&
      Array.isArray(parsedJson.watchedTopics) &&
      parsedJson.watchedTopics.includes('/roboatc/safety/ladder'),
    `topics=${parsedJson.topics?.length}`,
  );

  // 取消置顶加图并清空链路统计按钮验证
  await page.locator('[data-testid="tb-unpin-chart-/roboatc/safety/ladder"]').click();
  ok('取消置顶加图后曲线区干净收起', (await pinnedChart.count()) === 0);
  await page.locator('[data-testid="lq-reset-btn"]').click();
  ok('清空链路统计按钮响应正常', await page.locator('[data-testid="link-quality-panel"]').isVisible());

  // 5. 回归保护：旧版 .telemetry-table 与 .topic-browser 原位保留
  ok(
    '既有 .telemetry-table 与 .topic-browser 原位保留（零旧冒烟回归）',
    (await page.locator('.telemetry-table').isVisible()) && (await page.locator('.topic-browser').isVisible()),
  );

  ok('全程零未捕获 pageerror', pageErrors.length === 0, pageErrors.join('; '));
} catch (err) {
  fail++;
  console.error(`  ✗ 异常中断: ${err instanceof Error ? err.message : String(err)}`);
} finally {
  if (browser) {
    try { await browser.close(); } catch { /* ignore */ }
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
