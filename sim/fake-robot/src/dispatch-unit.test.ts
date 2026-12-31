/**
 * §10.26 冲突预测、让行状态机、急停隔离与按键板取消吸球换任务的确定性单元测试。
 *
 * 运行：node --test src/dispatch-unit.test.ts（或 npm test -w @roboatc/fake-robot）
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildLinearTrajectory,
  DEFAULT_DISPATCH_CONFIG,
  DispatchController,
  obbIntersects,
  parseKeypadAction,
  parseRobotDispatchCommand,
  parseRobotDispatchReport,
  poseToInflatedOBB,
  predictFleetConflicts,
  predictPairConflict,
  sampleTrajectoryAt,
  trajectoryArcLengthM,
  trajectorySpeedAtMps,
  validateTrajectory,
  type DispatchConfig,
  type DispatchTrajectory,
  type RobotDispatchCommand,
  type RobotDispatchReport,
  type RobotId,
  type RobotTaskState,
} from '@roboatc/show-protocol';

/** 确定性虚拟小车：按控制器下发的 speedScale 沿原轨推进（绝不改道），供纯状态机单测使用 */
interface MockCar {
  robot: RobotId;
  trajectory: DispatchTrajectory;
  pathTimeUs: number;
  speedMps: number;
  enabled: boolean;
  estopped: boolean;
  task: RobotTaskState;
  lastCmd: RobotDispatchCommand | null;
}

function makeCar(
  robot: RobotId,
  trajectory: DispatchTrajectory,
  taskOverride?: Partial<RobotTaskState>,
): MockCar {
  return {
    robot,
    trajectory,
    pathTimeUs: trajectory.points[0]!.tShowUs,
    speedMps: trajectory.maxSpeedMps ?? 1.0,
    enabled: true,
    estopped: false,
    task: {
      taskId: trajectory.taskId ?? `task-${robot}`,
      taskKind: trajectory.source === 'visual_reroute' ? 'vision_pickup' : 'show_path',
      phase: trajectory.source === 'visual_reroute' ? 'vision_rerouting' : 'following_route',
      intakeActive: false,
      targetBall: null,
      intakeFault: null,
      lastCancelledTaskId: null,
      updatedAtUs: 0,
      ...(taskOverride ?? {}),
    },
    lastCmd: null,
  };
}

function carToReport(car: MockCar, nowUs: number): RobotDispatchReport {
  const pose = sampleTrajectoryAt(car.trajectory, car.pathTimeUs)!;
  return {
    robot: car.robot,
    tShowUs: nowUs,
    pose: { tShowUs: nowUs, xM: pose.xM, yM: pose.yM, headingRad: pose.headingRad },
    pathTimeUs: Math.round(car.pathTimeUs),
    speedMps: car.speedMps,
    enabled: car.enabled && !car.estopped,
    estopped: car.estopped,
    trajectory: car.trajectory,
    task: { ...car.task },
  };
}

function advanceCar(car: MockCar, cmd: RobotDispatchCommand, dtS: number, nowUs: number): void {
  car.lastCmd = cmd;
  if (cmd.taskSwitch) {
    car.task = {
      taskId: cmd.taskSwitch.targetTaskId,
      taskKind: cmd.taskSwitch.targetTaskKind,
      phase: 'switched_task',
      intakeActive: false,
      targetBall: null,
      intakeFault: null,
      lastCancelledTaskId: cmd.taskSwitch.cancelTaskId,
      updatedAtUs: nowUs,
    };
    if (cmd.taskSwitch.trajectory) {
      car.trajectory = cmd.taskSwitch.trajectory;
      car.pathTimeUs = car.trajectory.points[0]!.tShowUs;
    }
  }

  const blocked =
    car.estopped ||
    !car.enabled ||
    cmd.directive === 'estop_locked' ||
    cmd.directive === 'single_stop_locked' ||
    cmd.directive === 'yield_hold' ||
    car.task.phase === 'intaking' ||
    car.task.phase === 'intake_stalled' ||
    car.task.phase === 'cancelling_intake';

  const scale = blocked ? 0 : cmd.speedScale;
  const minT = car.trajectory.points[0]!.tShowUs;
  const maxT = car.trajectory.points[car.trajectory.points.length - 1]!.tShowUs;
  if (scale > 0) {
    car.pathTimeUs = Math.max(minT, Math.min(maxT, car.pathTimeUs + dtS * 1e6 * scale));
    const segV = trajectorySpeedAtMps(car.trajectory, car.pathTimeUs);
    car.speedMps = car.pathTimeUs >= maxT ? 0 : segV * scale;
  } else {
    car.speedMps = 0;
  }
}

/** 构造在 (0, 0) 于 t=4.0s 垂直正交冲突的双车轨迹 */
function makeOrthogonalCrossingCars(speedA = 1.0, speedB = 1.0): { carA: MockCar; carB: MockCar } {
  const distA = speedA * 4.0;
  const distB = speedB * 4.0;
  const trajA = buildLinearTrajectory({
    robot: 9001,
    source: 'visual_reroute',
    revision: 2,
    startAtUs: 0,
    from: { xM: -distA, yM: 0 },
    to: { xM: distA, yM: 0 },
    speedMps: speedA,
    taskId: 'yolo-pickup-9001',
  });
  const trajB = buildLinearTrajectory({
    robot: 9002,
    source: 'planned',
    revision: 1,
    startAtUs: 0,
    from: { xM: 0, yM: -distB },
    to: { xM: 0, yM: distB },
    speedMps: speedB,
    taskId: 'show-9002',
  });
  return { carA: makeCar(9001, trajA), carB: makeCar(9002, trajB) };
}

