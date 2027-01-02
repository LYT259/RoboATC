import { WorkspaceSidebar, type WorkspacePage } from './Workspace';
import { fieldDisplayName } from './fieldName';
import { aiUiEnabled } from './aiFeature';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_FOOTPRINT,
  SHOWCASE_DEFAULT_TEAMS,
  buildShowcaseShowTemplate,
  upgradeToFourElements,
  validateFourElements,
  normalizeAudioTrack,
  normalizeVideoTrackConfig,
  defaultPerimeterPaths,
  stageGeofence,
  type HotReloadShowPhase,
  type ImportedExternalPath,
  type StageObstacle,
  type StageZoneConfig,
} from '@roboatc/field-model';
import { ntTopics, simTopology, type RobotDispatchReport, type RobotId } from '@roboatc/show-protocol';
import { useRobots } from './useRobots';
import { useMultiDs } from './useMultiDs';
import { useShow } from './useShow';
import { useRecorder } from './useRecorder';
import { useReplay } from './useReplay';
import { useBackends, useAutoStartSimPref, isTauriShell } from './useBackends';
import { useTelemetry } from './useTelemetry';
import { usePathEditor, buildGoHomePaths } from './usePathEditor';
import type { EditorCanvasMode } from './EditorCanvas';
import type { CameraPreset } from './Stage3DLazy';
import {
  ProjectSetupSection,
  PreflightChecksSection,
  LinkQualityDiagSlot,
  TopicBrowserDiagSlot,
  PerformStageSection,
  RobotsFleetSection,
  SessionTransportBar,
  WorkspaceModalsSection,
  AppOverlaysSection,
  RecordingsOverviewSection,
  ReplayBarSection,
  downloadBlob,
  downloadJsonl,
  downloadCsv,
  downloadShowReport,
  downloadWpilog,
  timestampForFilename,
  useRobotFootprints,
  useDispatchEstopAudit,
  useDiagnosticsFeed,
  useStage3DViewData,
  usePreflightGate,
  useAppTauriBindings,
  buildAppAiContext,
  type InspectorTab,
  type PathExportFormat,
  type PerformViewMode,
  type PreviewState,
  type RobotsSubTab,
} from './appSections';
import { useMech } from './useMech';
import { useDiskFree } from './useDiskFree';
import { useI18n } from './i18n';
import type { PreflightJumpTarget } from './PreflightPanel';
import { usePerimeterVerification } from './usePerimeterVerification';
import { useFieldMap } from './useFieldMap';
import {
  loadActive,
  saveActive,
  loadTargets,
  MAX_ROBOTS,
  type RobotTarget,
} from './robotRegistry';
import { formatRobotExportId } from './robotLabel';
import { useUnitPref } from './unitPref';
import { useResolvedTheme } from './themePref';
import { useDryTest } from './dryTest';
import { useLadder, setLadder, auditLadder, LADDER_SCALE, type LadderLevel } from './useLadder';
import type { DiagContext } from './diagnostics';
import { useRadarDispatch } from './useRadarDispatch';
import { ZONES_STORAGE_KEY } from './radarDispatch/types';
import { readLanBootstrapParams } from './useLanMonitor';
import { useAudioSync } from './useAudioSync';
import { useVideoSync } from './useVideoSync';
import { RadioFlasherPanelLazy } from './RadioFlasherPanelLazy';
import { loadRadioProfiles, type SavedRadioRecord } from './radioProfile';
import { openWithSystem, saveBytesWithPath } from './exportSave';
import { persistedSet } from './appStorage';
import { SectionErrorBoundary } from './ErrorBoundary';
import { readSidecarLogs } from './tauriBridge';
import {
  getHotReloadStore,
  getKeypadService,
  getManagedSimBridge,
  getOscService,
  useKeypadServiceSnapshot,
  useOscServiceSnapshot,
} from './runtime';
import type { HotReloadApplyPayload, HotReloadRollbackPayload } from './usePathHotReload';
import type { WpilogDiagnosticAttachment, WpilogReplayPayload } from './rioLogPull';

const EditorWorkspaceSectionLazy = lazy(() =>
  import('./appSections/EditorWorkspaceSection').then((m) => ({ default: m.EditorWorkspaceSection })),
);
const ReplayMediaPanelLazy = lazy(() =>
  import('./ReplayMediaBar').then((m) => ({ default: m.ReplayMediaPanel })),
);
const OscOutputPanelLazy = lazy(() =>
  import('./OscOutputPanel').then((m) => ({ default: m.OscOutputPanel })),
);
const ManagedSimSectionLazy = lazy(() =>
  import('./ManagedSimPanel').then((m) => ({ default: m.ManagedSimSection })),
);
const PathHotReloadSectionLazy = lazy(() =>
  import('./PathHotReloadBar').then((m) => ({ default: m.PathHotReloadSection })),
);
const RobotLogPullSectionLazy = lazy(() =>
  import('./RobotLogPullPanel').then((m) => ({ default: m.RobotLogPullSection })),
);

const FIRST_RUN_STORAGE_KEY = 'roboatc.firstrun.v1';
function shouldShowFirstRun(): boolean {
  try {
    return localStorage.getItem(FIRST_RUN_STORAGE_KEY) !== 'done';
  } catch {
    return false;
  }
}

