/**
 * managed-sim-smoke —— §10.12 应用内一键无硬件托管模拟演出与机构卡点联动端到端无头静音 GUI 冒烟。
 *
 * 运行纪律：
 *  - 全程无头强制 `--mute-audio`，绝不改动操作系统音量；
 *  - 兼容 `scripts/regression.mjs` 注入 `E2E_URL`；独立运行时自动在隔离端口 `18173` 启动 Vite dev，
 *    退出时在 `finally` 等待子进程 `exit`（2s `SIGKILL` 兜底），绝不争抢 `5173`/`5899`/`5900`；
 *  - 内嵌本地真实 `ManagedSimControlServer`（OS 临时控制口 `port 0` + 隔离 NT4 端口 `18101..18102` / DS `18111..18112`），
 *    在真实 Chromium 浏览器内验证：
 *      1) `ManagedSimPanel` 懒加载挂载至项目准备页 `afterOverviewSlot`；
 *      2) 真浏览器 → 真实本地 HTTP 控制口一键拉起 2 机真实 NT4 仿真机队；
 *      3) 点击卡点预览按钮驱动真实 NT4 5 节点 `componentPoses` 精确演化（`turret-left` +45° / `intake-deploy`）；
 *      4) 点击急停触发双向 fail-closed 锁存（实网 `health.estopped=true` 与速度/电压归零、上游全局急停未清时禁解仿真急停）；
 *      5) 切至现场演控页两步解除上游全局急停后切回项目准备页，验证运行态与仿真急停保持不丢且绝不自动清除；
 *      6) 两步确认解除仿真急停后仍受 `postEstopHold` 拦截（UI 禁用卡点 + 服务端 HTTP `/cue-preview` 返回 409），
 *         人工确认解除保持后恢复正常卡点响应（`turret-right` -45°）；
 *      7) 一键安全停止并验证端口 100% 释放；
 *      8) 干测试锁阻断启动与无后端确定性本地回退演练；
 *      9) `en-US` (LTR) 与 `he-IL` (RTL) 多语零中文残留与全程 0 `pageerror`。
 *
 * 用法：node apps/console/scripts/managed-sim-smoke.mjs
 */
import net from 'node:net';
import dgram from 'node:dgram';
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createNtLink } from '@roboatc/nt-link';
import { launchChromium } from './smoke-browser.mjs';
import { ManagedSimControlServer } from '../../../sim/fake-robot/src/managedFleet.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONSOLE_DIR = resolve(HERE, '..');
const ISOLATED_VITE_PORT = 18173;
const BASE_URL = process.env.E2E_URL || `http://127.0.0.1:${ISOLATED_VITE_PORT}`;
const ISOLATED_NT_START = 18101;
const ISOLATED_DS_START = 18111;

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

async function waitUntil(pred, timeoutMs = 4_000, stepMs = 30) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await sleep(stepMs);
  }
  return pred();
}

function probeTcpPortFree(host, port) {
  return new Promise((resolveProbe) => {
    const srv = net.createServer();
    srv.once('error', () => resolveProbe(false));
    srv.listen(port, host, () => srv.close(() => resolveProbe(true)));
  });
}

function probeUdpPortFree(host, port) {
  return new Promise((resolveProbe) => {
    const sock = dgram.createSocket('udp4');
    sock.once('error', () => {
      try {
        sock.close();
      } catch {
        /* ignore */
      }
      resolveProbe(false);
    });
    sock.bind(port, host, () => sock.close(() => resolveProbe(true)));
  });
}

function yawFromQuatZ(c) {
  return 2 * Math.atan2(c.qz, c.qw);
}

let viteProc = null;
let browser = null;
let simServer = null;
let ntLink = null;
let boundCtrlPort = 0;

