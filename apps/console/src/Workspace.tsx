import type { ReactNode } from 'react';
import { useI18n } from './i18n';
import { aiUiEnabled } from './aiFeature';
import { EditIcon, GearIcon, PerformIcon, PreflightIcon, RadioIcon, ReplayIcon, RobotsIcon, SparkIcon } from './NavIcons';

export type WorkspacePage = 'project' | 'robots' | 'edit' | 'checks' | 'perform' | 'review' | 'radio';

export function WorkspaceSidebar({
  page,
  locked,
  replaying,
  liveCount,
  total,
  checksBlocked = false,
  onNavigate,
  onSettings,
  onAssistant,
}: {
  page: WorkspacePage;
  locked: boolean;
  replaying: boolean;
  liveCount: number;
  total: number;
  checksBlocked?: boolean;
  onNavigate: (page: WorkspacePage) => void;
  onSettings: () => void;
  onAssistant?: () => void;
}): JSX.Element {
  const { S } = useI18n();
  const items = [
    { id: 'project', text: S.wsProject, icon: <ProjectIcon /> },
    { id: 'robots', text: S.rvRobots, icon: <RobotsIcon /> },
    { id: 'edit', text: S.wsEdit, icon: <EditIcon /> },
    { id: 'checks', text: S.wsChecks, icon: <PreflightIcon /> },
    { id: 'perform', text: S.wsPerform, icon: <PerformIcon /> },
    { id: 'review', text: S.wsReview, icon: <ReplayIcon /> },
  ] as const;

  return (
    <aside className="workspace-sidebar">
      <div className="workspace-brand">
        <span className="brand-mark"><PerformIcon /></span>
        <div className="brand-text">
          <strong>RoboATC</strong>
          <small>{S.wsWorkflow}</small>
        </div>
      </div>
      <nav className="rail workspace-nav" aria-label={S.wsWorkflow}>
        {items.map((item) => {
          const disabled = (locked && ['project', 'edit', 'review'].includes(item.id)) || (replaying && item.id === 'edit');
          const tooltip = locked && ['project', 'edit', 'review'].includes(item.id)
            ? S.tNoEditDuringShow
            : item.id === 'robots'
              ? `${item.text} (${liveCount}/${total})`
              : item.text;
          return (
            <button
              key={item.id}
              type="button"
              data-testid={`nav-${item.id}`}
              data-badge={item.id === 'robots' ? `${liveCount}/${total}` : undefined}
              data-online={item.id === 'robots' ? (liveCount > 0 ? 'true' : 'false') : undefined}
              className={`rail-btn ${page === item.id ? 'on' : ''} ${item.id === 'edit' ? 'edit-mode-btn' : ''} ${item.id === 'checks' ? 'preflight-btn' : ''}`}
              aria-current={page === item.id ? 'page' : undefined}
              aria-label={item.text}
              disabled={disabled}
              title={tooltip}
              onClick={() => onNavigate(item.id)}
            >
              {item.icon}
              <span className="rail-label">{item.text}</span>
              {item.id === 'checks' && (
                <span
                  className={`rail-status-dot ${checksBlocked ? 'is-blocked' : 'is-ready'}`}
                  data-testid="nav-checks-dot"
                  data-blocked={checksBlocked ? 'true' : 'false'}
                  aria-hidden="true"
                />
              )}
            </button>
          );
        })}
      </nav>
      <div className="workspace-sidebar-bottom">
        <p className="sidebar-caption">{S.wsResources}</p>
        {/* AI 助手入口受 aiFeature 开关控制（默认关闭，代码保留） */}
        {aiUiEnabled() && (
          <button
            type="button"
            className="sidebar-tool ai-entry"
            aria-label={S.aiPanel}
            title={S.aiPanel}
            onClick={onAssistant}
          >
            <SparkIcon />
            <span className="sidebar-tool-label">{S.aiPanel}</span>
          </button>
        )}
        <button
          type="button"
          className={`sidebar-tool radio-entry ${page === 'radio' ? 'on' : ''}`}
          aria-current={page === 'radio' ? 'page' : undefined}
          aria-label={S.wsRadio}
          disabled={locked}
          title={locked ? S.tNoEditDuringShow : S.wsRadio}
          onClick={() => onNavigate('radio')}
        >
          <RadioIcon />
          <span className="sidebar-tool-label">{S.wsRadio}</span>
        </button>
        <button
          type="button"
          className="sidebar-tool prefs-btn"
          aria-label={S.prefs}
          title={`${S.prefs} (⌘,)`}
          onClick={onSettings}
        >
          <GearIcon />
          <span className="sidebar-tool-label">{S.prefs}</span>
          <kbd>⌘,</kbd>
        </button>
        <div className="sidebar-fleet" title={`${S.wsFleet}: ${liveCount} / ${total}`}>
          <span className="connection-dot" data-connected={liveCount > 0} />
          <span className="sidebar-fleet-label">{S.wsFleet}</span>
          <b>{liveCount} / {total}</b>
        </div>
      </div>
    </aside>
  );
}

function ProjectIcon(): JSX.Element {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v10H3z" />
      <path d="M3 10h18" />
    </svg>
  );
}

