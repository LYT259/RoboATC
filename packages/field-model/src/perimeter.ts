/**
 * perimeter —— 沿安全区内边界在表演区/互动区一侧生成开演前低速巡边路径，并校验车身全程不越入安全区（§10.24 / §10.26）。
 *
 * 取代旧版“仅按舞台长宽内缩 0.3m 的默认矩形”：
 *  1. 合并表演区与互动区提取精确外缘（即安全区内边界在可通行一侧的几何轮廓）；
 *  2. 按机器人底盘外接圆半径 + 额外安全裕度做精确向内缩进（凸角斜接、凹角外切圆弧 + 全局自交裁剪），
 *     支持矩形、多段条带安全区、封闭环形安全区（带内洞）以及 L 形/切角/带后台缺口的非矩形舞台；
 *  3. 按巡边低速上限（及互动区更严限速）生成单调时间戳路径，可选从后台进退场区安全接驳往返；
 *  4. 独立执行全车身 OBB + 拐角转向扫角校验，任何越入安全区或超速路径一律拒绝（fail-closed）。
 */
import {
  LADDER_SCALE,
  createStageZoneRules,
  type LadderLevel,
  type RobotId,
  type StageOperationMode,
  type StageZoneConfig,
  type StageZonePolygon,
} from '@roboatc/show-protocol';
import type { FieldMap, RobotFootprint, RobotShowPath, StageConfig, Waypoint } from './index.ts';
import { DEFAULT_FOOTPRINT } from './index.ts';
import {
  DEFAULT_PERIMETER_CLEARANCE_M,
  DEFAULT_PERIMETER_SPEED_MPS,
  createDefaultStageZones,
  ensureOrientation,
  evaluatePathInZones,
  evaluateRobotPoseInZones,
  pointInSimplePolygon,
  pointInStageZone,
  pointToSegmentDist,
  polygonSignedArea,
  robotCircumradiusM,
  segmentToSegmentDist,
  simplifyRing,
  unionDisjointPolygonsBoundary,
  validateStageZones,
  type PathZoneEvaluation,
  type PathZoneViolation,
  type Point2D,
  type Polygon2D,
} from './stageZones.ts';

export interface PerimeterPathOptions {
  /** 显式舞台四区配置（优先于 FieldMap.stageZones；均缺省时按舞台尺寸构建默认四区） */
  stageZones?: StageZoneConfig;
  /** 机器人底盘尺寸（默认 DEFAULT_FOOTPRINT 0.9×0.8m） */
  footprint?: RobotFootprint;
  /** 车身外接圆包络之外距安全区内边界的额外安全裕度（米，默认取 stageZones.perimeterClearanceM ?? DEFAULT_PERIMETER_CLEARANCE_M = 0.15） */
  clearanceMarginM?: number;
  /** 开演前巡边速度上限（m/s；默认取 stageZones.speedPolicy.perimeterMaxSpeedMps ?? 0.5） */
  maxSpeedMps?: number;
  /** 巡边航点空间采样步长（米，默认 0.25） */
  sampleStepM?: number;
  /** 可选指定各车出发/归位点（例如后台进退场区内位置）；缺省沿安全内环均匀错开分布 */
  startPositions?: ReadonlyMap<RobotId, Point2D>;
  /** 生成后是否执行独立全车身安全校验并遇违例抛错（默认 true） */
  verifySafety?: boolean;
  /** 可选安全阶梯档位（传入时校验同时套用阶梯限速倍率） */
  ladderLevel?: LadderLevel;
}

export interface VerifyPerimeterOptions {
  stage: StageConfig;
  footprint?: RobotFootprint;
  /** 巡边低速上限（m/s；默认取 stageZones.speedPolicy.perimeterMaxSpeedMps ?? 0.5） */
  maxSpeedMps?: number;
  /** 要求的车身 OBB 距安全区最小净距（米，默认 0：绝不触碰或侵入） */
  minClearanceM?: number;
  /** 是否允许首尾接送段途经后台进退场区（默认 false：纯巡边闭环须全程留在表演区/互动区） */
  allowEntryExitTransit?: boolean;
  /** 是否要求巡边闭环回到出发点（默认 true） */
  requireClosedLoop?: boolean;
  /** 首尾归位容差（米，默认 0.05） */
  closureToleranceM?: number;
  sampleStepM?: number;
  ladderLevel?: LadderLevel;
}

export interface PerimeterRobotVerification {
  robot: RobotId;
  ok: boolean;
  closedLoop: boolean;
  minSafetyClearanceM: number;
  maxObservedSpeedMps: number;
  pathEvaluation: PathZoneEvaluation;
  extraErrors: string[];
}

export interface PerimeterVerificationReport {
  ok: boolean;
  robots: PerimeterRobotVerification[];
  violations: PathZoneViolation[];
  errors: string[];
  minSafetyClearanceM: number;
}

