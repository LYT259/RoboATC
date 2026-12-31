/**
 * §10.26 调度运行时类型 ↔ `@roboatc/show-protocol` 权威共用协议（`vision-conflict.ts` / `keypad-dispatch.ts`）
 * 的无损双向适配器。
 *
 * 确保 `DispatchController` / `predictPairConflict` / `sim/fake-robot` 产出的每一份冲突预警、
 * 调度状态、单机让行状态、视觉改线轨迹与按键板指令均严格满足 PR #9 共享协议与校验守卫。
 */
import type { RobotId } from '../index.ts';
import {
  VISION_REROUTE_SCHEMA_VERSION,
  formatConflictPairId,
  type ConflictKind,
  type ConflictPrediction,
  type ConflictSeverity,
  type RouteSource,
  type VisionRerouteTrajectory,
} from '../vision-conflict.ts';
import {
  type DispatchConflictPhase,
  type DispatchConflictState,
  type KeypadDispatchCommand,
  type KeypadInputSource,
  type RobotYieldMode,
  type RobotYieldState,
  type SwitchTaskKind,
} from '../keypad-dispatch.ts';
import type {
  ConflictRecord,
  DispatchSnapshot,
  DispatchTrajectory,
  DispatchTrajectorySource,
  KeypadAction,
  PredictedConflict,
  RobotTaskState,
  SwitchableTaskKind,
} from './types.ts';

/** 轨迹来源映射到权威 `RouteSource` */
export function mapTrajectorySourceToRouteSource(source: DispatchTrajectorySource): RouteSource {
  switch (source) {
    case 'visual_reroute':
      return 'vision_reroute';
    case 'task_switch':
      return 'task_switch';
    case 'planned':
    default:
      return 'planned_show';
  }
}

/** 权威 `SwitchTaskKind` → 调度状态机 `SwitchableTaskKind` 无损映射 */
export function mapSwitchTaskKindToDispatch(kind: SwitchTaskKind): SwitchableTaskKind {
  switch (kind) {
    case 'resume_show_path':
      return 'show_path';
    case 'alternate_show':
      return 'alternate_show';
    case 'return_entry_exit':
      return 'return_standby';
    case 'hold_position':
      return 'hold_station';
  }
}

/** 调度状态机 `SwitchableTaskKind` → 权威 `SwitchTaskKind` 无损映射 */
export function mapDispatchTaskKindToSwitch(kind: SwitchableTaskKind): SwitchTaskKind {
  switch (kind) {
    case 'show_path':
      return 'resume_show_path';
    case 'alternate_show':
      return 'alternate_show';
    case 'return_standby':
      return 'return_entry_exit';
    case 'hold_station':
      return 'hold_position';
  }
}

/**
 * 将 `predictPairConflict` 产出的 `PredictedConflict` 无损适配为权威 `ConflictPrediction`
 * （满足 `validateConflictPrediction(out) === []`）。
 */
export function toConflictPrediction(
  conflict: PredictedConflict,
  opts?: {
    sourceA?: DispatchTrajectorySource;
    sourceB?: DispatchTrajectorySource;
    routeIdA?: string | null;
    routeIdB?: string | null;
    predictedAtMs?: number;
  },
): ConflictPrediction {
  const srcA: DispatchTrajectorySource =
    opts?.sourceA ?? (conflict.triggerSource === 'visual_reroute' ? 'visual_reroute' : 'planned');
  const srcB: DispatchTrajectorySource = opts?.sourceB ?? 'planned';
  const kind: ConflictKind =
    srcA === 'visual_reroute' && srcB === 'visual_reroute'
      ? 'vision_vs_vision'
      : srcA === 'visual_reroute' || srcB === 'visual_reroute' || conflict.triggerSource === 'visual_reroute'
        ? 'vision_vs_planned'
        : 'planned_deviation';

  const etaS = Math.max(0, conflict.etaMs / 1000);
  const severity: ConflictSeverity =
    conflict.etaMs <= 1500 ? 'critical' : conflict.etaMs <= 3500 ? 'warning' : 'advisory';

  const etaEnterAUs = Math.max(0, Math.round(conflict.detectedAtUs + conflict.etaAMs * 1000));
  const etaExitAUs = Math.max(etaEnterAUs, Math.round(conflict.detectedAtUs + conflict.exitEtaAMs * 1000));
  const etaEnterBUs = Math.max(0, Math.round(conflict.detectedAtUs + conflict.etaBMs * 1000));
  const etaExitBUs = Math.max(etaEnterBUs, Math.round(conflict.detectedAtUs + conflict.exitEtaBMs * 1000));
  const earliestEtaShowUs = Math.min(etaEnterAUs, etaEnterBUs);
  const timeDeltaS = Math.abs(conflict.etaAMs - conflict.etaBMs) / 1000;

  return {
    conflictId: formatConflictPairId(conflict.robotA, conflict.robotB),
    kind,
    severity,
    robots: [conflict.robotA, conflict.robotB],
    participants: [
      {
        robot: conflict.robotA,
        routeSource: mapTrajectorySourceToRouteSource(srcA),
        routeId: opts?.routeIdA ?? null,
        etaEnterShowUs: etaEnterAUs,
        etaExitShowUs: etaExitAUs,
        etaEnterS: Math.max(0, conflict.etaAMs / 1000),
        distanceToConflictM: Math.max(0, conflict.distanceToConflictAM),
        holdPoint: { xM: conflict.entryPointA.xM, yM: conflict.entryPointA.yM },
      },
      {
        robot: conflict.robotB,
        routeSource: mapTrajectorySourceToRouteSource(srcB),
        routeId: opts?.routeIdB ?? null,
        etaEnterShowUs: etaEnterBUs,
        etaExitShowUs: etaExitBUs,
        etaEnterS: Math.max(0, conflict.etaBMs / 1000),
        distanceToConflictM: Math.max(0, conflict.distanceToConflictBM),
        holdPoint: { xM: conflict.entryPointB.xM, yM: conflict.entryPointB.yM },
      },
    ],
    conflictPoint: { xM: conflict.conflictPoint.xM, yM: conflict.conflictPoint.yM },
    conflictRadiusM: Math.max(1e-3, conflict.conflictRadiusM),
    predictedMinSeparationM: Math.max(0, conflict.minSeparationM),
    earliestEtaShowUs,
    etaS,
    timeDeltaS,
    predictedAtMs: opts?.predictedAtMs ?? Math.max(0, Math.round(conflict.detectedAtUs / 1000)),
    requiresPriorityDecision: true,
  };
}

