/**
 * managedSim —— §10.12 应用内一键无硬件托管模拟演出纯 TS 状态机与确定性回退内核。
 *
 * 设计契约（Wave 1 独立模块，Wave 2 零侵入挂入 App.tsx）：
 *  - 零 React/DOM 依赖，可在浏览器、Tauri 与 Node 端直接运行与单测；
 *  - 显式生命周期状态机：idle → starting → running → stopping → idle（异常落入 error，支持安全复位）；
 *  - 隔离端口配置校验：严格限制 loopback、合法端口段、零内部碰撞，并在隔离模式下禁止占用 5173/5810/5899/5900/1110/1150；
 *  - 安全门与干测试锁协同（fail-closed）：干测试锁/真机已连入/演出进行中/只读监看端/外部全场急停均阻断启动或触发；
 *  - 急停 fail-closed：任何状态（含只读端与干测试锁）均可立即触发急停，双击绝不复位，复位须显式 confirmed:true
 *    且进入 postEstopHold（绝不自动恢复运动或卡点）；
 *  - 无本地托管 HTTP 后端时（如纯网页预览或侧车未启动），按 allowFallback 确定性切入零随机本地机构仿真回退，
 *    产出符合 AS/WPILib Pose3d 约定的 5 节点 componentPoses 与炮塔速度/电压遥测。
 */
import {
  simTopology,
  type MechChannel,
  type MechComponentPose,
  type RobotId,
} from '@roboatc/show-protocol';

export type ManagedSimLifecycleState = 'idle' | 'starting' | 'running' | 'stopping' | 'error';

export type ManagedSimBackendMode = 'managed_http' | 'deterministic_fallback';

export type ManagedSimScenarioId =
  | 'none'
  | 'showcase-cues'
  | 'yolo-conflict'
  | 'intake-fail'
  | 'combined';

export const MANAGED_SIM_SCENARIO_IDS: readonly ManagedSimScenarioId[] = [
  'showcase-cues',
  'yolo-conflict',
  'intake-fail',
  'combined',
  'none',
];

export type ManagedSimCuePresetId =
  | 'salute'
  | 'turret-left'
  | 'turret-right'
  | 'shooter-aim'
  | 'intake-deploy'
  | 'arm-wave'
  | 'hold-safe';

export const MANAGED_SIM_CUE_PRESETS: readonly ManagedSimCuePresetId[] = [
  'salute',
  'turret-left',
  'turret-right',
  'shooter-aim',
  'intake-deploy',
  'arm-wave',
  'hold-safe',
];

export const FORBIDDEN_ISOLATED_PORTS: ReadonlySet<number> = new Set([
  1110, 1150, 5173, 5810, 5899, 5900,
]);

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const MAX_AUDIT_ENTRIES = 60;

export interface ManagedSimPortConfig {
  host: string;
  controlPort: number;
  ntPortStart: number;
  dsPortStart: number;
  /** 开启隔离模式时强制拒绝占用常规开发/实机端口（5173/5810/5899/5900/1110/1150） */
  isolatedMode: boolean;
}

export interface ManagedSimConfig {
  teams: RobotId[];
  scenario: ManagedSimScenarioId;
  seed: number;
  freeRun: boolean;
  ports: ManagedSimPortConfig;
  /** 本地托管 HTTP 控制服务不可达时，是否自动退化到纯确定性本地模拟回退（默认 true） */
  allowFallback: boolean;
}

export interface ManagedSimSafetyContext {
  /** 干测试锁（§10.20） */
  dryTestLocked: boolean;
  /** 是否存在真机连接目标在线（防止真机/仿真混淆） */
  realHardwareConnected: boolean;
  /** 当前演出阶段（非 idle/stopped 时禁止启停或切场景） */
  showPhase: 'idle' | 'armed' | 'running' | 'held' | 'stopped';
  /** 外部 multi-DS / 5900 局域网全场急停是否已锁存 */
  globalEstopLatched: boolean;
  /** 是否为 5900 只读监看机位（禁启停与切场景，但允许急停） */
  readonlyMode: boolean;
}

export type ManagedSimActionKind =
  | 'start'
  | 'stop'
  | 'switch_scenario'
  | 'trigger_cue'
  | 'estop'
  | 'clear_estop'
  | 'release_hold';

export type ManagedSimBlockReason =
  | 'readonly_station'
  | 'real_hardware_connected'
  | 'global_estop_latched'
  | 'sim_estop_latched'
  | 'dry_test_locked'
  | 'show_active'
  | 'transition_in_progress'
  | 'not_running'
  | 'already_idle'
  | 'post_estop_hold'
  | 'not_estopped'
  | 'not_in_hold'
  | 'confirmation_required'
  | 'invalid_ports';

export interface ManagedSimGateResult {
  allowed: boolean;
  reason: ManagedSimBlockReason | null;
  detail: string | null;
}

export interface ManagedSimMechSummary {
  turretYawRad: number;
  turretSpeedTarget: number;
  turretSpeedActual: number;
  turretVoltage: number;
  shooterPitchRad: number;
  shooterRpm: number;
  intakeDeployRad: number;
  intakeActive: boolean;
  intakeCurrentA: number;
  armAngleRad: number;
  activeCueId: string | null;
  estopFrozen: boolean;
}

export interface ManagedSimRobotSnapshot {
  team: RobotId;
  host: string;
  ntPort: number;
  wsUrl: string;
  dsPort: number | null;
  connected: boolean;
  estopped: boolean;
  postEstopHold: boolean;
  showState: 'idle' | 'armed' | 'running' | 'held' | 'stopped';
  pose: { tShowUs: number; xM: number; yM: number; headingRad: number };
  mech: ManagedSimMechSummary;
  componentPoses: MechComponentPose[];
}

export interface ManagedSimActiveCue {
  id: string;
  preset: ManagedSimCuePresetId;
  label: string;
  startedAtMs: number;
  affectedTeams: RobotId[];
}

export interface ManagedSimAuditEntry {
  atMs: number;
  event:
    | 'start_requested'
    | 'started_http'
    | 'started_fallback'
    | 'start_failed'
    | 'stopped'
    | 'scenario_changed'
    | 'cue_triggered'
    | 'estop_latched'
    | 'estop_cleared'
    | 'hold_released'
    | 'action_blocked';
  detail: string;
}

export interface ManagedSimSnapshot {
  state: ManagedSimLifecycleState;
  backendMode: ManagedSimBackendMode | null;
  fallbackReason: string | null;
  config: ManagedSimConfig;
  estopLatched: boolean;
  estopReason: string | null;
  postEstopHold: boolean;
  activeCue: ManagedSimActiveCue | null;
  startedAtMs: number | null;
  lastUpdatedAtMs: number;
  lastError: string | null;
  robots: ManagedSimRobotSnapshot[];
  auditLog: ManagedSimAuditEntry[];
}

