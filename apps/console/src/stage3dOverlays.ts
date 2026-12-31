/**
 * stage3dOverlays —— 3D 舞台四区多边形、动态巡边进度、冲突告警与状态光环纯几何/分层模块。
 *
 * 设计约束：
 *  1. 严格零 DOM / React / WebGL 上下文依赖，便于 Node 端直接做承重几何与数值单元测试；
 *  2. 共面半透明分层遵循「显式高度差 + depthWrite: false + 低 alpha + 显式 renderOrder」纪律，
 *     每类贴地层拥有严格递增且互不重叠的 Y 高度，消除 z-fighting 与透明排序闪烁；
 *  3. 坐标系与 field-model 一致（+x 右 / +y 向观众 / 原点舞台中心），映射到 Three.js 为 (xM, layerY, yM)，
 *     三角面片按 +Y 法线朝上绕向排列；
 *  4. 全部外部/运行时输入按不可信边界容错（非法坐标、退化/自交多边形、空数组均安全跳过，绝不崩溃或产生 NaN）。
 */
import {
  STAGE_ZONE_KINDS,
  normalizeStageZoneKind,
  type ConflictPrediction,
  type PredictedConflict,
  type RobotId,
  type RobotMotionDirective,
  type RobotYieldMode,
  type StagePoint2D,
  type StageZoneConfig,
  type StageZoneKind,
  type StageZonePolygon,
} from '@roboatc/show-protocol';
import {
  DEFAULT_FOOTPRINT,
  pointInSimplePolygon,
  polygonSignedArea,
  segmentsIntersect,
  simplifyRing,
  triangulateStageZone,
  type PerimeterCheckSnapshot,
  type PerimeterSessionState,
  type RobotFootprint,
  type RobotShowPath,
} from '@roboatc/field-model';

/** 舞台四区贴地色块的显式 Y 高度差（米，严格递增，步长 0.003m，绝不共面） */
export const STAGE3D_ZONE_LAYER_Y: Readonly<Record<StageZoneKind, number>> = {
  performance: 0.006,
  interaction: 0.009,
  'entry-exit': 0.012,
  safety: 0.015,
};

/** 各分区边框轮廓相对本区贴地色块的抬升高度（米） */
export const STAGE3D_ZONE_OUTLINE_OFFSET_Y = 0.0012;

/** 3D 舞台全部贴地与低空叠加层的完整高度表（米，严格单调递增、零共面冲突） */
export const STAGE3D_LAYER_Y = {
  floor: 0.0,
  grid: 0.003,
  zonePerformanceFill: STAGE3D_ZONE_LAYER_Y.performance,
  zonePerformanceOutline: STAGE3D_ZONE_LAYER_Y.performance + STAGE3D_ZONE_OUTLINE_OFFSET_Y,
  zoneInteractionFill: STAGE3D_ZONE_LAYER_Y.interaction,
  zoneInteractionOutline: STAGE3D_ZONE_LAYER_Y.interaction + STAGE3D_ZONE_OUTLINE_OFFSET_Y,
  zoneEntryExitFill: STAGE3D_ZONE_LAYER_Y['entry-exit'],
  zoneEntryExitOutline: STAGE3D_ZONE_LAYER_Y['entry-exit'] + STAGE3D_ZONE_OUTLINE_OFFSET_Y,
  zoneSafetyFill: STAGE3D_ZONE_LAYER_Y.safety,
  zoneSafetyOutline: STAGE3D_ZONE_LAYER_Y.safety + STAGE3D_ZONE_OUTLINE_OFFSET_Y,
  trail: 0.02,
  perimeterBase: 0.024,
  perimeterProgress: 0.028,
  conflictHalo: 0.033,
  conflictOutline: 0.036,
  robotStatusHalo: 0.04,
  robotStatusOutline: 0.043,
  geofence: 0.06,
} as const;

export type Stage3DLayerKey = keyof typeof STAGE3D_LAYER_Y;

/** 按自底向上顺序返回所有贴地叠加层键名与高度，供显式高度差断言校验 */
export function getStage3DLayerElevationOrder(): Array<{ key: Stage3DLayerKey; yM: number }> {
  return (Object.keys(STAGE3D_LAYER_Y) as Stage3DLayerKey[]).map((key) => ({
    key,
    yM: STAGE3D_LAYER_Y[key],
  }));
}

export interface ZoneVisualStyle3D {
  fillColor: string;
  fillOpacity: number;
  outlineColor: string;
  outlineOpacity: number;
  depthWrite: false;
  transparent: true;
  renderOrderFill: number;
  renderOrderOutline: number;
}

const ZONE_RENDER_ORDER: Readonly<Record<StageZoneKind, { fill: number; outline: number }>> = {
  performance: { fill: 11, outline: 12 },
  interaction: { fill: 13, outline: 14 },
  'entry-exit': { fill: 15, outline: 16 },
  safety: { fill: 17, outline: 18 },
};

