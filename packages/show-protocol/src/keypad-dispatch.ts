/**
 * 按键板先行指定、换任务、单机停止及冲突让行续行状态协议类型（§10.26 安全路径约定）。
 *
 * 核心安全不变量：
 *  1. 预测到冲突但现场人员未指定先行车时，双车逐渐减速并在进入冲突位置前稳停等待，系统绝不自行决定谁先走；
 *  2. 指定先行车后，先行车先通过、后行车让行；先行车通过且冲突解除后，后行车自动沿原路线继续，无需再次按键；
 *  3. 后行车自动继续规则**仅适用于让行，绝不适用于急停或单机停止**；
 *  4. 单机停止（`scope: 'single'`）与全场急停（`scope: 'all'`）分键隔离；即使按键板当前选中某一台车，
 *     全场急停键仍然作用于全场且无需确认。
 */
import type { RobotId } from './index.ts';
import type { StagePoint2D } from './stage-zones.ts';

/** 按键板输入硬件/软件来源 */
export const KEYPAD_INPUT_SOURCES = ['usb_hid', 'stream_deck', 'macro_pad', 'soft_keypad'] as const;
export type KeypadInputSource = (typeof KEYPAD_INPUT_SOURCES)[number];

export function isKeypadInputSource(v: unknown): v is KeypadInputSource {
  return v === 'usb_hid' || v === 'stream_deck' || v === 'macro_pad' || v === 'soft_keypad';
}

/** 换任务（例如取消吸球失败动作后）允许切往的目标任务类型 */
export const SWITCH_TASK_KINDS = [
  'resume_show_path',
  'alternate_show',
  'return_entry_exit',
  'hold_position',
] as const;
export type SwitchTaskKind = (typeof SWITCH_TASK_KINDS)[number];

export function isSwitchTaskKind(v: unknown): v is SwitchTaskKind {
  return (
    v === 'resume_show_path' ||
    v === 'alternate_show' ||
    v === 'return_entry_exit' ||
    v === 'hold_position'
  );
}

/** 按键板 → 调度器：现场操作指令（物理按键板与备用软按键板共用契约） */
export type KeypadDispatchCommand =
  | {
      /** 指定先行车（提前指定或双停后再指定均走此指令） */
      kind: 'assign_priority';
      commandId: string;
      conflictId: string;
      /** 操作员指定的先行机器人 */
      priorityRobot: RobotId;
      /** 可选：显式指明让行后行车，供一致性核验 */
      yieldingRobot?: RobotId;
      source: KeypadInputSource;
      issuedAtMs: number;
      operatorTerminalId?: string;
    }
  | {
      /** 取消当前动作（如吸球失败）并切换到新任务 */
      kind: 'switch_task';
      commandId: string;
      robot: RobotId;
      /** 可选：被取消的原任务 ID */
      cancelTaskId?: string;
      /** 若取消吸球等机构动作，显式要求先停止吸球机构 */
      stopIntake?: boolean;
      /** 目标新任务 ID */
      nextTaskId: string;
      nextTaskKind: SwitchTaskKind;
      reason?: string;
      source: KeypadInputSource;
      issuedAtMs: number;
      operatorTerminalId?: string;
    }
  | {
      /** 可选单机停止：与全场急停严格分键隔离，不触发让行自动续行 */
      kind: 'stop_single_robot';
      commandId: string;
      robot: RobotId;
      scope: 'single';
      reason?: string;
      source: KeypadInputSource;
      issuedAtMs: number;
      operatorTerminalId?: string;
    }
  | {
      /** 显式解除单机停止（绝不解除急停闩锁，也绝不自动使能） */
      kind: 'clear_single_stop';
      commandId: string;
      robot: RobotId;
      scope: 'single';
      confirmed: true;
      source: KeypadInputSource;
      issuedAtMs: number;
      operatorTerminalId?: string;
    }
  | {
      /** 按键板全场急停：即使当前选中某一台车也始终作用于全场 */
      kind: 'global_estop';
      commandId: string;
      scope: 'all';
      /** 仅作诊断记录：按下急停时 UI/按键板当时选中的队号，执行层必须忽略此字段并急停全队 */
      selectedRobotIgnored?: RobotId;
      reason?: string;
      source: KeypadInputSource;
      issuedAtMs: number;
      operatorTerminalId?: string;
    };

