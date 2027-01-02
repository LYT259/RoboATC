/**
 * e2e-four-modules-smoke —— 四模块端到端跨进程 Playwright 联调回归（PR #6/#7/#8/#10 闭环）。
 *
 * 独立拉起隔离端口的真实后端进程（不与默认 9001~9009 / 5899 / 5900 冲突）：
 *  - sim/fake-robot --count 2 --base-team 9021 --scenario combined --seed 42（NT4 15821/15822，DS 15121/15122）
 *  - multi-ds --count 2 --base-team 9021 --control-port 15899 --lan-host 127.0.0.1 --lan-port 15900 --lan-token e2e-stage4-token --enable-single-stop
 *  - 若未传入 E2E_URL，则自动起隔离 Vite dev server（15173）
 *
 * 实测覆盖：
 *  1. @roboatc/field-model 全车身 OBB 判定与 generatePerimeterPaths（合法四区巡边 + 重叠非法四区 fail-closed 拦截）
 *  2. 主控（5899）+ 导演组（5900）+ 后台（5900）三真实浏览器窗口跨进程同步演出进度、四区与在线终端名录
 *  3. 演控主循环（DispatchController + adapters.ts）与 fake-robot --scenario combined 经真实 NT4 闭环：
 *     YOLO 改线预警 → 无输入双车稳停（waiting_both_stopped）→ 按键指定 9021 先行 → 冲突解除 9022 自动续行
 *     → 9021 吸球失败（intake_stalled）→ 取消吸球换任务恢复
 *  4. 导演组只读窗口经 5900 发送 lan.estop.trigger（scope:'all'）一键急停全队 → 主控与后台同步锁存 →
 *     二次点击急停绝不复位 → 只读端无解除入口 → 主控两步确认解除回到 disabled 且绝不自动续行
 *  5. 切回 mock 离线演示模式依然正常工作（无回归）
 *
 * 全程静音（--mute-audio + headless），不修改系统音量，退出自动清理全部子进程。
 * 运行：node scripts/e2e-four-modules-smoke.mjs
 */
import { spawn, spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChromium, passPerimeterGate } from './smoke-browser.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONSOLE_DIR = resolve(HERE, '..');
const REPO_ROOT = resolve(CONSOLE_DIR, '..', '..');

const TEAM_A = 9021;
const TEAM_B = 9022;
const DS_CONTROL_PORT = 15899;
const LAN_PORT = 15900;
const LAN_TOKEN = 'e2e-stage4-token';
const VITE_PORT = 15173;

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

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitUntil(fn, timeoutMs, intervalMs = 150) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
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
  }, timeoutMs, 300);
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
    try {
      s.child.kill('SIGTERM');
    } catch {
      /* already exited */
    }
  }
  await sleep(350);
  for (const s of spawned) {
    if (s.child.exitCode === null) {
      try {
        s.child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    }
  }
}

let browser = null;

