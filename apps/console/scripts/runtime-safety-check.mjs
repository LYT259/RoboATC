/**
 * runtime-safety-check —— Wave 1 Track 4 核心运行时服务、安全链、真机队号/IP、遥测/回放/水合与冷启单元检查。
 *
 * 覆盖清单：
 *  1. `robotLabel.ts`：9001–9009 兼容 `'01'..'09'`，4–5 位真机队号完整显示且导出标识零撞名；
 *  2. `robotRegistry.ts`：4–5 位真机 IP 重启持久化、`10.TE.AM.2:5810` 默认目标、非法键过滤与 `persistedSet` 双写；
 *  3. `useMultiDs.ts`：断连缓冲队列彻底剔除 `clearEstop` / `clearEstopAll` / `clearSingleStop` / `enable*`，仅留停向指令；
 *  4. `useRobots.ts`：`connectAll` 保留各自真机目标不覆盖为 `sim`、`switchAllToSim` 显式切换与空闲无变更判等跳过重渲染；
 *  5. `useBackends.ts`：状态判等防 1Hz 抖动、冷启自启模拟偏好默认兼容与关闭时仅拉起 `multids`；
 *  6. `useTelemetry.ts`：多机（6 台）独立电量 Map 节流、20Hz `onShowClock` 独立 1s 锚点漂移采样、离线机位姿过期清理；
 *  7. `useReplay.ts` & `useMech.ts` & `useRecorder.ts` & `exportSave.ts` & `ErrorBoundary.tsx`：
 *     - `minT` 平移 `notes.tRecMs`、延续到结尾的间距违例封口、本地 `.wpilog` 字节解析、机构姿态判等、
 *       短录制 `end()` 精确计数、`saveBytesWithPath` 与 `SectionErrorBoundary` resetKey 隔离恢复；
 *  8. 水合竞态、`persistedSet` 双写键名不变与 `i18n.tsx` `zh-TW`/`zh-HK` 按需懒派生 Map 缓存；
 *  9. `runtime/*`（`oscService` / `keypadService` / `managedSimBridge` / `hotReloadStore`）：
 *     - 静态契约：零顶层静态导入重模块（仅 `import type` + 动态 `import()`）；
 *     - 跨页订阅/退订生命周期不断联、WebHID/F12 急停不丢失、托管模拟退订后继续推送 `componentPoses`、
 *       热重载跨页保留句柄与回滚栈且演出期自动模式 fail-closed 拦截。
 *
 * 运行（esbuild 内存/临时打包后用 Node 执行）：
 *   npx esbuild apps/console/scripts/runtime-safety-check.mjs --bundle --format=esm --platform=node --outfile=/tmp/roboatc-runtime-safety-check.mjs --log-level=error && node /tmp/roboatc-runtime-safety-check.mjs
 */
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

