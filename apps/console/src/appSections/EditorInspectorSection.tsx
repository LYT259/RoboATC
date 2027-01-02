/**
 * EditorInspectorSection —— ③「编排工作室」四标签右侧检查器（Wave 2 · Phase B）。
 *
 * 彻底消灭 3,664px 单列堆叠与窄栏截断，改为清晰 4 标签页：
 *  - `path`（路径）：航点事件（受控 + key 杜绝串值）、队形库与碰撞状态、场地障碍/四区、编辑导出工具；
 *  - `import`（导入与热重载）：`ExternalImportPanelLazy` + `PathHotReloadBarLazy`；
 *  - `audio`（音轨）：`AudioTrackPanel`；
 *  - `video`（视频大屏）：`VideoTrackPanel`。
 */
import { useMemo, type ReactNode } from 'react';
import type {
  FormationKind,
  ImportedExternalPath,
  RobotFootprint,
  Show,
  StageConfig,
  StageZoneConfig,
} from '@roboatc/field-model';
import type { WorkspacePage } from '../Workspace';
import type { EditorCanvasMode } from '../EditorCanvas';
import type { PathEditor } from '../usePathEditor';
import { AudioTrackPanel } from '../AudioTrackPanel';
import {
  VideoTrackPanel,
  videoPanelStringsFromI18n,
  type VideoTrackPanelStrings,
} from '../VideoTrackPanel';
import { ExternalImportPanelLazy } from '../ExternalImportPanelLazy';
import { formatRobotLabel } from '../robotLabel';
import type { AudioSyncApi } from '../useAudioSync';
import type { VideoSyncApi } from '../useVideoSync';
import type { Strings } from '../ui-strings';

export type PathExportFormat = 'choreo' | 'pathplanner' | 'ghostauto';
export type InspectorTab = 'path' | 'import' | 'audio' | 'video';

export interface EditorInspectorSectionProps {
  S: Strings;
  activeTab: InspectorTab;
  onTabChange: (tab: InspectorTab) => void;
  canvasMode: EditorCanvasMode;
  onCanvasModeChange: (mode: EditorCanvasMode) => void;
  editor: PathEditor;
  activeShow: Show;
  activeRobots: number[];
  formDuration: number;
  onFormDurationChange: (durationS: number) => void;
  onOpenMapDialog: () => void;
  onOpenJsonFile: () => void;
  onExportJson: () => void;
  onExportPath: (fmt: PathExportFormat) => void;
  onNavigate: (page: WorkspacePage) => void;
  audioSync: AudioSyncApi;
  videoSync: VideoSyncApi;
  videoPanelStrings?: VideoTrackPanelStrings;
  previewTimeS: number;
  onSeekShowTime: (tS: number) => void;
  footprintsByRobot: Map<number, RobotFootprint>;
  stage: StageConfig;
  stageZones: StageZoneConfig;
  locked: boolean;
  onApplyExternalImport: (imported: ImportedExternalPath) => void;
  fourIssues: string[];
  editorMsg: string | null;
  afterToolsSlot?: ReactNode;
  hotReloadSlot?: ReactNode;
  extraAuxPanelsSlot?: ReactNode;
}

