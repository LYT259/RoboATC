/**
 * EditorWorkspaceSection —— 路径编排主工作区零行为变更抽离切片（路线 4 · 第二轮抽离）。
 *
 * 100% 保持原 `App.tsx` `<section className="editor-workspace">` 内工具栏、画布、时间轴、
 * 本地预演走带条与右侧 `EditorInspectorSection` 的完整 DOM 结构、className 与无障碍属性，
 * 并透传 Wave 2 `hotReloadSlot` 供路线 1 零冲突挂载热重载面板。
 */
import type { ReactNode } from 'react';
import type { FieldMap, ImportedExternalPath, RobotFootprint, Show, StageZoneConfig } from '@roboatc/field-model';
import type { WorkspacePage } from '../Workspace';
import type { PathEditor } from '../usePathEditor';
import { EditorCanvas } from '../EditorCanvas';
import { ShowTimeline } from '../ShowTimeline';
import type { AudioSyncApi } from '../useAudioSync';
import type { VideoSyncApi } from '../useVideoSync';
import type { VideoTrackPanelStrings } from '../VideoTrackPanel';
import type { ExternalImportStrings } from '../ExternalImportPanel';
import type { UnitPref } from '../unitPref';
import type { Strings } from '../ui-strings';
import { EditorInspectorSection, type PathExportFormat } from './EditorInspectorSection';

export interface PreviewState {
  tS: number;
  playing: boolean;
}

export interface PreviewGhost {
  robot: number;
  xM: number;
  yM: number;
  headingRad: number;
}

export interface EditorWorkspaceSectionProps {
  S: Strings;
  editor: PathEditor;
  activeShow: Show;
  activeRobots: number[];
  showRunning: boolean;
  map: FieldMap;
  unit: UnitPref;
  preview: PreviewState;
  onPreviewChange: (updater: PreviewState | ((prev: PreviewState) => PreviewState)) => void;
  previewGhosts: PreviewGhost[];
  previewSepM: number;
  formDuration: number;
  onFormDurationChange: (durationS: number) => void;
  obstacleMode: boolean;
  onToggleObstacleMode: () => void;
  onOpenMapDialog: () => void;
  onEditZonesShortcut: () => void;
  onOpenJsonFile: () => void;
  onExportJson: () => void;
  onExportPath: (fmt: PathExportFormat) => void;
  onNavigate: (page: WorkspacePage) => void;
  audioSync: AudioSyncApi;
  videoSync: VideoSyncApi;
  videoPanelStrings: VideoTrackPanelStrings;
  externalImportStrings: ExternalImportStrings;
  footprintsByRobot: Map<number, RobotFootprint>;
  stageZones: StageZoneConfig;
  onApplyExternalImport: (imported: ImportedExternalPath) => void;
  fourIssues: string[];
  editorMsg: string | null;
  /** Wave 2 扩展槽位：外部路径热重载面板（供路线 1 零冲突懒挂载） */
  hotReloadSlot?: ReactNode;
  /** Wave 2 扩展槽位：透传给右侧检查器 `afterToolsSlot` */
  afterToolsSlot?: ReactNode;
  /** Wave 2 扩展槽位：透传给右侧检查器 `extraAuxPanelsSlot` */
  extraAuxPanelsSlot?: ReactNode;
}

