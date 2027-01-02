/**
 * ShowTimeline —— show 级全宽响应式多轨统一时间轴。
 * 左侧固定宽 HTML 轨道标签 + 右侧全宽铺满时间轴轨/刻度/卡点标记/播放头，
 * 经 ResizeObserver 动态匹配像素级 viewBox，消除居中缩水与黑边浪费。
 */
import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  cueShowTimeS,
  videoCueShowEndS,
  videoCueShowTimeS,
  type AudioTrack,
  type VideoTrackConfig,
} from '@roboatc/field-model';
import { useI18n } from './i18n';
import type { PathEditor } from './usePathEditor';
import './showTimeline.css';

const PAD = 6;
const FRACS = [0, 0.25, 0.5, 0.75, 1] as const;

export interface ShowTimelineLayoutMetrics {
  rowHeightPx: number;
  audioHeightPx: number;
  videoHeightPx: number;
  audioTopPx: number;
  videoTopPx: number;
  totalTracksHeightPx: number;
}

export function computeTimelineLayoutMetrics(
  robotCount: number,
  hasAudioRow: boolean,
  hasVideoRow: boolean,
): ShowTimelineLayoutMetrics {
  const rowHeightPx = hasAudioRow || hasVideoRow ? (robotCount > 6 ? 15 : 16) : (robotCount > 6 ? 16 : 18);
  const audioHeightPx = hasAudioRow ? 20 : 0;
  const videoHeightPx = hasVideoRow ? 18 : 0;
  const audioTopPx = robotCount * rowHeightPx;
  const videoTopPx = audioTopPx + audioHeightPx;
  return { rowHeightPx, audioHeightPx, videoHeightPx, audioTopPx, videoTopPx, totalTracksHeightPx: Math.max(24, videoTopPx + videoHeightPx) };
}

