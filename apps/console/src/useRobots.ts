/**
 * useRobots —— console 的机器人连接层：经 nt-link 连接**活动机队**（§机器管理 2026-08-27）。
 *  - 连接是显式动作:enabled 集合内的机才建 NT 连接,其余保持离线（初始 0 在线）
 *  - 每台独立目标:模拟器(127.0.0.1)或真机(自填 host,NT4 端口默认 5810)
 *  - 维护位姿/健康/轨迹状态,定时器节流刷新到 React（20Hz 位姿流不逐帧 setState）
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { createNtLink, type NtLink, type RobotConnection } from '@roboatc/nt-link';
import {
  type PoseSample,
  type RobotDispatchCommand,
  type RobotDispatchReport,
  type RobotHardware,
  type RobotHealth,
  type RobotId,
  type ShowClockSample,
  type StageZoneConfig,
} from '@roboatc/show-protocol';
import { defaultTargetForTeam, saveTargets, targetAddr, type RobotTarget } from './robotRegistry';

/** 数据流引出（录制等），实现须为稳定引用（存 ref 内部轮换，不进 effect 依赖） */
export interface RobotsTap {
  onPose?: (robot: RobotId, pose: PoseSample) => void;
  onHealth?: (robot: RobotId, health: RobotHealth) => void;
  onMech?: (robot: RobotId, sample: { channel: import('@roboatc/show-protocol').MechChannel; value: number }) => void;
  onComponentPoses?: (robot: RobotId, poses: import('@roboatc/show-protocol').MechComponentPose[]) => void;
  onHardware?: (robot: RobotId, hw: RobotHardware) => void;
  onDispatchReport?: (robot: RobotId, report: RobotDispatchReport) => void;
}

export interface RobotState {
  robot: RobotId;
  connected: boolean;
  /** 最近 1s 内有位姿（比 connected 更强的"活着"判据） */
  live: boolean;
  pose: PoseSample | null;
  health: RobotHealth | null;
  trail: Array<{ x: number; y: number }>;
  /** NT 往返延迟毫秒（-1 = 未知;§10.6-5） */
  rttMs: number;
  /** 硬件画像（§10.15;null = 未上报） */
  hardware: RobotHardware | null;
  /** 会话内是否已发起连接（enabled） */
  linked: boolean;
}

/** UI 会用到的演出命令子集（完整语义见 show-protocol 的 ShowCommand） */
export type UiCommand =
  | { kind: 'stop' }
  | { kind: 'resume' }
  | { kind: 'arm'; showId: string; segmentId: number; path?: unknown }
  | { kind: 'start'; showId: string; tStartShowUs: number };

const TRAIL_LIMIT = 240; // 20Hz × 12s

interface Entry {
  conn: RobotConnection | null;
  addr: string | null;
  connected: boolean;
  lastPoseMs: number;
  pose: PoseSample | null;
  health: RobotHealth | null;
  trail: Array<{ x: number; y: number }>;
  trailVersion: number;
  rttMs: number;
  hardware: RobotHardware | null;
}

function blankEntry(): Entry {
  return {
    conn: null,
    addr: null,
    connected: false,
    lastPoseMs: 0,
    pose: null,
    health: null,
    trail: [],
    trailVersion: 0,
    rttMs: -1,
    hardware: null,
  };
}

/**
 * 构造「连接全部」目标表：保留每台机器既有的真机/仿真目标，绝不将已配置的真机 IP 强覆为 `sim`；
 * 缺省条目按号段填充默认目标（9001–9009 → `sim`，真实队号 → `10.TE.AM.2:5810`）。
 */
export function buildConnectAllTargets(
  teams: readonly RobotId[],
  currentTargets: Readonly<Record<number, RobotTarget>>,
): { targets: Record<number, RobotTarget>; enabled: RobotId[] } {
  const next: Record<number, RobotTarget> = { ...currentTargets };
  const enabled: RobotId[] = [];
  for (const team of teams) {
    const existing = next[team];
    if (!existing) {
      next[team] = defaultTargetForTeam(team);
    } else if (existing.kind === 'real' && !existing.host.trim()) {
      next[team] = defaultTargetForTeam(team);
    }
    enabled.push(team);
  }
  return { targets: next, enabled };
}

