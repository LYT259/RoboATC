/**
 * 舞台四区多边形、限速/禁入规则与开演前低速巡边自检协议类型（§10.24 / §10.26）。
 *
 * 坐标系与单位（与 show-protocol / field-model 一致）：
 *  - +x 向右、+y 向观众方向、原点舞台中心，长度单位米（M），角度单位弧度（Rad），速度单位 m/s（Mps）。
 *
 * 安全不变量：
 *  1. 最外圈 `safety`（安全区）对机器人全程绝对禁入（`entry: 'forbid'`, `maxSpeedMps: 0`），
 *     不允许通过 `ruleOverride` 放宽，越界必须硬停或急停；
 *  2. 互动区限速与开演前巡边低速上限不在协议层静默写死最终舞台值，
 *     须由现场实车体感确认并通过 `StageZoneSpeedPolicy` 显式配置；
 *  3. 开演前巡边（`perimeter_check`）全程低速，即使经过表演区也不提速，且始终留在可通行侧不进入安全区。
 */
import type { RobotId } from './index.ts';

export const STAGE_ZONE_SCHEMA_VERSION = 1 as const;

/** 舞台四区类别（§10.26）：表演区 / 互动区 / 安全区 / 进退场区（上台口、下台口） */
export const STAGE_ZONE_KINDS = ['performance', 'interaction', 'safety', 'entry-exit'] as const;
export type StageZoneKind = (typeof STAGE_ZONE_KINDS)[number];

export function isStageZoneKind(v: unknown): v is StageZoneKind {
  return v === 'performance' || v === 'interaction' || v === 'safety' || v === 'entry-exit';
}

/**
 * 归一化区域类别：兼容外部将进退场区记为 `staging` 的报文，非法值返回 null。
 */
export function normalizeStageZoneKind(v: unknown): StageZoneKind | null {
  if (isStageZoneKind(v)) return v;
  if (v === 'staging') return 'entry-exit';
  return null;
}

/** 舞台运行阶段模式：正式表演 / 开演前低速巡边 / 后台进退场过渡 */
export const STAGE_OPERATION_MODES = ['show', 'perimeter_check', 'entry_exit'] as const;
export type StageOperationMode = (typeof STAGE_OPERATION_MODES)[number];

export function isStageOperationMode(v: unknown): v is StageOperationMode {
  return v === 'show' || v === 'perimeter_check' || v === 'entry_exit';
}

/** 区域准入策略 */
export const STAGE_ZONE_ENTRY_POLICIES = ['allow', 'forbid'] as const;
export type StageZoneEntryPolicy = (typeof STAGE_ZONE_ENTRY_POLICIES)[number];

/** 越界或违规进入禁区时的强制处置动作（不允许仅告警放行） */
export const STAGE_ZONE_VIOLATION_ACTIONS = ['hard_stop', 'estop'] as const;
export type StageZoneViolationAction = (typeof STAGE_ZONE_VIOLATION_ACTIONS)[number];

/** 二维世界坐标点（米，原点在舞台中心） */
export interface StagePoint2D {
  xM: number;
  yM: number;
}

/** 闭合简单多边形顶点序列（至少 3 个有限坐标点，相邻顶点连边，末点隐式闭合回首点） */
export type StagePolygon2D = readonly StagePoint2D[];

/** 单个舞台分区的通行与限速规则 */
export interface StageZoneRule {
  /** 是否允许进入；safety 区恒为 'forbid' */
  entry: StageZoneEntryPolicy;
  /**
   * 区域线速度上限（m/s）：
   *  - `null`：该区本身不额外限速（仅允许用于 performance / entry-exit；仍受机器人档案与安全阶梯约束）；
   *  - `0`：禁入区（entry === 'forbid'）；
   *  - `> 0`：显式正数限速（例如 interaction 区限速上限）。
   */
  maxSpeedMps: number | null;
  /**
   * 巡边模式下的可选速度覆盖（m/s）；未指定时统一走 `StageZoneSpeedPolicy.perimeterMaxSpeedMps`。
   * 即使在 performance 区，巡边全程仍必须保持低速。
   */
  perimeterMaxSpeedMps?: number;
  /** 正常演出阶段（show 模式）是否允许机器人运行（safety 与 entry-exit 默认 false） */
  allowedDuringShow: boolean;
  /** 进退场过渡阶段（entry_exit 模式）是否允许机器人通行（safety 恒为 false） */
  allowedDuringEntryExit: boolean;
  /** 违规进入时的处置动作（safety 禁入区必须为 'hard_stop' 或 'estop'） */
  violationAction: StageZoneViolationAction;
}

