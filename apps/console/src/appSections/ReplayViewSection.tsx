/**
 * ReplayViewSection —— 录播导出页、回放进度条与底栏回放走带零行为变更抽离视图切片（路线 4 · Wave 1）。
 *
 * 拆分为三个零多余外层容器的纯展示切片，100% 保持原 `App.tsx` 的 DOM 结构、className、
 * 无障碍属性与 CSS 子选择器兼容：
 *  - `RecordingsOverviewSection`：未加载录像时的「演出复盘」导入/导出总览页；
 *  - `ReplayBarSection`：回放激活时的进度滑块、安全间距违例标记、打点笔记与事件条，
 *    预留 `mediaSyncSlot` 供路线 3 `ReplayMediaBar` 在 Wave 2 零冲突挂载；
 *  - `ReplayTransportControls`：底栏 `.session-transport` 内的回放播放/单步/倍速/对比场控件。
 */
import { useRef, type ReactNode } from 'react';
import { ReplayIcon } from '../NavIcons';
import type { ReplayControl, ReplayData, ReplaySpeed } from '../useReplay';
import type { Strings } from '../ui-strings';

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
  /** Wave 2 扩展槽位：额外导出动作按钮 */
  extraExportsSlot?: ReactNode;
  /** Wave 2 扩展槽位：roboRIO `.wpilog` 日志一键拉取面板（供路线 2 零冲突懒挂载） */
  rioLogPullSlot?: ReactNode;
  /** Wave 2 扩展槽位：复盘页下方扩展诊断或媒体区 */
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
      <div className="recordings-intro">
        <ReplayIcon />
        <h2>{lineCount ? S.wsExports : S.wsNoRecording}</h2>
        <p>{S.wsRecordingHint}</p>
        <button className="show-start" disabled={showRunning} onClick={onOpenReplayFile}>
          {S.replayLog}
        </button>
      </div>
      <div className="recording-exports">
        {lineCount > 0 && !recording && (
          <>
            <button onClick={onExportJsonl}>{S.exportLog}</button>
            <button onClick={onExportCsv} title={S.tCsvTip}>
              {S.exportCsv}
            </button>
          </>
        )}
        {!recording && (
          <>
            <button onClick={onExportReport} title={S.tReportTip}>
              {S.exportReport}
            </button>
            <button onClick={onOpenDiagnostics} title={S.dgTip}>
              {S.dgButton}
            </button>
          </>
        )}
        {lineCount > 0 && !recording && (
          <>
            <button onClick={onExportWpilog} title={S.tWpilogHint}>
              {S.exportWpilog}
            </button>
            {savedWpilog && isTauri && (
              <button title={S.tOpenAsTip} onClick={() => onOpenSavedWpilog(savedWpilog)}>
                {S.tOpenAs}
              </button>
            )}
          </>
        )}
        {extraExportsSlot}
      </div>
      {rioLogPullSlot}
      {extraSectionSlot}
      {parseError && (
        <p className="stat-bad" role="alert">
          {S.hintParseFail(parseError)}
        </p>
      )}
    </section>
  );
}

export interface ReplayBarSectionProps {
  S: Strings;
  replayData: ReplayData;
  replay: ReplayControl;
  /** Wave 2 扩展槽位：紧随 `.replay-bar` 之后（供路线 3 `ReplayMediaBar` 音视频锁相复盘挂载） */
  mediaSyncSlot?: ReactNode;
  /** Wave 2 扩展槽位：紧随音视频同步条之后（供路线 2/3 复盘诊断卡片挂载） */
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
    <>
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
          style={{ width: '60%' }}
        />
        {/* 间距超阈值时段（红色标记条,叠加在进度条上） */}
        <span className="replay-breaches">
          {replayData.stats.separationBreaches.map(([start, end], i) => (
            <span
              key={i}
              className="breach-mark"
              style={{
                left: `${((start * 1000) / safeDurationMs) * 100}%`,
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
            📝 {replay.notes.length}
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
    </>
  );
}

export interface ReplayTransportControlsProps {
  S: Strings;
  replay: ReplayControl;
  /** Wave 2 扩展槽位：追加到回放走带栏的自定义控制项 */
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
      <button onClick={() => replay.setPlaying(!replay.playing)}>
        {replay.playing ? S.pauseReplay : S.playReplay}
      </button>
      <button title={S.rpStepBack} onClick={() => replay.stepBy(-100)}>
        ⏮
      </button>
      <button title={S.rpStepFwd} onClick={() => replay.stepBy(100)}>
        ⏭
      </button>
      <span className="replay-speed" role="group" aria-label={S.rpSpeed}>
        {REPLAY_SPEEDS.map((s) => (
          <button
            key={s}
            className={replay.speed === s ? 'active' : ''}
            onClick={() => replay.setSpeed(s)}
          >
            {s}×
          </button>
        ))}
      </span>
      {replay.compare ? (
        <button title={S.rpCompareClear} onClick={() => replay.clearCompare()}>
          ⇄ {S.rpCompareOn}
        </button>
      ) : (
        <button title={S.rpCompare} onClick={() => compareInputRef.current?.click()}>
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
      <button onClick={() => replay.close()}>{S.exitReplay}</button>
    </>
  );
}