test('几何与轨迹数学：OBB-SAT 旋转投影、插值、弧长与速度精确校验', () => {
  // 0.9×0.8m 两平行 45° 旋转矩形沿 x 轴分离：沿宽法向轴精确接触边界为 width * sqrt(2) = 0.80 * √2 ≈ 1.1314m
  // （验证精确 SAT 优于外接圆 1.204m 近似：1.10m 相交、1.15m 精确分离）
  const obbA = poseToInflatedOBB({ xM: 0, yM: 0, headingRad: Math.PI / 4 }, undefined, 0);
  const obbTouch = poseToInflatedOBB({ xM: 1.1, yM: 0, headingRad: Math.PI / 4 }, undefined, 0);
  const obbSep = poseToInflatedOBB({ xM: 1.15, yM: 0, headingRad: Math.PI / 4 }, undefined, 0);
  assert.equal(obbIntersects(obbA, obbTouch), true);
  assert.equal(obbIntersects(obbA, obbSep), false);

  // 正交姿态（45° vs 0°）：x 轴精确接触边界 = (0.45+0.40)*cos45° + 0.45 ≈ 1.0510m
  const obbAxisHit = poseToInflatedOBB({ xM: 1.03, yM: 0, headingRad: 0 }, undefined, 0);
  const obbAxisMiss = poseToInflatedOBB({ xM: 1.08, yM: 0, headingRad: 0 }, undefined, 0);
  assert.equal(obbIntersects(obbA, obbAxisHit), true);
  assert.equal(obbIntersects(obbA, obbAxisMiss), false);

  const traj = buildLinearTrajectory({
    robot: 9001,
    source: 'planned',
    revision: 1,
    startAtUs: 1_000_000,
    from: { xM: -2, yM: 1 },
    to: { xM: 2, yM: 1 },
    speedMps: 2.0,
    steps: 4,
  });
  const mid = sampleTrajectoryAt(traj, 2_000_000)!;
  assert.ok(Math.abs(mid.xM - 0) < 1e-6);
  assert.ok(Math.abs(mid.yM - 1) < 1e-6);
  assert.ok(Math.abs(mid.headingRad - 0) < 1e-6);
  assert.ok(Math.abs(trajectoryArcLengthM(traj, 1_000_000, 2_500_000) - 3.0) < 1e-6);
  assert.ok(Math.abs(trajectorySpeedAtMps(traj, 1_500_000) - 2.0) < 1e-6);
});

test('外部输入容错校验：坏轨迹、非法速度倍率与缺确认急停复位一律拒绝', () => {
  assert.notEqual(
    validateTrajectory({
      robot: 9001,
      source: 'planned',
      revision: 1,
      updatedAtUs: 0,
      points: [
        { xM: 0, yM: 0, headingRad: 0, tShowUs: 2_000_000 },
        { xM: 1, yM: 0, headingRad: 0, tShowUs: 1_000_000 }, // 时间倒流
      ],
    }),
    null,
  );
  assert.notEqual(
    validateTrajectory({
      robot: 9001,
      source: 'planned',
      revision: 1,
      updatedAtUs: 0,
      points: [{ xM: Number.NaN, yM: 0, headingRad: 0, tShowUs: 0 }],
    }),
    null,
  );

  assert.equal(parseRobotDispatchReport('{broken json').ok, false);
  assert.equal(
    parseRobotDispatchCommand({
      robot: 9001,
      seq: 1,
      issuedAtUs: 0,
      directive: 'proceed',
      speedScale: 1.5, // 超界
      conflictId: null,
      yieldRole: 'none',
    }).ok,
    false,
  );
  assert.equal(
    parseKeypadAction({
      kind: 'clear_global_estop',
      issuedAtUs: 1000,
      // 缺少 confirmed
    }).ok,
    false,
  );
  assert.equal(
    parseKeypadAction({
      kind: 'cancel_intake_and_switch_task',
      robot: 9001,
      issuedAtUs: 1000,
      targetTask: { taskId: 't2', taskKind: 'vision_pickup' }, // 禁止切换为视觉捡球
    }).ok,
    false,
  );
});

test('冲突预测：正交同时抵达精确预警、错时交叉零误报、输入顺序无关', () => {
  const { carA, carB } = makeOrthogonalCrossingCars(1.0, 1.0);
  const c1 = predictPairConflict(
    { robot: 9001, pathTimeUs: 0, trajectory: carA.trajectory },
    { robot: 9002, pathTimeUs: 0, trajectory: carB.trajectory },
    0,
  );
  const c2 = predictPairConflict(
    { robot: 9002, pathTimeUs: 0, trajectory: carB.trajectory },
    { robot: 9001, pathTimeUs: 0, trajectory: carA.trajectory },
    0,
  );
  assert.ok(c1 !== null && c2 !== null);
  assert.equal(c1.id, 'conflict:9001-9002');
  assert.deepEqual(c1, c2);
  assert.ok(Math.abs(c1.conflictPoint.xM) < 0.15 && Math.abs(c1.conflictPoint.yM) < 0.15);
  assert.equal(c1.triggerSource, 'visual_reroute');
  // 入口约在距中心 ~0.6m（底盘+余量）前，4.0s 中心交汇 → ETA 约 2.7~3.5s
  assert.ok(c1.etaMs >= 2000 && c1.etaMs <= 3600, `实际 etaMs=${c1.etaMs}`);
  assert.ok(c1.distanceToConflictAM > 2.0 && c1.distanceToConflictBM > 2.0);

  // §10.26：两条路线虽在 (0, 0) 交叉，但 B 晚 4.0s 通过（远超 timeBufferMs=350ms）→ 必须零误报
  const trajBLate = buildLinearTrajectory({
    robot: 9002,
    source: 'planned',
    revision: 1,
    startAtUs: 4_000_000,
    from: { xM: 0, yM: -4 },
    to: { xM: 0, yM: 4 },
    speedMps: 1.0,
  });
  const staggered = predictFleetConflicts(
    [
      { robot: 9001, pathTimeUs: 0, trajectory: carA.trajectory },
      { robot: 9002, pathTimeUs: 0, trajectory: trajBLate },
    ],
    0,
  );
  assert.equal(staggered.length, 0);
});

