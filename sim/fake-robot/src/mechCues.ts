/**
 * mechCues —— §10.12 模拟侧卡点/事件驱动机构姿态与遥测生成器。
 *
 * 职责：
 *  - 根据演出时钟 `tShowUs`、路径航点事件（`turret` / `pause`）、显式卡点事件序列（`MechCueEvent`）、
 *    临时卡点预览请求与 §10.26 吸球任务状态，确定性生成多机构 3D 组件姿态（AS / WPILib Pose3d 约定）
 *    与机构遥测（炮塔目标/实测速度与电压 + 发射俯仰/转速 + 吸球电流 + 机械臂转角）；
 *  - 严格零随机性（禁用 Math.random），使用 C1 平滑阶跃（smoothstep）与解析导数，杜绝机械瞬跳；
 *  - 安全不变量（fail-closed）：急停（`estopped=true`）立即冻结全部机构姿态，所有速度目标/实测、
 *    电机电压、飞轮转速、吸球滚筒电流全部归零，绝不自动恢复；
 *  - 向后兼容：在无事件/无卡点且未急停的常规空闲态，保持既有平滑正弦扫描遥测，兼容既有冒烟与联排脚本。
 */
import type { MechComponentPose, RobotId, RobotTaskState } from '@roboatc/show-protocol';
import type { RobotShowPath } from '@roboatc/field-model';

export type MechCueKind =
  | 'turret'
  | 'shooter'
  | 'intake'
  | 'arm'
  | 'salute'
  | 'hold_safe';

export type MechCuePresetId =
  | 'salute'
  | 'turret-left'
  | 'turret-right'
  | 'shooter-aim'
  | 'intake-deploy'
  | 'arm-wave'
  | 'hold-safe';

export const MECH_CUE_PRESET_IDS: readonly MechCuePresetId[] = [
  'salute',
  'turret-left',
  'turret-right',
  'shooter-aim',
  'intake-deploy',
  'arm-wave',
  'hold-safe',
];

export function isMechCuePresetId(v: unknown): v is MechCuePresetId {
  return typeof v === 'string' && (MECH_CUE_PRESET_IDS as readonly string[]).includes(v);
}

/** 扩展机构遥测通道（除 MECH_CHANNELS 3 条核心通道外，额外发布到 NT4 供通用话题浏览器查看） */
export const EXTRA_MECH_CHANNELS = [
  'shooterPitchRad',
  'shooterRpm',
  'intakeCurrentA',
  'armAngleRad',
] as const;
export type ExtraMechChannel = (typeof EXTRA_MECH_CHANNELS)[number];

/** 演出卡点/机构事件定义（微秒级演出时钟锚定） */
export interface MechCueEvent {
  id: string;
  /** 触发时刻（演出时钟微秒） */
  tShowUs: number;
  /** 机械平滑过渡时长（微秒，默认 600_000 = 0.6s） */
  transitionUs?: number;
  /** 可选保持时长（微秒，主要用于 pause/salute 等分段动作） */
  holdUs?: number;
  kind: MechCueKind;
  /** 可选限定目标机队（不填则对全部收到本事件的机器人生效） */
  robots?: readonly RobotId[];
  /** 炮塔偏航角目标（弧度，限幅 [-π, π]） */
  turretYawRad?: number;
  /** 发射机构俯仰角目标（弧度，限幅 [0, 1.25]） */
  shooterPitchRad?: number;
  /** 发射飞轮目标转速（RPM，限幅 [0, 6000]） */
  shooterRpm?: number;
  /** 吸球展开角目标（弧度，0=收拢，0.85=完全展开） */
  intakeDeployRad?: number;
  /** 吸球滚筒使能 */
  intakeActive?: boolean;
  /** 表演机械臂抬升角目标（弧度，限幅 [-0.2, 1.45]） */
  armAngleRad?: number;
  /** 可选显示标签 */
  label?: string;
}

export interface MechPoseTargets {
  turretYawRad: number;
  shooterPitchRad: number;
  shooterRpm: number;
  intakeDeployRad: number;
  intakeActive: boolean;
  armAngleRad: number;
}

