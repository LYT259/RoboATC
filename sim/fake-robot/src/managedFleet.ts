/**
 * managedFleet —— §10.12 应用内/脚本可托管本地仿真机队控制器与轻量 HTTP 控制口。
 *
 * 能力边界与安全不变量：
 *  1. 按队号/数量/场景一键拉起隔离端口 NT4 + 可选 DS 端点的仿真机队，启动中途任一端口失败时
 *     原子回滚已启动实例，保证零端口泄漏；
 *  2. 支持状态查询、触发演出卡点机构动画预览、一键安全停止与急停 fail-closed（急停锁存后
 *     二次点击绝不复位、拒绝一切开演/卡点触发、复位须显式 confirmed:true 且复位后保持静止绝不自动复活）；
 *  3. 仅绑定 loopback（127.0.0.1 / localhost），内置进程 SIGINT/SIGTERM 自动清理，退出保证零残留端口；
 *  4. 零额外第三方依赖（仅使用 Node 内置 node:http 与既有 fake-robot 核心）。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { simTopology, type RobotId } from '@roboatc/show-protocol';
import { FakeRobot } from './robot.ts';
import {
  buildScenarioPlan,
  isSimScenarioName,
  type SimScenarioName,
} from './scenarios.ts';
import {
  MECH_CUE_PRESETS,
  buildShowcaseMechCues,
  isMechCuePresetId,
  sanitizeMechCueEvent,
  type MechCueEvent,
  type MechCueKind,
  type MechCuePresetId,
  type MechTelemetrySnapshot,
} from './mechCues.ts';

export type ManagedFleetLifecycleState = 'idle' | 'starting' | 'running' | 'stopping' | 'error';

export type ManagedSimScenarioName = SimScenarioName | 'showcase-cues';

export const MANAGED_SIM_SCENARIOS: readonly ManagedSimScenarioName[] = [
  'none',
  'showcase-cues',
  'yolo-conflict',
  'intake-fail',
  'combined',
];

export function isManagedSimScenarioName(v: unknown): v is ManagedSimScenarioName {
  return typeof v === 'string' && (MANAGED_SIM_SCENARIOS as readonly string[]).includes(v);
}

/** 受保护的常规运行/开发默认端口（隔离模式下绝不占用） */
export const FORBIDDEN_ISOLATED_PORTS: ReadonlySet<number> = new Set([
  1110, 1150, 5173, 5810, 5899, 5900,
]);

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const MAX_JSON_BODY_BYTES = 64 * 1024;

export interface ManagedFleetStartConfig {
  /** 显式参演队号列表（优先级高于 baseTeam + count；1~9 台唯一正整数） */
  teams?: readonly RobotId[];
  /** 起始队号（默认 9001） */
  baseTeam?: RobotId;
  /** 机器人数量（默认 6，范围 1~9） */
  count?: number;
  /** 绑定主机（仅允许 loopback，默认 127.0.0.1） */
  host?: string;
  /** 隔离顺序 NT4 端口起点（第 i 台绑定 ntPortStart + i；省略则回退 simTopology.wsPort） */
  ntPortStart?: number;
  /** 隔离顺序 Robot DS UDP 端口起点（freeRun=false 时第 i 台绑定 dsPortStart + i；省略回退 simTopology） */
  dsPortStart?: number;
  /** 隔离模式下禁止触碰常规开发/实机端口（5173/5810/5899/5900/1110/1150） */
  forbidDefaultLivePorts?: boolean;
  /** 是否绕过 DS 门控直接漫游（默认 false，遵循安全默认） */
  freeRun?: boolean;
  /** 仿真场景（默认 showcase-cues） */
  scenario?: ManagedSimScenarioName;
  /** 确定性场景随机种子（默认 42） */
  seed?: number;
  /** 可选自定义机构卡点序列 */
  mechCues?: readonly MechCueEvent[];
  /** 是否注册 SIGINT/SIGTERM 退出自动释放钩子（默认 true） */
  registerProcessSignals?: boolean;
  /** 控制服务器保留端口（用于冲突预检） */
  reservedControlPort?: number;
}

