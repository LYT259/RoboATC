/**
 * §10.26 运行时多机调度、视觉改线冲突预测、让行状态机与按键板任务流转类型定义。
 *
 * 坐标系与时间基准（与 show-protocol / field-model 一致）：
 *  - 世界坐标系：+x 向右、+y 向观众方向、原点舞台中心，长度单位米（M），角度单位弧度（Rad）；
 *  - 演出时钟：微秒（Us），耗时/间隔/ETA 显式标注单位（Ms / S / Us），速率为 m/s（Mps）与 m/s²（Mps2）。
 *
 * 安全不变量（§10.26 舞台多机调度安全规范）：
 *  1. 无人用按键板指定先行车时，冲突双车逐渐减速并在进入冲突区前稳停等待，绝不自行改道或抢定先后；
 *  2. 指定先行车后，待先行车通过且冲突解除，后行车自动沿原路线继续；
 *  3. 后行车自动继续规则**仅适用于让行，严禁用于急停或单机停止**；
 *  4. 急停键二次点击绝不无确认复位；复位后也不自动恢复旧让行续行。
 */
import type { PoseSample, RobotId } from '../index.ts';

/** 机器人底盘投影尺寸（米，默认与 field-model DEFAULT_FOOTPRINT 0.9×0.8m 对齐） */
export interface DispatchFootprint {
  lengthM: number;
  widthM: number;
}

export const DEFAULT_DISPATCH_FOOTPRINT: DispatchFootprint = {
  lengthM: 0.9,
  widthM: 0.8,
};

/** 轨迹来源：编排原轨 / YOLO 等视觉任务实时改线 / 按键板取消吸球后的切换任务轨迹 */
export type DispatchTrajectorySource = 'planned' | 'visual_reroute' | 'task_switch';

/** 调度轨迹采样点（时间单调递增，单位米/弧度/微秒） */
export interface DispatchTrajectoryPoint {
  xM: number;
  yM: number;
  headingRad: number;
  tShowUs: number;
}

/** 单车当前有效轨迹（机器人端上报或任务切换下发） */
export interface DispatchTrajectory {
  robot: RobotId;
  source: DispatchTrajectorySource;
  /** 单调递增版本号：视觉改线或切换任务时递增，用于幂等与冲突重评估 */
  revision: number;
  updatedAtUs: number;
  taskId?: string;
  points: DispatchTrajectoryPoint[];
  footprint?: DispatchFootprint;
  /** 标称速度参考（m/s），用于平滑加减速曲线归一化 */
  maxSpeedMps?: number;
}

/** 机器人运行时任务类型 */
export type RobotTaskKind =
  | 'show_path'
  | 'vision_pickup'
  | 'alternate_show'
  | 'return_standby'
  | 'hold_station';

/** 按键板取消吸球后允许切换的目标任务类型（不含继续视觉捡球） */
export type SwitchableTaskKind = Exclude<RobotTaskKind, 'vision_pickup'>;

/** 机器人任务与吸球机构执行阶段 */
export type TaskExecutionPhase =
  | 'idle'
  | 'following_route'
  | 'vision_rerouting'
  | 'intaking'
  | 'intake_stalled'
  | 'cancelling_intake'
  | 'switched_task'
  | 'completed'
  | 'stopped';

/** 视觉识别目标球信息（YOLO 捡球场景） */
export interface VisionTargetBall {
  xM: number;
  yM: number;
  confidence?: number;
  ballId?: string;
}

/** 单车运行时任务与吸球状态 */
export interface RobotTaskState {
  taskId: string;
  taskKind: RobotTaskKind;
  phase: TaskExecutionPhase;
  /** 吸球机构当前是否开启运行 */
  intakeActive: boolean;
  /** 视觉目标球位置（仅视觉捡球期间有效） */
  targetBall: VisionTargetBall | null;
  /** 吸球失败或阻塞故障原因（null 表示无故障） */
  intakeFault: string | null;
  /** 最近一次经按键板取消的任务 ID（审计可追溯） */
  lastCancelledTaskId: string | null;
  updatedAtUs: number;
}

