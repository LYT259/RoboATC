/**
 * runtime/hotReloadStore —— 会话级路径热重载句柄与回滚栈常驻存储（P0-1）。
 *
 * 设计契约：
 *  1. 脱离 `PathHotReloadBar`（`edit` 页）独立常驻：经历「编排 → 预检 → 演控 → 回编排」切页循环，
 *     全部 `FileSystemFileHandle` 监听句柄、伴读 `settings.json`、待应用队列与回滚栈完整保留；
 *  2. `useSyncExternalStore` 友好：暴露稳定 `subscribe` / `getSnapshot` 与 `useHotReloadStoreSnapshot`；
 *  3. **懒加载防主包膨胀**：仅以 `import type` 引用 `../usePathHotReload` 与 `@roboatc/field-model` 类型，
 *     运行时按需 `await import('../usePathHotReload')` 实例化 `PathHotReloadEngine`；
 *  4. **安全门全时段生效**：通过顶层 `updateContext({ show, safety, ... })` 在所有页面保持最新
 *     `showPhase` / `estopLatched` / `showModeLocked` / `perimeterRunning` 上下文，非空闲/急停期自动模式
 *     依然严格 fail-closed 挂入 pending 队列不覆写路径。
 */
import { useSyncExternalStore } from 'react';
import type {
  HotReloadSafetyContext,
  MarginInflationMode,
  RobotFootprint,
  Show,
  StageConfig,
  StageZoneConfig,
} from '@roboatc/field-model';
import type {
  FileSystemFileHandleLike,
  HotReloadActionResult,
  HotReloadApplyMode,
  HotReloadApplyPayload,
  HotReloadRollbackPayload,
  OpenFilePickerAcceptType,
  PathHotReloadEngine,
  PathHotReloadSnapshot,
  ReadableFileLike,
  ShowOpenFilePickerFn,
  WatchRegistrationOptions,
} from '../usePathHotReload';

export interface HotReloadStoreContextPatch {
  show?: Show;
  safety?: HotReloadSafetyContext;
  footprintsByRobot?: ReadonlyMap<number, RobotFootprint>;
  bumperOffsetsByRobot?: ReadonlyMap<number, { xM: number; yM: number }>;
  stage?: StageConfig;
  stageZones?: StageZoneConfig;
  marginM?: number;
  marginMode?: MarginInflationMode;
  onApplyPath?: (payload: HotReloadApplyPayload) => void;
  onRollbackPath?: (payload: HotReloadRollbackPayload) => void;
  onShowChange?: (nextShow: Show) => void;
}

export interface HotReloadStoreOptions {
  initialContext?: HotReloadStoreContextPatch;
  applyMode?: HotReloadApplyMode;
  debounceMs?: number;
  pollIntervalMs?: number;
  maxFileBytes?: number;
  nowMs?: () => number;
}

export interface HotReloadStoreSnapshot {
  loaded: boolean;
  watchCount: number;
  pendingCount: number;
  rollbackCount: number;
  errorCount: number;
  hasRiskyPending: boolean;
  applyMode: HotReloadApplyMode;
  pollingEnabled: boolean;
  gateAllowed: boolean;
  engineSnapshot: PathHotReloadSnapshot | null;
}

const DEFAULT_SAFETY: HotReloadSafetyContext = {
  showPhase: 'idle',
  estopLatched: false,
  showModeLocked: false,
  perimeterRunning: false,
};

const EMPTY_SHOW: Show = {
  id: 'empty',
  durationShowUs: 60_000_000,
  paths: [],
};

const DEFAULT_PICKER_TYPES: OpenFilePickerAcceptType[] = [
  {
    description: 'RoboATC / PathPlanner / Choreo / GhostAuto Paths',
    accept: {
      'application/json': ['.path', '.traj', '.ghostauto', '.json'],
    },
  },
];

const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_SETTINGS_BYTES = 256 * 1024;

type HotReloadModule = typeof import('../usePathHotReload');

