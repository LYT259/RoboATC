/**
 * 局域网多机位中枢协议与状态类型（§10.10 / §10.26 / ADR-0014）。
 *
 * 契约对齐说明：
 *  - 5900 局域网多机位通道的线协议与共用类型直接复用 `@roboatc/show-protocol` 的 `lan-monitor.ts`
 *    （`lan.hello` / `lan.welcome` / `lan.heartbeat` / `lan.heartbeat.ack` / `lan.snapshot` /
 *    `lan.snapshot.request` / `lan.estop.trigger` / `lan.estop.ack` / `lan.estop.clear`（`confirmed: true`）/
 *    `lan.alert` / `lan.error`、`standby` 角色与 `entry-exit` 分区）；
 *  - 本机 `127.0.0.1:5899` 控制通道继续 100% 向后兼容现有 `MultiDsControl` / `MultiDsStatusMsg`
 *    （`apps/console/src/useMultiDs.ts` 与 `probe:ds`）。
 */
import {
  LAN_ALERT_CODES,
  LAN_ALERT_SEVERITIES,
  LAN_AUTH_STATES,
  LAN_HEARTBEAT_INTERVAL_MS,
  LAN_HEARTBEAT_TIMEOUT_MS,
  LAN_MONITOR_DEFAULT_PORT,
  LAN_MONITOR_PROTOCOL_VERSION,
  LAN_SHOW_PHASES,
  LAN_TERMINAL_ROLES,
  STAGE_ZONE_KINDS,
  getDefaultLanPermissions,
  isLanGlobalEstopTrigger,
  isLanReadonlyRole,
  isLanTerminalRole,
  isStageZoneKind,
  normalizeStageZoneKind,
  validateLanClientMessage,
  validateLanServerMessage,
  type ConflictPrediction,
  type DispatchConflictState,
  type LadderLevel,
  type LanAlertCode,
  type LanAlertSeverity,
  type LanAuthState,
  type LanClientMessage,
  type LanGlobalEstopAudit,
  type LanGlobalEstopState,
  type LanGlobalEstopTriggerMessage,
  type LanMonitorAlert,
  type LanMonitorSnapshot,
  type LanRobotSummary,
  type LanServerMessage,
  type LanShowPhase,
  type LanShowProgress,
  type LanTerminalIdentity,
  type LanTerminalPermissions,
  type LanTerminalPresence,
  type LanTerminalRole,
  type MultiDsControl,
  type MultiDsRobotStatus,
  type PerimeterVerificationSummary,
  type PoseSample,
  type RobotHealth,
  type RobotId,
  type RobotYieldState,
  type StageZoneConfig,
  type StageZoneKind,
} from '@roboatc/show-protocol';
import type { DsControlState } from './backend.ts';

export {
  LAN_ALERT_CODES,
  LAN_ALERT_SEVERITIES,
  LAN_AUTH_STATES,
  LAN_HEARTBEAT_INTERVAL_MS,
  LAN_HEARTBEAT_TIMEOUT_MS,
  LAN_MONITOR_DEFAULT_PORT,
  LAN_MONITOR_PROTOCOL_VERSION,
  LAN_SHOW_PHASES,
  LAN_TERMINAL_ROLES,
  STAGE_ZONE_KINDS,
  getDefaultLanPermissions,
  isLanGlobalEstopTrigger,
  isLanReadonlyRole,
  isLanTerminalRole,
  isStageZoneKind,
  normalizeStageZoneKind,
  validateLanClientMessage,
  validateLanServerMessage,
};

export type {
  LanAlertCode,
  LanAlertSeverity,
  LanAuthState,
  LanClientMessage,
  LanGlobalEstopAudit,
  LanGlobalEstopState,
  LanGlobalEstopTriggerMessage,
  LanMonitorAlert,
  LanMonitorSnapshot,
  LanRobotSummary,
  LanServerMessage,
  LanShowPhase,
  LanShowProgress,
  LanTerminalIdentity,
  LanTerminalPermissions,
  LanTerminalPresence,
  LanTerminalRole,
  StageZoneKind,
};

/** 局域网多机位默认端口（对齐 show-protocol `LAN_MONITOR_DEFAULT_PORT = 5900`） */
export const MULTI_DS_LAN_PORT = LAN_MONITOR_DEFAULT_PORT;