test('无人指定先行车：冲突双车渐进减速并在进入冲突区前稳停等待，绝不自改道或抢定先后', () => {
  const ctrl = new DispatchController();
  const { carA, carB } = makeOrthogonalCrossingCars(1.0, 1.0);
  const dtUs = 50_000;
  const scalesA: number[] = [];
  const scalesB: number[] = [];
  let sawDecelEvent = false;
  let sawHoldEvent = false;
  let initialConflictEntryA = 0;
  let initialConflictEntryB = 0;

  for (let stepIdx = 0; stepIdx <= 220; stepIdx++) {
    const nowUs = stepIdx * dtUs;
    const snap = ctrl.step([carToReport(carA, nowUs), carToReport(carB, nowUs)], nowUs);
    if (stepIdx === 0) {
      assert.equal(snap.conflicts.length, 1);
      initialConflictEntryA = snap.conflicts[0]!.entryPointA.xM;
      initialConflictEntryB = snap.conflicts[0]!.entryPointB.yM;
    }
    for (const ev of snap.events) {
      if (ev.type === 'deceleration_started') sawDecelEvent = true;
      if (ev.type === 'yield_hold_reached') sawHoldEvent = true;
    }
    const cmdA = snap.commands[9001]!;
    const cmdB = snap.commands[9002]!;
    scalesA.push(cmdA.speedScale);
    scalesB.push(cmdB.speedScale);

    // 全程绝不抢定先后
    assert.equal(snap.conflicts.length, 1);
    assert.equal(snap.conflicts[0]!.priorityRobot, null);
    assert.equal(snap.conflicts[0]!.yieldingRobot, null);

    advanceCar(carA, cmdA, dtUs / 1e6, nowUs);
    advanceCar(carB, cmdB, dtUs / 1e6, nowUs);

    // 全程绝不偏离原路线（yA 恒为 0，xB 恒为 0）
    const pA = sampleTrajectoryAt(carA.trajectory, carA.pathTimeUs)!;
    const pB = sampleTrajectoryAt(carB.trajectory, carB.pathTimeUs)!;
    assert.ok(Math.abs(pA.yM) < 1e-6);
    assert.ok(Math.abs(pB.xM) < 1e-6);
    // 绝不闯入冲突包络
    assert.equal(
      obbIntersects(
        poseToInflatedOBB(pA, undefined, DEFAULT_DISPATCH_CONFIG.safetyMarginM),
        poseToInflatedOBB(pB, undefined, DEFAULT_DISPATCH_CONFIG.safetyMarginM),
      ),
      false,
    );
  }

  assert.equal(sawDecelEvent, true);
  assert.equal(sawHoldEvent, true);
  // 渐进减速检验：存在多帧处于 (0.05, 0.95) 区间且速度倍率单调非增
  const intermediateA = scalesA.filter((s) => s > 0.05 && s < 0.95).length;
  const intermediateB = scalesB.filter((s) => s > 0.05 && s < 0.95).length;
  assert.ok(intermediateA >= 10, `A 渐进减速帧数过少: ${intermediateA}`);
  assert.ok(intermediateB >= 10, `B 渐进减速帧数过少: ${intermediateB}`);
  for (let i = 1; i < scalesA.length; i++) {
    assert.ok(scalesA[i]! <= scalesA[i - 1]! + 1e-9, 'A 速度倍率在等待期间不得回升');
    assert.ok(scalesB[i]! <= scalesB[i - 1]! + 1e-9, 'B 速度倍率在等待期间不得回升');
  }
  // 最终双车均稳停在冲突入口前（未越过 entryPoint 且留有 stopBufferM 附近安全余量）
  const finalSnap = ctrl.getSnapshot()!;
  assert.equal(finalSnap.conflicts[0]!.phase, 'holding');
  assert.equal(finalSnap.commands[9001]!.directive, 'yield_hold');
  assert.equal(finalSnap.commands[9002]!.directive, 'yield_hold');
  assert.equal(finalSnap.commands[9001]!.speedScale, 0);
  assert.equal(finalSnap.commands[9002]!.speedScale, 0);
  const stopA = sampleTrajectoryAt(carA.trajectory, carA.pathTimeUs)!;
  const stopB = sampleTrajectoryAt(carB.trajectory, carB.pathTimeUs)!;
  assert.ok(stopA.xM < initialConflictEntryA - 0.3, `A 停车点 ${stopA.xM} 应早于冲突入口 ${initialConflictEntryA}`);
  assert.ok(stopB.yM < initialConflictEntryB - 0.3, `B 停车点 ${stopB.yM} 应早于冲突入口 ${initialConflictEntryB}`);
});

test('非对称车速（快车 1.8m/s vs 慢车 0.7m/s）无人指定先行时同样稳停不自解除', () => {
  const ctrl = new DispatchController();
  const { carA, carB } = makeOrthogonalCrossingCars(1.8, 0.7);
  const dtUs = 50_000;
  for (let k = 0; k <= 240; k++) {
    const nowUs = k * dtUs;
    const snap = ctrl.step([carToReport(carA, nowUs), carToReport(carB, nowUs)], nowUs);
    assert.equal(snap.conflicts.length, 1, `第 ${k} 步冲突不应因非对称减速自解除`);
    assert.equal(snap.conflicts[0]!.priorityRobot, null);
    advanceCar(carA, snap.commands[9001]!, dtUs / 1e6, nowUs);
    advanceCar(carB, snap.commands[9002]!, dtUs / 1e6, nowUs);
  }
  const last = ctrl.getSnapshot()!;
  assert.equal(last.conflicts[0]!.phase, 'holding');
  assert.equal(last.commands[9001]!.speedScale, 0);
  assert.equal(last.commands[9002]!.speedScale, 0);
});