export interface ManagedFleetRobotStatus {
  team: RobotId;
  host: string;
  ntPort: number;
  wsUrl: string;
  dsPort: number | null;
  estopped: boolean;
  postEstopHold: boolean;
  showState: 'idle' | 'armed' | 'running' | 'held' | 'stopped';
  pose: { tShowUs: number; xM: number; yM: number; headingRad: number };
  mech: MechTelemetrySnapshot;
}

export interface ManagedFleetActiveCue {
  cueId: string;
  kind: MechCueKind;
  label: string;
  triggeredAtMs: number;
  affectedTeams: RobotId[];
}

export interface ManagedFleetStatus {
  state: ManagedFleetLifecycleState;
  estopLatched: boolean;
  estopReason: string | null;
  postEstopHold: boolean;
  scenario: ManagedSimScenarioName;
  seed: number;
  freeRun: boolean;
  host: string;
  startedAtMs: number | null;
  uptimeMs: number;
  lastError: string | null;
  activeCuePreview: ManagedFleetActiveCue | null;
  robots: ManagedFleetRobotStatus[];
}

export interface CuePreviewRequest {
  preset?: MechCuePresetId;
  cue?: MechCueEvent;
  teams?: readonly RobotId[];
}

export interface CuePreviewResult {
  ok: boolean;
  reason?: string;
  cueId?: string;
  affectedTeams?: RobotId[];
  snapshots?: Record<number, MechTelemetrySnapshot>;
}

interface ResolvedFleetPlan {
  teams: RobotId[];
  host: string;
  ntPorts: Map<RobotId, number>;
  dsPorts: Map<RobotId, number>;
  freeRun: boolean;
  scenario: ManagedSimScenarioName;
  seed: number;
  mechCues: MechCueEvent[];
  registerProcessSignals: boolean;
}

interface RunningRobotEntry {
  team: RobotId;
  host: string;
  ntPort: number;
  dsPort: number | null;
  robot: FakeRobot;
}

function isValidPort(p: unknown): p is number {
  return typeof p === 'number' && Number.isInteger(p) && p >= 1024 && p <= 65535;
}

