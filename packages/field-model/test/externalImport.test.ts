/**
 * externalImport —— §10.9 外部路径导入、PathPlanner settings.json 双代伴读、
 * SE(2) 显式坐标变换与保险杠安全裕度膨胀 OBB-SAT 干涉检查单元测试。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_BUMPER_MARGIN_M,
  FRC_FIELD_PRESETS,
  applyCoordinateTransformToPoint,
  applyCoordinateTransformToPose,
  buildInterferenceInputsFromShow,
  checkMultiRobotInterference,
  checkOBBWithMargin,
  composeCoordinateTransforms,
  coordinateTransformMatrix3x3,
  createFieldCenterToStageTransform,
  detectExternalFormat,
  identityCoordinateTransform,
  importExternalPath,
  inflateOBB,
  inverseCoordinateTransform,
  obbSatAnalysis,
  parsePathPlannerSettings,
  robotPoseToBumperOBB,
  sampleRobotPoseAt,
} from '../src/externalImport.ts';
import {
  DEFAULT_FOOTPRINT,
  DEFAULT_STAGE,
  createDefaultStageZones,
  createDemoShow,
  poseToOBB,
} from '../src/index.ts';

const TOL = 1e-9;

/* ============================================================
 * 1. 显式 SE(2) 坐标变换与解析可逆性校验
 * ============================================================ */

test('SE(2) 坐标变换：FRC 场地中心映射、3×3 矩阵一致性与解析逆变换 (<1e-12)', () => {
  const { lengthM, widthM } = FRC_FIELD_PRESETS.frc2025;
  const tCenter = createFieldCenterToStageTransform(lengthM, widthM);

  // FRC 场地中心 → 舞台原点 (0, 0)
  const centerOut = applyCoordinateTransformToPoint(lengthM / 2, widthM / 2, tCenter);
  assert.ok(Math.abs(centerOut.xM) < 1e-12);
  assert.ok(Math.abs(centerOut.yM) < 1e-12);

  // FRC 左下角 (0, 0) → (-L/2, -W/2)（与 parseAprilTagLayout 完全一致）
  const cornerOut = applyCoordinateTransformToPoint(0, 0, tCenter);
  assert.ok(Math.abs(cornerOut.xM + lengthM / 2) < 1e-12);
  assert.ok(Math.abs(cornerOut.yM + widthM / 2) < 1e-12);

  // 带任意旋转与舞台平移的显式 SE(2) 矩阵 + 解析逆变换往返校验
  const tRot = createFieldCenterToStageTransform(16.54, 8.21, {
    rotationRad: Math.PI / 3,
    stageOffsetX: 1.25,
    stageOffsetY: -0.75,
  });
  const mat = coordinateTransformMatrix3x3(tRot);
  const srcPose = { xM: 4.321, yM: 6.789, headingRad: -0.45 };
  const dstPose = applyCoordinateTransformToPose(srcPose, tRot);

  // 与 3×3 齐次矩阵显式乘法逐项对账
  const matX = mat[0][0] * srcPose.xM + mat[0][1] * srcPose.yM + mat[0][2];
  const matY = mat[1][0] * srcPose.xM + mat[1][1] * srcPose.yM + mat[1][2];
  assert.ok(Math.abs(dstPose.xM - matX) < 1e-12);
  assert.ok(Math.abs(dstPose.yM - matY) < 1e-12);

  // 解析逆变换 T^-1(T(pose)) === pose
  const tInv = inverseCoordinateTransform(tRot);
  const roundtrip = applyCoordinateTransformToPose(dstPose, tInv);
  assert.ok(Math.abs(roundtrip.xM - srcPose.xM) < 1e-12);
  assert.ok(Math.abs(roundtrip.yM - srcPose.yM) < 1e-12);
  assert.ok(Math.abs(roundtrip.headingRad - srcPose.headingRad) < 1e-12);

  // 复合 T^-1 ∘ T === Identity
  const comp = composeCoordinateTransforms(tInv, tRot);
  const id = identityCoordinateTransform();
  assert.ok(Math.abs(comp.offsetX - id.offsetX) < 1e-12);
  assert.ok(Math.abs(comp.offsetY - id.offsetY) < 1e-12);
  assert.ok(Math.abs(comp.rotationRad - id.rotationRad) < 1e-12);
});

/* ============================================================
 * 2. PathPlanner settings.json 双代伴读（2025/2026 扁平 & 2024/2023 兼容）
 * ============================================================ */

test('PathPlanner settings.json 2025/2026 扁平格式伴读：提取真实保险杠与动力学全量字段', () => {
  const settings2025 = {
    robotWidth: 0.94,
    robotLength: 1.02,
    holonomicMode: true,
    defaultMaxVel: 3.2,
    defaultMaxAccel: 2.5,
    defaultMaxAngVel: 540,
    defaultMaxAngAccel: 720,
    defaultNominalVoltage: 12.0,
    robotMass: 68.5,
    robotMOI: 6.4,
    robotTrackwidth: 0.56,
    driveWheelRadius: 0.0508,
    driveGearing: 6.12,
    maxDriveSpeed: 4.8,
    driveMotorType: 'krakenX60',
    driveCurrentLimit: 60,
    wheelCOF: 1.25,
    flModuleX: 0.28,
    flModuleY: 0.28,
    frModuleX: 0.28,
    frModuleY: -0.28,
    blModuleX: -0.28,
    blModuleY: 0.28,
    brModuleX: -0.28,
    brModuleY: -0.28,
    bumperOffsetX: 0.03,
    bumperOffsetY: -0.02,
  };

  const detected = detectExternalFormat(JSON.stringify(settings2025));
  assert.equal(detected.ok, true);
  if (detected.ok) {
    assert.equal(detected.value.format, 'pathplanner-settings');
  }

  const res = parsePathPlannerSettings(JSON.stringify(settings2025));
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(res.value.format, 'pathplanner-settings-2025');
  assert.deepEqual(res.value.footprint, { lengthM: 1.02, widthM: 0.94 });
  assert.deepEqual(res.value.bumperOffsetM, { xM: 0.03, yM: -0.02 });
  assert.equal(res.value.holonomic, true);
  assert.equal(res.value.massKg, 68.5);
  assert.equal(res.value.moiKgM2, 6.4);
  assert.equal(res.value.maxDriveSpeedMps, 4.8);
  assert.equal(res.value.driveWheelRadiusM, 0.0508);
  assert.equal(res.value.driveMotorType, 'krakenX60');
  assert.equal(res.value.moduleLocations.length, 4);
  assert.equal(res.value.defaultConstraints?.maxVelocityMps, 3.2);
  assert.equal(res.value.warnings.length, 0);
});

