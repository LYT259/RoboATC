/**
 * perimeterCheck —— 开演前动态巡边自检闭环纯核心状态机（Stage 2 · §10.24 / §10.26）。
 *
 * 状态流转（严格 fail-closed，终态绝不自动复活或自动放行）：
 *   idle → running（static_check → running_loop → returning）→ passed | failed | aborted
 *
 * 安全不变量：
 *  1. 复用 `generatePerimeterPaths` 沿安全区内边界（表演区/互动区一侧）生成校验闭环，非法四区立即拒绝启动；
 *  2. 任一机器人出现安全区入侵/净距不足、摆位/轨迹超差、双车间距不足（含 OBB 碰撞）、超速、
 *     断链/位姿过期、低电量、单机急停、超时或非法非有限遥测，立即 fail-closed 判失败拦截；
 *  3. 全场急停（`globalEstopLatched`）或人工中止立即切换 `aborted`（即使此前已 `passed` 也立即失效，
 *     急停解除后绝不自动续行或恢复放行）；
 *  4. 实时产出严格对齐 `@roboatc/show-protocol` `PerimeterVerificationSummary` 的权威快照，
 *     并经 `isPerimeterReadyToStart` 复核全队 100% 通过后才解锁 Preflight 开演门禁。
 */
import {
  LADDER_SCALE,
  isPerimeterReadyToStart,
  type LadderLevel,
  type PerimeterCheckMetrics,
  type PerimeterCheckStatus,
  type PerimeterRobotCheckReport,
  type PerimeterVerificationPhase,
  type PerimeterVerificationSummary,
  type RobotId,
  type StageOperationMode,
  type StageZoneConfig,
  type StageZoneKind,
} from '@roboatc/show-protocol';
import {
  DEFAULT_FOOTPRINT,
  SAFETY_MIN_SEPARATION_M,
  obbIntersects,
  poseOnPathAt,
  poseToOBB,
  type FieldMap,
  type RobotFootprint,
  type RobotShowPath,
  type StageConfig,
} from './index.ts';
import {
  DEFAULT_PERIMETER_CLEARANCE_M,
  DEFAULT_PERIMETER_SPEED_MPS,
  createDefaultStageZones,
  evaluateRobotPoseInZones,
  pointToSegmentDist,
  type Point2D,
  type RobotPose2D,
} from './stageZones.ts';
import { generatePerimeterPaths, type PerimeterGenerationResult } from './perimeter.ts';

/** 高层巡边自检会话状态（对外门禁与 UI 统一口径） */
export type PerimeterSessionState = 'idle' | 'running' | 'passed' | 'failed' | 'aborted';

/** 单机细粒度巡边阶段 */
export type PerimeterRobotStage =
  | 'pending'
  | 'static_check'
  | 'departing'
  | 'perimeter_loop'
  | 'returning'
  | 'passed'
  | 'failed'
  | 'aborted';

/** 结构化拦截/故障码 */
export type PerimeterFailureCode =
  | 'no_robots'
  | 'invalid_stage_zones'
  | 'global_estop'
  | 'manual_abort'
  | 'robot_estopped'
  | 'link_lost'
  | 'low_battery'
  | 'start_pose_deviation'
  | 'start_heading_deviation'
  | 'path_deviation'
  | 'safety_zone_intrusion'
  | 'robot_spacing_violation'
  | 'speed_limit_exceeded'
  | 'timeout'
  | 'invalid_telemetry';

/** 可配置巡边自检阈值 */
export interface PerimeterCheckThresholds {
  /** 静态就位最大允许位置偏差（米，默认 0.25） */
  maxStartPoseErrorM: number;
  /** 静态就位最大允许朝向偏差（弧度，默认 0.26 ≈ 15°） */
  maxStartHeadingErrorRad: number;
  /** 动态巡边最大允许轨迹/里程计偏差（米，默认 0.35） */
  maxPathDeviationM: number;
  /** 任意两车最小允许中心间距（米，默认 1.05，同时执行全车身 OBB 碰撞检测） */
  minRobotSeparationM: number;
  /** 车身 OBB 距安全区边界最小允许实测净距（米，默认 0.02；触碰/入侵 ≤ 0 立即硬停） */
  minSafetyClearanceM: number;
  /** 最低允许电池电压（伏，默认 11.2） */
  minBatteryVolts: number;
  /** 是否强制要求上报有效电池电压读数（默认 false：仅在读数非空时判低电；实机可设 true） */
  requireBatteryReading: boolean;
  /** 巡边速度上限（m/s；缺省跟随 stageZones.speedPolicy.perimeterMaxSpeedMps ?? 0.5） */
  maxSpeedMps: number;
  /** 速度测量抖动容差（m/s，默认 0.08） */
  speedToleranceMps: number;
  /** 链路 RTT 告警阈值（毫秒，默认 100） */
  warnLinkRttMs: number;
  /** 单机位姿过期/断链判定阈值（毫秒，默认 1500） */
  poseTimeoutMs: number;
  /** 全程巡边总超时上限（毫秒，默认 120_000） */
  timeoutMs: number;
  /** 巡边检查点判定到达半径（米，默认 0.30） */
  checkpointRadiusM: number;
  /** 巡边结束归位判定半径（米，默认 0.25） */
  returnToleranceM: number;
}

export const DEFAULT_PERIMETER_CHECK_THRESHOLDS: PerimeterCheckThresholds = {
  maxStartPoseErrorM: 0.25,
  maxStartHeadingErrorRad: 0.26,
  maxPathDeviationM: 0.35,
  /** 与 index.ts SAFETY_MIN_SEPARATION_M（1.05m）保持一致，避免 ESM 循环导出 TDZ */
  minRobotSeparationM: 1.05,
  minSafetyClearanceM: 0.02,
  minBatteryVolts: 11.2,
  requireBatteryReading: false,
  maxSpeedMps: DEFAULT_PERIMETER_SPEED_MPS,
  speedToleranceMps: 0.08,
  warnLinkRttMs: 100,
  poseTimeoutMs: 1500,
  timeoutMs: 120_000,
  checkpointRadiusM: 0.3,
  returnToleranceM: 0.25,
};

/** 单机实时遥测输入样本 */
export interface PerimeterRobotTelemetrySample {
  robot: RobotId;
  /** NT4 / 链路是否在线 */
  connected: boolean;
  /** DS 链路是否连接（缺省跟随 connected） */
  dsLinked?: boolean;
  /** 该机是否处于急停锁存 */
  estopped?: boolean;
  /** 当前实时位姿（舞台中心原点，米/弧度） */
  pose: RobotPose2D | null;
  /** 该位姿样本对应的时钟时刻（毫秒，基于注入时钟；缺省取当前 step nowMs） */
  poseUpdatedAtMs?: number;
  /** 当前电池电压（伏；未知传 null） */
  batteryVolts: number | null;
  /** 链路往返延迟 RTT（毫秒；未知传 -1） */
  linkRttMs?: number;
  /** 演出时钟偏移（毫秒） */
  clockOffsetMs?: number;
  /** 驱动电流（安培；未知传 null） */
  driveCurrentA?: number | null;
  /** 可选直接上报的实测线速度（m/s；未传则由连续位姿差分计算） */
  speedMps?: number;
}

/** 单次步进输入 */
export interface PerimeterStepInput {
  robots: readonly PerimeterRobotTelemetrySample[];
  /** 全场急停是否锁存（任一终端触发即刻中止巡边，绝不自动恢复） */
  globalEstopLatched?: boolean;
  /** 可选当前安全阶梯档位（传入时同步叠加阶梯限速检查） */
  ladderLevel?: LadderLevel;
}

/** 结构化拦截条目 */
export interface PerimeterBlockingIssue {
  code: PerimeterFailureCode;
  severity: 'critical' | 'warning';
  robot: RobotId | null;
  otherRobot?: RobotId;
  message: string;
  measured?: number;
  threshold?: number;
  unit?: string;
  atMs: number;
}