export class HotReloadRuntimeStore {
  private modPromise: Promise<HotReloadModule> | null = null;
  private engine: PathHotReloadEngine | null = null;
  private engineUnsub: (() => void) | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pollTimerIntervalMs = 0;
  private disposed = false;

  private readonly initOpts: HotReloadStoreOptions;
  private context: HotReloadStoreContextPatch;
  private applyMode: HotReloadApplyMode;
  private pollingEnabled = true;

  private readonly listeners = new Set<() => void>();
  private snapshotCache: HotReloadStoreSnapshot;

  constructor(opts: HotReloadStoreOptions = {}) {
    this.initOpts = opts;
    this.context = { ...(opts.initialContext ?? {}) };
    this.applyMode = opts.applyMode ?? 'manual';
    this.snapshotCache = this.buildSnapshot();
  }

  private buildSnapshot(): HotReloadStoreSnapshot {
    const es = this.engine?.getSnapshot() ?? null;
    if (!es) {
      const safety = this.context.safety ?? DEFAULT_SAFETY;
      const gateAllowed =
        safety.showPhase === 'idle' &&
        !safety.estopLatched &&
        !safety.showModeLocked &&
        !safety.perimeterRunning;
      return {
        loaded: false,
        watchCount: 0,
        pendingCount: 0,
        rollbackCount: 0,
        errorCount: 0,
        hasRiskyPending: false,
        applyMode: this.applyMode,
        pollingEnabled: this.pollingEnabled,
        gateAllowed,
        engineSnapshot: null,
      };
    }
    return {
      loaded: true,
      watchCount: es.watches.length,
      pendingCount: es.pending.length,
      rollbackCount: es.rollbackStack.length,
      errorCount: es.errors.length,
      hasRiskyPending: es.hasRiskyPending,
      applyMode: es.applyMode,
      pollingEnabled: es.pollingEnabled,
      gateAllowed: es.gate.allowed,
      engineSnapshot: es,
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

  public readonly getSnapshot = (): HotReloadStoreSnapshot => this.snapshotCache;

  private reconcilePolling(snap: PathHotReloadSnapshot): void {
    const hasPollable = snap.watches.some(
      (w) => w.sourceKind === 'fs-handle' || w.sourceKind === 'mock',
    );
    if (!snap.pollingEnabled || !hasPollable) {
      this.stopPolling();
      return;
    }
    if (this.pollTimer && this.pollTimerIntervalMs === snap.pollIntervalMs) return;
    this.stopPolling();
    this.pollTimerIntervalMs = snap.pollIntervalMs;
    this.pollTimer = setInterval(() => {
      void this.engine?.pollNow(false);
    }, snap.pollIntervalMs);
  }

  private stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.pollTimerIntervalMs = 0;
  }

  /** 按需懒加载 `../usePathHotReload` 并实例化会话级 `PathHotReloadEngine`（卸载时显式拒绝，失败清零可重试） */
  public async ensureLoaded(): Promise<PathHotReloadEngine> {
    if (this.disposed) throw new Error('HotReloadRuntimeStore has been disposed');
    if (this.engine) return this.engine;
    if (!this.modPromise) {
      this.modPromise = import('../usePathHotReload')
        .then((m) => {
          if (this.disposed) throw new Error('HotReloadRuntimeStore has been disposed');
          const engine = new m.PathHotReloadEngine({
            show: this.context.show ?? EMPTY_SHOW,
            safety: this.context.safety ?? DEFAULT_SAFETY,
            footprintsByRobot: this.context.footprintsByRobot,
            bumperOffsetsByRobot: this.context.bumperOffsetsByRobot,
            stage: this.context.stage,
            stageZones: this.context.stageZones,
            marginM: this.context.marginM,
            marginMode: this.context.marginMode,
            applyMode: this.applyMode,
            debounceMs: this.initOpts.debounceMs,
            pollIntervalMs: this.initOpts.pollIntervalMs,
            maxFileBytes: this.initOpts.maxFileBytes,
            nowMs: this.initOpts.nowMs,
            onApplyPath: this.context.onApplyPath,
            onRollbackPath: this.context.onRollbackPath,
            onShowChange: this.context.onShowChange,
          });
          engine.setPollingEnabled(this.pollingEnabled);
          if (this.disposed) {
            engine.dispose();
            throw new Error('HotReloadRuntimeStore has been disposed');
          }
          this.engine = engine;
          this.engineUnsub = engine.subscribe((next) => {
            if (this.disposed) return;
            this.reconcilePolling(next);
            this.emit();
          });
          this.reconcilePolling(engine.getSnapshot());
          this.emit();
          return m;
        })
        .catch((err) => {
          this.modPromise = null;
          throw err;
        });
    }
    await this.modPromise;
    if (this.disposed || !this.engine) {
      throw new Error('HotReloadRuntimeStore has been disposed');
    }
    return this.engine;
  }

  /** 同步最新外部 Show、安全门上下文与回调（引擎未加载时仅在门禁态实质变化时通知订阅者） */
  public updateContext(patch: HotReloadStoreContextPatch): void {
    this.context = { ...this.context, ...patch };
    if (this.engine) {
      this.engine.updateContext(patch);
    } else {
      const next = this.buildSnapshot();
      if (next.gateAllowed !== this.snapshotCache.gateAllowed) {
        this.emit();
      }
    }
  }

  public setApplyMode(mode: HotReloadApplyMode): void {
    this.applyMode = mode;
    if (this.engine) {
      this.engine.setApplyMode(mode);
    } else {
      this.emit();
    }
  }

  public setPollingEnabled(enabled: boolean): void {
    this.pollingEnabled = enabled;
    if (this.engine) {
      this.engine.setPollingEnabled(enabled);
    } else {
      this.emit();
    }
  }

  public async addFileHandleWatch(
    handle: FileSystemFileHandleLike,
    options: WatchRegistrationOptions & { settingsHandle?: FileSystemFileHandleLike | null },
  ): Promise<string> {
    const engine = await this.ensureLoaded();
    return engine.addFileHandleWatch(handle, options);
  }

  public async pickAndWatchFile(
    robot: number,
    options?: Omit<WatchRegistrationOptions, 'robot'>,
  ): Promise<string | null> {
    if (typeof window === 'undefined') return null;
    const picker = (window as unknown as { showOpenFilePicker?: ShowOpenFilePickerFn })
      .showOpenFilePicker;
    if (typeof picker !== 'function') return null;
    try {
      const handles = await picker({
        multiple: false,
        excludeAcceptAllOption: false,
        types: DEFAULT_PICKER_TYPES,
      });
      const handle = handles[0];
      if (!handle) return null;
      return await this.addFileHandleWatch(handle, {
        ...options,
        robot,
        filename: handle.name,
      });
    } catch {
      return null;
    }
  }

  public async checkManualFiles(
    files: FileList | readonly ReadableFileLike[],
    robot: number,
    options?: Omit<WatchRegistrationOptions, 'robot' | 'filename'>,
  ): Promise<string[]> {
    const list = Array.from(files);
    if (list.length === 0) return [];
    const engine = await this.ensureLoaded();

    let settingsText: string | null = options?.companionSettingsText ?? null;
    let settingsFilename: string | null = options?.settingsFilename ?? null;
    const pathFiles: ReadableFileLike[] = [];

    for (const file of list) {
      if (file.name.toLowerCase() === 'settings.json') {
        if (file.size <= DEFAULT_MAX_SETTINGS_BYTES) {
          settingsText = await file.text();
          settingsFilename = file.name;
        } else {
          pathFiles.push(file);
        }
      } else {
        pathFiles.push(file);
      }
    }

    const ids: string[] = [];
    if (pathFiles.length === 0 && settingsText !== null) {
      const snap = engine.getSnapshot();
      for (const w of snap.watches) {
        if (w.robot === robot) {
          engine.attachCompanionSettings(w.id, settingsText, settingsFilename);
          ids.push(w.id);
        }
      }
      return ids;
    }

    const maxPathBytes = this.initOpts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    for (const file of pathFiles) {
      const isSettingsOversize =
        file.name.toLowerCase() === 'settings.json' && file.size > DEFAULT_MAX_SETTINGS_BYTES;
      if (isSettingsOversize || file.size > maxPathBytes) {
        ids.push(
          engine.reportOversizedManualFile({
            filename: file.name,
            robot,
            byteSize: file.size,
            isSettings: isSettingsOversize,
          }),
        );
        continue;
      }
      const text = await file.text();
      ids.push(
        engine.ingestManualContent(text, {
          ...options,
          robot,
          filename: file.name,
          companionSettingsText: settingsText,
          settingsFilename,
          immediate: true,
        }),
      );
    }
    return ids;
  }

  public async ingestManualContent(
    rawText: string,
    options: WatchRegistrationOptions & { watchId?: string; immediate?: boolean },
  ): Promise<string> {
    const engine = await this.ensureLoaded();
    return engine.ingestManualContent(rawText, options);
  }

  public async registerMockWatch(
    initialContent: string,
    options: WatchRegistrationOptions,
  ): Promise<string> {
    const engine = await this.ensureLoaded();
    return engine.registerMockWatch(initialContent, options);
  }

  public updateMockFile(
    watchId: string,
    nextContent: string,
    nextSettingsText?: string | null,
  ): boolean {
    if (!this.engine) return false;
    return this.engine.updateMockFile(watchId, nextContent, nextSettingsText);
  }

  public flushDebounce(watchId?: string): number {
    return this.engine?.flushDebounce(watchId) ?? 0;
  }

  public attachCompanionSettings(
    watchId: string,
    settingsText: string | null,
    settingsFilename?: string | null,
  ): boolean {
    return this.engine?.attachCompanionSettings(watchId, settingsText, settingsFilename) ?? false;
  }

  public removeWatch(watchId: string): boolean {
    return this.engine?.removeWatch(watchId) ?? false;
  }

  public async pollNow(immediate = true): Promise<void> {
    if (!this.engine) return;
    if (immediate) this.engine.flushDebounce();
    await this.engine.pollNow(immediate);
  }

  public applyPending(pendingId: string): HotReloadActionResult | null {
    return this.engine ? this.engine.applyPending(pendingId) : null;
  }

  public applyAllPending(): HotReloadActionResult | null {
    return this.engine ? this.engine.applyAllPending() : null;
  }

  public dismissPending(pendingId: string): boolean {
    return this.engine?.dismissPending(pendingId) ?? false;
  }

  public rollbackLast(snapshotId?: string): HotReloadActionResult | null {
    return this.engine ? this.engine.rollbackLast(snapshotId) : null;
  }

  public clearErrors(): void {
    this.engine?.clearErrors();
  }

  public dispose(): void {
    this.disposed = true;
    this.stopPolling();
    this.engineUnsub?.();
    this.engineUnsub = null;
    this.engine?.dispose();
    this.engine = null;
    this.modPromise = null;
    this.listeners.clear();
  }
}

let singletonHotReloadStore: HotReloadRuntimeStore | null = null;

export function createHotReloadStore(opts?: HotReloadStoreOptions): HotReloadRuntimeStore {
  return new HotReloadRuntimeStore(opts);
}

export function getHotReloadStore(): HotReloadRuntimeStore {
  if (!singletonHotReloadStore) {
    singletonHotReloadStore = new HotReloadRuntimeStore();
  }
  return singletonHotReloadStore;
}

export function resetHotReloadStoreForTest(): void {
  singletonHotReloadStore?.dispose();
  singletonHotReloadStore = null;
}

export function useHotReloadStoreSnapshot(
  store: HotReloadRuntimeStore = getHotReloadStore(),
): HotReloadStoreSnapshot {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}
