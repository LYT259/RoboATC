/**
 * videoTrack —— §10.11 真实视频同步播放、格式/元数据校验、视频卡点与舞台 LED 独立大屏同步协议。
 *
 * 架构与安全不变量：
 *  1. **演出时钟为 master，视频播放为 follower**：目标播放位置严格由 `(tShowUs, offsetS, durationS)`
 *     推导，排练倍率通过受限 `playbackRate` 同步，漂移超阈值自动重同步；
 *  2. **外部输入不可信（Fail-Closed）**：文件名扩展名、MIME、容器魔数头、文件大小与解码元数据
 *     （时长/分辨率/帧率）逐项严格校验，未知格式或超大/损坏元数据返回结构化错误，绝不崩溃；
 *  3. **舞台大屏安全黑屏**：急停（`estopActive`）强制暂停，开启 `blackoutOnEstop`（默认）或
 *     主控断链/停演/越界/命中黑屏卡点时立即切换纯黑安全态；
 *  4. **跨窗协议严格校验**：主控窗 ↔ 独立舞台 LED 大屏窗经同源 `BroadcastChannel` 同步，
 *     所有报文须经 `validateStageVideoMessage` 校验协议号、同源 `origin`、安全 `blob:` URL 与数值边界。
 */
import type { VideoTrack } from './showFile.ts';

/** 独立舞台 LED 大屏 BroadcastChannel 通道名 */
export const STAGE_VIDEO_CHANNEL = 'roboatc-stage-video' as const;

/** 主控 ↔ 舞台大屏同步协议标识与版本 */
export const STAGE_VIDEO_PROTOCOL = 'roboatc-stage-video' as const;
export const STAGE_VIDEO_PROTOCOL_VERSION = 1 as const;

/** 主控心跳与大屏断链黑屏保护超时（毫秒） */
export const STAGE_VIDEO_HEARTBEAT_MS = 500;
export const STAGE_VIDEO_TIMEOUT_MS = 2500;

/** 视频播放相对演出主时钟允许的最大漂移阈值（秒；超过即重同步） */
export const VIDEO_DRIFT_RESYNC_THRESHOLD_S = 0.15;
/** 漂移重同步阈值安全下限（秒；防止 0 或负阈值触发高频 seek 抖动） */
export const VIDEO_MIN_RESYNC_THRESHOLD_S = 0.02;

/** 排练视频播放倍率安全边界 */
export const VIDEO_MIN_PLAYBACK_RATE = 0.25;
export const VIDEO_MAX_PLAYBACK_RATE = 2.0;

/** 默认参考帧率（与 showFile.emptyVideoTrack 保持一致） */
export const VIDEO_DEFAULT_FPS = 30;
export const VIDEO_MIN_FPS = 1;
export const VIDEO_MAX_FPS = 240;

/** 元数据安全上限（防损坏/恶意文件导致 OOM 或渲染异常） */
export const VIDEO_MIN_FILE_BYTES = 16;
export const VIDEO_MAX_FILE_BYTES = 4 * 1024 * 1024 * 1024; // 4 GiB
export const VIDEO_MAX_DURATION_S = 6 * 3600; // 6 小时
export const VIDEO_MAX_DIMENSION_PX = 8192; // 最高支持 8K LED 墙
export const VIDEO_MAX_OFFSET_S = 3600;

/** 一等支持视频扩展名（macOS WKWebView / Safari 与 Chromium 均原生支持） */
export const VIDEO_FIRST_CLASS_EXTENSIONS = ['.mp4', '.m4v', '.mov'] as const;
/** 尽力支持视频扩展名（部分环境解码受限，导入时给出提示） */
export const VIDEO_BEST_EFFORT_EXTENSIONS = ['.webm', '.mkv'] as const;
/** 全部支持的本地视频扩展名白名单 */
export const VIDEO_SUPPORTED_EXTENSIONS = [
  ...VIDEO_FIRST_CLASS_EXTENSIONS,
  ...VIDEO_BEST_EFFORT_EXTENSIONS,
] as const;

export type VideoContainerKind = 'mp4' | 'mov' | 'webm' | 'mkv' | 'unknown';
export type VideoSupportTier = 'first-class' | 'best-effort' | 'unsupported';
export type StageVideoFitMode = 'contain' | 'cover';

export type VideoValidationErrorCode =
  | 'empty_filename'
  | 'unsupported_video_format'
  | 'unsupported_mime_type'
  | 'file_too_small'
  | 'file_too_large'
  | 'corrupt_header'
  | 'invalid_duration'
  | 'invalid_dimensions'
  | 'invalid_fps';

/** 视频卡点/字幕区段类别（§10.11） */
export type VideoCueKind = 'marker' | 'blackout' | 'overlay' | 'chapter';

export const VIDEO_CUE_KINDS: readonly VideoCueKind[] = [
  'marker',
  'blackout',
  'overlay',
  'chapter',
] as const;

export function isVideoCueKind(v: unknown): v is VideoCueKind {
  return v === 'marker' || v === 'blackout' || v === 'overlay' || v === 'chapter';
}

export function isStageVideoFitMode(v: unknown): v is StageVideoFitMode {
  return v === 'contain' || v === 'cover';
}

/** 单个视频卡点或区段（atS/endS 均为相对视频文件起点的秒数；演出触发时刻 = atS + offsetS） */
export interface VideoCue {
  id?: string;
  atS: number;
  /** 可选结束时刻（秒，须 > atS；用于 blackout 黑屏窗、overlay 字幕区段、chapter 章节段） */
  endS?: number;
  label: string;
  kind: VideoCueKind;
  /** 可选字幕/叠加显示文案（kind === 'overlay' 时在大屏底部显示，缺省回退 label） */
  text?: string;
  /** 可选来源参考帧号 */
  frame?: number;
}

/** 扩展视频轨配置（完全向后兼容 showFile.ts 旧版 VideoTrack { ref, fps }） */
export interface VideoTrackConfig extends VideoTrack {
  /** 起始偏移（秒，相对演出时钟 0；正值=开演后延迟起播，负值=跳过片头） */
  offsetS: number;
  /** 可选解码后视频总时长（秒） */
  durationS?: number;
  /** 可选视频原始像素宽高 */
  widthPx?: number;
  heightPx?: number;
  /** 急停时是否自动切舞台黑屏（默认 true，安全优先） */
  blackoutOnEstop: boolean;
  /** 停演/空闲态是否自动切舞台黑屏（默认 true） */
  blackoutWhenStopped: boolean;
  /** 舞台 LED 画面适配模式 */
  fitMode: StageVideoFitMode;
  /** 视频卡点与字幕/黑屏/章节区段表 */
  cues: VideoCue[];
}