export interface MechTelemetrySnapshot {
  turretYawRad: number;
  turretSpeedTarget: number;
  turretSpeedActual: number;
  turretVoltage: number;
  shooterPitchRad: number;
  shooterRpm: number;
  intakeDeployRad: number;
  intakeActive: boolean;
  intakeCurrentA: number;
  armAngleRad: number;
  activeCueId: string | null;
  estopFrozen: boolean;
  componentPoses: MechComponentPose[];
}

export interface MechCuePresetSpec {
  id: MechCuePresetId;
  kind: MechCueKind;
  label: string;
  transitionUs: number;
  targets: Partial<MechPoseTargets>;
}

/** 内置卡点预览动作库（供桌面端一键托管模拟面板与脚本直接触发） */
export const MECH_CUE_PRESETS: Readonly<Record<MechCuePresetId, MechCuePresetSpec>> = {
  salute: {
    id: 'salute',
    kind: 'salute',
    label: '开场致敬（炮塔归中+抬臂+仰射）',
    transitionUs: 650_000,
    targets: {
      turretYawRad: 0.0,
      shooterPitchRad: 0.58,
      shooterRpm: 1800,
      intakeDeployRad: 0.0,
      intakeActive: false,
      armAngleRad: 1.05,
    },
  },
  'turret-left': {
    id: 'turret-left',
    kind: 'turret',
    label: '炮塔左扫（+45°）',
    transitionUs: 550_000,
    targets: {
      turretYawRad: Math.PI / 4,
      shooterPitchRad: 0.32,
      armAngleRad: 0.35,
    },
  },
  'turret-right': {
    id: 'turret-right',
    kind: 'turret',
    label: '炮塔右扫（-45°）',
    transitionUs: 550_000,
    targets: {
      turretYawRad: -Math.PI / 4,
      shooterPitchRad: 0.32,
      armAngleRad: 0.35,
    },
  },
  'shooter-aim': {
    id: 'shooter-aim',
    kind: 'shooter',
    label: '发射仰角锁靶（38° / 3600 RPM）',
    transitionUs: 500_000,
    targets: {
      shooterPitchRad: 0.66,
      shooterRpm: 3600,
      intakeDeployRad: 0.0,
      intakeActive: false,
    },
  },
  'intake-deploy': {
    id: 'intake-deploy',
    kind: 'intake',
    label: '吸球机构展开并启滚筒',
    transitionUs: 450_000,
    targets: {
      intakeDeployRad: 0.78,
      intakeActive: true,
      shooterRpm: 0,
      armAngleRad: 0.12,
    },
  },
  'arm-wave': {
    id: 'arm-wave',
    kind: 'arm',
    label: '机械臂挥手致意（65°）',
    transitionUs: 600_000,
    targets: {
      armAngleRad: 1.13,
      turretYawRad: 0.22,
      shooterPitchRad: 0.24,
    },
  },
  'hold-safe': {
    id: 'hold-safe',
    kind: 'hold_safe',
    label: '机构安全收拢归零',
    transitionUs: 500_000,
    targets: {
      turretYawRad: 0,
      shooterPitchRad: 0,
      shooterRpm: 0,
      intakeDeployRad: 0,
      intakeActive: false,
      armAngleRad: 0,
    },
  },
};

const DEFAULT_TRANSITION_US = 600_000;
const REST_TARGETS: MechPoseTargets = {
  turretYawRad: 0,
  shooterPitchRad: 0.12,
  shooterRpm: 0,
  intakeDeployRad: 0,
  intakeActive: false,
  armAngleRad: 0.08,
};

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return Math.max(lo, Math.min(hi, v));
}

/** C1 平滑阶跃函数：u ∈ [0, 1] → 3u² - 2u³ */
export function smoothstep(u: number): number {
  const x = clamp(u, 0, 1);
  return x * x * (3 - 2 * x);
}

/** smoothstep 对归一化参数 u 的一阶导数：6u(1 - u) */
export function smoothstepDerivative(u: number): number {
  if (!Number.isFinite(u) || u <= 0 || u >= 1) return 0;
  return 6 * u * (1 - u);
}

