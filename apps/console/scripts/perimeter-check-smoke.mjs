/**
 * perimeter-check-smoke —— Stage 2 动态巡边自检闭环 + Preflight 开演门禁 + 5900 同步无头静音回归。
 *
 * 独立隔离端口（不与默认 5899/5900/9001~9009/15899 冲突）：
 *  - sim/fake-robot --count 2 --base-team 9031（NT4 15831/15832，DS 15131/15132）
 *  - multi-ds --count 2 --base-team 9031 --control-port 16899 --lan-host 127.0.0.1 --lan-port 16900 --lan-token perim-stage2-token
 *  - 若未传 E2E_URL，则自动起隔离 Vite（16173）
 *
 * 覆盖链路：
 *  1. 未巡边门禁拦截（Preflight 标 ✗、门禁横幅 blocked、启动演出禁用）
 *  2. 故障注入拦截（开启「注入巡边偏差故障」→ 启动自检 → path_deviation 失败高亮 + 门禁保持拦截 + 5900 同步 failed）
 *  3. 正常跑通全队巡边 → Preflight 绿灯放行（覆盖 100%、门禁 ready、启动演出恢复可点、5900 同步 passed）
 *  4. 巡边进行中触发全场急停 → 即时中止（aborted）+ 解除急停后绝不自动恢复/放行
 *
 * 全程静音（--mute-audio + headless），绝不改动系统音量，退出释放全部子进程与端口。
 * 运行：node scripts/perimeter-check-smoke.mjs
 */
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChromium } from './smoke-browser.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONSOLE_DIR = resolve(HERE, '..');
const REPO_ROOT = resolve(CONSOLE_DIR, '..', '..');

const TEAM_A = 9031;
const TEAM_B = 9032;
const DS_CONTROL_PORT = 16899;
const LAN_PORT = 16900;
const LAN_TOKEN = 'perim-stage2-token';
const VITE_PORT = 16173;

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

async function waitUntil(fn, timeoutMs, intervalMs = 120) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {
      /* retry */
    }
    await sleep(intervalMs);
  }
  return false;
}

async function waitHttp200(url, timeoutMs = 25000) {
  return waitUntil(async () => {
    try {
      const res = await fetch(url);
      return res.status === 200;
    } catch {
      return false;
    }
  }, timeoutMs, 250);
}

const spawned = [];
function spawnBg(cmd, args, cwd) {
  const child = spawn(cmd, args, {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env },
  });
  let logs = '';
  child.stdout?.on('data', (d) => { logs = (logs + String(d)).slice(-4000); });
  child.stderr?.on('data', (d) => { logs = (logs + String(d)).slice(-4000); });
  spawned.push({ child, cmd: `${cmd} ${args.join(' ')}`, getLogs: () => logs });
  return child;
}

async function cleanup() {
  for (const s of spawned) {
    try { s.child.kill('SIGTERM'); } catch { /* exited */ }
  }
  await sleep(350);
  for (const s of spawned) {
    if (s.child.exitCode === null) {
      try { s.child.kill('SIGKILL'); } catch { /* ignore */ }
    }
  }
}

let browser = null;

