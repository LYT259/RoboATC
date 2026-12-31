/**
 * stageZoneGeometry —— 舞台四区多边形几何、默认四区布局、巡边预览与安全校验辅助（§10.24 / §10.26）。
 *
 * 世界坐标系（与 @roboatc/show-protocol / @roboatc/field-model 一致）：
 *  - +x 向右，+y 向观众方向，原点在舞台中心，长度单位米；
 *  - SVG 渲染坐标：xSvg = xM，ySvg = -yM（因此 +y 观众侧位于画布上方，-y 后台侧位于画布下方）。
 *
 * 现场默认速度上限（互动区 0.8 m/s、巡边 0.5 m/s、进退场区 0.6 m/s）均为未实车确认的草稿初值
 * （confirmedOnRobot: false），UI 须显著标注“待实车确认”。
 */
import {
  STAGE_ZONE_SCHEMA_VERSION,
  createStageZoneRules,
  validateStageZoneConfig,
  type StagePoint2D,
  type StageZoneConfig,
  type StageZoneKind,
  type StageZonePolygon,
  type StageZoneSpeedPolicy,
} from '@roboatc/show-protocol';

/** 未经实车确认的现场速度策略草稿默认初值（m/s） */
export const DRAFT_STAGE_SPEED_POLICY: StageZoneSpeedPolicy = {
  perimeterMaxSpeedMps: 0.5,
  interactionMaxSpeedMps: 0.8,
  entryExitMaxSpeedMps: 0.6,
  confirmedOnRobot: false,
};

/** 巡边路径沿安全区内边界向可通行侧的默认额外净距余量（m） */
export const DEFAULT_PERIMETER_CLEARANCE_M = 0.35;

/** 默认机器底盘外接圆半径估计（0.9×0.8m 对角线一半 ≈ 0.602m，用于巡边预览缩进） */
const ROBOT_CIRCUMRADIUS_M = Math.hypot(0.9, 0.8) / 2;

const round3 = (v: number): number => Math.round(v * 1000) / 1000;

export function rectPolygon(x0: number, y0: number, x1: number, y1: number): StagePoint2D[] {
  const minX = round3(Math.min(x0, x1));
  const maxX = round3(Math.max(x0, x1));
  const minY = round3(Math.min(y0, y1));
  const maxY = round3(Math.max(y0, y1));
  return [
    { xM: minX, yM: minY },
    { xM: maxX, yM: minY },
    { xM: maxX, yM: maxY },
    { xM: minX, yM: maxY },
  ];
}

/**
 * 按舞台尺寸生成默认四区布局（§10.26）：
 *  - 最外圈安全区（safety）：带内洞的环形外框，供工作人员站立，机器人全程绝对禁入；
 *  - 前缘互动区（interaction）：靠近观众（+y 上沿）的限速区域；
 *  - 主表演区（performance）：舞台中央全速表演空间；
 *  - 后台进退场区（entry-exit）：靠近后台（-y 下沿）左右两处小块上台口/下台口。
 */
