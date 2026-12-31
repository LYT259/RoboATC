/**
 * useRadarDispatch —— 经典航空雷达实时调度状态与四模块端到端联调 Hook（§10.24 / §10.26）。
 *
 * 完整串联四大模块：
 *  1. `@roboatc/field-model`：全车身 OBB 分区越界与限速判定（`evaluateRobotPoseInZones`）、
 *     四区几何校验（`validateStageZones`）与安全区内边界低速巡边路径生成（`generatePerimeterPaths`）；
 *  2. `@roboatc/multi-ds`：5899 主控控制/进度发布 + 5900 局域网 `lan-monitor` WebSocket 客户端
 *     （`lan.hello` / `lan.heartbeat` / `lan.snapshot` / `lan.estop.trigger` / `lan.estop.clear`），
 *     支持主控/导演组/后台多窗口真实连 5900 实时同步进度与任一终端一键全场急停；
 *  3. `@roboatc/show-protocol/src/dispatch`：`DispatchController` + `adapters.ts` 与 `sim/fake-robot`
 *     经真实 NT4 闭环联调（YOLO 改线预警 → 无输入双车稳停 → 按键指定先行 → 冲突解除自动续行 / 吸球失败换任务）；
 *  4. 保留完整的 `mock` 离线演示模式，无需外部后端即可本地演练全部交互链路。
 *
 * 安全不变量（严格在状态机与 UI 双层强制）：
 *  1. 未经按键板指定先行车时，冲突双车沿原路线渐进减速直至停稳等待，系统绝不自行改道或抢定先后；
 *  2. 指定先行车通过且冲突解除后，后行车经 `canAutoResumeAfterYield()` 校验通过后自动沿原路线续行；
 *  3. 后行车自动续行规则**仅适用于让行，绝不适用于全场急停或单机停止**；
 *  4. 任意终端（含导演组/后台只读机位）按下全场急停一律锁存全队，不受按键板当前选中单机影响，
 *     且二次按下急停键绝不无确认复位；仅主控经显式确认可解除急停且解除后不自动恢复运动。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DispatchController,
  LAN_MONITOR_PROTOCOL_VERSION,
  STAGE_ZONE_SCHEMA_VERSION,
  VISION_REROUTE_SCHEMA_VERSION,
  buildLinearTrajectory,
  canAutoResumeAfterYield,
  createStageZoneRules,
  formatConflictPairId,
  getDefaultLanPermissions,
  isLanGlobalEstopTrigger,
  isLanReadonlyRole,
  isPerimeterReadyToStart,
  toConflictPrediction,
  toDispatchConflictState,
  toRobotYieldState,
  toVisionRerouteTrajectory,
  validateConflictPrediction,
  validateDispatchConflictState,
  validateKeypadDispatchCommand,
  validateLanClientMessage,
  validateLanServerMessage,
  validateRobotYieldState,
  validateVisionRerouteTrajectory,
  type ConflictPrediction,
  type DispatchConflictState,
  type DispatchSnapshot,
  type DispatchTrajectory,
  type KeypadCommandAck,
  type KeypadDispatchCommand,
  type KeypadInputSource,
  type LadderLevel,
  type LanGlobalEstopAudit,
  type LanGlobalEstopState,
  type LanGlobalEstopTriggerMessage,
  type LanMonitorAlert,
  type LanMonitorSnapshot,
  type LanRobotSummary,
  type LanShowPhase,
  type LanShowProgress,
  type LanTerminalPresence,
  type MultiDsRobotStatus,
  type PerimeterRobotCheckReport,
  type PerimeterVerificationSummary,
  type PoseSample,
  type RobotDispatchCommand,
  type RobotDispatchReport,
  type RobotId,
  type RobotYieldState,
  type RouteSource,
  type StagePoint2D,
  type StageZoneConfig,
  type StageZoneKind,
  type StageZoneSpeedPolicy,
  type SwitchTaskKind,
  type VisionRerouteTrajectory,
  type VisionTrajectoryPoint,
} from '@roboatc/show-protocol';
import type { FieldMap, PerimeterVerificationReport, RobotShowPath, Show } from '@roboatc/field-model';
import type { RobotState } from './useRobots';
import type { MultiDsCommand, MultiDsHubSnapshot, MultiDsProgressUpdate, MultiDsRobotTaskUpdate } from './useMultiDs';
import {
  defaultLanMonitorUrl,
  useLanMonitor,
  type LanConnectionStatus,
} from './useLanMonitor';
import {
  DRAFT_STAGE_SPEED_POLICY,
  computePerimeterFromFieldModel,
  createDefaultStageZoneConfig,
  evaluateRobotObbZone,
  validateStageZoneConfigWithGeometry,
} from './stageZoneGeometry';
import { persistedSet } from './appStorage';

export type DispatchViewRole = 'master' | 'director' | 'backstage';
export type DispatchDataSource = 'mock' | 'live';

const ZONES_STORAGE_KEY = 'roboatc.stageZones.v1';

/** 冲突预测与减速让行本地模拟参数（草稿初值，供汇报明示） */
export const MOCK_DISPATCH_PARAMS = {
  tickMs: 80,
  nominalSpeedMps: 1.45,
  lookaheadS: 6.5,
  sampleStepS: 0.15,
  conflictRadiusM: 1.15,
  decelStartEtaS: 3.4,
  stopDistanceM: 1.35,
  clearDistanceM: 1.75,
  showDurationS: 90,
} as const;

export interface RadarRouteOverlay {
  robot: RobotId;
  source: RouteSource;
  points: StagePoint2D[];
  visionRoute: VisionRerouteTrajectory | null;
}

export interface RadarLanControls {
  url: string;
  setUrl: (url: string) => void;
  token: string;
  setToken: (token: string) => void;
  enabled: boolean;
  connect: () => void;
  disconnect: () => void;
  status: LanConnectionStatus;
  error: string | null;
  rttMs: number | null;
  terminalId: string;
  displayName: string;
}

interface MockRobotRuntime {
  robot: RobotId;
  name: string;
  pose: PoseSample;
  speedMps: number;
  batteryVolts: number;
  baseWaypoints: StagePoint2D[];
  activeWaypoints: StagePoint2D[];
  /** 沿 activeWaypoints 的标量进度（米） */
  routeProgress: number;
  routeSource: RouteSource;
  taskId: string;
  taskLabel: string;
  intakeActive: boolean;
  intakeFault: string | null;
  visionRoute: VisionRerouteTrajectory | null;
  singleStopped: boolean;
  estopped: boolean;
  postEstopHold: boolean;
  yieldState: RobotYieldState;
}

export interface RadarDispatchApi {
  role: DispatchViewRole;
  setRole: (role: DispatchViewRole) => void;
  readonlyMode: boolean;
  dataSource: DispatchDataSource;
  setDataSource: (src: DispatchDataSource) => void;
  mockRunning: boolean;
  toggleMockRunning: () => void;
  resetMockDemo: () => void;

  /** 舞台四区配置与编辑操作（直接接入 @roboatc/field-model OBB 判定与 generatePerimeterPaths） */
  stageZones: StageZoneConfig;
  zoneErrors: string[];
  perimeterLoop: StagePoint2D[];
  perimeterPaths: RobotShowPath[];
  perimeterError: string | null;
  perimeterVerification: PerimeterVerificationReport | null;
  updateStageZones: (updater: (prev: StageZoneConfig) => StageZoneConfig) => void;
  updateSpeedPolicy: (patch: Partial<StageZoneSpeedPolicy>) => void;
  updatePerimeterClearance: (clearanceM: number) => void;
  resetDefaultZones: () => void;
  replaceStageZones: (next: StageZoneConfig) => void;

  /** 5900 局域网 lan-monitor 客户端连接控制 */
  lan: RadarLanControls;

  /** 当前实时监看与雷达渲染快照（严格对齐 LanMonitorSnapshot） */
  snapshot: LanMonitorSnapshot;
  routes: RadarRouteOverlay[];
  selectedRobot: RobotId;
  selectRobot: (robot: RobotId) => void;
  lastAck: KeypadCommandAck | null;
  protocolIssueCount: number;

  /** 按键板交互（仅 master 允许执行） */
  assignPriority: (conflictId: string, priorityRobot: RobotId, source?: KeypadInputSource) => KeypadCommandAck;
  cancelIntakeAndSwitchTask: (robot: RobotId, nextTaskKind: SwitchTaskKind, source?: KeypadInputSource) => KeypadCommandAck;
  stopSingleRobot: (robot: RobotId, source?: KeypadInputSource) => KeypadCommandAck;
  clearSingleStop: (robot: RobotId, source?: KeypadInputSource) => KeypadCommandAck;
  /** 统一执行来自物理按键板/宏键盘/WebHID 的协议级 KeypadDispatchCommand（global_estop 全角色生效） */
  executeKeypadCommand: (cmd: KeypadDispatchCommand) => KeypadCommandAck;

  /** 全场急停（任意角色可一键触发；解除仅 master 经显式两步确认） */
  triggerGlobalEstop: (reason?: string, opts?: { notifyExternal?: boolean }) => void;
  clearGlobalEstopConfirmed: () => boolean;

  /** 本地模拟场景触发（仅 master + mock） */
  triggerYoloConflictScenario: () => void;
  triggerIntakeFailureScenario: (robot?: RobotId) => void;
  triggerPerimeterCheckScenario: () => void;
  /** 同步权威动态巡边自检快照（推送到雷达视图与 5900 lan-monitor 快照） */
  syncPerimeterSummary: (
    summary: PerimeterVerificationSummary,
    active: boolean,
    simulatedPoses?: ReadonlyMap<RobotId, { xM: number; yM: number; headingRad: number }>,
  ) => void;
}

function loadStoredZones(map: FieldMap): StageZoneConfig {
  try {
    const raw = localStorage.getItem(ZONES_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as StageZoneConfig;
      if (
        parsed &&
        parsed.schemaVersion === STAGE_ZONE_SCHEMA_VERSION &&
        parsed.fieldMapId === map.id &&
        validateStageZoneConfigWithGeometry(parsed, map.sizeM).length === 0
      ) {
        return parsed;
      }
    }
  } catch {
    /* 损坏存储静默退回默认四区 */
  }
  return createDefaultStageZoneConfig(map.id, map.sizeM.widthM, map.sizeM.depthM);
}

