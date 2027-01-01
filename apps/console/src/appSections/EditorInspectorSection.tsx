/**
 * EditorInspectorSection —— 路径编排右侧检查器零行为变更抽离视图切片（路线 4 · Wave 1）。
 *
 * 100% 保持原 `App.tsx` `<aside className="editor-inspector">` 内部 DOM 结构、className、
 * 表单控件与无障碍属性，并预留 slot props 供 Wave 2 扩展面板挂载。
 */
import type { ReactNode } from 'react';
import type {
  FormationKind,
  ImportedExternalPath,
  RobotFootprint,
  Show,
  StageConfig,
  StageZoneConfig,
} from '@roboatc/field-model';
import type { WorkspacePage } from '../Workspace';
import type { PathEditor } from '../usePathEditor';
import { AudioTrackPanel } from '../AudioTrackPanel';
import { VideoTrackPanel, type VideoTrackPanelStrings } from '../VideoTrackPanel';
import { ExternalImportPanel, type ExternalImportStrings } from '../ExternalImportPanel';
import type { AudioSyncApi } from '../useAudioSync';
import type { VideoSyncApi } from '../useVideoSync';
import type { Strings } from '../ui-strings';

export type PathExportFormat = 'choreo' | 'pathplanner' | 'ghostauto';

export interface EditorInspectorSectionProps {
  S: Strings;
  editor: PathEditor;
  activeShow: Show;
  activeRobots: number[];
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
  previewTimeS: number;
  onSeekShowTime: (tS: number) => void;
  footprintsByRobot: Map<number, RobotFootprint>;
  stage: StageConfig;
  stageZones: StageZoneConfig;
  locked: boolean;
  onApplyExternalImport: (imported: ImportedExternalPath) => void;
  fourIssues: string[];
  editorMsg: string | null;
  /** Wave 2 扩展槽位：紧随「编辑工具」折叠组之后 */
  afterToolsSlot?: ReactNode;
  /** Wave 2 扩展槽位：外部路径热重载面板（供路线 1 零冲突懒挂载） */
  hotReloadSlot?: ReactNode;
  /** Wave 2 扩展槽位：挂载在 `.inspector-aux-panels` 末尾（如机构卡点或 OSC 联动面板） */
  extraAuxPanelsSlot?: ReactNode;
}

