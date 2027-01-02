/**
 * useMultiDs —— console 与 multi-DS 进程（ws://127.0.0.1:5899）的连接层。
 * 每 500ms 发 uiPing 维持"UI 在线"；收 10Hz 状态广播与 hubSnapshot；断线自动重连。
 * （ADR-0002 / §10.10 / §10.26 安全链：UI 崩溃/断连 → multi-DS 宽限期后自动全停。）
 *
 * 当窗口作为只读监看机位（director / backstage）接入 5900 局域网中枢时，传入 `enabled: false`
 * 避免本机只读窗口争抢 5899 单主控槽位。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  MULTI_DS_CONTROL_PORT,
  type ConflictPrediction,
  type DispatchConflictState,
  type LadderLevel,
  type LanAlertCode,
  type LanShowPhase,
  type LanTerminalPermissions,
  type LanTerminalRole,
  type MultiDsRobotStatus,
  type PerimeterVerificationSummary,
  type PoseSample,
  type RobotHealth,
  type RobotId,
  type RobotYieldState,
  type StageZoneConfig,
  type StageZoneKind,
} from '@roboatc/show-protocol';
import { subscribeTicks } from './tick-source';

export interface MultiDsProgressUpdate {
  showId?: string | null;
  showName?: string | null;
  phase?: Exclude<LanShowPhase, 'estopped'>;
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

export interface MultiDsRobotTaskUpdate {
  team: RobotId;
  showState?: 'idle' | 'armed' | 'running' | 'held' | 'stopped' | 'unknown';
  currentTaskId?: string | null;
  currentTask?: string | null;
  taskStatus?: 'idle' | 'running' | 'paused' | 'waiting_yield' | 'completed' | 'stopped' | 'fault';
  taskProgress?: number;
  zone?: StageZoneKind | null;
  ntConnected?: boolean;
  pose?: PoseSample | null;
  health?: RobotHealth | null;
  yieldState?: RobotYieldState | null;
  fault?: string | null;
}

export interface MultiDsHubTerminal {
  terminalId: string;
  role: LanTerminalRole;
  label: string;
  channel: 'local' | 'lan';
  remoteAddress: string;
  connectedAtMs: number;
  lastHeartbeatMs: number;
  lastHeartbeatAtMs: number;
  rttMs: number | null;
  permissions: LanTerminalPermissions;
}

export interface MultiDsHubAlert {
  id: string;
  code: string;
  lanCode: LanAlertCode;
  severity: 'info' | 'warning' | 'critical';
  message: string;
  team?: RobotId;
  terminalId?: string;
  role?: LanTerminalRole;
  createdAtMs: number;
  updatedAtMs: number;
  active: boolean;
  source: 'hub' | 'master';
}

export interface MultiDsHubEstopAudit {
  seq: number;
  requestId: string;
  atMs: number;
  triggeredAtMs: number;
  terminalId: string;
  role: LanTerminalRole;
  label: string;
  reason: string | null;
}

export interface MultiDsHubSnapshot {
  serverTimeMs: number;
  backendId: string;
  platform: 'roborio' | 'systemcore' | 'mixed';
  terminals: MultiDsHubTerminal[];
  alerts: MultiDsHubAlert[];
  safety: {
    globalEstopActive: boolean;
    estopLatchedTeams: RobotId[];
    autoResumeBlocked: boolean;
    estopTriggerCount: number;
    lastEstopBy: MultiDsHubEstopAudit | null;
    masterConnected: boolean;
    masterTerminalId: string | null;
    masterGraceExpired: boolean;
    graceMs: number;
    singleStopEnabled: boolean;
    singleStoppedTeams: RobotId[];
  };
}

export type MultiDsCommand =
  | { type: 'enable'; team: number }
  | { type: 'disable'; team: number }
  | { type: 'estop'; team: number }
  | { type: 'clearEstop'; team: number }
  | { type: 'enableAll' }
  | { type: 'disableAll' }
  | { type: 'estopAll'; reason?: string }
  | { type: 'clearEstopAll'; confirmed: true }
  | { type: 'stopRobot'; team: number; reason?: string }
  | { type: 'clearSingleStop'; team: number; confirmed: true }
  | { type: 'publishProgress'; progress?: MultiDsProgressUpdate; robots?: MultiDsRobotTaskUpdate[] }
  | { type: 'subscribe' }
  | { type: 'uiPing' };

export interface MultiDsState {
  connected: boolean;
  robots: Map<number, MultiDsRobotStatus>;
  hubSnapshot: MultiDsHubSnapshot | null;
}

/**
 * 判定指令是否属于「严格停向（fail-closed）」命令，仅允许此类指令在断连/重连窗口缓冲并在重连后补发。
 * 安全不变量：任何安全放宽/使能类指令（`clearEstop` / `clearEstopAll` / `clearSingleStop` / `enable` / `enableAll`）
 * 严禁跨重连自动补发，防止断连窗口误触解除急停后在新会话自动松闸。
 */
