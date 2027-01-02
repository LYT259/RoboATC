/**
 * mech-smoke —— 机构遥测全链与 3D `componentPoses` 联动端到端无头静音 GUI 冒烟（Fixes #55）。
 *
 * 运行纪律：
 *  - 全程无头强制 `--mute-audio`，绝不改动操作系统音量；
 *  - 兼容 `scripts/regression.mjs` 注入 `E2E_URL`；未设 `E2E_URL` 时自动起隔离端口 `18873`
 *    的 Vite dev 服务，退出时在 `finally` 等待子进程 `exit`（2s `SIGKILL` 兜底），绝不争抢 `5173`；
 *  - 下载日志通过 `download.createReadStream()` 纯内存流校验，绝不写死或残留 `/tmp` 文件；
 *  - 全程隔离端口（托管控制口 OS `port 0`、托管 NT4 `18851..18852` / DS `18151..18152`、
 *    直连仿真 NT4 `18861..18862`），退出后实查全部端口 100% 释放。
 *
 * 验证闭环：
 *  场景 A（托管仿真 + 5 节点 `componentPoses` + `Stage3D` 联动）：
 *    1) 在「项目准备」页经 `ManagedSimPanel` 一键拉起 2 机真实 NT4 托管仿真机队；
 *    2) 点击机构卡点预览（`turret-left` +45° / `intake-deploy`），经真实 `@roboatc/nt-link`
 *       验证 5 节点 `componentPoses`（`base/turret/shooter/intake/arm`）与 3 条核心机构遥测通道精确演化；
 *    3) 切至「现场演控」→ `3D` 视图验证 `Stage3DLazy` / `Stage3D` 在挂载 `componentPoses` 时正常渲染且 0 `pageerror`；
 *    4) 返回「项目准备」验证跨页持久化后继续响应 `turret-right` -45° 并安全停机释放端口。
 *  场景 B（直连真实 NT4 机构三通道 → `TopicBrowserPanel` 加图 → `MechanismChart` → 巡边门禁开演录制 → 内存流 JSONL 导出）：
 *    5) 在「机器」页连接 2 台隔离端口真实 NT4 `FakeRobot`（`9001` / `9002`）直至双方在线（`data-live="true"`）；
 *    6) 在「开演检查」→ 诊断详情 → `TopicBrowserPanel` 检索并验证 `mech` 三通道与 `componentPoses` 主题；
 *    7) 将 `9001` 三条机构通道（`turretSpeedTarget` / `turretSpeedActual` / `turretVoltage`）置顶加图至
 *       `MechanismChart`，验证三通道数值图例、3 条 SVG 曲线（`path.mech-line`）、实时数值更新及跨机（`9002`）切换；
 *    8) 经真实动态巡边自检门禁（`passPerimeterGate`）开演录制 → 结束演出 → 切至「演出复盘」导出 JSONL，
 *       纯内存流断言日志含 `type:"mech"` 记录、覆盖全部 3 条通道与双机（`9001`/`9002`），且全程 0 `pageerror`。
 *
 * 用法：node apps/console/scripts/mech-smoke.mjs
 */
import net from 'node:net';
import dgram from 'node:dgram';
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createNtLink } from '@roboatc/nt-link';
import { MECH_CHANNELS, ntTopics } from '@roboatc/show-protocol';
import { launchChromium, passPerimeterGate } from './smoke-browser.mjs';
import { ManagedSimControlServer } from '../../../sim/fake-robot/src/managedFleet.ts';
import { FakeRobot } from '../../../sim/fake-robot/src/robot.ts';
import { buildShowcaseMechCues } from '../../../sim/fake-robot/src/mechCues.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONSOLE_DIR = resolve(HERE, '..');
const ISOLATED_VITE_PORT = 18873;
const BASE_URL = process.env.E2E_URL || `http://127.0.0.1:${ISOLATED_VITE_PORT}`;
const MANAGED_NT_START = 18851;
const MANAGED_DS_START = 18151;
const DIRECT_NT_PORTS = [18861, 18862];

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