/** 远端/本地托管后端返回的状态载荷（与 sim/fake-robot/src/managedFleet.ts 对齐） */
export interface RemoteManagedFleetStatus {
  state: ManagedSimLifecycleState;
  estopLatched: boolean;
  estopReason: string | null;
  postEstopHold: boolean;
  scenario: ManagedSimScenarioId;
  seed: number;
  freeRun: boolean;
  host: string;
  startedAtMs: number | null;
  lastError: string | null;
  robots: Array<{
    team: RobotId;
    host: string;
    ntPort: number;
    wsUrl: string;
    dsPort: number | null;
    estopped: boolean;
    postEstopHold: boolean;
    showState: 'idle' | 'armed' | 'running' | 'held' | 'stopped';
    pose: { tShowUs: number; xM: number; yM: number; headingRad: number };
    mech: ManagedSimMechSummary & { componentPoses: MechComponentPose[] };
  }>;
}

export interface ManagedSimTransport {
  probeHealth(ports: ManagedSimPortConfig): Promise<{ ok: boolean; error?: string }>;
  startFleet(config: ManagedSimConfig): Promise<{ ok: boolean; status?: RemoteManagedFleetStatus; error?: string; networkError?: boolean }>;
  stopFleet(ports: ManagedSimPortConfig): Promise<{ ok: boolean; status?: RemoteManagedFleetStatus; error?: string }>;
  getStatus(ports: ManagedSimPortConfig): Promise<{ ok: boolean; status?: RemoteManagedFleetStatus; error?: string; networkError?: boolean }>;
  triggerEstop(ports: ManagedSimPortConfig, reason: string): Promise<{ ok: boolean; status?: RemoteManagedFleetStatus; error?: string }>;
  clearEstop(ports: ManagedSimPortConfig, confirmed: boolean): Promise<{ ok: boolean; status?: RemoteManagedFleetStatus; error?: string }>;
  releaseHold(ports: ManagedSimPortConfig, confirmed: boolean): Promise<{ ok: boolean; status?: RemoteManagedFleetStatus; error?: string }>;
  triggerCuePreview(
    ports: ManagedSimPortConfig,
    req: { preset: ManagedSimCuePresetId; teams?: RobotId[] },
  ): Promise<{ ok: boolean; cueId?: string; affectedTeams?: RobotId[]; status?: RemoteManagedFleetStatus; error?: string }>;
}

export const DEFAULT_MANAGED_SIM_PORTS: ManagedSimPortConfig = {
  host: '127.0.0.1',
  controlPort: 15890,
  ntPortStart: 15801,
  dsPortStart: 15101,
  isolatedMode: true,
};

export function createDefaultManagedSimConfig(overrides?: {
  teams?: RobotId[];
  scenario?: ManagedSimScenarioId;
  seed?: number;
  freeRun?: boolean;
  allowFallback?: boolean;
  ports?: Partial<ManagedSimPortConfig>;
}): ManagedSimConfig {
  const defaultTeams = simTopology.teams().slice(0, 6);
  const rawTeams = overrides?.teams && overrides.teams.length > 0 ? overrides.teams : defaultTeams;
  const teams = [...new Set(rawTeams.filter((t) => Number.isInteger(t) && t >= 1 && t <= 99999))]
    .sort((a, b) => a - b)
    .slice(0, 9);
  return {
    teams: teams.length > 0 ? teams : [9001],
    scenario: overrides?.scenario ?? 'showcase-cues',
    seed: Number.isInteger(overrides?.seed) ? (overrides!.seed as number) : 42,
    freeRun: overrides?.freeRun === true,
    allowFallback: overrides?.allowFallback !== false,
    ports: {
      ...DEFAULT_MANAGED_SIM_PORTS,
      ...(overrides?.ports ?? {}),
    },
  };
}

export const DEFAULT_SAFETY_CONTEXT: ManagedSimSafetyContext = {
  dryTestLocked: false,
  realHardwareConnected: false,
  showPhase: 'idle',
  globalEstopLatched: false,
  readonlyMode: false,
};

function isValidPort(p: number): boolean {
  return Number.isInteger(p) && p >= 1024 && p <= 65535;
}

/** 校验隔离端口配置（零端口冲突、仅 loopback、隔离模式下禁止占用常规活跃端口） */
export function validateManagedSimPorts(
  ports: ManagedSimPortConfig,
  robotCount: number,
  freeRun: boolean,
): { ok: boolean; error: string | null } {
  const host = (ports.host ?? '').trim();
  if (!LOOPBACK_HOSTS.has(host)) {
    return { ok: false, error: `仅允许绑定本地回环地址，收到 "${host}"` };
  }
  if (!Number.isInteger(robotCount) || robotCount < 1 || robotCount > 9) {
    return { ok: false, error: `机队数量必须在 1~9 之间，收到 ${robotCount}` };
  }
  if (!isValidPort(ports.controlPort)) {
    return { ok: false, error: `控制端口非法：${ports.controlPort}` };
  }
  if (!isValidPort(ports.ntPortStart)) {
    return { ok: false, error: `NT4 起始端口非法：${ports.ntPortStart}` };
  }
  if (!freeRun && !isValidPort(ports.dsPortStart)) {
    return { ok: false, error: `DS 起始端口非法：${ports.dsPortStart}` };
  }

  const tcpUsed = new Set<number>([ports.controlPort]);
  const udpUsed = new Set<number>();

  if (ports.isolatedMode && FORBIDDEN_ISOLATED_PORTS.has(ports.controlPort)) {
    return { ok: false, error: `隔离模式禁止将控制口设为保留端口 ${ports.controlPort}` };
  }

  for (let i = 0; i < robotCount; i++) {
    const ntPort = ports.ntPortStart + i;
    if (!isValidPort(ntPort)) {
      return { ok: false, error: `NT4 端口越界：${ntPort}` };
    }
    if (ports.isolatedMode && FORBIDDEN_ISOLATED_PORTS.has(ntPort)) {
      return { ok: false, error: `隔离模式禁止占用保留端口 ${ntPort}` };
    }
    if (tcpUsed.has(ntPort)) {
      return { ok: false, error: `NT4 端口 ${ntPort} 与控制口或其他机器人冲突` };
    }
    tcpUsed.add(ntPort);

    if (!freeRun) {
      const dsPort = ports.dsPortStart + i;
      if (!isValidPort(dsPort)) {
        return { ok: false, error: `DS 端口越界：${dsPort}` };
      }
      if (ports.isolatedMode && FORBIDDEN_ISOLATED_PORTS.has(dsPort)) {
        return { ok: false, error: `隔离模式禁止占用保留端口 ${dsPort}` };
      }
      if (udpUsed.has(dsPort)) {
        return { ok: false, error: `DS UDP 端口冲突：${dsPort}` };
      }
      udpUsed.add(dsPort);
    }
  }
  return { ok: true, error: null };
}