export function createDefaultStageZoneConfig(
  fieldMapId: string,
  widthM: number,
  depthM: number,
  speedPolicy: StageZoneSpeedPolicy = DRAFT_STAGE_SPEED_POLICY,
): StageZoneConfig {
  const hw = widthM / 2;
  const hd = depthM / 2;
  const safetyBand = round3(Math.max(0.55, Math.min(0.95, Math.min(widthM, depthM) * 0.11)));
  const inHw = round3(Math.max(1.0, hw - safetyBand));
  const inHd = round3(Math.max(1.0, hd - safetyBand));

  // 互动区占可通行深度的前 28%（靠近 +y 观众侧）
  const innerDepth = inHd * 2;
  const interactionDepth = round3(Math.max(0.9, Math.min(2.0, innerDepth * 0.28)));
  const interactionBottomY = round3(inHd - interactionDepth);

  // 后台左右进退场区（远离舞台前沿，占后台角落小块区域）
  const pocketW = round3(Math.max(1.1, Math.min(2.0, inHw * 0.36)));
  const pocketD = round3(Math.max(0.9, Math.min(1.5, innerDepth * 0.22)));
  const pocketTopY = round3(-inHd + pocketD);

  const zones: StageZonePolygon[] = [
    {
      id: 'zone-safety-outer',
      kind: 'safety',
      polygon: rectPolygon(-hw, -hd, hw, hd),
      holes: [rectPolygon(-inHw, -inHd, inHw, inHd)],
    },
    {
      id: 'zone-interaction-front',
      kind: 'interaction',
      polygon: rectPolygon(-inHw, interactionBottomY, inHw, inHd),
    },
    {
      id: 'zone-performance-main',
      kind: 'performance',
      polygon: [
        { xM: -inHw + pocketW, yM: -inHd },
        { xM: inHw - pocketW, yM: -inHd },
        { xM: inHw - pocketW, yM: pocketTopY },
        { xM: inHw, yM: pocketTopY },
        { xM: inHw, yM: interactionBottomY },
        { xM: -inHw, yM: interactionBottomY },
        { xM: -inHw, yM: pocketTopY },
        { xM: -inHw + pocketW, yM: pocketTopY },
      ],
    },
    {
      id: 'zone-entry-left',
      kind: 'entry-exit',
      polygon: rectPolygon(-inHw, -inHd, -inHw + pocketW, pocketTopY),
    },
    {
      id: 'zone-exit-right',
      kind: 'entry-exit',
      polygon: rectPolygon(inHw - pocketW, -inHd, inHw, pocketTopY),
    },
  ];

  const rules = createStageZoneRules(speedPolicy);
  return {
    schemaVersion: STAGE_ZONE_SCHEMA_VERSION,
    fieldMapId,
    rules,
    speedPolicy: { ...speedPolicy },
    zones,
    perimeterClearanceM: DEFAULT_PERIMETER_CLEARANCE_M,
  };
}

/** 多边形边上容差（米）：1e-6 m 视为压在边界线上 */
const RING_EDGE_EPS_M = 1e-6;

/**
 * 射线法判定点是否在单环闭合多边形内。
 * - `includeBoundary = true`（默认）：点压在边/顶点上（距离 ≤ 1e-6 m）判为在环内；
 * - `includeBoundary = false`：严格内部判定，点压在边/顶点上（距离 ≤ 1e-6 m）判为不在环内。
 */
export function pointInRing(
  pt: StagePoint2D,
  ring: readonly StagePoint2D[],
  includeBoundary = true,
): boolean {
  if (ring.length < 3) return false;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i]!;
    const b = ring[j]!;
    // 边上容差判定（1e-6 m）
    if (pointToSegmentDistM(pt, a, b) <= RING_EDGE_EPS_M) return includeBoundary;
    const intersect =
      (a.yM > pt.yM) !== (b.yM > pt.yM) &&
      pt.xM < ((b.xM - a.xM) * (pt.yM - a.yM)) / (b.yM - a.yM) + a.xM;
    if (intersect) inside = !inside;
  }
  return inside;
}

/**
 * 判定点是否在带可选内洞的多边形区域内：
 * - 外边界采用闭集判定（压在外边界上属于该分区）；
 * - `holes` 采用严格内部排除（`includeBoundary = false`）：坐标恰好压在内洞边界线上（或 1e-6 m 容差内）
 *   不视为落入内洞，对环形安全区保持 fail-closed（压在内边界线上仍判为触碰安全区）。
 */
export function pointInZone(pt: StagePoint2D, zone: StageZonePolygon): boolean {
  if (!pointInRing(pt, zone.polygon, true)) return false;
  if (zone.holes) {
    for (const hole of zone.holes) {
      if (pointInRing(pt, hole, false)) return false;
    }
  }
  return true;
}

const ZONE_PRIORITY: Record<StageZoneKind, number> = {
  safety: 4,
  'entry-exit': 3,
  interaction: 2,
  performance: 1,
};

/** 判定世界坐标点所属分区（安全区优先，失败关闭） */
export function classifyPointZone(
  pt: StagePoint2D,
  config: StageZoneConfig,
): StageZonePolygon | null {
  let best: StageZonePolygon | null = null;
  let bestPrio = -1;
  for (const z of config.zones) {
    if (!pointInZone(pt, z)) continue;
    const prio = ZONE_PRIORITY[z.kind];
    if (prio > bestPrio) {
      best = z;
      bestPrio = prio;
    }
  }
  return best;
}

