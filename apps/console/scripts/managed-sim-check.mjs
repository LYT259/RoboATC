/**
 * managed-sim-check —— §10.12 应用内一键托管模拟演出与机构卡点联动独立端到端验证脚本。
 *
 * 覆盖：
 *  1. apps/console/src/managedSim.ts 纯 TS 状态机单测（生命周期流转、隔离端口校验、
 *     干测试锁/真机保护/演出阶段/只读端安全门、急停 fail-closed 双击不复位与 postEstopHold、
 *     无后端确定性机构回退、auditLog 有界环防内存泄漏）；
 *  2. 真实 ManagedSimControlServer + Console HTTP 传输层 + 真实 NT4 (@roboatc/nt-link) 联调：
 *     一键拉起 3 机隔离端口机队（18108..18110 NT4 / 18115..18117 DS / 18119 控制口）、
 *     实时验证 5 节点 componentPoses 随卡点预览（全队 + 单机）精确演化、
 *     急停 fail-closed 立即冻结归零、退出后全部 TCP/UDP 端口 100% 释放；
 *  3. 独立 UI 模块契约与样式静态检查（CSS 零硬编码色值，仅用中性灰变量 token）。
 *
 * 隔离端口段：18108..18110 (NT4 TCP), 18115..18117 (DS UDP), 18119 (HTTP 控制口)
 * 严禁触碰 5173 / 5899 / 5900 / 15801..15809。
 *
 * 运行：node apps/console/scripts/managed-sim-check.mjs
 */
import net from 'node:net';
import dgram from 'node:dgram';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createNtLink } from '@roboatc/nt-link';
import { MECH_CHANNELS } from '@roboatc/show-protocol';
import {
  DEFAULT_SAFETY_CONTEXT,
  ManagedSimController,
  createDefaultManagedSimConfig,
  createHttpManagedSimTransport,
  evaluateManagedSimGate,
  validateManagedSimPorts,
} from '../src/managedSim.ts';
import { ManagedSimControlServer } from '../../../sim/fake-robot/src/managedFleet.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONSOLE_SRC = join(HERE, '..', 'src');

let pass = 0;
let fail = 0;

function ok(name, cond, detail = '') {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitUntil(pred, timeoutMs, stepMs = 25) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (pred()) return true;
    await sleep(stepMs);
  }
  return pred();
}

function probeTcpPortFree(host, port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen(port, host, () => srv.close(() => resolve(true)));
  });
}

function probeUdpPortFree(host, port) {
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    sock.once('error', () => {
      try {
        sock.close();
      } catch {
        // ignore
      }
      resolve(false);
    });
    sock.bind(port, host, () => sock.close(() => resolve(true)));
  });
}

function quatNorm(c) {
  return Math.hypot(c.qx, c.qy, c.qz, c.qw);
}

function yawFromQuatZ(c) {
  return 2 * Math.atan2(c.qz, c.qw);
}

// ============================================================
// 1. 隔离端口校验与安全门矩阵
// ============================================================
console.log('1. 状态机端口隔离校验与安全门约束');

ok(
  '合法隔离端口（18108..18110 + 控制 18119）校验通过',
  validateManagedSimPorts(
    { host: '127.0.0.1', controlPort: 18119, ntPortStart: 18108, dsPortStart: 18115, isolatedMode: true },
    3,
    false,
  ).ok === true,
);

ok(
  '拒绝非回环主机与默认保留端口（5173/5899/5900/5810）及端口碰撞',
  validateManagedSimPorts(
    { host: '0.0.0.0', controlPort: 18119, ntPortStart: 18108, dsPortStart: 18115, isolatedMode: true },
    2,
    false,
  ).ok === false &&
    validateManagedSimPorts(
      { host: '127.0.0.1', controlPort: 5899, ntPortStart: 18108, dsPortStart: 18115, isolatedMode: true },
      2,
      false,
    ).ok === false &&
    validateManagedSimPorts(
      { host: '127.0.0.1', controlPort: 18119, ntPortStart: 5173, dsPortStart: 18115, isolatedMode: true },
      2,
      false,
    ).ok === false &&
    validateManagedSimPorts(
      { host: '127.0.0.1', controlPort: 18109, ntPortStart: 18108, dsPortStart: 18115, isolatedMode: true },
      3,
      false,
    ).ok === false,
);

