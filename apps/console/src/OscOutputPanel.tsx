/**
 * OscOutputPanel —— §10.2 舞台灯光/音响 OSC 1.0 时间码输出、QLab 预设与实时报文流监控面板。
 *
 * 架构与安全不变量：
 *  1. 内置 `OscTimecodeScheduler` 调度状态机，经本地 WebSocket 连接独立侧车 `scripts/osc-udp-bridge.mjs`
 *     向局域网灯光台 / QLab 输出真实 UDP OSC 1.0 数据报（无桥接时仍支持本地协议预览与演练）；
 *  2. **急停 Fail-Closed**：触发急停或点击急停按钮立即发送 `/roboatc/estop` + QLab `/panic` 并锁存，
 *     锁存期间阻断一切常规卡点与时间码发送，严禁自动恢复，必须经两步确认显式解除锁存（且解除不发 `/start`）；
 *  3. 报文监控队列严格有界（最多保留 80 条），卸载自动断开 WebSocket，零泄漏；
 *  4. 全部文案通过 `strings` prop（含中文默认表与英文预置表）注入，严格复用中性灰浅/深 CSS token。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  LIGHTING_DEFAULT_OSC_PORT,
  OSC_TARGET_PRESETS,
  OscTimecodeScheduler,
  QLAB_DEFAULT_OSC_PORT,
  audioCuesToOscCues,
  buildOscCueMessage,
  buildQlabCueStartMessage,
  encodeOscMessage,
  formatOscMessageSummary,
  formatOscTimecode,
  validateOscTargetConfig,
  videoCuesToOscCues,
  type AudioTrack,
  type OscCueDescriptor,
  type OscMessage,
  type OscShowState,
  type OscTargetConfig,
  type OscTargetPreset,
  type VideoTrackConfig,
} from '@roboatc/field-model';
import type { Strings } from './ui-strings';
import './replayOsc.css';

const MAX_MONITOR_ENTRIES = 80;

export interface OscMonitorEntry {
  seq: number;
  tsMs: number;
  transport: 'udp' | 'local' | 'blocked';
  category: 'timecode' | 'cue' | 'state' | 'estop';
  address: string;
  summary: string;
  bytes: number;
}

export interface OscOutputPanelStrings {
  title: string;
  statusConnected: string;
  statusConnecting: string;
  statusOffline: string;
  outputEnabled: string;
  outputPaused: string;
  bridgeUrlLabel: string;
  connectBtn: string;
  disconnectBtn: string;
  presetLabel: string;
  presetDual: string;
  presetQlab: string;
  presetRoboatc: string;
  hostLabel: string;
  portLabel: string;
  fpsLabel: string;
  hzLabel: string;
  workspaceLabel: string;
  workspacePh: string;
  bundleModeLabel: string;
  testCueBtn: string;
  estopBtn: string;
  estopLatchedBanner: string;
  estopUpstreamHint: string;
  unlockStep1Btn: string;
  unlockConfirmBtn: string;
  unlockCancelBtn: string;
  monitorTitle: string;
  filterAll: string;
  filterCue: string;
  filterEstop: string;
  pauseLogBtn: string;
  resumeLogBtn: string;
  clearLogBtn: string;
  monitorEmpty: string;
  statsReadout: (packets: number, cues: number, estops: number, suppressed: number) => string;
  errBridgeUrl: string;
  errBridgeConnect: string;
  errBridgeRemoteLatched: string;
  errBridgeBlocked: (addr: string, reason: string) => string;
}

export const OSC_OUTPUT_PANEL_STRINGS_ZH: OscOutputPanelStrings = {
  title: 'OSC 1.0 时间码 & QLab 输出',
  statusConnected: 'UDP 桥已连接',
  statusConnecting: '连接桥接中…',
  statusOffline: '仅本地预览（桥接离线）',
  outputEnabled: '输出已开启',
  outputPaused: '输出已暂停',
  bridgeUrlLabel: '桥接 WS',
  connectBtn: '连接桥接',
  disconnectBtn: '断开',
  presetLabel: '输出预设',
  presetDual: '双通道 (RoboATC + QLab)',
  presetQlab: 'QLab 音响/视频',
  presetRoboatc: '灯光台 (/roboatc/*)',
  hostLabel: '目标 IP',
  portLabel: 'UDP 端口',
  fpsLabel: '帧率',
  hzLabel: '发送频率',
  workspaceLabel: 'QLab 工作区',
  workspacePh: '可选',
  bundleModeLabel: '#bundle 打包',
  testCueBtn: '发测试卡点',
  estopBtn: '急停 / QLab /panic',
  estopLatchedBanner: '急停已锁存：已立即发送 /roboatc/estop 与 /panic，禁止自动恢复，须两步确认解除。',
  estopUpstreamHint: '请先在主控台解除全局急停，再两步确认解除 OSC 锁存。',
  unlockStep1Btn: '解除 OSC 急停锁存…',
  unlockConfirmBtn: '确认解除（不自动恢复播放）',
  unlockCancelBtn: '取消',
  monitorTitle: '实时 OSC 报文流',
  filterAll: '全部',
  filterCue: '卡点/状态',
  filterEstop: '仅急停',
  pauseLogBtn: '冻结日志',
  resumeLogBtn: '继续滚动',
  clearLogBtn: '清空',
  monitorEmpty: '暂无 OSC 发送记录',
  statsReadout: (packets, cues, estops, suppressed) =>
    `发包 ${packets} · 卡点 ${cues} · 急停 ${estops}${suppressed > 0 ? ` · 拦截 ${suppressed}` : ''}`,
  errBridgeUrl: '桥接 WebSocket 地址必须以 ws:// 或 wss:// 开头',
  errBridgeConnect: '无法连接到本地 osc-udp-bridge 侧车',
  errBridgeRemoteLatched: '远端 UDP 桥接处于急停锁存态，已同步锁定本地输出（须两步确认解除）',
  errBridgeBlocked: (addr, reason) => `桥接已拦截 ${addr}（原因：${reason}）`,
};

export const OSC_OUTPUT_PANEL_STRINGS_EN: OscOutputPanelStrings = {
  title: 'OSC 1.0 Timecode & QLab Output',
  statusConnected: 'UDP Bridge Linked',
  statusConnecting: 'Connecting…',
  statusOffline: 'Local Preview (Bridge Offline)',
  outputEnabled: 'Output Active',
  outputPaused: 'Output Paused',
  bridgeUrlLabel: 'Bridge WS',
  connectBtn: 'Connect',
  disconnectBtn: 'Disconnect',
  presetLabel: 'Target Preset',
  presetDual: 'Dual (RoboATC + QLab)',
  presetQlab: 'QLab Audio/Video',
  presetRoboatc: 'Lighting (/roboatc/*)',
  hostLabel: 'Target Host',
  portLabel: 'UDP Port',
  fpsLabel: 'FPS',
  hzLabel: 'Rate',
  workspaceLabel: 'QLab Workspace',
  workspacePh: 'Optional',
  bundleModeLabel: '#bundle Framing',
  testCueBtn: 'Send Test Cue',
  estopBtn: 'E-STOP / QLab /panic',
  estopLatchedBanner:
    'E-Stop latched: /roboatc/estop & /panic sent immediately. Auto-resume blocked; two-step confirmation required.',
  estopUpstreamHint: 'Clear global e-stop on the console first before unlocking the OSC latch.',
  unlockStep1Btn: 'Clear OSC E-Stop Latch…',
  unlockConfirmBtn: 'Confirm Clear (No Auto-Resume)',
  unlockCancelBtn: 'Cancel',
  monitorTitle: 'Live OSC Packet Stream',
  filterAll: 'All',
  filterCue: 'Cues / State',
  filterEstop: 'E-Stop Only',
  pauseLogBtn: 'Freeze Log',
  resumeLogBtn: 'Resume Log',
  clearLogBtn: 'Clear',
  monitorEmpty: 'No OSC packets transmitted yet',
  statsReadout: (packets, cues, estops, suppressed) =>
    `Packets ${packets} · Cues ${cues} · E-Stops ${estops}${suppressed > 0 ? ` · Blocked ${suppressed}` : ''}`,
  errBridgeUrl: 'Bridge WebSocket URL must start with ws:// or wss://',
  errBridgeConnect: 'Unable to connect to local osc-udp-bridge sidecar',
  errBridgeRemoteLatched: 'Remote UDP bridge is e-stop latched; local output locked until two-step clear.',
  errBridgeBlocked: (addr, reason) => `Bridge blocked ${addr} (reason: ${reason})`,
};

export function oscOutputPanelStringsFromI18n(S: Strings): OscOutputPanelStrings {
  return {
    title: S.oscTitle,
    statusConnected: S.oscStatusConnected,
    statusConnecting: S.oscStatusConnecting,
    statusOffline: S.oscStatusOffline,
    outputEnabled: S.oscOutputEnabled,
    outputPaused: S.oscOutputPaused,
    bridgeUrlLabel: S.oscBridgeUrlLabel,
    connectBtn: S.oscConnectBtn,
    disconnectBtn: S.oscDisconnectBtn,
    presetLabel: S.oscPresetLabel,
    presetDual: S.oscPresetDual,
    presetQlab: S.oscPresetQlab,
    presetRoboatc: S.oscPresetRoboatc,
    hostLabel: S.oscHostLabel,
    portLabel: S.oscPortLabel,
    fpsLabel: S.oscFpsLabel,
    hzLabel: S.oscHzLabel,
    workspaceLabel: S.oscWorkspaceLabel,
    workspacePh: S.oscWorkspacePh,
    bundleModeLabel: S.oscBundleModeLabel,
    testCueBtn: S.oscTestCueBtn,
    estopBtn: S.oscEstopBtn,
    estopLatchedBanner: S.oscEstopLatchedBanner,
    estopUpstreamHint: S.oscEstopUpstreamHint,
    unlockStep1Btn: S.oscUnlockStep1Btn,
    unlockConfirmBtn: S.oscUnlockConfirmBtn,
    unlockCancelBtn: S.oscUnlockCancelBtn,
    monitorTitle: S.oscMonitorTitle,
    filterAll: S.oscFilterAll,
    filterCue: S.oscFilterCue,
    filterEstop: S.oscFilterEstop,
    pauseLogBtn: S.oscPauseLogBtn,
    resumeLogBtn: S.oscResumeLogBtn,
    clearLogBtn: S.oscClearLogBtn,
    monitorEmpty: S.oscMonitorEmpty,
    statsReadout: S.oscStatsReadout,
    errBridgeUrl: S.oscErrBridgeUrl,
    errBridgeConnect: S.oscErrBridgeConnect,
    errBridgeRemoteLatched: S.oscErrBridgeRemoteLatched,
    errBridgeBlocked: S.oscErrBridgeBlocked,
  };
}

export interface OscOutputPanelProps {
  showId?: string;
  showState?: OscShowState;
  showTimeS?: number;
  playing?: boolean;
  speedScale?: number;
  estopActive?: boolean;
  cues?: readonly OscCueDescriptor[];
  /** 可选直接传入工程音轨/视频轨，在懒分包内自动映射卡点（不膨胀首屏主包） */
  audioTrack?: AudioTrack;
  videoTrack?: VideoTrackConfig;
  bridgeUrl?: string;
  initialTarget?: Partial<OscTargetConfig>;
  onTriggerGlobalEstop?: () => void;
  i18n?: Strings;
  strings?: Partial<OscOutputPanelStrings>;
  compact?: boolean;
}

