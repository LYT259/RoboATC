/**
 * useLanMonitor —— `@roboatc/multi-ds` 5900 局域网多机位监看与全终端急停 WebSocket 客户端（§10.10 / §10.26）。
 *
 * 严格遵循 `@roboatc/show-protocol` `lan-monitor.ts` 线协议：
 *  - 连接建立即发送 `lan.hello`（携带角色、terminalId、displayName 与 pairingToken）；
 *  - 收到 `lan.welcome`（authorized）后经 Worker 节拍（tick-source）按服务端 `heartbeatIntervalMs`
 *    定期发 `lan.heartbeat` 并根据 `lan.heartbeat.ack` 测算实时 RTT（后台标签页不断联）；
 *  - 实时接收 `lan.snapshot` / `lan.alert` / `lan.estop.ack` / `lan.error` 并通过协议守卫校验；
 *  - 任意已接入终端随时一键发送 `lan.estop.trigger`（`scope: 'all'`，无视选中单机），重连窗口内缓冲急停不丢失；
 *  - 仅主控（master）经显式二次确认可发送 `lan.estop.clear`（`confirmed: true`）。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  LAN_HEARTBEAT_INTERVAL_MS,
  LAN_HEARTBEAT_TIMEOUT_MS,
  LAN_MONITOR_DEFAULT_PORT,
  LAN_MONITOR_PROTOCOL_VERSION,
  validateLanClientMessage,
  validateLanServerMessage,
  type LanClientMessage,
  type LanMonitorAlert,
  type LanMonitorSnapshot,
  type LanServerMessage,
  type LanTerminalPermissions,
  type LanTerminalRole,
  type RobotId,
} from '@roboatc/show-protocol';
import { subscribeTicks } from './tick-source';

export type LanConnectionStatus = 'idle' | 'connecting' | 'connected' | 'rejected' | 'disconnected';

export interface LanBootstrapParams {
  role?: 'master' | 'director' | 'backstage';
  dataSource?: 'mock' | 'live';
  lanUrl?: string;
  lanToken?: string;
  lanAutoConnect?: boolean;
  terminalId?: string;
  terminalName?: string;
  view?: 'project' | 'perform' | 'robots' | 'checks' | 'review';
  performView?: 'radar' | '2d' | '3d';
  dsPort?: number;
}

const LAN_URL_STORAGE_KEY = 'roboatc.lan.url.v1';

/** 从 URL query 读取可选多机位启动参数（支持多窗口 / 跨机直连与 E2E） */
export function readLanBootstrapParams(): LanBootstrapParams {
  if (typeof window === 'undefined') return {};
  try {
    const sp = new URLSearchParams(window.location.search);
    const rawRole = sp.get('lanRole') ?? sp.get('role');
    const role =
      rawRole === 'master' || rawRole === 'director' || rawRole === 'backstage'
        ? rawRole
        : undefined;
    const rawSrc = sp.get('dataSource');
    const dataSource = rawSrc === 'mock' || rawSrc === 'live' ? rawSrc : undefined;
    const lanUrl = sp.get('lanUrl') ?? undefined;
    const lanToken = sp.get('lanToken') ?? undefined;
    const lanAutoConnect =
      sp.get('lanAutoConnect') === '1' ||
      sp.get('lanAutoConnect') === 'true' ||
      (lanUrl !== undefined && lanToken !== undefined);
    const terminalId = sp.get('terminalId') ?? undefined;
    const terminalName = sp.get('terminalName') ?? undefined;
    const rawView = sp.get('view');
    const view =
      rawView === 'project' ||
      rawView === 'perform' ||
      rawView === 'robots' ||
      rawView === 'checks' ||
      rawView === 'review'
        ? rawView
        : rawView === 'stage' || rawView === 'radar'
          ? 'perform'
          : undefined;
    const rawPerform = sp.get('performView');
    const performView =
      rawPerform === 'radar' || rawPerform === '2d' || rawPerform === '3d'
        ? rawPerform
        : undefined;
    const rawDsPort = sp.get('dsPort');
    const dsPortNum = rawDsPort ? Number(rawDsPort) : NaN;
    const dsPort = Number.isInteger(dsPortNum) && dsPortNum > 0 && dsPortNum <= 65535 ? dsPortNum : undefined;
    return {
      role,
      dataSource,
      lanUrl,
      lanToken,
      lanAutoConnect,
      terminalId,
      terminalName,
      view,
      performView,
      dsPort,
    };
  } catch {
    return {};
  }
}

