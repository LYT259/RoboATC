/**
 * Stage3D —— 3D 全场监控视图（ADR-0006 优先级二;Phase 3 模型管线 + 舞台四区/巡边/冲突/状态光环叠加）。
 *
 * 几何体与叠加层：
 *  - 场地 = FieldMap 驱动（ADR-0008 §8.8）:尺寸/底图纹理/AprilTag 立柱标记
 *  - 舞台四区多边形贴地半透明色块（表演/互动/进退场/安全）+ 轮廓线：
 *    显式递增高度差（0.006 / 0.009 / 0.012 / 0.015 m）+ depthWrite: false + 低 alpha，防 z-fighting
 *  - 动态巡边路径（虚线/实线）+ 巡边完成进度高亮（0.024 / 0.028 m）
 *  - 冲突预测点告警光环与双车连线（0.033 / 0.036 m）
 *  - 处于 yield_hold / single_stop_locked / estop_locked 的机器人 3D 状态光环（0.040 / 0.043 m）
 *  - 机器人 = 按真实含保险杠外廓缩放的 Swerve 占位底盘 + turret/shooter/intake/arm 机构联动 + 轨迹尾巴（0.020 m）
 *
 * 坐标系：field-model 世界坐标（+x 右/+y 向观众/原点场地中心）→ three.js x→x、y→z；
 * 机器人局部机构姿态遵循 WPILib / AdvantageScope Z-up 右手系（+x 前/+y 左/+z 上）→ three.js 局部（x→x、z→y、-y→z）。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Canvas, useThree, useFrame } from '@react-three/fiber';
import { OrbitControls as ThreeOrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import * as THREE from 'three';
import {
  DEFAULT_FIELD_MAP,
  stageGeofence,
  DEFAULT_FOOTPRINT,
  yawFromQuat,
  type FieldMap,
  type RobotFootprint,
} from '@roboatc/field-model';
import type {
  MechComponentPose,
  RobotId,
  RobotMotionDirective,
  RobotYieldMode,
  StageZoneConfig,
} from '@roboatc/show-protocol';
import {
  STAGE3D_LAYER_Y,
  buildCircleOutlinePoints3D,
  buildConflictHalos3D,
  buildPerimeterOverlay3D,
  buildRobotStatusHalos3D,
  buildStageZoneMeshes3D,
  disposeThreeResources,
  type DisposableResource,
  type Robot3DStatusHaloKind,
  type Robot3DStatusLike,
  type Stage3DConflictInput,
  type Stage3DPerimeterOverlayInput,
} from './stage3dOverlays';

export type {
  Robot3DStatusHaloKind,
  Robot3DStatusLike,
  Stage3DConflictInput,
  Stage3DPerimeterOverlayInput,
};

export interface Robot3DData {
  robot: RobotId;
  xM: number;
  yM: number;
  headingRad: number;
  trail: Array<{ x: number; y: number }>;
  /** 可选：运行时调度指令（yield_hold / single_stop_locked / estop_locked 等） */
  motionDirective?: RobotMotionDirective;
  /** 可选：让行状态模式（yielding_stopped / single_stopped / estop_latched 等） */
  yieldMode?: RobotYieldMode | null;
  /** 可选：显式指定 3D 状态光环类型（高优先级） */
  statusHalo?: Robot3DStatusHaloKind | null;
  /** 可选：含保险杠真实外廓尺寸（米），用于按精确底盘与外接圆绘制机身与状态光环 */
  footprint?: RobotFootprint;
}

export type CameraPreset = 'overview' | 'side' | 'follow';

export interface Stage3DProps {
  robots: Robot3DData[];
  map?: FieldMap;
  /** 各机组件姿态（mech 遥测;turret/shooter/intake/arm 联动渲染） */
  componentPoses?: Map<number, MechComponentPose[]>;
  cameraPreset?: CameraPreset;
  /** 跟踪机位的目标机器人（cameraPreset='follow' 时生效） */
  followRobot?: RobotId;
  /** 主题(§10.4-9):场景地面/网格/四区/光环/名牌取色联动 */
  dark?: boolean;
  /** 可选：舞台四区多边形配置（未传时自动读取 map.stageZones；传 null 显式关闭） */
  stageZones?: StageZoneConfig | null;
  /** 可选：是否显示舞台四区贴地色块与轮廓线（默认 true） */
  showStageZones?: boolean;
  /** 可选：动态巡边路径（虚线/实线）与完成进度高亮 */
  perimeterOverlay?: Stage3DPerimeterOverlayInput | null;
  /** 可选：冲突预测点告警光环列表 */
  conflicts?: readonly Stage3DConflictInput[] | null;
  /** 可选：各机器人状态光环映射（yield_hold / single_stop_locked / estop_locked） */
  robotStatuses?: ReadonlyMap<RobotId, Robot3DStatusLike> | Record<number, Robot3DStatusLike> | null;
}

const ROBOT_COLORS = ['#ff7b72', '#ffa657', '#f2cc60', '#7ee787', '#79c0ff', '#d2a8ff'] as const;
const ROBOT_COLORS_LIGHT = ['#c9372c', '#a05e14', '#8f7500', '#1c7a33', '#1059b8', '#6b3fc4'] as const;

/**
 * WPILib / AdvantageScope Z-up 四元数 → 绕竖轴偏航角（弧度，逆时针为正）。
 * 复用 `@roboatc/field-model` 的 `yawFromQuat` 约定：对 `quatFromYawZ(θ)` 精确还原 `θ`，
 * 修正旧版 `yawFromQuatY` 在 Z-up 四元数下分子恒为 0 导致炮塔不转的缺陷。
 */
export function yawFromQuatZ(c: Pick<MechComponentPose, 'qx' | 'qy' | 'qz' | 'qw'>): number {
  const { qx, qy, qz, qw } = c;
  if (!Number.isFinite(qx) || !Number.isFinite(qy) || !Number.isFinite(qz) || !Number.isFinite(qw)) {
    return 0;
  }
  const norm = Math.hypot(qx, qy, qz, qw);
  if (norm < 1e-9) return 0;
  return yawFromQuat(qx / norm, qy / norm, qz / norm, qw / norm);
}

/**
 * 将 WPILib / AdvantageScope Z-up 右手系（+x 前/+y 左/+z 上）四元数精确映射至
 * Three.js 局部右手系（+X=x, +Y=z, +Z=-y，行列式 +1 的正交基变换）：
 * `(qx, qy, qz, qw) -> (qx, qz, -qy, qw)`（归一化并容错非有限值）。
 */