type BridgeStatus = 'offline' | 'connecting' | 'connected';
type MonitorFilter = 'all' | 'cue' | 'estop';

function classifyOscAddress(address: string): OscMonitorEntry['category'] {
  if (address === '/roboatc/estop' || address === '/panic' || address.endsWith('/panic')) {
    return 'estop';
  }
  if (address === '/roboatc/timecode') return 'timecode';
  if (address === '/roboatc/state') return 'state';
  return 'cue';
}

export function OscOutputPanel({
  showId = 'show',
  showState = 'idle',
  showTimeS = 0,
  playing = false,
  speedScale = 1.0,
  estopActive = false,
  cues,
  audioTrack,
  videoTrack,
  bridgeUrl: initialBridgeUrl = 'ws://127.0.0.1:18320',
  initialTarget,
  onTriggerGlobalEstop,
  i18n,
  strings,
  compact = false,
}: OscOutputPanelProps): JSX.Element {
  const S = useMemo<OscOutputPanelStrings>(
    () => ({
      ...(i18n ? oscOutputPanelStringsFromI18n(i18n) : OSC_OUTPUT_PANEL_STRINGS_ZH),
      ...strings,
    }),
    [i18n, strings],
  );
  const stringsRef = useRef(S);
  stringsRef.current = S;

  const resolvedCues = useMemo<readonly OscCueDescriptor[]>(() => {
    const merged: OscCueDescriptor[] = [];
    if (cues && cues.length > 0) merged.push(...cues);
    if (audioTrack && audioTrack.cues.length > 0) {
      merged.push(...audioCuesToOscCues(audioTrack.cues, audioTrack.offsetS));
    }
    if (videoTrack && videoTrack.cues.length > 0) {
      merged.push(...videoCuesToOscCues(videoTrack.cues, videoTrack.offsetS));
    }
    merged.sort((a, b) => a.showTimeS - b.showTimeS);
    return merged;
  }, [cues, audioTrack, videoTrack]);

  const [bridgeUrl, setBridgeUrl] = useState(initialBridgeUrl);
  const [bridgeStatus, setBridgeStatus] = useState<BridgeStatus>('offline');
  const [bridgeError, setBridgeError] = useState<string | null>(null);
  const [outputEnabled, setOutputEnabled] = useState(true);

  const [host, setHost] = useState(initialTarget?.host ?? '127.0.0.1');
  const [portText, setPortText] = useState(String(initialTarget?.port ?? QLAB_DEFAULT_OSC_PORT));
  const [preset, setPreset] = useState<OscTargetPreset>(initialTarget?.preset ?? 'dual');
  const [fps, setFps] = useState<number>(initialTarget?.fps ?? 30);
  const [timecodeHz, setTimecodeHz] = useState<number>(initialTarget?.timecodeHz ?? 10);
  const [useBundles, setUseBundles] = useState<boolean>(initialTarget?.useBundles ?? false);
  const [qlabWorkspaceId, setQlabWorkspaceId] = useState<string>(initialTarget?.qlabWorkspaceId ?? '');

  const [estopLatched, setEstopLatched] = useState(false);
  const [confirmingUnlock, setConfirmingUnlock] = useState(false);
  const [monitorEntries, setMonitorEntries] = useState<OscMonitorEntry[]>([]);
  const [monitorFilter, setMonitorFilter] = useState<MonitorFilter>('all');
  const [monitorPaused, setMonitorPaused] = useState(false);
  const [statsTick, setStatsTick] = useState(0);

  const schedulerRef = useRef<OscTimecodeScheduler | null>(null);
  if (schedulerRef.current === null) {
    schedulerRef.current = new OscTimecodeScheduler({
      preset,
      fps,
      timecodeHz,
      useBundles,
      qlabWorkspaceId: qlabWorkspaceId || undefined,
    });
  }
  const scheduler = schedulerRef.current;
  const wsRef = useRef<WebSocket | null>(null);
  const logSeqRef = useRef(1);
  const monitorPausedRef = useRef(monitorPaused);
  monitorPausedRef.current = monitorPaused;

  const validatedTarget = useMemo(
    () =>
      validateOscTargetConfig({
        host,
        port: Number(portText),
        preset,
        fps,
        timecodeHz,
        useBundles,
        qlabWorkspaceId,
      }),
    [host, portText, preset, fps, timecodeHz, useBundles, qlabWorkspaceId],
  );

  // 同步调度器参数与远端桥接目标
  useEffect(() => {
    scheduler.updateConfig({
      preset,
      fps,
      timecodeHz,
      useBundles,
      qlabWorkspaceId,
    });
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN && validatedTarget.ok) {
      ws.send(
        JSON.stringify({
          type: 'configure',
          targetHost: validatedTarget.value.host,
          targetPort: validatedTarget.value.port,
        }),
      );
    }
  }, [scheduler, preset, fps, timecodeHz, useBundles, qlabWorkspaceId, validatedTarget]);

  const appendMonitor = useCallback(
    (messages: OscMessage[], packets: Uint8Array[], transport: 'udp' | 'local') => {
      if (messages.length === 0 || monitorPausedRef.current) return;
      const nowMs = Date.now();
      const totalBytes = packets.reduce((acc, p) => acc + p.length, 0);
      const added: OscMonitorEntry[] = messages.map((msg, idx) => ({
        seq: logSeqRef.current++,
        tsMs: nowMs,
        transport,
        category: classifyOscAddress(msg.address),
        address: msg.address,
        summary: formatOscMessageSummary(msg),
        bytes: packets[idx]?.length ?? Math.round(totalBytes / messages.length),
      }));
      setMonitorEntries((prev) => [...added.reverse(), ...prev].slice(0, MAX_MONITOR_ENTRIES));
    },
    [],
  );

  const sendPacketsToBridge = useCallback((packets: Uint8Array[]): 'udp' | 'local' => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      for (const pkt of packets) {
        ws.send(pkt);
      }
      return 'udp';
    }
    return 'local';
  }, []);

  const disconnectBridge = useCallback(() => {
    const ws = wsRef.current;
    wsRef.current = null;
    if (ws) {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    }
    setBridgeStatus('offline');
  }, []);

  const connectBridge = useCallback(() => {
    disconnectBridge();
    setBridgeError(null);
    const trimmed = bridgeUrl.trim();
    if (!/^wss?:\/\/[^\s]+$/.test(trimmed)) {
      setBridgeError(stringsRef.current.errBridgeUrl);
      return;
    }
    setBridgeStatus('connecting');
    try {
      const ws = new WebSocket(trimmed);
      ws.binaryType = 'arraybuffer';
      wsRef.current = ws;

      ws.addEventListener('open', () => {
        if (wsRef.current !== ws) return;
        setBridgeStatus('connected');
        setBridgeError(null);
        if (validatedTarget.ok) {
          ws.send(
            JSON.stringify({
              type: 'configure',
              targetHost: validatedTarget.value.host,
              targetPort: validatedTarget.value.port,
            }),
          );
        }
      });

      ws.addEventListener('message', (ev) => {
        if (typeof ev.data !== 'string') return;
        try {
          const msg = JSON.parse(ev.data) as {
            type?: string;
            error?: string;
            estopLatched?: boolean;
            reason?: string;
            address?: string;
          };
          if (msg.type === 'status') {
            // Fail-Closed：重连到已处于急停锁存态的桥接时，立即同步锁存本地调度器与告警横幅
            if (msg.estopLatched === true) {
              scheduler.latchExternalEstop();
              setEstopLatched(true);
              setConfirmingUnlock(false);
              setBridgeError(stringsRef.current.errBridgeRemoteLatched);
              setStatsTick((n) => n + 1);
            }
          } else if (msg.type === 'blocked') {
            if (msg.reason === 'estop_latched') {
              scheduler.latchExternalEstop();
              setEstopLatched(true);
              setConfirmingUnlock(false);
            }
            const addr = typeof msg.address === 'string' && msg.address ? msg.address : '(unknown)';
            const reason = typeof msg.reason === 'string' && msg.reason ? msg.reason : 'blocked';
            setBridgeError(stringsRef.current.errBridgeBlocked(addr, reason));
            if (!monitorPausedRef.current) {
              const nowMs = Date.now();
              setMonitorEntries((prev) => {
                const idx = prev.findIndex(
                  (e) => e.transport === 'udp' && e.address === addr && nowMs - e.tsMs < 2000,
                );
                if (idx >= 0) {
                  const next = [...prev];
                  const orig = next[idx]!;
                  next[idx] = {
                    ...orig,
                    transport: 'blocked',
                    category: 'estop',
                    summary: `[BLOCKED:${reason}] ${orig.summary}`,
                    bytes: 0,
                  };
                  return next;
                }
                const blockedEntry: OscMonitorEntry = {
                  seq: logSeqRef.current++,
                  tsMs: nowMs,
                  transport: 'blocked',
                  category: 'estop',
                  address: addr,
                  summary: `[BLOCKED:${reason}] ${addr}`,
                  bytes: 0,
                };
                return [blockedEntry, ...prev].slice(0, MAX_MONITOR_ENTRIES);
              });
            }
            setStatsTick((n) => n + 1);
          } else if (msg.type === 'error' && msg.error) {
            setBridgeError(msg.error);
          }
        } catch {
          /* ignore */
        }
      });

      ws.addEventListener('close', () => {
        if (wsRef.current === ws) {
          wsRef.current = null;
          setBridgeStatus('offline');
        }
      });

      ws.addEventListener('error', () => {
        if (wsRef.current === ws) {
          setBridgeError(stringsRef.current.errBridgeConnect);
          setBridgeStatus('offline');
        }
      });
    } catch (err) {
      setBridgeError(err instanceof Error ? err.message : String(err));
      setBridgeStatus('offline');
    }
  }, [bridgeUrl, disconnectBridge, scheduler, validatedTarget]);

  // 组件卸载自动断开 WebSocket
  useEffect(() => disconnectBridge, [disconnectBridge]);

  // 调度主循环：响应演出时钟 / 状态 / 卡点 / 急停
  useEffect(() => {
    if (!outputEnabled && !estopActive) return;
    const out = scheduler.tick({
      showId,
      state: showState,
      showTimeS,
      playing,
      speedScale,
      wallNowMs: Date.now(),
      estopActive,
      cues: resolvedCues,
    });
    const snap = scheduler.getSnapshot();
    setEstopLatched(snap.estopLatched);
    if (out.messages.length > 0) {
      const transport = sendPacketsToBridge(out.packets);
      appendMonitor(out.messages, out.packets, transport);
      setStatsTick((n) => n + 1);
    } else if (out.suppressedByEstop) {
      setStatsTick((n) => n + 1);
    }
  }, [
    appendMonitor,
    estopActive,
    outputEnabled,
    playing,
    resolvedCues,
    scheduler,
    sendPacketsToBridge,
    showId,
    showState,
    showTimeS,
    speedScale,
  ]);

  const applyPreset = (nextPreset: OscTargetPreset) => {
    setPreset(nextPreset);
    const defaultPort =
      nextPreset === 'roboatc' ? LIGHTING_DEFAULT_OSC_PORT : QLAB_DEFAULT_OSC_PORT;
    setPortText(String(defaultPort));
  };

  const handleEstopPanic = () => {
    setConfirmingUnlock(false);
    const out = scheduler.triggerEstop({
      reason: 'osc-panel-estop',
      showTimeS,
      showId,
      wallNowMs: Date.now(),
    });
    setEstopLatched(true);
    const ws = wsRef.current;
    let transport: 'udp' | 'local' = 'local';
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(
        JSON.stringify({
          type: 'estop',
          reason: 'osc-panel-estop',
          showTimeS,
          showId,
          qlabWorkspaceId: qlabWorkspaceId || undefined,
        }),
      );
      transport = 'udp';
    }
    appendMonitor(out.messages, out.packets, transport);
    setStatsTick((n) => n + 1);
    onTriggerGlobalEstop?.();
  };

  const handleConfirmClearLatch = () => {
    // 安全不变量：上游仍处于急停态时严禁提前解除 OSC 急停锁存
    if (estopActive) return;
    if (!scheduler.clearEstopLatch(true)) return;
    setEstopLatched(false);
    setConfirmingUnlock(false);
    setBridgeError(null);
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'clearEstop', confirmed: true }));
    }
    setStatsTick((n) => n + 1);
  };

  const handleSendTestCue = () => {
    if (estopLatched || !validatedTarget.ok) return;
    const presetInfo = OSC_TARGET_PRESETS[preset];
    const msgs: OscMessage[] = [];
    if (presetInfo.sendRoboatcCues) {
      msgs.push(
        buildOscCueMessage({
          id: 'test-1',
          showTimeS,
          kind: 'marker',
          label: 'OSC Test Cue',
          source: 'show',
        }),
      );
    }
    if (presetInfo.sendQlabCues) {
      msgs.push(buildQlabCueStartMessage('test-1', qlabWorkspaceId || undefined));
    }
    const pkts = msgs.map((m) => encodeOscMessage(m));
    const transport = sendPacketsToBridge(pkts);
    appendMonitor(msgs, pkts, transport);
  };

  const snap = scheduler.getSnapshot();
  // statsTick 用于保证快照统计在急停拦截或重置后重渲染
  void statsTick;

  const filteredMonitor = useMemo(() => {
    if (monitorFilter === 'all') return monitorEntries;
    if (monitorFilter === 'estop') return monitorEntries.filter((e) => e.category === 'estop');
    return monitorEntries.filter((e) => e.category === 'cue' || e.category === 'state');
  }, [monitorEntries, monitorFilter]);

  const statusLabel =
    bridgeStatus === 'connected'
      ? S.statusConnected
      : bridgeStatus === 'connecting'
        ? S.statusConnecting
        : S.statusOffline;

  return (
    <section
      className={`ro-panel ro-osc-panel${compact ? ' is-compact' : ''}`}
      data-testid="osc-output-panel"
      aria-label={S.title}
    >
      <header className="ro-head">
        <div className="ro-title-group">
          <h3 className="ro-title">{S.title}</h3>
          <span
            className={`ro-pill${
              bridgeStatus === 'connected'
                ? ' is-ok'
                : bridgeStatus === 'connecting'
                  ? ' is-warn'
                  : ''
            }`}
            data-testid="osc-bridge-status"
          >
            {statusLabel}
          </span>
          <span className="ro-pill ro-mono" data-testid="osc-timecode-readout">
            {formatOscTimecode(showTimeS, fps)}
          </span>
        </div>

        <div className="ro-actions">
          <button
            type="button"
            className={`ro-btn${outputEnabled ? ' is-ok' : ''}`}
            aria-pressed={outputEnabled}
            onClick={() => setOutputEnabled((v) => !v)}
            data-testid="osc-output-toggle"
          >
            {outputEnabled ? S.outputEnabled : S.outputPaused}
          </button>
          <button
            type="button"
            className="ro-btn"
            disabled={estopLatched || !validatedTarget.ok}
            onClick={handleSendTestCue}
            data-testid="osc-test-cue"
          >
            {S.testCueBtn}
          </button>
          <button
            type="button"
            className="ro-btn ro-btn-danger"
            onClick={handleEstopPanic}
            data-testid="osc-estop-panic"
          >
            {S.estopBtn}
          </button>
        </div>
      </header>

      {/* Fail-Closed 急停锁存告警与两步确认解除 */}
      {estopLatched && (
        <div className="ro-estop-banner" role="alert" data-testid="osc-estop-latched">
          <span>{S.estopLatchedBanner}</span>
          <div className="ro-actions">
            {!confirmingUnlock ? (
              <button
                type="button"
                className="ro-btn"
                disabled={estopActive}
                title={estopActive ? S.estopUpstreamHint : undefined}
                onClick={() => setConfirmingUnlock(true)}
                data-testid="osc-unlock-step1"
              >
                {S.unlockStep1Btn}
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className="ro-btn ro-btn-warn"
                  disabled={estopActive}
                  title={estopActive ? S.estopUpstreamHint : undefined}
                  onClick={handleConfirmClearLatch}
                  data-testid="osc-unlock-confirm"
                >
                  {S.unlockConfirmBtn}
                </button>
                <button
                  type="button"
                  className="ro-btn"
                  onClick={() => setConfirmingUnlock(false)}
                >
                  {S.unlockCancelBtn}
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {/* 预设与目标配置 */}
      <div className="ro-osc-config">
        <div className="ro-track-row">
          <span className="ro-field-label">{S.presetLabel}</span>
          <div className="ro-seg" role="group" aria-label={S.presetLabel}>
            {(
              [
                ['dual', S.presetDual],
                ['qlab', S.presetQlab],
                ['roboatc', S.presetRoboatc],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={preset === key ? 'is-active' : ''}
                aria-pressed={preset === key}
                onClick={() => applyPreset(key)}
                data-testid={`osc-preset-${key}`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="ro-track-row">
          <label className="ro-field">
            <span>{S.bridgeUrlLabel}</span>
            <input
              type="text"
              className="ro-text-input"
              data-testid="osc-bridge-url-input"
              value={bridgeUrl}
              onChange={(e) => setBridgeUrl(e.target.value)}
            />
          </label>
          {bridgeStatus === 'connected' ? (
            <button
              type="button"
              className="ro-btn"
              data-testid="osc-disconnect-btn"
              onClick={disconnectBridge}
            >
              {S.disconnectBtn}
            </button>
          ) : (
            <button
              type="button"
              className="ro-btn ro-btn-accent"
              data-testid="osc-connect-btn"
              onClick={connectBridge}
            >
              {S.connectBtn}
            </button>
          )}
          <label className="ro-field">
            <span>{S.hostLabel}</span>
            <input
              type="text"
              className="ro-text-input is-short"
              data-testid="osc-host-input"
              value={host}
              onChange={(e) => setHost(e.target.value)}
            />
          </label>
          <label className="ro-field">
            <span>{S.portLabel}</span>
            <input
              type="number"
              className="ro-num-input"
              data-testid="osc-port-input"
              min={1}
              max={65535}
              value={portText}
              onChange={(e) => setPortText(e.target.value)}
            />
          </label>
        </div>

        {!compact && (
          <div className="ro-track-row">
            <label className="ro-field">
              <span>{S.fpsLabel}</span>
              <select
                className="ro-select"
                value={fps}
                onChange={(e) => setFps(Number(e.target.value))}
              >
                {[24, 25, 29.97, 30, 60].map((v) => (
                  <option key={v} value={v}>
                    {v} fps
                  </option>
                ))}
              </select>
            </label>
            <label className="ro-field">
              <span>{S.hzLabel}</span>
              <select
                className="ro-select"
                value={timecodeHz}
                onChange={(e) => setTimecodeHz(Number(e.target.value))}
              >
                {[5, 10, 20, 30].map((v) => (
                  <option key={v} value={v}>
                    {v} Hz
                  </option>
                ))}
              </select>
            </label>
            <label className="ro-field">
              <span>{S.workspaceLabel}</span>
              <input
                type="text"
                className="ro-text-input is-short"
                placeholder={S.workspacePh}
                value={qlabWorkspaceId}
                onChange={(e) => setQlabWorkspaceId(e.target.value)}
              />
            </label>
            <label className="ro-check">
              <input
                type="checkbox"
                checked={useBundles}
                onChange={(e) => setUseBundles(e.target.checked)}
              />
              <span>{S.bundleModeLabel}</span>
            </label>
          </div>
        )}

        {!validatedTarget.ok && (
          <p className="ro-alert is-bad" role="alert">
            {validatedTarget.error}
          </p>
        )}
        {bridgeError && (
          <p className="ro-alert is-warn" role="status">
            {bridgeError}
          </p>
        )}
      </div>

      {/* 实时报文流监控 */}
      <div className="ro-monitor" data-testid="osc-packet-monitor">
        <div className="ro-monitor-head">
          <div className="ro-title-group">
            <span className="ro-field-label">{S.monitorTitle}</span>
            <span className="ro-pill ro-mono">
              {S.statsReadout(
                snap.stats.packetsBuilt,
                snap.stats.cuesSent,
                snap.stats.estopsSent,
                snap.stats.suppressedByEstop,
              )}
            </span>
          </div>
          <div className="ro-actions">
            <div className="ro-seg" role="group" aria-label={S.monitorTitle}>
              {(
                [
                  ['all', S.filterAll],
                  ['cue', S.filterCue],
                  ['estop', S.filterEstop],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  className={monitorFilter === key ? 'is-active' : ''}
                  aria-pressed={monitorFilter === key}
                  onClick={() => setMonitorFilter(key)}
                >
                  {label}
                </button>
              ))}
            </div>
            <button
              type="button"
              className="ro-btn"
              onClick={() => setMonitorPaused((p) => !p)}
            >
              {monitorPaused ? S.resumeLogBtn : S.pauseLogBtn}
            </button>
            <button
              type="button"
              className="ro-btn"
              onClick={() => setMonitorEntries([])}
            >
              {S.clearLogBtn}
            </button>
          </div>
        </div>

        <div className="ro-monitor-list" role="log" aria-live="polite">
          {filteredMonitor.length === 0 ? (
            <p className="ro-muted-hint">{S.monitorEmpty}</p>
          ) : (
            filteredMonitor.map((entry) => (
              <div key={entry.seq} className={`ro-monitor-row cat-${entry.category}`}>
                <span className="ro-mono ro-dim">
                  {new Date(entry.tsMs).toISOString().slice(11, 23)}
                </span>
                <span className={`ro-tag trans-${entry.transport}`}>
                  {entry.transport.toUpperCase()}
                </span>
                <code className="ro-mono ro-monitor-summary">{entry.summary}</code>
                <span className="ro-mono ro-dim">{entry.bytes}B</span>
              </div>
            ))
          )}
        </div>
      </div>
    </section>
  );
}
