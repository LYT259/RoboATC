// wpilog-roundtrip —— WPILOG 写入器与 JSONL 转换器的往返验证。
// 用 wpilog-parser（社区库,ADR-0006 调研确认的读取实现）读回我们写的文件:
// 校验 header/entry 目录/数据值（含字符串裸 UTF-8 线格式、showClock 去重、mech/note/ladder）逐项正确。
// 运行:node apps/console/src/wpilog-roundtrip.ts
import { jsonlToWpilog } from './wpilog-export.ts';
import { WpilogWriter, POSE2D_SCHEMA, TRANSLATION2D_SCHEMA, ROTATION2D_SCHEMA } from './wpilog.ts';

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(`断言失败: ${msg}`);
}

const { readRecords, decodeRecords, catalogEntries } = await import('wpilog-parser');

// ---- 1) 写入器基础:构造 → 内存读回（含裸 UTF-8 字符串严格校验） ----
const w = new WpilogWriter('test');
// 嵌套结构一并注册（Pose2d 引用 Translation2d/Rotation2d——缺一则结构解码排队等待）
w.addSchema('Pose2d', POSE2D_SCHEMA);
w.addSchema('Translation2d', TRANSLATION2D_SCHEMA);
w.addSchema('Rotation2d', ROTATION2D_SCHEMA);
const poseId = w.addEntry('robot/Pose2d', 'struct:Pose2d');
const dblId = w.addEntry('clock', 'double');
const strId = w.addEntry('status/text', 'string');
const boolId = w.addEntry('status/flag', 'boolean');

const sampleStrings = ['armed', '', '现场笔记：炮塔偏航校验 ✓'];
w.appendPose2d(poseId, 1_000_000, 1.5, -2.5, 0.785398);
w.appendDouble(dblId, 1_100_000, 42.5);
w.appendDouble(dblId, 1_200_000, 43.5);
w.appendString(strId, 1_300_000, sampleStrings[0]!);
w.appendString(strId, 1_400_000, sampleStrings[1]!);
w.appendString(strId, 1_500_000, sampleStrings[2]!);
w.appendBoolean(boolId, 1_600_000, true);

const buf = new Uint8Array(await w.finish().arrayBuffer());
const records = [...readRecords(buf.buffer)];
console.log(`读回 ${records.length} 条记录`);

const catalog = [...catalogEntries(records)];
console.log('目录:', JSON.stringify(catalog.map((e: { name: string; type: string }) => ({ name: e.name, type: e.type }))));
assert(catalog.some((e: { name: string }) => e.name === '/.schema/Pose2d'), 'schema entry 存在');
// parser 侧 normalizeEntryName 会补前导 /（'robot/Pose2d' → '/robot/Pose2d'）
assert(catalog.some((e: { name: string }) => e.name === '/robot/Pose2d'), 'pose entry 存在');
assert(catalog.some((e: { name: string }) => e.name === '/status/text'), 'string entry 存在');

const decoded = [...decodeRecords(records)];
const dataRecords = decoded.filter((r: { type: string }) => r.type !== 'control');
console.log(`数据记录 ${dataRecords.length} 条`);

// 校验 pose 值（struct:Pose2d → 3 doubles LE）。
// 注:wpilog-parser 2.2.0 的 structschema 解码有 name.slice(16) bug（'/.schema/' 实长 9）,
// struct 记录在其 decodeRecords 阶段被排队丢弃——故从 readRecords 的原始层直接取字节校验;
// AdvantageScope 读的是 WPILib 原生约定（逐字节对照 DataLog.cpp 实现,一致）。
const rawPose = records.find(
  (r: { kind: string; record?: { entryId: number } }) =>
    r.kind === 'data' && r.record?.entryId === poseId,
) as unknown as { record: { payload: Uint8Array } };
assert(rawPose !== undefined, 'pose 原始记录存在');
assert(rawPose.record.payload.length === 24, 'pose payload 24 字节（3×double）');
const dv = new DataView(rawPose.record.payload.buffer, rawPose.record.payload.byteOffset, rawPose.record.payload.byteLength);
assert(Math.abs(dv.getFloat64(0, true) - 1.5) < 1e-9, 'pose.x = 1.5');
assert(Math.abs(dv.getFloat64(8, true) - -2.5) < 1e-9, 'pose.y = -2.5');
assert(Math.abs(dv.getFloat64(16, true) - 0.785398) < 1e-5, 'pose.rot');
console.log('Pose2d 数值 ✓');