/** 校验并解析托管仿真启动配置（全部端口冲突与合法性检查在打开任何 socket 之前完成） */
export function resolveManagedFleetPlan(config: ManagedFleetStartConfig = {}): ResolvedFleetPlan {
  const host = (config.host ?? '127.0.0.1').trim();
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(`托管仿真仅允许绑定本地回环地址（127.0.0.1 / localhost），收到 "${host}"`);
  }

  let teams: RobotId[];
  if (config.teams !== undefined) {
    if (!Array.isArray(config.teams) || config.teams.length < 1 || config.teams.length > 9) {
      throw new Error('teams 必须为 1~9 台机器人的队号数组');
    }
    const dedup = new Set<number>();
    for (const t of config.teams) {
      if (typeof t !== 'number' || !Number.isInteger(t) || t < 1 || t > 99999) {
        throw new Error(`无效队号：${String(t)}`);
      }
      if (dedup.has(t)) throw new Error(`队号重复：${t}`);
      dedup.add(t);
    }
    teams = [...config.teams];
  } else {
    const count = config.count ?? 6;
    const baseTeam = config.baseTeam ?? simTopology.teamBase;
    if (!Number.isInteger(count) || count < 1 || count > 9) {
      throw new Error('count 必须为 1~9 的整数');
    }
    if (!Number.isInteger(baseTeam) || baseTeam < 1 || baseTeam > 99990) {
      throw new Error('baseTeam 必须为正整数');
    }
    teams = Array.from({ length: count }, (_, i) => baseTeam + i);
  }

  const scenario: ManagedSimScenarioName = config.scenario ?? 'showcase-cues';
  if (!isManagedSimScenarioName(scenario)) {
    throw new Error(`无效场景 "${String(scenario)}"，可选：${MANAGED_SIM_SCENARIOS.join(' | ')}`);
  }

  const seed = config.seed ?? 42;
  if (!Number.isInteger(seed)) {
    throw new Error('seed 必须为整数');
  }

  const freeRun = config.freeRun === true;
  const forbidDefault = config.forbidDefaultLivePorts === true;

  if (config.ntPortStart !== undefined && !isValidPort(config.ntPortStart)) {
    throw new Error(`无效 ntPortStart：${String(config.ntPortStart)}（需 1024~65535）`);
  }
  if (!freeRun && config.dsPortStart !== undefined && !isValidPort(config.dsPortStart)) {
    throw new Error(`无效 dsPortStart：${String(config.dsPortStart)}（需 1024~65535）`);
  }

  const ntPorts = new Map<RobotId, number>();
  const dsPorts = new Map<RobotId, number>();
  const usedTcpPorts = new Set<number>();
  const usedUdpPorts = new Set<number>();

  if (config.reservedControlPort !== undefined && config.reservedControlPort > 0) {
    usedTcpPorts.add(config.reservedControlPort);
  }

  for (let i = 0; i < teams.length; i++) {
    const team = teams[i]!;
    const ntPort = config.ntPortStart !== undefined ? config.ntPortStart + i : simTopology.wsPort(team);
    if (!isValidPort(ntPort)) {
      throw new Error(`机器人 ${team} 分配的 NT4 端口 ${ntPort} 超界`);
    }
    if (forbidDefault && FORBIDDEN_ISOLATED_PORTS.has(ntPort)) {
      throw new Error(`隔离模式禁止占用保留端口 ${ntPort}`);
    }
    if (usedTcpPorts.has(ntPort)) {
      throw new Error(`NT4 TCP 端口冲突：${ntPort}`);
    }
    usedTcpPorts.add(ntPort);
    ntPorts.set(team, ntPort);

    if (!freeRun) {
      const dsPort =
        config.dsPortStart !== undefined ? config.dsPortStart + i : simTopology.robotDsControlPort(team);
      if (!isValidPort(dsPort)) {
        throw new Error(`机器人 ${team} 分配的 DS UDP 端口 ${dsPort} 超界`);
      }
      if (forbidDefault && FORBIDDEN_ISOLATED_PORTS.has(dsPort)) {
        throw new Error(`隔离模式禁止占用保留端口 ${dsPort}`);
      }
      if (usedUdpPorts.has(dsPort)) {
        throw new Error(`DS UDP 端口冲突：${dsPort}`);
      }
      usedUdpPorts.add(dsPort);
      dsPorts.set(team, dsPort);
    }
  }

  const mechCues: MechCueEvent[] = [];
  if (Array.isArray(config.mechCues)) {
    for (let i = 0; i < config.mechCues.length; i++) {
      const clean = sanitizeMechCueEvent(config.mechCues[i], `cfg-cue-${i}`);
      if (clean) mechCues.push(clean);
    }
  } else if (scenario === 'showcase-cues') {
    mechCues.push(...buildShowcaseMechCues(teams));
  }

  return {
    teams,
    host,
    ntPorts,
    dsPorts,
    freeRun,
    scenario,
    seed,
    mechCues,
    registerProcessSignals: config.registerProcessSignals !== false,
  };
}

/**
 * 本地托管仿真机队控制器（可供桌面端侧车、脚本或单测编程直调）。
 */
export class ManagedSimFleet {
  private state: ManagedFleetLifecycleState = 'idle';
  private estopLatched = false;
  private estopReason: string | null = null;
  private postEstopHold = false;
  private scenario: ManagedSimScenarioName = 'showcase-cues';
  private seed = 42;
  private freeRun = false;
  private host = '127.0.0.1';
  private startedAtMs: number | null = null;
  private lastError: string | null = null;
  private activeCuePreview: ManagedFleetActiveCue | null = null;
  private lastStartConfig: ManagedFleetStartConfig | null = null;
  private readonly entries = new Map<RobotId, RunningRobotEntry>();
  private stopInFlight: Promise<ManagedFleetStatus> | null = null;
  private signalHandler: (() => void) | null = null;

  getState(): ManagedFleetLifecycleState {
    return this.state;
  }

  isEstopped(): boolean {
    return this.estopLatched;
  }

