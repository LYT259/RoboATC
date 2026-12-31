/**
 * TopicBrowserPanel —— §8.5 通用 NT4 Topic 树状浏览器。
 *
 * 特性：
 *  - 可折叠分层树浏览（将扁平 `/roboatc/8810/pose` 等路径自动分组为目录树）；
 *  - 实时数值显示、更新时间、NT4 数据类型徽章；
 *  - 复用 Sparkline.tsx 提供可绘图数值 topic 的迷你趋势预览；
 *  - 支持关键字/机器人/数据类型/仅置顶/仅可绘图筛选，搜索时自动展开命中路径；
 *  - 置顶观测清单（watch list）+ 一键送入遥测图表回调（onPinToChart）；
 *  - 一键导出安全转义的 CSV 与 JSON 快照（默认走 exportSave.saveText，兼容浏览器与 Tauri 壳）；
 *  - 全部界面文案支持经 props 注入（Wave 2 无缝接 10 语），默认提供简体中文。
 */
import { useCallback, useMemo, useState } from 'react';
import type { RobotId } from '@roboatc/show-protocol';
import { Sparkline } from './Sparkline';
import { saveText } from './exportSave';
import type { Strings } from './ui-strings';
import {
  buildPinToChartPayloadFromEntry,
  buildTopicTree,
  collectAllBranchPaths,
  exportTopicsToCsv,
  exportTopicsToJson,
  extractAvailableRobots,
  filterTopics,
  flattenVisibleTree,
  formatTopicValue,
  type PinToChartPayload,
  type TopicEntry,
  type TopicRobotFilter,
  type TopicTypeFilter,
} from './topicBrowserModel';
import './linkTopicTools.css';

export interface TopicBrowserStrings {
  title: string;
  countSummary: (matched: number, total: number) => string;
  searchPlaceholder: string;
  clearSearch: string;
  robotAll: string;
  robotGlobal: string;
  typeAll: string;
  typeNumeric: string;
  typeBoolean: string;
  typeString: string;
  typeJson: string;
  typeArray: string;
  typeRaw: string;
  onlyWatched: string;
  onlyPlottable: string;
  expandAll: string;
  collapseAll: string;
  exportCsv: string;
  exportJson: string;
  exportedCsvNotice: (count: number) => string;
  exportedJsonNotice: (count: number) => string;
  watchSectionTitle: (count: number) => string;
  watchPin: string;
  watchUnpin: string;
  pinToChart: string;
  pinnedToChart: string;
  colTopic: string;
  colType: string;
  colValue: string;
  colTrend: string;
  colUpdated: string;
  colActions: string;
  emptyTopics: string;
  emptyFiltered: string;
  justNow: string;
  secondsAgo: (sec: number) => string;
  minutesAgo: (min: number) => string;
}

export const DEFAULT_TOPIC_BROWSER_STRINGS: TopicBrowserStrings = {
  title: 'NT4 Topic 浏览器',
  countSummary: (matched, total) => `${matched} / ${total} 主题`,
  searchPlaceholder: '搜索路径、类型或值（空格多词）…',
  clearSearch: '清除搜索',
  robotAll: '全部机器人',
  robotGlobal: '全局主题',
  typeAll: '全部类型',
  typeNumeric: '数值',
  typeBoolean: '布尔',
  typeString: '字符串',
  typeJson: 'JSON',
  typeArray: '数组',
  typeRaw: '原始二进制',
  onlyWatched: '仅置顶',
  onlyPlottable: '仅可绘图',
  expandAll: '全部展开',
  collapseAll: '全部折叠',
  exportCsv: '导出 CSV',
  exportJson: '导出 JSON',
  exportedCsvNotice: (count) => `已导出 CSV（${count} 条）`,
  exportedJsonNotice: (count) => `已导出 JSON（${count} 条）`,
  watchSectionTitle: (count) => `置顶观测清单（${count}）`,
  watchPin: '置顶观测',
  watchUnpin: '取消置顶',
  pinToChart: '加图',
  pinnedToChart: '已加图',
  colTopic: 'Topic 路径',
  colType: '类型',
  colValue: '实时值',
  colTrend: '趋势',
  colUpdated: '更新',
  colActions: '操作',
  emptyTopics: '尚未收到 NT4 Topic 数据。连接机器人或模拟器后将自动发现全部主题。',
  emptyFiltered: '当前筛选条件下无匹配 Topic。',
  justNow: '刚刚',
  secondsAgo: (sec) => `${sec.toFixed(1)}s 前`,
  minutesAgo: (min) => `${min}m 前`,
};