const idleSnap = new ManagedSimController().getSnapshot();
ok(
  '干测试锁阻断启动与切场景，但急停始终放行',
  evaluateManagedSimGate(idleSnap, { ...DEFAULT_SAFETY_CONTEXT, dryTestLocked: true }, 'start').reason ===
    'dry_test_locked' &&
    evaluateManagedSimGate(idleSnap, { ...DEFAULT_SAFETY_CONTEXT, dryTestLocked: true }, 'switch_scenario').reason ===
      'dry_test_locked' &&
    evaluateManagedSimGate(idleSnap, { ...DEFAULT_SAFETY_CONTEXT, dryTestLocked: true }, 'estop').allowed === true,
);

ok(
  '真机连入 / 演出进行中 / 只读监看端均阻断启动，但只读端放行急停',
  evaluateManagedSimGate(idleSnap, { ...DEFAULT_SAFETY_CONTEXT, realHardwareConnected: true }, 'start').reason ===
    'real_hardware_connected' &&
    evaluateManagedSimGate(idleSnap, { ...DEFAULT_SAFETY_CONTEXT, showPhase: 'running' }, 'start').reason ===
      'show_active' &&
    evaluateManagedSimGate(idleSnap, { ...DEFAULT_SAFETY_CONTEXT, readonlyMode: true }, 'start').reason ===
      'readonly_station' &&
    evaluateManagedSimGate(idleSnap, { ...DEFAULT_SAFETY_CONTEXT, readonlyMode: true }, 'estop').allowed === true,
);

// ============================================================
// 2. 纯 TS 状态机：确定性本地回退 + 卡点演化 + 急停 fail-closed + 错误恢复
// ============================================================
console.log('2. 确定性本地回退模式与急停 fail-closed');

let fakeNow = 10_000;
const offlineTransport = {
  async probeHealth() {
    return { ok: false, error: 'ECONNREFUSED' };
  },
  async startFleet() {
    return { ok: false, error: 'ECONNREFUSED', networkError: true };
  },
  async stopFleet() {
    return { ok: true };
  },
  async getStatus() {
    return { ok: false, error: 'ECONNREFUSED', networkError: true };
  },
  async triggerEstop() {
    return { ok: true };
  },
  async clearEstop() {
    return { ok: true };
  },
  async releaseHold() {
    return { ok: true };
  },
  async triggerCuePreview() {
    return { ok: false, error: 'ECONNREFUSED' };
  },
};

// 2a. allowFallback=false → error 状态并可 resetError 回到 idle
const strictCtrl = new ManagedSimController({
  initialConfig: createDefaultManagedSimConfig({
    teams: [9001, 9002],
    allowFallback: false,
    ports: { controlPort: 18119, ntPortStart: 18108, dsPortStart: 18115, isolatedMode: true },
  }),
  transport: offlineTransport,
  nowMs: () => fakeNow,
});
const strictStart = await strictCtrl.start(DEFAULT_SAFETY_CONTEXT);
ok(
  '禁用回退且后端不可达时落入 error 状态并可复位回 idle',
  strictStart.ok === false && strictCtrl.getSnapshot().state === 'error',
);
strictCtrl.resetError();
ok('resetError 干净恢复至 idle', strictCtrl.getSnapshot().state === 'idle');

