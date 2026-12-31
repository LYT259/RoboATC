/**
 * multi-ds 最坏工况自动化安全测试（§10.10 / §10.26 / README 安全检查单）。
 *
 * 覆盖：
 *  1. 协议包与配置层 fail-closed（estop 压低 enable/restartCode、CIDR/令牌/宽限期校验）；
 *  2. 局域网多机位只读订阅（导演组/后台/监看端）与单主控分工（越权拒绝、重复主控拒绝）；
 *  3. 多终端并发一键全场急停（含与主控 enableAll 竞态、携带 selectedTeam、重复连击不复位）；
 *  4. 可选单机停止与全场急停严格隔离 + 急停绝不触发自动续行（含清急停后仍阻断）；
 *  5. 监看端突然断联/静默超时、主控端突然断联/静默冻结（监看心跳绝不刷新主控宽限期、无主控急停）；
 *  6. 真实 UDP 抖动/丢包/单向断链/垃圾包下的 fail-closed 行为（可注入种子 PRNG，恢复后不自启）；
 *  7. CLI 入口安全参数硬校验（宽限期不可关闭、空令牌拒绝）。
 *
 * 全部使用临时端口（port: 0）与进程内 mock UDP 端点，不占用 5899/15801，运行后彻底释放所有 socket 与定时器。
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import { WebSocket } from 'ws';
import {
  CONTROL_ENABLED,
  CONTROL_ESTOP,
  CONTROL_MODE_MASK,
  REQUEST_REBOOT_RIO,
  REQUEST_RESTART_CODE,
  STATUS_ENABLED,
  STATUS_ESTOP,
  STATUS_MODE_MASK,
  TRACE_AUTONOMOUS,
  TRACE_DISABLED,
  TRACE_IS_ROBORIO,
  TRACE_ROBOT_CODE,
  encodeControlPacket,
} from './packet.ts';
import {
  LAN_MONITOR_PROTOCOL_VERSION,
  validateLanClientMessage,
  validateLanServerMessage,
  type LanMonitorSnapshot,
  type LanServerMessage,
} from '@roboatc/show-protocol';
import { LogicalDs, RoboRioDsBackend } from './logical-ds.ts';
import { MultiDsHub, isLanAddressAllowed, verifyPairingToken } from './lan-hub.ts';
import type { HubOutboundMessage, HubSnapshot } from './hub-types.ts';

const HERE = dirname(fileURLToPath(import.meta.url));

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(pred: () => boolean, timeoutMs = 2000, intervalMs = 15): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (pred()) return;
    await sleep(intervalMs);
  }
  assert.fail(`waitUntil 超时（${timeoutMs}ms）`);
}

/** 可注入种子的确定性伪随机数（Mulberry32），满足“含随机性路径必须可注入种子” */
function createSeededRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 轻量真实 UDP 模拟机器人 DS 端点（忠实复现 roboRIO 2026 状态机与 500ms 看门狗） */
class MockRobotDsEndpoint {
  private socket: dgram.Socket | null = null;
  private watchdogTimer: NodeJS.Timeout | null = null;
  private lastControlMs = 0;
  private linkedVal = false;
  private cmdEnabled = false;
  private estopLatched = false;
  private batteryVoltsVal: number;
  private readonly watchdogMs: number;
  readonly receivedPackets: Array<{ seq: number; enabled: boolean; estop: boolean; restartCode: boolean; rebootRio: boolean }> = [];

  constructor(options?: { batteryVolts?: number; watchdogMs?: number }) {
    this.batteryVoltsVal = options?.batteryVolts ?? 12.4;
    this.watchdogMs = options?.watchdogMs ?? 350;
  }

  get port(): number {
    if (!this.socket) throw new Error('MockRobotDsEndpoint 未启动');
    return this.socket.address().port;
  }

  get linked(): boolean {
    return this.linkedVal;
  }

  get enabled(): boolean {
    return this.linkedVal && this.cmdEnabled && !this.estopLatched;
  }

  get estopped(): boolean {
    return this.estopLatched;
  }

  setBatteryVolts(v: number): void {
    this.batteryVoltsVal = v;
  }

  async start(): Promise<void> {
    const sock = dgram.createSocket('udp4');
    sock.bind(0, '127.0.0.1');
    await new Promise<void>((resolve, reject) => {
      sock.once('listening', resolve);
      sock.once('error', reject);
    });
    sock.on('message', (buf, rinfo) => {
      if (buf.length < 6 || buf.readUInt8(2) !== 0x01) return;
      this.lastControlMs = performance.now();
      this.linkedVal = true;
      const seq = buf.readUInt16BE(0);
      const control = buf.readUInt8(3);
      const request = buf.readUInt8(4);
      const estop = (control & CONTROL_ESTOP) !== 0;
      const enabledBit = (control & CONTROL_ENABLED) !== 0;
      const restartCode = (request & REQUEST_RESTART_CODE) !== 0;
      const rebootRio = (request & REQUEST_REBOOT_RIO) !== 0;
      const mode = (control & CONTROL_MODE_MASK) as 0 | 1 | 2;
      this.receivedPackets.push({ seq, enabled: enabledBit, estop, restartCode, rebootRio });
      if (this.receivedPackets.length > 500) this.receivedPackets.shift();

      if (estop) {
        this.estopLatched = true;
        this.cmdEnabled = false;
      } else if (rebootRio) {
        this.estopLatched = false;
        this.cmdEnabled = false;
      } else {
        if (restartCode) this.estopLatched = false;
        this.cmdEnabled = enabledBit && mode === 2;
      }

      const effEnabled = this.cmdEnabled && !this.estopLatched;
      const status =
        (this.estopLatched ? STATUS_ESTOP : 0) |
        (mode & STATUS_MODE_MASK) |
        (effEnabled ? STATUS_ENABLED : 0);
      const trace =
        TRACE_ROBOT_CODE |
        TRACE_IS_ROBORIO |
        TRACE_AUTONOMOUS |
        (effEnabled ? 0 : TRACE_DISABLED);
      const out = Buffer.allocUnsafe(8);
      out.writeUInt16BE(seq, 0);
      out.writeUInt8(0x01, 2);
      out.writeUInt8(status, 3);
      out.writeUInt8(trace, 4);
      const whole = Math.floor(this.batteryVoltsVal);
      const rawBat = whole * 256 + Math.round((this.batteryVoltsVal - whole) * 256);
      out.writeUInt16BE(rawBat, 5);
      out.writeUInt8(0x00, 7);
      sock.send(out, rinfo.port, rinfo.address);
    });
    this.socket = sock;
    this.watchdogTimer = setInterval(() => {
      if (this.linkedVal && performance.now() - this.lastControlMs > this.watchdogMs) {
        this.linkedVal = false;
        this.cmdEnabled = false;
      }
    }, 30);
  }

  async stop(): Promise<void> {
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    this.watchdogTimer = null;
    const sock = this.socket;
    this.socket = null;
    if (sock) {
      await new Promise<void>((resolve) => sock.close(() => resolve()));
    }
  }
}

/** 真实 UDP 故障注入代理：支持可种子化丢包、延迟抖动、双向断网、单向丢状态包与垃圾包注入 */
class UdpJitterProxy {
  private dsFacing: dgram.Socket | null = null;
  private robotFacing: dgram.Socket | null = null;
  private lastDsPeer: { address: string; port: number } | null = null;
  private readonly targetPort: number;
  private readonly rng: () => number;
  private readonly pendingTimers = new Set<NodeJS.Timeout>();

  blackout = false;
  dropStatusOnly = false;
  dropRate = 0;
  minJitterMs = 0;
  maxJitterMs = 0;
  readonly forwardedControlPackets: Array<{ enabled: boolean; estop: boolean }> = [];

  constructor(targetPort: number, seed: number) {
    this.targetPort = targetPort;
    this.rng = createSeededRng(seed);
  }

  get listenPort(): number {
    if (!this.dsFacing) throw new Error('UdpJitterProxy 未启动');
    return this.dsFacing.address().port;
  }

  async start(): Promise<void> {
    const dsSock = dgram.createSocket('udp4');
    const robotSock = dgram.createSocket('udp4');
    dsSock.bind(0, '127.0.0.1');
    robotSock.bind(0, '127.0.0.1');
    await Promise.all([
      new Promise<void>((resolve, reject) => {
        dsSock.once('listening', resolve);
        dsSock.once('error', reject);
      }),
      new Promise<void>((resolve, reject) => {
        robotSock.once('listening', resolve);
        robotSock.once('error', reject);
      }),
    ]);

    dsSock.on('message', (buf, rinfo) => {
      this.lastDsPeer = { address: rinfo.address, port: rinfo.port };
      if (buf.length >= 6) {
        const control = buf.readUInt8(3);
        this.forwardedControlPackets.push({
          enabled: (control & CONTROL_ENABLED) !== 0,
          estop: (control & CONTROL_ESTOP) !== 0,
        });
        if (this.forwardedControlPackets.length > 500) this.forwardedControlPackets.shift();
      }
      if (this.blackout) return;
      if (this.dropRate > 0 && this.rng() < this.dropRate) return;
      const delay = this.sampleDelay();
      this.schedule(delay, () => {
        if (this.robotFacing) {
          this.robotFacing.send(Buffer.from(buf), this.targetPort, '127.0.0.1');
        }
      });
    });

    robotSock.on('message', (buf) => {
      if (this.blackout || this.dropStatusOnly || !this.lastDsPeer) return;
      if (this.dropRate > 0 && this.rng() < this.dropRate) return;
      const peer = this.lastDsPeer;
      const delay = this.sampleDelay();
      this.schedule(delay, () => {
        if (this.dsFacing) {
          this.dsFacing.send(Buffer.from(buf), peer.port, peer.address);
        }
      });
    });

    this.dsFacing = dsSock;
    this.robotFacing = robotSock;
  }

