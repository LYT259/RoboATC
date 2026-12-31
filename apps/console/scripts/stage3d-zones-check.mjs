/**
 * stage3d-zones-check —— 3D 舞台四区/巡边/冲突/状态光环几何与分层 + 演后复盘诊断报告单元测试。
 * 经 esbuild 打包后在 Node 运行，无浏览器/WebGL 依赖。
 */
import {
  PerimeterCheckEngine,
  PerimeterSimDriver,
  createDefaultStageZones,
} from '@roboatc/field-model';
import {
  STAGE3D_LAYER_Y,
  STAGE3D_ZONE_LAYER_Y,
  buildCircleOutlinePoints3D,
  buildConflictHalos3D,
  buildPerimeterOverlay3D,
  buildRobotStatusHalos3D,
  buildStageZoneMesh3D,
  buildStageZoneMeshes3D,
  disposeThreeResources,
  getStage3DLayerElevationOrder,
  getZoneVisualStyle3D,
  resolveRobotStatusHaloKind,
  ringHasSelfIntersection,
  sanitizePolygonRing2D,
} from '../src/stage3dOverlays.ts';
import {
  POST_SHOW_SUMMARY_SCHEMA_VERSION,
  buildDiagFiles,
  buildPostShowReportMarkdown,
  buildPostShowReportText,
  buildPostShowSummaryJson,
  buildZip,
  diagSanityCheck,
  parsePostShowSummaryJson,
  perimeterSnapshotToDiag,
  sanitizeSourceLabel,
} from '../src/diagnostics.ts';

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

function approx(a, b, tol = 1e-5) {
  return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= tol;
}

function polylineLengthXZ(positions) {
  let len = 0;
  for (let i = 3; i < positions.length; i += 3) {
    len += Math.hypot(positions[i] - positions[i - 3], positions[i + 2] - positions[i - 1]);
  }
  return len;
}

function allTrianglesUpward(positions) {
  if (positions.length === 0 || positions.length % 9 !== 0) return false;
  for (let i = 0; i < positions.length; i += 9) {
    const ax = positions[i], az = positions[i + 2];
    const bx = positions[i + 3], bz = positions[i + 5];
    const cx = positions[i + 6], cz = positions[i + 8];
    const e1x = bx - ax, e1z = bz - az;
    const e2x = cx - ax, e2z = cz - az;
    // 3D cross product (e1 x e2).y = e1z * e2x - e1x * e2z > 0 表示 +Y 朝上
    const crossY = e1z * e2x - e1x * e2z;
    if (!(crossY > 0)) return false;
  }
  return true;
}

// ============================================================
// 1. 显式高度差严格递增（零共面冲突）与材质低 alpha / depthWrite:false
// ============================================================
const layerOrder = getStage3DLayerElevationOrder();
let strictlyIncreasing = true;
let minGap = Infinity;
for (let i = 1; i < layerOrder.length; i++) {
  const gap = layerOrder[i].yM - layerOrder[i - 1].yM;
  if (!(gap > 0)) strictlyIncreasing = false;
  if (gap < minGap) minGap = gap;
}
ok(
  '全部 17 层 3D 贴地/低空叠加层 Y 高度严格递增且零共面冲突',
  strictlyIncreasing && layerOrder.length >= 16 && minGap >= 0.001,
  `layers=${layerOrder.length}, minGap=${minGap.toFixed(4)}m`,
);

ok(
  '四区贴地色块显式高度差为 0.006 < 0.009 < 0.012 < 0.015 m',
  approx(STAGE3D_ZONE_LAYER_Y.performance, 0.006) &&
    approx(STAGE3D_ZONE_LAYER_Y.interaction, 0.009) &&
    approx(STAGE3D_ZONE_LAYER_Y['entry-exit'], 0.012) &&
    approx(STAGE3D_ZONE_LAYER_Y.safety, 0.015),
);