let pass = 0;
let fail = 0;
const ok = (name, cond, detail = '') => {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}${detail ? ` (${detail})` : ''}`);
  } else {
    fail++;
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
};

// ---- 浏览器全局轻垫片（必须先于动态加载源码模块就位） ----
const storageMap = new Map();
const storageShim = {
  get length() {
    return storageMap.size;
  },
  key: (i) => [...storageMap.keys()][i] ?? null,
  getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
  setItem: (k, v) => {
    storageMap.set(k, String(v));
  },
  removeItem: (k) => {
    storageMap.delete(k);
  },
  clear: () => storageMap.clear(),
};
globalThis.localStorage = storageShim;

const winListeners = new Map();
const docTheme = { dataset: {}, style: { colorScheme: '' }, lang: '', dir: 'ltr', classList: { toggle: () => {} } };
globalThis.window = {
  addEventListener: (type, cb) => {
    const arr = winListeners.get(type) ?? [];
    arr.push(cb);
    winListeners.set(type, arr);
  },
  removeEventListener: (type, cb) => {
    winListeners.set(
      type,
      (winListeners.get(type) ?? []).filter((f) => f !== cb),
    );
  },
  dispatchEvent: (ev) => {
    for (const cb of [...(winListeners.get(ev.type) ?? [])]) cb(ev);
    return true;
  },
  matchMedia: () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }),
};
globalThis.document = {
  documentElement: docTheme,
  createElement: () => ({
    href: '',
    download: '',
    click: () => {},
  }),
};

// 定位 apps/console/src（支持原脚本运行或从 /tmp 打包后运行）
const SRC_DIR = (() => {
  const cwdCandidate = resolve(process.cwd(), 'apps/console/src');
  try {
    readFileSync(join(cwdCandidate, 'main.tsx'), 'utf8');
    return cwdCandidate;
  } catch {
    const here = dirname(fileURLToPath(import.meta.url));
    return resolve(here, '..', 'src');
  }
})();

// ============================================================
// 1. robotLabel.ts
// ============================================================
console.log('== 1. robotLabel 队号展示与导出防撞名 ==');
const { isSimTeam, formatRobotLabel, formatRobotExportId } = await import('../src/robotLabel.ts');
ok('9001–9009 识别为仿真队号', isSimTeam(9001) && isSimTeam(9009) && !isSimTeam(8810) && !isSimTeam(11019) && !isSimTeam(9010));
ok('9001–9009 标签保持 01..09 兼容既有冒烟', formatRobotLabel(9001) === '01' && formatRobotLabel(9006) === '06' && formatRobotLabel(9009) === '09');
ok('真机 4–5 位队号显示完整队号不撞号', formatRobotLabel(8810) === '8810' && formatRobotLabel(9010) === '9010' && formatRobotLabel(11019) === '11019' && formatRobotLabel(254) === '254');
ok('导出 ID 8810 与 9010、9001 与 1 绝不撞名', formatRobotExportId(8810) === '8810' && formatRobotExportId(9010) === '9010' && formatRobotExportId(9001) === '9001' && formatRobotExportId(1) === '1');

// ============================================================
// 2. robotRegistry.ts（真机 4–5 位 IP 重启持久化与默认 10.TE.AM.2:5810）
// ============================================================
console.log('\n== 2. robotRegistry 4–5 位真机 IP 持久化与默认目标 ==');
const {
  loadActive,
  saveActive,
  loadTargets,
  saveTargets,
  defaultRealRobotHost,
  defaultTargetForTeam,
  targetAddr,
} = await import('../src/robotRegistry.ts');

ok('FRC 10.TE.AM.2 推导准确（4位/5位/超上限）',
  defaultRealRobotHost(8810) === '10.88.10.2' &&
  defaultRealRobotHost(11019) === '10.110.19.2' &&
  defaultRealRobotHost(254) === '10.2.54.2' &&
  defaultRealRobotHost(12363) === '10.123.63.2' &&
  defaultRealRobotHost(30001) === 'roboRIO-30001-FRC.local',
);
ok('非 9001–9009 默认目标为真机 10.TE.AM.2:5810，9001 默认 sim',
  defaultTargetForTeam(9001).kind === 'sim' &&
  JSON.stringify(defaultTargetForTeam(8810)) === JSON.stringify({ kind: 'real', host: '10.88.10.2', port: 5810 }) &&
  JSON.stringify(defaultTargetForTeam(11019)) === JSON.stringify({ kind: 'real', host: '10.110.19.2', port: 5810 }),
);

saveActive([8810, 9001, 11019]);
saveTargets({
  8810: { kind: 'real', host: '10.88.10.2', port: 5810 },
  11019: { kind: 'real', host: '10.110.19.2', port: 5811 },
  9001: { kind: 'sim' },
});
ok('storage key 保持 roboatc.robots.active / roboatc.robots.targets 不变',
  storageMap.has('roboatc.robots.active') && storageMap.has('roboatc.robots.targets'),
);
const reloadedActive = loadActive();
const reloadedTargets = loadTargets();
ok('重启重载保留 4–5 位真机队号与 IP/端口不丢失',
  JSON.stringify(reloadedActive) === JSON.stringify([8810, 9001, 11019]) &&
  reloadedTargets[8810]?.kind === 'real' &&
  reloadedTargets[8810].host === '10.88.10.2' &&
  reloadedTargets[8810].port === 5810 &&
  reloadedTargets[11019]?.kind === 'real' &&
  reloadedTargets[11019].host === '10.110.19.2' &&
  reloadedTargets[11019].port === 5811 &&
  reloadedTargets[9001]?.kind === 'sim',
);

// 注入非法队号 key 校验过滤
storageMap.set('roboatc.robots.targets', JSON.stringify({
  0: { kind: 'real', host: '10.0.0.2', port: 5810 },
  100000: { kind: 'real', host: '10.0.0.2', port: 5810 },
  '-5': { kind: 'real', host: '10.0.0.2', port: 5810 },
  '8810.5': { kind: 'real', host: '10.88.10.2', port: 5810 },
  8810: { kind: 'real', host: '10.88.10.2', port: 5810 },
}));
const filteredTargets = loadTargets();
ok('loadTargets 仅接受 1..99999 合法整数队号',
  Object.keys(filteredTargets).length === 1 && filteredTargets[8810]?.kind === 'real',
);
ok('targetAddr 对缺省真机队号自动走 10.TE.AM.2:5810，仿真队号走 127.0.0.1:1580x',
  targetAddr(8810, undefined) === '10.88.10.2:5810' &&
  targetAddr(11019, undefined) === '10.110.19.2:5810' &&
  targetAddr(9001, undefined) === '127.0.0.1:15801',
);

// ============================================================
// 3. useMultiDs.ts 断连队列严禁缓冲 clearEstop / clearEstopAll
// ============================================================
console.log('\n== 3. useMultiDs 断连队列安全红线（禁重放 clearEstop） ==');
const { isStopDirectedMultiDsCommand, enqueueDisconnectedMultiDsCommand } = await import('../src/useMultiDs.ts');
ok('停向指令允许断连缓冲',
  isStopDirectedMultiDsCommand({ type: 'estop', team: 8810 }) &&
  isStopDirectedMultiDsCommand({ type: 'estopAll' }) &&
  isStopDirectedMultiDsCommand({ type: 'disable', team: 8810 }) &&
  isStopDirectedMultiDsCommand({ type: 'disableAll' }) &&
  isStopDirectedMultiDsCommand({ type: 'stopRobot', team: 8810 }),
);
ok('安全放宽与使能指令严禁断连缓冲（clearEstop / clearEstopAll / clearSingleStop / enable）',
  !isStopDirectedMultiDsCommand({ type: 'clearEstop', team: 8810 }) &&
  !isStopDirectedMultiDsCommand({ type: 'clearEstopAll', confirmed: true }) &&
  !isStopDirectedMultiDsCommand({ type: 'clearSingleStop', team: 8810, confirmed: true }) &&
  !isStopDirectedMultiDsCommand({ type: 'enable', team: 8810 }) &&
  !isStopDirectedMultiDsCommand({ type: 'enableAll' }),
);
let q = [];
q = enqueueDisconnectedMultiDsCommand(q, { type: 'estop', team: 8810 });
q = enqueueDisconnectedMultiDsCommand(q, { type: 'clearEstop', team: 8810 });
q = enqueueDisconnectedMultiDsCommand(q, { type: 'clearEstopAll', confirmed: true });
q = enqueueDisconnectedMultiDsCommand(q, { type: 'enableAll' });
q = enqueueDisconnectedMultiDsCommand(q, { type: 'estop', team: 8810 }); // 去重
q = enqueueDisconnectedMultiDsCommand(q, { type: 'estop', team: 9001 });
ok('断连期间误点 clearEstop/clearEstopAll 均被丢弃，仅保留去重后的急停指令',
  q.length === 2 &&
  q.every((c) => c.type === 'estop') &&
  q.some((c) => c.type === 'estop' && c.team === 8810) &&
  q.some((c) => c.type === 'estop' && c.team === 9001),
);

// ============================================================
// 4. useRobots.ts connectAll / switchAllToSim 与空闲稳定性
// ============================================================
console.log('\n== 4. useRobots 真机目标保留与空闲防重渲染 ==');
const { buildConnectAllTargets, buildSwitchAllToSimTargets, areRobotStatesEqual } = await import('../src/useRobots.ts');
const connBuilt = buildConnectAllTargets(
  [9001, 9002, 8810, 11019],
  { 8810: { kind: 'real', host: '10.88.10.2', port: 5810 } },
);
ok('connectAll 保留真机 IP 不强覆为 sim，默认 9001–9002 保持 sim，缺省真机补 10.TE.AM.2:5810',
  connBuilt.targets[8810]?.kind === 'real' &&
  connBuilt.targets[8810].host === '10.88.10.2' &&
  connBuilt.targets[11019]?.kind === 'real' &&
  connBuilt.targets[11019].host === '10.110.19.2' &&
  connBuilt.targets[9001]?.kind === 'sim' &&
  connBuilt.targets[9002]?.kind === 'sim' &&
  connBuilt.enabled.length === 4,
);
const simSwitched = buildSwitchAllToSimTargets([9001, 8810], connBuilt.targets);
ok('switchAllToSim 显式将机队切回 sim',
  simSwitched[9001]?.kind === 'sim' && simSwitched[8810]?.kind === 'sim',
);
const idleSnapA = [{ robot: 9001, connected: false, live: false, pose: null, health: null, trail: [], rttMs: -1, hardware: null, linked: false }];
const idleSnapB = [{ robot: 9001, connected: false, live: false, pose: null, health: null, trail: [], rttMs: -1, hardware: null, linked: false }];
const liveSnapC = [{ ...idleSnapB[0], connected: true, live: true, rttMs: 3.5 }];
ok('空闲状态无变化时 areRobotStatesEqual 返回 true（跳过 setRobots）',
  areRobotStatesEqual(idleSnapA, idleSnapB, new Map([[9001, 0]]), new Map([[9001, 0]])) === true &&
  areRobotStatesEqual(idleSnapA, liveSnapC, new Map([[9001, 0]]), new Map([[9001, 1]])) === false,
);

// ============================================================
// 5. useBackends.ts 状态判等与自动拉起模拟偏好
// ============================================================
console.log('\n== 5. useBackends 防抖动与自动拉起模拟偏好 ==');
const {
  AUTO_START_SIM_STORAGE_KEY,
  getAutoStartSimPref,
  setAutoStartSimPref,
  resolveAutoStartBackends,
  areBackendsEqual,
} = await import('../src/useBackends.ts');
storageMap.delete(AUTO_START_SIM_STORAGE_KEY);
ok('自动拉起模拟默认 true（向后兼容）',
  getAutoStartSimPref() === true &&
  JSON.stringify(resolveAutoStartBackends(true)) === JSON.stringify(['sim', 'multids']),
);
setAutoStartSimPref(false);
ok('关闭自动拉起模拟后持久化为 off 且仅拉起 multids',
  getAutoStartSimPref() === false &&
  storageMap.get(AUTO_START_SIM_STORAGE_KEY) === 'off' &&
  JSON.stringify(resolveAutoStartBackends(false)) === JSON.stringify(['multids']),
);
ok('areBackendsEqual 仅在状态真变化时返回 false',
  areBackendsEqual(
    [{ which: 'sim', running: false, uptimeSecs: 0 }],
    [{ which: 'sim', running: false, uptimeSecs: 0 }],
  ) === true &&
  areBackendsEqual(
    [{ which: 'sim', running: false, uptimeSecs: 0 }],
    [{ which: 'sim', running: true, uptimeSecs: 1 }],
  ) === false,
);

// ============================================================
// 6. useTelemetry.ts 多机电量 Map 节流、20Hz 漂移与离线清理
// ============================================================
console.log('\n== 6. useTelemetry 多机电量、20Hz 漂移采样与离线位姿清理 ==');
const { createTelemetryStore } = await import('../src/useTelemetry.ts');
let fakeClockMs = 1000;
const tel = createTelemetryStore(() => fakeClockMs);

// 6 台机器在同一毫秒循环上报电量：全部 6 台均应入库（不再丢弃第 2–6 台）
for (const team of [9001, 9002, 9003, 9004, 9005, 9006]) {
  tel.onBattery(team, 12.0 + (team - 9001) * 0.1);
}
ok('第 1–6 台机器电量同拍全部入库（按机 Map 节流）',
  [9001, 9002, 9003, 9004, 9005, 9006].every((t) => (tel.battery.get(t)?.length ?? 0) === 1),
);
// 500ms 内重复上报应被单机节流
fakeClockMs = 1500;
for (const team of [9001, 9002, 9003, 9004, 9005, 9006]) tel.onBattery(team, 11.9);
ok('1s 窗口内单机节流生效', tel.battery.get(9006)?.length === 1);
// 1.1s 后再次上报应全部记入第 2 点
fakeClockMs = 2100;
for (const team of [9001, 9002, 9003, 9004, 9005, 9006]) tel.onBattery(team, 11.8);
ok('1s 窗口过后全 6 台均记入新采样点',
  [9001, 9002, 9003, 9004, 9005, 9006].every((t) => (tel.battery.get(t)?.length ?? 0) === 2),
);

// 模拟 20Hz（50ms）高频调用 onShowClock，演出时钟偏快 +1000 ppm
fakeClockMs = 10_000;
let showUs = 0;
for (let step = 0; step < 50; step++) {
  tel.onShowClock(showUs);
  fakeClockMs += 50;
  showUs += 50_050; // +1000 ppm
}
ok('20Hz onShowClock 正确产出 clockDrift 采样（非空且接近 +1000 ppm）',
  tel.clockDrift.length >= 2 &&
  Math.abs(tel.clockDrift[0].v - 1000) < 5,
  `count=${tel.clockDrift.length}, first=${tel.clockDrift[0]?.v.toFixed(1)}ppm`,
);

// 离线机位姿过期清理
fakeClockMs = 20_000;
tel.onPose(9001, { tShowUs: 0, xM: 0, yM: 0, headingRad: 0 });
tel.onPose(9002, { tShowUs: 0, xM: 0.5, yM: 0, headingRad: 0 });
const sepBeforeOffline = tel.spacing[tel.spacing.length - 1]?.v;
// 推进 3000ms (>2000ms 过期阈值)，9002 离线，9003 在 5m 处上线
fakeClockMs = 23_000;
tel.onPose(9001, { tShowUs: 3_000_000, xM: 0, yM: 0, headingRad: 0 });
tel.onPose(9003, { tShowUs: 3_000_000, xM: 5, yM: 0, headingRad: 0 });
const sepAfterOffline = tel.spacing[tel.spacing.length - 1]?.v;
ok('离线机 9002 位姿自动清理，间距不再被幽灵位姿污染',
  Math.abs(sepBeforeOffline - 0.5) < 1e-3 && Math.abs(sepAfterOffline - 5.0) < 1e-3,
  `before=${sepBeforeOffline?.toFixed(2)}m, after=${sepAfterOffline?.toFixed(2)}m`,
);

// ============================================================
// 7. useReplay / useMech / useRecorder / exportSave / ErrorBoundary
// ============================================================
console.log('\n== 7. useReplay / useMech / useRecorder / exportSave / ErrorBoundary ==');
const { parseReplayLog } = await import('../src/useReplay.ts');
const sampleJsonl = [
  JSON.stringify({ type: 'meta', v: 1, recordedAt: '2027-01-02T00:00:00Z', teams: [8810, 11019], showId: 'test' }),
  JSON.stringify({ type: 'pose', tRecMs: 50000, tShowUs: 0, robot: 8810, xM: 0, yM: 0, headingRad: 0 }),
  JSON.stringify({ type: 'pose', tRecMs: 50000, tShowUs: 0, robot: 11019, xM: 3, yM: 0, headingRad: 0 }),
  JSON.stringify({ type: 'pose', tRecMs: 52000, tShowUs: 2_000_000, robot: 8810, xM: 0, yM: 0, headingRad: 0 }),
  JSON.stringify({ type: 'pose', tRecMs: 52000, tShowUs: 2_000_000, robot: 11019, xM: 0.6, yM: 0, headingRad: 0 }),
  JSON.stringify({ type: 'note', tRecMs: 52500, tShowUs: 2_500_000, text: '间距告警标记' }),
  JSON.stringify({ type: 'pose', tRecMs: 55000, tShowUs: 5_000_000, robot: 8810, xM: 0, yM: 0, headingRad: 0 }),
  JSON.stringify({ type: 'pose', tRecMs: 55000, tShowUs: 5_000_000, robot: 11019, xM: 0.5, yM: 0, headingRad: 0 }),
].join('\n');
const parsedReplay = parseReplayLog(sampleJsonl);
ok('useReplay minT 同步平移 notesOut.tRecMs',
  parsedReplay.error === null &&
  parsedReplay.notes.length === 1 &&
  parsedReplay.notes[0].tRecMs === 2500,
  `note.tRecMs=${parsedReplay.notes[0]?.tRecMs}`,
);
ok('useReplay 封口延续到结尾的间距违例区间',
  parsedReplay.data !== null &&
  parsedReplay.data.stats.separationBreaches.length === 1 &&
  parsedReplay.data.stats.separationBreaches[0][0] === 2 &&
  parsedReplay.data.stats.separationBreaches[0][1] === 5,
  JSON.stringify(parsedReplay.data?.stats.separationBreaches),
);

// 验证 useReplay 源码具备 useMemo 缓存与懒加载 rioLogPull .wpilog，并实测本地 .wpilog 字节回放解析闭环
const replaySrc = readFileSync(join(SRC_DIR, 'useReplay.ts'), 'utf8');
ok('useReplay 使用 useMemo 缓存 posesAtCursor 且通过动态 import 懒加载 .wpilog 解析',
  replaySrc.includes('useMemo') &&
  replaySrc.includes("import('./rioLogPull')") &&
  !/(?:^|\n)\s*import\s+(?!type\b)[^;]*from\s+['"]\.\/rioLogPull['"]/.test(replaySrc),
);
const { jsonlToWpilog } = await import('../src/wpilog-export.ts');
const { parseWpilogBytes } = await import('../src/rioLogPull.ts');
const wpiBlob = jsonlToWpilog(sampleJsonl);
const wpiBytes = wpiBlob ? new Uint8Array(await wpiBlob.arrayBuffer()) : new Uint8Array();
const wpiParsed = parseWpilogBytes(wpiBytes, { fileName: 'local-test.wpilog', defaultTeam: 8810 });
const wpiReplay = wpiParsed.ok ? parseReplayLog(wpiParsed.replayJsonl) : { data: null, error: 'bad', notes: [] };
ok('本地 .wpilog 二进制经 parseWpilogBytes → parseReplayLog 无损回放解析',
  wpiParsed.ok === true &&
  wpiReplay.error === null &&
  wpiReplay.data !== null &&
  wpiReplay.data.teams.includes(8810) &&
  wpiReplay.data.teams.includes(11019),
);

// useMech 判等 + 200ms 节流窗内跃变后进入稳态的尾随刷新断言（防末帧饿死）
const { areComponentPosesEqual, createMechStore } = await import('../src/useMech.ts');
const cpA = [{ name: 'turret', xM: 0, yM: 0, zM: 0.5, qx: 0, qy: 0, qz: 0, qw: 1 }];
const cpB = [{ name: 'turret', xM: 0, yM: 0, zM: 0.5, qx: 0, qy: 0, qz: 0, qw: 1 }];
const cpC = [{ name: 'turret', xM: 0, yM: 0, zM: 0.5, qx: 0, qy: 0, qz: 0.38, qw: 0.92 }];
ok('useMech areComponentPosesEqual 识别相同/变更姿态',
  areComponentPosesEqual(cpA, cpB) === true && areComponentPosesEqual(cpA, cpC) === false,
);
let mechNowMs = 0;
let mechFlushes = 0;
const mechStore = createMechStore({
  nowMs: () => mechNowMs,
  throttleMs: 40,
  onFlush: () => {
    mechFlushes += 1;
  },
});
// t=0ms 推初值 0 → 立即前缘刷新 1 次
mechStore.push(8810, { channel: 'turretSpeedActual', value: 0 });
const flushesAfterFirst = mechFlushes;
// t=10ms 窗内跃变至 1200 → 预约尾随刷新，紧接着稳态持续输入 1200
mechNowMs = 10;
mechStore.push(8810, { channel: 'turretSpeedActual', value: 1200 });
mechNowMs = 20;
mechStore.push(8810, { channel: 'turretSpeedActual', value: 1200 });
mechStore.setComponentPoses(8810, cpC);
await new Promise((r) => setTimeout(r, 70));
mechNowMs = 100;
const flushesAfterTrailing = mechFlushes;
// 稳态重复输入相同值与姿态：不再触发多余刷新
mechStore.push(8810, { channel: 'turretSpeedActual', value: 1200 });
mechStore.setComponentPoses(8810, cpC);
await new Promise((r) => setTimeout(r, 50));
ok('useMech 200ms 窗内跃变后进入稳态仍会触发尾随末帧刷新，且稳态后零空转',
  flushesAfterFirst === 1 &&
  flushesAfterTrailing === 2 &&
  mechFlushes === 2 &&
  mechStore.latest(8810).turretSpeedActual === 1200 &&
  areComponentPosesEqual(mechStore.componentPoses(8810) ?? undefined, cpC),
  `first=${flushesAfterFirst}, trailing=${flushesAfterTrailing}, steady=${mechFlushes}`,
);
mechStore.dispose();

// useRecorder end() 精确刷新行数
const recorderSrc = readFileSync(join(SRC_DIR, 'useRecorder.ts'), 'utf8');
ok('useRecorder.end() 同步刷新 setLineCount(linesRef.current.length)',
  /const end = useCallback\(\(\): void => \{[\s\S]*?setLineCount\(linesRef\.current\.length\)/.test(recorderSrc),
);

// exportSave saveBytesWithPath + saveBytes 向后兼容
const { saveBytesWithPath, saveBytes } = await import('../src/exportSave.ts');
const origCreateObjectURL = globalThis.URL.createObjectURL;
const origRevokeObjectURL = globalThis.URL.revokeObjectURL;
globalThis.URL.createObjectURL = () => 'blob:mock';
globalThis.URL.revokeObjectURL = () => {};
const savedPath = await saveBytesWithPath(new Uint8Array([1, 2, 3]), 'show.wpilog', 'application/octet-stream');
const savedBool = await saveBytes(new Uint8Array([1, 2, 3]), 'show.wpilog', 'application/octet-stream');
globalThis.URL.createObjectURL = origCreateObjectURL;
globalThis.URL.revokeObjectURL = origRevokeObjectURL;
ok('exportSave.saveBytesWithPath 返回保存路径且 saveBytes 保持 boolean 兼容',
  savedPath === 'show.wpilog' && savedBool === true,
);

// ErrorBoundary & SectionErrorBoundary
const { ErrorBoundary, SectionErrorBoundary } = await import('../src/ErrorBoundary.tsx');
const derivedErr = SectionErrorBoundary.getDerivedStateFromError(new Error('panel boom'));
const keptOnSameKey = SectionErrorBoundary.getDerivedStateFromProps(
  { children: null, resetKey: 'perform' },
  { hasError: true, error: new Error('panel boom'), prevResetKey: 'perform' },
);
const resetOnPageChange = SectionErrorBoundary.getDerivedStateFromProps(
  { children: null, resetKey: 'checks' },
  { hasError: true, error: new Error('panel boom'), prevResetKey: 'perform' },
);
ok('SectionErrorBoundary 支持错误捕获与切页 resetKey 自动复位（不卸载外层急停）',
  typeof ErrorBoundary === 'function' &&
  typeof SectionErrorBoundary === 'function' &&
  derivedErr.hasError === true &&
  keptOnSameKey === null &&
  resetOnPageChange?.hasError === false &&
  resetOnPageChange?.prevResetKey === 'checks',
);

// ============================================================
// 8. 水合竞态修复、persistedSet 双写与 i18n 懒派生缓存
// ============================================================
console.log('\n== 8. 水合竞态、persistedSet 双写与 i18n 按需懒派生 ==');
const mainSrc = readFileSync(join(SRC_DIR, 'main.tsx'), 'utf8');
ok('main.tsx 在 hydrateTauriStore().finally(...) 内同步主题与图标（消除水合竞态）',
  /hydrateTauriStore\(\)\.finally\(\(\) => \{[\s\S]*?initTheme\(\);[\s\S]*?initIconPref\(\);/.test(mainSrc),
);

for (const [file, expectedKey] of [
  ['themePref.ts', 'roboatc.theme'],
  ['iconPref.ts', 'roboatc.appIcon'],
  ['unitPref.ts', 'roboatc.unit'],
  ['updateChannel.ts', 'roboatc.update.channel'],
  ['useLadder.ts', 'roboatc.ladder'],
  ['robotRegistry.ts', 'roboatc.robots.targets'],
]) {
  const src = readFileSync(join(SRC_DIR, file), 'utf8');
  ok(`${file} 经 persistedSet 双写且保持 key "${expectedKey}" 不变`,
    src.includes("from './appStorage'") &&
    src.includes('persistedSet(') &&
    src.includes(`'${expectedKey}'`),
  );
}

const { getStringsPack, isDerivedPackCached } = await import('../src/i18n.tsx');
ok('i18n.tsx 冷启零同步派生 zh-TW / zh-HK',
  isDerivedPackCached('zh-TW') === false && isDerivedPackCached('zh-HK') === false,
);
const cnPack = getStringsPack('zh-CN');
const enPack = getStringsPack('en-US');
ok('读取 zh-CN / en-US 不触发繁体派生',
  Boolean(cnPack.appName) && Boolean(enPack.appName) &&
  isDerivedPackCached('zh-TW') === false && isDerivedPackCached('zh-HK') === false,
);
const tw1 = getStringsPack('zh-TW');
const tw2 = getStringsPack('zh-TW');
ok('首次读取 zh-TW 按需懒派生并命中 Map 缓存（zh-HK 仍未派生）',
  isDerivedPackCached('zh-TW') === true &&
  isDerivedPackCached('zh-HK') === false &&
  tw1 === tw2 &&
  tw1.wsVideo.includes('影片'),
);
const hk1 = getStringsPack('zh-HK');
const hk2 = getStringsPack('zh-HK');
ok('首次读取 zh-HK 按需懒派生并保留台港差异',
  isDerivedPackCached('zh-HK') === true &&
  hk1 === hk2 &&
  hk1.wsVideo.includes('視頻') &&
  tw1.startShow !== hk1.startShow,
);

// ============================================================
// 9. runtime/* 跨页生命周期与动态懒加载门禁
// ============================================================
console.log('\n== 9. runtime/* 会话级跨页服务生命周期与懒加载校验 ==');
const oscSvcSrc = readFileSync(join(SRC_DIR, 'runtime', 'oscService.ts'), 'utf8');
ok(
  'runtime/oscService.ts 静态复用主包 @roboatc/field-model（零 Vite 混合动静导入告警）',
  !oscSvcSrc.includes("import('@roboatc/field-model')") && oscSvcSrc.includes("from '@roboatc/field-model'"),
);
for (const [svcFile, forbiddenHeavyMod] of [
  ['keypadService.ts', '../keypadMapping'],
  ['managedSimBridge.ts', '../managedSim'],
  ['hotReloadStore.ts', '../usePathHotReload'],
]) {
  const src = readFileSync(join(SRC_DIR, 'runtime', svcFile), 'utf8');
  const escaped = forbiddenHeavyMod.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const hasStaticRuntime = new RegExp(`(?:^|\\n)\\s*import\\s+(?!type\\b)[^;]*from\\s+['"]${escaped}['"]`).test(src);
  const hasDynamic = new RegExp(`import\\(\\s*['"]${escaped}['"]\\s*\\)`).test(src);
  ok(`runtime/${svcFile} 仅按需动态 import("${forbiddenHeavyMod}")（不撑大主包）`,
    !hasStaticRuntime && hasDynamic,
  );
}

