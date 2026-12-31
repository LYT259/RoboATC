/**
 * §10.26 运行时冲突让行与按键板任务流转确定性状态机（DispatchController）。
 *
 * 设计原则：
 *  - **100% 确定性**：不读取系统墙钟（Date.now / performance.now），全部由调用方传入单调演出时钟 nowUs 驱动；
 *  - **零自行改道**：仅通过 speedScale ∈ [0, 1] 与纵向指令控制减速、稳停与续行，不修改机器人路径几何；
 *  - **零抢定先后**：未收到按键板 assign_priority 前，冲突双车严格对称减速并在冲突区入口前 stopBufferM 稳停等待；
 *  - **精确解除与自动续行**：指定先行车后，仅在先行车通过出口且含迟滞裕度的假设续行预测无冲突时解除让行，后行车自动沿原路线续行；
 *  - **急停绝对隔离（安全第一优先级）**：全场急停或单机急停立即锁存、清空既有让行续行资格；二次按急停绝不复位；
 *    复位急停必须显式 confirmed: true，且复位后进入 postEstopHold，严禁因旧冲突解除而自动启动；
 *  - **按键板取消吸球换任务**：完整校验急停/单停/吸球态/目标轨迹，停吸球并安全切换至目标任务，同时触发冲突即时重算。
 */
import type { RobotId } from '../index.ts';
import {
  posesConflictOBB,
  sampleTrajectoryAt,
  trajectoryArcLengthM,
  trajectorySpeedAtMps,
} from './geometry.ts';
import {
  canonicalConflictId,
  predictPairConflict,
  type PredictableRobotState,
} from './predictor.ts';
import {
  validateKeypadDispatchCommand,
  type KeypadDispatchCommand,
} from '../keypad-dispatch.ts';
import { fromKeypadDispatchCommand } from './adapters.ts';
import { isSwitchableTaskKind, validateTrajectory } from './topics.ts';
import {
  DEFAULT_DISPATCH_CONFIG,
  DEFAULT_DISPATCH_FOOTPRINT,
  type ConflictRecord,
  type DispatchAuditEvent,
  type DispatchConfig,
  type DispatchSnapshot,
  type DispatchTrajectory,
  type KeypadAction,
  type KeypadActionResult,
  type PredictedConflict,
  type RobotDispatchCommand,
  type RobotDispatchReport,
  type RobotMotionDirective,
  type RobotTaskState,
  type RobotYieldRole,
  type SwitchableTaskKind,
  type TaskSwitchDirective,
} from './types.ts';

interface PendingTaskSwitch {
  cancelTaskId: string;
  targetTaskId: string;
  targetTaskKind: SwitchableTaskKind;
  label?: string;
  trajectory?: DispatchTrajectory;
  teardownDoneUs: number;
  commandPending: boolean;
}

interface InternalRobotState {
  report: RobotDispatchReport;
  /** 控制器权威任务视图（合并机器人上报与按键板取消吸球换任务过渡态） */
  task: RobotTaskState;
  /** 控制器权威有效轨迹（若任务切换携带新轨迹，在机器人确认前即生效以便即时冲突预测） */
  trajectory: DispatchTrajectory;
  pathTimeUs: number;
  speedScale: number;
  directive: RobotMotionDirective;
  wasYielding: boolean;
  lastObservedVisionRevision: number;
  lastObservedIntakeTaskId: string | null;
  lastObservedFaultKey: string | null;
  pendingSwitch: PendingTaskSwitch | null;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function isIntakeCancellableTask(task: RobotTaskState): boolean {
  return (
    task.phase === 'vision_rerouting' ||
    task.phase === 'intaking' ||
    task.phase === 'intake_stalled' ||
    (task.taskKind === 'vision_pickup' &&
      task.phase !== 'completed' &&
      task.phase !== 'switched_task' &&
      task.phase !== 'stopped')
  );
}

export class DispatchController {
  private readonly config: DispatchConfig;
  private readonly robots = new Map<RobotId, InternalRobotState>();
  private readonly activeConflicts = new Map<string, ConflictRecord>();
  private readonly estoppedRobots = new Set<RobotId>();
  private readonly postEstopHoldRobots = new Set<RobotId>();
  private readonly singleStoppedRobots = new Set<RobotId>();
  private globalEstopLatched = false;
  private lastStepUs: number | null = null;
  private cmdSeq = 0;
  private pendingEvents: DispatchAuditEvent[] = [];
  private lastSnapshot: DispatchSnapshot | null = null;

  constructor(config?: Partial<DispatchConfig>) {
    this.config = { ...DEFAULT_DISPATCH_CONFIG, ...(config ?? {}) };
  }

  getConfig(): Readonly<DispatchConfig> {
    return this.config;
  }

  isGlobalEstopLatched(): boolean {
    return this.globalEstopLatched;
  }

  getSnapshot(): DispatchSnapshot | null {
    return this.lastSnapshot;
  }

  /**
   * 直接受理权威 `@roboatc/show-protocol` `KeypadDispatchCommand`：
   * 先经 `validateKeypadDispatchCommand` 校验，再无损适配并交由 `applyKeypadAction` 执行。
   */
  applyKeypadDispatchCommand(
    cmd: KeypadDispatchCommand,
    nowShowUs: number,
    opts?: { trajectory?: DispatchTrajectory; label?: string },
  ): KeypadActionResult {
    const errs = validateKeypadDispatchCommand(cmd);
    if (errs.length > 0) {
      const actionKind: KeypadAction['kind'] =
        cmd.kind === 'switch_task'
          ? 'cancel_intake_and_switch_task'
          : cmd.kind === 'stop_single_robot'
            ? 'single_stop'
            : cmd.kind;
      this.pendingEvents.push({
        tShowUs: nowShowUs,
        type: 'keypad_action_rejected',
        actionKind,
        reason: `invalid_keypad_command:${errs[0]}`,
      });
      return { ok: false, actionKind, reason: `invalid_keypad_command:${errs[0]}` };
    }
    return this.applyKeypadAction(fromKeypadDispatchCommand(cmd, nowShowUs, opts));
  }

