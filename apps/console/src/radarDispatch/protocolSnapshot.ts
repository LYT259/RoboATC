/**
 * radarDispatch/protocolSnapshot —— 协议安全守卫、有效急停派生、实时/模拟快照构造与多机位进度载荷归一化。
 *
 * 纯逻辑模块，无 React 依赖；`checkAssignPriorityGuard` 与 `deriveEffectiveEstopState`
 * 经 `useRadarDispatch.ts` 原样对外导出。
 */
import {
  LAN_MONITOR_PROTOCOL_VERSION,
  toConflictPrediction,
  toDispatchConflictState,
  toRobotYieldState,
  toVisionRerouteTrajectory,
  validateConflictPrediction,
  validateDispatchConflictState,
  validateLanServerMessage,
  validateRobotYieldState,
  type ConflictPrediction,
  type DispatchConflictState,
  type DispatchSnapshot,
  type DispatchTrajectory,
  type LadderLevel,
  type LanGlobalEstopState,
  type LanMonitorAlert,
  type LanMonitorSnapshot,
  type LanRobotSummary,
  type LanShowPhase,
  type LanShowProgress,
  type LanTerminalPresence,
  type MultiDsRobotStatus,
  type RobotDispatchReport,
  type RobotId,
  type RobotYieldState,
  type StageZoneConfig,
  type StageZoneKind,
  type SwitchTaskKind,
} from '@roboatc/show-protocol';
import type { FieldMap, Show } from '@roboatc/field-model';
import type { RobotState } from '../useRobots';
import type { MultiDsHubSnapshot, MultiDsProgressUpdate, MultiDsRobotTaskUpdate } from '../useMultiDs';
import type { LanConnectionStatus } from '../useLanMonitor';
import {
  evaluateRobotObbZone,
  validateStageZoneConfigWithGeometry,
} from '../stageZoneGeometry';
import {
  MOCK_DISPATCH_PARAMS,
  createDefaultTerminalPresences,
  makeEstopYieldState,
  makeNormalYieldState,
  polylineLength,
  type AssignPriorityGuardInput,
  type AssignPriorityGuardResult,
  type DispatchDataSource,
  type DispatchViewRole,
  type RadarRouteOverlay,
  type RadarSimState,
} from './types';

/**
 * 纯函数状态机守卫：校验指定冲突先行车的前置安全不变量。
 * 1. 全局急停锁存下严禁放行；
 * 2. 冲突不存在、已被急停中止或已关闭时拒绝；
 * 3. 已指定先行车的冲突禁止中途重复改派（防交叉口对撞）；
 * 4. 必须属于当前冲突双方；
 * 5. 目标先行车处于 estopped / singleStopped / postEstopHold 时严禁指定为先行车。
 */
export function checkAssignPriorityGuard(
  input: AssignPriorityGuardInput,
): AssignPriorityGuardResult {
  const { globalEstopLatched, conflictState, priorityRobot, priorityRobotStatus } = input;
  if (globalEstopLatched) {
    return { ok: false, rejectReason: 'global_estop_latched' };
  }
  if (!conflictState) {
    return { ok: false, rejectReason: 'conflict_not_found' };
  }
  if (conflictState.abortedByEstop || conflictState.phase === 'estop_aborted') {
    return { ok: false, rejectReason: 'conflict_aborted_by_estop' };
  }
  if (conflictState.phase === 'resumed' || conflictState.phase === 'cancelled') {
    return { ok: false, rejectReason: 'conflict_already_closed' };
  }
  if (conflictState.priorityRobot !== null || conflictState.phase === 'priority_assigned') {
    return { ok: false, rejectReason: 'priority_already_assigned' };
  }
  if (conflictState.robots[0] !== priorityRobot && conflictState.robots[1] !== priorityRobot) {
    return { ok: false, rejectReason: 'priority_robot_not_in_conflict' };
  }
  if (!priorityRobotStatus) {
    return { ok: false, rejectReason: 'priority_robot_not_found' };
  }
  if (priorityRobotStatus.estopped) {
    return { ok: false, rejectReason: 'priority_robot_estopped' };
  }
  if (priorityRobotStatus.singleStopped) {
    return { ok: false, rejectReason: 'priority_robot_single_stopped' };
  }
  if (priorityRobotStatus.postEstopHold) {
    return { ok: false, rejectReason: 'priority_robot_post_estop_hold' };
  }
  const yieldingRobot =
    conflictState.robots[0] === priorityRobot ? conflictState.robots[1] : conflictState.robots[0];
  return { ok: true, yieldingRobot };
}

