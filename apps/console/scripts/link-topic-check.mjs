/**
 * link-topic-check —— §10.6 链路质量诊断引擎 + §8.5 通用 NT4 Topic 浏览器全面单元测试。
 *
 * 同时兼容：
 *  1) 直接 Node 运行：`node apps/console/scripts/link-topic-check.mjs`（Node ≥23.6 原生 type-stripping）
 *  2) esbuild 打包运行（Wave 2 接入 `scripts/regression.mjs` 单元门禁）
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_LINK_THRESHOLDS,
  LinkQualityAggregator,
  RingBuffer,
  computePercentileSorted,
} from '../src/linkQuality.ts';
import {
  TopicBrowserStore,
  buildPinToChartPayloadFromEntry,
  buildTopicTree,
  collectAllBranchPaths,
  escapeCsvCell,
  exportTopicHistoryToCsv,
  exportTopicsToCsv,
  exportTopicsToJson,
  extractAvailableRobots,
  filterTopics,
  flattenVisibleTree,
  formatTopicValue,
  inferRobotFromTopicPath,
  normalizeTopicPath,
} from '../src/topicBrowserModel.ts';

let pass = 0;
let fail = 0;

function ok(name, cond, detail = '') {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    console.error(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function approx(a, b, tol = 1e-6) {
  return typeof a === 'number' && typeof b === 'number' && Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= tol;
}

/** 轻量 RFC 4180 CSV 解析器（验证导出结果可无损反解析） */
function parseCsvRfc4180(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\r' && text[i + 1] === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      i++;
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

console.log('=== [1/3] §10.6 链路质量诊断引擎（linkQuality.ts） ===');

// 1.1 有界环形缓冲容量上限与 FIFO 覆盖
{
  const rb = new RingBuffer(64);
  for (let i = 0; i < 5000; i++) rb.push(i);
  const arr = rb.toArray();
  ok(
    'RingBuffer 高频写入 5000 次严格维持容量上限 64 且保留最新 FIFO 序列',
    rb.length === 64 && arr.length === 64 && arr[0] === 4936 && arr[63] === 4999 && rb.last() === 4999,
    `len=${rb.length}, first=${arr[0]}, last=${arr[arr.length - 1]}`,
  );

  rb.pruneBefore(4980, (x) => x);
  const afterPrune = rb.toArray();
  ok(
    'RingBuffer.pruneBefore 精确淘汰过期样本',
    rb.length === 20 && afterPrune[0] === 4980 && afterPrune[19] === 4999,
    `len=${rb.length}, first=${afterPrune[0]}`,
  );
}

// 1.2 RTT min / avg / p95 / max 与滑动窗口过期
{
  const agg = new LinkQualityAggregator({ windowMs: 10_000, maxRttSamples: 200 });
  // 20 个样本：1..19ms + 1 个 100ms 尖峰
  const samples = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 100];
  samples.forEach((v, i) => agg.recordRtt(8810, v, 1000 + i * 100));
  const m = agg.getRobotMetrics(8810, 3000);
  // 排序后 index 18 (ceil(0.95*20)-1=18) 为 19ms，avg = (190 + 100)/20 = 14.5ms
  ok(
    '单机 RTT min/avg/p95/max/last 计算精确',
    m !== null &&
      m.rtt.sampleCount === 20 &&
      m.rtt.minMs === 1 &&
      approx(m.rtt.avgMs, 14.5) &&
      m.rtt.p95Ms === 19 &&
      m.rtt.maxMs === 100 &&
      m.rtt.lastMs === 100,
    JSON.stringify(m?.rtt),
  );

  // 20 个样本 + 2 个 120ms 尖峰 → p95 抬升至 120ms
  const sortedTest = [...Array.from({ length: 18 }, (_, i) => i + 1), 120, 125];
  ok(
    'computePercentileSorted 对 95% 分位尖峰敏感且单调有界',
    computePercentileSorted(sortedTest, 0.95) === 120 && computePercentileSorted([], 0.95) === null,
  );

  // 窗口推进至 15_000ms（1000..2900ms 全部落出 10s 窗口），仅加入新样本 5ms / 7ms
  agg.recordRtt(8810, 5, 14_500);
  agg.recordRtt(8810, 7, 14_900);
  const mLater = agg.getRobotMetrics(8810, 15_000);
  ok(
    '滑动窗口淘汰旧尖峰后 RTT 统计自动回落到新窗口样本',
    mLater !== null &&
      mLater.rtt.sampleCount === 2 &&
      mLater.rtt.minMs === 5 &&
      approx(mLater.rtt.avgMs, 6) &&
      mLater.rtt.maxMs === 7 &&
      mLater.rtt.p95Ms === 7,
    JSON.stringify(mLater?.rtt),
  );
}