let allThemesValid = true;
for (const dark of [true, false]) {
  for (const kind of ['performance', 'interaction', 'entry-exit', 'safety']) {
    const st = getZoneVisualStyle3D(kind, dark);
    if (
      st.depthWrite !== false ||
      st.transparent !== true ||
      !(st.fillOpacity > 0 && st.fillOpacity < 0.35) ||
      !/^#[0-9a-f]{6}$/i.test(st.fillColor) ||
      !/^#[0-9a-f]{6}$/i.test(st.outlineColor)
    ) {
      allThemesValid = false;
    }
  }
}
ok('深浅双主题四区材质均满足 depthWrite:false + 低 alpha (<0.35) + 合法十六进制色', allThemesValid);

// ============================================================
// 2. 四区多边形 3D 三角化（含封闭环形内洞 + 凹多边形 + 面积守恒）
// ============================================================
const closedZones = createDefaultStageZones(
  { widthM: 12, depthM: 8 },
  { fieldMapId: 'test-12x8', closedSafetyRing: true },
);
const builtClosed = buildStageZoneMeshes3D(closedZones, true);
const closedTotalArea = builtClosed.meshes.reduce((acc, m) => acc + m.areaM2, 0);
const closedSafetyMesh = builtClosed.meshes.find((m) => m.kind === 'safety');
ok(
  '封闭环形四区生成 4 块 3D 网格，按 Y 高度升序排列且总面积精确等于 12×8=96.0 m²',
  builtClosed.meshes.length === 4 &&
    builtClosed.skippedCount === 0 &&
    approx(closedTotalArea, 96.0, 1e-4) &&
    builtClosed.meshes.every((m, idx, arr) => idx === 0 || m.layerY > arr[idx - 1].layerY),
  `meshes=${builtClosed.meshes.length}, area=${closedTotalArea.toFixed(6)}`,
);

ok(
  '带内洞封闭安全区网格三角面全部朝上(+Y)、所有顶点位于 0.015m 且产出外/内双轮廓环',
  Boolean(closedSafetyMesh) &&
    allTrianglesUpward(closedSafetyMesh.positions) &&
    closedSafetyMesh.outlineLoops.length === 2 &&
    Array.from({ length: closedSafetyMesh.positions.length / 3 }, (_, i) => closedSafetyMesh.positions[i * 3 + 1]).every((y) =>
      approx(y, 0.015, 1e-6),
    ),
  `tris=${closedSafetyMesh?.triangleCount}, loops=${closedSafetyMesh?.outlineLoops.length}`,
);

// C 形开放安全区（凹多边形）
const openZones = createDefaultStageZones(
  { widthM: 12, depthM: 8 },
  { fieldMapId: 'test-c-ring', closedSafetyRing: false },
);
const builtOpen = buildStageZoneMeshes3D(openZones, false);
const openTotalArea = builtOpen.meshes.reduce((acc, m) => acc + m.areaM2, 0);
ok(
  'C 形凹安全区四区（浅色主题）三角化精确守恒总面积 96.0 m² 且全部法线朝上',
  builtOpen.meshes.length === 4 &&
    builtOpen.skippedCount === 0 &&
    approx(openTotalArea, 96.0, 1e-4) &&
    builtOpen.meshes.every((m) => allTrianglesUpward(m.positions)),
  `area=${openTotalArea.toFixed(6)}`,
);

// 手工 L 形凹多边形：4x4 减去右上角 2x2 → 精确解析面积 12.0 m²
const lShapeZone = {
  id: 'concave-L',
  kind: 'interaction',
  polygon: [
    { xM: 0, yM: 0 },
    { xM: 4, yM: 0 },
    { xM: 4, yM: 2 },
    { xM: 2, yM: 2 },
    { xM: 2, yM: 4 },
    { xM: 0, yM: 4 },
  ],
};
const lMesh = buildStageZoneMesh3D(lShapeZone, true);
ok(
  'L 形凹多边形三角化面积精确等于解析值 12.0 m² 且顶点无 NaN',
  Boolean(lMesh) &&
    approx(lMesh.areaM2, 12.0, 1e-5) &&
    allTrianglesUpward(lMesh.positions) &&
    Array.from(lMesh.positions).every(Number.isFinite),
  `area=${lMesh?.areaM2}`,
);

