/**
 * PerimeterCheckPanel —— 开演前动态巡边自检闭环面板（Stage 2 · §10.24 / §10.26）。
 *
 * 支持三种呈现：
 *  - 完整模式（开演检查 / Preflight 页）：操作按钮、模式切换、排练偏差故障注入开关、
 *    阈值与限速提示、结构化拦截报告与逐机进度/覆盖率/净距表；
 *  - 紧凑模式（`compact`）：精简间距与单列逐机进度；
 *  - 折叠胶囊模式（`compact && collapsible`，用于雷达调度右侧主控栏）：
 *    默认以单行状态胶囊显示就绪/阻断、整体覆盖率与一键启动/重置，避免 6 机明细把 OperatorDeck 压出首屏；
 *    遇到拦截/中止故障时自动展示 fail-closed 拦截报告，点击胶囊可展开完整 6 机详情与故障注入控件。
 */
import { useState } from 'react';
import type {
  PerimeterFaultInjectionKind,
  PerimeterRobotStage,
  PerimeterSessionState,
} from '@roboatc/field-model';
import { useI18n } from './i18n';
import { formatRobotLabel } from './robotLabel';
import type { PerimeterExecutionMode, PerimeterVerificationApi } from './usePerimeterVerification';

export interface PerimeterCheckPanelProps {
  perimeter: PerimeterVerificationApi;
  compact?: boolean;
  collapsible?: boolean;
  defaultExpanded?: boolean;
  readonlyMode?: boolean;
}

const FAULT_KINDS: readonly PerimeterFaultInjectionKind[] = [
  'none',
  'path_deviation',
  'safety_zone_intrusion',
  'robot_spacing_violation',
  'low_battery',
  'link_lost',
  'speed_limit_exceeded',
];