const {
  createOscService,
  createKeypadService,
  createManagedSimBridge,
  createHotReloadStore,
  getRuntimeBadgesSummary,
  resetAllRuntimeServicesForTest,
} = await import('../src/runtime/index.ts');

const initBadges = getRuntimeBadgesSummary();
ok('getRuntimeBadgesSummary 在未懒加载重模块时安全返回默认摘要',
  initBadges.oscBridgeStatus === 'offline' &&
  initBadges.managedSimRunning === false &&
  initBadges.hotReloadWatchCount === 0,
);

// 9a. oscService：退订后（模拟 checks → perform 切页）WS 不断流 + 急停锁存 fail-closed
const sentFrames = [];
let mockWsHandlers = {};
let mockWsClosed = false;
const oscSvc = createOscService({
  webSocketFactory: () => ({
    readyState: 1,
    binaryType: 'arraybuffer',
    send: (d) => sentFrames.push(d),
    close: () => {
      mockWsClosed = true;
    },
    addEventListener: (type, fn) => {
      mockWsHandlers[type] = fn;
    },
  }),
  nowMs: () => 10_000,
});
let oscGlobalEstopHits = 0;
oscSvc.setGlobalEstopHandler(() => {
  oscGlobalEstopHits += 1;
});
let oscNotifyCount = 0;
const unsubOscPanel = oscSvc.subscribe(() => {
  oscNotifyCount += 1;
});
oscSvc.connectBridge('ws://127.0.0.1:18320');
mockWsHandlers.open?.({});
ok('oscService 连接桥接成功并通知订阅者',
  oscSvc.getSnapshot().bridgeStatus === 'connected' && oscNotifyCount > 0,
);
// 模拟 OscOutputPanel 随切页卸载（退订，但不 dispose 服务）
unsubOscPanel();
await oscSvc.tick({
  showId: 'demo',
  showState: 'running',
  showTimeS: 1.5,
  playing: true,
  speedScale: 1.0,
  estopActive: false,
});
ok('oscService 在面板退订切页后继续通过 UDP 桥发送时间码/状态且未断开 WS',
  !mockWsClosed &&
  oscSvc.getSnapshot().bridgeStatus === 'connected' &&
  sentFrames.some((f) => f instanceof Uint8Array),
);
oscSvc.triggerEstop({ reason: 'stage_panic', showTimeS: 1.5 });
const cueWhileLatched = await oscSvc.sendTestCue(1.5);
const clearWithoutConfirm = oscSvc.clearEstopLatch(false);
const clearWithUpstreamEstop = oscSvc.clearEstopLatch(true, { upstreamEstopActive: true });
const clearOk = oscSvc.clearEstopLatch(true, { upstreamEstopActive: false });
ok('oscService 急停立即锁存、拦截测试卡点，且仅在双条件确认后解除',
  oscGlobalEstopHits === 1 &&
  cueWhileLatched === false &&
  clearWithoutConfirm === false &&
  clearWithUpstreamEstop === false &&
  clearOk === true &&
  oscSvc.getSnapshot().estopLatched === false,
);
oscSvc.dispose();

