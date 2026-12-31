/**
 * stageZones —— 舞台四区数据模型、多边形合法性校验、越界与限速判定（§10.26 / §10.24）。
 *
 * 四区语义（坐标系与 show-protocol / field-model 一致：+x 向右、+y 向观众方向、原点舞台中心、米/弧度）：
 *  - performance（表演区）：舞台主要演出空间，正常表演允许全速，开演前巡边仍须低速；
 *  - interaction（互动区）：靠近观众区域，始终限速慢行；
 *  - safety（最外圈安全区）：供工作人员站立，机器人全程绝对禁入（含巡边与进退场）；
 *  - entry-exit（后台进退场区，上台口/下台口）：与安全区分开划定，机器人起终位置，正常表演时不进入。
 *
 * 安全与兼容原则：
 *  1. 失效关闭（fail-closed）：非有限坐标、越出舞台、碰触安全区、落入未划定空白区一律判禁行（限速 0）；
 *  2. 全车身 OBB 判定：不止检查中心点，旋转后保险杠任一角探入安全区或超界即判违例，跨区取最严限速；
 *  3. 现场速度参数可配置：默认互动区/进退场区/巡边速度仅作建议初值（§0.2），须在实车确认并允许按场覆盖；
 *  4. 兼容旧 show 文件：未提供 stageZones 时退回旧矩形舞台边界（legacyFallback），不崩溃也不破坏旧数据。
 */
import {
  LADDER_SCALE,
  STAGE_OPERATION_MODES,
  STAGE_ZONE_KINDS,
  STAGE_ZONE_SCHEMA_VERSION,
  createStageZoneRules,
  isStageOperationMode,
  isStageZoneKind,
  normalizeStageZoneKind,
  validateStageZoneConfig,
  type LadderLevel,
  type PoseSample,
  type RobotId,
  type StageOperationMode,
  type StagePoint2D,
  type StagePolygon2D,
  type StageZoneConfig,
  type StageZoneEntryPolicy,
  type StageZoneKind,
  type StageZonePolygon,
  type StageZoneRule,
  type StageZoneSpeedPolicy,
  type StageZoneViolationAction,
} from '@roboatc/show-protocol';
import type { RobotFootprint, RobotShowPath, Show, StageConfig } from './index.ts';
import { DEFAULT_FOOTPRINT, DEFAULT_STAGE, poseToOBB } from './index.ts';

export {
  STAGE_OPERATION_MODES,
  STAGE_ZONE_KINDS,
  STAGE_ZONE_SCHEMA_VERSION,
  createStageZoneRules,
  isStageOperationMode,
  isStageZoneKind,
  normalizeStageZoneKind,
  validateStageZoneConfig,
};

export type {
  StageOperationMode,
  StagePoint2D,
  StagePolygon2D,
  StageZoneConfig,
  StageZoneEntryPolicy,
  StageZoneKind,
  StageZonePolygon,
  StageZoneRule,
  StageZoneSpeedPolicy,
  StageZoneViolationAction,
};

/** 二维世界坐标点别名（直接复用 show-protocol StagePoint2D，零异构定义） */
export type Point2D = StagePoint2D;

/** 闭合简单多边形顶点序列别名（直接复用 show-protocol StagePolygon2D） */
export type Polygon2D = StagePolygon2D;

/** 机器人二维位姿（直接兼容 show-protocol PoseSample 与 field-model Waypoint） */
export type RobotPose2D = Pick<PoseSample, 'xM' | 'yM' | 'headingRad'>;

/** §0.2 暂定互动区建议默认限速（m/s，待基地实车体感确认，可按场覆盖） */
export const DEFAULT_INTERACTION_MAX_SPEED_MPS = 0.8;
/** 暂定后台进退场区建议默认限速（m/s，待基地实车体感确认，可按场覆盖） */
export const DEFAULT_ENTRY_EXIT_MAX_SPEED_MPS = 0.6;
/** §0.2 / §10.24 暂定开演前低速巡边默认上限（m/s，与 showFile.PERIMETER_MAX_SPEED_MPS 一致） */
export const DEFAULT_PERIMETER_SPEED_MPS = 0.5;
/** 巡边路径中心相对安全区内边界（扣除外接圆半径后）的默认额外安全裕度（米） */
export const DEFAULT_PERIMETER_CLEARANCE_M = 0.15;
/** 默认标准四区布局参数（仅用于缺省生成，现场须按实测舞台录入） */
export const DEFAULT_SAFETY_RING_WIDTH_M = 0.8;
export const DEFAULT_INTERACTION_DEPTH_M = 1.6;
export const DEFAULT_ENTRY_EXIT_WIDTH_M = 4.4;
export const DEFAULT_ENTRY_EXIT_DEPTH_M = 1.4;

export type StageZoneValidationCode =
  | 'INVALID_CONFIG_SCHEMA'
  | 'EMPTY_ZONES'
  | 'INVALID_CONFIG_SPEED'
  | 'EMPTY_ZONE_ID'
  | 'DUPLICATE_ZONE_ID'
  | 'INVALID_ZONE_KIND'
  | 'POLYGON_TOO_FEW_VERTICES'
  | 'NON_FINITE_COORDINATE'
  | 'DEGENERATE_EDGE'
  | 'DUPLICATE_VERTEX'
  | 'SELF_INTERSECTING_POLYGON'
  | 'ZERO_AREA_POLYGON'
  | 'HOLE_OUTSIDE_POLYGON'
  | 'HOLE_INTERSECTS_OUTER'
  | 'HOLES_OVERLAP'
  | 'HOLE_NESTED_IN_HOLE'
  | 'ZONE_OUTSIDE_STAGE'
  | 'INVALID_SPEED_LIMIT'
  | 'SAFETY_ZONE_NONZERO_SPEED'
  | 'INVALID_INTERACTION_SPEED_LIMIT'
  | 'SAFETY_RULE_OVERRIDE_FORBIDDEN'
  | 'MISSING_SAFETY_ZONE'
  | 'MISSING_PERFORMANCE_ZONE'
  | 'MISSING_INTERACTION_ZONE'
  | 'MISSING_ENTRY_EXIT_ZONE'
  | 'SAFETY_ENTRY_EXIT_OVERLAP'
  | 'SAFETY_TRAVERSABLE_OVERLAP'
  | 'ZONE_OVERLAP';

export interface StageZoneValidationIssue {
  code: StageZoneValidationCode;
  message: string;
  zoneId?: string;
  otherZoneId?: string;
  zoneKind?: StageZoneKind;
}

export type StageZoneViolationKind =
  | 'INVALID_POSE'
  | 'OUT_OF_STAGE'
  | 'SAFETY_ZONE_INTRUSION'
  | 'ENTRY_EXIT_IN_SHOW'
  | 'OUT_OF_ALLOWED_ZONES'
  | 'SPEED_LIMIT_EXCEEDED'
  | 'NON_MONOTONIC_TIME';

export interface StageZoneViolation {
  kind: StageZoneViolationKind;
  message: string;
  zoneId?: string;
}

export interface EvaluatePoseOptions {
  stage?: StageConfig;
  footprint?: RobotFootprint;
  mode?: StageOperationMode;
  robotMaxSpeedMps?: number;
  ladderLevel?: LadderLevel;
  /** 车身距安全区边界的额外最小净距要求（米，默认 0：不得触碰或侵入） */
  safetyMarginM?: number;
}

export interface PoseZoneEvaluation {
  allowed: boolean;
  inBounds: boolean;
  violatesSafety: boolean;
  violations: StageZoneViolation[];
  centerZone: StageZonePolygon | null;
  occupiedZones: StageZonePolygon[];
  occupiedKinds: StageZoneKind[];
  /** 车身 OBB 到最近安全区的欧氏距离（米；触碰/侵入为 0；旧文件降级无安全区为 Infinity） */
  minSafetyClearanceM: number;
  /** 分区与模式给出的限速上限（m/s；禁行为 0；表演区全速为 null） */
  zoneMaxSpeedMps: number | null;
  /** 安全阶梯倍率（未传 ladderLevel 时为 1.0） */
  ladderScale: number;
  /** 叠加机器人上限与安全阶梯后的有效速度上限（m/s；禁行为 0；未限速且未传机器人上限为 null） */
  effectiveMaxSpeedMps: number | null;
  speedLimited: boolean;
  /** true 表示输入缺少 stageZones，已按旧矩形舞台边界降级判定 */
  usedLegacyFallback: boolean;
}

export interface EvaluatePathOptions extends EvaluatePoseOptions {
  /** 路径段空间采样步长（米，默认 0.05） */
  sampleStepM?: number;
  /** 航点转向处是否扫描中间航向角以防转角甩尾越界（默认 true） */
  checkCornerRotation?: boolean;
  /** 航向扫描步角（弧度，默认 π/18 ≈ 10°） */
  cornerRotationStepRad?: number;
  /** 是否允许首尾接送段途经进退场区（例如从后台上台口出发/退回；默认 false） */
  allowEntryExitTransit?: boolean;
}

export interface PathZoneViolation extends StageZoneViolation {
  robot: RobotId;
  tShowUs: number;
  xM: number;
  yM: number;
  headingRad: number;
  safetyClearanceM: number;
  actualSpeedMps?: number;
  maxSpeedMps?: number;
}

export interface PathZoneEvaluation {
  robot: RobotId;
  ok: boolean;
  violations: PathZoneViolation[];
  minSafetyClearanceM: number;
  maxObservedSpeedMps: number;
  enteredZones: StageZoneKind[];
  usedLegacyFallback: boolean;
}

export interface ShowZoneEvaluation {
  showId: string;
  ok: boolean;
  robots: PathZoneEvaluation[];
  violations: PathZoneViolation[];
  minSafetyClearanceM: number;
  usedLegacyFallback: boolean;
}

export interface DefaultStageZonesOptions {
  fieldMapId?: string;
  safetyRingWidthM?: number;
  interactionDepthM?: number;
  entryExitWidthM?: number;
  entryExitDepthM?: number;
  interactionMaxSpeedMps?: number;
  entryExitMaxSpeedMps?: number | null;
  perimeterMaxSpeedMps?: number;
  perimeterClearanceM?: number;
  /** true = 封闭环形安全区（带内洞）+ 后台内侧进退场区；false（默认）= C 形最外圈安全区 + 后台开口进退场区 */
  closedSafetyRing?: boolean;
  /** 现场速度参数是否已完成实车体感确认（对齐 show-protocol speedPolicy.confirmedOnRobot，默认 false） */
  confirmedOnRobot?: boolean;
}

const EPS = 1e-9;
const AREA_EPS = 1e-6;
const DIST_EPS = 1e-7;
const SNAP_EPS = 1e-6;

/* ============================================================
 * 基础二维几何原语（显式数学、零近似）
 * ============================================================ */

/** 机器人底盘外接圆半径（米）：任意航向旋转的保守包络 */
export function robotCircumradiusM(footprint: RobotFootprint = DEFAULT_FOOTPRINT): number {
  if (!(footprint.lengthM > 0 && Number.isFinite(footprint.lengthM) && footprint.widthM > 0 && Number.isFinite(footprint.widthM))) {
    throw new Error(`机器人底盘尺寸非法：lengthM=${footprint.lengthM}, widthM=${footprint.widthM}`);
  }
  return Math.hypot(footprint.lengthM, footprint.widthM) / 2;
}

function cross(o: Point2D, a: Point2D, b: Point2D): number {
  return (a.xM - o.xM) * (b.yM - o.yM) - (a.yM - o.yM) * (b.xM - o.xM);
}