async function waitUntil(pred, timeoutMs = 5_000, stepMs = 40) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await sleep(stepMs);
  }
  return pred();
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
let directRobots = [];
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

  browser = await launchChromium({ args: ['--mute-audio'] });
  const pageErrors = [];

  // =========================================================================
  // 场景 A：托管模拟演出 → 真实 NT4 5 节点 componentPoses + 机构遥测 → Stage3D 联动
  // =========================================================================
  simServer = new ManagedSimControlServer({ host: '127.0.0.1', port: 0 });
  await simServer.start();
  boundCtrlPort = simServer.boundPort;

  const ctxA = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctxA.addInitScript(() => {
    localStorage.setItem('roboatc.lang', 'zh-CN');
    localStorage.setItem('roboatc.firstrun.v1', 'done');
    localStorage.setItem('roboatc.drytest', 'off');
    localStorage.setItem('roboatc.robots.active', '[9001,9002]');
  });
  const pageA = await ctxA.newPage();
  pageA.on('pageerror', (err) => pageErrors.push(`sceneA: ${err.message}`));

  await pageA.goto(`${BASE_URL}/`, { waitUntil: 'domcontentloaded' });
  await pageA.locator('.workspace-nav.rail').waitFor({ state: 'visible', timeout: 15_000 });
  // Wave 2 Phase B：托管仿真位于「机器 → 托管仿真」子页签
  await pageA.locator('[data-testid="nav-robots"]').click();
  await pageA.locator('[data-testid="robots-tab-sim"]').click();

  const msimPanel = pageA.locator('[data-testid="managed-sim-panel"]');
  await msimPanel.waitFor({ state: 'visible', timeout: 12_000 });
  await pageA.locator('[data-testid="msim-ctrl-port-input"]').fill(String(boundCtrlPort));
  await pageA.locator('[data-testid="msim-nt-port-input"]').fill(String(MANAGED_NT_START));
  await pageA.locator('[data-testid="msim-count-select"]').selectOption('2');
  await pageA.locator('[data-testid="msim-start-btn"]').click();

  await pageA.waitForFunction(
    () => document.querySelector('[data-testid="managed-sim-panel"]')?.getAttribute('data-msim-state') === 'running',
    undefined,
    { timeout: 10_000 },
  );
  const msimBackend = await msimPanel.getAttribute('data-msim-backend');
  const msimRows = await pageA.locator('[data-testid="msim-robots-table"] tbody tr').count();
  ok(
    '托管仿真经隔离 HTTP 控制口拉起 2 机真实 NT4 机队',
    msimBackend === 'managed_http' && msimRows === 2,
    `backend=${msimBackend}, rows=${msimRows}`,
  );

  // 通过真实 @roboatc/nt-link 订阅 9001 5 节点 componentPoses 与 3 条机构遥测通道
  ntLink = createNtLink();
  const conn9001 = await ntLink.connectRobot(9001, `127.0.0.1:${MANAGED_NT_START}`);
  let latestComps = [];
  const liveMechChans = new Map();
  conn9001.onComponentPoses((poses) => {
    latestComps = poses;
  });
  conn9001.onMech((s) => {
    liveMechChans.set(s.channel, s.value);
  });

  const gotAllCompAndMech = await waitUntil(
    () =>
      latestComps.length === 5 &&
      liveMechChans.has('turretSpeedTarget') &&
      liveMechChans.has('turretSpeedActual') &&
      liveMechChans.has('turretVoltage'),
    5_000,
  );
  ok(
    '真实 NT4 持续发布 5 节点 componentPoses 与三通道机构遥测',
    gotAllCompAndMech,
    `comps=${latestComps.length}, chans=${[...liveMechChans.keys()].join(',')}`,
  );

  // 触发卡点预览：炮塔左扫 +45° + 吸球展开
  await pageA.locator('[data-testid="msim-cue-turret-left"]').click();
  const reachedLeft = await waitUntil(() => {
    const t = latestComps.find((c) => c.name === 'turret');
    return Boolean(t && Math.abs(yawFromQuatZ(t) - Math.PI / 4) < 0.09);
  }, 4_000);
  await pageA.locator('[data-testid="msim-cue-intake-deploy"]').click();
  const reachedIntake = await waitUntil(() => {
    const intake = latestComps.find((c) => c.name === 'intake');
    return Boolean(intake && intake.xM > 0.43);
  }, 4_000);
  ok(
    '卡点预览实时驱动 NT4 componentPoses（turret +45° 与 intake 展开到位）',
    reachedLeft && reachedIntake,
    `turretLeft=${reachedLeft}, intake=${reachedIntake}`,
  );

  // 切至现场演控 3D 视图验证 Stage3DLazy / Stage3D 接收 componentPoses 正常挂载无崩溃
  await pageA.locator('.workspace-nav .rail-btn', { hasText: /现场演控|Perform/ }).click();
  const btn3d = pageA.getByRole('button', { name: '3D', exact: true });
  await btn3d.waitFor({ state: 'visible', timeout: 10_000 });
  await btn3d.click();
  await pageA.locator('.stage3d-wrap').waitFor({ state: 'visible', timeout: 12_000 });
  await pageA.locator('.stage3d canvas').first().waitFor({ state: 'visible', timeout: 12_000 });
  const canvasBox = await pageA.locator('.stage3d canvas').first().boundingBox();
  ok(
    'Stage3D 挂载 componentPoses 后 WebGL 舞台正常渲染',
    Boolean(canvasBox && canvasBox.width > 100 && canvasBox.height > 100),
    canvasBox ? `${Math.round(canvasBox.width)}x${Math.round(canvasBox.height)}` : 'no-box',
  );

  // 切回托管仿真继续响应炮塔右扫 -45° 并安全停止
  await pageA.locator('[data-testid="nav-robots"]').click();
  await pageA.locator('[data-testid="robots-tab-sim"]').click();
  await msimPanel.waitFor({ state: 'visible', timeout: 8_000 });
  await pageA.locator('[data-testid="msim-cue-turret-right"]').click();
  const reachedRight = await waitUntil(() => {
    const t = latestComps.find((c) => c.name === 'turret');
    return Boolean(t && Math.abs(yawFromQuatZ(t) + Math.PI / 4) < 0.09);
  }, 4_000);
  ok('切回项目准备后托管仿真保持联动（turret -45° 到位）', reachedRight);

  ntLink.closeAll();
  ntLink = null;
  await pageA.locator('[data-testid="msim-stop-btn"]').click();
  await pageA.waitForFunction(
    () => document.querySelector('[data-testid="managed-sim-panel"]')?.getAttribute('data-msim-state') === 'idle',
    undefined,
    { timeout: 6_000 },
  );
  await ctxA.close();
  await simServer.close();
  simServer = null;

  // =========================================================================
  // 场景 B：直连真实 NT4 机构三通道 → MechanismChart 三线实时曲线 → 开演录制 → 内存流 JSONL 校验
  // =========================================================================
  const directTeams = [9001, 9002];
  const showcaseCues = buildShowcaseMechCues(directTeams);
  for (let i = 0; i < directTeams.length; i++) {
    const team = directTeams[i];
    const bot = new FakeRobot({
      team,
      host: '127.0.0.1',
      port: DIRECT_NT_PORTS[i],
      freeRun: true,
      mechCues: showcaseCues.filter((c) => !c.robots || c.robots.includes(team)),
    });
    await bot.start();
    directRobots.push(bot);
  }

  const ctxB = await browser.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true });
  await ctxB.addInitScript((ports) => {
    localStorage.setItem('roboatc.lang', 'zh-CN');
    localStorage.setItem('roboatc.firstrun.v1', 'done');
    localStorage.setItem('roboatc.drytest', 'off');
    localStorage.setItem('roboatc.robots.active', '[9001,9002]');
    localStorage.setItem(
      'roboatc.robots.targets',
      JSON.stringify({
        9001: { kind: 'real', host: '127.0.0.1', port: ports[0] },
        9002: { kind: 'real', host: '127.0.0.1', port: ports[1] },
      }),
    );
  }, DIRECT_NT_PORTS);
  const pageB = await ctxB.newPage();
  pageB.on('pageerror', (err) => pageErrors.push(`sceneB: ${err.message}`));

  await pageB.goto(`${BASE_URL}/`, { waitUntil: 'domcontentloaded' });
  await pageB.locator('.workspace-nav.rail').waitFor({ state: 'visible', timeout: 15_000 });

  // 1. 切至「机器」页逐台连接 9001 / 9002（直连隔离端口 NT4 FakeRobot）
  await pageB.locator('.workspace-nav .rail-btn', { hasText: /机器|Robots/ }).click();
  await pageB.locator('.robots-panel .robot-card').first().waitFor({ state: 'visible', timeout: 10_000 });
  const connectBtns = pageB.locator('.robots-panel .card-connect');
  const btnCount = await connectBtns.count();
  for (let i = 0; i < btnCount; i++) {
    await connectBtns.first().click();
    await pageB.waitForTimeout(150);
  }
  await pageB.waitForFunction(
    () => document.querySelectorAll('.robots-panel .robot-card[data-live="true"]').length === 2,
    undefined,
    { timeout: 12_000 },
  );
  ok('双机（9001/9002）直连隔离 NT4 仿真机并实时在线', true);

  // 2. 切至「机器 → 链路与诊断」子页签 → 验证 TopicBrowserPanel 发现 mech 三通道 + componentPoses
  await pageB.locator('[data-testid="robots-tab-diag"]').click();
  await pageB.locator('[data-testid="topic-browser-panel"]').waitFor({ state: 'visible', timeout: 12_000 });
  await pageB.waitForTimeout(1300);

  const searchInput = pageB.locator('[data-testid="tb-search-input"]');
  await searchInput.fill('componentPoses');
  const compTopic9001 = ntTopics.componentPoses(9001);
  const compTopicVisible = await pageB
    .locator(`[data-testid="tb-row-${compTopic9001}"]`)
    .isVisible()
    .catch(() => false);
  ok(`TopicBrowserPanel 实时发现 ${compTopic9001} 主题`, compTopicVisible);

  // 3. 检索 turret 并将 9001 三条机构遥测通道一键置顶加图至 MechanismChart
  await searchInput.fill('turret');
  const mechChannels9001 = MECH_CHANNELS.map((ch) => ntTopics.mech(9001, ch));
  for (const tp of mechChannels9001) {
    const btn = pageB.locator(`[data-testid="tb-chart-btn-${tp}"]`);
    await btn.waitFor({ state: 'visible', timeout: 8_000 });
    await btn.click();
  }

  const pinnedWrap = pageB.locator('[data-testid="tb-pinned-chart"]');
  await pinnedWrap.locator('.mech-card').waitFor({ state: 'visible', timeout: 8_000 });
  await pageB.waitForTimeout(1400);

  const legend1 = (await pinnedWrap.locator('.mech-legend').textContent()) ?? '';
  const hasThreeNumericLegend =
    /turretSpeedTarget\s+-?\d+\.\d+/.test(legend1) &&
    /turretSpeedActual\s+-?\d+\.\d+/.test(legend1) &&
    /turretVoltage\s+-?\d+\.\d+/.test(legend1);
  ok('MechanismChart 图例三通道显示实时数值', hasThreeNumericLegend, legend1);

  const pathCount = await pinnedWrap.locator('.mech-card svg.chart-svg path.mech-line').count();
  ok(`MechanismChart 渲染 3 条机构遥测曲线（实得 ${pathCount} 条）`, pathCount === 3);

  // 等待两拍刷新，确认实时曲线数值持续更新（至少 1 通道变化）
  let legendChanged = false;
  for (let i = 0; i < 6; i++) {
    await pageB.waitForTimeout(700);
    const legend2 = (await pinnedWrap.locator('.mech-legend').textContent()) ?? '';
    if (legend2 !== legend1) {
      legendChanged = true;
      break;
    }
  }
  ok('MechanismChart 机构遥测数值实时更新', legendChanged);

  // 4. 切换加图机器人：取消 9001 电压通道，追加 9002 实测速度通道
  const tp9001Volt = ntTopics.mech(9001, 'turretVoltage');
  const tp9002Actual = ntTopics.mech(9002, 'turretSpeedActual');
  await pageB.locator(`[data-testid="tb-unpin-chart-${tp9001Volt}"]`).click();
  const btn9002 = pageB.locator(`[data-testid="tb-chart-btn-${tp9002Actual}"]`);
  await btn9002.waitFor({ state: 'visible', timeout: 6_000 });
  await btn9002.click();
  await pageB.waitForTimeout(800);
  const legendSwitched = (await pinnedWrap.locator('.mech-legend').textContent()) ?? '';
  const pathsSwitched = await pinnedWrap.locator('.mech-card svg.chart-svg path.mech-line').count();
  ok(
    '切换加图机器人至 9002 后图例与 3 条曲线同步联动',
    legendSwitched.includes(tp9002Actual) &&
      new RegExp(`${tp9002Actual.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+-?\\d+\\.\\d+`).test(legendSwitched) &&
      pathsSwitched === 3,
    `paths=${pathsSwitched}, legend=${legendSwitched}`,
  );

  // 5. 通过真实动态巡边门禁 → 启动演出录制 → 结束演出 → 演出复盘导出 JSONL（纯内存流，零 /tmp 写入）
  await passPerimeterGate(pageB);
  const startBtn = pageB.locator('header.session-transport button.show-start');
  await startBtn.waitFor({ state: 'visible', timeout: 6_000 });
  await startBtn.click();
  await pageB.locator('header.session-transport .badge.rec').waitFor({ state: 'visible', timeout: 6_000 });
  await pageB.waitForTimeout(2400);
  await pageB.locator('header.session-transport button.stop-all').click();
  await pageB.waitForTimeout(250);

  await pageB.locator('.workspace-nav .rail-btn', { hasText: /录制与回放|Recordings/ }).click();
  const exportBtn = pageB.getByRole('button', { name: '导出日志' });
  await exportBtn.waitFor({ state: 'visible', timeout: 8_000 });
  const [download] = await Promise.all([
    pageB.waitForEvent('download', { timeout: 8_000 }),
    exportBtn.click(),
  ]);
  const jsonlText = await readDownloadText(download);
  const mechRecords = [];
  for (const rawLine of jsonlText.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && parsed.type === 'mech') mechRecords.push(parsed);
    } catch {
      /* ignore */
    }
  }
  const recordedChans = new Set(mechRecords.map((r) => r.channel));
  const recordedRobots = new Set(mechRecords.map((r) => r.robot));
  ok(
    `内存流导出 JSONL 含充足 mech 遥测记录（${mechRecords.length} 条，零 /tmp 残留）`,
    download.suggestedFilename().endsWith('.jsonl') && mechRecords.length >= 20,
    `file=${download.suggestedFilename()}, count=${mechRecords.length}`,
  );
  ok(
    `三通道均已入录（${[...recordedChans].sort().join(',')}）且覆盖双机（${[...recordedRobots].sort().join(',')}）`,
    recordedChans.has('turretSpeedTarget') &&
      recordedChans.has('turretSpeedActual') &&
      recordedChans.has('turretVoltage') &&
      recordedRobots.has(9001) &&
      recordedRobots.has(9002),
    `chans=${[...recordedChans].join(',')}, robots=${[...recordedRobots].join(',')}`,
  );

  await ctxB.close();
  ok('全程零未捕获 pageerror', pageErrors.length === 0, pageErrors.join('; '));
} catch (err) {
  fail++;
  console.error(`  ✗ 脚本运行异常 — ${err instanceof Error ? err.message : String(err)}`);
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
  for (const bot of directRobots) {
    try {
      await bot.stop();
    } catch {
      /* ignore */
    }
  }
  directRobots = [];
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

const allPortsFree =
  (await probeTcpPortFree('127.0.0.1', MANAGED_NT_START)) &&
  (await probeTcpPortFree('127.0.0.1', MANAGED_NT_START + 1)) &&
  (await probeUdpPortFree('127.0.0.1', MANAGED_DS_START)) &&
  (await probeUdpPortFree('127.0.0.1', MANAGED_DS_START + 1)) &&
  (await probeTcpPortFree('127.0.0.1', DIRECT_NT_PORTS[0])) &&
  (await probeTcpPortFree('127.0.0.1', DIRECT_NT_PORTS[1])) &&
  (boundCtrlPort === 0 || (await probeTcpPortFree('127.0.0.1', boundCtrlPort))) &&
  (process.env.E2E_URL ? true : await probeTcpPortFree('127.0.0.1', ISOLATED_VITE_PORT));
ok('退出后全部隔离端口 100% 释放', allPortsFree);

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
