/**
 * replayMediaSync —— §9.4 录制回放（JSONL / WPILOG）音视频锁相与卡点对齐纯逻辑。
 *
 * 架构与安全不变量：
 *  1. **回放时钟为 master，本地音频/视频为 follower**：统一由 `{ t, playing, rate }` 推导目标位置、
 *     播放倍率、seek 与超阈漂移重同步决策；
 *  2. **兼容 JSONL 与 WPILOG 双回放来源**：同时支持录制单调时钟（`recording` = `replay.t`）与
 *     录制内嵌演出时钟（`show` = `tShowS`）切换对齐；
 *  3. **默认应用内静音、绝不触碰系统音量**：导出 `DEFAULT_REPLAY_MEDIA_MUTED = true`，
 *     消费方仅可操作 `<audio>` / `<video>` 元素自身的 `.muted` / `.volume`；
 *  4. **零 DOM / React 运行时依赖**：纯 TypeScript 模块，可在 Node 单元测试与浏览器控制台共用。
 */
import {
  AUDIO_DRIFT_RESYNC_THRESHOLD_S,
  VIDEO_DRIFT_RESYNC_THRESHOLD_S,
  computeVideoTargetTimeS,
  shouldResyncAudio,
  shouldResyncVideo,
  type AudioCue,
  type VideoCue,
  type VideoTargetPhase,
} from '@roboatc/field-model';

/** 回放音视频默认静音（保护复盘现场与自动化测试，严禁触碰系统音量） */
export const DEFAULT_REPLAY_MEDIA_MUTED = true;

/** 回放媒体播放倍率安全边界（完整覆盖 useReplay 的 0.5× / 1× / 2× / 4× 与彩排 0.25×） */
export const REPLAY_MEDIA_MIN_RATE = 0.25;
export const REPLAY_MEDIA_MAX_RATE = 4.0;

/** 音视频偏移上限（±1 小时，与 VideoTrack 一致） */
export const REPLAY_MAX_OFFSET_S = 3600;

/** 默认漂移重同步阈值（与 live audio/video 同步保持同口径） */
export const REPLAY_AUDIO_DRIFT_THRESHOLD_S = AUDIO_DRIFT_RESYNC_THRESHOLD_S;
export const REPLAY_VIDEO_DRIFT_THRESHOLD_S = VIDEO_DRIFT_RESYNC_THRESHOLD_S;

/** 暂停态手动拖拽/步进时的媒体位置贴合容差（秒） */
export const REPLAY_PAUSED_SEEK_EPSILON_S = 0.03;

export type ReplayClockMode = 'recording' | 'show';
export type ReplayMediaTrackKind = 'audio' | 'video';

export interface ReplayClockInput {
  /** 回放主时钟（秒，对应 JSONL `cursorMs / 1000` 或 WPILOG 相对秒） */
  t: number;
  /** 可选录制内嵌演出时钟（秒，对应 JSONL `tShowAtCursor / 1e6` 或 WPILOG `showClock/s`） */
  tShowS?: number;
  /** 时钟对齐模式：`recording` 按 `t`，`show` 按 `tShowS`（无 `tShowS` 时回退 `t`） */
  clockMode?: ReplayClockMode;
  /** 回放是否处于播放态 */
  playing: boolean;
  /** 回放倍速（如 0.5 / 1 / 2 / 4） */
  rate: number;
  /** 回放总时长（秒） */
  durationS?: number;
}

export interface ReplayMediaTarget {
  timeS: number;
  inRange: boolean;
  phase: VideoTargetPhase;
}

export type ReplaySeekReason =
  | 'none'
  | 'manual-seek'
  | 'paused-scrub'
  | 'drift-resync'
  | 'out-of-range';

export interface ReplayMediaSyncDecision {
  targetTimeS: number;
  inRange: boolean;
  phase: VideoTargetPhase;
  playbackRate: number;
  shouldPlay: boolean;
  shouldSeek: boolean;
  seekReason: ReplaySeekReason;
  driftMs: number;
}

