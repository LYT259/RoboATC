/**
 * hot-reload-check —— §9.2 排练期路径热重载独立验证脚本（Wave 1）。
 *
 * 覆盖：
 *  1. apps/console/src/usePathHotReload.ts 纯状态机控制器全链路：
 *     - FileSystemFileHandle 轮询监听（含伴读 settings.json 变更、File.size 超限前截断、读错误容错）；
 *     - 模拟测试钩子与去抖变更合并（多次快写仅按最新版触发一次 diff）；
 *     - 待应用队列（pending）、一键应用 + 精确回滚上一版快照（路径/时长/保险杠）、一键忽略防重复弹出；
 *     - 自动/手动模式严格受 evaluateHotReloadGate 硬拦截：armed/running/held/stopped/急停/演出模式锁/巡边中
 *       全部拒绝静默覆写轨迹，统一挂入 pending 并提示「有新版待应用，请先停演进入空闲态」，
 *       且回落空闲态不静默覆写，须操作员显式确认应用；回滚同样受安全门保护；
 *     - 损坏 JSON / 非有限数 / 超限文件 fail-closed 拒收，完整保留上一版已知良好路径并在修复后平滑恢复；
 *     - 膨胀 OBB-SAT 新增干涉红牌与舞台四区安全区违例告警联动；
 *  2. pathHotReload.css 中性灰 CSS token 0 硬编码色值与 RTL 逻辑属性守卫；
 *  3. PathHotReloadBar.tsx 独立可懒加载组件契约与文案注入守卫。
 *
 * 运行：node apps/console/scripts/hot-reload-check.mjs
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  DEFAULT_FOOTPRINT,
  DEFAULT_STAGE,
  HOT_RELOAD_PENDING_NOTICE_ZH,
  createDefaultStageZones,
} from '@roboatc/field-model';
import {
  DEFAULT_HOT_RELOAD_SAFETY,
  PathHotReloadEngine,
  usePathHotReload,
} from '../src/usePathHotReload.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONSOLE_SRC = join(HERE, '..', 'src');

let pass = 0;
let fail = 0;

function ok(name, cond, detail = '') {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function makePathJson(robot, waypoints) {
  return JSON.stringify({
    robot,
    waypoints: waypoints.map((w) => ({
      xM: w.xM,
      yM: w.yM,
      headingRad: w.headingRad ?? 0,
      tShowUs: w.tShowUs,
    })),
  });
}

function makeSettingsJson(lengthM, widthM) {
  return JSON.stringify({
    robotWidth: widthM,
    robotLength: lengthM,
    holonomicMode: true,
    robotMass: 50,
    robotMOI: 5.5,
    maxDriveSpeed: 4.0,
  });
}

function createBaseShow() {
  const stageZones = createDefaultStageZones(DEFAULT_STAGE);
  return {
    stageZones,
    show: {
      id: 'hot-reload-rehearsal',
      durationShowUs: 4_000_000,
      stageZones,
      paths: [
        {
          robot: 9001,
          waypoints: [
            { xM: -2.0, yM: -1.2, headingRad: 0, tShowUs: 0 },
            { xM: 2.0, yM: -1.2, headingRad: 0, tShowUs: 4_000_000 },
          ],
        },
        {
          robot: 9002,
          waypoints: [
            { xM: -2.0, yM: 1.2, headingRad: 0, tShowUs: 0 },
            { xM: 2.0, yM: 1.2, headingRad: 0, tShowUs: 4_000_000 },
          ],
        },
      ],
    },
  };
}

// ============================================================
// 1. 状态机：去抖合并、手动待应用队列、一键应用 + 精确回滚 + 一键忽略
// ============================================================
console.log('1. 状态机去抖检测、待应用队列、一键应用与精确回滚');

{
  const { show, stageZones } = createBaseShow();
  let latestShow = show;
  let applyEvents = 0;
  let rollbackEvents = 0;
  let fakeTime = 1_000_000;

  const engine = new PathHotReloadEngine({
    show,
    safety: { ...DEFAULT_HOT_RELOAD_SAFETY },
    footprintsByRobot: new Map([
      [9001, { ...DEFAULT_FOOTPRINT }],
      [9002, { ...DEFAULT_FOOTPRINT }],
    ]),
    stage: DEFAULT_STAGE,
    stageZones,
    applyMode: 'manual',
    debounceMs: 40,
    nowMs: () => (fakeTime += 100),
    onApplyPath: () => {
      applyEvents += 1;
    },
    onRollbackPath: () => {
      rollbackEvents += 1;
    },
    onShowChange: (next) => {
      latestShow = next;
    },
  });

  const v1Text = makePathJson(9001, [
    { xM: -2.0, yM: -1.2, tShowUs: 0 },
    { xM: 2.0, yM: -1.2, tShowUs: 4_000_000 },
  ]);
  const v2DraftText = makePathJson(9001, [
    { xM: -1.9, yM: -1.2, tShowUs: 0 },
    { xM: 2.1, yM: -1.2, tShowUs: 4_000_000 },
  ]);
  const v2FinalText = makePathJson(9001, [
    { xM: -1.5, yM: -1.2, tShowUs: 0 },
    { xM: 0.0, yM: -1.2, tShowUs: 1_500_000 },
    { xM: 2.5, yM: -1.2, tShowUs: 3_000_000 },
  ]);

  const watchId = engine.registerMockWatch(v1Text, {
    robot: 9001,
    filename: 'lead.path',
    seedBaseline: true,
  });
  ok(
    'seedBaseline 登记初始路径不产生误报 pending',
    engine.getSnapshot().watches.length === 1 && engine.getSnapshot().pending.length === 0,
  );

  // 连续快速写入两次（去抖窗口内合并，仅最新版生效）
  engine.updateMockFile(watchId, v2DraftText);
  engine.updateMockFile(watchId, v2FinalText, makeSettingsJson(0.98, 0.86));
  ok('去抖窗口到期前尚未提前触发 pending', engine.getSnapshot().pending.length === 0);

  await sleep(65);
  const snapPending = engine.getSnapshot();
  ok(
    '去抖窗口到期后仅保留最新版 pending 且 diff 摘要精确（航点 2→3，时长 4→3s，起/终漂移 0.5/0.5m）',
    snapPending.pending.length === 1 &&
      snapPending.pending[0].diff.waypointsBefore === 2 &&
      snapPending.pending[0].diff.waypointsAfter === 3 &&
      Math.abs(snapPending.pending[0].diff.durationAfterS - 3.0) < 1e-4 &&
      Math.abs(snapPending.pending[0].diff.startDriftM - 0.5) < 1e-3 &&
      Math.abs(snapPending.pending[0].diff.endDriftM - 0.5) < 1e-3 &&
      snapPending.pending[0].diff.interferenceAfterCount === 0 &&
      snapPending.pending[0].diff.zoneCompliantAfter === true,
  );

  // 一键应用
  const pendingId = snapPending.pending[0].id;
  const applyRes = engine.applyPending(pendingId);
  ok(
    '空闲态一键应用成功：更新 Show 路径、清空 pending 并压入回滚快照',
    applyRes.ok === true &&
      applyEvents === 1 &&
      latestShow.paths.find((p) => p.robot === 9001)?.waypoints.length === 3 &&
      engine.getSnapshot().pending.length === 0 &&
      engine.getSnapshot().rollbackStack.length === 1 &&
      engine.getSnapshot().lastApplied?.robot === 9001,
  );

  // 一键回滚上一版
  const rbRes = engine.rollbackLast();
  const restored9001 = latestShow.paths.find((p) => p.robot === 9001);
  ok(
    '一键回滚精确还原上一版路径（2 航点、起点 -2.0m、时长 4s）与保险杠快照',
    rbRes.ok === true &&
      rollbackEvents === 1 &&
      restored9001?.waypoints.length === 2 &&
      Math.abs(restored9001.waypoints[0].xM - -2.0) < 1e-6 &&
      latestShow.durationShowUs === 4_000_000 &&
      engine.getSnapshot().rollbackStack.length === 0,
  );

  // 一键忽略防重复弹出，直到内容再次变化
  const v3Text = makePathJson(9001, [
    { xM: -1.8, yM: -1.2, tShowUs: 0 },
    { xM: 1.8, yM: -1.2, tShowUs: 4_000_000 },
  ]);
  engine.updateMockFile(watchId, v3Text);
  engine.flushDebounce();
  const p3 = engine.getSnapshot().pending[0];
  const dismissed = p3 ? engine.dismissPending(p3.id) : false;
  engine.updateMockFile(watchId, v3Text);
  engine.flushDebounce();
  ok(
    '一键忽略后相同内容不再重复弹出，且当前 Show 保持未变',
    dismissed === true &&
      engine.getSnapshot().pending.length === 0 &&
      Math.abs(latestShow.paths.find((p) => p.robot === 9001).waypoints[0].xM - -2.0) < 1e-6,
  );

  engine.dispose();
}

// ============================================================
// 2. 自动模式 + 严格 fail-closed 安全门（6+ 非空闲/急停/锁定/巡边硬拦截）
// ============================================================
console.log('2. 自动模式与严格 fail-closed 安全门拦截矩阵');

{
  const { show, stageZones } = createBaseShow();
  let currentShow = show;
  let applyCount = 0;

  const engine = new PathHotReloadEngine({
    show,
    safety: { ...DEFAULT_HOT_RELOAD_SAFETY },
    footprintsByRobot: new Map([
      [9001, { ...DEFAULT_FOOTPRINT }],
      [9002, { ...DEFAULT_FOOTPRINT }],
    ]),
    stage: DEFAULT_STAGE,
    stageZones,
    applyMode: 'auto',
    debounceMs: 0,
    onApplyPath: () => {
      applyCount += 1;
    },
    onShowChange: (next) => {
      currentShow = next;
    },
  });

  const v1 = makePathJson(9001, [
    { xM: -2.0, yM: -1.2, tShowUs: 0 },
    { xM: 2.0, yM: -1.2, tShowUs: 4_000_000 },
  ]);
  const watchId = engine.registerMockWatch(v1, {
    robot: 9001,
    filename: 'auto.path',
    seedBaseline: true,
  });

  // 2a. 空闲 + 自动模式 → 立即自动应用并保存回滚快照
  const vIdleAuto = makePathJson(9001, [
    { xM: -1.6, yM: -1.2, tShowUs: 0 },
    { xM: 1.6, yM: -1.2, tShowUs: 4_000_000 },
  ]);
  engine.updateMockFile(watchId, vIdleAuto);
  ok(
    '空闲未锁态下自动模式即时应用新版路径并留存回滚快照',
    applyCount === 1 &&
      Math.abs(currentShow.paths.find((p) => p.robot === 9001).waypoints[0].xM - -1.6) < 1e-6 &&
      engine.getSnapshot().pending.length === 0 &&
      engine.getSnapshot().rollbackStack.length === 1,
  );

  // 2b. 全部 7 种非空闲/急停/演出模式锁/巡边中状态：自动模式、手动应用、回滚一律硬拦截
  const blockedStates = [
    ['armed', { showPhase: 'armed', estopLatched: false, showModeLocked: false, perimeterRunning: false }],
    ['running', { showPhase: 'running', estopLatched: false, showModeLocked: false, perimeterRunning: false }],
    ['held', { showPhase: 'held', estopLatched: false, showModeLocked: false, perimeterRunning: false }],
    ['stopped', { showPhase: 'stopped', estopLatched: false, showModeLocked: false, perimeterRunning: false }],
    ['estopLatched', { showPhase: 'idle', estopLatched: true, showModeLocked: false, perimeterRunning: false }],
    ['showModeLocked', { showPhase: 'idle', estopLatched: false, showModeLocked: true, perimeterRunning: false }],
    ['perimeterRunning', { showPhase: 'idle', estopLatched: false, showModeLocked: false, perimeterRunning: true }],
  ];

  let allStatesBlocked = true;
  let blockDetail = '';
  for (let i = 0; i < blockedStates.length; i++) {
    const [label, safety] = blockedStates[i];
    engine.updateContext({ safety });
    const nextPath = makePathJson(9001, [
      { xM: -1.5 + i * 0.05, yM: -1.2, tShowUs: 0 },
      { xM: 1.5, yM: -1.2, tShowUs: 4_000_000 },
    ]);
    engine.updateMockFile(watchId, nextPath);

    const snap = engine.getSnapshot();
    const pendingItem = snap.pending[0];
    const manualTry = pendingItem ? engine.applyPending(pendingItem.id) : { ok: true };
    const rollbackTry = engine.rollbackLast();

    const stateOk =
      applyCount === 1 &&
      Math.abs(currentShow.paths.find((p) => p.robot === 9001).waypoints[0].xM - -1.6) < 1e-6 &&
      snap.gate.allowed === false &&
      snap.pending.length === 1 &&
      pendingItem?.deferredFromAuto === true &&
      pendingItem?.blockedByGate === true &&
      pendingItem?.gateDecision.message.includes(HOT_RELOAD_PENDING_NOTICE_ZH) &&
      manualTry.ok === false &&
      rollbackTry.ok === false;

    if (!stateOk) {
      allStatesBlocked = false;
      blockDetail = `状态 ${label} 未严格阻断`;
      break;
    }
  }
  ok(
    '7 种非空闲/急停/演出锁/巡边态下：自动模式硬拦截入 pending、手动应用与回滚均拒收、绝不覆写运行中轨迹',
    allStatesBlocked,
    blockDetail,
  );

  // 2c. 停演恢复空闲态后：pending 解锁可供一键应用，但绝不静默自动覆写
  engine.updateContext({ safety: { ...DEFAULT_HOT_RELOAD_SAFETY } });
  const afterReturnIdle = engine.getSnapshot();
  ok(
    '停演回归空闲态后安全门恢复允许，但已挂起 pending 不静默自动覆写，等待操作员显式确认',
    afterReturnIdle.gate.allowed === true &&
      afterReturnIdle.pending.length === 1 &&
      afterReturnIdle.pending[0].blockedByGate === false &&
      applyCount === 1,
  );

  const explicitApply = engine.applyPending(afterReturnIdle.pending[0].id);
  ok(
    '操作员显式点击一键应用后成功生效',
    explicitApply.ok === true && applyCount === 2 && engine.getSnapshot().pending.length === 0,
  );

  engine.dispose();
}

// ============================================================
// 3. FileSystemFileHandle 轮询、损坏/超限文件保留旧版、新干涉与四区红牌
// ============================================================
console.log('3. FileSystemFileHandle 轮询、损坏/超限 fail-closed 与新干涉/四区红牌');

{
  const { show, stageZones } = createBaseShow();
  let currentShow = show;

  let diskPathText = makePathJson(9001, [
    { xM: -2.0, yM: -1.2, tShowUs: 0 },
    { xM: 2.0, yM: -1.2, tShowUs: 4_000_000 },
  ]);
  let diskPathSizeOverride = null;
  let diskSettingsText = makeSettingsJson(0.9, 0.8);
  let simulateReadFailure = false;

  const mockHandle = {
    name: 'stage_lead.json',
    async getFile() {
      if (simulateReadFailure) throw new Error('NotAllowedError: permission revoked');
      return {
        name: 'stage_lead.json',
        size: diskPathSizeOverride ?? Buffer.byteLength(diskPathText, 'utf8'),
        lastModified: Date.now(),
        async text() {
          return diskPathText;
        },
      };
    },
  };

  const mockSettingsHandle = {
    name: 'settings.json',
    async getFile() {
      return {
        name: 'settings.json',
        size: Buffer.byteLength(diskSettingsText, 'utf8'),
        lastModified: Date.now(),
        async text() {
          return diskSettingsText;
        },
      };
    },
  };

  const engine = new PathHotReloadEngine({
    show,
    safety: { ...DEFAULT_HOT_RELOAD_SAFETY },
    footprintsByRobot: new Map([
      [9001, { ...DEFAULT_FOOTPRINT }],
      [9002, { ...DEFAULT_FOOTPRINT }],
    ]),
    stage: DEFAULT_STAGE,
    stageZones,
    applyMode: 'manual',
    debounceMs: 0,
    maxFileBytes: 4096,
    onShowChange: (next) => {
      currentShow = next;
    },
  });

  await engine.addFileHandleWatch(mockHandle, {
    robot: 9001,
    filename: 'stage_lead.json',
    settingsHandle: mockSettingsHandle,
    seedBaseline: true,
  });

  // 3a. 写入损坏 JSON → 拒收并保留旧版已知良好路径
  diskPathText = '{"robot": 9001, "waypoints": [BROKEN';
  await engine.pollNow(true);
  const snapCorrupt = engine.getSnapshot();
  ok(
    '损坏 JSON 经 FileSystemFileHandle 轮询被 fail-closed 拒收并保留旧版路径',
    snapCorrupt.errors.length === 1 &&
      snapCorrupt.errors[0].error.code === 'INVALID_JSON' &&
      snapCorrupt.errors[0].preservedLastGood === true &&
      snapCorrupt.pending.length === 0 &&
      Math.abs(currentShow.paths.find((p) => p.robot === 9001).waypoints[0].xM - -2.0) < 1e-6,
  );

  // 3b. 超限 File.size 在读入内存前直接拒收
  diskPathSizeOverride = 10_000_000;
  await engine.pollNow(true);
  ok(
    '超过 maxFileBytes 的句柄文件在读取正文前直接拒收（FILE_TOO_LARGE）',
    engine.getSnapshot().errors[0]?.error.code === 'FILE_TOO_LARGE',
  );
  diskPathSizeOverride = null;

  // 3c. 句柄读权限异常容错不崩溃
  simulateReadFailure = true;
  await engine.pollNow(true);
  ok(
    '文件句柄读失败（权限失效/移动）容错记录错误而不抛未捕获异常',
    engine.getSnapshot().errors[0]?.preservedLastGood === true,
  );
  simulateReadFailure = false;

  // 3d. 恢复合法文件，但路线既与 #9002 迎面冲突又探入外圈安全区 → 触发红牌告警
  diskPathText = makePathJson(9001, [
    { xM: 2.0, yM: 1.2, headingRad: Math.PI, tShowUs: 0 },
    { xM: -5.6, yM: 1.2, headingRad: Math.PI, tShowUs: 4_000_000 },
  ]);
  await engine.pollNow(true);
  const snapRisk = engine.getSnapshot();
  ok(
    '文件修复后自动恢复检测，精准标出新增膨胀 OBB-SAT 干涉与舞台四区违例红牌',
    snapRisk.pending.length === 1 &&
      snapRisk.hasRiskyPending === true &&
      snapRisk.pending[0].diff.interferenceBeforeCount === 0 &&
      snapRisk.pending[0].diff.interferenceAfterCount === 1 &&
      snapRisk.pending[0].diff.hasNewInterference === true &&
      snapRisk.pending[0].diff.zoneCompliantAfter === false &&
      snapRisk.pending[0].diff.hasNewZoneViolation === true,
  );

  // 3e. 仅变更伴读 settings.json（保持 .path 不变）也能触发指纹刷新与复核
  diskPathText = makePathJson(9001, [
    { xM: -2.0, yM: 0.1, tShowUs: 0 },
    { xM: 2.0, yM: 0.1, tShowUs: 4_000_000 },
  ]);
  await engine.pollNow(true);
  engine.applyPending(engine.getSnapshot().pending[0].id);
  const prevFp = engine.getSnapshot().watches[0].lastAppliedFingerprint;

  diskSettingsText = makeSettingsJson(0.95, 1.26); // 车宽加宽后距 #9002 (y=1.2) 仅剩 1.1 - (0.63 + 0.40) = 0.07m < 0.15m 裕度
  await engine.pollNow(true);
  const snapSettingsChanged = engine.getSnapshot();
  ok(
    '仅伴读 settings.json 变动即可触发新指纹并暴露膨胀 OBB-SAT 裕度侵入',
    snapSettingsChanged.pending.length === 1 &&
      snapSettingsChanged.pending[0].fingerprint !== prevFp &&
      snapSettingsChanged.pending[0].diff.interferenceBeforeCount === 0 &&
      snapSettingsChanged.pending[0].diff.interferenceAfterCount === 1 &&
      snapSettingsChanged.pending[0].diff.newConflictPairs[0]?.status === 'margin-intrusion',
  );

  engine.dispose();
}

// ============================================================
// 3.5 批量应用、外部 Show 变动自动刷新 pending diff 与 React Hook 真实挂载自检
// ============================================================
console.log('3.5 批量应用、外部编排联动刷新与 usePathHotReload Hook 真实渲染');

{
  const { show, stageZones } = createBaseShow();
  let latestShow = show;
  const engine = new PathHotReloadEngine({
    show,
    safety: { ...DEFAULT_HOT_RELOAD_SAFETY },
    footprintsByRobot: new Map([
      [9001, { ...DEFAULT_FOOTPRINT }],
      [9002, { ...DEFAULT_FOOTPRINT }],
    ]),
    stage: DEFAULT_STAGE,
    stageZones,
    applyMode: 'manual',
    debounceMs: 0,
    onShowChange: (next) => {
      latestShow = next;
    },
  });

  // 同时对 9001 和 9002 登记模拟监听并产生变更
  const w1 = engine.registerMockWatch(
    makePathJson(9001, [
      { xM: -1.8, yM: -1.2, tShowUs: 0 },
      { xM: 1.8, yM: -1.2, tShowUs: 4_000_000 },
    ]),
    { robot: 9001, filename: 'r1.json' },
  );
  const w2 = engine.registerMockWatch(
    makePathJson(9002, [
      { xM: -1.8, yM: 1.2, tShowUs: 0 },
      { xM: 1.8, yM: 1.2, tShowUs: 4_000_000 },
    ]),
    { robot: 9002, filename: 'r2.json' },
  );

  // 外部编辑将 9002 移到 y=-1.2 与 9001 的 pending 冲突 → updateContext 应自动刷新 pending diff
  const shiftedShow = {
    ...show,
    paths: [
      show.paths[0],
      {
        robot: 9002,
        waypoints: [
          { xM: 1.8, yM: -1.2, headingRad: Math.PI, tShowUs: 0 },
          { xM: -1.8, yM: -1.2, headingRad: Math.PI, tShowUs: 4_000_000 },
        ],
      },
    ],
  };
  engine.updateContext({ show: shiftedShow });
  const r1Pending = engine.getSnapshot().pending.find((p) => p.watchId === w1);
  ok(
    '外部 Show 变动后自动刷新已挂起 pending 的 OBB-SAT 干涉 diff',
    Boolean(r1Pending && r1Pending.diff.interferenceAfterCount === 1),
  );

  // 还原安全 Show 并验证批量 applyAllPending（先非空闲拦截，再空闲批量通过）
  engine.updateContext({
    show,
    safety: { showPhase: 'running', estopLatched: false, showModeLocked: false, perimeterRunning: false },
  });
  const blockedBatch = engine.applyAllPending();
  engine.updateContext({ safety: { ...DEFAULT_HOT_RELOAD_SAFETY } });
  const okBatch = engine.applyAllPending();
  ok(
    'applyAllPending 在 running 态硬拦截，回归 idle 后一键批量应用两机更新并留存双快照',
    blockedBatch.ok === false &&
      okBatch.ok === true &&
      engine.getSnapshot().pending.length === 0 &&
      engine.getSnapshot().rollbackStack.length === 2 &&
      Math.abs(latestShow.paths.find((p) => p.robot === 9001).waypoints[0].xM - -1.8) < 1e-6 &&
      Math.abs(latestShow.paths.find((p) => p.robot === 9002).waypoints[0].xM - -1.8) < 1e-6 &&
      w1 !== w2,
  );

  // 手动超限文件预检不抛错且记录 FILE_TOO_LARGE
  engine.reportOversizedManualFile({
    filename: 'huge.path',
    robot: 9001,
    byteSize: 9_999_999,
  });
  ok(
    'reportOversizedManualFile 直接拒收超大手动文件并保留已应用 Show',
    engine.getSnapshot().errors[0]?.error.code === 'FILE_TOO_LARGE' &&
      Math.abs(latestShow.paths.find((p) => p.robot === 9001).waypoints[0].xM - -1.8) < 1e-6,
  );

  engine.dispose();

  // 真实 React 组件挂载 usePathHotReload（SSR 验证零 Hook 异常与完整 API 表面）
  let capturedApi = null;
  function ProbeHook() {
    capturedApi = usePathHotReload({
      show,
      safety: { ...DEFAULT_HOT_RELOAD_SAFETY },
      stage: DEFAULT_STAGE,
      stageZones,
    });
    return React.createElement('div', null, capturedApi.snapshot.gate.allowed ? 'ready' : 'blocked');
  }
  const html = renderToStaticMarkup(React.createElement(ProbeHook));
  ok(
    'usePathHotReload React Hook 真实渲染零报错并暴露完整操作与模拟测试钩子 API',
    html === '<div>ready</div>' &&
      typeof capturedApi?.applyPending === 'function' &&
      typeof capturedApi?.rollbackLast === 'function' &&
      typeof capturedApi?.dismissPending === 'function' &&
      typeof capturedApi?.testHooks?.registerMockWatch === 'function' &&
      typeof capturedApi?.testHooks?.updateMockFile === 'function',
  );
}

// ============================================================
// 4. CSS Token 0 硬编码色值、RTL 逻辑属性与 UI 组件契约检查
// ============================================================
console.log('4. CSS Token 零硬编码色值、RTL 逻辑属性与组件契约');

const cssText = readFileSync(join(CONSOLE_SRC, 'pathHotReload.css'), 'utf8');
const hasHardcodedCssColor = /#[0-9a-fA-F]{3,8}\b|rgba?\s*\(|hsla?\s*\(/.test(cssText);
const usesRequiredTokens =
  cssText.includes('var(--bg-panel)') &&
  cssText.includes('var(--bg-deep)') &&
  cssText.includes('var(--border)') &&
  cssText.includes('var(--accent)') &&
  cssText.includes('var(--bad-soft)') &&
  cssText.includes('var(--warn-soft)') &&
  cssText.includes('var(--ok-soft)');
const usesLogicalProps =
  cssText.includes('padding-inline') &&
  cssText.includes('margin-inline-start') &&
  cssText.includes('border-inline-start') &&
  cssText.includes('border-block-start');
const hasPhysicalRtlProps =
  /\b(margin|padding|border)-(left|right)\s*:/.test(cssText);

ok(
  'pathHotReload.css 严格 0 硬编码色值，全量复用中性灰 CSS token（ADR-0022）',
  !hasHardcodedCssColor && usesRequiredTokens,
);
ok(
  'pathHotReload.css 使用 RTL 逻辑属性且零物理 left/right 方向属性',
  usesLogicalProps && !hasPhysicalRtlProps,
);

const barText = readFileSync(join(CONSOLE_SRC, 'PathHotReloadBar.tsx'), 'utf8');
const hookText = readFileSync(join(CONSOLE_SRC, 'usePathHotReload.ts'), 'utf8');
const hasHardcodedTsxColor = /#[0-9a-fA-F]{3,8}\b|rgba?\s*\(|hsla?\s*\(/.test(barText);
ok(
  'PathHotReloadBar.tsx 0 硬编码色值、导出中/英默认表、10 语映射与懒加载宿主组件，且对 ui-strings 仅作 type-only 引用',
  !hasHardcodedTsxColor &&
    barText.includes('export const PATH_HOT_RELOAD_STRINGS_ZH') &&
    barText.includes('export const PATH_HOT_RELOAD_STRINGS_EN') &&
    barText.includes('export function pathHotReloadStringsFromI18n') &&
    barText.includes('strings?: Partial<PathHotReloadBarStrings>') &&
    barText.includes('i18n?: Partial<PathHotReloadBarStrings> | Strings') &&
    barText.includes('export function PathHotReloadBar') &&
    barText.includes('export function PathHotReloadSection') &&
    barText.includes('export default PathHotReloadSection') &&
    barText.includes('role="alert"') &&
    !/import\s+\{[^}]*\}\s+from\s+['"]\.\/ui-strings['"]/.test(barText) &&
    hookText.includes('export function usePathHotReload') &&
    hookText.includes('export class PathHotReloadEngine'),
);

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