/** 点到线段最短距离（米） */
export function pointToSegmentDistM(p: StagePoint2D, a: StagePoint2D, b: StagePoint2D): number {
  const dx = b.xM - a.xM;
  const dy = b.yM - a.yM;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-12) return Math.hypot(p.xM - a.xM, p.yM - a.yM);
  const t = Math.max(0, Math.min(1, ((p.xM - a.xM) * dx + (p.yM - a.yM) * dy) / lenSq));
  return Math.hypot(p.xM - (a.xM + t * dx), p.yM - (a.yM + t * dy));
}

/** 简单多边形有符号面积（m²，正为逆时针） */
export function signedRingArea(ring: readonly StagePoint2D[]): number {
  let sum = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i]!;
    const b = ring[(i + 1) % ring.length]!;
    sum += a.xM * b.yM - b.xM * a.yM;
  }
  return sum / 2;
}

/** 计算多边形（或首内洞标签避让后的）几何质心（用于标注文字） */
export function polygonLabelPoint(zone: StageZonePolygon): StagePoint2D {
  const ring = zone.polygon;
  if (ring.length === 0) return { xM: 0, yM: 0 };
  // 带内洞的环形安全区：标签放在上沿外带中心，避免落在舞台中央
  if (zone.holes && zone.holes.length > 0 && zone.holes[0]!.length >= 3) {
    const outerMaxY = Math.max(...ring.map((p) => p.yM));
    const holeMaxY = Math.max(...zone.holes[0]!.map((p) => p.yM));
    const outerMinX = Math.min(...ring.map((p) => p.xM));
    const outerMaxX = Math.max(...ring.map((p) => p.xM));
    return { xM: (outerMinX + outerMaxX) / 2, yM: (outerMaxY + holeMaxY) / 2 };
  }
  let area2 = 0;
  let cx = 0;
  let cy = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i]!;
    const b = ring[(i + 1) % ring.length]!;
    const cross = a.xM * b.yM - b.xM * a.yM;
    area2 += cross;
    cx += (a.xM + b.xM) * cross;
    cy += (a.yM + b.yM) * cross;
  }
  if (Math.abs(area2) > 1e-6) {
    return { xM: cx / (3 * area2), yM: cy / (3 * area2) };
  }
  const sx = ring.reduce((acc, p) => acc + p.xM, 0) / ring.length;
  const sy = ring.reduce((acc, p) => acc + p.yM, 0) / ring.length;
  return { xM: sx, yM: sy };
}

function segmentsIntersect(
  a: StagePoint2D,
  b: StagePoint2D,
  c: StagePoint2D,
  d: StagePoint2D,
): boolean {
  const cross = (p: StagePoint2D, q: StagePoint2D, r: StagePoint2D) =>
    (q.xM - p.xM) * (r.yM - p.yM) - (q.yM - p.yM) * (r.xM - p.xM);
  const c1 = cross(a, b, c);
  const c2 = cross(a, b, d);
  const c3 = cross(c, d, a);
  const c4 = cross(c, d, b);
  return ((c1 > 1e-9 && c2 < -1e-9) || (c1 < -1e-9 && c2 > 1e-9)) &&
    ((c3 > 1e-9 && c4 < -1e-9) || (c3 < -1e-9 && c4 > 1e-9));
}

/** 检测闭合多边形是否存在非相邻边自交 */
export function hasRingSelfIntersection(ring: readonly StagePoint2D[]): boolean {
  const n = ring.length;
  if (n < 4) return false;
  for (let i = 0; i < n; i++) {
    const a = ring[i]!;
    const b = ring[(i + 1) % n]!;
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      const c = ring[j]!;
      const d = ring[(j + 1) % n]!;
      if (segmentsIntersect(a, b, c, d)) return true;
    }
  }
  return false;
}

/** 将世界坐标多边形（含可选内洞）转换为 SVG path d 属性（y 翻转，配合 fillRule="evenodd"） */
export function zoneToSvgPath(zone: StageZonePolygon): string {
  const ringToPath = (ring: readonly StagePoint2D[]) => {
    if (ring.length === 0) return '';
    return ring
      .map((p, idx) => `${idx === 0 ? 'M' : 'L'} ${p.xM.toFixed(3)} ${(-p.yM).toFixed(3)}`)
      .join(' ') + ' Z';
  };
  const parts = [ringToPath(zone.polygon)];
  if (zone.holes) {
    for (const hole of zone.holes) parts.push(ringToPath(hole));
  }
  return parts.filter(Boolean).join(' ');
}

