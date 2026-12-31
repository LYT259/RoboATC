import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  LADDER_SCALE,
  STAGE_OPERATION_MODES as PROTOCOL_STAGE_OPERATION_MODES,
  STAGE_ZONE_KINDS as PROTOCOL_STAGE_ZONE_KINDS,
  STAGE_ZONE_SCHEMA_VERSION,
  createStageZoneRules,
  validateStageZoneConfig,
  type PoseSample,
  type StageOperationMode,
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
  STAGE_OPERATION_MODES,
  STAGE_ZONE_KINDS,
  classifyPointInZones,
  convexPolygonZoneIntersectionArea,
  createDefaultStageZones,
  createDemoShow,
  emptyAudioTrack,
  emptyVideoTrack,
  evaluatePathInZones,
  evaluateRobotPoseInZones,
  evaluateShowInZones,
  obbPolygonCorners,
  parseAprilTagLayout,
  parseCompatibleShowFile,
  polygonSignedArea,
  triangulateStageZone,
  upgradeToFourElements,
  validateFieldMap,
  validateFourElements,
  validateSimplePolygon,
  validateStageZone,
  validateStageZones,
  zoneSpeedLimitMps,
  zonesInteriorOverlap,
  type FieldMap,
  type Point2D,
  type RobotShowPath,
  type Show,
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
    fieldMapId?: string;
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
    fieldMapId: overrides?.fieldMapId ?? 'test-stage',
    rules: createStageZoneRules(speedPolicy),
    speedPolicy,
    zones,
    perimeterClearanceM: overrides?.perimeterClearanceM ?? DEFAULT_PERIMETER_CLEARANCE_M,
  };
}

function zoneArea(z: StageZonePolygon): number {
  let a = Math.abs(polygonSignedArea(z.polygon));
  if (z.holes) {
    for (const h of z.holes) a -= Math.abs(polygonSignedArea(h));
  }
  return a;
}

describe('stageZones —— 默认四区构造与精确几何剖分', () => {
  it('默认 C 形安全区布局完整铺满 12×8m 舞台，无重叠无空隙且直接通过 show-protocol 权威校验', () => {
    // 直接复用 @roboatc/show-protocol 权威导出，消除同名异构冲突
    assert.strictEqual(STAGE_ZONE_KINDS, PROTOCOL_STAGE_ZONE_KINDS);
    assert.strictEqual(STAGE_OPERATION_MODES, PROTOCOL_STAGE_OPERATION_MODES);
    assert.deepEqual([...STAGE_OPERATION_MODES], ['show', 'perimeter_check', 'entry_exit']);

    const cfg = createDefaultStageZones(DEFAULT_STAGE);
    assert.deepEqual(validateStageZoneConfig(cfg), []);
    const issues = validateStageZones(cfg, { stage: DEFAULT_STAGE });
    assert.deepEqual(issues, []);
    assert.equal(cfg.zones.length, 4);
    assert.equal(cfg.speedPolicy.confirmedOnRobot, false);

    const totalArea = cfg.zones.reduce((s, z) => s + zoneArea(z), 0);
    assert.ok(Math.abs(totalArea - DEFAULT_STAGE.widthM * DEFAULT_STAGE.depthM) < 1e-6);

    // 三角剖分面积与解析面积一致
    for (const z of cfg.zones) {
      const triArea = triangulateStageZone(z).reduce((s, t) => s + Math.abs(polygonSignedArea(t)), 0);
      assert.ok(Math.abs(triArea - zoneArea(z)) < 1e-6, `zone ${z.id}: tri=${triArea} vs exact=${zoneArea(z)}`);
    }
  });

  it('封闭环形安全区（带内洞）布局校验通过且内洞三角剖分面积精确', () => {
    const cfg = createDefaultStageZones(DEFAULT_STAGE, { closedSafetyRing: true });
    const issues = validateStageZones(cfg, { stage: DEFAULT_STAGE });
    assert.deepEqual(issues, []);

    const safety = cfg.zones.find((z) => z.kind === 'safety')!;
    assert.equal(safety.holes?.length, 1);

    const triArea = triangulateStageZone(safety).reduce((s, t) => s + Math.abs(polygonSignedArea(t)), 0);
    assert.ok(Math.abs(triArea - zoneArea(safety)) < 1e-6);

    const totalArea = cfg.zones.reduce((s, z) => s + zoneArea(z), 0);
    assert.ok(Math.abs(totalArea - DEFAULT_STAGE.widthM * DEFAULT_STAGE.depthM) < 1e-6);
  });

  it('支持非标准尺寸舞台（FRC 16.541×8.069m 与紧凑 8×6m）', () => {
    for (const stage of [
      { widthM: 16.541, depthM: 8.069 },
      { widthM: 8, depthM: 6 },
    ]) {
      const cfg = createDefaultStageZones(stage);
      assert.deepEqual(validateStageZones(cfg, { stage }), []);
    }
  });

  it('多内洞多边形三角剖分面积与交集面积精确', () => {
    const multiHole: StageZonePolygon = {
      id: 'safety-two-holes',
      kind: 'safety',
      polygon: rect(-6, -4, 6, 4),
      holes: [rect(-5, -3, -1, 3), rect(1, -3, 5, 3)],
      maxSpeedMps: 0,
    };
    assert.deepEqual(validateStageZone(multiHole, { stage: DEFAULT_STAGE }), []);
    const triArea = triangulateStageZone(multiHole).reduce((s, t) => s + Math.abs(polygonSignedArea(t)), 0);
    const expected = 12 * 8 - 4 * 6 - 4 * 6;
    assert.ok(Math.abs(triArea - expected) < 1e-6, `tri=${triArea}, expected=${expected}`);

    // 位于左侧洞内的 OBB 与安全区交集面积为 0
    const insideHoleObb = obbPolygonCorners({ xM: -3, yM: 0, headingRad: 0.4 }, DEFAULT_FOOTPRINT);
    assert.ok(convexPolygonZoneIntersectionArea(insideHoleObb, multiHole) < 1e-9);
  });
});

