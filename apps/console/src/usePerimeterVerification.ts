/**
 * usePerimeterVerification —— 控制台动态巡边自检闭环 Hook（Stage 2 · §10.24 / §10.26）。
 *
 * 驱动 `@roboatc/field-model` 的纯核心状态机 `PerimeterCheckEngine`：
 *  - 支持双模式：
 *    1) `sim`：演示 / 仿真闭环自检（通过 `PerimeterSimDriver` 沿 `generatePerimeterPaths` 校验安全环逐点推进，
 *       用于排练、离线演练与无头回归，同样严格执行全车身 OBB 安全区、间距、偏航与急停中止）；
 *    2) `live`：真实 NT4 / fake-robot 实跑闭环（下发巡边路径 arm/start、低速演出时钟与 multi-DS 使能，
 *       消费每机实时位姿/健康/RTT/电压，失败或中止立即停发时钟并 disableAll）。
 *  - 严格 fail-closed：
 *    - 干测试锁（`dryTestLocked`）开启时禁止启动巡边；
 *    - 全场急停（`globalEstopLatched`）触发即刻中止（即使已 `passed` 也立即失效，绝不自动恢复）；
 *    - 舞台四区、场地或机队列表变更时自动失效并回落 `idle`，重新锁住 Preflight 开演门禁；
 *  - 实时暴露权威 `PerimeterVerificationSummary` 供 Preflight 门禁与 5900 `lan-monitor` 快照同步。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_FOOTPRINT,
  PerimeterCheckEngine,
  PerimeterSimDriver,
  type FieldMap,
  type PerimeterCheckSnapshot,
  type PerimeterCheckThresholds,
  type PerimeterFaultInjectionKind,
  type PerimeterRobotTelemetrySample,
  type RobotFootprint,
  type RobotPose2D,
} from '@roboatc/field-model';
import type {
  LadderLevel,
  MultiDsRobotStatus,
  PerimeterVerificationSummary,
  RobotId,
  ShowClockSample,
  StageZoneConfig,
} from '@roboatc/show-protocol';
import type { MultiDsCommand } from './useMultiDs';
import type { RobotState } from './useRobots';

export type PerimeterShowCommand =
  | { kind: 'start'; showId: string; tStartShowUs: number }
  | { kind: 'stop' }
  | { kind: 'arm'; showId: string; segmentId: number; path?: unknown };

export type PerimeterExecutionMode = 'sim' | 'live';

export interface UsePerimeterVerificationOptions {
  showId: string;
  fieldMap: FieldMap;
  stageZones: StageZoneConfig;
  activeTeams: RobotId[];
  liveRobots: RobotState[];
  dsMap: Map<number, MultiDsRobotStatus>;
  multiDsConnected: boolean;
  dryTestLocked: boolean;
  globalEstopLatched: boolean;
  readonlyMode: boolean;
  showRunning: boolean;
  ladderLevel: LadderLevel;
  /** 可选按机器人配置的真实含保险杠外廓（透传至 PerimeterCheckEngine 替代统一默认外廓） */
  footprintsByRobot?: ReadonlyMap<RobotId, RobotFootprint> | Readonly<Record<number, RobotFootprint>>;
  thresholds?: Partial<PerimeterCheckThresholds>;
  sendShowCommand?: (robot: RobotId, cmd: PerimeterShowCommand) => void;
  publishClock?: (sample: ShowClockSample) => void;
  sendMultiDs?: (cmd: MultiDsCommand) => void;
  onAlert?: (
    severity: 'info' | 'warning' | 'critical',
    message: string,
    robot?: RobotId,
  ) => void;
}

export interface PerimeterVerificationApi {
  snapshot: PerimeterCheckSnapshot;
  summary: PerimeterVerificationSummary;
  /** 最终开演放行许可（同时复核 state === 'passed'、isPerimeterReadyToStart 且无急停锁存） */
  readyToStart: boolean;
  mode: PerimeterExecutionMode;
  setMode: (mode: PerimeterExecutionMode) => void;
  /** 排练故障注入类型（'none' 表示无注入；默认一键按钮切换 'path_deviation'） */
  injectedFault: PerimeterFaultInjectionKind;
  setInjectedFault: (fault: PerimeterFaultInjectionKind) => void;
  /** 快捷排练开关：一键开关“注入巡边偏差故障” */
  toggleDeviationFault: () => void;
  /** 当前仿真运行时的每机实时位姿（供雷达画布叠加展示） */
  simulatedPoses: ReadonlyMap<RobotId, RobotPose2D>;
  /** 实机 NT4 巡边是否正在接管 /roboatc/clock（防止与 useShow 空闲心跳冲突） */
  isLiveClockActive: boolean;
  /** 能否点击“开始巡边自检”及其禁用原因 */
  canStart: boolean;
  startBlockedReason: 'readonly' | 'dry_test' | 'estop' | 'show_running' | 'running' | null;
  start: (overrideMode?: PerimeterExecutionMode) => void;
  abort: () => void;
  reset: () => void;
}

