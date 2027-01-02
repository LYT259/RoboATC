/**
 * NT4 薄客户端 —— 按 NetworkTables 协议规范 4.1 实现。
 * 规范原文：allwpilib v2026.2.1 `ntcore/doc/networktables4.adoc`（与本仓库冻结栈同版）。
 *
 * 实现子集（RoboATC 所需）：连接（子协议协商 v4.1/v4.0）、订阅（前缀 + cached 初值）、
 * 接收二进制 MessagePack 值帧、发布、RTT 时间同步（Cristian 算法）、自动重连。
 * 浏览器与 Node ≥22 通用（依赖全局 WebSocket 与 performance）。
 */
import { decodeMulti, encode } from '@msgpack/msgpack';

/** 客户端应在 WebSocket 子协议中同时提供两个版本，优先 4.1（规范 §WebSockets Protocol Configuration） */
const SUBPROTOCOLS = ['v4.1.networktables.first.wpi.edu', 'networktables.first.wpi.edu'];

/** NT4 数据类型串 → 二进制帧中的类型码（规范 §Supported Data Types） */
const TYPE_CODES: Record<string, number> = {
  boolean: 0,
  double: 1,
  int: 2,
  float: 3,
  string: 4,
  json: 4,
  raw: 5,
  msgpack: 5,
  protobuf: 5,
  'boolean[]': 16,
  'double[]': 17,
  'int[]': 18,
  'float[]': 19,
  'string[]': 20,
};

export interface Nt4TopicInfo {
  name: string;
  id: number;
  type: string;
}

export type Nt4Status = 'connecting' | 'connected' | 'disconnected';

export interface Nt4ClientOptions {
  /** ws://host:port（不含路径；/nt/<clientName> 由本客户端追加） */
  serverUrl: string;
  clientName: string;
  onValue: (topic: Nt4TopicInfo, timestampUs: number, value: unknown) => void;
  onStatus?: (status: Nt4Status) => void;
  /** 可选断线重连间隔（毫秒，默认 1500） */
  reconnectDelayMs?: number;
  /** 可选 RTT 心跳间隔（毫秒，默认 2000） */
  rttIntervalMs?: number;
  /** 可选活性超时阈值（毫秒，默认 6000） */
  alivenessTimeoutMs?: number;
}

export interface Nt4PublishOptions {
  /**
   * 是否允许在断线重连后补发该值（默认 false）。
   * 安全不变量：仅停向/安全约束值（stop / hold / yield_hold / estop_locked / stageZones 等）
   * 允许跨重连补发；运动使能或时效性指令（arm / start / resume / clock 等）断线期间丢弃，
   * 严禁重连后延迟重放。
   */
  replayOnReconnect?: boolean;
}

interface PendingValueEntry {
  typeCode: number;
  value: string | number;
  replayOnReconnect: boolean;
}

/** 本地单调时钟，微秒（RTT 与服务器时基偏移都在同一时钟内计算） */
function localUs(): number {
  return performance.now() * 1000;
}

export class Nt4Client {
  private ws: WebSocket | null = null;
  private stopped = false;
  private status: Nt4Status = 'disconnected';
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private rttTimer: ReturnType<typeof setInterval> | null = null;

  private nextSubuid = 1;
  private nextPubuid = 1;
  private readonly topicsById = new Map<number, Nt4TopicInfo>();
  private readonly topicsByName = new Map<string, Nt4TopicInfo>();
  /** 重连后需要重发的订阅（subuid → 前缀列表） */
  private readonly subscriptions = new Map<number, string[]>();
  /** 重连后需要重发的发布（pubuid → {name, type}） */
  private readonly publications = new Map<number, { name: string; type: string; wireType?: string }>();
  private readonly pubuidByTopic = new Map<string, number>();
  /**
   * 待发值（同连接首次时间同步前 / 断线期间仅缓存安全值），每个 pubuid 一个 FIFO 队列——
   * 命令有序（arm→start 不得被合并覆盖）；每队列限长防积压；断线时清除非安全缓存。
   */
  private readonly pendingValues = new Map<number, PendingValueEntry[]>();
  private timeSynced = false;
  private controlReplayed = false;
  private latestRttUs: number | null = null;
  private bestRttUs = Number.POSITIVE_INFINITY;
  private serverOffsetUs = 0;
  private lastReceiveMs = 0;

