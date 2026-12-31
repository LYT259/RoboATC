/**
 * §10.26 调度几何与轨迹插值纯数学库（零外部依赖，浏览器与 Node 通用）。
 *
 * 几何与数值约定：
 *  - 所有碰撞包络走显式 OBB-SAT 四分离轴数学 + 外接圆快速剔除，不做目测近似；
 *  - 所有弧长、速度、时间变换显式标定单位（米 / 弧度 / 微秒 / m/s）。
 */
import {
  DEFAULT_DISPATCH_FOOTPRINT,
  type DispatchFootprint,
  type DispatchTrajectory,
  type DispatchTrajectoryPoint,
} from './types.ts';

/** 面向 SAT 的二维有向包围盒（中心 + 半长 + 半宽 + 航向弧度） */
export interface DispatchOBB {
  cx: number;
  cy: number;
  halfL: number;
  halfW: number;
  angleRad: number;
}

/** 采样后的二维位姿 */
export interface SampledPose {
  xM: number;
  yM: number;
  headingRad: number;
}

/** 机器人底盘含安全膨胀的外接圆半径（米） */
export function inflatedCircumradiusM(
  footprint: DispatchFootprint = DEFAULT_DISPATCH_FOOTPRINT,
  marginM = 0,
): number {
  const halfL = footprint.lengthM / 2 + marginM / 2;
  const halfW = footprint.widthM / 2 + marginM / 2;
  return Math.hypot(halfL, halfW);
}

/** 位姿 + 底盘尺寸 + 安全膨胀 → OBB（每侧膨胀 marginM / 2，两车合计净空 marginM） */
export function poseToInflatedOBB(
  pose: SampledPose,
  footprint: DispatchFootprint = DEFAULT_DISPATCH_FOOTPRINT,
  marginM = 0,
): DispatchOBB {
  const pad = Math.max(0, marginM) / 2;
  return {
    cx: pose.xM,
    cy: pose.yM,
    halfL: footprint.lengthM / 2 + pad,
    halfW: footprint.widthM / 2 + pad,
    angleRad: pose.headingRad,
  };
}

/**
 * 两个有向包围盒的精确 SAT（分离轴定理）相交测试。
 * 包含外接圆快速剔除，在完全分离时 O(1) 返回 false，否则检验 4 条边法向轴。
 */
export function obbIntersects(a: DispatchOBB, b: DispatchOBB): boolean {
  const ra = Math.hypot(a.halfL, a.halfW);
  const rb = Math.hypot(b.halfL, b.halfW);
  const dx = b.cx - a.cx;
  const dy = b.cy - a.cy;
  if (dx * dx + dy * dy > (ra + rb) * (ra + rb)) return false;

  const cosA = Math.cos(a.angleRad);
  const sinA = Math.sin(a.angleRad);
  const cosB = Math.cos(b.angleRad);
  const sinB = Math.sin(b.angleRad);

  const axes: ReadonlyArray<readonly [number, number]> = [
    [cosA, sinA],
    [-sinA, cosA],
    [cosB, sinB],
    [-sinB, cosB],
  ];

  // 对任意轴 u，中心距投影 > 两盒在 u 上的半投影之和即存在分离轴（解析公式，零顶点分配）
  for (let i = 0; i < axes.length; i++) {
    const axis = axes[i]!;
    const ux = axis[0];
    const uy = axis[1];
    const centerProj = Math.abs(dx * ux + dy * uy);
    const projA =
      a.halfL * Math.abs(cosA * ux + sinA * uy) +
      a.halfW * Math.abs(-sinA * ux + cosA * uy);
    const projB =
      b.halfL * Math.abs(cosB * ux + sinB * uy) +
      b.halfW * Math.abs(-sinB * ux + cosB * uy);
    if (centerProj > projA + projB) return false;
  }
  return true;
}

/** 两机器人位姿在给定总安全净空 marginM 下是否进入冲突包络 */
export function posesConflictOBB(
  poseA: SampledPose,
  footprintA: DispatchFootprint | undefined,
  poseB: SampledPose,
  footprintB: DispatchFootprint | undefined,
  marginM: number,
): boolean {
  return obbIntersects(
    poseToInflatedOBB(poseA, footprintA ?? DEFAULT_DISPATCH_FOOTPRINT, marginM),
    poseToInflatedOBB(poseB, footprintB ?? DEFAULT_DISPATCH_FOOTPRINT, marginM),
  );
}

/** 角度归一化到 (-π, π] */
export function normalizeAngleRad(rad: number): number {
  let a = rad;
  while (a > Math.PI) a -= 2 * Math.PI;
  while (a <= -Math.PI) a += 2 * Math.PI;
  return a;
}

/**
 * 轨迹在指定有效进度时刻 tShowUs 的位姿（分段线性位置插值，首尾外钳位静止）。
 * 与 field-model/poseOnPathAt 同语义：单点或早于首点返回首点，晚于末点返回末点。
 */