/** 纯绕 Z 轴偏航四元数（WPILib / AdvantageScope Z-up 约定） */
export function quatFromYawZ(yawRad: number): { qx: number; qy: number; qz: number; qw: number } {
  const half = yawRad * 0.5;
  return { qx: 0, qy: 0, qz: Math.sin(half), qw: Math.cos(half) };
}

/** 纯绕 Y 轴俯仰四元数（WPILib / AdvantageScope Z-up 约定） */
export function quatFromPitchY(pitchRad: number): { qx: number; qy: number; qz: number; qw: number } {
  const half = pitchRad * 0.5;
  return { qx: 0, qy: Math.sin(half), qz: 0, qw: Math.cos(half) };
}

/** 先绕 Z 轴偏航再绕局部 Y 轴俯仰的复合四元数：qZ(yaw) ⊗ qY(pitch)（精确单位四元数） */
export function quatFromYawZPitchY(
  yawRad: number,
  pitchRad: number,
): { qx: number; qy: number; qz: number; qw: number } {
  const sz = Math.sin(yawRad * 0.5);
  const cz = Math.cos(yawRad * 0.5);
  const sy = Math.sin(pitchRad * 0.5);
  const cy = Math.cos(pitchRad * 0.5);
  return {
    qx: -sz * sy,
    qy: cz * sy,
    qz: sz * cy,
    qw: cz * cy,
  };
}

/** 构造机器人完整 5 节点 AS/WPILib componentPoses（base / turret / shooter / intake / arm） */
export function buildMechComponentPoses(state: {
  turretYawRad: number;
  shooterPitchRad: number;
  intakeDeployRad: number;
  armAngleRad: number;
}): MechComponentPose[] {
  const yaw = clamp(state.turretYawRad, -Math.PI, Math.PI);
  const pitch = clamp(state.shooterPitchRad, -0.2, 1.35);
  const intakeDeploy = clamp(state.intakeDeployRad, 0, 1.1);
  const armAngle = clamp(state.armAngleRad, -0.3, 1.55);

  const turretQ = quatFromYawZ(yaw);
  const shooterQ = quatFromYawZPitchY(yaw, -pitch);
  const intakeQ = quatFromPitchY(intakeDeploy);
  const armQ = quatFromPitchY(-armAngle);

  const deployFrac = intakeDeploy / 0.85;
  const turretBaseX = 0.15;
  const turretBaseZ = 0.35;
  const shooterOffsetR = 0.12;

  return [
    { name: 'base', xM: 0, yM: 0, zM: 0, qx: 0, qy: 0, qz: 0, qw: 1 },
    {
      name: 'turret',
      xM: turretBaseX,
      yM: 0,
      zM: turretBaseZ,
      qx: turretQ.qx,
      qy: turretQ.qy,
      qz: turretQ.qz,
      qw: turretQ.qw,
    },
    {
      name: 'shooter',
      xM: Number((turretBaseX + shooterOffsetR * Math.cos(yaw)).toFixed(5)),
      yM: Number((shooterOffsetR * Math.sin(yaw)).toFixed(5)),
      zM: 0.48,
      qx: shooterQ.qx,
      qy: shooterQ.qy,
      qz: shooterQ.qz,
      qw: shooterQ.qw,
    },
    {
      name: 'intake',
      xM: Number((0.38 + 0.08 * deployFrac).toFixed(5)),
      yM: 0,
      zM: Number((0.16 - 0.04 * deployFrac).toFixed(5)),
      qx: intakeQ.qx,
      qy: intakeQ.qy,
      qz: intakeQ.qz,
      qw: intakeQ.qw,
    },
    {
      name: 'arm',
      xM: -0.12,
      yM: 0,
      zM: 0.3,
      qx: armQ.qx,
      qy: armQ.qy,
      qz: armQ.qz,
      qw: armQ.qw,
    },
  ];
}

