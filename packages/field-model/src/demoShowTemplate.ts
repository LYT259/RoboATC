/**
 * demoShowTemplate —— Stage 5 首版 2.5 分钟（150 秒）6 机（9001–9006）示范演出工程模板与离线节拍音轨生成器。
 *
 * 四幕完整编排（坐标系：+x 向右、+y 向观众、原点舞台中心、米/弧度）：
 *  1. 0–24s  一幕 · 进退场入位：后台进退场前沿纵翼启程 → 对称楔形推进 → 开场 V 字定格炮塔致敬；
 *  2. 24–72s 二幕 · 对称队形开场：反 V 双翼展开 → 高速对称谐波穿梭（表演区 ~0.86 m/s）→ 观众前沿预位降速；
 *  3. 72–114s 三幕 · 互动区低速致意：严格低速（≤ 0.25 m/s，远低于 0.8 m/s 互动区限速）驶入观众互动区、双波次致意与炮塔挥手、低速退场；
 *  4. 114–150s 四幕 · 终场汇合返场：主表演区终场皇冠汇合定格谢幕 → 同步返场归位至 0s 初始待命位。
 *
 * 安全与确定性不变量：
 *  - 严格遵守 Node ≥23.6 strip-only TS 语法与 `.ts` 相对导入；
 *  - 零随机性（完全确定性几何与波形合成）；
 *  - 默认启用构建期多机保险杠安全裕度 OBB-SAT 干涉与四区速度复核（0 物理碰撞、0 裕度侵入、0 安全区入侵、0 互动区超速）；
 *  - 离线示范 WAV 节拍音轨纯内存合成，绝不访问音频设备或播放声音。
 */
import type { StageZoneConfig } from '@roboatc/show-protocol';
import {
  DEFAULT_FOOTPRINT,
  DEFAULT_STAGE,
  type FieldMap,
  type RobotFootprint,
  type RobotShowPath,
  type Show,
  type StageConfig,
  type Waypoint,
  type WaypointEvent,
} from './index.ts';
import {
  createDefaultStageZones,
  evaluateShowInZones,
  type ShowZoneEvaluation,
} from './stageZones.ts';
import {
  generatePerimeterPaths,
  type PerimeterGenerationResult,
} from './perimeter.ts';
import {
  validateFourElements,
  type AudioCue,
  type AudioTrack,
  type ShowFileElements,
  type VideoTrack,
} from './showFile.ts';
import {
  VIDEO_DEFAULT_FPS,
  type VideoCue,
} from './videoTrack.ts';
import {
  DEFAULT_BUMPER_MARGIN_M,
  buildInterferenceInputsFromShow,
  checkMultiRobotInterference,
  type MultiRobotInterferenceReport,
} from './externalImport.ts';

export const SHOWCASE_SHOW_ID = 'showcase-6bot-150s' as const;
export const SHOWCASE_SHOW_NAME = 'Stage 5 示范演出 · 六机协奏（2.5 分钟）' as const;
export const SHOWCASE_DEFAULT_TEAMS = [9001, 9002, 9003, 9004, 9005, 9006] as const;
export const SHOWCASE_DURATION_S = 150 as const;
export const SHOWCASE_DURATION_US = SHOWCASE_DURATION_S * 1_000_000;
export const SHOWCASE_AUDIO_FILENAME = 'showcase-6bot-150s-clicktrack.wav' as const;
export const SHOWCASE_VIDEO_FILENAME = 'showcase-6bot-150s-stage-led.mp4' as const;

export interface ShowcaseSegmentSpec {
  readonly index: number;
  readonly id: string;
  readonly label: string;
  readonly startS: number;
  readonly endS: number;
  readonly zoneHint: 'staging' | 'performance' | 'interaction' | 'finale';
  readonly description: string;
}

/** 2.5 分钟示范演出的 4 段标准编排元数据 */
export const SHOWCASE_SEGMENTS: readonly ShowcaseSegmentSpec[] = [
  {
    index: 0,
    id: 'act-1-entry',
    label: '一幕 · 进退场入位',
    startS: 0,
    endS: 24,
    zoneHint: 'staging',
    description: '六机自后台进退场前沿对称入位，展开开场 V 字阵型并完成炮塔致敬',
  },
  {
    index: 1,
    id: 'act-2-opening',
    label: '二幕 · 对称队形开场',
    startS: 24,
    endS: 72,
    zoneHint: 'performance',
    description: '主表演区双翼展开、高速镜像谐波穿梭、对称菱形绽放与观众前沿预位降速',
  },
  {
    index: 2,
    id: 'act-3-interaction',
    label: '三幕 · 互动区低速致意',
    startS: 72,
    endS: 114,
    zoneHint: 'interaction',
    description: '全队低速安全驶入观众互动区，分波次前探与炮塔挥手致意后平滑退回表演区',
  },
  {
    index: 3,
    id: 'act-4-finale',
    label: '四幕 · 终场汇合返场',
    startS: 114,
    endS: 150,
    zoneHint: 'finale',
    description: '主表演区皇冠队形汇合定格谢幕，随后同步返场回归初始待命位',
  },
] as const;

