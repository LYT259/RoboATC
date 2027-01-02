/**
 * runtime/keypadService —— 会话级物理按键板 / 宏键盘 + WebHID 常驻服务（P0-1）。
 *
 * 设计契约：
 *  1. 脱离 `RadarDispatchView`（雷达视图）独立常驻：在 `perform` 切换 2D/3D 或切往任意工作区页面时，
 *     绝不断开已连 USB WebHID 设备，也绝不注销全局 `F12` / 物理急停键监听；
 *  2. `useSyncExternalStore` 友好：暴露稳定 `subscribe` / `getSnapshot` 与 `useKeypadServiceSnapshot`；
 *  3. **懒加载防主包膨胀**：仅以 `import type` 引用 `../keypadMapping` 类型，运行时通过动态 `import()`
 *     按需加载完整键位映射与 WebHID 解析器；加载前按下 `F12` 急停键仍同步直发 `global_estop`（零异步延迟）；
 *  4. **安全不变量（Issue #21）**：
 *     - 改键捕获态下按下 `Space` 或当前急停键立即退改键并触发全场急停，绝不吞键；
 *     - 重连 WebHID 必须先关闭旧设备再打开新设备；
 *     - 只读机位（director / backstage）自动退出改键态并仅放行 `global_estop`。
 */
import { useSyncExternalStore } from 'react';
import type {
  ConflictPrediction,
  DispatchConflictState,
  KeypadCommandAck,
  KeypadDispatchCommand,
  KeypadInputSource,
  LanRobotSummary,
  RobotId,
  SwitchTaskKind,
} from '@roboatc/show-protocol';
import { persistedSet } from '../appStorage';
import type {
  PhysicalKeypadAction,
  PhysicalKeypadBindings,
} from '../keypadMapping';

const KEYPAD_BINDINGS_STORAGE_KEY = 'roboatc.keypad.bindings.v1';

const FALLBACK_DEFAULT_BINDINGS: PhysicalKeypadBindings = {
  select_robot_1: ['Numpad1', 'Digit1'],
  select_robot_2: ['Numpad2', 'Digit2'],
  select_robot_3: ['Numpad3', 'Digit3'],
  select_robot_4: ['Numpad4', 'Digit4'],
  select_robot_5: ['Numpad5', 'Digit5'],
  select_robot_6: ['Numpad6', 'Digit6'],
  priority_a: ['NumpadAdd', 'KeyQ'],
  priority_b: ['NumpadSubtract', 'KeyE'],
  cancel_intake_switch: ['NumpadMultiply', 'KeyX'],
  stop_single_robot: ['NumpadDecimal', 'KeyS'],
  clear_single_stop: ['NumpadDivide', 'KeyR'],
  global_estop: ['F12', 'Numpad0'],
};

export interface WebHidDeviceLike {
  productName?: string;
  opened?: boolean;
  open: () => Promise<void>;
  close: () => Promise<void>;
  addEventListener: (type: 'inputreport', listener: (ev: { data: DataView }) => void) => void;
  removeEventListener: (type: 'inputreport', listener: (ev: { data: DataView }) => void) => void;
}

export interface WebHidApiLike {
  requestDevice: (opts: { filters: unknown[] }) => Promise<WebHidDeviceLike[]>;
}

export interface KeypadDispatchSink {
  readonly readonlyMode: boolean;
  readonly terminalId: string;
  readonly selectedRobot: RobotId;
  getRobots: () => LanRobotSummary[];
  getConflicts: () => ConflictPrediction[];
  getDispatches: () => DispatchConflictState[];
  selectRobot: (robot: RobotId) => void;
  executeKeypadCommand: (cmd: KeypadDispatchCommand) => KeypadCommandAck;
}

export interface KeypadFeedback {
  seq: number;
  action: PhysicalKeypadAction;
  source: KeypadInputSource;
  codeLabel: string;
  commandKind?: KeypadDispatchCommand['kind'];
  accepted: boolean;
  detail?: string;
  atMs: number;
}

