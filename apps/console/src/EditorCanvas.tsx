/**
 * EditorCanvas —— 路径编辑画布（Phase 3 第一块 + Wave 2A 围栏 X/Y 钳位、端点事件选择与内嵌舞台四区编辑）。
 *
 * 交互：
 *  - 点击航点选中（白描边放大）;中间点拖动移动（pointer capture,画布坐标→世界坐标,X/Y 双向围栏钳位）
 *  - 首尾航点支持点击选中以编辑到达事件（位置仍保持端点固定、不可拖动或删除）
 *  - 段中点显示插入预览点（+）,点击插入
 *  - Delete/Backspace 删除选中航点（首尾航点不可删——路径端点固定）
 *  - 选中机器人 = 当前编辑层;其余图层淡化但可见（全局上下文）
 *  - 碰撞违规对:违规路径段标红(状态色只承担告警语义)
 *  - 支持 `canvasMode="zones"` 内嵌舞台四区交互编辑（复用 stageZoneGeometry + StageZoneEditor）
 *
 * 世界→屏幕:y 翻转与 App 画布同约定;米单位,viewBox 与舞台同尺寸。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_FIELD_MAP,
  stageGeofence,
  type FieldMap,
  type StageObstacle,
} from '@roboatc/field-model';
import type {
  RobotId,
  StagePoint2D,
  StageZoneConfig,
  StageZoneKind,
  StageZonePolygon,
} from '@roboatc/show-protocol';
import {
  computePerimeterPreviewLoop,
  createDefaultStageZoneConfig,
  polygonLabelPoint,
  rectPolygon,
  validateStageZoneConfigWithGeometry,
  zoneToSvgPath,
} from './stageZoneGeometry';
import { StageZoneEditor, type ZoneDrawTool } from './StageZoneEditor';
import './appSections/stageZones.css';
import {
  resolveRobotFootprint,
  type FootprintsLookup,
  type PathEditor,
} from './usePathEditor';
import { useI18n } from './i18n';
import { FieldBackdrop, FieldGrid } from './FieldBackdrop';
import { gridStep, type UnitPref } from './unitPref';

/** 预演幽灵机器人（半透明;由 App 按演出时钟采样 poseOnPathAt 喂入） */
export interface PreviewGhost {
  robot: RobotId;
  xM: number;
  yM: number;
  headingRad: number;
}

export type EditorCanvasMode = 'paths' | 'obstacles' | 'zones';

const INSERT_HIT_R = 0.28; // 插入预览点命中半径（米）
const DEFAULT_ZH_ZONE_LABELS = new Set([
  '最外圈安全区',
  '观众互动区',
  '主表演区',
  '后台进退场区',
]);

const round2 = (v: number): number => Math.round(v * 100) / 100;