export interface ShowcaseTemplateOptions {
  /** 工程 ID（默认 showcase-6bot-150s） */
  showId?: string;
  /** 展示名称（默认 Stage 5 示范演出 · 六机协奏（2.5 分钟）） */
  showName?: string;
  /** 参演队号列表（1~6 台唯一正整数，默认 [9001..9006]） */
  teams?: readonly number[];
  /** 舞台物理尺寸（默认 DEFAULT_STAGE 12×8m） */
  stage?: StageConfig;
  /** 可选自定义舞台四区配置（缺省按 stage 自动构建标准四区） */
  stageZones?: StageZoneConfig;
  /** 机器人含保险杠外廓（默认 DEFAULT_FOOTPRINT 0.9×0.8m） */
  footprint?: RobotFootprint;
  /** 保险杠安全裕度（米，默认 DEFAULT_BUMPER_MARGIN_M = 0.15m） */
  marginM?: number;
  /** 音频文件引用槽位（默认 showcase-6bot-150s-clicktrack.wav，可设 null） */
  audioRef?: string | null;
  /** 视频文件引用槽位（默认 showcase-6bot-150s-stage-led.mp4，可设 null） */
  videoRef?: string | null;
  /** 视频参考帧率（默认 30） */
  videoFps?: number;
  /** 是否在构建期执行全时间轴多机 OBB 干涉与四区安全复核（默认 true） */
  verifyInterference?: boolean;
}

/** 序列化工程包（兼容 parseCompatibleShowFile 的 roboatc-show-bundle v2） */
export interface ShowcaseShowBundle {
  type: 'roboatc-show-bundle';
  v: 2;
  name: string;
  show: Show;
  field: FieldMap;
  audio: AudioTrack;
  video: VideoTrack;
  perimeterPaths: RobotShowPath[];
  stageZones: StageZoneConfig;
  metadata: {
    templateId: typeof SHOWCASE_SHOW_ID;
    durationS: number;
    robotCount: number;
    segments: readonly ShowcaseSegmentSpec[];
  };
}

export interface ShowcaseShowTemplate {
  showId: string;
  showName: string;
  teams: number[];
  stage: StageConfig;
  footprint: RobotFootprint;
  field: FieldMap;
  stageZones: StageZoneConfig;
  segments: readonly ShowcaseSegmentSpec[];
  elements: ShowFileElements;
  bundle: ShowcaseShowBundle;
  perimeterGeneration: PerimeterGenerationResult;
  interference: MultiRobotInterferenceReport | null;
  zoneEvaluation: ShowZoneEvaluation | null;
}

interface KeyframePose6 {
  readonly tS: number;
  /** 6 个对称槽位（左翼 0/1/2，右翼 3/4/5）在基准 12×8m 舞台上的世界 X 坐标（米） */
  readonly xs: readonly [number, number, number, number, number, number];
  /** 6 个对称槽位在基准 12×8m 舞台上的世界 Y 坐标（米） */
  readonly ys: readonly [number, number, number, number, number, number];
  /** 可选覆盖朝向（弧度；缺省取行进方向） */
  readonly headingOverrideRad?: number;
  /** 可选按槽位附加的航点事件（炮塔/停顿） */
  readonly events?: Readonly<Partial<Record<0 | 1 | 2 | 3 | 4 | 5, WaypointEvent>>>;
}

const AUDIENCE_HEADING = Math.PI / 2;

/**
 * 12×8m 标准四区舞台上的 6 机对称编排关键帧表（0s → 150s）。
 * 几何不变量：
 *  - 任意关键帧满足 x[i+1] - x[i] >= 1.54m（线性插值凸性保证任意 t ∈ [0,150] 中心距 ≥ 1.54m，
 *    扣除双车外接圆直径 1.204m 后实际净距 ≥ 0.336m，超过 0.15m 保险杠裕度 2 倍以上）；
 *  - 全程 |x| ≤ 4.10m、y ≤ 2.25m、|x| ≤ 2.85 时 y ≥ -1.80m、|x| ≥ 2.95 时 y ≥ -2.10m，
 *    在任意旋转航向角下均满足距安全区 ≥ 0.34m 且与后台进退场区零重叠；
 *  - 二幕表演区峰值速度约 0.86 m/s（y ≤ 0.88m，不触碰互动区），三幕进入互动区全程 ≤ 0.15 m/s（远低于 0.8 m/s 限速）。
 */
