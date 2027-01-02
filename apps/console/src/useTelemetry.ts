/**
 * useTelemetry —— 轻量遥测环缓冲（始终开启,不受录制开关影响）。
 *  - 间距：每 pose 拍清理离线机后计算全部在线机对的最小中心距（15 对,20Hz）,保留 60s
 *  - 电池：按队号独立 1Hz 节流采样（Map 按机节流，绝不丢弃第 2–6 台电量）,保留 10 分钟
 *  - 时钟漂移：按独立 1s 锚点窗采样 show time 与 wall time 偏差率（不被 20Hz onPose 覆写锚点）
 * 图表消费这些缓冲;录制（useRecorder）是独立的落盘通道。
 */
import { useRef } from 'react';
import type { PoseSample, RobotId } from '@roboatc/show-protocol';
import { minSeparationFromPositions } from '@roboatc/field-model';

export interface TelemetryPoint {
  tMs: number;
  v: number;
}

const SPACING_WINDOW_MS = 60_000;
const BATTERY_WINDOW_MS = 600_000;
const BATTERY_SAMPLE_MS = 1_000;
const POSE_STALE_MS = 2_000;
const DRIFT_MIN_WINDOW_MS = 900;
const DRIFT_MAX_WINDOW_MS = 5_000;
const DRIFT_REWIND_RESET_US = 500_000;
const DRIFT_MAX_POINTS = 60;

export interface TelemetryState {
  /** 最小机间距序列（米;按 pose 拍） */
  spacing: TelemetryPoint[];
  /** 每机电池序列（伏;按机 1Hz） */
  battery: Map<RobotId, TelemetryPoint[]>;
  /** 演出时钟漂移率序列（ppm;约每秒采样——show time 与 wall time 的偏差率） */
  clockDrift: TelemetryPoint[];
  onPose: (robot: RobotId, pose: PoseSample) => void;
  onBattery: (robot: RobotId, volts: number) => void;
  onShowClock: (tShowUs: number) => void;
  /** 显式清理已离线或移出机队的机器人最新位姿缓存 */
  pruneOfflineRobots: (onlineTeams?: ReadonlySet<RobotId> | readonly RobotId[], maxAgeMs?: number) => void;
}

/**
 * 纯 TS 遥测环缓冲核心（支持注入确定性时钟以便单测验证多机电量、20Hz 漂移与离线位姿清理）。
 */
export function createTelemetryStore(nowMs: () => number = () => performance.now()): TelemetryState {
  const spacing: TelemetryPoint[] = [];
  const clockDrift: TelemetryPoint[] = [];
  const battery = new Map<RobotId, TelemetryPoint[]>();
  const latestPoses = new Map<RobotId, { pose: PoseSample; seenAtMs: number }>();
  const lastBatterySampleByRobot = new Map<RobotId, number>();
  let driftAnchor: { wallMs: number; tShowUs: number } | null = null;

  const pruneStalePoses = (now: number, maxAgeMs = POSE_STALE_MS): void => {
    for (const [id, rec] of latestPoses) {
      if (now - rec.seenAtMs > maxAgeMs) {
        latestPoses.delete(id);
      }
    }
  };

  const pruneOfflineRobots = (
    onlineTeams?: ReadonlySet<RobotId> | readonly RobotId[],
    maxAgeMs = POSE_STALE_MS,
  ): void => {
    const now = nowMs();
    pruneStalePoses(now, maxAgeMs);
    if (onlineTeams) {
      const keep = onlineTeams instanceof Set ? onlineTeams : new Set<RobotId>(onlineTeams);
      for (const id of [...latestPoses.keys()]) {
        if (!keep.has(id)) latestPoses.delete(id);
      }
    }
  };

  const onPose = (robot: RobotId, pose: PoseSample): void => {
    if (!Number.isFinite(pose.xM) || !Number.isFinite(pose.yM)) return;
    const tMs = nowMs();
    latestPoses.set(robot, { pose, seenAtMs: tMs });
    pruneStalePoses(tMs, POSE_STALE_MS);
    if (latestPoses.size < 2) return;
    const positions = new Map<number, { x: number; y: number }>();
    for (const [id, rec] of latestPoses) positions.set(id, { x: rec.pose.xM, y: rec.pose.yM });
    const min = minSeparationFromPositions(positions);
    spacing.push({ tMs, v: min });
    const cutoff = tMs - SPACING_WINDOW_MS;
    let drop = 0;
    while (drop < spacing.length && spacing[drop]!.tMs < cutoff) drop++;
    if (drop > 0) spacing.splice(0, drop);
  };

  const onBattery = (robot: RobotId, volts: number): void => {
    if (!Number.isFinite(volts)) return;
    const now = nowMs();
    const last = lastBatterySampleByRobot.get(robot);
    if (last !== undefined && now - last < BATTERY_SAMPLE_MS) return;
    lastBatterySampleByRobot.set(robot, now);
    const arr = battery.get(robot) ?? [];
    arr.push({ tMs: now, v: volts });
    const cutoff = now - BATTERY_WINDOW_MS;
    let drop = 0;
    while (drop < arr.length && arr[drop]!.tMs < cutoff) drop++;
    if (drop > 0) arr.splice(0, drop);
    battery.set(robot, arr);
  };

  const onShowClock = (tShowUs: number): void => {
    if (!Number.isFinite(tShowUs)) return;
    const now = nowMs();
    if (!driftAnchor) {
      driftAnchor = { wallMs: now, tShowUs };
      return;
    }
    const wallDtMs = now - driftAnchor.wallMs;
    // 墙钟回拨或新演出显著倒带（>0.5s）：重置锚点而不产生伪漂移
    if (wallDtMs < 0 || tShowUs < driftAnchor.tShowUs - DRIFT_REWIND_RESET_US) {
      driftAnchor = { wallMs: now, tShowUs };
      return;
    }
    // 窗口未满 900ms：严禁覆写 driftAnchor，避免 20Hz onPose 反复刷掉锚点导致 clockDrift 恒空
    if (wallDtMs < DRIFT_MIN_WINDOW_MS) {
      return;
    }
    // 长时间停顿/后台挂起：锚点过期，重新立锚
    if (wallDtMs > DRIFT_MAX_WINDOW_MS) {
      driftAnchor = { wallMs: now, tShowUs };
      return;
    }
    const showDtMs = (tShowUs - driftAnchor.tShowUs) / 1000;
    if (showDtMs > 0) {
      // 漂移率 ppm = (showΔ - wallΔ) / wallΔ × 1e6（正值 = 演出钟偏快）
      const ppm = ((showDtMs - wallDtMs) / wallDtMs) * 1e6;
      clockDrift.push({ tMs: now, v: ppm });
      if (clockDrift.length > DRIFT_MAX_POINTS) clockDrift.shift();
    }
    driftAnchor = { wallMs: now, tShowUs };
  };

  return {
    spacing,
    battery,
    clockDrift,
    onPose,
    onBattery,
    onShowClock,
    pruneOfflineRobots,
  };
}

export function useTelemetry(): TelemetryState {
  const storeRef = useRef<TelemetryState | null>(null);
  if (!storeRef.current) {
    storeRef.current = createTelemetryStore();
  }
  return storeRef.current;
}