// 1.3 抖动（jitter）计算与 Sparkline 曲线序列
{
  const agg = new LinkQualityAggregator({ windowMs: 60_000 });
  // RTT: 10 -> 20 -> 12 -> 24 => 瞬时抖动 |10|=10, |-8|=8, |12|=12 => 平均 10ms，最大 12ms
  agg.recordRtt(9001, 10, 1000);
  agg.recordRtt(9001, 20, 1100);
  agg.recordRtt(9001, 12, 1200);
  agg.recordRtt(9001, 24, 1300);
  const m = agg.getRobotMetrics(9001, 1500);
  ok(
    '抖动 jitterMs/maxJitterMs 与 Sparkline 时序长度精确',
    m !== null &&
      approx(m.jitterMs, 10) &&
      approx(m.maxJitterMs, 12) &&
      m.rttSeries.length === 4 &&
      m.jitterSeries.length === 3 &&
      m.jitterSeries.every((p) => Number.isFinite(p.tMs) && Number.isFinite(p.v)),
    `jitter=${m?.jitterMs}, maxJitter=${m?.maxJitterMs}, series=${m?.jitterSeries.length}`,
  );

  // 断连重连后清空旧 RTT 抖动基线，不因跨断连间隔虚报抖动
  const aggReconn = new LinkQualityAggregator({ windowMs: 10_000 });
  aggReconn.recordConnectionState(9005, { ntConnected: true }, 1000);
  aggReconn.recordRtt(9005, 5, 1100);
  aggReconn.recordConnectionState(9005, { ntConnected: false }, 2000);
  aggReconn.recordConnectionState(9005, { ntConnected: true }, 3000);
  aggReconn.recordRtt(9005, 45, 3100);
  aggReconn.recordRtt(9005, 47, 3200);
  const mClean = aggReconn.getRobotMetrics(9005, 3300);
  ok(
    '断连重连后重建抖动基线（仅统计重连后 |47-45|=2ms，不跨断连虚报 |45-5|=40ms）',
    mClean !== null && approx(mClean.jitterMs, 2) && mClean.jitterSeries.length === 1,
    `jitter=${mClean?.jitterMs}, series=${mClean?.jitterSeries.length}`,
  );
}

// 1.4 丢包率（探测结果 + 序号跳变 + 乱序/重启防护）
{
  const agg = new LinkQualityAggregator({ windowMs: 30_000, maxProbeSamples: 100 });
  for (let i = 0; i < 8; i++) agg.recordPacketOutcome(9002, true, 1000 + i * 100);
  agg.recordPacketLoss(9002, 2, 1900);
  const m1 = agg.getRobotMetrics(9002, 2000);
  ok(
    '探测丢包率 2/10 精确等于 20.0%',
    m1 !== null && m1.packetsReceived === 8 && m1.packetsLost === 2 && approx(m1.packetLossPct, 20),
    `loss=${m1?.packetLossPct}%`,
  );

  // 序号跳变：seq 1, 2, 5, 6 => 丢失 3,4 共 2 包，收到 4 包，总计 6 包 => 33.333%
  const aggSeq = new LinkQualityAggregator({ windowMs: 30_000 });
  aggSeq.recordSequence(8810, 1, 1000);
  aggSeq.recordSequence(8810, 2, 1100);
  aggSeq.recordSequence(8810, 5, 1400);
  aggSeq.recordSequence(8810, 6, 1500);
  const mSeq = aggSeq.getRobotMetrics(8810, 1600);
  ok(
    '包序号跳变自动识别丢包（seq 1,2,5,6 -> 33.33%）',
    mSeq !== null && mSeq.packetsReceived === 4 && mSeq.packetsLost === 2 && approx(mSeq.packetLossPct, (2 / 6) * 100, 1e-4),
    `rx=${mSeq?.packetsReceived}, lost=${mSeq?.packetsLost}, pct=${mSeq?.packetLossPct}`,
  );

  // 重连重启导致序号归零不产生负丢包
  aggSeq.recordSequence(8810, 0, 1700);
  const mReset = aggSeq.getRobotMetrics(8810, 1800);
  ok(
    '序号回绕/重启安全重置基线且丢包率保持合法区间 [0,100]',
    mReset !== null && mReset.packetsLost === 2 && mReset.packetsReceived === 5 && mReset.packetLossPct >= 0 && mReset.packetLossPct <= 100,
  );
}