export function wpilibQuatToThreeQuat(
  c: Pick<MechComponentPose, 'qx' | 'qy' | 'qz' | 'qw'>,
): [number, number, number, number] {
  const { qx, qy, qz, qw } = c;
  if (!Number.isFinite(qx) || !Number.isFinite(qy) || !Number.isFinite(qz) || !Number.isFinite(qw)) {
    return [0, 0, 0, 1];
  }
  const norm = Math.hypot(qx, qy, qz, qw);
  if (norm < 1e-9) return [0, 0, 0, 1];
  return [qx / norm, qz / norm, -qy / norm, qw / norm];
}

/** 解析机器人真实含保险杠外廓尺寸（米），无效或缺失时安全回退 DEFAULT_FOOTPRINT */
export function resolveRobotDimensions(footprint?: RobotFootprint | null): { lengthM: number; widthM: number } {
  const lengthM =
    footprint && Number.isFinite(footprint.lengthM) && footprint.lengthM >= 0.25 && footprint.lengthM <= 3.0
      ? footprint.lengthM
      : DEFAULT_FOOTPRINT.lengthM;
  const widthM =
    footprint && Number.isFinite(footprint.widthM) && footprint.widthM >= 0.25 && footprint.widthM <= 3.0
      ? footprint.widthM
      : DEFAULT_FOOTPRINT.widthM;
  return { lengthM, widthM };
}

/**
 * FRC SDS Swerve MK5 式底盘占位模型（按真实外廓缩放）+ 4 组机构占位网格联动。
 * 结构:框架(底盘梁) + 4 个 swerve 模块 + 上层板 + 保险杠色带 + turret / shooter / intake / arm。
 */
function RobotBox({ data, comps, color }: {
  data: Robot3DData;
  index: number;
  comps?: MechComponentPose[] | null;
  /** 机器人区分色（§3d:默认模型要一眼认出是机器人——上层板按机色着色,远看不再灰团） */
  color?: string;
}): JSX.Element {
  const rotY = -data.headingRad;
  const { lengthM: L, widthM: W } = resolveRobotDimensions(data.footprint);
  const fw = W / 2;
  const fl = L / 2;
  const wheelR = 0.055;
  const swerveX = Math.max(0.06, fl - 0.12);
  const swerveZ = Math.max(0.06, fw - 0.10);

  // 机构组件姿态（componentPoses: turret / shooter / intake / arm）
  const turret = comps?.find((c) => c.name === 'turret');
  const shooter = comps?.find((c) => c.name === 'shooter');
  const intake = comps?.find((c) => c.name === 'intake');
  const arm = comps?.find((c) => c.name === 'arm');

  const turretNode = turret ? (
    <group
      name="mech-turret"
      position={[turret.xM, turret.zM, -turret.yM]}
      rotation={[0, yawFromQuatZ(turret), 0]}
    >
      <mesh position={[0, 0.08, 0]}>
        <cylinderGeometry args={[0.065, 0.085, 0.16, 12]} />
        <meshStandardMaterial color="#8a8a90" metalness={0.35} roughness={0.5} />
      </mesh>
      <mesh position={[0.13, 0.13, 0]} rotation={[0, 0, -Math.PI / 2]}>
        <cylinderGeometry args={[0.028, 0.028, 0.26, 10]} />
        <meshStandardMaterial color="#b0b0b6" metalness={0.45} roughness={0.4} />
      </mesh>
      <mesh position={[0.16, 0.17, 0]}>
        <boxGeometry args={[0.10, 0.02, 0.035]} />
        <meshStandardMaterial color={color ?? '#79c0ff'} roughness={0.45} />
      </mesh>
    </group>
  ) : null;

  const shooterNode = shooter ? (
    <group
      name="mech-shooter"
      position={[shooter.xM, shooter.zM, -shooter.yM]}
      quaternion={wpilibQuatToThreeQuat(shooter)}
    >
      {/* 发射机构壳体 + 仰角导轨 + 双飞轮占位 */}
      <mesh position={[0.06, 0, 0]}>
        <boxGeometry args={[0.24, 0.08, 0.16]} />
        <meshStandardMaterial color="#686870" metalness={0.5} roughness={0.4} />
      </mesh>
      <mesh position={[0.16, 0.02, 0]}>
        <boxGeometry args={[0.12, 0.03, 0.11]} />
        <meshStandardMaterial color={color ?? '#ffa657'} roughness={0.45} />
      </mesh>
      {([-0.065, 0.065] as const).map((zOff, i) => (
        <mesh key={`fw-${i}`} position={[0.08, 0.01, zOff]} rotation={[Math.PI / 2, 0, 0]}>
          <cylinderGeometry args={[0.042, 0.042, 0.024, 12]} />
          <meshStandardMaterial color="#3c3c42" metalness={0.6} roughness={0.35} />
        </mesh>
      ))}
    </group>
  ) : null;

  const intakeNode = intake ? (
    <group
      name="mech-intake"
      position={[intake.xM, intake.zM, -intake.yM]}
      quaternion={wpilibQuatToThreeQuat(intake)}
    >
      {/* 吸球展开双侧臂 + 横向滚筒 */}
      {([-W * 0.30, W * 0.30] as const).map((zOff, i) => (
        <mesh key={`intake-arm-${i}`} position={[0.09, 0, zOff]}>
          <boxGeometry args={[0.22, 0.03, 0.026]} />
          <meshStandardMaterial color="#7a7a82" metalness={0.45} roughness={0.5} />
        </mesh>
      ))}
      <mesh position={[0.18, 0, 0]} rotation={[Math.PI / 2, 0, 0]}>
        <cylinderGeometry args={[0.034, 0.034, W * 0.64, 12]} />
        <meshStandardMaterial color={color ?? '#7ee787'} roughness={0.55} />
      </mesh>
    </group>
  ) : null;

  const armNode = arm ? (
    <group
      name="mech-arm"
      position={[arm.xM, arm.zM, -arm.yM]}
      quaternion={wpilibQuatToThreeQuat(arm)}
    >
      {/* 机械臂肩关节 + 主臂杆 + 末端执行器占位 */}
      <mesh rotation={[Math.PI / 2, 0, 0]}>
        <cylinderGeometry args={[0.042, 0.042, 0.09, 10]} />
        <meshStandardMaterial color="#5c5c64" metalness={0.5} roughness={0.45} />
      </mesh>
      <mesh position={[0.21, 0, 0]}>
        <boxGeometry args={[0.42, 0.044, 0.044]} />
        <meshStandardMaterial color="#a4a4ac" metalness={0.45} roughness={0.4} />
      </mesh>
      <mesh position={[0.42, 0, 0]}>
        <boxGeometry args={[0.075, 0.068, 0.09]} />
        <meshStandardMaterial color={color ?? '#d2a8ff'} roughness={0.45} />
      </mesh>
    </group>
  ) : null;

  return (
    <group position={[data.xM, 0, data.yM]} rotation={[0, rotY, 0]}>
      {/* 上层板（薄板,略小于底盘——暴露框架结构;按机器人区分色着色） */}
      <mesh position={[0, 0.12, 0]} castShadow>
        <boxGeometry args={[L * 0.85, 0.02, W * 0.85]} />
        <meshStandardMaterial color={color ?? '#7a7a7a'} roughness={0.5} metalness={0.3} />
      </mesh>
      {/* 保险杠色带（上层板四周薄沿——按真实 footprint 长度与宽度缩放） */}
      <mesh position={[0, 0.105, 0]}>
        <boxGeometry args={[L * 0.98, 0.045, W * 0.98]} />
        <meshStandardMaterial color={color ?? '#7a7a7a'} roughness={0.6} />
      </mesh>
      {/* 底盘框架梁（2 根纵梁 + 2 根横梁,暴露式结构） */}
      {[fw * 0.7, -fw * 0.7].map((zOff, i) => (
        <mesh key={`rail-${i}`} position={[0, 0.05, zOff]}>
          <boxGeometry args={[L, 0.03, 0.04]} />
          <meshStandardMaterial color="#6a6a6a" metalness={0.5} roughness={0.5} />
        </mesh>
      ))}
      {[fl * 0.6, -fl * 0.6].map((xOff, i) => (
        <mesh key={`cross-${i}`} position={[xOff, 0.05, 0]}>
          <boxGeometry args={[0.04, 0.03, W * 0.7]} />
          <meshStandardMaterial color="#6a6a6a" metalness={0.5} roughness={0.5} />
        </mesh>
      ))}
      {/* 4 个 Swerve 模块（角上;各含转向圆柱 + 驱动轮） */}
      {([[swerveX, swerveZ], [swerveX, -swerveZ], [-swerveX, swerveZ], [-swerveX, -swerveZ]] as Array<[number, number]>).map(([mx, mz], i) => (
        <group key={`swerve-${i}`} position={[mx, 0, mz]}>
          {/* 模块转向体 */}
          <mesh position={[0, 0.04, 0]}>
            <cylinderGeometry args={[0.05, 0.06, 0.09, 6]} />
            <meshStandardMaterial color="#555555" metalness={0.4} />
          </mesh>
          {/* 驱动轮（圆盘,沿模块朝向） */}
          <mesh position={[0, wheelR, 0]} rotation={[0, 0, Math.PI / 2]}>
            <cylinderGeometry args={[wheelR, wheelR, 0.035, 12]} />
            <meshStandardMaterial color="#333333" roughness={0.9} />
          </mesh>
        </group>
      ))}
      {turretNode}
      {shooterNode}
      {intakeNode}
      {armNode}
    </group>
  );
}

