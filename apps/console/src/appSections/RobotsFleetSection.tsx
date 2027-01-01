/**
 * RobotsFleetSection —— 「机器」视图机队管理与单机使能/急停操作面（路线 4 · 第二轮抽离）。
 *
 * 100% 保持原 `App.tsx` `<section className="panel robots-panel">` 的 DOM 结构、className、
 * `data-live`、干测试锁与急停联锁禁能门禁、单台 Radio 一键刷写跳转锁定与真机/仿真连接目标切换。
 */
import type { MultiDsRobotStatus } from '@roboatc/show-protocol';
import type { WorkspacePage } from '../Workspace';
import type { RobotState } from '../useRobots';
import type { MultiDsCommand } from '../useMultiDs';
import type { BackendState } from '../useBackends';
import { MAX_ROBOTS, saveTargets, type RobotTarget } from '../robotRegistry';
import type { SavedRadioRecord } from '../radioProfile';
import type { Strings } from '../ui-strings';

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
  // DS 已使能：细分演出层
  switch (showState) {
    case 'running': return ntLive ? S.stMoving : S.stRunNoData;
    case 'held': return S.stHolding;
    case 'stopped': return S.stShowEnded;
    case 'armed': return S.stArmed;
    default: return S.stEnabled;
  }
}

export interface RobotsFleetSectionProps {
  S: Strings;
  activeRobots: number[];
  robots: RobotState[];
  enabled: number[];
  targets: Record<number, RobotTarget>;
  dsMap: Map<number, MultiDsRobotStatus>;
  backends: { available: boolean; backends: BackendState[]; toggle: (which: string) => void };
  customTeam: string;
  onCustomTeamChange: (val: string) => void;
  onAddRobot: (team?: number) => void;
  onRemoveRobot: (team: number) => void;
  onTargetsChange: (next: Record<number, RobotTarget>) => void;
  onEnabledChange: (next: number[] | ((prev: number[]) => number[])) => void;
  showRunning: boolean;
  anyRobotEnabled: boolean;
  dryTest: boolean;
  globalEstopLatched: boolean;
  radioProfiles: Record<number, SavedRadioRecord>;
  onOpenRadioFlasher: (team: number) => void;
  onSendMultiDs: (cmd: MultiDsCommand) => void;
  onNavigate?: (page: WorkspacePage) => void;
}

export function RobotsFleetSection({
  S,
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
  showRunning,
  anyRobotEnabled,
  dryTest,
  globalEstopLatched,
  radioProfiles,
  onOpenRadioFlasher,
  onSendMultiDs,
}: RobotsFleetSectionProps): JSX.Element {
  return (
    <section className="panel robots-panel">
      <div className="robots-mgmt">
        <b className="rm-title">{S.rmTitle}</b>
        <span className="rm-count">{S.rmCount(activeRobots.length, MAX_ROBOTS)}</span>
        {backends.available && backends.backends.map((b) => (
          <span key={b.which} className="backend-pill">
            <span className="dot" data-on={b.running} style={{ color: 'var(--c5)' }} />
            {b.which === 'sim' ? S.simLabel : b.which === 'radio' ? S.wsRadio : S.multidsLabel}
            {b.running && <span className="backend-uptime">{b.uptimeSecs}s</span>}
            <button onClick={() => backends.toggle(b.which)}>{b.running ? S.stop : S.start}</button>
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
          className="rm-add"
          disabled={activeRobots.length >= MAX_ROBOTS || !customTeam || activeRobots.includes(Number(customTeam))}
          title={activeRobots.length >= MAX_ROBOTS ? S.rmMax : S.rmAddTip}
          onClick={() => { onAddRobot(Number(customTeam)); onCustomTeamChange(''); }}
        >
          ＋ {S.rmAdd}
        </button>
        <button
          className="rm-connect-all"
          disabled={enabled.length === activeRobots.length && activeRobots.length > 0}
          title={S.rmConnectAllTip}
          onClick={() => {
            const next = { ...targets };
            for (const team of activeRobots) next[team] = { kind: 'sim' };
            onTargetsChange(next);
            saveTargets(next);
            onEnabledChange(activeRobots);
          }}
        >
          {S.rmConnectAll}
        </button>
        <button disabled={enabled.length === 0} onClick={() => onEnabledChange([])}>{S.rmDisconnectAll}</button>
      </div>
      <div className="fleet">
        {robots.map((r, i) => {
          const ds = dsMap.get(r.robot);
          const tgt = targets[r.robot] ?? { kind: 'sim' as const };
          return (
            <div key={r.robot} className={`robot-card ${r.live ? '' : 'offline'}`} data-live={r.live}>
              <button
                className="card-remove"
                title={S.rmRemove}
                disabled={showRunning || activeRobots.length <= 1}
                onClick={() => onRemoveRobot(r.robot)}
              >
                ✕
              </button>
              <div className="card-row-top">
                <span className={`dot robot-dot-${(i % 6) + 1}`} data-on={r.live} />
                <span className="card-team">{String(r.robot % 100).padStart(2, '0')}</span>
                <span className={`card-state ${ds?.state === 'estopped' ? 'estop' : ''}`}>
                  {dsStateText(ds, r.live, r.health?.showState, S)}
                </span>
                {r.rttMs > 0 && <span className="card-rtt" title="NT RTT">{r.rttMs.toFixed(0)}ms</span>}
                <span className="card-hw" title={r.hardware ? `${S.hwRio(r.hardware.rioModel)} · ${S.hwImage(r.hardware.rioImage)}` : S.hwUnknown}>
                  {r.hardware ? `🖥${r.hardware.rioModel.includes('2') ? '2' : '1'}` : ''}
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
              {r.live ? (
                <div className="card-row-btns">
                  {ds?.state === 'estopped' ? (
                    <button onClick={() => onSendMultiDs({ type: 'clearEstop', team: r.robot })}>{S.clearEstop}</button>
                  ) : (
                    <>
                      <button
                        disabled={(dryTest || globalEstopLatched) && ds?.state !== 'enabled'}
                        title={dryTest && ds?.state !== 'enabled' ? S.dryReason : undefined}
                        onClick={() => onSendMultiDs({ type: ds?.state === 'enabled' ? 'disable' : 'enable', team: r.robot })}
                      >
                        {ds?.state === 'enabled' ? S.disable : S.enable}
                      </button>
                      <button className="estop-btn" onClick={() => onSendMultiDs({ type: 'estop', team: r.robot })}>
                        ⏹ {S.estop}
                      </button>
                    </>
                  )}
                  <button className="card-disconnect" title={S.rmDisconnect} onClick={() => onEnabledChange((e) => e.filter((tt) => tt !== r.robot))}>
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
                      next[r.robot] = kind === 'real' ? { kind: 'real', host: '', port: 5810 } : { kind: 'sim' };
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
                      value={tgt.kind === 'real' ? tgt.host : ''}
                      disabled={r.linked}
                      onChange={(e) => {
                        const cur = targets[r.robot];
                        const next = { ...targets };
                        next[r.robot] = { kind: 'real', host: e.target.value.trim(), port: cur?.kind === 'real' ? cur.port : 5810 };
                        onTargetsChange(next);
                        saveTargets(next);
                      }}
                    />
                  )}
                  {r.linked ? (
                    <button className="card-disconnect" onClick={() => onEnabledChange((e) => e.filter((tt) => tt !== r.robot))}>
                      {S.rmDisconnect}
                    </button>
                  ) : (
                    <button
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
    </section>
  );
}