  /** 按队号获取底层 FakeRobot（供集成测试与高级编排使用） */
  getRobot(team: RobotId): FakeRobot | undefined {
    return this.entries.get(team)?.robot;
  }

  getStatus(): ManagedFleetStatus {
    const robots: ManagedFleetRobotStatus[] = [];
    for (const entry of this.entries.values()) {
      const rep = entry.robot.getDispatchReport();
      robots.push({
        team: entry.team,
        host: entry.host,
        ntPort: entry.ntPort,
        wsUrl: `ws://${entry.host}:${entry.ntPort}`,
        dsPort: entry.dsPort,
        estopped: entry.robot.isEstopped(),
        postEstopHold: entry.robot.isPostEstopHold(),
        showState: entry.robot.getShowState(),
        pose: { ...rep.pose },
        mech: entry.robot.getMechanismSnapshot(),
      });
    }
    return {
      state: this.state,
      estopLatched: this.estopLatched,
      estopReason: this.estopReason,
      postEstopHold: this.postEstopHold,
      scenario: this.scenario,
      seed: this.seed,
      freeRun: this.freeRun,
      host: this.host,
      startedAtMs: this.startedAtMs,
      uptimeMs: this.startedAtMs !== null && this.state === 'running' ? Math.max(0, Date.now() - this.startedAtMs) : 0,
      lastError: this.lastError,
      activeCuePreview: this.activeCuePreview
        ? { ...this.activeCuePreview, affectedTeams: [...this.activeCuePreview.affectedTeams] }
        : null,
      robots,
    };
  }

  /** 一键拉起隔离端口仿真机队（中途任一端口失败时原子回滚释放全部端口） */
  async start(config: ManagedFleetStartConfig = {}): Promise<ManagedFleetStatus> {
    if (this.estopLatched) {
      throw new Error('急停锁存中，禁止启动仿真机队（须人工确认解除急停后再启动）');
    }
    if (this.state === 'starting' || this.state === 'stopping') {
      throw new Error(`仿真机队正处于 ${this.state} 状态，请等待当前操作完成`);
    }
    if (this.state === 'running') {
      return this.getStatus();
    }

    const plan = resolveManagedFleetPlan(config);
    this.state = 'starting';
    this.lastError = null;
    this.activeCuePreview = null;
    this.host = plan.host;
    this.scenario = plan.scenario;
    this.seed = plan.seed;
    this.freeRun = plan.freeRun;
    this.lastStartConfig = { ...config };

    const dispatchScenario =
      plan.scenario !== 'none' && plan.scenario !== 'showcase-cues' && isSimScenarioName(plan.scenario)
        ? buildScenarioPlan(plan.scenario, plan.teams, plan.seed)
        : null;

    const startedNow: RunningRobotEntry[] = [];
    try {
      for (const team of plan.teams) {
        const ntPort = plan.ntPorts.get(team)!;
        const dsPort = plan.freeRun ? null : plan.dsPorts.get(team)!;
        const script = dispatchScenario?.scripts.get(team);
        const robotCues = plan.mechCues.filter((c) => !c.robots || c.robots.includes(team));
        const robot = new FakeRobot({
          team,
          host: plan.host,
          port: ntPort,
          ...(dsPort !== null ? { dsPort } : {}),
          freeRun: plan.freeRun,
          ...(script ? { scenario: script } : {}),
          ...(robotCues.length > 0 ? { mechCues: robotCues } : {}),
        });
        await robot.start();
        const entry: RunningRobotEntry = { team, host: plan.host, ntPort, dsPort, robot };
        startedNow.push(entry);
        this.entries.set(team, entry);
      }

      this.state = 'running';
      this.startedAtMs = Date.now();
      if (this.postEstopHold) {
        // 保持急停后不自动复活约束，直到操作员显式解除保持或发起新指令
        this.postEstopHold = false;
      }
      if (plan.registerProcessSignals) {
        this.installSignalCleanup();
      }
      return this.getStatus();
    } catch (err) {
      await Promise.allSettled(startedNow.map((e) => e.robot.stop()));
      this.entries.clear();
      this.state = 'error';
      this.startedAtMs = null;
      this.lastError = err instanceof Error ? err.message : String(err);
      throw err;
    }
  }