/** 终端角色（直接复用 show-protocol `LAN_TERMINAL_ROLES`，含 `standby`） */
export const TERMINAL_ROLES = LAN_TERMINAL_ROLES;
export type TerminalRole = LanTerminalRole;
export type ReadonlyStationRole = Exclude<LanTerminalRole, 'master'>;

export const isTerminalRole = isLanTerminalRole;

export function isReadonlyRole(role: TerminalRole): role is ReadonlyStationRole {
  return isLanReadonlyRole(role);
}

/** 终端权限快照（直接复用 show-protocol `LanTerminalPermissions`） */
export type TerminalPermissions = LanTerminalPermissions;

/** 演出阶段（直接复用 show-protocol `LanShowPhase`） */
export type ShowPhase = LanShowPhase;

/** 告警级别（直接复用 show-protocol `LanAlertSeverity`） */
export type AlertSeverity = LanAlertSeverity;

/** 机器人当前任务状态（本机中枢投影） */
export type RobotTaskStatus =
  | 'idle'
  | 'running'
  | 'paused'
  | 'waiting_yield'
  | 'completed'
  | 'stopped'
  | 'fault';

/** 中枢聚合的单机实时状态（面向本机 5899 控制通道与内部快照；5900 通道映射为 `LanRobotSummary`） */
export interface HubRobotState {
  team: RobotId;
  state: DsControlState;
  linked: boolean;
  batteryVolts: number;
  lastStatusAgeMs: number | null;
  /** 可选单机停止状态（与全场急停 estop 严格隔离） */
  singleStopped: boolean;
  singleStopReason: string | null;
  singleStoppedAtMs: number | null;
  singleStoppedBy: string | null;
  /** 由主控同步的演出/任务信息（只读投影） */
  showState: 'idle' | 'armed' | 'running' | 'held' | 'stopped' | 'unknown';
  currentTaskId: string | null;
  currentTask: string | null;
  taskStatus: RobotTaskStatus;
  /** 0..1 */
  taskProgress: number;
  /** 舞台四区类别（对齐 show-protocol `StageZoneKind | null`，使用 `entry-exit`） */
  zone: StageZoneKind | null;
  ntConnected: boolean;
  pose: PoseSample | null;
  health: RobotHealth | null;
  yieldState: RobotYieldState | null;
  fault: string | null;
}

/** 全场演出与任务总进度（单主控权威发布，多机位只读订阅） */
export interface ShowProgressState {
  showId: string | null;
  showName: string | null;
  phase: ShowPhase;
  segmentIndex: number;
  segmentCount: number;
  segmentName: string | null;
  showTimeSec: number;
  durationSec: number | null;
  /** 0..1 */
  overallProgress: number;
  speedScale: number;
  ladderLevel: LadderLevel;
  dryTestLocked: boolean;
  updatedAtMs: number | null;
}

/** 主控上报的演出总进度增量 */
export interface ShowProgressUpdate {
  showId?: string | null;
  showName?: string | null;
  phase?: Exclude<ShowPhase, 'estopped'>;
  segmentIndex?: number;
  segmentCount?: number;
  segmentName?: string | null;
  showTimeSec?: number;
  durationSec?: number | null;
  overallProgress?: number;
  speedScale?: number;
  ladderLevel?: LadderLevel;
  dryTestLocked?: boolean;
  stageZones?: StageZoneConfig | null;
  activeConflicts?: ConflictPrediction[];
  activeDispatches?: DispatchConflictState[];
  perimeterSummary?: PerimeterVerificationSummary | null;
}

/** 主控上报的单机任务进度增量 */
export interface RobotTaskUpdate {
  team: RobotId;
  showState?: 'idle' | 'armed' | 'running' | 'held' | 'stopped' | 'unknown';
  currentTaskId?: string | null;
  currentTask?: string | null;
  taskStatus?: RobotTaskStatus;
  taskProgress?: number;
  /** 舞台四区类别（支持 `entry-exit`，运行时兼容归一化 `staging` → `entry-exit`） */
  zone?: StageZoneKind | null;
  ntConnected?: boolean;
  pose?: PoseSample | null;
  health?: RobotHealth | null;
  yieldState?: RobotYieldState | null;
  fault?: string | null;
}

