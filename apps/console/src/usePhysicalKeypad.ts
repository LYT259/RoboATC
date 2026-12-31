/**
 * usePhysicalKeypad —— 实体按键板 / 外接数字小键盘 / 宏键盘 + WebHID React Hook。
 *
 * 将物理键位事件与 WebHID InputReport 统一转换为协议校验通过的 `KeypadDispatchCommand`，
 * 并下发至 `RadarDispatchApi.executeKeypadCommand()`：
 *  - 输入框内不劫持常规键（专用非文本硬件急停键 F12 与 WebHID 急停除外）；
 *  - 支持界面内点击改键、防冲突提示、一键恢复默认键位及 localStorage 持久化；
 *  - 导演组/后台只读机位仅放行 `global_estop`，严禁发优先/换任务/单机停止；
 *  - 无 WebHID 环境安全降级（不报错不崩溃）。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  KeypadCommandAck,
  KeypadDispatchCommand,
  KeypadInputSource,
  SwitchTaskKind,
} from '@roboatc/show-protocol';
import { persistedSet } from './appStorage';
import {
  DEFAULT_WEBHID_PROFILE,
  KEYPAD_BINDINGS_STORAGE_KEY,
  cloneDefaultBindings,
  inferKeyboardInputSource,
  isWebHidSupported,
  lookupActionForKeyCode,
  normalizeKeypadBindings,
  parseWebHidKeypadReport,
  rebindKeypadAction,
  resolveKeypadActionToCommand,
  shouldHandlePhysicalKeyEvent,
  shouldTriggerEstopDuringRebind,
  type PhysicalKeypadAction,
  type PhysicalKeypadBindings,
} from './keypadMapping';
import type { RadarDispatchApi } from './useRadarDispatch';

interface WebHidDeviceLike {
  productName?: string;
  opened?: boolean;
  open: () => Promise<void>;
  close: () => Promise<void>;
  addEventListener: (type: 'inputreport', listener: (ev: { data: DataView }) => void) => void;
  removeEventListener: (type: 'inputreport', listener: (ev: { data: DataView }) => void) => void;
}

interface WebHidApiLike {
  requestDevice: (opts: { filters: unknown[] }) => Promise<WebHidDeviceLike[]>;
}

export interface PhysicalKeypadFeedback {
  seq: number;
  action: PhysicalKeypadAction;
  source: KeypadInputSource;
  codeLabel: string;
  commandKind?: KeypadDispatchCommand['kind'];
  accepted: boolean;
  detail?: string;
  atMs: number;
}

export interface PhysicalKeypadApi {
  bindings: PhysicalKeypadBindings;
  rebindTarget: PhysicalKeypadAction | null;
  rebindError: string | null;
  startRebind: (action: PhysicalKeypadAction) => void;
  cancelRebind: () => void;
  resetBindings: () => void;
  webHidSupported: boolean;
  webHidStatus: 'unsupported' | 'disconnected' | 'connected';
  webHidDeviceName: string | null;
  webHidError: string | null;
  connectWebHid: () => Promise<void>;
  disconnectWebHid: () => Promise<void>;
  lastFeedback: PhysicalKeypadFeedback | null;
  /** 供调试或外部桥接直接注入 WebHID 报告帧 */
  injectWebHidReport: (bytes: Uint8Array) => KeypadCommandAck | null;
}

function loadInitialBindings(): PhysicalKeypadBindings {
  try {
    const raw = localStorage.getItem(KEYPAD_BINDINGS_STORAGE_KEY);
    if (raw) return normalizeKeypadBindings(JSON.parse(raw));
  } catch {
    /* 损坏存储安全退回默认键位 */
  }
  return cloneDefaultBindings();
}

