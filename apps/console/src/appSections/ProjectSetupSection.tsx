/**
 * ProjectSetupSection —— 「项目准备」页零行为变更抽离视图切片（路线 4 · Wave 1）。
 *
 * 100% 保持原 `App.tsx` 项目准备页 DOM 结构、className、`data-testid` 与无障碍属性，
 * 并预留清晰的可选 slot props，供路线 1（托管模拟演出）与路线 3（OSC 输出）在 Wave 2 零冲突挂载。
 */
import type { ReactNode } from 'react';
import type {
  ImportedExternalPath,
  RobotFootprint,
  Show,
  StageConfig,
  StageZoneConfig,
} from '@roboatc/field-model';
import { ProjectOverview, type WorkspacePage } from '../Workspace';
import { AudioTrackPanel } from '../AudioTrackPanel';
import { VideoTrackPanel, type VideoTrackPanelStrings } from '../VideoTrackPanel';
import { ExternalImportPanel, type ExternalImportStrings } from '../ExternalImportPanel';
import type { AudioSyncApi } from '../useAudioSync';
import type { VideoSyncApi } from '../useVideoSync';
import type { Strings } from '../ui-strings';

export interface ProjectSetupSectionProps {
  S: Strings;
  fieldName: string;
  sizeText: string;
  robotCount: number;
  liveCount: number;
  show: Show;
  availableTeams: number[];
  footprintsByRobot: Map<number, RobotFootprint>;
  stage: StageConfig;
  stageZones: StageZoneConfig;
  audioSync: AudioSyncApi;
  videoSync: VideoSyncApi;
  videoPanelStrings: VideoTrackPanelStrings;
  externalImportStrings: ExternalImportStrings;
  tShowSeconds: number;
  locked: boolean;
  onOpenMapDialog: () => void;
  onOpenShowFile: () => void;
  onSaveBundle: () => void;
  onNavigate: (page: WorkspacePage) => void;
  onLoadShowcaseShow: () => void;
  onApplyExternalImport: (imported: ImportedExternalPath) => void;
  /** Wave 2 扩展槽位：紧随项目总览之后（供路线 1 托管模拟面板挂载） */
  afterOverviewSlot?: ReactNode;
  /** Wave 2 扩展槽位：紧随音视频轨面板之后（供路线 3 OSC 输出面板挂载） */
  afterMediaSlot?: ReactNode;
  /** Wave 2 扩展槽位：外部路径热重载面板（供路线 1 零冲突懒挂载） */
  hotReloadSlot?: ReactNode;
  /** Wave 2 扩展槽位：项目准备页底部扩展区 */
  footerSlot?: ReactNode;
}

export function ProjectSetupSection({
  S,
  fieldName,
  sizeText,
  robotCount,
  liveCount,
  show,
  availableTeams,
  footprintsByRobot,
  stage,
  stageZones,
  audioSync,
  videoSync,
  videoPanelStrings,
  externalImportStrings,
  tShowSeconds,
  locked,
  onOpenMapDialog,
  onOpenShowFile,
  onSaveBundle,
  onNavigate,
  onLoadShowcaseShow,
  onApplyExternalImport,
  afterOverviewSlot,
  afterMediaSlot,
  hotReloadSlot,
  footerSlot,
}: ProjectSetupSectionProps): JSX.Element {
  const durationS = show.durationShowUs / 1e6;

  return (
    <>
      <ProjectOverview
        fieldName={fieldName}
        size={sizeText}
        robotCount={robotCount}
        liveCount={liveCount}
        pathCount={show.paths.length}
        duration={durationS}
        audio={audioSync.track.ref ?? ''}
        video={videoSync.track.ref ?? ''}
        locked={locked}
        onAudio={audioSync.setRefText}
        onVideo={videoSync.setRefText}
        onMap={onOpenMapDialog}
        onOpen={onOpenShowFile}
        onSave={onSaveBundle}
        onNavigate={onNavigate}
      />
      {afterOverviewSlot}
      <section
        className="showcase-template-panel"
        data-testid="showcase-template-card"
        aria-label={S.wsShowcaseTitle}
        style={{ maxWidth: 1160, margin: '18px auto 0', padding: '16px 20px' }}
      >
        <div className="showcase-template-head">
          <div className="showcase-template-title">
            <h3>{S.wsShowcaseTitle}</h3>
          </div>
          <button
            type="button"
            className="show-start"
            data-testid="load-showcase-btn"
            disabled={locked}
            title={S.wsShowcaseTip}
            onClick={onLoadShowcaseShow}
          >
            {S.wsShowcaseLoad}
          </button>
        </div>
        <p className="section-note">{S.wsShowcaseHint}</p>
      </section>
      <AudioTrackPanel
        audio={audioSync}
        tShowSeconds={tShowSeconds}
        showDurationS={durationS}
        locked={locked}
      />
      <VideoTrackPanel
        video={videoSync}
        tShowSeconds={tShowSeconds}
        locked={locked}
        strings={videoPanelStrings}
      />
      {afterMediaSlot}
      <ExternalImportPanel
        show={show}
        availableTeams={availableTeams}
        footprintsByRobot={footprintsByRobot}
        stage={stage}
        stageZones={stageZones}
        locked={locked}
        strings={externalImportStrings}
        onApplyImport={onApplyExternalImport}
      />
      {hotReloadSlot}
      {footerSlot}
    </>
  );
}
