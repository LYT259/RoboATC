/**
 * runtime/managedSimBridge —— 会话级托管模拟 `componentPoses` 与轮询常驻桥接服务（P0-1）。
 *
 * 设计契约：
 *  1. 脱离 `ManagedSimPanel`（`project` 页）独立常驻：启动托管模拟后切换至 `perform → 3D` 视图，
 *     `pollOrStep` 定时器（回退 100ms / HTTP 1000ms）与 `onComponentPoses` / `onMechSample` 推送
 *     持续运行不中断，3D 机构动画与机构遥测全时段鲜活；
 *  2. `useSyncExternalStore` 友好：暴露稳定 `subscribe` / `getSnapshot` 与 `useManagedSimBridgeSnapshot`；
 *  3. **懒加载防主包膨胀**：仅以 `import type` 引用 `../managedSim` 类型，运行时按需
 *     `await import('../managedSim')` 创建 `ManagedSimController`；
 *  4. **安全联动 Fail-Closed**：外层 `updateSafety({ globalEstopLatched: true })` 即使在面板卸载态
 *     也会立即同步锁存仿真急停；本地面板急停同样先同步通知外层全局急停总线。
 */
import { useSyncExternalStore } from 'react';
import type { MechChannel, MechComponentPose, RobotId } from '@roboatc/show-protocol';
import type {
  ManagedSimBackendMode,
  ManagedSimController,
  ManagedSimCuePresetId,
  ManagedSimGateResult,
  ManagedSimLifecycleState,
  ManagedSimPortConfig,
  ManagedSimSafetyContext,
  ManagedSimScenarioId,
  ManagedSimSnapshot,
  ManagedSimTransport,
} from '../managedSim';

export interface ManagedSimBridgeSinks {
  onMechSample?: (robot: RobotId, sample: { channel: MechChannel; value: number }) => void;
  onComponentPoses?: (robot: RobotId, poses: MechComponentPose[]) => void;
  onGlobalEstopRequest?: (reason: string) => void;
}

export interface ManagedSimBridgeOptions {
  initialTeams?: RobotId[];
  ports?: Partial<ManagedSimPortConfig>;
  allowFallback?: boolean;
  transport?: ManagedSimTransport;
  safety?: Partial<ManagedSimSafetyContext>;
  sinks?: ManagedSimBridgeSinks;
  /** 仅用于测试自定义轮询间隔（默认：fallback=100ms, http=1000ms） */
  fallbackPollIntervalMs?: number;
  httpPollIntervalMs?: number;
}

export interface ManagedSimBridgeGates {
  start: ManagedSimGateResult;
  stop: ManagedSimGateResult;
  scenario: ManagedSimGateResult;
  cue: ManagedSimGateResult;
  clearEstop: ManagedSimGateResult;
  releaseHold: ManagedSimGateResult;
}

export interface ManagedSimBridgeSnapshot {
  loaded: boolean;
  state: ManagedSimLifecycleState;
  backendMode: ManagedSimBackendMode | null;
  running: boolean;
  estopLatched: boolean;
  postEstopHold: boolean;
  robotCount: number;
  lastError: string | null;
  safety: ManagedSimSafetyContext;
  controllerSnapshot: ManagedSimSnapshot | null;
  gates: ManagedSimBridgeGates | null;
}

const DEFAULT_SAFETY: ManagedSimSafetyContext = {
  dryTestLocked: false,
  realHardwareConnected: false,
  showPhase: 'idle',
  globalEstopLatched: false,
  readonlyMode: false,
};

type ManagedSimModule = typeof import('../managedSim');

export class ManagedSimRuntimeBridge {
  private mod: ManagedSimModule | null = null;
  private modPromise: Promise<ManagedSimModule> | null = null;
  private ctrl: ManagedSimController | null = null;
  private ctrlUnsub: (() => void) | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pollIntervalMode: ManagedSimBackendMode | null = null;
  private unloadHandler: (() => void) | null = null;
  private disposed = false;

