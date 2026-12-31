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
 *  - 机器人 = Swerve 占位底盘 + 炮塔组件跟随 + 轨迹尾巴（0.020 m）
 *
 * 坐标系：field-model 世界坐标（+x 右/+y 向观众/原点场地中心）→ three.js x→x、y→z。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Canvas, useThree, useFrame } from '@react-three/fiber';
import { OrbitControls as ThreeOrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import * as THREE from 'three';
import {
  DEFAULT_FIELD_MAP,
  stageGeofence,
  DEFAULT_FOOTPRINT,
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
  /** 可选：含保险杠真实外廓尺寸（米），用于按精确外接圆绘制状态光环 */
  footprint?: RobotFootprint;
}

export type CameraPreset = 'overview' | 'side' | 'follow';

export interface Stage3DProps {
  robots: Robot3DData[];
  map?: FieldMap;
  /** 各机组件姿态（mech 遥测;炮塔跟随渲染） */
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
 * .glb 模型管线（ADR-0006 Phase 3）：占位模型 public/models/robot-placeholder.glb
 * （scripts/gen-robot-glb.mjs 生成）;真机 CAD→Blender 产物按同名替换即可。
 * 材质命名约定：RobotBody = 运行时按机器人色着色的锚点。加载失败回退几何盒。
 */
const MODEL_URL = '/models/robot-placeholder.glb';
let modelPromise: Promise<THREE.Group> | null = null;
function loadRobotModel(): Promise<THREE.Group> {
  if (!modelPromise) {
    modelPromise = new Promise((resolve, reject) => {
      new GLTFLoader().load(MODEL_URL, (gltf) => resolve(gltf.scene), undefined, reject);
    });
    modelPromise.catch(() => { modelPromise = null; }); // 失败可重试
  }
  return modelPromise;
}
void loadRobotModel;

/**
 * FRC SDS Swerve MK5 式底盘占位模型（§10.12 v1.12 用户指令）。
 * 结构:框架(底盘梁) + 4 个 swerve 模块(各含转向圆柱+驱动轮) + 上层板 + 区分色。
 */
function RobotBox({ data, comps, color }: {
  data: Robot3DData;
  index: number;
  comps?: MechComponentPose[] | null;
  /** 机器人区分色（§3d:默认模型要一眼认出是机器人——上层板按机色着色,远看不再灰团） */
  color?: string;
}): JSX.Element {
  const rotY = -data.headingRad;

  // 炮塔组件(componentPoses)
  const turret = comps?.find((c) => c.name === 'turret');
  const turretNode = turret ? (
    <group position={[turret.xM, turret.zM, -turret.yM]} rotation={[0, yawFromQuatY(turret), 0]}>
      <mesh position={[0, 0.12, 0]}>
        <cylinderGeometry args={[0.06, 0.08, 0.20, 8]} />
        <meshStandardMaterial color="#888888" />
      </mesh>
      <mesh position={[0.14, 0.18, 0]} rotation={[0, 0, -Math.PI / 2]}>
        <cylinderGeometry args={[0.03, 0.03, 0.28, 8]} />
        <meshStandardMaterial color="#999999" />
      </mesh>
    </group>
  ) : null;

  const L = 0.9;  // 底盘长
  const W = 0.8;  // 底盘宽
  const fw = W / 2;
  const fl = L / 2;
  const wheelR = 0.055;

  return (
    <group position={[data.xM, 0, data.yM]} rotation={[0, rotY, 0]}>
      {/* 上层板（薄板,略小于底盘——暴露框架结构;按机器人区分色着色） */}
      <mesh position={[0, 0.12, 0]} castShadow>
        <boxGeometry args={[L * 0.85, 0.02, W * 0.85]} />
        <meshStandardMaterial color={color ?? '#7a7a7a'} roughness={0.5} metalness={0.3} />
      </mesh>
      {/* 保险杠色带（上层板四周薄沿——远距离可辨识的"机器人轮廓"） */}
      <mesh position={[0, 0.105, 0]}>
        <boxGeometry args={[L * 0.98, 0.045, W * 0.98]} />
        <meshStandardMaterial color={color ?? '#7a7a7a'} roughness={0.6} />
      </mesh>
      {/* 底盘框架梁（4 根纵梁 + 2 根横梁,暴露式结构） */}
      {[fw * 0.7, -fw * 0.7].map((y, i) => (
        <mesh key={`rail-${i}`} position={[0, 0.05, y]}>
          <boxGeometry args={[L, 0.03, 0.04]} />
          <meshStandardMaterial color="#6a6a6a" metalness={0.5} roughness={0.5} />
        </mesh>
      ))}
      {[fl * 0.6, -fl * 0.6].map((x, i) => (
        <mesh key={`cross-${i}`} position={[x, 0.05, 0]}>
          <boxGeometry args={[0.04, 0.03, W * 0.7]} />
          <meshStandardMaterial color="#6a6a6a" metalness={0.5} roughness={0.5} />
        </mesh>
      ))}
      {/* 4 个 Swerve 模块（角上;各含转向圆柱 + 驱动轮） */}
      {([[fl - 0.12, fw - 0.10], [fl - 0.12, -fw + 0.10], [-fl + 0.12, fw - 0.10], [-fl + 0.12, -fw + 0.10]] as Array<[number, number]>).map(([mx, mz], i) => (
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
    </group>
  );
}

/** 四元数（仅绕 Y 的 yaw 分量）→ 绕 Y 角 */
function yawFromQuatY(c: MechComponentPose): number {
  return -Math.atan2(2 * (c.qw * c.qy + c.qx * c.qz), 1 - 2 * (c.qy * c.qy + c.qz * c.qz));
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

/** 相机装配:预设/follow 时把相机位置与朝向向目标收敛（用户可随时拖走——OrbitControls 优先） */
function OrbitControls({ targetRef }: { targetRef: React.MutableRefObject<THREE.Vector3> }): null {
  const { camera, gl } = useThree();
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
    return () => {
      controls.dispose();
    };
  }, [controls]);

  useFrame(() => {
    controls.target.lerp(targetRef.current, 0.12);
    controls.update();
  });
  return null;
}

function CameraRig({
  targetRef,
  camPosRef,
  preset,
  followPosRef,
  followTargetPos,
}: {
  targetRef: React.MutableRefObject<THREE.Vector3>;
  camPosRef: React.MutableRefObject<[number, number, number]>;
  preset: CameraPreset;
  followPosRef: React.MutableRefObject<THREE.Vector3>;
  followTargetPos: [number, number, number] | null;
}): null {
  const { camera } = useThree();
  const desiredVecRef = useRef(new THREE.Vector3());
  useFrame(() => {
    if (preset === 'follow' && followTargetPos) {
      followPosRef.current.set(followTargetPos[0], followTargetPos[1], followTargetPos[2]);
      targetRef.current.copy(followPosRef.current);
      desiredVecRef.current.set(followPosRef.current.x + 2.5, 2.8, followPosRef.current.z + 2.5);
      camera.position.lerp(desiredVecRef.current, 0.06);
    } else {
      desiredVecRef.current.set(camPosRef.current[0], camPosRef.current[1], camPosRef.current[2]);
      camera.position.lerp(desiredVecRef.current, 0.06);
    }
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

  // 相机预设:俯瞰（中心上方）/侧幕（观众侧低角）/跟踪（目标机器人上方,每帧收敛）
  const targetRef = useRef(new THREE.Vector3(0, 0, 0));
  const camPosRef = useRef<[number, number, number]>([0, Math.max(12, d * 1.4), d * 0.9]);
  const followPosRef = useRef(new THREE.Vector3());
  const followTarget = followRobot != null ? robots.find((r) => r.robot === followRobot) : undefined;

  useEffect(() => {
    if (cameraPreset === 'overview') {
      targetRef.current.set(0, 0, 0);
      camPosRef.current = [0, Math.max(12, d * 1.4), d * 0.9];
    } else if (cameraPreset === 'side') {
      targetRef.current.set(0, 0, 0);
      camPosRef.current = [-w * 0.85, 2.2, 0]; // 左侧幕机位（面向 +x）
    }
    // follow 的 target 每帧由 Rig 更新
  }, [cameraPreset, w, d]);

  return (
    <div className="stage3d-wrap">
      <Canvas
        camera={{ position: [0, Math.max(12, d * 1.4), d * 0.9], fov: 50, near: 0.1, far: 200 }}
        shadows
        className="stage3d"
      >
        <CameraRig
          targetRef={targetRef}
          camPosRef={camPosRef}
          preset={cameraPreset}
          followPosRef={followPosRef}
          followTargetPos={followTarget ? [followTarget.xM, 0, followTarget.yM] : null}
        />
        <OrbitControls targetRef={targetRef} />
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