  /**
   * 受理现场按键板输入（指定先行车 / 取消吸球切换任务 / 单机停止 / 全场急停与显式确认复位）。
   * 返回确定性受理/拒绝结果，并写入审计事件队列（随下一次 step() 一并导出）。
   */
  applyKeypadAction(action: KeypadAction): KeypadActionResult {
    const operatorId = action.operatorId ?? null;
    const reject = (reason: string): KeypadActionResult => {
      this.pendingEvents.push({
        tShowUs: action.issuedAtUs,
        type: 'keypad_action_rejected',
        actionKind: action.kind,
        reason,
      });
      return { ok: false, actionKind: action.kind, reason };
    };

    switch (action.kind) {
      case 'global_estop': {
        if (action.scope !== undefined && action.scope !== 'all') {
          return reject('invalid_scope');
        }
        // 最高优先级、幂等锁存：二次点击绝不复位急停
        this.latchGlobalEstop(action.issuedAtUs, operatorId);
        return { ok: true, actionKind: 'global_estop', detail: 'global_estop_latched' };
      }

      case 'clear_global_estop': {
        if (action.confirmed !== true) {
          return reject('confirmation_required');
        }
        if (!this.globalEstopLatched) {
          return { ok: true, actionKind: 'clear_global_estop', detail: 'already_clear' };
        }
        this.globalEstopLatched = false;
        // 复位急停锁存后，受急停影响车辆保持 postEstopHold，严禁因旧让行解除自动续行
        for (const id of this.robots.keys()) {
          this.postEstopHoldRobots.add(id);
        }
        this.pendingEvents.push({
          tShowUs: action.issuedAtUs,
          type: 'estop_cleared',
          operatorId,
        });
        return {
          ok: true,
          actionKind: 'clear_global_estop',
          detail: 'global_estop_cleared_post_hold_active',
        };
      }

      case 'release_post_estop_hold': {
        if (action.confirmed !== true) {
          return reject('confirmation_required');
        }
        if (this.globalEstopLatched) {
          return reject('blocked_by_global_estop');
        }
        if (action.robot !== undefined) {
          if (this.estoppedRobots.has(action.robot)) {
            return reject('robot_still_estopped');
          }
          this.postEstopHoldRobots.delete(action.robot);
          this.pendingEvents.push({
            tShowUs: action.issuedAtUs,
            type: 'post_estop_hold_released',
            robot: action.robot,
            operatorId,
          });
          return { ok: true, actionKind: 'release_post_estop_hold', detail: `released_${action.robot}` };
        }
        if (this.estoppedRobots.size > 0) {
          return reject('robots_still_estopped');
        }
        this.postEstopHoldRobots.clear();
        this.pendingEvents.push({
          tShowUs: action.issuedAtUs,
          type: 'post_estop_hold_released',
          robot: null,
          operatorId,
        });
        return { ok: true, actionKind: 'release_post_estop_hold', detail: 'released_all' };
      }

      case 'single_stop': {
        if (action.scope !== undefined && action.scope !== 'single') {
          return reject('invalid_scope');
        }
        this.singleStoppedRobots.add(action.robot);
        const st = this.robots.get(action.robot);
        if (st) {
          st.speedScale = 0;
          st.directive = 'single_stop_locked';
          st.wasYielding = false;
        }
        this.pendingEvents.push({
          tShowUs: action.issuedAtUs,
          type: 'single_stop_set',
          robot: action.robot,
          operatorId,
        });
        return { ok: true, actionKind: 'single_stop', detail: `single_stopped_${action.robot}` };
      }

      case 'clear_single_stop': {
        if (action.scope !== 'single') {
          return reject('invalid_scope');
        }
        if (action.confirmed !== true) {
          return reject('confirmation_required');
        }
        if (this.globalEstopLatched) {
          return reject('blocked_by_global_estop');
        }
        if (this.estoppedRobots.has(action.robot) || this.postEstopHoldRobots.has(action.robot)) {
          return reject('blocked_by_estop');
        }
        this.singleStoppedRobots.delete(action.robot);
        this.pendingEvents.push({
          tShowUs: action.issuedAtUs,
          type: 'single_stop_cleared',
          robot: action.robot,
          operatorId,
        });
        return { ok: true, actionKind: 'clear_single_stop', detail: `single_stop_cleared_${action.robot}` };
      }

      case 'assign_priority': {
        if (this.globalEstopLatched) {
          return reject('blocked_by_global_estop');
        }
        if (
          this.estoppedRobots.has(action.priorityRobot) ||
          this.postEstopHoldRobots.has(action.priorityRobot)
        ) {
          return reject('priority_robot_estopped');
        }
        if (this.singleStoppedRobots.has(action.priorityRobot)) {
          return reject('priority_robot_single_stopped');
        }
        let target: ConflictRecord | undefined;
        if (action.conflictId !== undefined) {
          target = this.activeConflicts.get(action.conflictId);
          if (!target) return reject('conflict_not_found');
        } else {
          const matches = [...this.activeConflicts.values()].filter(
            (c) =>
              c.phase !== 'cleared' &&
              (c.robotA === action.priorityRobot || c.robotB === action.priorityRobot),
          );
          if (matches.length === 0) return reject('conflict_not_found');
          if (matches.length > 1) return reject('ambiguous_conflict_id_required');
          target = matches[0];
        }
        if (!target || target.phase === 'cleared') {
          return reject('conflict_already_cleared');
        }
        if (action.priorityRobot !== target.robotA && action.priorityRobot !== target.robotB) {
          return reject('robot_not_in_conflict');
        }
        // 安全锁：已指定先行车后禁止中途抢翻优先权（如需截停必须走 single_stop 或 global_estop）
        if (target.priorityRobot !== null) {
          if (target.priorityRobot === action.priorityRobot) {
            return {
              ok: true,
              actionKind: 'assign_priority',
              detail: `${target.id}:already_assigned=${action.priorityRobot}`,
            };
          }
          return reject('priority_already_granted');
        }
        const yieldingRobot =
          action.priorityRobot === target.robotA ? target.robotB : target.robotA;
        target.priorityRobot = action.priorityRobot;
        target.yieldingRobot = yieldingRobot;
        target.phase = 'priority_granted';
        target.priorityAssignedAtUs = action.issuedAtUs;
        target.priorityAssignedBy = operatorId;
        target.clearCandidateSinceUs = null;

        this.pendingEvents.push({
          tShowUs: action.issuedAtUs,
          type: 'priority_assigned',
          conflictId: target.id,
          priorityRobot: action.priorityRobot,
          yieldingRobot,
          operatorId,
        });
        return {
          ok: true,
          actionKind: 'assign_priority',
          detail: `${target.id}:priority=${action.priorityRobot},yield=${yieldingRobot}`,
        };
      }

      case 'cancel_intake_and_switch_task': {
        if (this.globalEstopLatched) {
          return reject('blocked_by_global_estop');
        }
        if (this.estoppedRobots.has(action.robot) || this.postEstopHoldRobots.has(action.robot)) {
          return reject('blocked_by_robot_estop');
        }
        if (this.singleStoppedRobots.has(action.robot)) {
          return reject('blocked_by_single_stop');
        }
        const st = this.robots.get(action.robot);
        if (!st) {
          return reject('robot_not_found');
        }
        if (!isIntakeCancellableTask(st.task)) {
          return reject('not_in_intake_task');
        }
        const { targetTask } = action;
        if (!targetTask || typeof targetTask.taskId !== 'string' || targetTask.taskId.trim().length === 0) {
          return reject('invalid_target_task');
        }
        if (!isSwitchableTaskKind(targetTask.taskKind)) {
          return reject('invalid_target_task_kind');
        }
        let nextTrajectory: DispatchTrajectory | undefined;
        if (targetTask.trajectory !== undefined) {
          const trajErr = validateTrajectory(targetTask.trajectory);
          if (trajErr) return reject(`invalid_target_trajectory:${trajErr}`);
          if (targetTask.trajectory.robot !== action.robot) {
            return reject('invalid_target_trajectory:robot_mismatch');
          }
          nextTrajectory = {
            ...targetTask.trajectory,
            source: 'task_switch',
            revision: Math.max(targetTask.trajectory.revision, st.trajectory.revision + 1),
            taskId: targetTask.taskId,
          };
        }

        const cancelledTaskId = st.task.taskId;
        const teardownUs = Math.max(0, Math.round(this.config.intakeTeardownMs * 1000));
        const teardownDoneUs = action.issuedAtUs + teardownUs;
        const immediatePhase = teardownUs === 0 ? 'switched_task' : 'cancelling_intake';

        st.task = {
          taskId: targetTask.taskId,
          taskKind: targetTask.taskKind,
          phase: immediatePhase,
          intakeActive: false,
          targetBall: null,
          intakeFault: null,
          lastCancelledTaskId: cancelledTaskId,
          updatedAtUs: action.issuedAtUs,
        };
        if (nextTrajectory) {
          st.trajectory = nextTrajectory;
          st.pathTimeUs = nextTrajectory.points[0]!.tShowUs;
        }
        st.pendingSwitch = {
          cancelTaskId: cancelledTaskId,
          targetTaskId: targetTask.taskId,
          targetTaskKind: targetTask.taskKind,
          ...(targetTask.label !== undefined ? { label: targetTask.label } : {}),
          ...(nextTrajectory !== undefined ? { trajectory: nextTrajectory } : {}),
          teardownDoneUs,
          commandPending: true,
        };

        this.pendingEvents.push({
          tShowUs: action.issuedAtUs,
          type: 'intake_cancelled_task_switched',
          robot: action.robot,
          cancelledTaskId,
          targetTaskId: targetTask.taskId,
          targetTaskKind: targetTask.taskKind,
          operatorId,
        });
        return {
          ok: true,
          actionKind: 'cancel_intake_and_switch_task',
          detail: `${action.robot}:${cancelledTaskId}->${targetTask.taskId}(${targetTask.taskKind})`,
        };
      }
    }
  }

