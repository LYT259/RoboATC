/**
 * linkQuality —— §10.6 完整链路质量诊断引擎（纯 TS 滑动窗口聚合器）。
 *
 * 设计要点：
 *  - 全程采用固定容量的有界环形缓冲（RingBuffer），杜绝长时间排练/演出下的内存泄漏；
 *  - 单机独立统计：RTT（min / avg / p95 / max / last）、抖动（jitterMs）、丢包率（packetLossPct）、
 *    NT4 吞吐（msgPerSec / bytesPerSec）、断连/重连事件时间线、综合健康评级（healthy / degraded / critical）；
 *  - 全部外部数值输入执行 fail-safe 校验（拒绝 NaN / Infinity / 负值），绝不向图表或 UI 传播脏数；
 *  - 与现有 useRobots（RobotState）、useMultiDs（MultiDsRobotStatus）、useTelemetry（TelemetryPoint）无缝对接；
 *  - 仅使用 Node 原生 type-stripping 兼容语法，无运行期 DOM/React 依赖，可直接单测。
 */
import type { MultiDsRobotStatus, RobotHealth, RobotId } from '@roboatc/show-protocol';
import type { TelemetryPoint } from './useTelemetry.ts';

export type LinkHealthGrade = 'healthy' | 'degraded' | 'critical';

export type LinkEventKind =
  | 'nt_connected'
  | 'nt_disconnected'
  | 'ds_linked'
  | 'ds_lost'
  | 'clock_linked'
  | 'clock_lost'
  | 'pose_live'
  | 'pose_stale'
  | 'estop_asserted'
  | 'estop_cleared';

export type LinkEventChannel = 'nt4' | 'ds' | 'clock' | 'pose' | 'safety';
export type LinkEventSeverity = 'info' | 'warn' | 'critical';

export interface LinkEvent {
  id: number;
  robot: RobotId;
  tMs: number;
  kind: LinkEventKind;
  channel: LinkEventChannel;
  severity: LinkEventSeverity;
  detail?: string;
}

export type LinkAlertCode =
  | 'nt_disconnected'
  | 'ds_lost'
  | 'clock_lost'
  | 'estop_latched'
  | 'pose_stale'
  | 'high_rtt'
  | 'high_jitter'
  | 'packet_loss'
  | 'frequent_disconnects'
  | 'robot_fault'
  | 'low_battery';

export interface LinkDiagnosticAlert {
  id: string;
  robot: RobotId;
  code: LinkAlertCode;
  severity: 'warn' | 'critical';
  metricValue?: number;
  thresholdValue?: number;
  detail?: string;
}

export interface RttStats {
  sampleCount: number;
  lastMs: number | null;
  minMs: number | null;
  avgMs: number | null;
  p95Ms: number | null;
  maxMs: number | null;
}

export interface LinkQualityThresholds {
  /** RTT 降级阈值（ms，默认 30） */
  rttWarnMs: number;
  /** RTT 严重告警阈值（ms，默认 80） */
  rttCritMs: number;
  /** 抖动降级阈值（ms，默认 10） */
  jitterWarnMs: number;
  /** 抖动严重告警阈值（ms，默认 30） */
  jitterCritMs: number;
  /** 丢包率降级阈值（%，默认 2） */
  lossWarnPct: number;
  /** 丢包率严重告警阈值（%，默认 10） */
  lossCritPct: number;
  /** 窗口内断连次数降级阈值（默认 1） */
  disconnectsWarnInWindow: number;
  /** 窗口内断连次数严重阈值（默认 3） */
  disconnectsCritInWindow: number;
  /** 电池低电压告警阈值（V，默认 11.5） */
  batteryWarnV: number;
  /** 电池严重低电压阈值（V，默认 11.0） */
  batteryCritV: number;
}

export const DEFAULT_LINK_THRESHOLDS: Readonly<LinkQualityThresholds> = {
  rttWarnMs: 30,
  rttCritMs: 80,
  jitterWarnMs: 10,
  jitterCritMs: 30,
  lossWarnPct: 2,
  lossCritPct: 10,
  disconnectsWarnInWindow: 1,
  disconnectsCritInWindow: 3,
  batteryWarnV: 11.5,
  batteryCritV: 11.0,
};

export interface LinkQualityConfig {
  /** 统计滑动窗口时长（ms，默认 60_000 = 60s） */
  windowMs: number;
  /** NT4 吞吐率统计子窗口（ms，默认 5_000 = 5s） */
  throughputWindowMs: number;
  /** NT4 吞吐率时间桶粒度（ms，默认 100） */
  throughputBucketMs: number;
  /** 单机 RTT 环形缓冲容量上限（默认 300） */
  maxRttSamples: number;
  /** 单机抖动环形缓冲容量上限（默认 300） */
  maxJitterSamples: number;
  /** 单机探测包结果环形缓冲容量上限（默认 600） */
  maxProbeSamples: number;
  /** 单机吞吐桶环形缓冲容量上限（默认 600） */
  maxThroughputBuckets: number;
  /** 单机断连/重连事件环形缓冲容量上限（默认 120） */
  maxEventsPerRobot: number;
  /** 全队合并事件时间线容量上限（默认 400） */
  maxGlobalEvents: number;
  /** 序列号跳变单次计入丢包上限，防重启/溢出瞬时淹没缓冲（默认 64） */
  maxSequenceGapPerPacket: number;
  /** 评级阈值 */
  thresholds: LinkQualityThresholds;
}