  /** 一键安全停止并释放全部 NT4 + DS 端口（幂等，并发调用共享同一停机过程） */
  async stop(): Promise<ManagedFleetStatus> {
    if (this.stopInFlight) return this.stopInFlight;
    if (this.state === 'idle' && this.entries.size === 0) {
      this.removeSignalCleanup();
      return this.getStatus();
    }

    this.state = 'stopping';
    const currentEntries = [...this.entries.values()];
    this.entries.clear();

    const doStop = async (): Promise<ManagedFleetStatus> => {
      try {
        await Promise.allSettled(currentEntries.map((e) => e.robot.stop()));
      } finally {
        this.startedAtMs = null;
        this.activeCuePreview = null;
        this.state = 'idle';
        this.removeSignalCleanup();
        this.stopInFlight = null;
      }
      return this.getStatus();
    };

    this.stopInFlight = doStop();
    return this.stopInFlight;
  }

  /**
   * 触发机队急停（fail-closed）：
   *  - 任何状态下均允许调用；
   *  - 重复调用保持锁存，绝不切换解除；
   *  - 立即冻结所有运行中机器人的底盘与机构输出并归零电压/速度。
   */
  estop(reason = 'operator_estop'): ManagedFleetStatus {
    this.estopLatched = true;
    this.postEstopHold = true;
    this.estopReason = reason.trim().length > 0 ? reason.trim() : 'operator_estop';
    this.activeCuePreview = null;
    for (const entry of this.entries.values()) {
      entry.robot.triggerEstop(this.estopReason);
    }
    return this.getStatus();
  }

  /** 人工确认复位急停（缺少 confirmed:true 一律拒绝；复位后维持 postEstopHold 绝不自动续跑） */
  clearEstop(opts: { confirmed: boolean }): { ok: boolean; reason?: string; status: ManagedFleetStatus } {
    if (opts?.confirmed !== true) {
      return { ok: false, reason: 'confirmation_required', status: this.getStatus() };
    }
    for (const entry of this.entries.values()) {
      const res = entry.robot.clearEstop({ confirmed: true });
      if (!res.ok) {
        return { ok: false, reason: res.reason ?? 'robot_clear_failed', status: this.getStatus() };
      }
    }
    this.estopLatched = false;
    this.estopReason = null;
    this.postEstopHold = true;
    return { ok: true, status: this.getStatus() };
  }

  /** 显式解除急停后的保持锁（仅未急停且 confirmed:true 允许） */
  releasePostEstopHold(opts: { confirmed: boolean }): { ok: boolean; reason?: string; status: ManagedFleetStatus } {
    if (opts?.confirmed !== true) {
      return { ok: false, reason: 'confirmation_required', status: this.getStatus() };
    }
    if (this.estopLatched) {
      return { ok: false, reason: 'estop_latched', status: this.getStatus() };
    }
    for (const entry of this.entries.values()) {
      const res = entry.robot.releasePostEstopHold({ confirmed: true });
      if (!res.ok) {
        return { ok: false, reason: res.reason ?? 'release_failed', status: this.getStatus() };
      }
    }
    this.postEstopHold = false;
    return { ok: true, status: this.getStatus() };
  }

