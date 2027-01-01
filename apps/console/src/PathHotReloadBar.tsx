/**
 * PathHotReloadBar —— §9.2 排练期路径热重载状态条 / 提示卡（Wave 1 独立可懒加载组件）。
 *
 * 设计要点：
 *  - 紧凑展示：监听文件数、安全门状态、待应用 diff 摘要（航点/时长/起终点漂移/最大速度/
 *    膨胀 OBB-SAT 干涉 before→after / 舞台四区合规性）、新干涉红牌警告、安全门拦截原因与
 *    一键应用 / 回滚上一版 / 忽略操作；
 *  - 严格复用全局中性灰浅/深主题 CSS token（ADR-0022，0 硬编码 hex，RTL 逻辑属性）；
 *  - 全部文案通过 `strings` / `i18n` props 注入并提供完整中文默认表与英文预置表，
 *    Wave 2 可直接通过 `React.lazy` 挂载并接入控制台 10 语词典。
 */
import { useEffect, useRef, useState } from 'react';
import {
  HOT_RELOAD_GATE_REASON_LABELS_ZH,
  HOT_RELOAD_PENDING_NOTICE_ZH,
  shortFingerprint,
  type HotReloadGateBlockReason,
  type HotReloadPathDiff,
} from '@roboatc/field-model';
import {
  usePathHotReload,
  type HotReloadApplyMode,
  type PathHotReloadApi,
  type PathHotReloadSnapshot,
  type UsePathHotReloadOptions,
} from './usePathHotReload';
import type { Strings } from './ui-strings';
import './pathHotReload.css';

/* ============================================================
 * 可注入多语言文案表（中文默认 + 英文预置）
 * ============================================================ */

export interface PathHotReloadBarStrings {
  title: string;
  watchingCount: (count: number) => string;
  watchingEmpty: string;
  pendingCount: (count: number) => string;
  targetTeamLabel: string;
  watchFileBtn: string;
  manualCheckBtn: string;
  pollNowBtn: string;
  modeManual: string;
  modeAutoIdleOnly: string;
  gateReady: string;
  gateBlockedPrefix: string;
  gateBlockedNotice: string;
  gateReasonLabels: Record<HotReloadGateBlockReason, string>;
  metricWaypoints: string;
  metricDuration: string;
  metricDrift: string;
  metricMaxSpeed: string;
  metricInterference: string;
  metricZones: string;
  zoneCompliant: string;
  zoneViolation: (count: number) => string;
  newRiskTitle: string;
  newInterferenceDetail: (pairsText: string) => string;
  newZoneDetail: (msg: string) => string;
  applyBtn: string;
  applyAllBtn: string;
  dismissBtn: string;
  rollbackBtn: string;
  removeWatchBtn: string;
  clearErrorsBtn: string;
  rollbackHint: (robot: number, filename: string, summary: string) => string;
  corruptRejectedTitle: (filename: string, code: string) => string;
  corruptPreservedNote: string;
  deferredFromAutoBadge: string;
  settingsAttachedBadge: string;
  fsUnsupportedHint: string;
}

