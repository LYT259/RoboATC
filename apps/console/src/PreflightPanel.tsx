/**
 * PreflightPanel —— 演出预检与开演硬门禁（architecture.md / §10.7-3 / §10.24）。
 * 一键体检开演就绪度：链路 / 安全阶梯 / 四要素 / 动态巡边自检 / 在线 / 电压 / 场地 / 编排 / 录制缓冲。
 * 动态巡边自检未全部通过（`passed`）时显式阻断开演并高亮失败项，全部通过后绿灯解锁。
 */
import { useI18n } from './i18n';
import {
  isPerimeterReadyToStart,
  type MultiDsRobotStatus,
  type PerimeterVerificationSummary,
} from '@roboatc/show-protocol';
import type { PerimeterCheckSnapshot, Show } from '@roboatc/field-model';
import type { RobotState } from './useRobots';

export type PfState = 'ok' | 'warn' | 'fail';

export type PreflightJumpTarget =
  | 'project'
  | 'robots'
  | 'edit'
  | 'checks'
  | 'perform'
  | 'review'
  | 'perimeter'
  | 'diagnostics';

export interface PfCheck {
  id?: string;
  state: PfState;
  label: string;
  detail?: string;
  /** 可选失败/警告项直跳目标（供 Phase B 开演预检页一键定位修复） */
  jumpTarget?: PreflightJumpTarget;
}

export interface PreflightPanelStrings {
  recordingLabel?: string;
  jumpLabel?: (target: PreflightJumpTarget, check: PfCheck) => string;
  telemetryTitle?: string;
  topicsSummary?: (count: number) => string;
  colTopic?: string;
  colValue?: string;
  colRate?: string;
}

const BATT_WARN_V = 11.5;
const BATT_CRIT_V = 11.0;

