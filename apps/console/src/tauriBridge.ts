/**
 * tauriBridge —— Tauri 原生桌面壳前端类型安全薄封装（Wave 2 接线用）。
 *
 * 设计约束：
 *  - 零顶层静态导入 `@tauri-apps/*`（全部按需动态 import，保持 Web 浏览器模式零体积开销与零运行时报错）；
 *  - 非 Tauri 浏览器环境优雅降级（no-op / 安全回退），绝不抛未捕获异常；
 *  - 严禁反向依赖 `App.tsx` 或 `appSections/*`，避免循环依赖；
 *  - 外链打开实行协议与可选前缀白名单（fail-closed），仅放行 `https:`。
 */
import type { Lang } from './langs';

export type WindowThemeMode = 'light' | 'dark' | 'system' | 'auto';
export type NormalizedWindowTheme = 'light' | 'dark' | 'system';

export interface SidecarLogEntry {
  which: string;
  content: string;
  totalBytes: number;
  returnedBytes: number;
  truncated: boolean;
}

export interface SidecarLogsPayload {
  maxBytes: number;
  totalReturnedBytes: number;
  logs: SidecarLogEntry[];
}

export type NativeMenuEditAction = 'undo' | 'redo';

export interface OpenExternalUrlOptions {
  /** 可选 URL 前缀白名单（例如 `['https://github.com/LYT259/']`）；未传时仍强制要求 `https:` 协议 */
  allowedPrefixes?: readonly string[];
}

/** 是否运行在 Tauri 桌面壳内（与 useBackends.isTauriShell 口径一致，无交叉模块依赖） */
export function isTauriShell(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

/** 归一化窗口主题值（将主题偏好中的 `'auto'` 映射为 Rust 侧标准 `'system'`） */
export function normalizeWindowTheme(theme: WindowThemeMode): NormalizedWindowTheme {
  if (theme === 'light' || theme === 'dark') return theme;
  return 'system';
}

/**
 * 同步系统窗口与 macOS 标题栏/原生弹窗的浅深外观。
 * 浏览器环境或旧壳不支持该命令时静默返回 `false`。
 */
export async function setWindowTheme(theme: WindowThemeMode): Promise<boolean> {
  if (!isTauriShell()) return false;
  try {
    const core = await import('@tauri-apps/api/core');
    await core.invoke('set_window_theme', { theme: normalizeWindowTheme(theme) });
    return true;
  } catch {
    return false;
  }
}

/**
 * 按当前界面语言刷新原生菜单栏文案（支持全部 10 门语言）。
 * 浏览器环境或旧壳不支持该命令时静默返回 `false`。
 */
export async function syncNativeMenu(lang: Lang | string): Promise<boolean> {
  if (!isTauriShell()) return false;
  const trimmed = lang.trim();
  if (!trimmed) return false;
  try {
    const core = await import('@tauri-apps/api/core');
    await core.invoke('sync_native_menu', { lang: trimmed });
    return true;
  } catch {
    return false;
  }
}

/**
 * 读取经 Rust 侧脱敏且有界的侧车日志（`sim` / `multids` / `radio`），供诊断包挂载。
 * 浏览器环境或读取失败返回 `null`。
 */
export async function readSidecarLogs(maxBytes?: number): Promise<SidecarLogsPayload | null> {
  if (!isTauriShell()) return null;
  let clampedMax: number | undefined;
  if (typeof maxBytes === 'number' && Number.isFinite(maxBytes)) {
    clampedMax = Math.max(0, Math.floor(maxBytes));
  }
  try {
    const core = await import('@tauri-apps/api/core');
    const args = clampedMax === undefined ? {} : { maxBytes: clampedMax };
    return await core.invoke<SidecarLogsPayload>('read_sidecar_logs', args);
  } catch {
    return null;
  }
}

function hasUnsafePathSegments(pathname: string): boolean {
  for (const seg of pathname.split('/')) {
    if (!seg) continue;
    let decoded = seg;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      return true;
    }
    if (
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('/') ||
      decoded.includes('\\')
    ) {
      return true;
    }
  }
  return false;
}

