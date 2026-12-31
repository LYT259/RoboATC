/**
 * 局域网多机位中枢协议与状态类型（§10.10 / §10.26 / ADR-0014）。
 *
 * 设计约束：
 *  - 保持单主控分工：至多 1 台 master 持有使能/清急停/进度发布权；
 *  - 导演组（director）、后台（backstage）、通用监看端（observer）为只读订阅终端，
 *    可实时接收全场机器人状态、任务进度与告警；
 *  - 任意已接入终端均拥有最高优先级的全场急停权（estopAll），无需选车、无需二次确认；
 *  - 可选单机停止（stopRobot）与全场急停（estopAll）严格隔离，且急停绝不触发自动续行。
 */
import type { MultiDsControl, MultiDsRobotStatus, RobotId } from '@roboatc/show-protocol';
import type { DsControlState } from './backend.ts';

/** 局域网多机位默认端口（本机主控控制 API 仍保持 5899 不变） */
export const MULTI_DS_LAN_PORT = 5900;

/** 终端角色：单主控 + 多只读监看机位 */
export const TERMINAL_ROLES = ['master', 'director', 'backstage', 'observer'] as const;
export type TerminalRole = (typeof TERMINAL_ROLES)[number];

export type ReadonlyStationRole = Exclude<TerminalRole, 'master'>;

export function isTerminalRole(v: unknown): v is TerminalRole {
  return v === 'master' || v === 'director' || v === 'backstage' || v === 'observer';
}

export function isReadonlyRole(role: TerminalRole): role is ReadonlyStationRole {
  return role !== 'master';
}

/** 终端权限快照（下发给终端，便于 UI 展示但服务端始终强制鉴权） */
export interface TerminalPermissions {
  canReadTelemetry: true;
  /** 任意已接入终端恒为 true，不可关闭 */
  canEstopAll: true;
  /** 仅单主控为 true */
  canControlFleet: boolean;
  /** 仅单主控为 true */
  canClearEstop: boolean;
  /** 仅单主控为 true */
  canPublishProgress: boolean;
  /** 仅当开启可选单机停止且角色被授权时为 true */
  canSingleRobotStop: boolean;
}

/** 机器人当前任务状态 */
export type RobotTaskStatus =
  | 'idle'
  | 'running'
  | 'paused'
  | 'waiting_yield'
  | 'completed'
  | 'stopped'
  | 'fault';

/** 舞台四区标识（§10.26） */
export type StageZoneKind = 'performance' | 'interaction' | 'safety' | 'staging' | 'unknown';

/** 演出阶段 */
export type ShowPhase =
  | 'idle'
  | 'preflight'
  | 'perimeter_check'
  | 'armed'
  | 'running'
  | 'held'
  | 'stopped'
  | 'estopped';

/** 中枢聚合的单机实时状态（面向导演组/后台只读订阅） */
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
  currentTask: string | null;
  taskStatus: RobotTaskStatus;
  /** 0..1 */
  taskProgress: number;
  zone: StageZoneKind;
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
}

/** 主控上报的单机任务进度增量 */
export interface RobotTaskUpdate {
  team: RobotId;
  showState?: 'idle' | 'armed' | 'running' | 'held' | 'stopped' | 'unknown';
  currentTask?: string | null;
  taskStatus?: RobotTaskStatus;
  taskProgress?: number;
  zone?: StageZoneKind;
  fault?: string | null;
}

export type AlertSeverity = 'info' | 'warning' | 'critical';

export type HubAlertCode =
  | 'GLOBAL_ESTOP_ACTIVE'
  | 'SINGLE_ROBOT_STOPPED'
  | 'MASTER_DISCONNECTED'
  | 'MASTER_HEARTBEAT_TIMEOUT'
  | 'TERMINAL_DISCONNECTED'
  | 'ROBOT_LINK_LOST'
  | 'ROBOT_BATTERY_LOW'
  | 'NETWORK_JITTER_FAIL_CLOSED'
  | 'UNAUTHORIZED_COMMAND'
  | 'DUPLICATE_MASTER_REJECTED'
  | 'UNKNOWN_TEAM_REJECTED'
  | 'CUSTOM';

export interface HubAlert {
  id: string;
  code: HubAlertCode;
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
}

/** 已接入终端名录条目 */
export interface TerminalSummary {
  terminalId: string;
  role: TerminalRole;
  label: string;
  channel: 'local' | 'lan';
  remoteAddress: string;
  connectedAtMs: number;
  lastHeartbeatMs: number;
  permissions: TerminalPermissions;
}

/** 全场急停审计记录（并发/重复急停全部留痕） */
export interface EstopAuditEntry {
  seq: number;
  atMs: number;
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

/** 全场完整实时快照（面向导演组/后台/监看端订阅） */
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

/** 客户端 → 中枢消息（向后兼容 @roboatc/show-protocol 的 MultiDsControl） */
export type HubInboundMessage =
  | MultiDsControl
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
      /** 任意已接入终端一键全场急停：无需选车（即使携带 selectedTeam/team 亦忽略并硬停全队） */
      type: 'estopAll';
      reason?: string;
      selectedTeam?: RobotId;
      team?: RobotId;
    }
  | {
      /** 主控显式解除全场急停：必须带 confirm: true，解除后只回 disabled 绝不自动使能 */
      type: 'clearEstopAll';
      confirm: boolean;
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

/** 中枢 → 客户端消息 */
export type HubOutboundMessage =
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
