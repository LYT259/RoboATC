/**
 * LogicalDs —— 单个逻辑 Driver Station：向一台机器人发 20ms 控制包心跳，收状态包。
 *
 * 地址模型（与真机一致，仅地址不同）：
 *  - 本地绑定 localAddress:1110（发送源端口，即真实 DS 的做法）并监听 localAddress:1150；
 *  - 控制包发往 robotAddress:1110；机器人把状态包回到控制包来源地址的 :1150。
 *
 * 安全语义（改动必须过本包 README 检查单）：
 *  - 本对象 stop()/进程死亡 → 心跳停止 → 机器人看门狗失效（安全兜底）；
 *  - estop 一经发出持续置位，直到显式 clearEstop()（内部不再自动复位）；
 *  - estop 态下 enableAutonomous() 无效（必须先 clearEstop）。
 */
import { EventEmitter } from 'node:events';
import dgram from 'node:dgram';
import dns from 'node:dns/promises';
import { encodeControlPacket, decodeStatusPacket, type StatusPacket } from './packet.ts';
import { registerBackend, type DsBackend, type DsControlState, type DsSnapshot, type DsStatusSnapshot } from './backend.ts';

export type { DsBackend, DsControlState, DsSnapshot, DsStatusSnapshot } from './backend.ts';

export interface LogicalDsConfig {
  team: number;
  /** 本地绑定地址：真机 10.TE.AM.5（alias，见 scripts/setup-aliases.sh）；sim 127.0.0.1 */
  localAddress: string;
  /** 机器人地址：真机 mDNS 名或 10.TE.AM.2；sim 127.0.0.1 */
  robotAddress: string;
  /** 控制包端口。缺省 1110（真机）；sim 用 simTopology.dsControlPort(team) 区分 6 个逻辑 DS */
  controlPort?: number;
  /** 机器人端控制包监听端口。缺省同 controlPort（真机两端都是 1110）；sim 用 simTopology.robotDsControlPort(team) */
  robotPort?: number;
  /**
   * 状态包监听端口。缺省 1150（真机协议惯例，独立 socket）；
   * 传 null 表示与控制包共用同一 socket（sim 模式：机器人直接回控制包来源端口）。
   */
  statusPort?: number | null;
  /** 控制心跳间隔（ms，默认 20ms；仅允许 5..100ms，不允许关闭） */
  heartbeatMs?: number;
  /** 状态包链路超时阈值（ms，默认 500ms；必须 ≥100ms，不可关闭） */
  linkTimeoutMs?: number;
}

export interface DsStatusEvent {
  team: number;
  linked: boolean;
  state: DsControlState;
  robot: StatusPacket | null;
  lastStatusAgeMs: number | null;
  linkTimedOut?: boolean;
  wasEnabledBeforeDrop?: boolean;
}

const DEFAULT_HEARTBEAT_MS = 20;
const DEFAULT_LINK_TIMEOUT_MS = 500;
/** rebootRio (Request 0x08) 有界发送窗口（ms）：足够 50Hz 下发数十帧触发重启，且链路断开即立即清零，防重启循环 */
const REBOOT_RIO_PULSE_MS = 1500;

export class LogicalDs extends EventEmitter {
  private state: DsControlState = 'disabled';
  private seq = 0;
  private controlSocket: dgram.Socket | null = null;
  private statusSocket: dgram.Socket | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private linkCheckTimer: NodeJS.Timeout | null = null;
  private lastStatusMs = 0;
  private lastStatusSeq = 0;
  private hasReceivedStatus = false;
  private linked = false;
  private lastRobotStatus: StatusPacket | null = null;
  private pendingRestartCode = false;
  private restartCodeSinceMs = 0;
  private pendingRebootRio = false;
  private rebootRioSinceMs = 0;
  /** robotAddress 解析后的数字 IP（rinfo.address 只会是数字 IP，直接比配置字符串必失配） */
  private resolvedRobotIp = '';
  private warnedBadStatus = false;
  private warnedSendError = false;
  private readonly controlPort: number;
  private readonly robotPort: number;
  private readonly statusPort: number | null;
  private readonly heartbeatMs: number;
  private readonly linkTimeoutMs: number;

  private readonly config: LogicalDsConfig;

