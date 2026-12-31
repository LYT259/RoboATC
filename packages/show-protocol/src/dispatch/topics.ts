/**
 * §10.26 调度 NT4 主题约定与外部输入容错校验。
 *
 * 所有外部 JSON 报文（机器人上报、调度下发、按键板动作、动态轨迹）均经此模块校验：
 * 坏数据返回明确错误原因而非抛未捕获异常或静默放行 NaN/Infinity。
 */
import { ntTopics, type RobotId } from '../index.ts';
import type {
  DispatchFootprint,
  DispatchTrajectory,
  DispatchTrajectoryPoint,
  DispatchTrajectorySource,
  KeypadAction,
  RobotDispatchCommand,
  RobotDispatchReport,
  RobotMotionDirective,
  RobotTaskKind,
  RobotTaskState,
  RobotYieldRole,
  SwitchableTaskKind,
  TaskExecutionPhase,
} from './types.ts';

/**
 * §10.26 调度子系统 NT4 主题约定（直接对齐 `ntTopics`，全部位于 `/roboatc/` 前缀下）。
 * - `robotDispatchState` 直接复用 `ntTopics.yieldState`（`/roboatc/<N>/yieldState`）；
 * - `robotDispatchCmd` 直接复用 `ntTopics.dispatchDirective`（`/roboatc/<N>/dispatchDirective`）；
 * - `visionRoute` 直接复用 `ntTopics.visionRoute`（`/roboatc/<N>/visionRoute`）。
 */
export const dispatchTopics = {
  /** 机器人 → 演控：视觉改线预测轨迹上报（直接复用 ntTopics.visionRoute） */
  visionRoute: (robot: RobotId) => ntTopics.visionRoute(robot),
  /** 机器人 → 演控：运行时轨迹、进度、吸球与让行调度状态上报（直接复用 ntTopics.yieldState） */
  robotDispatchState: (robot: RobotId) => ntTopics.yieldState(robot),
  /** 演控 → 机器人：让行限速/停车/续行/取消吸球换任务下发指令（直接复用 ntTopics.dispatchDirective） */
  robotDispatchCmd: (robot: RobotId) => ntTopics.dispatchDirective(robot),
  /** 演控 → 雷达/监看端：全场冲突预测与调度快照（JSON） */
  dispatchSnapshot: '/roboatc/dispatch/snapshot',
  /** 按键板 → 演控：现场按键板输入事件（JSON） */
  keypadAction: '/roboatc/dispatch/keypad',
} as const;

const TRAJECTORY_SOURCES = new Set<DispatchTrajectorySource>([
  'planned',
  'visual_reroute',
  'task_switch',
]);

const TASK_KINDS = new Set<RobotTaskKind>([
  'show_path',
  'vision_pickup',
  'alternate_show',
  'return_standby',
  'hold_station',
]);

const SWITCHABLE_TASK_KINDS = new Set<SwitchableTaskKind>([
  'alternate_show',
  'return_standby',
  'hold_station',
  'show_path',
]);

const TASK_PHASES = new Set<TaskExecutionPhase>([
  'idle',
  'following_route',
  'vision_rerouting',
  'intaking',
  'intake_stalled',
  'cancelling_intake',
  'switched_task',
  'completed',
  'stopped',
]);

const MOTION_DIRECTIVES = new Set<RobotMotionDirective>([
  'proceed',
  'decelerating',
  'yield_hold',
  'resuming',
  'estop_locked',
  'single_stop_locked',
]);

const YIELD_ROLES = new Set<RobotYieldRole>([
  'none',
  'priority',
  'yielding',
  'mutual_wait',
]);

function isFiniteNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function isPositiveRobotId(v: unknown): v is RobotId {
  return typeof v === 'number' && Number.isInteger(v) && v > 0;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function validateFootprint(v: unknown): string | null {
  if (!isRecord(v)) return 'footprint 必须是对象';
  if (!isFiniteNum(v.lengthM) || v.lengthM <= 0 || v.lengthM > 5) {
    return 'footprint.lengthM 必须在 (0, 5] 米内';
  }
  if (!isFiniteNum(v.widthM) || v.widthM <= 0 || v.widthM > 5) {
    return 'footprint.widthM 必须在 (0, 5] 米内';
  }
  return null;
}

/** 校验轨迹结构、数值有限性与时间单调性（返回错误文案，null 表示合法） */
export function validateTrajectory(v: unknown): string | null {
  if (!isRecord(v)) return 'trajectory 必须是对象';
  if (!isPositiveRobotId(v.robot)) return 'trajectory.robot 必须是正整数队号';
  if (typeof v.source !== 'string' || !TRAJECTORY_SOURCES.has(v.source as DispatchTrajectorySource)) {
    return 'trajectory.source 非法';
  }
  if (!isFiniteNum(v.revision) || !Number.isInteger(v.revision) || v.revision < 0) {
    return 'trajectory.revision 必须是非负整数';
  }
  if (!isFiniteNum(v.updatedAtUs) || v.updatedAtUs < 0) {
    return 'trajectory.updatedAtUs 必须是非负有限数';
  }
  if (v.maxSpeedMps !== undefined && (!isFiniteNum(v.maxSpeedMps) || v.maxSpeedMps <= 0 || v.maxSpeedMps > 20)) {
    return 'trajectory.maxSpeedMps 必须在 (0, 20] m/s 内';
  }
  if (v.footprint !== undefined) {
    const fpErr = validateFootprint(v.footprint);
    if (fpErr) return fpErr;
  }
  if (!Array.isArray(v.points) || v.points.length === 0) {
    return 'trajectory.points 必须是非空数组';
  }
  let prevT = -Infinity;
  for (let i = 0; i < v.points.length; i++) {
    const p = v.points[i];
    if (!isRecord(p)) return `trajectory.points[${i}] 必须是对象`;
    if (!isFiniteNum(p.xM) || !isFiniteNum(p.yM) || !isFiniteNum(p.headingRad) || !isFiniteNum(p.tShowUs)) {
      return `trajectory.points[${i}] 存在非法或非有限数值`;
    }
    if (p.tShowUs < prevT) {
      return `trajectory.points[${i}].tShowUs 出现时间倒流（${p.tShowUs} < ${prevT}）`;
    }
    prevT = p.tShowUs;
  }
  return null;
}

export function isSwitchableTaskKind(v: unknown): v is SwitchableTaskKind {
  return typeof v === 'string' && SWITCHABLE_TASK_KINDS.has(v as SwitchableTaskKind);
}

/** 校验任务状态对象 */
export function validateTaskState(v: unknown): string | null {
  if (!isRecord(v)) return 'task 必须是对象';
  if (typeof v.taskId !== 'string' || v.taskId.trim().length === 0) return 'task.taskId 不能为空';
  if (typeof v.taskKind !== 'string' || !TASK_KINDS.has(v.taskKind as RobotTaskKind)) {
    return 'task.taskKind 非法';
  }
  if (typeof v.phase !== 'string' || !TASK_PHASES.has(v.phase as TaskExecutionPhase)) {
    return 'task.phase 非法';
  }
  if (typeof v.intakeActive !== 'boolean') return 'task.intakeActive 必须是布尔值';
  if (v.intakeFault !== null && typeof v.intakeFault !== 'string') return 'task.intakeFault 必须是 string 或 null';
  if (v.lastCancelledTaskId !== null && typeof v.lastCancelledTaskId !== 'string') {
    return 'task.lastCancelledTaskId 必须是 string 或 null';
  }
  if (!isFiniteNum(v.updatedAtUs) || v.updatedAtUs < 0) return 'task.updatedAtUs 必须是非负有限数';
  if (v.targetBall !== null && v.targetBall !== undefined) {
    if (!isRecord(v.targetBall) || !isFiniteNum(v.targetBall.xM) || !isFiniteNum(v.targetBall.yM)) {
      return 'task.targetBall 坐标非法';
    }
    if (v.targetBall.confidence !== undefined && (!isFiniteNum(v.targetBall.confidence) || v.targetBall.confidence < 0 || v.targetBall.confidence > 1)) {
      return 'task.targetBall.confidence 必须在 [0, 1]';
    }
  }
  return null;
}

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

/** 解析并校验机器人运行时调度上报（支持 JSON 字符串或已解析对象） */
export function parseRobotDispatchReport(raw: unknown): ParseResult<RobotDispatchReport> {
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      return { ok: false, error: 'RobotDispatchReport JSON 解析失败' };
    }
  }
  if (!isRecord(obj)) return { ok: false, error: 'RobotDispatchReport 必须是对象' };
  if (!isPositiveRobotId(obj.robot)) return { ok: false, error: 'robot 必须是正整数队号' };
  if (!isFiniteNum(obj.tShowUs) || obj.tShowUs < 0) return { ok: false, error: 'tShowUs 非法' };
  if (!isFiniteNum(obj.pathTimeUs) || obj.pathTimeUs < 0) return { ok: false, error: 'pathTimeUs 非法' };
  if (!isFiniteNum(obj.speedMps) || obj.speedMps < 0) return { ok: false, error: 'speedMps 必须是非负有限数' };
  if (typeof obj.enabled !== 'boolean' || typeof obj.estopped !== 'boolean') {
    return { ok: false, error: 'enabled / estopped 必须是布尔值' };
  }
  if (
    !isRecord(obj.pose) ||
    !isFiniteNum(obj.pose.tShowUs) ||
    !isFiniteNum(obj.pose.xM) ||
    !isFiniteNum(obj.pose.yM) ||
    !isFiniteNum(obj.pose.headingRad)
  ) {
    return { ok: false, error: 'pose 字段缺失或含非有限数' };
  }
  const trajErr = validateTrajectory(obj.trajectory);
  if (trajErr) return { ok: false, error: trajErr };
  if ((obj.trajectory as DispatchTrajectory).robot !== obj.robot) {
    return { ok: false, error: 'trajectory.robot 与上报 robot 不一致' };
  }
  const taskErr = validateTaskState(obj.task);
  if (taskErr) return { ok: false, error: taskErr };

  const traj = obj.trajectory as DispatchTrajectory;
  const task = obj.task as RobotTaskState;
  return {
    ok: true,
    value: {
      robot: obj.robot,
      tShowUs: obj.tShowUs,
      pose: {
        tShowUs: obj.pose.tShowUs as number,
        xM: obj.pose.xM as number,
        yM: obj.pose.yM as number,
        headingRad: obj.pose.headingRad as number,
      },
      pathTimeUs: obj.pathTimeUs,
      speedMps: obj.speedMps,
      enabled: obj.enabled,
      estopped: obj.estopped,
      trajectory: {
        ...traj,
        points: traj.points.map((p: DispatchTrajectoryPoint) => ({
          xM: p.xM,
          yM: p.yM,
          headingRad: p.headingRad,
          tShowUs: p.tShowUs,
        })),
        ...(traj.footprint
          ? { footprint: { lengthM: (traj.footprint as DispatchFootprint).lengthM, widthM: (traj.footprint as DispatchFootprint).widthM } }
          : {}),
      },
      task: {
        taskId: task.taskId,
        taskKind: task.taskKind,
        phase: task.phase,
        intakeActive: task.intakeActive,
        targetBall: task.targetBall ? { ...task.targetBall } : null,
        intakeFault: task.intakeFault,
        lastCancelledTaskId: task.lastCancelledTaskId,
        updatedAtUs: task.updatedAtUs,
      },
    },
  };
}