/** 浅色 / 深色主题下的四区贴地色块与轮廓线视觉参数（全部显式 depthWrite: false + 低 alpha） */
export function getZoneVisualStyle3D(kind: StageZoneKind, dark: boolean): ZoneVisualStyle3D {
  const order = ZONE_RENDER_ORDER[kind];
  if (dark) {
    switch (kind) {
      case 'performance':
        return {
          fillColor: '#3ee89e',
          fillOpacity: 0.14,
          outlineColor: '#3ee89e',
          outlineOpacity: 0.64,
          depthWrite: false,
          transparent: true,
          renderOrderFill: order.fill,
          renderOrderOutline: order.outline,
        };
      case 'interaction':
        return {
          fillColor: '#ffb74d',
          fillOpacity: 0.18,
          outlineColor: '#ffb74d',
          outlineOpacity: 0.85,
          depthWrite: false,
          transparent: true,
          renderOrderFill: order.fill,
          renderOrderOutline: order.outline,
        };
      case 'entry-exit':
        return {
          fillColor: '#69a7ff',
          fillOpacity: 0.18,
          outlineColor: '#69a7ff',
          outlineOpacity: 0.82,
          depthWrite: false,
          transparent: true,
          renderOrderFill: order.fill,
          renderOrderOutline: order.outline,
        };
      case 'safety':
        return {
          fillColor: '#ff5c52',
          fillOpacity: 0.22,
          outlineColor: '#ff5c52',
          outlineOpacity: 0.9,
          depthWrite: false,
          transparent: true,
          renderOrderFill: order.fill,
          renderOrderOutline: order.outline,
        };
    }
  }
  switch (kind) {
    case 'performance':
      return {
        fillColor: '#1c9a5f',
        fillOpacity: 0.14,
        outlineColor: '#147a49',
        outlineOpacity: 0.72,
        depthWrite: false,
        transparent: true,
        renderOrderFill: order.fill,
        renderOrderOutline: order.outline,
      };
    case 'interaction':
      return {
        fillColor: '#d97706',
        fillOpacity: 0.18,
        outlineColor: '#b45309',
        outlineOpacity: 0.88,
        depthWrite: false,
        transparent: true,
        renderOrderFill: order.fill,
        renderOrderOutline: order.outline,
      };
    case 'entry-exit':
      return {
        fillColor: '#2563eb',
        fillOpacity: 0.16,
        outlineColor: '#1d4ed8',
        outlineOpacity: 0.85,
        depthWrite: false,
        transparent: true,
        renderOrderFill: order.fill,
        renderOrderOutline: order.outline,
      };
    case 'safety':
      return {
        fillColor: '#dc2626',
        fillOpacity: 0.2,
        outlineColor: '#b91c1c',
        outlineOpacity: 0.92,
        depthWrite: false,
        transparent: true,
        renderOrderFill: order.fill,
        renderOrderOutline: order.outline,
      };
  }
}

export interface StageZoneMesh3D {
  id: string;
  kind: StageZoneKind;
  label?: string;
  layerY: number;
  outlineY: number;
  /** 三角化后的顶点位置缓冲（长度 = triangleCount * 9，每点 [xM, layerY, yM]，+Y 朝上绕向） */
  positions: Float32Array;
  /** 顶点法线缓冲（全为 [0, 1, 0]） */
  normals: Float32Array;
  triangleCount: number;
  /** 三角化网格精确总面积（m²） */
  areaM2: number;
  /** 外环 + 全部合法内洞的闭合轮廓线顶点序列（每环末尾闭合回首点，位于 outlineY） */
  outlineLoops: Float32Array[];
  style: ZoneVisualStyle3D;
}

export interface StageZonesOverlayBuildResult {
  meshes: StageZoneMesh3D[];
  skippedCount: number;
  warnings: string[];
}

const AREA_EPS = 1e-6;
const DIST_EPS = 1e-6;

function isFinitePoint2D(pt: unknown): pt is StagePoint2D {
  return (
    typeof pt === 'object' &&
    pt !== null &&
    typeof (pt as StagePoint2D).xM === 'number' &&
    typeof (pt as StagePoint2D).yM === 'number' &&
    Number.isFinite((pt as StagePoint2D).xM) &&
    Number.isFinite((pt as StagePoint2D).yM)
  );
}

/** 校验闭合多边形环是否存在非相邻边相交（自交） */
export function ringHasSelfIntersection(ring: readonly StagePoint2D[]): boolean {
  const n = ring.length;
  if (n < 4) return false;
  for (let i = 0; i < n; i++) {
    const a1 = ring[i]!;
    const a2 = ring[(i + 1) % n]!;
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue; // 首尾共享顶点 0
      const b1 = ring[j]!;
      const b2 = ring[(j + 1) % n]!;
      if (segmentsIntersect(a1, a2, b1, b2)) return true;
    }
  }
  return false;
}

/**
 * 清洗并校验单个多边形环（fail-closed）：
 * - 任一顶点非有限数（NaN / Infinity）直接拒绝；
 * - 清理连续重合点与共线中间点后顶点数 < 3、零面积或自交均返回 null。
 */
export function sanitizePolygonRing2D(rawRing: unknown): StagePoint2D[] | null {
  if (!Array.isArray(rawRing) || rawRing.length < 3) return null;
  const pts: StagePoint2D[] = [];
  for (const item of rawRing) {
    if (!isFinitePoint2D(item)) return null;
    pts.push({ xM: item.xM, yM: item.yM });
  }
  const clean = simplifyRing(pts);
  if (clean.length < 3) return null;
  if (Math.abs(polygonSignedArea(clean)) <= AREA_EPS) return null;
  if (ringHasSelfIntersection(clean)) return null;
  return clean;
}