/** 从 RobotShowPath 航点事件自动提取机构卡点序列（兼容 §9.2 turret 与 pause 事件） */
export function extractMechCuesFromShowPath(path: RobotShowPath): MechCueEvent[] {
  const cues: MechCueEvent[] = [];
  for (let idx = 0; idx < path.waypoints.length; idx++) {
    const wp = path.waypoints[idx]!;
    if (!wp.event) continue;
    if (wp.event.kind === 'turret') {
      const ang = clamp(wp.event.angleRad, -Math.PI, Math.PI);
      cues.push({
        id: `wp-turret-${path.robot}-${idx}`,
        tShowUs: Math.max(0, Math.round(wp.tShowUs)),
        transitionUs: 700_000,
        kind: 'turret',
        robots: [path.robot],
        turretYawRad: ang,
        shooterPitchRad: Number((0.26 + 0.16 * Math.abs(ang)).toFixed(4)),
        shooterRpm: Math.abs(ang) > 0.2 ? 2200 : 1200,
        armAngleRad: Number((0.28 + 0.35 * Math.abs(ang)).toFixed(4)),
        label: `航点炮塔 ${(ang * (180 / Math.PI)).toFixed(0)}°`,
      });
    } else if (wp.event.kind === 'pause') {
      const durUs = Math.max(300_000, Math.round(wp.event.durationS * 1_000_000));
      cues.push({
        id: `wp-pause-${path.robot}-${idx}`,
        tShowUs: Math.max(0, Math.round(wp.tShowUs)),
        transitionUs: 450_000,
        holdUs: durUs,
        kind: 'salute',
        robots: [path.robot],
        shooterPitchRad: 0.52,
        shooterRpm: 1600,
        armAngleRad: 0.92,
        label: `定格停顿 ${wp.event.durationS.toFixed(1)}s`,
      });
    }
  }
  return cues.sort((a, b) => a.tShowUs - b.tShowUs);
}

/** 生成默认示范演出机构卡点序列（用于一键托管模拟 `showcase-cues` 场景） */
export function buildShowcaseMechCues(teams: readonly RobotId[]): MechCueEvent[] {
  const cues: MechCueEvent[] = [];
  for (let i = 0; i < teams.length; i++) {
    const team = teams[i]!;
    const sideSign = i < teams.length / 2 ? 1 : -1;
    const spread = 0.22 + 0.16 * (i % 3);
    cues.push(
      {
        id: `showcase-salute-${team}`,
        tShowUs: 500_000,
        transitionUs: 650_000,
        kind: 'salute',
        robots: [team],
        turretYawRad: Number((sideSign * spread).toFixed(4)),
        shooterPitchRad: 0.56,
        shooterRpm: 2000,
        intakeDeployRad: 0,
        intakeActive: false,
        armAngleRad: 1.0,
        label: '开场致敬',
      },
      {
        id: `showcase-sweep-${team}`,
        tShowUs: 3_000_000,
        transitionUs: 800_000,
        kind: 'turret',
        robots: [team],
        turretYawRad: Number((-sideSign * 0.65).toFixed(4)),
        shooterPitchRad: 0.35,
        shooterRpm: 2800,
        armAngleRad: 0.45,
        label: '对称炮塔扫场',
      },
      {
        id: `showcase-intake-${team}`,
        tShowUs: 6_000_000,
        transitionUs: 500_000,
        kind: 'intake',
        robots: [team],
        intakeDeployRad: 0.78,
        intakeActive: true,
        shooterRpm: 0,
        armAngleRad: 0.15,
        label: '中段吸球演示',
      },
      {
        id: `showcase-finale-${team}`,
        tShowUs: 9_000_000,
        transitionUs: 700_000,
        kind: 'salute',
        robots: [team],
        turretYawRad: 0,
        shooterPitchRad: 0.68,
        shooterRpm: 3400,
        intakeDeployRad: 0,
        intakeActive: false,
        armAngleRad: 1.18,
        label: '终场高举谢幕',
      },
    );
  }
  return cues.sort((a, b) => a.tShowUs - b.tShowUs);
}