/** 解析并校验演控 → 机器人的调度指令 */
export function parseRobotDispatchCommand(raw: unknown): ParseResult<RobotDispatchCommand> {
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      return { ok: false, error: 'RobotDispatchCommand JSON 解析失败' };
    }
  }
  if (!isRecord(obj)) return { ok: false, error: 'RobotDispatchCommand 必须是对象' };
  if (!isPositiveRobotId(obj.robot)) return { ok: false, error: 'robot 必须是正整数队号' };
  if (!isFiniteNum(obj.seq) || !Number.isInteger(obj.seq) || obj.seq < 0) return { ok: false, error: 'seq 非法' };
  if (!isFiniteNum(obj.issuedAtUs) || obj.issuedAtUs < 0) return { ok: false, error: 'issuedAtUs 非法' };
  if (typeof obj.directive !== 'string' || !MOTION_DIRECTIVES.has(obj.directive as RobotMotionDirective)) {
    return { ok: false, error: 'directive 非法' };
  }
  if (!isFiniteNum(obj.speedScale) || obj.speedScale < 0 || obj.speedScale > 1) {
    return { ok: false, error: 'speedScale 必须在 [0, 1]' };
  }
  if (obj.conflictId !== null && typeof obj.conflictId !== 'string') {
    return { ok: false, error: 'conflictId 必须是 string 或 null' };
  }
  if (typeof obj.yieldRole !== 'string' || !YIELD_ROLES.has(obj.yieldRole as RobotYieldRole)) {
    return { ok: false, error: 'yieldRole 非法' };
  }
  let taskSwitch: RobotDispatchCommand['taskSwitch'];
  if (obj.taskSwitch !== undefined) {
    if (!isRecord(obj.taskSwitch)) return { ok: false, error: 'taskSwitch 必须是对象' };
    if (typeof obj.taskSwitch.cancelTaskId !== 'string' || obj.taskSwitch.cancelTaskId.trim().length === 0) {
      return { ok: false, error: 'taskSwitch.cancelTaskId 非法' };
    }
    if (typeof obj.taskSwitch.targetTaskId !== 'string' || obj.taskSwitch.targetTaskId.trim().length === 0) {
      return { ok: false, error: 'taskSwitch.targetTaskId 非法' };
    }
    if (!isSwitchableTaskKind(obj.taskSwitch.targetTaskKind)) {
      return { ok: false, error: 'taskSwitch.targetTaskKind 非法' };
    }
    if (obj.taskSwitch.stopIntake !== true) {
      return { ok: false, error: 'taskSwitch.stopIntake 必须为 true' };
    }
    if (obj.taskSwitch.trajectory !== undefined) {
      const trajErr = validateTrajectory(obj.taskSwitch.trajectory);
      if (trajErr) return { ok: false, error: trajErr };
      if ((obj.taskSwitch.trajectory as DispatchTrajectory).robot !== obj.robot) {
        return { ok: false, error: 'taskSwitch.trajectory.robot 与指令 robot 不一致' };
      }
    }
    taskSwitch = {
      cancelTaskId: obj.taskSwitch.cancelTaskId,
      targetTaskId: obj.taskSwitch.targetTaskId,
      targetTaskKind: obj.taskSwitch.targetTaskKind,
      ...(typeof obj.taskSwitch.label === 'string' ? { label: obj.taskSwitch.label } : {}),
      stopIntake: true,
      ...(obj.taskSwitch.trajectory !== undefined
        ? { trajectory: obj.taskSwitch.trajectory as DispatchTrajectory }
        : {}),
    };
  }
  return {
    ok: true,
    value: {
      robot: obj.robot,
      seq: obj.seq,
      issuedAtUs: obj.issuedAtUs,
      directive: obj.directive as RobotMotionDirective,
      speedScale: obj.speedScale,
      conflictId: obj.conflictId as string | null,
      yieldRole: obj.yieldRole as RobotYieldRole,
      ...(taskSwitch !== undefined ? { taskSwitch } : {}),
    },
  };
}

