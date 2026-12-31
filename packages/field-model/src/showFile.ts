/**
 * showFile —— 演出工程文件四要素（§10.24 v1.26/ADR-0024；v1.42 §10.26 舞台四区与巡边升级）。
 *
 * 四要素 = ①每机路线 ②音频 ③视频 ④验证路线——**内容必备,结构不拘**:
 *  - Show 本体即①(既有);②③为引用槽位(文件路径/偏移/卡点表,Phase 4 才做播放——
 *    自本版起格式预留,空引用合法;旧版本读新文件忽略未知键,无损前向兼容);
 *  - ④验证路线 = 每机沿安全区内边界在表演区/互动区一侧低速绕场一周的巡边路径
 *    （默认按舞台四区自动生成并校验车身全程不越入安全区,可手动编辑）;
 *    属使能路径——受干测试锁与首使能阶梯管辖,全部通过才允许开演(Preflight 门禁)。
 * 加载校验:四要素缺项 → 警告清单(列入 Preflight);兼容不含 stageZones 的旧 show/bundle 文件。
 */
import type { FieldMap, RobotFootprint, RobotShowPath, Show, StageConfig } from './index.ts';
import { DEFAULT_STAGE, validateFieldMap } from './index.ts';
import {
  generatePerimeterPaths,
  verifyPerimeterPaths,
  type PerimeterPathOptions,
} from './perimeter.ts';
import type { StageZoneConfig } from '@roboatc/show-protocol';
import {
  DEFAULT_PERIMETER_SPEED_MPS,
  validateStageZones,
} from './stageZones.ts';

/** 旧版矩形巡边余量常量（保留导出供兼容参考；现行巡边改由安全区内边界 + 外接圆半径 + clearanceMarginM 推导） */
export const PERIMETER_MARGIN_M = 0.3;
/** 巡边速度上限（m/s,§10.24"安全低速",与 stageZones.DEFAULT_PERIMETER_SPEED_MPS 保持一致） */
export const PERIMETER_MAX_SPEED_MPS = DEFAULT_PERIMETER_SPEED_MPS;

/** 音频轨槽位（Phase 4 实装;现在只做引用与卡点表存储） */
export interface AudioTrack {
  /** 引用(文件名/相对路径;null = 未配置——空引用合法) */
  ref: string | null;
  /** 起始偏移（秒,相对演出时钟 0） */
  offsetS: number;
  /** 卡点表:音频时刻(秒) → 事件标记,与 §9.2 事件标记系统同总线 */
  cues: Array<{ atS: number; label: string }>;
}

/** 视频轨槽位（回放参考轨;Phase 4 实装） */
export interface VideoTrack {
  ref: string | null;
  /** 帧率(参考轨对齐用) */
  fps: number;
}

/** 四要素齐备的演出工程文件（bundle 载体在 App 层:type 'roboatc-show-bundle' v2） */
export interface ShowFileElements {
  show: Show;
  audio: AudioTrack;
  video: VideoTrack;
  /** 验证巡线路径(每机一条;robot 字段即机号) */
  perimeterPaths: RobotShowPath[];
  /** 可选舞台四区配置（§10.26;旧工程文件缺省兼容） */
  stageZones?: StageZoneConfig;
}

export interface ValidateFourElementsOptions {
  /** 舞台尺寸（提供时同时校验 stageZones 舞台范围与巡边路径全车身安全） */
  stage?: StageConfig;
  footprint?: RobotFootprint;
  /** 存在 stageZones 且提供了 stage 时，是否同步校验巡边路径车身安全（默认 true） */
  verifyPerimeterSafety?: boolean;
  /** 巡边首尾是否允许途经后台进退场区（默认 false） */
  allowEntryExitTransit?: boolean;
}

export type LegacyShowFileFormat =
  | 'bare-show'
  | 'ghpaths-bundle'
  | 'roboatc-bundle'
  | 'show-elements';

export interface ParsedShowFileCompat {
  elements: ShowFileElements;
  field?: FieldMap;
  stage: StageConfig;
  /** 是否显式携带了舞台四区配置（false 表示旧文件兼容降级，未含显式 stageZones） */
  hasExplicitStageZones: boolean;
  sourceFormat: LegacyShowFileFormat;
}

/** 空槽位（新建工程默认;旧文件升级补此值） */
export function emptyAudioTrack(): AudioTrack {
  return { ref: null, offsetS: 0, cues: [] };
}

export function emptyVideoTrack(): VideoTrack {
  return { ref: null, fps: 30 };
}

function isFieldMap(v: StageConfig | FieldMap): v is FieldMap {
  return 'sizeM' in v && typeof v.sizeM === 'object' && v.sizeM !== null;
}

