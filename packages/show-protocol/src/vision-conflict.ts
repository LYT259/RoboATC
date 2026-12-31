/**
 * 视觉改线轨迹上报与多机冲突 ETA 预警协议类型（§10.26）。
 *
 * 语义边界：
 *  - 正常编排在演前即确定各车路径与错时通过顺序；
 *  - 视觉任务（如 YOLO 识别球后去捡球）会实时改变原定轨迹，机器人端持续上报未来预测轨迹；
 *  - 冲突预测器依据两车当前/改线轨迹与预计到达时间，在两车进入冲突位置前发出预警，
 *    标出冲突双方、预计相遇位置与 ETA 倒计时，供经典航空雷达界面与按键板调度使用。
 */
import type { RobotId } from './index.ts';
import type { StagePoint2D } from './stage-zones.ts';

export const VISION_REROUTE_SCHEMA_VERSION = 1 as const;

/** 触发实时改线的视觉任务类型 */
export const VISION_TASK_KINDS = ['pickup_ball', 'track_prop', 'avoid_obstacle', 'custom'] as const;
export type VisionTaskKind = (typeof VISION_TASK_KINDS)[number];

export function isVisionTaskKind(v: unknown): v is VisionTaskKind {
  return v === 'pickup_ball' || v === 'track_prop' || v === 'avoid_obstacle' || v === 'custom';
}

/** 机器人当前跟随的轨迹来源 */
export const ROUTE_SOURCES = [
  'planned_show',
  'vision_reroute',
  'return_to_plan',
  'perimeter_check',
  'task_switch',
] as const;
export type RouteSource = (typeof ROUTE_SOURCES)[number];

export function isRouteSource(v: unknown): v is RouteSource {
  return (
    v === 'planned_show' ||
    v === 'vision_reroute' ||
    v === 'return_to_plan' ||
    v === 'perimeter_check' ||
    v === 'task_switch'
  );
}

/** 预测轨迹采样点（世界坐标米 / 弧度 / 演出时钟微秒） */
export interface VisionTrajectoryPoint {
  xM: number;
  yM: number;
  headingRad: number;
  /** 预计到达该点的演出时钟微秒 */
  tShowUs: number;
  /** 可选预计线速度（m/s，非负） */
  speedMps?: number;
}

/** 视觉目标观测结果（例如 YOLO 识别到的球/道具） */
export interface VisionTargetObservation {
  targetId: string;
  /** 目标类别标签（如 "ball" / "note" / "coral"） */
  label: string;
  /** 检测来源（如 "yolo" / "photonvision"） */
  detector: string;
  /** 检测置信度 [0, 1] */
  confidence: number;
  xM: number;
  yM: number;
  observedAtShowUs: number;
}

/** 机器人 → 演控/冲突预测器：视觉任务动态改线轨迹上报 */
export interface VisionRerouteTrajectory {
  schemaVersion: typeof VISION_REROUTE_SCHEMA_VERSION;
  /** 本次改线轨迹唯一标识 */
  routeId: string;
  robot: RobotId;
  /** 单调非负递增版本号，用于幂等更新与冲突重评估 */
  revision: number;
  /** 关联任务 ID */
  taskId: string;
  taskKind: VisionTaskKind;
  source: RouteSource;
  /** 是否已偏离原定编排路线 */
  deviatesFromPlan: boolean;
  /** 发布时刻（演出时钟微秒） */
  publishedAtShowUs: number;
  /** 有效期截止时刻（演出时钟微秒，必须 >= publishedAtShowUs；过期按不可信处理） */
  validUntilShowUs: number;
  /** 可选正在追踪的视觉目标 */
  target?: VisionTargetObservation;
  /** 未来预测轨迹点（时间单调不减，至少 1 点） */
  points: VisionTrajectoryPoint[];
  /** 预计汇回原定编排路线的演出时钟微秒（未知为 null） */
  rejoinShowUs: number | null;
}

/** 冲突预警严重度 */
export const CONFLICT_SEVERITIES = ['advisory', 'warning', 'critical'] as const;
export type ConflictSeverity = (typeof CONFLICT_SEVERITIES)[number];

export function isConflictSeverity(v: unknown): v is ConflictSeverity {
  return v === 'advisory' || v === 'warning' || v === 'critical';
}

