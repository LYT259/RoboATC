/**
 * topicBrowserModel —— §8.5 通用 NT4 Topic 浏览器纯逻辑模型。
 *
 * 能力边界：
 *  - 分层树构建：将扁平 NT4 路径（如 `/roboatc/8810/pose`）归一化并构建有序可折叠树；
 *  - 筛选：关键字（多词 AND）、机器人队号（含全局 topic）、数据类型类别、仅置顶、仅可绘图；
 *  - 置顶观测清单（watch list）与单 topic 数值历史有界环形缓冲（防内存泄漏，直接产出 TelemetryPoint[]）；
 *  - 一键加图数据负载（PinToChartPayload），无缝对接 MechanismChart / 遥测图表；
 *  - 安全转义的 CSV（防公式注入 + RFC 4180 逗号/引号/换行转义）与 JSON 快照导出；
 *  - 纯 TS（兼容 Node 原生 type-stripping），零 DOM/React 运行期依赖。
 */
import type { RobotId } from '@roboatc/show-protocol';
import type { TelemetryPoint } from './useTelemetry.ts';

export type Nt4TopicTypeCategory = 'numeric' | 'boolean' | 'string' | 'json' | 'array' | 'raw' | 'unknown';
export type TopicTypeFilter = 'all' | Nt4TopicTypeCategory | string;
export type TopicRobotFilter = 'all' | 'global' | RobotId;

export interface TopicUpdateInput {
  /** NT4 主题路径，如 /roboatc/8810/pose */
  name: string;
  /** NT4 类型串，如 double / boolean / string / json / double[] / raw */
  type?: string;
  /** 最新值 */
  value: unknown;
  /** 收到更新的本地时间戳（ms） */
  updatedAtMs?: number;
  /** 可选服务端微秒时间戳 */
  serverTimestampUs?: number | null;
  /** 可选显式指定归属机器人（未传时自动从路径解析） */
  robot?: RobotId | null;
}

export interface TopicEntry {
  name: string;
  robot: RobotId | null;
  type: string;
  category: Nt4TopicTypeCategory;
  value: unknown;
  /** 适合迷你趋势线和图表绘制的有限数值；非数值或 NaN/Infinity 为 null */
  numericValue: number | null;
  /** 该 topic 是否支持送入数值曲线图 */
  plottable: boolean;
  updatedAtMs: number;
  serverTimestampUs: number | null;
  updateCount: number;
  /** 有界数值历史序列（TelemetryPoint[]，可直接喂给 Sparkline 或 onPinToChart） */
  history: TelemetryPoint[];
}

export interface TopicTreeNode {
  /** 节点完整路径标识（例如 `/roboatc/8810`） */
  id: string;
  /** 当前层级段名称（例如 `8810`） */
  segment: string;
  /** 完整路径 */
  fullPath: string;
  /** 层级深度（顶层为 0） */
  depth: number;
  /** 若该路径本身也是一个已发布的 topic，则挂在此处（兼容混合节点） */
  topic: TopicEntry | null;
  /** 子节点（文件夹优先、自然数字升序） */
  children: TopicTreeNode[];
  /** 子树（含自身）内包含的 topic 总数 */
  topicCount: number;
}

export interface VisibleTopicTreeRow {
  node: TopicTreeNode;
  depth: number;
  hasChildren: boolean;
  expanded: boolean;
}

export interface TopicFilter {
  /** 关键字（不区分大小写，空格分词 AND 匹配路径/类型/当前值） */
  query?: string;
  /** 按机器人筛选：'all' | 'global'（无归属机器人）| 具体队号 */
  robot?: TopicRobotFilter;
  /** 按数据类型筛选：'all' | 分类名（numeric/boolean/string/json/array/raw）| 精确 NT4 类型串 */
  dataType?: TopicTypeFilter;
  /** 仅显示置顶观测清单内的 topic */
  watchedOnly?: boolean;
  /** 仅显示可绘图（有限数值/布尔）的 topic */
  plottableOnly?: boolean;
}

