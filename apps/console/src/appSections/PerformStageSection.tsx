/**
 * PerformStageSection —— ⑤「现场演控」与活跃回放 2D/3D/雷达一屏工作面（Wave 2 · Phase B）。
 *
 * 关键升级：
 *  - 取消 92px 页头与两整行独立音视频横幅，融合为单行 44px 空管命令栏；
 *  - 雷达视图直接将视图切换 + 紧凑音视频芯片（`chipMode`）+ 常驻 OSC/F12 按键板徽章注入
 *    `RadarDispatchView` 的 `commandBarLeadingSlot`/`commandBarStatusSlot` + `fillContainer`，
 *    实现 100% 一屏零竖滚、急停坞 0 裁切；
 *  - 修复 2D 舞台名牌描边炸裂（配合 `styles.css` `stroke: none`）、离线未定位机器整齐待命排布、
 *    2D/3D 全面消费真实含保险杠外廓 `footprintsByRobot` 与 `formatRobotLabel(team)`；
 *  - 保留全部 5 个 `data-stage3d-*` 属性与 3D 异步懒加载边界（零静态导入 `Stage3D`）。
 */
import { lazy, Suspense, useMemo } from 'react';
import { DEFAULT_FOOTPRINT, type FieldMap, type RobotFootprint } from '@roboatc/field-model';
import type { MechComponentPose, RobotId } from '@roboatc/show-protocol';
import type { WorkspacePage } from '../Workspace';
import {
  Stage3DLazy,
  preloadStage3D,
  type CameraPreset,
  type Robot3DData,
  type Robot3DStatusLike,
  type Stage3DPerimeterOverlayInput,
} from '../Stage3DLazy';
import { FieldBackdrop, FieldGrid } from '../FieldBackdrop';
import type { VideoTrackPanelProps, VideoTrackPanelStrings } from '../VideoTrackPanel';
import { formatRobotLabel } from '../robotLabel';
import type { AudioSyncApi } from '../useAudioSync';
import type { VideoSyncApi } from '../useVideoSync';
import type { RadarDispatchApi } from '../useRadarDispatch';
import type { PerimeterVerificationApi } from '../usePerimeterVerification';
import type { RobotState } from '../useRobots';
import type { ReplayControl, ReplayData } from '../useReplay';
import { FT_M, IN_M, gridStep, type UnitPref } from '../unitPref';
import type { Strings } from '../ui-strings';

const RadarDispatchViewLazy = lazy(() =>
  import('../RadarDispatchView').then((m) => ({ default: m.RadarDispatchView })),
);
const AudioTrackPanelLazy = lazy(() =>
  import('../AudioTrackPanel').then((m) => ({ default: m.AudioTrackPanel })),
);
const VideoTrackPanelLazy = lazy(() =>
  import('../VideoTrackPanel').then((m) => ({
    default: function VideoTrackChipInner({
      S,
      strings,
      ...rest
    }: Omit<VideoTrackPanelProps, 'strings'> & {
      S: Strings;
      strings?: VideoTrackPanelStrings;
    }) {
      const resolved = useMemo(() => strings ?? m.videoPanelStringsFromI18n(S), [strings, S]);
      return <m.VideoTrackPanel {...rest} strings={resolved} />;
    },
  })),
);

const RAD2DEG = 180 / Math.PI;

/** 世界坐标 → SVG 屏幕坐标（世界 +y 向观众，SVG y 向下 → 翻转 y；航向随之取负） */
function toScreen(x: number, y: number): string {
  return `${x.toFixed(3)},${(-y).toFixed(3)}`;
}

/** 计算离线未定位机器人的整齐待命坐标，避免全队重叠在 (0, 0) */
function offlineStandbyPose(
  index: number,
  total: number,
  widthM: number,
  depthM: number,
): { xM: number; yM: number; headingRad: number } {
  const cols = Math.max(1, total);
  const usableW = Math.max(2, widthM - 1.8);
  const spacing = cols > 1 ? Math.min(1.45, usableW / (cols - 1)) : 0;
  const startX = -((cols - 1) * spacing) / 2;
  const xM = startX + index * spacing;
  const yM = -depthM / 2 + Math.min(1.05, depthM * 0.14);
  return { xM, yM, headingRad: Math.PI / 2 };
}

