/**
 * §10.26 可复现仿真场景定义（YOLO 捡球改线冲突 + 吸球失败取消换任务）。
 *
 * 所有含变化的参数均由可注入整数 seed 经 Mulberry32 确定性生成，
 * 严禁使用 Math.random()，确保每次复测与回归可逐帧复现。
 */
import {
  buildLinearTrajectory,
  type DispatchTrajectory,
  type RobotId,
  type SwitchTaskTarget,
  type VisionTargetBall,
} from '@roboatc/show-protocol';
import type { RobotShowPath } from '@roboatc/field-model';

export type SimScenarioName = 'none' | 'yolo-conflict' | 'intake-fail' | 'combined';

export const SIM_SCENARIO_NAMES: readonly SimScenarioName[] = [
  'none',
  'yolo-conflict',
  'intake-fail',
  'combined',
];

export function isSimScenarioName(v: string): v is SimScenarioName {
  return (SIM_SCENARIO_NAMES as readonly string[]).includes(v);
}

/** 确定性 PRNG（Mulberry32，输出 [0, 1)） */
export function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 单台模拟机器人绑定的场景脚本（由 FakeRobot 在 tick 中确定性触发） */
export interface RobotScenarioScript {
  scenarioName: Exclude<SimScenarioName, 'none'>;
  seed: number;
  robot: RobotId;
  role: 'yolo_rerouter' | 'crossing_partner' | 'intake_runner';
  /** 开演初始编排路径（世界坐标米，演出时钟微秒） */
  plannedTrajectory: DispatchTrajectory;
  /** 可选：到点触发 YOLO 视觉识球并实时改线 */
  yoloTrigger?: {
    triggerAtShowUs: number;
    taskId: string;
    targetBall: VisionTargetBall;
    rerouteSpeedMps: number;
    /** 到达球位后是否进入吸球阶段并在指定时长后触发吸球失败 */
    intake?: {
      failAfterMs: number;
      faultReason: string;
    };
  };
  /** 取消吸球切换其他任务时的默认目标点（若按键板未显式传 trajectory 时兜底） */
  fallbackTargetPoint: { xM: number; yM: number };
  fallbackSpeedMps: number;
}

/** 将 DispatchTrajectory 转为 field-model 的 RobotShowPath（用于 FakeRobot/arm 装载） */
export function trajectoryToShowPath(traj: DispatchTrajectory): RobotShowPath {
  return {
    robot: traj.robot,
    waypoints: traj.points.map((p) => ({
      xM: p.xM,
      yM: p.yM,
      headingRad: p.headingRad,
      tShowUs: p.tShowUs,
    })),
  };
}

/** 将 field-model 的 RobotShowPath 转为 DispatchTrajectory */
export function showPathToTrajectory(
  path: RobotShowPath,
  source: DispatchTrajectory['source'],
  revision: number,
  updatedAtUs: number,
  taskId?: string,
  maxSpeedMps = 1.5,
): DispatchTrajectory {
  return {
    robot: path.robot,
    source,
    revision,
    updatedAtUs,
    ...(taskId !== undefined ? { taskId } : {}),
    points: path.waypoints.map((w) => ({
      xM: w.xM,
      yM: w.yM,
      headingRad: w.headingRad,
      tShowUs: w.tShowUs,
    })),
    maxSpeedMps,
  };
}

export interface BuiltScenarioPlan {
  name: Exclude<SimScenarioName, 'none'>;
  seed: number;
  scripts: Map<RobotId, RobotScenarioScript>;
  /** 场景预期交汇参考点（仅 yolo-conflict / combined 有值，供诊断日志与测试核对） */
  expectedConflictPoint?: { xM: number; yM: number };
  expectedCrossingShowUs?: number;
}