export const PATH_HOT_RELOAD_STRINGS_ZH: PathHotReloadBarStrings = {
  title: '路径热重载',
  watchingCount: (count) => `监听 ${count} 个文件`,
  watchingEmpty: '未监听外部路径',
  pendingCount: (count) => `${count} 项待应用`,
  targetTeamLabel: '目标队号',
  watchFileBtn: '监听外部文件',
  manualCheckBtn: '手动导入检测',
  pollNowBtn: '立即检查',
  modeManual: '手动应用',
  modeAutoIdleOnly: '自动应用（仅空闲）',
  gateReady: '安全门就绪 · 空闲可应用',
  gateBlockedPrefix: '安全门拦截：',
  gateBlockedNotice: HOT_RELOAD_PENDING_NOTICE_ZH,
  gateReasonLabels: { ...HOT_RELOAD_GATE_REASON_LABELS_ZH },
  metricWaypoints: '航点数',
  metricDuration: '总时长',
  metricDrift: '起 / 终点漂移',
  metricMaxSpeed: '最大速度',
  metricInterference: '膨胀 OBB-SAT 干涉',
  metricZones: '舞台四区安全区',
  zoneCompliant: '全部合规',
  zoneViolation: (count) => `违例 (${count})`,
  newRiskTitle: '高风险红牌：新版路径引入新增干涉或安全区违例',
  newInterferenceDetail: (pairsText) => `新增/恶化干涉车对：${pairsText}`,
  newZoneDetail: (msg) => `安全区复核告警：${msg}`,
  applyBtn: '一键应用',
  applyAllBtn: '全部应用',
  dismissBtn: '忽略',
  rollbackBtn: '回滚上一版',
  removeWatchBtn: '停止监听',
  clearErrorsBtn: '清除报错',
  rollbackHint: (robot, filename, summary) =>
    `最近应用 #${robot}（${filename}）· ${summary}`,
  corruptRejectedTitle: (filename, code) =>
    `已拒收损坏/非法路径 ${filename} [${code}]`,
  corruptPreservedNote: '已完整保留上一版已知良好路径（未覆盖）',
  deferredFromAutoBadge: '自动模式已挂起',
  settingsAttachedBadge: '含 settings.json',
  fsUnsupportedHint: '当前浏览器不支持持续句柄监听，请使用「手动导入检测」',
};

export const PATH_HOT_RELOAD_STRINGS_EN: PathHotReloadBarStrings = {
  title: 'Path Hot Reload',
  watchingCount: (count) => `Watching ${count} file${count === 1 ? '' : 's'}`,
  watchingEmpty: 'No external path watched',
  pendingCount: (count) => `${count} pending`,
  targetTeamLabel: 'Target Team',
  watchFileBtn: 'Watch File',
  manualCheckBtn: 'Check File',
  pollNowBtn: 'Check Now',
  modeManual: 'Manual',
  modeAutoIdleOnly: 'Auto (Idle Only)',
  gateReady: 'Safety Gate Ready · Idle',
  gateBlockedPrefix: 'Gate Blocked: ',
  gateBlockedNotice: 'New version pending — stop show to return to idle before applying',
  gateReasonLabels: {
    invalid_safety_context: 'Invalid safety context',
    estop_latched: 'E-STOP latched',
    show_mode_locked: 'Show mode locked',
    perimeter_running: 'Perimeter check running',
    show_phase_armed: 'Show armed',
    show_phase_running: 'Show running',
    show_phase_held: 'Show held',
    show_phase_stopped: 'Show stopped',
    unknown_show_phase: 'Unknown show phase',
  },
  metricWaypoints: 'Waypoints',
  metricDuration: 'Duration',
  metricDrift: 'Start / End Drift',
  metricMaxSpeed: 'Max Speed',
  metricInterference: 'OBB-SAT Conflicts',
  metricZones: 'Stage Zones',
  zoneCompliant: 'Compliant',
  zoneViolation: (count) => `Violation (${count})`,
  newRiskTitle: 'High Risk: Updated path introduces new interference or zone violation',
  newInterferenceDetail: (pairsText) => `New/worsened pairs: ${pairsText}`,
  newZoneDetail: (msg) => `Zone audit alert: ${msg}`,
  applyBtn: 'Apply Now',
  applyAllBtn: 'Apply All',
  dismissBtn: 'Dismiss',
  rollbackBtn: 'Rollback',
  removeWatchBtn: 'Stop Watching',
  clearErrorsBtn: 'Clear Errors',
  rollbackHint: (robot, filename, summary) =>
    `Last applied #${robot} (${filename}) · ${summary}`,
  corruptRejectedTitle: (filename, code) =>
    `Rejected invalid path ${filename} [${code}]`,
  corruptPreservedNote: 'Previous known-good path preserved untouched',
  deferredFromAutoBadge: 'Auto Deferred',
  settingsAttachedBadge: '+ settings.json',
  fsUnsupportedHint: 'File handle polling unavailable; use Check File to reload manually',
};

