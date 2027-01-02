/**
 * RobotLogPullPanel —— §10.6 机器人端 `.wpilog` 日志拉取与复盘挂载独立面板（Wave 1）。
 *
 * 功能要点：
 *  - 选择队号 / LAN(`10.TE.AM.2`) / USB(`172.22.11.2`) / 自定义地址并实时校验输入；
 *  - 经本地 `127.0.0.1` 回环桥接服务列举 roboRIO 远端 `.wpilog`（含大小、时间、远端路径）并一键增量拉取；
 *  - 单文件状态徽章：「待拉取 / 新增 / 已跳过 / 校验失败 / 本地导入」；
 *  - 本机桥接离线时提供「导入本地 .wpilog」直选兜底（客户端校验 WPILOG 魔数并直接解析）；
 *  - 一键「载入回放」（`onOpenInReplay`）与「附入诊断包」（`onAttachToDiagnostics`）回调；
 *  - 严格复用中性灰浅/深 CSS token（ADR-0022，0 硬编码色值，RTL 逻辑属性），文案经 `strings`/`i18n` props 注入。
 */
import { useMemo, useRef, type ChangeEvent } from 'react';
import {
  DEFAULT_RIO_LOG_BRIDGE_URL,
  RIO_USB_HOST,
  formatByteSize,
  formatDurationMs,
  formatLogTimestamp,
  validateBridgeUrl,
  type RioLogItem,
  type RioLogPullPhase,
  type RioTargetMode,
  type WpilogDiagnosticAttachment,
  type WpilogReplayPayload,
} from './rioLogPull';
import { useRioLogPull } from './useRioLogPull';
import type { Strings } from './ui-strings';
import './rioLogPull.css';

export interface RobotLogPullStrings {
  title: string;
  subtitle: string;
  phaseIdle: string;
  phaseListing: string;
  phasePulling: string;
  phaseReady: string;
  phaseError: string;
  bridgeOnlineSsh: string;
  bridgeOnlineMock: string;
  bridgeOffline: string;
  probeBridgeBtn: string;
  listBtn: string;
  pullAllBtn: string;
  pullSelectedBtn: (count: number) => string;
  importLocalBtn: string;
  modeLabel: string;
  modeLan: string;
  modeUsb: string;
  modeCustom: string;
  teamLabel: string;
  customHostLabel: string;
  customHostPh: string;
  bridgeUrlLabel: string;
  targetResolvedLabel: string;
  offlineHint: string;
  emptyList: string;
  colFile: string;
  colSize: string;
  colModified: string;
  colStatus: string;
  colActions: string;
  selectAllLabel: string;
  statusRemote: string;
  statusPulled: string;
  statusSkipped: string;
  statusInvalid: string;
  statusFailed: string;
  statusLocal: string;
  localDirTag: string;
  openReplayBtn: string;
  attachDiagBtn: string;
  attachedDiagBtn: string;
  busyLabel: string;
  summaryBanner: (pulled: number, skipped: number, invalid: number, failed: number) => string;
  rejectedHint: (count: number) => string;
  parsedMeta: (version: string, entries: number, poses: number, duration: string) => string;
  historySummary: (count: number) => string;
  historyEmpty: string;
  clearHistoryBtn: string;
  dismissErrorBtn: string;
}

