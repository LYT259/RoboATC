/**
 * SessionTransportBar —— 底部演控走带与安全操作栏（Wave 2 · Phase B）。
 *
 * 按页面情境精简：在 `project`/`robots`/空闲 `review`/`radio` 隐藏无关的「排练速度 1×」，
 * 仅在 `edit`/`checks`/`perform` 显示排练速度；保留 `.badge.dry-badge`、`.badge.rec`、
 * `.upd-badge`、统一预检硬门禁的 `header button.show-start` 与全局永驻红急停 `.estop-btn.global-estop`。
 * 所有状态图标使用纯单色 SVG，清除残余 UI emoji。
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

function LockBadgeIcon(): JSX.Element {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="4" y="11" width="16" height="10" rx="2" />
      <path d="M8 11V7a4 4 0 0 1 8 0v4" />
    </svg>
  );
}

function EstopBadgeIcon(): JSX.Element {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      <path d="m7.5 7.5 9 9" />
    </svg>
  );
}

export interface SessionTransportBarProps {
  S: Strings;
  page: WorkspacePage;
  replayActive: boolean;
  show: ShowControl;
  showMode: boolean;
  recording: boolean;
  recordedLineCount: number;
  globalEstopLatched: boolean;
  dryTest: boolean;
  readonlyMode?: boolean;
  perimeterReady: boolean;
  startBlockedByPreflight?: boolean;
  startBlockedReason?: string | null;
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
  page,
  replayActive,
  show,
  showMode,
  recording,
  recordedLineCount,
  globalEstopLatched,
  dryTest,
  readonlyMode = false,
  perimeterReady,
  startBlockedByPreflight = false,
  startBlockedReason = null,
  replay,
  updSession,
  updPct,
  updReady,
  updManual,
  onStartShow,
  onStopShow,
  onEstopAll,
}: SessionTransportBarProps): JSX.Element {
  const showSpeedControl =
    !replayActive && (page === 'edit' || page === 'checks' || page === 'perform');
  const startDisabled =
    dryTest || globalEstopLatched || readonlyMode || !perimeterReady || startBlockedByPreflight;
  const startTitle = readonlyMode
    ? S.atcReadonlyBanner
    : dryTest
      ? S.dryReason
      : globalEstopLatched
        ? S.stopAll
        : !perimeterReady
          ? S.pfGateBlockedTip
          : startBlockedByPreflight
            ? (startBlockedReason ?? S.pfStartBlockedTitle)
            : undefined;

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
      {globalEstopLatched && (
        <span className="badge estop-badge">
          <EstopBadgeIcon />
          <span>{S.sbEstopped}</span>
        </span>
      )}
      {dryTest && (
        <span className="badge dry-badge">
          <LockBadgeIcon />
          <span>{S.dryBadge}</span>
        </span>
      )}
      <div className="spacer" />
      {showSpeedControl && (
        <label className="rh-speed">
          {S.rhSpeed}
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
          {show.phase === 'idle' ? (page === 'perform' || page === 'checks' ? (
            <button
              type="button"
              className="show-start"
              data-perimeter-ready={perimeterReady ? 'true' : 'false'}
              data-preflight-ready={!startBlockedByPreflight ? 'true' : 'false'}
              disabled={startDisabled}
              title={startTitle}
              onClick={onStartShow}
            >
              {S.startShow}
            </button>
          ) : null) : (
            <>
              {show.phase === 'running' ? (
                <button type="button" onClick={() => show.hold()}>{S.holdShow}</button>
              ) : show.ended ? null : (
                <button type="button" disabled={globalEstopLatched} onClick={() => show.resume()}>{S.resumeShow}</button>
              )}
              <button type="button" className="stop-all" onClick={onStopShow}>
                {S.stopShow}
              </button>
            </>
          )}
        </>
      )}
      {updSession && !showMode && (
        <button
          type="button"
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
      <button type="button" className="estop-btn global-estop" onClick={onEstopAll} title={S.stopAll}>
        <span className="estop-symbol" aria-hidden="true" />
        {S.stopAll}
        <kbd>Space</kbd>
      </button>
    </header>
  );
}