export function EditorInspectorSection({
  S,
  editor,
  activeShow,
  activeRobots,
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
  previewTimeS,
  onSeekShowTime,
  footprintsByRobot,
  stage,
  stageZones,
  locked,
  onApplyExternalImport,
  fourIssues,
  editorMsg,
  afterToolsSlot,
  hotReloadSlot,
  extraAuxPanelsSlot,
}: EditorInspectorSectionProps): JSX.Element {
  const selectedPathWp =
    editor.show.paths.find((p) => p.robot === editor.selectedRobot)?.waypoints[
      editor.selectedWaypoint ?? 0
    ] ?? null;

  return (
    <aside className="editor-inspector" aria-label={S.wsInspector}>
      <h2>{S.wsInspector}</h2>
      <p className="inspector-selection">
        {S.rvRobots} {editor.selectedRobot}
      </p>
      {/* 航点事件编辑（§9.2:选中航点到达时触发——炮塔/停顿） */}
      {editor.selectedWaypoint !== null && (
        <div className="wp-event-editor">
          <span className="prefs-hint">
            {S.evLabel} #{editor.selectedWaypoint}
          </span>
          <select
            value={selectedPathWp?.event?.kind ?? 'none'}
            onChange={(e) => {
              const v = e.target.value;
              editor.setWaypointEvent(
                editor.selectedRobot,
                editor.selectedWaypoint ?? 0,
                v === 'turret'
                  ? { kind: 'turret', angleRad: 0 }
                  : v === 'pause'
                    ? { kind: 'pause', durationS: 1 }
                    : null,
              );
            }}
          >
            <option value="none">{S.evNone}</option>
            <option value="turret">{S.evTurret}</option>
            <option value="pause">{S.evPause}</option>
          </select>
          {selectedPathWp?.event?.kind === 'turret' && (
            <label>
              {S.evTurretAngle}
              <input
                type="number"
                min={-180}
                max={180}
                step={5}
                defaultValue={Math.round((selectedPathWp.event.angleRad * 180) / Math.PI)}
                onChange={(e) =>
                  editor.setWaypointEvent(editor.selectedRobot, editor.selectedWaypoint ?? 0, {
                    kind: 'turret',
                    angleRad: (Number(e.target.value) * Math.PI) / 180,
                  })
                }
              />
            </label>
          )}
          {selectedPathWp?.event?.kind === 'pause' && (
            <label>
              {S.evPauseDur}
              <input
                type="number"
                min={0.1}
                max={30}
                step={0.5}
                defaultValue={selectedPathWp.event.durationS}
                onChange={(e) =>
                  editor.setWaypointEvent(editor.selectedRobot, editor.selectedWaypoint ?? 0, {
                    kind: 'pause',
                    durationS: Number(e.target.value),
                  })
                }
              />
            </label>
          )}
        </div>
      )}
      <section className="inspector-group">
        <h3>{S.wsFormation}</h3>
        <button title={S.edSmoothTip} onClick={() => editor.smoothAll()}>
          {S.edSmooth}
        </button>
        <span className="vsep" />
        <button title={S.fmTitle} onClick={onOpenMapDialog}>
          {S.rvMap}
        </button>
        <label className="formation-dur" title={S.edFormDur}>
          {S.edFormDur}
          <input
            type="number"
            min={10}
            max={120}
            step={5}
            value={formDuration}
            onChange={(e) => onFormDurationChange(Number(e.target.value) || 60)}
          />
        </label>
        <select
          className="formation-select"
          title={activeRobots.length > 7 ? S.edFormMax7 : S.edFormation}
          value=""
          disabled={activeRobots.length > 7}
          onChange={(e) => {
            const kind = e.target.value;
            if (kind) editor.applyFormation(kind as FormationKind, formDuration);
            e.target.value = '';
          }}
        >
          <option value="" disabled>
            {S.edFormation}：{S.edFormPick}
          </option>
          <option value="wave">{S.edFormWave}</option>
          <option value="line">{S.edFormLine}</option>
          <option value="circle">{S.edFormCircle}</option>
          <option value="vee">{S.edFormVee}</option>
          <option value="fan">{S.edFormFan}</option>
        </select>
        {editor.violations.length > 0 ? (
          <span className="editor-violation">
            {S.edViolation(
              editor.violations.length,
              Math.min(...editor.violations.map((v) => v.minSepM)),
            )}
          </span>
        ) : (
          <span className="editor-ok">{S.edNoViolation}</span>
        )}
        <span className="vsep" />
      </section>
      <details className="inspector-group">
        <summary>{S.wsStage}</summary>
        <button
          className={obstacleMode ? 'active' : ''}
          title={S.obModeTip}
          onClick={onToggleObstacleMode}
        >
          {S.obMode}
        </button>
        <button onClick={onEditZonesShortcut}>{S.atcEditZonesShortcut}</button>
        {editor.obstacleViolations.length > 0 && (
          <span className="editor-violation">
            {S.obClearance(editor.obstacleViolations[0]!.clearanceM)} ×
            {editor.obstacleViolations.length}
          </span>
        )}
      </details>
      <details className="inspector-group">
        <summary>{S.wsEditTools}</summary>
        <div className="inspector-export">
          <button onClick={onOpenJsonFile}>{S.wsOpen}</button>
          <button onClick={onExportJson}>{S.edExportJson}</button>
          <button onClick={() => onExportPath('choreo')}>Choreo</button>
          <button onClick={() => onExportPath('pathplanner')}>PathPlanner</button>
          <button onClick={() => onExportPath('ghostauto')}>Ghost</button>
        </div>
        <button onClick={() => editor.loadDemo()}>{S.edResetDemo}</button>
      </details>
      {afterToolsSlot}
      <section className="inspector-group">
        <h3>{S.wsMedia}</h3>
        <p className="section-note">{S.wsMediaHint}</p>
        <button onClick={() => onNavigate('project')}>{S.wsProject} ›</button>
      </section>
      <div className="inspector-aux-panels">
        <AudioTrackPanel
          audio={audioSync}
          tShowSeconds={previewTimeS}
          showDurationS={activeShow.durationShowUs / 1e6}
          locked={locked}
          onSeekShowTime={onSeekShowTime}
        />
        <VideoTrackPanel
          video={videoSync}
          tShowSeconds={previewTimeS}
          locked={locked}
          strings={videoPanelStrings}
        />
        <ExternalImportPanel
          show={activeShow}
          availableTeams={activeRobots}
          footprintsByRobot={footprintsByRobot}
          stage={stage}
          stageZones={stageZones}
          locked={locked}
          strings={externalImportStrings}
          onApplyImport={onApplyExternalImport}
        />
        {hotReloadSlot}
        {extraAuxPanelsSlot}
      </div>
      {fourIssues.length > 0 && (
        <p className="section-note warn-text" title={fourIssues.join('; ')}>
          {S.pfFourMissing(fourIssues.length)}
        </p>
      )}
      {editorMsg && (
        <p className="editor-msg" role="status">
          {editorMsg}
        </p>
      )}
      <button className="inspector-next" onClick={() => onNavigate('checks')}>
        {S.wsToChecks} ›
      </button>
    </aside>
  );
}
