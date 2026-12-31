import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  STAGE_ZONE_SCHEMA_VERSION,
  createStageZoneRules,
  type StageZoneConfig,
  type StageZonePolygon,
} from '@roboatc/show-protocol';
import {
  DEFAULT_ENTRY_EXIT_MAX_SPEED_MPS,
  DEFAULT_FIELD_MAP,
  DEFAULT_FOOTPRINT,
  DEFAULT_INTERACTION_MAX_SPEED_MPS,
  DEFAULT_PERIMETER_CLEARANCE_M,
  DEFAULT_PERIMETER_SPEED_MPS,
  DEFAULT_STAGE,
  PERIMETER_MAX_SPEED_MPS,
  SAFETY_MIN_SEPARATION_M,
  createDefaultStageZones,
  createDemoShow,
  defaultPerimeterPaths,
  generatePerimeterPaths,
  minSeparationM,
  pointDistanceToZone,
  robotCircumradiusM,
  upgradeToFourElements,
  validateFourElements,
  validateStageZones,
  verifyPerimeterPath,
  verifyPerimeterPaths,
  type FieldMap,
  type Point2D,
  type RobotShowPath,
  type StageConfig,
} from '../src/index.ts';

function rect(x0: number, y0: number, x1: number, y1: number): Point2D[] {
  return [
    { xM: x0, yM: y0 },
    { xM: x1, yM: y0 },
    { xM: x1, yM: y1 },
    { xM: x0, yM: y1 },
  ];
}

function makeConfig(
  zones: StageZonePolygon[],
  overrides?: {
    perimeterMaxSpeedMps?: number;
    interactionMaxSpeedMps?: number;
    entryExitMaxSpeedMps?: number | null;
    perimeterClearanceM?: number;
  },
): StageZoneConfig {
  const speedPolicy = {
    perimeterMaxSpeedMps: overrides?.perimeterMaxSpeedMps ?? DEFAULT_PERIMETER_SPEED_MPS,
    interactionMaxSpeedMps: overrides?.interactionMaxSpeedMps ?? DEFAULT_INTERACTION_MAX_SPEED_MPS,
    entryExitMaxSpeedMps:
      overrides?.entryExitMaxSpeedMps === undefined
        ? DEFAULT_ENTRY_EXIT_MAX_SPEED_MPS
        : overrides.entryExitMaxSpeedMps,
    confirmedOnRobot: false,
  };
  return {
    schemaVersion: STAGE_ZONE_SCHEMA_VERSION,
    fieldMapId: 'test-perimeter-stage',
    rules: createStageZoneRules(speedPolicy),
    speedPolicy,
    zones,
    perimeterClearanceM: overrides?.perimeterClearanceM ?? DEFAULT_PERIMETER_CLEARANCE_M,
  };
}

const TEAMS = [9001, 9002, 9003, 9004, 9005, 9006];