  /**
   * 推进一个确定性调度步：
   *  1. 同步各车上报位姿/轨迹/任务/急停状态；
   *  2. 若全场急停已锁存，fail-closed 全车零速锁死；
   *  3. 计算两两冲突预测，推进让行状态机（预警 → 渐进减速 → 稳停等待 → 先行通过与迟滞解除 → 自动续行）；
   *  4. 生成每车纵向指令与任务切换载荷。
   */
  step(reports: readonly RobotDispatchReport[], nowUs: number): DispatchSnapshot {
    const events: DispatchAuditEvent[] = [...this.pendingEvents];
    this.pendingEvents = [];

    const dtS =
      this.lastStepUs === null
        ? this.config.sampleStepMs / 1000
        : nowUs >= this.lastStepUs
          ? (nowUs - this.lastStepUs) / 1e6
          : 0;
    const clockRegressed = this.lastStepUs !== null && nowUs < this.lastStepUs;
    if (!clockRegressed) {
      this.lastStepUs = nowUs;
    }

    // 1. 按队号升序吸收本步有效上报（确保结果与数组顺序无关）
    const sortedReports = [...reports].sort((a, b) => a.robot - b.robot);
    const activeRobotIds = new Set<RobotId>();
    for (const report of sortedReports) {
      if (validateTrajectory(report.trajectory) !== null) continue;
      activeRobotIds.add(report.robot);
      this.ingestRobotReport(report, nowUs, events);
    }

    // 2. 全场急停或时钟倒跳保护：fail-closed 全车锁停
    if (this.globalEstopLatched || clockRegressed) {
      const commands: Record<RobotId, RobotDispatchCommand> = {};
      const tasks: Record<RobotId, RobotTaskState> = {};
      for (const [robotId, st] of this.sortedRobotEntries()) {
        st.speedScale = 0;
        st.directive = 'estop_locked';
        st.wasYielding = false;
        commands[robotId] = this.makeCommand(
          robotId,
          nowUs,
          'estop_locked',
          0,
          null,
          'none',
          undefined,
        );
        tasks[robotId] = { ...st.task };
      }
      const snap: DispatchSnapshot = {
        tShowUs: nowUs,
        globalEstopLatched: this.globalEstopLatched,
        estoppedRobots: [...this.estoppedRobots].sort((a, b) => a - b),
        postEstopHoldRobots: [...this.postEstopHoldRobots].sort((a, b) => a - b),
        singleStoppedRobots: [...this.singleStoppedRobots].sort((a, b) => a - b),
        conflicts: [],
        recentlyClearedConflicts: [],
        commands,
        tasks,
        events,
      };
      this.lastSnapshot = snap;
      return snap;
    }

    // 3. 预测与更新冲突状态机
    const recentlyCleared: ConflictRecord[] = [];
    this.updateConflicts(activeRobotIds, nowUs, events, recentlyCleared);

    // 4. 逐车合成纵向指令（多冲突取最保守 speedScale；严格区分急停/单停/让行）
    const commands: Record<RobotId, RobotDispatchCommand> = {};
    const tasks: Record<RobotId, RobotTaskState> = {};
    for (const [robotId, st] of this.sortedRobotEntries()) {
      const cmd = this.computeRobotCommand(robotId, st, nowUs, dtS, events);
      commands[robotId] = cmd;
      tasks[robotId] = { ...st.task };
    }

    // 5. 根据最新每车速度更新无优先级冲突的 phase（warning → decelerating → holding）
    for (const conflict of this.activeConflicts.values()) {
      if (conflict.priorityRobot !== null || conflict.phase === 'cleared') continue;
      const stA = this.robots.get(conflict.robotA);
      const stB = this.robots.get(conflict.robotB);
      if (!stA || !stB) continue;
      const stoppedA = stA.speedScale <= this.config.stopSpeedScaleEps;
      const stoppedB = stB.speedScale <= this.config.stopSpeedScaleEps;
      const decelA = stA.speedScale < 0.999;
      const decelB = stB.speedScale < 0.999;
      if (stoppedA && stoppedB) {
        if (conflict.phase !== 'holding') {
          conflict.phase = 'holding';
          events.push({
            tShowUs: nowUs,
            type: 'yield_hold_reached',
            conflictId: conflict.id,
            robots: [conflict.robotA, conflict.robotB],
          });
        }
      } else if (decelA || decelB) {
        if (conflict.phase === 'warning') {
          conflict.phase = 'decelerating';
          events.push({
            tShowUs: nowUs,
            type: 'deceleration_started',
            conflictId: conflict.id,
            robots: [conflict.robotA, conflict.robotB],
          });
        }
      }
    }

    const activeList = [...this.activeConflicts.values()]
      .map((c) => this.cloneConflict(c))
      .sort((a, b) => (a.etaMs !== b.etaMs ? a.etaMs - b.etaMs : a.id.localeCompare(b.id)));

    const snap: DispatchSnapshot = {
      tShowUs: nowUs,
      globalEstopLatched: this.globalEstopLatched,
      estoppedRobots: [...this.estoppedRobots].sort((a, b) => a - b),
      postEstopHoldRobots: [...this.postEstopHoldRobots].sort((a, b) => a - b),
      singleStoppedRobots: [...this.singleStoppedRobots].sort((a, b) => a - b),
      conflicts: activeList,
      recentlyClearedConflicts: recentlyCleared.map((c) => this.cloneConflict(c)),
      commands,
      tasks,
      events,
    };
    this.lastSnapshot = snap;
    return snap;
  }

