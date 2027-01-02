/**
 * ReplayMediaBar —— §9.4 录制回放音视频同步复盘条（独立可挂载 UI 模块）。
 *
 * 设计要点：
 *  - 支持在回放页挂载本地音频轨 + 本地视频轨，按回放时钟（JSONL / WPILOG）同步拖拽复盘；
 *  - 在统一时间轴波形条上展示音频卡点、视频卡点与排练打点笔记，支持点击或拖动直接 seek；
 *  - 应用内音视频默认静音且只作用于媒体元素，绝不碰系统音量；
 *  - 全部文案通过 `strings` prop（含中文默认表与英文预置表）注入，严格复用中性灰浅/深 CSS token。
 */
import { useMemo, useRef, useState } from 'react';
import {
  formatOscTimecode,
  type AudioTrack,
  type VideoTrackConfig,
} from '@roboatc/field-model';
import {
  useReplayMediaSync,
  type ReplayMediaSyncApi,
} from './useReplayMediaSync';
import {
  fromReplayControlSnapshot,
  type ReplayAlignedCue,
  type ReplayClockMode,
} from './replayMediaSync';
import type { ReplayControl, ReplayData } from './useReplay';
import type { Strings } from './ui-strings';
import './replayOsc.css';

export interface ReplayMediaBarStrings {
  title: string;
  clockRecording: string;
  clockShow: string;
  playBtn: string;
  pauseBtn: string;
  resyncBtn: string;
  audioLabel: string;
  audioEmpty: string;
  audioImport: string;
  videoLabel: string;
  videoEmpty: string;
  videoImport: string;
  clearBtn: string;
  offsetLabel: string;
  alignHereBtn: string;
  mutedBtn: string;
  unmutedBtn: string;
  previewShow: string;
  previewHide: string;
  driftReadout: (driftMs: number, resyncCount: number) => string;
  scrubLabel: string;
  cuesHeading: string;
  cuesEmpty: string;
  sourceAudio: string;
  sourceVideo: string;
  sourceNote: string;
  errorPrefix: string;
}

export const REPLAY_MEDIA_BAR_STRINGS_ZH: ReplayMediaBarStrings = {
  title: '音视频同步复盘',
  clockRecording: '录制时间轴',
  clockShow: '演出时钟',
  playBtn: '播放',
  pauseBtn: '暂停',
  resyncBtn: '立即对齐',
  audioLabel: '音频轨',
  audioEmpty: '未挂载音频',
  audioImport: '挂载音频',
  videoLabel: '视频轨',
  videoEmpty: '未挂载录像',
  videoImport: '挂载录像',
  clearBtn: '移除',
  offsetLabel: '偏移 (s)',
  alignHereBtn: '起点对齐此处',
  mutedBtn: '已静音',
  unmutedBtn: '有声',
  previewShow: '展开视频窗',
  previewHide: '收起视频窗',
  driftReadout: (driftMs, resyncCount) =>
    `漂移 ${driftMs >= 0 ? '+' : ''}${driftMs}ms · 校时 ${resyncCount}`,
  scrubLabel: '音视频同步拖拽时间轴',
  cuesHeading: '对齐卡点',
  cuesEmpty: '当前时间轴暂无卡点或笔记',
  sourceAudio: '音频',
  sourceVideo: '视频',
  sourceNote: '笔记',
  errorPrefix: '媒体加载异常：',
};