function distPt(a: Point2D, b: Point2D): number {
  return Math.hypot(a.xM - b.xM, a.yM - b.yM);
}

/** 多边形有向面积（CCW > 0，CW < 0） */
export function polygonSignedArea(poly: Polygon2D): number {
  let sum = 0;
  const n = poly.length;
  for (let i = 0; i < n; i++) {
    const a = poly[i]!;
    const b = poly[(i + 1) % n]!;
    sum += a.xM * b.yM - b.xM * a.yM;
  }
  return sum / 2;
}

/** 统一多边形绕向（不修改输入数组） */
export function ensureOrientation(poly: Polygon2D, orientation: 'ccw' | 'cw'): Point2D[] {
  const area = polygonSignedArea(poly);
  const copy = poly.map((p) => ({ xM: p.xM, yM: p.yM }));
  if ((orientation === 'ccw' && area < 0) || (orientation === 'cw' && area > 0)) {
    copy.reverse();
  }
  return copy;
}

/** 点到线段的最短欧氏距离 */
export function pointToSegmentDist(p: Point2D, a: Point2D, b: Point2D): number {
  const dx = b.xM - a.xM;
  const dy = b.yM - a.yM;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= EPS * EPS) return distPt(p, a);
  const t = Math.max(0, Math.min(1, ((p.xM - a.xM) * dx + (p.yM - a.yM) * dy) / lenSq));
  return Math.hypot(p.xM - (a.xM + t * dx), p.yM - (a.yM + t * dy));
}

function pointOnSegment(p: Point2D, a: Point2D, b: Point2D, eps = DIST_EPS): boolean {
  return pointToSegmentDist(p, a, b) <= eps;
}

/** 两线段严格相交（内部交于一点，不含仅端点接触或共线重叠） */
export function segmentsProperlyIntersect(a: Point2D, b: Point2D, c: Point2D, d: Point2D): boolean {
  const d1 = cross(a, b, c);
  const d2 = cross(a, b, d);
  const d3 = cross(c, d, a);
  const d4 = cross(c, d, b);
  const scaleAB = Math.max(1, distPt(a, b));
  const scaleCD = Math.max(1, distPt(c, d));
  const tolAB = EPS * scaleAB;
  const tolCD = EPS * scaleCD;
  return (
    ((d1 > tolAB && d2 < -tolAB) || (d1 < -tolAB && d2 > tolAB)) &&
    ((d3 > tolCD && d4 < -tolCD) || (d3 < -tolCD && d4 > tolCD))
  );
}

/** 两线段相交（含端点接触与共线重叠） */
export function segmentsIntersect(a: Point2D, b: Point2D, c: Point2D, d: Point2D): boolean {
  if (segmentsProperlyIntersect(a, b, c, d)) return true;
  return (
    pointOnSegment(a, c, d) ||
    pointOnSegment(b, c, d) ||
    pointOnSegment(c, a, b) ||
    pointOnSegment(d, a, b)
  );
}

/** 两线段之间的最短欧氏距离 */
export function segmentToSegmentDist(a: Point2D, b: Point2D, c: Point2D, d: Point2D): number {
  if (segmentsIntersect(a, b, c, d)) return 0;
  return Math.min(
    pointToSegmentDist(a, c, d),
    pointToSegmentDist(b, c, d),
    pointToSegmentDist(c, a, b),
    pointToSegmentDist(d, a, b),
  );
}

/** 点是否在简单多边形内（includeBoundary=true 含边界，false 仅严格内部） */
export function pointInSimplePolygon(p: Point2D, poly: Polygon2D, includeBoundary = true): boolean {
  const n = poly.length;
  if (n < 3) return false;
  for (let i = 0; i < n; i++) {
    if (pointOnSegment(p, poly[i]!, poly[(i + 1) % n]!)) {
      return includeBoundary;
    }
  }
  let inside = false;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const a = poly[i]!;
    const b = poly[j]!;
    if ((a.yM > p.yM) !== (b.yM > p.yM)) {
      const xIntersect = a.xM + ((p.yM - a.yM) * (b.xM - a.xM)) / (b.yM - a.yM);
      if (p.xM < xIntersect) inside = !inside;
    }
  }
  return inside;
}

/** 点是否在带可选镂空的舞台分区内 */
export function pointInStageZone(p: Point2D, zone: StageZonePolygon, includeBoundary = true): boolean {
  if (!pointInSimplePolygon(p, zone.polygon, includeBoundary)) return false;
  if (zone.holes) {
    for (const hole of zone.holes) {
      if (includeBoundary) {
        // 严格落入内洞则不在该分区；落在内洞边界上属于分区边界
        if (pointInSimplePolygon(p, hole, false)) return false;
      } else {
        // 严格内部判定：落入内洞或其边界均不算分区严格内部
        if (pointInSimplePolygon(p, hole, true)) return false;
      }
    }
  }
  return true;
}

/** 机器人 OBB 四个角点（CCW 序，世界坐标米） */
export function obbPolygonCorners(
  pose: RobotPose2D,
  footprint: RobotFootprint = DEFAULT_FOOTPRINT,
): Point2D[] {
  const obb = poseToOBB(pose.xM, pose.yM, pose.headingRad, footprint.lengthM, footprint.widthM);
  const c = Math.cos(obb.angleRad);
  const s = Math.sin(obb.angleRad);
  // CCW 顺序：右后(+L,-W) → 右前(+L,+W) → 左前(-L,+W) → 左后(-L,-W)
  return [
    { xM: obb.cx + obb.halfL * c + obb.halfW * s, yM: obb.cy + obb.halfL * s - obb.halfW * c },
    { xM: obb.cx + obb.halfL * c - obb.halfW * s, yM: obb.cy + obb.halfL * s + obb.halfW * c },
    { xM: obb.cx - obb.halfL * c - obb.halfW * s, yM: obb.cy - obb.halfL * s + obb.halfW * c },
    { xM: obb.cx - obb.halfL * c + obb.halfW * s, yM: obb.cy - obb.halfL * s - obb.halfW * c },
  ];
}

/* ============================================================
 * 带洞多边形三角剖分（Eberly 桥接 + 耳切）与精确相交面积
 * ============================================================ */

function pointInTriangleInclusive(p: Point2D, a: Point2D, b: Point2D, c: Point2D): boolean {
  // 假定 (a, b, c) 为 CCW
  const c1 = cross(a, b, p);
  const c2 = cross(b, c, p);
  const c3 = cross(c, a, p);
  return c1 >= -EPS && c2 >= -EPS && c3 >= -EPS;
}

/** 去除连续重复点与共线中间点（不改变多边形几何形状） */
export function simplifyRing(poly: Polygon2D): Point2D[] {
  if (poly.length < 3) return poly.map((p) => ({ xM: p.xM, yM: p.yM }));
  const dedup: Point2D[] = [];
  for (const p of poly) {
    const prev = dedup[dedup.length - 1];
    if (!prev || distPt(prev, p) > SNAP_EPS) dedup.push({ xM: p.xM, yM: p.yM });
  }
  while (dedup.length >= 2 && distPt(dedup[0]!, dedup[dedup.length - 1]!) <= SNAP_EPS) {
    dedup.pop();
  }
  let pts = dedup;
  let changed = true;
  while (changed && pts.length > 3) {
    changed = false;
    const next: Point2D[] = [];
    const n = pts.length;
    for (let i = 0; i < n; i++) {
      const prev = pts[(i - 1 + n) % n]!;
      const curr = pts[i]!;
      const fwd = pts[(i + 1) % n]!;
      const d1 = distPt(prev, curr);
      const d2 = distPt(curr, fwd);
      if (d1 <= SNAP_EPS || d2 <= SNAP_EPS) {
        changed = true;
        continue;
      }
      const area2 = Math.abs(cross(prev, curr, fwd));
      const dot = (curr.xM - prev.xM) * (fwd.xM - curr.xM) + (curr.yM - prev.yM) * (fwd.yM - curr.yM);
      if (area2 <= EPS * Math.max(1, d1 * d2) && dot > 0) {
        changed = true;
        continue;
      }
      next.push(curr);
    }
    pts = next;
  }
  return pts;
}

/** 将一个 CW 内洞通过可视桥边并入 CCW 外环 */
function bridgeHoleIntoOuter(outer: Point2D[], hole: Point2D[]): Point2D[] {
  // 1. 找内洞最右顶点 M（x 最大，同 x 取 y 最大）
  let holeMaxIdx = 0;
  for (let i = 1; i < hole.length; i++) {
    const p = hole[i]!;
    const best = hole[holeMaxIdx]!;
    if (p.xM > best.xM + EPS || (Math.abs(p.xM - best.xM) <= EPS && p.yM > best.yM)) {
      holeMaxIdx = i;
    }
  }
  const M = hole[holeMaxIdx]!;

  // 2. 自 M 向 +x 发射线，找外环最近交点 I
  const n = outer.length;
  let bestX = Number.POSITIVE_INFINITY;
  let hitEdgeIdx = -1;
  let hitVertexIdx = -1;

  for (let i = 0; i < n; i++) {
    const a = outer[i]!;
    const b = outer[(i + 1) % n]!;
    // 端点命中射线
    if (Math.abs(a.yM - M.yM) <= EPS && a.xM >= M.xM - EPS) {
      if (a.xM < bestX - EPS) {
        bestX = a.xM;
        hitVertexIdx = i;
        hitEdgeIdx = -1;
      }
    }
    // 非水平边与射线相交
    if ((a.yM <= M.yM && b.yM > M.yM) || (b.yM <= M.yM && a.yM > M.yM)) {
      const t = (M.yM - a.yM) / (b.yM - a.yM);
      const ix = a.xM + t * (b.xM - a.xM);
      if (ix >= M.xM - EPS && ix < bestX - EPS) {
        bestX = ix;
        hitEdgeIdx = i;
        hitVertexIdx = -1;
      }
    }
  }

  let bridgeOuterIdx = hitVertexIdx;
  if (bridgeOuterIdx === -1 && hitEdgeIdx !== -1) {
    const aIdx = hitEdgeIdx;
    const bIdx = (hitEdgeIdx + 1) % n;
    const a = outer[aIdx]!;
    const b = outer[bIdx]!;
    const I: Point2D = { xM: bestX, yM: M.yM };
    const pIdx = a.xM >= b.xM ? aIdx : bIdx;
    const P = outer[pIdx]!;

    // 检查三角形 (M, I, P) 内是否存在外环凹顶点（若存在则选夹角最小者）
    const triArea = cross(M, I, P);
    const triA = triArea >= 0 ? M : M;
    const triB = triArea >= 0 ? I : P;
    const triC = triArea >= 0 ? P : I;

    let bestReflexIdx = -1;
    let bestAngle = Number.POSITIVE_INFINITY;
    let bestDist = Number.POSITIVE_INFINITY;
    for (let i = 0; i < n; i++) {
      if (i === pIdx) continue;
      const v = outer[i]!;
      const prev = outer[(i - 1 + n) % n]!;
      const next = outer[(i + 1) % n]!;
      // 凹顶点判定（CCW 外环下 cross < 0）
      if (cross(prev, v, next) >= -EPS) continue;
      if (Math.abs(triArea) <= EPS) continue;
      if (pointInTriangleInclusive(v, triA, triB, triC) && distPt(v, M) > EPS) {
        const ang = Math.abs(Math.atan2(v.yM - M.yM, v.xM - M.xM));
        const d = distPt(v, M);
        if (ang < bestAngle - EPS || (Math.abs(ang - bestAngle) <= EPS && d < bestDist)) {
          bestAngle = ang;
          bestDist = d;
          bestReflexIdx = i;
        }
      }
    }
    bridgeOuterIdx = bestReflexIdx !== -1 ? bestReflexIdx : pIdx;
  }

  if (bridgeOuterIdx === -1) {
    // 兜底：选距 M 最近的外环顶点
    let minD = Number.POSITIVE_INFINITY;
    for (let i = 0; i < n; i++) {
      const d = distPt(M, outer[i]!);
      if (d < minD) {
        minD = d;
        bridgeOuterIdx = i;
      }
    }
  }

  // 3. 拼接：outer[0..bridgeOuterIdx] → hole[holeMaxIdx..wrap..holeMaxIdx] → outer[bridgeOuterIdx..end]
  const merged: Point2D[] = [];
  for (let i = 0; i <= bridgeOuterIdx; i++) merged.push(outer[i]!);
  for (let k = 0; k <= hole.length; k++) {
    merged.push(hole[(holeMaxIdx + k) % hole.length]!);
  }
  for (let i = bridgeOuterIdx; i < n; i++) merged.push(outer[i]!);
  return merged;
}

