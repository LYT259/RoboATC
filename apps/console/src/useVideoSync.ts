/**
 * useVideoSync —— §10.11 真实本地视频导入、演出主时钟同步与独立舞台 LED 大屏输出 Hook。
 *
 * 架构与安全不变量：
 *  1. **演出时钟为 master，视频播放为 follower**：跟随 `useShow` / 仿真预演的
 *     `tShowUs` + `offsetS` + 排练倍率 `speedScale`，漂移超阈值自动重同步；
 *  2. **本地视频安全导入与 ObjectURL 生命周期**：
 *     - 支持 MP4 / MOV / WebM / MKV，导入前先校验扩展名、MIME、体积与容器魔数头；
 *     - 元数据探测拒绝损坏流或超大异常分辨率/时长，返回明确错误绝不崩溃；
 *     - 替换、清空与组件卸载时自动 `URL.revokeObjectURL` 彻底释放内存；
 *  3. **应用内默认静音/音量独立控制**：绝不触碰操作系统音量，默认应用内静音（`muted = true`）；
 *  4. **急停联动与舞台 LED 独立大屏**：
 *     - 急停（`estopActive`）立即暂停预览视频并广播紧急停演/黑屏报文，绝不自动续播；
 *     - 经 `BroadcastChannel('roboatc-stage-video')` + `window.open('?stageVideo=1')`
 *       同步独立无边框舞台 LED 大屏窗口，同源安全校验并内置心跳/关闭即黑屏保护。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  STAGE_VIDEO_CHANNEL,
  STAGE_VIDEO_HEARTBEAT_MS,
  STAGE_VIDEO_PROTOCOL,
  STAGE_VIDEO_PROTOCOL_VERSION,
  STAGE_VIDEO_TIMEOUT_MS,
  VIDEO_MAX_OFFSET_S,
  clampVideoPlaybackRate,
  collectTriggeredVideoCues,
  computeVideoTargetTimeS,
  emptyVideoTrackConfig,
  evaluateStageOutputSafety,
  normalizeVideoTrackConfig,
  removeVideoCue,
  resolveActiveVideoCueState,
  shouldResyncVideo,
  upsertVideoCue,
  validateStageVideoMessage,
  validateVideoMetadata,
  videoCueShowTimeS,
  type ActiveVideoCueState,
  type StageBlackoutReason,
  type StageOutputSafetyDecision,
  type StageVideoBlackoutMessage,
  type StageVideoFitMode,
  type StageVideoGoodbyeMessage,
  type StageVideoSyncMessage,
  type VideoContainerKind,
  type VideoCue,
  type VideoTrackConfig,
} from '@roboatc/field-model/src/videoTrack.ts';
import { persistedSet } from './appStorage';

const VIDEO_TRACK_STORAGE_KEY = 'roboatc.video.track.v1';
const VIDEO_MUTE_STORAGE_KEY = 'roboatc.video.muted';
const VIDEO_VOLUME_STORAGE_KEY = 'roboatc.video.volume';

export interface TriggeredVideoCueEvent {
  seq: number;
  cue: VideoCue;
  showTimeS: number;
  videoTimeS: number;
  triggeredAtMs: number;
}

export interface StageWindowStatus {
  open: boolean;
  connected: boolean;
  fullscreen: boolean;
  blackoutActive: boolean;
  driftMs: number;
  actualTimeS: number;
  mediaReady: boolean;
  error: string | null;
  lastAckAtMs: number | null;
  rejectedMessages: number;
}

export interface VideoSyncState {
  track: VideoTrackConfig;
  mediaUrl: string | null;
  container: VideoContainerKind;
  /** 本地视频文件已导入并完成元数据校验就绪 */
  loaded: boolean;
  loading: boolean;
  playing: boolean;
  muted: boolean;
  /** 应用内音量 [0, 1]（绝不修改系统音量） */
  volume: number;
  videoTimeS: number;
  targetTimeS: number;
  durationS: number;
  playbackRate: number;
  driftMs: number;
  resyncCount: number;
  manualBlackout: boolean;
  safety: StageOutputSafetyDecision;
  activeCues: ActiveVideoCueState;
  warning: string | null;
  error: string | null;
  recentTriggers: TriggeredVideoCueEvent[];
  lastTriggeredCue: TriggeredVideoCueEvent | null;
  stage: StageWindowStatus;
}

