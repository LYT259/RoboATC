/**
 * DiagnosticsSlotsSection —— 「机队与联调 → 链路与诊断」懒加载槽位切片（Wave 2 · Phase B）。
 *
 * 保持 `LinkQualityPanel` / `TopicBrowserPanel` 按需动态分包，保留置顶 `MechanismChart`
 * (`data-testid="tb-pinned-chart"`)；已移除重复的旧版硬编码假通道 `<TopicBrowser />`。
 */
import { lazy, Suspense } from 'react';
import type { RobotId } from '@roboatc/show-protocol';
import { MechanismChart, type MechSeries } from '../MechanismChart';
import type { FleetLinkSummary } from '../linkQuality';
import type { PinToChartPayload, TopicEntry } from '../topicBrowserModel';
import type { Strings } from '../ui-strings';

const LinkQualityPanelLazy = lazy(() =>
  import('../LinkQualityPanel').then((m) => ({ default: m.LinkQualityPanel })),
);
const TopicBrowserPanelLazy = lazy(() =>
  import('../TopicBrowserPanel').then((m) => ({ default: m.TopicBrowserPanel })),
);

export interface LinkQualityDiagSlotProps {
  summary: FleetLinkSummary;
  selectedRobot: RobotId | null;
  onSelectRobot: (robot: RobotId | null) => void;
  onReset: () => void;
  S: Strings;
}

export function LinkQualityDiagSlot({
  summary,
  selectedRobot,
  onSelectRobot,
  onReset,
  S,
}: LinkQualityDiagSlotProps): JSX.Element {
  return (
    <div className="lq-diag-stack">
      <Suspense fallback={null}>
        <LinkQualityPanelLazy
          summary={summary}
          selectedRobot={selectedRobot}
          onSelectRobot={onSelectRobot}
          onReset={onReset}
          i18n={S}
        />
      </Suspense>
    </div>
  );
}

export interface TopicBrowserDiagSlotProps {
  S: Strings;
  topics: TopicEntry[];
  watchedTopics: string[];
  onToggleWatch: (topicName: string) => void;
  pinnedChartTopics: string[];
  pinnedChartSet: Set<string>;
  pinnedChartSeries: MechSeries[];
  onTogglePinChartTopic: (topicName: string) => void;
  onPinToChart: (payload: PinToChartPayload) => void;
  nowMs: number;
}

export function TopicBrowserDiagSlot({
  S,
  topics,
  watchedTopics,
  onToggleWatch,
  pinnedChartTopics,
  pinnedChartSet,
  pinnedChartSeries,
  onTogglePinChartTopic,
  onPinToChart,
  nowMs,
}: TopicBrowserDiagSlotProps): JSX.Element {
  return (
    <div className="lq-diag-stack">
      {pinnedChartSeries.length > 0 && (
        <div className="tb-pinned-chart-wrap" data-testid="tb-pinned-chart">
          <div className="tb-pinned-chart-bar">
            <span className="tb-pinned-chart-title">
              {S.tbPinnedChartTitle(pinnedChartSeries.length)}
            </span>
            <div className="tb-pinned-chart-chips">
              {pinnedChartTopics.map((tp) => (
                <button
                  key={tp}
                  type="button"
                  className="ltt-mini-btn is-active"
                  onClick={() => onTogglePinChartTopic(tp)}
                  data-testid={`tb-unpin-chart-${tp}`}
                >
                  {tp} ×
                </button>
              ))}
            </div>
          </div>
          <MechanismChart
            title={S.tbPinnedChartHeading}
            series={pinnedChartSeries}
            windowMs={60_000}
            noDataHint={S.tbPinnedChartWaiting}
          />
        </div>
      )}
      <Suspense fallback={null}>
        <TopicBrowserPanelLazy
          topics={topics}
          watchedTopics={watchedTopics}
          onToggleWatch={onToggleWatch}
          pinnedChartTopics={pinnedChartSet}
          onPinToChart={onPinToChart}
          nowMs={nowMs}
          i18n={S}
        />
      </Suspense>
    </div>
  );
}
