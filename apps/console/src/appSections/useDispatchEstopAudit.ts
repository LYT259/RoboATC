/**
 * useDispatchEstopAudit —— 会话级视觉改线/冲突/让行/改任务与多终端急停审计累积器（路线 4 · 第二轮抽离）。
 *
 * 100% 保持原 `App.tsx` 的审计记录结构与演后复盘扩展数据输出（供诊断包与 Markdown 报告消费）。
 */
import { useCallback, useEffect, useRef } from 'react';
import { DEFAULT_FOOTPRINT, type PerimeterCheckSnapshot, type RobotFootprint } from '@roboatc/field-model';
import type { MultiDsHubSnapshot } from '../useMultiDs';
import type { RadarDispatchApi } from '../useRadarDispatch';
import type {
  DiagDispatchEventSummary,
  DiagDispatchSummary,
  DiagEstopAuditRecord,
  DiagPerimeterVerification,
  DiagPostShowExtensions,
  DiagRobotFootprintEntry,
} from '../diagnostics';

function finiteOrNull(v: number | null | undefined): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function mapPerimeterSnapshotToDiag(snap: PerimeterCheckSnapshot): DiagPerimeterVerification {
  return {
    showId: snap.showId,
    finalState: snap.state,
    allPassed: snap.summary.allPassed,
    readyToStart: snap.readyToStart,
    updatedAtMs: finiteOrNull(snap.updatedAtMs),
    elapsedMs: finiteOrNull(snap.elapsedMs),
    maxPoseDeviationM: finiteOrNull(snap.maxPoseDeviationM),
    minSafetyClearanceM: finiteOrNull(snap.minSafetyClearanceM),
    minRobotClearanceM: finiteOrNull(snap.minRobotClearanceM),
    failureReasons: snap.blockingIssues
      .filter((issue) => issue.severity === 'critical')
      .map((issue) => issue.message),
    robots: snap.robots.map((r) => ({
      robot: r.robot,
      status: r.status,
      staticPosePassed: r.staticPosePassed,
      dynamicLoopPassed: r.dynamicLoopPassed,
      returnedToStart: r.returnedToStart,
      startPoseErrorM: finiteOrNull(r.metrics.startPoseErrorM),
      maxOdometryDriftM: finiteOrNull(r.metrics.maxOdometryDriftM),
      minSafetyClearanceM: finiteOrNull(r.minSafetyClearanceM),
      minRobotClearanceM: finiteOrNull(r.minRobotClearanceM),
      zoneViolations: Math.max(0, Math.round(r.zoneViolations)),
      failureReasons: [...r.failureReasons],
      warnings: [...r.warnings],
    })),
  };
}

export interface UseDispatchEstopAuditOptions {
  activeRobots: number[];
  radarDispatch: Pick<RadarDispatchApi, 'snapshot' | 'routes'>;
  multiDsHubSnapshot: MultiDsHubSnapshot | null;
  perimeterSnapshot: PerimeterCheckSnapshot;
  footprintsByRobot: Map<number, RobotFootprint>;
  footprintMetaByRobot: Map<number, DiagRobotFootprintEntry>;
}

