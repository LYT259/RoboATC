/**
 * MultiDsHub —— 同一以太网交换机下的局域网多机位中枢（§10.10 / §10.26 / ADR-0002 / ADR-0014）。
 *
 * 协议与安全不变量：
 *  1. 本机控制通道（默认 `127.0.0.1:5899`）保持与现有 console UI（`useMultiDs.ts`）与 `probe:ds`
 *     的 `MultiDsControl` / `MultiDsStatusMsg` 100% 向后兼容，并支持单主控扩展控制；
 *  2. 局域网多机位通道（默认 `:5900`）严格对齐 `@roboatc/show-protocol` 的 `lan-monitor.ts` 线协议
 *     （`lan.hello` / `lan.welcome` / `lan.heartbeat` / `lan.heartbeat.ack` / `lan.snapshot` /
 *     `lan.snapshot.request` / `lan.estop.trigger` / `lan.estop.ack` / `lan.estop.clear`（`confirmed: true`）/
 *     `lan.alert` / `lan.error`、`standby` 角色与 `entry-exit` 分区），默认仅允许只读监看与全场急停；
 *  3. 任意已接入终端（`master` / `director` / `backstage` / `observer` / `standby`）一键触发全场急停：
 *     无需选车、无需切换主控、无需二次确认，即使携带 `selectedRobotIgnored` / `selectedTeam` / `team`
 *     亦显式忽略并直通 `DsBackend.estop` 硬停全队；并发与连击幂等锁存留痕，绝不复位；
 *  4. 可选单机停止接口（`stopRobot`）严格隔离，默认关闭（`enableSingleRobotStop: false`）；
 *     急停发生后彻底阻断让行自动续行，清急停必须由主控显式 `confirmed: true` 且只回 `disabled`。
 */
import http, { type IncomingMessage } from 'node:http';
import crypto from 'node:crypto';
import net from 'node:net';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import {
  LAN_ALERT_CODES,
  LAN_HEARTBEAT_INTERVAL_MS,
  LAN_MONITOR_PROTOCOL_VERSION,
  LAN_SHOW_PHASES,
  MULTI_DS_CONTROL_PORT,
  getDefaultLanPermissions,
  isLadderLevel,
  isLanGlobalEstopTrigger,
  isLanTerminalRole,
  normalizeStageZoneKind,
  validateConflictPrediction,
  validateDispatchConflictState,
  validateLanClientMessage,
  validateStageZoneConfig,
  type ConflictPrediction,
  type DispatchConflictState,
  type LanAlertCode,
  type LanGlobalEstopAudit,
  type LanMonitorAlert,
  type LanMonitorSnapshot,
  type LanRobotSummary,
  type LanServerMessage,
  type LanShowPhase,
  type LanTerminalPresence,
  type MultiDsRobotStatus,
  type PerimeterVerificationSummary,
  type PoseSample,
  type RobotHealth,
  type RobotId,
  type RobotYieldState,
  type StageZoneConfig,
} from '@roboatc/show-protocol';
import type { DsBackend, DsSnapshot, DsStatusSnapshot } from './backend.ts';
import {
  MULTI_DS_LAN_PORT,
  type AlertSeverity,
  type EstopAuditEntry,
  type HubAlert,
  type HubAlertCode,
  type HubCommandErrorCode,
  type HubInboundMessage,
  type HubOutboundMessage,
  type HubRobotState,
  type HubSafetyState,
  type HubSnapshot,
  type MultiDsHubOptions,
  type PublishAlertInput,
  type RobotTaskStatus,
  type RobotTaskUpdate,
  type ShowPhase,
  type ShowProgressState,
  type ShowProgressUpdate,
  type StageZoneKind,
  type TerminalPermissions,
  type TerminalRole,
  type TerminalSummary,
} from './hub-types.ts';

const MAX_WS_PAYLOAD_BYTES = 64 * 1024;
const MAX_ESTOP_AUDIT_ENTRIES = 64;
const MAX_ALERTS = 128;
const DEFAULT_GRACE_MS = 2000;
const DEFAULT_OBSERVER_TIMEOUT_MS = 5000;
const DEFAULT_STATUS_INTERVAL_MS = 100;
const DEFAULT_AUTH_TIMEOUT_MS = 2000;
const DEFAULT_BATTERY_WARN_V = 11.5;
const DEFAULT_BATTERY_CRIT_V = 11.0;
const FALLBACK_MASTER_ID = 'roboatc-master-offline';

/** 缺省局域网放行网段（同一交换机/内网私有地址 + 链路本地 + 回环） */
const DEFAULT_PRIVATE_IPV4_CIDRS = [
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '169.254.0.0/16',
  '127.0.0.0/8',
] as const;

interface ParsedIpv4Cidr {
  network: number;
  mask: number;
  raw: string;
}

/** 归一化远端地址（剥离 IPv4-mapped IPv6 前缀与括号） */
export function normalizeIp(raw: string | undefined): string {
  if (!raw) return '';
  let ip = raw.trim().toLowerCase();
  if (ip.startsWith('[') && ip.endsWith(']')) ip = ip.slice(1, -1);
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx >= 0) ip = ip.slice(0, zoneIdx);
  return ip;
}

/** 严格解析点分十进制 IPv4 为无符号 32 位整数 */
export function parseIpv4(ip: string): number | null {
  if (net.isIPv4(ip) === false) return null;
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const p of parts) {
    const n = Number(p);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    value = ((value << 8) | n) >>> 0;
  }
  return value >>> 0;
}

/** 解析 IPv4 CIDR（如 192.168.10.0/24）或单个 IPv4（等价 /32） */
export function parseIpv4Cidr(cidr: string): ParsedIpv4Cidr | null {
  const trimmed = cidr.trim();
  const slash = trimmed.indexOf('/');
  const ipPart = slash >= 0 ? trimmed.slice(0, slash) : trimmed;
  const prefixPart = slash >= 0 ? trimmed.slice(slash + 1) : '32';
  const ipInt = parseIpv4(ipPart);
  if (ipInt === null) return null;
  if (!/^\d+$/.test(prefixPart)) return null;
  const prefix = Number(prefixPart);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return null;
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return { network: (ipInt & mask) >>> 0, mask, raw: trimmed };
}

function isPrivateOrLoopbackIpv6(ip: string): boolean {
  if (ip === '::1') return true;
  if (!net.isIPv6(ip)) return false;
  // fe80::/10（链路本地）或 fc00::/7（唯一本地地址 ULA）
  const firstGroup = ip.split(':')[0] ?? '';
  if (!/^[0-9a-f]{1,4}$/.test(firstGroup)) return false;
  const val = Number.parseInt(firstGroup, 16);
  return (val & 0xffc0) === 0xfe80 || (val & 0xfe00) === 0xfc00;
}

/** 校验远端 IP 是否属于允许的局域网/同一交换机子网 */
export function isLanAddressAllowed(rawIp: string | undefined, customCidrs?: string[]): boolean {
  const ip = normalizeIp(rawIp);
  if (!ip) return false;

  if (customCidrs && customCidrs.length > 0) {
    const ipInt = parseIpv4(ip);
    for (const entry of customCidrs) {
      const normalized = normalizeIp(entry);
      if (normalized === ip) return true;
      if (ipInt !== null) {
        const parsed = parseIpv4Cidr(entry);
        if (parsed && ((ipInt & parsed.mask) >>> 0) === parsed.network) return true;
      }
    }
    return false;
  }

  const ipInt = parseIpv4(ip);
  if (ipInt !== null) {
    for (const cidr of DEFAULT_PRIVATE_IPV4_CIDRS) {
      const parsed = parseIpv4Cidr(cidr);
      if (parsed && ((ipInt & parsed.mask) >>> 0) === parsed.network) return true;
    }
    return false;
  }
  return isPrivateOrLoopbackIpv6(ip);
}

