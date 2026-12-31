/**
 * useManagedSim —— §10.12 应用内一键托管模拟演出 React Hook（Wave 1 独立模块）。
 *
 * 封装 ManagedSimController 生命周期：
 *  - 一键启动/停止本地隔离端口仿真机队（无后端时平滑切入确定性机构回退）；
 *  - 与干测试锁、演出阶段、真机保护、只读端与外部全场急停自动联动（fail-closed）；
 *  - 场景切换、机队规模/种子调节与卡点机构动画一键触发测试；
 *  - 卸载时自动清理轮询/步进定时器并尝试安全停止已拉起的本地仿真机队，防止残留端口。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  simTopology,
  type MechChannel,
  type MechComponentPose,
  type RobotId,
} from '@roboatc/show-protocol';
import {
  DEFAULT_SAFETY_CONTEXT,
  ManagedSimController,
  createDefaultManagedSimConfig,
  evaluateManagedSimGate,
  type ManagedSimCuePresetId,
  type ManagedSimGateResult,
  type ManagedSimPortConfig,
  type ManagedSimSafetyContext,
  type ManagedSimScenarioId,
  type ManagedSimSnapshot,
  type ManagedSimTransport,
} from './managedSim';

export interface UseManagedSimOptions {
  /** 初始参演队号（默认 [9001..9006]） */
  initialTeams?: RobotId[];
  /** 安全门上下文（干测试锁/真机状态/演出阶段/全局急停/只读模式） */
  safety?: Partial<ManagedSimSafetyContext>;
  /** 隔离端口覆盖（默认控制口 15890，NT4 15801 起） */
  ports?: Partial<ManagedSimPortConfig>;
  /** 无本地托管后端时是否允许确定性回退（默认 true） */
  allowFallback?: boolean;
  /** 可注入自定义传输层（单测或 Tauri sidecar 桥接用） */
  transport?: ManagedSimTransport;
  /** 可选回调：将本地回退或托管状态中的机构遥测灌入 useMech().push */
  onMechSample?: (robot: RobotId, sample: { channel: MechChannel; value: number }) => void;
  /** 可选回调：将 5 节点 componentPoses 灌入 useMech().setComponentPoses 驱动 3D 视图 */
  onComponentPoses?: (robot: RobotId, poses: MechComponentPose[]) => void;
  /** 可选回调：当操作员在模拟面板触发急停时同步通知外层急停总线 */
  onGlobalEstopRequest?: (reason: string) => void;
}

export interface ManagedSimApi {
  snapshot: ManagedSimSnapshot;
  startGate: ManagedSimGateResult;
  stopGate: ManagedSimGateResult;
  scenarioGate: ManagedSimGateResult;
  cueGate: ManagedSimGateResult;
  clearEstopGate: ManagedSimGateResult;
  releaseHoldGate: ManagedSimGateResult;
  start: () => Promise<boolean>;
  stop: () => Promise<void>;
  estop: (reason?: string) => Promise<void>;
  clearEstop: (confirmed: boolean) => Promise<boolean>;
  releasePostEstopHold: (confirmed: boolean) => Promise<boolean>;
  setScenario: (scenario: ManagedSimScenarioId) => Promise<boolean>;
  setTeamCount: (count: number) => void;
  setSeed: (seed: number) => void;
  setIsolatedMode: (isolated: boolean) => void;
  triggerCuePreview: (preset: ManagedSimCuePresetId, targetRobot?: RobotId | 'all') => Promise<boolean>;
  resetError: () => void;
}