const SHOWCASE_KEYFRAMES_6: readonly KeyframePose6[] = [
  // ---- 一幕：进退场入位（0–24s） ----
  {
    tS: 0,
    xs: [-4.0, -2.38, -0.8, 0.8, 2.38, 4.0],
    ys: [-2.1, -1.8, -1.8, -1.8, -1.8, -2.1],
    headingOverrideRad: AUDIENCE_HEADING,
  },
  {
    tS: 12,
    xs: [-4.05, -2.4, -0.8, 0.8, 2.4, 4.05],
    ys: [-1.4, -0.8, -0.2, -0.2, -0.8, -1.4],
  },
  {
    tS: 22,
    xs: [-4.05, -2.42, -0.82, 0.82, 2.42, 4.05],
    ys: [-1.1, -0.3, 0.45, 0.45, -0.3, -1.1],
    headingOverrideRad: AUDIENCE_HEADING,
    events: {
      0: { kind: 'turret', angleRad: 0.45 },
      1: { kind: 'turret', angleRad: 0.25 },
      2: { kind: 'turret', angleRad: 0.0 },
      3: { kind: 'turret', angleRad: 0.0 },
      4: { kind: 'turret', angleRad: -0.25 },
      5: { kind: 'turret', angleRad: -0.45 },
    },
  },
  {
    tS: 24,
    xs: [-4.05, -2.42, -0.82, 0.82, 2.42, 4.05],
    ys: [-1.1, -0.3, 0.45, 0.45, -0.3, -1.1],
    headingOverrideRad: AUDIENCE_HEADING,
    events: {
      2: { kind: 'pause', durationS: 1.5 },
      3: { kind: 'pause', durationS: 1.5 },
    },
  },

  // ---- 二幕：对称队形开场（24–72s，表演区 y ≤ 0.88m） ----
  {
    tS: 32,
    xs: [-4.1, -2.46, -0.82, 0.82, 2.46, 4.1],
    ys: [0.85, -0.1, -1.35, -1.35, -0.1, 0.85],
    events: {
      0: { kind: 'turret', angleRad: -0.55 },
      1: { kind: 'turret', angleRad: -0.25 },
      2: { kind: 'turret', angleRad: 0.35 },
      3: { kind: 'turret', angleRad: -0.35 },
      4: { kind: 'turret', angleRad: 0.25 },
      5: { kind: 'turret', angleRad: 0.55 },
    },
  },
  {
    tS: 40,
    xs: [-4.1, -2.54, -0.98, 0.58, 2.14, 3.7],
    ys: [-1.45, 0.85, -1.65, 0.85, -1.45, 0.85],
  },
  {
    // 表演区高能对称反转：3 秒内纵向穿梭 2.50m + 横向 0.40m ≈ 0.85 m/s（验证表演区高速通行）
    tS: 43,
    xs: [-3.7, -2.14, -0.58, 0.98, 2.54, 4.1],
    ys: [0.85, -1.45, 0.85, -1.65, 0.85, -1.45],
  },
  {
    tS: 46,
    xs: [-4.05, -2.45, -0.85, 0.85, 2.45, 4.05],
    ys: [-0.85, 0.4, -0.6, -0.6, 0.4, -0.85],
    events: {
      0: { kind: 'turret', angleRad: 0.6 },
      2: { kind: 'turret', angleRad: 0.0 },
      3: { kind: 'turret', angleRad: 0.0 },
      5: { kind: 'turret', angleRad: -0.6 },
    },
  },
  {
    tS: 54,
    xs: [-4.05, -2.42, -0.8, 0.8, 2.42, 4.05],
    ys: [0.75, -0.65, 0.85, 0.85, -0.65, 0.75],
    events: {
      0: { kind: 'turret', angleRad: 0.0 },
      1: { kind: 'turret', angleRad: 0.0 },
      2: { kind: 'turret', angleRad: 0.0 },
      3: { kind: 'turret', angleRad: 0.0 },
      4: { kind: 'turret', angleRad: 0.0 },
      5: { kind: 'turret', angleRad: 0.0 },
    },
  },
  {
    tS: 62,
    xs: [-4.0, -2.4, -0.8, 0.8, 2.4, 4.0],
    ys: [-0.4, 0.25, 0.7, 0.7, 0.25, -0.4],
  },
  {
    tS: 68,
    xs: [-4.0, -2.4, -0.8, 0.8, 2.4, 4.0],
    ys: [0.82, 0.86, 0.88, 0.88, 0.86, 0.82],
    headingOverrideRad: AUDIENCE_HEADING,
    events: {
      0: { kind: 'pause', durationS: 2.0 },
      5: { kind: 'pause', durationS: 2.0 },
    },
  },
  {
    tS: 72,
    xs: [-4.0, -2.4, -0.8, 0.8, 2.4, 4.0],
    ys: [0.82, 0.86, 0.88, 0.88, 0.86, 0.82],
    headingOverrideRad: AUDIENCE_HEADING,
  },

  // ---- 三幕：互动区低速致意（72–114s，全程速度 ≤ 0.15 m/s ≪ 0.8 m/s 限速） ----
  {
    tS: 84,
    xs: [-4.0, -2.4, -0.8, 0.8, 2.4, 4.0],
    ys: [2.22, 1.78, 2.25, 2.25, 1.78, 2.22],
    headingOverrideRad: AUDIENCE_HEADING,
    events: {
      0: { kind: 'turret', angleRad: 0.55 },
      1: { kind: 'turret', angleRad: 0.35 },
      2: { kind: 'pause', durationS: 2.0 },
      3: { kind: 'pause', durationS: 2.0 },
      4: { kind: 'turret', angleRad: -0.35 },
      5: { kind: 'turret', angleRad: -0.55 },
    },
  },
  {
    tS: 90,
    xs: [-4.1, -2.52, -0.92, 0.68, 2.28, 3.88],
    ys: [2.22, 1.82, 2.25, 2.25, 1.82, 2.22],
    headingOverrideRad: AUDIENCE_HEADING,
    events: {
      0: { kind: 'turret', angleRad: -0.45 },
      2: { kind: 'turret', angleRad: 0.45 },
      3: { kind: 'turret', angleRad: -0.45 },
      5: { kind: 'turret', angleRad: 0.45 },
    },
  },
  {
    tS: 96,
    xs: [-3.88, -2.28, -0.68, 0.92, 2.52, 4.1],
    ys: [1.85, 2.25, 1.88, 1.88, 2.25, 1.85],
    headingOverrideRad: AUDIENCE_HEADING,
    events: {
      1: { kind: 'turret', angleRad: 0.5 },
      4: { kind: 'turret', angleRad: -0.5 },
    },
  },
  {
    tS: 102,
    xs: [-4.0, -2.4, -0.8, 0.8, 2.4, 4.0],
    ys: [2.05, 2.05, 2.05, 2.05, 2.05, 2.05],
    headingOverrideRad: AUDIENCE_HEADING,
    events: {
      0: { kind: 'turret', angleRad: 0.0 },
      1: { kind: 'turret', angleRad: 0.0 },
      2: { kind: 'turret', angleRad: 0.0 },
      3: { kind: 'turret', angleRad: 0.0 },
      4: { kind: 'turret', angleRad: 0.0 },
      5: { kind: 'turret', angleRad: 0.0 },
    },
  },
  {
    tS: 114,
    xs: [-4.0, -2.4, -0.8, 0.8, 2.4, 4.0],
    ys: [0.65, 0.65, 0.65, 0.65, 0.65, 0.65],
    headingOverrideRad: AUDIENCE_HEADING,
  },

  // ---- 四幕：终场汇合返场（114–150s） ----
  {
    tS: 128,
    xs: [-3.95, -2.38, -0.8, 0.8, 2.38, 3.95],
    ys: [-0.95, -0.25, 0.35, 0.35, -0.25, -0.95],
    headingOverrideRad: AUDIENCE_HEADING,
    events: {
      0: { kind: 'turret', angleRad: 0.35 },
      1: { kind: 'turret', angleRad: 0.18 },
      2: { kind: 'turret', angleRad: 0.0 },
      3: { kind: 'turret', angleRad: 0.0 },
      4: { kind: 'turret', angleRad: -0.18 },
      5: { kind: 'turret', angleRad: -0.35 },
    },
  },
  {
    tS: 134,
    xs: [-3.95, -2.38, -0.8, 0.8, 2.38, 3.95],
    ys: [-0.95, -0.25, 0.35, 0.35, -0.25, -0.95],
    headingOverrideRad: AUDIENCE_HEADING,
    events: {
      2: { kind: 'pause', durationS: 3.0 },
      3: { kind: 'pause', durationS: 3.0 },
    },
  },
  {
    tS: 150,
    xs: [-4.0, -2.38, -0.8, 0.8, 2.38, 4.0],
    ys: [-2.1, -1.8, -1.8, -1.8, -1.8, -2.1],
    headingOverrideRad: AUDIENCE_HEADING,
  },
];

