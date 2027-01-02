/**
 * stage3d-editor-wpilog-check —— Track 3 核心修复单元测试（无浏览器/WebGL 依赖，零临时产物残留）。
 *
 * 覆盖：
 *  1. Stage3D：Z-up 四元数偏航提取（yawFromQuatZ）、WPILib→Three.js 机构四元数变换、
 *     真实外廓尺寸解析（resolveRobotDimensions）、相机一次性过渡与用户拖拽让权（零弹回）、
 *     死代码清理与 4 组机构节点源码契约；
 *  2. WPILOG：appendString 裸 UTF-8 线格式严格解码断言、6 机 showClock 去重与离线接力、
 *     mech/note/ladder 导出往返；
 *  3. usePathEditor：StrictMode 原子 reducer 与拖拽快照合并、按实际 durationShowUs 缩放队形、
 *     footprintsByRobot 真实外廓碰撞与障碍校验、buildGoHomePaths 低速安全/冲突/障碍/围栏测试；
 *  4. FieldBackdrop：全尺寸与 m/ft/in 单位下 5m 主刻度与比例尺角注零重叠、无硬编码中文、支持 gridScaleLabel；
 *  5. ShowTimeline：紧凑多轨高度预算与 showTimeline.css 严格 ADR-0022 样式卫生（零 hex/rgb/hsl 与物理左右属性）。
 *
 * 运行：node apps/console/scripts/stage3d-editor-wpilog-check.mjs
 */
import { readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build as esbuild } from 'esbuild';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONSOLE_DIR = resolve(HERE, '..');
const SRC_DIR = join(CONSOLE_DIR, 'src');

