/**
 * runtime/oscService —— 会话级 OSC 1.0 时间码 / QLab 卡点与急停桥接服务（P0-1）。
 *
 * 设计契约：
 *  1. 脱离 `OscOutputPanel`（`checks` 页）生命周期独立常驻：从「开演检查」切至「现场演控」开演，
 *     OSC WebSocket 桥接、时间码调度器、卡点去重与急停锁存全时段不断流；
 *  2. `useSyncExternalStore` 友好：暴露稳定 `subscribe` / `getSnapshot` 与 `useOscServiceSnapshot`；
 *  3. **懒加载防主包膨胀**：仅以 `import type` 引用 `@roboatc/field-model` 类型，运行时按需
 *     `await import('@roboatc/field-model')` 加载 `OscTimecodeScheduler` 与编解码器；
 *  4. **急停 Fail-Closed**：急停触发不等待懒模块或桥接握手，立即同步锁存本地状态、下发桥接
 *     `{ type: 'estop' }`（若已连）并回调全局急停；锁存解除强制 `confirmed: true` 且禁止上游仍急停时放行。
 */
import { useSyncExternalStore } from 'react';
import type {
  AudioTrack,
  OscCueDescriptor,
  OscMessage,
  OscSchedulerSnapshot,
  OscShowState,
  OscTargetConfig,
  OscTargetPreset,
  OscTimecodeScheduler,
  VideoTrackConfig,
} from '@roboatc/field-model';

const MAX_MONITOR_ENTRIES = 80;
const DEFAULT_BRIDGE_URL = 'ws://127.0.0.1:18320';
const DEFAULT_QLAB_PORT = 53000;
const DEFAULT_LIGHTING_PORT = 8000;

export type OscBridgeStatus = 'offline' | 'connecting' | 'connected';

export interface OscMonitorEntry {
  seq: number;
  tsMs: number;
  transport: 'udp' | 'local' | 'blocked';
  category: 'timecode' | 'cue' | 'state' | 'estop';
  address: string;
  summary: string;
  bytes: number;
}

export interface OscWebSocketLike {
  readonly readyState: number;
  binaryType: string;
  send(data: string | Uint8Array): void;
  close(): void;
  addEventListener(type: string, listener: (ev: { data?: unknown }) => void): void;
}

export interface OscServiceOptions {
  bridgeUrl?: string;
  initialTarget?: Partial<OscTargetConfig>;
  outputEnabled?: boolean;
  onTriggerGlobalEstop?: () => void;
  /** 可注入自定义 WebSocket 工厂（用于 Node 单测验证断页不断联与急停锁存） */
  webSocketFactory?: (url: string) => OscWebSocketLike;
  nowMs?: () => number;
}

export interface OscServiceTickInput {
  showId: string;
  showState: OscShowState;
  showTimeS: number;
  playing: boolean;
  speedScale: number;
  estopActive: boolean;
  cues?: readonly OscCueDescriptor[];
  audioTrack?: AudioTrack;
  videoTrack?: VideoTrackConfig;
}

export interface OscServiceStats {
  packetsSent: number;
  cuesSent: number;
  estopsSent: number;
  suppressedByEstop: number;
}

export interface OscServiceSnapshot {
  loaded: boolean;
  bridgeUrl: string;
  bridgeStatus: OscBridgeStatus;
  bridgeError: string | null;
  outputEnabled: boolean;
  target: {
    host: string;
    port: number;
    preset: OscTargetPreset;
    fps: number;
    timecodeHz: number;
    useBundles: boolean;
    qlabWorkspaceId: string;
  };
  targetValid: boolean;
  targetError: string | null;
  estopLatched: boolean;
  monitorPaused: boolean;
  monitorEntries: readonly OscMonitorEntry[];
  stats: OscServiceStats;
  lastShowTimeS: number;
  lastShowState: OscShowState;
}

type FieldModelOscModule = Pick<
  typeof import('@roboatc/field-model'),
  | 'OscTimecodeScheduler'
  | 'OSC_TARGET_PRESETS'
  | 'audioCuesToOscCues'
  | 'videoCuesToOscCues'
  | 'buildOscCueMessage'
  | 'buildQlabCueStartMessage'
  | 'encodeOscMessage'
  | 'formatOscMessageSummary'
  | 'validateOscTargetConfig'
>;

const WS_OPEN = 1;

