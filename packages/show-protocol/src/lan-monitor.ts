/**
 * 局域网多机位监看与全终端一键全场急停协议类型（§10.10 / §10.26 / ADR-0014）。
 *
 * 架构与安全不变量：
 *  1. 单主控不变量：主控（`master`）唯一持有演出时钟与 multi-DS 心跳；导演组（`director`）、
 *     后台（`backstage`）与监看端（`observer`）经有线以太网交换机接入主控只读监看；
 *  2. 任意已接入终端均拥有最高优先级全场急停权（`lan.estop.trigger`, `scope: 'all'`）：
 *     无需选车、无需切换主控、无需二次确认，即使当前选中单台车也强制急停全队；
 *  3. 急停闩锁绝不允许自动解除或被让行续行规则恢复（`autoResumeAllowed: false`），
 *     解除急停仅限主控显式确认（`confirmed: true`），严禁二次点击急停键直接复位；
 *  4. 持续心跳监测与断联告警，主控失联时底层 DS 看门狗自动全停。
 */
import {
  isLadderLevel,
  type LadderLevel,
  type MultiDsRobotStatus,
  type PoseSample,
  type RobotHealth,
  type RobotId,
} from './index.ts';
import {
  validateDispatchConflictState,
  type DispatchConflictState,
  type RobotYieldState,
} from './keypad-dispatch.ts';
import {
  validateStageZoneConfig,
  type PerimeterVerificationSummary,
  type StageZoneConfig,
  type StageZoneKind,
} from './stage-zones.ts';
import {
  validateConflictPrediction,
  type ConflictPrediction,
} from './vision-conflict.ts';

export const LAN_MONITOR_PROTOCOL_VERSION = 1 as const;

/** 局域网多机位监看与急停转发默认端口（本机 multi-DS 控制 API 仍保持 5899） */
export const LAN_MONITOR_DEFAULT_PORT = 5900 as const;

/** 终端默认心跳间隔与超时阈值（毫秒） */
export const LAN_HEARTBEAT_INTERVAL_MS = 500 as const;
export const LAN_HEARTBEAT_TIMEOUT_MS = 1500 as const;

/** 局域网接入终端角色 */
export const LAN_TERMINAL_ROLES = [
  'master',
  'director',
  'backstage',
  'observer',
  'standby',
] as const;
export type LanTerminalRole = (typeof LAN_TERMINAL_ROLES)[number];

export function isLanTerminalRole(v: unknown): v is LanTerminalRole {
  return (
    v === 'master' ||
    v === 'director' ||
    v === 'backstage' ||
    v === 'observer' ||
    v === 'standby'
  );
}

/** 是否为非主控只读监看类角色（所有角色均保留全场急停权） */
export function isLanReadonlyRole(role: LanTerminalRole): boolean {
  return role !== 'master';
}

/** 设备配对鉴权状态（§10.10：首次连接需配对令牌/主控确认，防误接入） */
export const LAN_AUTH_STATES = ['pending_approval', 'authorized', 'rejected'] as const;
export type LanAuthState = (typeof LAN_AUTH_STATES)[number];

/** 终端权限快照（服务端始终强制执行，不信任客户端声明） */
export interface LanTerminalPermissions {
  canReadTelemetry: true;
  /** 不变量：任意已接入终端恒为 true，不可关闭 */
  canTriggerGlobalEstop: true;
  /** 仅单主控为 true */
  canControlFleet: boolean;
  /** 仅单主控为 true */
  canClearEstop: boolean;
  /** 仅单主控为 true */
  canPublishProgress: boolean;
  /** 可选单机停止权（与全场急停严格分离） */
  canStopSingleRobot: boolean;
}