export interface PinToChartPayload {
  topic: string;
  label: string;
  robot: RobotId | null;
  type: string;
  latestValue: number | null;
  points: TelemetryPoint[];
}

export interface TopicBrowserStoreConfig {
  /** 单个 topic 数值历史环形缓冲容量上限（默认 240） */
  maxHistoryPoints: number;
  /** 历史滑动窗口保留时长（ms，默认 120_000 = 2 分钟） */
  historyWindowMs: number;
  /** 最大跟踪 topic 数量上限（超限时淘汰最久未更新且未置顶的 topic，默认 2000） */
  maxTopics: number;
  /** 最大置顶观测数量上限（默认 64） */
  maxWatched: number;
}

export const DEFAULT_TOPIC_BROWSER_CONFIG: Readonly<TopicBrowserStoreConfig> = {
  maxHistoryPoints: 240,
  historyWindowMs: 120_000,
  maxTopics: 2000,
  maxWatched: 64,
};

/** 归一化 NT4 topic 路径：折叠连续斜杠、去末尾多余斜杠、确保以 `/` 开头 */
export function normalizeTopicPath(raw: string): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const parts = trimmed.split('/').filter((s) => s.length > 0);
  if (parts.length === 0) return '/';
  return '/' + parts.join('/');
}

/** 从标准 RoboATC NT4 路径（如 `/roboatc/8810/pose` 或 `/robot/9001/...`）提取队号 */
export function inferRobotFromTopicPath(topicPath: string): RobotId | null {
  const norm = normalizeTopicPath(topicPath);
  const parts = norm.split('/').filter(Boolean);
  if (parts.length >= 2) {
    const first = parts[0]!.toLowerCase();
    if (first === 'roboatc' || first === 'robot' || first === 'robots') {
      const candidate = parts[1]!;
      if (/^\d{1,6}$/.test(candidate)) {
        const n = Number(candidate);
        if (Number.isInteger(n) && n > 0 && n <= 999_999) return n;
      }
    }
  }
  return null;
}

/** 根据 NT4 类型串与运行期值推断标准化类型串 */
export function inferNt4Type(value: unknown, declaredType?: string): string {
  if (typeof declaredType === 'string' && declaredType.trim().length > 0) {
    return declaredType.trim().toLowerCase();
  }
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'number') return Number.isInteger(value) ? 'int' : 'double';
  if (typeof value === 'string') {
    const s = value.trim();
    if ((s.startsWith('{') && s.endsWith('}')) || (s.startsWith('[') && s.endsWith(']'))) {
      try {
        JSON.parse(s);
        return 'json';
      } catch {
        return 'string';
      }
    }
    return 'string';
  }
  if (value instanceof Uint8Array) return 'raw';
  if (Array.isArray(value)) {
    if (value.length === 0) return 'double[]';
    if (value.every((v) => typeof v === 'boolean')) return 'boolean[]';
    if (value.every((v) => typeof v === 'number')) return 'double[]';
    if (value.every((v) => typeof v === 'string')) return 'string[]';
    return 'json';
  }
  if (value !== null && typeof value === 'object') return 'json';
  return 'unknown';
}

export function classifyNt4Type(typeStr: string): Nt4TopicTypeCategory {
  const t = typeStr.toLowerCase();
  if (t.endsWith('[]')) return 'array';
  if (t === 'double' || t === 'float' || t === 'int' || t === 'number') return 'numeric';
  if (t === 'boolean' || t === 'bool') return 'boolean';
  if (t === 'json') return 'json';
  if (t === 'string') return 'string';
  if (t === 'raw' || t === 'msgpack' || t === 'protobuf') return 'raw';
  return 'unknown';
}