  private latchGlobalEstop(tShowUs: number, operatorId: string | null): void {
    const alreadyLatched = this.globalEstopLatched;
    this.globalEstopLatched = true;
    // 清空全部活跃冲突与让行自动续行资格：急停绝不能触发或保留自动续行
    this.activeConflicts.clear();
    for (const [robotId, st] of this.robots.entries()) {
      this.postEstopHoldRobots.add(robotId);
      st.speedScale = 0;
      st.directive = 'estop_locked';
      st.wasYielding = false;
      st.pendingSwitch = null;
    }
    if (!alreadyLatched) {
      this.pendingEvents.push({
        tShowUs,
        type: 'estop_latched',
        scope: 'global',
        robot: null,
        operatorId,
      });
    }
  }

  private ingestRobotReport(
    report: RobotDispatchReport,
    nowUs: number,
    events: DispatchAuditEvent[],
  ): void {
    const prev = this.robots.get(report.robot);
    // 单机急停上报处理：一经上报即锁存 estopped + postEstopHold，并取消该车参与的让行自动续行资格
    if (report.estopped) {
      const newlyEstopped = !this.estoppedRobots.has(report.robot);
      this.estoppedRobots.add(report.robot);
      this.postEstopHoldRobots.add(report.robot);
      if (newlyEstopped) {
        events.push({
          tShowUs: nowUs,
          type: 'estop_latched',
          scope: 'robot',
          robot: report.robot,
          operatorId: null,
        });
      }
      // 移除该车作为让行车的活跃让行资格，防急停后误触发自动续行
      for (const [cid, conflict] of this.activeConflicts.entries()) {
        if (conflict.yieldingRobot === report.robot || conflict.robotA === report.robot || conflict.robotB === report.robot) {
          if (conflict.yieldingRobot === report.robot) {
            this.activeConflicts.delete(cid);
          }
        }
      }
    } else if (this.estoppedRobots.has(report.robot)) {
      this.estoppedRobots.delete(report.robot);
    }

    if (!prev) {
      const init: InternalRobotState = {
        report,
        task: { ...report.task },
        trajectory: report.trajectory,
        pathTimeUs: report.pathTimeUs,
        speedScale: report.estopped || this.globalEstopLatched ? 0 : 1,
        directive: report.estopped || this.globalEstopLatched ? 'estop_locked' : 'proceed',
        wasYielding: false,
        lastObservedVisionRevision: -1,
        lastObservedIntakeTaskId: null,
        lastObservedFaultKey: null,
        pendingSwitch: null,
      };
      this.robots.set(report.robot, init);
      this.observeTaskTransitions(init, nowUs, events);
      return;
    }

    prev.report = report;

    // 若存在按键板刚刚下发的任务切换，在收口过渡期内由控制器维持 cancelling_intake，收口期满切 switched_task
    if (prev.pendingSwitch) {
      const sw = prev.pendingSwitch;
      const inTeardown = nowUs < sw.teardownDoneUs;
      const robotConfirmedSwitch =
        report.task.taskId === sw.targetTaskId && !report.task.intakeActive;
      if (robotConfirmedSwitch) {
        prev.trajectory = report.trajectory;
        prev.pathTimeUs = report.pathTimeUs;
        prev.task = {
          ...report.task,
          phase: inTeardown
            ? 'cancelling_intake'
            : report.task.phase === 'completed'
              ? 'completed'
              : 'switched_task',
          intakeActive: false,
          intakeFault: null,
          lastCancelledTaskId: sw.cancelTaskId,
        };
        if (!inTeardown && !sw.commandPending) {
          prev.pendingSwitch = null;
        }
      } else {
        // 机器人尚未回传确认：若切换带了轨迹则保留新轨迹，推进阶段 cancelling_intake → switched_task
        if (!sw.trajectory) {
          prev.trajectory = report.trajectory;
          prev.pathTimeUs = report.pathTimeUs;
        }
        if (!inTeardown && prev.task.phase === 'cancelling_intake') {
          prev.task = {
            ...prev.task,
            phase: 'switched_task',
            intakeActive: false,
            updatedAtUs: nowUs,
          };
        }
      }
    } else {
      prev.trajectory = report.trajectory;
      prev.pathTimeUs = report.pathTimeUs;
      prev.task = { ...report.task };
    }

    this.observeTaskTransitions(prev, nowUs, events);
  }