  private readonly opts: Nt4ClientOptions;

  constructor(opts: Nt4ClientOptions) {
    this.opts = opts;
    this.connect();
  }

  /** 最新一次实测 RTT 毫秒（null = 未测量；链路质量诊断用 §10.6-5，不再误用历史最小值） */
  get lastRttMs(): number | null {
    return this.latestRttUs !== null ? this.latestRttUs / 1000 : null;
  }

  /** 当前连接内观测到的最小 RTT 毫秒（Cristian 时钟偏移估计基线） */
  get bestRttMs(): number | null {
    return this.bestRttUs < Number.MAX_SAFE_INTEGER ? this.bestRttUs / 1000 : null;
  }

  get connected(): boolean {
    return this.status === 'connected';
  }

  /** 当前本地时间对应的估计服务器时基（微秒） */
  get estimatedServerUs(): number {
    return localUs() + this.serverOffsetUs;
  }

  close(): void {
    this.stopped = true;
    this.clearTimers();
    const ws = this.ws;
    this.ws = null;
    this.resetSync();
    this.pendingValues.clear();
    ws?.close();
    this.setStatus('disconnected');
  }

  subscribe(prefixes: string[], subuid = this.nextSubuid++): void {
    this.subscriptions.set(subuid, prefixes);
    if (this.status === 'connected' && this.controlReplayed) {
      this.sendJson({
        method: 'subscribe',
        params: {
          topics: prefixes,
          subuid,
          options: { prefix: true, periodic: 0.05, all: false, topicsonly: false },
        },
      });
    }
  }

  /**
   * 发布一个 JSON 值（NT4 的 json topic，线路上为字符串）。
   * 首次调用注册 publish 控制帧；已连接但尚未完成首个 RTT 同步前缓存值帧，
   * 断线期间仅缓存 `replayOnReconnect: true` 的安全值，非安全指令直接丢弃。
   */
  publishJson(topicName: string, jsonString: string, opts?: Nt4PublishOptions): void {
    this.publish(topicName, 'json', 5, jsonString, opts);
  }

  /**
   * 发布一个 double 值（§10.21 安全阶梯限幅系数等标量;msgpack 按数值编码）。
   */
  publishNumber(topicName: string, value: number, opts?: Nt4PublishOptions): void {
    this.publish(topicName, 'double', 1, value, opts);
  }

  private publish(
    topicName: string,
    type: 'json' | 'double',
    fallbackCode: number,
    value: string | number,
    opts?: Nt4PublishOptions,
  ): void {
    const replayOnReconnect = opts?.replayOnReconnect === true;
    if (this.status !== 'connected' && !replayOnReconnect) return;
    let pubuid = this.pubuidByTopic.get(topicName);
    if (pubuid === undefined) {
      pubuid = this.nextPubuid++;
      this.publications.set(pubuid, { name: topicName, type });
      this.pubuidByTopic.set(topicName, pubuid);
      if (this.status === 'connected' && this.controlReplayed) {
        this.sendJson({ method: 'publish', params: { name: topicName, pubuid, type, properties: {} } });
      }
    }
    const effective = this.publications.get(pubuid)?.wireType ?? type;
    this.sendValue(pubuid, TYPE_CODES[effective] ?? fallbackCode, value, replayOnReconnect);
  }

  private sendValue(pubuid: number, typeCode: number, value: string | number, replayOnReconnect: boolean): void {
    if (this.status !== 'connected' || !this.timeSynced || !this.controlReplayed) {
      if (this.status !== 'connected' && !replayOnReconnect) return;
      const queue = this.pendingValues.get(pubuid) ?? [];
      queue.push({ typeCode, value, replayOnReconnect });
      if (queue.length > 32) queue.shift(); // 防积压：超限丢最旧（命令场景足够）
      this.pendingValues.set(pubuid, queue);
      return;
    }
    // 规范 §Timestamps：时间戳为整数微秒——真 ntcore 以 expect_i64 解码，浮点会被断连
    this.ws?.send(encode([pubuid, Math.round(this.estimatedServerUs), typeCode, value]));
  }