function ringCrossesRing(a: readonly StagePoint2D[], b: readonly StagePoint2D[]): boolean {
  for (let i = 0; i < a.length; i++) {
    const a1 = a[i]!;
    const a2 = a[(i + 1) % a.length]!;
    for (let j = 0; j < b.length; j++) {
      const b1 = b[j]!;
      const b2 = b[(j + 1) % b.length]!;
      if (segmentsIntersect(a1, a2, b1, b2)) return true;
    }
  }
  return false;
}

function packOutlineLoop(ring: readonly StagePoint2D[], yM: number): Float32Array {
  const count = ring.length + 1;
  const out = new Float32Array(count * 3);
  for (let i = 0; i < ring.length; i++) {
    const p = ring[i]!;
    out[i * 3] = p.xM;
    out[i * 3 + 1] = yM;
    out[i * 3 + 2] = p.yM;
  }
  const first = ring[0]!;
  out[ring.length * 3] = first.xM;
  out[ring.length * 3 + 1] = yM;
  out[ring.length * 3 + 2] = first.yM;
  return out;
}

/**
 * 将单个舞台分区多边形（支持凹多边形与带内洞环形安全区）三角化并生成 3D 网格与轮廓数据。
 * 对非法/退化/自交输入返回 null（并在 warnings 中记录原因），绝不抛错或产出 NaN 顶点。
 */
export function buildStageZoneMesh3D(
  zone: StageZonePolygon,
  dark: boolean,
  warnings?: string[],
): StageZoneMesh3D | null {
  if (!zone || typeof zone !== 'object') {
    warnings?.push('忽略空分区对象');
    return null;
  }
  const kind = normalizeStageZoneKind(zone.kind);
  if (!kind) {
    warnings?.push(`分区 ${String(zone.id ?? '(unknown)')} 类型非法：${String(zone.kind)}`);
    return null;
  }
  const id = typeof zone.id === 'string' && zone.id.trim().length > 0 ? zone.id : `zone-${kind}`;
  const cleanOuter = sanitizePolygonRing2D(zone.polygon);
  if (!cleanOuter) {
    warnings?.push(`分区 ${id} 外环非法、退化或存在自交，已跳过渲染`);
    return null;
  }

  // 清洗可选内洞：仅保留严格位于外环内部且互不交叉的合法简单洞
  const validHoles: StagePoint2D[][] = [];
  if (Array.isArray(zone.holes)) {
    for (let h = 0; h < zone.holes.length; h++) {
      const cleanHole = sanitizePolygonRing2D(zone.holes[h]);
      if (!cleanHole) {
        warnings?.push(`分区 ${id} 第 ${h} 个内洞非法或退化，已忽略该内洞`);
        continue;
      }
      const allInside = cleanHole.every((pt) => pointInSimplePolygon(pt, cleanOuter, false));
      if (!allInside || ringCrossesRing(cleanHole, cleanOuter)) {
        warnings?.push(`分区 ${id} 第 ${h} 个内洞越出或相交外环，已忽略该内洞`);
        continue;
      }
      const overlapsPrev = validHoles.some(
        (prev) =>
          ringCrossesRing(cleanHole, prev) ||
          pointInSimplePolygon(cleanHole[0]!, prev, true) ||
          pointInSimplePolygon(prev[0]!, cleanHole, true),
      );
      if (overlapsPrev) {
        warnings?.push(`分区 ${id} 第 ${h} 个内洞与其他内洞重叠，已忽略该内洞`);
        continue;
      }
      validHoles.push(cleanHole);
    }
  }

  const sanitizedZone: StageZonePolygon = {
    id,
    kind,
    label: zone.label,
    polygon: cleanOuter,
    ...(validHoles.length > 0 ? { holes: validHoles } : {}),
  };

  const tris = triangulateStageZone(sanitizedZone);
  if (tris.length === 0) {
    warnings?.push(`分区 ${id} 三角剖分结果为空，已跳过渲染`);
    return null;
  }

  const layerY = STAGE3D_ZONE_LAYER_Y[kind];
  const outlineY = layerY + STAGE3D_ZONE_OUTLINE_OFFSET_Y;
  const validTris: Array<[StagePoint2D, StagePoint2D, StagePoint2D]> = [];
  let areaM2 = 0;

  for (const [a, b, c] of tris) {
    if (!isFinitePoint2D(a) || !isFinitePoint2D(b) || !isFinitePoint2D(c)) continue;
    const triArea = Math.abs(polygonSignedArea([a, b, c]));
    if (!(triArea > 1e-10)) continue;
    areaM2 += triArea;
    validTris.push([a, b, c]);
  }

  if (validTris.length === 0) {
    warnings?.push(`分区 ${id} 无有效非退化三角形，已跳过渲染`);
    return null;
  }

  // Three.js XZ 平面 (+X 右, +Z 向观众) 下，使 (e1 × e2).y > 0（法线朝 +Y 上方），
  // 对 2D CCW 三角形 [a, b, c] 按 [a, c, b] 写入顶点顺序。
  const positions = new Float32Array(validTris.length * 9);
  const normals = new Float32Array(validTris.length * 9);
  for (let i = 0; i < validTris.length; i++) {
    const [a, b, c] = validTris[i]!;
    const signed2D = (b.xM - a.xM) * (c.yM - a.yM) - (b.yM - a.yM) * (c.xM - a.xM);
    const v1 = signed2D >= 0 ? c : b;
    const v2 = signed2D >= 0 ? b : c;
    const base = i * 9;
    positions[base] = a.xM;
    positions[base + 1] = layerY;
    positions[base + 2] = a.yM;
    positions[base + 3] = v1.xM;
    positions[base + 4] = layerY;
    positions[base + 5] = v1.yM;
    positions[base + 6] = v2.xM;
    positions[base + 7] = layerY;
    positions[base + 8] = v2.yM;

    normals[base + 1] = 1;
    normals[base + 4] = 1;
    normals[base + 7] = 1;
  }

  const outlineLoops: Float32Array[] = [packOutlineLoop(cleanOuter, outlineY)];
  for (const hole of validHoles) {
    outlineLoops.push(packOutlineLoop(hole, outlineY));
  }

  return {
    id,
    kind,
    label: zone.label,
    layerY,
    outlineY,
    positions,
    normals,
    triangleCount: validTris.length,
    areaM2,
    outlineLoops,
    style: getZoneVisualStyle3D(kind, dark),
  };
}

