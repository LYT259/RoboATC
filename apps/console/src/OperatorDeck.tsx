/**
 * OperatorDeck —— 主控屏幕按键板（§10.26：冲突优先放行置顶、选机、取消吸球并切换任务、可选单机停止、物理按键板配置）。
 *
 * 优先级排序（演控实时抢险零滚屏）：
 *  1. 活跃冲突优先放行卡（置顶，零滚屏即可一拍放行 A/B）；
 *  2. 目标单机选择行（明确隔离于全场急停）；
 *  3. 任务干预（取消吸球并切换）与可选单机停止；
 *  4. 实体按键板 / 宏键盘 / WebHID 键位映射；
 *  5. 可选内嵌本地模拟演练区（默认由 RadarDispatchView 置于折叠巡边之后）。
 *
 * 安全隔离：
 *  - 本组件仅在主控（master）模式启用；
 *  - 不含全场急停键——全场急停位于物理隔离的独立急停坞（.atc-global-estop-dock），
 *    任何单机选中均绝不影响全场急停的作用范围。
 */
import {
  SWITCH_TASK_KINDS,
  type ConflictPrediction,
  type DispatchConflictState,
  type KeypadCommandAck,
  type LanRobotSummary,
  type RobotId,
  type SwitchTaskKind,
} from '@roboatc/show-protocol';
import { useI18n } from './i18n';
import { formatRobotLabel } from './robotLabel';
import { PhysicalKeypadPanel } from './PhysicalKeypadPanel';
import type { PhysicalKeypadApi } from './usePhysicalKeypad';

export interface OperatorDeckProps {
  robots: LanRobotSummary[];
  selectedRobot: RobotId;
  conflicts: ConflictPrediction[];
  dispatches: DispatchConflictState[];
  estopLatched: boolean;
  isMockMode: boolean;
  lastAck: KeypadCommandAck | null;
  targetTaskKind: SwitchTaskKind;
  onTargetTaskKindChange: (kind: SwitchTaskKind) => void;
  physicalKeypad: PhysicalKeypadApi;
  onSelectRobot: (robot: RobotId) => void;
  onAssignPriority: (conflictId: string, priorityRobot: RobotId) => void;
  onCancelIntakeSwitch: (robot: RobotId, nextTaskKind: SwitchTaskKind) => void;
  onStopSingleRobot: (robot: RobotId) => void;
  onClearSingleStop: (robot: RobotId) => void;
  onTriggerYoloConflict: () => void;
  onTriggerIntakeFailure: (robot?: RobotId) => void;
  onTriggerPerimeterCheck: () => void;
  /** 为 false 时不在 deck 尾部渲染本地模拟演练区（由外层放置于巡边胶囊之下） */
  renderScenarios?: boolean;
}

/** 真实 FRC 队号显示完整队号（如 R8810）；9001–9009 / 902x 仿真号段保留快照规范短名（兼容 R01 / R21 契约） */
function displayDeckRobotName(robot: LanRobotSummary): string {
  if (robot.robot >= 9000 && robot.robot <= 9099) {
    return robot.name || `R${formatRobotLabel(robot.robot)}`;
  }
  return `R${formatRobotLabel(robot.robot)}`;
}

