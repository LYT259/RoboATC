/**
 * exportSave —— 导出落盘/打开的壳适配（ADR-0006 §8.5 路径 2「在 AS 中打开」）。
 * 浏览器：blob + a.click（原路径,下载目录）。
 * Tauri 壳：系统保存面板选位置写文件（dialog+fs）;saveBytesWithPath 返回真实系统保存路径，
 * 供 WPILOG 一键送进 AdvantageScope（openWithSystem）。
 */
import { isTauriShell } from './useBackends';

/**
 * 保存二进制字节并返回保存路径：
 *  - Tauri 壳内：返回用户选定的真实绝对文件路径（取消保存返回 `null`）；
 *  - 浏览器环境：触发下载并返回 `defaultName`。
 */
export async function saveBytesWithPath(
  bytes: Uint8Array,
  defaultName: string,
  mime: string,
): Promise<string | null> {
  if (!isTauriShell()) {
    const url = URL.createObjectURL(new Blob([bytes.slice().buffer as ArrayBuffer], { type: mime }));
    const a = document.createElement('a');
    a.href = url;
    a.download = defaultName;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    return defaultName;
  }
  const dialog = await import('@tauri-apps/plugin-dialog');
  const fs = await import('@tauri-apps/plugin-fs');
  const path = await dialog.save({ defaultPath: defaultName });
  if (!path) return null;
  await fs.writeFile(path, bytes);
  return path;
}

export async function saveBytes(bytes: Uint8Array, defaultName: string, mime: string): Promise<boolean> {
  return (await saveBytesWithPath(bytes, defaultName, mime)) !== null;
}

export async function saveTextWithPath(
  text: string,
  defaultName: string,
  mime: string,
): Promise<string | null> {
  return saveBytesWithPath(new TextEncoder().encode(text), defaultName, mime);
}

export async function saveText(text: string, defaultName: string, mime: string): Promise<boolean> {
  return saveBytes(new TextEncoder().encode(text), defaultName, mime);
}

/** 用系统默认关联应用打开文件（Tauri 壳;WPILOG 装了 AdvantageScope 即直接打开——§8.5 路径 2）。浏览器返回 false。 */
export async function openWithSystem(path: string): Promise<boolean> {
  if (!isTauriShell()) return false;
  const shell = await import('@tauri-apps/plugin-shell');
  await shell.open(path);
  return true;
}