/**
 * 推导当前有效全场急停状态：
 * - `live` 模式下，底层 multi-DS 任一机器人处于 `estopped` 或 Hub 报告 `globalEstopActive` 即同步视为全局急停锁存（fail-closed）；
 * - 始终维持 `autoResumeAllowed: false` 不变量。
 */
export function deriveEffectiveEstopState(
  localEstop: LanGlobalEstopState,
  dataSource: DispatchDataSource,
  dsMap: ReadonlyMap<RobotId, MultiDsRobotStatus>,
  externalLiveEstopAtMs: number | null,
  nowMs: number,
  hubSafety?: MultiDsHubSnapshot['safety'] | null,
): LanGlobalEstopState {
  const liveDsEstoppedTeams: RobotId[] =
    dataSource === 'live' || hubSafety?.globalEstopActive
      ? Array.from(dsMap.values())
          .filter((st) => st.state === 'estopped')
          .map((st) => st.team)
          .sort((a, b) => a - b)
      : [];
  const hubLatched = hubSafety?.globalEstopActive === true;
  const latched = localEstop.latched || liveDsEstoppedTeams.length > 0 || hubLatched;
  if (!latched) {
    return {
      ...localEstop,
      latched: false,
      latchedTeams: [],
      latchedAtMs: null,
      autoResumeAllowed: false,
    };
  }
  const latchedTeams = Array.from(
    new Set([
      ...localEstop.latchedTeams,
      ...liveDsEstoppedTeams,
      ...(hubSafety?.estopLatchedTeams ?? []),
    ]),
  ).sort((a, b) => a - b);

  let lastTriggeredBy = localEstop.lastTriggeredBy;
  if (hubSafety?.lastEstopBy) {
    const h = hubSafety.lastEstopBy;
    if (!lastTriggeredBy || h.atMs >= lastTriggeredBy.masterReceivedAtMs) {
      lastTriggeredBy = {
        seq: h.seq,
        requestId: h.requestId,
        triggeredAtMs: h.triggeredAtMs,
        masterReceivedAtMs: h.atMs,
        sourceTerminalId: h.terminalId,
        sourceRole: h.role,
        sourceDisplayName: h.label,
        reason: h.reason,
      };
    }
  }

  return {
    latched: true,
    latchedTeams,
    latchedAtMs: localEstop.latchedAtMs ?? externalLiveEstopAtMs ?? hubSafety?.lastEstopBy?.atMs ?? nowMs,
    lastTriggeredBy,
    triggerCount: Math.max(
      localEstop.triggerCount,
      hubSafety?.estopTriggerCount ?? 0,
      liveDsEstoppedTeams.length > 0 ? 1 : 0,
    ),
    autoResumeAllowed: false,
  };
}

export function formatTaskLabel(task: { taskKind: string; phase: string; taskId: string }): string {
  if (task.phase === 'intake_stalled') return 'YOLO Pickup (Stalled)';
  if (task.phase === 'intaking') return 'YOLO Intaking';
  if (task.phase === 'vision_rerouting') return 'YOLO Ball Pickup';
  if (task.phase === 'cancelling_intake') return 'Cancelling Intake';
  if (task.phase === 'switched_task') {
    if (task.taskKind === 'return_standby') return 'Return Entry/Exit';
    if (task.taskKind === 'hold_station') return 'Hold Position';
    if (task.taskKind === 'alternate_show') return 'Alternate Cue';
    return 'Resume Show Path';
  }
  if (task.phase === 'completed') return 'Task Completed';
  if (task.phase === 'stopped') return 'Stopped';
  return 'Show Formation';
}

export function computeTrajectoryProgress(traj: DispatchTrajectory, pathTimeUs: number): number {
  if (traj.points.length < 2) return 0;
  const t0 = traj.points[0]!.tShowUs;
  const t1 = traj.points[traj.points.length - 1]!.tShowUs;
  if (t1 <= t0) return 0;
  return Math.max(0, Math.min(1, (pathTimeUs - t0) / (t1 - t0)));
}