export const REPLAY_MEDIA_BAR_STRINGS_EN: ReplayMediaBarStrings = {
  title: 'A/V Sync Replay Review',
  clockRecording: 'Recording Clock',
  clockShow: 'Show Clock',
  playBtn: 'Play',
  pauseBtn: 'Pause',
  resyncBtn: 'Resync Now',
  audioLabel: 'Audio Track',
  audioEmpty: 'No audio attached',
  audioImport: 'Attach Audio',
  videoLabel: 'Video Track',
  videoEmpty: 'No video attached',
  videoImport: 'Attach Video',
  clearBtn: 'Remove',
  offsetLabel: 'Offset (s)',
  alignHereBtn: 'Align Start Here',
  mutedBtn: 'Muted',
  unmutedBtn: 'Audio On',
  previewShow: 'Show Video',
  previewHide: 'Hide Video',
  driftReadout: (driftMs, resyncCount) =>
    `Drift ${driftMs >= 0 ? '+' : ''}${driftMs}ms · Resync ${resyncCount}`,
  scrubLabel: 'Synchronized A/V replay timeline',
  cuesHeading: 'Aligned Cues',
  cuesEmpty: 'No aligned cues or notes on timeline',
  sourceAudio: 'Audio',
  sourceVideo: 'Video',
  sourceNote: 'Note',
  errorPrefix: 'Media error: ',
};

export function replayMediaBarStringsFromI18n(S: Strings): ReplayMediaBarStrings {
  return {
    title: S.rpmTitle,
    clockRecording: S.rpmClockRecording,
    clockShow: S.rpmClockShow,
    playBtn: S.rpmPlayBtn,
    pauseBtn: S.rpmPauseBtn,
    resyncBtn: S.rpmResyncBtn,
    audioLabel: S.rpmAudioLabel,
    audioEmpty: S.rpmAudioEmpty,
    audioImport: S.rpmAudioImport,
    videoLabel: S.rpmVideoLabel,
    videoEmpty: S.rpmVideoEmpty,
    videoImport: S.rpmVideoImport,
    clearBtn: S.rpmClearBtn,
    offsetLabel: S.rpmOffsetLabel,
    alignHereBtn: S.rpmAlignHereBtn,
    mutedBtn: S.rpmMutedBtn,
    unmutedBtn: S.rpmUnmutedBtn,
    previewShow: S.rpmPreviewShow,
    previewHide: S.rpmPreviewHide,
    driftReadout: S.rpmDriftReadout,
    scrubLabel: S.rpmScrubLabel,
    cuesHeading: S.rpmCuesHeading,
    cuesEmpty: S.rpmCuesEmpty,
    sourceAudio: S.rpmSourceAudio,
    sourceVideo: S.rpmSourceVideo,
    sourceNote: S.rpmSourceNote,
    errorPrefix: S.rpmErrorPrefix,
  };
}

export interface ReplayMediaBarProps {
  media: ReplayMediaSyncApi;
  replayTimeS: number;
  durationS: number;
  playing: boolean;
  rate: number;
  onSeek: (timeS: number) => void;
  onTogglePlay?: () => void;
  i18n?: Strings;
  strings?: Partial<ReplayMediaBarStrings>;
  compact?: boolean;
  /** 紧凑折叠模式（适配活跃回放一屏锁死布局，折叠态保留顶栏时钟/走带/静音状态） */
  collapsible?: boolean;
  defaultCollapsed?: boolean;
}