// 1.5 NT4 吞吐（msg/s 与 bytes/s）时间桶聚合与静默衰减
{
  const agg = new LinkQualityAggregator({ windowMs: 60_000, throughputWindowMs: 5_000, throughputBucketMs: 100 });
  // 持续 10 秒，每 100ms 收到 5 条消息（50 msg/s），每条 40 字节（2000 B/s）
  for (let t = 0; t < 10_000; t += 100) {
    agg.recordMessage(8810, 5, 200, t);
  }
  const mSteady = agg.getRobotMetrics(8810, 9_950);
  ok(
    'NT4 稳态吞吐 50 msg/s 与 2000 B/s 准确统计',
    mSteady !== null && approx(mSteady.msgPerSec, 50, 1.5) && approx(mSteady.bytesPerSec, 2000, 60),
    `msg/s=${mSteady?.msgPerSec}, B/s=${mSteady?.bytesPerSec}`,
  );

  // 静默 6 秒后窗口归零
  const mIdle = agg.getRobotMetrics(8810, 16_500);
  ok(
    'NT4 流量停止超过吞吐窗口后衰减为 0 msg/s',
    mIdle !== null && mIdle.msgPerSec === 0 && mIdle.bytesPerSec === 0,
    `msg/s=${mIdle?.msgPerSec}`,
  );
}

// 1.6 断连/重连事件时间线、容量上限与综合健康评级
{
  const agg = new LinkQualityAggregator({ windowMs: 30_000, maxEventsPerRobot: 10, maxGlobalEvents: 16 });
  agg.ingestSnapshot(
    {
      robot: 8810,
      linked: true,
      connected: true,
      live: true,
      rttMs: 6,
      health: {
        dsLinked: true,
        enabled: false,
        estopped: false,
        clockLinked: true,
        showState: 'idle',
        codeVersion: '2026.1',
        fault: null,
      },
      ds: { team: 8810, state: 'disabled', linked: true, batteryVolts: 12.6 },
    },
    1000,
  );
  const mHealthy = agg.getRobotMetrics(8810, 1100);
  ok(
    '正常在线低延迟单机综合评级为 healthy 且 0 告警',
    mHealthy !== null && mHealthy.grade === 'healthy' && mHealthy.alerts.length === 0,
    `grade=${mHealthy?.grade}, alerts=${mHealthy?.alerts.length}`,
  );

  // RTT 升到 45ms → degraded
  agg.recordRtt(8810, 45, 1200);
  agg.recordRtt(8810, 46, 1300);
  const mDegraded = agg.getRobotMetrics(8810, 1400);
  ok(
    'RTT 超过降级阈值（≥30ms）评级降为 degraded 并产出 high_rtt 告警',
    mDegraded !== null &&
      mDegraded.grade === 'degraded' &&
      mDegraded.alerts.some((a) => a.code === 'high_rtt' && a.severity === 'warn'),
    `grade=${mDegraded?.grade}`,
  );

  // NT4 + DS 断连 → critical，记录断连事件；再重连 → 记录重连事件
  agg.recordConnectionState(8810, { ntConnected: false, dsLinked: false, clockLinked: false }, 2000, '网口脱落');
  const mCrit = agg.getRobotMetrics(8810, 2100);
  ok(
    'NT4/DS/时钟断连评级为 critical 且生成断连事件与排障告警',
    mCrit !== null &&
      mCrit.grade === 'critical' &&
      mCrit.disconnectsInWindow === 3 &&
      mCrit.alerts.some((a) => a.code === 'nt_disconnected') &&
      mCrit.alerts.some((a) => a.code === 'ds_lost') &&
      mCrit.events.some((e) => e.kind === 'nt_disconnected' && e.detail === '网口脱落'),
    `grade=${mCrit?.grade}, disc=${mCrit?.disconnectsInWindow}`,
  );

  agg.recordConnectionState(8810, { ntConnected: true, dsLinked: true, clockLinked: true }, 3000);
  const mReconn = agg.getRobotMetrics(8810, 3100);
  ok(
    '重连后时间线记录 nt_connected/ds_linked/clock_linked 完整恢复轨迹',
    mReconn !== null &&
      mReconn.events.some((e) => e.kind === 'nt_connected') &&
      mReconn.events.some((e) => e.kind === 'ds_linked') &&
      mReconn.events.some((e) => e.kind === 'clock_linked'),
  );

  // 高频抖动断连 60 次 → 事件缓冲严格受 maxEventsPerRobot / maxGlobalEvents 封顶
  for (let i = 0; i < 60; i++) {
    agg.recordConnectionState(8810, { ntConnected: i % 2 === 0 }, 4000 + i * 50);
  }
  const fleet = agg.getFleetSummary(8000);
  const r8810 = fleet.robots.find((r) => r.robot === 8810);
  ok(
    '高频断连风暴下事件时间线严格遵守容量上限，无内存泄漏',
    r8810 !== undefined && r8810.events.length === 10 && fleet.events.length === 16,
    `robotEvents=${r8810?.events.length}, globalEvents=${fleet.events.length}`,
  );
}