describe('perimeter —— 沿安全区内边界低速巡边路径生成', () => {
  it('默认 C 形四区舞台：沿安全区内边界（表演/互动侧）生成 6 机低速闭环且全程车身不越入安全区', () => {
    const zones = createDefaultStageZones(DEFAULT_STAGE);
    const res = generatePerimeterPaths(TEAMS, DEFAULT_STAGE, { stageZones: zones });

    assert.equal(res.paths.length, 6);
    assert.equal(res.verification.ok, true);
    assert.ok(
      res.verification.minSafetyClearanceM >= DEFAULT_PERIMETER_CLEARANCE_M - 1e-3,
      `minSafetyClearanceM=${res.verification.minSafetyClearanceM}`,
    );

    // 确认已取代旧版“±5.7 × ±3.7 简单缩进矩形”：任意航点都严格留在安全区内边界内侧（|x| <= 5.2 - r, |y| <= 3.2 - r）
    const r = robotCircumradiusM(DEFAULT_FOOTPRINT);
    const maxAllowedX = 5.2 - r;
    const maxAllowedY = 3.2 - r;
    for (const p of res.paths) {
      assert.ok(p.waypoints.length >= 20);
      // 闭环回到起点
      const first = p.waypoints[0]!;
      const last = p.waypoints[p.waypoints.length - 1]!;
      assert.ok(Math.hypot(last.xM - first.xM, last.yM - first.yM) < 1e-6);

      for (let i = 0; i < p.waypoints.length; i++) {
        const w = p.waypoints[i]!;
        assert.ok(Math.abs(w.xM) <= maxAllowedX + 1e-3, `x=${w.xM} > ${maxAllowedX}`);
        assert.ok(Math.abs(w.yM) <= maxAllowedY + 1e-3, `y=${w.yM} > ${maxAllowedY}`);
        if (i > 0) {
          const prev = p.waypoints[i - 1]!;
          assert.ok(w.tShowUs > prev.tShowUs, '时间戳必须严格单调递增');
          const segSpeed = Math.hypot(w.xM - prev.xM, w.yM - prev.yM) / ((w.tShowUs - prev.tShowUs) / 1e6);
          assert.ok(segSpeed <= PERIMETER_MAX_SPEED_MPS + 1e-3, `segSpeed=${segSpeed}`);
        }
      }
    }

    // 巡边中心环绕过了后台进退场区凸口（y=-2.6 处向上偏移至 y >= -2.6 + inset）
    const minYAcrossNotch = Math.min(
      ...res.centerlineLoop.filter((p) => Math.abs(p.xM) <= 1.8).map((p) => p.yM),
    );
    assert.ok(minYAcrossNotch >= -2.6 + r + DEFAULT_PERIMETER_CLEARANCE_M - 1e-3, `minYAcrossNotch=${minYAcrossNotch}`);

    // 多机错峰起步：全对最小间距安全
    for (let i = 0; i < res.paths.length; i++) {
      for (let j = i + 1; j < res.paths.length; j++) {
        assert.ok(minSeparationM(res.paths[i]!, res.paths[j]!) >= SAFETY_MIN_SEPARATION_M);
      }
    }
  });

  it('封闭环形安全区（带内洞）：沿安全区内洞内侧自动生成巡边路径并过全车身校验', () => {
    const zones = createDefaultStageZones(DEFAULT_STAGE, { closedSafetyRing: true });
    const map: FieldMap = { ...DEFAULT_FIELD_MAP, stageZones: zones };
    const res = generatePerimeterPaths(TEAMS, map);

    assert.equal(res.verification.ok, true);
    assert.ok(res.verification.minSafetyClearanceM >= DEFAULT_PERIMETER_CLEARANCE_M - 1e-3);
    assert.equal(res.paths.length, 6);
  });

  it('多条带拼接安全区 + 局部宽度互动区：正确合并表演/互动并集并沿安全区内边界巡边', () => {
    const stage: StageConfig = { widthM: 12, depthM: 8 };
    // 四条独立安全条带（前、左、右、后左、后右），互动区仅覆盖观众侧中央 [-3, 3]
    const zones: StageZoneConfig = makeConfig(
      [
        { id: 's-front', kind: 'safety', polygon: rect(-6, 3.2, 6, 4), maxSpeedMps: 0 },
        { id: 's-left', kind: 'safety', polygon: rect(-6, -4, -5.2, 3.2), maxSpeedMps: 0 },
        { id: 's-right', kind: 'safety', polygon: rect(5.2, -4, 6, 3.2), maxSpeedMps: 0 },
        { id: 's-back-l', kind: 'safety', polygon: rect(-5.2, -4, -2.0, -3.2), maxSpeedMps: 0 },
        { id: 's-back-r', kind: 'safety', polygon: rect(2.0, -4, 5.2, -3.2), maxSpeedMps: 0 },
        { id: 'entry', kind: 'entry-exit', polygon: rect(-2.0, -4, 2.0, -3.2), maxSpeedMps: 0.5 },
        // 互动区仅中央 6m 宽
        { id: 'inter', kind: 'interaction', polygon: rect(-3.0, 1.8, 3.0, 3.2), maxSpeedMps: 0.7 },
        // 表演区包住互动区两侧直到安全区前沿 y=3.2
        {
          id: 'perf',
          kind: 'performance',
          polygon: [
            { xM: -5.2, yM: -3.2 },
            { xM: 5.2, yM: -3.2 },
            { xM: 5.2, yM: 3.2 },
            { xM: 3.0, yM: 3.2 },
            { xM: 3.0, yM: 1.8 },
            { xM: -3.0, yM: 1.8 },
            { xM: -3.0, yM: 3.2 },
            { xM: -5.2, yM: 3.2 },
          ],
        },
      ],
      { perimeterMaxSpeedMps: 0.45 },
    );
    assert.deepEqual(validateStageZones(zones, { stage }), []);
    const res = generatePerimeterPaths([9001, 9002], stage, { stageZones: zones });
    assert.equal(res.verification.ok, true);
    // 合并后的内边界应还原为完整 10.4×6.4m 矩形
    assert.equal(res.innerBoundary.length, 4);
    assert.ok(res.verification.minSafetyClearanceM >= DEFAULT_PERIMETER_CLEARANCE_M - 1e-3);
  });

  it('非矩形切角八边形舞台：巡边路径紧贴 45° 斜切安全区内边界，绝不切入斜角安全区', () => {
    const stage: StageConfig = { widthM: 12, depthM: 8 };
    // 舞台外框 12×8，安全区内边界为观众侧左右 45° 切角的六边形
    const innerHex: Point2D[] = [
      { xM: -5.0, yM: -3.0 },
      { xM: 5.0, yM: -3.0 },
      { xM: 5.0, yM: 1.2 },
      { xM: 3.0, yM: 3.2 },
      { xM: -3.0, yM: 3.2 },
      { xM: -5.0, yM: 1.2 },
    ];
    const zones: StageZoneConfig = makeConfig([
      {
        id: 'safety-oct',
        kind: 'safety',
        polygon: rect(-6, -4, 6, 4),
        holes: [innerHex],
        maxSpeedMps: 0,
      },
      {
        id: 'inter-chamfer',
        kind: 'interaction',
        polygon: [
          { xM: -5.0, yM: 1.2 },
          { xM: 5.0, yM: 1.2 },
          { xM: 3.0, yM: 3.2 },
          { xM: -3.0, yM: 3.2 },
        ],
        maxSpeedMps: 0.7,
      },
      {
        id: 'perf-main',
        kind: 'performance',
        polygon: [
          { xM: -5.0, yM: -3.0 },
          { xM: -1.5, yM: -3.0 },
          { xM: -1.5, yM: -2.0 },
          { xM: 1.5, yM: -2.0 },
          { xM: 1.5, yM: -3.0 },
          { xM: 5.0, yM: -3.0 },
          { xM: 5.0, yM: 1.2 },
          { xM: -5.0, yM: 1.2 },
        ],
      },
      { id: 'entry-back', kind: 'entry-exit', polygon: rect(-1.5, -3.0, 1.5, -2.0), maxSpeedMps: 0.5 },
    ]);
    assert.deepEqual(validateStageZones(zones, { stage }), []);
    const res = generatePerimeterPaths([9001, 9002], stage, { stageZones: zones });
    assert.equal(res.verification.ok, true);
    assert.ok(res.verification.minSafetyClearanceM >= DEFAULT_PERIMETER_CLEARANCE_M - 1e-3);

    // 验证斜角区域被真实沿斜边折角而非矩形直切（右上角 (4.2, 2.4) 在斜切安全区内，路径不得到达）
    const safety = zones.zones[0]!;
    for (const pt of res.centerlineLoop) {
      const d = pointDistanceToZone(pt, safety);
      assert.ok(d >= robotCircumradiusM(DEFAULT_FOOTPRINT) + DEFAULT_PERIMETER_CLEARANCE_M - 1e-3, `d=${d}`);
    }
    // 应存在明显沿着斜切边方向的斜线段（既非水平也非垂直）
    const hasDiagonal = res.centerlineLoop.some((p, i) => {
      const q = res.centerlineLoop[(i + 1) % res.centerlineLoop.length]!;
      const dx = Math.abs(q.xM - p.xM);
      const dy = Math.abs(q.yM - p.yM);
      return dx > 0.3 && dy > 0.3 && Math.abs(dx - dy) < 0.1;
    });
    assert.equal(hasDiagonal, true, '切角舞台巡边闭环必须包含 45° 贴边斜段');
  });

  it('凹 L 形非矩形舞台：凹角采用无欠切外切圆弧绕行，全程车身不越入凹角安全区', () => {
    const stage: StageConfig = { widthM: 14, depthM: 10 };
    // L 形可通行区域：右上象限 [1, 7] × [0.5, 5] 为大型舞台安全/设备禁入角
    const lInner: Point2D[] = [
      { xM: -6, yM: -4 },
      { xM: 6, yM: -4 },
      { xM: 6, yM: 0.5 },
      { xM: 1, yM: 0.5 },
      { xM: 1, yM: 4 },
      { xM: -6, yM: 4 },
    ];
    const zones: StageZoneConfig = makeConfig([
      {
        id: 'safety-l',
        kind: 'safety',
        polygon: rect(-7, -5, 7, 5),
        holes: [lInner],
        maxSpeedMps: 0,
      },
      { id: 'inter-l', kind: 'interaction', polygon: rect(-6, 2.2, 1, 4), maxSpeedMps: 0.7 },
      {
        id: 'perf-l',
        kind: 'performance',
        polygon: [
          { xM: -6, yM: -4 },
          { xM: -1.5, yM: -4 },
          { xM: -1.5, yM: -2.8 },
          { xM: 1.5, yM: -2.8 },
          { xM: 1.5, yM: -4 },
          { xM: 6, yM: -4 },
          { xM: 6, yM: 0.5 },
          { xM: 1, yM: 0.5 },
          { xM: 1, yM: 2.2 },
          { xM: -6, yM: 2.2 },
        ],
      },
      { id: 'entry-l', kind: 'entry-exit', polygon: rect(-1.5, -4, 1.5, -2.8), maxSpeedMps: 0.5 },
    ]);
    assert.deepEqual(validateStageZones(zones, { stage }), []);
    const res = generatePerimeterPaths([9001, 9002], stage, { stageZones: zones });
    assert.equal(res.verification.ok, true);
    assert.ok(res.verification.minSafetyClearanceM >= DEFAULT_PERIMETER_CLEARANCE_M - 1e-3);
    // 路径中心确实同时深入了 L 形的右下臂（x > 4）与左上臂（y > 2.5）
    assert.ok(res.centerlineLoop.some((p) => p.xM > 4.5 && p.yM < 0));
    assert.ok(res.centerlineLoop.some((p) => p.xM < 0 && p.yM > 2.8));
  });

  it('互动区限速低于巡边速度时自动按更严限速生成时间戳，且支持后台进退场区安全接驳与大底盘自适应', () => {
    const slowInterZones = createDefaultStageZones(DEFAULT_STAGE, {
      interactionMaxSpeedMps: 0.3,
      perimeterMaxSpeedMps: 0.5,
    });
    const res = generatePerimeterPaths([9001], DEFAULT_STAGE, {
      stageZones: slowInterZones,
      footprint: { lengthM: 1.1, widthM: 1.0 },
      clearanceMarginM: 0.2,
    });
    assert.equal(res.verification.ok, true);
    assert.ok(res.verification.minSafetyClearanceM >= 0.2 - 1e-3);

    // 显式从后台进退场区出发并归位
    const standardZones = createDefaultStageZones(DEFAULT_STAGE);
    const starts = new Map<number, Point2D>([
      [9001, { xM: -0.9, yM: -3.3 }],
      [9002, { xM: 0.9, yM: -3.3 }],
    ]);
    const transitRes = generatePerimeterPaths([9001, 9002], DEFAULT_STAGE, {
      stageZones: standardZones,
      startPositions: starts,
    });
    assert.equal(transitRes.verification.ok, true);
    assert.ok(transitRes.verification.minSafetyClearanceM > 0);
    // 验证起点与终点均为后台进退场区指定位置
    for (const p of transitRes.paths) {
      const target = starts.get(p.robot)!;
      assert.ok(Math.hypot(p.waypoints[0]!.xM - target.xM, p.waypoints[0]!.yM - target.yM) < 1e-6);
      const last = p.waypoints[p.waypoints.length - 1]!;
      assert.ok(Math.hypot(last.xM - target.xM, last.yM - target.yM) < 1e-6);
    }

    // 兼容旧两参数调用 defaultPerimeterPaths(teams, stageConfig)
    const legacyCall = defaultPerimeterPaths([9001, 9002], DEFAULT_STAGE);
    assert.equal(legacyCall.length, 2);
    const verifyLegacy = verifyPerimeterPaths(legacyCall, standardZones, { stage: DEFAULT_STAGE });
    assert.equal(verifyLegacy.ok, true);
  });
});

