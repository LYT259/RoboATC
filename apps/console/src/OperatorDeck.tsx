/**
 * OperatorDeck —— 主控屏幕按键板（§10.26：指定先行车、取消吸球并切换任务、可选单机停止）。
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
}: OperatorDeckProps): JSX.Element {
  const { S } = useI18n();

  const selected = robots.find((r) => r.robot === selectedRobot) ?? robots[0] ?? null;
  const robotName = (id: RobotId): string =>
    robots.find((r) => r.robot === id)?.name ?? `R${String(id % 100).padStart(2, '0')}`;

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

      {/* 1. 目标单机选择行（显式提示不影响全场急停） */}
      <div className="atc-subblock">
        <div className="atc-subhead">{S.atcDeckSelectRobot}</div>
        <div className="atc-robot-keys" role="radiogroup" aria-label={S.atcDeckSelectRobot}>
          {robots.map((r) => (
            <button
              key={r.robot}
              type="button"
              className={`atc-deck-key atc-robot-key ${selectedRobot === r.robot ? 'selected' : ''} ${r.activeFault ? 'fault' : ''} ${r.singleStopped ? 'single-stopped' : ''}`}
              aria-pressed={selectedRobot === r.robot}
              onClick={() => onSelectRobot(r.robot)}
            >
              <strong>{r.name}</strong>
              <small>#{r.robot}</small>
              {r.activeFault && <span className="atc-fault-dot" title={S.atcMonIntakeFault} />}
            </button>
          ))}
        </div>
      </div>

      {/* 2. 冲突先行放行按键 */}
      <div className="atc-subblock">
        <div className="atc-subhead">{S.atcDeckPriorityTitle}</div>
        {conflicts.length === 0 ? (
          <p className="atc-hint">{S.atcDeckPriorityNone}</p>
        ) : (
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
                    <strong>{S.atcEtaTag(nameA, nameB, c.etaS)}</strong>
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
        )}
        <p className="atc-hint">{S.atcDeckPriorityRule}</p>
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
            {selected ? S.atcDeckCancelIntakeBtn(selected.name) : S.atcDeckTaskTitle}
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
                {S.atcDeckSingleClearBtn(selected.name)}
              </button>
            ) : (
              <button
                type="button"
                className="atc-deck-key atc-key-single-stop"
                disabled={estopLatched}
                onClick={() => onStopSingleRobot(selected.robot)}
              >
                {S.atcDeckSingleStopBtn(selected.name)}
              </button>
            )}
          </div>
        )}
      </div>

      {/* 5. 实体按键板 / 外接小键盘 / 宏键盘 / WebHID 键位图与自定义映射 */}
      <PhysicalKeypadPanel keypad={physicalKeypad} readonlyMode={false} />

      {/* 6. 本地模拟演练快捷触发（无需外部机器人即可演示全部交互链路） */}
      {isMockMode && (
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