  constructor(config: LogicalDsConfig) {
    super();
    this.config = config;
    this.controlPort = config.controlPort ?? 1110;
    this.robotPort = config.robotPort ?? this.controlPort;
    this.statusPort = config.statusPort === undefined ? 1150 : config.statusPort;
    const heartbeatMs = config.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
    const linkTimeoutMs = config.linkTimeoutMs ?? DEFAULT_LINK_TIMEOUT_MS;
    if (!Number.isFinite(heartbeatMs) || heartbeatMs < 5 || heartbeatMs > 100) {
      throw new Error(`LogicalDs heartbeatMs 非法（需要 5..100ms）：${heartbeatMs}`);
    }
    if (!Number.isFinite(linkTimeoutMs) || linkTimeoutMs < 100) {
      throw new Error(`LogicalDs linkTimeoutMs 非法（需要 ≥100ms）：${linkTimeoutMs}`);
    }
    this.heartbeatMs = heartbeatMs;
    this.linkTimeoutMs = linkTimeoutMs;
  }

  get team(): number {
    return this.config.team;
  }

  get currentState(): DsControlState {
    return this.state;
  }

  get isLinked(): boolean {
    return this.linked;
  }

  get batteryVolts(): number {
    return this.lastRobotStatus?.batteryVolts ?? 0;
  }

  get boundControlPort(): number | null {
    return this.controlSocket ? this.controlSocket.address().port : null;
  }

  get lastStatusAgeMs(): number | null {
    if (!this.linked || this.lastStatusMs === 0) return null;
    return Math.max(0, Math.round(performance.now() - this.lastStatusMs));
  }

  get robotEstopEcho(): boolean {
    return this.lastRobotStatus?.estop === true;
  }

  get isRebootRioPending(): boolean {
    return this.pendingRebootRio;
  }

  async start(): Promise<void> {
    // mDNS 名先解析成数字 IP：状态包过滤只能对数字 IP（真机路径必须，sim 下 127.0.0.1 即自身）
    this.resolvedRobotIp = (await dns.lookup(this.config.robotAddress, { family: 4 })).address;

    const control = dgram.createSocket('udp4');
    control.bind(this.controlPort, this.config.localAddress);
    await new Promise<void>((resolve, reject) => {
      control.once('listening', resolve);
      control.once('error', reject);
    });

    let status: dgram.Socket;
    if (this.statusPort === null) {
      // sim 模式：机器人把状态包回给控制包来源端口，收发同 socket
      status = control;
    } else {
      // 真机模式：roboRIO 惯例把状态包发往 DS 的 1150 端口（独立 socket）
      status = dgram.createSocket('udp4');
      status.bind(this.statusPort, this.config.localAddress);
      await new Promise<void>((resolve, reject) => {
        status.once('listening', resolve);
        status.once('error', reject);
      });
    }

    const onRuntimeSocketError = (err: Error): void => {
      if (!this.warnedSendError) {
        this.warnedSendError = true;
        console.warn(`[multi-ds] team ${this.team}: UDP socket 运行期异常（将按链路超时 fail-closed）: ${err.message}`);
      }
    };
    control.on('error', onRuntimeSocketError);
    if (status !== control) status.on('error', onRuntimeSocketError);

    status.on('message', (buf: Buffer, rinfo) => {
      if (rinfo.address !== this.resolvedRobotIp) return; // 只认本机器人（按解析后 IP）
      const pkt = decodeStatusPacket(buf);
      if (!pkt) {
        if (!this.warnedBadStatus) {
          this.warnedBadStatus = true;
          console.warn(`[multi-ds] team ${this.team}: 丢弃无法解码的状态包（commVersion 异常？）`);
        }
        return;
      }
      // 抖动乱序防护：状态包回声的是本端单调递增的 u16 seq，丢弃滞后乱序旧包，防止陈旧 estop/状态倒灌
      if (this.hasReceivedStatus) {
        const delta = (pkt.seq - this.lastStatusSeq) & 0xffff;
        if (delta === 0 || delta >= 0x8000) return;
      }
      this.hasReceivedStatus = true;
      this.lastStatusSeq = pkt.seq;
      const prevEstopEcho = this.lastRobotStatus?.estop === true;
      this.lastRobotStatus = pkt;
      this.lastStatusMs = performance.now();
      this.warnedSendError = false;
      // clearEstop 的 restartCode 位持续到机器人回声 estop=false 为止（上限 3s 防呆）
      if (this.pendingRestartCode && !pkt.estop) this.pendingRestartCode = false;
      // 机器人回报 estop=true 时，本地若仍在 enabled 必须立即降级（fail-closed）
      let statusChanged = false;
      if (pkt.estop && this.state === 'enabled') {
        this.state = 'disabled';
        statusChanged = true;
      }
      if (!this.linked) {
        this.linked = true;
        statusChanged = true;
      }
      if (prevEstopEcho !== pkt.estop) {
        statusChanged = true;
      }
      if (statusChanged) this.emitStatus();
    });

    this.controlSocket = control;
    this.statusSocket = status === control ? null : status;

    this.heartbeatTimer = setInterval(() => this.sendHeartbeat(), this.heartbeatMs);
    const checkEveryMs = Math.min(100, Math.max(25, Math.floor(this.linkTimeoutMs / 4)));
    this.linkCheckTimer = setInterval(() => {
      this.checkLinkFreshness();
    }, checkEveryMs);
    this.sendHeartbeat(); // 立刻发首个心跳，缩短建链时间
  }