describe('stageZones —— 多边形与四区合法性校验反例', () => {
  it('拒绝少于 3 顶点、NaN/Infinity、退化边、重复顶点、自交蝴蝶结、180° 折返、共线零面积', () => {
    assert.equal(validateSimplePolygon([{ xM: 0, yM: 0 }, { xM: 1, yM: 0 }])[0]?.code, 'POLYGON_TOO_FEW_VERTICES');
    assert.equal(
      validateSimplePolygon([{ xM: 0, yM: 0 }, { xM: Number.NaN, yM: 0 }, { xM: 0, yM: 1 }])[0]?.code,
      'NON_FINITE_COORDINATE',
    );
    assert.equal(
      validateSimplePolygon([{ xM: 0, yM: 0 }, { xM: Number.POSITIVE_INFINITY, yM: 0 }, { xM: 0, yM: 1 }])[0]?.code,
      'NON_FINITE_COORDINATE',
    );
    assert.equal(
      validateSimplePolygon([{ xM: 0, yM: 0 }, { xM: 0, yM: 0 }, { xM: 1, yM: 0 }, { xM: 0, yM: 1 }])[0]?.code,
      'DEGENERATE_EDGE',
    );
    // 8 字形共顶点（pinch）
    assert.equal(
      validateSimplePolygon([
        { xM: -1, yM: -1 },
        { xM: 0, yM: 0 },
        { xM: -1, yM: 1 },
        { xM: 1, yM: 1 },
        { xM: 0, yM: 0 },
        { xM: 1, yM: -1 },
      ])[0]?.code,
      'DUPLICATE_VERTEX',
    );
    // 蝴蝶结自交
    assert.equal(
      validateSimplePolygon([
        { xM: -1, yM: -1 },
        { xM: 1, yM: 1 },
        { xM: -1, yM: 1 },
        { xM: 1, yM: -1 },
      ])[0]?.code,
      'SELF_INTERSECTING_POLYGON',
    );
    // 180° 折返重叠
    assert.equal(
      validateSimplePolygon([
        { xM: 0, yM: 0 },
        { xM: 2, yM: 0 },
        { xM: 1, yM: 0 },
        { xM: 0, yM: 2 },
      ])[0]?.code,
      'SELF_INTERSECTING_POLYGON',
    );
    // 共线零面积
    assert.equal(
      validateSimplePolygon([
        { xM: 0, yM: 0 },
        { xM: 1, yM: 0 },
        { xM: 3, yM: 0 },
      ])[0]?.code,
      'ZERO_AREA_POLYGON',
    );
  });

  it('拒绝非法内洞（越出外环、触碰外环边、内洞相交、内洞嵌套）', () => {
    const outer = rect(-5, -3, 5, 3);
    assert.ok(
      validateStageZone({
        id: 's1',
        kind: 'safety',
        polygon: outer,
        holes: [rect(-6, -1, 1, 1)],
      }).some((i) => i.code === 'HOLE_OUTSIDE_POLYGON'),
    );
    assert.ok(
      validateStageZone({
        id: 's2',
        kind: 'safety',
        polygon: outer,
        holes: [rect(-5, -1, 1, 1)],
      }).some((i) => i.code === 'HOLE_OUTSIDE_POLYGON' || i.code === 'HOLE_INTERSECTS_OUTER'),
    );
    assert.ok(
      validateStageZone({
        id: 's3',
        kind: 'safety',
        polygon: outer,
        holes: [rect(-4, -2, 1, 2), rect(0, -2, 4, 2)],
      }).some((i) => i.code === 'HOLES_OVERLAP'),
    );
    assert.ok(
      validateStageZone({
        id: 's4',
        kind: 'safety',
        polygon: outer,
        holes: [rect(-4, -2, 4, 2), rect(-2, -1, 2, 1)],
      }).some((i) => i.code === 'HOLE_NESTED_IN_HOLE'),
    );
  });

  it('拒绝越出舞台边界、非法限速、安全区配正速度、安全区 ruleOverride 放宽、重复 ID 与缺区', () => {
    const base = createDefaultStageZones(DEFAULT_STAGE);
    // 超出舞台边界
    const outside: StageZoneConfig = {
      ...base,
      zones: base.zones.map((z) =>
        z.kind === 'safety' ? { ...z, polygon: rect(-7, -4, 7, 4) } : z,
      ),
    };
    assert.ok(validateStageZones(outside, { stage: DEFAULT_STAGE }).some((i) => i.code === 'ZONE_OUTSIDE_STAGE'));

    // 安全区禁止设正速度
    const badSafetySpeed: StageZoneConfig = {
      ...base,
      zones: base.zones.map((z) => (z.kind === 'safety' ? { ...z, maxSpeedMps: 0.5 } : z)),
    };
    assert.ok(validateStageZones(badSafetySpeed).some((i) => i.code === 'SAFETY_ZONE_NONZERO_SPEED'));

    // 安全区禁止通过 ruleOverride 放宽禁入
    const badSafetyOverride: StageZoneConfig = {
      ...base,
      zones: base.zones.map((z) => (z.kind === 'safety' ? { ...z, ruleOverride: { entry: 'allow' } } : z)),
    };
    assert.ok(validateStageZones(badSafetyOverride).some((i) => i.code === 'SAFETY_RULE_OVERRIDE_FORBIDDEN'));

    // 互动区限速为 0 或负数拒绝
    const badInterSpeed: StageZoneConfig = {
      ...base,
      zones: base.zones.map((z) => (z.kind === 'interaction' ? { ...z, maxSpeedMps: 0 } : z)),
    };
    assert.ok(validateStageZones(badInterSpeed).some((i) => i.code === 'INVALID_INTERACTION_SPEED_LIMIT'));

    // 缺任一区拒绝
    for (const missingKind of ['safety', 'performance', 'interaction', 'entry-exit'] as const) {
      const partial: StageZoneConfig = {
        ...base,
        zones: base.zones.filter((z) => z.kind !== missingKind),
      };
      const issues = validateStageZones(partial, { stage: DEFAULT_STAGE });
      assert.ok(issues.some((i) => i.code.startsWith('MISSING_')), `expected MISSING for ${missingKind}`);
    }

    // 重复 ID 拒绝
    const dupId: StageZoneConfig = {
      ...base,
      zones: [
        ...base.zones.slice(0, 2),
        { ...base.zones[2]!, id: base.zones[1]!.id },
        base.zones[3]!,
      ],
    };
    assert.ok(validateStageZones(dupId).some((i) => i.code === 'DUPLICATE_ZONE_ID'));
  });

  it('严格拦截安全区与进退场区重叠（§10.26）以及同形/内接重叠，同时允许共边相邻', () => {
    const base = createDefaultStageZones(DEFAULT_STAGE);
    const perf = base.zones.find((z) => z.kind === 'performance')!;
    const inter = base.zones.find((z) => z.kind === 'interaction')!;
    assert.equal(zonesInteriorOverlap(perf, inter), false);

    // 安全区与进退场区重叠
    const overlapSafetyEntry: StageZoneConfig = {
      ...base,
      zones: base.zones.map((z) =>
        z.kind === 'entry-exit' ? { ...z, polygon: rect(-3.0, -4.0, 2.2, -2.6) } : z,
      ),
    };
    assert.ok(
      validateStageZones(overlapSafetyEntry, { stage: DEFAULT_STAGE }).some(
        (i) => i.code === 'SAFETY_ENTRY_EXIT_OVERLAP',
      ),
    );

    // 完全重合的两个正方形必须被重心见证捕获
    const sqA: StageZonePolygon = { id: 'a', kind: 'performance', polygon: rect(-1, -1, 1, 1) };
    const sqB: StageZonePolygon = { id: 'b', kind: 'interaction', polygon: rect(-1, -1, 1, 1), maxSpeedMps: 0.8 };
    assert.equal(zonesInteriorOverlap(sqA, sqB), true);

    // 顶点全落在对方边上的内接菱形必须被切分中点见证捕获
    const diamond: StageZonePolygon = {
      id: 'd',
      kind: 'interaction',
      polygon: [
        { xM: 0, yM: -1 },
        { xM: 1, yM: 0 },
        { xM: 0, yM: 1 },
        { xM: -1, yM: 0 },
      ],
      maxSpeedMps: 0.8,
    };
    assert.equal(zonesInteriorOverlap(sqA, diamond), true);
  });
});