// 2b. allowFallback=true → 确定性本地回退 + 卡点平滑插值 + 急停 fail-closed
const fbCtrl = new ManagedSimController({
  initialConfig: createDefaultManagedSimConfig({
    teams: [9001, 9002, 9003],
    allowFallback: true,
    scenario: 'showcase-cues',
    ports: { controlPort: 18119, ntPortStart: 18108, dsPortStart: 18115, isolatedMode: true },
  }),
  transport: offlineTransport,
  nowMs: () => fakeNow,
});

const fbStart = await fbCtrl.start(DEFAULT_SAFETY_CONTEXT);
const fbSnap0 = fbCtrl.getSnapshot();
ok(
  '无本地托管服务时自动切入确定性回退模式并生成 3 机 5 节点合法单位四元数',
  fbStart.ok === true &&
    fbSnap0.state === 'running' &&
    fbSnap0.backendMode === 'deterministic_fallback' &&
    fbSnap0.fallbackReason === 'local_backend_unreachable' &&
    fbSnap0.robots.length === 3 &&
    fbSnap0.robots.every(
      (r) =>
        r.componentPoses.length === 5 &&
        r.componentPoses.every((c) => Math.abs(quatNorm(c) - 1) < 1e-5),
    ),
);

// 触发 turret-left → 推进 600ms 到位
await fbCtrl.triggerCuePreview('turret-left', DEFAULT_SAFETY_CONTEXT, 'all');
fakeNow += 275; // 半程检查速度峰值
const fbMid = await fbCtrl.pollOrStep(fakeNow);
fakeNow += 325; // 全程到位
const fbDone = await fbCtrl.pollOrStep(fakeNow);
const r1Mid = fbMid.robots[0];
const r1Done = fbDone.robots[0];
ok(
  '回退模式 turret-left 中段产出正向角速度/电压，终点精确抵达 +45° 且速度归零',
  r1Mid.mech.turretSpeedTarget > 1.0 &&
    r1Mid.mech.turretVoltage > 2.0 &&
    Math.abs(r1Done.mech.turretYawRad - Math.PI / 4) < 1e-3 &&
    r1Done.mech.turretSpeedTarget === 0,
  `midV=${r1Mid.mech.turretSpeedTarget}, endYaw=${r1Done.mech.turretYawRad}`,
);

// 触发 intake-deploy → 吸球展开与电流上线
await fbCtrl.triggerCuePreview('intake-deploy', DEFAULT_SAFETY_CONTEXT, 9001);
fakeNow += 500;
const fbIntake = await fbCtrl.pollOrStep(fakeNow);
ok(
  '回退模式支持单机卡点触发（9001 吸球展开 12.5A，9002 保持不受影响）',
  fbIntake.robots[0].mech.intakeActive === true &&
    Math.abs(fbIntake.robots[0].mech.intakeDeployRad - 0.78) < 1e-3 &&
    fbIntake.robots[0].mech.intakeCurrentA === 12.5 &&
    fbIntake.robots[1].mech.intakeActive === false,
);

// 急停 fail-closed：立即冻结归零、双击不复位、缺确认拒清、确认清除后保留 postEstopHold
await fbCtrl.estop('drill_1');
await fbCtrl.estop('drill_2_double_click');
const fbEstop = fbCtrl.getSnapshot();
const cueBlockedInEstop = await fbCtrl.triggerCuePreview('arm-wave', DEFAULT_SAFETY_CONTEXT);
const badClear = await fbCtrl.clearEstop(DEFAULT_SAFETY_CONTEXT, false);
const globalBlockClear = await fbCtrl.clearEstop({ ...DEFAULT_SAFETY_CONTEXT, globalEstopLatched: true }, true);
ok(
  '回退模式急停 fail-closed：全机速度/电压/电流归零、双击不复位、阻断卡点、无确认/全局急停时拒清',
  fbEstop.estopLatched === true &&
    fbEstop.postEstopHold === true &&
    fbEstop.robots.every(
      (r) =>
        r.estopped &&
        r.mech.turretSpeedTarget === 0 &&
        r.mech.turretVoltage === 0 &&
        r.mech.shooterRpm === 0 &&
        r.mech.intakeActive === false &&
        r.mech.intakeCurrentA === 0,
    ) &&
    cueBlockedInEstop.ok === false &&
    badClear.ok === false &&
    globalBlockClear.ok === false,
);