function classifyOscAddress(address: string): OscMonitorEntry['category'] {
  if (address === '/roboatc/estop' || address === '/panic' || address.endsWith('/panic')) {
    return 'estop';
  }
  if (address === '/roboatc/timecode') return 'timecode';
  if (address === '/roboatc/state') return 'state';
  return 'cue';
}

function basicValidateTarget(target: OscServiceSnapshot['target']): { ok: boolean; error: string | null } {
  const host = target.host.trim();
  if (!host || /\s/.test(host)) return { ok: false, error: '无效目标主机地址' };
  if (!Number.isInteger(target.port) || target.port < 1 || target.port > 65535) {
    return { ok: false, error: 'UDP 端口须为 1–65535 整数' };
  }
  if (!Number.isFinite(target.fps) || target.fps <= 0) return { ok: false, error: '帧率无效' };
  if (!Number.isFinite(target.timecodeHz) || target.timecodeHz <= 0) return { ok: false, error: '发送频率无效' };
  return { ok: true, error: null };
}

export class OscRuntimeService {
  private mod: FieldModelOscModule | null = null;
  private modPromise: Promise<FieldModelOscModule> | null = null;
  private scheduler: OscTimecodeScheduler | null = null;
  private ws: OscWebSocketLike | null = null;
  private disposed = false;
  private readonly wsFactory: (url: string) => OscWebSocketLike;
  private readonly nowMs: () => number;
  private onTriggerGlobalEstop?: () => void;

  private bridgeUrl: string;
  private bridgeStatus: OscBridgeStatus = 'offline';
  private bridgeError: string | null = null;
  private outputEnabled: boolean;
  private target: OscServiceSnapshot['target'];
  private estopLatched = false;
  private monitorPaused = false;
  private monitorEntries: OscMonitorEntry[] = [];
  private logSeq = 1;
  private lastShowTimeS = 0;
  private lastShowState: OscShowState = 'idle';
  private localEstopCount = 0;
  private localSuppressedCount = 0;

  private readonly listeners = new Set<() => void>();
  private snapshotCache: OscServiceSnapshot;

  constructor(opts: OscServiceOptions = {}) {
    this.bridgeUrl = opts.bridgeUrl ?? DEFAULT_BRIDGE_URL;
    this.outputEnabled = opts.outputEnabled ?? true;
    this.onTriggerGlobalEstop = opts.onTriggerGlobalEstop;
    this.nowMs = opts.nowMs ?? (() => Date.now());
    this.wsFactory =
      opts.webSocketFactory ??
      ((url: string) => new WebSocket(url) as unknown as OscWebSocketLike);

    const preset: OscTargetPreset = opts.initialTarget?.preset ?? 'dual';
    const defaultPort = preset === 'roboatc' ? DEFAULT_LIGHTING_PORT : DEFAULT_QLAB_PORT;
    this.target = {
      host: opts.initialTarget?.host ?? '127.0.0.1',
      port: opts.initialTarget?.port ?? defaultPort,
      preset,
      fps: opts.initialTarget?.fps ?? 30,
      timecodeHz: opts.initialTarget?.timecodeHz ?? 10,
      useBundles: opts.initialTarget?.useBundles ?? false,
      qlabWorkspaceId: opts.initialTarget?.qlabWorkspaceId ?? '',
    };
    this.snapshotCache = this.buildSnapshot();
  }

  private buildSnapshot(): OscServiceSnapshot {
    let targetValid = false;
    let targetError: string | null = null;
    if (this.mod) {
      const checked = this.mod.validateOscTargetConfig(this.target);
      targetValid = checked.ok;
      targetError = checked.ok ? null : checked.error;
    } else {
      const basic = basicValidateTarget(this.target);
      targetValid = basic.ok;
      targetError = basic.error;
    }

    const schedSnap: OscSchedulerSnapshot | null = this.scheduler?.getSnapshot() ?? null;
    const stats: OscServiceStats = schedSnap
      ? {
          packetsSent: schedSnap.stats.packetsBuilt,
          cuesSent: schedSnap.stats.cuesSent,
          estopsSent: Math.max(schedSnap.stats.estopsSent, this.localEstopCount),
          suppressedByEstop: Math.max(schedSnap.stats.suppressedByEstop, this.localSuppressedCount),
        }
      : {
          packetsSent: 0,
          cuesSent: 0,
          estopsSent: this.localEstopCount,
          suppressedByEstop: this.localSuppressedCount,
        };

    return {
      loaded: this.mod !== null,
      bridgeUrl: this.bridgeUrl,
      bridgeStatus: this.bridgeStatus,
      bridgeError: this.bridgeError,
      outputEnabled: this.outputEnabled,
      target: { ...this.target },
      targetValid,
      targetError,
      estopLatched: this.estopLatched || (schedSnap?.estopLatched ?? false),
      monitorPaused: this.monitorPaused,
      monitorEntries: this.monitorEntries,
      stats,
      lastShowTimeS: this.lastShowTimeS,
      lastShowState: this.lastShowState,
    };
  }