export interface ReplayTrackSyncEvalInput {
  kind: ReplayMediaTrackKind;
  loaded: boolean;
  replayTimeS: number;
  playing: boolean;
  rate: number;
  offsetS: number;
  durationS?: number;
  actualMediaTimeS: number;
  seeked: boolean;
  /** 可选自定义漂移重同步阈值（秒） */
  driftThresholdS?: number;
  /** 是否在 >2× 高倍速回放时适度放宽漂移阈值防止高频 seek 抖动（默认 true） */
  scaleDriftByRate?: boolean;
}

export type ReplayAlignedCueSource = 'audio' | 'video' | 'note';

export interface ReplayAlignedCue {
  id: string;
  source: ReplayAlignedCueSource;
  kind: string;
  label: string;
  /** 映射到当前回放时间轴的触发时刻（秒） */
  replayTimeS: number;
  /** 相对源媒体（或笔记）起点的原始时刻（秒） */
  mediaTimeS: number;
  /** 可选区段结束时刻（映射到回放时间轴，秒） */
  endReplayTimeS?: number;
  payload?: string;
}

export interface ReplayNoteLike {
  tRecMs: number;
  tShowUs: number;
  text: string;
}

/** 钳制回放媒体倍率至 [0.25, 4.0]，非法输入回退 1.0 */
export function clampReplayMediaRate(rate: number): number {
  if (!Number.isFinite(rate) || rate <= 0) return 1.0;
  return Number(
    Math.max(REPLAY_MEDIA_MIN_RATE, Math.min(REPLAY_MEDIA_MAX_RATE, rate)).toFixed(4),
  );
}

/** 钳制音视频偏移量至 [-3600, 3600]（精确到毫秒） */
export function clampReplayOffsetS(offsetS: number): number {
  if (!Number.isFinite(offsetS)) return 0;
  return Number(
    Math.max(-REPLAY_MAX_OFFSET_S, Math.min(REPLAY_MAX_OFFSET_S, offsetS)).toFixed(3),
  );
}

/** 解析当前回放时钟（秒）：按 clockMode 选择录制轴或演出轴，保证非负有限 */
export function resolveReplayClockS(clock: ReplayClockInput): number {
  const mode: ReplayClockMode = clock.clockMode ?? 'recording';
  const candidate =
    mode === 'show' && clock.tShowS !== undefined && Number.isFinite(clock.tShowS)
      ? clock.tShowS
      : clock.t;
  if (!Number.isFinite(candidate) || candidate < 0) return 0;
  return Number(candidate.toFixed(6));
}

/** 从 `useReplay()` 状态快照直接构造 `ReplayClockInput`（100% 对齐 JSONL 回放） */
export function fromReplayControlSnapshot(
  replay: {
    cursorMs: number;
    tShowAtCursor: number;
    playing: boolean;
    speed: number;
    data: { durationMs: number } | null;
  },
  clockMode: ReplayClockMode = 'recording',
): ReplayClockInput {
  return {
    t: Math.max(0, replay.cursorMs / 1000),
    tShowS: Math.max(0, replay.tShowAtCursor / 1e6),
    clockMode,
    playing: Boolean(replay.playing),
    rate: clampReplayMediaRate(replay.speed),
    durationS: replay.data ? Math.max(0, replay.data.durationMs / 1000) : 0,
  };
}

