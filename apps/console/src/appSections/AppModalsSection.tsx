/**
 * AppModalsSection —— 应用弹窗集合与顶层浮层/AI 侧栏切片（Wave 2 · Phase B）。
 *
 * 严格保持原 DOM 归属层级，全部低频弹窗与侧栏按需懒加载：
 *  - `WorkspaceModalsSection` 位于 `.app-col` 内（安全阶梯确认、解除干测试仪式、文件连接弹窗、诊断包导出弹窗、非阻塞排练笔记弹层、首启引导）；
 *  - `AppOverlaysSection` 位于 `<main className="app">` 直接子层（AI 暗发布侧栏、`PreferencesLazy`、`FieldMapDialogLazy`）。
 */
import { lazy, Suspense } from 'react';
import type { WorkspacePage } from '../Workspace';
import type { RobotState } from '../useRobots';
import type { FieldMapApi } from '../useFieldMap';
import { LADDER_SCALE, type LadderLevel } from '../useLadder';
import { formatRobotLabel } from '../robotLabel';
import { PreferencesLazy } from '../PreferencesLazy';
import type { Strings } from '../ui-strings';

const LadderCeremonyLazy = lazy(() =>
  import('../LadderCeremony').then((m) => ({ default: m.LadderCeremony })),
);
const FirstRunGuideLazy = lazy(() =>
  import('../FirstRunGuide').then((m) => ({ default: m.FirstRunGuide })),
);
const AiPanelLazy = lazy(() =>
  import('../AiPanel').then((m) => ({ default: m.AiPanel })),
);
const FieldMapDialogLazy = lazy(() =>
  import('../FieldMapDialog').then((m) => ({ default: m.FieldMapDialog })),
);

export interface WorkspaceModalsSectionProps {
  S: Strings;
  ladderConfirm: LadderLevel | null;
  onConfirmLadderUp: (level: LadderLevel) => void;
  onCloseLadderConfirm: () => void;
  ceremonyOpen: boolean;
  onCloseCeremony: () => void;
  connectOpen: boolean;
  robots: RobotState[];
  onNavigate: (page: WorkspacePage) => void;
  onCloseConnect: () => void;
  diagOpen: boolean;
  diagNote: string;
  onDiagNoteChange: (note: string) => void;
  diagMsg: string | null;
  onExportDiag: () => void;
  onCloseDiag: () => void;
  noteOpen?: boolean;
  noteDraft?: string;
  noteTimeS?: number;
  onNoteDraftChange?: (text: string) => void;
  onSubmitNote?: () => void;
  onCloseNote?: () => void;
  firstRun: boolean;
  onCloseFirstRun: () => void;
}

export function WorkspaceModalsSection({
  S,
  ladderConfirm,
  onConfirmLadderUp,
  onCloseLadderConfirm,
  ceremonyOpen,
  onCloseCeremony,
  connectOpen,
  robots,
  onNavigate,
  onCloseConnect,
  diagOpen,
  diagNote,
  onDiagNoteChange,
  diagMsg,
  onExportDiag,
  onCloseDiag,
  noteOpen = false,
  noteDraft = '',
  noteTimeS = 0,
  onNoteDraftChange,
  onSubmitNote,
  onCloseNote,
  firstRun,
  onCloseFirstRun,
}: WorkspaceModalsSectionProps): JSX.Element {
  return (
    <>
      {ladderConfirm && (
        <div className="prefs-overlay" onClick={onCloseLadderConfirm}>
          <div className="prefs-card" role="dialog" aria-modal="true" aria-label={S.ladConfirmTitle} onClick={(e) => e.stopPropagation()}>
            <h2>{S.ladConfirmTitle}</h2>
            <p className="prefs-hint">{S.ladConfirmBody(ladderConfirm, Math.round(LADDER_SCALE[ladderConfirm] * 100))}</p>
            <div className="prefs-options">
              <button type="button" className="show-start" onClick={() => { onConfirmLadderUp(ladderConfirm); onCloseLadderConfirm(); }}>
                {S.ladConfirmYes}
              </button>
              <button type="button" onClick={onCloseLadderConfirm}>{S.ladConfirmNo}</button>
            </div>
          </div>
        </div>
      )}
      {ceremonyOpen && (
        <Suspense fallback={null}>
          <LadderCeremonyLazy onDone={onCloseCeremony} />
        </Suspense>
      )}
      {connectOpen && (
        <div className="prefs-overlay" onClick={onCloseConnect}>
          <div className="prefs-card" role="dialog" aria-modal="true" aria-label={S.mcTitle} onClick={(e) => e.stopPropagation()}>
            <h2>{S.mcTitle}</h2>
            <p className="prefs-hint">{S.mcHint}</p>
            <div className="mc-robot-list">
              {robots.map((r, i) => (
                <div key={r.robot} className="mc-robot-row">
                  <span className={`dot robot-dot-${(i % 6) + 1}`} data-on={r.live} />
                  <span className="mc-robot-name">{formatRobotLabel(r.robot)}</span>
                  <span className="mc-robot-state">{r.live ? (r.linked ? 'DS' : 'NT') : S.mcOffline}</span>
                  {r.hardware && <span className="mc-robot-hw">{r.hardware.rioModel}</span>}
                </div>
              ))}
            </div>
            <div className="prefs-options">
              <button type="button" className="show-start" onClick={() => { onNavigate('robots'); onCloseConnect(); }}>
                {S.mcManage}
              </button>
              <button type="button" onClick={onCloseConnect}>{S.mcCancel}</button>
            </div>
          </div>
        </div>
      )}
      {diagOpen && (
        <div className="prefs-overlay" onClick={onCloseDiag}>
          <div className="prefs-card" role="dialog" aria-modal="true" aria-label={S.dgTitle} onClick={(e) => e.stopPropagation()}>
            <h2>{S.dgTitle}</h2>
            <p className="ai-cfg-label">{S.dgNoteLabel}</p>
            <textarea
              className="dg-note"
              value={diagNote}
              onChange={(e) => onDiagNoteChange(e.target.value)}
              placeholder={S.dgNotePh}
              rows={3}
            />
            <p className="prefs-hint dim">{S.dgScope}</p>
            {diagMsg && <p className={`prefs-hint ${diagMsg === S.dgDone ? 'stat-ok' : 'stat-bad'}`}>{diagMsg}</p>}
            <div className="prefs-options">
              <button type="button" className="show-start" onClick={onExportDiag}>{S.dgExport}</button>
              <button type="button" onClick={onCloseDiag}>{S.dgCancel}</button>
            </div>
          </div>
        </div>
      )}
      {noteOpen && onCloseNote && (
        <div className="prefs-overlay" data-testid="rehearsal-note-overlay" onClick={onCloseNote}>
          <div
            className="prefs-card note-popover-card"
            role="dialog"
            aria-modal="true"
            aria-label={S.notePrompt}
            onClick={(e) => e.stopPropagation()}
          >
            <h2>{S.notePrompt} ({noteTimeS.toFixed(1)}s)</h2>
            <input
              type="text"
              className="note-popover-input"
              data-testid="rehearsal-note-input"
              autoFocus
              value={noteDraft}
              placeholder={S.notePlaceholder}
              onChange={(e) => onNoteDraftChange?.(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  onSubmitNote?.();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  onCloseNote();
                }
              }}
            />
            <div className="prefs-options">
              <button type="button" className="show-start" data-testid="rehearsal-note-save" onClick={onSubmitNote}>
                {S.noteSave}
              </button>
              <button type="button" onClick={onCloseNote}>{S.dgCancel}</button>
            </div>
          </div>
        </div>
      )}
      {firstRun && (
        <Suspense fallback={null}>
          <FirstRunGuideLazy onClose={onCloseFirstRun} />
        </Suspense>
      )}
    </>
  );
}