function TrailLine({ points, color }: { points: Array<{ x: number; y: number }>; color: string }): JSX.Element | null {
  const bundle = useMemo(() => {
    if (points.length < 2) return null;
    const verts = new Float32Array(points.length * 3);
    points.forEach((p, i) => {
      verts[i * 3] = p.x;
      verts[i * 3 + 1] = STAGE3D_LAYER_Y.trail;
      verts[i * 3 + 2] = p.y;
    });
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(verts, 3));
    const mat = new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.4, depthWrite: false });
    const line = new THREE.Line(geom, mat);
    line.renderOrder = 19;
    return { line, disposables: [geom, mat] as DisposableResource[] };
  }, [points, color]);

  useEffect(() => {
    return () => {
      if (bundle) disposeThreeResources(bundle.disposables);
    };
  }, [bundle]);

  if (!bundle) return null;
  return <primitive object={bundle.line} />;
}

/** 地理围栏线框（useMemo + dispose 避免每次渲染泄漏 BoxGeometry） */
function GeofenceWireframe({ widthM, depthM }: { widthM: number; depthM: number }): JSX.Element {
  const bundle = useMemo(() => {
    const box = new THREE.BoxGeometry(widthM, 0.001, depthM);
    const edges = new THREE.EdgesGeometry(box);
    box.dispose();
    const mat = new THREE.LineBasicMaterial({
      color: '#f2cc60',
      transparent: true,
      opacity: 0.55,
      depthWrite: false,
    });
    const lines = new THREE.LineSegments(edges, mat);
    lines.position.set(0, STAGE3D_LAYER_Y.geofence, 0);
    lines.renderOrder = 26;
    return { lines, disposables: [edges, mat] as DisposableResource[] };
  }, [widthM, depthM]);

  useEffect(() => {
    return () => {
      disposeThreeResources(bundle.disposables);
    };
  }, [bundle]);

  return <primitive object={bundle.lines} />;
}

