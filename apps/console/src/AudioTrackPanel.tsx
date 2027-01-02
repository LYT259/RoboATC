/**
 * AudioTrackPanel —— §10.11 本地音乐导入、波形进度、偏移/排练速度同步与卡点（Cue）编辑面板。
 *
 * 支持：
 *  - 导入本地 MP3 / WAV / AAC / M4A / FLAC 文件并解码绘制波形；
 *  - 绑定 useShow / 预演演出时钟（tShowUs + offsetS + 排练倍率），显示实时漂移与重同步计数；
 *  - 应用内静音开关（绝不改系统音量）；
 *  - 一键按当前时刻打点 + 手动编辑卡点时间/标签/动作类型（marker / hold / mech / segment）+ 实时触发日志。
 */
import { useEffect, useRef, useState } from 'react';
import {
  AUDIO_CUE_ACTIONS,
  cueShowTimeS,
  type AudioCueAction,
} from '@roboatc/field-model';
import { useI18n } from './i18n';
import type { AudioSyncApi } from './useAudioSync';

export interface AudioTrackPanelProps {
  audio: AudioSyncApi;
  /** 当前演出/预演时钟（秒） */
  tShowSeconds: number;
  /** 演出总时长（秒） */
  showDurationS: number;
  /** 演出锁定时禁止导入或改卡点 */
  locked: boolean;
  /** 紧凑模式（用于现场演控页顶/底部条） */
  compact?: boolean;
  /** 44px 演控命令栏超紧凑单行状态芯片模式（带点击展开浮层） */
  chipMode?: boolean;
  /** 点击波形跳转到对应演出时刻（仅预演/编辑态可用） */
  onSeekShowTime?: (tShowS: number) => void;
}