/** 统一安全门评估（与干测试锁、真机防护、演出阶段、5900 只读端与急停锁存协同） */
export function evaluateManagedSimGate(
  snapshot: Pick<ManagedSimSnapshot, 'state' | 'estopLatched' | 'postEstopHold' | 'config'>,
  safety: ManagedSimSafetyContext,
  action: ManagedSimActionKind,
  opts?: { confirmed?: boolean },
): ManagedSimGateResult {
  // 安全方向永远优先：急停在任何模式下绝不被阻断
  if (action === 'estop') {
    return { allowed: true, reason: null, detail: null };
  }

  if (safety.readonlyMode) {
    return {
      allowed: false,
      reason: 'readonly_station',
      detail: '只读监看机位禁止操作托管仿真（仅允许触发全场急停）',
    };
  }

  if (action === 'stop') {
    if (snapshot.state === 'idle') {
      return { allowed: false, reason: 'already_idle', detail: '托管仿真未运行' };
    }
    if (snapshot.state === 'stopping') {
      return { allowed: false, reason: 'transition_in_progress', detail: '正在停止托管仿真' };
    }
    return { allowed: true, reason: null, detail: null };
  }

  if (action === 'clear_estop') {
    if (!snapshot.estopLatched) {
      return { allowed: false, reason: 'not_estopped', detail: '当前未处于仿真急停锁存' };
    }
    if (safety.globalEstopLatched) {
      return {
        allowed: false,
        reason: 'global_estop_latched',
        detail: '全局 5900/multi-DS 急停尚未解除，禁止先解除仿真急停',
      };
    }
    if (opts?.confirmed !== true) {
      return {
        allowed: false,
        reason: 'confirmation_required',
        detail: '解除急停必须经人工二次确认（confirmed: true）',
      };
    }
    return { allowed: true, reason: null, detail: null };
  }

  if (action === 'release_hold') {
    if (snapshot.estopLatched || safety.globalEstopLatched) {
      return {
        allowed: false,
        reason: safety.globalEstopLatched ? 'global_estop_latched' : 'sim_estop_latched',
        detail: '急停锁存期间禁止解除保持锁',
      };
    }
    if (!snapshot.postEstopHold) {
      return { allowed: false, reason: 'not_in_hold', detail: '当前未处于急停后保持态' };
    }
    if (opts?.confirmed !== true) {
      return {
        allowed: false,
        reason: 'confirmation_required',
        detail: '解除急停后保持态需要显式人工确认',
      };
    }
    return { allowed: true, reason: null, detail: null };
  }

  if (safety.globalEstopLatched) {
    return {
      allowed: false,
      reason: 'global_estop_latched',
      detail: '全场急停锁存中，禁止启动、切换场景或触发机构动画',
    };
  }
  if (snapshot.estopLatched) {
    return {
      allowed: false,
      reason: 'sim_estop_latched',
      detail: '托管仿真急停已锁存，须先人工确认解除急停',
    };
  }
  if (safety.dryTestLocked) {
    return {
      allowed: false,
      reason: 'dry_test_locked',
      detail: '干测试锁已开启：禁止启动运动仿真或触发机构动作',
    };
  }

  if (action === 'start') {
    if (safety.realHardwareConnected) {
      return {
        allowed: false,
        reason: 'real_hardware_connected',
        detail: '已连入真机目标，禁止同时拉起托管模拟机队防误操作',
      };
    }
    if (safety.showPhase !== 'idle' && safety.showPhase !== 'stopped') {
      return {
        allowed: false,
        reason: 'show_active',
        detail: '演出处于装填/运行/保持态，禁止启停托管仿真',
      };
    }
    if (snapshot.state === 'starting' || snapshot.state === 'stopping') {
      return {
        allowed: false,
        reason: 'transition_in_progress',
        detail: `托管仿真正在 ${snapshot.state}，请稍候`,
      };
    }
    const portCheck = validateManagedSimPorts(
      snapshot.config.ports,
      snapshot.config.teams.length,
      snapshot.config.freeRun,
    );
    if (!portCheck.ok) {
      return {
        allowed: false,
        reason: 'invalid_ports',
        detail: portCheck.error,
      };
    }
    return { allowed: true, reason: null, detail: null };
  }

  if (action === 'switch_scenario') {
    if (safety.showPhase !== 'idle' && safety.showPhase !== 'stopped') {
      return {
        allowed: false,
        reason: 'show_active',
        detail: '演出进行中禁止切换模拟场景',
      };
    }
    if (snapshot.state === 'running' && snapshot.postEstopHold) {
      return {
        allowed: false,
        reason: 'post_estop_hold',
        detail: '急停清除后处于安全保持锁，请先确认解除保持再切换运行场景',
      };
    }
    if (snapshot.state === 'starting' || snapshot.state === 'stopping') {
      return {
        allowed: false,
        reason: 'transition_in_progress',
        detail: '状态切换中，请稍候',
      };
    }
    return { allowed: true, reason: null, detail: null };
  }

  // trigger_cue
  if (snapshot.state !== 'running') {
    return { allowed: false, reason: 'not_running', detail: '请先启动托管模拟机队再预览机构卡点' };
  }
  if (snapshot.postEstopHold) {
    return {
      allowed: false,
      reason: 'post_estop_hold',
      detail: '急停清除后处于安全保持锁，请先人工确认解除保持再触发机构动画',
    };
  }
  return { allowed: true, reason: null, detail: null };
}

/* ============================================================
 * 确定性本地回退机构动画引擎（无本地托管 HTTP 进程时保证零阻塞可演练）
 * ============================================================ */

interface FallbackCueTargets {
  label: string;
  turretYawRad: number;
  shooterPitchRad: number;
  shooterRpm: number;
  intakeDeployRad: number;
  intakeActive: boolean;
  armAngleRad: number;
  transitionMs: number;
}

export const CUE_PRESET_TARGETS: Readonly<Record<ManagedSimCuePresetId, FallbackCueTargets>> = {
  salute: {
    label: '开场致敬',
    turretYawRad: 0,
    shooterPitchRad: 0.58,
    shooterRpm: 1800,
    intakeDeployRad: 0,
    intakeActive: false,
    armAngleRad: 1.05,
    transitionMs: 650,
  },
  'turret-left': {
    label: '炮塔左扫 +45°',
    turretYawRad: Math.PI / 4,
    shooterPitchRad: 0.32,
    shooterRpm: 1400,
    intakeDeployRad: 0,
    intakeActive: false,
    armAngleRad: 0.35,
    transitionMs: 550,
  },
  'turret-right': {
    label: '炮塔右扫 -45°',
    turretYawRad: -Math.PI / 4,
    shooterPitchRad: 0.32,
    shooterRpm: 1400,
    intakeDeployRad: 0,
    intakeActive: false,
    armAngleRad: 0.35,
    transitionMs: 550,
  },
  'shooter-aim': {
    label: '发射仰角锁靶',
    turretYawRad: 0,
    shooterPitchRad: 0.66,
    shooterRpm: 3600,
    intakeDeployRad: 0,
    intakeActive: false,
    armAngleRad: 0.2,
    transitionMs: 500,
  },
  'intake-deploy': {
    label: '吸球展开',
    turretYawRad: 0,
    shooterPitchRad: 0.14,
    shooterRpm: 0,
    intakeDeployRad: 0.78,
    intakeActive: true,
    armAngleRad: 0.12,
    transitionMs: 450,
  },
  'arm-wave': {
    label: '机械臂挥手',
    turretYawRad: 0.22,
    shooterPitchRad: 0.24,
    shooterRpm: 1000,
    intakeDeployRad: 0,
    intakeActive: false,
    armAngleRad: 1.13,
    transitionMs: 600,
  },
  'hold-safe': {
    label: '机构安全归零',
    turretYawRad: 0,
    shooterPitchRad: 0,
    shooterRpm: 0,
    intakeDeployRad: 0,
    intakeActive: false,
    armAngleRad: 0,
    transitionMs: 500,
  },
};

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function smoothstep(u: number): number {
  const x = clamp(u, 0, 1);
  return x * x * (3 - 2 * x);
}