/** 舞台四区多边形贴地半透明色块 + 轮廓线（显式高度差 + depthWrite:false + 低 alpha + 严格 dispose） */
function StageZonesLayer3D({
  stageZones,
  dark,
}: {
  stageZones: StageZoneConfig | null | undefined;
  dark: boolean;
}): JSX.Element | null {
  const bundle = useMemo(() => {
    const { meshes } = buildStageZoneMeshes3D(stageZones, dark);
    if (meshes.length === 0) return null;

    const disposables: DisposableResource[] = [];
    const fillObjects: Array<{ key: string; mesh: THREE.Mesh }> = [];
    const outlineObjects: Array<{ key: string; line: THREE.Line }> = [];

    for (const item of meshes) {
      const fillGeo = new THREE.BufferGeometry();
      fillGeo.setAttribute('position', new THREE.BufferAttribute(item.positions, 3));
      fillGeo.setAttribute('normal', new THREE.BufferAttribute(item.normals, 3));
      fillGeo.computeBoundingSphere();

      const fillMat = new THREE.MeshBasicMaterial({
        color: item.style.fillColor,
        transparent: true,
        opacity: item.style.fillOpacity,
        depthWrite: false,
        side: THREE.DoubleSide,
      });

      const fillMesh = new THREE.Mesh(fillGeo, fillMat);
      fillMesh.renderOrder = item.style.renderOrderFill;
      fillObjects.push({ key: `fill-${item.id}`, mesh: fillMesh });
      disposables.push(fillGeo, fillMat);

      const outlineMat = new THREE.LineBasicMaterial({
        color: item.style.outlineColor,
        transparent: true,
        opacity: item.style.outlineOpacity,
        depthWrite: false,
      });
      disposables.push(outlineMat);

      item.outlineLoops.forEach((loopVerts, idx) => {
        const lineGeo = new THREE.BufferGeometry();
        lineGeo.setAttribute('position', new THREE.BufferAttribute(loopVerts, 3));
        lineGeo.computeBoundingSphere();
        const lineObj = new THREE.Line(lineGeo, outlineMat);
        lineObj.renderOrder = item.style.renderOrderOutline;
        outlineObjects.push({ key: `outline-${item.id}-${idx}`, line: lineObj });
        disposables.push(lineGeo);
      });
    }

    return { fillObjects, outlineObjects, disposables };
  }, [stageZones, dark]);

  useEffect(() => {
    return () => {
      if (bundle) disposeThreeResources(bundle.disposables);
    };
  }, [bundle]);

  if (!bundle) return null;
  return (
    <group name="stage3d-zones-layer">
      {bundle.fillObjects.map((item) => (
        <primitive key={item.key} object={item.mesh} />
      ))}
      {bundle.outlineObjects.map((item) => (
        <primitive key={item.key} object={item.line} />
      ))}
    </group>
  );
}

/** 动态巡边路径（虚线/实线）与完成进度高亮（显式高度差 + 严格 dispose） */
function PerimeterOverlayLayer3D({
  perimeterOverlay,
  dark,
}: {
  perimeterOverlay: Stage3DPerimeterOverlayInput | null | undefined;
  dark: boolean;
}): JSX.Element | null {
  const bundle = useMemo(() => {
    const data = buildPerimeterOverlay3D(perimeterOverlay, dark);
    if (!data) return null;

    const disposables: DisposableResource[] = [];

    const baseGeo = new THREE.BufferGeometry();
    baseGeo.setAttribute('position', new THREE.BufferAttribute(data.basePositions, 3));
    baseGeo.setAttribute('lineDistance', new THREE.BufferAttribute(data.baseLineDistances, 1));
    baseGeo.computeBoundingSphere();

    const baseMat = data.dashed
      ? new THREE.LineDashedMaterial({
          color: data.baseColor,
          transparent: true,
          opacity: data.baseOpacity,
          depthWrite: false,
          dashSize: 0.24,
          gapSize: 0.14,
        })
      : new THREE.LineBasicMaterial({
          color: data.baseColor,
          transparent: true,
          opacity: data.baseOpacity,
          depthWrite: false,
        });

    const baseLine = new THREE.Line(baseGeo, baseMat);
    baseLine.renderOrder = data.renderOrderBase;
    disposables.push(baseGeo, baseMat);

    let progressLine: THREE.Line | null = null;
    if (data.progressPositions) {
      const progGeo = new THREE.BufferGeometry();
      progGeo.setAttribute('position', new THREE.BufferAttribute(data.progressPositions, 3));
      progGeo.computeBoundingSphere();
      const progMat = new THREE.LineBasicMaterial({
        color: data.progressColor,
        transparent: true,
        opacity: data.progressOpacity,
        depthWrite: false,
      });
      progressLine = new THREE.Line(progGeo, progMat);
      progressLine.renderOrder = data.renderOrderProgress;
      disposables.push(progGeo, progMat);
    }

    let headMesh: THREE.Mesh | null = null;
    if (data.progressHeadPoint && data.progressRatio > 0 && data.progressRatio < 1) {
      const headGeo = new THREE.RingGeometry(0.08, 0.17, 24);
      headGeo.rotateX(-Math.PI / 2);
      const headMat = new THREE.MeshBasicMaterial({
        color: data.progressColor,
        transparent: true,
        opacity: 0.88,
        depthWrite: false,
        side: THREE.DoubleSide,
      });
      headMesh = new THREE.Mesh(headGeo, headMat);
      headMesh.position.set(
        data.progressHeadPoint[0],
        data.progressHeadPoint[1] + 0.0005,
        data.progressHeadPoint[2],
      );
      headMesh.renderOrder = data.renderOrderProgress + 1;
      disposables.push(headGeo, headMat);
    }

    return { baseLine, progressLine, headMesh, disposables };
  }, [perimeterOverlay, dark]);

  useEffect(() => {
    return () => {
      if (bundle) disposeThreeResources(bundle.disposables);
    };
  }, [bundle]);

  if (!bundle) return null;
  return (
    <group name="stage3d-perimeter-layer">
      <primitive object={bundle.baseLine} />
      {bundle.progressLine && <primitive object={bundle.progressLine} />}
      {bundle.headMesh && <primitive object={bundle.headMesh} />}
    </group>
  );
}