// ============================================================
// 3. 非法/退化/自交多边形输入容错（绝不崩溃或产生 NaN）
// ============================================================
const bowtie = [
  { xM: 0, yM: 0 },
  { xM: 2, yM: 2 },
  { xM: 2, yM: 0 },
  { xM: 0, yM: 2 },
];
ok('自交蝴蝶结多边形被精确识别并拒绝', ringHasSelfIntersection(bowtie) && sanitizePolygonRing2D(bowtie) === null);

const badConfig = {
  ...closedZones,
  zones: [
    { id: 'too-few', kind: 'performance', polygon: [{ xM: 0, yM: 0 }, { xM: 1, yM: 0 }] },
    { id: 'nan-vert', kind: 'interaction', polygon: [{ xM: 0, yM: 0 }, { xM: Number.NaN, yM: 0 }, { xM: 1, yM: 1 }] },
    { id: 'collinear', kind: 'entry-exit', polygon: [{ xM: 0, yM: 0 }, { xM: 1, yM: 0 }, { xM: 2, yM: 0 }] },
    { id: 'self-cross', kind: 'safety', polygon: bowtie },
    {
      id: 'valid-with-bad-hole',
      kind: 'performance',
      polygon: [
        { xM: -2, yM: -2 },
        { xM: 2, yM: -2 },
        { xM: 2, yM: 2 },
        { xM: -2, yM: 2 },
      ],
      holes: [
        [{ xM: 0, yM: 0 }, { xM: 5, yM: 0 }, { xM: 5, yM: 5 }], // 越出外环
        [{ xM: Number.POSITIVE_INFINITY, yM: 0 }, { xM: 0, yM: 1 }, { xM: 1, yM: 1 }], // 非有限
      ],
    },
  ],
};
const badRes = buildStageZoneMeshes3D(badConfig, true);
ok(
  '非法输入（少于3点/NaN/共线/自交/越界内洞）容错跳过且保留合法外环 16.0 m²',
  badRes.skippedCount === 4 &&
    badRes.meshes.length === 1 &&
    badRes.meshes[0].id === 'valid-with-bad-hole' &&
    approx(badRes.meshes[0].areaM2, 16.0, 1e-5) &&
    badRes.warnings.length >= 6,
  `skipped=${badRes.skippedCount}, kept=${badRes.meshes.length}, warnings=${badRes.warnings.length}`,
);

const nullRes = buildStageZoneMeshes3D(null, true);
ok('null / 空 zones 输入安全返回空结果', nullRes.meshes.length === 0 && nullRes.skippedCount === 0);

// ============================================================
// 4. 动态巡边路径（虚线/实线）与巡边完成进度精确弧长高亮
// ============================================================
const rectLoop = [
  { xM: -4, yM: -2 },
  { xM: 4, yM: -2 },
  { xM: 4, yM: 2 },
  { xM: -4, yM: 2 },
]; // 闭合矩形周长 = 2*(8+4) = 24.0 m

const perim0 = buildPerimeterOverlay3D({ loop: rectLoop, progressRatio: 0, dashed: true }, true);
const perimHalf = buildPerimeterOverlay3D({ loop: rectLoop, progressRatio: 0.5, dashed: true }, true);
const perimFull = buildPerimeterOverlay3D({ loop: rectLoop, progressRatio: 1.5, dashed: false }, false);
const perimNan = buildPerimeterOverlay3D({ loop: rectLoop, progressRatio: Number.NaN }, true);

ok(
  '巡边基线闭环周长精确 24.0 m，累计弧长严格递增，零进度不生成高亮段',
  Boolean(perim0) &&
    approx(perim0.totalLengthM, 24.0, 1e-5) &&
    approx(perim0.baseLineDistances[perim0.baseLineDistances.length - 1], 24.0, 1e-5) &&
    perim0.progressPositions === null &&
    perim0.dashed === true &&
    perim0.depthWrite === false,
  `len=${perim0?.totalLengthM}`,
);