/**
 * 构建完整舞台四区 3D 渲染网格列表（按显式 Y 高度自底向上排序：performance → interaction → entry-exit → safety）。
 */
export function buildStageZoneMeshes3D(
  config: StageZoneConfig | null | undefined,
  dark = true,
): StageZonesOverlayBuildResult {
  const warnings: string[] = [];
  if (!config || !Array.isArray(config.zones) || config.zones.length === 0) {
    return { meshes: [], skippedCount: 0, warnings };
  }

  const meshes: StageZoneMesh3D[] = [];
  let skippedCount = 0;

  for (const zone of config.zones) {
    const built = buildStageZoneMesh3D(zone, dark, warnings);
    if (built) meshes.push(built);
    else skippedCount++;
  }

  // 按显式高度差升序排列，与 renderOrder 严格一致
  meshes.sort((a, b) => a.layerY - b.layerY || a.id.localeCompare(b.id));
  return { meshes, skippedCount, warnings };
}

/* ============================================================
 * 动态巡边路径（虚线/实线）与巡边完成进度高亮
 * ============================================================ */

export interface Stage3DPerimeterOverlayInput {
  /** 计划巡边中心环（世界坐标米，至少 2 点） */
  loop?: readonly StagePoint2D[];
  /** 可选每机巡边计划路径（当 loop 缺省时回退提取首条路径） */
  planPaths?: readonly RobotShowPath[];
  /** 动态巡边自检实时快照（提供时自动提取状态、进度与路径） */
  snapshot?: PerimeterCheckSnapshot | null;
  /** 可选显式覆盖巡边完成进度 [0, 1] */
  progressRatio?: number;
  /** 是否以虚线渲染计划巡边环（默认 true；可切为实线） */
  dashed?: boolean;
  /** 是否闭合路径首尾（默认：由 loop/centerlineLoop 提取时闭合） */
  closeLoop?: boolean;
  /** 是否显示（默认 true） */
  visible?: boolean;
}

export interface PerimeterOverlay3D {
  state: PerimeterSessionState;
  dashed: boolean;
  /** 计划巡边路径顶点缓冲（位于 STAGE3D_LAYER_Y.perimeterBase） */
  basePositions: Float32Array;
  /** 沿路径的精确累计弧长（供虚线渲染与单元测试校验） */
  baseLineDistances: Float32Array;
  baseY: number;
  baseColor: string;
  baseOpacity: number;
  totalLengthM: number;
  /** 已完成巡边进度的精确截取实线顶点（位于 STAGE3D_LAYER_Y.perimeterProgress；进度为 0 时 null） */
  progressPositions: Float32Array | null;
  progressY: number;
  progressColor: string;
  progressOpacity: number;
  progressRatio: number;
  completedLengthM: number;
  /** 当前巡边进度前沿点 3D 坐标（仅运行中有进度时非空） */
  progressHeadPoint: [number, number, number] | null;
  depthWrite: false;
  transparent: true;
  renderOrderBase: number;
  renderOrderProgress: number;
}

function clampUnit(v: number | undefined): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

function deduplicatePolyline(pts: readonly StagePoint2D[], closeLoop: boolean): StagePoint2D[] {
  const out: StagePoint2D[] = [];
  for (const p of pts) {
    if (!isFinitePoint2D(p)) continue;
    const prev = out[out.length - 1];
    if (!prev || Math.hypot(p.xM - prev.xM, p.yM - prev.yM) > DIST_EPS) {
      out.push({ xM: p.xM, yM: p.yM });
    }
  }
  if (out.length < 2) return [];
  if (closeLoop) {
    const first = out[0]!;
    const last = out[out.length - 1]!;
    if (Math.hypot(last.xM - first.xM, last.yM - first.yM) > DIST_EPS) {
      out.push({ xM: first.xM, yM: first.yM });
    }
  }
  return out.length >= 2 ? out : [];
}