export const DEFAULT_LINK_QUALITY_CONFIG: Readonly<LinkQualityConfig> = {
  windowMs: 60_000,
  throughputWindowMs: 5_000,
  throughputBucketMs: 100,
  maxRttSamples: 300,
  maxJitterSamples: 300,
  maxProbeSamples: 600,
  maxThroughputBuckets: 600,
  maxEventsPerRobot: 120,
  maxGlobalEvents: 400,
  maxSequenceGapPerPacket: 64,
  thresholds: { ...DEFAULT_LINK_THRESHOLDS },
};

/** 与 useRobots.RobotState + useMultiDs.MultiDsRobotStatus 兼容的快照输入 */
export interface RobotLinkSnapshotInput {
  robot: RobotId;
  /** 会话内是否已发起连接（未发起连接时离线不误报严重故障） */
  linked?: boolean;
  /** NT4 WebSocket 是否已连接 */
  connected: boolean;
  /** 最近 1s 内是否持续收到位姿 */
  live?: boolean;
  /** NT4 最近 RTT（ms；-1 表示未知） */
  rttMs?: number;
  /** 机器人健康状态（来自 NT4 /roboatc/<id>/health） */
  health?: RobotHealth | null;
  /** multi-DS 状态（可选） */
  ds?: MultiDsRobotStatus | null;
  /** 本采样周期新增 NT4 消息条数（可选） */
  messageDelta?: number;
  /** 本采样周期新增 NT4 字节数（可选） */
  bytesDelta?: number;
  /** 本采样周期是否记录为探测丢包（可选） */
  probeLost?: boolean;
}

export interface RobotLinkMetrics {
  robot: RobotId;
  grade: LinkHealthGrade;
  /** 机器人是否在会话中已启用连接（null 表示纯探测模式未声明） */
  linked: boolean | null;
  ntConnected: boolean | null;
  dsLinked: boolean | null;
  clockLinked: boolean | null;
  live: boolean | null;
  estopped: boolean;
  dsState: 'disabled' | 'enabled' | 'estopped' | 'unknown';
  batteryVolts: number | null;
  fault: string | null;
  rtt: RttStats;
  /** 窗口内平均相邻 RTT 抖动（ms；不足 2 个样本时为 null） */
  jitterMs: number | null;
  /** 窗口内最大瞬时抖动（ms） */
  maxJitterMs: number | null;
  /** 窗口内丢包率（0~100%，无探测样本时为 0） */
  packetLossPct: number;
  packetsReceived: number;
  packetsLost: number;
  /** NT4 消息吞吐（条/秒） */
  msgPerSec: number;
  /** NT4 字节吞吐（字节/秒） */
  bytesPerSec: number;
  /** 窗口内断连次数（含 NT4 / DS / 时钟丢失） */
  disconnectsInWindow: number;
  /** 累计断连次数 */
  totalDisconnects: number;
  /** 最近一次断连时间（ms） */
  lastDisconnectAtMs: number | null;
  /** 最近一次活跃采样时间（ms） */
  lastSeenAtMs: number | null;
  /** 供 Sparkline 直接绘制的 RTT 时序 */
  rttSeries: TelemetryPoint[];
  /** 供 Sparkline 直接绘制的抖动时序 */
  jitterSeries: TelemetryPoint[];
  /** 该机器人近期事件（新到旧或旧到新：此处按时间升序） */
  events: LinkEvent[];
  /** 该机器人当前触发的诊断告警 */
  alerts: LinkDiagnosticAlert[];
}

export interface FleetLinkSummary {
  generatedAtMs: number;
  windowMs: number;
  totalRobots: number;
  healthyCount: number;
  degradedCount: number;
  criticalCount: number;
  worstGrade: LinkHealthGrade;
  fleetAvgRttMs: number | null;
  fleetP95RttMs: number | null;
  fleetMaxLossPct: number;
  totalMsgPerSec: number;
  totalBytesPerSec: number;
  recentDisconnectCount: number;
  rejectedSampleCount: number;
  robots: RobotLinkMetrics[];
  /** 全队合并事件时间线（按时间升序，调用方如需最新置顶可反转） */
  events: LinkEvent[];
  /** 全队活跃告警（critical 优先） */
  alerts: LinkDiagnosticAlert[];
}

/**
 * 固定容量有界环形缓冲（O(1) 写入，覆盖最旧槽位，防止长时运行内存泄漏）。
 */
export class RingBuffer<T> {
  private readonly buf: Array<T | undefined>;
  private readonly cap: number;
  private head = 0;
  private count = 0;

  constructor(capacity: number) {
    const safeCap = Number.isInteger(capacity) && capacity > 0 ? capacity : 1;
    this.cap = safeCap;
    this.buf = new Array<T | undefined>(safeCap);
  }

  get capacity(): number {
    return this.cap;
  }

  get length(): number {
    return this.count;
  }