export function EditorWorkspaceSection({
  S,
  editor,
  activeShow,
  activeRobots,
  showRunning,
  map,
  unit,
  preview,
  onPreviewChange,
  previewGhosts,
  previewSepM,
  formDuration,
  onFormDurationChange,
  obstacleMode,
  onToggleObstacleMode,
  onOpenMapDialog,
  onEditZonesShortcut,
  onOpenJsonFile,
  onExportJson,
  onExportPath,
  onNavigate,
  audioSync,
  videoSync,
  videoPanelStrings,
  externalImportStrings,
  footprintsByRobot,
  stageZones,
  onApplyExternalImport,
  fourIssues,
  editorMsg,
  hotReloadSlot,
  afterToolsSlot,
  extraAuxPanelsSlot,
}: EditorWorkspaceSectionProps): JSX.Element {
  return (
    <section className="editor-workspace">
      <div className="editor-center">
        <div className="editor-toolbar">
          <div className="editor-robot-tabs">
            {[...editor.show.paths].sort((a, b) => a.robot - b.robot).map((p, i) => (
              <button
                key={p.robot}
                className={editor.selectedRobot === p.robot ? 'active' : ''}
                onClick={() => { editor.selectRobot(p.robot); editor.selectWaypoint(null); }}
              >
                <span className={`dot robot-dot-${(i % 6) + 1}`} data-on={editor.selectedRobot === p.robot} />
                {String(p.robot % 100).padStart(2, '0')}
              </button>
            ))}
          </div>
          <button
            disabled={!editor.canUndo}
            title={S.edUndoTip}
            onClick={() => editor.undo()}
          >
            {S.edUndo}
          </button>
          <button
            disabled={!editor.canRedo}
            title={S.edRedoTip}
            onClick={() => editor.redo()}
          >
            {S.edRedo}
          </button>
          <span className="vsep" />
        </div>
        <div className="editor-canvas-wrap">
          <EditorCanvas
            editor={editor}
            running={showRunning}
            map={map}
            unit={unit}
            ghosts={previewGhosts}
            obstacles={editor.obstacles}
            obstacleMode={obstacleMode}
            onToggleObstacle={editor.toggleObstacle}
            stageZones={stageZones}
          />
        </div>
        <ShowTimeline
          editor={editor}
          playheadTShowUs={preview.tS * 1e6}
          onSeek={(tUs) => onPreviewChange((p) => ({ ...p, tS: tUs / 1e6 }))}
          audioTrack={audioSync.track}
          waveformPeaks={audioSync.waveformPeaks}
          videoTrack={videoSync.track}
        />
        <div className="editor-bar local-preview">
          <span className="local-preview-label">{S.wsLocalPreview}</span>
          {/* 仿真预演（计划书 Phase 3）:本地动画排练——不经 NT/DS/录制 */}
          {preview.playing ? (
            <button onClick={() => onPreviewChange((p) => ({ ...p, playing: false }))}>{S.pvPause}</button>
          ) : (
            <button
              disabled={showRunning}
              onClick={() =>
                onPreviewChange((p) => ({
                  tS: p.tS >= activeShow.durationShowUs / 1e6 - 0.05 ? 0 : p.tS,
                  playing: true,
                }))
              }
            >
              {S.pvPlay}
            </button>
          )}
          <button onClick={() => onPreviewChange({ tS: 0, playing: false })} title={S.pvReset}>⟲</button>
          <span className={`pv-readout ${previewSepM < 1.05 ? 'stat-bad' : ''}`}>
            {S.pvTime(preview.tS, activeShow.durationShowUs / 1e6)}
            {Number.isFinite(previewSepM) ? ` · ${S.pvLiveSep(previewSepM)}` : ''}
          </span>
          <span className="vsep" />
        </div>
        <p className="editor-guidance">{S.edHint} · {S.wsLocalHint}</p>
      </div>
      <EditorInspectorSection
        S={S}
        editor={editor}
        activeShow={activeShow}
        activeRobots={activeRobots}
        formDuration={formDuration}
        onFormDurationChange={onFormDurationChange}
        obstacleMode={obstacleMode}
        onToggleObstacleMode={onToggleObstacleMode}
        onOpenMapDialog={onOpenMapDialog}
        onEditZonesShortcut={onEditZonesShortcut}
        onOpenJsonFile={onOpenJsonFile}
        onExportJson={onExportJson}
        onExportPath={onExportPath}
        onNavigate={onNavigate}
        audioSync={audioSync}
        videoSync={videoSync}
        videoPanelStrings={videoPanelStrings}
        externalImportStrings={externalImportStrings}
        previewTimeS={preview.tS}
        onSeekShowTime={(tS) => onPreviewChange((p) => ({ ...p, tS }))}
        footprintsByRobot={footprintsByRobot}
        stage={map.sizeM}
        stageZones={stageZones}
        locked={showRunning}
        onApplyExternalImport={onApplyExternalImport}
        fourIssues={fourIssues}
        editorMsg={editorMsg}
        hotReloadSlot={hotReloadSlot}
        afterToolsSlot={afterToolsSlot}
        extraAuxPanelsSlot={extraAuxPanelsSlot}
      />
    </section>
  );
}