/**
 * 舞台分区与巡边速度策略（所有现场速度值均由调用方按标定/实车确认显式提供，协议层不静默定死）。
 * 具体巡边低速与互动区限速上限须在基地实车体感确认后由配置显式提供，协议层不硬编码终值。
 */
export interface StageZoneSpeedPolicy {
  /** 开演前低速巡边全局速度上限（m/s，必须 > 0） */
  perimeterMaxSpeedMps: number;
  /** 互动区默认速度上限（m/s，必须 > 0） */
  interactionMaxSpeedMps: number;
  /** 进退场区默认速度上限（m/s；null 表示不低于机器人档案与安全阶梯上限） */
  entryExitMaxSpeedMps: number | null;
  /** 是否已完成基地实车体感确认（默认 false） */
  confirmedOnRobot?: boolean;
}

/** 舞台四区多边形定义（同类别允许多个多边形，例如左右上/下台口；支持内洞表达封闭环形安全区） */
export interface StageZonePolygon {
  id: string;
  kind: StageZoneKind;
  /** 可选显示名称（如 "前缘互动区" / "左后台上台口"） */
  label?: string;
  /** 外环简单多边形（至少 3 个顶点） */
  polygon: StagePoint2D[];
  /** 可选内部镂空简单多边形列表（例如封闭环形安全区的内边界） */
  holes?: StagePoint2D[][];
  /** 可选单区限速覆盖（m/s；safety 区不得为非零值） */
  maxSpeedMps?: number | null;
  /** 可选规则覆盖（不得放宽 safety 区的禁入、0 速或硬停/急停约束） */
  ruleOverride?: Partial<StageZoneRule>;
}

/** 完整的舞台四区与限速/禁入配置（供场地地图、工程文件、演控、机器人与监看端共用） */
export interface StageZoneConfig {
  schemaVersion: typeof STAGE_ZONE_SCHEMA_VERSION;
  /** 关联的场地地图 ID */
  fieldMapId: string;
  /** 四类区域的标准规则表 */
  rules: Record<StageZoneKind, StageZoneRule>;
  /** 巡边与分区限速参数（可按场地与实车确认配置） */
  speedPolicy: StageZoneSpeedPolicy;
  /** 舞台四区多边形集合 */
  zones: StageZonePolygon[];
  /** 安全区内边界向可通行侧的额外巡边净距余量（米，必须 >= 0） */
  perimeterClearanceM: number;
}

/** 分区违规原因 */
export type StageZoneViolationReason =
  | 'entered_safety_zone'
  | 'entered_entry_exit_during_show'
  | 'left_passable_area'
  | 'exceeded_zone_speed_limit'
  | 'exceeded_perimeter_speed_limit';

/** 运行时分区越界/超速违例事件（机器人端或演控端上报与记录） */
export interface StageZoneViolationEvent {
  robot: RobotId;
  zoneId: string | null;
  zoneKind: StageZoneKind | null;
  reason: StageZoneViolationReason;
  action: StageZoneViolationAction;
  xM: number;
  yM: number;
  speedMps?: number;
  limitMps?: number;
  tShowUs: number;
  tsMs: number;
}

/** 开演前单机巡边自检状态（§10.24） */
export const PERIMETER_CHECK_STATUSES = ['pending', 'running', 'passed', 'failed'] as const;
export type PerimeterCheckStatus = (typeof PERIMETER_CHECK_STATUSES)[number];

/** 全队开演前巡边验证阶段（先静态就位，再动态巡边，最后低速回出发位） */
export const PERIMETER_VERIFICATION_PHASES = [
  'idle',
  'static_check',
  'running_loop',
  'returning',
  'passed',
  'failed',
  'aborted',
] as const;
export type PerimeterVerificationPhase = (typeof PERIMETER_VERIFICATION_PHASES)[number];

/** §10.24 巡边三项实测指标：摆位定位 / 设备状态 / 实际间距 */
export interface PerimeterCheckMetrics {
  /** 起始摆位误差（米） */
  startPoseErrorM: number;
  /** 起始朝向误差（弧度） */
  startHeadingErrorRad: number;
  /** 巡边过程最大定位/里程计漂移（米） */
  maxOdometryDriftM: number;
  /** 巡边过程驱动电流峰值（安培；未知为 null） */
  peakDriveCurrentA: number | null;
  /** 链路 RTT（毫秒；未知为 -1） */
  linkRttMs: number;
  /** 演出时钟偏移（毫秒） */
  clockOffsetMs: number;
  /** 巡边全程车身距安全区边界最小实测净距（米） */
  minSafetyClearanceM: number;
  /** 巡边全程与其他机器人最小实测间距（米；单机为 null） */
  minRobotClearanceM: number | null;
  /** 巡边过程触发的越界/超速违例次数 */
  zoneViolations: number;
}

