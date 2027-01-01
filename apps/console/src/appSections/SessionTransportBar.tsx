/**
 * SessionTransportBar —— 底部演控走带与安全操作栏零行为变更抽离切片（路线 4 · 第二轮抽离）。
 *
 * 100% 保持原 `App.tsx` `<header className="session-transport">` 的全部状态徽章、排练倍率选择、
 * 开演门禁（`data-perimeter-ready` + 干测试锁/急停/巡边门禁）、暂停/续演/结束、自动更新角标与全局急停按键。
 */
import type { WorkspacePage } from '../Workspace';
import type { ShowControl } from '../useShow';
import type { ReplayControl } from '../useReplay';
import type { Strings } from '../ui-strings';
import { ReplayTransportControls } from './ReplayViewSection';

export interface UpdateSessionBadge {
  version: string;
  installAndRestart: () => Promise<boolean>;
}

export interface SessionTransportBarProps {
  S: Strings;
  view: Exclude<WorkspacePage, 'edit'>;
  editMode: boolean;
  replayActive: boolean;
  show: ShowControl;
  showMode: boolean;
  recording: boolean;
  recordedLineCount: number;
  globalEstopLatched: boolean;
  dryTest: boolean;
  perimeterReady: boolean;
  replay: ReplayControl;
  updSession: UpdateSessionBadge | null;
  updPct: number | null;
  updReady: boolean;
  updManual: null | 'checking' | 'latest' | 'fail';
  onStartShow: () => void;
  onStopShow: () => void;
  onEstopAll: () => void;
}

export function SessionTransportBar({
  S,
  view,
  editMode,
  replayActive,
  show,
  showMode,
  recording,
  recordedLineCount,
  globalEstopLatched,
  dryTest,
  perimeterReady,
  replay,
  updSession,
  updPct,
  updReady,
  updManual,
  onStartShow,
  onStopShow,
  onEstopAll,
}: SessionTransportBarProps): JSX.Element {
  return (
    <header className="session-transport" aria-label={S.wsPerform}>
      {replayActive ? (
        <span className="badge">{S.replayMode}</span>
      ) : (
        <span className={`badge ${show.phase === 'running' ? 'ok' : show.phase === 'held' ? 'warn' : ''}`}>
          {show.phase === 'idle'
            ? S.showNotStarted
            : show.ended
              ? S.showEnded
              : show.phase === 'held'
                ? S.showPaused
                : S.showClock(show.tShowSeconds)}
        </span>
      )}
      {recording && <span className="badge rec">{S.recording(recordedLineCount)}</span>}
      {globalEstopLatched && <span className="badge estop-badge">⛔ {S.sbEstopped}</span>}
      {dryTest && <span className="badge dry-badge">🔒 {S.dryBadge}</span>}
      <div className="spacer" />
      {/* 排练速度明确选择;正式演出自动锁 1.0×。 */}
      {!replayActive && (
        <label className="rh-speed">{S.rhSpeed}
          <select
            aria-label={S.rhSpeed}
            value={show.speed}
            disabled={show.phase !== 'idle' || showMode}
            onChange={(e) => {
              const rate = Number(e.target.value);
              if (rate === 0.25 || rate === 0.5 || rate === 0.75 || rate === 1) show.setSpeed(rate);
            }}
          >
            {[0.25, 0.5, 0.75, 1].map((rate) => <option key={rate} value={rate}>{rate}×</option>)}
          </select>
        </label>
      )}
      {replayActive ? (
        <ReplayTransportControls S={S} replay={replay} />
      ) : (
        <>
          {show.phase === 'idle' ? (!editMode && (view === 'perform' || view === 'checks') ? (
            <button
              className="show-start"
              data-perimeter-ready={perimeterReady ? 'true' : 'false'}
              disabled={dryTest || globalEstopLatched || !perimeterReady}
              title={dryTest ? S.dryReason : globalEstopLatched ? S.stopAll : !perimeterReady ? S.pfGateBlockedTip : undefined}
              onClick={onStartShow}
            >
              {S.startShow}
            </button>
          ) : null) : (
            <>
              {show.phase === 'running' ? (
                <button onClick={() => show.hold()}>{S.holdShow}</button>
              ) : show.ended ? null : (
                <button disabled={globalEstopLatched} onClick={() => show.resume()}>{S.resumeShow}</button>
              )}
              <button className="stop-all" onClick={onStopShow}>
                {S.stopShow}
              </button>
            </>
          )}
        </>
      )}
      {updSession && !showMode && (
        <button
          className={`upd-badge ${updReady ? 'ready' : ''} ${show.phase !== 'idle' ? 'blocked' : ''}`}
          title={show.phase !== 'idle' ? S.updBadgeBlocked : updReady ? S.updBadgeReady : `${S.updBadgeDownloading(updPct)} v${updSession.version}`}
          disabled={show.phase !== 'idle'}
          onClick={() => { if (show.phase === 'idle' && updReady) void updSession.installAndRestart(); }}
        >
          {updReady ? S.updBadgeReady : S.updBadgeDownloading(updPct)}
        </button>
      )}
      {updManual && (
        <span className={`badge ${updManual === 'fail' ? 'estop-badge' : 'ok'}`}>
          {updManual === 'checking' ? S.updChecking : updManual === 'latest' ? S.updNone : S.updFailed}
        </span>
      )}
      <button className="estop-btn global-estop" onClick={onEstopAll} title={S.stopAll}>
        <span className="estop-symbol" aria-hidden="true" />{S.stopAll}<kbd>Space</kbd>
      </button>
    </header>
  );
}