export function pickSwitchTargetPoint(
  nextTaskKind: SwitchTaskKind,
  from: { xM: number; yM: number },
  fieldMap: FieldMap,
  stageZones: StageZoneConfig,
): { xM: number; yM: number } {
  const hw = Math.max(1, fieldMap.sizeM.widthM / 2 - 1.5);
  const hd = Math.max(1, fieldMap.sizeM.depthM / 2 - 1.4);
  if (nextTaskKind === 'hold_position') {
    return { xM: from.xM, yM: from.yM };
  }
  if (nextTaskKind === 'return_entry_exit') {
    const entryZone = stageZones.zones.find((z) => z.kind === 'entry-exit');
    if (entryZone && entryZone.polygon.length >= 3) {
      return {
        xM: entryZone.polygon.reduce((a, p) => a + p.xM, 0) / entryZone.polygon.length,
        yM: entryZone.polygon.reduce((a, p) => a + p.yM, 0) / entryZone.polygon.length,
      };
    }
    return { xM: 0, yM: -hd };
  }
  if (nextTaskKind === 'alternate_show') {
    return { xM: Math.min(hw, 3.8), yM: Math.max(-hd, Math.min(hd, 2.2)) };
  }
  // resume_show_path
  return { xM: Math.min(hw, 4.0), yM: Math.max(-hd, -1.2) };
}

/** live 模式下把 DispatchSnapshot 适配为权威 ConflictPrediction / DispatchConflictState */
export function adaptLiveDispatchConflicts(
  dSnap: DispatchSnapshot | null,
  reportsMap: Map<RobotId, RobotDispatchReport>,
  nowMs: number,
): { conflicts: ConflictPrediction[]; dispatches: DispatchConflictState[] } {
  if (!dSnap) {
    return {
      conflicts: [],
      dispatches: [],
    };
  }
  const conflicts: ConflictPrediction[] = [];
  const dispatches: DispatchConflictState[] = [];
  for (const rec of dSnap.conflicts) {
    const repA = reportsMap.get(rec.robotA);
    const repB = reportsMap.get(rec.robotB);
    const pred = toConflictPrediction(rec, {
      sourceA: repA?.trajectory.source,
      sourceB: repB?.trajectory.source,
      routeIdA: repA ? `route-${repA.robot}-r${repA.trajectory.revision}` : null,
      routeIdB: repB ? `route-${repB.robot}-r${repB.trajectory.revision}` : null,
      predictedAtMs: nowMs,
    });
    const disp = toDispatchConflictState(rec, {
      abortedByEstop: dSnap.globalEstopLatched,
      updatedAtMs: nowMs,
    });
    if (validateConflictPrediction(pred).length === 0) conflicts.push(pred);
    if (validateDispatchConflictState(disp).length === 0) dispatches.push(disp);
  }
  return { conflicts, dispatches };
}

export interface BuildRadarSnapshotInput {
  sim: RadarSimState;
  nowMs: number;
  role: DispatchViewRole;
  lanStatus: LanConnectionStatus;
  lanSnapshot: LanMonitorSnapshot | null;
  hubSnap: MultiDsHubSnapshot | null;
  dataSource: DispatchDataSource;
  dsMap: ReadonlyMap<RobotId, MultiDsRobotStatus>;
  reportsMap: Map<RobotId, RobotDispatchReport>;
  liveRobots: RobotState[];
  liveDSnap: DispatchSnapshot | null;
  activeShow: Show;
  activeZones: StageZoneConfig;
  fieldSizeM: FieldMap['sizeM'];
  ladderLevel: LadderLevel;
  dryTestLocked: boolean;
  showPhase: 'idle' | 'running' | 'held';
  tShowSeconds: number;
  mockRunning: boolean;
}

export interface BuildRadarSnapshotResult {
  snapshot: LanMonitorSnapshot;
  routes: RadarRouteOverlay[];
  protocolIssues: number;
}