export interface PerimeterGenerationResult {
  paths: RobotShowPath[];
  /** 使用的四区配置（显式传入或按舞台默认生成） */
  stageZones: StageZoneConfig;
  /** 表演区∪互动区外缘（安全区内侧边界，CCW） */
  innerBoundary: Point2D[];
  /** 按外接圆半径 + 安全裕度向内缩进后的巡边基准闭环（CCW） */
  centerlineLoop: Point2D[];
  /** 实际应用的巡边速度上限（m/s） */
  maxSpeedMps: number;
  /** 中心到安全区边界的最小设计缩进（米） */
  insetM: number;
  /** 独立全车身安全校验报告 */
  verification: PerimeterVerificationReport;
}

const EPS = 1e-9;
const SNAP_EPS = 1e-5;
const AREA_EPS = 1e-4;

function isFieldMapInput(stageOrMap: StageConfig | FieldMap): stageOrMap is FieldMap {
  return 'sizeM' in stageOrMap && typeof stageOrMap.sizeM === 'object' && stageOrMap.sizeM !== null;
}

function resolveStageConfig(stageOrMap: StageConfig | FieldMap): StageConfig {
  return isFieldMapInput(stageOrMap) ? stageOrMap.sizeM : stageOrMap;
}

function distPt(a: Point2D, b: Point2D): number {
  return Math.hypot(a.xM - b.xM, a.yM - b.yM);
}

interface Segment2D {
  a: Point2D;
  b: Point2D;
}

/** 计算两线段交点参数（若共线重叠则把对方端点投影参数写入对应数组） */
function collectSegmentPairSplits(
  s1: Segment2D,
  s2: Segment2D,
  splits1: number[],
  splits2: number[],
): void {
  const dx1 = s1.b.xM - s1.a.xM;
  const dy1 = s1.b.yM - s1.a.yM;
  const dx2 = s2.b.xM - s2.a.xM;
  const dy2 = s2.b.yM - s2.a.yM;
  const len1Sq = dx1 * dx1 + dy1 * dy1;
  const len2Sq = dx2 * dx2 + dy2 * dy2;
  if (len1Sq <= EPS * EPS || len2Sq <= EPS * EPS) return;

  const denom = dx1 * dy2 - dy1 * dx2;
  const scale = Math.sqrt(len1Sq * len2Sq);

  if (Math.abs(denom) <= 1e-10 * scale) {
    // 平行或共线：若共线则将落在对方线段上的端点投影为切分点
    if (pointToSegmentDist(s2.a, s1.a, s1.b) <= SNAP_EPS) {
      const t = ((s2.a.xM - s1.a.xM) * dx1 + (s2.a.yM - s1.a.yM) * dy1) / len1Sq;
      if (t > 1e-6 && t < 1 - 1e-6) splits1.push(t);
    }
    if (pointToSegmentDist(s2.b, s1.a, s1.b) <= SNAP_EPS) {
      const t = ((s2.b.xM - s1.a.xM) * dx1 + (s2.b.yM - s1.a.yM) * dy1) / len1Sq;
      if (t > 1e-6 && t < 1 - 1e-6) splits1.push(t);
    }
    if (pointToSegmentDist(s1.a, s2.a, s2.b) <= SNAP_EPS) {
      const u = ((s1.a.xM - s2.a.xM) * dx2 + (s1.a.yM - s2.a.yM) * dy2) / len2Sq;
      if (u > 1e-6 && u < 1 - 1e-6) splits2.push(u);
    }
    if (pointToSegmentDist(s1.b, s2.a, s2.b) <= SNAP_EPS) {
      const u = ((s1.b.xM - s2.a.xM) * dx2 + (s1.b.yM - s2.a.yM) * dy2) / len2Sq;
      if (u > 1e-6 && u < 1 - 1e-6) splits2.push(u);
    }
    return;
  }

  const rx = s2.a.xM - s1.a.xM;
  const ry = s2.a.yM - s1.a.yM;
  const t = (rx * dy2 - ry * dx2) / denom;
  const u = (rx * dy1 - ry * dx1) / denom;

  if (t >= -1e-7 && t <= 1 + 1e-7 && u >= -1e-7 && u <= 1 + 1e-7) {
    const tc = Math.max(0, Math.min(1, t));
    const uc = Math.max(0, Math.min(1, u));
    if (tc > 1e-6 && tc < 1 - 1e-6) splits1.push(tc);
    if (uc > 1e-6 && uc < 1 - 1e-6) splits2.push(uc);
  }
}