function smoothstepDeriv(u: number): number {
  if (u <= 0 || u >= 1) return 0;
  return 6 * u * (1 - u);
}

/** 构造与 sim/fake-robot 完全同构的 5 节点 AS/WPILib componentPoses（精确单位四元数） */
export function buildFallbackComponentPoses(state: {
  turretYawRad: number;
  shooterPitchRad: number;
  intakeDeployRad: number;
  armAngleRad: number;
}): MechComponentPose[] {
  const yaw = clamp(state.turretYawRad, -Math.PI, Math.PI);
  const pitch = clamp(state.shooterPitchRad, -0.2, 1.35);
  const intake = clamp(state.intakeDeployRad, 0, 1.1);
  const arm = clamp(state.armAngleRad, -0.3, 1.55);

  const sz = Math.sin(yaw * 0.5);
  const cz = Math.cos(yaw * 0.5);
  const sp = Math.sin((-pitch) * 0.5);
  const cp = Math.cos((-pitch) * 0.5);
  const si = Math.sin(intake * 0.5);
  const ci = Math.cos(intake * 0.5);
  const sa = Math.sin((-arm) * 0.5);
  const ca = Math.cos((-arm) * 0.5);
  const deployFrac = intake / 0.85;

  return [
    { name: 'base', xM: 0, yM: 0, zM: 0, qx: 0, qy: 0, qz: 0, qw: 1 },
    { name: 'turret', xM: 0.15, yM: 0, zM: 0.35, qx: 0, qy: 0, qz: sz, qw: cz },
    {
      name: 'shooter',
      xM: Number((0.15 + 0.12 * Math.cos(yaw)).toFixed(5)),
      yM: Number((0.12 * Math.sin(yaw)).toFixed(5)),
      zM: 0.48,
      qx: -sz * sp,
      qy: cz * sp,
      qz: sz * cp,
      qw: cz * cp,
    },
    {
      name: 'intake',
      xM: Number((0.38 + 0.08 * deployFrac).toFixed(5)),
      yM: 0,
      zM: Number((0.16 - 0.04 * deployFrac).toFixed(5)),
      qx: 0,
      qy: si,
      qz: 0,
      qw: ci,
    },
    { name: 'arm', xM: -0.12, yM: 0, zM: 0.3, qx: 0, qy: sa, qz: 0, qw: ca },
  ];
}

interface FallbackRobotInternal {
  team: RobotId;
  ntPort: number;
  dsPort: number | null;
  baseX: number;
  baseY: number;
  curMech: {
    turretYawRad: number;
    shooterPitchRad: number;
    shooterRpm: number;
    intakeDeployRad: number;
    intakeActive: boolean;
    armAngleRad: number;
  };
  cueFrom: {
    turretYawRad: number;
    shooterPitchRad: number;
    shooterRpm: number;
    intakeDeployRad: number;
    intakeActive: boolean;
    armAngleRad: number;
  } | null;
  cueTo: FallbackCueTargets | null;
  cueId: string | null;
  cueStartedAtMs: number;
}