export const ROBOT_LOG_PULL_STRINGS_ZH: RobotLogPullStrings = {
  title: '机器人端 WPILOG 日志拉取',
  subtitle: '从 roboRIO 增量拉取 .wpilog 或直选本地文件，校验后送入回放与诊断包',
  phaseIdle: '空闲',
  phaseListing: '列举中…',
  phasePulling: '拉取中…',
  phaseReady: '就绪',
  phaseError: '异常',
  bridgeOnlineSsh: '桥接在线 · SSH',
  bridgeOnlineMock: '桥接在线 · 模拟目录',
  bridgeOffline: '桥接离线 · 支持本地直选',
  probeBridgeBtn: '检测桥接',
  listBtn: '列举远端日志',
  pullAllBtn: '一键增量拉取',
  pullSelectedBtn: (count) => `拉取已选 (${count})`,
  importLocalBtn: '导入本地 .wpilog',
  modeLabel: '连接方式',
  modeLan: 'LAN (10.TE.AM.2)',
  modeUsb: `USB (${RIO_USB_HOST})`,
  modeCustom: '自定义地址',
  teamLabel: '队号',
  customHostLabel: '目标地址',
  customHostPh: '如 10.88.10.2 或 roborio-8810-frc.local',
  bridgeUrlLabel: '本机桥接',
  targetResolvedLabel: '拉取目标',
  offlineHint:
    '本地拉取桥接未连接：可运行 `node scripts/rio-log-pull.mjs --port 18710` 启用 roboRIO SSH 拉取，或直接点击「导入本地 .wpilog」进行离线校验与复盘挂载。',
  emptyList: '暂无日志列表。点击「列举远端日志」查询 roboRIO，或点击「导入本地 .wpilog」直接载入。',
  colFile: '文件名与路径',
  colSize: '大小',
  colModified: '修改时间',
  colStatus: '状态',
  colActions: '复盘挂载',
  selectAllLabel: '全选远端日志',
  statusRemote: '待拉取',
  statusPulled: '新增',
  statusSkipped: '已跳过',
  statusInvalid: '校验失败',
  statusFailed: '校验失败',
  statusLocal: '本地导入',
  localDirTag: '本地文件',
  openReplayBtn: '载入回放',
  attachDiagBtn: '附入诊断包',
  attachedDiagBtn: '已附入',
  busyLabel: '处理中…',
  summaryBanner: (pulled, skipped, invalid, failed) =>
    `本次增量拉取完成：新增 ${pulled} · 已跳过 ${skipped} · 校验失败 ${invalid + failed}`,
  rejectedHint: (count) => `安全过滤器已拦截 ${count} 条越界符号链接或非法文件名。`,
  parsedMeta: (version, entries, poses, duration) =>
    `WPILOG v${version} · ${entries} 通道 · ${poses} 位姿 · ${duration}`,
  historySummary: (count) => `拉取与导入记录（最近 ${count} 条）`,
  historyEmpty: '暂无拉取或导入历史',
  clearHistoryBtn: '清空记录',
  dismissErrorBtn: '关闭',
};

export const ROBOT_LOG_PULL_STRINGS_EN: RobotLogPullStrings = {
  title: 'Robot WPILOG Log Pull',
  subtitle: 'Incrementally pull .wpilog files from roboRIO or import locally for replay & diagnostics',
  phaseIdle: 'Idle',
  phaseListing: 'Listing…',
  phasePulling: 'Pulling…',
  phaseReady: 'Ready',
  phaseError: 'Error',
  bridgeOnlineSsh: 'Bridge Online · SSH',
  bridgeOnlineMock: 'Bridge Online · Mock Dir',
  bridgeOffline: 'Bridge Offline · Local Import Ready',
  probeBridgeBtn: 'Check Bridge',
  listBtn: 'List Remote Logs',
  pullAllBtn: 'Pull Incrementally',
  pullSelectedBtn: (count) => `Pull Selected (${count})`,
  importLocalBtn: 'Import Local .wpilog',
  modeLabel: 'Transport',
  modeLan: 'LAN (10.TE.AM.2)',
  modeUsb: `USB (${RIO_USB_HOST})`,
  modeCustom: 'Custom Host',
  teamLabel: 'Team',
  customHostLabel: 'Target Host',
  customHostPh: 'e.g. 10.88.10.2 or roborio-8810-frc.local',
  bridgeUrlLabel: 'Local Bridge',
  targetResolvedLabel: 'Target',
  offlineHint:
    'Local pull bridge is offline. Run `node scripts/rio-log-pull.mjs --port 18710` for roboRIO SSH pull, or use "Import Local .wpilog" directly.',
  emptyList: 'No logs listed yet. Click "List Remote Logs" or "Import Local .wpilog".',
  colFile: 'File & Directory',
  colSize: 'Size',
  colModified: 'Modified',
  colStatus: 'Status',
  colActions: 'Actions',
  selectAllLabel: 'Select all remote logs',
  statusRemote: 'Remote',
  statusPulled: 'New',
  statusSkipped: 'Skipped',
  statusInvalid: 'Invalid',
  statusFailed: 'Failed',
  statusLocal: 'Local',
  localDirTag: 'Local File',
  openReplayBtn: 'Open in Replay',
  attachDiagBtn: 'Attach to Diagnostics',
  attachedDiagBtn: 'Attached',
  busyLabel: 'Working…',
  summaryBanner: (pulled, skipped, invalid, failed) =>
    `Pull complete: ${pulled} new · ${skipped} skipped · ${invalid + failed} failed`,
  rejectedHint: (count) => `Security guard blocked ${count} unsafe symlink(s) or invalid filename(s).`,
  parsedMeta: (version, entries, poses, duration) =>
    `WPILOG v${version} · ${entries} entries · ${poses} poses · ${duration}`,
  historySummary: (count) => `Pull & Import History (${count})`,
  historyEmpty: 'No pull or import records yet',
  clearHistoryBtn: 'Clear',
  dismissErrorBtn: 'Dismiss',
};