  push(item: T): void {
    if (this.count < this.cap) {
      const tail = (this.head + this.count) % this.cap;
      this.buf[tail] = item;
      this.count++;
    } else {
      this.buf[this.head] = item;
      this.head = (this.head + 1) % this.cap;
    }
  }

  last(): T | undefined {
    if (this.count === 0) return undefined;
    const idx = (this.head + this.count - 1) % this.cap;
    return this.buf[idx];
  }

  at(index: number): T | undefined {
    if (index < 0 || index >= this.count) return undefined;
    return this.buf[(this.head + index) % this.cap];
  }

  /** 移除队头早于 cutoffMs 的元素（假定按时间非递减入队） */
  pruneBefore(cutoffMs: number, getTime: (item: T) => number): number {
    let removed = 0;
    while (this.count > 0) {
      const first = this.buf[this.head];
      if (first === undefined || getTime(first) >= cutoffMs) break;
      this.buf[this.head] = undefined;
      this.head = (this.head + 1) % this.cap;
      this.count--;
      removed++;
    }
    return removed;
  }

  toArray(): T[] {
    const out: T[] = new Array<T>(this.count);
    for (let i = 0; i < this.count; i++) {
      out[i] = this.buf[(this.head + i) % this.cap] as T;
    }
    return out;
  }

  clear(): void {
    this.buf.fill(undefined);
    this.head = 0;
    this.count = 0;
  }
}

interface ProbeOutcomeSample {
  tMs: number;
  ok: boolean;
}

interface ThroughputBucket {
  bucketStartMs: number;
  count: number;
  bytes: number;
}

interface RobotTracker {
  robot: RobotId;
  rttBuf: RingBuffer<TelemetryPoint>;
  jitterBuf: RingBuffer<TelemetryPoint>;
  probeBuf: RingBuffer<ProbeOutcomeSample>;
  throughputBuf: RingBuffer<ThroughputBucket>;
  eventBuf: RingBuffer<LinkEvent>;
  lastRttMs: number | null;
  lastRttAtMs: number | null;
  lastSeq: number | null;
  firstObservedMs: number | null;
  lastSeenAtMs: number | null;
  lastDisconnectAtMs: number | null;
  totalDisconnects: number;
  linked: boolean | null;
  ntConnected: boolean | null;
  dsLinked: boolean | null;
  clockLinked: boolean | null;
  live: boolean | null;
  estopped: boolean;
  dsState: 'disabled' | 'enabled' | 'estopped' | 'unknown';
  batteryVolts: number | null;
  fault: string | null;
  wasEverConnected: boolean;
}

function isValidRobotId(robot: unknown): robot is RobotId {
  return typeof robot === 'number' && Number.isInteger(robot) && robot > 0 && robot <= 999_999;
}

function isFiniteNonNeg(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

function sanitizeNowMs(nowMs: number | undefined): number | null {
  const v = nowMs === undefined ? Date.now() : nowMs;
  return isFiniteNonNeg(v) ? v : null;
}

/** 计算有序升序数组的分位数（nearest-rank，保证结果落在 [min, max] 且单调） */
export function computePercentileSorted(sortedAsc: readonly number[], percentile: number): number | null {
  if (sortedAsc.length === 0) return null;
  const p = Math.min(1, Math.max(0, percentile));
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.ceil(p * sortedAsc.length) - 1));
  return sortedAsc[idx] ?? null;
}

function gradeRank(g: LinkHealthGrade): number {
  if (g === 'critical') return 2;
  if (g === 'degraded') return 1;
  return 0;
}

function worstOf(a: LinkHealthGrade, b: LinkHealthGrade): LinkHealthGrade {
  return gradeRank(a) >= gradeRank(b) ? a : b;
}

function isDisconnectEvent(kind: LinkEventKind): boolean {
  return kind === 'nt_disconnected' || kind === 'ds_lost' || kind === 'clock_lost';
}

export class LinkQualityAggregator {
  private readonly cfg: LinkQualityConfig;
  private readonly trackers = new Map<RobotId, RobotTracker>();
  private readonly globalEvents: RingBuffer<LinkEvent>;
  private nextEventId = 1;
  private rejectedCount = 0;

