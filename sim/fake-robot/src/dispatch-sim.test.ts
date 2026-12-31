/**
 * §10.26 sim/fake-robot 闭环仿真测试：
 *  1. 可复现场景构建（同 seed 逐字节一致，不同 seed 保持安全交汇几何）；
 *  2. FakeRobot + DispatchController 确定性闭环：YOLO 捡球改线冲突（不按键稳停 / A 先行 B 自动续行 / B 先行 A 自动续行）；
 *  3. FakeRobot + DispatchController 确定性闭环：YOLO 捡球 → 吸球失败（intake_stalled）→ 按键板取消吸球并切换其他任务；
 *  4. FakeRobot + DispatchController 组合舞台联排闭环（先让行再吸球失败切换任务）；
 *  5. 真实 NT4 WebSocket + 真实 LogicalDs UDP 端到端闭环（隔离端口 25801/25802，不碰撞默认 15801/5899），
 *     包含实网让行自动续行、实网 DS 急停禁止自动续行、实网取消吸球换任务。
 *
 * 运行：node --test src/dispatch-sim.test.ts（或 npm test -w @roboatc/fake-robot）
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createNtLink } from '@roboatc/nt-link';
import { LogicalDs } from '@roboatc/multi-ds';
import {
  DEFAULT_DISPATCH_CONFIG,
  DispatchController,
  LADDER_SCALE,
  obbIntersects,
  poseToInflatedOBB,
  type RobotDispatchReport,
} from '@roboatc/show-protocol';
import { FakeRobot } from './robot.ts';
import {
  buildScenarioPlan,
  buildSwitchTaskFromPose,
  trajectoryToShowPath,
} from './scenarios.ts';
import { DispatchNtClient } from './dispatch-nt-client.ts';

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitUntil(pred: () => boolean, timeoutMs: number): Promise<boolean> {
  const start = performance.now();
  while (performance.now() - start < timeoutMs) {
    if (pred()) return true;
    await sleep(30);
  }
  return false;
}

test('可复现场景生成器：同 seed 逐字节一致，异 seed 仍精准落入舞台围栏与交汇几何', () => {
  const p1 = buildScenarioPlan('yolo-conflict', [9001, 9002], 42);
  const p2 = buildScenarioPlan('yolo-conflict', [9001, 9002], 42);
  assert.deepEqual(
    [...p1.scripts.entries()],
    [...p2.scripts.entries()],
    '相同 seed 必须生成完全一致的场景脚本',
  );

  const p3 = buildScenarioPlan('yolo-conflict', [9001, 9002], 777);
  assert.notEqual(
    p1.expectedConflictPoint!.xM,
    p3.expectedConflictPoint!.xM,
    '不同 seed 应产生可区分但确定的交汇偏移',
  );
  const ball3 = p3.scripts.get(9001)!.yoloTrigger!.targetBall;
  assert.ok(Math.abs(ball3.xM) <= 5.3 && Math.abs(ball3.yM) <= 3.3, '目标球必须在舞台围栏内');

  const failPlan = buildScenarioPlan('intake-fail', [9001, 9002], 99);
  const scriptA = failPlan.scripts.get(9001)!;
  assert.ok(scriptA.yoloTrigger?.intake !== undefined);
  assert.equal(scriptA.yoloTrigger.intake.faultReason, 'intake_failed_no_game_piece');
});

test('FakeRobot 闭环（yolo-conflict）：视觉改线触发预警 → 不按键双车稳停 → 指定先行后车自动续行（双方向对称）', () => {
  for (const priorityRobot of [9001, 9002] as const) {
    const yieldingRobot = priorityRobot === 9001 ? 9002 : 9001;
    const plan = buildScenarioPlan('yolo-conflict', [9001, 9002], 42);
    const rA = new FakeRobot({
      team: 9001,
      host: '127.0.0.1',
      port: 0,
      freeRun: false,
      autoTick: false,
      scenario: plan.scripts.get(9001)!,
    });
    const rB = new FakeRobot({
      team: 9002,
      host: '127.0.0.1',
      port: 0,
      freeRun: false,
      autoTick: false,
      scenario: plan.scripts.get(9002)!,
    });

    const ctrl = new DispatchController();
    const dtS = 0.05;
    const dtUs = 50_000;
    let nowUs = 0;

    let sawConflictBeforeYolo = false;
    let sawConflictAfterYolo = false;
    let conflictPointObserved: { xM: number; yM: number } | null = null;
    let sawHolding = false;
    let priorityGrantedAtUs: number | null = null;
    let sawCleared = false;
    let sawAutoResume = false;
    let minSepM = Infinity;

    for (let k = 0; k < 520; k++) {
      nowUs = k * dtUs;
      const stepDtS = k === 0 ? 0 : dtS;
      const repA = rA.stepDeterministic({ tShowUs: nowUs, dtS: stepDtS, enabled: true, ladderScale: 1.0 });
      const repB = rB.stepDeterministic({ tShowUs: nowUs, dtS: stepDtS, enabled: true, ladderScale: 1.0 });
      const snap = ctrl.step([repA, repB], nowUs);

      if (repA.trajectory.source === 'planned' && snap.conflicts.length > 0) {
        sawConflictBeforeYolo = true;
      }
      if (snap.conflicts.length > 0 && !sawConflictAfterYolo) {
        sawConflictAfterYolo = true;
        conflictPointObserved = snap.conflicts[0]!.conflictPoint;
        assert.equal(snap.conflicts[0]!.triggerSource, 'visual_reroute');
      }
      if (snap.conflicts[0]?.phase === 'holding' && !sawHolding) {
        sawHolding = true;
        // 双车稳停保持 0.5s 验证不抢定先后，再由按键板指定先行
        priorityGrantedAtUs = nowUs + 500_000;
      }
      if (priorityGrantedAtUs !== null && nowUs === priorityGrantedAtUs) {
        const res = ctrl.applyKeypadAction({
          kind: 'assign_priority',
          priorityRobot,
          issuedAtUs: nowUs,
          operatorId: 'sim-test-keypad',
        });
        assert.equal(res.ok, true);
      }

      for (const ev of snap.events) {
        if (ev.type === 'conflict_cleared') sawCleared = true;
        if (ev.type === 'yield_auto_resumed' && ev.robot === yieldingRobot) sawAutoResume = true;
      }

      rA.applyDispatchCommand(snap.commands[9001]!);
      rB.applyDispatchCommand(snap.commands[9002]!);

      // 物理安全包络全程绝不碰撞
      minSepM = Math.min(minSepM, Math.hypot(repA.pose.xM - repB.pose.xM, repA.pose.yM - repB.pose.yM));
      assert.equal(
        obbIntersects(
          poseToInflatedOBB(repA.pose, undefined, DEFAULT_DISPATCH_CONFIG.safetyMarginM * 0.5),
          poseToInflatedOBB(repB.pose, undefined, DEFAULT_DISPATCH_CONFIG.safetyMarginM * 0.5),
        ),
        false,
        `priority=${priorityRobot} 第 ${k} 步发生碰撞包络侵犯`,
      );
    }

    assert.equal(sawConflictBeforeYolo, false, 'YOLO 触发前平行安全道不应误报冲突');
    assert.equal(sawConflictAfterYolo, true, 'YOLO 改线后必须触发冲突预警');
    assert.ok(conflictPointObserved !== null);
    assert.ok(
      Math.hypot(
        conflictPointObserved.xM - plan.expectedConflictPoint!.xM,
        conflictPointObserved.yM - plan.expectedConflictPoint!.yM,
      ) < 0.35,
      `预测冲突点 (${conflictPointObserved.xM.toFixed(2)}, ${conflictPointObserved.yM.toFixed(2)}) 应贴近理论交汇点`,
    );
    assert.equal(sawHolding, true, '无按键板输入时双车必须进入稳停等待');
    assert.equal(sawCleared, true, '先行车通过后冲突必须解除');
    assert.equal(sawAutoResume, true, '后行车必须自动沿原路线续行');
    assert.ok(minSepM > 1.05, `全程最小中心距 ${minSepM.toFixed(3)}m`);

    // 最终 A 抵达球位，B 沿原 y=1.0 车道抵达终点 x=+4.2
    const endA = rA.getDispatchReport(nowUs);
    const endB = rB.getDispatchReport(nowUs);
    const ball = plan.scripts.get(9001)!.yoloTrigger!.targetBall;
    assert.ok(Math.hypot(endA.pose.xM - ball.xM, endA.pose.yM - ball.yM) < 0.1);
    assert.ok(Math.abs(endB.pose.xM - 4.2) < 0.1 && Math.abs(endB.pose.yM - 1.0) < 1e-6);
  }
});

test('FakeRobot 闭环（intake-fail）：YOLO 捡球 → 吸球失败（intake_stalled）→ 按键板取消吸球并切换任务平滑完成', () => {
  const plan = buildScenarioPlan('intake-fail', [9001, 9002], 42);
  const rA = new FakeRobot({
    team: 9001,
    host: '127.0.0.1',
    port: 0,
    freeRun: false,
    autoTick: false,
    scenario: plan.scripts.get(9001)!,
  });
  const rB = new FakeRobot({
    team: 9002,
    host: '127.0.0.1',
    port: 0,
    freeRun: false,
    autoTick: false,
    scenario: plan.scripts.get(9002)!,
  });
  const ctrl = new DispatchController();

  const dtS = 0.05;
  const dtUs = 50_000;
  let sawRerouting = false;
  let sawIntaking = false;
  let stalledAtUs: number | null = null;
  let poseAtSwitch: { xM: number; yM: number } | null = null;
  let switchedDone = false;
  let nowUs = 0;

  for (let k = 0; k < 340; k++) {
    nowUs = k * dtUs;
    const repA = rA.stepDeterministic({ tShowUs: nowUs, dtS, enabled: true, ladderScale: 1.0 });
    const repB = rB.stepDeterministic({ tShowUs: nowUs, dtS, enabled: true, ladderScale: 1.0 });
    const snap = ctrl.step([repA, repB], nowUs);

    if (repA.task.phase === 'vision_rerouting') sawRerouting = true;
    if (repA.task.phase === 'intaking') {
      sawIntaking = true;
      assert.equal(repA.task.intakeActive, true);
    }
    if (repA.task.phase === 'intake_stalled' && stalledAtUs === null) {
      stalledAtUs = nowUs;
      assert.equal(repA.task.intakeFault, 'intake_failed_no_game_piece');
      assert.equal(repA.speedMps, 0);
    }

    // 确认吸球失败停滞 0.3s 后，操作员按下按键板“取消吸球并切换至备选表演任务”
    if (stalledAtUs !== null && !switchedDone && nowUs === stalledAtUs + 300_000) {
      poseAtSwitch = { xM: repA.pose.xM, yM: repA.pose.yM };
      const target = buildSwitchTaskFromPose({
        robot: 9001,
        taskId: 'alternate-finale-9001',
        taskKind: 'alternate_show',
        label: '放弃吸球转副歌站位',
        from: poseAtSwitch,
        to: { xM: 3.6, yM: -1.2 },
        startAtUs: nowUs,
        revision: repA.trajectory.revision + 1,
        speedMps: 1.1,
      });
      const res = ctrl.applyKeypadAction({
        kind: 'cancel_intake_and_switch_task',
        robot: 9001,
        targetTask: target,
        issuedAtUs: nowUs,
        operatorId: 'stage-keypad',
      });
      assert.equal(res.ok, true);
      switchedDone = true;
    }

    rA.applyDispatchCommand(snap.commands[9001]!);
    rB.applyDispatchCommand(snap.commands[9002]!);

    // 切换瞬间与之后绝不瞬移
    if (poseAtSwitch && nowUs === stalledAtUs! + 350_000) {
      const after = rA.getDispatchReport(nowUs);
      assert.ok(Math.hypot(after.pose.xM - poseAtSwitch.xM, after.pose.yM - poseAtSwitch.yM) < 0.05);
      assert.equal(after.task.intakeActive, false);
      assert.equal(after.task.intakeFault, null);
    }
  }

  assert.equal(sawRerouting, true);
  assert.equal(sawIntaking, true);
  assert.ok(stalledAtUs !== null);
  assert.equal(switchedDone, true);

  const finalA = rA.getDispatchReport(nowUs);
  assert.equal(finalA.task.taskId, 'alternate-finale-9001');
  assert.equal(finalA.task.taskKind, 'alternate_show');
  assert.equal(finalA.task.intakeActive, false);
  assert.equal(finalA.task.intakeFault, null);
  assert.equal(finalA.task.lastCancelledTaskId, 'yolo-pickup-9001-s42');
  assert.equal(finalA.task.phase, 'completed');
  assert.ok(Math.hypot(finalA.pose.xM - 3.6, finalA.pose.yM - -1.2) < 0.06);
});

test('FakeRobot 闭环（intake-fail 兜底轨迹）：按键板不显式传 trajectory 时自动自当前位置平滑切至默认目标', () => {
  const plan = buildScenarioPlan('intake-fail', [9001], 42);
  const rA = new FakeRobot({
    team: 9001,
    host: '127.0.0.1',
    port: 0,
    freeRun: false,
    autoTick: false,
    scenario: plan.scripts.get(9001)!,
  });
  const ctrl = new DispatchController({ intakeTeardownMs: 50 });
  const dtS = 0.05;
  const dtUs = 50_000;
  let switched = false;
  let nowUs = 0;

  for (let k = 0; k < 340; k++) {
    nowUs = k * dtUs;
    const repA = rA.stepDeterministic({ tShowUs: nowUs, dtS: k === 0 ? 0 : dtS, enabled: true, ladderScale: 1.0 });
    const snap = ctrl.step([repA], nowUs);
    if (!switched && repA.task.phase === 'intake_stalled') {
      const res = ctrl.applyKeypadAction({
        kind: 'cancel_intake_and_switch_task',
        robot: 9001,
        targetTask: {
          taskId: 'fallback-return-9001',
          taskKind: 'return_standby',
          // 故意不传 trajectory，验证 FakeRobot 自当前位姿平滑构造兜底路线
        },
        issuedAtUs: nowUs,
      });
      assert.equal(res.ok, true);
      switched = true;
    }
    rA.applyDispatchCommand(snap.commands[9001]!);
  }

  assert.equal(switched, true);
  const endA = rA.getDispatchReport(nowUs);
  assert.equal(endA.task.taskId, 'fallback-return-9001');
  assert.equal(endA.task.intakeActive, false);
  assert.equal(endA.task.phase, 'completed');
  const fb = plan.scripts.get(9001)!.fallbackTargetPoint;
  assert.ok(Math.hypot(endA.pose.xM - fb.xM, endA.pose.yM - fb.yM) < 0.08);
});

test('FakeRobot 组合闭环（combined）：先冲突让行续行，再吸球失败一键取消换任务', () => {
  const plan = buildScenarioPlan('combined', [9001, 9002], 42);
  const rA = new FakeRobot({
    team: 9001,
    host: '127.0.0.1',
    port: 0,
    freeRun: false,
    autoTick: false,
    scenario: plan.scripts.get(9001)!,
  });
  const rB = new FakeRobot({
    team: 9002,
    host: '127.0.0.1',
    port: 0,
    freeRun: false,
    autoTick: false,
    scenario: plan.scripts.get(9002)!,
  });
  const ctrl = new DispatchController();

  const dtS = 0.05;
  const dtUs = 50_000;
  let prioritySent = false;
  let bResumed = false;
  let switchedSent = false;
  let nowUs = 0;

  for (let k = 0; k < 600; k++) {
    nowUs = k * dtUs;
    const repA = rA.stepDeterministic({ tShowUs: nowUs, dtS, enabled: true, ladderScale: 1.0 });
    const repB = rB.stepDeterministic({ tShowUs: nowUs, dtS, enabled: true, ladderScale: 1.0 });
    const snap = ctrl.step([repA, repB], nowUs);

    if (!prioritySent && snap.conflicts[0]?.phase === 'holding') {
      assert.equal(
        ctrl.applyKeypadAction({ kind: 'assign_priority', priorityRobot: 9001, issuedAtUs: nowUs }).ok,
        true,
      );
      prioritySent = true;
    }
    if (snap.events.some((e) => e.type === 'yield_auto_resumed' && e.robot === 9002)) {
      bResumed = true;
    }
    if (!switchedSent && repA.task.phase === 'intake_stalled') {
      const target = buildSwitchTaskFromPose({
        robot: 9001,
        taskId: 'return-stage-9001',
        taskKind: 'return_standby',
        from: { xM: repA.pose.xM, yM: repA.pose.yM },
        to: { xM: 4.0, yM: 2.6 },
        startAtUs: nowUs,
        revision: repA.trajectory.revision + 1,
        speedMps: 1.0,
      });
      assert.equal(
        ctrl.applyKeypadAction({
          kind: 'cancel_intake_and_switch_task',
          robot: 9001,
          targetTask: target,
          issuedAtUs: nowUs,
        }).ok,
        true,
      );
      switchedSent = true;
    }

    rA.applyDispatchCommand(snap.commands[9001]!);
    rB.applyDispatchCommand(snap.commands[9002]!);
  }

  assert.equal(prioritySent, true);
  assert.equal(bResumed, true);
  assert.equal(switchedSent, true);
  const endA = rA.getDispatchReport(nowUs);
  const endB = rB.getDispatchReport(nowUs);
  assert.equal(endA.task.taskKind, 'return_standby');
  assert.equal(endA.task.intakeActive, false);
  assert.equal(endA.task.phase, 'completed');
  assert.ok(Math.hypot(endA.pose.xM - 4.0, endA.pose.yM - 2.6) < 0.08);
  assert.ok(Math.abs(endB.pose.xM - 4.2) < 0.08 && Math.abs(endB.pose.yM - 1.0) < 1e-6);
});

test('真实 NT4 WebSocket + 真实 LogicalDs UDP 闭环（隔离端口）：视觉改线让行、取消吸球换任务与急停隔离', async () => {
  // 隔离端口段 25801/25802（NT4）、25101/25102（Robot DS）、25001/25002（Logical DS）
  const ntPortA = 25801;
  const ntPortB = 25802;
  const rDsPortA = 25101;
  const rDsPortB = 25102;
  const lDsPortA = 25001;
  const lDsPortB = 25002;

  const plan = buildScenarioPlan('combined', [9001, 9002], 42);
  const robotA = new FakeRobot({
    team: 9001,
    host: '127.0.0.1',
    port: ntPortA,
    dsPort: rDsPortA,
    freeRun: false,
    scenario: plan.scripts.get(9001)!,
  });
  const robotB = new FakeRobot({
    team: 9002,
    host: '127.0.0.1',
    port: ntPortB,
    dsPort: rDsPortB,
    freeRun: false,
    scenario: plan.scripts.get(9002)!,
  });

  const dsA = new LogicalDs({
    team: 9001,
    localAddress: '127.0.0.1',
    robotAddress: '127.0.0.1',
    controlPort: lDsPortA,
    robotPort: rDsPortA,
    statusPort: null,
  });
  const dsB = new LogicalDs({
    team: 9002,
    localAddress: '127.0.0.1',
    robotAddress: '127.0.0.1',
    controlPort: lDsPortB,
    robotPort: rDsPortB,
    statusPort: null,
  });

  const ntLink = createNtLink();
  const dispA = new DispatchNtClient(`ws://127.0.0.1:${ntPortA}`, 9001);
  const dispB = new DispatchNtClient(`ws://127.0.0.1:${ntPortB}`, 9002);
  let clockIv: NodeJS.Timeout | null = null;
  let dispatchIv: NodeJS.Timeout | null = null;

  try {
    await robotA.start();
    await robotB.start();
    await dsA.start();
    await dsB.start();

    const connA = await ntLink.connectRobot(9001, `127.0.0.1:${ntPortA}`);
    const connB = await ntLink.connectRobot(9002, `127.0.0.1:${ntPortB}`);
    await dispA.connect();
    await dispB.connect();

    let healthAEnabled = false;
    let healthBEnabled = false;
    connA.onHealth((h) => {
      healthAEnabled = h.enabled;
    });
    connB.onHealth((h) => {
      healthBEnabled = h.enabled;
    });

    dsA.enableAutonomous();
    dsB.enableAutonomous();
    assert.equal(await waitUntil(() => healthAEnabled && healthBEnabled, 2000), true, '双车 DS 必须使能');

    connA.publishLadder(LADDER_SCALE.P3);
    connB.publishLadder(LADDER_SCALE.P3);
    connA.sendCommand({
      kind: 'arm',
      showId: 'stage4-sim',
      segmentId: 0,
      path: trajectoryToShowPath(plan.scripts.get(9001)!.plannedTrajectory),
    });
    connB.sendCommand({
      kind: 'arm',
      showId: 'stage4-sim',
      segmentId: 0,
      path: trajectoryToShowPath(plan.scripts.get(9002)!.plannedTrajectory),
    });
    await sleep(100);
    connA.sendCommand({ kind: 'start', showId: 'stage4-sim', tStartShowUs: 0 });
    connB.sendCommand({ kind: 'start', showId: 'stage4-sim', tStartShowUs: 0 });

    const ctrl = new DispatchController({ clearConfirmMs: 100 });
    const startMs = performance.now();
    const getShowUs = (): number => Math.round((performance.now() - startMs) * 1000);

    clockIv = setInterval(() => {
      const tShowUs = getShowUs();
      const sample = { tMonotonicUs: performance.now() * 1000, tShowUs, running: true };
      connA.publishClock(sample);
      connB.publishClock(sample);
    }, 80);

    let sawHolding = false;
    let sawAutoResumeB = false;
    let sawIntakeStalled = false;
    let switchDispatched = false;
    let estopTested = false;
    let estopViolatedAutoResume = false;

    dispatchIv = setInterval(() => {
      const r1: RobotDispatchReport | null = dispA.report;
      const r2: RobotDispatchReport | null = dispB.report;
      if (!r1 || !r2) return;
      const nowUs = getShowUs();
      const snap = ctrl.step([r1, r2], nowUs);

      if (snap.conflicts[0]?.phase === 'holding' && !sawHolding) {
        sawHolding = true;
        ctrl.applyKeypadAction({ kind: 'assign_priority', priorityRobot: 9001, issuedAtUs: nowUs });
      }
      if (snap.events.some((e) => e.type === 'yield_auto_resumed' && e.robot === 9002)) {
        sawAutoResumeB = true;
      }
      if (r1.task.phase === 'intake_stalled' && !switchDispatched) {
        sawIntakeStalled = true;
        switchDispatched = true;
        const target = buildSwitchTaskFromPose({
          robot: 9001,
          taskId: 'live-nt-alt-9001',
          taskKind: 'alternate_show',
          from: { xM: r1.pose.xM, yM: r1.pose.yM },
          to: { xM: 4.0, yM: 2.6 },
          startAtUs: nowUs,
          revision: r1.trajectory.revision + 1,
          speedMps: 1.2,
        });
        ctrl.applyKeypadAction({
          kind: 'cancel_intake_and_switch_task',
          robot: 9001,
          targetTask: target,
          issuedAtUs: nowUs,
        });
      }
      if (estopTested && snap.events.some((e) => e.type === 'yield_auto_resumed')) {
        estopViolatedAutoResume = true;
      }

      if (snap.commands[9001]) dispA.sendDispatchCommand(snap.commands[9001]!);
      if (snap.commands[9002]) dispB.sendDispatchCommand(snap.commands[9002]!);
    }, 50);

    // 等待：1) 视觉改线冲突→双车稳停→指定 9001 先行→9002 自动续行
    assert.equal(await waitUntil(() => sawHolding, 7000), true, '实网应观测到无按键稳停 holding');
    assert.equal(await waitUntil(() => sawAutoResumeB, 9000), true, '实网 9001 通过后 9002 必须自动续行');

    // 等待：2) 9001 抵达球位→吸球失败→实网取消吸球并切换任务开始行驶
    assert.equal(await waitUntil(() => sawIntakeStalled && switchDispatched, 8000), true, '实网应观测到吸球失败并下发切换');
    assert.equal(
      await waitUntil(
        () => dispA.report?.task.taskId === 'live-nt-alt-9001' && dispA.report?.task.intakeActive === false,
        3000,
      ),
      true,
      '实网 9001 必须停吸球并切入目标任务',
    );

    // 验证：3) 实网触发 DS 急停 + 调度急停，确保严禁自动恢复
    estopTested = true;
    dsB.estop();
    ctrl.applyKeypadAction({ kind: 'global_estop', issuedAtUs: getShowUs() });
    assert.equal(
      await waitUntil(() => dispB.report?.estopped === true && dispB.report?.speedMps === 0, 2000),
      true,
      '实网 DS 急停必须立即生效并停速',
    );
    await sleep(400);
    assert.equal(estopViolatedAutoResume, false);
    assert.equal(ctrl.getSnapshot()?.commands[9002]?.directive, 'estop_locked');
  } finally {
    if (dispatchIv) clearInterval(dispatchIv);
    if (clockIv) clearInterval(clockIv);
    await dispA.close();
    await dispB.close();
    ntLink.closeAll();
    await dsA.stop();
    await dsB.stop();
    await robotA.stop();
    await robotB.stop();
  }
});
