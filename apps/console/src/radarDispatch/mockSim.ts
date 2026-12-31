/**
 * radarDispatch/mockSim —— 离线 mock 仿真几何、机队构建、冲突预测、步进循环与场景/状态变换。
 *
 * 集中收纳全部 `MockRobotRuntime` / `RadarSimState` 演化逻辑，纯 TS 无 React 依赖。
 */
import {
  VISION_REROUTE_SCHEMA_VERSION,
  canAutoResumeAfterYield,
  formatConflictPairId,
  isPerimeterReadyToStart,
  validateConflictPrediction,
  validateDispatchConflictState,
  validateVisionRerouteTrajectory,
  type ConflictPrediction,
  type DispatchConflictState,
  type PerimeterRobotCheckReport,
  type PerimeterVerificationSummary,
  type RobotId,
  type StagePoint2D,
  type StageZoneConfig,
  type SwitchTaskKind,
  type VisionRerouteTrajectory,
  type VisionTrajectoryPoint,
} from '@roboatc/show-protocol';
import type { FieldMap } from '@roboatc/field-model';
import { evaluateRobotObbZone } from '../stageZoneGeometry';
import {
  MOCK_DISPATCH_PARAMS,
  makeEstopYieldState,
  makeNormalYieldState,
  makePostEstopHoldYieldState,
  polylineLength,
  type MockRobotRuntime,
  type PushAlertFn,
  type RadarSimState,
} from './types';
import { pickSwitchTargetPoint } from './protocolSnapshot';

export function buildDefaultMockWaypoints(robotIndex: number, w: number, d: number): StagePoint2D[] {
  const rx = Math.max(2.0, w / 2 - 1.65);
  const ry = Math.max(1.2, d / 2 - 1.55);
  // 正常自动编排：四车各自在互不冲突的独立编排通道运行（全车身 OBB 留在可通行区内，间距 > 1.8m）
  switch (robotIndex % 4) {
    case 0:
      return [
        { xM: -rx * 0.9, yM: ry * 0.12 },
        { xM: -rx * 0.34, yM: ry * 0.12 },
        { xM: -rx * 0.34, yM: ry * 0.78 },
        { xM: -rx * 0.9, yM: ry * 0.78 },
        { xM: -rx * 0.9, yM: ry * 0.12 },
      ];
    case 1:
      return [
        { xM: rx * 0.34, yM: ry * 0.12 },
        { xM: rx * 0.9, yM: ry * 0.12 },
        { xM: rx * 0.9, yM: ry * 0.78 },
        { xM: rx * 0.34, yM: ry * 0.78 },
        { xM: rx * 0.34, yM: ry * 0.12 },
      ];
    case 2:
      return [
        { xM: rx * 0.28, yM: -ry * 0.72 },
        { xM: rx * 0.85, yM: -ry * 0.72 },
        { xM: rx * 0.85, yM: -ry * 0.22 },
        { xM: rx * 0.28, yM: -ry * 0.22 },
        { xM: rx * 0.28, yM: -ry * 0.72 },
      ];
    default:
      return [
        { xM: -rx * 0.85, yM: -ry * 0.72 },
        { xM: -rx * 0.28, yM: -ry * 0.72 },
        { xM: -rx * 0.28, yM: -ry * 0.22 },
        { xM: -rx * 0.85, yM: -ry * 0.22 },
        { xM: -rx * 0.85, yM: -ry * 0.72 },
      ];
  }
}

export function samplePolylineAtDist(
  pts: readonly StagePoint2D[],
  distM: number,
  loop: boolean,
): { xM: number; yM: number; headingRad: number; normalized: number } {
  if (pts.length === 0) return { xM: 0, yM: 0, headingRad: 0, normalized: 0 };
  if (pts.length === 1) return { xM: pts[0]!.xM, yM: pts[0]!.yM, headingRad: 0, normalized: 0 };
  const total = polylineLength(pts);
  if (total <= 1e-6) return { xM: pts[0]!.xM, yM: pts[0]!.yM, headingRad: 0, normalized: 0 };
  let d = loop ? ((distM % total) + total) % total : Math.max(0, Math.min(total, distM));
  const normalized = d / total;
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i]!;
    const b = pts[i + 1]!;
    const seg = Math.hypot(b.xM - a.xM, b.yM - a.yM);
    if (seg <= 1e-9) continue;
    if (d <= seg || i === pts.length - 2) {
      const t = Math.max(0, Math.min(1, d / seg));
      return {
        xM: a.xM + (b.xM - a.xM) * t,
        yM: a.yM + (b.yM - a.yM) * t,
        headingRad: Math.atan2(b.yM - a.yM, b.xM - a.xM),
        normalized,
      };
    }
    d -= seg;
  }
  const last = pts[pts.length - 1]!;
  return { xM: last.xM, yM: last.yM, headingRad: 0, normalized: 1 };
}

