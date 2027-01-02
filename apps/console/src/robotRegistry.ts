/**
 * robotRegistry —— 活动机队与连接目标（§机器管理 2026-08-27 用户指令）。
 *  - 活动集：默认仅 1 台,用户在机器管理区手动增删,上限 simTopology.count（9）
 *  - 连接目标：每台独立选 模拟器(127.0.0.1) 或 真机(自填 IP,NT4 端口默认 5810)
 *  - 持久化 localStorage;「已连接」与否是会话态(useRobots enabled),初始一律离线
 */
import { simTopology, type RobotId } from '@roboatc/show-protocol';
import { persistedSet } from './appStorage';
import { isSimTeam } from './robotLabel';

export type RobotTarget = { kind: 'sim' } | { kind: 'real'; host: string; port: number };

const ACTIVE_KEY = 'roboatc.robots.active';
const TARGET_KEY = 'roboatc.robots.targets';
const DEFAULT_NT4_PORT = 5810;

export const MAX_ROBOTS = simTopology.count;

/** 校验是否为合法 FRC / 仿真整数队号（1–99999） */
export function isValidTeamNumber(team: unknown): team is RobotId {
  return typeof team === 'number' && Number.isInteger(team) && team >= 1 && team <= 99999;
}

/**
 * 依据标准 FRC `10.TE.AM.2` 规则推导真机默认 NT4 主机地址。
 * 支持 1–25599（含 4 位 `8810` → `10.88.10.2` 与 5 位 `11019` → `10.110.19.2`）；
 * 超出 IPv4 八位段上限（>25599）时回退标准 mDNS `roboRIO-<team>-FRC.local`。
 */
export function defaultRealRobotHost(team: RobotId): string {
  if (Number.isInteger(team) && team >= 1 && team <= 25599) {
    const hi = Math.floor(team / 100);
    const lo = team % 100;
    return `10.${hi}.${lo}.2`;
  }
  return `roboRIO-${Math.trunc(team)}-FRC.local`;
}

/** 按队号返回默认连接目标：9001–9009 默认仿真，真机队号默认 `10.TE.AM.2:5810` */
export function defaultTargetForTeam(team: RobotId): RobotTarget {
  if (isSimTeam(team)) return { kind: 'sim' };
  return { kind: 'real', host: defaultRealRobotHost(team), port: DEFAULT_NT4_PORT };
}

/** 解析某队号的有效连接目标（未配置时按号段回落默认目标） */
export function resolveRobotTarget(team: RobotId, t: RobotTarget | undefined): RobotTarget {
  return t ?? defaultTargetForTeam(team);
}

/** 活动机队（升序去重;坏数据 → 默认 [9001]） */
export function loadActive(): RobotId[] {
  try {
    const raw = localStorage.getItem(ACTIVE_KEY);
    if (!raw) return [simTopology.teams()[0]!];
    const v = JSON.parse(raw) as unknown;
    if (!Array.isArray(v) || v.length === 0) return [simTopology.teams()[0]!];
    // 2026-08-29:机队不再限 sim 号段(9001~9009)——任意合法队号(如真机 11019)照收,
    // 仅做整数/范围/去重/上限校验;sim 号段以外的机器由 targets 指定真机地址
    const valid = [...new Set<number>(
      (v as unknown[]).filter(isValidTeamNumber),
    )].sort((a, b) => a - b).slice(0, MAX_ROBOTS);
    return valid.length > 0 ? valid : [simTopology.teams()[0]!];
  } catch {
    return [simTopology.teams()[0]!];
  }
}

export function saveActive(list: RobotId[]): void {
  persistedSet(ACTIVE_KEY, JSON.stringify(list));
}

export function loadTargets(): Record<number, RobotTarget> {
  try {
    const raw = localStorage.getItem(TARGET_KEY);
    if (!raw) return {};
    const v = JSON.parse(raw) as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
    const out: Record<number, RobotTarget> = {};
    for (const [k, tv] of Object.entries(v as Record<string, unknown>)) {
      if (!/^\d+$/.test(k)) continue;
      const team = Number(k);
      if (!isValidTeamNumber(team)) continue;
      if (!tv || typeof tv !== 'object' || Array.isArray(tv)) continue;
      const entry = tv as { kind?: unknown; host?: unknown; port?: unknown };
      if (entry.kind === 'real') {
        const host = typeof entry.host === 'string' ? entry.host.trim() : '';
        const port =
          typeof entry.port === 'number' &&
          Number.isInteger(entry.port) &&
          entry.port >= 1 &&
          entry.port <= 65535
            ? entry.port
            : DEFAULT_NT4_PORT;
        if (host) {
          out[team] = { kind: 'real', host, port };
        } else {
          out[team] = defaultTargetForTeam(team);
        }
      } else if (entry.kind === 'sim') {
        out[team] = { kind: 'sim' };
      } else {
        out[team] = defaultTargetForTeam(team);
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function saveTargets(map: Record<number, RobotTarget>): void {
  persistedSet(TARGET_KEY, JSON.stringify(map));
}

/** 目标 → NT 连接地址（host:port） */
export function targetAddr(team: RobotId, t: RobotTarget | undefined): string {
  const resolved = resolveRobotTarget(team, t);
  if (resolved.kind === 'real') {
    const host = resolved.host.trim() || defaultRealRobotHost(team);
    return `${host}:${resolved.port}`;
  }
  return simTopology.wsUrl(team).replace('ws://', '');
}
