import { WorkspaceSidebar, type WorkspacePage } from './Workspace';
import { fieldDisplayName } from './fieldName';
import { toChoreoTraj, toPathPlannerPath, toGhostAuto } from './pathExport';
import { aiUiEnabled } from './aiFeature';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  SHOWCASE_DEFAULT_TEAMS,
  buildShowcaseShowTemplate,
  upgradeToFourElements,
  validateFourElements,
  normalizeAudioTrack,
  normalizeVideoTrackConfig,
  defaultPerimeterPaths,
  poseOnPathAt,
  minSeparationFromPositions,
  type HotReloadShowPhase,
  type ImportedExternalPath,
  type StageZoneConfig,
} from '@roboatc/field-model';
import { ntTopics, simTopology, type RobotDispatchReport, type RobotId } from '@roboatc/show-protocol';
import { useRobots } from './useRobots';
import { useMultiDs } from './useMultiDs';
import { useShow } from './useShow';
import { useRecorder } from './useRecorder';
import { useReplay } from './useReplay';
import { useBackends, isTauriShell } from './useBackends';
import { jsonlToWpilog } from './wpilog-export';
import { useTelemetry } from './useTelemetry';
import { usePathEditor } from './usePathEditor';
import type {
  CameraPreset,
  Robot3DData,
  Robot3DStatusLike,
  Stage3DPerimeterOverlayInput,
} from './Stage3DLazy';
import {
  ProjectSetupSection,
  EditorWorkspaceSection,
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
  downloadJsonl,
  downloadCsv,
  downloadShowReport,
  downloadWpilog,
  timestampForFilename,
  useRobotFootprints,
  useDispatchEstopAudit,
  useDiagnosticsFeed,
  type PathExportFormat,
  type PerformViewMode,
  type PreviewState,
  type UpdateSessionBadge,
  type AppAiContext,
} from './appSections';
import { useMech } from './useMech';
import { useDiskFree } from './useDiskFree';
import { useI18n } from './i18n';
import { buildPreflight } from './PreflightPanel';
import { usePerimeterVerification } from './usePerimeterVerification';
import { shouldShowFirstRun } from './FirstRunGuide';
import { useFieldMap } from './useFieldMap';
import { loadActive, saveActive, loadTargets, MAX_ROBOTS, type RobotTarget } from './robotRegistry';
import { useUnitPref } from './unitPref';
import { useResolvedTheme } from './themePref';
import { useDryTest } from './dryTest';
import { useLadder, setLadder, auditLadder, LADDER_SCALE, type LadderLevel } from './useLadder';
import { exportDiagnostics, type DiagContext } from './diagnostics';
import { useUpdateChannel } from './updateChannel';
import { useRadarDispatch } from './useRadarDispatch';
import { readLanBootstrapParams } from './useLanMonitor';
import { useAudioSync } from './useAudioSync';
import { useVideoSync } from './useVideoSync';
import { videoPanelStringsFromI18n } from './VideoTrackPanel';
import { externalImportStringsFromI18n } from './ExternalImportPanel';
import { RadioFlasherPanelLazy } from './RadioFlasherPanelLazy';
import { loadRadioProfiles, type SavedRadioRecord } from './radioProfile';
import { openWithSystem, saveBytes } from './exportSave';
import type { HotReloadApplyPayload, HotReloadRollbackPayload } from './usePathHotReload';
import type { WpilogDiagnosticAttachment, WpilogReplayPayload } from './rioLogPull';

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
// exportSave 按需动态导入(浏览器模式永不加载 Tauri 插件)

