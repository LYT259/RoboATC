/**
 * useReplayMediaSync —— §9.4 录制回放音视频同步复盘 React Hook。
 *
 * 架构与安全不变量：
 *  1. 回放时钟（JSONL / WPILOG 的 `replay.t`、`playing`、`rate`）作为唯一主时钟，
 *     同时驱动本地 `<audio>` 与 `<video>` 锁相（seek、偏移 `offsetS`、倍速缩放、超阈漂移重同步）；
 *  2. 音频与视频默认应用内静音（`DEFAULT_REPLAY_MEDIA_MUTED = true`），仅控制媒体元素自身
 *     `.muted` / `.volume`，严禁触碰操作系统音量；
 *  3. ObjectURL、离屏探测元素与并发导入序号全程托管防泄漏，卸载/清除 100% 释放资源。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  computeWaveformPeaks,
  emptyAudioTrack,
  emptyVideoTrackConfig,
  isSupportedAudioFilename,
  normalizeAudioTrack,
  normalizeVideoTrackConfig,
  validateVideoMetadata,
  type AudioTrack,
  type VideoTrackConfig,
} from '@roboatc/field-model';
import {
  DEFAULT_REPLAY_MEDIA_MUTED,
  buildReplayAlignedCues,
  clampReplayMediaRate,
  clampReplayOffsetS,
  collectReplayTriggeredCues,
  computeReplayOffsetToAlignCursor,
  detectReplaySeek,
  evaluateReplayMediaTrackSync,
  findActiveReplayCues,
  resolveReplayClockS,
  type ReplayAlignedCue,
  type ReplayClockInput,
  type ReplayClockMode,
  type ReplayNoteLike,
} from './replayMediaSync';

export interface ReplayTrackRuntimeState {
  ref: string | null;
  loaded: boolean;
  loading: boolean;
  playing: boolean;
  muted: boolean;
  offsetS: number;
  mediaTimeS: number;
  targetTimeS: number;
  durationS: number;
  driftMs: number;
  resyncCount: number;
  error: string | null;
  warning: string | null;
}

export interface ReplayMediaSyncState {
  clockMode: ReplayClockMode;
  replayTimeS: number;
  playbackRate: number;
  audio: ReplayTrackRuntimeState & { waveformPeaks: number[] };
  video: ReplayTrackRuntimeState & {
    mediaUrl: string | null;
    fps: number;
    widthPx?: number;
    heightPx?: number;
  };
  alignedCues: ReplayAlignedCue[];
  activeCues: ReplayAlignedCue[];
  recentTriggers: ReplayAlignedCue[];
}

export interface ReplayMediaSyncApi extends ReplayMediaSyncState {
  setClockMode: (mode: ReplayClockMode) => void;
  importAudioFile: (file: File) => Promise<string | null>;
  clearAudio: () => void;
  setAudioOffsetS: (offsetS: number) => void;
  alignAudioStartToCursor: () => void;
  setAudioMuted: (muted: boolean) => void;
  attachVideoElement: (el: HTMLVideoElement | null) => void;
  importVideoFile: (file: File) => Promise<string | null>;
  clearVideo: () => void;
  setVideoOffsetS: (offsetS: number) => void;
  alignVideoStartToCursor: () => void;
  setVideoMuted: (muted: boolean) => void;
  forceResync: () => void;
  clearTriggerLog: () => void;
}

export interface UseReplayMediaSyncOptions {
  /** 回放视图是否激活（非激活时强制暂停媒体） */
  active: boolean;
  /** 回放时钟状态（JSONL useReplay 或 WPILOG 回放时钟） */
  clock: ReplayClockInput;
  /** 可选继承当前工程的音轨元数据与卡点 */
  audioTrack?: AudioTrack;
  /** 可选继承当前工程的视频轨元数据与卡点 */
  videoTrack?: VideoTrackConfig;
  /** 可选排练打点笔记 */
  notes?: readonly ReplayNoteLike[];
  /** 回放推进命中对齐卡点回调 */
  onCueTriggered?: (cue: ReplayAlignedCue) => void;
  /** 回放检测到 seek 跳转回调（可联动 OSC 调度器清零去重集合） */
  onSeekDetected?: (replayTimeS: number) => void;
}