  private checkLinkFreshness(): boolean {
    if (this.linked && performance.now() - this.lastStatusMs > this.linkTimeoutMs) {
      const wasEnabled = this.state === 'enabled';
      this.linked = false;
      this.hasReceivedStatus = false;
      this.lastRobotStatus = null;
      // 链路已断（例如 rebootRio 生效导致 roboRIO 正在重启）：立刻清零重启脉冲，防重连后反复重启
      this.pendingRebootRio = false;
      // 链路超时即降级使能：机器人不在线期间下的 enable 不得在其恢复瞬间自动生效
      // （真 DS 同样不保持断连期间的使能状态）
      if (this.state === 'enabled') this.state = 'disabled';
      this.emitStatus({ linkTimedOut: true, wasEnabledBeforeDrop: wasEnabled });
    }
    return this.linked;
  }

  enableAutonomous(): void {
    if (this.state === 'estopped') return; // 急停态必须先显式 clearEstop
    if (this.pendingRebootRio) {
      console.warn(`[multi-ds] team ${this.team}: 正在执行 rebootRio 脉冲，拒绝使能（fail-closed）`);
      return;
    }
    if (!this.checkLinkFreshness()) {
      // 传输层 fail-closed：未连不发使能，防止机器人稍后上线瞬间突然动作
      console.warn(`[multi-ds] team ${this.team}: 链路未在线，拒绝使能（fail-closed）`);
      return;
    }
    if (this.lastRobotStatus?.estop) {
      console.warn(`[multi-ds] team ${this.team}: 机器人仍处于急停闩锁，拒绝使能（需先显式 clearEstop）`);
      return;
    }
    if (this.state !== 'enabled') {
      this.state = 'enabled';
      this.emitStatus();
    }
    this.sendHeartbeat();
  }

  disable(): void {
    if (this.state === 'estopped') return; // disable 不解除急停；estop 包持续发送
    if (this.state !== 'disabled') {
      this.state = 'disabled';
      this.emitStatus();
    }
    this.sendHeartbeat();
  }

  estop(): void {
    // 急停绝对优先：立刻撤掉任何尚未结束的 restartCode / rebootRio 复位脉冲，绝不同包发送
    this.pendingRestartCode = false;
    this.pendingRebootRio = false;
    const changed = this.state !== 'estopped';
    this.state = 'estopped';
    if (changed) this.emitStatus();
    this.sendHeartbeat();
  }

  /** 唯一解除急停的常规途径：补发 restartCode 请求位（真机的恢复路径），随后回到 disabled。
   *  restartCode 位持续到机器人回声 estop=false 或 3s 上限——单包易丢，不确认不撒手。 */
  clearEstop(): void {
    if (this.state !== 'estopped' && !this.lastRobotStatus?.estop) return;
    this.pendingRebootRio = false;
    const changed = this.state !== 'disabled';
    this.state = 'disabled';
    this.pendingRestartCode = true;
    this.restartCodeSinceMs = performance.now();
    if (changed) this.emitStatus();
    this.sendHeartbeat();
  }

  /** 兜底路径：显式发送有界 Request bit3 (0x08 rebootRio) 脉冲重启 roboRIO（适用于 restartCode 无法解除急停的镜像）。
   *  强制降为 disabled，脉冲最长 1500ms 且链路断开即清零，期间硬拒绝使能，急停可随时抢占。 */
  rebootRio(): void {
    this.pendingRestartCode = false;
    const changed = this.state !== 'disabled';
    this.state = 'disabled';
    this.pendingRebootRio = true;
    this.rebootRioSinceMs = performance.now();
    if (changed) this.emitStatus();
    this.sendHeartbeat();
  }