export function App() {
  const { S } = useI18n();
  const fieldMap = useFieldMap();
  const recorder = useRecorder();
  const replay = useReplay();
  const autoStartSim = useAutoStartSimPref();
  const backends = useBackends({ autoStartSim });
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const editorFileRef = useRef<HTMLInputElement | null>(null);
  const telemetry = useTelemetry();
  const mech = useMech();

  // 会话级常驻运行时服务单实例
  const oscService = useMemo(() => getOscService(), []);
  const oscSnap = useOscServiceSnapshot(oscService);
  const keypadService = useMemo(() => getKeypadService(), []);
  const keypadSnap = useKeypadServiceSnapshot(keypadService);
  const managedSimBridge = useMemo(() => getManagedSimBridge(), []);
  const hotReloadStore = useMemo(() => getHotReloadStore(), []);

  // 活动机队、目标与实测含保险杠外廓
  const [activeRobots, setActiveRobots] = useState<number[]>(loadActive);
  const [targets, setTargets] = useState<Record<number, RobotTarget>>(loadTargets);
  const [enabled, setEnabled] = useState<number[]>([]);
  const {
    footprintsByRobot,
    footprintMetaByRobot,
    recordImportedFootprint,
    setRobotFootprint,
  } = useRobotFootprints();
  const editor = usePathEditor(activeRobots, { footprintsByRobot });

  // 单一路由状态（page + replayActive）与板块内子页签状态
  const lanBootRef = useRef(readLanBootstrapParams());
  const lanBoot = lanBootRef.current;
  const [page, setPage] = useState<WorkspacePage>(lanBoot.view ?? 'project');
  const [robotsSubTab, setRobotsSubTab] = useState<RobotsSubTab>('fleet');
  const [editorCanvasMode, setEditorCanvasMode] = useState<EditorCanvasMode>('paths');
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('path');

  const [camPreset, setCamPreset] = useState<CameraPreset>('overview');
  const [followRobot, setFollowRobot] = useState<number>(simTopology.teams()[0] ?? 9001);
  const [formDuration, setFormDuration] = useState(60);
  const [savedWpilog, setSavedWpilog] = useState<string | null>(null);
  const [rehearse, setRehearse] = useState(false);
  const sawRunRef = useRef(false);
  const [preview, setPreview] = useState<PreviewState>({ tS: 0, playing: false });
  const previewRef = useRef(preview);
  previewRef.current = preview;
  const [view3D, setView3D] = useState(true);
  const [performView, setPerformView] = useState<PerformViewMode>(lanBoot.performView ?? 'radar');
  const [readonlyLanStation, setReadonlyLanStation] = useState<boolean>(
    () => lanBoot.role !== undefined && lanBoot.role !== 'master',
  );
  const [zoneEditOpen, setZoneEditOpen] = useState(false);
  const [showStageZones3D, setShowStageZones3D] = useState(true);
  const [showPerimeter3D, setShowPerimeter3D] = useState(true);
  const [zoomed, setZoomed] = useState(false);
  const unit = useUnitPref();
  const themeDark = useResolvedTheme() === 'dark';
  const dryTest = useDryTest();
  const ladder = useLadder();
  const [ceremonyOpen, setCeremonyOpen] = useState(false);
  const [diagOpen, setDiagOpen] = useState(false);
  const [fourIssues, setFourIssues] = useState<string[]>([]);
  const [connectOpen, setConnectOpen] = useState(false);
  const [diagNote, setDiagNote] = useState('');
  const [diagMsg, setDiagMsg] = useState<string | null>(null);
  const [diagWpilogs, setDiagWpilogs] = useState<WpilogDiagnosticAttachment[]>([]);
  const [rioLogNotice, setRioLogNotice] = useState<string | null>(null);
  const [goHomeNotice, setGoHomeNotice] = useState<string | null>(null);
  const [noteOpen, setNoteOpen] = useState(false);
  const [noteDraft, setNoteDraft] = useState('');
  const [noteTimeS, setNoteTimeS] = useState(0);
  const [ladderConfirm, setLadderConfirm] = useState<LadderLevel | null>(null);
  const [showMode, setShowMode] = useState(false);
  const [mapDlgOpen, setMapDlgOpen] = useState(false);
  const [prefsOpen, setPrefsOpen] = useState(false);
  const [radioProfiles, setRadioProfiles] = useState<Record<number, SavedRadioRecord>>(() => loadRadioProfiles());
  const [radioTargetTeam, setRadioTargetTeam] = useState<number | null>(null);
  const aiUiOnStage = aiUiEnabled();
  const [aiOpen, setAiOpen] = useState(false);
  const [aiPanelH, setAiPanelH] = useState<number | null>(() => {
    const v = Number(localStorage.getItem('roboatc.ai.panelH'));
    return Number.isFinite(v) && v >= 280 ? v : null;
  });
  const [firstRun, setFirstRun] = useState(shouldShowFirstRun);
  const [editorMsg, setEditorMsg] = useState<string | null>(null);
  const [customTeam, setCustomTeam] = useState('');

  const replayData = replay.data;
  const replayActive = replayData !== null;
  const currentPage: WorkspacePage = replayActive ? 'review' : page;
  const editMode = currentPage === 'edit' && !replayActive;
  const diagFeedActive =
    (currentPage === 'robots' && robotsSubTab === 'diag') || currentPage === 'checks';

  const dispatchReportsRef = useRef<Map<RobotId, RobotDispatchReport>>(new Map());
  const diagFeed = useDiagnosticsFeed(activeRobots, diagFeedActive);

  const {
    robots,
    sendCommand,
    sendDispatchCommand,
    publishClock,
    publishLadder,
    publishStageZones,
    connectAll,
    switchAllToSim,
  } = useRobots({
    teams: activeRobots,
    targets,
    enabled,
    onTargetsChange: setTargets,
    onEnabledChange: setEnabled,
    tap: {
      onPose: (robot, pose) => {
        recorder.pushPose(robot, pose);
        telemetry.onPose(robot, pose);
        telemetry.onShowClock(pose.tShowUs);
        diagFeed.recordTopicMessage(robot, 48, {
          name: ntTopics.pose(robot),
          type: 'double[]',
          value: [pose.tShowUs, pose.xM, pose.yM, pose.headingRad],
        });
      },
      onHealth: (robot, health) => {
        recorder.pushHealth(robot, health);
        diagFeed.recordTopicMessage(robot, 128, {
          name: ntTopics.health(robot),
          type: 'json',
          value: health,
        });
      },
      onMech: (robot, sample) => {
        mech.push(robot, sample);
        recorder.pushMech(robot, sample.channel, sample.value);
        diagFeed.recordTopicMessage(robot, 32, {
          name: ntTopics.mech(robot, sample.channel),
          type: 'double',
          value: sample.value,
        });
      },
      onComponentPoses: (robot, poses) => {
        mech.setComponentPoses(robot, poses);
        diagFeed.recordTopicMessage(robot, Math.max(64, poses.length * 48), {
          name: ntTopics.componentPoses(robot),
          type: 'json',
          value: poses,
        });
      },
      onHardware: (robot, hw) => {
        diagFeed.recordTopicMessage(robot, 96, {
          name: ntTopics.hardware(robot),
          type: 'json',
          value: hw,
        });
      },
      onDispatchReport: (robot, report) => {
        dispatchReportsRef.current.set(robot, report);
        diagFeed.recordTopicMessage(robot, 160, {
          name: ntTopics.yieldState(robot),
          type: 'json',
          value: report,
        });
      },
    },
  });

  const multiDs = useMultiDs({ enabled: !readonlyLanStation, port: lanBoot.dsPort });
  const teams = activeRobots;

  const multiDsSendRef = useRef(multiDs.send);
  multiDsSendRef.current = multiDs.send;
  const multiDsRobotsRef = useRef(multiDs.robots);
  multiDsRobotsRef.current = multiDs.robots;
  const readonlyLanRef = useRef(readonlyLanStation);
  readonlyLanRef.current = readonlyLanStation;
  const showPhaseRef = useRef<'idle' | 'running' | 'held'>('idle');
  const showStopRef = useRef<() => void>(() => {});
  const radarEstopRef = useRef<((reason?: string, opts?: { notifyExternal?: boolean }) => void) | null>(null);
  const managedSimEstopRef = useRef<((reason: string) => void) | null>(null);

  /** 全局急停（空格 / 任一急停按钮：停演 + multi-DS estopAll + 0ms 同步 OSC /panic + 锁存雷达/托管模拟） */
  const estopAll = useCallback((): void => {
    if (showPhaseRef.current !== 'idle') showStopRef.current();
    if (!oscService.getSnapshot().estopLatched) {
      oscService.triggerEstop({ reason: 'global_estop_transport', notifyGlobal: false });
    }
    if (readonlyLanRef.current) {
      radarEstopRef.current?.('global_estop_transport', { notifyExternal: true });
      return;
    }
    multiDsSendRef.current({ type: 'estopAll' });
    radarEstopRef.current?.('global_estop_transport', { notifyExternal: false });
  }, [oscService]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.code !== 'Space' || e.repeat) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
      e.preventDefault();
      estopAll();
    };
    window.addEventListener('keydown', onKey, { capture: true });
    return () => window.removeEventListener('keydown', onKey, { capture: true });
  }, [estopAll]);

  const anyEstop = [...multiDs.robots.values()].some((r) => r.state === 'estopped');

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === ',' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        setPrefsOpen((v) => !v);
        return;
      }
      if (e.key !== 'Escape') return;
      if (document.querySelector('.prefs-overlay, .settings-overlay, .ai-config, .ai-menu')) return;
      setZoomed(false);
      setAiOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    editor.syncRobots(activeRobots);
  }, [activeRobots, editor.syncRobots]);

  const addRobot = (team?: number): void => {
    let next: number | undefined = team;
    if (next === undefined) next = simTopology.teams().find((tt) => !activeRobots.includes(tt));
    if (next === undefined || !Number.isInteger(next) || next < 1 || next > 99999) return;
    if (activeRobots.includes(next)) return;
    const list = [...activeRobots, next].sort((a, b) => a - b);
    setActiveRobots(list);
    saveActive(list);
  };

  const handleApplyExternalImport = useCallback(
    (imported: ImportedExternalPath): void => {
      const team = imported.path.robot;
      if (!activeRobots.includes(team)) {
        if (activeRobots.length >= MAX_ROBOTS) {
          setEditorMsg(`${S.rmMax} (#${team})`);
          return;
        }
        const list = [...activeRobots, team].sort((a, b) => a - b);
        setActiveRobots(list);
        saveActive(list);
      }
      editor.importRobotPath(imported.path);
      recordImportedFootprint(imported);
      setEditorMsg(S.exImportedMsg(team, imported.footprint.lengthM, imported.footprint.widthM));
    },
    [activeRobots, editor, recordImportedFootprint, S],
  );

  const handleHotReloadApply = useCallback(
    (payload: HotReloadApplyPayload): void => {
      const team = payload.imported.path.robot;
      if (!activeRobots.includes(team)) {
        if (activeRobots.length >= MAX_ROBOTS) {
          setEditorMsg(`${S.rmMax} (#${team})`);
          return;
        }
        const list = [...activeRobots, team].sort((a, b) => a - b);
        setActiveRobots(list);
        saveActive(list);
      }
      editor.importRobotPath(payload.imported.path);
      recordImportedFootprint(payload.imported);
      setEditorMsg(S.phrAppliedMsg(team, payload.filename));
    },
    [activeRobots, editor, recordImportedFootprint, S],
  );

  const handleHotReloadRollback = useCallback(
    (payload: HotReloadRollbackPayload): void => {
      if (payload.restoredPath) {
        editor.importRobotPath(payload.restoredPath);
      } else {
        editor.loadJson(JSON.stringify(payload.nextShow));
      }
      if (payload.snapshot.previousFootprint) {
        recordImportedFootprint({
          format: 'roboatc-path',
          formatVersion: 'rollback',
          name: payload.snapshot.filename,
          path: payload.restoredPath ?? { robot: payload.snapshot.robot, waypoints: [] },
          durationS: payload.nextShow.durationShowUs / 1e6,
          pathLengthM: 0,
          footprint: payload.restoredFootprint,
          bumperOffsetM: payload.restoredBumperOffsetM,
          footprintSource: 'embedded-config',
          holonomic: true,
          companionSettings: null,
          transformApplied: { offsetX: 0, offsetY: 0, rotationRad: 0 },
          events: [],
          splits: [],
          sampleStats: { rawCount: 0, outputCount: 0, maxSpeedMps: 0 },
          warnings: [],
        });
      }
      setEditorMsg(S.phrRolledBackMsg(payload.snapshot.robot, payload.snapshot.filename));
    },
    [editor, recordImportedFootprint, S],
  );

  const activeShow = editor.show;
  const editorPaths = useMemo(() => new Map(editor.show.paths.map((p) => [p.robot, p])), [editor.show]);

  useEffect(() => {
    auditLadder('boot', ladder);
    const publish = (): void => publishLadder(LADDER_SCALE[ladder]);
    publish();
    const iv = setInterval(publish, 1000);
    return () => clearInterval(iv);
  }, [ladder, publishLadder]);

  const changeLadder = (level: LadderLevel, event: 'up' | 'down'): void => {
    setLadder(level, event);
    recorder.pushLadder(level, event);
  };

  const sendShowCommand = useCallback(
    (
      robot: RobotId,
      cmd:
        | { kind: 'start'; showId: string; tStartShowUs: number }
        | { kind: 'stop' }
        | { kind: 'arm'; showId: string; segmentId: number; path?: unknown },
    ) => {
      if (cmd.kind === 'arm' && cmd.showId === 'empty' && cmd.path) {
        const p = cmd.path as { waypoints?: Array<{ xM: number; yM: number }> };
        const wps = p.waypoints ?? [];
        const staticBlank =
          wps.length === 2 &&
          Math.hypot(wps[1]!.xM - wps[0]!.xM, wps[1]!.yM - wps[0]!.yM) < 1e-4;
        const liveRep = dispatchReportsRef.current.get(robot);
        if (staticBlank && liveRep && liveRep.trajectory.points.length >= 2) {
          sendCommand(robot, { kind: 'arm', showId: cmd.showId, segmentId: cmd.segmentId });
          return;
        }
      }
      sendCommand(robot, cmd);
    },
    [sendCommand],
  );

  const perimeterLiveClockRef = useRef(false);
  const publishShowClock = useCallback(
    (sample: { tMonotonicUs: number; tShowUs: number; running: boolean }) => {
      if (perimeterLiveClockRef.current && !sample.running) return;
      publishClock(sample);
    },
    [publishClock],
  );

  const show = useShow(
    publishShowClock,
    sendShowCommand,
    teams,
    activeShow.durationShowUs,
    activeShow.id,
    recorder.pushShowEvent,
    editorPaths,
  );
  showPhaseRef.current = show.phase;
  showStopRef.current = show.stop;
  const showHoldRef = useRef(show.hold);
  showHoldRef.current = show.hold;
  const editModeRef = useRef(editMode);
  editModeRef.current = editMode;

  const audioClockActive = show.phase !== 'idle' || (editMode && !replayActive);
  const audioClockPlaying =
    show.phase !== 'idle'
      ? show.phase === 'running'
      : editMode && !replayActive && preview.playing;
  const audioClockShowS = show.phase !== 'idle' ? show.tShowSeconds : preview.tS;
  const audioSync = useAudioSync({
    active: audioClockActive,
    playing: audioClockPlaying,
    tShowSeconds: audioClockShowS,
    speed: show.speed,
    onCueTriggered: (ev) => {
      if (recorder.recording) {
        const tag = ev.cue.action ? `[CUE:${ev.cue.action}]` : '[CUE]';
        const extra = ev.cue.payload ? ` (${ev.cue.payload})` : '';
        recorder.pushNote(Math.round(ev.showTimeS * 1e6), `${tag} ${ev.cue.label}${extra}`);
      }
      if (ev.cue.action === 'hold') {
        if (showPhaseRef.current === 'running') {
          showHoldRef.current();
        } else if (editModeRef.current && previewRef.current.playing) {
          setPreview((p) => ({ ...p, playing: false }));
        }
      }
    },
  });

  const handleExternalGlobalEstop = useCallback(() => {
    if (showPhaseRef.current !== 'idle') showStopRef.current();
    multiDsSendRef.current({ type: 'estopAll' });
  }, []);

  const handleExternalClearGlobalEstop = useCallback((teamsToClear: number[]) => {
    if (showPhaseRef.current !== 'idle') showStopRef.current();
    const uniqueTeams = new Set<number>(teamsToClear);
    for (const st of multiDsRobotsRef.current.values()) {
      if (st.state === 'estopped') uniqueTeams.add(st.team);
    }
    for (const team of uniqueTeams) {
      multiDsSendRef.current({ type: 'clearEstop', team });
    }
  }, []);

  const handleRadarRoleChange = useCallback((nextRole: 'master' | 'director' | 'backstage', lanActive: boolean) => {
    setReadonlyLanStation(nextRole !== 'master' && lanActive);
  }, []);

  const radarDispatch = useRadarDispatch({
    fieldMap: fieldMap.map,
    activeTeams: activeRobots,
    liveRobots: robots,
    dsMap: multiDs.robots,
    multiDsConnected: multiDs.connected,
    multiDsHubSnapshot: multiDs.hubSnapshot,
    sendMultiDs: multiDs.send,
    dispatchReportsRef,
    sendDispatchCommand,
    publishStageZones,
    activeShow,
    showPhase: show.phase,
    tShowSeconds: show.tShowSeconds,
    ladderLevel: ladder,
    dryTestLocked: dryTest,
    initialRole: lanBoot.role,
    initialDataSource: lanBoot.dataSource,
    initialLanUrl: lanBoot.lanUrl,
    initialLanToken: lanBoot.lanToken,
    initialLanAutoConnect: lanBoot.lanAutoConnect,
    terminalIdOverride: lanBoot.terminalId,
    terminalNameOverride: lanBoot.terminalName,
    onRoleChange: handleRadarRoleChange,
    onExternalGlobalEstop: handleExternalGlobalEstop,
    onExternalClearGlobalEstop: handleExternalClearGlobalEstop,
  });
  radarEstopRef.current = radarDispatch.triggerGlobalEstop;
  const globalEstopLatched = anyEstop || radarDispatch.snapshot.estop.latched;
  const readonlyStation = readonlyLanStation || radarDispatch.readonlyMode;

  const videoSync = useVideoSync({
    active: audioClockActive,
    playing: audioClockPlaying && !globalEstopLatched,
    tShowUs: Math.round(audioClockShowS * 1e6),
    speedScale: show.speed,
    estopActive: globalEstopLatched,
    onCueTriggered: (ev) => {
      if (recorder.recording) {
        const tag = `[VCUE:${ev.cue.kind}]`;
        const extra = ev.cue.text ? ` (${ev.cue.text})` : '';
        recorder.pushNote(Math.round(ev.showTimeS * 1e6), `${tag} ${ev.cue.label}${extra}`);
      }
    },
  });

  // 四要素与舞台四区实时校验（fail-closed）
  useEffect(() => {
    try {
      const zonesMatchField = radarDispatch.stageZones.fieldMapId === fieldMap.map.id;
      const file = upgradeToFourElements(activeShow, activeRobots, fieldMap.map.sizeM, {
        audio: audioSync.track,
        video: videoSync.track,
        ...(zonesMatchField
          ? {
              stageZones: radarDispatch.stageZones,
              perimeterPaths: radarDispatch.perimeterError ? [] : radarDispatch.perimeterPaths,
            }
          : {}),
      });
      const issues = validateFourElements(file, activeRobots, {
        stage: fieldMap.map.sizeM,
      });
      if (zonesMatchField && radarDispatch.perimeterError && issues.length === 0) {
        issues.push(`${S.perimTitle}: ${radarDispatch.perimeterError}`);
      }
      setFourIssues(issues);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setFourIssues([`${S.wsFourElements}: ${msg}`]);
    }
  }, [
    activeShow,
    activeRobots,
    fieldMap.map,
    audioSync.track,
    videoSync.track,
    radarDispatch.stageZones,
    radarDispatch.perimeterPaths,
    radarDispatch.perimeterError,
    S.perimTitle,
    S.wsFourElements,
  ]);

  /** 原子写入场地与对应舞台四区（先持久化四区存储键再导入场地，消除竞态覆写补丁） */
  const applyFieldAndZones = useCallback(
    (fieldObj: unknown | undefined, zonesObj: StageZoneConfig | undefined): void => {
      if (zonesObj && typeof zonesObj === 'object' && Array.isArray(zonesObj.zones)) {
        persistedSet(ZONES_STORAGE_KEY, JSON.stringify(zonesObj));
      }
      if (fieldObj !== undefined) {
        fieldMap.importJson(JSON.stringify(fieldObj));
      }
      if (zonesObj && typeof zonesObj === 'object' && Array.isArray(zonesObj.zones)) {
        radarDispatch.replaceStageZones(zonesObj);
      }
    },
    [fieldMap, radarDispatch],
  );

  const handleLoadShowcaseShow = useCallback((): void => {
    if (show.phase !== 'idle') return;
    const tpl = buildShowcaseShowTemplate({ teams: SHOWCASE_DEFAULT_TEAMS });
    const nextTeams = [...tpl.teams];
    setActiveRobots(nextTeams);
    saveActive(nextTeams);
    applyFieldAndZones(tpl.field, tpl.stageZones);
    editor.setObstacles([]);
    const err = editor.loadJson(JSON.stringify(tpl.elements.show));
    editor.selectRobot(nextTeams[0]!);
    audioSync.setMuted(true);
    audioSync.replaceTrack(tpl.elements.audio);
    videoSync.setMuted(true);
    videoSync.replaceTrack(tpl.elements.video);
    setEditorMsg(
      err ??
        S.wsShowcaseLoaded(
          nextTeams.length,
          tpl.elements.show.durationShowUs / 1e6,
          tpl.elements.audio.cues.length,
          tpl.elements.video.cues?.length ?? 0,
        ),
    );
  }, [show.phase, applyFieldAndZones, editor, audioSync, videoSync, S]);

  const perimeter = usePerimeterVerification({
    showId: activeShow.id || 'stage-show',
    fieldMap: fieldMap.map,
    stageZones: radarDispatch.stageZones,
    activeTeams: activeRobots,
    liveRobots: robots,
    dsMap: multiDs.robots,
    multiDsConnected: multiDs.connected,
    dryTestLocked: dryTest,
    globalEstopLatched,
    readonlyMode: readonlyLanStation || radarDispatch.readonlyMode,
    showRunning: show.phase !== 'idle',
    ladderLevel: ladder,
    footprintsByRobot,
    sendShowCommand,
    publishClock,
    sendMultiDs: multiDs.send,
  });
  const perimeterReady = perimeter.readyToStart;
  perimeterLiveClockRef.current = perimeter.isLiveClockActive;

  const syncPerimeterRef = useRef(radarDispatch.syncPerimeterSummary);
  syncPerimeterRef.current = radarDispatch.syncPerimeterSummary;
  useEffect(() => {
    syncPerimeterRef.current(
      perimeter.summary,
      perimeter.snapshot.state === 'running',
      perimeter.simulatedPoses,
    );
  }, [perimeter.summary, perimeter.snapshot.state, perimeter.simulatedPoses]);

  const realHardwareConnected = useMemo(
    () => robots.some((r) => targets[r.robot]?.kind === 'real' && (r.connected || r.live)),
    [robots, targets],
  );
  const registerManagedSimEstop = useCallback((fn: (reason: string) => void): void => {
    managedSimEstopRef.current = fn;
  }, []);

  // 顶层常驻运行时服务同步（跨页 100% 不断 OSC/QLab、托管模拟 3D 机构姿态与热重载安全门）
  const oscShowState = globalEstopLatched
    ? 'estopped'
    : show.phase === 'running'
      ? 'running'
      : show.phase === 'held'
        ? 'held'
        : 'idle';

  useEffect(() => {
    oscService.setGlobalEstopHandler(estopAll);
  }, [oscService, estopAll]);

  useEffect(() => {
    void oscService.tick({
      showId: activeShow.id,
      showState: oscShowState,
      showTimeS: audioClockShowS,
      playing: audioClockPlaying && !globalEstopLatched,
      speedScale: show.speed,
      estopActive: globalEstopLatched,
      audioTrack: audioSync.track,
      videoTrack: videoSync.track,
    });
  }, [
    oscService,
    activeShow.id,
    oscShowState,
    audioClockShowS,
    audioClockPlaying,
    globalEstopLatched,
    show.speed,
    audioSync.track,
    videoSync.track,
  ]);

  useEffect(() => {
    managedSimBridge.setSinks({
      onMechSample: mech.push,
      onComponentPoses: mech.setComponentPoses,
      onGlobalEstopRequest: estopAll,
    });
  }, [managedSimBridge, mech.push, mech.setComponentPoses, estopAll]);

  useEffect(() => {
    managedSimBridge.updateSafety({
      dryTestLocked: dryTest,
      realHardwareConnected,
      showPhase: show.phase,
      globalEstopLatched,
      readonlyMode: readonlyLanStation || radarDispatch.readonlyMode,
    });
  }, [
    managedSimBridge,
    dryTest,
    realHardwareConnected,
    show.phase,
    globalEstopLatched,
    readonlyLanStation,
    radarDispatch.readonlyMode,
  ]);

  const hotReloadSafety = useMemo(
    () => ({
      showPhase: (
        show.phase !== 'idle'
          ? show.phase
          : robots.some((r) => r.health?.showState === 'armed')
            ? 'armed'
            : 'idle'
      ) as HotReloadShowPhase,
      estopLatched: globalEstopLatched,
      showModeLocked: showMode,
      perimeterRunning: perimeter.snapshot.state === 'running',
    }),
    [show.phase, robots, globalEstopLatched, showMode, perimeter.snapshot.state],
  );

  useEffect(() => {
    hotReloadStore.updateContext({
      show: activeShow,
      safety: hotReloadSafety,
      footprintsByRobot,
      stage: fieldMap.map.sizeM,
      stageZones: radarDispatch.stageZones,
      onApplyPath: handleHotReloadApply,
      onRollbackPath: handleHotReloadRollback,
    });
  }, [
    hotReloadStore,
    activeShow,
    hotReloadSafety,
    footprintsByRobot,
    fieldMap.map.sizeM,
    radarDispatch.stageZones,
    handleHotReloadApply,
    handleHotReloadRollback,
  ]);

  useEffect(() => {
    if (!globalEstopLatched) return;
    managedSimEstopRef.current?.('external_global_estop');
    if (show.phase !== 'idle') {
      show.stop();
      recorder.end();
    }
    setPreview((p) => (p.playing ? { ...p, playing: false } : p));
    setShowMode(false);
  }, [globalEstopLatched, recorder, show]);

  const buildPostShowExtensions = useDispatchEstopAudit({
    activeRobots,
    radarDispatch,
    multiDsHubSnapshot: multiDs.hubSnapshot,
    perimeterSnapshot: perimeter.snapshot,
    footprintsByRobot,
    footprintMetaByRobot,
  });

  const {
    stage3DPerimeterOverlay,
    stage3DRobotStatuses,
    stage3DRobots,
    stage3DEstopHaloCount,
  } = useStage3DViewData({
    activeRobots,
    robots,
    dsMap: multiDs.robots,
    multiDsHubSnapshot: multiDs.hubSnapshot,
    radarDispatch,
    perimeter,
    replayActive,
    replay,
    footprintsByRobot,
    stageSize: fieldMap.map.sizeM,
    showPerimeter3D,
    globalEstopLatched,
  });

  const removeRobot = (team: number): void => {
    if (show.phase !== 'idle' || activeRobots.length <= 1) return;
    const list = activeRobots.filter((tt) => tt !== team);
    setActiveRobots(list);
    saveActive(list);
    setEnabled((e) => e.filter((tt) => tt !== team));
  };

  const { widthM: w, depthM: d } = fieldMap.map.sizeM;
  const liveCount = robots.filter((r) => r.live).length;
  const estopArmed = liveCount > 0 || show.phase === 'running' || show.phase === 'held';
  const showPure = showMode && (show.phase === 'running' || show.phase === 'held');
  const diskFreeGb = useDiskFree();

  const {
    previewGhosts,
    previewSepM,
    maxDevM,
    preflightChecks,
    startHardReasons,
    startBlockedByPreflight,
    checksBadgeBlocked,
  } = usePreflightGate({
    S,
    editMode,
    previewTS: preview.tS,
    showPhase: show.phase,
    tShowSeconds: show.tShowSeconds,
    activeShow,
    editorPaths,
    editor,
    fieldMap: fieldMap.map,
    robots,
    dsMap: multiDs.robots,
    multiDsConnected: multiDs.connected,
    realHardwareConnected,
    activeRobots,
    recording: recorder.recording,
    pendingLines: recorder.lineCount,
    exported: recorder.exported,
    diskFreeGb,
    ladder,
    fourIssues,
    perimeter,
    perimeterReady,
  });

  useEffect(() => {
    for (const [team, st] of multiDs.robots) {
      recorder.pushDs(team, st.state, st.linked, st.batteryVolts);
      telemetry.onBattery(team, st.batteryVolts);
    }
  }, [multiDs.robots, recorder.pushDs, telemetry.onBattery]);

  diagFeed.syncFromRuntime({
    robots,
    dsMap: multiDs.robots,
    activeRobots,
    ladder,
    showPhase: show.phase,
    tShowSeconds: show.tShowSeconds,
    zoneCount: radarDispatch.stageZones.zones.length,
    preflightOpen: diagFeedActive,
    latestSpacingM: telemetry.spacing[telemetry.spacing.length - 1]?.v,
  });

  // 全部下载统一走 downloadBlob（自动延迟 revoke，彻底修复 URL.createObjectURL 泄漏）
  const exportSelectedPath = (fmt: PathExportFormat): void => {
    const sel = editorPaths.get(editor.selectedRobot);
    if (!sel) return;
    void import('./pathExport').then(({ toChoreoTraj, toPathPlannerPath, toGhostAuto }) => {
      const content =
        fmt === 'choreo'
          ? toChoreoTraj(sel)
          : fmt === 'pathplanner'
            ? toPathPlannerPath(sel)
            : toGhostAuto(sel);
      const ext = fmt === 'choreo' ? '.traj' : fmt === 'pathplanner' ? '.path' : '.ghostauto';
      downloadBlob(
        new Blob([content], { type: 'application/json' }),
        `${formatRobotExportId(editor.selectedRobot)}${ext}`,
      );
    });
  };

  const navigate = useCallback((nextPage: WorkspacePage): void => {
    if (showPhaseRef.current !== 'idle' && (nextPage === 'project' || nextPage === 'edit' || nextPage === 'review' || nextPage === 'radio')) return;
    if (replayActive && nextPage === 'edit') return;
    if (replayActive && nextPage !== 'review') replay.close();
    setPreview({ tS: 0, playing: false });
    setEditorMsg(null);
    setZoomed(false);
    setPage(nextPage);
  }, [replayActive, replay]);

  const stopShow = useCallback((): void => {
    show.stop();
    multiDs.send({ type: 'disableAll' });
    recorder.end();
  }, [show, multiDs, recorder]);

  const openReplayFile = async (): Promise<void> => {
    if (show.phase !== 'idle') return;
    if (!isTauriShell()) {
      fileInputRef.current?.click();
      return;
    }
    try {
      const dlg = await import('@tauri-apps/plugin-dialog');
      const fs = await import('@tauri-apps/plugin-fs');
      const picked = await dlg.open({
        multiple: false,
        filters: [{ name: 'Show & Robot logs', extensions: ['jsonl', 'txt', 'wpilog'] }],
      });
      if (typeof picked !== 'string') return;
      if (picked.toLowerCase().endsWith('.wpilog')) {
        const bytes = await fs.readFile(picked);
        const name = picked.split(/[\\/]/).pop() ?? 'robot.wpilog';
        await replay.loadWpilogBytes(bytes, { fileName: name, defaultTeam: activeRobots[0] ?? 8810 });
      } else {
        replay.loadText(await fs.readTextFile(picked));
      }
    } catch { /* 取消或权限缺失——静默 */ }
  };

  const handleMenuFile = (action: string): void => {
    if ((show.phase !== 'idle' || replayActive) && ['file-new', 'file-open', 'file-import-json', 'file-import-field'].includes(action)) return;
    switch (action) {
      case 'file-new':
        editor.loadDemo();
        break;
      case 'file-open':
        editorFileRef.current?.click();
        break;
      case 'file-save-bundle': {
        const zonesMatchField = radarDispatch.stageZones.fieldMapId === fieldMap.map.id;
        const safePerimeter =
          zonesMatchField && !radarDispatch.perimeterError
            ? radarDispatch.perimeterPaths
            : (() => {
                try {
                  return defaultPerimeterPaths(activeRobots, fieldMap.map.sizeM);
                } catch {
                  return [];
                }
              })();
        const bundle = {
          type: 'roboatc-show-bundle',
          v: 2,
          show: JSON.parse(editor.exportJson()),
          field: fieldMap.map,
          audio: audioSync.track,
          video: videoSync.track,
          perimeter: safePerimeter,
          ...(zonesMatchField ? { stageZones: radarDispatch.stageZones } : {}),
          obstacles: editor.obstacles,
        };
        downloadBlob(
          new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' }),
          `show-bundle-${activeShow.id}.json`,
        );
        break;
      }
      case 'file-import-json':
        editorFileRef.current?.click();
        break;
      case 'file-export-json':
        downloadBlob(new Blob([editor.exportJson()], { type: 'application/json' }), 'show-paths.json');
        break;
      case 'file-export-choreo': case 'file-export-pp': case 'file-export-ghost': {
        const fmt: PathExportFormat = action === 'file-export-choreo' ? 'choreo' : action === 'file-export-pp' ? 'pathplanner' : 'ghostauto';
        exportSelectedPath(fmt);
        break;
      }
      case 'file-import-replay':
        if (show.phase === 'idle') void openReplayFile();
        break;
      case 'file-import-field':
        setMapDlgOpen(true);
        break;
      case 'file-connect':
        setConnectOpen(true);
        break;
      case 'file-disconnect':
        stopShow();
        setEnabled([]);
        navigate('robots');
        break;
    }
  };

  const {
    updSession,
    updPct,
    updReady,
    updManual,
    crashMark,
    dismissCrashMark,
    dragWindow,
  } = useAppTauriBindings({
    showPhase: show.phase,
    tShowSeconds: show.tShowSeconds,
    estopArmed,
    estopAll,
    editMode,
    onUndo: editor.undo,
    onRedo: editor.redo,
    onOpenPrefs: () => setPrefsOpen(true),
    onMenuFile: handleMenuFile,
    recording: recorder.recording,
    recordedLineCount: recorder.lineCount,
    recordedExported: recorder.exported,
  });

  const buildDiagAlarms = useCallback((): string[] => {
    const alarms: string[] = [];
    if (crashMark) alarms.push(S.crashDetected(crashMark.tShowS));
    if (replay.parseError) alarms.push(S.hintParseFail(replay.parseError));
    if (editor.violations.length > 0) alarms.push(S.pfViolations(editor.violations.length));
    for (const st of multiDs.robots.values()) {
      if (st.state === 'estopped') alarms.push(`#${st.team}: ${S.stEstop}`);
    }
    return alarms;
  }, [crashMark, replay.parseError, editor.violations.length, multiDs.robots, S]);

  const buildDiagLinks = useCallback(
    () =>
      robots.map((r) => ({
        robot: r.robot,
        live: r.live,
        linked: r.linked,
        rttMs: r.rttMs,
        batteryVolts: multiDs.robots.get(r.robot)?.batteryVolts ?? null,
        dsState: multiDs.robots.get(r.robot)?.state ?? 'unknown',
        hardware: r.hardware ? { rioModel: r.hardware.rioModel, rioImage: r.hardware.rioImage } : null,
      })),
    [robots, multiDs.robots],
  );

  const doExportDiag = async (): Promise<void> => {
    let appVersion = 'dev';
    if (isTauriShell()) {
      try { appVersion = await (await import('@tauri-apps/api/app')).getVersion(); } catch { /* dev */ }
    }
    const sidecarLogs = isTauriShell() ? await readSidecarLogs(65_536) : null;
    const ctx: DiagContext = {
      showLogJsonl: recorder.peekText(),
      showBundleJson: editor.exportJson(),
      links: buildDiagLinks(),
      alarms: buildDiagAlarms(),
      userNote: diagNote,
      appVersion,
      wpilogAttachments: diagWpilogs.length > 0 ? diagWpilogs : undefined,
      sidecarLogs: sidecarLogs && sidecarLogs.logs.length > 0 ? sidecarLogs : undefined,
      ...buildPostShowExtensions(),
    };
    const { exportDiagnostics } = await import('./diagnostics');
    const err = await exportDiagnostics(ctx);
    setDiagMsg(err ?? S.dgDone);
  };

  useEffect(() => {
    if (!preview.playing || !editMode) return;
    let raf = 0;
    let last = performance.now();
    const durS = activeShow.durationShowUs / 1e6;
    const tick = (): void => {
      const now = performance.now();
      const t = previewRef.current.tS + (Math.min(now - last, 250) / 1000) * show.speed;
      last = now;
      if (t >= durS) {
        setPreview({ tS: durS, playing: false });
        return;
      }
      setPreview((p) => ({ ...p, tS: t }));
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [preview.playing, editMode, activeShow.durationShowUs, show.speed]);

  // N 键非阻塞排练打点笔记弹层（替代阻塞式 window.prompt）
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key.toLowerCase() !== 'n' || e.metaKey || e.ctrlKey) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || editMode || replayActive) return;
      if (show.phase !== 'running' && show.phase !== 'held') return;
      e.preventDefault();
      setNoteTimeS(show.tShowSeconds);
      setNoteDraft('');
      setNoteOpen(true);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editMode, replayActive, show.phase, show.tShowSeconds]);

  const submitRehearsalNote = useCallback((): void => {
    const trimmed = noteDraft.trim();
    if (trimmed) {
      recorder.pushNote(Math.round(noteTimeS * 1e6), trimmed);
    }
    setNoteOpen(false);
    setNoteDraft('');
  }, [noteDraft, noteTimeS, recorder]);

  useEffect(() => {
    if (!replayActive) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      e.preventDefault();
      replay.stepBy(e.key === 'ArrowLeft' ? -100 : 100);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [replayActive, replay]);

  useEffect(() => {
    if (!editMode) return;
    const onKey = (e: KeyboardEvent): void => {
      if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'z') return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      e.preventDefault();
      if (e.shiftKey) editor.redo();
      else editor.undo();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editMode, editor]);

  const startShow = (lock = true): void => {
    if (readonlyStation || dryTest || show.phase !== 'idle' || replayActive || globalEstopLatched) return;
    if (lock && (!perimeterReady || startBlockedByPreflight)) return;
    if (recorder.lineCount > 0 && !recorder.exported) {
      const t = recorder.exportText();
      if (t) downloadJsonl(t);
    }
    setPage('perform');
    if (lock) {
      setShowMode(true);
      show.setSpeed(1.0);
    }
    multiDs.send({ type: 'enableAll' });
    recorder.begin(teams, activeShow.id);
    show.start();
  };

  /** 真实安全低速「一键回位」：由当前位姿生成至起点的安全轨迹并通过碰撞/障碍/内缩含保险杠围栏 fail-closed 校验 */
  const executeGoHome = useCallback((): { ok: boolean; message: string } => {
    if (readonlyStation) {
      const msg = S.goHomeUnsafe(S.atcReadonlyBanner);
      setGoHomeNotice(msg);
      return { ok: false, message: msg };
    }
    if (show.phase !== 'idle') {
      const msg = S.goHomeUnsafe(S.tNoEditDuringShow);
      setGoHomeNotice(msg);
      return { ok: false, message: msg };
    }
    if (dryTest) {
      const msg = S.goHomeUnsafe(S.dryReason);
      setGoHomeNotice(msg);
      return { ok: false, message: msg };
    }
    if (globalEstopLatched) {
      const msg = S.goHomeUnsafe(S.sbEstopped);
      setGoHomeNotice(msg);
      return { ok: false, message: msg };
    }
    const poseMap = new Map<RobotId, { xM: number; yM: number; headingRad: number }>();
    for (const r of robots) {
      if (r.pose) {
        poseMap.set(r.robot, { xM: r.pose.xM, yM: r.pose.yM, headingRad: r.pose.headingRad });
      }
    }
    if (poseMap.size === 0) {
      const msg = S.goHomeUnsafe(S.stNoData);
      setGoHomeNotice(msg);
      return { ok: false, message: msg };
    }
    // 按全队含保险杠保守最大外廓内缩舞台围栏（优先消费自定义 fieldMap.map.geofence）
    let maxLen = DEFAULT_FOOTPRINT.lengthM;
    let maxWid = DEFAULT_FOOTPRINT.widthM;
    for (const team of activeRobots) {
      const fp = footprintsByRobot.get(team);
      if (fp) {
        if (fp.lengthM > maxLen) maxLen = fp.lengthM;
        if (fp.widthM > maxWid) maxWid = fp.widthM;
      }
    }
    const goHomeGeofence =
      fieldMap.map.geofence ??
      stageGeofence(fieldMap.map.sizeM, { lengthM: maxLen, widthM: maxWid });
    const plan = buildGoHomePaths(activeShow, poseMap, {
      speedMps: 0.35,
      geofence: goHomeGeofence,
      obstacles: editor.obstacles,
      footprintsByRobot,
    });
    if (!plan.safe) {
      const details: string[] = [];
      if (plan.violations.length > 0) details.push(S.pfViolations(plan.violations.length));
      if (plan.obstacleViolations.length > 0) details.push(S.obClearance(plan.obstacleViolations[0]!.clearanceM));
      if (plan.geofenceViolations.length > 0) details.push(`geofence (${plan.geofenceViolations.length})`);
      const msg = S.goHomeUnsafe(details.join(' · '));
      setGoHomeNotice(msg);
      return { ok: false, message: msg };
    }
    const goHomeMap = new Map(plan.show.paths.map((p) => [p.robot, p]));
    show.setSpeed(1.0);
    multiDs.send({ type: 'enableAll' });
    show.startCustom({
      showId: plan.show.id,
      durationShowUs: plan.show.durationShowUs,
      paths: goHomeMap,
    });
    const okMsg = S.goHomeStarted(plan.durationS);
    setGoHomeNotice(okMsg);
    return { ok: true, message: okMsg };
  }, [readonlyStation, show, dryTest, globalEstopLatched, robots, activeRobots, activeShow, fieldMap.map, editor.obstacles, footprintsByRobot, multiDs, S]);

  useEffect(() => {
    if (showMode && show.phase === 'idle') setShowMode(false);
  }, [showMode, show.phase]);

  const startRehearse = (): void => {
    if (readonlyStation || show.phase !== 'idle' || dryTest || globalEstopLatched) return;
    setPreview({ tS: 0, playing: false });
    sawRunRef.current = false;
    setRehearse(true);
    startShow(false);
  };

  useEffect(() => {
    if (!rehearse) return;
    if (show.phase === 'running') sawRunRef.current = true;
    if (show.ended) stopShow();
    if (sawRunRef.current && show.phase === 'idle') {
      sawRunRef.current = false;
      setRehearse(false);
      setPage('edit');
    }
  }, [rehearse, show.phase, show.ended, stopShow]);

  const handlePreflightJump = useCallback(
    (target: PreflightJumpTarget): void => {
      if (target === 'diagnostics') {
        setRobotsSubTab('diag');
        navigate('robots');
      } else if (target === 'robots') {
        setRobotsSubTab('fleet');
        navigate('robots');
      } else if (target === 'project' || target === 'edit' || target === 'perform' || target === 'review') {
        navigate(target);
      }
    },
    [navigate],
  );

  const aiCtx = buildAppAiContext({
    S,
    showPhase: show.phase,
    showMode,
    activeShow,
    editor,
    editorPaths,
    robots,
    dsMap: multiDs.robots,
    preflightChecks,
    perimeterReady,
    executeGoHome,
  });

  useEffect(() => {
    if (!replayActive) return;
    setPreview({ tS: 0, playing: false });
    setPage('review');
  }, [replayActive]);

  const anyRobotEnabled = useMemo(
    () => [...multiDs.robots.values()].some((dState) => dState.state === 'enabled'),
    [multiDs.robots],
  );

  const pageTitles: Record<WorkspacePage, string> = {
    project: S.wsProject,
    robots: S.rvRobots,
    edit: S.wsEdit,
    checks: S.wsChecks,
    perform: S.wsPerform,
    review: S.wsReview,
    radio: S.wsRadio,
  };
  const pageHints: Record<WorkspacePage, string> = {
    project: S.wsProjectHint,
    robots: S.wsRobotsHint,
    edit: S.wsEditHint,
    checks: S.wsChecksHint,
    perform: S.wsPerformHint,
    review: S.wsReviewHint,
    radio: S.wsRadioHint,
  };

  // 用户拍板 A3：编排 / 现场演控 / 活跃回放取消 92px 大标题栏，融合进 44px 一体化命令栏
  const isCompactWorkstationView =
    currentPage === 'edit' || currentPage === 'perform' || replayActive;
  const contentModeClass = editMode
    ? 'editor-content'
    : currentPage === 'perform'
      ? 'perform-content'
      : replayActive
        ? 'replay-content'
        : '';

  const performRuntimeStatus = useMemo(
    () => ({
      oscConnected: oscSnap.bridgeStatus === 'connected',
      oscEstopLatched: oscSnap.estopLatched,
      keypadHidConnected: keypadSnap.webHidStatus === 'connected',
      keypadDeviceName: keypadSnap.webHidDeviceName,
    }),
    [oscSnap.bridgeStatus, oscSnap.estopLatched, keypadSnap.webHidStatus, keypadSnap.webHidDeviceName],
  );

  return (
    <main className={`app workflow-app ${editMode ? 'is-editing' : ''} ${isCompactWorkstationView ? 'is-workstation-fit' : ''}`}>
      <WorkspaceSidebar
        page={currentPage}
        locked={show.phase !== 'idle'}
        replaying={replayActive}
        liveCount={liveCount}
        total={activeRobots.length}
        checksBlocked={checksBadgeBlocked}
        onNavigate={navigate}
        onSettings={() => setPrefsOpen(true)}
        onAssistant={() => setAiOpen((v) => !v)}
      />
      <div className={`app-col ${isCompactWorkstationView ? 'editor-fit' : ''}`}>
        {!isCompactWorkstationView && (
          <header className="workspace-header" onPointerDown={dragWindow}>
            <div className="workspace-heading">
              <h1>{pageTitles[currentPage]}</h1>
              <p>{pageHints[currentPage]}</p>
            </div>
            <div className="workspace-header-actions">
              {currentPage === 'project' && (
                <button type="button" onClick={() => handleMenuFile('file-save-bundle')}>{S.wsSave}</button>
              )}
              {currentPage === 'checks' && (
                <button type="button" onClick={() => navigate('perform')}>
                  {S.wsToPerform}
                  <span aria-hidden="true"> ›</span>
                </button>
              )}
            </div>
          </header>
        )}

        <div className={`workspace-content ${contentModeClass}`}>
          {/* 保持 .workspace-content 直子输入位置与顺序兼容所有冒烟选择器 */}
          <input
            ref={fileInputRef}
            type="file"
            data-testid="replay-jsonl-file-input"
            accept=".jsonl,.txt,.wpilog,application/jsonl,text/plain"
            style={{ display: 'none' }}
            onChange={async (e) => {
              const f = e.target.files?.[0];
              if (!f) return;
              await replay.loadFile(f, { defaultTeam: activeRobots[0] ?? 8810 });
              e.target.value = '';
            }}
          />

          <SectionErrorBoundary
            sectionName={pageTitles[currentPage]}
            resetKey={`${currentPage}:${replayActive ? 'replay' : 'live'}`}
          >
            {currentPage === 'project' && !replayActive && (
              <ProjectSetupSection
                S={S}
                fieldName={fieldDisplayName(S, fieldMap.map)}
                sizeText={`${w.toFixed(1)} × ${d.toFixed(1)} m`}
                robotCount={activeRobots.length}
                liveCount={liveCount}
                show={activeShow}
                stageZones={radarDispatch.stageZones}
                audioReady={Boolean(audioSync.track.ref || audioSync.loaded || audioSync.track.cues.length > 0)}
                videoReady={Boolean(videoSync.track.ref || videoSync.loaded || videoSync.track.cues.length > 0)}
                fourIssues={fourIssues}
                perimeterReady={perimeterReady}
                locked={show.phase !== 'idle'}
                onOpenMapDialog={() => setMapDlgOpen(true)}
                onEditZones={() => {
                  setEditorCanvasMode('zones');
                  navigate('edit');
                }}
                onOpenShowFile={() => handleMenuFile('file-open')}
                onSaveBundle={() => handleMenuFile('file-save-bundle')}
                onNavigate={navigate}
                onLoadShowcaseShow={handleLoadShowcaseShow}
              />
            )}

            {editorMsg && !editMode && <p className="editor-msg" role="status">{editorMsg}</p>}

            {currentPage === 'review' && !replayActive && (
              <RecordingsOverviewSection
                S={S}
                lineCount={recorder.lineCount}
                recording={recorder.recording}
                showRunning={show.phase !== 'idle'}
                parseError={replay.parseError}
                savedWpilog={savedWpilog}
                isTauri={isTauriShell()}
                onOpenReplayFile={() => void openReplayFile()}
                onExportJsonl={() => { const t = recorder.exportText(); if (t) downloadJsonl(t); }}
                onExportCsv={() => { const t = recorder.exportText(); if (t) downloadCsv(t); }}
                onExportReport={() => {
                  const t = recorder.peekText() ?? '';
                  downloadShowReport(t, recorder.lineCount, {
                    links: buildDiagLinks(),
                    alarms: buildDiagAlarms(),
                    userNote: diagNote,
                    ...buildPostShowExtensions(),
                  });
                }}
                onOpenDiagnostics={() => { setDiagOpen(true); setDiagMsg(null); }}
                onExportWpilog={() => {
                  void (async () => {
                    const t = recorder.exportText();
                    if (!t) return;
                    if (isTauriShell()) {
                      const { jsonlToWpilog } = await import('./wpilog-export');
                      const blob = jsonlToWpilog(t);
                      if (!blob) return;
                      const name = `showlog-${timestampForFilename()}.wpilog`;
                      const savedPath = await saveBytesWithPath(
                        new Uint8Array(await blob.arrayBuffer()),
                        name,
                        'application/octet-stream',
                      );
                      if (savedPath) setSavedWpilog(savedPath);
                    } else {
                      downloadWpilog(t);
                    }
                  })();
                }}
                onOpenSavedWpilog={(path) => void openWithSystem(path)}
                rioLogPullSlot={(
                  <Suspense fallback={null}>
                    <RobotLogPullSectionLazy
                      S={S}
                      initialTeam={activeRobots[0] ?? 8810}
                      knownTeams={activeRobots}
                      attachedDiagNames={diagWpilogs.map((item) => item.fileName)}
                      notice={rioLogNotice}
                      embedded
                      onOpenInReplay={(payload: WpilogReplayPayload) => {
                        replay.loadText(payload.replayJsonl);
                        setPage('review');
                        setRioLogNotice(S.rioLogLoadedReplayMsg(payload.fileName));
                      }}
                      onAttachToDiagnostics={(att: WpilogDiagnosticAttachment) => {
                        setDiagWpilogs((prev) => {
                          const next = [att, ...prev.filter((x) => x.fileName !== att.fileName)].slice(0, 10);
                          setRioLogNotice(S.rioLogAttachedDiagMsg(att.fileName, next.length));
                          return next;
                        });
                      }}
                    />
                  </Suspense>
                )}
              />
            )}

            {show.phase !== 'idle' && !replayActive && !showPure && maxDevM !== null && (
              <p className="hint dev-hint">
                {S.devMax(maxDevM.robot, maxDevM.m)}{maxDevM.m > 0.3 ? ` · ${S.devWarn}` : ''}
              </p>
            )}
            {crashMark && !editMode && !replayActive && show.phase === 'idle' && (
              <p className="hint crash-recover">
                {S.crashDetected(crashMark.tShowS)} — {S.crashSteps}
                <button type="button" onClick={() => { setDiagOpen(true); setDiagMsg(null); }}>{S.dgButton}</button>
                <button type="button" onClick={dismissCrashMark}>{S.crashDismiss}</button>
              </p>
            )}

            {currentPage === 'checks' && !replayActive && (
              <PreflightChecksSection
                S={S}
                perimeterReady={perimeterReady}
                checks={preflightChecks}
                perimeter={perimeter}
                readonlyMode={readonlyStation}
                ladder={ladder}
                showRunning={show.phase !== 'idle'}
                dryTest={dryTest}
                globalEstopLatched={globalEstopLatched}
                liveCount={liveCount}
                goHomeNotice={goHomeNotice}
                onJumpTo={handlePreflightJump}
                onOpenSafetyPrefs={() => setPrefsOpen(true)}
                onRequestLadderUp={(next) => setLadderConfirm(next)}
                onLadderDown={() => changeLadder('P1', 'down')}
                onStartRehearse={startRehearse}
                onGoHome={() => { void executeGoHome(); }}
                oscOutputSlot={(
                  <Suspense fallback={null}>
                    <OscOutputPanelLazy
                      showId={activeShow.id}
                      showState={oscShowState}
                      showTimeS={audioClockShowS}
                      playing={audioClockPlaying && !globalEstopLatched}
                      speedScale={show.speed}
                      estopActive={globalEstopLatched}
                      audioTrack={audioSync.track}
                      videoTrack={videoSync.track}
                      onTriggerGlobalEstop={estopAll}
                      service={oscService}
                      collapsible
                      defaultCollapsed={true}
                      i18n={S}
                    />
                  </Suspense>
                )}
              />
            )}

            <PerformStageSection
              S={S}
              page={currentPage}
              replayActive={replayActive}
              replayData={replayData}
              replay={replay}
              showPure={showPure}
              showRunning={show.phase !== 'idle'}
              tShowSeconds={show.tShowSeconds}
              showDurationS={activeShow.durationShowUs / 1e6}
              performView={performView}
              onPerformViewChange={setPerformView}
              view3D={view3D}
              onView3DChange={setView3D}
              camPreset={camPreset}
              onCamPresetChange={setCamPreset}
              followRobot={followRobot}
              onFollowRobotChange={setFollowRobot}
              showStageZones3D={showStageZones3D}
              onToggleStageZones3D={() => setShowStageZones3D((v) => !v)}
              showPerimeter3D={showPerimeter3D}
              onTogglePerimeter3D={() => setShowPerimeter3D((v) => !v)}
              zoomed={zoomed}
              onToggleZoom={() => setZoomed((v) => !v)}
              zoneEditOpen={zoneEditOpen}
              onZoneEditOpenChange={setZoneEditOpen}
              map={fieldMap.map}
              unit={unit}
              themeDark={themeDark}
              teams={teams}
              robots={robots}
              footprintsByRobot={footprintsByRobot}
              audioSync={audioSync}
              videoSync={videoSync}
              radarDispatch={radarDispatch}
              perimeter={perimeter}
              runtimeStatus={performRuntimeStatus}
              componentPoses={mech.componentPosesMap()}
              stage3DPerimeterOverlay={stage3DPerimeterOverlay}
              stage3DRobotStatuses={stage3DRobotStatuses}
              stage3DRobots={stage3DRobots}
              stage3DEstopHaloCount={stage3DEstopHaloCount}
            />

            {replayData ? (
              <ReplayBarSection
                S={S}
                replayData={replayData}
                replay={replay}
                mediaSyncSlot={(
                  <Suspense fallback={null}>
                    <ReplayMediaPanelLazy
                      replay={replay}
                      replayData={replayData}
                      audioTrack={audioSync.track}
                      videoTrack={videoSync.track}
                      collapsible
                      defaultCollapsed={true}
                      i18n={S}
                    />
                  </Suspense>
                )}
              />
            ) : null}

            {editMode ? (
              <Suspense
                fallback={
                  <div className="panel-lazy-skeleton" role="status" aria-busy="true">
                    {S.wsEdit}…
                  </div>
                }
              >
                <EditorWorkspaceSectionLazy
                  S={S}
                  editor={editor}
                  activeShow={activeShow}
                  activeRobots={activeRobots}
                  showRunning={show.phase !== 'idle'}
                  map={fieldMap.map}
                  unit={unit}
                  canvasMode={editorCanvasMode}
                  onCanvasModeChange={setEditorCanvasMode}
                  inspectorTab={inspectorTab}
                  onInspectorTabChange={setInspectorTab}
                  preview={preview}
                  onPreviewChange={setPreview}
                  previewGhosts={previewGhosts}
                  previewSepM={previewSepM}
                  formDuration={formDuration}
                  onFormDurationChange={setFormDuration}
                  onOpenMapDialog={() => setMapDlgOpen(true)}
                  onSaveBundle={() => handleMenuFile('file-save-bundle')}
                  onOpenJsonFile={() => handleMenuFile('file-import-json')}
                  onExportJson={() => handleMenuFile('file-export-json')}
                  onExportPath={exportSelectedPath}
                  onNavigate={navigate}
                  audioSync={audioSync}
                  videoSync={videoSync}
                  footprintsByRobot={footprintsByRobot}
                  stageZones={radarDispatch.stageZones}
                  onStageZonesChange={radarDispatch.replaceStageZones}
                  onApplyExternalImport={handleApplyExternalImport}
                  fourIssues={fourIssues}
                  editorMsg={editorMsg}
                  hotReloadSlot={(
                    <Suspense fallback={null}>
                      <PathHotReloadSectionLazy
                        show={activeShow}
                        availableTeams={activeRobots}
                        footprintsByRobot={footprintsByRobot}
                        stage={fieldMap.map.sizeM}
                        stageZones={radarDispatch.stageZones}
                        safety={hotReloadSafety}
                        store={hotReloadStore}
                        compact
                        i18n={S}
                        onApplyPath={handleHotReloadApply}
                        onRollbackPath={handleHotReloadRollback}
                      />
                    </Suspense>
                  )}
                />
              </Suspense>
            ) : null}

            {currentPage === 'robots' && !replayActive && (
              <RobotsFleetSection
                S={S}
                activeTab={robotsSubTab}
                onTabChange={setRobotsSubTab}
                activeRobots={activeRobots}
                robots={robots}
                enabled={enabled}
                targets={targets}
                dsMap={multiDs.robots}
                backends={backends}
                customTeam={customTeam}
                onCustomTeamChange={setCustomTeam}
                onAddRobot={addRobot}
                onRemoveRobot={removeRobot}
                onTargetsChange={setTargets}
                onEnabledChange={setEnabled}
                onConnectAll={connectAll}
                onSwitchAllToSim={switchAllToSim}
                footprintsByRobot={footprintsByRobot}
                onUpdateFootprint={setRobotFootprint}
                showRunning={show.phase !== 'idle'}
                anyRobotEnabled={anyRobotEnabled}
                dryTest={dryTest}
                globalEstopLatched={globalEstopLatched}
                radioProfiles={radioProfiles}
                onOpenRadioFlasher={(team) => {
                  setRadioTargetTeam(team);
                  navigate('radio');
                }}
                onSendMultiDs={multiDs.send}
                onNavigate={navigate}
                managedSimSlot={(
                  <Suspense fallback={null}>
                    <ManagedSimSectionLazy
                      initialTeams={activeRobots}
                      safety={{
                        dryTestLocked: dryTest,
                        realHardwareConnected,
                        showPhase: show.phase,
                        globalEstopLatched,
                        readonlyMode: readonlyLanStation || radarDispatch.readonlyMode,
                      }}
                      bridge={managedSimBridge}
                      embedded
                      i18n={S}
                      onMechSample={mech.push}
                      onComponentPoses={mech.setComponentPoses}
                      onGlobalEstopRequest={estopAll}
                      onRegisterEstop={registerManagedSimEstop}
                    />
                  </Suspense>
                )}
                linkQualitySlot={(
                  <LinkQualityDiagSlot
                    summary={diagFeed.diagSnapshot.linkSummary}
                    selectedRobot={diagFeed.selectedLinkRobot}
                    onSelectRobot={diagFeed.setSelectedLinkRobot}
                    onReset={diagFeed.handleResetLinkQuality}
                    S={S}
                  />
                )}
                topicBrowserSlot={(
                  <TopicBrowserDiagSlot
                    S={S}
                    topics={diagFeed.diagSnapshot.topics}
                    watchedTopics={diagFeed.watchedTopics}
                    onToggleWatch={diagFeed.handleToggleWatchTopic}
                    pinnedChartTopics={diagFeed.pinnedChartTopics}
                    pinnedChartSet={diagFeed.pinnedChartSet}
                    pinnedChartSeries={diagFeed.pinnedChartSeries}
                    onTogglePinChartTopic={diagFeed.togglePinChartTopic}
                    onPinToChart={diagFeed.handlePinToChart}
                    nowMs={diagFeed.diagSnapshot.nowMs}
                  />
                )}
              />
            )}

            {currentPage === 'radio' && !replayActive && (
              <RadioFlasherPanelLazy
                active={true}
                locked={show.phase !== 'idle' || anyRobotEnabled}
                fleetTeams={activeRobots}
                initialTeam={radioTargetTeam}
                onRadioProgrammed={(team, rec) => {
                  setRadioProfiles((prev) => ({ ...prev, [team]: rec }));
                }}
              />
            )}
          </SectionErrorBoundary>

          {/* 保持 .json 演出配置包文件输入位于 .workspace-content 末位且无 data-testid，兼容 showbundle/external-import/hot-reload 冒烟 */}
          <input
            ref={editorFileRef}
            type="file"
            accept=".json,application/json"
            style={{ display: 'none' }}
            onChange={async (e) => {
              const f = e.target.files?.[0];
              if (!f) return;
              const text = await f.text();
              try {
                const v = JSON.parse(text) as {
                  type?: string;
                  show?: unknown;
                  field?: unknown;
                  audio?: unknown;
                  video?: unknown;
                  stageZones?: StageZoneConfig;
                  obstacles?: StageObstacle[];
                };
                if ((v.type === 'roboatc-show-bundle' || v.type === 'ghpaths-show-bundle') && v.show) {
                  const err = editor.loadJson(JSON.stringify(v.show));
                  applyFieldAndZones(v.field, v.stageZones);
                  editor.setObstacles(Array.isArray(v.obstacles) ? v.obstacles : []);
                  setEditorMsg(err ?? S.edBundleLoaded);
                  audioSync.replaceTrack(normalizeAudioTrack(v.audio));
                  videoSync.replaceTrack(normalizeVideoTrackConfig(v.video));
                  e.target.value = '';
                  return;
                }
              } catch { /* 非整包走裸 Show 路径 */ }
              const err = editor.loadJson(text);
              setEditorMsg(err ?? S.edLoaded);
              e.target.value = '';
            }}
          />
        </div>

        <SessionTransportBar
          S={S}
          page={currentPage}
          replayActive={replayActive}
          show={show}
          showMode={showMode}
          recording={recorder.recording}
          recordedLineCount={recorder.lineCount}
          globalEstopLatched={globalEstopLatched}
          dryTest={dryTest}
          readonlyMode={readonlyStation}
          perimeterReady={perimeterReady}
          startBlockedByPreflight={startBlockedByPreflight}
          startBlockedReason={startHardReasons.length > 0 ? startHardReasons.join(' · ') : null}
          replay={replay}
          updSession={updSession}
          updPct={updPct}
          updReady={updReady}
          updManual={updManual}
          onStartShow={() => startShow()}
          onStopShow={stopShow}
          onEstopAll={estopAll}
        />
        <WorkspaceModalsSection
          S={S}
          ladderConfirm={ladderConfirm}
          onConfirmLadderUp={(level) => changeLadder(level, 'up')}
          onCloseLadderConfirm={() => setLadderConfirm(null)}
          ceremonyOpen={ceremonyOpen}
          onCloseCeremony={() => setCeremonyOpen(false)}
          connectOpen={connectOpen}
          robots={robots}
          onNavigate={navigate}
          onCloseConnect={() => setConnectOpen(false)}
          diagOpen={diagOpen}
          diagNote={diagNote}
          onDiagNoteChange={setDiagNote}
          diagMsg={diagMsg}
          onExportDiag={() => void doExportDiag()}
          onCloseDiag={() => setDiagOpen(false)}
          noteOpen={noteOpen}
          noteDraft={noteDraft}
          noteTimeS={noteTimeS}
          onNoteDraftChange={setNoteDraft}
          onSubmitNote={submitRehearsalNote}
          onCloseNote={() => { setNoteOpen(false); setNoteDraft(''); }}
          firstRun={firstRun}
          onCloseFirstRun={() => setFirstRun(false)}
        />
      </div>
      <AppOverlaysSection
        S={S}
        aiUiOnStage={aiUiOnStage}
        aiOpen={aiOpen}
        aiPanelH={aiPanelH}
        onAiPanelHChange={setAiPanelH}
        aiCtx={aiCtx}
        onCloseAi={() => setAiOpen(false)}
        fieldMap={fieldMap}
        prefsOpen={prefsOpen}
        updateBlocked={show.phase !== 'idle'}
        onClosePrefs={() => setPrefsOpen(false)}
        onRequestDryTestOff={() => { setPrefsOpen(false); setCeremonyOpen(true); }}
        mapDlgOpen={mapDlgOpen}
        onCloseMapDlg={() => setMapDlgOpen(false)}
      />
    </main>
  );
}
