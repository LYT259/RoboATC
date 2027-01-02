/**
 * useMech —— 机构遥测聚合（报告 §8.2）：炮塔速度目标/实测 + 电压的实时缓冲
 * 与组件姿态（componentPoses,3D 渲染用）。数据经 useRobots 的 tap 注入。
 * 缓冲环形（60s @10Hz/通道）;5Hz 节流通知重渲（含尾随定时器保证末帧必达，稳态零空转）。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { MechChannel, MechComponentPose, RobotId } from '@roboatc/show-protocol';

export interface MechPoint {
  tMs: number;
  v: number;
}

const WINDOW_MS = 60_000;
const CAP = 700; // 每通道点数上限（60s × 10Hz + 余量）
const THROTTLE_MS = 200;
const POSE_EPS = 1e-6;
const VALUE_EPS = 1e-6;

/** 比较两组机构组件姿态是否数值等价（无变化时跳过 5Hz 无意义 setVersion 重渲染） */
export function areComponentPosesEqual(
  a: readonly MechComponentPose[] | undefined,
  b: readonly MechComponentPose[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const pa = a[i]!;
    const pb = b[i]!;
    if (
      pa.name !== pb.name ||
      Math.abs(pa.xM - pb.xM) > POSE_EPS ||
      Math.abs(pa.yM - pb.yM) > POSE_EPS ||
      Math.abs(pa.zM - pb.zM) > POSE_EPS ||
      Math.abs(pa.qx - pb.qx) > POSE_EPS ||
      Math.abs(pa.qy - pb.qy) > POSE_EPS ||
      Math.abs(pa.qz - pb.qz) > POSE_EPS ||
      Math.abs(pa.qw - pb.qw) > POSE_EPS
    ) {
      return false;
    }
  }
  return true;
}

export interface MechStore {
  series: (robot: RobotId, channel: MechChannel) => MechPoint[];
  latest: (robot: RobotId) => Partial<Record<MechChannel, number>>;
  componentPoses: (robot: RobotId) => MechComponentPose[] | null;
  componentPosesMap: () => Map<RobotId, MechComponentPose[]>;
  push: (robot: RobotId, sample: { channel: MechChannel; value: number }) => void;
  setComponentPoses: (robot: RobotId, poses: MechComponentPose[]) => void;
  activate: () => void;
  dispose: () => void;
}

export interface CreateMechStoreOptions {
  nowMs?: () => number;
  throttleMs?: number;
  onFlush?: () => void;
}

/**
 * 纯 TS 机构遥测存储（带前缘+尾随双保险 5Hz 节流）：
 *  - 200ms 窗内发生数值或姿态跃变后即使后续立即进入稳态，尾随定时器仍会在窗尾补刷一次，绝不饿死末帧；
 *  - 末帧落盘且输入保持稳态后不再预约定时器，零空转重渲染；
 *  - `dispose()` 清理全部尾随定时器，防卸载泄漏。
 */