/** 按终端角色生成默认权限快照 */
export function getDefaultLanPermissions(
  role: LanTerminalRole,
  allowSingleRobotStop = false,
): LanTerminalPermissions {
  const isMaster = role === 'master';
  return {
    canReadTelemetry: true,
    canTriggerGlobalEstop: true,
    canControlFleet: isMaster,
    canClearEstop: isMaster,
    canPublishProgress: isMaster,
    canStopSingleRobot: isMaster && allowSingleRobotStop,
  };
}

/** 终端身份信息 */
export interface LanTerminalIdentity {
  terminalId: string;
  displayName: string;
  role: LanTerminalRole;
  appVersion?: string;
  /** 仅用于现场机位识别的友好标签（不含敏感私网主机别名） */
  stationLabel?: string;
}

/** 在线终端实时状态条目 */
export interface LanTerminalPresence {
  terminalId: string;
  displayName: string;
  role: LanTerminalRole;
  connected: boolean;
  lastHeartbeatAtMs: number;
  rttMs: number | null;
  permissions: LanTerminalPermissions;
}

/** 全场演出阶段 */
export const LAN_SHOW_PHASES = [
  'idle',
  'preflight',
  'perimeter_check',
  'armed',
  'running',
  'held',
  'stopped',
  'estopped',
] as const;
export type LanShowPhase = (typeof LAN_SHOW_PHASES)[number];

/** 导演组/后台只读查看的演出总进度 */
export interface LanShowProgress {
  showId: string | null;
  showName: string | null;
  phase: LanShowPhase;
  segmentIndex: number;
  segmentCount: number;
  segmentName: string | null;
  tShowUs: number;
  durationShowUs: number;
  /** 0..1 */
  progressRatio: number;
  speedScale: number;
  ladderLevel: LadderLevel;
  dryTestLocked: boolean;
  updatedAtMs: number;
}

/** 导演组/后台只读查看的单机综合状态 */
export interface LanRobotSummary {
  robot: RobotId;
  name: string;
  dsState: MultiDsRobotStatus['state'];
  dsLinked: boolean;
  ntConnected: boolean;
  batteryVolts: number;
  pose: PoseSample | null;
  health: RobotHealth | null;
  currentZoneKind: StageZoneKind | null;
  currentTaskId: string | null;
  currentTaskLabel: string | null;
  /** 0..1 */
  taskProgress: number;
  singleStopped: boolean;
  yieldState: RobotYieldState | null;
  activeFault: string | null;
}

/** 全场急停审计条目（多终端并发急停全部留痕） */
export interface LanGlobalEstopAudit {
  seq: number;
  requestId: string;
  triggeredAtMs: number;
  masterReceivedAtMs: number;
  sourceTerminalId: string;
  sourceRole: LanTerminalRole;
  sourceDisplayName?: string;
  reason: string | null;
}

/** 全场急停闩锁状态 */
export interface LanGlobalEstopState {
  latched: boolean;
  latchedTeams: RobotId[];
  latchedAtMs: number | null;
  lastTriggeredBy: LanGlobalEstopAudit | null;
  triggerCount: number;
  /** 安全不变量：急停绝不允许自动解除或套用让行续行规则 */
  autoResumeAllowed: false;
}

/** 告警级别 */
export const LAN_ALERT_SEVERITIES = ['info', 'warning', 'critical'] as const;
export type LanAlertSeverity = (typeof LAN_ALERT_SEVERITIES)[number];

/** 局域网监看与安全链路告警码 */
export const LAN_ALERT_CODES = [
  'global_estop_latched',
  'single_robot_stopped',
  'terminal_heartbeat_lost',
  'terminal_reconnected',
  'master_link_lost',
  'master_grace_expired',
  'robot_link_lost',
  'robot_battery_low',
  'zone_violation',
  'conflict_warning',
  'pairing_rejected',
  'unauthorized_command',
] as const;
export type LanAlertCode = (typeof LAN_ALERT_CODES)[number];