/** 单机实时巡边进度与指标 */
export interface PerimeterRobotProgress {
  robot: RobotId;
  stage: PerimeterRobotStage;
  status: PerimeterCheckStatus;
  /** 已达检查点下标（0..totalCheckpoints-1） */
  checkpointIndex: number;
  /** 检查点总数（包含起终归位点） */
  totalCheckpoints: number;
  /** 检查点覆盖率（0..1） */
  coverageRatio: number;
  /** 综合进度（0..1） */
  progressRatio: number;
  currentZoneKind: StageZoneKind | null;
  currentPose: RobotPose2D | null;
  expectedPose: RobotPose2D | null;
  poseDeviationM: number;
  headingDeviationRad: number;
  speedMps: number;
  speedLimitMps: number;
  batteryVolts: number | null;
  safetyClearanceM: number;
  minSafetyClearanceM: number;
  nearestRobotClearanceM: number | null;
  minRobotClearanceM: number | null;
  staticPosePassed: boolean;
  dynamicLoopPassed: boolean;
  returnedToStart: boolean;
  zoneViolations: number;
  failureCodes: PerimeterFailureCode[];
  failureReasons: string[];
  warnings: string[];
  metrics: PerimeterCheckMetrics;
}

/** 巡边自检完整实时快照 */
export interface PerimeterCheckSnapshot {
  showId: string;
  state: PerimeterSessionState;
  phase: PerimeterVerificationPhase;
  /** 经 `isPerimeterReadyToStart` 复核后的最终开演放行许可（fail-closed） */
  readyToStart: boolean;
  startedAtMs: number | null;
  updatedAtMs: number;
  elapsedMs: number;
  /** 全队平均综合进度（0..1） */
  overallProgressRatio: number;
  minSafetyClearanceM: number;
  minRobotClearanceM: number | null;
  maxPoseDeviationM: number;
  /** 当前巡边速度上限提示（m/s） */
  speedLimitHintMps: number;
  /** 现场巡边速度是否已经过实车体感确认 */
  speedConfirmedOnRobot: boolean;
  thresholds: PerimeterCheckThresholds;
  robots: PerimeterRobotProgress[];
  blockingIssues: PerimeterBlockingIssue[];
  /** 对齐 `@roboatc/show-protocol` `lan-monitor.ts` 的权威巡边汇总快照 */
  summary: PerimeterVerificationSummary;
  /** 经 `generatePerimeterPaths` 校验通过的每机巡边路径 */
  planPaths: RobotShowPath[];
  /** 安全区内侧有效巡边中心环（CCW） */
  centerlineLoop: Point2D[];
  /** 表演区∪互动区外缘（安全区内边界，CCW） */
  innerBoundary: Point2D[];
}

/** 状态机构造配置 */
export interface PerimeterCheckEngineConfig {
  showId: string;
  teams: readonly RobotId[];
  stageOrMap: StageConfig | FieldMap;
  stageZones?: StageZoneConfig;
  footprint?: RobotFootprint;
  /** 可选按机器人队号注入实测含保险杠外廓尺寸（缺省或未命中队号回退 `footprint` / `DEFAULT_FOOTPRINT`） */
  footprintsByRobot?: ReadonlyMap<RobotId, RobotFootprint> | Readonly<Record<number, RobotFootprint>>;
  /** 可选指定每台车出发位（例如后台进退场区位置） */
  startPositions?: ReadonlyMap<RobotId, Point2D>;
  /** 巡边航点空间采样步长（米，默认 0.50m，保留全部拐角） */
  sampleStepM?: number;
  /** 额外安全裕度（米；缺省取 stageZones.perimeterClearanceM ?? 0.15） */
  clearanceMarginM?: number;
  /** 可选安全阶梯档位 */
  ladderLevel?: LadderLevel;
  /** 可选覆盖阈值 */
  thresholds?: Partial<PerimeterCheckThresholds>;
  /** 初始时间戳（毫秒，可注入确定时钟） */
  initialNowMs?: number;
}

/** 确定性排练故障注入类型（供单测重放与控制台排练开关共用） */
export type PerimeterFaultInjectionKind =
  | 'none'
  | 'start_pose_deviation'
  | 'path_deviation'
  | 'safety_zone_intrusion'
  | 'robot_spacing_violation'
  | 'low_battery'
  | 'link_lost'
  | 'speed_limit_exceeded';

export interface PerimeterSimStepOptions {
  /** 推进的仿真时间步长（秒，必须 > 0） */
  dtS: number;
  /** 注入时钟当前时刻（毫秒） */
  nowMs: number;
  /** 排练故障注入类型（默认 'none'） */
  fault?: PerimeterFaultInjectionKind;
  /** 目标故障机器人（缺省选队首或次车） */
  faultRobot?: RobotId;
  /** 触发动态故障的进度门槛（0..1，默认 0.22） */
  faultTriggerRatio?: number;
  /** 仿真电池电压基准（默认 12.6V） */
  batteryVolts?: number;
  /** 仿真链路 RTT（默认 3.2ms） */
  linkRttMs?: number;
  /** 全场急停锁存状态 */
  globalEstopLatched?: boolean;
  /** 安全阶梯档位 */
  ladderLevel?: LadderLevel;
}

interface InternalRobotTracker {
  robot: RobotId;
  path: RobotShowPath | null;
  hasEntryExitTransit: boolean;
  /** 进入巡边主环后的起点索引 */
  loopStartIdx: number;
  /** 离开巡边主环开始归位的索引 */
  returnStartIdx: number;
  stage: PerimeterRobotStage;
  status: PerimeterCheckStatus;
  checkpointIndex: number;
  totalCheckpoints: number;
  currentZoneKind: StageZoneKind | null;
  currentPose: RobotPose2D | null;
  prevPose: RobotPose2D | null;
  prevPoseAtMs: number | null;
  poseDeviationM: number;
  headingDeviationRad: number;
  startPoseErrorM: number;
  startHeadingErrorRad: number;
  maxOdometryDriftM: number;
  peakDriveCurrentA: number | null;
  linkRttMs: number;
  clockOffsetMs: number;
  speedMps: number;
  speedLimitMps: number;
  batteryVolts: number | null;
  safetyClearanceM: number;
  minSafetyClearanceM: number;
  nearestRobotClearanceM: number | null;
  minRobotClearanceM: number | null;
  staticPosePassed: boolean;
  dynamicLoopPassed: boolean;
  returnedToStart: boolean;
  zoneViolations: number;
  failureCodes: PerimeterFailureCode[];
  failureReasons: string[];
  warnings: string[];
  updatedAtMs: number;
}

function isFieldMap(v: StageConfig | FieldMap): v is FieldMap {
  return 'sizeM' in v && typeof v.sizeM === 'object' && v.sizeM !== null;
}

function resolveStage(v: StageConfig | FieldMap): StageConfig {
  return isFieldMap(v) ? v.sizeM : v;
}

/** 将角度规范化到 (-π, π]（显式 O(1) 数学） */
export function normalizeAngleRad(rad: number): number {
  if (!Number.isFinite(rad)) return Number.NaN;
  const twoPi = 2 * Math.PI;
  let a = (((rad + Math.PI) % twoPi) + twoPi) % twoPi - Math.PI;
  if (a <= -Math.PI) a += twoPi;
  return a;
}

function isValidPose(p: RobotPose2D | null | undefined): p is RobotPose2D {
  return (
    p !== null &&
    p !== undefined &&
    Number.isFinite(p.xM) &&
    Number.isFinite(p.yM) &&
    Number.isFinite(p.headingRad)
  );
}

function dist2D(a: Point2D, b: Point2D): number {
  return Math.hypot(a.xM - b.xM, a.yM - b.yM);
}

function sanitizeThreshold(value: number | undefined, fallback: number, minAllowed: number): number {
  if (value === undefined || !Number.isFinite(value) || value < minAllowed) return fallback;
  return value;
}

function sanitizeFootprint(fp: RobotFootprint | null | undefined): RobotFootprint | null {
  return fp && Number.isFinite(fp.lengthM) && Number.isFinite(fp.widthM) && fp.lengthM > 0 && fp.widthM > 0
    ? { lengthM: fp.lengthM, widthM: fp.widthM }
    : null;
}

function normalizeFootprintsMap(
  input: ReadonlyMap<RobotId, RobotFootprint> | Readonly<Record<number, RobotFootprint>> | undefined,
): Map<RobotId, RobotFootprint> {
  const out = new Map<RobotId, RobotFootprint>();
  if (!input) return out;
  const pairs: Iterable<[string | number, RobotFootprint]> =
    input instanceof Map ? input.entries() : Object.entries(input);
  for (const [k, fp] of pairs) {
    const team = Number(k);
    const clean = sanitizeFootprint(fp);
    if (Number.isInteger(team) && team > 0 && clean) out.set(team, clean);
  }
  return out;
}