/** 机器人 → 调度器：运行时位姿、路径进度、有效轨迹与任务状态上报 */
export interface RobotDispatchReport {
  robot: RobotId;
  tShowUs: number;
  pose: PoseSample;
  /** 机器人沿当前 activeTrajectory 的有效进度时刻（微秒）；让行减速/停车时随 speedScale 暂停推进 */
  pathTimeUs: number;
  /** 当前线速度（m/s，非负） */
  speedMps: number;
  enabled: boolean;
  estopped: boolean;
  trajectory: DispatchTrajectory;
  task: RobotTaskState;
}

/** 单对冲突的状态机阶段 */
export type ConflictPhase =
  | 'warning'
  | 'decelerating'
  | 'holding'
  | 'priority_granted'
  | 'cleared';

/** 冲突预测器输出的纯几何与时间预测结果（世界坐标米 / 毫秒 / 微秒） */
export interface PredictedConflict {
  /** 规范 ID：按队号升序生成，如 "conflict:9001-9002" */
  id: string;
  robotA: RobotId;
  robotB: RobotId;
  /** 预计相遇最近点中点（世界坐标米） */
  conflictPoint: { xM: number; yM: number };
  /** A/B 各自首次进入冲突包络时的位置 */
  entryPointA: { xM: number; yM: number };
  entryPointB: { xM: number; yM: number };
  /** 冲突区包围半径（米，覆盖相遇区域与底盘外接圆） */
  conflictRadiusM: number;
  /** 最早进入冲突区的预计剩余时间（毫秒） */
  etaMs: number;
  etaAMs: number;
  etaBMs: number;
  /** 预计完全离开冲突区的剩余时间（毫秒） */
  exitEtaAMs: number;
  exitEtaBMs: number;
  /** 冲突入口在各自当前轨迹上的进度时刻（微秒） */
  entryPathTimeAUs: number;
  entryPathTimeBUs: number;
  /** 冲突出口在各自当前轨迹上的进度时刻（微秒） */
  exitPathTimeAUs: number;
  exitPathTimeBUs: number;
  /** 沿原路线到冲突区入口的剩余弧长（米） */
  distanceToConflictAM: number;
  distanceToConflictBM: number;
  /** 预测相遇最小中心距（米） */
  minSeparationM: number;
  /** 冲突来源（任一车为 visual_reroute 则标记 visual_reroute） */
  triggerSource: DispatchTrajectorySource;
  detectedAtUs: number;
}

/** 调度状态机跟踪中的冲突记录 */
export interface ConflictRecord extends PredictedConflict {
  phase: ConflictPhase;
  /** 按键板显式指定的先行车；未指定前恒为 null（绝不自行抢定） */
  priorityRobot: RobotId | null;
  /** 对应让行车；未指定前恒为 null */
  yieldingRobot: RobotId | null;
  priorityAssignedAtUs: number | null;
  priorityAssignedBy: string | null;
  /** 锁定冲突锚点对应的双车轨迹版本号（轨迹改版时刷新锚点，单纯减速时保持锚点防抖） */
  revisionA: number;
  revisionB: number;
  /** 首次满足解除条件的时间戳（用于 clearConfirmMs 迟滞防抖） */
  clearCandidateSinceUs: number | null;
  clearedAtUs: number | null;
}

/** 调度器 → 机器人的纵向运动指令（只控沿原轨速度与停走，绝不自行改道） */
export type RobotMotionDirective =
  | 'proceed'
  | 'decelerating'
  | 'yield_hold'
  | 'resuming'
  | 'estop_locked'
  | 'single_stop_locked';

/** 让行角色标记（供雷达 UI 与机器人日志展示） */
export type RobotYieldRole = 'none' | 'priority' | 'yielding' | 'mutual_wait';

/** 按键板取消吸球并切换任务的下发载荷 */
export interface TaskSwitchDirective {
  cancelTaskId: string;
  targetTaskId: string;
  targetTaskKind: SwitchableTaskKind;
  label?: string;
  stopIntake: true;
  trajectory?: DispatchTrajectory;
}

/** 调度器 → 单台机器人的控制指令 */
export interface RobotDispatchCommand {
  robot: RobotId;
  seq: number;
  issuedAtUs: number;
  directive: RobotMotionDirective;
  /** 纵向速度倍率 [0, 1]；严禁改变原路线几何 */
  speedScale: number;
  /** 导致当前限速/等待的主冲突 ID（无则为 null） */
  conflictId: string | null;
  yieldRole: RobotYieldRole;
  /** 仅在按键板下发取消吸球换任务时携带 */
  taskSwitch?: TaskSwitchDirective;
}