function perimeterPalette(state: PerimeterSessionState, dark: boolean): {
  baseColor: string;
  progressColor: string;
  baseOpacity: number;
  progressOpacity: number;
} {
  if (state === 'passed') {
    return dark
      ? { baseColor: '#3ee89e', progressColor: '#7ef2be', baseOpacity: 0.65, progressOpacity: 0.95 }
      : { baseColor: '#16a34a', progressColor: '#15803d', baseOpacity: 0.72, progressOpacity: 0.96 };
  }
  if (state === 'failed' || state === 'aborted') {
    return dark
      ? { baseColor: '#ff7b72', progressColor: '#ff5c52', baseOpacity: 0.7, progressOpacity: 0.95 }
      : { baseColor: '#dc2626', progressColor: '#b91c1c', baseOpacity: 0.78, progressOpacity: 0.96 };
  }
  return dark
    ? { baseColor: '#4de2e2', progressColor: '#3ee89e', baseOpacity: 0.78, progressOpacity: 0.96 }
    : { baseColor: '#0891b2', progressColor: '#16a34a', baseOpacity: 0.82, progressOpacity: 0.96 };
}

/**
 * 构建 3D 动态巡边路径（虚线/实线）与按精确弧长切分的巡边完成进度高亮。
 */
export function buildPerimeterOverlay3D(
  input: Stage3DPerimeterOverlayInput | null | undefined,
  dark = true,
): PerimeterOverlay3D | null {
  if (!input || input.visible === false) return null;

  const snap = input.snapshot ?? null;
  let rawPoints: readonly StagePoint2D[] | undefined;
  let defaultCloseLoop = true;

  if (Array.isArray(input.loop) && input.loop.length >= 2) {
    rawPoints = input.loop;
    defaultCloseLoop = true;
  } else if (snap && Array.isArray(snap.centerlineLoop) && snap.centerlineLoop.length >= 2) {
    rawPoints = snap.centerlineLoop;
    defaultCloseLoop = true;
  } else {
    const paths = input.planPaths ?? snap?.planPaths;
    const firstPath = paths?.find((p) => Array.isArray(p.waypoints) && p.waypoints.length >= 2);
    if (firstPath) {
      rawPoints = firstPath.waypoints.map((w) => ({ xM: w.xM, yM: w.yM }));
      defaultCloseLoop = false;
    }
  }

  if (!rawPoints || rawPoints.length < 2) return null;
  const closeLoop = input.closeLoop ?? defaultCloseLoop;
  const pts = deduplicatePolyline(rawPoints, closeLoop);
  if (pts.length < 2) return null;

  const baseY = STAGE3D_LAYER_Y.perimeterBase;
  const progressY = STAGE3D_LAYER_Y.perimeterProgress;
  const basePositions = new Float32Array(pts.length * 3);
  const baseLineDistances = new Float32Array(pts.length);

  let totalLengthM = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i]!;
    if (i > 0) {
      const prev = pts[i - 1]!;
      totalLengthM += Math.hypot(p.xM - prev.xM, p.yM - prev.yM);
    }
    baseLineDistances[i] = totalLengthM;
    basePositions[i * 3] = p.xM;
    basePositions[i * 3 + 1] = baseY;
    basePositions[i * 3 + 2] = p.yM;
  }

  if (!(totalLengthM > DIST_EPS)) return null;

  const state: PerimeterSessionState = snap?.state ?? 'idle';
  const rawProgress =
    input.progressRatio !== undefined
      ? input.progressRatio
      : state === 'passed'
        ? 1
        : snap?.overallProgressRatio ?? 0;
  const progressRatio = clampUnit(rawProgress);
  const completedLengthM = totalLengthM * progressRatio;

  let progressPositions: Float32Array | null = null;
  let progressHeadPoint: [number, number, number] | null = null;

  if (completedLengthM > DIST_EPS) {
    const sliced: StagePoint2D[] = [pts[0]!];
    for (let i = 1; i < pts.length; i++) {
      const prevDist = baseLineDistances[i - 1]!;
      const currDist = baseLineDistances[i]!;
      const prev = pts[i - 1]!;
      const curr = pts[i]!;
      if (currDist <= completedLengthM + 1e-9) {
        sliced.push(curr);
      } else {
        const segLen = currDist - prevDist;
        if (segLen > DIST_EPS && completedLengthM > prevDist) {
          const t = Math.max(0, Math.min(1, (completedLengthM - prevDist) / segLen));
          sliced.push({
            xM: prev.xM + (curr.xM - prev.xM) * t,
            yM: prev.yM + (curr.yM - prev.yM) * t,
          });
        }
        break;
      }
    }
    if (sliced.length >= 2) {
      progressPositions = new Float32Array(sliced.length * 3);
      for (let i = 0; i < sliced.length; i++) {
        const p = sliced[i]!;
        progressPositions[i * 3] = p.xM;
        progressPositions[i * 3 + 1] = progressY;
        progressPositions[i * 3 + 2] = p.yM;
      }
      const head = sliced[sliced.length - 1]!;
      progressHeadPoint = [head.xM, progressY, head.yM];
    }
  }

  const palette = perimeterPalette(state, dark);
  return {
    state,
    dashed: input.dashed ?? true,
    basePositions,
    baseLineDistances,
    baseY,
    baseColor: palette.baseColor,
    baseOpacity: palette.baseOpacity,
    totalLengthM,
    progressPositions,
    progressY,
    progressColor: palette.progressColor,
    progressOpacity: palette.progressOpacity,
    progressRatio,
    completedLengthM,
    progressHeadPoint,
    depthWrite: false,
    transparent: true,
    renderOrderBase: 20,
    renderOrderProgress: 21,
  };
}

