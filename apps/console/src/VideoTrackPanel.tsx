/**
 * VideoTrackPanel —— §10.11 视频轨控制、小窗监视预览、偏移微调、急停黑屏开关与舞台 LED 大屏弹出面板。
 *
 * 设计要点：
 *  - 所有文案均通过 `strings` prop（附清晰中/英文默认词表）注入，方便第二波一键接入 10 语 `Strings`；
 *  - 支持完整面板（项目准备/路径编排页）与 `compact` 紧凑条（现场演控页）双模式；
 *  - 应用内静音与独立音量滑块仅作用于 `<video>` 元素，绝不触碰操作系统音量；
 *  - 小窗预览与舞台黑屏/字幕区段实时同步，作为操作员信控监视器（Confidence Monitor）。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  VIDEO_CUE_KINDS,
  formatVideoTimecode,
  videoCueShowTimeS,
  videoTimeToFrame,
  type StageBlackoutReason,
  type StageVideoFitMode,
  type VideoCueKind,
} from '@roboatc/field-model';
import type { VideoSyncApi } from './useVideoSync';
import type { Strings } from './ui-strings';

export interface VideoTrackPanelStrings {
  title: string;
  empty: string;
  loading: string;
  refOnly: string;
  importBtn: string;
  clearBtn: string;
  offsetLabel: string;
  mutedLabel: string;
  unmutedLabel: string;
  volumeLabel: string;
  blackoutOnEstopLabel: string;
  manualBlackoutOn: string;
  manualBlackoutOff: string;
  fitModeLabel: string;
  fitContain: string;
  fitCover: string;
  openStageBtn: string;
  focusStageBtn: string;
  closeStageBtn: string;
  stageConnected: string;
  stageDisconnected: string;
  stageFullscreen: string;
  clockReadout: (showS: number, videoS: number) => string;
  syncInfo: (driftMs: number, resyncCount: number) => string;
  tapCueBtn: string;
  addCueBtn: string;
  cueAtLabel: string;
  cueEndLabel: string;
  cueLabelPh: string;
  cueTextPh: string;
  cueKindLabel: string;
  cueListLabel: string;
  delCueLabel: string;
  cueDefaultLabel: string;
  kindMarker: string;
  kindBlackout: string;
  kindOverlay: string;
  kindChapter: string;
  triggeredTitle: string;
  cueFired: (label: string, showS: number) => string;
  blackoutReason: (reason: StageBlackoutReason) => string;
  loadErr: (code: string) => string;
}

export const VIDEO_PANEL_STRINGS_ZH: VideoTrackPanelStrings = {
  title: '舞台视频轨 & LED 大屏',
  empty: '未导入视频',
  loading: '校验视频元数据…',
  refOnly: '仅文件名引用',
  importBtn: '导入视频',
  clearBtn: '移除',
  offsetLabel: '偏移 (s)',
  mutedLabel: '视频静音',
  unmutedLabel: '视频有声',
  volumeLabel: '应用内音量',
  blackoutOnEstopLabel: '急停自动黑屏',
  manualBlackoutOn: '解除黑屏',
  manualBlackoutOff: '舞台黑屏',
  fitModeLabel: '画面适配模式',
  fitContain: '完整适配',
  fitCover: '铺满裁剪',
  openStageBtn: '弹出舞台 LED 大屏',
  focusStageBtn: '切至 LED 大屏',
  closeStageBtn: '关闭大屏',
  stageConnected: 'LED 大屏已同步',
  stageDisconnected: 'LED 大屏未连接',
  stageFullscreen: '全屏中',
  clockReadout: (showS, videoS) => `演出 ${showS.toFixed(2)}s · 视频 ${videoS.toFixed(2)}s`,
  syncInfo: (driftMs, resyncCount) => `漂移 ${driftMs >= 0 ? '+' : ''}${driftMs}ms · 校时 ${resyncCount}`,
  tapCueBtn: '当前时刻打点',
  addCueBtn: '添加卡点',
  cueAtLabel: '起始 (s)',
  cueEndLabel: '结束 (s)',
  cueLabelPh: '卡点/章节/字幕标签',
  cueTextPh: '大屏字幕文案（可选）',
  cueKindLabel: '视频卡点类别',
  cueListLabel: '视频卡点列表',
  delCueLabel: '删除视频卡点',
  cueDefaultLabel: '视频卡点',
  kindMarker: '标记',
  kindBlackout: '黑屏段',
  kindOverlay: '字幕',
  kindChapter: '章节',
  triggeredTitle: '最近触发',
  cueFired: (label, showS) => `${label} @ ${showS.toFixed(2)}s`,
  blackoutReason: (reason) => {
    switch (reason) {
      case 'estop':
        return '急停黑屏保护';
      case 'disconnected':
        return '主控断链黑屏';
      case 'manual-blackout':
        return '手动舞台黑屏';
      case 'cue-blackout':
        return '卡点黑屏区段';
      case 'show-stopped':
        return '停演待机黑屏';
      case 'out-of-range':
        return '片外纯黑待机';
      case 'no-media':
        return '无视频画面';
      case 'none':
      default:
        return '';
    }
  },
  loadErr: (code) => `视频加载失败：${code}`,
};

export const VIDEO_PANEL_STRINGS_EN: VideoTrackPanelStrings = {
  title: 'Stage Video Track & LED Output',
  empty: 'No video loaded',
  loading: 'Validating video metadata…',
  refOnly: 'Reference only',
  importBtn: 'Import Video',
  clearBtn: 'Remove',
  offsetLabel: 'Offset (s)',
  mutedLabel: 'Video Muted',
  unmutedLabel: 'Video Audio',
  volumeLabel: 'In-app volume',
  blackoutOnEstopLabel: 'Blackout on E-Stop',
  manualBlackoutOn: 'Exit Blackout',
  manualBlackoutOff: 'Stage Blackout',
  fitModeLabel: 'Fit Mode',
  fitContain: 'Contain',
  fitCover: 'Cover',
  openStageBtn: 'Open Stage LED Screen',
  focusStageBtn: 'Focus LED Screen',
  closeStageBtn: 'Close LED',
  stageConnected: 'LED Linked',
  stageDisconnected: 'LED Offline',
  stageFullscreen: 'Fullscreen',
  clockReadout: (showS, videoS) => `Show ${showS.toFixed(2)}s · Video ${videoS.toFixed(2)}s`,
  syncInfo: (driftMs, resyncCount) => `Drift ${driftMs >= 0 ? '+' : ''}${driftMs}ms · Resync ${resyncCount}`,
  tapCueBtn: 'Tap Cue',
  addCueBtn: 'Add Cue',
  cueAtLabel: 'At (s)',
  cueEndLabel: 'End (s)',
  cueLabelPh: 'Cue / chapter / subtitle label',
  cueTextPh: 'Stage overlay text (optional)',
  cueKindLabel: 'Video cue kind',
  cueListLabel: 'Video cue list',
  delCueLabel: 'Delete video cue',
  cueDefaultLabel: 'Video Cue',
  kindMarker: 'Marker',
  kindBlackout: 'Blackout',
  kindOverlay: 'Overlay',
  kindChapter: 'Chapter',
  triggeredTitle: 'Triggered',
  cueFired: (label, showS) => `${label} @ ${showS.toFixed(2)}s`,
  blackoutReason: (reason) => {
    switch (reason) {
      case 'estop':
        return 'E-STOP BLACKOUT';
      case 'disconnected':
        return 'LINK LOST BLACKOUT';
      case 'manual-blackout':
        return 'MANUAL BLACKOUT';
      case 'cue-blackout':
        return 'CUE BLACKOUT';
      case 'show-stopped':
        return 'STANDBY BLACKOUT';
      case 'out-of-range':
        return 'OUT OF RANGE';
      case 'no-media':
        return 'NO MEDIA';
      case 'none':
      default:
        return '';
    }
  },
  loadErr: (code) => `Video error: ${code}`,
};

export function videoPanelStringsFromI18n(S: Strings): VideoTrackPanelStrings {
  return {
    title: S.vdTitle,
    empty: S.vdEmpty,
    loading: S.vdLoading,
    refOnly: S.vdRefOnly,
    importBtn: S.vdImport,
    clearBtn: S.vdClear,
    offsetLabel: S.vdOffset,
    mutedLabel: S.vdMuted,
    unmutedLabel: S.vdUnmuted,
    volumeLabel: S.vdVolume,
    blackoutOnEstopLabel: S.vdBlackoutOnEstop,
    manualBlackoutOn: S.vdManualBlackoutOn,
    manualBlackoutOff: S.vdManualBlackoutOff,
    fitModeLabel: S.vdFitMode,
    fitContain: S.vdFitContain,
    fitCover: S.vdFitCover,
    openStageBtn: S.vdOpenStage,
    focusStageBtn: S.vdFocusStage,
    closeStageBtn: S.vdCloseStage,
    stageConnected: S.vdStageConnected,
    stageDisconnected: S.vdStageDisconnected,
    stageFullscreen: S.vdStageFullscreen,
    clockReadout: S.vdClockReadout,
    syncInfo: S.vdSyncInfo,
    tapCueBtn: S.vdTapCue,
    addCueBtn: S.vdAddCue,
    cueAtLabel: S.vdCueAt,
    cueEndLabel: S.vdCueEnd,
    cueLabelPh: S.vdCueLabelPh,
    cueTextPh: S.vdCueTextPh,
    cueKindLabel: S.vdCueKind,
    cueListLabel: S.vdCueList,
    delCueLabel: S.vdDelCue,
    cueDefaultLabel: S.vdCueDefault,
    kindMarker: S.vdKindMarker,
    kindBlackout: S.vdKindBlackout,
    kindOverlay: S.vdKindOverlay,
    kindChapter: S.vdKindChapter,
    triggeredTitle: S.vdTriggeredTitle,
    cueFired: S.vdCueFired,
    blackoutReason: (reason) => {
      switch (reason) {
        case 'estop':
          return S.vdBkEstop;
        case 'disconnected':
          return S.vdBkDisconnected;
        case 'manual-blackout':
          return S.vdBkManual;
        case 'cue-blackout':
          return S.vdBkCue;
        case 'show-stopped':
          return S.vdBkStopped;
        case 'out-of-range':
          return S.vdBkOutOfRange;
        case 'no-media':
          return S.vdBkNoMedia;
        case 'none':
        default:
          return '';
      }
    },
    loadErr: S.vdLoadErr,
  };
}

export interface VideoTrackPanelProps {
  video: VideoSyncApi;
  /** 当前演出/预演时钟（秒） */
  tShowSeconds: number;
  /** 演出锁定时禁止导入或编辑卡点/偏移（安全黑屏与大屏弹出仍可用） */
  locked: boolean;
  /** 紧凑模式（用于现场演控页状态条） */
  compact?: boolean;
  /** 44px 演控命令栏超紧凑单行状态芯片模式（含黑屏/LED大屏快捷芯片与展开浮层） */
  chipMode?: boolean;
  /** 可选多语言词表覆盖（第二波接 10 语 Strings） */
  strings?: Partial<VideoTrackPanelStrings>;
}