  async stop(): Promise<void> {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.linkCheckTimer) clearInterval(this.linkCheckTimer);
    this.heartbeatTimer = null;
    this.linkCheckTimer = null;
    this.pendingRebootRio = false;
    this.pendingRestartCode = false;
    // 停止前若为 enabled 则降为 disabled；若已 estopped 则保留 estop 标志再发出最后一个包
    if (this.state === 'enabled') this.state = 'disabled';
    if (this.controlSocket) {
      this.sendHeartbeat();
    }
    await closeSocket(this.controlSocket);
    await closeSocket(this.statusSocket);
    this.controlSocket = null;
    this.statusSocket = null;
    this.linked = false;
    this.hasReceivedStatus = false;
    this.lastRobotStatus = null;
  }

  private sendHeartbeat(): void {
    if (!this.controlSocket) return;
    this.checkLinkFreshness();
    this.seq = (this.seq + 1) & 0xffff;
    // restartCode 保持置位直到机器人确认（estop 回声变 false）或 3s 上限
    if (this.pendingRestartCode && performance.now() - this.restartCodeSinceMs > 3000) {
      this.pendingRestartCode = false;
    }
    // rebootRio 保持置位上限 1.5s（链路断开时已在 checkLinkFreshness 清零）
    if (this.pendingRebootRio && performance.now() - this.rebootRioSinceMs > REBOOT_RIO_PULSE_MS) {
      this.pendingRebootRio = false;
    }
    const estop = this.state === 'estopped';
    const rebootRio = !estop && this.pendingRebootRio;
    const restartCode = !estop && !rebootRio && this.pendingRestartCode;
    const enabled =
      !estop && !rebootRio && this.state === 'enabled' && this.linked && !this.lastRobotStatus?.estop;
    const pkt = encodeControlPacket({
      seq: this.seq,
      enabled,
      mode: 2, // Autonomous（表演全自动驾驶）
      estop,
      rebootRio,
      restartCode,
    });
    this.controlSocket.send(pkt, this.robotPort, this.config.robotAddress, (err) => {
      if (err && !this.warnedSendError) {
        this.warnedSendError = true;
        console.warn(`[multi-ds] team ${this.team}: 控制包发送失败（${err.message}），等待链路超时 fail-closed`);
      }
    });
  }

  private emitStatus(extra?: { linkTimedOut?: boolean; wasEnabledBeforeDrop?: boolean }): void {
    this.emit('status', {
      team: this.team,
      linked: this.linked,
      state: this.state,
      robot: this.lastRobotStatus,
      lastStatusAgeMs: this.lastStatusAgeMs,
      ...(extra?.linkTimedOut ? { linkTimedOut: true } : {}),
      ...(extra?.wasEnabledBeforeDrop ? { wasEnabledBeforeDrop: true } : {}),
    } satisfies DsStatusEvent);
  }
}

function closeSocket(sock: dgram.Socket | null): Promise<void> {
  return new Promise((resolve) => {
    if (!sock) return resolve();
    sock.close(() => resolve());
  });
}

/* ---- §10.14 协议后端抽象:LogicalDs → DsBackend 适配器（multi-DS 主循环唯一的协议出口） ---- */

/** roboRIO-2026 后端 id（Systemcore 触发后另开新 id,主循环按 id 换后端） */
export const ROBORIO_BACKEND_ID = 'roborio-2026';

/**
 * RoboRIO-2026 后端：把 N 个 LogicalDs 收在一个后端对象里。
 *
 * 实例集合在构造期由端点清单一次性确定——控制指令**绝不隐式新建实例**。
 * （旧骨架的 getOrCreate 会造出从未 start() 的实例：socket 为空 → sendHeartbeat 静默 return,
 *  急停/使能指令看似成功实则一个包都没发出去。安全路径上这种"沉默丢包"必须堵死。）
 */
export class RoboRioDsBackend implements DsBackend {
  readonly id = ROBORIO_BACKEND_ID;
  readonly platform = 'roborio' as const;

  private readonly instances: Map<number, LogicalDs>;
  private readonly listeners = new Set<(ev: DsStatusSnapshot) => void>();
  private started = false;