export function emptyVideoTrackConfig(): VideoTrackConfig {
  return {
    ref: null,
    fps: VIDEO_DEFAULT_FPS,
    offsetS: 0,
    blackoutOnEstop: true,
    blackoutWhenStopped: true,
    fitMode: 'contain',
    cues: [],
  };
}

/** 规范化任意外部/旧版 VideoTrack（兼容仅含 { ref, fps } 的旧工程文件） */
export function normalizeVideoTrackConfig(raw: unknown): VideoTrackConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return emptyVideoTrackConfig();
  }
  const v = raw as Record<string, unknown>;
  const ref = typeof v.ref === 'string' && v.ref.trim() ? v.ref.trim().slice(0, 512) : null;
  const rawFps = typeof v.fps === 'number' && Number.isFinite(v.fps) ? v.fps : VIDEO_DEFAULT_FPS;
  const fps =
    rawFps >= VIDEO_MIN_FPS && rawFps <= VIDEO_MAX_FPS
      ? Number(rawFps.toFixed(3))
      : VIDEO_DEFAULT_FPS;
  const rawOffset = typeof v.offsetS === 'number' && Number.isFinite(v.offsetS) ? v.offsetS : 0;
  const offsetS = Math.max(-VIDEO_MAX_OFFSET_S, Math.min(VIDEO_MAX_OFFSET_S, Number(rawOffset.toFixed(3))));
  const durationS =
    typeof v.durationS === 'number' &&
    Number.isFinite(v.durationS) &&
    v.durationS > 0 &&
    v.durationS <= VIDEO_MAX_DURATION_S
      ? Number(v.durationS.toFixed(3))
      : undefined;
  const widthPx =
    typeof v.widthPx === 'number' &&
    Number.isInteger(v.widthPx) &&
    v.widthPx > 0 &&
    v.widthPx <= VIDEO_MAX_DIMENSION_PX
      ? v.widthPx
      : undefined;
  const heightPx =
    typeof v.heightPx === 'number' &&
    Number.isInteger(v.heightPx) &&
    v.heightPx > 0 &&
    v.heightPx <= VIDEO_MAX_DIMENSION_PX
      ? v.heightPx
      : undefined;
  const blackoutOnEstop = typeof v.blackoutOnEstop === 'boolean' ? v.blackoutOnEstop : true;
  const blackoutWhenStopped = typeof v.blackoutWhenStopped === 'boolean' ? v.blackoutWhenStopped : true;
  const fitMode: StageVideoFitMode = isStageVideoFitMode(v.fitMode) ? v.fitMode : 'contain';

  const cues: VideoCue[] = Array.isArray(v.cues)
    ? v.cues
        .filter((c): c is Record<string, unknown> => {
          if (!c || typeof c !== 'object' || Array.isArray(c)) return false;
          const obj = c as Record<string, unknown>;
          return (
            typeof obj.atS === 'number' &&
            Number.isFinite(obj.atS) &&
            obj.atS >= 0 &&
            obj.atS <= VIDEO_MAX_DURATION_S &&
            typeof obj.label === 'string'
          );
        })
        .map((obj, idx) => {
          const atS = Number((obj.atS as number).toFixed(3));
          const endS =
            typeof obj.endS === 'number' &&
            Number.isFinite(obj.endS) &&
            obj.endS > atS &&
            obj.endS <= VIDEO_MAX_DURATION_S
              ? Number(obj.endS.toFixed(3))
              : undefined;
          const id =
            typeof obj.id === 'string' && obj.id.trim()
              ? obj.id.trim().slice(0, 128)
              : `vcue-${idx + 1}`;
          const label = (obj.label as string).trim().slice(0, 200) || `Cue ${atS.toFixed(2)}s`;
          const kind: VideoCueKind = isVideoCueKind(obj.kind) ? obj.kind : 'marker';
          const text =
            typeof obj.text === 'string' && obj.text.trim()
              ? obj.text.trim().slice(0, 500)
              : undefined;
          const frame =
            typeof obj.frame === 'number' && Number.isInteger(obj.frame) && obj.frame >= 0
              ? obj.frame
              : undefined;
          return {
            id,
            atS,
            ...(endS !== undefined ? { endS } : {}),
            label,
            kind,
            ...(text !== undefined ? { text } : {}),
            ...(frame !== undefined ? { frame } : {}),
          };
        })
        .sort((a, b) => a.atS - b.atS)
    : [];

  return {
    ref,
    fps,
    offsetS,
    ...(durationS !== undefined ? { durationS } : {}),
    ...(widthPx !== undefined ? { widthPx } : {}),
    ...(heightPx !== undefined ? { heightPx } : {}),
    blackoutOnEstop,
    blackoutWhenStopped,
    fitMode,
    cues,
  };
}

/** 降级导出为基础 VideoTrack（兼容旧版 showFile 槽位） */
export function toLegacyVideoTrack(track: VideoTrackConfig): VideoTrack {
  return {
    ref: track.ref,
    fps: track.fps,
  };
}

/* ============================================================
 * 时钟映射、排练倍率与漂移重同步纯函数
 * ============================================================ */

export type VideoTargetPhase = 'before' | 'active' | 'after' | 'invalid';

export interface VideoTargetTime {
  timeS: number;
  inRange: boolean;
  phase: VideoTargetPhase;
}

/** 钳制排练播放倍率到安全范围 [0.25, 2.0]，非有限或 ≤0 回退 1.0 */
export function clampVideoPlaybackRate(speedScale: number): number {
  if (!Number.isFinite(speedScale) || speedScale <= 0) return 1.0;
  return Number(
    Math.max(VIDEO_MIN_PLAYBACK_RATE, Math.min(VIDEO_MAX_PLAYBACK_RATE, speedScale)).toFixed(4),
  );
}

/**
 * 给定演出主时钟（μs）、起始偏移（s）与可选视频时长（s），计算视频播放器应处于的目标位置与区间态。
 *  - `rawS = tShowUs / 1e6 - offsetS`
 *  - 正 `offsetS`：开演后延迟起播（`rawS < 0` 时停在 0s，`inRange=false, phase='before'`）
 *  - 负 `offsetS`：跳过视频片头（`tShowUs=0` 即对应 `-offsetS`）
 *  - 超过 `durationS`：`inRange=false, phase='after'`，停在 `durationS`
 *  - 非有限输入或非法 `durationS`：fail-closed 返回 `{ timeS: 0, inRange: false, phase: 'invalid' }`
 */