  constructor(partialConfig?: Partial<Omit<LinkQualityConfig, 'thresholds'>> & { thresholds?: Partial<LinkQualityThresholds> }) {
    const base = DEFAULT_LINK_QUALITY_CONFIG;
    const positiveOr = (v: number | undefined, fallback: number): number =>
      typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fallback;
    const intPositiveOr = (v: number | undefined, fallback: number): number =>
      typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : fallback;

    const th = partialConfig?.thresholds ?? {};
    this.cfg = {
      windowMs: positiveOr(partialConfig?.windowMs, base.windowMs),
      throughputWindowMs: positiveOr(partialConfig?.throughputWindowMs, base.throughputWindowMs),
      throughputBucketMs: positiveOr(partialConfig?.throughputBucketMs, base.throughputBucketMs),
      maxRttSamples: intPositiveOr(partialConfig?.maxRttSamples, base.maxRttSamples),
      maxJitterSamples: intPositiveOr(partialConfig?.maxJitterSamples, base.maxJitterSamples),
      maxProbeSamples: intPositiveOr(partialConfig?.maxProbeSamples, base.maxProbeSamples),
      maxThroughputBuckets: intPositiveOr(partialConfig?.maxThroughputBuckets, base.maxThroughputBuckets),
      maxEventsPerRobot: intPositiveOr(partialConfig?.maxEventsPerRobot, base.maxEventsPerRobot),
      maxGlobalEvents: intPositiveOr(partialConfig?.maxGlobalEvents, base.maxGlobalEvents),
      maxSequenceGapPerPacket: intPositiveOr(partialConfig?.maxSequenceGapPerPacket, base.maxSequenceGapPerPacket),
      thresholds: {
        rttWarnMs: positiveOr(th.rttWarnMs, base.thresholds.rttWarnMs),
        rttCritMs: positiveOr(th.rttCritMs, base.thresholds.rttCritMs),
        jitterWarnMs: positiveOr(th.jitterWarnMs, base.thresholds.jitterWarnMs),
        jitterCritMs: positiveOr(th.jitterCritMs, base.thresholds.jitterCritMs),
        lossWarnPct: positiveOr(th.lossWarnPct, base.thresholds.lossWarnPct),
        lossCritPct: positiveOr(th.lossCritPct, base.thresholds.lossCritPct),
        disconnectsWarnInWindow: intPositiveOr(th.disconnectsWarnInWindow, base.thresholds.disconnectsWarnInWindow),
        disconnectsCritInWindow: intPositiveOr(th.disconnectsCritInWindow, base.thresholds.disconnectsCritInWindow),
        batteryWarnV: positiveOr(th.batteryWarnV, base.thresholds.batteryWarnV),
        batteryCritV: positiveOr(th.batteryCritV, base.thresholds.batteryCritV),
      },
    };
    this.globalEvents = new RingBuffer<LinkEvent>(this.cfg.maxGlobalEvents);
  }

  get config(): Readonly<LinkQualityConfig> {
    return this.cfg;
  }

  get rejectedSampleCount(): number {
    return this.rejectedCount;
  }

  private ensureTracker(robot: RobotId, nowMs: number): RobotTracker {
    let t = this.trackers.get(robot);
    if (!t) {
      t = {
        robot,
        rttBuf: new RingBuffer<TelemetryPoint>(this.cfg.maxRttSamples),
        jitterBuf: new RingBuffer<TelemetryPoint>(this.cfg.maxJitterSamples),
        probeBuf: new RingBuffer<ProbeOutcomeSample>(this.cfg.maxProbeSamples),
        throughputBuf: new RingBuffer<ThroughputBucket>(this.cfg.maxThroughputBuckets),
        eventBuf: new RingBuffer<LinkEvent>(this.cfg.maxEventsPerRobot),
        lastRttMs: null,
        lastRttAtMs: null,
        lastSeq: null,
        firstObservedMs: nowMs,
        lastSeenAtMs: nowMs,
        lastDisconnectAtMs: null,
        totalDisconnects: 0,
        linked: null,
        ntConnected: null,
        dsLinked: null,
        clockLinked: null,
        live: null,
        estopped: false,
        dsState: 'unknown',
        batteryVolts: null,
        fault: null,
        wasEverConnected: false,
      };
      this.trackers.set(robot, t);
    } else {
      if (t.firstObservedMs === null || nowMs < t.firstObservedMs) t.firstObservedMs = nowMs;
      if (t.lastSeenAtMs === null || nowMs > t.lastSeenAtMs) t.lastSeenAtMs = nowMs;
    }
    return t;
  }

  private pushEvent(
    tracker: RobotTracker,
    tMs: number,
    kind: LinkEventKind,
    channel: LinkEventChannel,
    severity: LinkEventSeverity,
    detail?: string,
  ): void {
    const ev: LinkEvent = {
      id: this.nextEventId++,
      robot: tracker.robot,
      tMs,
      kind,
      channel,
      severity,
      detail,
    };
    tracker.eventBuf.push(ev);
    this.globalEvents.push(ev);
    if (isDisconnectEvent(kind)) {
      tracker.totalDisconnects++;
      tracker.lastDisconnectAtMs = tMs;
    }
  }

  /**
   * 记录单次 RTT 往返延迟（ms）。
   * 拒绝 NaN / Infinity / 负值；合法样本同步计算相邻抖动并默认计为一次成功探测。
   */
  recordRtt(robot: RobotId, rttMs: number, nowMs?: number, opts?: { countAsProbe?: boolean }): boolean {
    const ts = sanitizeNowMs(nowMs);
    if (!isValidRobotId(robot) || !isFiniteNonNeg(rttMs) || ts === null) {
      this.rejectedCount++;
      return false;
    }
    const tracker = this.ensureTracker(robot, ts);
    if (
      tracker.lastRttMs !== null &&
      tracker.lastRttAtMs !== null &&
      ts >= tracker.lastRttAtMs &&
      ts - tracker.lastRttAtMs <= this.cfg.windowMs
    ) {
      const instantJitter = Math.abs(rttMs - tracker.lastRttMs);
      tracker.jitterBuf.push({ tMs: ts, v: instantJitter });
    }
    tracker.lastRttMs = rttMs;
    tracker.lastRttAtMs = ts;
    tracker.rttBuf.push({ tMs: ts, v: rttMs });
    if (opts?.countAsProbe !== false) {
      tracker.probeBuf.push({ tMs: ts, ok: true });
    }
    return true;
  }