/** 提取可绘图的有限标量数值（number 需有限；boolean 映射为 1/0；其余返回 null） */
export function extractPlottableNumber(value: unknown, typeStr: string): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? (Object.is(value, -0) ? 0 : value) : null;
  }
  if (typeof value === 'boolean') {
    return value ? 1 : 0;
  }
  if (typeof value === 'string' && classifyNt4Type(typeStr) === 'numeric') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** 安全格式化任意 NT4 值为可读单行文本（永不抛异常） */
export function formatTopicValue(value: unknown, maxLen = 120): string {
  const clamp = (s: string): string => (s.length > maxLen ? `${s.slice(0, Math.max(1, maxLen - 1))}…` : s);
  if (value === null || value === undefined) return '—';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return String(value);
    if (Object.is(value, -0)) return '0';
    if (Number.isInteger(value)) return String(value);
    return Math.abs(value) >= 1000 ? value.toFixed(1) : value.toFixed(3).replace(/\.?0+$/, '');
  }
  if (typeof value === 'bigint') return clamp(value.toString());
  if (typeof value === 'string') return clamp(value.replace(/\r?\n/g, ' '));
  if (value instanceof Uint8Array) {
    const preview = Array.from(value.slice(0, 8), (b) => b.toString(16).padStart(2, '0')).join(' ');
    return clamp(`<raw ${value.length}B${preview ? ': ' + preview : ''}${value.length > 8 ? ' …' : ''}>`);
  }
  if (Array.isArray(value)) {
    const items = value.slice(0, 8).map((v) => formatTopicValue(v, 24));
    const suffix = value.length > 8 ? `, …(${value.length})` : '';
    return clamp(`[${items.join(', ')}${suffix}]`);
  }
  try {
    return clamp(JSON.stringify(sanitizeForJson(value)));
  } catch {
    return '<unserializable>';
  }
}

/** 自然排序比较器（支持数字段按数值比较：8810 < 9001 < 9010） */
function compareNatural(a: string, b: string): number {
  const aNum = /^\d+$/.test(a);
  const bNum = /^\d+$/.test(b);
  if (aNum && bNum) {
    const diff = Number(a) - Number(b);
    if (diff !== 0) return diff;
  }
  return a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' });
}

interface MutableTreeNode {
  id: string;
  segment: string;
  fullPath: string;
  depth: number;
  topic: TopicEntry | null;
  childrenMap: Map<string, MutableTreeNode>;
}

/**
 * 将扁平 NT4 TopicEntry 列表构建为有序可折叠分层树。
 */
export function buildTopicTree(topics: readonly TopicEntry[]): TopicTreeNode[] {
  const roots = new Map<string, MutableTreeNode>();

  for (const entry of topics) {
    const norm = normalizeTopicPath(entry.name);
    if (!norm) continue;
    const segments = norm.split('/').filter(Boolean);
    if (segments.length === 0) {
      // 极少数根路径 '/' 本身
      let root = roots.get('/');
      if (!root) {
        root = { id: '/', segment: '/', fullPath: '/', depth: 0, topic: null, childrenMap: new Map() };
        roots.set('/', root);
      }
      root.topic = entry;
      continue;
    }

    let currentMap = roots;
    let accum = '';
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!;
      accum += '/' + seg;
      let node = currentMap.get(seg);
      if (!node) {
        node = {
          id: accum,
          segment: seg,
          fullPath: accum,
          depth: i,
          topic: null,
          childrenMap: new Map(),
        };
        currentMap.set(seg, node);
      }
      if (i === segments.length - 1) {
        node.topic = entry;
      }
      currentMap = node.childrenMap;
    }
  }

  const finalize = (m: MutableTreeNode): TopicTreeNode => {
    const children = [...m.childrenMap.values()].map(finalize);
    // 文件夹（有子节点）优先排前，同类按自然数字序排列
    children.sort((a, b) => {
      const aFolder = a.children.length > 0 ? 0 : 1;
      const bFolder = b.children.length > 0 ? 0 : 1;
      if (aFolder !== bFolder) return aFolder - bFolder;
      return compareNatural(a.segment, b.segment);
    });
    let topicCount = m.topic ? 1 : 0;
    for (const c of children) topicCount += c.topicCount;
    return {
      id: m.id,
      segment: m.segment,
      fullPath: m.fullPath,
      depth: m.depth,
      topic: m.topic,
      children,
      topicCount,
    };
  };

  const out = [...roots.values()].map(finalize);
  out.sort((a, b) => {
    const aFolder = a.children.length > 0 ? 0 : 1;
    const bFolder = b.children.length > 0 ? 0 : 1;
    if (aFolder !== bFolder) return aFolder - bFolder;
    return compareNatural(a.segment, b.segment);
  });
  return out;
}