/** 常量时间配对令牌校验（防时序侧信道与长度泄漏） */
export function verifyPairingToken(expected: string, provided: string | undefined): boolean {
  if (typeof provided !== 'string' || expected.length === 0 || provided.length === 0) return false;
  const a = crypto.createHash('sha256').update(expected, 'utf8').digest();
  const b = crypto.createHash('sha256').update(provided, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

/** 生成默认配对令牌（32 位十六进制随机串） */
export function generatePairingToken(): string {
  return crypto.randomBytes(16).toString('hex');
}

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

function sanitizeText(v: unknown, maxLen: number): string | null {
  if (typeof v !== 'string') return null;
  const trimmed = v.trim();
  if (!trimmed) return null;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

const VALID_SHOW_STATES = new Set(['idle', 'armed', 'running', 'held', 'stopped', 'unknown']);
const VALID_TASK_STATUSES = new Set([
  'idle',
  'running',
  'paused',
  'waiting_yield',
  'completed',
  'stopped',
  'fault',
]);
const VALID_PHASES = new Set<string>(LAN_SHOW_PHASES.filter((p) => p !== 'estopped'));
const VALID_SEVERITIES = new Set(['info', 'warning', 'critical']);
const VALID_LAN_ALERT_CODES = new Set<string>(LAN_ALERT_CODES);

function mapHubAlertCodeToLan(code: HubAlertCode, override?: LanAlertCode): LanAlertCode {
  if (override && VALID_LAN_ALERT_CODES.has(override)) return override;
  switch (code) {
    case 'GLOBAL_ESTOP_ACTIVE':
      return 'global_estop_latched';
    case 'SINGLE_ROBOT_STOPPED':
      return 'single_robot_stopped';
    case 'MASTER_DISCONNECTED':
      return 'master_link_lost';
    case 'MASTER_HEARTBEAT_TIMEOUT':
      return 'master_grace_expired';
    case 'TERMINAL_DISCONNECTED':
      return 'terminal_heartbeat_lost';
    case 'TERMINAL_RECONNECTED':
      return 'terminal_reconnected';
    case 'ROBOT_LINK_LOST':
    case 'NETWORK_JITTER_FAIL_CLOSED':
      return 'robot_link_lost';
    case 'ROBOT_BATTERY_LOW':
      return 'robot_battery_low';
    case 'PAIRING_REJECTED':
      return 'pairing_rejected';
    case 'UNAUTHORIZED_COMMAND':
    case 'DUPLICATE_MASTER_REJECTED':
    case 'UNKNOWN_TEAM_REJECTED':
      return 'unauthorized_command';
    case 'CUSTOM':
    default:
      return 'conflict_warning';
  }
}

function toLanAlert(alert: HubAlert): LanMonitorAlert {
  return {
    alertId: alert.id,
    code: alert.lanCode,
    severity: alert.severity,
    message: alert.message,
    atMs: alert.updatedAtMs,
    active: alert.active,
    ...(alert.terminalId !== undefined ? { terminalId: alert.terminalId } : {}),
    ...(alert.role !== undefined ? { role: alert.role } : {}),
    ...(alert.team !== undefined ? { robot: alert.team } : {}),
  };
}

interface SingleStopRecord {
  team: RobotId;
  reason: string | null;
  stoppedAtMs: number;
  stoppedBy: string;
}

interface RobotTaskProjection {
  showState: HubRobotState['showState'];
  currentTaskId: string | null;
  currentTask: string | null;
  taskStatus: RobotTaskStatus;
  taskProgress: number;
  zone: StageZoneKind | null;
  ntConnected: boolean;
  pose: PoseSample | null;
  health: RobotHealth | null;
  yieldState: RobotYieldState | null;
  fault: string | null;
}

interface ClientSession {
  id: string;
  ws: WebSocket;
  channel: 'local' | 'lan';
  /** 5900 局域网通道固定走 `lan-v1`；5899 本机默认 `local`，发 `lan.hello` 时切换 `lan-v1` */
  wireProtocol: 'local' | 'lan-v1';
  remoteAddress: string;
  upgradeTokenVerified: boolean;
  authenticated: boolean;
  /** 本机未发 hello 的传统 console 连接：先按待定挂接，收到首条业务命令晋升为 master */
  pendingLocalMode: 'none' | 'implicit_master' | 'await_hello';
  isLegacyAnonymousMaster: boolean;
  terminalId: string;
  role: TerminalRole;
  label: string;
  connectedAtMs: number;
  lastHeartbeatMs: number;
  lastHeartbeatWallMs: number;
  rttMs: number | null;
  authTimer: NodeJS.Timeout | null;
}

export class MultiDsHub {
  private readonly backend: DsBackend;
  private readonly teamSet: Set<RobotId>;
  private readonly controlHost: string;
  private readonly controlPort: number;
  private readonly lanConfig:
    | {
        host: string;
        port: number;
        token: string;
        allowedCidrs?: string[];
        allowLanMaster: boolean;
        authTimeoutMs: number;
      }
    | null;
  private readonly graceMs: number;
  private readonly observerTimeoutMs: number;
  private readonly statusIntervalMs: number;
  private readonly enableSingleRobotStop: boolean;
  private readonly singleStopAllowedRoles: Set<TerminalRole>;
  private readonly batteryWarnVolts: number;
  private readonly batteryCriticalVolts: number;

  private controlHttp: http.Server | null = null;
  private controlWss: WebSocketServer | null = null;
  private lanHttp: http.Server | null = null;
  private lanWss: WebSocketServer | null = null;
  private boundControlPortVal: number | null = null;
  private boundLanPortVal: number | null = null;

  private readonly sessions = new Set<ClientSession>();
  private sessionSeq = 0;
  private masterSession: ClientSession | null = null;
  private lastMasterTerminalId: string | null = null;
  private masterHasConnected = false;
  private lastMasterActivityMs = 0;
  private masterGraceExpired = false;

  /** 全局急停锁存与逐车自动续行阻断集（急停后必须经显式清急停+人工重新使能才解除） */
  private globalEstopLatched = false;
  private globalEstopLatchedAtMs: number | null = null;
  private readonly estopAutoResumeBlockedTeams = new Set<RobotId>();
  private estopTriggerCount = 0;
  private readonly estopAudit: EstopAuditEntry[] = [];

  /** 与全场急停严格隔离的单机停止表 */
  private readonly singleStopped = new Map<RobotId, SingleStopRecord>();

  /** 机器人任务投影（主控发布，监看端只读） */
  private readonly robotTasks = new Map<RobotId, RobotTaskProjection>();
  private readonly showProgress: ShowProgressState = {
    showId: null,
    showName: null,
    phase: 'idle',
    segmentIndex: 0,
    segmentCount: 0,
    segmentName: null,
    showTimeSec: 0,
    durationSec: null,
    overallProgress: 0,
    speedScale: 1,
    ladderLevel: 'P1',
    dryTestLocked: true,
    updatedAtMs: null,
  };
  private stageZones: StageZoneConfig | null = null;
  private activeConflicts: ConflictPrediction[] = [];
  private activeDispatches: DispatchConflictState[] = [];
  private perimeterSummary: PerimeterVerificationSummary | null = null;
  private lanSnapshotSeq = 0;

  /** 告警表（按 id 索引，保留时间顺序） */
  private readonly alerts = new Map<string, HubAlert>();
  private alertSeq = 0;

  private watchdogTimer: NodeJS.Timeout | null = null;
  private statusTimer: NodeJS.Timeout | null = null;
  private observerPingTimer: NodeJS.Timeout | null = null;
  private started = false;

  constructor(backend: DsBackend, options: MultiDsHubOptions = {}) {
    this.backend = backend;
    this.teamSet = new Set(backend.teams);
    if (this.teamSet.size === 0) {
      throw new Error('MultiDsHub 需要至少一台受管机器人');
    }

    const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
    if (!Number.isInteger(graceMs) || graceMs < 250) {
      throw new Error(`--grace-ms 必须为 ≥250 的整数（宽限期不可关闭），收到：${graceMs}`);
    }
    const observerTimeoutMs = options.observerTimeoutMs ?? DEFAULT_OBSERVER_TIMEOUT_MS;
    if (!Number.isInteger(observerTimeoutMs) || observerTimeoutMs < 250) {
      throw new Error(`observerTimeoutMs 必须为 ≥250 的整数，收到：${observerTimeoutMs}`);
    }
    const statusIntervalMs = options.statusIntervalMs ?? DEFAULT_STATUS_INTERVAL_MS;
    if (!Number.isInteger(statusIntervalMs) || statusIntervalMs < 20) {
      throw new Error(`statusIntervalMs 必须为 ≥20 的整数，收到：${statusIntervalMs}`);
    }

    this.controlHost = options.controlHost ?? '127.0.0.1';
    this.controlPort = options.controlPort ?? MULTI_DS_CONTROL_PORT;
    this.graceMs = graceMs;
    this.observerTimeoutMs = observerTimeoutMs;
    this.statusIntervalMs = statusIntervalMs;
    this.enableSingleRobotStop = options.enableSingleRobotStop ?? false;
    this.singleStopAllowedRoles = new Set(options.singleStopAllowedRoles ?? ['master']);
    this.batteryWarnVolts = options.batteryWarnVolts ?? DEFAULT_BATTERY_WARN_V;
    this.batteryCriticalVolts = options.batteryCriticalVolts ?? DEFAULT_BATTERY_CRIT_V;

    if (options.lan) {
      if (typeof options.lan.token !== 'string' || options.lan.token.trim().length === 0) {
        throw new Error('启用局域网多机位中枢时必须提供非空配对令牌（fail-closed）');
      }
      const lanPort = options.lan.port ?? MULTI_DS_LAN_PORT;
      if (!Number.isInteger(lanPort) || lanPort < 0 || lanPort > 65535) {
        throw new Error(`局域网端口非法：${lanPort}`);
      }
      const authTimeoutMs = options.lan.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS;
      if (!Number.isInteger(authTimeoutMs) || authTimeoutMs < 200) {
        throw new Error(`authTimeoutMs 必须为 ≥200 的整数，收到：${authTimeoutMs}`);
      }
      if (options.lan.allowedCidrs) {
        for (const cidr of options.lan.allowedCidrs) {
          const norm = normalizeIp(cidr);
          if (!parseIpv4Cidr(cidr) && !net.isIP(norm)) {
            throw new Error(`非法局域网 CIDR / IP 配置：${cidr}`);
          }
        }
      }
      this.lanConfig = {
        host: options.lan.host,
        port: lanPort,
        token: options.lan.token,
        allowedCidrs: options.lan.allowedCidrs,
        allowLanMaster: options.lan.allowLanMaster ?? false,
        authTimeoutMs,
      };
    } else {
      this.lanConfig = null;
    }

    for (const team of backend.teams) {
      this.robotTasks.set(team, {
        showState: 'unknown',
        currentTaskId: null,
        currentTask: null,
        taskStatus: 'idle',
        taskProgress: 0,
        zone: null,
        ntConnected: false,
        pose: null,
        health: null,
        yieldState: null,
        fault: null,
      });
    }

    this.backend.onStatus((snap) => this.handleBackendStatus(snap));
  }

  get boundControlPort(): number | null {
    return this.boundControlPortVal;
  }

  get boundLanPort(): number | null {
    return this.boundLanPortVal;
  }

  get lanToken(): string | null {
    return this.lanConfig?.token ?? null;
  }

  private get heartbeatIntervalMs(): number {
    return Math.min(LAN_HEARTBEAT_INTERVAL_MS, Math.max(50, Math.floor(this.observerTimeoutMs / 3)));
  }

  private get effectiveMasterTerminalId(): string {
    return this.masterSession?.terminalId ?? this.lastMasterTerminalId ?? FALLBACK_MASTER_ID;
  }

  async start(): Promise<void> {
    if (this.started) return;

    const control = await this.createChannelServer('local', this.controlHost, this.controlPort);
    this.controlHttp = control.httpServer;
    this.controlWss = control.wss;
    this.boundControlPortVal = control.port;

    if (this.lanConfig) {
      try {
        const lan = await this.createChannelServer('lan', this.lanConfig.host, this.lanConfig.port);
        this.lanHttp = lan.httpServer;
        this.lanWss = lan.wss;
        this.boundLanPortVal = lan.port;
      } catch (err) {
        await this.closeServerPair(this.controlWss, this.controlHttp);
        this.controlWss = null;
        this.controlHttp = null;
        this.boundControlPortVal = null;
        throw err;
      }
    }

    const watchdogEveryMs = Math.min(100, Math.max(25, Math.floor(this.graceMs / 4)));
    this.watchdogTimer = setInterval(() => this.checkWatchdogs(), watchdogEveryMs);

    const observerPingEveryMs = Math.min(1500, Math.max(100, Math.floor(this.observerTimeoutMs / 3)));
    this.observerPingTimer = setInterval(() => this.pingObservers(), observerPingEveryMs);

    this.statusTimer = setInterval(() => this.broadcastPeriodic(), this.statusIntervalMs);
    this.started = true;
  }

  async stop(): Promise<void> {
    this.started = false;
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    if (this.statusTimer) clearInterval(this.statusTimer);
    if (this.observerPingTimer) clearInterval(this.observerPingTimer);
    this.watchdogTimer = null;
    this.statusTimer = null;
    this.observerPingTimer = null;

    // 停机安全方向：所有非急停机器人立即失能（已急停者保留 estop 闩锁）
    this.disableAllNonEstopped();

    for (const session of [...this.sessions]) {
      if (session.authTimer) clearTimeout(session.authTimer);
      session.authTimer = null;
      try {
        session.ws.terminate();
      } catch {
        // 忽略已关连接
      }
    }
    this.sessions.clear();
    this.masterSession = null;

    await this.closeServerPair(this.lanWss, this.lanHttp);
    await this.closeServerPair(this.controlWss, this.controlHttp);
    this.lanWss = null;
    this.lanHttp = null;
    this.controlWss = null;
    this.controlHttp = null;
    this.boundControlPortVal = null;
    this.boundLanPortVal = null;
  }

  /** 构建本机控制通道只读全量快照（5899 兼容视图） */
  getSnapshot(): HubSnapshot {
    const now = Date.now();
    this.refreshBatteryAlerts();
    const robots: HubRobotState[] = this.backend.teams.map((team) => {
      const snap: DsSnapshot = this.backend.snapshot(team) ?? {
        state: 'disabled',
        linked: false,
        batteryVolts: 0,
        lastStatusAgeMs: null,
      };
      const stopRec = this.singleStopped.get(team) ?? null;
      const task = this.robotTasks.get(team) ?? {
        showState: 'unknown',
        currentTaskId: null,
        currentTask: null,
        taskStatus: 'idle',
        taskProgress: 0,
        zone: null,
        ntConnected: false,
        pose: null,
        health: null,
        yieldState: null,
        fault: null,
      };
      return {
        team,
        state: snap.state,
        linked: snap.linked,
        batteryVolts: snap.batteryVolts,
        lastStatusAgeMs: snap.lastStatusAgeMs ?? null,
        singleStopped: stopRec !== null,
        singleStopReason: stopRec?.reason ?? null,
        singleStoppedAtMs: stopRec?.stoppedAtMs ?? null,
        singleStoppedBy: stopRec?.stoppedBy ?? null,
        showState: task.showState,
        currentTaskId: task.currentTaskId,
        currentTask: task.currentTask,
        taskStatus: this.globalEstopLatched ? 'stopped' : task.taskStatus,
        taskProgress: task.taskProgress,
        zone: task.zone,
        ntConnected: task.ntConnected,
        pose: task.pose,
        health: task.health,
        yieldState: task.yieldState,
        fault: task.fault,
      };
    });

    const estopLatchedTeams = robots.filter((r) => r.state === 'estopped').map((r) => r.team);
    const terminals: TerminalSummary[] = [];
    for (const s of this.sessions) {
      if (!s.authenticated) continue;
      terminals.push({
        terminalId: s.terminalId,
        role: s.role,
        label: s.label,
        channel: s.channel,
        remoteAddress: s.remoteAddress,
        connectedAtMs: s.connectedAtMs,
        lastHeartbeatMs: s.lastHeartbeatMs,
        lastHeartbeatAtMs: s.lastHeartbeatWallMs,
        rttMs: s.rttMs,
        permissions: this.permissionsFor(s.role),
      });
    }

    const effectivePhase: ShowPhase = this.globalEstopLatched ? 'estopped' : this.showProgress.phase;
    const safety: HubSafetyState = {
      globalEstopActive: this.globalEstopLatched,
      estopLatchedTeams,
      autoResumeBlocked:
        this.globalEstopLatched || this.estopAutoResumeBlockedTeams.size > 0 || estopLatchedTeams.length > 0,
      estopTriggerCount: this.estopTriggerCount,
      lastEstopBy: this.estopAudit.length > 0 ? (this.estopAudit[this.estopAudit.length - 1] ?? null) : null,
      recentEstopEvents: [...this.estopAudit],
      masterConnected: this.masterSession !== null && this.masterSession.ws.readyState === WebSocket.OPEN,
      masterTerminalId: this.masterSession?.terminalId ?? null,
      masterGraceExpired: this.masterGraceExpired,
      graceMs: this.graceMs,
      singleStopEnabled: this.enableSingleRobotStop,
      singleStoppedTeams: [...this.singleStopped.keys()],
    };

    return {
      serverTimeMs: now,
      backendId: this.backend.id,
      platform: this.backend.platform,
      robots,
      progress: {
        ...this.showProgress,
        phase: effectivePhase,
      },
      alerts: [...this.alerts.values()],
      terminals,
      safety,
    };
  }

  /** 构建严格对齐 `@roboatc/show-protocol` `LanMonitorSnapshot` 的 5900 局域网权威快照 */
  getLanSnapshot(hubSnap?: HubSnapshot): LanMonitorSnapshot {
    const snap = hubSnap ?? this.getSnapshot();
    const now = snap.serverTimeMs;
    const lastAudit: LanGlobalEstopAudit | null = snap.safety.lastEstopBy
      ? {
          seq: snap.safety.lastEstopBy.seq,
          requestId: snap.safety.lastEstopBy.requestId,
          triggeredAtMs: snap.safety.lastEstopBy.triggeredAtMs,
          masterReceivedAtMs: snap.safety.lastEstopBy.atMs,
          sourceTerminalId: snap.safety.lastEstopBy.terminalId,
          sourceRole: snap.safety.lastEstopBy.role,
          sourceDisplayName: snap.safety.lastEstopBy.label,
          reason: snap.safety.lastEstopBy.reason,
        }
      : null;

    const robots: LanRobotSummary[] = snap.robots.map((r) => ({
      robot: r.team,
      name: `R${String(r.team % 100).padStart(2, '0')}`,
      dsState: r.state,
      dsLinked: r.linked,
      ntConnected: r.ntConnected,
      batteryVolts: r.batteryVolts,
      pose: r.pose,
      health: r.health,
      currentZoneKind: r.zone,
      currentTaskId: r.currentTaskId,
      currentTaskLabel: r.currentTask,
      taskProgress: r.taskProgress,
      singleStopped: r.singleStopped,
      yieldState: r.yieldState,
      activeFault: r.fault,
    }));

    const terminals: LanTerminalPresence[] = snap.terminals.map((t) => ({
      terminalId: t.terminalId,
      displayName: t.label,
      role: t.role,
      connected: true,
      lastHeartbeatAtMs: t.lastHeartbeatAtMs,
      rttMs: t.rttMs,
      permissions: t.permissions,
    }));

    const alerts: LanMonitorAlert[] = snap.alerts.map(toLanAlert);

    const effectivePhase: LanShowPhase = snap.progress.phase;
    return {
      protocolVersion: LAN_MONITOR_PROTOCOL_VERSION,
      seq: ++this.lanSnapshotSeq,
      masterTerminalId: this.effectiveMasterTerminalId,
      sentAtMs: now,
      progress: {
        showId: snap.progress.showId,
        showName: snap.progress.showName,
        phase: effectivePhase,
        segmentIndex: snap.progress.segmentIndex,
        segmentCount: snap.progress.segmentCount,
        segmentName: snap.progress.segmentName,
        tShowUs: Math.round(snap.progress.showTimeSec * 1_000_000),
        durationShowUs: Math.round((snap.progress.durationSec ?? 0) * 1_000_000),
        progressRatio: clamp01(snap.progress.overallProgress),
        speedScale: this.globalEstopLatched ? 0 : snap.progress.speedScale,
        ladderLevel: snap.progress.ladderLevel,
        dryTestLocked: snap.progress.dryTestLocked,
        updatedAtMs: snap.progress.updatedAtMs ?? now,
      },
      estop: {
        latched: snap.safety.globalEstopActive,
        latchedTeams: snap.safety.estopLatchedTeams,
        latchedAtMs: this.globalEstopLatchedAtMs,
        lastTriggeredBy: lastAudit,
        triggerCount: snap.safety.estopTriggerCount,
        autoResumeAllowed: false,
      },
      robots,
      terminals,
      alerts,
      stageZones: this.stageZones,
      activeConflicts: this.activeConflicts,
      activeDispatches: this.activeDispatches,
      perimeterSummary: this.perimeterSummary,
    };
  }

  /**
   * 编程式/终端一键全场急停入口：
   *  - 无需选车、无需二次确认，直通全队硬停（DsBackend.estop）；
   *  - 并发/重复触发恒幂等锁存，绝不复位；
   *  - 阻断一切自动续行。
   */
  triggerGlobalEstop(actor: {
    terminalId: string;
    role: TerminalRole;
    label: string;
    reason?: string | null;
    requestId?: string;
    triggeredAtMs?: number;
  }): EstopAuditEntry {
    const now = Date.now();
    this.globalEstopLatched = true;
    if (this.globalEstopLatchedAtMs === null) {
      this.globalEstopLatchedAtMs = now;
    }
    this.estopTriggerCount += 1;

    const requestId =
      sanitizeText(actor.requestId, 128) ?? `estop-${this.estopTriggerCount}-${now}`;
    const triggeredAtMs =
      typeof actor.triggeredAtMs === 'number' && Number.isFinite(actor.triggeredAtMs) && actor.triggeredAtMs >= 0
        ? actor.triggeredAtMs
        : now;

    const entry: EstopAuditEntry = {
      seq: this.estopTriggerCount,
      requestId,
      atMs: now,
      triggeredAtMs,
      terminalId: actor.terminalId,
      role: actor.role,
      label: actor.label,
      reason: sanitizeText(actor.reason, 200),
    };
    this.estopAudit.push(entry);
    if (this.estopAudit.length > MAX_ESTOP_AUDIT_ENTRIES) {
      this.estopAudit.shift();
    }

    // 直通全队硬停（同步发出 CONTROL_ESTOP 控制包，不等待定时周期），并封锁全队自动续行
    for (const team of this.backend.teams) {
      this.estopAutoResumeBlockedTeams.add(team);
      this.backend.estop(team);
      const task = this.robotTasks.get(team);
      if (task && (task.taskStatus === 'running' || task.taskStatus === 'waiting_yield' || task.taskStatus === 'paused')) {
        task.taskStatus = 'stopped';
      }
    }
    this.showProgress.phase = 'estopped';
    this.showProgress.updatedAtMs = now;

    this.upsertAlert({
      id: 'hub:global-estop',
      code: 'GLOBAL_ESTOP_ACTIVE',
      severity: 'critical',
      message: `全场急停已激活（触发端：${entry.label} [${entry.role}/${entry.terminalId}]，累计 ${this.estopTriggerCount} 次）`,
      terminalId: entry.terminalId,
      role: entry.role,
      source: 'hub',
    });

    this.broadcastImmediate();
    return entry;
  }

  /**
   * 可选的单机停止接口（与全场急停严格隔离）：
   *  - 仅在 enableSingleRobotStop=true 时允许；
   *  - 必须指定明确且存在的队号；
   *  - 仅对该机下发 disable 并锁定单机停止保持，不影响其余车辆，也绝不改变急停锁存状态。
   */
  stopSingleRobot(
    team: RobotId,
    actor: { terminalId: string; role: TerminalRole; reason?: string | null },
  ): { ok: boolean; code?: HubCommandErrorCode; message?: string } {
    if (!this.enableSingleRobotStop) {
      return { ok: false, code: 'SINGLE_STOP_DISABLED', message: '单机停止接口未开启（需显式启用 --enable-single-stop）' };
    }
    if (!this.singleStopAllowedRoles.has(actor.role)) {
      this.raiseUnauthorizedAlert(actor.terminalId, actor.role, 'stopRobot');
      return { ok: false, code: 'FORBIDDEN', message: `角色 ${actor.role} 无权执行单机停止` };
    }
    if (!Number.isInteger(team) || team < 1) {
      return { ok: false, code: 'INVALID_TEAM', message: '单机停止必须提供有效正整数队号' };
    }
    if (!this.teamSet.has(team)) {
      this.raiseUnknownTeamAlert(team, 'stopRobot', actor.terminalId, actor.role);
      return { ok: false, code: 'UNKNOWN_TEAM', message: `未知队号 ${team}，已拒绝单机停止` };
    }

    // 仅失能目标单机（若目标已在 estopped，LogicalDs.disable 保持 estopped 不降级）
    this.backend.setEnabled(team, false);
    const now = Date.now();
    const reason = sanitizeText(actor.reason, 200);
    this.singleStopped.set(team, {
      team,
      reason,
      stoppedAtMs: now,
      stoppedBy: actor.terminalId,
    });

    const task = this.robotTasks.get(team);
    if (task && (task.taskStatus === 'running' || task.taskStatus === 'waiting_yield' || task.taskStatus === 'paused')) {
      task.taskStatus = 'stopped';
    }

    this.upsertAlert({
      id: `hub:single-stop:${team}`,
      code: 'SINGLE_ROBOT_STOPPED',
      severity: 'warning',
      message: `单机停止已生效：队号 ${team}（操作端：${actor.terminalId}${reason ? `，原因：${reason}` : ''}）`,
      team,
      terminalId: actor.terminalId,
      role: actor.role,
      source: 'hub',
    });

    this.broadcastImmediate();
    return { ok: true };
  }

  /** 解除单机停止保持：绝不解除急停闩锁，绝不自动使能 */
  clearSingleRobotStop(
    team: RobotId,
    actor: { terminalId: string; role: TerminalRole },
  ): { ok: boolean; code?: HubCommandErrorCode; message?: string } {
    if (!this.enableSingleRobotStop) {
      return { ok: false, code: 'SINGLE_STOP_DISABLED', message: '单机停止接口未开启' };
    }
    if (!this.singleStopAllowedRoles.has(actor.role)) {
      this.raiseUnauthorizedAlert(actor.terminalId, actor.role, 'clearSingleStop');
      return { ok: false, code: 'FORBIDDEN', message: `角色 ${actor.role} 无权解除单机停止` };
    }
    if (!Number.isInteger(team) || team < 1) {
      return { ok: false, code: 'INVALID_TEAM', message: '必须提供有效正整数队号' };
    }
    if (!this.teamSet.has(team)) {
      this.raiseUnknownTeamAlert(team, 'clearSingleStop', actor.terminalId, actor.role);
      return { ok: false, code: 'UNKNOWN_TEAM', message: `未知队号 ${team}` };
    }

    this.singleStopped.delete(team);
    this.resolveAlert(`hub:single-stop:${team}`);
    this.broadcastImmediate();
    return { ok: true };
  }

  /**
   * 显式解除全场急停（仅主控 + 必须 confirmed: true）：
   * 解除后全队仅回到 disabled，绝不自动使能，且 autoResumeBlocked 仍为 true 直到显式人工重新使能。
   */
  clearGlobalEstop(
    confirmed: boolean,
    actor: { terminalId: string; role: TerminalRole },
  ): { ok: boolean; code?: HubCommandErrorCode; message?: string } {
    if (actor.role !== 'master') {
      this.raiseUnauthorizedAlert(actor.terminalId, actor.role, 'lan.estop.clear');
      return { ok: false, code: 'FORBIDDEN', message: '只有主控端可解除全场急停' };
    }
    if (confirmed !== true) {
      return { ok: false, code: 'CONFIRM_REQUIRED', message: '解除全场急停必须显式传入 confirmed: true' };
    }
    for (const team of this.backend.teams) {
      this.backend.clearEstop(team);
    }
    this.recomputeGlobalEstopLatch();
    this.broadcastImmediate();
    return { ok: true };
  }

  private permissionsFor(role: TerminalRole): TerminalPermissions {
    const base = getDefaultLanPermissions(role, this.enableSingleRobotStop);
    return {
      ...base,
      canStopSingleRobot: this.enableSingleRobotStop && this.singleStopAllowedRoles.has(role),
    };
  }

  private async createChannelServer(
    channel: 'local' | 'lan',
    host: string,
    port: number,
  ): Promise<{ httpServer: http.Server; wss: WebSocketServer; port: number }> {
    const httpServer = http.createServer((req, res) => {
      const urlPath = (req.url ?? '/').split('?')[0];
      if (req.method === 'GET' && urlPath === '/health') {
        const snap = this.getSnapshot();
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            ok: true,
            service: 'roboatc-multi-ds',
            channel,
            protocolVersion: LAN_MONITOR_PROTOCOL_VERSION,
            backendId: snap.backendId,
            platform: snap.platform,
            teamCount: snap.robots.length,
            masterConnected: snap.safety.masterConnected,
            globalEstopActive: snap.safety.globalEstopActive,
            terminalCount: snap.terminals.length,
          }),
        );
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'not_found' }));
    });

    const wss = new WebSocketServer({
      noServer: true,
      maxPayload: MAX_WS_PAYLOAD_BYTES,
    });

    httpServer.on('upgrade', (req, socket, head) => {
      const check = this.verifyUpgrade(channel, req);
      if (!check.ok) {
        socket.write(`HTTP/1.1 ${check.status} ${check.reason}\r\nConnection: close\r\n\r\n`);
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
      });
    });

    wss.on('connection', (ws: WebSocket, req: IncomingMessage) => {
      this.handleConnection(channel, ws, req);
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => reject(err);
      httpServer.once('error', onError);
      httpServer.listen(port, host, () => {
        httpServer.off('error', onError);
        resolve();
      });
    });

    const addr = httpServer.address();
    const boundPort = typeof addr === 'object' && addr !== null ? addr.port : port;
    return { httpServer, wss, port: boundPort };
  }

  private verifyUpgrade(
    channel: 'local' | 'lan',
    req: IncomingMessage,
  ): { ok: true } | { ok: false; status: number; reason: string } {
    const remoteIp = normalizeIp(req.socket.remoteAddress);

    if (channel === 'lan') {
      if (!isLanAddressAllowed(remoteIp, this.lanConfig?.allowedCidrs)) {
        return { ok: false, status: 403, reason: 'Forbidden LAN Subnet' };
      }
      // 浏览器来源校验：允许无 Origin（原生应用/CLI/Tauri 进程）；有 Origin 则须为本机或允许的局域网地址
      const origin = req.headers.origin;
      if (origin !== undefined) {
        try {
          const url = new URL(origin);
          const schemeOk = url.protocol === 'http:' || url.protocol === 'https:' || url.protocol === 'tauri:';
          const host = normalizeIp(url.hostname);
          const hostOk =
            host === 'localhost' ||
            isLanAddressAllowed(host, this.lanConfig?.allowedCidrs);
          if (!schemeOk || !hostOk) {
            return { ok: false, status: 403, reason: 'Forbidden Origin' };
          }
        } catch {
          return { ok: false, status: 403, reason: 'Invalid Origin' };
        }
      }
      // 若握手阶段已携带 token，直接提前核验（错误令牌立即拒连）
      const upgradeToken = this.extractUpgradeToken(req);
      if (upgradeToken !== undefined && !verifyPairingToken(this.lanConfig?.token ?? '', upgradeToken)) {
        return { ok: false, status: 401, reason: 'Invalid Pairing Token' };
      }
      return { ok: true };
    }

    // 本机控制通道（沿用原 5899 Origin 守卫）
    const origin = req.headers.origin;
    if (origin !== undefined) {
      try {
        const url = new URL(origin);
        const ok =
          (url.protocol === 'http:' || url.protocol === 'https:' || url.protocol === 'tauri:') &&
          (url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]');
        if (!ok) return { ok: false, status: 403, reason: 'Forbidden Origin' };
      } catch {
        return { ok: false, status: 403, reason: 'Invalid Origin' };
      }
    }
    return { ok: true };
  }

  private extractUpgradeToken(req: IncomingMessage): string | undefined {
    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
      return authHeader.slice(7).trim();
    }
    const headerToken = req.headers['x-roboatc-token'];
    if (typeof headerToken === 'string') return headerToken.trim();
    try {
      const parsed = new URL(req.url ?? '/', 'http://localhost');
      const qp = parsed.searchParams.get('token');
      if (qp !== null) return qp;
    } catch {
      // 忽略
    }
    return undefined;
  }

  private handleConnection(channel: 'local' | 'lan', ws: WebSocket, req: IncomingMessage): void {
    const now = Date.now();
    const monoNow = performance.now();
    const remoteAddress = normalizeIp(req.socket.remoteAddress) || 'unknown';
    const sessionId = `${channel}-${++this.sessionSeq}`;

    let queryRole: string | null = null;
    let queryTerminalId: string | null = null;
    let queryLabel: string | null = null;
    try {
      const parsed = new URL(req.url ?? '/', 'http://localhost');
      queryRole = parsed.searchParams.get('role');
      queryTerminalId = parsed.searchParams.get('terminalId');
      queryLabel = parsed.searchParams.get('label');
    } catch {
      // 忽略异常 URL
    }

    const upgradeToken = channel === 'lan' ? this.extractUpgradeToken(req) : undefined;
    const upgradeTokenVerified =
      channel === 'lan' &&
      upgradeToken !== undefined &&
      verifyPairingToken(this.lanConfig?.token ?? '', upgradeToken);

    const session: ClientSession = {
      id: sessionId,
      ws,
      channel,
      wireProtocol: channel === 'lan' ? 'lan-v1' : 'local',
      remoteAddress,
      upgradeTokenVerified,
      authenticated: false,
      pendingLocalMode: 'none',
      isLegacyAnonymousMaster: false,
      terminalId: sanitizeText(queryTerminalId, 64) ?? sessionId,
      role: 'observer',
      label: sanitizeText(queryLabel, 64) ?? sessionId,
      connectedAtMs: now,
      lastHeartbeatMs: monoNow,
      lastHeartbeatWallMs: now,
      rttMs: null,
      authTimer: null,
    };
    this.sessions.add(session);

    ws.on('pong', () => {
      session.lastHeartbeatMs = performance.now();
      session.lastHeartbeatWallMs = Date.now();
      // 仅本机/活跃主控的 pong 不替代 uiPing（主控仍须主动发 uiPing/业务包维持宽限期）
    });

    ws.on('message', (data: RawData) => {
      this.handleMessage(session, data);
    });

    ws.on('close', () => {
      this.handleClose(session);
    });

    ws.on('error', () => {
      // close 随后触发清理，避免未捕获异常
    });

    if (channel === 'lan') {
      if (upgradeTokenVerified && isLanTerminalRole(queryRole)) {
        // 握手阶段已完成令牌与角色声明（仍按 lan-monitor 线协议下发 lan.welcome + lan.snapshot）
        this.completeRegistration(session, {
          role: queryRole,
          terminalId: sanitizeText(queryTerminalId, 64) ?? sessionId,
          label: sanitizeText(queryLabel, 64) ?? `${queryRole}-${sessionId}`,
          isLegacyAnonymous: false,
        });
      } else {
        // 要求在 authTimeoutMs 内发送带令牌的 lan.hello
        const timeoutMs = this.lanConfig?.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS;
        session.authTimer = setTimeout(() => {
          if (!session.authenticated && session.ws.readyState === WebSocket.OPEN) {
            this.sendLanError(session.ws, 'UNAUTHORIZED', '局域网终端鉴权超时，连接已关闭');
            session.ws.close(4401, 'auth timeout');
          }
        }, timeoutMs);
      }
      return;
    }

    // 本机通道（127.0.0.1:5899）：
    if (queryRole !== null) {
      if (!isLanTerminalRole(queryRole)) {
        this.sendTo(ws, {
          type: 'commandResult',
          command: 'hello',
          ok: false,
          code: 'INVALID_PAYLOAD',
          message: `未知角色：${queryRole}`,
        });
        ws.close(4400, 'invalid role');
        return;
      }
      this.completeRegistration(session, {
        role: queryRole,
        terminalId: sanitizeText(queryTerminalId, 64) ?? sessionId,
        label: sanitizeText(queryLabel, 64) ?? `${queryRole}-${sessionId}`,
        isLegacyAnonymous: false,
      });
      return;
    }

    // 未带 ?role 的本机连接：若尚无主控则按向后兼容模式待定（首包为 hello/lan.hello 走显式角色，首包为传统控制包则晋升为单主控）
    if (!this.hasActiveMaster()) {
      session.pendingLocalMode = 'implicit_master';
      // 立即送一帧传统 status，保持 useMultiDs.ts 零延迟首帧体验
      this.sendLegacyStatus(ws);
    } else {
      session.pendingLocalMode = 'await_hello';
    }
  }

  private hasActiveMaster(): boolean {
    return this.masterSession !== null && this.masterSession.ws.readyState === WebSocket.OPEN;
  }

  private sendLanWelcome(
    ws: WebSocket,
    authState: 'authorized' | 'rejected',
    permissions: TerminalPermissions,
    rejectReason?: string,
  ): void {
    const welcome: LanServerMessage = {
      type: 'lan.welcome',
      protocolVersion: LAN_MONITOR_PROTOCOL_VERSION,
      masterTerminalId: this.effectiveMasterTerminalId,
      authState,
      permissions,
      heartbeatIntervalMs: this.heartbeatIntervalMs,
      heartbeatTimeoutMs: this.observerTimeoutMs,
      ...(rejectReason !== undefined ? { rejectReason } : {}),
    };
    this.sendTo(ws, welcome);
  }

  private sendLanError(ws: WebSocket, code: string, message: string, requestId?: string): void {
    const errMsg: LanServerMessage = {
      type: 'lan.error',
      code,
      message,
      ...(requestId !== undefined ? { requestId } : {}),
    };
    this.sendTo(ws, errMsg);
  }

  private completeRegistration(
    session: ClientSession,
    reg: { role: TerminalRole; terminalId: string; label: string; isLegacyAnonymous: boolean },
  ): boolean {
    if (session.authTimer) {
      clearTimeout(session.authTimer);
      session.authTimer = null;
    }

    if (reg.role === 'master') {
      if (session.channel === 'lan' && !this.lanConfig?.allowLanMaster) {
        this.raiseUnauthorizedAlert(reg.terminalId, 'master', 'lan_master_denied');
        const reason = '局域网通道禁止抢占主控（保留单主控分工，请以 director/backstage/observer/standby 接入）';
        if (session.wireProtocol === 'lan-v1') {
          this.sendLanWelcome(session.ws, 'rejected', getDefaultLanPermissions('observer', false), reason);
        } else {
          this.sendTo(session.ws, {
            type: 'commandResult',
            command: 'hello',
            ok: false,
            code: 'FORBIDDEN',
            message: reason,
          });
        }
        session.ws.close(4403, 'lan master forbidden');
        return false;
      }
      if (this.hasActiveMaster() && this.masterSession !== session) {
        this.upsertAlert({
          id: `hub:dup-master:${reg.terminalId}`,
          code: 'DUPLICATE_MASTER_REJECTED',
          severity: 'warning',
          message: `拒绝重复主控接入：${reg.terminalId}（当前活跃主控：${this.masterSession?.terminalId ?? 'unknown'}）`,
          terminalId: reg.terminalId,
          role: 'master',
          source: 'hub',
        });
        const reason = '已有活跃主控连接，拒绝双主控接入（单主控不变量）';
        if (session.wireProtocol === 'lan-v1') {
          this.sendLanWelcome(session.ws, 'rejected', getDefaultLanPermissions('observer', false), reason);
        } else {
          this.sendTo(session.ws, {
            type: 'commandResult',
            command: 'hello',
            ok: false,
            code: 'MASTER_ALREADY_CONNECTED',
            message: reason,
          });
        }
        session.ws.close(4409, 'master already connected');
        this.broadcastImmediate();
        return false;
      }

      session.role = 'master';
      session.terminalId = reg.terminalId;
      session.label = reg.label;
      session.authenticated = true;
      session.pendingLocalMode = 'none';
      session.isLegacyAnonymousMaster = reg.isLegacyAnonymous;
      session.lastHeartbeatMs = performance.now();
      session.lastHeartbeatWallMs = Date.now();

      this.masterSession = session;
      this.lastMasterTerminalId = reg.terminalId;
      this.masterHasConnected = true;
      this.lastMasterActivityMs = performance.now();
      this.masterGraceExpired = false;
      this.resolveAlert('hub:master-disconnected');
      this.resolveAlert('hub:master-timeout');
    } else {
      const wasDisconnected = this.alerts.get(`hub:terminal-disconnected:${reg.terminalId}`)?.active === true;
      session.role = reg.role;
      session.terminalId = reg.terminalId;
      session.label = reg.label;
      session.authenticated = true;
      session.pendingLocalMode = 'none';
      session.isLegacyAnonymousMaster = false;
      session.lastHeartbeatMs = performance.now();
      session.lastHeartbeatWallMs = Date.now();
      this.resolveAlert(`hub:terminal-disconnected:${reg.terminalId}`);
      if (wasDisconnected) {
        this.upsertAlert({
          id: `hub:terminal-reconnected:${reg.terminalId}`,
          code: 'TERMINAL_RECONNECTED',
          severity: 'info',
          message: `监看终端已重连：${reg.label} [${reg.role}/${reg.terminalId}]`,
          terminalId: reg.terminalId,
          role: reg.role,
          source: 'hub',
        });
      }
    }

    const permissions = this.permissionsFor(session.role);
    const snapshot = this.getSnapshot();
    if (session.wireProtocol === 'lan-v1') {
      this.sendLanWelcome(session.ws, 'authorized', permissions);
      this.sendTo(session.ws, {
        type: 'lan.snapshot',
        snapshot: this.getLanSnapshot(snapshot),
      });
    } else {
      this.sendTo(session.ws, {
        type: 'welcome',
        terminalId: session.terminalId,
        role: session.role,
        label: session.label,
        permissions,
        snapshot,
      });
      this.sendLegacyStatus(session.ws);
    }
    // 通知其余终端新机位已接入
    this.broadcastImmediate();
    return true;
  }

  private handleMessage(session: ClientSession, data: RawData): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(String(data));
    } catch {
      if (session.wireProtocol === 'lan-v1') {
        this.sendLanError(session.ws, 'INVALID_PAYLOAD', 'JSON 解析失败');
      } else if (session.authenticated) {
        this.sendTo(session.ws, {
          type: 'commandResult',
          command: 'unknown',
          ok: false,
          code: 'INVALID_PAYLOAD',
          message: 'JSON 解析失败',
        });
      }
      return;
    }

    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      if (session.wireProtocol === 'lan-v1') {
        this.sendLanError(session.ws, 'INVALID_PAYLOAD', '消息体必须为 JSON 对象');
      } else {
        this.sendTo(session.ws, {
          type: 'commandResult',
          command: 'unknown',
          ok: false,
          code: 'INVALID_PAYLOAD',
          message: '消息体必须为 JSON 对象',
        });
      }
      return;
    }

    const msg = parsed as Record<string, unknown>;
    const msgType = typeof msg.type === 'string' ? msg.type : '';
    const requestId = typeof msg.requestId === 'string' ? msg.requestId : undefined;

    // ---- 1A) 权威 `lan.hello` 鉴权与角色注册（5900 强制，5899 也支持并切至 lan-v1） ----
    if (msgType === 'lan.hello') {
      if (session.authenticated) {
        this.sendLanError(session.ws, 'FORBIDDEN', '会话已完成身份注册，不允许运行期切换角色');
        return;
      }
      session.wireProtocol = 'lan-v1';
      const errs = validateLanClientMessage(msg);
      if (errs.length > 0) {
        this.sendLanError(session.ws, 'INVALID_PAYLOAD', errs.join('; '));
        session.ws.close(4400, 'invalid lan.hello');
        return;
      }
      const terminal = msg.terminal as { terminalId: string; displayName: string; role: TerminalRole };
      if (session.channel === 'lan') {
        const providedToken = typeof msg.pairingToken === 'string' ? msg.pairingToken : undefined;
        const tokenOk =
          (providedToken !== undefined && verifyPairingToken(this.lanConfig?.token ?? '', providedToken)) ||
          (providedToken === undefined && session.upgradeTokenVerified);
        if (!tokenOk) {
          this.upsertAlert({
            id: `hub:pairing-rejected:${terminal.terminalId}`,
            code: 'PAIRING_REJECTED',
            severity: 'warning',
            message: `配对令牌校验失败：${terminal.terminalId} [${terminal.role}]`,
            terminalId: terminal.terminalId,
            role: terminal.role,
            source: 'hub',
          });
          this.sendLanWelcome(
            session.ws,
            'rejected',
            getDefaultLanPermissions(terminal.role, false),
            '配对令牌校验失败',
          );
          session.ws.close(4401, 'invalid token');
          return;
        }
      }
      const terminalId = sanitizeText(terminal.terminalId, 64);
      const displayName = sanitizeText(terminal.displayName, 64);
      if (!terminalId || !displayName) {
        this.sendLanError(session.ws, 'INVALID_PAYLOAD', 'lan.hello.terminal 标识或名称非法');
        session.ws.close(4400, 'invalid terminal identity');
        return;
      }
      this.completeRegistration(session, {
        role: terminal.role,
        terminalId,
        label: displayName,
        isLegacyAnonymous: false,
      });
      return;
    }

    // ---- 1B) 本机 5899 兼容 `hello`（5900 局域网通道严格走 `lan.hello`） ----
    if (msgType === 'hello' && session.channel === 'local') {
      if (session.authenticated) {
        this.sendTo(session.ws, {
          type: 'commandResult',
          command: 'hello',
          ok: false,
          code: 'FORBIDDEN',
          message: '会话已完成身份注册，不允许运行期切换角色',
        });
        return;
      }
      if (!isLanTerminalRole(msg.role)) {
        this.sendTo(session.ws, {
          type: 'commandResult',
          command: 'hello',
          ok: false,
          code: 'INVALID_PAYLOAD',
          message: 'hello 缺少合法 role（master/director/backstage/observer/standby）',
        });
        session.ws.close(4400, 'invalid role');
        return;
      }
      const terminalId = sanitizeText(msg.terminalId, 64);
      if (!terminalId) {
        this.sendTo(session.ws, {
          type: 'commandResult',
          command: 'hello',
          ok: false,
          code: 'INVALID_PAYLOAD',
          message: 'hello 必须提供非空 terminalId',
        });
        session.ws.close(4400, 'invalid terminalId');
        return;
      }
      const label = sanitizeText(msg.label, 64) ?? terminalId;
      this.completeRegistration(session, {
        role: msg.role,
        terminalId,
        label,
        isLegacyAnonymous: false,
      });
      return;
    }

    // ---- 2) 未鉴权检查 ----
    if (!session.authenticated) {
      if (
        session.channel === 'local' &&
        !this.hasActiveMaster() &&
        (session.pendingLocalMode === 'implicit_master' || session.pendingLocalMode === 'await_hello')
      ) {
        // 传统本机 console（useMultiDs.ts）首帧直接发 uiPing / enable / estopAll 等：自动注册为主控
        const ok = this.completeRegistration(session, {
          role: 'master',
          terminalId: `local-master-${session.id}`,
          label: 'Local Master',
          isLegacyAnonymous: true,
        });
        if (!ok) return;
      } else if (session.channel === 'local' && this.hasActiveMaster()) {
        this.sendTo(session.ws, {
          type: 'commandResult',
          command: msgType || 'unknown',
          ok: false,
          code: 'MASTER_ALREADY_CONNECTED',
          message: '本机已有活跃主控；如需只读监看请先发送 hello 或 lan.hello 声明非主控角色',
        });
        session.ws.close(4409, 'master already connected');
        return;
      } else {
        this.sendLanError(session.ws, 'UNAUTHORIZED', '终端尚未完成 lan.hello 鉴权注册，拒绝执行指令', requestId);
        session.ws.close(4401, 'unauthorized');
        return;
      }
    }

    // ---- 3) 刷新心跳（严格隔离主控与监看端！） ----
    const nowMono = performance.now();
    const nowWall = Date.now();
    session.lastHeartbeatMs = nowMono;
    session.lastHeartbeatWallMs = nowWall;
    if (session === this.masterSession && session.role === 'master') {
      this.lastMasterActivityMs = nowMono;
    }

    // ---- 4A) 最高优先级：权威 `lan.estop.trigger`（任意已接入终端一键全场急停） ----
    if (msgType === 'lan.estop.trigger') {
      const errs = validateLanClientMessage(msg);
      if (errs.length > 0 || !isLanGlobalEstopTrigger(msg)) {
        this.sendLanError(
          session.ws,
          'INVALID_PAYLOAD',
          errs.length > 0 ? errs.join('; ') : 'lan.estop.trigger 报文校验失败（scope 必须为 "all"）',
          requestId,
        );
        return;
      }
      const receivedAtMs = Date.now();
      // 刻意忽略 msg.selectedRobotIgnored，并以服务端鉴权身份为准：全场急停永远作用于全队
      this.triggerGlobalEstop({
        terminalId: session.terminalId,
        role: session.role,
        label: session.label,
        reason: msg.reason,
        requestId: msg.requestId,
        triggeredAtMs: msg.triggeredAtMs,
      });
      const forwardedAtMs = Date.now();
      const ack: LanServerMessage = {
        type: 'lan.estop.ack',
        requestId: msg.requestId,
        scope: 'all',
        accepted: true,
        latched: true,
        autoResumeAllowed: false,
        sourceTerminalId: session.terminalId,
        sourceRole: session.role,
        masterReceivedAtMs: receivedAtMs,
        forwardedToMultiDsAtMs: forwardedAtMs,
        affectedTeams: [...this.backend.teams],
      };
      this.sendTo(session.ws, ack);
      return;
    }

    // ---- 4B) 本机 5899 兼容 `estopAll` ----
    if (msgType === 'estopAll' && session.wireProtocol === 'local') {
      const reason = sanitizeText(msg.reason, 200);
      // 刻意忽略 msg.team / msg.selectedTeam：全场急停永远作用于全队
      const entry = this.triggerGlobalEstop({
        terminalId: session.terminalId,
        role: session.role,
        label: session.label,
        reason,
      });
      this.sendTo(session.ws, {
        type: 'estopAck',
        ok: true,
        triggeredBy: entry,
        teamsEstopped: [...this.backend.teams],
        globalEstopActive: true,
        autoResumeBlocked: true,
      });
      return;
    }

    // ---- 5A) 权威 `lan.heartbeat` & `lan.snapshot.request` ----
    if (msgType === 'lan.heartbeat') {
      const errs = validateLanClientMessage(msg);
      if (errs.length > 0) {
        this.sendLanError(session.ws, 'INVALID_PAYLOAD', errs.join('; '));
        return;
      }
      const sentAtMs = msg.sentAtMs as number;
      const seq = msg.seq as number;
      const delta = nowWall - sentAtMs;
      session.rttMs = delta >= 0 && delta < 60_000 ? delta : null;
      const ack: LanServerMessage = {
        type: 'lan.heartbeat.ack',
        terminalId: session.terminalId,
        echoSentAtMs: sentAtMs,
        masterTimeMs: nowWall,
        seq,
      };
      this.sendTo(session.ws, ack);
      return;
    }

    if (msgType === 'lan.snapshot.request') {
      const errs = validateLanClientMessage(msg);
      if (errs.length > 0) {
        this.sendLanError(session.ws, 'INVALID_PAYLOAD', errs.join('; '));
        return;
      }
      this.sendTo(session.ws, {
        type: 'lan.snapshot',
        snapshot: this.getLanSnapshot(),
      });
      return;
    }

    // ---- 5B) 权威 `lan.estop.clear`（仅主控且必须 `confirmed: true`，解除后只回 disabled） ----
    if (msgType === 'lan.estop.clear') {
      if (session.role !== 'master' || session !== this.masterSession) {
        this.raiseUnauthorizedAlert(session.terminalId, session.role, 'lan.estop.clear');
        this.sendLanError(session.ws, 'FORBIDDEN', '只有主控端可解除全场急停', requestId);
        return;
      }
      if (msg.confirmed !== true) {
        this.sendLanError(
          session.ws,
          'CONFIRM_REQUIRED',
          'lan.estop.clear 必须显式传入 confirmed: true（禁止无确认复位急停）',
          requestId,
        );
        return;
      }
      const errs = validateLanClientMessage(msg);
      if (errs.length > 0) {
        this.sendLanError(session.ws, 'INVALID_PAYLOAD', errs.join('; '), requestId);
        return;
      }
      const res = this.clearGlobalEstop(true, {
        terminalId: session.terminalId,
        role: session.role,
      });
      if (!res.ok) {
        this.sendLanError(session.ws, res.code ?? 'FORBIDDEN', res.message ?? '解除急停失败', requestId);
        return;
      }
      if (session.wireProtocol === 'local') {
        this.sendTo(session.ws, { type: 'commandResult', command: 'lan.estop.clear', ok: true });
      }
      return;
    }

    // ---- 5C) 本机 5899 兼容只读保活与订阅 ----
    if (session.wireProtocol === 'local') {
      if (msgType === 'ping') {
        const seq = typeof msg.seq === 'number' && Number.isFinite(msg.seq) ? msg.seq : undefined;
        this.sendTo(session.ws, { type: 'pong', ...(seq !== undefined ? { seq } : {}), serverTimeMs: Date.now() });
        return;
      }
      if (msgType === 'subscribe') {
        this.sendTo(session.ws, { type: 'hubSnapshot', snapshot: this.getSnapshot() });
        this.sendLegacyStatus(session.ws);
        return;
      }
    }

    // ---- 6) 可选单机停止接口（严格隔离，独立权限与开关校验） ----
    if (msgType === 'stopRobot') {
      const team = typeof msg.team === 'number' ? msg.team : NaN;
      const reason = sanitizeText(msg.reason, 200);
      const res = this.stopSingleRobot(team, {
        terminalId: session.terminalId,
        role: session.role,
        reason,
      });
      if (session.wireProtocol === 'lan-v1') {
        if (!res.ok) {
          this.sendLanError(session.ws, res.code ?? 'FORBIDDEN', res.message ?? '单机停止失败', requestId);
        }
      } else {
        this.sendTo(session.ws, {
          type: 'commandResult',
          command: 'stopRobot',
          ok: res.ok,
          ...(res.code ? { code: res.code } : {}),
          ...(res.message ? { message: res.message } : {}),
          ...(Number.isInteger(team) ? { team } : {}),
        });
      }
      return;
    }

    if (msgType === 'clearSingleStop') {
      const team = typeof msg.team === 'number' ? msg.team : NaN;
      const res = this.clearSingleRobotStop(team, {
        terminalId: session.terminalId,
        role: session.role,
      });
      if (session.wireProtocol === 'lan-v1') {
        if (!res.ok) {
          this.sendLanError(session.ws, res.code ?? 'FORBIDDEN', res.message ?? '解除单机停止失败', requestId);
        }
      } else {
        this.sendTo(session.ws, {
          type: 'commandResult',
          command: 'clearSingleStop',
          ok: res.ok,
          ...(res.code ? { code: res.code } : {}),
          ...(res.message ? { message: res.message } : {}),
          ...(Number.isInteger(team) ? { team } : {}),
        });
      }
      return;
    }

    // ---- 7) 以下均为单主控专属指令：只读终端（含 standby）一律硬拒绝并告警 ----
    if (session.role !== 'master' || session !== this.masterSession) {
      this.raiseUnauthorizedAlert(session.terminalId, session.role, msgType || 'unknown');
      const rejectMsg = `只读终端（${session.role}）禁止执行主控指令：${msgType}`;
      if (session.wireProtocol === 'lan-v1') {
        this.sendLanError(session.ws, 'FORBIDDEN', rejectMsg, requestId);
      } else {
        this.sendTo(session.ws, {
          type: 'commandResult',
          command: msgType || 'unknown',
          ok: false,
          code: 'FORBIDDEN',
          message: rejectMsg,
        });
      }
      return;
    }

    this.handleMasterCommand(session, msg as unknown as HubInboundMessage, requestId);
  }

  private handleMasterCommand(session: ClientSession, msg: HubInboundMessage, requestId?: string): void {
    switch (msg.type) {
      case 'uiPing':
        // 主控保活：lastMasterActivityMs 已在入口刷新
        return;

      case 'enable': {
        const team = msg.team;
        if (!this.validateKnownTeam(team, 'enable', session, requestId)) return;
        if (this.globalEstopLatched) {
          this.sendCmdError(session, 'enable', 'ESTOP_ACTIVE', '全场急停锁存中，禁止使能', team, requestId);
          return;
        }
        if (this.singleStopped.has(team)) {
          this.sendCmdError(session, 'enable', 'SINGLE_STOP_ACTIVE', `队号 ${team} 处于单机停止保持，需先显式解除`, team, requestId);
          return;
        }
        const snap = this.backend.snapshot(team);
        if (!snap || !snap.linked) {
          this.sendCmdError(session, 'enable', 'ROBOT_NOT_LINKED', `队号 ${team} 链路未在线，拒绝使能（fail-closed）`, team, requestId);
          return;
        }
        if (snap.state === 'estopped' || snap.robotEstopEcho) {
          this.sendCmdError(session, 'enable', 'ESTOP_ACTIVE', `队号 ${team} 处于急停闩锁或待确认解除，拒绝使能`, team, requestId);
          return;
        }
        this.backend.setEnabled(team, true);
        // 仅当该车经显式人工重新使能并真实进入 enabled 后，才解除其急停后的自动续行封锁
        if (this.backend.snapshot(team)?.state === 'enabled') {
          this.estopAutoResumeBlockedTeams.delete(team);
        }
        if (session.wireProtocol === 'local') {
          this.sendTo(session.ws, { type: 'commandResult', command: 'enable', ok: true, team });
        }
        this.broadcastImmediate();
        return;
      }

      case 'disable': {
        const team = msg.team;
        if (!this.validateKnownTeam(team, 'disable', session, requestId)) return;
        this.backend.setEnabled(team, false);
        if (session.wireProtocol === 'local') {
          this.sendTo(session.ws, { type: 'commandResult', command: 'disable', ok: true, team });
        }
        this.broadcastImmediate();
        return;
      }

      case 'estop': {
        const team = msg.team;
        if (!this.validateKnownTeam(team, 'estop', session, requestId)) return;
        this.estopAutoResumeBlockedTeams.add(team);
        this.backend.estop(team);
        if (session.wireProtocol === 'local') {
          this.sendTo(session.ws, { type: 'commandResult', command: 'estop', ok: true, team });
        }
        this.broadcastImmediate();
        return;
      }

      case 'clearEstop': {
        const team = msg.team;
        if (!this.validateKnownTeam(team, 'clearEstop', session, requestId)) return;
        // 解除急停只回到 disabled，绝不自动使能，也不解除 estopAutoResumeBlockedTeams
        this.backend.clearEstop(team);
        this.recomputeGlobalEstopLatch();
        if (session.wireProtocol === 'local') {
          this.sendTo(session.ws, { type: 'commandResult', command: 'clearEstop', ok: true, team });
        }
        this.broadcastImmediate();
        return;
      }

      case 'rebootRio': {
        // 安全门控：仅允许本机 5899 主控显式确认后触发，严禁从 5900 局域网/只读通道调用，绝不自动使能或放开自动续行
        if (session.channel !== 'local' || session.wireProtocol !== 'local') {
          this.raiseUnauthorizedAlert(session.terminalId, session.role, 'rebootRio');
          this.sendCmdError(session, 'rebootRio', 'FORBIDDEN', 'rebootRio 仅允许本机 5899 主控执行', undefined, requestId);
          return;
        }
        const confirmed = (msg as { confirmed?: unknown }).confirmed === true;
        if (!confirmed) {
          this.sendCmdError(session, 'rebootRio', 'CONFIRM_REQUIRED', 'rebootRio 必须显式传入 confirmed: true', undefined, requestId);
          return;
        }
        const team = msg.team;
        if (!this.validateKnownTeam(team, 'rebootRio', session, requestId)) return;
        if (typeof this.backend.rebootRio !== 'function') {
          this.sendCmdError(session, 'rebootRio', 'FORBIDDEN', '当前 DS 后端不支持 rebootRio', team, requestId);
          return;
        }
        this.estopAutoResumeBlockedTeams.add(team);
        this.backend.rebootRio(team);
        this.recomputeGlobalEstopLatch();
        console.warn(`[multi-ds] team ${team}: 本机主控（${session.terminalId}）触发 rebootRio (Request 0x08)`);
        this.sendTo(session.ws, { type: 'commandResult', command: 'rebootRio', ok: true, team });
        this.broadcastImmediate();
        return;
      }

      case 'clearEstopAll': {
        const confirmed = (msg as { confirmed?: unknown }).confirmed === true;
        const res = this.clearGlobalEstop(confirmed, {
          terminalId: session.terminalId,
          role: session.role,
        });
        if (session.wireProtocol === 'lan-v1') {
          if (!res.ok) this.sendLanError(session.ws, res.code ?? 'CONFIRM_REQUIRED', res.message ?? '确认失败', requestId);
        } else {
          this.sendTo(session.ws, {
            type: 'commandResult',
            command: 'clearEstopAll',
            ok: res.ok,
            ...(res.code ? { code: res.code } : {}),
            ...(res.message ? { message: res.message } : {}),
          });
        }
        return;
      }

      case 'enableAll': {
        if (this.globalEstopLatched) {
          this.sendCmdError(session, 'enableAll', 'ESTOP_ACTIVE', '全场急停锁存中，禁止全队使能', undefined, requestId);
          return;
        }
        for (const team of this.backend.teams) {
          if (this.singleStopped.has(team)) continue; // 单机停止保持中的车绝不被 enableAll 意外拉起
          const snap = this.backend.snapshot(team);
          if (!snap || !snap.linked || snap.state === 'estopped' || snap.robotEstopEcho) continue;
          this.backend.setEnabled(team, true);
          if (this.backend.snapshot(team)?.state === 'enabled') {
            this.estopAutoResumeBlockedTeams.delete(team);
          }
        }
        if (session.wireProtocol === 'local') {
          this.sendTo(session.ws, { type: 'commandResult', command: 'enableAll', ok: true });
        }
        this.broadcastImmediate();
        return;
      }

      case 'disableAll': {
        this.disableAllNonEstopped();
        if (session.wireProtocol === 'local') {
          this.sendTo(session.ws, { type: 'commandResult', command: 'disableAll', ok: true });
        }
        this.broadcastImmediate();
        return;
      }

      case 'resumeAfterYield': {
        const team = msg.team;
        if (!this.validateKnownTeam(team, 'resumeAfterYield', session, requestId)) return;
        const snap = this.backend.snapshot(team);
        // 安全红线：让行自动续行规则绝不适用于急停（急停期间与急停解除后未人工重新使能前均硬阻断）
        if (this.globalEstopLatched || this.estopAutoResumeBlockedTeams.has(team) || snap?.state === 'estopped') {
          this.sendCmdError(
            session,
            'resumeAfterYield',
            'ESTOP_BLOCKS_AUTO_RESUME',
            '急停绝不触发自动续行：请先显式解除急停并由人工重新使能',
            team,
            requestId,
          );
          return;
        }
        if (this.singleStopped.has(team)) {
          this.sendCmdError(
            session,
            'resumeAfterYield',
            'SINGLE_STOP_ACTIVE',
            `队号 ${team} 处于单机停止保持，禁止自动续行`,
            team,
            requestId,
          );
          return;
        }
        if (!snap || !snap.linked || snap.state !== 'enabled') {
          this.sendCmdError(
            session,
            'resumeAfterYield',
            'ROBOT_NOT_LINKED',
            `队号 ${team} 未处于在线且使能状态，拒绝自动续行`,
            team,
            requestId,
          );
          return;
        }
        const task = this.robotTasks.get(team);
        if (task) {
          task.taskStatus = 'running';
        }
        if (session.wireProtocol === 'local') {
          this.sendTo(session.ws, { type: 'commandResult', command: 'resumeAfterYield', ok: true, team });
        }
        this.broadcastImmediate();
        return;
      }

      case 'publishProgress': {
        this.applyProgressUpdate(msg.progress, msg.robots);
        if (session.wireProtocol === 'local') {
          this.sendTo(session.ws, { type: 'commandResult', command: 'publishProgress', ok: true });
        }
        this.broadcastImmediate();
        return;
      }

      case 'publishAlert': {
        this.applyMasterAlert(msg.alert, session, requestId);
        return;
      }

      case 'clearAlert': {
        const alertId = sanitizeText(msg.alertId, 128);
        if (!alertId) {
          this.sendCmdError(session, 'clearAlert', 'INVALID_PAYLOAD', 'alertId 不能为空', undefined, requestId);
          return;
        }
        const existing = this.alerts.get(alertId);
        if (existing && existing.source === 'hub') {
          this.sendCmdError(session, 'clearAlert', 'FORBIDDEN', '中枢安全告警由状态机管理，禁止直接清除', undefined, requestId);
          return;
        }
        this.resolveAlert(alertId);
        if (session.wireProtocol === 'local') {
          this.sendTo(session.ws, { type: 'commandResult', command: 'clearAlert', ok: true });
        }
        this.broadcastImmediate();
        return;
      }

      default:
        this.sendCmdError(
          session,
          String((msg as { type?: unknown }).type ?? 'unknown'),
          'INVALID_PAYLOAD',
          '不支持的控制消息类型',
          undefined,
          requestId,
        );
    }
  }

  private applyProgressUpdate(progress?: ShowProgressUpdate, robots?: RobotTaskUpdate[]): void {
    const now = Date.now();
    if (progress && typeof progress === 'object') {
      if (progress.showId !== undefined) this.showProgress.showId = sanitizeText(progress.showId, 128);
      if (progress.showName !== undefined) this.showProgress.showName = sanitizeText(progress.showName, 128);
      if (progress.phase !== undefined && VALID_PHASES.has(progress.phase) && !this.globalEstopLatched) {
        this.showProgress.phase = progress.phase;
      }
      if (typeof progress.segmentIndex === 'number' && Number.isInteger(progress.segmentIndex) && progress.segmentIndex >= 0) {
        this.showProgress.segmentIndex = progress.segmentIndex;
      }
      if (typeof progress.segmentCount === 'number' && Number.isInteger(progress.segmentCount) && progress.segmentCount >= 0) {
        this.showProgress.segmentCount = progress.segmentCount;
      }
      if (progress.segmentName !== undefined) this.showProgress.segmentName = sanitizeText(progress.segmentName, 128);
      if (typeof progress.showTimeSec === 'number' && Number.isFinite(progress.showTimeSec) && progress.showTimeSec >= 0) {
        this.showProgress.showTimeSec = progress.showTimeSec;
      }
      if (progress.durationSec === null) {
        this.showProgress.durationSec = null;
      } else if (typeof progress.durationSec === 'number' && Number.isFinite(progress.durationSec) && progress.durationSec >= 0) {
        this.showProgress.durationSec = progress.durationSec;
      }
      if (typeof progress.overallProgress === 'number') {
        this.showProgress.overallProgress = clamp01(progress.overallProgress);
      }
      if (typeof progress.speedScale === 'number' && Number.isFinite(progress.speedScale) && progress.speedScale >= 0) {
        this.showProgress.speedScale = progress.speedScale;
      }
      if (progress.ladderLevel !== undefined && isLadderLevel(progress.ladderLevel)) {
        this.showProgress.ladderLevel = progress.ladderLevel;
      }
      if (typeof progress.dryTestLocked === 'boolean') {
        this.showProgress.dryTestLocked = progress.dryTestLocked;
      }
      if (progress.stageZones === null) {
        this.stageZones = null;
      } else if (progress.stageZones !== undefined && validateStageZoneConfig(progress.stageZones).length === 0) {
        this.stageZones = progress.stageZones;
      }
      if (Array.isArray(progress.activeConflicts)) {
        this.activeConflicts = progress.activeConflicts.filter((c) => validateConflictPrediction(c).length === 0);
      }
      if (Array.isArray(progress.activeDispatches)) {
        this.activeDispatches = progress.activeDispatches.filter((d) => validateDispatchConflictState(d).length === 0);
      }
      if (progress.perimeterSummary !== undefined) {
        this.perimeterSummary = progress.perimeterSummary;
      }
      this.showProgress.updatedAtMs = now;
    }

    if (Array.isArray(robots)) {
      for (const item of robots) {
        if (!item || typeof item !== 'object' || !this.teamSet.has(item.team)) continue;
        const target = this.robotTasks.get(item.team);
        if (!target) continue;
        if (item.showState !== undefined && VALID_SHOW_STATES.has(item.showState)) {
          target.showState = item.showState;
        }
        if (item.currentTaskId !== undefined) {
          target.currentTaskId = sanitizeText(item.currentTaskId, 128);
        }
        if (item.currentTask !== undefined) {
          target.currentTask = sanitizeText(item.currentTask, 160);
        }
        if (item.taskStatus !== undefined && VALID_TASK_STATUSES.has(item.taskStatus)) {
          target.taskStatus = this.globalEstopLatched || this.singleStopped.has(item.team) ? 'stopped' : item.taskStatus;
        }
        if (typeof item.taskProgress === 'number') {
          target.taskProgress = clamp01(item.taskProgress);
        }
        if (item.zone !== undefined) {
          target.zone = item.zone === null ? null : normalizeStageZoneKind(item.zone);
        }
        if (typeof item.ntConnected === 'boolean') {
          target.ntConnected = item.ntConnected;
        }
        if (item.pose !== undefined) {
          target.pose = item.pose;
        }
        if (item.health !== undefined) {
          target.health = item.health;
        }
        if (item.yieldState !== undefined) {
          target.yieldState = item.yieldState;
        }
        if (item.fault !== undefined) {
          target.fault = sanitizeText(item.fault, 200);
        }
      }
    }
  }

  private applyMasterAlert(input: PublishAlertInput | undefined, session: ClientSession, requestId?: string): void {
    if (!input || typeof input !== 'object' || !VALID_SEVERITIES.has(input.severity)) {
      this.sendCmdError(session, 'publishAlert', 'INVALID_PAYLOAD', '告警缺少合法 severity（info/warning/critical）', undefined, requestId);
      return;
    }
    const message = sanitizeText(input.message, 256);
    if (!message) {
      this.sendCmdError(session, 'publishAlert', 'INVALID_PAYLOAD', '告警 message 不能为空', undefined, requestId);
      return;
    }
    const customId = sanitizeText(input.id, 96);
    const id = customId ? `master:${customId}` : `master:alert-${++this.alertSeq}`;
    const team = input.team !== undefined && this.teamSet.has(input.team) ? input.team : undefined;
    this.upsertAlert({
      id,
      code: 'CUSTOM',
      lanCode: input.lanCode,
      severity: input.severity,
      message,
      ...(team !== undefined ? { team } : {}),
      terminalId: session.terminalId,
      role: session.role,
      source: 'master',
    });
    if (session.wireProtocol === 'local') {
      this.sendTo(session.ws, { type: 'commandResult', command: 'publishAlert', ok: true });
    }
    this.broadcastImmediate();
  }

  private handleClose(session: ClientSession): void {
    if (session.authTimer) {
      clearTimeout(session.authTimer);
      session.authTimer = null;
    }
    const existed = this.sessions.delete(session);
    if (!existed) return;

    if (this.masterSession === session) {
      this.masterSession = null;
      this.upsertAlert({
        id: 'hub:master-disconnected',
        code: 'MASTER_DISCONNECTED',
        severity: 'critical',
        message: `主控端已断联（${session.terminalId}），若 ${this.graceMs}ms 宽限期内未恢复将自动全队失能`,
        terminalId: session.terminalId,
        role: 'master',
        source: 'hub',
      });
      this.broadcastImmediate();
      return;
    }

    if (session.authenticated && session.role !== 'master') {
      this.upsertAlert({
        id: `hub:terminal-disconnected:${session.terminalId}`,
        code: 'TERMINAL_DISCONNECTED',
        severity: 'warning',
        message: `监看终端断联：${session.label} [${session.role}/${session.terminalId}]`,
        terminalId: session.terminalId,
        role: session.role,
        source: 'hub',
      });
      this.broadcastImmediate();
    }
  }

  private checkWatchdogs(): void {
    const nowMono = performance.now();

    // 1) 主控宽限期看门狗（ADR-0002：仅受主控活动刷新，可调不可关）
    if (this.masterHasConnected && !this.masterGraceExpired && nowMono - this.lastMasterActivityMs > this.graceMs) {
      this.masterGraceExpired = true;
      this.disableAllNonEstopped();

      const deadMaster = this.masterSession;
      if (deadMaster) {
        this.masterSession = null;
        this.sessions.delete(deadMaster);
        try {
          deadMaster.ws.terminate();
        } catch {
          // 忽略
        }
      }

      this.upsertAlert({
        id: 'hub:master-timeout',
        code: 'MASTER_HEARTBEAT_TIMEOUT',
        severity: 'critical',
        message: `主控端心跳超时（>${this.graceMs}ms），已 fail-closed 自动全队失能（已急停车辆保持急停闩锁）`,
        terminalId: deadMaster?.terminalId,
        role: 'master',
        source: 'hub',
      });
      this.broadcastImmediate();
    }

    // 2) 监看端静默断联检测（不影响主控与已使能车辆）
    let observerDropped = false;
    for (const session of [...this.sessions]) {
      if (!session.authenticated || session.role === 'master') continue;
      if (nowMono - session.lastHeartbeatMs > this.observerTimeoutMs) {
        this.sessions.delete(session);
        try {
          session.ws.terminate();
        } catch {
          // 忽略
        }
        this.upsertAlert({
          id: `hub:terminal-disconnected:${session.terminalId}`,
          code: 'TERMINAL_DISCONNECTED',
          severity: 'warning',
          message: `监看终端心跳超时（>${this.observerTimeoutMs}ms）：${session.label} [${session.role}/${session.terminalId}]`,
          terminalId: session.terminalId,
          role: session.role,
          source: 'hub',
        });
        observerDropped = true;
      }
    }
    if (observerDropped) {
      this.broadcastImmediate();
    }
  }

  private pingObservers(): void {
    for (const session of this.sessions) {
      if (!session.authenticated || session.role === 'master') continue;
      if (session.ws.readyState === WebSocket.OPEN) {
        try {
          session.ws.ping();
        } catch {
          // 等待超时看门狗清理
        }
      }
    }
  }

  private handleBackendStatus(snap: DsStatusSnapshot): void {
    if (!snap.linked) {
      this.upsertAlert({
        id: `hub:link-lost:${snap.team}`,
        code: 'ROBOT_LINK_LOST',
        severity: snap.wasEnabledBeforeDrop ? 'critical' : 'warning',
        message: `队号 ${snap.team} DS 链路断开`,
        team: snap.team,
        source: 'hub',
      });
      if (snap.linkTimedOut && snap.wasEnabledBeforeDrop) {
        this.upsertAlert({
          id: `hub:jitter-fail-closed:${snap.team}`,
          code: 'NETWORK_JITTER_FAIL_CLOSED',
          severity: 'critical',
          message: `队号 ${snap.team} 网络抖动超时，已 fail-closed 强制失能（链路恢复后不会自动使能）`,
          team: snap.team,
          source: 'hub',
        });
      }
    } else {
      this.resolveAlert(`hub:link-lost:${snap.team}`);
    }
    this.recomputeGlobalEstopLatch();
    if (this.started) {
      this.broadcastImmediate();
    }
  }

  private refreshBatteryAlerts(): void {
    for (const team of this.backend.teams) {
      const snap = this.backend.snapshot(team);
      const alertId = `hub:battery-low:${team}`;
      if (!snap || !snap.linked || snap.batteryVolts <= 0) continue;
      const existing = this.alerts.get(alertId);
      if (snap.batteryVolts < this.batteryCriticalVolts) {
        if (!existing || !existing.active || existing.severity !== 'critical') {
          this.upsertAlert({
            id: alertId,
            code: 'ROBOT_BATTERY_LOW',
            severity: 'critical',
            message: `队号 ${team} 电池电压严重偏低：${snap.batteryVolts.toFixed(2)}V（<${this.batteryCriticalVolts}V）`,
            team,
            source: 'hub',
          });
        }
      } else if (snap.batteryVolts < this.batteryWarnVolts) {
        if (!existing || !existing.active || existing.severity !== 'warning') {
          this.upsertAlert({
            id: alertId,
            code: 'ROBOT_BATTERY_LOW',
            severity: 'warning',
            message: `队号 ${team} 电池电压偏低：${snap.batteryVolts.toFixed(2)}V（<${this.batteryWarnVolts}V）`,
            team,
            source: 'hub',
          });
        }
      } else {
        this.resolveAlert(alertId);
      }
    }
  }

  private disableAllNonEstopped(): void {
    for (const team of this.backend.teams) {
      this.backend.setEnabled(team, false);
    }
  }

  private hasAnyEstoppedTeam(): boolean {
    for (const team of this.backend.teams) {
      if (this.backend.snapshot(team)?.state === 'estopped') return true;
    }
    return false;
  }

  private recomputeGlobalEstopLatch(): void {
    if (!this.globalEstopLatched) return;
    if (!this.hasAnyEstoppedTeam()) {
      this.globalEstopLatched = false;
      this.globalEstopLatchedAtMs = null;
      this.resolveAlert('hub:global-estop');
      if (this.showProgress.phase === 'estopped') {
        this.showProgress.phase = 'stopped';
        this.showProgress.updatedAtMs = Date.now();
      }
    }
  }

  private validateKnownTeam(
    team: number,
    command: string,
    session: ClientSession,
    requestId?: string,
  ): boolean {
    if (!Number.isInteger(team) || team < 1) {
      this.sendCmdError(session, command, 'INVALID_TEAM', '队号必须为正整数', undefined, requestId);
      return false;
    }
    if (!this.teamSet.has(team)) {
      this.raiseUnknownTeamAlert(team, command, session.terminalId, session.role);
      this.sendCmdError(session, command, 'UNKNOWN_TEAM', `未知队号 ${team}，已拒绝 ${command}`, team, requestId);
      return false;
    }
    return true;
  }

  private raiseUnauthorizedAlert(terminalId: string, role: TerminalRole, command: string): void {
    this.upsertAlert({
      id: `hub:unauth:${terminalId}:${command}`,
      code: 'UNAUTHORIZED_COMMAND',
      severity: 'warning',
      message: `拒绝越权指令 ${command}（来源：${role}/${terminalId}）`,
      terminalId,
      role,
      source: 'hub',
    });
    this.broadcastImmediate();
  }

  private raiseUnknownTeamAlert(team: number, command: string, terminalId: string, role: TerminalRole): void {
    this.upsertAlert({
      id: `hub:unknown-team:${team}`,
      code: 'UNKNOWN_TEAM_REJECTED',
      severity: 'warning',
      message: `拒绝未知队号 ${team} 的 ${command} 指令（端点清单不含该队号）`,
      team,
      terminalId,
      role,
      source: 'hub',
    });
    this.broadcastImmediate();
  }

  private sendCmdError(
    session: ClientSession,
    command: string,
    code: HubCommandErrorCode,
    message: string,
    team?: RobotId,
    requestId?: string,
  ): void {
    if (session.wireProtocol === 'lan-v1') {
      this.sendLanError(session.ws, code, message, requestId);
      return;
    }
    this.sendTo(session.ws, {
      type: 'commandResult',
      command,
      ok: false,
      code,
      message,
      ...(team !== undefined ? { team } : {}),
    });
  }

  private upsertAlert(input: {
    id: string;
    code: HubAlertCode;
    lanCode?: LanAlertCode;
    severity: AlertSeverity;
    message: string;
    team?: RobotId;
    terminalId?: string;
    role?: TerminalRole;
    source: 'hub' | 'master';
  }): HubAlert {
    const now = Date.now();
    const existing = this.alerts.get(input.id);
    const alert: HubAlert = {
      id: input.id,
      code: input.code,
      lanCode: mapHubAlertCodeToLan(input.code, input.lanCode),
      severity: input.severity,
      message: input.message,
      ...(input.team !== undefined ? { team: input.team } : {}),
      ...(input.terminalId !== undefined ? { terminalId: input.terminalId } : {}),
      ...(input.role !== undefined ? { role: input.role } : {}),
      createdAtMs: existing?.createdAtMs ?? now,
      updatedAtMs: now,
      active: true,
      source: input.source,
    };
    this.alerts.set(alert.id, alert);
    while (this.alerts.size > MAX_ALERTS) {
      const oldestKey = this.alerts.keys().next().value;
      if (oldestKey === undefined) break;
      this.alerts.delete(oldestKey);
    }
    this.broadcastAlert(alert);
    return alert;
  }

  private resolveAlert(id: string): void {
    const existing = this.alerts.get(id);
    if (!existing || !existing.active) return;
    const updated: HubAlert = {
      ...existing,
      active: false,
      updatedAtMs: Date.now(),
    };
    this.alerts.set(id, updated);
    this.broadcastAlert(updated);
  }

  private broadcastAlert(alert: HubAlert): void {
    if (!this.started) return;
    const localPayload = JSON.stringify({ type: 'alert', alert } satisfies HubOutboundMessage);
    const lanPayload = JSON.stringify({ type: 'lan.alert', alert: toLanAlert(alert) } satisfies LanServerMessage);
    for (const session of this.sessions) {
      if (!session.authenticated) continue;
      if (session.ws.readyState !== WebSocket.OPEN) continue;
      session.ws.send(session.wireProtocol === 'lan-v1' ? lanPayload : localPayload);
    }
  }

  private buildLegacyStatusPayload(): string {
    const robots: MultiDsRobotStatus[] = this.backend.teams.map((team) => {
      const snap: DsSnapshot = this.backend.snapshot(team) ?? {
        state: 'disabled',
        linked: false,
        batteryVolts: 0,
      };
      return {
        team,
        state: snap.state,
        linked: snap.linked,
        batteryVolts: snap.batteryVolts,
      };
    });
    return JSON.stringify({ type: 'status', robots } satisfies HubOutboundMessage);
  }

  private sendLegacyStatus(ws: WebSocket): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(this.buildLegacyStatusPayload());
    }
  }

  private broadcastPeriodic(): void {
    const hubSnapshot = this.getSnapshot();
    const legacyPayload = this.buildLegacyStatusPayload();
    const localSnapshotPayload = JSON.stringify({
      type: 'hubSnapshot',
      snapshot: hubSnapshot,
    } satisfies HubOutboundMessage);
    let lanSnapshotPayload: string | null = null;

    for (const session of this.sessions) {
      if (session.ws.readyState !== WebSocket.OPEN) continue;
      if (session.authenticated) {
        if (session.wireProtocol === 'lan-v1') {
          if (lanSnapshotPayload === null) {
            lanSnapshotPayload = JSON.stringify({
              type: 'lan.snapshot',
              snapshot: this.getLanSnapshot(hubSnapshot),
            } satisfies LanServerMessage);
          }
          session.ws.send(lanSnapshotPayload);
        } else {
          session.ws.send(legacyPayload);
          session.ws.send(localSnapshotPayload);
        }
      } else if (session.channel === 'local' && session.pendingLocalMode === 'implicit_master') {
        session.ws.send(legacyPayload);
      }
    }
  }

  private broadcastImmediate(): void {
    if (!this.started) return;
    this.broadcastPeriodic();
  }

  private sendTo(ws: WebSocket, msg: HubOutboundMessage): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  }

  private async closeServerPair(wss: WebSocketServer | null, httpServer: http.Server | null): Promise<void> {
    if (wss) {
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
    if (httpServer) {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  }
}
