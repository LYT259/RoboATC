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
import {
  normalizeVideoTrackConfig,
  type StageVideoFitMode,
  type VideoCue,
} from './videoTrack.ts';

/** 旧版矩形巡边余量常量（保留导出供兼容参考；现行巡边改由安全区内边界 + 外接圆半径 + clearanceMarginM 推导） */
export const PERIMETER_MARGIN_M = 0.3;
/** 巡边速度上限（m/s,§10.24"安全低速",与 stageZones.DEFAULT_PERIMETER_SPEED_MPS 保持一致） */
export const PERIMETER_MAX_SPEED_MPS = DEFAULT_PERIMETER_SPEED_MPS;

/** 音频卡点动作类别（§10.11：常规标记 / 机器人停顿 / 机构动作 / 段落切换） */
export type AudioCueAction = 'marker' | 'hold' | 'mech' | 'segment';

export const AUDIO_CUE_ACTIONS: readonly AudioCueAction[] = [
  'marker',
  'hold',
  'mech',
  'segment',
] as const;

export function isAudioCueAction(v: unknown): v is AudioCueAction {
  return v === 'marker' || v === 'hold' || v === 'mech' || v === 'segment';
}

/** 音频轨单个卡点（atS 为相对音频文件起点的秒数；演出触发时刻 = atS + offsetS） */
export interface AudioCue {
  id?: string;
  atS: number;
  label: string;
  /** 可选动作类别（旧文件缺省兼容为 'marker'） */
  action?: AudioCueAction;
  /** 可选动作参数（如机构通道/角度或段落名） */
  payload?: string;
}

/** 音频轨配置（§10.11：真实本地音频导入、偏移、波形解码与卡点触发；空引用仍合法） */
export interface AudioTrack {
  /** 引用(文件名/相对路径;null = 未配置——空引用合法) */
  ref: string | null;
  /** 起始偏移（秒,相对演出时钟 0；正值=开演后延迟起播，负值=跳过片头） */
  offsetS: number;
  /** 可选解码后音频总时长（秒；旧文件缺省兼容） */
  durationS?: number;
  /** 卡点表:音频时刻(秒) → 事件标记,与 §9.2 事件标记系统同总线 */
  cues: AudioCue[];
}

/** 一等支持的本地音频扩展名（§10.11：MP3/WAV/AAC/M4A/FLAC/AIFF/ALAC） */
export const AUDIO_SUPPORTED_EXTENSIONS = [
  '.mp3',
  '.wav',
  '.aac',
  '.m4a',
  '.flac',
  '.aiff',
  '.aif',
  '.alac',
] as const;

/** 音频播放相对演出主时钟允许的最大漂移阈值（秒；超过即重同步） */
export const AUDIO_DRIFT_RESYNC_THRESHOLD_S = 0.12;