export function buildRadarSnapshotBundle(input: BuildRadarSnapshotInput): BuildRadarSnapshotResult {
  const {
    sim: s,
    nowMs,
    role,
    lanStatus,
    lanSnapshot,
    hubSnap,
    dataSource,
    dsMap,
    reportsMap,
    liveRobots,
    liveDSnap: rawLiveDSnap,
    activeShow,
    activeZones,
    fieldSizeM,
    ladderLevel,
    dryTestLocked,
    showPhase,
    tShowSeconds,
    mockRunning,
  } = input;

  // 1) 非主控角色（director / backstage）若已真实连上 5900 lan-monitor，直接消费服务端权威 lan.snapshot
  if (role !== 'master' && lanStatus === 'connected' && lanSnapshot) {
    const remote = lanSnapshot;
    const remoteRoutes: RadarRouteOverlay[] = remote.robots.map((r) => {
      const showPath = activeShow.paths.find((p) => p.robot === r.robot);
      return {
        robot: r.robot,
        source: 'planned_show',
        points: showPath
          ? showPath.waypoints.map((wp) => ({ xM: wp.xM, yM: wp.yM }))
          : r.pose
            ? [{ xM: r.pose.xM, yM: r.pose.yM }]
            : [],
        visionRoute: null,
      };
    });
    return { snapshot: remote, routes: remoteRoutes, protocolIssues: 0 };
  }

  const effectiveEstop = deriveEffectiveEstopState(
    s.estop,
    dataSource,
    dsMap,
    s.externalLiveEstopAtMs,
    nowMs,
    hubSnap?.safety,
  );
  const hasLiveData =
    liveRobots.some((r) => r.live) || dsMap.size > 0 || reportsMap.size > 0;
  const useLive = dataSource === 'live' && hasLiveData;
  const liveDSnap = useLive ? rawLiveDSnap : null;

  const robotsSummary: LanRobotSummary[] = useLive
    ? liveRobots.map((r) => {
        const ds = dsMap.get(r.robot);
        const rep = reportsMap.get(r.robot);
        const pose = rep?.pose ?? r.pose;
        const obbEval = pose
          ? evaluateRobotObbZone(pose, activeZones, fieldSizeM, {
              mode: 'show',
              ladderLevel,
            })
          : null;
        const currentZoneKind: StageZoneKind | null = obbEval
          ? obbEval.violatesSafety
            ? 'safety'
            : (obbEval.occupiedKinds[0] ?? obbEval.centerZone?.kind ?? null)
          : null;
        const estopped =
          effectiveEstop.latched ||
          ds?.state === 'estopped' ||
          rep?.estopped === true ||
          (liveDSnap?.estoppedRobots.includes(r.robot) ?? false);
        const singleStopped =
          (liveDSnap?.singleStoppedRobots.includes(r.robot) ?? false) ||
          (hubSnap?.safety.singleStoppedTeams.includes(r.robot) ?? false);

        const yieldState: RobotYieldState = estopped
          ? makeEstopYieldState(
              r.robot,
              liveDSnap?.tasks[r.robot]?.taskId ?? rep?.task.taskId ?? null,
              nowMs,
            )
          : liveDSnap
            ? toRobotYieldState(r.robot, liveDSnap, nowMs)
            : makeNormalYieldState(r.robot, rep?.task.taskId ?? null, nowMs);

        const taskObj = liveDSnap?.tasks[r.robot] ?? rep?.task;
        const activeFault =
          taskObj?.intakeFault ??
          (obbEval?.violatesSafety ? 'safety_zone_intrusion' : null) ??
          r.health?.fault ??
          null;
        const taskProgress = rep ? computeTrajectoryProgress(rep.trajectory, rep.pathTimeUs) : 0;

        return {
          robot: r.robot,
          name: `R${String(r.robot % 100).padStart(2, '0')}`,
          dsState: estopped ? 'estopped' : singleStopped ? 'disabled' : (ds?.state ?? (rep?.enabled ? 'enabled' : 'disabled')),
          dsLinked: ds?.linked ?? (rep !== undefined),
          ntConnected: r.live || rep !== undefined,
          batteryVolts: ds?.batteryVolts ?? 12.4,
          pose,
          health: r.health,
          currentZoneKind,
          currentTaskId: taskObj?.taskId ?? 'live-show',
          currentTaskLabel: taskObj ? formatTaskLabel(taskObj) : 'Show Path',
          taskProgress: Number(taskProgress.toFixed(2)),
          singleStopped,
          yieldState,
          activeFault,
        };
      })
    : s.fleet.map((m) => {
        const obbEval = evaluateRobotObbZone(m.pose, activeZones, fieldSizeM, {
          mode: s.perimeterActive ? 'perimeter_check' : 'show',
          ladderLevel,
        });
        const currentZoneKind: StageZoneKind | null = obbEval.violatesSafety
          ? 'safety'
          : (obbEval.occupiedKinds[0] ?? obbEval.centerZone?.kind ?? null);
        const totalLen = Math.max(0.1, polylineLength(m.activeWaypoints));
        const progress = Math.min(1, (m.routeProgress % totalLen) / totalLen);
        const botEstopped =
          effectiveEstop.latched ||
          m.estopped ||
          (dataSource === 'live' && dsMap.get(m.robot)?.state === 'estopped');
        const yieldState: RobotYieldState = botEstopped
          ? makeEstopYieldState(m.robot, m.taskId, nowMs)
          : m.yieldState;
        return {
          robot: m.robot,
          name: m.name,
          dsState: botEstopped ? 'estopped' : m.singleStopped || m.postEstopHold ? 'disabled' : 'enabled',
          dsLinked: true,
          ntConnected: true,
          batteryVolts: Number(m.batteryVolts.toFixed(2)),
          pose: m.pose,
          health: {
            dsLinked: true,
            enabled: !botEstopped && !m.singleStopped && !m.postEstopHold,
            estopped: botEstopped,
            clockLinked: true,
            showState: botEstopped
              ? 'stopped'
              : yieldState.mode === 'yielding_stopped' || m.singleStopped || m.postEstopHold
                ? 'held'
                : mockRunning
                  ? 'running'
                  : 'armed',
            codeVersion: '2026-stage-sim',
            fault: obbEval.violatesSafety ? 'safety_zone_intrusion' : m.intakeFault,
          },
          currentZoneKind,
          currentTaskId: m.taskId,
          currentTaskLabel: m.taskLabel,
          taskProgress: Number(progress.toFixed(2)),
          singleStopped: m.singleStopped,
          yieldState,
          activeFault: obbEval.violatesSafety ? 'safety_zone_intrusion' : m.intakeFault,
        };
      });

  // 若已接入 multi-DS 5899 中枢，优先展示真实在线终端名录（含 5900 导演组/后台机位）
  const terminals: LanTerminalPresence[] =
    hubSnap && hubSnap.terminals.length > 0
      ? hubSnap.terminals.map((t) => ({
          terminalId: t.terminalId,
          displayName: t.label,
          role: t.role,
          connected: true,
          lastHeartbeatAtMs: t.lastHeartbeatAtMs,
          rttMs: t.rttMs,
          permissions: t.permissions,
        }))
      : createDefaultTerminalPresences(nowMs);

  const adaptedLive = useLive ? adaptLiveDispatchConflicts(liveDSnap, reportsMap, nowMs) : null;
  const activeConflicts = adaptedLive ? adaptedLive.conflicts : s.conflicts;
  const activeDispatches = adaptedLive ? adaptedLive.dispatches : [...s.dispatches.values()];

  const perimRunning = s.perimeterActive || s.externalPerimeterActive;
  const phase: LanShowPhase = effectiveEstop.latched
    ? 'estopped'
    : perimRunning
      ? 'perimeter_check'
      : useLive
        ? showPhase === 'running' || liveRobots.some((r) => r.health?.showState === 'running')
          ? 'running'
          : showPhase === 'held' || liveRobots.some((r) => r.health?.showState === 'held')
            ? 'held'
            : liveRobots.some((r) => r.health?.showState === 'armed')
              ? 'armed'
              : 'idle'
        : mockRunning
          ? 'running'
          : 'held';

  const durS = useLive
    ? Math.max(1, (activeShow.durationShowUs || 60_000_000) / 1e6)
    : MOCK_DISPATCH_PARAMS.showDurationS;
  const curShowS = useLive ? tShowSeconds : s.tShowS;
  const progress: LanShowProgress = {
    showId: activeShow.id || 'stage-demo',
    showName: useLive ? 'Stage ATC Live' : 'Stage ATC Show',
    phase,
    segmentIndex: Math.min(3, Math.floor((curShowS / durS) * 4)),
    segmentCount: 4,
    segmentName: perimRunning
      ? 'Perimeter Check'
      : activeConflicts.length > 0
        ? 'Vision Pickup / Dispatch'
        : 'Main Choreography',
    tShowUs: Math.round(curShowS * 1e6),
    durationShowUs: Math.round(durS * 1e6),
    progressRatio: Math.max(0, Math.min(1, curShowS / durS)),
    speedScale: effectiveEstop.latched ? 0 : phase === 'running' ? 1 : 0,
    ladderLevel,
    dryTestLocked,
    updatedAtMs: nowMs,
  };

  // 合并本地告警与中枢告警
  const hubAlerts: LanMonitorAlert[] = (hubSnap?.alerts ?? [])
    .filter((a) => a.active)
    .slice(0, 6)
    .map((a) => ({
      alertId: a.id,
      code: a.lanCode,
      severity: a.severity,
      message: a.message,
      atMs: a.updatedAtMs,
      active: a.active,
      ...(a.terminalId ? { terminalId: a.terminalId } : {}),
      ...(a.role ? { role: a.role } : {}),
      ...(a.team !== undefined ? { robot: a.team } : {}),
    }));
  const mergedAlerts = [...hubAlerts, ...s.alerts].slice(0, 12);

  const snapshot: LanMonitorSnapshot = {
    protocolVersion: LAN_MONITOR_PROTOCOL_VERSION,
    seq: s.seq,
    masterTerminalId: hubSnap?.safety.masterTerminalId ?? 'station-master-01',
    sentAtMs: nowMs,
    progress,
    estop: effectiveEstop,
    robots: robotsSummary,
    terminals,
    alerts: mergedAlerts,
    stageZones: validateStageZoneConfigWithGeometry(activeZones, fieldSizeM).length === 0 ? activeZones : null,
    activeConflicts,
    activeDispatches,
    perimeterSummary: s.perimeterSummary,
  };

  // 客户端侧持续跑协议守卫自检
  let protocolIssues = 0;
  const srvErrs = validateLanServerMessage({ type: 'lan.snapshot', snapshot });
  protocolIssues += srvErrs.length;
  for (const r of robotsSummary) {
    if (r.yieldState) protocolIssues += validateRobotYieldState(r.yieldState).length;
  }

  const routes: RadarRouteOverlay[] = useLive
    ? liveRobots.map((r) => {
        const rep = reportsMap.get(r.robot);
        if (rep && rep.trajectory.points.length >= 2) {
          const visionRoute =
            rep.trajectory.source === 'visual_reroute'
              ? toVisionRerouteTrajectory(rep.trajectory, rep.task)
              : null;
          return {
            robot: r.robot,
            source:
              rep.trajectory.source === 'visual_reroute'
                ? 'vision_reroute'
                : rep.trajectory.source === 'task_switch'
                  ? 'task_switch'
                  : 'planned_show',
            points: rep.trajectory.points.map((p) => ({ xM: p.xM, yM: p.yM })),
            visionRoute,
          };
        }
        const showPath = activeShow.paths.find((p) => p.robot === r.robot);
        return {
          robot: r.robot,
          source: 'planned_show',
          points: showPath ? showPath.waypoints.map((wp) => ({ xM: wp.xM, yM: wp.yM })) : [],
          visionRoute: null,
        };
      })
    : s.fleet.map((m) => ({
        robot: m.robot,
        source: m.routeSource,
        points: m.activeWaypoints,
        visionRoute: m.visionRoute,
      }));

  return { snapshot, routes, protocolIssues };
}