/**
 * 将 `ConflictRecord` 无损适配为权威 `DispatchConflictState`
 * （满足 `validateDispatchConflictState(out) === []`）。
 */
export function toDispatchConflictState(
  record: ConflictRecord,
  opts?: {
    abortedByEstop?: boolean;
    decidedByCommandId?: string | null;
    updatedAtMs?: number;
  },
): DispatchConflictState {
  const abortedByEstop = opts?.abortedByEstop === true;
  let phase: DispatchConflictPhase;
  if (abortedByEstop) {
    phase = 'estop_aborted';
  } else {
    switch (record.phase) {
      case 'warning':
        phase = record.priorityRobot !== null ? 'priority_assigned' : 'warning';
        break;
      case 'decelerating':
        phase = record.priorityRobot !== null ? 'priority_assigned' : 'decelerating_both';
        break;
      case 'holding':
        phase = record.priorityRobot !== null ? 'priority_assigned' : 'waiting_both_stopped';
        break;
      case 'priority_granted':
        phase = 'priority_assigned';
        break;
      case 'cleared':
        phase = 'resumed';
        break;
    }
  }

  return {
    conflictId: record.id,
    robots: [record.robotA, record.robotB],
    phase,
    priorityRobot: record.priorityRobot,
    yieldingRobot: record.yieldingRobot,
    conflictCleared: !abortedByEstop && record.phase === 'cleared',
    decidedByCommandId:
      record.priorityRobot !== null
        ? (opts?.decidedByCommandId ?? (record.priorityAssignedBy ? `kp:${record.priorityAssignedBy}` : 'kp:assigned'))
        : null,
    abortedByEstop,
    updatedAtMs: opts?.updatedAtMs ?? Math.max(0, Math.round((record.clearedAtUs ?? record.detectedAtUs) / 1000)),
  };
}

/**
 * 将 `DispatchSnapshot` 中某台机器人的调度状态无损适配为权威 `RobotYieldState`
 * （满足 `validateRobotYieldState(out) === []` 及 `canAutoResumeAfterYield` 急停/单停安全不变量）。
 */