/** 从 WPILOG 回放游标状态构造 `ReplayClockInput`（时间戳 μs + 可选 `showClock/s`） */
export function fromWpilogReplayState(
  state: {
    timestampUs: number;
    startTimestampUs?: number;
    showClockS?: number;
    playing: boolean;
    rate: number;
    durationUs?: number;
  },
  clockMode: ReplayClockMode = 'recording',
): ReplayClockInput {
  const baseUs = Number.isFinite(state.startTimestampUs) ? state.startTimestampUs! : 0;
  const relUs = Number.isFinite(state.timestampUs) ? Math.max(0, state.timestampUs - baseUs) : 0;
  const durS =
    state.durationUs !== undefined && Number.isFinite(state.durationUs) && state.durationUs >= 0
      ? state.durationUs / 1e6
      : undefined;
  return {
    t: Number((relUs / 1e6).toFixed(6)),
    ...(state.showClockS !== undefined && Number.isFinite(state.showClockS)
      ? { tShowS: Math.max(0, state.showClockS) }
      : {}),
    clockMode,
    playing: Boolean(state.playing),
    rate: clampReplayMediaRate(state.rate),
    ...(durS !== undefined ? { durationS: durS } : {}),
  };
}

/**
 * 给定回放主时钟（秒）、轨道偏移（秒）与可选媒体总时长（秒），计算目标播放位置。
 * 与 `@roboatc/field-model` 中 `audioTargetTimeS` / `computeVideoTargetTimeS` 保持严格同式：`rawS = replayTimeS - offsetS`。
 */
export function computeReplayMediaTarget(
  replayTimeS: number,
  offsetS: number,
  durationS?: number,
): ReplayMediaTarget {
  if (!Number.isFinite(replayTimeS) || !Number.isFinite(offsetS)) {
    return { timeS: 0, inRange: false, phase: 'invalid' };
  }
  return computeVideoTargetTimeS(replayTimeS * 1e6, offsetS, durationS);
}

/**
 * 检测两次时钟更新之间是否发生了显式 seek / 拖拽 / 步进跳转。
 *  - 暂停态任意位移 > 0.1ms 均视为拖拽/步进 seek；
 *  - 播放态发生倒退（`next < prev - 0.1ms`）视为回跳 seek；
 *  - 播放态发生超出正常步进容差的前向跳跃（含墙钟参考或默认单帧容差）视为前跳 seek。
 */
export function detectReplaySeek(
  prevClockS: number | null,
  nextClockS: number,
  playing: boolean,
  rate: number,
  elapsedWallMs?: number,
): boolean {
  if (prevClockS === null || !Number.isFinite(prevClockS) || !Number.isFinite(nextClockS)) {
    return false;
  }
  const deltaS = nextClockS - prevClockS;
  if (!playing) {
    return Math.abs(deltaS) > 1e-4;
  }
  if (deltaS < -1e-4) {
    return true;
  }
  const safeRate = clampReplayMediaRate(rate);
  if (elapsedWallMs !== undefined && Number.isFinite(elapsedWallMs) && elapsedWallMs >= 0) {
    const expectedS = (Math.min(elapsedWallMs, 1000) / 1000) * safeRate;
    const toleranceS = Math.max(0.3, 0.25 * safeRate);
    return deltaS > expectedS + toleranceS;
  }
  const fallbackJumpS = Math.max(0.45, 0.35 * safeRate);
  return deltaS > fallbackJumpS;
}

/**
 * 评估单条回放媒体轨（音频或视频）在当前帧的完整锁相决策：
 * 播放/暂停、倍速缩放、seek 贴合与超阈漂移重同步。
 */