export function isSupportedAudioFilename(name: string): boolean {
  const lower = name.trim().toLowerCase();
  if (!lower) return false;
  return AUDIO_SUPPORTED_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

/** 卡点映射到演出主时钟的触发时刻（秒） */
export function cueShowTimeS(cue: Pick<AudioCue, 'atS'>, offsetS: number): number {
  return Number((cue.atS + offsetS).toFixed(6));
}

/**
 * 给定演出主时钟（μs）与偏移（s），计算音频播放器应处于的目标位置（秒）与是否处于有效播放区间。
 * 演出时钟永远是 master，音频播放是 follower：
 *  - target < 0：尚未到达 offsetS 起播时刻（inRange=false，保持在 0s 暂停待播）
 *  - target >= durationS：已播完音轨（inRange=false，停在末尾）
 */
export function audioTargetTimeS(
  tShowUs: number,
  offsetS: number,
  durationS?: number,
): { timeS: number; inRange: boolean } {
  if (!Number.isFinite(tShowUs) || !Number.isFinite(offsetS)) {
    return { timeS: 0, inRange: false };
  }
  const rawS = tShowUs / 1e6 - offsetS;
  if (rawS < 0) {
    return { timeS: 0, inRange: false };
  }
  if (durationS !== undefined && Number.isFinite(durationS) && durationS > 0) {
    if (rawS >= durationS) {
      return { timeS: durationS, inRange: false };
    }
  }
  return { timeS: rawS, inRange: true };
}

/** 判断音频当前播放位置与主时钟目标位置漂移是否超过重同步阈值 */
export function shouldResyncAudio(
  actualAudioS: number,
  targetAudioS: number,
  thresholdS = AUDIO_DRIFT_RESYNC_THRESHOLD_S,
): boolean {
  if (!Number.isFinite(actualAudioS) || !Number.isFinite(targetAudioS)) return true;
  return Math.abs(actualAudioS - targetAudioS) > Math.max(0.02, thresholdS);
}

/**
 * 将解码后的单声道/混音 PCM 浮点样本归一化下采样为固定桶数峰值数组 [0, 1]（确定性，供时间轴波形渲染）。
 */
export function computeWaveformPeaks(
  samples: ArrayLike<number>,
  buckets = 160,
): number[] {
  const n = samples.length;
  const count = Math.max(1, Math.min(512, Math.floor(buckets)));
  if (n === 0) return new Array(count).fill(0);
  const raw = new Array<number>(count).fill(0);
  let maxPeak = 0;
  for (let b = 0; b < count; b++) {
    const start = Math.floor((b * n) / count);
    const end = Math.max(start + 1, Math.floor(((b + 1) * n) / count));
    let peak = 0;
    for (let i = start; i < end && i < n; i++) {
      const v = Math.abs(samples[i] ?? 0);
      if (Number.isFinite(v) && v > peak) peak = v;
    }
    raw[b] = peak;
    if (peak > maxPeak) maxPeak = peak;
  }
  if (maxPeak <= 1e-9) return raw;
  return raw.map((p) => Number((p / maxPeak).toFixed(4)));
}

/**
 * 收集演出时钟从 prevShowS 推进到 nextShowS 区间内触发的音频卡点（按演出触发时刻升序）。
 * 区间规则：(prevShowS, nextShowS]，首帧 prevShowS < 0 时包含 t=0 处卡点；时间倒退/静止返回空数组。
 */
export function collectTriggeredCues(
  cues: readonly AudioCue[],
  prevShowS: number,
  nextShowS: number,
  offsetS: number,
): AudioCue[] {
  if (!Number.isFinite(prevShowS) || !Number.isFinite(nextShowS) || !Number.isFinite(offsetS)) {
    return [];
  }
  if (nextShowS < prevShowS) return [];
  const hits: Array<{ cue: AudioCue; showS: number }> = [];
  for (const cue of cues) {
    if (!Number.isFinite(cue.atS)) continue;
    const showS = cueShowTimeS(cue, offsetS);
    if (showS > prevShowS && showS <= nextShowS) {
      hits.push({ cue, showS });
    }
  }
  hits.sort((a, b) => a.showS - b.showS);
  return hits.map((h) => h.cue);
}

/** 不可变新增或更新音频卡点（按 atS 升序排列） */
export function upsertAudioCue(track: AudioTrack, cue: AudioCue): AudioTrack {
  const atS = Number.isFinite(cue.atS) && cue.atS >= 0 ? Number(cue.atS.toFixed(3)) : 0;
  const label = cue.label.trim() || `Cue ${atS.toFixed(2)}s`;
  const id = cue.id?.trim() || `cue-${Math.round(atS * 1000)}-${track.cues.length + 1}`;
  const clean: AudioCue = {
    id,
    atS,
    label,
    action: isAudioCueAction(cue.action) ? cue.action : 'marker',
    ...(typeof cue.payload === 'string' && cue.payload.trim() ? { payload: cue.payload.trim() } : {}),
  };
  const nextCues = track.cues.filter((c) => !(c.id && c.id === id));
  nextCues.push(clean);
  nextCues.sort((a, b) => a.atS - b.atS);
  return { ...track, cues: nextCues };
}

/** 不可变删除音频卡点（支持按 id 或索引删除） */
export function removeAudioCue(track: AudioTrack, indexOrId: number | string): AudioTrack {
  const nextCues =
    typeof indexOrId === 'number'
      ? track.cues.filter((_, idx) => idx !== indexOrId)
      : track.cues.filter((c) => c.id !== indexOrId);
  return { ...track, cues: nextCues };
}

/** 视频轨槽位（§10.11 实装；保留 ref/fps 必填以 100% 向后兼容旧工程文件，扩展字段全部可选） */
export interface VideoTrack {
  ref: string | null;
  /** 帧率(参考轨对齐用) */
  fps: number;
  /** 可选起始偏移（秒，相对演出时钟 0；旧文件缺省兼容 0） */
  offsetS?: number;
  /** 可选解码后视频总时长（秒） */
  durationS?: number;
  /** 可选视频原始像素宽高 */
  widthPx?: number;
  heightPx?: number;
  /** 可选急停自动黑屏开关（旧文件缺省兼容 true） */
  blackoutOnEstop?: boolean;
  /** 可选停演待机黑屏开关（旧文件缺省兼容 true） */
  blackoutWhenStopped?: boolean;
  /** 可选舞台 LED 画面适配模式 */
  fitMode?: StageVideoFitMode;
  /** 可选视频卡点/黑屏/字幕/章节区段表 */
  cues?: VideoCue[];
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

export function normalizeAudioTrack(raw: unknown): AudioTrack {
  if (!raw || typeof raw !== 'object') return emptyAudioTrack();
  const a = raw as Partial<AudioTrack>;
  const cues: AudioCue[] = Array.isArray(a.cues)
    ? a.cues
        .filter(
          (c): c is AudioCue =>
            Boolean(c) &&
            typeof c.atS === 'number' &&
            Number.isFinite(c.atS) &&
            c.atS >= 0 &&
            typeof c.label === 'string',
        )
        .map((c, idx) => ({
          id: typeof c.id === 'string' && c.id.trim() ? c.id.trim() : `cue-${idx + 1}`,
          atS: Number(c.atS.toFixed(3)),
          label: c.label,
          ...(isAudioCueAction(c.action) ? { action: c.action } : {}),
          ...(typeof c.payload === 'string' && c.payload.trim() ? { payload: c.payload.trim() } : {}),
        }))
        .sort((x, y) => x.atS - y.atS)
    : [];
  return {
    ref: typeof a.ref === 'string' && a.ref.trim() ? a.ref : null,
    offsetS: typeof a.offsetS === 'number' && Number.isFinite(a.offsetS) ? a.offsetS : 0,
    ...(typeof a.durationS === 'number' && Number.isFinite(a.durationS) && a.durationS > 0
      ? { durationS: a.durationS }
      : {}),
    cues,
  };
}

export function normalizeVideoTrack(raw: unknown): VideoTrack {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyVideoTrack();
  const v = raw as Record<string, unknown>;
  const cfg = normalizeVideoTrackConfig(raw);
  const hasExtended =
    'offsetS' in v ||
    'durationS' in v ||
    'widthPx' in v ||
    'heightPx' in v ||
    'blackoutOnEstop' in v ||
    'blackoutWhenStopped' in v ||
    'fitMode' in v ||
    'cues' in v;
  if (!hasExtended) {
    return { ref: cfg.ref, fps: cfg.fps };
  }
  return {
    ref: cfg.ref,
    fps: cfg.fps,
    offsetS: cfg.offsetS,
    ...(cfg.durationS !== undefined ? { durationS: cfg.durationS } : {}),
    ...(cfg.widthPx !== undefined ? { widthPx: cfg.widthPx } : {}),
    ...(cfg.heightPx !== undefined ? { heightPx: cfg.heightPx } : {}),
    blackoutOnEstop: cfg.blackoutOnEstop,
    blackoutWhenStopped: cfg.blackoutWhenStopped,
    fitMode: cfg.fitMode,
    cues: cfg.cues,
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
