/**
 * usePathEditor —— 多机路径编辑器状态（Phase 3 第一块：编辑画布与数据模型闭环）。
 *
 * - 拖拽期间 300ms debounce 持久化、100ms 节流碰撞检测；
 * - 全部状态与撤销/重做历史由纯 `pathEditorReducer` 原子更新，StrictMode 下 100% 准确；
 * - 支持可选真实含保险杠外廓 `footprintsByRobot`（向后兼容旧签名）；
 * - 提供 `buildGoHomePaths(...)` 纯函数生成安全低速回位轨迹。
 */
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import {
  DEFAULT_FOOTPRINT,
  createDemoShow,
  createFormationShow,
  standbyFormation,
  distToObstacle,
  minObstacleClearanceM,
  obbIntersects,
  poseOnPathAt,
  poseToOBB,
  smoothPath,
  minSeparationM,
  SAFETY_MIN_SEPARATION_M,
  type FormationKind,
  type RobotFootprint,
  type RobotShowPath,
  type Show,
  type StageObstacle,
  type Waypoint,
  type WaypointEvent,
} from '@roboatc/field-model';
import { simTopology, type RobotId } from '@roboatc/show-protocol';

export type FootprintsLookup =
  | ReadonlyMap<RobotId, RobotFootprint>
  | Readonly<Record<number, RobotFootprint>>
  | null
  | undefined;

export interface PathEditorOptions {
  footprintsByRobot?: FootprintsLookup;
}

export interface EditorState {
  show: Show;
  selectedRobot: RobotId;
  selectedWaypoint: number | null;
  violations: Array<{ a: RobotId; b: RobotId; minSepM: number }>;
  obstacles: StageObstacle[];
  obstacleViolations: Array<{ robot: RobotId; obstacle: string; clearanceM: number }>;
}

export interface PathEditor extends EditorState {
  selectRobot: (robot: RobotId) => void;
  selectWaypoint: (index: number | null) => void;
  moveWaypoint: (xM: number, yM: number) => void;
  insertWaypoint: (afterIndex: number) => void;
  deleteWaypoint: (index: number) => void;
  updateWaypointTime: (robot: RobotId, index: number, tShowUs: number) => void;
  updateWaypointHeading: (robot: RobotId, index: number, headingRad: number) => void;
  setWaypointEvent: (robot: RobotId, index: number, event: WaypointEvent | null) => void;
  endDrag: () => void;
  undo: () => void;
  redo: () => void;
  canUndo: boolean;
  canRedo: boolean;
  applyFormation: (kind: FormationKind, durationS?: number) => void;
  smoothAll: () => void;
  toggleObstacle: (xM: number, yM: number) => void;
  setObstacles: (obstacles: StageObstacle[]) => void;
  loadDemo: () => void;
  syncRobots: (teams: RobotId[]) => void;
  importRobotPath: (path: RobotShowPath) => void;
  exportJson: () => string;
  loadJson: (json: string) => string | null;
}

export const HISTORY_CAP = 50;
export const AUTOSAVE_KEY = 'roboatc.show.autosave';
export const AUTOSAVE_DEBOUNCE_MS = 300;
export const COLLISION_DRAG_THROTTLE_MS = 100;

export function resolveRobotFootprint(
  robot: RobotId,
  footprintsByRobot?: FootprintsLookup,
): RobotFootprint {
  if (!footprintsByRobot) return DEFAULT_FOOTPRINT;
  const raw =
    footprintsByRobot instanceof Map
      ? footprintsByRobot.get(robot)
      : (footprintsByRobot as Record<number, RobotFootprint>)[robot];
  return raw && raw.lengthM > 0.1 && raw.widthM > 0.1 ? raw : DEFAULT_FOOTPRINT;
}

export function obbPathsCollideWithFootprints(
  a: RobotShowPath,
  b: RobotShowPath,
  fpA: RobotFootprint = DEFAULT_FOOTPRINT,
  fpB: RobotFootprint = DEFAULT_FOOTPRINT,
  sampleIntervalS = 0.04,
): boolean {
  const t0 = Math.max(a.waypoints[0]?.tShowUs ?? 0, b.waypoints[0]?.tShowUs ?? 0);
  const t1 = Math.max(
    a.waypoints[a.waypoints.length - 1]?.tShowUs ?? 0,
    b.waypoints[b.waypoints.length - 1]?.tShowUs ?? 0,
  );
  const stepUs = Math.max(10_000, Math.round(sampleIntervalS * 1e6));
  const hitAt = (t: number): boolean => {
    const pa = poseOnPathAt(a, t);
    const pb = poseOnPathAt(b, t);
    return Boolean(
      pa && pb && obbIntersects(
        poseToOBB(pa.x, pa.y, pa.heading, fpA.lengthM, fpA.widthM),
        poseToOBB(pb.x, pb.y, pb.heading, fpB.lengthM, fpB.widthM),
      ),
    );
  };
  for (let t = t0; t <= t1; t += stepUs) {
    if (hitAt(t)) return true;
  }
  return hitAt(t1);
}