export function OperatorDeck({
  robots,
  selectedRobot,
  conflicts,
  dispatches,
  estopLatched,
  isMockMode,
  lastAck,
  targetTaskKind,
  onTargetTaskKindChange,
  physicalKeypad,
  onSelectRobot,
  onAssignPriority,
  onCancelIntakeSwitch,
  onStopSingleRobot,
  onClearSingleStop,
  onTriggerYoloConflict,
  onTriggerIntakeFailure,
  onTriggerPerimeterCheck,
  renderScenarios = true,
}: OperatorDeckProps): JSX.Element {
  const { S } = useI18n();

  const selected = robots.find((r) => r.robot === selectedRobot) ?? robots[0] ?? null;
  const robotName = (id: RobotId): string => {
    const found = robots.find((r) => r.robot === id);
    if (found) return displayDeckRobotName(found);
    return `R${formatRobotLabel(id)}`;
  };

  const taskKindLabel = (kind: SwitchTaskKind): string => {
    switch (kind) {
      case 'resume_show_path':
        return S.atcDeckTaskResume;
      case 'alternate_show':
        return S.atcDeckTaskAlt;
      case 'return_entry_exit':
        return S.atcDeckTaskReturn;
      case 'hold_position':
        return S.atcDeckTaskHold;
    }
  };

  const dispatchByConflict = new Map(dispatches.map((d) => [d.conflictId, d]));

  return (
    <section className="atc-card atc-deck" aria-label={S.atcDeckTitle}>
      <div className="atc-card-head">
        <h3>{S.atcDeckTitle}</h3>
        {lastAck && (
          <span className={`atc-pill ${lastAck.accepted ? 'ok' : 'warn'}`} role="status">
            {lastAck.accepted ? 'ACK ✓' : `REJECT: ${lastAck.rejectReason ?? ''}`}
          </span>
        )}
      </div>

      {/* 1. 活跃冲突优先放行卡（置顶：零滚屏即可一拍放行 A / B，完整冲突细节收纳于此） */}
      <div
        className={`atc-priority-zone ${conflicts.length > 0 ? 'has-conflicts' : 'is-clear'}`}
        data-testid="atc-priority-zone"
      >
        <div className="atc-priority-head">
          <span className="atc-subhead">{S.atcDeckPriorityTitle}</span>
          {conflicts.length > 0 && (
            <span className="atc-priority-count">{conflicts.length}</span>
          )}
        </div>
        {conflicts.length === 0 ? (
          <p className="atc-hint atc-priority-clear-hint">{S.atcDeckPriorityNone}</p>
        ) : (
          <>
            <div className="atc-conflict-list">
              {conflicts.map((c) => {
                const st = dispatchByConflict.get(c.conflictId);
                const botA = robots.find((r) => r.robot === c.robots[0]);
                const botB = robots.find((r) => r.robot === c.robots[1]);
                const nameA = robotName(c.robots[0]);
                const nameB = robotName(c.robots[1]);
                const conflictClosedOrAssigned =
                  st?.abortedByEstop === true ||
                  st?.phase === 'estop_aborted' ||
                  st?.phase === 'priority_assigned' ||
                  (st?.priorityRobot !== null && st?.priorityRobot !== undefined);
                const disableA =
                  estopLatched ||
                  conflictClosedOrAssigned ||
                  botA?.singleStopped === true ||
                  botA?.dsState === 'estopped';
                const disableB =
                  estopLatched ||
                  conflictClosedOrAssigned ||
                  botB?.singleStopped === true ||
                  botB?.dsState === 'estopped';
                const phaseText =
                  st?.phase === 'estop_aborted'
                    ? S.atcPhaseEstopAborted
                    : st?.phase === 'priority_assigned' && st.priorityRobot && st.yieldingRobot
                      ? S.atcPhasePriority(robotName(st.priorityRobot), robotName(st.yieldingRobot))
                      : st?.phase === 'waiting_both_stopped'
                        ? S.atcPhaseWaitBoth
                        : st?.phase === 'decelerating_both'
                          ? S.atcPhaseDecelBoth
                          : S.atcPhaseWarning;
                return (
                  <div key={c.conflictId} className={`atc-conflict-card sev-${c.severity}`}>
                    <div className="atc-conflict-meta">
                      <strong className="atc-mono">⚠ {S.atcEtaTag(nameA, nameB, c.etaS)}</strong>
                      <span>{phaseText}</span>
                    </div>
                    <div className="atc-priority-keys">
                      <button
                        type="button"
                        className={`atc-deck-key atc-key-priority ${st?.priorityRobot === c.robots[0] ? 'granted' : ''}`}
                        disabled={disableA}
                        onClick={() => onAssignPriority(c.conflictId, c.robots[0])}
                      >
                        {S.atcDeckPriorityBtn(nameA)}
                      </button>
                      <button
                        type="button"
                        className={`atc-deck-key atc-key-priority ${st?.priorityRobot === c.robots[1] ? 'granted' : ''}`}
                        disabled={disableB}
                        onClick={() => onAssignPriority(c.conflictId, c.robots[1])}
                      >
                        {S.atcDeckPriorityBtn(nameB)}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
            <p className="atc-hint">{S.atcDeckPriorityRule}</p>
          </>
        )}
      </div>

      {/* 2. 目标单机选择行（显式提示不影响全场急停） */}
      <div className="atc-subblock">
        <div className="atc-subhead">{S.atcDeckSelectRobot}</div>
        <div className="atc-robot-keys" role="radiogroup" aria-label={S.atcDeckSelectRobot}>
          {robots.map((r) => {
            const label = displayDeckRobotName(r);
            return (
              <button
                key={r.robot}
                type="button"
                className={`atc-deck-key atc-robot-key ${selectedRobot === r.robot ? 'selected' : ''} ${r.activeFault ? 'fault' : ''} ${r.singleStopped ? 'single-stopped' : ''}`}
                aria-pressed={selectedRobot === r.robot}
                onClick={() => onSelectRobot(r.robot)}
              >
                <strong>{label}</strong>
                <small>#{r.robot}</small>
                {r.activeFault && <span className="atc-fault-dot" title={S.atcMonIntakeFault} />}
              </button>
            );
          })}
        </div>
      </div>

      {/* 3. 取消吸球并切换任务 */}
      <div className="atc-subblock">
        <div className="atc-subhead">{S.atcDeckTaskTitle}</div>
        <div className="atc-task-switch-row">
          <select
            aria-label={S.atcDeckTaskTitle}
            value={targetTaskKind}
            onChange={(e) => onTargetTaskKindChange(e.target.value as SwitchTaskKind)}
          >
            {SWITCH_TASK_KINDS.map((k) => (
              <option key={k} value={k}>
                {taskKindLabel(k)}
              </option>
            ))}
          </select>
          <button
            type="button"
            className={`atc-deck-key atc-key-task ${selected?.activeFault ? 'urgent' : ''}`}
            disabled={!selected || estopLatched || selected.singleStopped}
            onClick={() => {
              if (selected) onCancelIntakeSwitch(selected.robot, targetTaskKind);
            }}
          >
            {selected ? S.atcDeckCancelIntakeBtn(displayDeckRobotName(selected)) : S.atcDeckTaskTitle}
          </button>
        </div>
      </div>

      {/* 4. 可选单机停止（与全场急停视觉与逻辑严格隔离） */}
      <div className="atc-subblock atc-single-stop-box">
        <div className="atc-subhead">{S.atcDeckSingleStopTitle}</div>
        {selected && (
          <div className="atc-inline-actions">
            {selected.singleStopped ? (
              <button
                type="button"
                className="atc-deck-key atc-key-single-clear"
                disabled={estopLatched}
                onClick={() => onClearSingleStop(selected.robot)}
              >
                {S.atcDeckSingleClearBtn(displayDeckRobotName(selected))}
              </button>
            ) : (
              <button
                type="button"
                className="atc-deck-key atc-key-single-stop"
                disabled={estopLatched}
                onClick={() => onStopSingleRobot(selected.robot)}
              >
                {S.atcDeckSingleStopBtn(displayDeckRobotName(selected))}
              </button>
            )}
          </div>
        )}
      </div>

      {/* 5. 实体按键板 / 外接小键盘 / 宏键盘 / WebHID 键位图与自定义映射 */}
      <PhysicalKeypadPanel keypad={physicalKeypad} readonlyMode={false} />

      {/* 6. 本地模拟演练快捷触发（standalone 兼容出口；RadarDispatchView 中置于巡边胶囊下方） */}
      {renderScenarios && isMockMode && (
        <div className="atc-subblock atc-sim-scenarios">
          <div className="atc-subhead">{S.atcDeckScenarioTitle}</div>
          <div className="atc-scenario-keys">
            <button
              type="button"
              className="atc-deck-key"
              disabled={estopLatched}
              onClick={onTriggerYoloConflict}
            >
              {S.atcDeckSimConflict}
            </button>
            <button
              type="button"
              className="atc-deck-key"
              disabled={estopLatched}
              onClick={() => onTriggerIntakeFailure(selected?.robot)}
            >
              {S.atcDeckSimIntakeFail}
            </button>
            <button
              type="button"
              className="atc-deck-key"
              disabled={estopLatched}
              onClick={onTriggerPerimeterCheck}
            >
              {S.atcDeckSimPerimeter}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