export function useDispatchEstopAudit({
  activeRobots,
  radarDispatch,
  multiDsHubSnapshot,
  perimeterSnapshot,
  footprintsByRobot,
  footprintMetaByRobot,
}: UseDispatchEstopAuditOptions): () => DiagPostShowExtensions {
  const dispatchAuditRef = useRef<{
    seenVisionRoutes: Set<string>;
    seenConflicts: Set<string>;
    seenPriorityCmds: Set<string>;
    seenResumedConflicts: Set<string>;
    seenTaskSwitches: Set<string>;
    prevYielding: Map<number, number>;
    prevSingleStopped: Set<number>;
    yieldHoldCount: number;
    totalYieldWaitMs: number;
    singleStopCount: number;
    recentEvents: DiagDispatchEventSummary[];
  }>({
    seenVisionRoutes: new Set(),
    seenConflicts: new Set(),
    seenPriorityCmds: new Set(),
    seenResumedConflicts: new Set(),
    seenTaskSwitches: new Set(),
    prevYielding: new Map(),
    prevSingleStopped: new Set(),
    yieldHoldCount: 0,
    totalYieldWaitMs: 0,
    singleStopCount: 0,
    recentEvents: [],
  });
  const estopAuditRef = useRef<DiagEstopAuditRecord[]>([]);
  const estopAuditSeenRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    const audit = dispatchAuditRef.current;
    const nowMs = Date.now();
    const pushEv = (ev: DiagDispatchEventSummary): void => {
      audit.recentEvents.push(ev);
      if (audit.recentEvents.length > 24) audit.recentEvents.shift();
    };

    for (const rt of radarDispatch.routes) {
      if (rt.source === 'vision_reroute' && rt.visionRoute) {
        const key = `${rt.robot}:${rt.visionRoute.routeId}:${rt.visionRoute.revision}`;
        if (!audit.seenVisionRoutes.has(key)) {
          audit.seenVisionRoutes.add(key);
        }
      } else if (rt.source === 'task_switch') {
        const snapBot = radarDispatch.snapshot.robots.find((b) => b.robot === rt.robot);
        const key = `${rt.robot}:${snapBot?.currentTaskId ?? 'switched'}`;
        if (!audit.seenTaskSwitches.has(key)) {
          audit.seenTaskSwitches.add(key);
          pushEv({
            atMs: nowMs,
            kind: 'task_switched',
            robots: [rt.robot],
            detail: snapBot?.currentTaskLabel ?? '切换任务',
          });
        }
      }
    }

    for (const c of radarDispatch.snapshot.activeConflicts) {
      if (!audit.seenConflicts.has(c.conflictId)) {
        audit.seenConflicts.add(c.conflictId);
        pushEv({
          atMs: c.predictedAtMs || nowMs,
          kind: 'conflict_predicted',
          robots: [...c.robots],
          conflictId: c.conflictId,
          detail: `ETA ${c.etaS.toFixed(1)}s (${c.severity})`,
        });
      }
    }

    for (const dState of radarDispatch.snapshot.activeDispatches) {
      if (dState.decidedByCommandId && !audit.seenPriorityCmds.has(dState.decidedByCommandId)) {
        audit.seenPriorityCmds.add(dState.decidedByCommandId);
        pushEv({
          atMs: dState.updatedAtMs || nowMs,
          kind: 'priority_assigned',
          robots: [...dState.robots],
          conflictId: dState.conflictId,
          detail: dState.priorityRobot ? `先行 #${dState.priorityRobot}` : null,
        });
      }
      if (dState.phase === 'resumed' && !audit.seenResumedConflicts.has(dState.conflictId)) {
        audit.seenResumedConflicts.add(dState.conflictId);
        pushEv({
          atMs: dState.updatedAtMs || nowMs,
          kind: 'yield_resumed',
          robots: [...dState.robots],
          conflictId: dState.conflictId,
          detail: '前车通过后自动续行',
        });
      }
    }

    const activeYielding = new Set<number>();
    const activeSingleStopped = new Set<number>();
    for (const rb of radarDispatch.snapshot.robots) {
      const mode = rb.yieldState?.mode;
      const isYielding = mode === 'yielding_stopped' || mode === 'yielding_decelerate';
      if (isYielding) {
        activeYielding.add(rb.robot);
        if (!audit.prevYielding.has(rb.robot)) {
          audit.prevYielding.set(rb.robot, nowMs);
          audit.yieldHoldCount += 1;
          pushEv({
            atMs: nowMs,
            kind: 'yield_hold',
            robots: [rb.robot],
            conflictId: rb.yieldState?.conflictId ?? null,
            detail: mode,
          });
        }
      }
      if (rb.singleStopped || mode === 'single_stopped') {
        activeSingleStopped.add(rb.robot);
        if (!audit.prevSingleStopped.has(rb.robot)) {
          audit.prevSingleStopped.add(rb.robot);
          audit.singleStopCount += 1;
          pushEv({
            atMs: nowMs,
            kind: 'single_stop',
            robots: [rb.robot],
            detail: '单机停止',
          });
        }
      }
    }
    for (const [robotId, startedMs] of [...audit.prevYielding.entries()]) {
      if (!activeYielding.has(robotId)) {
        audit.totalYieldWaitMs += Math.max(0, nowMs - startedMs);
        audit.prevYielding.delete(robotId);
      }
    }
    audit.prevSingleStopped = activeSingleStopped;
  }, [radarDispatch.snapshot, radarDispatch.routes]);

  useEffect(() => {
    const appendAudit = (rec: DiagEstopAuditRecord): void => {
      const key = `${rec.requestId ?? ''}|${rec.triggeredAtMs}|${rec.sourceTerminalId}|${rec.sourceRole}`;
      if (estopAuditSeenRef.current.has(key)) return;
      estopAuditSeenRef.current.add(key);
      estopAuditRef.current.push({
        ...rec,
        seq: estopAuditRef.current.length + 1,
        autoResumeAllowed: false,
      });
    };

    const snapLast = radarDispatch.snapshot.estop.lastTriggeredBy;
    if (snapLast) {
      appendAudit({
        seq: snapLast.seq,
        requestId: snapLast.requestId,
        triggeredAtMs: snapLast.triggeredAtMs,
        masterReceivedAtMs: snapLast.masterReceivedAtMs,
        sourceTerminalId: snapLast.sourceTerminalId,
        sourceRole: snapLast.sourceRole,
        sourceDisplayName: snapLast.sourceDisplayName ?? null,
        reason: snapLast.reason,
        affectedTeams: [...radarDispatch.snapshot.estop.latchedTeams],
        autoResumeAllowed: false,
      });
    }

    const hubLast = multiDsHubSnapshot?.safety.lastEstopBy;
    if (hubLast) {
      appendAudit({
        seq: hubLast.seq,
        requestId: hubLast.requestId,
        triggeredAtMs: hubLast.triggeredAtMs,
        masterReceivedAtMs: hubLast.atMs,
        sourceTerminalId: hubLast.terminalId,
        sourceRole: hubLast.role,
        sourceDisplayName: hubLast.label,
        reason: hubLast.reason,
        affectedTeams: [...(multiDsHubSnapshot?.safety.estopLatchedTeams ?? activeRobots)],
        autoResumeAllowed: false,
      });
    }
  }, [radarDispatch.snapshot.estop, multiDsHubSnapshot, activeRobots]);

  return useCallback((): DiagPostShowExtensions => {
    const audit = dispatchAuditRef.current;
    const nowMs = Date.now();
    let ongoingWaitMs = 0;
    for (const startedMs of audit.prevYielding.values()) {
      ongoingWaitMs += Math.max(0, nowMs - startedMs);
    }

    const teamsAll = new Set<number>(activeRobots);
    for (const team of footprintsByRobot.keys()) teamsAll.add(team);
    for (const team of footprintMetaByRobot.keys()) teamsAll.add(team);

    const robotFootprints: DiagRobotFootprintEntry[] = [...teamsAll]
      .sort((a, b) => a - b)
      .map((team) => {
        const meta = footprintMetaByRobot.get(team);
        if (meta) return meta;
        const fp = footprintsByRobot.get(team);
        if (fp) {
          return {
            robot: team,
            lengthM: fp.lengthM,
            widthM: fp.widthM,
            bumperOffsetM: null,
            source: 'robot-profile',
            sourceDetail: 'persisted-footprint',
            holonomic: null,
          };
        }
        return {
          robot: team,
          lengthM: DEFAULT_FOOTPRINT.lengthM,
          widthM: DEFAULT_FOOTPRINT.widthM,
          bumperOffsetM: null,
          source: 'default',
          sourceDetail: 'default-footprint',
          holonomic: null,
        };
      });

    const dispatchSummary: DiagDispatchSummary = {
      visionRerouteCount: audit.seenVisionRoutes.size,
      conflictPredictionCount: audit.seenConflicts.size,
      activeConflictCount: radarDispatch.snapshot.activeConflicts.length,
      yieldHoldCount: audit.yieldHoldCount,
      totalYieldWaitMs: audit.totalYieldWaitMs + ongoingWaitMs,
      priorityAssignedCount: audit.seenPriorityCmds.size,
      autoResumedCount: audit.seenResumedConflicts.size,
      taskSwitchCount: audit.seenTaskSwitches.size,
      singleStopCount: audit.singleStopCount,
      recentEvents: [...audit.recentEvents],
    };

    return {
      perimeterVerification: mapPerimeterSnapshotToDiag(perimeterSnapshot),
      robotFootprints,
      dispatchSummary,
      estopAudit: [...estopAuditRef.current],
    };
  }, [
    activeRobots,
    footprintsByRobot,
    footprintMetaByRobot,
    perimeterSnapshot,
    radarDispatch.snapshot.activeConflicts.length,
  ]);
}