export function useManagedSim(opts: UseManagedSimOptions = {}): ManagedSimApi {
  const safety: ManagedSimSafetyContext = useMemo(
    () => ({
      ...DEFAULT_SAFETY_CONTEXT,
      ...(opts.safety ?? {}),
    }),
    [
      opts.safety?.dryTestLocked,
      opts.safety?.realHardwareConnected,
      opts.safety?.showPhase,
      opts.safety?.globalEstopLatched,
      opts.safety?.readonlyMode,
    ],
  );
  const safetyRef = useRef<ManagedSimSafetyContext>(safety);
  safetyRef.current = safety;

  const callbacksRef = useRef({
    onMechSample: opts.onMechSample,
    onComponentPoses: opts.onComponentPoses,
    onGlobalEstopRequest: opts.onGlobalEstopRequest,
  });
  callbacksRef.current = {
    onMechSample: opts.onMechSample,
    onComponentPoses: opts.onComponentPoses,
    onGlobalEstopRequest: opts.onGlobalEstopRequest,
  };

  const controllerRef = useRef<ManagedSimController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = new ManagedSimController({
      initialConfig: createDefaultManagedSimConfig({
        teams: opts.initialTeams,
        allowFallback: opts.allowFallback,
        ports: opts.ports,
      }),
      transport: opts.transport,
    });
  }

  const [snapshot, setSnapshot] = useState<ManagedSimSnapshot>(() => controllerRef.current!.getSnapshot());

  // 订阅纯状态机变更，并将回退模式遥测与组件姿态同步推给外部回调（如 useMech / Stage3D）
  useEffect(() => {
    const ctrl = controllerRef.current!;
    const unsub = ctrl.subscribe((next) => {
      setSnapshot(next);
      if (next.state === 'running' && next.backendMode === 'deterministic_fallback') {
        const { onMechSample, onComponentPoses } = callbacksRef.current;
        if (onMechSample || onComponentPoses) {
          for (const item of ctrl.extractMechSamples()) {
            if (onComponentPoses) onComponentPoses(item.robot, item.componentPoses);
            if (onMechSample) {
              for (const s of item.samples) onMechSample(item.robot, s);
            }
          }
        }
      }
    });
    return unsub;
  }, []);

  // 安全联动（fail-closed）：外层全局急停触发时，立刻同步锁存托管仿真急停
  useEffect(() => {
    if (!safety.globalEstopLatched) return;
    const ctrl = controllerRef.current!;
    if (!ctrl.getSnapshot().estopLatched) {
      void ctrl.estop('external_global_estop');
    }
  }, [safety.globalEstopLatched]);

  // 运行态轮询（HTTP 模式 1000ms 同步；确定性本地回退模式 100ms 10Hz 平滑步进）
  useEffect(() => {
    if (snapshot.state !== 'running') return;
    const ctrl = controllerRef.current!;
    const intervalMs = snapshot.backendMode === 'deterministic_fallback' ? 100 : 1000;
    const iv = setInterval(() => {
      void ctrl.pollOrStep();
    }, intervalMs);
    return () => clearInterval(iv);
  }, [snapshot.state, snapshot.backendMode]);

  // 卸载自动收尾：尽力安全停止托管仿真并释放端口
  useEffect(() => {
    return () => {
      const ctrl = controllerRef.current;
      if (ctrl && ctrl.getSnapshot().state !== 'idle') {
        void ctrl.stop({ ...DEFAULT_SAFETY_CONTEXT, readonlyMode: false });
      }
    };
  }, []);

  const start = useCallback(async (): Promise<boolean> => {
    const res = await controllerRef.current!.start(safetyRef.current);
    return res.ok;
  }, []);

  const stop = useCallback(async (): Promise<void> => {
    await controllerRef.current!.stop(safetyRef.current);
  }, []);

  const estop = useCallback(async (reason = 'managed_sim_panel_estop'): Promise<void> => {
    await controllerRef.current!.estop(reason);
    callbacksRef.current.onGlobalEstopRequest?.(reason);
  }, []);

  const clearEstop = useCallback(async (confirmed: boolean): Promise<boolean> => {
    const res = await controllerRef.current!.clearEstop(safetyRef.current, confirmed);
    return res.ok;
  }, []);

  const releasePostEstopHold = useCallback(async (confirmed: boolean): Promise<boolean> => {
    const res = await controllerRef.current!.releasePostEstopHold(safetyRef.current, confirmed);
    return res.ok;
  }, []);

  const setScenario = useCallback(async (scenario: ManagedSimScenarioId): Promise<boolean> => {
    const res = await controllerRef.current!.switchScenario(scenario, safetyRef.current);
    return res.ok;
  }, []);

  const setTeamCount = useCallback((count: number): void => {
    const clamped = Math.max(1, Math.min(9, Math.round(count)));
    const teams = Array.from({ length: clamped }, (_, i) => simTopology.teamBase + i);
    controllerRef.current!.updateConfig({ teams });
  }, []);

  const setSeed = useCallback((seed: number): void => {
    if (!Number.isFinite(seed)) return;
    controllerRef.current!.updateConfig({ seed: Math.round(seed) });
  }, []);

  const setIsolatedMode = useCallback((isolated: boolean): void => {
    controllerRef.current!.updateConfig({ ports: { isolatedMode: isolated } });
  }, []);

  const triggerCuePreview = useCallback(
    async (preset: ManagedSimCuePresetId, targetRobot: RobotId | 'all' = 'all'): Promise<boolean> => {
      const res = await controllerRef.current!.triggerCuePreview(preset, safetyRef.current, targetRobot);
      return res.ok;
    },
    [],
  );

  const resetError = useCallback((): void => {
    controllerRef.current!.resetError();
  }, []);

  const startGate = useMemo(
    () => evaluateManagedSimGate(snapshot, safety, 'start'),
    [snapshot, safety],
  );
  const stopGate = useMemo(
    () => evaluateManagedSimGate(snapshot, safety, 'stop'),
    [snapshot, safety],
  );
  const scenarioGate = useMemo(
    () => evaluateManagedSimGate(snapshot, safety, 'switch_scenario'),
    [snapshot, safety],
  );
  const cueGate = useMemo(
    () => evaluateManagedSimGate(snapshot, safety, 'trigger_cue'),
    [snapshot, safety],
  );
  const clearEstopGate = useMemo(
    () => evaluateManagedSimGate(snapshot, safety, 'clear_estop', { confirmed: true }),
    [snapshot, safety],
  );
  const releaseHoldGate = useMemo(
    () => evaluateManagedSimGate(snapshot, safety, 'release_hold', { confirmed: true }),
    [snapshot, safety],
  );

  return {
    snapshot,
    startGate,
    stopGate,
    scenarioGate,
    cueGate,
    clearEstopGate,
    releaseHoldGate,
    start,
    stop,
    estop,
    clearEstop,
    releasePostEstopHold,
    setScenario,
    setTeamCount,
    setSeed,
    setIsolatedMode,
    triggerCuePreview,
    resetError,
  };
}
