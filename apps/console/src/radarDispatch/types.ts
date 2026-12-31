/**
 * radarDispatch/types —— 航空雷达调度公共类型、仿真参数常量、默认四区加载与基础构建器。
 *
 * 从 `useRadarDispatch.ts` 拆出，保持全部对外导出类型与常量 100% 不变。
 */
import type { MutableRefObject } from 'react';
import {
  STAGE_ZONE_SCHEMA_VERSION,
  getDefaultLanPermissions,
  type ConflictPrediction,
  type DispatchConflictState,
  type KeypadCommandAck,
  type KeypadDispatchCommand,
  type KeypadInputSource,
  type LadderLevel,
  type LanGlobalEstopState,
  type LanMonitorAlert,
  type LanMonitorSnapshot,
  type LanTerminalPresence,
  type MultiDsRobotStatus,
  type PerimeterVerificationSummary,
  type PoseSample,
  type RobotDispatchCommand,
  type RobotDispatchReport,
  type RobotId,
  type RobotYieldState,
  type RouteSource,
  type StagePoint2D,
  type StageZoneConfig,
  type StageZoneSpeedPolicy,
  type SwitchTaskKind,
  type VisionRerouteTrajectory,
} from '@roboatc/show-protocol';
import type { FieldMap, PerimeterVerificationReport, RobotShowPath, Show } from '@roboatc/field-model';
import type { RobotState } from '../useRobots';
import type { MultiDsCommand, MultiDsHubSnapshot } from '../useMultiDs';
import type { LanConnectionStatus } from '../useLanMonitor';
import {
  createDefaultStageZoneConfig,
  validateStageZoneConfigWithGeometry,
} from '../stageZoneGeometry';

export type DispatchViewRole = 'master' | 'director' | 'backstage';
export type DispatchDataSource = 'mock' | 'live';

export const ZONES_STORAGE_KEY = 'roboatc.stageZones.v1';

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

export interface MockRobotRuntime {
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

export interface RadarSimState {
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

export interface UseRadarDispatchOptions {
  fieldMap: FieldMap;
  activeTeams: RobotId[];
  liveRobots: RobotState[];
  dsMap: Map<RobotId, MultiDsRobotStatus>;
  multiDsConnected?: boolean;
  multiDsHubSnapshot?: MultiDsHubSnapshot | null;
  sendMultiDs?: (cmd: MultiDsCommand) => void;
  dispatchReportsRef?: MutableRefObject<Map<RobotId, RobotDispatchReport>>;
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
}

export type PushAlertFn = (
  code: LanMonitorAlert['code'],
  severity: LanMonitorAlert['severity'],
  message: string,
  robot?: RobotId,
) => void;

export function loadStoredZones(map: FieldMap): StageZoneConfig {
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

export function polylineLength(pts: readonly StagePoint2D[]): number {
  let len = 0;
  for (let i = 0; i + 1 < pts.length; i++) {
    len += Math.hypot(pts[i + 1]!.xM - pts[i]!.xM, pts[i + 1]!.yM - pts[i]!.yM);
  }
  return len;
}

export function makeNormalYieldState(robot: RobotId, taskId: string | null, nowMs: number): RobotYieldState {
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

export function makeEstopYieldState(robot: RobotId, taskId: string | null, nowMs: number): RobotYieldState {
  return {
    robot,
    mode: 'estop_latched',
    conflictId: null,
    waitingForRobot: null,
    autoResumeEligible: false,
    blockedByEstop: true,
    yieldSpeedFactor: 0,
    activeTaskId: taskId,
    updatedAtMs: nowMs,
  };
}

export function makePostEstopHoldYieldState(robot: RobotId, taskId: string | null, nowMs: number): RobotYieldState {
  return {
    robot,
    mode: 'normal',
    conflictId: null,
    waitingForRobot: null,
    autoResumeEligible: false,
    blockedByEstop: false,
    yieldSpeedFactor: 0,
    activeTaskId: taskId,
    updatedAtMs: nowMs,
  };
}

export function createDefaultTerminalPresences(nowMs: number): LanTerminalPresence[] {
  return [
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
}