function RobotMarker({
  robot,
  x,
  y,
  headingRad,
  footprint,
  trail,
  live,
  dim,
  index,
  ghost = false,
}: {
  robot: number;
  x: number;
  y: number;
  headingRad: number;
  footprint?: RobotFootprint;
  trail: Array<{ x: number; y: number }> | null;
  live: boolean;
  dim: boolean;
  index: number;
  /** 对比场幽灵（虚线轮廓,不画轨迹） */
  ghost?: boolean;
}): JSX.Element {
  const fp = footprint && footprint.lengthM > 0.1 && footprint.widthM > 0.1 ? footprint : DEFAULT_FOOTPRINT;
  const fw = fp.widthM / 2;
  const fl = fp.lengthM / 2;
  const headingDeg = -headingRad * RAD2DEG;
  const pod = Math.min(0.17, Math.min(fl, fw) * 0.45);
  const podX = Math.max(0.05, fl - pod / 2 - 0.04);
  const podY = Math.max(0.05, fw - pod / 2 - 0.04);
  return (
    <g className={`robot-layer robot-${(index % 6) + 1} ${live ? '' : 'idle'} ${dim ? 'dimmed' : ''} ${ghost ? 'replay-ghost' : ''}`}>
      {trail && !ghost && trail.length > 1 && (
        <polyline points={trail.map((p) => toScreen(p.x, p.y)).join(' ')} className="trail" />
      )}
      <g transform={`translate(${x} ${-y}) rotate(${headingDeg})`}>
        <rect x={-fl} y={-fw} width={fl * 2} height={fw * 2} rx={0.04} className="robot-body" />
        {([[1, 1], [1, -1], [-1, 1], [-1, -1]] as const).map(([sx, sy]) => (
          <circle key={`${sx}${sy}`} cx={sx * podX} cy={sy * podY} r={pod / 2} className="robot-pod" />
        ))}
        <line x1={fl} y1={0} x2={fl + 0.3} y2={0} className="heading" />
      </g>
      <g transform={`translate(${x} ${-y})`} className={`robot-nameplate np-${(index % 6) + 1}`}>
        <text y={-0.09} textAnchor="middle" className="np-check" stroke="none" fill={live ? 'var(--ok)' : 'var(--text-faint)'}>
          {live ? '✓' : '✗'}
        </text>
        <text y={0.27} textAnchor="middle" className="np-name" stroke="none">
          {formatRobotLabel(robot)}
        </text>
      </g>
    </g>
  );
}

export type PerformViewMode = 'radar' | '2d' | '3d';

export interface PerformRuntimeStatus {
  oscConnected: boolean;
  oscEstopLatched: boolean;
  keypadHidConnected: boolean;
  keypadDeviceName: string | null;
}

export interface PerformStageSectionProps {
  S: Strings;
  page: WorkspacePage;
  replayActive: boolean;
  replayData: ReplayData | null;
  replay: ReplayControl;
  showPure: boolean;
  showRunning: boolean;
  tShowSeconds: number;
  showDurationS: number;
  performView: PerformViewMode;
  onPerformViewChange: (v: PerformViewMode) => void;
  view3D: boolean;
  onView3DChange: (v: boolean) => void;
  camPreset: CameraPreset;
  onCamPresetChange: (preset: CameraPreset) => void;
  followRobot: number;
  onFollowRobotChange: (team: number) => void;
  showStageZones3D: boolean;
  onToggleStageZones3D: () => void;
  showPerimeter3D: boolean;
  onTogglePerimeter3D: () => void;
  zoomed: boolean;
  onToggleZoom: () => void;
  zoneEditOpen: boolean;
  onZoneEditOpenChange: (open: boolean) => void;
  map: FieldMap;
  unit: UnitPref;
  themeDark: boolean;
  teams: number[];
  robots: RobotState[];
  footprintsByRobot: Map<number, RobotFootprint>;
  audioSync: AudioSyncApi;
  videoSync: VideoSyncApi;
  videoPanelStrings?: VideoTrackPanelStrings;
  radarDispatch: RadarDispatchApi;
  perimeter: PerimeterVerificationApi;
  runtimeStatus?: PerformRuntimeStatus;
  componentPoses: Map<RobotId, MechComponentPose[]>;
  stage3DPerimeterOverlay: Stage3DPerimeterOverlayInput | null;
  stage3DRobotStatuses: Map<RobotId, Robot3DStatusLike>;
  stage3DRobots: Robot3DData[];
  stage3DEstopHaloCount: number;
}