export interface AppAiContext {
  showPhase: string;
  showMode: boolean;
  onModifyPath: (robot: number, idx: number, xM: number, yM: number) => string | null;
  onQueryState: () => string;
  onQueryRobot: (robot: number) => string;
  onExportPath: (robot: number, fmt: string) => string | null;
  onCheckCollision: () => string;
  onGenerateFormation: (kind: string, durationS: number) => string | null;
  onGoHome: () => string | null;
  onPreflight: () => string;
  onSmoothPath: (robot: number) => string | null;
  workspaceSummary: {
    pathCount: number;
    totalWaypoints: number;
    violations: number;
    showDuration: number;
    robotList: number[];
  };
}

export interface AppOverlaysSectionProps {
  S: Strings;
  aiUiOnStage: boolean;
  aiOpen: boolean;
  aiPanelH: number | null;
  onAiPanelHChange: (h: number) => void;
  aiCtx: AppAiContext;
  onCloseAi: () => void;
  fieldMap: FieldMapApi;
  prefsOpen: boolean;
  updateBlocked: boolean;
  onClosePrefs: () => void;
  onRequestDryTestOff: () => void;
  mapDlgOpen: boolean;
  onCloseMapDlg: () => void;
}

export function AppOverlaysSection({
  S,
  aiUiOnStage,
  aiOpen,
  aiPanelH,
  onAiPanelHChange,
  aiCtx,
  onCloseAi,
  fieldMap,
  prefsOpen,
  updateBlocked,
  onClosePrefs,
  onRequestDryTestOff,
  mapDlgOpen,
  onCloseMapDlg,
}: AppOverlaysSectionProps): JSX.Element {
  return (
    <>
      {/* AI 侧栏（默认通过 aiFeature 开关关闭，代码原样按需懒加载保留） */}
      {aiUiOnStage && aiOpen && (
        <aside
          className="ai-drawer"
          role="dialog"
          aria-label={S.aiPanel}
          style={aiPanelH ? { height: aiPanelH } : undefined}
        >
          <div
            className="ai-resize"
            role="separator"
            aria-orientation="horizontal"
            title={S.aiPanel}
            onPointerDown={(e) => {
              e.preventDefault();
              (e.target as HTMLElement).setPointerCapture(e.pointerId);
            }}
            onPointerMove={(e) => {
              if (e.buttons !== 1) return;
              const h = Math.min(window.innerHeight, Math.max(280, window.innerHeight - e.clientY));
              onAiPanelHChange(h);
            }}
            onPointerUp={() => {
              try { localStorage.setItem('roboatc.ai.panelH', String(aiPanelH ?? window.innerHeight)); } catch { /* */ }
            }}
          >
            <span className="ai-resize-grip" />
          </div>
          <Suspense fallback={null}>
            <AiPanelLazy ctx={aiCtx} onClose={onCloseAi} />
          </Suspense>
        </aside>
      )}
      <PreferencesLazy
        fieldMap={fieldMap}
        open={prefsOpen}
        updateBlocked={updateBlocked}
        onClose={onClosePrefs}
        onRequestDryTestOff={onRequestDryTestOff}
      />
      {mapDlgOpen && (
        <Suspense fallback={null}>
          <FieldMapDialogLazy fieldMap={fieldMap} open={mapDlgOpen} onClose={onCloseMapDlg} />
        </Suspense>
      )}
    </>
  );
}