ok(
  '巡边 50% 进度精确截取 12.0 m（前沿点精准落于对角 (4, 0.028, 2)）且进度层高于基线层',
  Boolean(perimHalf?.progressPositions) &&
    approx(polylineLengthXZ(perimHalf.progressPositions), 12.0, 1e-5) &&
    Boolean(perimHalf.progressHeadPoint) &&
    approx(perimHalf.progressHeadPoint[0], 4, 1e-5) &&
    approx(perimHalf.progressHeadPoint[1], STAGE3D_LAYER_Y.perimeterProgress, 1e-6) &&
    approx(perimHalf.progressHeadPoint[2], 2, 1e-5) &&
    perimHalf.progressY > perimHalf.baseY &&
    perimHalf.baseY > STAGE3D_LAYER_Y.zoneSafetyOutline,
  `progLen=${perimHalf?.progressPositions ? polylineLengthXZ(perimHalf.progressPositions) : 0}, head=${JSON.stringify(perimHalf?.progressHeadPoint)}`,
);

ok(
  '越界/NaN 进度安全钳制至 [0,1]，实线模式与非法巡边点列安全处理',
  Boolean(perimFull) &&
    approx(perimFull.progressRatio, 1.0) &&
    approx(polylineLengthXZ(perimFull.progressPositions), 24.0, 1e-5) &&
    perimFull.dashed === false &&
    perimNan.progressRatio === 0 &&
    buildPerimeterOverlay3D({ loop: [{ xM: Number.NaN, yM: 0 }] }, true) === null,
);

// ============================================================
// 5. 冲突预测点告警光环与机器人状态光环（yield_hold / single_stop_locked / estop_locked）
// ============================================================
const sampleRobots = [
  { robot: 9001, xM: -1.5, yM: 0.5, headingRad: 0, motionDirective: 'yield_hold' },
  { robot: 9002, xM: 1.5, yM: 0.5, headingRad: Math.PI, motionDirective: 'single_stop_locked' },
  { robot: 9003, xM: 0.0, yM: -1.8, headingRad: 0, yieldMode: 'estop_latched', footprint: { lengthM: 1.1, widthM: 0.9 } },
  { robot: 9004, xM: 3.0, yM: 1.0, headingRad: 0, motionDirective: 'proceed' },
  { robot: 9005, xM: Number.NaN, yM: 0, headingRad: 0, motionDirective: 'estop_locked' }, // 非法坐标应被跳过
];

const conflictsInput = [
  // vision-conflict ConflictPrediction 形态
  {
    conflictId: 'conflict:9001-9002',
    kind: 'vision_vs_planned',
    severity: 'critical',
    robots: [9001, 9002],
    participants: [
      { robot: 9001, routeSource: 'vision_reroute', routeId: 'vr-1', etaEnterShowUs: 2_000_000, etaExitShowUs: 3_500_000, etaEnterS: 1.4, distanceToConflictM: 1.5, holdPoint: { xM: -0.9, yM: 0.5 } },
      { robot: 9002, routeSource: 'planned_show', routeId: null, etaEnterShowUs: 2_100_000, etaExitShowUs: 3_600_000, etaEnterS: 1.5, distanceToConflictM: 1.5, holdPoint: { xM: 0.9, yM: 0.5 } },
    ],
    conflictPoint: { xM: 0, yM: 0.5 },
    conflictRadiusM: 1.15,
    predictedMinSeparationM: 0.35,
    earliestEtaShowUs: 2_000_000,
    etaS: 1.4,
    timeDeltaS: 0.1,
    predictedAtMs: 5000,
    requiresPriorityDecision: true,
  },
  // dispatch/types PredictedConflict 形态
  {
    id: 'conflict:9002-9004',
    robotA: 9002,
    robotB: 9004,
    conflictPoint: { xM: 2.2, yM: 0.8 },
    entryPointA: { xM: 1.8, yM: 0.7 },
    entryPointB: { xM: 2.6, yM: 0.9 },
    conflictRadiusM: 0.9,
    etaMs: 3200,
    etaAMs: 3200,
    etaBMs: 3400,
    exitEtaAMs: 4500,
    exitEtaBMs: 4700,
    entryPathTimeAUs: 1,
    entryPathTimeBUs: 1,
    exitPathTimeAUs: 2,
    exitPathTimeBUs: 2,
    distanceToConflictAM: 1.1,
    distanceToConflictBM: 1.2,
    minSeparationM: 0.6,
    triggerSource: 'visual_reroute',
    detectedAtUs: 1000,
  },
  // 非法冲突点应静默跳过
  {
    conflictId: 'bad-conflict',
    kind: 'vision_vs_planned',
    severity: 'warning',
    robots: [9001, 9003],
    participants: [],
    conflictPoint: { xM: Number.NaN, yM: 0 },
    conflictRadiusM: 1.0,
    predictedMinSeparationM: 0.2,
    earliestEtaShowUs: 0,
    etaS: 1,
    timeDeltaS: 0,
    predictedAtMs: 0,
    requiresPriorityDecision: true,
  },
];