/** 校验并清洗外部 JSON 传入的 MechCueEvent（外部输入不可信原则） */
export function sanitizeMechCueEvent(raw: unknown, fallbackId = 'cue-custom'): MechCueEvent | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const kind = r.kind;
  if (
    kind !== 'turret' &&
    kind !== 'shooter' &&
    kind !== 'intake' &&
    kind !== 'arm' &&
    kind !== 'salute' &&
    kind !== 'hold_safe'
  ) {
    return null;
  }
  const tShowUs = typeof r.tShowUs === 'number' && Number.isFinite(r.tShowUs) ? Math.max(0, Math.round(r.tShowUs)) : 0;
  const out: MechCueEvent = {
    id: typeof r.id === 'string' && r.id.trim().length > 0 ? r.id.trim().slice(0, 64) : fallbackId,
    tShowUs,
    kind,
  };
  if (typeof r.transitionUs === 'number' && Number.isFinite(r.transitionUs)) {
    out.transitionUs = clamp(Math.round(r.transitionUs), 50_000, 10_000_000);
  }
  if (typeof r.holdUs === 'number' && Number.isFinite(r.holdUs)) {
    out.holdUs = clamp(Math.round(r.holdUs), 0, 60_000_000);
  }
  if (Array.isArray(r.robots)) {
    const validRobots = r.robots.filter((v): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0);
    if (validRobots.length > 0) out.robots = validRobots;
  }
  if (typeof r.turretYawRad === 'number' && Number.isFinite(r.turretYawRad)) {
    out.turretYawRad = clamp(r.turretYawRad, -Math.PI, Math.PI);
  }
  if (typeof r.shooterPitchRad === 'number' && Number.isFinite(r.shooterPitchRad)) {
    out.shooterPitchRad = clamp(r.shooterPitchRad, 0, 1.25);
  }
  if (typeof r.shooterRpm === 'number' && Number.isFinite(r.shooterRpm)) {
    out.shooterRpm = clamp(r.shooterRpm, 0, 6000);
  }
  if (typeof r.intakeDeployRad === 'number' && Number.isFinite(r.intakeDeployRad)) {
    out.intakeDeployRad = clamp(r.intakeDeployRad, 0, 0.95);
  }
  if (typeof r.intakeActive === 'boolean') {
    out.intakeActive = r.intakeActive;
  }
  if (typeof r.armAngleRad === 'number' && Number.isFinite(r.armAngleRad)) {
    out.armAngleRad = clamp(r.armAngleRad, -0.2, 1.45);
  }
  if (typeof r.label === 'string' && r.label.trim().length > 0) {
    out.label = r.label.trim().slice(0, 80);
  }
  return out;
}

interface PreviewTransition {
  cueId: string;
  startedAtMs: number;
  durationMs: number;
  from: MechPoseTargets;
  to: MechPoseTargets;
}

function mergeTargets(base: MechPoseTargets, cue: Partial<MechPoseTargets>): MechPoseTargets {
  return {
    turretYawRad: cue.turretYawRad !== undefined ? clamp(cue.turretYawRad, -Math.PI, Math.PI) : base.turretYawRad,
    shooterPitchRad:
      cue.shooterPitchRad !== undefined ? clamp(cue.shooterPitchRad, 0, 1.25) : base.shooterPitchRad,
    shooterRpm: cue.shooterRpm !== undefined ? clamp(cue.shooterRpm, 0, 6000) : base.shooterRpm,
    intakeDeployRad:
      cue.intakeDeployRad !== undefined ? clamp(cue.intakeDeployRad, 0, 0.95) : base.intakeDeployRad,
    intakeActive: cue.intakeActive !== undefined ? cue.intakeActive : base.intakeActive,
    armAngleRad: cue.armAngleRad !== undefined ? clamp(cue.armAngleRad, -0.2, 1.45) : base.armAngleRad,
  };
}

/**
 * 单台模拟机器人的机构卡点状态机与姿态/遥测生成器。
 */
export class MechCueEngine {
  private readonly team: RobotId;
  private pathCues: MechCueEvent[] = [];
  private explicitCues: MechCueEvent[] = [];
  private preview: PreviewTransition | null = null;
  private current: MechPoseTargets = { ...REST_TARGETS };
  private lastSnapshot: MechTelemetrySnapshot;

  constructor(team: RobotId, initialCues?: readonly MechCueEvent[]) {
    this.team = team;
    if (initialCues && initialCues.length > 0) {
      this.setExplicitCues(initialCues);
    }
    this.lastSnapshot = {
      turretYawRad: this.current.turretYawRad,
      turretSpeedTarget: 0,
      turretSpeedActual: 0,
      turretVoltage: 0,
      shooterPitchRad: this.current.shooterPitchRad,
      shooterRpm: 0,
      intakeDeployRad: this.current.intakeDeployRad,
      intakeActive: false,
      intakeCurrentA: 0,
      armAngleRad: this.current.armAngleRad,
      activeCueId: null,
      estopFrozen: false,
      componentPoses: buildMechComponentPoses(this.current),
    };
  }