/** 将主仓 10 语 Strings 映射为 PathHotReloadBarStrings（驻留懒加载分包内，零膨胀首屏主包） */
export function pathHotReloadStringsFromI18n(S: Strings): PathHotReloadBarStrings {
  return {
    title: S.phrTitle,
    watchingCount: S.phrWatchingCount,
    watchingEmpty: S.phrWatchingEmpty,
    pendingCount: S.phrPendingCount,
    targetTeamLabel: S.phrTargetTeam,
    watchFileBtn: S.phrWatchFileBtn,
    manualCheckBtn: S.phrManualCheckBtn,
    pollNowBtn: S.phrPollNowBtn,
    modeManual: S.phrModeManual,
    modeAutoIdleOnly: S.phrModeAuto,
    gateReady: S.phrGateReady,
    gateBlockedPrefix: S.phrGateBlockedPrefix,
    gateBlockedNotice: S.phrGateBlockedNotice,
    gateReasonLabels: {
      invalid_safety_context: S.phrReasonInvalidCtx,
      estop_latched: S.phrReasonEstop,
      show_mode_locked: S.phrReasonShowLocked,
      perimeter_running: S.phrReasonPerimeter,
      show_phase_armed: S.phrReasonArmed,
      show_phase_running: S.phrReasonRunning,
      show_phase_held: S.phrReasonHeld,
      show_phase_stopped: S.phrReasonStopped,
      unknown_show_phase: S.phrReasonUnknownPhase,
    },
    metricWaypoints: S.phrMetricWaypoints,
    metricDuration: S.phrMetricDuration,
    metricDrift: S.phrMetricDrift,
    metricMaxSpeed: S.phrMetricMaxSpeed,
    metricInterference: S.phrMetricInterference,
    metricZones: S.phrMetricZones,
    zoneCompliant: S.phrZoneCompliant,
    zoneViolation: S.phrZoneViolation,
    newRiskTitle: S.phrNewRiskTitle,
    newInterferenceDetail: S.phrNewInterference,
    newZoneDetail: S.phrNewZoneDetail,
    applyBtn: S.phrApplyBtn,
    applyAllBtn: S.phrApplyAllBtn,
    dismissBtn: S.phrDismissBtn,
    rollbackBtn: S.phrRollbackBtn,
    removeWatchBtn: S.phrRemoveWatchBtn,
    clearErrorsBtn: S.phrClearErrorsBtn,
    rollbackHint: S.phrRollbackHint,
    corruptRejectedTitle: S.phrCorruptTitle,
    corruptPreservedNote: S.phrCorruptPreserved,
    deferredFromAutoBadge: S.phrDeferredFromAuto,
    settingsAttachedBadge: S.phrSettingsAttached,
    fsUnsupportedHint: S.phrFsUnsupported,
  };
}

function isFullConsoleStrings(
  v: Partial<PathHotReloadBarStrings> | Strings | undefined,
): v is Strings {
  return Boolean(v && typeof v === 'object' && 'phrTitle' in v);
}

/* ============================================================
 * 组件 Props 与渲染实现
 * ============================================================ */

export interface PathHotReloadBarProps {
  /** 来自 usePathHotReload 的状态快照 */
  snapshot: PathHotReloadSnapshot;
  /** 可选目标队号列表（供监听/手动检测时选择绑定队号） */
  availableTeams?: readonly number[];
  /** 紧凑模式（适合嵌入编排工具栏或项目头部） */
  compact?: boolean;
  /** 文案覆盖（Wave 2 接入 10 语字典） */
  strings?: Partial<PathHotReloadBarStrings>;
  /** 等价于 strings，或直接传入主仓 10 语 Strings 字典对象 */
  i18n?: Partial<PathHotReloadBarStrings> | Strings;
  onPickAndWatch?: (robot: number) => void;
  onManualFiles?: (files: FileList, robot: number) => void;
  onRemoveWatch?: (watchId: string) => void;
  onSetApplyMode?: (mode: HotReloadApplyMode) => void;
  onPollNow?: () => void;
  onApplyPending?: (pendingId: string) => void;
  onApplyAllPending?: () => void;
  onDismissPending?: (pendingId: string) => void;
  onRollbackLast?: (snapshotId?: string) => void;
  onClearErrors?: () => void;
}