/** 冲突预测点 3D 告警光环、十字准星、停让点与双车连线 */
function ConflictHalosLayer3D({
  conflicts,
  robots,
  dark,
}: {
  conflicts: readonly Stage3DConflictInput[] | null | undefined;
  robots: readonly Robot3DData[];
  dark: boolean;
}): JSX.Element | null {
  const bundle = useMemo(() => {
    const halos = buildConflictHalos3D(conflicts, robots, dark);
    if (halos.length === 0) return null;

    const disposables: DisposableResource[] = [];
    const objects: Array<{ key: string; obj: THREE.Object3D }> = [];
    const pulseTargets: Array<{ mat: THREE.MeshBasicMaterial; baseOpacity: number; pulseHz: number }> = [];

    for (const h of halos) {
      const [cx, cy, cz] = h.center;

      const ringGeo = new THREE.RingGeometry(h.innerRadiusM, h.outerRadiusM, 48);
      ringGeo.rotateX(-Math.PI / 2);
      const fillMat = new THREE.MeshBasicMaterial({
        color: h.fillColor,
        transparent: true,
        opacity: h.fillOpacity,
        depthWrite: false,
        side: THREE.DoubleSide,
      });
      const ringMesh = new THREE.Mesh(ringGeo, fillMat);
      ringMesh.position.set(cx, cy, cz);
      ringMesh.renderOrder = h.renderOrderFill;
      objects.push({ key: `c-ring-${h.conflictId}`, obj: ringMesh });
      pulseTargets.push({ mat: fillMat, baseOpacity: h.fillOpacity, pulseHz: h.pulseHz });
      disposables.push(ringGeo, fillMat);

      const coreGeo = new THREE.CircleGeometry(h.coreRadiusM, 32);
      coreGeo.rotateX(-Math.PI / 2);
      const coreMat = new THREE.MeshBasicMaterial({
        color: h.fillColor,
        transparent: true,
        opacity: Math.min(0.32, h.fillOpacity + 0.06),
        depthWrite: false,
        side: THREE.DoubleSide,
      });
      const coreMesh = new THREE.Mesh(coreGeo, coreMat);
      coreMesh.position.set(cx, cy, cz);
      coreMesh.renderOrder = h.renderOrderFill;
      objects.push({ key: `c-core-${h.conflictId}`, obj: coreMesh });
      disposables.push(coreGeo, coreMat);

      const outlineMat = new THREE.LineBasicMaterial({
        color: h.outlineColor,
        transparent: true,
        opacity: h.outlineOpacity,
        depthWrite: false,
      });
      disposables.push(outlineMat);

      const outlineGeo = new THREE.BufferGeometry();
      outlineGeo.setAttribute(
        'position',
        new THREE.BufferAttribute(buildCircleOutlinePoints3D(cx, cz, h.outerRadiusM, h.outlineY, 48), 3),
      );
      const outlineLine = new THREE.Line(outlineGeo, outlineMat);
      outlineLine.renderOrder = h.renderOrderOutline;
      objects.push({ key: `c-out-${h.conflictId}`, obj: outlineLine });
      disposables.push(outlineGeo);

      const crossGeo = new THREE.BufferGeometry();
      crossGeo.setAttribute('position', new THREE.BufferAttribute(h.crosshairSegments, 3));
      const crossLines = new THREE.LineSegments(crossGeo, outlineMat);
      crossLines.renderOrder = h.renderOrderOutline;
      objects.push({ key: `c-cross-${h.conflictId}`, obj: crossLines });
      disposables.push(crossGeo);

      if (h.linkSegments.length > 0) {
        const linkMat = new THREE.LineDashedMaterial({
          color: h.outlineColor,
          transparent: true,
          opacity: 0.78,
          depthWrite: false,
          dashSize: 0.18,
          gapSize: 0.12,
        });
        disposables.push(linkMat);
        h.linkSegments.forEach((seg, idx) => {
          const segGeo = new THREE.BufferGeometry();
          segGeo.setAttribute('position', new THREE.BufferAttribute(seg, 3));
          const segLine = new THREE.Line(segGeo, linkMat);
          segLine.computeLineDistances();
          segLine.renderOrder = h.renderOrderOutline;
          objects.push({ key: `c-link-${h.conflictId}-${idx}`, obj: segLine });
          disposables.push(segGeo);
        });
      }

      if (h.holdPoints.length > 0) {
        const holdGeo = new THREE.CircleGeometry(0.11, 16);
        holdGeo.rotateX(-Math.PI / 2);
        const holdMat = new THREE.MeshBasicMaterial({
          color: h.outlineColor,
          transparent: true,
          opacity: 0.85,
          depthWrite: false,
          side: THREE.DoubleSide,
        });
        disposables.push(holdGeo, holdMat);
        h.holdPoints.forEach((hp, idx) => {
          const hpMesh = new THREE.Mesh(holdGeo, holdMat);
          hpMesh.position.set(hp[0], hp[1], hp[2]);
          hpMesh.renderOrder = h.renderOrderOutline;
          objects.push({ key: `c-hold-${h.conflictId}-${idx}`, obj: hpMesh });
        });
      }
    }

    return { objects, pulseTargets, disposables };
  }, [conflicts, robots, dark]);

  useFrame(({ clock }) => {
    if (!bundle) return;
    const t = clock.getElapsedTime();
    for (const target of bundle.pulseTargets) {
      const wave = 0.5 + 0.5 * Math.sin(t * Math.PI * 2 * target.pulseHz);
      target.mat.opacity = Math.min(0.35, target.baseOpacity * (0.72 + 0.52 * wave));
    }
  });

  useEffect(() => {
    return () => {
      if (bundle) disposeThreeResources(bundle.disposables);
    };
  }, [bundle]);

  if (!bundle) return null;
  return (
    <group name="stage3d-conflict-halos-layer">
      {bundle.objects.map((item) => (
        <primitive key={item.key} object={item.obj} />
      ))}
    </group>
  );
}