/** 按机器人数量（1~6）挑选对称槽位索引 */
const SLOT_SUBSETS: Readonly<Record<number, readonly (0 | 1 | 2 | 3 | 4 | 5)[]>> = {
  1: [2],
  2: [2, 3],
  3: [0, 2, 5],
  4: [0, 2, 3, 5],
  5: [0, 1, 2, 4, 5],
  6: [0, 1, 2, 3, 4, 5],
};

function validateTeams(rawTeams: readonly number[] | undefined): number[] {
  const list = rawTeams ? [...rawTeams] : [...SHOWCASE_DEFAULT_TEAMS];
  if (list.length < 1 || list.length > 6) {
    throw new Error(`示范演出模板支持 1~6 台机器人，收到 ${list.length} 台`);
  }
  const seen = new Set<number>();
  for (const t of list) {
    if (!Number.isInteger(t) || t <= 0) {
      throw new Error(`示范演出队号非法：${String(t)}`);
    }
    if (seen.has(t)) {
      throw new Error(`示范演出队号重复：${t}`);
    }
    seen.add(t);
  }
  return list;
}

function buildShowcaseAudioCues(): AudioCue[] {
  return [
    { id: 'acue-seg-1', atS: 0.0, label: '一幕：进退场入位', action: 'segment', payload: 'act-1-entry' },
    { id: 'acue-mark-1', atS: 12.0, label: '前队楔形展开节拍', action: 'marker', payload: 'beat-entry-wedge' },
    { id: 'acue-mech-1', atS: 22.0, label: '开场 V 阵炮塔致敬', action: 'mech', payload: 'turret:salute' },
    { id: 'acue-seg-2', atS: 24.0, label: '二幕：对称队形开场', action: 'segment', payload: 'act-2-opening' },
    { id: 'acue-mech-2', atS: 32.0, label: '双翼反 V 炮塔扫掠', action: 'mech', payload: 'turret:wing-sweep' },
    { id: 'acue-mark-2', atS: 43.0, label: '对称谐波高潮主节拍', action: 'marker', payload: 'chorus-drop' },
    { id: 'acue-mech-3', atS: 54.0, label: '中场菱形炮塔回正', action: 'mech', payload: 'turret:center' },
    { id: 'acue-hold-1', atS: 68.0, label: '进互动区前定格降速', action: 'hold', payload: 'hold:pre-interaction' },
    { id: 'acue-seg-3', atS: 72.0, label: '三幕：互动区低速致意', action: 'segment', payload: 'act-3-interaction' },
    { id: 'acue-hold-2', atS: 84.0, label: '观众席低速驻停致意', action: 'hold', payload: 'hold:audience-salute' },
    { id: 'acue-mech-4', atS: 90.0, label: '互动区炮塔波浪挥手', action: 'mech', payload: 'turret:audience-wave' },
    { id: 'acue-mark-3', atS: 102.0, label: '全队并列观众席致谢节拍', action: 'marker', payload: 'beat-audience-bow' },
    { id: 'acue-seg-4', atS: 114.0, label: '四幕：终场汇合返场', action: 'segment', payload: 'act-4-finale' },
    { id: 'acue-hold-3', atS: 128.0, label: '终场皇冠队形定格谢幕', action: 'hold', payload: 'hold:finale-crown' },
    { id: 'acue-mech-5', atS: 130.0, label: '终场全队炮塔致谢', action: 'mech', payload: 'turret:finale-bow' },
    { id: 'acue-mark-4', atS: 146.0, label: '返场归位尾奏收官', action: 'marker', payload: 'outro-home' },
  ];
}

