/**
 * OscOutputPanel —— §10.2 舞台灯光/音响 OSC 1.0 时间码输出、QLab 预设与实时报文流监控面板。
 *
 * 架构与安全不变量：
 *  1. 接入会话级常驻 `runtime/oscService` 单例（退化为纯视图控制器）：切至 `perform` 演控页卸载
 *     面板时绝不断开 `osc-udp-bridge` WebSocket、不重置时间码调度器，演出期间 QLab `/panic` 与
 *     时间码全时段不断流；
 *  2. **急停 Fail-Closed**：触发急停或点击急停按钮立即同步锁存并发送 `/roboatc/estop` + QLab `/panic`，
 *     锁存期间阻断一切常规卡点与时间码发送，严禁自动恢复，必须经两步确认显式解除锁存（且解除不发 `/start`）；
 *  3. 支持可选 `collapsible` / `defaultCollapsed` 紧凑折叠卡模式（折叠态仍保持急停按钮与锁存告警可达）；
 *  4. 全部文案通过 `strings` prop（含中文默认表与英文预置表）注入，严格复用中性灰浅/深 CSS token。
 */
import { useEffect, useMemo, useState } from 'react';
import {
  formatOscTimecode,
  validateOscTargetConfig,
  type AudioTrack,
  type OscCueDescriptor,
  type OscShowState,
  type OscTargetConfig,
  type OscTargetPreset,
  type VideoTrackConfig,
} from '@roboatc/field-model';
import {
  getOscService,
  useOscServiceSnapshot,
  type OscMonitorEntry,
  type OscRuntimeService,
} from './runtime/oscService';
import type { Strings } from './ui-strings';
import './replayOsc.css';

export type { OscMonitorEntry };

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
  /** 可选注入独立 OscRuntimeService 实例（缺省使用全局会话级单例） */
  service?: OscRuntimeService;
  /** 可选折叠紧凑卡片模式（用于开演检查页右栏；折叠态仍保持急停按钮与锁存横幅可达） */
  collapsible?: boolean;
  defaultCollapsed?: boolean;
  i18n?: Strings;
  strings?: Partial<OscOutputPanelStrings>;
  compact?: boolean;
}

type MonitorFilter = 'all' | 'cue' | 'estop';

const seededOscServices = new WeakSet<OscRuntimeService>();