export function isStopDirectedMultiDsCommand(cmd: MultiDsCommand): boolean {
  return (
    cmd.type === 'estop' ||
    cmd.type === 'estopAll' ||
    cmd.type === 'disable' ||
    cmd.type === 'disableAll' ||
    cmd.type === 'stopRobot'
  );
}

/** 将断连期间发出的停向指令按 `(type, team)` 去重入队，非停向/安全放宽指令直接丢弃 */
export function enqueueDisconnectedMultiDsCommand(
  queue: readonly MultiDsCommand[],
  cmd: MultiDsCommand,
  maxLen = 32,
): MultiDsCommand[] {
  if (!isStopDirectedMultiDsCommand(cmd)) return [...queue];
  const next = queue.filter(
    (c) => c.type !== cmd.type || ('team' in c && 'team' in cmd && c.team !== cmd.team),
  );
  next.push(cmd);
  if (next.length > maxLen) next.splice(0, next.length - maxLen);
  return next;
}

export function useMultiDs(opts?: {
  enabled?: boolean;
  port?: number;
}): MultiDsState & { send: (cmd: MultiDsCommand) => void } {
  const enabled = opts?.enabled ?? true;
  const port = opts?.port ?? MULTI_DS_CONTROL_PORT;
  const [connected, setConnected] = useState(false);
  const [robots, setRobots] = useState<Map<number, MultiDsRobotStatus>>(new Map());
  const [hubSnapshot, setHubSnapshot] = useState<MultiDsHubSnapshot | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  /** CONNECTING 期间发出的停向命令缓存（急停绝不能因重连窗口被静默丢弃），onopen 时补发 */
  const pendingRef = useRef<MultiDsCommand[]>([]);

  useEffect(() => {
    if (!enabled) {
      setConnected(false);
      setRobots(new Map());
      setHubSnapshot(null);
      wsRef.current?.close();
      wsRef.current = null;
      return;
    }

    let stopped = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let unsubPing: (() => void) | null = null;

    const connect = (): void => {
      if (stopped) return;
      const ws = new WebSocket(`ws://127.0.0.1:${port}`);
      wsRef.current = ws;

      ws.onopen = () => {
        if (wsRef.current !== ws) return; // StrictMode/Fast Refresh 的旧 socket 迟到事件
        setConnected(true);
        const sendRaw = (m: MultiDsCommand): void => {
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m));
        };
        sendRaw({ type: 'uiPing' });
        sendRaw({ type: 'subscribe' });
        for (const cmd of pendingRef.current.splice(0)) sendRaw(cmd);
        // uiPing 走 Worker 节拍（每 5 拍 = 500ms）：后台标签不再因节流误触发宽限期全停
        unsubPing = subscribeTicks(5, () => sendRaw({ type: 'uiPing' }));
      };
      ws.onmessage = (ev: MessageEvent) => {
        if (wsRef.current !== ws) return;
        if (typeof ev.data !== 'string') return;
        try {
          const msg = JSON.parse(ev.data) as {
            type?: string;
            robots?: MultiDsRobotStatus[];
            snapshot?: MultiDsHubSnapshot;
          };
          if (msg.type === 'status' && Array.isArray(msg.robots)) {
            setRobots(new Map(msg.robots.map((r) => [r.team, r])));
          } else if (msg.type === 'hubSnapshot' && msg.snapshot && typeof msg.snapshot === 'object') {
            setHubSnapshot(msg.snapshot);
          }
        } catch {
          // 忽略坏帧
        }
      };
      ws.onclose = () => {
        if (wsRef.current !== ws) return;
        setConnected(false);
        setRobots(new Map()); // 断连后清空快照，避免显示过期的"运动中"
        setHubSnapshot(null);
        unsubPing?.();
        unsubPing = null;
        wsRef.current = null;
        if (!stopped) reconnectTimer = setTimeout(connect, 1500);
      };
      // onerror 后必有 onclose，走统一重连
    };

    connect();
    return () => {
      stopped = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      unsubPing?.();
      wsRef.current?.close();
    };
  }, [enabled, port]);

  const send = useCallback((cmd: MultiDsCommand): void => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(cmd));
      return;
    }
    // 未连接（含重连窗口）：仅停向命令可缓冲补发；使能与安全放宽类（clearEstop / clearEstopAll / clearSingleStop）
    // 严禁跨重连自动补发，避免重连后向新会话自动松闸或自启动
    if (!isStopDirectedMultiDsCommand(cmd)) return;
    pendingRef.current = enqueueDisconnectedMultiDsCommand(pendingRef.current, cmd, 32);
  }, []);

  return { connected, robots, hubSnapshot, send };
}