const okClear = await fbCtrl.clearEstop(DEFAULT_SAFETY_CONTEXT, true);
const snapAfterClear = fbCtrl.getSnapshot();
const cueBlockedInHold = await fbCtrl.triggerCuePreview('salute', DEFAULT_SAFETY_CONTEXT);
const switchBlockedInHold = await fbCtrl.switchScenario('combined', DEFAULT_SAFETY_CONTEXT);
const okRelease = await fbCtrl.releasePostEstopHold(DEFAULT_SAFETY_CONTEXT, true);
const snapAfterRelease = fbCtrl.getSnapshot();
const cueAfterRelease = await fbCtrl.triggerCuePreview('salute', DEFAULT_SAFETY_CONTEXT);
ok(
  '确认解除急停后保留 postEstopHold 阻断自动复活与场景切换，确认解除保持后才恢复卡点响应',
  okClear.ok === true &&
    snapAfterClear.estopLatched === false &&
    snapAfterClear.postEstopHold === true &&
    cueBlockedInHold.ok === false &&
    cueBlockedInHold.gate?.reason === 'post_estop_hold' &&
    switchBlockedInHold.ok === false &&
    switchBlockedInHold.gate?.reason === 'post_estop_hold' &&
    okRelease.ok === true &&
    snapAfterRelease.postEstopHold === false &&
    cueAfterRelease.ok === true,
);

ok(
  '运行态禁止直接改写机队拓扑与端口配置（防止热变更导致悬空端口）',
  fbCtrl.updateConfig({ teams: [9001] }).ok === false &&
    fbCtrl.updateConfig({ ports: { ntPortStart: 18110 } }).ok === false,
);

// auditLog 有界检查（连续触发 80 次事件后长度严格 ≤ 60）
for (let i = 0; i < 80; i++) {
  await fbCtrl.triggerCuePreview(i % 2 === 0 ? 'turret-left' : 'turret-right', DEFAULT_SAFETY_CONTEXT);
}
ok('auditLog 严格有界（≤ 60 条，零无界内存增长）', fbCtrl.getSnapshot().auditLog.length <= 60);

await fbCtrl.stop(DEFAULT_SAFETY_CONTEXT);
ok('回退模式安全停止返回 idle 并清空运行态机器人列表', fbCtrl.getSnapshot().state === 'idle' && fbCtrl.getSnapshot().robots.length === 0);