/** 收集树中所有非叶节点路径（用于“全部展开”） */
export function collectAllBranchPaths(roots: readonly TopicTreeNode[]): string[] {
  const paths: string[] = [];
  const walk = (nodes: readonly TopicTreeNode[]): void => {
    for (const n of nodes) {
      if (n.children.length > 0) {
        paths.push(n.id);
        walk(n.children);
      }
    }
  };
  walk(roots);
  return paths;
}

/** 按当前展开集合将树拍平为可见行列表 */
export function flattenVisibleTree(
  roots: readonly TopicTreeNode[],
  expandedPaths: ReadonlySet<string>,
): VisibleTopicTreeRow[] {
  const rows: VisibleTopicTreeRow[] = [];
  const walk = (nodes: readonly TopicTreeNode[]): void => {
    for (const node of nodes) {
      const hasChildren = node.children.length > 0;
      const expanded = hasChildren && expandedPaths.has(node.id);
      rows.push({ node, depth: node.depth, hasChildren, expanded });
      if (expanded) {
        walk(node.children);
      }
    }
  };
  walk(roots);
  return rows;
}

/** 按关键字、机器人、数据类型、置顶/可绘图条件筛选 topic */
export function filterTopics(
  topics: readonly TopicEntry[],
  filter: TopicFilter,
  watchedSet?: ReadonlySet<string>,
): TopicEntry[] {
  const tokens = (filter.query ?? '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  const robotFilter = filter.robot ?? 'all';
  const typeFilter = (filter.dataType ?? 'all').toLowerCase();
  const watchedOnly = filter.watchedOnly === true;
  const plottableOnly = filter.plottableOnly === true;

  return topics.filter((entry) => {
    if (watchedOnly && (!watchedSet || !watchedSet.has(entry.name))) return false;
    if (plottableOnly && !entry.plottable) return false;

    if (robotFilter === 'global') {
      if (entry.robot !== null) return false;
    } else if (robotFilter !== 'all') {
      if (entry.robot !== robotFilter) return false;
    }

    if (typeFilter !== 'all') {
      if (entry.category !== typeFilter && entry.type.toLowerCase() !== typeFilter) {
        return false;
      }
    }

    if (tokens.length > 0) {
      const hay = `${entry.name} ${entry.type} ${formatTopicValue(entry.value, 160)}`.toLowerCase();
      for (const tok of tokens) {
        if (!hay.includes(tok)) return false;
      }
    }

    return true;
  });
}

export function extractAvailableRobots(topics: readonly TopicEntry[]): RobotId[] {
  const set = new Set<RobotId>();
  for (const t of topics) {
    if (t.robot !== null) set.add(t.robot);
  }
  return [...set].sort((a, b) => a - b);
}

export function extractAvailableTypes(topics: readonly TopicEntry[]): string[] {
  const set = new Set<string>();
  for (const t of topics) {
    set.add(t.type);
  }
  return [...set].sort((a, b) => a.localeCompare(b, 'en'));
}

/**
 * 固定容量数值历史环（O(1) 追加，杜绝内存泄漏）。
 */
class BoundedPointRing {
  private readonly buf: Array<TelemetryPoint | undefined>;
  private readonly cap: number;
  private head = 0;
  private count = 0;

  constructor(cap: number) {
    this.cap = Math.max(1, Math.floor(cap));
    this.buf = new Array<TelemetryPoint | undefined>(this.cap);
  }

  push(pt: TelemetryPoint): void {
    if (this.count < this.cap) {
      this.buf[(this.head + this.count) % this.cap] = pt;
      this.count++;
    } else {
      this.buf[this.head] = pt;
      this.head = (this.head + 1) % this.cap;
    }
  }

  pruneBefore(cutoffMs: number): void {
    while (this.count > 0) {
      const first = this.buf[this.head];
      if (!first || first.tMs >= cutoffMs) break;
      this.buf[this.head] = undefined;
      this.head = (this.head + 1) % this.cap;
      this.count--;
    }
  }

  toArray(): TelemetryPoint[] {
    const out: TelemetryPoint[] = new Array<TelemetryPoint>(this.count);
    for (let i = 0; i < this.count; i++) {
      out[i] = this.buf[(this.head + i) % this.cap] as TelemetryPoint;
    }
    return out;
  }

  get length(): number {
    return this.count;
  }
}

interface InternalTopicRecord {
  name: string;
  robot: RobotId | null;
  type: string;
  category: Nt4TopicTypeCategory;
  value: unknown;
  numericValue: number | null;
  plottable: boolean;
  updatedAtMs: number;
  serverTimestampUs: number | null;
  updateCount: number;
  historyRing: BoundedPointRing;
}

/**
 * TopicBrowserStore —— 维护 NT4 实时 topic 目录、置顶观测清单（watch list）与有界历史缓冲。
 */
export class TopicBrowserStore {
  private readonly cfg: TopicBrowserStoreConfig;
  private readonly records = new Map<string, InternalTopicRecord>();
  private readonly watchedOrder: string[] = [];
  private readonly watchedSet = new Set<string>();

  constructor(partialConfig?: Partial<TopicBrowserStoreConfig>) {
    const base = DEFAULT_TOPIC_BROWSER_CONFIG;
    const posInt = (v: number | undefined, fb: number): number =>
      typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : fb;
    const posNum = (v: number | undefined, fb: number): number =>
      typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fb;
    this.cfg = {
      maxHistoryPoints: posInt(partialConfig?.maxHistoryPoints, base.maxHistoryPoints),
      historyWindowMs: posNum(partialConfig?.historyWindowMs, base.historyWindowMs),
      maxTopics: posInt(partialConfig?.maxTopics, base.maxTopics),
      maxWatched: posInt(partialConfig?.maxWatched, base.maxWatched),
    };
  }

  get config(): Readonly<TopicBrowserStoreConfig> {
    return this.cfg;
  }

  get size(): number {
    return this.records.size;
  }

  /** 写入一条 NT4 topic 更新，自动维护有界数值历史与 topic 总量上限 */
  upsert(input: TopicUpdateInput): TopicEntry | null {
    const name = normalizeTopicPath(input?.name ?? '');
    if (!name) return null;

    const nowMs =
      typeof input.updatedAtMs === 'number' && Number.isFinite(input.updatedAtMs) && input.updatedAtMs >= 0
        ? input.updatedAtMs
        : Date.now();
    const serverTs =
      typeof input.serverTimestampUs === 'number' && Number.isFinite(input.serverTimestampUs)
        ? input.serverTimestampUs
        : null;

    const existing = this.records.get(name);
    const type = inferNt4Type(input.value, input.type ?? existing?.type);
    const category = classifyNt4Type(type);
    const numericValue = extractPlottableNumber(input.value, type);
    const robot =
      input.robot !== undefined
        ? input.robot !== null && Number.isInteger(input.robot) && input.robot > 0
          ? input.robot
          : null
        : existing?.robot ?? inferRobotFromTopicPath(name);

    let rec: InternalTopicRecord;
    if (existing) {
      rec = existing;
      rec.robot = robot;
      rec.type = type;
      rec.category = category;
      rec.value = input.value;
      rec.numericValue = numericValue;
      rec.plottable = numericValue !== null || rec.historyRing.length > 0;
      rec.updatedAtMs = nowMs;
      rec.serverTimestampUs = serverTs;
      rec.updateCount++;
    } else {
      if (this.records.size >= this.cfg.maxTopics) {
        this.evictOldestUnwatched();
      }
      rec = {
        name,
        robot,
        type,
        category,
        value: input.value,
        numericValue,
        plottable: numericValue !== null,
        updatedAtMs: nowMs,
        serverTimestampUs: serverTs,
        updateCount: 1,
        historyRing: new BoundedPointRing(this.cfg.maxHistoryPoints),
      };
      this.records.set(name, rec);
    }

    if (numericValue !== null) {
      rec.historyRing.push({ tMs: nowMs, v: numericValue });
      rec.historyRing.pruneBefore(nowMs - this.cfg.historyWindowMs);
      rec.plottable = true;
    }

    return this.toEntry(rec);
  }

  /** 批量写入更新 */
  upsertBatch(inputs: readonly TopicUpdateInput[]): number {
    let accepted = 0;
    for (const item of inputs) {
      if (this.upsert(item)) accepted++;
    }
    return accepted;
  }

  getTopic(name: string): TopicEntry | null {
    const norm = normalizeTopicPath(name);
    const rec = this.records.get(norm);
    return rec ? this.toEntry(rec) : null;
  }

  listTopics(): TopicEntry[] {
    const out: TopicEntry[] = [];
    for (const rec of this.records.values()) {
      out.push(this.toEntry(rec));
    }
    out.sort((a, b) => compareNatural(a.name, b.name));
    return out;
  }

  /** 置顶观测（支持在 topic 尚未上报前预先置顶） */
  watch(topicName: string): boolean {
    const norm = normalizeTopicPath(topicName);
    if (!norm) return false;
    if (this.watchedSet.has(norm)) return true;
    if (this.watchedOrder.length >= this.cfg.maxWatched) return false;
    this.watchedSet.add(norm);
    this.watchedOrder.push(norm);
    return true;
  }

  unwatch(topicName: string): boolean {
    const norm = normalizeTopicPath(topicName);
    if (!this.watchedSet.delete(norm)) return false;
    const idx = this.watchedOrder.indexOf(norm);
    if (idx >= 0) this.watchedOrder.splice(idx, 1);
    return true;
  }

  toggleWatch(topicName: string): boolean {
    const norm = normalizeTopicPath(topicName);
    if (!norm) return false;
    if (this.watchedSet.has(norm)) {
      this.unwatch(norm);
      return false;
    }
    return this.watch(norm);
  }

  isWatched(topicName: string): boolean {
    return this.watchedSet.has(normalizeTopicPath(topicName));
  }

  getWatchedNames(): string[] {
    return [...this.watchedOrder];
  }

  /** 返回按置顶顺序排列的已上报观测项 */
  getWatchedTopics(): TopicEntry[] {
    const out: TopicEntry[] = [];
    for (const name of this.watchedOrder) {
      const rec = this.records.get(name);
      if (rec) out.push(this.toEntry(rec));
    }
    return out;
  }

  /** 构建送入遥测图表（onPinToChart）的标准负载 */
  buildPinToChartPayload(topicName: string): PinToChartPayload | null {
    const entry = this.getTopic(topicName);
    if (!entry || !entry.plottable) return null;
    return buildPinToChartPayloadFromEntry(entry);
  }

  clear(): void {
    this.records.clear();
    this.watchedOrder.length = 0;
    this.watchedSet.clear();
  }

  private evictOldestUnwatched(): void {
    let oldestKey: string | null = null;
    let oldestMs = Number.POSITIVE_INFINITY;
    for (const [k, rec] of this.records) {
      if (this.watchedSet.has(k)) continue;
      if (rec.updatedAtMs < oldestMs) {
        oldestMs = rec.updatedAtMs;
        oldestKey = k;
      }
    }
    if (oldestKey !== null) {
      this.records.delete(oldestKey);
      return;
    }
    // 全部都被置顶时淘汰最旧的一条（防止无限增长）
    for (const [k, rec] of this.records) {
      if (rec.updatedAtMs < oldestMs) {
        oldestMs = rec.updatedAtMs;
        oldestKey = k;
      }
    }
    if (oldestKey !== null) {
      this.records.delete(oldestKey);
    }
  }

  private toEntry(rec: InternalTopicRecord): TopicEntry {
    return {
      name: rec.name,
      robot: rec.robot,
      type: rec.type,
      category: rec.category,
      value: rec.value,
      numericValue: rec.numericValue,
      plottable: rec.plottable,
      updatedAtMs: rec.updatedAtMs,
      serverTimestampUs: rec.serverTimestampUs,
      updateCount: rec.updateCount,
      history: rec.historyRing.toArray(),
    };
  }
}

export function buildPinToChartPayloadFromEntry(entry: TopicEntry): PinToChartPayload {
  const parts = entry.name.split('/').filter(Boolean);
  const shortName = parts.length > 0 ? parts[parts.length - 1]! : entry.name;
  const label = entry.robot !== null ? `#${entry.robot} ${shortName}` : shortName;
  return {
    topic: entry.name,
    label,
    robot: entry.robot,
    type: entry.type,
    latestValue: entry.numericValue,
    points: entry.history.map((p) => ({ tMs: p.tMs, v: p.v })),
  };
}

/**
 * CSV 单元格安全转义（OWASP 公式注入防护 + RFC 4180 引号/逗号/换行转义）。
 *
 * 规则：
 *  1. 有限 `number` 保持纯数字表达（如 `-3.14`），非有限 `NaN`/`Infinity` 输出空串；
 *  2. 任意字符串/文本若以 `=`、`+`、`-`、`@`、`\t`、`\r` 开头，或去前导空白后以 `=`、`+`、`-`、`@` 开头，
 *     一律前置单引号 `'` 中和电子表格公式注入；
 *  3. 含 `,`、`"`、`\n`、`\r` 的单元格用双引号包裹并将内部 `"` 翻倍为 `""`。
 */
export function escapeCsvCell(raw: unknown): string {
  if (raw === null || raw === undefined) return '';
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return '';
    return Object.is(raw, -0) ? '0' : String(raw);
  }
  if (typeof raw === 'boolean') {
    return raw ? 'true' : 'false';
  }

  let text = typeof raw === 'string' ? raw : formatTopicValue(raw, 4096);
  // 清除 NUL 字节防止部分解析器截断
  text = text.replace(/\u0000/g, '');

  const startsDangerous = /^[=+\-@\t\r]/.test(text) || /^\s+[=+\-@]/.test(text);
  if (startsDangerous) {
    text = `'${text}`;
  }

  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

/** 导出 Topic 列表快照为安全转义的 RFC 4180 CSV */
export function exportTopicsToCsv(
  topics: readonly TopicEntry[],
  watchedSet?: ReadonlySet<string>,
): string {
  const header = ['topic', 'robot', 'type', 'value', 'numeric_value', 'updated_at_ms', 'update_count', 'watched'];
  const lines: string[] = [header.join(',')];

  for (const t of topics) {
    const rawVal = typeof t.value === 'number' && Number.isFinite(t.value)
      ? t.value
      : typeof t.value === 'boolean'
        ? t.value
        : typeof t.value === 'string'
          ? t.value
          : formatTopicValue(t.value, 4096);
    const row = [
      escapeCsvCell(t.name),
      escapeCsvCell(t.robot ?? ''),
      escapeCsvCell(t.type),
      escapeCsvCell(rawVal),
      escapeCsvCell(t.numericValue),
      escapeCsvCell(Number.isFinite(t.updatedAtMs) ? Math.round(t.updatedAtMs) : ''),
      escapeCsvCell(t.updateCount),
      escapeCsvCell(watchedSet ? watchedSet.has(t.name) : false),
    ];
    lines.push(row.join(','));
  }

  return lines.join('\r\n') + '\r\n';
}

/** 导出单个或多个可绘图 Topic 的时间序列历史为安全 CSV */
export function exportTopicHistoryToCsv(topics: readonly TopicEntry[]): string {
  const lines: string[] = ['topic,robot,t_ms,value'];
  for (const t of topics) {
    for (const pt of t.history) {
      if (!Number.isFinite(pt.tMs) || !Number.isFinite(pt.v)) continue;
      lines.push(
        [
          escapeCsvCell(t.name),
          escapeCsvCell(t.robot ?? ''),
          escapeCsvCell(Math.round(pt.tMs)),
          escapeCsvCell(pt.v),
        ].join(','),
      );
    }
  }
  return lines.join('\r\n') + '\r\n';
}

/** 深度净化任意值为可安全 JSON.stringify 的结构（处理循环引用、过深嵌套、NaN/Infinity、BigInt、Uint8Array） */
function sanitizeForJson(value: unknown, seen = new WeakSet<object>(), depth = 0): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') {
    if (Number.isFinite(value)) return Object.is(value, -0) ? 0 : value;
    return String(value);
  }
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Uint8Array) {
    return {
      __type: 'raw',
      byteLength: value.length,
      hex: Array.from(value, (b) => b.toString(16).padStart(2, '0')).join(''),
    };
  }
  if (typeof value === 'object') {
    if (depth > 32) return '[MaxDepth]';
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        return value.map((item) => sanitizeForJson(item, seen, depth + 1));
      }
      const obj: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        obj[k] = sanitizeForJson(v, seen, depth + 1);
      }
      return obj;
    } finally {
      seen.delete(value);
    }
  }
  return String(value);
}