/**
 * 从主控制台 `Strings` 字典完整提取 `rioLog*` 多语词条（零遗漏，保证非中文语言零汉字残留）。
 */
export function robotLogPullStringsFromI18n(
  i18n?: Partial<Strings> | Partial<Record<string, unknown>>,
): RobotLogPullStrings {
  if (!i18n) return ROBOT_LOG_PULL_STRINGS_ZH;
  const dict = i18n as Record<string, unknown>;
  const pickStr = (key: string, fallback: string): string =>
    typeof dict[key] === 'string' && (dict[key] as string).trim() !== ''
      ? (dict[key] as string)
      : fallback;
  const base = ROBOT_LOG_PULL_STRINGS_ZH;
  const pullSelectedFn =
    typeof dict.rioLogPullSelectedBtn === 'function'
      ? (dict.rioLogPullSelectedBtn as (count: number) => string)
      : base.pullSelectedBtn;
  const summaryFn =
    typeof dict.rioLogSummaryBanner === 'function'
      ? (pulled: number, skipped: number, invalid: number, failed: number) =>
          (dict.rioLogSummaryBanner as (p: number, s: number, f: number) => string)(
            pulled,
            skipped,
            invalid + failed,
          )
      : base.summaryBanner;
  const rejectedFn =
    typeof dict.rioLogRejectedHint === 'function'
      ? (dict.rioLogRejectedHint as (count: number) => string)
      : base.rejectedHint;
  const parsedMetaFn =
    typeof dict.rioLogParsedMeta === 'function'
      ? (dict.rioLogParsedMeta as (v: string, e: number, p: number, d: string) => string)
      : base.parsedMeta;
  const historySummaryFn =
    typeof dict.rioLogHistorySummary === 'function'
      ? (dict.rioLogHistorySummary as (count: number) => string)
      : base.historySummary;

  const statusInvalid = pickStr('rioLogStatusInvalid', base.statusInvalid);
  return {
    title: pickStr('rioLogTitle', base.title),
    subtitle: pickStr('rioLogSubtitle', base.subtitle),
    phaseIdle: pickStr('rioLogPhaseIdle', base.phaseIdle),
    phaseListing: pickStr('rioLogPhaseListing', base.phaseListing),
    phasePulling: pickStr('rioLogPhasePulling', base.phasePulling),
    phaseReady: pickStr('rioLogPhaseReady', base.phaseReady),
    phaseError: pickStr('rioLogPhaseError', base.phaseError),
    bridgeOnlineSsh: pickStr('rioLogBridgeOnlineSsh', base.bridgeOnlineSsh),
    bridgeOnlineMock: pickStr('rioLogBridgeOnlineMock', base.bridgeOnlineMock),
    bridgeOffline: pickStr('rioLogBridgeOffline', base.bridgeOffline),
    probeBridgeBtn: pickStr('rioLogProbeBridgeBtn', base.probeBridgeBtn),
    listBtn: pickStr('rioLogListBtn', base.listBtn),
    pullAllBtn: pickStr('rioLogPullAllBtn', base.pullAllBtn),
    pullSelectedBtn: pullSelectedFn,
    importLocalBtn: pickStr('rioLogImportLocalBtn', base.importLocalBtn),
    modeLabel: pickStr('rioLogModeLabel', base.modeLabel),
    modeLan: pickStr('rioLogModeLan', base.modeLan),
    modeUsb: pickStr('rioLogModeUsb', base.modeUsb),
    modeCustom: pickStr('rioLogModeCustom', base.modeCustom),
    teamLabel: pickStr('rioLogTeamLabel', base.teamLabel),
    customHostLabel: pickStr('rioLogCustomHostLabel', base.customHostLabel),
    customHostPh: pickStr('rioLogCustomHostPh', base.customHostPh),
    bridgeUrlLabel: pickStr('rioLogBridgeUrlLabel', base.bridgeUrlLabel),
    targetResolvedLabel: pickStr('rioLogTargetResolvedLabel', base.targetResolvedLabel),
    offlineHint: pickStr('rioLogOfflineHint', base.offlineHint),
    emptyList: pickStr('rioLogEmptyList', base.emptyList),
    colFile: pickStr('rioLogColFile', base.colFile),
    colSize: pickStr('rioLogColSize', base.colSize),
    colModified: pickStr('rioLogColModified', base.colModified),
    colStatus: pickStr('rioLogColStatus', base.colStatus),
    colActions: pickStr('rioLogColActions', base.colActions),
    selectAllLabel: pickStr('rioLogSelectAllLabel', base.selectAllLabel),
    statusRemote: pickStr('rioLogStatusRemote', base.statusRemote),
    statusPulled: pickStr('rioLogStatusPulled', base.statusPulled),
    statusSkipped: pickStr('rioLogStatusSkipped', base.statusSkipped),
    statusInvalid,
    statusFailed: statusInvalid,
    statusLocal: pickStr('rioLogStatusLocal', base.statusLocal),
    localDirTag: pickStr('rioLogLocalDirTag', base.localDirTag),
    openReplayBtn: pickStr('rioLogOpenReplayBtn', base.openReplayBtn),
    attachDiagBtn: pickStr('rioLogAttachDiagBtn', base.attachDiagBtn),
    attachedDiagBtn: pickStr('rioLogAttachedDiagBtn', base.attachedDiagBtn),
    busyLabel: pickStr('rioLogBusyLabel', base.busyLabel),
    summaryBanner: summaryFn,
    rejectedHint: rejectedFn,
    parsedMeta: parsedMetaFn,
    historySummary: historySummaryFn,
    historyEmpty: pickStr('rioLogHistoryEmpty', base.historyEmpty),
    clearHistoryBtn: pickStr('rioLogClearHistoryBtn', base.clearHistoryBtn),
    dismissErrorBtn: pickStr('rioLogDismissErrorBtn', base.dismissErrorBtn),
  };
}

