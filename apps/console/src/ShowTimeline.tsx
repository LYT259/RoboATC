/**
 * ShowTimeline —— show 级统一时间轴（计划书 Phase 3「统一时间轴」要求）。
 *
 * 全部机器人的航点时间分布同屏堆叠（公共时间刻度 → 多机对齐一眼可见）：
 *  - 每机一行:菱形标记 = 航点时刻;非选中行淡化、点击换选中机;
 *  - 选中行可拖动标记微调 tShowUs（钳制前后航点间,时间单调性不可破坏;
 *    首拍入撤销快照,pointerup 调 endDrag 合并）;
 *  - 底部公共时间刻度（0 → 全场最长）。
 * 取代单机视角的 TimelineBar（其交互语义已并入本组件选中行）。
 */
import { useRef, useState } from 'react';
import {
  cueShowTimeS,
  videoCueShowEndS,
  videoCueShowTimeS,
  type AudioTrack,
  type VideoTrackConfig,
} from '@roboatc/field-model';
import { useI18n } from './i18n';
import type { PathEditor } from './usePathEditor';

// 纵向单位按显示比例设计：viewBox 宽 100 横向铺满容器（~1000px）,
// 故 1 纵向单位 ≈ 10px——行高 2.6 ≈ 26px,整轴 ~250px（2026-08-23 修正:
// 初版纵向单位与 TimelineBar 单行同尺,六行撑到 1723px 高的布局事故）
const ROW_H = 2.6;
const ROW_GAP = 1.2;
const BAR_Y = ROW_H / 2; // 行内基线
const AUDIO_ROW_H = 4.2;
const VIDEO_ROW_H = 3.2;
const TIME_AXIS_H = 3;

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
  /** 点击轨道空白处回调（演出时钟 μs;仿真预演跳转用） */
  onSeek?: (tShowUs: number) => void;
  /** 可选音频轨（§10.11：在公共时间轴底部叠绘波形与卡点大头针） */
  audioTrack?: AudioTrack;
  waveformPeaks?: number[];
  /** 可选视频轨（§10.11：在公共时间轴底部叠绘视频有效区间与黑屏/字幕/章节卡点） */
  videoTrack?: VideoTrackConfig;
}): JSX.Element | null {
  const { S } = useI18n();
  const paths = editor.show.paths;
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [drag, setDrag] = useState<{ robot: number; idx: number } | null>(null);

  if (paths.length === 0) return null;
  const hasAudioRow =
    Boolean(audioTrack && (audioTrack.ref || audioTrack.cues.length > 0)) ||
    Boolean(waveformPeaks && waveformPeaks.length > 0);
  const hasVideoRow = Boolean(videoTrack && (videoTrack.ref || videoTrack.cues.length > 0));
  // 公共时间刻度:全场最长路径（多机对齐的基准）
  const durationUs = Math.max(...paths.map((p) => p.waypoints[p.waypoints.length - 1]?.tShowUs ?? 1), 1);
  const W = 100;
  const audioTop = paths.length * (ROW_H + ROW_GAP);
  const videoTop = audioTop + (hasAudioRow ? AUDIO_ROW_H + ROW_GAP : 0);
  const totalH =
    videoTop + (hasVideoRow ? VIDEO_ROW_H + ROW_GAP : 0) + TIME_AXIS_H;
  const xOf = (tUs: number): number => (tUs / durationUs) * W;

  /**
   * 指针 → 时间。必须走 SVG 自身的屏幕变换矩阵，不能用 `rect.width` 折算：
   * viewBox 宽高比与容器不一致时（`preserveAspectRatio` 默认 meet）内容会
   * 左右留白居中，按 rect 折算既偏移又放大——2026-09-18 Workspace 六页改版
   * 后编辑页分栏使时间轴变扁，实测按下瞬间航点被甩到指针处（≈2s 跳变）、
   * 拖动灵敏度约为实际值的 8 倍。
   */
  const toFrac = (clientX: number): number => {
    const svg = svgRef.current!;
    const ctm = svg.getScreenCTM();
    if (!ctm) return 0;
    const u = new DOMPoint(clientX, 0).matrixTransform(ctm.inverse());
    return Math.max(0, Math.min(1, u.x / W));
  };

  const toTime = (e: React.PointerEvent): number => Math.round(toFrac(e.clientX) * durationUs);

  const onMove = (e: React.PointerEvent): void => {
    if (!drag) return;
    const t = toTime(e);
    const path = paths.find((p) => p.robot === drag.robot);
    if (!path) return;
    // 钳制在前后航点之间（时间单调性;≥1ms 间隔）
    const prev = path.waypoints[drag.idx - 1]?.tShowUs ?? 0;
    const next = path.waypoints[drag.idx + 1]?.tShowUs ?? durationUs;
    const clamped = Math.max(prev + 1000, Math.min(next - 1000, t));
    editor.updateWaypointTime(drag.robot, drag.idx, clamped);
  };

  const endDrag = (): void => {
    if (drag) editor.endDrag();
    setDrag(null);
  };

  return (
    <div className="timeline-bar show-timeline">
      {editor.violations.length > 0 && (
        <span className="timeline-alert">{S.tlBreaches(editor.violations.length)}</span>
      )}
      <svg
        ref={svgRef}
        viewBox={`0 0 ${W} ${totalH}`}
        className="timeline-svg"
        onPointerMove={onMove}
        onPointerUp={endDrag}
        onPointerLeave={endDrag}
      >
        {paths.map((path, r) => {
          const isSel = path.robot === editor.selectedRobot;
          const top = r * (ROW_H + ROW_GAP);
          const idx = paths.indexOf(path);
          return (
            <g
              key={path.robot}
              className={isSel ? '' : 'show-timeline-row-dim'}
              onPointerDown={(e) => {
                if (!isSel) {
                  editor.selectRobot(path.robot);
                  editor.selectWaypoint(null);
                } else if (onSeek) {
                  // 选中行空白处:预演跳到该时刻（点在标记上时由标记的 stopPropagation 拦下,不会到这）
                  onSeek(Math.round(toFrac(e.clientX) * durationUs));
                }
              }}
            >
              {/* 行基线 */}
              <line x1={0} x2={W} y1={top + BAR_Y} y2={top + BAR_Y} className="timeline-track" />
              {/* 行标签（01 式短号——§3c:队号 9001 是 DS 内部号,操作员叫的是 01/02） */}
              <text x={1.5} y={top + BAR_Y + 0.4} className={`timeline-label robot-path-${(idx % 6) + 1}`}>
                {String(path.robot % 100).padStart(2, '0')}
              </text>
              {/* 航点标记（选中行可拖;端点固定不可拖） */}
              {path.waypoints.map((wp, i) => {
                const terminal = i === 0 || i === path.waypoints.length - 1;
                const x = xOf(wp.tShowUs);
                return (
                  <g key={i}>
                    {/* 可见菱形（~9px）;宽透明命中垫（~16px）便于拖拽 */}
                    <rect
                      x={x - 0.4}
                      y={top + BAR_Y - 0.4}
                      width={0.8}
                      height={0.8}
                      className={terminal ? 'timeline-wp-terminal' : isSel && drag?.idx === i ? 'timeline-wp-selected' : 'timeline-wp'}
                      transform={`rotate(45 ${x} ${top + BAR_Y})`}
                      pointerEvents="none"
                    />
                    <rect
                      x={x - 0.8}
                      y={top + BAR_Y - 0.8}
                      width={1.6}
                      height={1.6}
                      fill="transparent"
                      onPointerDown={(e) => {
                        if (!isSel || terminal) return;
                        e.stopPropagation();
                        e.currentTarget.setPointerCapture(e.pointerId);
                        setDrag({ robot: path.robot, idx: i });
                        editor.selectWaypoint(i);
                      }}
                      style={{ cursor: isSel && !terminal ? 'ew-resize' : 'default' }}
                    >
                      <title>
                        {`${(wp.tShowUs / 1e6).toFixed(2)}s · (${wp.xM.toFixed(2)}, ${wp.yM.toFixed(2)})`}
                      </title>
                    </rect>
                  </g>
                );
              })}
            </g>
          );
        })}
        {/* 可选音频轨波形与卡点（§10.11：与多机路径共用同一演出主时钟刻度） */}
        {hasAudioRow && audioTrack && (
          <g
            className="show-timeline-audio-row"
            onPointerDown={(e) => {
              if (onSeek) onSeek(Math.round(toFrac(e.clientX) * durationUs));
            }}
          >
            <rect
              x={0}
              y={audioTop}
              width={W}
              height={AUDIO_ROW_H}
              className="timeline-audio-bg"
            />
            <text x={1.2} y={audioTop + AUDIO_ROW_H / 2 + 0.5} className="timeline-label timeline-audio-label">
              ♪
            </text>
            {waveformPeaks && waveformPeaks.length > 0 && (() => {
              const audioDurUs = (audioTrack.durationS ?? durationUs / 1e6) * 1e6;
              const startX = xOf(Math.max(0, audioTrack.offsetS * 1e6));
              const endX = xOf(Math.min(durationUs, audioTrack.offsetS * 1e6 + audioDurUs));
              const span = Math.max(0.5, endX - startX);
              const bw = span / waveformPeaks.length;
              return waveformPeaks.map((p, idx) => {
                const h = Math.max(0.25, p * (AUDIO_ROW_H - 0.8));
                return (
                  <rect
                    key={idx}
                    x={startX + idx * bw}
                    y={audioTop + (AUDIO_ROW_H - h) / 2}
                    width={Math.max(0.15, bw * 0.72)}
                    height={h}
                    className="timeline-audio-peak"
                  />
                );
              });
            })()}
            {audioTrack.cues.map((c, idx) => {
              const showUs = cueShowTimeS(c, audioTrack.offsetS) * 1e6;
              if (showUs < 0 || showUs > durationUs) return null;
              const cx = xOf(showUs);
              return (
                <g key={c.id ?? idx} className="timeline-audio-cue">
                  <line x1={cx} x2={cx} y1={0} y2={audioTop + AUDIO_ROW_H} />
                  <circle cx={cx} cy={audioTop + 0.9} r={0.55}>
                    <title>{`${c.label} @ ${(showUs / 1e6).toFixed(2)}s`}</title>
                  </circle>
                </g>
              );
            })}
          </g>
        )}
        {/* 可选视频轨区间与视频卡点/黑屏/字幕/章节区段（§10.11） */}
        {hasVideoRow && videoTrack && (
          <g
            className="show-timeline-video-row"
            onPointerDown={(e) => {
              if (onSeek) onSeek(Math.round(toFrac(e.clientX) * durationUs));
            }}
          >
            <rect
              x={0}
              y={videoTop}
              width={W}
              height={VIDEO_ROW_H}
              className="timeline-video-bg"
            />
            <text x={1.2} y={videoTop + VIDEO_ROW_H / 2 + 0.5} className="timeline-label timeline-video-label">
              ▣
            </text>
            {videoTrack.ref && (() => {
              const videoDurUs = (videoTrack.durationS ?? durationUs / 1e6) * 1e6;
              const startUs = Math.max(0, videoTrack.offsetS * 1e6);
              const endUs = Math.min(durationUs, videoTrack.offsetS * 1e6 + videoDurUs);
              if (endUs <= startUs) return null;
              return (
                <rect
                  x={xOf(startUs)}
                  y={videoTop + 0.7}
                  width={Math.max(0.5, xOf(endUs) - xOf(startUs))}
                  height={VIDEO_ROW_H - 1.4}
                  rx={0.4}
                  className="timeline-video-span"
                >
                  <title>{`${videoTrack.ref} (${(startUs / 1e6).toFixed(2)}s–${(endUs / 1e6).toFixed(2)}s)`}</title>
                </rect>
              );
            })()}
            {videoTrack.cues.map((c, idx) => {
              const showS = videoCueShowTimeS(c, videoTrack.offsetS);
              const showUs = showS * 1e6;
              if (showUs < 0 || showUs > durationUs) return null;
              const cx = xOf(showUs);
              const endS = videoCueShowEndS(c, videoTrack.offsetS);
              const spanEndUs = endS !== undefined ? Math.min(durationUs, endS * 1e6) : null;
              return (
                <g key={c.id ?? idx} className={`timeline-video-cue kind-${c.kind}`}>
                  {spanEndUs !== null && spanEndUs > showUs && (
                    <rect
                      x={cx}
                      y={videoTop + 0.35}
                      width={Math.max(0.4, xOf(spanEndUs) - cx)}
                      height={VIDEO_ROW_H - 0.7}
                      rx={0.3}
                      className={`timeline-video-cue-span kind-${c.kind}`}
                    >
                      <title>{`${c.label} (${showS.toFixed(2)}s–${(spanEndUs / 1e6).toFixed(2)}s)`}</title>
                    </rect>
                  )}
                  <line x1={cx} x2={cx} y1={videoTop} y2={videoTop + VIDEO_ROW_H} />
                  <circle cx={cx} cy={videoTop + 0.8} r={0.5}>
                    <title>{`${c.label} @ ${showS.toFixed(2)}s`}</title>
                  </circle>
                </g>
              );
            })}
          </g>
        )}
        {/* 预演走针（仿真预演时显示当前演出时刻） */}
        {playheadTShowUs != null && (
          <line
            x1={xOf(Math.min(playheadTShowUs, durationUs))}
            x2={xOf(Math.min(playheadTShowUs, durationUs))}
            y1={0}
            y2={totalH - TIME_AXIS_H + 2}
            className="show-timeline-playhead"
          />
        )}
        {/* 公共时间刻度 */}
        {[0, 0.25, 0.5, 0.75, 1].map((f) => (
          <text
            key={f}
            x={f * W}
            y={totalH - 2}
            textAnchor={f === 0 ? 'start' : f === 1 ? 'end' : 'middle'}
            className="timeline-tick"
          >
            {f === 0 ? '0s' : `${((f * durationUs) / 1e6).toFixed(0)}s`}
          </text>
        ))}
      </svg>
    </div>
  );
}