export function EditorInspectorSection({
  S,
  activeTab,
  onTabChange,
  canvasMode,
  onCanvasModeChange,
  editor,
  activeShow,
  activeRobots,
  formDuration,
  onFormDurationChange,
  onOpenMapDialog,
  onOpenJsonFile,
  onExportJson,
  onExportPath,
  onNavigate,
  audioSync,
  videoSync,
  videoPanelStrings,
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
  const wpKey = `${editor.selectedRobot}:${editor.selectedWaypoint ?? 'none'}`;
  const resolvedVideoStrings = useMemo(
    () => videoPanelStrings ?? videoPanelStringsFromI18n(S),
    [videoPanelStrings, S],
  );

  return (
    <aside className="editor-inspector" aria-label={S.wsInspector}>
      <div className="inspector-tabs" role="tablist" aria-label={S.wsInspector}>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'path'}
          data-testid="inspector-tab-path"
          className={`inspector-tab ${activeTab === 'path' ? 'is-active' : ''}`}
          onClick={() => onTabChange('path')}
        >
          {S.edInspectorPath}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'import'}
          data-testid="inspector-tab-import"
          className={`inspector-tab ${activeTab === 'import' ? 'is-active' : ''}`}
          onClick={() => onTabChange('import')}
        >
          {S.edInspectorImport}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'audio'}
          data-testid="inspector-tab-audio"
          className={`inspector-tab ${activeTab === 'audio' ? 'is-active' : ''}`}
          onClick={() => onTabChange('audio')}
        >
          {S.edInspectorAudio}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'video'}
          data-testid="inspector-tab-video"
          className={`inspector-tab ${activeTab === 'video' ? 'is-active' : ''}`}
          onClick={() => onTabChange('video')}
        >
          {S.edInspectorVideo}
        </button>
      </div>

      <div className="inspector-body">
        {activeTab === 'path' && (
          <div role="tabpanel" aria-label={S.edInspectorPath}>
            <p className="inspector-selection">
              {S.rvRobots} {formatRobotLabel(editor.selectedRobot)}
            </p>
            {/* 航点事件编辑（受控 + key 彻底修复切航点串值） */}
            {editor.selectedWaypoint !== null && (
              <div className="wp-event-editor" key={wpKey}>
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
                      key={`${wpKey}:turret`}
                      type="number"
                      min={-180}
                      max={180}
                      step={5}
                      value={Math.round((selectedPathWp.event.angleRad * 180) / Math.PI)}
                      onChange={(e) => {
                        const deg = Number(e.target.value);
                        if (!Number.isFinite(deg)) return;
                        editor.setWaypointEvent(editor.selectedRobot, editor.selectedWaypoint ?? 0, {
                          kind: 'turret',
                          angleRad: (deg * Math.PI) / 180,
                        });
                      }}
                    />
                  </label>
                )}
                {selectedPathWp?.event?.kind === 'pause' && (
                  <label>
                    {S.evPauseDur}
                    <input
                      key={`${wpKey}:pause`}
                      type="number"
                      min={0.1}
                      max={30}
                      step={0.5}
                      value={selectedPathWp.event.durationS}
                      onChange={(e) => {
                        const dur = Number(e.target.value);
                        if (!Number.isFinite(dur) || dur <= 0) return;
                        editor.setWaypointEvent(editor.selectedRobot, editor.selectedWaypoint ?? 0, {
                          kind: 'pause',
                          durationS: dur,
                        });
                      }}
                    />
                  </label>
                )}
              </div>
            )}

            <section className="inspector-group">
              <h3>{S.wsFormation}</h3>
              <button type="button" title={S.edSmoothTip} onClick={() => editor.smoothAll()}>
                {S.edSmooth}
              </button>
              <button type="button" title={S.fmTitle} onClick={onOpenMapDialog}>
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
            </section>

            <details className="inspector-group">
              <summary>{S.wsStage}</summary>
              <button
                type="button"
                className={canvasMode === 'obstacles' ? 'active' : ''}
                title={S.obModeTip}
                onClick={() => onCanvasModeChange(canvasMode === 'obstacles' ? 'paths' : 'obstacles')}
              >
                {S.obMode}
              </button>
              <button
                type="button"
                className={canvasMode === 'zones' ? 'active' : ''}
                onClick={() => onCanvasModeChange(canvasMode === 'zones' ? 'paths' : 'zones')}
              >
                {S.atcEditZonesShortcut}
              </button>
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
                <button type="button" onClick={onOpenJsonFile}>{S.wsOpen}</button>
                <button type="button" onClick={onExportJson}>{S.edExportJson}</button>
                <button type="button" onClick={() => onExportPath('choreo')}>Choreo</button>
                <button type="button" onClick={() => onExportPath('pathplanner')}>PathPlanner</button>
                <button type="button" onClick={() => onExportPath('ghostauto')}>Ghost</button>
              </div>
              <button type="button" onClick={() => editor.loadDemo()}>{S.edResetDemo}</button>
            </details>
            {afterToolsSlot}
          </div>
        )}

        {activeTab === 'import' && (
          <div role="tabpanel" aria-label={S.edInspectorImport} className="inspector-aux-panels">
            <ExternalImportPanelLazy
              S={S}
              show={activeShow}
              availableTeams={activeRobots}
              footprintsByRobot={footprintsByRobot}
              stage={stage}
              stageZones={stageZones}
              locked={locked}
              onApplyImport={onApplyExternalImport}
            />
            {hotReloadSlot}
            {extraAuxPanelsSlot}
          </div>
        )}

        {activeTab === 'audio' && (
          <div role="tabpanel" aria-label={S.edInspectorAudio} className="inspector-aux-panels">
            <AudioTrackPanel
              audio={audioSync}
              tShowSeconds={previewTimeS}
              showDurationS={activeShow.durationShowUs / 1e6}
              locked={locked}
              onSeekShowTime={onSeekShowTime}
            />
          </div>
        )}

        {activeTab === 'video' && (
          <div role="tabpanel" aria-label={S.edInspectorVideo} className="inspector-aux-panels">
            <VideoTrackPanel
              video={videoSync}
              tShowSeconds={previewTimeS}
              locked={locked}
              strings={resolvedVideoStrings}
            />
          </div>
        )}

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
        <button type="button" className="inspector-next" onClick={() => onNavigate('checks')}>
          {S.wsToChecks} ›
        </button>
      </div>
    </aside>
  );
}
