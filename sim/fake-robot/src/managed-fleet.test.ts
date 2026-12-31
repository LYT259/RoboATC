/**
 * §10.12 卡点/事件驱动机构姿态遥测 + 本地托管仿真机队控制器单测与真实 NT4 闭环测试。
 *
 * 严格端口隔离：全部实网测试仅使用 18101..18118，绝不触碰 5173/5899/5900 及默认 15801..15809。
 * 运行：node --test src/managed-fleet.test.ts（或 npm test -w @roboatc/fake-robot）
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import dgram from 'node:dgram';
import { createNtLink } from '@roboatc/nt-link';
import {
  MECH_CHANNELS,
  type MechChannel,
  type MechComponentPose,
  type RobotHealth,
} from '@roboatc/show-protocol';
import type { RobotShowPath } from '@roboatc/field-model';
import { FakeRobot } from './robot.ts';
import {
  MechCueEngine,
  buildMechComponentPoses,
  buildShowcaseMechCues,
  extractMechCuesFromShowPath,
  sanitizeMechCueEvent,
  smoothstep,
  smoothstepDerivative,
} from './mechCues.ts';
import {
  ManagedSimControlServer,
  ManagedSimFleet,
  resolveManagedFleetPlan,
} from './managedFleet.ts';

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitUntil(pred: () => boolean, timeoutMs: number): Promise<boolean> {
  const start = performance.now();
  while (performance.now() - start < timeoutMs) {
    if (pred()) return true;
    await sleep(25);
  }
  return pred();
}

function probeTcpPortFree(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen(port, host, () => {
      srv.close(() => resolve(true));
    });
  });
}

function probeUdpPortFree(host: string, port: number): Promise<boolean> {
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
    sock.bind(port, host, () => {
      sock.close(() => resolve(true));
    });
  });
}

function quatNorm(c: MechComponentPose): number {
  return Math.hypot(c.qx, c.qy, c.qz, c.qw);
}

function yawFromQuatZ(c: MechComponentPose): number {
  return 2 * Math.atan2(c.qz, c.qw);
}

test('MechCueEngine：平滑插值、5 节点单位四元数、航点提取、吸球任务联动与急停 fail-closed', () => {
  assert.equal(smoothstep(0), 0);
  assert.equal(smoothstep(0.5), 0.5);
  assert.equal(smoothstep(1), 1);
  assert.equal(smoothstepDerivative(0), 0);
  assert.equal(smoothstepDerivative(0.5), 1.5);
  assert.equal(smoothstepDerivative(1), 0);

  // 5 节点组件姿态全部满足精确单位四元数
  const poses = buildMechComponentPoses({
    turretYawRad: 0.72,
    shooterPitchRad: 0.54,
    intakeDeployRad: 0.78,
    armAngleRad: 1.05,
  });
  assert.deepEqual(
    poses.map((p) => p.name),
    ['base', 'turret', 'shooter', 'intake', 'arm'],
  );
  for (const p of poses) {
    assert.ok(Math.abs(quatNorm(p) - 1) < 1e-6, `${p.name} 非单位四元数: ${quatNorm(p)}`);
  }
  const turret = poses.find((p) => p.name === 'turret')!;
  assert.ok(Math.abs(yawFromQuatZ(turret) - 0.72) < 1e-5);

  // 路径航点事件（turret + pause）自动提取并确定性演化
  const path: RobotShowPath = {
    robot: 9001,
    waypoints: [
      { xM: -2, yM: 0, headingRad: 0, tShowUs: 0 },
      { xM: 0, yM: 0, headingRad: 0, tShowUs: 1_000_000, event: { kind: 'turret', angleRad: 0.8 } },
      { xM: 1, yM: 0, headingRad: 0, tShowUs: 3_000_000, event: { kind: 'pause', durationS: 1.2 } },
      { xM: 2, yM: 0, headingRad: 0, tShowUs: 5_000_000, event: { kind: 'turret', angleRad: -0.6 } },
    ],
  };
  const extracted = extractMechCuesFromShowPath(path);
  assert.equal(extracted.length, 3);

  const engine = new MechCueEngine(9001);
  engine.setPathCues(extracted);

  // t=0.5s（首个事件 1.0s 前）：保持静息角 0
  const sBefore = engine.evaluate({
    tShowUs: 500_000,
    nowS: 0.5,
    nowMs: 500,
    estopped: false,
    enabled: true,
    showActive: true,
    taskPhase: 'following_route',
  });
  assert.equal(sBefore.turretYawRad, 0);
  assert.equal(sBefore.turretSpeedTarget, 0);

  // t=1.35s（transitionUs=700ms 的正中点 u=0.5）：角位=0.4 rad，速度目标达到峰值 (0.8 * 1.5 / 0.7 ≈ 1.714 rad/s)
  const sMid = engine.evaluate({
    tShowUs: 1_350_000,
    nowS: 1.35,
    nowMs: 1350,
    estopped: false,
    enabled: true,
    showActive: true,
    taskPhase: 'following_route',
  });
  assert.ok(Math.abs(sMid.turretYawRad - 0.4) < 1e-4, `实际 yaw=${sMid.turretYawRad}`);
  assert.ok(sMid.turretSpeedTarget > 1.6 && sMid.turretSpeedTarget < 1.85, `实际 speed=${sMid.turretSpeedTarget}`);
  assert.ok(Math.abs(sMid.turretVoltage) > 2.0 && Math.abs(sMid.turretVoltage) <= 12);

  // t=2.0s（过渡完成）：精确到位 0.8 rad，速度归零
  const sAfter = engine.evaluate({
    tShowUs: 2_000_000,
    nowS: 2.0,
    nowMs: 2000,
    estopped: false,
    enabled: true,
    showActive: true,
    taskPhase: 'following_route',
  });
  assert.ok(Math.abs(sAfter.turretYawRad - 0.8) < 1e-4);
  assert.equal(sAfter.turretSpeedTarget, 0);

  // §10.26 吸球阶段与堵转电流联动
  const sIntaking = engine.evaluate({
    tShowUs: 2_200_000,
    nowS: 2.2,
    nowMs: 2200,
    estopped: false,
    enabled: true,
    showActive: true,
    taskPhase: 'intaking',
  });
  assert.equal(sIntaking.intakeActive, true);
  assert.ok(sIntaking.intakeDeployRad > 0.7);
  assert.equal(sIntaking.intakeCurrentA, 14.5);

  const sStalled = engine.evaluate({
    tShowUs: 2_600_000,
    nowS: 2.6,
    nowMs: 2600,
    estopped: false,
    enabled: true,
    showActive: true,
    taskPhase: 'intake_stalled',
  });
  assert.equal(sStalled.intakeCurrentA, 26.0);

  // 急停 fail-closed：姿态原地冻结，全部速度/电压/转速/电流严格归零
  const sEstop = engine.evaluate({
    tShowUs: 3_200_000,
    nowS: 3.2,
    nowMs: 3200,
    estopped: true,
    enabled: false,
    showActive: false,
    taskPhase: 'intake_stalled',
  });
  assert.equal(sEstop.estopFrozen, true);
  assert.equal(sEstop.turretSpeedTarget, 0);
  assert.equal(sEstop.turretSpeedActual, 0);
  assert.equal(sEstop.turretVoltage, 0);
  assert.equal(sEstop.shooterRpm, 0);
  assert.equal(sEstop.intakeActive, false);
  assert.equal(sEstop.intakeCurrentA, 0);

  // 坏输入清洗
  assert.equal(sanitizeMechCueEvent(null), null);
  assert.equal(sanitizeMechCueEvent({ kind: 'unknown' }), null);
  const clamped = sanitizeMechCueEvent({ kind: 'shooter', shooterPitchRad: 99, shooterRpm: 99999 });
  assert.ok(clamped !== null && clamped.shooterPitchRad === 1.25 && clamped.shooterRpm === 6000);
});

test('FakeRobot 真实 NT4 发布机构卡点 5 节点 componentPoses 与遥测（隔离端口 18101）', async () => {
  const ntPort = 18101;
  const robot = new FakeRobot({
    team: 9001,
    host: '127.0.0.1',
    port: ntPort,
    freeRun: true,
    mechCues: buildShowcaseMechCues([9001]),
  });

  const ntLink = createNtLink();
  try {
    await robot.start();
    const conn = await ntLink.connectRobot(9001, `127.0.0.1:${ntPort}`);

    let latestComps: MechComponentPose[] = [];
    const mechValues = new Map<MechChannel, number>();
    let latestHealth: RobotHealth | null = null;

    conn.onComponentPoses((poses) => {
      latestComps = poses;
    });
    conn.onMech((s) => {
      mechValues.set(s.channel, s.value);
    });
    conn.onHealth((h) => {
      latestHealth = h;
    });

    assert.equal(
      await waitUntil(() => latestComps.length === 5 && mechValues.size === MECH_CHANNELS.length, 3000),
      true,
      '必须经真实 NT4 收到 5 节点 componentPoses 与 3 条核心机构遥测',
    );
    assert.deepEqual(
      latestComps.map((c) => c.name),
      ['base', 'turret', 'shooter', 'intake', 'arm'],
    );

    // 触发炮塔左扫预览 → NT4 componentPoses 的 turret 四元数应朝 +π/4 演化
    const trig = robot.triggerMechCuePreview({
      id: 'nt4-test-turret',
      tShowUs: 0,
      transitionUs: 120_000,
      kind: 'turret',
      turretYawRad: Math.PI / 4,
      shooterPitchRad: 0.62,
      intakeDeployRad: 0.78,
      intakeActive: true,
      armAngleRad: 1.0,
    });
    assert.equal(trig.ok, true);

    assert.equal(
      await waitUntil(() => {
        const turret = latestComps.find((c) => c.name === 'turret');
        const intake = latestComps.find((c) => c.name === 'intake');
        return Boolean(turret && intake && Math.abs(yawFromQuatZ(turret) - Math.PI / 4) < 0.08 && intake.xM > 0.42);
      }, 2500),
      true,
      '真实 NT4 订阅端应观测到炮塔与吸球组件姿态演化到位',
    );

    // 触发急停 → health.estopped=true 且遥测速度/电压立即归零
    robot.triggerEstop('unit-test-estop');
    assert.equal(
      await waitUntil(
        () =>
          latestHealth?.estopped === true &&
          mechValues.get('turretSpeedTarget') === 0 &&
          mechValues.get('turretVoltage') === 0,
        2000,
      ),
      true,
      '急停后 NT4 health.estopped 与速度/电压零值必须立即生效',
    );

    // 急停状态下触发卡点预览必须 fail-closed 拒绝
    const blocked = robot.triggerMechCuePreview({
      id: 'blocked-during-estop',
      tShowUs: 0,
      kind: 'arm',
      armAngleRad: 1.2,
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.reason, 'estop_latched');

    // 人工确认清除急停后仍处于 postEstopHold：触发卡点预览必须继续被拦截，机构遥测保持冻结归零
    assert.equal(robot.clearEstop({ confirmed: true }).ok, true);
    assert.equal(robot.isPostEstopHold(), true);
    const blockedInHold = robot.triggerMechCuePreview({
      id: 'blocked-during-post-hold',
      tShowUs: 0,
      kind: 'arm',
      armAngleRad: 1.2,
    });
    assert.equal(blockedInHold.ok, false);
    assert.equal(blockedInHold.reason, 'post_estop_hold');
    await sleep(160);
    assert.equal(robot.getMechanismSnapshot().turretSpeedTarget, 0);
    assert.equal(robot.getMechanismSnapshot().turretVoltage, 0);

    // 显式解除保持锁后才恢复卡点预览
    assert.equal(robot.releasePostEstopHold({ confirmed: true }).ok, true);
    const resumedPreview = robot.triggerMechCuePreview({
      id: 'allowed-after-release',
      tShowUs: 0,
      kind: 'arm',
      armAngleRad: 0.9,
    });
    assert.equal(resumedPreview.ok, true);
  } finally {
    ntLink.closeAll();
    await robot.stop();
  }

  assert.equal(await probeTcpPortFree('127.0.0.1', ntPort), true, `端口 ${ntPort} 停机后必须完全释放`);
});

test('ManagedSimFleet 编程接口：隔离端口启停、卡点预览、急停 fail-closed 与零端口残留（18102..18104 / 18112..18114）', async () => {
  const fleet = new ManagedSimFleet();
  const ntPorts = [18102, 18103, 18104];
  const dsPorts = [18112, 18113, 18114];
  const ntLink = createNtLink();

  try {
    // 隔离模式拒绝占用默认保留端口
    assert.throws(
      () => resolveManagedFleetPlan({ count: 2, ntPortStart: 5899, forbidDefaultLivePorts: true }),
      /禁止占用保留端口/,
    );
    assert.throws(() => resolveManagedFleetPlan({ host: '0.0.0.0', count: 1 }), /回环地址/);

    const st = await fleet.start({
      teams: [9001, 9002, 9003],
      ntPortStart: ntPorts[0],
      dsPortStart: dsPorts[0],
      forbidDefaultLivePorts: true,
      freeRun: false,
      scenario: 'showcase-cues',
      seed: 42,
      registerProcessSignals: false,
    });
    assert.equal(st.state, 'running');
    assert.equal(st.robots.length, 3);
    assert.deepEqual(
      st.robots.map((r) => r.ntPort),
      ntPorts,
    );
    assert.deepEqual(
      st.robots.map((r) => r.dsPort),
      dsPorts,
    );

    const conn1 = await ntLink.connectRobot(9001, `127.0.0.1:${ntPorts[0]}`);
    let comps1: MechComponentPose[] = [];
    conn1.onComponentPoses((p) => {
      comps1 = p;
    });

    const previewRes = fleet.triggerCuePreview({ preset: 'salute' });
    assert.equal(previewRes.ok, true);
    assert.deepEqual(previewRes.affectedTeams, [9001, 9002, 9003]);
    assert.equal(
      await waitUntil(() => comps1.length === 5 && comps1.some((c) => c.name === 'arm'), 2000),
      true,
    );

    // 急停 fail-closed：双击绝不复位、卡点拒绝、缺确认复位拒绝、确认复位后仍保持 postEstopHold
    const e1 = fleet.estop('safety-drill');
    assert.equal(e1.estopLatched, true);
    assert.equal(e1.postEstopHold, true);
    assert.ok(e1.robots.every((r) => r.estopped && r.mech.turretVoltage === 0 && r.mech.turretSpeedTarget === 0));

    const e2 = fleet.estop('second-press');
    assert.equal(e2.estopLatched, true, '二次点击急停绝不可复位');
    assert.equal(fleet.triggerCuePreview({ preset: 'turret-left' }).ok, false);
    assert.equal(fleet.clearEstop({ confirmed: false }).ok, false);
    assert.equal(fleet.isEstopped(), true);

    const cleared = fleet.clearEstop({ confirmed: true });
    assert.equal(cleared.ok, true);
    assert.equal(cleared.status.estopLatched, false);
    assert.equal(cleared.status.postEstopHold, true, '清除急停后必须保持 postEstopHold，绝不自动恢复行驶');

    // postEstopHold 期间托管机队卡点预览同样必须 fail-closed 拦截
    const holdBlocked = fleet.triggerCuePreview({ preset: 'turret-left' });
    assert.equal(holdBlocked.ok, false);
    assert.equal(holdBlocked.reason, 'post_estop_hold');

    assert.equal(fleet.releasePostEstopHold({ confirmed: false }).ok, false);
    const released = fleet.releasePostEstopHold({ confirmed: true });
    assert.equal(released.ok, true);
    assert.equal(released.status.postEstopHold, false);
    assert.equal(fleet.triggerCuePreview({ preset: 'turret-left' }).ok, true);
  } finally {
    ntLink.closeAll();
    const stopped = await fleet.stop();
    assert.equal(stopped.state, 'idle');
    assert.equal(stopped.robots.length, 0);
  }

  for (const p of ntPorts) {
    assert.equal(await probeTcpPortFree('127.0.0.1', p), true, `NT4 端口 ${p} 必须释放`);
  }
  for (const p of dsPorts) {
    assert.equal(await probeUdpPortFree('127.0.0.1', p), true, `DS UDP 端口 ${p} 必须释放`);
  }
});

test('ManagedSimControlServer 轻量本地 HTTP 控制口：全生命周期联调与端口释放（18118 / 18105..18106）', async () => {
  const ctrlPort = 18118;
  const ntPortStart = 18105;
  const server = new ManagedSimControlServer({ host: '127.0.0.1', port: ctrlPort });

  try {
    await server.start();
    assert.equal(server.boundPort, ctrlPort);
    const base = server.controlUrl;

    const hRes = await fetch(`${base}/health`);
    assert.equal(hRes.status, 200);
    const hJson = (await hRes.json()) as { ok: boolean; service: string; state: string };
    assert.equal(hJson.ok, true);
    assert.equal(hJson.service, 'roboatc-managed-sim');
    assert.equal(hJson.state, 'idle');

    // 启动 2 机隔离仿真
    const startRes = await fetch(`${base}/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        teams: [9001, 9002],
        ntPortStart,
        forbidDefaultLivePorts: true,
        freeRun: true,
        scenario: 'showcase-cues',
        seed: 42,
      }),
    });
    assert.equal(startRes.status, 200);
    const startJson = (await startRes.json()) as { ok: boolean; status: { state: string; robots: Array<{ ntPort: number }> } };
    assert.equal(startJson.ok, true);
    assert.equal(startJson.status.state, 'running');
    assert.deepEqual(
      startJson.status.robots.map((r) => r.ntPort),
      [18105, 18106],
    );

    // 触发卡点预览
    const cueRes = await fetch(`${base}/cue-preview`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ preset: 'shooter-aim' }),
    });
    assert.equal(cueRes.status, 200);
    const cueJson = (await cueRes.json()) as { ok: boolean; affectedTeams: number[] };
    assert.equal(cueJson.ok, true);
    assert.deepEqual(cueJson.affectedTeams, [9001, 9002]);

    // 触发急停 → 卡点预览应返回 409，未确认解除急停返回 400
    const estopRes = await fetch(`${base}/estop`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'http-drill' }),
    });
    assert.equal(estopRes.status, 200);

    const blockedCue = await fetch(`${base}/cue-preview`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ preset: 'arm-wave' }),
    });
    assert.equal(blockedCue.status, 409);

    const badClear = await fetch(`${base}/clear-estop`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirmed: false }),
    });
    assert.equal(badClear.status, 400);

    const okClear = await fetch(`${base}/clear-estop`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirmed: true }),
    });
    assert.equal(okClear.status, 200);

    // 清除急停后未解除 postEstopHold：HTTP /cue-preview 必须返回 409 (post_estop_hold)
    const holdBlockedHttp = await fetch(`${base}/cue-preview`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ preset: 'arm-wave' }),
    });
    assert.equal(holdBlockedHttp.status, 409);
    const holdBlockedBody = (await holdBlockedHttp.json()) as { ok: boolean; reason: string };
    assert.equal(holdBlockedBody.ok, false);
    assert.equal(holdBlockedBody.reason, 'post_estop_hold');

    // 解除保持锁后 HTTP /cue-preview 恢复 200
    const relRes = await fetch(`${base}/release-hold`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirmed: true }),
    });
    assert.equal(relRes.status, 200);
    const afterRelCue = await fetch(`${base}/cue-preview`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ preset: 'arm-wave' }),
    });
    assert.equal(afterRelCue.status, 200);

    // 停止机队
    const stopRes = await fetch(`${base}/stop`, { method: 'POST' });
    assert.equal(stopRes.status, 200);
    const stopJson = (await stopRes.json()) as { ok: boolean; status: { state: string } };
    assert.equal(stopJson.status.state, 'idle');
  } finally {
    await server.close();
  }

  for (const p of [ctrlPort, ntPortStart, ntPortStart + 1]) {
    assert.equal(await probeTcpPortFree('127.0.0.1', p), true, `端口 ${p} 关闭后必须完全释放`);
  }
});

test('ManagedSimFleet 启动端口冲突原子回滚：中途撞端口时自动释放已启动机器人端口（18106..18107）', async () => {
  const occupiedPort = 18107;
  const firstPort = 18106;
  const blocker = net.createServer();
  await new Promise<void>((resolve, reject) => {
    blocker.once('error', reject);
    blocker.listen(occupiedPort, '127.0.0.1', () => resolve());
  });

  const fleet = new ManagedSimFleet();
  try {
    await assert.rejects(
      fleet.start({
        teams: [9001, 9002],
        ntPortStart: firstPort,
        freeRun: true,
        forbidDefaultLivePorts: true,
        registerProcessSignals: false,
      }),
    );
    assert.equal(fleet.getState(), 'error');
    assert.equal(fleet.getStatus().robots.length, 0);
    // 第 1 台已绑定的 18106 必须已回滚释放
    assert.equal(await probeTcpPortFree('127.0.0.1', firstPort), true, `回滚后端口 ${firstPort} 必须立即释放`);
  } finally {
    await fleet.stop();
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
  }

  assert.equal(await probeTcpPortFree('127.0.0.1', occupiedPort), true);
});

test('ManagedSimControlServer 控制端口冲突 EADDRINUSE 干净报错不抛未捕获异常（18117）', async () => {
  const occupiedCtrlPort = 18117;
  const blocker = net.createServer();
  await new Promise<void>((resolve, reject) => {
    blocker.once('error', reject);
    blocker.listen(occupiedCtrlPort, '127.0.0.1', () => resolve());
  });

  const ctrlServer = new ManagedSimControlServer({ host: '127.0.0.1', port: occupiedCtrlPort });
  try {
    await assert.rejects(ctrlServer.start(), /EADDRINUSE/);
    assert.equal(ctrlServer.boundPort, 0);
  } finally {
    await ctrlServer.close();
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
  }
  assert.equal(await probeTcpPortFree('127.0.0.1', occupiedCtrlPort), true);
});
