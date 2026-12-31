/**
 * oscTimecode —— §10.2 OSC 1.0 二进制编解码、#bundle + NTP timetag、QLab 映射、
 * 急停 fail-closed（/roboatc/estop + /panic）与 OscTimecodeScheduler 状态机单元测试。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  NTP_EPOCH_OFFSET_S,
  OSC_TIMETAG_IMMEDIATE,
  OscTimecodeScheduler,
  audioCuesToOscCues,
  buildOscCueMessage,
  buildOscEstopMessages,
  buildOscStateMessage,
  buildOscTimecodeMessage,
  buildQlabCueStartMessage,
  decodeOscBundle,
  decodeOscMessage,
  decodeOscPacket,
  encodeOscBundle,
  encodeOscMessage,
  encodeOscString,
  formatOscMessageSummary,
  formatOscTimecode,
  ntpTimetagToUnixMs,
  oscBool,
  oscFloat,
  oscInt,
  oscString,
  unixMsToNtpTimetag,
  validateOscTargetConfig,
  videoCuesToOscCues,
  type OscMessage,
} from '../src/index.ts';

test('OSC 1.0 字符串 4 字节对齐填充规则（含 4 字节整数倍必须追加 4 个 0x00）', () => {
  assert.deepEqual([...encodeOscString('')], [0, 0, 0, 0]);
  assert.deepEqual([...encodeOscString('a')], [0x61, 0, 0, 0]);
  assert.deepEqual([...encodeOscString('abc')], [0x61, 0x62, 0x63, 0]);
  assert.deepEqual([...encodeOscString('abcd')], [0x61, 0x62, 0x63, 0x64, 0, 0, 0, 0]);

  // UTF-8 多字节字符（中文 3 字节 × 2 = 6 字节 → 8 字节）
  const zh = encodeOscString('舞台');
  assert.equal(zh.length, 8);
  assert.equal(zh[6], 0);
  assert.equal(zh[7], 0);

  // 含 NUL 字节必须拒绝
  assert.throws(() => encodeOscString('bad\0str'), /NUL/);
});

test('OSC 1.0 消息二进制编解码：完整覆盖 ,s / ,i / ,f / ,T / ,F 与大端字节序', () => {
  const msg: OscMessage = {
    address: '/roboatc/test',
    args: [
      oscString('hello舞台'),
      oscInt(-42),
      oscFloat(3.5),
      oscBool(true),
      oscBool(false),
      oscInt(2147483647),
      oscInt(-2147483648),
    ],
  };

  const wire = encodeOscMessage(msg);
  assert.equal(wire.length % 4, 0);

  // 验证大端字节序：地址 "/roboatc/test"(13B → 16B) + 类型标签 ",sifTFii"(8B → 12B) + "hello舞台"(11B → 12B) = offset 40 为 -42 (0xffffffd6)
  const dv = new DataView(wire.buffer, wire.byteOffset, wire.byteLength);
  assert.equal(dv.getInt32(40, false), -42);
  assert.equal(dv.getFloat32(44, false), 3.5);
  assert.equal(dv.getInt32(48, false), 2147483647);
  assert.equal(dv.getInt32(52, false), -2147483648);

  const decoded = decodeOscMessage(wire);
  assert.deepEqual(decoded, msg);

  // 空参数消息（如 QLab /panic）
  const panicWire = encodeOscMessage({ address: '/panic', args: [] });
  assert.equal(panicWire.length, 12); // "/panic\0\0"(8) + ",\0\0\0"(4)
  assert.deepEqual(decodeOscMessage(panicWire), { address: '/panic', args: [] });
});

test('OSC 1.0 非法输入 Fail-Closed：非法地址、非有限浮点、截断包、非零填充与冗余字节', () => {
  assert.throws(() => encodeOscMessage({ address: 'no-slash', args: [] }));
  assert.throws(() => encodeOscMessage({ address: '/has space', args: [] }));
  assert.throws(() => encodeOscMessage({ address: '/bad', args: [oscFloat(Number.NaN)] }));
  assert.throws(() => encodeOscMessage({ address: '/bad', args: [oscFloat(Number.POSITIVE_INFINITY)] }));
  assert.throws(() => encodeOscMessage({ address: '/bad', args: [oscInt(1.5)] }));
  assert.throws(() => encodeOscMessage({ address: '/bad', args: [oscInt(2147483648)] }));

  const valid = encodeOscMessage({ address: '/ok', args: [oscInt(7)] });
  // 截断
  assert.throws(() => decodeOscMessage(valid.subarray(0, valid.length - 1)));
  assert.throws(() => decodeOscMessage(valid.subarray(0, valid.length - 4)));
  // 填充位篡改非零
  const badPad = new Uint8Array(valid);
  badPad[3] = 0x01; // "/ok" 后的 NUL 位
  assert.throws(() => decodeOscMessage(badPad));
  // 尾部多出 4 字节冗余
  const trailing = new Uint8Array(valid.length + 4);
  trailing.set(valid, 0);
  assert.throws(() => decodeOscMessage(trailing));
  // 损坏 float32 = NaN
  const nanWire = encodeOscMessage({ address: '/f', args: [oscFloat(1.0)] });
  new DataView(nanWire.buffer).setUint32(nanWire.length - 4, 0x7fc00000, false);
  assert.throws(() => decodeOscMessage(nanWire), /NaN|非有限/);
});

test('OSC 1.0 #bundle + NTP timetag 编解码、立即时间戳与嵌套 bundle 往返', () => {
  const unixMs = Date.UTC(2026, 11, 31, 15, 30, 45, 500);
  const tag = unixMsToNtpTimetag(unixMs);
  assert.equal(tag.seconds, Math.floor(unixMs / 1000) + NTP_EPOCH_OFFSET_S);
  assert.equal(tag.fraction, 0x80000000); // 0.5s 精确等于 2^31
  const roundtripMs = ntpTimetagToUnixMs(tag);
  assert.ok(roundtripMs !== null && Math.abs(roundtripMs - unixMs) < 0.01);
  assert.equal(ntpTimetagToUnixMs(OSC_TIMETAG_IMMEDIATE), null);

  // 进位边界：999.9999999ms 进位不产生 fraction >= 2^32
  const nearRollover = unixMsToNtpTimetag(1700000000999.9999);
  assert.ok(nearRollover.fraction <= 0xffffffff);

  const innerBundle = {
    timetag: { ...OSC_TIMETAG_IMMEDIATE },
    elements: [{ kind: 'message' as const, message: buildQlabCueStartMessage('c1') }],
  };
  const outer = {
    timetag: tag,
    elements: [
      { kind: 'message' as const, message: buildOscTimecodeMessage({ showTimeS: 12.5, fps: 30, playing: true, speedScale: 1 }) },
      { kind: 'bundle' as const, bundle: innerBundle },
    ],
  };

  const wire = encodeOscBundle(outer);
  assert.equal(wire.length % 4, 0);
  const decoded = decodeOscPacket(wire);
  assert.equal(decoded.kind, 'bundle');
  assert.deepEqual(decoded.bundle.timetag, tag);
  assert.equal(decoded.bundle.elements.length, 2);
  assert.equal(decoded.bundle.elements[0]!.kind, 'message');
  assert.equal(decoded.bundle.elements[1]!.kind, 'bundle');

  // 篡改子包大小越界 → 必须拒绝
  const corrupt = new Uint8Array(wire);
  new DataView(corrupt.buffer).setInt32(16, 99999, false);
  assert.throws(() => decodeOscBundle(corrupt));
});

test('舞台演出消息构建与 QLab 兼容映射（含 /roboatc/timecode、/cue/<kind>、/state、QLab /cue/<id>/start 与急停 /panic）', () => {
  assert.equal(formatOscTimecode(0, 30), '00:00:00:00');
  assert.equal(formatOscTimecode(3661.5, 30), '01:01:01:15');

  const tc = buildOscTimecodeMessage({ showTimeS: 10.5, fps: 30, playing: true, speedScale: 0.5 });
  assert.equal(tc.address, '/roboatc/timecode');
  assert.equal(tc.args.length, 6);
  assert.deepEqual(tc.args[1], oscString('00:00:10:15'));
  assert.deepEqual(tc.args[2], oscInt(315));
  assert.deepEqual(tc.args[4], oscBool(true));

  const cue = buildOscCueMessage({
    id: 'drop-1',
    showTimeS: 4.25,
    kind: 'mech',
    label: '炮塔展开',
    source: 'audio',
    payload: 'turret:90',
  });
  assert.equal(cue.address, '/roboatc/cue/mech');
  assert.deepEqual(cue.args[0], oscString('drop-1'));
  assert.deepEqual(cue.args[4], oscString('turret:90'));

  // QLab 映射与路径穿越清洗
  assert.deepEqual(buildQlabCueStartMessage('101'), { address: '/cue/101/start', args: [] });
  assert.deepEqual(buildQlabCueStartMessage('../bad/id', 'ws 01'), {
    address: '/workspace/ws_01/cue/bad_id/start',
    args: [],
  });

  const st = buildOscStateMessage({ state: 'running', showId: 'demo-wave', showTimeS: 3.0, estopActive: false });
  assert.equal(st.address, '/roboatc/state');
  assert.deepEqual(st.args[3], oscBool(false));

  const estopMsgs = buildOscEstopMessages({ reason: 'operator-estop', showTimeS: 15.2, showId: 'demo', qlabWorkspaceId: 'main' });
  assert.deepEqual(
    estopMsgs.map((m) => m.address),
    ['/roboatc/estop', '/workspace/main/panic', '/panic', '/roboatc/state'],
  );
  assert.deepEqual(estopMsgs[0]!.args[0], oscBool(true));
  assert.deepEqual(estopMsgs[3]!.args[0], oscString('estopped'));
  assert.ok(formatOscMessageSummary(tc).startsWith('/roboatc/timecode [,fsifTf]'));
});

test('audioCuesToOscCues 与 videoCuesToOscCues 与音视频 offsetS 偏移公式 100% 对齐', () => {
  const aCues = audioCuesToOscCues(
    [
      { id: 'a1', atS: 1.0, label: 'Intro', action: 'marker' },
      { id: 'a2', atS: 3.5, label: 'Turret', action: 'mech', payload: '90' },
    ],
    2.0,
  );
  assert.deepEqual(
    aCues.map((c) => [c.id, c.showTimeS, c.kind]),
    [
      ['a1', 3.0, 'marker'],
      ['a2', 5.5, 'mech'],
    ],
  );

  const vCues = videoCuesToOscCues(
    [
      { id: 'v1', atS: 0.5, endS: 2.0, label: 'Fade', kind: 'blackout' },
      { id: 'v2', atS: 4.0, label: 'Title', kind: 'overlay', text: 'Act 1' },
    ],
    -0.5,
  );
  assert.deepEqual(
    vCues.map((c) => [c.id, c.showTimeS, c.kind, c.payload]),
    [
      ['v1', 0, 'blackout', undefined],
      ['v2', 3.5, 'overlay', 'Act 1'],
    ],
  );
});

test('OscTimecodeScheduler：时间码节流、卡点去重、seek/stop 清零与急停 Fail-Closed 锁存不自动恢复', () => {
  const cues = [
    { id: 'c0', showTimeS: 0.0, kind: 'marker', label: 'Start', source: 'audio' as const },
    { id: 'c1', showTimeS: 1.0, kind: 'mech', label: 'Drop', source: 'audio' as const, qlabCueId: '10' },
    { id: 'c2', showTimeS: 2.0, kind: 'blackout', label: 'Dark', source: 'video' as const, qlabCueId: '20' },
  ];

  const sched = new OscTimecodeScheduler({ preset: 'dual', fps: 30, timecodeHz: 10, useBundles: false });

  // t=0.0s, wall=1000ms → 发 state(running) + c0(dual: /roboatc/cue/marker + /cue/c0/start) + timecode
  const r0 = sched.tick({ showId: 's1', state: 'running', showTimeS: 0.0, playing: true, wallNowMs: 1000, estopActive: false, cues });
  assert.deepEqual(
    r0.messages.map((m) => m.address),
    ['/roboatc/state', '/roboatc/cue/marker', '/cue/c0/start', '/roboatc/timecode'],
  );
  assert.equal(r0.packets.length, 4);

  // t=0.05s, wall=1050ms（距上次仅 50ms < 100ms 节流窗）→ 节流不发时间码，不重复发 c0
  const r1 = sched.tick({ showId: 's1', state: 'running', showTimeS: 0.05, playing: true, wallNowMs: 1050, estopActive: false, cues });
  assert.equal(r1.messages.length, 0);

  // t=1.05s, wall=1100ms → 到达节流窗 + 命中 c1
  const r2 = sched.tick({ showId: 's1', state: 'running', showTimeS: 1.05, playing: true, wallNowMs: 1100, estopActive: false, cues });
  assert.deepEqual(
    r2.messages.map((m) => m.address),
    ['/roboatc/cue/mech', '/cue/10/start', '/roboatc/timecode'],
  );

  // 同一时刻重进 tick → c1 已去重，绝不重复触发
  const r2Dup = sched.tick({ showId: 's1', state: 'running', showTimeS: 1.05, playing: true, wallNowMs: 1250, estopActive: false, cues });
  assert.deepEqual(
    r2Dup.messages.map((m) => m.address),
    ['/roboatc/timecode'],
  );

  // 回跳 seek 到 0.5s → 自动清零去重集合并立刻刷新时间码（不触发 0.0s 历史卡点）
  const rSeek = sched.tick({ showId: 's1', state: 'running', showTimeS: 0.5, playing: true, wallNowMs: 1260, estopActive: false, cues });
  assert.equal(rSeek.seekDetected, true);
  assert.deepEqual(
    rSeek.messages.map((m) => m.address),
    ['/roboatc/timecode'],
  );

  // 从 0.5s 再推进过 1.0s → c1 因 seek 清零而重新触发
  const rAfterSeek = sched.tick({ showId: 's1', state: 'running', showTimeS: 1.1, playing: true, wallNowMs: 1400, estopActive: false, cues });
  assert.deepEqual(
    rAfterSeek.messages.map((m) => m.address),
    ['/roboatc/cue/mech', '/cue/10/start', '/roboatc/timecode'],
  );

  // 触发急停 → 立即发送 /roboatc/estop + /panic + /roboatc/state(estopped)
  const rEstop = sched.tick({
    showId: 's1',
    state: 'running',
    showTimeS: 1.2,
    playing: true,
    wallNowMs: 1410,
    estopActive: true,
    estopReason: 'hw-estop',
    cues,
  });
  assert.equal(rEstop.estopEmitted, true);
  assert.deepEqual(
    rEstop.messages.map((m) => m.address),
    ['/roboatc/estop', '/panic', '/roboatc/state'],
  );
  assert.equal(sched.getSnapshot().estopLatched, true);

  // 急停信号回落 estopActive=false → Fail-Closed 绝不自动恢复，越过 c2 也不发任何消息！
  const rSuppressed = sched.tick({
    showId: 's1',
    state: 'running',
    showTimeS: 2.5,
    playing: true,
    wallNowMs: 2000,
    estopActive: false,
    cues,
  });
  assert.equal(rSuppressed.suppressedByEstop, true);
  assert.equal(rSuppressed.messages.length, 0);
  assert.equal(sched.getSnapshot().estopLatched, true);

  // 未确认解除被拒绝
  assert.equal(sched.clearEstopLatch(false), false);
  assert.equal(sched.getSnapshot().estopLatched, true);

  // 显式确认解除后才恢复，且不会自动发 /start 或历史卡点
  assert.equal(sched.clearEstopLatch(true), true);
  assert.equal(sched.getSnapshot().estopLatched, false);

  // stop 后清零去重集合，重新从 0 播放可再次触发 c0
  const rStop = sched.tick({ showId: 's1', state: 'stopped', showTimeS: 0, playing: false, wallNowMs: 2200, estopActive: false, cues });
  assert.equal(sched.getSnapshot().firedCueCount, 0);
  assert.ok(rStop.messages.some((m) => m.address === '/roboatc/timecode'));

  const rRestart = sched.tick({ showId: 's1', state: 'running', showTimeS: 0.0, playing: true, wallNowMs: 2400, estopActive: false, cues });
  assert.ok(rRestart.messages.some((m) => m.address === '/cue/c0/start'));
});

test('OscTimecodeScheduler 打包 #bundle 模式与目标配置校验', () => {
  const sched = new OscTimecodeScheduler({ preset: 'roboatc', useBundles: true, timecodeHz: 10 });
  const out = sched.tick({
    showId: 'bundle-show',
    state: 'running',
    showTimeS: 0.0,
    playing: true,
    wallNowMs: Date.UTC(2026, 11, 31, 12, 0, 0),
    estopActive: false,
  });
  assert.equal(out.packets.length, 1);
  const pkt = decodeOscPacket(out.packets[0]!);
  assert.equal(pkt.kind, 'bundle');
  assert.equal(pkt.bundle.elements.length, 2); // state + timecode

  assert.equal(validateOscTargetConfig({ host: '127.0.0.1', port: 53000, preset: 'qlab' }).ok, true);
  assert.equal(validateOscTargetConfig({ host: '0.0.0.0', port: 53000 }).ok, false);
  assert.equal(validateOscTargetConfig({ host: '127.0.0.1', port: 70000 }).ok, false);
  assert.equal(validateOscTargetConfig({ host: 'http://bad', port: 53000 }).ok, false);
});

test('边界安全：深层嵌套 #bundle 深度保护、notifySeek/notifyStop 与重复急停重发 /panic', () => {
  // 构造超过 OSC_MAX_BUNDLE_DEPTH (8) 的嵌套 bundle 必须被编码器拒绝
  let deep: { kind: 'bundle'; bundle: { timetag: typeof OSC_TIMETAG_IMMEDIATE; elements: Array<{ kind: 'bundle'; bundle: any } | { kind: 'message'; message: OscMessage }> } } = {
    kind: 'bundle',
    bundle: { timetag: { ...OSC_TIMETAG_IMMEDIATE }, elements: [{ kind: 'message', message: { address: '/ok', args: [] } }] },
  };
  for (let i = 0; i < 10; i++) {
    deep = { kind: 'bundle', bundle: { timetag: { ...OSC_TIMETAG_IMMEDIATE }, elements: [deep] } };
  }
  assert.throws(() => encodeOscBundle(deep.bundle), /嵌套深度/);

  // qlab 预设仅发 QLab /cue/<id>/start（不发 /roboatc/cue/*），但急停仍发 /roboatc/estop + /panic
  const qlabSched = new OscTimecodeScheduler({ preset: 'qlab', timecodeHz: 10 });
  const cues = [{ id: 'q1', showTimeS: 1.0, kind: 'marker', label: 'Cue 1', source: 'audio' as const }];
  const t1 = qlabSched.tick({ showId: 'q', state: 'running', showTimeS: 1.2, playing: true, wallNowMs: 1000, estopActive: false, cues });
  assert.ok(t1.messages.some((m) => m.address === '/cue/q1/start'));
  assert.ok(!t1.messages.some((m) => m.address === '/roboatc/cue/marker'));

  // 显式 notifySeek 清零去重集合，前进再次触发 q1
  qlabSched.notifySeek(0.5);
  assert.equal(qlabSched.getSnapshot().firedCueCount, 0);
  const t2 = qlabSched.tick({ showId: 'q', state: 'running', showTimeS: 1.1, playing: true, wallNowMs: 1200, estopActive: false, cues });
  assert.ok(t2.messages.some((m) => m.address === '/cue/q1/start'));

  // 显式 notifyStop 清零去重集合
  qlabSched.notifyStop();
  assert.equal(qlabSched.getSnapshot().firedCueCount, 0);

  // 连续按两次急停按钮：每次 triggerEstop 都立即重发 /roboatc/estop + /panic（保障丢包下安全）
  const e1 = qlabSched.triggerEstop({ reason: 'first', showTimeS: 1.1 });
  const e2 = qlabSched.triggerEstop({ reason: 'second', showTimeS: 1.1 });
  assert.ok(e1.messages.some((m) => m.address === '/panic'));
  assert.ok(e2.messages.some((m) => m.address === '/panic'));
  assert.equal(qlabSched.getSnapshot().stats.estopsSent, 2);

  // 外部桥接已急停锁存时调用 latchExternalEstop：不重复递增 estopsSent，立即 fail-closed 拦截后续卡点
  const extSched = new OscTimecodeScheduler({ preset: 'dual', timecodeHz: 10 });
  extSched.latchExternalEstop();
  assert.equal(extSched.getSnapshot().estopLatched, true);
  assert.equal(extSched.getSnapshot().stats.estopsSent, 0);
  const blocked = extSched.tick({ showId: 'q', state: 'running', showTimeS: 1.5, playing: true, wallNowMs: 2000, estopActive: false, cues });
  assert.equal(blocked.suppressedByEstop, true);
  assert.equal(blocked.messages.length, 0);
  assert.equal(extSched.clearEstopLatch(true), true);
  assert.equal(extSched.getSnapshot().estopLatched, false);
});