export interface LanMonitorAlert {
  alertId: string;
  code: LanAlertCode;
  severity: LanAlertSeverity;
  message: string;
  atMs: number;
  active: boolean;
  terminalId?: string;
  role?: LanTerminalRole;
  robot?: RobotId;
}

/** 主控 → 所有监看终端：全场实时监看快照 */
export interface LanMonitorSnapshot {
  protocolVersion: typeof LAN_MONITOR_PROTOCOL_VERSION;
  seq: number;
  masterTerminalId: string;
  sentAtMs: number;
  progress: LanShowProgress;
  estop: LanGlobalEstopState;
  robots: LanRobotSummary[];
  terminals: LanTerminalPresence[];
  alerts: LanMonitorAlert[];
  stageZones: StageZoneConfig | null;
  activeConflicts: ConflictPrediction[];
  activeDispatches: DispatchConflictState[];
  perimeterSummary: PerimeterVerificationSummary | null;
}

/** 任意已接入终端 → 主控：一键全场急停触发报文 */
export interface LanGlobalEstopTriggerMessage {
  type: 'lan.estop.trigger';
  requestId: string;
  /** 结构级不变量：全场急停只能作用于全部机器人 */
  scope: 'all';
  sourceTerminalId: string;
  sourceRole: LanTerminalRole;
  triggeredAtMs: number;
  reason?: string;
  /** 仅用于审计记录当时终端所选车辆，执行层必须忽略此字段并急停全队 */
  selectedRobotIgnored?: RobotId;
}

/** 终端 → 主控消息联合类型 */
export type LanClientMessage =
  | {
      type: 'lan.hello';
      protocolVersion: typeof LAN_MONITOR_PROTOCOL_VERSION;
      terminal: LanTerminalIdentity;
      pairingToken?: string;
    }
  | {
      type: 'lan.heartbeat';
      terminalId: string;
      sentAtMs: number;
      seq: number;
    }
  | LanGlobalEstopTriggerMessage
  | {
      type: 'lan.snapshot.request';
      terminalId: string;
    }
  | {
      /** 仅主控经显式人工确认允许解除急停闩锁（解除后回 disabled，绝不自动使能） */
      type: 'lan.estop.clear';
      requestId: string;
      sourceTerminalId: string;
      sourceRole: 'master';
      confirmed: true;
      issuedAtMs: number;
    };

/** 主控 → 终端消息联合类型 */
export type LanServerMessage =
  | {
      type: 'lan.welcome';
      protocolVersion: typeof LAN_MONITOR_PROTOCOL_VERSION;
      masterTerminalId: string;
      authState: LanAuthState;
      permissions: LanTerminalPermissions;
      heartbeatIntervalMs: number;
      heartbeatTimeoutMs: number;
      rejectReason?: string;
    }
  | {
      type: 'lan.heartbeat.ack';
      terminalId: string;
      echoSentAtMs: number;
      masterTimeMs: number;
      seq: number;
    }
  | {
      type: 'lan.snapshot';
      snapshot: LanMonitorSnapshot;
    }
  | {
      type: 'lan.estop.ack';
      requestId: string;
      scope: 'all';
      accepted: true;
      latched: true;
      autoResumeAllowed: false;
      sourceTerminalId: string;
      sourceRole: LanTerminalRole;
      masterReceivedAtMs: number;
      forwardedToMultiDsAtMs: number;
      affectedTeams: RobotId[];
    }
  | {
      type: 'lan.alert';
      alert: LanMonitorAlert;
    }
  | {
      type: 'lan.error';
      code: string;
      message: string;
      requestId?: string;
    };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isPositiveRobotId(v: unknown): v is RobotId {
  return typeof v === 'number' && Number.isInteger(v) && v > 0;
}