  constructor(configs: LogicalDsConfig[]) {
    this.instances = new Map();
    // 校验多机本地绑定端口冲突：允许单机使用 0.0.0.0 自动适配本机 IP，但禁止多机在同一端口碰撞或与 0.0.0.0 重叠
    const portOwners = new Map<number, Array<{ team: number; addr: string; kind: 'control' | 'status' }>>();
    const registerBind = (team: number, addr: string, port: number | null | undefined, kind: 'control' | 'status') => {
      if (port === null || port === undefined || port === 0) return;
      const list = portOwners.get(port) ?? [];
      for (const prev of list) {
        if (prev.team === team && prev.addr === addr && prev.kind !== kind) continue; // 同机共享端口
        if (prev.addr === addr || prev.addr === '0.0.0.0' || addr === '0.0.0.0') {
          throw new Error(
            `DS 端点本地绑定端口冲突：队号 ${prev.team} (${prev.addr}:${port}) 与队号 ${team} (${addr}:${port}) 重叠；` +
              `0.0.0.0 仅适用于单机自动绑定，多机同用 1110/1150 时每台必须指定不同的 localAddress`,
          );
        }
      }
      list.push({ team, addr, kind });
      portOwners.set(port, list);
    };

    for (const config of configs) {
      if (this.instances.has(config.team)) {
        throw new Error(`DS 端点清单队号重复：${config.team}`);
      }
      const ctrlPort = config.controlPort ?? 1110;
      const statPort = config.statusPort === undefined ? 1150 : config.statusPort;
      registerBind(config.team, config.localAddress, ctrlPort, 'control');
      if (statPort !== null) registerBind(config.team, config.localAddress, statPort, 'status');
      const ds = new LogicalDs(config);
      ds.on('status', (ev: DsStatusEvent) => {
        const snap: DsStatusSnapshot = {
          team: ev.team,
          state: ev.state,
          linked: ev.linked,
          batteryVolts: ds.batteryVolts,
          lastStatusAgeMs: ev.lastStatusAgeMs,
          robotEstopEcho: ds.robotEstopEcho,
          rebootRioPending: ds.isRebootRioPending,
          ...(ev.linkTimedOut ? { linkTimedOut: true } : {}),
          ...(ev.wasEnabledBeforeDrop ? { wasEnabledBeforeDrop: true } : {}),
        };
        for (const fn of this.listeners) fn(snap);
      });
      this.instances.set(config.team, ds);
    }
    if (this.instances.size === 0) throw new Error('DS 端点清单为空——至少需要一台机器人');
  }

  get teams(): number[] {
    return [...this.instances.keys()];
  }

  async start(): Promise<void> {
    if (this.started) return; // 幂等：绝不重复 bind 端口
    for (const ds of this.instances.values()) await ds.start();
    this.started = true;
  }

  async stop(): Promise<void> {
    for (const ds of this.instances.values()) await ds.stop();
    this.started = false;
  }

  /** 指令路由:队号不归本后端管 → 显式告警并忽略（不建实例、不静默） */
  private route(team: number, op: string): LogicalDs | null {
    const ds = this.instances.get(team);
    if (!ds) {
      console.warn(`[multi-ds] ${this.id} 后端不持有队号 ${team},忽略 ${op}（检查端点清单/--config）`);
      return null;
    }
    return ds;
  }

  setEnabled(team: number, enabled: boolean): void {
    const ds = this.route(team, enabled ? 'enable' : 'disable');
    if (!ds) return;
    if (enabled) ds.enableAutonomous();
    else ds.disable();
  }

  estop(team: number): void {
    this.route(team, 'estop')?.estop();
  }

  clearEstop(team: number): void {
    this.route(team, 'clearEstop')?.clearEstop();
  }

  rebootRio(team: number): void {
    this.route(team, 'rebootRio')?.rebootRio();
  }

  snapshot(team: number): DsSnapshot | null {
    const ds = this.instances.get(team);
    if (!ds) return null;
    return {
      state: ds.currentState,
      linked: ds.isLinked,
      batteryVolts: ds.batteryVolts,
      lastStatusAgeMs: ds.lastStatusAgeMs,
      robotEstopEcho: ds.robotEstopEcho,
      rebootRioPending: ds.isRebootRioPending,
    };
  }

  onStatus(listener: (ev: DsStatusSnapshot) => void): void {
    this.listeners.add(listener);
  }
}

/** 创建并注册 roboRIO 后端（注册表 = 主循环取后端的唯一入口） */
export function createRoboRioBackend(configs: LogicalDsConfig[]): DsBackend {
  const backend = new RoboRioDsBackend(configs);
  registerBackend(backend);
  return backend;
}