/** 处于 yield_hold / single_stop_locked / estop_locked 机器人的 3D 状态光环 */
function RobotStatusHalosLayer3D({
  robots,
  robotStatuses,
  dark,
}: {
  robots: readonly Robot3DData[];
  robotStatuses?: ReadonlyMap<RobotId, Robot3DStatusLike> | Record<number, Robot3DStatusLike> | null;
  dark: boolean;
}): JSX.Element | null {
  const bundle = useMemo(() => {
    const halos = buildRobotStatusHalos3D(robots, robotStatuses, dark);
    if (halos.length === 0) return null;

    const disposables: DisposableResource[] = [];
    const objects: Array<{ key: string; obj: THREE.Object3D }> = [];
    const pulseTargets: Array<{ mat: THREE.MeshBasicMaterial; baseOpacity: number; pulseHz: number }> = [];

    for (const h of halos) {
      const [cx, cy, cz] = h.center;

      const ringGeo = new THREE.RingGeometry(h.innerRadiusM, h.outerRadiusM, 48);
      ringGeo.rotateX(-Math.PI / 2);
      const fillMat = new THREE.MeshBasicMaterial({
        color: h.fillColor,
        transparent: true,
        opacity: h.fillOpacity,
        depthWrite: false,
        side: THREE.DoubleSide,
      });
      const ringMesh = new THREE.Mesh(ringGeo, fillMat);
      ringMesh.position.set(cx, cy, cz);
      ringMesh.renderOrder = h.renderOrderFill;
      objects.push({ key: `rs-ring-${h.robot}`, obj: ringMesh });
      pulseTargets.push({ mat: fillMat, baseOpacity: h.fillOpacity, pulseHz: h.pulseHz });
      disposables.push(ringGeo, fillMat);

      const outlineMat = new THREE.LineBasicMaterial({
        color: h.outlineColor,
        transparent: true,
        opacity: h.outlineOpacity,
        depthWrite: false,
      });
      disposables.push(outlineMat);

      const outerGeo = new THREE.BufferGeometry();
      outerGeo.setAttribute(
        'position',
        new THREE.BufferAttribute(buildCircleOutlinePoints3D(cx, cz, h.outerRadiusM, h.outlineY, 48), 3),
      );
      const outerLine = new THREE.Line(outerGeo, outlineMat);
      outerLine.renderOrder = h.renderOrderOutline;
      objects.push({ key: `rs-out-${h.robot}`, obj: outerLine });
      disposables.push(outerGeo);

      if (h.doubleRing) {
        const innerGeo = new THREE.BufferGeometry();
        innerGeo.setAttribute(
          'position',
          new THREE.BufferAttribute(buildCircleOutlinePoints3D(cx, cz, h.innerRadiusM, h.outlineY, 48), 3),
        );
        const innerLine = new THREE.Line(innerGeo, outlineMat);
        innerLine.renderOrder = h.renderOrderOutline;
        objects.push({ key: `rs-in-${h.robot}`, obj: innerLine });
        disposables.push(innerGeo);
      }
    }

    return { objects, pulseTargets, disposables };
  }, [robots, robotStatuses, dark]);

  useFrame(({ clock }) => {
    if (!bundle) return;
    const t = clock.getElapsedTime();
    for (const target of bundle.pulseTargets) {
      const wave = 0.5 + 0.5 * Math.sin(t * Math.PI * 2 * target.pulseHz);
      target.mat.opacity = Math.min(0.36, target.baseOpacity * (0.7 + 0.5 * wave));
    }
  });

  useEffect(() => {
    return () => {
      if (bundle) disposeThreeResources(bundle.disposables);
    };
  }, [bundle]);

  if (!bundle) return null;
  return (
    <group name="stage3d-robot-status-halos-layer">
      {bundle.objects.map((item) => (
        <primitive key={item.key} object={item.obj} />
      ))}
    </group>
  );
}

/** 场地地板:FieldMap 尺寸 + 底图纹理（无底图 = 深色/浅色哑光面;切换纹理或卸载时严格 dispose） */
function FieldFloor({ map, dark = true }: { map: FieldMap; dark?: boolean }): JSX.Element {
  const { widthM: w, depthM: d } = map.sizeM;
  const [texture, setTexture] = useState<THREE.Texture | null>(null);
  const url = map.image?.url;

  useEffect(() => {
    if (!url) {
      setTexture((prev) => {
        prev?.dispose();
        return null;
      });
      return;
    }
    let cancelled = false;
    let loaded: THREE.Texture | null = null;
    new THREE.TextureLoader().load(url, (tex) => {
      if (cancelled) {
        tex.dispose();
        return;
      }
      tex.colorSpace = THREE.SRGBColorSpace;
      // flipY=false:plane 局部 +y 经 -π/2 旋转指向世界 -y（后台侧）;
      // 默认 flipY 会把图片顶行放到 +v=局部+y=后台,与 2D 画布（顶行=观众侧）相反
      tex.flipY = false;
      loaded = tex;
      setTexture((prev) => {
        if (prev && prev !== tex) prev.dispose();
        return tex;
      });
    });
    return () => {
      cancelled = true;
      if (loaded) loaded.dispose();
    };
  }, [url]);

  return (
    <mesh rotation={[-Math.PI / 2, 0, 0]} receiveShadow>
      <planeGeometry args={[w, d]} />
      <meshStandardMaterial color={dark ? '#1a2129' : '#dcdce2'} map={texture ?? undefined} />
    </mesh>
  );
}

/** AprilTag 立柱标记:细柱 + 始终面向相机的编号 Sprite（严格 dispose CanvasTexture） */
function TagMarker({ x, y, id, dark: darkTag = true }: { x: number; y: number; id: number; dark?: boolean }): JSX.Element {
  const sprite = useMemo(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 128;
    canvas.height = 64;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = darkTag ? '#2a2a2c' : '#ffffff';
    ctx.fillRect(0, 0, 128, 64);
    ctx.strokeStyle = darkTag ? '#5b96f6' : '#0066cc';
    ctx.lineWidth = 4;
    ctx.strokeRect(2, 2, 124, 60);
    ctx.fillStyle = darkTag ? '#5b96f6' : '#0066cc';
    ctx.font = 'bold 40px system-ui';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(String(id), 64, 34);
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }, [id, darkTag]);

  useEffect(() => {
    return () => {
      sprite.dispose();
    };
  }, [sprite]);

  return (
    <group position={[x, 0, y]}>
      <mesh position={[0, 0.45, 0]}>
        <boxGeometry args={[0.05, 0.9, 0.05]} />
        <meshStandardMaterial color="#8ab4ff" opacity={0.8} transparent />
      </mesh>
      <sprite position={[0, 1.0, 0]} scale={[0.55, 0.28, 1]}>
        <spriteMaterial map={sprite} />
      </sprite>
    </group>
  );
}

/** 相机过渡状态（一次性预设过渡 + 用户拖拽让权，彻底消除 OrbitControls 弹回） */
export interface CameraTransitionState {
  /** 是否正处于一次性预设过渡动画中（仅在切换预设时置 true；收敛或用户拖拽即置 false） */
  transitionActive: boolean;
  /** 用户当前是否正在拖动/缩放/平移 OrbitControls */
  userDragging: boolean;
  /** 预设目标相机位置 */
  desiredPos: [number, number, number];
  /** 预设目标观察点 */
  desiredTarget: [number, number, number];
  /** 跟踪模式下相对目标机器人的视角偏移（用户拖动后自动记忆新视角偏移） */
  followOffset: [number, number, number];
}

export const DEFAULT_FOLLOW_OFFSET: [number, number, number] = [2.5, 2.8, 2.5];
const CAMERA_CONVERGE_EPS = 0.02;