/** 调度器 → 按键板/UI：指令受理回执 */
export interface KeypadCommandAck {
  commandId: string;
  accepted: boolean;
  rejectReason?: string;
  processedAtMs: number;
}

/** 单个冲突事件的调度与让行生命周期阶段 */
export const DISPATCH_CONFLICT_PHASES = [
  'warning',
  'decelerating_both',
  'waiting_both_stopped',
  'priority_assigned',
  'clearing_for_resume',
  'resumed',
  'cancelled',
  'estop_aborted',
] as const;
export type DispatchConflictPhase = (typeof DISPATCH_CONFLICT_PHASES)[number];

export function isDispatchConflictPhase(v: unknown): v is DispatchConflictPhase {
  return (
    v === 'warning' ||
    v === 'decelerating_both' ||
    v === 'waiting_both_stopped' ||
    v === 'priority_assigned' ||
    v === 'clearing_for_resume' ||
    v === 'resumed' ||
    v === 'cancelled' ||
    v === 'estop_aborted'
  );
}

/** 单台机器人的让行、续行与停机模式 */
export const ROBOT_YIELD_MODES = [
  'normal',
  'priority_pass',
  'yielding_decelerate',
  'yielding_stopped',
  'auto_resuming',
  'single_stopped',
  'estop_latched',
] as const;
export type RobotYieldMode = (typeof ROBOT_YIELD_MODES)[number];

export function isRobotYieldMode(v: unknown): v is RobotYieldMode {
  return (
    v === 'normal' ||
    v === 'priority_pass' ||
    v === 'yielding_decelerate' ||
    v === 'yielding_stopped' ||
    v === 'auto_resuming' ||
    v === 'single_stopped' ||
    v === 'estop_latched'
  );
}

/** 单台机器人实时让行/续行状态（供雷达 UI、监看端与机器人执行层共用） */
export interface RobotYieldState {
  robot: RobotId;
  mode: RobotYieldMode;
  /** 关联冲突 ID（normal / single_stopped / estop_latched 时为 null） */
  conflictId: string | null;
  /** 让行等待中的先行车队号（无则为 null） */
  waitingForRobot: RobotId | null;
  /**
   * 冲突解除后是否允许自动沿原路线继续。
   * 安全不变量：在 `estop_latched`、`single_stopped` 或 `blockedByEstop === true` 时必须恒为 false。
   */
  autoResumeEligible: boolean;
  /** 是否受全场或单机急停锁存阻断 */
  blockedByEstop: boolean;
  /** 让行速度上限因子 [0, 1]（0 = 停稳等待/停机，1 = 不因让行限速） */
  yieldSpeedFactor: number;
  /** 当前活跃任务 ID */
  activeTaskId: string | null;
  updatedAtMs: number;
}

/** 冲突让行与先行指定状态快照 */
export interface DispatchConflictState {
  conflictId: string;
  /** 冲突双方队号（两台不同正整数） */
  robots: [RobotId, RobotId];
  phase: DispatchConflictPhase;
  /** 操作员指定的先行车（未指定前恒为 null，系统不自行填充） */
  priorityRobot: RobotId | null;
  /** 对应的让行后行车（未指定前恒为 null） */
  yieldingRobot: RobotId | null;
  /** 先行车是否已通过冲突区并确认冲突解除 */
  conflictCleared: boolean;
  /** 做出先行决定的按键板命令 ID（未指定前为 null） */
  decidedByCommandId: string | null;
  /** 是否因急停中止（中止后禁止触发让行自动续行） */
  abortedByEstop: boolean;
  updatedAtMs: number;
}