  private observeTaskTransitions(
    st: InternalRobotState,
    nowUs: number,
    events: DispatchAuditEvent[],
  ): void {
    const { robot } = st.report;
    if (
      st.trajectory.source === 'visual_reroute' &&
      st.trajectory.revision !== st.lastObservedVisionRevision
    ) {
      st.lastObservedVisionRevision = st.trajectory.revision;
      events.push({
        tShowUs: nowUs,
        type: 'vision_reroute_observed',
        robot,
        taskId: st.task.taskId,
        revision: st.trajectory.revision,
        targetBall: st.task.targetBall ? { ...st.task.targetBall } : null,
      });
    }
    if (st.task.phase === 'intaking' && st.lastObservedIntakeTaskId !== st.task.taskId) {
      st.lastObservedIntakeTaskId = st.task.taskId;
      events.push({
        tShowUs: nowUs,
        type: 'intake_started',
        robot,
        taskId: st.task.taskId,
      });
    }
    if (st.task.phase === 'intake_stalled' && st.task.intakeFault) {
      const key = `${st.task.taskId}:${st.task.intakeFault}`;
      if (st.lastObservedFaultKey !== key) {
        st.lastObservedFaultKey = key;
        events.push({
          tShowUs: nowUs,
          type: 'intake_failed',
          robot,
          taskId: st.task.taskId,
          fault: st.task.intakeFault,
        });
      }
    }
  }

