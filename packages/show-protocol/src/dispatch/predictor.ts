/**
 * §10.26 运行时轨迹冲突预测器：
 *
 * 依据各车当前（或 YOLO 视觉改线 / 换任务后）的有效轨迹与当前进度，
 * 在前瞻时间窗内做精确 OBB-SAT 碰撞采样，提前计算冲突位置、入口/出口点、剩余弧长与 ETA。
 *
 * 关键口径（§10.26 舞台多机调度）：
 *  - 两条路线即使在空间交叉，只要两车按计划错时通过（时间差 > timeBufferMs），不报冲突；
 *  - 任一车因视觉改线或临时停滞导致两车预计在 timeBufferMs 窗口内同时进入冲突包络，提前预警。
 */
import type { RobotId } from '../index.ts';
import {
  inflatedCircumradiusM,
  posesConflictOBB,
  sampleTrajectoryAt,
  trajectoryArcLengthM,
  type SampledPose,
} from './geometry.ts';
import {
  DEFAULT_DISPATCH_CONFIG,
  DEFAULT_DISPATCH_FOOTPRINT,
  type DispatchConfig,
  type DispatchTrajectory,
  type DispatchTrajectorySource,
  type PredictedConflict,
} from './types.ts';

/** 冲突预测所需的单车最小输入 */
export interface PredictableRobotState {
  robot: RobotId;
  pathTimeUs: number;
  trajectory: DispatchTrajectory;
}

/** 规范冲突对 ID（始终按队号升序，确保 A-B 与 B-A 同 ID） */
export function canonicalConflictId(a: RobotId, b: RobotId): string {
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  return `conflict:${lo}-${hi}`;
}

function chooseTriggerSource(
  a: DispatchTrajectorySource,
  b: DispatchTrajectorySource,
): DispatchTrajectorySource {
  if (a === 'visual_reroute' || b === 'visual_reroute') return 'visual_reroute';
  if (a === 'task_switch' || b === 'task_switch') return 'task_switch';
  return 'planned';
}

/**
 * 预测两车在前瞻窗口内是否存在时空冲突。
 *
 * @param extraMarginM 额外膨胀余量（米）：用于冲突解除复核的迟滞边界（默认 0）
 * @param extraTimeBufferMs 额外时间迟滞缓冲（毫秒）：用于解除复核防边界抖动（默认 0）
 */
