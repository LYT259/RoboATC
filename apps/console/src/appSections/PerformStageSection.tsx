/**
 * PerformStageSection —— 现场演控主舞台与回放 2D/3D/雷达视图切换切片（路线 4 · 第二轮抽离）。
 *
 * 100% 保持原 `App.tsx` `.canvas-bar`、紧凑音视频条、`RadarDispatchView`、
 * `Stage3DLazy` 3D 舞台容器（含全部 `data-stage3d-*` 属性与相机/叠加层切换）及 2D SVG 舞台的
 * 完整 DOM 结构、className、无障碍属性与 3D 异步懒加载边界（零静态导入 `Stage3D`）。
 */
import { DEFAULT_FOOTPRINT, type FieldMap } from '@roboatc/field-model';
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
import { RadarDispatchView } from '../RadarDispatchView';
import { AudioTrackPanel } from '../AudioTrackPanel';
import { VideoTrackPanel, type VideoTrackPanelStrings } from '../VideoTrackPanel';
import type { AudioSyncApi } from '../useAudioSync';
import type { VideoSyncApi } from '../useVideoSync';
import type { RadarDispatchApi } from '../useRadarDispatch';
import type { PerimeterVerificationApi } from '../usePerimeterVerification';
import type { RobotState } from '../useRobots';
import type { ReplayControl, ReplayData } from '../useReplay';
import { FT_M, IN_M, type UnitPref } from '../unitPref';
import type { Strings } from '../ui-strings';

const RAD2DEG = 180 / Math.PI;

/** 世界坐标 → SVG 屏幕坐标（世界 +y 向观众，SVG y 向下 → 翻转 y；航向随之取负） */
function toScreen(x: number, y: number): string {
  return `${x.toFixed(3)},${(-y).toFixed(3)}`;
}

function RobotMarker({
  robot,
  x,
  y,
  headingRad,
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
  trail: Array<{ x: number; y: number }> | null;
  live: boolean;
  dim: boolean;
  index: number;
  /** 对比场幽灵（虚线轮廓,不画轨迹） */
  ghost?: boolean;
}): JSX.Element {
  const fw = DEFAULT_FOOTPRINT.widthM / 2;
  const fl = DEFAULT_FOOTPRINT.lengthM / 2;
  const headingDeg = -headingRad * RAD2DEG;
  // MK5i Swerve 框架底盘（2026-08-30 用户指令:无中间部分,只留四边框架 + 四角轮组）
  const pod = 0.17;                       // 轮组边长(米)
  const podX = fl - pod / 2 - 0.04;       // 轮组中心:贴前后梁
  const podY = fw - pod / 2 - 0.04;       // 贴左右梁
  return (
    <g className={`robot-layer robot-${(index % 6) + 1} ${live ? '' : 'idle'} ${dim ? 'dimmed' : ''} ${ghost ? 'replay-ghost' : ''}`}>
      {trail && !ghost && trail.length > 1 && (
        <polyline points={trail.map((p) => toScreen(p.x, p.y)).join(' ')} className="trail" />
      )}
      <g transform={`translate(${x} ${-y}) rotate(${headingDeg})`}>
        {/* 四边框架(描边不填充,长轴沿局部 +x 即航向) */}
        <rect x={-fl} y={-fw} width={fl * 2} height={fw * 2} rx={0.04} className="robot-body" />
        {/* 四角 swerve 轮组（2026-08-30 用户指令:圆形轮,非方块） */}
        {([[1, 1], [1, -1], [-1, 1], [-1, -1]] as const).map(([sx, sy]) => (
          <circle key={`${sx}${sy}`} cx={sx * podX} cy={sy * podY} r={pod / 2} className="robot-pod" />
        ))}
        {/* 航向指示：车头短线（局部 +x 端） */}
        <line x1={fl} y1={0} x2={fl + 0.3} y2={0} className="heading" />
      </g>
      {/* 名牌压在底盘框架中心（2026-08-30 用户指令:字样在机器上面而非旁边）;不随航向旋转,保持可读 */}
      <g transform={`translate(${x} ${-y})`} className={`robot-nameplate np-${(index % 6) + 1}`}>
        <text y={-0.09} textAnchor="middle" className="np-check" fill={live ? 'var(--ok)' : 'var(--text-faint)'}>
          {live ? '✓' : '✗'}
        </text>
        <text y={0.27} textAnchor="middle" className="np-name">
          {String(robot % 100).padStart(2, '0')}
        </text>
      </g>
    </g>
  );
}

export type PerformViewMode = 'radar' | '2d' | '3d';

export interface PerformStageSectionProps {
  S: Strings;
  view: Exclude<WorkspacePage, 'edit'>;
  editMode: boolean;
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
  audioSync: AudioSyncApi;
  videoSync: VideoSyncApi;
  videoPanelStrings: VideoTrackPanelStrings;
  radarDispatch: RadarDispatchApi;
  perimeter: PerimeterVerificationApi;
  componentPoses: Map<RobotId, MechComponentPose[]>;
  stage3DPerimeterOverlay: Stage3DPerimeterOverlayInput | null;
  stage3DRobotStatuses: Map<RobotId, Robot3DStatusLike>;
  stage3DRobots: Robot3DData[];
  stage3DEstopHaloCount: number;
}

