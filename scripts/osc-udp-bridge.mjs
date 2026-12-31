#!/usr/bin/env node
/**
 * osc-udp-bridge —— §10.2 独立轻量 Node `dgram` + WebSocket OSC 1.0 UDP 桥接脚本。
 *
 * 作用：
 *  - 浏览器/Tauri 控制台无法直接发原始 UDP 包，本独立侧车接收前端经本地 WebSocket 发来的
 *    OSC 1.0 消息（JSON 指令或校验后的原始 OSC 1.0 二进制帧），转为真实局域网 UDP OSC 数据报
 *    发送给 QLab / 灯光台 / 音响控台；
 *  - 严格独立运行，不修改 `packages/multi-ds/`；
 *  - 内置急停 Fail-Closed 锁存：收到 `{ type: 'estop' }` 或 `/roboatc/estop` / `/panic` 立即发包并锁存，
 *    锁存期间拒绝一切常规卡点转发，必须收到 `{ type: 'clearEstop', confirmed: true }` 才解除；
 *  - 退出时强制关闭全部 WebSocket 连接、HTTP 服务与 UDP 套接字，100% 释放端口。
 *
 * 用法：
 *  node scripts/osc-udp-bridge.mjs [--ws-host 127.0.0.1] [--ws-port 18320] [--target-host 127.0.0.1] [--target-port 53000]
 *  node scripts/osc-udp-bridge.mjs --self-test [--self-test-udp-port 18318] [--self-test-ws-port 18328]
 */
import dgram from 'node:dgram';
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import {
  OSC_MAX_PACKET_BYTES,
  OSC_TIMETAG_IMMEDIATE,
  QLAB_DEFAULT_OSC_PORT,
  buildOscCueMessage,
  buildOscEstopMessages,
  buildOscTimecodeMessage,
  buildQlabCueStartMessage,
  decodeOscPacket,
  encodeOscBundle,
  encodeOscMessage,
  validateOscTargetConfig,
} from '@roboatc/field-model';

const DEFAULT_WS_HOST = '127.0.0.1';
const DEFAULT_WS_PORT = 18320;
const DEFAULT_TARGET_HOST = '127.0.0.1';
const DEFAULT_SELF_TEST_UDP_PORT = 18318;
const DEFAULT_SELF_TEST_WS_PORT = 18328;

function isEstopAllowedAddress(address) {
  return (
    address === '/roboatc/estop' ||
    address === '/panic' ||
    /^\/workspace\/[^/]+\/panic$/.test(address) ||
    address === '/roboatc/state'
  );
}

function packetContainsDisallowedDuringEstop(packet) {
  if (packet.kind === 'message') {
    const addr = packet.message.address;
    if (addr === '/roboatc/state') {
      const first = packet.message.args[0];
      return !(first && first.type === 's' && (first.value === 'estopped' || first.value === 'stopped'));
    }
    return !isEstopAllowedAddress(addr);
  }
  return packet.bundle.elements.some((el) => packetContainsDisallowedDuringEstop(el));
}

function packetTriggersEstop(packet) {
  if (packet.kind === 'message') {
    const addr = packet.message.address;
    return addr === '/roboatc/estop' || addr === '/panic' || /^\/workspace\/[^/]+\/panic$/.test(addr);
  }
  return packet.bundle.elements.some((el) => packetTriggersEstop(el));
}

function firstAddressOfPacket(packet) {
  if (packet.kind === 'message') return packet.message.address;
  for (const el of packet.bundle.elements) {
    const a = firstAddressOfPacket(el);
    if (a) return a;
  }
  return '#bundle';
}