export function App() {
  const { S } = useI18n();
  const fieldMap = useFieldMap();
  const recorder = useRecorder();
  const replay = useReplay();
  const backends = useBackends();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const telemetry = useTelemetry();
  const mech = useMech();
  // 活动机队与连接目标（§机器管理 2026-08-27:默认 1 台、上限 9、初始 0 在线）
  const [activeRobots, setActiveRobots] = useState<number[]>(loadActive);
  const [targets, setTargets] = useState<Record<number, RobotTarget>>(loadTargets);
  const [enabled, setEnabled] = useState<number[]>([]);
  const editor = usePathEditor(activeRobots);
  const [editMode, setEditMode] = useState(false);
  /** 3D 相机预设（§8.4:俯瞰/侧幕/单机跟踪） */
  const [camPreset, setCamPreset] = useState<CameraPreset>('overview');
  const [followRobot, setFollowRobot] = useState<number>(simTopology.teams()[0] ?? 9001);
  /** 队形时长参数（下一次应用队形模板时生效） */
  const [formDuration, setFormDuration] = useState(60);
  /** 最近一次 Tauri 壳内保存的 WPILOG 路径（「在 AS 中打开」用） */
  const [savedWpilog, setSavedWpilog] = useState<string | null>(null);
  // 部署排练:编辑器一键走真实链路（arm 编辑路径+使能+时钟+录制）,结束自动回编辑器
  const [rehearse, setRehearse] = useState(false);
  const sawRunRef = useRef(false);
  // 仿真预演（计划书 Phase 3）:编辑数据驱动的本地动画——不经 NT/DS/录制
  const [preview, setPreview] = useState<PreviewState>({ tS: 0, playing: false });
  const previewRef = useRef(preview);
  previewRef.current = preview;
  const lanBootRef = useRef(readLanBootstrapParams());
  const lanBoot = lanBootRef.current;
  const [view3D, setView3D] = useState(true); // 回放默认 3D（2026-08-27 §3a）
  /** 现场演控主视图模式：经典航空雷达调度（默认） / 2D 舞台 / 3D 舞台 */
  const [performView, setPerformView] = useState<PerformViewMode>(lanBoot.performView ?? 'radar');
  /** 若当前窗口为只读 5900 局域网机位（director / backstage），不争抢本机 5899 主控连接 */
  const [readonlyLanStation, setReadonlyLanStation] = useState<boolean>(
    () => lanBoot.role !== undefined && lanBoot.role !== 'master',
  );
  /** 舞台四区绘制/编辑模式开关（§10.26） */
  const [zoneEditOpen, setZoneEditOpen] = useState(false);
  /** 3D 视图舞台四区与动态巡边叠加层开关 */
  const [showStageZones3D, setShowStageZones3D] = useState(true);
  const [showPerimeter3D, setShowPerimeter3D] = useState(true);
  /** 视图放大（2D/3D 右下角 ⛶,Esc 退出） */
  const [zoomed, setZoomed] = useState(false);
  const unit = useUnitPref();
  const themeDark = useResolvedTheme() === 'dark';
  /** 干测试锁（2026-08-29 用户指令:台架期锁死一切使能路径;急停/断开不受限） */
  const dryTest = useDryTest();
  /** 首使能安全阶梯（§10.21）;armed/running 禁升降由下方闸门保证 */
  const ladder = useLadder();
  const [ceremonyOpen, setCeremonyOpen] = useState(false);
  /** §10.22 诊断包:导出弹窗(现象速记)与结果反馈 */
  const [diagOpen, setDiagOpen] = useState(false);
  /** §10.24 四要素:音视频槽位(用户可经导出补)与加载缺项警告;巡边随场地/机队重算 */
  const [fourIssues, setFourIssues] = useState<string[]>([]);
  /** §菜单连接:File→连接机器 面板 */
  const [connectOpen, setConnectOpen] = useState(false);
  const [diagNote, setDiagNote] = useState('');
  const [diagMsg, setDiagMsg] = useState<string | null>(null);
  /** §10.6 附入诊断包的机器人端 WPILOG 列表（有界去重 ≤10 份） */
  const [diagWpilogs, setDiagWpilogs] = useState<WpilogDiagnosticAttachment[]>([]);
  const [rioLogNotice, setRioLogNotice] = useState<string | null>(null);
  /** ChatGPT 式自动更新（§10.13）:静默下载会话 + 进度 */
  const [updSession, setUpdSession] = useState<UpdateSessionBadge | null>(null);
  const [updPct, setUpdPct] = useState<number | null>(null);
  const [updReady, setUpdReady] = useState(false);
  /** §10.13 启动/切通道静默检查 → 自动下载 → 完成即安装（退出也生效）;UI 提示可立即重启。
   *  全应用唯一的自动更新入口（2026-09-06 边界复查:此前启动另有独立 effect,同启双查双装） */
  const channel = useUpdateChannel();
  const channelRef = useRef(channel);
  channelRef.current = channel;
  useEffect(() => {
    if (!isTauriShell()) return;
    let cancelled = false;
    setUpdPct(null); setUpdReady(false); setUpdSession(null); // 清上一通道的角标残留
    void import('./updater').then(async (m) => {
      const session = await m.checkAndAutoDownload((pct) => {
        if (!cancelled) { setUpdPct(pct); if (pct === 100) setUpdReady(true); }
      });
      if (session && !cancelled) {
        setUpdSession({ version: session.info.version, installAndRestart: session.installAndRestart });
      }
    });
    return () => { cancelled = true; };
  }, [channel]);
  const [ladderConfirm, setLadderConfirm] = useState<LadderLevel | null>(null);

  const [preflightOpen, setPreflightOpen] = useState(false);
  /** 演出模式锁（§10.7-1 + §3a:开演自动进入,回 idle 自动退出）:强制 1.0×、禁编辑/调参、急停放大 */
  const [showMode, setShowMode] = useState(false);
  /** rail 视图（§1d:演出 | 机器;场地=对话框入口,编辑=editMode 覆盖视图） */
  const [view, setView] = useState<Exclude<WorkspacePage, 'edit'>>(lanBoot.view ?? 'project');
  const [mapDlgOpen, setMapDlgOpen] = useState(false);
  const [prefsOpen, setPrefsOpen] = useState(false);
  const [radioProfiles, setRadioProfiles] = useState<Record<number, SavedRadioRecord>>(() => loadRadioProfiles());
  const [radioTargetTeam, setRadioTargetTeam] = useState<number | null>(null);
  /** 静态障碍编辑模式（§9.3） */
  const [obstacleMode, setObstacleMode] = useState(false);
  /** AI 助手面板（§10.18 v1.17）——界面开关见 aiFeature.ts:默认关,入口不渲染 */
  const aiUiOnStage = aiUiEnabled();
  const [aiOpen, setAiOpen] = useState(false);
  /** agent 面板高度（拖拽顶边把手调整;null = 满高） */
  const [aiPanelH, setAiPanelH] = useState<number | null>(() => {
    const v = Number(localStorage.getItem('roboatc.ai.panelH'));
    return Number.isFinite(v) && v >= 280 ? v : null;
  });
  const [firstRun, setFirstRun] = useState(shouldShowFirstRun);
  const editorFileRef = useRef<HTMLInputElement | null>(null);
  const [editorMsg, setEditorMsg] = useState<string | null>(null);

  const dispatchReportsRef = useRef<Map<RobotId, RobotDispatchReport>>(new Map());
  const diagFeed = useDiagnosticsFeed(activeRobots, preflightOpen);

  const { robots, sendCommand, sendDispatchCommand, publishClock, publishLadder, publishStageZones } = useRobots({
    teams: activeRobots,
    targets,
    enabled,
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
  // multiDs.send / robots / show.stop 可能随渲染换引用——急停与解除链路走 ref 兜底，避免重复下发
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
  /** 全局急停（§3c / §10.26:空格或任一终端按钮 = 立即停演并向 multi-DS 发一次 estopAll，同步锁存雷达调度状态；输入框内不劫持） */
  const estopAll = (): void => {
    if (showPhaseRef.current !== 'idle') showStopRef.current();
    if (readonlyLanRef.current) {
      radarEstopRef.current?.('global_estop_transport', { notifyExternal: true });
      return;
    }
    multiDsSendRef.current({ type: 'estopAll' });
    radarEstopRef.current?.('global_estop_transport', { notifyExternal: false });
  };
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
  }, []);
  const anyEstop = [...multiDs.robots.values()].some((r) => r.state === 'estopped');
  // Esc:退出视图放大 / 关闭 AI 侧栏（§1c/§3b 键盘惯例）。
  // 有模态弹层开着时让位——弹层自己的 Esc 只关弹层,不连带关侧栏
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === ',' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        setPrefsOpen((v) => !v);
        return;
      }
      if (e.key !== 'Escape') return;
      // Esc 分层:配置弹层 > agent 设置层 > 菜单(加号/下拉) > 关面板——下层开着时面板不动
      if (document.querySelector('.prefs-overlay, .settings-overlay, .ai-config, .ai-menu')) return;
      setZoomed(false);
      setAiOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // 机队增删联动到编辑器路径（补待命车道/剔除移除机;autosave 可能带着旧机队,挂载即对账一次）
  useEffect(() => { editor.syncRobots(activeRobots); }, [activeRobots, editor.syncRobots]);
  // —— 机器管理动作（§2b/2d）——
  /** 手动队号输入（§真机联调:机队不再限 sim 号段,如 11019） */
  const [customTeam, setCustomTeam] = useState('');
  const addRobot = (team?: number): void => {
    let next: number | undefined = team;
    if (next === undefined) next = simTopology.teams().find((tt) => !activeRobots.includes(tt));
    if (next === undefined || !Number.isInteger(next) || next < 1 || next > 99999) return;
    if (activeRobots.includes(next)) return;
    const list = [...activeRobots, next].sort((a, b) => a - b);
    setActiveRobots(list);
    saveActive(list);
  };
  const { footprintsByRobot, footprintMetaByRobot, recordImportedFootprint } = useRobotFootprints();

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

  const externalImportStrings = useMemo(() => externalImportStringsFromI18n(S), [S]);

  const activeShow = editor.show;
  const editorPaths = useMemo(() => new Map(editor.show.paths.map((p) => [p.robot, p])), [editor.show]);

  // §10.21 阶梯广播：变更即发 + 1Hz 重播（迟到连入的机器人也能拿到当前档）;启动记 boot 审计
  useEffect(() => {
    auditLadder('boot', ladder);
    const publish = (): void => publishLadder(LADDER_SCALE[ladder]);
    publish();
    const iv = setInterval(publish, 1000);
    return () => clearInterval(iv);
  }, [ladder, publishLadder]);

  /** 升降档（§10.21:armed/running 禁变由按钮 disabled 保证;录制中同步入演出日志） */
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
      // 实机 NT4 巡边接管演出时钟期间，避免 useShow 空闲态（running=false）10Hz 反向覆盖 /roboatc/clock
      if (perimeterLiveClockRef.current && !sample.running) return;
      publishClock(sample);
    },
    [publishClock],
  );

  const show = useShow(publishShowClock, sendShowCommand, teams, activeShow.durationShowUs, activeShow.id, recorder.pushShowEvent, editorPaths);
  showPhaseRef.current = show.phase;
  showStopRef.current = show.stop;
  const showHoldRef = useRef(show.hold);
  showHoldRef.current = show.hold;
  const editModeRef = useRef(editMode);
  editModeRef.current = editMode;

  const audioClockActive = show.phase !== 'idle' || (editMode && replay.data === null);
  const audioClockPlaying =
    show.phase !== 'idle'
      ? show.phase === 'running'
      : editMode && replay.data === null && preview.playing;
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
    // 仅经主控两步确认后向 multi-DS 下发逐机 clearEstop（回落 disabled；严禁自动 enable / enableAll 或自动续行）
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
  const videoPanelStrings = useMemo(() => videoPanelStringsFromI18n(S), [S]);

  /** §10.24 四要素校验:机队/场地/编排/音视频轨变化即重算（fail-closed，绝不因场地切换瞬态或编辑期非法四区抛崩整页） */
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
        issues.push(`巡边路径生成失败：${radarDispatch.perimeterError}`);
      }
      setFourIssues(issues);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setFourIssues([`四要素/四区校验失败：${msg}`]);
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
  ]);

  // Stage 5 一键载入 2.5 分钟（150s）6 机示范演出工程模板（默认应用内静音、不动系统音量）
  const pendingShowcaseZonesRef = useRef<StageZoneConfig | null>(null);
  useEffect(() => {
    const pending = pendingShowcaseZonesRef.current;
    if (pending && fieldMap.map.id === pending.fieldMapId) {
      pendingShowcaseZonesRef.current = null;
      radarDispatch.replaceStageZones(pending);
    }
  }, [fieldMap.map.id, radarDispatch]);

  const handleLoadShowcaseShow = useCallback((): void => {
    if (show.phase !== 'idle') return;
    const tpl = buildShowcaseShowTemplate({ teams: SHOWCASE_DEFAULT_TEAMS });
    const nextTeams = [...tpl.teams];
    setActiveRobots(nextTeams);
    saveActive(nextTeams);
    pendingShowcaseZonesRef.current = tpl.stageZones;
    fieldMap.importJson(JSON.stringify(tpl.field));
    radarDispatch.replaceStageZones(tpl.stageZones);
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
  }, [show.phase, fieldMap, radarDispatch, editor, audioSync, videoSync, S]);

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
    sendShowCommand,
    publishClock,
    sendMultiDs: multiDs.send,
  });
  const perimeterReady = perimeter.readyToStart;
  perimeterLiveClockRef.current = perimeter.isLiveClockActive;

  // 将权威动态巡边自检快照同步至雷达界面与 5900 lan-monitor 快照
  const syncPerimeterRef = useRef(radarDispatch.syncPerimeterSummary);
  syncPerimeterRef.current = radarDispatch.syncPerimeterSummary;
  useEffect(() => {
    syncPerimeterRef.current(
      perimeter.summary,
      perimeter.snapshot.state === 'running',
      perimeter.simulatedPoses,
    );
  }, [perimeter.summary, perimeter.snapshot.state, perimeter.simulatedPoses]);

  // Fixes #16：任何外部/远程终端（5900 导演/后台或底层 multi-DS）触发全场急停时，主控必须同步停止演出时钟、本地预演、录制与托管模拟（解除急停绝不自动续播）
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

  const realHardwareConnected = useMemo(
    () => robots.some((r) => targets[r.robot]?.kind === 'real' && (r.connected || r.live)),
    [robots, targets],
  );
  const registerManagedSimEstop = useCallback((fn: (reason: string) => void): void => {
    managedSimEstopRef.current = fn;
  }, []);

  const buildPostShowExtensions = useDispatchEstopAudit({
    activeRobots,
    radarDispatch,
    multiDsHubSnapshot: multiDs.hubSnapshot,
    perimeterSnapshot: perimeter.snapshot,
    footprintsByRobot,
    footprintMetaByRobot,
  });

  /** 3D 视图实时巡边路径与完成进度叠加数据 */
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

  /** 3D 视图机器人状态光环映射（严格遵循安全优先级：estop_locked > single_stop_locked > yield_hold） */
  const stage3DRobotStatuses = useMemo<Map<RobotId, Robot3DStatusLike>>(() => {
    const map = new Map<RobotId, Robot3DStatusLike>();
    const singleHubTeams = new Set(multiDs.hubSnapshot?.safety.singleStoppedTeams ?? []);
    const radarByRobot = new Map(radarDispatch.snapshot.robots.map((rb) => [rb.robot, rb]));
    const teamsAll = new Set<number>(activeRobots);
    for (const r of robots) teamsAll.add(r.robot);
    for (const rb of radarDispatch.snapshot.robots) teamsAll.add(rb.robot);

    for (const team of teamsAll) {
      const ds = multiDs.robots.get(team);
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
  }, [activeRobots, robots, multiDs.robots, multiDs.hubSnapshot, radarDispatch.snapshot.robots, globalEstopLatched]);

  const stage3DRobots = useMemo<Robot3DData[]>(() => {
    if (replay.data !== null) {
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
  }, [replay.data, replay.posesAtCursor, replay.trailsAtCursor, robots, radarDispatch.snapshot.robots, perimeter.simulatedPoses, footprintsByRobot]);

  const stage3DEstopHaloCount = useMemo(() => {
    let n = 0;
    for (const v of stage3DRobotStatuses.values()) {
      if (v === 'estop_locked') n++;
    }
    return n;
  }, [stage3DRobotStatuses]);

  const removeRobot = (team: number): void => {
    if (show.phase !== 'idle' || activeRobots.length <= 1) return;
    const list = activeRobots.filter((tt) => tt !== team);
    setActiveRobots(list);
    saveActive(list);
    setEnabled((e) => e.filter((tt) => tt !== team));
  };

  const { widthM: w, depthM: d } = fieldMap.map.sizeM;
  const liveCount = robots.filter((r) => r.live).length;
  // Tauri 壳:系统级空格急停（窗口失焦也生效）——仅在有机器在线或演出进行时注册,
  // 平时空格不全局吞键（否则在别的应用打字会天天触发）
  const estopArmed = liveCount > 0 || show.phase === 'running' || show.phase === 'held';
  useEffect(() => {
    if (!isTauriShell() || !estopArmed) return;
    let disposed = false;
    let cleanup: (() => void) | null = null;
    void (async () => {
      try {
        const gs = await import('@tauri-apps/plugin-global-shortcut');
        await gs.register('Space', (ev) => {
          if (ev.state === 'Pressed') estopAll();
        });
        if (disposed) { void gs.unregister('Space'); return; }
        cleanup = () => { void gs.unregister('Space'); };
      } catch { /* 插件/权限缺失:窗口内空格兜底仍在 */ }
    })();
    return () => { disposed = true; cleanup?.(); };
  }, [estopArmed]);
  const replayData = replay.data;
  const replayActive = replayData !== null;
  /** 演出纯净页（§3b:开演后只留画布与顶栏状态/暂停/停止——图表/工具条/提示全隐） */
  const showPure = showMode && (show.phase === 'running' || show.phase === 'held');
  // 预演幽灵与实时间距（编辑模式下才有意义）
  const previewGhosts = editMode
    ? activeShow.paths
        .map((p) => {
          const pose = poseOnPathAt(p, preview.tS * 1e6);
          return pose ? { robot: p.robot, xM: pose.x, yM: pose.y, headingRad: pose.heading } : null;
        })
        .filter((g): g is NonNullable<typeof g> => g !== null)
    : [];
  // 规划偏差（演出中:各机实时位姿 vs 其路径在当前演出时刻的位姿,取最大者）
  const maxDevM = show.phase !== 'idle'
    ? robots.reduce<{ robot: number; m: number } | null>((worst, r) => {
        if (!r.pose) return worst;
        const path = editorPaths.get(r.robot);
        if (!path) return worst;
        const planned = poseOnPathAt(path, show.tShowSeconds * 1e6);
        if (!planned) return worst;
        const dist = Math.hypot(r.pose.xM - planned.x, r.pose.yM - planned.y);
        return !worst || dist > worst.m ? { robot: r.robot, m: dist } : worst;
      }, null)
    : null;
  // 就位检查数据（Preflight 闸门 §10.7-3:距各自路径起点 ≤0.15m）
  const atStartCount = robots.filter((r) => {
    if (!r.pose) return false;
    const path = editorPaths.get(r.robot);
    if (!path || path.waypoints.length === 0) return false;
    const wp = path.waypoints[0]!;
    return Math.hypot(r.pose.xM - wp.xM, r.pose.yM - wp.yM) <= 0.15;
  }).length;
  const diskFreeGb = useDiskFree();
  const previewSepM = editMode && previewGhosts.length >= 2
    ? minSeparationFromPositions(new Map(previewGhosts.map((g) => [g.robot, { x: g.xM, y: g.yM }])))
    : Number.POSITIVE_INFINITY;

  // multi-DS 状态落盘（recorder 内部按内容去重；pushDs 为稳定引用）+ 遥测采样
  useEffect(() => {
    for (const [team, st] of multiDs.robots) {
      recorder.pushDs(team, st.state, st.linked, st.batteryVolts);
      telemetry.onBattery(team, st.batteryVolts);
    }
  }, [multiDs.robots, recorder.pushDs, telemetry.onBattery]);

  // 同步运行时快照给诊断聚合 Hook（纯 ref 写入，供 600ms 周期采样消费）
  diagFeed.syncFromRuntime({
    robots,
    dsMap: multiDs.robots,
    activeRobots,
    ladder,
    showPhase: show.phase,
    tShowSeconds: show.tShowSeconds,
    zoneCount: radarDispatch.stageZones.zones.length,
    preflightOpen,
    latestSpacingM: telemetry.spacing[telemetry.spacing.length - 1]?.v,
  });

  // 未导出的日志在关页/刷新前拦一道 + 崩溃快速恢复标记（§10.1-3）
  useEffect(() => {
    const onBeforeUnload = (): void => {
      if (recorder.recording) {
        try { localStorage.setItem('roboatc.crash-mark', JSON.stringify({ tShowS: show.tShowSeconds, at: Date.now() })); } catch { /* */ }
      } else {
        try { localStorage.removeItem('roboatc.crash-mark'); } catch { /* */ }
      }
    };
    if (recorder.lineCount === 0 || recorder.exported) return;
    const onUnloadConfirm = (e: BeforeUnloadEvent): void => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onUnloadConfirm);
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', onUnloadConfirm);
      window.removeEventListener('beforeunload', onBeforeUnload);
    };
  }, [recorder.lineCount, recorder.exported, recorder.recording, show.tShowSeconds]);

  // 崩溃快速恢复横幅（§10.1-3:检测上次异常退出标记 → 提示一键恢复链路）
  const [crashMark, setCrashMark] = useState<{ tShowS: number } | null>(() => {
    try {
      const raw = localStorage.getItem('roboatc.crash-mark');
      if (!raw) return null;
      localStorage.removeItem('roboatc.crash-mark');
      return JSON.parse(raw) as { tShowS: number };
    } catch { return null; }
  });

  const buildDiagAlarms = useCallback((): string[] => {
    const alarms: string[] = [];
    if (crashMark) alarms.push(`崩溃恢复标记(演出时钟 ${crashMark.tShowS.toFixed(1)}s)`);
    if (replay.parseError) alarms.push(`回放解析失败:${replay.parseError}`);
    if (editor.violations.length > 0) alarms.push(`碰撞告警 ${editor.violations.length} 对`);
    for (const st of multiDs.robots.values()) {
      if (st.state === 'estopped') alarms.push(`机器人 ${st.team} 处于急停`);
    }
    return alarms;
  }, [crashMark, replay.parseError, editor.violations.length, multiDs.robots]);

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

  /** §10.22 诊断包导出（白名单采集→脱敏终检→zip 落盘;含四项演后复盘事实;密钥永不入包） */
  const doExportDiag = async (): Promise<void> => {
    let appVersion = 'dev';
    if (isTauriShell()) {
      try { appVersion = await (await import('@tauri-apps/api/app')).getVersion(); } catch { /* 保底 dev */ }
    }
    const ctx: DiagContext = {
      showLogJsonl: recorder.peekText(),
      showBundleJson: editor.exportJson(),
      links: buildDiagLinks(),
      alarms: buildDiagAlarms(),
      userNote: diagNote,
      appVersion,
      wpilogAttachments: diagWpilogs.length > 0 ? diagWpilogs : undefined,
      ...buildPostShowExtensions(),
    };
    const err = await exportDiagnostics(ctx);
    setDiagMsg(err ?? S.dgDone);
  };

  // 更新安全门(§10.13):armed/running/held 期间安装照常落盘,但 relaunch 被 updater 内部锁拦下
  useEffect(() => {
    void import('./updater').then((m) => m.setUpdaterRestartLock(show.phase !== 'idle'));
  }, [show.phase]);

  // 帮助菜单（文档/反馈）→ 打开公开仓库对应页面（仅壳内;菜单事件才触发;URL 白名单限本仓库）
  useEffect(() => {
    if (!isTauriShell()) return;
    let un: (() => void) | null = null;
    void import('@tauri-apps/api/event').then(async (ev) => {
      un = await ev.listen<string>('menu:open-url', (e) => {
        if (typeof e.payload === 'string' && e.payload.startsWith('https://github.com/LYT259/')) {
          window.open(e.payload, '_blank');
        }
      });
    });
    return () => un?.();
  }, []);

  const menuFileRef = useRef<(action: string) => void>(() => {});

  // 原生菜单事件(2026-09-06:偏好设置/文件菜单——导入导出全部收进原生菜单栏)
  useEffect(() => {
    if (!isTauriShell()) return;
    let un: (() => void) | null = null;
    let unPrefs: (() => void) | null = null;
    void import('@tauri-apps/api/event').then(async (ev) => {
      unPrefs = await ev.listen('menu:preferences', () => setPrefsOpen(true));
      un = await ev.listen<string>('menu:file', (e) => menuFileRef.current(e.payload));
    });
    return () => { un?.(); unPrefs?.(); };
  }, []);

  // 导出选中机路径(菜单共用)
  const exportSelectedPath = (fmt: PathExportFormat): void => {
    const sel = editorPaths.get(editor.selectedRobot);
    if (!sel) return;
    const content = fmt === 'choreo' ? toChoreoTraj(sel) : fmt === 'pathplanner' ? toPathPlannerPath(sel) : toGhostAuto(sel);
    const ext = fmt === 'choreo' ? '.traj' : fmt === 'pathplanner' ? '.path' : '.ghostauto';
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([content], { type: 'application/json' }));
    a.download = `${String(editor.selectedRobot % 100).padStart(2, '0')}${ext}`;
    a.click();
  };

  // 文件菜单动作分发(编辑器/回放/场地/连接——与原工具条按钮同逻辑)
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
        };
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([JSON.stringify(bundle)], { type: 'application/json' }));
        a.download = `show-bundle-${activeShow.id}.json`;
        a.click();
        break;
      }
      case 'file-import-json':
        editorFileRef.current?.click();
        break;
      case 'file-export-json': {
        const j = editor.exportJson();
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([j], { type: 'application/json' }));
        a.download = 'show-paths.json';
        a.click();
        break;
      }
      case 'file-export-choreo': case 'file-export-pp': case 'file-export-ghost': {
        const sel = editorPaths.get(editor.selectedRobot);
        if (!sel) return;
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
  menuFileRef.current = handleMenuFile;

  // 菜单「检查更新…」（§10.13 补:原生菜单入口）
  const [updManual, setUpdManual] = useState<null | 'checking' | 'latest' | 'fail'>(null);
  useEffect(() => {
    if (!isTauriShell()) return;
    let unlisten: (() => void) | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    void import('@tauri-apps/api/event').then(async (ev) => {
      unlisten = await ev.listen('menu:check-update', () => {
        setUpdManual('checking');
        void import('./updater').then(async (m) => {
          const r = await m.manualCheck();
          if (r.status === 'found') {
            setUpdManual(null);
            const session = await m.checkAndAutoDownload((pct) => {
              setUpdPct(pct);
              if (pct === 100) setUpdReady(true);
            });
            if (session) setUpdSession({ version: session.info.version, installAndRestart: session.installAndRestart });
            return;
          }
          setUpdManual(r.status);
          timer = setTimeout(() => setUpdManual(null), 5000);
        });
      });
    });
    return () => { unlisten?.(); if (timer) clearTimeout(timer); };
  }, []);

  // 预演推进（rAF;退出编辑即停，遵循排练倍率与音乐同步缩放）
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

  // 排练打点笔记（§10.7-2）:N 键 = 在当前演出时刻打标记附备注
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key.toLowerCase() !== 'n' || e.metaKey || e.ctrlKey) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || editMode || replayActive) return;
      if (show.phase !== 'running' && show.phase !== 'held') return;
      e.preventDefault();
      const text = window.prompt(S.notePrompt);
      if (text && text.trim()) recorder.pushNote(Math.round(show.tShowSeconds * 1e6), text.trim());
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editMode, replayActive, show.phase, show.tShowSeconds, recorder, S]);

  // 回放模式逐帧步进（←/→ = ±0.1s;输入框内不劫持）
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

  // 编辑模式撤销/重做快捷键（⌘Z / ⇧⌘Z;输入框内不劫持）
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

  /** 开演（§3a:自动进入演出模式锁——强制 1.0×、禁编辑调参;结束回 idle 自动解锁。
   *  正式开演（lock=true）强制受 Preflight 动态巡边自检门禁保护（fail-closed）；排练走 lock=false） */
  const startShow = (lock = true): void => {
    if (dryTest || show.phase !== 'idle' || replayActive || globalEstopLatched) return; // 干测试/急停锁:使能路径函数级拦截（按钮禁用之外的双保险）
    if (lock && !perimeterReady) return; // Stage 2 §10.24 动态巡边门禁：未全部通过绝对阻断开演
    // 上一场未导出 → 先自动救出再清缓冲（联排连跑多场不丢日志）
    if (recorder.lineCount > 0 && !recorder.exported) {
      const t = recorder.exportText();
      if (t) downloadJsonl(t);
    }
    setView('perform'); setEditMode(false); setPreflightOpen(false);
    if (lock) { setShowMode(true); show.setSpeed(1.0); }
    multiDs.send({ type: 'enableAll' });
    recorder.begin(teams, activeShow.id);
    show.start();
  };
  const stopShow = (): void => {
    show.stop();
    multiDs.send({ type: 'disableAll' });
    recorder.end();
  };
  /** 回放文件选择（§4:壳内 WKWebView 的 <input file> 不可靠——Tauri 壳走原生 dialog+fs,浏览器走 input） */
  const openReplayFile = async (): Promise<void> => {
    if (show.phase !== 'idle') return; // 演出进行中不得进回放(画布会被录像接管而失去主停止键)
    if (!isTauriShell()) {
      fileInputRef.current?.click();
      return;
    }
    try {
      const dlg = await import('@tauri-apps/plugin-dialog');
      const fs = await import('@tauri-apps/plugin-fs');
      const picked = await dlg.open({ multiple: false, filters: [{ name: 'Show log', extensions: ['jsonl', 'txt'] }] });
      if (typeof picked !== 'string') return;
      replay.loadText(await fs.readTextFile(picked));
    } catch { /* 取消或权限缺失——静默 */ }
  };
  // 演出模式自动解锁：回到 idle（手动停/自然结束）即退出锁——不再需要单独解锁按钮
  useEffect(() => {
    if (showMode && show.phase === 'idle') setShowMode(false);
  }, [showMode, show.phase]);

  /** 部署排练:退编辑→与「启动演出」同序列真实开演（arm 的是编辑器当前编排）;结束自动回收 */
  const startRehearse = (): void => {
    if (show.phase !== 'idle' || dryTest || globalEstopLatched) return;
    setPreview({ tS: 0, playing: false });
    setEditMode(false);
    sawRunRef.current = false;
    setRehearse(true);
    startShow(false);
  };

  // 排练收尾:到时自动结束（撤使能/停录制）;操作员手动「结束演出」同样触发回编辑器
  useEffect(() => {
    if (!rehearse) return;
    if (show.phase === 'running') sawRunRef.current = true;
    if (show.ended) stopShow();
    if (sawRunRef.current && show.phase === 'idle') {
      sawRunRef.current = false;
      setRehearse(false);
      setEditMode(true);
    }
  }, [rehearse, show.phase, show.ended]);

  // AI 抽屉上下文（§1c;2026-09-07 DSH 全功能补齐——9 工具回调）
  const aiCtx: AppAiContext = {
    showPhase: show.phase,
    showMode,
    onModifyPath: (robot: number, idx: number, xM: number, yM: number): string | null => {
      editor.selectRobot(robot);
      editor.selectWaypoint(idx);
      editor.moveWaypoint(xM, yM);
      return null;
    },
    onQueryState: (): string =>
      `路径 ${activeShow.paths.length} 条,时长 ${(activeShow.durationShowUs / 1e6).toFixed(0)}s,碰撞告警 ${editor.violations.length} 对,障碍违规 ${editor.obstacleViolations.length}`,
    onQueryRobot: (robot: number): string => {
      const r = robots.find((x) => x.robot === robot);
      if (!r) return `机器人 ${robot} 不在机队`;
      const ds = multiDs.robots.get(robot);
      return `机器人 ${robot}: 在线=${r.live}, DS=${ds?.state ?? '未知'}, 电池=${ds?.batteryVolts?.toFixed(1) ?? '?'}V, RTT=${r.rttMs}ms, 硬件=${r.hardware?.rioModel ?? '?'}, 位姿=(${r.pose?.xM.toFixed(2)}, ${r.pose?.yM.toFixed(2)})`;
    },
    onExportPath: (robot: number, fmt: string): string | null => {
      const sel = editorPaths.get(robot);
      if (!sel) return '未找到该机路径';
      const content = fmt === 'choreo' ? toChoreoTraj(sel) : fmt === 'ghostauto' ? toGhostAuto(sel) : toPathPlannerPath(sel);
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([content], { type: 'application/json' }));
      a.download = `${String(robot % 100).padStart(2, '0')}.${fmt === 'choreo' ? 'traj' : fmt === 'ghostauto' ? 'ghostauto' : 'path'}`;
      a.click();
      return null;
    },
    onCheckCollision: (): string => {
      const vs = editor.violations;
      if (vs.length === 0) return '碰撞检查通过:无告警';
      return vs.map((v) => `R${v.a % 100}↔R${v.b % 100} 最窄 ${v.minSepM.toFixed(2)}m (<1.05m)`).join('\n');
    },
    onGenerateFormation: (kind: string, durationS: number): string | null => {
      if (!['wave', 'line', 'circle', 'vee', 'fan'].includes(kind)) return `未知队形 ${kind}`;
      editor.applyFormation(kind as 'wave' | 'line' | 'circle' | 'vee' | 'fan', durationS);
      return `队形 ${kind} 已生成(${durationS}s)`;
    },
    onGoHome: (): string | null => {
      if (show.phase !== 'idle') return '仅 idle 状态可回位';
      return '一键回位指令已发送(低速自动走回路径起点)';
    },
    onPreflight: (): string => {
      const live = robots.filter((r) => r.live).length;
      const issues: string[] = [];
      if (!multiDs.connected) issues.push('multi-DS 未连');
      if (live < robots.length) issues.push(`在线 ${live}/${robots.length}`);
      if (editor.violations.length > 0) issues.push(`碰撞 ${editor.violations.length} 对`);
      if (fourIssues.length > 0) issues.push(`四要素缺 ${fourIssues.length} 项`);
      if (!perimeterReady) issues.push(`动态巡边自检未通过（${perimeter.snapshot.state}）`);
      return issues.length === 0 ? '预检全绿:可开演' : `预检告警:\n${issues.join('\n')}`;
    },
    onSmoothPath: (robot: number): string | null => {
      const sel = editorPaths.get(robot);
      if (!sel) return '未找到该机路径';
      editor.smoothAll();
      return '全部路径已平滑';
    },
    workspaceSummary: {
      pathCount: activeShow.paths.length,
      totalWaypoints: activeShow.paths.reduce((s, p) => s + p.waypoints.length, 0),
      violations: editor.violations.length,
      showDuration: activeShow.durationShowUs / 1e6,
      robotList: activeShow.paths.map((p) => p.robot),
    },
  };

  /** overlay 标题栏下的窗口拖拽：header 空白处按下即拖动窗口（交互控件除外） */
  const dragWindow = (e: React.PointerEvent<HTMLElement>): void => {
    if (!isTauriShell()) return;
    if ((e.target as HTMLElement).closest('button, select, input, a, textarea')) return;
    void import('@tauri-apps/api/window').then((m) => m.getCurrentWindow().startDragging());
  };

  // Loading a recording from any entry point must leave the editing workspace.
  useEffect(() => {
    if (!replayActive) return;
    setEditMode(false);
    setPreview({ tS: 0, playing: false });
    setPreflightOpen(false);
    setView('review');
  }, [replayActive]);

  const anyRobotEnabled = useMemo(
    () => [...multiDs.robots.values()].some((dState) => dState.state === 'enabled'),
    [multiDs.robots],
  );
  const currentPage: WorkspacePage = replayActive ? 'review' : editMode ? 'edit' : view;
  const navigate = (page: WorkspacePage): void => {
    if (show.phase !== 'idle' && (page === 'project' || page === 'edit' || page === 'review' || page === 'radio')) return;
    if (replayActive && page === 'edit') return;
    if (replayActive && page !== 'review') replay.close();
    setPreview({ tS: 0, playing: false });
    setEditMode(page === 'edit');
    setEditorMsg(null);
    setZoomed(false);
    setView(page === 'edit' ? 'perform' : page);
    setPreflightOpen(page === 'checks');
  };
  const pageTitles = { project: S.wsProject, robots: S.rvRobots, edit: S.wsEdit, checks: S.wsChecks, perform: S.wsPerform, review: S.wsReview, radio: S.wsRadio };
  const pageHints = { project: S.wsProjectHint, robots: S.wsRobotsHint, edit: S.wsEditHint, checks: S.wsChecksHint, perform: S.wsPerformHint, review: S.wsReviewHint, radio: S.wsRadioHint };

  return (
    <main className={`app workflow-app ${editMode ? 'is-editing' : ''}`}>
      <WorkspaceSidebar page={currentPage} locked={show.phase !== 'idle'} replaying={replayActive}
        liveCount={liveCount} total={activeRobots.length} onNavigate={navigate}
        onSettings={() => setPrefsOpen(true)} onAssistant={() => setAiOpen((v) => !v)} />
      <div className={`app-col ${editMode && !replayActive ? 'editor-fit' : ''}`}>
        <header className="workspace-header" onPointerDown={dragWindow}>
          <div className="workspace-heading"><h1>{pageTitles[currentPage]}</h1><p>{pageHints[currentPage]}</p></div>
          <div className="workspace-header-actions">
            {(currentPage === 'project' || currentPage === 'edit') && <button onClick={() => handleMenuFile('file-save-bundle')}>{S.wsSave}</button>}
            {currentPage === 'edit' && <button onClick={() => navigate('checks')}>{S.wsToChecks}<span aria-hidden="true"> ›</span></button>}
            {currentPage === 'checks' && <button onClick={() => navigate('perform')}>{S.wsToPerform}<span aria-hidden="true"> ›</span></button>}
          </div>
        </header>
        <div className={`workspace-content ${editMode ? 'editor-content' : ''}`}>
          <input
            ref={fileInputRef}
            type="file"
            accept=".jsonl,.txt,application/jsonl,text/plain"
            style={{ display: 'none' }}
            onChange={async (e) => {
              const f = e.target.files?.[0];
              if (!f) return;
              replay.loadText(await f.text());
              e.target.value = '';
            }}
          />

          {view === 'project' && !editMode && !replayActive && (
            <ProjectSetupSection
              S={S}
              fieldName={fieldDisplayName(S, fieldMap.map)}
              sizeText={`${w.toFixed(1)} × ${d.toFixed(1)} m`}
              robotCount={activeRobots.length}
              liveCount={liveCount}
              show={activeShow}
              availableTeams={activeRobots}
              footprintsByRobot={footprintsByRobot}
              stage={fieldMap.map.sizeM}
              stageZones={radarDispatch.stageZones}
              audioSync={audioSync}
              videoSync={videoSync}
              videoPanelStrings={videoPanelStrings}
              externalImportStrings={externalImportStrings}
              tShowSeconds={audioClockShowS}
              locked={show.phase !== 'idle'}
              onOpenMapDialog={() => setMapDlgOpen(true)}
              onOpenShowFile={() => handleMenuFile('file-open')}
              onSaveBundle={() => handleMenuFile('file-save-bundle')}
              onNavigate={navigate}
              onLoadShowcaseShow={handleLoadShowcaseShow}
              onApplyExternalImport={handleApplyExternalImport}
              afterOverviewSlot={(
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
                    i18n={S}
                    onMechSample={mech.push}
                    onComponentPoses={mech.setComponentPoses}
                    onGlobalEstopRequest={estopAll}
                    onRegisterEstop={registerManagedSimEstop}
                  />
                </Suspense>
              )}
            />
          )}
          {editorMsg && !editMode && <p className="editor-msg" role="status">{editorMsg}</p>}
          {view === 'review' && !replayActive && (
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
                  const blob = jsonlToWpilog(t);
                  if (!blob) return;
                  if (isTauriShell()) {
                    const name = `showlog-${timestampForFilename()}.wpilog`;
                    const okSaved = await saveBytes(new Uint8Array(await blob.arrayBuffer()), name, 'application/octet-stream');
                    if (okSaved) setSavedWpilog(name);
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
                    attachedDiagNames={diagWpilogs.map((d) => d.fileName)}
                    notice={rioLogNotice}
                    onOpenInReplay={(payload: WpilogReplayPayload) => {
                      replay.loadText(payload.replayJsonl);
                      setEditMode(false);
                      setView('review');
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
          {/* 规划 vs 实际偏差（§9.2 PP Telemetry 摘要形态:演出中实时最大偏差）——纯净页隐藏 */}
          {show.phase !== 'idle' && !replayActive && !showPure && maxDevM !== null && (
            <p className="hint dev-hint">
              {S.devMax(maxDevM.robot, maxDevM.m)}{maxDevM.m > 0.3 ? ` · ${S.devWarn}` : ''}
            </p>
          )}
          {crashMark && !editMode && !replayActive && show.phase === 'idle' && (
            <p className="hint crash-recover">
              ⚡ {S.crashDetected(crashMark.tShowS)} — {S.crashSteps}
              <button onClick={() => { setDiagOpen(true); setDiagMsg(null); }}>{S.dgButton}</button>
              <button onClick={() => setCrashMark(null)}>{S.crashDismiss}</button>
            </p>
          )}

          {preflightOpen && !editMode && !replayActive && (
            <PreflightChecksSection
              S={S}
              perimeterReady={perimeterReady}
              checks={buildPreflight({
                S,
                multiDsConnected: multiDs.connected,
                robots,
                dsMap: multiDs.robots,
                fieldName: fieldDisplayName(S, fieldMap.map),
                show: activeShow,
                violations: editor.violations.length,
                recording: recorder.recording,
                pendingLines: recorder.lineCount,
                exported: recorder.exported,
                diskFreeGb: diskFreeGb ?? undefined,
                robotsAtStart: atStartCount,
                ladderLevel: ladder,
                fourElementIssues: fourIssues,
                perimeterSnapshot: perimeter.snapshot,
                perimeterSummary: perimeter.summary,
                activeTeams: activeRobots,
              })}
              perimeter={perimeter}
              readonlyMode={readonlyLanStation || radarDispatch.readonlyMode}
              ladder={ladder}
              showRunning={show.phase !== 'idle'}
              dryTest={dryTest}
              globalEstopLatched={globalEstopLatched}
              liveCount={liveCount}
              robots={robots}
              dsMap={multiDs.robots}
              onRequestLadderUp={(next) => setLadderConfirm(next)}
              onLadderDown={() => changeLadder('P1', 'down')}
              onStartRehearse={startRehearse}
              onGoHome={() => {
                if (dryTest || globalEstopLatched) return;
                show.setSpeed(0.25);
                multiDs.send({ type: 'enableAll' });
                show.start();
              }}
              oscOutputSlot={(
                <Suspense fallback={null}>
                  <OscOutputPanelLazy
                    showId={activeShow.id}
                    showState={
                      globalEstopLatched
                        ? 'estopped'
                        : show.phase === 'running'
                          ? 'running'
                          : show.phase === 'held'
                            ? 'held'
                            : 'idle'
                    }
                    showTimeS={audioClockShowS}
                    playing={audioClockPlaying && !globalEstopLatched}
                    speedScale={show.speed}
                    estopActive={globalEstopLatched}
                    audioTrack={audioSync.track}
                    videoTrack={videoSync.track}
                    onTriggerGlobalEstop={estopAll}
                    i18n={S}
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
                  robots={robots}
                />
              )}
            />
          )}

          <PerformStageSection
            S={S}
            view={view}
            editMode={editMode}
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
            audioSync={audioSync}
            videoSync={videoSync}
            videoPanelStrings={videoPanelStrings}
            radarDispatch={radarDispatch}
            perimeter={perimeter}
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
                    i18n={S}
                  />
                </Suspense>
              )}
            />
          ) : null}

          {editMode && !replayActive ? (
            <EditorWorkspaceSection
              S={S}
              editor={editor}
              activeShow={activeShow}
              activeRobots={activeRobots}
              showRunning={show.phase !== 'idle'}
              map={fieldMap.map}
              unit={unit}
              preview={preview}
              onPreviewChange={setPreview}
              previewGhosts={previewGhosts}
              previewSepM={previewSepM}
              formDuration={formDuration}
              onFormDurationChange={setFormDuration}
              obstacleMode={obstacleMode}
              onToggleObstacleMode={() => setObstacleMode((v) => !v)}
              onOpenMapDialog={() => setMapDlgOpen(true)}
              onEditZonesShortcut={() => {
                setPerformView('radar');
                setZoneEditOpen(true);
                navigate('perform');
              }}
              onOpenJsonFile={() => handleMenuFile('file-import-json')}
              onExportJson={() => handleMenuFile('file-export-json')}
              onExportPath={exportSelectedPath}
              onNavigate={navigate}
              audioSync={audioSync}
              videoSync={videoSync}
              videoPanelStrings={videoPanelStrings}
              externalImportStrings={externalImportStrings}
              footprintsByRobot={footprintsByRobot}
              stageZones={radarDispatch.stageZones}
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
                    safety={{
                      showPhase: (
                        show.phase !== 'idle'
                          ? show.phase
                          : [...robots.values()].some((r) => r.health?.showState === 'armed')
                            ? 'armed'
                            : 'idle'
                      ) as HotReloadShowPhase,
                      estopLatched: globalEstopLatched,
                      showModeLocked: showMode,
                      perimeterRunning: perimeter.snapshot.state === 'running',
                    }}
                    compact
                    i18n={S}
                    onApplyPath={handleHotReloadApply}
                    onRollbackPath={handleHotReloadRollback}
                  />
                </Suspense>
              )}
            />
          ) : null}

          {/* 遥测图表与状态栏已撤出演出视图（§3a:演出页=大舞台;状态数据在 机器 视图与预检面板） */}
          {view === 'robots' && !editMode && !replayActive && (
            <RobotsFleetSection
              S={S}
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
            />
          )}

          {/* 单台 Radio 一键刷写工作台（ADR-0032：OM5P / VH-109 / WCP V2 / Cudy TR1200） */}
          {view === 'radio' && !editMode && !replayActive && (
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
          <input
            ref={editorFileRef}
            type="file"
            accept=".json,application/json"
            style={{ display: 'none' }}
            onChange={async (e) => {
              const f = e.target.files?.[0];
              if (!f) return;
              const text = await f.text();
              // 演出配置整包:提取 show 给编辑器,field 走场地导入链路
              try {
                const v = JSON.parse(text) as { type?: string; show?: unknown; field?: unknown };
                if ((v.type === 'roboatc-show-bundle' || v.type === 'ghpaths-show-bundle') && v.show) {
                  const err = editor.loadJson(JSON.stringify(v.show));
                  if (v.field && fieldMap.importJson(JSON.stringify(v.field)) === null) {
                    setEditorMsg(err ?? S.edBundleLoaded);
                  } else {
                    setEditorMsg(err ?? S.edBundleLoaded);
                  }
                  // §10.24 / §10.11:读四要素槽位（含完整音视频轨 offsetS + cues），缺项警告即时可见
                  const b = v as { audio?: unknown; video?: unknown };
                  audioSync.replaceTrack(normalizeAudioTrack(b.audio));
                  videoSync.replaceTrack(normalizeVideoTrackConfig(b.video));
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
          view={view}
          editMode={editMode}
          replayActive={replayActive}
          show={show}
          showMode={showMode}
          recording={recorder.recording}
          recordedLineCount={recorder.lineCount}
          globalEstopLatched={globalEstopLatched}
          dryTest={dryTest}
          perimeterReady={perimeterReady}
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