function buildShowcaseVideoCues(fps: number): VideoCue[] {
  const cues: VideoCue[] = [
    { id: 'vcue-ch-1', atS: 0.0, endS: 24.0, label: '一幕 · 进退场入位', kind: 'chapter', frame: 0 },
    {
      id: 'vcue-ov-1',
      atS: 2.0,
      endS: 10.0,
      label: '开场主标题字幕',
      kind: 'overlay',
      text: 'RoboATC · 六机协同示范演出',
      frame: Math.round(2.0 * fps),
    },
    {
      id: 'vcue-bo-1',
      atS: 22.5,
      endS: 23.8,
      label: '一幕转二幕暗场黑屏',
      kind: 'blackout',
      frame: Math.round(22.5 * fps),
    },
    {
      id: 'vcue-ch-2',
      atS: 24.0,
      endS: 72.0,
      label: '二幕 · 对称队形开场',
      kind: 'chapter',
      frame: Math.round(24.0 * fps),
    },
    {
      id: 'vcue-ov-2',
      atS: 25.0,
      endS: 34.0,
      label: '二幕对称队形字幕',
      kind: 'overlay',
      text: '对称队形 · 双翼展开与镜像穿梭',
      frame: Math.round(25.0 * fps),
    },
    {
      id: 'vcue-mk-1',
      atS: 43.0,
      label: '副歌高潮灯光视觉同步帧',
      kind: 'marker',
      frame: Math.round(43.0 * fps),
    },
    {
      id: 'vcue-ch-3',
      atS: 72.0,
      endS: 114.0,
      label: '三幕 · 互动区低速致意',
      kind: 'chapter',
      frame: Math.round(72.0 * fps),
    },
    {
      id: 'vcue-ov-3',
      atS: 74.0,
      endS: 96.0,
      label: '观众互动安全提示字幕',
      kind: 'overlay',
      text: '观众互动区 · 全队低速安全致意',
      frame: Math.round(74.0 * fps),
    },
    {
      id: 'vcue-ch-4',
      atS: 114.0,
      endS: 150.0,
      label: '四幕 · 终场汇合返场',
      kind: 'chapter',
      frame: Math.round(114.0 * fps),
    },
    {
      id: 'vcue-ov-4',
      atS: 126.0,
      endS: 138.0,
      label: '终场谢幕字幕',
      kind: 'overlay',
      text: '终场汇合 · 感谢观看 RoboATC',
      frame: Math.round(126.0 * fps),
    },
    {
      id: 'vcue-bo-2',
      atS: 147.0,
      endS: 150.0,
      label: '终场落幕黑屏',
      kind: 'blackout',
      frame: Math.round(147.0 * fps),
    },
  ];
  return cues.sort((a, b) => a.atS - b.atS);
}

function buildRobotPathForSlot(
  robot: number,
  slot: 0 | 1 | 2 | 3 | 4 | 5,
  scaleX: number,
  scaleY: number,
): RobotShowPath {
  const rawPts = SHOWCASE_KEYFRAMES_6.map((kf) => ({
    tShowUs: Math.round(kf.tS * 1_000_000),
    xM: Number((kf.xs[slot] * scaleX).toFixed(4)),
    yM: Number((kf.ys[slot] * scaleY).toFixed(4)),
    headingOverrideRad: kf.headingOverrideRad,
    event: kf.events?.[slot],
  }));

  const waypoints: Waypoint[] = rawPts.map((pt, idx) => {
    let headingRad: number;
    if (pt.headingOverrideRad !== undefined) {
      headingRad = pt.headingOverrideRad;
    } else {
      const next = rawPts[idx + 1];
      const prev = rawPts[idx - 1];
      const dxNext = next ? next.xM - pt.xM : 0;
      const dyNext = next ? next.yM - pt.yM : 0;
      const dxPrev = prev ? pt.xM - prev.xM : 0;
      const dyPrev = prev ? pt.yM - prev.yM : 0;
      if (Math.hypot(dxNext, dyNext) > 1e-4) {
        headingRad = Math.atan2(dyNext, dxNext);
      } else if (Math.hypot(dxPrev, dyPrev) > 1e-4) {
        headingRad = Math.atan2(dyPrev, dxPrev);
      } else {
        headingRad = AUDIENCE_HEADING;
      }
    }
    return {
      xM: pt.xM,
      yM: pt.yM,
      headingRad: Number(headingRad.toFixed(6)),
      tShowUs: pt.tShowUs,
      ...(pt.event ? { event: pt.event } : {}),
    };
  });

  return { robot, waypoints };
}