// 2c. 启动异步窗口竞态 fail-closed（① 远端 ok 路径补发急停并停机；② 远端 networkError + allowFallback=true 绝不切入回退 running）
{
  let resolveStartOk;
  let remoteEstopCalls = 0;
  let remoteStopCalls = 0;
  const slowOkTransport = {
    async probeHealth() {
      return { ok: true };
    },
    startFleet() {
      return new Promise((resolve) => {
        resolveStartOk = resolve;
      });
    },
    async stopFleet() {
      remoteStopCalls++;
      return { ok: true };
    },
    async getStatus() {
      return { ok: true };
    },
    async triggerEstop() {
      remoteEstopCalls++;
      return { ok: true };
    },
    async clearEstop() {
      return { ok: true };
    },
    async releaseHold() {
      return { ok: true };
    },
    async triggerCuePreview() {
      return { ok: true };
    },
  };
  const raceCtrl1 = new ManagedSimController({
    initialConfig: createDefaultManagedSimConfig({
      teams: [9001, 9002],
      allowFallback: true,
      ports: { controlPort: 18119, ntPortStart: 18108, dsPortStart: 18115, isolatedMode: true },
    }),
    transport: slowOkTransport,
    nowMs: () => fakeNow,
  });
  const pendingStart1 = raceCtrl1.start(DEFAULT_SAFETY_CONTEXT);
  await raceCtrl1.estop('race_estop_http_ok');
  resolveStartOk({
    ok: true,
    status: {
      state: 'running',
      estopLatched: false,
      estopReason: null,
      postEstopHold: false,
      scenario: 'showcase-cues',
      seed: 42,
      freeRun: false,
      host: '127.0.0.1',
      startedAtMs: fakeNow,
      lastError: null,
      robots: [],
    },
  });
  const res1 = await pendingStart1;
  const snap1 = raceCtrl1.getSnapshot();
  ok(
    '启动异步竞态①（后端 ok 时窗口内急停）：向远端补发 triggerEstop+stopFleet 且本地收回 idle 保持急停锁存',
    res1.ok === false &&
      res1.error === 'estop_latched_during_start' &&
      remoteEstopCalls === 1 &&
      remoteStopCalls === 1 &&
      snap1.state === 'idle' &&
      snap1.backendMode === null &&
      snap1.estopLatched === true &&
      snap1.postEstopHold === true,
    `state=${snap1.state}, estopCalls=${remoteEstopCalls}, stopCalls=${remoteStopCalls}`,
  );

  let resolveStartErr;
  const slowErrTransport = {
    ...offlineTransport,
    startFleet() {
      return new Promise((resolve) => {
        resolveStartErr = resolve;
      });
    },
  };
  const raceCtrl2 = new ManagedSimController({
    initialConfig: createDefaultManagedSimConfig({
      teams: [9001, 9002],
      allowFallback: true,
      ports: { controlPort: 18119, ntPortStart: 18108, dsPortStart: 18115, isolatedMode: true },
    }),
    transport: slowErrTransport,
    nowMs: () => fakeNow,
  });
  const pendingStart2 = raceCtrl2.start(DEFAULT_SAFETY_CONTEXT);
  await raceCtrl2.estop('race_estop_fallback');
  resolveStartErr({ ok: false, error: 'ECONNREFUSED', networkError: true });
  const res2 = await pendingStart2;
  const snap2 = raceCtrl2.getSnapshot();
  ok(
    '启动异步竞态②（后端断网且 allowFallback=true 时窗口内急停）：严禁切入回退 running，安全收回 idle 保持急停锁存',
    res2.ok === false &&
      res2.error === 'estop_latched_during_start' &&
      snap2.state === 'idle' &&
      snap2.backendMode === null &&
      snap2.robots.length === 0 &&
      snap2.estopLatched === true &&
      snap2.postEstopHold === true,
    `state=${snap2.state}, mode=${snap2.backendMode}`,
  );
}

// ============================================================
// 3. 真实 ManagedSimControlServer + Console HTTP + 真实 NT4 联调
// ============================================================
console.log('3. 托管机队 HTTP 控制口 + 真实 NT4 机构卡点演化联调（隔离端口 18108..18110 / 18115..18117 / 18119）');

const CTRL_PORT = 18119;
const NT_PORTS = [18108, 18109, 18110];
const DS_PORTS = [18115, 18116, 18117];

const server = new ManagedSimControlServer({ host: '127.0.0.1', port: CTRL_PORT });
const liveCtrl = new ManagedSimController({
  initialConfig: createDefaultManagedSimConfig({
    teams: [9001, 9002, 9003],
    scenario: 'showcase-cues',
    seed: 42,
    freeRun: false,
    allowFallback: false,
    ports: {
      host: '127.0.0.1',
      controlPort: CTRL_PORT,
      ntPortStart: NT_PORTS[0],
      dsPortStart: DS_PORTS[0],
      isolatedMode: true,
    },
  }),
  transport: createHttpManagedSimTransport(3000),
});
const ntLink = createNtLink();