export function toRobotYieldState(
  robot: RobotId,
  snapshot: DispatchSnapshot,
  updatedAtMs = Math.max(0, Math.round(snapshot.tShowUs / 1000)),
): RobotYieldState {
  const cmd = snapshot.commands[robot];
  const task = snapshot.tasks[robot];
  const blockedByEstop =
    snapshot.globalEstopLatched ||
    snapshot.estoppedRobots.includes(robot) ||
    snapshot.postEstopHoldRobots.includes(robot) ||
    cmd?.directive === 'estop_locked';
  const singleStopped =
    snapshot.singleStoppedRobots.includes(robot) || cmd?.directive === 'single_stop_locked';

  const activeConflict = cmd?.conflictId
    ? snapshot.conflicts.find((c) => c.id === cmd.conflictId) ?? null
    : null;

  if (blockedByEstop) {
    return {
      robot,
      mode: 'estop_latched',
      conflictId: null,
      waitingForRobot: null,
      autoResumeEligible: false,
      blockedByEstop: true,
      yieldSpeedFactor: 0,
      activeTaskId: task?.taskId ?? null,
      updatedAtMs,
    };
  }

  if (singleStopped) {
    return {
      robot,
      mode: 'single_stopped',
      conflictId: null,
      waitingForRobot: null,
      autoResumeEligible: false,
      blockedByEstop: false,
      yieldSpeedFactor: 0,
      activeTaskId: task?.taskId ?? null,
      updatedAtMs,
    };
  }

  let mode: RobotYieldMode = 'normal';
  let autoResumeEligible = false;
  let waitingForRobot: RobotId | null = null;
  let yieldSpeedFactor = cmd ? Math.max(0, Math.min(1, cmd.speedScale)) : 1;

  if (cmd) {
    switch (cmd.directive) {
      case 'yield_hold':
        mode = 'yielding_stopped';
        yieldSpeedFactor = 0;
        waitingForRobot = activeConflict?.priorityRobot ?? null;
        autoResumeEligible = cmd.yieldRole === 'yielding' && waitingForRobot !== null;
        break;
      case 'decelerating':
        mode = 'yielding_decelerate';
        waitingForRobot = activeConflict?.priorityRobot ?? null;
        autoResumeEligible = cmd.yieldRole === 'yielding' && waitingForRobot !== null;
        break;
      case 'resuming':
        mode = 'auto_resuming';
        autoResumeEligible = true;
        break;
      case 'proceed':
      default:
        mode = cmd.yieldRole === 'priority' ? 'priority_pass' : 'normal';
        break;
    }
  }

  return {
    robot,
    mode,
    conflictId: cmd?.conflictId ?? null,
    waitingForRobot,
    autoResumeEligible,
    blockedByEstop: false,
    yieldSpeedFactor,
    activeTaskId: task?.taskId ?? null,
    updatedAtMs,
  };
}

/**
 * 将权威 `KeypadDispatchCommand`（PR #9）无损适配为 `DispatchController` 的 `KeypadAction`。
 */
export function fromKeypadDispatchCommand(
  cmd: KeypadDispatchCommand,
  nowShowUs: number,
  opts?: { trajectory?: DispatchTrajectory; label?: string },
): KeypadAction {
  const operatorId = cmd.operatorTerminalId;
  switch (cmd.kind) {
    case 'assign_priority':
      return {
        kind: 'assign_priority',
        priorityRobot: cmd.priorityRobot,
        conflictId: cmd.conflictId,
        issuedAtUs: nowShowUs,
        ...(operatorId !== undefined ? { operatorId } : {}),
      };
    case 'switch_task':
      return {
        kind: 'cancel_intake_and_switch_task',
        robot: cmd.robot,
        targetTask: {
          taskId: cmd.nextTaskId,
          taskKind: mapSwitchTaskKindToDispatch(cmd.nextTaskKind),
          ...(opts?.label !== undefined ? { label: opts.label } : {}),
          ...(opts?.trajectory !== undefined ? { trajectory: opts.trajectory } : {}),
        },
        issuedAtUs: nowShowUs,
        ...(operatorId !== undefined ? { operatorId } : {}),
      };
    case 'stop_single_robot':
      return {
        kind: 'single_stop',
        robot: cmd.robot,
        scope: 'single',
        issuedAtUs: nowShowUs,
        ...(operatorId !== undefined ? { operatorId } : {}),
      };
    case 'clear_single_stop':
      return {
        kind: 'clear_single_stop',
        robot: cmd.robot,
        scope: cmd.scope,
        confirmed: cmd.confirmed,
        issuedAtUs: nowShowUs,
        ...(operatorId !== undefined ? { operatorId } : {}),
      };
    case 'global_estop':
      // 显式忽略 cmd.selectedRobotIgnored，全场急停始终作用于全队
      return {
        kind: 'global_estop',
        scope: 'all',
        issuedAtUs: nowShowUs,
        ...(operatorId !== undefined ? { operatorId } : {}),
      };
  }
}

/**
 * 将 `KeypadAction` 反向适配为权威 `KeypadDispatchCommand`（满足 `validateKeypadDispatchCommand(out) === []`）。
 * `clear_global_estop` / `release_post_estop_hold` 属于主控急停复位指令（对应 `lan.estop.clear`），此处返回 `null`。
 */