test('双车稳停后按键板指定先行车（对称测 A 先行与 B 先行）：先行通过解除后，后行车自动沿原路线继续', () => {
  for (const priorityRobot of [9001, 9002] as const) {
    const yieldingRobot = priorityRobot === 9001 ? 9002 : 9001;
    const ctrl = new DispatchController();
    const { carA, carB } = makeOrthogonalCrossingCars(1.0, 1.0);
    const dtUs = 50_000;
    let nowUs = 0;

    // 阶段 1：推进直至双车稳停在 holding
    let holdingReached = false;
    for (let k = 0; k < 200; k++) {
      nowUs = k * dtUs;
      const snap = ctrl.step([carToReport(carA, nowUs), carToReport(carB, nowUs)], nowUs);
      advanceCar(carA, snap.commands[9001]!, dtUs / 1e6, nowUs);
      advanceCar(carB, snap.commands[9002]!, dtUs / 1e6, nowUs);
      if (snap.conflicts[0]?.phase === 'holding') {
        holdingReached = true;
        break;
      }
    }
    assert.equal(holdingReached, true);
    const holdPathTimeYield = (yieldingRobot === 9001 ? carA : carB).pathTimeUs;

    // 阶段 2：按键板指定 priorityRobot 先行
    const res = ctrl.applyKeypadAction({
      kind: 'assign_priority',
      priorityRobot,
      issuedAtUs: nowUs,
      operatorId: 'op-keypad-1',
    });
    assert.equal(res.ok, true);

    // 阶段 3：继续推进，不再按任何按键——验证先行通过期间后车严格保持静止，冲突解除后后车自动续行至终点
    let cleared = false;
    let autoResumed = false;
    let minSepM = Infinity;

    for (let k = 0; k < 400; k++) {
      nowUs += dtUs;
      const snap = ctrl.step([carToReport(carA, nowUs), carToReport(carB, nowUs)], nowUs);
      const yieldCmd = snap.commands[yieldingRobot]!;

      for (const ev of snap.events) {
        if (ev.type === 'conflict_cleared') cleared = true;
        if (ev.type === 'yield_auto_resumed' && ev.robot === yieldingRobot) autoResumed = true;
      }

      if (!cleared) {
        // 冲突解除前，后行车必须稳停不动
        assert.equal(yieldCmd.speedScale, 0);
        assert.equal(yieldCmd.directive, 'yield_hold');
        const curYieldPt = (yieldingRobot === 9001 ? carA : carB).pathTimeUs;
        assert.equal(curYieldPt, holdPathTimeYield);
      }

      advanceCar(carA, snap.commands[9001]!, dtUs / 1e6, nowUs);
      advanceCar(carB, snap.commands[9002]!, dtUs / 1e6, nowUs);

      const pA = sampleTrajectoryAt(carA.trajectory, carA.pathTimeUs)!;
      const pB = sampleTrajectoryAt(carB.trajectory, carB.pathTimeUs)!;
      minSepM = Math.min(minSepM, Math.hypot(pA.xM - pB.xM, pA.yM - pB.yM));
      // 严禁偏离原路线
      assert.ok(Math.abs(pA.yM) < 1e-6);
      assert.ok(Math.abs(pB.xM) < 1e-6);
    }

    assert.equal(cleared, true, `priority=${priorityRobot} 后冲突必须解除`);
    assert.equal(autoResumed, true, `priority=${priorityRobot} 后让行车必须自动续行`);
    assert.ok(minSepM > 1.0, `全程最小中心距 ${minSepM.toFixed(3)}m 必须保持安全间距`);

    // 双车均沿原路线完成到各自终点 (+4, 0) 与 (0, +4)
    const endA = sampleTrajectoryAt(carA.trajectory, carA.pathTimeUs)!;
    const endB = sampleTrajectoryAt(carB.trajectory, carB.pathTimeUs)!;
    assert.ok(Math.abs(endA.xM - 4.0) < 0.05 && Math.abs(endA.yM) < 1e-6);
    assert.ok(Math.abs(endB.yM - 4.0) < 0.05 && Math.abs(endB.xM) < 1e-6);
  }
});

test('提前按键指定先行车（预警阶段）：先行车零停车直接通过，后车让行后自动续行', () => {
  const ctrl = new DispatchController();
  // 6.0m 远距出发（ETA ≈ 4.9s > decelLeadMs=3.2s），确保第 0 步处于纯预警阶段 warning
  const trajA = buildLinearTrajectory({
    robot: 9001,
    source: 'visual_reroute',
    revision: 2,
    startAtUs: 0,
    from: { xM: -6, yM: 0 },
    to: { xM: 6, yM: 0 },
    speedMps: 1.0,
    taskId: 'yolo-pickup-9001',
  });
  const trajB = buildLinearTrajectory({
    robot: 9002,
    source: 'planned',
    revision: 1,
    startAtUs: 0,
    from: { xM: 0, yM: -6 },
    to: { xM: 0, yM: 6 },
    speedMps: 1.0,
    taskId: 'show-9002',
  });
  const carA = makeCar(9001, trajA);
  const carB = makeCar(9002, trajB);
  const dtUs = 50_000;

  // 第 0 步处于纯 warning 阶段（未减速），立即按按键板指定 A 先行
  const snap0 = ctrl.step([carToReport(carA, 0), carToReport(carB, 0)], 0);
  assert.equal(snap0.conflicts[0]!.phase, 'warning');
  assert.equal(snap0.commands[9001]!.speedScale, 1.0);
  assert.equal(snap0.commands[9002]!.speedScale, 1.0);
  const assign = ctrl.applyKeypadAction({
    kind: 'assign_priority',
    priorityRobot: 9001,
    conflictId: snap0.conflicts[0]!.id,
    issuedAtUs: 0,
  });
  assert.equal(assign.ok, true);

  let minScaleA = 1;
  let sawYieldHoldB = false;
  let sawResumeB = false;

  for (let k = 1; k <= 440; k++) {
    const nowUs = k * dtUs;
    const snap = ctrl.step([carToReport(carA, nowUs), carToReport(carB, nowUs)], nowUs);
    minScaleA = Math.min(minScaleA, snap.commands[9001]!.speedScale);
    if (snap.commands[9002]!.directive === 'yield_hold') sawYieldHoldB = true;
    if (snap.events.some((e) => e.type === 'yield_auto_resumed' && e.robot === 9002)) {
      sawResumeB = true;
    }
    advanceCar(carA, snap.commands[9001]!, dtUs / 1e6, nowUs);
    advanceCar(carB, snap.commands[9002]!, dtUs / 1e6, nowUs);
  }

  assert.equal(minScaleA, 1.0, '提前获先行权的 A 车全程无需减速');
  assert.equal(sawYieldHoldB, true);
  assert.equal(sawResumeB, true);
});