export function topicBrowserStringsFromI18n(s: Strings): TopicBrowserStrings {
  return {
    title: s.tbTitle,
    countSummary: s.tbCountSummary,
    searchPlaceholder: s.tbSearchPlaceholder,
    clearSearch: s.tbClearSearch,
    robotAll: s.tbRobotAll,
    robotGlobal: s.tbRobotGlobal,
    typeAll: s.tbTypeAll,
    typeNumeric: s.tbTypeNumeric,
    typeBoolean: s.tbTypeBoolean,
    typeString: s.tbTypeString,
    typeJson: s.tbTypeJson,
    typeArray: s.tbTypeArray,
    typeRaw: s.tbTypeRaw,
    onlyWatched: s.tbOnlyWatched,
    onlyPlottable: s.tbOnlyPlottable,
    expandAll: s.tbExpandAll,
    collapseAll: s.tbCollapseAll,
    exportCsv: s.tbExportCsv,
    exportJson: s.tbExportJson,
    exportedCsvNotice: s.tbExportedCsvNotice,
    exportedJsonNotice: s.tbExportedJsonNotice,
    watchSectionTitle: s.tbWatchSectionTitle,
    watchPin: s.tbWatchPin,
    watchUnpin: s.tbWatchUnpin,
    pinToChart: s.tbPinToChart,
    pinnedToChart: s.tbPinnedToChart,
    colTopic: s.tbColTopic,
    colType: s.tbColType,
    colValue: s.tbColValue,
    colTrend: s.tbColTrend,
    colUpdated: s.tbColUpdated,
    colActions: s.tbColActions,
    emptyTopics: s.tbEmptyTopics,
    emptyFiltered: s.tbEmptyFiltered,
    justNow: s.lqJustNow,
    secondsAgo: s.lqSecondsAgo,
    minutesAgo: s.tbMinutesAgo,
  };
}

export interface TopicBrowserPanelProps {
  topics: readonly TopicEntry[];
  /** 受控置顶列表；不传时由组件内部状态托管 */
  watchedTopics?: readonly string[];
  onToggleWatch?: (topicName: string) => void;
  /** 已送入遥测图表的 topic 集合（用于按钮高亮） */
  pinnedChartTopics?: ReadonlySet<string>;
  /** 一键送入遥测图表回调 */
  onPinToChart?: (payload: PinToChartPayload) => void;
  /** 自定义导出拦截器（默认调用 exportSave.saveText 下载或系统另存） */
  onExport?: (kind: 'csv' | 'json', content: string, filename: string) => void | Promise<void>;
  /** 当前参考时间戳（ms，用于计算“几秒前”） */
  nowMs?: number;
  robotNames?: Record<number, string>;
  i18n?: Strings;
  strings?: Partial<TopicBrowserStrings>;
  compact?: boolean;
  className?: string;
}

function safeSparkPoints(points: readonly { tMs: number; v: number }[]): Array<{ tMs: number; v: number }> {
  const out: Array<{ tMs: number; v: number }> = [];
  const start = Math.max(0, points.length - 240);
  for (let i = start; i < points.length; i++) {
    const p = points[i]!;
    if (Number.isFinite(p.tMs) && Number.isFinite(p.v)) out.push(p);
  }
  return out;
}

function formatAge(updatedAtMs: number, nowMs: number, s: TopicBrowserStrings): string {
  if (!Number.isFinite(updatedAtMs) || !Number.isFinite(nowMs)) return '—';
  const diffSec = Math.max(0, (nowMs - updatedAtMs) / 1000);
  if (diffSec < 0.8) return s.justNow;
  if (diffSec < 60) return s.secondsAgo(diffSec);
  return s.minutesAgo(Math.floor(diffSec / 60));
}

