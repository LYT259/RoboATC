/**
 * hotReload.test.ts —— §9.2 排练期路径热重载核心引擎单元测试。
 *
 * 覆盖：
 *  1. 纯 TS SHA-256 与内容指纹稳定性（含行尾归一化与伴读 settings.json 联动）；
 *  2. 严格 fail-closed 安全门 evaluateHotReloadGate（空闲放行 + 6+ 非空闲/急停/锁定/巡边/异常上下文拒收）；
 *  3. 四类外部格式复用（PathPlanner .path + settings.json、Choreo .traj、GhostAuto、RoboATC JSON）；
 *  4. 损坏/非法/超限文件严格 fail-closed 拒收；
 *  5. Diff 引擎：航点数、时长、起终点漂移、最大速度、膨胀 OBB-SAT 干涉增减与舞台四区合规性复核；
 *  6. 不可变应用与一键回滚快照（含已有机器人替换与新增机器人回滚）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_FOOTPRINT,
  DEFAULT_STAGE,
  HOT_RELOAD_PENDING_NOTICE_ZH,
  applyHotReloadToShow,
  computePathContentFingerprint,
  computePathSummaryMetrics,
  createDefaultStageZones,
  evaluateHotReloadDiff,
  evaluateHotReloadGate,
  parseHotReloadCandidate,
  rollbackHotReloadOnShow,
  sha256Hex,
  shortFingerprint,
  utf8ByteLength,
  type HotReloadSafetyContext,
  type RobotFootprint,
  type RobotShowPath,
  type Show,
} from '../src/index.ts';

function approx(actual: number, expected: number, tol = 1e-4): void {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= tol,
    `expected ${actual} ≈ ${expected} (±${tol})`,
  );
}

function makeLinearRoboAtcPath(
  robot: number,
  pts: Array<{ xM: number; yM: number; headingRad?: number; tShowUs: number }>,
): RobotShowPath {
  return {
    robot,
    waypoints: pts.map((p) => ({
      xM: p.xM,
      yM: p.yM,
      headingRad: p.headingRad ?? 0,
      tShowUs: p.tShowUs,
    })),
  };
}

function makePathPlannerJson(anchorEndX: number, anchorEndY: number, maxVel = 2.0): string {
  return JSON.stringify({
    version: '2025.0',
    waypoints: [
      {
        anchor: { x: 4.0, y: 4.0 },
        prevControl: null,
        nextControl: { x: 5.0, y: 4.0 },
        isLocked: false,
        linkedName: null,
      },
      {
        anchor: { x: anchorEndX, y: anchorEndY },
        prevControl: { x: anchorEndX - 1.0, y: anchorEndY },
        nextControl: null,
        isLocked: false,
        linkedName: null,
      },
    ],
    rotationTargets: [],
    constraintZones: [],
    pointTowardsZones: [],
    eventMarkers: [
      {
        name: 'turret_ready',
        waypointRelativePos: 0.5,
        command: { type: 'named', data: { name: 'TurretReady' } },
      },
    ],
    globalConstraints: {
      maxVelocity: maxVel,
      maxAcceleration: 2.0,
      maxAngularVelocity: 360,
      maxAngularAcceleration: 540,
      nominalVoltage: 12,
      unlimited: false,
    },
    idealStartingState: { velocity: 0, rotation: 0 },
    goalEndState: { velocity: 0, rotation: 0 },
    reversed: false,
    useDefaultConstraints: false,
  });
}

function makeSettingsJson(lengthM: number, widthM: number): string {
  return JSON.stringify({
    robotWidth: widthM,
    robotLength: lengthM,
    holonomicMode: true,
    robotMass: 52.0,
    robotMOI: 6.1,
    maxDriveSpeed: 4.5,
    flModuleX: 0.28,
    flModuleY: 0.28,
    frModuleX: 0.28,
    frModuleY: -0.28,
    blModuleX: -0.28,
    blModuleY: 0.28,
    brModuleX: -0.28,
    brModuleY: -0.28,
  });
}

function makeChoreoTrajJson(endX: number, endY: number, durationS = 4.0): string {
  return JSON.stringify({
    name: 'rehearsal-choreo',
    version: 1,
    trajectory: {
      samples: [
        { t: 0, x: -2.0, y: 0.0, heading: 0, vx: 0, vy: 0, omega: 0 },
        { t: durationS / 2, x: (-2.0 + endX) / 2, y: endY / 2, heading: 0, vx: 1, vy: 0, omega: 0 },
        { t: durationS, x: endX, y: endY, heading: 0.5, vx: 0, vy: 0, omega: 0 },
      ],
      splits: [0],
    },
    events: [],
  });
}

function makeGhostAutoJson(endX: number, endY: number): string {
  return JSON.stringify({
    version: '1.0',
    name: 'ghost-rehearsal',
    bumperSize: { width: 0.92, height: 0.84 },
    states: [
      { t: 0, x: -2.0, y: -1.0, rotation: 0 },
      { t: 2.0, x: 0.0, y: -1.0, rotation: 0 },
      { t: 4.0, x: endX, y: endY, rotation: 0.25 },
    ],
  });
}

test('SHA-256 标准向量与内容指纹稳定性（含行尾归一化与伴读 settings.json 联动）', () => {
  // NIST FIPS 180-4 标准向量
  assert.equal(
    sha256Hex(''),
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  );
  assert.equal(
    sha256Hex('abc'),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  );
  assert.equal(utf8ByteLength('舞台ABC'), 9);

  const rawLf = '{"a":1}\n{"b":2}\n';
  const rawCrlf = '{"a":1}\r\n{"b":2}\r\n';
  const fp1 = computePathContentFingerprint(rawLf);
  const fp2 = computePathContentFingerprint(rawCrlf);
  const fpChanged = computePathContentFingerprint('{"a":1}\n{"b":3}\n');
  const fpWithSettingsA = computePathContentFingerprint(rawLf, makeSettingsJson(0.9, 0.8));
  const fpWithSettingsB = computePathContentFingerprint(rawLf, makeSettingsJson(1.05, 0.95));

  assert.equal(fp1, fp2, 'CRLF/LF 换行符差异不应导致假变更');
  assert.notEqual(fp1, fpChanged, '内容变动必须生成不同指纹');
  assert.notEqual(fp1, fpWithSettingsA, '附加伴读 settings.json 必须生成新指纹');
  assert.notEqual(fpWithSettingsA, fpWithSettingsB, '伴读 settings.json 变动必须生成新指纹');
  assert.equal(shortFingerprint(fp1, 8).length, 8);
  assert.equal(shortFingerprint(null), '—');
});

test('evaluateHotReloadGate 严格 fail-closed：仅空闲放行，6+ 非空闲/急停/锁定/巡边/异常全部拒收', () => {
  const safeIdle: HotReloadSafetyContext = {
    showPhase: 'idle',
    estopLatched: false,
    showModeLocked: false,
    perimeterRunning: false,
  };
  const allowRes = evaluateHotReloadGate(safeIdle);
  assert.equal(allowRes.allowed, true);
  assert.equal(allowRes.reason, null);
  assert.deepEqual(allowRes.reasons, []);

  // 至少 6 种显式非空闲/急停/锁定/巡边状态，逐一严格拒收并包含统一提示语
  const blockedCases: Array<[string, HotReloadSafetyContext, string]> = [
    ['armed 态', { ...safeIdle, showPhase: 'armed' }, 'show_phase_armed'],
    ['running 态', { ...safeIdle, showPhase: 'running' }, 'show_phase_running'],
    ['held 态', { ...safeIdle, showPhase: 'held' }, 'show_phase_held'],
    ['stopped 态', { ...safeIdle, showPhase: 'stopped' }, 'show_phase_stopped'],
    ['急停锁存', { ...safeIdle, estopLatched: true }, 'estop_latched'],
    ['演出模式锁', { ...safeIdle, showModeLocked: true }, 'show_mode_locked'],
    ['低速巡边中', { ...safeIdle, perimeterRunning: true }, 'perimeter_running'],
  ];

  for (const [label, ctx, expectedReason] of blockedCases) {
    const res = evaluateHotReloadGate(ctx);
    assert.equal(res.allowed, false, `${label} 必须拒收`);
    assert.equal(res.reason, expectedReason, `${label} 阻断原因应为 ${expectedReason}`);
    assert.ok(
      res.message.includes(HOT_RELOAD_PENDING_NOTICE_ZH),
      `${label} 提示语必须包含「${HOT_RELOAD_PENDING_NOTICE_ZH}」，实得：${res.message}`,
    );
  }

  // 多条件叠加：急停优先，且完整披露全部命中原因
  const multiRes = evaluateHotReloadGate({
    showPhase: 'running',
    estopLatched: true,
    showModeLocked: true,
    perimeterRunning: true,
  });
  assert.equal(multiRes.allowed, false);
  assert.equal(multiRes.reason, 'estop_latched');
  assert.deepEqual(multiRes.reasons, [
    'estop_latched',
    'show_mode_locked',
    'perimeter_running',
    'show_phase_running',
  ]);

  // 缺失/非法运行时上下文必须 fail-closed
  assert.equal(evaluateHotReloadGate(null).allowed, false);
  assert.equal(evaluateHotReloadGate(undefined).allowed, false);
  assert.equal(
    evaluateHotReloadGate({
      showPhase: 'weird-phase' as HotReloadSafetyContext['showPhase'],
      estopLatched: false,
      showModeLocked: false,
      perimeterRunning: false,
    }).reason,
    'unknown_show_phase',
  );
  assert.equal(
    evaluateHotReloadGate({
      showPhase: 'idle',
      estopLatched: undefined as unknown as boolean,
      showModeLocked: false,
      perimeterRunning: false,
    }).reason,
    'estop_latched',
  );
});

test('parseHotReloadCandidate 100% 复用既有四类外部路径解析并严格拒收损坏/非法/超限文件', () => {
  // 1. PathPlanner .path + settings.json 伴读
  const ppRes = parseHotReloadCandidate(makePathPlannerJson(8.0, 4.0), {
    targetRobot: 9001,
    filename: 'lead.path',
    companionSettingsInput: makeSettingsJson(0.96, 0.86),
    fieldCenterToStage: { fieldLengthM: 12, fieldWidthM: 8 },
  });
  assert.equal(ppRes.ok, true);
  if (ppRes.ok) {
    assert.equal(ppRes.imported.format, 'pathplanner-path');
    assert.equal(ppRes.imported.path.robot, 9001);
    assert.equal(ppRes.imported.footprintSource, 'settings.json');
    approx(ppRes.imported.footprint.lengthM, 0.96);
    approx(ppRes.imported.footprint.widthM, 0.86);
    assert.equal(ppRes.imported.events.length, 1);
  }

  // 2. Choreo .traj
  const choreoRes = parseHotReloadCandidate(makeChoreoTrajJson(2.0, 0.0, 5.0), {
    targetRobot: 9002,
    filename: 'sweep.traj',
  });
  assert.equal(choreoRes.ok, true);
  if (choreoRes.ok) {
    assert.equal(choreoRes.imported.format, 'choreo-traj');
    approx(choreoRes.imported.durationS, 5.0);
  }

  // 3. GhostAuto JSON
  const ghostRes = parseHotReloadCandidate(makeGhostAutoJson(2.0, -1.0), {
    targetRobot: 9003,
    filename: 'demo.ghostauto',
  });
  assert.equal(ghostRes.ok, true);
  if (ghostRes.ok) {
    assert.equal(ghostRes.imported.format, 'ghostauto');
    approx(ghostRes.imported.footprint.lengthM, 0.92);
  }

  // 4. RoboATC 原生 JSON
  const nativePath = makeLinearRoboAtcPath(9004, [
    { xM: -2, yM: 1, tShowUs: 0 },
    { xM: 2, yM: 1, tShowUs: 4_000_000 },
  ]);
  const nativeRes = parseHotReloadCandidate(JSON.stringify(nativePath), {
    targetRobot: 9004,
    filename: 'r9004.json',
  });
  assert.equal(nativeRes.ok, true);

  // 5. 损坏/非法/超限文件严格 fail-closed 拒收
  const badEmpty = parseHotReloadCandidate('   ');
  assert.equal(badEmpty.ok, false);
  if (!badEmpty.ok) assert.equal(badEmpty.error.code, 'EMPTY_INPUT');

  const badJson = parseHotReloadCandidate('{"waypoints": [{"anchor": {"x": 1, "y": 2}}');
  assert.equal(badJson.ok, false);
  if (!badJson.ok) assert.equal(badJson.error.code, 'INVALID_JSON');

  const badNaNLiteral = parseHotReloadCandidate(
    '{"robot":9001,"waypoints":[{"xM":NaN,"yM":0,"headingRad":0,"tShowUs":0},{"xM":1,"yM":0,"headingRad":0,"tShowUs":1000000}]}',
  );
  assert.equal(badNaNLiteral.ok, false);

  const badNullCoord = parseHotReloadCandidate(
    JSON.stringify({
      robot: 9001,
      waypoints: [
        { xM: null, yM: 0, headingRad: 0, tShowUs: 0 },
        { xM: 1, yM: 0, headingRad: 0, tShowUs: 1_000_000 },
      ],
    }),
  );
  assert.equal(badNullCoord.ok, false);

  const badTimeOrder = parseHotReloadCandidate(
    JSON.stringify({
      robot: 9001,
      waypoints: [
        { xM: -1, yM: 0, headingRad: 0, tShowUs: 2_000_000 },
        { xM: 1, yM: 0, headingRad: 0, tShowUs: 1_000_000 },
      ],
    }),
  );
  assert.equal(badTimeOrder.ok, false);
  if (!badTimeOrder.ok) assert.equal(badTimeOrder.error.code, 'INVALID_TIMESTAMPS');

  const badSingleWp = parseHotReloadCandidate(
    JSON.stringify({
      robot: 9001,
      waypoints: [{ xM: 0, yM: 0, headingRad: 0, tShowUs: 0 }],
    }),
  );
  assert.equal(badSingleWp.ok, false);

  const badNul = parseHotReloadCandidate(`${JSON.stringify(nativePath)}\0`);
  assert.equal(badNul.ok, false);
  if (!badNul.ok) assert.equal(badNul.error.code, 'NULL_BYTE_DETECTED');

  const badOversize = parseHotReloadCandidate(JSON.stringify(nativePath), { maxFileBytes: 64 });
  assert.equal(badOversize.ok, false);
  if (!badOversize.ok) assert.equal(badOversize.error.code, 'FILE_TOO_LARGE');

  const badSettings = parseHotReloadCandidate(makePathPlannerJson(8.0, 4.0), {
    companionSettingsInput: '{"robotWidth": -1, "robotLength": 99}',
  });
  assert.equal(badSettings.ok, false);
  if (!badSettings.ok) assert.equal(badSettings.error.code, 'INVALID_SETTINGS');
});

test('evaluateHotReloadDiff 精确计算航点/时长/起终点漂移/最大速度、膨胀 OBB-SAT 干涉增减与舞台四区复核', () => {
  const stageZones = createDefaultStageZones(DEFAULT_STAGE);
  const footprints = new Map<number, RobotFootprint>([
    [9001, { ...DEFAULT_FOOTPRINT }],
    [9002, { ...DEFAULT_FOOTPRINT }],
  ]);

  // 初始两机安全平行车道（y = -1.2 与 y = +1.2，中心距 2.4m >> 0.8 + 0.15 = 0.95m）
  const baseShow: Show = {
    id: 'rehearsal-show',
    durationShowUs: 4_000_000,
    stageZones,
    paths: [
      makeLinearRoboAtcPath(9001, [
        { xM: -2.0, yM: -1.2, tShowUs: 0 },
        { xM: 2.0, yM: -1.2, tShowUs: 4_000_000 },
      ]),
      makeLinearRoboAtcPath(9002, [
        { xM: -2.0, yM: 1.2, tShowUs: 0 },
        { xM: 2.0, yM: 1.2, tShowUs: 4_000_000 },
      ]),
    ],
  };

  // A. 安全小改版：9001 起终点轻微漂移、增加中间航点、缩短时长提升最大速度，仍零干涉且四区合规
  const safeUpdateText = JSON.stringify(
    makeLinearRoboAtcPath(9001, [
      { xM: -1.7, yM: -1.2, tShowUs: 0 }, // 起点漂移 +0.3m
      { xM: 0.0, yM: -1.2, tShowUs: 1_500_000 },
      { xM: 2.4, yM: -1.2, tShowUs: 3_000_000 }, // 终点漂移 +0.4m, 总时长 3s
    ]),
  );
  const safeParsed = parseHotReloadCandidate(safeUpdateText, { targetRobot: 9001 });
  assert.equal(safeParsed.ok, true);
  if (!safeParsed.ok) return;

  const safeDiff = evaluateHotReloadDiff(baseShow, safeParsed.imported, {
    footprintsByRobot: footprints,
    stage: DEFAULT_STAGE,
    stageZones,
    afterFingerprint: safeParsed.fingerprint,
  });

  assert.equal(safeDiff.waypointsBefore, 2);
  assert.equal(safeDiff.waypointsAfter, 3);
  assert.equal(safeDiff.waypointsDelta, 1);
  approx(safeDiff.durationBeforeS, 4.0);
  approx(safeDiff.durationAfterS, 3.0);
  approx(safeDiff.durationDeltaS, -1.0);
  approx(safeDiff.startDriftM, 0.3, 1e-3);
  approx(safeDiff.endDriftM, 0.4, 1e-3);
  approx(safeDiff.maxSpeedBeforeMps, 1.0, 1e-3);
  approx(safeDiff.maxSpeedAfterMps, 2.4 / 1.5, 1e-3); // 1.6 m/s
  assert.equal(safeDiff.interferenceBeforeCount, 0);
  assert.equal(safeDiff.interferenceAfterCount, 0);
  assert.equal(safeDiff.zoneCompliantBefore, true);
  assert.equal(safeDiff.zoneCompliantAfter, true);
  assert.equal(safeDiff.hasNewRisk, false);

  // B. 引入新干涉：将 9001 移至与 9002 迎面交叉碰撞（y = +1.2）
  const collideText = JSON.stringify(
    makeLinearRoboAtcPath(9001, [
      { xM: 2.0, yM: 1.2, headingRad: Math.PI, tShowUs: 0 },
      { xM: -2.0, yM: 1.2, headingRad: Math.PI, tShowUs: 4_000_000 },
    ]),
  );
  const collideParsed = parseHotReloadCandidate(collideText, { targetRobot: 9001 });
  assert.equal(collideParsed.ok, true);
  if (!collideParsed.ok) return;

  const collideDiff = evaluateHotReloadDiff(baseShow, collideParsed.imported, {
    footprintsByRobot: footprints,
    stage: DEFAULT_STAGE,
    stageZones,
    afterFingerprint: collideParsed.fingerprint,
  });

  assert.equal(collideDiff.interferenceBeforeCount, 0);
  assert.equal(collideDiff.interferenceAfterCount, 1);
  assert.equal(collideDiff.interferenceDelta, 1);
  assert.equal(collideDiff.physicalCollisionsAfter, 1);
  assert.equal(collideDiff.newConflictPairs.length, 1);
  assert.equal(collideDiff.hasNewInterference, true);
  assert.equal(collideDiff.hasNewRisk, true);

  // C. 干涉消解：从已冲突 Show 改为安全路径，interferenceBeforeCount=1 → interferenceAfterCount=0
  const conflictedShow: Show = {
    ...baseShow,
    paths: [collideParsed.imported.path, baseShow.paths[1]!],
  };
  const resolvedDiff = evaluateHotReloadDiff(conflictedShow, safeParsed.imported, {
    footprintsByRobot: footprints,
    stage: DEFAULT_STAGE,
    stageZones,
    afterFingerprint: safeParsed.fingerprint,
  });
  assert.equal(resolvedDiff.interferenceBeforeCount, 1);
  assert.equal(resolvedDiff.interferenceAfterCount, 0);
  assert.equal(resolvedDiff.interferenceDelta, -1);
  assert.equal(resolvedDiff.resolvedConflictPairs.length, 1);
  assert.equal(resolvedDiff.hasNewRisk, false);

  // D. 舞台四区安全区违例：将 9001 路线探入外圈安全区（x = 5.7m，超出 6 - 0.8 = 5.2m 安全区边界）
  const safetyIntrusionText = JSON.stringify(
    makeLinearRoboAtcPath(9001, [
      { xM: -2.0, yM: -1.2, tShowUs: 0 },
      { xM: 5.7, yM: -1.2, tShowUs: 4_000_000 },
    ]),
  );
  const intrusionParsed = parseHotReloadCandidate(safetyIntrusionText, { targetRobot: 9001 });
  assert.equal(intrusionParsed.ok, true);
  if (!intrusionParsed.ok) return;

  const zoneDiff = evaluateHotReloadDiff(baseShow, intrusionParsed.imported, {
    footprintsByRobot: footprints,
    stage: DEFAULT_STAGE,
    stageZones,
    afterFingerprint: intrusionParsed.fingerprint,
  });
  assert.equal(zoneDiff.zoneCompliantBefore, true);
  assert.equal(zoneDiff.zoneCompliantAfter, false);
  assert.equal(zoneDiff.hasNewZoneViolation, true);
  assert.equal(zoneDiff.hasNewRisk, true);
  assert.ok(zoneDiff.zoneViolationsAfterCount > 0);
  assert.ok(zoneDiff.firstZoneViolationMessage !== null);

  // E. 伴读 settings.json 增大真实保险杠外廓暴露膨胀 OBB-SAT 裕度侵入
  // 两车初始间距 1.10m（0.80m 宽 + 0.15m 裕度 → 净距 0.30m 安全）；
  // 新伴读 settings.json 将 9001 宽改为 1.24m → 两车真实净距 = 1.10 - (0.62 + 0.40) = 0.08m < 0.15m 裕度！
  const closeShow: Show = {
    id: 'bumper-margin-show',
    durationShowUs: 4_000_000,
    stageZones,
    paths: [
      makeLinearRoboAtcPath(9001, [
        { xM: -2.0, yM: 0.0, tShowUs: 0 },
        { xM: 2.0, yM: 0.0, tShowUs: 4_000_000 },
      ]),
      makeLinearRoboAtcPath(9002, [
        { xM: -2.0, yM: 1.1, tShowUs: 0 },
        { xM: 2.0, yM: 1.1, tShowUs: 4_000_000 },
      ]),
    ],
  };
  const wideBumperParsed = parseHotReloadCandidate(
    JSON.stringify(closeShow.paths[0]),
    {
      targetRobot: 9001,
      companionSettingsInput: makeSettingsJson(0.9, 1.24),
    },
  );
  assert.equal(wideBumperParsed.ok, true);
  if (!wideBumperParsed.ok) return;
  const wideDiff = evaluateHotReloadDiff(closeShow, wideBumperParsed.imported, {
    footprintsByRobot: footprints,
    stage: DEFAULT_STAGE,
    stageZones,
    afterFingerprint: wideBumperParsed.fingerprint,
  });
  assert.equal(wideDiff.interferenceBeforeCount, 0);
  assert.equal(wideDiff.interferenceAfterCount, 1);
  assert.equal(wideDiff.newConflictPairs[0]?.status, 'margin-intrusion');
  assert.equal(wideDiff.hasNewInterference, true);
});

test('applyHotReloadToShow 与 rollbackHotReloadOnShow 保持不可变并精确恢复上一版路径与保险杠', () => {
  const originalPath = makeLinearRoboAtcPath(9001, [
    { xM: -2.0, yM: -1.0, tShowUs: 0 },
    { xM: 2.0, yM: -1.0, tShowUs: 4_000_000 },
  ]);
  const show: Show = {
    id: 'rollback-test',
    durationShowUs: 4_000_000,
    paths: [originalPath],
  };
  const footprints = new Map<number, RobotFootprint>([[9001, { lengthM: 0.9, widthM: 0.8 }]]);

  const updatedParsed = parseHotReloadCandidate(makePathPlannerJson(9.0, 4.0), {
    targetRobot: 9001,
    companionSettingsInput: makeSettingsJson(1.02, 0.88),
    fieldCenterToStage: { fieldLengthM: 12, fieldWidthM: 8 },
  });
  assert.equal(updatedParsed.ok, true);
  if (!updatedParsed.ok) return;

  const applied = applyHotReloadToShow({
    show,
    imported: updatedParsed.imported,
    watchId: 'watch-1',
    filename: 'lead.path',
    appliedFingerprint: updatedParsed.fingerprint,
    previousFingerprint: 'sha256:old',
    diffSummaryLine: '#9001 updated',
    footprintsByRobot: footprints,
    snapshotId: 'snap-1',
    appliedAtMs: 123456,
  });

  // 原 Show 未被就地篡改
  assert.equal(show.paths[0]!.waypoints.length, 2);
  assert.equal(applied.nextShow.paths[0]!.waypoints.length, updatedParsed.imported.path.waypoints.length);
  approx(applied.nextFootprint.lengthM, 1.02);

  // 回滚应完整还原旧路径、旧时长与旧保险杠
  const rolled = rollbackHotReloadOnShow(applied.nextShow, applied.rollbackSnapshot);
  assert.equal(rolled.nextShow.durationShowUs, 4_000_000);
  assert.deepEqual(rolled.nextShow.paths[0], originalPath);
  approx(rolled.restoredFootprint.lengthM, 0.9);
  approx(rolled.restoredFootprint.widthM, 0.8);

  // 新增机器人回滚：应将其路径从 Show 中彻底移除
  const newRobotParsed = parseHotReloadCandidate(makeChoreoTrajJson(2.0, 0.5, 6.0), {
    targetRobot: 9009,
  });
  assert.equal(newRobotParsed.ok, true);
  if (!newRobotParsed.ok) return;

  const added = applyHotReloadToShow({
    show,
    imported: newRobotParsed.imported,
    watchId: 'watch-new',
    filename: 'r9009.traj',
    appliedFingerprint: newRobotParsed.fingerprint,
    previousFingerprint: null,
    diffSummaryLine: '#9009 added',
    footprintsByRobot: footprints,
    snapshotId: 'snap-2',
    appliedAtMs: 123457,
  });
  assert.equal(added.nextShow.paths.length, 2);
  assert.equal(added.nextShow.durationShowUs, 6_000_000);

  const rolledAdded = rollbackHotReloadOnShow(added.nextShow, added.rollbackSnapshot);
  assert.equal(rolledAdded.nextShow.paths.length, 1);
  assert.equal(rolledAdded.nextShow.durationShowUs, 4_000_000);
  assert.equal(rolledAdded.restoredPath, null);

  // 空路径 summary metrics 安全返回零值
  const emptyM = computePathSummaryMetrics(null);
  assert.equal(emptyM.waypointCount, 0);
  assert.equal(emptyM.startPose, null);
});

test('边界回归：无 stageZones 旧 Show 降级兼容、航点数与伴读体积上限拒收、事件标记完整往返', () => {
  // 1. 无 stageZones 的旧 Show 不崩溃且仍执行 OBB-SAT 干涉分析
  const legacyShow: Show = {
    id: 'legacy-no-zones',
    durationShowUs: 4_000_000,
    paths: [
      {
        robot: 9001,
        waypoints: [
          { xM: -2, yM: -1, headingRad: 0, tShowUs: 0, event: { kind: 'pause', durationS: 0.5 } },
          { xM: 2, yM: -1, headingRad: 0, tShowUs: 4_000_000, event: { kind: 'turret', angleRad: 1.2 } },
        ],
      },
    ],
  };

  const nextCandidate = parseHotReloadCandidate(
    JSON.stringify({
      robot: 9001,
      waypoints: [
        { xM: -1.5, yM: -1, headingRad: 0, tShowUs: 0 },
        { xM: 1.5, yM: -1, headingRad: 0, tShowUs: 4_000_000 },
      ],
    }),
    { targetRobot: 9001 },
  );
  assert.equal(nextCandidate.ok, true);
  if (!nextCandidate.ok) return;

  const legacyDiff = evaluateHotReloadDiff(legacyShow, nextCandidate.imported, {
    stage: DEFAULT_STAGE,
  });
  assert.equal(legacyDiff.zoneCompliantAfter, true);
  assert.equal(legacyDiff.eventCountBefore, 2);

  // 应用后回滚应完整还原旧航点上的 event 标记（不丢失 pause/turret 事件）
  const applied = applyHotReloadToShow({
    show: legacyShow,
    imported: nextCandidate.imported,
    watchId: 'w-ev',
    filename: 'ev.json',
    appliedFingerprint: nextCandidate.fingerprint,
    previousFingerprint: null,
    diffSummaryLine: legacyDiff.summaryLine,
    snapshotId: 'snap-ev',
    appliedAtMs: 1,
  });
  const rolled = rollbackHotReloadOnShow(applied.nextShow, applied.rollbackSnapshot);
  assert.deepEqual(rolled.nextShow.paths[0]?.waypoints[0]?.event, { kind: 'pause', durationS: 0.5 });
  assert.deepEqual(rolled.nextShow.paths[0]?.waypoints[1]?.event, { kind: 'turret', angleRad: 1.2 });

  // 2. 超航点数上限与超伴读 settings.json 体积上限均严格 fail-closed 拒收
  const tooManyWps = parseHotReloadCandidate(
    JSON.stringify(
      makeLinearRoboAtcPath(9001, [
        { xM: -2, yM: 0, tShowUs: 0 },
        { xM: 0, yM: 0, tShowUs: 1_000_000 },
        { xM: 2, yM: 0, tShowUs: 2_000_000 },
      ]),
    ),
    { maxWaypoints: 2 },
  );
  assert.equal(tooManyWps.ok, false);
  if (!tooManyWps.ok) assert.equal(tooManyWps.error.code, 'TOO_MANY_WAYPOINTS');

  const bigSettings = parseHotReloadCandidate(makePathPlannerJson(8.0, 4.0), {
    companionSettingsInput: makeSettingsJson(0.9, 0.8),
    maxSettingsBytes: 32,
  });
  assert.equal(bigSettings.ok, false);
  if (!bigSettings.ok) assert.equal(bigSettings.error.code, 'SETTINGS_TOO_LARGE');
});