export function initMockFleet(teams: readonly RobotId[], w: number, d: number, nowMs: number): MockRobotRuntime[] {
  const effectiveTeams: RobotId[] =
    teams.length >= 3 ? [...teams.slice(0, 6)] : [9001, 9002, 9003, 9004];
  return effectiveTeams.map((team, i) => {
    const wps = buildDefaultMockWaypoints(i, w, d);
    const start = samplePolylineAtDist(wps, i * 1.1, true);
    const taskId = `show-seq-${team % 100}`;
    return {
      robot: team,
      name: `R${String(team % 100).padStart(2, '0')}`,
      pose: { tShowUs: 0, xM: start.xM, yM: start.yM, headingRad: start.headingRad },
      speedMps: MOCK_DISPATCH_PARAMS.nominalSpeedMps,
      batteryVolts: 12.6 - i * 0.12,
      baseWaypoints: wps,
      activeWaypoints: wps,
      routeProgress: i * 1.1,
      routeSource: 'planned_show',
      taskId,
      taskLabel: 'Show Formation',
      intakeActive: false,
      intakeFault: null,
      visionRoute: null,
      singleStopped: false,
      estopped: false,
      postEstopHold: false,
      yieldState: makeNormalYieldState(team, taskId, nowMs),
    };
  });
}

export function createInitialSimState(
  activeTeams: readonly RobotId[],
  fieldSizeM: FieldMap['sizeM'],
  showId: string,
  nowMs: number,
): RadarSimState {
  return {
    seq: 1,
    tShowS: 12.0,
    fleet: initMockFleet(activeTeams, fieldSizeM.widthM, fieldSizeM.depthM, nowMs),
    conflicts: [],
    dispatches: new Map(),
    estop: {
      latched: false,
      latchedTeams: [],
      latchedAtMs: null,
      lastTriggeredBy: null,
      triggerCount: 0,
      autoResumeAllowed: false,
    },
    externalLiveEstopAtMs: null,
    alerts: [],
    perimeterSummary: {
      showId: showId || 'stage-demo',
      phase: 'idle',
      allPassed: false,
      reports: [],
      updatedAtMs: nowMs,
    },
    perimeterActive: false,
    externalPerimeterActive: false,
    externalPerimeterPoses: null,
    perimeterProgress: 0,
    cmdCounter: 1,
    visionRev: 1,
  };
}