/** 冲突成因分类 */
export const CONFLICT_KINDS = [
  'vision_vs_planned',
  'vision_vs_vision',
  'planned_deviation',
  'zone_boundary',
] as const;
export type ConflictKind = (typeof CONFLICT_KINDS)[number];

export function isConflictKind(v: unknown): v is ConflictKind {
  return (
    v === 'vision_vs_planned' ||
    v === 'vision_vs_vision' ||
    v === 'planned_deviation' ||
    v === 'zone_boundary'
  );
}

/** 单台参与冲突机器人的 ETA 与停让位置预测 */
export interface ConflictRobotEta {
  robot: RobotId;
  routeSource: RouteSource;
  /** 若走视觉改线则填对应 routeId，原定编排路线为 null */
  routeId: string | null;
  /** 预计进入冲突区域的演出时钟微秒 */
  etaEnterShowUs: number;
  /** 预计完全驶离冲突区域的演出时钟微秒（用于判定前车通过、冲突解除） */
  etaExitShowUs: number;
  /** 距进入冲突区域的倒计时（秒，>= 0） */
  etaEnterS: number;
  /** 沿路线距冲突区入口的剩余距离（米，>= 0） */
  distanceToConflictM: number;
  /** 可选：建议无输入双停或让行时停稳在冲突点前的世界坐标位置 */
  holdPoint?: StagePoint2D;
}

/** 冲突预测器 → 航空雷达界面 / 调度状态机 / 局域网监看端：冲突与 ETA 预警 */
export interface ConflictPrediction {
  /** 稳定冲突事件 ID（便于按键板指定先行车引用） */
  conflictId: string;
  kind: ConflictKind;
  severity: ConflictSeverity;
  /** 参与冲突的两台不同机器人（建议按队号升序规范化） */
  robots: [RobotId, RobotId];
  /** 两台参与机器人的到达/驶离明细（与 robots 对应） */
  participants: [ConflictRobotEta, ConflictRobotEta];
  /** 预计相遇中心点（世界坐标米，雷达图高亮标注） */
  conflictPoint: StagePoint2D;
  /** 冲突包围半径（米，> 0） */
  conflictRadiusM: number;
  /** 预计最小间距（米，>= 0） */
  predictedMinSeparationM: number;
  /** 最早进入冲突区的演出时钟微秒 */
  earliestEtaShowUs: number;
  /** 最早冲突倒计时（秒，>= 0，雷达倒计时展示） */
  etaS: number;
  /** 两车到达冲突点的时间差绝对值（秒，>= 0） */
  timeDeltaS: number;
  /** 预测生成时间（毫秒） */
  predictedAtMs: number;
  /** 是否需要现场人员通过按键板指定先行车 */
  requiresPriorityDecision: boolean;
}