/**
 * 默认验证巡线（§10.24 / §10.26）：
 * 沿舞台安全区内边界在表演区/互动区一侧自动生成全队低速巡边路径，并独立校验车身全程不越入安全区。
 *
 * 兼容旧签名 `defaultPerimeterPaths(teams, stageConfig)`：未显式传入 stageZones 时，
 * 按舞台尺寸构建默认标准四区并沿其安全区内边界生成（取代旧版仅按舞台长宽缩进 0.3m 的矩形）。
 */
export function defaultPerimeterPaths(
  teams: number[],
  stageOrMap: StageConfig | FieldMap,
  options?: PerimeterPathOptions,
): RobotShowPath[] {
  return generatePerimeterPaths(teams, stageOrMap, options).paths;
}

/** 修补旧 show/bundle 为四要素齐备(缺槽位补默认;验证路线缺省按安全区内边界自动生成) */
export function upgradeToFourElements(
  show: Show,
  teams: number[],
  stageOrMap: StageConfig | FieldMap,
  partial?: Partial<ShowFileElements>,
): ShowFileElements {
  const mapZones = isFieldMap(stageOrMap) ? stageOrMap.stageZones : undefined;
  const stageZones = partial?.stageZones ?? show.stageZones ?? mapZones;
  const perimeterPaths =
    partial?.perimeterPaths ??
    defaultPerimeterPaths(teams, stageOrMap, stageZones ? { stageZones } : undefined);
  return {
    show,
    audio: partial?.audio ?? emptyAudioTrack(),
    video: partial?.video ?? emptyVideoTrack(),
    perimeterPaths,
    ...(stageZones ? { stageZones } : {}),
  };
}

/**
 * 四要素校验:返回缺项/问题清单(空数组 = 齐备)。
 * Preflight 与加载链路共用——警告不阻断编辑,只门禁开演。
 * 若工程文件携带 stageZones，一并校验四区合法性（提供 stage 时同时校验巡边车身安全）。
 */
export function validateFourElements(
  file: ShowFileElements,
  teams: number[],
  options?: ValidateFourElementsOptions,
): string[] {
  const issues: string[] = [];
  if (!file.show || file.show.paths.length === 0) issues.push('每机路线缺失(工程无任何路径)');
  else {
    const missing = teams.filter((t) => !file.show.paths.some((p) => p.robot === t));
    if (missing.length > 0) issues.push(`路线缺机:${missing.join(', ')}`);
  }
  if (!file.audio) issues.push('音频槽位缺失');
  else if (file.audio.ref && file.audio.cues.length === 0) {
    // 引用了音频但没有卡点——提示级,不算缺项
  }
  if (!file.video) issues.push('视频槽位缺失');
  if (!file.perimeterPaths || file.perimeterPaths.length === 0) issues.push('验证路线缺失(巡边路径未配置)');
  else {
    const missing = teams.filter((t) => !file.perimeterPaths.some((p) => p.robot === t));
    if (missing.length > 0) issues.push(`巡边路线缺机:${missing.join(', ')}`);
  }

  const stageZones = file.stageZones ?? file.show?.stageZones;
  if (stageZones !== undefined) {
    const zoneIssues = validateStageZones(stageZones, { stage: options?.stage });
    for (const zi of zoneIssues) {
      issues.push(`舞台四区:${zi.message}`);
    }
    if (
      zoneIssues.length === 0 &&
      (options?.verifyPerimeterSafety ?? true) &&
      options?.stage &&
      file.perimeterPaths &&
      file.perimeterPaths.length > 0
    ) {
      const report = verifyPerimeterPaths(file.perimeterPaths, stageZones, {
        stage: options.stage,
        footprint: options.footprint,
        allowEntryExitTransit: options.allowEntryExitTransit,
      });
      if (!report.ok) {
        issues.push(`巡边安全校验失败:${report.errors[0] ?? '存在越入安全区或超速点'}`);
      }
    }
  }
  return issues;
}

function isValidShowLike(v: unknown): v is Show {
  if (!v || typeof v !== 'object') return false;
  const s = v as Partial<Show>;
  if (typeof s.id !== 'string' || !s.id.trim()) return false;
  if (!Array.isArray(s.paths)) return false;
  if (typeof s.durationShowUs !== 'number' || !Number.isFinite(s.durationShowUs) || s.durationShowUs < 0) {
    return false;
  }
  for (const p of s.paths) {
    if (!p || typeof p !== 'object' || typeof p.robot !== 'number' || !Array.isArray(p.waypoints)) {
      return false;
    }
  }
  return true;
}

