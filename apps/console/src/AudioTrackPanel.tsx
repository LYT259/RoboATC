/**
 * AudioTrackPanel —— §10.11 本地音乐导入、波形进度、偏移/排练速度同步与卡点（Cue）编辑面板。
 *
 * 支持：
 *  - 导入本地 MP3 / WAV / AAC / M4A / FLAC 文件并解码绘制波形；
 *  - 绑定 useShow / 预演演出时钟（tShowUs + offsetS + 排练倍率），显示实时漂移与重同步计数；
 *  - 应用内静音开关（绝不改系统音量）；
 *  - 一键按当前时刻打点 + 手动编辑卡点时间/标签/动作类型（marker / hold / mech / segment）+ 实时触发日志。
 */
import { useRef, useState } from 'react';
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
  /** 点击波形跳转到对应演出时刻（仅预演/编辑态可用） */
  onSeekShowTime?: (tShowS: number) => void;
}

export function AudioTrackPanel({
  audio,
  tShowSeconds,
  showDurationS,
  locked,
  compact = false,
  onSeekShowTime,
}: AudioTrackPanelProps): JSX.Element {
  const { S } = useI18n();
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [cueAtS, setCueAtS] = useState<string>('1.0');
  const [cueLabel, setCueLabel] = useState<string>('');
  const [cueAction, setCueAction] = useState<AudioCueAction>('marker');
  const [cuePayload, setCuePayload] = useState<string>('');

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
    <section className="audio-panel" aria-label={S.auTitle}>
      <div className="audio-panel-head">
        <div className="audio-panel-title">
          <h3>♪ {S.auTitle}</h3>
          <span className={`audio-pill ${loaded ? 'ok' : ''}`}>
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

      {/* 波形与进度游标 + 卡点大头针 */}
      <div className="audio-wave-wrap">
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
          <line x1={0} x2={waveW} y1={waveH / 2} y2={waveH / 2} className="audio-wave-midline" />
          {waveformPeaks.length > 0 && (() => {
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

          {/* 卡点标记线 */}
          {track.cues.map((c, idx) => {
            const cx = xOfShowS(cueShowTimeS(c, track.offsetS));
            return (
              <g key={c.id ?? idx} className={`audio-cue-pin act-${c.action ?? 'marker'}`}>
                <line x1={cx} x2={cx} y1={1} y2={waveH - 1} />
                <polygon points={`${cx - 0.8},1 ${cx + 0.8},1 ${cx},4.2`} />
              </g>
            );
          })}

          {/* 演出主时钟播放游标 */}
          <line x1={playheadX} x2={playheadX} y1={0} y2={waveH} className="audio-playhead" />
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