// 9a-2. oscService 本地离线模式下上游 tick(estopActive: true) 记全监视日志且不虚增 suppressedByEstop
const oscOffline = createOscService({ nowMs: () => 12_000 });
let oscOfflineGlobalHits = 0;
oscOffline.setGlobalEstopHandler(() => {
  oscOfflineGlobalHits += 1;
});
await oscOffline.ensureLoaded();
await oscOffline.tick({
  showId: 'demo',
  showState: 'running',
  showTimeS: 2.0,
  playing: true,
  speedScale: 1.0,
  estopActive: true,
});
const offSnapAfterEstop = oscOffline.getSnapshot();
const hasEstopLog = offSnapAfterEstop.monitorEntries.some((e) => e.address === '/roboatc/estop');
const hasPanicLog = offSnapAfterEstop.monitorEntries.some((e) => e.address === '/panic');
// 急停锁存后的下一次常规 tick 才应计入 suppressedByEstop
await oscOffline.tick({
  showId: 'demo',
  showState: 'running',
  showTimeS: 2.5,
  playing: true,
  speedScale: 1.0,
  estopActive: false,
});
const offSnapAfterSuppressed = oscOffline.getSnapshot();
ok('oscService 上游 tick(estopActive:true) 完整记录 /roboatc/estop 与 /panic 日志且不虚增 suppressedByEstop',
  offSnapAfterEstop.estopLatched === true &&
  oscOfflineGlobalHits === 0 &&
  hasEstopLog &&
  hasPanicLog &&
  offSnapAfterEstop.stats.estopsSent === 1 &&
  offSnapAfterEstop.stats.suppressedByEstop === 0 &&
  offSnapAfterSuppressed.stats.suppressedByEstop >= 1,
  `estops=${offSnapAfterEstop.stats.estopsSent}, suppBefore=${offSnapAfterEstop.stats.suppressedByEstop}, suppAfter=${offSnapAfterSuppressed.stats.suppressedByEstop}`,
);
oscOffline.dispose();