/** 创建默认 HTTP 本地托管传输适配器（严格仅访问配置好的 loopback 端口） */
export function createHttpManagedSimTransport(timeoutMs = 2000): ManagedSimTransport {
  async function requestJson(
    ports: ManagedSimPortConfig,
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
  ): Promise<{ ok: boolean; status: number; data: Record<string, unknown> | null; error?: string; networkError?: boolean }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const url = `http://${ports.host}:${ports.controlPort}${path}`;
    try {
      const res = await fetch(url, {
        method,
        headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
      let data: Record<string, unknown> | null = null;
      try {
        data = (await res.json()) as Record<string, unknown>;
      } catch {
        data = null;
      }
      return {
        ok: res.ok && data?.ok !== false,
        status: res.status,
        data,
        error: typeof data?.error === 'string' ? data.error : typeof data?.reason === 'string' ? data.reason : undefined,
      };
    } catch (err) {
      return {
        ok: false,
        status: 0,
        data: null,
        error: err instanceof Error ? err.message : String(err),
        networkError: true,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async probeHealth(ports) {
      const r = await requestJson(ports, 'GET', '/health');
      return { ok: r.ok, ...(r.error ? { error: r.error } : {}) };
    },
    async startFleet(config) {
      const r = await requestJson(config.ports, 'POST', '/start', {
        teams: config.teams,
        ntPortStart: config.ports.ntPortStart,
        ...(config.freeRun ? {} : { dsPortStart: config.ports.dsPortStart }),
        forbidDefaultLivePorts: config.ports.isolatedMode,
        freeRun: config.freeRun,
        scenario: config.scenario,
        seed: config.seed,
      });
      return {
        ok: r.ok,
        status: r.data?.status as RemoteManagedFleetStatus | undefined,
        error: r.error,
        networkError: r.networkError,
      };
    },
    async stopFleet(ports) {
      const r = await requestJson(ports, 'POST', '/stop');
      return { ok: r.ok, status: r.data?.status as RemoteManagedFleetStatus | undefined, error: r.error };
    },
    async getStatus(ports) {
      const r = await requestJson(ports, 'GET', '/status');
      return {
        ok: r.ok,
        status: r.data?.status as RemoteManagedFleetStatus | undefined,
        error: r.error,
        networkError: r.networkError,
      };
    },
    async triggerEstop(ports, reason) {
      const r = await requestJson(ports, 'POST', '/estop', { reason });
      return { ok: r.ok, status: r.data?.status as RemoteManagedFleetStatus | undefined, error: r.error };
    },
    async clearEstop(ports, confirmed) {
      const r = await requestJson(ports, 'POST', '/clear-estop', { confirmed });
      return { ok: r.ok, status: r.data?.status as RemoteManagedFleetStatus | undefined, error: r.error };
    },
    async releaseHold(ports, confirmed) {
      const r = await requestJson(ports, 'POST', '/release-hold', { confirmed });
      return { ok: r.ok, status: r.data?.status as RemoteManagedFleetStatus | undefined, error: r.error };
    },
    async triggerCuePreview(ports, req) {
      const r = await requestJson(ports, 'POST', '/cue-preview', req);
      return {
        ok: r.ok,
        cueId: typeof r.data?.cueId === 'string' ? r.data.cueId : undefined,
        affectedTeams: Array.isArray(r.data?.affectedTeams) ? (r.data.affectedTeams as RobotId[]) : undefined,
        status: r.data?.status as RemoteManagedFleetStatus | undefined,
        error: r.error,
      };
    },
  };
}

function mapRemoteRobots(remote: RemoteManagedFleetStatus): ManagedSimRobotSnapshot[] {
  return remote.robots.map((r) => ({
    team: r.team,
    host: r.host,
    ntPort: r.ntPort,
    wsUrl: r.wsUrl,
    dsPort: r.dsPort,
    connected: true,
    estopped: r.estopped,
    postEstopHold: r.postEstopHold,
    showState: r.showState,
    pose: { ...r.pose },
    mech: {
      turretYawRad: r.mech.turretYawRad,
      turretSpeedTarget: r.mech.turretSpeedTarget,
      turretSpeedActual: r.mech.turretSpeedActual,
      turretVoltage: r.mech.turretVoltage,
      shooterPitchRad: r.mech.shooterPitchRad,
      shooterRpm: r.mech.shooterRpm,
      intakeDeployRad: r.mech.intakeDeployRad,
      intakeActive: r.mech.intakeActive,
      intakeCurrentA: r.mech.intakeCurrentA,
      armAngleRad: r.mech.armAngleRad,
      activeCueId: r.mech.activeCueId,
      estopFrozen: r.mech.estopFrozen,
    },
    componentPoses: r.mech.componentPoses.map((p) => ({ ...p })),
  }));
}

export interface ManagedSimControllerOptions {
  initialConfig?: ManagedSimConfig;
  transport?: ManagedSimTransport;
  nowMs?: () => number;
}

/**
 * 托管模拟演出控制器（纯 TS 状态机 + HTTP 托管客户端 + 确定性本地回退引擎）。
 */
export class ManagedSimController {
  private readonly transport: ManagedSimTransport;
  private readonly nowFn: () => number;
  private readonly listeners = new Set<(snap: ManagedSimSnapshot) => void>();
  private fallbackRobots = new Map<RobotId, FallbackRobotInternal>();
  private snapshot: ManagedSimSnapshot;

  constructor(opts: ManagedSimControllerOptions = {}) {
    this.transport = opts.transport ?? createHttpManagedSimTransport();
    this.nowFn = opts.nowMs ?? (() => Date.now());
    const config = opts.initialConfig ?? createDefaultManagedSimConfig();
    this.snapshot = {
      state: 'idle',
      backendMode: null,
      fallbackReason: null,
      config,
      estopLatched: false,
      estopReason: null,
      postEstopHold: false,
      activeCue: null,
      startedAtMs: null,
      lastUpdatedAtMs: this.nowFn(),
      lastError: null,
      robots: [],
      auditLog: [],
    };
  }

  getSnapshot(): ManagedSimSnapshot {
    return {
      ...this.snapshot,
      config: {
        ...this.snapshot.config,
        teams: [...this.snapshot.config.teams],
        ports: { ...this.snapshot.config.ports },
      },
      activeCue: this.snapshot.activeCue
        ? { ...this.snapshot.activeCue, affectedTeams: [...this.snapshot.activeCue.affectedTeams] }
        : null,
      robots: this.snapshot.robots.map((r) => ({
        ...r,
        pose: { ...r.pose },
        mech: { ...r.mech },
        componentPoses: r.componentPoses.map((c) => ({ ...c })),
      })),
      auditLog: this.snapshot.auditLog.map((a) => ({ ...a })),
    };
  }

  subscribe(listener: (snap: ManagedSimSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** 更新未运行时的配置（机队数量/场景/种子/端口隔离） */
  updateConfig(patch: {
    teams?: RobotId[];
    scenario?: ManagedSimScenarioId;
    seed?: number;
    freeRun?: boolean;
    allowFallback?: boolean;
    ports?: Partial<ManagedSimPortConfig>;
  }): { ok: boolean; error?: string } {
    if (this.snapshot.state === 'starting' || this.snapshot.state === 'stopping') {
      return { ok: false, error: 'transition_in_progress' };
    }
    if (this.snapshot.state !== 'idle' && (patch.teams !== undefined || patch.ports !== undefined || patch.freeRun !== undefined)) {
      return { ok: false, error: 'cannot_mutate_topology_while_active' };
    }
    const nextConfig: ManagedSimConfig = {
      teams:
        patch.teams !== undefined
          ? [...new Set(patch.teams.filter((t) => Number.isInteger(t) && t >= 1 && t <= 99999))]
              .sort((a, b) => a - b)
              .slice(0, 9)
          : [...this.snapshot.config.teams],
      scenario: patch.scenario ?? this.snapshot.config.scenario,
      seed: patch.seed !== undefined && Number.isInteger(patch.seed) ? patch.seed : this.snapshot.config.seed,
      freeRun: patch.freeRun !== undefined ? patch.freeRun : this.snapshot.config.freeRun,
      allowFallback: patch.allowFallback !== undefined ? patch.allowFallback : this.snapshot.config.allowFallback,
      ports: {
        ...this.snapshot.config.ports,
        ...(patch.ports ?? {}),
      },
    };
    if (nextConfig.teams.length === 0) {
      return { ok: false, error: 'empty_teams' };
    }
    const portCheck = validateManagedSimPorts(nextConfig.ports, nextConfig.teams.length, nextConfig.freeRun);
    if (!portCheck.ok) {
      return { ok: false, error: portCheck.error ?? 'invalid_ports' };
    }
    this.snapshot = {
      ...this.snapshot,
      config: nextConfig,
      lastUpdatedAtMs: this.nowFn(),
    };
    this.emit();
    return { ok: true };
  }

  /** 一键启动托管模拟（安全门检查 → 尝试本地 HTTP 控制服务 → 不可达时按策略回退到确定性本地模拟） */
  async start(safety: ManagedSimSafetyContext): Promise<{ ok: boolean; gate?: ManagedSimGateResult; error?: string }> {
    const gate = evaluateManagedSimGate(this.snapshot, safety, 'start');
    if (!gate.allowed) {
      this.appendAudit('action_blocked', `start 被拦截：${gate.reason}`);
      this.emit();
      return { ok: false, gate, error: gate.detail ?? gate.reason ?? 'blocked' };
    }
    if (this.snapshot.state === 'running') {
      return { ok: true };
    }

    const now = this.nowFn();
    this.snapshot = {
      ...this.snapshot,
      state: 'starting',
      lastError: null,
      fallbackReason: null,
      lastUpdatedAtMs: now,
    };
    this.appendAudit('start_requested', `启动 ${this.snapshot.config.teams.length} 机 · ${this.snapshot.config.scenario}`);
    this.emit();

    const startRes = await this.transport.startFleet(this.snapshot.config);
    // 防止启动异步窗口期间被外部 stop 或急停中断（fail-closed：严禁在急停锁存态进入 running 或回退 running）
    if (this.snapshot.state !== 'starting' || this.snapshot.estopLatched) {
      const estopDuringStart = this.snapshot.estopLatched;
      if (startRes.ok) {
        if (estopDuringStart) {
          await this.transport
            .triggerEstop(this.snapshot.config.ports, this.snapshot.estopReason ?? 'start_race_estop')
            .catch(() => {});
        }
        await this.transport.stopFleet(this.snapshot.config.ports).catch(() => {});
      }
      if (this.snapshot.state === 'starting') {
        this.fallbackRobots.clear();
        this.snapshot = {
          ...this.snapshot,
          state: 'idle',
          backendMode: null,
          fallbackReason: null,
          activeCue: null,
          startedAtMs: null,
          robots: [],
          lastUpdatedAtMs: this.nowFn(),
        };
        this.appendAudit(
          'action_blocked',
          estopDuringStart ? '启动窗口期间触发急停，已 fail-closed 中止并停机' : '启动已被中止',
        );
        this.emit();
      }
      return { ok: false, error: estopDuringStart ? 'estop_latched_during_start' : 'start_aborted' };
    }

    if (startRes.ok && startRes.status) {
      this.fallbackRobots.clear();
      const robots = mapRemoteRobots(startRes.status);
      this.snapshot = {
        ...this.snapshot,
        state: 'running',
        backendMode: 'managed_http',
        fallbackReason: null,
        estopLatched: startRes.status.estopLatched || this.snapshot.estopLatched,
        postEstopHold: startRes.status.postEstopHold || this.snapshot.postEstopHold,
        startedAtMs: startRes.status.startedAtMs ?? this.nowFn(),
        lastUpdatedAtMs: this.nowFn(),
        lastError: null,
        robots,
      };
      this.appendAudit('started_http', `本地托管服务就绪（NT4 :${this.snapshot.config.ports.ntPortStart} 起）`);
      this.emit();
      return { ok: true };
    }

    // 后端网络不可达且允许确定性本地回退 → 零随机回退
    if (startRes.networkError && this.snapshot.config.allowFallback) {
      this.initFallbackFleet(this.nowFn());
      const fallbackRobots = this.evaluateFallbackRobots(this.nowFn());
      this.snapshot = {
        ...this.snapshot,
        state: 'running',
        backendMode: 'deterministic_fallback',
        fallbackReason: 'local_backend_unreachable',
        startedAtMs: this.nowFn(),
        lastUpdatedAtMs: this.nowFn(),
        lastError: null,
        robots: fallbackRobots,
      };
      this.appendAudit('started_fallback', '本地托管控制端口未运行，已切入确定性机构仿真回退模式');
      this.emit();
      return { ok: true };
    }

    const errMsg = startRes.error ?? '托管模拟启动失败';
    this.snapshot = {
      ...this.snapshot,
      state: 'error',
      backendMode: null,
      lastError: errMsg,
      lastUpdatedAtMs: this.nowFn(),
    };
    this.appendAudit('start_failed', errMsg);
    this.emit();
    return { ok: false, error: errMsg };
  }

  /** 安全停止托管模拟并释放资源 */
  async stop(safety: ManagedSimSafetyContext): Promise<{ ok: boolean; gate?: ManagedSimGateResult }> {
    const gate = evaluateManagedSimGate(this.snapshot, safety, 'stop');
    if (!gate.allowed) {
      return { ok: false, gate };
    }
    const prevMode = this.snapshot.backendMode;
    this.snapshot = {
      ...this.snapshot,
      state: 'stopping',
      lastUpdatedAtMs: this.nowFn(),
    };
    this.emit();

    if (prevMode === 'managed_http') {
      await this.transport.stopFleet(this.snapshot.config.ports).catch(() => {});
    }
    this.fallbackRobots.clear();
    this.snapshot = {
      ...this.snapshot,
      state: 'idle',
      backendMode: null,
      fallbackReason: null,
      activeCue: null,
      startedAtMs: null,
      robots: [],
      lastUpdatedAtMs: this.nowFn(),
    };
    this.appendAudit('stopped', '已安全停止模拟机队并释放会话状态');
    this.emit();
    return { ok: true };
  }

  /**
   * 急停 fail-closed（任何状态下立即生效，双击绝不复位）：
   * 立即在本地锁存并冻结全部机构输出，同时向托管 HTTP 服务同步下发急停。
   */
  async estop(reason = 'operator_estop'): Promise<ManagedSimSnapshot> {
    const cleanReason = reason.trim().length > 0 ? reason.trim() : 'operator_estop';
    const frozenRobots = this.snapshot.robots.map((r) => ({
      ...r,
      estopped: true,
      postEstopHold: true,
      showState: (r.showState === 'running' ? 'held' : r.showState) as ManagedSimRobotSnapshot['showState'],
      mech: {
        ...r.mech,
        turretSpeedTarget: 0,
        turretSpeedActual: 0,
        turretVoltage: 0,
        shooterRpm: 0,
        intakeActive: false,
        intakeCurrentA: 0,
        activeCueId: null,
        estopFrozen: true,
      },
    }));

    this.snapshot = {
      ...this.snapshot,
      estopLatched: true,
      estopReason: cleanReason,
      postEstopHold: true,
      activeCue: null,
      robots: frozenRobots,
      lastUpdatedAtMs: this.nowFn(),
    };
    this.appendAudit('estop_latched', `急停锁存：${cleanReason}`);
    this.emit();

    if (this.snapshot.backendMode === 'managed_http') {
      const res = await this.transport.triggerEstop(this.snapshot.config.ports, cleanReason).catch(() => null);
      if (res?.ok && res.status) {
        this.snapshot = {
          ...this.snapshot,
          estopLatched: true,
          postEstopHold: true,
          robots: mapRemoteRobots(res.status),
          lastUpdatedAtMs: this.nowFn(),
        };
        this.emit();
      }
    }
    return this.getSnapshot();
  }

  /** 人工二次确认复位仿真急停（确认后进入 postEstopHold，绝不自动恢复运行或卡点） */
  async clearEstop(
    safety: ManagedSimSafetyContext,
    confirmed: boolean,
  ): Promise<{ ok: boolean; gate?: ManagedSimGateResult; error?: string }> {
    const gate = evaluateManagedSimGate(this.snapshot, safety, 'clear_estop', { confirmed });
    if (!gate.allowed) {
      this.appendAudit('action_blocked', `clear_estop 被拦截：${gate.reason}`);
      this.emit();
      return { ok: false, gate, error: gate.detail ?? gate.reason ?? 'blocked' };
    }

    let remoteRobots: ManagedSimRobotSnapshot[] | null = null;
    if (this.snapshot.backendMode === 'managed_http') {
      const res = await this.transport.clearEstop(this.snapshot.config.ports, true);
      if (!res.ok) {
        return { ok: false, error: res.error ?? 'remote_clear_estop_failed' };
      }
      if (res.status) remoteRobots = mapRemoteRobots(res.status);
    }

    this.snapshot = {
      ...this.snapshot,
      estopLatched: false,
      estopReason: null,
      postEstopHold: true,
      robots: remoteRobots ?? this.snapshot.robots.map((r) => ({ ...r, estopped: false, postEstopHold: true })),
      lastUpdatedAtMs: this.nowFn(),
    };
    this.appendAudit('estop_cleared', '已确认解除仿真急停（保持 postEstopHold，未自动恢复行驶）');
    this.emit();
    return { ok: true };
  }

  /** 显式解除急停后的安全保持态 */
  async releasePostEstopHold(
    safety: ManagedSimSafetyContext,
    confirmed: boolean,
  ): Promise<{ ok: boolean; gate?: ManagedSimGateResult; error?: string }> {
    const gate = evaluateManagedSimGate(this.snapshot, safety, 'release_hold', { confirmed });
    if (!gate.allowed) {
      return { ok: false, gate, error: gate.detail ?? gate.reason ?? 'blocked' };
    }
    let remoteRobots: ManagedSimRobotSnapshot[] | null = null;
    if (this.snapshot.backendMode === 'managed_http') {
      const res = await this.transport.releaseHold(this.snapshot.config.ports, true);
      if (!res.ok) {
        return { ok: false, error: res.error ?? 'remote_release_hold_failed' };
      }
      if (res.status) remoteRobots = mapRemoteRobots(res.status);
    }
    this.snapshot = {
      ...this.snapshot,
      postEstopHold: false,
      robots: remoteRobots ?? this.snapshot.robots.map((r) => ({ ...r, postEstopHold: false })),
      lastUpdatedAtMs: this.nowFn(),
    };
    this.appendAudit('hold_released', '已确认解除急停后安全保持锁');
    this.emit();
    return { ok: true };
  }

  /** 切换仿真场景（若运行中且安全门放行则安全重配重启） */
  async switchScenario(
    scenario: ManagedSimScenarioId,
    safety: ManagedSimSafetyContext,
    seed?: number,
  ): Promise<{ ok: boolean; gate?: ManagedSimGateResult; error?: string }> {
    const gate = evaluateManagedSimGate(this.snapshot, safety, 'switch_scenario');
    if (!gate.allowed) {
      this.appendAudit('action_blocked', `switch_scenario 被拦截：${gate.reason}`);
      this.emit();
      return { ok: false, gate, error: gate.detail ?? gate.reason ?? 'blocked' };
    }
    const wasRunning = this.snapshot.state === 'running';
    const upd = this.updateConfig({ scenario, ...(seed !== undefined ? { seed } : {}) });
    if (!upd.ok) return { ok: false, error: upd.error };
    this.appendAudit('scenario_changed', `切换场景 → ${scenario}`);
    this.emit();

    if (wasRunning) {
      await this.stop(safety);
      return this.start(safety);
    }
    return { ok: true };
  }

  /** 触发卡点机构预览动画（支持全队或单机） */
  async triggerCuePreview(
    preset: ManagedSimCuePresetId,
    safety: ManagedSimSafetyContext,
    targetRobot: RobotId | 'all' = 'all',
  ): Promise<{ ok: boolean; gate?: ManagedSimGateResult; error?: string }> {
    const gate = evaluateManagedSimGate(this.snapshot, safety, 'trigger_cue');
    if (!gate.allowed) {
      this.appendAudit('action_blocked', `trigger_cue(${preset}) 被拦截：${gate.reason}`);
      this.emit();
      return { ok: false, gate, error: gate.detail ?? gate.reason ?? 'blocked' };
    }

    const teams = targetRobot === 'all' ? this.snapshot.config.teams : [targetRobot];
    const spec = CUE_PRESET_TARGETS[preset];
    const now = this.nowFn();

    if (this.snapshot.backendMode === 'managed_http') {
      const res = await this.transport.triggerCuePreview(this.snapshot.config.ports, { preset, teams });
      if (!res.ok) {
        return { ok: false, error: res.error ?? 'cue_preview_failed' };
      }
      this.snapshot = {
        ...this.snapshot,
        activeCue: {
          id: res.cueId ?? `http-${preset}-${now}`,
          preset,
          label: spec.label,
          startedAtMs: now,
          affectedTeams: res.affectedTeams ?? [...teams],
        },
        robots: res.status ? mapRemoteRobots(res.status) : this.snapshot.robots,
        lastUpdatedAtMs: now,
      };
      this.appendAudit('cue_triggered', `HTTP 触发卡点 ${spec.label} (${teams.join(',')})`);
      this.emit();
      return { ok: true };
    }

    // 确定性本地回退模式触发机构平滑过渡
    const cueId = `fallback-${preset}-${now}`;
    for (const team of teams) {
      const entry = this.fallbackRobots.get(team);
      if (!entry) continue;
      entry.cueFrom = { ...entry.curMech };
      entry.cueTo = spec;
      entry.cueId = cueId;
      entry.cueStartedAtMs = now;
    }
    const updatedRobots = this.evaluateFallbackRobots(now);
    this.snapshot = {
      ...this.snapshot,
      activeCue: {
        id: cueId,
        preset,
        label: spec.label,
        startedAtMs: now,
        affectedTeams: [...teams],
      },
      robots: updatedRobots,
      lastUpdatedAtMs: now,
    };
    this.appendAudit('cue_triggered', `回退触发卡点 ${spec.label} (${teams.join(',')})`);
    this.emit();
    return { ok: true };
  }

  /** 推进一拍状态刷新（HTTP 模式下同步远端状态；回退模式下确定性推进机构动画） */
  async pollOrStep(nowMs = this.nowFn()): Promise<ManagedSimSnapshot> {
    if (this.snapshot.state !== 'running') return this.getSnapshot();
    if (this.snapshot.backendMode === 'managed_http') {
      const res = await this.transport.getStatus(this.snapshot.config.ports);
      if (res.ok && res.status) {
        this.snapshot = {
          ...this.snapshot,
          estopLatched: res.status.estopLatched || this.snapshot.estopLatched,
          postEstopHold: res.status.postEstopHold || this.snapshot.postEstopHold,
          robots: mapRemoteRobots(res.status),
          lastUpdatedAtMs: nowMs,
        };
        this.emit();
      }
      return this.getSnapshot();
    }

    if (this.snapshot.backendMode === 'deterministic_fallback') {
      const robots = this.evaluateFallbackRobots(nowMs);
      this.snapshot = {
        ...this.snapshot,
        robots,
        lastUpdatedAtMs: nowMs,
      };
      this.emit();
    }
    return this.getSnapshot();
  }

  /** 从 error 状态复位回 idle（绝不清除 estopLatched） */
  resetError(): void {
    if (this.snapshot.state !== 'error') return;
    this.snapshot = {
      ...this.snapshot,
      state: 'idle',
      lastError: null,
      lastUpdatedAtMs: this.nowFn(),
    };
    this.emit();
  }

  /** 供消费方将单机遥测喂给 useMech() 的提取辅助 */
  extractMechSamples(): Array<{ robot: RobotId; samples: Array<{ channel: MechChannel; value: number }>; componentPoses: MechComponentPose[] }> {
    return this.snapshot.robots.map((r) => ({
      robot: r.team,
      samples: [
        { channel: 'turretSpeedTarget', value: r.mech.turretSpeedTarget },
        { channel: 'turretSpeedActual', value: r.mech.turretSpeedActual },
        { channel: 'turretVoltage', value: r.mech.turretVoltage },
      ],
      componentPoses: r.componentPoses,
    }));
  }

  private initFallbackFleet(nowMs: number): void {
    this.fallbackRobots.clear();
    const { teams, ports, freeRun } = this.snapshot.config;
    const n = teams.length;
    const spacing = n > 1 ? Math.min(1.1, (8 - 1.2) / (n - 1)) : 1.1;
    for (let i = 0; i < n; i++) {
      const team = teams[i]!;
      this.fallbackRobots.set(team, {
        team,
        ntPort: ports.ntPortStart + i,
        dsPort: freeRun ? null : ports.dsPortStart + i,
        baseX: -4.2,
        baseY: -((n - 1) / 2) * spacing + i * spacing,
        curMech: {
          turretYawRad: 0,
          shooterPitchRad: 0.12,
          shooterRpm: 0,
          intakeDeployRad: 0,
          intakeActive: false,
          armAngleRad: 0.08,
        },
        cueFrom: null,
        cueTo: null,
        cueId: null,
        cueStartedAtMs: nowMs,
      });
    }
  }

  private evaluateFallbackRobots(nowMs: number): ManagedSimRobotSnapshot[] {
    const out: ManagedSimRobotSnapshot[] = [];
    const { host } = this.snapshot.config.ports;
    const estopped = this.snapshot.estopLatched;
    const postHold = this.snapshot.postEstopHold;
    const startedAt = this.snapshot.startedAtMs ?? nowMs;
    const elapsedS = Math.max(0, (nowMs - startedAt) / 1000);

    let idx = 0;
    for (const r of this.fallbackRobots.values()) {
      let turretSpeedTarget = 0;
      let turretSpeedActual = 0;
      let turretVoltage = 0;
      let intakeCurrentA = 0;
      let activeCueId: string | null = null;

      if (estopped) {
        r.cueTo = null;
        r.cueFrom = null;
        r.cueId = null;
        r.curMech.shooterRpm = 0;
        r.curMech.intakeActive = false;
      } else if (r.cueTo && r.cueFrom) {
        activeCueId = r.cueId;
        const u = clamp((nowMs - r.cueStartedAtMs) / r.cueTo.transitionMs, 0, 1);
        const s = smoothstep(u);
        const dsDt = smoothstepDeriv(u) / (r.cueTo.transitionMs / 1000);
        r.curMech = {
          turretYawRad: r.cueFrom.turretYawRad + (r.cueTo.turretYawRad - r.cueFrom.turretYawRad) * s,
          shooterPitchRad: r.cueFrom.shooterPitchRad + (r.cueTo.shooterPitchRad - r.cueFrom.shooterPitchRad) * s,
          shooterRpm: r.cueFrom.shooterRpm + (r.cueTo.shooterRpm - r.cueFrom.shooterRpm) * s,
          intakeDeployRad: r.cueFrom.intakeDeployRad + (r.cueTo.intakeDeployRad - r.cueFrom.intakeDeployRad) * s,
          intakeActive: r.cueTo.intakeActive,
          armAngleRad: r.cueFrom.armAngleRad + (r.cueTo.armAngleRad - r.cueFrom.armAngleRad) * s,
        };
        turretSpeedTarget = (r.cueTo.turretYawRad - r.cueFrom.turretYawRad) * dsDt;
        turretSpeedActual = turretSpeedTarget * 0.96;
        turretVoltage = clamp(3.2 * turretSpeedTarget + (Math.abs(turretSpeedTarget) > 1e-3 ? 0.65 * Math.sign(turretSpeedTarget) : 0), -12, 12);
        intakeCurrentA = r.curMech.intakeActive ? 12.5 : 0;
      } else if (!postHold) {
        const w = 0.5 + 0.07 * idx;
        const omega = 2 * Math.PI * w;
        r.curMech.turretYawRad = 0.45 * Math.sin(omega * elapsedS);
        r.curMech.shooterPitchRad = 0.22 + 0.08 * Math.sin(omega * 0.5 * elapsedS);
        r.curMech.armAngleRad = 0.2 + 0.1 * Math.sin(omega * 0.4 * elapsedS);
        turretSpeedTarget = 0.45 * omega * Math.cos(omega * elapsedS);
        turretSpeedActual = turretSpeedTarget * 0.97;
        turretVoltage = clamp(6.0 + 2.2 * Math.sin(omega * elapsedS + 0.7), -12, 12);
      }

      const componentPoses = buildFallbackComponentPoses(r.curMech);
      out.push({
        team: r.team,
        host,
        ntPort: r.ntPort,
        wsUrl: `ws://${host}:${r.ntPort}`,
        dsPort: r.dsPort,
        connected: true,
        estopped,
        postEstopHold: postHold,
        showState: estopped || postHold ? 'held' : 'idle',
        pose: {
          tShowUs: Math.round(elapsedS * 1_000_000),
          xM: r.baseX,
          yM: r.baseY,
          headingRad: 0,
        },
        mech: {
          turretYawRad: Number(r.curMech.turretYawRad.toFixed(5)),
          turretSpeedTarget: Number(turretSpeedTarget.toFixed(4)),
          turretSpeedActual: Number(turretSpeedActual.toFixed(4)),
          turretVoltage: Number(turretVoltage.toFixed(3)),
          shooterPitchRad: Number(r.curMech.shooterPitchRad.toFixed(5)),
          shooterRpm: Number(r.curMech.shooterRpm.toFixed(1)),
          intakeDeployRad: Number(r.curMech.intakeDeployRad.toFixed(5)),
          intakeActive: r.curMech.intakeActive,
          intakeCurrentA: Number(intakeCurrentA.toFixed(2)),
          armAngleRad: Number(r.curMech.armAngleRad.toFixed(5)),
          activeCueId,
          estopFrozen: estopped,
        },
        componentPoses,
      });
      idx++;
    }
    return out;
  }

  private appendAudit(event: ManagedSimAuditEntry['event'], detail: string): void {
    const nextLog = [...this.snapshot.auditLog, { atMs: this.nowFn(), event, detail }];
    if (nextLog.length > MAX_AUDIT_ENTRIES) {
      nextLog.splice(0, nextLog.length - MAX_AUDIT_ENTRIES);
    }
    this.snapshot = { ...this.snapshot, auditLog: nextLog };
  }

  private emit(): void {
    const snap = this.getSnapshot();
    for (const listener of this.listeners) {
      listener(snap);
    }
  }
}
