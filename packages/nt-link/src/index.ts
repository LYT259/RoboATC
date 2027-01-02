/**
 * nt-link —— NT4 接入适配层。
 * 对上（console / sim）暴露稳定接口；对下隔离具体 NT 客户端实现。
 *
 * 背景与规范依据：
 *  - WPILib 无官方 JS/TS NT 客户端（ADR-0003），本包自带按 NT4 规范 4.1 实现的薄客户端
 *    （src/nt4-client.ts），浏览器与 Node 通用——真机（roboRIO:5810）与 sim 均可直连；
 *  - 位姿线格式：double[] = [tShowUs, x, y, heading]（弧度;演出时钟时间戳语义见 show-protocol）。
 */
import {
  Nt4Client,
  type Nt4ClientOptions,
  type Nt4PublishOptions,
  type Nt4Status,
  type Nt4TopicInfo,
} from './nt4-client.ts';
import {
  dispatchTopics,
  MECH_CHANNELS,
  ntTopics,
  parseRobotDispatchReport,
  PERIMETER_CHECK_STATUSES,
  validateVisionRerouteTrajectory,
  type MechChannel,
  type MechComponentPose,
  type PerimeterRobotCheckReport,
  type PoseSample,
  type RobotDispatchCommand,
  type RobotDispatchReport,
  type RobotHardware,
  type RobotHealth,
  type RobotId,
  type ShowClockSample,
  type ShowCommand,
  type StageZoneConfig,
  type VisionRerouteTrajectory,
} from '@roboatc/show-protocol';

export { Nt4Client };
export type { Nt4ClientOptions, Nt4PublishOptions, Nt4Status, Nt4TopicInfo };

/** 扩展机构遥测通道白名单（3 条核心炮塔通道 + PR #52 新增 4 条发射/吸球/机械臂通道） */
export const EXTENDED_MECH_CHANNELS = [
  ...MECH_CHANNELS,
  'shooterPitchRad',
  'shooterRpm',
  'intakeCurrentA',
  'armAngleRad',
] as const;
export type ExtendedMechChannel = (typeof EXTENDED_MECH_CHANNELS)[number];

/** 通用 NT4 Topic 更新样本（供通用 Topic 浏览器与聚合器消费） */
export interface Nt4TopicSample {
  name: string;
  id: number;
  type: string;
  timestampUs: number;
  value: unknown;
}

export interface RobotConnection {
  readonly robot: RobotId;
  /** 'roboRIO-9001-FRC.local:5810' / '10.90.1.2:5810' / sim 场景 '127.0.0.1:15801' */
  readonly address: string;
  /** 当前连接状态（事件回调可能早于监听者挂载，UI 轮询此属性兜底） */
  readonly connected: boolean;
  /** 最近 RTT 毫秒（-1 = 未知;§10.6-5 链路质量） */
  readonly rttMs: number;
  connect(): Promise<void>;
  close(): void;
  /** 订阅位姿流，返回退订函数 */
  onPose(cb: (pose: PoseSample) => void): () => void;
  onHealth(cb: (health: RobotHealth) => void): () => void;
  /** 订阅机构遥测（§8.2；默认 3 条核心 MECH_CHANNELS 保持兼容，传 `{ includeExtended: true }` 含 PR #52 四条扩展通道） */
  onMech(cb: (sample: { channel: MechChannel; value: number }) => void): () => void;
  onMech(
    cb: (sample: { channel: ExtendedMechChannel; value: number }) => void,
    options: { includeExtended: true },
  ): () => void;
  /** 订阅全部已收到的 NT4 Topic 原始更新（§8.5 通用 Topic 浏览器/聚合转发） */
  onAnyTopic(cb: (sample: Nt4TopicSample) => void): () => void;
  /** 订阅机构组件姿态（§8.2;AS Pose3d 约定） */
  onComponentPoses(cb: (poses: MechComponentPose[]) => void): () => void;
  /** 订阅硬件画像（§10.15:rioModel/rioImage） */
  onHardware(cb: (hw: RobotHardware) => void): () => void;
  /** 订阅机器人运行时调度与让行上报（§10.26：/roboatc/<N>/yieldState） */
  onDispatchReport(cb: (report: RobotDispatchReport) => void): () => void;
  /** 订阅机器人视觉改线预测轨迹上报（§10.26：/roboatc/<N>/visionRoute） */
  onVisionRoute(cb: (route: VisionRerouteTrajectory) => void): () => void;
  /** 订阅机器人开演前动态巡边自检状态上报（§10.24：/roboatc/<N>/perimeterCheck） */
  onPerimeterCheck(cb: (report: PerimeterRobotCheckReport) => void): () => void;
  onStatus(cb: (status: Nt4Status) => void): () => void;
  sendCommand(cmd: ShowCommand): void;
  /** 下发单机让行/先行/续行/换任务调度指令（§10.26：/roboatc/<N>/dispatchDirective） */
  sendDispatchCommand(cmd: RobotDispatchCommand): void;
  /** 广播演出时钟样本（发布到该机器人的 /roboatc/clock） */
  publishClock(sample: ShowClockSample): void;
  /** 首使能安全阶梯限幅系数广播（§10.21;机器人端未收到默认 5%） */
  publishLadder(scale: number): void;
  /** 下发舞台四区多边形与限速/禁入规则（§10.26：/roboatc/stage/zones） */
  publishStageZones(zones: StageZoneConfig): void;
}

