/**
 * nt4-server.test.ts —— Nt4ServerCore 转发重编码（topic.id）、订阅前缀过滤与坏帧容错单测。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeMulti, encode } from '@msgpack/msgpack';
import { WebSocket } from 'ws';
import { Nt4ServerCore } from './nt4-server.ts';

const SUBPROTO_41 = 'v4.1.networktables.first.wpi.edu';

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function openClient(port: number, name: string): Promise<{
  ws: WebSocket;
  texts: unknown[];
  binaries: Array<[number, number, number, unknown]>;
}> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/nt/${name}`, [SUBPROTO_41]);
  const texts: unknown[] = [];
  const binaries: Array<[number, number, number, unknown]> = [];
  ws.on('message', (data, isBinary) => {
    if (isBinary) {
      for (const f of decodeMulti(data as Buffer)) {
        if (Array.isArray(f) && f.length === 4) {
          binaries.push(f as [number, number, number, unknown]);
        }
      }
    } else {
      texts.push(JSON.parse(String(data)));
    }
  });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  return { ws, texts, binaries };
}

test('Nt4ServerCore: 客户端值帧以服务端 topic.id 重编码并按订阅前缀过滤转发，绝不透传私有 pubuid', async () => {
  const port = 18311;
  const server = new Nt4ServerCore({ port, host: '127.0.0.1' });
  // 先注册 3 个固有 topic，让后续客户端发布的 topic.id 必然与发送方 pubuid 不同
  server.addIntrinsicTopic('/roboatc/9001/pose', 'double[]', [0, 0, 0, 0]);
  server.addIntrinsicTopic('/roboatc/9001/health', 'json', '{}');
  server.addIntrinsicTopic('/roboatc/9002/pose', 'double[]', [0, 0, 0, 0]);
  await server.start();

  const pubClient = await openClient(port, 'publisher');
  const matchingSub = await openClient(port, 'sub-match');
  const unrelatedSub = await openClient(port, 'sub-other');

  try {
    // 订阅过滤设置：matchingSub 仅订阅 /roboatc/cmd/；unrelatedSub 仅订阅 /unrelated/
    matchingSub.ws.send(JSON.stringify([{
      method: 'subscribe',
      params: { topics: ['/roboatc/cmd/'], subuid: 1, options: { prefix: true } },
    }]));
    unrelatedSub.ws.send(JSON.stringify([{
      method: 'subscribe',
      params: { topics: ['/unrelated/'], subuid: 2, options: { prefix: true } },
    }]));
    await sleep(60);

    // 发布方使用私有 pubuid=777 发布两个不同 topic
    const PRIVATE_PUBUID_A = 777;
    const PRIVATE_PUBUID_B = 888;
    pubClient.ws.send(JSON.stringify([
      { method: 'publish', params: { name: '/roboatc/cmd/alpha', pubuid: PRIVATE_PUBUID_A, type: 'json', properties: {} } },
      { method: 'publish', params: { name: '/other/beta', pubuid: PRIVATE_PUBUID_B, type: 'double', properties: {} } },
    ]));
    await sleep(60);

    const topicAlpha = server.topic('/roboatc/cmd/alpha');
    const topicBeta = server.topic('/other/beta');
    assert.ok(topicAlpha && topicAlpha.id !== PRIVATE_PUBUID_A);
    assert.ok(topicBeta && topicBeta.id !== PRIVATE_PUBUID_B);

    // 单次二进制包内串联两帧（验证逐帧按 topic.id 重编码 + 过滤，而非整包透传 raw）
    const frameA = encode([PRIVATE_PUBUID_A, 123456, 4, '{"kind":"hold"}']);
    const frameB = encode([PRIVATE_PUBUID_B, 123457, 1, 42.5]);
    const combined = Buffer.concat([Buffer.from(frameA), Buffer.from(frameB)]);
    pubClient.ws.send(combined);
    await sleep(80);

    // matchingSub 必须仅收到 alpha，且帧 ID 为服务端 topicAlpha.id 而非 777
    assert.equal(matchingSub.binaries.length, 1);
    const [recvId, recvTs, recvDt, recvVal] = matchingSub.binaries[0]!;
    assert.equal(recvId, topicAlpha.id);
    assert.notEqual(recvId, PRIVATE_PUBUID_A);
    assert.equal(recvTs, 123456);
    assert.equal(recvDt, 4);
    assert.equal(recvVal, '{"kind":"hold"}');

    // unrelatedSub 未订阅 /roboatc/cmd/ 或 /other/，必须收到 0 条二进制帧
    assert.equal(unrelatedSub.binaries.length, 0);
  } finally {
    pubClient.ws.close();
    matchingSub.ws.close();
    unrelatedSub.ws.close();
    await server.closeAsync();
  }
});

test('Nt4ServerCore: 收到损坏 MessagePack 二进制帧时不崩溃并继续正常服务', async () => {
  const port = 18312;
  const received: Array<{ topic: string; value: unknown }> = [];
  const server = new Nt4ServerCore({
    port,
    host: '127.0.0.1',
    onClientValue: (topic, value) => received.push({ topic, value }),
  });
  await server.start();

  const client = await openClient(port, 'fuzz-client');
  try {
    client.ws.send(JSON.stringify([
      { method: 'publish', params: { name: '/roboatc/test/alive', pubuid: 10, type: 'double', properties: {} } },
    ]));
    await sleep(50);

    // 发送非法/截断的 MessagePack 字节流（0xc1 为 MessagePack 永不使用保留字节；0xd9 0xff 为截断 str8）
    client.ws.send(Buffer.from([0xc1]));
    client.ws.send(Buffer.from([0xd9, 0xff, 0x01, 0x02]));
    client.ws.send(encode(['not-a-number', 1, 1, 1]));
    await sleep(50);

    // 坏帧之后发送正常 RTT 探测与正常值帧，服务端必须依然存活并正常响应
    client.ws.send(encode([-1, 0, 1, 1234]));
    client.ws.send(encode([10, 9999, 1, 3.14]));
    await sleep(80);

    assert.ok(client.binaries.some((f) => f[0] === -1 && f[3] === 1234), '坏帧后 RTT 应答仍须正常返回');
    assert.ok(
      received.some((r) => r.topic === '/roboatc/test/alive' && r.value === 3.14),
      '坏帧后正常发布值帧仍须被正常处理',
    );
  } finally {
    client.ws.close();
    await server.closeAsync();
  }
});