function buildThresholds(
  stageZones: StageZoneConfig,
  overrides?: Partial<PerimeterCheckThresholds>,
): PerimeterCheckThresholds {
  const zoneSpeed =
    Number.isFinite(stageZones.speedPolicy.perimeterMaxSpeedMps) &&
    stageZones.speedPolicy.perimeterMaxSpeedMps > 0
      ? stageZones.speedPolicy.perimeterMaxSpeedMps
      : DEFAULT_PERIMETER_SPEED_MPS;
  return {
    maxStartPoseErrorM: sanitizeThreshold(
      overrides?.maxStartPoseErrorM,
      DEFAULT_PERIMETER_CHECK_THRESHOLDS.maxStartPoseErrorM,
      0.01,
    ),
    maxStartHeadingErrorRad: sanitizeThreshold(
      overrides?.maxStartHeadingErrorRad,
      DEFAULT_PERIMETER_CHECK_THRESHOLDS.maxStartHeadingErrorRad,
      0.01,
    ),
    maxPathDeviationM: sanitizeThreshold(
      overrides?.maxPathDeviationM,
      DEFAULT_PERIMETER_CHECK_THRESHOLDS.maxPathDeviationM,
      0.02,
    ),
    minRobotSeparationM: sanitizeThreshold(
      overrides?.minRobotSeparationM,
      SAFETY_MIN_SEPARATION_M,
      0.1,
    ),
    minSafetyClearanceM: sanitizeThreshold(
      overrides?.minSafetyClearanceM,
      DEFAULT_PERIMETER_CHECK_THRESHOLDS.minSafetyClearanceM,
      0,
    ),
    minBatteryVolts: sanitizeThreshold(
      overrides?.minBatteryVolts,
      DEFAULT_PERIMETER_CHECK_THRESHOLDS.minBatteryVolts,
      0,
    ),
    requireBatteryReading: overrides?.requireBatteryReading ?? DEFAULT_PERIMETER_CHECK_THRESHOLDS.requireBatteryReading,
    maxSpeedMps: sanitizeThreshold(overrides?.maxSpeedMps, zoneSpeed, 0.05),
    speedToleranceMps: sanitizeThreshold(
      overrides?.speedToleranceMps,
      DEFAULT_PERIMETER_CHECK_THRESHOLDS.speedToleranceMps,
      0,
    ),
    warnLinkRttMs: sanitizeThreshold(
      overrides?.warnLinkRttMs,
      DEFAULT_PERIMETER_CHECK_THRESHOLDS.warnLinkRttMs,
      1,
    ),
    poseTimeoutMs: sanitizeThreshold(
      overrides?.poseTimeoutMs,
      DEFAULT_PERIMETER_CHECK_THRESHOLDS.poseTimeoutMs,
      50,
    ),
    timeoutMs: sanitizeThreshold(
      overrides?.timeoutMs,
      DEFAULT_PERIMETER_CHECK_THRESHOLDS.timeoutMs,
      500,
    ),
    checkpointRadiusM: sanitizeThreshold(
      overrides?.checkpointRadiusM,
      DEFAULT_PERIMETER_CHECK_THRESHOLDS.checkpointRadiusM,
      0.02,
    ),
    returnToleranceM: sanitizeThreshold(
      overrides?.returnToleranceM,
      DEFAULT_PERIMETER_CHECK_THRESHOLDS.returnToleranceM,
      0.02,
    ),
  };
}

/**
 * 动态巡边自检纯核心状态机（零 DOM/浏览器依赖、支持注入确定性时钟）。
 */
export class PerimeterCheckEngine {
  private readonly showId: string;
  private readonly teams: RobotId[];
  private readonly stageOrMap: StageConfig | FieldMap;
  private readonly stage: StageConfig;
  private readonly footprint: RobotFootprint;
  private readonly footprintsByRobot: ReadonlyMap<RobotId, RobotFootprint>;
  private readonly startPositions: ReadonlyMap<RobotId, Point2D> | undefined;
  private readonly sampleStepM: number;
  private readonly clearanceMarginM: number | undefined;
  private readonly baseLadderLevel: LadderLevel | undefined;
  private readonly stageZones: StageZoneConfig;
  private readonly thresholds: PerimeterCheckThresholds;

  private state: PerimeterSessionState;
  private phase: PerimeterVerificationPhase;
  private startedAtMs: number | null;
  private updatedAtMs: number;
  private planResult: PerimeterGenerationResult | null;
  private planError: string | null;
  private trackers: Map<RobotId, InternalRobotTracker>;
  private blockingIssues: PerimeterBlockingIssue[];

  constructor(config: PerimeterCheckEngineConfig) {
    this.showId = config.showId || 'stage-show';
    // 去重并保序，仅保留合法正整数队号
    const seen = new Set<RobotId>();
    const cleanTeams: RobotId[] = [];
    for (const t of config.teams) {
      if (Number.isInteger(t) && t > 0 && !seen.has(t)) {
        seen.add(t);
        cleanTeams.push(t);
      }
    }
    this.teams = cleanTeams;
    this.stageOrMap = config.stageOrMap;
    this.stage = resolveStage(config.stageOrMap);
    this.footprint = sanitizeFootprint(config.footprint) ?? DEFAULT_FOOTPRINT;
    this.footprintsByRobot = normalizeFootprintsMap(config.footprintsByRobot);
    this.startPositions = config.startPositions;
    this.sampleStepM = config.sampleStepM ?? 0.5;
    this.clearanceMarginM = config.clearanceMarginM;
    this.baseLadderLevel = config.ladderLevel;

    const explicitZones =
      config.stageZones ?? (isFieldMap(config.stageOrMap) ? config.stageOrMap.stageZones : undefined);
    this.stageZones =
      explicitZones ??
      createDefaultStageZones(this.stage, {
        fieldMapId: isFieldMap(config.stageOrMap) ? config.stageOrMap.id : 'default-stage',
        perimeterClearanceM: config.clearanceMarginM ?? DEFAULT_PERIMETER_CLEARANCE_M,
      });

    this.thresholds = buildThresholds(this.stageZones, config.thresholds);
    this.state = 'idle';
    this.phase = 'idle';
    this.startedAtMs = null;
    this.updatedAtMs = config.initialNowMs ?? 0;
    this.planResult = null;
    this.planError = null;
    this.trackers = new Map();
    this.blockingIssues = [];

    this.preparePlan();
    this.initTrackers(this.updatedAtMs);
  }

  private footprintFor(robot: RobotId): RobotFootprint {
    return this.footprintsByRobot.get(robot) ?? this.footprint;
  }

  /** 为多机共用巡边环取保守包络尺寸（全队最大长×最大宽），确保最大车型车身也不越入安全区 */
  private planEnvelopeFootprint(): RobotFootprint {
    if (this.teams.length === 0) return this.footprint;
    let maxL = 0;
    let maxW = 0;
    for (const robot of this.teams) {
      const fp = this.footprintFor(robot);
      if (fp.lengthM > maxL) maxL = fp.lengthM;
      if (fp.widthM > maxW) maxW = fp.widthM;
    }
    return maxL > 0 && maxW > 0 ? { lengthM: maxL, widthM: maxW } : this.footprint;
  }

  private preparePlan(): void {
    this.planResult = null;
    this.planError = null;
    if (this.teams.length === 0) {
      this.planError = '当前无机队成员，无法执行开演前巡边自检';
      return;
    }
    try {
      this.planResult = generatePerimeterPaths(this.teams, this.stageOrMap, {
        stageZones: this.stageZones,
        footprint: this.planEnvelopeFootprint(),
        clearanceMarginM: this.clearanceMarginM,
        maxSpeedMps: this.thresholds.maxSpeedMps,
        sampleStepM: this.sampleStepM,
        startPositions: this.startPositions,
        verifySafety: true,
        ladderLevel: this.baseLadderLevel,
      });
    } catch (err) {
      this.planError = err instanceof Error ? err.message : String(err);
    }
  }