/* ============================================================
 * 冲突预测点告警光环与机器人 3D 状态光环
 * ============================================================ */

export type Stage3DConflictInput = ConflictPrediction | PredictedConflict;
export type ConflictHaloSeverity = 'advisory' | 'warning' | 'critical';

export interface ConflictHalo3D {
  conflictId: string;
  severity: ConflictHaloSeverity;
  robots: [RobotId, RobotId];
  etaS: number;
  center: [number, number, number];
  outlineY: number;
  innerRadiusM: number;
  outerRadiusM: number;
  coreRadiusM: number;
  fillColor: string;
  outlineColor: string;
  fillOpacity: number;
  outlineOpacity: number;
  pulseHz: number;
  /** 冲突点与对应参与机器人之间的连线顶点（每条 2 顶点 = 6 float，位于 outlineY） */
  linkSegments: Float32Array[];
  /** 冲突中心十字准星线段（两条正交线段） */
  crosshairSegments: Float32Array;
  /** 建议停让点坐标（[x, outlineY, z]） */
  holdPoints: Array<[number, number, number]>;
  depthWrite: false;
  transparent: true;
  renderOrderFill: number;
  renderOrderOutline: number;
}

export type Robot3DStatusHaloKind =
  | 'yield_hold'
  | 'single_stop_locked'
  | 'estop_locked';

export type Robot3DStatusLike =
  | Robot3DStatusHaloKind
  | RobotMotionDirective
  | RobotYieldMode
  | null
  | undefined;

export interface RobotStatusHalo3D {
  robot: RobotId;
  kind: Robot3DStatusHaloKind;
  center: [number, number, number];
  outlineY: number;
  innerRadiusM: number;
  outerRadiusM: number;
  fillColor: string;
  outlineColor: string;
  fillOpacity: number;
  outlineOpacity: number;
  pulseHz: number;
  /** 额外外环（single_stop_locked / estop_locked 显式双环区分让行态） */
  doubleRing: boolean;
  depthWrite: false;
  transparent: true;
  renderOrderFill: number;
  renderOrderOutline: number;
}

export interface RobotPoseLike3D {
  robot: RobotId;
  xM: number;
  yM: number;
  headingRad?: number;
  motionDirective?: RobotMotionDirective;
  yieldMode?: RobotYieldMode | null;
  statusHalo?: Robot3DStatusHaloKind | null;
  footprint?: RobotFootprint;
}

function isConflictPredictionShape(c: Stage3DConflictInput): c is ConflictPrediction {
  return 'conflictId' in c && Array.isArray(c.robots);
}

function inferSeverityFromEta(etaS: number): ConflictHaloSeverity {
  if (etaS <= 2.0) return 'critical';
  if (etaS <= 4.5) return 'warning';
  return 'advisory';
}

function conflictStyle(severity: ConflictHaloSeverity, dark: boolean): {
  fillColor: string;
  outlineColor: string;
  fillOpacity: number;
  outlineOpacity: number;
  pulseHz: number;
} {
  if (severity === 'critical') {
    return dark
      ? { fillColor: '#ff5c52', outlineColor: '#ff7b72', fillOpacity: 0.25, outlineOpacity: 0.94, pulseHz: 2.2 }
      : { fillColor: '#dc2626', outlineColor: '#b91c1c', fillOpacity: 0.24, outlineOpacity: 0.95, pulseHz: 2.2 };
  }
  if (severity === 'warning') {
    return dark
      ? { fillColor: '#ffab40', outlineColor: '#ffc46b', fillOpacity: 0.21, outlineOpacity: 0.88, pulseHz: 1.4 }
      : { fillColor: '#d97706', outlineColor: '#b45309', fillOpacity: 0.2, outlineOpacity: 0.9, pulseHz: 1.4 };
  }
  return dark
    ? { fillColor: '#f2cc60', outlineColor: '#fae08c', fillOpacity: 0.17, outlineOpacity: 0.78, pulseHz: 0.9 }
    : { fillColor: '#ca8a04', outlineColor: '#a16207', fillOpacity: 0.17, outlineOpacity: 0.82, pulseHz: 0.9 };
}

/**
 * 构建冲突预测点 3D 告警光环、准星、停让点与双车连线。
 * 自动兼容 `ConflictPrediction`（vision-conflict）与 `PredictedConflict`（dispatch/types）。
 */