/** 耳切三角剖分（输入弱简单 CCW 多边形，可含零宽桥边） */
function earClipCCW(ring: Point2D[]): Array<[Point2D, Point2D, Point2D]> {
  const pts = ring.map((p) => ({ xM: p.xM, yM: p.yM }));
  const tris: Array<[Point2D, Point2D, Point2D]> = [];
  let guard = pts.length * pts.length + 10;

  while (pts.length >= 3 && guard-- > 0) {
    const n = pts.length;
    if (n === 3) {
      if (cross(pts[0]!, pts[1]!, pts[2]!) > EPS) {
        tris.push([pts[0]!, pts[1]!, pts[2]!]);
      }
      break;
    }

    let earIdx = -1;
    // 先清理共线/退化顶点
    for (let i = 0; i < n; i++) {
      const a = pts[(i - 1 + n) % n]!;
      const b = pts[i]!;
      const c = pts[(i + 1) % n]!;
      if (distPt(a, b) <= EPS || distPt(b, c) <= EPS) {
        pts.splice(i, 1);
        earIdx = -2;
        break;
      }
    }
    if (earIdx === -2) continue;

    for (let i = 0; i < n; i++) {
      const a = pts[(i - 1 + n) % n]!;
      const b = pts[i]!;
      const c = pts[(i + 1) % n]!;
      const area2 = cross(a, b, c);
      if (area2 <= EPS) continue;

      let containsOther = false;
      for (let j = 0; j < n; j++) {
        if (j === (i - 1 + n) % n || j === i || j === (i + 1) % n) continue;
        const p = pts[j]!;
        // 桥接重复顶点重合于三角形角点时跳过
        if (distPt(p, a) <= EPS || distPt(p, b) <= EPS || distPt(p, c) <= EPS) continue;
        if (pointInTriangleInclusive(p, a, b, c)) {
          containsOther = true;
          break;
        }
      }
      if (!containsOther) {
        earIdx = i;
        break;
      }
    }

    if (earIdx === -1) {
      // 若因数值退化存在面积≈0 的共线角点，剥除后再试
      let removed = false;
      for (let i = 0; i < n; i++) {
        const a = pts[(i - 1 + n) % n]!;
        const b = pts[i]!;
        const c = pts[(i + 1) % n]!;
        if (Math.abs(cross(a, b, c)) <= 1e-7) {
          pts.splice(i, 1);
          removed = true;
          break;
        }
      }
      if (!removed) break;
      continue;
    }

    const a = pts[(earIdx - 1 + n) % n]!;
    const b = pts[earIdx]!;
    const c = pts[(earIdx + 1) % n]!;
    tris.push([a, b, c]);
    pts.splice(earIdx, 1);
  }
  return tris;
}

/** 将带可选内洞的舞台分区精确三角剖分为互不重叠三角形列表 */
export function triangulateStageZone(zone: StageZonePolygon): Array<[Point2D, Point2D, Point2D]> {
  let outer = ensureOrientation(zone.polygon, 'ccw');
  if (zone.holes && zone.holes.length > 0) {
    // 按最右顶点 x 降序逐个桥接，保证桥边不与尚未桥接的内洞交叉
    const holes = zone.holes
      .map((h) => ensureOrientation(h, 'cw'))
      .map((h) => ({
        hole: h,
        maxX: Math.max(...h.map((p) => p.xM)),
      }))
      .sort((a, b) => b.maxX - a.maxX);
    for (const item of holes) {
      outer = bridgeHoleIntoOuter(outer, item.hole);
    }
  }
  return earClipCCW(outer);
}

/** Sutherland-Hodgman：用凸多边形（CCW）裁剪任意凸多边形/三角形 */
function clipPolygonByConvexCCW(subject: Polygon2D, clipCCW: Polygon2D): Point2D[] {
  let output: Point2D[] = subject.map((p) => ({ xM: p.xM, yM: p.yM }));
  const cn = clipCCW.length;
  for (let i = 0; i < cn; i++) {
    if (output.length === 0) return [];
    const cp1 = clipCCW[i]!;
    const cp2 = clipCCW[(i + 1) % cn]!;
    const input = output;
    output = [];
    let s = input[input.length - 1]!;
    let sIn = cross(cp1, cp2, s) >= -EPS;
    for (const e of input) {
      const eIn = cross(cp1, cp2, e) >= -EPS;
      if (eIn) {
        if (!sIn) {
          output.push(lineIntersect(s, e, cp1, cp2));
        }
        output.push(e);
      } else if (sIn) {
        output.push(lineIntersect(s, e, cp1, cp2));
      }
      s = e;
      sIn = eIn;
    }
  }
  return output;
}

function lineIntersect(a: Point2D, b: Point2D, c: Point2D, d: Point2D): Point2D {
  const dx1 = b.xM - a.xM;
  const dy1 = b.yM - a.yM;
  const dx2 = d.xM - c.xM;
  const dy2 = d.yM - c.yM;
  const denom = dx1 * dy2 - dy1 * dx2;
  if (Math.abs(denom) <= 1e-14) return { xM: (a.xM + b.xM) / 2, yM: (a.yM + b.yM) / 2 };
  const t = ((c.xM - a.xM) * dy2 - (c.yM - a.yM) * dx2) / denom;
  return { xM: a.xM + t * dx1, yM: a.yM + t * dy1 };
}

/** 计算凸多边形（如机器人 OBB）与带洞舞台分区的精确交集面积（m²） */
export function convexPolygonZoneIntersectionArea(convexPoly: Polygon2D, zone: StageZonePolygon): number {
  const clipCCW = ensureOrientation(convexPoly, 'ccw');
  const tris = triangulateStageZone(zone);
  let total = 0;
  for (const tri of tris) {
    const clipped = clipPolygonByConvexCCW(tri, clipCCW);
    if (clipped.length >= 3) {
      total += Math.abs(polygonSignedArea(clipped));
    }
  }
  return total;
}

function zoneAllRings(zone: StageZonePolygon): Point2D[][] {
  return zone.holes && zone.holes.length > 0 ? [zone.polygon, ...zone.holes] : [zone.polygon];
}

/** 点到分区的最短欧氏距离（内部或边界为 0） */
export function pointDistanceToZone(p: Point2D, zone: StageZonePolygon): number {
  if (pointInStageZone(p, zone, true)) return 0;
  let minD = Number.POSITIVE_INFINITY;
  for (const ring of zoneAllRings(zone)) {
    for (let i = 0; i < ring.length; i++) {
      minD = Math.min(minD, pointToSegmentDist(p, ring[i]!, ring[(i + 1) % ring.length]!));
    }
  }
  return minD;
}

/** 凸多边形（如机器人 OBB）到分区的最短欧氏距离（接触或相交返回 0） */
export function polygonDistanceToZone(poly: Polygon2D, zone: StageZonePolygon): number {
  for (const v of poly) {
    if (pointInStageZone(v, zone, true)) return 0;
  }
  const rings = zoneAllRings(zone);
  for (const ring of rings) {
    for (const v of ring) {
      if (pointInSimplePolygon(v, poly, true)) return 0;
    }
  }
  let minD = Number.POSITIVE_INFINITY;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i]!;
    const b = poly[(i + 1) % poly.length]!;
    for (const ring of rings) {
      for (let j = 0; j < ring.length; j++) {
        const d = segmentToSegmentDist(a, b, ring[j]!, ring[(j + 1) % ring.length]!);
        if (d <= DIST_EPS) return 0;
        if (d < minD) minD = d;
      }
    }
  }
  return minD;
}

/** 提取分区的一个严格内点（最大耳切三角形的重心） */
function zoneInteriorWitness(zone: StageZonePolygon): Point2D | null {
  const tris = triangulateStageZone(zone);
  let bestTri: [Point2D, Point2D, Point2D] | null = null;
  let bestArea = -1;
  for (const t of tris) {
    const area = Math.abs(polygonSignedArea(t));
    if (area > bestArea) {
      bestArea = area;
      bestTri = t;
    }
  }
  if (!bestTri || bestArea <= AREA_EPS) return null;
  return {
    xM: (bestTri[0].xM + bestTri[1].xM + bestTri[2].xM) / 3,
    yM: (bestTri[0].yM + bestTri[1].yM + bestTri[2].yM) / 3,
  };
}

/**
 * 判断两个分区是否存在严格内部重叠（允许仅共边或共顶点相邻，不允许面积重叠）。
 * 覆盖：边严格相交、顶点落入对方内部、切分边子段中点落入对方内部、同形重合（重心见证）。
 */
export function zonesInteriorOverlap(a: StageZonePolygon, b: StageZonePolygon): boolean {
  const ringsA = zoneAllRings(a);
  const ringsB = zoneAllRings(b);

  // 1. 任意两条边严格交叉 → 必有内部重叠
  for (const ra of ringsA) {
    for (let i = 0; i < ra.length; i++) {
      const a1 = ra[i]!;
      const a2 = ra[(i + 1) % ra.length]!;
      for (const rb of ringsB) {
        for (let j = 0; j < rb.length; j++) {
          const b1 = rb[j]!;
          const b2 = rb[(j + 1) % rb.length]!;
          if (segmentsProperlyIntersect(a1, a2, b1, b2)) return true;
        }
      }
    }
  }

  // 2. 任一顶点严格落在对方内部
  for (const ra of ringsA) {
    for (const v of ra) {
      if (pointInStageZone(v, b, false)) return true;
    }
  }
  for (const rb of ringsB) {
    for (const v of rb) {
      if (pointInStageZone(v, a, false)) return true;
    }
  }

  // 3. 边按对方顶点切分后，任一子段中点严格落在对方内部（捕获顶点全在对方边上的内接多边形）
  const checkSplitEdgeMidpoints = (srcRings: Point2D[][], other: StageZonePolygon, otherRings: Point2D[][]): boolean => {
    const otherVerts: Point2D[] = [];
    for (const r of otherRings) for (const v of r) otherVerts.push(v);
    for (const r of srcRings) {
      for (let i = 0; i < r.length; i++) {
        const p1 = r[i]!;
        const p2 = r[(i + 1) % r.length]!;
        const len = distPt(p1, p2);
        if (len <= EPS) continue;
        const ts: number[] = [0, 1];
        for (const v of otherVerts) {
          if (pointToSegmentDist(v, p1, p2) <= DIST_EPS) {
            const t = ((v.xM - p1.xM) * (p2.xM - p1.xM) + (v.yM - p1.yM) * (p2.yM - p1.yM)) / (len * len);
            if (t > 1e-6 && t < 1 - 1e-6) ts.push(t);
          }
        }
        ts.sort((u, v) => u - v);
        for (let k = 0; k + 1 < ts.length; k++) {
          if (ts[k + 1]! - ts[k]! <= 1e-6) continue;
          const tm = (ts[k]! + ts[k + 1]!) / 2;
          const mid: Point2D = { xM: p1.xM + tm * (p2.xM - p1.xM), yM: p1.yM + tm * (p2.yM - p1.yM) };
          if (pointInStageZone(mid, other, false)) return true;
        }
      }
    }
    return false;
  };
  if (checkSplitEdgeMidpoints(ringsA, b, ringsB)) return true;
  if (checkSplitEdgeMidpoints(ringsB, a, ringsA)) return true;

  // 4. 内部三角形重心见证（捕获完全重合的多边形）
  const wa = zoneInteriorWitness(a);
  if (wa && pointInStageZone(wa, b, false)) return true;
  const wb = zoneInteriorWitness(b);
  if (wb && pointInStageZone(wb, a, false)) return true;

  return false;
}