  injectGarbageToDs(buf: Buffer): void {
    if (!this.dsFacing || !this.lastDsPeer) return;
    this.dsFacing.send(buf, this.lastDsPeer.port, this.lastDsPeer.address);
  }

  private sampleDelay(): number {
    if (this.maxJitterMs <= this.minJitterMs) return this.minJitterMs;
    return Math.round(this.minJitterMs + this.rng() * (this.maxJitterMs - this.minJitterMs));
  }

  private schedule(delayMs: number, fn: () => void): void {
    if (delayMs <= 0) {
      fn();
      return;
    }
    const t = setTimeout(() => {
      this.pendingTimers.delete(t);
      fn();
    }, delayMs);
    this.pendingTimers.add(t);
  }

  async stop(): Promise<void> {
    for (const t of this.pendingTimers) clearTimeout(t);
    this.pendingTimers.clear();
    const s1 = this.dsFacing;
    const s2 = this.robotFacing;
    this.dsFacing = null;
    this.robotFacing = null;
    await Promise.all([
      s1 ? new Promise<void>((r) => s1.close(() => r())) : Promise.resolve(),
      s2 ? new Promise<void>((r) => s2.close(() => r())) : Promise.resolve(),
    ]);
  }
}

/** 测试用 WS 客户端封装：记录全部收到消息并支持校验 5900 通道纯 LanServerMessage 契约 */
class TestWsClient {
  readonly ws: WebSocket;
  readonly messages: HubOutboundMessage[] = [];
  readonly lanProtocolViolations: string[] = [];
  closeCode: number | null = null;
  closed = false;

  constructor(url: string, headers?: Record<string, string>, enforceLanV1 = false) {
    this.ws = new WebSocket(url, headers ? { headers } : undefined);
    this.ws.on('message', (data) => {
      try {
        const parsed = JSON.parse(String(data)) as HubOutboundMessage;
        this.messages.push(parsed);
        if (enforceLanV1) {
          const errs = validateLanServerMessage(parsed);
          if (errs.length > 0) {
            this.lanProtocolViolations.push(`${JSON.stringify(parsed)} => ${errs.join('; ')}`);
          }
        }
      } catch {
        // 忽略
      }
    });
    this.ws.on('close', (code) => {
      this.closeCode = code;
      this.closed = true;
    });
  }

  async waitOpen(timeoutMs = 1500): Promise<void> {
    if (this.ws.readyState === WebSocket.OPEN) return;
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('WS 连接超时')), timeoutMs);
      this.ws.once('open', () => {
        clearTimeout(t);
        resolve();
      });
      this.ws.once('error', (err) => {
        clearTimeout(t);
        reject(err);
      });
    });
  }

  send(msg: Record<string, unknown>): void {
    this.ws.send(JSON.stringify(msg));
  }

  latestSnapshot(): HubSnapshot | null {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (m?.type === 'hubSnapshot') return m.snapshot;
      if (m?.type === 'welcome') return m.snapshot;
    }
    return null;
  }

  latestLanSnapshot(): LanMonitorSnapshot | null {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (m?.type === 'lan.snapshot') return m.snapshot;
    }
    return null;
  }

  async waitMessage<T extends HubOutboundMessage>(
    pred: (m: HubOutboundMessage) => m is T,
    timeoutMs = 1500,
    fromIndex = 0,
  ): Promise<T> {
    const deadline = performance.now() + timeoutMs;
    while (performance.now() < deadline) {
      for (let i = fromIndex; i < this.messages.length; i++) {
        const m = this.messages[i];
        if (m && pred(m)) return m;
      }
      await sleep(15);
    }
    assert.fail(`waitMessage 超时（${timeoutMs}ms），当前收到 ${this.messages.length} 条消息`);
  }

  async waitNextResult(command: string, fromIndex: number, timeoutMs = 1500): Promise<Extract<HubOutboundMessage, { type: 'commandResult' }>> {
    const deadline = performance.now() + timeoutMs;
    while (performance.now() < deadline) {
      for (let i = fromIndex; i < this.messages.length; i++) {
        const m = this.messages[i];
        if (m && m.type === 'commandResult' && m.command === command) return m;
      }
      await sleep(15);
    }
    assert.fail(`waitNextResult(${command}) 超时`);
  }

  async waitNextLanError(fromIndex: number, timeoutMs = 1500): Promise<Extract<LanServerMessage, { type: 'lan.error' }>> {
    return this.waitMessage(
      (m): m is Extract<LanServerMessage, { type: 'lan.error' }> => m.type === 'lan.error',
      timeoutMs,
      fromIndex,
    );
  }

  async close(): Promise<void> {
    if (this.closed) return;
    await new Promise<void>((resolve) => {
      this.ws.once('close', () => resolve());
      this.ws.close();
      setTimeout(resolve, 200);
    });
  }

  terminate(): void {
    try {
      this.ws.terminate();
    } catch {
      // 忽略
    }
  }
}

/** 搭建一套完整隔离的 3 车 + 后端 + MultiDsHub 测试环境 */
async function createTestFleet(options?: {
  teams?: number[];
  graceMs?: number;
  observerTimeoutMs?: number;
  enableSingleRobotStop?: boolean;
  allowLanMaster?: boolean;
  lanToken?: string;
  lanCidrs?: string[];
  linkTimeoutMs?: number;
  authTimeoutMs?: number;
}) {
  const teams = options?.teams ?? [9001, 9002, 9003];
  const robots = new Map<number, MockRobotDsEndpoint>();
  for (const team of teams) {
    const ep = new MockRobotDsEndpoint({ batteryVolts: 12.5 });
    await ep.start();
    robots.set(team, ep);
  }

  const backend = new RoboRioDsBackend(
    teams.map((team) => ({
      team,
      localAddress: '127.0.0.1',
      robotAddress: '127.0.0.1',
      controlPort: 0,
      robotPort: robots.get(team)!.port,
      statusPort: null,
      linkTimeoutMs: options?.linkTimeoutMs ?? 400,
    })),
  );
  await backend.start();

  const token = options?.lanToken ?? 'stage-switch-secret-2026';
  const hub = new MultiDsHub(backend, {
    controlHost: '127.0.0.1',
    controlPort: 0,
    graceMs: options?.graceMs ?? 400,
    observerTimeoutMs: options?.observerTimeoutMs ?? 600,
    statusIntervalMs: 50,
    enableSingleRobotStop: options?.enableSingleRobotStop ?? false,
    lan: {
      host: '127.0.0.1',
      port: 0,
      token,
      allowedCidrs: options?.lanCidrs ?? ['127.0.0.0/8'],
      allowLanMaster: options?.allowLanMaster ?? false,
      authTimeoutMs: options?.authTimeoutMs ?? 400,
    },
  });
  await hub.start();

  // 等待全部机器人 DS 链路就绪
  await waitUntil(() => teams.every((t) => backend.snapshot(t)?.linked === true), 2000);

  const clients: TestWsClient[] = [];
  const track = (c: TestWsClient): TestWsClient => {
    clients.push(c);
    return c;
  };

  const cleanup = async (): Promise<void> => {
    for (const c of clients) c.terminate();
    await hub.stop();
    await backend.stop();
    for (const ep of robots.values()) await ep.stop();
  };

  return {
    teams,
    robots,
    backend,
    hub,
    token,
    localUrl: `ws://127.0.0.1:${hub.boundControlPort}`,
    lanUrl: `ws://127.0.0.1:${hub.boundLanPort}`,
    track,
    cleanup,
  };
}