/**
 * 构建 2.5 分钟（150 秒）6 机完整示范演出工程模板（含舞台四区、6 机轨迹、巡边路径、音视频卡点与工程包）。
 */
export function buildShowcaseShowTemplate(
  options: ShowcaseTemplateOptions = {},
): ShowcaseShowTemplate {
  const showId = options.showId?.trim() || SHOWCASE_SHOW_ID;
  const showName = options.showName?.trim() || SHOWCASE_SHOW_NAME;
  const teams = validateTeams(options.teams);
  const stage: StageConfig = options.stage
    ? { widthM: options.stage.widthM, depthM: options.stage.depthM }
    : { ...DEFAULT_STAGE };
  const footprint: RobotFootprint = options.footprint
    ? { lengthM: options.footprint.lengthM, widthM: options.footprint.widthM }
    : { ...DEFAULT_FOOTPRINT };
  const marginM = options.marginM ?? DEFAULT_BUMPER_MARGIN_M;
  const videoFps =
    typeof options.videoFps === 'number' && Number.isFinite(options.videoFps) && options.videoFps >= 1 && options.videoFps <= 240
      ? options.videoFps
      : VIDEO_DEFAULT_FPS;

  const stageZones =
    options.stageZones ??
    createDefaultStageZones(stage, {
      fieldMapId: `field-${showId}`,
    });

  const field: FieldMap = {
    id: stageZones.fieldMapId || `field-${showId}`,
    name: `${showName} 舞台 (${stage.widthM}×${stage.depthM}m)`,
    sizeM: { widthM: stage.widthM, depthM: stage.depthM },
    tags: [],
    stageZones,
  };

  // 默认 12×8m 舞台采用精确未缩放坐标；自定义大舞台按比例映射并由后续几何校验门控
  const scaleX = stage.widthM / DEFAULT_STAGE.widthM;
  const scaleY = stage.depthM / DEFAULT_STAGE.depthM;
  const slots = SLOT_SUBSETS[teams.length]!;
  const paths = teams.map((robot, idx) =>
    buildRobotPathForSlot(robot, slots[idx]!, scaleX, scaleY),
  );

  const show: Show = {
    id: showId,
    paths,
    durationShowUs: SHOWCASE_DURATION_US,
    stageZones,
  };

  const perimeterGeneration = generatePerimeterPaths(teams, field, {
    stageZones,
    footprint,
    verifySafety: true,
  });

  const audio: AudioTrack = {
    ref: options.audioRef === undefined ? SHOWCASE_AUDIO_FILENAME : options.audioRef,
    offsetS: 0,
    durationS: SHOWCASE_DURATION_S,
    cues: buildShowcaseAudioCues(),
  };

  const video: VideoTrack = {
    ref: options.videoRef === undefined ? SHOWCASE_VIDEO_FILENAME : options.videoRef,
    fps: videoFps,
    offsetS: 0,
    durationS: SHOWCASE_DURATION_S,
    widthPx: 1920,
    heightPx: 1080,
    blackoutOnEstop: true,
    blackoutWhenStopped: true,
    fitMode: 'contain',
    cues: buildShowcaseVideoCues(videoFps),
  };

  const elements: ShowFileElements = {
    show,
    audio,
    video,
    perimeterPaths: perimeterGeneration.paths,
    stageZones,
  };

  const fourElementIssues = validateFourElements(elements, teams, {
    stage,
    footprint,
    verifyPerimeterSafety: true,
  });
  if (fourElementIssues.length > 0) {
    throw new Error(`示范演出四要素校验失败：${fourElementIssues.join('；')}`);
  }

  let interference: MultiRobotInterferenceReport | null = null;
  let zoneEvaluation: ShowZoneEvaluation | null = null;

  if (options.verifyInterference !== false) {
    const footprintsMap = new Map<number, RobotFootprint>(
      teams.map((t) => [t, footprint]),
    );
    const inputs = buildInterferenceInputsFromShow(show, footprintsMap);
    interference = checkMultiRobotInterference(inputs, {
      marginM,
      marginMode: 'shared-clearance',
      sampleIntervalS: 0.05,
      stage,
      stageZones,
      zoneMode: 'show',
      allowEntryExitTransit: false,
    });
    if (!interference.ok) {
      const firstConflict = interference.conflicts[0];
      const firstZone = interference.zoneViolations[0];
      const detail = firstConflict
        ? `R${firstConflict.robotA}/R${firstConflict.robotB} @${firstConflict.earliestConflictTimeS?.toFixed(2)}s (${firstConflict.status}, 净距 ${firstConflict.minActualClearanceM.toFixed(3)}m)`
        : firstZone
          ? `R${firstZone.robot} @${firstZone.tShowS.toFixed(2)}s (${firstZone.violation.message})`
          : '未知干涉违例';
      throw new Error(`示范演出全车身干涉校验失败：${detail}`);
    }

    zoneEvaluation = evaluateShowInZones(show, stageZones, {
      stage,
      footprint,
      mode: 'show',
      sampleStepM: 0.1,
      checkCornerRotation: true,
      allowEntryExitTransit: false,
    });
    if (!zoneEvaluation.ok) {
      const v = zoneEvaluation.violations[0]!;
      throw new Error(
        `示范演出舞台四区限速/边界校验失败：R${v.robot} @${(v.tShowUs / 1e6).toFixed(2)}s ${v.message}`,
      );
    }
  }

  const bundle: ShowcaseShowBundle = {
    type: 'roboatc-show-bundle',
    v: 2,
    name: showName,
    show,
    field,
    audio,
    video,
    perimeterPaths: perimeterGeneration.paths,
    stageZones,
    metadata: {
      templateId: SHOWCASE_SHOW_ID,
      durationS: SHOWCASE_DURATION_S,
      robotCount: teams.length,
      segments: SHOWCASE_SEGMENTS,
    },
  };

  return {
    showId,
    showName,
    teams,
    stage,
    footprint,
    field,
    stageZones,
    segments: SHOWCASE_SEGMENTS,
    elements,
    bundle,
    perimeterGeneration,
    interference,
    zoneEvaluation,
  };
}

