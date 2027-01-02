/**
 * ManagedSimPanel —— §10.12 应用内一键无硬件托管模拟演出与机构卡点联动面板（Wave 1 独立组件）。
 *
 * 设计要点：
 *  - 所有文案经 `strings` prop 注入并提供完整中文默认词表，Wave 2 一行接入 10 语 `Strings`；
 *  - 全部颜色走 styles.css 既有深/浅中性灰 CSS 变量 token，零写死色值，支持 he-IL RTL；
 *  - 急停按钮永远可达且双击绝不复位；解除急停与解除急停后保持锁均采用显式二次人工确认，严守安全红线；
 *  - 支持完整卡片与 `compact` 紧凑模式，便于 Wave 2 挂入项目准备页与现场演控侧栏。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { MechChannel, MechComponentPose, RobotId } from '@roboatc/show-protocol';
import type {
  ManagedSimBackendMode,
  ManagedSimBlockReason,
  ManagedSimCuePresetId,
  ManagedSimGateResult,
  ManagedSimLifecycleState,
  ManagedSimSafetyContext,
  ManagedSimScenarioId,
  ManagedSimSnapshot,
} from './managedSim';
import type { ManagedSimApi } from './useManagedSim';
import {
  getManagedSimBridge,
  useManagedSimBridgeSnapshot,
  type ManagedSimRuntimeBridge,
} from './runtime/managedSimBridge';
import type { Strings } from './ui-strings';
import './managedSim.css';

const SCENARIO_IDS: readonly ManagedSimScenarioId[] = [
  'showcase-cues',
  'yolo-conflict',
  'intake-fail',
  'combined',
  'none',
];

const CUE_PRESETS: readonly ManagedSimCuePresetId[] = [
  'salute',
  'turret-left',
  'turret-right',
  'shooter-aim',
  'intake-deploy',
  'arm-wave',
  'hold-safe',
];

const FALLBACK_DEFAULT_TEAMS: readonly RobotId[] = [9001, 9002, 9003, 9004, 9005, 9006];

function buildFallbackIdleGates(safety: ManagedSimSafetyContext): {
  start: ManagedSimGateResult;
  stop: ManagedSimGateResult;
  scenario: ManagedSimGateResult;
  cue: ManagedSimGateResult;
  clearEstop: ManagedSimGateResult;
  releaseHold: ManagedSimGateResult;
} {
  const startReason: ManagedSimBlockReason | null = safety.readonlyMode
    ? 'readonly_station'
    : safety.globalEstopLatched
      ? 'global_estop_latched'
      : safety.realHardwareConnected
        ? 'real_hardware_connected'
        : safety.dryTestLocked
          ? 'dry_test_locked'
          : safety.showPhase !== 'idle'
            ? 'show_active'
            : null;
  const allowedGate: ManagedSimGateResult = { allowed: true, reason: null, detail: null };
  const blocked = (reason: ManagedSimBlockReason): ManagedSimGateResult => ({
    allowed: false,
    reason,
    detail: null,
  });
  return {
    start: startReason ? blocked(startReason) : allowedGate,
    stop: blocked('already_idle'),
    scenario: startReason ? blocked(startReason) : allowedGate,
    cue: blocked('not_running'),
    clearEstop: blocked('not_estopped'),
    releaseHold: blocked('not_in_hold'),
  };
}

export interface ManagedSimPanelStrings {
  title: string;
  subtitle: string;
  stateIdle: string;
  stateStarting: string;
  stateRunning: string;
  stateStopping: string;
  stateError: string;
  modeHttp: string;
  modeFallback: string;
  fallbackBadgeHint: string;
  startBtn: string;
  stopBtn: string;
  estopBtn: string;
  requestClearEstopBtn: string;
  confirmClearEstopBtn: string;
  cancelBtn: string;
  releaseHoldBtn: string;
  resetErrorBtn: string;
  scenarioLabel: string;
  teamCountLabel: string;
  seedLabel: string;
  controlPortLabel: string;
  ntPortLabel: string;
  isolatedPortsLabel: (ntStart: number, count: number, ctrlPort: number) => string;
  cueSectionTitle: string;
  cueTargetLabel: string;
  cueTargetAll: string;
  robotsTableTitle: string;
  robotsEmpty: string;
  postEstopHoldNotice: string;
  estopLatchedBanner: (reason: string) => string;
  scenarioName: (id: ManagedSimScenarioId) => string;
  cuePresetName: (id: ManagedSimCuePresetId) => string;
  blockReasonText: (reason: ManagedSimBlockReason) => string;
  colRobot: string;
  colPort: string;
  colTurret: string;
  colShooter: string;
  colIntake: string;
  colArm: string;
  colVoltage: string;
  intakeOn: string;
  intakeOff: string;
}

export const MANAGED_SIM_STRINGS_ZH: ManagedSimPanelStrings = {
  title: '一键托管模拟演出',
  subtitle: '无硬件启动隔离端口 NT4 机队并实时驱动 5 节点机构卡点姿态',
  stateIdle: '待机',
  stateStarting: '启动中…',
  stateRunning: '运行中',
  stateStopping: '停止中…',
  stateError: '异常',
  modeHttp: '本地 NT4 托管服务',
  modeFallback: '确定性本地回退',
  fallbackBadgeHint: '未检测到本地托管控制端口，已启用零随机确定性机构仿真回退',
  startBtn: '一键启动模拟',
  stopBtn: '安全停止',
  estopBtn: '模拟急停',
  requestClearEstopBtn: '申请解除急停',
  confirmClearEstopBtn: '确认安全并解除急停',
  cancelBtn: '取消',
  releaseHoldBtn: '确认解除保持锁',
  resetErrorBtn: '清除报错',
  scenarioLabel: '仿真场景',
  teamCountLabel: '模拟机数',
  seedLabel: '随机种子',
  controlPortLabel: '控制端口',
  ntPortLabel: 'NT4 起始口',
  isolatedPortsLabel: (ntStart, count, ctrlPort) =>
    `隔离端口 · NT4 :${ntStart}–${ntStart + count - 1} · 控制 :${ctrlPort}`,
  cueSectionTitle: '机构卡点预览联动',
  cueTargetLabel: '作用对象',
  cueTargetAll: '全队联动',
  robotsTableTitle: '机队机构实时姿态与遥测',
  robotsEmpty: '点击「一键启动模拟」拉起虚拟机器人机队。',
  postEstopHoldNotice: '急停已解除，机队仍锁定在安全保持态（绝不自动恢复运动），请人工确认后再解除保持。',
  estopLatchedBanner: (reason) => `仿真急停已锁存（${reason}）：全部机构与底盘已冻结归零，双击急停绝不复位。`,
  scenarioName: (id) => {
    switch (id) {
      case 'showcase-cues':
        return '示范演出 · 卡点联动';
      case 'yolo-conflict':
        return '视觉改线冲突（§10.26）';
      case 'intake-fail':
        return '吸球失败换任务（§10.26）';
      case 'combined':
        return '综合联排（冲突+吸球）';
      case 'none':
        return '基础待命机队';
    }
  },
  cuePresetName: (id) => {
    switch (id) {
      case 'salute':
        return '开场致敬';
      case 'turret-left':
        return '炮塔左扫 +45°';
      case 'turret-right':
        return '炮塔右扫 -45°';
      case 'shooter-aim':
        return '发射仰角锁靶';
      case 'intake-deploy':
        return '吸球展开';
      case 'arm-wave':
        return '机械臂挥手';
      case 'hold-safe':
        return '安全归零';
    }
  },
  blockReasonText: (reason) => {
    switch (reason) {
      case 'readonly_station':
        return '只读监看端不可启停模拟（仅保留急停）';
      case 'real_hardware_connected':
        return '已连接真机，禁止同时拉起托管仿真防误操作';
      case 'global_estop_latched':
        return '全场急停锁存中，操作已安全拦截';
      case 'sim_estop_latched':
        return '仿真急停已锁存，需先二次确认解除';
      case 'dry_test_locked':
        return '干测试锁已开启：禁止启动运动仿真或机构动作';
      case 'show_active':
        return '演出进行中禁止启停或切换场景';
      case 'transition_in_progress':
        return '状态切换中，请稍候';
      case 'not_running':
        return '请先启动模拟机队';
      case 'already_idle':
        return '模拟机队未运行';
      case 'post_estop_hold':
        return '当前处于急停后安全保持锁，请先确认解除保持';
      case 'not_estopped':
        return '当前未处于急停状态';
      case 'not_in_hold':
        return '当前未处于保持态';
      case 'confirmation_required':
        return '需要显式人工确认';
      case 'invalid_ports':
        return '隔离端口配置非法或存在冲突';
    }
  },
  colRobot: '队号',
  colPort: 'NT4 端口',
  colTurret: '炮塔',
  colShooter: '发射俯仰',
  colIntake: '吸球',
  colArm: '机械臂',
  colVoltage: '电压',
  intakeOn: '运行',
  intakeOff: '收拢',
};

/** 将主仓 10 语 Strings 映射为 ManagedSimPanelStrings（驻留懒加载分包内，零膨胀首屏主包） */
export function managedSimPanelStringsFromI18n(S: Strings): ManagedSimPanelStrings {
  return {
    title: S.msimTitle,
    subtitle: S.msimSubtitle,
    stateIdle: S.msimStateIdle,
    stateStarting: S.msimStateStarting,
    stateRunning: S.msimStateRunning,
    stateStopping: S.msimStateStopping,
    stateError: S.msimStateError,
    modeHttp: S.msimModeHttp,
    modeFallback: S.msimModeFallback,
    fallbackBadgeHint: S.msimFallbackHint,
    startBtn: S.msimStartBtn,
    stopBtn: S.msimStopBtn,
    estopBtn: S.msimEstopBtn,
    requestClearEstopBtn: S.msimRequestClearEstopBtn,
    confirmClearEstopBtn: S.msimConfirmClearEstopBtn,
    cancelBtn: S.msimCancelBtn,
    releaseHoldBtn: S.msimReleaseHoldBtn,
    resetErrorBtn: S.msimResetErrorBtn,
    scenarioLabel: S.msimScenarioLabel,
    teamCountLabel: S.msimTeamCountLabel,
    seedLabel: S.msimSeedLabel,
    controlPortLabel: S.msimControlPortLabel,
    ntPortLabel: S.msimNtPortLabel,
    isolatedPortsLabel: S.msimIsolatedPortsLabel,
    cueSectionTitle: S.msimCueSectionTitle,
    cueTargetLabel: S.msimCueTargetLabel,
    cueTargetAll: S.msimCueTargetAll,
    robotsTableTitle: S.msimRobotsTableTitle,
    robotsEmpty: S.msimRobotsEmpty,
    postEstopHoldNotice: S.msimPostEstopHoldNotice,
    estopLatchedBanner: S.msimEstopLatchedBanner,
    scenarioName: (id) => {
      switch (id) {
        case 'showcase-cues':
          return S.msimScShowcase;
        case 'yolo-conflict':
          return S.msimScYoloConflict;
        case 'intake-fail':
          return S.msimScIntakeFail;
        case 'combined':
          return S.msimScCombined;
        case 'none':
          return S.msimScNone;
      }
    },
    cuePresetName: (id) => {
      switch (id) {
        case 'salute':
          return S.msimCueSalute;
        case 'turret-left':
          return S.msimCueTurretLeft;
        case 'turret-right':
          return S.msimCueTurretRight;
        case 'shooter-aim':
          return S.msimCueShooterAim;
        case 'intake-deploy':
          return S.msimCueIntakeDeploy;
        case 'arm-wave':
          return S.msimCueArmWave;
        case 'hold-safe':
          return S.msimCueHoldSafe;
      }
    },
    blockReasonText: (reason) => {
      switch (reason) {
        case 'readonly_station':
          return S.msimBlockReadonly;
        case 'real_hardware_connected':
          return S.msimBlockRealHw;
        case 'global_estop_latched':
          return S.msimBlockGlobalEstop;
        case 'sim_estop_latched':
          return S.msimBlockSimEstop;
        case 'dry_test_locked':
          return S.msimBlockDryTest;
        case 'show_active':
          return S.msimBlockShowActive;
        case 'transition_in_progress':
          return S.msimBlockTransition;
        case 'not_running':
          return S.msimBlockNotRunning;
        case 'already_idle':
          return S.msimBlockAlreadyIdle;
        case 'post_estop_hold':
          return S.msimBlockPostHold;
        case 'not_estopped':
          return S.msimBlockNotEstopped;
        case 'not_in_hold':
          return S.msimBlockNotInHold;
        case 'confirmation_required':
          return S.msimBlockConfirmReq;
        case 'invalid_ports':
          return S.msimBlockInvalidPorts;
      }
    },
    colRobot: S.msimColRobot,
    colPort: S.msimColPort,
    colTurret: S.msimColTurret,
    colShooter: S.msimColShooter,
    colIntake: S.msimColIntake,
    colArm: S.msimColArm,
    colVoltage: S.msimColVoltage,
    intakeOn: S.msimIntakeOn,
    intakeOff: S.msimIntakeOff,
  };
}