  /** 触发单次演出卡点机构预览（急停锁存、急停后保持锁或非运行态 fail-closed 拒绝） */
  triggerCuePreview(req: CuePreviewRequest): CuePreviewResult {
    if (this.estopLatched) {
      return { ok: false, reason: 'estop_latched' };
    }
    if (this.postEstopHold) {
      return { ok: false, reason: 'post_estop_hold' };
    }
    if (this.state !== 'running' || this.entries.size === 0) {
      return { ok: false, reason: 'fleet_not_running' };
    }

    let cue: MechCueEvent | null = null;
    let label = '自定义卡点预览';
    if (req.preset !== undefined) {
      if (!isMechCuePresetId(req.preset)) {
        return { ok: false, reason: 'invalid_preset' };
      }
      const spec = MECH_CUE_PRESETS[req.preset];
      label = spec.label;
      cue = {
        id: `preview-${spec.id}-${Date.now()}`,
        tShowUs: 0,
        transitionUs: spec.transitionUs,
        kind: spec.kind,
        label: spec.label,
        ...spec.targets,
      };
    } else if (req.cue !== undefined) {
      cue = sanitizeMechCueEvent(req.cue, `preview-custom-${Date.now()}`);
      if (cue?.label) label = cue.label;
    }

    if (!cue) {
      return { ok: false, reason: 'invalid_cue' };
    }

    if (req.teams !== undefined && !Array.isArray(req.teams)) {
      return { ok: false, reason: 'invalid_teams' };
    }
    const targetTeams =
      Array.isArray(req.teams) && req.teams.length > 0
        ? req.teams.filter((t) => typeof t === 'number' && this.entries.has(t))
        : [...this.entries.keys()];
    if (targetTeams.length === 0) {
      return { ok: false, reason: 'no_matching_robots' };
    }

    const snapshots: Record<number, MechTelemetrySnapshot> = {};
    const nowMs = performance.now();
    for (const team of targetTeams) {
      const entry = this.entries.get(team);
      if (!entry) continue;
      const res = entry.robot.triggerMechCuePreview(cue, nowMs);
      if (!res.ok) {
        return { ok: false, reason: res.reason ?? 'cue_rejected' };
      }
      if (res.snapshot) snapshots[team] = res.snapshot;
    }

    this.activeCuePreview = {
      cueId: cue.id,
      kind: cue.kind,
      label,
      triggeredAtMs: Date.now(),
      affectedTeams: [...targetTeams],
    };
    return {
      ok: true,
      cueId: cue.id,
      affectedTeams: targetTeams,
      snapshots,
    };
  }

  /** 切换仿真场景（运行中则按新场景原子重启；急停或急停后保持期间拒绝） */
  async switchScenario(scenario: ManagedSimScenarioName, seed?: number): Promise<ManagedFleetStatus> {
    if (this.estopLatched) {
      throw new Error('急停锁存中，禁止切换场景');
    }
    if (this.state === 'running' && this.postEstopHold) {
      throw new Error('急停清除后处于安全保持态，禁止自动重启切换场景');
    }
    if (!isManagedSimScenarioName(scenario)) {
      throw new Error(`无效场景：${String(scenario)}`);
    }
    if (seed !== undefined && !Number.isInteger(seed)) {
      throw new Error('seed 必须为整数');
    }
    const nextSeed = seed ?? this.seed;
    if (this.state !== 'running') {
      this.scenario = scenario;
      this.seed = nextSeed;
      return this.getStatus();
    }
    const baseCfg = this.lastStartConfig ?? {};
    await this.stop();
    return this.start({ ...baseCfg, scenario, seed: nextSeed });
  }

  private installSignalCleanup(): void {
    if (this.signalHandler) return;
    this.signalHandler = () => {
      void this.stop();
    };
    process.once('SIGINT', this.signalHandler);
    process.once('SIGTERM', this.signalHandler);
  }

  private removeSignalCleanup(): void {
    if (!this.signalHandler) return;
    process.off('SIGINT', this.signalHandler);
    process.off('SIGTERM', this.signalHandler);
    this.signalHandler = null;
  }
}

export interface ManagedSimControlServerOptions {
  /** 仅允许 loopback，默认 127.0.0.1 */
  host?: string;
  /** 监听端口（0 = OS 分配隔离端口） */
  port: number;
  /** 外部可注入既有 ManagedSimFleet 实例 */
  fleet?: ManagedSimFleet;
  /** 是否注册进程 SIGINT/SIGTERM 清理（默认 false，CLI 入口可开 true） */
  registerProcessSignals?: boolean;
}