/** 冲突预测全量快照 */
export interface ConflictPredictionSnapshot {
  tShowUs: number;
  computedAtMs: number;
  /** 当前有效的视觉改线轨迹 */
  visionRoutes: VisionRerouteTrajectory[];
  /** 当前活跃冲突预警列表（按 etaS 升序） */
  conflicts: ConflictPrediction[];
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function isPositiveRobotId(v: unknown): v is RobotId {
  return typeof v === 'number' && Number.isInteger(v) && v > 0;
}

/** 按队号升序规范化冲突双方（两车相同或非正整数时抛错） */
export function normalizeConflictRobotPair(a: RobotId, b: RobotId): [RobotId, RobotId] {
  if (!isPositiveRobotId(a) || !isPositiveRobotId(b)) {
    throw new Error(`冲突队号必须为正整数：a=${a}, b=${b}`);
  }
  if (a === b) {
    throw new Error(`冲突双方不能为同一台机器人：${a}`);
  }
  return a < b ? [a, b] : [b, a];
}

/** 生成规范化冲突对标识（如 "conflict:9001-9002"） */
export function formatConflictPairId(a: RobotId, b: RobotId): string {
  const [lo, hi] = normalizeConflictRobotPair(a, b);
  return `conflict:${lo}-${hi}`;
}

/** 校验视觉改线轨迹报文（外部输入容错边界；空数组 = 合法） */
export function validateVisionRerouteTrajectory(raw: unknown): string[] {
  const errors: string[] = [];
  if (!isRecord(raw)) {
    return ['VisionRerouteTrajectory 必须是对象'];
  }
  if (raw.schemaVersion !== VISION_REROUTE_SCHEMA_VERSION) {
    errors.push(`schemaVersion 必须为 ${VISION_REROUTE_SCHEMA_VERSION}`);
  }
  if (typeof raw.routeId !== 'string' || raw.routeId.trim().length === 0) {
    errors.push('routeId 不能为空');
  }
  if (!isPositiveRobotId(raw.robot)) {
    errors.push('robot 必须是正整数队号');
  }
  if (typeof raw.revision !== 'number' || !Number.isInteger(raw.revision) || raw.revision < 0) {
    errors.push('revision 必须是非负整数');
  }
  if (typeof raw.taskId !== 'string' || raw.taskId.trim().length === 0) {
    errors.push('taskId 不能为空');
  }
  if (!isVisionTaskKind(raw.taskKind)) {
    errors.push('taskKind 非法');
  }
  if (!isRouteSource(raw.source)) {
    errors.push('source 非法');
  }
  if (typeof raw.deviatesFromPlan !== 'boolean') {
    errors.push('deviatesFromPlan 必须是布尔值');
  }
  if (!isFiniteNumber(raw.publishedAtShowUs) || raw.publishedAtShowUs < 0) {
    errors.push('publishedAtShowUs 必须是非负有限数');
  }
  if (!isFiniteNumber(raw.validUntilShowUs) || raw.validUntilShowUs < 0) {
    errors.push('validUntilShowUs 必须是非负有限数');
  } else if (isFiniteNumber(raw.publishedAtShowUs) && raw.validUntilShowUs < raw.publishedAtShowUs) {
    errors.push('validUntilShowUs 不能早于 publishedAtShowUs');
  }
  if (raw.rejoinShowUs !== null && (!isFiniteNumber(raw.rejoinShowUs) || raw.rejoinShowUs < 0)) {
    errors.push('rejoinShowUs 必须是非负有限数或 null');
  }

  if (raw.target !== undefined) {
    if (!isRecord(raw.target)) {
      errors.push('target 必须是对象');
    } else {
      const t = raw.target;
      if (typeof t.targetId !== 'string' || t.targetId.trim().length === 0) {
        errors.push('target.targetId 不能为空');
      }
      if (typeof t.label !== 'string' || t.label.trim().length === 0) {
        errors.push('target.label 不能为空');
      }
      if (typeof t.detector !== 'string' || t.detector.trim().length === 0) {
        errors.push('target.detector 不能为空');
      }
      if (!isFiniteNumber(t.confidence) || t.confidence < 0 || t.confidence > 1) {
        errors.push('target.confidence 必须在 [0, 1]');
      }
      if (!isFiniteNumber(t.xM) || !isFiniteNumber(t.yM)) {
        errors.push('target 坐标 xM/yM 必须是有限数');
      }
      if (!isFiniteNumber(t.observedAtShowUs) || t.observedAtShowUs < 0) {
        errors.push('target.observedAtShowUs 必须是非负有限数');
      }
    }
  }

  if (!Array.isArray(raw.points) || raw.points.length === 0) {
    errors.push('points 必须是非空数组');
  } else {
    let prevT = -Infinity;
    for (let i = 0; i < raw.points.length; i++) {
      const pt = raw.points[i];
      if (!isRecord(pt)) {
        errors.push(`points[${i}] 必须是对象`);
        continue;
      }
      if (
        !isFiniteNumber(pt.xM) ||
        !isFiniteNumber(pt.yM) ||
        !isFiniteNumber(pt.headingRad) ||
        !isFiniteNumber(pt.tShowUs)
      ) {
        errors.push(`points[${i}] 含非法或非有限坐标/时间`);
        continue;
      }
      if (pt.tShowUs < prevT) {
        errors.push(`points[${i}].tShowUs 出现时间倒流`);
      }
      prevT = pt.tShowUs;
      if (pt.speedMps !== undefined && (!isFiniteNumber(pt.speedMps) || pt.speedMps < 0)) {
        errors.push(`points[${i}].speedMps 必须为非负有限数`);
      }
    }
  }

  return errors;
}

/** 校验冲突预测与 ETA 预警报文（空数组 = 合法） */
export function validateConflictPrediction(raw: unknown): string[] {
  const errors: string[] = [];
  if (!isRecord(raw)) {
    return ['ConflictPrediction 必须是对象'];
  }
  if (typeof raw.conflictId !== 'string' || raw.conflictId.trim().length === 0) {
    errors.push('conflictId 不能为空');
  }
  if (!isConflictKind(raw.kind)) {
    errors.push('kind 非法');
  }
  if (!isConflictSeverity(raw.severity)) {
    errors.push('severity 非法');
  }
  let pair: [RobotId, RobotId] | null = null;
  if (!Array.isArray(raw.robots) || raw.robots.length !== 2) {
    errors.push('robots 必须是长度为 2 的队号元组');
  } else {
    const [a, b] = raw.robots;
    if (!isPositiveRobotId(a) || !isPositiveRobotId(b)) {
      errors.push('robots 元素必须是正整数队号');
    } else if (a === b) {
      errors.push('robots 不能包含相同队号');
    } else {
      pair = [a, b];
    }
  }

  if (!Array.isArray(raw.participants) || raw.participants.length !== 2) {
    errors.push('participants 必须是长度为 2 的元组');
  } else {
    const seen = new Set<number>();
    for (let i = 0; i < 2; i++) {
      const p = raw.participants[i];
      if (!isRecord(p)) {
        errors.push(`participants[${i}] 必须是对象`);
        continue;
      }
      if (!isPositiveRobotId(p.robot)) {
        errors.push(`participants[${i}].robot 非法`);
      } else {
        seen.add(p.robot);
      }
      if (!isRouteSource(p.routeSource)) {
        errors.push(`participants[${i}].routeSource 非法`);
      }
      if (p.routeId !== null && (typeof p.routeId !== 'string' || p.routeId.trim().length === 0)) {
        errors.push(`participants[${i}].routeId 必须为非空字符串或 null`);
      }
      if (!isFiniteNumber(p.etaEnterShowUs) || p.etaEnterShowUs < 0) {
        errors.push(`participants[${i}].etaEnterShowUs 非法`);
      }
      if (!isFiniteNumber(p.etaExitShowUs) || p.etaExitShowUs < 0) {
        errors.push(`participants[${i}].etaExitShowUs 非法`);
      } else if (isFiniteNumber(p.etaEnterShowUs) && p.etaExitShowUs < p.etaEnterShowUs) {
        errors.push(`participants[${i}].etaExitShowUs 不能早于 etaEnterShowUs`);
      }
      if (!isFiniteNumber(p.etaEnterS) || p.etaEnterS < 0) {
        errors.push(`participants[${i}].etaEnterS 必须是非负有限数`);
      }
      if (!isFiniteNumber(p.distanceToConflictM) || p.distanceToConflictM < 0) {
        errors.push(`participants[${i}].distanceToConflictM 必须是非负有限数`);
      }
      if (p.holdPoint !== undefined) {
        if (!isRecord(p.holdPoint) || !isFiniteNumber(p.holdPoint.xM) || !isFiniteNumber(p.holdPoint.yM)) {
          errors.push(`participants[${i}].holdPoint 坐标非法`);
        }
      }
    }
    if (pair && (!seen.has(pair[0]) || !seen.has(pair[1]))) {
      errors.push('participants 中的队号必须与 robots 一一对应');
    }
  }

  if (!isRecord(raw.conflictPoint) || !isFiniteNumber(raw.conflictPoint.xM) || !isFiniteNumber(raw.conflictPoint.yM)) {
    errors.push('conflictPoint 必须含有限数值 xM/yM');
  }
  if (!isFiniteNumber(raw.conflictRadiusM) || raw.conflictRadiusM <= 0) {
    errors.push('conflictRadiusM 必须为正有限数');
  }
  if (!isFiniteNumber(raw.predictedMinSeparationM) || raw.predictedMinSeparationM < 0) {
    errors.push('predictedMinSeparationM 必须为非负有限数');
  }
  if (!isFiniteNumber(raw.earliestEtaShowUs) || raw.earliestEtaShowUs < 0) {
    errors.push('earliestEtaShowUs 必须为非负有限数');
  }
  if (!isFiniteNumber(raw.etaS) || raw.etaS < 0) {
    errors.push('etaS 必须为非负有限数');
  }
  if (!isFiniteNumber(raw.timeDeltaS) || raw.timeDeltaS < 0) {
    errors.push('timeDeltaS 必须为非负有限数');
  }
  if (!isFiniteNumber(raw.predictedAtMs) || raw.predictedAtMs < 0) {
    errors.push('predictedAtMs 必须为非负有限数');
  }
  if (typeof raw.requiresPriorityDecision !== 'boolean') {
    errors.push('requiresPriorityDecision 必须是布尔值');
  }

  return errors;
}
