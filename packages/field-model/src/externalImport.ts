/**
 * externalImport —— §10.9 外部自动路径导入、PathPlanner `settings.json` 伴读、
 * 显式 SE(2) 坐标变换与多机保险杠安全裕度膨胀 OBB-SAT 干涉检查（ADR-0013）。
 *
 * 设计红线与不变量：
 *  1. 绝不使用 eval，所有外部 JSON 视为不可信输入，损坏数据/NaN/Infinity/缺关键点均返回结构化错误；
 *  2. 显式数学坐标变换（SE(2) 刚体变换矩阵，完全可逆，绝不手写近似）；
 *  3. 双代 PathPlanner `settings.json`（2025/2026 扁平格式 & 2024/2023 兼容格式）伴读，
 *     自动绑定真实保险杠尺寸（长×宽+偏置）与动力学参数，不静默退回默认估算；
 *  4. 保险杠安全裕度膨胀 OBB-SAT 碰撞/裕度侵入检测：同时给出精确物理净距、SAT 侵入深度、
 *     最早冲突时刻与舞台四区安全区边界复核。
 */
import type {
  OBB,
  RobotFootprint,
  RobotShowPath,
  Show,
  StageConfig,
  Waypoint,
} from './index.ts';
import {
  DEFAULT_FOOTPRINT,
  DEFAULT_STAGE,
  poseToOBB,
} from './index.ts';
import {
  evaluateRobotPoseInZones,
  segmentToSegmentDist,
  type Point2D,
  type StageOperationMode,
  type StageZoneConfig,
  type StageZoneViolation,
} from './stageZones.ts';

/* ============================================================
 * 基础类型与结构化错误定义
 * ============================================================ */

export type ExternalFormat =
  | 'pathplanner-path'
  | 'pathplanner-settings'
  | 'choreo-traj'
  | 'ghostauto'
  | 'roboatc-path';

export type ExternalImportErrorCode =
  | 'EMPTY_INPUT'
  | 'INVALID_JSON'
  | 'UNRECOGNIZED_FORMAT'
  | 'INVALID_SCHEMA'
  | 'INVALID_NUMBER'
  | 'INSUFFICIENT_WAYPOINTS'
  | 'INVALID_TIMESTAMPS'
  | 'INVALID_DIMENSIONS'
  | 'INVALID_TRANSFORM';

export interface ExternalImportError {
  code: ExternalImportErrorCode;
  message: string;
  format?: ExternalFormat;
  field?: string;
}

export type ExternalResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: ExternalImportError };

export interface DetectedExternalFormat {
  format: ExternalFormat;
  version: string | null;
}

/** 显式 2D 刚体变换（SE(2)）：p_out = R(rotationRad) * p_in + [offsetX, offsetY] */
export interface CoordinateTransform2D {
  /** 平移 X 分量（米） */
  offsetX: number;
  /** 平移 Y 分量（米） */
  offsetY: number;
  /** 逆时针旋转角（弧度） */
  rotationRad: number;
}

export type Matrix3x3 = readonly [
  readonly [number, number, number],
  readonly [number, number, number],
  readonly [number, number, number],
];

/** 官方 FRC 赛季场地尺寸预设（米，用于 FRC 左下角原点 → RoboATC 舞台中心原点映射） */
export const FRC_FIELD_PRESETS = {
  /** 2026 FRC 官方场地（16.541 × 8.069 m） */
  frc2026: { lengthM: 16.541, widthM: 8.069 },
  /** 2025 FRC 官方场地（Reefscape，690.876 in × 317.0 in） */
  frc2025: { lengthM: 17.548, widthM: 8.052 },
  /** 2024 FRC 官方场地（Crescendo，651.22 in × 323.25 in） */
  frc2024: { lengthM: 16.54, widthM: 8.21 },
  /** RoboATC 默认舞台尺寸（12 × 8 m，与 DEFAULT_STAGE 一致） */
  defaultStage: { lengthM: 12, widthM: 8 },
} as const;

export type FrcFieldPresetKey = keyof typeof FRC_FIELD_PRESETS;

/** PathPlanner settings.json 伴读出的真实机器人物理档案 */
export interface CompanionRobotSettings {
  format: 'pathplanner-settings-2025' | 'pathplanner-settings-legacy';
  /** 含保险杠真实外廓尺寸（米） */
  footprint: RobotFootprint;
  /** 保险杠中心相对里程计中心的本体系偏置（米，+x 前 / +y 左） */
  bumperOffsetM: { xM: number; yM: number };
  holonomic: boolean;
  massKg?: number;
  moiKgM2?: number;
  maxDriveSpeedMps?: number;
  driveWheelRadiusM?: number;
  driveGearing?: number;
  wheelCOF?: number;
  driveMotorType?: string;
  driveCurrentLimitA?: number;
  trackwidthM?: number;
  defaultConstraints?: {
    maxVelocityMps?: number;
    maxAccelerationMps2?: number;
    maxAngularVelocityDegPerS?: number;
    maxAngularAccelerationDegPerS2?: number;
    nominalVoltageV?: number;
  };
  moduleLocations: Array<{ xM: number; yM: number }>;
  /** 文件中存在但因非有限/越界被拒绝的字段名 → 原始值 */
  rejectedFields: Record<string, unknown>;
  warnings: string[];
}

export interface ImportedEventMarker {
  name: string;
  /** 对应 RoboATC 演出时钟时刻（微秒） */
  tShowUs: number;
  /** 可选结束时刻（PathPlanner 区间型事件标记） */
  endTShowUs?: number;
  /** 变换到舞台坐标系后的触发位置（米） */
  xM: number;
  yM: number;
  /** 原始路径相对位置（如 PathPlanner waypointRelativePos 或 Choreo target 索引） */
  sourcePos?: number;
  /** 从嵌套命令树中提取的具名动作列表 */
  commandNames: string[];
}

export interface ImportedSplitMarker {
  index: number;
  tShowUs: number;
  xM: number;
  yM: number;
}

export interface ImportedExternalPath {
  format: Exclude<ExternalFormat, 'pathplanner-settings'>;
  formatVersion: string | null;
  name: string;
  path: RobotShowPath;
  durationS: number;
  pathLengthM: number;
  /** 绑定后的真实保险杠外廓（米） */
  footprint: RobotFootprint;
  /** 保险杠相对里程计中心偏置（米） */
  bumperOffsetM: { xM: number; yM: number };
  footprintSource: 'settings.json' | 'embedded-config' | 'default';
  holonomic: boolean;
  companionSettings: CompanionRobotSettings | null;
  transformApplied: CoordinateTransform2D;
  events: ImportedEventMarker[];
  splits: ImportedSplitMarker[];
  sampleStats: {
    rawCount: number;
    outputCount: number;
    maxSpeedMps: number;
  };
  warnings: string[];
}

export interface ExternalImportOptions {
  /** 目标队号（导入后写入 RobotShowPath.robot；缺省时复用文件内队号或回退 9001） */
  targetRobot?: number;
  /** 可选文件名提示（仅用于友好展示名，不作为格式权威判定） */
  filename?: string;
  /** 已解析的 PathPlanner settings.json 伴读结果 */
  companionSettings?: CompanionRobotSettings | null;
  /** 原始 PathPlanner settings.json 文本或对象（传入后自动解析并绑定） */
  companionSettingsInput?: string | unknown;
  /** 显式坐标变换；未传时默认恒等变换（除非开启 fieldCenterToStage） */
  transform?: CoordinateTransform2D;
  /** 快捷显式映射：将 FRC 场地左下角米制原点居中对齐到 RoboATC 舞台中心 */
  fieldCenterToStage?: {
    fieldLengthM: number;
    fieldWidthM: number;
    rotationRad?: number;
    stageOffsetX?: number;
    stageOffsetY?: number;
  };
  /** PathPlanner .path 采样方式：按时间均匀采样（默认）或按弧长均匀采样 */
  samplingMode?: 'time' | 'arclength';
  /** 按时间采样步长（秒，默认 0.05s = 20Hz） */
  sampleStepS?: number;
  /** 按弧长采样步长（米，默认 0.10m） */
  sampleStepM?: number;
  /** 可选起始演出时刻偏移（微秒，默认 0） */
  startTimeShowUs?: number;
  /** 缺省保险杠尺寸（仅在无伴读配置且文件未自带保险杠时使用） */
  fallbackFootprint?: RobotFootprint;
}

/* ============================================================
 * 几何安全裕度 & OBB-SAT 干涉检查类型（§10.9 / ADR-0013）
 * ============================================================ */

/** 默认保险杠安全裕度（米；几何安全裕度基准） */
export const DEFAULT_BUMPER_MARGIN_M = 0.15;

export type MarginInflationMode = 'shared-clearance' | 'per-robot-shell';

export interface ObbSatResult {
  intersects: boolean;
  /** 相交时的精确 MTV 最小穿透深度（米）；分离时为 0 */
  penetrationDepthM: number;
  /** 分离时为两矩形间的精确欧氏最小净距（米）；相交时为 0 */
  actualDistanceM: number;
  /** 最小重叠轴或最大分离轴（单位向量） */
  axis: { x: number; y: number };
}

export interface ObbMarginCheckResult {
  status: 'safe' | 'margin-intrusion' | 'collision';
  /** 真实物理保险杠是否直接相交 */
  physicalCollision: boolean;
  /** 膨胀安全裕度后的 OBB 是否相交（含物理碰撞） */
  marginIntrusion: boolean;
  /** 真实物理保险杠之间的精确欧氏最小净距（米；物理相交为 0） */
  actualClearanceM: number;
  /** 真实物理保险杠 SAT 穿透深度（米；未物理相交为 0） */
  physicalPenetrationM: number;
  /** 裕度膨胀 OBB 的 SAT 侵入深度（米；无裕度侵入为 0） */
  penetrationDepthM: number;
}

export interface InterferenceRobotInput {
  robot: number;
  path: RobotShowPath;
  /** 该机真实含保险杠尺寸（米） */
  footprint: RobotFootprint;
  /** 可选保险杠相对里程计中心偏置（米） */
  bumperOffsetM?: { xM: number; yM: number };
}

export interface BumperInterferenceOptions {
  /** 保险杠安全裕度（米，默认 0.15m） */
  marginM?: number;
  /**
   * 裕度膨胀口径：
   *  - 'shared-clearance'（默认）：每机各外扩 marginM/2，两车面面最小允许净距恰好为 marginM（与舞台安全区安全余量口径一致）；
   *  - 'per-robot-shell'：每机各外扩完整 marginM，两车面面最小允许净距为 2*marginM。
   */
  marginMode?: MarginInflationMode;
  /** 统一时间轴采样间隔（秒，默认 0.02s = 50Hz） */
  sampleIntervalS?: number;
  /** 舞台尺寸（米，默认 DEFAULT_STAGE） */
  stage?: StageConfig;
  /** 舞台四区配置（提供时逐帧用真实 OBB + marginM 复核安全区边界与四区规则） */
  stageZones?: StageZoneConfig;
  /** 四区检查运行模式（默认 'show'） */
  zoneMode?: StageOperationMode;
  /** 四区检查是否允许首尾途经进退场区（默认 false） */
  allowEntryExitTransit?: boolean;
}

export interface PairInterferenceSummary {
  robotA: number;
  robotB: number;
  status: 'safe' | 'margin-intrusion' | 'collision';
  /** 全时间轴上真实保险杠之间的最小实际净距（米） */
  minActualClearanceM: number;
  /** 最小实际净距发生时刻（秒） */
  minClearanceTimeS: number;
  /** 最早出现裕度侵入或碰撞的时刻（秒；安全为 null） */
  earliestConflictTimeS: number | null;
  /** 最早出现真实物理保险杠碰撞的时刻（秒；无物理碰撞为 null） */
  earliestPhysicalCollisionTimeS: number | null;
  /** 最大裕度侵入深度（米；安全为 0） */
  maxPenetrationDepthM: number;
  /** 最大物理穿透深度（米；无物理碰撞为 0） */
  maxPhysicalPenetrationM: number;
  /** 发生最大侵入/冲突时的两车中心中点（米） */
  conflictPointM: { xM: number; yM: number } | null;
  /** 存在裕度侵入或碰撞的采样帧数 */
  conflictFrames: number;
}

export interface RobotZoneViolationSample {
  robot: number;
  tShowS: number;
  xM: number;
  yM: number;
  headingRad: number;
  safetyClearanceM: number;
  violation: StageZoneViolation;
}

export interface RobotZoneAuditSummary {
  robot: number;
  ok: boolean;
  /** 全程距舞台安全区的最小实际净距（米；旧模式无安全区为 Infinity） */
  minSafetyClearanceM: number;
  earliestViolationTimeS: number | null;
  violationCount: number;
  firstViolationMessage: string | null;
  violations: RobotZoneViolationSample[];
}

export interface MultiRobotInterferenceReport {
  /** 仅当全车对零冲突且舞台/四区安全复核全部通过时为 true */
  ok: boolean;
  marginM: number;
  marginMode: MarginInflationMode;
  sampleIntervalS: number;
  durationS: number;
  sampledFrames: number;
  /** 全部车对中的最小实际保险杠净距（米；不足两车为 Infinity） */
  minActualClearanceM: number;
  /** 全部车对中的最大侵入深度（米；全部安全为 0） */
  maxPenetrationDepthM: number;
  pairs: PairInterferenceSummary[];
  /** 仅含 status !== 'safe' 的冲突车对，按 earliestConflictTimeS 升序 */
  conflicts: PairInterferenceSummary[];
  zoneAudits: RobotZoneAuditSummary[];
  zoneViolations: RobotZoneViolationSample[];
}

/* ============================================================
 * 基础数学与校验工具
 * ============================================================ */

const EPS = 1e-9;
const DEG_TO_RAD = Math.PI / 180;
const MIN_FOOTPRINT_M = 0.15;
const MAX_FOOTPRINT_M = 3.0;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isFiniteNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function safeStartUs(v: number | undefined): number {
  return isFiniteNum(v) ? Math.max(0, Math.round(v)) : 0;
}