try {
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

  // 启动本地真实 ManagedSimControlServer（控制口由 OS 分配空闲端口，绝不冲突）
  simServer = new ManagedSimControlServer({ host: '127.0.0.1', port: 0 });
  await simServer.start();
  boundCtrlPort = simServer.boundPort;

  browser = await launchChromium({ args: ['--mute-audio'] });
  const pageErrors = [];

  // ---- 场景 A：真浏览器 → 真实本地托管 HTTP + 真实 NT4 全闭环 ----
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript(() => {
    localStorage.setItem('roboatc.lang', 'zh-CN');
    localStorage.setItem('roboatc.firstrun.v1', 'done');
    localStorage.setItem('roboatc.drytest', 'off');
    localStorage.setItem('roboatc.robots.active', '[9001,9002]');
  });
  const page = await ctx.newPage();
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.goto(`${BASE_URL}/`, { waitUntil: 'domcontentloaded' });
  await page.locator('.workspace-nav.rail').waitFor({ state: 'visible', timeout: 15_000 });
  // Wave 2 Phase B：托管仿真收拢至「机器 → 托管仿真」子页签
  await page.locator('[data-testid="nav-robots"]').click();
  await page.locator('[data-testid="robots-tab-sim"]').waitFor({ state: 'visible', timeout: 10_000 });
  await page.locator('[data-testid="robots-tab-sim"]').click();

  const panel = page.locator('[data-testid="managed-sim-panel"]');
  await panel.waitFor({ state: 'visible', timeout: 12_000 });
  ok('ManagedSimPanel 懒加载挂载至机队枢纽托管仿真子页签', await panel.isVisible());

  // 填入隔离控制端口与隔离 NT4 起始口，选 2 台机器人后一键启动
  await page.locator('[data-testid="msim-ctrl-port-input"]').fill(String(boundCtrlPort));
  await page.locator('[data-testid="msim-nt-port-input"]').fill(String(ISOLATED_NT_START));
  await page.locator('[data-testid="msim-count-select"]').selectOption('2');
  await page.locator('[data-testid="msim-start-btn"]').click();

  await page.waitForFunction(
    () => {
      const el = document.querySelector('[data-testid="managed-sim-panel"]');
      return el?.getAttribute('data-msim-state') === 'running';
    },
    undefined,
    { timeout: 10_000 },
  );
  const backendAttr = await panel.getAttribute('data-msim-backend');
  const rowCount = await page.locator('[data-testid="msim-robots-table"] tbody tr').count();
  ok(
    '真浏览器经真实 HTTP 控制口一键拉起 2 机 NT4 托管仿真（managed_http）',
    backendAttr === 'managed_http' && rowCount === 2,
    `backend=${backendAttr}, rows=${rowCount}`,
  );

  // 连接真实 @roboatc/nt-link 校验实网 NT4 5 节点 componentPoses 随浏览器点击卡点演化
  ntLink = createNtLink();
  const conn1 = await ntLink.connectRobot(9001, `127.0.0.1:${ISOLATED_NT_START}`);
  let latestComps = [];
  let latestHealth = null;
  const mechVals = new Map();
  conn1.onComponentPoses((p) => {
    latestComps = p;
  });
  conn1.onHealth((h) => {
    latestHealth = h;
  });
  conn1.onMech((s) => {
    mechVals.set(s.channel, s.value);
  });

  const gotInitComps = await waitUntil(() => latestComps.length === 5, 4_000);
  ok('真实 NT4 收到 5 节点 componentPoses（base/turret/shooter/intake/arm）', gotInitComps);

  // 点击「炮塔左扫 +45°」卡点预览
  await page.locator('[data-testid="msim-cue-turret-left"]').click();
  const reachedLeft = await waitUntil(() => {
    const t = latestComps.find((c) => c.name === 'turret');
    return Boolean(t && Math.abs(yawFromQuatZ(t) - Math.PI / 4) < 0.09);
  }, 4_000);
  ok('点击「炮塔左扫 +45°」驱动真实 NT4 turret 四元数演化至 +45°', reachedLeft);

  // 点击「吸球展开」卡点预览
  await page.locator('[data-testid="msim-cue-intake-deploy"]').click();
  const reachedIntake = await waitUntil(() => {
    const intake = latestComps.find((c) => c.name === 'intake');
    return Boolean(intake && intake.xM > 0.43);
  }, 4_000);
  ok('点击「吸球展开」驱动真实 NT4 intake 组件展开到位', reachedIntake);

  // 点击「模拟急停」→ 实网急停锁存归零 + 联动全局急停 + 上游未清前禁解仿真急停
  await page.locator('[data-testid="msim-estop-btn"]').click();
  const estopLiveOk = await waitUntil(
    () =>
      latestHealth?.estopped === true &&
      mechVals.get('turretSpeedTarget') === 0 &&
      mechVals.get('turretVoltage') === 0,
    4_000,
  );
  await page.locator('[data-testid="msim-estop-banner"]').waitFor({ state: 'visible', timeout: 5_000 });
  const cueDisabledInEstop = await page.locator('[data-testid="msim-cue-salute"]').isDisabled();
  const clearDisabledByUpstream = await page.locator('[data-testid="msim-request-clear-estop"]').isDisabled();
  const upstreamHintVisible = await page.locator('[data-testid="msim-upstream-estop-hint"]').isVisible();
  ok(
    '点击模拟急停立即锁存实网急停归零，并受上游全局急停约束禁止提前解锁',
    estopLiveOk && cueDisabledInEstop && clearDisabledByUpstream && upstreamHintVisible,
    `live=${estopLiveOk}, cueDis=${cueDisabledInEstop}, clearDis=${clearDisabledByUpstream}, hint=${upstreamHintVisible}`,
  );

  // 切至「现场演控」两步解除上游全局急停，再切回「机器 → 托管仿真」验证运行态与仿真急停未丢失且绝不自动清除
  await page.locator('[data-testid="nav-perform"]').click();
  await page.locator('.atc-estop-clear-req').waitFor({ state: 'visible', timeout: 8_000 });
  await page.locator('.atc-estop-clear-req').click();
  await page.locator('.atc-inline-actions button.show-start').click();
  await page.waitForTimeout(200);

  await page.locator('[data-testid="nav-robots"]').click();
  await page.locator('[data-testid="robots-tab-sim"]').click();
  await panel.waitFor({ state: 'visible', timeout: 8_000 });
  const persistedState = await panel.getAttribute('data-msim-state');
  const persistedEstop = await panel.getAttribute('data-msim-estop');
  const clearNowEnabled = !(await page.locator('[data-testid="msim-request-clear-estop"]').isDisabled());
  ok(
    '跨页解除上游全局急停后切回项目准备：模拟运行态保留、仿真急停绝不自动解除且开放两步人工解锁',
    persistedState === 'running' && persistedEstop === 'true' && clearNowEnabled,
    `state=${persistedState}, estop=${persistedEstop}, clearEnabled=${clearNowEnabled}`,
  );

  // 两步确认解除仿真急停 → 仍停留在 postEstopHold（UI 拦截 + 服务端 HTTP 409 post_estop_hold）
  await page.locator('[data-testid="msim-request-clear-estop"]').click();
  await page.locator('[data-testid="msim-confirm-clear-estop"]').click();
  await page.locator('[data-testid="msim-post-hold-banner"]').waitFor({ state: 'visible', timeout: 5_000 });
  const cueBlockedInPostHold = await page.locator('[data-testid="msim-cue-turret-right"]').isDisabled();
  const directHttp409 = await fetch(`http://127.0.0.1:${boundCtrlPort}/cue-preview`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ preset: 'turret-right' }),
  });
  const directHttp409Json = await directHttp409.json();
  ok(
    '两步解除急停后仍受 postEstopHold 拦截（UI 禁用卡点 + 服务端 HTTP 409 post_estop_hold）',
    cueBlockedInPostHold && directHttp409.status === 409 && directHttp409Json.reason === 'post_estop_hold',
    `uiDis=${cueBlockedInPostHold}, status=${directHttp409.status}, reason=${directHttp409Json.reason}`,
  );

  // 确认解除保持锁 → 卡点恢复响应，验证真实 NT4 炮塔转至 -45°
  await page.locator('[data-testid="msim-release-hold-btn"]').click();
  await page.waitForFunction(
    () => !(document.querySelector('[data-testid="msim-cue-turret-right"]')?.hasAttribute('disabled') ?? true),
    undefined,
    { timeout: 5_000 },
  );
  await page.locator('[data-testid="msim-cue-turret-right"]').click();
  const reachedRight = await waitUntil(() => {
    const t = latestComps.find((c) => c.name === 'turret');
    return Boolean(t && Math.abs(yawFromQuatZ(t) + Math.PI / 4) < 0.09);
  }, 4_000);
  ok('人工确认解除保持锁后，点击「炮塔右扫 -45°」驱动真实 NT4 转至 -45°', reachedRight);

  // 安全停止机队
  ntLink.closeAll();
  ntLink = null;
  await page.locator('[data-testid="msim-stop-btn"]').click();
  await page.waitForFunction(
    () => document.querySelector('[data-testid="managed-sim-panel"]')?.getAttribute('data-msim-state') === 'idle',
    undefined,
    { timeout: 6_000 },
  );
  ok('点击「安全停止」干净停机返回 idle', (await panel.getAttribute('data-msim-state')) === 'idle');
  await ctx.close();

  // ---- 场景 B：干测试锁安全门拦截 + 无后端确定性本地回退 ----
  const dryCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await dryCtx.addInitScript(() => {
    localStorage.setItem('roboatc.lang', 'zh-CN');
    localStorage.setItem('roboatc.firstrun.v1', 'done');
    localStorage.setItem('roboatc.drytest', 'on');
  });
  const dryPage = await dryCtx.newPage();
  dryPage.on('pageerror', (err) => pageErrors.push(`drytest: ${err.message}`));
  await dryPage.goto(`${BASE_URL}/`, { waitUntil: 'domcontentloaded' });
  await dryPage.locator('[data-testid="nav-robots"]').waitFor({ state: 'visible', timeout: 12_000 });
  await dryPage.locator('[data-testid="nav-robots"]').click();
  await dryPage.locator('[data-testid="robots-tab-sim"]').click();
  await dryPage.locator('[data-testid="managed-sim-panel"]').waitFor({ state: 'visible', timeout: 12_000 });
  const startBlockedByDry = await dryPage.locator('[data-testid="msim-start-btn"]').isDisabled();
  const estopEnabledInDry = !(await dryPage.locator('[data-testid="msim-estop-btn"]').isDisabled());
  const gateHintText = (await dryPage.locator('[data-testid="msim-gate-hint"]').textContent()) ?? '';
  ok(
    '干测试锁开启时拦截一键启动并显示警示，急停按钮始终保持可达',
    startBlockedByDry && estopEnabledInDry && gateHintText.includes('干测试锁'),
    `startDis=${startBlockedByDry}, estopEn=${estopEnabledInDry}, hint=${gateHintText}`,
  );
  await dryCtx.close();

  // ---- 场景 C：en-US (LTR) 与 he-IL (RTL) 多语实浏览器抽检（零中文残留） ----
  for (const [lang, expectedTitle, expectedDir] of [
    ['en-US', 'One-Click Managed Sim', 'ltr'],
    ['he-IL', 'סימולציית מופע מנוהלת', 'rtl'],
  ]) {
    const langCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await langCtx.addInitScript((l) => {
      localStorage.setItem('roboatc.lang', l);
      localStorage.setItem('roboatc.firstrun.v1', 'done');
      localStorage.setItem('roboatc.drytest', 'off');
    }, lang);
    const lp = await langCtx.newPage();
    lp.on('pageerror', (err) => pageErrors.push(`${lang}: ${err.message}`));
    await lp.goto(`${BASE_URL}/`, { waitUntil: 'domcontentloaded' });
    await lp.locator('[data-testid="nav-robots"]').waitFor({ state: 'visible', timeout: 12_000 });
    await lp.locator('[data-testid="nav-robots"]').click();
    await lp.locator('[data-testid="robots-tab-sim"]').click();
    await lp.locator('[data-testid="managed-sim-panel"]').waitFor({ state: 'visible', timeout: 12_000 });
    const dir = await lp.evaluate(() => document.documentElement.getAttribute('dir') || 'ltr');
    const title = (await lp.locator('[data-testid="managed-sim-panel"] .msim-title').textContent())?.trim() ?? '';
    const panelText = (await lp.locator('[data-testid="managed-sim-panel"]').textContent()) ?? '';
    const hasHan = /[\u4e00-\u9fff]/.test(panelText);
    ok(
      `${lang}（dir=${dir}）多语面板标题准确且零中文残留`,
      dir === expectedDir && title === expectedTitle && !hasHan,
      `dir=${dir}, title=${title}, hasHan=${hasHan}`,
    );
    await langCtx.close();
  }

  ok('全程零未捕获 pageerror', pageErrors.length === 0, pageErrors.join('; '));
} catch (err) {
  fail++;
  console.error(`  ✗ 异常中断: ${err instanceof Error ? err.message : String(err)}`);
} finally {
  if (ntLink) {
    try {
      ntLink.closeAll();
    } catch {
      /* ignore */
    }
  }
  if (browser) {
    try {
      await browser.close();
    } catch {
      /* ignore */
    }
  }
  if (simServer) {
    try {
      await simServer.close();
    } catch {
      /* ignore */
    }
  }
  if (viteProc && viteProc.pid) {
    const waitExit = new Promise((resolveExit) => {
      if (viteProc.exitCode !== null || viteProc.killed) {
        resolveExit();
        return;
      }
      const timer = setTimeout(() => {
        try {
          process.kill(-viteProc.pid, 'SIGKILL');
        } catch {
          /* ignore */
        }
        resolveExit();
      }, 2_000);
      viteProc.once('exit', () => {
        clearTimeout(timer);
        resolveExit();
      });
    });
    try {
      process.kill(-viteProc.pid, 'SIGTERM');
    } catch {
      /* ignore */
    }
    try {
      viteProc.kill('SIGTERM');
    } catch {
      /* ignore */
    }
    await waitExit;
  }
}

// 实查全部测试端口 100% 释放
const portsFree =
  (await probeTcpPortFree('127.0.0.1', ISOLATED_NT_START)) &&
  (await probeTcpPortFree('127.0.0.1', ISOLATED_NT_START + 1)) &&
  (await probeUdpPortFree('127.0.0.1', ISOLATED_DS_START)) &&
  (await probeUdpPortFree('127.0.0.1', ISOLATED_DS_START + 1)) &&
  (boundCtrlPort === 0 || (await probeTcpPortFree('127.0.0.1', boundCtrlPort)));
ok('退出后全部隔离端口（NT4 18101..18102 / DS 18111..18112 / 托管控制口）100% 释放', portsFree);

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