export function computeVideoTargetTimeS(
  tShowUs: number,
  offsetS: number,
  durationS?: number,
): VideoTargetTime {
  if (!Number.isFinite(tShowUs) || !Number.isFinite(offsetS)) {
    return { timeS: 0, inRange: false, phase: 'invalid' };
  }
  if (durationS !== undefined) {
    if (!Number.isFinite(durationS) || durationS < 0) {
      return { timeS: 0, inRange: false, phase: 'invalid' };
    }
    if (durationS === 0) {
      return { timeS: 0, inRange: false, phase: 'after' };
    }
  }
  const rawS = tShowUs / 1e6 - offsetS;
  if (rawS < 0) {
    return { timeS: 0, inRange: false, phase: 'before' };
  }
  if (durationS !== undefined && rawS >= durationS) {
    return { timeS: Number(durationS.toFixed(6)), inRange: false, phase: 'after' };
  }
  const cleanS = Number(rawS.toFixed(6));
  return { timeS: cleanS === 0 ? 0 : cleanS, inRange: true, phase: 'active' };
}

/**
 * 结合跨窗通信延迟与排练倍率 `speedScale`，将快照里的基准视频位置外推至当前时刻。
 * `elapsedWallMs` 上限钳制在 2000ms，防止旧报文或系统休眠导致失控外推。
 */
export function projectVideoTargetTimeS(
  baseTargetS: number,
  elapsedWallMs: number,
  speedScale: number,
  playing: boolean,
  durationS?: number,
): VideoTargetTime {
  if (!Number.isFinite(baseTargetS) || baseTargetS < 0) {
    return { timeS: 0, inRange: false, phase: 'invalid' };
  }
  if (durationS !== undefined && (!Number.isFinite(durationS) || durationS <= 0)) {
    return { timeS: 0, inRange: false, phase: 'invalid' };
  }
  if (!playing) {
    if (durationS !== undefined && baseTargetS >= durationS) {
      return { timeS: Number(durationS.toFixed(6)), inRange: false, phase: 'after' };
    }
    return { timeS: Number(baseTargetS.toFixed(6)), inRange: true, phase: 'active' };
  }
  const clampedElapsedS =
    Number.isFinite(elapsedWallMs) && elapsedWallMs > 0
      ? Math.min(2.0, elapsedWallMs / 1000)
      : 0;
  const rate = clampVideoPlaybackRate(speedScale);
  const projectedS = baseTargetS + clampedElapsedS * rate;
  if (durationS !== undefined && projectedS >= durationS) {
    return { timeS: Number(durationS.toFixed(6)), inRange: false, phase: 'after' };
  }
  return { timeS: Number(projectedS.toFixed(6)), inRange: true, phase: 'active' };
}

/**
 * 判断视频当前播放位置与目标位置漂移是否超过重同步阈值。
 * 使用 `1e-9` 浮点容差，保证精确落在边界值 `|actual - target| === threshold` 时不误触发。
 */
export function shouldResyncVideo(
  actualS: number,
  targetS: number,
  thresholdS = VIDEO_DRIFT_RESYNC_THRESHOLD_S,
): boolean {
  if (!Number.isFinite(actualS) || !Number.isFinite(targetS) || !Number.isFinite(thresholdS)) {
    return true;
  }
  const effectiveThreshold = Math.max(VIDEO_MIN_RESYNC_THRESHOLD_S, thresholdS);
  return Math.abs(actualS - targetS) > effectiveThreshold + 1e-9;
}

/** 帧号 → 视频秒数（§10.11 帧精度换算） */
export function videoFrameToTimeS(frame: number, fps = VIDEO_DEFAULT_FPS): number {
  if (!Number.isFinite(frame) || frame < 0 || !Number.isFinite(fps) || fps <= 0) return 0;
  return Number((frame / fps).toFixed(6));
}

/** 视频秒数 → 整数帧号 */
export function videoTimeToFrame(timeS: number, fps = VIDEO_DEFAULT_FPS): number {
  if (!Number.isFinite(timeS) || timeS < 0 || !Number.isFinite(fps) || fps <= 0) return 0;
  return Math.floor(timeS * fps + 1e-9);
}