describe('stageZones —— 位姿越界、旋转擦边、跨区与安全阶梯限速判定', () => {
  const cfg = createDefaultStageZones(DEFAULT_STAGE, {
    interactionMaxSpeedMps: 0.75,
    entryExitMaxSpeedMps: 0.55,
    perimeterMaxSpeedMps: 0.45,
  });

  it('表演区正常表演允许全速，巡边模式强制降为巡边低速（§10.24）', () => {
    const pose: PoseSample = { tShowUs: 1_000_000, xM: 0, yM: 0, headingRad: 0 };
    const showEval = evaluateRobotPoseInZones(pose, cfg, {
      stage: DEFAULT_STAGE,
      mode: 'show',
      robotMaxSpeedMps: 3.5,
    });
    assert.equal(showEval.allowed, true);
    assert.equal(showEval.zoneMaxSpeedMps, null);
    assert.equal(showEval.effectiveMaxSpeedMps, 3.5);
    assert.deepEqual(showEval.occupiedKinds, ['performance']);

    const perimMode: StageOperationMode = 'perimeter_check';
    const perimEval = evaluateRobotPoseInZones(pose, cfg, {
      stage: DEFAULT_STAGE,
      mode: perimMode,
      robotMaxSpeedMps: 3.5,
    });
    assert.equal(perimEval.allowed, true);
    assert.equal(perimEval.zoneMaxSpeedMps, 0.45);
    assert.equal(perimEval.effectiveMaxSpeedMps, 0.45);
    assert.equal(perimEval.speedLimited, true);
  });

  it('互动区限速与表演/互动跨界取最严限速', () => {
    // 互动区中心（y = 2.4 ∈ [1.6, 3.2]）
    const inInter = evaluateRobotPoseInZones({ xM: 0, yM: 2.4, headingRad: 0 }, cfg, {
      stage: DEFAULT_STAGE,
      mode: 'show',
      robotMaxSpeedMps: 3.0,
    });
    assert.equal(inInter.allowed, true);
    assert.equal(inInter.zoneMaxSpeedMps, 0.75);
    assert.equal(inInter.effectiveMaxSpeedMps, 0.75);

    // 中心尚在表演区（y = 1.45 < 1.6），但车身宽 0.8m 沿 y 伸至 1.85m 探入互动区 0.25m
    const straddle = evaluateRobotPoseInZones({ xM: 0, yM: 1.45, headingRad: 0 }, cfg, {
      stage: DEFAULT_STAGE,
      mode: 'show',
      robotMaxSpeedMps: 3.0,
    });
    assert.equal(straddle.allowed, true);
    assert.ok(straddle.occupiedKinds.includes('performance'));
    assert.ok(straddle.occupiedKinds.includes('interaction'));
    assert.equal(straddle.zoneMaxSpeedMps, 0.75);
    assert.equal(straddle.effectiveMaxSpeedMps, 0.75);
  });

  it('后台进退场区仅 entry_exit 模式允许，show 与 perimeter_check 模式拒绝', () => {
    const pose = { xM: 0, yM: -3.3, headingRad: 0 };
    const transitEval = evaluateRobotPoseInZones(pose, cfg, { stage: DEFAULT_STAGE, mode: 'entry_exit' });
    assert.equal(transitEval.allowed, true);
    assert.equal(transitEval.zoneMaxSpeedMps, 0.55);

    const showEval = evaluateRobotPoseInZones(pose, cfg, { stage: DEFAULT_STAGE, mode: 'show' });
    assert.equal(showEval.allowed, false);
    assert.equal(showEval.effectiveMaxSpeedMps, 0);
    assert.ok(showEval.violations.some((v) => v.kind === 'ENTRY_EXIT_IN_SHOW'));

    const perimEval = evaluateRobotPoseInZones(pose, cfg, { stage: DEFAULT_STAGE, mode: 'perimeter_check' });
    assert.equal(perimEval.allowed, false);
    assert.equal(perimEval.effectiveMaxSpeedMps, 0);
  });

  it('旋转擦边反例：中心在表演区内 0.55m，0° 合法但旋转 45° 后保险杠角探入安全区 5cm 必拦截', () => {
    // 右侧安全区内边界在 x = 5.2，x = 4.65 距边界 0.55m：
    // 0° 时半长 0.45m → 净距 0.10m（安全）；
    // 45° 时前右角 x = 4.65 + (0.45 + 0.40)*cos45° = 5.251m > 5.2m（侵入安全区 5.1cm！）
    const straight = evaluateRobotPoseInZones({ xM: 4.65, yM: 0, headingRad: 0 }, cfg, { stage: DEFAULT_STAGE });
    assert.equal(straight.allowed, true);
    assert.ok(Math.abs(straight.minSafetyClearanceM - 0.1) < 1e-6);

    const rotated = evaluateRobotPoseInZones({ xM: 4.65, yM: 0, headingRad: Math.PI / 4 }, cfg, { stage: DEFAULT_STAGE });
    assert.equal(rotated.allowed, false);
    assert.equal(rotated.violatesSafety, true);
    assert.equal(rotated.minSafetyClearanceM, 0);
    assert.equal(rotated.effectiveMaxSpeedMps, 0);
    assert.ok(rotated.violations.some((v) => v.kind === 'SAFETY_ZONE_INTRUSION'));

    // 精确擦碰边界（x = 5.2 - 0.45 = 4.75, heading = 0 → 净距 0）亦失效关闭
    const touching = evaluateRobotPoseInZones({ xM: 4.75, yM: 0, headingRad: 0 }, cfg, { stage: DEFAULT_STAGE });
    assert.equal(touching.allowed, false);
    assert.equal(touching.violatesSafety, true);

    // 要求额外 safetyMarginM = 0.15 时，净距 0.10m 被拒绝
    const marginFail = evaluateRobotPoseInZones({ xM: 4.65, yM: 0, headingRad: 0 }, cfg, {
      stage: DEFAULT_STAGE,
      safetyMarginM: 0.15,
    });
    assert.equal(marginFail.allowed, false);
    assert.equal(marginFail.violatesSafety, true);
  });

  it('封闭环形安全区（带内洞）同样精确检测越入与安全净距', () => {
    const ringCfg = createDefaultStageZones(DEFAULT_STAGE, { closedSafetyRing: true });
    assert.equal(classifyPointInZones({ xM: 5.5, yM: 0 }, ringCfg)[0]?.kind, 'safety');
    assert.equal(classifyPointInZones({ xM: 0, yM: 0 }, ringCfg)[0]?.kind, 'performance');

    const safe = evaluateRobotPoseInZones({ xM: 4.5, yM: 0, headingRad: 0 }, ringCfg, { stage: DEFAULT_STAGE });
    assert.equal(safe.allowed, true);
    assert.ok(Math.abs(safe.minSafetyClearanceM - 0.25) < 1e-6);

    const breach = evaluateRobotPoseInZones({ xM: 4.8, yM: 0, headingRad: 0 }, ringCfg, { stage: DEFAULT_STAGE });
    assert.equal(breach.allowed, false);
    assert.equal(breach.violatesSafety, true);
    assert.equal(breach.effectiveMaxSpeedMps, 0);
  });

  it('叠加 @roboatc/show-protocol 安全阶梯 P1/P2/P3 限幅与 NaN 失效关闭', () => {
    const pose = { xM: 0, yM: 2.4, headingRad: 0 }; // interaction 0.75 m/s
    assert.ok(Math.abs((zoneSpeedLimitMps(pose, cfg, { stage: DEFAULT_STAGE, ladderLevel: 'P1' }) ?? -1) - 0.75 * LADDER_SCALE.P1) < 1e-9);
    assert.ok(Math.abs((zoneSpeedLimitMps(pose, cfg, { stage: DEFAULT_STAGE, ladderLevel: 'P2' }) ?? -1) - 0.75 * LADDER_SCALE.P2) < 1e-9);
    assert.ok(Math.abs((zoneSpeedLimitMps(pose, cfg, { stage: DEFAULT_STAGE, ladderLevel: 'P3' }) ?? -1) - 0.75 * LADDER_SCALE.P3) < 1e-9);

    const nanEval = evaluateRobotPoseInZones({ xM: Number.NaN, yM: 0, headingRad: 0 }, cfg, { stage: DEFAULT_STAGE });
    assert.equal(nanEval.allowed, false);
    assert.equal(nanEval.violatesSafety, true);
    assert.equal(nanEval.effectiveMaxSpeedMps, 0);
    assert.ok(nanEval.violations.some((v) => v.kind === 'INVALID_POSE'));

    // 未覆盖空白区失效关闭
    const voidCfg: StageZoneConfig = makeConfig([
      { id: 's', kind: 'safety', polygon: rect(-6, 3.2, 6, 4), maxSpeedMps: 0 },
      { id: 'p', kind: 'performance', polygon: rect(-5, -3, -1, 3.2) },
      { id: 'i', kind: 'interaction', polygon: rect(1, -3, 5, 3.2), maxSpeedMps: 0.8 },
      { id: 'e', kind: 'entry-exit', polygon: rect(-1, -4, 1, -3), maxSpeedMps: 0.6 },
    ]);
    const inVoid = evaluateRobotPoseInZones({ xM: 0, yM: 0, headingRad: 0 }, voidCfg, { stage: DEFAULT_STAGE });
    assert.equal(inVoid.allowed, false);
    assert.ok(inVoid.violations.some((v) => v.kind === 'OUT_OF_ALLOWED_ZONES'));
  });

  it('路径评估捕获互动区超速、时间倒流、零时长瞬移与拐角转向甩尾入安全区', () => {
    // 1. 互动区超速（2.0 m/s > 0.75 m/s）
    const fastInter: RobotShowPath = {
      robot: 9001,
      waypoints: [
        { xM: -2, yM: 2.4, headingRad: 0, tShowUs: 0 },
        { xM: 2, yM: 2.4, headingRad: 0, tShowUs: 2_000_000 },
      ],
    };
    const fastEval = evaluatePathInZones(fastInter, cfg, { stage: DEFAULT_STAGE, mode: 'show' });
    assert.equal(fastEval.ok, false);
    assert.ok(fastEval.violations.some((v) => v.kind === 'SPEED_LIMIT_EXCEEDED'));

    // 2. 表演区全速（2.0 m/s）合法
    const fastPerf: RobotShowPath = {
      robot: 9001,
      waypoints: [
        { xM: -2, yM: 0, headingRad: 0, tShowUs: 0 },
        { xM: 2, yM: 0, headingRad: 0, tShowUs: 2_000_000 },
      ],
    };
    assert.equal(evaluatePathInZones(fastPerf, cfg, { stage: DEFAULT_STAGE, mode: 'show' }).ok, true);

    // 3. 拐角转向甩尾反例：沿 x=4.65 直行（0°/90° 下距 x=5.2 安全边界均有 0.10m/0.15m），
    //    但在拐点处从 0° 转到 90° 必经 45°，保险杠角甩出至 x=5.251m 侵入安全区！
    const cornerSwing: RobotShowPath = {
      robot: 9002,
      waypoints: [
        { xM: 3.0, yM: 0, headingRad: 0, tShowUs: 0 },
        { xM: 4.65, yM: 0, headingRad: 0, tShowUs: 4_000_000 },
        { xM: 4.65, yM: 1.0, headingRad: Math.PI / 2, tShowUs: 7_000_000 },
      ],
    };
    const swingEval = evaluatePathInZones(cornerSwing, cfg, { stage: DEFAULT_STAGE, mode: 'show' });
    assert.equal(swingEval.ok, false);
    assert.ok(swingEval.violations.some((v) => v.kind === 'SAFETY_ZONE_INTRUSION'));

    // 4. 时间倒流与零时长瞬移
    const badTime: RobotShowPath = {
      robot: 9003,
      waypoints: [
        { xM: 0, yM: 0, headingRad: 0, tShowUs: 2_000_000 },
        { xM: 1, yM: 0, headingRad: 0, tShowUs: 1_000_000 },
      ],
    };
    assert.ok(evaluatePathInZones(badTime, cfg, { stage: DEFAULT_STAGE }).violations.some((v) => v.kind === 'NON_MONOTONIC_TIME'));

    const teleport: RobotShowPath = {
      robot: 9004,
      waypoints: [
        { xM: 0, yM: 0, headingRad: 0, tShowUs: 1_000_000 },
        { xM: 1, yM: 0, headingRad: 0, tShowUs: 1_000_000 },
      ],
    };
    assert.ok(evaluatePathInZones(teleport, cfg, { stage: DEFAULT_STAGE }).violations.some((v) => v.kind === 'SPEED_LIMIT_EXCEEDED'));
  });
});