// 1.7 异常输入（NaN / Infinity / -Infinity / 负值 / 非法队号）fail-safe 容错
{
  const agg = new LinkQualityAggregator();
  agg.recordRtt(8810, 12, 1000);
  const badChecks = [
    agg.recordRtt(8810, Number.NaN, 1100),
    agg.recordRtt(8810, Number.POSITIVE_INFINITY, 1200),
    agg.recordRtt(8810, Number.NEGATIVE_INFINITY, 1300),
    agg.recordRtt(8810, -5, 1400),
    agg.recordRtt(8810, 10, Number.NaN),
    agg.recordRtt(-1, 10, 1500),
    agg.recordRtt(0, 10, 1500),
    agg.recordRtt(1.5, 10, 1500),
    agg.recordPacketLoss(8810, -3, 1600),
    agg.recordPacketLoss(8810, Number.NaN, 1600),
    agg.recordPacketLoss(8810, Number.POSITIVE_INFINITY, 1600),
    agg.recordMessage(8810, -10, 100, 1700),
    agg.recordMessage(8810, 5, -50, 1700),
    agg.recordMessage(8810, Number.NaN, 10, 1700),
    agg.recordSequence(8810, -1, 1800),
    agg.recordSequence(8810, 2.5, 1800),
  ];
  const m = agg.getRobotMetrics(8810, 2000);
  ok(
    '全部 16 类 NaN/Infinity/负值/非法队号输入均被 fail-safe 拒绝且不污染统计结果',
    badChecks.every((r) => r === false) &&
      agg.rejectedSampleCount === badChecks.length &&
      m !== null &&
      m.rtt.sampleCount === 1 &&
      m.rtt.avgMs === 12 &&
      m.packetLossPct === 0 &&
      m.msgPerSec === 0,
    `rejected=${agg.rejectedSampleCount}, rtt=${JSON.stringify(m?.rtt)}`,
  );

  // ingestSnapshot 对 rttMs = -1（RobotState 未知约定）不误判为坏数据
  const beforeRej = agg.rejectedSampleCount;
  agg.ingestSnapshot({ robot: 9003, linked: false, connected: false, live: false, rttMs: -1 }, 2500);
  ok(
    'ingestSnapshot 识别 RobotState.rttMs=-1 为“未测量”且未启连机器人不误报 critical',
    agg.rejectedSampleCount === beforeRej && agg.getRobotMetrics(9003, 2600)?.grade === 'healthy',
  );

  // 急停状态 fail-closed 判为 critical
  agg.ingestSnapshot(
    {
      robot: 9004,
      linked: true,
      connected: true,
      live: true,
      rttMs: 4,
      ds: { team: 9004, state: 'estopped', linked: true, batteryVolts: 12.4 },
    },
    3000,
  );
  const mEstop = agg.getRobotMetrics(9004, 3100);
  ok(
    '急停锁存状态 fail-closed 判为 critical 并产生 estop_latched 告警',
    mEstop !== null && mEstop.estopped === true && mEstop.grade === 'critical' && mEstop.alerts.some((a) => a.code === 'estop_latched'),
  );
}