  private initTrackers(nowMs: number): void {
    this.trackers.clear();
    const pathByRobot = new Map<RobotId, RobotShowPath>();
    if (this.planResult) {
      for (const p of this.planResult.paths) pathByRobot.set(p.robot, p);
    }
    const ladderScale = this.baseLadderLevel ? LADDER_SCALE[this.baseLadderLevel] : 1;
    const baseSpeedLimit = this.thresholds.maxSpeedMps * ladderScale;

    for (const robot of this.teams) {
      const path = pathByRobot.get(robot) ?? null;
      const total = path ? path.waypoints.length : 0;
      const hasEntryExitTransit = Boolean(this.startPositions?.has(robot));
      // 进退场接驳起点：第 0 点为出发位，第 1..k 为进退场接驳，末 1~2 段为归位段
      const loopStartIdx = hasEntryExitTransit && total > 4 ? 1 : 0;
      const returnStartIdx = total > 2 ? Math.max(loopStartIdx + 1, total - 2) : Math.max(0, total - 1);
      this.trackers.set(robot, {
        robot,
        path,
        hasEntryExitTransit,
        loopStartIdx,
        returnStartIdx,
        stage: 'pending',
        status: 'pending',
        checkpointIndex: 0,
        totalCheckpoints: total,
        currentZoneKind: null,
        currentPose: null,
        prevPose: null,
        prevPoseAtMs: null,
        poseDeviationM: 0,
        headingDeviationRad: 0,
        startPoseErrorM: 0,
        startHeadingErrorRad: 0,
        maxOdometryDriftM: 0,
        peakDriveCurrentA: null,
        linkRttMs: -1,
        clockOffsetMs: 0,
        speedMps: 0,
        speedLimitMps: baseSpeedLimit,
        batteryVolts: null,
        safetyClearanceM: Number.POSITIVE_INFINITY,
        minSafetyClearanceM: Number.POSITIVE_INFINITY,
        nearestRobotClearanceM: null,
        minRobotClearanceM: null,
        staticPosePassed: false,
        dynamicLoopPassed: false,
        returnedToStart: false,
        zoneViolations: 0,
        failureCodes: [],
        failureReasons: [],
        warnings: [],
        updatedAtMs: nowMs,
      });
    }
  }

  private recordIssue(issue: PerimeterBlockingIssue): void {
    // 相同 (code, robot, otherRobot) 去重，避免高频 tick 刷屏
    const dup = this.blockingIssues.some(
      (x) =>
        x.code === issue.code &&
        x.robot === issue.robot &&
        x.otherRobot === issue.otherRobot &&
        x.severity === issue.severity,
    );
    if (!dup) {
      this.blockingIssues.push(issue);
    }
  }

  private failRobot(
    tr: InternalRobotTracker,
    code: PerimeterFailureCode,
    message: string,
    nowMs: number,
    measured?: number,
    threshold?: number,
    unit?: string,
    otherRobot?: RobotId,
  ): void {
    tr.status = 'failed';
    tr.stage = 'failed';
    if (!tr.failureCodes.includes(code)) tr.failureCodes.push(code);
    if (!tr.failureReasons.includes(message)) tr.failureReasons.push(message);
    tr.updatedAtMs = nowMs;
    this.recordIssue({
      code,
      severity: 'critical',
      robot: tr.robot,
      ...(otherRobot !== undefined ? { otherRobot } : {}),
      message,
      ...(measured !== undefined ? { measured } : {}),
      ...(threshold !== undefined ? { threshold } : {}),
      ...(unit !== undefined ? { unit } : {}),
      atMs: nowMs,
    });
  }

  /** 启动新一轮动态巡边自检（fail-closed：无机队、四区非法或急停锁存时立即拦截） */
  start(nowMs: number, opts?: { globalEstopLatched?: boolean }): PerimeterCheckSnapshot {
    const ts = Number.isFinite(nowMs) ? nowMs : this.updatedAtMs;
    this.updatedAtMs = ts;
    this.blockingIssues = [];
    this.preparePlan();
    this.initTrackers(ts);

    if (opts?.globalEstopLatched) {
      this.startedAtMs = ts;
      return this.abort(ts, 'global_estop', '全场急停已锁存，禁止启动动态巡边自检');
    }

    if (this.teams.length === 0) {
      this.state = 'failed';
      this.phase = 'failed';
      this.startedAtMs = ts;
      this.recordIssue({
        code: 'no_robots',
        severity: 'critical',
        robot: null,
        message: '无可用参演机器人，巡边门禁保持拦截',
        atMs: ts,
      });
      return this.getSnapshot();
    }

    if (!this.planResult || this.planError) {
      this.state = 'failed';
      this.phase = 'failed';
      this.startedAtMs = ts;
      const msg = this.planError ?? '舞台四区校验未通过，无法生成安全巡边路径';
      this.recordIssue({
        code: 'invalid_stage_zones',
        severity: 'critical',
        robot: null,
        message: msg,
        atMs: ts,
      });
      for (const tr of this.trackers.values()) {
        this.failRobot(tr, 'invalid_stage_zones', msg, ts);
      }
      return this.getSnapshot();
    }

    this.state = 'running';
    this.phase = 'static_check';
    this.startedAtMs = ts;
    for (const tr of this.trackers.values()) {
      tr.stage = 'static_check';
      tr.status = 'running';
      tr.updatedAtMs = ts;
    }
    return this.getSnapshot();
  }

  /** 立即中止巡边自检（急停或人工中止；终态绝不自动放行） */
  abort(
    nowMs: number,
    code: 'global_estop' | 'manual_abort' = 'manual_abort',
    reason?: string,
  ): PerimeterCheckSnapshot {
    const ts = Number.isFinite(nowMs) ? nowMs : this.updatedAtMs;
    this.updatedAtMs = ts;
    const msg =
      reason ??
      (code === 'global_estop'
        ? '全场急停触发，动态巡边自检已即时中止（禁止自动恢复）'
        : '操作员手动中止动态巡边自检');

    this.state = 'aborted';
    this.phase = 'aborted';
    this.recordIssue({
      code,
      severity: 'critical',
      robot: null,
      message: msg,
      atMs: ts,
    });
    for (const tr of this.trackers.values()) {
      if (tr.status !== 'failed') {
        tr.status = 'failed';
      }
      tr.stage = 'aborted';
      if (!tr.failureCodes.includes(code)) tr.failureCodes.push(code);
      if (!tr.failureReasons.includes(msg)) tr.failureReasons.push(msg);
      tr.updatedAtMs = ts;
    }
    return this.getSnapshot();
  }

  /** 重置巡边状态回 idle（清除历史结果，门禁重新锁定） */
  reset(nowMs: number): PerimeterCheckSnapshot {
    const ts = Number.isFinite(nowMs) ? nowMs : this.updatedAtMs;
    this.updatedAtMs = ts;
    this.startedAtMs = null;
    this.state = 'idle';
    this.phase = 'idle';
    this.blockingIssues = [];
    this.preparePlan();
    this.initTrackers(ts);
    return this.getSnapshot();
  }