export function TopicBrowserPanel({
  topics,
  watchedTopics,
  onToggleWatch,
  pinnedChartTopics,
  onPinToChart,
  onExport,
  nowMs,
  robotNames,
  i18n,
  strings,
  compact = false,
  className = '',
}: TopicBrowserPanelProps): JSX.Element {
  const S = useMemo<TopicBrowserStrings>(
    () => ({
      ...(i18n ? topicBrowserStringsFromI18n(i18n) : DEFAULT_TOPIC_BROWSER_STRINGS),
      ...strings,
    }),
    [i18n, strings],
  );

  const [query, setQuery] = useState('');
  const [robotFilter, setRobotFilter] = useState<TopicRobotFilter>('all');
  const [typeFilter, setTypeFilter] = useState<TopicTypeFilter>('all');
  const [watchedOnly, setWatchedOnly] = useState(false);
  const [plottableOnly, setPlottableOnly] = useState(false);
  const [internalWatched, setInternalWatched] = useState<string[]>([]);
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(() => new Set(['/roboatc']));
  const [exportNotice, setExportNotice] = useState<string | null>(null);

  const activeWatchedList = watchedTopics ?? internalWatched;
  const watchedSet = useMemo(() => new Set(activeWatchedList), [activeWatchedList]);

  const handleToggleWatch = useCallback(
    (topicName: string) => {
      if (onToggleWatch) {
        onToggleWatch(topicName);
        return;
      }
      setInternalWatched((prev) =>
        prev.includes(topicName) ? prev.filter((x) => x !== topicName) : [...prev, topicName],
      );
    },
    [onToggleWatch],
  );

  const availableRobots = useMemo(() => extractAvailableRobots(topics), [topics]);

  const filtered = useMemo(
    () =>
      filterTopics(
        topics,
        {
          query,
          robot: robotFilter,
          dataType: typeFilter,
          watchedOnly,
          plottableOnly,
        },
        watchedSet,
      ),
    [topics, query, robotFilter, typeFilter, watchedOnly, plottableOnly, watchedSet],
  );

  const tree = useMemo(() => buildTopicTree(filtered), [filtered]);
  const allBranches = useMemo(() => collectAllBranchPaths(tree), [tree]);

  // 关键字搜索或过滤缩小范围时自动展开全部命中目录，避免结果藏在折叠节点内
  const effectiveExpanded = useMemo(() => {
    if (query.trim().length > 0 || watchedOnly) {
      return new Set(allBranches);
    }
    return expandedPaths;
  }, [query, watchedOnly, allBranches, expandedPaths]);

  const rows = useMemo(
    () => flattenVisibleTree(tree, effectiveExpanded),
    [tree, effectiveExpanded],
  );

  const watchedEntries = useMemo(() => {
    if (activeWatchedList.length === 0) return [];
    const byName = new Map<string, TopicEntry>();
    for (const t of topics) byName.set(t.name, t);
    const out: TopicEntry[] = [];
    for (const name of activeWatchedList) {
      const hit = byName.get(name);
      if (hit) out.push(hit);
    }
    return out;
  }, [topics, activeWatchedList]);

  const refNowMs = nowMs ?? Date.now();

  const toggleNode = useCallback((id: string) => {
    setExpandedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const handleExpandAll = useCallback(() => {
    setExpandedPaths(new Set(allBranches));
  }, [allBranches]);

  const handleCollapseAll = useCallback(() => {
    setExpandedPaths(new Set());
  }, []);

  const handleExport = useCallback(
    async (kind: 'csv' | 'json') => {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const filename = `roboatc-topics-${stamp}.${kind}`;
      const content =
        kind === 'csv'
          ? exportTopicsToCsv(filtered, watchedSet)
          : exportTopicsToJson(filtered, { watchedTopics: activeWatchedList });

      try {
        let saved = true;
        if (onExport) {
          await onExport(kind, content, filename);
        } else {
          saved = await saveText(
            content,
            filename,
            kind === 'csv' ? 'text/csv;charset=utf-8' : 'application/json;charset=utf-8',
          );
        }
        if (saved) {
          setExportNotice(
            kind === 'csv' ? S.exportedCsvNotice(filtered.length) : S.exportedJsonNotice(filtered.length),
          );
        }
      } catch {
        // 取消另存或文件系统异常时静默恢复，不中断浏览器面板
      }
    },
    [filtered, watchedSet, activeWatchedList, onExport, S],
  );

  const handlePinChart = useCallback(
    (entry: TopicEntry) => {
      if (!onPinToChart || !entry.plottable) return;
      onPinToChart(buildPinToChartPayloadFromEntry(entry));
    },
    [onPinToChart],
  );

  const formatRobotOption = (id: RobotId): string => {
    const custom = robotNames?.[id];
    return custom ? `#${id} ${custom}` : `#${id}`;
  };

  return (
    <section
      className={`ltt-panel tb-panel ${compact ? 'is-compact' : ''} ${className}`.trim()}
      data-testid="topic-browser-panel"
      aria-label={S.title}
    >
      <header className="ltt-header">
        <div className="ltt-title-group">
          <h2 className="ltt-title">{S.title}</h2>
          <span className="ltt-pill is-neutral" data-testid="tb-count-summary">
            {S.countSummary(filtered.length, topics.length)}
          </span>
          {exportNotice && (
            <span className="tb-export-notice" role="status" data-testid="tb-export-notice">
              {exportNotice}
            </span>
          )}
        </div>
        <div className="ltt-header-actions">
          <button
            type="button"
            className="ltt-btn"
            disabled={filtered.length === 0}
            onClick={() => void handleExport('csv')}
            data-testid="tb-export-csv"
          >
            {S.exportCsv}
          </button>
          <button
            type="button"
            className="ltt-btn"
            disabled={filtered.length === 0}
            onClick={() => void handleExport('json')}
            data-testid="tb-export-json"
          >
            {S.exportJson}
          </button>
        </div>
      </header>

      <div className="tb-toolbar" data-testid="tb-toolbar">
        <div className="tb-search-wrap">
          <input
            type="search"
            className="ltt-input tb-search-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={S.searchPlaceholder}
            aria-label={S.searchPlaceholder}
            data-testid="tb-search-input"
          />
          {query && (
            <button
              type="button"
              className="tb-search-clear"
              onClick={() => setQuery('')}
              aria-label={S.clearSearch}
            >
              ×
            </button>
          )}
        </div>

        <select
          className="ltt-select"
          aria-label={S.robotAll}
          value={robotFilter === 'all' || robotFilter === 'global' ? robotFilter : String(robotFilter)}
          onChange={(e) => {
            const v = e.target.value;
            setRobotFilter(v === 'all' || v === 'global' ? v : Number(v));
          }}
          data-testid="tb-filter-robot"
        >
          <option value="all">{S.robotAll}</option>
          <option value="global">{S.robotGlobal}</option>
          {availableRobots.map((r) => (
            <option key={r} value={String(r)}>
              {formatRobotOption(r)}
            </option>
          ))}
        </select>

        <select
          className="ltt-select"
          aria-label={S.typeAll}
          value={typeFilter}
          onChange={(e) => setTypeFilter(e.target.value)}
          data-testid="tb-filter-type"
        >
          <option value="all">{S.typeAll}</option>
          <option value="numeric">{S.typeNumeric}</option>
          <option value="boolean">{S.typeBoolean}</option>
          <option value="string">{S.typeString}</option>
          <option value="json">{S.typeJson}</option>
          <option value="array">{S.typeArray}</option>
          <option value="raw">{S.typeRaw}</option>
        </select>

        <button
          type="button"
          className={`ltt-chip ${watchedOnly ? 'is-active' : ''}`}
          aria-pressed={watchedOnly}
          onClick={() => setWatchedOnly((v) => !v)}
          data-testid="tb-toggle-watched"
        >
          {S.onlyWatched} ({watchedEntries.length})
        </button>

        <button
          type="button"
          className={`ltt-chip ${plottableOnly ? 'is-active' : ''}`}
          aria-pressed={plottableOnly}
          onClick={() => setPlottableOnly((v) => !v)}
          data-testid="tb-toggle-plottable"
        >
          {S.onlyPlottable}
        </button>

        <div className="tb-tree-controls">
          <button type="button" className="ltt-btn is-subtle" onClick={handleExpandAll} data-testid="tb-expand-all">
            {S.expandAll}
          </button>
          <button type="button" className="ltt-btn is-subtle" onClick={handleCollapseAll} data-testid="tb-collapse-all">
            {S.collapseAll}
          </button>
        </div>
      </div>

      {watchedEntries.length > 0 && (
        <div className="tb-watch-strip" data-testid="tb-watch-strip">
          <div className="tb-watch-head">{S.watchSectionTitle(watchedEntries.length)}</div>
          <div className="tb-watch-grid">
            {watchedEntries.map((entry) => {
              const charted = pinnedChartTopics?.has(entry.name) === true;
              const spark = entry.plottable ? safeSparkPoints(entry.history) : [];
              return (
                <div key={entry.name} className="tb-watch-card" data-testid={`tb-watch-card-${entry.name}`}>
                  <div className="tb-watch-top">
                    <span className="tb-watch-name" title={entry.name}>
                      {entry.name}
                    </span>
                    <span className={`tb-type-badge is-${entry.category}`}>{entry.type}</span>
                  </div>
                  <div className="tb-watch-mid">
                    <code className="tb-value-code" title={formatTopicValue(entry.value, 512)}>
                      {formatTopicValue(entry.value, 48)}
                    </code>
                    {spark.length >= 2 && (
                      <span className="tb-spark-wrap">
                        <Sparkline data={spark} width={68} height={18} />
                      </span>
                    )}
                  </div>
                  <div className="tb-watch-actions">
                    <span className="tb-age">{formatAge(entry.updatedAtMs, refNowMs, S)}</span>
                    {onPinToChart && entry.plottable && (
                      <button
                        type="button"
                        className={`ltt-mini-btn ${charted ? 'is-active' : ''}`}
                        onClick={() => handlePinChart(entry)}
                      >
                        {charted ? S.pinnedToChart : S.pinToChart}
                      </button>
                    )}
                    <button
                      type="button"
                      className="ltt-mini-btn"
                      onClick={() => handleToggleWatch(entry.name)}
                    >
                      {S.watchUnpin}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {topics.length === 0 ? (
        <p className="ltt-empty" data-testid="tb-empty">
          {S.emptyTopics}
        </p>
      ) : rows.length === 0 ? (
        <p className="ltt-empty" data-testid="tb-empty-filtered">
          {S.emptyFiltered}
        </p>
      ) : (
        <div className="tb-table-wrap" role="tree" aria-label={S.title} data-testid="tb-tree">
          <div className="tb-table-head" role="row">
            <span>{S.colTopic}</span>
            <span>{S.colType}</span>
            <span>{S.colValue}</span>
            <span>{S.colTrend}</span>
            <span>{S.colUpdated}</span>
            <span>{S.colActions}</span>
          </div>
          <div className="tb-table-body">
            {rows.map(({ node, depth, hasChildren, expanded }) => {
              const entry = node.topic;
              const isWatched = entry ? watchedSet.has(entry.name) : false;
              const isCharted = entry ? pinnedChartTopics?.has(entry.name) === true : false;
              const spark = entry && entry.plottable ? safeSparkPoints(entry.history) : [];
              return (
                <div
                  key={node.id}
                  className={`tb-row ${hasChildren ? 'is-branch' : 'is-leaf'} ${isWatched ? 'is-watched' : ''}`}
                  role="treeitem"
                  aria-expanded={hasChildren ? expanded : undefined}
                  aria-level={depth + 1}
                  data-testid={`tb-row-${node.id}`}
                >
                  <div className="tb-cell-name" style={{ paddingInlineStart: `${depth * 16 + 6}px` }}>
                    {hasChildren ? (
                      <button
                        type="button"
                        className="tb-disclosure"
                        onClick={() => toggleNode(node.id)}
                        aria-label={node.segment}
                      >
                        <span className="tb-chevron" aria-hidden="true">
                          {expanded ? '▾' : '▸'}
                        </span>
                        <span className="tb-seg-name">{node.segment}</span>
                        <span className="tb-branch-count">{node.topicCount}</span>
                      </button>
                    ) : (
                      <span className="tb-leaf-label" title={node.fullPath}>
                        <span className="tb-leaf-dot" aria-hidden="true" />
                        <span className="tb-seg-name">{node.segment}</span>
                      </span>
                    )}
                  </div>

                  <div className="tb-cell-type">
                    {entry ? (
                      <span className={`tb-type-badge is-${entry.category}`}>{entry.type}</span>
                    ) : (
                      <span className="tb-muted">—</span>
                    )}
                  </div>

                  <div className="tb-cell-value">
                    {entry ? (
                      <code className="tb-value-code" title={formatTopicValue(entry.value, 512)}>
                        {formatTopicValue(entry.value, 72)}
                      </code>
                    ) : (
                      <span className="tb-muted">—</span>
                    )}
                  </div>

                  <div className="tb-cell-trend">
                    {spark.length >= 2 ? (
                      <span className="tb-spark-wrap">
                        <Sparkline data={spark} width={64} height={18} />
                      </span>
                    ) : (
                      <span className="tb-muted">—</span>
                    )}
                  </div>

                  <div className="tb-cell-age">
                    {entry ? (
                      <span className="tb-age" title={`#${entry.updateCount}`}>
                        {formatAge(entry.updatedAtMs, refNowMs, S)}
                      </span>
                    ) : (
                      <span className="tb-muted">—</span>
                    )}
                  </div>

                  <div className="tb-cell-actions">
                    {entry && (
                      <>
                        <button
                          type="button"
                          className={`ltt-mini-btn ${isWatched ? 'is-active' : ''}`}
                          onClick={() => handleToggleWatch(entry.name)}
                          title={isWatched ? S.watchUnpin : S.watchPin}
                          data-testid={`tb-watch-btn-${entry.name}`}
                        >
                          {isWatched ? '★' : '☆'}
                        </button>
                        {onPinToChart && entry.plottable && (
                          <button
                            type="button"
                            className={`ltt-mini-btn ${isCharted ? 'is-active' : ''}`}
                            onClick={() => handlePinChart(entry)}
                            data-testid={`tb-chart-btn-${entry.name}`}
                          >
                            {isCharted ? S.pinnedToChart : S.pinToChart}
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}