export function createMechStore(opts: CreateMechStoreOptions = {}): MechStore {
  const nowMs = opts.nowMs ?? (() => performance.now());
  const throttleMs = opts.throttleMs ?? THROTTLE_MS;
  const onFlush = opts.onFlush;

  const buf = new Map<RobotId, Map<MechChannel, MechPoint[]>>();
  const comp = new Map<RobotId, MechComponentPose[]>();
  const compMap = new Map<RobotId, MechComponentPose[]>();

  let lastFlushMs = -throttleMs;
  let dirty = false;
  let trailingTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const runFlush = (): void => {
    if (disposed || !dirty) return;
    lastFlushMs = nowMs();
    dirty = false;
    onFlush?.();
  };

  const scheduleFlush = (): void => {
    if (disposed || !dirty) return;
    const elapsed = nowMs() - lastFlushMs;
    if (elapsed >= throttleMs) {
      if (trailingTimer !== null) {
        clearTimeout(trailingTimer);
        trailingTimer = null;
      }
      runFlush();
      return;
    }
    if (trailingTimer === null) {
      const waitMs = Math.max(0, throttleMs - elapsed);
      trailingTimer = setTimeout(() => {
        trailingTimer = null;
        runFlush();
      }, waitMs);
    }
  };

  const push = (robot: RobotId, sample: { channel: MechChannel; value: number }): void => {
    if (disposed || !Number.isFinite(sample.value)) return;
    const now = nowMs();
    let byCh = buf.get(robot);
    if (!byCh) {
      byCh = new Map();
      buf.set(robot, byCh);
    }
    const arr = byCh.get(sample.channel) ?? [];
    const prevLen = arr.length;
    const prevVal = prevLen > 0 ? arr[prevLen - 1]!.v : undefined;
    arr.push({ tMs: now, v: sample.value });
    while (arr.length > CAP || (arr.length > 0 && arr[0]!.tMs < now - WINDOW_MS)) arr.shift();
    byCh.set(sample.channel, arr);
    // 仅在首两点（解锁图表渲染）或采样值实质变化时标脏；窗内跃变由尾随定时器保证末帧必达
    if (prevLen < 2 || prevVal === undefined || Math.abs(sample.value - prevVal) > VALUE_EPS) {
      dirty = true;
      scheduleFlush();
    }
  };

  const setComponentPoses = (robot: RobotId, poses: MechComponentPose[]): void => {
    if (disposed) return;
    const prev = comp.get(robot);
    if (areComponentPosesEqual(prev, poses)) return;
    comp.set(robot, poses);
    compMap.set(robot, poses);
    dirty = true;
    scheduleFlush();
  };

  const series = (robot: RobotId, channel: MechChannel): MechPoint[] => {
    return buf.get(robot)?.get(channel) ?? [];
  };

  const latest = (robot: RobotId): Partial<Record<MechChannel, number>> => {
    const byCh = buf.get(robot);
    if (!byCh) return {};
    const out: Partial<Record<MechChannel, number>> = {};
    for (const [ch, arr] of byCh) {
      const last = arr[arr.length - 1];
      if (last) out[ch] = last.v;
    }
    return out;
  };

  const componentPoses = (robot: RobotId): MechComponentPose[] | null => {
    return comp.get(robot) ?? null;
  };

  const componentPosesMap = (): Map<RobotId, MechComponentPose[]> => compMap;

  const activate = (): void => {
    disposed = false;
  };

  const dispose = (): void => {
    disposed = true;
    dirty = false;
    if (trailingTimer !== null) {
      clearTimeout(trailingTimer);
      trailingTimer = null;
    }
  };

  return { series, latest, componentPoses, componentPosesMap, push, setComponentPoses, activate, dispose };
}

export interface MechApi {
  /** 某机器人某通道的窗口内样本 */
  series: (robot: RobotId, channel: MechChannel) => MechPoint[];
  /** 各通道最新值（图例用） */
  latest: (robot: RobotId) => Partial<Record<MechChannel, number>>;
  /** 组件姿态（3D 用;null = 无数据） */
  componentPoses: (robot: RobotId) => MechComponentPose[] | null;
  /** 全机组件姿态快照（3D 视图 prop 用;数据变化时引用更新） */
  componentPosesMap: () => Map<RobotId, MechComponentPose[]>;
  push: (robot: RobotId, sample: { channel: MechChannel; value: number }) => void;
  setComponentPoses: (robot: RobotId, poses: MechComponentPose[]) => void;
  /** 重渲通知计数（图表消费） */
  version: number;
}

export function useMech(): MechApi {
  const [version, setVersion] = useState(0);
  const bumpRef = useRef(() => setVersion((v) => v + 1));
  const storeRef = useRef<MechStore | null>(null);
  if (!storeRef.current) {
    storeRef.current = createMechStore({
      onFlush: () => bumpRef.current(),
    });
  }

  useEffect(() => {
    storeRef.current?.activate();
    return () => {
      storeRef.current?.dispose();
    };
  }, []);

  const push = useCallback((robot: RobotId, sample: { channel: MechChannel; value: number }): void => {
    storeRef.current?.push(robot, sample);
  }, []);

  const setComponentPoses = useCallback((robot: RobotId, poses: MechComponentPose[]): void => {
    storeRef.current?.setComponentPoses(robot, poses);
  }, []);

  const series = useCallback((robot: RobotId, channel: MechChannel): MechPoint[] => {
    return storeRef.current?.series(robot, channel) ?? [];
  }, []);

  const latest = useCallback((robot: RobotId): Partial<Record<MechChannel, number>> => {
    return storeRef.current?.latest(robot) ?? {};
  }, []);

  const componentPoses = useCallback((robot: RobotId): MechComponentPose[] | null => {
    return storeRef.current?.componentPoses(robot) ?? null;
  }, []);

  const componentPosesMap = useCallback((): Map<RobotId, MechComponentPose[]> => {
    return storeRef.current!.componentPosesMap();
  }, []);

  return { series, latest, componentPoses, componentPosesMap, push, setComponentPoses, version };
}