function formatSignedDelta(value: number, digits = 0, unit = ''): string {
  const prefix = value > 0 ? '+' : '';
  return `${prefix}${value.toFixed(digits)}${unit}`;
}

function formatConflictPairs(diff: HotReloadPathDiff): string {
  return diff.newConflictPairs
    .map((p) => {
      const t = p.earliestConflictTimeS !== null ? ` @ ${p.earliestConflictTimeS.toFixed(2)}s` : '';
      return `#${p.robotA}↔#${p.robotB}${t}`;
    })
    .join(', ');
}

export function PathHotReloadBar({
  snapshot,
  availableTeams = [9001],
  compact = false,
  strings,
  i18n,
  onPickAndWatch,
  onManualFiles,
  onRemoveWatch,
  onSetApplyMode,
  onPollNow,
  onApplyPending,
  onApplyAllPending,
  onDismissPending,
  onRollbackLast,
  onClearErrors,
}: PathHotReloadBarProps): JSX.Element {
  const resolvedI18n: Partial<PathHotReloadBarStrings> | undefined = isFullConsoleStrings(i18n)
    ? pathHotReloadStringsFromI18n(i18n)
    : i18n;

  const S: PathHotReloadBarStrings = {
    ...PATH_HOT_RELOAD_STRINGS_ZH,
    ...resolvedI18n,
    ...strings,
    gateReasonLabels: {
      ...PATH_HOT_RELOAD_STRINGS_ZH.gateReasonLabels,
      ...(resolvedI18n?.gateReasonLabels ?? {}),
      ...(strings?.gateReasonLabels ?? {}),
    },
  };

  const manualInputRef = useRef<HTMLInputElement | null>(null);
  const [selectedTeam, setSelectedTeam] = useState<number>(availableTeams[0] ?? 9001);
  const activeTeam = availableTeams.includes(selectedTeam)
    ? selectedTeam
    : (availableTeams[0] ?? selectedTeam);

  const gateBlockedReasonsText = snapshot.gate.reasons
    .map((r) => S.gateReasonLabels[r] ?? r)
    .join(' · ');

  const rootClassName = [
    'phr-bar',
    compact ? 'is-compact' : '',
    snapshot.hasRiskyPending ? 'has-risk' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <section
      className={rootClassName}
      aria-label={S.title}
      data-testid="path-hot-reload-bar"
    >
      {/* 顶部紧凑状态栏 */}
      <div className="phr-head">
        <div className="phr-title-group">
          <h3 className="phr-title">{S.title}</h3>
          <span className="phr-pill phr-mono" data-testid="phr-watch-count">
            {snapshot.watches.length > 0
              ? S.watchingCount(snapshot.watches.length)
              : S.watchingEmpty}
          </span>
          {snapshot.pending.length > 0 && (
            <span
              className={`phr-pill phr-mono ${snapshot.hasRiskyPending ? 'is-bad' : 'is-warn'}`}
              data-testid="phr-pending-count"
            >
              {S.pendingCount(snapshot.pending.length)}
            </span>
          )}
          <span
            className={`phr-pill ${snapshot.gate.allowed ? 'is-ok' : 'is-warn'}`}
            data-testid="phr-gate-pill"
            title={
              snapshot.gate.allowed
                ? S.gateReady
                : `${S.gateBlockedNotice} (${gateBlockedReasonsText})`
            }
          >
            {snapshot.gate.allowed
              ? S.gateReady
              : `${S.gateBlockedPrefix}${gateBlockedReasonsText}`}
          </span>
        </div>

        <div className="phr-controls">
          {availableTeams.length > 0 && (
            <select
              className="phr-select phr-mono"
              aria-label={S.targetTeamLabel}
              value={activeTeam}
              data-testid="phr-team-select"
              onChange={(e) => setSelectedTeam(Number(e.target.value))}
            >
              {availableTeams.map((team) => (
                <option key={team} value={team}>
                  #{team}
                </option>
              ))}
            </select>
          )}

          {snapshot.fsAccessSupported && onPickAndWatch && (
            <button
              type="button"
              className="phr-btn"
              data-testid="phr-watch-file-btn"
              onClick={() => onPickAndWatch(activeTeam)}
            >
              {S.watchFileBtn}
            </button>
          )}

          {onManualFiles && (
            <>
              <button
                type="button"
                className="phr-btn"
                data-testid="phr-manual-check-btn"
                title={snapshot.fsAccessSupported ? undefined : S.fsUnsupportedHint}
                onClick={() => manualInputRef.current?.click()}
              >
                {S.manualCheckBtn}
              </button>
              <input
                ref={manualInputRef}
                type="file"
                multiple
                accept=".path,.traj,.ghostauto,.json,application/json"
                className="phr-hidden-input"
                data-testid="phr-manual-file-input"
                onChange={(e) => {
                  if (e.target.files && e.target.files.length > 0) {
                    onManualFiles(e.target.files, activeTeam);
                  }
                  e.target.value = '';
                }}
              />
            </>
          )}

          {snapshot.watches.length > 0 && onPollNow && (
            <button
              type="button"
              className="phr-btn"
              data-testid="phr-poll-now-btn"
              onClick={onPollNow}
            >
              {S.pollNowBtn}
            </button>
          )}

          {onSetApplyMode && (
            <div className="phr-seg" role="group" aria-label={S.title}>
              <button
                type="button"
                className={snapshot.applyMode === 'manual' ? 'is-active' : ''}
                data-testid="phr-mode-manual"
                onClick={() => onSetApplyMode('manual')}
              >
                {S.modeManual}
              </button>
              <button
                type="button"
                className={snapshot.applyMode === 'auto' ? 'is-active' : ''}
                data-testid="phr-mode-auto"
                onClick={() => onSetApplyMode('auto')}
              >
                {S.modeAutoIdleOnly}
              </button>
            </div>
          )}

          {snapshot.pending.length > 1 && onApplyAllPending && (
            <button
              type="button"
              className="phr-btn phr-btn-primary"
              disabled={!snapshot.gate.allowed}
              data-testid="phr-apply-all-btn"
              onClick={onApplyAllPending}
            >
              {S.applyAllBtn}
            </button>
          )}
        </div>
      </div>

      {/* 监听文件列表胶囊 */}
      {snapshot.watches.length > 0 && (
        <div className="phr-watches" data-testid="phr-watch-list">
          {snapshot.watches.map((w) => (
            <span
              key={w.id}
              className={`phr-watch-chip phr-mono is-${w.status}`}
              data-testid={`phr-watch-chip-${w.robot}`}
            >
              <span>#{w.robot}</span>
              <span>{w.filename}</span>
              {w.hasCompanionSettings && (
                <span className="phr-dim">{S.settingsAttachedBadge}</span>
              )}
              {w.lastAppliedFingerprint && (
                <span className="phr-faint">{shortFingerprint(w.lastAppliedFingerprint, 6)}</span>
              )}
              {onRemoveWatch && (
                <button
                  type="button"
                  className="phr-btn phr-btn-ghost"
                  aria-label={`${S.removeWatchBtn} ${w.filename}`}
                  onClick={() => onRemoveWatch(w.id)}
                >
                  ×
                </button>
              )}
            </span>
          ))}
        </div>
      )}

      {/* 安全门非空闲拦截醒目提示 */}
      {!snapshot.gate.allowed && snapshot.pending.length > 0 && (
        <div
          className="phr-banner is-warn"
          role="status"
          data-testid="phr-gate-blocked-banner"
        >
          <span>
            <strong>{S.gateBlockedNotice}</strong> · {gateBlockedReasonsText}
          </span>
        </div>
      )}

      {/* 损坏/非法/超限文件拒收提示（完整保留上一版已知良好路径） */}
      {snapshot.errors.length > 0 && (
        <div
          className="phr-banner is-bad"
          role="alert"
          data-testid="phr-error-banner"
        >
          <div>
            <strong>
              {S.corruptRejectedTitle(
                snapshot.errors[0]!.filename,
                snapshot.errors[0]!.error.code,
              )}
            </strong>
            <div>
              {snapshot.errors[0]!.error.message} · {S.corruptPreservedNote}
            </div>
          </div>
          {onClearErrors && (
            <button
              type="button"
              className="phr-btn"
              data-testid="phr-clear-errors-btn"
              onClick={onClearErrors}
            >
              {S.clearErrorsBtn}
            </button>
          )}
        </div>
      )}

      {/* 待应用路径变更 Diff 卡片队列 */}
      {snapshot.pending.length > 0 && (
        <div className="phr-pending-list" data-testid="phr-pending-list">
          {snapshot.pending.map((item) => {
            const d = item.diff;
            const conflictTone =
              d.interferenceAfterCount > d.interferenceBeforeCount || d.interferenceAfterCount > 0
                ? 'is-bad'
                : d.interferenceBeforeCount > 0 && d.interferenceAfterCount === 0
                  ? 'is-ok'
                  : '';
            const zoneTone = d.zoneCompliantAfter ? 'is-ok' : 'is-bad';

            return (
              <article
                key={item.id}
                className={`phr-card ${d.hasNewRisk ? 'is-risk' : ''}`}
                data-testid={`phr-pending-card-${item.robot}`}
              >
                <div className="phr-card-head">
                  <div className="phr-card-meta">
                    <strong className="phr-mono">
                      #{item.robot} · {item.filename}
                    </strong>
                    <span className="phr-pill phr-mono">{item.imported.format}</span>
                    <span className="phr-faint phr-mono">
                      {shortFingerprint(d.beforeFingerprint, 6)} → {shortFingerprint(d.afterFingerprint, 6)}
                    </span>
                    {item.deferredFromAuto && (
                      <span className="phr-pill is-warn">{S.deferredFromAutoBadge}</span>
                    )}
                  </div>
                </div>

                {/* 核心指标 Diff 网格 */}
                <div className="phr-metrics">
                  <div className="phr-metric">
                    <span className="phr-metric-label">{S.metricWaypoints}</span>
                    <span className="phr-metric-val phr-mono">
                      {d.waypointsBefore} → {d.waypointsAfter} ({formatSignedDelta(d.waypointsDelta)})
                    </span>
                  </div>
                  <div className="phr-metric">
                    <span className="phr-metric-label">{S.metricDuration}</span>
                    <span className="phr-metric-val phr-mono">
                      {d.durationBeforeS.toFixed(1)}s → {d.durationAfterS.toFixed(1)}s (
                      {formatSignedDelta(d.durationDeltaS, 1, 's')})
                    </span>
                  </div>
                  <div className="phr-metric">
                    <span className="phr-metric-label">{S.metricDrift}</span>
                    <span className="phr-metric-val phr-mono">
                      {d.startDriftM.toFixed(2)}m / {d.endDriftM.toFixed(2)}m
                    </span>
                  </div>
                  <div className="phr-metric">
                    <span className="phr-metric-label">{S.metricMaxSpeed}</span>
                    <span className="phr-metric-val phr-mono">
                      {d.maxSpeedBeforeMps.toFixed(2)} → {d.maxSpeedAfterMps.toFixed(2)} m/s
                    </span>
                  </div>
                  <div className={`phr-metric ${conflictTone}`}>
                    <span className="phr-metric-label">{S.metricInterference}</span>
                    <span className="phr-metric-val phr-mono">
                      {d.interferenceBeforeCount} → {d.interferenceAfterCount}
                      {Number.isFinite(d.minClearanceAfterM)
                        ? ` (${d.minClearanceAfterM.toFixed(2)}m)`
                        : ''}
                    </span>
                  </div>
                  <div className={`phr-metric ${zoneTone}`}>
                    <span className="phr-metric-label">{S.metricZones}</span>
                    <span className="phr-metric-val phr-mono">
                      {d.zoneCompliantAfter
                        ? S.zoneCompliant
                        : S.zoneViolation(d.zoneViolationsAfterCount)}
                    </span>
                  </div>
                </div>

                {/* 新干涉 / 舞台安全区违例红牌警告 */}
                {d.hasNewRisk && (
                  <div
                    className="phr-risk-card"
                    role="alert"
                    data-testid={`phr-risk-alert-${item.robot}`}
                  >
                    <strong>{S.newRiskTitle}</strong>
                    {d.newConflictPairs.length > 0 && (
                      <span className="phr-mono">
                        {S.newInterferenceDetail(formatConflictPairs(d))}
                      </span>
                    )}
                    {!d.zoneCompliantAfter && d.firstZoneViolationMessage && (
                      <span>{S.newZoneDetail(d.firstZoneViolationMessage)}</span>
                    )}
                  </div>
                )}

                {/* 单项操作按钮 */}
                <div className="phr-card-actions">
                  {onDismissPending && (
                    <button
                      type="button"
                      className="phr-btn"
                      data-testid={`phr-dismiss-${item.robot}`}
                      onClick={() => onDismissPending(item.id)}
                    >
                      {S.dismissBtn}
                    </button>
                  )}
                  {onApplyPending && (
                    <button
                      type="button"
                      className={`phr-btn ${d.hasNewRisk ? 'phr-btn-danger' : 'phr-btn-primary'}`}
                      disabled={!snapshot.gate.allowed}
                      title={
                        !snapshot.gate.allowed
                          ? `${S.gateBlockedNotice} (${gateBlockedReasonsText})`
                          : undefined
                      }
                      data-testid={`phr-apply-${item.robot}`}
                      onClick={() => onApplyPending(item.id)}
                    >
                      {S.applyBtn}
                    </button>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}

      {/* 最近一次应用摘要与一键回滚上一版 */}
      {snapshot.lastApplied && (
        <div className="phr-rollback-strip" data-testid="phr-rollback-strip">
          <span className="phr-rollback-info phr-mono">
            {S.rollbackHint(
              snapshot.lastApplied.robot,
              snapshot.lastApplied.filename,
              shortFingerprint(snapshot.lastApplied.appliedFingerprint, 8),
            )}
          </span>
          {onRollbackLast && (
            <button
              type="button"
              className="phr-btn"
              disabled={!snapshot.gate.allowed}
              title={
                !snapshot.gate.allowed
                  ? `${S.gateBlockedNotice} (${gateBlockedReasonsText})`
                  : undefined
              }
              data-testid="phr-rollback-btn"
              onClick={() => onRollbackLast(snapshot.lastApplied?.id)}
            >
              {S.rollbackBtn}
            </button>
          )}
        </div>
      )}
    </section>
  );
}

/* ============================================================
 * Wave 2 React.lazy 一键宿主组件（自带 Hook 接线，零侵入挂载）
 * ============================================================ */

export interface PathHotReloadSectionProps extends UsePathHotReloadOptions {
  availableTeams?: readonly number[];
  compact?: boolean;
  strings?: Partial<PathHotReloadBarStrings>;
  i18n?: Partial<PathHotReloadBarStrings> | Strings;
  /** 可选向外部暴露完整 Hook API（供调试或测试钩子使用） */
  apiRef?: { current: PathHotReloadApi | null };
}

export function PathHotReloadSection({
  availableTeams,
  compact,
  strings,
  i18n,
  apiRef,
  ...hookOptions
}: PathHotReloadSectionProps): JSX.Element {
  const api = usePathHotReload(hookOptions);
  useEffect(() => {
    if (apiRef) {
      apiRef.current = api;
    }
    return () => {
      if (apiRef) {
        apiRef.current = null;
      }
    };
  }, [apiRef, api]);

  return (
    <PathHotReloadBar
      snapshot={api.snapshot}
      availableTeams={availableTeams}
      compact={compact}
      strings={strings}
      i18n={i18n}
      onPickAndWatch={(robot) => {
        void api.pickAndWatchFile(robot);
      }}
      onManualFiles={(files, robot) => {
        void api.checkManualFiles(files, robot);
      }}
      onRemoveWatch={api.removeWatch}
      onSetApplyMode={api.setApplyMode}
      onPollNow={() => {
        void api.pollNow();
      }}
      onApplyPending={api.applyPending}
      onApplyAllPending={api.applyAllPending}
      onDismissPending={api.dismissPending}
      onRollbackLast={api.rollbackLast}
      onClearErrors={api.clearErrors}
    />
  );
}

export default PathHotReloadSection;
