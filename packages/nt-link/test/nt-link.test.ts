/**
 * nt-link.test.ts —— Nt4Client 与 RobotConnection 协议级单元测试：
 *  1. latestRttUs / bestRttUs 拆分：链路恶化时 lastRttMs 准确反映最新 RTT 而非历史最小值；
 *  2. 重连帧序：严格先 replayControl()（publish/subscribe），再 flush 安全待发值；
 *  3. 安全语义：断线期间非安全指令（start/arm/resume/clock）绝不跨重连延迟补发，仅安全值（stop/hold/stageZones）补发；
 *  4. 旧 WebSocket 实例守卫（this.ws !== ws）：关闭/切换后旧 socket 迟到事件不污染状态；
 *  5. onMech 向后兼容（默认 3 条核心通道；`{ includeExtended: true }` 含 PR #52 四条扩展通道）
 *     以及 onAnyTopic / onVisionRoute / onPerimeterCheck 订阅分发与坏数据容错。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { decodeMulti, encode } from '@msgpack/msgpack';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  createNtLink,
  EXTENDED_MECH_CHANNELS,
  Nt4Client,
  type ExtendedMechChannel,
  type Nt4TopicSample,
} from '../src/index.ts';
import {
  MECH_CHANNELS,
  ntTopics,
  STAGE_ZONE_SCHEMA_VERSION,
  VISION_REROUTE_SCHEMA_VERSION,
  createStageZoneRules,
  type MechChannel,
  type PerimeterRobotCheckReport,
  type StageZoneConfig,
  type VisionRerouteTrajectory,
} from '@roboatc/show-protocol';

const SUBPROTO_41 = 'v4.1.networktables.first.wpi.edu';

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitUntil(pred: () => boolean, timeoutMs = 3000, stepMs = 15): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await sleep(stepMs);
  }
  return pred();
}

interface RecordedSession {
  ws: WebSocket;
  events: Array<
    | { kind: 'text'; methods: string[]; raw: unknown[] }
    | { kind: 'bin'; id: number; ts: number; dt: number; value: unknown }
  >;
}

async function startMockNt4Server(opts?: {
  getRttDelayMs?: (sessionIdx: number, probeIdx: number) => number;
  onSession?: (session: RecordedSession, sessionIdx: number) => void;
}): Promise<{
  port: number;
  sessions: RecordedSession[];
  close: () => Promise<void>;
}> {
  const httpServer: Server = createServer();
  const wss = new WebSocketServer({
    server: httpServer,
    handleProtocols: (protos) => (protos.has(SUBPROTO_41) ? SUBPROTO_41 : false),
  });
  const sessions: RecordedSession[] = [];

  wss.on('connection', (ws) => {
    const sessionIdx = sessions.length;
    const session: RecordedSession = { ws, events: [] };
    sessions.push(session);
    let probeIdx = 0;

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        for (const frame of decodeMulti(data as Buffer)) {
          if (!Array.isArray(frame) || frame.length !== 4) continue;
          const [id, ts, dt, value] = frame as [number, number, number, unknown];
          if (id === -1) {
            const idx = probeIdx++;
            const delayMs = opts?.getRttDelayMs?.(sessionIdx, idx) ?? 0;
            const reply = () => {
              if (ws.readyState === ws.OPEN) {
                ws.send(encode([-1, Math.round(performance.now() * 1000), dt, value]));
              }
            };
            if (delayMs > 0) setTimeout(reply, delayMs);
            else reply();
          } else {
            session.events.push({ kind: 'bin', id, ts, dt, value });
          }
        }
        return;
      }
      const parsed = JSON.parse(String(data)) as Array<{ method?: string }>;
      const list = Array.isArray(parsed) ? parsed : [parsed];
      session.events.push({
        kind: 'text',
        methods: list.map((m) => String(m.method ?? '')),
        raw: list,
      });
    });

    opts?.onSession?.(session, sessionIdx);
  });

  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const port = (httpServer.address() as AddressInfo).port;
  return {
    port,
    sessions,
    close: async () => {
      for (const ws of wss.clients) ws.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}

test('Nt4Client: 拆分 latestRttUs/bestRttUs，链路延迟升高时 lastRttMs 准确反映最新 RTT', async () => {
  const srv = await startMockNt4Server({
    getRttDelayMs: (_s, probeIdx) => (probeIdx === 0 ? 0 : 65),
  });
  const client = new Nt4Client({
    serverUrl: `ws://127.0.0.1:${srv.port}`,
    clientName: 'rtt-test',
    onValue: () => {},
    rttIntervalMs: 80,
    reconnectDelayMs: 50,
  });

  try {
    assert.equal(await waitUntil(() => client.lastRttMs !== null, 2000), true);
    const firstRtt = client.lastRttMs!;
    const firstBest = client.bestRttMs!;
    assert.ok(firstRtt < 30, `首次本地回环 RTT 应 < 30ms，实得 ${firstRtt}`);
    assert.ok(Math.abs(firstRtt - firstBest) < 1e-6);

    // 等待第 2 次延迟 65ms 的 RTT 应答返回
    assert.equal(await waitUntil(() => (client.lastRttMs ?? 0) >= 45, 2000), true);
    assert.ok(client.lastRttMs! >= 45, `延迟恶化后 lastRttMs 应 >= 45ms，实得 ${client.lastRttMs}`);
    assert.ok(client.bestRttMs! < 30, `bestRttMs 仍保持历史最小基线，实得 ${client.bestRttMs}`);
  } finally {
    client.close();
    await srv.close();
  }
});

test('Nt4Client: 重连严格先 replayControl() 再 flush 安全值，且禁补发断线期间非安全指令', async () => {
  const srv = await startMockNt4Server();
  const client = new Nt4Client({
    serverUrl: `ws://127.0.0.1:${srv.port}`,
    clientName: 'reconnect-order-test',
    onValue: () => {},
    reconnectDelayMs: 50,
    rttIntervalMs: 5000,
  });

  try {
    client.subscribe(['/roboatc/']);
    // 等首次连接完成 publish/subscribe 控制帧重放
    assert.equal(
      await waitUntil(
        () => srv.sessions.length === 1 && srv.sessions[0]!.events.some((e) => e.kind === 'text' && e.methods.includes('subscribe')),
        2000,
      ),
      true,
    );

    // 首次在线发一次普通命令，建立 pubuid
    client.publishJson('/roboatc/9001/cmd', JSON.stringify({ kind: 'arm', showId: 's1', segmentId: 0 }), {
      replayOnReconnect: false,
    });
    assert.equal(
      await waitUntil(() => srv.sessions[0]!.events.some((e) => e.kind === 'bin'), 2000),
      true,
    );

    // 模拟断线
    srv.sessions[0]!.ws.close();
    assert.equal(await waitUntil(() => !client.connected, 2000), true);

    // 断线窗口：混发非安全命令（start / clock）与安全命令（stop / stageZones）
    client.publishJson('/roboatc/9001/cmd', JSON.stringify({ kind: 'start', showId: 's1', tStartShowUs: 0 }), {
      replayOnReconnect: false,
    });
    client.publishJson('/roboatc/clock', JSON.stringify({ tMonotonicUs: 1, tShowUs: 2, running: true }), {
      replayOnReconnect: false,
    });
    client.publishJson('/roboatc/9001/cmd', JSON.stringify({ kind: 'stop' }), {
      replayOnReconnect: true,
    });
    client.publishJson('/roboatc/stage/zones', JSON.stringify({ zones: [] }), {
      replayOnReconnect: true,
    });

    // 等待第 2 次会话重连完成并收到安全值
    assert.equal(
      await waitUntil(
        () => srv.sessions.length >= 2 && srv.sessions[1]!.events.filter((e) => e.kind === 'bin').length >= 2,
        2500,
      ),
      true,
    );

    const s2 = srv.sessions[1]!;
    const firstBinIdx = s2.events.findIndex((e) => e.kind === 'bin');
    assert.ok(firstBinIdx > 0, `重连后首条值帧之前必须先发送控制帧，events=${JSON.stringify(s2.events)}`);

    const beforeFirstBin = s2.events.slice(0, firstBinIdx);
    const controlMethods = beforeFirstBin.flatMap((e) => (e.kind === 'text' ? e.methods : []));
    assert.ok(controlMethods.includes('publish'), '重连 flush 前必须先重放 publish 控制帧');
    assert.ok(controlMethods.includes('subscribe'), '重连 flush 前必须先重放 subscribe 控制帧');

    const binValues = s2.events
      .filter((e): e is Extract<(typeof s2.events)[number], { kind: 'bin' }> => e.kind === 'bin')
      .map((e) => String(e.value));
    assert.ok(binValues.some((v) => v.includes('"stop"')), '安全停向指令 stop 必须在重连后补发');
    assert.ok(binValues.some((v) => v.includes('"zones"')), '安全舞台分区必须在重连后补发');
    assert.equal(binValues.some((v) => v.includes('"start"')), false, '过时非安全指令 start 绝不可在重连后补发');
    assert.equal(binValues.some((v) => v.includes('"tShowUs"')), false, '过时时钟样本绝不可在重连后补发');
  } finally {
    client.close();
    await srv.close();
  }
});

test('Nt4Client: close() 后旧 socket 迟到事件被 this.ws !== ws 守卫拦截且不重连', async () => {
  const srv = await startMockNt4Server();
  const statuses: string[] = [];
  const client = new Nt4Client({
    serverUrl: `ws://127.0.0.1:${srv.port}`,
    clientName: 'stale-ws-guard-test',
    onValue: () => {},
    onStatus: (s) => statuses.push(s),
    reconnectDelayMs: 40,
  });

  try {
    assert.equal(await waitUntil(() => client.connected, 2000), true);
    client.close();
    const countAfterClose = statuses.length;
    await sleep(160);
    assert.equal(client.connected, false);
    assert.equal(client.lastRttMs, null);
    assert.equal(statuses.length, countAfterClose, 'close() 后旧 socket 的 onclose 不得再次触发状态回调');
    assert.equal(srv.sessions.length, 1, 'close() 后绝不得触发自动重连');
  } finally {
    await srv.close();
  }
});

test('RobotConnection: onMech 默认兼容 3 通道、includeExtended 放行 PR #52 四通道，并支持 onAnyTopic / onVisionRoute / onPerimeterCheck', async () => {
  const robot = 9001;
  const validVisionRoute: VisionRerouteTrajectory = {
    schemaVersion: VISION_REROUTE_SCHEMA_VERSION,
    routeId: 'vr-1',
    robot,
    revision: 1,
    taskId: 'pickup-1',
    taskKind: 'pickup_ball',
    source: 'vision_reroute',
    deviatesFromPlan: true,
    publishedAtShowUs: 1_000_000,
    validUntilShowUs: 3_000_000,
    rejoinShowUs: 4_000_000,
    points: [
      { xM: 0, yM: 0, headingRad: 0, tShowUs: 1_000_000 },
      { xM: 1, yM: 0.5, headingRad: 0.2, tShowUs: 2_000_000 },
    ],
  };
  const validPerimeterReport: PerimeterRobotCheckReport = {
    robot,
    status: 'passed',
    staticPosePassed: true,
    dynamicLoopPassed: true,
    returnedToStart: true,
    metrics: {
      startPoseErrorM: 0.03,
      startHeadingErrorRad: 0.02,
      maxOdometryDriftM: 0.05,
      peakDriveCurrentA: 14.2,
      linkRttMs: 2.5,
      clockOffsetMs: 0.4,
      minSafetyClearanceM: 0.22,
      minRobotClearanceM: 1.45,
      zoneViolations: 0,
    },
    warnings: [],
    failureReasons: [],
    updatedAtMs: 12345,
  };

  let pushed = false;
  const srv = await startMockNt4Server({
    onSession: (session) => {
      session.ws.on('message', (data, isBinary) => {
        if (isBinary || pushed) return;
        const text = String(data);
        if (!text.includes('"subscribe"')) return;
        pushed = true;

        const topics: Array<{ id: number; name: string; type: string; dt: number; value: unknown }> = [
          { id: 10, name: ntTopics.mech(robot, 'turretSpeedTarget'), type: 'double', dt: 1, value: 1.1 },
          { id: 11, name: ntTopics.mech(robot, 'turretSpeedActual'), type: 'double', dt: 1, value: 1.05 },
          { id: 12, name: ntTopics.mech(robot, 'turretVoltage'), type: 'double', dt: 1, value: 6.4 },
          { id: 13, name: ntTopics.mech(robot, 'shooterPitchRad'), type: 'double', dt: 1, value: 0.58 },
          { id: 14, name: ntTopics.mech(robot, 'shooterRpm'), type: 'double', dt: 1, value: 3200 },
          { id: 15, name: ntTopics.mech(robot, 'intakeCurrentA'), type: 'double', dt: 1, value: 14.5 },
          { id: 16, name: ntTopics.mech(robot, 'armAngleRad'), type: 'double', dt: 1, value: 1.02 },
          { id: 17, name: `/roboatc/${robot}/custom/sensor`, type: 'double', dt: 1, value: 99.5 },
          { id: 18, name: ntTopics.visionRoute(robot), type: 'json', dt: 4, value: '{"bad":true}' },
          { id: 19, name: ntTopics.perimeterCheck(robot), type: 'json', dt: 4, value: '{"bad":true}' },
        ];

        session.ws.send(
          JSON.stringify(
            topics.map((t) => ({
              method: 'announce',
              params: { name: t.name, id: t.id, type: t.type, properties: {} },
            })),
          ),
        );
        for (const t of topics) {
          session.ws.send(encode([t.id, 1000, t.dt, t.value]));
        }
        // 再推送合法的 visionRoute 与 perimeterCheck
        session.ws.send(encode([18, 2000, 4, JSON.stringify(validVisionRoute)]));
        session.ws.send(encode([19, 2000, 4, JSON.stringify(validPerimeterReport)]));
      });
    },
  });

  const link = createNtLink();
  try {
    const conn = link.openRobot(robot, `127.0.0.1:${srv.port}`);
    const coreMech = new Map<MechChannel, number>();
    const extMech = new Map<ExtendedMechChannel, number>();
    const anyTopics: Nt4TopicSample[] = [];
    const visionRoutes: VisionRerouteTrajectory[] = [];
    const perimReports: PerimeterRobotCheckReport[] = [];

    conn.onMech((s) => coreMech.set(s.channel, s.value));
    conn.onMech((s) => extMech.set(s.channel, s.value), { includeExtended: true });
    conn.onAnyTopic((s) => anyTopics.push(s));
    conn.onVisionRoute((r) => visionRoutes.push(r));
    conn.onPerimeterCheck((r) => perimReports.push(r));

    await conn.connect();
    assert.equal(
      await waitUntil(
        () =>
          extMech.size === EXTENDED_MECH_CHANNELS.length &&
          visionRoutes.length === 1 &&
          perimReports.length === 1,
        3000,
      ),
      true,
    );

    // 1) 单参 onMech 严格只收到 3 条核心 MECH_CHANNELS（100% 兼容既有契约）
    assert.equal(coreMech.size, MECH_CHANNELS.length);
    assert.deepEqual([...coreMech.keys()].sort(), [...MECH_CHANNELS].sort());

    // 2) includeExtended: true 收到全部 7 条（核心 3 条 + PR #52 四条扩展通道）
    assert.equal(extMech.size, EXTENDED_MECH_CHANNELS.length);
    assert.equal(extMech.get('shooterPitchRad'), 0.58);
    assert.equal(extMech.get('shooterRpm'), 3200);
    assert.equal(extMech.get('intakeCurrentA'), 14.5);
    assert.equal(extMech.get('armAngleRad'), 1.02);

    // 3) onAnyTopic 收到自定义 topic 与全部通道
    assert.ok(anyTopics.some((s) => s.name === `/roboatc/${robot}/custom/sensor` && s.value === 99.5));

    // 4) onVisionRoute / onPerimeterCheck 仅放行合法报文，自动丢弃坏数据
    assert.equal(visionRoutes.length, 1);
    assert.equal(visionRoutes[0]!.routeId, 'vr-1');
    assert.equal(perimReports.length, 1);
    assert.equal(perimReports[0]!.status, 'passed');

    // 5) 验证 publishStageZones 可正常下发（确保类型与发送链畅通）
    const speedPolicy = { perimeterMaxSpeedMps: 0.45, interactionMaxSpeedMps: 0.8, entryExitMaxSpeedMps: 0.6 };
    const zones: StageZoneConfig = {
      schemaVersion: STAGE_ZONE_SCHEMA_VERSION,
      fieldMapId: 'test',
      speedPolicy,
      rules: createStageZoneRules(speedPolicy),
      perimeterClearanceM: 0.15,
      zones: [
        {
          id: 'safety-1',
          kind: 'safety',
          polygon: [{ xM: -6, yM: -4 }, { xM: 6, yM: -4 }, { xM: 6, yM: 4 }, { xM: -6, yM: 4 }],
        },
      ],
    };
    conn.publishStageZones(zones);
    assert.equal(
      await waitUntil(
        () => srv.sessions[0]!.events.some((e) => e.kind === 'bin' && String(e.value).includes('"safety-1"')),
        2000,
      ),
      true,
    );
  } finally {
    link.closeAll();
    await srv.close();
  }
});