/** 将权威 LanMonitorSnapshot 归一化为 5899 multi-DS `publishProgress` 载荷 */
export function buildMultiDsHubProgressPayload(snap: LanMonitorSnapshot): {
  progress: MultiDsProgressUpdate;
  robots: MultiDsRobotTaskUpdate[];
} {
  const progPhase = snap.progress.phase === 'estopped' ? 'stopped' : snap.progress.phase;
  const progress: MultiDsProgressUpdate = {
    showId: snap.progress.showId,
    showName: snap.progress.showName,
    phase: progPhase,
    segmentIndex: snap.progress.segmentIndex,
    segmentCount: snap.progress.segmentCount,
    segmentName: snap.progress.segmentName,
    showTimeSec: snap.progress.tShowUs / 1e6,
    durationSec: snap.progress.durationShowUs / 1e6,
    overallProgress: snap.progress.progressRatio,
    speedScale: snap.progress.speedScale,
    ladderLevel: snap.progress.ladderLevel,
    dryTestLocked: snap.progress.dryTestLocked,
    stageZones: snap.stageZones,
    activeConflicts: snap.activeConflicts,
    activeDispatches: snap.activeDispatches,
    perimeterSummary: snap.perimeterSummary,
  };
  const robots: MultiDsRobotTaskUpdate[] = snap.robots.map((r) => ({
    team: r.robot,
    showState: r.health?.showState ?? 'idle',
    currentTaskId: r.currentTaskId,
    currentTask: r.currentTaskLabel,
    taskStatus:
      r.dsState === 'estopped' || r.singleStopped
        ? 'stopped'
        : r.activeFault
          ? 'fault'
          : r.yieldState?.mode === 'yielding_stopped' || r.yieldState?.mode === 'yielding_decelerate'
            ? 'waiting_yield'
            : snap.progress.phase === 'running'
              ? 'running'
              : 'idle',
    taskProgress: r.taskProgress,
    zone: r.currentZoneKind,
    ntConnected: r.ntConnected,
    pose: r.pose,
    health: r.health,
    yieldState: r.yieldState,
    fault: r.activeFault,
  }));
  return { progress, robots };
}