export interface RobotLogPullPanelProps {
  initialTeam?: number;
  knownTeams?: readonly number[];
  initialMode?: RioTargetMode;
  bridgeUrl?: string;
  autoProbeHealth?: boolean;
  rememberSession?: boolean;
  attachedDiagNames?: readonly string[];
  attachedDiagBadge?: string | null;
  notice?: string | null;
  fetchImpl?: typeof fetch;
  onOpenInReplay?: (payload: WpilogReplayPayload) => void;
  onAttachToDiagnostics?: (attachment: WpilogDiagnosticAttachment) => void;
  i18n?: Partial<Strings> | Partial<Record<string, unknown>>;
  strings?: Partial<RobotLogPullStrings>;
  compact?: boolean;
  /** 嵌入双栏复盘页时自适应占满栏宽 */
  embedded?: boolean;
}

function phaseLabel(phase: RioLogPullPhase, S: RobotLogPullStrings): string {
  switch (phase) {
    case 'listing':
      return S.phaseListing;
    case 'pulling':
      return S.phasePulling;
    case 'ready':
      return S.phaseReady;
    case 'error':
      return S.phaseError;
    default:
      return S.phaseIdle;
  }
}

function itemStatusInfo(
  status: RioLogItem['status'],
  S: RobotLogPullStrings,
): { label: string; tone: string } {
  switch (status) {
    case 'pulled':
      return { label: S.statusPulled, tone: 'is-ok' };
    case 'skipped':
      return { label: S.statusSkipped, tone: 'is-neutral' };
    case 'invalid':
      return { label: S.statusInvalid, tone: 'is-bad' };
    case 'failed':
      return { label: S.statusFailed, tone: 'is-bad' };
    case 'local':
      return { label: S.statusLocal, tone: 'is-accent' };
    default:
      return { label: S.statusRemote, tone: '' };
  }
}