export function defaultLanMonitorUrl(): string {
  try {
    const saved = localStorage.getItem(LAN_URL_STORAGE_KEY);
    if (saved && saved.trim()) return saved.trim();
  } catch {
    /* ignore */
  }
  const host =
    typeof window !== 'undefined' && window.location.hostname
      ? window.location.hostname
      : '127.0.0.1';
  return `ws://${host}:${LAN_MONITOR_DEFAULT_PORT}`;
}

export function normalizeLanWsUrl(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return `ws://127.0.0.1:${LAN_MONITOR_DEFAULT_PORT}`;
  if (/^wss?:\/\//i.test(trimmed)) return trimmed;
  return `ws://${trimmed}`;
}

/** 判定 5900 局域网链路是否已超过心跳静默超时阈值（Issue #22） */
export function isLanHeartbeatTimedOut(
  lastInboundAtMs: number,
  nowMs: number,
  timeoutMs: number,
): boolean {
  if (!Number.isFinite(lastInboundAtMs) || !Number.isFinite(nowMs) || !Number.isFinite(timeoutMs)) {
    return false;
  }
  if (timeoutMs <= 0) return false;
  return nowMs - lastInboundAtMs > timeoutMs;
}

export interface UseLanMonitorOptions {
  enabled: boolean;
  url: string;
  pairingToken: string;
  role: LanTerminalRole;
  terminalId: string;
  displayName: string;
  onAlert?: (alert: LanMonitorAlert) => void;
  onEstopAck?: (ack: Extract<LanServerMessage, { type: 'lan.estop.ack' }>) => void;
}

export interface LanMonitorClientApi {
  status: LanConnectionStatus;
  error: string | null;
  rttMs: number | null;
  permissions: LanTerminalPermissions | null;
  masterTerminalId: string | null;
  snapshot: LanMonitorSnapshot | null;
  protocolIssueCount: number;
  requestSnapshot: () => void;
  triggerGlobalEstop: (reason?: string, selectedRobotIgnored?: RobotId) => boolean;
  clearGlobalEstop: () => boolean;
}

export function useLanMonitor(opts: UseLanMonitorOptions): LanMonitorClientApi {
  const { enabled, url, pairingToken, role, terminalId, displayName } = opts;
  const [status, setStatus] = useState<LanConnectionStatus>('idle');
  const [error, setError] = useState<string | null>(null);
  const [rttMs, setRttMs] = useState<number | null>(null);
  const [permissions, setPermissions] = useState<LanTerminalPermissions | null>(null);
  const [masterTerminalId, setMasterTerminalId] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<LanMonitorSnapshot | null>(null);
  const [protocolIssueCount, setProtocolIssueCount] = useState<number>(0);

  const wsRef = useRef<WebSocket | null>(null);
  const authorizedRef = useRef(false);
  const seqRef = useRef(1);
  const reqSeqRef = useRef(1);
  const pendingEstopRef = useRef<LanClientMessage[]>([]);
  const onAlertRef = useRef(opts.onAlert);
  onAlertRef.current = opts.onAlert;
  const onEstopAckRef = useRef(opts.onEstopAck);
  onEstopAckRef.current = opts.onEstopAck;

  // 持久化 URL（令牌不落盘到 localStorage，防止本地明文长期残留）
  useEffect(() => {
    if (!url.trim()) return;
    try {
      localStorage.setItem(LAN_URL_STORAGE_KEY, url.trim());
    } catch {
      /* ignore */
    }
  }, [url]);

  const sendValidated = useCallback((ws: WebSocket | null, msg: LanClientMessage): boolean => {
    const errs = validateLanClientMessage(msg);
    if (errs.length > 0) {
      setProtocolIssueCount((c) => c + errs.length);
      return false;
    }
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(msg));
    return true;
  }, []);

  useEffect(() => {
    if (!enabled) {
      authorizedRef.current = false;
      wsRef.current?.close();
      wsRef.current = null;
      setStatus('idle');
      setError(null);
      setRttMs(null);
      setPermissions(null);
      setMasterTerminalId(null);
      setSnapshot(null);
      return;
    }

    let stopped = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let unsubHeartbeat: (() => void) | null = null;
    let rejectedFatal = false;
    let lastInboundAtMs = Date.now();
    let heartbeatTimeoutMs: number = LAN_HEARTBEAT_TIMEOUT_MS;

    const connect = (): void => {
      if (stopped) return;
      authorizedRef.current = false;
      setStatus('connecting');
      setError(null);

      let ws: WebSocket;
      try {
        ws = new WebSocket(normalizeLanWsUrl(url));
      } catch (e) {
        setStatus('disconnected');
        setError(e instanceof Error ? e.message : String(e));
        reconnectTimer = setTimeout(connect, 2000);
        return;
      }
      wsRef.current = ws;

      ws.onopen = () => {
        if (wsRef.current !== ws) return;
        const hello: LanClientMessage = {
          type: 'lan.hello',
          protocolVersion: LAN_MONITOR_PROTOCOL_VERSION,
          terminal: {
            terminalId,
            displayName,
            role,
          },
          ...(pairingToken.trim() ? { pairingToken: pairingToken.trim() } : {}),
        };
        sendValidated(ws, hello);
      };

      ws.onmessage = (ev: MessageEvent) => {
        if (wsRef.current !== ws) return;
        if (typeof ev.data !== 'string') return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(ev.data);
        } catch {
          return;
        }
        const errs = validateLanServerMessage(parsed);
        if (errs.length > 0) {
          setProtocolIssueCount((c) => c + errs.length);
          return;
        }
        const msg = parsed as LanServerMessage;
        lastInboundAtMs = Date.now();
        switch (msg.type) {
          case 'lan.welcome': {
            if (msg.authState === 'authorized') {
              authorizedRef.current = true;
              lastInboundAtMs = Date.now();
              heartbeatTimeoutMs = Math.max(
                500,
                Number.isFinite(msg.heartbeatTimeoutMs) && msg.heartbeatTimeoutMs > 0
                  ? msg.heartbeatTimeoutMs
                  : LAN_HEARTBEAT_TIMEOUT_MS,
              );
              setStatus('connected');
              setError(null);
              setPermissions(msg.permissions);
              setMasterTerminalId(msg.masterTerminalId);

              // 补发连接期间排队的紧急急停帧（急停绝不丢失）
              for (const queued of pendingEstopRef.current.splice(0)) {
                sendValidated(ws, queued);
              }
              // 立即请求首帧完整快照
              sendValidated(ws, { type: 'lan.snapshot.request', terminalId });

              // 启动基于 Worker 节拍的 lan.heartbeat 与静默断链监测（每拍 100ms，Issue #22）
              unsubHeartbeat?.();
              const intervalTicks = Math.max(
                2,
                Math.round((msg.heartbeatIntervalMs || LAN_HEARTBEAT_INTERVAL_MS) / 100),
              );
              const sendHb = () => {
                if (wsRef.current !== ws || ws.readyState !== WebSocket.OPEN) return;
                const nowMs = Date.now();
                if (isLanHeartbeatTimedOut(lastInboundAtMs, nowMs, heartbeatTimeoutMs)) {
                  setError('heartbeat_timeout');
                  ws.close(4000, 'heartbeat timeout');
                  return;
                }
                sendValidated(ws, {
                  type: 'lan.heartbeat',
                  terminalId,
                  sentAtMs: nowMs,
                  seq: seqRef.current++,
                });
              };
              sendHb();
              unsubHeartbeat = subscribeTicks(intervalTicks, sendHb);
            } else if (msg.authState === 'rejected') {
              authorizedRef.current = false;
              rejectedFatal = true;
              setStatus('rejected');
              setError(msg.rejectReason ?? 'pairing_rejected');
              setPermissions(null);
            }
            break;
          }
          case 'lan.heartbeat.ack': {
            const delta = Date.now() - msg.echoSentAtMs;
            if (delta >= 0 && delta < 60_000) setRttMs(delta);
            break;
          }
          case 'lan.snapshot': {
            setSnapshot(msg.snapshot);
            break;
          }
          case 'lan.estop.ack': {
            onEstopAckRef.current?.(msg);
            break;
          }
          case 'lan.alert': {
            onAlertRef.current?.(msg.alert);
            break;
          }
          case 'lan.error': {
            setError(`${msg.code}: ${msg.message}`);
            break;
          }
        }
      };

      ws.onclose = (ev: CloseEvent) => {
        if (wsRef.current !== ws) return;
        authorizedRef.current = false;
        unsubHeartbeat?.();
        unsubHeartbeat = null;
        wsRef.current = null;
        if (rejectedFatal || ev.code === 4401 || ev.code === 4403) {
          setStatus('rejected');
          if (ev.reason) setError((prev) => prev ?? ev.reason);
          return;
        }
        setStatus('disconnected');
        if (ev.code === 4000) setError((prev) => prev ?? 'heartbeat_timeout');
        if (!stopped) reconnectTimer = setTimeout(connect, 1500);
      };
    };

    connect();
    return () => {
      stopped = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      unsubHeartbeat?.();
      wsRef.current?.close();
      wsRef.current = null;
    };
  }, [displayName, enabled, pairingToken, role, sendValidated, terminalId, url]);

  const requestSnapshot = useCallback((): void => {
    const ws = wsRef.current;
    if (!ws || !authorizedRef.current) return;
    sendValidated(ws, { type: 'lan.snapshot.request', terminalId });
  }, [sendValidated, terminalId]);

  const triggerGlobalEstop = useCallback(
    (reason = 'lan_monitor_global_estop', selectedRobotIgnored?: RobotId): boolean => {
      const msg: LanClientMessage = {
        type: 'lan.estop.trigger',
        requestId: `lan-estop-${terminalId}-${reqSeqRef.current++}`,
        scope: 'all',
        sourceTerminalId: terminalId,
        sourceRole: role,
        triggeredAtMs: Date.now(),
        reason,
        ...(selectedRobotIgnored !== undefined ? { selectedRobotIgnored } : {}),
      };
      if (wsRef.current && authorizedRef.current && wsRef.current.readyState === WebSocket.OPEN) {
        return sendValidated(wsRef.current, msg);
      }
      // 重连窗口内缓存急停，连上立刻补发
      pendingEstopRef.current.push(msg);
      if (pendingEstopRef.current.length > 8) pendingEstopRef.current.shift();
      return false;
    },
    [role, sendValidated, terminalId],
  );

  const clearGlobalEstop = useCallback((): boolean => {
    if (role !== 'master') return false;
    const ws = wsRef.current;
    if (!ws || !authorizedRef.current || ws.readyState !== WebSocket.OPEN) return false;
    const msg: LanClientMessage = {
      type: 'lan.estop.clear',
      requestId: `lan-estop-clr-${terminalId}-${reqSeqRef.current++}`,
      sourceTerminalId: terminalId,
      sourceRole: 'master',
      confirmed: true,
      issuedAtMs: Date.now(),
    };
    return sendValidated(ws, msg);
  }, [role, sendValidated, terminalId]);

  return {
    status,
    error,
    rttMs,
    permissions,
    masterTerminalId,
    snapshot,
    protocolIssueCount,
    requestSnapshot,
    triggerGlobalEstop,
    clearGlobalEstop,
  };
}