/* ============================================================
 * 离线示范 WAV 节拍音轨缓冲区纯函数（PCM 16-bit Mono，零外部 I/O，全程静音）
 * ============================================================ */

export interface ShowcaseWavOptions {
  /** 音频总时长（秒，默认 150s；允许 (0, 600]） */
  durationS?: number;
  /** 采样率（Hz，默认 8000；允许 [4000, 48000]） */
  sampleRateHz?: number;
  /** 节拍速度（BPM，默认 120；允许 [40, 240]） */
  bpm?: number;
  /** 峰值音量增益（[0, 0.9]，默认 0.35） */
  gain?: number;
  /** 是否输出纯零静音合法 WAV（默认 false：输出确定性节拍脉冲供波形解析，测试绝不外放声音） */
  silent?: boolean;
  /** 可选额外卡点提示时刻（秒），在对应时刻合成高音和弦提示脉冲 */
  cueTimesS?: readonly number[];
}

export interface ParsedWavHeader {
  riffId: string;
  waveId: string;
  audioFormat: number;
  numChannels: number;
  sampleRateHz: number;
  byteRate: number;
  blockAlign: number;
  bitsPerSample: number;
  dataByteLength: number;
  sampleCount: number;
  durationS: number;
}

function writeAscii(view: Uint8Array, offset: number, text: string): void {
  for (let i = 0; i < text.length; i++) {
    view[offset + i] = text.charCodeAt(i);
  }
}

function readAscii(view: Uint8Array, offset: number, len: number): string {
  let s = '';
  for (let i = 0; i < len; i++) {
    s += String.fromCharCode(view[offset + i]!);
  }
  return s;
}

/**
 * 确定性纯函数：在内存中生成标准 RIFF/WAVE（PCM 16-bit 单声道）离线示范节拍音轨缓冲区。
 * 供本地彩排时间轴波形解析与自动化压测使用，不触发任何音频硬件播放。
 */