export function AudioTrackPanel({
  audio,
  tShowSeconds,
  showDurationS,
  locked,
  compact = false,
  chipMode = false,
  onSeekShowTime,
}: AudioTrackPanelProps): JSX.Element {
  const { S } = useI18n();
  const fileRef = useRef<HTMLInputElement | null>(null);
  const chipWrapRef = useRef<HTMLDivElement | null>(null);
  const [chipOpen, setChipOpen] = useState(false);
  const [cueAtS, setCueAtS] = useState<string>('1.0');
  const [cueLabel, setCueLabel] = useState<string>('');
  const [cueAction, setCueAction] = useState<AudioCueAction>('marker');
  const [cuePayload, setCuePayload] = useState<string>('');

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

  const { track, waveformPeaks, loaded, decoding, muted, durationS, playbackRate, driftMs, resyncCount, error, recentTriggers } = audio;
  const totalS = Math.max(1, showDurationS, durationS + Math.max(0, track.offsetS));

  const actionLabel = (action: AudioCueAction | undefined): string => {
    switch (action) {
      case 'hold':
        return S.auActHold;
      case 'mech':
        return S.auActMech;
      case 'segment':
        return S.auActSegment;
      case 'marker':
      default:
        return S.auActMarker;
    }
  };

  const handleAddManualCue = () => {
    const at = Number(cueAtS);
    if (!Number.isFinite(at) || at < 0) return;
    audio.addCue({
      atS: at,
      label: cueLabel.trim() || `${S.auCueDefault} ${at.toFixed(1)}s`,
      action: cueAction,
      ...(cuePayload.trim() ? { payload: cuePayload.trim() } : {}),
    });
    setCueLabel('');
    setCuePayload('');
  };

  const handleTapCue = () => {
    const at = Math.max(0, Number((tShowSeconds - track.offsetS).toFixed(2)));
    audio.addCue({
      atS: at,
      label: `${S.auCueDefault} ${at.toFixed(2)}s`,
      action: cueAction,
    });
  };

  const waveW = 100;
  const waveH = 26;
  const xOfShowS = (showS: number): number => Math.max(0, Math.min(waveW, (showS / totalS) * waveW));
  const playheadX = xOfShowS(tShowSeconds);

  if (chipMode) {
    const ellip: React.CSSProperties = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 };
    const chipBtn: React.CSSProperties = { display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '11.5px', paddingBlock: '3px', paddingInline: '7px', whiteSpace: 'nowrap' };
    return (
      <div
        ref={chipWrapRef}
        className="audio-chip-wrap"
        data-testid="audio-chip-mode"
        style={{ position: 'relative', display: 'inline-flex', alignItems: 'center', gap: '4px', minWidth: 0 }}
      >
        <button
          type="button"
          className={`audio-mute-btn ${muted ? 'muted' : ''}`}
          aria-pressed={muted}
          data-testid="audio-chip-mute"
          title={track.ref ?? S.auTitle}
          style={chipBtn}
          onClick={() => audio.setMuted(!muted)}
        >
          ♪ {muted ? S.auMuted : S.auUnmuted}
        </button>
        <button
          type="button"
          className="audio-chip-expand-btn"
          aria-expanded={chipOpen}
          aria-label={S.auTitle}
          data-testid="audio-chip-expand"
          style={{
            ...chipBtn,
            fontSize: '11px',
            maxWidth: '132px',
            overflow: 'hidden',
            border: '1px solid var(--border)',
            borderRadius: '6px',
            background: 'var(--bg-elev)',
            color: loaded ? 'var(--text)' : 'var(--text-dim)',
            cursor: 'pointer',
          }}
          onClick={() => setChipOpen((v) => !v)}
        >
          <span style={ellip}>{track.ref ?? S.auEmpty}</span>
          <span aria-hidden="true">{chipOpen ? '▴' : '▾'}</span>
        </button>
        {chipOpen && (
          <div
            className="audio-chip-popover audio-strip"
            role="dialog"
            aria-label={S.auTitle}
            data-testid="audio-chip-popover"
            style={{
              position: 'absolute',
              insetBlockStart: 'calc(100% + 6px)',
              insetInlineEnd: 0,
              zIndex: 40,
              minWidth: '270px',
              maxWidth: 'min(360px, 90vw)',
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
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' }}>
              <span className="audio-strip-title" title={track.ref ?? S.auEmpty} style={ellip}>
                ♪ {track.ref ?? S.auEmpty}
              </span>
              <span className="audio-pill">{playbackRate.toFixed(2)}×</span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
              <span className="audio-pill">{S.auClockReadout(tShowSeconds, audio.audioTimeS)}</span>
              {loaded && <span className="audio-pill">{S.auSyncInfo(driftMs, resyncCount)}</span>}
            </div>
            {audio.lastTriggeredCue && (
              <span className="audio-cue-toast" role="status">
                ★ {S.auCueFired(audio.lastTriggeredCue.cue.label, audio.lastTriggeredCue.showTimeS)}
              </span>
            )}
          </div>
        )}
      </div>
    );
  }

  if (compact) {
    return (
      <section className="audio-strip" aria-label={S.auTitle}>
        <span className="audio-strip-title">♪ {track.ref ?? S.auEmpty}</span>
        <span className="audio-pill">{playbackRate.toFixed(2)}×</span>
        <span className="audio-pill">
          {S.auClockReadout(tShowSeconds, audio.audioTimeS)}
        </span>
        {loaded && (
          <span className="audio-pill">
            {S.auSyncInfo(driftMs, resyncCount)}
          </span>
        )}
        <button
          type="button"
          className={`audio-mute-btn ${muted ? 'muted' : ''}`}
          aria-pressed={muted}
          onClick={() => audio.setMuted(!muted)}
        >
          {muted ? S.auMuted : S.auUnmuted}
        </button>
        {audio.lastTriggeredCue && (
          <span className="audio-cue-toast" role="status">
            ★ {S.auCueFired(audio.lastTriggeredCue.cue.label, audio.lastTriggeredCue.showTimeS)}
          </span>
        )}
      </section>
    );
  }

  return (
    <section className="audio-panel" aria-label={S.auTitle} style={{ minWidth: 0 }}>
      <div className="audio-panel-head" style={{ minWidth: 0 }}>
        <div className="audio-panel-title" style={{ minWidth: 0, maxWidth: '100%' }}>
          <h3>♪ {S.auTitle}</h3>
          <span
            className={`audio-pill ${loaded ? 'ok' : ''}`}
            title={track.ref ?? S.auEmpty}
            style={{ maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis' }}
          >
            {decoding
              ? S.auDecoding
              : loaded
                ? `${track.ref ?? ''} · ${durationS.toFixed(1)}s`
                : track.ref
                  ? `${track.ref} (${S.auRefOnly})`
                  : S.auEmpty}
          </span>
          <span className="audio-pill">{playbackRate.toFixed(2)}×</span>
          {loaded && <span className="audio-pill">{S.auSyncInfo(driftMs, resyncCount)}</span>}
        </div>
        <div className="audio-panel-actions">
          <button
            type="button"
            disabled={locked}
            className="audio-import-btn"
            onClick={() => fileRef.current?.click()}
          >
            {S.auImport}
          </button>
          {track.ref && (
            <button type="button" disabled={locked} onClick={audio.clearAudio}>
              {S.auClear}
            </button>
          )}
          <label className="audio-offset-label">
            <span>{S.auOffset}</span>
            <input
              type="number"
              className="audio-offset-input"
              step={0.1}
              min={-600}
              max={600}
              disabled={locked}
              value={track.offsetS}
              onChange={(e) => {
                const v = Number(e.target.value);
                if (Number.isFinite(v)) audio.setOffsetS(v);
              }}
            />
          </label>
          <button
            type="button"
            className={`audio-mute-btn ${muted ? 'muted' : ''}`}
            aria-pressed={muted}
            onClick={() => audio.setMuted(!muted)}
          >
            {muted ? S.auMuted : S.auUnmuted}
          </button>
          <input
            ref={fileRef}
            type="file"
            className="audio-file-input"
            accept=".mp3,.wav,.aac,.m4a,.flac,.aiff,audio/mpeg,audio/wav,audio/aac,audio/mp4,audio/flac"
            style={{ display: 'none' }}
            onChange={async (e) => {
              const f = e.target.files?.[0];
              if (f) await audio.importFile(f);
              e.target.value = '';
            }}
          />
        </div>
      </div>

      {error && (
        <p className="audio-error" role="alert">
          ⚠ {S.auLoadErr(error)}
        </p>
      )}

      {/* 波形与进度游标 + 卡点标尺（无波形时渲染克制底部刻度尺 + 细线卡点，绝不拉伸成满高粗彩条） */}
      <div className="audio-wave-wrap" data-has-waveform={waveformPeaks.length > 0 ? 'true' : 'false'}>
        <svg
          viewBox={`0 0 ${waveW} ${waveH}`}
          preserveAspectRatio="none"
          className="audio-wave-svg"
          role="img"
          aria-label={S.auWaveLabel}
          onClick={(e) => {
            if (!onSeekShowTime) return;
            const rect = e.currentTarget.getBoundingClientRect();
            if (rect.width <= 0) return;
            const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
            onSeekShowTime(frac * totalS);
          }}
        >
          {waveformPeaks.length > 0 ? (
            <>
              <line
                x1={0}
                x2={waveW}
                y1={waveH / 2}
                y2={waveH / 2}
                className="audio-wave-midline"
                vectorEffect="non-scaling-stroke"
                style={{ strokeWidth: 1 }}
              />
              {(() => {
                const audioDur = durationS > 0 ? durationS : totalS;
                const startX = xOfShowS(track.offsetS);
                const endX = xOfShowS(track.offsetS + audioDur);
                const spanW = Math.max(1, endX - startX);
                const barW = spanW / waveformPeaks.length;
                return waveformPeaks.map((p, idx) => {
                  const h = Math.max(0.8, p * (waveH - 6));
                  const x = startX + idx * barW;
                  return (
                    <rect
                      key={idx}
                      x={x}
                      y={(waveH - h) / 2}
                      width={Math.max(0.25, barW * 0.72)}
                      height={h}
                      className={x <= playheadX ? 'audio-wave-bar played' : 'audio-wave-bar'}
                    />
                  );
                });
              })()}
            </>
          ) : (
            /* 无波形底尺：底部基线 + 细粒度时间刻度线 */
            <g className="audio-ruler-scale" aria-hidden="true">
              <line
                x1={0}
                x2={waveW}
                y1={waveH - 3}
                y2={waveH - 3}
                className="audio-wave-midline"
                vectorEffect="non-scaling-stroke"
                style={{ strokeWidth: 1 }}
              />
              {Array.from({ length: 21 }, (_, idx) => {
                const tx = (idx / 20) * waveW;
                const isMajor = idx % 4 === 0;
                return (
                  <line
                    key={idx}
                    x1={tx}
                    x2={tx}
                    y1={isMajor ? waveH - 9 : waveH - 6}
                    y2={waveH - 3}
                    vectorEffect="non-scaling-stroke"
                    style={{
                      stroke: 'var(--border-strong)',
                      strokeWidth: 1,
                      opacity: isMajor ? 0.65 : 0.35,
                    }}
                  />
                );
              })}
            </g>
          )}

          {/* 卡点细线标记（vectorEffect=non-scaling-stroke 防宽屏拉成粗竖条） */}
          {track.cues.map((c, idx) => {
            const cx = xOfShowS(cueShowTimeS(c, track.offsetS));
            const hasWave = waveformPeaks.length > 0;
            const yTop = hasWave ? 2 : waveH - 13;
            const yBot = hasWave ? waveH - 2 : waveH - 3;
            return (
              <g key={c.id ?? idx} className={`audio-cue-pin act-${c.action ?? 'marker'}`}>
                <line
                  x1={cx}
                  x2={cx}
                  y1={yTop}
                  y2={yBot}
                  vectorEffect="non-scaling-stroke"
                  style={{ strokeWidth: 1.15, opacity: 0.85 }}
                />
                <polygon
                  points={
                    hasWave
                      ? `${cx - 0.35},1.2 ${cx + 0.35},1.2 ${cx},3.6`
                      : `${cx - 0.28},${yTop - 1.8} ${cx + 0.28},${yTop - 1.8} ${cx},${yTop}`
                  }
                />
              </g>
            );
          })}

          {/* 演出主时钟播放游标 */}
          <line
            x1={playheadX}
            x2={playheadX}
            y1={0}
            y2={waveH}
            className="audio-playhead"
            vectorEffect="non-scaling-stroke"
            style={{ strokeWidth: 1.3 }}
          />
        </svg>
      </div>

      {/* 卡点编辑区 + 实时触发记录 */}
      <div className="audio-cue-row">
        <button type="button" disabled={locked} className="audio-tap-btn" onClick={handleTapCue}>
          + {S.auTapCue}
        </button>
        <input
          type="number"
          className="audio-cue-time-input"
          aria-label={S.auCueTime}
          step={0.1}
          min={0}
          disabled={locked}
          value={cueAtS}
          onChange={(e) => setCueAtS(e.target.value)}
        />
        <input
          type="text"
          className="audio-cue-label-input"
          aria-label={S.auCueLabel}
          placeholder={S.auCueLabelPh}
          disabled={locked}
          value={cueLabel}
          onChange={(e) => setCueLabel(e.target.value)}
        />
        <select
          className="audio-cue-action-select"
          aria-label={S.auCueAction}
          disabled={locked}
          value={cueAction}
          onChange={(e) => setCueAction(e.target.value as AudioCueAction)}
        >
          {AUDIO_CUE_ACTIONS.map((act) => (
            <option key={act} value={act}>
              {actionLabel(act)}
            </option>
          ))}
        </select>
        <input
          type="text"
          className="audio-cue-payload-input"
          aria-label={S.auCuePayloadPh}
          placeholder={S.auCuePayloadPh}
          disabled={locked}
          value={cuePayload}
          onChange={(e) => setCuePayload(e.target.value)}
        />
        <button type="button" disabled={locked} className="audio-add-cue-btn" onClick={handleAddManualCue}>
          {S.auAddCue}
        </button>
      </div>

      {track.cues.length > 0 && (
        <div className="audio-cue-chips" aria-label={S.auCueList}>
          {track.cues.map((c, idx) => (
            <span key={c.id ?? idx} className={`audio-cue-chip act-${c.action ?? 'marker'}`}>
              <strong className="atc-mono">{cueShowTimeS(c, track.offsetS).toFixed(2)}s</strong>
              <span>{c.label}</span>
              <small>{actionLabel(c.action)}</small>
              {!locked && (
                <button
                  type="button"
                  className="audio-cue-del"
                  aria-label={S.auDelCue}
                  onClick={() => audio.deleteCue(c.id ?? idx)}
                >
                  ×
                </button>
              )}
            </span>
          ))}
        </div>
      )}

      {recentTriggers.length > 0 && (
        <div className="audio-trigger-feed" role="status" aria-label={S.auTriggeredTitle}>
          <span className="audio-trigger-head">{S.auTriggeredTitle}:</span>
          {recentTriggers.slice(0, 4).map((ev) => (
            <span key={ev.seq} className="audio-trigger-badge">
              ★ {S.auCueFired(ev.cue.label, ev.showTimeS)}
            </span>
          ))}
        </div>
      )}
    </section>
  );
}