function clampFinite(
  v: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const n = isFiniteNum(v) ? v : fallback;
  return Math.max(min, Math.min(max, n));
}

function isPlausibleFootprint(lengthM: number, widthM: number): boolean {
  return (
    Number.isFinite(lengthM) &&
    Number.isFinite(widthM) &&
    lengthM >= MIN_FOOTPRINT_M &&
    lengthM <= MAX_FOOTPRINT_M &&
    widthM >= MIN_FOOTPRINT_M &&
    widthM <= MAX_FOOTPRINT_M
  );
}

/** 将角度规整到 (-π, π] */
function normalizeAngleRad(angleRad: number): number {
  if (!Number.isFinite(angleRad)) return 0;
  let a = angleRad % (2 * Math.PI);
  if (a > Math.PI) a -= 2 * Math.PI;
  if (a <= -Math.PI) a += 2 * Math.PI;
  return Object.is(a, -0) ? 0 : a;
}

/** 最短角差 wrap(to - from) ∈ (-π, π] */
export function shortestAngleDeltaRad(fromRad: number, toRad: number): number {
  return normalizeAngleRad(toRad - fromRad);
}

function fail<T>(
  code: ExternalImportErrorCode,
  message: string,
  extra?: { format?: ExternalFormat; field?: string },
): ExternalResult<T> {
  return {
    ok: false,
    error: {
      code,
      message,
      ...(extra?.format ? { format: extra.format } : {}),
      ...(extra?.field ? { field: extra.field } : {}),
    },
  };
}

function ok<T>(value: T): ExternalResult<T> {
  return { ok: true, value };
}

