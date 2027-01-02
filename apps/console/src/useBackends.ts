/**
 * useBackends —— sidecar 后端进程面板（仅 Tauri 壳内可用;Web 模式隐藏）。
 * sim / multi-DS 的启动/停止/状态,经 Tauri command 与 Rust 进程管理器交互。
 * 日志在 /tmp/roboatc/{which}.log（GUI 进程无终端）。
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';

export interface BackendState {
  which: string;
  running: boolean;
  uptimeSecs: number;
}

export const AUTO_START_SIM_STORAGE_KEY = 'roboatc.backends.autoStartSim';
const AUTO_START_SIM_EVT = 'roboatc:autostart-sim-change';

export function isTauriShell(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

/** 读取「冷启自动拉起模拟侧车」偏好（默认 true 保持既有行为，真机现场可关闭省资源） */
export function getAutoStartSimPref(): boolean {
  try {
    const v = localStorage.getItem(AUTO_START_SIM_STORAGE_KEY);
    return v !== 'off' && v !== 'false';
  } catch {
    return true;
  }
}

/** 写入「冷启自动拉起模拟侧车」偏好（Tauri 壳按需双写至 plugin-store，避免与 appStorage 循环依赖） */
export function setAutoStartSimPref(enabled: boolean): void {
  const val = enabled ? 'on' : 'off';
  try {
    localStorage.setItem(AUTO_START_SIM_STORAGE_KEY, val);
  } catch { /* 配额满静默 */ }
  if (isTauriShell()) {
    void import('@tauri-apps/plugin-store')
      .then((m) => m.load('prefs.json', { autoSave: true }))
      .then((s) => s.set(AUTO_START_SIM_STORAGE_KEY, val))
      .catch(() => { /* ignore */ });
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(AUTO_START_SIM_EVT, { detail: enabled }));
  }
}

function subscribeAutoStartSim(cb: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  window.addEventListener(AUTO_START_SIM_EVT, cb);
  window.addEventListener('storage', cb);
  return () => {
    window.removeEventListener(AUTO_START_SIM_EVT, cb);
    window.removeEventListener('storage', cb);
  };
}

export function useAutoStartSimPref(): boolean {
  return useSyncExternalStore(subscribeAutoStartSim, getAutoStartSimPref, () => true);
}

/** 计算冷启应拉起的侧车列表（multi-DS 始终拉起以保障安全链；sim 按偏好决定） */
export function resolveAutoStartBackends(autoStartSim: boolean): string[] {
  return autoStartSim ? ['sim', 'multids'] : ['multids'];
}

/** 比较两组侧车状态是否完全一致（无变化时跳过 setBackends，避免 1Hz 无意义重渲染） */
export function areBackendsEqual(
  prev: readonly BackendState[],
  next: readonly BackendState[],
): boolean {
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i++) {
    const a = prev[i]!;
    const b = next[i]!;
    if (a.which !== b.which || a.running !== b.running || a.uptimeSecs !== b.uptimeSecs) {
      return false;
    }
  }
  return true;
}

export function useBackends(opts?: { autoStartSim?: boolean }): {
  available: boolean;
  backends: BackendState[];
  toggle: (which: string) => void;
  error: string | null;
  clearError: () => void;
} {
  const available = isTauriShell();
  const autoStartSim = opts?.autoStartSim ?? getAutoStartSimPref();
  const [backends, setBackends] = useState<BackendState[]>([]);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const backendsRef = useRef<BackendState[]>(backends);
  backendsRef.current = backends;
  const invokeRef = useRef<((cmd: string, args?: Record<string, unknown>) => Promise<unknown>) | null>(null);

  useEffect(() => {
    if (!available) return;
    let cancelled = false;
    void (async () => {
      const core = await import('@tauri-apps/api/core');
      if (cancelled) return;
      invokeRef.current = core.invoke;
      // 首启自启：backend_start 幂等（已在运行 = Ok），失败说明 sidecar 产物缺失等真实问题
      // ——直接暴露至 error（不再被后续 backend_status 轮询误清空）
      for (const which of resolveAutoStartBackends(autoStartSim)) {
        try {
          await core.invoke('backend_start', { which });
        } catch (e) {
          if (!cancelled) setActionError(String(e));
        }
      }
    })();
    const iv = setInterval(async () => {
      if (cancelled || !invokeRef.current) return;
      try {
        const st = (await invokeRef.current('backend_status')) as BackendState[];
        if (cancelled) return;
        setBackends((prev) => (areBackendsEqual(prev, st) ? prev : st));
        setPollError((prev) => (prev === null ? prev : null));
      } catch (e) {
        if (!cancelled) {
          const msg = String(e);
          setPollError((prev) => (prev === msg ? prev : msg));
        }
      }
    }, 1000);
    return () => {
      cancelled = true;
      clearInterval(iv);
    };
  }, [available, autoStartSim]);

  const toggle = useCallback((which: string): void => {
    const invoke = invokeRef.current;
    if (!invoke) return;
    const target = backendsRef.current.find((b) => b.which === which);
    // start/stop 均幂等（后端保证），手快双击不再产生可展示的错误
    void invoke('backend_' + (target?.running ? 'stop' : 'start'), { which })
      .then(() => {
        setActionError((prev) => (prev === null ? prev : null));
      })
      .catch((e: unknown) => setActionError(String(e)));
  }, []);

  const clearError = useCallback((): void => {
    setActionError(null);
    setPollError(null);
  }, []);

  return { available, backends, toggle, error: actionError ?? pollError, clearError };
}