try {
  spawnBg(
    process.execPath,
    ['--experimental-strip-types', 'sim/fake-robot/src/main.ts', '--count', '2', '--base-team', String(TEAM_A)],
    REPO_ROOT,
  );
  spawnBg(
    process.execPath,
    [
      '--experimental-strip-types',
      'packages/multi-ds/src/main.ts',
      '--count', '2',
      '--base-team', String(TEAM_A),
      '--control-port', String(DS_CONTROL_PORT),
      '--lan-host', '127.0.0.1',
      '--lan-port', String(LAN_PORT),
      '--lan-token', LAN_TOKEN,
    ],
    REPO_ROOT,
  );

  let baseUrl = process.env.E2E_URL || '';
  if (!baseUrl) {
    spawnBg('npx', ['vite', '--host', '127.0.0.1', '--port', String(VITE_PORT), '--strictPort'], CONSOLE_DIR);
    baseUrl = `http://127.0.0.1:${VITE_PORT}`;
  }

  const hubReady = await waitHttp200(`http://127.0.0.1:${DS_CONTROL_PORT}/health`, 15000);
  const lanReady = await waitHttp200(`http://127.0.0.1:${LAN_PORT}/health`, 15000);
  const uiReady = await waitHttp200(`${baseUrl}/`, 25000);
  ok(
    '隔离后端与前端就绪（fake-robot 9031-9032 + multi-ds 16899/16900 + Vite）',
    Boolean(hubReady && lanReady && uiReady),
    `hub=${hubReady} lan=${lanReady} ui=${uiReady}`,
  );
  if (!hubReady || !lanReady || !uiReady) {
    for (const s of spawned) console.log(`[log ${s.cmd}]\n${s.getLogs()}`);
    throw new Error('启动隔离进程失败');
  }

  browser = await launchChromium({ args: ['--mute-audio'] });

  // 主控窗口
  const masterCtx = await browser.newContext({ viewport: { width: 1360, height: 920 }, colorScheme: 'dark' });
  await masterCtx.addInitScript(([tA, tB]) => {
    localStorage.setItem('roboatc.lang', 'zh-CN');
    localStorage.setItem('roboatc.firstrun.v1', 'done');
    localStorage.setItem('roboatc.drytest', 'off');
    localStorage.setItem('roboatc.ladder', 'P3');
    localStorage.setItem('roboatc.robots.active', JSON.stringify([tA, tB]));
    localStorage.removeItem('roboatc.show.autosave');
    localStorage.removeItem('roboatc.stageZones.v1');
  }, [TEAM_A, TEAM_B]);
  const masterPage = await masterCtx.newPage();
  const pageErrors = [];
  masterPage.on('pageerror', (e) => pageErrors.push(e.message));

  await masterPage.goto(`${baseUrl}/?view=robots&lanRole=master&dataSource=live&dsPort=${DS_CONTROL_PORT}`);
  await masterPage.locator('.rail').waitFor({ timeout: 15000 });

  // 连接 2 台隔离仿真 fake-robot（9031/9032 位于默认仿真号段 9001–9009 之外，先显式切换本机仿真再一键连接）
  const switchSimBtn = masterPage.locator('[data-testid="rm-switch-all-sim"]');
  if ((await switchSimBtn.count()) >= 1) {
    await switchSimBtn.click();
  }
  await masterPage.locator('.rm-connect-all').click();
  const liveOk = await waitUntil(async () => (await masterPage.locator('.robot-card[data-live="true"]').count()) >= 2, 10000);
  ok('主控连上 2 台真实 fake-robot（9031 / 9032）', Boolean(liveOk));

  // 后台 5900 只读窗口（验证 PerimeterVerificationSummary 实时经 5900 lan-monitor 推送）
  const backCtx = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'dark' });
  await backCtx.addInitScript(() => {
    localStorage.setItem('roboatc.lang', 'zh-CN');
    localStorage.setItem('roboatc.firstrun.v1', 'done');
  });
  const backPage = await backCtx.newPage();
  await backPage.goto(
    `${baseUrl}/?view=perform&performView=radar&lanRole=backstage&lanUrl=${encodeURIComponent(`ws://127.0.0.1:${LAN_PORT}`)}&lanToken=${encodeURIComponent(LAN_TOKEN)}&lanAutoConnect=1&terminalId=backstage-perim&terminalName=Backstage-Perim`,
  );
  await backPage.locator('.atc-dispatch-shell[data-role="backstage"]').waitFor({ timeout: 15000 });
  const lanConnected = await waitUntil(async () => {
    const txt = (await backPage.locator('.atc-lan-bar').textContent()) ?? '';
    return txt.includes('5900 已连接');
  }, 8000);
  ok('后台只读机位真实连入 5900 lan-monitor', Boolean(lanConnected));

  // ---- 阶段 1：未巡边门禁拦截 ----
  await masterPage.locator('.workspace-nav .rail-btn', { hasText: '开演检查' }).click();
  await masterPage.locator('.preflight').waitFor();
  await masterPage.locator('.perim-panel').waitFor();
  await sleep(300);

  const perimMarkInit = (await masterPage.locator('.preflight-list li[data-check-id="perimeter"] .pf-mark').textContent())?.trim();
  const gateInit = await masterPage.locator('[data-testid="preflight-gate-banner"]').getAttribute('data-gate');
  const startBtn = masterPage.locator('header button.show-start');
  ok('未巡边时 Preflight 动态巡边项标 ✗', perimMarkInit === '✗', `mark=${perimMarkInit}`);
  ok('未巡边时 Preflight 开演门禁处于 blocked 拦截态', gateInit === 'blocked', `gate=${gateInit}`);
  ok('未巡边时顶栏「启动演出」按钮强制禁用', await startBtn.isDisabled());

  // ---- 阶段 2：启动巡边自检 + 故障注入拦截 ----
  await masterPage.locator('[data-testid="perim-fault-toggle"]').click();
  const faultPressed = await masterPage.locator('[data-testid="perim-fault-toggle"]').getAttribute('aria-pressed');
  ok('排练开关「注入巡边偏差故障」开启', faultPressed === 'true');

  await masterPage.locator('[data-testid="perim-start-btn"]').click();
  const reachedFailed = await waitUntil(async () => {
    const st = await masterPage.locator('.perim-panel').getAttribute('data-perim-state');
    return st === 'failed';
  }, 8000, 100);
  ok('故障注入触发动态巡边立即 fail-closed 拦截（state=failed）', Boolean(reachedFailed));

  const failBoxText = (await masterPage.locator('[data-testid="perim-failure-box"]').textContent()) ?? '';
  ok('拦截报告高亮偏差超差故障码与详情', failBoxText.includes('path_deviation') && failBoxText.includes('偏差超差'), failBoxText.slice(0, 120));
  const gateAfterFail = await masterPage.locator('[data-testid="preflight-gate-banner"]').getAttribute('data-gate');
  ok('故障拦截后 Preflight 门禁保持 blocked 且「启动演出」禁用', gateAfterFail === 'blocked' && (await startBtn.isDisabled()));

  const backSawFailed = await waitUntil(async () => {
    const phase = await backPage.locator('[data-testid="lan-perimeter-summary-card"]').getAttribute('data-perimeter-phase');
    return phase === 'failed';
  }, 6000);
  ok('5900 后台只读窗口实时同步巡边拦截态（phase=failed）', Boolean(backSawFailed));

  // ---- 阶段 3：清除故障 → 正常跑通全队巡边 → Preflight 绿灯放行 ----
  await masterPage.locator('[data-testid="perim-fault-toggle"]').click();
  await masterPage.locator('[data-testid="perim-reset-btn"]').click();
  await masterPage.locator('[data-testid="perim-start-btn"]').click();

  const sawRunning = await waitUntil(async () => {
    const st = await masterPage.locator('.perim-panel').getAttribute('data-perim-state');
    return st === 'running' || st === 'passed';
  }, 4000, 50);
  ok('正常启动巡边自检进入运行态', Boolean(sawRunning));

  const reachedPassed = await waitUntil(async () => {
    const st = await masterPage.locator('.perim-panel').getAttribute('data-perim-state');
    return st === 'passed';
  }, 12000, 120);
  ok('全队正常跑通动态巡边闭环（state=passed）', Boolean(reachedPassed));

  const passedRobots = await masterPage.locator('.perim-robot-row[data-robot-status="passed"]').count();
  ok('全部 2 台机器人单机巡边均 passed', passedRobots === 2, `passed=${passedRobots}`);

  const perimMarkPass = (await masterPage.locator('.preflight-list li[data-check-id="perimeter"] .pf-mark').textContent())?.trim();
  const gateAfterPass = await masterPage.locator('[data-testid="preflight-gate-banner"]').getAttribute('data-gate');
  ok('巡边通过后 Preflight 动态巡边项翻绿 ✓', perimMarkPass === '✓', `mark=${perimMarkPass}`);
  ok('巡边通过后 Preflight 开演门禁绿灯放行（data-gate=ready）', gateAfterPass === 'ready', `gate=${gateAfterPass}`);
  ok('Preflight 绿灯后「启动演出」按钮自动解锁可点', await startBtn.isEnabled());

  const backSawPassed = await waitUntil(async () => {
    const phase = await backPage.locator('[data-testid="lan-perimeter-summary-card"]').getAttribute('data-perimeter-phase');
    const txt = (await backPage.locator('[data-testid="lan-perimeter-summary-card"]').textContent()) ?? '';
    return phase === 'passed' && txt.includes('允许开演');
  }, 6000);
  ok('5900 后台只读窗口实时同步巡边通过快照（phase=passed）', Boolean(backSawPassed));

  // ---- 阶段 4：巡边进行中触发全场急停 → 即时中止且解除后绝不自动放行 ----
  await masterPage.locator('.workspace-nav .rail-btn', { hasText: '现场演控' }).click();
  await masterPage.locator('.atc-dispatch-shell').waitFor();
  await masterPage.locator('.perim-panel [data-testid="perim-reset-btn"]').click();
  await masterPage.locator('.perim-panel [data-testid="perim-start-btn"]').click();

  const runningInRadar = await waitUntil(async () => {
    const st = await masterPage.locator('.perim-panel').getAttribute('data-perim-state');
    return st === 'running';
  }, 4000, 40);
  ok('雷达界面同步启动巡边进入运行态', Boolean(runningInRadar));

  // 按下全场急停 → 立即中止巡边
  await masterPage.locator('header button.global-estop').click();
  const abortedNow = await waitUntil(async () => {
    const st = await masterPage.locator('.perim-panel').getAttribute('data-perim-state');
    return st === 'aborted';
  }, 4000, 50);
  ok('全场急停即时中止巡边自检（state=aborted）', Boolean(abortedNow));

  const abortText = (await masterPage.locator('[data-testid="perim-failure-box"]').textContent()) ?? '';
  ok('中止报告明确记录 global_estop', abortText.includes('global_estop'), abortText.slice(0, 120));

  const backSawAborted = await waitUntil(async () => {
    const phase = await backPage.locator('[data-testid="lan-perimeter-summary-card"]').getAttribute('data-perimeter-phase');
    return phase === 'aborted';
  }, 6000);
  ok('5900 后台窗口同步收到巡边急停中止态（phase=aborted）', Boolean(backSawAborted));

  // 主控两步确认解除急停 → 巡边状态必须保持 aborted，绝不自动续行或解锁开演门禁
  await masterPage.locator('.atc-estop-clear-req').click();
  await masterPage.getByRole('button', { name: /确认解除急停/ }).click();
  await sleep(400);
  const stillAborted = await masterPage.locator('.perim-panel').getAttribute('data-perim-state');
  const stillDisabled = await masterPage.locator('header button.show-start').isDisabled();
  ok('解除急停后巡边保持 aborted 且开演门禁绝不自动解锁', stillAborted === 'aborted' && stillDisabled, `state=${stillAborted} disabled=${stillDisabled}`);

  ok('全流程零未捕获前端 pageerror', pageErrors.length === 0, pageErrors.join('; '));

  await masterCtx.close();
  await backCtx.close();
} finally {
  if (browser) await browser.close().catch(() => {});
  await cleanup();
}

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
