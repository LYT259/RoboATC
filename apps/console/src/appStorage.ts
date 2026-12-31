/**
 * appStorage —— 偏好持久化的双路存储（ADR-0008 §8.7「打包后迁 Tauri store」）。
 *
 * 策略：localStorage 始终为同步读缓存,Tauri 壳内以 plugin-store（prefs.json）为准——
 *  - 启动时 hydrateTauriStore() 把 plugin-store 的 roboatc.* 条目压入 localStorage,
 *    再挂 React——消费方（i18n/useFieldMap）保持同步读,零改动、无首帧闪烁;
 *  - 写入 persistedSet() 双写（localStorage 同步 + plugin-store 异步 fire-and-forget）;
 *  - 浏览器（dev/CI）全程 localStorage,行为与迁移前完全一致。
 */
import { isTauriShell } from './useBackends';

const KEY_PREFIX = 'roboatc.';
const LEGACY_KEY_PREFIX = 'ghpaths.';
let storeLoader: Promise<{ set: (k: string, v: string) => Promise<void>; entries: () => Promise<Array<[string, unknown]>> }> | null = null;

function loadStore() {
  if (!storeLoader) {
    storeLoader = import('@tauri-apps/plugin-store')
      .then((m) => m.load('prefs.json', { autoSave: true }))
      .catch((e) => {
        console.warn('[roboatc] plugin-store 不可用,偏好仅存 localStorage', e);
        storeLoader = null;
        throw e;
      });
  }
  return storeLoader;
}

/** 一次性把旧 ghpaths.* localStorage 键迁移到 roboatc.*（新键已存在时不覆盖，ADR-0031） */
function migrateLegacyLocalStorage(): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const legacyKeys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(LEGACY_KEY_PREFIX)) legacyKeys.push(k);
    }
    for (const oldKey of legacyKeys) {
      const newKey = KEY_PREFIX + oldKey.slice(LEGACY_KEY_PREFIX.length);
      if (localStorage.getItem(newKey) === null) {
        const val = localStorage.getItem(oldKey);
        if (val !== null) localStorage.setItem(newKey, val);
      }
    }
  } catch { /* 存储不可用或受限时静默忽略 */ }
}

/** Tauri 壳启动水合:plugin-store → localStorage（浏览器仅跑旧键迁移）。React 挂载前调用。 */
export async function hydrateTauriStore(): Promise<void> {
  migrateLegacyLocalStorage();
  if (!isTauriShell()) return;
  try {
    const store = await loadStore();
    const entries = await store.entries();
    const map = new Map(entries.filter((e): e is [string, unknown] => typeof e[0] === 'string'));
    // 先迁移旧 ghpaths.*（仅在无对应 roboatc.* 时回退），再写现行 roboatc.* 保证新键优先
    for (const [k, v] of map) {
      if (k.startsWith(LEGACY_KEY_PREFIX)) {
        const newKey = KEY_PREFIX + k.slice(LEGACY_KEY_PREFIX.length);
        if (!map.has(newKey)) {
          try {
            localStorage.setItem(newKey, typeof v === 'string' ? v : JSON.stringify(v));
          } catch { /* localStorage 满则弃缓存 */ }
        }
      }
    }
    for (const [k, v] of map) {
      if (k.startsWith(KEY_PREFIX)) {
        try {
          localStorage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v));
        } catch { /* localStorage 满则弃缓存,直读源仍可 */ }
      }
    }
  } catch {
    /* load 失败已在 loadStore 内告警 */
  }
}

/** 双路写入:localStorage（同步缓存）+ plugin-store（Tauri 壳内的持久真身） */
export function persistedSet(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch { /* 配额满:Tauri 壳内 plugin-store 仍是真身,可接受 */ }
  if (isTauriShell()) {
    void loadStore()
      .then((s) => s.set(key, value))
      .catch(() => { /* 已告警路径 */ });
  }
}