// 9b. keypadService：WebHID 跨页不断连 + 改键态 F12 不吞急停 + 只读机位权限隔离
let hidReportHandler = null;
let hidOpenCount = 0;
let hidCloseCount = 0;
const mockHidDevice = {
  productName: 'Stage Macro Pad',
  opened: false,
  open: async () => {
    hidOpenCount++;
    mockHidDevice.opened = true;
  },
  close: async () => {
    hidCloseCount++;
    mockHidDevice.opened = false;
  },
  addEventListener: (_t, fn) => {
    hidReportHandler = fn;
  },
  removeEventListener: () => {
    hidReportHandler = null;
  },
};
const kpWinListeners = new Map();
const kpSvc = createKeypadService({
  navigatorRef: {
    hid: {
      requestDevice: async () => [mockHidDevice],
    },
  },
  windowRef: {
    addEventListener: (t, fn) => kpWinListeners.set(t, fn),
    removeEventListener: (t) => kpWinListeners.delete(t),
  },
  nowMs: () => 20_000,
});
const dispatchedCmds = [];
let sinkReadonly = false;
kpSvc.setDispatchSink({
  get readonlyMode() {
    return sinkReadonly;
  },
  terminalId: 'master-1',
  selectedRobot: 8810,
  getRobots: () => [{ robot: 8810, label: '8810' }],
  getConflicts: () => [],
  getDispatches: () => [],
  selectRobot: () => {},
  executeKeypadCommand: (cmd) => {
    dispatchedCmds.push(cmd);
    return { commandId: cmd.commandId, accepted: true, processedAtMs: 20_000 };
  },
});
const unsubKpPanel = kpSvc.subscribe(() => {});
kpSvc.startListening();
await kpSvc.connectWebHid();
// 模拟切出 RadarDispatchView（退订但不销毁会话级服务）
unsubKpPanel();
ok('keypadService 在雷达面板卸载后保持 WebHID 已连接与全局键盘常驻监听',
  kpSvc.getSnapshot().webHidStatus === 'connected' &&
  kpSvc.getSnapshot().listening === true &&
  mockHidDevice.opened === true,
);
// 改键态下按 F12 绝不吞急停（Issue #21）
kpSvc.startRebind('priority_a');
kpSvc.handleKeyDown({
  code: 'F12',
  repeat: false,
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  target: null,
  preventDefault: () => {},
  stopPropagation: () => {},
});
ok('改键态按下 F12 立即退出改键并下发 global_estop(scope=all)',
  kpSvc.getSnapshot().rebindTarget === null &&
  dispatchedCmds[dispatchedCmds.length - 1]?.kind === 'global_estop' &&
  dispatchedCmds[dispatchedCmds.length - 1]?.scope === 'all',
);
// 通过 WebHID 硬件报告在只读模式下触发急停仍放行，非急停被拒
sinkReadonly = true;
const prevCount = dispatchedCmds.length;
await kpSvc.injectWebHidReport(new Uint8Array([0x31])); // stop_single_robot -> ignored in readonly
ok('只读机位屏蔽非急停 WebHID 指令', dispatchedCmds.length === prevCount);
hidReportHandler?.({ data: new DataView(new Uint8Array([0xff]).buffer) });
ok('只读机位 WebHID 0xFF 硬件急停恒放行',
  dispatchedCmds.length === prevCount + 1 &&
  dispatchedCmds[dispatchedCmds.length - 1]?.kind === 'global_estop',
);
// 重连同一设备应先 close 再 open（Issue #21）
await kpSvc.connectWebHid();
ok('重连 WebHID 先关旧设备再开新设备保持开启',
  hidCloseCount === 1 && hidOpenCount === 2 && mockHidDevice.opened === true,
);
await kpSvc.dispose();