/** 演控 → 机器人：让行、先行、续行、换任务与单机停止下发指令 */
export type RobotDispatchDirective =
  | {
      kind: 'yield_decelerate';
      conflictId: string;
      holdPoint: StagePoint2D;
      /** 纵向限速因子 [0, 1] */
      maxSpeedFactor: number;
      issuedAtShowUs: number;
    }
  | {
      kind: 'yield_hold';
      conflictId: string;
      holdPoint: StagePoint2D;
      issuedAtShowUs: number;
    }
  | {
      kind: 'priority_proceed';
      conflictId: string;
      issuedAtShowUs: number;
    }
  | {
      /** 仅在非急停且非单机停止、冲突已解除时允许下发 */
      kind: 'yield_auto_resume';
      conflictId: string;
      issuedAtShowUs: number;
    }
  | {
      kind: 'switch_task';
      commandId: string;
      cancelTaskId?: string;
      stopIntake?: boolean;
      nextTaskId: string;
      nextTaskKind: SwitchTaskKind;
      issuedAtShowUs: number;
    }
  | {
      kind: 'single_stop';
      commandId: string;
      reason?: string;
      issuedAtShowUs: number;
    };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function isPositiveRobotId(v: unknown): v is RobotId {
  return typeof v === 'number' && Number.isInteger(v) && v > 0;
}

/**
 * 安全门控判定：某台机器人是否允许因“前车通过、冲突解除”而自动沿原路线继续。
 *
 * 安全强约束（§10.26）：
 *  - 全场急停锁存或单机急停阻断时恒返回 `false`；
 *  - `estop_latched` / `single_stopped` 态恒返回 `false`；
 *  - 仅在让行态（`yielding_decelerate` / `yielding_stopped` / `auto_resuming`）且 `autoResumeEligible === true` 时返回 `true`。
 */
export function canAutoResumeAfterYield(
  state: RobotYieldState,
  globalEstopLatched: boolean,
): boolean {
  if (globalEstopLatched || state.blockedByEstop) return false;
  if (state.mode === 'estop_latched' || state.mode === 'single_stopped') return false;
  if (!state.autoResumeEligible) return false;
  return (
    state.mode === 'yielding_decelerate' ||
    state.mode === 'yielding_stopped' ||
    state.mode === 'auto_resuming'
  );
}

/** 校验按键板指令报文（空数组 = 合法） */
export function validateKeypadDispatchCommand(raw: unknown): string[] {
  const errors: string[] = [];
  if (!isRecord(raw)) {
    return ['KeypadDispatchCommand 必须是对象'];
  }
  if (typeof raw.commandId !== 'string' || raw.commandId.trim().length === 0) {
    errors.push('commandId 不能为空');
  }
  if (!isKeypadInputSource(raw.source)) {
    errors.push('source 非法');
  }
  if (!isFiniteNumber(raw.issuedAtMs) || raw.issuedAtMs < 0) {
    errors.push('issuedAtMs 必须为非负有限数');
  }
  if (raw.operatorTerminalId !== undefined && typeof raw.operatorTerminalId !== 'string') {
    errors.push('operatorTerminalId 必须是字符串');
  }

  switch (raw.kind) {
    case 'assign_priority': {
      if (typeof raw.conflictId !== 'string' || raw.conflictId.trim().length === 0) {
        errors.push('assign_priority.conflictId 不能为空');
      }
      if (!isPositiveRobotId(raw.priorityRobot)) {
        errors.push('assign_priority.priorityRobot 必须是正整数队号');
      }
      if (raw.yieldingRobot !== undefined) {
        if (!isPositiveRobotId(raw.yieldingRobot)) {
          errors.push('assign_priority.yieldingRobot 必须是正整数队号');
        } else if (raw.yieldingRobot === raw.priorityRobot) {
          errors.push('assign_priority.yieldingRobot 不能等于 priorityRobot');
        }
      }
      break;
    }
    case 'switch_task': {
      if (!isPositiveRobotId(raw.robot)) {
        errors.push('switch_task.robot 必须是正整数队号');
      }
      if (typeof raw.nextTaskId !== 'string' || raw.nextTaskId.trim().length === 0) {
        errors.push('switch_task.nextTaskId 不能为空');
      }
      if (!isSwitchTaskKind(raw.nextTaskKind)) {
        errors.push('switch_task.nextTaskKind 非法');
      }
      if (raw.cancelTaskId !== undefined && typeof raw.cancelTaskId !== 'string') {
        errors.push('switch_task.cancelTaskId 必须是字符串');
      }
      if (raw.stopIntake !== undefined && typeof raw.stopIntake !== 'boolean') {
        errors.push('switch_task.stopIntake 必须是布尔值');
      }
      break;
    }
    case 'stop_single_robot': {
      if (!isPositiveRobotId(raw.robot)) {
        errors.push('stop_single_robot.robot 必须是正整数队号');
      }
      if (raw.scope !== 'single') {
        errors.push('stop_single_robot.scope 必须显式为 "single"（与全场急停隔离）');
      }
      break;
    }
    case 'clear_single_stop': {
      if (!isPositiveRobotId(raw.robot)) {
        errors.push('clear_single_stop.robot 必须是正整数队号');
      }
      if (raw.scope !== 'single') {
        errors.push('clear_single_stop.scope 必须显式为 "single"');
      }
      if (raw.confirmed !== true) {
        errors.push('clear_single_stop.confirmed 必须显式为 true');
      }
      break;
    }
    case 'global_estop': {
      if (raw.scope !== 'all') {
        errors.push('global_estop.scope 必须显式为 "all"（严禁缩窄为单机）');
      }
      if (raw.selectedRobotIgnored !== undefined && !isPositiveRobotId(raw.selectedRobotIgnored)) {
        errors.push('global_estop.selectedRobotIgnored 若提供必须是正整数队号');
      }
      break;
    }
    default:
      errors.push(`未知 KeypadDispatchCommand.kind: ${String(raw.kind)}`);
  }

  return errors;
}