/**
 * 合并若干内部互不重叠的舞台分区，精确提取其并集的外边界环（CCW）与内洞环（CW）。
 * 通过“所有多边形顶点切分边 → 抵消反向共享边 → 平面有向环追踪 → 合并共线边”实现，
 * 支持表演区与互动区共边、部分共边、凹多边形与带洞分区。
 */
export function unionDisjointPolygonsBoundary(zones: readonly StageZonePolygon[]): {
  outerLoops: Point2D[][];
  holeLoops: Point2D[][];
} {
  interface DirEdge {
    a: Point2D;
    b: Point2D;
  }
  const rawEdges: DirEdge[] = [];
  const allVerts: Point2D[] = [];

  for (const z of zones) {
    const outer = ensureOrientation(z.polygon, 'ccw');
    for (let i = 0; i < outer.length; i++) {
      const a = outer[i]!;
      const b = outer[(i + 1) % outer.length]!;
      if (distPt(a, b) > SNAP_EPS) rawEdges.push({ a, b });
      allVerts.push(a);
    }
    if (z.holes) {
      for (const h of z.holes) {
        const holeCW = ensureOrientation(h, 'cw');
        for (let i = 0; i < holeCW.length; i++) {
          const a = holeCW[i]!;
          const b = holeCW[(i + 1) % holeCW.length]!;
          if (distPt(a, b) > SNAP_EPS) rawEdges.push({ a, b });
          allVerts.push(a);
        }
      }
    }
  }

  // 1. 按所有顶点切分每一条有向边，使部分共边切出完全一致的原子反向边对
  const atomic: DirEdge[] = [];
  for (const e of rawEdges) {
    const len = distPt(e.a, e.b);
    const splits: Array<{ t: number; p: Point2D }> = [
      { t: 0, p: e.a },
      { t: 1, p: e.b },
    ];
    for (const v of allVerts) {
      if (distPt(v, e.a) <= SNAP_EPS || distPt(v, e.b) <= SNAP_EPS) continue;
      if (pointToSegmentDist(v, e.a, e.b) <= SNAP_EPS) {
        const t = ((v.xM - e.a.xM) * (e.b.xM - e.a.xM) + (v.yM - e.a.yM) * (e.b.yM - e.a.yM)) / (len * len);
        if (t > 1e-6 && t < 1 - 1e-6) {
          splits.push({ t, p: { xM: e.a.xM + t * (e.b.xM - e.a.xM), yM: e.a.yM + t * (e.b.yM - e.a.yM) } });
        }
      }
    }
    splits.sort((u, v) => u.t - v.t);
    for (let i = 0; i + 1 < splits.length; i++) {
      const p1 = splits[i]!.p;
      const p2 = splits[i + 1]!.p;
      if (distPt(p1, p2) > SNAP_EPS) atomic.push({ a: p1, b: p2 });
    }
  }

  // 2. 规范化顶点索引并抵消互为反向的共享内部边 (u→v 与 v→u)
  const nodes: Point2D[] = [];
  const intern = (p: Point2D): number => {
    for (let i = 0; i < nodes.length; i++) {
      if (distPt(nodes[i]!, p) <= SNAP_EPS) return i;
    }
    nodes.push({ xM: p.xM, yM: p.yM });
    return nodes.length - 1;
  };

  const counts = new Map<string, { from: number; to: number; count: number }>();
  const keyOf = (u: number, v: number): string => `${u}->${v}`;
  for (const e of atomic) {
    const u = intern(e.a);
    const v = intern(e.b);
    if (u === v) continue;
    const revKey = keyOf(v, u);
    const rev = counts.get(revKey);
    if (rev && rev.count > 0) {
      rev.count--;
      if (rev.count === 0) counts.delete(revKey);
    } else {
      const fwdKey = keyOf(u, v);
      const cur = counts.get(fwdKey);
      if (cur) cur.count++;
      else counts.set(fwdKey, { from: u, to: v, count: 1 });
    }
  }

  // 3. 构建有向边邻接表并追踪闭合环（遇到分支点选最右转/最小内角保持外环不自交）
  interface HalfEdge {
    from: number;
    to: number;
    used: boolean;
  }
  const halfEdges: HalfEdge[] = [];
  const outByNode = new Map<number, HalfEdge[]>();
  for (const entry of counts.values()) {
    for (let k = 0; k < entry.count; k++) {
      const he: HalfEdge = { from: entry.from, to: entry.to, used: false };
      halfEdges.push(he);
      const list = outByNode.get(entry.from);
      if (list) list.push(he);
      else outByNode.set(entry.from, [he]);
    }
  }

  const outerLoops: Point2D[][] = [];
  const holeLoops: Point2D[][] = [];

  for (const start of halfEdges) {
    if (start.used) continue;
    const loopPts: Point2D[] = [];
    let curr: HalfEdge | undefined = start;
    let guard = halfEdges.length + 2;
    while (curr && !curr.used && guard-- > 0) {
      curr.used = true;
      loopPts.push(nodes[curr.from]!);
      const nextNode: number = curr.to;
      if (nextNode === start.from) break;
      const candidates: HalfEdge[] = (outByNode.get(nextNode) ?? []).filter((e) => !e.used);
      if (candidates.length === 0) {
        curr = undefined;
        break;
      }
      if (candidates.length === 1) {
        curr = candidates[0]!;
      } else {
        // 入边方向：从 prev 到 curr.to，选择相对反向入边顺时针第一条出边
        const prevPt = nodes[curr.from]!;
        const currPt = nodes[nextNode]!;
        const backAng = Math.atan2(prevPt.yM - currPt.yM, prevPt.xM - currPt.xM);
        let best = candidates[0]!;
        let bestTurn = Number.POSITIVE_INFINITY;
        for (const cand of candidates) {
          const toPt = nodes[cand.to]!;
          const outAng = Math.atan2(toPt.yM - currPt.yM, toPt.xM - currPt.xM);
          let turn = backAng - outAng;
          while (turn <= 0) turn += 2 * Math.PI;
          if (turn < bestTurn) {
            bestTurn = turn;
            best = cand;
          }
        }
        curr = best;
      }
    }
    const simplified = simplifyRing(loopPts);
    if (simplified.length >= 3) {
      const area = polygonSignedArea(simplified);
      if (area > AREA_EPS) outerLoops.push(simplified);
      else if (area < -AREA_EPS) holeLoops.push(simplified);
    }
  }

  outerLoops.sort((a, b) => polygonSignedArea(b) - polygonSignedArea(a));
  return { outerLoops, holeLoops };
}

/* ============================================================
 * 多边形与四区合法性校验
 * ============================================================ */

/** 校验单个简单多边形的几何合法性（顶点数、有限值、非退化边、无重复顶点、无自交、非零面积） */
export function validateSimplePolygon(
  poly: unknown,
  label = '多边形',
  zoneId?: string,
  zoneKind?: StageZoneKind,
): StageZoneValidationIssue[] {
  const issues: StageZoneValidationIssue[] = [];
  if (!Array.isArray(poly) || poly.length < 3) {
    issues.push({
      code: 'POLYGON_TOO_FEW_VERTICES',
      message: `${label} 至少需要 3 个顶点`,
      zoneId,
      zoneKind,
    });
    return issues;
  }

  const pts: Point2D[] = [];
  for (let i = 0; i < poly.length; i++) {
    const p = poly[i] as Partial<Point2D> | null | undefined;
    if (
      !p ||
      typeof p.xM !== 'number' ||
      typeof p.yM !== 'number' ||
      !Number.isFinite(p.xM) ||
      !Number.isFinite(p.yM)
    ) {
      issues.push({
        code: 'NON_FINITE_COORDINATE',
        message: `${label} 顶点 #${i} 坐标非法（非有限数）`,
        zoneId,
        zoneKind,
      });
      return issues;
    }
    pts.push({ xM: p.xM, yM: p.yM });
  }

  const n = pts.length;
  // 相邻退化边与非相邻重复顶点检查
  for (let i = 0; i < n; i++) {
    const a = pts[i]!;
    const b = pts[(i + 1) % n]!;
    if (distPt(a, b) <= DIST_EPS) {
      issues.push({
        code: 'DEGENERATE_EDGE',
        message: `${label} 边 #${i} 长度为 0 或存在相邻重复顶点`,
        zoneId,
        zoneKind,
      });
      return issues;
    }
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      if (distPt(a, pts[j]!) <= DIST_EPS) {
        issues.push({
          code: 'DUPLICATE_VERTEX',
          message: `${label} 存在重复顶点（#${i} 与 #${j}），构成尖点/8 字形`,
          zoneId,
          zoneKind,
        });
        return issues;
      }
    }
  }

  // 全部顶点共线时优先报告退化零面积多边形（避免与二维 8 字/蝴蝶结自交混淆）
  const baseLen = distPt(pts[0]!, pts[1]!);
  let allCollinear = true;
  for (let i = 2; i < n; i++) {
    if (Math.abs(cross(pts[0]!, pts[1]!, pts[i]!)) > DIST_EPS * Math.max(1, baseLen)) {
      allCollinear = false;
      break;
    }
  }
  if (allCollinear) {
    issues.push({
      code: 'ZERO_AREA_POLYGON',
      message: `${label} 所有顶点共线（零面积退化多边形）`,
      zoneId,
      zoneKind,
    });
    return issues;
  }

  // 自交检查：含相邻边 180° 折返重叠 + 任意非相邻边相交或触碰
  for (let i = 0; i < n; i++) {
    const a = pts[i]!;
    const b = pts[(i + 1) % n]!;
    const c = pts[(i + 2) % n]!;
    if (pointOnSegment(c, a, b) || pointOnSegment(a, b, c)) {
      issues.push({
        code: 'SELF_INTERSECTING_POLYGON',
        message: `${label} 在顶点 #${(i + 1) % n} 处发生 180° 折返自重叠`,
        zoneId,
        zoneKind,
      });
      return issues;
    }
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      const d1 = pts[j]!;
      const d2 = pts[(j + 1) % n]!;
      if (segmentsIntersect(a, b, d1, d2)) {
        issues.push({
          code: 'SELF_INTERSECTING_POLYGON',
          message: `${label} 边 #${i} 与边 #${j} 发生自交`,
          zoneId,
          zoneKind,
        });
        return issues;
      }
    }
  }

  if (Math.abs(polygonSignedArea(pts)) <= AREA_EPS) {
    issues.push({
      code: 'ZERO_AREA_POLYGON',
      message: `${label} 面积过小或所有顶点共线（退化多边形）`,
      zoneId,
      zoneKind,
    });
  }

  return issues;
}