// 9c. managedSimBridge：面板卸载后继续推送 componentPoses + 外层急停联动
const receivedComponentPoses = [];
const receivedMechSamples = [];
const unreachableTransport = {
  getStatus: async () => ({ ok: false, networkError: true, error: 'offline' }),
  startFleet: async () => ({ ok: false, networkError: true, error: 'offline' }),
  stopFleet: async () => ({ ok: true }),
  triggerEstop: async () => ({ ok: false, networkError: true, error: 'offline' }),
  clearEstop: async () => ({ ok: false, networkError: true, error: 'offline' }),
  releaseHold: async () => ({ ok: false, networkError: true, error: 'offline' }),
  triggerCuePreview: async () => ({ ok: false, networkError: true, error: 'offline' }),
};
const beforeUnloadCountBeforeSim = (winListeners.get('beforeunload') ?? []).length;
const simBridge = createManagedSimBridge({
  initialTeams: [9001, 9002],
  allowFallback: true,
  transport: unreachableTransport,
  fallbackPollIntervalMs: 60_000, // 单测走确定性 pollOnce 推进
  sinks: {
    onComponentPoses: (robot, poses) => receivedComponentPoses.push({ robot, count: poses.length }),
    onMechSample: (robot, s) => receivedMechSamples.push({ robot, channel: s.channel, v: s.value }),
  },
});
const unsubSimPanel = simBridge.subscribe(() => {});
const startedSim = await simBridge.start();
const beforeUnloadCountActiveSim = (winListeners.get('beforeunload') ?? []).length;
// 模拟切离 project 页（面板卸载退订）
unsubSimPanel();
receivedComponentPoses.length = 0;
receivedMechSamples.length = 0;
await simBridge.triggerCuePreview('turret-left', 9001);
await simBridge.pollOnce(Date.now() + 300);
ok('managedSimBridge 在面板退订后持续推送 5 节点 componentPoses 与机构遥测',
  startedSim === true &&
  simBridge.getSnapshot().running === true &&
  receivedComponentPoses.some((x) => x.robot === 9001 && x.count === 5) &&
  receivedMechSamples.length > 0,
);
// 外层全局急停在面板卸载态仍立即锁存托管模拟
simBridge.updateSafety({ globalEstopLatched: true });
await new Promise((r) => setTimeout(r, 10));
ok('managedSimBridge 在面板未挂载时响应外层 globalEstopLatched 立即锁存急停',
  simBridge.getSnapshot().estopLatched === true &&
  simBridge.getSnapshot().postEstopHold === true,
);
await simBridge.dispose();
const beforeUnloadCountAfterDispose = (winListeners.get('beforeunload') ?? []).length;
ok('managedSimBridge.dispose() 精确解绑 beforeunload 监听零泄漏',
  beforeUnloadCountActiveSim === beforeUnloadCountBeforeSim + 1 &&
  beforeUnloadCountAfterDispose === beforeUnloadCountBeforeSim,
  `before=${beforeUnloadCountBeforeSim}, active=${beforeUnloadCountActiveSim}, after=${beforeUnloadCountAfterDispose}`,
);
// 卸载竞态：dispose 期间并发 ensureLoaded 显式抛错而非返回 null 崩空指针
const simRace = createManagedSimBridge({ allowFallback: true, transport: unreachableTransport });
const simLoadP = simRace.ensureLoaded();
const simDisposeP = simRace.dispose();
let simRaceRejected = false;
try {
  await simLoadP;
} catch (err) {
  simRaceRejected = /disposed/i.test(String(err));
}
await simDisposeP;
ok('managedSimBridge 卸载竞态下 ensureLoaded 显式拒绝而非返回 null', simRaceRejected);