/** 校验单机让行/续行状态的安全不变量（空数组 = 合法） */
export function validateRobotYieldState(raw: unknown): string[] {
  const errors: string[] = [];
  if (!isRecord(raw)) {
    return ['RobotYieldState 必须是对象'];
  }
  if (!isPositiveRobotId(raw.robot)) {
    errors.push('robot 必须是正整数队号');
  }
  if (!isRobotYieldMode(raw.mode)) {
    errors.push('mode 非法');
  }
  if (raw.conflictId !== null && (typeof raw.conflictId !== 'string' || raw.conflictId.trim().length === 0)) {
    errors.push('conflictId 必须为非空字符串或 null');
  }
  if (raw.waitingForRobot !== null && !isPositiveRobotId(raw.waitingForRobot)) {
    errors.push('waitingForRobot 必须为正整数队号或 null');
  }
  if (typeof raw.autoResumeEligible !== 'boolean') {
    errors.push('autoResumeEligible 必须是布尔值');
  }
  if (typeof raw.blockedByEstop !== 'boolean') {
    errors.push('blockedByEstop 必须是布尔值');
  }
  if (!isFiniteNumber(raw.yieldSpeedFactor) || raw.yieldSpeedFactor < 0 || raw.yieldSpeedFactor > 1) {
    errors.push('yieldSpeedFactor 必须在 [0, 1]');
  }
  if (raw.activeTaskId !== null && typeof raw.activeTaskId !== 'string') {
    errors.push('activeTaskId 必须为字符串或 null');
  }
  if (!isFiniteNumber(raw.updatedAtMs) || raw.updatedAtMs < 0) {
    errors.push('updatedAtMs 必须为非负有限数');
  }

  // 安全不变量校验
  if (raw.mode === 'estop_latched') {
    if (raw.autoResumeEligible !== false) {
      errors.push('estop_latched 态下 autoResumeEligible 必须为 false（急停绝不自动续行）');
    }
    if (raw.blockedByEstop !== true) {
      errors.push('estop_latched 态下 blockedByEstop 必须为 true');
    }
    if (raw.yieldSpeedFactor !== 0) {
      errors.push('estop_latched 态下 yieldSpeedFactor 必须为 0');
    }
  }
  if (raw.mode === 'single_stopped') {
    if (raw.autoResumeEligible !== false) {
      errors.push('single_stopped 态下 autoResumeEligible 必须为 false（单机停止不自动续行）');
    }
    if (raw.yieldSpeedFactor !== 0) {
      errors.push('single_stopped 态下 yieldSpeedFactor 必须为 0');
    }
  }
  if (raw.blockedByEstop === true && raw.autoResumeEligible === true) {
    errors.push('blockedByEstop 为 true 时 autoResumeEligible 必须为 false');
  }
  if (raw.mode === 'yielding_stopped' && raw.yieldSpeedFactor !== 0) {
    errors.push('yielding_stopped 态下 yieldSpeedFactor 必须为 0');
  }

  return errors;
}

