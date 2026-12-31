/**
 * stageZoneGeometry —— 舞台四区多边形几何、全车身 OBB 判定与安全区边界巡边桥接（§10.24 / §10.26）。
 *
 * 几何判定、合法性校验与开演前低速巡边全部直接委托 `@roboatc/field-model` 的权威实现：
 *  - `createDefaultStageZones`：按舞台尺寸生成合法无重叠四区（含环形安全区）；
 *  - `evaluateRobotPoseInZones`：全车身 OBB（0.9×0.8m 旋转包围盒）越界/禁入与限速判定；
 *  - `validateStageZones`：四区互斥无内部重叠、边界/内洞合法性与自交校验；
 *  - `generatePerimeterPaths`：沿安全区内边界在可通行侧无欠切缩进生成巡边路径并做 OBB 全车身校验。
 *
 * 现场默认速度上限（互动区 0.8 m/s、巡边 0.5 m/s、进退场区 0.6 m/s）均为未实车确认的草稿初值
 * （confirmedOnRobot: false），UI 须显著标注“待实车确认”。
 */
import {
  validateStageZoneConfig,
  type LadderLevel,
  type PoseSample,
  type RobotId,
  type StageOperationMode,
  type StagePoint2D,
  type StageZoneConfig,
  type StageZonePolygon,
  type StageZoneSpeedPolicy,
} from '@roboatc/show-protocol';
import {
  DEFAULT_FOOTPRINT,
  classifyPointInZones,
  createDefaultStageZones,
  evaluateRobotPoseInZones,
  generatePerimeterPaths,
  pointInSimplePolygon,
  pointInStageZone,
  pointToSegmentDist,
  polygonSignedArea,
  validateStageZones,
  type FieldMap,
  type PerimeterGenerationResult,
  type PerimeterVerificationReport,
  type PoseZoneEvaluation,
  type RobotFootprint,
  type RobotShowPath,
  type StageConfig,
} from '@roboatc/field-model';

/** 未经实车确认的现场速度策略草稿默认初值（m/s） */
export const DRAFT_STAGE_SPEED_POLICY: StageZoneSpeedPolicy = {
  perimeterMaxSpeedMps: 0.5,
  interactionMaxSpeedMps: 0.8,
  entryExitMaxSpeedMps: 0.6,
  confirmedOnRobot: false,
};

/** 巡边路径沿安全区内边界向可通行侧的默认额外净距余量（m） */
export const DEFAULT_PERIMETER_CLEARANCE_M = 0.2;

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
 * 按舞台尺寸经 `@roboatc/field-model` 生成默认四区布局（§10.26）：
 * 采用带内洞的封闭环形安全区 + 前缘互动区 + 主表演区 + 后台进退场区，
 * 确保出厂配置直接通过 `validateStageZones` 与 `generatePerimeterPaths` 校验。
 */
export function createDefaultStageZoneConfig(
  fieldMapId: string,
  widthM: number,
  depthM: number,
  speedPolicy: StageZoneSpeedPolicy = DRAFT_STAGE_SPEED_POLICY,
): StageZoneConfig {
  return createDefaultStageZones(
    { widthM, depthM },
    {
      fieldMapId,
      closedSafetyRing: true,
      interactionMaxSpeedMps: speedPolicy.interactionMaxSpeedMps,
      entryExitMaxSpeedMps: speedPolicy.entryExitMaxSpeedMps,
      perimeterMaxSpeedMps: speedPolicy.perimeterMaxSpeedMps,
      perimeterClearanceM: DEFAULT_PERIMETER_CLEARANCE_M,
      confirmedOnRobot: speedPolicy.confirmedOnRobot,
    },
  );
}

/** 委托 `@roboatc/field-model` 的单环点包含判定（支持边界闭集/严格内部） */
export function pointInRing(
  pt: StagePoint2D,
  ring: readonly StagePoint2D[],
  includeBoundary = true,
): boolean {
  return pointInSimplePolygon(pt, ring, includeBoundary);
}

/** 委托 `@roboatc/field-model` 的多边形（含内洞 fail-closed）点包含判定 */
export function pointInZone(pt: StagePoint2D, zone: StageZonePolygon): boolean {
  return pointInStageZone(pt, zone, true);
}

/** 判定世界坐标点所属最高优先级分区（安全区优先） */
export function classifyPointZone(
  pt: StagePoint2D,
  config: StageZoneConfig,
): StageZonePolygon | null {
  return classifyPointInZones(pt, config)[0] ?? null;
}

/**
 * 全车身 OBB 舞台四区判定（直接委托 `@roboatc/field-model` `evaluateRobotPoseInZones`）：
 * 检测四角点与安全区精确距离、交叠面积、跨区最严限速与安全阶梯叠加限速。
 */