/**
 * 计算开演前低速巡边路径预览（§10.24 / §10.26）：
 * 沿安全区内边界在可通行侧（表演区/互动区一侧）向内缩进（机身半径 + perimeterClearanceM），
 * 始终保持在安全区外侧。
 */
export function computePerimeterPreviewLoop(
  config: StageZoneConfig,
  widthM: number,
  depthM: number,
): StagePoint2D[] {
  const inset = ROBOT_CIRCUMRADIUS_M + Math.max(0, config.perimeterClearanceM);
  // 优先读取环形安全区的内洞边界作为安全区内边界
  const safetyWithHole = config.zones.find(
    (z) => z.kind === 'safety' && z.holes && z.holes.length > 0 && z.holes[0]!.length >= 3,
  );
  let minX = -widthM / 2 + 0.8;
  let maxX = widthM / 2 - 0.8;
  let minY = -depthM / 2 + 0.8;
  let maxY = depthM / 2 - 0.8;

  if (safetyWithHole?.holes?.[0]) {
    const hole = safetyWithHole.holes[0];
    minX = Math.min(...hole.map((p) => p.xM));
    maxX = Math.max(...hole.map((p) => p.xM));
    minY = Math.min(...hole.map((p) => p.yM));
    maxY = Math.max(...hole.map((p) => p.yM));
  } else {
    const passable = config.zones.filter((z) => z.kind === 'performance' || z.kind === 'interaction');
    if (passable.length > 0) {
      const pts = passable.flatMap((z) => z.polygon);
      minX = Math.min(...pts.map((p) => p.xM));
      maxX = Math.max(...pts.map((p) => p.xM));
      minY = Math.min(...pts.map((p) => p.yM));
      maxY = Math.max(...pts.map((p) => p.yM));
    }
  }

  const x0 = round3(Math.min(minX + inset, -0.3));
  const x1 = round3(Math.max(maxX - inset, 0.3));
  const y0 = round3(Math.min(minY + inset, -0.3));
  const y1 = round3(Math.max(maxY - inset, 0.3));
  if (x1 <= x0 || y1 <= y0) return [];

  // 从左下（靠近后台上台口）逆时针沿可通行侧绕行一周并回到起点
  return [
    { xM: x0, yM: y0 },
    { xM: x1, yM: y0 },
    { xM: x1, yM: y1 },
    { xM: x0, yM: y1 },
    { xM: x0, yM: y0 },
  ];
}

/** 校验带几何健全性检查的完整四区配置（协议守卫 + 几何自交与零面积检查） */
export function validateStageZoneConfigWithGeometry(config: StageZoneConfig): string[] {
  const errors = validateStageZoneConfig(config);
  for (const z of config.zones) {
    if (Math.abs(signedRingArea(z.polygon)) < 0.05) {
      errors.push(`${z.id}: area < 0.05 m²`);
    }
    if (hasRingSelfIntersection(z.polygon)) {
      errors.push(`${z.id}: polygon self-intersects`);
    }
    if (z.holes) {
      for (let i = 0; i < z.holes.length; i++) {
        const h = z.holes[i]!;
        if (Math.abs(signedRingArea(h)) < 0.05) errors.push(`${z.id}.holes[${i}]: area < 0.05 m²`);
        if (hasRingSelfIntersection(h)) errors.push(`${z.id}.holes[${i}]: self-intersects`);
      }
    }
  }
  return errors;
}

/** 安全解析外部导入的 StageZoneConfig JSON（容错边界，永不崩溃） */
export function parseStageZoneConfigJson(
  text: string,
): { config: StageZoneConfig } | { error: string } {
  try {
    const parsed: unknown = JSON.parse(text);
    const errors = validateStageZoneConfig(parsed);
    if (errors.length > 0) {
      return { error: errors.slice(0, 3).join('; ') };
    }
    const cfg = parsed as StageZoneConfig;
    const geomErrors = validateStageZoneConfigWithGeometry(cfg);
    if (geomErrors.length > 0) {
      return { error: geomErrors.slice(0, 3).join('; ') };
    }
    return { config: cfg };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}