  private resetSync(): void {
    this.timeSynced = false;
    this.controlReplayed = false;
    this.latestRttUs = null;
    this.bestRttUs = Number.POSITIVE_INFINITY;
  }

  private purgeNonSafetyPending(): void {
    for (const [pubuid, queue] of this.pendingValues.entries()) {
      const safeOnly = queue.filter((item) => item.replayOnReconnect);
      if (safeOnly.length > 0) this.pendingValues.set(pubuid, safeOnly);
      else this.pendingValues.delete(pubuid);
    }
  }

  private flushPendingValues(): void {
    if (this.status !== 'connected' || !this.timeSynced || !this.controlReplayed) return;
    for (const [pubuid, queue] of [...this.pendingValues.entries()]) {
      const items = queue.splice(0);
      if (queue.length === 0) this.pendingValues.delete(pubuid);
      for (const item of items) {
        this.sendValue(pubuid, item.typeCode, item.value, item.replayOnReconnect);
      }
    }
  }

  private connect(): void {
    if (this.stopped) return;
    this.setStatus('connecting');
    const url = `${this.opts.serverUrl.replace(/\/+$/, '')}/nt/${this.opts.clientName}`;
    const prevWs = this.ws;
    const ws = new WebSocket(url, SUBPROTOCOLS);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    if (prevWs && prevWs !== ws) {
      try {
        prevWs.close();
      } catch {
        // 旧连接已关闭则忽略
      }
    }
    const rttIntervalMs = this.opts.rttIntervalMs ?? 2000;
    const alivenessTimeoutMs = this.opts.alivenessTimeoutMs ?? 6000;
    const reconnectDelayMs = this.opts.reconnectDelayMs ?? 1500;

    ws.onopen = () => {
      if (this.ws !== ws) return; // 防止旧 socket 迟到事件污染新连接
      this.topicsById.clear();
      this.topicsByName.clear();
      for (const pub of this.publications.values()) delete pub.wireType;
      this.resetSync();
      this.lastReceiveMs = performance.now();
      this.setStatus('connected');
      // 规范建议先做 RTT 测量再发其他控制消息（§Client Behavior）；
      // publish/subscribe 重放推迟到首个 RTT 应答后，并在任何待发值帧之前发出（见 handleBinary）
      this.sendRtt();
      this.rttTimer = setInterval(() => {
        if (this.ws !== ws || this.stopped) return;
        this.sendRtt();
        // 活性检查（浏览器无法主动发 WS PING，用 RTT 流量代替；规范 §aliveness）
        if (performance.now() - this.lastReceiveMs > alivenessTimeoutMs) {
          ws.close();
        }
      }, rttIntervalMs);
    };

    ws.onmessage = (ev: MessageEvent) => {
      if (this.ws !== ws) return;
      this.lastReceiveMs = performance.now();
      if (typeof ev.data === 'string') {
        this.handleText(ev.data);
      } else if (ev.data instanceof ArrayBuffer) {
        this.handleBinary(new Uint8Array(ev.data));
      }
    };

    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.clearTimers();
      this.resetSync();
      // 断线立即清空未发出的非安全缓存指令，严禁重连后补发过时运动/使能指令
      this.purgeNonSafetyPending();
      this.setStatus('disconnected');
      if (!this.stopped) {
        this.reconnectTimer = setTimeout(() => this.connect(), reconnectDelayMs);
      }
    };
    // onerror 不做额外处理：随后必有 onclose，走统一重连路径
  }

  private handleText(text: string): void {
    let msgs: unknown;
    try {
      msgs = JSON.parse(text);
    } catch {
      return;
    }
    for (const m of Array.isArray(msgs) ? msgs : [msgs]) {
      if (typeof m !== 'object' || m === null) continue;
      const { method, params } = m as { method?: unknown; params?: unknown };
      if (typeof method !== 'string' || typeof params !== 'object' || params === null) continue;
      if (method === 'announce') {
        const { name, id, type } = params as { name?: unknown; id?: unknown; type?: unknown };
        if (typeof name === 'string' && typeof id === 'number' && typeof type === 'string') {
          const info: Nt4TopicInfo = { name, id, type };
          this.topicsById.set(id, info);
          this.topicsByName.set(name, info);
          // 规范 §msg-publish：发布值类型以服务端宣告的实际类型为准
          const pubuid = this.pubuidByTopic.get(name);
          if (pubuid !== undefined) {
            const local = this.publications.get(pubuid);
            if (local && local.type !== type) {
              if ((TYPE_CODES[type] ?? 5) === (TYPE_CODES[local.type] ?? 5)) {
                local.wireType = type; // 同码不同名（如 json/string）：采用服务端类型
              } else {
                console.warn(
                  `[nt-link] topic ${name} 服务端类型 ${type} 与本地 ${local.type} 不兼容，值可能被忽略`,
                );
              }
            }
          }
        }
      } else if (method === 'unannounce') {
        const { name, id } = params as { name?: unknown; id?: unknown };
        if (typeof name === 'string' && typeof id === 'number') {
          this.topicsById.delete(id);
          this.topicsByName.delete(name);
        }
      }
      // properties 消息本客户端暂不使用（规范要求忽略不识别的内容）
    }
  }

  private handleBinary(data: Uint8Array): void {
    let frames: unknown[];
    try {
      frames = Array.from(decodeMulti(data));
    } catch {
      return; // 规范允许忽略无法解码的消息
    }
    for (const f of frames) {
      if (!Array.isArray(f) || f.length !== 4) continue;
      const [id, ts, , value] = f as [number, number, number, unknown];
      if (id === -1) {
        // RTT 应答：value 为我们发出的本地时间回显（规范 §Timestamps）
        const rtt = localUs() - Number(value);
        if (Number.isFinite(rtt) && rtt >= 0) {
          this.latestRttUs = rtt;
          if (rtt < this.bestRttUs) {
            this.bestRttUs = rtt;
            this.serverOffsetUs = ts + rtt / 2 - localUs();
          }
          this.timeSynced = true;
          // 必须先重放 publish/subscribe 控制帧，再 flush 安全待发值，防止真机 ntcore 拒收未发布 pubuid
          if (!this.controlReplayed) {
            this.controlReplayed = true;
            this.replayControl();
          }
          this.flushPendingValues();
        }
        continue;
      }
      const topic = this.topicsById.get(id);
      if (topic) {
        this.opts.onValue(topic, ts, value);
      }
    }
  }

  private sendRtt(): void {
    if (this.status !== 'connected') return;
    this.ws?.send(encode([-1, 0, 1, localUs()]));
  }

  /** 连接建立且时钟同步后，重放全部 publish/subscribe 控制帧 */
  private replayControl(): void {
    for (const [pubuid, pub] of this.publications) {
      this.sendJson({ method: 'publish', params: { name: pub.name, pubuid, type: pub.type, properties: {} } });
    }
    for (const [subuid, prefixes] of this.subscriptions) {
      this.sendJson({
        method: 'subscribe',
        params: { topics: prefixes, subuid, options: { prefix: true, periodic: 0.05, all: false, topicsonly: false } },
      });
    }
  }

  private sendJson(msg: unknown): void {
    // 规范 §Text Data Frames：文本帧是 JSON 消息列表。
    // 未连接时丢弃：onopen 会依据 subscriptions/publications 重放全部控制帧。
    if (this.status !== 'connected') return;
    this.ws?.send(JSON.stringify([msg]));
  }

  private setStatus(s: Nt4Status): void {
    this.status = s;
    this.opts.onStatus?.(s);
  }

  private clearTimers(): void {
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
    if (this.rttTimer !== null) clearInterval(this.rttTimer);
    this.reconnectTimer = null;
    this.rttTimer = null;
  }
}