test('安全红线：急停严禁适用自动继续、二次点击绝不复位、缺确认复位拒绝、单机停止隔离', () => {
  const ctrl = new DispatchController();
  const { carA, carB } = makeOrthogonalCrossingCars(1.0, 1.0);
  const dtUs = 50_000;
  let nowUs = 0;

  // 进入 priority_granted 且 B 处于 yield_hold
  for (let k = 0; k < 160; k++) {
    nowUs = k * dtUs;
    const snap = ctrl.step([carToReport(carA, nowUs), carToReport(carB, nowUs)], nowUs);
    advanceCar(carA, snap.commands[9001]!, dtUs / 1e6, nowUs);
    advanceCar(carB, snap.commands[9002]!, dtUs / 1e6, nowUs);
    if (snap.conflicts[0]?.phase === 'holding') break;
  }
  ctrl.applyKeypadAction({ kind: 'assign_priority', priorityRobot: 9001, issuedAtUs: nowUs });
  nowUs += dtUs;
  let snap = ctrl.step([carToReport(carA, nowUs), carToReport(carB, nowUs)], nowUs);
  assert.equal(snap.commands[9002]!.directive, 'yield_hold');

  // 触发全场急停（无论按键板当前选了哪台车，均锁死全场）
  const e1 = ctrl.applyKeypadAction({ kind: 'global_estop', issuedAtUs: nowUs, operatorId: 'director' });
  assert.equal(e1.ok, true);
  assert.equal(ctrl.isGlobalEstopLatched(), true);

  // 二次点击急停严禁复位急停！
  const e2 = ctrl.applyKeypadAction({ kind: 'global_estop', issuedAtUs: nowUs + 10_000, operatorId: 'backstage' });
  assert.equal(e2.ok, true);
  assert.equal(ctrl.isGlobalEstopLatched(), true);

  // 无确认复位急停必须被拒
  const badClear = ctrl.applyKeypadAction({
    kind: 'clear_global_estop',
    confirmed: false,
    issuedAtUs: nowUs + 20_000,
  });
  assert.equal(badClear.ok, false);
  assert.equal(ctrl.isGlobalEstopLatched(), true);

  // 急停期间指定先行与换任务必须全部被拒
  assert.equal(
    ctrl.applyKeypadAction({ kind: 'assign_priority', priorityRobot: 9001, issuedAtUs: nowUs + 30_000 }).ok,
    false,
  );

  // 即使将 A 车直接挪离现场（冲突彻底消失），B 车也严禁自动继续！
  carA.pathTimeUs = carA.trajectory.points[carA.trajectory.points.length - 1]!.tShowUs;
  for (let k = 0; k < 40; k++) {
    nowUs += dtUs;
    snap = ctrl.step([carToReport(carA, nowUs), carToReport(carB, nowUs)], nowUs);
    assert.equal(snap.commands[9001]!.directive, 'estop_locked');
    assert.equal(snap.commands[9002]!.directive, 'estop_locked');
    assert.equal(snap.commands[9001]!.speedScale, 0);
    assert.equal(snap.commands[9002]!.speedScale, 0);
    assert.equal(snap.events.some((e) => e.type === 'yield_auto_resumed'), false);
  }

  // 显式 confirmed:true 复位急停后，仍停留在 postEstopHold，严禁由旧让行自动复活行驶！
  const okClear = ctrl.applyKeypadAction({
    kind: 'clear_global_estop',
    confirmed: true,
    issuedAtUs: nowUs,
  });
  assert.equal(okClear.ok, true);
  assert.equal(ctrl.isGlobalEstopLatched(), false);

  for (let k = 0; k < 20; k++) {
    nowUs += dtUs;
    snap = ctrl.step([carToReport(carA, nowUs), carToReport(carB, nowUs)], nowUs);
    assert.equal(snap.commands[9002]!.directive, 'estop_locked');
    assert.equal(snap.commands[9002]!.speedScale, 0);
    assert.equal(snap.events.some((e) => e.type === 'yield_auto_resumed'), false);
  }

  // 只有显式 release_post_estop_hold({ confirmed: true }) 才允许恢复放行
  assert.equal(
    ctrl.applyKeypadAction({ kind: 'release_post_estop_hold', confirmed: false, issuedAtUs: nowUs }).ok,
    false,
  );
  assert.equal(
    ctrl.applyKeypadAction({ kind: 'release_post_estop_hold', confirmed: true, issuedAtUs: nowUs }).ok,
    true,
  );
  nowUs += dtUs;
  snap = ctrl.step([carToReport(carA, nowUs), carToReport(carB, nowUs)], nowUs);
  assert.ok(snap.commands[9002]!.speedScale > 0);
  assert.equal(snap.commands[9002]!.directive, 'proceed');

  // 单机停止隔离验证：停 9002 不影响 9001，且 clear_single_stop 必须显式带 scope: 'single' 与 confirmed: true
  assert.equal(ctrl.applyKeypadAction({ kind: 'single_stop', robot: 9002, scope: 'single', issuedAtUs: nowUs }).ok, true);
  nowUs += dtUs;
  snap = ctrl.step([carToReport(carA, nowUs), carToReport(carB, nowUs)], nowUs);
  assert.equal(snap.commands[9002]!.directive, 'single_stop_locked');
  assert.equal(snap.commands[9002]!.speedScale, 0);
  assert.ok(snap.commands[9001]!.speedScale > 0);
  // 缺 confirmed: true 或错误 scope 的 clear_single_stop 必须被拒绝
  assert.equal(
    ctrl.applyKeypadAction({
      kind: 'clear_single_stop',
      robot: 9002,
      scope: 'single',
      confirmed: false as unknown as true,
      issuedAtUs: nowUs,
    }).ok,
    false,
  );
  assert.equal(
    ctrl.applyKeypadAction({
      kind: 'clear_single_stop',
      robot: 9002,
      scope: 'all' as unknown as 'single',
      confirmed: true,
      issuedAtUs: nowUs,
    }).ok,
    false,
  );
  assert.equal(
    ctrl.applyKeypadAction({
      kind: 'clear_single_stop',
      robot: 9002,
      scope: 'single',
      confirmed: true,
      issuedAtUs: nowUs,
    }).ok,
    true,
  );
});