export function predictPairConflict(
  first: PredictableRobotState,
  second: PredictableRobotState,
  nowUs: number,
  config: DispatchConfig = DEFAULT_DISPATCH_CONFIG,
  extraMarginM = 0,
  extraTimeBufferMs = 0,
): PredictedConflict | null {
  if (first.robot === second.robot) return null;
  if (first.trajectory.points.length === 0 || second.trajectory.points.length === 0) return null;

  // 统一规范排序：robotA < robotB，确保完全确定性
  const a = first.robot < second.robot ? first : second;
  const b = first.robot < second.robot ? second : first;

  const stepMs = Math.max(10, Math.round(config.sampleStepMs));
  const stepUs = stepMs * 1000;
  const horizonMs = Math.max(stepMs, Math.round(config.lookaheadS * 1000));
  const sampleCount = Math.floor(horizonMs / stepMs);
  const totalMarginM = Math.max(0, config.safetyMarginM + extraMarginM);
  const bufferSteps = Math.max(
    0,
    Math.round((config.timeBufferMs + Math.max(0, extraTimeBufferMs)) / stepMs),
  );

  // 预先采样两条轨迹未来 [0, horizonMs] 的位姿序列，避免重复插值
  const posesA: SampledPose[] = new Array(sampleCount + 1);
  const posesB: SampledPose[] = new Array(sampleCount + 1);
  for (let k = 0; k <= sampleCount; k++) {
    const dtUs = k * stepUs;
    const pa = sampleTrajectoryAt(a.trajectory, a.pathTimeUs + dtUs);
    const pb = sampleTrajectoryAt(b.trajectory, b.pathTimeUs + dtUs);
    if (!pa || !pb) return null;
    posesA[k] = pa;
    posesB[k] = pb;
  }

  const fpA = a.trajectory.footprint ?? DEFAULT_DISPATCH_FOOTPRINT;
  const fpB = b.trajectory.footprint ?? DEFAULT_DISPATCH_FOOTPRINT;
  const maxR = Math.max(
    inflatedCircumradiusM(fpA, totalMarginM),
    inflatedCircumradiusM(fpB, totalMarginM),
  );

  let found = false;
  let firstI = sampleCount;
  let firstJ = sampleCount;
  let lastI = 0;
  let lastJ = 0;
  let bestSepM = Number.POSITIVE_INFINITY;
  let bestI = 0;
  let bestJ = 0;

  // 只扫描 |i - j| <= bufferSteps 的近似同步时间窗：错时通过不误报
  for (let i = 0; i <= sampleCount; i++) {
    const pa = posesA[i]!;
    const jMin = Math.max(0, i - bufferSteps);
    const jMax = Math.min(sampleCount, i + bufferSteps);
    for (let j = jMin; j <= jMax; j++) {
      const pb = posesB[j]!;
      if (!posesConflictOBB(pa, fpA, pb, fpB, totalMarginM)) continue;
      found = true;
      if (i < firstI) firstI = i;
      if (j < firstJ) firstJ = j;
      if (i > lastI) lastI = i;
      if (j > lastJ) lastJ = j;
      const sep = Math.hypot(pa.xM - pb.xM, pa.yM - pb.yM);
      if (sep < bestSepM) {
        bestSepM = sep;
        bestI = i;
        bestJ = j;
      }
    }
  }

  if (!found) return null;

  const bestA = posesA[bestI]!;
  const bestB = posesB[bestJ]!;
  const conflictPoint = {
    xM: (bestA.xM + bestB.xM) / 2,
    yM: (bestA.yM + bestB.yM) / 2,
  };

  const entryA = posesA[firstI]!;
  const entryB = posesB[firstJ]!;
  const exitA = posesA[lastI]!;
  const exitB = posesB[lastJ]!;

  // 冲突区包围半径覆盖入口/出口到冲突中心的最大偏移与底盘安全半径
  const spreadM = Math.max(
    Math.hypot(entryA.xM - conflictPoint.xM, entryA.yM - conflictPoint.yM),
    Math.hypot(entryB.xM - conflictPoint.xM, entryB.yM - conflictPoint.yM),
    Math.hypot(exitA.xM - conflictPoint.xM, exitA.yM - conflictPoint.yM),
    Math.hypot(exitB.xM - conflictPoint.xM, exitB.yM - conflictPoint.yM),
  );
  // 限制在合理局域半径（避免长并行走廊导致半径膨胀成半个舞台）
  const conflictRadiusM = Math.min(Math.max(maxR, spreadM + maxR * 0.5), maxR * 3.0);

  const etaAMs = firstI * stepMs;
  const etaBMs = firstJ * stepMs;
  const exitEtaAMs = lastI * stepMs;
  const exitEtaBMs = lastJ * stepMs;
  const entryPathTimeAUs = a.pathTimeUs + firstI * stepUs;
  const entryPathTimeBUs = b.pathTimeUs + firstJ * stepUs;
  const exitPathTimeAUs = a.pathTimeUs + lastI * stepUs;
  const exitPathTimeBUs = b.pathTimeUs + lastJ * stepUs;

  const distanceToConflictAM = trajectoryArcLengthM(a.trajectory, a.pathTimeUs, entryPathTimeAUs);
  const distanceToConflictBM = trajectoryArcLengthM(b.trajectory, b.pathTimeUs, entryPathTimeBUs);

  return {
    id: canonicalConflictId(a.robot, b.robot),
    robotA: a.robot,
    robotB: b.robot,
    conflictPoint,
    entryPointA: { xM: entryA.xM, yM: entryA.yM },
    entryPointB: { xM: entryB.xM, yM: entryB.yM },
    conflictRadiusM,
    etaMs: Math.min(etaAMs, etaBMs),
    etaAMs,
    etaBMs,
    exitEtaAMs,
    exitEtaBMs,
    entryPathTimeAUs,
    entryPathTimeBUs,
    exitPathTimeAUs,
    exitPathTimeBUs,
    distanceToConflictAM,
    distanceToConflictBM,
    minSeparationM: bestSepM,
    triggerSource: chooseTriggerSource(a.trajectory.source, b.trajectory.source),
    detectedAtUs: nowUs,
  };
}

/** 预测全场所有机器人两两之间的冲突，按 (etaMs 升序, id 升序) 稳定排序 */
export function predictFleetConflicts(
  robots: readonly PredictableRobotState[],
  nowUs: number,
  config: DispatchConfig = DEFAULT_DISPATCH_CONFIG,
): PredictedConflict[] {
  const sorted = [...robots].sort((x, y) => x.robot - y.robot);
  const out: PredictedConflict[] = [];
  for (let i = 0; i < sorted.length; i++) {
    for (let j = i + 1; j < sorted.length; j++) {
      const c = predictPairConflict(sorted[i]!, sorted[j]!, nowUs, config);
      if (c) out.push(c);
    }
  }
  out.sort((x, y) => (x.etaMs !== y.etaMs ? x.etaMs - y.etaMs : x.id.localeCompare(y.id)));
  return out;
}