/** 构造单个环（CCW 外环或 CW 内洞）向左侧偏移 d 的候选折线段集合（凹角采用无欠切外切圆弧） */
function buildOffsetCandidatesForRing(ring: Polygon2D, d: number): Segment2D[] {
  const pts = simplifyRing(ring);
  const n = pts.length;
  if (n < 3) return [];

  const tangents: Array<{ x: number; y: number }> = [];
  const normals: Array<{ x: number; y: number }> = [];
  for (let i = 0; i < n; i++) {
    const a = pts[i]!;
    const b = pts[(i + 1) % n]!;
    const len = distPt(a, b);
    const tx = (b.xM - a.xM) / len;
    const ty = (b.yM - a.yM) / len;
    tangents.push({ x: tx, y: ty });
    // 左侧单位法向：CCW 外环指向内部，CW 内洞指向外部（即离开洞进入可通行区）
    normals.push({ x: -ty, y: tx });
  }

  // 每个顶点的凹角外切圆弧数据（仅凹角存在）
  const reflexArcs: Array<Point2D[] | null> = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    const prevT = tangents[(i - 1 + n) % n]!;
    const nextT = tangents[i]!;
    const turn = prevT.x * nextT.y - prevT.y * nextT.x;
    if (turn < -1e-7) {
      const prevN = normals[(i - 1 + n) % n]!;
      const nextN = normals[i]!;
      const theta0 = Math.atan2(prevN.y, prevN.x);
      const theta1 = Math.atan2(nextN.y, nextN.x);
      let sweep = theta0 - theta1;
      while (sweep <= 0) sweep += 2 * Math.PI;
      while (sweep > 2 * Math.PI) sweep -= 2 * Math.PI;

      const steps = Math.max(2, Math.ceil(sweep / (Math.PI / 12)));
      const halfStep = sweep / (2 * steps);
      const rCorner = d / Math.cos(halfStep);
      const v = pts[i]!;
      const corners: Point2D[] = [];
      for (let j = 0; j < steps; j++) {
        const midAng = theta0 - ((j + 0.5) / steps) * sweep;
        corners.push({
          xM: v.xM + rCorner * Math.cos(midAng),
          yM: v.yM + rCorner * Math.sin(midAng),
        });
      }
      reflexArcs[i] = corners;
    }
  }

  const segs: Segment2D[] = [];
  for (let i = 0; i < n; i++) {
    const vStart = pts[i]!;
    const vEnd = pts[(i + 1) % n]!;
    const normal = normals[i]!;
    const startArc = reflexArcs[i];
    const endArc = reflexArcs[(i + 1) % n];

    // 若端点是凹角，偏移线段无缝接到对应外切圆弧的端点；若为凸角则取完整未截断偏移端点
    const a: Point2D = startArc
      ? startArc[startArc.length - 1]!
      : { xM: vStart.xM + d * normal.x, yM: vStart.yM + d * normal.y };
    const b: Point2D = endArc
      ? endArc[0]!
      : { xM: vEnd.xM + d * normal.x, yM: vEnd.yM + d * normal.y };

    if (distPt(a, b) > SNAP_EPS) {
      segs.push({ a, b });
    }
    if (endArc) {
      for (let j = 0; j + 1 < endArc.length; j++) {
        if (distPt(endArc[j]!, endArc[j + 1]!) > SNAP_EPS) {
          segs.push({ a: endArc[j]!, b: endArc[j + 1]! });
        }
      }
    }
  }

  return segs;
}

/** 线段到多边形边集的最短距离 */
function segmentToRingsDist(a: Point2D, b: Point2D, rings: readonly Polygon2D[]): number {
  let minD = Number.POSITIVE_INFINITY;
  for (const ring of rings) {
    const n = ring.length;
    for (let i = 0; i < n; i++) {
      const d = segmentToSegmentDist(a, b, ring[i]!, ring[(i + 1) % n]!);
      if (d < minD) minD = d;
      if (minD <= 0) return 0;
    }
  }
  return minD;
}

/** 线段到安全区集合的最短距离 */
function segmentToSafetyZonesDist(a: Point2D, b: Point2D, safetyZones: readonly StageZonePolygon[]): number {
  let minD = Number.POSITIVE_INFINITY;
  for (const sz of safetyZones) {
    if (pointInStageZone(a, sz, true) || pointInStageZone(b, sz, true)) return 0;
    const rings = sz.holes && sz.holes.length > 0 ? [sz.polygon, ...sz.holes] : [sz.polygon];
    const d = segmentToRingsDist(a, b, rings);
    if (d < minD) minD = d;
    if (minD <= 0) return 0;
  }
  return minD;
}

/**
 * 精确计算带可选内洞的可通行多边形向内缩进 d 后的有效闭合巡边中心环（CCW）。
 * 通过“偏移边 + 凹角外切圆弧 → 全局两两求交切分 → 按精确距离与内外包含剪枝 → 平面有向环追踪”
 * 自动消除浅凹槽/窄通道造成的自交反转环，过窄区域自然剪空并失败关闭。
 */