test('PathPlanner settings.json 2024 嵌套格式 & 异常字段拦截校验', () => {
  const settings2024 = {
    robotConfig: {
      robotWidth: 0.86,
      robotLength: 0.92,
      isHolonomic: false,
      robotMass: -12, // 非法负质量 → 拒绝并告警
      bumperOffsetX: 0.9, // 超出半长 0.46m → 拒绝并退回 0
      modules: [
        { x: 0.25, y: 0.25 },
        { x: 0.25, y: -0.25 },
      ],
    },
    generationSettings: {
      defaultMaxVel: 2.2,
      defaultMaxAccel: 1.8,
    },
  };

  const res = parsePathPlannerSettings(settings2024);
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(res.value.format, 'pathplanner-settings-legacy');
  assert.deepEqual(res.value.footprint, { lengthM: 0.92, widthM: 0.86 });
  assert.equal(res.value.holonomic, false);
  assert.equal(res.value.massKg, undefined);
  assert.equal(res.value.bumperOffsetM.xM, 0);
  assert.equal(res.value.defaultConstraints?.maxVelocityMps, 2.2);
  assert.equal(res.value.moduleLocations.length, 2);
  assert.ok('robotMass' in res.value.rejectedFields);
  assert.ok('bumperOffsetX' in res.value.rejectedFields);
  assert.ok(res.value.warnings.length >= 2);

  // 非法保险杠外廓（负值 / 过大 / NaN）必须返回结构化 INVALID_DIMENSIONS
  const bad1 = parsePathPlannerSettings({ robotWidth: -0.5, robotLength: 0.9 });
  assert.equal(bad1.ok, false);
  if (!bad1.ok) assert.equal(bad1.error.code, 'INVALID_DIMENSIONS');

  const bad2 = parsePathPlannerSettings({ robotWidth: 4.5, robotLength: 0.9 });
  assert.equal(bad2.ok, false);
  if (!bad2.ok) assert.equal(bad2.error.code, 'INVALID_DIMENSIONS');

  const bad3 = parsePathPlannerSettings({ robotWidth: Number.NaN, robotLength: 0.9 });
  assert.equal(bad3.ok, false);
  if (!bad3.ok) assert.equal(bad3.error.code, 'INVALID_DIMENSIONS');
});

/* ============================================================
 * 3. PathPlanner .path 解析（三次贝塞尔、梯形解析解对账、事件标记与伴读绑定）
 * ============================================================ */

test('PathPlanner .path 2025 解析：直线三次贝塞尔梯形解析时长对账 + 事件卡点 + settings.json 绑定', () => {
  // 直线 6.0m：v0=0, vf=0, vMax=2.0 m/s, aMax=1.0 m/s²
  // 解析解：d1=2m (t1=2s), dCruise=2m (tc=1s), d2=2m (t2=2s) → 总时长精确 5.000s，中点 s=3.0m 在 t=2.500s
  const straightPath = {
    version: '2025.0',
    name: 'Stage Entrance',
    waypoints: [
      {
        anchor: { x: 2.0, y: 4.0 },
        prevControl: null,
        nextControl: { x: 4.0, y: 4.0 },
      },
      {
        anchor: { x: 8.0, y: 4.0 },
        prevControl: { x: 6.0, y: 4.0 },
        nextControl: null,
      },
    ],
    rotationTargets: [{ waypointRelativePos: 0.5, rotationDegrees: 45 }],
    eventMarkers: [
      {
        name: 'Raise Arm',
        waypointRelativePos: 0.5,
        endWaypointRelativePos: 0.8,
        command: {
          type: 'sequential',
          data: {
            commands: [{ type: 'named', data: { name: 'arm_up' } }],
          },
        },
      },
    ],
    globalConstraints: {
      maxVelocity: 2.0,
      maxAcceleration: 1.0,
      maxAngularVelocity: 540,
      maxAngularAcceleration: 720,
    },
    idealStartingState: { velocity: 0, rotation: 0 },
    goalEndState: { velocity: 0, rotation: 90 },
    reversed: false,
    useDefaultConstraints: false,
  };

  const companionJson = JSON.stringify({
    robotWidth: 0.96,
    robotLength: 1.04,
    holonomicMode: true,
    robotMass: 65,
    maxDriveSpeed: 5.0,
    driveWheelRadius: 0.048,
  });

  const res = importExternalPath(JSON.stringify(straightPath), {
    targetRobot: 8810,
    companionSettingsInput: companionJson,
    fieldCenterToStage: { fieldLengthM: 12.0, fieldWidthM: 8.0 },
    sampleStepS: 0.05,
  });

  assert.equal(res.ok, true);
  if (!res.ok) return;
  const v = res.value;
  assert.equal(v.format, 'pathplanner-path');
  assert.equal(v.formatVersion, '2025.0');
  assert.equal(v.path.robot, 8810);
  assert.equal(v.footprintSource, 'settings.json');
  assert.deepEqual(v.footprint, { lengthM: 1.04, widthM: 0.96 });
  assert.ok(Math.abs(v.pathLengthM - 6.0) < 1e-4, `期望弧长 6.0m，实际 ${v.pathLengthM}`);
  assert.ok(Math.abs(v.durationS - 5.0) < 1e-3, `期望时长 5.0s，实际 ${v.durationS}`);

  // 起点 (2, 4) 映射 12×8 场地中心 → (-4, 0)；终点 (8, 4) → (+2, 0)
  const firstWp = v.path.waypoints[0]!;
  const lastWp = v.path.waypoints[v.path.waypoints.length - 1]!;
  assert.ok(Math.abs(firstWp.xM - -4.0) < 1e-6);
  assert.ok(Math.abs(firstWp.yM - 0.0) < 1e-6);
  assert.ok(Math.abs(firstWp.headingRad - 0.0) < 1e-6);
  assert.ok(Math.abs(lastWp.xM - 2.0) < 1e-6);
  assert.ok(Math.abs(lastWp.yM - 0.0) < 1e-6);
  assert.ok(Math.abs(lastWp.headingRad - Math.PI / 2) < 1e-6);

  // 中点事件卡点：s=3.0m → 精确在 t=2.5s，舞台坐标 (-1.0, 0.0)
  assert.equal(v.events.length, 1);
  const ev = v.events[0]!;
  assert.equal(ev.name, 'Raise Arm');
  assert.deepEqual(ev.commandNames, ['arm_up']);
  assert.ok(Math.abs(ev.tShowUs / 1e6 - 2.5) < 0.01, `事件时刻应为 2.5s，实际 ${ev.tShowUs / 1e6}`);
  assert.ok(Math.abs(ev.xM - -1.0) < 1e-4);
  assert.ok(Math.abs(ev.yM - 0.0) < 1e-4);
  assert.ok(ev.endTShowUs !== undefined && ev.endTShowUs > ev.tShowUs);

  // 按弧长采样模式同样工作且保留精确起终坐标
  const arcRes = importExternalPath(straightPath, {
    targetRobot: 8810,
    samplingMode: 'arclength',
    sampleStepM: 0.5,
  });
  assert.equal(arcRes.ok, true);
  if (arcRes.ok) {
    assert.equal(arcRes.value.path.waypoints.length, 13); // 6.0 / 0.5 + 1
  }
});