/** 显式将当前机队全部切回模拟器目标（供独立「全部切模拟」操作调用） */
export function buildSwitchAllToSimTargets(
  teams: readonly RobotId[],
  currentTargets: Readonly<Record<number, RobotTarget>>,
): Record<number, RobotTarget> {
  const next: Record<number, RobotTarget> = { ...currentTargets };
  for (const team of teams) {
    next[team] = { kind: 'sim' };
  }
  return next;
}

/** 比较两次机器人状态快照是否存在实质变化（空闲无连接且无变化时返回 true，跳过无意义重渲染） */
export function areRobotStatesEqual(
  prev: readonly RobotState[],
  next: readonly RobotState[],
  prevTrailVersions?: ReadonlyMap<RobotId, number>,
  nextTrailVersions?: ReadonlyMap<RobotId, number>,
): boolean {
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i++) {
    const a = prev[i]!;
    const b = next[i]!;
    if (
      a.robot !== b.robot ||
      a.connected !== b.connected ||
      a.live !== b.live ||
      a.pose !== b.pose ||
      a.health !== b.health ||
      a.rttMs !== b.rttMs ||
      a.hardware !== b.hardware ||
      a.linked !== b.linked
    ) {
      return false;
    }
    if (prevTrailVersions && nextTrailVersions) {
      if ((prevTrailVersions.get(a.robot) ?? 0) !== (nextTrailVersions.get(b.robot) ?? 0)) {
        return false;
      }
    } else if (a.trail !== b.trail || a.trail.length !== b.trail.length) {
      return false;
    }
  }
  return true;
}