function normalizeAudioTrack(raw: unknown): AudioTrack {
  if (!raw || typeof raw !== 'object') return emptyAudioTrack();
  const a = raw as Partial<AudioTrack>;
  return {
    ref: typeof a.ref === 'string' ? a.ref : null,
    offsetS: typeof a.offsetS === 'number' && Number.isFinite(a.offsetS) ? a.offsetS : 0,
    cues: Array.isArray(a.cues)
      ? a.cues.filter(
          (c): c is { atS: number; label: string } =>
            Boolean(c) && typeof c.atS === 'number' && Number.isFinite(c.atS) && typeof c.label === 'string',
        )
      : [],
  };
}

function normalizeVideoTrack(raw: unknown): VideoTrack {
  if (!raw || typeof raw !== 'object') return emptyVideoTrack();
  const v = raw as Partial<VideoTrack>;
  return {
    ref: typeof v.ref === 'string' ? v.ref : null,
    fps: typeof v.fps === 'number' && Number.isFinite(v.fps) && v.fps > 0 ? v.fps : 30,
  };
}

/**
 * 兼容解析新旧演出工程文件（裸 Show JSON、ghpaths-show-bundle v1/v2、roboatc-show-bundle v2+、ShowFileElements）。
 *  - 旧文件无 `stageZones` 时无损加载（hasExplicitStageZones=false），不报错且自动补齐巡边与空音视频槽位；
 *  - 若文件显式携带 `stageZones` 或 `field`，强制执行多边形与四区合法性校验，损坏数据给明确错误而非崩溃。
 */
export function parseCompatibleShowFile(
  rawInput: string | unknown,
  fallbackStage: StageConfig = DEFAULT_STAGE,
): ParsedShowFileCompat {
  let parsed: unknown;
  if (typeof rawInput === 'string') {
    try {
      parsed = JSON.parse(rawInput);
    } catch (e) {
      throw new Error(`演出工程 JSON 解析失败：${e instanceof Error ? e.message : String(e)}`);
    }
  } else {
    parsed = rawInput;
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new Error('演出工程数据非法：根节点必须为对象');
  }

  const obj = parsed as Record<string, unknown>;
  let sourceFormat: LegacyShowFileFormat;
  let show: Show;
  let field: FieldMap | undefined;
  let rawAudio: unknown;
  let rawVideo: unknown;
  let rawPerimeter: unknown;
  let rawStageZones: unknown;

  if (obj.type === 'roboatc-show-bundle' || obj.type === 'ghpaths-show-bundle') {
    sourceFormat = obj.type === 'roboatc-show-bundle' ? 'roboatc-bundle' : 'ghpaths-bundle';
    if (!isValidShowLike(obj.show)) {
      throw new Error(`${String(obj.type)} 缺少合法 show 字段`);
    }
    show = obj.show;
    if (obj.field !== undefined) {
      const f = obj.field as FieldMap;
      const err = validateFieldMap(f);
      if (err) throw new Error(`演出工程内嵌场地地图非法：${err}`);
      field = f;
    }
    rawAudio = obj.audio;
    rawVideo = obj.video;
    rawPerimeter = obj.perimeterPaths ?? obj.perimeter;
    rawStageZones = obj.stageZones ?? field?.stageZones ?? show.stageZones;
  } else if ('show' in obj && isValidShowLike(obj.show)) {
    sourceFormat = 'show-elements';
    show = obj.show;
    rawAudio = obj.audio;
    rawVideo = obj.video;
    rawPerimeter = obj.perimeterPaths ?? obj.perimeter;
    rawStageZones = obj.stageZones ?? show.stageZones;
  } else if (isValidShowLike(obj)) {
    sourceFormat = 'bare-show';
    show = obj;
    rawStageZones = show.stageZones;
  } else {
    throw new Error('无法识别的演出工程格式：缺少合法的 show / paths / durationShowUs');
  }

  const stage = field?.sizeM ?? fallbackStage;
  let stageZones: StageZoneConfig | undefined;
  if (rawStageZones !== undefined) {
    const zCfg = rawStageZones as StageZoneConfig;
    const issues = validateStageZones(zCfg, { stage });
    if (issues.length > 0) {
      throw new Error(`演出工程舞台四区配置非法：${issues[0]!.message}`);
    }
    stageZones = zCfg;
  }

  const teams = show.paths.map((p) => p.robot);
  const explicitPerimeter =
    Array.isArray(rawPerimeter) && rawPerimeter.length > 0
      ? (rawPerimeter as RobotShowPath[])
      : undefined;

  const elements = upgradeToFourElements(show, teams, field ?? stage, {
    audio: normalizeAudioTrack(rawAudio),
    video: normalizeVideoTrack(rawVideo),
    perimeterPaths: explicitPerimeter,
    stageZones,
  });

  return {
    elements,
    field,
    stage,
    hasExplicitStageZones: stageZones !== undefined,
    sourceFormat,
  };
}