  /**
   * 喂入一帧全队实时遥测并推进巡边状态机（确定性纯计算，时钟由 `nowMs` 显式注入）。
   */
  step(input: PerimeterStepInput, nowMs: number): PerimeterCheckSnapshot {
    const ts = Number.isFinite(nowMs) ? nowMs : this.updatedAtMs;

    // 即使此前已 passed，全场急停一旦锁存也立即作废并中止（fail-closed：急停后绝不可免检开演）
    if (input.globalEstopLatched) {
      if (this.state === 'running' || this.state === 'passed') {
        return this.abort(ts, 'global_estop');
      }
      this.updatedAtMs = ts;
      return this.getSnapshot();
    }

    // 仅 running 态推进检查；终态（passed / failed / aborted）与 idle 绝不自行流转
    if (this.state !== 'running') {
      this.updatedAtMs = ts;
      return this.getSnapshot();
    }

    this.updatedAtMs = ts;
    const elapsedMs = this.startedAtMs !== null ? Math.max(0, ts - this.startedAtMs) : 0;

    // 1. 总超时检查
    if (elapsedMs > this.thresholds.timeoutMs) {
      this.state = 'failed';
      this.phase = 'failed';
      const msg = `巡边自检超时（已用 ${(elapsedMs / 1000).toFixed(1)}s > 上限 ${(this.thresholds.timeoutMs / 1000).toFixed(1)}s）`;
      this.recordIssue({
        code: 'timeout',
        severity: 'critical',
        robot: null,
        message: msg,
        measured: Number((elapsedMs / 1000).toFixed(2)),
        threshold: Number((this.thresholds.timeoutMs / 1000).toFixed(2)),
        unit: 's',
        atMs: ts,
      });
      for (const tr of this.trackers.values()) {
        if (tr.status !== 'passed') {
          this.failRobot(tr, 'timeout', msg, ts);
        }
      }
      return this.getSnapshot();
    }

    const sampleByRobot = new Map<RobotId, PerimeterRobotTelemetrySample>();
    for (const s of input.robots) {
      sampleByRobot.set(s.robot, s);
    }

    const activeLadder = input.ladderLevel ?? this.baseLadderLevel;
    const ladderScale = activeLadder ? LADDER_SCALE[activeLadder] : 1;
    let anyFailed = false;

    // 2. 逐机遥测、四区 OBB、速度、静态就位与动态路径检查点评估
    for (const robot of this.teams) {
      const tr = this.trackers.get(robot)!;
      const sample = sampleByRobot.get(robot);
      const path = tr.path;

      if (!path || path.waypoints.length < 2) {
        this.failRobot(tr, 'invalid_stage_zones', `R${robot} 缺少已校验巡边路径`, ts);
        anyFailed = true;
        continue;
      }

      if (!sample || !sample.connected || sample.dsLinked === false) {
        this.failRobot(
          tr,
          'link_lost',
          `R${robot} 链路断开（NT4 或 DS 未在线），巡边立即拦截`,
          ts,
        );
        anyFailed = true;
        continue;
      }

      if (sample.estopped) {
        this.failRobot(tr, 'robot_estopped', `R${robot} 处于急停锁存状态`, ts);
        anyFailed = true;
        continue;
      }

      if (!sample.pose) {
        this.failRobot(tr, 'link_lost', `R${robot} 无实时位姿上报`, ts);
        anyFailed = true;
        continue;
      }

      if (!isValidPose(sample.pose)) {
        this.failRobot(tr, 'invalid_telemetry', `R${robot} 上报非法非有限位姿（NaN/Infinity）`, ts);
        anyFailed = true;
        continue;
      }

      const poseTs = sample.poseUpdatedAtMs ?? ts;
      if (!Number.isFinite(poseTs) || ts - poseTs > this.thresholds.poseTimeoutMs) {
        const ageMs = Number.isFinite(poseTs) ? Math.max(0, ts - poseTs) : Number.POSITIVE_INFINITY;
        this.failRobot(
          tr,
          'link_lost',
          `R${robot} 位姿遥测过期（延迟 ${Math.round(ageMs)}ms > ${this.thresholds.poseTimeoutMs}ms）`,
          ts,
          Math.round(ageMs),
          this.thresholds.poseTimeoutMs,
          'ms',
        );
        anyFailed = true;
        continue;
      }

      // 更新设备指标（RTT / 时钟 / 电流 / 电池）
      tr.linkRttMs = sample.linkRttMs !== undefined && Number.isFinite(sample.linkRttMs) ? sample.linkRttMs : -1;
      tr.clockOffsetMs =
        sample.clockOffsetMs !== undefined && Number.isFinite(sample.clockOffsetMs)
          ? sample.clockOffsetMs
          : 0;
      if (sample.driveCurrentA !== undefined && sample.driveCurrentA !== null && Number.isFinite(sample.driveCurrentA)) {
        tr.peakDriveCurrentA =
          tr.peakDriveCurrentA === null
            ? sample.driveCurrentA
            : Math.max(tr.peakDriveCurrentA, sample.driveCurrentA);
      }
      if (tr.linkRttMs > this.thresholds.warnLinkRttMs) {
        const warnMsg = `R${robot} 链路 RTT 偏高（${tr.linkRttMs.toFixed(0)}ms）`;
        if (!tr.warnings.includes(warnMsg)) tr.warnings.push(warnMsg);
      }

      // 电池电压校验
      if (sample.batteryVolts !== null && sample.batteryVolts !== undefined) {
        if (!Number.isFinite(sample.batteryVolts)) {
          this.failRobot(tr, 'invalid_telemetry', `R${robot} 电池电压读数非法`, ts);
          anyFailed = true;
          continue;
        }
        tr.batteryVolts = sample.batteryVolts;
        if (sample.batteryVolts < this.thresholds.minBatteryVolts) {
          this.failRobot(
            tr,
            'low_battery',
            `R${robot} 电池电压过低（${sample.batteryVolts.toFixed(2)}V < ${this.thresholds.minBatteryVolts.toFixed(1)}V）`,
            ts,
            Number(sample.batteryVolts.toFixed(2)),
            this.thresholds.minBatteryVolts,
            'V',
          );
          anyFailed = true;
          continue;
        }
      } else {
        tr.batteryVolts = null;
        if (this.thresholds.requireBatteryReading) {
          this.failRobot(tr, 'low_battery', `R${robot} 缺少有效电池电压读数`, ts);
          anyFailed = true;
          continue;
        }
      }

      const prevPose = tr.currentPose;
      const prevAtMs = tr.prevPoseAtMs;
      const pose: RobotPose2D = {
        xM: sample.pose.xM,
        yM: sample.pose.yM,
        headingRad: sample.pose.headingRad,
      };
      tr.prevPose = prevPose;
      tr.currentPose = pose;
      tr.prevPoseAtMs = poseTs;
      tr.updatedAtMs = ts;

      // 计算实测速度
      let observedSpeedMps = 0;
      if (sample.speedMps !== undefined && Number.isFinite(sample.speedMps)) {
        observedSpeedMps = Math.abs(sample.speedMps);
      } else if (prevPose && prevAtMs !== null && poseTs > prevAtMs) {
        const dtS = (poseTs - prevAtMs) / 1000;
        if (dtS > 1e-4) {
          observedSpeedMps = dist2D(prevPose, pose) / dtS;
        }
      }
      tr.speedMps = observedSpeedMps;

      // 判断当前是否处于后台进退场接驳段（仅当路径显式从进退场区出发/归位时放行 entry-exit 过渡）
      const inTransitLeg =
        tr.hasEntryExitTransit &&
        (tr.checkpointIndex <= tr.loopStartIdx || tr.checkpointIndex >= tr.returnStartIdx);
      const evalMode: StageOperationMode = inTransitLeg ? 'entry_exit' : 'perimeter_check';

      // 全车身 OBB 四区安全检查（安全区永远绝对禁入；优先采用该机实测保险杠外廓）
      const robotFootprint = this.footprintFor(robot);
      const zoneEval = evaluateRobotPoseInZones(pose, this.stageZones, {
        stage: this.stage,
        footprint: robotFootprint,
        mode: evalMode,
        safetyMarginM: 0,
        ladderLevel: activeLadder,
      });

      tr.currentZoneKind = zoneEval.centerZone?.kind ?? zoneEval.occupiedKinds[0] ?? null;
      tr.safetyClearanceM = zoneEval.minSafetyClearanceM;
      tr.minSafetyClearanceM = Math.min(tr.minSafetyClearanceM, zoneEval.minSafetyClearanceM);

      const zoneSpeedCap = zoneEval.zoneMaxSpeedMps ?? this.thresholds.maxSpeedMps;
      const effectiveSpeedLimit = Math.min(this.thresholds.maxSpeedMps, zoneSpeedCap) * ladderScale;
      tr.speedLimitMps = effectiveSpeedLimit;

      if (
        zoneEval.violatesSafety ||
        !zoneEval.allowed ||
        zoneEval.minSafetyClearanceM < this.thresholds.minSafetyClearanceM
      ) {
        tr.zoneViolations += 1;
        const firstViol = zoneEval.violations[0]?.message;
        const msg =
          zoneEval.violatesSafety || zoneEval.minSafetyClearanceM <= 0
            ? `R${robot} 触碰/入侵舞台安全区（实测净距 ${zoneEval.minSafetyClearanceM.toFixed(3)}m），已强制硬停拦截`
            : firstViol
              ? `R${robot} 分区违规：${firstViol}`
              : `R${robot} 距安全区净距不足（${zoneEval.minSafetyClearanceM.toFixed(3)}m < ${this.thresholds.minSafetyClearanceM.toFixed(3)}m）`;
        this.failRobot(
          tr,
          'safety_zone_intrusion',
          msg,
          ts,
          Number(zoneEval.minSafetyClearanceM.toFixed(3)),
          this.thresholds.minSafetyClearanceM,
          'm',
        );
        anyFailed = true;
        continue;
      }

      // 巡边限速检查（即使在表演区也不允许提速）
      if (observedSpeedMps > effectiveSpeedLimit + this.thresholds.speedToleranceMps) {
        tr.zoneViolations += 1;
        this.failRobot(
          tr,
          'speed_limit_exceeded',
          `R${robot} 巡边超速（实测 ${observedSpeedMps.toFixed(2)} m/s > 上限 ${effectiveSpeedLimit.toFixed(2)} m/s）`,
          ts,
          Number(observedSpeedMps.toFixed(2)),
          Number(effectiveSpeedLimit.toFixed(2)),
          'm/s',
        );
        anyFailed = true;
        continue;
      }

      // 若该机已完成巡边并归位，持续保持安全与静止复核即可
      if (tr.returnedToStart && tr.status === 'passed') {
        const homeWp = path.waypoints[0]!;
        const driftAtHome = dist2D(pose, homeWp);
        tr.poseDeviationM = driftAtHome;
        tr.maxOdometryDriftM = Math.max(tr.maxOdometryDriftM, driftAtHome);
        if (driftAtHome > this.thresholds.maxPathDeviationM) {
          this.failRobot(
            tr,
            'path_deviation',
            `R${robot} 归位后发生位置漂移（${driftAtHome.toFixed(3)}m > ${this.thresholds.maxPathDeviationM.toFixed(2)}m）`,
            ts,
            Number(driftAtHome.toFixed(3)),
            this.thresholds.maxPathDeviationM,
            'm',
          );
          anyFailed = true;
        }
        continue;
      }

      // 阶段 A：静态就位检查（先静态就位，再动态巡边）
      const startWp = path.waypoints[0]!;
      if (!tr.staticPosePassed) {
        const startPosErr = dist2D(pose, startWp);
        const startHeadErr = Math.abs(normalizeAngleRad(pose.headingRad - startWp.headingRad));
        tr.startPoseErrorM = startPosErr;
        tr.startHeadingErrorRad = startHeadErr;
        tr.poseDeviationM = startPosErr;
        tr.headingDeviationRad = startHeadErr;
        tr.maxOdometryDriftM = Math.max(tr.maxOdometryDriftM, startPosErr);

        if (startPosErr > this.thresholds.maxStartPoseErrorM) {
          this.failRobot(
            tr,
            'start_pose_deviation',
            `R${robot} 起始摆位偏差超差（${startPosErr.toFixed(3)}m > ${this.thresholds.maxStartPoseErrorM.toFixed(2)}m）`,
            ts,
            Number(startPosErr.toFixed(3)),
            this.thresholds.maxStartPoseErrorM,
            'm',
          );
          anyFailed = true;
          continue;
        }
        if (startHeadErr > this.thresholds.maxStartHeadingErrorRad) {
          const degActual = (startHeadErr * 180) / Math.PI;
          const degLimit = (this.thresholds.maxStartHeadingErrorRad * 180) / Math.PI;
          this.failRobot(
            tr,
            'start_heading_deviation',
            `R${robot} 起始朝向偏差超差（${degActual.toFixed(1)}° > ${degLimit.toFixed(1)}°）`,
            ts,
            Number(degActual.toFixed(1)),
            Number(degLimit.toFixed(1)),
            'deg',
          );
          anyFailed = true;
          continue;
        }

        tr.staticPosePassed = true;
        tr.checkpointIndex = 0;
        tr.stage = tr.hasEntryExitTransit ? 'departing' : 'perimeter_loop';
      }

      // 阶段 B/C：动态巡边路径跟踪与检查点推进
      const wps = path.waypoints;
      const lastIdx = wps.length - 1;

      // 单调推进到达的检查点（含相邻两帧运动线段扫过检查点判定，防低频采样漏点）
      let guard = wps.length;
      while (tr.checkpointIndex < lastIdx && guard-- > 0) {
        const nextWp = wps[tr.checkpointIndex + 1]!;
        const directDist = dist2D(pose, nextWp);
        const sweptDist = prevPose ? pointToSegmentDist(nextWp, prevPose, pose) : directDist;
        if (Math.min(directDist, sweptDist) <= this.thresholds.checkpointRadiusM) {
          tr.checkpointIndex += 1;
        } else {
          break;
        }
      }

      // 计算实时局部轨迹横向偏差（当前检查点前后窗口内的最近折线段距离）
      const winStart = Math.max(0, tr.checkpointIndex - 2);
      const winEnd = Math.min(lastIdx - 1, tr.checkpointIndex + 2);
      let crossTrackErr = Number.POSITIVE_INFINITY;
      for (let s = winStart; s <= winEnd; s++) {
        const dSeg = pointToSegmentDist(pose, wps[s]!, wps[s + 1]!);
        if (dSeg < crossTrackErr) crossTrackErr = dSeg;
      }
      if (!Number.isFinite(crossTrackErr)) {
        crossTrackErr = dist2D(pose, wps[Math.min(tr.checkpointIndex, lastIdx)]!);
      }
      tr.poseDeviationM = crossTrackErr;
      tr.maxOdometryDriftM = Math.max(tr.maxOdometryDriftM, crossTrackErr);
      const targetWp = wps[Math.min(tr.checkpointIndex + 1, lastIdx)]!;
      tr.headingDeviationRad = Math.abs(normalizeAngleRad(pose.headingRad - targetWp.headingRad));

      if (crossTrackErr > this.thresholds.maxPathDeviationM) {
        this.failRobot(
          tr,
          'path_deviation',
          `R${robot} 巡边轨迹偏差超差（${crossTrackErr.toFixed(3)}m > ${this.thresholds.maxPathDeviationM.toFixed(2)}m）`,
          ts,
          Number(crossTrackErr.toFixed(3)),
          this.thresholds.maxPathDeviationM,
          'm',
        );
        anyFailed = true;
        continue;
      }

      // 更新单机子阶段与完成判定
      if (tr.checkpointIndex >= tr.returnStartIdx) {
        tr.dynamicLoopPassed = true;
        tr.stage = 'returning';
      } else if (tr.hasEntryExitTransit && tr.checkpointIndex < tr.loopStartIdx) {
        tr.stage = 'departing';
      } else {
        tr.stage = 'perimeter_loop';
      }

      if (tr.checkpointIndex >= lastIdx) {
        const homeDist = dist2D(pose, wps[lastIdx]!);
        if (homeDist <= this.thresholds.returnToleranceM) {
          tr.dynamicLoopPassed = true;
          tr.returnedToStart = true;
          tr.status = 'passed';
          tr.stage = 'passed';
        }
      }
    }

    // 3. 全队任意两车实时最小间距 + OBB 碰撞检查
    for (const tr of this.trackers.values()) {
      tr.nearestRobotClearanceM = null;
    }
    const activeTrackers = this.teams
      .map((t) => this.trackers.get(t)!)
      .filter((tr) => tr.currentPose !== null);

    for (let i = 0; i < activeTrackers.length; i++) {
      for (let j = i + 1; j < activeTrackers.length; j++) {
        const a = activeTrackers[i]!;
        const b = activeTrackers[j]!;
        const pa = a.currentPose!;
        const pb = b.currentPose!;
        const fpA = this.footprintFor(a.robot);
        const fpB = this.footprintFor(b.robot);
        const dCenter = dist2D(pa, pb);
        const obbHit = obbIntersects(
          poseToOBB(pa.xM, pa.yM, pa.headingRad, fpA.lengthM, fpA.widthM),
          poseToOBB(pb.xM, pb.yM, pb.headingRad, fpB.lengthM, fpB.widthM),
        );

        a.nearestRobotClearanceM =
          a.nearestRobotClearanceM === null ? dCenter : Math.min(a.nearestRobotClearanceM, dCenter);
        b.nearestRobotClearanceM =
          b.nearestRobotClearanceM === null ? dCenter : Math.min(b.nearestRobotClearanceM, dCenter);
        a.minRobotClearanceM =
          a.minRobotClearanceM === null ? dCenter : Math.min(a.minRobotClearanceM, dCenter);
        b.minRobotClearanceM =
          b.minRobotClearanceM === null ? dCenter : Math.min(b.minRobotClearanceM, dCenter);

        if (obbHit || dCenter < this.thresholds.minRobotSeparationM) {
          const msgA = `R${a.robot} 与 R${b.robot} 间距不足（${dCenter.toFixed(3)}m < ${this.thresholds.minRobotSeparationM.toFixed(2)}m${obbHit ? '，车身 OBB 干涉' : ''}）`;
          const msgB = `R${b.robot} 与 R${a.robot} 间距不足（${dCenter.toFixed(3)}m < ${this.thresholds.minRobotSeparationM.toFixed(2)}m${obbHit ? '，车身 OBB 干涉' : ''}）`;
          this.failRobot(
            a,
            'robot_spacing_violation',
            msgA,
            ts,
            Number(dCenter.toFixed(3)),
            this.thresholds.minRobotSeparationM,
            'm',
            b.robot,
          );
          this.failRobot(
            b,
            'robot_spacing_violation',
            msgB,
            ts,
            Number(dCenter.toFixed(3)),
            this.thresholds.minRobotSeparationM,
            'm',
            a.robot,
          );
          anyFailed = true;
        }
      }
    }

    // 4. 聚合全队状态（严格 fail-closed：任一机失败立即拦截全队）
    if (anyFailed || this.blockingIssues.some((x) => x.severity === 'critical')) {
      this.state = 'failed';
      this.phase = 'failed';
      return this.getSnapshot();
    }

    const allRobotsPassed =
      this.teams.length > 0 &&
      this.teams.every((t) => {
        const tr = this.trackers.get(t)!;
        return tr.status === 'passed' && tr.staticPosePassed && tr.dynamicLoopPassed && tr.returnedToStart && tr.zoneViolations === 0;
      });

    if (allRobotsPassed) {
      this.state = 'passed';
      this.phase = 'passed';
    } else {
      const allStaticDone = this.teams.every((t) => this.trackers.get(t)!.staticPosePassed);
      const allReturning = this.teams.every((t) => this.trackers.get(t)!.dynamicLoopPassed);
      this.phase = !allStaticDone ? 'static_check' : allReturning ? 'returning' : 'running_loop';
    }

    return this.getSnapshot();
  }