export function computePathViolations(
  show: Show,
  footprintsByRobot?: FootprintsLookup,
): Array<{ a: RobotId; b: RobotId; minSepM: number }> {
  const out: Array<{ a: RobotId; b: RobotId; minSepM: number }> = [];
  for (let i = 0; i < show.paths.length; i++) {
    const pa = show.paths[i]!;
    const fpA = resolveRobotFootprint(pa.robot, footprintsByRobot);
    for (let j = i + 1; j < show.paths.length; j++) {
      const pb = show.paths[j]!;
      const fpB = resolveRobotFootprint(pb.robot, footprintsByRobot);
      const sep = minSeparationM(pa, pb);
      if (sep < SAFETY_MIN_SEPARATION_M || obbPathsCollideWithFootprints(pa, pb, fpA, fpB)) {
        out.push({ a: pa.robot, b: pb.robot, minSepM: sep });
      }
    }
  }
  return out;
}

export function computeObstacleViolations(
  show: Show,
  obstacles: readonly StageObstacle[],
  footprintsByRobot?: FootprintsLookup,
): Array<{ robot: RobotId; obstacle: string; clearanceM: number }> {
  if (obstacles.length === 0) return [];
  const out: Array<{ robot: RobotId; obstacle: string; clearanceM: number }> = [];
  for (const path of show.paths) {
    const fp = resolveRobotFootprint(path.robot, footprintsByRobot);
    const radius = Math.hypot(fp.lengthM, fp.widthM) / 2;
    for (const ob of obstacles) {
      const c = minObstacleClearanceM(path, ob);
      if (c < radius) out.push({ robot: path.robot, obstacle: ob.label ?? ob.id, clearanceM: c });
    }
  }
  return out;
}

export interface GoHomeRobotPose {
  robot: RobotId;
  xM: number;
  yM: number;
  headingRad: number;
}

export interface GoHomeOptions {
  speedMps?: number;
  turnRateRadPerS?: number;
  minDurationS?: number;
  syncArrival?: boolean;
  geofence?: { widthM: number; depthM: number } | null;
  obstacles?: readonly StageObstacle[];
  footprintsByRobot?: FootprintsLookup;
  arrivalToleranceM?: number;
  headingToleranceRad?: number;
  showId?: string;
}

export interface GoHomePlan {
  show: Show;
  safe: boolean;
  durationS: number;
  distancesByRobot: Map<RobotId, number>;
  violations: Array<{ a: RobotId; b: RobotId; minSepM: number }>;
  obstacleViolations: Array<{ robot: RobotId; obstacle: string; clearanceM: number }>;
  geofenceViolations: Array<{ robot: RobotId; xM: number; yM: number }>;
}