/** 格式化舞台时间码 `MM:SS:FF`（帧号以 fps 换算） */
export function formatVideoTimecode(timeS: number, fps = VIDEO_DEFAULT_FPS): string {
  const safeS = Number.isFinite(timeS) && timeS > 0 ? timeS : 0;
  const safeFps = Number.isFinite(fps) && fps >= VIDEO_MIN_FPS && fps <= VIDEO_MAX_FPS ? fps : VIDEO_DEFAULT_FPS;
  const totalSec = Math.floor(safeS);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  const frames = Math.min(Math.floor(safeFps) - 1, Math.floor((safeS - totalSec) * safeFps + 1e-9));
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}:${String(Math.max(0, frames)).padStart(2, '0')}`;
}

/* ============================================================
 * 格式 / 扩展名 / 容器魔数头 / 元数据安全校验
 * ============================================================ */

const ALLOWED_VIDEO_MIMES = new Set([
  'video/mp4',
  'video/x-m4v',
  'video/quicktime',
  'video/webm',
  'video/x-matroska',
  'video/matroska',
]);

export function isSupportedVideoFilename(name: string): boolean {
  const lower = name.trim().toLowerCase();
  if (!lower) return false;
  return VIDEO_SUPPORTED_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

function extensionToContainer(name: string): VideoContainerKind {
  const lower = name.trim().toLowerCase();
  if (lower.endsWith('.mp4') || lower.endsWith('.m4v')) return 'mp4';
  if (lower.endsWith('.mov')) return 'mov';
  if (lower.endsWith('.webm')) return 'webm';
  if (lower.endsWith('.mkv')) return 'mkv';
  return 'unknown';
}

function asciiAt(bytes: Uint8Array, offset: number, length: number): string {
  if (bytes.length < offset + length) return '';
  let out = '';
  for (let i = 0; i < length; i++) {
    out += String.fromCharCode(bytes[offset + i]!);
  }
  return out;
}

/**
 * 探测容器头部魔数：
 *  - ISO BMFF（MP4/MOV）：offset 4..7 为 `ftyp` / `moov` / `mdat` / `wide` / `free` / `skip` / `pnot`；
 *    且当为 `ftyp` 且 major brand 为 `qt  ` 时识别为 QuickTime MOV。
 *  - EBML（WebM/MKV）：offset 0..3 为 `1A 45 DF A3`。
 */
export function detectVideoContainerFromBytes(bytes: Uint8Array): VideoContainerKind {
  if (bytes.length < 12) return 'unknown';
  // EBML header: WebM / MKV
  if (
    bytes[0] === 0x1a &&
    bytes[1] === 0x45 &&
    bytes[2] === 0xdf &&
    bytes[3] === 0xa3
  ) {
    // 尝试在已提供头部字节内搜索 DocType（webm vs matroska）
    const ascii = asciiAt(bytes, 0, Math.min(bytes.length, 64)).toLowerCase();
    if (ascii.includes('webm')) return 'webm';
    return 'mkv';
  }
  // ISO BMFF box header: 4-byte size + 4-byte fourcc
  const boxSize =
    (((bytes[0]! << 24) >>> 0) + (bytes[1]! << 16) + (bytes[2]! << 8) + bytes[3]!) >>> 0;
  if (boxSize !== 0 && boxSize !== 1 && boxSize < 8) return 'unknown';
  const boxType = asciiAt(bytes, 4, 4);
  if (boxType === 'ftyp') {
    const brand = asciiAt(bytes, 8, 4);
    if (brand === 'qt  ') return 'mov';
    return 'mp4';
  }
  if (
    boxType === 'moov' ||
    boxType === 'mdat' ||
    boxType === 'wide' ||
    boxType === 'free' ||
    boxType === 'skip' ||
    boxType === 'pnot'
  ) {
    return 'mov';
  }
  return 'unknown';
}

export interface VideoFormatProbeResult {
  ok: boolean;
  container: VideoContainerKind;
  tier: VideoSupportTier;
  warning?: string;
  errorCode?: VideoValidationErrorCode;
  error?: string;
}

/** 探测视频文件名、可选 MIME 类型与可选文件头魔数 */
export function probeVideoFormat(
  filename: string,
  mimeType?: string,
  headerBytes?: Uint8Array,
): VideoFormatProbeResult {
  const trimmed = typeof filename === 'string' ? filename.trim() : '';
  if (!trimmed) {
    return {
      ok: false,
      container: 'unknown',
      tier: 'unsupported',
      errorCode: 'empty_filename',
      error: '视频文件名为空',
    };
  }

  const extContainer = extensionToContainer(trimmed);
  if (extContainer === 'unknown') {
    return {
      ok: false,
      container: 'unknown',
      tier: 'unsupported',
      errorCode: 'unsupported_video_format',
      error: `不支持的视频格式：${trimmed}（支持 MP4 / MOV / WebM / MKV）`,
    };
  }

  const cleanMime = typeof mimeType === 'string' ? mimeType.trim().toLowerCase().split(';')[0] ?? '' : '';
  if (cleanMime && cleanMime !== 'application/octet-stream' && !ALLOWED_VIDEO_MIMES.has(cleanMime)) {
    return {
      ok: false,
      container: 'unknown',
      tier: 'unsupported',
      errorCode: 'unsupported_mime_type',
      error: `不支持的媒体 MIME 类型：${cleanMime}`,
    };
  }

  let finalContainer: VideoContainerKind = extContainer;
  if (headerBytes !== undefined) {
    if (headerBytes.length < VIDEO_MIN_FILE_BYTES) {
      return {
        ok: false,
        container: 'unknown',
        tier: 'unsupported',
        errorCode: 'file_too_small',
        error: `视频文件过小（${headerBytes.length} 字节），疑似空文件或损坏`,
      };
    }
    const magic = detectVideoContainerFromBytes(headerBytes);
    if (magic === 'unknown') {
      return {
        ok: false,
        container: 'unknown',
        tier: 'unsupported',
        errorCode: 'corrupt_header',
        error: `无法识别视频容器魔数头：${trimmed}（文件可能已损坏或非真实视频）`,
      };
    }
    // 防止 EBML 与 ISO BMFF 跨家族伪装（允许 MP4↔MOV 同属 ISO BMFF、WebM↔MKV 同属 EBML）
    const extIsIso = extContainer === 'mp4' || extContainer === 'mov';
    const magicIsIso = magic === 'mp4' || magic === 'mov';
    if (extIsIso !== magicIsIso) {
      return {
        ok: false,
        container: 'unknown',
        tier: 'unsupported',
        errorCode: 'corrupt_header',
        error: `视频扩展名（${extContainer}）与文件头容器（${magic}）不匹配`,
      };
    }
    finalContainer = extContainer === 'webm' && magic === 'mkv' ? 'webm' : magic;
  }

  const tier: VideoSupportTier =
    finalContainer === 'mp4' || finalContainer === 'mov' ? 'first-class' : 'best-effort';
  const warning =
    tier === 'best-effort'
      ? `${finalContainer.toUpperCase()} 在部分 macOS/WKWebView 环境下可能解码受限，正式演出建议转码为 MP4 (H.264)`
      : undefined;

  return {
    ok: true,
    container: finalContainer,
    tier,
    ...(warning ? { warning } : {}),
  };
}

export interface VideoMetadataInput {
  filename: string;
  mimeType?: string;
  sizeBytes?: number;
  durationS?: number;
  widthPx?: number;
  heightPx?: number;
  fps?: number;
  headerBytes?: Uint8Array;
  maxFileBytes?: number;
  maxDurationS?: number;
  maxDimensionPx?: number;
}

export type VideoMetadataValidationResult =
  | {
      ok: true;
      container: VideoContainerKind;
      tier: VideoSupportTier;
      warning?: string;
      normalized: {
        filename: string;
        sizeBytes?: number;
        durationS?: number;
        widthPx?: number;
        heightPx?: number;
        fps?: number;
      };
    }
  | {
      ok: false;
      errorCode: VideoValidationErrorCode;
      error: string;
    };

/**
 * 综合校验导入视频的格式、大小、魔数头与解码元数据（时长/分辨率/帧率）。
 * 任意未知、超大或损坏元数据均返回 `{ ok: false, errorCode, error }`，绝不抛异常崩溃。
 */
export function validateVideoMetadata(raw: unknown): VideoMetadataValidationResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      ok: false,
      errorCode: 'empty_filename',
      error: '视频元数据对象缺失',
    };
  }
  const input = raw as Partial<VideoMetadataInput>;
  const filename = typeof input.filename === 'string' ? input.filename.trim() : '';

  const maxBytes =
    typeof input.maxFileBytes === 'number' && Number.isFinite(input.maxFileBytes) && input.maxFileBytes > 0
      ? input.maxFileBytes
      : VIDEO_MAX_FILE_BYTES;
  const maxDuration =
    typeof input.maxDurationS === 'number' && Number.isFinite(input.maxDurationS) && input.maxDurationS > 0
      ? input.maxDurationS
      : VIDEO_MAX_DURATION_S;
  const maxDim =
    typeof input.maxDimensionPx === 'number' && Number.isFinite(input.maxDimensionPx) && input.maxDimensionPx > 0
      ? input.maxDimensionPx
      : VIDEO_MAX_DIMENSION_PX;

  const probe = probeVideoFormat(filename, input.mimeType, input.headerBytes);
  if (!probe.ok) {
    return {
      ok: false,
      errorCode: probe.errorCode ?? 'unsupported_video_format',
      error: probe.error ?? '视频格式校验失败',
    };
  }

  if (input.sizeBytes !== undefined) {
    if (typeof input.sizeBytes !== 'number' || !Number.isFinite(input.sizeBytes) || input.sizeBytes < VIDEO_MIN_FILE_BYTES) {
      return {
        ok: false,
        errorCode: 'file_too_small',
        error: `视频文件体积非法或过小（${String(input.sizeBytes)} 字节）`,
      };
    }
    if (input.sizeBytes > maxBytes) {
      return {
        ok: false,
        errorCode: 'file_too_large',
        error: `视频文件体积超出上限（${Math.round(input.sizeBytes / (1024 * 1024))} MB > ${Math.round(maxBytes / (1024 * 1024))} MB）`,
      };
    }
  }

  if (input.durationS !== undefined) {
    if (
      typeof input.durationS !== 'number' ||
      !Number.isFinite(input.durationS) ||
      input.durationS <= 0 ||
      input.durationS > maxDuration
    ) {
      return {
        ok: false,
        errorCode: 'invalid_duration',
        error: `视频时长元数据异常（${String(input.durationS)}s，允许 (0, ${maxDuration}s]）`,
      };
    }
  }

  if (input.widthPx !== undefined || input.heightPx !== undefined) {
    const w = input.widthPx;
    const h = input.heightPx;
    const validW = typeof w === 'number' && Number.isFinite(w) && w > 0 && w <= maxDim;
    const validH = typeof h === 'number' && Number.isFinite(h) && h > 0 && h <= maxDim;
    if (!validW || !validH) {
      return {
        ok: false,
        errorCode: 'invalid_dimensions',
        error: `视频分辨率元数据异常（${String(w)}×${String(h)}，单边上限 ${maxDim}px）`,
      };
    }
  }

  if (input.fps !== undefined) {
    if (
      typeof input.fps !== 'number' ||
      !Number.isFinite(input.fps) ||
      input.fps < VIDEO_MIN_FPS ||
      input.fps > VIDEO_MAX_FPS
    ) {
      return {
        ok: false,
        errorCode: 'invalid_fps',
        error: `视频帧率异常（${String(input.fps)} fps，允许 ${VIDEO_MIN_FPS}~${VIDEO_MAX_FPS}）`,
      };
    }
  }

  return {
    ok: true,
    container: probe.container,
    tier: probe.tier,
    ...(probe.warning ? { warning: probe.warning } : {}),
    normalized: {
      filename: filename.slice(0, 512),
      ...(input.sizeBytes !== undefined ? { sizeBytes: Math.round(input.sizeBytes) } : {}),
      ...(input.durationS !== undefined ? { durationS: Number(input.durationS.toFixed(3)) } : {}),
      ...(input.widthPx !== undefined ? { widthPx: Math.round(input.widthPx) } : {}),
      ...(input.heightPx !== undefined ? { heightPx: Math.round(input.heightPx) } : {}),
      ...(input.fps !== undefined ? { fps: Number(input.fps.toFixed(3)) } : {}),
    },
  };
}

/* ============================================================
 * 视频卡点 / 字幕区段（marker / blackout / overlay / chapter）
 * ============================================================ */

/** 视频卡点映射到演出主时钟的起始触发时刻（秒） */
export function videoCueShowTimeS(cue: Pick<VideoCue, 'atS'>, offsetS: number): number {
  return Number((cue.atS + offsetS).toFixed(6));
}

/** 视频区段卡点映射到演出主时钟的结束时刻（秒，无 endS 返回 undefined） */
export function videoCueShowEndS(cue: Pick<VideoCue, 'atS' | 'endS'>, offsetS: number): number | undefined {
  if (cue.endS === undefined || !Number.isFinite(cue.endS) || cue.endS <= cue.atS) return undefined;
  return Number((cue.endS + offsetS).toFixed(6));
}

/**
 * 收集演出时钟从 prevShowS 推进到 nextShowS 区间 `(prevShowS, nextShowS]` 内触发的视频卡点（按演出触发时刻升序）。
 * 时间倒退/静止或非有限输入返回空数组；首帧 `prevShowS < 0` 时包含 `showS = 0` 的首卡点。
 */
export function collectTriggeredVideoCues(
  cues: readonly VideoCue[],
  prevShowS: number,
  nextShowS: number,
  offsetS: number,
): VideoCue[] {
  if (!Number.isFinite(prevShowS) || !Number.isFinite(nextShowS) || !Number.isFinite(offsetS)) {
    return [];
  }
  if (nextShowS < prevShowS) return [];
  const hits: Array<{ cue: VideoCue; showS: number }> = [];
  for (const cue of cues) {
    if (!Number.isFinite(cue.atS)) continue;
    const showS = videoCueShowTimeS(cue, offsetS);
    if (showS > prevShowS && showS <= nextShowS) {
      hits.push({ cue, showS });
    }
  }
  hits.sort((a, b) => a.showS - b.showS);
  return hits.map((h) => h.cue);
}

export interface ActiveVideoCueState {
  /** 当前时刻是否命中视频黑屏区段 */
  blackoutActive: boolean;
  blackoutCue: VideoCue | null;
  /** 当前时刻生效的字幕/叠加区段（按起始时间升序） */
  activeOverlays: VideoCue[];
  /** 当前所处章节 */
  activeChapter: VideoCue | null;
}

/**
 * 计算给定演出时刻 `showTimeS` 下，正在生效的黑屏区段、字幕叠加区段与当前章节。
 *  - `blackout`：有 `endS` 时在 `[atS, endS)` 生效；无 `endS` 时从 `atS` 起持续黑屏至片尾；
 *  - `overlay`：有 `endS` 时在 `[atS, endS)` 生效；无 `endS` 时默认显示 `defaultOverlayDurationS`（3.0s）；
 *  - `chapter`：有 `endS` 时在 `[atS, endS)` 生效；无 `endS` 时从 `atS` 持续至下一章节开始。
 */
export function resolveActiveVideoCueState(
  cues: readonly VideoCue[],
  showTimeS: number,
  offsetS: number,
  opts?: { defaultOverlayDurationS?: number },
): ActiveVideoCueState {
  const empty: ActiveVideoCueState = {
    blackoutActive: false,
    blackoutCue: null,
    activeOverlays: [],
    activeChapter: null,
  };
  if (!Number.isFinite(showTimeS) || !Number.isFinite(offsetS)) return empty;
  const videoS = Number((showTimeS - offsetS).toFixed(6));
  if (videoS < 0) return empty;

  const defaultOverlayDur =
    opts?.defaultOverlayDurationS !== undefined &&
    Number.isFinite(opts.defaultOverlayDurationS) &&
    opts.defaultOverlayDurationS > 0
      ? opts.defaultOverlayDurationS
      : 3.0;

  let blackoutCue: VideoCue | null = null;
  const activeOverlays: VideoCue[] = [];
  const chapters: VideoCue[] = [];

  for (const cue of cues) {
    if (!Number.isFinite(cue.atS)) continue;
    const hasValidEnd = cue.endS !== undefined && Number.isFinite(cue.endS) && cue.endS > cue.atS;
    switch (cue.kind) {
      case 'blackout': {
        const inSpan = hasValidEnd
          ? videoS >= cue.atS && videoS < cue.endS!
          : videoS >= cue.atS;
        if (inSpan && (!blackoutCue || cue.atS >= blackoutCue.atS)) {
          blackoutCue = cue;
        }
        break;
      }
      case 'overlay': {
        const end = hasValidEnd ? cue.endS! : cue.atS + defaultOverlayDur;
        if (videoS >= cue.atS && videoS < end) {
          activeOverlays.push(cue);
        }
        break;
      }
      case 'chapter': {
        chapters.push(cue);
        break;
      }
      case 'marker':
      default:
        break;
    }
  }

  activeOverlays.sort((a, b) => a.atS - b.atS);

  let activeChapter: VideoCue | null = null;
  if (chapters.length > 0) {
    chapters.sort((a, b) => a.atS - b.atS);
    for (let i = 0; i < chapters.length; i++) {
      const ch = chapters[i]!;
      const next = chapters[i + 1];
      const hasValidEnd = ch.endS !== undefined && Number.isFinite(ch.endS) && ch.endS > ch.atS;
      const end = hasValidEnd ? ch.endS! : next ? next.atS : Number.POSITIVE_INFINITY;
      if (videoS >= ch.atS && videoS < end) {
        activeChapter = ch;
      }
    }
  }

  return {
    blackoutActive: blackoutCue !== null,
    blackoutCue,
    activeOverlays,
    activeChapter,
  };
}

/** 不可变新增或更新视频卡点（按 atS 升序） */
export function upsertVideoCue(track: VideoTrackConfig, cue: VideoCue): VideoTrackConfig {
  const atS =
    Number.isFinite(cue.atS) && cue.atS >= 0
      ? Number(Math.min(VIDEO_MAX_DURATION_S, cue.atS).toFixed(3))
      : 0;
  const endS =
    cue.endS !== undefined && Number.isFinite(cue.endS) && cue.endS > atS
      ? Number(Math.min(VIDEO_MAX_DURATION_S, cue.endS).toFixed(3))
      : undefined;
  const label = cue.label.trim().slice(0, 200) || `Cue ${atS.toFixed(2)}s`;
  const id = cue.id?.trim().slice(0, 128) || `vcue-${Math.round(atS * 1000)}-${track.cues.length + 1}`;
  const kind: VideoCueKind = isVideoCueKind(cue.kind) ? cue.kind : 'marker';
  const text = typeof cue.text === 'string' && cue.text.trim() ? cue.text.trim().slice(0, 500) : undefined;
  const frame =
    typeof cue.frame === 'number' && Number.isInteger(cue.frame) && cue.frame >= 0
      ? cue.frame
      : undefined;

  const clean: VideoCue = {
    id,
    atS,
    ...(endS !== undefined ? { endS } : {}),
    label,
    kind,
    ...(text !== undefined ? { text } : {}),
    ...(frame !== undefined ? { frame } : {}),
  };
  const nextCues = track.cues.filter((c) => !(c.id && c.id === id));
  nextCues.push(clean);
  nextCues.sort((a, b) => a.atS - b.atS);
  return { ...track, cues: nextCues };
}

/** 不可变删除视频卡点（支持按 id 或索引删除） */
export function removeVideoCue(track: VideoTrackConfig, indexOrId: number | string): VideoTrackConfig {
  const nextCues =
    typeof indexOrId === 'number'
      ? track.cues.filter((_, idx) => idx !== indexOrId)
      : track.cues.filter((c) => c.id !== indexOrId);
  return { ...track, cues: nextCues };
}

/* ============================================================
 * 舞台 LED 输出安全黑屏与急停联动决策（Fail-Closed）
 * ============================================================ */

export type StageBlackoutReason =
  | 'none'
  | 'estop'
  | 'show-stopped'
  | 'disconnected'
  | 'no-media'
  | 'out-of-range'
  | 'cue-blackout'
  | 'manual-blackout';

export const STAGE_BLACKOUT_REASONS: readonly StageBlackoutReason[] = [
  'none',
  'estop',
  'show-stopped',
  'disconnected',
  'no-media',
  'out-of-range',
  'cue-blackout',
  'manual-blackout',
] as const;

export function isStageBlackoutReason(v: unknown): v is StageBlackoutReason {
  return (
    v === 'none' ||
    v === 'estop' ||
    v === 'show-stopped' ||
    v === 'disconnected' ||
    v === 'no-media' ||
    v === 'out-of-range' ||
    v === 'cue-blackout' ||
    v === 'manual-blackout'
  );
}

export interface StageSafetyInput {
  estopActive: boolean;
  blackoutOnEstop: boolean;
  showActive: boolean;
  playing: boolean;
  blackoutWhenStopped?: boolean;
  hasMedia: boolean;
  inRange: boolean;
  cueBlackout: boolean;
  manualBlackout?: boolean;
  disconnected?: boolean;
}

export interface StageOutputSafetyDecision {
  shouldBlackout: boolean;
  shouldPause: boolean;
  reason: StageBlackoutReason;
}

/**
 * 计算舞台 LED 输出的暂停与黑屏安全态（按严格优先级 fail-closed）：
 *  1. 急停 `estopActive`：任何情况下强制 `shouldPause = true`；若 `blackoutOnEstop` 为真则立刻黑屏；
 *  2. 断链 `disconnected`：强制暂停并黑屏（主窗关闭或心跳超时保护）；
 *  3. 手动黑屏 `manualBlackout`：立刻黑屏；
 *  4. 无媒体 `hasMedia=false`：强制暂停并黑屏；
 *  5. 停演 `showActive=false` 且 `blackoutWhenStopped`：强制暂停并黑屏；
 *  6. 命中黑屏卡点 `cueBlackout`：切黑屏但跟随主时钟推进，区段结束无缝恢复画面；
 *  7. 越界 `inRange=false`（未到 offsetS 或已播完）：暂停并切纯黑（避免定格首尾帧）。
 */
export function evaluateStageOutputSafety(input: StageSafetyInput): StageOutputSafetyDecision {
  if (input.estopActive) {
    if (input.blackoutOnEstop) {
      return { shouldBlackout: true, shouldPause: true, reason: 'estop' };
    }
    // 关闭急停黑屏选项时，急停仍强制暂停视频，并继续检查其他黑屏门禁
    if (input.disconnected) return { shouldBlackout: true, shouldPause: true, reason: 'disconnected' };
    if (input.manualBlackout) return { shouldBlackout: true, shouldPause: true, reason: 'manual-blackout' };
    if (!input.hasMedia) return { shouldBlackout: true, shouldPause: true, reason: 'no-media' };
    if (input.cueBlackout) return { shouldBlackout: true, shouldPause: true, reason: 'cue-blackout' };
    if (!input.inRange) return { shouldBlackout: true, shouldPause: true, reason: 'out-of-range' };
    return { shouldBlackout: false, shouldPause: true, reason: 'none' };
  }

  if (input.disconnected) {
    return { shouldBlackout: true, shouldPause: true, reason: 'disconnected' };
  }
  if (input.manualBlackout) {
    return { shouldBlackout: true, shouldPause: !input.playing, reason: 'manual-blackout' };
  }
  if (!input.hasMedia) {
    return { shouldBlackout: true, shouldPause: true, reason: 'no-media' };
  }
  if (!input.showActive && (input.blackoutWhenStopped ?? true)) {
    return { shouldBlackout: true, shouldPause: true, reason: 'show-stopped' };
  }
  if (input.cueBlackout) {
    return { shouldBlackout: true, shouldPause: !input.playing, reason: 'cue-blackout' };
  }
  if (!input.inRange) {
    return { shouldBlackout: true, shouldPause: true, reason: 'out-of-range' };
  }
  return {
    shouldBlackout: false,
    shouldPause: !input.playing,
    reason: 'none',
  };
}

/* ============================================================
 * 主控窗 ↔ 独立舞台 LED 大屏 BroadcastChannel 同步协议与严格运行时校验
 * ============================================================ */

export interface StageVideoEnvelope {
  protocol: typeof STAGE_VIDEO_PROTOCOL;
  v: typeof STAGE_VIDEO_PROTOCOL_VERSION;
  senderId: string;
  origin: string;
  seq: number;
  sentAtMs: number;
}

export interface StageVideoSyncMessage extends StageVideoEnvelope {
  type: 'stage-sync';
  mediaUrl: string | null;
  mediaRef: string | null;
  tShowUs: number;
  offsetS: number;
  targetTimeS: number;
  durationS: number | null;
  fps: number;
  inRange: boolean;
  showActive: boolean;
  playing: boolean;
  speedScale: number;
  estopActive: boolean;
  blackoutOnEstop: boolean;
  blackoutWhenStopped: boolean;
  manualBlackout: boolean;
  fitMode: StageVideoFitMode;
  muted: boolean;
  volume: number;
  activeOverlayText: string | null;
  activeChapterLabel: string | null;
  cueBlackout: boolean;
}

export interface StageVideoBlackoutMessage extends StageVideoEnvelope {
  type: 'stage-blackout';
  estopActive: boolean;
  reason: StageBlackoutReason;
}

export interface StageVideoHelloMessage extends StageVideoEnvelope {
  type: 'stage-hello';
}

export interface StageVideoGoodbyeMessage extends StageVideoEnvelope {
  type: 'stage-goodbye';
  role: 'master' | 'stage';
}

export interface StageVideoAckMessage extends StageVideoEnvelope {
  type: 'stage-ack';
  actualTimeS: number;
  driftMs: number;
  blackoutActive: boolean;
  fullscreen: boolean;
  mediaReady: boolean;
  error: string | null;
}

export type StageVideoMessage =
  | StageVideoSyncMessage
  | StageVideoBlackoutMessage
  | StageVideoHelloMessage
  | StageVideoGoodbyeMessage
  | StageVideoAckMessage;

export type StageMessageErrorCode =
  | 'not_an_object'
  | 'invalid_protocol'
  | 'unsupported_version'
  | 'invalid_envelope'
  | 'origin_mismatch'
  | 'unknown_type'
  | 'unsafe_media_url'
  | 'invalid_payload';

export type StageVideoMessageValidationResult =
  | { ok: true; message: StageVideoMessage }
  | { ok: false; errorCode: StageMessageErrorCode; error: string };

/** 校验同源安全 `blob:` URL（严禁 `javascript:`、`data:`、`file:`、跨源 `http(s):` 或控制字符） */
export function isSameOriginBlobUrl(url: string, expectedOrigin?: string): boolean {
  if (typeof url !== 'string' || url.length === 0 || url.length > 2048) return false;
  if (/[\s\u0000-\u001f\u007f]/.test(url)) return false;
  if (!url.startsWith('blob:')) return false;

  const rest = url.slice(5);
  if (expectedOrigin !== undefined && expectedOrigin !== '') {
    const expectedPrefix = `${expectedOrigin}/`;
    if (!rest.startsWith(expectedPrefix)) return false;
    return rest.length > expectedPrefix.length;
  }
  // 未提供 expectedOrigin 时仍要求合法格式 blob:<origin>/<id>
  const slashIdx = rest.lastIndexOf('/');
  if (slashIdx <= 0 || slashIdx >= rest.length - 1) return false;
  const embeddedOrigin = rest.slice(0, slashIdx);
  return (
    embeddedOrigin === 'null' ||
    embeddedOrigin.startsWith('http://') ||
    embeddedOrigin.startsWith('https://') ||
    embeddedOrigin.startsWith('tauri://')
  );
}

function isNonEmptyBoundedString(v: unknown, maxLen: number): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= maxLen;
}

function isNullableBoundedString(v: unknown, maxLen: number): v is string | null {
  return v === null || (typeof v === 'string' && v.length <= maxLen);
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

/**
 * 严格运行时校验 BroadcastChannel 收到的舞台视频同步消息。
 * 任何缺失字段、协议不符、非同源、非法 URL 或 NaN/Infinity 越界脏消息均安全拒绝。
 */
export function validateStageVideoMessage(
  raw: unknown,
  opts?: { expectedOrigin?: string },
): StageVideoMessageValidationResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errorCode: 'not_an_object', error: '同步消息不是有效对象' };
  }
  const obj = raw as Record<string, unknown>;

  if (obj.protocol !== STAGE_VIDEO_PROTOCOL) {
    return { ok: false, errorCode: 'invalid_protocol', error: `协议标识不匹配：${String(obj.protocol)}` };
  }
  if (obj.v !== STAGE_VIDEO_PROTOCOL_VERSION) {
    return { ok: false, errorCode: 'unsupported_version', error: `不支持的协议版本：${String(obj.v)}` };
  }
  if (!isNonEmptyBoundedString(obj.senderId, 128)) {
    return { ok: false, errorCode: 'invalid_envelope', error: '缺少合法 senderId' };
  }
  if (!isNonEmptyBoundedString(obj.origin, 512)) {
    return { ok: false, errorCode: 'invalid_envelope', error: '缺少合法 origin' };
  }
  if (opts?.expectedOrigin && obj.origin !== opts.expectedOrigin) {
    return {
      ok: false,
      errorCode: 'origin_mismatch',
      error: `拒绝非同源消息：收到 ${obj.origin}，期望 ${opts.expectedOrigin}`,
    };
  }
  if (!isFiniteNumber(obj.seq) || !Number.isInteger(obj.seq) || obj.seq < 0) {
    return { ok: false, errorCode: 'invalid_envelope', error: '消息序号 seq 非法' };
  }
  if (!isFiniteNumber(obj.sentAtMs) || obj.sentAtMs <= 0) {
    return { ok: false, errorCode: 'invalid_envelope', error: '消息时间戳 sentAtMs 非法' };
  }

  const envelope: StageVideoEnvelope = {
    protocol: STAGE_VIDEO_PROTOCOL,
    v: STAGE_VIDEO_PROTOCOL_VERSION,
    senderId: obj.senderId,
    origin: obj.origin,
    seq: obj.seq,
    sentAtMs: obj.sentAtMs,
  };

  switch (obj.type) {
    case 'stage-hello': {
      return { ok: true, message: { ...envelope, type: 'stage-hello' } };
    }

    case 'stage-goodbye': {
      if (obj.role !== 'master' && obj.role !== 'stage') {
        return { ok: false, errorCode: 'invalid_payload', error: 'stage-goodbye 缺少合法 role' };
      }
      return { ok: true, message: { ...envelope, type: 'stage-goodbye', role: obj.role } };
    }

    case 'stage-blackout': {
      if (typeof obj.estopActive !== 'boolean' || !isStageBlackoutReason(obj.reason)) {
        return { ok: false, errorCode: 'invalid_payload', error: 'stage-blackout 字段非法' };
      }
      return {
        ok: true,
        message: {
          ...envelope,
          type: 'stage-blackout',
          estopActive: obj.estopActive,
          reason: obj.reason,
        },
      };
    }

    case 'stage-ack': {
      if (
        !isFiniteNumber(obj.actualTimeS) ||
        obj.actualTimeS < 0 ||
        obj.actualTimeS > VIDEO_MAX_DURATION_S ||
        !isFiniteNumber(obj.driftMs) ||
        Math.abs(obj.driftMs) > VIDEO_MAX_DURATION_S * 1000 ||
        typeof obj.blackoutActive !== 'boolean' ||
        typeof obj.fullscreen !== 'boolean' ||
        typeof obj.mediaReady !== 'boolean' ||
        !isNullableBoundedString(obj.error, 512)
      ) {
        return { ok: false, errorCode: 'invalid_payload', error: 'stage-ack 遥测字段非法' };
      }
      return {
        ok: true,
        message: {
          ...envelope,
          type: 'stage-ack',
          actualTimeS: obj.actualTimeS,
          driftMs: obj.driftMs,
          blackoutActive: obj.blackoutActive,
          fullscreen: obj.fullscreen,
          mediaReady: obj.mediaReady,
          error: obj.error,
        },
      };
    }

    case 'stage-sync': {
      if (obj.mediaUrl !== null) {
        if (typeof obj.mediaUrl !== 'string' || !isSameOriginBlobUrl(obj.mediaUrl, opts?.expectedOrigin ?? envelope.origin)) {
          return {
            ok: false,
            errorCode: 'unsafe_media_url',
            error: '拒绝非同源或非 blob: 的 mediaUrl',
          };
        }
      }
      if (!isNullableBoundedString(obj.mediaRef, 512)) {
        return { ok: false, errorCode: 'invalid_payload', error: 'mediaRef 非法' };
      }
      if (
        !isFiniteNumber(obj.tShowUs) ||
        Math.abs(obj.tShowUs) > VIDEO_MAX_DURATION_S * 1e6 ||
        !isFiniteNumber(obj.offsetS) ||
        Math.abs(obj.offsetS) > VIDEO_MAX_OFFSET_S ||
        !isFiniteNumber(obj.targetTimeS) ||
        obj.targetTimeS < 0 ||
        obj.targetTimeS > VIDEO_MAX_DURATION_S
      ) {
        return { ok: false, errorCode: 'invalid_payload', error: '视频时钟数值越界或非有限' };
      }
      if (
        obj.durationS !== null &&
        (!isFiniteNumber(obj.durationS) || obj.durationS <= 0 || obj.durationS > VIDEO_MAX_DURATION_S)
      ) {
        return { ok: false, errorCode: 'invalid_payload', error: 'durationS 非法' };
      }
      if (
        !isFiniteNumber(obj.fps) ||
        obj.fps < VIDEO_MIN_FPS ||
        obj.fps > VIDEO_MAX_FPS ||
        !isFiniteNumber(obj.speedScale) ||
        obj.speedScale < VIDEO_MIN_PLAYBACK_RATE ||
        obj.speedScale > VIDEO_MAX_PLAYBACK_RATE ||
        !isFiniteNumber(obj.volume) ||
        obj.volume < 0 ||
        obj.volume > 1
      ) {
        return { ok: false, errorCode: 'invalid_payload', error: 'fps / speedScale / volume 超出合法范围' };
      }
      if (
        typeof obj.inRange !== 'boolean' ||
        typeof obj.showActive !== 'boolean' ||
        typeof obj.playing !== 'boolean' ||
        typeof obj.estopActive !== 'boolean' ||
        typeof obj.blackoutOnEstop !== 'boolean' ||
        typeof obj.blackoutWhenStopped !== 'boolean' ||
        typeof obj.manualBlackout !== 'boolean' ||
        !isStageVideoFitMode(obj.fitMode) ||
        typeof obj.muted !== 'boolean' ||
        !isNullableBoundedString(obj.activeOverlayText, 500) ||
        !isNullableBoundedString(obj.activeChapterLabel, 200) ||
        typeof obj.cueBlackout !== 'boolean'
      ) {
        return { ok: false, errorCode: 'invalid_payload', error: 'stage-sync 状态布尔或文本字段非法' };
      }

      return {
        ok: true,
        message: {
          ...envelope,
          type: 'stage-sync',
          mediaUrl: obj.mediaUrl,
          mediaRef: obj.mediaRef,
          tShowUs: obj.tShowUs,
          offsetS: obj.offsetS,
          targetTimeS: obj.targetTimeS,
          durationS: obj.durationS,
          fps: obj.fps,
          inRange: obj.inRange,
          showActive: obj.showActive,
          playing: obj.playing,
          speedScale: obj.speedScale,
          estopActive: obj.estopActive,
          blackoutOnEstop: obj.blackoutOnEstop,
          blackoutWhenStopped: obj.blackoutWhenStopped,
          manualBlackout: obj.manualBlackout,
          fitMode: obj.fitMode,
          muted: obj.muted,
          volume: obj.volume,
          activeOverlayText: obj.activeOverlayText,
          activeChapterLabel: obj.activeChapterLabel,
          cueBlackout: obj.cueBlackout,
        },
      };
    }

    default:
      return { ok: false, errorCode: 'unknown_type', error: `未知舞台同步消息类型：${String(obj.type)}` };
  }
}