/** 校验单个舞台分区（ID、类别、外环、内洞、舞台范围、速度配置与 ruleOverride） */
export function validateStageZone(
  zone: StageZonePolygon,
  options?: { stage?: StageConfig; config?: StageZoneConfig },
): StageZoneValidationIssue[] {
  const issues: StageZoneValidationIssue[] = [];
  if (!zone || typeof zone !== 'object') {
    return [{ code: 'INVALID_ZONE_KIND', message: '分区对象非法' }];
  }
  const zoneId = typeof zone.id === 'string' ? zone.id.trim() : '';
  if (!zoneId) {
    issues.push({ code: 'EMPTY_ZONE_ID', message: '分区 id 不能为空' });
  }
  if (!isStageZoneKind(zone.kind)) {
    issues.push({
      code: 'INVALID_ZONE_KIND',
      message: `分区 ${zoneId || '(未命名)'} 类型非法：${String(zone.kind)}`,
      zoneId: zoneId || undefined,
    });
    return issues;
  }

  const label = `分区 ${zoneId || zone.kind}`;
  const polyIssues = validateSimplePolygon(zone.polygon, `${label} 外环`, zoneId || undefined, zone.kind);
  issues.push(...polyIssues);

  // 舞台尺寸边界校验
  const stage = options?.stage;
  const checkStageBounds = (ring: Polygon2D, ringLabel: string): void => {
    if (!stage) return;
    const hx = stage.widthM / 2 + DIST_EPS;
    const hy = stage.depthM / 2 + DIST_EPS;
    for (let i = 0; i < ring.length; i++) {
      const p = ring[i]!;
      if (Math.abs(p.xM) > hx || Math.abs(p.yM) > hy) {
        issues.push({
          code: 'ZONE_OUTSIDE_STAGE',
          message: `${ringLabel} 顶点 #${i} (${p.xM.toFixed(2)}, ${p.yM.toFixed(2)}) 超出舞台尺寸 ±${(stage.widthM / 2).toFixed(2)}×±${(stage.depthM / 2).toFixed(2)}m`,
          zoneId: zoneId || undefined,
          zoneKind: zone.kind,
        });
        return;
      }
    }
  };
  if (polyIssues.length === 0) {
    checkStageBounds(zone.polygon, `${label} 外环`);
  }

  // 内洞合法性校验
  if (zone.holes !== undefined) {
    if (!Array.isArray(zone.holes)) {
      issues.push({
        code: 'POLYGON_TOO_FEW_VERTICES',
        message: `${label} holes 字段必须为多边形数组`,
        zoneId: zoneId || undefined,
        zoneKind: zone.kind,
      });
    } else if (polyIssues.length === 0) {
      const validHoles: Point2D[][] = [];
      for (let hIdx = 0; hIdx < zone.holes.length; hIdx++) {
        const hole = zone.holes[hIdx]!;
        const hLabel = `${label} 内洞 #${hIdx}`;
        const hIssues = validateSimplePolygon(hole, hLabel, zoneId || undefined, zone.kind);
        issues.push(...hIssues);
        if (hIssues.length > 0) continue;

        // 内洞所有顶点必须严格位于外环内部
        let outsideOuter = false;
        for (const v of hole) {
          if (!pointInSimplePolygon(v, zone.polygon, false)) {
            outsideOuter = true;
            break;
          }
        }
        if (outsideOuter) {
          issues.push({
            code: 'HOLE_OUTSIDE_POLYGON',
            message: `${hLabel} 未严格位于外环内部`,
            zoneId: zoneId || undefined,
            zoneKind: zone.kind,
          });
          continue;
        }

        // 内洞边不得与外环边相交或接触
        let intersectsOuter = false;
        for (let i = 0; i < hole.length && !intersectsOuter; i++) {
          const ha = hole[i]!;
          const hb = hole[(i + 1) % hole.length]!;
          for (let j = 0; j < zone.polygon.length; j++) {
            const oa = zone.polygon[j]!;
            const ob = zone.polygon[(j + 1) % zone.polygon.length]!;
            if (segmentsIntersect(ha, hb, oa, ob)) {
              intersectsOuter = true;
              break;
            }
          }
        }
        if (intersectsOuter) {
          issues.push({
            code: 'HOLE_INTERSECTS_OUTER',
            message: `${hLabel} 边界与外环相交或接触`,
            zoneId: zoneId || undefined,
            zoneKind: zone.kind,
          });
          continue;
        }

        // 内洞彼此不得重叠、接触或嵌套
        for (let prevIdx = 0; prevIdx < validHoles.length; prevIdx++) {
          const prev = validHoles[prevIdx]!;
          let pairBad = false;
          for (let i = 0; i < hole.length && !pairBad; i++) {
            for (let j = 0; j < prev.length; j++) {
              if (segmentsIntersect(hole[i]!, hole[(i + 1) % hole.length]!, prev[j]!, prev[(j + 1) % prev.length]!)) {
                pairBad = true;
                break;
              }
            }
          }
          if (pairBad) {
            issues.push({
              code: 'HOLES_OVERLAP',
              message: `${hLabel} 与内洞 #${prevIdx} 相交或接触`,
              zoneId: zoneId || undefined,
              zoneKind: zone.kind,
            });
          } else if (
            pointInSimplePolygon(hole[0]!, prev, true) ||
            pointInSimplePolygon(prev[0]!, hole, true)
          ) {
            issues.push({
              code: 'HOLE_NESTED_IN_HOLE',
              message: `${hLabel} 与内洞 #${prevIdx} 存在嵌套包含`,
              zoneId: zoneId || undefined,
              zoneKind: zone.kind,
            });
          }
        }
        validHoles.push(hole);
      }
    }
  }

  // 分区速度与 ruleOverride 校验（与 show-protocol validateStageZoneConfig 对齐）
  if (zone.maxSpeedMps !== undefined && zone.maxSpeedMps !== null) {
    if (typeof zone.maxSpeedMps !== 'number' || !Number.isFinite(zone.maxSpeedMps) || zone.maxSpeedMps < 0) {
      issues.push({
        code: 'INVALID_SPEED_LIMIT',
        message: `${label} 限速值非法：${String(zone.maxSpeedMps)}`,
        zoneId: zoneId || undefined,
        zoneKind: zone.kind,
      });
    } else if (zone.kind === 'safety' && zone.maxSpeedMps > 0) {
      issues.push({
        code: 'SAFETY_ZONE_NONZERO_SPEED',
        message: `${label} 为机器人禁入安全区，maxSpeedMps 不得大于 0`,
        zoneId: zoneId || undefined,
        zoneKind: zone.kind,
      });
    } else if (zone.kind !== 'safety' && zone.maxSpeedMps === 0) {
      issues.push({
        code: zone.kind === 'interaction' ? 'INVALID_INTERACTION_SPEED_LIMIT' : 'INVALID_SPEED_LIMIT',
        message: `${label} 限速必须为正数（当前为 0）`,
        zoneId: zoneId || undefined,
        zoneKind: zone.kind,
      });
    }
  } else if (zone.kind === 'interaction') {
    const eff = options?.config?.speedPolicy?.interactionMaxSpeedMps ?? DEFAULT_INTERACTION_MAX_SPEED_MPS;
    if (!(typeof eff === 'number' && Number.isFinite(eff) && eff > 0)) {
      issues.push({
        code: 'INVALID_INTERACTION_SPEED_LIMIT',
        message: `${label} 未提供有效互动区限速上限`,
        zoneId: zoneId || undefined,
        zoneKind: zone.kind,
      });
    }
  }

  if (zone.ruleOverride !== undefined) {
    const ov = zone.ruleOverride;
    if (typeof ov !== 'object' || ov === null || Array.isArray(ov)) {
      issues.push({
        code: 'INVALID_CONFIG_SCHEMA',
        message: `${label} ruleOverride 必须是对象`,
        zoneId: zoneId || undefined,
        zoneKind: zone.kind,
      });
    } else if (zone.kind === 'safety') {
      if (
        (ov.entry !== undefined && ov.entry !== 'forbid') ||
        (ov.maxSpeedMps !== undefined && ov.maxSpeedMps !== 0) ||
        ov.allowedDuringShow === true ||
        ov.allowedDuringEntryExit === true
      ) {
        issues.push({
          code: 'SAFETY_RULE_OVERRIDE_FORBIDDEN',
          message: `${label} 不允许通过 ruleOverride 放宽安全区禁入或限速约束`,
          zoneId: zoneId || undefined,
          zoneKind: zone.kind,
        });
      }
    } else if (zone.kind === 'interaction' && ov.maxSpeedMps !== undefined) {
      if (typeof ov.maxSpeedMps !== 'number' || !Number.isFinite(ov.maxSpeedMps) || ov.maxSpeedMps <= 0) {
        issues.push({
          code: 'INVALID_INTERACTION_SPEED_LIMIT',
          message: `${label} 互动区 ruleOverride.maxSpeedMps 必须为正有限数`,
          zoneId: zoneId || undefined,
          zoneKind: zone.kind,
        });
      }
    }
  }

  return issues;
}

