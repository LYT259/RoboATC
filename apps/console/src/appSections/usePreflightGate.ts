/**
 * usePreflightGate —— 统一计算开演预检清单、硬安全阻断原因、编排本地预演幽灵与实时偏差。
 */
import { useMemo } from 'react';
import {
  minSeparationFromPositions,
  poseOnPathAt,
  type FieldMap,
  type Show,
} from '@roboatc/field-model';
import type { MultiDsRobotStatus } from '@roboatc/show-protocol';
import { fieldDisplayName } from '../fieldName';
import { buildPreflight, type PfCheck } from '../PreflightPanel';
import type { PathEditor } from '../usePathEditor';
import type { RobotState } from '../useRobots';
import type { PerimeterVerificationApi } from '../usePerimeterVerification';
import type { LadderLevel } from '../useLadder';
import type { Strings } from '../ui-strings';
import type { PreviewGhost } from './EditorWorkspaceSection';

export interface UsePreflightGateOptions {
  S: Strings;
  editMode: boolean;
  previewTS: number;
  showPhase: 'idle' | 'running' | 'held';
  tShowSeconds: number;
  activeShow: Show;
  editorPaths: Map<number, Show['paths'][number]>;
  editor: PathEditor;
  fieldMap: FieldMap;
  robots: RobotState[];
  dsMap: Map<number, MultiDsRobotStatus>;
  multiDsConnected: boolean;
  realHardwareConnected: boolean;
  activeRobots: number[];
  recording: boolean;
  pendingLines: number;
  exported: boolean;
  diskFreeGb: number | null;
  ladder: LadderLevel;
  fourIssues: string[];
  perimeter: PerimeterVerificationApi;
  perimeterReady: boolean;
}

export interface PreflightGateState {
  previewGhosts: PreviewGhost[];
  previewSepM: number;
  maxDevM: { robot: number; m: number } | null;
  preflightChecks: PfCheck[];
  startHardReasons: string[];
  startBlockedByPreflight: boolean;
  checksBadgeBlocked: boolean;
}

export function usePreflightGate({
  S,
  editMode,
  previewTS,
  showPhase,
  tShowSeconds,
  activeShow,
  editorPaths,
  editor,
  fieldMap,
  robots,
  dsMap,
  multiDsConnected,
  realHardwareConnected,
  activeRobots,
  recording,
  pendingLines,
  exported,
  diskFreeGb,
  ladder,
  fourIssues,
  perimeter,
  perimeterReady,
}: UsePreflightGateOptions): PreflightGateState {
  const previewGhosts = useMemo<PreviewGhost[]>(() => {
    if (!editMode) return [];
    return activeShow.paths
      .map((p) => {
        const pose = poseOnPathAt(p, previewTS * 1e6);
        return pose ? { robot: p.robot, xM: pose.x, yM: pose.y, headingRad: pose.heading } : null;
      })
      .filter((g): g is PreviewGhost => g !== null);
  }, [editMode, activeShow.paths, previewTS]);

  const previewSepM = useMemo(() => {
    if (!editMode || previewGhosts.length < 2) return Number.POSITIVE_INFINITY;
    return minSeparationFromPositions(new Map(previewGhosts.map((g) => [g.robot, { x: g.xM, y: g.yM }])));
  }, [editMode, previewGhosts]);

  const maxDevM = useMemo(() => {
    if (showPhase === 'idle') return null;
    return robots.reduce<{ robot: number; m: number } | null>((worst, r) => {
      if (!r.pose) return worst;
      const path = editorPaths.get(r.robot);
      if (!path) return worst;
      const planned = poseOnPathAt(path, tShowSeconds * 1e6);
      if (!planned) return worst;
      const dist = Math.hypot(r.pose.xM - planned.x, r.pose.yM - planned.y);
      return !worst || dist > worst.m ? { robot: r.robot, m: dist } : worst;
    }, null);
  }, [showPhase, robots, editorPaths, tShowSeconds]);

  const atStartCount = useMemo(
    () =>
      robots.filter((r) => {
        if (!r.pose) return false;
        const path = editorPaths.get(r.robot);
        if (!path || path.waypoints.length === 0) return false;
        const wp = path.waypoints[0]!;
        return Math.hypot(r.pose.xM - wp.xM, r.pose.yM - wp.yM) <= 0.15;
      }).length,
    [robots, editorPaths],
  );

  const preflightChecks = useMemo(
    () =>
      buildPreflight({
        S,
        multiDsConnected,
        robots,
        dsMap,
        fieldName: fieldDisplayName(S, fieldMap),
        show: activeShow,
        violations: editor.violations.length,
        recording,
        pendingLines,
        exported,
        diskFreeGb: diskFreeGb ?? undefined,
        robotsAtStart: atStartCount,
        ladderLevel: ladder,
        fourElementIssues: fourIssues,
        perimeterSnapshot: perimeter.snapshot,
        perimeterSummary: perimeter.summary,
        activeTeams: activeRobots,
      }),
    [
      S,
      multiDsConnected,
      robots,
      dsMap,
      fieldMap,
      activeShow,
      editor.violations.length,
      recording,
      pendingLines,
      exported,
      diskFreeGb,
      atStartCount,
      ladder,
      fourIssues,
      perimeter.snapshot,
      perimeter.summary,
      activeRobots,
    ],
  );

  const criticalLowBattery = useMemo(() => {
    for (const r of robots) {
      const ds = dsMap.get(r.robot);
      if (ds?.linked && Number.isFinite(ds.batteryVolts) && ds.batteryVolts < 11.0) return true;
    }
    return false;
  }, [robots, dsMap]);

  const startHardReasons = useMemo(() => {
    const reasons: string[] = [];
    if (editor.violations.length > 0) {
      reasons.push(S.pfViolations(editor.violations.length));
    }
    if (editor.obstacleViolations.length > 0) {
      reasons.push(S.obClearance(editor.obstacleViolations[0]!.clearanceM));
    }
    if (fourIssues.length > 0) {
      reasons.push(S.pfFourMissing(fourIssues.length));
    }
    if (criticalLowBattery) {
      reasons.push(S.pfBattery);
    }
    if (diskFreeGb != null && diskFreeGb < 1) {
      reasons.push(S.pfDisk(diskFreeGb));
    }
    if (realHardwareConnected && !multiDsConnected) {
      reasons.push(S.pfMultiDs);
    }
    return reasons;
  }, [
    editor.violations.length,
    editor.obstacleViolations,
    fourIssues.length,
    criticalLowBattery,
    diskFreeGb,
    realHardwareConnected,
    multiDsConnected,
    S,
  ]);

  const startBlockedByPreflight = startHardReasons.length > 0;
  const checksBadgeBlocked =
    !perimeterReady || startBlockedByPreflight || preflightChecks.some((c) => c.state === 'fail');

  return {
    previewGhosts,
    previewSepM,
    maxDevM,
    preflightChecks,
    startHardReasons,
    startBlockedByPreflight,
    checksBadgeBlocked,
  };
}