export interface NtLink {
  /** 同步取连接对象（不存在则创建并开始连接）：回调可立即挂载，不等待首连成功 */
  openRobot(robot: RobotId, address: string): RobotConnection;
  /** 等待连接成功（超时约 10s 报错；连接对象本身持续重连，可稍后重试） */
  connectRobot(robot: RobotId, address: string): Promise<RobotConnection>;
  closeAll(): void;
}

const mechPrefix = (robot: RobotId): string => `/roboatc/${robot}/telemetry/`;

function isFiniteNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

const PERIM_REQ_NUM_KEYS = [
  'startPoseErrorM',
  'startHeadingErrorRad',
  'maxOdometryDriftM',
  'linkRttMs',
  'clockOffsetMs',
  'minSafetyClearanceM',
] as const;

function parsePerimeterRobotCheckReport(raw: unknown): PerimeterRobotCheckReport | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const m = r.metrics as Record<string, unknown> | null;
  if (
    typeof r.robot !== 'number' ||
    !Number.isInteger(r.robot) ||
    r.robot <= 0 ||
    !(PERIMETER_CHECK_STATUSES as readonly string[]).includes(String(r.status)) ||
    typeof r.staticPosePassed !== 'boolean' ||
    typeof r.dynamicLoopPassed !== 'boolean' ||
    typeof r.returnedToStart !== 'boolean' ||
    !m ||
    typeof m !== 'object' ||
    Array.isArray(m) ||
    !PERIM_REQ_NUM_KEYS.every((k) => isFiniteNum(m[k])) ||
    !(m.peakDriveCurrentA === null || isFiniteNum(m.peakDriveCurrentA)) ||
    !(m.minRobotClearanceM === null || isFiniteNum(m.minRobotClearanceM)) ||
    typeof m.zoneViolations !== 'number' ||
    !Number.isInteger(m.zoneViolations) ||
    m.zoneViolations < 0 ||
    !Array.isArray(r.warnings) ||
    !r.warnings.every((w) => typeof w === 'string') ||
    !Array.isArray(r.failureReasons) ||
    !r.failureReasons.every((f) => typeof f === 'string') ||
    !isFiniteNum(r.updatedAtMs) ||
    r.updatedAtMs < 0
  ) {
    return null;
  }
  return r as unknown as PerimeterRobotCheckReport;
}

class RobotConnectionImpl implements RobotConnection {
  private readonly client: Nt4Client;
  private readonly poses = new Set<(p: PoseSample) => void>();
  private readonly healths = new Set<(h: RobotHealth) => void>();
  private readonly mechs = new Set<(s: { channel: MechChannel; value: number }) => void>();
  private readonly extendedMechs = new Set<(s: { channel: ExtendedMechChannel; value: number }) => void>();
  private readonly anyTopics = new Set<(s: Nt4TopicSample) => void>();
  private readonly compPoses = new Set<(p: MechComponentPose[]) => void>();
  private readonly hardwares = new Set<(hw: RobotHardware) => void>();
  private readonly dispatchReports = new Set<(r: RobotDispatchReport) => void>();
  private readonly visionRoutes = new Set<(r: VisionRerouteTrajectory) => void>();
  private readonly perimeterChecks = new Set<(r: PerimeterRobotCheckReport) => void>();
  private readonly statuses = new Set<(s: Nt4Status) => void>();

  readonly robot: RobotId;
  readonly address: string;

  get connected(): boolean {
    return this.client.connected;
  }

  /** 最近 RTT（毫秒;-1 = 未知）——链路质量面板（§10.6-5） */
  get rttMs(): number {
    return this.client.lastRttMs ?? -1;
  }

  constructor(robot: RobotId, address: string) {
    this.robot = robot;
    this.address = address;
    this.client = new Nt4Client({
      serverUrl: `ws://${address}`,
      clientName: `roboatc-console-${robot}`,
      onValue: (topic, tsUs, value) => this.dispatch(topic, tsUs, value),
      onStatus: (s) => {
        for (const cb of this.statuses) cb(s);
      },
    });
    this.client.subscribe(['/roboatc/']);
  }