const conflictHalos = buildConflictHalos3D(conflictsInput, sampleRobots, true);
ok(
  '冲突光环兼容 ConflictPrediction 与 PredictedConflict，跳过非法 NaN 冲突并生成双车连线与停让点',
  conflictHalos.length === 2 &&
    conflictHalos[0].severity === 'critical' &&
    conflictHalos[0].linkSegments.length === 2 &&
    conflictHalos[0].holdPoints.length === 2 &&
    conflictHalos[0].depthWrite === false &&
    approx(conflictHalos[0].center[1], STAGE3D_LAYER_Y.conflictHalo) &&
    conflictHalos[1].severity === 'warning' &&
    approx(conflictHalos[1].etaS, 3.2, 1e-5),
  `count=${conflictHalos.length}`,
);

ok(
  '状态光环安全优先级正确：estop_locked > single_stop_locked > yield_hold > proceed(null)',
  resolveRobotStatusHaloKind('yield_hold', 'estop_locked') === 'estop_locked' &&
    resolveRobotStatusHaloKind('yielding_stopped', 'single_stop_locked') === 'single_stop_locked' &&
    resolveRobotStatusHaloKind('yielding_decelerate') === 'yield_hold' &&
    resolveRobotStatusHaloKind('proceed', 'normal', 'priority_pass') === null,
);

const statusHalos = buildRobotStatusHalos3D(sampleRobots, new Map([[9004, 'yield_hold']]), true);
const h9001 = statusHalos.find((h) => h.robot === 9001);
const h9002 = statusHalos.find((h) => h.robot === 9002);
const h9003 = statusHalos.find((h) => h.robot === 9003);
const h9004 = statusHalos.find((h) => h.robot === 9004);
const expectedR9003 = Math.hypot(1.1, 0.9) / 2 + 0.08;
ok(
  '机器人 3D 状态光环覆盖 yield_hold/single_stop_locked/estop_locked，外接圆精确包裹且跳过非法坐标',
  statusHalos.length === 4 &&
    h9001?.kind === 'yield_hold' &&
    h9001.doubleRing === false &&
    h9002?.kind === 'single_stop_locked' &&
    h9002.doubleRing === true &&
    h9003?.kind === 'estop_locked' &&
    h9003.doubleRing === true &&
    approx(h9003.innerRadiusM, expectedR9003, 1e-5) &&
    h9003.outerRadiusM - h9003.innerRadiusM > h9002.outerRadiusM - h9002.innerRadiusM &&
    h9002.outerRadiusM - h9002.innerRadiusM > h9001.outerRadiusM - h9001.innerRadiusM &&
    h9004?.kind === 'yield_hold' &&
    statusHalos.every((h) => h.depthWrite === false && approx(h.center[1], STAGE3D_LAYER_Y.robotStatusHalo)),
  `halos=${statusHalos.map((h) => `${h.robot}:${h.kind}`).join(',')}`,
);

const circlePts = buildCircleOutlinePoints3D(1, 2, 1.5, STAGE3D_LAYER_Y.robotStatusOutline, 32);
ok(
  '水平圆环闭合轮廓生成精确（首尾重合，半径恒为 1.5m）',
  circlePts.length === 33 * 3 &&
    approx(circlePts[0], circlePts[circlePts.length - 3], 1e-5) &&
    approx(circlePts[2], circlePts[circlePts.length - 1], 1e-5) &&
    approx(Math.hypot(circlePts[0] - 1, circlePts[2] - 2), 1.5, 1e-5),
);