// 9d. hotReloadStore：跨页保留句柄、待应用队列与回滚栈 + 演出期自动模式 fail-closed 拦截
const baseShow = {
  id: 'rehearsal-show',
  durationShowUs: 30_000_000,
  paths: [
    {
      robot: 8810,
      waypoints: [
        { tShowUs: 0, xM: -2, yM: 0, headingRad: 0 },
        { tShowUs: 10_000_000, xM: 2, yM: 0, headingRad: 0 },
      ],
    },
  ],
};
const makeExternalPathJson = (endX) =>
  JSON.stringify({
    name: 'auto-a',
    samples: [
      { t: 0, x: 5.0, y: 4.0, heading: 0 },
      { t: 5, x: endX, y: 4.0, heading: 0 },
    ],
  });

const hrStore = createHotReloadStore({
  initialContext: {
    show: baseShow,
    safety: { showPhase: 'idle', estopLatched: false, showModeLocked: false, perimeterRunning: false },
  },
  debounceMs: 0,
  pollIntervalMs: 60_000,
});
const unsubHrPanel = hrStore.subscribe(() => {});
const watchId = await hrStore.registerMockWatch(makeExternalPathJson(7.0), {
  robot: 8810,
  filename: 'auto-a.traj',
});
const firstPendingId = hrStore.getSnapshot().engineSnapshot?.pending[0]?.id;
const applyRes = firstPendingId ? hrStore.applyPending(firstPendingId) : null;
ok('hotReloadStore 首次检测并应用路径生成回滚快照',
  Boolean(watchId) &&
  applyRes?.ok === true &&
  hrStore.getSnapshot().rollbackCount === 1,
);