console.log('\n=== [2/3] §8.5 通用 NT4 Topic 浏览器模型（topicBrowserModel.ts） ===');

// 2.1 路径归一化、机器人推断、分层树构建与自然排序
{
  ok(
    'normalizeTopicPath 规范化多余斜杠与首尾空白',
    normalizeTopicPath('  //roboatc//8810/pose/  ') === '/roboatc/8810/pose' &&
      normalizeTopicPath('SmartDashboard/gyro') === '/SmartDashboard/gyro' &&
      normalizeTopicPath('   ') === '',
  );
  ok(
    'inferRobotFromTopicPath 准确提取队号并识别全局主题',
    inferRobotFromTopicPath('/roboatc/8810/pose') === 8810 &&
      inferRobotFromTopicPath('/roboatc/9001/telemetry/turretVoltage') === 9001 &&
      inferRobotFromTopicPath('/roboatc/clock') === null &&
      inferRobotFromTopicPath('/SmartDashboard/matchTime') === null,
  );

  const store = new TopicBrowserStore({ maxHistoryPoints: 50, maxTopics: 20, maxWatched: 4 });
  store.upsertBatch([
    { name: '/roboatc/9010/pose', type: 'double[]', value: [1000, 1.2, 0.5, 0.1], updatedAtMs: 1000 },
    { name: '/roboatc/8810/pose', type: 'double[]', value: [1000, 0.0, 0.0, 0.0], updatedAtMs: 1000 },
    { name: '/roboatc/8810/telemetry/turretVoltage', type: 'double', value: 11.8, updatedAtMs: 1000 },
    { name: '/roboatc/8810/telemetry/turretSpeedActual', type: 'double', value: 32.5, updatedAtMs: 1000 },
    { name: '/roboatc/clock', type: 'json', value: '{"tShowUs":1000,"running":true}', updatedAtMs: 1000 },
    { name: '/SmartDashboard/arm/enabled', type: 'boolean', value: true, updatedAtMs: 1000 },
    // 混合节点：既是目录也是 topic
    { name: '/roboatc/8810', type: 'string', value: 'online', updatedAtMs: 1000 },
  ]);

  const all = store.listTopics();
  const tree = buildTopicTree(all);
  const roboatcNode = tree.find((n) => n.segment === 'roboatc');
  const robot8810Node = roboatcNode?.children.find((n) => n.segment === '8810');
  const robot9010Node = roboatcNode?.children.find((n) => n.segment === '9010');
  const idx8810 = roboatcNode?.children.findIndex((n) => n.segment === '8810') ?? -1;
  const idx9010 = roboatcNode?.children.findIndex((n) => n.segment === '9010') ?? -1;

  ok(
    'buildTopicTree 构建可折叠分层树、自然数字排序（8810 < 9010）、准确统计子树数量并兼容混合节点',
    tree.length === 2 &&
      roboatcNode !== undefined &&
      roboatcNode.topicCount === 6 &&
      robot8810Node !== undefined &&
      robot8810Node.topic?.value === 'online' &&
      robot8810Node.topicCount === 4 &&
      robot9010Node !== undefined &&
      idx8810 >= 0 &&
      idx8810 < idx9010,
    `roboatcCount=${roboatcNode?.topicCount}, 8810Count=${robot8810Node?.topicCount}`,
  );

  // 折叠与展开拍平
  const collapsedRows = flattenVisibleTree(tree, new Set());
  const allBranches = collectAllBranchPaths(tree);
  const expandedRows = flattenVisibleTree(tree, new Set(allBranches));
  ok(
    'flattenVisibleTree 按展开集合正确折叠/展开全部层级',
    collapsedRows.length === 2 && expandedRows.length > collapsedRows.length && expandedRows.some((r) => r.node.fullPath === '/roboatc/8810/telemetry/turretVoltage'),
    `collapsed=${collapsedRows.length}, expanded=${expandedRows.length}`,
  );

  // 2.2 筛选：关键字多词 AND / 机器人 / 全局 / 类型 / 仅置顶 / 仅可绘图
  store.watch('/roboatc/8810/telemetry/turretVoltage');
  const watchedSet = new Set(store.getWatchedNames());
  ok(
    'filterTopics 支持多词关键字 AND 筛选、机器人筛选、全局主题筛选、数据类型筛选与置顶/可绘图筛选',
    filterTopics(all, { query: '8810 turret' }).length === 2 &&
      filterTopics(all, { robot: 8810 }).length === 4 &&
      filterTopics(all, { robot: 'global' }).length === 2 &&
      filterTopics(all, { dataType: 'numeric' }).length === 2 &&
      filterTopics(all, { dataType: 'array' }).length === 2 &&
      filterTopics(all, { watchedOnly: true }, watchedSet).length === 1 &&
      filterTopics(all, { plottableOnly: true }).length === 3 &&
      extractAvailableRobots(all).join(',') === '8810,9010',
  );
}