/** 纯状态步进函数（供 CameraRig 与单测共用）：一次性收敛预设并严格在用户介入时让权 */
export function stepCameraTransition(
  state: CameraTransitionState,
  camPos: [number, number, number],
  targetPos: [number, number, number],
  preset: CameraPreset,
  followTargetPos: [number, number, number] | null,
  alpha = 0.12,
): {
  nextCamPos: [number, number, number];
  nextTargetPos: [number, number, number];
  moved: boolean;
} {
  if (state.userDragging) {
    return { nextCamPos: camPos, nextTargetPos: targetPos, moved: false };
  }

  if (preset === 'follow' && followTargetPos) {
    const goalTarget: [number, number, number] = [
      followTargetPos[0],
      followTargetPos[1],
      followTargetPos[2],
    ];
    const goalCam: [number, number, number] = [
      followTargetPos[0] + state.followOffset[0],
      followTargetPos[1] + state.followOffset[1],
      followTargetPos[2] + state.followOffset[2],
    ];
    const nextCamPos: [number, number, number] = [
      camPos[0] + (goalCam[0] - camPos[0]) * alpha,
      camPos[1] + (goalCam[1] - camPos[1]) * alpha,
      camPos[2] + (goalCam[2] - camPos[2]) * alpha,
    ];
    const nextTargetPos: [number, number, number] = [
      targetPos[0] + (goalTarget[0] - targetPos[0]) * alpha,
      targetPos[1] + (goalTarget[1] - targetPos[1]) * alpha,
      targetPos[2] + (goalTarget[2] - targetPos[2]) * alpha,
    ];
    return { nextCamPos, nextTargetPos, moved: true };
  }

  if (!state.transitionActive) {
    return { nextCamPos: camPos, nextTargetPos: targetPos, moved: false };
  }

  const nextCamPos: [number, number, number] = [
    camPos[0] + (state.desiredPos[0] - camPos[0]) * alpha,
    camPos[1] + (state.desiredPos[1] - camPos[1]) * alpha,
    camPos[2] + (state.desiredPos[2] - camPos[2]) * alpha,
  ];
  const nextTargetPos: [number, number, number] = [
    targetPos[0] + (state.desiredTarget[0] - targetPos[0]) * alpha,
    targetPos[1] + (state.desiredTarget[1] - targetPos[1]) * alpha,
    targetPos[2] + (state.desiredTarget[2] - targetPos[2]) * alpha,
  ];

  const camDist = Math.hypot(
    state.desiredPos[0] - nextCamPos[0],
    state.desiredPos[1] - nextCamPos[1],
    state.desiredPos[2] - nextCamPos[2],
  );
  const tgtDist = Math.hypot(
    state.desiredTarget[0] - nextTargetPos[0],
    state.desiredTarget[1] - nextTargetPos[1],
    state.desiredTarget[2] - nextTargetPos[2],
  );

  if (camDist < CAMERA_CONVERGE_EPS && tgtDist < CAMERA_CONVERGE_EPS) {
    state.transitionActive = false;
    return {
      nextCamPos: [...state.desiredPos],
      nextTargetPos: [...state.desiredTarget],
      moved: true,
    };
  }
  return { nextCamPos, nextTargetPos, moved: true };
}

/** 用户开始操作 OrbitControls 时立即中止预设过渡并交出控制权 */
export function onUserCameraDragStart(state: CameraTransitionState): void {
  state.transitionActive = false;
  state.userDragging = true;
}

/** 用户结束操作 OrbitControls 时记录自定义视角偏移（跟踪模式下延续用户视角） */
export function onUserCameraDragEnd(
  state: CameraTransitionState,
  camPos: [number, number, number],
  targetPos: [number, number, number],
  preset: CameraPreset,
): void {
  state.userDragging = false;
  if (preset === 'follow') {
    state.followOffset = [
      camPos[0] - targetPos[0],
      camPos[1] - targetPos[1],
      camPos[2] - targetPos[2],
    ];
  }
}

/**
 * 相机装配（OrbitControls + 一次性预设过渡）：
 *  - 切换俯瞰/侧幕时平滑过渡一次，收敛后停止接管；
 *  - 用户开始拖拽/缩放/平移即刻让权（`transitionActive = false`），绝不弹回；
 *  - 跟踪模式下支持用户自由调整跟随角度与距离，松手后按新偏移继续平滑跟踪目标机。
 */
function CameraRig({
  camStateRef,
  preset,
  followTargetPos,
}: {
  camStateRef: React.MutableRefObject<CameraTransitionState>;
  preset: CameraPreset;
  followTargetPos: [number, number, number] | null;
}): null {
  const { camera, gl } = useThree();
  const presetRef = useRef<CameraPreset>(preset);
  presetRef.current = preset;

  const controls = useMemo(() => {
    const c = new ThreeOrbitControls(camera, gl.domElement);
    c.maxPolarAngle = Math.PI / 2.1;
    c.minDistance = 3;
    c.maxDistance = 60;
    c.enableDamping = true;
    c.dampingFactor = 0.08;
    return c;
  }, [camera, gl]);

  useEffect(() => {
    const handleStart = (): void => {
      onUserCameraDragStart(camStateRef.current);
    };
    const handleChange = (): void => {
      if (camStateRef.current.userDragging && presetRef.current === 'follow') {
        camStateRef.current.followOffset = [
          camera.position.x - controls.target.x,
          camera.position.y - controls.target.y,
          camera.position.z - controls.target.z,
        ];
      }
    };
    const handleEnd = (): void => {
      onUserCameraDragEnd(
        camStateRef.current,
        [camera.position.x, camera.position.y, camera.position.z],
        [controls.target.x, controls.target.y, controls.target.z],
        presetRef.current,
      );
    };
    controls.addEventListener('start', handleStart);
    controls.addEventListener('change', handleChange);
    controls.addEventListener('end', handleEnd);
    return () => {
      controls.removeEventListener('start', handleStart);
      controls.removeEventListener('change', handleChange);
      controls.removeEventListener('end', handleEnd);
      controls.dispose();
    };
  }, [camera, controls, camStateRef]);

  useFrame(() => {
    const st = camStateRef.current;
    const step = stepCameraTransition(
      st,
      [camera.position.x, camera.position.y, camera.position.z],
      [controls.target.x, controls.target.y, controls.target.z],
      preset,
      followTargetPos,
      preset === 'follow' ? 0.08 : 0.12,
    );
    if (step.moved) {
      camera.position.set(step.nextCamPos[0], step.nextCamPos[1], step.nextCamPos[2]);
      controls.target.set(step.nextTargetPos[0], step.nextTargetPos[1], step.nextTargetPos[2]);
    }
    controls.update();
  });
  return null;
}

