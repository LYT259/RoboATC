/**
 * buildAppAiContext —— 组装暗发布 AI 助手上下文（保留 AI 功能完整接线，不触碰 UI 开关）。
 */
import type { FormationKind, Show } from '@roboatc/field-model';
import type { MultiDsRobotStatus } from '@roboatc/show-protocol';
import { formatRobotExportId, formatRobotLabel } from '../robotLabel';
import type { PathEditor } from '../usePathEditor';
import type { RobotState } from '../useRobots';
import type { PfCheck } from '../PreflightPanel';
import type { Strings } from '../ui-strings';
import { downloadBlob } from './exportHelpers';
import type { AppAiContext } from './AppModalsSection';

export interface BuildAppAiContextParams {
  S: Strings;
  showPhase: 'idle' | 'running' | 'held';
  showMode: boolean;
  activeShow: Show;
  editor: PathEditor;
  editorPaths: Map<number, Show['paths'][number]>;
  robots: RobotState[];
  dsMap: Map<number, MultiDsRobotStatus>;
  preflightChecks: PfCheck[];
  perimeterReady: boolean;
  executeGoHome: () => { ok: boolean; message: string };
}

export function buildAppAiContext({
  S,
  showPhase,
  showMode,
  activeShow,
  editor,
  editorPaths,
  robots,
  dsMap,
  preflightChecks,
  perimeterReady,
  executeGoHome,
}: BuildAppAiContextParams): AppAiContext {
  return {
    showPhase,
    showMode,
    onModifyPath: (robot: number, idx: number, xM: number, yM: number): string | null => {
      editor.selectRobot(robot);
      editor.selectWaypoint(idx);
      editor.moveWaypoint(xM, yM);
      return null;
    },
    onQueryState: (): string =>
      `${S.wsPaths}: ${activeShow.paths.length}, ${(activeShow.durationShowUs / 1e6).toFixed(0)}s, ${S.pfViolations(editor.violations.length)}, obstacles=${editor.obstacleViolations.length}`,
    onQueryRobot: (robot: number): string => {
      const r = robots.find((x) => x.robot === robot);
      if (!r) return `#${robot} not in active fleet`;
      const ds = dsMap.get(robot);
      return `#${formatRobotLabel(robot)}: live=${r.live}, DS=${ds?.state ?? '?'}, batt=${ds?.batteryVolts?.toFixed(1) ?? '?'}V, RTT=${r.rttMs}ms, hw=${r.hardware?.rioModel ?? '?'}, pose=(${r.pose?.xM.toFixed(2)}, ${r.pose?.yM.toFixed(2)})`;
    },
    onExportPath: (robot: number, fmt: string): string | null => {
      const sel = editorPaths.get(robot);
      if (!sel) return 'Path not found';
      void import('../pathExport').then(({ toChoreoTraj, toGhostAuto, toPathPlannerPath }) => {
        const content =
          fmt === 'choreo'
            ? toChoreoTraj(sel)
            : fmt === 'ghostauto'
              ? toGhostAuto(sel)
              : toPathPlannerPath(sel);
        downloadBlob(
          new Blob([content], { type: 'application/json' }),
          `${formatRobotExportId(robot)}.${fmt === 'choreo' ? 'traj' : fmt === 'ghostauto' ? 'ghostauto' : 'path'}`,
        );
      });
      return null;
    },
    onCheckCollision: (): string => {
      const vs = editor.violations;
      if (vs.length === 0) return S.edNoViolation;
      return vs
        .map((v) => `R${formatRobotLabel(v.a)}↔R${formatRobotLabel(v.b)} ${v.minSepM.toFixed(2)}m (<1.05m)`)
        .join('\n');
    },
    onGenerateFormation: (kind: string, durationS: number): string | null => {
      if (!['wave', 'line', 'circle', 'vee', 'fan'].includes(kind)) return `Unknown formation ${kind}`;
      editor.applyFormation(kind as FormationKind, durationS);
      return `${kind} (${durationS}s)`;
    },
    onGoHome: (): string | null => executeGoHome().message,
    onPreflight: (): string => {
      const fails = preflightChecks.filter((c) => c.state === 'fail');
      if (fails.length === 0 && perimeterReady) return S.pfGateReady;
      return fails.map((c) => (c.detail ? `${c.label}: ${c.detail}` : c.label)).join('\n') || S.pfGateBlocked;
    },
    onSmoothPath: (robot: number): string | null => {
      const sel = editorPaths.get(robot);
      if (!sel) return 'Path not found';
      editor.smoothAll();
      return S.edSmooth;
    },
    workspaceSummary: {
      pathCount: activeShow.paths.length,
      totalWaypoints: activeShow.paths.reduce((s, p) => s + p.waypoints.length, 0),
      violations: editor.violations.length,
      showDuration: activeShow.durationShowUs / 1e6,
      robotList: activeShow.paths.map((p) => p.robot),
    },
  };
}