export function buildConflictHalos3D(
  conflicts: readonly Stage3DConflictInput[] | null | undefined,
  robots: readonly Pick<RobotPoseLike3D, 'robot' | 'xM' | 'yM'>[] = [],
  dark = true,
): ConflictHalo3D[] {
  if (!Array.isArray(conflicts) || conflicts.length === 0) return [];

  const poseByRobot = new Map<RobotId, { xM: number; yM: number }>();
  for (const r of robots) {
    if (Number.isFinite(r.xM) && Number.isFinite(r.yM)) {
      poseByRobot.set(r.robot, { xM: r.xM, yM: r.yM });
    }
  }

  const haloY = STAGE3D_LAYER_Y.conflictHalo;
  const outlineY = STAGE3D_LAYER_Y.conflictOutline;
  const results: ConflictHalo3D[] = [];

  for (const raw of conflicts) {
    if (!raw || typeof raw !== 'object') continue;
    const pt = raw.conflictPoint;
    if (!isFinitePoint2D(pt)) continue;
    if (typeof raw.conflictRadiusM !== 'number' || !Number.isFinite(raw.conflictRadiusM) || raw.conflictRadiusM <= 0) {
      continue;
    }

    const outerRadiusM = Math.max(0.25, Math.min(6.0, raw.conflictRadiusM));
    const innerRadiusM = outerRadiusM * 0.78;
    const coreRadiusM = Math.max(0.12, outerRadiusM * 0.32);

    let conflictId: string;
    let pair: [RobotId, RobotId];
    let etaS: number;
    let severity: ConflictHaloSeverity;
    const holdPoints: Array<[number, number, number]> = [];

    if (isConflictPredictionShape(raw)) {
      conflictId = raw.conflictId || `conflict:${raw.robots[0]}-${raw.robots[1]}`;
      pair = [raw.robots[0], raw.robots[1]];
      etaS = Number.isFinite(raw.etaS) ? Math.max(0, raw.etaS) : 0;
      severity =
        raw.severity === 'critical' || raw.severity === 'warning' || raw.severity === 'advisory'
          ? raw.severity
          : inferSeverityFromEta(etaS);
      if (Array.isArray(raw.participants)) {
        for (const p of raw.participants) {
          if (p?.holdPoint && isFinitePoint2D(p.holdPoint)) {
            holdPoints.push([p.holdPoint.xM, outlineY, p.holdPoint.yM]);
          }
        }
      }
    } else {
      conflictId = raw.id || `conflict:${raw.robotA}-${raw.robotB}`;
      pair = [raw.robotA, raw.robotB];
      etaS = Number.isFinite(raw.etaMs) ? Math.max(0, raw.etaMs / 1000) : 0;
      severity = inferSeverityFromEta(etaS);
    }

    const linkSegments: Float32Array[] = [];
    for (const robotId of pair) {
      const rp = poseByRobot.get(robotId);
      if (!rp) continue;
      linkSegments.push(new Float32Array([rp.xM, outlineY, rp.yM, pt.xM, outlineY, pt.yM]));
    }

    const arm = coreRadiusM * 0.9;
    const crosshairSegments = new Float32Array([
      pt.xM - arm, outlineY, pt.yM,
      pt.xM + arm, outlineY, pt.yM,
      pt.xM, outlineY, pt.yM - arm,
      pt.xM, outlineY, pt.yM + arm,
    ]);

    const style = conflictStyle(severity, dark);
    results.push({
      conflictId,
      severity,
      robots: pair,
      etaS,
      center: [pt.xM, haloY, pt.yM],
      outlineY,
      innerRadiusM,
      outerRadiusM,
      coreRadiusM,
      fillColor: style.fillColor,
      outlineColor: style.outlineColor,
      fillOpacity: style.fillOpacity,
      outlineOpacity: style.outlineOpacity,
      pulseHz: style.pulseHz,
      linkSegments,
      crosshairSegments,
      holdPoints,
      depthWrite: false,
      transparent: true,
      renderOrderFill: 22,
      renderOrderOutline: 23,
    });
  }

  return results;
}

function classifySingleStatusToken(token: Robot3DStatusLike): Robot3DStatusHaloKind | null {
  switch (token) {
    case 'estop_locked':
    case 'estop_latched':
      return 'estop_locked';
    case 'single_stop_locked':
    case 'single_stopped':
      return 'single_stop_locked';
    case 'yield_hold':
    case 'yielding_stopped':
    case 'yielding_decelerate':
      return 'yield_hold';
    default:
      return null;
  }
}

const HALO_SEVERITY_RANK: Readonly<Record<Robot3DStatusHaloKind, number>> = {
  yield_hold: 1,
  single_stop_locked: 2,
  estop_locked: 3,
};

/**
 * 解析单台机器人的 3D 状态光环类型，严格遵循安全优先级：
 * `estop_locked` > `single_stop_locked` > `yield_hold` > `null`。
 */
export function resolveRobotStatusHaloKind(
  ...candidates: Robot3DStatusLike[]
): Robot3DStatusHaloKind | null {
  let winner: Robot3DStatusHaloKind | null = null;
  for (const token of candidates) {
    const kind = classifySingleStatusToken(token);
    if (!kind) continue;
    if (!winner || HALO_SEVERITY_RANK[kind] > HALO_SEVERITY_RANK[winner]) {
      winner = kind;
    }
  }
  return winner;
}