function buildDefaultMockWaypoints(robotIndex: number, w: number, d: number): StagePoint2D[] {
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

function polylineLength(pts: readonly StagePoint2D[]): number {
  let len = 0;
  for (let i = 0; i + 1 < pts.length; i++) {
    len += Math.hypot(pts[i + 1]!.xM - pts[i]!.xM, pts[i + 1]!.yM - pts[i]!.yM);
  }
  return len;
}

function samplePolylineAtDist(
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

function makeNormalYieldState(robot: RobotId, taskId: string | null, nowMs: number): RobotYieldState {
  return {
    robot,
    mode: 'normal',
    conflictId: null,
    waitingForRobot: null,
    autoResumeEligible: false,
    blockedByEstop: false,
    yieldSpeedFactor: 1,
    activeTaskId: taskId,
    updatedAtMs: nowMs,
  };
}

function initMockFleet(teams: readonly RobotId[], w: number, d: number, nowMs: number): MockRobotRuntime[] {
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

function predictMockPairConflict(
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

export interface AssignPriorityRobotStatus {
  estopped: boolean;
  singleStopped: boolean;
  postEstopHold: boolean;
}

export interface AssignPriorityGuardInput {
  globalEstopLatched: boolean;
  conflictState: DispatchConflictState | undefined;
  priorityRobot: RobotId;
  priorityRobotStatus: AssignPriorityRobotStatus | undefined;
}

export type AssignPriorityGuardResult =
  | { ok: true; yieldingRobot: RobotId }
  | { ok: false; rejectReason: string };

/**
 * 纯函数状态机守卫：校验指定冲突先行车的前置安全不变量。
 * 1. 全局急停锁存下严禁放行；
 * 2. 冲突不存在、已被急停中止或已关闭时拒绝；
 * 3. 已指定先行车的冲突禁止中途重复改派（防交叉口对撞）；
 * 4. 必须属于当前冲突双方；
 * 5. 目标先行车处于 estopped / singleStopped / postEstopHold 时严禁指定为先行车。
 */
export function checkAssignPriorityGuard(
  input: AssignPriorityGuardInput,
): AssignPriorityGuardResult {
  const { globalEstopLatched, conflictState, priorityRobot, priorityRobotStatus } = input;
  if (globalEstopLatched) {
    return { ok: false, rejectReason: 'global_estop_latched' };
  }
  if (!conflictState) {
    return { ok: false, rejectReason: 'conflict_not_found' };
  }
  if (conflictState.abortedByEstop || conflictState.phase === 'estop_aborted') {
    return { ok: false, rejectReason: 'conflict_aborted_by_estop' };
  }
  if (conflictState.phase === 'resumed' || conflictState.phase === 'cancelled') {
    return { ok: false, rejectReason: 'conflict_already_closed' };
  }
  if (conflictState.priorityRobot !== null || conflictState.phase === 'priority_assigned') {
    return { ok: false, rejectReason: 'priority_already_assigned' };
  }
  if (conflictState.robots[0] !== priorityRobot && conflictState.robots[1] !== priorityRobot) {
    return { ok: false, rejectReason: 'priority_robot_not_in_conflict' };
  }
  if (!priorityRobotStatus) {
    return { ok: false, rejectReason: 'priority_robot_not_found' };
  }
  if (priorityRobotStatus.estopped) {
    return { ok: false, rejectReason: 'priority_robot_estopped' };
  }
  if (priorityRobotStatus.singleStopped) {
    return { ok: false, rejectReason: 'priority_robot_single_stopped' };
  }
  if (priorityRobotStatus.postEstopHold) {
    return { ok: false, rejectReason: 'priority_robot_post_estop_hold' };
  }
  const yieldingRobot =
    conflictState.robots[0] === priorityRobot ? conflictState.robots[1] : conflictState.robots[0];
  return { ok: true, yieldingRobot };
}

/**
 * 推导当前有效全场急停状态：
 * - `live` 模式下，底层 multi-DS 任一机器人处于 `estopped` 或 Hub 报告 `globalEstopActive` 即同步视为全局急停锁存（fail-closed）；
 * - 始终维持 `autoResumeAllowed: false` 不变量。
 */
export function deriveEffectiveEstopState(
  localEstop: LanGlobalEstopState,
  dataSource: DispatchDataSource,
  dsMap: ReadonlyMap<RobotId, MultiDsRobotStatus>,
  externalLiveEstopAtMs: number | null,
  nowMs: number,
  hubSafety?: MultiDsHubSnapshot['safety'] | null,
): LanGlobalEstopState {
  const liveDsEstoppedTeams: RobotId[] =
    dataSource === 'live' || hubSafety?.globalEstopActive
      ? Array.from(dsMap.values())
          .filter((st) => st.state === 'estopped')
          .map((st) => st.team)
          .sort((a, b) => a - b)
      : [];
  const hubLatched = hubSafety?.globalEstopActive === true;
  const latched = localEstop.latched || liveDsEstoppedTeams.length > 0 || hubLatched;
  if (!latched) {
    return {
      ...localEstop,
      latched: false,
      latchedTeams: [],
      latchedAtMs: null,
      autoResumeAllowed: false,
    };
  }
  const latchedTeams = Array.from(
    new Set([
      ...localEstop.latchedTeams,
      ...liveDsEstoppedTeams,
      ...(hubSafety?.estopLatchedTeams ?? []),
    ]),
  ).sort((a, b) => a - b);

  let lastTriggeredBy = localEstop.lastTriggeredBy;
  if (hubSafety?.lastEstopBy) {
    const h = hubSafety.lastEstopBy;
    if (!lastTriggeredBy || h.atMs >= lastTriggeredBy.masterReceivedAtMs) {
      lastTriggeredBy = {
        seq: h.seq,
        requestId: h.requestId,
        triggeredAtMs: h.triggeredAtMs,
        masterReceivedAtMs: h.atMs,
        sourceTerminalId: h.terminalId,
        sourceRole: h.role,
        sourceDisplayName: h.label,
        reason: h.reason,
      };
    }
  }

  return {
    latched: true,
    latchedTeams,
    latchedAtMs: localEstop.latchedAtMs ?? externalLiveEstopAtMs ?? hubSafety?.lastEstopBy?.atMs ?? nowMs,
    lastTriggeredBy,
    triggerCount: Math.max(
      localEstop.triggerCount,
      hubSafety?.estopTriggerCount ?? 0,
      liveDsEstoppedTeams.length > 0 ? 1 : 0,
    ),
    autoResumeAllowed: false,
  };
}

function formatTaskLabel(task: { taskKind: string; phase: string; taskId: string }): string {
  if (task.phase === 'intake_stalled') return 'YOLO Pickup (Stalled)';
  if (task.phase === 'intaking') return 'YOLO Intaking';
  if (task.phase === 'vision_rerouting') return 'YOLO Ball Pickup';
  if (task.phase === 'cancelling_intake') return 'Cancelling Intake';
  if (task.phase === 'switched_task') {
    if (task.taskKind === 'return_standby') return 'Return Entry/Exit';
    if (task.taskKind === 'hold_station') return 'Hold Position';
    if (task.taskKind === 'alternate_show') return 'Alternate Cue';
    return 'Resume Show Path';
  }
  if (task.phase === 'completed') return 'Task Completed';
  if (task.phase === 'stopped') return 'Stopped';
  return 'Show Formation';
}

function computeTrajectoryProgress(traj: DispatchTrajectory, pathTimeUs: number): number {
  if (traj.points.length < 2) return 0;
  const t0 = traj.points[0]!.tShowUs;
  const t1 = traj.points[traj.points.length - 1]!.tShowUs;
  if (t1 <= t0) return 0;
  return Math.max(0, Math.min(1, (pathTimeUs - t0) / (t1 - t0)));
}

function pickSwitchTargetPoint(
  nextTaskKind: SwitchTaskKind,
  from: { xM: number; yM: number },
  fieldMap: FieldMap,
  stageZones: StageZoneConfig,
): { xM: number; yM: number } {
  const hw = Math.max(1, fieldMap.sizeM.widthM / 2 - 1.5);
  const hd = Math.max(1, fieldMap.sizeM.depthM / 2 - 1.4);
  if (nextTaskKind === 'hold_position') {
    return { xM: from.xM, yM: from.yM };
  }
  if (nextTaskKind === 'return_entry_exit') {
    const entryZone = stageZones.zones.find((z) => z.kind === 'entry-exit');
    if (entryZone && entryZone.polygon.length >= 3) {
      return {
        xM: entryZone.polygon.reduce((a, p) => a + p.xM, 0) / entryZone.polygon.length,
        yM: entryZone.polygon.reduce((a, p) => a + p.yM, 0) / entryZone.polygon.length,
      };
    }
    return { xM: 0, yM: -hd };
  }
  if (nextTaskKind === 'alternate_show') {
    return { xM: Math.min(hw, 3.8), yM: Math.max(-hd, Math.min(hd, 2.2)) };
  }
  // resume_show_path
  return { xM: Math.min(hw, 4.0), yM: Math.max(-hd, -1.2) };
}

export function useRadarDispatch({
  fieldMap,
  activeTeams,
  liveRobots,
  dsMap,
  multiDsConnected = false,
  multiDsHubSnapshot = null,
  sendMultiDs,
  dispatchReportsRef,
  sendDispatchCommand,
  publishStageZones,
  activeShow,
  showPhase = 'idle',
  tShowSeconds = 0,
  ladderLevel,
  dryTestLocked,
  initialRole = 'master',
  initialDataSource = 'mock',
  initialLanUrl,
  initialLanToken = '',
  initialLanAutoConnect = false,
  terminalIdOverride,
  terminalNameOverride,
  onRoleChange,
  onExternalGlobalEstop,
  onExternalClearGlobalEstop,
}: {
  fieldMap: FieldMap;
  activeTeams: RobotId[];
  liveRobots: RobotState[];
  dsMap: Map<RobotId, MultiDsRobotStatus>;
  multiDsConnected?: boolean;
  multiDsHubSnapshot?: MultiDsHubSnapshot | null;
  sendMultiDs?: (cmd: MultiDsCommand) => void;
  dispatchReportsRef?: React.MutableRefObject<Map<RobotId, RobotDispatchReport>>;
  sendDispatchCommand?: (robot: RobotId, cmd: RobotDispatchCommand) => void;
  publishStageZones?: (zones: StageZoneConfig) => void;
  activeShow: Show;
  showPhase?: 'idle' | 'running' | 'held';
  tShowSeconds?: number;
  ladderLevel: LadderLevel;
  dryTestLocked: boolean;
  initialRole?: DispatchViewRole;
  initialDataSource?: DispatchDataSource;
  initialLanUrl?: string;
  initialLanToken?: string;
  initialLanAutoConnect?: boolean;
  terminalIdOverride?: string;
  terminalNameOverride?: string;
  onRoleChange?: (role: DispatchViewRole, lanConnected: boolean) => void;
  onExternalGlobalEstop: () => void;
  onExternalClearGlobalEstop?: (teams: RobotId[]) => void;
}): RadarDispatchApi {
  const [role, setRoleState] = useState<DispatchViewRole>(initialRole);
  const [dataSource, setDataSource] = useState<DispatchDataSource>(initialDataSource);
  const [mockRunning, setMockRunning] = useState<boolean>(true);
  const [stageZones, setStageZones] = useState<StageZoneConfig>(() => loadStoredZones(fieldMap));
  const [selectedRobot, setSelectedRobot] = useState<RobotId>(activeTeams[0] ?? 9001);
  const [lastAck, setLastAck] = useState<KeypadCommandAck | null>(null);
  const [protocolIssueCount, setProtocolIssueCount] = useState<number>(0);

  // 5900 局域网 lan-monitor 客户端连接参数
  const [lanUrl, setLanUrl] = useState<string>(() => initialLanUrl ?? defaultLanMonitorUrl());
  const [lanToken, setLanToken] = useState<string>(initialLanToken);
  const [lanEnabled, setLanEnabled] = useState<boolean>(initialLanAutoConnect);

  const terminalId = useMemo(() => {
    if (terminalIdOverride && terminalIdOverride.trim()) return terminalIdOverride.trim();
    if (role === 'master') return 'station-master-01';
    if (role === 'director') return 'station-director-01';
    return 'station-backstage-01';
  }, [role, terminalIdOverride]);

  const displayName = useMemo(() => {
    if (terminalNameOverride && terminalNameOverride.trim()) return terminalNameOverride.trim();
    if (role === 'master') return 'ATC Master';
    if (role === 'director') return 'Director Desk';
    return 'Backstage Wing';
  }, [role, terminalNameOverride]);

  const lanMonitor = useLanMonitor({
    enabled: lanEnabled,
    url: lanUrl,
    pairingToken: lanToken,
    role,
    terminalId,
    displayName,
  });

  const setRole = useCallback((nextRole: DispatchViewRole) => {
    setRoleState(nextRole);
  }, []);

  useEffect(() => {
    onRoleChange?.(role, lanEnabled || lanMonitor.status === 'connected');
  }, [lanEnabled, lanMonitor.status, onRoleChange, role]);

  // 最新外部引用存 ref，防止按键/急停/定时器捕获陈旧闭包
  const dsMapRef = useRef(dsMap);
  dsMapRef.current = dsMap;
  const multiDsHubRef = useRef(multiDsHubSnapshot);
  multiDsHubRef.current = multiDsHubSnapshot;
  const activeTeamsRef = useRef(activeTeams);
  activeTeamsRef.current = activeTeams;
  const liveRobotsRef = useRef(liveRobots);
  liveRobotsRef.current = liveRobots;
  const dataSourceRef = useRef(dataSource);
  dataSourceRef.current = dataSource;
  const showPhaseRef = useRef(showPhase);
  showPhaseRef.current = showPhase;
  const tShowSecondsRef = useRef(tShowSeconds);
  tShowSecondsRef.current = tShowSeconds;
  const sendDispatchCommandRef = useRef(sendDispatchCommand);
  sendDispatchCommandRef.current = sendDispatchCommand;
  const sendMultiDsRef = useRef(sendMultiDs);
  sendMultiDsRef.current = sendMultiDs;
  const publishStageZonesRef = useRef(publishStageZones);
  publishStageZonesRef.current = publishStageZones;
  const prevLiveDsEstoppedRef = useRef<Set<RobotId>>(new Set());
  const prevHubEstopRef = useRef<{ active: boolean; triggerCount: number }>({
    active: false,
    triggerCount: 0,
  });
  const latestSnapshotRef = useRef<LanMonitorSnapshot | null>(null);
  const prevShowPhaseRef = useRef(showPhase);

  // 真实 NT4 DispatchController 状态机（@roboatc/show-protocol/src/dispatch）
  const liveCtrlRef = useRef<DispatchController>(new DispatchController({ clearConfirmMs: 100 }));
  const liveDispatchSnapRef = useRef<DispatchSnapshot | null>(null);
  const liveNowUsRef = useRef<number>(0);

  // 当切换场地地图且当前四区绑定旧地图 ID 时，生成适配新舞台尺寸的默认四区
  const prevFieldIdRef = useRef<string>(fieldMap.id);
  useEffect(() => {
    if (prevFieldIdRef.current !== fieldMap.id) {
      prevFieldIdRef.current = fieldMap.id;
      setStageZones(loadStoredZones(fieldMap));
    }
  }, [fieldMap]);

  // 持久化四区配置（静默兼容存储配额满）
  useEffect(() => {
    try {
      persistedSet(ZONES_STORAGE_KEY, JSON.stringify(stageZones));
    } catch {
      /* 配额不足时退回内存 */
    }
  }, [stageZones]);

  // 只读端连上 5900 后，优先展示主控实时广播的舞台四区
  const activeZones = useMemo(() => {
    if (role !== 'master' && lanMonitor.status === 'connected' && lanMonitor.snapshot?.stageZones) {
      return lanMonitor.snapshot.stageZones;
    }
    return stageZones;
  }, [lanMonitor.snapshot?.stageZones, lanMonitor.status, role, stageZones]);

  const zoneErrors = useMemo(
    () => validateStageZoneConfigWithGeometry(activeZones, fieldMap.sizeM),
    [activeZones, fieldMap.sizeM],
  );

  // 直接接入 @roboatc/field-model 的 generatePerimeterPaths 计算巡边路径与 OBB 安全校验
  const perimeterResult = useMemo(
    () => computePerimeterFromFieldModel(activeTeams, fieldMap, activeZones, { ladderLevel }),
    [activeTeams, activeZones, fieldMap, ladderLevel],
  );
  const perimeterLoop = perimeterResult.loop;

  // live + master 模式下将合法四区通过 NT4 下发到机器人（/roboatc/stage/zones），变更即发 + 1Hz 重播
  useEffect(() => {
    if (role !== 'master' || dataSource !== 'live' || zoneErrors.length > 0) return;
    const pub = publishStageZonesRef.current;
    if (!pub) return;
    pub(stageZones);
    const iv = window.setInterval(() => {
      publishStageZonesRef.current?.(stageZones);
    }, 1000);
    return () => window.clearInterval(iv);
  }, [dataSource, role, stageZones, zoneErrors.length]);

  // 可变仿真与审计状态存 ref（按 tick 产出不可变快照给 React 渲染）
  const simRef = useRef<{
    seq: number;
    tShowS: number;
    fleet: MockRobotRuntime[];
    conflicts: ConflictPrediction[];
    dispatches: Map<string, DispatchConflictState>;
    estop: LanGlobalEstopState;
    externalLiveEstopAtMs: number | null;
    alerts: LanMonitorAlert[];
    perimeterSummary: PerimeterVerificationSummary;
    perimeterActive: boolean;
    externalPerimeterActive: boolean;
    externalPerimeterPoses: ReadonlyMap<RobotId, { xM: number; yM: number; headingRad: number }> | null;
    perimeterProgress: number;
    cmdCounter: number;
    visionRev: number;
  }>({
    seq: 1,
    tShowS: 12.0,
    fleet: initMockFleet(activeTeams, fieldMap.sizeM.widthM, fieldMap.sizeM.depthM, Date.now()),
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
      showId: activeShow.id || 'stage-demo',
      phase: 'idle',
      allPassed: false,
      reports: [],
      updatedAtMs: Date.now(),
    },
    perimeterActive: false,
    externalPerimeterActive: false,
    externalPerimeterPoses: null,
    perimeterProgress: 0,
    cmdCounter: 1,
    visionRev: 1,
  });

  // 确保 selectedRobot 始终落在当前机队内
  useEffect(() => {
    const liveIds = activeTeams;
    const mockIds = simRef.current.fleet.map((r) => r.robot);
    const pool = dataSource === 'live' && liveIds.length > 0 ? liveIds : mockIds;
    if (!pool.includes(selectedRobot) && pool[0] !== undefined) {
      setSelectedRobot(pool[0]);
    }
  }, [activeTeams, dataSource, selectedRobot]);

  const pushAlert = useCallback(
    (code: LanMonitorAlert['code'], severity: LanMonitorAlert['severity'], message: string, robot?: RobotId) => {
      const s = simRef.current;
      const item: LanMonitorAlert = {
        alertId: `al-${s.seq}-${s.alerts.length + 1}`,
        code,
        severity,
        message,
        atMs: Date.now(),
        active: true,
        role,
        robot,
      };
      s.alerts = [item, ...s.alerts].slice(0, 12);
    },
    [role],
  );

  /** 向真实 NT4 机器人广播当前 DispatchSnapshot 中的全部调度指令 */
  const broadcastLiveDispatchCommands = useCallback((dSnap: DispatchSnapshot) => {
    const sendCmd = sendDispatchCommandRef.current;
    if (!sendCmd) return;
    for (const [robotIdStr, cmd] of Object.entries(dSnap.commands)) {
      sendCmd(Number(robotIdStr), cmd);
    }
  }, []);

  /** live 模式下把 DispatchSnapshot 适配为权威 ConflictPrediction / DispatchConflictState */
  const adaptLiveConflicts = useCallback(
    (dSnap: DispatchSnapshot | null, reportsMap: Map<RobotId, RobotDispatchReport>, nowMs: number) => {
      if (!dSnap) {
        return {
          conflicts: [] as ConflictPrediction[],
          dispatches: [] as DispatchConflictState[],
        };
      }
      const conflicts: ConflictPrediction[] = [];
      const dispatches: DispatchConflictState[] = [];
      for (const rec of dSnap.conflicts) {
        const repA = reportsMap.get(rec.robotA);
        const repB = reportsMap.get(rec.robotB);
        const pred = toConflictPrediction(rec, {
          sourceA: repA?.trajectory.source,
          sourceB: repB?.trajectory.source,
          routeIdA: repA ? `route-${repA.robot}-r${repA.trajectory.revision}` : null,
          routeIdB: repB ? `route-${repB.robot}-r${repB.trajectory.revision}` : null,
          predictedAtMs: nowMs,
        });
        const disp = toDispatchConflictState(rec, {
          abortedByEstop: dSnap.globalEstopLatched,
          updatedAtMs: nowMs,
        });
        if (validateConflictPrediction(pred).length === 0) conflicts.push(pred);
        if (validateDispatchConflictState(disp).length === 0) dispatches.push(disp);
      }
      return { conflicts, dispatches };
    },
    [],
  );

  const buildSnapshot = useCallback((): { snapshot: LanMonitorSnapshot; routes: RadarRouteOverlay[] } => {
    const s = simRef.current;
    const nowMs = Date.now();

    // 1) 非主控角色（director / backstage）若已真实连上 5900 lan-monitor，直接消费服务端权威 lan.snapshot
    if (role !== 'master' && lanMonitor.status === 'connected' && lanMonitor.snapshot) {
      const remote = lanMonitor.snapshot;
      const remoteRoutes: RadarRouteOverlay[] = remote.robots.map((r) => {
        const showPath = activeShow.paths.find((p) => p.robot === r.robot);
        return {
          robot: r.robot,
          source: 'planned_show',
          points: showPath
            ? showPath.waypoints.map((wp) => ({ xM: wp.xM, yM: wp.yM }))
            : r.pose
              ? [{ xM: r.pose.xM, yM: r.pose.yM }]
              : [],
          visionRoute: null,
        };
      });
      return { snapshot: remote, routes: remoteRoutes };
    }

    const hubSnap = multiDsHubRef.current;
    const effectiveEstop = deriveEffectiveEstopState(
      s.estop,
      dataSource,
      dsMap,
      s.externalLiveEstopAtMs,
      nowMs,
      hubSnap?.safety,
    );
    const reportsMap = dispatchReportsRef?.current ?? new Map<RobotId, RobotDispatchReport>();
    const hasLiveData =
      liveRobots.some((r) => r.live) || dsMap.size > 0 || reportsMap.size > 0;
    const useLive = dataSource === 'live' && hasLiveData;
    const liveDSnap = useLive ? liveDispatchSnapRef.current : null;

    const robotsSummary: LanRobotSummary[] = useLive
      ? liveRobots.map((r) => {
          const ds = dsMap.get(r.robot);
          const rep = reportsMap.get(r.robot);
          const pose = rep?.pose ?? r.pose;
          const obbEval = pose
            ? evaluateRobotObbZone(pose, activeZones, fieldMap.sizeM, {
                mode: 'show',
                ladderLevel,
              })
            : null;
          const currentZoneKind: StageZoneKind | null = obbEval
            ? obbEval.violatesSafety
              ? 'safety'
              : (obbEval.occupiedKinds[0] ?? obbEval.centerZone?.kind ?? null)
            : null;
          const estopped =
            effectiveEstop.latched ||
            ds?.state === 'estopped' ||
            rep?.estopped === true ||
            (liveDSnap?.estoppedRobots.includes(r.robot) ?? false);
          const singleStopped =
            (liveDSnap?.singleStoppedRobots.includes(r.robot) ?? false) ||
            (hubSnap?.safety.singleStoppedTeams.includes(r.robot) ?? false);

          const yieldState: RobotYieldState = estopped
            ? {
                robot: r.robot,
                mode: 'estop_latched',
                conflictId: null,
                waitingForRobot: null,
                autoResumeEligible: false,
                blockedByEstop: true,
                yieldSpeedFactor: 0,
                activeTaskId: liveDSnap?.tasks[r.robot]?.taskId ?? rep?.task.taskId ?? null,
                updatedAtMs: nowMs,
              }
            : liveDSnap
              ? toRobotYieldState(r.robot, liveDSnap, nowMs)
              : makeNormalYieldState(r.robot, rep?.task.taskId ?? null, nowMs);

          const taskObj = liveDSnap?.tasks[r.robot] ?? rep?.task;
          const activeFault =
            taskObj?.intakeFault ??
            (obbEval?.violatesSafety ? 'safety_zone_intrusion' : null) ??
            r.health?.fault ??
            null;
          const taskProgress = rep ? computeTrajectoryProgress(rep.trajectory, rep.pathTimeUs) : 0;

          return {
            robot: r.robot,
            name: `R${String(r.robot % 100).padStart(2, '0')}`,
            dsState: estopped ? 'estopped' : singleStopped ? 'disabled' : (ds?.state ?? (rep?.enabled ? 'enabled' : 'disabled')),
            dsLinked: ds?.linked ?? (rep !== undefined),
            ntConnected: r.live || rep !== undefined,
            batteryVolts: ds?.batteryVolts ?? 12.4,
            pose,
            health: r.health,
            currentZoneKind,
            currentTaskId: taskObj?.taskId ?? 'live-show',
            currentTaskLabel: taskObj ? formatTaskLabel(taskObj) : 'Show Path',
            taskProgress: Number(taskProgress.toFixed(2)),
            singleStopped,
            yieldState,
            activeFault,
          };
        })
      : s.fleet.map((m) => {
          const obbEval = evaluateRobotObbZone(m.pose, activeZones, fieldMap.sizeM, {
            mode: s.perimeterActive ? 'perimeter_check' : 'show',
            ladderLevel,
          });
          const currentZoneKind: StageZoneKind | null = obbEval.violatesSafety
            ? 'safety'
            : (obbEval.occupiedKinds[0] ?? obbEval.centerZone?.kind ?? null);
          const totalLen = Math.max(0.1, polylineLength(m.activeWaypoints));
          const progress = Math.min(1, (m.routeProgress % totalLen) / totalLen);
          const botEstopped =
            effectiveEstop.latched ||
            m.estopped ||
            (dataSource === 'live' && dsMap.get(m.robot)?.state === 'estopped');
          const yieldState: RobotYieldState = botEstopped
            ? {
                robot: m.robot,
                mode: 'estop_latched',
                conflictId: null,
                waitingForRobot: null,
                autoResumeEligible: false,
                blockedByEstop: true,
                yieldSpeedFactor: 0,
                activeTaskId: m.taskId,
                updatedAtMs: nowMs,
              }
            : m.yieldState;
          return {
            robot: m.robot,
            name: m.name,
            dsState: botEstopped ? 'estopped' : m.singleStopped || m.postEstopHold ? 'disabled' : 'enabled',
            dsLinked: true,
            ntConnected: true,
            batteryVolts: Number(m.batteryVolts.toFixed(2)),
            pose: m.pose,
            health: {
              dsLinked: true,
              enabled: !botEstopped && !m.singleStopped && !m.postEstopHold,
              estopped: botEstopped,
              clockLinked: true,
              showState: botEstopped
                ? 'stopped'
                : yieldState.mode === 'yielding_stopped' || m.singleStopped || m.postEstopHold
                  ? 'held'
                  : mockRunning
                    ? 'running'
                    : 'armed',
              codeVersion: '2026-stage-sim',
              fault: obbEval.violatesSafety ? 'safety_zone_intrusion' : m.intakeFault,
            },
            currentZoneKind,
            currentTaskId: m.taskId,
            currentTaskLabel: m.taskLabel,
            taskProgress: Number(progress.toFixed(2)),
            singleStopped: m.singleStopped,
            yieldState,
            activeFault: obbEval.violatesSafety ? 'safety_zone_intrusion' : m.intakeFault,
          };
        });

    // 若已接入 multi-DS 5899 中枢，优先展示真实在线终端名录（含 5900 导演组/后台机位）
    const terminals: LanTerminalPresence[] =
      hubSnap && hubSnap.terminals.length > 0
        ? hubSnap.terminals.map((t) => ({
            terminalId: t.terminalId,
            displayName: t.label,
            role: t.role,
            connected: true,
            lastHeartbeatAtMs: t.lastHeartbeatAtMs,
            rttMs: t.rttMs,
            permissions: t.permissions,
          }))
        : [
            {
              terminalId: 'station-master-01',
              displayName: 'ATC Master',
              role: 'master',
              connected: true,
              lastHeartbeatAtMs: nowMs,
              rttMs: 0.4,
              permissions: getDefaultLanPermissions('master', true),
            },
            {
              terminalId: 'station-director-01',
              displayName: 'Director Desk',
              role: 'director',
              connected: false,
              lastHeartbeatAtMs: nowMs,
              rttMs: null,
              permissions: getDefaultLanPermissions('director', false),
            },
            {
              terminalId: 'station-backstage-01',
              displayName: 'Backstage Wing',
              role: 'backstage',
              connected: false,
              lastHeartbeatAtMs: nowMs,
              rttMs: null,
              permissions: getDefaultLanPermissions('backstage', false),
            },
          ];

    const adaptedLive = useLive ? adaptLiveConflicts(liveDSnap, reportsMap, nowMs) : null;
    const activeConflicts = adaptedLive ? adaptedLive.conflicts : s.conflicts;
    const activeDispatches = adaptedLive ? adaptedLive.dispatches : [...s.dispatches.values()];

    const perimRunning = s.perimeterActive || s.externalPerimeterActive;
    const phase: LanShowPhase = effectiveEstop.latched
      ? 'estopped'
      : perimRunning
        ? 'perimeter_check'
        : useLive
          ? showPhase === 'running' || liveRobots.some((r) => r.health?.showState === 'running')
            ? 'running'
            : showPhase === 'held' || liveRobots.some((r) => r.health?.showState === 'held')
              ? 'held'
              : liveRobots.some((r) => r.health?.showState === 'armed')
                ? 'armed'
                : 'idle'
          : mockRunning
            ? 'running'
            : 'held';

    const durS = useLive
      ? Math.max(1, (activeShow.durationShowUs || 60_000_000) / 1e6)
      : MOCK_DISPATCH_PARAMS.showDurationS;
    const curShowS = useLive ? tShowSeconds : s.tShowS;
    const progress: LanShowProgress = {
      showId: activeShow.id || 'stage-demo',
      showName: useLive ? 'Stage ATC Live' : 'Stage ATC Show',
      phase,
      segmentIndex: Math.min(3, Math.floor((curShowS / durS) * 4)),
      segmentCount: 4,
      segmentName: perimRunning
        ? 'Perimeter Check'
        : activeConflicts.length > 0
          ? 'Vision Pickup / Dispatch'
          : 'Main Choreography',
      tShowUs: Math.round(curShowS * 1e6),
      durationShowUs: Math.round(durS * 1e6),
      progressRatio: Math.max(0, Math.min(1, curShowS / durS)),
      speedScale: effectiveEstop.latched ? 0 : phase === 'running' ? 1 : 0,
      ladderLevel,
      dryTestLocked,
      updatedAtMs: nowMs,
    };

    // 合并本地告警与中枢告警
    const hubAlerts: LanMonitorAlert[] = (hubSnap?.alerts ?? [])
      .filter((a) => a.active)
      .slice(0, 6)
      .map((a) => ({
        alertId: a.id,
        code: a.lanCode,
        severity: a.severity,
        message: a.message,
        atMs: a.updatedAtMs,
        active: a.active,
        ...(a.terminalId ? { terminalId: a.terminalId } : {}),
        ...(a.role ? { role: a.role } : {}),
        ...(a.team !== undefined ? { robot: a.team } : {}),
      }));
    const mergedAlerts = [...hubAlerts, ...s.alerts].slice(0, 12);

    const snapshot: LanMonitorSnapshot = {
      protocolVersion: LAN_MONITOR_PROTOCOL_VERSION,
      seq: s.seq,
      masterTerminalId: hubSnap?.safety.masterTerminalId ?? 'station-master-01',
      sentAtMs: nowMs,
      progress,
      estop: effectiveEstop,
      robots: robotsSummary,
      terminals,
      alerts: mergedAlerts,
      stageZones: validateStageZoneConfigWithGeometry(activeZones, fieldMap.sizeM).length === 0 ? activeZones : null,
      activeConflicts,
      activeDispatches,
      perimeterSummary: s.perimeterSummary,
    };

    // 客户端侧持续跑协议守卫自检
    let issues = 0;
    const srvErrs = validateLanServerMessage({ type: 'lan.snapshot', snapshot });
    issues += srvErrs.length;
    for (const r of robotsSummary) {
      if (r.yieldState) issues += validateRobotYieldState(r.yieldState).length;
    }
    if (issues > 0) setProtocolIssueCount((c) => c + issues);

    const routes: RadarRouteOverlay[] = useLive
      ? liveRobots.map((r) => {
          const rep = reportsMap.get(r.robot);
          if (rep && rep.trajectory.points.length >= 2) {
            const visionRoute =
              rep.trajectory.source === 'visual_reroute'
                ? toVisionRerouteTrajectory(rep.trajectory, rep.task)
                : null;
            return {
              robot: r.robot,
              source:
                rep.trajectory.source === 'visual_reroute'
                  ? 'vision_reroute'
                  : rep.trajectory.source === 'task_switch'
                    ? 'task_switch'
                    : 'planned_show',
              points: rep.trajectory.points.map((p) => ({ xM: p.xM, yM: p.yM })),
              visionRoute,
            };
          }
          const showPath = activeShow.paths.find((p) => p.robot === r.robot);
          return {
            robot: r.robot,
            source: 'planned_show',
            points: showPath ? showPath.waypoints.map((wp) => ({ xM: wp.xM, yM: wp.yM })) : [],
            visionRoute: null,
          };
        })
      : s.fleet.map((m) => ({
          robot: m.robot,
          source: m.routeSource,
          points: m.activeWaypoints,
          visionRoute: m.visionRoute,
        }));

    return { snapshot, routes };
  }, [
    activeShow,
    activeZones,
    adaptLiveConflicts,
    dataSource,
    dispatchReportsRef,
    dsMap,
    dryTestLocked,
    fieldMap.sizeM,
    ladderLevel,
    lanMonitor.snapshot,
    lanMonitor.status,
    liveRobots,
    mockRunning,
    role,
    showPhase,
    tShowSeconds,
  ]);

  const [renderBundle, setRenderBundle] = useState<{
    snapshot: LanMonitorSnapshot;
    routes: RadarRouteOverlay[];
  }>(() => buildSnapshot());
  latestSnapshotRef.current = renderBundle.snapshot;

  const refreshView = useCallback(() => {
    simRef.current.seq += 1;
    const next = buildSnapshot();
    latestSnapshotRef.current = next.snapshot;
    setRenderBundle(next);
  }, [buildSnapshot]);

  // 检测外部 multi-DS / 5900 远程终端急停上升沿：仅在真实上升沿或触发次数递增时锁存，防止清急停回包前陈旧快照反向重锁
  useEffect(() => {
    const hubSafety = multiDsHubSnapshot?.safety;
    const curEstopped = Array.from(dsMap.values())
      .filter((st) => st.state === 'estopped')
      .map((st) => st.team)
      .sort((a, b) => a - b);
    const hubActive = hubSafety?.globalEstopActive === true;
    const hubCount = hubSafety?.estopTriggerCount ?? 0;
    const prevHub = prevHubEstopRef.current;
    const hubRisingEdge = hubActive && (!prevHub.active || hubCount > prevHub.triggerCount);
    const anyLiveEstop = curEstopped.length > 0 || hubActive;
    const prev = prevLiveDsEstoppedRef.current;
    const newlyEstopped = curEstopped.filter((team) => !prev.has(team));
    const s = simRef.current;

    if ((dataSource === 'live' && newlyEstopped.length > 0) || hubRisingEdge) {
      const nowMs = Date.now();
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
        if (curEstopped.includes(m.robot) || hubActive) {
          m.estopped = true;
          m.yieldState = {
            robot: m.robot,
            mode: 'estop_latched',
            conflictId: null,
            waitingForRobot: null,
            autoResumeEligible: false,
            blockedByEstop: true,
            yieldSpeedFactor: 0,
            activeTaskId: m.taskId,
            updatedAtMs: nowMs,
          };
        }
      }
      // 同步锁存 live DispatchController 并立即向 NT4 下发 estop_locked
      liveCtrlRef.current.applyKeypadAction({
        kind: 'global_estop',
        scope: 'all',
        issuedAtUs: liveNowUsRef.current,
        operatorId: hubSafety?.lastEstopBy?.terminalId ?? 'multi-ds-live',
      });
      const reports = [...(dispatchReportsRef?.current.values() ?? [])];
      if (reports.length > 0) {
        const dSnap = liveCtrlRef.current.step(reports, liveNowUsRef.current);
        liveDispatchSnapRef.current = dSnap;
        broadcastLiveDispatchCommands(dSnap);
      }

      if (!s.estop.latched) {
        const nextSeq = Math.max(1, s.estop.triggerCount + 1, hubSafety?.estopTriggerCount ?? 0);
        s.externalLiveEstopAtMs = s.externalLiveEstopAtMs ?? nowMs;
        const src = hubSafety?.lastEstopBy;
        s.estop = {
          ...s.estop,
          latched: hubActive ? true : s.estop.latched,
          latchedTeams: Array.from(new Set([...curEstopped, ...(hubSafety?.estopLatchedTeams ?? [])])).sort((a, b) => a - b),
          latchedAtMs: s.estop.latchedAtMs ?? src?.atMs ?? nowMs,
          triggerCount: nextSeq,
          lastTriggeredBy: src
            ? {
                seq: src.seq,
                requestId: src.requestId,
                triggeredAtMs: src.triggeredAtMs,
                masterReceivedAtMs: src.atMs,
                sourceTerminalId: src.terminalId,
                sourceRole: src.role,
                sourceDisplayName: src.label,
                reason: src.reason,
              }
            : {
                seq: nextSeq,
                requestId: `live-ds-estop-${s.cmdCounter++}`,
                triggeredAtMs: nowMs,
                masterReceivedAtMs: nowMs,
                sourceTerminalId: 'multi-ds-live',
                sourceRole: 'master',
                sourceDisplayName: 'Multi-DS Live',
                reason: 'live_ds_estop_latched',
              },
          autoResumeAllowed: false,
        };
        pushAlert(
          'global_estop_latched',
          'critical',
          `Live DS E-STOP latched (${src ? `${src.label} [${src.role}]` : curEstopped.map((t) => `#${t}`).join(', ')})`,
        );
      }
      refreshView();
    } else if (!anyLiveEstop) {
      s.externalLiveEstopAtMs = null;
      if (!s.estop.latched && prev.size > 0) {
        const nowMs = Date.now();
        for (const m of s.fleet) {
          m.estopped = false;
          m.postEstopHold = true;
          m.speedMps = 0;
          m.yieldState = {
            robot: m.robot,
            mode: 'normal',
            conflictId: null,
            waitingForRobot: null,
            autoResumeEligible: false,
            blockedByEstop: false,
            yieldSpeedFactor: 0,
            activeTaskId: m.taskId,
            updatedAtMs: nowMs,
          };
        }
        refreshView();
      }
    }

    prevLiveDsEstoppedRef.current = new Set(curEstopped);
    prevHubEstopRef.current = { active: hubActive, triggerCount: hubCount };
  }, [broadcastLiveDispatchCommands, dataSource, dispatchReportsRef, dsMap, multiDsHubSnapshot, pushAlert, refreshView]);

  // 显式新开演时（idle → running 且未处于急停），释放 live DispatchController 的 postEstopHold
  useEffect(() => {
    const prev = prevShowPhaseRef.current;
    prevShowPhaseRef.current = showPhase;
    if (prev === 'idle' && showPhase === 'running' && dataSource === 'live' && role === 'master') {
      const effectiveEstop = deriveEffectiveEstopState(
        simRef.current.estop,
        dataSource,
        dsMapRef.current,
        simRef.current.externalLiveEstopAtMs,
        Date.now(),
        multiDsHubRef.current?.safety,
      );
      if (!effectiveEstop.latched) {
        liveCtrlRef.current = new DispatchController({ clearConfirmMs: 100 });
        liveNowUsRef.current = 0;
        liveDispatchSnapRef.current = null;
      }
    }
  }, [dataSource, role, showPhase]);

  // 真实 NT4 DispatchController 主循环（live + master 模式，50ms = 20Hz）
  useEffect(() => {
    if (dataSource !== 'live' || role !== 'master') return;
    const id = window.setInterval(() => {
      const reportsMap = dispatchReportsRef?.current;
      if (!reportsMap || reportsMap.size === 0) {
        refreshView();
        return;
      }
      const reports = [...reportsMap.values()].filter(
        (r) => activeTeamsRef.current.length === 0 || activeTeamsRef.current.includes(r.robot),
      );
      if (reports.length === 0) {
        refreshView();
        return;
      }

      const maxReportUs = reports.reduce((acc, r) => Math.max(acc, r.tShowUs), 0);
      const showClockUs = Math.round(tShowSecondsRef.current * 1e6);
      const baseUs = Math.max(showClockUs, maxReportUs);
      const nowUs =
        showPhaseRef.current === 'running'
          ? Math.max(liveNowUsRef.current + 50_000, baseUs)
          : Math.max(liveNowUsRef.current, baseUs);
      liveNowUsRef.current = nowUs;

      const dSnap = liveCtrlRef.current.step(reports, nowUs);
      liveDispatchSnapRef.current = dSnap;
      broadcastLiveDispatchCommands(dSnap);

      for (const ev of dSnap.events) {
        if (ev.type === 'conflict_predicted') {
          pushAlert(
            'conflict_warning',
            'warning',
            `Predicted crossing #${ev.robotA} × #${ev.robotB} · ETA ${(ev.etaMs / 1000).toFixed(1)}s`,
            ev.robotA,
          );
        } else if (ev.type === 'intake_failed') {
          pushAlert(
            'conflict_warning',
            'warning',
            `#${ev.robot} intake stalled (${ev.fault}) — cancel & switch task`,
            ev.robot,
          );
        } else if (ev.type === 'yield_auto_resumed') {
          pushAlert('conflict_warning', 'info', `#${ev.robot} auto-resumed after yield clear`, ev.robot);
        }
      }

      refreshView();
    }, 50);
    return () => window.clearInterval(id);
  }, [broadcastLiveDispatchCommands, dataSource, dispatchReportsRef, pushAlert, refreshView, role]);

  // 主控向 multi-DS（5899）持续同步全场进度、机器人状态、四区与冲突快照，供 5900 导演组/后台多窗口实时订阅
  // 使用定频 interval + latestSnapshotRef，避免 20Hz 高频刷新导致的 debounce 饥饿
  const publishProgressToHub = useCallback(() => {
    if (role !== 'master' || !multiDsConnected) return;
    const send = sendMultiDsRef.current;
    const snap = latestSnapshotRef.current;
    if (!send || !snap) return;
    const progPhase = snap.progress.phase === 'estopped' ? 'stopped' : snap.progress.phase;
    const progress: MultiDsProgressUpdate = {
      showId: snap.progress.showId,
      showName: snap.progress.showName,
      phase: progPhase,
      segmentIndex: snap.progress.segmentIndex,
      segmentCount: snap.progress.segmentCount,
      segmentName: snap.progress.segmentName,
      showTimeSec: snap.progress.tShowUs / 1e6,
      durationSec: snap.progress.durationShowUs / 1e6,
      overallProgress: snap.progress.progressRatio,
      speedScale: snap.progress.speedScale,
      ladderLevel: snap.progress.ladderLevel,
      dryTestLocked: snap.progress.dryTestLocked,
      stageZones: snap.stageZones,
      activeConflicts: snap.activeConflicts,
      activeDispatches: snap.activeDispatches,
      perimeterSummary: snap.perimeterSummary,
    };
    const robotsPayload: MultiDsRobotTaskUpdate[] = snap.robots.map((r) => ({
      team: r.robot,
      showState: r.health?.showState ?? 'idle',
      currentTaskId: r.currentTaskId,
      currentTask: r.currentTaskLabel,
      taskStatus:
        r.dsState === 'estopped' || r.singleStopped
          ? 'stopped'
          : r.activeFault
            ? 'fault'
            : r.yieldState?.mode === 'yielding_stopped' || r.yieldState?.mode === 'yielding_decelerate'
              ? 'waiting_yield'
              : snap.progress.phase === 'running'
                ? 'running'
                : 'idle',
      taskProgress: r.taskProgress,
      zone: r.currentZoneKind,
      ntConnected: r.ntConnected,
      pose: r.pose,
      health: r.health,
      yieldState: r.yieldState,
      fault: r.activeFault,
    }));
    send({ type: 'publishProgress', progress, robots: robotsPayload });
  }, [multiDsConnected, role]);

  useEffect(() => {
    if (role !== 'master' || !multiDsConnected) return;
    publishProgressToHub();
    const iv = window.setInterval(publishProgressToHub, 150);
    return () => window.clearInterval(iv);
  }, [multiDsConnected, publishProgressToHub, role]);

  // 关键状态跳变（演出阶段/冲突数/巡边自检状态/四区变更）立即补推一帧，减少多机位端到端延迟
  useEffect(() => {
    publishProgressToHub();
  }, [
    publishProgressToHub,
    renderBundle.snapshot.progress.phase,
    renderBundle.snapshot.activeConflicts.length,
    renderBundle.snapshot.perimeterSummary?.phase,
    renderBundle.snapshot.perimeterSummary?.allPassed,
    renderBundle.snapshot.perimeterSummary?.updatedAtMs,
    stageZones,
  ]);

  // 舞台四区、角色、数据源或 5900 远端快照变化时立即刷新视图
  useEffect(() => {
    setRenderBundle(buildSnapshot());
  }, [buildSnapshot]);

  // 本地模拟推进循环（保留完整的 mock 演示模式，全面接入 field-model 全车身 OBB 判定）
  useEffect(() => {
    if (dataSource !== 'mock' || role !== 'master') return;
    const id = window.setInterval(() => {
      const s = simRef.current;
      const nowMs = Date.now();
      const dtS = MOCK_DISPATCH_PARAMS.tickMs / 1000;

      if (s.estop.latched || !mockRunning) {
        s.seq += 1;
        setRenderBundle(buildSnapshot());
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
          const obbEval = evaluateRobotObbZone(m.pose, stageZones, fieldMap.sizeM, {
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
          showId: activeShow.id || 'stage-demo',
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
        setRenderBundle(buildSnapshot());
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
          m.yieldState = {
            robot: m.robot,
            mode: 'estop_latched',
            conflictId: null,
            waitingForRobot: null,
            autoResumeEligible: false,
            blockedByEstop: true,
            yieldSpeedFactor: 0,
            activeTaskId: m.taskId,
            updatedAtMs: nowMs,
          };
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
          m.yieldState = {
            robot: m.robot,
            mode: 'normal',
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
        const obbEval = evaluateRobotObbZone(m.pose, stageZones, fieldMap.sizeM, {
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
      setRenderBundle(buildSnapshot());
    }, MOCK_DISPATCH_PARAMS.tickMs);
    return () => window.clearInterval(id);
  }, [activeShow.id, buildSnapshot, dataSource, fieldMap.sizeM, mockRunning, perimeterLoop, pushAlert, role, stageZones]);

  const updateStageZones = useCallback((updater: (prev: StageZoneConfig) => StageZoneConfig) => {
    if (isLanReadonlyRole(role)) return;
    setStageZones((prev) => updater(prev));
  }, [role]);

  const updateSpeedPolicy = useCallback(
    (patch: Partial<StageZoneSpeedPolicy>) => {
      if (isLanReadonlyRole(role)) return;
      setStageZones((prev) => {
        const nextPolicy: StageZoneSpeedPolicy = {
          ...prev.speedPolicy,
          ...patch,
        };
        if (
          !(nextPolicy.perimeterMaxSpeedMps > 0) ||
          !(nextPolicy.interactionMaxSpeedMps > 0) ||
          (nextPolicy.entryExitMaxSpeedMps !== null && !(nextPolicy.entryExitMaxSpeedMps > 0))
        ) {
          return prev;
        }
        return {
          ...prev,
          speedPolicy: nextPolicy,
          rules: createStageZoneRules(nextPolicy),
        };
      });
    },
    [role],
  );

  const updatePerimeterClearance = useCallback(
    (clearanceM: number) => {
      if (isLanReadonlyRole(role)) return;
      if (!Number.isFinite(clearanceM) || clearanceM < 0) return;
      setStageZones((prev) => ({ ...prev, perimeterClearanceM: Number(clearanceM.toFixed(2)) }));
    },
    [role],
  );

  const resetDefaultZones = useCallback(() => {
    if (isLanReadonlyRole(role)) return;
    setStageZones(
      createDefaultStageZoneConfig(
        fieldMap.id,
        fieldMap.sizeM.widthM,
        fieldMap.sizeM.depthM,
        DRAFT_STAGE_SPEED_POLICY,
      ),
    );
  }, [fieldMap.id, fieldMap.sizeM.depthM, fieldMap.sizeM.widthM, role]);

  const replaceStageZones = useCallback(
    (next: StageZoneConfig) => {
      if (isLanReadonlyRole(role)) return;
      setStageZones(next);
    },
    [role],
  );

  const rejectReadonly = useCallback((cmdId: string): KeypadCommandAck => {
    const ack: KeypadCommandAck = {
      commandId: cmdId,
      accepted: false,
      rejectReason: 'readonly_terminal',
      processedAtMs: Date.now(),
    };
    setLastAck(ack);
    return ack;
  }, []);

  /** 按键板：指定冲突先行车（live 模式直通 DispatchController + NT4；mock 模式走本地仿真） */
  const assignPriority = useCallback(
    (conflictId: string, priorityRobot: RobotId, source: KeypadInputSource = 'soft_keypad'): KeypadCommandAck => {
      const s = simRef.current;
      const nowMs = Date.now();
      const commandId = `kp-pri-${s.cmdCounter++}`;
      if (isLanReadonlyRole(role)) return rejectReadonly(commandId);

      const effectiveEstop = deriveEffectiveEstopState(
        s.estop,
        dataSourceRef.current,
        dsMapRef.current,
        s.externalLiveEstopAtMs,
        nowMs,
        multiDsHubRef.current?.safety,
      );

      // ---- LIVE NT4 模式：直通 DispatchController + adapters.ts ----
      if (dataSourceRef.current === 'live') {
        const reportsMap = dispatchReportsRef?.current ?? new Map<RobotId, RobotDispatchReport>();
        const liveSnap = liveDispatchSnapRef.current;
        const rec = liveSnap?.conflicts.find((c) => c.id === conflictId);
        const conflictState = rec ? toDispatchConflictState(rec, { abortedByEstop: liveSnap?.globalEstopLatched }) : undefined;
        const liveDs = dsMapRef.current.get(priorityRobot);
        const priStatus: AssignPriorityRobotStatus | undefined =
          reportsMap.has(priorityRobot) || activeTeamsRef.current.includes(priorityRobot)
            ? {
                estopped:
                  effectiveEstop.latched ||
                  liveDs?.state === 'estopped' ||
                  (liveSnap?.estoppedRobots.includes(priorityRobot) ?? false),
                singleStopped: liveSnap?.singleStoppedRobots.includes(priorityRobot) ?? false,
                postEstopHold: liveSnap?.postEstopHoldRobots.includes(priorityRobot) ?? false,
              }
            : undefined;
        const guard = checkAssignPriorityGuard({
          globalEstopLatched: effectiveEstop.latched,
          conflictState,
          priorityRobot,
          priorityRobotStatus: priStatus,
        });
        if (!guard.ok) {
          const ack: KeypadCommandAck = { commandId, accepted: false, rejectReason: guard.rejectReason, processedAtMs: nowMs };
          setLastAck(ack);
          return ack;
        }
        const cmd: KeypadDispatchCommand = {
          kind: 'assign_priority',
          commandId,
          conflictId,
          priorityRobot,
          yieldingRobot: guard.yieldingRobot,
          source,
          issuedAtMs: nowMs,
          operatorTerminalId: terminalId,
        };
        const res = liveCtrlRef.current.applyKeypadDispatchCommand(cmd, liveNowUsRef.current);
        if (!res.ok) {
          const ack: KeypadCommandAck = { commandId, accepted: false, rejectReason: res.reason ?? 'rejected', processedAtMs: nowMs };
          setLastAck(ack);
          return ack;
        }
        const reports = [...reportsMap.values()];
        if (reports.length > 0) {
          const dSnap = liveCtrlRef.current.step(reports, liveNowUsRef.current);
          liveDispatchSnapRef.current = dSnap;
          broadcastLiveDispatchCommands(dSnap);
        }
        const ack: KeypadCommandAck = { commandId, accepted: true, processedAtMs: nowMs };
        setLastAck(ack);
        refreshView();
        return ack;
      }

      // ---- MOCK 演示模式 ----
      const st = s.dispatches.get(conflictId);
      const priBot = s.fleet.find((m) => m.robot === priorityRobot);
      const priStatus: AssignPriorityRobotStatus | undefined = priBot
        ? {
            estopped: priBot.estopped || effectiveEstop.latched,
            singleStopped: priBot.singleStopped,
            postEstopHold: priBot.postEstopHold,
          }
        : undefined;

      const guard = checkAssignPriorityGuard({
        globalEstopLatched: effectiveEstop.latched,
        conflictState: st,
        priorityRobot,
        priorityRobotStatus: priStatus,
      });
      if (!guard.ok) {
        const ack: KeypadCommandAck = {
          commandId,
          accepted: false,
          rejectReason: guard.rejectReason,
          processedAtMs: nowMs,
        };
        setLastAck(ack);
        return ack;
      }

      const cmd: KeypadDispatchCommand = {
        kind: 'assign_priority',
        commandId,
        conflictId,
        priorityRobot,
        yieldingRobot: guard.yieldingRobot,
        source,
        issuedAtMs: nowMs,
        operatorTerminalId: terminalId,
      };
      const errs = validateKeypadDispatchCommand(cmd);
      if (errs.length > 0 || !st) {
        const ack: KeypadCommandAck = {
          commandId,
          accepted: false,
          rejectReason: errs[0] ?? 'conflict_not_found',
          processedAtMs: nowMs,
        };
        setLastAck(ack);
        return ack;
      }

      st.priorityRobot = priorityRobot;
      st.yieldingRobot = guard.yieldingRobot;
      st.phase = 'priority_assigned';
      st.decidedByCommandId = commandId;
      st.updatedAtMs = nowMs;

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

      const ack: KeypadCommandAck = { commandId, accepted: true, processedAtMs: nowMs };
      setLastAck(ack);
      refreshView();
      return ack;
    },
    [broadcastLiveDispatchCommands, dispatchReportsRef, refreshView, rejectReadonly, role, terminalId],
  );

  /** 按键板：取消吸球并切换到其他任务 */
  const cancelIntakeAndSwitchTask = useCallback(
    (robot: RobotId, nextTaskKind: SwitchTaskKind, source: KeypadInputSource = 'soft_keypad'): KeypadCommandAck => {
      const s = simRef.current;
      const nowMs = Date.now();
      const commandId = `kp-sw-${s.cmdCounter++}`;
      if (isLanReadonlyRole(role)) return rejectReadonly(commandId);

      const effectiveEstop = deriveEffectiveEstopState(
        s.estop,
        dataSourceRef.current,
        dsMapRef.current,
        s.externalLiveEstopAtMs,
        nowMs,
        multiDsHubRef.current?.safety,
      );
      const nextTaskId = `${nextTaskKind}-${s.cmdCounter}`;

      // ---- LIVE NT4 模式：直通 DispatchController + NT4 下发 taskSwitch ----
      if (dataSourceRef.current === 'live') {
        const reportsMap = dispatchReportsRef?.current ?? new Map<RobotId, RobotDispatchReport>();
        const rep = reportsMap.get(robot);
        if (effectiveEstop.latched || !rep) {
          const ack: KeypadCommandAck = {
            commandId,
            accepted: false,
            rejectReason: effectiveEstop.latched ? 'global_estop_latched' : 'robot_not_found',
            processedAtMs: nowMs,
          };
          setLastAck(ack);
          return ack;
        }
        const toPt = pickSwitchTargetPoint(nextTaskKind, rep.pose, fieldMap, stageZones);
        const switchTraj = buildLinearTrajectory({
          robot,
          source: 'task_switch',
          revision: rep.trajectory.revision + 1,
          startAtUs: liveNowUsRef.current,
          from: { xM: rep.pose.xM, yM: rep.pose.yM },
          to: toPt,
          speedMps: 1.0,
          taskId: nextTaskId,
        });
        const cmd: KeypadDispatchCommand = {
          kind: 'switch_task',
          commandId,
          robot,
          cancelTaskId: rep.task.taskId,
          stopIntake: true,
          nextTaskId,
          nextTaskKind,
          reason: 'operator_cancel_intake',
          source,
          issuedAtMs: nowMs,
          operatorTerminalId: terminalId,
        };
        const res = liveCtrlRef.current.applyKeypadDispatchCommand(cmd, liveNowUsRef.current, {
          trajectory: switchTraj,
        });
        if (!res.ok) {
          const ack: KeypadCommandAck = { commandId, accepted: false, rejectReason: res.reason ?? 'rejected', processedAtMs: nowMs };
          setLastAck(ack);
          return ack;
        }
        const reports = [...reportsMap.values()];
        if (reports.length > 0) {
          const dSnap = liveCtrlRef.current.step(reports, liveNowUsRef.current);
          liveDispatchSnapRef.current = dSnap;
          broadcastLiveDispatchCommands(dSnap);
        }
        const ack: KeypadCommandAck = { commandId, accepted: true, processedAtMs: nowMs };
        setLastAck(ack);
        refreshView();
        return ack;
      }

      // ---- MOCK 演示模式 ----
      const m = s.fleet.find((item) => item.robot === robot);
      const cmd: KeypadDispatchCommand = {
        kind: 'switch_task',
        commandId,
        robot,
        cancelTaskId: m?.taskId,
        stopIntake: true,
        nextTaskId,
        nextTaskKind,
        reason: 'operator_cancel_intake',
        source,
        issuedAtMs: nowMs,
        operatorTerminalId: terminalId,
      };
      const errs = validateKeypadDispatchCommand(cmd);
      if (errs.length > 0 || !m || effectiveEstop.latched || m.estopped || m.singleStopped) {
        const ack: KeypadCommandAck = {
          commandId,
          accepted: false,
          rejectReason: effectiveEstop.latched ? 'global_estop_latched' : (errs[0] ?? 'robot_unavailable'),
          processedAtMs: nowMs,
        };
        setLastAck(ack);
        return ack;
      }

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
        if (st.robots[0] === robot || st.robots[1] === robot) {
          s.dispatches.delete(cid);
        }
      }
      s.conflicts = s.conflicts.filter((c) => c.robots[0] !== robot && c.robots[1] !== robot);

      const ack: KeypadCommandAck = { commandId, accepted: true, processedAtMs: nowMs };
      setLastAck(ack);
      refreshView();
      return ack;
    },
    [broadcastLiveDispatchCommands, dispatchReportsRef, fieldMap, refreshView, rejectReadonly, role, stageZones, terminalId],
  );

  /** 按键板：可选单机停止（与全场急停分键隔离，不触发让行自动续行） */
  const stopSingleRobot = useCallback(
    (robot: RobotId, source: KeypadInputSource = 'soft_keypad'): KeypadCommandAck => {
      const s = simRef.current;
      const nowMs = Date.now();
      const commandId = `kp-stop-${s.cmdCounter++}`;
      if (isLanReadonlyRole(role)) return rejectReadonly(commandId);

      const cmd: KeypadDispatchCommand = {
        kind: 'stop_single_robot',
        commandId,
        robot,
        scope: 'single',
        reason: 'operator_single_stop',
        source,
        issuedAtMs: nowMs,
        operatorTerminalId: terminalId,
      };
      const errs = validateKeypadDispatchCommand(cmd);
      if (errs.length > 0) {
        const ack: KeypadCommandAck = { commandId, accepted: false, rejectReason: errs[0], processedAtMs: nowMs };
        setLastAck(ack);
        return ack;
      }

      if (dataSourceRef.current === 'live') {
        const res = liveCtrlRef.current.applyKeypadDispatchCommand(cmd, liveNowUsRef.current);
        if (!res.ok) {
          const ack: KeypadCommandAck = { commandId, accepted: false, rejectReason: res.reason ?? 'rejected', processedAtMs: nowMs };
          setLastAck(ack);
          return ack;
        }
        const reports = [...(dispatchReportsRef?.current.values() ?? [])];
        if (reports.length > 0) {
          const dSnap = liveCtrlRef.current.step(reports, liveNowUsRef.current);
          liveDispatchSnapRef.current = dSnap;
          broadcastLiveDispatchCommands(dSnap);
        }
        sendMultiDsRef.current?.({ type: 'stopRobot', team: robot, reason: 'operator_single_stop' });
        pushAlert('single_robot_stopped', 'warning', `Single stop engaged on #${robot}`, robot);
        const ack: KeypadCommandAck = { commandId, accepted: true, processedAtMs: nowMs };
        setLastAck(ack);
        refreshView();
        return ack;
      }

      const m = s.fleet.find((item) => item.robot === robot);
      if (!m) {
        const ack: KeypadCommandAck = { commandId, accepted: false, rejectReason: 'robot_not_found', processedAtMs: nowMs };
        setLastAck(ack);
        return ack;
      }

      m.singleStopped = true;
      m.speedMps = 0;
      m.yieldState = {
        robot: m.robot,
        mode: 'single_stopped',
        conflictId: null,
        waitingForRobot: null,
        autoResumeEligible: false,
        blockedByEstop: m.estopped || s.estop.latched,
        yieldSpeedFactor: 0,
        activeTaskId: m.taskId,
        updatedAtMs: nowMs,
      };
      pushAlert('single_robot_stopped', 'warning', `Single stop engaged on ${m.name}`, robot);
      const ack: KeypadCommandAck = { commandId, accepted: true, processedAtMs: nowMs };
      setLastAck(ack);
      refreshView();
      return ack;
    },
    [broadcastLiveDispatchCommands, dispatchReportsRef, pushAlert, refreshView, rejectReadonly, role, terminalId],
  );

  /** 按键板：显式确认解除单机停止（绝不解除全局急停） */
  const clearSingleStop = useCallback(
    (robot: RobotId, source: KeypadInputSource = 'soft_keypad'): KeypadCommandAck => {
      const s = simRef.current;
      const nowMs = Date.now();
      const commandId = `kp-clr-stop-${s.cmdCounter++}`;
      if (isLanReadonlyRole(role)) return rejectReadonly(commandId);

      const cmd: KeypadDispatchCommand = {
        kind: 'clear_single_stop',
        commandId,
        robot,
        scope: 'single',
        confirmed: true,
        source,
        issuedAtMs: nowMs,
        operatorTerminalId: terminalId,
      };
      const effectiveEstop = deriveEffectiveEstopState(
        s.estop,
        dataSourceRef.current,
        dsMapRef.current,
        s.externalLiveEstopAtMs,
        nowMs,
        multiDsHubRef.current?.safety,
      );
      const errs = validateKeypadDispatchCommand(cmd);
      if (errs.length > 0 || effectiveEstop.latched) {
        const ack: KeypadCommandAck = {
          commandId,
          accepted: false,
          rejectReason: effectiveEstop.latched ? 'global_estop_latched' : (errs[0] ?? 'rejected'),
          processedAtMs: nowMs,
        };
        setLastAck(ack);
        return ack;
      }

      if (dataSourceRef.current === 'live') {
        const res = liveCtrlRef.current.applyKeypadDispatchCommand(cmd, liveNowUsRef.current);
        if (!res.ok) {
          const ack: KeypadCommandAck = { commandId, accepted: false, rejectReason: res.reason ?? 'rejected', processedAtMs: nowMs };
          setLastAck(ack);
          return ack;
        }
        const reports = [...(dispatchReportsRef?.current.values() ?? [])];
        if (reports.length > 0) {
          const dSnap = liveCtrlRef.current.step(reports, liveNowUsRef.current);
          liveDispatchSnapRef.current = dSnap;
          broadcastLiveDispatchCommands(dSnap);
        }
        sendMultiDsRef.current?.({ type: 'clearSingleStop', team: robot, confirmed: true });
        const ack: KeypadCommandAck = { commandId, accepted: true, processedAtMs: nowMs };
        setLastAck(ack);
        refreshView();
        return ack;
      }

      const m = s.fleet.find((item) => item.robot === robot);
      if (!m) {
        const ack: KeypadCommandAck = { commandId, accepted: false, rejectReason: 'robot_not_found', processedAtMs: nowMs };
        setLastAck(ack);
        return ack;
      }

      m.singleStopped = false;
      m.yieldState = makeNormalYieldState(m.robot, m.taskId, nowMs);
      const ack: KeypadCommandAck = { commandId, accepted: true, processedAtMs: nowMs };
      setLastAck(ack);
      refreshView();
      return ack;
    },
    [broadcastLiveDispatchCommands, dispatchReportsRef, refreshView, rejectReadonly, role, terminalId],
  );

  /**
   * 独立全场急停（§10.26）：
   *  - 主控 / 导演组 / 后台任意角色均可一键触发，绝不受单机选中影响；
   *  - 若当前连接 5900 lan-monitor（含导演组/后台只读终端），直接发送权威 `lan.estop.trigger`（`scope: 'all'`）；
   *  - 二次点击只增计数、重申锁存，绝不无确认复位；
   *  - 同步锁存 live DispatchController、广播 NT4 `estop_locked` 并联动 5899 multiDs.estopAll()。
   */
  const triggerGlobalEstop = useCallback(
    (reason = 'operator_global_estop', opts?: { notifyExternal?: boolean }) => {
      const s = simRef.current;
      const nowMs = Date.now();
      const requestId = `estop-${s.cmdCounter++}`;

      const msg: LanGlobalEstopTriggerMessage = {
        type: 'lan.estop.trigger',
        requestId,
        scope: 'all',
        sourceTerminalId: terminalId,
        sourceRole: role,
        triggeredAtMs: nowMs,
        reason,
        selectedRobotIgnored: selectedRobot,
      };
      const kpCmd: KeypadDispatchCommand = {
        kind: 'global_estop',
        commandId: requestId,
        scope: 'all',
        selectedRobotIgnored: selectedRobot,
        reason,
        source: 'soft_keypad',
        issuedAtMs: nowMs,
        operatorTerminalId: terminalId,
      };
      if (!isLanGlobalEstopTrigger(msg) || validateLanClientMessage(msg).length > 0 || validateKeypadDispatchCommand(kpCmd).length > 0) {
        setProtocolIssueCount((c) => c + 1);
      }

      // 若已接入 5900 lan-monitor（主控/导演/后台任意角色），直发权威 lan.estop.trigger
      if (lanEnabled || lanMonitor.status === 'connected') {
        lanMonitor.triggerGlobalEstop(reason, selectedRobot);
      }

      // 同步锁存 live DispatchController 并立即向 NT4 下发 estop_locked
      liveCtrlRef.current.applyKeypadAction({
        kind: 'global_estop',
        scope: 'all',
        issuedAtUs: liveNowUsRef.current,
        operatorId: terminalId,
      });
      const reports = [...(dispatchReportsRef?.current.values() ?? [])];
      if (role === 'master' && reports.length > 0) {
        const dSnap = liveCtrlRef.current.step(reports, liveNowUsRef.current);
        liveDispatchSnapRef.current = dSnap;
        broadcastLiveDispatchCommands(dSnap);
      }

      const audit: LanGlobalEstopAudit = {
        seq: s.estop.triggerCount + 1,
        requestId,
        triggeredAtMs: nowMs,
        masterReceivedAtMs: nowMs,
        sourceTerminalId: terminalId,
        sourceRole: role,
        sourceDisplayName: displayName,
        reason,
      };

      const allTeams = Array.from(
        new Set([
          ...s.fleet.map((m) => m.robot),
          ...activeTeamsRef.current,
          ...Array.from(dsMapRef.current.keys()),
        ]),
      ).sort((a, b) => a - b);

      s.estop = {
        latched: true,
        latchedTeams: allTeams,
        latchedAtMs: s.estop.latchedAtMs ?? nowMs,
        lastTriggeredBy: audit,
        triggerCount: s.estop.triggerCount + 1,
        autoResumeAllowed: false,
      };
      s.perimeterActive = false;

      for (const m of s.fleet) {
        m.estopped = true;
        m.postEstopHold = true;
        m.intakeActive = false;
        m.speedMps = 0;
        m.yieldState = {
          robot: m.robot,
          mode: 'estop_latched',
          conflictId: null,
          waitingForRobot: null,
          autoResumeEligible: false,
          blockedByEstop: true,
          yieldSpeedFactor: 0,
          activeTaskId: m.taskId,
          updatedAtMs: nowMs,
        };
      }

      for (const st of s.dispatches.values()) {
        st.phase = 'estop_aborted';
        st.abortedByEstop = true;
        st.conflictCleared = false;
        st.updatedAtMs = nowMs;
      }

      pushAlert('global_estop_latched', 'critical', `GLOBAL E-STOP latched by ${displayName} (${role})`);
      if (opts?.notifyExternal !== false && role === 'master') {
        onExternalGlobalEstop();
      }
      refreshView();
    },
    [
      broadcastLiveDispatchCommands,
      dispatchReportsRef,
      displayName,
      lanEnabled,
      lanMonitor,
      onExternalGlobalEstop,
      pushAlert,
      refreshView,
      role,
      selectedRobot,
      terminalId,
    ],
  );

  /**
   * 仅主控经显式两步确认可解除全场急停：
   *  - 经 5899 发送 `clearEstopAll({ confirmed: true })` 与逐机 `clearEstop`（回落 disabled）；
   *  - 若主控连在 5900，同步发送 `lan.estop.clear({ confirmed: true })`；
   *  - 解除后机器人保持 postEstopHold 静止态 / DS disabled 态，绝不自动使能、绝不自动续行。
   */
  const clearGlobalEstopConfirmed = useCallback((): boolean => {
    if (isLanReadonlyRole(role)) return false;
    const s = simRef.current;
    const nowMs = Date.now();
    const hubSafety = multiDsHubRef.current?.safety;
    const liveDsEstoppedTeams = Array.from(dsMapRef.current.values())
      .filter((st) => st.state === 'estopped')
      .map((st) => st.team)
      .sort((a, b) => a - b);
    if (!s.estop.latched && liveDsEstoppedTeams.length === 0 && !hubSafety?.globalEstopActive) return true;

    const clearMsg = {
      type: 'lan.estop.clear' as const,
      requestId: `estop-clr-${s.cmdCounter++}`,
      sourceTerminalId: terminalId,
      sourceRole: 'master' as const,
      confirmed: true as const,
      issuedAtMs: nowMs,
    };
    if (validateLanClientMessage(clearMsg).length > 0) {
      setProtocolIssueCount((c) => c + 1);
      return false;
    }

    const teamsToClear = Array.from(
      new Set([
        ...s.estop.latchedTeams,
        ...liveDsEstoppedTeams,
        ...(hubSafety?.estopLatchedTeams ?? []),
        ...activeTeamsRef.current,
        ...Array.from(dsMapRef.current.keys()),
      ]),
    ).sort((a, b) => a - b);

    s.estop = {
      latched: false,
      latchedTeams: [],
      latchedAtMs: null,
      lastTriggeredBy: s.estop.lastTriggeredBy,
      triggerCount: s.estop.triggerCount,
      autoResumeAllowed: false,
    };
    s.externalLiveEstopAtMs = null;
    s.dispatches.clear();
    s.conflicts = [];
    for (const m of s.fleet) {
      m.estopped = false;
      m.postEstopHold = true; // 复位后不自动继续运行，需要显式复位/重启演出
      m.speedMps = 0;
      m.yieldState = {
        robot: m.robot,
        mode: 'normal',
        conflictId: null,
        waitingForRobot: null,
        autoResumeEligible: false,
        blockedByEstop: false,
        yieldSpeedFactor: 0,
        activeTaskId: m.taskId,
        updatedAtMs: nowMs,
      };
    }

    // live DispatchController：仅清急停闩锁，保持 postEstopHold 严禁自动续行
    liveCtrlRef.current.applyKeypadAction({
      kind: 'clear_global_estop',
      confirmed: true,
      issuedAtUs: liveNowUsRef.current,
      operatorId: terminalId,
    });
    const reports = [...(dispatchReportsRef?.current.values() ?? [])];
    if (reports.length > 0) {
      const dSnap = liveCtrlRef.current.step(reports, liveNowUsRef.current);
      liveDispatchSnapRef.current = dSnap;
      broadcastLiveDispatchCommands(dSnap);
    }

    if (lanEnabled || lanMonitor.status === 'connected') {
      lanMonitor.clearGlobalEstop();
    }
    if (dataSourceRef.current === 'live' || liveDsEstoppedTeams.length > 0 || hubSafety?.globalEstopActive) {
      sendMultiDsRef.current?.({ type: 'clearEstopAll', confirmed: true });
      onExternalClearGlobalEstop?.(teamsToClear);
    }
    setMockRunning(false);
    refreshView();
    return true;
  }, [
    broadcastLiveDispatchCommands,
    dispatchReportsRef,
    lanEnabled,
    lanMonitor,
    onExternalClearGlobalEstop,
    refreshView,
    role,
    terminalId,
  ]);

  /** 触发可复现的 YOLO 捡球改线冲突场景（mock 模式） */
  const triggerYoloConflictScenario = useCallback(() => {
    if (isLanReadonlyRole(role)) return;
    const s = simRef.current;
    if (s.estop.latched || s.fleet.length < 2) return;
    const nowMs = Date.now();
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
    if (validateVisionRerouteTrajectory(visionRoute).length > 0) {
      setProtocolIssueCount((c) => c + 1);
    }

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
    setMockRunning(true);
    refreshView();
  }, [pushAlert, refreshView, role]);

  /** 触发吸球失败故障场景（mock 模式） */
  const triggerIntakeFailureScenario = useCallback(
    (robot?: RobotId) => {
      if (isLanReadonlyRole(role)) return;
      const s = simRef.current;
      if (s.estop.latched) return;
      const targetId = robot ?? selectedRobot;
      const m = s.fleet.find((item) => item.robot === targetId) ?? s.fleet[0];
      if (!m) return;
      m.singleStopped = false;
      m.postEstopHold = false;
      m.intakeActive = true;
      m.intakeFault = 'intake_stalled_no_ball';
      m.taskId = `yolo-pickup-stall-${s.cmdCounter++}`;
      m.taskLabel = 'YOLO Pickup (Stalled)';
      m.speedMps = 0;
      setSelectedRobot(m.robot);
      pushAlert('conflict_warning', 'warning', `${m.name} intake stalled — cancel & switch task`, m.robot);
      refreshView();
    },
    [pushAlert, refreshView, role, selectedRobot],
  );

  /** 启动开演前低速巡边演示（mock 模式） */
  const triggerPerimeterCheckScenario = useCallback(() => {
    if (isLanReadonlyRole(role)) return;
    const s = simRef.current;
    if (s.estop.latched || perimeterLoop.length < 2) return;
    s.dispatches.clear();
    s.conflicts = [];
    for (const m of s.fleet) {
      m.singleStopped = false;
      m.postEstopHold = false;
      m.intakeActive = false;
      m.intakeFault = null;
      m.visionRoute = null;
    }
    s.perimeterActive = true;
    s.perimeterProgress = 0;
    setMockRunning(true);
    refreshView();
  }, [perimeterLoop.length, refreshView, role]);

  const toggleMockRunning = useCallback(() => {
    if (isLanReadonlyRole(role)) return;
    const s = simRef.current;
    if (s.estop.latched) return;
    if (!mockRunning) {
      for (const m of s.fleet) {
        if (!m.estopped && !m.singleStopped) m.postEstopHold = false;
      }
    }
    setMockRunning((v) => !v);
  }, [mockRunning, role]);

  const resetMockDemo = useCallback(() => {
    if (isLanReadonlyRole(role)) return;
    const s = simRef.current;
    if (s.estop.latched) return;
    s.tShowS = 12.0;
    s.fleet = initMockFleet(activeTeams, fieldMap.sizeM.widthM, fieldMap.sizeM.depthM, Date.now());
    s.conflicts = [];
    s.dispatches.clear();
    s.alerts = [];
    s.perimeterActive = false;
    s.perimeterProgress = 0;
    setMockRunning(true);
    refreshView();
  }, [activeTeams, fieldMap.sizeM.depthM, fieldMap.sizeM.widthM, refreshView, role]);

  const lan: RadarLanControls = useMemo(
    () => ({
      url: lanUrl,
      setUrl: setLanUrl,
      token: lanToken,
      setToken: setLanToken,
      enabled: lanEnabled,
      connect: () => setLanEnabled(true),
      disconnect: () => setLanEnabled(false),
      status: lanMonitor.status,
      error: lanMonitor.error,
      rttMs: lanMonitor.rttMs,
      terminalId,
      displayName,
    }),
    [displayName, lanEnabled, lanMonitor.error, lanMonitor.rttMs, lanMonitor.status, lanToken, lanUrl, terminalId],
  );

  const executeKeypadCommand = useCallback(
    (cmd: KeypadDispatchCommand): KeypadCommandAck => {
      const nowMs = Date.now();
      const errs = validateKeypadDispatchCommand(cmd);
      if (errs.length > 0) {
        const ack: KeypadCommandAck = {
          commandId: typeof cmd.commandId === 'string' ? cmd.commandId : `kp-err-${nowMs}`,
          accepted: false,
          rejectReason: errs[0],
          processedAtMs: nowMs,
        };
        setLastAck(ack);
        return ack;
      }
      switch (cmd.kind) {
        case 'global_estop': {
          // 物理按键板/WebHID 全场急停：无视单机选中，无视只读机位，立即急停全队
          triggerGlobalEstop(cmd.reason ?? `physical_${cmd.source}_global_estop`);
          const ack: KeypadCommandAck = {
            commandId: cmd.commandId,
            accepted: true,
            processedAtMs: nowMs,
          };
          setLastAck(ack);
          return ack;
        }
        case 'assign_priority':
          return assignPriority(cmd.conflictId, cmd.priorityRobot, cmd.source);
        case 'switch_task':
          return cancelIntakeAndSwitchTask(cmd.robot, cmd.nextTaskKind, cmd.source);
        case 'stop_single_robot':
          return stopSingleRobot(cmd.robot, cmd.source);
        case 'clear_single_stop':
          return clearSingleStop(cmd.robot, cmd.source);
      }
    },
    [assignPriority, cancelIntakeAndSwitchTask, clearSingleStop, stopSingleRobot, triggerGlobalEstop],
  );

  /** 同步权威动态巡边自检结果到雷达快照并即时下推 5900 lan-monitor */
  const syncPerimeterSummary = useCallback(
    (
      summary: PerimeterVerificationSummary,
      active: boolean,
      simulatedPoses?: ReadonlyMap<RobotId, { xM: number; yM: number; headingRad: number }>,
    ) => {
      const s = simRef.current;
      s.perimeterSummary = summary;
      s.externalPerimeterActive = active;
      s.externalPerimeterPoses = simulatedPoses && simulatedPoses.size > 0 ? simulatedPoses : null;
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
      refreshView();
      publishProgressToHub();
    },
    [perimeterLoop, publishProgressToHub, refreshView],
  );

  return {
    role,
    setRole,
    readonlyMode: isLanReadonlyRole(role),
    dataSource,
    setDataSource,
    mockRunning,
    toggleMockRunning,
    resetMockDemo,
    stageZones: activeZones,
    zoneErrors,
    perimeterLoop,
    perimeterPaths: perimeterResult.paths,
    perimeterError: perimeterResult.error,
    perimeterVerification: perimeterResult.verification,
    updateStageZones,
    updateSpeedPolicy,
    updatePerimeterClearance,
    resetDefaultZones,
    replaceStageZones,
    lan,
    snapshot: renderBundle.snapshot,
    routes: renderBundle.routes,
    selectedRobot,
    selectRobot: setSelectedRobot,
    lastAck,
    protocolIssueCount: protocolIssueCount + lanMonitor.protocolIssueCount,
    assignPriority,
    cancelIntakeAndSwitchTask,
    stopSingleRobot,
    clearSingleStop,
    executeKeypadCommand,
    triggerGlobalEstop,
    clearGlobalEstopConfirmed,
    triggerYoloConflictScenario,
    triggerIntakeFailureScenario,
    triggerPerimeterCheckScenario,
    syncPerimeterSummary,
  };
}