  private updateConflicts(
    activeRobotIds: Set<RobotId>,
    nowUs: number,
    events: DispatchAuditEvent[],
    recentlyCleared: ConflictRecord[],
  ): void {
    const orderedIds = [...activeRobotIds].sort((a, b) => a - b);

    // 清理已下线机器人的孤儿冲突
    for (const [cid, c] of this.activeConflicts.entries()) {
      if (!activeRobotIds.has(c.robotA) || !activeRobotIds.has(c.robotB)) {
        this.activeConflicts.delete(cid);
      }
    }

    for (let i = 0; i < orderedIds.length; i++) {
      for (let j = i + 1; j < orderedIds.length; j++) {
        const idA = orderedIds[i]!;
        const idB = orderedIds[j]!;
        const stA = this.robots.get(idA)!;
        const stB = this.robots.get(idB)!;
        const cid = canonicalConflictId(idA, idB);
        const existing = this.activeConflicts.get(cid);

        const predA: PredictableRobotState = {
          robot: idA,
          pathTimeUs: stA.pathTimeUs,
          trajectory: stA.trajectory,
        };
        const predB: PredictableRobotState = {
          robot: idB,
          pathTimeUs: stB.pathTimeUs,
          trajectory: stB.trajectory,
        };

        if (!existing) {
          // 跳过已处于急停锁存的机器人，避免急停中建新让行记录
          if (
            this.estoppedRobots.has(idA) ||
            this.estoppedRobots.has(idB) ||
            this.postEstopHoldRobots.has(idA) ||
            this.postEstopHoldRobots.has(idB)
          ) {
            continue;
          }
          const predicted = predictPairConflict(predA, predB, nowUs, this.config);
          if (!predicted) continue;
          const record: ConflictRecord = {
            ...predicted,
            phase: 'warning',
            priorityRobot: null,
            yieldingRobot: null,
            priorityAssignedAtUs: null,
            priorityAssignedBy: null,
            revisionA: stA.trajectory.revision,
            revisionB: stB.trajectory.revision,
            clearCandidateSinceUs: null,
            clearedAtUs: null,
          };
          this.activeConflicts.set(cid, record);
          events.push({
            tShowUs: nowUs,
            type: 'conflict_predicted',
            conflictId: record.id,
            robotA: record.robotA,
            robotB: record.robotB,
            etaMs: record.etaMs,
            conflictPoint: { ...record.conflictPoint },
            triggerSource: record.triggerSource,
          });
          continue;
        }

        // ---- 已有活跃冲突的更新与解除判定 ----
        const revChanged =
          stA.trajectory.revision !== existing.revisionA ||
          stB.trajectory.revision !== existing.revisionB;

        if (existing.priorityRobot === null) {
          // 未指定先行车：若双车轨迹版本未变，锁定原冲突入口锚点，严禁因非对称减速造成相对时移而“自解除”或抢定先后
          if (revChanged) {
            const fresh = predictPairConflict(predA, predB, nowUs, this.config);
            if (fresh) {
              this.refreshConflictGeometry(
                existing,
                fresh,
                stA.trajectory.revision,
                stB.trajectory.revision,
              );
              existing.clearCandidateSinceUs = null;
            } else {
              const freshWithHyst = predictPairConflict(
                predA,
                predB,
                nowUs,
                this.config,
                this.config.clearHysteresisM,
                this.config.clearConfirmMs,
              );
              if (!freshWithHyst) {
                this.tryClearConflict(
                  existing,
                  nowUs,
                  'trajectory_diverged',
                  events,
                  recentlyCleared,
                );
              } else {
                // 仅迟滞包络尚未拉开：保留旧版本号以便下一拍继续复核，不锁死新轨迹
                this.updateLockedConflictDistances(existing, stA, stB);
                existing.clearCandidateSinceUs = null;
              }
            }
          } else {
            // 仅刷新距锁定冲突入口的剩余弧长与 ETA，不改变锁定锚点
            this.updateLockedConflictDistances(existing, stA, stB);
            existing.clearCandidateSinceUs = null;
          }
          continue;
        }

        // 已指定先行车（priority_granted）：检查先行车是否通过且冲突真正解除
        const prioId = existing.priorityRobot;
        const yieldId = existing.yieldingRobot!;
        const prioSt = prioId === idA ? stA : stB;
        const yieldSt = yieldId === idA ? stA : stB;
        const prioExitUs = prioId === idA ? existing.exitPathTimeAUs : existing.exitPathTimeBUs;
        const prioRevChanged =
          prioId === idA
            ? stA.trajectory.revision !== existing.revisionA
            : stB.trajectory.revision !== existing.revisionB;

        this.updateLockedConflictDistances(existing, stA, stB);

        const prioTrajEndUs =
          prioSt.trajectory.points[prioSt.trajectory.points.length - 1]!.tShowUs;
        const prioPose = sampleTrajectoryAt(prioSt.trajectory, prioSt.pathTimeUs) ?? prioSt.report.pose;
        const yieldPose = sampleTrajectoryAt(yieldSt.trajectory, yieldSt.pathTimeUs) ?? yieldSt.report.pose;

        const distPrioToCenter = Math.hypot(
          prioPose.xM - existing.conflictPoint.xM,
          prioPose.yM - existing.conflictPoint.yM,
        );
        const prioPassedExit =
          prioSt.pathTimeUs >= prioExitUs ||
          (prioSt.pathTimeUs >= prioTrajEndUs &&
            distPrioToCenter > existing.conflictRadiusM + this.config.clearHysteresisM) ||
          prioRevChanged;

        const physicallyClearNow = !posesConflictOBB(
          prioPose,
          prioSt.trajectory.footprint ?? DEFAULT_DISPATCH_FOOTPRINT,
          yieldPose,
          yieldSt.trajectory.footprint ?? DEFAULT_DISPATCH_FOOTPRINT,
          this.config.safetyMarginM + this.config.clearHysteresisM,
        );

        // 黄金判据：假设让行车此刻沿原路线满速续行，与先行车（含空间/时间迟滞裕度）零未来冲突
        const hypotheticalConflict = predictPairConflict(
          predA,
          predB,
          nowUs,
          this.config,
          this.config.clearHysteresisM,
          this.config.clearConfirmMs,
        );

        if (prioPassedExit && physicallyClearNow && hypotheticalConflict === null) {
          this.tryClearConflict(
            existing,
            nowUs,
            prioRevChanged ? 'trajectory_diverged' : 'priority_passed',
            events,
            recentlyCleared,
          );
        } else {
          existing.clearCandidateSinceUs = null;
        }
      }
    }
  }

  private tryClearConflict(
    conflict: ConflictRecord,
    nowUs: number,
    reason: 'priority_passed' | 'trajectory_diverged',
    events: DispatchAuditEvent[],
    recentlyCleared: ConflictRecord[],
  ): void {
    if (conflict.clearCandidateSinceUs === null) {
      conflict.clearCandidateSinceUs = nowUs;
    }
    const confirmUs = Math.max(0, Math.round(this.config.clearConfirmMs * 1000));
    if (nowUs - conflict.clearCandidateSinceUs < confirmUs) {
      return;
    }
    conflict.phase = 'cleared';
    conflict.clearedAtUs = nowUs;
    this.activeConflicts.delete(conflict.id);
    recentlyCleared.push(conflict);
    events.push({
      tShowUs: nowUs,
      type: 'conflict_cleared',
      conflictId: conflict.id,
      robotA: conflict.robotA,
      robotB: conflict.robotB,
      reason,
    });

    // 仅允许未受急停、未受急停后保持、未受单机停止影响的让行车自动续行
    const resumeCandidates: RobotId[] =
      conflict.yieldingRobot !== null
        ? [conflict.yieldingRobot]
        : [conflict.robotA, conflict.robotB];
    for (const rid of resumeCandidates) {
      const st = this.robots.get(rid);
      if (!st || !st.wasYielding) continue;
      if (
        this.globalEstopLatched ||
        this.estoppedRobots.has(rid) ||
        this.postEstopHoldRobots.has(rid) ||
        this.singleStoppedRobots.has(rid)
      ) {
        continue;
      }
      // 若该车还受其他活跃冲突约束，则暂不发自动续行事件
      if (this.hasOtherBlockingConflict(rid, conflict.id)) continue;
      events.push({
        tShowUs: nowUs,
        type: 'yield_auto_resumed',
        conflictId: conflict.id,
        robot: rid,
      });
    }
  }