export function predictMockPairConflict(
  a: MockRobotRuntime,
  b: MockRobotRuntime,
  tShowUs: number,
  nowMs: number,
): ConflictPrediction | null {
  if (a.estopped || b.estopped || a.singleStopped || b.singleStopped) return null;
  const hasVision = a.routeSource === 'vision_reroute' || b.routeSource === 'vision_reroute';
  const nomSpeedA = Math.max(0.45, a.routeSource === 'vision_reroute' ? 1.25 : MOCK_DISPATCH_PARAMS.nominalSpeedMps);
  const nomSpeedB = Math.max(0.45, b.routeSource === 'vision_reroute' ? 1.25 : MOCK_DISPATCH_PARAMS.nominalSpeedMps);

  const steps = Math.floor(MOCK_DISPATCH_PARAMS.lookaheadS / MOCK_DISPATCH_PARAMS.sampleStepS);
  let enterT: number | null = null;
  let exitT: number | null = null;
  let minSep = Infinity;
  let minPt: StagePoint2D = { xM: 0, yM: 0 };
  let holdA: StagePoint2D = { xM: a.pose.xM, yM: a.pose.yM };
  let holdB: StagePoint2D = { xM: b.pose.xM, yM: b.pose.yM };

  for (let s = 0; s <= steps; s++) {
    const dt = s * MOCK_DISPATCH_PARAMS.sampleStepS;
    const pa = samplePolylineAtDist(
      a.activeWaypoints,
      a.routeProgress + dt * nomSpeedA,
      a.routeSource === 'planned_show',
    );
    const pb = samplePolylineAtDist(
      b.activeWaypoints,
      b.routeProgress + dt * nomSpeedB,
      b.routeSource === 'planned_show',
    );
    const dist = Math.hypot(pa.xM - pb.xM, pa.yM - pb.yM);
    if (dist < minSep) {
      minSep = dist;
      minPt = { xM: (pa.xM + pb.xM) / 2, yM: (pa.yM + pb.yM) / 2 };
    }
    if (dist <= MOCK_DISPATCH_PARAMS.conflictRadiusM) {
      if (enterT === null) {
        enterT = dt;
        const backA = Math.max(0, dt * nomSpeedA - MOCK_DISPATCH_PARAMS.stopDistanceM);
        const backB = Math.max(0, dt * nomSpeedB - MOCK_DISPATCH_PARAMS.stopDistanceM);
        const ha = samplePolylineAtDist(
          a.activeWaypoints,
          a.routeProgress + backA,
          a.routeSource === 'planned_show',
        );
        const hb = samplePolylineAtDist(
          b.activeWaypoints,
          b.routeProgress + backB,
          b.routeSource === 'planned_show',
        );
        holdA = { xM: ha.xM, yM: ha.yM };
        holdB = { xM: hb.xM, yM: hb.yM };
      }
      exitT = dt;
    }
  }

  if (enterT === null || exitT === null) return null;
  if (!hasVision && minSep > 0.95) return null;

  const pair: [RobotId, RobotId] = a.robot < b.robot ? [a.robot, b.robot] : [b.robot, a.robot];
  const first = pair[0] === a.robot ? a : b;
  const second = pair[0] === a.robot ? b : a;
  const firstHold = pair[0] === a.robot ? holdA : holdB;
  const secondHold = pair[0] === a.robot ? holdB : holdA;
  const firstSpeed = pair[0] === a.robot ? nomSpeedA : nomSpeedB;
  const secondSpeed = pair[0] === a.robot ? nomSpeedB : nomSpeedA;

  const enterUs = Math.round(tShowUs + enterT * 1e6);
  const exitUs = Math.round(tShowUs + Math.max(enterT + 0.6, exitT) * 1e6);
  const severity = enterT <= 1.8 ? 'critical' : enterT <= 3.6 ? 'warning' : 'advisory';
  const kind =
    a.routeSource === 'vision_reroute' && b.routeSource === 'vision_reroute'
      ? 'vision_vs_vision'
      : hasVision
        ? 'vision_vs_planned'
        : 'planned_deviation';

  return {
    conflictId: formatConflictPairId(pair[0], pair[1]),
    kind,
    severity,
    robots: pair,
    participants: [
      {
        robot: first.robot,
        routeSource: first.routeSource,
        routeId: first.visionRoute?.routeId ?? null,
        etaEnterShowUs: enterUs,
        etaExitShowUs: exitUs,
        etaEnterS: Number(enterT.toFixed(2)),
        distanceToConflictM: Number((enterT * firstSpeed).toFixed(2)),
        holdPoint: firstHold,
      },
      {
        robot: second.robot,
        routeSource: second.routeSource,
        routeId: second.visionRoute?.routeId ?? null,
        etaEnterShowUs: enterUs,
        etaExitShowUs: exitUs,
        etaEnterS: Number(enterT.toFixed(2)),
        distanceToConflictM: Number((enterT * secondSpeed).toFixed(2)),
        holdPoint: secondHold,
      },
    ],
    conflictPoint: { xM: Number(minPt.xM.toFixed(3)), yM: Number(minPt.yM.toFixed(3)) },
    conflictRadiusM: MOCK_DISPATCH_PARAMS.conflictRadiusM,
    predictedMinSeparationM: Number(minSep.toFixed(3)),
    earliestEtaShowUs: enterUs,
    etaS: Number(enterT.toFixed(2)),
    timeDeltaS: 0.15,
    predictedAtMs: nowMs,
    requiresPriorityDecision: true,
  };
}

export interface MockStepContext {
  nowMs: number;
  mockRunning: boolean;
  activeShowId: string;
  stageZones: StageZoneConfig;
  fieldSizeM: FieldMap['sizeM'];
  perimeterLoop: StagePoint2D[];
  pushAlert: PushAlertFn;
}

