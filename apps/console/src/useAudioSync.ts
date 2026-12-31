/**
 * useAudioSync —— §10.11 真实音乐同步播放、波形解码与卡点触发 Hook。
 *
 * 架构与安全不变量：
 *  1. **演出时钟为 master，音频播放为 follower**：跟随 `useShow`（或编辑器仿真预演）的
 *     `tShowUs` + `offsetS` + 排练速度缩放（0.25×/0.5×/0.75×/1.0×），漂移超阈值自动重同步；
 *  2. **本地音频真实导入与容错**：支持 MP3/WAV/AAC/M4A/FLAC，先走 WebAudio `decodeAudioData`
 *     提取真实波形峰值与精确时长，播放走 HTML5 `<audio>`（Object URL 自动释放防泄漏）；
 *     不支持或损坏文件返回明确错误文案，绝不崩溃；
 *  3. **自动化测试全程静音不改系统音量**：支持应用内静音状态（`muted` / `localStorage.roboatc.audio.muted=on`
 *     / `?muteAudio=1`），只操作 `<audio>.muted`，严禁碰系统音量。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  audioTargetTimeS,
  collectTriggeredCues,
  computeWaveformPeaks,
  cueShowTimeS,
  emptyAudioTrack,
  isSupportedAudioFilename,
  normalizeAudioTrack,
  removeAudioCue,
  shouldResyncAudio,
  upsertAudioCue,
  type AudioCue,
  type AudioTrack,
} from '@roboatc/field-model';
import { persistedSet } from './appStorage';

const AUDIO_TRACK_STORAGE_KEY = 'roboatc.audio.track.v1';
const AUDIO_MUTE_STORAGE_KEY = 'roboatc.audio.muted';

export interface TriggeredCueEvent {
  seq: number;
  cue: AudioCue;
  showTimeS: number;
  audioTimeS: number;
  triggeredAtMs: number;
}

export interface AudioSyncState {
  track: AudioTrack;
  /** 本地已导入并就绪可播放（区别于仅填写了文件名引用） */
  loaded: boolean;
  decoding: boolean;
  playing: boolean;
  muted: boolean;
  audioTimeS: number;
  durationS: number;
  playbackRate: number;
  driftMs: number;
  resyncCount: number;
  waveformPeaks: number[];
  error: string | null;
  recentTriggers: TriggeredCueEvent[];
  lastTriggeredCue: TriggeredCueEvent | null;
}

export interface AudioSyncApi extends AudioSyncState {
  importFile: (file: File) => Promise<string | null>;
  clearAudio: () => void;
  setRefText: (ref: string) => void;
  setOffsetS: (offsetS: number) => void;
  setMuted: (muted: boolean) => void;
  addCue: (cue: AudioCue) => void;
  deleteCue: (indexOrId: number | string) => void;
  replaceTrack: (next: AudioTrack) => void;
  clearTriggerLog: () => void;
}

function loadInitialTrack(): AudioTrack {
  try {
    const raw = localStorage.getItem(AUDIO_TRACK_STORAGE_KEY);
    if (raw) return normalizeAudioTrack(JSON.parse(raw));
  } catch {
    /* 损坏存储静默回退空轨 */
  }
  return emptyAudioTrack();
}

function loadInitialMuted(): boolean {
  try {
    if (typeof window !== 'undefined') {
      const sp = new URLSearchParams(window.location.search);
      if (sp.get('muteAudio') === '1' || sp.get('muteAudio') === 'true') return true;
    }
    return localStorage.getItem(AUDIO_MUTE_STORAGE_KEY) === 'on';
  } catch {
    return false;
  }
}