export function computeInsetPerimeterLoop(
  outerCCW: Polygon2D,
  interiorHolesCW: readonly Polygon2D[],
  safetyZones: readonly StageZonePolygon[],
  insetM: number,
): Point2D[] | null {
  if (!(insetM > 0 && Number.isFinite(insetM))) return null;

  const candidates: Segment2D[] = [
    ...buildOffsetCandidatesForRing(outerCCW, insetM),
  ];
  for (const hole of interiorHolesCW) {
    candidates.push(...buildOffsetCandidatesForRing(hole, insetM));
  }
  if (candidates.length < 3) return null;

  // 1. 全局两两求交切分
  const splitParams: number[][] = candidates.map(() => [0, 1]);
  for (let i = 0; i < candidates.length; i++) {
    for (let j = i + 1; j < candidates.length; j++) {
      collectSegmentPairSplits(candidates[i]!, candidates[j]!, splitParams[i]!, splitParams[j]!);
    }
  }

  // 2. 切分并按精确距离与包含条件剪枝（容差 1.5e-4m 仅防浮点边界抖动）
  const boundaryRings: Polygon2D[] = [outerCCW, ...interiorHolesCW];
  const minAllowedDist = insetM - 1.5e-4;
  const kept: Segment2D[] = [];

  for (let i = 0; i < candidates.length; i++) {
    const seg = candidates[i]!;
    const ts = splitParams[i]!.sort((u, v) => u - v);
    for (let k = 0; k + 1 < ts.length; k++) {
      const t0 = ts[k]!;
      const t1 = ts[k + 1]!;
      if (t1 - t0 <= 1e-6) continue;
      const a: Point2D = {
        xM: seg.a.xM + t0 * (seg.b.xM - seg.a.xM),
        yM: seg.a.yM + t0 * (seg.b.yM - seg.a.yM),
      };
      const b: Point2D = {
        xM: seg.a.xM + t1 * (seg.b.xM - seg.a.xM),
        yM: seg.a.yM + t1 * (seg.b.yM - seg.a.yM),
      };
      if (distPt(a, b) <= SNAP_EPS) continue;

      const mid: Point2D = { xM: (a.xM + b.xM) / 2, yM: (a.yM + b.yM) / 2 };
      if (!pointInSimplePolygon(mid, outerCCW, false)) continue;
      let inHole = false;
      for (const h of interiorHolesCW) {
        if (pointInSimplePolygon(mid, h, true)) {
          inHole = true;
          break;
        }
      }
      if (inHole) continue;

      if (segmentToRingsDist(a, b, boundaryRings) < minAllowedDist) continue;
      if (segmentToSafetyZonesDist(a, b, safetyZones) < minAllowedDist) continue;
      kept.push({ a, b });
    }
  }

  if (kept.length < 3) return null;

  // 3. 节点归并 + 去除死端毛刺 + 平面有向环追踪
  const nodes: Point2D[] = [];
  const intern = (p: Point2D): number => {
    for (let i = 0; i < nodes.length; i++) {
      if (distPt(nodes[i]!, p) <= 2e-4) return i;
    }
    nodes.push({ xM: p.xM, yM: p.yM });
    return nodes.length - 1;
  };

  interface DirEdge {
    from: number;
    to: number;
    used: boolean;
  }
  const edgeKeys = new Set<string>();
  let edges: DirEdge[] = [];
  for (const s of kept) {
    const u = intern(s.a);
    const v = intern(s.b);
    if (u === v) continue;
    const key = `${u}->${v}`;
    if (edgeKeys.has(key)) continue;
    edgeKeys.add(key);
    edges.push({ from: u, to: v, used: false });
  }

  // 迭代剪除入度或出度为 0 的悬挂边
  let pruned = true;
  while (pruned) {
    pruned = false;
    const inDeg = new Map<number, number>();
    const outDeg = new Map<number, number>();
    for (const e of edges) {
      outDeg.set(e.from, (outDeg.get(e.from) ?? 0) + 1);
      inDeg.set(e.to, (inDeg.get(e.to) ?? 0) + 1);
    }
    const next = edges.filter((e) => (inDeg.get(e.from) ?? 0) > 0 && (outDeg.get(e.to) ?? 0) > 0);
    if (next.length !== edges.length) {
      edges = next;
      pruned = true;
    }
  }
  if (edges.length < 3) return null;

  const outByNode = new Map<number, DirEdge[]>();
  for (const e of edges) {
    const list = outByNode.get(e.from);
    if (list) list.push(e);
    else outByNode.set(e.from, [e]);
  }

  const cycles: Point2D[][] = [];
  for (const start of edges) {
    if (start.used) continue;
    const pts: Point2D[] = [];
    let curr: DirEdge | undefined = start;
    let guard = edges.length + 2;
    let closed = false;
    while (curr && !curr.used && guard-- > 0) {
      curr.used = true;
      pts.push(nodes[curr.from]!);
      if (curr.to === start.from) {
        closed = true;
        break;
      }
      const cands: DirEdge[] = (outByNode.get(curr.to) ?? []).filter((e) => !e.used);
      if (cands.length === 0) break;
      if (cands.length === 1) {
        curr = cands[0]!;
      } else {
        // 紧贴最左转（相对反向入边顺时针最小角）保持 CCW 简单闭环
        const prevPt = nodes[curr.from]!;
        const currPt = nodes[curr.to]!;
        const backAng = Math.atan2(prevPt.yM - currPt.yM, prevPt.xM - currPt.xM);
        let best = cands[0]!;
        let bestTurn = Number.POSITIVE_INFINITY;
        for (const cand of cands) {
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
    if (!closed) continue;
    const simplified = simplifyRing(pts);
    if (simplified.length >= 3 && polygonSignedArea(simplified) > AREA_EPS) {
      cycles.push(simplified);
    }
  }

  if (cycles.length === 0) return null;
  cycles.sort((a, b) => polygonSignedArea(b) - polygonSignedArea(a));
  return cycles[0]!;
}

/** 逐边加密闭环采样（严格保留每个拐角顶点，绝不切角削减安全净距） */
function sampleClosedLoopPreservingCorners(loop: Polygon2D, sampleStepM: number): Point2D[] {
  const out: Point2D[] = [];
  const n = loop.length;
  for (let i = 0; i < n; i++) {
    const a = loop[i]!;
    const b = loop[(i + 1) % n]!;
    const len = distPt(a, b);
    const steps = Math.max(1, Math.ceil(len / sampleStepM));
    for (let k = 0; k < steps; k++) {
      const f = k / steps;
      out.push({ xM: a.xM + (b.xM - a.xM) * f, yM: a.yM + (b.yM - a.yM) * f });
    }
  }
  return out;
}

/** 检查线段是否可作为安全的接驳段（从出发点/进退场区安全驶入巡边闭环） */
function isConnectorSegmentSafe(
  from: Point2D,
  to: Point2D,
  stageZones: StageZoneConfig,
  stage: StageConfig,
  footprint: RobotFootprint,
  minClearanceM: number,
): boolean {
  const d = distPt(from, to);
  const heading = d > EPS ? Math.atan2(to.yM - from.yM, to.xM - from.xM) : 0;
  const steps = Math.max(2, Math.ceil(d / 0.05));
  for (let s = 0; s <= steps; s++) {
    const f = s / steps;
    const xM = from.xM + (to.xM - from.xM) * f;
    const yM = from.yM + (to.yM - from.yM) * f;
    const ev = evaluateRobotPoseInZones({ xM, yM, headingRad: heading }, stageZones, {
      stage,
      footprint,
      mode: 'entry_exit',
      safetyMarginM: minClearanceM,
    });
    if (!ev.allowed) return false;
  }
  // 同时检查接驳端点的转向安全（避免接驳后转入闭环时甩尾）
  const endAngles = [0, Math.PI / 4, Math.PI / 2, (3 * Math.PI) / 4];
  for (const ang of endAngles) {
    for (const pt of [from, to]) {
      const ev = evaluateRobotPoseInZones({ xM: pt.xM, yM: pt.yM, headingRad: ang }, stageZones, {
        stage,
        footprint,
        mode: 'entry_exit',
        safetyMarginM: minClearanceM,
      });
      if (!ev.allowed) return false;
    }
  }
  return true;
}

/** 寻找从指定出发点到巡边闭环的安全接驳入口（优先直连，受阻时尝试两段折线） */
function findSafeEntryConnector(
  startPt: Point2D,
  ringPts: readonly Point2D[],
  stageZones: StageZoneConfig,
  stage: StageConfig,
  footprint: RobotFootprint,
): { entryIdx: number; waypointsToEntry: Point2D[] } | null {
  const indexed = ringPts
    .map((p, idx) => ({ idx, p, d: distPt(startPt, p) }))
    .sort((a, b) => a.d - b.d);

  // 1. 优先尝试直接直线接驳到最近的闭环安全点
  for (const cand of indexed) {
    if (isConnectorSegmentSafe(startPt, cand.p, stageZones, stage, footprint, 0)) {
      return { entryIdx: cand.idx, waypointsToEntry: [startPt] };
    }
  }

  // 2. 受阻时尝试经由巡边闭环中继点或表演区中心两段绕行
  const relays: Point2D[] = [];
  for (let i = 0; i < indexed.length; i += Math.max(1, Math.floor(indexed.length / 16))) {
    relays.push(indexed[i]!.p);
  }
  for (const z of stageZones.zones) {
    if (z.kind === 'performance' || z.kind === 'interaction') {
      const cx = z.polygon.reduce((s, p) => s + p.xM, 0) / z.polygon.length;
      const cy = z.polygon.reduce((s, p) => s + p.yM, 0) / z.polygon.length;
      relays.push({ xM: cx, yM: cy });
    }
  }
  for (const relay of relays) {
    if (!isConnectorSegmentSafe(startPt, relay, stageZones, stage, footprint, 0)) continue;
    for (const cand of indexed.slice(0, Math.min(24, indexed.length))) {
      if (isConnectorSegmentSafe(relay, cand.p, stageZones, stage, footprint, 0)) {
        return { entryIdx: cand.idx, waypointsToEntry: [startPt, relay] };
      }
    }
  }

  return null;
}

/** 计算给定点列对应的巡边时间戳与航向（遵循巡边低速上限、互动区更严限速与安全阶梯缩放） */
function buildTimedPerimeterPath(
  robot: RobotId,
  points: readonly Point2D[],
  stageZones: StageZoneConfig,
  stage: StageConfig,
  footprint: RobotFootprint,
  maxSpeedMps: number,
  ladderScale: number,
  isTransitSegment: (segIdx: number) => boolean,
): RobotShowPath {
  const waypoints: Waypoint[] = [];
  let tUs = 0;

  for (let i = 0; i < points.length; i++) {
    const curr = points[i]!;
    if (i > 0) {
      const prev = points[i - 1]!;
      const d = distPt(prev, curr);
      const segHeading = d > EPS ? Math.atan2(curr.yM - prev.yM, curr.xM - prev.xM) : 0;
      const mid: Point2D = { xM: (prev.xM + curr.xM) / 2, yM: (prev.yM + curr.yM) / 2 };
      const mode: StageOperationMode = isTransitSegment(i) ? 'entry_exit' : 'perimeter_check';

      // 取起点、中点、终点三处分区限速与巡边限速的最小值，再按安全阶梯倍率缩放（防互动区或 P1/P2 阶梯超速）
      let segSpeed = maxSpeedMps;
      for (const samplePt of [prev, mid, curr]) {
        const ev = evaluateRobotPoseInZones(
          { xM: samplePt.xM, yM: samplePt.yM, headingRad: segHeading },
          stageZones,
          { stage, footprint, mode },
        );
        if (ev.zoneMaxSpeedMps !== null && ev.zoneMaxSpeedMps > 0) {
          segSpeed = Math.min(segSpeed, ev.zoneMaxSpeedMps);
        }
      }
      segSpeed *= ladderScale;
      if (d > EPS) {
        const nextT = tUs + (d / segSpeed) * 1e6;
        tUs = Math.max(tUs + 1, nextT);
      }
    }

    let headingRad = 0;
    if (i + 1 < points.length) {
      const next = points[i + 1]!;
      if (distPt(curr, next) > EPS) {
        headingRad = Math.atan2(next.yM - curr.yM, next.xM - curr.xM);
      } else if (i > 0) {
        headingRad = waypoints[i - 1]!.headingRad;
      }
    } else if (i > 0) {
      const prev = points[i - 1]!;
      headingRad = distPt(prev, curr) > EPS ? Math.atan2(curr.yM - prev.yM, curr.xM - prev.xM) : waypoints[i - 1]!.headingRad;
    }

    waypoints.push({
      xM: curr.xM,
      yM: curr.yM,
      headingRad,
      tShowUs: Math.round(tUs),
    });
  }

  return { robot, waypoints };
}

/**
 * 独立校验单条巡边路径的安全性：
 *  - 全车身 OBB（含沿段密集采样与拐角转向扫角）全程绝不越入/触碰安全区；
 *  - 巡边闭环位于表演区或互动区（可选允许首尾接送段经过进退场区）；
 *  - 全程速度不超过巡边低速上限（即便在表演区全速区域也不提速）且不超过互动区限速；
 *  - 时间戳严格单调且闭环回到出发点。
 */
export function verifyPerimeterPath(
  path: RobotShowPath,
  stageZones: StageZoneConfig,
  options: VerifyPerimeterOptions,
): PerimeterRobotVerification {
  const maxSpeedMps = options.maxSpeedMps ?? stageZones.speedPolicy.perimeterMaxSpeedMps ?? DEFAULT_PERIMETER_SPEED_MPS;
  const effectivePolicy = {
    ...stageZones.speedPolicy,
    perimeterMaxSpeedMps: maxSpeedMps,
  };
  const effectiveConfig: StageZoneConfig = {
    ...stageZones,
    speedPolicy: effectivePolicy,
    rules: createStageZoneRules(effectivePolicy),
  };
  const extraErrors: string[] = [];
  const wps = path.waypoints;

  if (wps.length < 2) {
    extraErrors.push(`机器人 ${path.robot} 巡边路径航点不足（需 ≥ 2，当前 ${wps.length}）`);
  }

  let closedLoop = false;
  if (wps.length >= 2) {
    const first = wps[0]!;
    const last = wps[wps.length - 1]!;
    const gap = Math.hypot(last.xM - first.xM, last.yM - first.yM);
    const tol = options.closureToleranceM ?? 0.05;
    closedLoop = gap <= tol;
    if ((options.requireClosedLoop ?? true) && !closedLoop) {
      extraErrors.push(`机器人 ${path.robot} 巡边路径未回到出发点（首尾间距 ${gap.toFixed(3)}m > ${tol}m）`);
    }
  }

  const pathEvaluation = evaluatePathInZones(path, effectiveConfig, {
    stage: options.stage,
    footprint: options.footprint ?? DEFAULT_FOOTPRINT,
    mode: 'perimeter_check',
    safetyMarginM: options.minClearanceM ?? 0,
    sampleStepM: options.sampleStepM ?? 0.05,
    checkCornerRotation: true,
    allowEntryExitTransit: options.allowEntryExitTransit ?? false,
    ladderLevel: options.ladderLevel,
  });

  // 若安全区为空，巡边校验不能给绿灯（fail-closed）
  if (!stageZones.zones.some((z) => z.kind === 'safety')) {
    extraErrors.push('舞台分区缺少安全区（safety），无法确认巡边未越入安全区');
  }

  const ok = pathEvaluation.ok && extraErrors.length === 0;
  return {
    robot: path.robot,
    ok,
    closedLoop,
    minSafetyClearanceM: pathEvaluation.minSafetyClearanceM,
    maxObservedSpeedMps: pathEvaluation.maxObservedSpeedMps,
    pathEvaluation,
    extraErrors,
  };
}

/** 批量校验全队巡边路径 */
export function verifyPerimeterPaths(
  paths: readonly RobotShowPath[],
  stageZones: StageZoneConfig,
  options: VerifyPerimeterOptions,
): PerimeterVerificationReport {
  const robots = paths.map((p) => verifyPerimeterPath(p, stageZones, options));
  const violations = robots.flatMap((r) => r.pathEvaluation.violations);
  const errors = [
    ...robots.flatMap((r) => r.extraErrors),
    ...violations.map((v) => `R${v.robot} @${(v.tShowUs / 1e6).toFixed(2)}s: ${v.message}`),
  ];
  const minSafetyClearanceM = robots.reduce(
    (m, r) => Math.min(m, r.minSafetyClearanceM),
    Number.POSITIVE_INFINITY,
  );
  return {
    ok: robots.length > 0 && robots.every((r) => r.ok),
    robots,
    violations,
    errors,
    minSafetyClearanceM,
  };
}

/**
 * 沿安全区内边界在表演区/互动区一侧自动生成全队开演前低速巡边路径，并校验车身全程不越入安全区。
 *
 * - 支持传入 `StageZonesConfig`（经 `options.stageZones` 或 `FieldMap.stageZones`）；
 * - 兼容仅传入 `StageConfig` 或无 `stageZones` 的旧 `FieldMap`：按舞台尺寸自动构造标准四区，再沿安全区内边界生成；
 * - 若舞台可通行区域过窄、分区配置非法或指定出发点无法安全接驳，明确抛错（绝不静默输出越界路径）。
 */
export function generatePerimeterPaths(
  teams: readonly RobotId[],
  stageOrMap: StageConfig | FieldMap,
  options?: PerimeterPathOptions,
): PerimeterGenerationResult {
  const stage = resolveStageConfig(stageOrMap);
  const footprint = options?.footprint ?? DEFAULT_FOOTPRINT;
  const explicitZones = options?.stageZones ?? (isFieldMapInput(stageOrMap) ? stageOrMap.stageZones : undefined);
  const clearanceMarginM = options?.clearanceMarginM ?? explicitZones?.perimeterClearanceM ?? DEFAULT_PERIMETER_CLEARANCE_M;
  const sampleStepM = options?.sampleStepM ?? 0.25;

  if (!(clearanceMarginM >= 0 && Number.isFinite(clearanceMarginM))) {
    throw new Error(`巡边安全裕度非法：${clearanceMarginM}`);
  }
  if (!(sampleStepM > 0 && Number.isFinite(sampleStepM))) {
    throw new Error(`巡边采样步长非法：${sampleStepM}`);
  }

  const stageZones =
    explicitZones ??
    createDefaultStageZones(stage, {
      fieldMapId: isFieldMapInput(stageOrMap) ? stageOrMap.id : 'default-stage',
      perimeterClearanceM: clearanceMarginM,
    });

  const zoneIssues = validateStageZones(stageZones, { stage, requireAllFourKinds: false });
  if (zoneIssues.length > 0) {
    throw new Error(`舞台分区配置非法，无法生成巡边路径：${zoneIssues[0]!.message}`);
  }

  const safetyZones = stageZones.zones.filter((z) => z.kind === 'safety');
  const traversableZones = stageZones.zones.filter((z) => z.kind === 'performance' || z.kind === 'interaction');
  if (safetyZones.length === 0) {
    throw new Error('舞台分区缺少安全区（safety），无法按安全区内边界生成巡边路径');
  }
  if (traversableZones.length === 0) {
    throw new Error('舞台分区缺少表演区/互动区，无法生成巡边路径');
  }

  const maxSpeedMps = options?.maxSpeedMps ?? stageZones.speedPolicy.perimeterMaxSpeedMps ?? DEFAULT_PERIMETER_SPEED_MPS;
  if (!(maxSpeedMps > 0 && Number.isFinite(maxSpeedMps))) {
    throw new Error(`巡边低速上限非法：${maxSpeedMps}`);
  }
  const ladderScale =
    options?.ladderLevel !== undefined ? LADDER_SCALE[options.ladderLevel] : 1;
  if (!(typeof ladderScale === 'number' && ladderScale > 0 && Number.isFinite(ladderScale))) {
    throw new Error(`巡边安全阶梯档位非法：${String(options?.ladderLevel)}`);
  }
  const effectiveMaxSpeedMps = Number((maxSpeedMps * ladderScale).toFixed(6));

  const { outerLoops, holeLoops } = unionDisjointPolygonsBoundary(traversableZones);
  if (outerLoops.length === 0) {
    throw new Error('表演区与互动区未能组成闭合可通行边界');
  }
  const innerBoundary = outerLoops[0]!;
  const interiorHoles = holeLoops.filter((h) => pointInSimplePolygon(h[0]!, innerBoundary, false));

  const radiusM = robotCircumradiusM(footprint);
  // 即使 clearanceMarginM === 0 也保留 1mm 数值隔离，保证车身永不以 0 距离擦碰安全区边界
  const insetM = radiusM + Math.max(clearanceMarginM, 1e-3);
  const centerlineLoop = computeInsetPerimeterLoop(innerBoundary, interiorHoles, safetyZones, insetM);
  if (!centerlineLoop) {
    throw new Error(
      `安全区内侧可通行区域过窄（机器人外接圆半径 ${radiusM.toFixed(3)}m + 余量 ${clearanceMarginM.toFixed(3)}m = ${insetM.toFixed(3)}m），无法在不越入安全区的前提下生成巡边路径`,
    );
  }

  const ringPts = sampleClosedLoopPreservingCorners(centerlineLoop, sampleStepM);
  // 预计算闭环弧长用于多机均匀错峰起步
  const cumLen: number[] = [0];
  let totalPerimeter = 0;
  for (let i = 0; i < ringPts.length; i++) {
    const a = ringPts[i]!;
    const b = ringPts[(i + 1) % ringPts.length]!;
    totalPerimeter += distPt(a, b);
    cumLen.push(totalPerimeter);
  }

  const hasExplicitStarts = options?.startPositions !== undefined && options.startPositions.size > 0;
  const paths: RobotShowPath[] = teams.map((robot, idx) => {
    const explicitStart = options?.startPositions?.get(robot);
    if (explicitStart) {
      const conn = findSafeEntryConnector(explicitStart, ringPts, stageZones, stage, footprint);
      if (!conn) {
        throw new Error(
          `机器人 ${robot} 出发位置 (${explicitStart.xM.toFixed(2)}, ${explicitStart.yM.toFixed(2)}) 无法在不越入安全区的前提下接驳到巡边闭环`,
        );
      }
      const orderedRing = [
        ...ringPts.slice(conn.entryIdx),
        ...ringPts.slice(0, conn.entryIdx),
        ringPts[conn.entryIdx]!,
      ];
      const returnLegs = [...conn.waypointsToEntry].reverse();
      const fullPts = [...conn.waypointsToEntry, ...orderedRing, ...returnLegs];
      const entrySegEnd = conn.waypointsToEntry.length;
      const exitSegStart = conn.waypointsToEntry.length + orderedRing.length;
      return buildTimedPerimeterPath(
        robot,
        fullPts,
        stageZones,
        stage,
        footprint,
        maxSpeedMps,
        ladderScale,
        (segIdx) => segIdx <= entrySegEnd || segIdx >= exitSegStart,
      );
    }

    // 默认：各机沿安全内边界内缩闭环均匀错开，全程留在表演区/互动区，绕满一周回到出发点
    const targetDist = teams.length > 0 ? (idx / teams.length) * totalPerimeter : 0;
    let startIdx = 0;
    for (let k = 0; k < ringPts.length; k++) {
      if (cumLen[k]! >= targetDist - EPS) {
        startIdx = k;
        break;
      }
    }
    const orderedRing = [
      ...ringPts.slice(startIdx),
      ...ringPts.slice(0, startIdx),
      ringPts[startIdx]!,
    ];
    return buildTimedPerimeterPath(
      robot,
      orderedRing,
      stageZones,
      stage,
      footprint,
      maxSpeedMps,
      ladderScale,
      () => false,
    );
  });

  const verification: PerimeterVerificationReport =
    teams.length === 0
      ? {
          ok: true,
          robots: [],
          violations: [],
          errors: [],
          minSafetyClearanceM: Number.POSITIVE_INFINITY,
        }
      : verifyPerimeterPaths(paths, stageZones, {
          stage,
          footprint,
          maxSpeedMps,
          minClearanceM: hasExplicitStarts ? 0 : Math.max(0, clearanceMarginM - 1e-3),
          allowEntryExitTransit: hasExplicitStarts,
          requireClosedLoop: true,
          ladderLevel: options?.ladderLevel,
        });

  if ((options?.verifySafety ?? true) && !verification.ok) {
    throw new Error(`生成的巡边路径未通过车身安全校验：${verification.errors[0] ?? '未知违例'}`);
  }

  return {
    paths,
    stageZones,
    innerBoundary: ensureOrientation(innerBoundary, 'ccw'),
    centerlineLoop,
    maxSpeedMps: effectiveMaxSpeedMps,
    insetM,
    verification,
  };
}
