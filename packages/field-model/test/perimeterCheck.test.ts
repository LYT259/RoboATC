import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_FOOTPRINT,
  DEFAULT_STAGE,
  PerimeterCheckEngine,
  PerimeterSimDriver,
  createDefaultStageZones,
  normalizeAngleRad,
  type PerimeterCheckSnapshot,
  type PerimeterRobotTelemetrySample,
  type Point2D,
} from '../src/index.ts';
import { isPerimeterReadyToStart, type StageZoneConfig } from '@roboatc/show-protocol';

/** 用确定性注入时钟跑完仿真，返回全部历史快照 */
function runSimUntilTerminal(
  driver: PerimeterSimDriver,
  opts: {
    startMs?: number;
    dtS?: number;
    stepMs?: number;
    maxSteps?: number;
    fault?: Parameters<PerimeterSimDriver['step']>[0]['fault'];
    faultRobot?: number;
    faultTriggerRatio?: number;
    batteryVolts?: number;
    globalEstopAtStep?: number;
    ladderLevel?: 'P1' | 'P2' | 'P3';
  } = {},
): { final: PerimeterCheckSnapshot; history: PerimeterCheckSnapshot[] } {
  const startMs = opts.startMs ?? 10_000;
  const dtS = opts.dtS ?? 0.5;
  const stepMs = opts.stepMs ?? Math.round(dtS * 1000);
  const maxSteps = opts.maxSteps ?? 400;
  const history: PerimeterCheckSnapshot[] = [];
  let nowMs = startMs;

  let snap = driver.start(nowMs);
  history.push(snap);

  for (let k = 0; k < maxSteps; k++) {
    if (snap.state !== 'running') break;
    nowMs += stepMs;
    const estop = opts.globalEstopAtStep !== undefined && k >= opts.globalEstopAtStep;
    snap = driver.step({
      dtS,
      nowMs,
      fault: opts.fault,
      faultRobot: opts.faultRobot,
      faultTriggerRatio: opts.faultTriggerRatio,
      batteryVolts: opts.batteryVolts,
      globalEstopLatched: estop,
      ladderLevel: opts.ladderLevel,
    });
    history.push(snap);
  }
  return { final: snap, history };
}

