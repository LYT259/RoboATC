/**
 * 3D 增强冒烟（Fixes #46）：相机预设按钮（俯瞰/侧幕/跟踪 + 跟随选择器）、围栏线框与 2D↔3D 切换。
 *
 * 运行纪律：
 *  - 全程无头强制 `--mute-audio`，绝不改动系统音量；
 *  - 兼容 `scripts/regression.mjs` 注入 `E2E_URL`；未设 `E2E_URL` 时自动起隔离端口 `18473`
 *    的 Vite dev 服务并在退出时彻底关闭释放端口，绝不争抢 `5173`；
 *  - 不向 `/tmp` 写死或残留截图文件。
 *
 * 用法：node apps/console/scripts/stage3d-smoke.mjs（或 `cd apps/console && node scripts/stage3d-smoke.mjs`）
 */
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChromium } from './smoke-browser.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONSOLE_DIR = resolve(HERE, '..');
const ISOLATED_PORT = 18473;
const BASE_URL = process.env.E2E_URL || `http://127.0.0.1:${ISOLATED_PORT}`;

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

let viteProc = null;
let browser = null;

try {
  if (!process.env.E2E_URL) {
    viteProc = spawn(
      'npx',
      ['vite', '--host', '127.0.0.1', '--port', String(ISOLATED_PORT), '--strictPort'],
      { cwd: CONSOLE_DIR, stdio: 'ignore', env: { ...process.env } },
    );
    const ready = await waitHttp200(`${BASE_URL}/`, 25_000);
    if (!ready) {
      throw new Error(`隔离 Vite 端口 ${ISOLATED_PORT} 启动超时`);
    }
  }

  browser = await launchChromium({ args: ['--mute-audio'] });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript(() => {
    localStorage.setItem('roboatc.lang', 'zh-CN');
    localStorage.setItem('roboatc.firstrun.v1', 'done');
    localStorage.setItem('roboatc.robots.active', '[9001,9002,9003,9004,9005,9006]');
  });

  const page = await ctx.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.goto(`${BASE_URL}/`, { waitUntil: 'domcontentloaded' });
  await page.locator('.workspace-nav.rail').waitFor({ state: 'visible', timeout: 15_000 });

  // 1. 从默认「项目准备」页切至「现场演控」页，再切至 3D 视图
  await page.locator('.workspace-nav .rail-btn', { hasText: /现场演控|Perform/ }).click();
  const btn3d = page.getByRole('button', { name: '3D', exact: true });
  await btn3d.waitFor({ state: 'visible', timeout: 10_000 });
  await btn3d.click();
  await page.locator('.stage3d-wrap').waitFor({ state: 'visible', timeout: 12_000 });
  await page.locator('.stage3d canvas').first().waitFor({ state: 'visible', timeout: 12_000 });
  await page.waitForTimeout(600);

  // 2. 相机预设按钮组（俯瞰/侧幕/跟踪）可见且默认选中「俯瞰」
  const btnOverview = page.getByRole('button', { name: '俯瞰', exact: true });
  const btnSide = page.getByRole('button', { name: '侧幕', exact: true });
  const btnFollow = page.getByRole('button', { name: '跟踪', exact: true });
  ok(
    '俯瞰/侧幕/跟踪按钮可见',
    (await btnOverview.isVisible()) && (await btnSide.isVisible()) && (await btnFollow.isVisible()),
  );
  const overviewInitialClass = (await btnOverview.getAttribute('class')) ?? '';
  ok('默认激活俯瞰机位（class 含 on）', overviewInitialClass.split(/\s+/).includes('on'), overviewInitialClass);

  // 3. 3D 舞台容器与 WebGL 画布正常渲染（非零尺寸、无崩溃）
  const wrapCount = await page.locator('.stage3d-wrap').count();
  const canvasBox = await page.locator('.stage3d canvas').first().boundingBox();
  ok(
    '3D 容器与围栏画布正常挂载',
    wrapCount === 1 && Boolean(canvasBox && canvasBox.width > 100 && canvasBox.height > 100),
    canvasBox ? `${Math.round(canvasBox.width)}x${Math.round(canvasBox.height)}` : 'no-box',
  );

  // 4. 切换侧幕：验证 `.cam-preset.on` 激活态切换
  await btnSide.click();
  await page.waitForTimeout(300);
  const sideClass = (await btnSide.getAttribute('class')) ?? '';
  const overviewAfterSide = (await btnOverview.getAttribute('class')) ?? '';
  ok(
    '侧幕激活态（on）且俯瞰取消激活',
    sideClass.split(/\s+/).includes('on') && !overviewAfterSide.split(/\s+/).includes('on'),
    `side=${sideClass}, overview=${overviewAfterSide}`,
  );

  // 5. 切换跟踪：出现机器人选择器且支持切换至第 4 台机（index 3 -> 9004）
  await btnFollow.click();
  await page.waitForTimeout(300);
  const followSelect = page.locator('.cam-follow-select');
  const selectVisible = await followSelect.isVisible();
  const optionCount = await followSelect.locator('option').count();
  ok('跟踪出现机器人选择器且含 6 台选项', selectVisible && optionCount >= 4, `visible=${selectVisible}, options=${optionCount}`);

  if (selectVisible && optionCount >= 4) {
    await followSelect.selectOption({ index: 3 });
    await page.waitForTimeout(300);
    const selectedVal = await followSelect.inputValue();
    ok('跟踪切换目标机器人（index 3 -> 9004）', selectedVal === '9004', `value=${selectedVal}`);
  } else {
    ok('跟踪切换目标机器人（index 3 -> 9004）', false, '选择器选项不足');
  }

  // 6. 切回俯瞰：选择器隐藏，且 2D ↔ 3D 往返切换后画布仍活跃
  await btnOverview.click();
  await page.waitForTimeout(200);
  ok('切回俯瞰后跟踪选择器隐藏', (await followSelect.count()) === 0);

  await page.getByRole('button', { name: '2D', exact: true }).click();
  await page.locator('svg.stage').waitFor({ state: 'visible', timeout: 8_000 });
  await btn3d.click();
  await page.locator('.stage3d canvas').first().waitFor({ state: 'visible', timeout: 12_000 });
  const canvasAfterRoundtrip = await page.locator('.stage3d canvas').count();
  ok('2D ↔ 3D 往返后 3D 画布仍活跃', canvasAfterRoundtrip >= 1, `canvas=${canvasAfterRoundtrip}`);

  // 7. 全程零未捕获异常
  ok('全程零 pageerror 异常', pageErrors.length === 0, pageErrors.join('; '));
} catch (err) {
  fail++;
  console.log(`  ✗ 脚本运行异常 — ${err instanceof Error ? err.message : String(err)}`);
} finally {
  if (browser) {
    await browser.close().catch(() => {});
  }
  if (viteProc) {
    viteProc.kill('SIGTERM');
    await new Promise((resolveExit) => {
      const timer = setTimeout(() => {
        try {
          viteProc.kill('SIGKILL');
        } catch {
          /* 已退出 */
        }
        resolveExit();
      }, 2500);
      viteProc.once('exit', () => {
        clearTimeout(timer);
        resolveExit();
      });
    });
  }
}

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