/** 守卫：判断是否为合法的任意终端全场急停触发报文 */
export function isLanGlobalEstopTrigger(v: unknown): v is LanGlobalEstopTriggerMessage {
  return (
    isRecord(v) &&
    v.type === 'lan.estop.trigger' &&
    isNonEmptyString(v.requestId) &&
    v.scope === 'all' &&
    isNonEmptyString(v.sourceTerminalId) &&
    isLanTerminalRole(v.sourceRole) &&
    isFiniteNumber(v.triggeredAtMs) &&
    v.triggeredAtMs >= 0 &&
    (v.reason === undefined || typeof v.reason === 'string') &&
    (v.selectedRobotIgnored === undefined || isPositiveRobotId(v.selectedRobotIgnored))
  );
}

/** 校验终端 → 主控消息（空数组 = 合法） */
export function validateLanClientMessage(raw: unknown): string[] {
  const errors: string[] = [];
  if (!isRecord(raw) || typeof raw.type !== 'string') {
    return ['LanClientMessage 必须是带 type 的对象'];
  }

  switch (raw.type) {
    case 'lan.hello': {
      if (raw.protocolVersion !== LAN_MONITOR_PROTOCOL_VERSION) {
        errors.push(`lan.hello.protocolVersion 必须为 ${LAN_MONITOR_PROTOCOL_VERSION}`);
      }
      if (!isRecord(raw.terminal)) {
        errors.push('lan.hello.terminal 必须是对象');
      } else {
        if (!isNonEmptyString(raw.terminal.terminalId)) {
          errors.push('lan.hello.terminal.terminalId 不能为空');
        }
        if (!isNonEmptyString(raw.terminal.displayName)) {
          errors.push('lan.hello.terminal.displayName 不能为空');
        }
        if (!isLanTerminalRole(raw.terminal.role)) {
          errors.push('lan.hello.terminal.role 非法');
        }
      }
      if (raw.pairingToken !== undefined && typeof raw.pairingToken !== 'string') {
        errors.push('lan.hello.pairingToken 必须是字符串');
      }
      break;
    }
    case 'lan.heartbeat': {
      if (!isNonEmptyString(raw.terminalId)) errors.push('lan.heartbeat.terminalId 不能为空');
      if (!isFiniteNumber(raw.sentAtMs) || raw.sentAtMs < 0) errors.push('lan.heartbeat.sentAtMs 非法');
      if (typeof raw.seq !== 'number' || !Number.isInteger(raw.seq) || raw.seq < 0) {
        errors.push('lan.heartbeat.seq 必须是非负整数');
      }
      break;
    }
    case 'lan.estop.trigger': {
      if (!isNonEmptyString(raw.requestId)) errors.push('lan.estop.trigger.requestId 不能为空');
      if (raw.scope !== 'all') errors.push('lan.estop.trigger.scope 必须显式为 "all"');
      if (!isNonEmptyString(raw.sourceTerminalId)) {
        errors.push('lan.estop.trigger.sourceTerminalId 不能为空');
      }
      if (!isLanTerminalRole(raw.sourceRole)) errors.push('lan.estop.trigger.sourceRole 非法');
      if (!isFiniteNumber(raw.triggeredAtMs) || raw.triggeredAtMs < 0) {
        errors.push('lan.estop.trigger.triggeredAtMs 非法');
      }
      if (raw.selectedRobotIgnored !== undefined && !isPositiveRobotId(raw.selectedRobotIgnored)) {
        errors.push('lan.estop.trigger.selectedRobotIgnored 非法');
      }
      break;
    }
    case 'lan.snapshot.request': {
      if (!isNonEmptyString(raw.terminalId)) errors.push('lan.snapshot.request.terminalId 不能为空');
      break;
    }
    case 'lan.estop.clear': {
      if (!isNonEmptyString(raw.requestId)) errors.push('lan.estop.clear.requestId 不能为空');
      if (!isNonEmptyString(raw.sourceTerminalId)) {
        errors.push('lan.estop.clear.sourceTerminalId 不能为空');
      }
      if (raw.sourceRole !== 'master') {
        errors.push('lan.estop.clear 仅允许 master 发起');
      }
      if (raw.confirmed !== true) {
        errors.push('lan.estop.clear.confirmed 必须显式为 true（禁止无确认复位急停）');
      }
      if (!isFiniteNumber(raw.issuedAtMs) || raw.issuedAtMs < 0) {
        errors.push('lan.estop.clear.issuedAtMs 非法');
      }
      break;
    }
    default:
      errors.push(`未知 LanClientMessage.type: ${raw.type}`);
  }

  return errors;
}

