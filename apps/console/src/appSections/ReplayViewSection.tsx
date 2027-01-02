/**
 * ReplayViewSection —— ⑥「录制与复盘」空态双栏与活跃回放常驻底栏（Wave 2 · Phase B）。
 *
 *  - `RecordingsOverviewSection`：左栏（回放打开支持 `.jsonl`/`.wpilog` + 导出套件）| 右栏（`RobotLogPullPanelLazy` `embedded`）；
 *  - `ReplayBarSection`：在活跃回放一屏 Flex 列中 `flex: 0 0 auto` 固定贴底，确保 `1440×900` 与 `1100×820` 进度条 100% 可见、0 竖滚；
 *  - `ReplayTransportControls`：底栏 `.session-transport` 回放播放/步进/倍速/对比场控件。
 */
import { useRef, type ReactNode } from 'react';
import { ReplayIcon } from '../NavIcons';
import type { ReplayControl, ReplayData, ReplaySpeed } from '../useReplay';
import type { Strings } from '../ui-strings';

function NoteGlyphIcon(): JSX.Element {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z" />
      <path d="M14 3v6h6M8 13h8M8 17h5" />
    </svg>
  );
}

export interface RecordingsOverviewSectionProps {
  S: Strings;
  lineCount: number;
  recording: boolean;
  showRunning: boolean;
  parseError: string | null;
  savedWpilog: string | null;
  isTauri: boolean;
  onOpenReplayFile: () => void;
  onExportJsonl: () => void;
  onExportCsv: () => void;
  onExportReport: () => void;
  onOpenDiagnostics: () => void;
  onExportWpilog: () => void;
  onOpenSavedWpilog: (path: string) => void;
  extraExportsSlot?: ReactNode;
  rioLogPullSlot?: ReactNode;
  extraSectionSlot?: ReactNode;
}

export function RecordingsOverviewSection({
  S,
  lineCount,
  recording,
  showRunning,
  parseError,
  savedWpilog,
  isTauri,
  onOpenReplayFile,
  onExportJsonl,
  onExportCsv,
  onExportReport,
  onOpenDiagnostics,
  onExportWpilog,
  onOpenSavedWpilog,
  extraExportsSlot,
  rioLogPullSlot,
  extraSectionSlot,
}: RecordingsOverviewSectionProps): JSX.Element {
  return (
    <section className="recordings-page">
      <div className="recordings-grid">
        <div className="recordings-col-main">
          <div className="recordings-intro">
            <ReplayIcon />
            <h2>{lineCount ? S.wsExports : S.wsNoRecording}</h2>
            <p>{S.wsRecordingHint}</p>
            <p className="recordings-format-hint">{S.replayOpenWpilogHint}</p>
            <button type="button" className="show-start" disabled={showRunning} onClick={onOpenReplayFile}>
              {S.replayLog}
            </button>
          </div>
          <div className="recording-exports">
            {lineCount > 0 && !recording && (
              <>
                <button type="button" onClick={onExportJsonl}>{S.exportLog}</button>
                <button type="button" onClick={onExportCsv} title={S.tCsvTip}>
                  {S.exportCsv}
                </button>
              </>
            )}
            {!recording && (
              <>
                <button type="button" onClick={onExportReport} title={S.tReportTip}>
                  {S.exportReport}
                </button>
                <button type="button" onClick={onOpenDiagnostics} title={S.dgTip}>
                  {S.dgButton}
                </button>
              </>
            )}
            {lineCount > 0 && !recording && (
              <>
                <button type="button" onClick={onExportWpilog} title={S.tWpilogHint}>
                  {S.exportWpilog}
                </button>
                {savedWpilog && isTauri && (
                  <button type="button" title={S.tOpenAsTip} onClick={() => onOpenSavedWpilog(savedWpilog)}>
                    {S.tOpenAs}
                  </button>
                )}
              </>
            )}
            {extraExportsSlot}
          </div>
          {parseError && (
            <p className="stat-bad" role="alert">
              {S.hintParseFail(parseError)}
            </p>
          )}
        </div>
        <div className="recordings-col-side">
          {rioLogPullSlot}
        </div>
      </div>
      {extraSectionSlot}
    </section>
  );
}

export interface ReplayBarSectionProps {
  S: Strings;
  replayData: ReplayData;
  replay: ReplayControl;
  mediaSyncSlot?: ReactNode;
  afterReplayBarSlot?: ReactNode;
}

const EVENT_GLYPHS: Record<string, string> = {
  start: '▶',
  stop: '■',
  hold: '⏸',
  resume: '⏵',
  ended: '✓',
};