test('安全红线：单机上报 estopped 后即使冲突解除且机器人清除急停位，仍不自动续行', () => {
  const ctrl = new DispatchController();
  const { carA, carB } = makeOrthogonalCrossingCars(1.0, 1.0);
  const dtUs = 50_000;
  let nowUs = 0;

  for (let k = 0; k < 160; k++) {
    nowUs = k * dtUs;
    const snap = ctrl.step([carToReport(carA, nowUs), carToReport(carB, nowUs)], nowUs);
    advanceCar(carA, snap.commands[9001]!, dtUs / 1e6, nowUs);
    advanceCar(carB, snap.commands[9002]!, dtUs / 1e6, nowUs);
    if (snap.conflicts[0]?.phase === 'holding') break;
  }
  ctrl.applyKeypadAction({ kind: 'assign_priority', priorityRobot: 9001, issuedAtUs: nowUs });

  // 让行车 B 上报本机急停
  carB.estopped = true;
  nowUs += dtUs;
  let snap = ctrl.step([carToReport(carA, nowUs), carToReport(carB, nowUs)], nowUs);
  assert.equal(snap.commands[9002]!.directive, 'estop_locked');

  // A 通过冲突区并移到终点；B 随后本地清除 estopped 位
  carA.pathTimeUs = carA.trajectory.points[carA.trajectory.points.length - 1]!.tShowUs;
  carB.estopped = false;
  for (let k = 0; k < 30; k++) {
    nowUs += dtUs;
    snap = ctrl.step([carToReport(carA, nowUs), carToReport(carB, nowUs)], nowUs);
    assert.equal(snap.commands[9002]!.directive, 'estop_locked');
    assert.equal(snap.commands[9002]!.speedScale, 0);
    assert.equal(snap.events.some((e) => e.type === 'yield_auto_resumed'), false);
  }
});

test('按键板取消吸球并切换其他任务：合法流转、异常拒绝与冲突联动解除', () => {
  const cfg: Partial<DispatchConfig> = { intakeTeardownMs: 100 };
  const ctrl = new DispatchController(cfg);
  const { carA, carB } = makeOrthogonalCrossingCars(1.0, 1.0);
  const dtUs = 50_000;
  let nowUs = 0;

  // 正常巡航车（非吸球任务）禁止执行“取消吸球换任务”
  ctrl.step([carToReport(carA, nowUs), carToReport(carB, nowUs)], nowUs);
  const badNonIntake = ctrl.applyKeypadAction({
    kind: 'cancel_intake_and_switch_task',
    robot: 9002,
    targetTask: { taskId: 'alt-9002', taskKind: 'alternate_show' },
    issuedAtUs: nowUs,
  });
  assert.equal(badNonIntake.ok, false);
  assert.equal(badNonIntake.reason, 'not_in_intake_task');

  // 推进至双车因 A 车视觉改线停在 holding，并模拟 A 车吸球失败（intake_stalled）
  for (let k = 1; k <= 160; k++) {
    nowUs = k * dtUs;
    const snap = ctrl.step([carToReport(carA, nowUs), carToReport(carB, nowUs)], nowUs);
    advanceCar(carA, snap.commands[9001]!, dtUs / 1e6, nowUs);
    advanceCar(carB, snap.commands[9002]!, dtUs / 1e6, nowUs);
    if (snap.conflicts[0]?.phase === 'holding') break;
  }
  carA.task = {
    ...carA.task,
    phase: 'intake_stalled',
    intakeActive: true,
    intakeFault: 'intake_failed_no_game_piece',
    updatedAtUs: nowUs,
  };
  nowUs += dtUs;
  let snap = ctrl.step([carToReport(carA, nowUs), carToReport(carB, nowUs)], nowUs);
  assert.equal(snap.events.some((e) => e.type === 'intake_failed' && e.robot === 9001), true);

  // 按键板下发“取消吸球并切换其他任务”，把 A 从当前停车位撤向远离 B 车道的 (-4.5, -2.5)
  const poseA = sampleTrajectoryAt(carA.trajectory, carA.pathTimeUs)!;
  const switchTraj = buildLinearTrajectory({
    robot: 9001,
    source: 'task_switch',
    revision: 3,
    startAtUs: nowUs,
    from: { xM: poseA.xM, yM: poseA.yM },
    to: { xM: -4.5, yM: -2.5 },
    speedMps: 1.0,
    taskId: 'alt-formation-9001',
  });
  const swRes = ctrl.applyKeypadAction({
    kind: 'cancel_intake_and_switch_task',
    robot: 9001,
    targetTask: {
      taskId: 'alt-formation-9001',
      taskKind: 'alternate_show',
      label: '取消吸球回编队',
      trajectory: switchTraj,
    },
    issuedAtUs: nowUs,
    operatorId: 'op-1',
  });
  assert.equal(swRes.ok, true);

  // 下一步应下发 taskSwitch（stopIntake: true），处于 cancelling_intake 短暂收口（100ms）
  nowUs += dtUs;
  snap = ctrl.step([carToReport(carA, nowUs), carToReport(carB, nowUs)], nowUs);
  assert.ok(snap.commands[9001]!.taskSwitch !== undefined);
  assert.equal(snap.commands[9001]!.taskSwitch!.stopIntake, true);
  assert.equal(snap.commands[9001]!.taskSwitch!.targetTaskId, 'alt-formation-9001');
  assert.equal(snap.tasks[9001]!.intakeActive, false);
  assert.equal(snap.tasks[9001]!.intakeFault, null);
  assert.equal(snap.tasks[9001]!.phase, 'cancelling_intake');
  advanceCar(carA, snap.commands[9001]!, dtUs / 1e6, nowUs);
  advanceCar(carB, snap.commands[9002]!, dtUs / 1e6, nowUs);

  // 继续推进：100ms 后 A 进入 switched_task 驶向新目标；因 A 轨迹已离开冲突区，B 自动沿原路线续行！
  let sawSwitchedA = false;
  let sawDivergedClear = false;
  let sawAutoResumeB = false;
  for (let k = 0; k < 200; k++) {
    nowUs += dtUs;
    const loopSnap = ctrl.step([carToReport(carA, nowUs), carToReport(carB, nowUs)], nowUs);
    if (loopSnap.tasks[9001]!.phase === 'switched_task') sawSwitchedA = true;
    if (loopSnap.events.some((e) => e.type === 'conflict_cleared' && e.reason === 'trajectory_diverged')) {
      sawDivergedClear = true;
    }
    if (loopSnap.events.some((e) => e.type === 'yield_auto_resumed' && e.robot === 9002)) {
      sawAutoResumeB = true;
    }
    advanceCar(carA, loopSnap.commands[9001]!, dtUs / 1e6, nowUs);
    advanceCar(carB, loopSnap.commands[9002]!, dtUs / 1e6, nowUs);
  }
  assert.equal(sawSwitchedA, true);
  assert.equal(sawDivergedClear, true);
  assert.equal(sawAutoResumeB, true);
  const finalA = sampleTrajectoryAt(carA.trajectory, carA.pathTimeUs)!;
  assert.ok(Math.hypot(finalA.xM - -4.5, finalA.yM - -2.5) < 0.05);
});