export function PerformStageSection({
  S,
  view,
  editMode,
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
  audioSync,
  videoSync,
  videoPanelStrings,
  radarDispatch,
  perimeter,
  componentPoses,
  stage3DPerimeterOverlay,
  stage3DRobotStatuses,
  stage3DRobots,
  stage3DEstopHaloCount,
}: PerformStageSectionProps): JSX.Element {
  const { widthM: w, depthM: d } = map.sizeM;

  return (
    <>
      {/* canvas-bar + 画布 + 图表只属演出视图（§1d:机器视图不再夹着画布）;纯净页只留画布 */}
      {(view === 'perform' || replayActive) && !editMode && !showPure && (
        <div className="canvas-bar">
          <span className="seg" role="group" aria-label={S.t2d3dSwitch}>
            {!replayActive && (
              <button
                className={performView === 'radar' ? 'on' : ''}
                aria-pressed={performView === 'radar'}
                onClick={() => onPerformViewChange('radar')}
              >
                {S.atcViewRadar}
              </button>
            )}
            <button
              className={(replayActive ? !view3D : performView === '2d') ? 'on' : ''}
              aria-pressed={replayActive ? !view3D : performView === '2d'}
              onClick={() => { onView3DChange(false); if (!replayActive) onPerformViewChange('2d'); }}
            >
              {S.view2D}
            </button>
            <button
              className={(replayActive ? view3D : performView === '3d') ? 'on' : ''}
              aria-pressed={replayActive ? view3D : performView === '3d'}
              onPointerEnter={() => { void preloadStage3D(); }}
              onFocus={() => { void preloadStage3D(); }}
              onClick={() => { onView3DChange(true); if (!replayActive) onPerformViewChange('3d'); }}
            >
              {S.view3D}
            </button>
          </span>
          {(replayActive ? view3D : performView === '3d') && (
            <>
              <span className="seg" role="group">
                {(['overview', 'side', 'follow'] as const).map((p) => (
                  <button
                    key={p}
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
                    <option key={r.robot} value={r.robot}>{String(r.robot % 100).padStart(2, '0')}</option>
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
        </div>
      )}
      {!replayActive && !editMode && view === 'perform' && !showPure && (audioSync.track.ref || audioSync.track.cues.length > 0) && (
        <AudioTrackPanel
          audio={audioSync}
          tShowSeconds={tShowSeconds}
          showDurationS={showDurationS}
          locked={showRunning}
          compact
        />
      )}
      {!replayActive && !editMode && view === 'perform' && !showPure && (videoSync.track.ref || videoSync.track.cues.length > 0 || videoSync.stage.open || videoSync.stage.connected) && (
        <VideoTrackPanel
          video={videoSync}
          tShowSeconds={tShowSeconds}
          locked={showRunning}
          compact
          strings={videoPanelStrings}
        />
      )}
      {!replayActive && !editMode && view === 'perform' && performView === 'radar' && (
        <RadarDispatchView
          dispatch={radarDispatch}
          perimeter={perimeter}
          map={map}
          unit={unit}
          zoomed={zoomed}
          onToggleZoom={onToggleZoom}
          zoneEditOpen={zoneEditOpen}
          onZoneEditOpenChange={onZoneEditOpenChange}
        />
      )}
      {(replayActive ? view3D : performView === '3d') && !editMode && (view === 'perform' || replayActive) ? (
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
          />
          <button
            className="stage-zoom"
            title={zoomed ? S.zbShrink : S.zbExpand}
            onClick={onToggleZoom}
          >
            {zoomed ? '⤡' : '⛶'}
          </button>
        </section>
      ) : null}

      {(replayActive ? !view3D : performView === '2d') && !editMode && (view === 'perform' || replayActive) && (
        <section className={`stage-wrap ${zoomed ? 'big' : ''}`}>
          {/* viewBox 四周留标注边（§2a:舞台长宽尺寸直接标在边框上——没导入底图也知道台子多大） */}
          <svg viewBox={`${-w / 2 - 0.7} ${-d / 2 - 0.75} ${w + 1.4} ${d + 1.35}`} className="stage">
            {/* 场地底图 + AprilTag（ADR-0008 §8.8;导入后替换纯矢量舞台）。
                §3b:未导入底图时不再画方格纸/围栏——演出视图只留舞台边框+尺寸标注(干净大舞台);
                方格纸只在编辑器画布(EditorCanvas)作为工作台参考 */}
            <FieldBackdrop map={map} />
            <rect x={-w / 2} y={-d / 2} width={w} height={d} className="stage-border" />
            {/* 方格纸（2026-08-30 用户指令:2D 也要方格;单位随偏好,切换即时生效） */}
            <FieldGrid w={w} d={d} unit={unit} />
            {/* 舞台尺寸标注（§2a:上缘=宽,左缘=深;随米/英尺偏好换算） */}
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
            {/* 编排路径不在演出 2D 视图画（2026-08-30 用户指令:删不知名轨迹,大舞台只留机器人;路径只在编辑器画布显示） */}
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
                      trail={trail}
                      live
                      dim={false}
                      index={idx < 0 ? 0 : idx}
                    />
                  );
                })
              : robots.map((r: RobotState, i: number) => (
                  /* 2D 演出视图不画尾迹（2026-08-30 用户指令:删机器旁的灰色轨迹）;回放视图的已走轨迹保留 */
                  <RobotMarker
                    key={r.robot}
                    robot={r.robot}
                    x={r.pose?.xM ?? 0}
                    y={r.pose?.yM ?? 0}
                    headingRad={r.pose?.headingRad ?? 0}
                    trail={null}
                    live={r.live}
                    dim={false}
                    index={i}
                  />
                ))}
          </svg>
          {!replayActive && replay.parseError && (
            <p className="hint warn-text">{S.hintParseFail(replay.parseError)}</p>
          )}
          <button
            className="stage-zoom"
            title={zoomed ? S.zbShrink : S.zbExpand}
            onClick={onToggleZoom}
          >
            {zoomed ? '⤡' : '⛶'}
          </button>
        </section>
      )}
    </>
  );
}