  /** 记录单次探测成功或丢包 */
  recordPacketOutcome(robot: RobotId, received: boolean, nowMs?: number): boolean {
    const ts = sanitizeNowMs(nowMs);
    if (!isValidRobotId(robot) || typeof received !== 'boolean' || ts === null) {
      this.rejectedCount++;
      return false;
    }
    const tracker = this.ensureTracker(robot, ts);
    tracker.probeBuf.push({ tMs: ts, ok: received });
    return true;
  }

  /** 记录连续丢包次数（受缓冲区容量上限保护，防单次极大值卡顿） */
  recordPacketLoss(robot: RobotId, count = 1, nowMs?: number): boolean {
    const ts = sanitizeNowMs(nowMs);
    if (!isValidRobotId(robot) || typeof count !== 'number' || !Number.isFinite(count) || count <= 0 || ts === null) {
      this.rejectedCount++;
      return false;
    }
    const tracker = this.ensureTracker(robot, ts);
    const bounded = Math.min(Math.floor(count), this.cfg.maxProbeSamples);
    if (bounded <= 0) {
      this.rejectedCount++;
      return false;
    }
    for (let i = 0; i < bounded; i++) {
      tracker.probeBuf.push({ tMs: ts, ok: false });
    }
    return true;
  }

  /**
   * 按单调递增包序号统计收包与丢包：
   *  - seq === lastSeq + 1 → 正常收包
   *  - seq > lastSeq + 1   → 补记丢包 gap（有上限保护）+ 当前收包
   *  - seq <= lastSeq      → 视为乱序/重连重启，重置序号基线，不产生负丢包
   */
  recordSequence(robot: RobotId, seq: number, nowMs?: number): boolean {
    const ts = sanitizeNowMs(nowMs);
    if (!isValidRobotId(robot) || typeof seq !== 'number' || !Number.isInteger(seq) || seq < 0 || ts === null) {
      this.rejectedCount++;
      return false;
    }
    const tracker = this.ensureTracker(robot, ts);
    if (tracker.lastSeq !== null) {
      if (seq > tracker.lastSeq + 1) {
        const gap = Math.min(seq - tracker.lastSeq - 1, this.cfg.maxSequenceGapPerPacket);
        for (let i = 0; i < gap; i++) {
          tracker.probeBuf.push({ tMs: ts, ok: false });
        }
      } else if (seq <= tracker.lastSeq) {
        // 乱序/重启：重新同步基线但不计负丢包
        tracker.lastSeq = seq;
        tracker.probeBuf.push({ tMs: ts, ok: true });
        return true;
      }
    }
    tracker.lastSeq = seq;
    tracker.probeBuf.push({ tMs: ts, ok: true });
    return true;
  }

  /** 记录 NT4 消息流量（采用时间桶聚合，高频消息不撑爆缓冲） */
  recordMessage(robot: RobotId, count = 1, bytes = 0, nowMs?: number): boolean {
    const ts = sanitizeNowMs(nowMs);
    if (
      !isValidRobotId(robot) ||
      typeof count !== 'number' ||
      !Number.isFinite(count) ||
      count <= 0 ||
      !isFiniteNonNeg(bytes) ||
      ts === null
    ) {
      this.rejectedCount++;
      return false;
    }
    const tracker = this.ensureTracker(robot, ts);
    const bucketMs = this.cfg.throughputBucketMs;
    const bucketStart = Math.floor(ts / bucketMs) * bucketMs;
    const last = tracker.throughputBuf.last();
    if (last && last.bucketStartMs === bucketStart) {
      last.count += count;
      last.bytes += bytes;
    } else {
      tracker.throughputBuf.push({ bucketStartMs: bucketStart, count, bytes });
    }
    return true;
  }