const clampF = (v: number | undefined, fb: number, lo: number, hi: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : fb;

/** 基于目标 Show 起点与当前位姿生成低速安全回位轨迹（含双机/障碍/围栏 fail-closed 校验） */
export function buildGoHomePaths(
  targetShow: Show,
  currentPoses:
    | ReadonlyMap<RobotId, { xM: number; yM: number; headingRad: number }>
    | readonly GoHomeRobotPose[],
  options: GoHomeOptions = {},
): GoHomePlan {
  const speed = clampF(options.speedMps, 0.5, 0.1, 1.5);
  const turnRate = clampF(options.turnRateRadPerS, 0.8, 0.2, 2.0);
  const minDur = clampF(options.minDurationS, 2.0, 0.5, 60);
  const sync = options.syncArrival ?? true;
  const tolM = clampF(options.arrivalToleranceM, 0.05, 0, 1);
  const tolRad = clampF(options.headingToleranceRad, 0.08, 0, Math.PI);

  const poseMap = new Map<RobotId, { xM: number; yM: number; headingRad: number }>();
  if (Array.isArray(currentPoses)) {
    for (const p of currentPoses) {
      if (Number.isFinite(p.xM) && Number.isFinite(p.yM) && Number.isFinite(p.headingRad)) {
        poseMap.set(p.robot, { xM: p.xM, yM: p.yM, headingRad: p.headingRad });
      }
    }
  } else {
    for (const [r, p] of (currentPoses as ReadonlyMap<RobotId, { xM: number; yM: number; headingRad: number }>).entries()) {
      if (Number.isFinite(p.xM) && Number.isFinite(p.yM) && Number.isFinite(p.headingRad)) {
        poseMap.set(r, p);
      }
    }
  }

  const distancesByRobot = new Map<RobotId, number>();
  const items = targetShow.paths.flatMap((path) => {
    const h = path.waypoints[0];
    if (!h) return [];
    const cur = poseMap.get(path.robot) ?? h;
    const distM = Math.hypot(h.xM - cur.xM, h.yM - cur.yM);
    let dh = (h.headingRad - cur.headingRad) % (Math.PI * 2);
    if (dh > Math.PI) dh -= Math.PI * 2;
    if (dh < -Math.PI) dh += Math.PI * 2;
    const atHome = distM <= tolM && Math.abs(dh) <= tolRad;
    const travelS = atHome ? 0 : Math.max(minDur, distM / speed, Math.abs(dh) / turnRate);
    distancesByRobot.set(path.robot, distM);
    return [{ robot: path.robot, cur, home: h, travelS, atHome }];
  });

  const durUs = Math.round(items.reduce((m, e) => Math.max(m, e.travelS), minDur) * 1e6);
  const paths: RobotShowPath[] = items.map(({ robot, cur, home, travelS, atHome }) => {
    const w0: Waypoint = { xM: cur.xM, yM: cur.yM, headingRad: cur.headingRad, tShowUs: 0 };
    if (atHome) {
      return { robot, waypoints: [w0, { xM: home.xM, yM: home.yM, headingRad: home.headingRad, tShowUs: durUs }] };
    }
    const arriveUs = sync ? durUs : Math.min(durUs, Math.max(100_000, Math.round(travelS * 1e6)));
    const wps: Waypoint[] = [w0, { xM: home.xM, yM: home.yM, headingRad: home.headingRad, tShowUs: arriveUs }];
    if (!sync && arriveUs < durUs) {
      wps.push({ xM: home.xM, yM: home.yM, headingRad: home.headingRad, tShowUs: durUs });
    }
    return { robot, waypoints: wps };
  });

  const show: Show = {
    id: options.showId ?? 'go-home',
    paths,
    durationShowUs: durUs,
    ...(targetShow.stageZones ? { stageZones: targetShow.stageZones } : {}),
  };
  const violations = computePathViolations(show, options.footprintsByRobot);
  const obstacleViolations = options.obstacles?.length
    ? computeObstacleViolations(show, options.obstacles, options.footprintsByRobot)
    : [];
  const geofenceViolations: Array<{ robot: RobotId; xM: number; yM: number }> = [];
  const gf = options.geofence;
  if (gf && gf.widthM > 0 && gf.depthM > 0) {
    const hw = gf.widthM / 2 + 1e-6;
    const hd = gf.depthM / 2 + 1e-6;
    for (const p of paths) {
      const bad = p.waypoints.find((w) => Math.abs(w.xM) > hw || Math.abs(w.yM) > hd);
      if (bad) geofenceViolations.push({ robot: p.robot, xM: bad.xM, yM: bad.yM });
    }
  }
  return {
    show,
    safe: violations.length === 0 && obstacleViolations.length === 0 && geofenceViolations.length === 0,
    durationS: durUs / 1e6,
    distancesByRobot,
    violations,
    obstacleViolations,
    geofenceViolations,
  };
}

function standbyPath(
  s: { robot: RobotId; xM: number; yM: number; headingRad: number },
  durUs: number,
): RobotShowPath {
  return {
    robot: s.robot,
    waypoints: [
      { xM: s.xM, yM: s.yM, headingRad: s.headingRad, tShowUs: 0 },
      { xM: s.xM, yM: s.yM, headingRad: s.headingRad, tShowUs: durUs },
    ],
  };
}

function emptyShow(teams: RobotId[]): Show {
  const DUR = 60_000_000;
  return { id: 'empty', paths: standbyFormation(teams).map((s) => standbyPath(s, DUR)), durationShowUs: DUR };
}

function loadAutosave(): Show | null {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(AUTOSAVE_KEY) : null;
    if (!raw) return null;
    const v = JSON.parse(raw) as Show;
    if (!Array.isArray(v.paths) || v.paths.length === 0) return null;
    return v.paths.every((p) => Array.isArray(p.waypoints) && p.waypoints.length >= 2) ? v : null;
  } catch {
    return null;
  }
}