test('PathPlanner .path 反向差速路径与 RoboATC pathExport 兼容导入', () => {
  const reversedLegacy = {
    version: '2024.0',
    waypoints: [
      { anchor: { x: 0, y: 0 }, prevControl: null, nextControl: { x: 1, y: 0 } },
      { anchor: { x: 3, y: 0 }, prevControl: { x: 2, y: 0 }, nextControl: null },
    ],
    isReversed: true,
    globalConstraints: { maxVelocity: 1.5, maxAcceleration: 1.5 },
    goalEndState: { velocity: 0, rotation: 0 },
  };
  const revRes = importExternalPath(reversedLegacy, { targetRobot: 9002 });
  assert.equal(revRes.ok, true);
  if (revRes.ok) {
    assert.equal(revRes.value.holonomic, false);
    // 沿 +x 倒车，车头朝向应为 ±π
    assert.ok(Math.abs(Math.abs(revRes.value.path.waypoints[0]!.headingRad) - Math.PI) < 1e-4);
  }

  // RoboATC pathExport.ts 导出的 wayPoints + [x, y] 数组格式
  const exportedPP = {
    version: '2026.1.2',
    wayPoints: [
      { anchor: [-2.0, -1.0], heading: 0.2, prevControl: null },
      { anchor: [2.0, 1.0], heading: 0.8, nextControl: null },
    ],
    globalConstraints: { maxVelocity: 1.5, maxAcceleration: 1.0 },
    goalEndState: { velocity: 0, rotation: 0.8 },
    reversed: false,
  };
  const expRes = importExternalPath(exportedPP, { targetRobot: 9003 });
  assert.equal(expRes.ok, true);
  if (expRes.ok) {
    assert.ok(Math.abs(expRes.value.path.waypoints[0]!.xM - -2.0) < 1e-6);
    assert.ok(Math.abs(expRes.value.path.waypoints[expRes.value.path.waypoints.length - 1]!.headingRad - 0.8) < 1e-6);
  }
});

/* ============================================================
 * 4. Choreo .traj（v1 & v3/2025+）与 GhostAuto / RoboATC 兼容导入
 * ============================================================ */

test('Choreo .traj v3/2025+ 解析：samples、splits、events、内嵌 bumper 与 settings.json 覆盖', () => {
  const choreoV3 = {
    name: 'CenterDance',
    version: 3,
    snapshot: {
      splits: [1],
      waypoints: [
        { x: 1.0, y: 2.0, heading: 0 },
        { x: 3.0, y: 2.0, heading: Math.PI / 2 },
      ],
    },
    trajectory: {
      sampleType: 'Swerve',
      config: {
        bumper: { front: 0.48, back: 0.40, side: 0.44 },
        mass: 64,
      },
      waypoints: [0.0, 2.0],
      splits: [0, 2],
      samples: [
        { t: 0.0, x: 1.0, y: 2.0, heading: 0.0, vx: 0.0, vy: 0.0, omega: 0.0 },
        { t: 1.0, x: 2.0, y: 2.0, heading: Math.PI / 4, vx: 1.2, vy: 0.0, omega: 0.8 },
        { t: 2.0, x: 3.0, y: 2.0, heading: Math.PI / 2, vx: 0.0, vy: 0.0, omega: 0.0 },
      ],
    },
    events: [
      {
        name: 'SpinLight',
        from: { target: 0, targetTimestamp: 0.0, offset: { exp: '0.5 s', val: 0.5 } },
        event: { type: 'named', data: { name: 'led_flash' } },
      },
    ],
  };

  // 无 settings.json → 自动使用 Choreo 内嵌 config.bumper（0.48+0.40=0.88m × 2*0.44=0.88m，offsetX=0.04m）
  const res1 = importExternalPath(choreoV3, { targetRobot: 254 });
  assert.equal(res1.ok, true);
  if (!res1.ok) return;
  assert.equal(res1.value.format, 'choreo-traj');
  assert.equal(res1.value.formatVersion, '3');
  assert.equal(res1.value.footprintSource, 'embedded-config');
  assert.ok(Math.abs(res1.value.footprint.lengthM - 0.88) < TOL);
  assert.ok(Math.abs(res1.value.footprint.widthM - 0.88) < TOL);
  assert.ok(Math.abs(res1.value.bumperOffsetM.xM - 0.04) < TOL);
  // trajectory.splits=[0, 2] 为权威采样点索引，绝不把 snapshot.splits=[1] 误当采样索引混入
  assert.equal(res1.value.splits.length, 2);
  assert.deepEqual(
    res1.value.splits.map((s) => s.index),
    [0, 2],
  );
  assert.equal(res1.value.splits[1]!.tShowUs, 2_000_000);
  assert.equal(res1.value.events.length, 1);
  assert.equal(res1.value.events[0]!.name, 'SpinLight');
  assert.deepEqual(res1.value.events[0]!.commandNames, ['led_flash']);
  assert.equal(res1.value.events[0]!.tShowUs, 500_000);
  assert.ok(Math.abs(res1.value.events[0]!.xM - 1.5) < 1e-6);

  // 无 trajectory.splits 时，snapshot.splits 为 waypoints 索引，必须经 trajectory.waypoints[wpIdx] 映射时刻与位姿
  const choreoSnapSplitOnly = {
    name: 'SnapSplitFallback',
    version: 1,
    snapshot: {
      splits: [1],
      waypoints: [
        { x: 0.0, y: 0.0, heading: 0 },
        { x: 3.0, y: 0.0, heading: 0 },
        { x: 4.0, y: 0.0, heading: 0 },
      ],
    },
    trajectory: {
      waypoints: [0.0, 1.5, 2.0],
      samples: [
        { t: 0.0, x: 0.0, y: 0.0, heading: 0 },
        { t: 0.5, x: 1.0, y: 0.0, heading: 0 },
        { t: 1.0, x: 2.0, y: 0.0, heading: 0 },
        { t: 1.5, x: 3.0, y: 0.0, heading: 0 },
        { t: 2.0, x: 4.0, y: 0.0, heading: 0 },
      ],
    },
  };
  const snapRes = importExternalPath(choreoSnapSplitOnly, { targetRobot: 254 });
  assert.equal(snapRes.ok, true);
  if (snapRes.ok) {
    assert.equal(snapRes.value.splits.length, 1);
    assert.equal(snapRes.value.splits[0]!.index, 1);
    assert.equal(snapRes.value.splits[0]!.tShowUs, 1_500_000); // 对应 wp[1]=1.5s，而非 samples[1]=0.5s
    assert.ok(Math.abs(snapRes.value.splits[0]!.xM - 3.0) < TOL);
  }

  // 附带 settings.json 时优先绑定 settings.json 的真实保险杠尺寸
  const res2 = importExternalPath(choreoV3, {
    targetRobot: 254,
    companionSettingsInput: { robotLength: 0.98, robotWidth: 0.91, holonomicMode: true },
  });
  assert.equal(res2.ok, true);
  if (res2.ok) {
    assert.equal(res2.value.footprintSource, 'settings.json');
    assert.deepEqual(res2.value.footprint, { lengthM: 0.98, widthM: 0.91 });
  }
});