export function ReplayMediaBar({
  media,
  replayTimeS,
  durationS,
  playing,
  rate,
  onSeek,
  onTogglePlay,
  i18n,
  strings,
  compact = false,
  collapsible = false,
  defaultCollapsed = false,
}: ReplayMediaBarProps): JSX.Element {
  const S = useMemo<ReplayMediaBarStrings>(
    () => ({
      ...(i18n ? replayMediaBarStringsFromI18n(i18n) : REPLAY_MEDIA_BAR_STRINGS_ZH),
      ...strings,
    }),
    [i18n, strings],
  );
  const audioInputRef = useRef<HTMLInputElement | null>(null);
  const videoInputRef = useRef<HTMLInputElement | null>(null);
  const draggingRef = useRef(false);
  const [showVideoPreview, setShowVideoPreview] = useState(true);
  const [collapsed, setCollapsed] = useState<boolean>(Boolean(collapsible && defaultCollapsed));

  const totalS = Math.max(
    1,
    durationS,
    media.audio.durationS + Math.max(0, media.audio.offsetS),
    media.video.durationS + Math.max(0, media.video.offsetS),
  );
  const waveW = 100;
  const waveH = 28;
  const xOfS = (sec: number): number => Math.max(0, Math.min(waveW, (sec / totalS) * waveW));
  const playheadX = xOfS(replayTimeS);

  const activeCueIds = useMemo(
    () => new Set(media.activeCues.map((c) => `${c.source}:${c.id}`)),
    [media.activeCues],
  );

  const seekFromClientX = (el: SVGSVGElement, clientX: number) => {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return;
    const frac = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    onSeek(Number((frac * totalS).toFixed(3)));
  };

  const sourceTag = (cue: ReplayAlignedCue): string => {
    if (cue.source === 'audio') return S.sourceAudio;
    if (cue.source === 'video') return S.sourceVideo;
    return S.sourceNote;
  };

  const clockModeOptions: Array<{ mode: ReplayClockMode; label: string }> = [
    { mode: 'recording', label: S.clockRecording },
    { mode: 'show', label: S.clockShow },
  ];

  const isCollapsed = collapsible && collapsed;

  return (
    <section
      className={`ro-panel ro-replay-bar${compact ? ' is-compact' : ''}${isCollapsed ? ' is-collapsed' : ''}`}
      data-testid="replay-media-bar"
      aria-label={S.title}
    >
      <header className="ro-head">
        <div className="ro-title-group">
          {collapsible && (
            <button
              type="button"
              className="ro-btn ro-btn-collapse"
              aria-expanded={!isCollapsed}
              aria-label={S.title}
              data-testid="replay-media-collapse-toggle"
              onClick={() => setCollapsed((v) => !v)}
            >
              {isCollapsed ? '▸' : '▾'}
            </button>
          )}
          <h3 className="ro-title">{S.title}</h3>
          <span className="ro-pill ro-mono" data-testid="replay-media-timecode">
            {formatOscTimecode(replayTimeS, media.video.fps)}
          </span>
          <span className="ro-pill ro-mono">{rate.toFixed(2)}×</span>
          <div className="ro-seg" role="group" aria-label={S.title}>
            {clockModeOptions.map((opt) => (
              <button
                key={opt.mode}
                type="button"
                className={media.clockMode === opt.mode ? 'is-active' : ''}
                aria-pressed={media.clockMode === opt.mode}
                onClick={() => media.setClockMode(opt.mode)}
              >
                {opt.label}
              </button>
            ))}
          </div>
          {isCollapsed && (
            <span className="ro-collapse-summary">
              <button
                type="button"
                className={`ro-btn${media.audio.muted ? ' is-warn' : ''}`}
                aria-pressed={media.audio.muted}
                onClick={() => media.setAudioMuted(!media.audio.muted)}
                data-testid="replay-audio-mute"
              >
                ♪ {media.audio.muted ? S.mutedBtn : S.unmutedBtn}
              </button>
              <button
                type="button"
                className={`ro-btn${media.video.muted ? ' is-warn' : ''}`}
                aria-pressed={media.video.muted}
                onClick={() => media.setVideoMuted(!media.video.muted)}
                data-testid="replay-video-mute"
              >
                ▣ {media.video.muted ? S.mutedBtn : S.unmutedBtn}
              </button>
            </span>
          )}
        </div>

        <div className="ro-actions">
          {onTogglePlay && (
            <button
              type="button"
              className="ro-btn ro-btn-accent"
              onClick={onTogglePlay}
              data-testid="replay-media-play-toggle"
            >
              {playing ? S.pauseBtn : S.playBtn}
            </button>
          )}
          <button
            type="button"
            className="ro-btn"
            onClick={media.forceResync}
            disabled={!media.audio.loaded && !media.video.loaded}
            data-testid="replay-media-resync"
          >
            {S.resyncBtn}
          </button>
        </div>
      </header>

      {!isCollapsed && (
        <>
          {/* 音视频控制双行 */}
          <div className="ro-track-grid">
        {/* 音频轨 */}
        <div className="ro-track-card" data-testid="replay-audio-track">
          <div className="ro-track-row">
            <span className="ro-track-name">♪ {S.audioLabel}</span>
            <span className={`ro-pill ro-mono${media.audio.loaded ? ' is-ok' : ''}`}>
              {media.audio.loaded
                ? `${media.audio.ref ?? ''} · ${media.audio.durationS.toFixed(1)}s`
                : media.audio.ref ?? S.audioEmpty}
            </span>
            {media.audio.loaded && (
              <span className="ro-pill ro-mono">
                {S.driftReadout(media.audio.driftMs, media.audio.resyncCount)}
              </span>
            )}
          </div>
          <div className="ro-track-row">
            <button
              type="button"
              className="ro-btn"
              onClick={() => audioInputRef.current?.click()}
              data-testid="replay-audio-import"
            >
              {S.audioImport}
            </button>
            {media.audio.loaded && (
              <button type="button" className="ro-btn" onClick={media.clearAudio}>
                {S.clearBtn}
              </button>
            )}
            <label className="ro-field">
              <span>{S.offsetLabel}</span>
              <input
                type="number"
                className="ro-num-input"
                step={0.1}
                min={-3600}
                max={3600}
                value={media.audio.offsetS}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  if (Number.isFinite(v)) media.setAudioOffsetS(v);
                }}
              />
            </label>
            <button type="button" className="ro-btn" onClick={media.alignAudioStartToCursor}>
              {S.alignHereBtn}
            </button>
            <button
              type="button"
              className={`ro-btn${media.audio.muted ? ' is-warn' : ''}`}
              aria-pressed={media.audio.muted}
              onClick={() => media.setAudioMuted(!media.audio.muted)}
              data-testid="replay-audio-mute"
            >
              {media.audio.muted ? S.mutedBtn : S.unmutedBtn}
            </button>
            <input
              ref={audioInputRef}
              type="file"
              accept=".mp3,.wav,.aac,.m4a,.flac,.aiff,audio/mpeg,audio/wav,audio/aac,audio/mp4,audio/flac"
              style={{ display: 'none' }}
              onChange={async (e) => {
                const f = e.target.files?.[0];
                if (f) await media.importAudioFile(f);
                e.target.value = '';
              }}
            />
          </div>
          {media.audio.error && (
            <p className="ro-alert is-bad" role="alert">
              {S.errorPrefix}
              {media.audio.error}
            </p>
          )}
        </div>

        {/* 视频轨 */}
        <div className="ro-track-card" data-testid="replay-video-track">
          <div className="ro-track-row">
            <span className="ro-track-name">▣ {S.videoLabel}</span>
            <span className={`ro-pill ro-mono${media.video.loaded ? ' is-ok' : ''}`}>
              {media.video.loaded
                ? `${media.video.ref ?? ''} · ${media.video.durationS.toFixed(1)}s${
                    media.video.widthPx && media.video.heightPx
                      ? ` · ${media.video.widthPx}×${media.video.heightPx}`
                      : ''
                  }`
                : media.video.ref ?? S.videoEmpty}
            </span>
            {media.video.loaded && (
              <span className="ro-pill ro-mono">
                {S.driftReadout(media.video.driftMs, media.video.resyncCount)}
              </span>
            )}
          </div>
          <div className="ro-track-row">
            <button
              type="button"
              className="ro-btn"
              onClick={() => videoInputRef.current?.click()}
              data-testid="replay-video-import"
            >
              {S.videoImport}
            </button>
            {media.video.loaded && (
              <>
                <button type="button" className="ro-btn" onClick={media.clearVideo}>
                  {S.clearBtn}
                </button>
                <button
                  type="button"
                  className="ro-btn"
                  onClick={() => setShowVideoPreview((v) => !v)}
                >
                  {showVideoPreview ? S.previewHide : S.previewShow}
                </button>
              </>
            )}
            <label className="ro-field">
              <span>{S.offsetLabel}</span>
              <input
                type="number"
                className="ro-num-input"
                step={0.1}
                min={-3600}
                max={3600}
                value={media.video.offsetS}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  if (Number.isFinite(v)) media.setVideoOffsetS(v);
                }}
              />
            </label>
            <button type="button" className="ro-btn" onClick={media.alignVideoStartToCursor}>
              {S.alignHereBtn}
            </button>
            <button
              type="button"
              className={`ro-btn${media.video.muted ? ' is-warn' : ''}`}
              aria-pressed={media.video.muted}
              onClick={() => media.setVideoMuted(!media.video.muted)}
              data-testid="replay-video-mute"
            >
              {media.video.muted ? S.mutedBtn : S.unmutedBtn}
            </button>
            <input
              ref={videoInputRef}
              type="file"
              accept=".mp4,.m4v,.mov,.webm,.mkv,video/mp4,video/quicktime,video/webm,video/x-matroska"
              style={{ display: 'none' }}
              onChange={async (e) => {
                const f = e.target.files?.[0];
                if (f) await media.importVideoFile(f);
                e.target.value = '';
              }}
            />
          </div>
          {media.video.warning && (
            <p className="ro-alert is-warn" role="status">
              {media.video.warning}
            </p>
          )}
          {media.video.error && (
            <p className="ro-alert is-bad" role="alert">
              {S.errorPrefix}
              {media.video.error}
            </p>
          )}
        </div>
      </div>

      {/* 可拖拽同步波形与对齐卡点标尺 */}
      <div className="ro-scrub-wrap">
        <svg
          viewBox={`0 0 ${waveW} ${waveH}`}
          preserveAspectRatio="none"
          className="ro-scrub-svg"
          role="slider"
          aria-label={S.scrubLabel}
          aria-valuemin={0}
          aria-valuemax={Number(totalS.toFixed(2))}
          aria-valuenow={Number(replayTimeS.toFixed(2))}
          tabIndex={0}
          data-testid="replay-media-scrub"
          onPointerDown={(e) => {
            draggingRef.current = true;
            e.currentTarget.setPointerCapture(e.pointerId);
            seekFromClientX(e.currentTarget, e.clientX);
          }}
          onPointerMove={(e) => {
            if (!draggingRef.current) return;
            seekFromClientX(e.currentTarget, e.clientX);
          }}
          onPointerUp={(e) => {
            draggingRef.current = false;
            if (e.currentTarget.hasPointerCapture(e.pointerId)) {
              e.currentTarget.releasePointerCapture(e.pointerId);
            }
          }}
          onPointerCancel={() => {
            draggingRef.current = false;
          }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowLeft') {
              e.preventDefault();
              onSeek(Math.max(0, Number((replayTimeS - 0.1).toFixed(3))));
            } else if (e.key === 'ArrowRight') {
              e.preventDefault();
              onSeek(Math.min(totalS, Number((replayTimeS + 0.1).toFixed(3))));
            }
          }}
        >
          <line x1={0} x2={waveW} y1={waveH / 2} y2={waveH / 2} className="ro-wave-midline" />
          {media.audio.waveformPeaks.length > 0 &&
            (() => {
              const dur = media.audio.durationS > 0 ? media.audio.durationS : totalS;
              const startX = xOfS(media.audio.offsetS);
              const endX = xOfS(media.audio.offsetS + dur);
              const spanW = Math.max(1, endX - startX);
              const barW = spanW / media.audio.waveformPeaks.length;
              return media.audio.waveformPeaks.map((p, idx) => {
                const h = Math.max(0.8, p * (waveH - 8));
                const x = startX + idx * barW;
                return (
                  <rect
                    key={idx}
                    x={x}
                    y={(waveH - h) / 2}
                    width={Math.max(0.25, barW * 0.7)}
                    height={h}
                    className={x <= playheadX ? 'ro-wave-bar is-played' : 'ro-wave-bar'}
                  />
                );
              });
            })()}

          {media.alignedCues.map((cue) => {
            const cx = xOfS(cue.replayTimeS);
            const active = activeCueIds.has(`${cue.source}:${cue.id}`);
            return (
              <g
                key={`${cue.source}:${cue.id}:${cue.replayTimeS}`}
                className={`ro-cue-pin src-${cue.source}${active ? ' is-active' : ''}`}
              >
                <line x1={cx} x2={cx} y1={1} y2={waveH - 1} />
                <polygon points={`${cx - 0.75},1 ${cx + 0.75},1 ${cx},4.2`} />
              </g>
            );
          })}

          <line x1={playheadX} x2={playheadX} y1={0} y2={waveH} className="ro-playhead" />
        </svg>
      </div>

      {/* 内嵌同步视频复盘预览（默认静音） */}
      {media.video.loaded && showVideoPreview && !compact && (
        <div className="ro-video-stage" data-testid="replay-video-preview">
          <video
            ref={media.attachVideoElement}
            className="ro-video-el"
            muted={media.video.muted}
            playsInline
          />
          <div className="ro-video-hud">
            <span className="ro-mono">
              {formatOscTimecode(media.video.mediaTimeS, media.video.fps)}
            </span>
            {media.activeCues.length > 0 && (
              <span className="ro-video-cue-banner">
                {media.activeCues.map((c) => c.payload ?? c.label).join(' · ')}
              </span>
            )}
          </div>
        </div>
      )}

      {/* 对齐卡点快跳列表 */}
      <div className="ro-cues-bar" data-testid="replay-aligned-cues">
        <span className="ro-cues-heading">{S.cuesHeading}</span>
        {media.alignedCues.length === 0 ? (
          <span className="ro-muted-hint">{S.cuesEmpty}</span>
        ) : (
          <div className="ro-cue-chips">
            {media.alignedCues.map((cue) => {
              const isActive = activeCueIds.has(`${cue.source}:${cue.id}`);
              return (
                <button
                  key={`${cue.source}:${cue.id}:${cue.replayTimeS}`}
                  type="button"
                  className={`ro-cue-chip src-${cue.source}${isActive ? ' is-active' : ''}`}
                  onClick={() => onSeek(cue.replayTimeS)}
                >
                  <strong className="ro-mono">{cue.replayTimeS.toFixed(2)}s</strong>
                  <span>{cue.label}</span>
                  <small>{sourceTag(cue)}</small>
                </button>
              );
            })}
          </div>
        )}
      </div>
        </>
      )}
    </section>
  );
}

