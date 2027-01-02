/**
 * useMech —— 机构遥测聚合（报告 §8.2）：炮塔速度目标/实测 + 电压的实时缓冲
 * 与组件姿态（componentPoses,3D 渲染用）。数据经 useRobots 的 tap 注入。
 * 缓冲环形（60s @10Hz/通道）;5Hz 通知重渲。
 */
import { useCallback, useRef, useState } from 'react';
import type { MechChannel, MechComponentPose, RobotId } from '@roboatc/show-protocol';

export interface MechPoint {
  tMs: number;
  v: number;
}

const WINDOW_MS = 60_000;
const CAP = 700; // 每通道点数上限（60s × 10Hz + 余量）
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
  const bufRef = useRef(new Map<RobotId, Map<MechChannel, MechPoint[]>>());
  const compRef = useRef(new Map<RobotId, MechComponentPose[]>());
  const compMapRef = useRef(new Map<RobotId, MechComponentPose[]>());
  const [version, setVersion] = useState(0);
  const lastFlushRef = useRef(0);
  const dirtyRef = useRef(false);

  const flush = useCallback((): void => {
    if (!dirtyRef.current) return;
    const now = performance.now();
    if (now - lastFlushRef.current < 200) return;
    lastFlushRef.current = now;
    dirtyRef.current = false;
    setVersion((v) => v + 1);
  }, []);

  const push = useCallback((robot: RobotId, sample: { channel: MechChannel; value: number }): void => {
    if (!Number.isFinite(sample.value)) return;
    const now = performance.now();
    let byCh = bufRef.current.get(robot);
    if (!byCh) {
      byCh = new Map();
      bufRef.current.set(robot, byCh);
    }
    const arr = byCh.get(sample.channel) ?? [];
    const prevLen = arr.length;
    const prevVal = prevLen > 0 ? arr[prevLen - 1]!.v : undefined;
    arr.push({ tMs: now, v: sample.value });
    while (arr.length > CAP || (arr.length > 0 && arr[0]!.tMs < now - WINDOW_MS)) arr.shift();
    byCh.set(sample.channel, arr);
    // 仅在首两点（解锁图表渲染）或采样值实质变化时标脏，空闲常值不触发无意义 5Hz 重渲染
    if (prevLen < 2 || prevVal === undefined || Math.abs(sample.value - prevVal) > VALUE_EPS) {
      dirtyRef.current = true;
      flush();
    }
  }, [flush]);

  const setComponentPoses = useCallback((robot: RobotId, poses: MechComponentPose[]): void => {
    const prev = compRef.current.get(robot);
    if (areComponentPosesEqual(prev, poses)) return;
    compRef.current.set(robot, poses);
    compMapRef.current.set(robot, poses);
    dirtyRef.current = true;
    flush();
  }, [flush]);

  const series = useCallback((robot: RobotId, channel: MechChannel): MechPoint[] => {
    return bufRef.current.get(robot)?.get(channel) ?? [];
  }, []);

  const latest = useCallback((robot: RobotId): Partial<Record<MechChannel, number>> => {
    const byCh = bufRef.current.get(robot);
    if (!byCh) return {};
    const out: Partial<Record<MechChannel, number>> = {};
    for (const [ch, arr] of byCh) {
      const last = arr[arr.length - 1];
      if (last) out[ch] = last.v;
    }
    return out;
  }, []);

  const componentPoses = useCallback((robot: RobotId): MechComponentPose[] | null => {
    return compRef.current.get(robot) ?? null;
  }, []);

  const componentPosesMap = useCallback((): Map<RobotId, MechComponentPose[]> => {
    return compMapRef.current;
  }, []);

  return { series, latest, componentPoses, componentPosesMap, push, setComponentPoses, version };
}