test('GhostAuto（PathBlender 格式 & RoboATC 导出格式）与 RoboATC 原生 Show JSON 通用兼容导入', () => {
  const ghostAuto = {
    version: '1.0',
    name: 'Guest Run',
    bumperSize: { width: 0.95, height: 0.85 },
    bumperOffset: { x: 0.02, y: 0 },
    holonomic: true,
    states: [
      { t: 0.0, x: 0.0, y: 0.0, rotation: 0.0, vx: 1.0, vy: 0.0, omega: 0.0 },
      { t: 1.0, x: 1.0, y: 0.0, rotation: 0.5, vx: 1.0, vy: 0.0, omega: 0.5 },
    ],
  };
  const gRes = importExternalPath(ghostAuto, { targetRobot: 1678 });
  assert.equal(gRes.ok, true);
  if (gRes.ok) {
    assert.equal(gRes.value.format, 'ghostauto');
    assert.equal(gRes.value.footprintSource, 'embedded-config');
    assert.deepEqual(gRes.value.footprint, { lengthM: 0.95, widthM: 0.85 });
    assert.equal(gRes.value.path.robot, 1678);
  }

  // RoboATC toGhostAuto 元组数组格式
  const roboatcGhost = {
    robot: 9004,
    bumper: { front: 0.45, back: 0.45, sides: 0.4 },
    samples: [
      [0, -1, 0, 0],
      [2, 1, 0, 0],
    ],
  };
  const rgRes = importExternalPath(roboatcGhost);
  assert.equal(rgRes.ok, true);
  if (rgRes.ok) {
    assert.equal(rgRes.value.format, 'ghostauto');
    assert.equal(rgRes.value.path.robot, 9004);
    assert.deepEqual(rgRes.value.footprint, { lengthM: 0.9, widthM: 0.8 });
  }

  // RoboATC 原生 Show JSON + WaypointEvent 提取
  const demo = createDemoShow([9001, 9002]);
  demo.paths[1]!.waypoints[2]!.event = { kind: 'pause', durationS: 1.5 };
  const rRes = importExternalPath(JSON.stringify(demo), { targetRobot: 9002 });
  assert.equal(rRes.ok, true);
  if (rRes.ok) {
    assert.equal(rRes.value.format, 'roboatc-path');
    assert.equal(rRes.value.path.robot, 9002);
    assert.equal(rRes.value.events.length, 1);
    assert.deepEqual(rRes.value.events[0]!.commandNames, ['pause']);
  }
});

/* ============================================================
 * 5. 外部损坏/恶意输入严格容错拦截（绝不崩溃）
 * ============================================================ */

test('损坏 JSON / NaN / Infinity / 缺失关键点 / 时间倒退全部返回结构化错误', () => {
  const cases: Array<{ label: string; input: unknown; expectedCode: string }> = [
    { label: '空字符串', input: '   ', expectedCode: 'EMPTY_INPUT' },
    { label: '截断 JSON', input: '{"waypoints": [{"anchor": {', expectedCode: 'INVALID_JSON' },
    { label: '非对象根节点', input: '[1, 2, 3]', expectedCode: 'INVALID_SCHEMA' },
    { label: '未知结构对象', input: '{"foo": "bar"}', expectedCode: 'UNRECOGNIZED_FORMAT' },
    {
      label: 'PP 单航点不足',
      input: { waypoints: [{ anchor: { x: 0, y: 0 } }], goalEndState: { velocity: 0, rotation: 0 } },
      expectedCode: 'INSUFFICIENT_WAYPOINTS',
    },
    {
      label: 'PP anchor 含 NaN',
      input: {
        waypoints: [
          { anchor: { x: Number.NaN, y: 0 } },
          { anchor: { x: 1, y: 0 } },
        ],
        goalEndState: { velocity: 0, rotation: 0 },
      },
      expectedCode: 'INVALID_NUMBER',
    },
    {
      label: 'PP globalConstraints 含 Infinity',
      input: {
        waypoints: [
          { anchor: { x: 0, y: 0 } },
          { anchor: { x: 1, y: 0 } },
        ],
        globalConstraints: { maxVelocity: Number.POSITIVE_INFINITY, maxAcceleration: 2 },
        goalEndState: { velocity: 0, rotation: 0 },
      },
      expectedCode: 'INVALID_NUMBER',
    },
    {
      label: 'Choreo 空样本',
      input: { name: 'empty', version: 1, trajectory: { samples: [] } },
      expectedCode: 'INSUFFICIENT_WAYPOINTS',
    },
    {
      label: 'Choreo 时间倒退',
      input: {
        name: 'backwards',
        version: 1,
        trajectory: {
          samples: [
            { t: 1.0, x: 0, y: 0, heading: 0 },
            { t: 0.5, x: 1, y: 0, heading: 0 },
          ],
        },
      },
      expectedCode: 'INVALID_TIMESTAMPS',
    },
    {
      label: 'Choreo 样本含 Infinity',
      input: {
        name: 'inf',
        version: 1,
        trajectory: {
          samples: [
            { t: 0, x: 0, y: Number.NEGATIVE_INFINITY, heading: 0 },
            { t: 1, x: 1, y: 0, heading: 0 },
          ],
        },
      },
      expectedCode: 'INVALID_NUMBER',
    },
    {
      label: '把 settings.json 直接当路径导入',
      input: { robotWidth: 0.9, robotLength: 0.9, holonomicMode: true },
      expectedCode: 'INVALID_SCHEMA',
    },
  ];

  for (const c of cases) {
    const res = importExternalPath(c.input);
    assert.equal(res.ok, false, `用例「${c.label}」必须被拦截`);
    if (!res.ok) {
      assert.equal(res.error.code, c.expectedCode, `用例「${c.label}」错误码不符：${res.error.code}`);
    }
  }

  // 非法坐标变换（NaN）拦截
  const badT = importExternalPath(
    { robot: 9001, waypoints: [{ xM: 0, yM: 0, headingRad: 0, tShowUs: 0 }, { xM: 1, yM: 0, headingRad: 0, tShowUs: 1e6 }] },
    { transform: { offsetX: Number.NaN, offsetY: 0, rotationRad: 0 } },
  );
  assert.equal(badT.ok, false);
  if (!badT.ok) assert.equal(badT.error.code, 'INVALID_TRANSFORM');
});