export function evaluateReplayMediaTrackSync(
  input: ReplayTrackSyncEvalInput,
): ReplayMediaSyncDecision {
  const playbackRate = clampReplayMediaRate(input.rate);
  const offsetS = clampReplayOffsetS(input.offsetS);
  const target = computeReplayMediaTarget(input.replayTimeS, offsetS, input.durationS);
  const actual = Number.isFinite(input.actualMediaTimeS) ? input.actualMediaTimeS : 0;
  const rawDriftMs = Math.round((actual - target.timeS) * 1000);

  if (!input.loaded || target.phase === 'invalid') {
    return {
      targetTimeS: target.timeS,
      inRange: target.inRange,
      phase: target.phase,
      playbackRate,
      shouldPlay: false,
      shouldSeek: false,
      seekReason: 'none',
      driftMs: 0,
    };
  }

  // 处于媒体起播前（offsetS 延迟）或已播完末尾：强制暂停并贴合边界
  if (!target.inRange) {
    const needEdgeSnap = Math.abs(actual - target.timeS) > REPLAY_PAUSED_SEEK_EPSILON_S;
    return {
      targetTimeS: target.timeS,
      inRange: false,
      phase: target.phase,
      playbackRate,
      shouldPlay: false,
      shouldSeek: needEdgeSnap,
      seekReason: needEdgeSnap ? 'out-of-range' : 'none',
      driftMs: 0,
    };
  }

  // 暂停态：强制暂停，若有拖拽/步进偏差则立即贴合帧
  if (!input.playing) {
    const needScrubSeek =
      input.seeked || Math.abs(actual - target.timeS) > REPLAY_PAUSED_SEEK_EPSILON_S;
    return {
      targetTimeS: target.timeS,
      inRange: true,
      phase: target.phase,
      playbackRate,
      shouldPlay: false,
      shouldSeek: needScrubSeek,
      seekReason: needScrubSeek ? 'paused-scrub' : 'none',
      driftMs: needScrubSeek ? 0 : rawDriftMs,
    };
  }

  // 播放态且检测到显式 seek：立即无条件 seek 锁相
  if (input.seeked) {
    return {
      targetTimeS: target.timeS,
      inRange: true,
      phase: target.phase,
      playbackRate,
      shouldPlay: true,
      shouldSeek: true,
      seekReason: 'manual-seek',
      driftMs: 0,
    };
  }

  // 常规播放态：按漂移阈值判定是否需要自动重同步
  const baseThreshold =
    input.driftThresholdS !== undefined && Number.isFinite(input.driftThresholdS)
      ? input.driftThresholdS
      : input.kind === 'audio'
        ? REPLAY_AUDIO_DRIFT_THRESHOLD_S
        : REPLAY_VIDEO_DRIFT_THRESHOLD_S;
  const effectiveThreshold =
    input.scaleDriftByRate === false
      ? baseThreshold
      : Math.max(baseThreshold, baseThreshold * (playbackRate / 2));

  const drifted =
    input.kind === 'audio'
      ? shouldResyncAudio(actual, target.timeS, effectiveThreshold)
      : shouldResyncVideo(actual, target.timeS, effectiveThreshold);

  return {
    targetTimeS: target.timeS,
    inRange: true,
    phase: target.phase,
    playbackRate,
    shouldPlay: true,
    shouldSeek: drifted,
    seekReason: drifted ? 'drift-resync' : 'none',
    driftMs: drifted ? 0 : rawDriftMs,
  };
}

/** 计算使媒体某时刻对齐当前回放游标所需的 `offsetS`（如一键把音轨起点对齐当前位置） */
export function computeReplayOffsetToAlignCursor(
  replayTimeS: number,
  desiredMediaTimeS = 0,
): number {
  if (!Number.isFinite(replayTimeS) || !Number.isFinite(desiredMediaTimeS)) return 0;
  return clampReplayOffsetS(replayTimeS - desiredMediaTimeS);
}

/**
 * 汇总音频卡点、视频卡点与排练打点笔记，统一映射到当前回放时间轴并按时刻升序排列。
 */