/** 校验整套舞台四区配置（复用 show-protocol 协议守卫 + 四区齐备性、多边形几何合法性、分区互斥无内部重叠） */
export function validateStageZones(
  config: StageZoneConfig,
  options?: { stage?: StageConfig; requireAllFourKinds?: boolean },
): StageZoneValidationIssue[] {
  const issues: StageZoneValidationIssue[] = [];
  if (!config || typeof config !== 'object' || !Array.isArray(config.zones) || config.zones.length === 0) {
    return [{ code: 'EMPTY_ZONES', message: '舞台分区配置缺少 zones（不能为空）' }];
  }

  // 协议层元数据、rules 与 speedPolicy 校验（对齐 @roboatc/show-protocol）
  if (config.schemaVersion !== STAGE_ZONE_SCHEMA_VERSION) {
    issues.push({
      code: 'INVALID_CONFIG_SCHEMA',
      message: `schemaVersion 必须为 ${STAGE_ZONE_SCHEMA_VERSION}`,
    });
  }
  if (typeof config.fieldMapId !== 'string' || config.fieldMapId.trim().length === 0) {
    issues.push({
      code: 'INVALID_CONFIG_SCHEMA',
      message: 'fieldMapId 不能为空',
    });
  }
  if (
    typeof config.perimeterClearanceM !== 'number' ||
    !Number.isFinite(config.perimeterClearanceM) ||
    config.perimeterClearanceM < 0
  ) {
    issues.push({
      code: 'INVALID_CONFIG_SCHEMA',
      message: `perimeterClearanceM 必须为非负有限数（当前：${String(config.perimeterClearanceM)}）`,
    });
  }

  const sp = config.speedPolicy;
  if (!sp || typeof sp !== 'object') {
    issues.push({
      code: 'INVALID_CONFIG_SPEED',
      message: 'speedPolicy 缺失或非对象',
    });
  } else {
    if (!(typeof sp.perimeterMaxSpeedMps === 'number' && Number.isFinite(sp.perimeterMaxSpeedMps) && sp.perimeterMaxSpeedMps > 0)) {
      issues.push({
        code: 'INVALID_CONFIG_SPEED',
        message: `speedPolicy.perimeterMaxSpeedMps 必须为正有限数（当前：${String(sp.perimeterMaxSpeedMps)}）`,
      });
    }
    if (!(typeof sp.interactionMaxSpeedMps === 'number' && Number.isFinite(sp.interactionMaxSpeedMps) && sp.interactionMaxSpeedMps > 0)) {
      issues.push({
        code: 'INVALID_CONFIG_SPEED',
        message: `speedPolicy.interactionMaxSpeedMps 必须为正有限数（当前：${String(sp.interactionMaxSpeedMps)}）`,
      });
    }
    if (
      sp.entryExitMaxSpeedMps !== null &&
      !(typeof sp.entryExitMaxSpeedMps === 'number' && Number.isFinite(sp.entryExitMaxSpeedMps) && sp.entryExitMaxSpeedMps > 0)
    ) {
      issues.push({
        code: 'INVALID_CONFIG_SPEED',
        message: `speedPolicy.entryExitMaxSpeedMps 必须为正有限数或 null（当前：${String(sp.entryExitMaxSpeedMps)}）`,
      });
    }
  }

  const seenIds = new Set<string>();
  const validZones: StageZonePolygon[] = [];
  const kindCounts: Record<StageZoneKind, number> = {
    performance: 0,
    interaction: 0,
    safety: 0,
    'entry-exit': 0,
  };

  for (const z of config.zones) {
    const zIssues = validateStageZone(z, { stage: options?.stage, config });
    issues.push(...zIssues);
    if (z && typeof z.id === 'string' && z.id.trim()) {
      const id = z.id.trim();
      if (seenIds.has(id)) {
        issues.push({ code: 'DUPLICATE_ZONE_ID', message: `分区 ID 重复：${id}`, zoneId: id });
      } else {
        seenIds.add(id);
      }
    }
    if (z && isStageZoneKind(z.kind)) {
      kindCounts[z.kind]++;
    }
    if (zIssues.length === 0) {
      validZones.push(z);
    }
  }

  // 若以上细粒度校验未发现问题，再用 show-protocol 权威守卫兜底检查 rules 等不变量
  if (issues.length === 0) {
    for (const protoErr of validateStageZoneConfig(config)) {
      issues.push({ code: 'INVALID_CONFIG_SCHEMA', message: protoErr });
    }
  }

  // 四区齐备性校验（默认开启，§10.26）
  const requireAll = options?.requireAllFourKinds ?? true;
  if (requireAll) {
    if (kindCounts.safety === 0) {
      issues.push({ code: 'MISSING_SAFETY_ZONE', message: '缺少最外圈安全区（safety）', zoneKind: 'safety' });
    }
    if (kindCounts.performance === 0) {
      issues.push({ code: 'MISSING_PERFORMANCE_ZONE', message: '缺少表演区（performance）', zoneKind: 'performance' });
    }
    if (kindCounts.interaction === 0) {
      issues.push({ code: 'MISSING_INTERACTION_ZONE', message: '缺少互动区（interaction）', zoneKind: 'interaction' });
    }
    if (kindCounts['entry-exit'] === 0) {
      issues.push({ code: 'MISSING_ENTRY_EXIT_ZONE', message: '缺少后台进退场区（entry-exit）', zoneKind: 'entry-exit' });
    }
  }

  // 分区互斥校验（允许共边相邻，严禁内部面积重叠）
  for (let i = 0; i < validZones.length; i++) {
    for (let j = i + 1; j < validZones.length; j++) {
      const a = validZones[i]!;
      const b = validZones[j]!;
      if (!zonesInteriorOverlap(a, b)) continue;
      const pair = new Set<StageZoneKind>([a.kind, b.kind]);
      if (pair.has('safety') && pair.has('entry-exit')) {
        issues.push({
          code: 'SAFETY_ENTRY_EXIT_OVERLAP',
          message: `安全区（${a.kind === 'safety' ? a.id : b.id}）与进退场区（${a.kind === 'entry-exit' ? a.id : b.id}）必须分开划定，严禁重叠（§10.26）`,
          zoneId: a.id,
          otherZoneId: b.id,
        });
      } else if (pair.has('safety') && (pair.has('performance') || pair.has('interaction'))) {
        issues.push({
          code: 'SAFETY_TRAVERSABLE_OVERLAP',
          message: `安全区与可通行演出区（${a.id} / ${b.id}）发生内部重叠`,
          zoneId: a.id,
          otherZoneId: b.id,
        });
      } else {
        issues.push({
          code: 'ZONE_OVERLAP',
          message: `分区 ${a.id}（${a.kind}）与 ${b.id}（${b.kind}）发生内部重叠`,
          zoneId: a.id,
          otherZoneId: b.id,
        });
      }
    }
  }

  return issues;
}

/** 供 validateFieldMap 等单错误串接口复用（通过返回 null） */
export function stageZonesValidationError(
  config: StageZoneConfig,
  options?: { stage?: StageConfig; requireAllFourKinds?: boolean },
): string | null {
  const issues = validateStageZones(config, options);
  return issues.length > 0 ? issues[0]!.message : null;
}

/* ============================================================
 * 默认标准舞台四区构建（按舞台尺寸自适应生成合法无重叠四区，输出权威 StageZoneConfig）
 * ============================================================ */

/**
 * 为给定矩形舞台构建标准四区布局（§10.26）：
 *  - +y 观众侧前沿为互动区（限速）；
 *  - 舞台中央为表演区（全速）；
 *  - 最外圈为安全区（工作人员站立、机器人禁入）；
 *  - -y 后台侧为进退场区（与安全区分开划定）。
 *
 * 默认采用 C 形最外圈安全区 + 后台开口进退场区；
 * 传入 `closedSafetyRing: true` 可生成带内洞的封闭环形安全区 + 后台内侧进退场区。
 */
export function createDefaultStageZones(
  stage: StageConfig = DEFAULT_STAGE,
  options?: DefaultStageZonesOptions,
): StageZoneConfig {
  if (!(stage.widthM > 0.5 && Number.isFinite(stage.widthM) && stage.depthM > 0.5 && Number.isFinite(stage.depthM))) {
    throw new Error(`舞台尺寸非法：${stage.widthM}×${stage.depthM}m`);
  }
  const hx = stage.widthM / 2;
  const hy = stage.depthM / 2;

  const ringW = options?.safetyRingWidthM ?? Math.min(DEFAULT_SAFETY_RING_WIDTH_M, stage.widthM * 0.12, stage.depthM * 0.12);
  if (!(ringW > 0 && ringW * 2 < stage.widthM - 0.2 && ringW * 2 < stage.depthM - 0.2)) {
    throw new Error(`安全区宽度 ${ringW}m 相对舞台 ${stage.widthM}×${stage.depthM}m 过大`);
  }

  const innerX = hx - ringW;
  const innerY = hy - ringW;
  const innerW = innerX * 2;
  const innerD = innerY * 2;

  const interactionD = options?.interactionDepthM ?? Math.min(DEFAULT_INTERACTION_DEPTH_M, innerD * 0.3);
  if (!(interactionD > 0 && interactionD < innerD - 0.2)) {
    throw new Error(`互动区深度 ${interactionD}m 超出安全区内侧可用深度 ${innerD.toFixed(2)}m`);
  }
  const interSplitY = innerY - interactionD;

  const entryW = options?.entryExitWidthM ?? Math.min(DEFAULT_ENTRY_EXIT_WIDTH_M, innerW * 0.45);
  const entryHalfW = entryW / 2;
  const closedRing = options?.closedSafetyRing ?? false;
  const entryD = options?.entryExitDepthM ?? Math.min(
    DEFAULT_ENTRY_EXIT_DEPTH_M,
    closedRing ? (interSplitY + innerY) * 0.45 : ringW + (interSplitY + innerY) * 0.22,
  );
  if (!(entryW > 0.2 && entryHalfW < innerX - 0.1)) {
    throw new Error(`进退场区宽度 ${entryW}m 超出安全区内侧可用宽度 ${innerW.toFixed(2)}m`);
  }

  const interactionSpeed = options?.interactionMaxSpeedMps ?? DEFAULT_INTERACTION_MAX_SPEED_MPS;
  const entrySpeed = options?.entryExitMaxSpeedMps === undefined ? DEFAULT_ENTRY_EXIT_MAX_SPEED_MPS : options.entryExitMaxSpeedMps;
  const perimeterSpeed = options?.perimeterMaxSpeedMps ?? DEFAULT_PERIMETER_SPEED_MPS;
  const speedPolicy: StageZoneSpeedPolicy = {
    perimeterMaxSpeedMps: perimeterSpeed,
    interactionMaxSpeedMps: interactionSpeed,
    entryExitMaxSpeedMps: entrySpeed,
    confirmedOnRobot: options?.confirmedOnRobot ?? false,
  };

  const interactionZone: StageZonePolygon = {
    id: 'interaction-front',
    kind: 'interaction',
    label: '观众互动区',
    polygon: [
      { xM: -innerX, yM: interSplitY },
      { xM: innerX, yM: interSplitY },
      { xM: innerX, yM: innerY },
      { xM: -innerX, yM: innerY },
    ],
    maxSpeedMps: interactionSpeed,
  };

  let safetyZone: StageZonePolygon;
  let performanceZone: StageZonePolygon;
  let entryExitZone: StageZonePolygon;

  if (closedRing) {
    const entryTopY = -innerY + entryD;
    if (!(entryD > 0.1 && entryTopY < interSplitY - 0.1)) {
      throw new Error(`进退场区深度 ${entryD}m 相对表演区可用深度过大`);
    }
    safetyZone = {
      id: 'safety-perimeter-ring',
      kind: 'safety',
      label: '最外圈安全区',
      polygon: [
        { xM: -hx, yM: -hy },
        { xM: hx, yM: -hy },
        { xM: hx, yM: hy },
        { xM: -hx, yM: hy },
      ],
      holes: [
        [
          { xM: -innerX, yM: -innerY },
          { xM: innerX, yM: -innerY },
          { xM: innerX, yM: innerY },
          { xM: -innerX, yM: innerY },
        ],
      ],
      maxSpeedMps: 0,
    };
    entryExitZone = {
      id: 'entry-exit-backstage',
      kind: 'entry-exit',
      label: '后台进退场区',
      polygon: [
        { xM: -entryHalfW, yM: -innerY },
        { xM: entryHalfW, yM: -innerY },
        { xM: entryHalfW, yM: entryTopY },
        { xM: -entryHalfW, yM: entryTopY },
      ],
      maxSpeedMps: entrySpeed,
    };
    performanceZone = {
      id: 'performance-main',
      kind: 'performance',
      label: '主表演区',
      polygon: [
        { xM: -innerX, yM: -innerY },
        { xM: -entryHalfW, yM: -innerY },
        { xM: -entryHalfW, yM: entryTopY },
        { xM: entryHalfW, yM: entryTopY },
        { xM: entryHalfW, yM: -innerY },
        { xM: innerX, yM: -innerY },
        { xM: innerX, yM: interSplitY },
        { xM: -innerX, yM: interSplitY },
      ],
      maxSpeedMps: null,
    };
  } else {
    const entryTopY = -hy + entryD;
    if (!(entryD > 0.1 && entryTopY < interSplitY - 0.1)) {
      throw new Error(`进退场区深度 ${entryD}m 相对舞台深度过大`);
    }
    // C 形最外圈安全区：覆盖观众前沿、左右两侧与后台两翼，与后台中央进退场区分开划定
    safetyZone = {
      id: 'safety-perimeter-ring',
      kind: 'safety',
      label: '最外圈安全区',
      polygon: [
        { xM: -entryHalfW, yM: -hy },
        { xM: -entryHalfW, yM: -innerY },
        { xM: -innerX, yM: -innerY },
        { xM: -innerX, yM: innerY },
        { xM: innerX, yM: innerY },
        { xM: innerX, yM: -innerY },
        { xM: entryHalfW, yM: -innerY },
        { xM: entryHalfW, yM: -hy },
        { xM: hx, yM: -hy },
        { xM: hx, yM: hy },
        { xM: -hx, yM: hy },
        { xM: -hx, yM: -hy },
      ],
      maxSpeedMps: 0,
    };
    entryExitZone = {
      id: 'entry-exit-backstage',
      kind: 'entry-exit',
      label: '后台进退场区',
      polygon: [
        { xM: -entryHalfW, yM: -hy },
        { xM: entryHalfW, yM: -hy },
        { xM: entryHalfW, yM: entryTopY },
        { xM: -entryHalfW, yM: entryTopY },
      ],
      maxSpeedMps: entrySpeed,
    };
    if (entryTopY > -innerY + DIST_EPS) {
      performanceZone = {
        id: 'performance-main',
        kind: 'performance',
        label: '主表演区',
        polygon: [
          { xM: -innerX, yM: -innerY },
          { xM: -entryHalfW, yM: -innerY },
          { xM: -entryHalfW, yM: entryTopY },
          { xM: entryHalfW, yM: entryTopY },
          { xM: entryHalfW, yM: -innerY },
          { xM: innerX, yM: -innerY },
          { xM: innerX, yM: interSplitY },
          { xM: -innerX, yM: interSplitY },
        ],
        maxSpeedMps: null,
      };
    } else {
      // 若进退场区完全位于安全区环带厚度内（entryTopY <= -innerY），表演区为标准矩形
      performanceZone = {
        id: 'performance-main',
        kind: 'performance',
        label: '主表演区',
        polygon: [
          { xM: -innerX, yM: -innerY },
          { xM: innerX, yM: -innerY },
          { xM: innerX, yM: interSplitY },
          { xM: -innerX, yM: interSplitY },
        ],
        maxSpeedMps: null,
      };
    }
  }

  return {
    schemaVersion: STAGE_ZONE_SCHEMA_VERSION,
    fieldMapId: options?.fieldMapId ?? 'default-stage',
    rules: createStageZoneRules(speedPolicy),
    speedPolicy,
    zones: [safetyZone, performanceZone, interactionZone, entryExitZone],
    perimeterClearanceM: options?.perimeterClearanceM ?? DEFAULT_PERIMETER_CLEARANCE_M,
  };
}

