/**
 * useAppTauriBindings —— 集中承载桌面原生壳（Tauri）与浏览器生命周期接线：
 *  - 自动更新 / 菜单手动检查更新 / 演出中重启锁；
 *  - 全局 Space 急停热键（plugin-global-shortcut）；
 *  - 原生帮助外链（走 tauriBridge openExternalUrl + 白名单）；
 *  - 原生编辑菜单撤销/重做（menu:edit）与文件/偏好菜单（menu:file / menu:preferences）；
 *  - 独立于 lineCount 的录制期 crash-mark 落盘（修复 <64 行短录制漏写）与未导出日志离开确认；
 *  - 窗口拖拽手势。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { isTauriShell } from '../useBackends';
import { useUpdateChannel } from '../updateChannel';
import {
  listenNativeMenuEdit,
  listenNativeMenuOpenUrl,
  openExternalUrl,
} from '../tauriBridge';
import type { UpdateSessionBadge } from './SessionTransportBar';

const ALLOWED_EXTERNAL_URL_PREFIXES = ['https://github.com/LYT259/'] as const;

export interface UseAppTauriBindingsOptions {
  showPhase: 'idle' | 'running' | 'held';
  tShowSeconds: number;
  estopArmed: boolean;
  estopAll: () => void;
  editMode: boolean;
  onUndo: () => void;
  onRedo: () => void;
  onOpenPrefs: () => void;
  onMenuFile: (action: string) => void;
  recording: boolean;
  recordedLineCount: number;
  recordedExported: boolean;
}

export interface AppTauriBindingsState {
  updSession: UpdateSessionBadge | null;
  updPct: number | null;
  updReady: boolean;
  updManual: null | 'checking' | 'latest' | 'fail';
  crashMark: { tShowS: number } | null;
  dismissCrashMark: () => void;
  dragWindow: (e: React.PointerEvent<HTMLElement>) => void;
}

export function useAppTauriBindings({
  showPhase,
  tShowSeconds,
  estopArmed,
  estopAll,
  editMode,
  onUndo,
  onRedo,
  onOpenPrefs,
  onMenuFile,
  recording,
  recordedLineCount,
  recordedExported,
}: UseAppTauriBindingsOptions): AppTauriBindingsState {
  const [updSession, setUpdSession] = useState<UpdateSessionBadge | null>(null);
  const [updPct, setUpdPct] = useState<number | null>(null);
  const [updReady, setUpdReady] = useState(false);
  const [updManual, setUpdManual] = useState<null | 'checking' | 'latest' | 'fail'>(null);

  const editModeRef = useRef(editMode);
  editModeRef.current = editMode;
  const onUndoRef = useRef(onUndo);
  onUndoRef.current = onUndo;
  const onRedoRef = useRef(onRedo);
  onRedoRef.current = onRedo;
  const menuFileRef = useRef(onMenuFile);
  menuFileRef.current = onMenuFile;
  const openPrefsRef = useRef(onOpenPrefs);
  openPrefsRef.current = onOpenPrefs;
  const showSecRef = useRef(tShowSeconds);
  showSecRef.current = tShowSeconds;

  // 自动更新（仅 Tauri 壳内唯一入口）
  const channel = useUpdateChannel();
  useEffect(() => {
    if (!isTauriShell()) return;
    let cancelled = false;
    setUpdPct(null);
    setUpdReady(false);
    setUpdSession(null);
    void import('../updater').then(async (m) => {
      const session = await m.checkAndAutoDownload((pct) => {
        if (!cancelled) {
          setUpdPct(pct);
          if (pct === 100) setUpdReady(true);
        }
      });
      if (session && !cancelled) {
        setUpdSession({
          version: session.info.version,
          installAndRestart: session.installAndRestart,
        });
      }
    });
    return () => { cancelled = true; };
  }, [channel]);

  useEffect(() => {
    void import('../updater').then((m) => m.setUpdaterRestartLock(showPhase !== 'idle'));
  }, [showPhase]);

  // 全局 Space 急停热键（桌面窗口失焦兜底）
  useEffect(() => {
    if (!isTauriShell() || !estopArmed) return;
    let disposed = false;
    let cleanup: (() => void) | null = null;
    void (async () => {
      try {
        const gs = await import('@tauri-apps/plugin-global-shortcut');
        await gs.register('Space', (ev) => {
          if (ev.state === 'Pressed') estopAll();
        });
        if (disposed) {
          void gs.unregister('Space');
          return;
        }
        cleanup = () => { void gs.unregister('Space'); };
      } catch { /* 插件/权限缺失：窗口内空格兜底仍在 */ }
    })();
    return () => { disposed = true; cleanup?.(); };
  }, [estopArmed, estopAll]);

  // 原生帮助菜单外链（经 tauriBridge + 前缀白名单）
  useEffect(() => {
    if (!isTauriShell()) return;
    let disposed = false;
    let un: (() => void) | null = null;
    void listenNativeMenuOpenUrl(
      (url) => {
        void openExternalUrl(url, { allowedPrefixes: ALLOWED_EXTERNAL_URL_PREFIXES });
      },
      { allowedPrefixes: ALLOWED_EXTERNAL_URL_PREFIXES },
    ).then((fn) => {
      if (disposed) fn();
      else un = fn;
    });
    return () => { disposed = true; un?.(); };
  }, []);

  // 原生编辑菜单撤销/重做（仅编辑态生效）
  useEffect(() => {
    if (!isTauriShell()) return;
    let disposed = false;
    let un: (() => void) | null = null;
    void listenNativeMenuEdit((action) => {
      if (!editModeRef.current) return;
      if (action === 'undo') onUndoRef.current();
      else onRedoRef.current();
    }).then((fn) => {
      if (disposed) fn();
      else un = fn;
    });
    return () => { disposed = true; un?.(); };
  }, []);

  // 原生文件与偏好菜单（StrictMode disposed 守卫防止双注册）
  useEffect(() => {
    if (!isTauriShell()) return;
    let disposed = false;
    let un: (() => void) | null = null;
    let unPrefs: (() => void) | null = null;
    void import('@tauri-apps/api/event').then(async (ev) => {
      const fnPrefs = await ev.listen('menu:preferences', () => openPrefsRef.current());
      if (disposed) {
        fnPrefs();
        return;
      }
      unPrefs = fnPrefs;
      const fnFile = await ev.listen<string>('menu:file', (e) => menuFileRef.current(e.payload));
      if (disposed) {
        fnFile();
        return;
      }
      un = fnFile;
    });
    return () => {
      disposed = true;
      un?.();
      unPrefs?.();
    };
  }, []);

  // 原生菜单手动检查更新（StrictMode disposed 守卫防止双注册）
  useEffect(() => {
    if (!isTauriShell()) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    void import('@tauri-apps/api/event').then(async (ev) => {
      const fn = await ev.listen('menu:check-update', () => {
        setUpdManual('checking');
        void import('../updater').then(async (m) => {
          const r = await m.manualCheck();
          if (disposed) return;
          if (r.status === 'found') {
            setUpdManual(null);
            const session = await m.checkAndAutoDownload((pct) => {
              if (disposed) return;
              setUpdPct(pct);
              if (pct === 100) setUpdReady(true);
            });
            if (session && !disposed) {
              setUpdSession({
                version: session.info.version,
                installAndRestart: session.installAndRestart,
              });
            }
            return;
          }
          setUpdManual(r.status);
          timer = setTimeout(() => {
            if (!disposed) setUpdManual(null);
          }, 5000);
        });
      });
      if (disposed) {
        fn();
        return;
      }
      unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
      if (timer) clearTimeout(timer);
    };
  }, []);

  // 修复 <64 行短录制漏写 crash-mark：独立监听录制态 beforeunload
  useEffect(() => {
    const onCrashMark = (): void => {
      if (recording) {
        try {
          localStorage.setItem(
            'roboatc.crash-mark',
            JSON.stringify({ tShowS: showSecRef.current, at: Date.now() }),
          );
        } catch { /* ignore */ }
      } else {
        try { localStorage.removeItem('roboatc.crash-mark'); } catch { /* ignore */ }
      }
    };
    window.addEventListener('beforeunload', onCrashMark);
    return () => window.removeEventListener('beforeunload', onCrashMark);
  }, [recording]);

  // 未导出日志离开确认
  useEffect(() => {
    if (recordedLineCount === 0 || recordedExported) return;
    const onUnloadConfirm = (e: BeforeUnloadEvent): void => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onUnloadConfirm);
    return () => window.removeEventListener('beforeunload', onUnloadConfirm);
  }, [recordedLineCount, recordedExported]);

  const [crashMark, setCrashMark] = useState<{ tShowS: number } | null>(() => {
    try {
      const raw = localStorage.getItem('roboatc.crash-mark');
      if (!raw) return null;
      localStorage.removeItem('roboatc.crash-mark');
      return JSON.parse(raw) as { tShowS: number };
    } catch { return null; }
  });

  const dismissCrashMark = useCallback(() => setCrashMark(null), []);

  const dragWindow = useCallback((e: React.PointerEvent<HTMLElement>): void => {
    if (!isTauriShell()) return;
    if ((e.target as HTMLElement).closest('button, select, input, a, textarea')) return;
    void import('@tauri-apps/api/window').then((m) => m.getCurrentWindow().startDragging());
  }, []);

  return {
    updSession,
    updPct,
    updReady,
    updManual,
    crashMark,
    dismissCrashMark,
    dragWindow,
  };
}