export function sampleTrajectoryAt(
  trajectory: DispatchTrajectory,
  tShowUs: number,
): SampledPose | null {
  const pts = trajectory.points;
  if (pts.length === 0) return null;
  const first = pts[0]!;
  if (pts.length === 1 || tShowUs <= first.tShowUs) {
    return { xM: first.xM, yM: first.yM, headingRad: first.headingRad };
  }
  const last = pts[pts.length - 1]!;
  if (tShowUs >= last.tShowUs) {
    return { xM: last.xM, yM: last.yM, headingRad: last.headingRad };
  }
  // 二分查找所在区间 [lo, lo + 1]
  let lo = 0;
  let hi = pts.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (pts[mid]!.tShowUs <= tShowUs) lo = mid;
    else hi = mid;
  }
  const a = pts[lo]!;
  const b = pts[lo + 1]!;
  const spanUs = b.tShowUs - a.tShowUs;
  const f = spanUs > 0 ? (tShowUs - a.tShowUs) / spanUs : 1;
  const dx = b.xM - a.xM;
  const dy = b.yM - a.yM;
  const headingRad = Math.hypot(dx, dy) > 1e-9 ? Math.atan2(dy, dx) : a.headingRad;
  return {
    xM: a.xM + dx * f,
    yM: a.yM + dy * f,
    headingRad,
  };
}

/**
 * 计算轨迹在进度区间 [fromUs, toUs] 内的精确折线弧长（米）。
 * 若 toUs <= fromUs 返回 0。
 */
export function trajectoryArcLengthM(
  trajectory: DispatchTrajectory,
  fromUs: number,
  toUs: number,
): number {
  const pts = trajectory.points;
  if (pts.length < 2 || toUs <= fromUs) return 0;
  const startUs = Math.max(fromUs, pts[0]!.tShowUs);
  const endUs = Math.min(toUs, pts[pts.length - 1]!.tShowUs);
  if (endUs <= startUs) return 0;

  let total = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]!;
    const b = pts[i]!;
    if (b.tShowUs <= startUs) continue;
    if (a.tShowUs >= endUs) break;
    const segSpan = b.tShowUs - a.tShowUs;
    if (segSpan <= 0) continue;
    const segStart = Math.max(a.tShowUs, startUs);
    const segEnd = Math.min(b.tShowUs, endUs);
    if (segEnd <= segStart) continue;
    const segLen = Math.hypot(b.xM - a.xM, b.yM - a.yM);
    total += segLen * ((segEnd - segStart) / segSpan);
  }
  return total;
}

/**
 * 轨迹在 tShowUs 处的分段规划线速度（m/s）。
 * 超出轨迹首尾或静止段返回 0。
 */
export function trajectorySpeedAtMps(
  trajectory: DispatchTrajectory,
  tShowUs: number,
): number {
  const pts = trajectory.points;
  if (pts.length < 2) return 0;
  if (tShowUs < pts[0]!.tShowUs || tShowUs >= pts[pts.length - 1]!.tShowUs) return 0;
  let lo = 0;
  let hi = pts.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (pts[mid]!.tShowUs <= tShowUs) lo = mid;
    else hi = mid;
  }
  const a = pts[lo]!;
  const b = pts[lo + 1]!;
  const dtS = (b.tShowUs - a.tShowUs) / 1e6;
  if (dtS <= 1e-9) return 0;
  return Math.hypot(b.xM - a.xM, b.yM - a.yM) / dtS;
}

/** 构造直线匀速轨迹（测试与视觉改线/任务切换辅助；显式按速度计算时间戳） */
export function buildLinearTrajectory(params: {
  robot: number;
  source: DispatchTrajectory['source'];
  revision: number;
  startAtUs: number;
  from: { xM: number; yM: number };
  to: { xM: number; yM: number };
  speedMps: number;
  taskId?: string;
  footprint?: DispatchFootprint;
  steps?: number;
}): DispatchTrajectory {
  const speed = Math.max(0.05, params.speedMps);
  const dx = params.to.xM - params.from.xM;
  const dy = params.to.yM - params.from.yM;
  const distM = Math.hypot(dx, dy);
  const headingRad = distM > 1e-9 ? Math.atan2(dy, dx) : 0;
  const durationUs = Math.max(100_000, Math.round((distM / speed) * 1e6));
  const steps = Math.max(1, params.steps ?? Math.max(2, Math.ceil(distM / 0.25)));
  const points: DispatchTrajectoryPoint[] = [];
  for (let i = 0; i <= steps; i++) {
    const frac = i / steps;
    points.push({
      xM: params.from.xM + dx * frac,
      yM: params.from.yM + dy * frac,
      headingRad,
      tShowUs: Math.round(params.startAtUs + durationUs * frac),
    });
  }
  return {
    robot: params.robot,
    source: params.source,
    revision: params.revision,
    updatedAtUs: params.startAtUs,
    ...(params.taskId !== undefined ? { taskId: params.taskId } : {}),
    points,
    ...(params.footprint !== undefined ? { footprint: params.footprint } : {}),
    maxSpeedMps: speed,
  };
}