/** 解析并校验按键板输入事件 */
export function parseKeypadAction(raw: unknown): ParseResult<KeypadAction> {
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      return { ok: false, error: 'KeypadAction JSON 解析失败' };
    }
  }
  if (!isRecord(obj) || typeof obj.kind !== 'string') {
    return { ok: false, error: 'KeypadAction 缺少 kind' };
  }
  if (!isFiniteNum(obj.issuedAtUs) || obj.issuedAtUs < 0) {
    return { ok: false, error: 'KeypadAction.issuedAtUs 非法' };
  }
  const operatorId = typeof obj.operatorId === 'string' ? obj.operatorId : undefined;
  switch (obj.kind) {
    case 'assign_priority': {
      if (!isPositiveRobotId(obj.priorityRobot)) {
        return { ok: false, error: 'assign_priority.priorityRobot 非法' };
      }
      if (obj.conflictId !== undefined && typeof obj.conflictId !== 'string') {
        return { ok: false, error: 'assign_priority.conflictId 必须是字符串' };
      }
      return {
        ok: true,
        value: {
          kind: 'assign_priority',
          priorityRobot: obj.priorityRobot,
          ...(obj.conflictId !== undefined ? { conflictId: obj.conflictId } : {}),
          issuedAtUs: obj.issuedAtUs,
          ...(operatorId !== undefined ? { operatorId } : {}),
        },
      };
    }
    case 'cancel_intake_and_switch_task': {
      if (!isPositiveRobotId(obj.robot)) {
        return { ok: false, error: 'cancel_intake_and_switch_task.robot 非法' };
      }
      if (!isRecord(obj.targetTask)) {
        return { ok: false, error: 'cancel_intake_and_switch_task.targetTask 必须是对象' };
      }
      if (typeof obj.targetTask.taskId !== 'string' || obj.targetTask.taskId.trim().length === 0) {
        return { ok: false, error: 'targetTask.taskId 不能为空' };
      }
      if (!isSwitchableTaskKind(obj.targetTask.taskKind)) {
        return { ok: false, error: 'targetTask.taskKind 非法' };
      }
      if (obj.targetTask.trajectory !== undefined) {
        const trajErr = validateTrajectory(obj.targetTask.trajectory);
        if (trajErr) return { ok: false, error: trajErr };
      }
      return {
        ok: true,
        value: {
          kind: 'cancel_intake_and_switch_task',
          robot: obj.robot,
          targetTask: {
            taskId: obj.targetTask.taskId,
            taskKind: obj.targetTask.taskKind,
            ...(typeof obj.targetTask.label === 'string' ? { label: obj.targetTask.label } : {}),
            ...(obj.targetTask.trajectory !== undefined
              ? { trajectory: obj.targetTask.trajectory as DispatchTrajectory }
              : {}),
          },
          issuedAtUs: obj.issuedAtUs,
          ...(operatorId !== undefined ? { operatorId } : {}),
        },
      };
    }
    case 'single_stop': {
      if (!isPositiveRobotId(obj.robot)) {
        return { ok: false, error: 'single_stop.robot 非法' };
      }
      if (obj.scope !== undefined && obj.scope !== 'single') {
        return { ok: false, error: 'single_stop.scope 必须为 "single"（与全场急停隔离）' };
      }
      return {
        ok: true,
        value: {
          kind: 'single_stop',
          robot: obj.robot,
          scope: 'single',
          issuedAtUs: obj.issuedAtUs,
          ...(operatorId !== undefined ? { operatorId } : {}),
        },
      };
    }
    case 'clear_single_stop': {
      if (!isPositiveRobotId(obj.robot)) {
        return { ok: false, error: 'clear_single_stop.robot 非法' };
      }
      if (obj.scope !== 'single') {
        return { ok: false, error: 'clear_single_stop.scope 必须显式为 "single"' };
      }
      if (obj.confirmed !== true) {
        return { ok: false, error: 'clear_single_stop.confirmed 必须显式为 true（禁止无确认解除单机停止）' };
      }
      return {
        ok: true,
        value: {
          kind: 'clear_single_stop',
          robot: obj.robot,
          scope: 'single',
          confirmed: true,
          issuedAtUs: obj.issuedAtUs,
          ...(operatorId !== undefined ? { operatorId } : {}),
        },
      };
    }
    case 'global_estop':
      if (obj.scope !== undefined && obj.scope !== 'all') {
        return { ok: false, error: 'global_estop.scope 必须为 "all"（严禁缩窄为单机）' };
      }
      return {
        ok: true,
        value: {
          kind: 'global_estop',
          scope: 'all',
          issuedAtUs: obj.issuedAtUs,
          ...(operatorId !== undefined ? { operatorId } : {}),
        },
      };
    case 'clear_global_estop': {
      if (typeof obj.confirmed !== 'boolean') {
        return { ok: false, error: 'clear_global_estop.confirmed 必须是布尔值' };
      }
      return {
        ok: true,
        value: {
          kind: 'clear_global_estop',
          confirmed: obj.confirmed,
          issuedAtUs: obj.issuedAtUs,
          ...(operatorId !== undefined ? { operatorId } : {}),
        },
      };
    }
    case 'release_post_estop_hold': {
      if (typeof obj.confirmed !== 'boolean') {
        return { ok: false, error: 'release_post_estop_hold.confirmed 必须是布尔值' };
      }
      if (obj.robot !== undefined && !isPositiveRobotId(obj.robot)) {
        return { ok: false, error: 'release_post_estop_hold.robot 非法' };
      }
      return {
        ok: true,
        value: {
          kind: 'release_post_estop_hold',
          confirmed: obj.confirmed,
          ...(obj.robot !== undefined ? { robot: obj.robot } : {}),
          issuedAtUs: obj.issuedAtUs,
          ...(operatorId !== undefined ? { operatorId } : {}),
        },
      };
    }
    default:
      return { ok: false, error: `未知 KeypadAction.kind: ${obj.kind}` };
  }
}