export function useRobots(
  opts: {
    /** 活动机队（升序） */
    teams: RobotId[];
    /** 每台连接目标;缺省 = 按号段默认（9001–9009 为模拟器，真机队号为 10.TE.AM.2:5810） */
    targets: Record<number, RobotTarget>;
    /** 已发起连接的机（会话态;不在此列的保持离线） */
    enabled: RobotId[];
    tap?: RobotsTap;
    /** 可选回调：调用 `connectAll()` / `switchAllToSim()` 时同步更新外部 targets / enabled 状态 */
    onTargetsChange?: (next: Record<number, RobotTarget>) => void;
    onEnabledChange?: (next: RobotId[]) => void;
  },
): {
  robots: RobotState[];
  sendCommand: (robot: RobotId, cmd: UiCommand) => void;
  sendDispatchCommand: (robot: RobotId, cmd: RobotDispatchCommand) => void;
  publishClock: (sample: ShowClockSample) => void;
  publishLadder: (scale: number) => void;
  publishStageZones: (zones: StageZoneConfig) => void;
  /** 连接全部活动机器（保留各自真机目标不覆盖为 sim，默认 9001–9009 保持 sim） */
  connectAll: () => { targets: Record<number, RobotTarget>; enabled: RobotId[] };
  /** 显式将全部活动机器切换为模拟器目标并落盘 */
  switchAllToSim: () => Record<number, RobotTarget>;
} {
  const { teams, targets, enabled } = opts;
  // publishClock / sendCommand 每次 render 都是稳定引用（只读 refs），可安全传入其它 hook
  const tapRef = useRef<RobotsTap | undefined>(opts.tap);
  tapRef.current = opts.tap;
  const teamsRef = useRef(teams);
  teamsRef.current = teams;
  const targetsRef = useRef(targets);
  targetsRef.current = targets;
  const onTargetsChangeRef = useRef(opts.onTargetsChange);
  onTargetsChangeRef.current = opts.onTargetsChange;
  const onEnabledChangeRef = useRef(opts.onEnabledChange);
  onEnabledChangeRef.current = opts.onEnabledChange;

  const linkRef = useRef<NtLink | null>(null);
  const entriesRef = useRef(new Map<RobotId, Entry>());
  const lastFlushedRef = useRef<{
    states: RobotState[];
    trailVersions: Map<RobotId, number>;
  } | null>(null);

  const [robots, setRobots] = useState<RobotState[]>(() => {
    const initial = [...teams].sort((a, b) => a - b).map((robot) => ({
      robot,
      connected: false,
      live: false,
      pose: null,
      health: null,
      trail: [],
      rttMs: -1,
      hardware: null,
      linked: enabled.includes(robot),
    }));
    lastFlushedRef.current = {
      states: initial,
      trailVersions: new Map(initial.map((s) => [s.robot, 0])),
    };
    return initial;
  });

  // link 生命周期:仅挂载建/卸载销毁(不随 teams/enabled 变化重启全量连接)
  useEffect(() => {
    const link = createNtLink();
    linkRef.current = link;
    return () => {
      link.closeAll();
      linkRef.current = null;
      for (const entry of entriesRef.current.values()) {
        entry.conn = null;
        entry.addr = null;
      }
    };
  }, []);

  // 连接编排:进入 enabled 且地址就绪 → 建连;退出 enabled / 移出机队 → 断开。
  // 逐台对账——已连且地址未变的连接保持不动(增删一台不扰动其余)
  useEffect(() => {
    const link = linkRef.current;
    if (!link) return;

    const wanted = new Set(teams);
    const enabledSet = new Set(enabled);

    // 移出机队的:断开并清状态
    for (const [team, entry] of entriesRef.current) {
      if (!wanted.has(team)) {
        entry.conn?.close();
        entriesRef.current.delete(team);
      }
    }

    for (const team of teams) {
      let entry = entriesRef.current.get(team);
      if (!entry) {
        entry = blankEntry();
        entriesRef.current.set(team, entry);
      }
      const addr = targetAddr(team, targets[team]);
      const shouldConn = enabledSet.has(team);
      if (!shouldConn) {
        if (entry.conn) {
          entry.conn.close();
          entry.conn = null;
          entry.addr = null;
          entry.connected = false;
          entry.lastPoseMs = 0;
        }
        continue;
      }
      // 已连且地址未变 → 保持
      if (entry.conn && entry.addr === addr) continue;
      // 首连或目标切换:重建
      entry.conn?.close();
      entry.addr = addr;
      // openRobot 同步返回连接对象:回调立即挂载,不因首连超时而丢失
      // （先开 UI 后开 sim 的场景,画布在 sim 起来后自动点亮）
      const conn = link.openRobot(team, addr);
      entry.conn = conn;
      entry.connected = false;
      conn.onStatus((s) => {
        entry.connected = s === 'connected';
      });
      conn.onPose((p) => {
        entry.pose = p;
        entry.lastPoseMs = performance.now();
        entry.trail.push({ x: p.xM, y: p.yM });
        if (entry.trail.length > TRAIL_LIMIT) entry.trail.shift();
        entry.trailVersion += 1;
        tapRef.current?.onPose?.(team, p);
      });
      conn.onHealth((h) => {
        entry.health = h;
        tapRef.current?.onHealth?.(team, h);
      });
      conn.onMech((s) => {
        tapRef.current?.onMech?.(team, s);
      });
      conn.onComponentPoses((poses) => {
        tapRef.current?.onComponentPoses?.(team, poses);
      });
      conn.onHardware((hw) => {
        const e2 = entriesRef.current.get(team);
        if (e2) e2.hardware = hw;
        tapRef.current?.onHardware?.(team, hw);
      });
      conn.onDispatchReport((report) => {
        tapRef.current?.onDispatchReport?.(team, report);
      });
      void conn.connect().catch(() => {
        // 首连等待超时:内部自动重连,状态回调稍后点亮
      });
    }
    // targets 以地址串为依赖:引用变化但地址不变时不重连
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [teams.join(','), enabled.join(','), JSON.stringify(teams.map((t) => targetAddr(t, targets[t])))]);

  useEffect(() => {
    const sortedTeams = [...teams].sort((a, b) => a - b);
    const enabledSet = new Set(enabled);

    const flush = () => {
      const now = performance.now();
      const nextTrailVersions = new Map<RobotId, number>();
      const nextList: RobotState[] = sortedTeams.map((team) => {
        const e = entriesRef.current.get(team);
        const trailVer = e?.trailVersion ?? 0;
        nextTrailVersions.set(team, trailVer);
        return {
          robot: team,
          connected: e?.conn?.connected === true,
          live: e !== undefined && e.lastPoseMs > 0 && now - e.lastPoseMs < 1000,
          pose: e?.pose ?? null,
          health: e?.health ?? null,
          trail: e?.trail ?? [],
          rttMs: e?.conn?.rttMs ?? -1,
          hardware: e?.hardware ?? null,
          linked: enabledSet.has(team),
        };
      });
      const prev = lastFlushedRef.current;
      if (prev && areRobotStatesEqual(prev.states, nextList, prev.trailVersions, nextTrailVersions)) {
        return;
      }
      lastFlushedRef.current = { states: nextList, trailVersions: nextTrailVersions };
      setRobots(nextList);
    };

    // teams / enabled 变更立即同步一次，空闲无连接且无变化时定时器内零 setState 抖动
    flush();
    const timer = setInterval(flush, 100);
    return () => clearInterval(timer);
  }, [teams, enabled]);

  /** 下发单机演出指令（稳定 ref 引用，避免级联失效 useShow / usePerimeterVerification） */
  const sendCommandRef = useRef<(robot: RobotId, cmd: UiCommand) => void>(
    (robot: RobotId, cmd: UiCommand) => {
      const entry = entriesRef.current.get(robot);
      entry?.conn?.sendCommand(cmd);
    },
  );

  /** 下发单机 §10.26 调度指令（引用稳定，只读 refs） */
  const sendDispatchCommandRef = useRef<(robot: RobotId, cmd: RobotDispatchCommand) => void>(
    (robot: RobotId, cmd: RobotDispatchCommand) => {
      const entry = entriesRef.current.get(robot);
      entry?.conn?.sendDispatchCommand(cmd);
    },
  );

  /** 向已连接机器人广播演出时钟样本（拓扑 B:逐机发布到各自 NT4 服务端）。
   *  引用稳定（useCallback 语义,只读 refs）——时钟发布器的 effect 依赖它。 */
  const publishClockRef = useRef<(sample: ShowClockSample) => void>((sample: ShowClockSample) => {
    for (const entry of entriesRef.current.values()) {
      entry.conn?.publishClock(sample);
    }
  });
  /** 广播安全阶梯限幅系数（§10.21;与时钟同拓扑,引用稳定） */
  const publishLadderRef = useRef<(scale: number) => void>((scale: number) => {
    for (const entry of entriesRef.current.values()) {
      entry.conn?.publishLadder(scale);
    }
  });
  /** 广播舞台四区多边形与限速规则（§10.26;与时钟同拓扑,引用稳定） */
  const publishStageZonesRef = useRef<(zones: StageZoneConfig) => void>((zones: StageZoneConfig) => {
    for (const entry of entriesRef.current.values()) {
      entry.conn?.publishStageZones(zones);
    }
  });

  const connectAll = useCallback(() => {
    const built = buildConnectAllTargets(teamsRef.current, targetsRef.current);
    saveTargets(built.targets);
    onTargetsChangeRef.current?.(built.targets);
    onEnabledChangeRef.current?.(built.enabled);
    return built;
  }, []);

  const switchAllToSim = useCallback(() => {
    const next = buildSwitchAllToSimTargets(teamsRef.current, targetsRef.current);
    saveTargets(next);
    onTargetsChangeRef.current?.(next);
    return next;
  }, []);

  return {
    robots,
    sendCommand: sendCommandRef.current,
    sendDispatchCommand: sendDispatchCommandRef.current,
    publishClock: publishClockRef.current,
    publishLadder: publishLadderRef.current,
    publishStageZones: publishStageZonesRef.current,
    connectAll,
    switchAllToSim,
  };
}