export function toKeypadDispatchCommand(
  action: KeypadAction,
  meta: {
    commandId: string;
    source: KeypadInputSource;
    issuedAtMs: number;
    defaultConflictId?: string;
    cancelTaskId?: string;
    selectedRobotIgnored?: RobotId;
  },
): KeypadDispatchCommand | null {
  switch (action.kind) {
    case 'assign_priority': {
      const conflictId = action.conflictId ?? meta.defaultConflictId;
      if (!conflictId) return null;
      return {
        kind: 'assign_priority',
        commandId: meta.commandId,
        conflictId,
        priorityRobot: action.priorityRobot,
        source: meta.source,
        issuedAtMs: meta.issuedAtMs,
        ...(action.operatorId !== undefined ? { operatorTerminalId: action.operatorId } : {}),
      };
    }
    case 'cancel_intake_and_switch_task':
      return {
        kind: 'switch_task',
        commandId: meta.commandId,
        robot: action.robot,
        ...(meta.cancelTaskId !== undefined ? { cancelTaskId: meta.cancelTaskId } : {}),
        stopIntake: true,
        nextTaskId: action.targetTask.taskId,
        nextTaskKind: mapDispatchTaskKindToSwitch(action.targetTask.taskKind),
        source: meta.source,
        issuedAtMs: meta.issuedAtMs,
        ...(action.operatorId !== undefined ? { operatorTerminalId: action.operatorId } : {}),
      };
    case 'single_stop':
      return {
        kind: 'stop_single_robot',
        commandId: meta.commandId,
        robot: action.robot,
        scope: 'single',
        source: meta.source,
        issuedAtMs: meta.issuedAtMs,
        ...(action.operatorId !== undefined ? { operatorTerminalId: action.operatorId } : {}),
      };
    case 'clear_single_stop':
      return {
        kind: 'clear_single_stop',
        commandId: meta.commandId,
        robot: action.robot,
        scope: 'single',
        confirmed: true,
        source: meta.source,
        issuedAtMs: meta.issuedAtMs,
        ...(action.operatorId !== undefined ? { operatorTerminalId: action.operatorId } : {}),
      };
    case 'global_estop':
      return {
        kind: 'global_estop',
        commandId: meta.commandId,
        scope: 'all',
        ...(meta.selectedRobotIgnored !== undefined ? { selectedRobotIgnored: meta.selectedRobotIgnored } : {}),
        source: meta.source,
        issuedAtMs: meta.issuedAtMs,
        ...(action.operatorId !== undefined ? { operatorTerminalId: action.operatorId } : {}),
      };
    case 'clear_global_estop':
    case 'release_post_estop_hold':
      return null;
  }
}

/**
 * 将运行时 `DispatchTrajectory` + `RobotTaskState` 无损适配为权威 `VisionRerouteTrajectory`
 * （满足 `validateVisionRerouteTrajectory(out) === []`）。
 */
export function toVisionRerouteTrajectory(
  traj: DispatchTrajectory,
  task: RobotTaskState,
  opts?: {
    routeId?: string;
    validDurationUs?: number;
    rejoinShowUs?: number | null;
  },
): VisionRerouteTrajectory {
  const publishedAtShowUs = Math.max(0, Math.round(traj.updatedAtUs));
  const lastPtUs = traj.points.length > 0 ? traj.points[traj.points.length - 1]!.tShowUs : publishedAtShowUs;
  const validUntilShowUs = Math.max(
    publishedAtShowUs,
    Math.round(opts?.validDurationUs !== undefined ? publishedAtShowUs + opts.validDurationUs : Math.max(lastPtUs, publishedAtShowUs + 5_000_000)),
  );
  return {
    schemaVersion: VISION_REROUTE_SCHEMA_VERSION,
    routeId: opts?.routeId ?? `route-${traj.robot}-r${traj.revision}`,
    robot: traj.robot,
    revision: traj.revision,
    taskId: traj.taskId ?? task.taskId,
    taskKind: task.taskKind === 'vision_pickup' ? 'pickup_ball' : 'custom',
    source: mapTrajectorySourceToRouteSource(traj.source),
    deviatesFromPlan: traj.source !== 'planned',
    publishedAtShowUs,
    validUntilShowUs,
    ...(task.targetBall
      ? {
          target: {
            targetId: task.targetBall.ballId ?? `ball-${traj.robot}`,
            label: 'ball',
            detector: 'yolo',
            confidence: task.targetBall.confidence ?? 0.9,
            xM: task.targetBall.xM,
            yM: task.targetBall.yM,
            observedAtShowUs: publishedAtShowUs,
          },
        }
      : {}),
    points: traj.points.map((p) => ({
      xM: p.xM,
      yM: p.yM,
      headingRad: p.headingRad,
      tShowUs: p.tShowUs,
      ...(traj.maxSpeedMps !== undefined ? { speedMps: traj.maxSpeedMps } : {}),
    })),
    rejoinShowUs: opts?.rejoinShowUs ?? null,
  };
}