  /** 记录通道状态变更，自动追加断连/重连事件到时间线 */
  recordConnectionState(
    robot: RobotId,
    state: {
      linked?: boolean;
      ntConnected?: boolean;
      dsLinked?: boolean;
      clockLinked?: boolean;
      live?: boolean;
      estopped?: boolean;
    },
    nowMs?: number,
    detail?: string,
  ): boolean {
    const ts = sanitizeNowMs(nowMs);
    if (!isValidRobotId(robot) || ts === null) {
      this.rejectedCount++;
      return false;
    }
    const tracker = this.ensureTracker(robot, ts);

    if (typeof state.linked === 'boolean') {
      tracker.linked = state.linked;
    }

    if (typeof state.ntConnected === 'boolean') {
      const prev = tracker.ntConnected;
      tracker.ntConnected = state.ntConnected;
      if (state.ntConnected) {
        tracker.wasEverConnected = true;
        if (prev === false) {
          this.pushEvent(tracker, ts, 'nt_connected', 'nt4', 'info', detail);
        }
      } else if (prev === true) {
        tracker.lastRttMs = null;
        tracker.lastRttAtMs = null;
        tracker.lastSeq = null;
        this.pushEvent(tracker, ts, 'nt_disconnected', 'nt4', 'critical', detail);
      }
    }

    if (typeof state.dsLinked === 'boolean') {
      const prev = tracker.dsLinked;
      tracker.dsLinked = state.dsLinked;
      if (state.dsLinked) {
        if (prev === false) {
          this.pushEvent(tracker, ts, 'ds_linked', 'ds', 'info', detail);
        }
      } else if (prev === true) {
        this.pushEvent(tracker, ts, 'ds_lost', 'ds', 'critical', detail);
      }
    }

    if (typeof state.clockLinked === 'boolean') {
      const prev = tracker.clockLinked;
      tracker.clockLinked = state.clockLinked;
      if (state.clockLinked) {
        if (prev === false) {
          this.pushEvent(tracker, ts, 'clock_linked', 'clock', 'info', detail);
        }
      } else if (prev === true) {
        this.pushEvent(tracker, ts, 'clock_lost', 'clock', 'critical', detail);
      }
    }

    if (typeof state.live === 'boolean') {
      const prev = tracker.live;
      tracker.live = state.live;
      if (state.live) {
        if (prev === false) {
          this.pushEvent(tracker, ts, 'pose_live', 'pose', 'info', detail);
        }
      } else if (prev === true) {
        this.pushEvent(tracker, ts, 'pose_stale', 'pose', 'warn', detail);
      }
    }

    if (typeof state.estopped === 'boolean') {
      const prev = tracker.estopped;
      tracker.estopped = state.estopped;
      if (state.estopped && !prev) {
        this.pushEvent(tracker, ts, 'estop_asserted', 'safety', 'critical', detail);
      } else if (!state.estopped && prev) {
        this.pushEvent(tracker, ts, 'estop_cleared', 'safety', 'info', detail);
      }
    }

    return true;
  }

  /**
   * 一步接入控制台现有快照（RobotState + MultiDsRobotStatus），供 Wave 2 极简接线。
   */
  ingestSnapshot(input: RobotLinkSnapshotInput, nowMs?: number): boolean {
    const ts = sanitizeNowMs(nowMs);
    if (!input || !isValidRobotId(input.robot) || ts === null) {
      this.rejectedCount++;
      return false;
    }

    const ds = input.ds ?? null;
    const health = input.health ?? null;
    const dsLinked = ds ? ds.linked : health ? health.dsLinked : undefined;
    const estopped = ds?.state === 'estopped' || health?.estopped === true;

    this.recordConnectionState(
      input.robot,
      {
        linked: input.linked,
        ntConnected: input.connected,
        dsLinked,
        clockLinked: health ? health.clockLinked : undefined,
        live: input.live,
        estopped,
      },
      ts,
    );

    const tracker = this.ensureTracker(input.robot, ts);
    if (ds) {
      tracker.dsState = ds.state;
      tracker.batteryVolts = isFiniteNonNeg(ds.batteryVolts) ? ds.batteryVolts : null;
    } else if (health) {
      tracker.dsState = health.estopped ? 'estopped' : health.enabled ? 'enabled' : 'disabled';
    }
    tracker.fault = health?.fault ?? null;

    if (typeof input.rttMs === 'number' && input.rttMs >= 0 && Number.isFinite(input.rttMs)) {
      this.recordRtt(input.robot, input.rttMs, ts);
    } else if (input.probeLost === true) {
      this.recordPacketOutcome(input.robot, false, ts);
    } else if (input.rttMs !== undefined && input.rttMs !== -1 && (!Number.isFinite(input.rttMs) || input.rttMs < -1)) {
      // -1 在 RobotState 中代表“尚未测得”，其余非法值计入拒绝计数
      this.rejectedCount++;
    }

    if (input.messageDelta !== undefined && input.messageDelta > 0) {
      this.recordMessage(input.robot, input.messageDelta, input.bytesDelta ?? 0, ts);
    }
    return true;
  }

  /** 按机器人维度计算当前窗口内的完整链路指标与评级 */
  getRobotMetrics(robot: RobotId, nowMs?: number): RobotLinkMetrics | null {
    const ts = sanitizeNowMs(nowMs);
    if (!isValidRobotId(robot) || ts === null) return null;
    const tracker = this.trackers.get(robot);
    if (!tracker) return null;
    return this.computeRobotMetrics(tracker, ts);
  }