/** 单帧推进本地 mock 仿真（巡边演示 / 冲突预测 / 让行续行 / OBB 限速与前进） */
export function stepMockSimulationTick(s: RadarSimState, ctx: MockStepContext): void {
  const { nowMs, mockRunning, activeShowId, stageZones, fieldSizeM, perimeterLoop, pushAlert } = ctx;
  const dtS = MOCK_DISPATCH_PARAMS.tickMs / 1000;

  if (s.estop.latched || !mockRunning) {
    s.seq += 1;
    return;
  }

  s.tShowS = (s.tShowS + dtS) % MOCK_DISPATCH_PARAMS.showDurationS;
  const tShowUs = Math.round(s.tShowS * 1e6);

  // 1) 开演前低速巡边演示模式（沿 field-model generatePerimeterPaths 生成的校验安全环行驶）
  if (s.perimeterActive && perimeterLoop.length >= 2) {
    const totalPerimeterM = Math.max(0.5, polylineLength(perimeterLoop));
    const perimeterSpeed = stageZones.speedPolicy.perimeterMaxSpeedMps;
    s.perimeterProgress += dtS * perimeterSpeed;
    const done = s.perimeterProgress >= totalPerimeterM;
    const reports: PerimeterRobotCheckReport[] = s.fleet.map((m, idx) => {
      const offsetDist = Math.max(0, s.perimeterProgress - idx * 1.1);
      const pt = samplePolylineAtDist(perimeterLoop, offsetDist, false);
      m.pose = { tShowUs, xM: pt.xM, yM: pt.yM, headingRad: pt.headingRad };
      const obbEval = evaluateRobotObbZone(m.pose, stageZones, fieldSizeM, {
        mode: 'perimeter_check',
      });
      m.speedMps = done || !obbEval.allowed ? 0 : perimeterSpeed;
      m.routeSource = 'perimeter_check';
      m.activeWaypoints = perimeterLoop;
      m.taskId = 'perimeter-verify';
      m.taskLabel = 'Low-Speed Perimeter';
      m.yieldState = makeNormalYieldState(m.robot, m.taskId, nowMs);
      return {
        robot: m.robot,
        status: done ? 'passed' : 'running',
        staticPosePassed: true,
        dynamicLoopPassed: done,
        returnedToStart: done,
        metrics: {
          startPoseErrorM: 0.03,
          startHeadingErrorRad: 0.02,
          maxOdometryDriftM: 0.05,
          peakDriveCurrentA: 14.2,
          linkRttMs: 2.1,
          clockOffsetMs: 0.6,
          minSafetyClearanceM: Number.isFinite(obbEval.minSafetyClearanceM)
            ? Number(obbEval.minSafetyClearanceM.toFixed(3))
            : stageZones.perimeterClearanceM,
          minRobotClearanceM: 1.1,
          zoneViolations: obbEval.violations.length,
        },
        warnings: [],
        failureReasons: obbEval.violations.map((v) => v.message),
        updatedAtMs: nowMs,
      };
    });
    const summary: PerimeterVerificationSummary = {
      showId: activeShowId || 'stage-demo',
      phase: done ? 'passed' : 'running_loop',
      allPassed: done && reports.every((r) => r.failureReasons.length === 0),
      reports,
      updatedAtMs: nowMs,
    };
    s.perimeterSummary = summary;
    if (done) {
      s.perimeterActive = false;
      const teams = s.fleet.map((m) => m.robot);
      if (isPerimeterReadyToStart(summary, teams)) {
        pushAlert('conflict_warning', 'info', 'Perimeter verification passed (all robots clear)');
      }
      for (const m of s.fleet) {
        m.activeWaypoints = m.baseWaypoints;
        m.routeSource = 'planned_show';
        m.taskId = `show-seq-${m.robot % 100}`;
        m.taskLabel = 'Show Formation';
      }
    }
    s.seq += 1;
    return;
  }

  // 2) 冲突预测：扫描当前所有配对
  const predicted: ConflictPrediction[] = [];
  for (let i = 0; i < s.fleet.length; i++) {
    for (let j = i + 1; j < s.fleet.length; j++) {
      const pred = predictMockPairConflict(s.fleet[i]!, s.fleet[j]!, tShowUs, nowMs);
      if (pred && validateConflictPrediction(pred).length === 0) predicted.push(pred);
    }
  }
  predicted.sort((a, b) => a.etaS - b.etaS);

  const predById = new Map(predicted.map((c) => [c.conflictId, c]));
  for (const pred of predicted) {
    const existing = s.dispatches.get(pred.conflictId);
    if (!existing || existing.phase === 'resumed' || existing.phase === 'cancelled') {
      const phase = pred.etaS <= MOCK_DISPATCH_PARAMS.decelStartEtaS ? 'decelerating_both' : 'warning';
      const nextState: DispatchConflictState = {
        conflictId: pred.conflictId,
        robots: pred.robots,
        phase,
        priorityRobot: null,
        yieldingRobot: null,
        conflictCleared: false,
        decidedByCommandId: null,
        abortedByEstop: false,
        updatedAtMs: nowMs,
      };
      if (validateDispatchConflictState(nextState).length === 0) {
        s.dispatches.set(pred.conflictId, nextState);
      }
    } else if (existing.priorityRobot === null && !existing.abortedByEstop) {
      const ra = s.fleet.find((m) => m.robot === existing.robots[0]);
      const rb = s.fleet.find((m) => m.robot === existing.robots[1]);
      const distA = ra ? Math.hypot(ra.pose.xM - pred.conflictPoint.xM, ra.pose.yM - pred.conflictPoint.yM) : 99;
      const distB = rb ? Math.hypot(rb.pose.xM - pred.conflictPoint.xM, rb.pose.yM - pred.conflictPoint.yM) : 99;
      if (distA <= MOCK_DISPATCH_PARAMS.stopDistanceM + 0.12 && distB <= MOCK_DISPATCH_PARAMS.stopDistanceM + 0.12) {
        existing.phase = 'waiting_both_stopped';
      } else if (pred.etaS <= MOCK_DISPATCH_PARAMS.decelStartEtaS) {
        existing.phase = 'decelerating_both';
      } else {
        existing.phase = 'warning';
      }
      existing.updatedAtMs = nowMs;
    }
  }

  // 3) 已指定先行车通过且冲突解除 → 仅非急停/非单停时后行车自动沿原路线续行
  for (const [cid, st] of [...s.dispatches.entries()]) {
    if (st.abortedByEstop) continue;
    if (st.phase === 'priority_assigned' && st.priorityRobot !== null && st.yieldingRobot !== null) {
      const pri = s.fleet.find((m) => m.robot === st.priorityRobot);
      const yld = s.fleet.find((m) => m.robot === st.yieldingRobot);
      const pred = predById.get(cid);
      const pairDist =
        pri && yld ? Math.hypot(pri.pose.xM - yld.pose.xM, pri.pose.yM - yld.pose.yM) : 99;
      const priMovedPast = !pred && pairDist >= MOCK_DISPATCH_PARAMS.clearDistanceM;
      if (priMovedPast) {
        st.conflictCleared = true;
        st.phase = 'resumed';
        st.updatedAtMs = nowMs;
        if (yld && canAutoResumeAfterYield(yld.yieldState, s.estop.latched)) {
          yld.yieldState = {
            ...yld.yieldState,
            mode: 'auto_resuming',
            waitingForRobot: null,
            yieldSpeedFactor: 0.75,
            updatedAtMs: nowMs,
          };
        }
        s.dispatches.delete(cid);
      }
    } else if (!predById.has(cid)) {
      s.dispatches.delete(cid);
    }
  }

  s.conflicts = predicted;

  // 4) 更新每台机器人的速度因子、让行态与位置（全车身 OBB 分区判定与限速）
  for (const m of s.fleet) {
    if (m.estopped || s.estop.latched) {
      m.speedMps = 0;
      m.yieldState = makeEstopYieldState(m.robot, m.taskId, nowMs);
      continue;
    }
    if (m.singleStopped) {
      m.speedMps = 0;
      m.yieldState = {
        robot: m.robot,
        mode: 'single_stopped',
        conflictId: null,
        waitingForRobot: null,
        autoResumeEligible: false,
        blockedByEstop: false,
        yieldSpeedFactor: 0,
        activeTaskId: m.taskId,
        updatedAtMs: nowMs,
      };
      continue;
    }
    if (m.postEstopHold) {
      m.speedMps = 0;
      m.yieldState = makePostEstopHoldYieldState(m.robot, m.taskId, nowMs);
      continue;
    }

    let activeDispatch: DispatchConflictState | null = null;
    let activePred: ConflictPrediction | null = null;
    for (const st of s.dispatches.values()) {
      if (st.robots[0] === m.robot || st.robots[1] === m.robot) {
        activeDispatch = st;
        activePred = predById.get(st.conflictId) ?? null;
        break;
      }
    }

    let speedFactor = 1.0;
    if (activeDispatch) {
      if (activeDispatch.priorityRobot === m.robot) {
        speedFactor = 1.0;
        m.yieldState = {
          robot: m.robot,
          mode: 'priority_pass',
          conflictId: activeDispatch.conflictId,
          waitingForRobot: null,
          autoResumeEligible: false,
          blockedByEstop: false,
          yieldSpeedFactor: 1,
          activeTaskId: m.taskId,
          updatedAtMs: nowMs,
        };
      } else if (activeDispatch.yieldingRobot === m.robot) {
        speedFactor = 0;
        m.yieldState = {
          robot: m.robot,
          mode: 'yielding_stopped',
          conflictId: activeDispatch.conflictId,
          waitingForRobot: activeDispatch.priorityRobot,
          autoResumeEligible: true,
          blockedByEstop: false,
          yieldSpeedFactor: 0,
          activeTaskId: m.taskId,
          updatedAtMs: nowMs,
        };
      } else {
        const distToConflict = activePred
          ? Math.hypot(
              m.pose.xM - activePred.conflictPoint.xM,
              m.pose.yM - activePred.conflictPoint.yM,
            )
          : MOCK_DISPATCH_PARAMS.stopDistanceM;
        const remaining = Math.max(0, distToConflict - MOCK_DISPATCH_PARAMS.stopDistanceM);
        if (remaining <= 0.08 || activeDispatch.phase === 'waiting_both_stopped') {
          speedFactor = 0;
          m.yieldState = {
            robot: m.robot,
            mode: 'yielding_stopped',
            conflictId: activeDispatch.conflictId,
            waitingForRobot: null,
            autoResumeEligible: false,
            blockedByEstop: false,
            yieldSpeedFactor: 0,
            activeTaskId: m.taskId,
            updatedAtMs: nowMs,
          };
        } else {
          speedFactor = Math.max(0.12, Math.min(0.85, remaining / 2.2));
          m.yieldState = {
            robot: m.robot,
            mode: 'yielding_decelerate',
            conflictId: activeDispatch.conflictId,
            waitingForRobot: null,
            autoResumeEligible: false,
            blockedByEstop: false,
            yieldSpeedFactor: Number(speedFactor.toFixed(2)),
            activeTaskId: m.taskId,
            updatedAtMs: nowMs,
          };
        }
      }
    } else if (m.yieldState.mode === 'auto_resuming') {
      speedFactor = Math.min(1, m.yieldState.yieldSpeedFactor + 0.15);
      m.yieldState =
        speedFactor >= 0.99
          ? makeNormalYieldState(m.robot, m.taskId, nowMs)
          : {
              ...m.yieldState,
              yieldSpeedFactor: Number(speedFactor.toFixed(2)),
              updatedAtMs: nowMs,
            };
    } else {
      m.yieldState = makeNormalYieldState(m.robot, m.taskId, nowMs);
    }

    // 全车身 OBB 分区判定与限速（@roboatc/field-model evaluateRobotPoseInZones）
    const obbEval = evaluateRobotObbZone(m.pose, stageZones, fieldSizeM, {
      mode: m.routeSource === 'task_switch' ? 'entry_exit' : 'show',
      robotMaxSpeedMps: MOCK_DISPATCH_PARAMS.nominalSpeedMps,
    });
    const zoneLimit = obbEval.violatesSafety
      ? 0
      : (obbEval.effectiveMaxSpeedMps ?? MOCK_DISPATCH_PARAMS.nominalSpeedMps);

    const targetSpeed = m.intakeFault ? 0 : zoneLimit * speedFactor;
    m.speedMps = Number(targetSpeed.toFixed(2));
    if (targetSpeed > 0.01) {
      m.routeProgress += dtS * targetSpeed;
      const totalLen = Math.max(0.1, polylineLength(m.activeWaypoints));
      if (m.routeSource !== 'planned_show' && m.routeProgress >= totalLen) {
        if (m.routeSource === 'vision_reroute') {
          m.activeWaypoints = m.baseWaypoints;
          m.routeSource = 'planned_show';
          m.visionRoute = null;
          m.intakeActive = false;
          m.routeProgress = 0;
          m.taskId = `show-seq-${m.robot % 100}`;
          m.taskLabel = 'Show Formation';
        } else {
          m.routeProgress = totalLen;
          m.speedMps = 0;
        }
      }
      const next = samplePolylineAtDist(
        m.activeWaypoints,
        m.routeProgress,
        m.routeSource === 'planned_show',
      );
      m.pose = { tShowUs, xM: next.xM, yM: next.yM, headingRad: next.headingRad };
    } else {
      m.pose = { ...m.pose, tShowUs };
    }
  }

  s.seq += 1;
}