  private emit(): void {
    this.snapshotCache = this.buildSnapshot();
    for (const listener of this.listeners) {
      listener();
    }
  }

  public readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  public readonly getSnapshot = (): OscServiceSnapshot => this.snapshotCache;

  /** 按需懒加载 `@roboatc/field-model` OSC 调度器（并发安全，失败清零可重试） */
  public async ensureLoaded(): Promise<FieldModelOscModule> {
    if (this.disposed) throw new Error('OscRuntimeService has been disposed');
    if (this.mod) return this.mod;
    if (!this.modPromise) {
      this.modPromise = import('@roboatc/field-model')
        .then(
          ({
            OscTimecodeScheduler,
            OSC_TARGET_PRESETS,
            audioCuesToOscCues,
            videoCuesToOscCues,
            buildOscCueMessage,
            buildQlabCueStartMessage,
            encodeOscMessage,
            formatOscMessageSummary,
            validateOscTargetConfig,
          }) => {
            if (this.disposed) throw new Error('OscRuntimeService has been disposed');
            const loaded: FieldModelOscModule = {
              OscTimecodeScheduler,
              OSC_TARGET_PRESETS,
              audioCuesToOscCues,
              videoCuesToOscCues,
              buildOscCueMessage,
              buildQlabCueStartMessage,
              encodeOscMessage,
              formatOscMessageSummary,
              validateOscTargetConfig,
            };
            this.mod = loaded;
            if (!this.scheduler) {
              this.scheduler = new OscTimecodeScheduler({
                preset: this.target.preset,
                fps: this.target.fps,
                timecodeHz: this.target.timecodeHz,
                useBundles: this.target.useBundles,
                qlabWorkspaceId: this.target.qlabWorkspaceId || undefined,
              });
              if (this.estopLatched) {
                this.scheduler.latchExternalEstop();
              }
            }
            this.emit();
            return loaded;
          },
        )
        .catch((err) => {
          this.modPromise = null;
          throw err;
        });
    }
    const mod = await this.modPromise;
    if (this.disposed) throw new Error('OscRuntimeService has been disposed');
    return mod;
  }

  public setGlobalEstopHandler(fn: (() => void) | undefined): void {
    this.onTriggerGlobalEstop = fn;
  }

  public setBridgeUrl(url: string): void {
    if (this.bridgeUrl === url) return;
    this.bridgeUrl = url;
    this.emit();
  }

  public setOutputEnabled(enabled: boolean): void {
    if (this.outputEnabled === enabled) return;
    this.outputEnabled = enabled;
    this.emit();
  }

  public setMonitorPaused(paused: boolean): void {
    if (this.monitorPaused === paused) return;
    this.monitorPaused = paused;
    this.emit();
  }

  public clearMonitor(): void {
    if (this.monitorEntries.length === 0) return;
    this.monitorEntries = [];
    this.emit();
  }

  public applyPreset(preset: OscTargetPreset): void {
    const port = preset === 'roboatc' ? DEFAULT_LIGHTING_PORT : DEFAULT_QLAB_PORT;
    this.updateTarget({ preset, port });
  }

  public updateTarget(patch: Partial<OscServiceSnapshot['target']>): void {
    this.target = { ...this.target, ...patch };
    if (this.scheduler) {
      this.scheduler.updateConfig({
        preset: this.target.preset,
        fps: this.target.fps,
        timecodeHz: this.target.timecodeHz,
        useBundles: this.target.useBundles,
        qlabWorkspaceId: this.target.qlabWorkspaceId || undefined,
      });
    }
    this.pushBridgeConfigure();
    this.emit();
  }