  /** 设置由路径航点提取的机构事件 */
  setPathCues(cues: readonly MechCueEvent[]): void {
    this.pathCues = cues
      .filter((c) => !c.robots || c.robots.includes(this.team))
      .map((c) => ({ ...c }))
      .sort((a, b) => a.tShowUs - b.tShowUs);
  }

  /** 设置显式卡点事件列表（音频/视频/编排卡点） */
  setExplicitCues(cues: readonly MechCueEvent[]): void {
    this.explicitCues = cues
      .filter((c) => !c.robots || c.robots.includes(this.team))
      .map((c) => ({ ...c }))
      .sort((a, b) => a.tShowUs - b.tShowUs);
  }

  clearPreview(): void {
    this.preview = null;
  }

  /**
   * 触发单次机构卡点预览（按平滑过渡插值至目标姿态）。
   * 急停拦截由调用方（FakeRobot / ManagedSimFleet）与 evaluate() 双重兜底。
   */
  triggerPreview(cue: MechCueEvent, nowMs: number): void {
    const durationMs = Math.max(80, Math.round((cue.transitionUs ?? DEFAULT_TRANSITION_US) / 1000));
    const nextTargets = mergeTargets(this.current, {
      ...(cue.turretYawRad !== undefined ? { turretYawRad: cue.turretYawRad } : {}),
      ...(cue.shooterPitchRad !== undefined ? { shooterPitchRad: cue.shooterPitchRad } : {}),
      ...(cue.shooterRpm !== undefined ? { shooterRpm: cue.shooterRpm } : {}),
      ...(cue.intakeDeployRad !== undefined ? { intakeDeployRad: cue.intakeDeployRad } : {}),
      ...(cue.intakeActive !== undefined ? { intakeActive: cue.intakeActive } : {}),
      ...(cue.armAngleRad !== undefined ? { armAngleRad: cue.armAngleRad } : {}),
    });
    this.preview = {
      cueId: cue.id,
      startedAtMs: nowMs,
      durationMs,
      from: { ...this.current },
      to: nextTargets,
    };
  }

  getSnapshot(): MechTelemetrySnapshot {
    return {
      ...this.lastSnapshot,
      componentPoses: this.lastSnapshot.componentPoses.map((p) => ({ ...p })),
    };
  }

