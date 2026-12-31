/**
 * StageVideoWindow —— §10.11 独立舞台 LED 大屏输出窗口（`?stageVideo=1`）。
 *
 * 舞台安全与呈现规格：
 *  1. **纯净无边框全黑底**：`#000000` 铺满视口，默认零 UI 边框干扰 LED 大屏输出；
 *  2. **悬停控制条**：鼠标移动/悬停时在左上角浮现连接状态、时间码/漂移、适配模式（`contain`/`cover`）、
 *     静音状态与一键全屏按钮（支持 `F` 键或双击切换全屏），静止 2.5s 自动淡出隐藏；
 *  3. **Fail-Closed 安全黑屏保护**：
 *     - 启动默认纯黑待机，直到收到合法同源 `BroadcastChannel('roboatc-stage-video')` 主控快照；
 *     - 所有跨窗消息经 `validateStageVideoMessage` 严格校验（拒绝非同源/损坏/非 `blob:` 脏消息）；
 *     - 收到急停黑屏、主窗关闭 `stage-goodbye` 或超过 `STAGE_VIDEO_TIMEOUT_MS`（2.5s）无主控心跳时，
 *       立即暂停视频并切换纯黑安全态，同时隐藏字幕叠加，绝不向舞台观众闪白或定格故障画面。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  STAGE_VIDEO_CHANNEL,
  STAGE_VIDEO_PROTOCOL,
  STAGE_VIDEO_PROTOCOL_VERSION,
  STAGE_VIDEO_TIMEOUT_MS,
  clampVideoPlaybackRate,
  evaluateStageOutputSafety,
  formatVideoTimecode,
  projectVideoTargetTimeS,
  shouldResyncVideo,
  validateStageVideoMessage,
  type StageBlackoutReason,
  type StageOutputSafetyDecision,
  type StageVideoAckMessage,
  type StageVideoFitMode,
  type StageVideoGoodbyeMessage,
  type StageVideoHelloMessage,
  type StageVideoSyncMessage,
} from '@roboatc/field-model';
import type { Strings } from './ui-strings';

export interface StageVideoWindowStrings {
  connected: string;
  waiting: string;
  disconnected: string;
  estopBlackout: string;
  enterFullscreen: string;
  exitFullscreen: string;
  fitContain: string;
  fitCover: string;
  muted: string;
  unmuted: string;
  noMedia: string;
  shortcutHint: string;
}

export const STAGE_VIDEO_STRINGS_ZH: StageVideoWindowStrings = {
  connected: '已连接主控',
  waiting: '等待主控同步…',
  disconnected: '主控已断开（黑屏保护）',
  estopBlackout: '急停黑屏保护',
  enterFullscreen: '全屏',
  exitFullscreen: '退出全屏',
  fitContain: '完整适配',
  fitCover: '铺满裁剪',
  muted: '静音',
  unmuted: '有声',
  noMedia: '待导入视频',
  shortcutHint: '按 F 或双击切换全屏',
};

export const STAGE_VIDEO_STRINGS_EN: StageVideoWindowStrings = {
  connected: 'Linked to Master',
  waiting: 'Waiting for master…',
  disconnected: 'Master Disconnected (Blackout)',
  estopBlackout: 'E-STOP BLACKOUT',
  enterFullscreen: 'Fullscreen',
  exitFullscreen: 'Exit Fullscreen',
  fitContain: 'Contain',
  fitCover: 'Cover',
  muted: 'Muted',
  unmuted: 'Audio On',
  noMedia: 'No video',
  shortcutHint: 'Press F or double-click for fullscreen',
};

export function stageVideoStringsFromI18n(S: Strings): StageVideoWindowStrings {
  return {
    connected: S.svConnected,
    waiting: S.svWaiting,
    disconnected: S.svDisconnected,
    estopBlackout: S.svEstopBlackout,
    enterFullscreen: S.svEnterFullscreen,
    exitFullscreen: S.svExitFullscreen,
    fitContain: S.svFitContain,
    fitCover: S.svFitCover,
    muted: S.svMuted,
    unmuted: S.svUnmuted,
    noMedia: S.svNoMedia,
    shortcutHint: S.svShortcutHint,
  };
}

/** 判断当前窗口 URL 是否为独立舞台 LED 大屏输出模式（`?stageVideo=1`） */
export function isStageVideoWindowMode(search?: string): boolean {
  const raw = search ?? (typeof window !== 'undefined' ? window.location.search : '');
  const sp = new URLSearchParams(raw);
  return sp.get('stageVideo') === '1' || sp.get('stageVideo') === 'true';
}