const pillStyle: React.CSSProperties = {
  fontSize: '11px',
  fontFamily: 'var(--font-mono)',
  fontVariantNumeric: 'tabular-nums',
  paddingBlock: '2px',
  paddingInline: '7px',
  borderRadius: '999px',
  border: '1px solid var(--border)',
  background: 'var(--bg-elev)',
  color: 'var(--text-dim)',
  whiteSpace: 'nowrap',
};

const ellipStyle: React.CSSProperties = {
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  minWidth: 0,
};

const rowWrapStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: '6px',
  flexWrap: 'wrap',
  minWidth: 0,
};

const chipBtnStyle: React.CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: '4px',
  fontSize: '11.5px',
  paddingBlock: '3px',
  paddingInline: '7px',
  whiteSpace: 'nowrap',
};

const chipPopoverStyle: React.CSSProperties = {
  position: 'absolute',
  insetBlockStart: 'calc(100% + 6px)',
  insetInlineEnd: 0,
  zIndex: 40,
  minWidth: '290px',
  maxWidth: 'min(380px, 92vw)',
  margin: 0,
  padding: '10px',
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'stretch',
  gap: '7px',
  borderRadius: '10px',
  border: '1px solid var(--border-strong)',
  background: 'var(--bg-panel)',
  boxShadow: 'var(--shadow)',
  fontSize: '12px',
};