export interface ManagedSimPanelProps {
  sim: ManagedSimApi;
  compact?: boolean;
  /** 嵌入式子页签模式（用于「机队与联调」子页签，收紧边距与圆角） */
  embedded?: boolean;
  strings?: Partial<ManagedSimPanelStrings>;
}

function stateLabel(st: ManagedSimLifecycleState, s: ManagedSimPanelStrings): string {
  switch (st) {
    case 'idle':
      return s.stateIdle;
    case 'starting':
      return s.stateStarting;
    case 'running':
      return s.stateRunning;
    case 'stopping':
      return s.stateStopping;
    case 'error':
      return s.stateError;
  }
}

function backendLabel(mode: ManagedSimBackendMode | null, s: ManagedSimPanelStrings): string | null {
  if (mode === 'managed_http') return s.modeHttp;
  if (mode === 'deterministic_fallback') return s.modeFallback;
  return null;
}

function radToDeg(rad: number): string {
  return `${Math.round((rad * 180) / Math.PI)}°`;
}

export function ManagedSimPanel({
  sim,
  compact = false,
  embedded = false,
  strings,
}: ManagedSimPanelProps): JSX.Element {
  const S = useMemo<ManagedSimPanelStrings>(
    () => ({ ...MANAGED_SIM_STRINGS_ZH, ...(strings ?? {}) }),
    [strings],
  );
  const { snapshot, startGate, stopGate, scenarioGate, cueGate, clearEstopGate, releaseHoldGate } = sim;
  const [confirmingClear, setConfirmingClear] = useState(false);
  const [cueTarget, setCueTarget] = useState<RobotId | 'all'>('all');
  const [ctrlPortDraft, setCtrlPortDraft] = useState<string>(() => String(snapshot.config.ports.controlPort));
  const [ntPortDraft, setNtPortDraft] = useState<string>(() => String(snapshot.config.ports.ntPortStart));
  const prevCtrlPortRef = useRef(snapshot.config.ports.controlPort);
  const prevNtPortRef = useRef(snapshot.config.ports.ntPortStart);
  useEffect(() => {
    if (prevCtrlPortRef.current !== snapshot.config.ports.controlPort) {
      prevCtrlPortRef.current = snapshot.config.ports.controlPort;
      setCtrlPortDraft(String(snapshot.config.ports.controlPort));
    }
  }, [snapshot.config.ports.controlPort]);
  useEffect(() => {
    if (prevNtPortRef.current !== snapshot.config.ports.ntPortStart) {
      prevNtPortRef.current = snapshot.config.ports.ntPortStart;
      setNtPortDraft(String(snapshot.config.ports.ntPortStart));
    }
  }, [snapshot.config.ports.ntPortStart]);
  const effectiveCueTarget: RobotId | 'all' =
    cueTarget === 'all' || snapshot.config.teams.includes(cueTarget) ? cueTarget : 'all';

  const modeBadge = backendLabel(snapshot.backendMode, S);
  const statusTone = snapshot.estopLatched
    ? 'bad'
    : snapshot.state === 'running'
      ? 'ok'
      : snapshot.state === 'error'
        ? 'bad'
        : snapshot.state === 'starting' || snapshot.state === 'stopping'
          ? 'warn'
          : 'idle';

  const activeBlockReason =
    !startGate.allowed && snapshot.state === 'idle'
      ? startGate.reason
      : !cueGate.allowed && snapshot.state === 'running' && cueGate.reason !== 'not_running'
        ? cueGate.reason
        : null;

  return (
    <section
      className={`msim-panel ${compact ? 'is-compact' : ''} ${embedded ? 'is-embedded' : ''} tone-${statusTone}`}
      data-testid="managed-sim-panel"
      data-msim-state={snapshot.state}
      data-msim-estop={snapshot.estopLatched ? 'true' : 'false'}
      data-msim-backend={snapshot.backendMode ?? 'none'}
      aria-label={S.title}
    >
      <header className="msim-head">
        <div className="msim-title-wrap">
          <h3 className="msim-title">{S.title}</h3>
          {!compact && <p className="msim-subtitle">{S.subtitle}</p>}
        </div>
        <div className="msim-badges">
          <span className={`msim-pill st-${statusTone}`} data-testid="msim-state-badge">
            {stateLabel(snapshot.state, S)}
          </span>
          {modeBadge && (
            <span
              className={`msim-pill mode-${snapshot.backendMode}`}
              title={snapshot.backendMode === 'deterministic_fallback' ? S.fallbackBadgeHint : undefined}
              data-testid="msim-backend-badge"
            >
              {modeBadge}
            </span>
          )}
        </div>
      </header>

      {/* 安全告警与急停锁存横幅（fail-closed 高亮） */}
      {snapshot.estopLatched && (
        <div className="msim-alert is-bad" role="alert" data-testid="msim-estop-banner">
          <span>
            {S.estopLatchedBanner(snapshot.estopReason ?? 'operator')}
            {clearEstopGate.reason === 'global_estop_latched' && (
              <>
                {' '}
                <strong data-testid="msim-upstream-estop-hint">
                  {S.blockReasonText('global_estop_latched')}
                </strong>
              </>
            )}
          </span>
          <div className="msim-alert-actions">
            {!confirmingClear ? (
              <button
                type="button"
                className="msim-btn"
                data-testid="msim-request-clear-estop"
                disabled={!clearEstopGate.allowed}
                title={clearEstopGate.reason ? S.blockReasonText(clearEstopGate.reason) : undefined}
                onClick={() => setConfirmingClear(true)}
              >
                {S.requestClearEstopBtn}
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className="msim-btn is-warn"
                  data-testid="msim-confirm-clear-estop"
                  disabled={!clearEstopGate.allowed}
                  onClick={() => {
                    setConfirmingClear(false);
                    void sim.clearEstop(true);
                  }}
                >
                  {S.confirmClearEstopBtn}
                </button>
                <button
                  type="button"
                  className="msim-btn"
                  data-testid="msim-cancel-clear-estop"
                  onClick={() => setConfirmingClear(false)}
                >
                  {S.cancelBtn}
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {!snapshot.estopLatched && snapshot.postEstopHold && (
        <div className="msim-alert is-warn" role="status" data-testid="msim-post-hold-banner">
          <span>{S.postEstopHoldNotice}</span>
          <button
            type="button"
            className="msim-btn is-warn"
            data-testid="msim-release-hold-btn"
            disabled={!releaseHoldGate.allowed}
            onClick={() => void sim.releasePostEstopHold(true)}
          >
            {S.releaseHoldBtn}
          </button>
        </div>
      )}

      {snapshot.lastError && (
        <div className="msim-alert is-bad" role="alert" data-testid="msim-error-banner">
          <span>{snapshot.lastError}</span>
          <button type="button" className="msim-btn" onClick={() => sim.resetError()}>
            {S.resetErrorBtn}
          </button>
        </div>
      )}

      {activeBlockReason && !snapshot.estopLatched && !snapshot.postEstopHold && (
        <div className="msim-gate-hint" role="status" data-testid="msim-gate-hint">
          {S.blockReasonText(activeBlockReason)}
        </div>
      )}

      {/* 主操作条：启动 / 停止 / 急停（急停永远可达） */}
      <div className="msim-toolbar">
        <button
          type="button"
          className="msim-btn is-primary"
          data-testid="msim-start-btn"
          disabled={!startGate.allowed || snapshot.state === 'running'}
          title={startGate.reason ? S.blockReasonText(startGate.reason) : undefined}
          onClick={() => void sim.start()}
        >
          {S.startBtn}
        </button>
        <button
          type="button"
          className="msim-btn"
          data-testid="msim-stop-btn"
          disabled={!stopGate.allowed}
          onClick={() => void sim.stop()}
        >
          {S.stopBtn}
        </button>
        <button
          type="button"
          className="msim-btn is-danger msim-estop-btn"
          data-testid="msim-estop-btn"
          onClick={() => {
            setConfirmingClear(false);
            void sim.estop('panel_estop');
          }}
        >
          {S.estopBtn}
        </button>
        <span className="msim-port-chip" data-testid="msim-port-summary">
          {S.isolatedPortsLabel(
            snapshot.config.ports.ntPortStart,
            snapshot.config.teams.length,
            snapshot.config.ports.controlPort,
          )}
        </span>
      </div>

      {/* 场景、机队数量与种子配置 */}
      <div className="msim-config-row">
        <label className="msim-field">
          <span>{S.scenarioLabel}</span>
          <select
            data-testid="msim-scenario-select"
            value={snapshot.config.scenario}
            disabled={!scenarioGate.allowed}
            onChange={(e) => void sim.setScenario(e.target.value as ManagedSimScenarioId)}
          >
            {SCENARIO_IDS.map((sc) => (
              <option key={sc} value={sc}>
                {S.scenarioName(sc)}
              </option>
            ))}
          </select>
        </label>

        <label className="msim-field is-narrow">
          <span>{S.teamCountLabel}</span>
          <select
            data-testid="msim-count-select"
            value={snapshot.config.teams.length}
            disabled={snapshot.state !== 'idle'}
            onChange={(e) => sim.setTeamCount(Number(e.target.value))}
          >
            {[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        </label>

        {!compact && (
          <>
            <label className="msim-field is-narrow">
              <span>{S.seedLabel}</span>
              <input
                type="number"
                data-testid="msim-seed-input"
                value={snapshot.config.seed}
                disabled={snapshot.state !== 'idle'}
                onChange={(e) => sim.setSeed(Number(e.target.value))}
              />
            </label>
            <label className="msim-field is-narrow">
              <span>{S.controlPortLabel}</span>
              <input
                type="number"
                min={1024}
                max={65535}
                data-testid="msim-ctrl-port-input"
                value={ctrlPortDraft}
                disabled={snapshot.state !== 'idle'}
                onChange={(e) => {
                  const v = e.target.value;
                  setCtrlPortDraft(v);
                  const n = Number(v);
                  if (Number.isInteger(n) && n >= 1024 && n <= 65535) sim.setControlPort(n);
                }}
                onBlur={() => setCtrlPortDraft(String(snapshot.config.ports.controlPort))}
              />
            </label>
            <label className="msim-field is-narrow">
              <span>{S.ntPortLabel}</span>
              <input
                type="number"
                min={1024}
                max={65535}
                data-testid="msim-nt-port-input"
                value={ntPortDraft}
                disabled={snapshot.state !== 'idle'}
                onChange={(e) => {
                  const v = e.target.value;
                  setNtPortDraft(v);
                  const n = Number(v);
                  if (Number.isInteger(n) && n >= 1024 && n <= 65535) sim.setNtPortStart(n);
                }}
                onBlur={() => setNtPortDraft(String(snapshot.config.ports.ntPortStart))}
              />
            </label>
          </>
        )}
      </div>

      {/* 机构卡点动画快捷预览条 */}
      <div className="msim-cue-block">
        <div className="msim-cue-head">
          <span className="msim-section-label">{S.cueSectionTitle}</span>
          <label className="msim-cue-target">
            <span>{S.cueTargetLabel}</span>
            <select
              data-testid="msim-cue-target"
              value={effectiveCueTarget === 'all' ? 'all' : String(effectiveCueTarget)}
              disabled={snapshot.robots.length === 0}
              onChange={(e) => setCueTarget(e.target.value === 'all' ? 'all' : Number(e.target.value))}
            >
              <option value="all">{S.cueTargetAll}</option>
              {snapshot.config.teams.map((t) => (
                <option key={t} value={String(t)}>
                  {t}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="msim-cue-grid">
          {CUE_PRESETS.map((preset) => {
            const active = snapshot.activeCue?.preset === preset;
            return (
              <button
                key={preset}
                type="button"
                className={`msim-cue-btn ${active ? 'is-active' : ''}`}
                data-testid={`msim-cue-${preset}`}
                disabled={!cueGate.allowed}
                title={cueGate.reason ? S.blockReasonText(cueGate.reason) : undefined}
                onClick={() => void sim.triggerCuePreview(preset, effectiveCueTarget)}
              >
                {S.cuePresetName(preset)}
              </button>
            );
          })}
        </div>
      </div>

      {/* 逐机实时机构遥测表（非紧凑模式或运行时展示） */}
      {!compact && (
        <div className="msim-robots-block">
          <div className="msim-section-label">{S.robotsTableTitle}</div>
          {snapshot.robots.length === 0 ? (
            <p className="msim-empty">{S.robotsEmpty}</p>
          ) : (
            <div className="msim-table-wrap">
              <table className="msim-table" data-testid="msim-robots-table">
                <thead>
                  <tr>
                    <th>{S.colRobot}</th>
                    <th>{S.colPort}</th>
                    <th>{S.colTurret}</th>
                    <th>{S.colShooter}</th>
                    <th>{S.colIntake}</th>
                    <th>{S.colArm}</th>
                    <th>{S.colVoltage}</th>
                  </tr>
                </thead>
                <tbody>
                  {snapshot.robots.map((r) => (
                    <tr
                      key={r.team}
                      className={r.estopped ? 'is-estopped' : ''}
                      data-robot={r.team}
                    >
                      <td className="msim-mono">{r.team}</td>
                      <td className="msim-mono">:{r.ntPort}</td>
                      <td className="msim-mono">{radToDeg(r.mech.turretYawRad)}</td>
                      <td className="msim-mono">
                        {radToDeg(r.mech.shooterPitchRad)} · {Math.round(r.mech.shooterRpm)}
                      </td>
                      <td className="msim-mono">
                        {r.mech.intakeActive ? S.intakeOn : S.intakeOff} ({radToDeg(r.mech.intakeDeployRad)})
                      </td>
                      <td className="msim-mono">{radToDeg(r.mech.armAngleRad)}</td>
                      <td className="msim-mono">{r.mech.turretVoltage.toFixed(1)}V</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

export interface ManagedSimSectionProps {
  initialTeams?: RobotId[];
  safety: ManagedSimSafetyContext;
  i18n: Strings;
  compact?: boolean;
  /** 嵌入式子页签模式（用于「机队与联调」子页签） */
  embedded?: boolean;
  /** 可选注入独立 ManagedSimRuntimeBridge 实例（缺省使用全局会话级单例） */
  bridge?: ManagedSimRuntimeBridge;
  onMechSample?: (robot: RobotId, sample: { channel: MechChannel; value: number }) => void;
  onComponentPoses?: (robot: RobotId, poses: MechComponentPose[]) => void;
  onGlobalEstopRequest?: (reason: string) => void;
  onRegisterEstop?: (fn: (reason: string) => void) => void;
}

const seededManagedSimBridges = new WeakSet<ManagedSimRuntimeBridge>();

/** 自包含懒加载宿主组件：接入会话级常驻 `runtime/managedSimBridge`（切至 `perform → 3D` 持续推送机构姿态与轮询） */
export function ManagedSimSection({
  initialTeams,
  safety,
  i18n,
  compact = false,
  embedded = false,
  bridge: bridgeProp,
  onMechSample,
  onComponentPoses,
  onGlobalEstopRequest,
  onRegisterEstop,
}: ManagedSimSectionProps): JSX.Element {
  const bridge = bridgeProp ?? getManagedSimBridge();
  const bridgeSnap = useManagedSimBridgeSnapshot(bridge);

  // 同步遥测汇出与急停总线回调（卸载时不清空，保证切至 perform -> 3D 仍持续推送 5 节点机构姿态）
  useEffect(() => {
    bridge.setSinks({
      onMechSample,
      onComponentPoses,
      onGlobalEstopRequest,
    });
  }, [bridge, onMechSample, onComponentPoses, onGlobalEstopRequest]);

  // 同步最新安全门上下文（全局急停锁存实时 fail-closed 同步）
  useEffect(() => {
    bridge.updateSafety(safety);
  }, [
    bridge,
    safety.dryTestLocked,
    safety.realHardwareConnected,
    safety.showPhase,
    safety.globalEstopLatched,
    safety.readonlyMode,
  ]);

  // 预热懒加载控制器，并仅在首次空闲挂载时同步初始队号（切页往返不覆盖用户运行态配置）
  useEffect(() => {
    void bridge.ensureLoaded().then((ctrl) => {
      if (seededManagedSimBridges.has(bridge)) return;
      seededManagedSimBridges.add(bridge);
      if (initialTeams && initialTeams.length > 0 && ctrl.getSnapshot().state === 'idle') {
        void bridge.setTeamCount(initialTeams.length);
      }
    });
  }, [bridge, initialTeams]);

  useEffect(() => {
    onRegisterEstop?.((reason: string) => {
      void bridge.estop(reason, { notifyGlobal: false });
    });
  }, [bridge, onRegisterEstop]);

  const fallbackSnapshot = useMemo<ManagedSimSnapshot>(
    () => ({
      state: 'idle',
      backendMode: null,
      fallbackReason: null,
      config: {
        teams:
          initialTeams && initialTeams.length > 0
            ? [...initialTeams]
            : [...FALLBACK_DEFAULT_TEAMS],
        scenario: 'showcase-cues',
        seed: 42,
        freeRun: false,
        allowFallback: true,
        ports: {
          host: '127.0.0.1',
          controlPort: 15890,
          ntPortStart: 15801,
          dsPortStart: 15101,
          isolatedMode: true,
        },
      },
      estopLatched: safety.globalEstopLatched,
      estopReason: null,
      postEstopHold: false,
      activeCue: null,
      startedAtMs: null,
      lastUpdatedAtMs: 0,
      lastError: null,
      robots: [],
      auditLog: [],
    }),
    [initialTeams, safety.globalEstopLatched],
  );

  const activeSnapshot = bridgeSnap.controllerSnapshot ?? fallbackSnapshot;
  const activeGates = useMemo(
    () => bridgeSnap.gates ?? buildFallbackIdleGates(safety),
    [bridgeSnap.gates, safety],
  );

  const sim = useMemo<ManagedSimApi>(
    () => ({
      snapshot: activeSnapshot,
      startGate: activeGates.start,
      stopGate: activeGates.stop,
      scenarioGate: activeGates.scenario,
      cueGate: activeGates.cue,
      clearEstopGate: activeGates.clearEstop,
      releaseHoldGate: activeGates.releaseHold,
      start: () => bridge.start(),
      stop: () => bridge.stop(),
      estop: (reason, opts) => bridge.estop(reason, opts),
      clearEstop: (confirmed) => bridge.clearEstop(confirmed),
      releasePostEstopHold: (confirmed) => bridge.releasePostEstopHold(confirmed),
      setScenario: (sc) => bridge.setScenario(sc),
      setTeamCount: (count) => {
        void bridge.setTeamCount(count);
      },
      setSeed: (seed) => {
        void bridge.setSeed(seed);
      },
      setControlPort: (port) => {
        void bridge.setControlPort(port);
      },
      setNtPortStart: (port) => {
        void bridge.setNtPortStart(port);
      },
      setIsolatedMode: (isolated) => {
        void bridge.setIsolatedMode(isolated);
      },
      triggerCuePreview: (preset, targetRobot) => bridge.triggerCuePreview(preset, targetRobot),
      resetError: () => bridge.resetError(),
    }),
    [activeSnapshot, activeGates, bridge],
  );

  const strings = useMemo(() => managedSimPanelStringsFromI18n(i18n), [i18n]);

  return (
    <div className={`msim-section-wrap${embedded ? ' is-embedded' : ''}`}>
      <ManagedSimPanel sim={sim} compact={compact} embedded={embedded} strings={strings} />
    </div>
  );
}