export function ShowTimeline({
  editor,
  playheadTShowUs,
  onSeek,
  audioTrack,
  waveformPeaks,
  videoTrack,
}: {
  editor: PathEditor;
  playheadTShowUs?: number;
  onSeek?: (tShowUs: number) => void;
  audioTrack?: AudioTrack;
  waveformPeaks?: number[];
  videoTrack?: VideoTrackConfig;
}): JSX.Element | null {
  const { S } = useI18n();
  const paths = editor.show.paths;
  const paneRef = useRef<HTMLDivElement | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [paneW, setPaneW] = useState(760);
  const [drag, setDrag] = useState<{ robot: number; idx: number } | null>(null);

  useLayoutEffect(() => {
    const el = paneRef.current;
    if (!el) return;
    const sync = (): void => {
      const w = Math.floor(el.getBoundingClientRect().width);
      if (w >= 120) setPaneW((p) => (Math.abs(p - w) >= 2 ? w : p));
    };
    sync();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, [paths.length]);

  useEffect(() => {
    if (!drag) return;
    const up = (): void => { editor.endDrag(); setDrag(null); };
    const evs = ['pointerup', 'pointercancel'] as const;
    evs.forEach((ev) => window.addEventListener(ev, up));
    return () => evs.forEach((ev) => window.removeEventListener(ev, up));
  }, [drag, editor]);

  if (paths.length === 0) return null;

  const hasAudio = Boolean(audioTrack && (audioTrack.ref || audioTrack.cues.length > 0)) || Boolean(waveformPeaks?.length);
  const hasVideo = Boolean(videoTrack && (videoTrack.ref || videoTrack.cues.length > 0));
  const durUs = Math.max(...paths.map((p) => p.waypoints[p.waypoints.length - 1]?.tShowUs ?? 1), 1);
  const {
    rowHeightPx: rowH,
    audioHeightPx: aH,
    videoHeightPx: vH,
    audioTopPx: aTop,
    videoTopPx: vTop,
    totalTracksHeightPx: svgH,
  } = computeTimelineLayoutMetrics(paths.length, hasAudio, hasVideo);

  const svgW = Math.max(160, paneW);
  const spanW = Math.max(20, svgW - PAD * 2);
  const xOf = (t: number): number => PAD + (t / durUs) * spanW;
  const toFrac = (cx: number): number => {
    const r = svgRef.current?.getBoundingClientRect();
    return r && r.width > 0 ? Math.max(0, Math.min(1, (((cx - r.left) / r.width) * svgW - PAD) / spanW)) : 0;
  };
  const seekAt = (e: React.PointerEvent): void => { if (onSeek) onSeek(Math.round(toFrac(e.clientX) * durUs)); };
  const onMove = (e: React.PointerEvent): void => {
    if (!drag) return;
    const path = paths.find((p) => p.robot === drag.robot);
    if (!path) return;
    const lo = (path.waypoints[drag.idx - 1]?.tShowUs ?? 0) + 1000;
    const hi = (path.waypoints[drag.idx + 1]?.tShowUs ?? durUs) - 1000;
    editor.updateWaypointTime(drag.robot, drag.idx, Math.max(lo, Math.min(hi, Math.round(toFrac(e.clientX) * durUs))));
  };
  const endDrag = (): void => { if (drag) editor.endDrag(); setDrag(null); };
  const phX = playheadTShowUs != null ? xOf(Math.max(0, Math.min(playheadTShowUs, durUs))) : null;

  return (
    <div className="timeline-bar show-timeline st-root">
      {editor.violations.length > 0 && <span className="timeline-alert">{S.tlBreaches(editor.violations.length)}</span>}
      <div className="st-grid">
        <div className="st-hdr">
          {paths.map((p, i) => (
            <button
              key={p.robot}
              type="button"
              className={p.robot === editor.selectedRobot ? 'st-lbl on' : 'st-lbl'}
              style={{ height: rowH }}
              onClick={() => { editor.selectRobot(p.robot); editor.selectWaypoint(null); }}
            >
              <span className={`st-dot st-dot-${(i % 6) + 1}`} />
              <span>{p.robot >= 9001 && p.robot <= 9009 ? String(p.robot - 9000).padStart(2, '0') : p.robot}</span>
            </button>
          ))}
          {hasAudio && <div className="st-lbl media" style={{ height: aH }}>♪</div>}
          {hasVideo && <div className="st-lbl media" style={{ height: vH }}>▣</div>}
          <div className="st-sp" />
        </div>

        <div className="st-pane" ref={paneRef}>
          <svg
            ref={svgRef}
            viewBox={`0 0 ${svgW} ${svgH}`}
            className="timeline-svg st-svg"
            style={{ height: svgH }}
            onPointerMove={onMove}
            onPointerUp={endDrag}
            onPointerLeave={endDrag}
          >
            {FRACS.map((f) => <line key={f} x1={PAD + f * spanW} x2={PAD + f * spanW} y1={0} y2={svgH} className="st-gl" />)}

            {paths.map((path, r) => {
              const sel = path.robot === editor.selectedRobot;
              const top = r * rowH;
              const cy = top + rowH / 2;
              return (
                <g
                  key={path.robot}
                  className={sel ? '' : 'show-timeline-row-dim'}
                  onPointerDown={(e) => {
                    if (!sel) { editor.selectRobot(path.robot); editor.selectWaypoint(null); }
                    else seekAt(e);
                  }}
                >
                  <rect x={0} y={top} width={svgW} height={rowH} className={sel ? 'st-bg on' : 'st-bg'} />
                  <line x1={PAD} x2={svgW - PAD} y1={cy} y2={cy} className="timeline-track" />
                  {path.waypoints.map((wp, i) => {
                    const term = i === 0 || i === path.waypoints.length - 1;
                    const x = xOf(wp.tShowUs);
                    return (
                      <Fragment key={i}>
                        <rect
                          x={x - 3.5} y={cy - 3.5} width={7} height={7}
                          className={term ? 'timeline-wp-terminal' : sel && drag?.idx === i ? 'timeline-wp-selected' : 'timeline-wp'}
                          transform={`rotate(45 ${x} ${cy})`}
                          pointerEvents="none"
                        />
                        <rect
                          x={x - 8} y={cy - 8} width={16} height={16} fill="transparent"
                          style={{ cursor: sel && !term ? 'ew-resize' : 'default' }}
                          onPointerDown={(e) => {
                            if (!sel || term) return;
                            e.stopPropagation();
                            e.currentTarget.setPointerCapture(e.pointerId);
                            setDrag({ robot: path.robot, idx: i });
                            editor.selectWaypoint(i);
                          }}
                        >
                          <title>{`${(wp.tShowUs / 1e6).toFixed(2)}s · (${wp.xM.toFixed(2)}, ${wp.yM.toFixed(2)})`}</title>
                        </rect>
                      </Fragment>
                    );
                  })}
                </g>
              );
            })}

            {hasAudio && audioTrack && (
              <g className="show-timeline-audio-row" onPointerDown={seekAt}>
                <rect x={0} y={aTop} width={svgW} height={aH} className="timeline-audio-bg" />
                {waveformPeaks && waveformPeaks.length > 0 && (() => {
                  const sX = xOf(Math.max(0, audioTrack.offsetS * 1e6));
                  const eX = xOf(Math.min(durUs, (audioTrack.offsetS + (audioTrack.durationS ?? durUs / 1e6)) * 1e6));
                  const bw = Math.max(4, eX - sX) / waveformPeaks.length;
                  return waveformPeaks.map((pk, idx) => {
                    const h = Math.max(2, pk * (aH - 4));
                    return <rect key={idx} x={sX + idx * bw} y={aTop + (aH - h) / 2} width={Math.max(1, bw * 0.72)} height={h} className="timeline-audio-peak" />;
                  });
                })()}
                {audioTrack.cues.map((c, idx) => {
                  const u = cueShowTimeS(c, audioTrack.offsetS) * 1e6;
                  if (u < 0 || u > durUs) return null;
                  const cx = xOf(u);
                  return (
                    <g key={c.id ?? idx} className="timeline-audio-cue">
                      <line x1={cx} x2={cx} y1={0} y2={aTop + aH} />
                      <circle cx={cx} cy={aTop + 4.5} r={3.2}><title>{`${c.label} @ ${(u / 1e6).toFixed(2)}s`}</title></circle>
                    </g>
                  );
                })}
              </g>
            )}

            {hasVideo && videoTrack && (
              <g className="show-timeline-video-row" onPointerDown={seekAt}>
                <rect x={0} y={vTop} width={svgW} height={vH} className="timeline-video-bg" />
                {videoTrack.ref && (() => {
                  const sU = Math.max(0, videoTrack.offsetS * 1e6);
                  const eU = Math.min(durUs, (videoTrack.offsetS + (videoTrack.durationS ?? durUs / 1e6)) * 1e6);
                  return eU > sU ? (
                    <rect x={xOf(sU)} y={vTop + 3} width={Math.max(3, xOf(eU) - xOf(sU))} height={vH - 6} rx={3} className="timeline-video-span">
                      <title>{`${videoTrack.ref} (${(sU / 1e6).toFixed(2)}s–${(eU / 1e6).toFixed(2)}s)`}</title>
                    </rect>
                  ) : null;
                })()}
                {videoTrack.cues.map((c, idx) => {
                  const s = videoCueShowTimeS(c, videoTrack.offsetS);
                  const u = s * 1e6;
                  if (u < 0 || u > durUs) return null;
                  const cx = xOf(u);
                  const eS = videoCueShowEndS(c, videoTrack.offsetS);
                  const eU = eS !== undefined ? Math.min(durUs, eS * 1e6) : null;
                  return (
                    <g key={c.id ?? idx} className={`timeline-video-cue kind-${c.kind}`}>
                      {eU !== null && eU > u && (
                        <rect x={cx} y={vTop + 2} width={Math.max(2, xOf(eU) - cx)} height={vH - 4} rx={2} className={`timeline-video-cue-span kind-${c.kind}`}>
                          <title>{`${c.label} (${s.toFixed(2)}s–${(eU / 1e6).toFixed(2)}s)`}</title>
                        </rect>
                      )}
                      <line x1={cx} x2={cx} y1={vTop} y2={vTop + vH} />
                      <circle cx={cx} cy={vTop + 4.5} r={2.8}><title>{`${c.label} @ ${s.toFixed(2)}s`}</title></circle>
                    </g>
                  );
                })}
              </g>
            )}

            {phX != null && (
              <>
                <line x1={phX} x2={phX} y1={0} y2={svgH} className="show-timeline-playhead" />
                <polygon points={`${phX - 4},0 ${phX + 4},0 ${phX},5`} className="st-cap" />
              </>
            )}
          </svg>

          <div className="st-ruler">
            {FRACS.map((f) => <span key={f} className="timeline-tick">{f === 0 ? '0s' : `${((f * durUs) / 1e6).toFixed(0)}s`}</span>)}
          </div>
        </div>
      </div>
    </div>
  );
}