function sendUdpAsync(socket, payload, port, host) {
  return new Promise((resolve, reject) => {
    socket.send(payload, 0, payload.length, port, host, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

/**
 * 启动独立 OSC WebSocket → UDP 桥接实例。
 */
export async function startOscUdpBridge(options = {}) {
  const wsHost = options.wsHost ?? DEFAULT_WS_HOST;
  const wsPort = options.wsPort ?? DEFAULT_WS_PORT;
  const listenUdpPort = options.listenUdpPort ?? 0;
  const udpBindHost = options.udpBindHost; // 缺省由系统按目标路由选网卡（兼容局域网灯光台与 127.0.0.1）

  const initialTarget = validateOscTargetConfig({
    host: options.targetHost ?? DEFAULT_TARGET_HOST,
    port: options.targetPort ?? QLAB_DEFAULT_OSC_PORT,
    preset: 'dual',
  });
  if (!initialTarget.ok) {
    throw new Error(`初始 OSC 目标无效：${initialTarget.error}`);
  }

  let targetHost = initialTarget.value.host;
  let targetPort = initialTarget.value.port;
  let estopLatched = false;
  let packetsForwarded = 0;
  let bytesForwarded = 0;
  let errorsCount = 0;
  let closed = false;

  const udpSocket = dgram.createSocket('udp4');
  try {
    await new Promise((resolve, reject) => {
      const onErr = (err) => {
        udpSocket.off('listening', onListen);
        reject(err);
      };
      const onListen = () => {
        udpSocket.off('error', onErr);
        resolve();
      };
      udpSocket.once('error', onErr);
      udpSocket.once('listening', onListen);
      if (udpBindHost) {
        udpSocket.bind(listenUdpPort, udpBindHost);
      } else {
        udpSocket.bind(listenUdpPort);
      }
    });
  } catch (err) {
    await new Promise((resolve) => {
      try {
        udpSocket.close(() => resolve());
      } catch {
        resolve();
      }
    });
    throw err;
  }
  udpSocket.on('error', () => {
    errorsCount += 1;
  });

  const udpLocalPort = udpSocket.address().port;

  const httpServer = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          targetHost,
          targetPort,
          estopLatched,
          packetsForwarded,
          bytesForwarded,
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end('Not Found');
  });

  const wss = new WebSocketServer({ server: httpServer, maxPayload: OSC_MAX_PACKET_BYTES * 2 });
  wss.on('error', () => {
    errorsCount += 1;
  });

  const buildStatus = () => ({
    type: 'status',
    wsHost,
    wsPort: httpServer.address()?.port ?? wsPort,
    udpLocalPort,
    targetHost,
    targetPort,
    estopLatched,
    packetsForwarded,
    bytesForwarded,
    errorsCount,
    clients: wss.clients.size,
  });

  const safeReply = (ws, obj) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(obj));
    }
  };

  async function forwardOscBytes(ws, bytes) {
    if (closed) throw new Error('bridge_closed');
    if (bytes.length > OSC_MAX_PACKET_BYTES) {
      throw new Error(`OSC 数据包超限（${bytes.length} > ${OSC_MAX_PACKET_BYTES}）`);
    }
    const decoded = decodeOscPacket(bytes);
    if (packetTriggersEstop(decoded)) {
      estopLatched = true;
    } else if (estopLatched && packetContainsDisallowedDuringEstop(decoded)) {
      safeReply(ws, {
        type: 'blocked',
        reason: 'estop_latched',
        address: firstAddressOfPacket(decoded),
      });
      return;
    }
    await sendUdpAsync(udpSocket, bytes, targetPort, targetHost);
    packetsForwarded += 1;
    bytesForwarded += bytes.length;
    safeReply(ws, {
      type: 'sent',
      bytes: bytes.length,
      targetHost,
      targetPort,
      packetKind: decoded.kind,
      address: firstAddressOfPacket(decoded),
      tsMs: Date.now(),
    });
  }

  wss.on('connection', (ws) => {
    ws.on('error', () => {
      errorsCount += 1;
    });
    safeReply(ws, buildStatus());

    ws.on('message', async (data, isBinary) => {
      try {
        if (isBinary) {
          const buf = Buffer.isBuffer(data)
            ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
            : new Uint8Array(data);
          await forwardOscBytes(ws, buf);
          return;
        }

        const text = typeof data === 'string' ? data : data.toString('utf8');
        let cmd;
        try {
          cmd = JSON.parse(text);
        } catch {
          throw new Error('JSON 解析失败');
        }
        if (!cmd || typeof cmd !== 'object') {
          throw new Error('消息体必须为 JSON 对象');
        }

        switch (cmd.type) {
          case 'ping': {
            safeReply(ws, { type: 'pong', tsMs: Date.now() });
            break;
          }
          case 'status': {
            safeReply(ws, buildStatus());
            break;
          }
          case 'configure': {
            const checked = validateOscTargetConfig({
              host: cmd.targetHost ?? targetHost,
              port: cmd.targetPort ?? targetPort,
              preset: 'dual',
            });
            if (!checked.ok) {
              throw new Error(checked.error);
            }
            targetHost = checked.value.host;
            targetPort = checked.value.port;
            safeReply(ws, buildStatus());
            break;
          }
          case 'osc': {
            const bytes = encodeOscMessage(cmd.message);
            await forwardOscBytes(ws, bytes);
            break;
          }
          case 'oscBundle': {
            const bytes = encodeOscBundle(cmd.bundle);
            await forwardOscBytes(ws, bytes);
            break;
          }
          case 'estop': {
            estopLatched = true;
            const msgs = buildOscEstopMessages({
              reason: typeof cmd.reason === 'string' ? cmd.reason : 'bridge-estop',
              showTimeS: typeof cmd.showTimeS === 'number' ? cmd.showTimeS : 0,
              showId: typeof cmd.showId === 'string' ? cmd.showId : '',
              qlabWorkspaceId: typeof cmd.qlabWorkspaceId === 'string' ? cmd.qlabWorkspaceId : undefined,
              includeQlabPanic: true,
            });
            for (const msg of msgs) {
              const bytes = encodeOscMessage(msg);
              await sendUdpAsync(udpSocket, bytes, targetPort, targetHost);
              packetsForwarded += 1;
              bytesForwarded += bytes.length;
            }
            safeReply(ws, {
              type: 'estopAck',
              addresses: msgs.map((m) => m.address),
              targetHost,
              targetPort,
              estopLatched: true,
              tsMs: Date.now(),
            });
            break;
          }
          case 'clearEstop': {
            if (cmd.confirmed !== true) {
              throw new Error('解除急停锁存需要 confirmed: true');
            }
            estopLatched = false;
            safeReply(ws, buildStatus());
            break;
          }
          default: {
            throw new Error(`未知指令类型：${String(cmd.type)}`);
          }
        }
      } catch (err) {
        errorsCount += 1;
        safeReply(ws, {
          type: 'error',
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });
  });

  try {
    await new Promise((resolve, reject) => {
      const onErr = (err) => {
        httpServer.off('listening', onListen);
        reject(err);
      };
      const onListen = () => {
        httpServer.off('error', onErr);
        resolve();
      };
      httpServer.once('error', onErr);
      httpServer.once('listening', onListen);
      httpServer.listen(wsPort, wsHost);
    });
  } catch (err) {
    closed = true;
    await new Promise((resolve) => {
      try {
        wss.close(() => resolve());
      } catch {
        resolve();
      }
    });
    await new Promise((resolve) => {
      try {
        httpServer.close(() => resolve());
      } catch {
        resolve();
      }
    });
    await new Promise((resolve) => {
      try {
        udpSocket.close(() => resolve());
      } catch {
        resolve();
      }
    });
    throw err;
  }
  httpServer.on('error', () => {
    errorsCount += 1;
  });

  const boundWsPort = httpServer.address().port;

  async function close() {
    if (closed) return;
    closed = true;
    for (const client of wss.clients) {
      try {
        client.terminate();
      } catch {
        /* ignore */
      }
    }
    await new Promise((resolve) => wss.close(() => resolve()));
    await new Promise((resolve) => httpServer.close(() => resolve()));
    await new Promise((resolve) => {
      try {
        udpSocket.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }

  return {
    wsHost,
    wsPort: boundWsPort,
    udpLocalPort,
    getStatus: buildStatus,
    close,
  };
}

/**
 * 本地 UDP 回环自检：启动临时 UDP 接收端 + OSC 桥接服务 + WS 客户端，
 * 实测时间码、卡点、#bundle、急停 Fail-Closed 锁存与解除，并在退出前 100% 释放端口。
 */
export async function runSelfTest(opts = {}) {
  const udpPort = opts.udpPort ?? DEFAULT_SELF_TEST_UDP_PORT;
  const wsPort = opts.wsPort ?? DEFAULT_SELF_TEST_WS_PORT;
  const received = [];
  const decodeErrors = [];

  const receiver = dgram.createSocket('udp4');
  await new Promise((resolve, reject) => {
    receiver.once('error', reject);
    receiver.bind(udpPort, '127.0.0.1', () => resolve());
  });
  receiver.on('error', (err) => {
    decodeErrors.push(err instanceof Error ? err.message : String(err));
  });
  receiver.on('message', (buf) => {
    try {
      const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      received.push(decodeOscPacket(bytes));
    } catch (err) {
      decodeErrors.push(err instanceof Error ? err.message : String(err));
    }
  });

  let bridge = null;
  let client = null;
  try {
    bridge = await startOscUdpBridge({
      wsHost: '127.0.0.1',
      wsPort,
      targetHost: '127.0.0.1',
      targetPort: udpPort,
    });

    client = new WebSocket(`ws://127.0.0.1:${bridge.wsPort}`);
    const replies = [];
    await new Promise((resolve, reject) => {
      client.once('open', resolve);
      client.once('error', reject);
    });
    client.on('message', (raw) => {
      replies.push(JSON.parse(raw.toString('utf8')));
    });

    const waitUntil = async (pred, timeoutMs = 3000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (pred()) return true;
        await new Promise((r) => setTimeout(r, 15));
      }
      return false;
    };

    // 1. JSON OSC 时间码
    client.send(
      JSON.stringify({
        type: 'osc',
        message: buildOscTimecodeMessage({ showTimeS: 5.5, fps: 30, playing: true, speedScale: 1 }),
      }),
    );

    // 2. 原始二进制 OSC #bundle（含 /roboatc/cue/mech + QLab /cue/10/start）
    const bundleBytes = encodeOscBundle({
      timetag: { ...OSC_TIMETAG_IMMEDIATE },
      elements: [
        {
          kind: 'message',
          message: buildOscCueMessage({
            id: 'c10',
            showTimeS: 5.5,
            kind: 'mech',
            label: 'SelfTest',
            source: 'audio',
          }),
        },
        { kind: 'message', message: buildQlabCueStartMessage('10') },
      ],
    });
    client.send(bundleBytes);

    // 3. 急停 Fail-Closed 触发（/roboatc/estop + /panic + /roboatc/state）
    client.send(JSON.stringify({ type: 'estop', reason: 'self-test-estop', showTimeS: 5.5 }));

    const gotInitial = await waitUntil(() => received.length >= 5);
    if (!gotInitial) {
      throw new Error(`回环接收数量不足：期望 ≥5，实收 ${received.length}`);
    }

    // 4. 急停锁存期间常规卡点必须被拦截，不得转发到 UDP
    const beforeBlocked = received.length;
    client.send(JSON.stringify({ type: 'osc', message: buildQlabCueStartMessage('99') }));
    const gotBlocked = await waitUntil(() => replies.some((r) => r.type === 'blocked' && r.reason === 'estop_latched'));
    if (!gotBlocked || received.length !== beforeBlocked) {
      throw new Error('急停锁存未阻断后续常规卡点');
    }

    // 5. 显式 confirmed:true 解除锁存后再发普通消息成功
    client.send(JSON.stringify({ type: 'clearEstop', confirmed: true }));
    await waitUntil(() => replies.some((r) => r.type === 'status' && r.estopLatched === false));
    client.send(JSON.stringify({ type: 'osc', message: buildQlabCueStartMessage('100') }));
    const gotAfterClear = await waitUntil(() => received.length >= beforeBlocked + 1);
    if (!gotAfterClear) {
      throw new Error('解除急停锁存后未收到后续测试包');
    }

    const addresses = received.map((p) => firstAddressOfPacket(p));
    const hasTimecode = received.some((p) => p.kind === 'message' && p.message.address === '/roboatc/timecode');
    const hasBundle = received.some((p) => p.kind === 'bundle' && p.bundle.elements.length === 2);
    const hasEstop = received.some((p) => p.kind === 'message' && p.message.address === '/roboatc/estop');
    const hasPanic = received.some((p) => p.kind === 'message' && p.message.address === '/panic');
    const hasPostClear = received.some((p) => p.kind === 'message' && p.message.address === '/cue/100/start');

    if (decodeErrors.length > 0) {
      throw new Error(`自检 UDP 接收端解码异常：${decodeErrors.join('; ')}`);
    }
    if (!hasTimecode || !hasBundle || !hasEstop || !hasPanic || !hasPostClear) {
      throw new Error(`自检报文不完整：${JSON.stringify(addresses)}`);
    }

    return {
      ok: true,
      udpPort,
      wsPort: bridge.wsPort,
      receivedCount: received.length,
      addresses,
    };
  } finally {
    if (client && client.readyState !== WebSocket.CLOSED) {
      client.terminate();
    }
    if (bridge) {
      await bridge.close();
    }
    await new Promise((resolve) => {
      try {
        receiver.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }
}

function parseCliArgs(argv) {
  const out = {
    selfTest: false,
    help: false,
    wsHost: DEFAULT_WS_HOST,
    wsPort: DEFAULT_WS_PORT,
    targetHost: DEFAULT_TARGET_HOST,
    targetPort: QLAB_DEFAULT_OSC_PORT,
    selfTestUdpPort: DEFAULT_SELF_TEST_UDP_PORT,
    selfTestWsPort: DEFAULT_SELF_TEST_WS_PORT,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--self-test') out.selfTest = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--ws-host' && argv[i + 1]) out.wsHost = argv[++i];
    else if (a === '--ws-port' && argv[i + 1]) out.wsPort = Number(argv[++i]);
    else if (a === '--target-host' && argv[i + 1]) out.targetHost = argv[++i];
    else if (a === '--target-port' && argv[i + 1]) out.targetPort = Number(argv[++i]);
    else if (a === '--self-test-udp-port' && argv[i + 1]) out.selfTestUdpPort = Number(argv[++i]);
    else if (a === '--self-test-ws-port' && argv[i + 1]) out.selfTestWsPort = Number(argv[++i]);
  }
  return out;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const cfg = parseCliArgs(process.argv.slice(2));
  if (cfg.help) {
    console.log(
      [
        'osc-udp-bridge —— RoboATC §10.2 OSC 1.0 WebSocket → UDP 桥接',
        '用法：',
        '  node scripts/osc-udp-bridge.mjs [--ws-host 127.0.0.1] [--ws-port 18320] [--target-host 127.0.0.1] [--target-port 53000]',
        '  node scripts/osc-udp-bridge.mjs --self-test [--self-test-udp-port 18318] [--self-test-ws-port 18328]',
      ].join('\n'),
    );
    process.exit(0);
  }

  if (cfg.selfTest) {
    try {
      const res = await runSelfTest({
        udpPort: cfg.selfTestUdpPort,
        wsPort: cfg.selfTestWsPort,
      });
      console.log(
        `✓ osc-udp-bridge --self-test 通过（UDP:${res.udpPort} / WS:${res.wsPort}，往返 ${res.receivedCount} 包：${res.addresses.join(', ')}）`,
      );
      process.exit(0);
    } catch (err) {
      console.error(`✗ osc-udp-bridge --self-test 失败：${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  } else {
    const bridge = await startOscUdpBridge({
      wsHost: cfg.wsHost,
      wsPort: cfg.wsPort,
      targetHost: cfg.targetHost,
      targetPort: cfg.targetPort,
    });
    console.log(
      `[osc-udp-bridge] listening ws://${bridge.wsHost}:${bridge.wsPort} -> udp://${cfg.targetHost}:${cfg.targetPort} (local udp:${bridge.udpLocalPort})`,
    );
    const shutdown = async () => {
      await bridge.close();
      process.exit(0);
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  }
}