let disposedCount = 0;
const sharedRes = { dispose() { disposedCount++; } };
const uniqueDisposed = disposeThreeResources([sharedRes, sharedRes, null, undefined, { dispose() { disposedCount++; } }]);
ok('disposeThreeResources 去重安全释放全部资源且忽略空引用', uniqueDisposed === 2 && disposedCount === 2);

// ============================================================
// 6. diagnostics.ts 演后复盘诊断报告：旧输入兼容 + 新四段落全量断言 + JSON 往返
// ============================================================
const sampleLogJsonl = [
  JSON.stringify({ type: 'show', tRecMs: 1000, event: 'start' }),
  JSON.stringify({ type: 'ds', tRecMs: 2000, team: 9001, linked: true, batteryVolts: 12.6 }),
  JSON.stringify({ type: 'ds', tRecMs: 4000, team: 9001, linked: true, batteryVolts: 12.2 }),
  JSON.stringify({ type: 'note', tRecMs: 4500, tShowUs: 3_500_000, text: '互动区速度流畅' }),
  'broken-jsonl-line',
  JSON.stringify({ type: 'show', tRecMs: 9000, event: 'ended' }),
].join('\n');

const legacyCtx = {
  showLogJsonl: sampleLogJsonl,
  showBundleJson: '{"v":1}',
  links: [
    { robot: 9001, live: true, linked: true, rttMs: 4.2, batteryVolts: 12.2, dsState: 'disabled', hardware: null },
  ],
  alarms: [],
  userNote: '旧版调用无四项扩展字段',
  appVersion: '0.2.2',
};

const legacyFiles = buildDiagFiles(legacyCtx);
const legacyNames = legacyFiles.map(([name]) => name);
const legacyReportMd = legacyFiles.find(([n]) => n === 'post-show-report.md')?.[1] ?? '';
const legacySummaryRaw = legacyFiles.find(([n]) => n === 'post-show-summary.json')?.[1] ?? '';
const legacyParsed = parsePostShowSummaryJson(legacySummaryRaw);
const legacyText = buildPostShowReportText(legacyCtx);
const legacyZip = buildZip(legacyFiles);

ok(
  '旧版 DiagContext 向后兼容：保留全部 5 个经典文件 + 新增演后复盘报告与结构化摘要，无 undefined/NaN',
  ['manifest.md', 'show-log.jsonl', 'show-bundle.json', 'links.json', 'alarms.txt', 'post-show-report.md', 'post-show-summary.json'].every((n) =>
    legacyNames.includes(n),
  ) &&
    diagSanityCheck(legacyFiles) === null &&
    legacyZip.length > 200 &&
    !legacyReportMd.includes('undefined') &&
    !legacyReportMd.includes('NaN') &&
    legacyReportMd.includes('未提供巡边自检数据') &&
    legacyReportMd.includes('未提供外部 settings.json') &&
    legacyReportMd.includes('未提供视觉改线与实时调度统计') &&
    legacyReportMd.includes('未提供 5900 多终端急停审计记录') &&
    legacyText.includes('未提供巡边自检数据') &&
    legacyParsed.ok &&
    legacyParsed.summary.schemaVersion === POST_SHOW_SUMMARY_SCHEMA_VERSION &&
    legacyParsed.summary.perimeterVerification === null &&
    legacyParsed.summary.robotFootprints === null &&
    legacyParsed.summary.dispatchSummary === null &&
    legacyParsed.summary.estopAudit === null,
);