export interface KeypadServiceSnapshot {
  loaded: boolean;
  listening: boolean;
  bindings: PhysicalKeypadBindings;
  rebindTarget: PhysicalKeypadAction | null;
  rebindError: string | null;
  webHidSupported: boolean;
  webHidStatus: 'unsupported' | 'disconnected' | 'connected';
  webHidDeviceName: string | null;
  webHidError: string | null;
  lastFeedback: KeypadFeedback | null;
}

export interface KeypadServiceOptions {
  navigatorRef?: { hid?: WebHidApiLike } | null;
  windowRef?: {
    addEventListener: (type: string, cb: (e: KeyboardEvent) => void, opts?: unknown) => void;
    removeEventListener: (type: string, cb: (e: KeyboardEvent) => void, opts?: unknown) => void;
  } | null;
  nowMs?: () => number;
}

type KeypadMappingModule = typeof import('../keypadMapping');

function cloneBindings(src: PhysicalKeypadBindings): PhysicalKeypadBindings {
  const out = {} as PhysicalKeypadBindings;
  for (const key of Object.keys(src) as PhysicalKeypadAction[]) {
    out[key] = [...src[key]];
  }
  return out;
}

function detectWebHid(nav: { hid?: WebHidApiLike } | null | undefined): boolean {
  return Boolean(nav && typeof nav.hid === 'object' && nav.hid !== null && typeof nav.hid.requestDevice === 'function');
}

export class KeypadRuntimeService {
  private mod: KeypadMappingModule | null = null;
  private modPromise: Promise<KeypadMappingModule> | null = null;
  private disposed = false;
  private readonly navRef: { hid?: WebHidApiLike } | null;
  private readonly winRef: KeypadServiceOptions['windowRef'];
  private readonly nowMs: () => number;

  private sink: KeypadDispatchSink | null = null;
  private targetTaskKind: SwitchTaskKind = 'alternate_show';
  private listening = false;
  private keydownHandler: ((e: KeyboardEvent) => void) | null = null;

  private bindings: PhysicalKeypadBindings = cloneBindings(FALLBACK_DEFAULT_BINDINGS);
  private rebindTarget: PhysicalKeypadAction | null = null;
  private rebindError: string | null = null;
  private readonly webHidSupported: boolean;
  private webHidStatus: 'unsupported' | 'disconnected' | 'connected';
  private webHidDeviceName: string | null = null;
  private webHidError: string | null = null;
  private hidDevice: WebHidDeviceLike | null = null;
  private hidListener: ((ev: { data: DataView }) => void) | null = null;
  private lastFeedback: KeypadFeedback | null = null;
  private seq = 1;

  private readonly listeners = new Set<() => void>();
  private snapshotCache: KeypadServiceSnapshot;

  constructor(opts: KeypadServiceOptions = {}) {
    this.navRef =
      opts.navigatorRef !== undefined
        ? opts.navigatorRef
        : typeof navigator !== 'undefined'
          ? (navigator as unknown as { hid?: WebHidApiLike })
          : null;
    this.winRef =
      opts.windowRef !== undefined
        ? opts.windowRef
        : typeof window !== 'undefined'
          ? (window as unknown as NonNullable<KeypadServiceOptions['windowRef']>)
          : null;
    this.nowMs = opts.nowMs ?? (() => Date.now());
    this.webHidSupported = detectWebHid(this.navRef);
    this.webHidStatus = this.webHidSupported ? 'disconnected' : 'unsupported';
    this.snapshotCache = this.buildSnapshot();
  }