export function buildPreflight(opts: {
  S: ReturnType<typeof useI18n>['S'];
  multiDsConnected: boolean;
  robots: RobotState[];
  dsMap: Map<number, MultiDsRobotStatus>;
  fieldName: string;
  show: Show;
  violations: number;
  recording: boolean;
  pendingLines: number;
  exported: boolean;
  /** 闸门升级（§10.7-3）:磁盘剩余 GB + 各机就位（距路径起点 ≤0.15m） */
  diskFreeGb?: number;
  robotsAtStart?: number;
  /** §10.21 首使能安全阶梯当前档 */
  ladderLevel?: string;
  /** §10.24 四要素缺项清单(非空 = 门禁 fail——全部通过才允许开演) */
  fourElementIssues?: string[];
  /** Stage 2 §10.24 动态巡边自检快照（未 passed 时明确阻断开演并高亮失败项） */
  perimeterSnapshot?: PerimeterCheckSnapshot | null;
  perimeterSummary?: PerimeterVerificationSummary | null;
  activeTeams?: number[];
  /** 可选覆盖录制中词条 */
  recordingLabel?: string;
}): PfCheck[] {
  const {
    S,
    multiDsConnected,
    robots,
    dsMap,
    fieldName,
    show,
    violations,
    recording,
    pendingLines,
    exported,
    diskFreeGb,
    robotsAtStart,
    ladderLevel,
    fourElementIssues,
    perimeterSnapshot,
    perimeterSummary,
    activeTeams,
    recordingLabel,
  } = opts;
  const checks: PfCheck[] = [];

  checks.push({
    id: 'multi-ds',
    state: multiDsConnected ? 'ok' : 'fail',
    label: S.pfMultiDs,
    jumpTarget: 'robots',
  });

  // §10.21:Preflight 显示当前安全阶梯档位（P1 5%/P2 25%/P3 100%）
  checks.push({
    id: 'ladder',
    state: 'ok',
    label: S.pfLadder(ladderLevel ?? 'P1'),
    jumpTarget: 'checks',
  });

  // §10.24 四要素门禁:缺项 = fail(内容必备——每机路线/音频/视频/验证路线)
  const issues = fourElementIssues ?? [];
  checks.push({
    id: 'four-elements',
    state: issues.length === 0 ? 'ok' : 'fail',
    label: issues.length === 0 ? S.pfFourOk : S.pfFourMissing(issues.length),
    detail: issues.length > 0 ? issues.join('; ') : undefined,
    jumpTarget: 'project',
  });

  // Stage 2 §10.24 动态巡边自检强制开演门禁（fail-closed）
  const expectedTeams = activeTeams ?? robots.map((r) => r.robot);
  const summary = perimeterSummary ?? perimeterSnapshot?.summary ?? null;
  const perimState =
    perimeterSnapshot?.state ??
    (summary?.phase === 'passed'
      ? 'passed'
      : summary?.phase === 'failed'
        ? 'failed'
        : summary?.phase === 'aborted'
          ? 'aborted'
          : summary?.phase && summary.phase !== 'idle'
            ? 'running'
            : 'idle');
  const perimPassed =
    Boolean(summary && isPerimeterReadyToStart(summary, expectedTeams)) &&
    (perimeterSnapshot ? perimeterSnapshot.readyToStart : true);

  if (perimPassed) {
    const safeM = perimeterSnapshot?.minSafetyClearanceM ?? 0;
    const sepText =
      perimeterSnapshot?.minRobotClearanceM !== null && perimeterSnapshot?.minRobotClearanceM !== undefined
        ? `${perimeterSnapshot.minRobotClearanceM.toFixed(2)}m`
        : '—';
    checks.push({
      id: 'perimeter',
      state: 'ok',
      label: S.pfPerimPassed(expectedTeams.length),
      detail: S.perimMetricClearance(safeM, sepText),
      jumpTarget: 'perimeter',
    });
  } else if (perimState === 'running') {
    const pct = Math.round((perimeterSnapshot?.overallProgressRatio ?? 0) * 100);
    checks.push({
      id: 'perimeter',
      state: 'fail',
      label: S.pfPerimRunning(pct),
      detail: S.pfPerimBlockedRunning,
      jumpTarget: 'perimeter',
    });
  } else if (perimState === 'failed') {
    const failIssues = perimeterSnapshot?.blockingIssues ?? [];
    const failedRobots = (summary?.reports ?? []).filter((r) => r.status === 'failed').length;
    const detailText =
      failIssues.length > 0
        ? failIssues.slice(0, 3).map((b) => b.message).join(' · ')
        : (summary?.reports ?? [])
            .flatMap((r) => r.failureReasons)
            .slice(0, 3)
            .join(' · ') || S.pfPerimBlockedFailed;
    checks.push({
      id: 'perimeter',
      state: 'fail',
      label: S.pfPerimFailed(Math.max(1, failedRobots || failIssues.length)),
      detail: detailText,
      jumpTarget: 'perimeter',
    });
  } else if (perimState === 'aborted') {
    const abortReason = perimeterSnapshot?.blockingIssues[0]?.message ?? S.pfPerimBlockedAborted;
    checks.push({
      id: 'perimeter',
      state: 'fail',
      label: S.pfPerimAborted,
      detail: abortReason,
      jumpTarget: 'perimeter',
    });
  } else {
    checks.push({
      id: 'perimeter',
      state: 'fail',
      label: S.pfPerimIdle,
      detail: S.pfPerimBlockedIdle,
      jumpTarget: 'perimeter',
    });
  }

  const live = robots.filter((r) => r.live).length;
  checks.push({
    id: 'robots-live',
    state: live === robots.length && robots.length > 0 ? 'ok' : live > 0 ? 'warn' : 'fail',
    label: S.pfRobots(live, robots.length),
    jumpTarget: 'robots',
  });

  const batts: Array<{ r: number; v: number }> = [];
  for (const r of robots) {
    const ds = dsMap.get(r.robot);
    if (ds?.linked && Number.isFinite(ds.batteryVolts)) batts.push({ r: r.robot, v: ds.batteryVolts });
  }
  const worst = batts.reduce<Array<{ r: number; v: number }>>(
    (acc, b) => (acc.length === 0 || b.v < acc[0]!.v ? [b] : acc),
    [],
  );
  const battState: PfState =
    worst.length === 0
      ? 'warn'
      : worst[0]!.v < BATT_CRIT_V
        ? 'fail'
        : worst[0]!.v < BATT_WARN_V
          ? 'warn'
          : 'ok';
  checks.push({
    id: 'battery',
    state: battState,
    label: S.pfBattery,
    detail:
      batts.length === 0
        ? '—'
        : `${S.pfBatteryTeam(worst[0]!.r, worst[0]!.v)}${worst[0]!.v < BATT_WARN_V ? ` · ${S.pfBatteryLow(worst[0]!.v)}` : ''}`,
    jumpTarget: 'robots',
  });

  checks.push({ id: 'field', state: 'ok', label: S.pfField(fieldName), jumpTarget: 'project' });
  checks.push({
    id: 'paths',
    state: violations > 0 ? 'fail' : 'ok',
    label: S.pfPaths(show.paths.length, show.durationShowUs / 1e6),
    detail: violations > 0 ? S.pfViolations(violations) : undefined,
    jumpTarget: 'edit',
  });

  checks.push(
    recording
      ? {
          id: 'recorder',
          state: 'warn' as PfState,
          label: recordingLabel ?? `${S.pfTitle}: ${S.wsReview}`,
          jumpTarget: 'review',
        }
      : pendingLines > 0 && !exported
        ? {
            id: 'recorder',
            state: 'warn' as PfState,
            label: S.pfRecorderPending(pendingLines),
            jumpTarget: 'review',
          }
        : { id: 'recorder', state: 'ok' as PfState, label: S.pfRecorder, jumpTarget: 'review' },
  );

  // ---- 闸门升级（§10.7-3 v1.10）----
  if (diskFreeGb != null) {
    checks.push({
      id: 'disk',
      state: diskFreeGb < 1 ? 'fail' : diskFreeGb < 5 ? 'warn' : 'ok',
      label: S.pfDisk(diskFreeGb),
      jumpTarget: 'review',
    });
  }
  if (robotsAtStart != null) {
    checks.push({
      id: 'at-start',
      state: robotsAtStart === robots.length ? 'ok' : 'warn',
      label: S.pfAtStart(robotsAtStart, robots.length),
      jumpTarget: 'perform',
    });
  }

  return checks;
}