// 2.3 Watch 历史有界缓冲、NaN 容错、maxTopics 淘汰保护、onPinToChart 负载
{
  const store = new TopicBrowserStore({ maxHistoryPoints: 40, historyWindowMs: 60_000, maxTopics: 5, maxWatched: 2 });
  store.watch('/roboatc/8810/telemetry/turretVoltage');
  for (let i = 0; i < 200; i++) {
    store.upsert({ name: '/roboatc/8810/telemetry/turretVoltage', type: 'double', value: 12.0 - i * 0.005, updatedAtMs: 1000 + i * 50 });
  }
  // 注入 NaN / Infinity：不应污染历史序列，格式化应安全
  store.upsert({ name: '/roboatc/8810/telemetry/turretVoltage', type: 'double', value: Number.NaN, updatedAtMs: 12_000 });
  store.upsert({ name: '/roboatc/8810/telemetry/turretVoltage', type: 'double', value: Number.POSITIVE_INFINITY, updatedAtMs: 12_100 });
  const volt = store.getTopic('/roboatc/8810/telemetry/turretVoltage');
  const pin = store.buildPinToChartPayload('/roboatc/8810/telemetry/turretVoltage');
  ok(
    'Topic 数值历史严格受 maxHistoryPoints(40) 封顶且自动过滤 NaN/Infinity',
    volt !== null &&
      volt.history.length === 40 &&
      volt.history.every((p) => Number.isFinite(p.tMs) && Number.isFinite(p.v)) &&
      volt.numericValue === null &&
      formatTopicValue(volt.value) === 'Infinity' &&
      pin !== null &&
      pin.points.length === 40 &&
      pin.label === '#8810 turretVoltage',
    `histLen=${volt?.history.length}, pinLabel=${pin?.label}`,
  );

  // maxTopics 淘汰保护（受置顶的 topic 优先不被淘汰）
  for (let i = 0; i < 12; i++) {
    store.upsert({ name: `/tmp/noise/${i}`, type: 'double', value: i, updatedAtMs: 13_000 + i * 10 });
  }
  ok(
    'TopicBrowserStore.maxTopics 严格封顶防内存泄漏且优先保留置顶观测项',
    store.size === 5 && store.getTopic('/roboatc/8810/telemetry/turretVoltage') !== null,
    `size=${store.size}`,
  );

  // maxWatched 上限保护
  ok(
    'Watch list 遵守 maxWatched 上限并支持切换取消',
    store.watch('/tmp/noise/11') === true &&
      store.watch('/tmp/noise/10') === false &&
      store.toggleWatch('/tmp/noise/11') === false &&
      store.isWatched('/tmp/noise/11') === false,
  );
}

