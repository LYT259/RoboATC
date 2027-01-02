/**
 * replay-osc-check —— §9.4 回放音视频锁相单测 + §10.2 OSC 1.0 UDP 桥真实本地回环往返验证。
 *
 * 运行方式：
 *  - 直接运行：node apps/console/scripts/replay-osc-check.mjs
 *  - 或经 esbuild 打包后运行（与 regression.mjs 一致）
 *
 * 端口隔离：仅使用分配给路线 3 的隔离端口段 UDP 18310..18319 / WS 18320..18329，
 * 退出前 100% 关闭全部套接字与服务并核验端口可重绑定释放。
 */
import dgram from 'node:dgram';
import { readFileSync } from 'node:fs';
import {
  OscTimecodeScheduler,
  OSC_TIMETAG_IMMEDIATE,
  audioCuesToOscCues,
  buildOscTimecodeMessage,
  buildQlabCueStartMessage,
  decodeOscPacket,
  encodeOscBundle,
  encodeOscMessage,
} from '@roboatc/field-model';
import {
  DEFAULT_REPLAY_MEDIA_MUTED,
  REPLAY_AUDIO_DRIFT_THRESHOLD_S,
  REPLAY_VIDEO_DRIFT_THRESHOLD_S,
  buildReplayAlignedCues,
  clampReplayMediaRate,
  clampReplayOffsetS,
  collectReplayTriggeredCues,
  computeReplayMediaTarget,
  computeReplayOffsetToAlignCursor,
  detectReplaySeek,
  evaluateReplayMediaTrackSync,
  findActiveReplayCues,
  fromReplayControlSnapshot,
  fromWpilogReplayState,
  resolveReplayClockS,
} from '../src/replayMediaSync.ts';

const UDP_PORT_PRIMARY = Number(process.env.REPLAY_OSC_UDP_PORT ?? 18312);
const UDP_PORT_ALT = Number(process.env.REPLAY_OSC_UDP_ALT_PORT ?? 18313);
const WS_PORT = Number(process.env.REPLAY_OSC_WS_PORT ?? 18322);
const SELF_TEST_UDP_PORT = Number(process.env.REPLAY_OSC_SELFTEST_UDP ?? 18314);
const SELF_TEST_WS_PORT = Number(process.env.REPLAY_OSC_SELFTEST_WS ?? 18324);
const LEAK_TEST_UDP_PORT = Number(process.env.REPLAY_OSC_LEAKTEST_UDP ?? 18315);
const LEAK_TEST_WS_PORT = Number(process.env.REPLAY_OSC_LEAKTEST_WS ?? 18325);