/** 校验冲突调度状态快照的逻辑与安全不变量（空数组 = 合法） */
export function validateDispatchConflictState(raw: unknown): string[] {
  const errors: string[] = [];
  if (!isRecord(raw)) {
    return ['DispatchConflictState 必须是对象'];
  }
  if (typeof raw.conflictId !== 'string' || raw.conflictId.trim().length === 0) {
    errors.push('conflictId 不能为空');
  }
  let pair: [RobotId, RobotId] | null = null;
  if (!Array.isArray(raw.robots) || raw.robots.length !== 2) {
    errors.push('robots 必须是长度为 2 的队号元组');
  } else {
    const [a, b] = raw.robots;
    if (!isPositiveRobotId(a) || !isPositiveRobotId(b) || a === b) {
      errors.push('robots 必须是两个不同的正整数队号');
    } else {
      pair = [a, b];
    }
  }
  if (!isDispatchConflictPhase(raw.phase)) {
    errors.push('phase 非法');
  }
  if (raw.priorityRobot !== null && !isPositiveRobotId(raw.priorityRobot)) {
    errors.push('priorityRobot 必须为正整数队号或 null');
  }
  if (raw.yieldingRobot !== null && !isPositiveRobotId(raw.yieldingRobot)) {
    errors.push('yieldingRobot 必须为正整数队号或 null');
  }
  if (typeof raw.conflictCleared !== 'boolean') {
    errors.push('conflictCleared 必须是布尔值');
  }
  if (
    raw.decidedByCommandId !== null &&
    (typeof raw.decidedByCommandId !== 'string' || raw.decidedByCommandId.trim().length === 0)
  ) {
    errors.push('decidedByCommandId 必须为非空字符串或 null');
  }
  if (typeof raw.abortedByEstop !== 'boolean') {
    errors.push('abortedByEstop 必须是布尔值');
  }
  if (!isFiniteNumber(raw.updatedAtMs) || raw.updatedAtMs < 0) {
    errors.push('updatedAtMs 必须为非负有限数');
  }

  // 一致性与安全不变量
  if (pair) {
    if (raw.priorityRobot !== null) {
      if (raw.priorityRobot !== pair[0] && raw.priorityRobot !== pair[1]) {
        errors.push('priorityRobot 必须属于当前冲突双方');
      }
      const expectedYielding = raw.priorityRobot === pair[0] ? pair[1] : pair[0];
      if (raw.yieldingRobot !== expectedYielding) {
        errors.push('指定 priorityRobot 后 yieldingRobot 必须是冲突另一方');
      }
    } else if (raw.yieldingRobot !== null) {
      errors.push('未指定 priorityRobot 时 yieldingRobot 必须为 null');
    }
  }

  if (
    (raw.phase === 'decelerating_both' || raw.phase === 'waiting_both_stopped') &&
    raw.priorityRobot !== null
  ) {
    errors.push(`${raw.phase} 阶段表示未指定先行车双停等待，priorityRobot 必须为 null`);
  }
  if (raw.phase === 'priority_assigned' && raw.priorityRobot === null) {
    errors.push('priority_assigned 阶段必须包含非空 priorityRobot');
  }
  if (raw.phase === 'estop_aborted' && raw.abortedByEstop !== true) {
    errors.push('estop_aborted 阶段下 abortedByEstop 必须为 true');
  }
  if (raw.phase === 'resumed' && raw.abortedByEstop === true) {
    errors.push('急停中止的冲突严禁进入 resumed 态');
  }

  return errors;
}
