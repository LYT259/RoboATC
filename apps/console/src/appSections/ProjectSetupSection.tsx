/**
 * ProjectSetupSection —— ①「项目与舞台」一屏双栏驾驶舱（Wave 2 · Phase B）。
 *
 * 单一归属收口：
 *  - 左栏：场地与四区概要 + 机队/路径/时长指标 + 四要素完备度 KPI + 打开/保存工程；
 *  - 右栏：4 步工作流引导 + 内置 6 机示范剧本一键载入卡片（去开发黑话，保留 `showcase-template-card`/`load-showcase-btn`）。
 *  - 已移除过时 `.ed-av-ref` 假引用框；`ManagedSim` 迁至「机队与联调」、音视频轨与外部导入唯一归属「编排工作室」。
 */
import type { ReactNode } from 'react';
import type { Show, StageZoneConfig } from '@roboatc/field-model';
import {
  ProjectOverview,
  type ProjectFourElementStatus,
  type WorkspacePage,
} from '../Workspace';
import type { Strings } from '../ui-strings';

export interface ProjectSetupSectionProps {
  S: Strings;
  fieldName: string;
  sizeText: string;
  robotCount: number;
  liveCount: number;
  show: Show;
  stageZones: StageZoneConfig;
  audioReady: boolean;
  videoReady: boolean;
  fourIssues: string[];
  perimeterReady: boolean;
  locked: boolean;
  onOpenMapDialog: () => void;
  onEditZones: () => void;
  onOpenShowFile: () => void;
  onSaveBundle: () => void;
  onNavigate: (page: WorkspacePage) => void;
  onLoadShowcaseShow: () => void;
  /** 可选扩展槽位：项目准备页底部扩展区 */
  footerSlot?: ReactNode;
}

export function ProjectSetupSection({
  S,
  fieldName,
  sizeText,
  robotCount,
  liveCount,
  show,
  stageZones,
  audioReady,
  videoReady,
  fourIssues,
  perimeterReady,
  locked,
  onOpenMapDialog,
  onEditZones,
  onOpenShowFile,
  onSaveBundle,
  onNavigate,
  onLoadShowcaseShow,
  footerSlot,
}: ProjectSetupSectionProps): JSX.Element {
  const durationS = show.durationShowUs / 1e6;
  const fourStatus: ProjectFourElementStatus = {
    pathsOk: show.paths.length > 0,
    audioReady,
    videoReady,
    perimeterOk: perimeterReady || (fourIssues.length === 0 && stageZones.zones.length >= 4),
    issueCount: fourIssues.length,
    issues: fourIssues,
  };

  return (
    <div className="project-cockpit">
      <ProjectOverview
        fieldName={fieldName}
        size={sizeText}
        zoneCount={stageZones.zones.length}
        robotCount={robotCount}
        liveCount={liveCount}
        pathCount={show.paths.length}
        duration={durationS}
        fourStatus={fourStatus}
        locked={locked}
        onMap={onOpenMapDialog}
        onEditZones={onEditZones}
        onOpen={onOpenShowFile}
        onSave={onSaveBundle}
        onNavigate={onNavigate}
        rightColumnExtra={(
          <section
            className="showcase-template-panel"
            data-testid="showcase-template-card"
            aria-label={S.wsShowcaseTitle}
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
        )}
      />
      {footerSlot}
    </div>
  );
}