export interface VideoSyncApi extends VideoSyncState {
  /** 绑定小窗预览 `<video>` 元素（传 null 解绑） */
  attachPreviewVideo: (el: HTMLVideoElement | null) => void;
  importFile: (file: File) => Promise<string | null>;
  clearVideo: () => void;
  setRefText: (ref: string) => void;
  setOffsetS: (offsetS: number) => void;
  setFps: (fps: number) => void;
  setMuted: (muted: boolean) => void;
  setVolume: (volume: number) => void;
  setBlackoutOnEstop: (enabled: boolean) => void;
  setBlackoutWhenStopped: (enabled: boolean) => void;
  setManualBlackout: (enabled: boolean) => void;
  setFitMode: (fitMode: StageVideoFitMode) => void;
  addCue: (cue: VideoCue) => void;
  deleteCue: (indexOrId: number | string) => void;
  replaceTrack: (next: unknown) => void;
  clearTriggerLog: () => void;
  openStageWindow: () => boolean;
  closeStageWindow: () => void;
}

export interface UseVideoSyncOptions {
  active: boolean;
  playing: boolean;
  /** 演出主时钟（微秒）；若未传则回退 `tShowSeconds * 1e6` */
  tShowUs?: number;
  /** 演出主时钟（秒，兼容 useAudioSync 风格） */
  tShowSeconds?: number;
  /** 排练速度倍率（0.25×~2.0×） */
  speedScale: number;
  /** 全场急停态：为真时强制暂停视频，开启 blackoutOnEstop 时立即舞台黑屏 */
  estopActive: boolean;
  onCueTriggered?: (ev: TriggeredVideoCueEvent) => void;
}

function loadInitialTrack(): VideoTrackConfig {
  try {
    const raw = localStorage.getItem(VIDEO_TRACK_STORAGE_KEY);
    if (raw) return normalizeVideoTrackConfig(JSON.parse(raw));
  } catch {
    /* 损坏持久化静默回退空轨 */
  }
  return emptyVideoTrackConfig();
}

function loadInitialMuted(): boolean {
  try {
    if (typeof window !== 'undefined') {
      const sp = new URLSearchParams(window.location.search);
      if (
        sp.get('muteVideo') === '1' ||
        sp.get('muteVideo') === 'true' ||
        sp.get('muteAudio') === '1' ||
        sp.get('muteAudio') === 'true'
      ) {
        return true;
      }
    }
    const stored = localStorage.getItem(VIDEO_MUTE_STORAGE_KEY);
    if (stored === 'off') return false;
    // 默认应用内静音（保护排练与自动化测试，绝不触碰系统音量）
    return true;
  } catch {
    return true;
  }
}

function loadInitialVolume(): number {
  try {
    const raw = localStorage.getItem(VIDEO_VOLUME_STORAGE_KEY);
    if (raw !== null) {
      const n = Number(raw);
      if (Number.isFinite(n) && n >= 0 && n <= 1) return Number(n.toFixed(2));
    }
  } catch {
    /* ignore */
  }
  return 0.8;
}

function getWindowOrigin(): string {
  if (typeof window === 'undefined') return 'http://localhost';
  return window.location.origin || 'null';
}

function makeSenderId(): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `master-${Date.now().toString(36)}-${rand}`;
}

function buildStageWindowUrl(muted: boolean): string {
  if (typeof window === 'undefined') return '?stageVideo=1';
  const url = new URL(window.location.href);
  url.searchParams.set('stageVideo', '1');
  if (muted) url.searchParams.set('muteVideo', '1');
  else url.searchParams.delete('muteVideo');
  return url.toString();
}