export type HubAlertCode =
  | 'GLOBAL_ESTOP_ACTIVE'
  | 'SINGLE_ROBOT_STOPPED'
  | 'MASTER_DISCONNECTED'
  | 'MASTER_HEARTBEAT_TIMEOUT'
  | 'TERMINAL_DISCONNECTED'
  | 'TERMINAL_RECONNECTED'
  | 'ROBOT_LINK_LOST'
  | 'ROBOT_BATTERY_LOW'
  | 'NETWORK_JITTER_FAIL_CLOSED'
  | 'PAIRING_REJECTED'
  | 'UNAUTHORIZED_COMMAND'
  | 'DUPLICATE_MASTER_REJECTED'
  | 'UNKNOWN_TEAM_REJECTED'
  | 'CUSTOM';

export interface HubAlert {
  id: string;
  code: HubAlertCode;
  lanCode: LanAlertCode;
  severity: AlertSeverity;
  message: string;
  team?: RobotId;
  terminalId?: string;
  role?: TerminalRole;
  createdAtMs: number;
  updatedAtMs: number;
  active: boolean;
  source: 'hub' | 'master';
}

export interface PublishAlertInput {
  id?: string;
  severity: AlertSeverity;
  message: string;
  team?: RobotId;
  lanCode?: LanAlertCode;
}

/** 已接入终端名录条目（本机视图；5900 通道映射为 `LanTerminalPresence`） */
export interface TerminalSummary {
  terminalId: string;
  role: TerminalRole;
  label: string;
  channel: 'local' | 'lan';
  remoteAddress: string;
  connectedAtMs: number;
  lastHeartbeatMs: number;
  lastHeartbeatAtMs: number;
  rttMs: number | null;
  permissions: TerminalPermissions;
}

/** 全场急停审计记录（并发/重复急停全部留痕） */
export interface EstopAuditEntry {
  seq: number;
  requestId: string;
  atMs: number;
  triggeredAtMs: number;
  terminalId: string;
  role: TerminalRole;
  label: string;
  reason: string | null;
}

/** 安全状态摘要 */
export interface HubSafetyState {
  /** 全场急停是否锁存 */
  globalEstopActive: boolean;
  /** 当前仍处于 estopped 的队号 */
  estopLatchedTeams: RobotId[];
  /** 急停是否阻断任何自动续行（急停发生后为 true，直到显式清急停并重新手动使能） */
  autoResumeBlocked: boolean;
  estopTriggerCount: number;
  lastEstopBy: EstopAuditEntry | null;
  recentEstopEvents: EstopAuditEntry[];
  masterConnected: boolean;
  masterTerminalId: string | null;
  masterGraceExpired: boolean;
  graceMs: number;
  singleStopEnabled: boolean;
  singleStoppedTeams: RobotId[];
}

/** 本机通道完整实时快照（5900 局域网通道使用权威 `LanMonitorSnapshot`） */
export interface HubSnapshot {
  serverTimeMs: number;
  backendId: string;
  platform: 'roborio' | 'systemcore' | 'mixed';
  robots: HubRobotState[];
  progress: ShowProgressState;
  alerts: HubAlert[];
  terminals: TerminalSummary[];
  safety: HubSafetyState;
}

/** 客户端 → 中枢消息（同时兼容本机 5899 旧 `MultiDsControl` 与 5900 权威 `LanClientMessage`） */
export type HubInboundMessage =
  | MultiDsControl
  | LanClientMessage
  | {
      type: 'hello';
      terminalId: string;
      role: TerminalRole;
      label?: string;
      token?: string;
    }
  | { type: 'ping'; seq?: number }
  | { type: 'subscribe' }
  | {
      /** 本机 5899 全场急停：无需选车（即使携带 selectedTeam/team 亦忽略并硬停全队） */
      type: 'estopAll';
      reason?: string;
      selectedTeam?: RobotId;
      team?: RobotId;
    }
  | {
      /** 本机 5899 主控显式解除全场急停：必须带 confirmed: true，解除后只回 disabled 绝不自动使能 */
      type: 'clearEstopAll';
      confirmed: true;
    }
  | {
      /** 本机 5899 主控显式重启指定 roboRIO（Request 0x08 兜底；仅本机主控且必须 confirmed: true，绝不自动使能） */
      type: 'rebootRio';
      team: RobotId;
      confirmed: true;
    }
  | {
      /** 可选的单机停止接口：必须指定明确队号，与全场急停严格隔离 */
      type: 'stopRobot';
      team: RobotId;
      reason?: string;
    }
  | {
      /** 主控解除单机停止保持：绝不解除急停闩锁，绝不自动使能 */
      type: 'clearSingleStop';
      team: RobotId;
      confirmed?: true;
    }
  | {
      /** 让行后自动续行门控：仅允许正常让行场景，急停后硬拒绝 */
      type: 'resumeAfterYield';
      team: RobotId;
      reason?: string;
    }
  | {
      /** 主控发布全场演出与单机任务进度 */
      type: 'publishProgress';
      progress?: ShowProgressUpdate;
      robots?: RobotTaskUpdate[];
    }
  | {
      /** 主控发布自定义告警（如冲突预警、吸球异常等） */
      type: 'publishAlert';
      alert: PublishAlertInput;
    }
  | {
      /** 主控清除其发布的自定义告警（不得清除中枢安全告警） */
      type: 'clearAlert';
      alertId: string;
    };

