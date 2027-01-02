/**
 * EditorWorkspaceSection —— ③「编排工作室」一屏工作面（Wave 2 · Phase B）。
 *
 * 取消 92px 独立 `.workspace-header`，将机器人切换、画布模式分段（路径/障碍走廊/舞台四区）、
 * 走廊切换、撤销重做、保存工程与前往检查融合进 44px 单行一体化工具栏；
 * 画布直嵌 `EditorCanvas` 舞台四区编辑模式（`canvasMode="zones"`），传入本地化网格比例尺与真实外廓。
 */
import { useState, type ReactNode } from 'react';
import type { FieldMap, ImportedExternalPath, RobotFootprint, Show, StageZoneConfig } from '@roboatc/field-model';
import type { WorkspacePage } from '../Workspace';
import type { PathEditor } from '../usePathEditor';
import { EditorCanvas, type EditorCanvasMode } from '../EditorCanvas';
import { ShowTimeline } from '../ShowTimeline';
import { formatRobotLabel } from '../robotLabel';
import { gridStep, type UnitPref } from '../unitPref';
import type { AudioSyncApi } from '../useAudioSync';
import type { VideoSyncApi } from '../useVideoSync';
import type { VideoTrackPanelStrings } from '../VideoTrackPanel';
import type { Strings } from '../ui-strings';
import {
  EditorInspectorSection,
  type InspectorTab,
  type PathExportFormat,
} from './EditorInspectorSection';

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
  canvasMode: EditorCanvasMode;
  onCanvasModeChange: (mode: EditorCanvasMode) => void;
  inspectorTab: InspectorTab;
  onInspectorTabChange: (tab: InspectorTab) => void;
  preview: PreviewState;
  onPreviewChange: (updater: PreviewState | ((prev: PreviewState) => PreviewState)) => void;
  previewGhosts: PreviewGhost[];
  previewSepM: number;
  formDuration: number;
  onFormDurationChange: (durationS: number) => void;
  onOpenMapDialog: () => void;
  onSaveBundle: () => void;
  onOpenJsonFile: () => void;
  onExportJson: () => void;
  onExportPath: (fmt: PathExportFormat) => void;
  onNavigate: (page: WorkspacePage) => void;
  audioSync: AudioSyncApi;
  videoSync: VideoSyncApi;
  videoPanelStrings?: VideoTrackPanelStrings;
  footprintsByRobot: Map<number, RobotFootprint>;
  stageZones: StageZoneConfig;
  onStageZonesChange: (next: StageZoneConfig) => void;
  onApplyExternalImport: (imported: ImportedExternalPath) => void;
  fourIssues: string[];
  editorMsg: string | null;
  hotReloadSlot?: ReactNode;
  afterToolsSlot?: ReactNode;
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
  canvasMode,
  onCanvasModeChange,
  inspectorTab,
  onInspectorTabChange,
  preview,
  onPreviewChange,
  previewGhosts,
  previewSepM,
  formDuration,
  onFormDurationChange,
  onOpenMapDialog,
  onSaveBundle,
  onOpenJsonFile,
  onExportJson,
  onExportPath,
  onNavigate,
  audioSync,
  videoSync,
  videoPanelStrings,
  footprintsByRobot,
  stageZones,
  onStageZonesChange,
  onApplyExternalImport,
  fourIssues,
  editorMsg,
  hotReloadSlot,
  afterToolsSlot,
  extraAuxPanelsSlot,
}: EditorWorkspaceSectionProps): JSX.Element {
  const [showCorridor, setShowCorridor] = useState(false);

  return (
    <section className="editor-workspace">
      <div className="editor-center">
        <div className="editor-toolbar">
          <div className="editor-robot-tabs">
            {[...editor.show.paths].sort((a, b) => a.robot - b.robot).map((p, i) => (
              <button
                key={p.robot}
                type="button"
                className={editor.selectedRobot === p.robot ? 'active' : ''}
                onClick={() => { editor.selectRobot(p.robot); editor.selectWaypoint(null); }}
              >
                <span className={`dot robot-dot-${(i % 6) + 1}`} data-on={editor.selectedRobot === p.robot} />
                {formatRobotLabel(p.robot)}
              </button>
            ))}
          </div>

          <span className="seg editor-mode-seg" role="group" aria-label={S.wsEdit}>
            <button
              type="button"
              data-testid="editor-mode-paths"
              className={canvasMode === 'paths' ? 'on' : ''}
              aria-pressed={canvasMode === 'paths'}
              onClick={() => onCanvasModeChange('paths')}
            >
              {S.edModePaths}
            </button>
            <button
              type="button"
              data-testid="editor-mode-obstacles"
              className={canvasMode === 'obstacles' ? 'on' : ''}
              aria-pressed={canvasMode === 'obstacles'}
              onClick={() => onCanvasModeChange('obstacles')}
            >
              {S.edModeObstacles}
            </button>
            <button
              type="button"
              data-testid="editor-mode-zones"
              className={canvasMode === 'zones' ? 'on' : ''}
              aria-pressed={canvasMode === 'zones'}
              onClick={() => onCanvasModeChange('zones')}
            >
              {S.edModeZones}
            </button>
          </span>

          {canvasMode !== 'zones' && (
            <button
              type="button"
              data-testid="editor-corridor-toggle"
              className={`editor-corridor-toggle ${showCorridor ? 'active' : ''}`}
              aria-pressed={showCorridor}
              onClick={() => setShowCorridor((v) => !v)}
            >
              {S.edCorridor}
            </button>
          )}

          <button
            type="button"
            disabled={!editor.canUndo}
            title={S.edUndoTip}
            onClick={() => editor.undo()}
          >
            {S.edUndo}
          </button>
          <button
            type="button"
            disabled={!editor.canRedo}
            title={S.edRedoTip}
            onClick={() => editor.redo()}
          >
            {S.edRedo}
          </button>

          <div className="editor-toolbar-actions">
            <button type="button" onClick={onSaveBundle}>{S.wsSave}</button>
            <button type="button" onClick={() => onNavigate('checks')}>
              {S.wsToChecks}
              <span aria-hidden="true"> ›</span>
            </button>
          </div>
        </div>

        <div className="editor-canvas-wrap">
          <EditorCanvas
            editor={editor}
            running={showRunning}
            map={map}
            unit={unit}
            ghosts={previewGhosts}
            obstacles={editor.obstacles}
            canvasMode={canvasMode}
            obstacleMode={canvasMode === 'obstacles'}
            onToggleObstacle={editor.toggleObstacle}
            stageZones={stageZones}
            onStageZonesChange={onStageZonesChange}
            footprintsByRobot={footprintsByRobot}
            hideCorridorToggle
            showCorridor={showCorridor}
            onShowCorridorChange={setShowCorridor}
            gridScaleLabel={S.gridScale(gridStep(unit).label)}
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
          {preview.playing ? (
            <button type="button" onClick={() => onPreviewChange((p) => ({ ...p, playing: false }))}>
              {S.pvPause}
            </button>
          ) : (
            <button
              type="button"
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
          <button type="button" onClick={() => onPreviewChange({ tS: 0, playing: false })} title={S.pvReset}>
            ⟲
          </button>
          <span className={`pv-readout ${previewSepM < 1.05 ? 'stat-bad' : ''}`}>
            {S.pvTime(preview.tS, activeShow.durationShowUs / 1e6)}
            {Number.isFinite(previewSepM) ? ` · ${S.pvLiveSep(previewSepM)}` : ''}
          </span>
        </div>
        <p className="editor-guidance">{S.edHint} · {S.wsLocalHint}</p>
      </div>

      <EditorInspectorSection
        S={S}
        activeTab={inspectorTab}
        onTabChange={onInspectorTabChange}
        canvasMode={canvasMode}
        onCanvasModeChange={onCanvasModeChange}
        editor={editor}
        activeShow={activeShow}
        activeRobots={activeRobots}
        formDuration={formDuration}
        onFormDurationChange={onFormDurationChange}
        onOpenMapDialog={onOpenMapDialog}
        onOpenJsonFile={onOpenJsonFile}
        onExportJson={onExportJson}
        onExportPath={onExportPath}
        onNavigate={onNavigate}
        audioSync={audioSync}
        videoSync={videoSync}
        videoPanelStrings={videoPanelStrings}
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