describe('multi-ds 安全与局域网多机位中枢最坏工况测试', () => {
  it('1) 传输包层与配置参数 fail-closed（estop 压低使能/复位、CIDR 与令牌硬门禁）', () => {
    const pkt = encodeControlPacket({
      seq: 42,
      enabled: true,
      mode: 2,
      estop: true,
      rebootRio: false,
      restartCode: true,
    });
    const control = pkt.readUInt8(3);
    const request = pkt.readUInt8(4);
    assert.equal((control & CONTROL_ESTOP) !== 0, true, 'estop 位必须置位');
    assert.equal((control & CONTROL_ENABLED) !== 0, false, 'estop 置位时绝不允许置位 ENABLED');
    assert.equal((request & REQUEST_RESTART_CODE) !== 0, false, 'estop 置位时绝不允许同包发送 RESTART_CODE');

    // CIDR 局域网约束校验
    assert.equal(isLanAddressAllowed('192.168.10.21'), true);
    assert.equal(isLanAddressAllowed('::ffff:192.168.10.22'), true);
    assert.equal(isLanAddressAllowed('10.12.34.5'), true);
    assert.equal(isLanAddressAllowed('169.254.12.34'), true);
    assert.equal(isLanAddressAllowed('127.0.0.1'), true);
    assert.equal(isLanAddressAllowed('::1'), true);
    assert.equal(isLanAddressAllowed('8.8.8.8'), false, '公网 IP 默认拒绝');
    assert.equal(isLanAddressAllowed('203.0.113.10'), false, '公网 IP 默认拒绝');
    assert.equal(isLanAddressAllowed('192.168.10.55', ['192.168.10.0/24']), true);
    assert.equal(isLanAddressAllowed('192.168.11.55', ['192.168.10.0/24']), false, '跨子网 IP 必须被自定义交换机 CIDR 拒绝');

    // 常量时间配对令牌校验
    assert.equal(verifyPairingToken('abc-123', 'abc-123'), true);
    assert.equal(verifyPairingToken('abc-123', 'abc-124'), false);
    assert.equal(verifyPairingToken('abc-123', ''), false);
    assert.equal(verifyPairingToken('', ''), false);

    // 构造器安全参数校验（宽限期不可关闭、空令牌拒绝、非法 CIDR 拒绝）
    const dummyBackend = {
      id: 'dummy',
      platform: 'roborio' as const,
      teams: [9001],
      start: async () => {},
      stop: async () => {},
      setEnabled: () => {},
      estop: () => {},
      clearEstop: () => {},
      snapshot: () => ({ state: 'disabled' as const, linked: false, batteryVolts: 0 }),
      onStatus: () => {},
    };
    assert.throws(() => new MultiDsHub(dummyBackend, { graceMs: 0 }));
    assert.throws(() => new MultiDsHub(dummyBackend, { graceMs: 100 }));
    assert.throws(() => new MultiDsHub(dummyBackend, { graceMs: Number.NaN }));
    assert.throws(() => new MultiDsHub(dummyBackend, { lan: { host: '127.0.0.1', token: '   ' } }));
    assert.throws(() => new MultiDsHub(dummyBackend, { lan: { host: '127.0.0.1', token: 'ok', allowedCidrs: ['999.0.0.1/24'] } }));
  });

  it('2) 局域网多机位只读订阅（导演组/后台/监看）+ 单主控分工与鉴权防越权', async () => {
    const env = await createTestFleet();
    try {
      // 2.1 健康检查端点不泄漏令牌
      const healthRes = await fetch(`http://127.0.0.1:${env.hub.boundLanPort}/health`);
      assert.equal(healthRes.status, 200);
      const healthText = await healthRes.text();
      assert.equal(healthText.includes(env.token), false, '/health 绝不可泄漏配对令牌');
      const healthJson = JSON.parse(healthText) as { ok: boolean; teamCount: number };
      assert.equal(healthJson.ok, true);
      assert.equal(healthJson.teamCount, 3);

      // 2.2 拒绝错误令牌（握手头拒绝）、恶意 Origin、无认证超时
      await assert.rejects(async () => {
        const bad = env.track(new TestWsClient(env.lanUrl, { authorization: 'Bearer wrong-token' }));
        await bad.waitOpen(500);
      }, '错误令牌必须在 HTTP 升级阶段直接拒连');

      await assert.rejects(async () => {
        const badOrigin = env.track(
          new TestWsClient(`${env.lanUrl}?role=director&token=${env.token}`, { origin: 'https://evil.example.com' }),
        );
        await badOrigin.waitOpen(500);
      }, '非局域网外部 Origin 必须拒绝');

      const unauth = env.track(new TestWsClient(env.lanUrl));
      await unauth.waitOpen();
      unauth.send({ type: 'enableAll' });
      await waitUntil(() => unauth.closed && unauth.closeCode === 4401);

      // 2.2b 静默不发 hello 的局域网连接 → authTimeoutMs 后自动踢断（4401）
      const silentUnauth = env.track(new TestWsClient(env.lanUrl));
      await silentUnauth.waitOpen();
      await waitUntil(() => silentUnauth.closed && silentUnauth.closeCode === 4401, 1500);

      // 2.2c 畸形 JSON / 非对象消息不得崩溃中枢，且 5900 仅返回合法 LanServerMessage
      const probeMal = env.track(
        new TestWsClient(`${env.lanUrl}?role=observer&terminalId=obs-mal&token=${env.token}`, undefined, true),
      );
      await probeMal.waitOpen();
      await probeMal.waitMessage((m): m is Extract<LanServerMessage, { type: 'lan.welcome' }> => m.type === 'lan.welcome');
      const malIdx = probeMal.messages.length;
      probeMal.ws.send('{broken-json');
      probeMal.ws.send('[1,2,3]');
      const malRes = await probeMal.waitNextLanError(malIdx);
      assert.equal(malRes.code, 'INVALID_PAYLOAD');
      assert.deepEqual(probeMal.lanProtocolViolations, []);
      await probeMal.close();

      // 2.3 局域网端尝试以 master 接入（lan.hello）→ 收到 authState=rejected 的 lan.welcome 并关闭 4403
      const lanMasterAttempt = env.track(new TestWsClient(env.lanUrl, undefined, true));
      await lanMasterAttempt.waitOpen();
      lanMasterAttempt.send({
        type: 'lan.hello',
        protocolVersion: LAN_MONITOR_PROTOCOL_VERSION,
        terminal: { terminalId: 'rogue-lan-master', displayName: '非法主控', role: 'master' },
        pairingToken: env.token,
      });
      const rejWelcome = await lanMasterAttempt.waitMessage(
        (m): m is Extract<LanServerMessage, { type: 'lan.welcome' }> => m.type === 'lan.welcome',
      );
      assert.equal(rejWelcome.authState, 'rejected');
      await waitUntil(() => lanMasterAttempt.closed && lanMasterAttempt.closeCode === 4403);
      assert.deepEqual(lanMasterAttempt.lanProtocolViolations, []);

      // 2.4 本机主控以传统无 hello 模式接入（验证 100% 向后兼容 useMultiDs.ts）
      const master = env.track(new TestWsClient(env.localUrl));
      await master.waitOpen();
      master.send({ type: 'uiPing' });
      await master.waitMessage((m): m is Extract<HubOutboundMessage, { type: 'welcome' }> => m.type === 'welcome');

      // 2.5 第二个本机主控尝试接入 → 被拒并触发重复主控告警
      const dupMaster = env.track(new TestWsClient(env.localUrl));
      await dupMaster.waitOpen();
      dupMaster.send({ type: 'hello', role: 'master', terminalId: 'second-master' });
      await waitUntil(() => dupMaster.closed && dupMaster.closeCode === 4409);

      // 2.6 导演组（lan.hello 认证）、后台（Header + Query 零 RTT 认证）与备机（standby 角色）接入只读订阅
      const director = env.track(new TestWsClient(env.lanUrl, undefined, true));
      await director.waitOpen();
      const dirHello = {
        type: 'lan.hello' as const,
        protocolVersion: LAN_MONITOR_PROTOCOL_VERSION,
        terminal: { terminalId: 'dir-main', displayName: '导演台主屏', role: 'director' as const },
        pairingToken: env.token,
      };
      assert.deepEqual(validateLanClientMessage(dirHello), []);
      director.send(dirHello);
      const dirWelcome = await director.waitMessage(
        (m): m is Extract<LanServerMessage, { type: 'lan.welcome' }> => m.type === 'lan.welcome',
      );
      assert.equal(dirWelcome.authState, 'authorized');
      assert.equal(dirWelcome.permissions.canReadTelemetry, true);
      assert.equal(dirWelcome.permissions.canTriggerGlobalEstop, true);
      assert.equal(dirWelcome.permissions.canControlFleet, false);
      assert.equal(dirWelcome.permissions.canClearEstop, false);

      // 导演端发 lan.heartbeat → 收到 lan.heartbeat.ack
      const hbMsg = {
        type: 'lan.heartbeat' as const,
        terminalId: 'dir-main',
        sentAtMs: Date.now(),
        seq: 7,
      };
      assert.deepEqual(validateLanClientMessage(hbMsg), []);
      director.send(hbMsg);
      const hbAck = await director.waitMessage(
        (m): m is Extract<LanServerMessage, { type: 'lan.heartbeat.ack' }> =>
          m.type === 'lan.heartbeat.ack' && m.seq === 7,
      );
      assert.equal(hbAck.terminalId, 'dir-main');

      const backstage = env.track(
        new TestWsClient(
          `${env.lanUrl}?role=backstage&terminalId=bs-left&label=后台左侧`,
          { 'x-roboatc-token': env.token },
          true,
        ),
      );
      await backstage.waitOpen();
      const bsWelcome = await backstage.waitMessage(
        (m): m is Extract<LanServerMessage, { type: 'lan.welcome' }> => m.type === 'lan.welcome',
      );
      assert.equal(bsWelcome.authState, 'authorized');
      assert.equal(bsWelcome.permissions.canControlFleet, false);
      assert.equal(bsWelcome.permissions.canTriggerGlobalEstop, true);

      // standby 角色通过 lan.hello 接入只读订阅
      const standby = env.track(new TestWsClient(env.lanUrl, undefined, true));
      await standby.waitOpen();
      standby.send({
        type: 'lan.hello',
        protocolVersion: LAN_MONITOR_PROTOCOL_VERSION,
        terminal: { terminalId: 'sb-1', displayName: '备机监看', role: 'standby' },
        pairingToken: env.token,
      });
      const sbWelcome = await standby.waitMessage(
        (m): m is Extract<LanServerMessage, { type: 'lan.welcome' }> => m.type === 'lan.welcome',
      );
      assert.equal(sbWelcome.authState, 'authorized');
      assert.equal(sbWelcome.permissions.canTriggerGlobalEstop, true);
      assert.equal(sbWelcome.permissions.canControlFleet, false);

      // 2.7 主控发布演出任务进度、单机状态（含 entry-exit 分区）与自定义告警 → 导演组/后台/备机实时只读同步
      master.send({
        type: 'publishProgress',
        progress: {
          showId: 'spring-gala-2027',
          showName: '2027 春季舞台首演',
          phase: 'running',
          segmentIndex: 2,
          segmentCount: 5,
          segmentName: '圆弧交叉编队',
          showTimeSec: 42.5,
          durationSec: 120,
          overallProgress: 0.35,
          ladderLevel: 'P2',
          dryTestLocked: false,
        },
        robots: [
          {
            team: 9001,
            showState: 'running',
            currentTaskId: 'task-yolo-3',
            currentTask: 'YOLO 捡球 #3',
            taskStatus: 'running',
            taskProgress: 0.6,
            zone: 'performance',
          },
          {
            team: 9002,
            showState: 'held',
            currentTaskId: 'task-yield-2',
            currentTask: '交叉点等待让行',
            taskStatus: 'waiting_yield',
            taskProgress: 0.4,
            zone: 'interaction',
          },
          {
            team: 9003,
            showState: 'idle',
            currentTaskId: 'task-stage-3',
            currentTask: '进退场待命',
            taskStatus: 'idle',
            taskProgress: 0,
            zone: 'entry-exit',
          },
        ],
      });
      master.send({
        type: 'publishAlert',
        alert: { id: 'conflict-1', severity: 'warning', message: '9001 与 9002 预计 2.2s 后交叉', team: 9002 },
      });

      // 主动请求一次 lan.snapshot.request 验证按需快照
      standby.send({ type: 'lan.snapshot.request', terminalId: 'sb-1' });

      await waitUntil(() => {
        const ds = director.latestLanSnapshot();
        const bs = backstage.latestLanSnapshot();
        const sb = standby.latestLanSnapshot();
        return (
          ds?.progress.showId === 'spring-gala-2027' &&
          ds?.progress.ladderLevel === 'P2' &&
          bs?.progress.segmentName === '圆弧交叉编队' &&
          ds?.robots.find((r) => r.robot === 9001)?.currentTaskLabel === 'YOLO 捡球 #3' &&
          bs?.robots.find((r) => r.robot === 9002)?.currentZoneKind === 'interaction' &&
          sb?.robots.find((r) => r.robot === 9003)?.currentZoneKind === 'entry-exit' &&
          bs?.alerts.some((a) => a.active && a.message.includes('预计 2.2s 后交叉')) === true &&
          ds?.terminals.some((t) => t.role === 'standby') === true &&
          ds?.terminals.length === 4
        );
      });

      // 2.8 只读终端（含 director 与 standby）越权尝试全部返回 lan.error(FORBIDDEN) 且不改变任何机器人状态
      for (const forbiddenCmd of [
        { type: 'enable', team: 9001 },
        { type: 'enableAll' },
        { type: 'disable', team: 9001 },
        { type: 'disableAll' },
        { type: 'estop', team: 9001 },
        { type: 'clearEstop', team: 9001 },
        {
          type: 'lan.estop.clear',
          requestId: 'forbid-clr-1',
          sourceTerminalId: 'dir-main',
          sourceRole: 'master',
          confirmed: true,
          issuedAtMs: Date.now(),
        },
        { type: 'publishProgress', progress: { phase: 'running' } },
        { type: 'publishAlert', alert: { severity: 'critical', message: '伪造告警' } },
        { type: 'resumeAfterYield', team: 9002 },
        {
          type: 'lan.hello',
          protocolVersion: LAN_MONITOR_PROTOCOL_VERSION,
          terminal: { terminalId: 'escalate', displayName: 'Escalate', role: 'master' },
          pairingToken: env.token,
        },
      ] as Record<string, unknown>[]) {
        const idx = director.messages.length;
        director.send(forbiddenCmd);
        const res = await director.waitNextLanError(idx);
        assert.equal(res.code, 'FORBIDDEN', `只读终端执行 ${String(forbiddenCmd.type)} 必须被拒绝`);
      }

      const sbIdx = standby.messages.length;
      standby.send({ type: 'enableAll' });
      assert.equal((await standby.waitNextLanError(sbIdx)).code, 'FORBIDDEN', 'standby 禁止使能机队');

      for (const team of env.teams) {
        assert.equal(env.robots.get(team)!.enabled, false, '越权指令不得使能任何机器人');
      }
      assert.deepEqual(director.lanProtocolViolations, []);
      assert.deepEqual(backstage.lanProtocolViolations, []);
      assert.deepEqual(standby.lanProtocolViolations, []);
    } finally {
      await env.cleanup();
    }
  });

  it('3) 多终端并发一键全场急停（lan.estop.trigger）：无需选车/二次确认、忽略 selectedRobotIgnored、竞态压过 enableAll、连击绝不复位', async () => {
    const env = await createTestFleet();
    try {
      const master = env.track(new TestWsClient(`${env.localUrl}?role=master&terminalId=master-1&label=主控台`));
      const dir1 = env.track(
        new TestWsClient(`${env.lanUrl}?role=director&terminalId=dir-1&label=导演1&token=${env.token}`, undefined, true),
      );
      const dir2 = env.track(
        new TestWsClient(`${env.lanUrl}?role=director&terminalId=dir-2&label=导演2&token=${env.token}`, undefined, true),
      );
      const bs1 = env.track(
        new TestWsClient(`${env.lanUrl}?role=backstage&terminalId=bs-1&label=后台1&token=${env.token}`, undefined, true),
      );
      const bs2 = env.track(
        new TestWsClient(`${env.lanUrl}?role=backstage&terminalId=bs-2&label=后台2&token=${env.token}`, undefined, true),
      );
      const sb1 = env.track(
        new TestWsClient(`${env.lanUrl}?role=standby&terminalId=sb-1&label=备机安全员&token=${env.token}`, undefined, true),
      );

      await Promise.all([master, dir1, dir2, bs1, bs2, sb1].map((c) => c.waitOpen()));
      await master.waitMessage((m): m is Extract<HubOutboundMessage, { type: 'welcome' }> => m.type === 'welcome');
      await Promise.all(
        [dir1, dir2, bs1, bs2, sb1].map((c) =>
          c.waitMessage((m): m is Extract<LanServerMessage, { type: 'lan.welcome' }> => m.type === 'lan.welcome'),
        ),
      );

      // 非法 scope 的 lan.estop.trigger（如 scope='single'）必须被协议校验拒绝
      const badEstopIdx = dir1.messages.length;
      dir1.send({
        type: 'lan.estop.trigger',
        requestId: 'bad-scope-1',
        scope: 'single',
        sourceTerminalId: 'dir-1',
        sourceRole: 'director',
        triggeredAtMs: Date.now(),
      });
      assert.equal((await dir1.waitNextLanError(badEstopIdx)).code, 'INVALID_PAYLOAD');

      // 全队使能，确认真实 UDP 端点全部进入 enabled
      master.send({ type: 'enableAll' });
      await waitUntil(() => env.teams.every((t) => env.robots.get(t)!.enabled === true));

      const makeLanEstop = (
        requestId: string,
        sourceTerminalId: string,
        sourceRole: 'director' | 'backstage' | 'standby',
        extra?: { reason?: string; selectedRobotIgnored?: number },
      ) => ({
        type: 'lan.estop.trigger' as const,
        requestId,
        scope: 'all' as const,
        sourceTerminalId,
        sourceRole,
        triggeredAtMs: Date.now(),
        ...(extra ?? {}),
      });

      // 最坏并发：5 台局域网监看端（含 standby 与携带 selectedRobotIgnored 干扰）同时砸 lan.estop.trigger，主控同时发 enableAll 抢跑
      await Promise.all([
        Promise.resolve().then(() => master.send({ type: 'enableAll' })),
        Promise.resolve().then(() => dir1.send(makeLanEstop('req-dir1', 'dir-1', 'director'))),
        Promise.resolve().then(() =>
          bs1.send(makeLanEstop('req-bs1', 'bs-1', 'backstage', { selectedRobotIgnored: 9001 })),
        ),
        Promise.resolve().then(() =>
          dir2.send(makeLanEstop('req-dir2', 'dir-2', 'director', { reason: '道具倾倒' })),
        ),
        Promise.resolve().then(() => bs2.send(makeLanEstop('req-bs2', 'bs-2', 'backstage'))),
        Promise.resolve().then(() => sb1.send(makeLanEstop('req-sb1', 'sb-1', 'standby'))),
        Promise.resolve().then(() => master.send({ type: 'enable', team: 9002 })),
      ]);

      // 连续二次/多次重砸急停键，验证绝不会“再按一次就复位”
      for (let i = 0; i < 5; i++) {
        dir1.send(makeLanEstop(`req-repeat-d-${i}`, 'dir-1', 'director'));
        master.send({ type: 'estopAll' });
      }

      // 全部真实机器人 UDP 端点必须在短时间内硬停锁存
      await waitUntil(
        () => env.teams.every((t) => env.robots.get(t)!.estopped === true && env.robots.get(t)!.enabled === false),
        1000,
      );

      // 验证全部 5900 触发端均收到合法 lan.estop.ack 且审计计数 ≥ 15
      const acks = await Promise.all(
        [dir1, dir2, bs1, bs2, sb1].map((c) =>
          c.waitMessage((m): m is Extract<LanServerMessage, { type: 'lan.estop.ack' }> => m.type === 'lan.estop.ack'),
        ),
      );
      for (const ack of acks) {
        assert.equal(ack.scope, 'all');
        assert.equal(ack.accepted, true);
        assert.equal(ack.latched, true);
        assert.equal(ack.autoResumeAllowed, false);
        assert.deepEqual(ack.affectedTeams, [9001, 9002, 9003]);
      }

      await waitUntil(() => env.hub.getSnapshot().safety.estopTriggerCount >= 15);
      const snap = env.hub.getSnapshot();
      assert.equal(snap.safety.globalEstopActive, true);
      assert.equal(snap.safety.autoResumeBlocked, true);
      assert.deepEqual(snap.safety.estopLatchedTeams, [9001, 9002, 9003]);
      assert.equal(snap.progress.phase, 'estopped');
      assert.equal(
        snap.alerts.some((a) => a.code === 'GLOBAL_ESTOP_ACTIVE' && a.active && a.severity === 'critical'),
        true,
      );

      // 急停后：主控再发 enableAll / 未确认 clearEstopAll / 未确认 lan.estop.clear / 监看端发 lan.estop.clear 均被硬拒
      const mIdx1 = master.messages.length;
      master.send({ type: 'enableAll' });
      assert.equal((await master.waitNextResult('enableAll', mIdx1)).code, 'ESTOP_ACTIVE');

      const mIdx2 = master.messages.length;
      master.send({ type: 'clearEstopAll', confirmed: false });
      assert.equal((await master.waitNextResult('clearEstopAll', mIdx2)).code, 'CONFIRM_REQUIRED');

      const mIdx3 = master.messages.length;
      master.send({
        type: 'lan.estop.clear',
        requestId: 'clr-unconfirmed',
        sourceTerminalId: 'master-1',
        sourceRole: 'master',
        confirmed: false,
        issuedAtMs: Date.now(),
      });
      assert.equal((await master.waitNextLanError(mIdx3)).code, 'CONFIRM_REQUIRED');

      const dIdx = dir1.messages.length;
      dir1.send({
        type: 'lan.estop.clear',
        requestId: 'clr-dir-forbid',
        sourceTerminalId: 'dir-1',
        sourceRole: 'master',
        confirmed: true,
        issuedAtMs: Date.now(),
      });
      assert.equal((await dir1.waitNextLanError(dIdx)).code, 'FORBIDDEN');

      // 全部机器人依然保持硬停锁存，且所有 5900 帧零契约违例
      for (const team of env.teams) {
        assert.equal(env.robots.get(team)!.estopped, true);
        assert.equal(env.robots.get(team)!.enabled, false);
      }
      for (const c of [dir1, dir2, bs1, bs2, sb1]) {
        assert.deepEqual(c.lanProtocolViolations, []);
      }
    } finally {
      await env.cleanup();
    }
  });

  it('4) 可选单机停止与全场急停严格隔离，且急停绝不触发自动续行', async () => {
    // 4A：默认关闭单机停止 → stopRobot 被拒，estopAll 始终可用
    const defaultEnv = await createTestFleet({ enableSingleRobotStop: false });
    try {
      const m = defaultEnv.track(new TestWsClient(`${defaultEnv.localUrl}?role=master&terminalId=m0`));
      await m.waitOpen();
      await m.waitMessage((msg): msg is Extract<HubOutboundMessage, { type: 'welcome' }> => msg.type === 'welcome');
      const idx = m.messages.length;
      m.send({ type: 'stopRobot', team: 9001 });
      const res = await m.waitNextResult('stopRobot', idx);
      assert.equal(res.ok, false);
      assert.equal(res.code, 'SINGLE_STOP_DISABLED');

      m.send({ type: 'estopAll' });
      await waitUntil(() => defaultEnv.teams.every((t) => defaultEnv.robots.get(t)!.estopped === true));
    } finally {
      await defaultEnv.cleanup();
    }

    // 4B：显式开启单机停止 → 验证严格隔离与急停阻断自动续行（含 lan.estop.clear confirmed: true）
    const env = await createTestFleet({ enableSingleRobotStop: true });
    try {
      const master = env.track(new TestWsClient(`${env.localUrl}?role=master&terminalId=m1`));
      const director = env.track(
        new TestWsClient(`${env.lanUrl}?role=director&terminalId=d1&token=${env.token}`, undefined, true),
      );
      await Promise.all([master.waitOpen(), director.waitOpen()]);
      await Promise.all([
        master.waitMessage((m): m is Extract<HubOutboundMessage, { type: 'welcome' }> => m.type === 'welcome'),
        director.waitMessage((m): m is Extract<LanServerMessage, { type: 'lan.welcome' }> => m.type === 'lan.welcome'),
      ]);

      master.send({ type: 'enableAll' });
      await waitUntil(() => env.teams.every((t) => env.robots.get(t)!.enabled === true));

      // 未知队号 / 缺队号单机停止必须被拒，绝不创建幽灵实例或扩大为全停
      let idx = master.messages.length;
      master.send({ type: 'stopRobot', team: 9999 });
      assert.equal((await master.waitNextResult('stopRobot', idx)).code, 'UNKNOWN_TEAM');
      assert.deepEqual(env.backend.teams, [9001, 9002, 9003]);

      idx = master.messages.length;
      master.send({ type: 'stopRobot' });
      assert.equal((await master.waitNextResult('stopRobot', idx)).code, 'INVALID_TEAM');

      // 只读导演端调用单机停止必须被拒
      const dIdx = director.messages.length;
      director.send({ type: 'stopRobot', team: 9002 });
      assert.equal((await director.waitNextLanError(dIdx)).code, 'FORBIDDEN');

      // 主控对 9002 执行单机停止：仅 9002 失能（非 estop），9001 与 9003 保持使能不受影响
      idx = master.messages.length;
      master.send({ type: 'stopRobot', team: 9002, reason: '吸球机构卡滞' });
      assert.equal((await master.waitNextResult('stopRobot', idx)).ok, true);
      await waitUntil(() => env.robots.get(9002)!.enabled === false);
      assert.equal(env.robots.get(9002)!.estopped, false, '单机停止不应触发全场急停或 estop 闩锁');
      assert.equal(env.robots.get(9001)!.enabled, true, '单机停止不得影响 9001');
      assert.equal(env.robots.get(9003)!.enabled, true, '单机停止不得影响 9003');
      assert.equal(env.hub.getSnapshot().safety.globalEstopActive, false);

      // 单机停止保持期：enable(9002) 被拒，enableAll 也跳过 9002
      idx = master.messages.length;
      master.send({ type: 'enable', team: 9002 });
      assert.equal((await master.waitNextResult('enable', idx)).code, 'SINGLE_STOP_ACTIVE');
      master.send({ type: 'enableAll' });
      await sleep(80);
      assert.equal(env.robots.get(9002)!.enabled, false, 'enableAll 不得绕过单机停止保持');

      // 正常让行自动续行：9001 可续行，9002 因单机停止被拒
      idx = master.messages.length;
      master.send({ type: 'resumeAfterYield', team: 9001 });
      assert.equal((await master.waitNextResult('resumeAfterYield', idx)).ok, true);
      idx = master.messages.length;
      master.send({ type: 'resumeAfterYield', team: 9002 });
      assert.equal((await master.waitNextResult('resumeAfterYield', idx)).code, 'SINGLE_STOP_ACTIVE');

      // 导演端经 lan.estop.trigger 触发全场急停 → 包括已单机停止的 9002 在内全队立即升级为 estopped
      director.send({
        type: 'lan.estop.trigger',
        requestId: 'dir-estop-4b',
        scope: 'all',
        sourceTerminalId: 'd1',
        sourceRole: 'director',
        triggeredAtMs: Date.now(),
      });
      await waitUntil(() => env.teams.every((t) => env.robots.get(t)!.estopped === true && env.robots.get(t)!.enabled === false));

      // clearSingleStop(9002) 与 disableAll 绝不解除急停
      idx = master.messages.length;
      master.send({ type: 'clearSingleStop', team: 9002 });
      assert.equal((await master.waitNextResult('clearSingleStop', idx)).ok, true);
      master.send({ type: 'disableAll' });
      await sleep(80);
      assert.equal(env.robots.get(9002)!.estopped, true, 'clearSingleStop 绝不得解除 estop');
      assert.equal(env.hub.getSnapshot().safety.globalEstopActive, true);

      // 仅清一台车的急停时，全局急停仍锁存，禁止使能该车
      idx = master.messages.length;
      master.send({ type: 'clearEstop', team: 9001 });
      assert.equal((await master.waitNextResult('clearEstop', idx)).ok, true);
      assert.equal(env.hub.getSnapshot().safety.globalEstopActive, true);
      idx = master.messages.length;
      master.send({ type: 'enable', team: 9001 });
      assert.equal((await master.waitNextResult('enable', idx)).code, 'ESTOP_ACTIVE');

      // 急停期间调用 resumeAfterYield → 硬拒 ESTOP_BLOCKS_AUTO_RESUME
      idx = master.messages.length;
      master.send({ type: 'resumeAfterYield', team: 9001 });
      assert.equal((await master.waitNextResult('resumeAfterYield', idx)).code, 'ESTOP_BLOCKS_AUTO_RESUME');

      // 主控显式确认 lan.estop.clear（confirmed: true）→ 全队仅回 disabled（绝不自动使能），且仍阻断自动续行
      idx = master.messages.length;
      master.send({
        type: 'lan.estop.clear',
        requestId: 'm1-clr-4b',
        sourceTerminalId: 'm1',
        sourceRole: 'master',
        confirmed: true,
        issuedAtMs: Date.now(),
      });
      assert.equal((await master.waitNextResult('lan.estop.clear', idx)).ok, true);
      await waitUntil(() => env.teams.every((t) => env.robots.get(t)!.estopped === false));
      for (const team of env.teams) {
        assert.equal(env.robots.get(team)!.enabled, false, 'lan.estop.clear 后绝不可自动使能');
      }
      assert.equal(env.hub.getSnapshot().safety.autoResumeBlocked, true);

      // 清急停后未人工重新使能前，自动续行仍必须硬阻断
      idx = master.messages.length;
      master.send({ type: 'resumeAfterYield', team: 9001 });
      assert.equal((await master.waitNextResult('resumeAfterYield', idx)).code, 'ESTOP_BLOCKS_AUTO_RESUME');

      // 仅手动使能 9001：9001 可恢复让行续行，9002 仍被急停自动续行封锁
      idx = master.messages.length;
      master.send({ type: 'enable', team: 9001 });
      assert.equal((await master.waitNextResult('enable', idx)).ok, true);
      await waitUntil(() => env.robots.get(9001)!.enabled === true);

      idx = master.messages.length;
      master.send({ type: 'resumeAfterYield', team: 9001 });
      assert.equal((await master.waitNextResult('resumeAfterYield', idx)).ok, true);

      idx = master.messages.length;
      master.send({ type: 'resumeAfterYield', team: 9002 });
      assert.equal((await master.waitNextResult('resumeAfterYield', idx)).code, 'ESTOP_BLOCKS_AUTO_RESUME');
      assert.deepEqual(director.lanProtocolViolations, []);
    } finally {
      await env.cleanup();
    }
  });

  it('5) 监看端突然断联与主控端突然断联/静默：监看 lan.heartbeat 绝不刷新主控宽限期，无主控时监看端仍可急停', async () => {
    const env = await createTestFleet({ graceMs: 320, observerTimeoutMs: 450 });
    try {
      const master = env.track(new TestWsClient(`${env.localUrl}?role=master&terminalId=master-1&label=主控`));
      const dir = env.track(
        new TestWsClient(`${env.lanUrl}?role=director&terminalId=dir-drop&label=导演台&token=${env.token}`, undefined, true),
      );
      const bs = env.track(
        new TestWsClient(`${env.lanUrl}?role=backstage&terminalId=bs-stay&label=后台&token=${env.token}`, undefined, true),
      );
      await Promise.all([master.waitOpen(), dir.waitOpen(), bs.waitOpen()]);
      await master.waitMessage((m): m is Extract<HubOutboundMessage, { type: 'welcome' }> => m.type === 'welcome');
      await Promise.all([
        dir.waitMessage((m): m is Extract<LanServerMessage, { type: 'lan.welcome' }> => m.type === 'lan.welcome'),
        bs.waitMessage((m): m is Extract<LanServerMessage, { type: 'lan.welcome' }> => m.type === 'lan.welcome'),
      ]);

      // 主控定时发 uiPing，先使能全队
      let sendMasterPing = true;
      const masterPingIv = setInterval(() => {
        if (sendMasterPing && master.ws.readyState === WebSocket.OPEN) {
          master.send({ type: 'uiPing' });
        }
      }, 80);

      // 后台定时发 lan.heartbeat 保持在线（故意用高频心跳验证其绝不会续命主控宽限期！）
      let bsHbSeq = 0;
      const bsPingIv = setInterval(() => {
        if (bs.ws.readyState === WebSocket.OPEN) {
          bs.send({ type: 'lan.heartbeat', terminalId: 'bs-stay', sentAtMs: Date.now(), seq: ++bsHbSeq });
        }
      }, 50);

      try {
        master.send({ type: 'enableAll' });
        await waitUntil(() => env.teams.every((t) => env.robots.get(t)!.enabled === true));

        // 5A：导演端突然断联（TCP terminate）→ 立即产生告警，但已使能车辆与主控不受干扰
        dir.terminate();
        await waitUntil(
          () =>
            env.hub
              .getSnapshot()
              .alerts.some((a) => a.code === 'TERMINAL_DISCONNECTED' && a.active && a.terminalId === 'dir-drop'),
          1000,
        );
        await sleep(120);
        for (const team of env.teams) {
          assert.equal(env.robots.get(team)!.enabled, true, '监看端断联不得中断正常演出的主控使能');
        }

        // 导演端重连后告警自动解除
        const dirRe = env.track(
          new TestWsClient(`${env.lanUrl}?role=director&terminalId=dir-drop&label=导演台&token=${env.token}`, undefined, true),
        );
        await dirRe.waitOpen();
        await dirRe.waitMessage((m): m is Extract<LanServerMessage, { type: 'lan.welcome' }> => m.type === 'lan.welcome');
        assert.equal(
          env.hub.getSnapshot().alerts.some((a) => a.id === 'hub:terminal-disconnected:dir-drop' && a.active),
          false,
        );

        // 5A-2：监看端静默半开挂死（TCP 不断但不回 pong / 不发心跳）→ 超过 observerTimeoutMs 强制清理并告警，且不干扰演出
        const silentObs = env.track(
          new TestWsClient(`${env.lanUrl}?role=observer&terminalId=obs-hang&label=静默侧幕&token=${env.token}`, undefined, true),
        );
        await silentObs.waitOpen();
        await silentObs.waitMessage((m): m is Extract<LanServerMessage, { type: 'lan.welcome' }> => m.type === 'lan.welcome');
        const rawSocket = (silentObs.ws as unknown as { _socket?: { pause?: () => void } })._socket;
        rawSocket?.pause?.();
        await waitUntil(
          () =>
            env.hub
              .getSnapshot()
              .alerts.some((a) => a.code === 'TERMINAL_DISCONNECTED' && a.active && a.terminalId === 'obs-hang'),
          1500,
        );
        for (const team of env.teams) {
          assert.equal(env.robots.get(team)!.enabled, true, '静默监看端超时清理不得中断主控使能');
        }

        // 5B：主控端突然断联（terminate），尽管后台每 50ms 持续发 lan.heartbeat，宽限期到后必须全部 fail-closed 失能
        sendMasterPing = false;
        master.terminate();

        // 后台应立即看到 master_link_lost 严重告警（lan-monitor.ts 规范告警码）
        await waitUntil(
          () =>
            bs.latestLanSnapshot()?.alerts.some((a) => a.code === 'master_link_lost' && a.active) === true,
          500,
        );

        // 等待超过 graceMs（320ms），确认全部机器人被强制失能（后台高频 lan.heartbeat 绝不续命主控宽限期！）
        await waitUntil(
          () =>
            env.teams.every((t) => env.robots.get(t)!.enabled === false) &&
            env.hub.getSnapshot().safety.masterGraceExpired === true,
          1200,
        );
        assert.equal(
          bs.latestLanSnapshot()?.alerts.some((a) => a.code === 'master_grace_expired' && a.active),
          true,
        );

        // 5C：主控重连后，机器人必须保持 disabled，绝不自动恢复使能
        const master2 = env.track(new TestWsClient(`${env.localUrl}?role=master&terminalId=master-2&label=新主控`));
        await master2.waitOpen();
        await master2.waitMessage((m): m is Extract<HubOutboundMessage, { type: 'welcome' }> => m.type === 'welcome');
        master2.send({ type: 'uiPing' });
        await sleep(120);
        for (const team of env.teams) {
          assert.equal(env.robots.get(team)!.enabled, false, '主控重连后绝不允许自动恢复使能');
        }

        // 5D：主控静默冻结（TCP 不断但停止发 uiPing）→ 宽限期到强制全队失能并踢掉僵尸主控
        master2.send({ type: 'enableAll' });
        await waitUntil(() => env.teams.every((t) => env.robots.get(t)!.enabled === true));
        await waitUntil(
          () =>
            env.teams.every((t) => env.robots.get(t)!.enabled === false) &&
            master2.closed === true &&
            env.hub.getSnapshot().safety.masterConnected === false,
          1500,
        );

        // 5E：主控再次连接使能后突然崩溃，宽限期尚未到期前，导演端一键 lan.estop.trigger 必须立刻硬停全队，且宽限期到期后不解除急停！
        const master3 = env.track(new TestWsClient(`${env.localUrl}?role=master&terminalId=master-3`));
        await master3.waitOpen();
        await master3.waitMessage((m): m is Extract<HubOutboundMessage, { type: 'welcome' }> => m.type === 'welcome');
        master3.send({ type: 'enableAll' });
        await waitUntil(() => env.teams.every((t) => env.robots.get(t)!.enabled === true));
        master3.terminate();
        await sleep(40); // 宽限期内且无主控
        dirRe.send({
          type: 'lan.estop.trigger',
          requestId: 'dir-estop-nomaster',
          scope: 'all',
          sourceTerminalId: 'dir-drop',
          sourceRole: 'director',
          triggeredAtMs: Date.now(),
          reason: '主控崩溃应急硬停',
        });
        await waitUntil(() => env.teams.every((t) => env.robots.get(t)!.estopped === true));
        // 等宽限期（320ms）超时触发 disableAll，验证 estop 闩锁未被解除
        await sleep(420);
        for (const team of env.teams) {
          assert.equal(env.robots.get(team)!.estopped, true, '主控宽限期 disableAll 绝不得解除急停闩锁');
          assert.equal(env.robots.get(team)!.enabled, false);
        }
        assert.deepEqual(bs.lanProtocolViolations, []);
        assert.deepEqual(dirRe.lanProtocolViolations, []);
      } finally {
        clearInterval(masterPingIv);
        clearInterval(bsPingIv);
      }
    } finally {
      await env.cleanup();
    }
  });

  it('6) 网络抖动、单向断链、高丢包与垃圾包下的 fail-closed 行为（真实 UDP 故障注入 + 固定种子）', async () => {
    const robot = new MockRobotDsEndpoint({ batteryVolts: 12.2, watchdogMs: 320 });
    await robot.start();
    const proxy = new UdpJitterProxy(robot.port, 20261231);
    await proxy.start();

    // 初始全黑断网：验证“未连不发使能”
    proxy.blackout = true;
    const backend = new RoboRioDsBackend([
      {
        team: 9001,
        localAddress: '127.0.0.1',
        robotAddress: '127.0.0.1',
        controlPort: 0,
        robotPort: proxy.listenPort,
        statusPort: null,
        heartbeatMs: 20,
        linkTimeoutMs: 260,
      },
    ]);
    await backend.start();
    const hub = new MultiDsHub(backend, {
      controlHost: '127.0.0.1',
      controlPort: 0,
      graceMs: 1000,
      statusIntervalMs: 40,
      lan: { host: '127.0.0.1', port: 0, token: 'jitter-token', allowedCidrs: ['127.0.0.0/8'] },
    });
    await hub.start();

    const master = new TestWsClient(`ws://127.0.0.1:${hub.boundControlPort}?role=master&terminalId=m-jitter`);
    const director = new TestWsClient(
      `ws://127.0.0.1:${hub.boundLanPort}?role=director&terminalId=d-jitter&token=jitter-token`,
      undefined,
      true,
    );
    try {
      await Promise.all([master.waitOpen(), director.waitOpen()]);
      await Promise.all([
        master.waitMessage((m): m is Extract<HubOutboundMessage, { type: 'welcome' }> => m.type === 'welcome'),
        director.waitMessage((m): m is Extract<LanServerMessage, { type: 'lan.welcome' }> => m.type === 'lan.welcome'),
      ]);

      // 6A：未连时下发 enable / enableAll → 必须被拒，线上绝不发出 CONTROL_ENABLED=1
      const idx0 = master.messages.length;
      master.send({ type: 'enable', team: 9001 });
      assert.equal((await master.waitNextResult('enable', idx0)).code, 'ROBOT_NOT_LINKED');
      master.send({ type: 'enableAll' });
      await sleep(100);
      assert.equal(backend.snapshot(9001)?.state, 'disabled');
      assert.equal(
        proxy.forwardedControlPackets.some((p) => p.enabled),
        false,
        '未建链期间绝不得在线上发送 ENABLED=1 控制包',
      );

      // 恢复网络 → 建链后依然必须保持 disabled（禁止延迟幽灵自启）
      proxy.blackout = false;
      await waitUntil(() => backend.snapshot(9001)?.linked === true, 1000);
      await sleep(120);
      assert.equal(backend.snapshot(9001)?.state, 'disabled');
      assert.equal(robot.enabled, false, '断网期下发的使能绝不得在恢复建链时自动生效');

      // 6B：轻度可容忍抖动（10~55ms 延迟 + 15% 随机丢包）→ 心跳维持、不误停
      master.send({ type: 'enable', team: 9001 });
      await waitUntil(() => robot.enabled === true, 1000);
      proxy.dropRate = 0.15;
      proxy.minJitterMs = 10;
      proxy.maxJitterMs = 55;
      await sleep(320);
      assert.equal(backend.snapshot(9001)?.linked, true, '轻度抖动在超时窗内链路应保持健康');
      assert.equal(robot.enabled, true);

      // 6C：严重单向抖动（状态包全丢 + 同时向 DS 注入损坏/错版本垃圾包）→ 必须超时 fail-closed
      proxy.dropRate = 0;
      proxy.minJitterMs = 0;
      proxy.maxJitterMs = 0;
      proxy.dropStatusOnly = true;
      const garbageIv = setInterval(() => {
        proxy.injectGarbageToDs(Buffer.from([0x00, 0x01, 0x02, 0x00, 0x00, 0x0c, 0x00, 0x00])); // commVersion=0x02 非法
        proxy.injectGarbageToDs(Buffer.from([0x00, 0x01, 0x01])); // 截断包
      }, 40);
      try {
        await waitUntil(
          () => backend.snapshot(9001)?.linked === false && backend.snapshot(9001)?.state === 'disabled',
          1000,
        );
        // DS 降级后发出的控制包立刻撤销 ENABLED 位，机器人端同步失能
        await waitUntil(() => robot.enabled === false, 600);
        // 导演端必须收到链路丢失与抖动 fail-closed 告警（映射为 lan-monitor 规范码 robot_link_lost）
        await waitUntil(
          () =>
            director.latestLanSnapshot()?.alerts.some(
              (a) => a.code === 'robot_link_lost' && a.active && a.message.includes('fail-closed'),
            ) === true,
          600,
        );
      } finally {
        clearInterval(garbageIv);
      }

      // 恢复网络 → 链路回正但绝不自动恢复使能（fail-closed）
      proxy.dropStatusOnly = false;
      await waitUntil(() => backend.snapshot(9001)?.linked === true, 1000);
      await sleep(200);
      assert.equal(backend.snapshot(9001)?.state, 'disabled');
      assert.equal(robot.enabled, false, '网络抖动恢复后绝不可自动复活使能');

      // 6D：高丢包（65% 丢包 + 35ms 抖动）下导演端经 lan.estop.trigger 触发全场急停 → 20ms 持续心跳仍能可靠打通硬停
      master.send({ type: 'enable', team: 9001 });
      await waitUntil(() => robot.enabled === true, 1000);
      proxy.dropRate = 0.65;
      proxy.minJitterMs = 10;
      proxy.maxJitterMs = 35;
      director.send({
        type: 'lan.estop.trigger',
        requestId: 'jitter-estop-1',
        scope: 'all',
        sourceTerminalId: 'd-jitter',
        sourceRole: 'director',
        triggeredAtMs: Date.now(),
        reason: '抖动下紧急硬停',
      });
      await waitUntil(() => robot.estopped === true && robot.enabled === false, 1200);

      // 6E：完全黑洞断网（100% 丢包）→ 机器人端独立看门狗在 ≤500ms 内失联保护
      proxy.dropRate = 0;
      proxy.minJitterMs = 0;
      proxy.maxJitterMs = 0;
      // 等抖动期残余在途包落定，再由主控显式清急停并等 DS 收到机器人 estop=false 回声确认
      await sleep(80);
      master.send({ type: 'clearEstopAll', confirmed: true });
      await waitUntil(
        () => robot.estopped === false && backend.snapshot(9001)?.robotEstopEcho === false,
        1000,
      );
      master.send({ type: 'enable', team: 9001 });
      await waitUntil(() => robot.enabled === true, 1000);

      proxy.blackout = true;
      await waitUntil(() => robot.enabled === false && robot.linked === false, 1000);

      // 6F：低电量告警实时推送（<11.5V warning / <11.0V critical）
      proxy.blackout = false;
      robot.setBatteryVolts(10.8);
      await waitUntil(
        () =>
          director.latestLanSnapshot()?.alerts.some(
            (a) => a.code === 'robot_battery_low' && a.active && a.severity === 'critical' && a.robot === 9001,
          ) === true,
        1000,
      );
      assert.deepEqual(director.lanProtocolViolations, []);
    } finally {
      master.terminate();
      director.terminate();
      await hub.stop();
      await backend.stop();
      await proxy.stop();
      await robot.stop();
    }
  });

  it('7) LogicalDs 独立 fail-closed：急停时 stop() 不撤销 estop 标志、clearEstop→estop 立即压低 restartCode', async () => {
    const robot = new MockRobotDsEndpoint({ batteryVolts: 12.6 });
    await robot.start();
    const ds = new LogicalDs({
      team: 9001,
      localAddress: '127.0.0.1',
      robotAddress: '127.0.0.1',
      controlPort: 0,
      robotPort: robot.port,
      statusPort: null,
      heartbeatMs: 20,
      linkTimeoutMs: 300,
    });
    try {
      await ds.start();
      assert.ok((ds.boundControlPort ?? 0) > 0);
      await waitUntil(() => ds.isLinked && robot.linked);

      ds.enableAutonomous();
      await waitUntil(() => robot.enabled);

      // estop → clearEstop → 立刻再次 estop：绝不可同时发出 estop 与 restartCode
      ds.estop();
      await waitUntil(() => robot.estopped);
      robot.receivedPackets.length = 0;
      ds.clearEstop();
      ds.estop();
      await sleep(80);
      const badCombo = robot.receivedPackets.some((p) => p.estop && p.restartCode);
      assert.equal(badCombo, false, 'estop 触发时必须立刻清除 pendingRestartCode');
      assert.equal(robot.estopped, true);

      // estop 态优雅关闭 stop() 也不应把最后一包降级为非 estop
      robot.receivedPackets.length = 0;
      await ds.stop();
      assert.equal(
        robot.receivedPackets.every((p) => p.estop === true && p.enabled === false),
        true,
        'estop 态下 stop() 发送的最后一包仍须维持 estop=true',
      );
    } finally {
      await ds.stop();
      await robot.stop();
    }
  });

  it('8) CLI 入口安全参数硬拦截（宽限期不可关闭、空局域网令牌拒绝）', () => {
    const mainPath = join(HERE, 'main.ts');
    const rGrace = spawnSync(process.execPath, [mainPath, '--grace-ms', '0'], { encoding: 'utf8' });
    assert.notEqual(rGrace.status, 0, '--grace-ms 0 必须退出失败');

    const rEmptyToken = spawnSync(
      process.execPath,
      [mainPath, '--lan-host', '127.0.0.1', '--lan-token', ''],
      { encoding: 'utf8' },
    );
    assert.notEqual(rEmptyToken.status, 0, '空 --lan-token 必须退出失败');
  });

  it('9) 独立进程端到端 + kill -9 看门狗：真实启动 main.ts（--lan-host + --enable-single-stop），SIGKILL 后 ≤1s 全队失能', async () => {
    const getFreeTcpPort = async (): Promise<number> =>
      new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.once('error', reject);
        srv.listen(0, '127.0.0.1', () => {
          const addr = srv.address();
          const port = typeof addr === 'object' && addr ? addr.port : 0;
          srv.close(() => resolve(port));
        });
      });

    const r1 = new MockRobotDsEndpoint({ batteryVolts: 12.5, watchdogMs: 500 });
    const r2 = new MockRobotDsEndpoint({ batteryVolts: 12.4, watchdogMs: 500 });
    await Promise.all([r1.start(), r2.start()]);
    const controlPort = await getFreeTcpPort();
    const lanPort = await getFreeTcpPort();
    const tmpDir = mkdtempSync(join(tmpdir(), 'roboatc-multids-e2e-'));
    const cfgPath = join(tmpDir, 'endpoints.json');
    writeFileSync(
      cfgPath,
      JSON.stringify({
        robots: [
          { team: 9101, localAddress: '127.0.0.1', robotAddress: '127.0.0.1', controlPort: 0, robotPort: r1.port, statusPort: null },
          { team: 9102, localAddress: '127.0.0.1', robotAddress: '127.0.0.1', controlPort: 0, robotPort: r2.port, statusPort: null },
        ],
      }),
    );

    const token = 'e2e-switch-token-2026';
    const child = spawn(
      process.execPath,
      [
        join(HERE, 'main.ts'),
        '--config',
        cfgPath,
        '--control-port',
        String(controlPort),
        '--lan-host',
        '127.0.0.1',
        '--lan-port',
        String(lanPort),
        '--lan-token',
        token,
        '--lan-cidr',
        '127.0.0.0/8',
        '--grace-ms',
        '1000',
        '--enable-single-stop',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );

    let ready = false;
    child.stdout?.on('data', (chunk: Buffer) => {
      if (String(chunk).includes('multi-DS 就绪')) ready = true;
    });

    let master: TestWsClient | null = null;
    let director: TestWsClient | null = null;
    try {
      await waitUntil(() => ready, 3000);
      await waitUntil(() => r1.linked && r2.linked, 2000);

      master = new TestWsClient(`ws://127.0.0.1:${controlPort}`);
      await master.waitOpen();
      master.send({ type: 'uiPing' });
      await master.waitMessage((msg): msg is Extract<HubOutboundMessage, { type: 'welcome' }> => msg.type === 'welcome');

      director = new TestWsClient(`ws://127.0.0.1:${lanPort}?role=director&terminalId=dir-e2e&token=${token}`, undefined, true);
      await director.waitOpen();
      await director.waitMessage((msg): msg is Extract<LanServerMessage, { type: 'lan.welcome' }> => msg.type === 'lan.welcome');

      // 使能两台机器人并通过局域网导演端验证只读订阅（lan.snapshot 符合 show-protocol）
      master.send({ type: 'enableAll' });
      await waitUntil(() => r1.enabled && r2.enabled, 1500);
      await waitUntil(
        () => director?.latestLanSnapshot()?.robots.every((rb) => rb.dsState === 'enabled' && rb.dsLinked) === true,
        1000,
      );
      assert.deepEqual(director.lanProtocolViolations, []);

      // kill -9 模拟进程崩溃：机器人端看门狗必须在 ≤1000ms 内全部切断使能
      const killAt = performance.now();
      child.kill('SIGKILL');
      await waitUntil(() => !r1.enabled && !r2.enabled && !r1.linked && !r2.linked, 1000);
      const cutoffMs = performance.now() - killAt;
      assert.ok(cutoffMs <= 1000, `kill -9 看门狗切断耗时 ${cutoffMs.toFixed(0)}ms 超过 1000ms 上限`);
    } finally {
      master?.terminate();
      director?.terminate();
      try {
        child.kill('SIGKILL');
      } catch {
        // 已退出
      }
      await Promise.all([r1.stop(), r2.stop()]);
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('10) 传输层与后端：0.0.0.0 单机绑定兼容、多机绑定冲突硬拒绝、rebootRio 受控兜底安全门控', async () => {
    // 10.1 报文层 fail-closed：rebootRio 置位时强制压低 enabled 与 restartCode；estop 置位时压低 rebootRio
    const rebootPkt = encodeControlPacket({
      seq: 10,
      enabled: true,
      mode: 2,
      estop: false,
      rebootRio: true,
      restartCode: true,
    });
    assert.equal(rebootPkt.readUInt8(3) & CONTROL_ENABLED, 0, 'rebootRio 包严禁携带 ENABLED 位');
    assert.equal(rebootPkt.readUInt8(4), REQUEST_REBOOT_RIO, 'rebootRio 包只能置位 REQUEST_REBOOT_RIO');

    const estopWinsPkt = encodeControlPacket({
      seq: 11,
      enabled: true,
      mode: 2,
      estop: true,
      rebootRio: true,
      restartCode: true,
    });
    assert.equal(estopWinsPkt.readUInt8(3) & CONTROL_ESTOP, CONTROL_ESTOP, 'estop 必须置位');
    assert.equal(estopWinsPkt.readUInt8(3) & CONTROL_ENABLED, 0, 'estop 必须压低 ENABLED');
    assert.equal(estopWinsPkt.readUInt8(4), 0, 'estop 必须压低 restartCode 与 rebootRio');

    // 10.2 多机 0.0.0.0 绑定端口碰撞必须在构造期硬拒绝
    assert.throws(
      () =>
        new RoboRioDsBackend([
          { team: 8810, localAddress: '0.0.0.0', robotAddress: '127.0.0.1', controlPort: 1110, robotPort: 1110, statusPort: 1150 },
          { team: 8811, localAddress: '10.88.11.5', robotAddress: '127.0.0.1', controlPort: 1110, robotPort: 1110, statusPort: 1150 },
        ]),
      /本地绑定端口冲突/,
      '0.0.0.0 与另一台机器人共享同一端口必须拒绝',
    );

    // 10.3 单机 0.0.0.0 通配绑定 + rebootRio 完整安全门控（只允许本机 5899 主控 confirmed:true，绝不自动使能/续行）
    const robot = new MockRobotDsEndpoint({ watchdogMs: 300 });
    await robot.start();
    const backend = new RoboRioDsBackend([
      {
        team: 8810,
        localAddress: '0.0.0.0',
        robotAddress: '127.0.0.1',
        controlPort: 0,
        robotPort: robot.port,
        statusPort: null,
        heartbeatMs: 20,
        linkTimeoutMs: 220,
      },
    ]);
    await backend.start();

    const token = 'bench-8810-reboot-token';
    const hub = new MultiDsHub(backend, {
      controlPort: 0,
      graceMs: 1000,
      lan: { host: '127.0.0.1', port: 0, token, allowedCidrs: ['127.0.0.0/8'] },
    });
    await hub.start();

    let master: TestWsClient | null = null;
    let director: TestWsClient | null = null;
    try {
      await waitUntil(() => backend.snapshot(8810)?.linked === true, 1500);

      master = new TestWsClient(`ws://127.0.0.1:${hub.boundControlPort}`);
      await master.waitOpen();
      master.send({ type: 'uiPing' });
      await master.waitMessage((m): m is Extract<HubOutboundMessage, { type: 'welcome' }> => m.type === 'welcome');

      director = new TestWsClient(
        `ws://127.0.0.1:${hub.boundLanPort}?role=director&terminalId=dir-reboot&token=${token}`,
        undefined,
        true,
      );
      await director.waitOpen();
      await director.waitMessage((m): m is Extract<LanServerMessage, { type: 'lan.welcome' }> => m.type === 'lan.welcome');

      // 导演只读终端尝试发 rebootRio 必须被拒绝
      director.send({ type: 'rebootRio', team: 8810, confirmed: true });
      const dirErr = await director.waitMessage((m): m is Extract<LanServerMessage, { type: 'lan.error' }> => m.type === 'lan.error');
      assert.ok(dirErr.code === 'INVALID_PAYLOAD' || dirErr.code === 'FORBIDDEN');

      // 主控未带 confirmed: true 必须拒绝
      master.send({ type: 'rebootRio', team: 8810 });
      const noConfirm = await master.waitMessage(
        (m): m is Extract<HubOutboundMessage, { type: 'commandResult' }> =>
          m.type === 'commandResult' && m.command === 'rebootRio',
      );
      assert.equal(noConfirm.ok, false);
      assert.equal(noConfirm.code, 'CONFIRM_REQUIRED');

      // 主控未知队号必须拒绝
      master.send({ type: 'rebootRio', team: 9999, confirmed: true });
      const unknownTeam = await master.waitMessage(
        (m): m is Extract<HubOutboundMessage, { type: 'commandResult' }> =>
          m.type === 'commandResult' && m.command === 'rebootRio' && m.code === 'UNKNOWN_TEAM',
      );
      assert.equal(unknownTeam.ok, false);

      // 先触发全场急停并核实锁存
      master.send({ type: 'estopAll', reason: 'test-reboot-fallback' });
      await waitUntil(() => robot.estopped, 1000);

      // 主控显式确认触发 rebootRio：必须发出 Request 0x08、enabled=0，期间拒绝使能、绝不放开自动续行
      robot.receivedPackets.length = 0;
      master.send({ type: 'rebootRio', team: 8810, confirmed: true });
      const okRes = await master.waitMessage(
        (m): m is Extract<HubOutboundMessage, { type: 'commandResult' }> =>
          m.type === 'commandResult' && m.command === 'rebootRio' && m.ok === true,
      );
      assert.equal(okRes.team, 8810);
      await waitUntil(() => robot.receivedPackets.some((p) => p.rebootRio && !p.enabled && !p.estop), 1000);
      assert.equal(backend.snapshot(8810)?.state, 'disabled');
      assert.equal(backend.snapshot(8810)?.rebootRioPending, true);

      // rebootRio 脉冲期间尝试使能必须被 fail-closed 拒绝
      backend.setEnabled(8810, true);
      assert.equal(backend.snapshot(8810)?.state, 'disabled');

      // 急停后即便执行了 rebootRio，未人工重新使能前 resumeAfterYield 仍硬阻断
      master.send({ type: 'resumeAfterYield', team: 8810 });
      const yieldBlocked = await master.waitMessage(
        (m): m is Extract<HubOutboundMessage, { type: 'commandResult' }> =>
          m.type === 'commandResult' && m.command === 'resumeAfterYield',
      );
      assert.equal(yieldBlocked.ok, false);
      assert.equal(yieldBlocked.code, 'ESTOP_BLOCKS_AUTO_RESUME');

      // 急停可随时抢占未结束的 rebootRio 脉冲
      master.send({ type: 'estop', team: 8810 });
      await waitUntil(() => backend.snapshot(8810)?.state === 'estopped', 1000);
      assert.equal(backend.snapshot(8810)?.rebootRioPending, false);

      // 模拟 reboot 期间链路断开 → pendingRebootRio 立即清零（防重连后重启循环）
      master.send({ type: 'rebootRio', team: 8810, confirmed: true });
      await waitUntil(() => backend.snapshot(8810)?.rebootRioPending === true, 1000);
      await robot.stop();
      await waitUntil(() => backend.snapshot(8810)?.linked === false, 1000);
      assert.equal(backend.snapshot(8810)?.rebootRioPending, false);
    } finally {
      master?.terminate();
      director?.terminate();
      await hub.stop();
      await backend.stop();
      await robot.stop();
    }
  });
});