function isAllowedCorsOrigin(origin: string | undefined): string | null {
  if (!origin) return null;
  if (
    /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin) ||
    origin === 'tauri://localhost' ||
    origin === 'https://tauri.localhost'
  ) {
    return origin;
  }
  return null;
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown, origin?: string): void {
  const payload = JSON.stringify(body);
  const headers: Record<string, string | number> = {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  };
  const allowedOrigin = isAllowedCorsOrigin(origin);
  if (allowedOrigin) {
    headers['access-control-allow-origin'] = allowedOrigin;
    headers['access-control-allow-methods'] = 'GET,POST,OPTIONS';
    headers['access-control-allow-headers'] = 'content-type';
  }
  res.writeHead(statusCode, headers);
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; status: number; error: string }> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_JSON_BODY_BYTES) {
      return { ok: false, status: 413, error: 'request_body_too_large' };
    }
    chunks.push(buf);
  }
  if (total === 0) return { ok: true, value: {} };
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { ok: false, status: 400, error: 'json_object_required' };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, status: 400, error: 'invalid_json' };
  }
}

/**
 * 轻量本地 HTTP 托管仿真控制服务（供桌面端控制台或自动化脚本一键启停与卡点预览）。
 */
export class ManagedSimControlServer {
  readonly fleet: ManagedSimFleet;
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly registerProcessSignals: boolean;
  private server: Server | null = null;
  private readonly openSockets = new Set<Socket>();
  private _boundPort = 0;
  private signalHandler: (() => void) | null = null;

  constructor(opts: ManagedSimControlServerOptions) {
    const host = (opts.host ?? '127.0.0.1').trim();
    if (!LOOPBACK_HOSTS.has(host)) {
      throw new Error(`控制端口仅允许绑定本地回环地址，收到 "${host}"`);
    }
    if (!Number.isInteger(opts.port) || opts.port < 0 || opts.port > 65535) {
      throw new Error(`无效控制端口：${String(opts.port)}`);
    }
    this.host = host;
    this.requestedPort = opts.port;
    this.fleet = opts.fleet ?? new ManagedSimFleet();
    this.registerProcessSignals = opts.registerProcessSignals === true;
  }

  get boundPort(): number {
    return this._boundPort;
  }

  get controlUrl(): string {
    return `http://${this.host}:${this._boundPort}`;
  }