// 2.4 CSV 安全转义（公式注入中和 + RFC 4180 逗号/引号/换行）与 JSON 快照容错导出
{
  const dangerousCells = [
    '=SUM(A1:A5)',
    '+cmd|\' /C calc\'!A0',
    '-2+3+cmd',
    '@SUM(1+1)',
    '\t=1+1',
    '\r=1+1',
    '\n=1+1',
    '  =1+1',
    '\uFEFF=1+1',
  ];
  const escapedDangerous = dangerousCells.map((c) => escapeCsvCell(c));
  const allNeutralized = escapedDangerous.every((cell) => {
    const unquoted = cell.startsWith('"') && cell.endsWith('"') ? cell.slice(1, -1).replace(/""/g, '"') : cell;
    return unquoted.startsWith("'");
  });
  ok(
    'escapeCsvCell 全部中和 =/+/-/@/TAB/CR/前导空白公式注入向量',
    allNeutralized,
    JSON.stringify(escapedDangerous),
  );

  // 逗号、双引号、换行 RFC 4180 往返
  const store = new TopicBrowserStore();
  store.upsertBatch([
    { name: '/roboatc/8810/note', type: 'string', value: 'hello, "world"\nline2', updatedAtMs: 5000 },
    { name: '/roboatc/8810/evilFormula', type: 'string', value: '=HYPERLINK("http://evil.invalid","click")', updatedAtMs: 5000 },
    { name: '/roboatc/8810/negTemp', type: 'double', value: -3.25, updatedAtMs: 5000 },
    { name: '/roboatc/8810/badFloat', type: 'double', value: Number.NaN, updatedAtMs: 5000 },
    { name: '/roboatc/8810/rawBuf', type: 'raw', value: new Uint8Array([0xde, 0xad, 0xbe, 0xef]), updatedAtMs: 5000 },
  ]);
  store.watch('/roboatc/8810/negTemp');
  const topics = store.listTopics();
  const csv = exportTopicsToCsv(topics, new Set(store.getWatchedNames()));
  const parsedRows = parseCsvRfc4180(csv);
  const noteRow = parsedRows.find((r) => r[0] === '/roboatc/8810/note');
  const evilRow = parsedRows.find((r) => r[0] === '/roboatc/8810/evilFormula');
  const negRow = parsedRows.find((r) => r[0] === '/roboatc/8810/negTemp');
  const nanRow = parsedRows.find((r) => r[0] === '/roboatc/8810/badFloat');

  ok(
    'exportTopicsToCsv RFC 4180 逗号/双引号/换行完整往返、公式中和、合法负实数保留、NaN 净化为空',
    parsedRows.length === 1 + topics.length &&
      noteRow?.[3] === 'hello, "world"\nline2' &&
      evilRow?.[3]?.startsWith("'=HYPERLINK(") &&
      negRow?.[3] === '-3.25' &&
      negRow?.[4] === '-3.25' &&
      negRow?.[7] === 'true' &&
      nanRow?.[4] === '',
    JSON.stringify({ noteRow, evilRow, negRow, nanRow }),
  );

  // History CSV 导出
  const histCsv = exportTopicHistoryToCsv(topics);
  const histRows = parseCsvRfc4180(histCsv);
  ok(
    'exportTopicHistoryToCsv 仅导出有限数值点且格式规范',
    histRows.length === 2 && histRows[1]?.[0] === '/roboatc/8810/negTemp' && histRows[1]?.[3] === '-3.25',
    JSON.stringify(histRows),
  );

  // JSON 快照导出（含循环引用、共享 DAG 对象、BigInt、Uint8Array、NaN）
  const sharedLeaf = { ok: true };
  const circular = { tag: 'loop', big: 9007199254740993n, a: sharedLeaf, b: sharedLeaf };
  circular.self = circular;
  store.upsert({ name: '/roboatc/8810/complex', type: 'json', value: circular, updatedAtMs: 5100 });
  const jsonStr = exportTopicsToJson(store.listTopics(), {
    watchedTopics: store.getWatchedNames(),
    exportedAt: '2026-12-31T00:00:00.000Z',
  });
  const snap = JSON.parse(jsonStr);
  const complexEntry = snap.topics.find((t) => t.name === '/roboatc/8810/complex');
  const rawEntry = snap.topics.find((t) => t.name === '/roboatc/8810/rawBuf');
  const nanEntry = snap.topics.find((t) => t.name === '/roboatc/8810/badFloat');
  ok(
    'exportTopicsToJson 安全序列化循环对象/DAG共享对象/BigInt/Uint8Array/NaN 并保留完整元数据',
    snap.schemaVersion === 1 &&
      snap.topicCount === 6 &&
      snap.watchedTopics.includes('/roboatc/8810/negTemp') &&
      complexEntry?.value?.self === '[Circular]' &&
      complexEntry?.value?.a?.ok === true &&
      complexEntry?.value?.b?.ok === true &&
      complexEntry?.value?.big === '9007199254740993' &&
      rawEntry?.value?.hex === 'deadbeef' &&
      nanEntry?.value === 'NaN' &&
      nanEntry?.numericValue === null,
  );

  // buildPinToChartPayloadFromEntry 对独立条目可用
  const directPin = buildPinToChartPayloadFromEntry(store.getTopic('/roboatc/8810/negTemp'));
  ok('buildPinToChartPayloadFromEntry 产出完整图表负载', directPin.latestValue === -3.25 && directPin.points.length === 1);
}