export function scaleShowToDuration(show: Show, durationS: number): Show {
  const targetUs = Math.round((Number.isFinite(durationS) && durationS > 0 ? durationS : 60) * 1e6);
  const actualUs =
    show.durationShowUs > 0
      ? show.durationShowUs
      : Math.max(1, ...show.paths.map((p) => p.waypoints[p.waypoints.length - 1]?.tShowUs ?? 0));
  if (actualUs === targetUs) return show;
  const k = targetUs / actualUs;
  return {
    ...show,
    paths: show.paths.map((p) => ({
      ...p,
      waypoints: p.waypoints.map((w) => ({ ...w, tShowUs: Math.round(w.tShowUs * k) })),
    })),
    durationShowUs: targetUs,
  };
}

export interface PathEditorCoreState {
  show: Show;
  selectedRobot: RobotId;
  selectedWaypoint: number | null;
  undoStack: Show[];
  redoStack: Show[];
  dragOpen: boolean;
  obstacles: StageObstacle[];
  persistMode: 'idle' | 'debounced' | 'immediate';
  revision: number;
}

export type PathEditorAction =
  | { type: 'SELECT_ROBOT'; robot: RobotId }
  | { type: 'SELECT_WAYPOINT'; index: number | null }
  | { type: 'MOVE_WAYPOINT'; xM: number; yM: number }
  | { type: 'INSERT_WAYPOINT'; afterIndex: number }
  | { type: 'DELETE_WAYPOINT'; index: number }
  | { type: 'UPDATE_WAYPOINT_TIME'; robot: RobotId; index: number; tShowUs: number }
  | { type: 'UPDATE_WAYPOINT_HEADING'; robot: RobotId; index: number; headingRad: number }
  | { type: 'SET_WAYPOINT_EVENT'; robot: RobotId; index: number; event: WaypointEvent | null }
  | { type: 'END_DRAG' }
  | { type: 'UNDO' }
  | { type: 'REDO' }
  | { type: 'APPLY_FORMATION'; kind: FormationKind; durationS: number }
  | { type: 'SMOOTH_ALL' }
  | { type: 'TOGGLE_OBSTACLE'; xM: number; yM: number }
  | { type: 'SET_OBSTACLES'; obstacles: StageObstacle[] }
  | { type: 'LOAD_DEMO' }
  | { type: 'SYNC_ROBOTS'; teams: RobotId[] }
  | { type: 'IMPORT_ROBOT_PATH'; path: RobotShowPath }
  | { type: 'LOAD_SHOW'; show: Show };

const pushSnap = (stack: Show[], prev: Show): Show[] => [...stack.slice(-(HISTORY_CAP - 1)), prev];

const mapWps = (show: Show, robot: RobotId, fn: (wps: Waypoint[]) => Waypoint[]): Show => ({
  ...show,
  paths: show.paths.map((p) => (p.robot === robot ? { ...p, waypoints: fn(p.waypoints) } : p)),
});

const resetUndoMeta = {
  selectedWaypoint: null as number | null,
  dragOpen: false,
  persistMode: 'immediate' as const,
};

const commitShow = (
  s: PathEditorCoreState,
  show: Show,
  patch?: Partial<PathEditorCoreState>,
): PathEditorCoreState => ({
  ...s,
  show,
  undoStack: pushSnap(s.undoStack, s.show),
  redoStack: [],
  dragOpen: false,
  persistMode: 'immediate',
  revision: s.revision + 1,
  ...patch,
});

const dragShow = (s: PathEditorCoreState, show: Show): PathEditorCoreState => ({
  ...s,
  show,
  undoStack: s.dragOpen ? s.undoStack : pushSnap(s.undoStack, s.show),
  redoStack: s.dragOpen ? s.redoStack : [],
  dragOpen: true,
  persistMode: 'debounced',
  revision: s.revision + 1,
});