/* ============================================================
 * 6. 旋转 OBB + 保险杠安全裕度膨胀 SAT 精确几何解析解对账
 * ============================================================ */

test('OBB-SAT 精确几何解析解对账：轴对齐、45° 旋转角点投影、对角欧氏净距与裕度膨胀', () => {
  // 解析例 1：两台 1.0×0.8m 轴对齐面对面，中心距 1.10m → 实际保险杠净距精确 0.10m
  const a1 = poseToOBB(0, 0, 0, 1.0, 0.8);
  const b1 = poseToOBB(1.1, 0, 0, 1.0, 0.8);
  const chk1 = checkOBBWithMargin(a1, b1, DEFAULT_BUMPER_MARGIN_M); // margin=0.15m
  assert.equal(chk1.status, 'margin-intrusion');
  assert.equal(chk1.physicalCollision, false);
  assert.equal(chk1.marginIntrusion, true);
  assert.ok(Math.abs(chk1.actualClearanceM - 0.1) < TOL);
  assert.ok(Math.abs(chk1.penetrationDepthM - 0.05) < TOL); // 0.15 - 0.10 = 0.05m

  // 将安全裕度收紧到 0.08m → 净距 0.10m > 0.08m，安全
  const chk1Safe = checkOBBWithMargin(a1, b1, 0.08);
  assert.equal(chk1Safe.status, 'safe');
  assert.ok(Math.abs(chk1Safe.actualClearanceM - 0.1) < TOL);
  assert.equal(chk1Safe.penetrationDepthM, 0);

  // 解析例 2：1.0×1.0m 正方形旋转 45°（右角点 x = √2/2），对抗轴对齐 1.0×0.8m 车
  const diagHalf = Math.SQRT2 / 2;
  const aRot = poseToOBB(0, 0, Math.PI / 4, 1.0, 1.0);
  // 留 0.12m 真实净距
  const bNear = poseToOBB(diagHalf + 0.5 + 0.12, 0, 0, 1.0, 0.8);
  const chkRotNear = checkOBBWithMargin(aRot, bNear, 0.15);
  assert.equal(chkRotNear.status, 'margin-intrusion');
  assert.equal(chkRotNear.physicalCollision, false);
  assert.ok(Math.abs(chkRotNear.actualClearanceM - 0.12) < TOL);

  // 真实物理嵌入 0.04m
  const bHit = poseToOBB(diagHalf + 0.5 - 0.04, 0, 0, 1.0, 0.8);
  const chkRotHit = checkOBBWithMargin(aRot, bHit, 0.15);
  assert.equal(chkRotHit.status, 'collision');
  assert.equal(chkRotHit.physicalCollision, true);
  assert.equal(chkRotHit.actualClearanceM, 0);
  assert.ok(Math.abs(chkRotHit.physicalPenetrationM - 0.04) < TOL);

  // 解析例 3：对角分离两正方形 (0,0) 与 (1.3, 1.4)，最近角点 (0.5,0.5) 与 (0.8,0.9)
  // 精确欧氏距离 = hypot(0.3, 0.4) = 0.500000m（验证不是粗糙的 0.4m 轴投影下界）
  const sqA = poseToOBB(0, 0, 0, 1.0, 1.0);
  const sqB = poseToOBB(1.3, 1.4, 0, 1.0, 1.0);
  const satDiag = obbSatAnalysis(sqA, sqB);
  assert.equal(satDiag.intersects, false);
  assert.ok(Math.abs(satDiag.actualDistanceM - 0.5) < TOL);

  // inflateOBB + bumperOffsetM 验证
  const shifted = robotPoseToBumperOBB({ xM: 0, yM: 0, headingRad: Math.PI / 2 }, { lengthM: 1.0, widthM: 0.8 }, { xM: 0.1, yM: 0 });
  assert.ok(Math.abs(shifted.cx - 0) < TOL);
  assert.ok(Math.abs(shifted.cy - 0.1) < TOL);
  const inf = inflateOBB(shifted, 0.075);
  assert.ok(Math.abs(inf.halfL - 0.575) < TOL);
  assert.ok(Math.abs(inf.halfW - 0.475) < TOL);
});

/* ============================================================
 * 7. 多机统一时间轴干涉检查（真实保险杠尺寸差异、原地旋转扫尾与舞台四区复核）
 * ============================================================ */