console.log('\n=== [3/3] 样式与面板契约静态守卫（ADR-0022 & Sparkline/i18n） ===');
{
  const resolveSrcFile = (fileName) => {
    const candidates = [
      fileURLToPath(new URL(`../src/${fileName}`, import.meta.url)),
      join(process.cwd(), 'src', fileName),
      join(process.cwd(), 'apps', 'console', 'src', fileName),
    ];
    for (const p of candidates) {
      if (existsSync(p)) return p;
    }
    throw new Error(`Cannot locate console src file: ${fileName}`);
  };
  const cssText = readFileSync(resolveSrcFile('linkTopicTools.css'), 'utf8');
  // 去掉注释后检查是否出现任何写死的色值（#hex / rgb() / rgba() / hsl() / hsla()）
  const cssNoComments = cssText.replace(/\/\*[\s\S]*?\*\//g, '');
  const hardcodedColorMatch = cssNoComments.match(/(#[0-9a-fA-F]{3,8}\b|\brgba?\s*\(|\bhsla?\s*\()/g);
  ok(
    'linkTopicTools.css 严守 ADR-0022 中性灰 token，零写死色值',
    hardcodedColorMatch === null && cssNoComments.includes('var(--bg-panel)') && cssNoComments.includes('var(--border)'),
    hardcodedColorMatch ? `found=${hardcodedColorMatch.join(', ')}` : '',
  );

  const lqPanelSrc = readFileSync(resolveSrcFile('LinkQualityPanel.tsx'), 'utf8');
  const tbPanelSrc = readFileSync(resolveSrcFile('TopicBrowserPanel.tsx'), 'utf8');
  ok(
    'LinkQualityPanel 复用 Sparkline 并暴露可注入中文默认文案对象',
    lqPanelSrc.includes("from './Sparkline'") &&
      lqPanelSrc.includes('DEFAULT_LINK_QUALITY_STRINGS') &&
      lqPanelSrc.includes('Sparkline'),
  );
  ok(
    'TopicBrowserPanel 复用 Sparkline、exportSave 并暴露 onPinToChart 与可注入中文默认文案对象',
    tbPanelSrc.includes("from './Sparkline'") &&
      tbPanelSrc.includes("from './exportSave'") &&
      tbPanelSrc.includes('DEFAULT_TOPIC_BROWSER_STRINGS') &&
      tbPanelSrc.includes('onPinToChart'),
  );
  ok('DEFAULT_LINK_THRESHOLDS 阈值顺序合法（warn < crit）',
    DEFAULT_LINK_THRESHOLDS.rttWarnMs < DEFAULT_LINK_THRESHOLDS.rttCritMs &&
    DEFAULT_LINK_THRESHOLDS.jitterWarnMs < DEFAULT_LINK_THRESHOLDS.jitterCritMs &&
    DEFAULT_LINK_THRESHOLDS.lossWarnPct < DEFAULT_LINK_THRESHOLDS.lossCritPct);
}

console.log(`\nlink-topic-check 结果：${pass} 通过 / ${fail} 失败`);
if (fail > 0) process.exit(1);