function defaultJumpLabel(target: PreflightJumpTarget, S: ReturnType<typeof useI18n>['S']): string {
  switch (target) {
    case 'project':
      return `${S.wsProject} ›`;
    case 'robots':
      return `${S.rvRobots} ›`;
    case 'edit':
      return `${S.wsEdit} ›`;
    case 'perform':
      return `${S.wsPerform} ›`;
    case 'review':
      return `${S.wsReview} ›`;
    case 'perimeter':
      return `${S.perimTitle} ›`;
    case 'diagnostics':
      return `${S.wsDiagnostics} ›`;
    case 'checks':
    default:
      return `${S.wsChecks} ›`;
  }
}

export function PreflightPanel({
  checks,
  perimeterReady,
  onJumpTo,
  jumpLabel,
  strings,
  columns,
}: {
  checks: PfCheck[];
  perimeterReady?: boolean;
  /** 可选失败/警告项直跳回调（点击按钮直达对应修复页面或区块） */
  onJumpTo?: (target: PreflightJumpTarget, check: PfCheck) => void;
  /** 可选多语直跳按钮文案回调 */
  jumpLabel?: (target: PreflightJumpTarget, check: PfCheck) => string;
  /** 可选多语词条覆盖 */
  strings?: Partial<PreflightPanelStrings>;
  /** 可选固定列数（如 2 列清晰门禁检查单） */
  columns?: 1 | 2;
}): JSX.Element {
  const { S } = useI18n();
  const failedChecks = checks.filter((c) => c.state === 'fail');
  const fails = failedChecks.length;
  const warns = checks.filter((c) => c.state === 'warn').length;
  const gateReady = fails === 0 && (perimeterReady ?? true);
  const resolveJumpLabel = jumpLabel ?? strings?.jumpLabel ?? ((t: PreflightJumpTarget) => defaultJumpLabel(t, S));

  return (
    <section className="preflight" aria-label={S.pfTitle} data-gate={gateReady ? 'ready' : 'blocked'}>
      <div className="preflight-head">
        <b>{S.pfTitle}</b>
        <span className={fails > 0 ? 'stat-bad' : warns > 0 ? 'preflight-warn-text' : 'stat-ok'}>
          {fails > 0 || warns > 0 ? S.pfIssues : S.pfAllOk}
          {fails > 0 ? ` (${fails}✗` : warns > 0 ? ` (${warns}⚠` : ''}
          {fails > 0 && warns > 0 ? `/${warns}⚠` : ''}
          {fails > 0 || warns > 0 ? ')' : ''}
        </span>
      </div>

      {/* 开演硬门禁状态条：未通过动态巡边或存在失败项时显式阻断并高亮失败原因 */}
      <div
        className={`preflight-gate-banner ${gateReady ? 'is-ready' : 'is-blocked'}`}
        data-testid="preflight-gate-banner"
        data-gate={gateReady ? 'ready' : 'blocked'}
        role={gateReady ? 'status' : 'alert'}
      >
        <strong>{gateReady ? S.pfGateReady : S.pfGateBlocked}</strong>
        {!gateReady && failedChecks.length > 0 && (
          <span className="preflight-gate-reasons">
            {failedChecks
              .slice(0, 3)
              .map((c) => (c.detail ? `${c.label} (${c.detail})` : c.label))
              .join(' · ')}
          </span>
        )}
      </div>

      <ul
        className="preflight-list"
        style={
          columns === 2
            ? { gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))' }
            : columns === 1
              ? { gridTemplateColumns: '1fr' }
              : undefined
        }
      >
        {checks.map((c, i) => {
          const canJump = Boolean(onJumpTo && c.state !== 'ok' && c.jumpTarget);
          return (
            <li key={c.id ?? i} className={`pf-${c.state}`} data-check-id={c.id}>
              <span className="pf-mark">{c.state === 'ok' ? '✓' : c.state === 'warn' ? '⚠' : '✗'}</span>
              <span className="pf-label">{c.label}</span>
              {c.detail && <span className="pf-detail">{c.detail}</span>}
              {canJump && c.jumpTarget && (
                <button
                  type="button"
                  className="pf-jump-btn"
                  data-testid={`pf-jump-${c.id ?? i}`}
                  style={{
                    marginInlineStart: 'auto',
                    font: 'inherit',
                    fontSize: '11px',
                    paddingBlock: '1px',
                    paddingInline: '7px',
                    borderRadius: '5px',
                    border: '1px solid var(--border)',
                    background: 'var(--bg-elev)',
                    color: 'var(--accent)',
                    cursor: 'pointer',
                    whiteSpace: 'nowrap',
                  }}
                  onClick={() => onJumpTo!(c.jumpTarget!, c)}
                >
                  {resolveJumpLabel(c.jumpTarget, c)}
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/**
 * TelemetryTable —— 数值表（§9.4 AS 甄别:轻量排障视图——§8.4 图表的表格形态）。
 * 每机一行:电池/时钟链路/演出态/电压 sparkline。实时刷新(随 App 渲染周期)。
 */
export function TelemetryTable({
  robots,
  dsMap,
  strings,
}: {
  robots: RobotState[];
  dsMap: Map<number, MultiDsRobotStatus>;
  strings?: Partial<PreflightPanelStrings>;
}): JSX.Element {
  const { S } = useI18n();
  return (
    <section className="telemetry-table" aria-label={strings?.telemetryTitle ?? S.vtTitle}>
      <table>
        <thead>
          <tr><th>#</th><th>Batt</th><th>DS</th><th>Show</th></tr>
        </thead>
        <tbody>
          {robots.map((r) => {
            const ds = dsMap.get(r.robot);
            return (
              <tr key={r.robot} className={r.live ? '' : 'offline'}>
                <td>{r.robot}</td>
                <td>{ds?.linked ? `${ds.batteryVolts.toFixed(1)}V` : '—'}</td>
                <td>{ds?.state ?? '—'}</td>
                <td>{r.health?.showState ?? '—'}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}

/**
 * TopicBrowser —— 通用 NT topic 浏览器（§9.4 AS"任意 topic 绘图"的排障起步形态）。
 * 列出当前订阅到的全部 /roboatc/ topic + 最近值 + 更新频率;后续接通用绘图。
 */
export function TopicBrowser({
  robots,
  strings,
}: {
  robots: RobotState[];
  strings?: Partial<PreflightPanelStrings>;
}): JSX.Element {
  const { S } = useI18n();
  const topics: Array<{ name: string; value: string; hz: string }> = [];
  for (const r of robots) {
    const ds = r.robot;
    if (r.pose) {
      topics.push({
        name: `/roboatc/${ds}/pose`,
        value: `${r.pose.xM.toFixed(2)},${r.pose.yM.toFixed(2)}`,
        hz: r.live ? '20Hz' : '—',
      });
    }
    if (r.health) {
      topics.push({
        name: `/roboatc/${ds}/health`,
        value: r.health.showState,
        hz: 'on-change',
      });
    }
    topics.push({ name: `/roboatc/${ds}/telemetry/turretSpeedTarget`, value: 'mech', hz: '10Hz' });
    topics.push({ name: `/roboatc/${ds}/telemetry/turretSpeedActual`, value: 'mech', hz: '10Hz' });
    topics.push({ name: `/roboatc/${ds}/telemetry/turretVoltage`, value: 'mech', hz: '10Hz' });
    topics.push({ name: `/roboatc/${ds}/componentPoses`, value: 'json', hz: '10Hz' });
    topics.push({
      name: `/roboatc/${ds}/hardware`,
      value: r.hardware ? `${r.hardware.rioModel}` : '—',
      hz: 'on-boot',
    });
  }
  topics.push({ name: '/roboatc/clock', value: 'show-clock', hz: '10Hz' });
  return (
    <details className="topic-browser">
      <summary>
        {strings?.topicsSummary
          ? strings.topicsSummary(topics.length)
          : `${S.tbTitle} (${topics.length})`}
      </summary>
      <table>
        <thead>
          <tr>
            <th>{strings?.colTopic ?? S.tbColTopic}</th>
            <th>{strings?.colValue ?? S.tbColValue}</th>
            <th>{strings?.colRate ?? S.tbColUpdated}</th>
          </tr>
        </thead>
        <tbody>
          {topics.map((tp) => (
            <tr key={tp.name}>
              <td className="topic-name">{tp.name}</td>
              <td>{tp.value}</td>
              <td>{tp.hz}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </details>
  );
}
