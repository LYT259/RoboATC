/**
 * useRadarDispatch —— 经典航空雷达实时调度状态与本地模拟/协议桥接 Hook（§10.24 / §10.26）。
 *
 * 直接对接 @roboatc/show-protocol 共享协议类型与校验守卫：
 *  - StageZoneConfig / PerimeterVerificationSummary / isPerimeterReadyToStart
 *  - VisionRerouteTrajectory / ConflictPrediction / validateConflictPrediction
 *  - KeypadDispatchCommand / DispatchConflictState / RobotYieldState / canAutoResumeAfterYield
 *  - LanTerminalRole / LanMonitorSnapshot / LanGlobalEstopTriggerMessage / getDefaultLanPermissions
 *
 * 安全不变量（严格在状态机与 UI 双层强制）：
 *  1. 未经按键板指定先行车时，冲突双车沿原路线渐进减速直至停稳等待，系统绝不自行改道或抢定先后；
 *  2. 指定先行车通过且冲突解除后，后行车经 canAutoResumeAfterYield() 校验通过后自动沿原路线续行；
 *  3. 后行车自动续行规则**仅适用于让行，绝不适用于全场急停或单机停止**；
 *  4. 任意终端（含导演组/后台只读机位）按下全场急停一律锁存全队，不受按键板当前选中单机影响，
 *     且二次按下急停键绝不无确认复位；仅主控经显式确认可解除急停且解除后不自动恢复运动。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  LAN_MONITOR_PROTOCOL_VERSION,
  STAGE_ZONE_SCHEMA_VERSION,
  VISION_REROUTE_SCHEMA_VERSION,
  canAutoResumeAfterYield,
  createStageZoneRules,
  formatConflictPairId,
  getDefaultLanPermissions,
  isLanGlobalEstopTrigger,
  isLanReadonlyRole,
  isPerimeterReadyToStart,
  validateConflictPrediction,
  validateDispatchConflictState,
  validateKeypadDispatchCommand,
  validateLanClientMessage,
  validateLanServerMessage,
  validateRobotYieldState,
  validateVisionRerouteTrajectory,
  type ConflictPrediction,
  type DispatchConflictState,
  type KeypadCommandAck,
  type KeypadDispatchCommand,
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
  type LanTerminalRole,
  type MultiDsRobotStatus,
  type PerimeterRobotCheckReport,
  type PerimeterVerificationSummary,
  type PoseSample,
  type RobotId,
  type RobotYieldState,
  type RouteSource,
  type StagePoint2D,
  type StageZoneConfig,
  type StageZoneKind,
  type StageZonePolygon,
  type StageZoneSpeedPolicy,
  type SwitchTaskKind,
  type VisionRerouteTrajectory,
  type VisionTrajectoryPoint,
} from '@roboatc/show-protocol';
import type { FieldMap, Show } from '@roboatc/field-model';
import type { RobotState } from './useRobots';
import {
  DRAFT_STAGE_SPEED_POLICY,
  classifyPointZone,
  computePerimeterPreviewLoop,
  createDefaultStageZoneConfig,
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

interface MockRobotRuntime {
  robot: RobotId;
  name: string;
  pose: PoseSample;
  speedMps: number;
  batteryVolts: number;
  baseWaypoints: StagePoint2D[];
  activeWaypoints: StagePoint2D[];
  /** 沿 activeWaypoints 的标量进度（段索引 + 小数） */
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

  /** 舞台四区配置与编辑操作 */
  stageZones: StageZoneConfig;
  zoneErrors: string[];
  perimeterLoop: StagePoint2D[];
  updateStageZones: (updater: (prev: StageZoneConfig) => StageZoneConfig) => void;
  updateSpeedPolicy: (patch: Partial<StageZoneSpeedPolicy>) => void;
  updatePerimeterClearance: (clearanceM: number) => void;
  resetDefaultZones: () => void;
  replaceStageZones: (next: StageZoneConfig) => void;

  /** 当前实时监看与雷达渲染快照（严格对齐 LanMonitorSnapshot） */
  snapshot: LanMonitorSnapshot;
  routes: RadarRouteOverlay[];
  selectedRobot: RobotId;
  selectRobot: (robot: RobotId) => void;
  lastAck: KeypadCommandAck | null;
  protocolIssueCount: number;

  /** 按键板交互（仅 master 允许执行） */
  assignPriority: (conflictId: string, priorityRobot: RobotId) => KeypadCommandAck;
  cancelIntakeAndSwitchTask: (robot: RobotId, nextTaskKind: SwitchTaskKind) => KeypadCommandAck;
  stopSingleRobot: (robot: RobotId) => KeypadCommandAck;
  clearSingleStop: (robot: RobotId) => KeypadCommandAck;

  /** 全场急停（任意角色可一键触发；解除仅 master 经显式确认） */
  triggerGlobalEstop: (reason?: string) => void;
  clearGlobalEstopConfirmed: () => boolean;

  /** 本地模拟场景触发（仅 master + mock） */
  triggerYoloConflictScenario: () => void;
  triggerIntakeFailureScenario: (robot?: RobotId) => void;
  triggerPerimeterCheckScenario: () => void;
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
        validateStageZoneConfigWithGeometry(parsed).length === 0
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
  const rx = Math.max(2.2, w / 2 - 1.45);
  const ry = Math.max(1.4, d / 2 - 1.35);
  // 正常自动编排：四车各自在互不冲突的独立编排通道运行（间距始终 > 1.8m，零误报）
  switch (robotIndex % 4) {
    case 0:
      // R01：左前半区（表演区 ↔ 互动区左侧）
      return [
        { xM: -rx * 0.92, yM: ry * 0.15 },
        { xM: -rx * 0.36, yM: ry * 0.15 },
        { xM: -rx * 0.36, yM: ry * 0.85 },
        { xM: -rx * 0.92, yM: ry * 0.85 },
        { xM: -rx * 0.92, yM: ry * 0.15 },
      ];
    case 1:
      // R02：右前半区（表演区 ↔ 互动区右侧）
      return [
        { xM: rx * 0.36, yM: ry * 0.15 },
        { xM: rx * 0.92, yM: ry * 0.15 },
        { xM: rx * 0.92, yM: ry * 0.85 },
        { xM: rx * 0.36, yM: ry * 0.85 },
        { xM: rx * 0.36, yM: ry * 0.15 },
      ];
    case 2:
      // R03：右后表演区
      return [
        { xM: rx * 0.28, yM: -ry * 0.82 },
        { xM: rx * 0.86, yM: -ry * 0.82 },
        { xM: rx * 0.86, yM: -ry * 0.32 },
        { xM: rx * 0.28, yM: -ry * 0.32 },
        { xM: rx * 0.28, yM: -ry * 0.82 },
      ];
    default:
      // R04：左后表演区
      return [
        { xM: -rx * 0.86, yM: -ry * 0.82 },
        { xM: -rx * 0.28, yM: -ry * 0.82 },
        { xM: -rx * 0.28, yM: -ry * 0.32 },
        { xM: -rx * 0.86, yM: -ry * 0.32 },
        { xM: -rx * 0.86, yM: -ry * 0.82 },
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

function predictPairConflict(
  a: MockRobotRuntime,
  b: MockRobotRuntime,
  tShowUs: number,
  nowMs: number,
): ConflictPrediction | null {
  if (a.estopped || b.estopped || a.singleStopped || b.singleStopped) return null;
  // 仅当至少一方处于视觉改线（或非常接近）时预测交叉冲突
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

export function useRadarDispatch({
  fieldMap,
  activeTeams,
  liveRobots,
  dsMap,
  activeShow,
  ladderLevel,
  dryTestLocked,
  onExternalGlobalEstop,
}: {
  fieldMap: FieldMap;
  activeTeams: RobotId[];
  liveRobots: RobotState[];
  dsMap: Map<RobotId, MultiDsRobotStatus>;
  activeShow: Show;
  ladderLevel: LadderLevel;
  dryTestLocked: boolean;
  onExternalGlobalEstop: () => void;
}): RadarDispatchApi {
  const [role, setRole] = useState<DispatchViewRole>('master');
  const [dataSource, setDataSource] = useState<DispatchDataSource>('mock');
  const [mockRunning, setMockRunning] = useState<boolean>(true);
  const [stageZones, setStageZones] = useState<StageZoneConfig>(() => loadStoredZones(fieldMap));
  const [selectedRobot, setSelectedRobot] = useState<RobotId>(activeTeams[0] ?? 9001);
  const [lastAck, setLastAck] = useState<KeypadCommandAck | null>(null);
  const [protocolIssueCount, setProtocolIssueCount] = useState<number>(0);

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

  const zoneErrors = useMemo(() => validateStageZoneConfigWithGeometry(stageZones), [stageZones]);
  const perimeterLoop = useMemo(
    () => computePerimeterPreviewLoop(stageZones, fieldMap.sizeM.widthM, fieldMap.sizeM.depthM),
    [stageZones, fieldMap.sizeM.widthM, fieldMap.sizeM.depthM],
  );

  // 可变仿真状态存 ref（按 tick 产出不可变快照给 React 渲染）
  const simRef = useRef<{
    seq: number;
    tShowS: number;
    fleet: MockRobotRuntime[];
    conflicts: ConflictPrediction[];
    dispatches: Map<string, DispatchConflictState>;
    estop: LanGlobalEstopState;
    alerts: LanMonitorAlert[];
    perimeterSummary: PerimeterVerificationSummary;
    perimeterActive: boolean;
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
    alerts: [],
    perimeterSummary: {
      showId: activeShow.id || 'stage-demo',
      phase: 'idle',
      allPassed: false,
      reports: [],
      updatedAtMs: Date.now(),
    },
    perimeterActive: false,
    perimeterProgress: 0,
    cmdCounter: 1,
    visionRev: 1,
  });

  // 确保 selectedRobot 始终落在当前机队内
  useEffect(() => {
    const fleetIds = simRef.current.fleet.map((r) => r.robot);
    if (!fleetIds.includes(selectedRobot) && fleetIds[0] !== undefined) {
      setSelectedRobot(fleetIds[0]);
    }
  }, [selectedRobot]);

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

  const buildSnapshot = useCallback((): { snapshot: LanMonitorSnapshot; routes: RadarRouteOverlay[] } => {
    const s = simRef.current;
    const nowMs = Date.now();
    const useLive = dataSource === 'live' && liveRobots.some((r) => r.live);

    const robotsSummary: LanRobotSummary[] = useLive
      ? liveRobots.map((r) => {
          const ds = dsMap.get(r.robot);
          const pose = r.pose;
          const zone = pose ? classifyPointZone({ xM: pose.xM, yM: pose.yM }, stageZones) : null;
          const mockTwin = s.fleet.find((m) => m.robot === r.robot);
          const estopped = s.estop.latched || ds?.state === 'estopped';
          const yieldState: RobotYieldState = estopped
            ? {
                robot: r.robot,
                mode: 'estop_latched',
                conflictId: null,
                waitingForRobot: null,
                autoResumeEligible: false,
                blockedByEstop: true,
                yieldSpeedFactor: 0,
                activeTaskId: mockTwin?.taskId ?? null,
                updatedAtMs: nowMs,
              }
            : (mockTwin?.yieldState ?? makeNormalYieldState(r.robot, null, nowMs));
          return {
            robot: r.robot,
            name: `R${String(r.robot % 100).padStart(2, '0')}`,
            dsState: estopped ? 'estopped' : (ds?.state ?? 'disabled'),
            dsLinked: ds?.linked ?? false,
            ntConnected: r.live,
            batteryVolts: ds?.batteryVolts ?? 12.4,
            pose,
            health: r.health,
            currentZoneKind: zone?.kind ?? null,
            currentTaskId: mockTwin?.taskId ?? 'live-show',
            currentTaskLabel: mockTwin?.taskLabel ?? 'Show Path',
            taskProgress: 0,
            singleStopped: mockTwin?.singleStopped ?? false,
            yieldState,
            activeFault: r.health?.fault ?? mockTwin?.intakeFault ?? null,
          };
        })
      : s.fleet.map((m) => {
          const zone = classifyPointZone({ xM: m.pose.xM, yM: m.pose.yM }, stageZones);
          const totalLen = Math.max(0.1, polylineLength(m.activeWaypoints));
          const progress = Math.min(1, (m.routeProgress % totalLen) / totalLen);
          return {
            robot: m.robot,
            name: m.name,
            dsState: m.estopped ? 'estopped' : m.singleStopped || m.postEstopHold ? 'disabled' : 'enabled',
            dsLinked: true,
            ntConnected: true,
            batteryVolts: Number(m.batteryVolts.toFixed(2)),
            pose: m.pose,
            health: {
              dsLinked: true,
              enabled: !m.estopped && !m.singleStopped && !m.postEstopHold,
              estopped: m.estopped,
              clockLinked: true,
              showState: m.estopped
                ? 'stopped'
                : m.yieldState.mode === 'yielding_stopped' || m.singleStopped || m.postEstopHold
                  ? 'held'
                  : mockRunning
                    ? 'running'
                    : 'armed',
              codeVersion: '2026-stage-sim',
              fault: m.intakeFault,
            },
            currentZoneKind: zone?.kind ?? null,
            currentTaskId: m.taskId,
            currentTaskLabel: m.taskLabel,
            taskProgress: Number(progress.toFixed(2)),
            singleStopped: m.singleStopped,
            yieldState: m.yieldState,
            activeFault: m.intakeFault,
          };
        });

    const terminals: LanTerminalPresence[] = [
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
        connected: true,
        lastHeartbeatAtMs: nowMs - 110,
        rttMs: 1.2,
        permissions: getDefaultLanPermissions('director', false),
      },
      {
        terminalId: 'station-backstage-01',
        displayName: 'Backstage Wing',
        role: 'backstage',
        connected: true,
        lastHeartbeatAtMs: nowMs - 140,
        rttMs: 1.6,
        permissions: getDefaultLanPermissions('backstage', false),
      },
    ];

    const phase: LanShowPhase = s.estop.latched
      ? 'estopped'
      : s.perimeterActive
        ? 'perimeter_check'
        : mockRunning
          ? 'running'
          : 'held';

    const durS = MOCK_DISPATCH_PARAMS.showDurationS;
    const progress: LanShowProgress = {
      showId: activeShow.id || 'stage-demo',
      showName: 'Stage ATC Show',
      phase,
      segmentIndex: Math.min(3, Math.floor((s.tShowS / durS) * 4)),
      segmentCount: 4,
      segmentName: s.perimeterActive
        ? 'Perimeter Check'
        : s.conflicts.length > 0
          ? 'Vision Pickup / Dispatch'
          : 'Main Choreography',
      tShowUs: Math.round(s.tShowS * 1e6),
      durationShowUs: durS * 1e6,
      progressRatio: Math.max(0, Math.min(1, s.tShowS / durS)),
      speedScale: s.estop.latched ? 0 : mockRunning ? 1 : 0,
      ladderLevel,
      dryTestLocked,
      updatedAtMs: nowMs,
    };

    const activeDispatches = [...s.dispatches.values()];
    const snapshot: LanMonitorSnapshot = {
      protocolVersion: LAN_MONITOR_PROTOCOL_VERSION,
      seq: s.seq,
      masterTerminalId: 'station-master-01',
      sentAtMs: nowMs,
      progress,
      estop: s.estop,
      robots: robotsSummary,
      terminals,
      alerts: s.alerts,
      stageZones: validateStageZoneConfigWithGeometry(stageZones).length === 0 ? stageZones : null,
      activeConflicts: s.conflicts,
      activeDispatches,
      perimeterSummary: s.perimeterSummary,
    };

    // 在客户端侧做一次协议守卫自检，确保持续产出严格符合 @roboatc/show-protocol 的快照
    let issues = 0;
    const srvErrs = validateLanServerMessage({ type: 'lan.snapshot', snapshot });
    issues += srvErrs.length;
    for (const r of robotsSummary) {
      if (r.yieldState) issues += validateRobotYieldState(r.yieldState).length;
    }
    if (issues > 0) setProtocolIssueCount((c) => c + issues);

    const routes: RadarRouteOverlay[] = useLive
      ? activeShow.paths.map((p) => ({
          robot: p.robot,
          source: 'planned_show',
          points: p.waypoints.map((wp) => ({ xM: wp.xM, yM: wp.yM })),
          visionRoute: null,
        }))
      : s.fleet.map((m) => ({
          robot: m.robot,
          source: m.routeSource,
          points: m.activeWaypoints,
          visionRoute: m.visionRoute,
        }));

    return { snapshot, routes };
  }, [activeShow, dataSource, dsMap, dryTestLocked, ladderLevel, liveRobots, mockRunning, stageZones]);

  const [renderBundle, setRenderBundle] = useState<{
    snapshot: LanMonitorSnapshot;
    routes: RadarRouteOverlay[];
  }>(() => buildSnapshot());

  const refreshView = useCallback(() => {
    simRef.current.seq += 1;
    setRenderBundle(buildSnapshot());
  }, [buildSnapshot]);

  // 舞台四区或角色/数据源变化时立即刷新一次快照
  useEffect(() => {
    setRenderBundle(buildSnapshot());
  }, [buildSnapshot]);

  // 本地模拟推进循环（尊重停机、冲突减速/双停、先行放行、冲突解除自动续行、互动区限速）
  useEffect(() => {
    if (dataSource !== 'mock') return;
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

      // 1) 开演前低速巡边演示模式
      if (s.perimeterActive && perimeterLoop.length >= 2) {
        const totalPerimeterM = Math.max(0.5, polylineLength(perimeterLoop));
        const perimeterSpeed = stageZones.speedPolicy.perimeterMaxSpeedMps;
        s.perimeterProgress += dtS * perimeterSpeed;
        const done = s.perimeterProgress >= totalPerimeterM;
        const reports: PerimeterRobotCheckReport[] = s.fleet.map((m, idx) => {
          const offsetDist = Math.max(0, s.perimeterProgress - idx * 1.1);
          const pt = samplePolylineAtDist(perimeterLoop, offsetDist, false);
          m.pose = { tShowUs, xM: pt.xM, yM: pt.yM, headingRad: pt.headingRad };
          m.speedMps = done ? 0 : perimeterSpeed;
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
              minSafetyClearanceM: stageZones.perimeterClearanceM,
              minRobotClearanceM: 1.1,
              zoneViolations: 0,
            },
            warnings: [],
            failureReasons: [],
            updatedAtMs: nowMs,
          };
        });
        const summary: PerimeterVerificationSummary = {
          showId: activeShow.id || 'stage-demo',
          phase: done ? 'passed' : 'running_loop',
          allPassed: done,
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
          const pred = predictPairConflict(s.fleet[i]!, s.fleet[j]!, tShowUs, nowMs);
          if (pred) {
            if (validateConflictPrediction(pred).length === 0) predicted.push(pred);
          }
        }
      }
      predicted.sort((a, b) => a.etaS - b.etaS);

      // 保留已被指定先行车但尚未完全通过冲突区的调度记录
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
          // 尚未指定先行车：绝不自行填充 priorityRobot，按距离逐步从 warning → decelerating_both → waiting_both_stopped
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

      // 3) 处理已指定先行车的冲突是否已解除 → 仅在非急停/非单停时让后行车自动沿原路线续行
      for (const [cid, st] of [...s.dispatches.entries()]) {
        if (st.abortedByEstop) continue;
        if (st.phase === 'priority_assigned' && st.priorityRobot !== null && st.yieldingRobot !== null) {
          const pri = s.fleet.find((m) => m.robot === st.priorityRobot);
          const yld = s.fleet.find((m) => m.robot === st.yieldingRobot);
          const pred = predById.get(cid);
          const pairDist =
            pri && yld ? Math.hypot(pri.pose.xM - yld.pose.xM, pri.pose.yM - yld.pose.yM) : 99;
          // 先行车已经驶离交汇区且两者距离安全，或不再预测冲突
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

      // 4) 更新每台机器人的速度因子、让行态与位置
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

        // 查找涉及当前机器人的冲突状态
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
            // 无按键板指定先行车：双车逐渐减速直至在冲突点前停稳等待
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

        // 结合当前所在舞台分区限速（互动区限速、安全区绝对禁止）
        const curZone = classifyPointZone({ xM: m.pose.xM, yM: m.pose.yM }, stageZones);
        let zoneLimit: number = MOCK_DISPATCH_PARAMS.nominalSpeedMps;
        if (curZone?.kind === 'interaction') {
          zoneLimit = Math.min(zoneLimit, stageZones.speedPolicy.interactionMaxSpeedMps);
        } else if (curZone?.kind === 'entry-exit' && stageZones.speedPolicy.entryExitMaxSpeedMps !== null) {
          zoneLimit = Math.min(zoneLimit, stageZones.speedPolicy.entryExitMaxSpeedMps);
        } else if (curZone?.kind === 'safety') {
          zoneLimit = 0;
        }

        // 吸球故障阻塞时停在原地等待操作员取消吸球换任务
        const targetSpeed = m.intakeFault ? 0 : zoneLimit * speedFactor;
        m.speedMps = Number(targetSpeed.toFixed(2));
        if (targetSpeed > 0.01) {
          m.routeProgress += dtS * targetSpeed;
          const totalLen = Math.max(0.1, polylineLength(m.activeWaypoints));
          // 视觉改线或切换任务走完后回到编排循环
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
  }, [activeShow.id, buildSnapshot, dataSource, mockRunning, perimeterLoop, pushAlert, stageZones]);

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

  /** 按键板：指定冲突先行车（严禁在只读终端或急停锁存下执行） */
  const assignPriority = useCallback(
    (conflictId: string, priorityRobot: RobotId): KeypadCommandAck => {
      const s = simRef.current;
      const nowMs = Date.now();
      const commandId = `kp-pri-${s.cmdCounter++}`;
      if (isLanReadonlyRole(role)) return rejectReadonly(commandId);

      const st = s.dispatches.get(conflictId);
      const yieldingRobot = st
        ? st.robots[0] === priorityRobot
          ? st.robots[1]
          : st.robots[0]
        : undefined;

      const cmd: KeypadDispatchCommand = {
        kind: 'assign_priority',
        commandId,
        conflictId,
        priorityRobot,
        yieldingRobot,
        source: 'soft_keypad',
        issuedAtMs: nowMs,
        operatorTerminalId: 'station-master-01',
      };
      const errs = validateKeypadDispatchCommand(cmd);
      if (errs.length > 0 || !st || s.estop.latched) {
        const ack: KeypadCommandAck = {
          commandId,
          accepted: false,
          rejectReason: s.estop.latched ? 'global_estop_latched' : (errs[0] ?? 'conflict_not_found'),
          processedAtMs: nowMs,
        };
        setLastAck(ack);
        return ack;
      }

      st.priorityRobot = priorityRobot;
      st.yieldingRobot = st.robots[0] === priorityRobot ? st.robots[1] : st.robots[0];
      st.phase = 'priority_assigned';
      st.decidedByCommandId = commandId;
      st.updatedAtMs = nowMs;

      const priBot = s.fleet.find((m) => m.robot === priorityRobot);
      const yldBot = s.fleet.find((m) => m.robot === st.yieldingRobot);
      if (priBot && !priBot.estopped && !priBot.singleStopped) {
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
      if (yldBot && !yldBot.estopped && !yldBot.singleStopped) {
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
    [refreshView, rejectReadonly, role],
  );

  /** 按键板：取消吸球并切换到其他任务 */
  const cancelIntakeAndSwitchTask = useCallback(
    (robot: RobotId, nextTaskKind: SwitchTaskKind): KeypadCommandAck => {
      const s = simRef.current;
      const nowMs = Date.now();
      const commandId = `kp-sw-${s.cmdCounter++}`;
      if (isLanReadonlyRole(role)) return rejectReadonly(commandId);

      const m = s.fleet.find((item) => item.robot === robot);
      const nextTaskId = `${nextTaskKind}-${s.cmdCounter}`;
      const cmd: KeypadDispatchCommand = {
        kind: 'switch_task',
        commandId,
        robot,
        cancelTaskId: m?.taskId,
        stopIntake: true,
        nextTaskId,
        nextTaskKind,
        reason: 'operator_cancel_intake',
        source: 'soft_keypad',
        issuedAtMs: nowMs,
        operatorTerminalId: 'station-master-01',
      };
      const errs = validateKeypadDispatchCommand(cmd);
      if (errs.length > 0 || !m || s.estop.latched || m.estopped || m.singleStopped) {
        const ack: KeypadCommandAck = {
          commandId,
          accepted: false,
          rejectReason: s.estop.latched ? 'global_estop_latched' : (errs[0] ?? 'robot_unavailable'),
          processedAtMs: nowMs,
        };
        setLastAck(ack);
        return ack;
      }

      // 立即关闭吸球机构与清除故障，取消视觉改线并切到目标任务路径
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
        const entryZone = stageZones.zones.find((z) => z.kind === 'entry-exit');
        const targetPt = entryZone?.polygon[0]
          ? {
              xM: entryZone.polygon.reduce((a, p) => a + p.xM, 0) / entryZone.polygon.length,
              yM: entryZone.polygon.reduce((a, p) => a + p.yM, 0) / entryZone.polygon.length,
            }
          : { xM: -fieldMap.sizeM.widthM * 0.3, yM: -fieldMap.sizeM.depthM * 0.3 };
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

      // 清理因该车旧视觉改线触发的冲突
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
    [fieldMap.sizeM.depthM, fieldMap.sizeM.widthM, refreshView, rejectReadonly, role, stageZones.zones],
  );

  /** 按键板：可选单机停止（与全场急停分键隔离，不触发让行自动续行） */
  const stopSingleRobot = useCallback(
    (robot: RobotId): KeypadCommandAck => {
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
        source: 'soft_keypad',
        issuedAtMs: nowMs,
        operatorTerminalId: 'station-master-01',
      };
      const errs = validateKeypadDispatchCommand(cmd);
      const m = s.fleet.find((item) => item.robot === robot);
      if (errs.length > 0 || !m) {
        const ack: KeypadCommandAck = {
          commandId,
          accepted: false,
          rejectReason: errs[0] ?? 'robot_not_found',
          processedAtMs: nowMs,
        };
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
    [pushAlert, refreshView, rejectReadonly, role],
  );

  /** 按键板：显式确认解除单机停止（绝不解除全局急停） */
  const clearSingleStop = useCallback(
    (robot: RobotId): KeypadCommandAck => {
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
        source: 'soft_keypad',
        issuedAtMs: nowMs,
        operatorTerminalId: 'station-master-01',
      };
      const errs = validateKeypadDispatchCommand(cmd);
      const m = s.fleet.find((item) => item.robot === robot);
      if (errs.length > 0 || !m || s.estop.latched) {
        const ack: KeypadCommandAck = {
          commandId,
          accepted: false,
          rejectReason: s.estop.latched ? 'global_estop_latched' : (errs[0] ?? 'robot_not_found'),
          processedAtMs: nowMs,
        };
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
    [refreshView, rejectReadonly, role],
  );

  /**
   * 独立全场急停（§10.26）：
   *  - 主控 / 导演组 / 后台任意角色均可一键触发，绝不受单机选中影响；
   *  - 二次点击只增计数、重申锁存，绝不无确认复位；
   *  - 急停中止全部活跃冲突并永久关闭 autoResumeEligible；
   *  - 同步联动外层 multiDs.estopAll()。
   */
  const triggerGlobalEstop = useCallback(
    (reason = 'operator_global_estop') => {
      const s = simRef.current;
      const nowMs = Date.now();
      const requestId = `estop-${s.cmdCounter++}`;
      const terminalId =
        role === 'master'
          ? 'station-master-01'
          : role === 'director'
            ? 'station-director-01'
            : 'station-backstage-01';
      const displayName =
        role === 'master' ? 'ATC Master' : role === 'director' ? 'Director Desk' : 'Backstage Wing';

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

      s.estop = {
        latched: true,
        latchedTeams: s.fleet.map((m) => m.robot),
        latchedAtMs: s.estop.latchedAtMs ?? nowMs,
        lastTriggeredBy: audit,
        triggerCount: s.estop.triggerCount + 1,
        autoResumeAllowed: false,
      };
      s.perimeterActive = false;

      // 锁存全队每一台机器人，严禁忽略任何车辆，严禁保留自动续行资格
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

      // 全部活跃冲突强制转为 estop_aborted（禁止自动续行）
      for (const st of s.dispatches.values()) {
        st.phase = 'estop_aborted';
        st.abortedByEstop = true;
        st.conflictCleared = false;
        st.updatedAtMs = nowMs;
      }

      pushAlert('global_estop_latched', 'critical', `GLOBAL E-STOP latched by ${displayName} (${role})`);
      onExternalGlobalEstop();
      refreshView();
    },
    [onExternalGlobalEstop, pushAlert, refreshView, role, selectedRobot],
  );

  /** 仅主控经显式确认可解除全场急停；解除后机器人保持 postEstopHold 静止态，绝不自动续行 */
  const clearGlobalEstopConfirmed = useCallback((): boolean => {
    if (isLanReadonlyRole(role)) return false;
    const s = simRef.current;
    if (!s.estop.latched) return true;
    const nowMs = Date.now();
    const clearMsg = {
      type: 'lan.estop.clear' as const,
      requestId: `estop-clr-${s.cmdCounter++}`,
      sourceTerminalId: 'station-master-01',
      sourceRole: 'master' as const,
      confirmed: true as const,
      issuedAtMs: nowMs,
    };
    if (validateLanClientMessage(clearMsg).length > 0) {
      setProtocolIssueCount((c) => c + 1);
      return false;
    }

    s.estop = {
      latched: false,
      latchedTeams: [],
      latchedAtMs: null,
      lastTriggeredBy: s.estop.lastTriggeredBy,
      triggerCount: s.estop.triggerCount,
      autoResumeAllowed: false,
    };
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
    setMockRunning(false);
    refreshView();
    return true;
  }, [refreshView, role]);

  /** 触发可复现的 YOLO 捡球改线冲突场景（R01 视觉改线与 R02 编排路径交汇） */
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

    // 让 R01 从左前改线横穿中央去捡右前方 YOLO 目标球，与 R02 在舞台中央偏前 (0, 0.9) 单一交汇
    // （R03 / R04 留在后半表演区通道，确保产生清晰单一的 R01×R02 冲突预警）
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

    // 立即计算首帧冲突预测，让雷达图与按键板立刻高亮 ETA 倒计时
    const pred = predictPairConflict(a, b, tShowUs, nowMs);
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

  /** 触发吸球失败故障场景（供操作员测试“取消吸球并切换任务”） */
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

  /** 启动开演前低速巡边演示（沿安全区内边界在可通行侧绕场一周） */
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
    // 从急停复位后的 postEstopHold 显式重新启动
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

  return {
    role,
    setRole,
    readonlyMode: isLanReadonlyRole(role),
    dataSource,
    setDataSource,
    mockRunning,
    toggleMockRunning,
    resetMockDemo,
    stageZones,
    zoneErrors,
    perimeterLoop,
    updateStageZones,
    updateSpeedPolicy,
    updatePerimeterClearance,
    resetDefaultZones,
    replaceStageZones,
    snapshot: renderBundle.snapshot,
    routes: renderBundle.routes,
    selectedRobot,
    selectRobot: setSelectedRobot,
    lastAck,
    protocolIssueCount,
    assignPriority,
    cancelIntakeAndSwitchTask,
    stopSingleRobot,
    clearSingleStop,
    triggerGlobalEstop,
    clearGlobalEstopConfirmed,
    triggerYoloConflictScenario,
    triggerIntakeFailureScenario,
    triggerPerimeterCheckScenario,
  };
}