export function EditorCanvas({
  editor,
  running,
  map,
  unit = 'm',
  ghosts,
  obstacles = [],
  obstacleMode = false,
  onToggleObstacle,
  stageZones,
  onStageZonesChange,
  canvasMode,
  footprintsByRobot,
  hideCorridorToggle = false,
  showCorridor: controlledCorridor,
  onShowCorridorChange,
  zoneTool: controlledZoneTool,
  onZoneToolChange,
  zoneDrawKind: controlledDrawKind,
  onZoneDrawKindChange,
  selectedZoneId: controlledSelectedZoneId,
  onSelectedZoneIdChange,
  showZoneEditorOverlay = true,
  gridScaleLabel,
}: {
  editor: PathEditor;
  running: boolean;
  /** 网格单位（§3c:米/英尺,随 Preferences 切换） */
  unit: UnitPref;
  /** 场地地图（ADR-0008 §8.8）——画布尺寸与底图来自当前地图;缺省内置舞台 */
  map?: FieldMap;
  /** 预演幽灵（仿真预演:App 按演出时钟采样;空 = 不渲染） */
  ghosts?: PreviewGhost[];
  /** 静态障碍列表（§9.3 舞台布景） */
  obstacles?: StageObstacle[];
  /** 障碍编辑模式（点击放置/移除；向后兼容，优先使用 canvasMode） */
  obstacleMode?: boolean;
  onToggleObstacle?: (xM: number, yM: number) => void;
  /** 舞台四区参考底图 / 编辑源（§10.26） */
  stageZones?: StageZoneConfig;
  /** 编排画布内嵌四区编辑变更回调（配合 canvasMode="zones" 使用） */
  onStageZonesChange?: (next: StageZoneConfig) => void;
  /** 画布交互模式：paths（默认路径编辑）/ obstacles（静态障碍）/ zones（内嵌舞台四区编辑） */
  canvasMode?: EditorCanvasMode;
  /** 按机器人配置的真实含保险杠外廓（替代硬编码 DEFAULT_FOOTPRINT） */
  footprintsByRobot?: FootprintsLookup;
  /** 隐藏 SVG 左上角内嵌「走廊」开关按钮（供顶栏接管；默认 false 兼容旧布局） */
  hideCorridorToggle?: boolean;
  /** 可选受控走廊显示态 */
  showCorridor?: boolean;
  onShowCorridorChange?: (show: boolean) => void;
  /** 可选受控四区绘图工具 / 类别 / 选中分区 ID */
  zoneTool?: ZoneDrawTool;
  onZoneToolChange?: (tool: ZoneDrawTool) => void;
  zoneDrawKind?: StageZoneKind;
  onZoneDrawKindChange?: (kind: StageZoneKind) => void;
  selectedZoneId?: string | null;
  onSelectedZoneIdChange?: (id: string | null) => void;
  /** 在 zones 模式下是否于画布右上角内嵌可折叠 StageZoneEditor 浮层（默认 true） */
  showZoneEditorOverlay?: boolean;
  /** 可选本地化网格比例尺文案（缺省自动按当前语言推导） */
  gridScaleLabel?: string;
}): JSX.Element {
  const { S } = useI18n();
  const fieldMap = map ?? DEFAULT_FIELD_MAP;
  const { widthM: w, depthM: d } = fieldMap.sizeM;

  const effectiveMode: EditorCanvasMode = canvasMode ?? (obstacleMode ? 'obstacles' : 'paths');
  const canEditZones = effectiveMode === 'zones' && !running && Boolean(stageZones && onStageZonesChange);

  const selectedFootprint = useMemo(
    () => resolveRobotFootprint(editor.selectedRobot, footprintsByRobot),
    [editor.selectedRobot, footprintsByRobot],
  );
  const fence = fieldMap.geofence ?? stageGeofence(fieldMap.sizeM, selectedFootprint);
  const corridorRadiusM = Math.max(
    1.05,
    Math.max(selectedFootprint.lengthM, selectedFootprint.widthM) + 0.15,
  );

  const svgRef = useRef<SVGSVGElement | null>(null);
  const [dragging, setDragging] = useState(false);
  const [hoverSeg, setHoverSeg] = useState<number | null>(null);
  /** 停姿朝向拖柄（选中机首/末航点;idx = 航点下标） */
  const [headingDrag, setHeadingDrag] = useState<number | null>(null);
  /** 安全走廊可视化（间隙圆,§10 碰撞缓解的可视支撑） */
  const [localCorridor, setLocalCorridor] = useState(false);
  const showCorridor = controlledCorridor ?? localCorridor;
  const toggleCorridor = () => {
    const next = !showCorridor;
    if (onShowCorridorChange) onShowCorridorChange(next);
    else setLocalCorridor(next);
  };

  // 内嵌舞台四区编辑状态（支持受控或自管理）
  const [localZoneTool, setLocalZoneTool] = useState<ZoneDrawTool>('select');
  const [localDrawKind, setLocalDrawKind] = useState<StageZoneKind>('interaction');
  const [localSelectedZoneId, setLocalSelectedZoneId] = useState<string | null>(null);
  const [zoneOverlayCollapsed, setZoneOverlayCollapsed] = useState(false);
  const [rectDraft, setRectDraft] = useState<{ start: StagePoint2D; cur: StagePoint2D } | null>(null);
  const [polyDraft, setPolyDraft] = useState<StagePoint2D[]>([]);
  const [dragVertex, setDragVertex] = useState<{
    zoneId: string;
    ring: 'outer' | number;
    index: number;
  } | null>(null);

  const activeZoneTool = controlledZoneTool ?? localZoneTool;
  const setActiveZoneTool = (tool: ZoneDrawTool) => {
    setRectDraft(null);
    setPolyDraft([]);
    if (onZoneToolChange) onZoneToolChange(tool);
    else setLocalZoneTool(tool);
  };
  const drawKind = controlledDrawKind ?? localDrawKind;
  const setDrawKind = (kind: StageZoneKind) => {
    if (onZoneDrawKindChange) onZoneDrawKindChange(kind);
    else setLocalDrawKind(kind);
  };
  const selectedZoneId = controlledSelectedZoneId !== undefined ? controlledSelectedZoneId : localSelectedZoneId;
  const setSelectedZoneId = (id: string | null) => {
    if (onSelectedZoneIdChange) onSelectedZoneIdChange(id);
    else setLocalSelectedZoneId(id);
  };

  // 退出 zones 模式时清空未完成绘制草稿
  useEffect(() => {
    if (!canEditZones) {
      setRectDraft(null);
      setPolyDraft([]);
      setDragVertex(null);
    }
  }, [canEditZones]);

  const zoneKindName = (kind: StageZoneKind): string => {
    switch (kind) {
      case 'performance':
        return S.atcZonePerf;
      case 'interaction':
        return S.atcZoneInter;
      case 'safety':
        return S.atcZoneSafety;
      case 'entry-exit':
        return S.atcZoneEntryExit;
    }
  };

  const displayZoneLabel = (z: StageZonePolygon): string => {
    const raw = z.label?.trim();
    if (!raw || DEFAULT_ZH_ZONE_LABELS.has(raw)) return zoneKindName(z.kind);
    return raw;
  };

  const zoneErrors = useMemo(
    () => (stageZones ? validateStageZoneConfigWithGeometry(stageZones, fieldMap.sizeM) : []),
    [stageZones, fieldMap.sizeM],
  );

  const perimeterPreviewLoop = useMemo(
    () =>
      canEditZones && stageZones
        ? computePerimeterPreviewLoop(stageZones, w, d)
        : [],
    [canEditZones, stageZones, w, d],
  );

  const updateStageZones = (updater: (prev: StageZoneConfig) => StageZoneConfig): void => {
    if (!stageZones || !onStageZonesChange) return;
    onStageZonesChange(updater(stageZones));
  };

  const selectedPath = editor.show.paths.find((p) => p.robot === editor.selectedRobot);
  const violatingRobots = new Set(
    editor.violations.flatMap((v) => [v.a, v.b]),
  );

  /**
   * 指针 → 世界坐标。必须走 SVG 自身的屏幕变换矩阵：编辑页画布用
   * `position:absolute; inset:0; width/height:100%` 铺满容器，容器宽高比
   * 与 viewBox（12 × 9.2）不一致时 `preserveAspectRatio` 默认 meet 会左右留白，
   * 按 rect 折算会把点/拖的位置整体放大并偏移。
   */
  const toWorld = (e: React.PointerEvent): { x: number; y: number } => {
    const svg = svgRef.current!;
    const ctm = svg.getScreenCTM();
    if (!ctm) return { x: 0, y: 0 };
    const u = new DOMPoint(e.clientX, e.clientY).matrixTransform(ctm.inverse());
    return { x: u.x, y: -u.y }; // viewBox y 向下 → 世界 +y 朝观众
  };

  const clampToStage = (x: number, y: number): StagePoint2D => ({
    xM: round2(Math.max(-w / 2, Math.min(w / 2, x))),
    yM: round2(Math.max(-d / 2, Math.min(d / 2, y))),
  });

  // 键盘删除（仅在路径模式删除中间航点；首尾航点永不可删）
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (running || effectiveMode !== 'paths' || e.defaultPrevented || e.isComposing) return;
      const target = e.target;
      if (target instanceof HTMLElement && (
        target.closest('input, textarea, select') || target.isContentEditable
      )) return;
      if ((e.key === 'Delete' || e.key === 'Backspace') && editor.selectedWaypoint !== null) {
        const idx = editor.selectedWaypoint;
        if (idx > 0 && idx < (selectedPath?.waypoints.length ?? 0) - 1) {
          e.preventDefault();
          editor.deleteWaypoint(idx);
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editor, selectedPath, running, effectiveMode]);

  const handleFinishPolygon = () => {
    if (!canEditZones || !stageZones || polyDraft.length < 3) return;
    const newId = `zone-${drawKind}-${Date.now()}`;
    const created: StageZonePolygon = {
      id: newId,
      kind: drawKind,
      label: `${zoneKindName(drawKind)} ${stageZones.zones.length + 1}`,
      polygon: polyDraft,
    };
    updateStageZones((prev) => ({ ...prev, zones: [...prev.zones, created] }));
    setSelectedZoneId(newId);
    setPolyDraft([]);
    setActiveZoneTool('select');
  };

  const insertEdgeVertex = (
    zoneId: string,
    ring: 'outer' | number,
    afterIdx: number,
    mid: StagePoint2D,
  ) => {
    if (!canEditZones) return;
    updateStageZones((prev) => ({
      ...prev,
      zones: prev.zones.map((z) => {
        if (z.id !== zoneId) return z;
        if (ring === 'outer') {
          const next = [...z.polygon];
          next.splice(afterIdx + 1, 0, mid);
          return { ...z, polygon: next };
        }
        return {
          ...z,
          holes: z.holes?.map((h, hi) => {
            if (hi !== ring) return h;
            const next = [...h];
            next.splice(afterIdx + 1, 0, mid);
            return next;
          }),
        };
      }),
    }));
  };

  const onPointerDownSvg = (e: React.PointerEvent<SVGSVGElement>): void => {
    if (canEditZones && !dragVertex) {
      const { x, y } = toWorld(e);
      const pt = clampToStage(x, y);
      if (activeZoneTool === 'rect') {
        setRectDraft({ start: pt, cur: pt });
        e.currentTarget.setPointerCapture(e.pointerId);
      } else if (activeZoneTool === 'polygon') {
        setPolyDraft((prev) => [...prev, pt]);
      }
      return;
    }
    if (effectiveMode === 'obstacles' && onToggleObstacle) {
      const { x, y } = toWorld(e);
      onToggleObstacle(x, y);
    }
  };

  const onPointerMove = (e: React.PointerEvent): void => {
    if (canEditZones) {
      if (dragVertex) {
        const { x, y } = toWorld(e);
        const pt = clampToStage(x, y);
        updateStageZones((prev) => ({
          ...prev,
          zones: prev.zones.map((z) => {
            if (z.id !== dragVertex.zoneId) return z;
            if (dragVertex.ring === 'outer') {
              return {
                ...z,
                polygon: z.polygon.map((p, idx) => (idx === dragVertex.index ? pt : p)),
              };
            }
            const holeIdx = dragVertex.ring;
            return {
              ...z,
              holes: z.holes?.map((h, hi) =>
                hi === holeIdx ? h.map((p, idx) => (idx === dragVertex.index ? pt : p)) : h,
              ),
            };
          }),
        }));
        return;
      }
      if (rectDraft) {
        const { x, y } = toWorld(e);
        setRectDraft((prev) => (prev ? { ...prev, cur: clampToStage(x, y) } : null));
      }
      return;
    }

    if (headingDrag !== null) {
      // 停姿朝向:柄指向 = 航点 → 指针的世界方向（y 已由 toWorld 翻转）
      const { x, y } = toWorld(e);
      const wp = selectedPath?.waypoints[headingDrag];
      if (wp) {
        editor.updateWaypointHeading(editor.selectedRobot, headingDrag, Math.atan2(y - wp.yM, x - wp.xM));
      }
      return;
    }
    if (!dragging) return;
    const { x, y } = toWorld(e);
    const clampedX = Math.max(-fence.widthM / 2, Math.min(fence.widthM / 2, x));
    const clampedY = Math.max(-fence.depthM / 2, Math.min(fence.depthM / 2, y));
    editor.moveWaypoint(clampedX, clampedY);
  };

  const finishPointerInteraction = (): void => {
    if (canEditZones) {
      if (dragVertex) {
        setDragVertex(null);
      }
      if (rectDraft && stageZones) {
        const dx = Math.abs(rectDraft.cur.xM - rectDraft.start.xM);
        const dy = Math.abs(rectDraft.cur.yM - rectDraft.start.yM);
        if (dx >= 0.35 && dy >= 0.35) {
          const newId = `zone-${drawKind}-${Date.now()}`;
          const created: StageZonePolygon = {
            id: newId,
            kind: drawKind,
            label: `${zoneKindName(drawKind)} ${stageZones.zones.length + 1}`,
            polygon: rectPolygon(
              rectDraft.start.xM,
              rectDraft.start.yM,
              rectDraft.cur.xM,
              rectDraft.cur.yM,
            ),
          };
          updateStageZones((prev) => ({ ...prev, zones: [...prev.zones, created] }));
          setSelectedZoneId(newId);
        }
        setRectDraft(null);
      }
      return;
    }
    setDragging(false);
    setHeadingDrag(null);
    editor.endDrag();
  };

  const svgElement = (
    <svg
      ref={svgRef}
      viewBox={`${-w / 2} ${-d / 2 - 0.6} ${w} ${d + 1.2}`}
      className={`stage${canEditZones ? ` zone-tool-${activeZoneTool}` : ''}`}
      data-canvas-mode={effectiveMode}
      onPointerMove={onPointerMove}
      onPointerDown={onPointerDownSvg}
      onPointerUp={finishPointerInteraction}
      onPointerLeave={finishPointerInteraction}
    >
      {/* 走廊开关（左上角小按钮；支持 hideCorridorToggle 交由顶栏接管） */}
      {!hideCorridorToggle && (
        <g
          transform={`translate(${-w / 2 + 0.3} ${-d / 2 - 0.35})`}
          className="editor-corridor-toggle"
          style={{ cursor: 'pointer' }}
          onClick={toggleCorridor}
        >
          <rect
            x={0}
            y={-0.22}
            width={2.6}
            height={0.44}
            rx={0.1}
            className={showCorridor ? 'editor-corridor-btn on' : 'editor-corridor-btn'}
          />
          <text x={1.3} y={0.1} textAnchor="middle" className="editor-corridor-btn-text">
            {S.edCorridor}
          </text>
        </g>
      )}

      {/* 场地底图 + AprilTag（编辑器与主画布同一地图,单一来源） */}
      <FieldBackdrop map={fieldMap} />

      {/* 舞台四区（paths/obstacles 模式半透明只读参考；zones 模式全交互编辑） */}
      {stageZones && (
        <g
          className="editor-stage-zones"
          opacity={canEditZones ? 0.9 : 0.55}
          pointerEvents={canEditZones ? 'auto' : 'none'}
        >
          {stageZones.zones.map((z) => {
            const isSelected = canEditZones && selectedZoneId === z.id;
            const lp = canEditZones ? polygonLabelPoint(z) : null;
            return (
              <g key={z.id}>
                <path
                  d={zoneToSvgPath(z)}
                  fillRule="evenodd"
                  className={`atc-zone-poly kind-${z.kind}${isSelected ? ' selected' : ''}`}
                  style={canEditZones && activeZoneTool === 'select' ? { cursor: 'pointer' } : undefined}
                  onClick={(e) => {
                    if (!canEditZones || activeZoneTool !== 'select') return;
                    e.stopPropagation();
                    setSelectedZoneId(selectedZoneId === z.id ? null : z.id);
                  }}
                />
                {canEditZones && lp && (
                  <text
                    x={lp.xM}
                    y={-lp.yM}
                    textAnchor="middle"
                    className={`atc-zone-label kind-${z.kind}`}
                    pointerEvents="none"
                  >
                    {displayZoneLabel(z)}
                  </text>
                )}
              </g>
            );
          })}
        </g>
      )}

      <FieldGrid w={w} d={d} unit={unit} gridScaleLabel={gridScaleLabel ?? S.gridScale(gridStep(unit).label)} />
      <rect x={-w / 2} y={-d / 2} width={w} height={d} className="stage-border" pointerEvents="none" />
      <rect
        x={-fence.widthM / 2}
        y={-fence.depthM / 2}
        width={fence.widthM}
        height={fence.depthM}
        className="geofence"
        pointerEvents="none"
      />

      {/* 四区编辑态下的低速巡边闭环参考线 */}
      {canEditZones && perimeterPreviewLoop.length >= 2 && (
        <polyline
          points={perimeterPreviewLoop.map((p) => `${p.xM.toFixed(3)},${(-p.yM).toFixed(3)}`).join(' ')}
          className="atc-perimeter-preview"
          pointerEvents="none"
        />
      )}

      {/* 各机器人路径层（四区编辑态自动退为低对比参考层，避免误拖航点） */}
      <g
        opacity={canEditZones ? 0.35 : 1}
        pointerEvents={canEditZones ? 'none' : 'auto'}
      >
        {editor.show.paths.map((path) => {
          const isSel = path.robot === editor.selectedRobot;
          const isViolating = violatingRobots.has(path.robot);
          const idx = editor.show.paths.indexOf(path);
          return (
            <g key={path.robot} className={isSel ? '' : 'editor-layer-dim'}>
              <polyline
                points={path.waypoints.map((wp) => `${wp.xM},${-wp.yM}`).join(' ')}
                className={`path-preview ${isViolating ? 'editor-path-violating' : 'robot-path-' + ((idx % 6) + 1)}`}
              />
              {/* 命中线（加宽命中区,不可见） */}
              {isSel && effectiveMode === 'paths' && (
                <polyline
                  points={path.waypoints.map((wp) => `${wp.xM},${-wp.yM}`).join(' ')}
                  className="editor-hit-line"
                  fill="none"
                  onPointerEnter={() => setHoverSeg(0)}
                  onPointerLeave={() => setHoverSeg(null)}
                />
              )}
              {/* 航点（选中层可交互;端点方形=位置固定但可选中编事件,中间圆形可拖） */}
              {path.waypoints.map((wp, i) => {
                const isTerminal = i === 0 || i === path.waypoints.length - 1;
                const isSelected = isSel && editor.selectedWaypoint === i;
                if (isSel) {
                  return (
                    <g key={i}>
                      {isSelected && (
                        <circle cx={wp.xM} cy={-wp.yM} r={0.22} className="editor-wp-selected-ring" />
                      )}
                      {isTerminal ? (
                        <rect
                          x={wp.xM - 0.1}
                          y={-wp.yM - 0.1}
                          width={0.2}
                          height={0.2}
                          pointerEvents="all"
                          className={`editor-wp-terminal${isSelected ? ' editor-wp-selected' : ''}`}
                          onPointerDown={(e) => {
                            if (effectiveMode !== 'paths') return;
                            e.stopPropagation();
                            editor.selectWaypoint(i);
                          }}
                          style={{ cursor: effectiveMode === 'paths' ? 'pointer' : 'default' }}
                        />
                      ) : (
                        <circle
                          cx={wp.xM}
                          cy={-wp.yM}
                          r={0.13}
                          className={`editor-wp ${isSelected ? 'editor-wp-selected' : `robot-wp-${(idx % 6) + 1}`}`}
                          onPointerDown={(e) => {
                            if (effectiveMode !== 'paths') return;
                            e.stopPropagation();
                            e.currentTarget.setPointerCapture(e.pointerId);
                            setDragging(true);
                            editor.selectWaypoint(i);
                          }}
                          style={{ cursor: effectiveMode === 'paths' ? 'grab' : 'default' }}
                        />
                      )}
                    </g>
                  );
                }
                return (
                  <circle
                    key={i}
                    cx={wp.xM}
                    cy={-wp.yM}
                    r={0.07}
                    className="editor-wp-bg"
                  />
                );
              })}
              {/* 段中点插入预览（仅选中层;hover 段时显示） */}
              {isSel && effectiveMode === 'paths' && hoverSeg !== null &&
                path.waypoints.slice(0, -1).map((a, i) => {
                  const b = path.waypoints[i + 1]!;
                  return (
                    <circle
                      key={`ins-${i}`}
                      cx={(a.xM + b.xM) / 2}
                      cy={-(a.yM + b.yM) / 2}
                      r={INSERT_HIT_R}
                      className="editor-insert-hint"
                      onClick={() => editor.insertWaypoint(i)}
                    >
                      <title>{S.edInsertWaypoint}</title>
                    </circle>
                  );
                })}
            </g>
          );
        })}
      </g>

      {/* 静态障碍（§9.3 舞台布景;障碍模式点击放置/移除） */}
      {obstacles.map((o) => (
        <rect
          key={o.id}
          x={o.xM - o.widthM / 2}
          y={-o.yM - o.depthM / 2}
          width={o.widthM}
          height={o.depthM}
          className="editor-obstacle"
          style={{ cursor: effectiveMode === 'obstacles' ? 'crosshair' : 'default' }}
        />
      ))}

      {/* 安全走廊:选中机每航点间隙圆（消费真实外廓 footprintsByRobot） */}
      {showCorridor && selectedPath && (
        <g className="editor-corridor" pointerEvents="none">
          {selectedPath.waypoints.map((wp, i) => (
            <circle key={`cor-${i}`} cx={wp.xM} cy={-wp.yM} r={corridorRadiusM} className="editor-corridor-ring" />
          ))}
        </g>
      )}

      {/* 停姿朝向拖柄（选中机首/末航点;仅路径编辑态可交互） */}
      {!canEditZones && selectedPath && [0, selectedPath.waypoints.length - 1].map((idx) => {
        const wp = selectedPath.waypoints[idx]!;
        const hx = wp.xM + 0.55 * Math.cos(wp.headingRad);
        const hy = -(wp.yM + 0.55 * Math.sin(wp.headingRad));
        return (
          <g key={`hd-${idx}`} className="editor-heading-handle">
            <line x1={wp.xM} y1={-wp.yM} x2={hx} y2={hy} pointerEvents="none" />
            <circle
              cx={hx}
              cy={hy}
              r={0.14}
              className="editor-heading-dot"
              onPointerDown={(e) => {
                if (effectiveMode !== 'paths') return;
                e.stopPropagation();
                e.currentTarget.setPointerCapture(e.pointerId);
                setHeadingDrag(idx);
              }}
              style={{ cursor: effectiveMode === 'paths' ? 'grab' : 'default' }}
            >
              <title>{S.edHeadingTip}</title>
            </circle>
          </g>
        );
      })}

      {/* 舞台四区绘制草稿与顶点拖拽句柄（仅 zones 模式） */}
      {canEditZones && rectDraft && (
        <path
          d={zoneToSvgPath({
            id: 'editor-draft-rect',
            kind: drawKind,
            polygon: rectPolygon(
              rectDraft.start.xM,
              rectDraft.start.yM,
              rectDraft.cur.xM,
              rectDraft.cur.yM,
            ),
          })}
          className={`atc-zone-draft kind-${drawKind}`}
          pointerEvents="none"
        />
      )}
      {canEditZones && polyDraft.length > 0 && (
        <g className="atc-poly-draft" pointerEvents="none">
          <polyline
            points={polyDraft.map((p) => `${p.xM.toFixed(3)},${(-p.yM).toFixed(3)}`).join(' ')}
            className={`atc-zone-draft kind-${drawKind}`}
          />
          {polyDraft.map((p, idx) => (
            <circle key={idx} cx={p.xM} cy={-p.yM} r={0.14} className="atc-vertex-handle" />
          ))}
        </g>
      )}
      {canEditZones && activeZoneTool === 'select' && selectedZoneId && stageZones && (() => {
        const z = stageZones.zones.find((item) => item.id === selectedZoneId);
        if (!z) return null;
        const renderRingHandles = (ring: StagePoint2D[], ringKey: 'outer' | number) => (
          <g key={String(ringKey)}>
            {ring.map((p, idx) => {
              const next = ring[(idx + 1) % ring.length]!;
              const mid = { xM: round2((p.xM + next.xM) / 2), yM: round2((p.yM + next.yM) / 2) };
              return (
                <g key={idx}>
                  <circle
                    cx={mid.xM}
                    cy={-mid.yM}
                    r={0.11}
                    className="atc-midpoint-handle"
                    onClick={(e) => {
                      e.stopPropagation();
                      insertEdgeVertex(z.id, ringKey, idx, mid);
                    }}
                  />
                  <circle
                    cx={p.xM}
                    cy={-p.yM}
                    r={0.16}
                    className="atc-vertex-handle"
                    onPointerDown={(e) => {
                      e.stopPropagation();
                      setDragVertex({ zoneId: z.id, ring: ringKey, index: idx });
                    }}
                  />
                </g>
              );
            })}
          </g>
        );
        return (
          <g className="atc-zone-handles">
            {renderRingHandles(z.polygon, 'outer')}
            {z.holes?.map((h, hi) => renderRingHandles(h, hi))}
          </g>
        );
      })()}

      {/* 预演幽灵层（半透明机器人;消费真实含保险杠外廓 footprintsByRobot） */}
      {ghosts && ghosts.length > 0 && (
        <g className="editor-ghosts" pointerEvents="none">
          {ghosts.map((g) => {
            const fp = resolveRobotFootprint(g.robot, footprintsByRobot);
            const fl = fp.lengthM / 2;
            const fw = fp.widthM / 2;
            return (
              <g key={g.robot} transform={`translate(${g.xM} ${-g.yM}) rotate(${-g.headingRad * 180 / Math.PI})`}>
                <rect x={-fl} y={-fw} width={fl * 2} height={fw * 2} rx={0.05} className="editor-ghost-body" />
                <line x1={fl} y1={0} x2={fl + 0.3} y2={0} className="editor-ghost-heading" />
              </g>
            );
          })}
        </g>
      )}
      {running && <EditorFooter text={S.edShowRunning} depthM={d} />}
    </svg>
  );

  if (!canEditZones || !showZoneEditorOverlay || !stageZones) {
    return svgElement;
  }

  return (
    <>
      {svgElement}
      <div
        className="editor-zone-overlay"
        data-testid="editor-zone-overlay"
        style={{
          position: 'absolute',
          insetBlockStart: '8px',
          insetInlineEnd: '8px',
          zIndex: 6,
          inlineSize: zoneOverlayCollapsed ? 'auto' : 'min(300px, calc(100% - 16px))',
          maxBlockSize: 'calc(100% - 16px)',
          overflowY: 'auto',
          borderRadius: '10px',
          border: '1px solid var(--border-strong)',
          background: 'var(--bg-panel)',
          boxShadow: 'var(--shadow)',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '8px',
            paddingBlock: '5px',
            paddingInline: '9px',
            borderBlockEnd: zoneOverlayCollapsed ? 'none' : '1px solid var(--border)',
          }}
        >
          <span style={{ fontSize: '12px', fontWeight: 600, color: 'var(--text)' }}>
            {S.atcZoneEditorTitle}
          </span>
          <button
            type="button"
            data-testid="editor-zone-overlay-toggle"
            aria-expanded={!zoneOverlayCollapsed}
            style={{
              font: 'inherit',
              fontSize: '11px',
              paddingBlock: '2px',
              paddingInline: '6px',
              borderRadius: '5px',
              border: '1px solid var(--border)',
              background: 'var(--bg-elev)',
              color: 'var(--text-dim)',
              cursor: 'pointer',
            }}
            onClick={() => setZoneOverlayCollapsed((v) => !v)}
          >
            {zoneOverlayCollapsed ? '▸' : '▾'}
          </button>
        </div>
        {!zoneOverlayCollapsed && (
          <StageZoneEditor
            config={stageZones}
            stageSize={fieldMap.sizeM}
            errors={zoneErrors}
            activeTool={activeZoneTool}
            drawKind={drawKind}
            selectedZoneId={selectedZoneId}
            draftVertexCount={polyDraft.length}
            onToolChange={setActiveZoneTool}
            onDrawKindChange={setDrawKind}
            onSelectZone={setSelectedZoneId}
            onFinishPolygon={handleFinishPolygon}
            onCancelDraw={() => {
              setPolyDraft([]);
              setRectDraft(null);
            }}
            onRenameZone={(id, label) =>
              updateStageZones((prev) => ({
                ...prev,
                zones: prev.zones.map((z) => (z.id === id ? { ...z, label } : z)),
              }))
            }
            onDeleteZone={(id) => {
              updateStageZones((prev) => ({
                ...prev,
                zones: prev.zones.length > 1 ? prev.zones.filter((z) => z.id !== id) : prev.zones,
              }));
              if (selectedZoneId === id) setSelectedZoneId(null);
            }}
            onUpdateSpeedPolicy={(patch) =>
              updateStageZones((prev) => ({
                ...prev,
                speedPolicy: { ...prev.speedPolicy, ...patch },
              }))
            }
            onUpdatePerimeterClearance={(clearanceM) =>
              updateStageZones((prev) => ({ ...prev, perimeterClearanceM: clearanceM }))
            }
            onResetDefault={() => {
              setSelectedZoneId(null);
              onStageZonesChange?.(createDefaultStageZoneConfig(fieldMap.id, w, d));
            }}
            onReplaceConfig={(next) => {
              setSelectedZoneId(null);
              onStageZonesChange?.(next);
            }}
          />
        )}
      </div>
    </>
  );
}

function EditorFooter({ text, depthM }: { text: string; depthM: number }): JSX.Element {
  return (
    <text x={0} y={-depthM / 2 - 0.2} textAnchor="middle" className="editor-banner">
      {text}
    </text>
  );
}