  connect(): Promise<void> {
    // Nt4Client 在构造时已开始连接；此处等待首个连接成功（10s 超时则报错，连接对象仍会持续重连）
    if (this.client.connected) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const off = this.onStatus((s) => {
        if (s === 'connected') {
          clearTimeout(timer);
          off();
          resolve();
        }
      });
      const timer = setTimeout(() => {
        off();
        reject(new Error(`连接 ${this.address} 超时`));
      }, 10_000);
    });
  }

  close(): void {
    this.client.close();
  }

  private sub<T>(set: Set<T>, cb: T): () => void {
    set.add(cb);
    return () => set.delete(cb);
  }

  onPose(cb: (pose: PoseSample) => void): () => void { return this.sub(this.poses, cb); }
  onHealth(cb: (health: RobotHealth) => void): () => void { return this.sub(this.healths, cb); }

  onMech(cb: (sample: { channel: MechChannel; value: number }) => void): () => void;
  onMech(
    cb: (sample: { channel: ExtendedMechChannel; value: number }) => void,
    options: { includeExtended: true },
  ): () => void;
  onMech(
    cb:
      | ((sample: { channel: MechChannel; value: number }) => void)
      | ((sample: { channel: ExtendedMechChannel; value: number }) => void),
    options?: { includeExtended?: boolean },
  ): () => void {
    return options?.includeExtended
      ? this.sub(this.extendedMechs, cb as (sample: { channel: ExtendedMechChannel; value: number }) => void)
      : this.sub(this.mechs, cb as (sample: { channel: MechChannel; value: number }) => void);
  }

  onAnyTopic(cb: (sample: Nt4TopicSample) => void): () => void { return this.sub(this.anyTopics, cb); }
  onComponentPoses(cb: (poses: MechComponentPose[]) => void): () => void { return this.sub(this.compPoses, cb); }
  onHardware(cb: (hw: RobotHardware) => void): () => void { return this.sub(this.hardwares, cb); }
  onDispatchReport(cb: (report: RobotDispatchReport) => void): () => void { return this.sub(this.dispatchReports, cb); }
  onVisionRoute(cb: (route: VisionRerouteTrajectory) => void): () => void { return this.sub(this.visionRoutes, cb); }
  onPerimeterCheck(cb: (report: PerimeterRobotCheckReport) => void): () => void { return this.sub(this.perimeterChecks, cb); }
  onStatus(cb: (status: Nt4Status) => void): () => void { return this.sub(this.statuses, cb); }

  sendCommand(cmd: ShowCommand): void {
    const safeToReplay = cmd.kind === 'stop' || cmd.kind === 'hold';
    this.client.publishJson(ntTopics.command(this.robot), JSON.stringify(cmd), {
      replayOnReconnect: safeToReplay,
    });
  }

  sendDispatchCommand(cmd: RobotDispatchCommand): void {
    const safeToReplay =
      !cmd.taskSwitch &&
      (cmd.directive === 'estop_locked' ||
        cmd.directive === 'single_stop_locked' ||
        cmd.directive === 'yield_hold' ||
        cmd.directive === 'decelerating');
    this.client.publishJson(dispatchTopics.robotDispatchCmd(this.robot), JSON.stringify(cmd), {
      replayOnReconnect: safeToReplay,
    });
  }

  publishClock(sample: ShowClockSample): void {
    this.client.publishJson(ntTopics.clock, JSON.stringify(sample), { replayOnReconnect: false });
  }

  publishLadder(scale: number): void {
    // 仅保守限幅（<= P1 5%）允许跨断线重连补发；放宽档位绝不在重连后静默重放
    const safe = Number.isFinite(scale) && scale >= 0 && scale <= 0.05;
    this.client.publishNumber(ntTopics.ladder, scale, { replayOnReconnect: safe });
  }

  publishStageZones(zones: StageZoneConfig): void {
    this.client.publishJson(ntTopics.stageZones, JSON.stringify(zones), { replayOnReconnect: true });
  }

  private dispatch(topic: Nt4TopicInfo, tsUs: number, value: unknown): void {
    const topicName = topic.name;
    if (this.anyTopics.size > 0) {
      const sample: Nt4TopicSample = {
        name: topicName,
        id: topic.id,
        type: topic.type,
        timestampUs: tsUs,
        value,
      };
      for (const cb of this.anyTopics) cb(sample);
    }

    if (topicName === ntTopics.pose(this.robot)) {
      if (!Array.isArray(value) || value.length < 4) return;
      const [t, x, y, heading] = value as number[];
      if (typeof t !== 'number' || typeof x !== 'number' || typeof y !== 'number' || typeof heading !== 'number') return;
      const pose: PoseSample = { tShowUs: t, xM: x, yM: y, headingRad: heading };
      for (const cb of this.poses) cb(pose);
    } else if (topicName.startsWith(mechPrefix(this.robot))) {
      const ch = topicName.slice(mechPrefix(this.robot).length);
      if (typeof value === 'number' && Number.isFinite(value)) {
        if ((MECH_CHANNELS as readonly string[]).includes(ch)) {
          for (const cb of this.mechs) cb({ channel: ch as MechChannel, value });
        }
        if ((EXTENDED_MECH_CHANNELS as readonly string[]).includes(ch)) {
          for (const cb of this.extendedMechs) cb({ channel: ch as ExtendedMechChannel, value });
        }
      }
    } else if (topicName === ntTopics.hardware(this.robot)) {
      if (typeof value !== 'string' || this.hardwares.size === 0) return;
      try {
        const h = JSON.parse(value) as Partial<RobotHardware>;
        if (typeof h.rioModel === 'string') {
          const hw: RobotHardware = {
            rioModel: h.rioModel,
            rioImage: typeof h.rioImage === 'string' ? h.rioImage : '?',
            radioModel: typeof h.radioModel === 'string' ? h.radioModel : undefined,
          };
          for (const cb of this.hardwares) cb(hw);
        }
      } catch { /* 坏数据 */ }
    } else if (topicName === ntTopics.componentPoses(this.robot)) {
      if (typeof value !== 'string' || this.compPoses.size === 0) return;
      try {
        const arr = JSON.parse(value) as unknown;
        if (!Array.isArray(arr)) return;
        const poses: MechComponentPose[] = [];
        for (const c of arr) {
          const m = c as Partial<MechComponentPose>;
          if (typeof m.name !== 'string') continue;
          poses.push({
            name: m.name,
            xM: m.xM ?? 0, yM: m.yM ?? 0, zM: m.zM ?? 0,
            qx: m.qx ?? 0, qy: m.qy ?? 0, qz: m.qz ?? 0, qw: m.qw ?? 1,
          });
        }
        for (const cb of this.compPoses) cb(poses);
      } catch {
        // 坏组件姿态忽略
      }
    } else if (topicName === ntTopics.health(this.robot)) {
      if (typeof value !== 'string') return;
      try {
        const h = JSON.parse(value) as Partial<RobotHealth>;
        for (const cb of this.healths) cb({
          dsLinked: h.dsLinked === true,
          enabled: h.enabled === true,
          estopped: h.estopped === true,
          clockLinked: h.clockLinked === true,
          showState: h.showState ?? 'idle',
          codeVersion: typeof h.codeVersion === 'string' ? h.codeVersion : '?',
          fault: typeof h.fault === 'string' ? h.fault : null,
        });
      } catch {
        // 非 JSON 的 health 值直接忽略
      }
    } else if (topicName === dispatchTopics.robotDispatchState(this.robot)) {
      if (typeof value !== 'string' || value.length === 0 || this.dispatchReports.size === 0) return;
      const parsed = parseRobotDispatchReport(value);
      if (parsed.ok) {
        for (const cb of this.dispatchReports) cb(parsed.value);
      }
    } else if (topicName === ntTopics.visionRoute(this.robot)) {
      if (typeof value !== 'string' || value.length === 0 || this.visionRoutes.size === 0) return;
      try {
        const parsed = JSON.parse(value) as unknown;
        if (validateVisionRerouteTrajectory(parsed).length === 0) {
          for (const cb of this.visionRoutes) cb(parsed as VisionRerouteTrajectory);
        }
      } catch {
        // 坏视觉改线轨迹忽略
      }
    } else if (topicName === ntTopics.perimeterCheck(this.robot)) {
      if (typeof value !== 'string' || value.length === 0 || this.perimeterChecks.size === 0) return;
      try {
        const parsed = parsePerimeterRobotCheckReport(JSON.parse(value));
        if (parsed) {
          for (const cb of this.perimeterChecks) cb(parsed);
        }
      } catch {
        // 坏巡边自检报文忽略
      }
    }
  }
}

class NtLinkImpl implements NtLink {
  private readonly connections = new Map<RobotId, RobotConnectionImpl>();

  openRobot(robot: RobotId, address: string): RobotConnection {
    const existing = this.connections.get(robot);
    if (existing && existing.address === address) return existing;
    if (existing) existing.close();
    const conn = new RobotConnectionImpl(robot, address);
    this.connections.set(robot, conn);
    return conn;
  }

  async connectRobot(robot: RobotId, address: string): Promise<RobotConnection> {
    const conn = this.openRobot(robot, address);
    await conn.connect();
    return conn;
  }

  closeAll(): void {
    for (const conn of this.connections.values()) conn.close();
    this.connections.clear();
  }
}

export function createNtLink(): NtLink {
  return new NtLinkImpl();
}