export interface ProjectFourElementStatus {
  pathsOk: boolean;
  audioReady: boolean;
  videoReady: boolean;
  perimeterOk: boolean;
  issueCount: number;
  issues: string[];
}

export function ProjectOverview({
  fieldName,
  size,
  zoneCount = 4,
  robotCount,
  liveCount,
  pathCount,
  duration,
  fourStatus,
  locked,
  onMap,
  onEditZones,
  onOpen,
  onSave,
  onNavigate,
  rightColumnExtra,
}: {
  fieldName: string;
  size: string;
  zoneCount?: number;
  robotCount: number;
  liveCount: number;
  pathCount: number;
  duration: number;
  fourStatus?: ProjectFourElementStatus;
  locked: boolean;
  onMap: () => void;
  onEditZones?: () => void;
  onOpen: () => void;
  onSave: () => void;
  onNavigate: (page: WorkspacePage) => void;
  rightColumnExtra?: ReactNode;
}): JSX.Element {
  const { S } = useI18n();
  const steps = [
    [S.wsStepStage, `${fieldName} · ${S.wsZonesSummary(zoneCount)}`, onMap],
    [S.wsStepRobots, `${liveCount} / ${robotCount} ${S.wsOnline}`, () => onNavigate('robots')],
    [S.wsStepEdit, `${pathCount} · ${duration.toFixed(1)} s`, () => onNavigate('edit')],
    [S.wsStepCheck, S.wsToChecks, () => onNavigate('checks')],
  ] as const;

  return (
    <div className="project-overview">
      <section className="project-summary">
        <div className="project-summary-top">
          <div>
            <p className="eyebrow">{S.wsStage}</p>
            <h2>{fieldName}</h2>
            <p className="project-subtitle">
              {size} · {S.wsZonesSummary(zoneCount)}
            </p>
          </div>
          <div className="project-stage-btns">
            {onEditZones && (
              <button type="button" onClick={onEditZones} disabled={locked}>
                {S.wsEditZones}
              </button>
            )}
            <button type="button" onClick={onMap} disabled={locked}>
              {S.fmManage}
            </button>
          </div>
        </div>
        <dl className="project-metrics">
          <div>
            <dt>{S.wsFleet}</dt>
            <dd>
              {liveCount}
              <small> / {robotCount}</small>
            </dd>
          </div>
          <div>
            <dt>{S.wsPaths}</dt>
            <dd>{pathCount}</dd>
          </div>
          <div>
            <dt>{S.wsDuration}</dt>
            <dd>
              {duration.toFixed(1)}
              <small> s</small>
            </dd>
          </div>
        </dl>
        {fourStatus && (
          <div
            className="project-four-kpi"
            data-testid="project-four-kpi"
            data-valid={fourStatus.issueCount === 0 ? 'true' : 'false'}
          >
            <div className="project-four-head">
              <span>{S.wsFourElements}</span>
              <span className={fourStatus.issueCount === 0 ? 'stat-ok' : 'warn-text'}>
                {fourStatus.issueCount === 0 ? S.wsFourReady : S.pfFourMissing(fourStatus.issueCount)}
              </span>
            </div>
            <div className="project-four-pills">
              <span className={`four-pill ${fourStatus.pathsOk ? 'is-ok' : 'is-bad'}`}>
                {fourStatus.pathsOk ? '✓' : '✗'} {S.wsPaths}
              </span>
              <span className={`four-pill ${fourStatus.audioReady ? 'is-ok' : 'is-muted'}`}>
                {fourStatus.audioReady ? '✓' : '·'} {S.edInspectorAudio}
              </span>
              <span className={`four-pill ${fourStatus.videoReady ? 'is-ok' : 'is-muted'}`}>
                {fourStatus.videoReady ? '✓' : '·'} {S.edInspectorVideo}
              </span>
              <span className={`four-pill ${fourStatus.perimeterOk ? 'is-ok' : 'is-bad'}`}>
                {fourStatus.perimeterOk ? '✓' : '✗'} {S.view3dPerimeter}
              </span>
            </div>
          </div>
        )}
        <div className="project-actions">
          <button type="button" className="show-start" disabled={locked} onClick={() => onNavigate('edit')}>
            <EditIcon />
            {S.wsToEdit}
          </button>
          <button type="button" onClick={onOpen} disabled={locked}>
            {S.wsOpen}
          </button>
          <button type="button" onClick={onSave}>
            {S.wsSave}
          </button>
        </div>
      </section>
      <div className="project-right-col">
        <section className="project-steps">
          <h2>{S.wsSteps}</h2>
          <ol>
            {steps.map(([label, detail, action], index) => (
              <li key={label}>
                <button type="button" onClick={action} disabled={locked && index < 3}>
                  <span className="step-number">{index + 1}</span>
                  <span>
                    <strong>{label}</strong>
                    <small>{detail}</small>
                  </span>
                  <span className="step-arrow" aria-hidden="true">›</span>
                </button>
              </li>
            ))}
          </ol>
          <p className="section-note">{S.wsReadyHint}</p>
        </section>
        {rightColumnExtra}
      </div>
    </div>
  );
}