/** 单机巡边自检报告 */
export interface PerimeterRobotCheckReport {
  robot: RobotId;
  status: PerimeterCheckStatus;
  /** 静态就位检查是否通过（先静态就位，再动态巡边） */
  staticPosePassed: boolean;
  /** 动态巡边绕场是否通过 */
  dynamicLoopPassed: boolean;
  /** 巡边结束后是否已低速返回出发位 */
  returnedToStart: boolean;
  metrics: PerimeterCheckMetrics;
  warnings: string[];
  failureReasons: string[];
  updatedAtMs: number;
}

/** 全队巡边自检汇总（所有参演机器人全部通过才允许开演，接入 Preflight 强制门禁） */
export interface PerimeterVerificationSummary {
  showId: string;
  phase: PerimeterVerificationPhase;
  allPassed: boolean;
  reports: PerimeterRobotCheckReport[];
  updatedAtMs: number;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function isValidPolygon(v: unknown, label: string, errors: string[]): boolean {
  if (!Array.isArray(v) || v.length < 3) {
    errors.push(`${label} 至少需要 3 个顶点`);
    return false;
  }
  let valid = true;
  for (let i = 0; i < v.length; i++) {
    const pt = v[i];
    if (!isRecord(pt) || !isFiniteNumber(pt.xM) || !isFiniteNumber(pt.yM)) {
      errors.push(`${label}[${i}] 必须包含有限数值 xM/yM`);
      valid = false;
    }
  }
  return valid;
}

/**
 * 基于显式传入的速度策略生成四区标准规则表。
 * 强制满足安全不变量：safety 恒为 forbid / 0 m/s / hard_stop，entry-exit 正常演出禁入。
 */
export function createStageZoneRules(
  speedPolicy: StageZoneSpeedPolicy,
): Record<StageZoneKind, StageZoneRule> {
  if (!isFiniteNumber(speedPolicy.perimeterMaxSpeedMps) || speedPolicy.perimeterMaxSpeedMps <= 0) {
    throw new Error('speedPolicy.perimeterMaxSpeedMps 必须为正有限数');
  }
  if (!isFiniteNumber(speedPolicy.interactionMaxSpeedMps) || speedPolicy.interactionMaxSpeedMps <= 0) {
    throw new Error('speedPolicy.interactionMaxSpeedMps 必须为正有限数');
  }
  if (
    speedPolicy.entryExitMaxSpeedMps !== null &&
    (!isFiniteNumber(speedPolicy.entryExitMaxSpeedMps) || speedPolicy.entryExitMaxSpeedMps <= 0)
  ) {
    throw new Error('speedPolicy.entryExitMaxSpeedMps 必须为正有限数或 null');
  }

  return {
    performance: {
      entry: 'allow',
      maxSpeedMps: null,
      perimeterMaxSpeedMps: speedPolicy.perimeterMaxSpeedMps,
      allowedDuringShow: true,
      allowedDuringEntryExit: true,
      violationAction: 'hard_stop',
    },
    interaction: {
      entry: 'allow',
      maxSpeedMps: speedPolicy.interactionMaxSpeedMps,
      perimeterMaxSpeedMps: Math.min(
        speedPolicy.perimeterMaxSpeedMps,
        speedPolicy.interactionMaxSpeedMps,
      ),
      allowedDuringShow: true,
      allowedDuringEntryExit: true,
      violationAction: 'hard_stop',
    },
    safety: {
      entry: 'forbid',
      maxSpeedMps: 0,
      allowedDuringShow: false,
      allowedDuringEntryExit: false,
      violationAction: 'hard_stop',
    },
    'entry-exit': {
      entry: 'allow',
      maxSpeedMps: speedPolicy.entryExitMaxSpeedMps,
      allowedDuringShow: false,
      allowedDuringEntryExit: true,
      violationAction: 'hard_stop',
    },
  };
}

/**
 * 校验外部或跨模块传入的 StageZoneConfig（外部输入容错边界）。
 * 返回错误列表；空数组表示全部通过。
 */
export function validateStageZoneConfig(raw: unknown): string[] {
  const errors: string[] = [];
  if (!isRecord(raw)) {
    return ['StageZoneConfig 必须是对象'];
  }
  if (raw.schemaVersion !== STAGE_ZONE_SCHEMA_VERSION) {
    errors.push(`schemaVersion 必须为 ${STAGE_ZONE_SCHEMA_VERSION}`);
  }
  if (typeof raw.fieldMapId !== 'string' || raw.fieldMapId.trim().length === 0) {
    errors.push('fieldMapId 不能为空');
  }
  if (!isFiniteNumber(raw.perimeterClearanceM) || raw.perimeterClearanceM < 0) {
    errors.push('perimeterClearanceM 必须为非负有限数');
  }

  // speedPolicy
  if (!isRecord(raw.speedPolicy)) {
    errors.push('speedPolicy 必须是对象');
  } else {
    const sp = raw.speedPolicy;
    if (!isFiniteNumber(sp.perimeterMaxSpeedMps) || sp.perimeterMaxSpeedMps <= 0) {
      errors.push('speedPolicy.perimeterMaxSpeedMps 必须为正有限数');
    }
    if (!isFiniteNumber(sp.interactionMaxSpeedMps) || sp.interactionMaxSpeedMps <= 0) {
      errors.push('speedPolicy.interactionMaxSpeedMps 必须为正有限数');
    }
    if (
      sp.entryExitMaxSpeedMps !== null &&
      (!isFiniteNumber(sp.entryExitMaxSpeedMps) || sp.entryExitMaxSpeedMps <= 0)
    ) {
      errors.push('speedPolicy.entryExitMaxSpeedMps 必须为正有限数或 null');
    }
  }

  // rules
  if (!isRecord(raw.rules)) {
    errors.push('rules 必须是包含四类区域规则的对象');
  } else {
    for (const kind of STAGE_ZONE_KINDS) {
      const rule = raw.rules[kind];
      if (!isRecord(rule)) {
        errors.push(`rules.${kind} 缺失或非对象`);
        continue;
      }
      if (rule.entry !== 'allow' && rule.entry !== 'forbid') {
        errors.push(`rules.${kind}.entry 非法`);
      }
      if (rule.violationAction !== 'hard_stop' && rule.violationAction !== 'estop') {
        errors.push(`rules.${kind}.violationAction 必须为 hard_stop 或 estop`);
      }
      if (typeof rule.allowedDuringShow !== 'boolean') {
        errors.push(`rules.${kind}.allowedDuringShow 必须是布尔值`);
      }
      if (typeof rule.allowedDuringEntryExit !== 'boolean') {
        errors.push(`rules.${kind}.allowedDuringEntryExit 必须是布尔值`);
      }
      if (kind === 'safety') {
        if (rule.entry !== 'forbid') {
          errors.push('safety 区规则 entry 必须为 forbid（绝对禁入）');
        }
        if (rule.maxSpeedMps !== 0) {
          errors.push('safety 区规则 maxSpeedMps 必须为 0');
        }
        if (rule.allowedDuringShow !== false || rule.allowedDuringEntryExit !== false) {
          errors.push('safety 区在演出与进退场阶段均必须禁止进入');
        }
      } else if (kind === 'interaction') {
        if (!isFiniteNumber(rule.maxSpeedMps) || rule.maxSpeedMps <= 0) {
          errors.push('interaction 区规则 maxSpeedMps 必须为正有限数（限速慢行）');
        }
      } else if (rule.maxSpeedMps !== null) {
        if (!isFiniteNumber(rule.maxSpeedMps) || rule.maxSpeedMps < 0) {
          errors.push(`rules.${kind}.maxSpeedMps 必须为非负有限数或 null`);
        }
      }
      if (
        rule.perimeterMaxSpeedMps !== undefined &&
        (!isFiniteNumber(rule.perimeterMaxSpeedMps) || rule.perimeterMaxSpeedMps <= 0)
      ) {
        errors.push(`rules.${kind}.perimeterMaxSpeedMps 必须为正有限数`);
      }
    }
  }

  // zones
  if (!Array.isArray(raw.zones) || raw.zones.length === 0) {
    errors.push('zones 必须是非空数组');
  } else {
    const seenIds = new Set<string>();
    for (let i = 0; i < raw.zones.length; i++) {
      const z = raw.zones[i];
      if (!isRecord(z)) {
        errors.push(`zones[${i}] 必须是对象`);
        continue;
      }
      if (typeof z.id !== 'string' || z.id.trim().length === 0) {
        errors.push(`zones[${i}].id 不能为空`);
      } else if (seenIds.has(z.id)) {
        errors.push(`zones[${i}].id "${z.id}" 重复`);
      } else {
        seenIds.add(z.id);
      }
      if (!isStageZoneKind(z.kind)) {
        errors.push(`zones[${i}].kind 非法`);
      }
      isValidPolygon(z.polygon, `zones[${i}].polygon`, errors);
      if (z.holes !== undefined) {
        if (!Array.isArray(z.holes)) {
          errors.push(`zones[${i}].holes 必须是数组`);
        } else {
          for (let h = 0; h < z.holes.length; h++) {
            isValidPolygon(z.holes[h], `zones[${i}].holes[${h}]`, errors);
          }
        }
      }
      if (z.kind === 'safety') {
        if (z.maxSpeedMps !== undefined && z.maxSpeedMps !== 0) {
          errors.push(`zones[${i}] 为 safety 区，maxSpeedMps 只允许省略或 0`);
        }
      } else if (z.maxSpeedMps !== undefined && z.maxSpeedMps !== null) {
        if (!isFiniteNumber(z.maxSpeedMps) || z.maxSpeedMps <= 0) {
          errors.push(`zones[${i}].maxSpeedMps 必须为正有限数或 null`);
        }
      }
      if (z.ruleOverride !== undefined) {
        if (!isRecord(z.ruleOverride)) {
          errors.push(`zones[${i}].ruleOverride 必须是对象`);
        } else {
          const ov = z.ruleOverride;
          if (ov.entry !== undefined && ov.entry !== 'allow' && ov.entry !== 'forbid') {
            errors.push(`zones[${i}].ruleOverride.entry 非法`);
          }
          if (
            ov.violationAction !== undefined &&
            ov.violationAction !== 'hard_stop' &&
            ov.violationAction !== 'estop'
          ) {
            errors.push(`zones[${i}].ruleOverride.violationAction 必须为 hard_stop 或 estop`);
          }
          if (
            ov.perimeterMaxSpeedMps !== undefined &&
            (!isFiniteNumber(ov.perimeterMaxSpeedMps) || ov.perimeterMaxSpeedMps <= 0)
          ) {
            errors.push(`zones[${i}].ruleOverride.perimeterMaxSpeedMps 必须为正有限数`);
          }
          if (z.kind === 'safety') {
            if (ov.entry !== undefined && ov.entry !== 'forbid') {
              errors.push(`zones[${i}] 不允许通过 ruleOverride 放宽 safety 区禁入`);
            }
            if (ov.maxSpeedMps !== undefined && ov.maxSpeedMps !== 0) {
              errors.push(`zones[${i}] 不允许通过 ruleOverride 为 safety 区设置非零限速`);
            }
            if (ov.allowedDuringShow === true || ov.allowedDuringEntryExit === true) {
              errors.push(`zones[${i}] 不允许通过 ruleOverride 允许进入 safety 区`);
            }
          } else if (z.kind === 'interaction') {
            if (
              ov.maxSpeedMps !== undefined &&
              (!isFiniteNumber(ov.maxSpeedMps) || ov.maxSpeedMps <= 0)
            ) {
              errors.push(`zones[${i}] 为 interaction 区，ruleOverride.maxSpeedMps 必须为正有限数`);
            }
          } else if (
            ov.maxSpeedMps !== undefined &&
            ov.maxSpeedMps !== null &&
            (!isFiniteNumber(ov.maxSpeedMps) || ov.maxSpeedMps < 0)
          ) {
            errors.push(`zones[${i}].ruleOverride.maxSpeedMps 必须为非负有限数或 null`);
          }
        }
      }
    }
  }

  return errors;
}

/**
 * 判定开演前动态巡边自检是否满足 Preflight 硬门禁（§10.24）。
 * 所有参演机器人均须完成静态就位 + 动态巡边 + 低速归位且零分区违规，缺机即拒绝。
 */
export function isPerimeterReadyToStart(
  summary: PerimeterVerificationSummary,
  expectedTeams: readonly RobotId[],
): boolean {
  if (expectedTeams.length === 0) return false;
  if (summary.phase !== 'passed' || !summary.allPassed) return false;
  const byRobot = new Map<RobotId, PerimeterRobotCheckReport>();
  for (const r of summary.reports) {
    byRobot.set(r.robot, r);
  }
  for (const team of expectedTeams) {
    const r = byRobot.get(team);
    if (!r) return false;
    if (r.status !== 'passed') return false;
    if (!r.staticPosePassed || !r.dynamicLoopPassed || !r.returnedToStart) return false;
    if (r.metrics.zoneViolations !== 0) return false;
    if (r.failureReasons.length > 0) return false;
  }
  return true;
}