export function buildReplayAlignedCues(opts: {
  audioCues?: readonly AudioCue[];
  audioOffsetS?: number;
  videoCues?: readonly VideoCue[];
  videoOffsetS?: number;
  notes?: readonly ReplayNoteLike[];
  clockMode?: ReplayClockMode;
}): ReplayAlignedCue[] {
  const out: ReplayAlignedCue[] = [];
  const audioOff = clampReplayOffsetS(opts.audioOffsetS ?? 0);
  const videoOff = clampReplayOffsetS(opts.videoOffsetS ?? 0);
  const mode: ReplayClockMode = opts.clockMode ?? 'recording';

  if (opts.audioCues) {
    for (let idx = 0; idx < opts.audioCues.length; idx++) {
      const c = opts.audioCues[idx]!;
      if (!Number.isFinite(c.atS)) continue;
      const replayTimeS = Number((c.atS + audioOff).toFixed(6));
      if (replayTimeS < 0) continue;
      out.push({
        id: c.id?.trim() || `audio-${idx + 1}`,
        source: 'audio',
        kind: c.action ?? 'marker',
        label: c.label,
        replayTimeS,
        mediaTimeS: c.atS,
        ...(c.payload ? { payload: c.payload } : {}),
      });
    }
  }

  if (opts.videoCues) {
    for (let idx = 0; idx < opts.videoCues.length; idx++) {
      const c = opts.videoCues[idx]!;
      if (!Number.isFinite(c.atS)) continue;
      const replayTimeS = Number((c.atS + videoOff).toFixed(6));
      if (replayTimeS < 0) continue;
      const endReplayTimeS =
        c.endS !== undefined && Number.isFinite(c.endS) && c.endS > c.atS
          ? Number((c.endS + videoOff).toFixed(6))
          : undefined;
      out.push({
        id: c.id?.trim() || `video-${idx + 1}`,
        source: 'video',
        kind: c.kind,
        label: c.label,
        replayTimeS,
        mediaTimeS: c.atS,
        ...(endReplayTimeS !== undefined ? { endReplayTimeS } : {}),
        ...(c.text ? { payload: c.text } : {}),
      });
    }
  }

  if (opts.notes) {
    for (let idx = 0; idx < opts.notes.length; idx++) {
      const n = opts.notes[idx]!;
      const rawS = mode === 'show' ? n.tShowUs / 1e6 : n.tRecMs / 1000;
      if (!Number.isFinite(rawS) || rawS < 0) continue;
      out.push({
        id: `note-${idx + 1}`,
        source: 'note',
        kind: 'note',
        label: n.text,
        replayTimeS: Number(rawS.toFixed(6)),
        mediaTimeS: Number(rawS.toFixed(6)),
      });
    }
  }

  out.sort((a, b) => a.replayTimeS - b.replayTimeS || a.id.localeCompare(b.id));
  return out;
}

/** 收集回放时钟从 prevTimeS 推进到 nextTimeS 期间 `(prevTimeS, nextTimeS]` 触发的对齐卡点 */
export function collectReplayTriggeredCues(
  cues: readonly ReplayAlignedCue[],
  prevTimeS: number,
  nextTimeS: number,
): ReplayAlignedCue[] {
  if (!Number.isFinite(prevTimeS) || !Number.isFinite(nextTimeS) || nextTimeS < prevTimeS) {
    return [];
  }
  const hits: ReplayAlignedCue[] = [];
  for (const cue of cues) {
    if (cue.replayTimeS > prevTimeS && cue.replayTimeS <= nextTimeS) {
      hits.push(cue);
    }
  }
  return hits;
}

/** 查找当前回放光标附近（±windowS）或正在生效区段内的对齐卡点，用于复盘面板高亮 */
export function findActiveReplayCues(
  cues: readonly ReplayAlignedCue[],
  replayTimeS: number,
  windowS = 0.25,
): ReplayAlignedCue[] {
  if (!Number.isFinite(replayTimeS) || replayTimeS < 0) return [];
  const half = Math.max(0.05, Number.isFinite(windowS) ? windowS : 0.25);
  return cues.filter((c) => {
    if (c.endReplayTimeS !== undefined) {
      return replayTimeS >= c.replayTimeS && replayTimeS < c.endReplayTimeS;
    }
    return Math.abs(c.replayTimeS - replayTimeS) <= half;
  });
}