function matchesAllowedPrefix(parsed: URL, prefix: string): boolean {
  let allowed: URL;
  try {
    allowed = new URL(prefix.trim());
  } catch {
    return false;
  }
  if (allowed.protocol !== 'https:' || allowed.username || allowed.password) {
    return false;
  }
  if (parsed.origin !== allowed.origin) {
    return false;
  }
  if (allowed.search && parsed.search !== allowed.search) {
    return false;
  }
  if (allowed.pathname === '/') {
    return true;
  }
  if (allowed.pathname.endsWith('/')) {
    return parsed.pathname.startsWith(allowed.pathname);
  }
  const baseNoSlash = allowed.pathname.replace(/\/+$/, '');
  return (
    parsed.pathname === baseNoSlash ||
    parsed.pathname.startsWith(`${baseNoSlash}/`)
  );
}

/**
 * 校验并归一化外链（fail-closed）：
 *  - 强制 `https:` 协议且禁止 URL userinfo（防止 `https://trusted@evil.com` 欺骗）；
 *  - 禁止编码路径穿越段（如 `%2e%2e`、`%2f`、`%5c`）；
 *  - 若传入 `allowedPrefixes`，按解析后的 `origin` 与目录边界归一化路径严格比对。
 * 通过时返回归一化后的 `parsed.href`，否则返回 `null`。
 */
export function normalizeAllowedExternalUrl(
  url: string,
  allowedPrefixes?: readonly string[],
): string | null {
  if (typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  if (hasUnsafePathSegments(parsed.pathname)) return null;
  if (allowedPrefixes && allowedPrefixes.length > 0) {
    if (!allowedPrefixes.some((prefix) => matchesAllowedPrefix(parsed, prefix))) {
      return null;
    }
  }
  return parsed.href;
}

/** 校验外链是否满足安全协议（仅 `https:`）及可选前缀白名单（fail-closed） */
export function isAllowedExternalUrl(
  url: string,
  allowedPrefixes?: readonly string[],
): boolean {
  return normalizeAllowedExternalUrl(url, allowedPrefixes) !== null;
}

/**
 * 打开外部 HTTPS 链接（向下游统一传递归一化后的安全 URL）：
 *  - Tauri 壳内优先调用 `tauri-plugin-shell`（规避 WKWebView 中 `window.open` 静默失效）；
 *  - 浏览器模式回退至 `window.open(..., '_blank', 'noopener,noreferrer')`。
 */
export async function openExternalUrl(
  url: string,
  opts?: OpenExternalUrlOptions,
): Promise<boolean> {
  const safeHref = normalizeAllowedExternalUrl(url, opts?.allowedPrefixes);
  if (!safeHref) return false;
  if (isTauriShell()) {
    try {
      const shell = await import('@tauri-apps/plugin-shell');
      await shell.open(safeHref);
      return true;
    } catch {
      return false;
    }
  }
  if (typeof window === 'undefined' || typeof window.open !== 'function') {
    return false;
  }
  try {
    const opened = window.open(safeHref, '_blank', 'noopener,noreferrer');
    return opened !== null;
  } catch {
    return false;
  }
}

/** 运行时同步 macOS Dock 图标浅/深版本（浏览器端或非 macOS 静默 no-op） */
export async function setDockIcon(dark: boolean): Promise<boolean> {
  if (!isTauriShell()) return false;
  try {
    const core = await import('@tauri-apps/api/core');
    await core.invoke('set_dock_icon', { dark });
    return true;
  } catch {
    return false;
  }
}

/** 订阅原生编辑菜单「撤销/重做」点击事件（`menu:edit`）；浏览器端返回 no-op 退订函数 */
export async function listenNativeMenuEdit(
  handler: (action: NativeMenuEditAction) => void,
): Promise<() => void> {
  if (!isTauriShell()) return () => {};
  try {
    const ev = await import('@tauri-apps/api/event');
    return await ev.listen<string>('menu:edit', (e) => {
      if (e.payload === 'undo' || e.payload === 'redo') {
        handler(e.payload);
      }
    });
  } catch {
    return () => {};
  }
}

/** 订阅原生帮助菜单外链打开事件（`menu:open-url`），自动校验并归一化安全白名单 URL */
export async function listenNativeMenuOpenUrl(
  handler: (url: string) => void,
  opts?: OpenExternalUrlOptions,
): Promise<() => void> {
  if (!isTauriShell()) return () => {};
  try {
    const ev = await import('@tauri-apps/api/event');
    return await ev.listen<string>('menu:open-url', (e) => {
      if (typeof e.payload === 'string') {
        const safeHref = normalizeAllowedExternalUrl(e.payload, opts?.allowedPrefixes);
        if (safeHref) handler(safeHref);
      }
    });
  } catch {
    return () => {};
  }
}