/** 校验主控 → 终端消息核心协议约束（空数组 = 合法） */
export function validateLanServerMessage(raw: unknown): string[] {
  const errors: string[] = [];
  if (!isRecord(raw) || typeof raw.type !== 'string') {
    return ['LanServerMessage 必须是带 type 的对象'];
  }

  switch (raw.type) {
    case 'lan.welcome': {
      if (raw.protocolVersion !== LAN_MONITOR_PROTOCOL_VERSION) {
        errors.push(`lan.welcome.protocolVersion 必须为 ${LAN_MONITOR_PROTOCOL_VERSION}`);
      }
      if (!isNonEmptyString(raw.masterTerminalId)) errors.push('lan.welcome.masterTerminalId 不能为空');
      if (
        raw.authState !== 'pending_approval' &&
        raw.authState !== 'authorized' &&
        raw.authState !== 'rejected'
      ) {
        errors.push('lan.welcome.authState 非法');
      }
      if (!isRecord(raw.permissions) || raw.permissions.canTriggerGlobalEstop !== true) {
        errors.push('lan.welcome.permissions.canTriggerGlobalEstop 必须恒为 true');
      }
      if (!isFiniteNumber(raw.heartbeatIntervalMs) || raw.heartbeatIntervalMs <= 0) {
        errors.push('lan.welcome.heartbeatIntervalMs 必须为正有限数');
      }
      if (!isFiniteNumber(raw.heartbeatTimeoutMs) || raw.heartbeatTimeoutMs <= 0) {
        errors.push('lan.welcome.heartbeatTimeoutMs 必须为正有限数');
      }
      break;
    }
    case 'lan.heartbeat.ack': {
      if (!isNonEmptyString(raw.terminalId)) errors.push('lan.heartbeat.ack.terminalId 不能为空');
      if (!isFiniteNumber(raw.echoSentAtMs) || raw.echoSentAtMs < 0) {
        errors.push('lan.heartbeat.ack.echoSentAtMs 非法');
      }
      if (!isFiniteNumber(raw.masterTimeMs) || raw.masterTimeMs < 0) {
        errors.push('lan.heartbeat.ack.masterTimeMs 非法');
      }
      if (typeof raw.seq !== 'number' || !Number.isInteger(raw.seq) || raw.seq < 0) {
        errors.push('lan.heartbeat.ack.seq 必须是非负整数');
      }
      break;
    }
    case 'lan.snapshot': {
      if (!isRecord(raw.snapshot)) {
        errors.push('lan.snapshot.snapshot 必须是对象');
      } else {
        const s = raw.snapshot;
        if (s.protocolVersion !== LAN_MONITOR_PROTOCOL_VERSION) {
          errors.push(`snapshot.protocolVersion 必须为 ${LAN_MONITOR_PROTOCOL_VERSION}`);
        }
        if (!isNonEmptyString(s.masterTerminalId)) errors.push('snapshot.masterTerminalId 不能为空');
        if (!isRecord(s.progress)) {
          errors.push('snapshot.progress 必须是对象');
        } else {
          if (
            typeof s.progress.phase !== 'string' ||
            !(LAN_SHOW_PHASES as readonly string[]).includes(s.progress.phase)
          ) {
            errors.push('snapshot.progress.phase 非法');
          }
          if (!isLadderLevel(s.progress.ladderLevel)) {
            errors.push('snapshot.progress.ladderLevel 非法');
          }
          if (
            !isFiniteNumber(s.progress.progressRatio) ||
            s.progress.progressRatio < 0 ||
            s.progress.progressRatio > 1
          ) {
            errors.push('snapshot.progress.progressRatio 必须在 [0, 1]');
          }
        }
        if (!isRecord(s.estop) || s.estop.autoResumeAllowed !== false) {
          errors.push('snapshot.estop.autoResumeAllowed 必须恒为 false');
        }
        if (!Array.isArray(s.robots)) errors.push('snapshot.robots 必须是数组');
        if (!Array.isArray(s.terminals)) errors.push('snapshot.terminals 必须是数组');
        if (!Array.isArray(s.alerts)) errors.push('snapshot.alerts 必须是数组');
        if (s.stageZones !== null && s.stageZones !== undefined) {
          for (const err of validateStageZoneConfig(s.stageZones)) {
            errors.push(`snapshot.stageZones: ${err}`);
          }
        }
        if (!Array.isArray(s.activeConflicts)) {
          errors.push('snapshot.activeConflicts 必须是数组');
        } else {
          for (let i = 0; i < s.activeConflicts.length; i++) {
            for (const err of validateConflictPrediction(s.activeConflicts[i])) {
              errors.push(`snapshot.activeConflicts[${i}]: ${err}`);
            }
          }
        }
        if (!Array.isArray(s.activeDispatches)) {
          errors.push('snapshot.activeDispatches 必须是数组');
        } else {
          for (let i = 0; i < s.activeDispatches.length; i++) {
            for (const err of validateDispatchConflictState(s.activeDispatches[i])) {
              errors.push(`snapshot.activeDispatches[${i}]: ${err}`);
            }
          }
        }
      }
      break;
    }
    case 'lan.estop.ack': {
      if (!isNonEmptyString(raw.requestId)) errors.push('lan.estop.ack.requestId 不能为空');
      if (raw.scope !== 'all') errors.push('lan.estop.ack.scope 必须为 "all"');
      if (raw.accepted !== true) errors.push('lan.estop.ack.accepted 必须为 true');
      if (raw.latched !== true) errors.push('lan.estop.ack.latched 必须为 true');
      if (raw.autoResumeAllowed !== false) {
        errors.push('lan.estop.ack.autoResumeAllowed 必须恒为 false');
      }
      if (!isNonEmptyString(raw.sourceTerminalId)) {
        errors.push('lan.estop.ack.sourceTerminalId 不能为空');
      }
      if (!isLanTerminalRole(raw.sourceRole)) errors.push('lan.estop.ack.sourceRole 非法');
      if (!isFiniteNumber(raw.masterReceivedAtMs) || raw.masterReceivedAtMs < 0) {
        errors.push('lan.estop.ack.masterReceivedAtMs 非法');
      }
      if (!isFiniteNumber(raw.forwardedToMultiDsAtMs) || raw.forwardedToMultiDsAtMs < 0) {
        errors.push('lan.estop.ack.forwardedToMultiDsAtMs 非法');
      }
      if (!Array.isArray(raw.affectedTeams) || !raw.affectedTeams.every(isPositiveRobotId)) {
        errors.push('lan.estop.ack.affectedTeams 必须是正整数队号数组');
      }
      break;
    }
    case 'lan.alert': {
      if (!isRecord(raw.alert) || !isNonEmptyString(raw.alert.alertId) || !isNonEmptyString(raw.alert.message)) {
        errors.push('lan.alert.alert 字段缺失');
      }
      break;
    }
    case 'lan.error': {
      if (!isNonEmptyString(raw.code) || !isNonEmptyString(raw.message)) {
        errors.push('lan.error.code / message 不能为空');
      }
      break;
    }
    default:
      errors.push(`未知 LanServerMessage.type: ${raw.type}`);
  }

  return errors;
}
