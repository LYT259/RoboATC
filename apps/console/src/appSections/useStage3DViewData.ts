/**
 * useStage3DViewData —— 聚合 3D 舞台所需的围栏叠加、机位安全状态光环与机器人渲染数据。
 * 零静态导入 `Stage3D` / `three`，纯派生计算。
 */
import { useMemo } from 'react';
import type { RobotFootprint } from '@roboatc/field-model';
import type { MultiDsRobotStatus, RobotId } from '@roboatc/show-protocol';
import type { MultiDsHubSnapshot } from '../useMultiDs';
import type { RobotState } from '../useRobots';
import type { RadarDispatchApi } from '../useRadarDispatch';
import type { PerimeterVerificationApi } from '../usePerimeterVerification';
import type { ReplayControl } from '../useReplay';
import type {
  Robot3DData,
  Robot3DStatusLike,
  Stage3DPerimeterOverlayInput,
} from '../Stage3DLazy';

export interface UseStage3DViewDataOptions {
  activeRobots: number[];
  robots: RobotState[];
  dsMap: Map<number, MultiDsRobotStatus>;
  multiDsHubSnapshot: MultiDsHubSnapshot | null;
  radarDispatch: RadarDispatchApi;
  perimeter: PerimeterVerificationApi;
  replayActive: boolean;
  replay: ReplayControl;
  footprintsByRobot: Map<number, RobotFootprint>;
  showPerimeter3D: boolean;
  globalEstopLatched: boolean;
}

export interface Stage3DViewData {
  stage3DPerimeterOverlay: Stage3DPerimeterOverlayInput | null;
  stage3DRobotStatuses: Map<RobotId, Robot3DStatusLike>;
  stage3DRobots: Robot3DData[];
  stage3DEstopHaloCount: number;
}

export function useStage3DViewData({
  activeRobots,
  robots,
  dsMap,
  multiDsHubSnapshot,
  radarDispatch,
  perimeter,
  replayActive,
  replay,
  footprintsByRobot,
  showPerimeter3D,
  globalEstopLatched,
}: UseStage3DViewDataOptions): Stage3DViewData {
  const stage3DPerimeterOverlay = useMemo<Stage3DPerimeterOverlayInput | null>(() => {
    if (!showPerimeter3D) return null;
    const loop = radarDispatch.perimeterLoop;
    const snap = perimeter.snapshot;
    if (loop.length < 2 && snap.centerlineLoop.length < 2 && snap.planPaths.length === 0) {
      return null;
    }
    return {
      loop: loop.length >= 2 ? loop : undefined,
      snapshot: snap,
      dashed: snap.state !== 'passed',
      visible: true,
    };
  }, [showPerimeter3D, radarDispatch.perimeterLoop, perimeter.snapshot]);

  const stage3DRobotStatuses = useMemo<Map<RobotId, Robot3DStatusLike>>(() => {
    const map = new Map<RobotId, Robot3DStatusLike>();
    const singleHubTeams = new Set(multiDsHubSnapshot?.safety.singleStoppedTeams ?? []);
    const radarByRobot = new Map(radarDispatch.snapshot.robots.map((rb) => [rb.robot, rb]));
    const teamsAll = new Set<number>(activeRobots);
    for (const r of robots) teamsAll.add(r.robot);
    for (const rb of radarDispatch.snapshot.robots) teamsAll.add(rb.robot);

    for (const team of teamsAll) {
      const ds = dsMap.get(team);
      const rb = radarByRobot.get(team);
      if (
        globalEstopLatched ||
        ds?.state === 'estopped' ||
        rb?.dsState === 'estopped' ||
        rb?.yieldState?.mode === 'estop_latched'
      ) {
        map.set(team, 'estop_locked');
      } else if (
        rb?.singleStopped ||
        rb?.yieldState?.mode === 'single_stopped' ||
        singleHubTeams.has(team)
      ) {
        map.set(team, 'single_stop_locked');
      } else if (
        rb?.yieldState?.mode === 'yielding_stopped' ||
        rb?.yieldState?.mode === 'yielding_decelerate'
      ) {
        map.set(team, 'yield_hold');
      }
    }
    return map;
  }, [activeRobots, robots, dsMap, multiDsHubSnapshot, radarDispatch.snapshot.robots, globalEstopLatched]);

  const stage3DRobots = useMemo<Robot3DData[]>(() => {
    if (replayActive) {
      return [...replay.posesAtCursor.entries()].map(([robot, p]) => ({
        robot,
        xM: p.xM,
        yM: p.yM,
        headingRad: p.headingRad,
        trail: replay.trailsAtCursor.get(robot) ?? [],
        footprint: footprintsByRobot.get(robot),
      }));
    }
    const radarByRobot = new Map(radarDispatch.snapshot.robots.map((rb) => [rb.robot, rb]));
    return robots.map((r) => {
      const rb = radarByRobot.get(r.robot);
      const simPose = perimeter.simulatedPoses.get(r.robot);
      const pose = r.pose ?? simPose ?? rb?.pose ?? null;
      return {
        robot: r.robot,
        xM: pose?.xM ?? 0,
        yM: pose?.yM ?? 0,
        headingRad: pose?.headingRad ?? 0,
        trail: r.trail,
        yieldMode: rb?.yieldState?.mode ?? null,
        footprint: footprintsByRobot.get(r.robot),
      };
    });
  }, [
    replayActive,
    replay.posesAtCursor,
    replay.trailsAtCursor,
    robots,
    radarDispatch.snapshot.robots,
    perimeter.simulatedPoses,
    footprintsByRobot,
  ]);

  const stage3DEstopHaloCount = useMemo(() => {
    let n = 0;
    for (const v of stage3DRobotStatuses.values()) {
      if (v === 'estop_locked') n++;
    }
    return n;
  }, [stage3DRobotStatuses]);

  return {
    stage3DPerimeterOverlay,
    stage3DRobotStatuses,
    stage3DRobots,
    stage3DEstopHaloCount,
  };
}
