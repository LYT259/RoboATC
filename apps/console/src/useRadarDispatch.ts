/**
 * useRadarDispatch —— 经典航空雷达实时调度状态与四模块端到端联调 Hook（§10.24 / §10.26）。
 *
 * 完整串联四大模块：
 *  1. `@roboatc/field-model`：全车身 OBB 分区越界与限速判定（`evaluateRobotPoseInZones`）、
 *     四区几何校验（`validateStageZones`）与安全区内边界低速巡边路径生成（`generatePerimeterPaths`）；
 *  2. `@roboatc/multi-ds`：5899 主控控制/进度发布 + 5900 局域网 `lan-monitor` WebSocket 客户端
 *     （`lan.hello` / `lan.heartbeat` / `lan.snapshot` / `lan.estop.trigger` / `lan.estop.clear`），
 *     支持主控/导演组/后台多窗口真实连 5900 实时同步进度与任一终端一键全场急停；
 *  3. `@roboatc/show-protocol/src/dispatch`：`DispatchController` + `adapters.ts` 与 `sim/fake-robot`
 *     经真实 NT4 闭环联调（YOLO 改线预警 → 无输入双车稳停 → 按键指定先行 → 冲突解除自动续行 / 吸球失败换任务）；
 *  4. 保留完整的 `mock` 离线演示模式，无需外部后端即可本地演练全部交互链路。
 *
 * 内部纯逻辑已拆分为三个高内聚子模块（`./radarDispatch/`）：
 *  - `types.ts`：常量、共享类型、默认四区持久化与基础构建器；
 *  - `mockSim.ts`：离线 mock 仿真几何、冲突预测、tick 步进与场景构建；
 *  - `protocolSnapshot.ts`：协议安全守卫、有效急停派生、实时/模拟快照与 5899 进度载荷构造。
 *
 * 安全不变量（严格在状态机与 UI 双层强制）：
 *  1. 未经按键板指定先行车时，冲突双车沿原路线渐进减速直至停稳等待，系统绝不自行改道或抢定先后；
 *  2. 指定先行车通过且冲突解除后，后行车经 `canAutoResumeAfterYield()` 校验通过后自动沿原路线续行；
 *  3. 后行车自动续行规则**仅适用于让行，绝不适用于全场急停或单机停止**；
 *  4. 任意终端（含导演组/后台只读机位）按下全场急停一律锁存全队，不受按键板当前选中单机影响，
 *     且二次按下急停键绝不无确认复位；仅主控经显式确认可解除急停且解除后不自动恢复运动。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DispatchController,
  buildLinearTrajectory,
  createStageZoneRules,
  isLanGlobalEstopTrigger,
  isLanReadonlyRole,
  toDispatchConflictState,
  validateKeypadDispatchCommand,
  validateLanClientMessage,
  type DispatchSnapshot,
  type KeypadCommandAck,
  type KeypadDispatchCommand,
  type KeypadInputSource,
  type LanGlobalEstopAudit,
  type LanGlobalEstopTriggerMessage,
  type LanMonitorAlert,
  type LanMonitorSnapshot,
  type PerimeterVerificationSummary,
  type RobotDispatchReport,
  type RobotId,
  type StageZoneConfig,
  type StageZoneSpeedPolicy,
  type SwitchTaskKind,
} from '@roboatc/show-protocol';
import { defaultLanMonitorUrl, useLanMonitor } from './useLanMonitor';
import {
  DRAFT_STAGE_SPEED_POLICY,
  computePerimeterFromFieldModel,
  createDefaultStageZoneConfig,
  validateStageZoneConfigWithGeometry,
} from './stageZoneGeometry';
import { persistedSet } from './appStorage';
import {
  MOCK_DISPATCH_PARAMS,
  ZONES_STORAGE_KEY,
  loadStoredZones,
  makeNormalYieldState,
  type AssignPriorityGuardInput,
  type AssignPriorityGuardResult,
  type AssignPriorityRobotStatus,
  type DispatchDataSource,
  type DispatchViewRole,
  type RadarDispatchApi,
  type RadarLanControls,
  type RadarRouteOverlay,
  type RadarSimState,
  type UseRadarDispatchOptions,
} from './radarDispatch/types';
import {
  applyMockPriorityAssignment,
  applyMockSwitchTask,
  applyMockSyncPerimeterPoses,
  applyMockYoloConflictScenario,
  createInitialSimState,
  initMockFleet,
  latchMockFleetForEstop,
  releaseMockFleetToPostEstopHold,
  stepMockSimulationTick,
} from './radarDispatch/mockSim';
import {
  buildMultiDsHubProgressPayload,
  buildRadarSnapshotBundle,
  checkAssignPriorityGuard,
  deriveEffectiveEstopState,
  pickSwitchTargetPoint,
} from './radarDispatch/protocolSnapshot';
import { getKeypadService, type KeypadDispatchSink } from './runtime/keypadService';

export { MOCK_DISPATCH_PARAMS, checkAssignPriorityGuard, deriveEffectiveEstopState };
export type {
  AssignPriorityGuardInput,
  AssignPriorityGuardResult,
  AssignPriorityRobotStatus,
  DispatchDataSource,
  DispatchViewRole,
  RadarDispatchApi,
  RadarLanControls,
  RadarRouteOverlay,
};

export function useRadarDispatch({
  fieldMap,
  activeTeams,
  liveRobots,
  dsMap,
  multiDsConnected = false,
  multiDsHubSnapshot = null,
  sendMultiDs,
  dispatchReportsRef,
  sendDispatchCommand,
  publishStageZones,
  activeShow,
  showPhase = 'idle',
  tShowSeconds = 0,
  ladderLevel,
  dryTestLocked,
  initialRole = 'master',
  initialDataSource = 'mock',
  initialLanUrl,
  initialLanToken = '',
  initialLanAutoConnect = false,
  terminalIdOverride,
  terminalNameOverride,
  onRoleChange,
  onExternalGlobalEstop,
  onExternalClearGlobalEstop,
}: UseRadarDispatchOptions): RadarDispatchApi {
  const [role, setRoleState] = useState<DispatchViewRole>(initialRole);
  const [dataSource, setDataSourceState] = useState<DispatchDataSource>(initialDataSource);
  // 仅当用户显式点选切回本地模拟演示时才锁定停留在 mock；实连机队上线后默认自动联切 live
  const manualMockOverrideRef = useRef<boolean>(false);
  const setDataSource = useCallback((next: DispatchDataSource) => {
    manualMockOverrideRef.current = next === 'mock';
    setDataSourceState(next);
  }, []);
  const [mockRunning, setMockRunning] = useState<boolean>(true);
  const [stageZones, setStageZones] = useState<StageZoneConfig>(() => loadStoredZones(fieldMap));
  const [selectedRobot, setSelectedRobot] = useState<RobotId>(activeTeams[0] ?? 9001);
  const [lastAck, setLastAck] = useState<KeypadCommandAck | null>(null);
  const [protocolIssueCount, setProtocolIssueCount] = useState<number>(0);

  // 5900 局域网 lan-monitor 客户端连接参数
  const [lanUrl, setLanUrl] = useState<string>(() => initialLanUrl ?? defaultLanMonitorUrl());
  const [lanToken, setLanToken] = useState<string>(initialLanToken);
  const [lanEnabled, setLanEnabled] = useState<boolean>(initialLanAutoConnect);

  const terminalId = useMemo(() => {
    if (terminalIdOverride && terminalIdOverride.trim()) return terminalIdOverride.trim();
    if (role === 'master') return 'station-master-01';
    if (role === 'director') return 'station-director-01';
    return 'station-backstage-01';
  }, [role, terminalIdOverride]);

  const displayName = useMemo(() => {
    if (terminalNameOverride && terminalNameOverride.trim()) return terminalNameOverride.trim();
    if (role === 'master') return 'ATC Master';
    if (role === 'director') return 'Director Desk';
    return 'Backstage Wing';
  }, [role, terminalNameOverride]);

  const lanMonitor = useLanMonitor({
    enabled: lanEnabled,
    url: lanUrl,
    pairingToken: lanToken,
    role,
    terminalId,
    displayName,
  });

  const setRole = useCallback((nextRole: DispatchViewRole) => {
    setRoleState(nextRole);
  }, []);

  useEffect(() => {
    onRoleChange?.(role, lanEnabled || lanMonitor.status === 'connected');
  }, [lanEnabled, lanMonitor.status, onRoleChange, role]);

  // 最新外部引用存 ref，防止按键/急停/定时器捕获陈旧闭包
  const dsMapRef = useRef(dsMap);
  dsMapRef.current = dsMap;
  const multiDsHubRef = useRef(multiDsHubSnapshot);
  multiDsHubRef.current = multiDsHubSnapshot;
  const activeTeamsRef = useRef(activeTeams);
  activeTeamsRef.current = activeTeams;
  const liveRobotsRef = useRef(liveRobots);
  liveRobotsRef.current = liveRobots;
  const dataSourceRef = useRef(dataSource);
  dataSourceRef.current = dataSource;
  const showPhaseRef = useRef(showPhase);
  showPhaseRef.current = showPhase;
  const tShowSecondsRef = useRef(tShowSeconds);
  tShowSecondsRef.current = tShowSeconds;
  const sendDispatchCommandRef = useRef(sendDispatchCommand);
  sendDispatchCommandRef.current = sendDispatchCommand;
  const sendMultiDsRef = useRef(sendMultiDs);
  sendMultiDsRef.current = sendMultiDs;
  const publishStageZonesRef = useRef(publishStageZones);
  publishStageZonesRef.current = publishStageZones;
  const prevLiveDsEstoppedRef = useRef<Set<RobotId>>(new Set());
  const prevHubEstopRef = useRef<{ active: boolean; triggerCount: number }>({
    active: false,
    triggerCount: 0,
  });
  const latestSnapshotRef = useRef<LanMonitorSnapshot | null>(null);
  const prevShowPhaseRef = useRef(showPhase);
  const readonlyModeRef = useRef<boolean>(isLanReadonlyRole(role));
  readonlyModeRef.current = isLanReadonlyRole(role);
  const terminalIdRef = useRef<string>(terminalId);
  terminalIdRef.current = terminalId;
  const selectedRobotRef = useRef<RobotId>(selectedRobot);
  selectedRobotRef.current = selectedRobot;

  // 当存在真实活跃实连机器人（NT4 在线 / multi-DS 已建链 / 已上报调度帧）且用户未手动锁回模拟沙箱时，智能联切 live；
  // 无实连机器人时默认停留在明确标注的本地模拟沙箱，避免误破坏离线演练与既有冒烟。
  const hasActiveLiveRobot = useMemo(() => {
    if (liveRobots.some((r) => r.live)) return true;
    for (const st of dsMap.values()) {
      if (st.linked) return true;
    }
    return Boolean(dispatchReportsRef?.current && dispatchReportsRef.current.size > 0);
  }, [dispatchReportsRef, dsMap, liveRobots]);

  useEffect(() => {
    if (role !== 'master') return;
    if (hasActiveLiveRobot && !manualMockOverrideRef.current && dataSource === 'mock') {
      setDataSourceState('live');
    }
  }, [dataSource, hasActiveLiveRobot, role, showPhase]);

  // 真实 NT4 DispatchController 状态机（@roboatc/show-protocol/src/dispatch）
  const liveCtrlRef = useRef<DispatchController>(new DispatchController({ clearConfirmMs: 100 }));
  const liveDispatchSnapRef = useRef<DispatchSnapshot | null>(null);
  const liveNowUsRef = useRef<number>(0);

  // 当切换场地地图且当前四区绑定旧地图 ID 时，生成适配新舞台尺寸的默认四区
  const prevFieldIdRef = useRef<string>(fieldMap.id);
  useEffect(() => {
    if (prevFieldIdRef.current !== fieldMap.id) {
      prevFieldIdRef.current = fieldMap.id;
      setStageZones(loadStoredZones(fieldMap));
    }
  }, [fieldMap]);

  // 持久化四区配置（静默兼容存储配额满）
  useEffect(() => {
    try {
      persistedSet(ZONES_STORAGE_KEY, JSON.stringify(stageZones));
    } catch {
      /* 配额不足时退回内存 */
    }
  }, [stageZones]);

  // 只读端连上 5900 后，优先展示主控实时广播的舞台四区
  const activeZones = useMemo(() => {
    if (role !== 'master' && lanMonitor.status === 'connected' && lanMonitor.snapshot?.stageZones) {
      return lanMonitor.snapshot.stageZones;
    }
    return stageZones;
  }, [lanMonitor.snapshot?.stageZones, lanMonitor.status, role, stageZones]);

  const zoneErrors = useMemo(
    () => validateStageZoneConfigWithGeometry(activeZones, fieldMap.sizeM),
    [activeZones, fieldMap.sizeM],
  );

  // 直接接入 @roboatc/field-model 的 generatePerimeterPaths 计算巡边路径与 OBB 安全校验
  const perimeterResult = useMemo(
    () => computePerimeterFromFieldModel(activeTeams, fieldMap, activeZones, { ladderLevel }),
    [activeTeams, activeZones, fieldMap, ladderLevel],
  );
  const perimeterLoop = perimeterResult.loop;

  // live + master 模式下将合法四区通过 NT4 下发到机器人（/roboatc/stage/zones），变更即发 + 1Hz 重播
  useEffect(() => {
    if (role !== 'master' || dataSource !== 'live' || zoneErrors.length > 0) return;
    const pub = publishStageZonesRef.current;
    if (!pub) return;
    pub(stageZones);
    const iv = window.setInterval(() => {
      publishStageZonesRef.current?.(stageZones);
    }, 1000);
    return () => window.clearInterval(iv);
  }, [dataSource, role, stageZones, zoneErrors.length]);

  // 可变仿真与审计状态存 ref（按 tick 产出不可变快照给 React 渲染）
  const simRef = useRef<RadarSimState>(
    createInitialSimState(activeTeams, fieldMap.sizeM, activeShow.id || 'stage-demo', Date.now()),
  );

  // 确保 selectedRobot 始终落在当前机队内
  useEffect(() => {
    const liveIds = activeTeams;
    const mockIds = simRef.current.fleet.map((r) => r.robot);
    const pool = dataSource === 'live' && liveIds.length > 0 ? liveIds : mockIds;
    if (!pool.includes(selectedRobot) && pool[0] !== undefined) {
      setSelectedRobot(pool[0]);
    }
  }, [activeTeams, dataSource, selectedRobot]);

  const pushAlert = useCallback(
    (code: LanMonitorAlert['code'], severity: LanMonitorAlert['severity'], message: string, robot?: RobotId) => {
      const s = simRef.current;
      const item: LanMonitorAlert = {
        alertId: `al-${s.seq}-${s.alerts.length + 1}`,
        code,
        severity,
        message,
        atMs: Date.now(),
        active: true,
        role,
        robot,
      };
      s.alerts = [item, ...s.alerts].slice(0, 12);
    },
    [role],
  );

  /** 向真实 NT4 机器人广播当前 DispatchSnapshot 中的全部调度指令 */
  const broadcastLiveDispatchCommands = useCallback((dSnap: DispatchSnapshot) => {
    const sendCmd = sendDispatchCommandRef.current;
    if (!sendCmd) return;
    for (const [robotIdStr, cmd] of Object.entries(dSnap.commands)) {
      sendCmd(Number(robotIdStr), cmd);
    }
  }, []);

  /** 将当前 NT4 报告送入 live DispatchController 推进一拍并广播全部指令 */
  const stepAndBroadcastLive = useCallback(
    (reportsMap: Map<RobotId, RobotDispatchReport>) => {
      const reports = [...reportsMap.values()];
      if (reports.length > 0) {
        const dSnap = liveCtrlRef.current.step(reports, liveNowUsRef.current);
        liveDispatchSnapRef.current = dSnap;
        broadcastLiveDispatchCommands(dSnap);
      }
    },
    [broadcastLiveDispatchCommands],
  );

  const buildSnapshot = useCallback((): { snapshot: LanMonitorSnapshot; routes: RadarRouteOverlay[] } => {
    const { snapshot, routes, protocolIssues } = buildRadarSnapshotBundle({
      sim: simRef.current,
      nowMs: Date.now(),
      role,
      lanStatus: lanMonitor.status,
      lanSnapshot: lanMonitor.snapshot,
      hubSnap: multiDsHubRef.current,
      dataSource,
      dsMap,
      reportsMap: dispatchReportsRef?.current ?? new Map<RobotId, RobotDispatchReport>(),
      liveRobots,
      liveDSnap: liveDispatchSnapRef.current,
      activeShow,
      activeZones,
      fieldSizeM: fieldMap.sizeM,
      ladderLevel,
      dryTestLocked,
      showPhase,
      tShowSeconds,
      mockRunning,
    });
    if (protocolIssues > 0) setProtocolIssueCount((c) => c + protocolIssues);
    return { snapshot, routes };
  }, [
    activeShow,
    activeZones,
    dataSource,
    dispatchReportsRef,
    dsMap,
    dryTestLocked,
    fieldMap.sizeM,
    ladderLevel,
    lanMonitor.snapshot,
    lanMonitor.status,
    liveRobots,
    mockRunning,
    role,
    showPhase,
    tShowSeconds,
  ]);

  const [renderBundle, setRenderBundle] = useState<{
    snapshot: LanMonitorSnapshot;
    routes: RadarRouteOverlay[];
  }>(() => buildSnapshot());
  latestSnapshotRef.current = renderBundle.snapshot;

  const refreshView = useCallback(() => {
    simRef.current.seq += 1;
    const next = buildSnapshot();
    latestSnapshotRef.current = next.snapshot;
    setRenderBundle(next);
  }, [buildSnapshot]);

  const commitAck = useCallback((ack: KeypadCommandAck): KeypadCommandAck => {
    setLastAck(ack);
    return ack;
  }, []);

  // 检测外部 multi-DS / 5900 远程终端急停上升沿：仅在真实上升沿或触发次数递增时锁存，防止清急停回包前陈旧快照反向重锁
  useEffect(() => {
    const hubSafety = multiDsHubSnapshot?.safety;
    const curEstopped = Array.from(dsMap.values())
      .filter((st) => st.state === 'estopped')
      .map((st) => st.team)
      .sort((a, b) => a - b);
    const hubActive = hubSafety?.globalEstopActive === true;
    const hubCount = hubSafety?.estopTriggerCount ?? 0;
    const prevHub = prevHubEstopRef.current;
    const hubRisingEdge = hubActive && (!prevHub.active || hubCount > prevHub.triggerCount);
    const anyLiveEstop = curEstopped.length > 0 || hubActive;
    const prev = prevLiveDsEstoppedRef.current;
    const newlyEstopped = curEstopped.filter((team) => !prev.has(team));
    const s = simRef.current;

    if ((dataSource === 'live' && newlyEstopped.length > 0) || hubRisingEdge) {
      const nowMs = Date.now();
      latchMockFleetForEstop(s, nowMs, (robot) => curEstopped.includes(robot) || hubActive);
      // 同步锁存 live DispatchController 并立即向 NT4 下发 estop_locked
      liveCtrlRef.current.applyKeypadAction({
        kind: 'global_estop',
        scope: 'all',
        issuedAtUs: liveNowUsRef.current,
        operatorId: hubSafety?.lastEstopBy?.terminalId ?? 'multi-ds-live',
      });
      if (dispatchReportsRef?.current) {
        stepAndBroadcastLive(dispatchReportsRef.current);
      }

      if (!s.estop.latched) {
        const nextSeq = Math.max(1, s.estop.triggerCount + 1, hubSafety?.estopTriggerCount ?? 0);
        s.externalLiveEstopAtMs = s.externalLiveEstopAtMs ?? nowMs;
        const src = hubSafety?.lastEstopBy;
        s.estop = {
          ...s.estop,
          latched: hubActive ? true : s.estop.latched,
          latchedTeams: Array.from(new Set([...curEstopped, ...(hubSafety?.estopLatchedTeams ?? [])])).sort((a, b) => a - b),
          latchedAtMs: s.estop.latchedAtMs ?? src?.atMs ?? nowMs,
          triggerCount: nextSeq,
          lastTriggeredBy: src
            ? {
                seq: src.seq,
                requestId: src.requestId,
                triggeredAtMs: src.triggeredAtMs,
                masterReceivedAtMs: src.atMs,
                sourceTerminalId: src.terminalId,
                sourceRole: src.role,
                sourceDisplayName: src.label,
                reason: src.reason,
              }
            : {
                seq: nextSeq,
                requestId: `live-ds-estop-${s.cmdCounter++}`,
                triggeredAtMs: nowMs,
                masterReceivedAtMs: nowMs,
                sourceTerminalId: 'multi-ds-live',
                sourceRole: 'master',
                sourceDisplayName: 'Multi-DS Live',
                reason: 'live_ds_estop_latched',
              },
          autoResumeAllowed: false,
        };
        pushAlert(
          'global_estop_latched',
          'critical',
          `Live DS E-STOP latched (${src ? `${src.label} [${src.role}]` : curEstopped.map((t) => `#${t}`).join(', ')})`,
        );
      }
      refreshView();
    } else if (!anyLiveEstop) {
      s.externalLiveEstopAtMs = null;
      if (!s.estop.latched && prev.size > 0) {
        releaseMockFleetToPostEstopHold(s, Date.now());
        refreshView();
      }
    }

    prevLiveDsEstoppedRef.current = new Set(curEstopped);
    prevHubEstopRef.current = { active: hubActive, triggerCount: hubCount };
  }, [dataSource, dispatchReportsRef, dsMap, multiDsHubSnapshot, pushAlert, refreshView, stepAndBroadcastLive]);

  // 显式新开演时（idle → running 且未处于急停），释放 live DispatchController 的 postEstopHold
  useEffect(() => {
    const prev = prevShowPhaseRef.current;
    prevShowPhaseRef.current = showPhase;
    if (prev === 'idle' && showPhase === 'running' && dataSource === 'live' && role === 'master') {
      const effectiveEstop = deriveEffectiveEstopState(
        simRef.current.estop,
        dataSource,
        dsMapRef.current,
        simRef.current.externalLiveEstopAtMs,
        Date.now(),
        multiDsHubRef.current?.safety,
      );
      if (!effectiveEstop.latched) {
        liveCtrlRef.current = new DispatchController({ clearConfirmMs: 100 });
        liveNowUsRef.current = 0;
        liveDispatchSnapRef.current = null;
      }
    }
  }, [dataSource, role, showPhase]);

  // 真实 NT4 DispatchController 主循环（live + master 模式，50ms = 20Hz）
  useEffect(() => {
    if (dataSource !== 'live' || role !== 'master') return;
    const id = window.setInterval(() => {
      const reportsMap = dispatchReportsRef?.current;
      if (!reportsMap || reportsMap.size === 0) {
        refreshView();
        return;
      }
      const reports = [...reportsMap.values()].filter(
        (r) => activeTeamsRef.current.length === 0 || activeTeamsRef.current.includes(r.robot),
      );
      if (reports.length === 0) {
        refreshView();
        return;
      }

      const maxReportUs = reports.reduce((acc, r) => Math.max(acc, r.tShowUs), 0);
      const showClockUs = Math.round(tShowSecondsRef.current * 1e6);
      const baseUs = Math.max(showClockUs, maxReportUs);
      const nowUs =
        showPhaseRef.current === 'running'
          ? Math.max(liveNowUsRef.current + 50_000, baseUs)
          : Math.max(liveNowUsRef.current, baseUs);
      liveNowUsRef.current = nowUs;

      const dSnap = liveCtrlRef.current.step(reports, nowUs);
      liveDispatchSnapRef.current = dSnap;
      broadcastLiveDispatchCommands(dSnap);

      for (const ev of dSnap.events) {
        if (ev.type === 'conflict_predicted') {
          pushAlert(
            'conflict_warning',
            'warning',
            `Predicted crossing #${ev.robotA} × #${ev.robotB} · ETA ${(ev.etaMs / 1000).toFixed(1)}s`,
            ev.robotA,
          );
        } else if (ev.type === 'intake_failed') {
          pushAlert(
            'conflict_warning',
            'warning',
            `#${ev.robot} intake stalled (${ev.fault}) — cancel & switch task`,
            ev.robot,
          );
        } else if (ev.type === 'yield_auto_resumed') {
          pushAlert('conflict_warning', 'info', `#${ev.robot} auto-resumed after yield clear`, ev.robot);
        }
      }

      refreshView();
    }, 50);
    return () => window.clearInterval(id);
  }, [broadcastLiveDispatchCommands, dataSource, dispatchReportsRef, pushAlert, refreshView, role]);

  // 主控向 multi-DS（5899）持续同步全场进度、机器人状态、四区与冲突快照，供 5900 导演组/后台多窗口实时订阅
  // 使用定频 interval + latestSnapshotRef，避免 20Hz 高频刷新导致的 debounce 饥饿
  const publishProgressToHub = useCallback(() => {
    if (role !== 'master' || !multiDsConnected) return;
    const send = sendMultiDsRef.current;
    const snap = latestSnapshotRef.current;
    if (!send || !snap) return;
    const { progress, robots } = buildMultiDsHubProgressPayload(snap);
    send({ type: 'publishProgress', progress, robots });
  }, [multiDsConnected, role]);

  useEffect(() => {
    if (role !== 'master' || !multiDsConnected) return;
    publishProgressToHub();
    const iv = window.setInterval(publishProgressToHub, 150);
    return () => window.clearInterval(iv);
  }, [multiDsConnected, publishProgressToHub, role]);

  // 关键状态跳变（演出阶段/冲突数/巡边自检状态/四区变更）立即补推一帧，减少多机位端到端延迟
  useEffect(() => {
    publishProgressToHub();
  }, [
    publishProgressToHub,
    renderBundle.snapshot.progress.phase,
    renderBundle.snapshot.activeConflicts.length,
    renderBundle.snapshot.perimeterSummary?.phase,
    renderBundle.snapshot.perimeterSummary?.allPassed,
    renderBundle.snapshot.perimeterSummary?.updatedAtMs,
    stageZones,
  ]);

  // 舞台四区、角色、数据源或 5900 远端快照变化时立即刷新视图
  useEffect(() => {
    setRenderBundle(buildSnapshot());
  }, [buildSnapshot]);

  // 本地模拟推进循环（保留完整的 mock 演示模式，全面接入 field-model 全车身 OBB 判定）
  useEffect(() => {
    if (dataSource !== 'mock' || role !== 'master') return;
    const id = window.setInterval(() => {
      stepMockSimulationTick(simRef.current, {
        nowMs: Date.now(),
        mockRunning,
        activeShowId: activeShow.id || 'stage-demo',
        stageZones,
        fieldSizeM: fieldMap.sizeM,
        perimeterLoop,
        pushAlert,
      });
      setRenderBundle(buildSnapshot());
    }, MOCK_DISPATCH_PARAMS.tickMs);
    return () => window.clearInterval(id);
  }, [activeShow.id, buildSnapshot, dataSource, fieldMap.sizeM, mockRunning, perimeterLoop, pushAlert, role, stageZones]);

  const updateStageZones = useCallback((updater: (prev: StageZoneConfig) => StageZoneConfig) => {
    if (isLanReadonlyRole(role)) return;
    setStageZones((prev) => updater(prev));
  }, [role]);

  const updateSpeedPolicy = useCallback(
    (patch: Partial<StageZoneSpeedPolicy>) => {
      if (isLanReadonlyRole(role)) return;
      setStageZones((prev) => {
        const nextPolicy: StageZoneSpeedPolicy = {
          ...prev.speedPolicy,
          ...patch,
        };
        if (
          !(nextPolicy.perimeterMaxSpeedMps > 0) ||
          !(nextPolicy.interactionMaxSpeedMps > 0) ||
          (nextPolicy.entryExitMaxSpeedMps !== null && !(nextPolicy.entryExitMaxSpeedMps > 0))
        ) {
          return prev;
        }
        return {
          ...prev,
          speedPolicy: nextPolicy,
          rules: createStageZoneRules(nextPolicy),
        };
      });
    },
    [role],
  );

  const updatePerimeterClearance = useCallback(
    (clearanceM: number) => {
      if (isLanReadonlyRole(role)) return;
      if (!Number.isFinite(clearanceM) || clearanceM < 0) return;
      setStageZones((prev) => ({ ...prev, perimeterClearanceM: Number(clearanceM.toFixed(2)) }));
    },
    [role],
  );

  const resetDefaultZones = useCallback(() => {
    if (isLanReadonlyRole(role)) return;
    setStageZones(
      createDefaultStageZoneConfig(
        fieldMap.id,
        fieldMap.sizeM.widthM,
        fieldMap.sizeM.depthM,
        DRAFT_STAGE_SPEED_POLICY,
      ),
    );
  }, [fieldMap.id, fieldMap.sizeM.depthM, fieldMap.sizeM.widthM, role]);

  const replaceStageZones = useCallback(
    (next: StageZoneConfig) => {
      if (isLanReadonlyRole(role)) return;
      setStageZones(next);
    },
    [role],
  );

  const rejectReadonly = useCallback(
    (cmdId: string): KeypadCommandAck =>
      commitAck({
        commandId: cmdId,
        accepted: false,
        rejectReason: 'readonly_terminal',
        processedAtMs: Date.now(),
      }),
    [commitAck],
  );

  /** 按键板：指定冲突先行车（live 模式直通 DispatchController + NT4；mock 模式走本地仿真） */
  const assignPriority = useCallback(
    (conflictId: string, priorityRobot: RobotId, source: KeypadInputSource = 'soft_keypad'): KeypadCommandAck => {
      const s = simRef.current;
      const nowMs = Date.now();
      const commandId = `kp-pri-${s.cmdCounter++}`;
      if (isLanReadonlyRole(role)) return rejectReadonly(commandId);

      const effectiveEstop = deriveEffectiveEstopState(
        s.estop,
        dataSourceRef.current,
        dsMapRef.current,
        s.externalLiveEstopAtMs,
        nowMs,
        multiDsHubRef.current?.safety,
      );

      // ---- LIVE NT4 模式：直通 DispatchController + adapters.ts ----
      if (dataSourceRef.current === 'live') {
        const reportsMap = dispatchReportsRef?.current ?? new Map<RobotId, RobotDispatchReport>();
        const liveSnap = liveDispatchSnapRef.current;
        const rec = liveSnap?.conflicts.find((c) => c.id === conflictId);
        const conflictState = rec ? toDispatchConflictState(rec, { abortedByEstop: liveSnap?.globalEstopLatched }) : undefined;
        const liveDs = dsMapRef.current.get(priorityRobot);
        const priStatus: AssignPriorityRobotStatus | undefined =
          reportsMap.has(priorityRobot) || activeTeamsRef.current.includes(priorityRobot)
            ? {
                estopped:
                  effectiveEstop.latched ||
                  liveDs?.state === 'estopped' ||
                  (liveSnap?.estoppedRobots.includes(priorityRobot) ?? false),
                singleStopped: liveSnap?.singleStoppedRobots.includes(priorityRobot) ?? false,
                postEstopHold: liveSnap?.postEstopHoldRobots.includes(priorityRobot) ?? false,
              }
            : undefined;
        const guard = checkAssignPriorityGuard({
          globalEstopLatched: effectiveEstop.latched,
          conflictState,
          priorityRobot,
          priorityRobotStatus: priStatus,
        });
        if (!guard.ok) {
          return commitAck({ commandId, accepted: false, rejectReason: guard.rejectReason, processedAtMs: nowMs });
        }
        const cmd: KeypadDispatchCommand = {
          kind: 'assign_priority',
          commandId,
          conflictId,
          priorityRobot,
          yieldingRobot: guard.yieldingRobot,
          source,
          issuedAtMs: nowMs,
          operatorTerminalId: terminalId,
        };
        const res = liveCtrlRef.current.applyKeypadDispatchCommand(cmd, liveNowUsRef.current);
        if (!res.ok) {
          return commitAck({ commandId, accepted: false, rejectReason: res.reason ?? 'rejected', processedAtMs: nowMs });
        }
        stepAndBroadcastLive(reportsMap);
        const ack = commitAck({ commandId, accepted: true, processedAtMs: nowMs });
        refreshView();
        return ack;
      }

      // ---- MOCK 演示模式 ----
      const st = s.dispatches.get(conflictId);
      const priBot = s.fleet.find((m) => m.robot === priorityRobot);
      const priStatus: AssignPriorityRobotStatus | undefined = priBot
        ? {
            estopped: priBot.estopped || effectiveEstop.latched,
            singleStopped: priBot.singleStopped,
            postEstopHold: priBot.postEstopHold,
          }
        : undefined;

      const guard = checkAssignPriorityGuard({
        globalEstopLatched: effectiveEstop.latched,
        conflictState: st,
        priorityRobot,
        priorityRobotStatus: priStatus,
      });
      if (!guard.ok) {
        return commitAck({ commandId, accepted: false, rejectReason: guard.rejectReason, processedAtMs: nowMs });
      }

      const cmd: KeypadDispatchCommand = {
        kind: 'assign_priority',
        commandId,
        conflictId,
        priorityRobot,
        yieldingRobot: guard.yieldingRobot,
        source,
        issuedAtMs: nowMs,
        operatorTerminalId: terminalId,
      };
      const errs = validateKeypadDispatchCommand(cmd);
      if (errs.length > 0 || !st) {
        return commitAck({
          commandId,
          accepted: false,
          rejectReason: errs[0] ?? 'conflict_not_found',
          processedAtMs: nowMs,
        });
      }

      applyMockPriorityAssignment(s, st, conflictId, commandId, priorityRobot, guard.yieldingRobot, nowMs);
      const ack = commitAck({ commandId, accepted: true, processedAtMs: nowMs });
      refreshView();
      return ack;
    },
    [commitAck, dispatchReportsRef, refreshView, rejectReadonly, role, stepAndBroadcastLive, terminalId],
  );

  /** 按键板：取消吸球并切换到其他任务 */
  const cancelIntakeAndSwitchTask = useCallback(
    (robot: RobotId, nextTaskKind: SwitchTaskKind, source: KeypadInputSource = 'soft_keypad'): KeypadCommandAck => {
      const s = simRef.current;
      const nowMs = Date.now();
      const commandId = `kp-sw-${s.cmdCounter++}`;
      if (isLanReadonlyRole(role)) return rejectReadonly(commandId);

      const effectiveEstop = deriveEffectiveEstopState(
        s.estop,
        dataSourceRef.current,
        dsMapRef.current,
        s.externalLiveEstopAtMs,
        nowMs,
        multiDsHubRef.current?.safety,
      );
      const nextTaskId = `${nextTaskKind}-${s.cmdCounter}`;

      // ---- LIVE NT4 模式：直通 DispatchController + NT4 下发 taskSwitch ----
      if (dataSourceRef.current === 'live') {
        const reportsMap = dispatchReportsRef?.current ?? new Map<RobotId, RobotDispatchReport>();
        const rep = reportsMap.get(robot);
        if (effectiveEstop.latched || !rep) {
          return commitAck({
            commandId,
            accepted: false,
            rejectReason: effectiveEstop.latched ? 'global_estop_latched' : 'robot_not_found',
            processedAtMs: nowMs,
          });
        }
        const toPt = pickSwitchTargetPoint(nextTaskKind, rep.pose, fieldMap, stageZones);
        const switchTraj = buildLinearTrajectory({
          robot,
          source: 'task_switch',
          revision: rep.trajectory.revision + 1,
          startAtUs: liveNowUsRef.current,
          from: { xM: rep.pose.xM, yM: rep.pose.yM },
          to: toPt,
          speedMps: 1.0,
          taskId: nextTaskId,
        });
        const cmd: KeypadDispatchCommand = {
          kind: 'switch_task',
          commandId,
          robot,
          cancelTaskId: rep.task.taskId,
          stopIntake: true,
          nextTaskId,
          nextTaskKind,
          reason: 'operator_cancel_intake',
          source,
          issuedAtMs: nowMs,
          operatorTerminalId: terminalId,
        };
        const res = liveCtrlRef.current.applyKeypadDispatchCommand(cmd, liveNowUsRef.current, {
          trajectory: switchTraj,
        });
        if (!res.ok) {
          return commitAck({ commandId, accepted: false, rejectReason: res.reason ?? 'rejected', processedAtMs: nowMs });
        }
        stepAndBroadcastLive(reportsMap);
        const ack = commitAck({ commandId, accepted: true, processedAtMs: nowMs });
        refreshView();
        return ack;
      }

      // ---- MOCK 演示模式 ----
      const m = s.fleet.find((item) => item.robot === robot);
      const cmd: KeypadDispatchCommand = {
        kind: 'switch_task',
        commandId,
        robot,
        cancelTaskId: m?.taskId,
        stopIntake: true,
        nextTaskId,
        nextTaskKind,
        reason: 'operator_cancel_intake',
        source,
        issuedAtMs: nowMs,
        operatorTerminalId: terminalId,
      };
      const errs = validateKeypadDispatchCommand(cmd);
      if (errs.length > 0 || !m || effectiveEstop.latched || m.estopped || m.singleStopped) {
        return commitAck({
          commandId,
          accepted: false,
          rejectReason: effectiveEstop.latched ? 'global_estop_latched' : (errs[0] ?? 'robot_unavailable'),
          processedAtMs: nowMs,
        });
      }

      applyMockSwitchTask(s, m, nextTaskKind, nextTaskId, fieldMap, stageZones);
      const ack = commitAck({ commandId, accepted: true, processedAtMs: nowMs });
      refreshView();
      return ack;
    },
    [commitAck, dispatchReportsRef, fieldMap, refreshView, rejectReadonly, role, stageZones, stepAndBroadcastLive, terminalId],
  );

  /** 按键板：可选单机停止（与全场急停分键隔离，不触发让行自动续行） */
  const stopSingleRobot = useCallback(
    (robot: RobotId, source: KeypadInputSource = 'soft_keypad'): KeypadCommandAck => {
      const s = simRef.current;
      const nowMs = Date.now();
      const commandId = `kp-stop-${s.cmdCounter++}`;
      if (isLanReadonlyRole(role)) return rejectReadonly(commandId);

      const cmd: KeypadDispatchCommand = {
        kind: 'stop_single_robot',
        commandId,
        robot,
        scope: 'single',
        reason: 'operator_single_stop',
        source,
        issuedAtMs: nowMs,
        operatorTerminalId: terminalId,
      };
      const errs = validateKeypadDispatchCommand(cmd);
      if (errs.length > 0) {
        return commitAck({ commandId, accepted: false, rejectReason: errs[0], processedAtMs: nowMs });
      }

      if (dataSourceRef.current === 'live') {
        const res = liveCtrlRef.current.applyKeypadDispatchCommand(cmd, liveNowUsRef.current);
        if (!res.ok) {
          return commitAck({ commandId, accepted: false, rejectReason: res.reason ?? 'rejected', processedAtMs: nowMs });
        }
        if (dispatchReportsRef?.current) stepAndBroadcastLive(dispatchReportsRef.current);
        sendMultiDsRef.current?.({ type: 'stopRobot', team: robot, reason: 'operator_single_stop' });
        pushAlert('single_robot_stopped', 'warning', `Single stop engaged on #${robot}`, robot);
        const ack = commitAck({ commandId, accepted: true, processedAtMs: nowMs });
        refreshView();
        return ack;
      }

      const m = s.fleet.find((item) => item.robot === robot);
      if (!m) {
        return commitAck({ commandId, accepted: false, rejectReason: 'robot_not_found', processedAtMs: nowMs });
      }

      m.singleStopped = true;
      m.speedMps = 0;
      m.yieldState = {
        robot: m.robot,
        mode: 'single_stopped',
        conflictId: null,
        waitingForRobot: null,
        autoResumeEligible: false,
        blockedByEstop: m.estopped || s.estop.latched,
        yieldSpeedFactor: 0,
        activeTaskId: m.taskId,
        updatedAtMs: nowMs,
      };
      pushAlert('single_robot_stopped', 'warning', `Single stop engaged on ${m.name}`, robot);
      const ack = commitAck({ commandId, accepted: true, processedAtMs: nowMs });
      refreshView();
      return ack;
    },
    [commitAck, dispatchReportsRef, pushAlert, refreshView, rejectReadonly, role, stepAndBroadcastLive, terminalId],
  );

  /** 按键板：显式确认解除单机停止（绝不解除全局急停） */
  const clearSingleStop = useCallback(
    (robot: RobotId, source: KeypadInputSource = 'soft_keypad'): KeypadCommandAck => {
      const s = simRef.current;
      const nowMs = Date.now();
      const commandId = `kp-clr-stop-${s.cmdCounter++}`;
      if (isLanReadonlyRole(role)) return rejectReadonly(commandId);

      const cmd: KeypadDispatchCommand = {
        kind: 'clear_single_stop',
        commandId,
        robot,
        scope: 'single',
        confirmed: true,
        source,
        issuedAtMs: nowMs,
        operatorTerminalId: terminalId,
      };
      const effectiveEstop = deriveEffectiveEstopState(
        s.estop,
        dataSourceRef.current,
        dsMapRef.current,
        s.externalLiveEstopAtMs,
        nowMs,
        multiDsHubRef.current?.safety,
      );
      const errs = validateKeypadDispatchCommand(cmd);
      if (errs.length > 0 || effectiveEstop.latched) {
        return commitAck({
          commandId,
          accepted: false,
          rejectReason: effectiveEstop.latched ? 'global_estop_latched' : (errs[0] ?? 'rejected'),
          processedAtMs: nowMs,
        });
      }

      if (dataSourceRef.current === 'live') {
        const res = liveCtrlRef.current.applyKeypadDispatchCommand(cmd, liveNowUsRef.current);
        if (!res.ok) {
          return commitAck({ commandId, accepted: false, rejectReason: res.reason ?? 'rejected', processedAtMs: nowMs });
        }
        if (dispatchReportsRef?.current) stepAndBroadcastLive(dispatchReportsRef.current);
        sendMultiDsRef.current?.({ type: 'clearSingleStop', team: robot, confirmed: true });
        const ack = commitAck({ commandId, accepted: true, processedAtMs: nowMs });
        refreshView();
        return ack;
      }

      const m = s.fleet.find((item) => item.robot === robot);
      if (!m) {
        return commitAck({ commandId, accepted: false, rejectReason: 'robot_not_found', processedAtMs: nowMs });
      }

      m.singleStopped = false;
      m.yieldState = makeNormalYieldState(m.robot, m.taskId, nowMs);
      const ack = commitAck({ commandId, accepted: true, processedAtMs: nowMs });
      refreshView();
      return ack;
    },
    [commitAck, dispatchReportsRef, refreshView, rejectReadonly, role, stepAndBroadcastLive, terminalId],
  );

  /**
   * 独立全场急停（§10.26）：
   *  - 主控 / 导演组 / 后台任意角色均可一键触发，绝不受单机选中影响；
   *  - 若当前连接 5900 lan-monitor（含导演组/后台只读终端），直接发送权威 `lan.estop.trigger`（`scope: 'all'`）；
   *  - 二次点击只增计数、重申锁存，绝不无确认复位；
   *  - 同步锁存 live DispatchController、广播 NT4 `estop_locked` 并联动 5899 multiDs.estopAll()。
   */
  const triggerGlobalEstop = useCallback(
    (reason = 'operator_global_estop', opts?: { notifyExternal?: boolean }) => {
      const s = simRef.current;
      const nowMs = Date.now();
      const requestId = `estop-${s.cmdCounter++}`;

      const msg: LanGlobalEstopTriggerMessage = {
        type: 'lan.estop.trigger',
        requestId,
        scope: 'all',
        sourceTerminalId: terminalId,
        sourceRole: role,
        triggeredAtMs: nowMs,
        reason,
        selectedRobotIgnored: selectedRobot,
      };
      const kpCmd: KeypadDispatchCommand = {
        kind: 'global_estop',
        commandId: requestId,
        scope: 'all',
        selectedRobotIgnored: selectedRobot,
        reason,
        source: 'soft_keypad',
        issuedAtMs: nowMs,
        operatorTerminalId: terminalId,
      };
      if (!isLanGlobalEstopTrigger(msg) || validateLanClientMessage(msg).length > 0 || validateKeypadDispatchCommand(kpCmd).length > 0) {
        setProtocolIssueCount((c) => c + 1);
      }

      // 若已接入 5900 lan-monitor（主控/导演/后台任意角色），直发权威 lan.estop.trigger
      if (lanEnabled || lanMonitor.status === 'connected') {
        lanMonitor.triggerGlobalEstop(reason, selectedRobot);
      }

      // 同步锁存 live DispatchController 并立即向 NT4 下发 estop_locked
      liveCtrlRef.current.applyKeypadAction({
        kind: 'global_estop',
        scope: 'all',
        issuedAtUs: liveNowUsRef.current,
        operatorId: terminalId,
      });
      if (role === 'master' && dispatchReportsRef?.current) {
        stepAndBroadcastLive(dispatchReportsRef.current);
      }

      const audit: LanGlobalEstopAudit = {
        seq: s.estop.triggerCount + 1,
        requestId,
        triggeredAtMs: nowMs,
        masterReceivedAtMs: nowMs,
        sourceTerminalId: terminalId,
        sourceRole: role,
        sourceDisplayName: displayName,
        reason,
      };

      const allTeams = Array.from(
        new Set([
          ...s.fleet.map((m) => m.robot),
          ...activeTeamsRef.current,
          ...Array.from(dsMapRef.current.keys()),
        ]),
      ).sort((a, b) => a - b);

      s.estop = {
        latched: true,
        latchedTeams: allTeams,
        latchedAtMs: s.estop.latchedAtMs ?? nowMs,
        lastTriggeredBy: audit,
        triggerCount: s.estop.triggerCount + 1,
        autoResumeAllowed: false,
      };
      latchMockFleetForEstop(s, nowMs, () => true);

      pushAlert('global_estop_latched', 'critical', `GLOBAL E-STOP latched by ${displayName} (${role})`);
      if (opts?.notifyExternal !== false && role === 'master') {
        onExternalGlobalEstop();
      }
      refreshView();
    },
    [
      dispatchReportsRef,
      displayName,
      lanEnabled,
      lanMonitor,
      onExternalGlobalEstop,
      pushAlert,
      refreshView,
      role,
      selectedRobot,
      stepAndBroadcastLive,
      terminalId,
    ],
  );

  /**
   * 仅主控经显式两步确认可解除全场急停：
   *  - 经 5899 发送 `clearEstopAll({ confirmed: true })` 与逐机 `clearEstop`（回落 disabled）；
   *  - 若主控连在 5900，同步发送 `lan.estop.clear({ confirmed: true })`；
   *  - 解除后机器人保持 postEstopHold 静止态 / DS disabled 态，绝不自动使能、绝不自动续行。
   */
  const clearGlobalEstopConfirmed = useCallback((): boolean => {
    if (isLanReadonlyRole(role)) return false;
    const s = simRef.current;
    const nowMs = Date.now();
    const hubSafety = multiDsHubRef.current?.safety;
    const liveDsEstoppedTeams = Array.from(dsMapRef.current.values())
      .filter((st) => st.state === 'estopped')
      .map((st) => st.team)
      .sort((a, b) => a - b);
    if (!s.estop.latched && liveDsEstoppedTeams.length === 0 && !hubSafety?.globalEstopActive) return true;

    const clearMsg = {
      type: 'lan.estop.clear' as const,
      requestId: `estop-clr-${s.cmdCounter++}`,
      sourceTerminalId: terminalId,
      sourceRole: 'master' as const,
      confirmed: true as const,
      issuedAtMs: nowMs,
    };
    if (validateLanClientMessage(clearMsg).length > 0) {
      setProtocolIssueCount((c) => c + 1);
      return false;
    }

    const teamsToClear = Array.from(
      new Set([
        ...s.estop.latchedTeams,
        ...liveDsEstoppedTeams,
        ...(hubSafety?.estopLatchedTeams ?? []),
        ...activeTeamsRef.current,
        ...Array.from(dsMapRef.current.keys()),
      ]),
    ).sort((a, b) => a - b);

    s.estop = {
      latched: false,
      latchedTeams: [],
      latchedAtMs: null,
      lastTriggeredBy: s.estop.lastTriggeredBy,
      triggerCount: s.estop.triggerCount,
      autoResumeAllowed: false,
    };
    s.externalLiveEstopAtMs = null;
    s.dispatches.clear();
    s.conflicts = [];
    releaseMockFleetToPostEstopHold(s, nowMs);

    // live DispatchController：仅清急停闩锁，保持 postEstopHold 严禁自动续行
    liveCtrlRef.current.applyKeypadAction({
      kind: 'clear_global_estop',
      confirmed: true,
      issuedAtUs: liveNowUsRef.current,
      operatorId: terminalId,
    });
    if (dispatchReportsRef?.current) {
      stepAndBroadcastLive(dispatchReportsRef.current);
    }

    if (lanEnabled || lanMonitor.status === 'connected') {
      lanMonitor.clearGlobalEstop();
    }
    if (dataSourceRef.current === 'live' || liveDsEstoppedTeams.length > 0 || hubSafety?.globalEstopActive) {
      sendMultiDsRef.current?.({ type: 'clearEstopAll', confirmed: true });
      onExternalClearGlobalEstop?.(teamsToClear);
    }
    setMockRunning(false);
    refreshView();
    return true;
  }, [
    dispatchReportsRef,
    lanEnabled,
    lanMonitor,
    onExternalClearGlobalEstop,
    refreshView,
    role,
    stepAndBroadcastLive,
    terminalId,
  ]);

  /** 触发可复现的 YOLO 捡球改线冲突场景（mock 模式） */
  const triggerYoloConflictScenario = useCallback(() => {
    if (isLanReadonlyRole(role)) return;
    const { started, visionRouteInvalid } = applyMockYoloConflictScenario(simRef.current, Date.now(), pushAlert);
    if (!started) return;
    if (visionRouteInvalid) setProtocolIssueCount((c) => c + 1);
    setMockRunning(true);
    refreshView();
  }, [pushAlert, refreshView, role]);

  /** 触发吸球失败故障场景（mock 模式） */
  const triggerIntakeFailureScenario = useCallback(
    (robot?: RobotId) => {
      if (isLanReadonlyRole(role)) return;
      const s = simRef.current;
      if (s.estop.latched) return;
      const targetId = robot ?? selectedRobot;
      const m = s.fleet.find((item) => item.robot === targetId) ?? s.fleet[0];
      if (!m) return;
      m.singleStopped = false;
      m.postEstopHold = false;
      m.intakeActive = true;
      m.intakeFault = 'intake_stalled_no_ball';
      m.taskId = `yolo-pickup-stall-${s.cmdCounter++}`;
      m.taskLabel = 'YOLO Pickup (Stalled)';
      m.speedMps = 0;
      setSelectedRobot(m.robot);
      pushAlert('conflict_warning', 'warning', `${m.name} intake stalled — cancel & switch task`, m.robot);
      refreshView();
    },
    [pushAlert, refreshView, role, selectedRobot],
  );

  /** 启动开演前低速巡边演示（mock 模式） */
  const triggerPerimeterCheckScenario = useCallback(() => {
    if (isLanReadonlyRole(role)) return;
    const s = simRef.current;
    if (s.estop.latched || perimeterLoop.length < 2) return;
    s.dispatches.clear();
    s.conflicts = [];
    for (const m of s.fleet) {
      m.singleStopped = false;
      m.postEstopHold = false;
      m.intakeActive = false;
      m.intakeFault = null;
      m.visionRoute = null;
    }
    s.perimeterActive = true;
    s.perimeterProgress = 0;
    setMockRunning(true);
    refreshView();
  }, [perimeterLoop.length, refreshView, role]);

  const toggleMockRunning = useCallback(() => {
    if (isLanReadonlyRole(role)) return;
    const s = simRef.current;
    if (s.estop.latched) return;
    if (!mockRunning) {
      for (const m of s.fleet) {
        if (!m.estopped && !m.singleStopped) m.postEstopHold = false;
      }
    }
    setMockRunning((v) => !v);
  }, [mockRunning, role]);

  const resetMockDemo = useCallback(() => {
    if (isLanReadonlyRole(role)) return;
    const s = simRef.current;
    if (s.estop.latched) return;
    s.tShowS = 12.0;
    s.fleet = initMockFleet(activeTeams, fieldMap.sizeM.widthM, fieldMap.sizeM.depthM, Date.now());
    s.conflicts = [];
    s.dispatches.clear();
    s.alerts = [];
    s.perimeterActive = false;
    s.perimeterProgress = 0;
    setMockRunning(true);
    refreshView();
  }, [activeTeams, fieldMap.sizeM.depthM, fieldMap.sizeM.widthM, refreshView, role]);

  const lan: RadarLanControls = useMemo(
    () => ({
      url: lanUrl,
      setUrl: setLanUrl,
      token: lanToken,
      setToken: setLanToken,
      enabled: lanEnabled,
      connect: () => setLanEnabled(true),
      disconnect: () => setLanEnabled(false),
      status: lanMonitor.status,
      error: lanMonitor.error,
      rttMs: lanMonitor.rttMs,
      terminalId,
      displayName,
    }),
    [displayName, lanEnabled, lanMonitor.error, lanMonitor.rttMs, lanMonitor.status, lanToken, lanUrl, terminalId],
  );

  const executeKeypadCommand = useCallback(
    (cmd: KeypadDispatchCommand): KeypadCommandAck => {
      const nowMs = Date.now();
      const errs = validateKeypadDispatchCommand(cmd);
      if (errs.length > 0) {
        return commitAck({
          commandId: typeof cmd.commandId === 'string' ? cmd.commandId : `kp-err-${nowMs}`,
          accepted: false,
          rejectReason: errs[0],
          processedAtMs: nowMs,
        });
      }
      switch (cmd.kind) {
        case 'global_estop': {
          // 物理按键板/WebHID 全场急停：无视单机选中，无视只读机位，立即急停全队
          triggerGlobalEstop(cmd.reason ?? `physical_${cmd.source}_global_estop`);
          return commitAck({
            commandId: cmd.commandId,
            accepted: true,
            processedAtMs: nowMs,
          });
        }
        case 'assign_priority':
          return assignPriority(cmd.conflictId, cmd.priorityRobot, cmd.source);
        case 'switch_task':
          return cancelIntakeAndSwitchTask(cmd.robot, cmd.nextTaskKind, cmd.source);
        case 'stop_single_robot':
          return stopSingleRobot(cmd.robot, cmd.source);
        case 'clear_single_stop':
          return clearSingleStop(cmd.robot, cmd.source);
      }
    },
    [assignPriority, cancelIntakeAndSwitchTask, clearSingleStop, commitAck, stopSingleRobot, triggerGlobalEstop],
  );

  // 将会话级物理按键板 / 宏键盘 + WebHID 常驻服务接到当前调度状态（切 2D/3D 或换页绝不断开 WebHID 与 F12 急停）
  const executeKeypadCommandRef = useRef(executeKeypadCommand);
  executeKeypadCommandRef.current = executeKeypadCommand;
  const keypadSink = useMemo<KeypadDispatchSink>(
    () => ({
      get readonlyMode() {
        return readonlyModeRef.current;
      },
      get terminalId() {
        return terminalIdRef.current;
      },
      get selectedRobot() {
        return selectedRobotRef.current;
      },
      getRobots: () => latestSnapshotRef.current?.robots ?? [],
      getConflicts: () => latestSnapshotRef.current?.activeConflicts ?? [],
      getDispatches: () => latestSnapshotRef.current?.activeDispatches ?? [],
      selectRobot: (robot: RobotId) => setSelectedRobot(robot),
      executeKeypadCommand: (cmd: KeypadDispatchCommand) => executeKeypadCommandRef.current(cmd),
    }),
    [],
  );

  useEffect(() => {
    const svc = getKeypadService();
    svc.setDispatchSink(keypadSink);
    svc.startListening();
  }, [keypadSink, role]);

  /** 同步权威动态巡边自检结果到雷达快照并即时下推 5900 lan-monitor */
  const syncPerimeterSummary = useCallback(
    (
      summary: PerimeterVerificationSummary,
      active: boolean,
      simulatedPoses?: ReadonlyMap<RobotId, { xM: number; yM: number; headingRad: number }>,
    ) => {
      const s = simRef.current;
      s.perimeterSummary = summary;
      s.externalPerimeterActive = active;
      s.externalPerimeterPoses = simulatedPoses && simulatedPoses.size > 0 ? simulatedPoses : null;
      applyMockSyncPerimeterPoses(s, active, perimeterLoop, simulatedPoses);
      refreshView();
      publishProgressToHub();
    },
    [perimeterLoop, publishProgressToHub, refreshView],
  );

  return {
    role,
    setRole,
    readonlyMode: isLanReadonlyRole(role),
    dataSource,
    setDataSource,
    mockRunning,
    toggleMockRunning,
    resetMockDemo,
    stageZones: activeZones,
    zoneErrors,
    perimeterLoop,
    perimeterPaths: perimeterResult.paths,
    perimeterError: perimeterResult.error,
    perimeterVerification: perimeterResult.verification,
    updateStageZones,
    updateSpeedPolicy,
    updatePerimeterClearance,
    resetDefaultZones,
    replaceStageZones,
    lan,
    snapshot: renderBundle.snapshot,
    routes: renderBundle.routes,
    selectedRobot,
    selectRobot: setSelectedRobot,
    lastAck,
    protocolIssueCount: protocolIssueCount + lanMonitor.protocolIssueCount,
    assignPriority,
    cancelIntakeAndSwitchTask,
    stopSingleRobot,
    clearSingleStop,
    executeKeypadCommand,
    triggerGlobalEstop,
    clearGlobalEstopConfirmed,
    triggerYoloConflictScenario,
    triggerIntakeFailureScenario,
    triggerPerimeterCheckScenario,
    syncPerimeterSummary,
  };
}
