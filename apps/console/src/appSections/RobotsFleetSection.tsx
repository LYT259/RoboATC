/**
 * RobotsFleetSection —— ②「机队与联调」三子页签中枢（Wave 2 · Phase B）。
 *
 * 子页签单一归属：
 *  - `fleet`（默认）：机队增删、保留真机目标的「连接全部」+「全部切模拟」、`backends.error` 显式告警、
 *    `formatRobotLabel(team)` 真机队号展示、实测外廓 `footprintsByRobot` 查看与微调、一键跳刷 Radio、
 *    以及单机解急停安全门禁（全局急停锁存期禁解 + 两步人工确认）；
 *  - `sim`：挂载常驻 `ManagedSimPanelLazy`（`embedded`）；
 *  - `diag`：挂载 `TelemetryTable` + `LinkQualityPanelLazy` + `TopicBrowserPanelLazy` + 置顶 `MechanismChart`
 *    （已彻底移除过时的重复旧版 `<TopicBrowser />`）。
 */
import { useEffect, useState, type ReactNode } from 'react';
import { DEFAULT_FOOTPRINT, type RobotFootprint } from '@roboatc/field-model';
import type { MultiDsRobotStatus } from '@roboatc/show-protocol';
import type { WorkspacePage } from '../Workspace';
import type { RobotState } from '../useRobots';
import type { MultiDsCommand } from '../useMultiDs';
import type { BackendState } from '../useBackends';
import {
  MAX_ROBOTS,
  defaultRealRobotHost,
  resolveRobotTarget,
  saveTargets,
  type RobotTarget,
} from '../robotRegistry';
import { formatRobotLabel } from '../robotLabel';
import { TelemetryTable } from '../PreflightPanel';
import type { SavedRadioRecord } from '../radioProfile';
import type { Strings } from '../ui-strings';

export type RobotsSubTab = 'fleet' | 'sim' | 'diag';

export function dsStateText(
  ds: MultiDsRobotStatus | undefined,
  ntLive: boolean,
  showState: string | undefined,
  S: Strings,
): string {
  if (!ds) return S.stMultiDsNotConn;
  if (ds.state === 'estopped') return S.stEstop;
  if (!ds.linked) return S.stOffline;
  if (ds.state !== 'enabled') return S.stNotEnabled;
  switch (showState) {
    case 'running': return ntLive ? S.stMoving : S.stRunNoData;
    case 'held': return S.stHolding;
    case 'stopped': return S.stShowEnded;
    case 'armed': return S.stArmed;
    default: return S.stEnabled;
  }
}

function RioChipIcon(): JSX.Element {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="6" y="6" width="12" height="12" rx="2" />
      <path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4" />
    </svg>
  );
}

export interface RobotsFleetSectionProps {
  S: Strings;
  activeTab: RobotsSubTab;
  onTabChange: (tab: RobotsSubTab) => void;
  activeRobots: number[];
  robots: RobotState[];
  enabled: number[];
  targets: Record<number, RobotTarget>;
  dsMap: Map<number, MultiDsRobotStatus>;
  backends: {
    available: boolean;
    backends: BackendState[];
    toggle: (which: string) => void;
    error: string | null;
    clearError: () => void;
  };
  customTeam: string;
  onCustomTeamChange: (val: string) => void;
  onAddRobot: (team?: number) => void;
  onRemoveRobot: (team: number) => void;
  onTargetsChange: (next: Record<number, RobotTarget>) => void;
  onEnabledChange: (next: number[] | ((prev: number[]) => number[])) => void;
  onConnectAll: () => void;
  onSwitchAllToSim: () => void;
  footprintsByRobot: Map<number, RobotFootprint>;
  onUpdateFootprint: (team: number, footprint: RobotFootprint) => void;
  showRunning: boolean;
  anyRobotEnabled: boolean;
  dryTest: boolean;
  globalEstopLatched: boolean;
  radioProfiles: Record<number, SavedRadioRecord>;
  onOpenRadioFlasher: (team: number) => void;
  onSendMultiDs: (cmd: MultiDsCommand) => void;
  onNavigate?: (page: WorkspacePage) => void;
  /** 子页签「托管模拟」槽位 */
  managedSimSlot?: ReactNode;
  /** 子页签「链路与诊断」链路质量面板槽位 */
  linkQualitySlot?: ReactNode;
  /** 子页签「链路与诊断」Topic 浏览器与置顶曲线槽位 */
  topicBrowserSlot?: ReactNode;
}

