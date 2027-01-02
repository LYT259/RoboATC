/**
 * robotLabel —— 统一队号显示标签与导出文件标识（修复 4–5 位真机队号 `% 100` 截断撞号）。
 *
 * 口径：
 *  - 模拟号段（`9001–9009`，与 `simTopology.teams()` 一致）：`formatRobotLabel` 保持 `'01'..'09'`，
 *    100% 兼容既有全部 UI 展示与 40 套冒烟断言；
 *  - 真实 FRC 队号（如 `8810`、`11019`、`254`）：`formatRobotLabel` 返回完整队号字符串（绝不 `% 100` 截断）；
 *  - 导出文件名标识：`formatRobotExportId` 恒返回完整无歧义队号字符串（如 `'9001'` / `'8810'` / `'9010'`），
 *    杜绝跨校合演或 `8810` 与 `9010` 导出 `.traj`/`.path`/`.ghostauto` 时发生文件覆盖撞名。
 */
import { simTopology, type RobotId } from '@roboatc/show-protocol';

const SIM_TEAMS = new Set<number>(simTopology.teams());

/** 是否属于内置仿真机队号段（9001–9009） */
export function isSimTeam(team: number): boolean {
  return Number.isInteger(team) && SIM_TEAMS.has(team);
}

/**
 * 界面展示标签：
 *  - `9001–9009` → `'01'..'09'`（兼容全部既有冒烟）；
 *  - 其余合法队号（如 `8810` / `11019` / `254`）→ 完整队号字符串。
 */
export function formatRobotLabel(team: RobotId): string {
  if (!Number.isFinite(team)) return String(team);
  if (isSimTeam(team)) {
    return String(team % 100).padStart(2, '0');
  }
  return Number.isInteger(team) ? String(team) : String(Math.trunc(team));
}

/**
 * 导出文件名安全标识（全局唯一，零撞名）：
 * 始终使用完整规范队号字符串（如 `'8810'`、`'9010'`、`'9001'`、`'11019'`）。
 */
export function formatRobotExportId(team: RobotId): string {
  if (Number.isInteger(team) && team >= 1 && team <= 99999) {
    return String(team);
  }
  const cleaned = String(team).replace(/[^A-Za-z0-9_-]/g, '');
  return cleaned || '0';
}