export function useAudioSync(opts: {
  /** 当前主控时钟来源：演出进行中优先用 useShow，否则在编辑器仿真预演时用 preview */
  active: boolean;
  playing: boolean;
  tShowSeconds: number;
  speed: number;
  onCueTriggered?: (ev: TriggeredCueEvent) => void;
}): AudioSyncApi {
  const { active, playing, tShowSeconds, speed, onCueTriggered } = opts;

  const [track, setTrack] = useState<AudioTrack>(loadInitialTrack);
  const [loaded, setLoaded] = useState(false);
  const [decoding, setDecoding] = useState(false);
  const [audioPlaying, setAudioPlaying] = useState(false);
  const [muted, setMutedState] = useState<boolean>(loadInitialMuted);
  const [audioTimeS, setAudioTimeS] = useState(0);
  const [durationS, setDurationS] = useState<number>(() => loadInitialTrack().durationS ?? 0);
  const [driftMs, setDriftMs] = useState(0);
  const [resyncCount, setResyncCount] = useState(0);
  const [waveformPeaks, setWaveformPeaks] = useState<number[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [recentTriggers, setRecentTriggers] = useState<TriggeredCueEvent[]>([]);

  const audioElRef = useRef<HTMLAudioElement | null>(null);
  const objectUrlRef = useRef<string | null>(null);
  const prevShowSRef = useRef<number>(-0.001);
  const cueSeqRef = useRef<number>(1);
  const trackRef = useRef(track);
  trackRef.current = track;
  const durationRef = useRef(durationS);
  durationRef.current = durationS;
  const onCueTriggeredRef = useRef(onCueTriggered);
  onCueTriggeredRef.current = onCueTriggered;

  // 创建并维护隐藏的 HTMLAudioElement（纯 DOM，卸载时清理与释放 Object URL）
  useEffect(() => {
    const el = new Audio();
    el.preload = 'auto';
    el.muted = muted;
    audioElRef.current = el;

    const onLoadedMeta = () => {
      if (Number.isFinite(el.duration) && el.duration > 0) {
        setDurationS(el.duration);
        setTrack((prev) => ({ ...prev, durationS: Number(el.duration.toFixed(3)) }));
      }
      setLoaded(true);
    };
    const onPlay = () => setAudioPlaying(true);
    const onPause = () => setAudioPlaying(false);
    const onEnded = () => setAudioPlaying(false);
    const onError = () => {
      setAudioPlaying(false);
      setError('audio_decode_error');
    };

    el.addEventListener('loadedmetadata', onLoadedMeta);
    el.addEventListener('play', onPlay);
    el.addEventListener('pause', onPause);
    el.addEventListener('ended', onEnded);
    el.addEventListener('error', onError);

    return () => {
      el.pause();
      el.removeEventListener('loadedmetadata', onLoadedMeta);
      el.removeEventListener('play', onPlay);
      el.removeEventListener('pause', onPause);
      el.removeEventListener('ended', onEnded);
      el.removeEventListener('error', onError);
      el.src = '';
      audioElRef.current = null;
      if (objectUrlRef.current) {
        URL.revokeObjectURL(objectUrlRef.current);
        objectUrlRef.current = null;
      }
    };
  }, []);

  // 同步应用内静音（绝不触碰操作系统音量）
  useEffect(() => {
    if (audioElRef.current) {
      audioElRef.current.muted = muted;
    }
    try {
      persistedSet(AUDIO_MUTE_STORAGE_KEY, muted ? 'on' : 'off');
    } catch {
      /* ignore */
    }
  }, [muted]);

  // 持久化 AudioTrack 元数据（ref / offsetS / durationS / cues）
  useEffect(() => {
    try {
      persistedSet(AUDIO_TRACK_STORAGE_KEY, JSON.stringify(track));
    } catch {
      /* ignore */
    }
  }, [track]);

  const setMuted = useCallback((next: boolean) => {
    setMutedState(next);
  }, []);

  const importFile = useCallback(async (file: File): Promise<string | null> => {
    if (!isSupportedAudioFilename(file.name)) {
      const msg = `unsupported_audio_format:${file.name}`;
      setError(msg);
      return msg;
    }
    setError(null);
    setDecoding(true);

    // 先验证文件非空且可读
    let buf: ArrayBuffer;
    try {
      buf = await file.arrayBuffer();
      if (buf.byteLength < 16) {
        setDecoding(false);
        const msg = 'empty_or_corrupt_audio_file';
        setError(msg);
        return msg;
      }
    } catch (e) {
      setDecoding(false);
      const msg = e instanceof Error ? e.message : String(e);
      setError(msg);
      return msg;
    }

    // 尝试经 Web Audio 解码真实波形峰值与精确时长（兼容无 AudioContext 环境或部分封装）
    let decodedDuration = 0;
    let peaks: number[] = [];
    try {
      const AudioCtx =
        window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (AudioCtx) {
        const ctx = new AudioCtx();
        try {
          const audioBuf = await ctx.decodeAudioData(buf.slice(0));
          decodedDuration = Number.isFinite(audioBuf.duration) ? audioBuf.duration : 0;
          const ch0 = audioBuf.getChannelData(0);
          peaks = computeWaveformPeaks(ch0, 160);
        } finally {
          void ctx.close().catch(() => {});
        }
      }
    } catch {
      // 某些浏览器 WebAudio 对个别编码支持弱于 <audio>，保留 <audio> 播放能力并以占位波形兜底
      peaks = new Array(160).fill(0.25);
    }

    if (objectUrlRef.current) {
      URL.revokeObjectURL(objectUrlRef.current);
      objectUrlRef.current = null;
    }
    const url = URL.createObjectURL(file);
    objectUrlRef.current = url;

    const el = audioElRef.current;
    if (el) {
      el.pause();
      el.src = url;
      el.muted = muted;
      el.load();
    }

    setWaveformPeaks(peaks);
    if (decodedDuration > 0) setDurationS(decodedDuration);
    setLoaded(true);
    setDecoding(false);
    setResyncCount(0);
    setDriftMs(0);
    setAudioTimeS(Math.max(0, -trackRef.current.offsetS));
    setTrack((prev) => ({
      ...prev,
      ref: file.name,
      ...(decodedDuration > 0 ? { durationS: Number(decodedDuration.toFixed(3)) } : {}),
    }));
    return null;
  }, [muted]);

  const clearAudio = useCallback(() => {
    const el = audioElRef.current;
    if (el) {
      el.pause();
      el.src = '';
    }
    if (objectUrlRef.current) {
      URL.revokeObjectURL(objectUrlRef.current);
      objectUrlRef.current = null;
    }
    setLoaded(false);
    setAudioPlaying(false);
    setWaveformPeaks([]);
    setDurationS(0);
    setAudioTimeS(0);
    setDriftMs(0);
    setError(null);
    setTrack((prev) => ({ ...prev, ref: null, durationS: undefined }));
  }, []);

  const setRefText = useCallback((ref: string) => {
    const trimmed = ref.trim();
    setTrack((prev) => ({ ...prev, ref: trimmed ? trimmed : null }));
  }, []);

  const setOffsetS = useCallback((offsetS: number) => {
    if (!Number.isFinite(offsetS)) return;
    const clamped = Math.max(-600, Math.min(600, Number(offsetS.toFixed(2))));
    setTrack((prev) => ({ ...prev, offsetS: clamped }));
  }, []);

  const addCue = useCallback((cue: AudioCue) => {
    setTrack((prev) => upsertAudioCue(prev, cue));
  }, []);

  const deleteCue = useCallback((indexOrId: number | string) => {
    setTrack((prev) => removeAudioCue(prev, indexOrId));
  }, []);

  const replaceTrack = useCallback((next: AudioTrack) => {
    const clean = normalizeAudioTrack(next);
    setTrack(clean);
    if (clean.durationS !== undefined) setDurationS(clean.durationS);
  }, []);

  const clearTriggerLog = useCallback(() => {
    setRecentTriggers([]);
  }, []);

  // 主从同步核心 effect：演出时钟（tShowSeconds + offsetS + speed）驱动 <audio> 与卡点触发
  useEffect(() => {
    const el = audioElRef.current;
    const curTrack = trackRef.current;
    const dur = durationRef.current > 0 ? durationRef.current : curTrack.durationS;
    const target = audioTargetTimeS(tShowSeconds * 1e6, curTrack.offsetS, dur);

    // 1) 卡点触发检测（即使未导入本地音频实体，已编辑的 cues 仍按演出主时钟精确触发）
    if (!active) {
      prevShowSRef.current = -0.001;
    } else if (playing) {
      if (tShowSeconds < prevShowSRef.current) {
        // 发生回跳（重新开始或时间轴拖回）：重置游标到当前位置前一点，不误触历史卡点
        prevShowSRef.current = tShowSeconds - 0.001;
      }
      const fired = collectTriggeredCues(
        curTrack.cues,
        prevShowSRef.current,
        tShowSeconds,
        curTrack.offsetS,
      );
      prevShowSRef.current = tShowSeconds;
      if (fired.length > 0) {
        const nowMs = Date.now();
        const events: TriggeredCueEvent[] = fired.map((cue) => ({
          seq: cueSeqRef.current++,
          cue,
          showTimeS: cueShowTimeS(cue, curTrack.offsetS),
          audioTimeS: cue.atS,
          triggeredAtMs: nowMs,
        }));
        setRecentTriggers((prev) => [...events.reverse(), ...prev].slice(0, 20));
        for (const ev of events) {
          onCueTriggeredRef.current?.(ev);
        }
      }
    } else {
      // 暂停/拖动定位时同步游标到当前位置，防止继续播放时误补发已越过的旧卡点；
      // 停在 0.0s 时设为 -0.001，使 0.0s 处的首卡点能在起步瞬间触发
      prevShowSRef.current = tShowSeconds <= 0 ? -0.001 : tShowSeconds;
    }

    // 2) HTML5 <audio> 主从锁相（仅当本地音频已装载）
    if (!el || !loaded) {
      setAudioTimeS(target.timeS);
      setDriftMs(0);
      return;
    }

    const rate = Math.max(0.25, Math.min(2.0, Number.isFinite(speed) ? speed : 1.0));
    if (Math.abs(el.playbackRate - rate) > 1e-3) {
      el.playbackRate = rate;
    }

    if (!active || !playing || !target.inRange) {
      if (!el.paused) el.pause();
      if (Math.abs(el.currentTime - target.timeS) > 0.05) {
        try {
          el.currentTime = target.timeS;
        } catch {
          /* 元数据尚未就绪时忽略 */
        }
      }
      setAudioTimeS(target.timeS);
      setDriftMs(0);
      return;
    }

    // 播放态：检查漂移，超阈自动重同步
    const actual = Number.isFinite(el.currentTime) ? el.currentTime : 0;
    const curDriftS = actual - target.timeS;
    if (shouldResyncAudio(actual, target.timeS)) {
      try {
        el.currentTime = target.timeS;
        setResyncCount((c) => c + 1);
        setAudioTimeS(target.timeS);
        setDriftMs(0);
      } catch {
        setAudioTimeS(actual);
        setDriftMs(Math.round(curDriftS * 1000));
      }
    } else {
      setAudioTimeS(actual);
      setDriftMs(Math.round(curDriftS * 1000));
    }

    if (el.paused) {
      void el.play().catch(() => {
        // 浏览器自动播放限制时不崩溃，维持时钟推进与卡点事件
      });
    }
  }, [active, loaded, playing, speed, tShowSeconds, track.offsetS]);

  return {
    track,
    loaded,
    decoding,
    playing: audioPlaying,
    muted,
    audioTimeS,
    durationS,
    playbackRate: speed,
    driftMs,
    resyncCount,
    waveformPeaks,
    error,
    recentTriggers,
    lastTriggeredCue: recentTriggers[0] ?? null,
    importFile,
    clearAudio,
    setRefText,
    setOffsetS,
    setMuted,
    addCue,
    deleteCue,
    replaceTrack,
    clearTriggerLog,
  };
}