  /**
   * 确定性计算当前时刻的机构姿态与遥测。
   * 优先级：1) 急停 fail-closed 冻结 → 2) 临时卡点预览 → 3) 演出时间轴卡点/路径事件 → 4) 兼容空闲正弦扫描。
   * 吸球机构在 §10.26 `intaking`/`intake_stalled` 阶段始终联动展开并反馈电流。
   */
  evaluate(params: {
    tShowUs: number;
    nowS: number;
    nowMs: number;
    estopped: boolean;
    /** 急停清除后的防自动复活保持态（fail-closed：同样冻结姿态并归零输出） */
    holdFrozen?: boolean;
    enabled: boolean;
    showActive: boolean;
    taskPhase: RobotTaskState['phase'];
  }): MechTelemetrySnapshot {
    // ---- 1. 急停或急停后保持锁 fail-closed：立即冻结姿态并归零全部速度/电压/电流输出 ----
    if (params.estopped || params.holdFrozen) {
      this.preview = null;
      const frozen: MechTelemetrySnapshot = {
        turretYawRad: this.current.turretYawRad,
        turretSpeedTarget: 0,
        turretSpeedActual: 0,
        turretVoltage: 0,
        shooterPitchRad: this.current.shooterPitchRad,
        shooterRpm: 0,
        intakeDeployRad: this.current.intakeDeployRad,
        intakeActive: false,
        intakeCurrentA: 0,
        armAngleRad: this.current.armAngleRad,
        activeCueId: null,
        estopFrozen: true,
        componentPoses: buildMechComponentPoses(this.current),
      };
      this.lastSnapshot = frozen;
      return frozen;
    }

    let next: MechPoseTargets = { ...this.current };
    let turretSpeedTarget = 0;
    let activeCueId: string | null = null;
    let usedCueDriven = false;

    // ---- 2. 临时卡点预览优先（托管模拟一键预览卡点动画） ----
    if (this.preview) {
      usedCueDriven = true;
      activeCueId = this.preview.cueId;
      const elapsedMs = Math.max(0, params.nowMs - this.preview.startedAtMs);
      const u = clamp(elapsedMs / this.preview.durationMs, 0, 1);
      const s = smoothstep(u);
      const dsDt = smoothstepDerivative(u) / (this.preview.durationMs / 1000);
      const from = this.preview.from;
      const to = this.preview.to;
      next = {
        turretYawRad: from.turretYawRad + (to.turretYawRad - from.turretYawRad) * s,
        shooterPitchRad: from.shooterPitchRad + (to.shooterPitchRad - from.shooterPitchRad) * s,
        shooterRpm: from.shooterRpm + (to.shooterRpm - from.shooterRpm) * s,
        intakeDeployRad: from.intakeDeployRad + (to.intakeDeployRad - from.intakeDeployRad) * s,
        intakeActive: to.intakeActive,
        armAngleRad: from.armAngleRad + (to.armAngleRad - from.armAngleRad) * s,
      };
      turretSpeedTarget = (to.turretYawRad - from.turretYawRad) * dsDt;
    } else {
      // ---- 3. 演出卡点时间轴（显式卡点 + 路径航点事件） ----
      const timeline = this.mergedTimelineCues();
      if (timeline.length > 0 && (params.showActive || params.tShowUs > 0)) {
        usedCueDriven = true;
        const evalRes = evaluateTimelineCues(timeline, params.tShowUs);
        next = evalRes.targets;
        turretSpeedTarget = evalRes.turretSpeedTarget;
        activeCueId = evalRes.activeCueId;
      }
    }

    // ---- 4. 兼容既有空闲正弦扫描（无卡点/未开演时，保证 mech-smoke 等既有冒烟实时刷新） ----
    if (!usedCueDriven) {
      const idx = Math.max(0, (this.team % 100) - 1);
      const w = 0.5 + 0.07 * idx;
      const omega = 2 * Math.PI * w;
      const yaw = 0.6 * Math.sin(omega * params.nowS);
      turretSpeedTarget = 0.6 * omega * Math.cos(omega * params.nowS);
      next = {
        turretYawRad: yaw,
        shooterPitchRad: 0.22 + 0.1 * Math.sin(omega * 0.5 * params.nowS),
        shooterRpm: params.enabled ? 1200 + 300 * Math.sin(omega * 0.5 * params.nowS) : 0,
        intakeDeployRad: 0,
        intakeActive: false,
        armAngleRad: 0.18 + 0.12 * Math.sin(omega * 0.4 * params.nowS),
      };
    }

    // ---- 5. §10.26 吸球任务状态确定性联动（覆盖吸球展开角与堵转电流） ----
    let intakeCurrentA = next.intakeActive ? 12.5 : 0;
    if (params.taskPhase === 'intaking') {
      next.intakeDeployRad = 0.78;
      next.intakeActive = true;
      intakeCurrentA = 14.5;
    } else if (params.taskPhase === 'intake_stalled') {
      next.intakeDeployRad = 0.78;
      next.intakeActive = true;
      intakeCurrentA = 26.0;
    } else if (params.taskPhase === 'cancelling_intake' || params.taskPhase === 'switched_task') {
      next.intakeDeployRad = 0;
      next.intakeActive = false;
      intakeCurrentA = 0;
    }

    this.current = next;

    // ---- 6. 物理确定性遥测派生（速度追踪误差 + 合理电枢电压模型） ----
    let turretSpeedActual: number;
    let turretVoltage: number;
    if (!usedCueDriven) {
      const idx = Math.max(0, (this.team % 100) - 1);
      const w = 0.5 + 0.07 * idx;
      turretSpeedActual = turretSpeedTarget + 0.04 * Math.sin(2 * Math.PI * 8.3 * params.nowS);
      turretVoltage = 6.5 + 2.5 * Math.sin(2 * Math.PI * w * params.nowS + 0.8);
    } else {
      const ripple = Math.abs(turretSpeedTarget) > 1e-4 ? 0.03 * Math.sin(2 * Math.PI * 6.0 * params.nowS) : 0;
      turretSpeedActual = turretSpeedTarget * 0.96 + ripple;
      const kV = 3.2;
      const kS = Math.abs(turretSpeedTarget) > 1e-3 ? 0.65 * Math.sign(turretSpeedTarget) : 0;
      const holdBias = Math.abs(next.turretYawRad) > 1e-3 ? 0.35 * Math.sign(next.turretYawRad) : 0;
      turretVoltage = clamp(kV * turretSpeedTarget + kS + holdBias, -12, 12);
    }

    const snap: MechTelemetrySnapshot = {
      turretYawRad: Number(next.turretYawRad.toFixed(5)),
      turretSpeedTarget: Number(turretSpeedTarget.toFixed(4)),
      turretSpeedActual: Number(turretSpeedActual.toFixed(4)),
      turretVoltage: Number(turretVoltage.toFixed(3)),
      shooterPitchRad: Number(next.shooterPitchRad.toFixed(5)),
      shooterRpm: Number(next.shooterRpm.toFixed(1)),
      intakeDeployRad: Number(next.intakeDeployRad.toFixed(5)),
      intakeActive: next.intakeActive,
      intakeCurrentA: Number(intakeCurrentA.toFixed(2)),
      armAngleRad: Number(next.armAngleRad.toFixed(5)),
      activeCueId,
      estopFrozen: false,
      componentPoses: buildMechComponentPoses(next),
    };
    this.lastSnapshot = snap;
    return snap;
  }