try {
  await server.start();
  const started = await liveCtrl.start(DEFAULT_SAFETY_CONTEXT);
  const liveSnap = liveCtrl.getSnapshot();
  ok(
    'Console HTTP 控制器一键拉起 3 机真实托管仿真（backendMode=managed_http，隔离端口精确匹配）',
    started.ok === true &&
      liveSnap.state === 'running' &&
      liveSnap.backendMode === 'managed_http' &&
      liveSnap.robots.length === 3 &&
      liveSnap.robots.map((r) => r.ntPort).join(',') === NT_PORTS.join(','),
    `err=${started.error ?? ''}`,
  );

  // 用真实 @roboatc/nt-link 连接 9001 和 9002 验证 NT4 实网机构姿态与遥测
  const conn1 = await ntLink.connectRobot(9001, `127.0.0.1:${NT_PORTS[0]}`);
  const conn2 = await ntLink.connectRobot(9002, `127.0.0.1:${NT_PORTS[1]}`);

  let comps1 = [];
  let comps2 = [];
  const mech1 = new Map();
  let health1 = null;
  let health2 = null;

  conn1.onComponentPoses((p) => {
    comps1 = p;
  });
  conn2.onComponentPoses((p) => {
    comps2 = p;
  });
  conn1.onMech((s) => {
    mech1.set(s.channel, s.value);
  });
  conn1.onHealth((h) => {
    health1 = h;
  });
  conn2.onHealth((h) => {
    health2 = h;
  });

  const gotInitial = await waitUntil(
    () => comps1.length === 5 && comps2.length === 5 && mech1.size === MECH_CHANNELS.length,
    3000,
  );
  ok(
    '真实 NT4 收到 9001/9002 全部 5 节点 componentPoses 与 3 条核心机构遥测通道',
    gotInitial &&
      comps1.map((c) => c.name).join(',') === 'base,turret,shooter,intake,arm' &&
      comps1.every((c) => Math.abs(quatNorm(c) - 1) < 1e-5),
  );

  // 经 Console 控制器触发全队 turret-left，实测真实 NT4 turret 四元数演化至 +π/4
  const cueLeft = await liveCtrl.triggerCuePreview('turret-left', DEFAULT_SAFETY_CONTEXT, 'all');
  const reachedLeft = await waitUntil(() => {
    const t1 = comps1.find((c) => c.name === 'turret');
    const t2 = comps2.find((c) => c.name === 'turret');
    return (
      Boolean(t1 && t2) &&
      Math.abs(yawFromQuatZ(t1) - Math.PI / 4) < 0.08 &&
      Math.abs(yawFromQuatZ(t2) - Math.PI / 4) < 0.08
    );
  }, 3000);
  ok('全队触发 turret-left 卡点后，真实 NT4 9001/9002 炮塔均平滑转至 +45°', cueLeft.ok && reachedLeft);

  // 经 Console 控制器仅对 9001 触发 intake-deploy + turret-right，验证单机隔离与吸球展开
  await liveCtrl.triggerCuePreview('intake-deploy', DEFAULT_SAFETY_CONTEXT, 9001);
  const reachedIntake = await waitUntil(() => {
    const in1 = comps1.find((c) => c.name === 'intake');
    const in2 = comps2.find((c) => c.name === 'intake');
    return Boolean(in1 && in2) && in1.xM > 0.43 && in2.xM < 0.39;
  }, 2500);
  ok('单机触发 intake-deploy 后，9001 真实 NT4 吸球组件展开而 9002 保持收拢', reachedIntake);

  // 经 Console 控制器触发全场模拟急停 → 实网 health.estopped=true 且速度/电压清零
  await liveCtrl.estop('e2e_check_estop');
  const estopObserved = await waitUntil(
    () =>
      health1?.estopped === true &&
      health2?.estopped === true &&
      mech1.get('turretSpeedTarget') === 0 &&
      mech1.get('turretVoltage') === 0,
    2500,
  );
  const blockedPostEstop = await liveCtrl.triggerCuePreview('salute', DEFAULT_SAFETY_CONTEXT);
  ok(
    '联调急停 fail-closed：实网双机 health.estopped=true、速度/电压归零且后续卡点被拦截',
    estopObserved && blockedPostEstop.ok === false,
  );

  // 确认解除急停后，服务端与前端均保留 postEstopHold 拦截卡点，解除保持锁后再安全停机
  const liveClear = await liveCtrl.clearEstop(DEFAULT_SAFETY_CONTEXT, true);
  const directHttpHoldRes = await fetch(`http://127.0.0.1:${CTRL_PORT}/cue-preview`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ preset: 'salute' }),
  });
  const directHttpHoldJson = await directHttpHoldRes.json();
  const liveRelease = await liveCtrl.releasePostEstopHold(DEFAULT_SAFETY_CONTEXT, true);
  const liveStop = await liveCtrl.stop(DEFAULT_SAFETY_CONTEXT);
  ok(
    '确认解除急停后服务端 HTTP /cue-preview 仍以 409(post_estop_hold) 拦截，确认解除保持后可安全停机恢复 idle',
    liveClear.ok &&
      directHttpHoldRes.status === 409 &&
      directHttpHoldJson.reason === 'post_estop_hold' &&
      liveRelease.ok &&
      liveStop.ok &&
      liveCtrl.getSnapshot().state === 'idle',
    `status=${directHttpHoldRes.status}, reason=${directHttpHoldJson.reason}`,
  );
} finally {
  ntLink.closeAll();
  await liveCtrl.stop(DEFAULT_SAFETY_CONTEXT).catch(() => {});
  await server.close().catch(() => {});
}