  private pushBridgeConfigure(): void {
    if (!this.ws || this.ws.readyState !== WS_OPEN) return;
    const ok = this.mod
      ? this.mod.validateOscTargetConfig(this.target).ok
      : basicValidateTarget(this.target).ok;
    if (!ok) return;
    this.ws.send(
      JSON.stringify({
        type: 'configure',
        targetHost: this.target.host.trim(),
        targetPort: this.target.port,
      }),
    );
  }

  private appendMonitorMessages(
    messages: OscMessage[],
    packets: Uint8Array[],
    transport: 'udp' | 'local',
  ): void {
    if (messages.length === 0 || this.monitorPaused) return;
    const now = this.nowMs();
    const totalBytes = packets.reduce((acc, p) => acc + p.length, 0);
    const formatSummary = this.mod?.formatOscMessageSummary;
    const added: OscMonitorEntry[] = messages.map((msg, idx) => ({
      seq: this.logSeq++,
      tsMs: now,
      transport,
      category: classifyOscAddress(msg.address),
      address: msg.address,
      summary: formatSummary ? formatSummary(msg) : msg.address,
      bytes: packets[idx]?.length ?? Math.round(totalBytes / messages.length),
    }));
    this.monitorEntries = [...added.reverse(), ...this.monitorEntries].slice(0, MAX_MONITOR_ENTRIES);
  }

  private sendPackets(packets: Uint8Array[]): 'udp' | 'local' {
    if (this.ws && this.ws.readyState === WS_OPEN) {
      for (const pkt of packets) this.ws.send(pkt);
      return 'udp';
    }
    return 'local';
  }

  public disconnectBridge(): void {
    const prev = this.ws;
    this.ws = null;
    if (prev) {
      try {
        prev.close();
      } catch {
        /* ignore */
      }
    }
    if (this.bridgeStatus !== 'offline') {
      this.bridgeStatus = 'offline';
      this.emit();
    }
  }