  private buildSnapshot(): KeypadServiceSnapshot {
    return {
      loaded: this.mod !== null,
      listening: this.listening,
      bindings: cloneBindings(this.bindings),
      rebindTarget: this.rebindTarget,
      rebindError: this.rebindError,
      webHidSupported: this.webHidSupported,
      webHidStatus: this.webHidStatus,
      webHidDeviceName: this.webHidDeviceName,
      webHidError: this.webHidError,
      lastFeedback: this.lastFeedback ? { ...this.lastFeedback } : null,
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

  public readonly getSnapshot = (): KeypadServiceSnapshot => this.snapshotCache;

  /** 按需懒加载完整 `keypadMapping` 模块并规范化本地存储的自定义键位（卸载拒绝、失败清零可重试） */
  public async ensureLoaded(): Promise<KeypadMappingModule> {
    if (this.disposed) throw new Error('KeypadRuntimeService has been disposed');
    if (this.mod) return this.mod;
    if (!this.modPromise) {
      this.modPromise = import('../keypadMapping')
        .then((m) => {
          if (this.disposed) throw new Error('KeypadRuntimeService has been disposed');
          this.mod = m;
          try {
            const raw = localStorage.getItem(KEYPAD_BINDINGS_STORAGE_KEY);
            this.bindings = raw
              ? m.normalizeKeypadBindings(JSON.parse(raw))
              : m.cloneDefaultBindings();
          } catch {
            this.bindings = m.cloneDefaultBindings();
          }
          this.emit();
          return m;
        })
        .catch((err) => {
          this.modPromise = null;
          throw err;
        });
    }
    const mod = await this.modPromise;
    if (this.disposed) throw new Error('KeypadRuntimeService has been disposed');
    return mod;
  }

  /** 绑定会话级调度目标（可在页面切换或角色变更时热更新，绝不中断已连 WebHID） */
  public setDispatchSink(sink: KeypadDispatchSink | null, targetTaskKind?: SwitchTaskKind): void {
    this.sink = sink;
    if (targetTaskKind !== undefined) this.targetTaskKind = targetTaskKind;
    if (sink?.readonlyMode && (this.rebindTarget !== null || this.rebindError !== null)) {
      this.rebindTarget = null;
      this.rebindError = null;
      this.emit();
    }
  }

  public setTargetTaskKind(kind: SwitchTaskKind): void {
    this.targetTaskKind = kind;
  }

  /** 启动会话级全局物理键盘/宏键盘监听（幂等；切页不注销） */
  public startListening(): void {
    if (this.listening || !this.winRef) return;
    void this.ensureLoaded();
    const handler = (e: KeyboardEvent): void => {
      this.handleKeyDown(e);
    };
    this.keydownHandler = handler;
    this.listening = true;
    this.winRef.addEventListener('keydown', handler, { capture: true });
    this.emit();
  }

  public stopListening(): void {
    if (!this.listening) return;
    if (this.winRef && this.keydownHandler) {
      this.winRef.removeEventListener('keydown', this.keydownHandler, { capture: true });
    }
    this.keydownHandler = null;
    this.listening = false;
    this.emit();
  }

  private persistBindings(): void {
    try {
      persistedSet(KEYPAD_BINDINGS_STORAGE_KEY, JSON.stringify(this.bindings));
    } catch {
      /* ignore */
    }
  }

  /** 急停零延迟同步兜底（即使 `keypadMapping` 异步块尚未完成加载也立即生效） */
  private dispatchEmergencyFallback(
    source: KeypadInputSource,
    codeLabel: string,
  ): KeypadCommandAck | null {
    const sink = this.sink;
    if (!sink) return null;
    const now = this.nowMs();
    const cmd: KeypadDispatchCommand = {
      kind: 'global_estop',
      commandId: `phy-global_estop-${this.seq}`,
      scope: 'all',
      selectedRobotIgnored: sink.selectedRobot,
      reason: `physical_${source}_global_estop`,
      source,
      issuedAtMs: now,
      operatorTerminalId: sink.terminalId,
    };
    const ack = sink.executeKeypadCommand(cmd);
    this.lastFeedback = {
      seq: this.seq++,
      action: 'global_estop',
      source,
      codeLabel,
      commandKind: cmd.kind,
      accepted: ack.accepted,
      detail: ack.rejectReason ?? cmd.kind,
      atMs: now,
    };
    this.emit();
    return ack;
  }

  public executeAction(
    action: PhysicalKeypadAction,
    source: KeypadInputSource,
    codeLabel: string,
  ): KeypadCommandAck | null {
    const sink = this.sink;
    if (!sink) return null;
    if (!this.mod) {
      if (action === 'global_estop') {
        return this.dispatchEmergencyFallback(source, codeLabel);
      }
      void this.ensureLoaded();
      return null;
    }

    const now = this.nowMs();
    const intent = this.mod.resolveKeypadActionToCommand(action, source, {
      robots: sink.getRobots(),
      selectedRobot: sink.selectedRobot,
      conflicts: sink.getConflicts(),
      dispatches: sink.getDispatches(),
      targetTaskKind: this.targetTaskKind,
      readonlyMode: sink.readonlyMode,
      terminalId: sink.terminalId,
      nowMs: now,
      commandId: `phy-${action}-${this.seq}`,
    });

    if (intent.kind === 'ignored') {
      this.lastFeedback = {
        seq: this.seq++,
        action,
        source,
        codeLabel,
        accepted: false,
        detail: intent.reason,
        atMs: now,
      };
      this.emit();
      return null;
    }

    if (intent.kind === 'select_robot') {
      sink.selectRobot(intent.robot);
      this.lastFeedback = {
        seq: this.seq++,
        action,
        source,
        codeLabel,
        accepted: true,
        detail: `#${intent.robot}`,
        atMs: now,
      };
      this.emit();
      return null;
    }

    const ack = sink.executeKeypadCommand(intent.command);
    this.lastFeedback = {
      seq: this.seq++,
      action,
      source,
      codeLabel,
      commandKind: intent.command.kind,
      accepted: ack.accepted,
      detail: ack.rejectReason ?? intent.command.kind,
      atMs: now,
    };
    this.emit();
    return ack;
  }

  public handleKeyDown(e: KeyboardEvent): void {
    // 懒模块尚未就绪时的急停直通兜底（绝不因异步加载丢失硬件急停或改键态急停）
    if (!this.mod) {
      if (this.rebindTarget !== null && (e.code === 'Space' || this.bindings.global_estop.includes(e.code))) {
        e.preventDefault();
        e.stopPropagation();
        this.rebindTarget = null;
        this.rebindError = null;
        this.dispatchEmergencyFallback('macro_pad', e.code);
        return;
      }
      if (!e.repeat && e.code === 'F12' && this.bindings.global_estop.includes('F12')) {
        e.preventDefault();
        e.stopPropagation();
        this.dispatchEmergencyFallback('macro_pad', e.code);
      }
      return;
    }

    const m = this.mod;
    const reb = this.rebindTarget;
    if (reb) {
      // Issue #21：改键态绝不吞掉全场急停键
      if (m.shouldTriggerEstopDuringRebind(reb, e.code, this.bindings)) {
        e.preventDefault();
        e.stopPropagation();
        this.rebindTarget = null;
        this.rebindError = null;
        this.executeAction('global_estop', m.inferKeyboardInputSource(e.code), e.code);
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      if (e.code === 'Escape') {
        this.rebindTarget = null;
        this.rebindError = null;
        this.emit();
        return;
      }
      const res = m.rebindKeypadAction(this.bindings, reb, e.code);
      if (!res.ok) {
        this.rebindError =
          res.error === 'duplicate_key'
            ? `duplicate:${e.code}`
            : res.error === 'reserved_key'
              ? `reserved:${e.code}`
              : `invalid:${e.code}`;
        this.emit();
        return;
      }
      this.bindings = res.bindings;
      this.persistBindings();
      this.rebindTarget = null;
      this.rebindError = null;
      this.emit();
      return;
    }

    const action = m.lookupActionForKeyCode(this.bindings, e.code);
    if (
      !m.shouldHandlePhysicalKeyEvent({
        code: e.code,
        action,
        target: e.target as HTMLElement | null,
        metaKey: e.metaKey,
        ctrlKey: e.ctrlKey,
        altKey: e.altKey,
        repeat: e.repeat,
      })
    ) {
      return;
    }
    if (!action) return;
    if (this.sink?.readonlyMode && action !== 'global_estop') {
      return;
    }
    e.preventDefault();
    this.executeAction(action, m.inferKeyboardInputSource(e.code), e.code);
  }

  public async connectWebHid(): Promise<void> {
    if (!this.webHidSupported || !this.navRef?.hid) {
      this.webHidStatus = 'unsupported';
      this.webHidError = 'webhid_unsupported';
      this.emit();
      return;
    }
    this.webHidError = null;
    this.emit();
    try {
      const m = await this.ensureLoaded();
      const devices = await this.navRef.hid.requestDevice({ filters: [] });
      const dev = devices[0];
      if (!dev) return;
      if (this.disposed) {
        if (dev.opened) await dev.close().catch(() => {});
        return;
      }
      // Issue #21：先断开旧设备再打开新设备，防重选同一设备时被反手关闭
      await this.disconnectWebHid();
      if (!dev.opened) await dev.open();
      if (this.disposed) {
        await dev.close().catch(() => {});
        return;
      }

      const listener = (ev: { data: DataView }) => {
        const action = m.parseWebHidKeypadReport(ev.data, m.DEFAULT_WEBHID_PROFILE);
        if (!action) return;
        const rawCode =
          ev.data.byteLength > 0
            ? `HID:0x${ev.data.getUint8(0).toString(16).toUpperCase()}`
            : 'HID';
        this.executeAction(action, 'usb_hid', rawCode);
      };
      dev.addEventListener('inputreport', listener);
      this.hidDevice = dev;
      this.hidListener = listener;
      this.webHidDeviceName = dev.productName || 'USB HID Keypad';
      this.webHidStatus = 'connected';
      this.emit();
    } catch (err) {
      this.webHidError = err instanceof Error ? err.message : String(err);
      this.emit();
    }
  }

  public async disconnectWebHid(): Promise<void> {
    const dev = this.hidDevice;
    const listener = this.hidListener;
    if (dev && listener) {
      try {
        dev.removeEventListener('inputreport', listener);
      } catch {
        /* ignore */
      }
    }
    if (dev && dev.opened) {
      try {
        await dev.close();
      } catch {
        /* ignore */
      }
    }
    this.hidDevice = null;
    this.hidListener = null;
    this.webHidDeviceName = null;
    this.webHidStatus = this.webHidSupported ? 'disconnected' : 'unsupported';
    this.emit();
  }

  /** 直接注入 WebHID 报告帧（支持急停字节 0xEE / 0xFF 零延迟兜底，其余按需懒加载解析） */
  public async injectWebHidReport(bytes: Uint8Array): Promise<KeypadCommandAck | null> {
    if (!this.mod && bytes.length > 0 && (bytes[0] === 0xee || bytes[0] === 0xff)) {
      return this.dispatchEmergencyFallback(
        'usb_hid',
        `HID:0x${bytes[0]!.toString(16).toUpperCase()}`,
      );
    }
    const m = await this.ensureLoaded();
    const action = m.parseWebHidKeypadReport(bytes, m.DEFAULT_WEBHID_PROFILE);
    if (!action) return null;
    const codeHex = bytes.length > 0 ? `HID:0x${bytes[0]!.toString(16).toUpperCase()}` : 'HID';
    return this.executeAction(action, 'usb_hid', codeHex);
  }

  public startRebind(action: PhysicalKeypadAction): void {
    if (this.sink?.readonlyMode) return;
    void this.ensureLoaded();
    this.rebindError = null;
    this.rebindTarget = action;
    this.emit();
  }

  public cancelRebind(): void {
    this.rebindTarget = null;
    this.rebindError = null;
    this.emit();
  }

  public async resetBindings(): Promise<void> {
    const m = await this.ensureLoaded();
    this.rebindTarget = null;
    this.rebindError = null;
    this.bindings = m.cloneDefaultBindings();
    this.persistBindings();
    this.emit();
  }

  public async dispose(): Promise<void> {
    this.disposed = true;
    this.stopListening();
    await this.disconnectWebHid();
    this.sink = null;
    this.listeners.clear();
  }
}

let singletonKeypadService: KeypadRuntimeService | null = null;

export function createKeypadService(opts?: KeypadServiceOptions): KeypadRuntimeService {
  return new KeypadRuntimeService(opts);
}

export function getKeypadService(): KeypadRuntimeService {
  if (!singletonKeypadService) {
    singletonKeypadService = new KeypadRuntimeService();
  }
  return singletonKeypadService;
}

export async function resetKeypadServiceForTest(): Promise<void> {
  await singletonKeypadService?.dispose();
  singletonKeypadService = null;
}

export function useKeypadServiceSnapshot(
  service: KeypadRuntimeService = getKeypadService(),
): KeypadServiceSnapshot {
  return useSyncExternalStore(service.subscribe, service.getSnapshot, service.getSnapshot);
}