/** 模拟态：外部/本地全场急停锁存全队并中止全部冲突与巡边 */
export function latchMockFleetForEstop(
  s: RadarSimState,
  nowMs: number,
  shouldLatchRobot: (robot: RobotId) => boolean,
): void {
  s.perimeterActive = false;
  for (const st of s.dispatches.values()) {
    st.phase = 'estop_aborted';
    st.abortedByEstop = true;
    st.conflictCleared = false;
    st.updatedAtMs = nowMs;
  }
  for (const m of s.fleet) {
    m.postEstopHold = true;
    m.intakeActive = false;
    m.speedMps = 0;
    if (shouldLatchRobot(m.robot)) {
      m.estopped = true;
      m.yieldState = makeEstopYieldState(m.robot, m.taskId, nowMs);
    }
  }
}

/** 模拟态：解除急停后回落到 postEstopHold 静止态，绝不自动续行 */
export function releaseMockFleetToPostEstopHold(s: RadarSimState, nowMs: number): void {
  for (const m of s.fleet) {
    m.estopped = false;
    m.postEstopHold = true; // 复位后不自动继续运行，需要显式复位/重启演出
    m.speedMps = 0;
    m.yieldState = makePostEstopHoldYieldState(m.robot, m.taskId, nowMs);
  }
}