// 模拟离开 edit 页切到 perform 并进入演出 running 态 + 开启 auto 模式
unsubHrPanel();
hrStore.setApplyMode('auto');
hrStore.updateContext({
  safety: { showPhase: 'running', estopLatched: false, showModeLocked: true, perimeterRunning: false },
});
hrStore.updateMockFile(watchId, makeExternalPathJson(8.2));
hrStore.flushDebounce(watchId);
ok('切页并开演后自动模式受安全门拦截挂入 pending（保留句柄与回滚栈）',
  hrStore.getSnapshot().watchCount === 1 &&
  hrStore.getSnapshot().pendingCount === 1 &&
  hrStore.getSnapshot().rollbackCount === 1 &&
  hrStore.getSnapshot().gateAllowed === false,
);
// 返回 edit 页并切回 idle 后，原句柄/pending/回滚栈全保留且可一键回滚
hrStore.updateContext({
  safety: { showPhase: 'idle', estopLatched: false, showModeLocked: false, perimeterRunning: false },
});
const rollbackRes = hrStore.rollbackLast();
ok('回编排切回 idle 后可一键回滚上一版路径快照',
  rollbackRes?.ok === true && hrStore.getSnapshot().rollbackCount === 0,
);
hrStore.dispose();
// 卸载竞态：hotReloadStore.dispose() 后或并发 ensureLoaded 显式拒绝而非返回 null
const hrRace = createHotReloadStore({ initialContext: { show: baseShow } });
const hrLoadP = hrRace.ensureLoaded();
hrRace.dispose();
let hrRaceRejected = false;
try {
  await hrLoadP;
} catch (err) {
  hrRaceRejected = /disposed/i.test(String(err));
}
ok('hotReloadStore 卸载竞态下 ensureLoaded 显式拒绝而非返回 null', hrRaceRejected);
await resetAllRuntimeServicesForTest();

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
