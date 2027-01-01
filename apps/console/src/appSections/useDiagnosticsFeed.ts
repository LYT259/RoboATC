/**
 * useDiagnosticsFeed —— §10.6 链路质量诊断聚合与 §8.5 通用 NT4 Topic 浏览器状态同步 Hook（路线 4 · 第二轮抽离）。
 *
 * 100% 保持原 `App.tsx` 的 600ms 采样周期、Topic 写入契约、置顶加图颜色队列与链路统计复位语义。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ntTopics, type MultiDsRobotStatus, type RobotId } from '@roboatc/show-protocol';
import { LinkQualityAggregator, type FleetLinkSummary } from '../linkQuality';
import { TopicBrowserStore, type PinToChartPayload, type TopicEntry } from '../topicBrowserModel';
import type { MechSeries } from '../MechanismChart';
import type { RobotState } from '../useRobots';
import { LADDER_SCALE, type LadderLevel } from '../useLadder';
import type { ShowPhase } from '../useShow';

const PINNED_TOPIC_COLORS = ['var(--c1)', 'var(--c2)', 'var(--c3)', 'var(--c4)', 'var(--c5)', 'var(--c6)'] as const;

export interface DiagnosticsSnapshot {
  nowMs: number;
  linkSummary: FleetLinkSummary;
  topics: TopicEntry[];
}

export interface DiagnosticsFeedApi {
  diagSnapshot: DiagnosticsSnapshot;
  selectedLinkRobot: RobotId | null;
  setSelectedLinkRobot: (robot: RobotId | null) => void;
  watchedTopics: string[];
  pinnedChartTopics: string[];
  pinnedChartSet: Set<string>;
  pinnedChartSeries: MechSeries[];
  handleResetLinkQuality: () => void;
  handleToggleWatchTopic: (topicName: string) => void;
  togglePinChartTopic: (topicName: string) => void;
  handlePinToChart: (payload: PinToChartPayload) => void;
  recordTopicMessage: (
    robot: RobotId,
    bytes: number,
    topic: { name: string; type: string; value: unknown },
  ) => void;
  syncFromRuntime: (runtime: {
    robots: RobotState[];
    dsMap: Map<number, MultiDsRobotStatus>;
    activeRobots: number[];
    ladder: LadderLevel;
    showPhase: ShowPhase;
    tShowSeconds: number;
    zoneCount: number;
    preflightOpen: boolean;
    latestSpacingM?: number;
  }) => void;
}

export function useDiagnosticsFeed(activeRobots: number[], preflightOpen: boolean): DiagnosticsFeedApi {
  const linkAggRef = useRef<LinkQualityAggregator | null>(null);
  if (linkAggRef.current === null) {
    linkAggRef.current = new LinkQualityAggregator();
  }
  const topicStoreRef = useRef<TopicBrowserStore | null>(null);
  if (topicStoreRef.current === null) {
    topicStoreRef.current = new TopicBrowserStore();
  }

  const [selectedLinkRobot, setSelectedLinkRobot] = useState<RobotId | null>(null);
  const [watchedTopics, setWatchedTopics] = useState<string[]>([]);
  const [pinnedChartTopics, setPinnedChartTopics] = useState<string[]>([]);
  const [diagSnapshot, setDiagSnapshot] = useState<DiagnosticsSnapshot>(() => {
    const now = performance.now();
    return {
      nowMs: now,
      linkSummary: linkAggRef.current!.getFleetSummary(now),
      topics: topicStoreRef.current!.listTopics(),
    };
  });

  const trackedLinkTeamsRef = useRef<Set<RobotId>>(new Set());
  const runtimeRef = useRef<{
    robots: RobotState[];
    dsMap: Map<number, MultiDsRobotStatus>;
    activeRobots: number[];
    ladder: LadderLevel;
    showPhase: ShowPhase;
    tShowSeconds: number;
    zoneCount: number;
    preflightOpen: boolean;
    latestSpacingM?: number;
  } | null>(null);

  const recordTopicMessage = useCallback(
    (
      robot: RobotId,
      bytes: number,
      topic: { name: string; type: string; value: unknown },
    ): void => {
      const now = performance.now();
      linkAggRef.current?.recordMessage(robot, 1, bytes, now);
      topicStoreRef.current?.upsert({
        name: topic.name,
        type: topic.type,
        value: topic.value,
        updatedAtMs: now,
        robot,
      });
    },
    [],
  );

  const flushDiagnostics = useCallback((flushUi: boolean): void => {
    const agg = linkAggRef.current;
    const store = topicStoreRef.current;
    const cur = runtimeRef.current;
    if (!agg || !store || !cur) return;
    const now = performance.now();

    const activeSet = new Set(cur.activeRobots);
    for (const oldTeam of trackedLinkTeamsRef.current) {
      if (!activeSet.has(oldTeam)) {
        agg.removeRobot(oldTeam);
        trackedLinkTeamsRef.current.delete(oldTeam);
      }
    }

    for (const r of cur.robots) {
      trackedLinkTeamsRef.current.add(r.robot);
      const ds = cur.dsMap.get(r.robot) ?? null;
      agg.ingestSnapshot(
        {
          robot: r.robot,
          linked: r.linked,
          connected: r.connected,
          live: r.live,
          rttMs: r.rttMs,
          health: r.health,
          ds,
        },
        now,
      );
      store.upsert({
        name: `/roboatc/${r.robot}/link/connected`,
        type: 'boolean',
        value: r.connected,
        updatedAtMs: now,
        robot: r.robot,
      });
      if (r.rttMs >= 0 && Number.isFinite(r.rttMs)) {
        store.upsert({
          name: `/roboatc/${r.robot}/link/rttMs`,
          type: 'double',
          value: r.rttMs,
          updatedAtMs: now,
          robot: r.robot,
        });
      }
      if (ds) {
        if (ds.linked && Number.isFinite(ds.batteryVolts)) {
          store.upsert({
            name: `/roboatc/${r.robot}/ds/batteryVolts`,
            type: 'double',
            value: ds.batteryVolts,
            updatedAtMs: now,
            robot: r.robot,
          });
        }
        store.upsert({
          name: `/roboatc/${r.robot}/ds/enabled`,
          type: 'boolean',
          value: ds.state === 'enabled',
          updatedAtMs: now,
          robot: r.robot,
        });
        store.upsert({
          name: `/roboatc/${r.robot}/ds/estopped`,
          type: 'boolean',
          value: ds.state === 'estopped',
          updatedAtMs: now,
          robot: r.robot,
        });
      }
    }

    store.upsert({
      name: ntTopics.clock,
      type: 'json',
      value: { tShowUs: Math.round(cur.tShowSeconds * 1e6), running: cur.showPhase === 'running' },
      updatedAtMs: now,
      robot: null,
    });
    store.upsert({
      name: ntTopics.ladder,
      type: 'double',
      value: LADDER_SCALE[cur.ladder],
      updatedAtMs: now,
      robot: null,
    });
    store.upsert({
      name: ntTopics.stageZones,
      type: 'json',
      value: { zoneCount: cur.zoneCount },
      updatedAtMs: now,
      robot: null,
    });
    if (cur.latestSpacingM !== undefined && Number.isFinite(cur.latestSpacingM)) {
      store.upsert({
        name: '/roboatc/telemetry/minSeparationM',
        type: 'double',
        value: cur.latestSpacingM,
        updatedAtMs: now,
        robot: null,
      });
    }

    if (flushUi || cur.preflightOpen) {
      setDiagSnapshot({
        nowMs: now,
        linkSummary: agg.getFleetSummary(now),
        topics: store.listTopics(),
      });
    }
  }, []);

  const syncFromRuntime = useCallback(
    (runtime: {
      robots: RobotState[];
      dsMap: Map<number, MultiDsRobotStatus>;
      activeRobots: number[];
      ladder: LadderLevel;
      showPhase: ShowPhase;
      tShowSeconds: number;
      zoneCount: number;
      preflightOpen: boolean;
      latestSpacingM?: number;
    }): void => {
      runtimeRef.current = runtime;
    },
    [],
  );

  useEffect(() => {
    flushDiagnostics(preflightOpen);
    const timer = setInterval(() => {
      flushDiagnostics(runtimeRef.current?.preflightOpen ?? false);
    }, 600);
    return () => clearInterval(timer);
  }, [preflightOpen, flushDiagnostics]);

  useEffect(() => {
    if (selectedLinkRobot !== null && !activeRobots.includes(selectedLinkRobot)) {
      setSelectedLinkRobot(null);
    }
  }, [activeRobots, selectedLinkRobot]);

  const effectiveSelectedLinkRobot =
    selectedLinkRobot !== null && activeRobots.includes(selectedLinkRobot) ? selectedLinkRobot : null;

  const handleResetLinkQuality = useCallback(() => {
    const agg = linkAggRef.current;
    if (!agg) return;
    agg.reset();
    trackedLinkTeamsRef.current.clear();
    const now = performance.now();
    setDiagSnapshot((prev) => ({
      ...prev,
      nowMs: now,
      linkSummary: agg.getFleetSummary(now),
    }));
  }, []);

  const handleToggleWatchTopic = useCallback((topicName: string) => {
    const store = topicStoreRef.current;
    if (!store) return;
    store.toggleWatch(topicName);
    setWatchedTopics(store.getWatchedNames());
  }, []);

  const togglePinChartTopic = useCallback((topicName: string) => {
    setPinnedChartTopics((prev) => {
      if (prev.includes(topicName)) return prev.filter((t) => t !== topicName);
      if (prev.length >= PINNED_TOPIC_COLORS.length) return [...prev.slice(1), topicName];
      return [...prev, topicName];
    });
  }, []);

  const handlePinToChart = useCallback(
    (payload: PinToChartPayload) => {
      togglePinChartTopic(payload.topic);
    },
    [togglePinChartTopic],
  );

  const pinnedChartSet = useMemo(() => new Set(pinnedChartTopics), [pinnedChartTopics]);
  const pinnedChartSeries = useMemo<MechSeries[]>(() => {
    if (pinnedChartTopics.length === 0) return [];
    const byName = new Map(diagSnapshot.topics.map((t) => [t.name, t]));
    return pinnedChartTopics.map((name, i) => {
      const entry = byName.get(name);
      return {
        name,
        color: PINNED_TOPIC_COLORS[i % PINNED_TOPIC_COLORS.length]!,
        points: entry ? entry.history : [],
      };
    });
  }, [pinnedChartTopics, diagSnapshot.topics]);

  return {
    diagSnapshot,
    selectedLinkRobot: effectiveSelectedLinkRobot,
    setSelectedLinkRobot,
    watchedTopics,
    pinnedChartTopics,
    pinnedChartSet,
    pinnedChartSeries,
    handleResetLinkQuality,
    handleToggleWatchTopic,
    togglePinChartTopic,
    handlePinToChart,
    recordTopicMessage,
    syncFromRuntime,
  };
}