// 校验 double 时间序列
const dblRecs = dataRecords.filter((r: { entryId: number; type: string }) => r.entryId === dblId && r.type === 'double');
assert(dblRecs.length === 2, 'clock 两条');
assert(Math.abs((dblRecs[0] as { payload: number }).payload - 42.5) < 1e-9, 'clock[0] = 42.5');
assert(Math.abs((dblRecs[1] as { payload: number }).payload - 43.5) < 1e-9, 'clock[1] = 43.5');
console.log('double 序列 ✓');

// 严格校验 string 数据记录裸 UTF-8 线格式（零 4 字节长度前缀垃圾字节）
const rawStrRecs = records.filter(
  (r: { kind: string; record?: { entryId: number } }) =>
    r.kind === 'data' && r.record?.entryId === strId,
) as unknown as Array<{ record: { payload: Uint8Array } }>;
assert(rawStrRecs.length === sampleStrings.length, 'raw string 数量匹配');
for (let i = 0; i < sampleStrings.length; i++) {
  const expectedBytes = new TextEncoder().encode(sampleStrings[i]!);
  assert(
    rawStrRecs[i]!.record.payload.length === expectedBytes.length,
    `string[${i}] 原始字节长度精确匹配裸 UTF-8（期望 ${expectedBytes.length}, 实际 ${rawStrRecs[i]!.record.payload.length}）`,
  );
}
const strRecs = dataRecords.filter((r: { entryId: number; type: string }) => r.entryId === strId && r.type === 'string');
assert(strRecs.length === sampleStrings.length, 'decoded string 数量匹配');
for (let i = 0; i < sampleStrings.length; i++) {
  const actual = (strRecs[i] as { payload: string }).payload;
  assert(actual === sampleStrings[i], `string[${i}] 解码值严格匹配（期望 ${JSON.stringify(sampleStrings[i])}, 实际 ${JSON.stringify(actual)}）`);
}
console.log('string 裸 UTF-8 线格式与解码值 ✓');

// ---- 2) JSONL → WPILOG 全链（含 6 机 showClock 去重 + mech / note / ladder + 字符串严格解码） ----
const teams = [9001, 9002, 9003, 9004, 9005, 9006];
const lines: string[] = [
  JSON.stringify({ type: 'meta', v: 1, recordedAt: '2026-08-19T00:00:00Z', teams, showId: 'demo' }),
  JSON.stringify({ type: 'ladder', tRecMs: 50, level: 'P1', event: 'ceremony' }),
  JSON.stringify({ type: 'show', tRecMs: 100, event: 'start' }),
];
// 6 台机 × 3 个时刻 = 18 条 pose；showClock/s 只能写 3 条（非 18 条 6 倍冗余）
for (let tick = 0; tick < 3; tick++) {
  for (let i = 0; i < teams.length; i++) {
    const team = teams[i]!;
    lines.push(
      JSON.stringify({
        type: 'pose',
        tRecMs: 150 + tick * 100 + i * 2,
        tShowUs: tick * 100_000 + i * 1000,
        robot: team,
        xM: -4.2 + tick * 0.1,
        yM: -2.75 + i * 1.1,
        headingRad: 0.1,
      }),
    );
  }
}
lines.push(
  JSON.stringify({ type: 'health', tRecMs: 300, robot: 9001, health: { dsLinked: true, enabled: false, estopped: false, clockLinked: true, showState: 'armed', codeVersion: 't', fault: null } }),
  JSON.stringify({ type: 'health', tRecMs: 360, robot: 9001, health: { dsLinked: true, enabled: true, estopped: false, clockLinked: true, showState: 'running', codeVersion: 't', fault: null } }),
  JSON.stringify({ type: 'ds', tRecMs: 350, team: 9001, state: 'enabled', linked: true, batteryVolts: 12.4 }),
  JSON.stringify({ type: 'mech', tRecMs: 370, robot: 9001, channel: 'turretSpeedActual', value: 1.75 }),
  JSON.stringify({ type: 'mech', tRecMs: 380, robot: 9001, channel: 'shooterRpm', value: 3600 }),
  JSON.stringify({ type: 'note', tRecMs: 390, tShowUs: 200_000, text: '第 1 幕灯光对齐' }),
  JSON.stringify({ type: 'ladder', tRecMs: 420, level: 'P2', event: 'up' }),
  JSON.stringify({ type: 'show', tRecMs: 450, event: 'ended' }),
);