describe('perimeter —— 越界与非法巡边反例（必须失败关闭）', () => {
  it('可通行区过窄放不下车身+安全余量时拒绝生成而非输出越界路径', () => {
    const narrowStage: StageConfig = { widthM: 3.0, depthM: 3.0 };
    const narrowZones = createDefaultStageZones(narrowStage, { safetyRingWidthM: 0.9, interactionDepthM: 0.5, entryExitWidthM: 0.8, entryExitDepthM: 0.5 });
    // 内侧仅 1.2×1.2m，而 0.9×0.8m 车身直径已 1.204m + 余量 0.15m → 必无法安全巡边
    assert.throws(
      () => generatePerimeterPaths([9001], narrowStage, { stageZones: narrowZones }),
      /可通行区域过窄/,
    );
  });

  it('缺少安全区或出发点落在安全区内时拒绝生成', () => {
    const base = createDefaultStageZones(DEFAULT_STAGE);
    const noSafety: StageZoneConfig = {
      ...base,
      zones: base.zones.filter((z) => z.kind !== 'safety'),
    };
    assert.throws(() => generatePerimeterPaths([9001], DEFAULT_STAGE, { stageZones: noSafety }), /缺少安全区/);

    const badStart = new Map<number, Point2D>([[9001, { xM: 5.6, yM: 0 }]]);
    assert.throws(
      () => generatePerimeterPaths([9001], DEFAULT_STAGE, { stageZones: base, startPositions: badStart }),
      /无法在不越入安全区的前提下接驳/,
    );
  });

  it('verifyPerimeterPath 拦截篡改越界路径、拐角甩尾入安全区、超速巡边与未闭环路径', () => {
    const zones = createDefaultStageZones(DEFAULT_STAGE);

    // 1. 路径一点探入安全区 2cm（右侧安全边界 x=5.2，车身中心 x=4.77，0° 下右沿 x=5.22）
    const intrudePath: RobotShowPath = {
      robot: 9001,
      waypoints: [
        { xM: 0, yM: 0, headingRad: 0, tShowUs: 0 },
        { xM: 4.77, yM: 0, headingRad: 0, tShowUs: 12_000_000 },
        { xM: 0, yM: 0, headingRad: Math.PI, tShowUs: 24_000_000 },
      ],
    };
    const intrudeRep = verifyPerimeterPath(intrudePath, zones, { stage: DEFAULT_STAGE });
    assert.equal(intrudeRep.ok, false);
    assert.ok(intrudeRep.pathEvaluation.violations.some((v) => v.kind === 'SAFETY_ZONE_INTRUSION'));

    // 2. 直线段中心距安全边界 0.55m（0°/90°均不越界），但 90° 拐角旋转扫过 45° 时保险杠甩入安全区 5.1cm！
    const cornerBreach: RobotShowPath = {
      robot: 9002,
      waypoints: [
        { xM: 3.0, yM: 0, headingRad: 0, tShowUs: 0 },
        { xM: 4.65, yM: 0, headingRad: 0, tShowUs: 4_000_000 },
        { xM: 4.65, yM: 1.5, headingRad: Math.PI / 2, tShowUs: 8_000_000 },
        { xM: 3.0, yM: 1.5, headingRad: Math.PI, tShowUs: 12_000_000 },
        { xM: 3.0, yM: 0, headingRad: -Math.PI / 2, tShowUs: 16_000_000 },
      ],
    };
    const cornerRep = verifyPerimeterPath(cornerBreach, zones, { stage: DEFAULT_STAGE });
    assert.equal(cornerRep.ok, false);
    assert.ok(cornerRep.pathEvaluation.violations.some((v) => v.kind === 'SAFETY_ZONE_INTRUSION'));

    // 3. 在允许全速的表演区内以 0.8 m/s 巡边（> 0.5 m/s）→ 必须按 §10.24 拦截超速
    const speedBreach: RobotShowPath = {
      robot: 9003,
      waypoints: [
        { xM: -2, yM: 0, headingRad: 0, tShowUs: 0 },
        { xM: 2, yM: 0, headingRad: 0, tShowUs: 5_000_000 }, // 0.8 m/s > 0.5 m/s
        { xM: -2, yM: 0, headingRad: Math.PI, tShowUs: 10_000_000 },
      ],
    };
    const speedRep = verifyPerimeterPath(speedBreach, zones, { stage: DEFAULT_STAGE });
    assert.equal(speedRep.ok, false);
    assert.ok(speedRep.pathEvaluation.violations.some((v) => v.kind === 'SPEED_LIMIT_EXCEEDED'));

    // 4. 未回到出发点（未闭环）
    const openPath: RobotShowPath = {
      robot: 9004,
      waypoints: [
        { xM: -2, yM: 0, headingRad: 0, tShowUs: 0 },
        { xM: 2, yM: 0, headingRad: 0, tShowUs: 10_000_000 },
      ],
    };
    const openRep = verifyPerimeterPath(openPath, zones, { stage: DEFAULT_STAGE });
    assert.equal(openRep.ok, false);
    assert.equal(openRep.closedLoop, false);

    // 5. validateFourElements 联动拦截篡改的巡边路径
    const demo = createDemoShow([9001]);
    const badFour = upgradeToFourElements(demo, [9001], DEFAULT_STAGE, {
      stageZones: zones,
      perimeterPaths: [intrudePath],
    });
    const issues = validateFourElements(badFour, [9001], { stage: DEFAULT_STAGE });
    assert.ok(issues.some((m) => m.includes('巡边安全校验失败')));

    // 6. 叠加安全阶梯 P1 (5%) 校验时，0.45 m/s 巡边路径超出 P1 限幅（0.025 m/s）被拦截
    const validRes = generatePerimeterPaths([9001], DEFAULT_STAGE, { stageZones: zones });
    const p1Verify = verifyPerimeterPath(validRes.paths[0]!, zones, {
      stage: DEFAULT_STAGE,
      ladderLevel: 'P1',
    });
    assert.equal(p1Verify.ok, false);
    assert.ok(p1Verify.pathEvaluation.violations.some((v) => v.kind === 'SPEED_LIMIT_EXCEEDED'));
  });

  it('双进退场口（上台口+下台口）与靠边安全岛：巡边自动沿安全岛内侧绕行，不挤入窄缝', () => {
    const stage: StageConfig = { widthM: 14, depthM: 10 };
    // 左上台口、右下台口两处后台进退场区 + 右墙附近 0.6m 宽安全设备岛（距右墙仅 0.7m < 2*inset，无法穿缝）
    const island = rect(4.3, -1.0, 5.1, 1.0);
    const zones: StageZoneConfig = makeConfig([
      { id: 's-ring', kind: 'safety', polygon: rect(-7, -5, 7, 5), holes: [rect(-5.8, -3.8, 5.8, 3.8)], maxSpeedMps: 0 },
      { id: 's-island', kind: 'safety', polygon: island, maxSpeedMps: 0 },
      { id: 'inter', kind: 'interaction', polygon: rect(-5.8, 2.0, 5.8, 3.8), maxSpeedMps: 0.75 },
      {
        id: 'perf',
        kind: 'performance',
        polygon: [
          { xM: -5.8, yM: -3.8 },
          { xM: -4.2, yM: -3.8 },
          { xM: -4.2, yM: -2.5 },
          { xM: -1.8, yM: -2.5 },
          { xM: -1.8, yM: -3.8 },
          { xM: 1.8, yM: -3.8 },
          { xM: 1.8, yM: -2.5 },
          { xM: 4.2, yM: -2.5 },
          { xM: 4.2, yM: -3.8 },
          { xM: 5.8, yM: -3.8 },
          { xM: 5.8, yM: 2.0 },
          { xM: -5.8, yM: 2.0 },
        ],
        holes: [island],
      },
      { id: 'entry-left', kind: 'entry-exit', polygon: rect(-4.2, -3.8, -1.8, -2.5), maxSpeedMps: 0.5 },
      { id: 'exit-right', kind: 'entry-exit', polygon: rect(1.8, -3.8, 4.2, -2.5), maxSpeedMps: 0.5 },
    ]);
    assert.deepEqual(validateStageZones(zones, { stage }), []);
    const res = generatePerimeterPaths([9001, 9002], stage, { stageZones: zones });
    assert.equal(res.verification.ok, true);
    assert.ok(res.verification.minSafetyClearanceM >= DEFAULT_PERIMETER_CLEARANCE_M - 1e-3);
    // 在 y∈[-0.8, 0.8] 处采样航点应全部绕到安全岛左侧（x <= 4.3 - inset），绝不钻入右墙窄缝（x ∈ [5.1, 5.8]）
    const nearIslandPts = res.paths[0]!.waypoints.filter((p) => Math.abs(p.yM) <= 0.8 && p.xM > 0);
    assert.ok(nearIslandPts.length > 0);
    for (const p of nearIslandPts) {
      assert.ok(p.xM <= 4.3 - robotCircumradiusM(DEFAULT_FOOTPRINT) + 1e-3, `绕行点不应钻入窄缝: x=${p.xM}`);
    }
  });

  it('安全阶梯 P1 / P2 / P3 生成巡边闭环：按 LADDER_SCALE 缩放航点速度且全部通过车身与限速校验（Fixes #43）', () => {
    const zones = createDefaultStageZones(DEFAULT_STAGE, {
      perimeterMaxSpeedMps: 0.5,
      interactionMaxSpeedMps: 0.4,
    });
    const cases = [
      { level: 'P1' as const, scale: 0.05 },
      { level: 'P2' as const, scale: 0.25 },
      { level: 'P3' as const, scale: 1.0 },
    ];
    for (const { level, scale } of cases) {
      const res = generatePerimeterPaths([9001, 9002], DEFAULT_STAGE, {
        stageZones: zones,
        ladderLevel: level,
      });
      assert.equal(res.verification.ok, true, `${level} 巡边应通过校验：${res.verification.errors.join('; ')}`);
      assert.equal(res.maxSpeedMps, Number((0.5 * scale).toFixed(6)));
      for (const r of res.verification.robots) {
        assert.equal(r.ok, true);
        assert.equal(r.closedLoop, true);
        assert.ok(
          r.maxObservedSpeedMps <= 0.5 * scale + 1e-3,
          `${level} 观测峰值速度 ${r.maxObservedSpeedMps} 超出 ${0.5 * scale}m/s`,
        );
      }
      // 互动区段应同时遵守 interactionMaxSpeedMps * scale 更严上限
      const p1Reverify = verifyPerimeterPath(res.paths[0]!, zones, {
        stage: DEFAULT_STAGE,
        ladderLevel: level,
      });
      assert.equal(p1Reverify.ok, true);
    }

    // 非法 ladderLevel 必须 fail-closed 抛错
    assert.throws(
      () =>
        generatePerimeterPaths([9001], DEFAULT_STAGE, {
          stageZones: zones,
          ladderLevel: 'P99' as unknown as 'P1',
        }),
      /阶梯档位非法/,
    );
  });
});