/** 用离屏临时 `<video>` 探测解码元数据，提前捕获损坏视频流与异常分辨率/时长 */
function probeVideoElementMetadata(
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
      const durationS = probe.duration;
      const widthPx = probe.videoWidth;
      const heightPx = probe.videoHeight;
      cleanup();
      resolve({ durationS, widthPx, heightPx });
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

export function useVideoSync(opts: UseVideoSyncOptions): VideoSyncApi {
  const { active, playing, speedScale, estopActive, onCueTriggered } = opts;
  const resolvedShowUs =
    opts.tShowUs !== undefined && Number.isFinite(opts.tShowUs)
      ? opts.tShowUs
      : (opts.tShowSeconds ?? 0) * 1e6;
  const resolvedShowS = resolvedShowUs / 1e6;
  const playbackRate = clampVideoPlaybackRate(speedScale);

  const [track, setTrack] = useState<VideoTrackConfig>(loadInitialTrack);
  const [mediaUrl, setMediaUrl] = useState<string | null>(null);
  const [previewEl, setPreviewEl] = useState<HTMLVideoElement | null>(null);
  const [previewMetaTick, setPreviewMetaTick] = useState(0);
  const [container, setContainer] = useState<VideoContainerKind>('unknown');
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [videoPlaying, setVideoPlaying] = useState(false);
  const [muted, setMutedState] = useState<boolean>(loadInitialMuted);
  const [volume, setVolumeState] = useState<number>(loadInitialVolume);
  const [videoTimeS, setVideoTimeS] = useState(0);
  const [durationS, setDurationS] = useState<number>(() => loadInitialTrack().durationS ?? 0);
  const [driftMs, setDriftMs] = useState(0);
  const [resyncCount, setResyncCount] = useState(0);
  const [manualBlackout, setManualBlackoutState] = useState(false);
  const [warning, setWarning] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [recentTriggers, setRecentTriggers] = useState<TriggeredVideoCueEvent[]>([]);
  const [stage, setStage] = useState<StageWindowStatus>({
    open: false,
    connected: false,
    fullscreen: false,
    blackoutActive: true,
    driftMs: 0,
    actualTimeS: 0,
    mediaReady: false,
    error: null,
    lastAckAtMs: null,
    rejectedMessages: 0,
  });

  const senderIdRef = useRef<string>(makeSenderId());
  const msgSeqRef = useRef<number>(1);
  const importGenRef = useRef<number>(0);
  const previewVideoRef = useRef<HTMLVideoElement | null>(null);
  const objectUrlRef = useRef<string | null>(null);
  const channelRef = useRef<BroadcastChannel | null>(null);
  const stagePopupRef = useRef<Window | null>(null);
  const prevShowSRef = useRef<number>(-0.001);
  const cueSeqRef = useRef<number>(1);
  const prevEstopRef = useRef<boolean>(estopActive);
  const trackRef = useRef<VideoTrackConfig>(track);
  trackRef.current = track;
  const loadedRef = useRef<boolean>(loaded);
  loadedRef.current = loaded;
  const mutedRef = useRef<boolean>(muted);
  mutedRef.current = muted;
  const volumeRef = useRef<number>(volume);
  volumeRef.current = volume;
  const playbackRateRef = useRef<number>(playbackRate);
  playbackRateRef.current = playbackRate;
  const stageConnectedRef = useRef<boolean>(stage.connected);
  stageConnectedRef.current = stage.connected;
  const onCueTriggeredRef = useRef(onCueTriggered);
  onCueTriggeredRef.current = onCueTriggered;

  const effectiveDurationS = durationS > 0 ? durationS : track.durationS;
  const target = useMemo(
    () => computeVideoTargetTimeS(resolvedShowUs, track.offsetS, effectiveDurationS),
    [resolvedShowUs, track.offsetS, effectiveDurationS],
  );
  const activeCues = useMemo(
    () => resolveActiveVideoCueState(track.cues, resolvedShowS, track.offsetS),
    [track.cues, resolvedShowS, track.offsetS],
  );
  const safety = useMemo(
    () =>
      evaluateStageOutputSafety({
        estopActive,
        blackoutOnEstop: track.blackoutOnEstop,
        showActive: active,
        playing,
        blackoutWhenStopped: track.blackoutWhenStopped,
        hasMedia: loaded && mediaUrl !== null,
        inRange: target.inRange,
        cueBlackout: activeCues.blackoutActive,
        manualBlackout,
      }),
    [
      estopActive,
      track.blackoutOnEstop,
      track.blackoutWhenStopped,
      active,
      playing,
      loaded,
      mediaUrl,
      target.inRange,
      activeCues.blackoutActive,
      manualBlackout,
    ],
  );

  // 保存最新同步快照供 BroadcastChannel 心跳 / stage-hello 立即回发使用
  const latestSyncBuilderRef = useRef<() => StageVideoSyncMessage>(() => ({
    protocol: STAGE_VIDEO_PROTOCOL,
    v: STAGE_VIDEO_PROTOCOL_VERSION,
    type: 'stage-sync',
    senderId: senderIdRef.current,
    origin: getWindowOrigin(),
    seq: msgSeqRef.current++,
    sentAtMs: Date.now(),
    mediaUrl: null,
    mediaRef: null,
    tShowUs: 0,
    offsetS: 0,
    targetTimeS: 0,
    durationS: null,
    fps: 30,
    inRange: false,
    showActive: false,
    playing: false,
    speedScale: 1,
    estopActive: false,
    blackoutOnEstop: true,
    blackoutWhenStopped: true,
    manualBlackout: false,
    fitMode: 'contain',
    muted: true,
    volume: 0.8,
    activeOverlayText: null,
    activeChapterLabel: null,
    cueBlackout: false,
  }));

  latestSyncBuilderRef.current = (): StageVideoSyncMessage => {
    const overlayJoined =
      activeCues.activeOverlays.length > 0
        ? activeCues.activeOverlays
            .map((c) => c.text ?? c.label)
            .join('\n')
            .slice(0, 500)
        : null;
    return {
      protocol: STAGE_VIDEO_PROTOCOL,
      v: STAGE_VIDEO_PROTOCOL_VERSION,
      type: 'stage-sync',
      senderId: senderIdRef.current,
      origin: getWindowOrigin(),
      seq: msgSeqRef.current++,
      sentAtMs: Date.now(),
      mediaUrl: loaded ? mediaUrl : null,
      mediaRef: track.ref,
      tShowUs: Math.round(resolvedShowUs),
      offsetS: track.offsetS,
      targetTimeS: target.timeS,
      durationS: effectiveDurationS !== undefined && effectiveDurationS > 0 ? effectiveDurationS : null,
      fps: track.fps,
      inRange: target.inRange,
      showActive: active,
      playing: playing && !safety.shouldPause,
      speedScale: playbackRate,
      estopActive,
      blackoutOnEstop: track.blackoutOnEstop,
      blackoutWhenStopped: track.blackoutWhenStopped,
      manualBlackout,
      fitMode: track.fitMode,
      muted,
      volume,
      activeOverlayText: overlayJoined,
      activeChapterLabel: activeCues.activeChapter?.label ?? null,
      cueBlackout: activeCues.blackoutActive,
    };
  };

  const postSyncSnapshot = useCallback(() => {
    const ch = channelRef.current;
    if (!ch) return;
    try {
      ch.postMessage(latestSyncBuilderRef.current());
    } catch {
      /* BroadcastChannel 已关闭时忽略 */
    }
  }, []);

  const postBlackoutCommand = useCallback((isEstop: boolean, reason: StageBlackoutReason) => {
    const ch = channelRef.current;
    if (!ch) return;
    const msg: StageVideoBlackoutMessage = {
      protocol: STAGE_VIDEO_PROTOCOL,
      v: STAGE_VIDEO_PROTOCOL_VERSION,
      type: 'stage-blackout',
      senderId: senderIdRef.current,
      origin: getWindowOrigin(),
      seq: msgSeqRef.current++,
      sentAtMs: Date.now(),
      estopActive: isEstop,
      reason,
    };
    try {
      ch.postMessage(msg);
    } catch {
      /* ignore */
    }
  }, []);

  const postMasterGoodbye = useCallback(() => {
    const ch = channelRef.current;
    if (!ch) return;
    const msg: StageVideoGoodbyeMessage = {
      protocol: STAGE_VIDEO_PROTOCOL,
      v: STAGE_VIDEO_PROTOCOL_VERSION,
      type: 'stage-goodbye',
      role: 'master',
      senderId: senderIdRef.current,
      origin: getWindowOrigin(),
      seq: msgSeqRef.current++,
      sentAtMs: Date.now(),
    };
    try {
      ch.postMessage(msg);
    } catch {
      /* ignore */
    }
  }, []);

  // 持久化视频轨元数据、应用内静音与音量（不持久化临时 blob: URL）
  useEffect(() => {
    try {
      persistedSet(VIDEO_TRACK_STORAGE_KEY, JSON.stringify(track));
    } catch {
      /* ignore */
    }
  }, [track]);

  useEffect(() => {
    if (previewVideoRef.current) {
      // 当独立大屏已连上且未静音时，小窗预览保持静音避免双路回声；静音态双路皆静音
      previewVideoRef.current.muted = muted || stage.connected;
      previewVideoRef.current.volume = volume;
    }
    try {
      persistedSet(VIDEO_MUTE_STORAGE_KEY, muted ? 'on' : 'off');
      persistedSet(VIDEO_VOLUME_STORAGE_KEY, volume.toFixed(2));
    } catch {
      /* ignore */
    }
  }, [muted, volume, stage.connected]);

  // 初始化同源 BroadcastChannel、卸载清理与主窗关闭黑屏保护
  useEffect(() => {
    if (typeof window === 'undefined' || typeof BroadcastChannel === 'undefined') {
      return;
    }
    const ch = new BroadcastChannel(STAGE_VIDEO_CHANNEL);
    channelRef.current = ch;
    const expectedOrigin = getWindowOrigin();

    const handleMessage = (ev: MessageEvent) => {
      const checked = validateStageVideoMessage(ev.data, { expectedOrigin });
      if (!checked.ok) {
        setStage((prev) => ({ ...prev, rejectedMessages: prev.rejectedMessages + 1 }));
        return;
      }
      const msg = checked.message;
      if (msg.senderId === senderIdRef.current) return;

      switch (msg.type) {
        case 'stage-hello': {
          setStage((prev) => ({
            ...prev,
            open: true,
            connected: true,
            lastAckAtMs: Date.now(),
          }));
          // 收到大屏握手立即回发最新状态快照
          try {
            ch.postMessage(latestSyncBuilderRef.current());
          } catch {
            /* ignore */
          }
          break;
        }
        case 'stage-ack': {
          setStage((prev) => ({
            ...prev,
            open: true,
            connected: true,
            actualTimeS: msg.actualTimeS,
            driftMs: msg.driftMs,
            blackoutActive: msg.blackoutActive,
            fullscreen: msg.fullscreen,
            mediaReady: msg.mediaReady,
            error: msg.error,
            lastAckAtMs: Date.now(),
          }));
          break;
        }
        case 'stage-goodbye': {
          if (msg.role === 'stage') {
            stagePopupRef.current = null;
            setStage((prev) => ({
              ...prev,
              open: false,
              connected: false,
              fullscreen: false,
              blackoutActive: true,
              mediaReady: false,
            }));
          }
          break;
        }
        default:
          break;
      }
    };

    ch.addEventListener('message', handleMessage);

    const onMasterUnload = () => {
      postBlackoutCommand(false, 'disconnected');
      postMasterGoodbye();
    };
    window.addEventListener('beforeunload', onMasterUnload);
    window.addEventListener('pagehide', onMasterUnload);

    return () => {
      importGenRef.current++;
      window.removeEventListener('beforeunload', onMasterUnload);
      window.removeEventListener('pagehide', onMasterUnload);
      onMasterUnload();
      ch.removeEventListener('message', handleMessage);
      ch.close();
      channelRef.current = null;
      if (objectUrlRef.current) {
        URL.revokeObjectURL(objectUrlRef.current);
        objectUrlRef.current = null;
      }
    };
  }, [postBlackoutCommand, postMasterGoodbye]);

  // 心跳定时器：保持舞台大屏锁相并监测大屏连接存活
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const id = window.setInterval(() => {
      const popup = stagePopupRef.current;
      const popupClosed = popup !== null && popup.closed;
      if (popupClosed) {
        stagePopupRef.current = null;
      }
      setStage((prev) => {
        const now = Date.now();
        const timedOut =
          prev.connected &&
          prev.lastAckAtMs !== null &&
          now - prev.lastAckAtMs > STAGE_VIDEO_TIMEOUT_MS * 2;
        if (popupClosed || timedOut) {
          return {
            ...prev,
            open: popup !== null && !popupClosed,
            connected: false,
            fullscreen: false,
            blackoutActive: true,
          };
        }
        return prev;
      });
      if (channelRef.current) {
        postSyncSnapshot();
      }
    }, STAGE_VIDEO_HEARTBEAT_MS);
    return () => window.clearInterval(id);
  }, [postSyncSnapshot]);

  // 急停边沿即时响应：立即暂停预览并优先发 stage-blackout 应急报文
  useEffect(() => {
    const wasEstop = prevEstopRef.current;
    prevEstopRef.current = estopActive;
    if (estopActive) {
      const el = previewVideoRef.current;
      if (el && !el.paused) el.pause();
      setVideoPlaying(false);
      if (!wasEstop && track.blackoutOnEstop) {
        postBlackoutCommand(true, 'estop');
      }
      postSyncSnapshot();
    }
  }, [estopActive, track.blackoutOnEstop, postBlackoutCommand, postSyncSnapshot]);

  // 绑定/解绑小窗预览 <video> 元素（保持回调引用稳定，避免 React 重复卸载重挂 ref）
  const attachPreviewVideo = useCallback((el: HTMLVideoElement | null) => {
    const prev = previewVideoRef.current;
    if (prev === el) return;
    previewVideoRef.current = el;
    setPreviewEl(el);
    if (!el) return;
    el.playsInline = true;
    el.preload = 'auto';
    el.muted = mutedRef.current || stageConnectedRef.current;
    el.volume = volumeRef.current;
    el.playbackRate = playbackRateRef.current;
    if (objectUrlRef.current && el.src !== objectUrlRef.current) {
      el.src = objectUrlRef.current;
      el.load();
    }
  }, []);

  // 为当前绑定的预览 <video> 挂载事件监听器（切换页面重挂 <video> 时自动重绑）
  useEffect(() => {
    const el = previewEl;
    if (!el) return;
    const onLoadedMeta = () => setPreviewMetaTick((n) => n + 1);
    const onPlay = () => setVideoPlaying(true);
    const onPause = () => setVideoPlaying(false);
    const onEnded = () => setVideoPlaying(false);
    const onError = () => {
      setVideoPlaying(false);
      setLoaded(false);
      setError('video_decode_error');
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
  }, [previewEl, mediaUrl]);

  // 本地视频导入（格式/魔数头 + 离屏解码元数据双重严格校验，带竞态序号防并发覆盖与 ObjectURL 泄漏）
  const importFile = useCallback(
    async (file: File): Promise<string | null> => {
      const gen = ++importGenRef.current;
      setError(null);
      setWarning(null);
      setLoading(true);

      let headerBytes: Uint8Array;
      try {
        const sliceBuf = await file.slice(0, 64).arrayBuffer();
        headerBytes = new Uint8Array(sliceBuf);
      } catch (e) {
        if (gen !== importGenRef.current) return null;
        setLoading(false);
        const msg = `video_read_error:${e instanceof Error ? e.message : String(e)}`;
        setError(msg);
        return msg;
      }

      if (gen !== importGenRef.current) return null;

      const preCheck = validateVideoMetadata({
        filename: file.name,
        mimeType: file.type,
        sizeBytes: file.size,
        headerBytes,
      });
      if (!preCheck.ok) {
        setLoading(false);
        const msg = `${preCheck.errorCode}:${preCheck.error}`;
        setError(msg);
        return msg;
      }

      const candidateUrl = URL.createObjectURL(file);
      let probed: { durationS: number; widthPx: number; heightPx: number };
      try {
        probed = await probeVideoElementMetadata(candidateUrl);
      } catch (e) {
        URL.revokeObjectURL(candidateUrl);
        if (gen !== importGenRef.current) return null;
        setLoading(false);
        const msg = e instanceof Error ? e.message : 'video_decode_error';
        setError(msg);
        return msg;
      }

      if (gen !== importGenRef.current) {
        URL.revokeObjectURL(candidateUrl);
        return null;
      }

      const postCheck = validateVideoMetadata({
        filename: file.name,
        mimeType: file.type,
        sizeBytes: file.size,
        durationS: probed.durationS,
        widthPx: probed.widthPx,
        heightPx: probed.heightPx,
      });
      if (!postCheck.ok) {
        URL.revokeObjectURL(candidateUrl);
        setLoading(false);
        const msg = `${postCheck.errorCode}:${postCheck.error}`;
        setError(msg);
        return msg;
      }

      // 校验通过后才切换并释放旧 ObjectURL
      const oldUrl = objectUrlRef.current;
      objectUrlRef.current = candidateUrl;
      if (oldUrl && oldUrl !== candidateUrl) {
        URL.revokeObjectURL(oldUrl);
      }

      const el = previewVideoRef.current;
      if (el) {
        el.pause();
        el.src = candidateUrl;
        el.muted = mutedRef.current || stageConnectedRef.current;
        el.volume = volumeRef.current;
        el.playbackRate = playbackRateRef.current;
        el.load();
      }

      const cleanDur = postCheck.normalized.durationS ?? probed.durationS;
      setMediaUrl(candidateUrl);
      setContainer(postCheck.container);
      setWarning(postCheck.warning ?? null);
      setDurationS(cleanDur);
      setLoaded(true);
      setLoading(false);
      setResyncCount(0);
      setDriftMs(0);
      setVideoTimeS(0);
      setTrack((prev) => ({
        ...prev,
        ref: file.name,
        durationS: Number(cleanDur.toFixed(3)),
        ...(postCheck.normalized.widthPx !== undefined ? { widthPx: postCheck.normalized.widthPx } : {}),
        ...(postCheck.normalized.heightPx !== undefined ? { heightPx: postCheck.normalized.heightPx } : {}),
      }));
      return null;
    },
    [],
  );

  const resetLoadedMedia = useCallback(
    (nextDurationS = 0) => {
      importGenRef.current++;
      const el = previewVideoRef.current;
      if (el) {
        el.pause();
        el.removeAttribute('src');
        el.load();
      }
      if (objectUrlRef.current) {
        URL.revokeObjectURL(objectUrlRef.current);
        objectUrlRef.current = null;
      }
      setMediaUrl(null);
      setContainer('unknown');
      setLoaded(false);
      setLoading(false);
      setVideoPlaying(false);
      setDurationS(nextDurationS);
      setVideoTimeS(0);
      setDriftMs(0);
      setResyncCount(0);
      setWarning(null);
      setError(null);
      postBlackoutCommand(false, 'no-media');
    },
    [postBlackoutCommand],
  );

  const clearVideo = useCallback(() => {
    resetLoadedMedia(0);
    setTrack((prev) => ({
      ...prev,
      ref: null,
      durationS: undefined,
      widthPx: undefined,
      heightPx: undefined,
    }));
  }, [resetLoadedMedia]);

  const setRefText = useCallback(
    (ref: string) => {
      const trimmed = ref.trim();
      const nextRef = trimmed ? trimmed : null;
      if (nextRef !== trackRef.current.ref && (loadedRef.current || objectUrlRef.current !== null)) {
        resetLoadedMedia(0);
      }
      setTrack((prev) => ({
        ...prev,
        ref: nextRef,
        ...(nextRef !== prev.ref ? { durationS: undefined, widthPx: undefined, heightPx: undefined } : {}),
      }));
    },
    [resetLoadedMedia],
  );

  const setOffsetS = useCallback((offsetS: number) => {
    if (!Number.isFinite(offsetS)) return;
    const clamped = Math.max(-VIDEO_MAX_OFFSET_S, Math.min(VIDEO_MAX_OFFSET_S, Number(offsetS.toFixed(2))));
    setTrack((prev) => ({ ...prev, offsetS: clamped }));
  }, []);

  const setFps = useCallback((fps: number) => {
    if (!Number.isFinite(fps) || fps < 1 || fps > 240) return;
    setTrack((prev) => ({ ...prev, fps: Number(fps.toFixed(3)) }));
  }, []);

  const setMuted = useCallback((next: boolean) => {
    setMutedState(next);
  }, []);

  const setVolume = useCallback((next: number) => {
    if (!Number.isFinite(next)) return;
    setVolumeState(Math.max(0, Math.min(1, Number(next.toFixed(2)))));
  }, []);

  const setBlackoutOnEstop = useCallback((enabled: boolean) => {
    setTrack((prev) => ({ ...prev, blackoutOnEstop: enabled }));
  }, []);

  const setBlackoutWhenStopped = useCallback((enabled: boolean) => {
    setTrack((prev) => ({ ...prev, blackoutWhenStopped: enabled }));
  }, []);

  const setManualBlackout = useCallback(
    (enabled: boolean) => {
      setManualBlackoutState(enabled);
      if (enabled) postBlackoutCommand(false, 'manual-blackout');
    },
    [postBlackoutCommand],
  );

  const setFitMode = useCallback((fitMode: StageVideoFitMode) => {
    setTrack((prev) => ({ ...prev, fitMode }));
  }, []);

  const addCue = useCallback((cue: VideoCue) => {
    setTrack((prev) => upsertVideoCue(prev, cue));
  }, []);

  const deleteCue = useCallback((indexOrId: number | string) => {
    setTrack((prev) => removeVideoCue(prev, indexOrId));
  }, []);

  const replaceTrack = useCallback(
    (next: unknown) => {
      const clean = normalizeVideoTrackConfig(next);
      const refChanged = clean.ref !== trackRef.current.ref || clean.ref === null;
      if (refChanged) {
        // 切换演出工程或清空视频槽位时，立即释放旧 ObjectURL 与媒体态，防止串播上一场旧视频
        resetLoadedMedia(clean.durationS ?? 0);
      } else if (clean.durationS !== undefined) {
        setDurationS(clean.durationS);
      } else if (!loadedRef.current) {
        setDurationS(0);
      }
      setTrack(clean);
    },
    [resetLoadedMedia],
  );

  const clearTriggerLog = useCallback(() => {
    setRecentTriggers([]);
  }, []);

  const openStageWindow = useCallback((): boolean => {
    if (typeof window === 'undefined') return false;
    const existing = stagePopupRef.current;
    if (existing && !existing.closed) {
      existing.focus();
      postSyncSnapshot();
      return true;
    }
    const url = buildStageWindowUrl(muted);
    const features =
      'popup=yes,width=1280,height=720,menubar=no,toolbar=no,location=no,status=no,resizable=yes';
    const popup = window.open(url, 'roboatc-stage-video-window', features);
    if (!popup) {
      setError('stage_popup_blocked');
      return false;
    }
    stagePopupRef.current = popup;
    setError((prev) => (prev === 'stage_popup_blocked' ? null : prev));
    setStage((prev) => ({ ...prev, open: true }));
    postSyncSnapshot();
    return true;
  }, [muted, postSyncSnapshot]);

  const closeStageWindow = useCallback(() => {
    postBlackoutCommand(false, 'disconnected');
    postMasterGoodbye();
    const popup = stagePopupRef.current;
    if (popup && !popup.closed) {
      try {
        popup.close();
      } catch {
        /* ignore */
      }
    }
    stagePopupRef.current = null;
    setStage((prev) => ({
      ...prev,
      open: false,
      connected: false,
      fullscreen: false,
      blackoutActive: true,
      mediaReady: false,
    }));
  }, [postBlackoutCommand, postMasterGoodbye]);

  // 主从同步核心 effect：卡点触发 + 预览视频锁相 + 广播状态到独立舞台 LED 大屏
  useEffect(() => {
    // 1) 视频卡点触发检测（即使未加载本地视频，已编辑的 VideoCue 仍按演出主时钟精确触发）
    if (!active || estopActive) {
      if (!active) prevShowSRef.current = -0.001;
    } else if (playing) {
      if (resolvedShowS < prevShowSRef.current) {
        prevShowSRef.current = resolvedShowS - 0.001;
      }
      const fired = collectTriggeredVideoCues(
        track.cues,
        prevShowSRef.current,
        resolvedShowS,
        track.offsetS,
      );
      prevShowSRef.current = resolvedShowS;
      if (fired.length > 0) {
        const nowMs = Date.now();
        const events: TriggeredVideoCueEvent[] = fired.map((cue) => ({
          seq: cueSeqRef.current++,
          cue,
          showTimeS: videoCueShowTimeS(cue, track.offsetS),
          videoTimeS: cue.atS,
          triggeredAtMs: nowMs,
        }));
        setRecentTriggers((prev) => [...events.reverse(), ...prev].slice(0, 20));
        for (const ev of events) {
          onCueTriggeredRef.current?.(ev);
        }
      }
    } else {
      prevShowSRef.current = resolvedShowS <= 0 ? -0.001 : resolvedShowS;
    }

    // 2) 小窗预览 <video> 锁相与漂移重同步
    const el = previewEl;
    if (!el || !loaded || !mediaUrl) {
      setVideoTimeS(target.timeS);
      setDriftMs(0);
    } else {
      if (Math.abs(el.playbackRate - playbackRate) > 1e-3) {
        el.playbackRate = playbackRate;
      }
      if (safety.shouldPause || !target.inRange) {
        if (!el.paused) el.pause();
        if (el.readyState >= 1 && Math.abs(el.currentTime - target.timeS) > 0.05) {
          try {
            el.currentTime = target.timeS;
          } catch {
            /* 元数据未就绪时忽略 */
          }
        }
        setVideoTimeS(target.timeS);
        setDriftMs(0);
      } else if (el.readyState < 1) {
        setVideoTimeS(target.timeS);
        setDriftMs(0);
      } else {
        const actual = Number.isFinite(el.currentTime) ? el.currentTime : 0;
        const curDriftS = actual - target.timeS;
        if (shouldResyncVideo(actual, target.timeS)) {
          try {
            el.currentTime = target.timeS;
            setResyncCount((c) => c + 1);
            setVideoTimeS(target.timeS);
            setDriftMs(0);
          } catch {
            setVideoTimeS(actual);
            setDriftMs(Math.round(curDriftS * 1000));
          }
        } else {
          setVideoTimeS(actual);
          setDriftMs(Math.round(curDriftS * 1000));
        }
        if (el.paused) {
          void el.play().catch(() => {
            /* 自动播放策略限制时不崩溃 */
          });
        }
      }
    }

    // 3) 广播同步快照给独立舞台 LED 大屏窗口
    postSyncSnapshot();
  }, [
    active,
    playing,
    estopActive,
    loaded,
    mediaUrl,
    previewEl,
    previewMetaTick,
    playbackRate,
    resolvedShowS,
    target.timeS,
    target.inRange,
    safety.shouldPause,
    safety.shouldBlackout,
    track.offsetS,
    track.cues,
    track.fitMode,
    track.blackoutOnEstop,
    track.blackoutWhenStopped,
    manualBlackout,
    muted,
    volume,
    postSyncSnapshot,
  ]);

  return {
    track,
    mediaUrl,
    container,
    loaded,
    loading,
    playing: videoPlaying,
    muted,
    volume,
    videoTimeS,
    targetTimeS: target.timeS,
    durationS,
    playbackRate,
    driftMs,
    resyncCount,
    manualBlackout,
    safety,
    activeCues,
    warning,
    error,
    recentTriggers,
    lastTriggeredCue: recentTriggers[0] ?? null,
    stage,
    attachPreviewVideo,
    importFile,
    clearVideo,
    setRefText,
    setOffsetS,
    setFps,
    setMuted,
    setVolume,
    setBlackoutOnEstop,
    setBlackoutWhenStopped,
    setManualBlackout,
    setFitMode,
    addCue,
    deleteCue,
    replaceTrack,
    clearTriggerLog,
    openStageWindow,
    closeStageWindow,
  };
}