export interface ReplayMediaPanelProps {
  replay: ReplayControl;
  replayData: ReplayData;
  audioTrack?: AudioTrack;
  videoTrack?: VideoTrackConfig;
  i18n?: Strings;
  strings?: Partial<ReplayMediaBarStrings>;
  compact?: boolean;
  collapsible?: boolean;
  defaultCollapsed?: boolean;
}

/** 懒加载专用自包含入口：把 useReplayMediaSync + ReplayMediaBar 留在同一异步分包内，零膨胀首屏主包 */
export function ReplayMediaPanel({
  replay,
  replayData,
  audioTrack,
  videoTrack,
  i18n,
  strings,
  compact = false,
  collapsible = false,
  defaultCollapsed = false,
}: ReplayMediaPanelProps): JSX.Element {
  const clock = useMemo(
    () =>
      fromReplayControlSnapshot({
        cursorMs: replay.cursorMs,
        tShowAtCursor: replay.tShowAtCursor,
        playing: replay.playing,
        speed: replay.speed,
        data: replayData,
      }),
    [replay.cursorMs, replay.tShowAtCursor, replay.playing, replay.speed, replayData],
  );

  const media = useReplayMediaSync({
    active: true,
    clock,
    audioTrack,
    videoTrack,
    notes: replay.notes,
  });

  return (
    <ReplayMediaBar
      media={media}
      replayTimeS={media.replayTimeS}
      durationS={replayData.durationMs / 1000}
      playing={replay.playing}
      rate={replay.speed}
      onSeek={(timeS) => replay.seek(Math.round(timeS * 1000))}
      onTogglePlay={() => replay.setPlaying(!replay.playing)}
      i18n={i18n}
      strings={strings}
      compact={compact}
      collapsible={collapsible}
      defaultCollapsed={defaultCollapsed}
    />
  );
}