  /** 返回当前完整实时快照（不可变拷贝，安全传入 React 与 5900 lan-monitor） */
  getSnapshot(): PerimeterCheckSnapshot {
    const robotsProgress: PerimeterRobotProgress[] = [];
    const protocolReports: PerimeterRobotCheckReport[] = [];

    let minSafety = Number.POSITIVE_INFINITY;
    let minRobot: number | null = null;
    let maxDev = 0;
    let sumProgress = 0;

    for (const robot of this.teams) {
      const tr = this.trackers.get(robot)!;
      const denom = Math.max(1, tr.totalCheckpoints - 1);
      const coverageRatio =
        tr.returnedToStart
          ? 1
          : tr.totalCheckpoints <= 1
            ? 0
            : Math.max(0, Math.min(1, tr.checkpointIndex / denom));
      const progressRatio =
        tr.status === 'passed'
          ? 1
          : tr.staticPosePassed
            ? Math.min(0.99, 0.08 + coverageRatio * 0.92)
            : 0;
      sumProgress += progressRatio;

      if (Number.isFinite(tr.minSafetyClearanceM)) {
        minSafety = Math.min(minSafety, tr.minSafetyClearanceM);
      }
      if (tr.minRobotClearanceM !== null) {
        minRobot = minRobot === null ? tr.minRobotClearanceM : Math.min(minRobot, tr.minRobotClearanceM);
      }
      maxDev = Math.max(maxDev, tr.maxOdometryDriftM);

      const expectedWp =
        tr.path && tr.path.waypoints.length > 0
          ? tr.path.waypoints[Math.min(tr.checkpointIndex, tr.path.waypoints.length - 1)]!
          : null;

      const metrics: PerimeterCheckMetrics = {
        startPoseErrorM: Number(tr.startPoseErrorM.toFixed(4)),
        startHeadingErrorRad: Number(tr.startHeadingErrorRad.toFixed(4)),
        maxOdometryDriftM: Number(tr.maxOdometryDriftM.toFixed(4)),
        peakDriveCurrentA: tr.peakDriveCurrentA !== null ? Number(tr.peakDriveCurrentA.toFixed(2)) : null,
        linkRttMs: Number(tr.linkRttMs.toFixed(1)),
        clockOffsetMs: Number(tr.clockOffsetMs.toFixed(2)),
        minSafetyClearanceM: Number.isFinite(tr.minSafetyClearanceM)
          ? Number(tr.minSafetyClearanceM.toFixed(4))
          : 0,
        minRobotClearanceM:
          tr.minRobotClearanceM !== null ? Number(tr.minRobotClearanceM.toFixed(4)) : null,
        zoneViolations: tr.zoneViolations,
      };

      robotsProgress.push({
        robot: tr.robot,
        stage: tr.stage,
        status: tr.status,
        checkpointIndex: tr.checkpointIndex,
        totalCheckpoints: tr.totalCheckpoints,
        coverageRatio: Number(coverageRatio.toFixed(4)),
        progressRatio: Number(progressRatio.toFixed(4)),
        currentZoneKind: tr.currentZoneKind,
        currentPose: tr.currentPose ? { ...tr.currentPose } : null,
        expectedPose: expectedWp
          ? { xM: expectedWp.xM, yM: expectedWp.yM, headingRad: expectedWp.headingRad }
          : null,
        poseDeviationM: Number(tr.poseDeviationM.toFixed(4)),
        headingDeviationRad: Number(tr.headingDeviationRad.toFixed(4)),
        speedMps: Number(tr.speedMps.toFixed(3)),
        speedLimitMps: Number(tr.speedLimitMps.toFixed(3)),
        batteryVolts: tr.batteryVolts !== null ? Number(tr.batteryVolts.toFixed(2)) : null,
        safetyClearanceM: Number.isFinite(tr.safetyClearanceM)
          ? Number(tr.safetyClearanceM.toFixed(4))
          : 0,
        minSafetyClearanceM: metrics.minSafetyClearanceM,
        nearestRobotClearanceM:
          tr.nearestRobotClearanceM !== null ? Number(tr.nearestRobotClearanceM.toFixed(4)) : null,
        minRobotClearanceM: metrics.minRobotClearanceM,
        staticPosePassed: tr.staticPosePassed,
        dynamicLoopPassed: tr.dynamicLoopPassed,
        returnedToStart: tr.returnedToStart,
        zoneViolations: tr.zoneViolations,
        failureCodes: [...tr.failureCodes],
        failureReasons: [...tr.failureReasons],
        warnings: [...tr.warnings],
        metrics,
      });

      protocolReports.push({
        robot: tr.robot,
        status: tr.status,
        staticPosePassed: tr.staticPosePassed,
        dynamicLoopPassed: tr.dynamicLoopPassed,
        returnedToStart: tr.returnedToStart,
        metrics,
        warnings: [...tr.warnings],
        failureReasons: [...tr.failureReasons],
        updatedAtMs: tr.updatedAtMs,
      });
    }

    const summary: PerimeterVerificationSummary = {
      showId: this.showId,
      phase: this.phase,
      allPassed:
        this.state === 'passed' &&
        this.teams.length > 0 &&
        protocolReports.every(
          (r) =>
            r.status === 'passed' &&
            r.staticPosePassed &&
            r.dynamicLoopPassed &&
            r.returnedToStart &&
            r.metrics.zoneViolations === 0 &&
            r.failureReasons.length === 0,
        ),
      reports: protocolReports,
      updatedAtMs: this.updatedAtMs,
    };

    const readyToStart =
      this.state === 'passed' && isPerimeterReadyToStart(summary, this.teams);

    const overallProgressRatio =
      this.teams.length === 0 ? 0 : Number((sumProgress / this.teams.length).toFixed(4));

    return {
      showId: this.showId,
      state: this.state,
      phase: this.phase,
      readyToStart,
      startedAtMs: this.startedAtMs,
      updatedAtMs: this.updatedAtMs,
      elapsedMs: this.startedAtMs !== null ? Math.max(0, this.updatedAtMs - this.startedAtMs) : 0,
      overallProgressRatio,
      minSafetyClearanceM: Number.isFinite(minSafety) ? Number(minSafety.toFixed(4)) : 0,
      minRobotClearanceM: minRobot !== null ? Number(minRobot.toFixed(4)) : null,
      maxPoseDeviationM: Number(maxDev.toFixed(4)),
      speedLimitHintMps: this.thresholds.maxSpeedMps,
      speedConfirmedOnRobot: this.stageZones.speedPolicy.confirmedOnRobot === true,
      thresholds: { ...this.thresholds },
      robots: robotsProgress,
      blockingIssues: this.blockingIssues.map((b) => ({ ...b })),
      summary,
      planPaths: this.planResult ? this.planResult.paths : [],
      centerlineLoop: this.planResult ? this.planResult.centerlineLoop : [],
      innerBoundary: this.planResult ? this.planResult.innerBoundary : [],
    };
  }
}