export function RobotsFleetSection({
  S,
  activeTab,
  onTabChange,
  activeRobots,
  robots,
  enabled,
  targets,
  dsMap,
  backends,
  customTeam,
  onCustomTeamChange,
  onAddRobot,
  onRemoveRobot,
  onTargetsChange,
  onEnabledChange,
  onConnectAll,
  onSwitchAllToSim,
  footprintsByRobot,
  onUpdateFootprint,
  showRunning,
  anyRobotEnabled,
  dryTest,
  globalEstopLatched,
  radioProfiles,
  onOpenRadioFlasher,
  onSendMultiDs,
  managedSimSlot,
  linkQualitySlot,
  topicBrowserSlot,
}: RobotsFleetSectionProps): JSX.Element {
  const [confirmClearTeam, setConfirmClearTeam] = useState<number | null>(null);
  const [editingFpTeam, setEditingFpTeam] = useState<number | null>(null);

  useEffect(() => {
    if (confirmClearTeam === null) return;
    if (globalEstopLatched) {
      setConfirmClearTeam(null);
      return;
    }
    const timer = setTimeout(() => setConfirmClearTeam(null), 5000);
    return () => clearTimeout(timer);
  }, [confirmClearTeam, globalEstopLatched]);

  const liveCount = robots.filter((r) => r.live).length;

  return (
    <section className="panel robots-panel">
      <div className="robots-subtabs" role="tablist" aria-label={S.rmTitle}>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'fleet'}
          data-testid="robots-tab-fleet"
          className={`robots-subtab ${activeTab === 'fleet' ? 'is-active' : ''}`}
          onClick={() => onTabChange('fleet')}
        >
          <span>{S.robotsTabFleet}</span>
          <span className="subtab-pill">{liveCount}/{activeRobots.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'sim'}
          data-testid="robots-tab-sim"
          className={`robots-subtab ${activeTab === 'sim' ? 'is-active' : ''}`}
          onClick={() => onTabChange('sim')}
        >
          {S.robotsTabSim}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'diag'}
          data-testid="robots-tab-diag"
          className={`robots-subtab ${activeTab === 'diag' ? 'is-active' : ''}`}
          onClick={() => onTabChange('diag')}
        >
          {S.robotsTabDiag}
        </button>
      </div>

      {backends.error && (
        <div className="backend-error-banner" role="alert" data-testid="backend-error-banner">
          <span>{S.rmBackendError(backends.error)}</span>
          <button type="button" onClick={backends.clearError}>
            {S.rioLogDismissErrorBtn}
          </button>
        </div>
      )}

      {activeTab === 'fleet' && (
        <div role="tabpanel" aria-label={S.robotsTabFleet} className="robots-fleet-pane">
          <div className="robots-mgmt">
            <b className="rm-title">{S.rmTitle}</b>
            <span className="rm-count">{S.rmCount(activeRobots.length, MAX_ROBOTS)}</span>
            {backends.available && backends.backends.map((b) => (
              <span key={b.which} className="backend-pill">
                <span className="dot" data-on={b.running} style={{ color: 'var(--c5)' }} />
                {b.which === 'sim' ? S.simLabel : b.which === 'radio' ? S.wsRadio : S.multidsLabel}
                {b.running && <span className="backend-uptime">{b.uptimeSecs}s</span>}
                <button type="button" onClick={() => backends.toggle(b.which)}>{b.running ? S.stop : S.start}</button>
              </span>
            ))}
            <span className="spacer" />
            <input
              className="rm-team-input"
              type="number"
              min="1"
              max="99999"
              placeholder={S.rmTeamPh}
              value={customTeam}
              onChange={(e) => onCustomTeamChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') { onAddRobot(Number(customTeam)); onCustomTeamChange(''); }
              }}
              aria-label={S.rmTeamPh}
            />
            <button
              type="button"
              className="rm-add"
              disabled={activeRobots.length >= MAX_ROBOTS || !customTeam || activeRobots.includes(Number(customTeam))}
              title={activeRobots.length >= MAX_ROBOTS ? S.rmMax : S.rmAddTip}
              onClick={() => { onAddRobot(Number(customTeam)); onCustomTeamChange(''); }}
            >
              ＋ {S.rmAdd}
            </button>
            <button
              type="button"
              className="rm-connect-all"
              disabled={enabled.length === activeRobots.length && activeRobots.length > 0}
              title={S.rmConnectAllTip}
              onClick={onConnectAll}
            >
              {S.rmConnectAll}
            </button>
            <button
              type="button"
              className="rm-switch-sim"
              data-testid="rm-switch-all-sim"
              disabled={showRunning || activeRobots.length === 0}
              title={S.rmSwitchAllSimTip}
              onClick={onSwitchAllToSim}
            >
              {S.rmSwitchAllSim}
            </button>
            <button type="button" disabled={enabled.length === 0} onClick={() => onEnabledChange([])}>
              {S.rmDisconnectAll}
            </button>
          </div>
          <div className="fleet">
            {robots.map((r, i) => {
              const ds = dsMap.get(r.robot);
              const tgt = resolveRobotTarget(r.robot, targets[r.robot]);
              const fp = footprintsByRobot.get(r.robot) ?? DEFAULT_FOOTPRINT;
              const isConfirmingClear = confirmClearTeam === r.robot;
              const isEditingFp = editingFpTeam === r.robot;
              return (
                <div key={r.robot} className={`robot-card ${r.live ? '' : 'offline'}`} data-live={r.live}>
                  <button
                    type="button"
                    className="card-remove"
                    title={S.rmRemove}
                    disabled={showRunning || activeRobots.length <= 1}
                    onClick={() => onRemoveRobot(r.robot)}
                  >
                    ✕
                  </button>
                  <div className="card-row-top">
                    <span className={`dot robot-dot-${(i % 6) + 1}`} data-on={r.live} />
                    <span className="card-team">{formatRobotLabel(r.robot)}</span>
                    <span className={`card-state ${ds?.state === 'estopped' ? 'estop' : ''}`}>
                      {dsStateText(ds, r.live, r.health?.showState, S)}
                    </span>
                    {r.rttMs > 0 && <span className="card-rtt" title="NT RTT">{r.rttMs.toFixed(0)}ms</span>}
                    <span
                      className="card-hw"
                      title={r.hardware ? `${S.hwRio(r.hardware.rioModel)} · ${S.hwImage(r.hardware.rioImage)}` : S.hwUnknown}
                    >
                      {r.hardware ? (
                        <>
                          <RioChipIcon />
                          <span>{r.hardware.rioModel.includes('2') ? 'RIO2' : 'RIO1'}</span>
                        </>
                      ) : ''}
                    </span>
                    {radioProfiles[r.robot] && (
                      <span className="card-radio-tag" title={S.hwRadio(radioProfiles[r.robot]!.label)}>
                        {radioProfiles[r.robot]!.label}
                      </span>
                    )}
                    <button
                      type="button"
                      className="rf-inline-btn"
                      disabled={showRunning || anyRobotEnabled}
                      title={showRunning || anyRobotEnabled ? S.rfLockedNotice : S.rmFlashRadio}
                      onClick={() => onOpenRadioFlasher(r.robot)}
                    >
                      {S.rmFlashRadio}
                    </button>
                    <span className={`card-batt ${ds?.linked && ds.batteryVolts < 11 ? 'batt-critical' : ds?.linked && ds.batteryVolts < 11.5 ? 'batt-warn' : ''}`}>
                      {ds?.linked ? `${ds.batteryVolts.toFixed(1)}V` : ''}
                    </span>
                  </div>
                  <div className="card-row-meta">
                    <span className="card-footprint-tag" data-testid={`robot-footprint-${r.robot}`}>
                      {S.rmFootprint}: {fp.lengthM.toFixed(2)}×{fp.widthM.toFixed(2)}m
                    </span>
                    <button
                      type="button"
                      className="card-fp-toggle"
                      disabled={showRunning}
                      onClick={() => setEditingFpTeam(isEditingFp ? null : r.robot)}
                    >
                      {S.rmFootprintEdit}
                    </button>
                  </div>
                  {isEditingFp && (
                    <div className="card-fp-editor" data-testid={`robot-footprint-editor-${r.robot}`}>
                      <label>
                        {S.rmFootprintLen}
                        <input
                          type="number"
                          min={0.15}
                          max={3.0}
                          step={0.02}
                          value={fp.lengthM}
                          disabled={showRunning}
                          onChange={(e) => {
                            const v = Number(e.target.value);
                            if (Number.isFinite(v)) onUpdateFootprint(r.robot, { lengthM: v, widthM: fp.widthM });
                          }}
                        />
                      </label>
                      <label>
                        {S.rmFootprintWid}
                        <input
                          type="number"
                          min={0.15}
                          max={3.0}
                          step={0.02}
                          value={fp.widthM}
                          disabled={showRunning}
                          onChange={(e) => {
                            const v = Number(e.target.value);
                            if (Number.isFinite(v)) onUpdateFootprint(r.robot, { lengthM: fp.lengthM, widthM: v });
                          }}
                        />
                      </label>
                    </div>
                  )}
                  {r.live ? (
                    <div className="card-row-btns">
                      {ds?.state === 'estopped' ? (
                        <button
                          type="button"
                          className={isConfirmingClear ? 'show-start' : ''}
                          data-testid={`robot-clear-estop-${r.robot}`}
                          data-confirm-step={isConfirmingClear ? '2' : '1'}
                          disabled={globalEstopLatched}
                          title={globalEstopLatched ? S.rmClearEstopBlocked : S.clearEstop}
                          onClick={() => {
                            if (globalEstopLatched) return;
                            if (!isConfirmingClear) {
                              setConfirmClearTeam(r.robot);
                              return;
                            }
                            setConfirmClearTeam(null);
                            onSendMultiDs({ type: 'clearEstop', team: r.robot });
                          }}
                        >
                          {isConfirmingClear ? S.rmClearEstopConfirm : S.clearEstop}
                        </button>
                      ) : (
                        <>
                          <button
                            type="button"
                            disabled={(dryTest || globalEstopLatched) && ds?.state !== 'enabled'}
                            title={dryTest && ds?.state !== 'enabled' ? S.dryReason : undefined}
                            onClick={() => onSendMultiDs({ type: ds?.state === 'enabled' ? 'disable' : 'enable', team: r.robot })}
                          >
                            {ds?.state === 'enabled' ? S.disable : S.enable}
                          </button>
                          <button type="button" className="estop-btn" onClick={() => onSendMultiDs({ type: 'estop', team: r.robot })}>
                            <span className="estop-symbol" aria-hidden="true" />
                            {S.estop}
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        className="card-disconnect"
                        title={S.rmDisconnect}
                        onClick={() => onEnabledChange((e) => e.filter((tt) => tt !== r.robot))}
                      >
                        {S.rmDisconnect}
                      </button>
                    </div>
                  ) : (
                    <div className="card-row-conn">
                      <select
                        className="conn-target"
                        value={tgt.kind}
                        disabled={r.linked}
                        onChange={(e) => {
                          const kind = e.target.value;
                          const next = { ...targets };
                          next[r.robot] = kind === 'real'
                            ? { kind: 'real', host: defaultRealRobotHost(r.robot), port: 5810 }
                            : { kind: 'sim' };
                          onTargetsChange(next);
                          saveTargets(next);
                        }}
                        aria-label={S.rmTarget}
                      >
                        <option value="sim">{S.rmSim}</option>
                        <option value="real">{S.rmReal}</option>
                      </select>
                      {tgt.kind === 'real' && (
                        <input
                          className="conn-host"
                          type="text"
                          placeholder={S.rmHostPh}
                          value={tgt.host}
                          disabled={r.linked}
                          onChange={(e) => {
                            const cur = targets[r.robot];
                            const next = { ...targets };
                            next[r.robot] = {
                              kind: 'real',
                              host: e.target.value.trim(),
                              port: cur?.kind === 'real' ? cur.port : 5810,
                            };
                            onTargetsChange(next);
                            saveTargets(next);
                          }}
                        />
                      )}
                      {r.linked ? (
                        <button
                          type="button"
                          className="card-disconnect"
                          onClick={() => onEnabledChange((e) => e.filter((tt) => tt !== r.robot))}
                        >
                          {S.rmDisconnect}
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="show-start card-connect"
                          disabled={tgt.kind === 'real' && !tgt.host}
                          onClick={() => onEnabledChange((e) => [...e, r.robot])}
                        >
                          {S.rmConnect}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {activeTab === 'sim' && (
        <div role="tabpanel" aria-label={S.robotsTabSim} className="robots-sim-pane">
          {managedSimSlot}
        </div>
      )}

      {activeTab === 'diag' && (
        <div role="tabpanel" aria-label={S.robotsTabDiag} className="robots-diag-pane">
          <TelemetryTable robots={robots} dsMap={dsMap} />
          {linkQualitySlot}
          {topicBrowserSlot}
        </div>
      )}
    </section>
  );
}