test('多机干涉预检：settings.json 真实加宽保险杠暴露裕度侵入 + 原地旋转扫尾检测', () => {
  // 两台车沿平行车道 y = 0 与 y = 1.05 同速行驶 4s（默认 0.8m 宽时净距 0.25m ≥ 0.15m 安全）
  const pathA = {
    robot: 8810,
    waypoints: [
      { xM: -2.0, yM: 0.0, headingRad: 0, tShowUs: 0 },
      { xM: 2.0, yM: 0.0, headingRad: 0, tShowUs: 4_000_000 },
    ],
  };
  const pathB = {
    robot: 1678,
    waypoints: [
      { xM: -2.0, yM: 1.05, headingRad: 0, tShowUs: 0 },
      { xM: 2.0, yM: 1.05, headingRad: 0, tShowUs: 4_000_000 },
    ],
  };

  const defaultReport = checkMultiRobotInterference(
    [
      { robot: 8810, path: pathA, footprint: DEFAULT_FOOTPRINT },
      { robot: 1678, path: pathB, footprint: DEFAULT_FOOTPRINT },
    ],
    { marginM: 0.15, sampleIntervalS: 0.05 },
  );
  assert.equal(defaultReport.ok, true);
  assert.equal(defaultReport.conflicts.length, 0);
  assert.ok(Math.abs(defaultReport.minActualClearanceM - 0.25) < TOL);

  // 替换为两台宽 0.96m 的实测保险杠 → 净距缩至 1.05 - 0.96 = 0.09m < 0.15m，必须报裕度侵入（侵入深度 0.06m）
  const realWideReport = checkMultiRobotInterference(
    [
      { robot: 8810, path: pathA, footprint: { lengthM: 1.0, widthM: 0.96 } },
      { robot: 1678, path: pathB, footprint: { lengthM: 1.0, widthM: 0.96 } },
    ],
    { marginM: 0.15, sampleIntervalS: 0.05 },
  );
  assert.equal(realWideReport.ok, false);
  assert.equal(realWideReport.conflicts.length, 1);
  const c = realWideReport.conflicts[0]!;
  assert.equal(c.status, 'margin-intrusion');
  assert.equal(c.earliestConflictTimeS, 0);
  assert.equal(c.earliestPhysicalCollisionTimeS, null);
  assert.ok(Math.abs(c.minActualClearanceM - 0.09) < TOL);
  assert.ok(Math.abs(c.maxPenetrationDepthM - 0.06) < TOL);

  // 原地旋转扫尾解析测试：A 在 (0,0) 长 1.2m × 宽 0.6m（halfL=0.6, halfW=0.3）从 0° 转到 90°（用时 2s）
  // 旋转扫掠最大 +y 伸出量在 θ = atan2(0.6, 0.3) ≈ 63.43° 时达到外接圆半径 √(0.6² + 0.3²) = √0.45 ≈ 0.670820m！
  // 即使首尾两帧（0° 伸出 0.30m，90° 伸出 0.60m）均未物理相撞，中间角点扫尾仍会撞上 y_bottom = 0.65m 的邻车！
  const spinPath = {
    robot: 9001,
    waypoints: [
      { xM: 0, yM: 0, headingRad: 0, tShowUs: 0 },
      { xM: 0, yM: 0, headingRad: Math.PI / 2, tShowUs: 2_000_000 },
    ],
  };
  const midPose = sampleRobotPoseAt(spinPath, 1_000_000);
  assert.ok(midPose !== null && Math.abs(midPose.headingRad - Math.PI / 4) < TOL);

  const maxCornerReach = Math.hypot(0.6, 0.3); // √0.45 ≈ 0.6708203932

  // 情形 A：邻车 B 静止在 y = 0.95（下沿 y = 0.65）→ 中间扫尾角点穿透 0.67082 - 0.65 ≈ 0.02082m（物理碰撞！）
  const closeStaticPath = {
    robot: 9002,
    waypoints: [
      { xM: 0, yM: 0.95, headingRad: 0, tShowUs: 0 },
      { xM: 0, yM: 0.95, headingRad: 0, tShowUs: 2_000_000 },
    ],
  };
  const spinHitReport = checkMultiRobotInterference(
    [
      { robot: 9001, path: spinPath, footprint: { lengthM: 1.2, widthM: 0.6 } },
      { robot: 9002, path: closeStaticPath, footprint: { lengthM: 0.6, widthM: 0.6 } },
    ],
    { marginM: 0.15, sampleIntervalS: 0.01 },
  );
  assert.equal(spinHitReport.ok, false);
  assert.equal(spinHitReport.conflicts.length, 1);
  assert.equal(spinHitReport.conflicts[0]!.status, 'collision');
  assert.equal(spinHitReport.conflicts[0]!.minActualClearanceM, 0);
  assert.ok(
    Math.abs(spinHitReport.conflicts[0]!.maxPhysicalPenetrationM - (maxCornerReach - 0.65)) < 1e-3,
    `期望扫尾物理穿透 ${(maxCornerReach - 0.65).toFixed(5)}m，实际 ${spinHitReport.conflicts[0]!.maxPhysicalPenetrationM}`,
  );

  // 情形 B：邻车 B 退至 y = 1.05（下沿 y = 0.75）→ 无物理碰撞，最小净距 = 0.75 - √0.45 ≈ 0.07918m < 0.15m（纯裕度侵入！）
  const nearStaticPath = {
    robot: 9002,
    waypoints: [
      { xM: 0, yM: 1.05, headingRad: 0, tShowUs: 0 },
      { xM: 0, yM: 1.05, headingRad: 0, tShowUs: 2_000_000 },
    ],
  };
  const spinMarginReport = checkMultiRobotInterference(
    [
      { robot: 9001, path: spinPath, footprint: { lengthM: 1.2, widthM: 0.6 } },
      { robot: 9002, path: nearStaticPath, footprint: { lengthM: 0.6, widthM: 0.6 } },
    ],
    { marginM: 0.15, sampleIntervalS: 0.01 },
  );
  assert.equal(spinMarginReport.ok, false);
  assert.equal(spinMarginReport.conflicts.length, 1);
  assert.equal(spinMarginReport.conflicts[0]!.status, 'margin-intrusion');
  assert.equal(spinMarginReport.conflicts[0]!.earliestPhysicalCollisionTimeS, null);
  assert.ok(
    Math.abs(spinMarginReport.conflicts[0]!.minActualClearanceM - (0.75 - maxCornerReach)) < 1e-3,
    `期望最小实际净距 ${(0.75 - maxCornerReach).toFixed(5)}m，实际 ${spinMarginReport.conflicts[0]!.minActualClearanceM}`,
  );
});