export function generateShowcaseClickTrackWav(options: ShowcaseWavOptions = {}): Uint8Array {
  const durationS = options.durationS ?? SHOWCASE_DURATION_S;
  const sampleRateHz = Math.round(options.sampleRateHz ?? 8000);
  const bpm = options.bpm ?? 120;
  const gain = options.gain ?? 0.35;
  const silent = options.silent === true;

  if (!Number.isFinite(durationS) || durationS <= 0 || durationS > 600) {
    throw new Error(`WAV 时长非法：${durationS}s（允许 (0, 600]）`);
  }
  if (!Number.isFinite(sampleRateHz) || sampleRateHz < 4000 || sampleRateHz > 48000) {
    throw new Error(`WAV 采样率非法：${sampleRateHz}Hz（允许 4000~48000）`);
  }
  if (!Number.isFinite(bpm) || bpm < 40 || bpm > 240) {
    throw new Error(`WAV 节拍 BPM 非法：${bpm}（允许 40~240）`);
  }
  if (!Number.isFinite(gain) || gain < 0 || gain > 0.9) {
    throw new Error(`WAV 增益非法：${gain}（允许 0~0.9）`);
  }

  const numChannels = 1;
  const bitsPerSample = 16;
  const bytesPerSample = bitsPerSample / 8;
  const sampleCount = Math.round(durationS * sampleRateHz);
  const dataByteLength = sampleCount * numChannels * bytesPerSample;
  const totalBytes = 44 + dataByteLength;

  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer);

  // RIFF header
  writeAscii(out, 0, 'RIFF');
  view.setUint32(4, 36 + dataByteLength, true);
  writeAscii(out, 8, 'WAVE');

  // fmt  subchunk (PCM = 1)
  writeAscii(out, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRateHz, true);
  view.setUint32(28, sampleRateHz * numChannels * bytesPerSample, true);
  view.setUint16(32, numChannels * bytesPerSample, true);
  view.setUint16(34, bitsPerSample, true);

  // data subchunk
  writeAscii(out, 36, 'data');
  view.setUint32(40, dataByteLength, true);

  if (silent || gain === 0) {
    return out;
  }

  const pcm = new Float32Array(sampleCount);

  // 1. 叠加确定性 4/4 节拍脉冲（强拍 880Hz / 弱拍 587.33Hz，短包络 35ms）
  const beatIntervalS = 60 / bpm;
  const clickLenSamples = Math.min(sampleCount, Math.max(16, Math.round(0.035 * sampleRateHz)));
  const totalBeats = Math.ceil(durationS / beatIntervalS);

  for (let beat = 0; beat < totalBeats; beat++) {
    const startIdx = Math.round(beat * beatIntervalS * sampleRateHz);
    if (startIdx >= sampleCount) break;
    const isDownbeat = beat % 4 === 0;
    const freqHz = isDownbeat ? 880 : 587.33;
    const amp = isDownbeat ? gain : gain * 0.6;
    const omega = (2 * Math.PI * freqHz) / sampleRateHz;

    for (let k = 0; k < clickLenSamples && startIdx + k < sampleCount; k++) {
      const env = Math.exp((-6 * k) / clickLenSamples);
      pcm[startIdx + k] = (pcm[startIdx + k] ?? 0) + amp * env * Math.sin(omega * k);
    }
  }

  // 2. 可选卡点提示脉冲（1318.5Hz 双音 60ms 包络）
  const cueTimes = options.cueTimesS ?? [];
  const cueLenSamples = Math.min(sampleCount, Math.max(24, Math.round(0.06 * sampleRateHz)));
  for (const cueS of cueTimes) {
    if (!Number.isFinite(cueS) || cueS < 0 || cueS >= durationS) continue;
    const startIdx = Math.round(cueS * sampleRateHz);
    const omega1 = (2 * Math.PI * 1318.5) / sampleRateHz;
    const omega2 = (2 * Math.PI * 1760.0) / sampleRateHz;
    const amp = Math.min(0.9, gain * 0.75);
    for (let k = 0; k < cueLenSamples && startIdx + k < sampleCount; k++) {
      const env = Math.exp((-5 * k) / cueLenSamples);
      pcm[startIdx + k] =
        (pcm[startIdx + k] ?? 0) + amp * env * 0.5 * (Math.sin(omega1 * k) + Math.sin(omega2 * k));
    }
  }

  // 写入 16-bit signed little-endian PCM
  for (let i = 0; i < sampleCount; i++) {
    const clamped = Math.max(-1, Math.min(1, pcm[i]!));
    const int16 = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
    view.setInt16(44 + i * 2, Math.max(-32768, Math.min(32767, int16)), true);
  }

  return out;
}

/** 解析并校验标准 44 字节 PCM WAV 头部（用于测试与离线彩排文件自检） */
export function parseShowcaseWavHeader(bytes: Uint8Array): ParsedWavHeader {
  if (bytes.length < 44) {
    throw new Error(`WAV 数据不足 44 字节（当前 ${bytes.length}）`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const riffId = readAscii(bytes, 0, 4);
  const waveId = readAscii(bytes, 8, 4);
  const fmtId = readAscii(bytes, 12, 4);
  const dataId = readAscii(bytes, 36, 4);
  if (riffId !== 'RIFF' || waveId !== 'WAVE' || fmtId !== 'fmt ' || dataId !== 'data') {
    throw new Error(`WAV 魔数头非法：${riffId}/${waveId}/${fmtId}/${dataId}`);
  }
  const audioFormat = view.getUint16(20, true);
  const numChannels = view.getUint16(22, true);
  const sampleRateHz = view.getUint32(24, true);
  const byteRate = view.getUint32(28, true);
  const blockAlign = view.getUint16(32, true);
  const bitsPerSample = view.getUint16(34, true);
  const dataByteLength = view.getUint32(40, true);
  if (44 + dataByteLength !== bytes.length) {
    throw new Error(`WAV 数据长度不匹配：头声明 ${44 + dataByteLength}，实际 ${bytes.length}`);
  }
  const sampleCount = blockAlign > 0 ? dataByteLength / blockAlign : 0;
  return {
    riffId,
    waveId,
    audioFormat,
    numChannels,
    sampleRateHz,
    byteRate,
    blockAlign,
    bitsPerSample,
    dataByteLength,
    sampleCount,
    durationS: sampleRateHz > 0 ? Number((sampleCount / sampleRateHz).toFixed(6)) : 0,
  };
}

/** 将 PCM 16-bit WAV 缓冲区解码为归一化浮点样本 [-1, 1]（供波形峰值校验） */
export function decodeShowcaseWavPcmFloat(bytes: Uint8Array): Float32Array {
  const hdr = parseShowcaseWavHeader(bytes);
  if (hdr.audioFormat !== 1 || hdr.bitsPerSample !== 16 || hdr.numChannels !== 1) {
    throw new Error(
      `仅支持 16-bit 单声道 PCM WAV（收到 format=${hdr.audioFormat}, ch=${hdr.numChannels}, bits=${hdr.bitsPerSample}）`,
    );
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Float32Array(hdr.sampleCount);
  for (let i = 0; i < hdr.sampleCount; i++) {
    out[i] = view.getInt16(44 + i * 2, true) / 32768;
  }
  return out;
}