export function ReplayBarSection({
  S,
  replayData,
  replay,
  mediaSyncSlot,
  afterReplayBarSlot,
}: ReplayBarSectionProps): JSX.Element {
  const safeDurationMs = Math.max(replayData.durationMs, 1);

  return (
    <div className="replay-dock">
      <div className="replay-bar">
        <div className="replay-stats">
          <span className={replayData.stats.minSeparationM < 1.05 ? 'stat-bad' : 'stat-ok'}>
            {S.replayMinSep(replayData.stats.minSeparationM)}
          </span>
          <span>{S.replayAtTime(replayData.stats.minSeparationAtMs)}</span>
          {replayData.stats.separationBreaches.length > 0 && (
            <span className="stat-bad">
              {S.replayBreaches(replayData.stats.separationBreaches.length)}
            </span>
          )}
          {replay.compare && (
            <span className={replay.compare.stats.minSeparationM < 1.05 ? 'stat-bad' : 'stat-ok'}>
              {S.rpCompareSep(replay.compare.stats.minSeparationM)}
            </span>
          )}
        </div>
        <span className="replay-time">
          {S.replayTime(replay.cursorMs, replayData.durationMs, replay.tShowAtCursor)}
        </span>
        <input
          type="range"
          min={0}
          max={safeDurationMs}
          step={50}
          value={replay.cursorMs}
          onChange={(e) => replay.seek(Number(e.target.value))}
          className="replay-range"
        />
        <span className="replay-breaches">
          {replayData.stats.separationBreaches.map(([start, end], i) => (
            <span
              key={i}
              className="breach-mark"
              style={{
                insetInlineStart: `${((start * 1000) / safeDurationMs) * 100}%`,
                width: `${Math.max(0.5, (((end - start) * 1000) / safeDurationMs) * 100)}%`,
              }}
              title={S.replayBreachRange(start, end)}
            />
          ))}
        </span>
        {replay.notes && replay.notes.length > 0 && (
          <span
            className="replay-notes"
            title={replay.notes.map((n) => `${(n.tShowUs / 1e6).toFixed(1)}s ${n.text}`).join('\n')}
          >
            <NoteGlyphIcon /> {replay.notes.length}
          </span>
        )}
        <span className="replay-events">
          {replayData.events.map((ev, i) => (
            <span key={i} className="event-mark" title={ev.event}>
              {EVENT_GLYPHS[ev.event] ?? ev.event[0]}
            </span>
          ))}
        </span>
      </div>
      {mediaSyncSlot}
      {afterReplayBarSlot}
    </div>
  );
}

export interface ReplayTransportControlsProps {
  S: Strings;
  replay: ReplayControl;
  extraControlsSlot?: ReactNode;
}

const REPLAY_SPEEDS: readonly ReplaySpeed[] = [0.5, 1, 2, 4];

export function ReplayTransportControls({
  S,
  replay,
  extraControlsSlot,
}: ReplayTransportControlsProps): JSX.Element {
  const compareInputRef = useRef<HTMLInputElement | null>(null);

  return (
    <>
      <button type="button" onClick={() => replay.setPlaying(!replay.playing)}>
        {replay.playing ? S.pauseReplay : S.playReplay}
      </button>
      <button type="button" title={S.rpStepBack} onClick={() => replay.stepBy(-100)}>
        ⏮
      </button>
      <button type="button" title={S.rpStepFwd} onClick={() => replay.stepBy(100)}>
        ⏭
      </button>
      <span className="replay-speed" role="group" aria-label={S.rpSpeed}>
        {REPLAY_SPEEDS.map((s) => (
          <button
            key={s}
            type="button"
            className={replay.speed === s ? 'active' : ''}
            onClick={() => replay.setSpeed(s)}
          >
            {s}×
          </button>
        ))}
      </span>
      {replay.compare ? (
        <button type="button" title={S.rpCompareClear} onClick={() => replay.clearCompare()}>
          ⇄ {S.rpCompareOn}
        </button>
      ) : (
        <button type="button" title={S.rpCompare} onClick={() => compareInputRef.current?.click()}>
          ⇄ {S.rpCompare}
        </button>
      )}
      <input
        ref={compareInputRef}
        type="file"
        accept=".jsonl,.txt,application/jsonl,text/plain"
        style={{ display: 'none' }}
        onChange={async (e) => {
          const input = e.currentTarget;
          const f = input.files?.[0];
          try {
            if (f) replay.loadCompareText(await f.text());
          } catch {
            // 读取失败静默忽略，交由下一次选择重试
          } finally {
            input.value = '';
          }
        }}
      />
      {extraControlsSlot}
      <button type="button" onClick={() => replay.close()}>{S.exitReplay}</button>
    </>
  );
}