  private hasOtherBlockingConflict(robot: RobotId, excludeConflictId: string): boolean {
    for (const c of this.activeConflicts.values()) {
      if (c.id === excludeConflictId || c.phase === 'cleared') continue;
      if (c.robotA !== robot && c.robotB !== robot) continue;
      if (c.priorityRobot === null || c.yieldingRobot === robot) return true;
    }
    return false;
  }

  private refreshConflictGeometry(
    target: ConflictRecord,
    fresh: PredictedConflict,
    revA: number,
    revB: number,
  ): void {
    target.conflictPoint = fresh.conflictPoint;
    target.entryPointA = fresh.entryPointA;
    target.entryPointB = fresh.entryPointB;
    target.conflictRadiusM = fresh.conflictRadiusM;
    target.etaMs = fresh.etaMs;
    target.etaAMs = fresh.etaAMs;
    target.etaBMs = fresh.etaBMs;
    target.exitEtaAMs = fresh.exitEtaAMs;
    target.exitEtaBMs = fresh.exitEtaBMs;
    target.entryPathTimeAUs = fresh.entryPathTimeAUs;
    target.entryPathTimeBUs = fresh.entryPathTimeBUs;
    target.exitPathTimeAUs = fresh.exitPathTimeAUs;
    target.exitPathTimeBUs = fresh.exitPathTimeBUs;
    target.distanceToConflictAM = fresh.distanceToConflictAM;
    target.distanceToConflictBM = fresh.distanceToConflictBM;
    target.minSeparationM = fresh.minSeparationM;
    target.triggerSource = fresh.triggerSource;
    target.revisionA = revA;
    target.revisionB = revB;
  }

  private updateLockedConflictDistances(
    conflict: ConflictRecord,
    stA: InternalRobotState,
    stB: InternalRobotState,
  ): void {
    const distA = trajectoryArcLengthM(stA.trajectory, stA.pathTimeUs, conflict.entryPathTimeAUs);
    const distB = trajectoryArcLengthM(stB.trajectory, stB.pathTimeUs, conflict.entryPathTimeBUs);
    const vNomA = this.nominalSpeedMps(stA);
    const vNomB = this.nominalSpeedMps(stB);
    conflict.distanceToConflictAM = distA;
    conflict.distanceToConflictBM = distB;
    conflict.etaAMs = Math.max(0, Math.round((distA / vNomA) * 1000));
    conflict.etaBMs = Math.max(0, Math.round((distB / vNomB) * 1000));
    conflict.etaMs = Math.min(conflict.etaAMs, conflict.etaBMs);
    conflict.exitEtaAMs = Math.max(
      0,
      Math.round((conflict.exitPathTimeAUs - stA.pathTimeUs) / 1000),
    );
    conflict.exitEtaBMs = Math.max(
      0,
      Math.round((conflict.exitPathTimeBUs - stB.pathTimeUs) / 1000),
    );
  }

  private nominalSpeedMps(st: InternalRobotState): number {
    const segV = trajectorySpeedAtMps(st.trajectory, st.pathTimeUs);
    const trajV = st.trajectory.maxSpeedMps ?? this.config.defaultNominalSpeedMps;
    return Math.max(segV, trajV, 0.25);
  }

  private computeRobotCommand(
    robot: RobotId,
    st: InternalRobotState,
    nowUs: number,
    dtS: number,
    _events: DispatchAuditEvent[],
  ): RobotDispatchCommand {
    // 一次性弹出待下发的取消吸球切任务载荷
    let taskSwitchPayload: TaskSwitchDirective | undefined;
    if (st.pendingSwitch && st.pendingSwitch.commandPending) {
      taskSwitchPayload = {
        cancelTaskId: st.pendingSwitch.cancelTaskId,
        targetTaskId: st.pendingSwitch.targetTaskId,
        targetTaskKind: st.pendingSwitch.targetTaskKind,
        ...(st.pendingSwitch.label !== undefined ? { label: st.pendingSwitch.label } : {}),
        stopIntake: true,
        ...(st.pendingSwitch.trajectory !== undefined
          ? { trajectory: st.pendingSwitch.trajectory }
          : {}),
      };
      st.pendingSwitch.commandPending = false;
    }

    // 1. 最高优先级安全锁：全场急停 / 本机急停 / 急停后保持态
    if (
      this.globalEstopLatched ||
      this.estoppedRobots.has(robot) ||
      this.postEstopHoldRobots.has(robot)
    ) {
      st.speedScale = 0;
      st.directive = 'estop_locked';
      st.wasYielding = false;
      return this.makeCommand(robot, nowUs, 'estop_locked', 0, null, 'none', undefined);
    }

    // 2. 单机停止锁（与全场急停独立，同样严禁自动续行）
    if (this.singleStoppedRobots.has(robot)) {
      st.speedScale = 0;
      st.directive = 'single_stop_locked';
      st.wasYielding = false;
      return this.makeCommand(robot, nowUs, 'single_stop_locked', 0, null, 'none', undefined);
    }

    // 3. 取消吸球收口过渡期内短暂保持静止
    if (st.task.phase === 'cancelling_intake') {
      st.speedScale = 0;
      st.directive = 'yield_hold';
      return this.makeCommand(robot, nowUs, 'yield_hold', 0, null, 'none', taskSwitchPayload);
    }

    // 4. 汇总所有涉及本车的活跃冲突
    let bestScale = 1.0;
    let blockingConflictId: string | null = null;
    let blockingRole: RobotYieldRole = 'none';
    let isPriorityInAny = false;
    let priorityConflictId: string | null = null;
    let hasBlockingConflict = false;

    const vNom = this.nominalSpeedMps(st);

    for (const conflict of this.activeConflicts.values()) {
      if (conflict.phase === 'cleared') continue;
      if (conflict.robotA !== robot && conflict.robotB !== robot) continue;

      if (conflict.priorityRobot === robot) {
        isPriorityInAny = true;
        if (priorityConflictId === null) priorityConflictId = conflict.id;
        continue;
      }

      hasBlockingConflict = true;
      const distToEntryM =
        conflict.robotA === robot ? conflict.distanceToConflictAM : conflict.distanceToConflictBM;
      const etaRMs = conflict.robotA === robot ? conflict.etaAMs : conflict.etaBMs;
      const role: RobotYieldRole = conflict.priorityRobot === null ? 'mutual_wait' : 'yielding';

      const reqScale = this.computeBrakingScale(st.speedScale, vNom, distToEntryM, etaRMs, dtS);
      if (reqScale < bestScale || blockingConflictId === null) {
        bestScale = Math.min(bestScale, reqScale);
        blockingConflictId = conflict.id;
        blockingRole = role;
      }
    }

    if (hasBlockingConflict) {
      // 让行/双车等待期间速度倍率严格单调非增，绝不前冲或震荡
      const nextScale =
        bestScale <= this.config.stopSpeedScaleEps
          ? 0
          : Math.min(st.speedScale, clamp(bestScale, 0, 1));
      st.speedScale = nextScale;
      if (nextScale === 0) {
        st.directive = 'yield_hold';
        st.wasYielding = true;
      } else if (nextScale < 0.999) {
        st.directive = 'decelerating';
        st.wasYielding = true;
      } else {
        st.directive = 'proceed';
      }
      return this.makeCommand(
        robot,
        nowUs,
        st.directive,
        st.speedScale,
        blockingConflictId,
        blockingRole,
        taskSwitchPayload,
      );
    }

    // 5. 无阻塞冲突（或已获先行权，或冲突已解除）：平滑加速恢复至 1.0 沿原轨续行
    const accelStep = dtS > 0 ? (this.config.resumeAccelMps2 * dtS) / vNom : 0;
    const nextScale = clamp(st.speedScale + Math.max(accelStep, 0), 0, 1);
    const resumingFromYield = st.wasYielding && nextScale < 0.999;
    st.speedScale = nextScale;
    if (nextScale >= 0.999) {
      st.speedScale = 1.0;
      st.wasYielding = false;
    }
    st.directive = resumingFromYield ? 'resuming' : 'proceed';

    return this.makeCommand(
      robot,
      nowUs,
      st.directive,
      st.speedScale,
      isPriorityInAny ? priorityConflictId : null,
      isPriorityInAny ? 'priority' : 'none',
      taskSwitchPayload,
    );
  }