let pass = 0;
let fail = 0;
function ok(name, cond, detail = '') {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}${detail ? ` (${detail})` : ''}`);
  } else {
    fail++;
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function approx(a, b, tol = 1e-5) {
  return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= tol;
}

/** 打包加载单个 console TS/TSX 模块（外部化 React/Three/node_modules，导入后即刻删除临时文件，零磁盘残留） */
async function loadConsoleModule(relPath) {
  const entry = join(SRC_DIR, relPath);
  const tag = relPath.replace(/[^a-z0-9]/gi, '_');
  const tmpOut = join(HERE, `.tmp-check-${process.pid}-${tag}.mjs`);
  try {
    await esbuild({
      entryPoints: [entry],
      bundle: true,
      outfile: tmpOut,
      format: 'esm',
      platform: 'node',
      jsx: 'automatic',
      loader: { '.css': 'empty' },
      external: [
        'react',
        'react-dom',
        'react/jsx-runtime',
        'three',
        'three/*',
        '@react-three/*',
        'wpilog-parser',
      ],
      logLevel: 'silent',
    });
    return await import(`${pathToFileURL(tmpOut).href}?t=${Date.now()}`);
  } finally {
    rmSync(tmpOut, { force: true });
  }
}

/** 使用单位四元数 [x, y, z, w] 旋转 3D 向量 [vx, vy, vz] */
function rotateVecByQuat([qx, qy, qz, qw], [vx, vy, vz]) {
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  return [
    vx + qw * tx + (qy * tz - qz * ty),
    vy + qw * ty + (qz * tx - qx * tz),
    vz + qw * tz + (qx * ty - qy * tx),
  ];
}

function quatFromYawZ(yawRad) {
  const half = yawRad * 0.5;
  return { qx: 0, qy: 0, qz: Math.sin(half), qw: Math.cos(half) };
}

function quatFromPitchY(pitchRad) {
  const half = pitchRad * 0.5;
  return { qx: 0, qy: Math.sin(half), qz: 0, qw: Math.cos(half) };
}

function quatFromYawZPitchY(yawRad, pitchRad) {
  const sz = Math.sin(yawRad * 0.5);
  const cz = Math.cos(yawRad * 0.5);
  const sy = Math.sin(pitchRad * 0.5);
  const cy = Math.cos(pitchRad * 0.5);
  return { qx: -sz * sy, qy: cz * sy, qz: sz * cy, qw: cz * cy };
}

const [stage3d, wpilog, wpilogExport, editorMod, fieldMod, timelineMod, wpilogParser] = await Promise.all([
  loadConsoleModule('Stage3D.tsx'),
  loadConsoleModule('wpilog.ts'),
  loadConsoleModule('wpilog-export.ts'),
  loadConsoleModule('usePathEditor.ts'),
  loadConsoleModule('FieldBackdrop.tsx'),
  loadConsoleModule('ShowTimeline.tsx'),
  import('wpilog-parser'),
]);

// ============================================================
// 1. Stage3D：Z-up 偏航提取、机构四元数变换、外廓缩放与相机拖拽让权
// ============================================================
console.log('== 1. Stage3D 机构偏航、四元数映射、外廓与相机测试 ==');

const yawSamples = [0, Math.PI / 4, -Math.PI / 4, Math.PI / 2, -Math.PI / 2, Math.PI * 0.85, -Math.PI * 0.75];
const allYawExact = yawSamples.every((ang) => approx(stage3d.yawFromQuatZ(quatFromYawZ(ang)), ang, 1e-6));
ok('yawFromQuatZ 对 WPILib/AS Z-up quatFromYawZ(θ) 精确还原全部角度', allYawExact);

const shooterQ = quatFromYawZPitchY(Math.PI / 4, -0.6);
ok(
  'yawFromQuatZ 对复合偏航+俯仰四元数（shooter）准确提取偏航角',
  approx(stage3d.yawFromQuatZ(shooterQ), Math.PI / 4, 1e-6),
);

// 验证 wpilibQuatToThreeQuat：shooter (+45° 偏航, 0.6 rad 抬头) 应指向 (+X cos p cos y, +Y sin p, -Z cos p sin y)
const shooterThreeQ = stage3d.wpilibQuatToThreeQuat(shooterQ);
const shooterDir = rotateVecByQuat(shooterThreeQ, [1, 0, 0]);
ok(
  'wpilibQuatToThreeQuat 精确将 shooter Z-up 复合姿态映射至 Three.js 局部朝向',
  approx(shooterDir[0], Math.cos(0.6) * Math.cos(Math.PI / 4), 1e-5) &&
    approx(shooterDir[1], Math.sin(0.6), 1e-5) &&
    approx(shooterDir[2], -Math.cos(0.6) * Math.sin(Math.PI / 4), 1e-5),
  `dir=[${shooterDir.map((v) => v.toFixed(4)).join(', ')}]`,
);

// arm 抬臂 (-armAngle) → Three.js +Y > 0；intake 展开 (+deploy) → Three.js -Y < 0
const armDir = rotateVecByQuat(stage3d.wpilibQuatToThreeQuat(quatFromPitchY(-1.0)), [1, 0, 0]);
const intakeDir = rotateVecByQuat(stage3d.wpilibQuatToThreeQuat(quatFromPitchY(0.75)), [1, 0, 0]);
ok(
  'arm 抬升指向 +Y、intake 展开指向 -Y',
  armDir[1] > 0.8 && intakeDir[1] < -0.6,
  `armY=${armDir[1].toFixed(3)}, intakeY=${intakeDir[1].toFixed(3)}`,
);

// 非有限/零四元数安全降级
ok(
  'yawFromQuatZ 与 wpilibQuatToThreeQuat 容错零/NaN 四元数',
  stage3d.yawFromQuatZ({ qx: 0, qy: 0, qz: 0, qw: 0 }) === 0 &&
    stage3d.yawFromQuatZ({ qx: Number.NaN, qy: 0, qz: 0, qw: 1 }) === 0 &&
    JSON.stringify(stage3d.wpilibQuatToThreeQuat({ qx: 0, qy: 0, qz: 0, qw: 0 })) === '[0,0,0,1]',
);

// 真实含保险杠外廓解析
const customDim = stage3d.resolveRobotDimensions({ lengthM: 1.04, widthM: 0.96 });
const fallbackDim = stage3d.resolveRobotDimensions(undefined);
const invalidDim = stage3d.resolveRobotDimensions({ lengthM: -1, widthM: Number.NaN });
ok(
  'resolveRobotDimensions 消费自定义 footprint 并对缺失/非法值回退 0.9×0.8',
  approx(customDim.lengthM, 1.04) &&
    approx(customDim.widthM, 0.96) &&
    approx(fallbackDim.lengthM, 0.9) &&
    approx(fallbackDim.widthM, 0.8) &&
    approx(invalidDim.lengthM, 0.9) &&
    approx(invalidDim.widthM, 0.8),
);

// 相机一次性过渡与用户拖拽让权（零弹回）
{
  const camState = {
    transitionActive: true,
    userDragging: false,
    desiredPos: [-10.2, 2.2, 0],
    desiredTarget: [0, 0, 0],
    followOffset: [...stage3d.DEFAULT_FOLLOW_OFFSET],
  };
  let pos = [0, 12, 7.2];
  let tgt = [0, 0, 0];
  let steps = 0;
  while (camState.transitionActive && steps < 200) {
    const r = stage3d.stepCameraTransition(camState, pos, tgt, 'side', null, 0.25);
    pos = r.nextCamPos;
    tgt = r.nextTargetPos;
    steps++;
  }
  const afterConverged = stage3d.stepCameraTransition(camState, [4, 8, 9], [1, 0, -1], 'side', null, 0.25);
  ok(
    '预设切换一次性收敛并在收敛后停止接管（用户拖到 [4,8,9] 绝不弹回）',
    !camState.transitionActive &&
      steps < 100 &&
      approx(pos[0], -10.2, 1e-4) &&
      afterConverged.moved === false &&
      approx(afterConverged.nextCamPos[0], 4),
    `steps=${steps}`,
  );

  // 过渡中途用户开始拖拽 → 立即让权
  camState.transitionActive = true;
  camState.desiredPos = [0, 12, 7.2];
  stage3d.onUserCameraDragStart(camState);
  const duringDrag = stage3d.stepCameraTransition(camState, [3, 6, 5], [0, 0, 0], 'overview', null, 0.25);
  stage3d.onUserCameraDragEnd(camState, [3, 6, 5], [0, 0, 0], 'overview');
  const afterDrag = stage3d.stepCameraTransition(camState, [3, 6, 5], [0, 0, 0], 'overview', null, 0.25);
  ok(
    '过渡中途开始拖拽 OrbitControls 立即让权，松手后保持用户视角不弹回',
    !camState.transitionActive && !duringDrag.moved && !afterDrag.moved && approx(afterDrag.nextCamPos[0], 3),
  );

  // follow 模式下用户旋转调整自定义偏移，松手后按新偏移平滑跟踪移动中的机器人
  stage3d.onUserCameraDragStart(camState);
  stage3d.onUserCameraDragEnd(camState, [6, 5, 4], [1, 0, 2], 'follow');
  const followStep = stage3d.stepCameraTransition(camState, [6, 5, 4], [1, 0, 2], 'follow', [2, 0, 3], 0.5);
  ok(
    'follow 模式记住用户自定义观察偏移并随机器人移动平滑跟进',
    approx(camState.followOffset[0], 5) &&
      approx(camState.followOffset[1], 5) &&
      approx(camState.followOffset[2], 2) &&
      followStep.moved &&
      approx(followStep.nextCamPos[0], 6.5) &&
      approx(followStep.nextTargetPos[0], 1.5),
  );
}

const stage3dSrc = readFileSync(join(SRC_DIR, 'Stage3D.tsx'), 'utf8');
ok(
  'Stage3D.tsx 已移除死代码 loadRobotModel 与未用 GLTFLoader 导入并补齐 4 组机构网格',
  !stage3dSrc.includes('GLTFLoader') &&
    !stage3dSrc.includes('loadRobotModel') &&
    stage3dSrc.includes('name="mech-turret"') &&
    stage3dSrc.includes('name="mech-shooter"') &&
    stage3dSrc.includes('name="mech-intake"') &&
    stage3dSrc.includes('name="mech-arm"'),
);

// ============================================================
// 2. WPILOG 线格式与导出去重/扩展通道
// ============================================================
console.log('\n== 2. WPILOG 字符串裸 UTF-8 与导出测试 ==');

{
  const writer = new wpilog.WpilogWriter('unit-test');
  const sid = writer.addEntry('msg', 'string');
  const expected = ['hello', '', '中文校验-123-✓'];
  expected.forEach((v, i) => writer.appendString(sid, (i + 1) * 1000, v));
  const bytes = new Uint8Array(await writer.finish().arrayBuffer());
  const recs = [...wpilogParser.readRecords(bytes.buffer)];
  const decoded = [...wpilogParser.decodeRecords(recs)].filter((r) => r.type === 'string').map((r) => r.payload);
  ok('WpilogWriter.appendString 经 wpilog-parser 解码与原字符串逐字符一致', JSON.stringify(decoded) === JSON.stringify(expected), JSON.stringify(decoded));
}

{
  // 验证 6 机 showClock 去重 + 首机断线 500ms 后自动接力 + mech/note/ladder 导出
  const teams = [9001, 9002, 9003, 9004, 9005, 9006];
  const rows = [
    JSON.stringify({ type: 'meta', v: 1, recordedAt: '2027-01-02T00:00:00Z', teams, showId: 'test' }),
    JSON.stringify({ type: 'ladder', tRecMs: 10, level: 'P1', event: 'boot' }),
    JSON.stringify({ type: 'show', tRecMs: 20, event: 'start' }),
  ];
  for (let tick = 0; tick < 2; tick++) {
    for (let i = 0; i < teams.length; i++) {
      rows.push(JSON.stringify({
        type: 'pose', tRecMs: 100 + tick * 100 + i * 3, tShowUs: tick * 100_000,
        robot: teams[i], xM: -2 + tick, yM: -2.5 + i, headingRad: 0,
      }));
    }
  }
  // 9001 离线 >500ms 后 9002 接力输出 showClock/s
  rows.push(JSON.stringify({ type: 'pose', tRecMs: 900, tShowUs: 800_000, robot: 9002, xM: 0, yM: -1.5, headingRad: 0 }));
  rows.push(JSON.stringify({ type: 'mech', tRecMs: 910, robot: 9002, channel: 'armAngleRad', value: 1.05 }));
  rows.push(JSON.stringify({ type: 'note', tRecMs: 920, tShowUs: 800_000, text: '主舞台追光切入' }));
  rows.push(JSON.stringify({ type: 'ladder', tRecMs: 930, level: 'P3', event: 'up' }));

  const blob = wpilogExport.jsonlToWpilog(rows.join('\n'));
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const recs = [...wpilogParser.readRecords(bytes.buffer)];
  const cat = [...wpilogParser.catalogEntries(recs)];
  const dec = [...wpilogParser.decodeRecords(recs)];
  const vals = (name) => {
    const entry = cat.find((e) => e.name === name);
    return entry ? dec.filter((r) => r.entryId === entry.entryId && r.type !== 'control').map((r) => r.payload) : [];
  };
  const clocks = vals('/showClock/s');
  ok('6 机多拍导出 showClock/s 严格去重并支持首机静默接力', clocks.length === 3 && approx(clocks[2], 0.8), `clocks=${JSON.stringify(clocks)}`);
  ok(
    'mech / note / ladder 导出经解码内容完整准确',
    approx(vals('/9002/mech/armAngleRad')[0], 1.05) &&
      vals('/show/notes')[0] === '主舞台追光切入' &&
      JSON.stringify(vals('/safety/ladderLevel')) === JSON.stringify(['P1', 'P3']) &&
      JSON.stringify(vals('/safety/ladderEvent')) === JSON.stringify(['boot', 'up']) &&
      approx(vals('/safety/ladderScale')[1], 1.0),
  );
}

// ============================================================
// 3. usePathEditor：原子 reducer、队形时长缩放、外廓碰撞与 buildGoHomePaths
// ============================================================
console.log('\n== 3. usePathEditor 与 buildGoHomePaths 测试 ==');

{
  const teams = [9001, 9002, 9003];
  let st = editorMod.createInitialEditorState(teams, null);
  st = editorMod.pathEditorReducer(st, { type: 'APPLY_FORMATION', kind: 'wave', durationS: 30 });
  ok('applyFormation("wave", 30) 精确按实际 durationShowUs 缩放至 30s', st.show.durationShowUs === 30_000_000);

  // 非 60s 基准 Show（如 150s）缩放至 75s，验证零硬编码 /60
  const show150 = {
    id: 'custom-150',
    durationShowUs: 150_000_000,
    paths: [{
      robot: 9001,
      waypoints: [
        { xM: -2, yM: 0, headingRad: 0, tShowUs: 0 },
        { xM: 2, yM: 0, headingRad: 0, tShowUs: 150_000_000 },
      ],
    }],
  };
  const scaled75 = editorMod.scaleShowToDuration(show150, 75);
  ok(
    'scaleShowToDuration 按实际 durationShowUs（150s→75s）缩放而非硬编码 /60',
    scaled75.durationShowUs === 75_000_000 && scaled75.paths[0].waypoints[1].tShowUs === 75_000_000,
  );

  // StrictMode 双调用验证 + 连续拖拽合并为 1 条撤销快照
  st = editorMod.pathEditorReducer(st, { type: 'SELECT_WAYPOINT', index: 1 });
  const beforeDrag = st.show;
  const undoDepthBefore = st.undoStack.length;
  for (let k = 0; k < 10; k++) {
    const a = { type: 'MOVE_WAYPOINT', xM: -3 + k * 0.1, yM: -1.1 };
    const r1 = editorMod.pathEditorReducer(st, a);
    const r2 = editorMod.pathEditorReducer(st, a);
    if (JSON.stringify(r1) !== JSON.stringify(r2)) {
      throw new Error('StrictMode 纯函数一致性破坏');
    }
    st = r1;
  }
  ok('拖拽中 persistMode 为 debounced 且连续 10 帧仅入栈 1 张快照', st.persistMode === 'debounced' && st.undoStack.length === undoDepthBefore + 1);
  st = editorMod.pathEditorReducer(st, { type: 'END_DRAG' });
  ok('END_DRAG 关闭合并闸并切回 immediate 落盘', !st.dragOpen && st.persistMode === 'immediate');

  // StrictMode 双调用 UNDO / REDO 不破坏栈
  const u1 = editorMod.pathEditorReducer(st, { type: 'UNDO' });
  const u2 = editorMod.pathEditorReducer(st, { type: 'UNDO' });
  ok(
    'StrictMode 双调用 UNDO 结果全等且一次撤销精确还原整段拖拽',
    JSON.stringify(u1) === JSON.stringify(u2) &&
      u1.show === beforeDrag &&
      u1.redoStack.length === 1 &&
      u1.undoStack.length === undoDepthBefore,
  );
  const re1 = editorMod.pathEditorReducer(u1, { type: 'REDO' });
  const re2 = editorMod.pathEditorReducer(u1, { type: 'REDO' });
  ok(
    'StrictMode 双调用 REDO 结果全等且精确恢复拖拽终态',
    JSON.stringify(re1) === JSON.stringify(re2) &&
      approx(re1.show.paths[0].waypoints[1].xM, -2.1, 1e-6) &&
      re1.redoStack.length === 0,
  );

  // SYNC_ROBOTS 原子清理历史栈
  const synced = editorMod.pathEditorReducer(re1, { type: 'SYNC_ROBOTS', teams: [9001, 9002, 9003, 9004] });
  ok(
    'SYNC_ROBOTS 原子补齐新增机待命车道并清空撤销/重做栈',
    synced.show.paths.length === 4 && synced.undoStack.length === 0 && synced.redoStack.length === 0,
  );
}

// footprintsByRobot 真实外廓碰撞检测
{
  const closeParallelShow = {
    id: 'fp-test',
    durationShowUs: 10_000_000,
    paths: [
      {
        robot: 9001,
        waypoints: [
          { xM: -2, yM: 0, headingRad: 0, tShowUs: 0 },
          { xM: 2, yM: 0, headingRad: 0, tShowUs: 10_000_000 },
        ],
      },
      {
        robot: 9002,
        waypoints: [
          { xM: -2, yM: 1.08, headingRad: 0, tShowUs: 0 },
          { xM: 2, yM: 1.08, headingRad: 0, tShowUs: 10_000_000 },
        ],
      },
    ],
  };
  const vDefault = editorMod.computePathViolations(closeParallelShow);
  const wideMap = new Map([
    [9001, { lengthM: 1.2, widthM: 1.2 }],
    [9002, { lengthM: 1.2, widthM: 1.2 }],
  ]);
  const vWide = editorMod.computePathViolations(closeParallelShow, wideMap);
  ok(
    'footprintsByRobot 驱动 OBB 碰撞检测（1.08m 间距在默认 0.9×0.8 下通过，1.2×1.2 宽保险杠检出碰撞）',
    vDefault.length === 0 && vWide.length === 1,
    `default=${vDefault.length}, wide=${vWide.length}`,
  );

  const obs = [{ id: 'ob-1', xM: 0, yM: 1.2, widthM: 1.0, depthM: 1.0 }];
  // 9001 路径在 y=0，距障碍边界 0.7m：默认半径 hypot(0.9,0.8)/2 ≈ 0.602m (通过)，1.2×1.2 半径 ≈ 0.849m (违规)
  const obDef = editorMod.computeObstacleViolations({ ...closeParallelShow, paths: [closeParallelShow.paths[0]] }, obs);
  const obWide = editorMod.computeObstacleViolations({ ...closeParallelShow, paths: [closeParallelShow.paths[0]] }, obs, wideMap);
  ok(
    'footprintsByRobot 驱动静态障碍净空检测',
    obDef.length === 0 && obWide.length === 1,
    `default=${obDef.length}, wide=${obWide.length}`,
  );
}

// buildGoHomePaths 纯函数断言
{
  const targetShow = {
    id: 'target',
    durationShowUs: 20_000_000,
    paths: [
      {
        robot: 9001,
        waypoints: [
          { xM: -4.0, yM: -1.5, headingRad: 0, tShowUs: 0 },
          { xM: 4.0, yM: -1.5, headingRad: 0, tShowUs: 20_000_000 },
        ],
      },
      {
        robot: 9002,
        waypoints: [
          { xM: -4.0, yM: 1.5, headingRad: Math.PI / 2, tShowUs: 0 },
          { xM: 4.0, yM: 1.5, headingRad: 0, tShowUs: 20_000_000 },
        ],
      },
    ],
  };

  // a) 正常低速安全回位
  const safePlan = editorMod.buildGoHomePaths(
    targetShow,
    new Map([
      [9001, { xM: 0.0, yM: -1.5, headingRad: 0 }],
      [9002, { xM: -1.0, yM: 1.5, headingRad: 0 }],
    ]),
    { speedMps: 0.5, geofence: { widthM: 10.5, depthM: 6.5 } },
  );
  ok(
    'buildGoHomePaths 正常平行回位：safe=true、低速 8s 时长且首尾精确对齐当前位姿→起点',
    safePlan.safe &&
      approx(safePlan.durationS, 8.0, 1e-4) &&
      approx(safePlan.distancesByRobot.get(9001), 4.0, 1e-6) &&
      approx(safePlan.show.paths[0].waypoints[0].xM, 0.0) &&
      approx(safePlan.show.paths[0].waypoints[1].xM, -4.0) &&
      approx(safePlan.show.paths[1].waypoints[1].headingRad, Math.PI / 2),
    `durationS=${safePlan.durationS}`,
  );

  // b) 两机交叉互换位置 → fail-closed 检出碰撞
  const crossPlan = editorMod.buildGoHomePaths(targetShow, [
    { robot: 9001, xM: 0.0, yM: 1.5, headingRad: 0 },
    { robot: 9002, xM: 0.0, yM: -1.5, headingRad: 0 },
  ]);
  ok('buildGoHomePaths 交叉回位 fail-closed 返回 safe=false 与违规对', !crossPlan.safe && crossPlan.violations.length === 1);

  // c) 静态障碍阻挡回位路径 → fail-closed
  const blockedPlan = editorMod.buildGoHomePaths(
    targetShow,
    [
      { robot: 9001, xM: 0.0, yM: -1.5, headingRad: 0 },
      { robot: 9002, xM: -1.0, yM: 1.5, headingRad: 0 },
    ],
    { obstacles: [{ id: 'prop', xM: -2.0, yM: -1.5, widthM: 1.0, depthM: 1.0 }] },
  );
  ok('buildGoHomePaths 遇障碍阻挡返回 safe=false 与 obstacleViolations', !blockedPlan.safe && blockedPlan.obstacleViolations.length === 1);

  // d) 越出地理围栏 → fail-closed
  const oobPlan = editorMod.buildGoHomePaths(
    targetShow,
    [{ robot: 9001, xM: 6.2, yM: -1.5, headingRad: 0 }],
    { geofence: { widthM: 10.5, depthM: 6.5 } },
  );
  ok('buildGoHomePaths 越出围栏返回 safe=false 与 geofenceViolations', !oobPlan.safe && oobPlan.geofenceViolations.length === 1);
}

// ============================================================
// 4. FieldBackdrop：零撞字布局与无硬编码中文
// ============================================================
console.log('\n== 4. FieldBackdrop 网格布局与去硬编码中文测试 ==');

{
  let zeroOverlapAll = true;
  let zeroChineseDefault = true;
  for (const [w, d] of [[12, 8], [16.541, 8.069], [8, 6]]) {
    for (const unit of ['m', 'ft', 'in']) {
      const layout = fieldMod.computeFieldGridLayout(w, d, unit);
      if (/[\u4e00-\u9fff]/.test(layout.scaleNote.text)) zeroChineseDefault = false;
      // 校验 scaleNote（顶部外缘 y < -d/2）与所有底边主刻度（y > d/2）垂直完全分离且与左边刻度水平分离
      for (const bt of layout.bottomTicks) {
        if (Math.abs(layout.scaleNote.y - bt.y) < 1.0) zeroOverlapAll = false;
      }
      for (const lt of layout.leftTicks) {
        if (Math.abs(layout.scaleNote.y - lt.y) < 0.35 && Math.abs(layout.scaleNote.x - lt.x) < 2.0) {
          zeroOverlapAll = false;
        }
      }
    }
  }
  const customLayout = fieldMod.computeFieldGridLayout(12, 8, 'm', '1 格 = 1 m');
  const backdropSrc = readFileSync(join(SRC_DIR, 'FieldBackdrop.tsx'), 'utf8');
  ok('全部场地尺寸（12×8 / 16.54×8.07 / 8×6）与 m/ft/in 单位下比例尺与主刻度零重叠', zeroOverlapAll);
  ok(
    'FieldGrid 默认输出无硬编码中文且支持可选 gridScaleLabel 覆盖',
    zeroChineseDefault && customLayout.scaleNote.text === '1 格 = 1 m' && !backdropSrc.includes('1 格 ='),
  );
}

// ============================================================
// 5. ShowTimeline 紧凑布局预算与 showTimeline.css ADR-0022 样式卫生
// ============================================================
console.log('\n== 5. ShowTimeline 布局预算与 ADR-0022 样式卫生测试 ==');

{
  const m6 = timelineMod.computeTimelineLayoutMetrics(6, false, false);
  const m6av = timelineMod.computeTimelineLayoutMetrics(6, true, true);
  // 含 16px 标尺 + 16px 容器上下内边距，均须严守 <= 170px（1100×820 视口防塌陷）
  ok(
    'ShowTimeline 6 机纯路径与 6 机含音视频总高度均控制在 170px 内',
    m6.totalTracksHeightPx + 32 <= 170 && m6av.totalTracksHeightPx + 32 <= 170,
    `6bot=${m6.totalTracksHeightPx + 32}px, 6bot+AV=${m6av.totalTracksHeightPx + 32}px`,
  );

  const cssSrc = readFileSync(join(SRC_DIR, 'showTimeline.css'), 'utf8');
  const cssNoComments = cssSrc.replace(/\/\*[\s\S]*?\*\//g, '');
  const hasHex = /#[0-9a-fA-F]{3,8}\b/.test(cssNoComments);
  const hasRgbHsl = /\b(?:rgba?|hsla?)\s*\(/i.test(cssNoComments);
  const hasPhysicalLR =
    /\b(?:margin-left|margin-right|padding-left|padding-right|border-left|border-right)\s*:/i.test(cssNoComments) ||
    /(?:^|[;\s{])(?:left|right)\s*:/im.test(cssNoComments) ||
    /\btext-align\s*:\s*(?:left|right)\b/i.test(cssNoComments);
  ok(
    'showTimeline.css 严守 ADR-0022：零 #hex/rgb/hsl 色值、零物理 left/right 属性',
    !hasHex && !hasRgbHsl && !hasPhysicalLR,
    `hex=${hasHex}, rgb/hsl=${hasRgbHsl}, physicalLR=${hasPhysicalLR}`,
  );
}

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