const MAX_RECENT_TRIGGERS = 20;

function probeReplayVideoMeta(
  url: string,
  timeoutMs = 5000,
): Promise<{ durationS: number; widthPx: number; heightPx: number }> {
  return new Promise((resolve, reject) => {
    if (typeof document === 'undefined') {
      reject(new Error('video_dom_unavailable'));
      return;
    }
    const probe = document.createElement('video');
    probe.preload = 'metadata';
    probe.muted = true;
    probe.playsInline = true;

    let settled = false;
    const cleanup = () => {
      probe.removeEventListener('loadedmetadata', onLoaded);
      probe.removeEventListener('error', onErr);
      probe.pause();
      probe.removeAttribute('src');
      probe.load();
    };
    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('video_metadata_timeout'));
    }, timeoutMs);

    const onLoaded = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      const out = {
        durationS: probe.duration,
        widthPx: probe.videoWidth,
        heightPx: probe.videoHeight,
      };
      cleanup();
      resolve(out);
    };

    const onErr = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      cleanup();
      reject(new Error('video_decode_error'));
    };

    probe.addEventListener('loadedmetadata', onLoaded);
    probe.addEventListener('error', onErr);
    probe.src = url;
    probe.load();
  });
}

export function useReplayMediaSync(opts: UseReplayMediaSyncOptions): ReplayMediaSyncApi {
  const { active, clock, notes, onCueTriggered, onSeekDetected } = opts;

  const baseAudioTrack = useMemo(
    () => (opts.audioTrack ? normalizeAudioTrack(opts.audioTrack) : emptyAudioTrack()),
    [opts.audioTrack],
  );
  const baseVideoTrack = useMemo(
    () => (opts.videoTrack ? normalizeVideoTrackConfig(opts.videoTrack) : emptyVideoTrackConfig()),
    [opts.videoTrack],
  );

  const [clockMode, setClockModeState] = useState<ReplayClockMode>(clock.clockMode ?? 'recording');
  const [resyncNonce, setResyncNonce] = useState(0);
  const setClockMode = useCallback((mode: ReplayClockMode) => {
    setClockModeState(mode);
    setResyncNonce((n) => n + 1);
  }, []);

  // Audio state（默认静音，不碰系统音量）
  const [audioRefName, setAudioRefName] = useState<string | null>(baseAudioTrack.ref);
  const [audioLoaded, setAudioLoaded] = useState(false);
  const [audioLoading, setAudioLoading] = useState(false);
  const [audioPlaying, setAudioPlaying] = useState(false);
  const [audioMuted, setAudioMutedState] = useState<boolean>(DEFAULT_REPLAY_MEDIA_MUTED);
  const [audioOffsetS, setAudioOffsetState] = useState<number>(baseAudioTrack.offsetS);
  const [audioTimeS, setAudioTimeS] = useState(0);
  const [audioTargetS, setAudioTargetS] = useState(0);
  const [audioDurationS, setAudioDurationS] = useState<number>(baseAudioTrack.durationS ?? 0);
  const [audioDriftMs, setAudioDriftMs] = useState(0);
  const [audioResyncCount, setAudioResyncCount] = useState(0);
  const [audioPeaks, setAudioPeaks] = useState<number[]>([]);
  const [audioError, setAudioError] = useState<string | null>(null);

  // Video state（默认静音，不碰系统音量）
  const [videoRefName, setVideoRefName] = useState<string | null>(baseVideoTrack.ref);
  const [videoMediaUrl, setVideoMediaUrl] = useState<string | null>(null);
  const [videoLoaded, setVideoLoaded] = useState(false);
  const [videoLoading, setVideoLoading] = useState(false);
  const [videoPlaying, setVideoPlaying] = useState(false);
  const [videoMuted, setVideoMutedState] = useState<boolean>(DEFAULT_REPLAY_MEDIA_MUTED);
  const [videoOffsetS, setVideoOffsetState] = useState<number>(baseVideoTrack.offsetS);
  const [videoTimeS, setVideoTimeS] = useState(0);
  const [videoTargetS, setVideoTargetS] = useState(0);
  const [videoDurationS, setVideoDurationS] = useState<number>(baseVideoTrack.durationS ?? 0);
  const [videoWidthPx, setVideoWidthPx] = useState<number | undefined>(baseVideoTrack.widthPx);
  const [videoHeightPx, setVideoHeightPx] = useState<number | undefined>(baseVideoTrack.heightPx);
  const [videoDriftMs, setVideoDriftMs] = useState(0);
  const [videoResyncCount, setVideoResyncCount] = useState(0);
  const [videoError, setVideoError] = useState<string | null>(null);
  const [videoWarning, setVideoWarning] = useState<string | null>(null);
  const [videoEl, setVideoEl] = useState<HTMLVideoElement | null>(null);
  const [videoMetaTick, setVideoMetaTick] = useState(0);

  const [recentTriggers, setRecentTriggers] = useState<ReplayAlignedCue[]>([]);

  const audioElRef = useRef<HTMLAudioElement | null>(null);
  const audioObjectUrlRef = useRef<string | null>(null);
  const videoElRef = useRef<HTMLVideoElement | null>(null);
  const videoObjectUrlRef = useRef<string | null>(null);
  const audioImportGenRef = useRef(0);
  const videoImportGenRef = useRef(0);
  const prevClockSRef = useRef<number | null>(null);
  const prevWallMsRef = useRef<number | null>(null);
  const prevResyncNonceRef = useRef(0);
  const audioMutedRef = useRef(audioMuted);
  audioMutedRef.current = audioMuted;
  const videoMutedRef = useRef(videoMuted);
  videoMutedRef.current = videoMuted;
  const onCueTriggeredRef = useRef(onCueTriggered);
  onCueTriggeredRef.current = onCueTriggered;
  const onSeekDetectedRef = useRef(onSeekDetected);
  onSeekDetectedRef.current = onSeekDetected;

  const replayTimeS = resolveReplayClockS({ ...clock, clockMode });
  const playbackRate = clampReplayMediaRate(clock.rate);

  const alignedCues = useMemo(
    () =>
      buildReplayAlignedCues({
        audioCues: baseAudioTrack.cues,
        audioOffsetS,
        videoCues: baseVideoTrack.cues,
        videoOffsetS,
        notes,
        clockMode,
      }),
    [baseAudioTrack.cues, audioOffsetS, baseVideoTrack.cues, videoOffsetS, notes, clockMode],
  );

  const activeCues = useMemo(
    () => findActiveReplayCues(alignedCues, replayTimeS, 0.25),
    [alignedCues, replayTimeS],
  );

  // 初始化隐藏 HTMLAudioElement 并在卸载时彻底释放音频与视频 ObjectURL
  useEffect(() => {
    let el: HTMLAudioElement | null = null;
    const onLoadedMeta = () => {
      if (el && Number.isFinite(el.duration) && el.duration > 0) {
        setAudioDurationS(el.duration);
      }
      setAudioLoaded(true);
    };
    const onPlay = () => setAudioPlaying(true);
    const onPause = () => setAudioPlaying(false);
    const onEnded = () => setAudioPlaying(false);
    const onError = () => {
      setAudioPlaying(false);
      setAudioError('audio_decode_error');
    };

    if (typeof Audio !== 'undefined') {
      el = new Audio();
      el.preload = 'auto';
      el.muted = audioMutedRef.current;
      audioElRef.current = el;
      el.addEventListener('loadedmetadata', onLoadedMeta);
      el.addEventListener('play', onPlay);
      el.addEventListener('pause', onPause);
      el.addEventListener('ended', onEnded);
      el.addEventListener('error', onError);
    }

    return () => {
      audioImportGenRef.current += 1;
      videoImportGenRef.current += 1;
      if (el) {
        el.pause();
        el.removeEventListener('loadedmetadata', onLoadedMeta);
        el.removeEventListener('play', onPlay);
        el.removeEventListener('pause', onPause);
        el.removeEventListener('ended', onEnded);
        el.removeEventListener('error', onError);
        el.src = '';
        audioElRef.current = null;
      }
      if (audioObjectUrlRef.current) {
        URL.revokeObjectURL(audioObjectUrlRef.current);
        audioObjectUrlRef.current = null;
      }
      if (videoObjectUrlRef.current) {
        URL.revokeObjectURL(videoObjectUrlRef.current);
        videoObjectUrlRef.current = null;
      }
    };
  }, []);

  // 应用内音频静音同步（绝不改系统音量）
  useEffect(() => {
    if (audioElRef.current) {
      audioElRef.current.muted = audioMuted;
    }
  }, [audioMuted]);

  // 应用内视频静音同步（绝不改系统音量）
  useEffect(() => {
    if (videoElRef.current) {
      videoElRef.current.muted = videoMuted;
    }
  }, [videoMuted]);

  // 绑定视频事件监听器
  useEffect(() => {
    const el = videoEl;
    if (!el) return;
    const onLoadedMeta = () => {
      setVideoMetaTick((n) => n + 1);
      setResyncNonce((n) => n + 1);
    };
    const onPlay = () => setVideoPlaying(true);
    const onPause = () => setVideoPlaying(false);
    const onEnded = () => setVideoPlaying(false);
    const onError = () => {
      setVideoPlaying(false);
      setVideoLoaded(false);
      setVideoError('video_decode_error');
    };
    el.addEventListener('loadedmetadata', onLoadedMeta);
    el.addEventListener('play', onPlay);
    el.addEventListener('pause', onPause);
    el.addEventListener('ended', onEnded);
    el.addEventListener('error', onError);
    return () => {
      el.removeEventListener('loadedmetadata', onLoadedMeta);
      el.removeEventListener('play', onPlay);
      el.removeEventListener('pause', onPause);
      el.removeEventListener('ended', onEnded);
      el.removeEventListener('error', onError);
    };
  }, [videoEl, videoMediaUrl]);

  const attachVideoElement = useCallback((el: HTMLVideoElement | null) => {
    const prev = videoElRef.current;
    if (prev === el) return;
    if (prev) prev.pause();
    videoElRef.current = el;
    setVideoEl(el);
    if (!el) return;
    el.playsInline = true;
    el.preload = 'auto';
    el.muted = videoMutedRef.current;
    if (videoObjectUrlRef.current && el.src !== videoObjectUrlRef.current) {
      el.src = videoObjectUrlRef.current;
      el.load();
    }
  }, []);

  const importAudioFile = useCallback(async (file: File): Promise<string | null> => {
    const gen = ++audioImportGenRef.current;
    if (!isSupportedAudioFilename(file.name)) {
      const msg = `unsupported_audio_format:${file.name}`;
      setAudioError(msg);
      return msg;
    }
    setAudioError(null);
    setAudioLoading(true);

    let buf: ArrayBuffer;
    try {
      buf = await file.arrayBuffer();
      if (buf.byteLength < 16) {
        if (gen !== audioImportGenRef.current) return null;
        setAudioLoading(false);
        const msg = 'empty_or_corrupt_audio_file';
        setAudioError(msg);
        return msg;
      }
    } catch (err) {
      if (gen !== audioImportGenRef.current) return null;
      setAudioLoading(false);
      const msg = err instanceof Error ? err.message : String(err);
      setAudioError(msg);
      return msg;
    }

    if (gen !== audioImportGenRef.current) return null;

    let decodedDuration = 0;
    let peaks: number[] = [];
    try {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (AudioCtx) {
        const ctx = new AudioCtx();
        try {
          const decoded = await ctx.decodeAudioData(buf.slice(0));
          decodedDuration = Number.isFinite(decoded.duration) ? decoded.duration : 0;
          peaks = computeWaveformPeaks(decoded.getChannelData(0), 160);
        } finally {
          void ctx.close().catch(() => {});
        }
      }
    } catch {
      peaks = new Array(160).fill(0.25);
    }

    if (gen !== audioImportGenRef.current) return null;

    const url = URL.createObjectURL(file);
    const oldUrl = audioObjectUrlRef.current;
    audioObjectUrlRef.current = url;
    if (oldUrl && oldUrl !== url) URL.revokeObjectURL(oldUrl);

    const el = audioElRef.current;
    if (el) {
      el.pause();
      el.src = url;
      el.muted = audioMutedRef.current;
      el.load();
    }

    setAudioRefName(file.name);
    setAudioPeaks(peaks);
    if (decodedDuration > 0) setAudioDurationS(decodedDuration);
    setAudioLoaded(true);
    setAudioLoading(false);
    setAudioResyncCount(0);
    setAudioDriftMs(0);
    setResyncNonce((n) => n + 1);
    return null;
  }, []);

  const clearAudio = useCallback(() => {
    audioImportGenRef.current += 1;
    const el = audioElRef.current;
    if (el) {
      el.pause();
      el.src = '';
    }
    if (audioObjectUrlRef.current) {
      URL.revokeObjectURL(audioObjectUrlRef.current);
      audioObjectUrlRef.current = null;
    }
    setAudioRefName(null);
    setAudioLoaded(false);
    setAudioLoading(false);
    setAudioPlaying(false);
    setAudioPeaks([]);
    setAudioDurationS(0);
    setAudioTimeS(0);
    setAudioTargetS(0);
    setAudioDriftMs(0);
    setAudioResyncCount(0);
    setAudioError(null);
  }, []);

  const importVideoFile = useCallback(async (file: File): Promise<string | null> => {
    const gen = ++videoImportGenRef.current;
    setVideoError(null);
    setVideoWarning(null);
    setVideoLoading(true);

    let headerBytes: Uint8Array;
    try {
      const sliceBuf = await file.slice(0, 64).arrayBuffer();
      headerBytes = new Uint8Array(sliceBuf);
    } catch (err) {
      if (gen !== videoImportGenRef.current) return null;
      setVideoLoading(false);
      const msg = `video_read_error:${err instanceof Error ? err.message : String(err)}`;
      setVideoError(msg);
      return msg;
    }

    if (gen !== videoImportGenRef.current) return null;

    const pre = validateVideoMetadata({
      filename: file.name,
      mimeType: file.type,
      sizeBytes: file.size,
      headerBytes,
    });
    if (!pre.ok) {
      setVideoLoading(false);
      const msg = `${pre.errorCode}:${pre.error}`;
      setVideoError(msg);
      return msg;
    }

    const candidateUrl = URL.createObjectURL(file);
    let probed: { durationS: number; widthPx: number; heightPx: number };
    try {
      probed = await probeReplayVideoMeta(candidateUrl);
    } catch (err) {
      URL.revokeObjectURL(candidateUrl);
      if (gen !== videoImportGenRef.current) return null;
      setVideoLoading(false);
      const msg = err instanceof Error ? err.message : 'video_decode_error';
      setVideoError(msg);
      return msg;
    }

    if (gen !== videoImportGenRef.current) {
      URL.revokeObjectURL(candidateUrl);
      return null;
    }

    const post = validateVideoMetadata({
      filename: file.name,
      mimeType: file.type,
      sizeBytes: file.size,
      durationS: probed.durationS,
      widthPx: probed.widthPx,
      heightPx: probed.heightPx,
    });
    if (!post.ok) {
      URL.revokeObjectURL(candidateUrl);
      setVideoLoading(false);
      const msg = `${post.errorCode}:${post.error}`;
      setVideoError(msg);
      return msg;
    }

    const oldUrl = videoObjectUrlRef.current;
    videoObjectUrlRef.current = candidateUrl;
    if (oldUrl && oldUrl !== candidateUrl) URL.revokeObjectURL(oldUrl);

    const el = videoElRef.current;
    if (el) {
      el.pause();
      el.src = candidateUrl;
      el.muted = videoMutedRef.current;
      el.load();
    }

    setVideoRefName(file.name);
    setVideoMediaUrl(candidateUrl);
    setVideoDurationS(post.normalized.durationS ?? probed.durationS);
    setVideoWidthPx(post.normalized.widthPx);
    setVideoHeightPx(post.normalized.heightPx);
    setVideoWarning(post.warning ?? null);
    setVideoLoaded(true);
    setVideoLoading(false);
    setVideoResyncCount(0);
    setVideoDriftMs(0);
    setResyncNonce((n) => n + 1);
    return null;
  }, []);

  const clearVideo = useCallback(() => {
    videoImportGenRef.current += 1;
    const el = videoElRef.current;
    if (el) {
      el.pause();
      el.removeAttribute('src');
      el.load();
    }
    if (videoObjectUrlRef.current) {
      URL.revokeObjectURL(videoObjectUrlRef.current);
      videoObjectUrlRef.current = null;
    }
    setVideoRefName(null);
    setVideoMediaUrl(null);
    setVideoLoaded(false);
    setVideoLoading(false);
    setVideoPlaying(false);
    setVideoDurationS(0);
    setVideoWidthPx(undefined);
    setVideoHeightPx(undefined);
    setVideoTimeS(0);
    setVideoTargetS(0);
    setVideoDriftMs(0);
    setVideoResyncCount(0);
    setVideoError(null);
    setVideoWarning(null);
  }, []);

  const setAudioOffsetS = useCallback((offsetS: number) => {
    setAudioOffsetState(clampReplayOffsetS(offsetS));
    setResyncNonce((n) => n + 1);
  }, []);

  const setVideoOffsetS = useCallback((offsetS: number) => {
    setVideoOffsetState(clampReplayOffsetS(offsetS));
    setResyncNonce((n) => n + 1);
  }, []);

  const alignAudioStartToCursor = useCallback(() => {
    setAudioOffsetState(computeReplayOffsetToAlignCursor(replayTimeS, 0));
    setResyncNonce((n) => n + 1);
  }, [replayTimeS]);

  const alignVideoStartToCursor = useCallback(() => {
    setVideoOffsetState(computeReplayOffsetToAlignCursor(replayTimeS, 0));
    setResyncNonce((n) => n + 1);
  }, [replayTimeS]);

  const forceResync = useCallback(() => {
    setResyncNonce((n) => n + 1);
  }, []);

  const clearTriggerLog = useCallback(() => {
    setRecentTriggers([]);
  }, []);

  // 主从锁相核心 Effect：回放时钟驱动音频 + 视频双轨 + 对齐卡点触发
  useEffect(() => {
    const nowWallMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const prevS = prevClockSRef.current;
    const prevWall = prevWallMsRef.current;
    const elapsedWallMs = prevWall !== null ? Math.max(0, nowWallMs - prevWall) : undefined;
    const manualForced = resyncNonce !== prevResyncNonceRef.current;
    prevResyncNonceRef.current = resyncNonce;

    const effectivePlaying = active && clock.playing;
    const seeked =
      manualForced || detectReplaySeek(prevS, replayTimeS, effectivePlaying, playbackRate, elapsedWallMs);

    if (seeked && !manualForced) {
      onSeekDetectedRef.current?.(replayTimeS);
    }

    // 1. 对齐卡点推进触发（仅播放且未回跳时触发）
    if (!active) {
      prevClockSRef.current = null;
    } else if (effectivePlaying && !seeked) {
      const fromS = prevS === null ? -1e-6 : prevS;
      const fired = collectReplayTriggeredCues(alignedCues, fromS, replayTimeS);
      if (fired.length > 0) {
        setRecentTriggers((prev) => [...fired.slice().reverse(), ...prev].slice(0, MAX_RECENT_TRIGGERS));
        for (const cue of fired) {
          onCueTriggeredRef.current?.(cue);
        }
      }
      prevClockSRef.current = replayTimeS;
    } else {
      prevClockSRef.current = replayTimeS <= 0 ? -1e-6 : replayTimeS;
    }
    prevWallMsRef.current = nowWallMs;

    // 2. 驱动本地 <audio>
    const aEl = audioElRef.current;
    const aActual = aEl && Number.isFinite(aEl.currentTime) ? aEl.currentTime : 0;
    const aDecision = evaluateReplayMediaTrackSync({
      kind: 'audio',
      loaded: audioLoaded && aEl !== null,
      replayTimeS,
      playing: effectivePlaying,
      rate: playbackRate,
      offsetS: audioOffsetS,
      durationS: audioDurationS > 0 ? audioDurationS : undefined,
      actualMediaTimeS: aActual,
      seeked,
    });
    setAudioTargetS(aDecision.targetTimeS);

    if (aEl && audioLoaded) {
      if (Math.abs(aEl.playbackRate - aDecision.playbackRate) > 1e-3) {
        aEl.playbackRate = aDecision.playbackRate;
      }
      if (aDecision.shouldSeek) {
        try {
          aEl.currentTime = aDecision.targetTimeS;
          if (aDecision.seekReason === 'drift-resync') {
            setAudioResyncCount((c) => c + 1);
          }
          setAudioTimeS(aDecision.targetTimeS);
          setAudioDriftMs(0);
        } catch {
          setAudioTimeS(aActual);
          setAudioDriftMs(aDecision.driftMs);
        }
      } else {
        setAudioTimeS(aActual);
        setAudioDriftMs(aDecision.driftMs);
      }

      if (aDecision.shouldPlay) {
        if (aEl.paused) {
          void aEl.play().catch(() => {
            /* 自动播放策略受限时保持安全静默 */
          });
        }
      } else if (!aEl.paused) {
        aEl.pause();
      }
    } else {
      setAudioTimeS(aDecision.targetTimeS);
      setAudioDriftMs(0);
    }

    // 3. 驱动本地 <video>
    const vEl = videoElRef.current;
    const vActual = vEl && Number.isFinite(vEl.currentTime) ? vEl.currentTime : 0;
    const vDecision = evaluateReplayMediaTrackSync({
      kind: 'video',
      loaded: videoLoaded && vEl !== null,
      replayTimeS,
      playing: effectivePlaying,
      rate: playbackRate,
      offsetS: videoOffsetS,
      durationS: videoDurationS > 0 ? videoDurationS : undefined,
      actualMediaTimeS: vActual,
      seeked,
    });
    setVideoTargetS(vDecision.targetTimeS);

    if (vEl && videoLoaded) {
      if (Math.abs(vEl.playbackRate - vDecision.playbackRate) > 1e-3) {
        vEl.playbackRate = vDecision.playbackRate;
      }
      if (vDecision.shouldSeek) {
        try {
          vEl.currentTime = vDecision.targetTimeS;
          if (vDecision.seekReason === 'drift-resync') {
            setVideoResyncCount((c) => c + 1);
          }
          setVideoTimeS(vDecision.targetTimeS);
          setVideoDriftMs(0);
        } catch {
          setVideoTimeS(vActual);
          setVideoDriftMs(vDecision.driftMs);
        }
      } else {
        setVideoTimeS(vActual);
        setVideoDriftMs(vDecision.driftMs);
      }

      if (vDecision.shouldPlay) {
        if (vEl.paused) {
          void vEl.play().catch(() => {
            /* 自动播放策略受限时保持安全静默 */
          });
        }
      } else if (!vEl.paused) {
        vEl.pause();
      }
    } else {
      setVideoTimeS(vDecision.targetTimeS);
      setVideoDriftMs(0);
    }
  }, [
    active,
    alignedCues,
    audioDurationS,
    audioLoaded,
    audioOffsetS,
    clock.playing,
    playbackRate,
    replayTimeS,
    resyncNonce,
    videoDurationS,
    videoLoaded,
    videoMetaTick,
    videoOffsetS,
  ]);

  return {
    clockMode,
    replayTimeS,
    playbackRate,
    audio: {
      ref: audioRefName,
      loaded: audioLoaded,
      loading: audioLoading,
      playing: audioPlaying,
      muted: audioMuted,
      offsetS: audioOffsetS,
      mediaTimeS: audioTimeS,
      targetTimeS: audioTargetS,
      durationS: audioDurationS,
      driftMs: audioDriftMs,
      resyncCount: audioResyncCount,
      waveformPeaks: audioPeaks,
      error: audioError,
      warning: null,
    },
    video: {
      ref: videoRefName,
      mediaUrl: videoMediaUrl,
      loaded: videoLoaded,
      loading: videoLoading,
      playing: videoPlaying,
      muted: videoMuted,
      offsetS: videoOffsetS,
      mediaTimeS: videoTimeS,
      targetTimeS: videoTargetS,
      durationS: videoDurationS,
      fps: baseVideoTrack.fps,
      widthPx: videoWidthPx,
      heightPx: videoHeightPx,
      driftMs: videoDriftMs,
      resyncCount: videoResyncCount,
      error: videoError,
      warning: videoWarning,
    },
    alignedCues,
    activeCues,
    recentTriggers,
    setClockMode,
    importAudioFile,
    clearAudio,
    setAudioOffsetS,
    alignAudioStartToCursor,
    setAudioMuted: setAudioMutedState,
    attachVideoElement,
    importVideoFile,
    clearVideo,
    setVideoOffsetS,
    alignVideoStartToCursor,
    setVideoMuted: setVideoMutedState,
    forceResync,
    clearTriggerLog,
  };
}