test('多冲突歧义保护（三车）与完全确定性回放', () => {
  const runOnce = (): string => {
    const ctrl = new DispatchController();
    const tA = buildLinearTrajectory({
      robot: 9001,
      source: 'planned',
      revision: 1,
      startAtUs: 0,
      from: { xM: -3, yM: 0 },
      to: { xM: 3, yM: 0 },
      speedMps: 1.0,
    });
    const tB = buildLinearTrajectory({
      robot: 9002,
      source: 'visual_reroute',
      revision: 2,
      startAtUs: 0,
      from: { xM: 0, yM: -3 },
      to: { xM: 0, yM: 3 },
      speedMps: 1.0,
    });
    const tC = buildLinearTrajectory({
      robot: 9003,
      source: 'planned',
      revision: 1,
      startAtUs: 0,
      from: { xM: 3, yM: -3 },
      to: { xM: -3, yM: 3 },
      speedMps: Math.SQRT2,
    });
    const cA = makeCar(9001, tA);
    const cB = makeCar(9002, tB);
    const cC = makeCar(9003, tC);

    const s0 = ctrl.step([carToReport(cC, 0), carToReport(cA, 0), carToReport(cB, 0)], 0);
    // 9002 同时与 9001、9003 冲突，省略 conflictId 时必须拒绝歧义操作
    assert.ok(s0.conflicts.length >= 2);
    const ambiguous = ctrl.applyKeypadAction({
      kind: 'assign_priority',
      priorityRobot: 9002,
      issuedAtUs: 0,
    });
    assert.equal(ambiguous.ok, false);
    assert.equal(ambiguous.reason, 'ambiguous_conflict_id_required');

    // 显式指定 conflictId 受理成功
    const explicit = ctrl.applyKeypadAction({
      kind: 'assign_priority',
      priorityRobot: 9002,
      conflictId: 'conflict:9001-9002',
      issuedAtUs: 0,
    });
    assert.equal(explicit.ok, true);
    const s1 = ctrl.step([carToReport(cA, 50_000), carToReport(cB, 50_000), carToReport(cC, 50_000)], 50_000);
    return JSON.stringify({ s0, s1 });
  };

  assert.equal(runOnce(), runOnce(), '相同输入序列必须产出逐字节一致的确定性快照');
});

test('安全红线：演出时钟回跳 fail-closed 锁停', () => {
  const ctrl = new DispatchController();
  const { carA } = makeOrthogonalCrossingCars(1.0, 1.0);
  const s1 = ctrl.step([carToReport(carA, 1_000_000)], 1_000_000);
  assert.equal(s1.commands[9001]!.directive, 'proceed');
  const s2 = ctrl.step([carToReport(carA, 500_000)], 500_000); // 时钟回跳
  assert.equal(s2.commands[9001]!.directive, 'estop_locked');
  assert.equal(s2.commands[9001]!.speedScale, 0);
});

test('安全红线：已指定先行车后禁止中途改判另一车先行（防交叉口对撞）', () => {
  const ctrl = new DispatchController();
  const { carA, carB } = makeOrthogonalCrossingCars(1.0, 1.0);
  ctrl.step([carToReport(carA, 0), carToReport(carB, 0)], 0);
  assert.equal(
    ctrl.applyKeypadAction({ kind: 'assign_priority', priorityRobot: 9001, issuedAtUs: 0 }).ok,
    true,
  );
  // 重复指定同一先行车幂等通过
  assert.equal(
    ctrl.applyKeypadAction({ kind: 'assign_priority', priorityRobot: 9001, issuedAtUs: 50_000 }).ok,
    true,
  );
  // 中途改判另一车先行必须被拒
  const flip = ctrl.applyKeypadAction({ kind: 'assign_priority', priorityRobot: 9002, issuedAtUs: 50_000 });
  assert.equal(flip.ok, false);
  assert.equal(flip.reason, 'priority_already_granted');
});