export function usePhysicalKeypad(opts: {
  enabled: boolean;
  dispatch: RadarDispatchApi;
  targetTaskKind: SwitchTaskKind;
}): PhysicalKeypadApi {
  const { enabled, dispatch, targetTaskKind } = opts;

  const [bindings, setBindings] = useState<PhysicalKeypadBindings>(loadInitialBindings);
  const [rebindTarget, setRebindTarget] = useState<PhysicalKeypadAction | null>(null);
  const [rebindError, setRebindError] = useState<string | null>(null);
  const [lastFeedback, setLastFeedback] = useState<PhysicalKeypadFeedback | null>(null);

  const webHidSupported = typeof navigator !== 'undefined' && isWebHidSupported(navigator);
  const [webHidStatus, setWebHidStatus] = useState<'unsupported' | 'disconnected' | 'connected'>(
    webHidSupported ? 'disconnected' : 'unsupported',
  );
  const [webHidDeviceName, setWebHidDeviceName] = useState<string | null>(null);
  const [webHidError, setWebHidError] = useState<string | null>(null);

  const hidDeviceRef = useRef<WebHidDeviceLike | null>(null);
  const hidListenerRef = useRef<((ev: { data: DataView }) => void) | null>(null);
  const seqRef = useRef(1);

  const dispatchRef = useRef(dispatch);
  dispatchRef.current = dispatch;
  const bindingsRef = useRef(bindings);
  bindingsRef.current = bindings;
  const targetTaskRef = useRef(targetTaskKind);
  targetTaskRef.current = targetTaskKind;
  const rebindRef = useRef(rebindTarget);
  rebindRef.current = rebindTarget;

  useEffect(() => {
    try {
      persistedSet(KEYPAD_BINDINGS_STORAGE_KEY, JSON.stringify(bindings));
    } catch {
      /* ignore */
    }
  }, [bindings]);

  // 切换为只读角色（导演组/后台）时立即退出自定义改键捕获态，防止滞留拦截键盘
  useEffect(() => {
    if (dispatch.readonlyMode) {
      setRebindTarget(null);
      setRebindError(null);
    }
  }, [dispatch.readonlyMode]);

  const executeAction = useCallback(
    (action: PhysicalKeypadAction, source: KeypadInputSource, codeLabel: string): KeypadCommandAck | null => {
      const d = dispatchRef.current;
      const nowMs = Date.now();
      const intent = resolveKeypadActionToCommand(action, source, {
        robots: d.snapshot.robots,
        selectedRobot: d.selectedRobot,
        conflicts: d.snapshot.activeConflicts,
        dispatches: d.snapshot.activeDispatches,
        targetTaskKind: targetTaskRef.current,
        readonlyMode: d.readonlyMode,
        terminalId: d.lan.terminalId,
        nowMs,
        commandId: `phy-${action}-${seqRef.current}`,
      });

      if (intent.kind === 'ignored') {
        setLastFeedback({
          seq: seqRef.current++,
          action,
          source,
          codeLabel,
          accepted: false,
          detail: intent.reason,
          atMs: nowMs,
        });
        return null;
      }

      if (intent.kind === 'select_robot') {
        d.selectRobot(intent.robot);
        setLastFeedback({
          seq: seqRef.current++,
          action,
          source,
          codeLabel,
          accepted: true,
          detail: `#${intent.robot}`,
          atMs: nowMs,
        });
        return null;
      }

      const ack = d.executeKeypadCommand(intent.command);
      setLastFeedback({
        seq: seqRef.current++,
        action,
        source,
        codeLabel,
        commandKind: intent.command.kind,
        accepted: ack.accepted,
        detail: ack.rejectReason ?? intent.command.kind,
        atMs: nowMs,
      });
      return ack;
    },
    [],
  );

  // 物理键盘 / 外接数字小键盘 / 宏键盘监听
  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (e: KeyboardEvent): void => {
      // 1) 正在自定义改键模式：捕获下一次物理按键（绝不吞掉全场急停键，Issue #21）
      const reb = rebindRef.current;
      if (reb) {
        if (shouldTriggerEstopDuringRebind(reb, e.code, bindingsRef.current)) {
          e.preventDefault();
          e.stopPropagation();
          setRebindTarget(null);
          setRebindError(null);
          executeAction('global_estop', inferKeyboardInputSource(e.code), e.code);
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        if (e.code === 'Escape') {
          setRebindTarget(null);
          setRebindError(null);
          return;
        }
        const res = rebindKeypadAction(bindingsRef.current, reb, e.code);
        if (!res.ok) {
          setRebindError(
            res.error === 'duplicate_key'
              ? `duplicate:${e.code}`
              : res.error === 'reserved_key'
                ? `reserved:${e.code}`
                : `invalid:${e.code}`,
          );
          return;
        }
        setBindings(res.bindings);
        setRebindTarget(null);
        setRebindError(null);
        return;
      }

      // 2) 常规物理按键触发
      const action = lookupActionForKeyCode(bindingsRef.current, e.code);
      if (
        !shouldHandlePhysicalKeyEvent({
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
      // 只读机位对非急停键直接不消费、不阻断默认浏览器行为
      if (dispatchRef.current.readonlyMode && action !== 'global_estop') {
        return;
      }
      e.preventDefault();
      executeAction(action, inferKeyboardInputSource(e.code), e.code);
    };

    window.addEventListener('keydown', onKeyDown, { capture: true });
    return () => window.removeEventListener('keydown', onKeyDown, { capture: true });
  }, [enabled, executeAction]);

  const disconnectWebHid = useCallback(async () => {
    const dev = hidDeviceRef.current;
    const listener = hidListenerRef.current;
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
    hidDeviceRef.current = null;
    hidListenerRef.current = null;
    setWebHidDeviceName(null);
    setWebHidStatus(webHidSupported ? 'disconnected' : 'unsupported');
  }, [webHidSupported]);

  useEffect(() => {
    return () => {
      void disconnectWebHid();
    };
  }, [disconnectWebHid]);

  const connectWebHid = useCallback(async () => {
    if (!webHidSupported) {
      setWebHidStatus('unsupported');
      setWebHidError('webhid_unsupported');
      return;
    }
    setWebHidError(null);
    try {
      const hid = (navigator as unknown as { hid: WebHidApiLike }).hid;
      const devices = await hid.requestDevice({ filters: [] });
      const dev = devices[0];
      if (!dev) return;
      // 必须先断开清理旧连接再打开新设备（Issue #21：防止重选同一设备时把刚打开的设备又关掉）
      await disconnectWebHid();
      if (!dev.opened) await dev.open();

      const listener = (ev: { data: DataView }) => {
        const action = parseWebHidKeypadReport(ev.data, DEFAULT_WEBHID_PROFILE);
        if (!action) return;
        const rawCode = ev.data.byteLength > 0 ? `HID:0x${ev.data.getUint8(0).toString(16).toUpperCase()}` : 'HID';
        executeAction(action, 'usb_hid', rawCode);
      };
      dev.addEventListener('inputreport', listener);
      hidDeviceRef.current = dev;
      hidListenerRef.current = listener;
      setWebHidDeviceName(dev.productName || 'USB HID Keypad');
      setWebHidStatus('connected');
    } catch (err) {
      setWebHidError(err instanceof Error ? err.message : String(err));
    }
  }, [disconnectWebHid, executeAction, webHidSupported]);

  const injectWebHidReport = useCallback(
    (bytes: Uint8Array): KeypadCommandAck | null => {
      const action = parseWebHidKeypadReport(bytes, DEFAULT_WEBHID_PROFILE);
      if (!action) return null;
      const codeHex = bytes.length > 0 ? `HID:0x${bytes[0]!.toString(16).toUpperCase()}` : 'HID';
      return executeAction(action, 'usb_hid', codeHex);
    },
    [executeAction],
  );

  const startRebind = useCallback((action: PhysicalKeypadAction) => {
    setRebindError(null);
    setRebindTarget(action);
  }, []);

  const cancelRebind = useCallback(() => {
    setRebindTarget(null);
    setRebindError(null);
  }, []);

  const resetBindings = useCallback(() => {
    setRebindTarget(null);
    setRebindError(null);
    setBindings(cloneDefaultBindings());
  }, []);

  return {
    bindings,
    rebindTarget,
    rebindError,
    startRebind,
    cancelRebind,
    resetBindings,
    webHidSupported,
    webHidStatus,
    webHidDeviceName,
    webHidError,
    connectWebHid,
    disconnectWebHid,
    lastFeedback,
    injectWebHidReport,
  };
}