function statusHaloStyle(kind: Robot3DStatusHaloKind, dark: boolean): {
  bandWidthM: number;
  fillColor: string;
  outlineColor: string;
  fillOpacity: number;
  outlineOpacity: number;
  pulseHz: number;
  doubleRing: boolean;
} {
  switch (kind) {
    case 'estop_locked':
      return dark
        ? {
            bandWidthM: 0.26,
            fillColor: '#ff3b30',
            outlineColor: '#ff6961',
            fillOpacity: 0.28,
            outlineOpacity: 0.96,
            pulseHz: 2.6,
            doubleRing: true,
          }
        : {
            bandWidthM: 0.26,
            fillColor: '#dc2626',
            outlineColor: '#991b1b',
            fillOpacity: 0.26,
            outlineOpacity: 0.96,
            pulseHz: 2.6,
            doubleRing: true,
          };
    case 'single_stop_locked':
      return dark
        ? {
            bandWidthM: 0.2,
            fillColor: '#ff7043',
            outlineColor: '#ff9e80',
            fillOpacity: 0.25,
            outlineOpacity: 0.92,
            pulseHz: 1.6,
            doubleRing: true,
          }
        : {
            bandWidthM: 0.2,
            fillColor: '#ea580c',
            outlineColor: '#c2410c',
            fillOpacity: 0.23,
            outlineOpacity: 0.92,
            pulseHz: 1.6,
            doubleRing: true,
          };
    case 'yield_hold':
      return dark
        ? {
            bandWidthM: 0.16,
            fillColor: '#f2cc60',
            outlineColor: '#ffe082',
            fillOpacity: 0.23,
            outlineOpacity: 0.88,
            pulseHz: 1.1,
            doubleRing: false,
          }
        : {
            bandWidthM: 0.16,
            fillColor: '#d97706',
            outlineColor: '#b45309',
            fillOpacity: 0.22,
            outlineOpacity: 0.9,
            pulseHz: 1.1,
            doubleRing: false,
          };
  }
}

function validFootprint(fp?: RobotFootprint): RobotFootprint {
  if (
    fp &&
    Number.isFinite(fp.lengthM) &&
    fp.lengthM > 0.1 &&
    Number.isFinite(fp.widthM) &&
    fp.widthM > 0.1
  ) {
    return fp;
  }
  return DEFAULT_FOOTPRINT;
}

/**
 * 构建处于 `yield_hold` / `single_stop_locked` / `estop_locked` 机器人的 3D 状态光环。
 * 光环内半径基于机器人精确外接圆半径（`hypot(L, W) / 2 + 0.08m`），确保完整包裹旋转保险杠。
 */
export function buildRobotStatusHalos3D(
  robots: readonly RobotPoseLike3D[] | null | undefined,
  statusMap?: ReadonlyMap<RobotId, Robot3DStatusLike> | Record<number, Robot3DStatusLike> | null,
  dark = true,
): RobotStatusHalo3D[] {
  if (!Array.isArray(robots) || robots.length === 0) return [];

  const haloY = STAGE3D_LAYER_Y.robotStatusHalo;
  const outlineY = STAGE3D_LAYER_Y.robotStatusOutline;
  const results: RobotStatusHalo3D[] = [];

  for (const r of robots) {
    if (!r || !Number.isFinite(r.xM) || !Number.isFinite(r.yM)) continue;
    const mapped =
      statusMap instanceof Map
        ? statusMap.get(r.robot)
        : statusMap && typeof statusMap === 'object'
          ? (statusMap as Record<number, Robot3DStatusLike>)[r.robot]
          : undefined;

    const kind = resolveRobotStatusHaloKind(r.statusHalo, r.motionDirective, r.yieldMode, mapped);
    if (!kind) continue;

    const fp = validFootprint(r.footprint);
    const circumradiusM = Math.hypot(fp.lengthM, fp.widthM) / 2;
    const innerRadiusM = circumradiusM + 0.08;
    const style = statusHaloStyle(kind, dark);
    const outerRadiusM = innerRadiusM + style.bandWidthM;

    results.push({
      robot: r.robot,
      kind,
      center: [r.xM, haloY, r.yM],
      outlineY,
      innerRadiusM,
      outerRadiusM,
      fillColor: style.fillColor,
      outlineColor: style.outlineColor,
      fillOpacity: style.fillOpacity,
      outlineOpacity: style.outlineOpacity,
      pulseHz: style.pulseHz,
      doubleRing: style.doubleRing,
      depthWrite: false,
      transparent: true,
      renderOrderFill: 24,
      renderOrderOutline: 25,
    });
  }

  return results;
}

/** 生成水平面圆形闭合轮廓点序列（XZ 平面，位于指定 yM） */
export function buildCircleOutlinePoints3D(
  centerX: number,
  centerZ: number,
  radiusM: number,
  yM: number,
  segments = 48,
): Float32Array {
  const segs = Math.max(12, Math.floor(segments));
  const out = new Float32Array((segs + 1) * 3);
  for (let i = 0; i <= segs; i++) {
    const theta = (i / segs) * Math.PI * 2;
    out[i * 3] = centerX + Math.cos(theta) * radiusM;
    out[i * 3 + 1] = yM;
    out[i * 3 + 2] = centerZ + Math.sin(theta) * radiusM;
  }
  return out;
}

/* ============================================================
 * Three.js 显存资源统一释放工具（去重防重复 dispose）
 * ============================================================ */

export interface DisposableResource {
  dispose(): void;
}

/** 安全释放一组 Three.js 几何体/材质/纹理（去重并忽略空引用），防止切换四区/巡边时显存泄漏 */
export function disposeThreeResources(
  resources: Iterable<DisposableResource | null | undefined>,
): number {
  const unique = new Set<DisposableResource>();
  for (const res of resources) {
    if (res && typeof res.dispose === 'function') {
      unique.add(res);
    }
  }
  for (const res of unique) {
    res.dispose();
  }
  return unique.size;
}

export { STAGE_ZONE_KINDS };