/** 指令结果错误码 */
export type HubCommandErrorCode =
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'MASTER_ALREADY_CONNECTED'
  | 'SINGLE_STOP_DISABLED'
  | 'INVALID_PAYLOAD'
  | 'INVALID_TEAM'
  | 'UNKNOWN_TEAM'
  | 'ESTOP_ACTIVE'
  | 'ESTOP_BLOCKS_AUTO_RESUME'
  | 'SINGLE_STOP_ACTIVE'
  | 'ROBOT_NOT_LINKED'
  | 'CONFIRM_REQUIRED';

/** 中枢 → 客户端消息（5899 本机通道返回兼容帧；5900 局域网通道严格只返回权威 `LanServerMessage`） */
export type HubOutboundMessage =
  | LanServerMessage
  | { type: 'status'; robots: MultiDsRobotStatus[] }
  | {
      type: 'welcome';
      terminalId: string;
      role: TerminalRole;
      label: string;
      permissions: TerminalPermissions;
      snapshot: HubSnapshot;
    }
  | { type: 'hubSnapshot'; snapshot: HubSnapshot }
  | { type: 'alert'; alert: HubAlert }
  | {
      type: 'estopAck';
      ok: true;
      triggeredBy: EstopAuditEntry;
      teamsEstopped: RobotId[];
      globalEstopActive: true;
      autoResumeBlocked: true;
    }
  | {
      type: 'commandResult';
      command: string;
      ok: boolean;
      code?: HubCommandErrorCode;
      message?: string;
      team?: RobotId;
    }
  | { type: 'pong'; seq?: number; serverTimeMs: number };

/** 局域网监听配置 */
export interface LanServerOptions {
  /** 绑定地址，如 0.0.0.0 或有线交换机网卡 IP */
  host: string;
  /** 局域网多机位端口（默认 5900，0 表示由系统分配临时端口） */
  port?: number;
  /** 设备配对令牌（必填非空，防误接入） */
  token: string;
  /** 允许的局域网子网 CIDR 列表；缺省仅放行私有网段/链路本地/回环 */
  allowedCidrs?: string[];
  /** 是否允许局域网终端以 master 角色接入（默认 false，保留本机单主控分工） */
  allowLanMaster?: boolean;
  /** 局域网连接鉴权超时（ms，默认 2000） */
  authTimeoutMs?: number;
}

/** MultiDsHub 构造配置 */
export interface MultiDsHubOptions {
  /** 本机主控控制 API 绑定地址（默认 127.0.0.1） */
  controlHost?: string;
  /** 本机主控控制 API 端口（默认 5899，0 表示临时端口） */
  controlPort?: number;
  /** 可选局域网多机位监听配置 */
  lan?: LanServerOptions;
  /** 主控断连/静默宽限期（ms，默认 2000，必须 ≥250 且不可关闭） */
  graceMs?: number;
  /** 监看终端心跳超时（ms，默认 5000，必须 ≥250） */
  observerTimeoutMs?: number;
  /** 状态定时广播间隔（ms，默认 100 = 10Hz） */
  statusIntervalMs?: number;
  /** 是否启用可选的单机停止接口（默认 false，与全场急停严格隔离） */
  enableSingleRobotStop?: boolean;
  /** 允许调用单机停止的角色列表（默认仅 ['master']） */
  singleStopAllowedRoles?: TerminalRole[];
  /** 低电量警告/严重阈值（V，对齐 Preflight：11.5 / 11.0） */
  batteryWarnVolts?: number;
  batteryCriticalVolts?: number;
}