  /** 计算全机队链路汇总（按队号升序） */
  getFleetSummary(nowMs?: number): FleetLinkSummary {
    const ts = sanitizeNowMs(nowMs) ?? Date.now();
    const sortedTrackers = [...this.trackers.values()].sort((a, b) => a.robot - b.robot);
    const robots = sortedTrackers.map((t) => this.computeRobotMetrics(t, ts));

    let healthyCount = 0;
    let degradedCount = 0;
    let criticalCount = 0;
    let worstGrade: LinkHealthGrade = 'healthy';
    let rttMean = 0;
    let rttCount = 0;
    const allRtts: number[] = [];
    let fleetMaxLossPct = 0;
    let totalMsgPerSec = 0;
    let totalBytesPerSec = 0;
    let recentDisconnectCount = 0;
    const alerts: LinkDiagnosticAlert[] = [];

    for (const r of robots) {
      if (r.grade === 'healthy') healthyCount++;
      else if (r.grade === 'degraded') degradedCount++;
      else criticalCount++;
      worstGrade = worstOf(worstGrade, r.grade);

      for (const p of r.rttSeries) {
        rttCount++;
        rttMean += (p.v - rttMean) / rttCount;
        allRtts.push(p.v);
      }
      if (r.packetLossPct > fleetMaxLossPct) fleetMaxLossPct = r.packetLossPct;
      totalMsgPerSec += r.msgPerSec;
      totalBytesPerSec += r.bytesPerSec;
      recentDisconnectCount += r.disconnectsInWindow;
      alerts.push(...r.alerts);
    }

    allRtts.sort((a, b) => a - b);
    alerts.sort((a, b) => {
      if (a.severity !== b.severity) return a.severity === 'critical' ? -1 : 1;
      return a.robot - b.robot;
    });

    const events = this.globalEvents.toArray();
    return {
      generatedAtMs: ts,
      windowMs: this.cfg.windowMs,
      totalRobots: robots.length,
      healthyCount,
      degradedCount,
      criticalCount,
      worstGrade: robots.length > 0 ? worstGrade : 'healthy',
      fleetAvgRttMs: rttCount > 0 ? rttMean : null,
      fleetP95RttMs: computePercentileSorted(allRtts, 0.95),
      fleetMaxLossPct,
      totalMsgPerSec,
      totalBytesPerSec,
      recentDisconnectCount,
      rejectedSampleCount: this.rejectedCount,
      robots,
      events,
      alerts,
    };
  }

  /** 移除指定机器人跟踪记录 */
  removeRobot(robot: RobotId): void {
    this.trackers.delete(robot);
  }

  /** 清空全部统计与事件时间线 */
  reset(): void {
    this.trackers.clear();
    this.globalEvents.clear();
    this.nextEventId = 1;
    this.rejectedCount = 0;
  }