describe('stageZones —— 旧 show/bundle/FieldMap 向后兼容', () => {
  it('旧 FieldMap 无 stageZones 时 validateFieldMap 通过，带非法 stageZones 时拒绝；parseAprilTagLayout 保留 stageZones', () => {
    assert.equal(validateFieldMap(DEFAULT_FIELD_MAP), null);

    const withZones: FieldMap = {
      ...DEFAULT_FIELD_MAP,
      stageZones: createDefaultStageZones(DEFAULT_STAGE),
    };
    assert.equal(validateFieldMap(withZones), null);

    const badMap: FieldMap = {
      ...DEFAULT_FIELD_MAP,
      stageZones: makeConfig([{ id: 'bad', kind: 'safety', polygon: rect(-1, -1, 1, 1), maxSpeedMps: 2 }]),
    };
    assert.notEqual(validateFieldMap(badMap), null);

    const tagJson = JSON.stringify({
      field: { length: 12, width: 8 },
      tags: [{ ID: 7, pose: { translation: { x: 6, y: 4, z: 0.5 }, rotation: { quaternion: { X: 0, Y: 0, Z: 0, W: 1 } } } }],
    });
    const merged = parseAprilTagLayout(tagJson, withZones);
    assert.deepEqual(merged.stageZones, withZones.stageZones);
  });

  it('无 stageZones 的旧 Show 评估平滑降级为旧舞台边界且不崩溃', () => {
    const legacyShow = createDemoShow([9001, 9002]);
    assert.equal(legacyShow.stageZones, undefined);

    const evalRes = evaluateShowInZones(legacyShow, undefined, { stage: DEFAULT_STAGE });
    assert.equal(evalRes.usedLegacyFallback, true);
    assert.equal(evalRes.ok, true);

    // 越出舞台边界仍被拦截
    const outShow: Show = {
      id: 'legacy-out',
      durationShowUs: 2_000_000,
      paths: [
        {
          robot: 9001,
          waypoints: [
            { xM: 0, yM: 0, headingRad: 0, tShowUs: 0 },
            { xM: 6.2, yM: 0, headingRad: 0, tShowUs: 2_000_000 },
          ],
        },
      ],
    };
    const outEval = evaluateShowInZones(outShow, undefined, { stage: DEFAULT_STAGE });
    assert.equal(outEval.usedLegacyFallback, true);
    assert.equal(outEval.ok, false);
    assert.ok(outEval.violations.some((v) => v.kind === 'OUT_OF_STAGE'));
  });

  it('parseCompatibleShowFile 无损读取裸旧 Show、旧 ghpaths-show-bundle 与含四区的新 roboatc-show-bundle', () => {
    const demo = createDemoShow([9001, 9002, 9003]);

    // 1. 裸旧 Show JSON
    const bare = parseCompatibleShowFile(JSON.stringify(demo));
    assert.equal(bare.sourceFormat, 'bare-show');
    assert.equal(bare.hasExplicitStageZones, false);
    assert.equal(bare.elements.perimeterPaths.length, 3);
    assert.deepEqual(validateFourElements(bare.elements, [9001, 9002, 9003]), []);

    // 2. 旧 ghpaths-show-bundle v1（无 audio/video/perimeter/stageZones）
    const oldBundle = {
      type: 'ghpaths-show-bundle',
      v: 1,
      show: demo,
      field: DEFAULT_FIELD_MAP,
    };
    const parsedOld = parseCompatibleShowFile(JSON.stringify(oldBundle));
    assert.equal(parsedOld.sourceFormat, 'ghpaths-bundle');
    assert.equal(parsedOld.hasExplicitStageZones, false);
    assert.equal(parsedOld.elements.audio.ref, null);
    assert.equal(parsedOld.elements.video.ref, null);
    assert.equal(parsedOld.elements.perimeterPaths.length, 3);

    // 3. 新 roboatc-show-bundle v2（field 携带 stageZones）
    const zones = createDefaultStageZones(DEFAULT_STAGE);
    const mapWithZones: FieldMap = { ...DEFAULT_FIELD_MAP, stageZones: zones };
    const newBundle = {
      type: 'roboatc-show-bundle',
      v: 2,
      show: demo,
      field: mapWithZones,
      audio: { ...emptyAudioTrack(), ref: 'bgm.mp3' },
      video: { ...emptyVideoTrack(), ref: 'ref.mp4' },
    };
    const parsedNew = parseCompatibleShowFile(JSON.stringify(newBundle));
    assert.equal(parsedNew.sourceFormat, 'roboatc-bundle');
    assert.equal(parsedNew.hasExplicitStageZones, true);
    assert.equal(parsedNew.elements.audio.ref, 'bgm.mp3');
    assert.deepEqual(
      validateFourElements(parsedNew.elements, [9001, 9002, 9003], { stage: DEFAULT_STAGE }),
      [],
    );

    // 4. 升级旧 show 到四要素保持零告警
    const upgraded = upgradeToFourElements(demo, [9001, 9002, 9003], DEFAULT_STAGE);
    assert.deepEqual(validateFourElements(upgraded, [9001, 9002, 9003]), []);

    // 5. 损坏 JSON 与非法 stageZones 给明确错误而非崩溃
    assert.throws(() => parseCompatibleShowFile('{not json'), /JSON 解析失败/);
    assert.throws(
      () =>
        parseCompatibleShowFile({
          type: 'roboatc-show-bundle',
          v: 2,
          show: demo,
          stageZones: { zones: [] },
        }),
      /舞台四区配置非法/,
    );
  });

  it('默认速度常量保持保守值并支持覆盖', () => {
    assert.equal(DEFAULT_INTERACTION_MAX_SPEED_MPS, 0.8);
    assert.equal(DEFAULT_PERIMETER_SPEED_MPS, 0.5);
  });

  it('绕向无关性与极端工况：顺时针外环/逆时针内洞、双进退场口、车身内部安全立柱与损坏外部输入', () => {
    // 1. 将所有外环反转为 CW、内洞反转为 CCW，校验与判定应完全一致
    const ringCfg = createDefaultStageZones(DEFAULT_STAGE, { closedSafetyRing: true });
    const flippedCfg: StageZoneConfig = {
      ...ringCfg,
      zones: ringCfg.zones.map((z) => ({
        ...z,
        polygon: [...z.polygon].reverse(),
        holes: z.holes?.map((h) => [...h].reverse()),
      })),
    };
    assert.deepEqual(validateStageZones(flippedCfg, { stage: DEFAULT_STAGE }), []);
    const evSafe = evaluateRobotPoseInZones({ xM: 0, yM: 0, headingRad: 0.3 }, flippedCfg, { stage: DEFAULT_STAGE });
    assert.equal(evSafe.allowed, true);
    const evHit = evaluateRobotPoseInZones({ xM: 5.5, yM: 0, headingRad: 0 }, flippedCfg, { stage: DEFAULT_STAGE });
    assert.equal(evHit.allowed, false);
    assert.equal(evHit.violatesSafety, true);

    // 2. 极小安全立柱完全位于机器人 OBB 内部（四个角点均不触柱，仍必须判安全区侵入）
    const postZones: StageZoneConfig = makeConfig([
      { id: 's-outer', kind: 'safety', polygon: rect(-6, -4, 6, 4), holes: [rect(-5.2, -3.2, 5.2, 3.2)], maxSpeedMps: 0 },
      { id: 's-post', kind: 'safety', polygon: rect(-0.1, -0.1, 0.1, 0.1), maxSpeedMps: 0 },
      { id: 'inter', kind: 'interaction', polygon: rect(-5.2, 1.6, 5.2, 3.2), maxSpeedMps: 0.8 },
      {
        id: 'perf',
        kind: 'performance',
        polygon: [
          { xM: -5.2, yM: -3.2 },
          { xM: -1.5, yM: -3.2 },
          { xM: -1.5, yM: -2.0 },
          { xM: 1.5, yM: -2.0 },
          { xM: 1.5, yM: -3.2 },
          { xM: 5.2, yM: -3.2 },
          { xM: 5.2, yM: 1.6 },
          { xM: -5.2, yM: 1.6 },
        ],
        holes: [rect(-0.1, -0.1, 0.1, 0.1)],
      },
      { id: 'entry', kind: 'entry-exit', polygon: rect(-1.5, -3.2, 1.5, -2.0), maxSpeedMps: 0.6 },
    ]);
    assert.deepEqual(validateStageZones(postZones, { stage: DEFAULT_STAGE }), []);
    const overPost = evaluateRobotPoseInZones({ xM: 0, yM: 0, headingRad: 0 }, postZones, { stage: DEFAULT_STAGE });
    assert.equal(overPost.allowed, false);
    assert.equal(overPost.violatesSafety, true);
    assert.equal(overPost.minSafetyClearanceM, 0);

    // 3. 损坏/null 外部输入不抛未捕获 TypeError
    assert.ok(validateStageZones(null as unknown as StageZoneConfig).length > 0);
    assert.ok(validateStageZones(makeConfig([null as unknown as StageZonePolygon])).length > 0);
    assert.notEqual(validateFieldMap({ id: 'x', name: 'x' } as unknown as FieldMap), null);
  });
});