/** 模拟态：将已通过校验的先行/让行指令应用到冲突与机队 */
export function applyMockPriorityAssignment(
  s: RadarSimState,
  st: DispatchConflictState,
  conflictId: string,
  commandId: string,
  priorityRobot: RobotId,
  yieldingRobot: RobotId,
  nowMs: number,
): void {
  st.priorityRobot = priorityRobot;
  st.yieldingRobot = yieldingRobot;
  st.phase = 'priority_assigned';
  st.decidedByCommandId = commandId;
  st.updatedAtMs = nowMs;

  const priBot = s.fleet.find((m) => m.robot === priorityRobot);
  const yldBot = s.fleet.find((m) => m.robot === st.yieldingRobot);
  if (priBot) {
    priBot.yieldState = {
      robot: priBot.robot,
      mode: 'priority_pass',
      conflictId,
      waitingForRobot: null,
      autoResumeEligible: false,
      blockedByEstop: false,
      yieldSpeedFactor: 1,
      activeTaskId: priBot.taskId,
      updatedAtMs: nowMs,
    };
  }
  if (yldBot && !yldBot.estopped && !yldBot.singleStopped && !yldBot.postEstopHold) {
    yldBot.yieldState = {
      robot: yldBot.robot,
      mode: 'yielding_stopped',
      conflictId,
      waitingForRobot: priorityRobot,
      autoResumeEligible: true,
      blockedByEstop: false,
      yieldSpeedFactor: 0,
      activeTaskId: yldBot.taskId,
      updatedAtMs: nowMs,
    };
  }
}