/* ============================================================
 * 点/位姿/路径的分区越界与限速判定
 * ============================================================ */

const ZONE_PRIORITY: Record<StageZoneKind, number> = {
  safety: 0,
  interaction: 1,
  'entry-exit': 2,
  performance: 3,
};

/** 判定单个世界坐标点落入哪些分区（含边界；按安全优先级排序：safety > interaction > entry-exit > performance） */
export function classifyPointInZones(point: Point2D, config: StageZoneConfig): StageZonePolygon[] {
  if (!Number.isFinite(point.xM) || !Number.isFinite(point.yM)) return [];
  const hits = config.zones.filter((z) => pointInStageZone(point, z, true));
  hits.sort((a, b) => ZONE_PRIORITY[a.kind] - ZONE_PRIORITY[b.kind]);
  return hits;
}

function zoneOwnSpeedCapMps(zone: StageZonePolygon, config: StageZoneConfig): number | null {
  switch (zone.kind) {
    case 'safety':
      return 0;
    case 'interaction':
      return (
        zone.maxSpeedMps ??
        zone.ruleOverride?.maxSpeedMps ??
        config.rules?.interaction?.maxSpeedMps ??
        config.speedPolicy.interactionMaxSpeedMps ??
        DEFAULT_INTERACTION_MAX_SPEED_MPS
      );
    case 'entry-exit':
      if (zone.maxSpeedMps !== undefined) return zone.maxSpeedMps;
      if (zone.ruleOverride?.maxSpeedMps !== undefined) return zone.ruleOverride.maxSpeedMps;
      if (config.rules?.['entry-exit']?.maxSpeedMps !== undefined) return config.rules['entry-exit'].maxSpeedMps;
      return config.speedPolicy.entryExitMaxSpeedMps;
    case 'performance':
      if (zone.maxSpeedMps !== undefined) return zone.maxSpeedMps;
      if (zone.ruleOverride?.maxSpeedMps !== undefined) return zone.ruleOverride.maxSpeedMps;
      return config.rules?.performance?.maxSpeedMps ?? null;
  }
}

/**
 * 评估单个机器人位姿（全车身 OBB）在舞台四区中的越界状态与速度上限。
 *  - 当 `config === undefined` 时按旧矩形舞台尺寸做向后兼容降级判定（usedLegacyFallback = true）；
 *  - 任一角点超舞台、车身碰触安全区、落入未覆盖区或表演期进入进退场区一律失效关闭（allowed=false, 限速 0）；
 *  - 车身同时跨越多区（如表演区与互动区交界）时，按最严格（最低）限速执行。
 */
export function evaluateRobotPoseInZones(
  pose: RobotPose2D,
  config: StageZoneConfig | undefined,
  options?: EvaluatePoseOptions,
): PoseZoneEvaluation {
  const stage = options?.stage ?? DEFAULT_STAGE;
  const footprint = options?.footprint ?? DEFAULT_FOOTPRINT;
  const mode = options?.mode ?? 'show';
  const safetyMarginM = options?.safetyMarginM ?? 0;
  const ladderScale = options?.ladderLevel ? LADDER_SCALE[options.ladderLevel] : 1.0;

  if (
    !pose ||
    !Number.isFinite(pose.xM) ||
    !Number.isFinite(pose.yM) ||
    !Number.isFinite(pose.headingRad)
  ) {
    return {
      allowed: false,
      inBounds: false,
      violatesSafety: true,
      violations: [{ kind: 'INVALID_POSE', message: '机器人位姿包含非有限数值（NaN/Infinity）' }],
      centerZone: null,
      occupiedZones: [],
      occupiedKinds: [],
      minSafetyClearanceM: 0,
      zoneMaxSpeedMps: 0,
      ladderScale,
      effectiveMaxSpeedMps: 0,
      speedLimited: true,
      usedLegacyFallback: config === undefined,
    };
  }

  const corners = obbPolygonCorners(pose, footprint);
  const obbArea = footprint.lengthM * footprint.widthM;
  const violations: StageZoneViolation[] = [];

  // 1. 舞台物理外框检查（四区与旧文件共用）
  const hx = stage.widthM / 2 + DIST_EPS;
  const hy = stage.depthM / 2 + DIST_EPS;
  const outOfStage = corners.some((c) => Math.abs(c.xM) > hx || Math.abs(c.yM) > hy);
  if (outOfStage) {
    violations.push({
      kind: 'OUT_OF_STAGE',
      message: `车身越出舞台边界 ±${(stage.widthM / 2).toFixed(2)}×±${(stage.depthM / 2).toFixed(2)}m`,
    });
  }

  // 兼容旧 show 文件：未配置四区时按舞台矩形围栏判定
  if (config === undefined) {
    const allowed = violations.length === 0;
    const baseZoneCap = !allowed ? 0 : mode === 'perimeter_check' ? DEFAULT_PERIMETER_SPEED_MPS : null;
    const eff = combineSpeedCaps(baseZoneCap, options?.robotMaxSpeedMps, ladderScale, allowed);
    return {
      allowed,
      inBounds: allowed,
      violatesSafety: false,
      violations,
      centerZone: null,
      occupiedZones: [],
      occupiedKinds: [],
      minSafetyClearanceM: Number.POSITIVE_INFINITY,
      zoneMaxSpeedMps: baseZoneCap,
      ladderScale,
      effectiveMaxSpeedMps: eff,
      speedLimited: !allowed || eff !== null,
      usedLegacyFallback: true,
    };
  }

  // 2. 安全区绝对禁入检查（精确 OBB 到安全区多边形/内洞距离 + 面积交集）
  const safetyZones = config.zones.filter((z) => z.kind === 'safety');
  let minSafetyClearanceM = Number.POSITIVE_INFINITY;
  let violatesSafety = false;
  const occupiedZones: StageZonePolygon[] = [];

  for (const sz of safetyZones) {
    const d = polygonDistanceToZone(corners, sz);
    const overlapArea = d <= DIST_EPS ? convexPolygonZoneIntersectionArea(corners, sz) : 0;
    const effectiveDist = overlapArea > 1e-9 ? 0 : d;
    if (effectiveDist < minSafetyClearanceM) minSafetyClearanceM = effectiveDist;
    if (effectiveDist <= safetyMarginM + DIST_EPS) {
      violatesSafety = true;
      occupiedZones.push(sz);
      violations.push({
        kind: 'SAFETY_ZONE_INTRUSION',
        zoneId: sz.id,
        message:
          effectiveDist <= DIST_EPS
            ? `车身触碰或越入安全区 ${sz.id}`
            : `车身距安全区 ${sz.id} 仅 ${effectiveDist.toFixed(3)}m < 安全余量 ${safetyMarginM.toFixed(3)}m`,
      });
    }
  }

  // 3. 计算车身 OBB 与非安全区的精确重叠面积，判定占用分区与覆盖完备性
  const allowedKinds = new Set<StageZoneKind>(
    mode === 'entry_exit' ? ['performance', 'interaction', 'entry-exit'] : ['performance', 'interaction'],
  );
  let coveredAllowedArea = 0;

  for (const z of config.zones) {
    if (z.kind === 'safety') continue;
    const overlapArea = convexPolygonZoneIntersectionArea(corners, z);
    if (overlapArea > 1e-6) {
      occupiedZones.push(z);
      if (allowedKinds.has(z.kind)) {
        coveredAllowedArea += overlapArea;
      } else if (z.kind === 'entry-exit' && mode !== 'entry_exit') {
        violations.push({
          kind: 'ENTRY_EXIT_IN_SHOW',
          zoneId: z.id,
          message:
            mode === 'perimeter_check'
              ? `巡边期间车身不得进入后台进退场区 ${z.id}（须留在表演区/互动区）`
              : `正常表演期间车身不得进入后台进退场区 ${z.id}`,
        });
      }
    }
  }

  // 若车身未完全被允许分区并集覆盖（含落入未划定空白区或跨出允许边界）→ 失效关闭
  if (obbArea - coveredAllowedArea > 1e-4 && !violatesSafety && !outOfStage) {
    const hasEntryExitOnly = violations.some((v) => v.kind === 'ENTRY_EXIT_IN_SHOW');
    if (!hasEntryExitOnly) {
      violations.push({
        kind: 'OUT_OF_ALLOWED_ZONES',
        message: `车身部分区域落于允许通行分区之外（未覆盖面积 ${(obbArea - coveredAllowedArea).toFixed(4)}m²）`,
      });
    }
  }

  occupiedZones.sort((a, b) => ZONE_PRIORITY[a.kind] - ZONE_PRIORITY[b.kind]);
  const occupiedKinds = [...new Set(occupiedZones.map((z) => z.kind))];
  const centerHits = classifyPointInZones({ xM: pose.xM, yM: pose.yM }, config);
  const centerZone = centerHits[0] ?? null;

  const allowed = violations.length === 0;
  let zoneMaxSpeedMps: number | null;
  if (!allowed) {
    zoneMaxSpeedMps = 0;
  } else {
    let minCap: number | null = null;
    for (const z of occupiedZones) {
      const cap = zoneOwnSpeedCapMps(z, config);
      if (cap !== null) {
        minCap = minCap === null ? cap : Math.min(minCap, cap);
      }
      if (mode === 'perimeter_check') {
        const zPerim =
          z.ruleOverride?.perimeterMaxSpeedMps ??
          config.rules?.[z.kind]?.perimeterMaxSpeedMps ??
          config.speedPolicy.perimeterMaxSpeedMps ??
          DEFAULT_PERIMETER_SPEED_MPS;
        minCap = minCap === null ? zPerim : Math.min(minCap, zPerim);
      }
    }
    if (mode === 'perimeter_check') {
      const perimCap = config.speedPolicy.perimeterMaxSpeedMps ?? DEFAULT_PERIMETER_SPEED_MPS;
      minCap = minCap === null ? perimCap : Math.min(minCap, perimCap);
    }
    zoneMaxSpeedMps = minCap;
  }

  const effectiveMaxSpeedMps = combineSpeedCaps(
    zoneMaxSpeedMps,
    options?.robotMaxSpeedMps,
    ladderScale,
    allowed,
  );

  return {
    allowed,
    inBounds: allowed,
    violatesSafety,
    violations,
    centerZone,
    occupiedZones,
    occupiedKinds,
    minSafetyClearanceM,
    zoneMaxSpeedMps,
    ladderScale,
    effectiveMaxSpeedMps,
    speedLimited: !allowed || zoneMaxSpeedMps !== null || ladderScale < 1,
    usedLegacyFallback: false,
  };
}