  /**
   * 计算沿原路线在冲突区入口前 stopBufferM 稳停的渐进减速速度倍率。
   * 保证：
   *  - 在制动距离外保持 1.0（仅预警，给按键板提前指定先行留足时间）；
   *  - 进入制动包络后沿匀减速曲线 v(d) = sqrt(2 a d) 平滑减速，绝不瞬跳；
   *  - 离散步防过冲上限 dRem / dt 保证绝不越线闯入冲突区。
   */
  private computeBrakingScale(
    prevScale: number,
    vNom: number,
    distToEntryM: number,
    etaMs: number,
    dtS: number,
  ): number {
    const dRem = Math.max(0, distToEntryM - this.config.stopBufferM);
    if (dRem <= this.config.stopDistanceEpsM) return 0;

    const prevV = prevScale * vNom;
    const comfortBrakeDistM = (vNom * vNom) / (2 * this.config.comfortDecelMps2);
    const enterDecel =
      prevScale < 0.999 ||
      dRem <= comfortBrakeDistM * 1.15 ||
      etaMs <= this.config.decelLeadMs;
    if (!enterDecel) return 1.0;

    // 舒适减速曲线对应的目标速度
    const vComfortCurve = Math.sqrt(2 * this.config.comfortDecelMps2 * dRem);
    // 突发近距改线时计算停在 dRem=0 所需的最小减速度，平滑步进但不超过 maxDecelMps2
    const aRequired = Math.min(
      this.config.maxDecelMps2,
      Math.max(this.config.comfortDecelMps2, (prevV * prevV) / Math.max(2 * dRem, 0.02)),
    );
    const vStepDecel = Math.max(0, prevV - aRequired * Math.max(dtS, 0.01));
    // 严格离散防过冲硬帽：单步位移不超过 dRem
    const vNoOvershoot = dRem / Math.max(dtS, 0.01);

    // 正常制动窗内跟随舒适减速曲线（与匀减速步进一致）；近距突发时按 aRequired 平滑减至不越线
    let targetV: number;
    if (prevV <= vComfortCurve + 1e-6) {
      // 刚开始进入 decelLeadMs 但还在舒适制动曲线外侧：按温和减速逐步收速，确保可见的“逐渐减速”过程
      const leadFrac = clamp(etaMs / Math.max(this.config.decelLeadMs, 1), 0, 1);
      const gentleTargetV = Math.min(vComfortCurve, vNom * (0.25 + 0.75 * leadFrac));
      targetV = Math.min(prevV, Math.max(vStepDecel, gentleTargetV));
    } else {
      targetV = Math.min(prevV, Math.max(vStepDecel, vComfortCurve));
    }
    targetV = Math.min(targetV, vNoOvershoot);

    const scale = clamp(targetV / vNom, 0, 1);
    return scale <= this.config.stopSpeedScaleEps ? 0 : scale;
  }

  private makeCommand(
    robot: RobotId,
    nowUs: number,
    directive: RobotMotionDirective,
    speedScale: number,
    conflictId: string | null,
    yieldRole: RobotYieldRole,
    taskSwitch: TaskSwitchDirective | undefined,
  ): RobotDispatchCommand {
    this.cmdSeq += 1;
    return {
      robot,
      seq: this.cmdSeq,
      issuedAtUs: nowUs,
      directive,
      speedScale,
      conflictId,
      yieldRole,
      ...(taskSwitch !== undefined ? { taskSwitch } : {}),
    };
  }

  private sortedRobotEntries(): Array<[RobotId, InternalRobotState]> {
    return [...this.robots.entries()].sort((a, b) => a[0] - b[0]);
  }

  private cloneConflict(c: ConflictRecord): ConflictRecord {
    return {
      ...c,
      conflictPoint: { ...c.conflictPoint },
      entryPointA: { ...c.entryPointA },
      entryPointB: { ...c.entryPointB },
    };
  }
}
