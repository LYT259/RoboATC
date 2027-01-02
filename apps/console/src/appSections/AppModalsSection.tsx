/**
 * AppModalsSection —— 应用弹窗集合与顶层浮层/AI 侧栏零行为变更抽离切片（路线 4 · 第二轮抽离）。
 *
 * 严格保持原 DOM 归属层级：
 *  - `WorkspaceModalsSection` 位于 `.app-col` 内（安全阶梯确认、解除干测试仪式、文件连接弹窗、诊断包导出弹窗、首启引导）；
 *  - `AppOverlaysSection` 位于 `<main className="app">` 直接子层（AI 暗发布侧栏、`Preferences`、`FieldMapDialog`）。
 */
import { lazy, Suspense } from 'react';
import type { WorkspacePage } from '../Workspace';
import type { RobotState } from '../useRobots';
import type { FieldMapApi } from '../useFieldMap';
import { LADDER_SCALE, type LadderLevel } from '../useLadder';
import { LadderCeremony } from '../LadderCeremony';
import { FirstRunGuide } from '../FirstRunGuide';
import { PreferencesLazy } from '../PreferencesLazy';
import type { Strings } from '../ui-strings';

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
              <button className="show-start" onClick={() => { onConfirmLadderUp(ladderConfirm); onCloseLadderConfirm(); }}>
                {S.ladConfirmYes}
              </button>
              <button onClick={onCloseLadderConfirm}>{S.ladConfirmNo}</button>
            </div>
          </div>
        </div>
      )}
      {ceremonyOpen && <LadderCeremony onDone={onCloseCeremony} />}
      {connectOpen && (
        <div className="prefs-overlay" onClick={onCloseConnect}>
          <div className="prefs-card" role="dialog" aria-modal="true" aria-label={S.mcTitle} onClick={(e) => e.stopPropagation()}>
            <h2>{S.mcTitle}</h2>
            <p className="prefs-hint">{S.mcHint}</p>
            <div className="mc-robot-list">
              {robots.map((r, i) => (
                <div key={r.robot} className="mc-robot-row">
                  <span className={`dot robot-dot-${(i % 6) + 1}`} data-on={r.live} />
                  <span className="mc-robot-name">{String(r.robot % 100).padStart(2, '0')}</span>
                  <span className="mc-robot-state">{r.live ? (r.linked ? 'DS' : 'NT') : '离线'}</span>
                  {r.hardware && <span className="mc-robot-hw">{r.hardware.rioModel}</span>}
                </div>
              ))}
            </div>
            <div className="prefs-options">
              <button className="show-start" onClick={() => { onNavigate('robots'); onCloseConnect(); }}>
                {S.mcManage}
              </button>
              <button onClick={onCloseConnect}>{S.mcCancel}</button>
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
              <button className="show-start" onClick={onExportDiag}>{S.dgExport}</button>
              <button onClick={onCloseDiag}>{S.dgCancel}</button>
            </div>
          </div>
        </div>
      )}
      {firstRun && <FirstRunGuide onClose={onCloseFirstRun} />}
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
      {/* AI 侧栏（2026-08-30 重做:入口纯图标;顶边拖拽把手可上下调整对话区高度,高度记忆）
          2026-09-23 用户指令:界面入口整体撤下（aiFeature 开关）——抽屉与 AiPanel 代码原样保留 */}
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