function combineSpeedCaps(
  zoneCap: number | null,
  robotMaxSpeedMps: number | undefined,
  ladderScale: number,
  allowed: boolean,
): number | null {
  if (!allowed || zoneCap === 0) return 0;
  let cap: number | null = zoneCap;
  if (robotMaxSpeedMps !== undefined && Number.isFinite(robotMaxSpeedMps) && robotMaxSpeedMps >= 0) {
    cap = cap === null ? robotMaxSpeedMps : Math.min(cap, robotMaxSpeedMps);
  }
  if (cap === null) return null;
  return cap * ladderScale;
}

/** 快捷查询某位姿下的有效速度上限（m/s；禁行返回 0，无上限返回 null） */
export function zoneSpeedLimitMps(
  pose: RobotPose2D,
  config: StageZoneConfig | undefined,
  options?: EvaluatePoseOptions,
): number | null {
  return evaluateRobotPoseInZones(pose, config, options).effectiveMaxSpeedMps;
}

function normalizeAngleDelta(fromRad: number, toRad: number): number {
  let d = toRad - fromRad;
  while (d > Math.PI) d -= 2 * Math.PI;
  while (d < -Math.PI) d += 2 * Math.PI;
  return d;
}

/**
 * 评估单机整条路径在舞台四区内的越界、安全区侵入、转向甩尾与分段限速合规性。
 * - 默认开启转向扫描（checkCornerRotation=true），拦截“直线安全但原地/拐角旋转时保险杠甩入安全区”的反例。
 */
export function evaluatePathInZones(
  path: RobotShowPath,
  config: StageZoneConfig | undefined,
  options?: EvaluatePathOptions,
): PathZoneEvaluation {
  const sampleStepM = options?.sampleStepM ?? 0.05;
  const checkCornerRotation = options?.checkCornerRotation ?? true;
  const cornerStepRad = options?.cornerRotationStepRad ?? Math.PI / 18;
  const baseMode = options?.mode ?? 'show';
  const allowTransit = options?.allowEntryExitTransit ?? false;

  const violations: PathZoneViolation[] = [];
  const entered = new Set<StageZoneKind>();
  let minSafetyClearanceM = Number.POSITIVE_INFINITY;
  let maxObservedSpeedMps = 0;
  let usedLegacyFallback = config === undefined;

  const wps = path.waypoints;
  if (wps.length === 0) {
    return {
      robot: path.robot,
      ok: false,
      violations: [
        {
          robot: path.robot,
          tShowUs: 0,
          xM: Number.NaN,
          yM: Number.NaN,
          headingRad: Number.NaN,
          kind: 'INVALID_POSE',
          message: `机器人 ${path.robot} 路径无航点`,
          safetyClearanceM: 0,
        },
      ],
      minSafetyClearanceM: 0,
      maxObservedSpeedMps: 0,
      enteredZones: [],
      usedLegacyFallback,
    };
  }

  const recordSample = (
    pose: RobotPose2D,
    tShowUs: number,
    segSpeedMps: number | null,
    sampleMode: StageOperationMode,
  ): void => {
    const ev = evaluateRobotPoseInZones(pose, config, { ...options, mode: sampleMode });
    usedLegacyFallback = ev.usedLegacyFallback;
    if (ev.minSafetyClearanceM < minSafetyClearanceM) {
      minSafetyClearanceM = ev.minSafetyClearanceM;
    }
    for (const k of ev.occupiedKinds) entered.add(k);
    for (const v of ev.violations) {
      violations.push({
        ...v,
        robot: path.robot,
        tShowUs,
        xM: pose.xM,
        yM: pose.yM,
        headingRad: pose.headingRad,
        safetyClearanceM: ev.minSafetyClearanceM,
      });
    }
    // 巡边过渡段仍须受巡边低速上限约束
    let speedLimit = ev.effectiveMaxSpeedMps;
    if (ev.allowed && baseMode === 'perimeter_check' && sampleMode === 'entry_exit' && config) {
      const pCap = (config.speedPolicy.perimeterMaxSpeedMps ?? DEFAULT_PERIMETER_SPEED_MPS) * ev.ladderScale;
      speedLimit = speedLimit === null ? pCap : Math.min(speedLimit, pCap);
    }
    if (segSpeedMps !== null && ev.allowed) {
      if (!Number.isFinite(segSpeedMps)) {
        violations.push({
          robot: path.robot,
          tShowUs,
          xM: pose.xM,
          yM: pose.yM,
          headingRad: pose.headingRad,
          kind: 'SPEED_LIMIT_EXCEEDED',
          message: '零时长位移产生无穷大速度（时间戳非法）',
          safetyClearanceM: ev.minSafetyClearanceM,
          actualSpeedMps: segSpeedMps,
          maxSpeedMps: speedLimit ?? undefined,
        });
      } else if (speedLimit !== null && segSpeedMps > speedLimit + 1e-3) {
        violations.push({
          robot: path.robot,
          tShowUs,
          xM: pose.xM,
          yM: pose.yM,
          headingRad: pose.headingRad,
          kind: 'SPEED_LIMIT_EXCEEDED',
          message: `速度 ${segSpeedMps.toFixed(3)}m/s 超出分区/模式上限 ${speedLimit.toFixed(3)}m/s`,
          safetyClearanceM: ev.minSafetyClearanceM,
          actualSpeedMps: segSpeedMps,
          maxSpeedMps: speedLimit,
        });
      }
    }
  };

  // 首航点静态姿态检查
  const firstWp = wps[0]!;
  recordSample(
    firstWp,
    firstWp.tShowUs,
    null,
    allowTransit ? 'entry_exit' : baseMode,
  );

  let prevHeading = firstWp.headingRad;

  for (let i = 1; i < wps.length; i++) {
    const a = wps[i - 1]!;
    const b = wps[i]!;
    const dtUs = b.tShowUs - a.tShowUs;
    const segDist = Math.hypot(b.xM - a.xM, b.yM - a.yM);

    if (dtUs < 0) {
      violations.push({
        robot: path.robot,
        tShowUs: b.tShowUs,
        xM: b.xM,
        yM: b.yM,
        headingRad: b.headingRad,
        kind: 'NON_MONOTONIC_TIME',
        message: `航点 #${i} 时间倒流（${b.tShowUs} < ${a.tShowUs}）`,
        safetyClearanceM: minSafetyClearanceM,
      });
    }

    const segSpeedMps =
      dtUs > 0 ? segDist / (dtUs / 1e6) : segDist > DIST_EPS ? Number.POSITIVE_INFINITY : 0;
    if (Number.isFinite(segSpeedMps) && segSpeedMps > maxObservedSpeedMps) {
      maxObservedSpeedMps = segSpeedMps;
    } else if (!Number.isFinite(segSpeedMps)) {
      maxObservedSpeedMps = Number.POSITIVE_INFINITY;
    }

    const entryExitZones = config ? config.zones.filter((z) => z.kind === 'entry-exit') : [];
    const touchesEntryExit = (p: Point2D): boolean =>
      entryExitZones.some((z) => pointInStageZone(p, z, true));
    const segHeading = segDist > DIST_EPS ? Math.atan2(b.yM - a.yM, b.xM - a.xM) : b.headingRad;
    const segMode: StageOperationMode =
      allowTransit && (i === 1 || i === wps.length - 1 || touchesEntryExit(a) || touchesEntryExit(b))
        ? 'entry_exit'
        : baseMode;

    // 航点 a 处转向扫角检查（prevHeading → segHeading）
    if (checkCornerRotation && Number.isFinite(prevHeading) && Number.isFinite(segHeading)) {
      const delta = normalizeAngleDelta(prevHeading, segHeading);
      if (Math.abs(delta) > 1e-4) {
        const rotSteps = Math.max(2, Math.ceil(Math.abs(delta) / cornerStepRad));
        for (let k = 1; k <= rotSteps; k++) {
          recordSample(
            { xM: a.xM, yM: a.yM, headingRad: prevHeading + (delta * k) / rotSteps },
            a.tShowUs,
            null,
            segMode,
          );
        }
      }
    }

    // 沿段均匀空间采样
    const steps = Math.max(1, Math.ceil(segDist / sampleStepM));
    for (let s = 1; s <= steps; s++) {
      const f = s / steps;
      const xM = a.xM + (b.xM - a.xM) * f;
      const yM = a.yM + (b.yM - a.yM) * f;
      const tShowUs = Math.round(a.tShowUs + dtUs * f);
      const headingRad = s === steps && i === wps.length - 1 ? b.headingRad : segHeading;
      recordSample({ xM, yM, headingRad }, tShowUs, segSpeedMps, segMode);
    }

    // 末航点姿态若与末段航向不同，补检末点转向
    if (checkCornerRotation && i === wps.length - 1 && Number.isFinite(b.headingRad)) {
      const endDelta = normalizeAngleDelta(segHeading, b.headingRad);
      if (Math.abs(endDelta) > 1e-4) {
        const rotSteps = Math.max(2, Math.ceil(Math.abs(endDelta) / cornerStepRad));
        for (let k = 1; k <= rotSteps; k++) {
          recordSample(
            { xM: b.xM, yM: b.yM, headingRad: segHeading + (endDelta * k) / rotSteps },
            b.tShowUs,
            null,
            segMode,
          );
        }
      }
    }

    prevHeading = segHeading;
  }

  return {
    robot: path.robot,
    ok: violations.length === 0,
    violations,
    minSafetyClearanceM,
    maxObservedSpeedMps,
    enteredZones: [...entered],
    usedLegacyFallback,
  };
}

/** 评估整场 Show 的所有机器人路径在四区内的合规性（兼容无 stageZones 的旧 Show） */
export function evaluateShowInZones(
  show: Show,
  config?: StageZoneConfig,
  options?: EvaluatePathOptions,
): ShowZoneEvaluation {
  const effectiveConfig = config ?? show.stageZones;
  const robots = show.paths.map((p) => evaluatePathInZones(p, effectiveConfig, options));
  const violations = robots.flatMap((r) => r.violations);
  const minSafetyClearanceM = robots.reduce(
    (m, r) => Math.min(m, r.minSafetyClearanceM),
    Number.POSITIVE_INFINITY,
  );
  return {
    showId: show.id,
    ok: robots.every((r) => r.ok),
    robots,
    violations,
    minSafetyClearanceM,
    usedLegacyFallback: effectiveConfig === undefined,
  };
}