// 验证所有隔离 TCP/UDP 端口 100% 释放
let allTcpFree = true;
for (const p of [...NT_PORTS, CTRL_PORT]) {
  if (!(await probeTcpPortFree('127.0.0.1', p))) allTcpFree = false;
}
let allUdpFree = true;
for (const p of DS_PORTS) {
  if (!(await probeUdpPortFree('127.0.0.1', p))) allUdpFree = false;
}
ok('退出后全部隔离端口（TCP 18108..18110/18119 + UDP 18115..18117）100% 释放', allTcpFree && allUdpFree);

// ============================================================
// 4. 独立 UI 模块与样式静态契约检查
// ============================================================
console.log('4. 独立 UI 模块与中性灰样式契约检查');

const cssText = readFileSync(join(CONSOLE_SRC, 'managedSim.css'), 'utf8');
const hasHardcodedColor = /#[0-9a-fA-F]{3,8}\b|rgba?\s*\(|hsla?\s*\(/.test(cssText);
const usesTokens = cssText.includes('var(--bg-panel)') && cssText.includes('var(--bad-soft)') && cssText.includes('var(--accent)');
const usesLogicalProps = cssText.includes('margin-inline-start') && cssText.includes('border-inline-start');
ok('managedSim.css 零硬编码色值，严格使用深浅中性灰变量 token 并含 RTL 逻辑属性', !hasHardcodedColor && usesTokens && usesLogicalProps);

const panelText = readFileSync(join(CONSOLE_SRC, 'ManagedSimPanel.tsx'), 'utf8');
const hookText = readFileSync(join(CONSOLE_SRC, 'useManagedSim.ts'), 'utf8');
ok(
  'ManagedSimPanel.tsx 导出默认中文词表、10 语映射与懒加载宿主组件，且对 ui-strings 仅作 type-only 引用',
  panelText.includes('export const MANAGED_SIM_STRINGS_ZH') &&
    panelText.includes('strings?: Partial<ManagedSimPanelStrings>') &&
    panelText.includes('export function managedSimPanelStringsFromI18n') &&
    panelText.includes('export function ManagedSimSection') &&
    !/import\s+\{[^}]*\}\s+from\s+['"]\.\/ui-strings['"]/.test(panelText) &&
    hookText.includes('export function useManagedSim'),
);

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