/** 按键板切换目标任务规格 */
export interface SwitchTaskTarget {
  taskId: string;
  taskKind: SwitchableTaskKind;
  label?: string;
  trajectory?: DispatchTrajectory;
}

/** 现场按键板动作（物理 USB/HID 按键板或备用软按键板统一输入契约） */
export type KeypadAction =
  | {
      kind: 'assign_priority';
      priorityRobot: RobotId;
      conflictId?: string;
      issuedAtUs: number;
      operatorId?: string;
    }
  | {
      kind: 'cancel_intake_and_switch_task';
      robot: RobotId;
      targetTask: SwitchTaskTarget;
      issuedAtUs: number;
      operatorId?: string;
    }
  | {
      kind: 'single_stop';
      robot: RobotId;
      /** 与全场急停严格隔离：单机停止作用域恒为 'single' */
      scope?: 'single';
      issuedAtUs: number;
      operatorId?: string;
    }
  | {
      kind: 'clear_single_stop';
      robot: RobotId;
      /** 与全场急停严格隔离：必须显式声明 scope: 'single' */
      scope: 'single';
      /** 禁止无确认解除单机停止：必须显式 confirmed === true */
      confirmed: true;
      issuedAtUs: number;
      operatorId?: string;
    }
  | {
      kind: 'global_estop';
      /** 全场急停作用域恒为 'all'（忽略任何选中单机） */
      scope?: 'all';
      issuedAtUs: number;
      operatorId?: string;
    }
  | {
      kind: 'clear_global_estop';
      /** 严禁二次点击无确认复位急停：必须显式 confirmed === true */
      confirmed: boolean;
      issuedAtUs: number;
      operatorId?: string;
    }
  | {
      kind: 'release_post_estop_hold';
      /** 急停确认复位后，需经显式重新放行指令才解除 post-estop 保持态（严禁由让行自动继续触发） */
      confirmed: boolean;
      robot?: RobotId;
      issuedAtUs: number;
      operatorId?: string;
    };

/** 按键板动作受理结果（确定性、可审计） */
export type KeypadActionResult =
  | { ok: true; actionKind: KeypadAction['kind']; detail: string }
  | { ok: false; actionKind: KeypadAction['kind']; reason: string };

/** 确定性调度审计事件（用于回放、诊断包与状态机断言） */
export type DispatchAuditEvent =
  | {
      tShowUs: number;
      type: 'conflict_predicted';
      conflictId: string;
      robotA: RobotId;
      robotB: RobotId;
      etaMs: number;
      conflictPoint: { xM: number; yM: number };
      triggerSource: DispatchTrajectorySource;
    }
  | {
      tShowUs: number;
      type: 'deceleration_started';
      conflictId: string;
      robots: [RobotId, RobotId];
    }
  | {
      tShowUs: number;
      type: 'yield_hold_reached';
      conflictId: string;
      robots: [RobotId, RobotId];
    }
  | {
      tShowUs: number;
      type: 'priority_assigned';
      conflictId: string;
      priorityRobot: RobotId;
      yieldingRobot: RobotId;
      operatorId: string | null;
    }
  | {
      tShowUs: number;
      type: 'conflict_cleared';
      conflictId: string;
      robotA: RobotId;
      robotB: RobotId;
      reason: 'priority_passed' | 'trajectory_diverged';
    }
  | {
      tShowUs: number;
      type: 'yield_auto_resumed';
      conflictId: string;
      robot: RobotId;
    }
  | {
      tShowUs: number;
      type: 'estop_latched';
      scope: 'global' | 'robot';
      robot: RobotId | null;
      operatorId: string | null;
    }
  | {
      tShowUs: number;
      type: 'estop_cleared';
      operatorId: string | null;
    }
  | {
      tShowUs: number;
      type: 'post_estop_hold_released';
      robot: RobotId | null;
      operatorId: string | null;
    }
  | {
      tShowUs: number;
      type: 'single_stop_set';
      robot: RobotId;
      operatorId: string | null;
    }
  | {
      tShowUs: number;
      type: 'single_stop_cleared';
      robot: RobotId;
      operatorId: string | null;
    }
  | {
      tShowUs: number;
      type: 'vision_reroute_observed';
      robot: RobotId;
      taskId: string;
      revision: number;
      targetBall: VisionTargetBall | null;
    }
  | {
      tShowUs: number;
      type: 'intake_started';
      robot: RobotId;
      taskId: string;
    }
  | {
      tShowUs: number;
      type: 'intake_failed';
      robot: RobotId;
      taskId: string;
      fault: string;
    }
  | {
      tShowUs: number;
      type: 'intake_cancelled_task_switched';
      robot: RobotId;
      cancelledTaskId: string;
      targetTaskId: string;
      targetTaskKind: SwitchableTaskKind;
      operatorId: string | null;
    }
  | {
      tShowUs: number;
      type: 'keypad_action_rejected';
      actionKind: KeypadAction['kind'];
      reason: string;
    };