export function createInitialEditorState(activeTeams: RobotId[], initialShow?: Show | null): PathEditorCoreState {
  const show = (initialShow !== undefined ? initialShow : loadAutosave()) ?? emptyShow(activeTeams);
  return {
    show,
    selectedRobot: activeTeams[0] ?? show.paths[0]?.robot ?? simTopology.teams()[0]!,
    selectedWaypoint: null,
    undoStack: [],
    redoStack: [],
    dragOpen: false,
    obstacles: [],
    persistMode: 'idle',
    revision: 0,
  };
}

const setWpAt = (show: Show, robot: RobotId, idx: number, patch: Partial<Waypoint>): Show =>
  mapWps(show, robot, (wps) => wps.map((wp, i) => (i === idx ? { ...wp, ...patch } : wp)));

export function pathEditorReducer(state: PathEditorCoreState, action: PathEditorAction): PathEditorCoreState {
  switch (action.type) {
    case 'SELECT_ROBOT':
      return state.selectedRobot === action.robot ? state : { ...state, selectedRobot: action.robot };
    case 'SELECT_WAYPOINT':
      return state.selectedWaypoint === action.index ? state : { ...state, selectedWaypoint: action.index };
    case 'MOVE_WAYPOINT':
      return state.selectedWaypoint === null
        ? state
        : dragShow(state, setWpAt(state.show, state.selectedRobot, state.selectedWaypoint, { xM: action.xM, yM: action.yM }));
    case 'INSERT_WAYPOINT': {
      const p = state.show.paths.find((x) => x.robot === state.selectedRobot);
      if (!p || action.afterIndex < 0 || action.afterIndex >= p.waypoints.length - 1) return state;
      const next = mapWps(state.show, state.selectedRobot, (wps) => {
        const a = wps[action.afterIndex]!;
        const b = wps[action.afterIndex + 1]!;
        const mid: Waypoint = {
          xM: (a.xM + b.xM) / 2,
          yM: (a.yM + b.yM) / 2,
          headingRad: a.headingRad,
          tShowUs: Math.round((a.tShowUs + b.tShowUs) / 2),
        };
        return [...wps.slice(0, action.afterIndex + 1), mid, ...wps.slice(action.afterIndex + 1)];
      });
      return commitShow(state, next, { selectedWaypoint: action.afterIndex + 1 });
    }
    case 'DELETE_WAYPOINT':
      return commitShow(
        state,
        mapWps(state.show, state.selectedRobot, (wps) => (wps.length <= 2 ? wps : wps.filter((_, i) => i !== action.index))),
        { selectedWaypoint: null },
      );
    case 'UPDATE_WAYPOINT_TIME':
      return dragShow(state, setWpAt(state.show, action.robot, action.index, { tShowUs: action.tShowUs }));
    case 'UPDATE_WAYPOINT_HEADING':
      return dragShow(state, setWpAt(state.show, action.robot, action.index, { headingRad: action.headingRad }));
    case 'SET_WAYPOINT_EVENT':
      return commitShow(state, setWpAt(state.show, action.robot, action.index, { event: action.event ?? undefined }));
    case 'END_DRAG':
      return state.dragOpen ? { ...state, dragOpen: false, persistMode: 'immediate', revision: state.revision + 1 } : state;
    case 'UNDO':
    case 'REDO': {
      const isU = action.type === 'UNDO';
      const src = isU ? state.undoStack : state.redoStack;
      if (!src.length) return state;
      const nextSrc = src.slice(0, -1);
      const nextDst = pushSnap(isU ? state.redoStack : state.undoStack, state.show);
      return {
        ...state,
        ...resetUndoMeta,
        show: src[src.length - 1]!,
        undoStack: isU ? nextSrc : nextDst,
        redoStack: isU ? nextDst : nextSrc,
        revision: state.revision + 1,
      };
    }
    case 'APPLY_FORMATION': {
      const dur = Number.isFinite(action.durationS) && action.durationS > 0 ? action.durationS : 60;
      const raw = createFormationShow(action.kind, state.show.paths.map((p) => p.robot), dur);
      return commitShow(state, scaleShowToDuration(raw, dur), { selectedWaypoint: null });
    }
    case 'SMOOTH_ALL':
      return commitShow(state, { ...state.show, paths: state.show.paths.map((p) => smoothPath(p)) }, { selectedWaypoint: null });
    case 'TOGGLE_OBSTACLE': {
      const hit = state.obstacles.find((o) => distToObstacle(o, action.xM, action.yM) === 0);
      return {
        ...state,
        obstacles: hit
          ? state.obstacles.filter((o) => o !== hit)
          : [...state.obstacles, { id: `ob-${Date.now()}`, xM: action.xM, yM: action.yM, widthM: 1, depthM: 1 }],
      };
    }
    case 'SET_OBSTACLES':
      return {
        ...state,
        obstacles: action.obstacles.filter(
          (o) =>
            o &&
            typeof o.id === 'string' &&
            Number.isFinite(o.xM) &&
            Number.isFinite(o.yM) &&
            Number.isFinite(o.widthM) &&
            o.widthM > 0 &&
            Number.isFinite(o.depthM) &&
            o.depthM > 0,
        ),
      };
    case 'LOAD_DEMO': {
      const teams = state.show.paths.map((p) => p.robot);
      return teams.length > 7 ? state : commitShow(state, createDemoShow(teams), { selectedWaypoint: null });
    }
    case 'SYNC_ROBOTS': {
      const { teams } = action;
      const prev = state.show;
      const kept = prev.paths.filter((p) => teams.includes(p.robot));
      const have = new Set(kept.map((p) => p.robot));
      const added = standbyFormation(teams)
        .filter((s) => !have.has(s.robot))
        .map((s) => standbyPath(s, prev.durationShowUs));
      const paths = [...kept, ...added].sort((a, b) => a.robot - b.robot);
      if (paths.length === prev.paths.length && paths.every((p, i) => p.robot === prev.paths[i]?.robot)) return state;
      return {
        ...state,
        ...resetUndoMeta,
        show: { ...prev, paths },
        undoStack: [],
        redoStack: [],
        selectedRobot: teams.includes(state.selectedRobot) ? state.selectedRobot : (teams[0] ?? state.selectedRobot),
        revision: state.revision + 1,
      };
    }
    case 'IMPORT_ROBOT_PATH': {
      const inc = action.path;
      if (!inc || !Array.isArray(inc.waypoints) || inc.waypoints.length < 2) return state;
      const lastT = inc.waypoints[inc.waypoints.length - 1]?.tShowUs ?? 0;
      const paths = [...state.show.paths.filter((p) => p.robot !== inc.robot), inc].sort((a, b) => a.robot - b.robot);
      return commitShow(
        state,
        { ...state.show, paths, durationShowUs: Math.max(state.show.durationShowUs, lastT) },
        { selectedRobot: inc.robot, selectedWaypoint: null },
      );
    }
    case 'LOAD_SHOW':
      return commitShow(state, action.show, { selectedWaypoint: null });
  }
}