  private readonly initOpts: ManagedSimBridgeOptions;
  private safety: ManagedSimSafetyContext;
  private sinks: ManagedSimBridgeSinks;
  private readonly listeners = new Set<() => void>();
  private snapshotCache: ManagedSimBridgeSnapshot;

  constructor(opts: ManagedSimBridgeOptions = {}) {
    this.initOpts = opts;
    this.safety = { ...DEFAULT_SAFETY, ...(opts.safety ?? {}) };
    this.sinks = { ...(opts.sinks ?? {}) };
    this.snapshotCache = this.buildSnapshot();
  }

  private buildSnapshot(): ManagedSimBridgeSnapshot {
    const snap = this.ctrl?.getSnapshot() ?? null;
    let gates: ManagedSimBridgeGates | null = null;
    if (snap && this.mod) {
      const ev = this.mod.evaluateManagedSimGate;
      gates = {
        start: ev(snap, this.safety, 'start'),
        stop: ev(snap, this.safety, 'stop'),
        scenario: ev(snap, this.safety, 'switch_scenario'),
        cue: ev(snap, this.safety, 'trigger_cue'),
        clearEstop: ev(snap, this.safety, 'clear_estop', { confirmed: true }),
        releaseHold: ev(snap, this.safety, 'release_hold', { confirmed: true }),
      };
    }
    return {
      loaded: this.ctrl !== null,
      state: snap?.state ?? 'idle',
      backendMode: snap?.backendMode ?? null,
      running: snap?.state === 'running',
      estopLatched: snap?.estopLatched ?? this.safety.globalEstopLatched,
      postEstopHold: snap?.postEstopHold ?? false,
      robotCount: snap?.robots.length ?? 0,
      lastError: snap?.lastError ?? null,
      safety: { ...this.safety },
      controllerSnapshot: snap,
      gates,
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

  public readonly getSnapshot = (): ManagedSimBridgeSnapshot => this.snapshotCache;

  private pushTelemetryToSinks(snap: ManagedSimSnapshot): void {
    if (!this.ctrl || snap.state !== 'running' || snap.robots.length === 0) return;
    const { onMechSample, onComponentPoses } = this.sinks;
    if (!onMechSample && !onComponentPoses) return;
    for (const item of this.ctrl.extractMechSamples()) {
      if (onComponentPoses) onComponentPoses(item.robot, item.componentPoses);
      if (onMechSample) {
        for (const s of item.samples) onMechSample(item.robot, s);
      }
    }
  }

  private reconcilePolling(snap: ManagedSimSnapshot): void {
    if (snap.state !== 'running' || !snap.backendMode) {
      this.stopPolling();
      return;
    }
    if (this.pollTimer && this.pollIntervalMode === snap.backendMode) return;
    this.stopPolling();
    this.pollIntervalMode = snap.backendMode;
    const intervalMs =
      snap.backendMode === 'deterministic_fallback'
        ? (this.initOpts.fallbackPollIntervalMs ?? 100)
        : (this.initOpts.httpPollIntervalMs ?? 1000);
    this.pollTimer = setInterval(() => {
      void this.ctrl?.pollOrStep();
    }, intervalMs);
  }

  private stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.pollIntervalMode = null;
  }

  private bindUnloadOnce(): void {
    if (this.unloadHandler || typeof window === 'undefined') return;
    const handler = (): void => {
      const snap = this.ctrl?.getSnapshot();
      if (snap && snap.state === 'running' && snap.backendMode === 'managed_http') {
        const url = `http://${snap.config.ports.host}:${snap.config.ports.controlPort}/stop`;
        try {
          void fetch(url, { method: 'POST', keepalive: true });
        } catch {
          /* ignore */
        }
      }
    };
    this.unloadHandler = handler;
    window.addEventListener('beforeunload', handler);
  }

  private unbindUnload(): void {
    if (this.unloadHandler && typeof window !== 'undefined') {
      window.removeEventListener('beforeunload', this.unloadHandler);
    }
    this.unloadHandler = null;
  }

  /** 按需懒加载 `../managedSim` 并初始化会话级控制器（卸载时显式拒绝，失败清零可重试） */
  public async ensureLoaded(): Promise<ManagedSimController> {
    if (this.disposed) throw new Error('ManagedSimRuntimeBridge has been disposed');
    if (this.ctrl) return this.ctrl;
    if (!this.modPromise) {
      this.modPromise = import('../managedSim')
        .then((m) => {
          if (this.disposed) throw new Error('ManagedSimRuntimeBridge has been disposed');
          this.mod = m;
          const ctrl = new m.ManagedSimController({
            initialConfig: m.createDefaultManagedSimConfig({
              teams: this.initOpts.initialTeams,
              allowFallback: this.initOpts.allowFallback,
              ports: this.initOpts.ports,
            }),
            transport: this.initOpts.transport,
          });
          if (this.disposed) throw new Error('ManagedSimRuntimeBridge has been disposed');
          this.ctrl = ctrl;
          this.ctrlUnsub = ctrl.subscribe((next) => {
            if (this.disposed) return;
            this.reconcilePolling(next);
            this.pushTelemetryToSinks(next);
            this.emit();
          });
          this.bindUnloadOnce();
          if (this.safety.globalEstopLatched && !ctrl.getSnapshot().estopLatched) {
            void ctrl.estop('external_global_estop');
          }
          this.emit();
          return m;
        })
        .catch((err) => {
          this.modPromise = null;
          throw err;
        });
    }
    await this.modPromise;
    if (this.disposed || !this.ctrl) {
      throw new Error('ManagedSimRuntimeBridge has been disposed');
    }
    return this.ctrl;
  }

  /** 注册全局遥测与急停汇出回调（切页期间持续喂给 useMech / Stage3D） */
  public setSinks(sinks: ManagedSimBridgeSinks): void {
    this.sinks = { ...this.sinks, ...sinks };
  }

  /** 同步最新安全门上下文（外层全局急停激活时立即锁存托管模拟） */
  public updateSafety(patch: Partial<ManagedSimSafetyContext>): void {
    const next: ManagedSimSafetyContext = { ...this.safety, ...patch };
    const changed =
      next.dryTestLocked !== this.safety.dryTestLocked ||
      next.realHardwareConnected !== this.safety.realHardwareConnected ||
      next.showPhase !== this.safety.showPhase ||
      next.globalEstopLatched !== this.safety.globalEstopLatched ||
      next.readonlyMode !== this.safety.readonlyMode;
    this.safety = next;
    if (next.globalEstopLatched && this.ctrl && !this.ctrl.getSnapshot().estopLatched) {
      void this.ctrl.estop('external_global_estop');
    }
    if (changed) this.emit();
  }

  public async start(): Promise<boolean> {
    const ctrl = await this.ensureLoaded();
    const res = await ctrl.start(this.safety);
    return res.ok;
  }

  public async stop(): Promise<void> {
    if (!this.ctrl) return;
    await this.ctrl.stop(this.safety);
  }

  public async estop(
    reason = 'managed_sim_bridge_estop',
    opts?: { notifyGlobal?: boolean },
  ): Promise<void> {
    if (opts?.notifyGlobal !== false) {
      this.sinks.onGlobalEstopRequest?.(reason);
    }
    const ctrl = await this.ensureLoaded();
    await ctrl.estop(reason);
  }

  public async clearEstop(confirmed: boolean): Promise<boolean> {
    if (!this.ctrl) return false;
    const res = await this.ctrl.clearEstop(this.safety, confirmed);
    return res.ok;
  }

  public async releasePostEstopHold(confirmed: boolean): Promise<boolean> {
    if (!this.ctrl) return false;
    const res = await this.ctrl.releasePostEstopHold(this.safety, confirmed);
    return res.ok;
  }

  public async setScenario(scenario: ManagedSimScenarioId): Promise<boolean> {
    const ctrl = await this.ensureLoaded();
    const res = await ctrl.switchScenario(scenario, this.safety);
    return res.ok;
  }

  public async setTeamCount(count: number): Promise<void> {
    const ctrl = await this.ensureLoaded();
    const clamped = Math.max(1, Math.min(9, Math.round(count)));
    const teams = Array.from({ length: clamped }, (_, i) => 9001 + i);
    ctrl.updateConfig({ teams });
  }

  public async setSeed(seed: number): Promise<void> {
    if (!Number.isFinite(seed)) return;
    const ctrl = await this.ensureLoaded();
    ctrl.updateConfig({ seed: Math.round(seed) });
  }

  public async setControlPort(port: number): Promise<void> {
    if (!Number.isFinite(port)) return;
    const ctrl = await this.ensureLoaded();
    ctrl.updateConfig({ ports: { controlPort: Math.round(port) } });
  }

  public async setNtPortStart(port: number): Promise<void> {
    if (!Number.isFinite(port)) return;
    const ctrl = await this.ensureLoaded();
    const ntStart = Math.round(port);
    const dsStart =
      ntStart >= 18101 && ntStart <= 18109
        ? 18110 + (ntStart - 18100)
        : Math.max(1024, ntStart - 700);
    ctrl.updateConfig({ ports: { ntPortStart: ntStart, dsPortStart: dsStart } });
  }

  public async setIsolatedMode(isolated: boolean): Promise<void> {
    const ctrl = await this.ensureLoaded();
    ctrl.updateConfig({ ports: { isolatedMode: isolated } });
  }

  public async triggerCuePreview(
    preset: ManagedSimCuePresetId,
    targetRobot: RobotId | 'all' = 'all',
  ): Promise<boolean> {
    const ctrl = await this.ensureLoaded();
    const res = await ctrl.triggerCuePreview(preset, this.safety, targetRobot);
    return res.ok;
  }

  public resetError(): void {
    this.ctrl?.resetError();
  }

  /** 手动推进一拍轮询/步进（测试与即时刷新用） */
  public async pollOnce(nowMs?: number): Promise<ManagedSimSnapshot | null> {
    if (!this.ctrl) return null;
    return this.ctrl.pollOrStep(nowMs);
  }

  public async dispose(): Promise<void> {
    this.disposed = true;
    this.stopPolling();
    this.unbindUnload();
    this.ctrlUnsub?.();
    this.ctrlUnsub = null;
    if (this.ctrl && this.ctrl.getSnapshot().state !== 'idle') {
      await this.ctrl.stop({ ...DEFAULT_SAFETY, readonlyMode: false }).catch(() => {});
    }
    this.ctrl = null;
    this.modPromise = null;
    this.listeners.clear();
  }
}

let singletonManagedSimBridge: ManagedSimRuntimeBridge | null = null;

export function createManagedSimBridge(opts?: ManagedSimBridgeOptions): ManagedSimRuntimeBridge {
  return new ManagedSimRuntimeBridge(opts);
}

export function getManagedSimBridge(): ManagedSimRuntimeBridge {
  if (!singletonManagedSimBridge) {
    singletonManagedSimBridge = new ManagedSimRuntimeBridge();
  }
  return singletonManagedSimBridge;
}

export async function resetManagedSimBridgeForTest(): Promise<void> {
  await singletonManagedSimBridge?.dispose();
  singletonManagedSimBridge = null;
}

export function useManagedSimBridgeSnapshot(
  bridge: ManagedSimRuntimeBridge = getManagedSimBridge(),
): ManagedSimBridgeSnapshot {
  return useSyncExternalStore(bridge.subscribe, bridge.getSnapshot, bridge.getSnapshot);
}