export function evaluateRobotObbZone(
  pose: Pick<PoseSample, 'xM' | 'yM' | 'headingRad'>,
  config: StageZoneConfig | undefined,
  stage: StageConfig,
  opts?: {
    footprint?: RobotFootprint;
    mode?: StageOperationMode;
    ladderLevel?: LadderLevel;
    robotMaxSpeedMps?: number;
  },
): PoseZoneEvaluation {
  return evaluateRobotPoseInZones(pose, config, {
    stage,
    footprint: opts?.footprint ?? DEFAULT_FOOTPRINT,
    mode: opts?.mode ?? 'show',
    ladderLevel: opts?.ladderLevel,
    robotMaxSpeedMps: opts?.robotMaxSpeedMps,
  });
}

/** 点到线段最短距离（米） */
export function pointToSegmentDistM(p: StagePoint2D, a: StagePoint2D, b: StagePoint2D): number {
  return pointToSegmentDist(p, a, b);
}

/** 简单多边形有符号面积（m²，正为逆时针） */
export function signedRingArea(ring: readonly StagePoint2D[]): number {
  return polygonSignedArea(ring);
}

/** 计算多边形（或环形安全区标签避让后的）标注文字位置 */
export function polygonLabelPoint(zone: StageZonePolygon): StagePoint2D {
  const ring = zone.polygon;
  if (ring.length === 0) return { xM: 0, yM: 0 };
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

export interface ComputedPerimeterResult {
  loop: StagePoint2D[];
  paths: RobotShowPath[];
  verification: PerimeterVerificationReport | null;
  error: string | null;
  raw: PerimeterGenerationResult | null;
}

/**
 * 直接调用 `@roboatc/field-model` 的 `generatePerimeterPaths` 计算全队低速巡边路径与安全校验结果。
 * 若当前四区配置非法、重叠或可通行区域过窄，fail-closed 返回空路径并携带明确错误信息。
 */
export function computePerimeterFromFieldModel(
  teams: readonly RobotId[],
  stageOrMap: StageConfig | FieldMap,
  config: StageZoneConfig,
  opts?: { footprint?: RobotFootprint; ladderLevel?: LadderLevel },
): ComputedPerimeterResult {
  const effectiveTeams = teams.length > 0 ? teams : [9001];
  try {
    const res = generatePerimeterPaths(effectiveTeams, stageOrMap, {
      stageZones: config,
      footprint: opts?.footprint ?? DEFAULT_FOOTPRINT,
      clearanceMarginM: Math.max(0, config.perimeterClearanceM),
      maxSpeedMps: config.speedPolicy.perimeterMaxSpeedMps,
      verifySafety: true,
      ladderLevel: opts?.ladderLevel,
    });
    const loop = res.centerlineLoop.length >= 2
      ? [...res.centerlineLoop, res.centerlineLoop[0]!]
      : [];
    return {
      loop,
      paths: res.paths,
      verification: res.verification,
      error: res.verification.ok ? null : (res.verification.errors[0] ?? '巡边安全校验未通过'),
      raw: res,
    };
  } catch (err) {
    return {
      loop: [],
      paths: [],
      verification: null,
      error: err instanceof Error ? err.message : String(err),
      raw: null,
    };
  }
}

/**
 * 计算开演前低速巡边路径预览（直接委托 `generatePerimeterPaths`，失败时 fail-closed 返回空环）。
 */
export function computePerimeterPreviewLoop(
  config: StageZoneConfig,
  widthM: number,
  depthM: number,
  teams: readonly RobotId[] = [9001],
): StagePoint2D[] {
  return computePerimeterFromFieldModel(teams, { widthM, depthM }, config).loop;
}

/**
 * 校验带完整几何健全性检查的四区配置：
 * 直接复用 `@roboatc/field-model` 的 `validateStageZones`（多边形自交、内洞包含、分区互斥无重叠、
 * 舞台物理边界）与 `@roboatc/show-protocol` 的 `validateStageZoneConfig`。
 */
export function validateStageZoneConfigWithGeometry(
  config: StageZoneConfig,
  stage?: StageConfig,
): string[] {
  const fieldIssues = validateStageZones(config, {
    ...(stage ? { stage } : {}),
    requireAllFourKinds: false,
  }).map((issue) => issue.message);
  if (fieldIssues.length > 0) return fieldIssues;
  return validateStageZoneConfig(config);
}

/** 安全解析外部导入的 StageZoneConfig JSON（容错边界，永不崩溃） */
export function parseStageZoneConfigJson(
  text: string,
  stage?: StageConfig,
): { config: StageZoneConfig } | { error: string } {
  try {
    const parsed: unknown = JSON.parse(text);
    const errors = validateStageZoneConfig(parsed);
    if (errors.length > 0) {
      return { error: errors.slice(0, 3).join('; ') };
    }
    const cfg = parsed as StageZoneConfig;
    const geomErrors = validateStageZoneConfigWithGeometry(cfg, stage);
    if (geomErrors.length > 0) {
      return { error: geomErrors.slice(0, 3).join('; ') };
    }
    return { config: cfg };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}