// 用真实 PerimeterCheckEngine 跑一轮带故障注入的动态巡边，生成真实快照转诊断对象
const perimEngine = new PerimeterCheckEngine({
  showId: 'showcase-2026',
  teams: [9001, 9002],
  stageOrMap: { widthM: 12, depthM: 8 },
  stageZones: closedZones,
  initialNowMs: 1_700_000_000_000,
});
const perimDriver = new PerimeterSimDriver(perimEngine);
perimEngine.start(1_700_000_000_000);
let perimSnap = perimEngine.getSnapshot();
for (let step = 1; step <= 40 && perimSnap.state === 'running'; step++) {
  perimSnap = perimDriver.step({
    dtS: 0.25,
    nowMs: 1_700_000_000_000 + step * 250,
    fault: 'path_deviation',
    faultRobot: 9002,
    faultTriggerRatio: 0.15,
  });
}
const diagPerim = perimeterSnapshotToDiag(perimSnap);
ok(
  '真实 PerimeterCheckEngine 故障快照无损转换为 DiagPerimeterVerification（含失败原因与实测净距）',
  diagPerim.finalState === 'failed' &&
    diagPerim.allPassed === false &&
    diagPerim.robots.length === 2 &&
    diagPerim.robots.some((r) => r.robot === 9002 && r.failureReasons.length > 0),
  `state=${diagPerim.finalState}`,
);

// 完整四项新段落 + 隐私路径脱敏测试
const sampleUnixAbsPath = '/workspace/team-8810/settings.json';
const fullCtx = {
  ...legacyCtx,
  userNote: '演后完整复盘验证',
  perimeterVerification: diagPerim,
  robotFootprints: [
    {
      robot: 9001,
      lengthM: 0.914,
      widthM: 0.864,
      bumperOffsetM: { xM: 0.015, yM: -0.005 },
      source: 'settings.json',
      sourceDetail: sampleUnixAbsPath,
      holonomic: true,
      massKg: 54.5,
      maxDriveSpeedMps: 4.8,
    },
    {
      robot: 9002,
      lengthM: 0.9,
      widthM: 0.8,
      source: 'default',
      sourceDetail: '默认底盘档案',
      holonomic: false,
    },
  ],
  dispatchSummary: {
    visionRerouteCount: 3,
    conflictPredictionCount: 2,
    activeConflictCount: 0,
    yieldHoldCount: 2,
    totalYieldWaitMs: 4250,
    priorityAssignedCount: 2,
    autoResumedCount: 2,
    taskSwitchCount: 1,
    singleStopCount: 1,
    recentEvents: [
      { atMs: 1_700_000_010_000, kind: 'conflict_predicted', robots: [9001, 9002], conflictId: 'conflict:9001-9002', detail: 'YOLO 捡球改线交汇' },
      { atMs: 1_700_000_015_000, kind: 'task_switched', robots: [9002], detail: '取消吸球失败动作并切回备用路线' },
    ],
  },
  estopAudit: [
    {
      seq: 1,
      requestId: 'estop-req-001',
      triggeredAtMs: 1_700_000_025_000,
      masterReceivedAtMs: 1_700_000_025_012,
      sourceTerminalId: 'director-ipad-01',
      sourceRole: 'director',
      sourceDisplayName: '导演台主监看',
      reason: '观众前排越线触发紧急全停',
      affectedTeams: [9001, 9002],
      autoResumeAllowed: false,
    },
  ],
};

const fullFiles = buildDiagFiles(fullCtx);
const fullManifest = fullFiles.find(([n]) => n === 'manifest.md')?.[1] ?? '';
const fullReportMd = buildPostShowReportMarkdown({ ...fullCtx, generatedAt: '2026-12-31T12:00:00.000Z' });
const fullReportTxt = buildPostShowReportText({ ...fullCtx, generatedAt: '2026-12-31T12:00:00.000Z' });
const fullSummaryJson = JSON.stringify(buildPostShowSummaryJson({ ...fullCtx, generatedAt: '2026-12-31T12:00:00.000Z' }));
const fullRoundtrip = parsePostShowSummaryJson(fullSummaryJson);