/**
 * 确定性巡边仿真驱动器：复用 `PerimeterCheckEngine` 与其校验通过的 `planPaths`，
 * 驱动机队完成「静态就位 → 沿安全区内边界巡边 → 低速归位」闭环，支持确定性故障注入重放。
 */
export class PerimeterSimDriver {
  private readonly engine: PerimeterCheckEngine;
  private simTimeS: number;

  constructor(engine: PerimeterCheckEngine) {
    this.engine = engine;
    this.simTimeS = 0;
  }

  /** 启动新一轮巡边闭环仿真 */
  start(nowMs: number, opts?: { globalEstopLatched?: boolean }): PerimeterCheckSnapshot {
    this.simTimeS = 0;
    return this.engine.start(nowMs, opts);
  }

  reset(nowMs: number): PerimeterCheckSnapshot {
    this.simTimeS = 0;
    return this.engine.reset(nowMs);
  }

  abort(nowMs: number, code: 'global_estop' | 'manual_abort' = 'manual_abort', reason?: string): PerimeterCheckSnapshot {
    return this.engine.abort(nowMs, code, reason);
  }

  getSnapshot(): PerimeterCheckSnapshot {
    return this.engine.getSnapshot();
  }

  /**
   * 按注入时钟与步长推进一步仿真，并送入 `PerimeterCheckEngine.step` 评估。
   * 故障注入严格确定性：相同输入序列必然复现完全一致的拦截结果。
   */
  step(opts: PerimeterSimStepOptions): PerimeterCheckSnapshot {
    const prevSnap = this.engine.getSnapshot();
    if (opts.globalEstopLatched) {
      return this.engine.step({ robots: [], globalEstopLatched: true, ladderLevel: opts.ladderLevel }, opts.nowMs);
    }
    if (prevSnap.state !== 'running') {
      return this.engine.step({ robots: [], globalEstopLatched: false, ladderLevel: opts.ladderLevel }, opts.nowMs);
    }

    const ladderScale = opts.ladderLevel ? LADDER_SCALE[opts.ladderLevel] : 1;
    const paths = prevSnap.planPaths;
    const maxDurS = Math.max(
      1,
      ...paths.map((p) => {
        const last = p.waypoints[p.waypoints.length - 1];
        return last ? last.tShowUs / 1e6 : 1;
      }),
    );

    const fault = opts.fault ?? 'none';
    const faultTriggerRatio = opts.faultTriggerRatio ?? 0.22;
    const faultRobot = opts.faultRobot ?? paths[0]?.robot;
    const baseBattery = opts.batteryVolts ?? 12.6;
    const baseRtt = opts.linkRttMs ?? 3.2;

    // 首次步进停在 t=0 完成静态就位检查，随后按安全阶梯缩放推进路径时间（不超速）
    const allStaticReady = prevSnap.robots.every((r) => r.staticPosePassed);
    if (allStaticReady && opts.dtS > 0) {
      this.simTimeS = Math.min(maxDurS, this.simTimeS + opts.dtS * ladderScale * 0.92);
    }

    const ratio = Math.min(1, this.simTimeS / maxDurS);
    const faultActive = fault !== 'none' && (fault === 'start_pose_deviation' || ratio >= faultTriggerRatio);

    const samples: PerimeterRobotTelemetrySample[] = [];
    const basePoses = new Map<RobotId, RobotPose2D>();

    for (const p of paths) {
      const sampled = poseOnPathAt(p, Math.round(this.simTimeS * 1e6));
      if (sampled) {
        basePoses.set(p.robot, { xM: sampled.x, yM: sampled.y, headingRad: sampled.heading });
      }
    }

    for (let i = 0; i < paths.length; i++) {
      const p = paths[i]!;
      const robot = p.robot;
      const basePose = basePoses.get(robot) ?? null;
      const isTarget = robot === faultRobot;
      let pose: RobotPose2D | null = basePose ? { ...basePose } : null;
      let connected = true;
      let batteryVolts: number | null = baseBattery;
      let speedMps = allStaticReady && this.simTimeS < maxDurS ? prevSnap.speedLimitHintMps * ladderScale * 0.92 : 0;

      if (faultActive && isTarget && pose) {
        switch (fault) {
          case 'start_pose_deviation': {
            // 向舞台中心偏移，确保触发的是起始摆位超差而非安全区入侵
            const inwardX = pose.xM >= 0 ? -1 : 1;
            pose = { xM: pose.xM + inwardX * 0.45, yM: pose.yM, headingRad: pose.headingRad };
            break;
          }
          case 'path_deviation': {
            // 向舞台中心方向横向偏移 0.55m（> 默认 0.35m 偏差阈值，且远离外圈安全区）
            const toCenterDist = Math.hypot(pose.xM, pose.yM);
            const ux = toCenterDist > 1e-4 ? -pose.xM / toCenterDist : 1;
            const uy = toCenterDist > 1e-4 ? -pose.yM / toCenterDist : 0;
            pose = { xM: pose.xM + ux * 0.55, yM: pose.yM + uy * 0.55, headingRad: pose.headingRad };
            break;
          }
          case 'safety_zone_intrusion': {
            // 按实际安全区内边界外推进入最近一侧的最外圈安全区（适配任意舞台尺寸与形状）
            const bnd = prevSnap.innerBoundary;
            let minX = -5.2;
            let maxX = 5.2;
            let maxY = 3.2;
            if (bnd.length >= 3) {
              minX = Math.min(...bnd.map((pt) => pt.xM));
              maxX = Math.max(...bnd.map((pt) => pt.xM));
              maxY = Math.max(...bnd.map((pt) => pt.yM));
            }
            const dLeft = Math.abs(pose.xM - minX);
            const dRight = Math.abs(maxX - pose.xM);
            const dFront = Math.abs(maxY - pose.yM);
            if (dFront <= dLeft && dFront <= dRight) {
              pose = { xM: pose.xM, yM: maxY + 0.35, headingRad: pose.headingRad };
            } else if (dLeft <= dRight) {
              pose = { xM: minX - 0.35, yM: pose.yM, headingRad: pose.headingRad };
            } else {
              pose = { xM: maxX + 0.35, yM: pose.yM, headingRad: pose.headingRad };
            }
            break;
          }
          case 'robot_spacing_violation': {
            const peer = paths.find((other) => other.robot !== robot);
            const peerPose = peer ? basePoses.get(peer.robot) : null;
            if (peerPose) {
              // 将目标车拉近至与邻车仅距 0.65m（< 1.05m 最小间距）
              const dx = pose.xM - peerPose.xM;
              const dy = pose.yM - peerPose.yM;
              const len = Math.hypot(dx, dy) || 1;
              pose = {
                xM: peerPose.xM + (dx / len) * 0.65,
                yM: peerPose.yM + (dy / len) * 0.65,
                headingRad: pose.headingRad,
              };
            }
            break;
          }
          case 'low_battery': {
            batteryVolts = Math.max(9.5, prevSnap.thresholds.minBatteryVolts - 0.7);
            break;
          }
          case 'link_lost': {
            connected = false;
            break;
          }
          case 'speed_limit_exceeded': {
            speedMps = prevSnap.speedLimitHintMps * ladderScale + prevSnap.thresholds.speedToleranceMps + 0.35;
            break;
          }
        }
      }

      samples.push({
        robot,
        connected,
        dsLinked: connected,
        estopped: false,
        pose,
        poseUpdatedAtMs: opts.nowMs,
        batteryVolts,
        linkRttMs: baseRtt + i * 0.3,
        clockOffsetMs: 0.4,
        driveCurrentA: speedMps > 0 ? 12.5 + i * 0.4 : 2.1,
        speedMps,
      });
    }

    return this.engine.step(
      {
        robots: samples,
        globalEstopLatched: false,
        ladderLevel: opts.ladderLevel,
      },
      opts.nowMs,
    );
  }
}