  async start(): Promise<void> {
    if (this.server) return;
    const server = createServer((req, res) => {
      void this.handleRequest(req, res).catch((err: unknown) => {
        if (!res.headersSent) {
          sendJson(
            res,
            500,
            { ok: false, error: err instanceof Error ? err.message : String(err) },
            req.headers.origin,
          );
        }
      });
    });

    server.on('connection', (sock: Socket) => {
      this.openSockets.add(sock);
      sock.once('close', () => {
        this.openSockets.delete(sock);
      });
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = (): void => {
        server.off('error', onError);
        const addr = server.address();
        this._boundPort = typeof addr === 'object' && addr !== null ? addr.port : this.requestedPort;
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(this.requestedPort, this.host);
    });

    server.on('error', () => {
      // 防止运行期底层 socket 异常作为未捕获 error 导致宿主进程崩溃
    });

    this.server = server;
    if (this.registerProcessSignals) {
      this.signalHandler = () => {
        void this.close().finally(() => process.exit(0));
      };
      process.once('SIGINT', this.signalHandler);
      process.once('SIGTERM', this.signalHandler);
    }
  }

  /** 优雅关闭：先停止仿真机队释放全部 NT4/DS 端口，再强制关闭 HTTP 连接并释放控制端口 */
  async close(): Promise<void> {
    if (this.signalHandler) {
      process.off('SIGINT', this.signalHandler);
      process.off('SIGTERM', this.signalHandler);
      this.signalHandler = null;
    }
    await this.fleet.stop();
    const srv = this.server;
    this.server = null;
    if (!srv) return;
    for (const sock of this.openSockets) {
      sock.destroy();
    }
    this.openSockets.clear();
    if (typeof srv.closeAllConnections === 'function') {
      srv.closeAllConnections();
    }
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    this._boundPort = 0;
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const origin = req.headers.origin;
    const method = (req.method ?? 'GET').toUpperCase();
    const path = (req.url ?? '/').split('?')[0] ?? '/';

    if (method === 'OPTIONS') {
      const allowedOrigin = isAllowedCorsOrigin(origin);
      res.writeHead(204, {
        ...(allowedOrigin
          ? {
              'access-control-allow-origin': allowedOrigin,
              'access-control-allow-methods': 'GET,POST,OPTIONS',
              'access-control-allow-headers': 'content-type',
            }
          : {}),
      });
      res.end();
      return;
    }

    if (method === 'GET' && path === '/health') {
      const st = this.fleet.getStatus();
      sendJson(
        res,
        200,
        {
          ok: true,
          service: 'roboatc-managed-sim',
          version: 1,
          state: st.state,
          estopLatched: st.estopLatched,
          controlUrl: this.controlUrl,
        },
        origin,
      );
      return;
    }

    if (method === 'GET' && path === '/status') {
      sendJson(res, 200, { ok: true, status: this.fleet.getStatus() }, origin);
      return;
    }

    if (method === 'POST' && path === '/start') {
      const body = await readJsonBody(req);
      if (!body.ok) {
        sendJson(res, body.status, { ok: false, error: body.error }, origin);
        return;
      }
      try {
        const cfg = body.value as ManagedFleetStartConfig;
        const status = await this.fleet.start({
          ...cfg,
          host: this.host,
          reservedControlPort: this._boundPort,
          registerProcessSignals: false,
        });
        sendJson(res, 200, { ok: true, status }, origin);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const code = msg.includes('急停') || msg.includes('状态') ? 409 : 400;
        sendJson(res, code, { ok: false, error: msg, status: this.fleet.getStatus() }, origin);
      }
      return;
    }

    if (method === 'POST' && path === '/stop') {
      const status = await this.fleet.stop();
      sendJson(res, 200, { ok: true, status }, origin);
      return;
    }

    if (method === 'POST' && path === '/estop') {
      const body = await readJsonBody(req);
      const reason = body.ok && typeof body.value.reason === 'string' ? body.value.reason : 'http_estop';
      const status = this.fleet.estop(reason);
      sendJson(res, 200, { ok: true, status }, origin);
      return;
    }

    if (method === 'POST' && path === '/clear-estop') {
      const body = await readJsonBody(req);
      if (!body.ok) {
        sendJson(res, body.status, { ok: false, error: body.error }, origin);
        return;
      }
      const resClear = this.fleet.clearEstop({ confirmed: body.value.confirmed === true });
      sendJson(res, resClear.ok ? 200 : 400, resClear, origin);
      return;
    }

    if (method === 'POST' && path === '/release-hold') {
      const body = await readJsonBody(req);
      if (!body.ok) {
        sendJson(res, body.status, { ok: false, error: body.error }, origin);
        return;
      }
      const resRel = this.fleet.releasePostEstopHold({ confirmed: body.value.confirmed === true });
      sendJson(res, resRel.ok ? 200 : 409, resRel, origin);
      return;
    }

    if (method === 'POST' && path === '/cue-preview') {
      const body = await readJsonBody(req);
      if (!body.ok) {
        sendJson(res, body.status, { ok: false, error: body.error }, origin);
        return;
      }
      const cueRes = this.fleet.triggerCuePreview(body.value as CuePreviewRequest);
      sendJson(
        res,
        cueRes.ok
          ? 200
          : cueRes.reason === 'estop_latched' ||
              cueRes.reason === 'post_estop_hold' ||
              cueRes.reason === 'fleet_not_running'
            ? 409
            : 400,
        { ...cueRes, status: this.fleet.getStatus() },
        origin,
      );
      return;
    }

    if (method === 'POST' && path === '/scenario') {
      const body = await readJsonBody(req);
      if (!body.ok) {
        sendJson(res, body.status, { ok: false, error: body.error }, origin);
        return;
      }
      try {
        const sc = body.value.scenario as ManagedSimScenarioName;
        const seed = typeof body.value.seed === 'number' ? body.value.seed : undefined;
        const status = await this.fleet.switchScenario(sc, seed);
        sendJson(res, 200, { ok: true, status }, origin);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const code = msg.includes('急停') ? 409 : 400;
        sendJson(res, code, { ok: false, error: msg, status: this.fleet.getStatus() }, origin);
      }
      return;
    }

    sendJson(res, 404, { ok: false, error: 'not_found' }, origin);
  }
}
