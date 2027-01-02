/**
 * @roboatc/show-protocol 单元测试：
 * 覆盖核心协议兼容性与后续四个并行模块共用协议类型及安全不变量：
 *  1. 舞台四区多边形、限速/禁入规则与开演前巡边自检门禁（§10.24 / §10.26）；
 *  2. 局域网多机位监看、角色权限与全终端一键全场急停消息（§10.10 / §10.26）；
 *  3. 视觉改线轨迹上报与多机冲突 ETA 预警（§10.26）；
 *  4. 按键板先行指定/换任务/单机停止及让行续行状态与急停安全隔离（§10.26）。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CONFLICT_KINDS,
  CONFLICT_SEVERITIES,
  DISPATCH_CONFLICT_PHASES,
  KEYPAD_INPUT_SOURCES,
  LADDER_LEVELS,
  LADDER_SCALE,
  LAN_ALERT_CODES,
  LAN_HEARTBEAT_INTERVAL_MS,
  LAN_HEARTBEAT_TIMEOUT_MS,
  LAN_MONITOR_DEFAULT_PORT,
  LAN_MONITOR_PROTOCOL_VERSION,
  LAN_SHOW_PHASES,
  LAN_TERMINAL_ROLES,
  MULTI_DS_CONTROL_PORT,
  PERIMETER_CHECK_STATUSES,
  PERIMETER_VERIFICATION_PHASES,
  ROBOT_YIELD_MODES,
  ROUTE_SOURCES,
  SHOW_CLOCK_TIMEOUT_MS,
  STAGE_OPERATION_MODES,
  STAGE_ZONE_KINDS,
  STAGE_ZONE_SCHEMA_VERSION,
  SWITCH_TASK_KINDS,
  VISION_REROUTE_SCHEMA_VERSION,
  VISION_TASK_KINDS,
  buildLinearTrajectory,
  canAutoResumeAfterYield,
  createStageZoneRules,
  dispatchTopics,
  DispatchController,
  formatConflictPairId,
  fromKeypadDispatchCommand,
  getDefaultLanPermissions,
  isConflictKind,
  isConflictSeverity,
  isDispatchConflictPhase,
  isKeypadInputSource,
  isLadderLevel,
  isLanGlobalEstopTrigger,
  isLanReadonlyRole,
  isLanTerminalRole,
  isPerimeterReadyToStart,
  isRobotYieldMode,
  isRouteSource,
  isStageOperationMode,
  isStageZoneKind,
  isSwitchTaskKind,
  isVisionTaskKind,
  normalizeConflictRobotPair,
  normalizeStageZoneKind,
  ntTopics,
  parseKeypadAction,
  predictPairConflict,
  simTopology,
  toConflictPrediction,
  toDispatchConflictState,
  toKeypadDispatchCommand,
  toRobotYieldState,
  toVisionRerouteTrajectory,
  validateConflictPrediction,
  validateDispatchConflictState,
  validateKeypadDispatchCommand,
  validateLanClientMessage,
  validateLanServerMessage,
  validateRobotYieldState,
  validateStageZoneConfig,
  validateVisionRerouteTrajectory,
  type ConflictPrediction,
  type DispatchConflictState,
  type KeypadDispatchCommand,
  type LanClientMessage,
  type LanMonitorSnapshot,
  type LanServerMessage,
  type MultiDsControl,
  type PerimeterVerificationSummary,
  type RobotDispatchDirective,
  type RobotYieldState,
  type StageZoneConfig,
  type StageZoneSpeedPolicy,
  type VisionRerouteTrajectory,
} from '../src/index.ts';

function makeValidStageZoneConfig(): StageZoneConfig {
  const speedPolicy: StageZoneSpeedPolicy = {
    perimeterMaxSpeedMps: 0.45,
    interactionMaxSpeedMps: 0.8,
    entryExitMaxSpeedMps: 0.6,
    confirmedOnRobot: false,
  };
  return {
    schemaVersion: STAGE_ZONE_SCHEMA_VERSION,
    fieldMapId: 'stage-main-2027',
    speedPolicy,
    rules: createStageZoneRules(speedPolicy),
    perimeterClearanceM: 0.15,
    zones: [
      {
        id: 'safety-ring',
        kind: 'safety',
        label: '最外圈工作人员安全区',
        polygon: [
          { xM: -6, yM: -4 },
          { xM: 6, yM: -4 },
          { xM: 6, yM: 4 },
          { xM: -6, yM: 4 },
        ],
        holes: [
          [
            { xM: -5.2, yM: -3.2 },
            { xM: 5.2, yM: -3.2 },
            { xM: 5.2, yM: 3.2 },
            { xM: -5.2, yM: 3.2 },
          ],
        ],
      },
      {
        id: 'perf-center',
        kind: 'performance',
        label: '主表演区',
        polygon: [
          { xM: -5.2, yM: -2.0 },
          { xM: 5.2, yM: -2.0 },
          { xM: 5.2, yM: 1.6 },
          { xM: -5.2, yM: 1.6 },
        ],
      },
      {
        id: 'interaction-front',
        kind: 'interaction',
        label: '前缘观众互动区',
        polygon: [
          { xM: -5.2, yM: 1.6 },
          { xM: 5.2, yM: 1.6 },
          { xM: 5.2, yM: 3.2 },
          { xM: -5.2, yM: 3.2 },
        ],
      },
      {
        id: 'entry-exit-back',
        kind: 'entry-exit',
        label: '后台进退场区',
        polygon: [
          { xM: -2.2, yM: -3.2 },
          { xM: 2.2, yM: -3.2 },
          { xM: 2.2, yM: -2.0 },
          { xM: -2.2, yM: -2.0 },
        ],
      },
    ],
  };
}

function makeValidVisionReroute(): VisionRerouteTrajectory {
  return {
    schemaVersion: VISION_REROUTE_SCHEMA_VERSION,
    routeId: 'vision-9001-r3',
    robot: 9001,
    revision: 3,
    taskId: 'pickup-ball-1',
    taskKind: 'pickup_ball',
    source: 'vision_reroute',
    deviatesFromPlan: true,
    publishedAtShowUs: 10_000_000,
    validUntilShowUs: 15_000_000,
    target: {
      targetId: 'ball-7',
      label: 'ball',
      detector: 'yolo',
      confidence: 0.92,
      xM: 1.2,
      yM: 0.4,
      observedAtShowUs: 9_950_000,
    },
    points: [
      { xM: -1.0, yM: 0.0, headingRad: 0.2, tShowUs: 10_000_000, speedMps: 1.1 },
      { xM: 0.1, yM: 0.2, headingRad: 0.18, tShowUs: 11_000_000, speedMps: 1.0 },
      { xM: 1.2, yM: 0.4, headingRad: 0.18, tShowUs: 12_200_000, speedMps: 0.4 },
    ],
    rejoinShowUs: 16_000_000,
  };
}

function makeValidConflictPrediction(): ConflictPrediction {
  return {
    conflictId: formatConflictPairId(9002, 9001),
    kind: 'vision_vs_planned',
    severity: 'warning',
    robots: normalizeConflictRobotPair(9002, 9001),
    participants: [
      {
        robot: 9001,
        routeSource: 'vision_reroute',
        routeId: 'vision-9001-r3',
        etaEnterShowUs: 11_200_000,
        etaExitShowUs: 12_400_000,
        etaEnterS: 1.2,
        distanceToConflictM: 1.35,
        holdPoint: { xM: -0.35, yM: 0.1 },
      },
      {
        robot: 9002,
        routeSource: 'planned_show',
        routeId: null,
        etaEnterShowUs: 11_350_000,
        etaExitShowUs: 12_600_000,
        etaEnterS: 1.35,
        distanceToConflictM: 1.5,
        holdPoint: { xM: 0.2, yM: -0.9 },
      },
    ],
    conflictPoint: { xM: 0.2, yM: 0.22 },
    conflictRadiusM: 0.75,
    predictedMinSeparationM: 0.42,
    earliestEtaShowUs: 11_200_000,
    etaS: 1.2,
    timeDeltaS: 0.15,
    predictedAtMs: 50_000,
    requiresPriorityDecision: true,
  };
}

function makeValidDispatchState(
  overrides: Partial<DispatchConflictState> = {},
): DispatchConflictState {
  return {
    conflictId: 'conflict:9001-9002',
    robots: [9001, 9002],
    phase: 'waiting_both_stopped',
    priorityRobot: null,
    yieldingRobot: null,
    conflictCleared: false,
    decidedByCommandId: null,
    abortedByEstop: false,
    updatedAtMs: 51_000,
    ...overrides,
  };
}

function makeValidYieldState(overrides: Partial<RobotYieldState> = {}): RobotYieldState {
  return {
    robot: 9002,
    mode: 'yielding_stopped',
    conflictId: 'conflict:9001-9002',
    waitingForRobot: 9001,
    autoResumeEligible: true,
    blockedByEstop: false,
    yieldSpeedFactor: 0,
    activeTaskId: 'show-seg-2',
    updatedAtMs: 52_000,
    ...overrides,
  };
}

describe('show-protocol 核心契约与向后兼容', () => {
  it('保持既有安全阶梯、时钟、端口与 NT4 主题不变量，并导出新增主题', () => {
    assert.deepEqual(LADDER_LEVELS, ['P1', 'P2', 'P3']);
    assert.equal(LADDER_SCALE.P1, 0.05);
    assert.equal(LADDER_SCALE.P2, 0.25);
    assert.equal(LADDER_SCALE.P3, 1.0);
    assert.equal(isLadderLevel('P1'), true);
    assert.equal(isLadderLevel('P4'), false);
    assert.equal(SHOW_CLOCK_TIMEOUT_MS, 750);
    assert.equal(MULTI_DS_CONTROL_PORT, 5899);
    assert.equal(LAN_MONITOR_DEFAULT_PORT, 5900);
    assert.notEqual(LAN_MONITOR_DEFAULT_PORT, MULTI_DS_CONTROL_PORT);
    assert.equal(simTopology.wsPort(9001), 15801);

    // 既有 NT4 主题名不变
    assert.equal(ntTopics.pose(9001), '/roboatc/9001/pose');
    assert.equal(ntTopics.health(9001), '/roboatc/9001/health');
    assert.equal(ntTopics.command(9001), '/roboatc/9001/cmd');
    assert.equal(ntTopics.clock, '/roboatc/clock');
    assert.equal(ntTopics.ladder, '/roboatc/safety/ladder');

    // 新增四模块共用 NT4 主题
    assert.equal(ntTopics.stageZones, '/roboatc/stage/zones');
    assert.equal(ntTopics.visionRoute(9001), '/roboatc/9001/visionRoute');
    assert.equal(ntTopics.dispatchDirective(9001), '/roboatc/9001/dispatchDirective');
    assert.equal(ntTopics.yieldState(9001), '/roboatc/9001/yieldState');
    assert.equal(ntTopics.perimeterCheck(9001), '/roboatc/9001/perimeterCheck');
  });
});

describe('模块 1：舞台四区多边形、限速/禁入规则与开演前巡边门禁', () => {
  it('四区类型守卫与 staging 别名归一化正确', () => {
    assert.deepEqual(STAGE_ZONE_KINDS, ['performance', 'interaction', 'safety', 'entry-exit']);
    assert.deepEqual(STAGE_OPERATION_MODES, ['show', 'perimeter_check', 'entry_exit']);
    assert.equal(PERIMETER_CHECK_STATUSES.length, 4);
    assert.equal(PERIMETER_VERIFICATION_PHASES.length, 7);

    for (const k of STAGE_ZONE_KINDS) {
      assert.equal(isStageZoneKind(k), true);
      assert.equal(normalizeStageZoneKind(k), k);
    }
    assert.equal(isStageZoneKind('staging'), false);
    assert.equal(normalizeStageZoneKind('staging'), 'entry-exit');
    assert.equal(normalizeStageZoneKind('audience'), null);
    assert.equal(isStageOperationMode('perimeter_check'), true);
    assert.equal(isStageOperationMode('fast'), false);
  });

  it('createStageZoneRules 强制安全区禁入与零速，并约束互动区巡边速度', () => {
    const rules = createStageZoneRules({
      perimeterMaxSpeedMps: 0.5,
      interactionMaxSpeedMps: 0.4,
      entryExitMaxSpeedMps: 0.6,
    });
    assert.equal(rules.safety.entry, 'forbid');
    assert.equal(rules.safety.maxSpeedMps, 0);
    assert.equal(rules.safety.allowedDuringShow, false);
    assert.equal(rules.safety.allowedDuringEntryExit, false);
    assert.equal(rules.safety.violationAction, 'hard_stop');

    // 互动区巡边速度取 min(perimeterMaxSpeedMps, interactionMaxSpeedMps)
    assert.equal(rules.interaction.maxSpeedMps, 0.4);
    assert.equal(rules.interaction.perimeterMaxSpeedMps, 0.4);
    assert.equal(rules.performance.maxSpeedMps, null);
    assert.equal(rules.performance.perimeterMaxSpeedMps, 0.5);
    assert.equal(rules['entry-exit'].allowedDuringShow, false);
    assert.equal(rules['entry-exit'].allowedDuringEntryExit, true);

    assert.throws(() =>
      createStageZoneRules({
        perimeterMaxSpeedMps: 0,
        interactionMaxSpeedMps: 0.8,
        entryExitMaxSpeedMps: null,
      }),
    );
    assert.throws(() =>
      createStageZoneRules({
        perimeterMaxSpeedMps: 0.5,
        interactionMaxSpeedMps: Number.NaN,
        entryExitMaxSpeedMps: null,
      }),
    );
  });

  it('validateStageZoneConfig 放行合法四区配置并拒绝一切安全放宽与畸形输入', () => {
    const valid = makeValidStageZoneConfig();
    assert.deepEqual(validateStageZoneConfig(valid), []);

    // 非对象 / 错版本 / 负余量
    assert.ok(validateStageZoneConfig(null).length > 0);
    assert.ok(validateStageZoneConfig({ ...valid, schemaVersion: 2 }).length > 0);
    assert.ok(validateStageZoneConfig({ ...valid, perimeterClearanceM: -0.1 }).length > 0);

    // 企图放宽 safety 区规则必须拒绝
    const relaxedSafetyRule = structuredClone(valid);
    relaxedSafetyRule.rules.safety.entry = 'allow';
    relaxedSafetyRule.rules.safety.maxSpeedMps = 0.2;
    relaxedSafetyRule.rules.safety.allowedDuringShow = true;
    const safetyErrs = validateStageZoneConfig(relaxedSafetyRule);
    assert.ok(safetyErrs.length >= 3, `预期至少 3 条 safety 违例，实际: ${safetyErrs.join('; ')}`);

    // 企图经 ruleOverride 放宽 safety 区或移除 interaction 限速必须拒绝
    const relaxedOverride = structuredClone(valid);
    relaxedOverride.zones[0]!.ruleOverride = { entry: 'allow', maxSpeedMps: 0.5 };
    relaxedOverride.zones[2]!.ruleOverride = { maxSpeedMps: null };
    const overrideErrs = validateStageZoneConfig(relaxedOverride);
    assert.ok(overrideErrs.some((e) => e.includes('safety')));
    assert.ok(overrideErrs.some((e) => e.includes('interaction')));

    // 少于 3 顶点 / NaN 坐标 / 重复 ID / 非法 holes / 非法 violationAction / 负进退场速度
    const badPoly = structuredClone(valid);
    badPoly.zones[1]!.polygon = [
      { xM: 0, yM: 0 },
      { xM: Number.NaN, yM: 1 },
    ];
    badPoly.zones[2]!.id = badPoly.zones[1]!.id;
    badPoly.zones[0]!.holes = [[{ xM: 0, yM: 0 }, { xM: 1, yM: 1 }]];
    badPoly.zones[1]!.ruleOverride = {
      violationAction: 'warn' as unknown as 'hard_stop',
      perimeterMaxSpeedMps: -0.2,
    };
    badPoly.speedPolicy.entryExitMaxSpeedMps = -0.5;
    const polyErrs = validateStageZoneConfig(badPoly);
    assert.ok(polyErrs.some((e) => e.includes('至少需要 3 个顶点')));
    assert.ok(polyErrs.some((e) => e.includes('重复')));
    assert.ok(polyErrs.some((e) => e.includes('holes[0]')));
    assert.ok(polyErrs.some((e) => e.includes('violationAction')));
    assert.ok(polyErrs.some((e) => e.includes('entryExitMaxSpeedMps')));
  });

  it('isPerimeterReadyToStart 严格执行静态就位 + 动态巡边 + 归位 + 零违规全员通过门禁', () => {
    const baseMetrics = {
      startPoseErrorM: 0.03,
      startHeadingErrorRad: 0.02,
      maxOdometryDriftM: 0.05,
      peakDriveCurrentA: 14.5,
      linkRttMs: 8,
      clockOffsetMs: 2,
      minSafetyClearanceM: 0.22,
      minRobotClearanceM: 1.4,
      zoneViolations: 0,
    };
    const summary: PerimeterVerificationSummary = {
      showId: 'show-2027',
      phase: 'passed',
      allPassed: true,
      updatedAtMs: 1000,
      reports: [
        {
          robot: 9001,
          status: 'passed',
          staticPosePassed: true,
          dynamicLoopPassed: true,
          returnedToStart: true,
          metrics: { ...baseMetrics },
          warnings: [],
          failureReasons: [],
          updatedAtMs: 1000,
        },
        {
          robot: 9002,
          status: 'passed',
          staticPosePassed: true,
          dynamicLoopPassed: true,
          returnedToStart: true,
          metrics: { ...baseMetrics },
          warnings: [],
          failureReasons: [],
          updatedAtMs: 1000,
        },
      ],
    };

    assert.equal(isPerimeterReadyToStart(summary, [9001, 9002]), true);
    // 缺机拒绝
    assert.equal(isPerimeterReadyToStart(summary, [9001, 9002, 9003]), false);
    // 空队号列表 fail-closed
    assert.equal(isPerimeterReadyToStart(summary, []), false);

    // 任一机未通过静态就位或未归位或有越界违规，门禁必须拒绝
    const unreturned = structuredClone(summary);
    unreturned.reports[1]!.returnedToStart = false;
    assert.equal(isPerimeterReadyToStart(unreturned, [9001, 9002]), false);

    const violated = structuredClone(summary);
    violated.reports[0]!.metrics.zoneViolations = 1;
    assert.equal(isPerimeterReadyToStart(violated, [9001, 9002]), false);
  });
});

describe('模块 2：局域网多机位监看与全终端一键全场急停消息', () => {
  it('全部终端角色均恒定具备只读监看与全场急停权，仅主控具备控车/清急停权', () => {
    assert.equal(LAN_MONITOR_PROTOCOL_VERSION, 1);
    assert.equal(LAN_HEARTBEAT_INTERVAL_MS, 500);
    assert.equal(LAN_HEARTBEAT_TIMEOUT_MS, 1500);
    assert.ok(LAN_SHOW_PHASES.includes('perimeter_check'));
    assert.ok(LAN_ALERT_CODES.includes('global_estop_latched'));

    for (const role of LAN_TERMINAL_ROLES) {
      assert.equal(isLanTerminalRole(role), true);
      const perms = getDefaultLanPermissions(role, true);
      assert.equal(perms.canReadTelemetry, true);
      assert.equal(perms.canTriggerGlobalEstop, true);
      if (role === 'master') {
        assert.equal(isLanReadonlyRole(role), false);
        assert.equal(perms.canControlFleet, true);
        assert.equal(perms.canClearEstop, true);
        assert.equal(perms.canPublishProgress, true);
        assert.equal(perms.canStopSingleRobot, true);
      } else {
        assert.equal(isLanReadonlyRole(role), true);
        assert.equal(perms.canControlFleet, false);
        assert.equal(perms.canClearEstop, false);
        assert.equal(perms.canPublishProgress, false);
        assert.equal(perms.canStopSingleRobot, false);
      }
    }
    assert.equal(isLanTerminalRole('admin'), false);
  });

  it('导演组/后台任意终端一键全场急停放行，严禁缩窄 scope 或无确认/非主控复位急停', () => {
    const directorEstop: LanClientMessage = {
      type: 'lan.estop.trigger',
      requestId: 'estop-req-1',
      scope: 'all',
      sourceTerminalId: 'director-mac-1',
      sourceRole: 'director',
      triggeredAtMs: 12345,
      reason: '演员临时跨线',
      selectedRobotIgnored: 9003,
    };
    assert.equal(isLanGlobalEstopTrigger(directorEstop), true);
    assert.deepEqual(validateLanClientMessage(directorEstop), []);

    // 后台终端无需选车同样可触发全场急停
    const backstageEstop: LanClientMessage = {
      type: 'lan.estop.trigger',
      requestId: 'estop-req-2',
      scope: 'all',
      sourceTerminalId: 'backstage-laptop',
      sourceRole: 'backstage',
      triggeredAtMs: 12350,
    };
    assert.equal(isLanGlobalEstopTrigger(backstageEstop), true);
    assert.deepEqual(validateLanClientMessage(backstageEstop), []);

    // 企图把全场急停缩窄为单机 scope 必须拒绝
    const narrowed = { ...directorEstop, scope: 'single' };
    assert.equal(isLanGlobalEstopTrigger(narrowed), false);
    assert.ok(validateLanClientMessage(narrowed).some((e) => e.includes('all')));

    // 解除急停：仅主控且 confirmed: true 合法；导演组或未确认二次点击一律拒绝
    const validClear: LanClientMessage = {
      type: 'lan.estop.clear',
      requestId: 'clear-1',
      sourceTerminalId: 'master-1',
      sourceRole: 'master',
      confirmed: true,
      issuedAtMs: 20000,
    };
    assert.deepEqual(validateLanClientMessage(validClear), []);
    assert.ok(
      validateLanClientMessage({ ...validClear, sourceRole: 'director' }).some((e) =>
        e.includes('master'),
      ),
    );
    assert.ok(
      validateLanClientMessage({ ...validClear, confirmed: false }).some((e) =>
        e.includes('confirmed'),
      ),
    );

    // 校验 lan.hello / lan.heartbeat / lan.snapshot.request 及坏载荷
    const helloMsg: LanClientMessage = {
      type: 'lan.hello',
      protocolVersion: LAN_MONITOR_PROTOCOL_VERSION,
      terminal: {
        terminalId: 'director-mac-1',
        displayName: '导演组主控屏',
        role: 'director',
        appVersion: '0.2.3-pre.1',
      },
      pairingToken: 'pair-token-demo',
    };
    const hbMsg: LanClientMessage = {
      type: 'lan.heartbeat',
      terminalId: 'director-mac-1',
      sentAtMs: 12_400,
      seq: 7,
    };
    const snapReq: LanClientMessage = {
      type: 'lan.snapshot.request',
      terminalId: 'director-mac-1',
    };
    assert.deepEqual(validateLanClientMessage(helloMsg), []);
    assert.deepEqual(validateLanClientMessage(hbMsg), []);
    assert.deepEqual(validateLanClientMessage(snapReq), []);
    assert.ok(validateLanClientMessage(null).length > 0);
    assert.ok(validateLanClientMessage({ type: 'lan.unknown' }).length > 0);
    assert.ok(validateLanClientMessage({ ...hbMsg, seq: -1 }).length > 0);
    assert.ok(validateLanClientMessage({ ...helloMsg, protocolVersion: 99 }).length > 0);
  });

  it('校验主控下发快照与急停回执，强制 autoResumeAllowed === false', () => {
    const snapshot: LanMonitorSnapshot = {
      protocolVersion: LAN_MONITOR_PROTOCOL_VERSION,
      seq: 42,
      masterTerminalId: 'master-1',
      sentAtMs: 60_000,
      progress: {
        showId: 'show-2027',
        showName: '2027 校庆演出',
        phase: 'running',
        segmentIndex: 1,
        segmentCount: 3,
        segmentName: '视觉捡球互动段',
        tShowUs: 12_000_000,
        durationShowUs: 120_000_000,
        progressRatio: 0.1,
        speedScale: 1.0,
        ladderLevel: 'P2',
        dryTestLocked: false,
        updatedAtMs: 60_000,
      },
      estop: {
        latched: false,
        latchedTeams: [],
        latchedAtMs: null,
        lastTriggeredBy: null,
        triggerCount: 0,
        autoResumeAllowed: false,
      },
      robots: [
        {
          robot: 9001,
          name: 'R01',
          dsState: 'enabled',
          dsLinked: true,
          ntConnected: true,
          batteryVolts: 12.4,
          pose: { tShowUs: 12_000_000, xM: 0.1, yM: 0.2, headingRad: 0 },
          health: {
            dsLinked: true,
            enabled: true,
            estopped: false,
            clockLinked: true,
            showState: 'running',
            codeVersion: '2026.1',
            fault: null,
          },
          currentZoneKind: 'performance',
          currentTaskId: 'pickup-ball-1',
          currentTaskLabel: 'YOLO 捡球',
          taskProgress: 0.5,
          singleStopped: false,
          yieldState: makeValidYieldState({ robot: 9001, mode: 'priority_pass', waitingForRobot: null }),
          activeFault: null,
        },
      ],
      terminals: [
        {
          terminalId: 'director-1',
          displayName: '导演台主屏',
          role: 'director',
          connected: true,
          lastHeartbeatAtMs: 59_800,
          rttMs: 4,
          permissions: getDefaultLanPermissions('director'),
        },
      ],
      alerts: [],
      stageZones: makeValidStageZoneConfig(),
      activeConflicts: [makeValidConflictPrediction()],
      activeDispatches: [makeValidDispatchState()],
      perimeterSummary: null,
    };

    const snapMsg: LanServerMessage = { type: 'lan.snapshot', snapshot };
    assert.deepEqual(validateLanServerMessage(snapMsg), []);

    const badSnap = structuredClone(snapMsg);
    (badSnap.snapshot.estop as unknown as { autoResumeAllowed: boolean }).autoResumeAllowed = true;
    assert.ok(
      validateLanServerMessage(badSnap).some((e) => e.includes('autoResumeAllowed')),
    );

    const estopAck: LanServerMessage = {
      type: 'lan.estop.ack',
      requestId: 'estop-req-1',
      scope: 'all',
      accepted: true,
      latched: true,
      autoResumeAllowed: false,
      sourceTerminalId: 'director-1',
      sourceRole: 'director',
      masterReceivedAtMs: 60_010,
      forwardedToMultiDsAtMs: 60_012,
      affectedTeams: [9001, 9002, 9003, 9004],
    };
    assert.deepEqual(validateLanServerMessage(estopAck), []);
    assert.ok(
      validateLanServerMessage({ ...estopAck, latched: false }).length > 0,
    );
    assert.ok(
      validateLanServerMessage({ ...estopAck, autoResumeAllowed: true }).length > 0,
    );

    // 校验 lan.welcome / lan.heartbeat.ack / lan.alert / lan.error 及嵌套损坏快照
    const welcomeMsg: LanServerMessage = {
      type: 'lan.welcome',
      protocolVersion: LAN_MONITOR_PROTOCOL_VERSION,
      masterTerminalId: 'master-1',
      authState: 'authorized',
      permissions: getDefaultLanPermissions('director'),
      heartbeatIntervalMs: LAN_HEARTBEAT_INTERVAL_MS,
      heartbeatTimeoutMs: LAN_HEARTBEAT_TIMEOUT_MS,
    };
    assert.deepEqual(validateLanServerMessage(welcomeMsg), []);
    assert.ok(
      validateLanServerMessage({
        ...welcomeMsg,
        permissions: { ...welcomeMsg.permissions, canTriggerGlobalEstop: false },
      }).some((e) => e.includes('canTriggerGlobalEstop')),
    );
    assert.deepEqual(
      validateLanServerMessage({
        type: 'lan.heartbeat.ack',
        terminalId: 'director-1',
        echoSentAtMs: 12_400,
        masterTimeMs: 12_404,
        seq: 7,
      }),
      [],
    );
    assert.deepEqual(
      validateLanServerMessage({
        type: 'lan.alert',
        alert: {
          alertId: 'a-1',
          code: 'terminal_heartbeat_lost',
          severity: 'warning',
          message: '后台终端心跳超时',
          atMs: 61_000,
          active: true,
          terminalId: 'backstage-1',
          role: 'backstage',
        },
      }),
      [],
    );
    assert.deepEqual(
      validateLanServerMessage({
        type: 'lan.error',
        code: 'PAIRING_REQUIRED',
        message: '缺少配对令牌',
      }),
      [],
    );
    assert.ok(validateLanServerMessage([]).length > 0);
    // 快照中嵌套的非法进度/冲突必须被级联检出
    const badNestedSnap = structuredClone(snapMsg);
    badNestedSnap.snapshot.progress.progressRatio = 1.5;
    badNestedSnap.snapshot.activeDispatches[0]!.abortedByEstop = true;
    badNestedSnap.snapshot.activeDispatches[0]!.phase = 'resumed';
    const nestedErrs = validateLanServerMessage(badNestedSnap);
    assert.ok(nestedErrs.some((e) => e.includes('progressRatio')));
    assert.ok(nestedErrs.some((e) => e.includes('activeDispatches[0]')));
  });
});

describe('模块 3：视觉改线轨迹与冲突 ETA 预警', () => {
  it('规范化冲突队号对并校验合法/非法视觉改线轨迹', () => {
    assert.deepEqual(VISION_TASK_KINDS, ['pickup_ball', 'track_prop', 'avoid_obstacle', 'custom']);
    assert.equal(ROUTE_SOURCES.length, 5);
    assert.equal(CONFLICT_SEVERITIES.length, 3);
    assert.equal(CONFLICT_KINDS.length, 4);
    assert.equal(isVisionTaskKind('pickup_ball'), true);
    assert.equal(isRouteSource('vision_reroute'), true);
    assert.equal(isConflictSeverity('critical'), true);
    assert.equal(isConflictKind('vision_vs_planned'), true);

    assert.deepEqual(normalizeConflictRobotPair(9006, 9001), [9001, 9006]);
    assert.equal(formatConflictPairId(9006, 9001), 'conflict:9001-9006');
    assert.throws(() => normalizeConflictRobotPair(9001, 9001));
    assert.throws(() => normalizeConflictRobotPair(0, 9001));

    const route = makeValidVisionReroute();
    assert.deepEqual(validateVisionRerouteTrajectory(route), []);

    // 时间倒流必须拒绝
    const backInTime = structuredClone(route);
    backInTime.points[2]!.tShowUs = backInTime.points[1]!.tShowUs - 1;
    assert.ok(validateVisionRerouteTrajectory(backInTime).some((e) => e.includes('时间倒流')));

    // 有效期早于发布时间 & 置信度越界
    const badMeta = structuredClone(route);
    badMeta.validUntilShowUs = badMeta.publishedAtShowUs - 10;
    badMeta.target!.confidence = 1.5;
    const metaErrs = validateVisionRerouteTrajectory(badMeta);
    assert.ok(metaErrs.some((e) => e.includes('validUntilShowUs')));
    assert.ok(metaErrs.some((e) => e.includes('confidence')));

    // 空轨迹 / NaN 坐标 / 负速度 / 非对象
    assert.ok(validateVisionRerouteTrajectory(null).length > 0);
    assert.ok(validateVisionRerouteTrajectory({ ...route, points: [] }).some((e) => e.includes('points')));
    const badSpeed = structuredClone(route);
    badSpeed.points[0]!.speedMps = -0.1;
    badSpeed.points[1]!.xM = Number.POSITIVE_INFINITY;
    const speedErrs = validateVisionRerouteTrajectory(badSpeed);
    assert.ok(speedErrs.some((e) => e.includes('speedMps')));
    assert.ok(speedErrs.some((e) => e.includes('points[1]')));
  });

  it('校验冲突预测与 ETA 预警完整性', () => {
    const pred = makeValidConflictPrediction();
    assert.deepEqual(validateConflictPrediction(pred), []);

    // 同队号冲突 / participants 不匹配 / 驶离早于进入 / 非正冲突半径 / 非法 holdPoint
    const badPred = structuredClone(pred);
    badPred.robots = [9001, 9001];
    badPred.participants[1]!.etaExitShowUs = badPred.participants[1]!.etaEnterShowUs - 100;
    badPred.participants[0]!.holdPoint = { xM: Number.NaN, yM: 0 };
    badPred.conflictRadiusM = 0;
    badPred.etaS = -0.2;
    const errs = validateConflictPrediction(badPred);
    assert.ok(errs.some((e) => e.includes('相同队号')));
    assert.ok(errs.some((e) => e.includes('etaExitShowUs')));
    assert.ok(errs.some((e) => e.includes('holdPoint')));
    assert.ok(errs.some((e) => e.includes('conflictRadiusM')));
    assert.ok(errs.some((e) => e.includes('etaS')));

    // participants 队号与 robots 不一致必须拒绝
    const mismatchPred = structuredClone(pred);
    mismatchPred.participants[1]!.robot = 9005;
    assert.ok(
      validateConflictPrediction(mismatchPred).some((e) => e.includes('一一对应')),
    );
  });
});

describe('模块 4：按键板先行指定/换任务/单机停止及让行续行状态', () => {
  it('校验按键板全部指令并保证单机停止与全场急停严格分键隔离', () => {
    assert.equal(KEYPAD_INPUT_SOURCES.length, 4);
    assert.equal(SWITCH_TASK_KINDS.length, 4);
    assert.equal(DISPATCH_CONFLICT_PHASES.length, 8);
    assert.equal(ROBOT_YIELD_MODES.length, 7);
    assert.equal(isKeypadInputSource('stream_deck'), true);
    assert.equal(isSwitchTaskKind('alternate_show'), true);
    assert.equal(isDispatchConflictPhase('waiting_both_stopped'), true);
    assert.equal(isRobotYieldMode('auto_resuming'), true);

    const commands: KeypadDispatchCommand[] = [
      {
        kind: 'assign_priority',
        commandId: 'cmd-1',
        conflictId: 'conflict:9001-9002',
        priorityRobot: 9001,
        yieldingRobot: 9002,
        source: 'stream_deck',
        issuedAtMs: 50_500,
      },
      {
        kind: 'switch_task',
        commandId: 'cmd-2',
        robot: 9003,
        cancelTaskId: 'pickup-ball-3',
        stopIntake: true,
        nextTaskId: 'dance-alt-3',
        nextTaskKind: 'alternate_show',
        reason: '吸球失败改演备用动作',
        source: 'usb_hid',
        issuedAtMs: 51_000,
      },
      {
        kind: 'stop_single_robot',
        commandId: 'cmd-3',
        robot: 9004,
        scope: 'single',
        reason: '单机机构异响',
        source: 'macro_pad',
        issuedAtMs: 52_000,
      },
      {
        kind: 'clear_single_stop',
        commandId: 'cmd-4',
        robot: 9004,
        scope: 'single',
        confirmed: true,
        source: 'soft_keypad',
        issuedAtMs: 55_000,
      },
      {
        kind: 'global_estop',
        commandId: 'cmd-5',
        scope: 'all',
        selectedRobotIgnored: 9004,
        reason: '全场紧急情况',
        source: 'usb_hid',
        issuedAtMs: 56_000,
      },
    ];

    for (const cmd of commands) {
      assert.deepEqual(validateKeypadDispatchCommand(cmd), []);
    }

    // 隔离检查：单机停止绝不允许 scope: 'all'；全场急停绝不允许 scope: 'single'
    assert.ok(
      validateKeypadDispatchCommand({ ...commands[2], scope: 'all' }).some((e) =>
        e.includes('single'),
      ),
    );
    assert.ok(
      validateKeypadDispatchCommand({ ...commands[4], scope: 'single' }).some((e) =>
        e.includes('all'),
      ),
    );
    // 解除单机停止必须 confirmed: true
    assert.ok(
      validateKeypadDispatchCommand({ ...commands[3], confirmed: false }).some((e) =>
        e.includes('confirmed'),
      ),
    );
    // 先行车与让行车不能相同
    assert.ok(
      validateKeypadDispatchCommand({
        ...commands[0],
        yieldingRobot: 9001,
      }).some((e) => e.includes('priorityRobot')),
    );
  });

  it('canAutoResumeAfterYield 严守：后行车自动续行仅适用于让行，绝不适用于急停或单机停止', () => {
    const yielding = makeValidYieldState();
    assert.equal(canAutoResumeAfterYield(yielding, false), true);
    assert.equal(
      canAutoResumeAfterYield({ ...yielding, mode: 'yielding_decelerate', yieldSpeedFactor: 0.4 }, false),
      true,
    );
    assert.equal(
      canAutoResumeAfterYield({ ...yielding, mode: 'auto_resuming', yieldSpeedFactor: 0.8 }, false),
      true,
    );

    // 最坏工况：哪怕状态还是 yielding_stopped 且 autoResumeEligible=true，只要全场急停锁存即强制拒绝
    assert.equal(canAutoResumeAfterYield(yielding, true), false);
    assert.equal(canAutoResumeAfterYield({ ...yielding, blockedByEstop: true }, false), false);

    // 急停锁存态与单机停止态即使字段被篡改也不允许自动续行（fail-closed）
    assert.equal(
      canAutoResumeAfterYield(
        { ...yielding, mode: 'estop_latched', autoResumeEligible: true, blockedByEstop: false },
        false,
      ),
      false,
    );
    assert.equal(
      canAutoResumeAfterYield(
        { ...yielding, mode: 'single_stopped', autoResumeEligible: true, blockedByEstop: false },
        false,
      ),
      false,
    );
    assert.equal(
      canAutoResumeAfterYield({ ...yielding, mode: 'normal', autoResumeEligible: true }, false),
      false,
    );
  });

  it('校验 RobotYieldState 与 DispatchConflictState 状态机安全不变量', () => {
    assert.deepEqual(validateRobotYieldState(makeValidYieldState()), []);
    assert.deepEqual(
      validateRobotYieldState({
        robot: 9001,
        mode: 'estop_latched',
        conflictId: null,
        waitingForRobot: null,
        autoResumeEligible: false,
        blockedByEstop: true,
        yieldSpeedFactor: 0,
        activeTaskId: null,
        updatedAtMs: 60_000,
      }),
      [],
    );

    // 急停锁存却允许自动续行或速度因子非 0 → 必须拒绝
    const badEstopYield = validateRobotYieldState({
      robot: 9001,
      mode: 'estop_latched',
      conflictId: null,
      waitingForRobot: null,
      autoResumeEligible: true,
      blockedByEstop: false,
      yieldSpeedFactor: 0.5,
      activeTaskId: null,
      updatedAtMs: 60_000,
    });
    assert.ok(badEstopYield.length >= 3);

    // 单机停止却允许自动续行或速度因子非 0 → 必须拒绝
    const badSingleStop = validateRobotYieldState({
      robot: 9004,
      mode: 'single_stopped',
      conflictId: null,
      waitingForRobot: null,
      autoResumeEligible: true,
      blockedByEstop: false,
      yieldSpeedFactor: 0.2,
      activeTaskId: null,
      updatedAtMs: 60_000,
    });
    assert.ok(badSingleStop.length >= 2);

    // 冲突状态机：无输入双停等待合法；若此时偷填 priorityRobot 则拒绝（系统不得自行抢定先后）
    assert.deepEqual(validateDispatchConflictState(makeValidDispatchState()), []);
    assert.ok(
      validateDispatchConflictState(
        makeValidDispatchState({
          phase: 'waiting_both_stopped',
          priorityRobot: 9001,
          yieldingRobot: 9002,
        }),
      ).some((e) => e.includes('priorityRobot 必须为 null')),
    );

    // 指定先行后合法；急停中止后严禁进入 resumed
    assert.deepEqual(
      validateDispatchConflictState(
        makeValidDispatchState({
          phase: 'priority_assigned',
          priorityRobot: 9001,
          yieldingRobot: 9002,
          decidedByCommandId: 'cmd-1',
        }),
      ),
      [],
    );
    assert.ok(
      validateDispatchConflictState(
        makeValidDispatchState({
          phase: 'resumed',
          priorityRobot: 9001,
          yieldingRobot: 9002,
          conflictCleared: true,
          abortedByEstop: true,
        }),
      ).some((e) => e.includes('resumed')),
    );
    // 非法 priorityRobot（不在冲突双方内）、priority_assigned 缺先行车、estop_aborted 未标记 abortedByEstop
    assert.ok(
      validateDispatchConflictState(
        makeValidDispatchState({
          phase: 'priority_assigned',
          priorityRobot: 9009,
          yieldingRobot: 9002,
        }),
      ).some((e) => e.includes('属于当前冲突双方')),
    );
    assert.ok(
      validateDispatchConflictState(
        makeValidDispatchState({
          phase: 'priority_assigned',
          priorityRobot: null,
          yieldingRobot: null,
        }),
      ).some((e) => e.includes('priorityRobot')),
    );
    assert.ok(
      validateDispatchConflictState(
        makeValidDispatchState({
          phase: 'estop_aborted',
          abortedByEstop: false,
        }),
      ).some((e) => e.includes('abortedByEstop')),
    );

    // 类型级编译检查：RobotDispatchDirective 各变体
    const directives: RobotDispatchDirective[] = [
      {
        kind: 'yield_decelerate',
        conflictId: 'conflict:9001-9002',
        holdPoint: { xM: 0, yM: -1 },
        maxSpeedFactor: 0.4,
        issuedAtShowUs: 10_500_000,
      },
      {
        kind: 'yield_hold',
        conflictId: 'conflict:9001-9002',
        holdPoint: { xM: 0, yM: -1 },
        issuedAtShowUs: 11_000_000,
      },
      { kind: 'priority_proceed', conflictId: 'conflict:9001-9002', issuedAtShowUs: 11_100_000 },
      { kind: 'yield_auto_resume', conflictId: 'conflict:9001-9002', issuedAtShowUs: 12_800_000 },
      {
        kind: 'switch_task',
        commandId: 'cmd-2',
        cancelTaskId: 'pickup-ball-3',
        stopIntake: true,
        nextTaskId: 'dance-alt-3',
        nextTaskKind: 'alternate_show',
        issuedAtShowUs: 13_000_000,
      },
      {
        kind: 'single_stop',
        commandId: 'cmd-3',
        reason: 'operator single stop',
        issuedAtShowUs: 14_000_000,
      },
    ];
    assert.equal(directives.length, 6);
  });
});

describe('dispatch 运行时与共享协议（ntTopics / ConflictPrediction / KeypadDispatchCommand）无损对齐', () => {
  it('dispatchTopics 直接复用 ntTopics 权威主题路径', () => {
    assert.equal(dispatchTopics.visionRoute(9001), ntTopics.visionRoute(9001));
    assert.equal(dispatchTopics.robotDispatchState(9001), ntTopics.yieldState(9001));
    assert.equal(dispatchTopics.robotDispatchCmd(9001), ntTopics.dispatchDirective(9001));
  });

  it('clear_single_stop 强制要求 scope: single 与 confirmed: true', () => {
    assert.equal(
      parseKeypadAction({ kind: 'clear_single_stop', robot: 9001, issuedAtUs: 1000 }).ok,
      false,
    );
    assert.equal(
      parseKeypadAction({
        kind: 'clear_single_stop',
        robot: 9001,
        scope: 'single',
        confirmed: false,
        issuedAtUs: 1000,
      }).ok,
      false,
    );
    assert.equal(
      parseKeypadAction({
        kind: 'clear_single_stop',
        robot: 9001,
        scope: 'all',
        confirmed: true,
        issuedAtUs: 1000,
      }).ok,
      false,
    );
    const valid = parseKeypadAction({
      kind: 'clear_single_stop',
      robot: 9001,
      scope: 'single',
      confirmed: true,
      issuedAtUs: 1000,
    });
    assert.equal(valid.ok, true);
    if (valid.ok) {
      const cmd = toKeypadDispatchCommand(valid.value, {
        commandId: 'cmd-clr-1',
        source: 'soft_keypad',
        issuedAtMs: 1000,
      });
      assert.ok(cmd !== null);
      assert.deepEqual(validateKeypadDispatchCommand(cmd), []);
    }
  });

  it('PredictedConflict / ConflictRecord / DispatchSnapshot / KeypadDispatchCommand 双向适配全部通过权威守卫', () => {
    const trajA = buildLinearTrajectory({
      robot: 9001,
      source: 'visual_reroute',
      revision: 2,
      startAtUs: 0,
      from: { xM: -4, yM: 0 },
      to: { xM: 4, yM: 0 },
      speedMps: 1.0,
      taskId: 'yolo-pickup-9001',
    });
    const trajB = buildLinearTrajectory({
      robot: 9002,
      source: 'planned',
      revision: 1,
      startAtUs: 0,
      from: { xM: 0, yM: -4 },
      to: { xM: 0, yM: 4 },
      speedMps: 1.0,
      taskId: 'show-9002',
    });
    const predicted = predictPairConflict(
      { robot: 9001, pathTimeUs: 0, trajectory: trajA },
      { robot: 9002, pathTimeUs: 0, trajectory: trajB },
      0,
    );
    assert.ok(predicted !== null);
    const canonicalPred = toConflictPrediction(predicted, {
      sourceA: trajA.source,
      sourceB: trajB.source,
    });
    assert.deepEqual(validateConflictPrediction(canonicalPred), []);
    assert.equal(canonicalPred.conflictId, 'conflict:9001-9002');
    assert.equal(canonicalPred.kind, 'vision_vs_planned');

    const ctrl = new DispatchController();
    const taskA = {
      taskId: 'yolo-pickup-9001',
      taskKind: 'vision_pickup' as const,
      phase: 'vision_rerouting' as const,
      intakeActive: true,
      targetBall: { xM: 4, yM: 0, confidence: 0.92, ballId: 'b1' },
      intakeFault: null,
      lastCancelledTaskId: null,
      updatedAtUs: 0,
    };
    const taskB = {
      taskId: 'show-9002',
      taskKind: 'show_path' as const,
      phase: 'following_route' as const,
      intakeActive: false,
      targetBall: null,
      intakeFault: null,
      lastCancelledTaskId: null,
      updatedAtUs: 0,
    };
    const visionRoute = toVisionRerouteTrajectory(trajA, taskA);
    assert.deepEqual(validateVisionRerouteTrajectory(visionRoute), []);

    const snap0 = ctrl.step(
      [
        {
          robot: 9001,
          tShowUs: 0,
          pose: { tShowUs: 0, xM: -4, yM: 0, headingRad: 0 },
          pathTimeUs: 0,
          speedMps: 1.0,
          enabled: true,
          estopped: false,
          trajectory: trajA,
          task: taskA,
        },
        {
          robot: 9002,
          tShowUs: 0,
          pose: { tShowUs: 0, xM: 0, yM: -4, headingRad: Math.PI / 2 },
          pathTimeUs: 0,
          speedMps: 1.0,
          enabled: true,
          estopped: false,
          trajectory: trajB,
          task: taskB,
        },
      ],
      0,
    );
    assert.equal(snap0.conflicts.length, 1);
    const conflictState0 = toDispatchConflictState(snap0.conflicts[0]!);
    assert.deepEqual(validateDispatchConflictState(conflictState0), []);

    // 通过权威 KeypadDispatchCommand 指定先行车 → DispatchController 直接受理
    const assignCmd: KeypadDispatchCommand = {
      kind: 'assign_priority',
      commandId: 'cmd-pri-1',
      conflictId: canonicalPred.conflictId,
      priorityRobot: 9001,
      yieldingRobot: 9002,
      source: 'stream_deck',
      issuedAtMs: 100,
      operatorTerminalId: 'master-1',
    };
    assert.equal(ctrl.applyKeypadDispatchCommand(assignCmd, 50_000).ok, true);
    const backAction = fromKeypadDispatchCommand(assignCmd, 50_000);
    const roundTripCmd = toKeypadDispatchCommand(backAction, {
      commandId: 'cmd-pri-1',
      source: 'stream_deck',
      issuedAtMs: 100,
    });
    assert.ok(roundTripCmd !== null);
    assert.deepEqual(validateKeypadDispatchCommand(roundTripCmd), []);

    // 权威单机停止与显式确认解除（scope: single + confirmed: true）
    const stopCmd: KeypadDispatchCommand = {
      kind: 'stop_single_robot',
      commandId: 'cmd-stop-1',
      robot: 9002,
      scope: 'single',
      source: 'usb_hid',
      issuedAtMs: 200,
    };
    assert.equal(ctrl.applyKeypadDispatchCommand(stopCmd, 60_000).ok, true);
    const snapStopped = ctrl.step(
      [
        {
          robot: 9001,
          tShowUs: 60_000,
          pose: { tShowUs: 60_000, xM: -3.9, yM: 0, headingRad: 0 },
          pathTimeUs: 60_000,
          speedMps: 1.0,
          enabled: true,
          estopped: false,
          trajectory: trajA,
          task: taskA,
        },
        {
          robot: 9002,
          tShowUs: 60_000,
          pose: { tShowUs: 60_000, xM: 0, yM: -4, headingRad: Math.PI / 2 },
          pathTimeUs: 0,
          speedMps: 0,
          enabled: true,
          estopped: false,
          trajectory: trajB,
          task: taskB,
        },
      ],
      60_000,
    );
    const yieldStopped = toRobotYieldState(9002, snapStopped);
    assert.deepEqual(validateRobotYieldState(yieldStopped), []);
    assert.equal(yieldStopped.mode, 'single_stopped');
    assert.equal(canAutoResumeAfterYield(yieldStopped, false), false);

    // 权威全场急停（含 selectedRobotIgnored）→ 急停全队且 yieldState 禁自动续行
    const estopCmd: KeypadDispatchCommand = {
      kind: 'global_estop',
      commandId: 'cmd-estop-1',
      scope: 'all',
      selectedRobotIgnored: 9001,
      source: 'soft_keypad',
      issuedAtMs: 300,
    };
    assert.equal(ctrl.applyKeypadDispatchCommand(estopCmd, 70_000).ok, true);
    const snapEstop = ctrl.step(
      [
        {
          robot: 9001,
          tShowUs: 70_000,
          pose: { tShowUs: 70_000, xM: -3.9, yM: 0, headingRad: 0 },
          pathTimeUs: 60_000,
          speedMps: 0,
          enabled: false,
          estopped: true,
          trajectory: trajA,
          task: taskA,
        },
        {
          robot: 9002,
          tShowUs: 70_000,
          pose: { tShowUs: 70_000, xM: 0, yM: -4, headingRad: Math.PI / 2 },
          pathTimeUs: 0,
          speedMps: 0,
          enabled: false,
          estopped: true,
          trajectory: trajB,
          task: taskB,
        },
      ],
      70_000,
    );
    const yieldEstop = toRobotYieldState(9001, snapEstop);
    assert.deepEqual(validateRobotYieldState(yieldEstop), []);
    assert.equal(yieldEstop.mode, 'estop_latched');
    assert.equal(canAutoResumeAfterYield(yieldEstop, true), false);
  });
});

describe('MultiDsControl —— :5899 控制通道联合类型完整覆盖（向后兼容扩展）', () => {
  it('包含原有 8 条与新增 6 条 :5899 控制指令', () => {
    const msgs: MultiDsControl[] = [
      { type: 'enable', team: 9001 },
      { type: 'disable', team: 9001 },
      { type: 'estop', team: 9001 },
      { type: 'clearEstop', team: 9001 },
      { type: 'enableAll' },
      { type: 'disableAll' },
      { type: 'estopAll' },
      { type: 'estopAll', reason: 'operator', selectedTeam: 9001, team: 9001 },
      { type: 'clearEstopAll', confirmed: true },
      { type: 'rebootRio', team: 8810, confirmed: true },
      { type: 'stopRobot', team: 9002, reason: 'manual_hold' },
      { type: 'clearSingleStop', team: 9002, confirmed: true },
      { type: 'clearSingleStop', team: 9002 },
      { type: 'resumeAfterYield', team: 9003, reason: 'conflict_cleared' },
      { type: 'subscribe' },
      { type: 'uiPing' },
    ];
    const types = new Set(msgs.map((m) => m.type));
    assert.equal(types.size, 14);
    assert.ok(types.has('clearEstopAll'));
    assert.ok(types.has('rebootRio'));
    assert.ok(types.has('stopRobot'));
    assert.ok(types.has('clearSingleStop'));
    assert.ok(types.has('resumeAfterYield'));
    assert.ok(types.has('subscribe'));
  });
});