try {
  // 1) 启动隔离 fake-robot (--scenario combined) 与 multi-ds (5899->15899, 5900->15900)
  spawnBg(
    process.execPath,
    ['--experimental-strip-types', 'sim/fake-robot/src/main.ts', '--count', '2', '--base-team', String(TEAM_A), '--scenario', 'combined', '--seed', '42'],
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
      '--enable-single-stop',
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
  ok('隔离后端与前端进程就绪（fake-robot + multi-ds 15899/15900 + Vite）', Boolean(hubReady && lanReady && uiReady), `hub=${hubReady} lan=${lanReady} ui=${uiReady}`);
  if (!hubReady || !lanReady || !uiReady) {
    for (const s of spawned) console.log(`[log ${s.cmd}]\n${s.getLogs()}`);
    throw new Error('后端或前端启动失败');
  }

  browser = await launchChromium({ args: ['--mute-audio'] });

  // ---- 窗口 1：主控（Master，连 15899 + 真实 NT4 live 模式）----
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
  const masterErrors = [];
  masterPage.on('pageerror', (e) => masterErrors.push(e.message));
  await masterPage.goto(
    `${baseUrl}/?view=perform&performView=radar&lanRole=master&dataSource=live&dsPort=${DS_CONTROL_PORT}`,
  );
  await masterPage.locator('.atc-dispatch-shell').waitFor({ timeout: 15000 });

  // 检验 1：field-model 默认四区与 generatePerimeterPaths 巡边预览（0 校验错 + 合法巡边环）
  const perimPoints = await masterPage.locator('.atc-perimeter-preview').getAttribute('points');
  const perimCount = perimPoints ? perimPoints.trim().split(/\s+/).length : 0;
  ok('field-model generatePerimeterPaths 生成有效巡边闭环', perimCount >= 5, `points=${perimCount}`);
  ok('默认舞台四区无校验或巡边错误', (await masterPage.locator('.atc-perim-error').count()) === 0);

  // 打开四区编辑器并检验重叠非法 JSON 触发 fail-closed
  await masterPage.getByRole('button', { name: '编辑四区' }).click();
  await masterPage.locator('.atc-zone-editor').waitFor();
  ok('四区编辑器显示协议与几何校验通过', (await masterPage.locator('.atc-zone-editor .atc-pill.ok').count()) === 1);
  // 故意拖出覆盖性能区的矩形 → validateStageZones 应实时报错且巡边 fail-closed 消失
  await masterPage.getByRole('button', { name: '画矩形' }).click();
  const svgBox = await masterPage.locator('svg.radar-stage').boundingBox();
  if (svgBox) {
    await masterPage.mouse.move(svgBox.x + svgBox.width * 0.4, svgBox.y + svgBox.height * 0.4);
    await masterPage.mouse.down();
    await masterPage.mouse.move(svgBox.x + svgBox.width * 0.6, svgBox.y + svgBox.height * 0.6, { steps: 6 });
    await masterPage.mouse.up();
    await sleep(250);
  }
  const hasOverlapErr = (await masterPage.locator('.atc-zone-editor .atc-pill.bad').count()) === 1;
  const perimBlocked = (await masterPage.locator('.atc-perim-error').count()) === 1;
  ok('重叠非法四区被 field-model validateStageZones 与巡边 fail-closed 拦截', hasOverlapErr && perimBlocked, `err=${hasOverlapErr} perimBlocked=${perimBlocked}`);
  // 恢复默认合法四区
  await masterPage.getByRole('button', { name: '恢复默认四区' }).click();
  await sleep(250);
  ok('恢复默认四区后校验与巡边重新通过', (await masterPage.locator('.atc-perim-error').count()) === 0 && (await masterPage.locator('.atc-perimeter-preview').count()) === 1);
  await masterPage.getByRole('button', { name: '完成四区编辑' }).click();

  // ---- 窗口 2：导演组只读机位（经真实 5900 WebSocket 连入）----
  const dirCtx = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'dark' });
  await dirCtx.addInitScript(() => {
    localStorage.setItem('roboatc.lang', 'zh-CN');
    localStorage.setItem('roboatc.firstrun.v1', 'done');
  });
  const dirPage = await dirCtx.newPage();
  await dirPage.goto(
    `${baseUrl}/?view=perform&performView=radar&lanRole=director&lanUrl=${encodeURIComponent(`ws://127.0.0.1:${LAN_PORT}`)}&lanToken=${encodeURIComponent(LAN_TOKEN)}&lanAutoConnect=1&terminalId=director-e2e&terminalName=Director-E2E`,
  );
  await dirPage.locator('.atc-dispatch-shell[data-role="director"]').waitFor({ timeout: 15000 });

  // ---- 窗口 3：后台只读机位（经真实 5900 WebSocket 连入）----
  const backCtx = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'dark' });
  await backCtx.addInitScript(() => {
    localStorage.setItem('roboatc.lang', 'zh-CN');
    localStorage.setItem('roboatc.firstrun.v1', 'done');
  });
  const backPage = await backCtx.newPage();
  await backPage.goto(
    `${baseUrl}/?view=perform&performView=radar&lanRole=backstage&lanUrl=${encodeURIComponent(`ws://127.0.0.1:${LAN_PORT}`)}&lanToken=${encodeURIComponent(LAN_TOKEN)}&lanAutoConnect=1&terminalId=backstage-e2e&terminalName=Backstage-E2E`,
  );
  await backPage.locator('.atc-dispatch-shell[data-role="backstage"]').waitFor({ timeout: 15000 });

  const dirConnected = await waitUntil(async () => {
    const txt = (await dirPage.locator('.atc-lan-bar').textContent()) ?? '';
    return txt.includes('5900 已连接');
  }, 8000);
  const backConnected = await waitUntil(async () => {
    const txt = (await backPage.locator('.atc-lan-bar').textContent()) ?? '';
    return txt.includes('5900 已连接');
  }, 8000);
  ok('导演组与后台窗口真实接入 5900 lan-monitor（lan.hello + lan.heartbeat）', Boolean(dirConnected && backConnected), `dir=${dirConnected} back=${backConnected}`);

  // 核实三端终端名录跨窗口同步（Director-E2E & Backstage-E2E 出现在所有终端名录）
  const terminalsSynced = await waitUntil(async () => {
    const txt = (await dirPage.locator('.atc-terminal-list').textContent()) ?? '';
    return txt.includes('Director-E2E') && txt.includes('Backstage-E2E');
  }, 6000);
  ok('5900 多机位实时同步在线终端名录', Boolean(terminalsSynced));

  // ---- 检验 3：主控连接真实 NT4 机器人并跑通 combined 完整调度闭环（9021/9022 为隔离仿真号段，先显式切本机仿真） ----
  await masterPage.locator('.workspace-nav .rail-btn', { hasText: '机器' }).click();
  const switchSimBtn = masterPage.locator('[data-testid="rm-switch-all-sim"]');
  if ((await switchSimBtn.count()) >= 1) {
    await switchSimBtn.click();
  }
  await masterPage.locator('.rm-connect-all').click();
  const robotsLive = await waitUntil(async () => (await masterPage.locator('.robot-card[data-live="true"]').count()) >= 2, 10000);
  ok('主控经真实 NT4 连上 2 台 fake-robot（9021 / 9022）', Boolean(robotsLive));

  await masterPage.locator('.workspace-nav .rail-btn', { hasText: '现场演控' }).click();
  await masterPage.locator('.atc-dispatch-shell').waitFor();

  // 先经真实 UI 跑通 Stage 2 动态巡边自检闭环以解锁 Preflight 开演门禁，再启动真实演出
  await passPerimeterGate(masterPage);
  await masterPage.getByRole('button', { name: '启动演出' }).click();

  // 同步核实导演组 5900 窗口收到主控发布过来的 live 进度（running）
  const dirSeesRunning = await waitUntil(async () => {
    const hud = (await dirPage.locator('.atc-hud-state').textContent()) ?? '';
    return hud.includes('RUNNING');
  }, 6000);
  ok('导演组 5900 窗口实时同步主控演出运行态（lan.snapshot）', Boolean(dirSeesRunning));

  // 等待 YOLO 改线触发冲突预警，并在无按键输入下双车渐减至稳停等待（waiting_both_stopped）
  const sawYoloVisionAndHold = await waitUntil(async () => {
    const hasVisionRoute = (await masterPage.locator('.atc-route-vision').count()) >= 1;
    const deckText = (await masterPage.locator('.atc-deck').textContent()) ?? '';
    return hasVisionRoute && deckText.includes('双车已停稳等待');
  }, 14000, 150);
  ok('真实 NT4 闭环：YOLO 视觉改线预警 → 无按键输入双车稳停等待', Boolean(sawYoloVisionAndHold));

  // 同时核实导演组 5900 窗口也同步看到了冲突预警标牌
  const dirSeesConflict = await waitUntil(async () => (await dirPage.locator('.atc-conflict-marker').count()) >= 1, 3000);
  ok('导演组 5900 窗口实时同步显示冲突 ETA 标牌', Boolean(dirSeesConflict));

  // 按键板指定 R21（9021）先行 → 验证冲突解除且 R22（9022）自动续行
  await masterPage.getByRole('button', { name: '指定 R21 先行' }).click();
  const conflictClearedAndResumed = await waitUntil(async () => {
    const noConflict = (await masterPage.locator('.atc-conflict-card').count()) === 0;
    const masterDeck = (await masterPage.locator('.atc-deck').textContent()) ?? '';
    return noConflict && masterDeck.includes('当前无待裁决冲突');
  }, 14000, 150);
  const deckDiagAfterPri = conflictClearedAndResumed ? '' : ((await masterPage.locator('.atc-deck').textContent()) ?? '').slice(0, 180);
  ok('真实 NT4 闭环：指定 R21 先行 → 先行通过冲突解除、R22 自动续行', Boolean(conflictClearedAndResumed), deckDiagAfterPri);

  // 等待 9021 抵达球位并触发确定性吸球失败（intake_failed_no_game_piece）→ 操作员取消吸球并切换任务
  const sawIntakeFault = await waitUntil(async () => {
    const dirFleet = (await dirPage.locator('.atc-fleet-table').textContent().catch(() => '')) ?? '';
    return dirFleet.includes('intake_failed_no_game_piece');
  }, 14000, 150);
  const fleetDiagIntake = sawIntakeFault ? '' : ((await dirPage.locator('.atc-fleet-table').textContent().catch(() => '')) ?? '').slice(0, 200);
  ok('真实 NT4 闭环：9021 吸球失败异常实时上报到雷达与按键板', Boolean(sawIntakeFault), fleetDiagIntake);

  // 选中 R21 并点“取消 R21 吸球并切任务”
  await masterPage.locator('.atc-robot-key', { hasText: 'R21' }).click();
  await masterPage.locator('.atc-key-task').click();
  const taskSwitched = await waitUntil(async () => {
    const ackText = (await masterPage.locator('.atc-deck .atc-pill').first().textContent()) ?? '';
    const dirFleet = (await dirPage.locator('.atc-fleet-table').textContent().catch(() => '')) ?? '';
    return ackText.includes('ACK') && !dirFleet.includes('intake_failed_no_game_piece') && dirFleet.includes('Alternate Cue');
  }, 8000, 150);
  const switchDiag = taskSwitched ? '' : `ack=${await masterPage.locator('.atc-deck .atc-pill').first().textContent().catch(() => '')} fleet=${((await dirPage.locator('.atc-fleet-table').textContent().catch(() => '')) ?? '').slice(0, 160)}`;
  ok('真实 NT4 闭环：取消吸球并切换备选任务，异常清除且 ACK 通过', Boolean(taskSwitched), switchDiag);

  // ---- 检验 4：导演组只读窗口经 5900 一键全场急停（独立于单机选中）+ 二次按不复位 + 主控两步确认解除 ----
  await dirPage.locator('.atc-global-estop-btn').click();
  const allThreeLatched = await waitUntil(async () => {
    const m = await masterPage.locator('.atc-global-estop-btn').getAttribute('data-latched');
    const d = await dirPage.locator('.atc-global-estop-btn').getAttribute('data-latched');
    const b = await backPage.locator('.atc-global-estop-btn').getAttribute('data-latched');
    return m === 'true' && d === 'true' && b === 'true';
  }, 6000);
  ok('导演组 5900 一键全场急停（lan.estop.trigger）同步锁存主控/导演/后台三端', Boolean(allThreeLatched));

  // 二次点击急停绝不复位，计数递增
  await dirPage.locator('.atc-global-estop-btn').click();
  await sleep(300);
  const stillLatchedCount2 = await waitUntil(async () => {
    const txt = (await dirPage.locator('.atc-estop-audit').textContent()) ?? '';
    return txt.includes('累计 2 次');
  }, 4000);
  ok('重复点击 5900 全场急停绝不复位且审计计数递增', Boolean(stillLatchedCount2));
  ok('只读导演组无解除急停按钮', (await dirPage.locator('.atc-estop-clear-req').count()) === 0);

  // 主控两步确认解除急停 → 三端解除锁存且回到 disabled（绝不自动恢复运行）
  await masterPage.locator('.atc-estop-clear-req').click();
  await masterPage.getByRole('button', { name: /确认解除急停/ }).click();
  const allThreeCleared = await waitUntil(async () => {
    const m = await masterPage.locator('.atc-global-estop-btn').getAttribute('data-latched');
    const d = await dirPage.locator('.atc-global-estop-btn').getAttribute('data-latched');
    const b = await backPage.locator('.atc-global-estop-btn').getAttribute('data-latched');
    return m === 'false' && d === 'false' && b === 'false';
  }, 6000);
  ok('主控两步确认解除全场急停同步清锁三端', Boolean(allThreeCleared));
  const masterHudAfterClear = (await masterPage.locator('.atc-hud-state').textContent()) ?? '';
  ok('解除急停后保持停机/未使能态，绝不自动续行', !masterHudAfterClear.includes('RUNNING'), masterHudAfterClear);

  // ---- 检验 5：保留 mock 离线演示模式无回归 ----
  await masterPage.getByRole('button', { name: '本地模拟' }).click();
  await sleep(250);
  await masterPage.getByRole('button', { name: '模拟 YOLO 捡球冲突' }).click();
  const mockConflictOk = await waitUntil(async () => (await masterPage.locator('.atc-conflict-card').count()) >= 1, 4000);
  ok('mock 本地演示模式完整保留（YOLO 冲突场景可触发）', Boolean(mockConflictOk));
  ok('全流程零未捕获前端 pageerror', masterErrors.length === 0, masterErrors.join('; '));

  await masterCtx.close();
  await dirCtx.close();
  await backCtx.close();
} finally {
  if (browser) await browser.close().catch(() => {});
  await cleanup();
}

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