function localizeServiceBridgeError(raw: string | null, S: OscOutputPanelStrings): string | null {
  if (!raw) return null;
  if (raw.startsWith('桥接 WebSocket 地址')) return S.errBridgeUrl;
  if (raw.startsWith('无法连接到本地 osc-udp-bridge')) return S.errBridgeConnect;
  if (raw.startsWith('远端 UDP 桥接处于急停锁存态')) return S.errBridgeRemoteLatched;
  const blocked = /^桥接已拦截 (.+?)（原因：(.+?)）$/.exec(raw);
  if (blocked) return S.errBridgeBlocked(blocked[1]!, blocked[2]!);
  return raw;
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
  bridgeUrl: initialBridgeUrl,
  initialTarget,
  onTriggerGlobalEstop,
  service,
  collapsible = false,
  defaultCollapsed = false,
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

  const osc = service ?? getOscService();
  const snap = useOscServiceSnapshot(osc);

  const [collapsed, setCollapsed] = useState<boolean>(Boolean(collapsible && defaultCollapsed));
  const [confirmingUnlock, setConfirmingUnlock] = useState(false);
  const [monitorFilter, setMonitorFilter] = useState<MonitorFilter>('all');
  const [portDraft, setPortDraft] = useState<string | null>(null);
  const portInputValue = portDraft ?? String(snap.target.port);

  // 仅在服务初次启用且尚未被用户操作时应用调用方显式传入的初始 bridgeUrl / target（切页往返绝不覆盖）
  useEffect(() => {
    if (seededOscServices.has(osc)) return;
    seededOscServices.add(osc);
    const cur = osc.getSnapshot();
    if (cur.bridgeStatus === 'offline' && cur.stats.packetsSent === 0) {
      if (initialBridgeUrl !== undefined) osc.setBridgeUrl(initialBridgeUrl);
      if (initialTarget) osc.updateTarget(initialTarget);
    }
  }, [osc, initialBridgeUrl, initialTarget]);

  // 预热懒加载调度器（卸载绝不断开 WebSocket 或销毁调度器）
  useEffect(() => {
    void osc.ensureLoaded().catch(() => {});
  }, [osc]);

  // 同步全局急停回调（保留最新有效回调，卸载时不清除）
  useEffect(() => {
    if (onTriggerGlobalEstop) {
      osc.setGlobalEstopHandler(onTriggerGlobalEstop);
    }
  }, [osc, onTriggerGlobalEstop]);

  // 调度主循环：面板挂载期间同步演出时钟 / 状态 / 卡点 / 上游急停到常驻 oscService
  useEffect(() => {
    if (!snap.outputEnabled && !estopActive) return;
    void osc.tick({
      showId,
      showState,
      showTimeS,
      playing,
      speedScale,
      estopActive,
      cues,
      audioTrack,
      videoTrack,
    });
  }, [
    osc,
    snap.outputEnabled,
    showId,
    showState,
    showTimeS,
    playing,
    speedScale,
    estopActive,
    cues,
    audioTrack,
    videoTrack,
  ]);

  const validatedTarget = useMemo(
    () =>
      validateOscTargetConfig({
        host: snap.target.host,
        port: portInputValue.trim() === '' ? 0 : Number(portInputValue),
        preset: snap.target.preset,
        fps: snap.target.fps,
        timecodeHz: snap.target.timecodeHz,
        useBundles: snap.target.useBundles,
        qlabWorkspaceId: snap.target.qlabWorkspaceId,
      }),
    [snap.target, portInputValue],
  );

  const localizedBridgeError = useMemo(
    () => localizeServiceBridgeError(snap.bridgeError, S),
    [snap.bridgeError, S],
  );

  const applyPreset = (nextPreset: OscTargetPreset) => {
    setPortDraft(null);
    osc.applyPreset(nextPreset);
  };

  const handleEstopPanic = () => {
    setConfirmingUnlock(false);
    osc.triggerEstop({
      reason: 'osc-panel-estop',
      showTimeS,
      showId,
      notifyGlobal: true,
    });
  };

  const handleConfirmClearLatch = () => {
    // 安全不变量：上游仍处于急停态时严禁提前解除 OSC 急停锁存
    if (estopActive) return;
    if (!osc.clearEstopLatch(true, { upstreamEstopActive: estopActive })) return;
    setConfirmingUnlock(false);
  };

  const handleSendTestCue = () => {
    if (snap.estopLatched || !validatedTarget.ok) return;
    void osc.sendTestCue(showTimeS);
  };

  const filteredMonitor = useMemo(() => {
    if (monitorFilter === 'all') return snap.monitorEntries;
    if (monitorFilter === 'estop') return snap.monitorEntries.filter((e) => e.category === 'estop');
    return snap.monitorEntries.filter((e) => e.category === 'cue' || e.category === 'state');
  }, [snap.monitorEntries, monitorFilter]);

  const statusLabel =
    snap.bridgeStatus === 'connected'
      ? S.statusConnected
      : snap.bridgeStatus === 'connecting'
        ? S.statusConnecting
        : S.statusOffline;

  const isCollapsed = collapsible && collapsed;

  return (
    <section
      className={`ro-panel ro-osc-panel${compact ? ' is-compact' : ''}${isCollapsed ? ' is-collapsed' : ''}`}
      data-testid="osc-output-panel"
      aria-label={S.title}
    >
      <header className="ro-head">
        <div className="ro-title-group">
          {collapsible && (
            <button
              type="button"
              className="ro-btn ro-btn-collapse"
              aria-expanded={!isCollapsed}
              aria-label={S.title}
              data-testid="osc-collapse-toggle"
              onClick={() => setCollapsed((v) => !v)}
            >
              {isCollapsed ? '▸' : '▾'}
            </button>
          )}
          <h3 className="ro-title">{S.title}</h3>
          <span
            className={`ro-pill${
              snap.bridgeStatus === 'connected'
                ? ' is-ok'
                : snap.bridgeStatus === 'connecting'
                  ? ' is-warn'
                  : ''
            }`}
            data-testid="osc-bridge-status"
          >
            {statusLabel}
          </span>
          <span className="ro-pill ro-mono" data-testid="osc-timecode-readout">
            {formatOscTimecode(showTimeS, snap.target.fps)}
          </span>
        </div>

        <div className="ro-actions">
          <button
            type="button"
            className={`ro-btn${snap.outputEnabled ? ' is-ok' : ''}`}
            aria-pressed={snap.outputEnabled}
            onClick={() => osc.setOutputEnabled(!snap.outputEnabled)}
            data-testid="osc-output-toggle"
          >
            {snap.outputEnabled ? S.outputEnabled : S.outputPaused}
          </button>
          <button
            type="button"
            className="ro-btn"
            disabled={snap.estopLatched || !validatedTarget.ok}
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

      {/* Fail-Closed 急停锁存告警与两步确认解除（折叠态下依然强制可见） */}
      {snap.estopLatched && (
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

      {!isCollapsed && (
        <>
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
                    className={snap.target.preset === key ? 'is-active' : ''}
                    aria-pressed={snap.target.preset === key}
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
                  value={snap.bridgeUrl}
                  onChange={(e) => osc.setBridgeUrl(e.target.value)}
                />
              </label>
              {snap.bridgeStatus === 'connected' ? (
                <button
                  type="button"
                  className="ro-btn"
                  data-testid="osc-disconnect-btn"
                  onClick={() => osc.disconnectBridge()}
                >
                  {S.disconnectBtn}
                </button>
              ) : (
                <button
                  type="button"
                  className="ro-btn ro-btn-accent"
                  data-testid="osc-connect-btn"
                  onClick={() => osc.connectBridge()}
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
                  value={snap.target.host}
                  onChange={(e) => osc.updateTarget({ host: e.target.value })}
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
                  value={portInputValue}
                  onChange={(e) => {
                    const nextText = e.target.value;
                    setPortDraft(nextText);
                    const n = nextText.trim() === '' ? 0 : Number(nextText);
                    osc.updateTarget({ port: n });
                  }}
                  onBlur={() => {
                    if (snap.target.port > 0) setPortDraft(null);
                  }}
                />
              </label>
            </div>

            {!compact && (
              <div className="ro-track-row">
                <label className="ro-field">
                  <span>{S.fpsLabel}</span>
                  <select
                    className="ro-select"
                    value={snap.target.fps}
                    onChange={(e) => osc.updateTarget({ fps: Number(e.target.value) })}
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
                    value={snap.target.timecodeHz}
                    onChange={(e) => osc.updateTarget({ timecodeHz: Number(e.target.value) })}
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
                    value={snap.target.qlabWorkspaceId}
                    onChange={(e) => osc.updateTarget({ qlabWorkspaceId: e.target.value })}
                  />
                </label>
                <label className="ro-check">
                  <input
                    type="checkbox"
                    checked={snap.target.useBundles}
                    onChange={(e) => osc.updateTarget({ useBundles: e.target.checked })}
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
            {localizedBridgeError && (
              <p className="ro-alert is-warn" role="status">
                {localizedBridgeError}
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
                    snap.stats.packetsSent,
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
                  onClick={() => osc.setMonitorPaused(!snap.monitorPaused)}
                >
                  {snap.monitorPaused ? S.resumeLogBtn : S.pauseLogBtn}
                </button>
                <button
                  type="button"
                  className="ro-btn"
                  onClick={() => osc.clearMonitor()}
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
        </>
      )}
    </section>
  );
}