let pass = 0;
let fail = 0;
const ok = (name, cond, detail = '') => {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`);
  }
};

function approx(a, b, tol = 1e-6) {
  return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= tol;
}

// ============================================================
// 1. 回放时钟映射（JSONL useReplay + WPILOG）、默认静音与偏移/倍率边界
// ============================================================
ok('默认应用内音视频静音常量 DEFAULT_REPLAY_MEDIA_MUTED === true（不碰系统音量）', DEFAULT_REPLAY_MEDIA_MUTED === true);

const jsonlClockRec = fromReplayControlSnapshot(
  { cursorMs: 12500, tShowAtCursor: 8_250_000, playing: true, speed: 2, data: { durationMs: 60000 } },
  'recording',
);
const jsonlClockShow = fromReplayControlSnapshot(
  { cursorMs: 12500, tShowAtCursor: 8_250_000, playing: true, speed: 2, data: { durationMs: 60000 } },
  'show',
);
ok(
  'JSONL 回放快照双时钟模式精确映射（recording=12.5s, show=8.25s, rate=2×）',
  approx(resolveReplayClockS(jsonlClockRec), 12.5) &&
    approx(resolveReplayClockS(jsonlClockShow), 8.25) &&
    jsonlClockRec.rate === 2 &&
    jsonlClockRec.playing === true,
);

const wpilogClock = fromWpilogReplayState(
  {
    timestampUs: 10_500_000,
    startTimestampUs: 1_000_000,
    showClockS: 4.5,
    playing: true,
    rate: 4,
    durationUs: 30_000_000,
  },
  'recording',
);
const wpilogClockShow = fromWpilogReplayState(
  {
    timestampUs: 10_500_000,
    startTimestampUs: 1_000_000,
    showClockS: 4.5,
    playing: false,
    rate: 0.5,
    durationUs: 30_000_000,
  },
  'show',
);
ok(
  'WPILOG 回放游标支持微秒起始归一化、showClock/s 切换与 0.5×~4× 倍率',
  approx(resolveReplayClockS(wpilogClock), 9.5) &&
    approx(resolveReplayClockS(wpilogClockShow), 4.5) &&
    wpilogClock.rate === 4 &&
    wpilogClockShow.rate === 0.5,
);

ok(
  '倍率与偏移安全钳制（[0.25, 4.0] 与 [-3600, 3600]；非法值安全回退）',
  clampReplayMediaRate(0.1) === 0.25 &&
    clampReplayMediaRate(4) === 4 &&
    clampReplayMediaRate(10) === 4 &&
    clampReplayMediaRate(Number.NaN) === 1 &&
    clampReplayOffsetS(-9999) === -3600 &&
    clampReplayOffsetS(9999) === 3600 &&
    clampReplayOffsetS(Number.POSITIVE_INFINITY) === 0,
);

// ============================================================
// 2. 目标位置计算、seek 检测与超阈漂移重同步决策
// ============================================================
const tBefore = computeReplayMediaTarget(1.5, 2.0, 20);
const tActive = computeReplayMediaTarget(5.5, 2.0, 20);
const tNegOff = computeReplayMediaTarget(0.0, -3.0, 20);
const tAfter = computeReplayMediaTarget(25.0, 2.0, 20);
ok(
  'computeReplayMediaTarget 正/负偏移与片头片尾边界钳制准确',
  tBefore.phase === 'before' &&
    !tBefore.inRange &&
    tBefore.timeS === 0 &&
    tActive.phase === 'active' &&
    tActive.inRange &&
    approx(tActive.timeS, 3.5) &&
    tNegOff.inRange &&
    approx(tNegOff.timeS, 3.0) &&
    tAfter.phase === 'after' &&
    !tAfter.inRange &&
    approx(tAfter.timeS, 20),
);

ok(
  'detectReplaySeek 准确区分正常推进、暂停拖拽、回跳与前向大跳',
  !detectReplaySeek(5.0, 5.05, true, 1.0, 50) &&
    detectReplaySeek(5.0, 4.8, true, 1.0, 50) &&
    detectReplaySeek(5.0, 8.5, true, 1.0, 50) &&
    detectReplaySeek(5.0, 5.02, false, 1.0, 50) &&
    !detectReplaySeek(5.0, 5.0, false, 1.0, 50),
);

const dAudioSmallDrift = evaluateReplayMediaTrackSync({
  kind: 'audio',
  loaded: true,
  replayTimeS: 10.0,
  playing: true,
  rate: 1.0,
  offsetS: 1.0,
  durationS: 30,
  actualMediaTimeS: 9.05,
  seeked: false,
});
const dAudioBigDrift = evaluateReplayMediaTrackSync({
  kind: 'audio',
  loaded: true,
  replayTimeS: 10.0,
  playing: true,
  rate: 1.0,
  offsetS: 1.0,
  durationS: 30,
  actualMediaTimeS: 9.0 + REPLAY_AUDIO_DRIFT_THRESHOLD_S + 0.08,
  seeked: false,
});
const dVideoBigDrift = evaluateReplayMediaTrackSync({
  kind: 'video',
  loaded: true,
  replayTimeS: 10.0,
  playing: true,
  rate: 2.0,
  offsetS: 0,
  durationS: 30,
  actualMediaTimeS: 10.0 - REPLAY_VIDEO_DRIFT_THRESHOLD_S - 0.05,
  seeked: false,
});
const dPausedScrub = evaluateReplayMediaTrackSync({
  kind: 'video',
  loaded: true,
  replayTimeS: 14.2,
  playing: false,
  rate: 1.0,
  offsetS: 0.2,
  durationS: 30,
  actualMediaTimeS: 10.0,
  seeked: true,
});
const dManualSeek = evaluateReplayMediaTrackSync({
  kind: 'audio',
  loaded: true,
  replayTimeS: 4.0,
  playing: true,
  rate: 4.0,
  offsetS: 0,
  durationS: 30,
  actualMediaTimeS: 4.01,
  seeked: true,
});
const dOutOfRange = evaluateReplayMediaTrackSync({
  kind: 'video',
  loaded: true,
  replayTimeS: 0.5,
  playing: true,
  rate: 1.0,
  offsetS: 2.0,
  durationS: 30,
  actualMediaTimeS: 1.2,
  seeked: false,
});

ok(
  '音频小漂移维持播放不抖动，超阈漂移自动触发 drift-resync',
  dAudioSmallDrift.shouldPlay &&
    !dAudioSmallDrift.shouldSeek &&
    dAudioSmallDrift.driftMs === 50 &&
    dAudioBigDrift.shouldPlay &&
    dAudioBigDrift.shouldSeek &&
    dAudioBigDrift.seekReason === 'drift-resync' &&
    approx(dAudioBigDrift.targetTimeS, 9.0),
);
ok(
  '视频 2× 倍速超阈漂移自动重同步、暂停拖拽贴帧、播放中显式 seek 与片外自动暂停归零',
  dVideoBigDrift.shouldSeek &&
    dVideoBigDrift.seekReason === 'drift-resync' &&
    dVideoBigDrift.playbackRate === 2.0 &&
    !dPausedScrub.shouldPlay &&
    dPausedScrub.shouldSeek &&
    dPausedScrub.seekReason === 'paused-scrub' &&
    approx(dPausedScrub.targetTimeS, 14.0) &&
    dManualSeek.shouldPlay &&
    dManualSeek.shouldSeek &&
    dManualSeek.seekReason === 'manual-seek' &&
    dManualSeek.playbackRate === 4.0 &&
    !dOutOfRange.shouldPlay &&
    dOutOfRange.shouldSeek &&
    dOutOfRange.seekReason === 'out-of-range' &&
    dOutOfRange.targetTimeS === 0,
);
ok(
  'computeReplayOffsetToAlignCursor 计算起点对齐当前光标偏移准确',
  approx(computeReplayOffsetToAlignCursor(12.345, 0), 12.345) &&
    approx(computeReplayOffsetToAlignCursor(12.345, 2.345), 10.0),
);

// ============================================================
// 3. 音视频卡点 + 排练笔记统一对齐与区间触发
// ============================================================
const aligned = buildReplayAlignedCues({
  audioCues: [
    { id: 'a1', atS: 1.0, label: 'Intro Beat', action: 'marker' },
    { id: 'a2', atS: 5.0, label: 'Turret Drop', action: 'mech', payload: 'turret:90' },
  ],
  audioOffsetS: 1.5,
  videoCues: [
    { id: 'v1', atS: 2.0, endS: 4.5, label: 'Act 1 Title', kind: 'overlay', text: 'Opening' },
  ],
  videoOffsetS: 0.5,
  notes: [{ tRecMs: 4000, tShowUs: 3_500_000, text: 'R02 slight drift' }],
  clockMode: 'recording',
});
ok(
  'buildReplayAlignedCues 合并音/视/笔记并按回放时间轴升序排列',
  aligned.length === 4 &&
    approx(aligned[0].replayTimeS, 2.5) &&
    approx(aligned[1].replayTimeS, 2.5) &&
    approx(aligned[2].replayTimeS, 4.0) &&
    approx(aligned[3].replayTimeS, 6.5),
);
const trig = collectReplayTriggeredCues(aligned, 2.0, 4.1);
ok('collectReplayTriggeredCues 精确命中 (2.0, 4.1] 内 3 条卡点与笔记', trig.length === 3);
const activeAt35 = findActiveReplayCues(aligned, 3.5, 0.25);
ok(
  'findActiveReplayCues 识别正在生效的视频 overlay 区段 [2.5, 5.0)',
  activeAt35.length === 1 && activeAt35[0].id === 'v1',
);

// ============================================================
// 4. CSS 主题 token 卫生与组件导出契约检查
// ============================================================
const cssText = readFileSync(new URL('../src/replayOsc.css', import.meta.url), 'utf8');
const hasHardcodedColor = /#[0-9a-fA-F]{3,8}\b|rgba?\s*\(|hsla?\s*\(/.test(cssText);
ok('replayOsc.css 严格复用中性灰浅/深 CSS token，零硬编码色值', !hasHardcodedColor);

const hookSrc = readFileSync(new URL('../src/useReplayMediaSync.ts', import.meta.url), 'utf8');
ok(
  'useReplayMediaSync 默认静音且完整清理 ObjectURL',
  hookSrc.includes('DEFAULT_REPLAY_MEDIA_MUTED') && hookSrc.includes('URL.revokeObjectURL'),
);

const oscPanelSrc = readFileSync(new URL('../src/OscOutputPanel.tsx', import.meta.url), 'utf8');
const oscServiceSrc = readFileSync(new URL('../src/runtime/oscService.ts', import.meta.url), 'utf8');
ok(
  'OscOutputPanel 接入会话级常驻 runtime/oscService（切页不断流）且由 oscService 惰性初始化 scheduler 并处理 status/blocked 急停锁存',
  oscPanelSrc.includes("from './runtime/oscService'") &&
    oscPanelSrc.includes('useOscServiceSnapshot') &&
    !oscPanelSrc.includes('useRef<OscTimecodeScheduler>(') &&
    oscServiceSrc.includes('ensureLoaded') &&
    oscServiceSrc.includes('scheduler?.latchExternalEstop()') &&
    oscServiceSrc.includes("msg.type === 'blocked'") &&
    oscServiceSrc.includes("transport: 'blocked'"),
);

// ============================================================
// 5. osc-udp-bridge.mjs 真实本地 UDP 回环往返测试（隔离端口 18312..18324）
// ============================================================
const bridgeModUrl = new URL('../../../scripts/osc-udp-bridge.mjs', import.meta.url).href;
const { startOscUdpBridge, runSelfTest } = await import(bridgeModUrl);

// 5a. 先跑 bridge 内置 --self-test 逻辑（隔离端口 18314 / 18324）
const selfTestRes = await runSelfTest({
  udpPort: SELF_TEST_UDP_PORT,
  wsPort: SELF_TEST_WS_PORT,
});
ok(
  `osc-udp-bridge 内置自检通过（UDP:${SELF_TEST_UDP_PORT} / WS:${SELF_TEST_WS_PORT}，${selfTestRes.receivedCount} 包）`,
  selfTestRes.ok === true && selfTestRes.receivedCount >= 6,
);

// 5b. 完整端到端：OscTimecodeScheduler + WS → osc-udp-bridge → 真实 UDP 接收端（含目标切口、畸形包拦截、seek 去重与急停锁存）
const udpRxPrimary = [];
const udpRxAlt = [];
const sockPrimary = dgram.createSocket('udp4');
const sockAlt = dgram.createSocket('udp4');

const bindUdp = (sock, port) =>
  new Promise((resolve, reject) => {
    sock.once('error', reject);
    sock.bind(port, '127.0.0.1', () => resolve());
  });

await bindUdp(sockPrimary, UDP_PORT_PRIMARY);
await bindUdp(sockAlt, UDP_PORT_ALT);

const rxDecodeErrors = [];
sockPrimary.on('message', (buf) => {
  try {
    const u8 = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    udpRxPrimary.push(decodeOscPacket(u8));
  } catch (err) {
    rxDecodeErrors.push(String(err));
  }
});
sockAlt.on('message', (buf) => {
  try {
    const u8 = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    udpRxAlt.push(decodeOscPacket(u8));
  } catch (err) {
    rxDecodeErrors.push(String(err));
  }
});

let bridge = null;
let wsClient = null;
try {
  bridge = await startOscUdpBridge({
    wsHost: '127.0.0.1',
    wsPort: WS_PORT,
    targetHost: '127.0.0.1',
    targetPort: UDP_PORT_PRIMARY,
  });

  const wsReplies = [];
  wsClient = new WebSocket(`ws://127.0.0.1:${bridge.wsPort}`);
  await new Promise((resolve, reject) => {
    wsClient.addEventListener('open', resolve, { once: true });
    wsClient.addEventListener('error', reject, { once: true });
  });
  wsClient.addEventListener('message', (ev) => {
    if (typeof ev.data === 'string') {
      wsReplies.push(JSON.parse(ev.data));
    }
  });

  const waitUntil = async (pred, timeoutMs = 3000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (pred()) return true;
      await new Promise((r) => setTimeout(r, 15));
    }
    return false;
  };

  // 使用真实 OscTimecodeScheduler 产生二进制 OSC 包，经 WS 转发到真实 UDP 接收端
  const oscCues = audioCuesToOscCues(
    [
      { id: 'intro', atS: 0.0, label: 'Start', action: 'marker' },
      { id: 'drop', atS: 1.5, label: 'Drop', action: 'mech', payload: 'arm:up' },
    ],
    0,
  );
  const scheduler = new OscTimecodeScheduler({ preset: 'dual', fps: 30, timecodeHz: 10, useBundles: false });

  const tick0 = scheduler.tick({
    showId: 'replay-osc-e2e',
    state: 'running',
    showTimeS: 0.0,
    playing: true,
    speedScale: 1.0,
    wallNowMs: 1000,
    estopActive: false,
    cues: oscCues,
  });
  for (const pkt of tick0.packets) wsClient.send(pkt);

  const tick1 = scheduler.tick({
    showId: 'replay-osc-e2e',
    state: 'running',
    showTimeS: 1.6,
    playing: true,
    speedScale: 1.0,
    wallNowMs: 1200,
    estopActive: false,
    cues: oscCues,
  });
  for (const pkt of tick1.packets) wsClient.send(pkt);

  // 发送畸形二进制 OSC 包：桥接必须拦截并返回 error，不得转发到 UDP
  const expectedPrimaryBeforeBad = tick0.packets.length + tick1.packets.length;
  await waitUntil(() => udpRxPrimary.length >= expectedPrimaryBeforeBad);
  wsClient.send(new Uint8Array([0x01, 0x02, 0x03]));
  const gotMalformedErr = await waitUntil(() => wsReplies.some((r) => r.type === 'error'));
  ok(
    '真实 UDP 回环收到全部 scheduler 二进制 OSC 包（state/cue/QLab/timecode）且拦截畸形二进制包',
    udpRxPrimary.length === expectedPrimaryBeforeBad &&
      gotMalformedErr &&
      udpRxPrimary.some((p) => p.kind === 'message' && p.message.address === '/roboatc/timecode') &&
      udpRxPrimary.some((p) => p.kind === 'message' && p.message.address === '/roboatc/cue/mech') &&
      udpRxPrimary.some((p) => p.kind === 'message' && p.message.address === '/cue/drop/start'),
    `rx=${udpRxPrimary.length}, expected=${expectedPrimaryBeforeBad}`,
  );

  // 动态切目标 UDP 端口到 ALT，发 #bundle 与急停 Fail-Closed
  wsClient.send(JSON.stringify({ type: 'configure', targetHost: '127.0.0.1', targetPort: UDP_PORT_ALT }));
  await waitUntil(() => wsReplies.some((r) => r.type === 'status' && r.targetPort === UDP_PORT_ALT));

  const bundleBytes = encodeOscBundle({
    timetag: { ...OSC_TIMETAG_IMMEDIATE },
    elements: [
      { kind: 'message', message: buildOscTimecodeMessage({ showTimeS: 2.0, fps: 30, playing: true }) },
      { kind: 'message', message: buildQlabCueStartMessage('202') },
    ],
  });
  wsClient.send(bundleBytes);

  // 急停瞬发（scheduler → 二进制包发往桥接）
  const estopOut = scheduler.triggerEstop({ reason: 'e2e-estop', showTimeS: 2.0, showId: 'replay-osc-e2e' });
  for (const pkt of estopOut.packets) wsClient.send(pkt);

  await waitUntil(() => udpRxAlt.length >= 1 + estopOut.packets.length);

  // 桥接进入急停锁存后，直接注入 QLab /cue/999/start 必须被桥接拒绝且不会到达 UDP
  const countBeforeBlocked = udpRxAlt.length;
  wsClient.send(encodeOscMessage(buildQlabCueStartMessage('999')));
  const blockedByBridge = await waitUntil(() =>
    wsReplies.some((r) => r.type === 'blocked' && r.reason === 'estop_latched'),
  );
  ok(
    '动态切换 UDP 目标、#bundle 传输、急停 /roboatc/estop + /panic 瞬发与桥接锁存阻断全通过',
    rxDecodeErrors.length === 0 &&
      blockedByBridge &&
      udpRxAlt.length === countBeforeBlocked &&
      udpRxAlt.some((p) => p.kind === 'bundle' && p.bundle.elements.length === 2) &&
      udpRxAlt.some((p) => p.kind === 'message' && p.message.address === '/roboatc/estop') &&
      udpRxAlt.some((p) => p.kind === 'message' && p.message.address === '/panic'),
    `altRx=${udpRxAlt.length}, blocked=${blockedByBridge}, decodeErr=${rxDecodeErrors.length}`,
  );

  // 重连到已急停锁存的桥接：首包 status 必须携带 estopLatched === true（Fail-Closed）
  const reconnectClient = new WebSocket(`ws://127.0.0.1:${bridge.wsPort}`);
  const firstStatus = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('reconnect_status_timeout')), 2000);
    reconnectClient.addEventListener(
      'message',
      (ev) => {
        clearTimeout(timer);
        resolve(JSON.parse(String(ev.data)));
      },
      { once: true },
    );
    reconnectClient.addEventListener(
      'error',
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
      { once: true },
    );
  });
  reconnectClient.close();
  ok(
    '重连已急停锁存桥接时首包 status 立即下发 estopLatched === true',
    firstStatus.type === 'status' && firstStatus.estopLatched === true,
  );
} finally {
  if (wsClient && wsClient.readyState !== WebSocket.CLOSED) {
    wsClient.close();
  }
  if (bridge) {
    await bridge.close();
  }
  await new Promise((resolve) => sockPrimary.close(() => resolve()));
  await new Promise((resolve) => sockAlt.close(() => resolve()));
}