export function usePathEditor(
  activeTeams: RobotId[],
  optionsOrFootprints?: PathEditorOptions | FootprintsLookup,
): PathEditor {
  const [state, dispatch] = useReducer(pathEditorReducer, activeTeams, (t) => createInitialEditorState(t));
  const footprintsByRobot: FootprintsLookup =
    optionsOrFootprints &&
    typeof optionsOrFootprints === 'object' &&
    !(optionsOrFootprints instanceof Map) &&
    'footprintsByRobot' in optionsOrFootprints
      ? (optionsOrFootprints as PathEditorOptions).footprintsByRobot
      : (optionsOrFootprints as FootprintsLookup);

  const showRef = useRef<Show>(state.show);
  showRef.current = state.show;

  // 拖拽期 100ms 节流碰撞检测；非拖拽态立即精确计算
  const [throttledShow, setThrottledShow] = useState<Show>(state.show);
  const lastColRef = useRef(0);
  useEffect(() => {
    const syncCol = (): void => { setThrottledShow(showRef.current); lastColRef.current = performance.now(); };
    const wait = state.dragOpen ? COLLISION_DRAG_THROTTLE_MS - (performance.now() - lastColRef.current) : 0;
    if (wait <= 0) { syncCol(); return; }
    const id = setTimeout(syncCol, wait);
    return () => clearTimeout(id);
  }, [state.show, state.dragOpen]);

  const checkShow = state.dragOpen ? throttledShow : state.show;
  const obstacleViolations = useMemo(
    () => computeObstacleViolations(checkShow, state.obstacles, footprintsByRobot),
    [checkShow, state.obstacles, footprintsByRobot],
  );
  const violations = useMemo(
    () => computePathViolations(checkShow, footprintsByRobot),
    [checkShow, footprintsByRobot],
  );

  // 高频拖拽 300ms debounce 写 localStorage；离散提交/松手/卸载立即落盘
  const pendingRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearSaveTimer = (): void => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };
  const saveNow = useCallback((target: Show): void => {
    pendingRef.current = false;
    try { localStorage.setItem(AUTOSAVE_KEY, JSON.stringify(target)); } catch { /* quota */ }
  }, []);

  useEffect(() => {
    if (state.persistMode === 'idle') {
      try { if (!localStorage.getItem(AUTOSAVE_KEY)) saveNow(state.show); } catch { /* ignore */ }
      return;
    }
    clearSaveTimer();
    if (state.persistMode === 'immediate') {
      saveNow(state.show);
      return;
    }
    pendingRef.current = true;
    timerRef.current = setTimeout(() => { timerRef.current = null; saveNow(showRef.current); }, AUTOSAVE_DEBOUNCE_MS);
  }, [state.show, state.persistMode, state.revision, saveNow]);

  useEffect(() => {
    const flush = (): void => { clearSaveTimer(); if (pendingRef.current) saveNow(showRef.current); };
    window.addEventListener('beforeunload', flush);
    return () => { window.removeEventListener('beforeunload', flush); flush(); };
  }, [saveNow]);

  const actions = useMemo(() => {
    const fire = (type: 'END_DRAG' | 'UNDO' | 'REDO' | 'SMOOTH_ALL' | 'LOAD_DEMO') => () => dispatch({ type });
    return {
      selectRobot: (robot: RobotId) => dispatch({ type: 'SELECT_ROBOT', robot }),
      selectWaypoint: (index: number | null) => dispatch({ type: 'SELECT_WAYPOINT', index }),
      moveWaypoint: (xM: number, yM: number) => dispatch({ type: 'MOVE_WAYPOINT', xM, yM }),
      insertWaypoint: (afterIndex: number) => dispatch({ type: 'INSERT_WAYPOINT', afterIndex }),
      deleteWaypoint: (index: number) => dispatch({ type: 'DELETE_WAYPOINT', index }),
      updateWaypointTime: (robot: RobotId, index: number, tShowUs: number) => dispatch({ type: 'UPDATE_WAYPOINT_TIME', robot, index, tShowUs }),
      updateWaypointHeading: (robot: RobotId, index: number, headingRad: number) => dispatch({ type: 'UPDATE_WAYPOINT_HEADING', robot, index, headingRad }),
      setWaypointEvent: (robot: RobotId, index: number, event: WaypointEvent | null) => dispatch({ type: 'SET_WAYPOINT_EVENT', robot, index, event }),
      endDrag: fire('END_DRAG'),
      undo: fire('UNDO'),
      redo: fire('REDO'),
      applyFormation: (kind: FormationKind, durationS = 60) => dispatch({ type: 'APPLY_FORMATION', kind, durationS }),
      smoothAll: fire('SMOOTH_ALL'),
      toggleObstacle: (xM: number, yM: number) => dispatch({ type: 'TOGGLE_OBSTACLE', xM, yM }),
      setObstacles: (obstacles: StageObstacle[]) => dispatch({ type: 'SET_OBSTACLES', obstacles }),
      loadDemo: fire('LOAD_DEMO'),
      syncRobots: (teams: RobotId[]) => dispatch({ type: 'SYNC_ROBOTS', teams }),
      importRobotPath: (path: RobotShowPath) => dispatch({ type: 'IMPORT_ROBOT_PATH', path }),
      exportJson: () => JSON.stringify(showRef.current, null, 2),
      loadJson: (json: string): string | null => {
        try {
          const parsed = JSON.parse(json) as Show;
          if (!Array.isArray(parsed.paths) || parsed.paths.length === 0) return '无路径数据';
          for (const p of parsed.paths) {
            if (!Array.isArray(p.waypoints) || p.waypoints.length < 2) return `机器人 ${p.robot} 航点不足`;
          }
          dispatch({ type: 'LOAD_SHOW', show: parsed });
          return null;
        } catch {
          return 'JSON 解析失败';
        }
      },
    };
  }, []);

  return {
    show: state.show,
    selectedRobot: state.selectedRobot,
    selectedWaypoint: state.selectedWaypoint,
    violations,
    obstacles: state.obstacles,
    obstacleViolations,
    canUndo: state.undoStack.length > 0,
    canRedo: state.redoStack.length > 0,
    ...actions,
  };
}