function parseJsonSafe(rawInput: string | unknown): ExternalResult<unknown> {
  if (typeof rawInput === 'string') {
    const trimmed = rawInput.trim();
    if (!trimmed) {
      return fail('EMPTY_INPUT', '输入内容为空');
    }
    try {
      return ok(JSON.parse(trimmed));
    } catch (e) {
      return fail(
        'INVALID_JSON',
        `JSON 解析失败：${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
  if (rawInput === null || rawInput === undefined) {
    return fail('EMPTY_INPUT', '输入对象为空');
  }
  return ok(rawInput);
}

function readExprOrNumber(v: unknown): number | null {
  if (isFiniteNum(v)) return v;
  if (isRecord(v) && isFiniteNum(v.val)) return v.val;
  return null;
}

function readPointXY(v: unknown): { x: number; y: number } | null {
  if (Array.isArray(v) && v.length >= 2 && isFiniteNum(v[0]) && isFiniteNum(v[1])) {
    return { x: v[0], y: v[1] };
  }
  if (isRecord(v) && isFiniteNum(v.x) && isFiniteNum(v.y)) {
    return { x: v.x, y: v.y };
  }
  return null;
}

function stripExtension(filename?: string): string {
  if (!filename) return 'external-path';
  const base = filename.split(/[/\\]/).pop() ?? filename;
  const idx = base.lastIndexOf('.');
  return (idx > 0 ? base.slice(0, idx) : base).trim() || 'external-path';
}

/* ============================================================
 * 显式 SE(2) 坐标变换（完全可逆、精确矩阵乘法）
 * ============================================================ */

export function identityCoordinateTransform(): CoordinateTransform2D {
  return { offsetX: 0, offsetY: 0, rotationRad: 0 };
}

export function validateCoordinateTransform(t: CoordinateTransform2D): string | null {
  if (!t || typeof t !== 'object') return '坐标变换对象缺失';
  if (!isFiniteNum(t.offsetX) || !isFiniteNum(t.offsetY) || !isFiniteNum(t.rotationRad)) {
    return '坐标变换包含非有限数值（NaN/Infinity）';
  }
  return null;
}

/**
 * 构造显式「FRC 场地左下角米制原点 → RoboATC 舞台中心原点」SE(2) 变换矩阵：
 *   p_stage = R(rotationRad) * (p_frc - [fieldLengthM/2, fieldWidthM/2]) + [stageOffsetX, stageOffsetY]
 * 当 rotationRad = 0 且 stageOffset = (0, 0) 时，精确退化为 (x - L/2, y - W/2)，
 * 与 field-model/parseAprilTagLayout 坐标系转换逐字节一致。
 */
export function createFieldCenterToStageTransform(
  fieldLengthM: number,
  fieldWidthM: number,
  options?: { rotationRad?: number; stageOffsetX?: number; stageOffsetY?: number },
): CoordinateTransform2D {
  if (!(isFiniteNum(fieldLengthM) && fieldLengthM > 0 && isFiniteNum(fieldWidthM) && fieldWidthM > 0)) {
    throw new Error(`非法场地尺寸：fieldLengthM=${fieldLengthM}, fieldWidthM=${fieldWidthM}`);
  }
  const rotationRad = options?.rotationRad ?? 0;
  const stageOffsetX = options?.stageOffsetX ?? 0;
  const stageOffsetY = options?.stageOffsetY ?? 0;
  if (!isFiniteNum(rotationRad) || !isFiniteNum(stageOffsetX) || !isFiniteNum(stageOffsetY)) {
    throw new Error('坐标变换参数包含非有限数值');
  }
  const cx = fieldLengthM / 2;
  const cy = fieldWidthM / 2;
  const c = Math.cos(rotationRad);
  const s = Math.sin(rotationRad);
  return {
    offsetX: stageOffsetX - (c * cx - s * cy),
    offsetY: stageOffsetY - (s * cx + c * cy),
    rotationRad,
  };
}

/** 返回显式 3×3 齐次变换矩阵 */
export function coordinateTransformMatrix3x3(t: CoordinateTransform2D): Matrix3x3 {
  const err = validateCoordinateTransform(t);
  if (err) throw new Error(err);
  const c = Math.cos(t.rotationRad);
  const s = Math.sin(t.rotationRad);
  return [
    [c, -s, t.offsetX],
    [s, c, t.offsetY],
    [0, 0, 1],
  ];
}

/** SE(2) 精确解析逆变换：T^-1(T(p)) ≡ p */
export function inverseCoordinateTransform(t: CoordinateTransform2D): CoordinateTransform2D {
  const err = validateCoordinateTransform(t);
  if (err) throw new Error(err);
  const c = Math.cos(t.rotationRad);
  const s = Math.sin(t.rotationRad);
  // -R(-θ) * [tx, ty] = [-(c*tx + s*ty), s*tx - c*ty]
  const invX = -(c * t.offsetX + s * t.offsetY);
  const invY = s * t.offsetX - c * t.offsetY;
  return {
    offsetX: Object.is(invX, -0) ? 0 : invX,
    offsetY: Object.is(invY, -0) ? 0 : invY,
    rotationRad: Object.is(-t.rotationRad, -0) ? 0 : -t.rotationRad,
  };
}

/** SE(2) 变换复合：先应用 inner，再应用 outer（outer ∘ inner） */
export function composeCoordinateTransforms(
  outer: CoordinateTransform2D,
  inner: CoordinateTransform2D,
): CoordinateTransform2D {
  const e1 = validateCoordinateTransform(outer);
  const e2 = validateCoordinateTransform(inner);
  if (e1) throw new Error(e1);
  if (e2) throw new Error(e2);
  const c = Math.cos(outer.rotationRad);
  const s = Math.sin(outer.rotationRad);
  return {
    offsetX: c * inner.offsetX - s * inner.offsetY + outer.offsetX,
    offsetY: s * inner.offsetX + c * inner.offsetY + outer.offsetY,
    rotationRad: normalizeAngleRad(outer.rotationRad + inner.rotationRad),
  };
}

export function applyCoordinateTransformToPoint(
  xM: number,
  yM: number,
  t: CoordinateTransform2D,
): { xM: number; yM: number } {
  const c = Math.cos(t.rotationRad);
  const s = Math.sin(t.rotationRad);
  return {
    xM: c * xM - s * yM + t.offsetX,
    yM: s * xM + c * yM + t.offsetY,
  };
}

export function applyCoordinateTransformToPose(
  pose: { xM: number; yM: number; headingRad: number },
  t: CoordinateTransform2D,
): { xM: number; yM: number; headingRad: number } {
  const p = applyCoordinateTransformToPoint(pose.xM, pose.yM, t);
  return {
    xM: p.xM,
    yM: p.yM,
    headingRad: normalizeAngleRad(pose.headingRad + t.rotationRad),
  };
}

/* ============================================================
 * 格式自动探测（纯结构探测，不依赖扩展名，绝不 eval）
 * ============================================================ */

export function detectExternalFormat(
  rawInput: string | unknown,
): ExternalResult<DetectedExternalFormat> {
  const parsedRes = parseJsonSafe(rawInput);
  if (!parsedRes.ok) return parsedRes;
  const root = parsedRes.value;
  if (!isRecord(root)) {
    return fail('INVALID_SCHEMA', '根节点必须为 JSON 对象');
  }

  // 1. PathPlanner settings.json（2025/2026 扁平格式 或 2024 robotConfig 嵌套格式）
  const hasFlatSettings =
    ('robotWidth' in root || 'robotLength' in root) &&
    !('waypoints' in root) &&
    !('wayPoints' in root) &&
    !('trajectory' in root) &&
    !('states' in root) &&
    !('paths' in root);
  const hasLegacyNestedSettings =
    isRecord(root.robotConfig) &&
    ('robotWidth' in root.robotConfig || 'robotLength' in root.robotConfig) &&
    !('waypoints' in root) &&
    !('trajectory' in root);
  if (hasFlatSettings || hasLegacyNestedSettings) {
    const version = hasLegacyNestedSettings
      ? '2024-legacy'
      : 'flModuleX' in root || 'robotMass' in root || 'maxDriveSpeed' in root
        ? '2025+'
        : '2023-legacy';
    return ok({ format: 'pathplanner-settings', version });
  }

  // 2. Choreo .traj（v0/v1/v2/v3/2025+ 官方结构，或 RoboATC toChoreoTraj 导出结构）
  if (isRecord(root.trajectory) && Array.isArray(root.trajectory.samples)) {
    const ver =
      root.version !== undefined && root.version !== null ? String(root.version) : null;
    return ok({ format: 'choreo-traj', version: ver });
  }
  if (
    Array.isArray(root.samples) &&
    root.samples.length > 0 &&
    isRecord(root.samples[0]) &&
    ('timestamp' in root.samples[0] || 't' in root.samples[0]) &&
    'x' in root.samples[0] &&
    'y' in root.samples[0]
  ) {
    const ver =
      root.version !== undefined && root.version !== null ? String(root.version) : 'v1';
    return ok({ format: 'choreo-traj', version: ver });
  }

  // 3. PathPlanner .path（2024/2025/2026 waypoints 或 RoboATC wayPoints）
  if (
    (Array.isArray(root.waypoints) || Array.isArray(root.wayPoints)) &&
    !('robot' in root && Array.isArray(root.waypoints) && root.waypoints.some((w) => isRecord(w) && 'tShowUs' in w))
  ) {
    const wps = (Array.isArray(root.waypoints) ? root.waypoints : root.wayPoints) as unknown[];
    const looksLikePP =
      'goalEndState' in root ||
      'globalConstraints' in root ||
      'idealStartingState' in root ||
      'eventMarkers' in root ||
      wps.some((w) => isRecord(w) && 'anchor' in w);
    if (looksLikePP) {
      const ver =
        typeof root.version === 'string' || typeof root.version === 'number'
          ? String(root.version)
          : null;
      return ok({ format: 'pathplanner-path', version: ver });
    }
  }

  // 4. GhostAuto / PathBlender（states 对象数组 或 RoboATC toGhostAuto 元组数组）
  if (Array.isArray(root.states)) {
    const ver = typeof root.version === 'string' ? root.version : null;
    return ok({ format: 'ghostauto', version: ver });
  }
  if (
    Array.isArray(root.samples) &&
    (isRecord(root.bumper) || isRecord(root.bumperSize)) &&
    (root.samples.length === 0 || Array.isArray(root.samples[0]))
  ) {
    return ok({ format: 'ghostauto', version: 'roboatc-ghostauto' });
  }

  // 5. RoboATC 原生 RobotShowPath / Show / ShowBundle
  if (
    (typeof root.robot === 'number' && Array.isArray(root.waypoints)) ||
    (Array.isArray(root.paths) && 'durationShowUs' in root) ||
    ((root.type === 'roboatc-show-bundle' || root.type === 'ghpaths-show-bundle') &&
      isRecord(root.show))
  ) {
    const ver =
      typeof root.v === 'number'
        ? `v${root.v}`
        : typeof root.type === 'string'
          ? root.type
          : 'roboatc-path';
    return ok({ format: 'roboatc-path', version: ver });
  }

  return fail(
    'UNRECOGNIZED_FORMAT',
    '无法识别的外部路径或配置文件格式（支持 PathPlanner .path / settings.json、Choreo .traj、GhostAuto、RoboATC 路径 JSON）',
  );
}

/* ============================================================
 * PathPlanner settings.json 伴读解析（双代格式兼容）
 * ============================================================ */

const FLAT_MODULE_PAIRS = [
  ['flModuleX', 'flModuleY'],
  ['frModuleX', 'frModuleY'],
  ['blModuleX', 'blModuleY'],
  ['brModuleX', 'brModuleY'],
] as const;

export function parsePathPlannerSettings(
  rawInput: string | unknown,
): ExternalResult<CompanionRobotSettings> {
  const parsedRes = parseJsonSafe(rawInput);
  if (!parsedRes.ok) return parsedRes;
  const root = parsedRes.value;
  if (!isRecord(root)) {
    return fail('INVALID_SCHEMA', 'settings.json 根节点必须为对象', {
      format: 'pathplanner-settings',
    });
  }

  const isNestedLegacy = isRecord(root.robotConfig);
  const src: Record<string, unknown> = isNestedLegacy
    ? (root.robotConfig as Record<string, unknown>)
    : root;
  const genSrc: Record<string, unknown> = isRecord(root.generationSettings)
    ? (root.generationSettings as Record<string, unknown>)
    : root;

  const rawWidth = src.robotWidth;
  const rawLength = src.robotLength;
  if (!isFiniteNum(rawWidth) || !isFiniteNum(rawLength)) {
    return fail(
      'INVALID_DIMENSIONS',
      'settings.json 缺少有效的数值型 robotWidth / robotLength（含保险杠外廓，单位米）',
      { format: 'pathplanner-settings', field: !isFiniteNum(rawWidth) ? 'robotWidth' : 'robotLength' },
    );
  }
  if (!isPlausibleFootprint(rawLength, rawWidth)) {
    return fail(
      'INVALID_DIMENSIONS',
      `settings.json 保险杠尺寸越界：length=${rawLength}m, width=${rawWidth}m（合法范围 ${MIN_FOOTPRINT_M}~${MAX_FOOTPRINT_M}m）`,
      { format: 'pathplanner-settings', field: 'robotWidth/robotLength' },
    );
  }

  const rejectedFields: Record<string, unknown> = {};
  const warnings: string[] = [];

  const readPositiveOpt = (
    obj: Record<string, unknown>,
    key: string,
    maxVal: number,
    minVal = 0,
  ): number | undefined => {
    if (!(key in obj) || obj[key] === null || obj[key] === undefined) return undefined;
    const v = obj[key];
    if (!isFiniteNum(v) || v <= minVal || v > maxVal) {
      rejectedFields[key] = v;
      warnings.push(`字段 ${key} 数值非法（${String(v)}），已忽略`);
      return undefined;
    }
    return v;
  };

  // 保险杠中心偏置（须满足 |offset| <= 对应半宽/半长）
  let bumperOffsetX = 0;
  let bumperOffsetY = 0;
  for (const [key, halfLimit] of [
    ['bumperOffsetX', rawLength / 2],
    ['bumperOffsetY', rawWidth / 2],
  ] as const) {
    const raw = key in src ? src[key] : root[key];
    if (raw === undefined || raw === null) continue;
    if (!isFiniteNum(raw) || Math.abs(raw) > halfLimit) {
      rejectedFields[key] = raw;
      warnings.push(`字段 ${key}=${String(raw)} 超出保险杠半尺寸 ±${halfLimit.toFixed(3)}m，已退回 0`);
    } else if (key === 'bumperOffsetX') {
      bumperOffsetX = raw;
    } else {
      bumperOffsetY = raw;
    }
  }

  // 全向/差速标记（2025+: holonomicMode；2023/2024: isHolonomic 或 holonomicMode）
  const holonomic =
    typeof src.holonomicMode === 'boolean'
      ? src.holonomicMode
      : typeof src.isHolonomic === 'boolean'
        ? src.isHolonomic
        : typeof root.holonomicMode === 'boolean'
          ? root.holonomicMode
          : true;

  // 轮组位置：优先 2025+ 扁平 flModuleX..brModuleY，其次 2024 robotConfig.modules / 2023 moduleLocations
  const moduleLocations: Array<{ xM: number; yM: number }> = [];
  let flatComplete = true;
  const flatPts: Array<{ xM: number; yM: number }> = [];
  for (const [xk, yk] of FLAT_MODULE_PAIRS) {
    if (isFiniteNum(src[xk]) && isFiniteNum(src[yk])) {
      flatPts.push({ xM: src[xk], yM: src[yk] });
    } else {
      flatComplete = false;
      break;
    }
  }
  if (flatComplete && flatPts.length === 4) {
    moduleLocations.push(...flatPts);
  } else {
    const rawMods = Array.isArray(src.modules)
      ? src.modules
      : Array.isArray(src.moduleLocations)
        ? src.moduleLocations
        : [];
    for (const m of rawMods) {
      const pt = readPointXY(m);
      if (pt) moduleLocations.push({ xM: pt.x, yM: pt.y });
    }
  }

  const massKg = readPositiveOpt(src, 'robotMass', 500);
  const moiKgM2 = readPositiveOpt(src, 'robotMOI', 500);
  const maxDriveSpeedMps = readPositiveOpt(src, 'maxDriveSpeed', 20);
  const driveWheelRadiusM = readPositiveOpt(src, 'driveWheelRadius', 0.5);
  const driveGearing = readPositiveOpt(src, 'driveGearing', 100);
  const wheelCOF = readPositiveOpt(src, 'wheelCOF', 5);
  const driveCurrentLimitA = readPositiveOpt(src, 'driveCurrentLimit', 250);
  const trackwidthM = readPositiveOpt(src, 'robotTrackwidth', MAX_FOOTPRINT_M);
  const driveMotorType =
    typeof src.driveMotorType === 'string' && src.driveMotorType.trim()
      ? src.driveMotorType.trim()
      : undefined;

  const defaultMaxVel =
    readPositiveOpt(genSrc, 'defaultMaxVel', 20) ?? readPositiveOpt(genSrc, 'maxVelocity', 20);
  const defaultMaxAccel =
    readPositiveOpt(genSrc, 'defaultMaxAccel', 50) ?? readPositiveOpt(genSrc, 'maxAcceleration', 50);
  const defaultMaxAngVel =
    readPositiveOpt(genSrc, 'defaultMaxAngVel', 3600) ??
    readPositiveOpt(genSrc, 'maxAngularVelocity', 3600);
  const defaultMaxAngAccel =
    readPositiveOpt(genSrc, 'defaultMaxAngAccel', 7200) ??
    readPositiveOpt(genSrc, 'maxAngularAcceleration', 7200);
  const defaultNominalVoltage =
    readPositiveOpt(genSrc, 'defaultNominalVoltage', 24) ??
    readPositiveOpt(genSrc, 'nominalVoltage', 24);

  const hasDefaults =
    defaultMaxVel !== undefined ||
    defaultMaxAccel !== undefined ||
    defaultMaxAngVel !== undefined ||
    defaultMaxAngAccel !== undefined ||
    defaultNominalVoltage !== undefined;

  const is2025Flat =
    !isNestedLegacy &&
    (flatComplete ||
      massKg !== undefined ||
      moiKgM2 !== undefined ||
      maxDriveSpeedMps !== undefined ||
      driveWheelRadiusM !== undefined ||
      'holonomicMode' in root);

  return ok({
    format: is2025Flat ? 'pathplanner-settings-2025' : 'pathplanner-settings-legacy',
    footprint: { lengthM: rawLength, widthM: rawWidth },
    bumperOffsetM: { xM: bumperOffsetX, yM: bumperOffsetY },
    holonomic,
    ...(massKg !== undefined ? { massKg } : {}),
    ...(moiKgM2 !== undefined ? { moiKgM2 } : {}),
    ...(maxDriveSpeedMps !== undefined ? { maxDriveSpeedMps } : {}),
    ...(driveWheelRadiusM !== undefined ? { driveWheelRadiusM } : {}),
    ...(driveGearing !== undefined ? { driveGearing } : {}),
    ...(wheelCOF !== undefined ? { wheelCOF } : {}),
    ...(driveMotorType !== undefined ? { driveMotorType } : {}),
    ...(driveCurrentLimitA !== undefined ? { driveCurrentLimitA } : {}),
    ...(trackwidthM !== undefined ? { trackwidthM } : {}),
    ...(hasDefaults
      ? {
          defaultConstraints: {
            ...(defaultMaxVel !== undefined ? { maxVelocityMps: defaultMaxVel } : {}),
            ...(defaultMaxAccel !== undefined ? { maxAccelerationMps2: defaultMaxAccel } : {}),
            ...(defaultMaxAngVel !== undefined ? { maxAngularVelocityDegPerS: defaultMaxAngVel } : {}),
            ...(defaultMaxAngAccel !== undefined
              ? { maxAngularAccelerationDegPerS2: defaultMaxAngAccel }
              : {}),
            ...(defaultNominalVoltage !== undefined ? { nominalVoltageV: defaultNominalVoltage } : {}),
          },
        }
      : {}),
    moduleLocations,
    rejectedFields,
    warnings,
  });
}

/* ============================================================
 * 三次贝塞尔样条与精确梯形速度曲线（供 PathPlanner .path 使用）
 * ============================================================ */

interface CubicBezierSeg {
  p0: { x: number; y: number };
  p1: { x: number; y: number };
  p2: { x: number; y: number };
  p3: { x: number; y: number };
}

function evalCubicBezier(seg: CubicBezierSeg, u: number): { x: number; y: number } {
  const om = 1 - u;
  const om2 = om * om;
  const om3 = om2 * om;
  const u2 = u * u;
  const u3 = u2 * u;
  return {
    x: om3 * seg.p0.x + 3 * om2 * u * seg.p1.x + 3 * om * u2 * seg.p2.x + u3 * seg.p3.x,
    y: om3 * seg.p0.y + 3 * om2 * u * seg.p1.y + 3 * om * u2 * seg.p2.y + u3 * seg.p3.y,
  };
}

function evalCubicBezierDeriv(seg: CubicBezierSeg, u: number): { dx: number; dy: number } {
  const om = 1 - u;
  return {
    dx:
      3 * om * om * (seg.p1.x - seg.p0.x) +
      6 * om * u * (seg.p2.x - seg.p1.x) +
      3 * u * u * (seg.p3.x - seg.p2.x),
    dy:
      3 * om * om * (seg.p1.y - seg.p0.y) +
      6 * om * u * (seg.p2.y - seg.p1.y) +
      3 * u * u * (seg.p3.y - seg.p2.y),
  };
}

interface ArcSample {
  /** 段索引 + 段内参数 u ∈ [0, numSegments] */
  relPos: number;
  s: number;
  x: number;
  y: number;
  tangentRad: number;
}

function buildSplineArcTable(segs: readonly CubicBezierSeg[], subStepsPerSeg = 64): ArcSample[] {
  const table: ArcSample[] = [];
  let cumS = 0;
  let prevX = segs[0]!.p0.x;
  let prevY = segs[0]!.p0.y;
  let lastTangent = 0;

  for (let k = 0; k < segs.length; k++) {
    const seg = segs[k]!;
    const startI = k === 0 ? 0 : 1;
    for (let i = startI; i <= subStepsPerSeg; i++) {
      const u = i / subStepsPerSeg;
      const pt = evalCubicBezier(seg, u);
      const deriv = evalCubicBezierDeriv(seg, u);
      if (table.length > 0) {
        cumS += Math.hypot(pt.x - prevX, pt.y - prevY);
      }
      const dMag = Math.hypot(deriv.dx, deriv.dy);
      let tangent = lastTangent;
      if (dMag > 1e-8) {
        tangent = Math.atan2(deriv.dy, deriv.dx);
      } else {
        const chordX = seg.p3.x - seg.p0.x;
        const chordY = seg.p3.y - seg.p0.y;
        if (Math.hypot(chordX, chordY) > 1e-8) {
          tangent = Math.atan2(chordY, chordX);
        }
      }
      lastTangent = tangent;
      table.push({
        relPos: k + u,
        s: cumS,
        x: pt.x,
        y: pt.y,
        tangentRad: tangent,
      });
      prevX = pt.x;
      prevY = pt.y;
    }
  }
  return table;
}

function queryArcTableByS(table: readonly ArcSample[], s: number): ArcSample {
  if (table.length === 1 || s <= table[0]!.s) return table[0]!;
  const last = table[table.length - 1]!;
  if (s >= last.s) return last;

  let lo = 0;
  let hi = table.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (table[mid]!.s <= s) lo = mid;
    else hi = mid;
  }
  const a = table[lo]!;
  const b = table[hi]!;
  const span = b.s - a.s;
  const f = span > EPS ? (s - a.s) / span : 0;
  return {
    relPos: a.relPos + (b.relPos - a.relPos) * f,
    s,
    x: a.x + (b.x - a.x) * f,
    y: a.y + (b.y - a.y) * f,
    tangentRad: normalizeAngleRad(a.tangentRad + shortestAngleDeltaRad(a.tangentRad, b.tangentRad) * f),
  };
}

function queryArcTableByRelPos(table: readonly ArcSample[], relPos: number): ArcSample {
  if (table.length === 1 || relPos <= table[0]!.relPos) return table[0]!;
  const last = table[table.length - 1]!;
  if (relPos >= last.relPos) return last;

  let lo = 0;
  let hi = table.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (table[mid]!.relPos <= relPos) lo = mid;
    else hi = mid;
  }
  const a = table[lo]!;
  const b = table[hi]!;
  const span = b.relPos - a.relPos;
  const f = span > EPS ? (relPos - a.relPos) / span : 0;
  return {
    relPos,
    s: a.s + (b.s - a.s) * f,
    x: a.x + (b.x - a.x) * f,
    y: a.y + (b.y - a.y) * f,
    tangentRad: normalizeAngleRad(a.tangentRad + shortestAngleDeltaRad(a.tangentRad, b.tangentRad) * f),
  };
}

/** 精确梯形/三角形速度剖面：支持 t -> (s, v) 与 s -> t 互逆求解 */
interface TrapezoidProfile {
  totalS: number;
  totalT: number;
  v0: number;
  vf: number;
  vPeak: number;
  accel: number;
  tAccel: number;
  tCruise: number;
  tDecel: number;
  dAccel: number;
  dCruise: number;
}

function buildTrapezoidProfile(
  totalS: number,
  vMaxRaw: number,
  aMaxRaw: number,
  v0Raw: number,
  vfRaw: number,
): TrapezoidProfile {
  const vMax = Math.max(0.05, vMaxRaw);
  const aMax = Math.max(0.05, aMaxRaw);
  const v0 = Math.max(0, Math.min(vMax, v0Raw));
  const vf = Math.max(0, Math.min(vMax, vfRaw));

  if (totalS <= EPS) {
    return {
      totalS: 0,
      totalT: 0,
      v0: 0,
      vf: 0,
      vPeak: 0,
      accel: aMax,
      tAccel: 0,
      tCruise: 0,
      tDecel: 0,
      dAccel: 0,
      dCruise: 0,
    };
  }

  // 检查单纯从 v0 加速/减速到 vf 所需最小距离
  const minDeltaD = Math.abs(vf * vf - v0 * v0) / (2 * aMax);
  if (minDeltaD >= totalS - EPS) {
    const avgV = Math.max(0.05, (v0 + vf) / 2);
    const totalT = totalS / avgV;
    const effA = Math.abs(vf - v0) / Math.max(EPS, totalT);
    const isAccel = vf >= v0;
    return {
      totalS,
      totalT,
      v0,
      vf,
      vPeak: Math.max(v0, vf),
      accel: effA,
      tAccel: isAccel ? totalT : 0,
      tCruise: 0,
      tDecel: isAccel ? 0 : totalT,
      dAccel: isAccel ? totalS : 0,
      dCruise: 0,
    };
  }

  const d1Full = (vMax * vMax - v0 * v0) / (2 * aMax);
  const d2Full = (vMax * vMax - vf * vf) / (2 * aMax);
  if (d1Full + d2Full <= totalS) {
    const dCruise = totalS - d1Full - d2Full;
    const tAccel = (vMax - v0) / aMax;
    const tCruise = dCruise / vMax;
    const tDecel = (vMax - vf) / aMax;
    return {
      totalS,
      totalT: tAccel + tCruise + tDecel,
      v0,
      vf,
      vPeak: vMax,
      accel: aMax,
      tAccel,
      tCruise,
      tDecel,
      dAccel: d1Full,
      dCruise,
    };
  }

  // 三角形剖面
  const vPeak = Math.sqrt(Math.max(v0 * v0, vf * vf, aMax * totalS + 0.5 * (v0 * v0 + vf * vf)));
  const tAccel = Math.max(0, (vPeak - v0) / aMax);
  const tDecel = Math.max(0, (vPeak - vf) / aMax);
  const dAccel = Math.max(0, (vPeak * vPeak - v0 * v0) / (2 * aMax));
  return {
    totalS,
    totalT: tAccel + tDecel,
    v0,
    vf,
    vPeak,
    accel: aMax,
    tAccel,
    tCruise: 0,
    tDecel,
    dAccel,
    dCruise: 0,
  };
}

function evalTrapezoidAtTime(p: TrapezoidProfile, t: number): { s: number; v: number } {
  if (p.totalS <= EPS || p.totalT <= EPS) return { s: 0, v: 0 };
  if (t <= 0) return { s: 0, v: p.v0 };
  if (t >= p.totalT) return { s: p.totalS, v: p.vf };
  if (t <= p.tAccel) {
    const s = p.v0 * t + 0.5 * p.accel * t * t;
    const v = p.v0 + p.accel * t;
    return { s: Math.min(p.totalS, s), v };
  }
  if (t <= p.tAccel + p.tCruise) {
    const dt = t - p.tAccel;
    return { s: Math.min(p.totalS, p.dAccel + p.vPeak * dt), v: p.vPeak };
  }
  const dt = t - p.tAccel - p.tCruise;
  const s = p.dAccel + p.dCruise + p.vPeak * dt - 0.5 * p.accel * dt * dt;
  const v = Math.max(0, p.vPeak - p.accel * dt);
  return { s: Math.min(p.totalS, Math.max(0, s)), v };
}

function evalTrapezoidTimeAtDistance(p: TrapezoidProfile, s: number): number {
  if (p.totalS <= EPS || p.totalT <= EPS || s <= 0) return 0;
  if (s >= p.totalS) return p.totalT;
  if (s <= p.dAccel && p.tAccel > EPS) {
    if (p.accel <= EPS) return s / Math.max(EPS, p.v0);
    const disc = Math.max(0, p.v0 * p.v0 + 2 * p.accel * s);
    return (Math.sqrt(disc) - p.v0) / p.accel;
  }
  if (s <= p.dAccel + p.dCruise && p.tCruise > EPS) {
    return p.tAccel + (s - p.dAccel) / Math.max(EPS, p.vPeak);
  }
  const sRem = Math.max(0, p.totalS - s);
  if (p.accel <= EPS) {
    return p.tAccel + p.tCruise + (s - p.dAccel - p.dCruise) / Math.max(EPS, p.vPeak);
  }
  const disc = Math.max(0, p.vf * p.vf + 2 * p.accel * sRem);
  const tFromEnd = (Math.sqrt(disc) - p.vf) / p.accel;
  return Math.max(0, Math.min(p.totalT, p.totalT - tFromEnd));
}

function extractCommandNames(cmd: unknown, out: string[]): void {
  if (!isRecord(cmd)) return;
  const type = typeof cmd.type === 'string' ? cmd.type : '';
  const data = isRecord(cmd.data) ? cmd.data : null;
  if (type === 'named' && data && typeof data.name === 'string' && data.name.trim()) {
    out.push(data.name.trim());
    return;
  }
  if (data && Array.isArray(data.commands)) {
    for (const child of data.commands) {
      extractCommandNames(child, out);
    }
  }
}

/* ============================================================
 * PathPlanner .path 解析器（2024 / 2025 / 2026 + RoboATC 导出兼容）
 * ============================================================ */

function parsePathPlannerPathObject(
  root: Record<string, unknown>,
  version: string | null,
  transform: CoordinateTransform2D,
  companion: CompanionRobotSettings | null,
  options: ExternalImportOptions,
): ExternalResult<ImportedExternalPath> {
  const rawWaypoints = Array.isArray(root.waypoints)
    ? root.waypoints
    : Array.isArray(root.wayPoints)
      ? root.wayPoints
      : null;
  if (!rawWaypoints || rawWaypoints.length < 2) {
    return fail('INSUFFICIENT_WAYPOINTS', 'PathPlanner .path 至少需要 2 个 waypoints 锚点', {
      format: 'pathplanner-path',
      field: 'waypoints',
    });
  }

  interface ParsedPPWaypoint {
    anchor: { x: number; y: number };
    prevControl: { x: number; y: number } | null;
    nextControl: { x: number; y: number } | null;
    legacyHeadingRad?: number;
  }

  const wps: ParsedPPWaypoint[] = [];
  for (let i = 0; i < rawWaypoints.length; i++) {
    const rw = rawWaypoints[i];
    if (!isRecord(rw)) {
      return fail('INVALID_SCHEMA', `waypoints[${i}] 必须为对象`, {
        format: 'pathplanner-path',
        field: `waypoints[${i}]`,
      });
    }
    const anchor = readPointXY(rw.anchor);
    if (!anchor) {
      return fail('INVALID_NUMBER', `waypoints[${i}].anchor 缺失或包含非有限数值`, {
        format: 'pathplanner-path',
        field: `waypoints[${i}].anchor`,
      });
    }
    let prevControl: { x: number; y: number } | null = null;
    if (rw.prevControl !== null && rw.prevControl !== undefined) {
      const pc = readPointXY(rw.prevControl);
      if (!pc) {
        return fail('INVALID_NUMBER', `waypoints[${i}].prevControl 包含非有限数值`, {
          format: 'pathplanner-path',
          field: `waypoints[${i}].prevControl`,
        });
      }
      prevControl = pc;
    }
    let nextControl: { x: number; y: number } | null = null;
    if (rw.nextControl !== null && rw.nextControl !== undefined) {
      const nc = readPointXY(rw.nextControl);
      if (!nc) {
        return fail('INVALID_NUMBER', `waypoints[${i}].nextControl 包含非有限数值`, {
          format: 'pathplanner-path',
          field: `waypoints[${i}].nextControl`,
        });
      }
      nextControl = nc;
    }
    const legacyHeadingRad = isFiniteNum(rw.heading) ? rw.heading : undefined;
    wps.push({ anchor, prevControl, nextControl, legacyHeadingRad });
  }

  const warnings: string[] = [...(companion?.warnings ?? [])];

  // 构造三次贝塞尔段
  const segs: CubicBezierSeg[] = [];
  for (let i = 0; i < wps.length - 1; i++) {
    const a = wps[i]!;
    const b = wps[i + 1]!;
    const p0 = a.anchor;
    const p3 = b.anchor;
    let p1 = a.nextControl;
    let p2 = b.prevControl;
    if (!p1 && !p2) {
      // 无控制点时用 1/3 与 2/3 线性控制点，保证恒速直线参数化
      p1 = { x: p0.x + (p3.x - p0.x) / 3, y: p0.y + (p3.y - p0.y) / 3 };
      p2 = { x: p0.x + (2 * (p3.x - p0.x)) / 3, y: p0.y + (2 * (p3.y - p0.y)) / 3 };
    } else {
      p1 = p1 ?? p0;
      p2 = p2 ?? p3;
    }
    segs.push({ p0, p1, p2, p3 });
  }

  // 解析全局约束 & 起终状态
  const useDefaults = root.useDefaultConstraints === true;
  const gc = isRecord(root.globalConstraints) ? root.globalConstraints : null;
  if (gc) {
    for (const k of ['maxVelocity', 'maxAcceleration'] as const) {
      if (k in gc && gc[k] !== null && gc[k] !== undefined && (!isFiniteNum(gc[k]) || gc[k] <= 0)) {
        return fail('INVALID_NUMBER', `globalConstraints.${k} 必须为正有限数值`, {
          format: 'pathplanner-path',
          field: `globalConstraints.${k}`,
        });
      }
    }
  }

  let maxVel =
    (useDefaults ? companion?.defaultConstraints?.maxVelocityMps : undefined) ??
    (gc && isFiniteNum(gc.maxVelocity) ? gc.maxVelocity : undefined) ??
    companion?.defaultConstraints?.maxVelocityMps ??
    3.0;
  let maxAccel =
    (useDefaults ? companion?.defaultConstraints?.maxAccelerationMps2 : undefined) ??
    (gc && isFiniteNum(gc.maxAcceleration) ? gc.maxAcceleration : undefined) ??
    companion?.defaultConstraints?.maxAccelerationMps2 ??
    3.0;
  if (companion?.maxDriveSpeedMps !== undefined && companion.maxDriveSpeedMps < maxVel) {
    maxVel = companion.maxDriveSpeedMps;
  }

  let startVel = 0;
  let startRotRad: number | null = null;
  if (isRecord(root.idealStartingState)) {
    const st = root.idealStartingState;
    if ('velocity' in st && st.velocity !== null && st.velocity !== undefined) {
      if (!isFiniteNum(st.velocity) || st.velocity < 0) {
        return fail('INVALID_NUMBER', 'idealStartingState.velocity 必须为非负有限数值', {
          format: 'pathplanner-path',
          field: 'idealStartingState.velocity',
        });
      }
      startVel = st.velocity;
    }
    if ('rotation' in st && st.rotation !== null && st.rotation !== undefined) {
      if (!isFiniteNum(st.rotation)) {
        return fail('INVALID_NUMBER', 'idealStartingState.rotation 包含非有限数值', {
          format: 'pathplanner-path',
          field: 'idealStartingState.rotation',
        });
      }
      startRotRad = st.rotation * DEG_TO_RAD;
    }
  }

  let goalVel = 0;
  let goalRotRad: number | null = null;
  const isRoboAtcExport = Array.isArray(root.wayPoints) && wps.every((w) => w.legacyHeadingRad !== undefined);
  if (isRecord(root.goalEndState)) {
    const ge = root.goalEndState;
    if ('velocity' in ge && ge.velocity !== null && ge.velocity !== undefined) {
      if (!isFiniteNum(ge.velocity) || ge.velocity < 0) {
        return fail('INVALID_NUMBER', 'goalEndState.velocity 必须为非负有限数值', {
          format: 'pathplanner-path',
          field: 'goalEndState.velocity',
        });
      }
      goalVel = ge.velocity;
    }
    if ('rotation' in ge && ge.rotation !== null && ge.rotation !== undefined) {
      if (!isFiniteNum(ge.rotation)) {
        return fail('INVALID_NUMBER', 'goalEndState.rotation 包含非有限数值', {
          format: 'pathplanner-path',
          field: 'goalEndState.rotation',
        });
      }
      // 官方 PathPlanner goalEndState.rotation 为角度（deg）；RoboATC pathExport.ts 导出时写弧度
      goalRotRad = isRoboAtcExport ? ge.rotation : ge.rotation * DEG_TO_RAD;
    }
  }

  const reversed = root.reversed === true || root.isReversed === true;
  const holonomic = companion ? companion.holonomic : !reversed;

  // 构建弧长查找表与梯形速度剖面
  const arcTable = buildSplineArcTable(segs, 64);
  const totalS = arcTable[arcTable.length - 1]!.s;
  const profile = buildTrapezoidProfile(totalS, maxVel, maxAccel, startVel, goalVel);

  // 收集旋转目标里程碑（仅全向模式使用）
  const rotMilestones: Array<{ s: number; rad: number }> = [];
  if (holonomic) {
    if (isRoboAtcExport) {
      for (let i = 0; i < wps.length; i++) {
        const arcPt = queryArcTableByRelPos(arcTable, i);
        rotMilestones.push({ s: arcPt.s, rad: normalizeAngleRad(wps[i]!.legacyHeadingRad!) });
      }
    } else {
      const startH = startRotRad ?? arcTable[0]!.tangentRad;
      const endH = goalRotRad ?? startH;
      rotMilestones.push({ s: 0, rad: normalizeAngleRad(startH) });

      if (Array.isArray(root.rotationTargets)) {
        for (let i = 0; i < root.rotationTargets.length; i++) {
          const rt = root.rotationTargets[i];
          if (!isRecord(rt)) continue;
          const relPos = isFiniteNum(rt.waypointRelativePos) ? rt.waypointRelativePos : null;
          const deg = isFiniteNum(rt.rotationDegrees) ? rt.rotationDegrees : null;
          if (relPos === null || deg === null) {
            return fail('INVALID_NUMBER', `rotationTargets[${i}] 包含非有限数值`, {
              format: 'pathplanner-path',
              field: `rotationTargets[${i}]`,
            });
          }
          const clampedRel = Math.max(0, Math.min(segs.length, relPos));
          const pt = queryArcTableByRelPos(arcTable, clampedRel);
          rotMilestones.push({ s: pt.s, rad: normalizeAngleRad(deg * DEG_TO_RAD) });
        }
      }
      rotMilestones.push({ s: totalS, rad: normalizeAngleRad(endH) });
      rotMilestones.sort((a, b) => a.s - b.s);
    }
  }

  const headingAtS = (s: number, tangentRad: number): number => {
    if (!holonomic || rotMilestones.length === 0) {
      return normalizeAngleRad(reversed ? tangentRad + Math.PI : tangentRad);
    }
    if (s <= rotMilestones[0]!.s) return rotMilestones[0]!.rad;
    const last = rotMilestones[rotMilestones.length - 1]!;
    if (s >= last.s) return last.rad;
    for (let i = 1; i < rotMilestones.length; i++) {
      const a = rotMilestones[i - 1]!;
      const b = rotMilestones[i]!;
      if (s <= b.s) {
        const span = b.s - a.s;
        const f = span > EPS ? (s - a.s) / span : 1;
        return normalizeAngleRad(a.rad + shortestAngleDeltaRad(a.rad, b.rad) * f);
      }
    }
    return last.rad;
  };

  // 按时间或按弧长采样为标准 RoboATC Waypoint[]
  const startUs = safeStartUs(options.startTimeShowUs);
  const samplingMode = options.samplingMode ?? 'time';
  const stepS = clampFinite(options.sampleStepS, 0.05, 0.01, 0.5);
  const stepM = clampFinite(options.sampleStepM, 0.1, 0.02, 1.0);

  const sampledWaypoints: Waypoint[] = [];
  let maxObservedSpeedMps = 0;

  if (totalS <= EPS || profile.totalT <= EPS) {
    // 退化为静止路径（首尾两点确保 RoboATC 路径合法）
    const p0 = applyCoordinateTransformToPose(
      { xM: arcTable[0]!.x, yM: arcTable[0]!.y, headingRad: headingAtS(0, arcTable[0]!.tangentRad) },
      transform,
    );
    sampledWaypoints.push(
      { xM: p0.xM, yM: p0.yM, headingRad: p0.headingRad, tShowUs: startUs },
      { xM: p0.xM, yM: p0.yM, headingRad: p0.headingRad, tShowUs: startUs + 1_000_000 },
    );
    warnings.push('路径弧长为 0，已生成 1.0s 静止保持路径');
  } else if (samplingMode === 'arclength') {
    const count = Math.max(1, Math.ceil(totalS / stepM));
    for (let i = 0; i <= count; i++) {
      const s = i === count ? totalS : (totalS * i) / count;
      const t = evalTrapezoidTimeAtDistance(profile, s);
      const { v } = evalTrapezoidAtTime(profile, t);
      if (v > maxObservedSpeedMps) maxObservedSpeedMps = v;
      const arcPt = queryArcTableByS(arcTable, s);
      const h = headingAtS(s, arcPt.tangentRad);
      const pose = applyCoordinateTransformToPose({ xM: arcPt.x, yM: arcPt.y, headingRad: h }, transform);
      sampledWaypoints.push({
        xM: pose.xM,
        yM: pose.yM,
        headingRad: pose.headingRad,
        tShowUs: startUs + Math.round(t * 1e6),
      });
    }
  } else {
    const count = Math.max(1, Math.ceil(profile.totalT / stepS));
    for (let i = 0; i <= count; i++) {
      const t = i === count ? profile.totalT : (profile.totalT * i) / count;
      const { s, v } = evalTrapezoidAtTime(profile, t);
      if (v > maxObservedSpeedMps) maxObservedSpeedMps = v;
      const arcPt = queryArcTableByS(arcTable, s);
      const h = headingAtS(s, arcPt.tangentRad);
      const pose = applyCoordinateTransformToPose({ xM: arcPt.x, yM: arcPt.y, headingRad: h }, transform);
      sampledWaypoints.push({
        xM: pose.xM,
        yM: pose.yM,
        headingRad: pose.headingRad,
        tShowUs: startUs + Math.round(t * 1e6),
      });
    }
  }

  // 解析 eventMarkers
  const events: ImportedEventMarker[] = [];
  if (Array.isArray(root.eventMarkers)) {
    for (let i = 0; i < root.eventMarkers.length; i++) {
      const em = root.eventMarkers[i];
      if (!isRecord(em)) continue;
      if (!isFiniteNum(em.waypointRelativePos)) {
        return fail('INVALID_NUMBER', `eventMarkers[${i}].waypointRelativePos 缺失或非法`, {
          format: 'pathplanner-path',
          field: `eventMarkers[${i}].waypointRelativePos`,
        });
      }
      const relPos = Math.max(0, Math.min(segs.length, em.waypointRelativePos));
      const arcPt = queryArcTableByRelPos(arcTable, relPos);
      const tSec = evalTrapezoidTimeAtDistance(profile, arcPt.s);
      const worldPt = applyCoordinateTransformToPoint(arcPt.x, arcPt.y, transform);

      let endTShowUs: number | undefined;
      if (em.endWaypointRelativePos !== null && em.endWaypointRelativePos !== undefined) {
        if (!isFiniteNum(em.endWaypointRelativePos)) {
          return fail('INVALID_NUMBER', `eventMarkers[${i}].endWaypointRelativePos 非法`, {
            format: 'pathplanner-path',
            field: `eventMarkers[${i}].endWaypointRelativePos`,
          });
        }
        const endArc = queryArcTableByRelPos(
          arcTable,
          Math.max(0, Math.min(segs.length, em.endWaypointRelativePos)),
        );
        endTShowUs = startUs + Math.round(evalTrapezoidTimeAtDistance(profile, endArc.s) * 1e6);
      }

      const commandNames: string[] = [];
      extractCommandNames(em.command, commandNames);
      const name =
        typeof em.name === 'string' && em.name.trim()
          ? em.name.trim()
          : commandNames[0] ?? `marker-${i + 1}`;
      events.push({
        name,
        tShowUs: startUs + Math.round(tSec * 1e6),
        ...(endTShowUs !== undefined ? { endTShowUs } : {}),
        xM: worldPt.xM,
        yM: worldPt.yM,
        sourcePos: em.waypointRelativePos,
        commandNames,
      });
    }
    events.sort((a, b) => a.tShowUs - b.tShowUs);
  }

  const robot = options.targetRobot ?? 9001;
  const footprint = companion?.footprint ?? options.fallbackFootprint ?? { ...DEFAULT_FOOTPRINT };
  const bumperOffsetM = companion?.bumperOffsetM ?? { xM: 0, yM: 0 };
  const footprintSource = companion ? 'settings.json' : 'default';
  if (!companion) {
    warnings.push('未附带 PathPlanner settings.json，当前使用默认估算保险杠尺寸；建议伴读 settings.json 绑定真实外廓');
  }

  const durationS =
    sampledWaypoints.length >= 2
      ? (sampledWaypoints[sampledWaypoints.length - 1]!.tShowUs - sampledWaypoints[0]!.tShowUs) / 1e6
      : 0;
  const name =
    typeof root.name === 'string' && root.name.trim()
      ? root.name.trim()
      : stripExtension(options.filename);

  return ok({
    format: 'pathplanner-path',
    formatVersion: version,
    name,
    path: { robot, waypoints: sampledWaypoints },
    durationS,
    pathLengthM: totalS,
    footprint,
    bumperOffsetM,
    footprintSource,
    holonomic,
    companionSettings: companion,
    transformApplied: transform,
    events,
    splits: [],
    sampleStats: {
      rawCount: wps.length,
      outputCount: sampledWaypoints.length,
      maxSpeedMps: maxObservedSpeedMps,
    },
    warnings,
  });
}

/* ============================================================
 * Choreo .traj 解析器（v0 / v1 / v2 / v3 / 2025–2026 + RoboATC 导出兼容）
 * ============================================================ */

function parseChoreoTrajObject(
  root: Record<string, unknown>,
  version: string | null,
  transform: CoordinateTransform2D,
  companion: CompanionRobotSettings | null,
  options: ExternalImportOptions,
): ExternalResult<ImportedExternalPath> {
  const traj = isRecord(root.trajectory) ? root.trajectory : null;
  const rawSamples = traj && Array.isArray(traj.samples)
    ? traj.samples
    : Array.isArray(root.samples)
      ? root.samples
      : null;

  if (!rawSamples || rawSamples.length < 2) {
    return fail('INSUFFICIENT_WAYPOINTS', 'Choreo .traj 至少需要 2 个轨迹采样点（trajectory.samples）', {
      format: 'choreo-traj',
      field: 'trajectory.samples',
    });
  }

  interface ParsedChoreoSample {
    t: number;
    x: number;
    y: number;
    heading: number;
    vx?: number;
    vy?: number;
    omega?: number;
  }

  const samples: ParsedChoreoSample[] = [];
  let prevT = -Infinity;
  let maxSpeedMps = 0;

  for (let i = 0; i < rawSamples.length; i++) {
    const rs = rawSamples[i];
    if (!isRecord(rs)) {
      return fail('INVALID_SCHEMA', `trajectory.samples[${i}] 必须为对象`, {
        format: 'choreo-traj',
        field: `trajectory.samples[${i}]`,
      });
    }
    const t = isFiniteNum(rs.t) ? rs.t : isFiniteNum(rs.timestamp) ? rs.timestamp : null;
    if (t === null || t < 0) {
      return fail('INVALID_TIMESTAMPS', `trajectory.samples[${i}] 缺少有效非负时间戳 t`, {
        format: 'choreo-traj',
        field: `trajectory.samples[${i}].t`,
      });
    }
    if (t + EPS < prevT) {
      return fail(
        'INVALID_TIMESTAMPS',
        `trajectory.samples[${i}] 时间戳倒退：${t}s < 前一点 ${prevT}s`,
        { format: 'choreo-traj', field: `trajectory.samples[${i}].t` },
      );
    }
    if (!isFiniteNum(rs.x) || !isFiniteNum(rs.y) || !isFiniteNum(rs.heading)) {
      return fail('INVALID_NUMBER', `trajectory.samples[${i}] 的 x/y/heading 包含非有限数值`, {
        format: 'choreo-traj',
        field: `trajectory.samples[${i}]`,
      });
    }
    for (const optKey of ['vx', 'vy', 'omega'] as const) {
      if (optKey in rs && rs[optKey] !== null && rs[optKey] !== undefined && !isFiniteNum(rs[optKey])) {
        return fail('INVALID_NUMBER', `trajectory.samples[${i}].${optKey} 包含非有限数值`, {
          format: 'choreo-traj',
          field: `trajectory.samples[${i}].${optKey}`,
        });
      }
    }
    const vx = isFiniteNum(rs.vx) ? rs.vx : undefined;
    const vy = isFiniteNum(rs.vy) ? rs.vy : undefined;
    const omega = isFiniteNum(rs.omega) ? rs.omega : undefined;
    if (vx !== undefined && vy !== undefined) {
      maxSpeedMps = Math.max(maxSpeedMps, Math.hypot(vx, vy));
    }
    samples.push({ t, x: rs.x, y: rs.y, heading: rs.heading, vx, vy, omega });
    prevT = t;
  }

  const warnings: string[] = [...(companion?.warnings ?? [])];

  // 提取内嵌保险杠几何（Choreo v3 / 2025+ trajectory.config.bumper）
  let embeddedFootprint: RobotFootprint | null = null;
  let embeddedOffset: { xM: number; yM: number } = { xM: 0, yM: 0 };
  if (traj && isRecord(traj.config) && isRecord(traj.config.bumper)) {
    const b = traj.config.bumper;
    const front = readExprOrNumber(b.front);
    const back = readExprOrNumber(b.back);
    const side = readExprOrNumber(b.side);
    if (front !== null && back !== null && side !== null) {
      const lengthM = front + back;
      const widthM = 2 * side;
      if (isPlausibleFootprint(lengthM, widthM)) {
        embeddedFootprint = { lengthM, widthM };
        embeddedOffset = { xM: (front - back) / 2, yM: 0 };
      } else {
        warnings.push(`Choreo 内嵌 bumper 尺寸异常（${lengthM.toFixed(3)}×${widthM.toFixed(3)}m），已忽略`);
      }
    }
  }

  // 归一化起始时刻到 0 + startTimeShowUs，并累加弧长
  const baseT = samples[0]!.t;
  const startUs = safeStartUs(options.startTimeShowUs);
  let pathLengthM = 0;
  const waypoints: Waypoint[] = [];
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i]!;
    if (i > 0) {
      const prev = samples[i - 1]!;
      const segDist = Math.hypot(s.x - prev.x, s.y - prev.y);
      pathLengthM += segDist;
      const dt = s.t - prev.t;
      if (dt > EPS && (s.vx === undefined || s.vy === undefined)) {
        maxSpeedMps = Math.max(maxSpeedMps, segDist / dt);
      }
    }
    const pose = applyCoordinateTransformToPose(
      { xM: s.x, yM: s.y, headingRad: s.heading },
      transform,
    );
    const tShowUs = startUs + Math.round((s.t - baseT) * 1e6);
    // 合并微秒级重合采样点，保证时间戳单调不倒退
    const prevWp = waypoints[waypoints.length - 1];
    if (prevWp && tShowUs <= prevWp.tShowUs && i < samples.length - 1) {
      continue;
    }
    waypoints.push({
      xM: pose.xM,
      yM: pose.yM,
      headingRad: pose.headingRad,
      tShowUs: prevWp && tShowUs < prevWp.tShowUs ? prevWp.tShowUs : tShowUs,
    });
  }

  if (waypoints.length < 2) {
    const first = waypoints[0]!;
    waypoints.push({ ...first, tShowUs: first.tShowUs + 1_000_000 });
  }

  const durationS = (samples[samples.length - 1]!.t - baseT);
  const robot = options.targetRobot ?? 9001;
  const robotPath: RobotShowPath = { robot, waypoints };

  const trajWaypointTimes =
    traj && Array.isArray(traj.waypoints)
      ? traj.waypoints.filter((x): x is number => isFiniteNum(x))
      : [];

  // 提取 splits：
  //  - 存在 trajectory.splits 时以其为准（Choreo 语义：trajectory.samples[] 采样索引）；
  //  - 缺失 trajectory.splits 时回退 snapshot.splits / params.splits（Choreo 语义：waypoints[] 航点索引，
  //    经 trajectory.waypoints[wpIdx] 映射到对应演出时刻与位姿，绝不误索引 samples[]）。
  const splits: ImportedSplitMarker[] = [];
  const rawTrajSplits = traj && Array.isArray(traj.splits) ? traj.splits : [];
  if (rawTrajSplits.length > 0) {
    const sampleIdxSet = new Set<number>();
    for (const idx of rawTrajSplits) {
      if (typeof idx === 'number' && Number.isInteger(idx) && idx >= 0 && idx < samples.length) {
        sampleIdxSet.add(idx);
      }
    }
    for (const idx of [...sampleIdxSet].sort((a, b) => a - b)) {
      const s = samples[idx]!;
      const p = applyCoordinateTransformToPoint(s.x, s.y, transform);
      splits.push({
        index: idx,
        tShowUs: startUs + Math.round((s.t - baseT) * 1e6),
        xM: p.xM,
        yM: p.yM,
      });
    }
  } else {
    const snapshot = isRecord(root.snapshot) ? root.snapshot : null;
    const params = isRecord(root.params) ? root.params : null;
    const rawSnapSplits =
      snapshot && Array.isArray(snapshot.splits)
        ? snapshot.splits
        : params && Array.isArray(params.splits)
          ? params.splits
          : [];
    const wpIdxSet = new Set<number>();
    for (const wpIdx of rawSnapSplits) {
      if (
        typeof wpIdx === 'number' &&
        Number.isInteger(wpIdx) &&
        wpIdx >= 0 &&
        wpIdx < trajWaypointTimes.length
      ) {
        wpIdxSet.add(wpIdx);
      }
    }
    const maxSampleT = samples[samples.length - 1]!.t;
    for (const wpIdx of [...wpIdxSet].sort((a, b) => a - b)) {
      const wpTime = trajWaypointTimes[wpIdx]!;
      const clampedT = Math.max(baseT, Math.min(maxSampleT, wpTime));
      const tShowUs = startUs + Math.round((clampedT - baseT) * 1e6);
      const poseAtSplit = sampleRobotPoseAt(robotPath, tShowUs) ?? {
        xM: waypoints[0]!.xM,
        yM: waypoints[0]!.yM,
        headingRad: waypoints[0]!.headingRad,
      };
      splits.push({
        index: wpIdx,
        tShowUs,
        xM: poseAtSplit.xM,
        yM: poseAtSplit.yM,
      });
    }
    splits.sort((a, b) => a.tShowUs - b.tShowUs);
  }

  // 提取 events 标记
  const events: ImportedEventMarker[] = [];
  if (Array.isArray(root.events)) {
    for (let i = 0; i < root.events.length; i++) {
      const ev = root.events[i];
      if (!isRecord(ev)) continue;
      const from = isRecord(ev.from) ? ev.from : null;
      let targetTs: number | null = null;
      let targetIndex: number | undefined;
      if (from) {
        if (isFiniteNum(from.targetTimestamp)) {
          targetTs = from.targetTimestamp;
        } else if (typeof from.target === 'number' && Number.isInteger(from.target)) {
          targetIndex = from.target;
          const wt = trajWaypointTimes[from.target];
          if (wt !== undefined) targetTs = wt;
        }
        if (typeof from.target === 'number' && Number.isInteger(from.target)) {
          targetIndex = from.target;
        }
        const offsetVal = from.offset !== undefined ? readExprOrNumber(from.offset) : 0;
        if (from.offset !== undefined && offsetVal === null) {
          return fail('INVALID_NUMBER', `events[${i}].from.offset 包含非有限数值`, {
            format: 'choreo-traj',
            field: `events[${i}].from.offset`,
          });
        }
        if (targetTs !== null && offsetVal !== null) {
          targetTs += offsetVal;
        }
      } else if (isFiniteNum(ev.timestamp)) {
        targetTs = ev.timestamp;
      }
      if (targetTs === null || !Number.isFinite(targetTs)) continue;

      const clampedT = Math.max(baseT, Math.min(samples[samples.length - 1]!.t, targetTs));
      const tShowUs = startUs + Math.round((clampedT - baseT) * 1e6);
      const poseAtEv = sampleRobotPoseAt(robotPath, tShowUs) ?? {
        xM: waypoints[0]!.xM,
        yM: waypoints[0]!.yM,
        headingRad: waypoints[0]!.headingRad,
      };
      const commandNames: string[] = [];
      extractCommandNames(ev.event, commandNames);
      const name =
        typeof ev.name === 'string' && ev.name.trim()
          ? ev.name.trim()
          : commandNames[0] ?? `event-${i + 1}`;
      events.push({
        name,
        tShowUs,
        xM: poseAtEv.xM,
        yM: poseAtEv.yM,
        ...(targetIndex !== undefined ? { sourcePos: targetIndex } : {}),
        commandNames,
      });
    }
    events.sort((a, b) => a.tShowUs - b.tShowUs);
  }

  const footprint =
    companion?.footprint ?? embeddedFootprint ?? options.fallbackFootprint ?? { ...DEFAULT_FOOTPRINT };
  const bumperOffsetM =
    companion?.bumperOffsetM ?? (embeddedFootprint ? embeddedOffset : { xM: 0, yM: 0 });
  const footprintSource = companion
    ? 'settings.json'
    : embeddedFootprint
      ? 'embedded-config'
      : 'default';
  const holonomic =
    companion?.holonomic ?? (traj?.sampleType !== 'Differential');
  const name =
    typeof root.name === 'string' && root.name.trim()
      ? root.name.trim()
      : stripExtension(options.filename);

  return ok({
    format: 'choreo-traj',
    formatVersion: version,
    name,
    path: robotPath,
    durationS,
    pathLengthM,
    footprint,
    bumperOffsetM,
    footprintSource,
    holonomic,
    companionSettings: companion,
    transformApplied: transform,
    events,
    splits,
    sampleStats: {
      rawCount: samples.length,
      outputCount: waypoints.length,
      maxSpeedMps,
    },
    warnings,
  });
}

/* ============================================================
 * GhostAuto / PathBlender JSON 解析器
 * ============================================================ */

function parseGhostAutoObject(
  root: Record<string, unknown>,
  version: string | null,
  transform: CoordinateTransform2D,
  companion: CompanionRobotSettings | null,
  options: ExternalImportOptions,
): ExternalResult<ImportedExternalPath> {
  const warnings: string[] = [...(companion?.warnings ?? [])];

  interface RawState {
    t: number;
    x: number;
    y: number;
    heading: number;
    speed?: number;
  }

  const states: RawState[] = [];
  if (Array.isArray(root.states)) {
    if (root.states.length < 2) {
      return fail('INSUFFICIENT_WAYPOINTS', 'GhostAuto states 至少需要 2 个状态点', {
        format: 'ghostauto',
        field: 'states',
      });
    }
    let prevT = -Infinity;
    for (let i = 0; i < root.states.length; i++) {
      const s = root.states[i];
      if (!isRecord(s)) {
        return fail('INVALID_SCHEMA', `states[${i}] 必须为对象`, {
          format: 'ghostauto',
          field: `states[${i}]`,
        });
      }
      const rot = isFiniteNum(s.rotation) ? s.rotation : isFiniteNum(s.heading) ? s.heading : null;
      if (!isFiniteNum(s.t) || s.t < 0 || !isFiniteNum(s.x) || !isFiniteNum(s.y) || rot === null) {
        return fail('INVALID_NUMBER', `states[${i}] 的 t/x/y/rotation 缺失或包含非有限数值`, {
          format: 'ghostauto',
          field: `states[${i}]`,
        });
      }
      if (s.t + EPS < prevT) {
        return fail('INVALID_TIMESTAMPS', `states[${i}] 时间戳倒退：${s.t}s < ${prevT}s`, {
          format: 'ghostauto',
          field: `states[${i}].t`,
        });
      }
      const speed =
        isFiniteNum(s.vx) && isFiniteNum(s.vy) ? Math.hypot(s.vx, s.vy) : undefined;
      states.push({ t: s.t, x: s.x, y: s.y, heading: rot, speed });
      prevT = s.t;
    }
  } else if (Array.isArray(root.samples)) {
    if (root.samples.length < 2) {
      return fail('INSUFFICIENT_WAYPOINTS', 'GhostAuto samples 至少需要 2 个采样点', {
        format: 'ghostauto',
        field: 'samples',
      });
    }
    let prevT = -Infinity;
    for (let i = 0; i < root.samples.length; i++) {
      const row = root.samples[i];
      if (!Array.isArray(row) || row.length < 4) {
        return fail('INVALID_SCHEMA', `samples[${i}] 必须为 [t, x, y, heading] 四元组`, {
          format: 'ghostauto',
          field: `samples[${i}]`,
        });
      }
      if (!isFiniteNum(row[0]) || row[0] < 0 || !isFiniteNum(row[1]) || !isFiniteNum(row[2]) || !isFiniteNum(row[3])) {
        return fail('INVALID_NUMBER', `samples[${i}] 包含非有限或负时间数值`, {
          format: 'ghostauto',
          field: `samples[${i}]`,
        });
      }
      if (row[0] + EPS < prevT) {
        return fail('INVALID_TIMESTAMPS', `samples[${i}] 时间戳倒退：${row[0]}s < ${prevT}s`, {
          format: 'ghostauto',
          field: `samples[${i}]`,
        });
      }
      states.push({ t: row[0], x: row[1], y: row[2], heading: row[3] });
      prevT = row[0];
    }
  } else {
    return fail('INVALID_SCHEMA', 'GhostAuto 缺少 states 或 samples 数组', {
      format: 'ghostauto',
    });
  }

  let embeddedFootprint: RobotFootprint | null = null;
  let embeddedOffset = { xM: 0, yM: 0 };
  if (isRecord(root.bumperSize)) {
    // GhostAuto 约定：bumperSize.width = 车长 (X)，bumperSize.height = 车宽 (Y)
    const len = root.bumperSize.width;
    const wid = root.bumperSize.height;
    if (isFiniteNum(len) && isFiniteNum(wid) && isPlausibleFootprint(len, wid)) {
      embeddedFootprint = { lengthM: len, widthM: wid };
    } else if (len !== undefined || wid !== undefined) {
      warnings.push('GhostAuto bumperSize 数值异常，已忽略');
    }
  } else if (isRecord(root.bumper)) {
    const f = root.bumper.front;
    const b = root.bumper.back;
    const s = root.bumper.sides ?? root.bumper.side;
    if (isFiniteNum(f) && isFiniteNum(b) && isFiniteNum(s) && isPlausibleFootprint(f + b, 2 * s)) {
      embeddedFootprint = { lengthM: f + b, widthM: 2 * s };
      embeddedOffset = { xM: (f - b) / 2, yM: 0 };
    }
  }
  if (isRecord(root.bumperOffset) && isFiniteNum(root.bumperOffset.x) && isFiniteNum(root.bumperOffset.y)) {
    embeddedOffset = { xM: root.bumperOffset.x, yM: root.bumperOffset.y };
  }

  const baseT = states[0]!.t;
  const startUs = safeStartUs(options.startTimeShowUs);
  let pathLengthM = 0;
  let maxSpeedMps = 0;
  const waypoints: Waypoint[] = [];
  for (let i = 0; i < states.length; i++) {
    const s = states[i]!;
    if (i > 0) {
      const prev = states[i - 1]!;
      const segDist = Math.hypot(s.x - prev.x, s.y - prev.y);
      pathLengthM += segDist;
      const dt = s.t - prev.t;
      if (s.speed !== undefined) {
        maxSpeedMps = Math.max(maxSpeedMps, s.speed);
      } else if (dt > EPS) {
        maxSpeedMps = Math.max(maxSpeedMps, segDist / dt);
      }
    } else if (s.speed !== undefined) {
      maxSpeedMps = Math.max(maxSpeedMps, s.speed);
    }
    const pose = applyCoordinateTransformToPose(
      { xM: s.x, yM: s.y, headingRad: s.heading },
      transform,
    );
    waypoints.push({
      xM: pose.xM,
      yM: pose.yM,
      headingRad: pose.headingRad,
      tShowUs: startUs + Math.round((s.t - baseT) * 1e6),
    });
  }

  const inferredRobot =
    typeof root.robot === 'number' && Number.isInteger(root.robot) && root.robot > 0
      ? root.robot
      : 9001;
  const robot = options.targetRobot ?? inferredRobot;
  const footprint =
    companion?.footprint ?? embeddedFootprint ?? options.fallbackFootprint ?? { ...DEFAULT_FOOTPRINT };
  const bumperOffsetM =
    companion?.bumperOffsetM ?? (embeddedFootprint ? embeddedOffset : { xM: 0, yM: 0 });
  const footprintSource = companion
    ? 'settings.json'
    : embeddedFootprint
      ? 'embedded-config'
      : 'default';
  const holonomic =
    companion?.holonomic ?? (typeof root.holonomic === 'boolean' ? root.holonomic : true);
  const name =
    typeof root.name === 'string' && root.name.trim()
      ? root.name.trim()
      : stripExtension(options.filename);

  return ok({
    format: 'ghostauto',
    formatVersion: version,
    name,
    path: { robot, waypoints },
    durationS: states[states.length - 1]!.t - baseT,
    pathLengthM,
    footprint,
    bumperOffsetM,
    footprintSource,
    holonomic,
    companionSettings: companion,
    transformApplied: transform,
    events: [],
    splits: [],
    sampleStats: {
      rawCount: states.length,
      outputCount: waypoints.length,
      maxSpeedMps,
    },
    warnings,
  });
}

/* ============================================================
 * RoboATC 原生路径 / Show / Bundle JSON 解析器
 * ============================================================ */

function parseRoboAtcPathObject(
  root: Record<string, unknown>,
  version: string | null,
  transform: CoordinateTransform2D,
  companion: CompanionRobotSettings | null,
  options: ExternalImportOptions,
): ExternalResult<ImportedExternalPath> {
  const warnings: string[] = [...(companion?.warnings ?? [])];

  let chosenRawPath: unknown = null;
  let showName: string | undefined;

  const pickFromShow = (showObj: Record<string, unknown>): ExternalResult<unknown> => {
    if (!Array.isArray(showObj.paths) || showObj.paths.length === 0) {
      return fail('INSUFFICIENT_WAYPOINTS', 'RoboATC Show 文件中不包含任何路径', {
        format: 'roboatc-path',
        field: 'paths',
      });
    }
    showName = typeof showObj.id === 'string' ? showObj.id : undefined;
    if (options.targetRobot !== undefined) {
      const matched = showObj.paths.find(
        (p) => isRecord(p) && p.robot === options.targetRobot,
      );
      if (matched) return ok(matched);
      warnings.push(
        `Show 文件中未找到队号 ${options.targetRobot}，已导入首条路径并绑定到目标队号 ${options.targetRobot}`,
      );
    }
    return ok(showObj.paths[0]);
  };

  if (
    (root.type === 'roboatc-show-bundle' || root.type === 'ghpaths-show-bundle') &&
    isRecord(root.show)
  ) {
    const picked = pickFromShow(root.show);
    if (!picked.ok) return picked;
    chosenRawPath = picked.value;
  } else if (Array.isArray(root.paths)) {
    const picked = pickFromShow(root);
    if (!picked.ok) return picked;
    chosenRawPath = picked.value;
  } else {
    chosenRawPath = root;
  }

  if (!isRecord(chosenRawPath) || !Array.isArray(chosenRawPath.waypoints)) {
    return fail('INVALID_SCHEMA', 'RoboATC 路径缺少合法 waypoints 数组', {
      format: 'roboatc-path',
      field: 'waypoints',
    });
  }
  const rawWps = chosenRawPath.waypoints;
  if (rawWps.length < 2) {
    return fail('INSUFFICIENT_WAYPOINTS', 'RoboATC 路径至少需要 2 个航点', {
      format: 'roboatc-path',
      field: 'waypoints',
    });
  }

  const startUs = safeStartUs(options.startTimeShowUs);
  let prevT = -Infinity;
  let baseT = 0;
  let pathLengthM = 0;
  let maxSpeedMps = 0;
  const waypoints: Waypoint[] = [];
  const events: ImportedEventMarker[] = [];

  for (let i = 0; i < rawWps.length; i++) {
    const rw = rawWps[i];
    if (!isRecord(rw)) {
      return fail('INVALID_SCHEMA', `waypoints[${i}] 必须为对象`, {
        format: 'roboatc-path',
        field: `waypoints[${i}]`,
      });
    }
    if (
      !isFiniteNum(rw.xM) ||
      !isFiniteNum(rw.yM) ||
      !isFiniteNum(rw.headingRad) ||
      !isFiniteNum(rw.tShowUs) ||
      rw.tShowUs < 0
    ) {
      return fail('INVALID_NUMBER', `waypoints[${i}] 的 xM/yM/headingRad/tShowUs 非法`, {
        format: 'roboatc-path',
        field: `waypoints[${i}]`,
      });
    }
    if (rw.tShowUs < prevT) {
      return fail('INVALID_TIMESTAMPS', `waypoints[${i}].tShowUs 倒退：${rw.tShowUs} < ${prevT}`, {
        format: 'roboatc-path',
        field: `waypoints[${i}].tShowUs`,
      });
    }
    if (i === 0) baseT = rw.tShowUs;
    const pose = applyCoordinateTransformToPose(
      { xM: rw.xM, yM: rw.yM, headingRad: rw.headingRad },
      transform,
    );
    const tShowUs = startUs + Math.round(rw.tShowUs - baseT);
    const wp: Waypoint = {
      xM: pose.xM,
      yM: pose.yM,
      headingRad: pose.headingRad,
      tShowUs,
    };
    if (isRecord(rw.event)) {
      if (rw.event.kind === 'turret' && isFiniteNum(rw.event.angleRad)) {
        wp.event = { kind: 'turret', angleRad: rw.event.angleRad };
        events.push({
          name: `turret:${(rw.event.angleRad / DEG_TO_RAD).toFixed(0)}deg`,
          tShowUs,
          xM: pose.xM,
          yM: pose.yM,
          sourcePos: i,
          commandNames: ['turret'],
        });
      } else if (rw.event.kind === 'pause' && isFiniteNum(rw.event.durationS) && rw.event.durationS >= 0) {
        wp.event = { kind: 'pause', durationS: rw.event.durationS };
        events.push({
          name: `pause:${rw.event.durationS.toFixed(2)}s`,
          tShowUs,
          endTShowUs: tShowUs + Math.round(rw.event.durationS * 1e6),
          xM: pose.xM,
          yM: pose.yM,
          sourcePos: i,
          commandNames: ['pause'],
        });
      }
    }
    if (waypoints.length > 0) {
      const prev = waypoints[waypoints.length - 1]!;
      const d = Math.hypot(wp.xM - prev.xM, wp.yM - prev.yM);
      pathLengthM += d;
      const dt = (wp.tShowUs - prev.tShowUs) / 1e6;
      if (dt > EPS) maxSpeedMps = Math.max(maxSpeedMps, d / dt);
    }
    waypoints.push(wp);
    prevT = rw.tShowUs;
  }

  const rawRobot =
    typeof chosenRawPath.robot === 'number' &&
    Number.isInteger(chosenRawPath.robot) &&
    chosenRawPath.robot > 0
      ? chosenRawPath.robot
      : 9001;
  const robot = options.targetRobot ?? rawRobot;
  const footprint = companion?.footprint ?? options.fallbackFootprint ?? { ...DEFAULT_FOOTPRINT };
  const bumperOffsetM = companion?.bumperOffsetM ?? { xM: 0, yM: 0 };
  const footprintSource = companion ? 'settings.json' : 'default';

  return ok({
    format: 'roboatc-path',
    formatVersion: version,
    name: showName ?? stripExtension(options.filename),
    path: { robot, waypoints },
    durationS: (waypoints[waypoints.length - 1]!.tShowUs - waypoints[0]!.tShowUs) / 1e6,
    pathLengthM,
    footprint,
    bumperOffsetM,
    footprintSource,
    holonomic: companion?.holonomic ?? true,
    companionSettings: companion,
    transformApplied: transform,
    events,
    splits: [],
    sampleStats: {
      rawCount: rawWps.length,
      outputCount: waypoints.length,
      maxSpeedMps,
    },
    warnings,
  });
}

/* ============================================================
 * 统一外部路径导入入口
 * ============================================================ */

export function importExternalPath(
  rawInput: string | unknown,
  options: ExternalImportOptions = {},
): ExternalResult<ImportedExternalPath> {
  // 1. 校验并构造显式坐标变换
  let transform: CoordinateTransform2D;
  if (options.transform) {
    const tErr = validateCoordinateTransform(options.transform);
    if (tErr) return fail('INVALID_TRANSFORM', tErr, { field: 'transform' });
    transform = options.transform;
  } else if (options.fieldCenterToStage) {
    const fc = options.fieldCenterToStage;
    if (
      !isFiniteNum(fc.fieldLengthM) ||
      fc.fieldLengthM <= 0 ||
      !isFiniteNum(fc.fieldWidthM) ||
      fc.fieldWidthM <= 0 ||
      (fc.rotationRad !== undefined && !isFiniteNum(fc.rotationRad)) ||
      (fc.stageOffsetX !== undefined && !isFiniteNum(fc.stageOffsetX)) ||
      (fc.stageOffsetY !== undefined && !isFiniteNum(fc.stageOffsetY))
    ) {
      return fail('INVALID_TRANSFORM', 'fieldCenterToStage 参数非法（需正有限场地尺寸与有限旋转/偏移）', {
        field: 'fieldCenterToStage',
      });
    }
    transform = createFieldCenterToStageTransform(fc.fieldLengthM, fc.fieldWidthM, {
      rotationRad: fc.rotationRad,
      stageOffsetX: fc.stageOffsetX,
      stageOffsetY: fc.stageOffsetY,
    });
  } else {
    transform = identityCoordinateTransform();
  }

  // 2. 伴读 PathPlanner settings.json（若提供）
  let companion: CompanionRobotSettings | null = options.companionSettings ?? null;
  if (!companion && options.companionSettingsInput !== undefined) {
    const cRes = parsePathPlannerSettings(options.companionSettingsInput);
    if (!cRes.ok) return cRes;
    companion = cRes.value;
  }

  // 3. 解析输入 JSON 与探测格式
  const parsedRes = parseJsonSafe(rawInput);
  if (!parsedRes.ok) return parsedRes;
  const root = parsedRes.value;
  if (!isRecord(root)) {
    return fail('INVALID_SCHEMA', '路径文件根节点必须为 JSON 对象');
  }

  const detected = detectExternalFormat(root);
  if (!detected.ok) return detected;

  switch (detected.value.format) {
    case 'pathplanner-settings':
      return fail(
        'INVALID_SCHEMA',
        '该文件是 PathPlanner settings.json 机器人配置文件，请作为伴读配置导入，并选择一条 .path / .traj 路径文件',
        { format: 'pathplanner-settings' },
      );
    case 'pathplanner-path':
      return parsePathPlannerPathObject(root, detected.value.version, transform, companion, options);
    case 'choreo-traj':
      return parseChoreoTrajObject(root, detected.value.version, transform, companion, options);
    case 'ghostauto':
      return parseGhostAutoObject(root, detected.value.version, transform, companion, options);
    case 'roboatc-path':
      return parseRoboAtcPathObject(root, detected.value.version, transform, companion, options);
  }
}

/* ============================================================
 * 全向/差速通用路径时间轴位姿采样（最短角插值，保留全向旋转朝向）
 * ============================================================ */

export function sampleRobotPoseAt(
  path: RobotShowPath,
  tShowUs: number,
): { xM: number; yM: number; headingRad: number } | null {
  const wps = path.waypoints;
  if (wps.length === 0 || !Number.isFinite(tShowUs)) return null;
  const first = wps[0]!;
  if (wps.length === 1 || tShowUs <= first.tShowUs) {
    return { xM: first.xM, yM: first.yM, headingRad: first.headingRad };
  }
  const last = wps[wps.length - 1]!;
  if (tShowUs >= last.tShowUs) {
    return { xM: last.xM, yM: last.yM, headingRad: last.headingRad };
  }

  // 二分查找定位所在段 [lo, hi]
  let lo = 0;
  let hi = wps.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (wps[mid]!.tShowUs <= tShowUs) lo = mid;
    else hi = mid;
  }
  const a = wps[lo]!;
  const b = wps[hi]!;
  const span = b.tShowUs - a.tShowUs;
  const f = span > 0 ? (tShowUs - a.tShowUs) / span : 1;
  return {
    xM: a.xM + (b.xM - a.xM) * f,
    yM: a.yM + (b.yM - a.yM) * f,
    headingRad: normalizeAngleRad(a.headingRad + shortestAngleDeltaRad(a.headingRad, b.headingRad) * f),
  };
}

/* ============================================================
 * 精确 OBB 几何、裕度膨胀与 SAT 分离轴干涉引擎（§10.9 / ADR-0013）
 * ============================================================ */

/** 由机器人位姿、真实保险杠尺寸与可选本体系偏置构造世界系 OBB */
export function robotPoseToBumperOBB(
  pose: { xM: number; yM: number; headingRad: number },
  footprint: RobotFootprint,
  bumperOffsetM?: { xM: number; yM: number },
): OBB {
  const c = Math.cos(pose.headingRad);
  const s = Math.sin(pose.headingRad);
  const ox = bumperOffsetM?.xM ?? 0;
  const oy = bumperOffsetM?.yM ?? 0;
  const cx = pose.xM + ox * c - oy * s;
  const cy = pose.yM + ox * s + oy * c;
  return poseToOBB(cx, cy, pose.headingRad, footprint.lengthM, footprint.widthM);
}

/** OBB 四边各外扩 padPerSideM 米（padPerSideM >= 0） */
export function inflateOBB(obb: OBB, padPerSideM: number): OBB {
  const pad = Math.max(0, padPerSideM);
  return {
    cx: obb.cx,
    cy: obb.cy,
    halfL: obb.halfL + pad,
    halfW: obb.halfW + pad,
    angleRad: obb.angleRad,
  };
}

/** OBB 四个世界坐标角点（CCW 序） */
export function obbCorners(obb: OBB): [Point2D, Point2D, Point2D, Point2D] {
  const c = Math.cos(obb.angleRad);
  const s = Math.sin(obb.angleRad);
  return [
    { xM: obb.cx + obb.halfL * c + obb.halfW * s, yM: obb.cy + obb.halfL * s - obb.halfW * c },
    { xM: obb.cx + obb.halfL * c - obb.halfW * s, yM: obb.cy + obb.halfL * s + obb.halfW * c },
    { xM: obb.cx - obb.halfL * c - obb.halfW * s, yM: obb.cy - obb.halfL * s + obb.halfW * c },
    { xM: obb.cx - obb.halfL * c + obb.halfW * s, yM: obb.cy - obb.halfL * s - obb.halfW * c },
  ];
}

/**
 * 精确 2D OBB-SAT 判定与距离分析：
 *  - 在两矩形各自 2 条主轴（共 4 条单位分离轴）上精确投影；
 *  - 若 4 轴均有重叠（minOverlap >= 0）：返回 intersects=true 与精确 MTV 穿透深度 penetrationDepthM；
 *  - 若存在分离轴（minOverlap < 0）：返回 intersects=false，并通过 4×4 边对精确线段距离求得
 *    真实欧氏最小净距 actualDistanceM（斜角对角时比 SAT 轴投影间隙更精确，零几何误差）。
 */
export function obbSatAnalysis(a: OBB, b: OBB): ObbSatResult {
  const ca = Math.cos(a.angleRad);
  const sa = Math.sin(a.angleRad);
  const cb = Math.cos(b.angleRad);
  const sb = Math.sin(b.angleRad);

  const axX = ca;
  const axY = sa;
  const ayX = -sa;
  const ayY = ca;

  const bxX = cb;
  const bxY = sb;
  const byX = -sb;
  const byY = cb;

  const dx = b.cx - a.cx;
  const dy = b.cy - a.cy;

  const axes: ReadonlyArray<readonly [number, number]> = [
    [axX, axY],
    [ayX, ayY],
    [bxX, bxY],
    [byX, byY],
  ];

  let minOverlap = Number.POSITIVE_INFINITY;
  let bestAxis: { x: number; y: number } = { x: 1, y: 0 };

  for (const [ux, uy] of axes) {
    const rA = a.halfL * Math.abs(ux * axX + uy * axY) + a.halfW * Math.abs(ux * ayX + uy * ayY);
    const rB = b.halfL * Math.abs(ux * bxX + uy * bxY) + b.halfW * Math.abs(ux * byX + uy * byY);
    const dist = Math.abs(dx * ux + dy * uy);
    const overlap = rA + rB - dist;
    if (overlap < minOverlap) {
      minOverlap = overlap;
      bestAxis = { x: ux, y: uy };
    }
  }

  // 严格分离（留 1e-12 浮点容差防止精确相切边界抖动）
  if (minOverlap < -1e-12) {
    const cornersA = obbCorners(a);
    const cornersB = obbCorners(b);
    let minDist = Number.POSITIVE_INFINITY;
    for (let i = 0; i < 4; i++) {
      const a0 = cornersA[i]!;
      const a1 = cornersA[(i + 1) % 4]!;
      for (let j = 0; j < 4; j++) {
        const b0 = cornersB[j]!;
        const b1 = cornersB[(j + 1) % 4]!;
        const d = segmentToSegmentDist(a0, a1, b0, b1);
        if (d < minDist) minDist = d;
      }
    }
    return {
      intersects: false,
      penetrationDepthM: 0,
      actualDistanceM: minDist,
      axis: bestAxis,
    };
  }

  return {
    intersects: true,
    penetrationDepthM: Math.max(0, minOverlap),
    actualDistanceM: 0,
    axis: bestAxis,
  };
}

/**
 * 结合真实物理 OBB 与安全裕度膨胀 OBB 执行一次完整碰撞/裕度侵入检查。
 */
export function checkOBBWithMargin(
  aPhysical: OBB,
  bPhysical: OBB,
  marginM = DEFAULT_BUMPER_MARGIN_M,
  marginMode: MarginInflationMode = 'shared-clearance',
): ObbMarginCheckResult {
  if (!isFiniteNum(marginM) || marginM < 0) {
    throw new Error(`安全裕度 marginM 必须为非负有限数值，收到：${marginM}`);
  }
  const physical = obbSatAnalysis(aPhysical, bPhysical);
  const pad = marginMode === 'per-robot-shell' ? marginM : marginM / 2;
  const inflated =
    pad > 0
      ? obbSatAnalysis(inflateOBB(aPhysical, pad), inflateOBB(bPhysical, pad))
      : physical;

  const status: ObbMarginCheckResult['status'] = physical.intersects
    ? 'collision'
    : inflated.intersects
      ? 'margin-intrusion'
      : 'safe';

  return {
    status,
    physicalCollision: physical.intersects,
    marginIntrusion: inflated.intersects,
    actualClearanceM: physical.actualDistanceM,
    physicalPenetrationM: physical.penetrationDepthM,
    penetrationDepthM: inflated.penetrationDepthM,
  };
}

/* ============================================================
 * 多机统一时间轴保险杠安全裕度干涉检查 + 舞台四区边界复核
 * ============================================================ */

export function checkMultiRobotInterference(
  robots: readonly InterferenceRobotInput[],
  options: BumperInterferenceOptions = {},
): MultiRobotInterferenceReport {
  const marginM = options.marginM ?? DEFAULT_BUMPER_MARGIN_M;
  const marginMode: MarginInflationMode = options.marginMode ?? 'shared-clearance';
  const sampleIntervalS = clampFinite(options.sampleIntervalS, 0.02, 0.005, 0.1);
  const stage = options.stage ?? DEFAULT_STAGE;
  const zoneMode = options.zoneMode ?? 'show';
  const allowTransit = options.allowEntryExitTransit ?? false;

  if (!isFiniteNum(marginM) || marginM < 0) {
    throw new Error(`安全裕度 marginM 非法：${marginM}`);
  }
  for (const r of robots) {
    if (!isPlausibleFootprint(r.footprint.lengthM, r.footprint.widthM)) {
      throw new Error(
        `机器人 ${r.robot} 保险杠尺寸非法：${r.footprint.lengthM}×${r.footprint.widthM}m`,
      );
    }
  }

  // 计算统一时间轴起止与精确关键时刻集合（网格时刻 ∪ 各机航点时刻）
  let tMinUs = Number.POSITIVE_INFINITY;
  let tMaxUs = Number.NEGATIVE_INFINITY;
  const keyTimesSet = new Set<number>();

  for (const r of robots) {
    const wps = r.path.waypoints;
    if (wps.length === 0) continue;
    tMinUs = Math.min(tMinUs, wps[0]!.tShowUs);
    tMaxUs = Math.max(tMaxUs, wps[wps.length - 1]!.tShowUs);
    for (const wp of wps) {
      keyTimesSet.add(wp.tShowUs);
    }
  }

  if (!Number.isFinite(tMinUs) || !Number.isFinite(tMaxUs)) {
    return {
      ok: true,
      marginM,
      marginMode,
      sampleIntervalS,
      durationS: 0,
      sampledFrames: 0,
      minActualClearanceM: Number.POSITIVE_INFINITY,
      maxPenetrationDepthM: 0,
      pairs: [],
      conflicts: [],
      zoneAudits: robots.map((r) => ({
        robot: r.robot,
        ok: true,
        minSafetyClearanceM: Number.POSITIVE_INFINITY,
        earliestViolationTimeS: null,
        violationCount: 0,
        firstViolationMessage: null,
        violations: [],
      })),
      zoneViolations: [],
    };
  }

  const stepUs = Math.round(sampleIntervalS * 1e6);
  for (let t = tMinUs; t <= tMaxUs; t += stepUs) {
    keyTimesSet.add(t);
  }
  keyTimesSet.add(tMaxUs);
  const timelineUs = [...keyTimesSet].sort((a, b) => a - b);

  // 初始化每对车统计
  interface PairAccum {
    robotA: number;
    robotB: number;
    minActualClearanceM: number;
    minClearanceTimeS: number;
    earliestConflictTimeS: number | null;
    earliestPhysicalCollisionTimeS: number | null;
    maxPenetrationDepthM: number;
    maxPhysicalPenetrationM: number;
    conflictPointM: { xM: number; yM: number } | null;
    conflictFrames: number;
  }

  const pairAccums: PairAccum[] = [];
  for (let i = 0; i < robots.length; i++) {
    for (let j = i + 1; j < robots.length; j++) {
      pairAccums.push({
        robotA: robots[i]!.robot,
        robotB: robots[j]!.robot,
        minActualClearanceM: Number.POSITIVE_INFINITY,
        minClearanceTimeS: 0,
        earliestConflictTimeS: null,
        earliestPhysicalCollisionTimeS: null,
        maxPenetrationDepthM: 0,
        maxPhysicalPenetrationM: 0,
        conflictPointM: null,
        conflictFrames: 0,
      });
    }
  }

  // 初始化每台车舞台四区复核统计
  const zoneAuditsMap = new Map<number, RobotZoneAuditSummary>();
  for (const r of robots) {
    zoneAuditsMap.set(r.robot, {
      robot: r.robot,
      ok: true,
      minSafetyClearanceM: Number.POSITIVE_INFINITY,
      earliestViolationTimeS: null,
      violationCount: 0,
      firstViolationMessage: null,
      violations: [],
    });
  }

  // 逐帧执行全车身 OBB-SAT 碰撞/裕度检测 + 舞台四区安全区复核
  for (let f = 0; f < timelineUs.length; f++) {
    const tUs = timelineUs[f]!;
    const tS = tUs / 1e6;
    const isEndpoint = f === 0 || f === timelineUs.length - 1;
    const frameZoneMode: StageOperationMode =
      allowTransit && isEndpoint && zoneMode === 'show' ? 'entry_exit' : zoneMode;

    const frameObbs: Array<OBB | null> = new Array(robots.length).fill(null);

    for (let i = 0; i < robots.length; i++) {
      const r = robots[i]!;
      const pose = sampleRobotPoseAt(r.path, tUs);
      if (!pose) continue;
      const obb = robotPoseToBumperOBB(pose, r.footprint, r.bumperOffsetM);
      frameObbs[i] = obb;

      // 舞台物理边界 + 四区安全区边界复核（以实际保险杠中心 OBB + safetyMarginM 评估）
      const zEval = evaluateRobotPoseInZones(
        { xM: obb.cx, yM: obb.cy, headingRad: obb.angleRad },
        options.stageZones,
        {
          stage,
          footprint: r.footprint,
          mode: frameZoneMode,
          safetyMarginM: marginM,
        },
      );
      const audit = zoneAuditsMap.get(r.robot)!;
      if (zEval.minSafetyClearanceM < audit.minSafetyClearanceM) {
        audit.minSafetyClearanceM = zEval.minSafetyClearanceM;
      }
      if (!zEval.allowed) {
        audit.ok = false;
        if (audit.earliestViolationTimeS === null) {
          audit.earliestViolationTimeS = tS;
        }
        for (const v of zEval.violations) {
          audit.violationCount++;
          if (audit.firstViolationMessage === null) {
            audit.firstViolationMessage = v.message;
          }
          // 保留前 24 条明细避免高频轨迹产生超大报告数组
          if (audit.violations.length < 24) {
            audit.violations.push({
              robot: r.robot,
              tShowS: tS,
              xM: obb.cx,
              yM: obb.cy,
              headingRad: obb.angleRad,
              safetyClearanceM: zEval.minSafetyClearanceM,
              violation: v,
            });
          }
        }
      }
    }

    // 全对车 OBB-SAT + 裕度膨胀检测
    let pairIdx = 0;
    for (let i = 0; i < robots.length; i++) {
      const obbA = frameObbs[i];
      for (let j = i + 1; j < robots.length; j++) {
        const acc = pairAccums[pairIdx++]!;
        const obbB = frameObbs[j];
        if (!obbA || !obbB) continue;

        const res = checkOBBWithMargin(obbA, obbB, marginM, marginMode);
        if (res.actualClearanceM < acc.minActualClearanceM) {
          acc.minActualClearanceM = res.actualClearanceM;
          acc.minClearanceTimeS = tS;
        }
        if (res.marginIntrusion) {
          acc.conflictFrames++;
          if (acc.earliestConflictTimeS === null) {
            acc.earliestConflictTimeS = tS;
          }
          if (res.penetrationDepthM > acc.maxPenetrationDepthM) {
            acc.maxPenetrationDepthM = res.penetrationDepthM;
            acc.conflictPointM = {
              xM: (obbA.cx + obbB.cx) / 2,
              yM: (obbA.cy + obbB.cy) / 2,
            };
          } else if (acc.conflictPointM === null) {
            acc.conflictPointM = {
              xM: (obbA.cx + obbB.cx) / 2,
              yM: (obbA.cy + obbB.cy) / 2,
            };
          }
        }
        if (res.physicalCollision) {
          if (acc.earliestPhysicalCollisionTimeS === null) {
            acc.earliestPhysicalCollisionTimeS = tS;
          }
          if (res.physicalPenetrationM > acc.maxPhysicalPenetrationM) {
            acc.maxPhysicalPenetrationM = res.physicalPenetrationM;
          }
        }
      }
    }
  }

  const pairs: PairInterferenceSummary[] = pairAccums.map((acc) => {
    const status: PairInterferenceSummary['status'] =
      acc.earliestPhysicalCollisionTimeS !== null
        ? 'collision'
        : acc.earliestConflictTimeS !== null
          ? 'margin-intrusion'
          : 'safe';
    return {
      robotA: acc.robotA,
      robotB: acc.robotB,
      status,
      minActualClearanceM: acc.minActualClearanceM,
      minClearanceTimeS: acc.minClearanceTimeS,
      earliestConflictTimeS: acc.earliestConflictTimeS,
      earliestPhysicalCollisionTimeS: acc.earliestPhysicalCollisionTimeS,
      maxPenetrationDepthM: acc.maxPenetrationDepthM,
      maxPhysicalPenetrationM: acc.maxPhysicalPenetrationM,
      conflictPointM: acc.conflictPointM,
      conflictFrames: acc.conflictFrames,
    };
  });

  const conflicts = pairs
    .filter((p) => p.status !== 'safe')
    .sort((a, b) => (a.earliestConflictTimeS ?? Infinity) - (b.earliestConflictTimeS ?? Infinity));

  const zoneAudits = [...zoneAuditsMap.values()];
  const zoneViolations = zoneAudits.flatMap((z) => z.violations);

  let minActualClearanceM = Number.POSITIVE_INFINITY;
  let maxPenetrationDepthM = 0;
  for (const p of pairs) {
    if (p.minActualClearanceM < minActualClearanceM) {
      minActualClearanceM = p.minActualClearanceM;
    }
    if (p.maxPenetrationDepthM > maxPenetrationDepthM) {
      maxPenetrationDepthM = p.maxPenetrationDepthM;
    }
  }

  return {
    ok: conflicts.length === 0 && zoneAudits.every((z) => z.ok),
    marginM,
    marginMode,
    sampleIntervalS,
    durationS: (tMaxUs - tMinUs) / 1e6,
    sampledFrames: timelineUs.length,
    minActualClearanceM,
    maxPenetrationDepthM,
    pairs,
    conflicts,
    zoneAudits,
    zoneViolations,
  };
}

/** 便捷辅助：将导入路径替换/并入现有 Show，便于控制台一键组装多机干涉预检列表 */
export function buildInterferenceInputsFromShow(
  show: Show,
  footprintsByRobot: ReadonlyMap<number, RobotFootprint>,
  overrides?: readonly InterferenceRobotInput[],
): InterferenceRobotInput[] {
  const byRobot = new Map<number, InterferenceRobotInput>();
  for (const p of show.paths) {
    byRobot.set(p.robot, {
      robot: p.robot,
      path: p,
      footprint: footprintsByRobot.get(p.robot) ?? { ...DEFAULT_FOOTPRINT },
    });
  }
  if (overrides) {
    for (const ov of overrides) {
      byRobot.set(ov.robot, ov);
    }
  }
  return [...byRobot.values()].sort((a, b) => a.robot - b.robot);
}