// 5c. 异常路径防泄漏：WS 端口冲突（EADDRINUSE）时必须回滚释放已绑定的 UDP 套接字
let holderBridge = null;
let secondFailed = false;
try {
  holderBridge = await startOscUdpBridge({
    wsHost: '127.0.0.1',
    wsPort: LEAK_TEST_WS_PORT,
    targetHost: '127.0.0.1',
    targetPort: UDP_PORT_PRIMARY,
  });
  try {
    await startOscUdpBridge({
      wsHost: '127.0.0.1',
      wsPort: LEAK_TEST_WS_PORT,
      listenUdpPort: LEAK_TEST_UDP_PORT,
      targetHost: '127.0.0.1',
      targetPort: UDP_PORT_PRIMARY,
    });
  } catch {
    secondFailed = true;
  }
} finally {
  if (holderBridge) await holderBridge.close();
}

// 5d. 实查测试端口 100% 释放（含失败回滚后的 LEAK_TEST_UDP_PORT）
async function assertUdpPortFree(port) {
  const probe = dgram.createSocket('udp4');
  try {
    await bindUdp(probe, port);
    return true;
  } catch {
    return false;
  } finally {
    await new Promise((resolve) => {
      try {
        probe.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }
}

const leakPortFree = await assertUdpPortFree(LEAK_TEST_UDP_PORT);
ok(
  `WS 端口冲突启动失败时自动回滚释放已绑 UDP 端口（${LEAK_TEST_UDP_PORT} 零泄漏）`,
  secondFailed && leakPortFree,
  `secondFailed=${secondFailed}, leakPortFree=${leakPortFree}`,
);

const allUdpFree =
  (await assertUdpPortFree(UDP_PORT_PRIMARY)) &&
  (await assertUdpPortFree(UDP_PORT_ALT)) &&
  (await assertUdpPortFree(SELF_TEST_UDP_PORT));
ok(
  `退出后隔离 UDP 端口（${UDP_PORT_PRIMARY}/${UDP_PORT_ALT}/${SELF_TEST_UDP_PORT}）100% 释放可重绑`,
  allUdpFree,
);

console.log(`\nreplay-osc-check 结果: ${pass} 通过, ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