/** 模拟态：取消吸球并切换至指定后续任务 */
export function applyMockSwitchTask(
  s: RadarSimState,
  m: MockRobotRuntime,
  nextTaskKind: SwitchTaskKind,
  nextTaskId: string,
  fieldMap: FieldMap,
  stageZones: StageZoneConfig,
): void {
  m.intakeActive = false;
  m.intakeFault = null;
  m.visionRoute = null;
  m.taskId = nextTaskId;

  if (nextTaskKind === 'resume_show_path') {
    m.activeWaypoints = m.baseWaypoints;
    m.routeSource = 'planned_show';
    m.routeProgress = 0;
    m.taskLabel = 'Resume Show Path';
  } else if (nextTaskKind === 'alternate_show') {
    const altWps: StagePoint2D[] = [
      { xM: m.pose.xM, yM: m.pose.yM },
      { xM: -m.pose.xM * 0.4, yM: -Math.abs(fieldMap.sizeM.depthM) * 0.12 },
      { xM: m.baseWaypoints[0]!.xM, yM: m.baseWaypoints[0]!.yM },
    ];
    m.activeWaypoints = altWps;
    m.routeSource = 'task_switch';
    m.routeProgress = 0;
    m.taskLabel = 'Alternate Cue';
  } else if (nextTaskKind === 'return_entry_exit') {
    const targetPt = pickSwitchTargetPoint('return_entry_exit', m.pose, fieldMap, stageZones);
    m.activeWaypoints = [{ xM: m.pose.xM, yM: m.pose.yM }, targetPt];
    m.routeSource = 'task_switch';
    m.routeProgress = 0;
    m.taskLabel = 'Return Entry/Exit';
  } else {
    m.activeWaypoints = [{ xM: m.pose.xM, yM: m.pose.yM }];
    m.routeSource = 'task_switch';
    m.routeProgress = 0;
    m.speedMps = 0;
    m.taskLabel = 'Hold Position';
  }

  for (const [cid, st] of [...s.dispatches.entries()]) {
    if (st.robots[0] === m.robot || st.robots[1] === m.robot) {
      s.dispatches.delete(cid);
    }
  }
  s.conflicts = s.conflicts.filter((c) => c.robots[0] !== m.robot && c.robots[1] !== m.robot);
}