ok(
  'Markdown 演后复盘报告完整包含巡边自检、保险杠清单、调度统计与 5900 多终端急停审计四项事实',
  fullReportMd.includes('## 巡边自检结果（Perimeter Verification）') &&
    fullReportMd.includes('最终状态: failed') &&
    fullReportMd.includes('## 机器人保险杠尺寸清单（Robot Footprints）') &&
    fullReportMd.includes('0.914') &&
    fullReportMd.includes('settings.json') &&
    fullReportMd.includes('全向(Swerve)') &&
    fullReportMd.includes('## 实时调度与让行统计（Dispatch Summary）') &&
    fullReportMd.includes('视觉改线次数: 3') &&
    fullReportMd.includes('冲突预测次数: 2') &&
    fullReportMd.includes('让行/双停等待次数: 2') &&
    fullReportMd.includes('4.25s') &&
    fullReportMd.includes('按键板改任务次数: 1') &&
    fullReportMd.includes('## 5900 多终端全场急停审计（Global E-Stop Audit）') &&
    fullReportMd.includes('director') &&
    fullReportMd.includes('director-ipad-01') &&
    fullReportMd.includes('观众前排越线触发紧急全停') &&
    fullReportMd.includes('autoResumeAllowed=false'),
);

ok(
  '纯文本演后复盘报告与 manifest.md 均同步包含四项扩展摘要',
  fullReportTxt.includes('[巡边自检结果]') &&
    fullReportTxt.includes('[机器人保险杠尺寸清单]') &&
    fullReportTxt.includes('[实时调度与让行统计]') &&
    fullReportTxt.includes('[5900 多终端全场急停审计]') &&
    fullReportTxt.includes('role=director') &&
    fullReportTxt.includes('改任务=1') &&
    fullManifest.includes('巡边自检: failed') &&
    fullManifest.includes('settings.json 伴读 1 台') &&
    fullManifest.includes('改线 3 / 冲突 2 / 让行 2 / 改任务 1') &&
    fullManifest.includes('5900 多终端急停审计: 1 次（末次角色:director）'),
);

const perimFromSnap = buildPerimeterOverlay3D({ snapshot: perimSnap }, true);
ok(
  'PerimeterCheckSnapshot 直接驱动 3D 巡边叠加层（自动提取安全中心环、失败配色与进度）',
  Boolean(perimFromSnap) &&
    perimFromSnap.state === 'failed' &&
    perimFromSnap.totalLengthM > 10 &&
    perimFromSnap.baseColor === '#ff7b72' &&
    perimFromSnap.depthWrite === false,
  `state=${perimFromSnap?.state}, len=${perimFromSnap?.totalLengthM?.toFixed(2)}`,
);

ok(
  '隐私路径脱敏生效：绝对路径仅保留 settings.json 文件名',
  sanitizeSourceLabel(sampleUnixAbsPath) === 'settings.json' &&
    sanitizeSourceLabel('C:\\Work\\Robot\\settings.json') === 'settings.json' &&
    !fullReportMd.includes('/workspace/team-8810/') &&
    !fullReportTxt.includes('/workspace/team-8810/') &&
    !fullSummaryJson.includes('/workspace/team-8810/'),
);

ok(
  '结构化演后复盘摘要 JSON 新旧往返无损，并正确拒绝损坏 JSON',
  fullRoundtrip.ok &&
    fullRoundtrip.summary.perimeterVerification?.finalState === 'failed' &&
    fullRoundtrip.summary.robotFootprints?.length === 2 &&
    fullRoundtrip.summary.robotFootprints?.[0]?.sourceDetail === 'settings.json' &&
    fullRoundtrip.summary.dispatchSummary?.taskSwitchCount === 1 &&
    fullRoundtrip.summary.estopAudit?.length === 1 &&
    fullRoundtrip.summary.estopAudit?.[0]?.sourceRole === 'director' &&
    fullRoundtrip.summary.estopAudit?.[0]?.autoResumeAllowed === false &&
    parsePostShowSummaryJson('{broken').ok === false &&
    parsePostShowSummaryJson('[]').ok === false,
);

// 脱敏终检：即使误把密钥写进新增急停审计字段，diagSanityCheck 也必须拦截
const fakeApiKey = ['sk', '1234567890abcdefghij'].join('-');
const leakedFiles = buildDiagFiles({
  ...fullCtx,
  estopAudit: [
    {
      ...fullCtx.estopAudit[0],
      reason: `leaked ${fakeApiKey} token`,
    },
  ],
});
ok('diagSanityCheck 双保险拦截新增段落中疑似泄漏的 API 密钥', diagSanityCheck(leakedFiles) !== null);

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