  private mergedTimelineCues(): MechCueEvent[] {
    if (this.pathCues.length === 0) return this.explicitCues;
    if (this.explicitCues.length === 0) return this.pathCues;
    return [...this.pathCues, ...this.explicitCues].sort((a, b) => a.tShowUs - b.tShowUs);
  }
}

function evaluateTimelineCues(
  sortedCues: readonly MechCueEvent[],
  tShowUs: number,
): { targets: MechPoseTargets; turretSpeedTarget: number; activeCueId: string | null } {
  let prevTargets: MechPoseTargets = { ...REST_TARGETS };
  let activeCueId: string | null = null;

  for (let i = 0; i < sortedCues.length; i++) {
    const cue = sortedCues[i]!;
    const targetAfterCue = mergeTargets(prevTargets, cue);
    const transUs = Math.max(50_000, cue.transitionUs ?? DEFAULT_TRANSITION_US);

    if (tShowUs < cue.tShowUs) {
      return { targets: prevTargets, turretSpeedTarget: 0, activeCueId };
    }

    const endTransUs = cue.tShowUs + transUs;
    if (tShowUs < endTransUs) {
      const u = (tShowUs - cue.tShowUs) / transUs;
      const s = smoothstep(u);
      const dsDt = smoothstepDerivative(u) / (transUs / 1e6);
      const blended: MechPoseTargets = {
        turretYawRad: prevTargets.turretYawRad + (targetAfterCue.turretYawRad - prevTargets.turretYawRad) * s,
        shooterPitchRad:
          prevTargets.shooterPitchRad + (targetAfterCue.shooterPitchRad - prevTargets.shooterPitchRad) * s,
        shooterRpm: prevTargets.shooterRpm + (targetAfterCue.shooterRpm - prevTargets.shooterRpm) * s,
        intakeDeployRad:
          prevTargets.intakeDeployRad + (targetAfterCue.intakeDeployRad - prevTargets.intakeDeployRad) * s,
        intakeActive: targetAfterCue.intakeActive,
        armAngleRad: prevTargets.armAngleRad + (targetAfterCue.armAngleRad - prevTargets.armAngleRad) * s,
      };
      const turretSpeedTarget = (targetAfterCue.turretYawRad - prevTargets.turretYawRad) * dsDt;
      return { targets: blended, turretSpeedTarget, activeCueId: cue.id };
    }

    prevTargets = targetAfterCue;
    activeCueId = cue.id;
  }

  return { targets: prevTargets, turretSpeedTarget: 0, activeCueId };
}