export function Stage3D({
  robots,
  map = DEFAULT_FIELD_MAP,
  componentPoses,
  cameraPreset = 'overview',
  followRobot,
  dark = true,
  stageZones,
  showStageZones = true,
  perimeterOverlay,
  conflicts,
  robotStatuses,
}: Stage3DProps): JSX.Element {
  const { widthM: w, depthM: d } = map.sizeM;
  const fence = map.geofence ?? stageGeofence(map.sizeM, DEFAULT_FOOTPRINT);
  const resolvedStageZones = stageZones === undefined ? (map.stageZones ?? null) : stageZones;

  // 相机预设:俯瞰（中心上方）/侧幕（观众侧低角）/跟踪（目标机器人上方）
  const initialPos: [number, number, number] = [0, Math.max(12, d * 1.4), d * 0.9];
  const camStateRef = useRef<CameraTransitionState>({
    transitionActive: false,
    userDragging: false,
    desiredPos: initialPos,
    desiredTarget: [0, 0, 0],
    followOffset: [...DEFAULT_FOLLOW_OFFSET],
  });
  const firstPresetMountRef = useRef(true);
  const followTarget = followRobot != null ? robots.find((r) => r.robot === followRobot) : undefined;

  useEffect(() => {
    const st = camStateRef.current;
    if (cameraPreset === 'overview') {
      st.desiredTarget = [0, 0, 0];
      st.desiredPos = [0, Math.max(12, d * 1.4), d * 0.9];
      st.transitionActive = !firstPresetMountRef.current;
    } else if (cameraPreset === 'side') {
      st.desiredTarget = [0, 0, 0];
      st.desiredPos = [-w * 0.85, 2.2, 0]; // 左侧幕机位（面向 +x）
      st.transitionActive = true;
    } else if (cameraPreset === 'follow') {
      st.followOffset = [...DEFAULT_FOLLOW_OFFSET];
      st.transitionActive = false;
    }
    firstPresetMountRef.current = false;
  }, [cameraPreset, followRobot, w, d]);

  return (
    <div className="stage3d-wrap">
      <Canvas
        camera={{ position: initialPos, fov: 50, near: 0.1, far: 200 }}
        shadows
        className="stage3d"
      >
        <CameraRig
          camStateRef={camStateRef}
          preset={cameraPreset}
          followTargetPos={followTarget ? [followTarget.xM, 0, followTarget.yM] : null}
        />
        <ambientLight intensity={0.6} />
        <directionalLight position={[5, 15, 5]} castShadow intensity={0.8} />
        {/* 场地地板（FieldMap 尺寸/底图;ADR-0008） */}
        <FieldFloor map={map} dark={dark} />
        {/* 边界墙（§2b:中性半透明） */}
        <mesh position={[0, 0.5, d / 2]}>
          <planeGeometry args={[w, 1]} />
          <meshStandardMaterial color="#9a9aa0" transparent opacity={0.12} depthWrite={false} side={2} />
        </mesh>
        <mesh position={[0, 0.5, -d / 2]}>
          <planeGeometry args={[w, 1]} />
          <meshStandardMaterial color="#9a9aa0" transparent opacity={0.12} depthWrite={false} side={2} />
        </mesh>
        <mesh position={[w / 2, 0.5, 0]} rotation={[0, Math.PI / 2, 0]}>
          <planeGeometry args={[d, 1]} />
          <meshStandardMaterial color="#9a9aa0" transparent opacity={0.12} depthWrite={false} side={2} />
        </mesh>
        <mesh position={[-w / 2, 0.5, 0]} rotation={[0, Math.PI / 2, 0]}>
          <planeGeometry args={[d, 1]} />
          <meshStandardMaterial color="#9a9aa0" transparent opacity={0.12} depthWrite={false} side={2} />
        </mesh>
        {/* 网格线（场地参考格,1m 间隔;位于 0.003m，介于地板 0m 与四区色块 0.006m 之间，避免共面） */}
        <gridHelper
          args={[Math.max(w, d), Math.max(w, d), dark ? '#333338' : '#b8b8bd', dark ? '#26262a' : '#d8d8de']}
          position={[0, STAGE3D_LAYER_Y.grid, 0]}
        />
        {/* 舞台四区多边形贴地半透明色块 + 轮廓线（0.006 / 0.009 / 0.012 / 0.015 m） */}
        {showStageZones && resolvedStageZones && (
          <StageZonesLayer3D stageZones={resolvedStageZones} dark={dark} />
        )}
        {/* 动态巡边路径（虚线/实线）与完成进度高亮（0.024 / 0.028 m） */}
        {perimeterOverlay && (
          <PerimeterOverlayLayer3D perimeterOverlay={perimeterOverlay} dark={dark} />
        )}
        {/* 冲突预测点告警光环与连线（0.033 / 0.036 m） */}
        {conflicts && conflicts.length > 0 && (
          <ConflictHalosLayer3D conflicts={conflicts} robots={robots} dark={dark} />
        )}
        {/* yield_hold / single_stop_locked / estop_locked 机器人 3D 状态光环（0.040 / 0.043 m） */}
        <RobotStatusHalosLayer3D robots={robots} robotStatuses={robotStatuses} dark={dark} />
        {/* 地理围栏可视化（报告 §8.4;黄色线框 = 围栏内缩矩形，0.060 m） */}
        <GeofenceWireframe widthM={fence.widthM} depthM={fence.depthM} />
        {/* AprilTag 立柱（FieldMap.tags;ADR-0008 单一来源） */}
        {map.tags.map((t) => (
          <TagMarker dark={dark} key={t.id} x={t.xM} y={t.yM} id={t.id} />
        ))}
        {/* 机器人 + 轨迹 */}
        {robots.map((r, i) => (
          <group key={r.robot}>
            <RobotBox
              data={r}
              index={i}
              comps={componentPoses?.get(r.robot)}
              color={(dark ? ROBOT_COLORS : ROBOT_COLORS_LIGHT)[i % 6] ?? '#79c0ff'}
            />
            <TrailLine points={r.trail} color={(dark ? ROBOT_COLORS : ROBOT_COLORS_LIGHT)[i % 6] ?? '#79c0ff'} />
          </group>
        ))}
      </Canvas>
    </div>
  );
}