test('静止吸球故障车挡道 → 邻车稳停 → 按键板取消吸球把故障车切离 → 邻车自动续行；且新轨迹若遇第三车即刻预警', () => {
  const ctrl = new DispatchController({ intakeTeardownMs: 50 });
  // 9001 吸球卡死静止在 (0, 0)
  const trajStalledA: DispatchTrajectory = {
    robot: 9001,
    source: 'visual_reroute',
    revision: 2,
    updatedAtUs: 0,
    taskId: 'yolo-stalled-9001',
    points: [{ xM: 0, yM: 0, headingRad: 0, tShowUs: 0 }],
    maxSpeedMps: 1.0,
  };
  const carA = makeCar(9001, trajStalledA, {
    taskId: 'yolo-stalled-9001',
    taskKind: 'vision_pickup',
    phase: 'intake_stalled',
    intakeActive: true,
    intakeFault: 'intake_failed_no_game_piece',
  });
  carA.speedMps = 0;

  // 9002 从 (-4, 0) 东行穿过 (0, 0)
  const carB = makeCar(
    9002,
    buildLinearTrajectory({
      robot: 9002,
      source: 'planned',
      revision: 1,
      startAtUs: 0,
      from: { xM: -4, yM: 0 },
      to: { xM: 4, yM: 0 },
      speedMps: 1.0,
      taskId: 'show-9002',
    }),
  );

  // 9003 在南侧车道 y=-2.5 东行（初始与 9001/9002 均无冲突）
  const carC = makeCar(
    9003,
    buildLinearTrajectory({
      robot: 9003,
      source: 'planned',
      revision: 1,
      startAtUs: 0,
      from: { xM: -1.5, yM: -2.5 },
      to: { xM: 5.5, yM: -2.5 },
      speedMps: 0.6,
      taskId: 'show-9003',
    }),
  );

  const dtUs = 50_000;
  let nowUs = 0;
  let bHeld = false;
  for (let k = 0; k < 160; k++) {
    nowUs = k * dtUs;
    const snap = ctrl.step(
      [carToReport(carA, nowUs), carToReport(carB, nowUs), carToReport(carC, nowUs)],
      nowUs,
    );
    advanceCar(carA, snap.commands[9001]!, dtUs / 1e6, nowUs);
    advanceCar(carB, snap.commands[9002]!, dtUs / 1e6, nowUs);
    advanceCar(carC, snap.commands[9003]!, dtUs / 1e6, nowUs);
    if (snap.commands[9002]!.directive === 'yield_hold') {
      bHeld = true;
      break;
    }
  }
  assert.equal(bHeld, true, '被静止故障车挡道的 9002 必须稳停在冲突前');

  // 将 9001 取消吸球并向东南侧撤离（远离西侧等待的 9002，同时与南侧 9003 车道交叉触发新冲突）
  const posC = sampleTrajectoryAt(carC.trajectory, carC.pathTimeUs)!;
  const xCrossC = posC.xM + 0.6 * 2.5; // 约 2.5s 后 9003 所在 x（正值，位于东南方）
  const switchTraj = buildLinearTrajectory({
    robot: 9001,
    source: 'task_switch',
    revision: 3,
    startAtUs: nowUs,
    from: { xM: 0, yM: 0 },
    to: { xM: xCrossC * 1.28, yM: -3.2 },
    speedMps: Math.hypot(xCrossC, -2.5) / 2.5,
    taskId: 'evacuate-9001',
  });
  const res = ctrl.applyKeypadAction({
    kind: 'cancel_intake_and_switch_task',
    robot: 9001,
    targetTask: { taskId: 'evacuate-9001', taskKind: 'return_standby', trajectory: switchTraj },
    issuedAtUs: nowUs,
  });
  assert.equal(res.ok, true);

  // 因 9001 此刻仍紧邻 9002 车前（<350ms 时间裕度），控制器不越权放行；按键板指定 9001 先撤离
  nowUs += dtUs;
  let snapAfterSwitch = ctrl.step(
    [carToReport(carA, nowUs), carToReport(carB, nowUs), carToReport(carC, nowUs)],
    nowUs,
  );
  advanceCar(carA, snapAfterSwitch.commands[9001]!, dtUs / 1e6, nowUs);
  advanceCar(carB, snapAfterSwitch.commands[9002]!, dtUs / 1e6, nowUs);
  advanceCar(carC, snapAfterSwitch.commands[9003]!, dtUs / 1e6, nowUs);
  assert.equal(
    ctrl.applyKeypadAction({
      kind: 'assign_priority',
      priorityRobot: 9001,
      conflictId: 'conflict:9001-9002',
      issuedAtUs: nowUs,
    }).ok,
    true,
  );

  let bAutoResumed = false;
  let newConflictWithC = false;
  let cPriorityAssigned = false;
  for (let k = 0; k < 300; k++) {
    nowUs += dtUs;
    const snap = ctrl.step(
      [carToReport(carA, nowUs), carToReport(carB, nowUs), carToReport(carC, nowUs)],
      nowUs,
    );
    if (snap.events.some((e) => e.type === 'yield_auto_resumed' && e.robot === 9002)) {
      bAutoResumed = true;
    }
    if (snap.conflicts.some((c) => c.id === 'conflict:9001-9003' && c.triggerSource === 'task_switch')) {
      newConflictWithC = true;
      // 观测到新冲突后由按键板指定 9003 先行 → 9003 通过后 9001 自动撤离 → 继而解除 9001-9002，9002 自动续行（级联解除）
      if (!cPriorityAssigned) {
        assert.equal(
          ctrl.applyKeypadAction({
            kind: 'assign_priority',
            priorityRobot: 9003,
            conflictId: 'conflict:9001-9003',
            issuedAtUs: nowUs,
          }).ok,
          true,
        );
        cPriorityAssigned = true;
      }
    }
    advanceCar(carA, snap.commands[9001]!, dtUs / 1e6, nowUs);
    advanceCar(carB, snap.commands[9002]!, dtUs / 1e6, nowUs);
    advanceCar(carC, snap.commands[9003]!, dtUs / 1e6, nowUs);
  }
  assert.equal(newConflictWithC, true, '切换后的新轨迹若与第三车交叉，必须立刻触发 task_switch 冲突预警');
  assert.equal(bAutoResumed, true, '第三车让行解除后故障车撤离，被挡的 9002 必须级联自动续行');
});