  public connectBridge(urlOverride?: string): void {
    if (urlOverride !== undefined) this.bridgeUrl = urlOverride;
    this.disconnectBridge();
    this.bridgeError = null;
    const trimmed = this.bridgeUrl.trim();
    let validWsUrl = false;
    if (/^wss?:\/\/[^\s]+$/.test(trimmed)) {
      try {
        const parsed = new URL(trimmed);
        validWsUrl =
          (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') &&
          parsed.hostname.length > 0;
      } catch {
        validWsUrl = false;
      }
    }
    if (!validWsUrl) {
      this.bridgeError = '桥接 WebSocket 地址必须以 ws:// 或 wss:// 开头';
      this.emit();
      return;
    }
    // 预热懒加载 OSC 调度器（忽略静默卸载/预热期异常，防 unhandledRejection）
    void this.ensureLoaded().catch(() => {});

    this.bridgeStatus = 'connecting';
    this.emit();
    try {
      const ws = this.wsFactory(trimmed);
      ws.binaryType = 'arraybuffer';
      this.ws = ws;

      ws.addEventListener('open', () => {
        if (this.ws !== ws) return;
        this.bridgeStatus = 'connected';
        this.bridgeError = null;
        this.pushBridgeConfigure();
        this.emit();
      });

      ws.addEventListener('message', (ev) => {
        if (this.ws !== ws || typeof ev.data !== 'string') return;
        try {
          const msg = JSON.parse(ev.data) as {
            type?: string;
            error?: string;
            estopLatched?: boolean;
            reason?: string;
            address?: string;
          };
          if (msg.type === 'status') {
            if (msg.estopLatched === true) {
              this.estopLatched = true;
              this.scheduler?.latchExternalEstop();
              this.bridgeError = '远端 UDP 桥接处于急停锁存态，已同步锁定本地输出（须两步确认解除）';
              this.emit();
            }
          } else if (msg.type === 'blocked') {
            if (msg.reason === 'estop_latched') {
              this.estopLatched = true;
              this.scheduler?.latchExternalEstop();
              this.localSuppressedCount += 1;
            }
            const addr = typeof msg.address === 'string' && msg.address ? msg.address : '(unknown)';
            const reason = typeof msg.reason === 'string' && msg.reason ? msg.reason : 'blocked';
            this.bridgeError = `桥接已拦截 ${addr}（原因：${reason}）`;
            if (!this.monitorPaused) {
              const entry: OscMonitorEntry = {
                seq: this.logSeq++,
                tsMs: this.nowMs(),
                transport: 'blocked',
                category: 'estop',
                address: addr,
                summary: `[BLOCKED:${reason}] ${addr}`,
                bytes: 0,
              };
              this.monitorEntries = [entry, ...this.monitorEntries].slice(0, MAX_MONITOR_ENTRIES);
            }
            this.emit();
          } else if (msg.type === 'error' && msg.error) {
            this.bridgeError = msg.error;
            this.emit();
          }
        } catch {
          /* ignore */
        }
      });

      ws.addEventListener('close', () => {
        if (this.ws !== ws) return;
        this.ws = null;
        this.bridgeStatus = 'offline';
        this.emit();
      });

      ws.addEventListener('error', () => {
        if (this.ws !== ws) return;
        this.bridgeError = '无法连接到本地 osc-udp-bridge 侧车';
        this.bridgeStatus = 'offline';
        this.emit();
      });
    } catch (err) {
      this.bridgeError = err instanceof Error ? err.message : String(err);
      this.bridgeStatus = 'offline';
      this.emit();
    }
  }

  /**
   * 推进演出时钟 / 状态 / 卡点 / 外部急停同步：
   *  - 上游首次进入急停（`estopActive` 或 `showState === 'estopped'`）时直接复用 `triggerEstop(notifyGlobal: false)`，
   *    零异步等待、单次下发 UDP、完整记录 `/roboatc/estop` 与 `/panic` 监视日志，且不虚增 `suppressedByEstop`；
   *  - 后续处于急停锁存态的常规 tick 才由调度器记入 `suppressedByEstop`。
   */
  public async tick(input: OscServiceTickInput): Promise<void> {
    if (this.disposed) return;
    this.lastShowTimeS = input.showTimeS;
    this.lastShowState = input.showState;

    const upstreamEstop = input.estopActive || input.showState === 'estopped';
    if (upstreamEstop && !this.estopLatched) {
      this.triggerEstop({
        reason: 'upstream_global_estop',
        showId: input.showId,
        showTimeS: input.showTimeS,
        notifyGlobal: false,
      });
      return;
    }

    if (!this.outputEnabled && !upstreamEstop) return;

    const mod = await this.ensureLoaded();
    if (this.disposed) return;
    const scheduler = this.scheduler!;
    const mergedCues: OscCueDescriptor[] = [];
    if (input.cues && input.cues.length > 0) mergedCues.push(...input.cues);
    if (input.audioTrack && input.audioTrack.cues.length > 0) {
      mergedCues.push(...mod.audioCuesToOscCues(input.audioTrack.cues, input.audioTrack.offsetS));
    }
    if (input.videoTrack && input.videoTrack.cues.length > 0) {
      mergedCues.push(...mod.videoCuesToOscCues(input.videoTrack.cues, input.videoTrack.offsetS));
    }
    mergedCues.sort((a, b) => a.showTimeS - b.showTimeS);

    const out = scheduler.tick({
      showId: input.showId,
      state: input.showState,
      showTimeS: input.showTimeS,
      playing: input.playing,
      speedScale: input.speedScale,
      wallNowMs: this.nowMs(),
      estopActive: input.estopActive,
      cues: mergedCues,
    });
    const snap = scheduler.getSnapshot();
    const prevLatched = this.estopLatched;
    this.estopLatched = this.estopLatched || snap.estopLatched;
    if (out.messages.length > 0) {
      const transport = this.sendPackets(out.packets);
      this.appendMonitorMessages(out.messages, out.packets, transport);
      this.emit();
    } else if (out.suppressedByEstop || prevLatched !== this.estopLatched) {
      if (out.suppressedByEstop) this.localSuppressedCount += 1;
      this.emit();
    }
  }

  /**
   * 立即触发 OSC / QLab `/panic` 急停（同步 fail-closed，零异步等待）：
   * 无论面板是否挂载、调度器是否已加载，均立即锁存并通知桥接与全局急停回调。
   */
  public triggerEstop(params?: {
    reason?: string;
    showId?: string;
    showTimeS?: number;
    notifyGlobal?: boolean;
  }): void {
    const reason = params?.reason ?? 'osc-service-estop';
    const showId = params?.showId ?? 'show';
    const showTimeS = params?.showTimeS ?? this.lastShowTimeS;
    this.estopLatched = true;
    this.localEstopCount += 1;

    let transport: 'udp' | 'local' = 'local';
    if (this.ws && this.ws.readyState === WS_OPEN) {
      this.ws.send(
        JSON.stringify({
          type: 'estop',
          reason,
          showTimeS,
          showId,
          qlabWorkspaceId: this.target.qlabWorkspaceId || undefined,
        }),
      );
      transport = 'udp';
    }

    if (this.scheduler) {
      const out = this.scheduler.triggerEstop({
        reason,
        showTimeS,
        showId,
        wallNowMs: this.nowMs(),
      });
      this.appendMonitorMessages(out.messages, out.packets, transport);
    } else if (!this.monitorPaused) {
      const now = this.nowMs();
      const added: OscMonitorEntry[] = [
        {
          seq: this.logSeq++,
          tsMs: now,
          transport,
          category: 'estop',
          address: '/roboatc/estop',
          summary: `/roboatc/estop (${reason})`,
          bytes: 0,
        },
      ];
      if (this.target.preset === 'dual' || this.target.preset === 'qlab') {
        const panicAddr = this.target.qlabWorkspaceId
          ? `/workspace/${this.target.qlabWorkspaceId}/panic`
          : '/panic';
        added.push({
          seq: this.logSeq++,
          tsMs: now,
          transport,
          category: 'estop',
          address: panicAddr,
          summary: `${panicAddr} (${reason})`,
          bytes: 0,
        });
      }
      this.monitorEntries = [...added.reverse(), ...this.monitorEntries].slice(0, MAX_MONITOR_ENTRIES);
    }

    this.emit();
    if (params?.notifyGlobal !== false) {
      this.onTriggerGlobalEstop?.();
    }
  }

  /**
   * 显式确认解除 OSC 急停锁存（绝不自动恢复播放；上游仍处于急停态时严格拒绝）。
   */
  public clearEstopLatch(
    confirmed: boolean,
    opts?: { upstreamEstopActive?: boolean },
  ): boolean {
    if (!confirmed || opts?.upstreamEstopActive === true) return false;
    if (this.scheduler && !this.scheduler.clearEstopLatch(true)) {
      return false;
    }
    this.estopLatched = false;
    this.bridgeError = null;
    if (this.ws && this.ws.readyState === WS_OPEN) {
      this.ws.send(JSON.stringify({ type: 'clearEstop', confirmed: true }));
    }
    this.emit();
    return true;
  }

  /** 发送单条测试卡点（急停锁存或目标非法时严格拦截） */
  public async sendTestCue(showTimeS = this.lastShowTimeS): Promise<boolean> {
    if (this.estopLatched) return false;
    const mod = await this.ensureLoaded();
    const checked = mod.validateOscTargetConfig(this.target);
    if (!checked.ok || this.estopLatched) return false;

    const presetInfo = mod.OSC_TARGET_PRESETS[this.target.preset];
    const msgs: OscMessage[] = [];
    if (presetInfo.sendRoboatcCues) {
      msgs.push(
        mod.buildOscCueMessage({
          id: 'test-1',
          showTimeS,
          kind: 'marker',
          label: 'OSC Test Cue',
          source: 'show',
        }),
      );
    }
    if (presetInfo.sendQlabCues) {
      msgs.push(
        mod.buildQlabCueStartMessage('test-1', this.target.qlabWorkspaceId || undefined),
      );
    }
    const pkts = msgs.map((m) => mod.encodeOscMessage(m));
    const transport = this.sendPackets(pkts);
    this.appendMonitorMessages(msgs, pkts, transport);
    this.emit();
    return true;
  }

  public dispose(): void {
    this.disposed = true;
    this.disconnectBridge();
    this.listeners.clear();
  }
}

let singletonOscService: OscRuntimeService | null = null;

export function createOscService(opts?: OscServiceOptions): OscRuntimeService {
  return new OscRuntimeService(opts);
}

export function getOscService(): OscRuntimeService {
  if (!singletonOscService) {
    singletonOscService = new OscRuntimeService();
  }
  return singletonOscService;
}

export function resetOscServiceForTest(): void {
  singletonOscService?.dispose();
  singletonOscService = null;
}

export function useOscServiceSnapshot(service: OscRuntimeService = getOscService()): OscServiceSnapshot {
  return useSyncExternalStore(service.subscribe, service.getSnapshot, service.getSnapshot);
}