export function PerformStageSection({
  S,
  page,
  replayActive,
  replayData,
  replay,
  showPure,
  showRunning,
  tShowSeconds,
  showDurationS,
  performView,
  onPerformViewChange,
  view3D,
  onView3DChange,
  camPreset,
  onCamPresetChange,
  followRobot,
  onFollowRobotChange,
  showStageZones3D,
  onToggleStageZones3D,
  showPerimeter3D,
  onTogglePerimeter3D,
  zoomed,
  onToggleZoom,
  zoneEditOpen,
  onZoneEditOpenChange,
  map,
  unit,
  themeDark,
  teams,
  robots,
  footprintsByRobot,
  audioSync,
  videoSync,
  videoPanelStrings,
  radarDispatch,
  perimeter,
  runtimeStatus,
  componentPoses,
  stage3DPerimeterOverlay,
  stage3DRobotStatuses,
  stage3DRobots,
  stage3DEstopHaloCount,
}: PerformStageSectionProps): JSX.Element | null {
  const isPerformOrReplay = page === 'perform' || replayActive;
  if (!isPerformOrReplay) return null;

  const { widthM: w, depthM: d } = map.sizeM;
  const isRadar = !replayActive && page === 'perform' && performView === 'radar';
  const is3D = replayActive ? view3D : performView === '3d';
  const is2D = replayActive ? !view3D : performView === '2d';

  const hasAudio = Boolean(audioSync.track.ref || audioSync.track.cues.length > 0);
  const hasVideo = Boolean(
    videoSync.track.ref ||
      videoSync.track.cues.length > 0 ||
      videoSync.stage.open ||
      videoSync.stage.connected,
  );

  const viewSwitcher = (
    <span className="seg" role="group" aria-label={S.t2d3dSwitch}>
      {!replayActive && (
        <button
          type="button"
          className={performView === 'radar' ? 'on' : ''}
          aria-pressed={performView === 'radar'}
          onClick={() => onPerformViewChange('radar')}
        >
          {S.atcViewRadar}
        </button>
      )}
      <button
        type="button"
        className={(replayActive ? !view3D : performView === '2d') ? 'on' : ''}
        aria-pressed={replayActive ? !view3D : performView === '2d'}
        onClick={() => { onView3DChange(false); if (!replayActive) onPerformViewChange('2d'); }}
      >
        {S.view2D}
      </button>
      <button
        type="button"
        className={(replayActive ? view3D : performView === '3d') ? 'on' : ''}
        aria-pressed={replayActive ? view3D : performView === '3d'}
        onPointerEnter={() => { void preloadStage3D(); }}
        onFocus={() => { void preloadStage3D(); }}
        onClick={() => { onView3DChange(true); if (!replayActive) onPerformViewChange('3d'); }}
      >
        {S.view3D}
      </button>
    </span>
  );

  const liveStatusChips = !replayActive && !showPure ? (
    <div className="perform-status-chips">
      {hasAudio && (
        <Suspense fallback={null}>
          <AudioTrackPanelLazy
            audio={audioSync}
            tShowSeconds={tShowSeconds}
            showDurationS={showDurationS}
            locked={showRunning}
            chipMode
          />
        </Suspense>
      )}
      {hasVideo && (
        <Suspense fallback={null}>
          <VideoTrackPanelLazy
            S={S}
            video={videoSync}
            tShowSeconds={tShowSeconds}
            locked={showRunning}
            chipMode
            strings={videoPanelStrings}
          />
        </Suspense>
      )}
      {runtimeStatus && (
        <>
          <span
            className={`rt-pill ${runtimeStatus.oscEstopLatched ? 'is-bad' : runtimeStatus.oscConnected ? 'is-ok' : 'is-dim'}`}
            data-testid="perform-osc-badge"
            data-connected={runtimeStatus.oscConnected ? 'true' : 'false'}
          >
            {runtimeStatus.oscConnected ? S.oscBadgeOnline : S.oscBadgeOffline}
          </span>
          <span
            className={`rt-pill ${runtimeStatus.keypadHidConnected ? 'is-ok' : 'is-dim'}`}
            data-testid="perform-keypad-badge"
            data-hid={runtimeStatus.keypadHidConnected ? 'true' : 'false'}
          >
            {runtimeStatus.keypadHidConnected && runtimeStatus.keypadDeviceName
              ? S.keypadBadgeHid(runtimeStatus.keypadDeviceName)
              : S.keypadBadgeReady}
          </span>
        </>
      )}
    </div>
  ) : null;

  return (
    <div className={`perform-stage-shell ${replayActive ? 'is-replay' : ''} ${isRadar ? 'is-radar' : ''}`}>
      {/* 2D / 3D 与活跃回放使用 44px 单行工作站命令栏；雷达视图已直接融合入 RadarDispatchView 单行顶栏 */}
      {!isRadar && !showPure && (
        <div className="canvas-bar">
          {viewSwitcher}
          {is3D && (
            <>
              <span className="seg" role="group">
                {(['overview', 'side', 'follow'] as const).map((p) => (
                  <button
                    key={p}
                    type="button"
                    className={`cam-preset ${camPreset === p ? 'on' : ''}`}
                    onClick={() => onCamPresetChange(p)}
                  >
                    {p === 'overview' ? S.viewOverview : p === 'side' ? S.viewSide : S.viewFollow}
                  </button>
                ))}
              </span>
              {camPreset === 'follow' && (
                <select
                  className="cam-follow-select"
                  value={followRobot}
                  onChange={(e) => onFollowRobotChange(Number(e.target.value))}
                >
                  {robots.map((r) => (
                    <option key={r.robot} value={r.robot}>{formatRobotLabel(r.robot)}</option>
                  ))}
                </select>
              )}
              <span className="seg" role="group" aria-label={S.view3dOverlaysTip} title={S.view3dOverlaysTip}>
                <button
                  type="button"
                  data-testid="stage3d-toggle-zones"
                  className={showStageZones3D ? 'on' : ''}
                  aria-pressed={showStageZones3D}
                  onClick={onToggleStageZones3D}
                >
                  {S.view3dZones}
                </button>
                <button
                  type="button"
                  data-testid="stage3d-toggle-perimeter"
                  className={showPerimeter3D ? 'on' : ''}
                  aria-pressed={showPerimeter3D}
                  onClick={onTogglePerimeter3D}
                >
                  {S.view3dPerimeter}
                </button>
              </span>
            </>
          )}
          <div className="canvas-bar-trailing">
            {liveStatusChips}
          </div>
        </div>
      )}

      {isRadar && (
        <Suspense
          fallback={
            <div className="panel-lazy-skeleton" role="status" aria-busy="true">
              {S.atcViewRadar}…
            </div>
          }
        >
          <RadarDispatchViewLazy
            dispatch={radarDispatch}
            perimeter={perimeter}
            map={map}
            unit={unit}
            zoomed={zoomed}
            onToggleZoom={onToggleZoom}
            zoneEditOpen={zoneEditOpen}
            onZoneEditOpenChange={onZoneEditOpenChange}
            commandBarLeadingSlot={!showPure ? viewSwitcher : undefined}
            commandBarStatusSlot={liveStatusChips}
            fillContainer
          />
        </Suspense>
      )}

      {is3D && (
        <section
          className={`stage-wrap ${zoomed ? 'big' : ''}`}
          data-stage3d-zones={showStageZones3D ? 'on' : 'off'}
          data-stage3d-perimeter={showPerimeter3D && stage3DPerimeterOverlay ? 'on' : 'off'}
          data-stage3d-conflicts={replayActive ? 0 : radarDispatch.snapshot.activeConflicts.length}
          data-stage3d-halos={replayActive ? 0 : stage3DRobotStatuses.size}
          data-stage3d-estop-halos={replayActive ? 0 : stage3DEstopHaloCount}
        >
          <Stage3DLazy
            map={map}
            dark={themeDark}
            cameraPreset={camPreset}
            followRobot={camPreset === 'follow' ? followRobot : undefined}
            componentPoses={componentPoses}
            stageZones={radarDispatch.stageZones}
            showStageZones={showStageZones3D}
            perimeterOverlay={stage3DPerimeterOverlay}
            conflicts={replayActive ? null : radarDispatch.snapshot.activeConflicts}
            robotStatuses={replayActive ? null : stage3DRobotStatuses}
            robots={stage3DRobots}
            loadingLabel={S.st3dLoading}
            loadingHint={S.st3dLoadingHint}
            errorLabel={S.st3dLoadError}
            retryLabel={S.st3dRetry}
          />
          <button
            type="button"
            className="stage-zoom"
            title={zoomed ? S.zbShrink : S.zbExpand}
            onClick={onToggleZoom}
          >
            {zoomed ? '⤡' : '⛶'}
          </button>
        </section>
      )}

      {is2D && (
        <section className={`stage-wrap ${zoomed ? 'big' : ''}`}>
          <svg viewBox={`${-w / 2 - 0.7} ${-d / 2 - 0.75} ${w + 1.4} ${d + 1.35}`} className="stage">
            <FieldBackdrop map={map} />
            <rect x={-w / 2} y={-d / 2} width={w} height={d} className="stage-border" />
            <FieldGrid w={w} d={d} unit={unit} gridScaleLabel={S.gridScale(gridStep(unit).label)} />
            <text x={0} y={-d / 2 - 0.22} textAnchor="middle" className="grid-label">
              {(unit === 'm' ? w : unit === 'ft' ? w / FT_M : w / IN_M).toFixed(1)} {unit}
            </text>
            <text
              x={-w / 2 - 0.35}
              y={0}
              textAnchor="middle"
              transform={`rotate(-90 ${-w / 2 - 0.35} 0)`}
              className="grid-label"
            >
              {(unit === 'm' ? d : unit === 'ft' ? d / FT_M : d / IN_M).toFixed(1)} {unit}
            </text>
            {replayActive && replayData && replay.compare
              ? [...replay.comparePosesAtCursor.entries()].map(([robot, p]) => {
                  const idx = replayData.teams.indexOf(robot);
                  return (
                    <RobotMarker
                      key={`cmp-${robot}`}
                      robot={robot}
                      x={p.xM}
                      y={p.yM}
                      headingRad={p.headingRad}
                      footprint={footprintsByRobot.get(robot)}
                      trail={null}
                      live
                      dim={false}
                      index={idx < 0 ? 0 : idx}
                      ghost
                    />
                  );
                })
              : null}
            {replayActive
              ? [...replay.posesAtCursor.entries()].map(([robot, p]) => {
                  const idx = teams.indexOf(robot);
                  const trail = replay.trailsAtCursor.get(robot) ?? null;
                  return (
                    <RobotMarker
                      key={robot}
                      robot={robot}
                      x={p.xM}
                      y={p.yM}
                      headingRad={p.headingRad}
                      footprint={footprintsByRobot.get(robot)}
                      trail={trail}
                      live
                      dim={false}
                      index={idx < 0 ? 0 : idx}
                    />
                  );
                })
              : robots.map((r: RobotState, i: number) => {
                  const fallback = offlineStandbyPose(i, robots.length, w, d);
                  return (
                    <RobotMarker
                      key={r.robot}
                      robot={r.robot}
                      x={r.pose?.xM ?? fallback.xM}
                      y={r.pose?.yM ?? fallback.yM}
                      headingRad={r.pose?.headingRad ?? fallback.headingRad}
                      footprint={footprintsByRobot.get(r.robot)}
                      trail={null}
                      live={r.live}
                      dim={false}
                      index={i}
                    />
                  );
                })}
          </svg>
          {!replayActive && replay.parseError && (
            <p className="hint warn-text">{S.hintParseFail(replay.parseError)}</p>
          )}
          <button
            type="button"
            className="stage-zoom"
            title={zoomed ? S.zbShrink : S.zbExpand}
            onClick={onToggleZoom}
          >
            {zoomed ? '⤡' : '⛶'}
          </button>
        </section>
      )}
    </div>
  );
}