const cueFieldStyle: React.CSSProperties = {
  width: '100%',
  minWidth: 0,
  boxSizing: 'border-box',
  fontSize: '12px',
};

const cueNumStyle: React.CSSProperties = {
  ...cueFieldStyle,
  fontFamily: 'var(--font-mono)',
};

const cueFullRowStyle: React.CSSProperties = {
  ...cueFieldStyle,
  gridColumn: '1 / -1',
};

const okPillStyle = (ok: boolean): React.CSSProperties =>
  ok ? { ...pillStyle, borderColor: 'var(--ok-border)', color: 'var(--ok)' } : pillStyle;

export function VideoTrackPanel({
  video,
  tShowSeconds,
  locked,
  compact = false,
  chipMode = false,
  strings,
}: VideoTrackPanelProps): JSX.Element {
  const S = useMemo<VideoTrackPanelStrings>(
    () => ({ ...VIDEO_PANEL_STRINGS_ZH, ...strings }),
    [strings],
  );
  const fileRef = useRef<HTMLInputElement | null>(null);
  const chipWrapRef = useRef<HTMLDivElement | null>(null);
  const [chipOpen, setChipOpen] = useState(false);
  const [cueAtS, setCueAtS] = useState<string>('2.0');
  const [cueEndS, setCueEndS] = useState<string>('');
  const [cueLabel, setCueLabel] = useState<string>('');
  const [cueKind, setCueKind] = useState<VideoCueKind>('marker');
  const [cueText, setCueText] = useState<string>('');

  useEffect(() => {
    if (!chipMode || !chipOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (chipWrapRef.current && !chipWrapRef.current.contains(e.target as Node)) {
        setChipOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setChipOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [chipMode, chipOpen]);

  const {
    track,
    loaded,
    loading,
    muted,
    volume,
    videoTimeS,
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
    stage,
  } = video;

  const kindLabel = (kind: VideoCueKind): string => {
    switch (kind) {
      case 'blackout':
        return S.kindBlackout;
      case 'overlay':
        return S.kindOverlay;
      case 'chapter':
        return S.kindChapter;
      case 'marker':
      default:
        return S.kindMarker;
    }
  };

  const handleAddCue = () => {
    const at = Number(cueAtS);
    if (!Number.isFinite(at) || at < 0) return;
    const endRaw = cueEndS.trim();
    const endVal = endRaw ? Number(endRaw) : undefined;
    const validEnd = endVal !== undefined && Number.isFinite(endVal) && endVal > at ? endVal : undefined;
    video.addCue({
      atS: at,
      ...(validEnd !== undefined ? { endS: validEnd } : {}),
      label: cueLabel.trim() || `${S.cueDefaultLabel} ${at.toFixed(1)}s`,
      kind: cueKind,
      ...(cueText.trim() ? { text: cueText.trim() } : {}),
      frame: videoTimeToFrame(at, track.fps),
    });
    setCueLabel('');
    setCueText('');
    setCueEndS('');
  };

  const handleTapCue = () => {
    const at = Math.max(0, Number((tShowSeconds - track.offsetS).toFixed(2)));
    video.addCue({
      atS: at,
      label: `${S.cueDefaultLabel} ${at.toFixed(2)}s`,
      kind: cueKind,
      frame: videoTimeToFrame(at, track.fps),
    });
  };

  const timecode = formatVideoTimecode(videoTimeS, track.fps);
  const activeOverlayLine =
    activeCues.activeOverlays.length > 0
      ? activeCues.activeOverlays.map((c) => c.text ?? c.label).join(' · ')
      : null;

  if (chipMode) {
    return (
      <div
        ref={chipWrapRef}
        className="video-chip-wrap"
        data-testid="video-chip-mode"
        style={{ position: 'relative', display: 'inline-flex', alignItems: 'center', gap: '4px', minWidth: 0 }}
      >
        <button
          type="button"
          className={`video-blackout-btn ${manualBlackout ? 'active' : ''}`}
          aria-pressed={manualBlackout}
          data-testid="video-chip-blackout"
          style={chipBtnStyle}
          onClick={() => video.setManualBlackout(!manualBlackout)}
        >
          ▣ {manualBlackout ? S.manualBlackoutOn : S.manualBlackoutOff}
        </button>
        <button
          type="button"
          className="video-stage-open-btn"
          data-testid="video-chip-stage"
          style={stage.connected ? { ...chipBtnStyle, borderColor: 'var(--ok-border)', color: 'var(--ok)' } : chipBtnStyle}
          onClick={() => video.openStageWindow()}
        >
          {stage.open ? S.focusStageBtn : S.openStageBtn}
        </button>
        <button
          type="button"
          className="video-chip-expand-btn"
          aria-expanded={chipOpen}
          aria-label={S.title}
          data-testid="video-chip-expand"
          style={{
            ...chipBtnStyle,
            fontSize: '11px',
            maxWidth: '128px',
            overflow: 'hidden',
            border: '1px solid var(--border)',
            borderRadius: '6px',
            background: 'var(--bg-elev)',
            color: safety.shouldBlackout
              ? safety.reason === 'estop'
                ? 'var(--bad)'
                : 'var(--warn)'
              : 'var(--text-dim)',
            cursor: 'pointer',
          }}
          onClick={() => setChipOpen((v) => !v)}
        >
          <span style={ellipStyle}>
            {safety.shouldBlackout ? S.blackoutReason(safety.reason) : (track.ref ?? S.empty)}
          </span>
          <span aria-hidden="true">{chipOpen ? '▴' : '▾'}</span>
        </button>

        {chipOpen && (
          <div
            className="video-chip-popover video-strip"
            role="dialog"
            aria-label={S.title}
            data-testid="video-chip-popover"
            style={chipPopoverStyle}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' }}>
              <span className="video-strip-title" title={track.ref ?? S.empty} style={{ ...ellipStyle, fontWeight: 600 }}>
                ▣ {track.ref ?? S.empty}
              </span>
              <span className="video-pill" style={pillStyle}>
                {playbackRate.toFixed(2)}× · {timecode}
              </span>
            </div>
            <div style={rowWrapStyle}>
              <span className="video-pill" style={pillStyle}>
                {S.clockReadout(tShowSeconds, videoTimeS)}
              </span>
              {loaded && (
                <span className="video-pill" style={pillStyle}>
                  {S.syncInfo(driftMs, resyncCount)}
                </span>
              )}
              <span className={`video-pill ${stage.connected ? 'ok' : ''}`} style={okPillStyle(stage.connected)}>
                {stage.connected ? S.stageConnected : S.stageDisconnected}
              </span>
            </div>
            <div style={rowWrapStyle}>
              <button
                type="button"
                className={`video-mute-btn ${muted ? 'muted' : ''}`}
                aria-pressed={muted}
                onClick={() => video.setMuted(!muted)}
              >
                {muted ? S.mutedLabel : S.unmutedLabel}
              </button>
              <button
                type="button"
                className={`video-blackout-btn ${manualBlackout ? 'active' : ''}`}
                aria-pressed={manualBlackout}
                onClick={() => video.setManualBlackout(!manualBlackout)}
              >
                {manualBlackout ? S.manualBlackoutOn : S.manualBlackoutOff}
              </button>
              {stage.open && (
                <button type="button" className="video-stage-close-btn" onClick={video.closeStageWindow}>
                  {S.closeStageBtn}
                </button>
              )}
            </div>
            {safety.shouldBlackout && (
              <span
                className="video-safety-badge"
                role="status"
                style={{
                  ...pillStyle,
                  borderColor: safety.reason === 'estop' ? 'var(--bad)' : 'var(--warn-border)',
                  color: safety.reason === 'estop' ? 'var(--bad)' : 'var(--warn)',
                }}
              >
                ● {S.blackoutReason(safety.reason)}
              </span>
            )}
          </div>
        )}
      </div>
    );
  }

  if (compact) {
    return (
      <section
        className="video-strip"
        aria-label={S.title}
        style={{
          ...rowWrapStyle,
          gap: '8px',
          paddingBlock: '5px',
          paddingInline: '10px',
          marginBlockEnd: '6px',
          border: '1px solid var(--border)',
          borderRadius: '8px',
          background: 'var(--bg-panel)',
          fontSize: '12px',
        }}
      >
        <span className="video-strip-title" title={track.ref ?? S.empty} style={{ ...ellipStyle, fontWeight: 600, maxWidth: '220px' }}>
          ▣ {track.ref ?? S.empty}
        </span>
        <span className="video-pill" style={pillStyle}>
          {playbackRate.toFixed(2)}× · {timecode}
        </span>
        <span className="video-pill" style={pillStyle}>
          {S.clockReadout(tShowSeconds, videoTimeS)}
        </span>
        {loaded && (
          <span className="video-pill" style={pillStyle}>
            {S.syncInfo(driftMs, resyncCount)}
          </span>
        )}
        <span className={`video-pill ${stage.connected ? 'ok' : ''}`} style={okPillStyle(stage.connected)}>
          {stage.connected ? S.stageConnected : S.stageDisconnected}
          {stage.connected ? ` (${stage.driftMs >= 0 ? '+' : ''}${stage.driftMs}ms)` : ''}
        </span>
        <button
          type="button"
          className={`video-mute-btn ${muted ? 'muted' : ''}`}
          aria-pressed={muted}
          onClick={() => video.setMuted(!muted)}
        >
          {muted ? S.mutedLabel : S.unmutedLabel}
        </button>
        <button
          type="button"
          className={`video-blackout-btn ${manualBlackout ? 'active' : ''}`}
          aria-pressed={manualBlackout}
          onClick={() => video.setManualBlackout(!manualBlackout)}
        >
          {manualBlackout ? S.manualBlackoutOn : S.manualBlackoutOff}
        </button>
        <button type="button" className="video-stage-open-btn" onClick={() => video.openStageWindow()}>
          {stage.open ? S.focusStageBtn : S.openStageBtn}
        </button>
        {safety.shouldBlackout && (
          <span
            className="video-safety-badge"
            role="status"
            style={{
              ...pillStyle,
              borderColor: safety.reason === 'estop' ? 'var(--bad)' : 'var(--warn-border)',
              color: safety.reason === 'estop' ? 'var(--bad)' : 'var(--warn)',
            }}
          >
            ● {S.blackoutReason(safety.reason)}
          </span>
        )}
      </section>
    );
  }

  const videoRefSummary = loading
    ? S.loading
    : loaded
      ? `${track.ref ?? ''} · ${durationS.toFixed(1)}s${track.widthPx && track.heightPx ? ` · ${track.widthPx}×${track.heightPx}` : ''}`
      : track.ref
        ? `${track.ref} (${S.refOnly})`
        : S.empty;

  return (
    <section
      className="video-panel"
      aria-label={S.title}
      style={{
        border: '1px solid var(--border)',
        borderRadius: '10px',
        background: 'var(--bg-panel)',
        paddingBlock: '10px',
        paddingInline: '12px',
        display: 'flex',
        flexDirection: 'column',
        gap: '8px',
        marginBlockStart: '8px',
        minWidth: 0,
        maxWidth: '100%',
        boxSizing: 'border-box',
      }}
    >
      {/* 顶栏：标题、媒体与同步遥测、快捷按钮 */}
      <div className="video-panel-head" style={{ ...rowWrapStyle, justifyContent: 'space-between', gap: '8px' }}>
        <div className="video-panel-title" style={{ ...rowWrapStyle, maxWidth: '100%' }}>
          <h3 style={{ margin: 0, fontSize: '13px', fontWeight: 600 }}>▣ {S.title}</h3>
          <span className={`video-pill ${loaded ? 'ok' : ''}`} title={videoRefSummary} style={{ ...okPillStyle(loaded), ...ellipStyle, maxWidth: '100%' }}>
            {videoRefSummary}
          </span>
          <span className="video-pill" style={pillStyle}>
            {playbackRate.toFixed(2)}× · {timecode}
          </span>
          {loaded && (
            <span className="video-pill" style={pillStyle}>
              {S.syncInfo(driftMs, resyncCount)}
            </span>
          )}
          <span className={`video-pill video-stage-pill ${stage.connected ? 'ok' : ''}`} style={okPillStyle(stage.connected)}>
            {stage.connected ? S.stageConnected : S.stageDisconnected}
            {stage.connected && stage.fullscreen ? ` · ${S.stageFullscreen}` : ''}
          </span>
        </div>

        <div className="video-panel-actions" style={rowWrapStyle}>
          <button
            type="button"
            disabled={locked || loading}
            className="video-import-btn"
            onClick={() => fileRef.current?.click()}
          >
            {S.importBtn}
          </button>
          {track.ref && (
            <button type="button" disabled={locked} className="video-clear-btn" onClick={video.clearVideo}>
              {S.clearBtn}
            </button>
          )}
          <button
            type="button"
            className="video-stage-open-btn"
            onClick={() => video.openStageWindow()}
          >
            {stage.open ? S.focusStageBtn : S.openStageBtn}
          </button>
          {stage.open && (
            <button type="button" className="video-stage-close-btn" onClick={video.closeStageWindow}>
              {S.closeStageBtn}
            </button>
          )}
          <input
            ref={fileRef}
            type="file"
            className="video-file-input"
            accept="video/mp4,video/quicktime,video/webm,.mp4,.mov,.webm,.mkv,.m4v"
            style={{ display: 'none' }}
            onChange={async (e) => {
              const f = e.target.files?.[0];
              if (f) await video.importFile(f);
              e.target.value = '';
            }}
          />
        </div>
      </div>

      {error && (
        <p className="video-error" role="alert" style={{ margin: 0, fontSize: '12px', color: 'var(--bad)' }}>
          ⚠ {S.loadErr(error)}
        </p>
      )}
      {warning && !error && (
        <p className="video-warning" role="status" style={{ margin: 0, fontSize: '11.5px', color: 'var(--warn)' }}>
          ⓘ {warning}
        </p>
      )}

      {/* 主体：左侧小窗预览 + 右侧同步/安全/音量控件（窄侧栏自动堆叠单列） */}
      <div className="video-panel-body" style={{ minWidth: 0 }}>
        {/* 信控小窗预览 */}
        <div
          className="video-preview-box"
          data-blackout={safety.shouldBlackout ? 'true' : 'false'}
          style={{
            position: 'relative',
            width: '100%',
            aspectRatio: '16 / 9',
            borderRadius: '8px',
            overflow: 'hidden',
            background: 'var(--bg-deep)',
            border: '1px solid var(--border)',
          }}
        >
          <video
            ref={video.attachPreviewVideo}
            className="video-preview-el"
            playsInline
            muted={muted || stage.connected}
            style={{
              width: '100%',
              height: '100%',
              objectFit: track.fitMode,
              display: 'block',
              opacity: loaded && !safety.shouldBlackout ? 1 : 0,
              background: 'var(--bg-deep)',
            }}
          />

          {/* 黑屏态遮罩提示（预览小窗可见原因，大屏端纯黑无遮挡） */}
          {safety.shouldBlackout && (
            <div
              className="video-preview-blackout"
              style={{
                position: 'absolute',
                inset: 0,
                background: 'var(--overlay)',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '4px',
                color: safety.reason === 'estop' ? 'var(--bad)' : 'var(--text-dim)',
                fontSize: '11.5px',
                fontFamily: 'var(--font-mono)',
                textAlign: 'center',
                padding: '8px',
              }}
            >
              <strong>{S.blackoutReason(safety.reason)}</strong>
              <span>{timecode}</span>
            </div>
          )}

          {/* 活跃章节角标 + 底部字幕预览 */}
          {activeCues.activeChapter && !safety.shouldBlackout && (
            <span
              className="video-preview-chapter"
              style={{
                position: 'absolute',
                insetBlockStart: '6px',
                insetInlineStart: '6px',
                fontSize: '10.5px',
                paddingBlock: '2px',
                paddingInline: '6px',
                borderRadius: '4px',
                background: 'var(--overlay)',
                color: 'var(--text)',
              }}
            >
              {activeCues.activeChapter.label}
            </span>
          )}
          {activeOverlayLine && !safety.shouldBlackout && (
            <div
              className="video-preview-overlay"
              style={{
                position: 'absolute',
                insetInline: '8px',
                insetBlockEnd: '6px',
                textAlign: 'center',
                fontSize: '11px',
                paddingBlock: '3px',
                paddingInline: '6px',
                borderRadius: '4px',
                background: 'var(--overlay)',
                color: 'var(--text)',
              }}
            >
              {activeOverlayLine}
            </div>
          )}
        </div>

        {/* 右侧控制栏 */}
        <div
          className="video-controls-col"
          style={{ display: 'flex', flexDirection: 'column', gap: '8px', minWidth: 0 }}
        >
          {/* 第一行：偏移微调 + 画面适配 + 静音/应用内音量 */}
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', minWidth: 0 }}>
            <label
              className="video-offset-label"
              style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap', fontSize: '11.5px', color: 'var(--text-dim)' }}
            >
              <span>{S.offsetLabel}</span>
              <button
                type="button"
                disabled={locked}
                aria-label="-0.1s"
                onClick={() => video.setOffsetS(track.offsetS - 0.1)}
              >
                −0.1
              </button>
              <input
                type="number"
                className="video-offset-input"
                step={0.1}
                min={-3600}
                max={3600}
                disabled={locked}
                value={track.offsetS}
                style={{ width: '68px', fontFamily: 'var(--font-mono)', fontSize: '11.5px' }}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  if (Number.isFinite(v)) video.setOffsetS(v);
                }}
              />
              <button
                type="button"
                disabled={locked}
                aria-label="+0.1s"
                onClick={() => video.setOffsetS(track.offsetS + 0.1)}
              >
                +0.1
              </button>
            </label>

            <button
              type="button"
              className={`video-mute-btn ${muted ? 'muted' : ''}`}
              aria-pressed={muted}
              onClick={() => video.setMuted(!muted)}
            >
              {muted ? S.mutedLabel : S.unmutedLabel}
            </button>

            <label
              className="video-volume-label"
              style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '11.5px', color: 'var(--text-dim)' }}
            >
              <span>{S.volumeLabel}</span>
              <input
                type="range"
                className="video-volume-slider"
                min={0}
                max={1}
                step={0.05}
                value={volume}
                aria-label={S.volumeLabel}
                style={{ width: '74px' }}
                onChange={(e) => video.setVolume(Number(e.target.value))}
              />
              <span style={{ fontFamily: 'var(--font-mono)' }}>{Math.round(volume * 100)}%</span>
            </label>
          </div>

          {/* 第二行：急停黑屏开关 + 手动黑屏 + 适配模式 + 时钟读数 */}
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', minWidth: 0 }}>
            <label
              className="video-estop-blackout-toggle"
              style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '12px', cursor: 'pointer' }}
            >
              <input
                type="checkbox"
                checked={track.blackoutOnEstop}
                onChange={(e) => video.setBlackoutOnEstop(e.target.checked)}
              />
              <span>{S.blackoutOnEstopLabel}</span>
            </label>

            <button
              type="button"
              className={`video-blackout-btn ${manualBlackout ? 'active' : ''}`}
              aria-pressed={manualBlackout}
              onClick={() => video.setManualBlackout(!manualBlackout)}
            >
              {manualBlackout ? S.manualBlackoutOn : S.manualBlackoutOff}
            </button>

            <select
              className="video-fit-select"
              aria-label={S.fitModeLabel}
              value={track.fitMode}
              onChange={(e) => video.setFitMode(e.target.value as StageVideoFitMode)}
            >
              <option value="contain">{S.fitContain}</option>
              <option value="cover">{S.fitCover}</option>
            </select>

            <span className="video-pill" style={{ ...pillStyle, maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {S.clockReadout(tShowSeconds, videoTimeS)}
            </span>
          </div>

          {/* 第三行：卡点编辑区（窄栏自适应防 结束(s) / 标签输入框截断） */}
          <div
            className="video-cue-row"
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(84px, 1fr))',
              alignItems: 'center',
              gap: '6px',
              minWidth: 0,
            }}
          >
            <button type="button" disabled={locked} className="video-tap-btn" onClick={handleTapCue}>
              + {S.tapCueBtn}
            </button>
            <input
              type="number"
              className="video-cue-at-input"
              aria-label={S.cueAtLabel}
              placeholder={S.cueAtLabel}
              step={0.1}
              min={0}
              disabled={locked}
              value={cueAtS}
              style={cueNumStyle}
              onChange={(e) => setCueAtS(e.target.value)}
            />
            <input
              type="number"
              className="video-cue-end-input"
              aria-label={S.cueEndLabel}
              placeholder={S.cueEndLabel}
              step={0.1}
              min={0}
              disabled={locked}
              value={cueEndS}
              style={cueNumStyle}
              onChange={(e) => setCueEndS(e.target.value)}
            />
            <select
              className="video-cue-kind-select"
              aria-label={S.cueKindLabel}
              disabled={locked}
              value={cueKind}
              style={cueFieldStyle}
              onChange={(e) => setCueKind(e.target.value as VideoCueKind)}
            >
              {VIDEO_CUE_KINDS.map((k) => (
                <option key={k} value={k}>
                  {kindLabel(k)}
                </option>
              ))}
            </select>
            <input
              type="text"
              className="video-cue-label-input"
              aria-label={S.cueLabelPh}
              placeholder={S.cueLabelPh}
              disabled={locked}
              value={cueLabel}
              style={cueFullRowStyle}
              onChange={(e) => setCueLabel(e.target.value)}
            />
            {cueKind === 'overlay' && (
              <input
                type="text"
                className="video-cue-text-input"
                aria-label={S.cueTextPh}
                placeholder={S.cueTextPh}
                disabled={locked}
                value={cueText}
                style={cueFullRowStyle}
                onChange={(e) => setCueText(e.target.value)}
              />
            )}
            <button type="button" disabled={locked} className="video-add-cue-btn" onClick={handleAddCue}>
              {S.addCueBtn}
            </button>
          </div>
        </div>
      </div>

      {/* 卡点列表 */}
      {track.cues.length > 0 && (
        <div
          className="video-cue-chips"
          aria-label={S.cueListLabel}
          style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', minWidth: 0 }}
        >
          {track.cues.map((c, idx) => (
            <span
              key={c.id ?? idx}
              className={`video-cue-chip kind-${c.kind}`}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '5px',
                fontSize: '11.5px',
                paddingBlock: '2px',
                paddingInline: '8px',
                borderRadius: '999px',
                border: `1px solid ${
                  c.kind === 'blackout'
                    ? 'var(--bad)'
                    : c.kind === 'overlay'
                      ? 'var(--accent-border)'
                      : c.kind === 'chapter'
                        ? 'var(--ok-border)'
                        : 'var(--border)'
                }`,
                background: 'var(--bg-elev)',
                maxWidth: '100%',
              }}
            >
              <strong style={{ fontFamily: 'var(--font-mono)' }}>
                {videoCueShowTimeS(c, track.offsetS).toFixed(2)}s
                {c.endS !== undefined ? `–${(c.endS + track.offsetS).toFixed(2)}s` : ''}
              </strong>
              <span>{c.label}</span>
              <small style={{ color: 'var(--text-dim)' }}>{kindLabel(c.kind)}</small>
              {!locked && (
                <button
                  type="button"
                  className="video-cue-del"
                  aria-label={S.delCueLabel}
                  style={{ border: 'none', background: 'none', color: 'var(--text-dim)', cursor: 'pointer', paddingInline: '2px', paddingBlock: 0 }}
                  onClick={() => video.deleteCue(c.id ?? idx)}
                >
                  ×
                </button>
              )}
            </span>
          ))}
        </div>
      )}

      {/* 最近触发记录 */}
      {recentTriggers.length > 0 && (
        <div
          className="video-trigger-feed"
          role="status"
          aria-label={S.triggeredTitle}
          style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', fontSize: '11.5px' }}
        >
          <span style={{ color: 'var(--text-dim)', fontWeight: 600 }}>{S.triggeredTitle}:</span>
          {recentTriggers.slice(0, 4).map((ev) => (
            <span
              key={ev.seq}
              className="video-trigger-badge"
              style={{
                fontSize: '11.5px',
                fontFamily: 'var(--font-mono)',
                paddingBlock: '2px',
                paddingInline: '8px',
                borderRadius: '999px',
                background: 'var(--accent-bg)',
                color: 'var(--accent)',
              }}
            >
              ★ {S.cueFired(ev.cue.label, ev.showTimeS)}
            </span>
          ))}
        </div>
      )}
    </section>
  );
}