export function PerimeterCheckPanel({
  perimeter,
  compact = false,
  collapsible = false,
  defaultExpanded = false,
  readonlyMode = false,
}: PerimeterCheckPanelProps): JSX.Element {
  const { S } = useI18n();
  const [expanded, setExpanded] = useState<boolean>(defaultExpanded);
  const { snapshot, readyToStart, mode, injectedFault, canStart, startBlockedReason } = perimeter;

  const stateLabel = (st: PerimeterSessionState): string => {
    switch (st) {
      case 'idle':
        return S.perimStateIdle;
      case 'running':
        return S.perimStateRunning;
      case 'passed':
        return S.perimStatePassed;
      case 'failed':
        return S.perimStateFailed;
      case 'aborted':
        return S.perimStateAborted;
    }
  };

  const stageLabel = (st: PerimeterRobotStage): string => {
    switch (st) {
      case 'pending':
        return S.perimStagePending;
      case 'static_check':
        return S.perimStageStatic;
      case 'departing':
        return S.perimStageDepart;
      case 'perimeter_loop':
        return S.perimStageLoop;
      case 'returning':
        return S.perimStageReturn;
      case 'passed':
        return S.perimStagePassed;
      case 'failed':
        return S.perimStageFailed;
      case 'aborted':
        return S.perimStageAborted;
    }
  };

  const faultLabel = (kind: PerimeterFaultInjectionKind): string => {
    switch (kind) {
      case 'none':
        return S.perimFaultNone;
      case 'start_pose_deviation':
      case 'path_deviation':
        return S.perimFaultDeviation;
      case 'safety_zone_intrusion':
        return S.perimFaultSafety;
      case 'robot_spacing_violation':
        return S.perimFaultSpacing;
      case 'low_battery':
        return S.perimFaultBattery;
      case 'link_lost':
        return S.perimFaultLink;
      case 'speed_limit_exceeded':
        return S.perimFaultSpeed;
    }
  };

  const blockedHint = (): string | undefined => {
    switch (startBlockedReason) {
      case 'dry_test':
        return S.dryReason;
      case 'estop':
        return S.perimBlockedEstop;
      case 'show_running':
        return S.perimBlockedShowRunning;
      case 'readonly':
        return S.atcEstopReadonlyClear;
      default:
        return undefined;
    }
  };

  const pct = Math.round(snapshot.overallProgressRatio * 100);
  const avgCoveragePct =
    snapshot.robots.length > 0
      ? Math.round(
          (snapshot.robots.reduce((sum, r) => sum + r.coverageRatio, 0) / snapshot.robots.length) *
            100,
        )
      : snapshot.state === 'passed'
        ? 100
        : 0;
  const pillClass =
    snapshot.state === 'passed'
      ? 'ok'
      : snapshot.state === 'failed' || snapshot.state === 'aborted'
        ? 'bad'
        : snapshot.state === 'running'
          ? 'warn'
          : '';

  const showDetails = !collapsible || expanded;

  return (
    <section
      className={`perim-panel ${compact ? 'is-compact' : ''} ${collapsible ? 'is-collapsible' : ''} ${collapsible && !expanded ? 'is-collapsed' : ''} state-${snapshot.state}`}
      data-perim-state={snapshot.state}
      data-perim-ready={readyToStart ? 'true' : 'false'}
      aria-label={S.perimTitle}
    >
      {collapsible ? (
        <div className="perim-capsule-bar">
          <button
            type="button"
            className="perim-capsule-toggle"
            data-testid="perim-collapse-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            <svg
              className={`perim-chevron ${expanded ? 'open' : ''}`}
              width="12"
              height="12"
              viewBox="0 0 12 12"
              aria-hidden="true"
            >
              <path
                d="M4 2.5L8 6L4 9.5"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            <span className="perim-capsule-title">{S.perimTitle}</span>
            <span className={`atc-pill ${pillClass}`} data-testid="perim-state-badge">
              {stateLabel(snapshot.state)}
              {snapshot.state === 'running' ? ` · ${pct}%` : ` · ${avgCoveragePct}%`}
            </span>
          </button>

          <div className="perim-capsule-actions">
            <span
              className={`perim-gate-chip ${readyToStart ? 'ready' : 'blocked'}`}
              data-testid="perim-gate-chip"
            >
              {readyToStart ? S.perimGateUnlocked : S.perimGateLocked}
            </span>
            {!readonlyMode && (
              <>
                <button
                  type="button"
                  className="perim-btn-start perim-mini-btn"
                  data-testid="perim-start-btn"
                  disabled={!canStart}
                  title={blockedHint()}
                  onClick={() => perimeter.start()}
                >
                  {S.perimStartBtn}
                </button>
                <button
                  type="button"
                  className="perim-btn-reset perim-mini-btn"
                  data-testid="perim-reset-btn"
                  disabled={snapshot.state === 'idle'}
                  onClick={() => perimeter.reset()}
                >
                  {S.perimResetBtn}
                </button>
              </>
            )}
          </div>
        </div>
      ) : (
        <div className="perim-head">
          <div className="perim-head-left">
            <h3>{S.perimTitle}</h3>
            <span className={`atc-pill ${pillClass}`} data-testid="perim-state-badge">
              {stateLabel(snapshot.state)}
              {snapshot.state === 'running' ? ` · ${pct}%` : ''}
            </span>
          </div>
          <span
            className={`perim-gate-chip ${readyToStart ? 'ready' : 'blocked'}`}
            data-testid="perim-gate-chip"
          >
            {readyToStart ? S.perimGateUnlocked : S.perimGateLocked}
          </span>
        </div>
      )}

      {/* 结构化拦截报告（fail-closed：即使胶囊折叠，拦截与急停中止报告也始终可见） */}
      {snapshot.blockingIssues.length > 0 && (
        <div className="perim-failure-box" role="alert" data-testid="perim-failure-box">
          <strong>{S.perimFailureHeader(snapshot.blockingIssues.length)}</strong>
          <ul>
            {snapshot.blockingIssues.slice(0, compact ? 3 : 8).map((issue, idx) => (
              <li key={`${issue.code}-${issue.robot ?? 'all'}-${idx}`}>
                <span className="perim-code-tag">{issue.code}</span>
                <span>{issue.message}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {showDetails && (
        <>
          {/* 控制条：完整模式下展示全部操作；折叠展开态补充中止 / 仿真实机切换 / 故障注入 */}
          {!readonlyMode && (
            <div className="perim-controls">
              {!collapsible && (
                <button
                  type="button"
                  className="perim-btn-start"
                  data-testid="perim-start-btn"
                  disabled={!canStart}
                  title={blockedHint()}
                  onClick={() => perimeter.start()}
                >
                  {S.perimStartBtn}
                </button>
              )}
              <button
                type="button"
                className="perim-btn-abort"
                data-testid="perim-abort-btn"
                disabled={snapshot.state !== 'running'}
                onClick={() => perimeter.abort()}
              >
                {S.perimAbortBtn}
              </button>
              {!collapsible && (
                <button
                  type="button"
                  className="perim-btn-reset"
                  data-testid="perim-reset-btn"
                  disabled={snapshot.state === 'idle'}
                  onClick={() => perimeter.reset()}
                >
                  {S.perimResetBtn}
                </button>
              )}

              <span className="seg perim-mode-seg" role="group" aria-label={S.perimModeLabel}>
                {(['sim', 'live'] as PerimeterExecutionMode[]).map((m) => (
                  <button
                    key={m}
                    type="button"
                    className={mode === m ? 'on' : ''}
                    disabled={snapshot.state === 'running'}
                    aria-pressed={mode === m}
                    onClick={() => perimeter.setMode(m)}
                  >
                    {m === 'sim' ? S.perimModeSim : S.perimModeLive}
                  </button>
                ))}
              </span>

              <button
                type="button"
                className={`perim-fault-btn ${injectedFault !== 'none' ? 'active' : ''}`}
                data-testid="perim-fault-toggle"
                aria-pressed={injectedFault !== 'none'}
                onClick={() => perimeter.toggleDeviationFault()}
              >
                {injectedFault !== 'none' ? S.perimFaultOn : S.perimFaultOff}
              </button>

              {!compact && (
                <select
                  className="perim-fault-select"
                  data-testid="perim-fault-select"
                  aria-label={S.perimFaultSelectLabel}
                  value={injectedFault}
                  onChange={(e) =>
                    perimeter.setInjectedFault(e.target.value as PerimeterFaultInjectionKind)
                  }
                >
                  {FAULT_KINDS.map((k) => (
                    <option key={k} value={k}>
                      {faultLabel(k)}
                    </option>
                  ))}
                </select>
              )}
            </div>
          )}

          {/* 总进度条 + 关键安全阈值与实时指标摘要 */}
          <div className="perim-progress-wrap">
            <div className="atc-progress-track">
              <div
                className={`atc-progress-fill perim-fill-${snapshot.state}`}
                style={{ width: `${snapshot.state === 'passed' ? 100 : pct}%` }}
              />
            </div>
            <div className="perim-metrics-strip">
              <span>
                {snapshot.speedConfirmedOnRobot
                  ? S.perimSpeedConfirmed(snapshot.speedLimitHintMps)
                  : S.perimSpeedDraft(snapshot.speedLimitHintMps)}
              </span>
              <span>
                {S.perimMetricClearance(
                  snapshot.minSafetyClearanceM,
                  snapshot.minRobotClearanceM !== null
                    ? `${snapshot.minRobotClearanceM.toFixed(2)}m`
                    : '—',
                )}
              </span>
              <span>
                {S.perimMetricDev(
                  snapshot.maxPoseDeviationM,
                  snapshot.thresholds.maxPathDeviationM,
                )}
              </span>
            </div>
          </div>

          {/* 逐机巡边进度与安全指标表（9001–9009 保持 R01–R09，真机显示完整队号） */}
          <div className="perim-robot-list">
            {snapshot.robots.map((r) => {
              const covPct = Math.round(r.coverageRatio * 100);
              return (
                <div
                  key={r.robot}
                  className={`perim-robot-row st-${r.status}`}
                  data-robot={r.robot}
                  data-robot-status={r.status}
                >
                  <div className="perim-robot-top">
                    <strong className="atc-mono">R{formatRobotLabel(r.robot)}</strong>
                    <span className="perim-stage-tag">{stageLabel(r.stage)}</span>
                    <span className="atc-mono perim-cov">{S.perimCoverage(covPct)}</span>
                    {!compact && (
                      <span className="atc-mono perim-sub">
                        Δ {r.poseDeviationM.toFixed(2)}m · {S.perimSafeDist(r.minSafetyClearanceM)}
                        {r.minRobotClearanceM !== null
                          ? ` · ↔ ${r.minRobotClearanceM.toFixed(2)}m`
                          : ''}
                        {r.batteryVolts !== null ? ` · ${r.batteryVolts.toFixed(1)}V` : ''}
                      </span>
                    )}
                  </div>
                  <div className="atc-progress-track">
                    <div
                      className={`atc-progress-fill perim-fill-${r.status === 'passed' ? 'passed' : r.status === 'failed' ? 'failed' : 'running'}`}
                      style={{ width: `${Math.round(r.progressRatio * 100)}%` }}
                    />
                  </div>
                  {r.failureReasons.length > 0 && (
                    <p className="perim-robot-err">{r.failureReasons[0]}</p>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}
    </section>
  );
}