/** 调度器可调参数（全部带显式物理单位） */
export interface DispatchConfig {
  /** 冲突预测前瞻窗口（秒） */
  lookaheadS: number;
  /** 轨迹采样步长（毫秒） */
  sampleStepMs: number;
  /** 时间容差窗口（毫秒）：两车在此时间差内占同一空间即判潜在冲突；大幅错时交叉不误报 */
  timeBufferMs: number;
  /** 安全包络膨胀总额（米，每车每侧外扩 safetyMarginM / 2） */
  safetyMarginM: number;
  /** 冲突解除迟滞空间余量（米） */
  clearHysteresisM: number;
  /** 冲突解除持续确认时长（毫秒） */
  clearConfirmMs: number;
  /** 冲突区入口前的稳停退距（米） */
  stopBufferM: number;
  /** 开始渐进减速的最大 ETA 提前窗（毫秒） */
  decelLeadMs: number;
  /** 舒适平滑减速度（m/s²） */
  comfortDecelMps2: number;
  /** 近距突发视觉改线时的最大允许减速度（m/s²） */
  maxDecelMps2: number;
  /** 放行或自动续行时的平滑加速度（m/s²） */
  resumeAccelMps2: number;
  /** 判定速度倍率为零的截断阈值 */
  stopSpeedScaleEps: number;
  /** 判定到达停线的距离容差（米） */
  stopDistanceEpsM: number;
  /** 标称速度兜底值（m/s） */
  defaultNominalSpeedMps: number;
  /** 取消吸球后的机构收口过渡时长（毫秒，期间保持静止） */
  intakeTeardownMs: number;
}

export const DEFAULT_DISPATCH_CONFIG: DispatchConfig = {
  lookaheadS: 8.0,
  sampleStepMs: 50,
  timeBufferMs: 350,
  safetyMarginM: 0.3,
  clearHysteresisM: 0.2,
  clearConfirmMs: 150,
  stopBufferM: 0.45,
  decelLeadMs: 3200,
  comfortDecelMps2: 0.8,
  maxDecelMps2: 2.5,
  resumeAccelMps2: 1.0,
  stopSpeedScaleEps: 0.02,
  stopDistanceEpsM: 0.01,
  defaultNominalSpeedMps: 1.5,
  intakeTeardownMs: 100,
};

/** 调度器单步输出的全场确定性快照（雷达 UI / 监看端 / 测试共用） */
export interface DispatchSnapshot {
  tShowUs: number;
  globalEstopLatched: boolean;
  estoppedRobots: RobotId[];
  postEstopHoldRobots: RobotId[];
  singleStoppedRobots: RobotId[];
  /** 当前活跃（未解除）的冲突列表，按 ETA 升序与 ID 升序稳定排列 */
  conflicts: ConflictRecord[];
  /** 最近一步刚刚解除的冲突记录（便于 UI/测试观测解除态） */
  recentlyClearedConflicts: ConflictRecord[];
  /** 按机器人队号索引的下发指令 */
  commands: Record<RobotId, RobotDispatchCommand>;
  /** 按机器人队号索引的当前任务与吸球状态 */
  tasks: Record<RobotId, RobotTaskState>;
  /** 本步（含本步前刚受理的按键板动作）产生的确定性审计事件 */
  events: DispatchAuditEvent[];
}