test('曲线贝塞尔弧长精度对账、per-robot-shell 裕度模式、Choreo 简化格式与三车冲突排序', () => {
  // 1. 弯曲三次贝塞尔：P0=(0,0), P1=(0,2), P2=(2,2), P3=(2,0)，与 2000 步数值积分对账
  const curvedPP = {
    version: '2025.0',
    waypoints: [
      { anchor: { x: 0, y: 0 }, prevControl: null, nextControl: { x: 0, y: 2 } },
      { anchor: { x: 2, y: 0 }, prevControl: { x: 2, y: 2 }, nextControl: null },
    ],
    globalConstraints: { maxVelocity: 2.0, maxAcceleration: 2.0 },
    idealStartingState: { velocity: 0, rotation: 0 },
    goalEndState: { velocity: 0, rotation: 0 },
  };
  let refLen = 0;
  let px = 0;
  let py = 0;
  const N = 2000;
  for (let i = 1; i <= N; i++) {
    const u = i / N;
    const om = 1 - u;
    const x = 3 * om * u * u * 2 + u * u * u * 2;
    const y = 3 * om * om * u * 2 + 3 * om * u * u * 2;
    refLen += Math.hypot(x - px, y - py);
    px = x;
    py = y;
  }
  const curvedRes = importExternalPath(curvedPP, { targetRobot: 9001 });
  assert.equal(curvedRes.ok, true);
  if (curvedRes.ok) {
    assert.ok(
      Math.abs(curvedRes.value.pathLengthM - refLen) < 1e-3,
      `曲线弧长应匹配数值积分 ${refLen.toFixed(5)}m，实际 ${curvedRes.value.pathLengthM.toFixed(5)}m`,
    );
  }

  // 2. per-robot-shell 裕度模式：每车各外扩 0.15m → 面面净距 0.25m < 0.30m 必须报 margin-intrusion（侵入 0.05m）
  const a = poseToOBB(0, 0, 0, 1.0, 0.8);
  const b = poseToOBB(1.25, 0, 0, 1.0, 0.8);
  const shellRes = checkOBBWithMargin(a, b, 0.15, 'per-robot-shell');
  assert.equal(shellRes.status, 'margin-intrusion');
  assert.ok(Math.abs(shellRes.actualClearanceM - 0.25) < TOL);
  assert.ok(Math.abs(shellRes.penetrationDepthM - 0.05) < TOL);

  // 3. RoboATC toChoreoTraj 导出格式（顶层 samples + timestamp）兼容往返
  const simpleTraj = {
    name: 'roboatc-9005',
    version: 'v1',
    samples: [
      { timestamp: 0, x: -1, y: 0, heading: 0 },
      { timestamp: 1.5, x: 1, y: 0, heading: 0 },
    ],
  };
  const sRes = importExternalPath(simpleTraj, { targetRobot: 9005 });
  assert.equal(sRes.ok, true);
  if (sRes.ok) {
    assert.equal(sRes.value.format, 'choreo-traj');
    assert.equal(sRes.value.durationS, 1.5);
  }

  // 4. 三车先后交会：冲突列表必须按 earliestConflictTimeS 升序排列
  const r1 = {
    robot: 1,
    path: {
      robot: 1,
      waypoints: [
        { xM: -3, yM: 0, headingRad: 0, tShowUs: 0 },
        { xM: 3, yM: 0, headingRad: 0, tShowUs: 6_000_000 },
      ],
    },
    footprint: { lengthM: 0.8, widthM: 0.8 },
  };
  // r2 在 x = -2（t ≈ 1s）处挡路；r3 在 x = +2（t ≈ 5s）处挡路
  const r2 = {
    robot: 2,
    path: {
      robot: 2,
      waypoints: [
        { xM: -2, yM: 0, headingRad: 0, tShowUs: 0 },
        { xM: -2, yM: 0, headingRad: 0, tShowUs: 6_000_000 },
      ],
    },
    footprint: { lengthM: 0.8, widthM: 0.8 },
  };
  const r3 = {
    robot: 3,
    path: {
      robot: 3,
      waypoints: [
        { xM: 2, yM: 0, headingRad: 0, tShowUs: 0 },
        { xM: 2, yM: 0, headingRad: 0, tShowUs: 6_000_000 },
      ],
    },
    footprint: { lengthM: 0.8, widthM: 0.8 },
  };
  const rep3 = checkMultiRobotInterference([r1, r2, r3], { marginM: 0.15, sampleIntervalS: 0.02 });
  assert.equal(rep3.ok, false);
  assert.equal(rep3.conflicts.length, 2);
  assert.equal(rep3.conflicts[0]!.robotB, 2);
  assert.equal(rep3.conflicts[1]!.robotB, 3);
  assert.ok(rep3.conflicts[0]!.earliestConflictTimeS! < rep3.conflicts[1]!.earliestConflictTimeS!);
});

test('多机干涉预检联动舞台四区安全区边界复核（安全区裕度侵入必拦）', () => {
  const zones = createDefaultStageZones(DEFAULT_STAGE); // 12×8m，四周安全区宽 0.8m → 内边界 x = ±5.2, y = ±3.2
  // 机器人宽 0.8m 长 0.9m：
  // 路径 1 居中在表演区内 (x ∈ [-2, 2], y = 0) → 距安全区远超 0.15m，安全
  // 路径 2 贴近右侧安全区边界：x = 4.70 → 右保险杠在 x = 5.15，距安全区 x = 5.20 仅 0.05m < 0.15m，必须拦！
  const safePath = {
    robot: 9001,
    waypoints: [
      { xM: -2.0, yM: 0.0, headingRad: 0, tShowUs: 0 },
      { xM: 2.0, yM: 0.0, headingRad: 0, tShowUs: 2_000_000 },
    ],
  };
  const edgePath = {
    robot: 9002,
    waypoints: [
      { xM: 2.0, yM: -1.5, headingRad: 0, tShowUs: 0 },
      { xM: 4.7, yM: -1.5, headingRad: 0, tShowUs: 2_000_000 },
    ],
  };

  const report = checkMultiRobotInterference(
    [
      { robot: 9001, path: safePath, footprint: DEFAULT_FOOTPRINT },
      { robot: 9002, path: edgePath, footprint: DEFAULT_FOOTPRINT },
    ],
    {
      marginM: 0.15,
      sampleIntervalS: 0.05,
      stage: DEFAULT_STAGE,
      stageZones: zones,
    },
  );

  // 两车互不碰撞，但 9002 侵入安全区安全裕度 → report.ok 必须为 false
  assert.equal(report.conflicts.length, 0);
  assert.equal(report.ok, false);
  const audit9001 = report.zoneAudits.find((z) => z.robot === 9001)!;
  const audit9002 = report.zoneAudits.find((z) => z.robot === 9002)!;
  assert.equal(audit9001.ok, true);
  assert.equal(audit9002.ok, false);
  assert.ok(audit9002.minSafetyClearanceM < 0.06);
  assert.ok(audit9002.earliestViolationTimeS !== null && audit9002.earliestViolationTimeS > 1.5);
  assert.equal(audit9002.violations[0]!.violation.kind, 'SAFETY_ZONE_INTRUSION');

  // buildInterferenceInputsFromShow 辅助正确替换覆盖指定队号
  const demo = createDemoShow([9001, 9002]);
  const fpMap = new Map([[9001, DEFAULT_FOOTPRINT]]);
  const inputs = buildInterferenceInputsFromShow(demo, fpMap, [
    { robot: 9002, path: edgePath, footprint: { lengthM: 1.0, widthM: 0.9 } },
  ]);
  assert.equal(inputs.length, 2);
  assert.deepEqual(inputs.find((i) => i.robot === 9002)!.footprint, { lengthM: 1.0, widthM: 0.9 });
});