/** 模拟态：构建可复现的 YOLO 捡球改线冲突场景，返回是否存在协议校验问题 */
export function applyMockYoloConflictScenario(
  s: RadarSimState,
  nowMs: number,
  pushAlert: PushAlertFn,
): { started: boolean; visionRouteInvalid: boolean } {
  if (s.estop.latched || s.fleet.length < 2) {
    return { started: false, visionRouteInvalid: false };
  }
  const tShowUs = Math.round(s.tShowS * 1e6);
  const a = s.fleet[0]!;
  const b = s.fleet[1]!;

  s.perimeterActive = false;
  s.dispatches.clear();
  s.conflicts = [];

  const meetX = 0.0;
  const meetY = 0.9;
  const ballX = 2.4;
  const ballY = 1.65;

  const routeA: StagePoint2D[] = [
    { xM: -2.9, yM: 0.2 },
    { xM: meetX, yM: meetY },
    { xM: ballX, yM: ballY },
  ];
  const routeB: StagePoint2D[] = [
    { xM: 2.9, yM: 0.2 },
    { xM: meetX, yM: meetY },
    { xM: -2.3, yM: 1.7 },
  ];

  const visionPts: VisionTrajectoryPoint[] = routeA.map((p, idx) => ({
    xM: p.xM,
    yM: p.yM,
    headingRad: idx + 1 < routeA.length
      ? Math.atan2(routeA[idx + 1]!.yM - p.yM, routeA[idx + 1]!.xM - p.xM)
      : 0.4,
    tShowUs: tShowUs + idx * 2_200_000,
    speedMps: 1.25,
  }));

  const visionRoute: VisionRerouteTrajectory = {
    schemaVersion: VISION_REROUTE_SCHEMA_VERSION,
    routeId: `yolo-ball-${s.visionRev}`,
    robot: a.robot,
    revision: s.visionRev++,
    taskId: `yolo-pickup-${s.visionRev}`,
    taskKind: 'pickup_ball',
    source: 'vision_reroute',
    deviatesFromPlan: true,
    publishedAtShowUs: tShowUs,
    validUntilShowUs: tShowUs + 15_000_000,
    target: {
      targetId: 'ball-01',
      label: 'ball',
      detector: 'yolo',
      confidence: 0.94,
      xM: ballX,
      yM: ballY,
      observedAtShowUs: tShowUs,
    },
    points: visionPts,
    rejoinShowUs: tShowUs + 8_000_000,
  };
  const visionRouteInvalid = validateVisionRerouteTrajectory(visionRoute).length > 0;

  a.singleStopped = false;
  a.postEstopHold = false;
  a.intakeFault = null;
  a.intakeActive = true;
  a.activeWaypoints = routeA;
  a.routeProgress = 0;
  a.routeSource = 'vision_reroute';
  a.visionRoute = visionRoute;
  a.taskId = visionRoute.taskId;
  a.taskLabel = 'YOLO Ball Pickup';
  a.pose = { tShowUs, xM: routeA[0]!.xM, yM: routeA[0]!.yM, headingRad: 0.33 };
  a.yieldState = makeNormalYieldState(a.robot, a.taskId, nowMs);

  b.singleStopped = false;
  b.postEstopHold = false;
  b.intakeFault = null;
  b.activeWaypoints = routeB;
  b.routeProgress = 0;
  b.routeSource = 'planned_show';
  b.visionRoute = null;
  b.taskId = `show-seq-${b.robot % 100}`;
  b.taskLabel = 'Show Formation';
  b.pose = { tShowUs, xM: routeB[0]!.xM, yM: routeB[0]!.yM, headingRad: Math.PI - 0.33 };
  b.yieldState = makeNormalYieldState(b.robot, b.taskId, nowMs);

  const pred = predictMockPairConflict(a, b, tShowUs, nowMs);
  if (pred) {
    s.conflicts = [pred];
    s.dispatches.set(pred.conflictId, {
      conflictId: pred.conflictId,
      robots: pred.robots,
      phase: 'warning',
      priorityRobot: null,
      yieldingRobot: null,
      conflictCleared: false,
      decidedByCommandId: null,
      abortedByEstop: false,
      updatedAtMs: nowMs,
    });
    pushAlert(
      'conflict_warning',
      'warning',
      `Predicted crossing ${a.name} × ${b.name} · ETA ${pred.etaS.toFixed(1)}s`,
      a.robot,
    );
  }
  return { started: true, visionRouteInvalid };
}

/** 模拟态：同步外部动态巡边自检位姿到模拟机队 */
export function applyMockSyncPerimeterPoses(
  s: RadarSimState,
  active: boolean,
  perimeterLoop: StagePoint2D[],
  simulatedPoses?: ReadonlyMap<RobotId, { xM: number; yM: number; headingRad: number }>,
): void {
  if (active && simulatedPoses && simulatedPoses.size > 0) {
    const tShowUs = Math.round(s.tShowS * 1e6);
    for (const m of s.fleet) {
      const p = simulatedPoses.get(m.robot);
      if (p) {
        m.pose = { tShowUs, xM: p.xM, yM: p.yM, headingRad: p.headingRad };
        m.routeSource = 'perimeter_check';
        m.activeWaypoints = perimeterLoop.length >= 2 ? perimeterLoop : m.activeWaypoints;
        m.taskId = 'perimeter-verify';
        m.taskLabel = 'Low-Speed Perimeter';
      }
    }
  } else if (!active && !s.perimeterActive) {
    for (const m of s.fleet) {
      if (m.routeSource === 'perimeter_check') {
        m.routeSource = 'planned_show';
        m.activeWaypoints = m.baseWaypoints;
        m.taskId = `show-seq-${m.robot % 100}`;
        m.taskLabel = 'Show Formation';
      }
    }
  }
}