export interface StageVideoWindowProps {
  strings?: Partial<StageVideoWindowStrings>;
}

function getStageOrigin(): string {
  if (typeof window === 'undefined') return 'http://localhost';
  return window.location.origin || 'null';
}

function makeStageSenderId(): string {
  return `stage-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function initialStageMuteOverride(): boolean | null {
  if (typeof window === 'undefined') return null;
  const sp = new URLSearchParams(window.location.search);
  if (
    sp.get('muteVideo') === '1' ||
    sp.get('muteVideo') === 'true' ||
    sp.get('muteAudio') === '1' ||
    sp.get('muteAudio') === 'true'
  ) {
    return true;
  }
  return null;
}

export function StageVideoWindow({ strings }: StageVideoWindowProps): JSX.Element {
  const S = useMemo<StageVideoWindowStrings>(
    () => ({ ...STAGE_VIDEO_STRINGS_ZH, ...strings }),
    [strings],
  );

  const [connected, setConnected] = useState(false);
  const [everConnected, setEverConnected] = useState(false);
  const [syncMsg, setSyncMsg] = useState<StageVideoSyncMessage | null>(null);
  const [forcedBlackout, setForcedBlackout] = useState<{
    active: boolean;
    estopActive: boolean;
    reason: StageBlackoutReason;
  }>({ active: true, estopActive: false, reason: 'disconnected' });
  const [localFitOverride, setLocalFitOverride] = useState<StageVideoFitMode | null>(null);
  const [localMuteOverride, setLocalMuteOverride] = useState<boolean | null>(initialStageMuteOverride);
  const [fullscreen, setFullscreen] = useState(false);
  const [hudVisible, setHudVisible] = useState(true);
  const [mediaReady, setMediaReady] = useState(false);
  const [mediaError, setMediaError] = useState<string | null>(null);
  const [driftMs, setDriftMs] = useState(0);
  const [displayTimeS, setDisplayTimeS] = useState(0);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const channelRef = useRef<BroadcastChannel | null>(null);
  const senderIdRef = useRef<string>(makeStageSenderId());
  const seqRef = useRef<number>(1);
  const lastMasterAtRef = useRef<number>(0);
  const currentSrcRef = useRef<string | null>(null);
  const latestSyncRef = useRef<StageVideoSyncMessage | null>(null);
  const forcedBlackoutRef = useRef<{
    active: boolean;
    estopActive: boolean;
    reason: StageBlackoutReason;
  }>({ active: true, estopActive: false, reason: 'disconnected' });
  const localMuteOverrideRef = useRef<boolean | null>(localMuteOverride);
  localMuteOverrideRef.current = localMuteOverride;
  const hudTimerRef = useRef<number | null>(null);

  const updateLocalMuteOverride = useCallback((next: boolean | null) => {
    localMuteOverrideRef.current = next;
    setLocalMuteOverride(next);
  }, []);

  const effectiveFitMode: StageVideoFitMode = localFitOverride ?? syncMsg?.fitMode ?? 'contain';
  const effectiveMuted: boolean = localMuteOverride ?? syncMsg?.muted ?? true;
  const effectiveVolume: number = syncMsg?.volume ?? 0.8;

  const safety: StageOutputSafetyDecision = useMemo(() => {
    if (!connected || !syncMsg) {
      return {
        shouldBlackout: true,
        shouldPause: true,
        reason: forcedBlackout.active ? forcedBlackout.reason : 'disconnected',
      };
    }
    if (forcedBlackout.active) {
      return {
        shouldBlackout: true,
        shouldPause: true,
        reason: forcedBlackout.reason,
      };
    }
    return evaluateStageOutputSafety({
      estopActive: syncMsg.estopActive,
      blackoutOnEstop: syncMsg.blackoutOnEstop,
      showActive: syncMsg.showActive,
      playing: syncMsg.playing,
      blackoutWhenStopped: syncMsg.blackoutWhenStopped,
      hasMedia: syncMsg.mediaUrl !== null && !mediaError,
      inRange: syncMsg.inRange,
      cueBlackout: syncMsg.cueBlackout,
      manualBlackout: syncMsg.manualBlackout,
      disconnected: !connected,
    });
  }, [connected, syncMsg, forcedBlackout, mediaError]);

  const safetyRef = useRef(safety);
  safetyRef.current = safety;
  const fullscreenRef = useRef(fullscreen);
  fullscreenRef.current = fullscreen;
  const mediaReadyRef = useRef(mediaReady);
  mediaReadyRef.current = mediaReady;
  const mediaErrorRef = useRef(mediaError);
  mediaErrorRef.current = mediaError;
  const driftMsRef = useRef(driftMs);
  driftMsRef.current = driftMs;

  const applySyncToVideo = useCallback(
    (msg: StageVideoSyncMessage, nowMs: number) => {
      const el = videoRef.current;
      if (!el) return;

      // 强制黑屏态（急停/断链/主控指令）下严禁恢复播放
      if (forcedBlackoutRef.current.active) {
        if (!el.paused) el.pause();
        return;
      }

      // 1) 媒体源切换
      if (msg.mediaUrl !== currentSrcRef.current) {
        currentSrcRef.current = msg.mediaUrl;
        setMediaError(null);
        setMediaReady(false);
        el.pause();
        if (msg.mediaUrl) {
          el.src = msg.mediaUrl;
          el.load();
        } else {
          el.removeAttribute('src');
          el.load();
        }
      }

      // 2) 应用内静音与音量（绝不碰系统音量）
      const targetMuted = localMuteOverrideRef.current ?? msg.muted;
      el.muted = targetMuted;
      el.volume = Math.max(0, Math.min(1, msg.volume));
      const rate = clampVideoPlaybackRate(msg.speedScale);
      if (Math.abs(el.playbackRate - rate) > 1e-3) {
        el.playbackRate = rate;
      }

      // 3) 安全判定 + 时钟外推与漂移校时
      const decision = evaluateStageOutputSafety({
        estopActive: msg.estopActive,
        blackoutOnEstop: msg.blackoutOnEstop,
        showActive: msg.showActive,
        playing: msg.playing,
        blackoutWhenStopped: msg.blackoutWhenStopped,
        hasMedia: msg.mediaUrl !== null && !mediaErrorRef.current,
        inRange: msg.inRange,
        cueBlackout: msg.cueBlackout,
        manualBlackout: msg.manualBlackout,
        disconnected: false,
      });

      const elapsedMs = Math.max(0, nowMs - msg.sentAtMs);
      const projected = projectVideoTargetTimeS(
        msg.targetTimeS,
        elapsedMs,
        rate,
        msg.playing && !decision.shouldPause,
        msg.durationS ?? undefined,
      );

      if (!msg.mediaUrl || decision.shouldPause || !projected.inRange) {
        if (!el.paused) el.pause();
        if (msg.mediaUrl && el.readyState >= 1 && Math.abs(el.currentTime - projected.timeS) > 0.05) {
          try {
            el.currentTime = projected.timeS;
          } catch {
            /* 元数据尚未就绪时忽略 */
          }
        }
        setDisplayTimeS(projected.timeS);
        setDriftMs(0);
        return;
      }

      if (el.readyState < 1) {
        setDisplayTimeS(projected.timeS);
        setDriftMs(0);
        return;
      }

      const actual = Number.isFinite(el.currentTime) ? el.currentTime : 0;
      const curDriftS = actual - projected.timeS;
      if (shouldResyncVideo(actual, projected.timeS)) {
        try {
          el.currentTime = projected.timeS;
          setDisplayTimeS(projected.timeS);
          setDriftMs(0);
        } catch {
          setDisplayTimeS(actual);
          setDriftMs(Math.round(curDriftS * 1000));
        }
      } else {
        setDisplayTimeS(actual);
        setDriftMs(Math.round(curDriftS * 1000));
      }

      if (el.paused) {
        void el.play().catch(() => {
          /* 自动播放受限时同步落入应用内静音态并重试，避免看门狗切回非静音循环失败 */
          if (!el.muted) {
            updateLocalMuteOverride(true);
            el.muted = true;
            void el.play().catch(() => {});
          }
        });
      }
    },
    [updateLocalMuteOverride],
  );

  const applySyncRef = useRef(applySyncToVideo);
  applySyncRef.current = applySyncToVideo;

  const revealHud = useCallback(() => {
    setHudVisible(true);
    if (hudTimerRef.current !== null) {
      window.clearTimeout(hudTimerRef.current);
    }
    hudTimerRef.current = window.setTimeout(() => {
      setHudVisible(false);
    }, 2500);
  }, []);

  const toggleFullscreen = useCallback(() => {
    if (typeof document === 'undefined') return;
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => {});
    } else {
      const target = rootRef.current ?? document.documentElement;
      void target.requestFullscreen?.().catch(() => {});
    }
  }, []);

  // 设置窗口标题与全黑页体样式
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const prevTitle = document.title;
    const prevBg = document.body.style.background;
    const prevOverflow = document.body.style.overflow;
    document.title = 'RoboATC · Stage LED Output';
    document.body.style.background = '#000000';
    document.body.style.overflow = 'hidden';
    revealHud();
    return () => {
      document.title = prevTitle;
      document.body.style.background = prevBg;
      document.body.style.overflow = prevOverflow;
      if (hudTimerRef.current !== null) {
        window.clearTimeout(hudTimerRef.current);
      }
    };
  }, [revealHud]);

  // 全屏状态监听与快捷键（F 切换全屏）
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onFsChange = () => setFullscreen(Boolean(document.fullscreenElement));
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === 'f' || e.key === 'F') {
        e.preventDefault();
        toggleFullscreen();
      }
    };
    document.addEventListener('fullscreenchange', onFsChange);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('fullscreenchange', onFsChange);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [toggleFullscreen]);

  // 同步本地静音/音量变更到 <video>
  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    el.muted = effectiveMuted;
    el.volume = Math.max(0, Math.min(1, effectiveVolume));
  }, [effectiveMuted, effectiveVolume]);

  // BroadcastChannel 通信、握手、心跳看门狗与断链自动黑屏保护
  useEffect(() => {
    if (typeof window === 'undefined' || typeof BroadcastChannel === 'undefined') {
      return;
    }
    const ch = new BroadcastChannel(STAGE_VIDEO_CHANNEL);
    channelRef.current = ch;
    const origin = getStageOrigin();

    const postHello = () => {
      const msg: StageVideoHelloMessage = {
        protocol: STAGE_VIDEO_PROTOCOL,
        v: STAGE_VIDEO_PROTOCOL_VERSION,
        type: 'stage-hello',
        senderId: senderIdRef.current,
        origin,
        seq: seqRef.current++,
        sentAtMs: Date.now(),
      };
      try {
        ch.postMessage(msg);
      } catch {
        /* ignore */
      }
    };

    const postAck = (blackoutOverride?: boolean) => {
      const el = videoRef.current;
      const actualTimeS = el && Number.isFinite(el.currentTime) ? Number(el.currentTime.toFixed(3)) : 0;
      const msg: StageVideoAckMessage = {
        protocol: STAGE_VIDEO_PROTOCOL,
        v: STAGE_VIDEO_PROTOCOL_VERSION,
        type: 'stage-ack',
        senderId: senderIdRef.current,
        origin,
        seq: seqRef.current++,
        sentAtMs: Date.now(),
        actualTimeS,
        driftMs: driftMsRef.current,
        blackoutActive: blackoutOverride ?? safetyRef.current.shouldBlackout,
        fullscreen: fullscreenRef.current,
        mediaReady: mediaReadyRef.current,
        error: mediaErrorRef.current,
      };
      try {
        ch.postMessage(msg);
      } catch {
        /* ignore */
      }
    };

    const postStageGoodbye = () => {
      const msg: StageVideoGoodbyeMessage = {
        protocol: STAGE_VIDEO_PROTOCOL,
        v: STAGE_VIDEO_PROTOCOL_VERSION,
        type: 'stage-goodbye',
        role: 'stage',
        senderId: senderIdRef.current,
        origin,
        seq: seqRef.current++,
        sentAtMs: Date.now(),
      };
      try {
        ch.postMessage(msg);
      } catch {
        /* ignore */
      }
    };

    const onMessage = (ev: MessageEvent) => {
      const checked = validateStageVideoMessage(ev.data, { expectedOrigin: origin });
      if (!checked.ok) return; // 静默丢弃非同源或损坏脏消息
      const msg = checked.message;
      if (msg.senderId === senderIdRef.current) return;

      const nowMs = Date.now();
      switch (msg.type) {
        case 'stage-sync': {
          lastMasterAtRef.current = nowMs;
          latestSyncRef.current = msg;
          const nextForced = { active: false, estopActive: msg.estopActive, reason: 'none' as StageBlackoutReason };
          forcedBlackoutRef.current = nextForced;
          setConnected(true);
          setEverConnected(true);
          setSyncMsg(msg);
          setForcedBlackout(nextForced);
          applySyncRef.current(msg, nowMs);
          break;
        }
        case 'stage-blackout': {
          if (videoRef.current && !videoRef.current.paused) {
            videoRef.current.pause();
          }
          const nextForced = {
            active: true,
            estopActive: msg.estopActive,
            reason: msg.reason,
          };
          forcedBlackoutRef.current = nextForced;
          safetyRef.current = {
            shouldBlackout: true,
            shouldPause: true,
            reason: msg.reason,
          };
          if (msg.reason === 'disconnected') {
            latestSyncRef.current = null;
            lastMasterAtRef.current = 0;
            setConnected(false);
            setSyncMsg(null);
          } else {
            lastMasterAtRef.current = nowMs;
            if (latestSyncRef.current) {
              latestSyncRef.current = {
                ...latestSyncRef.current,
                playing: false,
                estopActive: msg.estopActive || latestSyncRef.current.estopActive,
              };
            }
          }
          setForcedBlackout(nextForced);
          if (msg.reason !== 'disconnected') {
            postAck(true);
          }
          break;
        }
        case 'stage-goodbye': {
          if (msg.role === 'master') {
            if (videoRef.current && !videoRef.current.paused) {
              videoRef.current.pause();
            }
            const nextForced = {
              active: true,
              estopActive: false,
              reason: 'disconnected' as StageBlackoutReason,
            };
            forcedBlackoutRef.current = nextForced;
            safetyRef.current = {
              shouldBlackout: true,
              shouldPause: true,
              reason: 'disconnected',
            };
            latestSyncRef.current = null;
            lastMasterAtRef.current = 0;
            setConnected(false);
            setSyncMsg(null);
            setForcedBlackout(nextForced);
          }
          break;
        }
        default:
          break;
      }
    };

    ch.addEventListener('message', onMessage);
    postHello();

    // 每 250ms 执行看门狗超时检测与持续锁相，每 500ms 回传 ack / 重发握手
    let tickCount = 0;
    const watchdog = window.setInterval(() => {
      tickCount++;
      const nowMs = Date.now();
      const lastAt = lastMasterAtRef.current;

      if (lastAt === 0) {
        if (tickCount % 4 === 0) postHello();
        return;
      }

      if (nowMs - lastAt > STAGE_VIDEO_TIMEOUT_MS) {
        // 超时断链：立即强制暂停并切纯黑安全保护，清空旧快照与主控时间戳
        if (videoRef.current && !videoRef.current.paused) {
          videoRef.current.pause();
        }
        const nextForced = {
          active: true,
          estopActive: false,
          reason: 'disconnected' as StageBlackoutReason,
        };
        forcedBlackoutRef.current = nextForced;
        safetyRef.current = {
          shouldBlackout: true,
          shouldPause: true,
          reason: 'disconnected',
        };
        latestSyncRef.current = null;
        lastMasterAtRef.current = 0;
        setConnected(false);
        setSyncMsg(null);
        setForcedBlackout(nextForced);
        postHello();
        return;
      }

      if (latestSyncRef.current && !forcedBlackoutRef.current.active) {
        applySyncRef.current(latestSyncRef.current, nowMs);
      } else if (forcedBlackoutRef.current.active && videoRef.current && !videoRef.current.paused) {
        videoRef.current.pause();
      }
      if (tickCount % 2 === 0) {
        postAck();
      }
    }, 250);

    window.addEventListener('beforeunload', postStageGoodbye);
    window.addEventListener('pagehide', postStageGoodbye);

    return () => {
      window.clearInterval(watchdog);
      window.removeEventListener('beforeunload', postStageGoodbye);
      window.removeEventListener('pagehide', postStageGoodbye);
      postStageGoodbye();
      ch.removeEventListener('message', onMessage);
      ch.close();
      channelRef.current = null;
    };
  }, []);

  const statusText = safety.reason === 'estop'
    ? S.estopBlackout
    : connected
      ? S.connected
      : everConnected
        ? S.disconnected
        : S.waiting;

  const statusColor = safety.reason === 'estop'
    ? '#f85149'
    : connected
      ? '#3fb950'
      : '#d29922';

  const fps = syncMsg?.fps ?? 30;
  const timecode = formatVideoTimecode(displayTimeS, fps);
  const overlayText = !safety.shouldBlackout ? syncMsg?.activeOverlayText ?? null : null;

  return (
    <div
      ref={rootRef}
      className="stage-video-root"
      data-stage-connected={connected ? 'true' : 'false'}
      data-stage-blackout={safety.shouldBlackout ? 'true' : 'false'}
      data-blackout-reason={safety.reason}
      onMouseMove={revealHud}
      onMouseEnter={revealHud}
      onDoubleClick={toggleFullscreen}
      style={{
        position: 'fixed',
        inset: 0,
        width: '100vw',
        height: '100vh',
        margin: 0,
        padding: 0,
        background: '#000000',
        overflow: 'hidden',
        userSelect: 'none',
        cursor: hudVisible ? 'default' : 'none',
      }}
    >
      {/* 纯净全屏舞台视频层 */}
      <video
        ref={videoRef}
        className="stage-video-player"
        playsInline
        muted={effectiveMuted}
        onLoadedMetadata={() => {
          setMediaReady(true);
          setMediaError(null);
          if (latestSyncRef.current && !forcedBlackoutRef.current.active) {
            applySyncRef.current(latestSyncRef.current, Date.now());
          }
        }}
        onError={() => {
          setMediaReady(false);
          setMediaError('stage_video_decode_error');
        }}
        style={{
          position: 'absolute',
          inset: 0,
          width: '100%',
          height: '100%',
          objectFit: effectiveFitMode,
          background: '#000000',
          opacity: safety.shouldBlackout ? 0 : 1,
          transition: 'opacity 80ms linear',
          display: 'block',
        }}
      />

      {/* 安全纯黑幕布（黑屏态完全遮盖画面与字幕，绝不向舞台输出杂光或故障框） */}
      {safety.shouldBlackout && (
        <div
          className="stage-video-blackout-veil"
          aria-hidden="true"
          style={{
            position: 'absolute',
            inset: 0,
            background: '#000000',
            zIndex: 5,
          }}
        />
      )}

      {/* 字幕/叠加文案区段（仅非黑屏时显示） */}
      {overlayText && (
        <div
          className="stage-video-overlay"
          role="region"
          aria-live="polite"
          style={{
            position: 'absolute',
            left: '6vw',
            right: '6vw',
            bottom: '6vh',
            zIndex: 10,
            display: 'flex',
            justifyContent: 'center',
            pointerEvents: 'none',
          }}
        >
          <div
            style={{
              maxWidth: '88vw',
              padding: '10px 22px',
              borderRadius: '10px',
              background: 'rgba(0, 0, 0, 0.72)',
              color: '#ffffff',
              fontSize: 'clamp(18px, 3vw, 44px)',
              fontWeight: 600,
              lineHeight: 1.35,
              textAlign: 'center',
              whiteSpace: 'pre-line',
              textShadow: '0 2px 10px rgba(0, 0, 0, 0.85)',
            }}
          >
            {overlayText}
          </div>
        </div>
      )}

      {/* 左上角悬停控制 HUD（静止 2.5s 自动淡出，保持舞台 LED 零杂物） */}
      <div
        className="stage-video-hud"
        onMouseEnter={() => {
          if (hudTimerRef.current !== null) window.clearTimeout(hudTimerRef.current);
          setHudVisible(true);
        }}
        onMouseLeave={revealHud}
        style={{
          position: 'fixed',
          top: '14px',
          insetInlineStart: '14px',
          zIndex: 20,
          display: 'flex',
          alignItems: 'center',
          gap: '8px',
          flexWrap: 'wrap',
          padding: '8px 12px',
          borderRadius: '10px',
          background: 'rgba(13, 17, 23, 0.86)',
          border: '1px solid rgba(240, 246, 252, 0.16)',
          color: '#e6edf3',
          fontSize: '12px',
          fontFamily: 'var(--font-mono, ui-monospace, monospace)',
          backdropFilter: 'blur(8px)',
          opacity: hudVisible ? 1 : 0,
          pointerEvents: hudVisible ? 'auto' : 'none',
          transition: 'opacity 180ms ease',
        }}
      >
        <span
          className="stage-hud-status"
          style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontWeight: 600 }}
        >
          <span
            style={{
              width: '8px',
              height: '8px',
              borderRadius: '999px',
              background: statusColor,
              display: 'inline-block',
            }}
          />
          {statusText}
        </span>

        <span style={{ opacity: 0.75 }}>
          {syncMsg?.mediaRef ?? S.noMedia} · {timecode}
          {connected ? ` · ${driftMs >= 0 ? '+' : ''}${driftMs}ms` : ''}
        </span>

        <button
          type="button"
          className="stage-hud-fullscreen-btn"
          onClick={toggleFullscreen}
          style={{
            padding: '4px 10px',
            borderRadius: '6px',
            border: '1px solid rgba(240, 246, 252, 0.25)',
            background: 'rgba(255, 255, 255, 0.08)',
            color: '#ffffff',
            cursor: 'pointer',
            fontSize: '12px',
          }}
        >
          {fullscreen ? S.exitFullscreen : S.enterFullscreen}
        </button>

        <button
          type="button"
          className="stage-hud-fit-btn"
          onClick={() =>
            setLocalFitOverride((prev) => {
              const cur = prev ?? syncMsg?.fitMode ?? 'contain';
              return cur === 'contain' ? 'cover' : 'contain';
            })
          }
          style={{
            padding: '4px 8px',
            borderRadius: '6px',
            border: '1px solid rgba(240, 246, 252, 0.2)',
            background: 'transparent',
            color: '#e6edf3',
            cursor: 'pointer',
            fontSize: '12px',
          }}
        >
          {effectiveFitMode === 'contain' ? S.fitContain : S.fitCover}
        </button>

        <button
          type="button"
          className="stage-hud-mute-btn"
          aria-pressed={effectiveMuted}
          onClick={() => updateLocalMuteOverride(!effectiveMuted)}
          style={{
            padding: '4px 8px',
            borderRadius: '6px',
            border: '1px solid rgba(240, 246, 252, 0.2)',
            background: 'transparent',
            color: effectiveMuted ? '#d29922' : '#e6edf3',
            cursor: 'pointer',
            fontSize: '12px',
          }}
        >
          {effectiveMuted ? S.muted : S.unmuted}
        </button>

        <span style={{ opacity: 0.55, fontSize: '11px' }}>{S.shortcutHint}</span>
      </div>
    </div>
  );
}