export interface TopicJsonSnapshot {
  schemaVersion: 1;
  exportedAt: string;
  topicCount: number;
  watchedTopics: string[];
  topics: Array<{
    name: string;
    robot: RobotId | null;
    type: string;
    category: Nt4TopicTypeCategory;
    value: unknown;
    numericValue: number | null;
    updatedAtMs: number;
    serverTimestampUs: number | null;
    updateCount: number;
    watched: boolean;
    history: TelemetryPoint[];
  }>;
}

/** 导出安全 JSON 快照字符串（支持 NaN/Infinity/BigInt/Uint8Array/循环对象容错） */
export function exportTopicsToJson(
  topics: readonly TopicEntry[],
  opts?: {
    watchedTopics?: readonly string[];
    exportedAt?: string;
    includeHistory?: boolean;
    pretty?: boolean;
  },
): string {
  const watchedList = opts?.watchedTopics ? [...opts.watchedTopics] : [];
  const watchedSet = new Set(watchedList);
  const includeHistory = opts?.includeHistory !== false;

  const payload: TopicJsonSnapshot = {
    schemaVersion: 1,
    exportedAt: opts?.exportedAt ?? new Date().toISOString(),
    topicCount: topics.length,
    watchedTopics: watchedList,
    topics: topics.map((t) => ({
      name: t.name,
      robot: t.robot,
      type: t.type,
      category: t.category,
      value: sanitizeForJson(t.value),
      numericValue: t.numericValue,
      updatedAtMs: Number.isFinite(t.updatedAtMs) ? t.updatedAtMs : 0,
      serverTimestampUs: t.serverTimestampUs,
      updateCount: t.updateCount,
      watched: watchedSet.has(t.name),
      history: includeHistory ? t.history.filter((p) => Number.isFinite(p.tMs) && Number.isFinite(p.v)) : [],
    })),
  };

  return JSON.stringify(payload, null, opts?.pretty === false ? undefined : 2);
}