test('边界回归：非有限采样参数安全回退 + 非零起步时刻保留绝对演出时钟 tShowS', () => {
  // 1. 非有限 startTimeShowUs / sampleStepS / sampleStepM / sampleIntervalS 必须安全回退默认值，绝不产出 0 航点或 NaN
  const pp = {
    version: '2025.0',
    waypoints: [
      { anchor: { x: 0, y: 0 }, prevControl: null, nextControl: { x: 1, y: 0 } },
      { anchor: { x: 3, y: 0 }, prevControl: { x: 2, y: 0 }, nextControl: null },
    ],
    globalConstraints: { maxVelocity: 1.5, maxAcceleration: 1.5 },
    idealStartingState: { velocity: 0, rotation: 0 },
    goalEndState: { velocity: 0, rotation: 0 },
  };
  const nanTimeRes = importExternalPath(pp, {
    targetRobot: 8810,
    startTimeShowUs: Number.NaN,
    sampleStepS: Number.NaN,
    samplingMode: 'time',
  });
  assert.equal(nanTimeRes.ok, true);
  if (nanTimeRes.ok) {
    assert.ok(nanTimeRes.value.path.waypoints.length >= 2);
    assert.equal(nanTimeRes.value.path.waypoints[0]!.tShowUs, 0);
    assert.ok(nanTimeRes.value.path.waypoints.every((w) => Number.isFinite(w.tShowUs)));
  }

  const nanArcRes = importExternalPath(pp, {
    targetRobot: 8810,
    startTimeShowUs: Number.POSITIVE_INFINITY,
    sampleStepM: Number.NaN,
    samplingMode: 'arclength',
  });
  assert.equal(nanArcRes.ok, true);
  if (nanArcRes.ok) {
    assert.ok(nanArcRes.value.path.waypoints.length >= 2);
    assert.equal(nanArcRes.value.path.waypoints[0]!.tShowUs, 0);
  }

  // 2. 非零起步时刻（t=5.0s 起步，5.0s→7.0s）：冲突时刻与安全区违例时刻必须上报绝对演出时刻 >= 5.0s
  const zones = createDefaultStageZones(DEFAULT_STAGE);
  const delayedA = {
    robot: 9001,
    path: {
      robot: 9001,
      waypoints: [
        { xM: 0.0, yM: 0.0, headingRad: 0, tShowUs: 5_000_000 },
        { xM: 4.8, yM: 0.0, headingRad: 0, tShowUs: 7_000_000 },
      ],
    },
    footprint: DEFAULT_FOOTPRINT,
  };
  const delayedB = {
    robot: 9002,
    path: {
      robot: 9002,
      waypoints: [
        { xM: 2.0, yM: 0.0, headingRad: 0, tShowUs: 5_000_000 },
        { xM: 2.0, yM: 0.0, headingRad: 0, tShowUs: 7_000_000 },
      ],
    },
    footprint: DEFAULT_FOOTPRINT,
  };
  const rep = checkMultiRobotInterference([delayedA, delayedB], {
    marginM: 0.15,
    sampleIntervalS: Number.NaN, // 同时验证非有限 sampleIntervalS 安全回退 0.02s
    stage: DEFAULT_STAGE,
    stageZones: zones,
  });
  assert.equal(rep.sampleIntervalS, 0.02);
  assert.equal(rep.ok, false);
  assert.equal(rep.conflicts.length, 1);
  assert.ok(
    rep.conflicts[0]!.earliestConflictTimeS !== null && rep.conflicts[0]!.earliestConflictTimeS > 5.0,
    `非零起步冲突时刻应 > 5.0s，实际 ${rep.conflicts[0]!.earliestConflictTimeS}`,
  );
  assert.ok(rep.conflicts[0]!.minClearanceTimeS > 5.0);
  const zAuditA = rep.zoneAudits.find((z) => z.robot === 9001)!;
  assert.equal(zAuditA.ok, false);
  assert.ok(
    zAuditA.earliestViolationTimeS !== null && zAuditA.earliestViolationTimeS > 6.5,
    `安全区违例时刻应 > 6.5s，实际 ${zAuditA.earliestViolationTimeS}`,
  );
  assert.ok(zAuditA.violations[0]!.tShowS > 6.5);
});

test('FRC_FIELD_PRESETS 包含 frc2026（16.541×8.069m）预设且 SE(2) 居中变换可逆', () => {
  const p2026 = FRC_FIELD_PRESETS.frc2026;
  assert.equal(p2026.lengthM, 16.541);
  assert.equal(p2026.widthM, 8.069);

  const t = createFieldCenterToStageTransform(p2026.lengthM, p2026.widthM);
  const center = applyCoordinateTransformToPoint(p2026.lengthM / 2, p2026.widthM / 2, t);
  assert.ok(Math.abs(center.xM) < 1e-12);
  assert.ok(Math.abs(center.yM) < 1e-12);

  const corner = applyCoordinateTransformToPoint(0, 0, t);
  assert.ok(Math.abs(corner.xM + p2026.lengthM / 2) < 1e-12);
  assert.ok(Math.abs(corner.yM + p2026.widthM / 2) < 1e-12);

  const inv = inverseCoordinateTransform(t);
  const back = applyCoordinateTransformToPoint(corner.xM, corner.yM, inv);
  assert.ok(Math.abs(back.xM) < 1e-12);
  assert.ok(Math.abs(back.yM) < 1e-12);
});