export function RobotLogPullPanel({
  initialTeam = 8810,
  knownTeams,
  initialMode = 'lan',
  bridgeUrl = DEFAULT_RIO_LOG_BRIDGE_URL,
  autoProbeHealth = false,
  rememberSession = false,
  attachedDiagNames,
  attachedDiagBadge = null,
  notice = null,
  fetchImpl,
  onOpenInReplay,
  onAttachToDiagnostics,
  i18n,
  strings,
  compact = false,
  embedded = false,
}: RobotLogPullPanelProps): JSX.Element {
  const S = useMemo<RobotLogPullStrings>(
    () => ({
      ...robotLogPullStringsFromI18n(i18n),
      ...strings,
    }),
    [i18n, strings],
  );

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const pull = useRioLogPull({
    initialTeam,
    initialMode,
    initialBridgeUrl: bridgeUrl,
    autoProbeHealth,
    rememberSession,
    attachedNamesOverride: attachedDiagNames,
    fetchImpl,
    onOpenInReplay,
    onAttachToDiagnostics,
  });

  const isBusy = pull.phase === 'listing' || pull.phase === 'pulling';
  const canUseBridge = !isBusy && pull.targetError === null && pull.bridgeUrlError === null;
  const remoteEntries = useMemo(
    () => pull.entries.filter((e) => e.source === 'bridge'),
    [pull.entries],
  );
  const allRemoteSelected =
    remoteEntries.length > 0 && pull.selectedNames.length === remoteEntries.length;

  const bridgeBadgeText = pull.bridgeOnline
    ? pull.bridgeHealth?.mode === 'mock'
      ? S.bridgeOnlineMock
      : S.bridgeOnlineSsh
    : S.bridgeOffline;

  const handleLocalFileChange = (ev: ChangeEvent<HTMLInputElement>): void => {
    const picked = ev.target.files?.[0];
    if (picked) {
      void pull.importLocalFile(picked);
    }
    ev.target.value = '';
  };

  return (
    <section
      className={`rlp-panel${compact ? ' is-compact' : ''}${embedded ? ' is-embedded' : ''}`}
      data-testid="rio-log-pull-panel"
      aria-label={S.title}
    >
      <header className="rlp-head">
        <div className="rlp-title-group">
          <h3 className="rlp-title">{S.title}</h3>
          <span
            className={`rlp-pill${
              pull.phase === 'ready'
                ? ' is-ok'
                : pull.phase === 'error'
                  ? ' is-bad'
                  : pull.phase === 'listing' || pull.phase === 'pulling'
                    ? ' is-warn'
                    : ''
            }`}
            data-testid="rio-log-phase-badge"
          >
            {phaseLabel(pull.phase, S)}
          </span>
          <span
            className={`rlp-pill${pull.bridgeOnline ? ' is-ok' : ''}`}
            data-testid="rio-log-bridge-badge"
          >
            {bridgeBadgeText}
          </span>
          {attachedDiagBadge && (
            <span className="rlp-pill is-ok" data-testid="rio-log-attached-count">
              {attachedDiagBadge}
            </span>
          )}
        </div>

        <div className="rlp-actions">
          <button
            type="button"
            className="rlp-btn"
            disabled={isBusy || pull.bridgeUrlError !== null}
            onClick={() => void pull.checkHealth()}
            data-testid="rio-log-probe-btn"
          >
            {S.probeBridgeBtn}
          </button>
          <button
            type="button"
            className="rlp-btn"
            disabled={!canUseBridge}
            onClick={() => void pull.listLogs()}
            data-testid="rio-log-list-btn"
          >
            {S.listBtn}
          </button>
          <button
            type="button"
            className="rlp-btn rlp-btn-accent"
            disabled={!canUseBridge}
            onClick={() => void pull.pullLogs()}
            data-testid="rio-log-pull-btn"
          >
            {pull.selectedNames.length > 0
              ? S.pullSelectedBtn(pull.selectedNames.length)
              : S.pullAllBtn}
          </button>
          <button
            type="button"
            className="rlp-btn"
            disabled={isBusy}
            onClick={() => fileInputRef.current?.click()}
            data-testid="rio-log-local-btn"
          >
            {S.importLocalBtn}
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".wpilog,application/octet-stream"
            className="rlp-hidden-input"
            data-testid="rio-log-local-input"
            onChange={handleLocalFileChange}
          />
        </div>
      </header>

      {!compact && <p className="rlp-subtitle">{S.subtitle}</p>}

      {/* 目标连接配置：LAN 10.TE.AM.2 / USB 172.22.11.2 / 自定义地址 */}
      <div className="rlp-config-card">
        <div className="rlp-row">
          <span className="rlp-label">{S.modeLabel}</span>
          <div className="rlp-seg" role="group" aria-label={S.modeLabel}>
            {(
              [
                ['lan', S.modeLan],
                ['usb', S.modeUsb],
                ['custom', S.modeCustom],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={pull.mode === key ? 'is-active' : ''}
                aria-pressed={pull.mode === key}
                onClick={() => pull.setMode(key)}
                data-testid={`rio-log-mode-${key}`}
              >
                {label}
              </button>
            ))}
          </div>

          {pull.resolvedTarget && (
            <span className="rlp-target-readout rlp-mono" data-testid="rio-log-resolved-target">
              {S.targetResolvedLabel}: lvuser@{pull.resolvedTarget.host}
            </span>
          )}
        </div>

        <div className="rlp-row">
          <label className="rlp-field">
            <span>{S.teamLabel}</span>
            <input
              type="text"
              inputMode="numeric"
              className="rlp-input is-team"
              value={pull.teamText}
              onChange={(e) => pull.setTeamText(e.target.value)}
              data-testid="rio-log-team-input"
            />
          </label>

          {knownTeams && knownTeams.length > 0 && (
            <div className="rlp-team-chips" role="group" aria-label={S.teamLabel}>
              {knownTeams.map((tm) => (
                <button
                  key={tm}
                  type="button"
                  className={`rlp-chip${Number(pull.teamText) === tm ? ' is-active' : ''}`}
                  onClick={() => pull.setTeam(tm)}
                >
                  #{tm}
                </button>
              ))}
            </div>
          )}

          {pull.mode === 'custom' && (
            <label className="rlp-field">
              <span>{S.customHostLabel}</span>
              <input
                type="text"
                className="rlp-input is-host"
                placeholder={S.customHostPh}
                value={pull.customHost}
                onChange={(e) => pull.setCustomHost(e.target.value)}
                data-testid="rio-log-custom-host-input"
              />
            </label>
          )}

          <label className="rlp-field">
            <span>{S.bridgeUrlLabel}</span>
            <input
              type="text"
              className="rlp-input is-bridge"
              value={pull.bridgeUrl}
              onChange={(e) => pull.setBridgeUrl(e.target.value)}
              data-testid="rio-log-bridge-url-input"
            />
          </label>
        </div>

        {(pull.targetError || pull.bridgeUrlError) && (
          <p className="rlp-alert is-bad" role="alert" data-testid="rio-log-validation-error">
            {pull.targetError ?? pull.bridgeUrlError}
          </p>
        )}
      </div>

      {/* 桥接离线时的离线直选提示 */}
      {!pull.bridgeOnline && (
        <p className="rlp-hint" data-testid="rio-log-offline-hint">
          {S.offlineHint}
        </p>
      )}

      {/* 运行错误与本次拉取汇总 */}
      {pull.error && (
        <div className="rlp-alert is-bad rlp-alert-row" role="alert" data-testid="rio-log-error">
          <span>{pull.error}</span>
          <button type="button" className="rlp-btn" onClick={pull.clearError}>
            {S.dismissErrorBtn}
          </button>
        </div>
      )}

      {notice && (
        <p className="rlp-alert is-ok" aria-live="polite" data-testid="rio-log-notice">
          {notice}
        </p>
      )}

      {pull.lastPullSummary && (
        <p className="rlp-alert is-ok" aria-live="polite" data-testid="rio-log-summary">
          {S.summaryBanner(
            pull.lastPullSummary.pulled,
            pull.lastPullSummary.skipped,
            pull.lastPullSummary.invalid,
            pull.lastPullSummary.failed,
          )}
        </p>
      )}

      {pull.rejectedCount > 0 && (
        <p className="rlp-alert is-warn" data-testid="rio-log-rejected-hint">
          {S.rejectedHint(pull.rejectedCount)}
        </p>
      )}

      {/* 远端/本地 WPILOG 列表 */}
      <div className="rlp-list-wrap">
        {pull.entries.length === 0 ? (
          <p className="rlp-empty" data-testid="rio-log-empty">
            {S.emptyList}
          </p>
        ) : (
          <div className="rlp-table" role="table" aria-label={S.title}>
            <div className="rlp-table-head" role="row">
              <div className="rlp-cell-check" role="columnheader">
                <input
                  type="checkbox"
                  aria-label={S.selectAllLabel}
                  checked={allRemoteSelected}
                  disabled={remoteEntries.length === 0}
                  onChange={() => (allRemoteSelected ? pull.clearSelection() : pull.selectAll())}
                />
              </div>
              <div role="columnheader">{S.colFile}</div>
              <div role="columnheader">{S.colSize}</div>
              <div role="columnheader">{S.colModified}</div>
              <div role="columnheader">{S.colStatus}</div>
              <div role="columnheader" className="rlp-cell-end">
                {S.colActions}
              </div>
            </div>

            {pull.entries.map((item) => {
              const st = itemStatusInfo(item.status, S);
              const isSelected = pull.selectedNames.includes(item.name);
              const canMount =
                item.alreadyPulled && item.status !== 'invalid' && item.status !== 'failed';
              const isAttached = pull.attachedNames.includes(item.name);
              const isRowBusy = pull.busyFile === item.name;

              return (
                <div
                  key={item.name}
                  className={`rlp-table-row${
                    item.status === 'invalid' || item.status === 'failed' ? ' is-bad-row' : ''
                  }`}
                  role="row"
                  data-testid={`rio-log-row-${item.name}`}
                >
                  <div className="rlp-cell-check" role="cell">
                    {item.source === 'bridge' ? (
                      <input
                        type="checkbox"
                        checked={isSelected}
                        aria-label={item.name}
                        onChange={() => pull.toggleSelect(item.name)}
                      />
                    ) : (
                      <span className="rlp-local-dot" aria-hidden="true" />
                    )}
                  </div>

                  <div className="rlp-file-meta" role="cell">
                    <div className="rlp-file-primary">
                      <span className="rlp-file-name rlp-mono">{item.name}</span>
                      <span className="rlp-dir-tag rlp-mono">
                        {item.source === 'local-file' ? S.localDirTag : item.remoteDir}
                      </span>
                    </div>
                    {item.summary && (
                      <div className="rlp-file-sub rlp-mono">
                        {S.parsedMeta(
                          item.summary.header.versionLabel,
                          item.summary.entryCount,
                          item.summary.poseSampleCount,
                          formatDurationMs(item.summary.durationMs),
                        )}
                      </div>
                    )}
                    {item.sha256 && (
                      <div className="rlp-file-sub rlp-mono">sha256: {item.sha256.slice(0, 16)}</div>
                    )}
                    {item.error && <div className="rlp-file-err">{item.error}</div>}
                  </div>

                  <div className="rlp-mono rlp-dim" role="cell">
                    {formatByteSize(item.size)}
                  </div>

                  <div className="rlp-mono rlp-dim" role="cell">
                    {formatLogTimestamp(item.mtimeMs)}
                  </div>

                  <div role="cell">
                    <span
                      className={`rlp-status-badge ${st.tone}`}
                      data-testid={`rio-log-status-${item.name}`}
                    >
                      {st.label}
                    </span>
                  </div>

                  <div className="rlp-row-actions" role="cell">
                    <button
                      type="button"
                      className="rlp-btn"
                      disabled={!canMount || isRowBusy}
                      onClick={() => void pull.openInReplay(item.name)}
                      data-testid={`rio-log-open-replay-${item.name}`}
                    >
                      {isRowBusy ? S.busyLabel : S.openReplayBtn}
                    </button>
                    <button
                      type="button"
                      className={`rlp-btn${isAttached ? ' is-ok' : ''}`}
                      disabled={!canMount || isRowBusy}
                      onClick={() => void pull.attachToDiagnostics(item.name)}
                      data-testid={`rio-log-attach-diag-${item.name}`}
                    >
                      {isAttached ? S.attachedDiagBtn : S.attachDiagBtn}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* 有界拉取/导入历史记录（最多 50 条） */}
      <details className="rlp-history">
        <summary className="rlp-history-summary">
          <span>{S.historySummary(pull.history.length)}</span>
          {pull.history.length > 0 && (
            <button
              type="button"
              className="rlp-btn"
              onClick={(ev) => {
                ev.preventDefault();
                pull.clearHistory();
              }}
            >
              {S.clearHistoryBtn}
            </button>
          )}
        </summary>
        {pull.history.length === 0 ? (
          <p className="rlp-empty">{S.historyEmpty}</p>
        ) : (
          <ul className="rlp-history-list" data-testid="rio-log-history-list">
            {pull.history.map((h) => {
              const st = itemStatusInfo(h.status, S);
              return (
                <li key={h.id} className="rlp-history-item">
                  <span className={`rlp-status-badge ${st.tone}`}>{st.label}</span>
                  <span className="rlp-mono rlp-history-file">{h.fileName}</span>
                  <span className="rlp-mono rlp-dim">{formatByteSize(h.size)}</span>
                  <span className="rlp-mono rlp-dim">
                    {h.sha256 ? h.sha256.slice(0, 12) : h.error ?? '--'}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </details>
    </section>
  );
}

function resolveInitialBridgeUrl(explicitUrl?: string): string {
  if (explicitUrl) {
    const checked = validateBridgeUrl(explicitUrl);
    if (checked.ok) return checked.url;
  }
  if (typeof window !== 'undefined') {
    const q = new URLSearchParams(window.location.search).get('rioLogBridge');
    if (q) {
      const checked = validateBridgeUrl(q);
      if (checked.ok) return checked.url;
    }
  }
  return DEFAULT_RIO_LOG_BRIDGE_URL;
}

export interface RobotLogPullSectionProps {
  S: Strings;
  initialTeam?: number;
  knownTeams?: readonly number[];
  bridgeUrl?: string;
  attachedDiagNames?: readonly string[];
  notice?: string | null;
  compact?: boolean;
  embedded?: boolean;
  onOpenInReplay?: (payload: WpilogReplayPayload) => void;
  onAttachToDiagnostics?: (attachment: WpilogDiagnosticAttachment) => void;
}

/** Wave 2 自包含懒加载宿主：供 `App.tsx` 经 `React.lazy` 挂载至 `RecordingsOverviewSection.rioLogPullSlot` */
export function RobotLogPullSection({
  S,
  initialTeam = 8810,
  knownTeams,
  bridgeUrl,
  attachedDiagNames,
  notice = null,
  compact = false,
  embedded = false,
  onOpenInReplay,
  onAttachToDiagnostics,
}: RobotLogPullSectionProps): JSX.Element {
  const resolvedBridge = useMemo(() => resolveInitialBridgeUrl(bridgeUrl), [bridgeUrl]);
  const attachedCount = attachedDiagNames?.length ?? 0;
  return (
    <div
      className={`rlp-section-host${embedded ? ' is-embedded' : ''}`}
      data-testid="rio-log-pull-section"
    >
      <RobotLogPullPanel
        initialTeam={initialTeam}
        knownTeams={knownTeams}
        bridgeUrl={resolvedBridge}
        rememberSession
        attachedDiagNames={attachedDiagNames}
        attachedDiagBadge={attachedCount > 0 ? S.rioLogAttachedCountBadge(attachedCount) : null}
        notice={notice}
        i18n={S}
        compact={compact}
        embedded={embedded}
        onOpenInReplay={onOpenInReplay}
        onAttachToDiagnostics={onAttachToDiagnostics}
      />
    </div>
  );
}

export default RobotLogPullPanel;