  private computeRobotMetrics(tracker: RobotTracker, nowMs: number): RobotLinkMetrics {
    const cutoff = nowMs - this.cfg.windowMs;
    const th = this.cfg.thresholds;

    // 清理窗口外旧样本（保持窗口语义严谨，同时环形缓冲提供硬内存上限）
    tracker.rttBuf.pruneBefore(cutoff, (p) => p.tMs);
    tracker.jitterBuf.pruneBefore(cutoff, (p) => p.tMs);
    tracker.probeBuf.pruneBefore(cutoff, (p) => p.tMs);
    tracker.throughputBuf.pruneBefore(nowMs - Math.max(this.cfg.windowMs, this.cfg.throughputWindowMs), (b) => b.bucketStartMs + this.cfg.throughputBucketMs);

    // 1. RTT 统计
    const rttSeries = tracker.rttBuf.toArray().filter((p) => p.tMs >= cutoff && p.tMs <= nowMs);
    const rttValues = rttSeries.map((p) => p.v);
    let rttStats: RttStats;
    if (rttValues.length === 0) {
      rttStats = { sampleCount: 0, lastMs: null, minMs: null, avgMs: null, p95Ms: null, maxMs: null };
    } else {
      const sorted = [...rttValues].sort((a, b) => a - b);
      let mean = 0;
      for (let i = 0; i < sorted.length; i++) {
        mean += (sorted[i]! - mean) / (i + 1);
      }
      rttStats = {
        sampleCount: sorted.length,
        lastMs: rttValues[rttValues.length - 1] ?? null,
        minMs: sorted[0] ?? null,
        avgMs: mean,
        p95Ms: computePercentileSorted(sorted, 0.95),
        maxMs: sorted[sorted.length - 1] ?? null,
      };
    }

    // 2. 抖动统计
    const jitterSeries = tracker.jitterBuf.toArray().filter((p) => p.tMs >= cutoff && p.tMs <= nowMs);
    let jitterMs: number | null = null;
    let maxJitterMs: number | null = null;
    if (jitterSeries.length > 0) {
      let jSum = 0;
      let jMax = 0;
      for (const p of jitterSeries) {
        jSum += p.v;
        if (p.v > jMax) jMax = p.v;
      }
      jitterMs = jSum / jitterSeries.length;
      maxJitterMs = jMax;
    }

    // 3. 丢包率统计
    const probes = tracker.probeBuf.toArray().filter((p) => p.tMs >= cutoff && p.tMs <= nowMs);
    let packetsReceived = 0;
    let packetsLost = 0;
    for (const p of probes) {
      if (p.ok) packetsReceived++;
      else packetsLost++;
    }
    const totalProbes = packetsReceived + packetsLost;
    const packetLossPct = totalProbes > 0 ? Math.min(100, Math.max(0, (packetsLost / totalProbes) * 100)) : 0;

    // 4. NT4 吞吐统计
    const tpWindowMs = Math.min(this.cfg.windowMs, this.cfg.throughputWindowMs);
    const tpCutoff = nowMs - tpWindowMs;
    const buckets = tracker.throughputBuf.toArray();
    let msgCount = 0;
    let byteCount = 0;
    for (const b of buckets) {
      if (b.bucketStartMs + this.cfg.throughputBucketMs > tpCutoff && b.bucketStartMs <= nowMs) {
        msgCount += b.count;
        byteCount += b.bytes;
      }
    }
    const elapsedSinceFirst = tracker.firstObservedMs !== null ? Math.max(0, nowMs - tracker.firstObservedMs) : tpWindowMs;
    const effectiveSpanMs = Math.min(tpWindowMs, Math.max(1_000, elapsedSinceFirst));
    const msgPerSec = msgCount / (effectiveSpanMs / 1_000);
    const bytesPerSec = byteCount / (effectiveSpanMs / 1_000);

    // 5. 断连/重连事件统计
    const events = tracker.eventBuf.toArray();
    let disconnectsInWindow = 0;
    for (const ev of events) {
      if (ev.tMs >= cutoff && ev.tMs <= nowMs && isDisconnectEvent(ev.kind)) {
        disconnectsInWindow++;
      }
    }

    // 6. 综合健康评级与排障告警（fail-closed）
    let grade: LinkHealthGrade = 'healthy';
    const alerts: LinkDiagnosticAlert[] = [];
    const raise = (
      code: LinkAlertCode,
      severity: 'warn' | 'critical',
      metricValue?: number,
      thresholdValue?: number,
      detail?: string,
    ): void => {
      grade = worstOf(grade, severity === 'critical' ? 'critical' : 'degraded');
      alerts.push({
        id: `${tracker.robot}:${code}`,
        robot: tracker.robot,
        code,
        severity,
        metricValue,
        thresholdValue,
        detail,
      });
    };

    const activelyExpected = tracker.linked === true || tracker.wasEverConnected;

    if (tracker.estopped) {
      raise('estop_latched', 'critical');
    }
    if (tracker.ntConnected === false && activelyExpected) {
      raise('nt_disconnected', 'critical');
    }
    if (tracker.dsLinked === false && (activelyExpected || tracker.ntConnected === true)) {
      raise('ds_lost', 'critical');
    }
    if (tracker.clockLinked === false && tracker.ntConnected === true) {
      raise('clock_lost', 'critical');
    }
    if (tracker.ntConnected === true && tracker.live === false) {
      raise('pose_stale', 'warn');
    }
    if (tracker.fault) {
      raise('robot_fault', 'warn', undefined, undefined, tracker.fault);
    }

    // RTT 判定：优先看 p95 与最近值
    const rttIndicator = rttStats.p95Ms ?? rttStats.lastMs;
    if (rttIndicator !== null) {
      if (rttIndicator >= th.rttCritMs || (rttStats.lastMs !== null && rttStats.lastMs >= th.rttCritMs)) {
        raise('high_rtt', 'critical', Math.max(rttIndicator, rttStats.lastMs ?? 0), th.rttCritMs);
      } else if (rttIndicator >= th.rttWarnMs || (rttStats.avgMs !== null && rttStats.avgMs >= th.rttWarnMs)) {
        raise('high_rtt', 'warn', rttIndicator, th.rttWarnMs);
      }
    }

    // 抖动判定
    if (jitterMs !== null) {
      if (jitterMs >= th.jitterCritMs) {
        raise('high_jitter', 'critical', jitterMs, th.jitterCritMs);
      } else if (jitterMs >= th.jitterWarnMs) {
        raise('high_jitter', 'warn', jitterMs, th.jitterWarnMs);
      }
    }

    // 丢包判定
    if (totalProbes > 0) {
      if (packetLossPct >= th.lossCritPct) {
        raise('packet_loss', 'critical', packetLossPct, th.lossCritPct);
      } else if (packetLossPct >= th.lossWarnPct) {
        raise('packet_loss', 'warn', packetLossPct, th.lossWarnPct);
      }
    }

    // 断连频次判定
    if (disconnectsInWindow >= th.disconnectsCritInWindow) {
      raise('frequent_disconnects', 'critical', disconnectsInWindow, th.disconnectsCritInWindow);
    } else if (disconnectsInWindow >= th.disconnectsWarnInWindow) {
      raise('frequent_disconnects', 'warn', disconnectsInWindow, th.disconnectsWarnInWindow);
    }

    // 电池电压辅助提示（低电压常伴随无线电重启与断连）
    if (tracker.batteryVolts !== null && tracker.batteryVolts > 0) {
      if (tracker.batteryVolts < th.batteryCritV) {
        raise('low_battery', 'critical', tracker.batteryVolts, th.batteryCritV);
      } else if (tracker.batteryVolts < th.batteryWarnV) {
        raise('low_battery', 'warn', tracker.batteryVolts, th.batteryWarnV);
      }
    }

    return {
      robot: tracker.robot,
      grade,
      linked: tracker.linked,
      ntConnected: tracker.ntConnected,
      dsLinked: tracker.dsLinked,
      clockLinked: tracker.clockLinked,
      live: tracker.live,
      estopped: tracker.estopped,
      dsState: tracker.dsState,
      batteryVolts: tracker.batteryVolts,
      fault: tracker.fault,
      rtt: rttStats,
      jitterMs,
      maxJitterMs,
      packetLossPct,
      packetsReceived,
      packetsLost,
      msgPerSec,
      bytesPerSec,
      disconnectsInWindow,
      totalDisconnects: tracker.totalDisconnects,
      lastDisconnectAtMs: tracker.lastDisconnectAtMs,
      lastSeenAtMs: tracker.lastSeenAtMs,
      rttSeries,
      jitterSeries,
      events,
      alerts,
    };
  }
}