/**
 * 构建可复现仿真场景：
 *  - yolo-conflict：双车原编排为间距 2.4m 的安全平行道；t=1.0s 时 A 车 YOLO 识球改线斜穿 B 车车道，
 *    预计在 t≈4.0s 与 B 车同时抵达交汇点（安全前瞻与制动距离充裕）；球位位于 B 车道外侧 2.0m，
 *    保证 A 先行通过后冲突可干净解除、B 自动沿原路线续行；
 *  - intake-fail：A 车 t=1.0s 触发 YOLO 捡球改线，抵达球位后开启吸球，600ms 后确定性触发吸球失败
 *    （intake_stalled），等待按键板下发“取消吸球并切换其他任务”；
 *  - combined：上述两者完整串联——先经历视觉改线冲突与按键板指定先行/让行续行，A 抵达球位后吸球失败，
 *    再由按键板取消吸球并切换至备选表演任务。
 */
export function buildScenarioPlan(
  name: Exclude<SimScenarioName, 'none'>,
  teams: readonly RobotId[],
  seed = 42,
): BuiltScenarioPlan {
  const rng = createSeededRng(seed);
  // 极小可复现扰动（±0.15m），保证不同 seed 可变且同一 seed 逐比特一致，且始终留在舞台安全围栏内
  const jitterX = seed === 42 ? 0 : (rng() - 0.5) * 0.3;

  const teamA = teams[0] ?? 9001;
  const teamB = teams[1] ?? 9002;
  const scripts = new Map<RobotId, RobotScenarioScript>();

  if (name === 'yolo-conflict' || name === 'combined') {
    const startX = -4.2;
    const endX = 4.2;
    const laneYA = -1.4;
    const laneYB = 1.0;
    const cruiseV = 1.0; // m/s，全程 8.4s
    const triggerAtUs = 1_000_000; // t = 1.0s

    const trajA = buildLinearTrajectory({
      robot: teamA,
      source: 'planned',
      revision: 1,
      startAtUs: 0,
      from: { xM: startX, yM: laneYA },
      to: { xM: endX, yM: laneYA },
      speedMps: cruiseV,
      taskId: `show-${teamA}`,
      steps: 28,
    });
    const trajB = buildLinearTrajectory({
      robot: teamB,
      source: 'planned',
      revision: 1,
      startAtUs: 0,
      from: { xM: startX, yM: laneYB },
      to: { xM: endX, yM: laneYB },
      speedMps: cruiseV,
      taskId: `show-${teamB}`,
      steps: 28,
    });

    // t=1.0s 时 A 位于 (-3.2, -1.4)，B 位于 (-3.2, +1.0)
    // 目标交汇点设在 B 车道上 (xCross, +1.0)，B 到达时刻 tCross = (xCross - (-4.2)) / 1.0
    const xCross = -0.2 + jitterX;
    const tCrossS = (xCross - startX) / cruiseV; // 默认 4.0s（距触发点 3.0s 充裕提前量）
    const axAtTrigger = startX + cruiseV * (triggerAtUs / 1e6); // -3.2
    const ballY = 3.0; // 距 B 车道 y=+1.0 整整 2.0m（> OBB 安全包络 + 迟滞），在 12×8m 围栏内
    // 沿直线 (axAtTrigger, laneYA) → (xCross, laneYB) 外推至 y = ballY
    const fracCross = (laneYB - laneYA) / (ballY - laneYA); // 2.4 / 4.4 = 6/11
    const ballX = axAtTrigger + (xCross - axAtTrigger) / fracCross;
    const distToCross = Math.hypot(xCross - axAtTrigger, laneYB - laneYA);
    const rerouteSpeedMps = distToCross / (tCrossS - triggerAtUs / 1e6);

    scripts.set(teamA, {
      scenarioName: name,
      seed,
      robot: teamA,
      role: 'yolo_rerouter',
      plannedTrajectory: trajA,
      yoloTrigger: {
        triggerAtShowUs: triggerAtUs,
        taskId: `yolo-pickup-${teamA}-s${seed}`,
        targetBall: {
          xM: Number(ballX.toFixed(4)),
          yM: ballY,
          confidence: 0.94,
          ballId: `ball-s${seed}-1`,
        },
        rerouteSpeedMps,
        ...(name === 'combined'
          ? {
              intake: {
                failAfterMs: 600,
                faultReason: 'intake_failed_no_game_piece',
              },
            }
          : {}),
      },
      fallbackTargetPoint: { xM: 4.0, yM: 2.6 },
      fallbackSpeedMps: 1.0,
    });

    scripts.set(teamB, {
      scenarioName: name,
      seed,
      robot: teamB,
      role: 'crossing_partner',
      plannedTrajectory: trajB,
      fallbackTargetPoint: { xM: 4.2, yM: laneYB },
      fallbackSpeedMps: 1.0,
    });

    return {
      name,
      seed,
      scripts,
      expectedConflictPoint: { xM: Number(xCross.toFixed(4)), yM: laneYB },
      expectedCrossingShowUs: Math.round(tCrossS * 1e6),
    };
  }

  // ---- intake-fail 场景：专注可复现的 YOLO 捡球改线 → 吸球失败 → 按键板取消吸球切任务 ----
  const startX = -3.6;
  const endX = 3.6;
  const laneYA = -1.2;
  const trajA = buildLinearTrajectory({
    robot: teamA,
    source: 'planned',
    revision: 1,
    startAtUs: 0,
    from: { xM: startX, yM: laneYA },
    to: { xM: endX, yM: laneYA },
    speedMps: 1.0,
    taskId: `show-${teamA}`,
    steps: 24,
  });

  const ballX = Number((0.2 + jitterX).toFixed(4));
  const ballY = 0.8;

  scripts.set(teamA, {
    scenarioName: 'intake-fail',
    seed,
    robot: teamA,
    role: 'intake_runner',
    plannedTrajectory: trajA,
    yoloTrigger: {
      triggerAtShowUs: 1_000_000,
      taskId: `yolo-pickup-${teamA}-s${seed}`,
      targetBall: {
        xM: ballX,
        yM: ballY,
        confidence: 0.91,
        ballId: `ball-fail-s${seed}`,
      },
      rerouteSpeedMps: 1.25,
      intake: {
        failAfterMs: 600,
        faultReason: 'intake_failed_no_game_piece',
      },
    },
    fallbackTargetPoint: { xM: 3.6, yM: -1.2 },
    fallbackSpeedMps: 1.1,
  });

  // 若队列有第二台车，放一条远距安全陪跑线验证单车切换任务不影响无冲突邻车
  if (teams.length >= 2) {
    const trajB = buildLinearTrajectory({
      robot: teamB,
      source: 'planned',
      revision: 1,
      startAtUs: 0,
      from: { xM: -3.6, yM: 2.8 },
      to: { xM: 3.6, yM: 2.8 },
      speedMps: 0.9,
      taskId: `show-${teamB}`,
      steps: 24,
    });
    scripts.set(teamB, {
      scenarioName: 'intake-fail',
      seed,
      robot: teamB,
      role: 'crossing_partner',
      plannedTrajectory: trajB,
      fallbackTargetPoint: { xM: 3.6, yM: 2.8 },
      fallbackSpeedMps: 0.9,
    });
  }

  return { name: 'intake-fail', seed, scripts };
}

/** 构造取消吸球后从当前位姿平滑切往目标点的备选任务载荷 */
export function buildSwitchTaskFromPose(params: {
  robot: RobotId;
  taskId: string;
  taskKind: SwitchTaskTarget['taskKind'];
  label?: string;
  from: { xM: number; yM: number };
  to: { xM: number; yM: number };
  startAtUs: number;
  revision: number;
  speedMps?: number;
}): SwitchTaskTarget {
  return {
    taskId: params.taskId,
    taskKind: params.taskKind,
    ...(params.label !== undefined ? { label: params.label } : {}),
    trajectory: buildLinearTrajectory({
      robot: params.robot,
      source: 'task_switch',
      revision: params.revision,
      startAtUs: params.startAtUs,
      from: params.from,
      to: params.to,
      speedMps: params.speedMps ?? 1.0,
      taskId: params.taskId,
    }),
  };
}