export function usePerimeterVerification(
  opts: UsePerimeterVerificationOptions,
): PerimeterVerificationApi {
  const {
    showId,
    fieldMap,
    stageZones,
    activeTeams,
    liveRobots,
    dsMap,
    multiDsConnected,
    dryTestLocked,
    globalEstopLatched,
    readonlyMode,
    showRunning,
    ladderLevel,
    footprintsByRobot,
    thresholds,
  } = opts;

  const [mode, setModeState] = useState<PerimeterExecutionMode>('sim');
  const [injectedFault, setInjectedFault] = useState<PerimeterFaultInjectionKind>('none');

  const footprintsSig = useMemo(() => {
    if (!footprintsByRobot) return null;
    const entries: Array<[number, number, number]> = [];
    if (footprintsByRobot instanceof Map) {
      for (const [id, fp] of footprintsByRobot.entries()) {
        if (fp) entries.push([id, fp.lengthM, fp.widthM]);
      }
    } else {
      for (const [k, fp] of Object.entries(footprintsByRobot)) {
        const id = Number(k);
        if (Number.isFinite(id) && fp) entries.push([id, fp.lengthM, fp.widthM]);
      }
    }
    entries.sort((a, b) => a[0] - b[0]);
    return entries;
  }, [footprintsByRobot]);

  // 稳定签名：舞台四区、场地尺寸、机队、真实含保险杠外廓或演出 ID 变化即重建状态机并重新锁门禁
  const configSig = useMemo(
    () =>
      JSON.stringify({
        showId,
        teams: activeTeams,
        fieldId: fieldMap.id,
        sizeM: fieldMap.sizeM,
        stageZones,
        footprints: footprintsSig,
        thresholds: thresholds ?? null,
      }),
    [activeTeams, fieldMap.id, fieldMap.sizeM, footprintsSig, showId, stageZones, thresholds],
  );

  const createBundle = useCallback(() => {
    const engine = new PerimeterCheckEngine({
      showId: showId || 'stage-show',
      teams: activeTeams,
      stageOrMap: fieldMap,
      stageZones,
      footprint: DEFAULT_FOOTPRINT,
      footprintsByRobot,
      sampleStepM: 0.5,
      thresholds,
      initialNowMs: Date.now(),
    });
    const driver = new PerimeterSimDriver(engine);
    return { engine, driver };
  }, [activeTeams, fieldMap, footprintsByRobot, showId, stageZones, thresholds]);

  const bundleRef = useRef<{ engine: PerimeterCheckEngine; driver: PerimeterSimDriver } | null>(null);
  if (!bundleRef.current) {
    bundleRef.current = createBundle();
  }
  const lastSigRef = useRef<string>(configSig);

  const [snapshot, setSnapshot] = useState<PerimeterCheckSnapshot>(() =>
    bundleRef.current!.engine.getSnapshot(),
  );

  // 最新外部引用存 ref，避免高频 tick effect 反复重启
  const liveRobotsRef = useRef(liveRobots);
  liveRobotsRef.current = liveRobots;
  const dsMapRef = useRef(dsMap);
  dsMapRef.current = dsMap;
  const multiDsConnectedRef = useRef(multiDsConnected);
  multiDsConnectedRef.current = multiDsConnected;
  const estopRef = useRef(globalEstopLatched);
  estopRef.current = globalEstopLatched;
  const ladderRef = useRef(ladderLevel);
  ladderRef.current = ladderLevel;
  const faultRef = useRef(injectedFault);
  faultRef.current = injectedFault;
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const sendShowCmdRef = useRef(opts.sendShowCommand);
  sendShowCmdRef.current = opts.sendShowCommand;
  const publishClockRef = useRef(opts.publishClock);
  publishClockRef.current = opts.publishClock;
  const sendMultiDsRef = useRef(opts.sendMultiDs);
  sendMultiDsRef.current = opts.sendMultiDs;
  const onAlertRef = useRef(opts.onAlert);
  onAlertRef.current = opts.onAlert;

  const activeRunModeRef = useRef<PerimeterExecutionMode>('sim');
  const liveRunStartedAtMsRef = useRef<number>(0);
  const liveMotionEngagedRef = useRef<boolean>(false);
  const lastNotifiedStateRef = useRef<PerimeterCheckSnapshot['state']>('idle');
  const lastPoseArrivalRef = useRef<Map<RobotId, { pose: RobotState['pose']; atMs: number }>>(new Map());

  // 记录每机位姿引用变更时刻，避免 live 模式下用 nowMs 掩盖陈旧位姿
  useEffect(() => {
    const nowMs = Date.now();
    for (const r of liveRobots) {
      const prev = lastPoseArrivalRef.current.get(r.robot);
      if (r.pose && (!prev || prev.pose !== r.pose)) {
        lastPoseArrivalRef.current.set(r.robot, { pose: r.pose, atMs: nowMs });
      }
    }
  }, [liveRobots]);

  const buildLiveSamples = useCallback(
    (nowMs: number, faultTarget: RobotId | undefined): PerimeterRobotTelemetrySample[] => {
      const robotsNow = liveRobotsRef.current;
      const dsNow = dsMapRef.current;
      const dsConn = multiDsConnectedRef.current;
      const fault = faultRef.current;
      const firstPeerPose = robotsNow.find((item) => item.robot !== faultTarget && item.pose)?.pose ?? null;

      return activeTeams.map((team) => {
        const r = robotsNow.find((item) => item.robot === team);
        const ds = dsNow.get(team);
        let pose: RobotPose2D | null = r?.pose
          ? { xM: r.pose.xM, yM: r.pose.yM, headingRad: r.pose.headingRad }
          : null;
        let connected = Boolean(r?.connected && r?.live);
        let batteryVolts = ds?.linked && Number.isFinite(ds.batteryVolts) ? ds.batteryVolts : null;
        let speedMps: number | undefined;
        const arrival = lastPoseArrivalRef.current.get(team);
        const poseUpdatedAtMs = arrival && arrival.pose === r?.pose ? arrival.atMs : nowMs;

        // 排练故障注入在实跑模式也支持安全验证拦截链路
        if (fault !== 'none' && team === faultTarget) {
          if ((fault === 'path_deviation' || fault === 'start_pose_deviation') && pose) {
            pose = { xM: pose.xM + 0.55, yM: pose.yM, headingRad: pose.headingRad };
          } else if (fault === 'safety_zone_intrusion' && pose) {
            pose = { xM: pose.xM, yM: fieldMap.sizeM.depthM / 2 - 0.15, headingRad: pose.headingRad };
          } else if (fault === 'robot_spacing_violation' && pose && firstPeerPose) {
            pose = { xM: firstPeerPose.xM + 0.55, yM: firstPeerPose.yM, headingRad: pose.headingRad };
          } else if (fault === 'low_battery') {
            batteryVolts = 10.5;
          } else if (fault === 'link_lost') {
            connected = false;
          } else if (fault === 'speed_limit_exceeded') {
            speedMps = Math.max(1.2, stageZones.speedPolicy.perimeterMaxSpeedMps + 0.5);
          }
        }

        return {
          robot: team,
          connected,
          dsLinked: dsConn && Boolean(ds?.linked),
          estopped: ds?.state === 'estopped' || r?.health?.estopped === true,
          pose,
          poseUpdatedAtMs,
          batteryVolts,
          linkRttMs: r?.rttMs ?? -1,
          clockOffsetMs: 0,
          ...(speedMps !== undefined ? { speedMps } : {}),
        };
      });
    },
    [activeTeams, fieldMap.sizeM.depthM, stageZones.speedPolicy.perimeterMaxSpeedMps],
  );

  const disarmLiveMotion = useCallback(() => {
    if (!liveMotionEngagedRef.current) return;
    liveMotionEngagedRef.current = false;
    const nowUs = performance.now() * 1000;
    publishClockRef.current?.({ tMonotonicUs: nowUs, tShowUs: 0, running: false });
    for (const team of activeTeams) {
      sendShowCmdRef.current?.(team, { kind: 'stop' });
    }
    sendMultiDsRef.current?.({ type: 'disableAll' });
  }, [activeTeams]);

  // 舞台四区 / 机队 / 场地变化 → 自动停机重建并重置回 idle（绝不沿用旧场地的通过状态）
  useEffect(() => {
    if (lastSigRef.current === configSig) return;
    lastSigRef.current = configSig;
    disarmLiveMotion();
    bundleRef.current = createBundle();
    lastNotifiedStateRef.current = 'idle';
    setSnapshot(bundleRef.current.engine.getSnapshot());
  }, [configSig, createBundle, disarmLiveMotion]);

  // 卸载时清理任何实机巡边使能
  useEffect(() => () => disarmLiveMotion(), [disarmLiveMotion]);

  const notifyTransition = useCallback((next: PerimeterCheckSnapshot) => {
    if (next.state === lastNotifiedStateRef.current) return;
    lastNotifiedStateRef.current = next.state;
    if (next.state === 'passed') {
      onAlertRef.current?.(
        'info',
        `Perimeter check passed (${next.robots.length}/${next.robots.length}) — Preflight unlocked`,
      );
    } else if (next.state === 'failed') {
      const first = next.blockingIssues[0];
      onAlertRef.current?.(
        'critical',
        first ? `Perimeter check failed: ${first.message}` : 'Perimeter check failed',
        first?.robot ?? undefined,
      );
    } else if (next.state === 'aborted') {
      const first = next.blockingIssues[0];
      onAlertRef.current?.(
        'critical',
        first ? `Perimeter check aborted: ${first.message}` : 'Perimeter check aborted',
      );
    }
  }, []);

  // 全场急停上升沿 / 锁存：立即中止正在进行或已通过的巡边自检（fail-closed，绝不自动恢复）
  useEffect(() => {
    if (!globalEstopLatched) return;
    const bundle = bundleRef.current;
    if (!bundle) return;
    const cur = bundle.engine.getSnapshot();
    if (cur.state === 'running' || cur.state === 'passed') {
      disarmLiveMotion();
      const next = bundle.engine.abort(Date.now(), 'global_estop');
      notifyTransition(next);
      setSnapshot(next);
    }
  }, [disarmLiveMotion, globalEstopLatched, notifyTransition]);

  // 干测试锁运行中开启：立即撤使能并中止巡边（§10.20 / §10.24 红线）
  useEffect(() => {
    if (!dryTestLocked) return;
    const bundle = bundleRef.current;
    if (!bundle) return;
    const cur = bundle.engine.getSnapshot();
    if (cur.state === 'running') {
      disarmLiveMotion();
      const next = bundle.engine.abort(
        Date.now(),
        'manual_abort',
        '干测试锁已开启，动态巡边自检已立即中止',
      );
      notifyTransition(next);
      setSnapshot(next);
    }
  }, [disarmLiveMotion, dryTestLocked, notifyTransition]);

  // 运行时推进循环（sim 闭环仿真 / live 真实 NT4 闭环监控）
  useEffect(() => {
    if (snapshot.state !== 'running') return;
    const runMode = activeRunModeRef.current;

    if (runMode === 'sim') {
      const timer = window.setInterval(() => {
        const bundle = bundleRef.current;
        if (!bundle) return;
        const nowMs = Date.now();
        if (estopRef.current) {
          const aborted = bundle.engine.abort(nowMs, 'global_estop');
          notifyTransition(aborted);
          setSnapshot(aborted);
          return;
        }
        // 每 45ms 推进 2 个 0.45s 物理步（保持真实巡边低速上限校验且不漏拐角，全程约 2.2~2.6s 完成）
        let next = bundle.driver.getSnapshot();
        for (let sub = 0; sub < 2; sub++) {
          if (next.state !== 'running') break;
          next = bundle.driver.step({
            dtS: 0.45,
            nowMs: nowMs + sub,
            fault: faultRef.current,
            faultTriggerRatio: 0.2,
            batteryVolts: 12.6,
            linkRttMs: 2.8,
            globalEstopLatched: estopRef.current,
          });
        }
        notifyTransition(next);
        setSnapshot(next);
      }, 45);
      return () => window.clearInterval(timer);
    }

    // live 模式：按 100ms 持续广播低速演出时钟，并把真实 NT4 位姿/健康/DS 电压喂给状态机
    const timer = window.setInterval(() => {
      const bundle = bundleRef.current;
      if (!bundle) return;
      const nowMs = Date.now();
      if (estopRef.current) {
        disarmLiveMotion();
        const aborted = bundle.engine.abort(nowMs, 'global_estop');
        notifyTransition(aborted);
        setSnapshot(aborted);
        return;
      }

      const elapsedUs = Math.max(0, (nowMs - liveRunStartedAtMsRef.current) * 1000);
      publishClockRef.current?.({
        tMonotonicUs: performance.now() * 1000,
        tShowUs: elapsedUs,
        running: true,
      });

      const curSnap = bundle.engine.getSnapshot();
      const samples = buildLiveSamples(nowMs, curSnap.robots[0]?.robot);

      const next = bundle.engine.step(
        {
          robots: samples,
          globalEstopLatched: estopRef.current,
          ladderLevel: ladderRef.current,
        },
        nowMs,
      );
      if (next.state !== 'running') {
        disarmLiveMotion();
      }
      notifyTransition(next);
      setSnapshot(next);
    }, 100);

    return () => window.clearInterval(timer);
  }, [buildLiveSamples, disarmLiveMotion, notifyTransition, snapshot.state]);

  const setMode = useCallback((nextMode: PerimeterExecutionMode) => {
    if (bundleRef.current?.engine.getSnapshot().state === 'running') return;
    setModeState(nextMode);
  }, []);

  const toggleDeviationFault = useCallback(() => {
    setInjectedFault((prev) => (prev === 'path_deviation' ? 'none' : 'path_deviation'));
  }, []);

  const startBlockedReason: PerimeterVerificationApi['startBlockedReason'] = readonlyMode
    ? 'readonly'
    : dryTestLocked
      ? 'dry_test'
      : globalEstopLatched
        ? 'estop'
        : showRunning
          ? 'show_running'
          : snapshot.state === 'running'
            ? 'running'
            : null;
  const canStart = startBlockedReason === null;

  const start = useCallback(
    (overrideMode?: PerimeterExecutionMode) => {
      if (readonlyMode || dryTestLocked || showRunning) return;
      const bundle = bundleRef.current;
      if (!bundle) return;
      const nowMs = Date.now();
      const chosenMode = overrideMode ?? modeRef.current;
      if (overrideMode) setModeState(overrideMode);
      activeRunModeRef.current = chosenMode;
      disarmLiveMotion();

      let next = bundle.driver.start(nowMs, { globalEstopLatched: estopRef.current });
      if (chosenMode === 'live' && next.state === 'running') {
        // 实机 fail-closed 预检：在向真机发 arm/start/enableAll 前先跑一帧静态就位/链路/电压/安全区校验，
        // 任一异常即刻拦截，绝不向离线/超差/越界/低电机器人下发使能！
        const preSamples = buildLiveSamples(nowMs, next.robots[0]?.robot);
        next = bundle.engine.step(
          {
            robots: preSamples,
            globalEstopLatched: estopRef.current,
            ladderLevel: ladderRef.current,
          },
          nowMs,
        );
        if (next.state === 'running') {
          liveRunStartedAtMsRef.current = nowMs;
          liveMotionEngagedRef.current = true;
          const perimShowId = `perimeter-${showId || 'stage'}`;
          for (const p of next.planPaths) {
            sendShowCmdRef.current?.(p.robot, {
              kind: 'arm',
              showId: perimShowId,
              segmentId: 0,
              path: p,
            });
            sendShowCmdRef.current?.(p.robot, {
              kind: 'start',
              showId: perimShowId,
              tStartShowUs: 0,
            });
          }
          sendMultiDsRef.current?.({ type: 'enableAll' });
        }
      }
      notifyTransition(next);
      setSnapshot(next);
    },
    [buildLiveSamples, disarmLiveMotion, dryTestLocked, notifyTransition, readonlyMode, showId, showRunning],
  );

  const abort = useCallback(() => {
    if (readonlyMode) return;
    const bundle = bundleRef.current;
    if (!bundle) return;
    disarmLiveMotion();
    const next = bundle.driver.abort(Date.now(), 'manual_abort');
    notifyTransition(next);
    setSnapshot(next);
  }, [disarmLiveMotion, notifyTransition, readonlyMode]);

  const reset = useCallback(() => {
    if (readonlyMode) return;
    const bundle = bundleRef.current;
    if (!bundle) return;
    disarmLiveMotion();
    lastNotifiedStateRef.current = 'idle';
    const next = bundle.driver.reset(Date.now());
    setSnapshot(next);
  }, [disarmLiveMotion, readonlyMode]);

  const simulatedPoses = useMemo(() => {
    const map = new Map<RobotId, RobotPose2D>();
    if (activeRunModeRef.current === 'sim' && snapshot.state === 'running') {
      for (const r of snapshot.robots) {
        if (r.currentPose) map.set(r.robot, r.currentPose);
      }
    }
    return map;
  }, [snapshot]);

  const readyToStart = snapshot.readyToStart && !globalEstopLatched;
  const isLiveClockActive = activeRunModeRef.current === 'live' && snapshot.state === 'running';

  return {
    snapshot,
    summary: snapshot.summary,
    readyToStart,
    mode,
    setMode,
    injectedFault,
    setInjectedFault,
    toggleDeviationFault,
    simulatedPoses,
    isLiveClockActive,
    canStart,
    startBlockedReason,
    start,
    abort,
    reset,
  };
}