const blob = jsonlToWpilog(lines.join('\n'));
assert(blob !== null, 'jsonl→wpilog 成功');
if (blob === null) throw new Error('jsonl→wpilog 返回 null');
const full = new Uint8Array(await blob.arrayBuffer());
const records2 = [...readRecords(full.buffer)];
const catalog2 = [...catalogEntries(records2)] as Array<{ entryId: number; name: string; type: string }>;
const decoded2 = [...decodeRecords(records2)] as Array<{ entryId: number; type: string; payload: unknown }>;
const byName = new Map(catalog2.map((e) => [e.name, e.entryId]));
const valuesOf = (entryName: string): unknown[] => {
  const eid = byName.get(entryName);
  assert(eid !== undefined, `目录含 ${entryName}`);
  return decoded2.filter((r) => r.entryId === eid && r.type !== 'control').map((r) => r.payload);
};

const names = catalog2.map((e) => e.name);
console.log('全链目录:', names.join(', '));
assert(names.includes('/9001/Pose2d'), '含 /9001/Pose2d');
assert(names.includes('/showClock/s'), '含 /showClock/s');
assert(names.includes('/9001/batteryVolts'), '含 /9001/batteryVolts');
assert(names.includes('/show/events'), '含 /show/events');
assert(names.includes('/9001/mech/turretSpeedActual'), '含 /9001/mech/turretSpeedActual');
assert(names.includes('/9001/mech/shooterRpm'), '含 /9001/mech/shooterRpm');
assert(names.includes('/show/notes'), '含 /show/notes');
assert(names.includes('/safety/ladderLevel'), '含 /safety/ladderLevel');
assert(names.includes('/safety/ladderEvent'), '含 /safety/ladderEvent');
assert(names.includes('/safety/ladderScale'), '含 /safety/ladderScale');

// 断言 showClock/s 去重（6 机 × 3 拍仅写 3 条，而非 18 条）
const clockVals = valuesOf('/showClock/s') as number[];
assert(clockVals.length === 3, `showClock/s 应为 3 条（实测 ${clockVals.length} 条，禁 6 倍冗余）`);
assert(Math.abs(clockVals[0]! - 0) < 1e-9 && Math.abs(clockVals[2]! - 0.2) < 1e-9, 'showClock/s 数值递增准确');

// 严格断言全部字符串与扩展通道解码内容
assert(JSON.stringify(valuesOf('/show/events')) === JSON.stringify(['start', 'ended']), 'show/events 解码精确');
assert(JSON.stringify(valuesOf('/9001/showState')) === JSON.stringify(['armed', 'running']), '9001/showState 解码精确');
assert(JSON.stringify(valuesOf('/show/notes')) === JSON.stringify(['第 1 幕灯光对齐']), 'show/notes 解码精确');
assert(JSON.stringify(valuesOf('/safety/ladderLevel')) === JSON.stringify(['P1', 'P2']), 'safety/ladderLevel 解码精确');
assert(JSON.stringify(valuesOf('/safety/ladderEvent')) === JSON.stringify(['ceremony', 'up']), 'safety/ladderEvent 解码精确');
const ladderScales = valuesOf('/safety/ladderScale') as number[];
assert(ladderScales.length === 2 && Math.abs(ladderScales[0]! - 0.05) < 1e-9 && Math.abs(ladderScales[1]! - 0.25) < 1e-9, 'safety/ladderScale 数值精确');
const turretSpeedVals = valuesOf('/9001/mech/turretSpeedActual') as number[];
assert(turretSpeedVals.length === 1 && Math.abs(turretSpeedVals[0]! - 1.75) < 1e-9, 'mech turretSpeedActual 数值精确');
const shooterRpmVals = valuesOf('/9001/mech/shooterRpm') as number[];
assert(shooterRpmVals.length === 1 && Math.abs(shooterRpmVals[0]! - 3600) < 1e-9, 'mech shooterRpm 数值精确');

console.log(`全链 ${records2.length} 条记录 ✓`);
console.log('wpilog-roundtrip 通过 ✓');