describe('perimeterCheck —— 动态巡边自检闭环纯核心状态机（Stage 2）', () => {
  const stage = DEFAULT_STAGE; // 12×8m
  const stageZones = createDefaultStageZones(stage);

  it('1. 正常全队巡边闭环：idle → static_check → running_loop → returning → passed，且对齐 PerimeterVerificationSummary', () => {
    const teams = [9001, 9002, 9003];
    const engine = new PerimeterCheckEngine({
      showId: 'show-stage2-ok',
      teams,
      stageOrMap: stage,
      stageZones,
      initialNowMs: 1000,
    });

    const idleSnap = engine.getSnapshot();
    assert.equal(idleSnap.state, 'idle');
    assert.equal(idleSnap.phase, 'idle');
    assert.equal(idleSnap.readyToStart, false);
    assert.equal(isPerimeterReadyToStart(idleSnap.summary, teams), false);
    assert.equal(idleSnap.planPaths.length, 3);
    assert.ok(idleSnap.centerlineLoop.length >= 4);

    const driver = new PerimeterSimDriver(engine);
    const { final, history } = runSimUntilTerminal(driver, { dtS: 0.4, stepMs: 400 });

    const seenPhases = new Set(history.map((h) => h.phase));
    assert.ok(seenPhases.has('static_check'), '应经历 static_check');
    assert.ok(seenPhases.has('running_loop'), '应经历 running_loop');
    assert.ok(seenPhases.has('passed'), '最终应通过 passed');

    assert.equal(final.state, 'passed');
    assert.equal(final.phase, 'passed');
    assert.equal(final.readyToStart, true);
    assert.equal(final.summary.allPassed, true);
    assert.equal(isPerimeterReadyToStart(final.summary, teams), true);
    assert.equal(final.blockingIssues.length, 0);
    assert.ok(final.minSafetyClearanceM >= 0.1, `安全区净距应 ≥ 0.1m，实得 ${final.minSafetyClearanceM}`);
    assert.ok(
      final.minRobotClearanceM !== null && final.minRobotClearanceM >= final.thresholds.minRobotSeparationM,
      `双车最小间距应 ≥ ${final.thresholds.minRobotSeparationM}m，实得 ${final.minRobotClearanceM}`,
    );

    for (const r of final.robots) {
      assert.equal(r.status, 'passed');
      assert.equal(r.stage, 'passed');
      assert.equal(r.staticPosePassed, true);
      assert.equal(r.dynamicLoopPassed, true);
      assert.equal(r.returnedToStart, true);
      assert.equal(r.coverageRatio, 1);
      assert.equal(r.zoneViolations, 0);
      assert.equal(r.failureCodes.length, 0);
    }
  });

  it('2. 支持从后台进退场区出发 → 沿安全区内边界巡边 → 归位完整闭环', () => {
    const teams = [9011, 9012];
    const startPositions = new Map<number, Point2D>([
      [9011, { xM: -1.1, yM: -3.2 }],
      [9012, { xM: 1.1, yM: -3.2 }],
    ]);
    const engine = new PerimeterCheckEngine({
      showId: 'show-entry-exit',
      teams,
      stageOrMap: stage,
      stageZones,
      startPositions,
      initialNowMs: 2000,
    });
    const driver = new PerimeterSimDriver(engine);
    const { final, history } = runSimUntilTerminal(driver, { dtS: 0.4, stepMs: 400, maxSteps: 500 });

    assert.equal(final.state, 'passed', `拦截项: ${final.blockingIssues.map((b) => b.message).join('; ')}`);
    assert.equal(final.readyToStart, true);
    assert.equal(isPerimeterReadyToStart(final.summary, teams), true);
    // 验证经历过 departing 或 entry-exit 区域
    const sawEntryExit = history.some((h) => h.robots.some((r) => r.currentZoneKind === 'entry-exit'));
    assert.equal(sawEntryExit, true, '应记录机器人从后台进退场区出发');
  });

  it('3. 起始摆位与朝向偏差超差立即 fail-closed 拦截', () => {
    const teams = [9001, 9002];
    const engine = new PerimeterCheckEngine({
      showId: 'show-start-dev',
      teams,
      stageOrMap: stage,
      stageZones,
      thresholds: { maxStartPoseErrorM: 0.25, maxStartHeadingErrorRad: 0.26 },
    });
    const driver = new PerimeterSimDriver(engine);
    const { final } = runSimUntilTerminal(driver, {
      fault: 'start_pose_deviation',
      faultRobot: 9001,
    });

    assert.equal(final.state, 'failed');
    assert.equal(final.readyToStart, false);
    assert.equal(isPerimeterReadyToStart(final.summary, teams), false);
    assert.ok(final.blockingIssues.some((b) => b.code === 'start_pose_deviation' && b.robot === 9001));

    // 朝向偏差超差测试（偏转 35° > 15°）
    engine.reset(20_000);
    const snapStart = engine.start(20_000);
    const w0a = snapStart.planPaths[0]!.waypoints[0]!;
    const w0b = snapStart.planPaths[1]!.waypoints[0]!;
    const yawFail = engine.step(
      {
        robots: [
          {
            robot: 9001,
            connected: true,
            pose: { xM: w0a.xM, yM: w0a.yM, headingRad: w0a.headingRad + (35 * Math.PI) / 180 },
            batteryVolts: 12.6,
          },
          {
            robot: 9002,
            connected: true,
            pose: { xM: w0b.xM, yM: w0b.yM, headingRad: w0b.headingRad },
            batteryVolts: 12.6,
          },
        ],
      },
      20_100,
    );
    assert.equal(yawFail.state, 'failed');
    assert.equal(yawFail.readyToStart, false);
    assert.ok(yawFail.blockingIssues.some((b) => b.code === 'start_heading_deviation' && b.robot === 9001));
  });

  it('4. 动态巡边摆位/轨迹偏差超差拦截且终态绝不自动放行', () => {
    const teams = [9001, 9002];
    const engine = new PerimeterCheckEngine({
      showId: 'show-path-dev',
      teams,
      stageOrMap: stage,
      stageZones,
      thresholds: { maxPathDeviationM: 0.35 },
    });
    const driver = new PerimeterSimDriver(engine);
    const { final } = runSimUntilTerminal(driver, {
      dtS: 0.4,
      stepMs: 400,
      fault: 'path_deviation',
      faultRobot: 9002,
      faultTriggerRatio: 0.2,
    });

    assert.equal(final.state, 'failed');
    assert.equal(final.phase, 'failed');
    assert.equal(final.readyToStart, false);
    assert.ok(final.blockingIssues.some((b) => b.code === 'path_deviation' && b.robot === 9002));
    const r2 = final.robots.find((r) => r.robot === 9002)!;
    assert.equal(r2.status, 'failed');
    assert.ok(r2.metrics.maxOdometryDriftM > 0.35);

    // 故障后即使后续喂入“正常”遥测，状态机绝不自动恢复或放行
    const afterClean = driver.step({ dtS: 0.4, nowMs: final.updatedAtMs + 400, fault: 'none' });
    assert.equal(afterClean.state, 'failed');
    assert.equal(afterClean.readyToStart, false);
  });

  it('5. 双车最小间距不足立即拦截并标记双方车号', () => {
    const teams = [9001, 9002, 9003];
    const engine = new PerimeterCheckEngine({
      showId: 'show-spacing',
      teams,
      stageOrMap: stage,
      stageZones,
      thresholds: { minRobotSeparationM: 1.05 },
    });
    const driver = new PerimeterSimDriver(engine);
    const { final } = runSimUntilTerminal(driver, {
      dtS: 0.4,
      stepMs: 400,
      fault: 'robot_spacing_violation',
      faultRobot: 9001,
      faultTriggerRatio: 0.15,
    });

    assert.equal(final.state, 'failed');
    assert.equal(final.readyToStart, false);
    const spacingIssues = final.blockingIssues.filter((b) => b.code === 'robot_spacing_violation');
    assert.ok(spacingIssues.length >= 1, '应报告双车最小间距违例');
    assert.ok(
      final.minRobotClearanceM !== null && final.minRobotClearanceM < 1.05,
      `实测最小间距应 < 1.05m，实得 ${final.minRobotClearanceM}`,
    );
  });

  it('6. 触碰/入侵安全区立即硬停拦截（fail-closed）', () => {
    const teams = [9001, 9002];
    const engine = new PerimeterCheckEngine({
      showId: 'show-safety-zone',
      teams,
      stageOrMap: stage,
      stageZones,
    });
    const driver = new PerimeterSimDriver(engine);
    const { final } = runSimUntilTerminal(driver, {
      dtS: 0.4,
      stepMs: 400,
      fault: 'safety_zone_intrusion',
      faultRobot: 9001,
      faultTriggerRatio: 0.18,
    });

    assert.equal(final.state, 'failed');
    assert.equal(final.readyToStart, false);
    assert.ok(final.blockingIssues.some((b) => b.code === 'safety_zone_intrusion' && b.robot === 9001));
    const r1 = final.robots.find((r) => r.robot === 9001)!;
    assert.ok(r1.zoneViolations >= 1);
    assert.equal(r1.metrics.minSafetyClearanceM, 0);
  });

  it('7. 断链、位姿过期、低电量与巡边超速均立即拦截', () => {
    const teams = [9001, 9002];

    // 7a. 断链拦截
    {
      const engine = new PerimeterCheckEngine({ showId: 's-link', teams, stageOrMap: stage, stageZones });
      const driver = new PerimeterSimDriver(engine);
      const { final } = runSimUntilTerminal(driver, { fault: 'link_lost', faultRobot: 9002, faultTriggerRatio: 0.12 });
      assert.equal(final.state, 'failed');
      assert.ok(final.blockingIssues.some((b) => b.code === 'link_lost' && b.robot === 9002));
    }

    // 7b. 位姿过期拦截（> poseTimeoutMs）
    {
      const engine = new PerimeterCheckEngine({
        showId: 's-stale',
        teams,
        stageOrMap: stage,
        stageZones,
        thresholds: { poseTimeoutMs: 1000 },
      });
      const s0 = engine.start(5000);
      const w0 = s0.planPaths[0]!.waypoints[0]!;
      const w1 = s0.planPaths[1]!.waypoints[0]!;
      const s1 = engine.step(
        {
          robots: [
            { robot: 9001, connected: true, pose: { xM: w0.xM, yM: w0.yM, headingRad: w0.headingRad }, poseUpdatedAtMs: 5000, batteryVolts: 12.5 },
            { robot: 9002, connected: true, pose: { xM: w1.xM, yM: w1.yM, headingRad: w1.headingRad }, poseUpdatedAtMs: 6500, batteryVolts: 12.5 },
          ],
        },
        6600,
      );
      assert.equal(s1.state, 'failed');
      assert.ok(s1.blockingIssues.some((b) => b.code === 'link_lost' && b.robot === 9001));
    }

    // 7c. 低电量拦截
    {
      const engine = new PerimeterCheckEngine({
        showId: 's-batt',
        teams,
        stageOrMap: stage,
        stageZones,
        thresholds: { minBatteryVolts: 11.2 },
      });
      const driver = new PerimeterSimDriver(engine);
      const { final } = runSimUntilTerminal(driver, { fault: 'low_battery', faultRobot: 9001, faultTriggerRatio: 0.1 });
      assert.equal(final.state, 'failed');
      assert.ok(final.blockingIssues.some((b) => b.code === 'low_battery' && b.robot === 9001));
    }

    // 7d. 巡边超速拦截
    {
      const engine = new PerimeterCheckEngine({ showId: 's-speed', teams, stageOrMap: stage, stageZones });
      const driver = new PerimeterSimDriver(engine);
      const { final } = runSimUntilTerminal(driver, { fault: 'speed_limit_exceeded', faultRobot: 9001, faultTriggerRatio: 0.1 });
      assert.equal(final.state, 'failed');
      assert.ok(final.blockingIssues.some((b) => b.code === 'speed_limit_exceeded' && b.robot === 9001));
    }
  });

  it('8. 全场急停即时中止（运行中与通过后均立即作废，解除急停绝不自动恢复）', () => {
    const teams = [9001, 9002];
    const engine = new PerimeterCheckEngine({ showId: 's-estop', teams, stageOrMap: stage, stageZones });
    const driver = new PerimeterSimDriver(engine);

    // 8a. 巡边进行中触发全场急停 → 立即 aborted
    const { final } = runSimUntilTerminal(driver, { dtS: 0.4, stepMs: 400, globalEstopAtStep: 5 });
    assert.equal(final.state, 'aborted');
    assert.equal(final.phase, 'aborted');
    assert.equal(final.readyToStart, false);
    assert.ok(final.blockingIssues.some((b) => b.code === 'global_estop'));

    // 解除急停后再步进 → 绝不自动续行或恢复
    const afterClear = driver.step({ dtS: 0.4, nowMs: final.updatedAtMs + 400, globalEstopLatched: false });
    assert.equal(afterClear.state, 'aborted');
    assert.equal(afterClear.readyToStart, false);

    // 8b. 急停锁存状态下禁止 start
    const blockedStart = driver.start(final.updatedAtMs + 800, { globalEstopLatched: true });
    assert.equal(blockedStart.state, 'aborted');
    assert.equal(blockedStart.readyToStart, false);

    // 8c. 即使已 passed，后续触发全场急停也立即作废门禁
    driver.reset(30_000);
    const { final: passedSnap } = runSimUntilTerminal(driver, { startMs: 30_000, dtS: 0.4, stepMs: 400 });
    assert.equal(passedSnap.state, 'passed');
    assert.equal(passedSnap.readyToStart, true);

    const invalidated = driver.step({
      dtS: 0.4,
      nowMs: passedSnap.updatedAtMs + 200,
      globalEstopLatched: true,
    });
    assert.equal(invalidated.state, 'aborted');
    assert.equal(invalidated.readyToStart, false);
    assert.equal(isPerimeterReadyToStart(invalidated.summary, teams), false);
  });

  it('9. 超时、非有限遥测与非法四区均 fail-closed 拦截', () => {
    const teams = [9001];

    // 9a. 超时
    const engineTimeout = new PerimeterCheckEngine({
      showId: 's-timeout',
      teams,
      stageOrMap: stage,
      stageZones,
      thresholds: { timeoutMs: 3000 },
    });
    const s0 = engineTimeout.start(1000);
    const wp0 = s0.planPaths[0]!.waypoints[0]!;
    const timedOut = engineTimeout.step(
      {
        robots: [{ robot: 9001, connected: true, pose: { xM: wp0.xM, yM: wp0.yM, headingRad: wp0.headingRad }, batteryVolts: 12.6 }],
      },
      5000,
    );
    assert.equal(timedOut.state, 'failed');
    assert.ok(timedOut.blockingIssues.some((b) => b.code === 'timeout'));

    // 9b. NaN 遥测
    const engineNan = new PerimeterCheckEngine({ showId: 's-nan', teams, stageOrMap: stage, stageZones });
    engineNan.start(1000);
    const nanSnap = engineNan.step(
      {
        robots: [{ robot: 9001, connected: true, pose: { xM: Number.NaN, yM: 0, headingRad: 0 }, batteryVolts: 12.6 } as PerimeterRobotTelemetrySample],
      },
      1100,
    );
    assert.equal(nanSnap.state, 'failed');
    assert.ok(nanSnap.blockingIssues.some((b) => b.code === 'invalid_telemetry'));

    // 9c. 缺少安全区的非法舞台配置
    const badZones: StageZoneConfig = {
      ...stageZones,
      zones: stageZones.zones.filter((z) => z.kind !== 'safety'),
    };
    const engineBad = new PerimeterCheckEngine({
      showId: 's-bad-zones',
      teams,
      stageOrMap: stage,
      stageZones: badZones,
    });
    const badStart = engineBad.start(1000);
    assert.equal(badStart.state, 'failed');
    assert.equal(badStart.readyToStart, false);
    assert.ok(badStart.blockingIssues.some((b) => b.code === 'invalid_stage_zones'));
  });

  it('10. 注入时钟确定性故障重放：两次执行结果逐字段完全一致', () => {
    const teams = [9001, 9002, 9003];
    const runOnce = () => {
      const eng = new PerimeterCheckEngine({
        showId: 'replay-det',
        teams,
        stageOrMap: stage,
        stageZones,
        footprint: DEFAULT_FOOTPRINT,
        initialNowMs: 50_000,
      });
      const drv = new PerimeterSimDriver(eng);
      return runSimUntilTerminal(drv, {
        startMs: 50_000,
        dtS: 0.35,
        stepMs: 350,
        fault: 'path_deviation',
        faultRobot: 9002,
        faultTriggerRatio: 0.25,
      }).final;
    };

    const a = runOnce();
    const b = runOnce();
    assert.equal(a.state, 'failed');
    assert.deepEqual(a, b);
    assert.ok(Math.abs(normalizeAngleRad(3 * Math.PI) - Math.PI) < 1e-12);
    assert.ok(Math.abs(normalizeAngleRad(-3 * Math.PI) - Math.PI) < 1e-12);
  });

  it('11. footprintsByRobot 向后兼容：按机队真实保险杠尺寸缩进巡边环，并在安全区与双车 OBB 碰撞校验中生效', () => {
    const teams = [9001, 9002];

    // 11a. 大车身进入安全区边缘：默认 0.9×0.8m 可通过，但真实 1.5×1.4m 车身必须拦截 safety_zone_intrusion
    const baseEngine = new PerimeterCheckEngine({
      showId: 'fp-base',
      teams: [9001],
      stageOrMap: stage,
      stageZones,
      footprint: DEFAULT_FOOTPRINT,
      initialNowMs: 1000,
    });
    const bigFootprint = { lengthM: 1.5, widthM: 1.4 };
    const perRobotEngineMap = new PerimeterCheckEngine({
      showId: 'fp-map',
      teams: [9001],
      stageOrMap: stage,
      stageZones,
      footprint: DEFAULT_FOOTPRINT,
      footprintsByRobot: new Map([[9001, bigFootprint]]),
      initialNowMs: 1000,
    });

    // 校验计划内缩：大车身中心环更靠内，覆盖面积严格小于默认车身
    const baseMaxX = Math.max(...baseEngine.getSnapshot().centerlineLoop.map((p) => p.xM));
    const bigMaxX = Math.max(...perRobotEngineMap.getSnapshot().centerlineLoop.map((p) => p.xM));
    assert.ok(
      bigMaxX < baseMaxX - 0.15,
      `大车身巡边中心环应更向内缩进（baseMaxX=${baseMaxX}, bigMaxX=${bigMaxX}）`,
    );

    // 将车放在距右侧安全区边界 (x=5.2) 仅 0.62m 处（x=4.58, heading=0）：
    // 默认车身半长 0.45m → 净距 0.17m（安全）；大车身半长 0.75m → 越入安全区 0.13m（拦截）
    const edgePose = { xM: 4.58, yM: 0, headingRad: 0 };
    baseEngine.start(1000);
    const baseStartWp = baseEngine.getSnapshot().planPaths[0]!.waypoints[0]!;
    // 用允许起步误差的自定义阈值仅验证实时安全区 OBB 检测
    const tightBase = new PerimeterCheckEngine({
      showId: 'fp-edge-base',
      teams: [9001],
      stageOrMap: stage,
      stageZones,
      footprint: DEFAULT_FOOTPRINT,
      thresholds: { maxStartPoseErrorM: 10, maxStartHeadingErrorRad: Math.PI },
    });
    tightBase.start(1000);
    const tightBaseStep = tightBase.step(
      { robots: [{ robot: 9001, connected: true, pose: edgePose, batteryVolts: 12.6 }] },
      1100,
    );
    assert.equal(tightBaseStep.robots[0]!.failureCodes.includes('safety_zone_intrusion'), false);

    const tightBig = new PerimeterCheckEngine({
      showId: 'fp-edge-big',
      teams: [9001],
      stageOrMap: stage,
      stageZones,
      footprint: DEFAULT_FOOTPRINT,
      footprintsByRobot: { 9001: bigFootprint }, // 同时验证 Record 形式入参
      thresholds: { maxStartPoseErrorM: 10, maxStartHeadingErrorRad: Math.PI },
    });
    tightBig.start(1000);
    const tightBigStep = tightBig.step(
      { robots: [{ robot: 9001, connected: true, pose: edgePose, batteryVolts: 12.6 }] },
      1100,
    );
    assert.equal(tightBigStep.state, 'failed');
    assert.ok(tightBigStep.blockingIssues.some((b) => b.code === 'safety_zone_intrusion' && b.robot === 9001));
    assert.ok(baseStartWp !== undefined);

    // 11b. 两车中心距 1.20m（> 默认 1.05m 最小中心距），但各自真实长度 1.30m 沿 X 轴相向碰撞 → OBB 拦截
    const obbPairDefault = new PerimeterCheckEngine({
      showId: 'fp-pair-default',
      teams,
      stageOrMap: stage,
      stageZones,
      footprint: DEFAULT_FOOTPRINT,
      thresholds: { maxStartPoseErrorM: 10, maxStartHeadingErrorRad: Math.PI, maxPathDeviationM: 10 },
    });
    obbPairDefault.start(2000);
    const pairDefaultSnap = obbPairDefault.step(
      {
        robots: [
          { robot: 9001, connected: true, pose: { xM: -0.6, yM: 0, headingRad: 0 }, batteryVolts: 12.6 },
          { robot: 9002, connected: true, pose: { xM: 0.6, yM: 0, headingRad: 0 }, batteryVolts: 12.6 },
        ],
      },
      2100,
    );
    assert.equal(pairDefaultSnap.blockingIssues.some((b) => b.code === 'robot_spacing_violation'), false);

    const obbPairCustom = new PerimeterCheckEngine({
      showId: 'fp-pair-custom',
      teams,
      stageOrMap: stage,
      stageZones,
      footprint: DEFAULT_FOOTPRINT,
      footprintsByRobot: new Map([
        [9001, { lengthM: 1.35, widthM: 0.85 }],
        [9002, { lengthM: 1.35, widthM: 0.85 }],
      ]),
      thresholds: { maxStartPoseErrorM: 10, maxStartHeadingErrorRad: Math.PI, maxPathDeviationM: 10 },
    });
    obbPairCustom.start(2000);
    const pairCustomSnap = obbPairCustom.step(
      {
        robots: [
          { robot: 9001, connected: true, pose: { xM: -0.6, yM: 0, headingRad: 0 }, batteryVolts: 12.6 },
          { robot: 9002, connected: true, pose: { xM: 0.6, yM: 0, headingRad: 0 }, batteryVolts: 12.6 },
        ],
      },
      2100,
    );
    assert.equal(pairCustomSnap.state, 'failed');
    assert.ok(pairCustomSnap.blockingIssues.some((b) => b.code === 'robot_spacing_violation'));

    // 11c. 混合异构外廓（含非法 NaN 条目自动回退）跑完完整仿真巡边应全部通过
    const mixedEngine = new PerimeterCheckEngine({
      showId: 'fp-mixed-pass',
      teams: [9001, 9002, 9003],
      stageOrMap: stage,
      stageZones,
      footprint: DEFAULT_FOOTPRINT,
      footprintsByRobot: new Map([
        [9001, { lengthM: 1.15, widthM: 0.95 }],
        [9002, { lengthM: 0.72, widthM: 0.68 }],
        [9003, { lengthM: Number.NaN, widthM: -1 }], // 非法值安全回退 DEFAULT_FOOTPRINT
      ]),
      initialNowMs: 5000,
    });
    const drv = new PerimeterSimDriver(mixedEngine);
    const { final } = runSimUntilTerminal(drv, { startMs: 5000, dtS: 0.4, stepMs: 400 });
    assert.equal(final.state, 'passed');
    assert.equal(final.readyToStart, true);
  });
});
