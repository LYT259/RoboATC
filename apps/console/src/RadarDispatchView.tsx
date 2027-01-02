/**
 * RadarDispatchView —— 经典航空雷达风格实时调度界面（§10.24 / §10.26 · Wave 2B 重构）。
 *
 * 核心特性：
 *  1. 单行 44px 紧凑空管命令栏 + 5900 局域网协同胶囊浮层（提供 Phase B 插槽合并 2D/3D 与紧凑芯片）；
 *  2. 严格一屏 Flex 锁死布局（min-height: 0; overflow: hidden），底部独立全场急停坞永驻底边 0 裁切；
 *  3. 右侧主控栏按安全与实时抢险优先级排序：
 *     活跃冲突优先放行 → OperatorDeck → 单行折叠式巡边胶囊 → 折叠演练抽屉 → 永固独立全场急停坞；
 *  4. 物理按键板 / WebHID / F12 急停订阅常驻 `runtime/keypadService` 单例，切 2D/3D 卸载绝不断联；
 *  5. 雷达 SVG 智能降噪（默认紧凑单行 `R01 · PERF`，选中/故障/冲突自动展开 + 一键「全量标牌」开关）、
 *     紧凑脉冲 `⚠ 1.4s` 冲突标牌 + 指向连线、自动方位防碰撞避让算法、多语四区标签与 `formatRobotLabel`。
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  type ConflictPrediction,
  type DispatchConflictState,
  type LanRobotSummary,
  type RobotId,
  type RobotYieldMode,
  type StagePoint2D,
  type StageZoneKind,
  type StageZonePolygon,
  type SwitchTaskKind,
} from '@roboatc/show-protocol';
import type { FieldMap } from '@roboatc/field-model';
import { FieldBackdrop } from './FieldBackdrop';
import { OperatorDeck } from './OperatorDeck';
import { PerimeterCheckPanel } from './PerimeterCheckPanel';
import { StageZoneEditor, type ZoneDrawTool } from './StageZoneEditor';
import { useI18n, type Lang } from './i18n';
import type { UnitPref } from './unitPref';
import { FT_M, IN_M } from './unitPref';
import type { DispatchViewRole, RadarDispatchApi } from './useRadarDispatch';
import type { PerimeterVerificationApi } from './usePerimeterVerification';
import { polygonLabelPoint, rectPolygon, zoneToSvgPath } from './stageZoneGeometry';
import { formatKeyCodeLabel } from './keypadMapping';
import type { PhysicalKeypadApi } from './usePhysicalKeypad';
import { getKeypadService, useKeypadServiceSnapshot } from './runtime/keypadService';
import { formatRobotLabel } from './robotLabel';
import './radar.css';

export interface RadarDispatchViewProps {
  dispatch: RadarDispatchApi;
  perimeter?: PerimeterVerificationApi;
  map: FieldMap;
  unit: UnitPref;
  zoomed: boolean;
  onToggleZoom: () => void;
  zoneEditOpen: boolean;
  onZoneEditOpenChange: (open: boolean) => void;
  /** Phase B 插槽：合并 2D / 3D / 雷达切换至同一行 44px 空管命令栏首部 */
  commandBarLeadingSlot?: ReactNode;
  /** Phase B 插槽：合并紧凑音视频 / OSC 状态芯片至同一行命令栏状态区 */
  commandBarStatusSlot?: ReactNode;
  /** Phase B 插槽：合并尾部操作项至同一行命令栏末尾 */
  commandBarTrailingSlot?: ReactNode;
  /** Phase B 一屏 Flex 容器宿主已接管高度时置为 true */
  fillContainer?: boolean;
}

const ROBOT_COLOR_VARS = [
  'var(--atc-bot-1)',
  'var(--atc-bot-2)',
  'var(--atc-bot-3)',
  'var(--atc-bot-4)',
  'var(--atc-bot-5)',
  'var(--atc-bot-6)',
] as const;

/** `createDefaultStageZones` 内置默认中文四区名集合：命中时按当前语言本地化，用户自定义名原样保留 */
const BUILTIN_DEFAULT_ZONE_LABELS = new Set<string>([
  '最外圈安全区',
  '观众互动区',
  '主表演区',
  '后台进退场区',
  '表演区',
  '互动区',
  '安全区',
  '进退场区',
]);

interface RadarLocalStrings {
  fullTags: string;
  sandbox: string;
  keypadReady: string;
}

const RADAR_LOCAL_STRINGS: Record<Lang, RadarLocalStrings> = {
  'zh-CN': { fullTags: '全量标牌', sandbox: '演示沙箱', keypadReady: '按键板' },
  'zh-TW': { fullTags: '全量標牌', sandbox: '示範沙箱', keypadReady: '按鍵板' },
  'zh-HK': { fullTags: '全量標牌', sandbox: '示範沙箱', keypadReady: '按鍵板' },
  'en-US': { fullTags: 'Full tags', sandbox: 'SANDBOX', keypadReady: 'Keypad' },
  'he-IL': { fullTags: 'תוויות מלאות', sandbox: 'הדמיה', keypadReady: 'לוח מקשים' },
  'ja-JP': { fullTags: '全ラベル', sandbox: 'デモ環境', keypadReady: 'キーパッド' },
  'es-MX': { fullTags: 'Etiquetas', sandbox: 'SANDBOX', keypadReady: 'Teclado' },
  'fr-CA': { fullTags: 'Étiquettes', sandbox: 'SIMULATION', keypadReady: 'Clavier' },
  'pt-BR': { fullTags: 'Rótulos', sandbox: 'SANDBOX', keypadReady: 'Teclado' },
  'tr-TR': { fullTags: 'Tam etiket', sandbox: 'DEMO', keypadReady: 'Tuş takımı' },
};

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function formatClockS(us: number): string {
  const s = Math.max(0, us / 1e6);
  const mm = Math.floor(s / 60);
  const ss = (s % 60).toFixed(1).padStart(4, '0');
  return `${String(mm).padStart(2, '0')}:${ss}`;
}

/** 估算混合 ASCII / CJK / RTL 文本在等宽 SVG 字体下的视觉宽度单元 */
function visualTextUnits(text: string): number {
  let units = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (
      (cp >= 0x2e80 && cp <= 0x9fff) ||
      (cp >= 0xac00 && cp <= 0xd7af) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xff00 && cp <= 0xffef)
    ) {
      units += 1.65;
    } else {
      units += 1.0;
    }
  }
  return units;
}

function truncateVisual(text: string, maxUnits: number): string {
  let acc = 0;
  let out = '';
  for (const ch of text) {
    const step = visualTextUnits(ch);
    if (acc + step > maxUnits) {
      return out.length > 0 ? `${out.trimEnd()}…` : out;
    }
    out += ch;
    acc += step;
  }
  return out;
}

interface SvgBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface LabelPlacementItem {
  id: string;
  anchorX: number;
  anchorY: number;
  w: number;
  h: number;
  ringOffsets: readonly [number, number, number];
}

interface PlacedLabel {
  x: number;
  y: number;
  w: number;
  h: number;
  lx: number;
  ly: number;
}

function overlapArea(a: SvgBox, b: SvgBox, pad = 0): number {
  const ox = Math.min(a.x + a.w + pad, b.x + b.w) - Math.max(a.x - pad, b.x);
  if (ox <= 0) return 0;
  const oy = Math.min(a.y + a.h + pad, b.y + b.h) - Math.max(a.y - pad, b.y);
  if (oy <= 0) return 0;
  return ox * oy;
}

function segmentsIntersect(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
): boolean {
  const cross = (ux: number, uy: number, vx: number, vy: number) => ux * vy - uy * vx;
  const d1 = cross(dx - cx, dy - cy, ax - cx, ay - cy);
  const d2 = cross(dx - cx, dy - cy, bx - cx, by - cy);
  const d3 = cross(bx - ax, by - ay, cx - ax, cy - ay);
  const d4 = cross(bx - ax, by - ay, dx - ax, dy - ay);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}

function closestBorderPoint(box: SvgBox, ax: number, ay: number): { lx: number; ly: number } {
  const lx = Math.max(box.x, Math.min(box.x + box.w, ax));
  const ly = Math.max(box.y, Math.min(box.y + box.h, ay));
  return { lx, ly };
}

const RADIAL_DIRS: readonly [number, number][] = Array.from({ length: 16 }, (_, idx) => {
  const rad = (idx * Math.PI * 2) / 16;
  return [Math.cos(rad), Math.sin(rad)] as [number, number];
});

/**
 * 雷达标牌与冲突脉冲标自动方位防碰撞避让算法：
 *  - 优先避开已放置标牌（绝对硬避让，含 0.1m 呼吸缝）、机器人车身、冲突核心、舞台四区标签与舞台边标；
 *  - 综合考量引线长度、引线交叉惩罚与径向外推偏好，在 6 机多冲突密集场景下保持 0 叠字。
 */
function layoutRadarLabels(params: {
  stageW: number;
  stageD: number;
  items: readonly LabelPlacementItem[];
  robotObstacles: readonly SvgBox[];
  conflictObstacles: readonly SvgBox[];
  softObstacles: readonly SvgBox[];
}): Map<string, PlacedLabel> {
  const { stageW, stageD, items, robotObstacles, conflictObstacles, softObstacles } = params;
  const minX = -stageW / 2 - 0.94;
  const maxX = stageW / 2 + 0.94;
  const minY = -stageD / 2 - 0.86;
  const maxY = stageD / 2 + 0.80;

  const placed = new Map<string, PlacedLabel>();
  const placedBoxes: SvgBox[] = [];
  const placedLeaders: Array<[number, number, number, number]> = [];

  for (const item of items) {
    const { anchorX: ax, anchorY: ay, w: bw, h: bh, ringOffsets } = item;
    const outNorm = Math.hypot(ax, ay) || 1;
    const outX = ax / outNorm;
    const outY = ay / outNorm;

    const candidates: SvgBox[] = [];
    for (const offset of ringOffsets) {
      for (const [dx, dy] of RADIAL_DIRS) {
        const cx = ax + dx * (offset + bw * 0.48);
        const cy = ay + dy * (offset + bh * 0.52);
        const x = Math.max(minX, Math.min(maxX - bw, cx - bw / 2));
        const y = Math.max(minY, Math.min(maxY - bh, cy - bh / 2));
        candidates.push({ x, y, w: bw, h: bh });
      }
    }
    // 补充四边外缘空闲停靠候选（用于舞台中央 6 机高度聚集时将标牌干净外拉）
    candidates.push(
      { x: Math.max(minX, Math.min(maxX - bw, ax - bw / 2)), y: minY, w: bw, h: bh },
      { x: Math.max(minX, Math.min(maxX - bw, ax - bw / 2)), y: maxY - bh, w: bw, h: bh },
      { x: minX, y: Math.max(minY, Math.min(maxY - bh, ay - bh / 2)), w: bw, h: bh },
      { x: maxX - bw, y: Math.max(minY, Math.min(maxY - bh, ay - bh / 2)), w: bw, h: bh },
    );

    let bestBox = candidates[0]!;
    let bestLeader = closestBorderPoint(bestBox, ax, ay);
    let bestScore = Number.POSITIVE_INFINITY;

    for (const cand of candidates) {
      let score = 0;

      // 1. 标牌之间严格零重叠（含 0.10m 间距余量）
      for (const prev of placedBoxes) {
        const ov = overlapArea(cand, prev, 0.10);
        if (ov > 0) score += ov * 18000 + 600;
      }

      // 2. 避开机器人本体与冲突核心
      for (const ob of robotObstacles) {
        const ov = overlapArea(cand, ob, 0.06);
        if (ov > 0) score += ov * 2000 + 80;
      }
      for (const ob of conflictObstacles) {
        const ov = overlapArea(cand, ob, 0.04);
        if (ov > 0) score += ov * 480 + 25;
      }

      // 3. 避开舞台四区文字标签与边缘尺寸文字
      for (const ob of softObstacles) {
        const ov = overlapArea(cand, ob, 0.05);
        if (ov > 0) score += ov * 420 + 20;
      }

      const { lx, ly } = closestBorderPoint(cand, ax, ay);
      const leaderDist = Math.hypot(lx - ax, ly - ay);
      score += leaderDist * 8.0;

      // 4. 抑制引线交叉
      for (const [pax, pay, plx, ply] of placedLeaders) {
        if (segmentsIntersect(ax, ay, lx, ly, pax, pay, plx, ply)) {
          score += 65;
        }
      }

      // 5. 轻微外推偏好：把标牌拉离拥挤的舞台中央
      const boxCx = cand.x + bw / 2;
      const boxCy = cand.y + bh / 2;
      const radialProj = (boxCx - ax) * outX + (boxCy - ay) * outY;
      score -= radialProj * 0.9;

      if (score < bestScore) {
        bestScore = score;
        bestBox = cand;
        bestLeader = { lx, ly };
      }
    }

    placed.set(item.id, {
      x: round2(bestBox.x),
      y: round2(bestBox.y),
      w: bw,
      h: bh,
      lx: round2(bestLeader.lx),
      ly: round2(bestLeader.ly),
    });
    placedBoxes.push(bestBox);
    placedLeaders.push([ax, ay, bestLeader.lx, bestLeader.ly]);
  }

  return placed;
}

export function RadarDispatchView({
  dispatch,
  perimeter,
  map,
  unit,
  zoomed,
  onToggleZoom,
  zoneEditOpen,
  onZoneEditOpenChange,
  commandBarLeadingSlot,
  commandBarStatusSlot,
  commandBarTrailingSlot,
  fillContainer = false,
}: RadarDispatchViewProps): JSX.Element {
  const { S, lang } = useI18n();
  const localText = RADAR_LOCAL_STRINGS[lang] ?? RADAR_LOCAL_STRINGS['en-US'];
  const shellRef = useRef<HTMLElement | null>(null);
  const sideScrollRef = useRef<HTMLDivElement | null>(null);
  const lanAnchorRef = useRef<HTMLDivElement | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const prevConflictCountRef = useRef<number>(0);

  const [fitHeightPx, setFitHeightPx] = useState<number | null>(null);
  const [showPerimeter, setShowPerimeter] = useState<boolean>(true);
  const [showAllLabels, setShowAllLabels] = useState<boolean>(false);
  const [scenariosExpanded, setScenariosExpanded] = useState<boolean>(true);
  const [activeTool, setActiveTool] = useState<ZoneDrawTool>('select');
  const [drawKind, setDrawKind] = useState<StageZoneKind>('interaction');
  const [selectedZoneId, setSelectedZoneId] = useState<string | null>(null);
  const [rectDraft, setRectDraft] = useState<{ start: StagePoint2D; cur: StagePoint2D } | null>(null);
  const [polyDraft, setPolyDraft] = useState<StagePoint2D[]>([]);
  const [dragVertex, setDragVertex] = useState<{
    zoneId: string;
    ring: 'outer' | number;
    index: number;
  } | null>(null);
  const [clearConfirmPending, setClearConfirmPending] = useState<boolean>(false);
  const [targetTaskKind, setTargetTaskKind] = useState<SwitchTaskKind>('alternate_show');

  // 订阅会话级常驻 `runtime/keypadService` 单例：切 2D/3D 或切页卸载时绝不断开 WebHID 与 F12 急停监听
  const keypadSnap = useKeypadServiceSnapshot();
  useEffect(() => {
    const svc = getKeypadService();
    svc.setTargetTaskKind(targetTaskKind);
    svc.startListening();
    void svc.ensureLoaded();
  }, [targetTaskKind]);

  const physicalKeypad = useMemo<PhysicalKeypadApi>(() => {
    const svc = getKeypadService();
    return {
      bindings: keypadSnap.bindings,
      rebindTarget: keypadSnap.rebindTarget,
      rebindError: keypadSnap.rebindError,
      startRebind: (action) => svc.startRebind(action),
      cancelRebind: () => svc.cancelRebind(),
      resetBindings: () => {
        void svc.resetBindings();
      },
      webHidSupported: keypadSnap.webHidSupported,
      webHidStatus: keypadSnap.webHidStatus,
      webHidDeviceName: keypadSnap.webHidDeviceName,
      webHidError: keypadSnap.webHidError,
      connectWebHid: () => svc.connectWebHid(),
      disconnectWebHid: () => svc.disconnectWebHid(),
      lastFeedback: keypadSnap.lastFeedback,
      injectWebHidReport: (bytes) => {
        void svc.injectWebHidReport(bytes);
        return null;
      },
    };
  }, [keypadSnap]);

  const { snapshot, routes, stageZones, zoneErrors, perimeterLoop, perimeterError, lan } = dispatch;
  const [lanBarOpen, setLanBarOpen] = useState<boolean>(false);

  // 点击浮层外区域关闭 5900 连接浮层
  useEffect(() => {
    if (!lanBarOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      const anchor = lanAnchorRef.current;
      if (anchor && !anchor.contains(e.target as Node)) {
        setLanBarOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setLanBarOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [lanBarOpen]);

  // 急停再次触发（含 Space / F12 / 顶栏全局急停 / 外部 live 急停）或锁存解除时，自动撤销待确认步，防误放行
  useEffect(() => {
    setClearConfirmPending(false);
  }, [snapshot.estop.triggerCount, snapshot.estop.latched]);

  // 活跃冲突从 0 跃升为 >0 时，右侧控制区自动回顶，确保置顶优先放行卡零滚屏即刻触达
  useEffect(() => {
    const prev = prevConflictCountRef.current;
    const cur = snapshot.activeConflicts.length;
    prevConflictCountRef.current = cur;
    if (prev === 0 && cur > 0 && sideScrollRef.current) {
      sideScrollRef.current.scrollTop = 0;
    }
  }, [snapshot.activeConflicts.length]);

  // 严格一屏自适应锁高：无论宿主 `.workspace-content` 为块级容器或一屏 Flex 容器、无论是否挂载音视频条或只读提示条，
  // 均精确贴合剩余可用高度，保证底部独立全场急停坞在 1440×900 与 1100×820 下 100% 完整可见、零像素裁切。
  useLayoutEffect(() => {
    if (zoomed || fillContainer) {
      setFitHeightPx(null);
      return;
    }
    const shell = shellRef.current;
    if (!shell) return;
    const container = shell.closest('.workspace-content') as HTMLElement | null;
    if (!container) return;

    const measure = () => {
      if (window.innerWidth <= 960) {
        setFitHeightPx(null);
        return;
      }
      const cs = getComputedStyle(container);
      if (cs.display === 'flex' && cs.overflowY === 'hidden') {
        setFitHeightPx(null);
        return;
      }
      const padBottom = parseFloat(cs.paddingBottom) || 0;
      const cRect = container.getBoundingClientRect();
      const sRect = shell.getBoundingClientRect();
      const topOffset = sRect.top - cRect.top + container.scrollTop;
      const avail = Math.floor(container.clientHeight - topOffset - padBottom);
      if (avail >= 300) {
        setFitHeightPx((prev) => (prev === avail ? prev : avail));
      } else {
        setFitHeightPx(null);
      }
    };

    measure();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    ro?.observe(container);
    for (const child of Array.from(container.children)) {
      if (child !== shell && child instanceof HTMLElement) ro?.observe(child);
    }
    const mo =
      typeof MutationObserver !== 'undefined'
        ? new MutationObserver(() => {
            for (const child of Array.from(container.children)) {
              if (child !== shell && child instanceof HTMLElement) ro?.observe(child);
            }
            measure();
          })
        : null;
    mo?.observe(container, { childList: true });
    window.addEventListener('resize', measure);
    return () => {
      ro?.disconnect();
      mo?.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [zoomed, fillContainer, dispatch.role, dispatch.dataSource, perimeterError]);

  const { widthM: w, depthM: d } = map.sizeM;
  const canEditZones = !dispatch.readonlyMode && zoneEditOpen;

  const clientToWorld = (clientX: number, clientY: number): StagePoint2D => {
    const svg = svgRef.current;
    if (!svg) return { xM: 0, yM: 0 };
    const ctm = svg.getScreenCTM();
    if (!ctm) return { xM: 0, yM: 0 };
    const pt = svg.createSVGPoint();
    pt.x = clientX;
    pt.y = clientY;
    const u = pt.matrixTransform(ctm.inverse());
    const xM = Math.max(-w / 2, Math.min(w / 2, round2(u.x)));
    const yM = Math.max(-d / 2, Math.min(d / 2, round2(-u.y)));
    return { xM, yM };
  };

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

  /** 默认中文四区名自动经当前语言本地化（消灭 he-IL RTL 中文泄漏），用户自定义名原样保留 */
  const resolveZoneDisplayLabel = (z: StageZonePolygon): string => {
    const trimmed = z.label?.trim() ?? '';
    if (!trimmed || BUILTIN_DEFAULT_ZONE_LABELS.has(trimmed)) {
      return zoneKindName(z.kind);
    }
    return trimmed;
  };

  const zoneShortCode = (kind: StageZoneKind | null): string => {
    switch (kind) {
      case 'performance':
        return 'PERF';
      case 'interaction':
        return 'INT';
      case 'safety':
        return 'SAFE!';
      case 'entry-exit':
        return 'EXIT';
      default:
        return '--';
    }
  };

  const yieldBadgeText = (mode: RobotYieldMode | undefined): string => {
    switch (mode) {
      case 'priority_pass':
        return S.atcYieldPriority;
      case 'yielding_decelerate':
        return S.atcYieldDecel;
      case 'yielding_stopped':
        return S.atcYieldStopped;
      case 'auto_resuming':
        return S.atcYieldResuming;
      case 'single_stopped':
        return S.atcYieldSingleStop;
      case 'estop_latched':
        return S.atcYieldEstop;
      default:
        return S.atcYieldNormal;
    }
  };

  /** 雷达与监看列表统一接入 formatRobotLabel（9001–9009 → R01–R09，真机显示完整队号如 R8810） */
  const formatAtcCallsign = (id: RobotId): string => `R${formatRobotLabel(id)}`;

  const dispatchMap = useMemo(
    () => new Map<string, DispatchConflictState>(snapshot.activeDispatches.map((st) => [st.conflictId, st])),
    [snapshot.activeDispatches],
  );

  const conflictRobotIds = useMemo(() => {
    const ids = new Set<RobotId>();
    for (const c of snapshot.activeConflicts) {
      ids.add(c.robots[0]);
      ids.add(c.robots[1]);
    }
    return ids;
  }, [snapshot.activeConflicts]);

  // 同心雷达距离环半径（米，按场地最大半跨自适应）
  const rangeRings = useMemo(() => {
    const maxR = Math.hypot(w / 2, d / 2);
    const step = maxR > 8 ? 3 : 2;
    const rings: number[] = [];
    for (let r = step; r < maxR + 0.5; r += step) rings.push(r);
    return rings;
  }, [w, d]);

  const maxAzimuthR = Math.hypot(w / 2, d / 2) + 0.4;
  const azimuthAngles = [0, 30, 60, 90, 120, 150, 180, 210, 240, 270, 300, 330];

  /** 雷达四区标签锚点：C 形或封闭环形安全区固定置顶于上方红斜线环带内，避免质心落入中央表演区 */
  const resolveZoneLabelPoint = (z: StageZonePolygon): StagePoint2D => {
    if (z.kind === 'safety' && z.polygon.length >= 3) {
      const outerMaxY = Math.max(...z.polygon.map((p) => p.yM));
      const outerMinX = Math.min(...z.polygon.map((p) => p.xM));
      const outerMaxX = Math.max(...z.polygon.map((p) => p.xM));
      const holeMaxY =
        z.holes && z.holes.length > 0 && z.holes[0]!.length >= 3
          ? Math.max(...z.holes[0]!.map((p) => p.yM))
          : outerMaxY - Math.min(0.84, d * 0.11);
      return {
        xM: (outerMinX + outerMaxX) / 2,
        yM: (outerMaxY + holeMaxY) / 2,
      };
    }
    if (z.kind === 'interaction' && z.polygon.length >= 3) {
      const minY = Math.min(...z.polygon.map((p) => p.yM));
      const maxY = Math.max(...z.polygon.map((p) => p.yM));
      const minX = Math.min(...z.polygon.map((p) => p.xM));
      const maxX = Math.max(...z.polygon.map((p) => p.xM));
      return {
        xM: (minX + maxX) / 2,
        yM: maxY - Math.min(0.36, (maxY - minY) * 0.25),
      };
    }
    return polygonLabelPoint(z);
  };

  // 预先准备每个机器人标牌内容、是否展开与精确盒宽，以及紧凑冲突脉冲标
  const radarLabelSpecs = useMemo(() => {
    const zoneLabelBoxes: SvgBox[] = stageZones.zones.map((z) => {
      const lp = resolveZoneLabelPoint(z);
      const baseText = resolveZoneDisplayLabel(z);
      const suffix =
        z.kind === 'interaction'
          ? ` (≤${stageZones.speedPolicy.interactionMaxSpeedMps.toFixed(1)}m/s)`
          : z.kind === 'safety'
            ? ` · ${S.atcZoneSafetyRule}`
            : '';
      const fullText = `${baseText}${suffix}`;
      const approxW = Math.min(w - 0.6, Math.max(1.2, visualTextUnits(fullText) * 0.14 + 0.24));
      return { x: lp.xM - approxW / 2, y: -lp.yM - 0.26, w: approxW, h: 0.42 };
    });

    const edgeLabelBoxes: SvgBox[] = [
      { x: -2.4, y: -d / 2 - 0.58, w: 4.8, h: 0.40 },
      { x: -1.8, y: d / 2 + 0.22, w: 3.6, h: 0.40 },
      { x: -w / 2 - 0.72, y: -0.95, w: 0.48, h: 1.9 },
    ];

    const yoloBoxes: SvgBox[] = [];
    for (const rt of routes) {
      if (rt.visionRoute?.target) {
        const tx = rt.visionRoute.target.xM;
        const ty = -rt.visionRoute.target.yM;
        yoloBoxes.push({ x: tx - 0.28, y: ty - 0.28, w: 2.2, h: 0.56 });
      }
    }

    const robotObstacles: SvgBox[] = [];
    for (const r of snapshot.robots) {
      if (!r.pose) continue;
      robotObstacles.push({
        x: r.pose.xM - 0.50,
        y: -r.pose.yM - 0.44,
        w: 1.00,
        h: 0.88,
      });
    }

    const conflictObstacles: SvgBox[] = snapshot.activeConflicts.map((c) => ({
      x: c.conflictPoint.xM - 0.44,
      y: -c.conflictPoint.yM - 0.44,
      w: 0.88,
      h: 0.88,
    }));

    const conflictMeta = new Map<string, { text: string; granted: boolean; w: number; h: number }>();
    const robotMeta = new Map<
      RobotId,
      { expanded: boolean; callsign: string; line1: string; line2: string | null; w: number; h: number }
    >();
    const items: LabelPlacementItem[] = [];

    // 1. 冲突紧凑脉冲标牌优先占位（`⚠ 1.4s` 或已授权 `✓ R01`）
    for (const c of snapshot.activeConflicts) {
      const st = dispatchMap.get(c.conflictId);
      const granted = Boolean(st?.priorityRobot);
      const text =
        st?.priorityRobot !== null && st?.priorityRobot !== undefined
          ? `✓ ${formatAtcCallsign(st.priorityRobot)}`
          : `⚠ ${c.etaS.toFixed(1)}s`;
      const pillW = Math.max(1.22, Math.min(1.68, visualTextUnits(text) * 0.145 + 0.34));
      const pillH = 0.40;
      conflictMeta.set(c.conflictId, { text, granted, w: pillW, h: pillH });
      items.push({
        id: `conflict:${c.conflictId}`,
        anchorX: c.conflictPoint.xM,
        anchorY: -c.conflictPoint.yM,
        w: pillW,
        h: pillH,
        ringOffsets: [0.52, 1.06, 1.72],
      });
    }

    // 2. 机器人标牌（选中 / 故障 / 冲突 / 停机优先，常规机默认单行紧凑 `R01 · PERF`）
    const robotEntries = snapshot.robots
      .filter((r) => Boolean(r.pose))
      .map((r) => {
        const yMode = r.yieldState?.mode ?? 'normal';
        const isSelected = dispatch.selectedRobot === r.robot;
        const isConflict = conflictRobotIds.has(r.robot);
        const isAlert = Boolean(r.activeFault) || r.dsState === 'estopped' || r.singleStopped;
        const expanded = showAllLabels || isSelected || isAlert || isConflict;
        const callsign = formatAtcCallsign(r.robot);
        const zoneCode = zoneShortCode(r.currentZoneKind);
        const line1 = expanded
          ? truncateVisual(`${callsign} · ${zoneCode} · ${yieldBadgeText(yMode)}`, 21)
          : `${callsign} · ${zoneCode}`;
        const line2 = expanded
          ? truncateVisual(
              r.activeFault ? `! ${S.atcMonIntakeFault}` : (r.currentTaskLabel ?? '--'),
              20,
            )
          : null;
        const maxUnits = Math.max(visualTextUnits(line1), line2 ? visualTextUnits(line2) : 0);
        const bw = expanded
          ? Math.max(1.88, Math.min(2.68, maxUnits * 0.118 + 0.26))
          : Math.max(1.42, Math.min(2.05, maxUnits * 0.128 + 0.24));
        const bh = expanded ? 0.64 : 0.39;
        const priorityRank = isSelected ? 0 : isAlert ? 1 : isConflict ? 2 : 3;
        return { r, expanded, callsign, line1, line2, bw, bh, priorityRank };
      })
      .sort((a, b) => a.priorityRank - b.priorityRank);

    for (const entry of robotEntries) {
      robotMeta.set(entry.r.robot, {
        expanded: entry.expanded,
        callsign: entry.callsign,
        line1: entry.line1,
        line2: entry.line2,
        w: entry.bw,
        h: entry.bh,
      });
      items.push({
        id: `robot:${entry.r.robot}`,
        anchorX: entry.r.pose!.xM,
        anchorY: -entry.r.pose!.yM,
        w: entry.bw,
        h: entry.bh,
        ringOffsets: [0.62, 1.28, 2.05],
      });
    }

    const placements = layoutRadarLabels({
      stageW: w,
      stageD: d,
      items,
      robotObstacles,
      conflictObstacles,
      softObstacles: [...zoneLabelBoxes, ...edgeLabelBoxes, ...yoloBoxes],
    });

    return { conflictMeta, robotMeta, placements };
  }, [
    S.atcMonIntakeFault,
    S.atcZoneEntryExit,
    S.atcZoneInter,
    S.atcZonePerf,
    S.atcZoneSafety,
    S.atcZoneSafetyRule,
    S.atcYieldDecel,
    S.atcYieldEstop,
    S.atcYieldNormal,
    S.atcYieldPriority,
    S.atcYieldResuming,
    S.atcYieldSingleStop,
    S.atcYieldStopped,
    conflictRobotIds,
    d,
    dispatch.selectedRobot,
    dispatchMap,
    routes,
    showAllLabels,
    snapshot.activeConflicts,
    snapshot.robots,
    stageZones.speedPolicy.interactionMaxSpeedMps,
    stageZones.zones,
    w,
  ]);

  const handleSvgPointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    if (!canEditZones || dragVertex) return;
    if (activeTool === 'rect') {
      const pt = clientToWorld(e.clientX, e.clientY);
      setRectDraft({ start: pt, cur: pt });
      e.currentTarget.setPointerCapture(e.pointerId);
    } else if (activeTool === 'polygon') {
      const pt = clientToWorld(e.clientX, e.clientY);
      setPolyDraft((prev) => [...prev, pt]);
    }
  };

  const handleSvgPointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    if (!canEditZones) return;
    if (dragVertex) {
      const pt = clientToWorld(e.clientX, e.clientY);
      dispatch.updateStageZones((prev) => ({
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
      const pt = clientToWorld(e.clientX, e.clientY);
      setRectDraft((prev) => (prev ? { ...prev, cur: pt } : null));
    }
  };

  const handleSvgPointerUp = () => {
    if (dragVertex) {
      setDragVertex(null);
      return;
    }
    if (rectDraft && canEditZones) {
      const dx = Math.abs(rectDraft.cur.xM - rectDraft.start.xM);
      const dy = Math.abs(rectDraft.cur.yM - rectDraft.start.yM);
      if (dx >= 0.35 && dy >= 0.35) {
        const newId = `zone-${drawKind}-${Date.now()}`;
        const created: StageZonePolygon = {
          id: newId,
          kind: drawKind,
          label: `${zoneKindName(drawKind)} ${stageZones.zones.length + 1}`,
          polygon: rectPolygon(rectDraft.start.xM, rectDraft.start.yM, rectDraft.cur.xM, rectDraft.cur.yM),
        };
        dispatch.updateStageZones((prev) => ({ ...prev, zones: [...prev.zones, created] }));
        setSelectedZoneId(newId);
      }
      setRectDraft(null);
    }
  };

  const handleFinishPolygon = () => {
    if (!canEditZones || polyDraft.length < 3) return;
    const newId = `zone-${drawKind}-${Date.now()}`;
    const created: StageZonePolygon = {
      id: newId,
      kind: drawKind,
      label: `${zoneKindName(drawKind)} ${stageZones.zones.length + 1}`,
      polygon: polyDraft,
    };
    dispatch.updateStageZones((prev) => ({ ...prev, zones: [...prev.zones, created] }));
    setSelectedZoneId(newId);
    setPolyDraft([]);
    setActiveTool('select');
  };

  const insertEdgeVertex = (zoneId: string, ring: 'outer' | number, afterIdx: number, mid: StagePoint2D) => {
    if (!canEditZones) return;
    dispatch.updateStageZones((prev) => ({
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

  const formatDim = (m: number) =>
    `${(unit === 'm' ? m : unit === 'ft' ? m / FT_M : m / IN_M).toFixed(1)} ${unit}`;

  const renderRobotListCard = (showHardwareDetails: boolean) => (
    <section className="atc-card atc-monitor-card" aria-label={S.atcMonFleetStatus}>
      <div className="atc-card-head">
        <h3>{S.atcMonFleetStatus}</h3>
        <span className="atc-pill">{snapshot.robots.length}</span>
      </div>
      <div className="atc-fleet-table">
        {snapshot.robots.map((r: LanRobotSummary) => {
          const yMode = r.yieldState?.mode ?? 'normal';
          const pct = Math.round(r.taskProgress * 100);
          return (
            <div
              key={r.robot}
              className={`atc-fleet-row ${r.dsState === 'estopped' ? 'estop' : r.activeFault ? 'fault' : ''}`}
            >
              <div className="atc-fleet-row-top">
                <strong className="atc-mono">{formatAtcCallsign(r.robot)}</strong>
                <span className={`atc-zone-badge kind-${r.currentZoneKind ?? 'performance'}`}>
                  {r.currentZoneKind ? zoneKindName(r.currentZoneKind) : '--'}
                </span>
                <span className={`atc-yield-pill mode-${yMode}`}>{yieldBadgeText(yMode)}</span>
                {showHardwareDetails && (
                  <span className={`atc-mono atc-batt ${r.batteryVolts < 11.5 ? 'warn-text' : ''}`}>
                    {r.batteryVolts.toFixed(1)}V
                  </span>
                )}
              </div>
              <div className="atc-fleet-row-sub">
                <span>{r.currentTaskLabel ?? '--'}</span>
                <span className="atc-mono">{S.atcMonTaskProgress(pct)}</span>
              </div>
              <div className="atc-progress-track" aria-hidden="true">
                <div className="atc-progress-fill" style={{ width: `${pct}%` }} />
              </div>
              {r.activeFault && <div className="atc-fault-line">⚠ {S.atcMonIntakeFault}: {r.activeFault}</div>}
            </div>
          );
        })}
      </div>
    </section>
  );

  const renderTerminalsCard = () => (
    <section className="atc-card atc-monitor-card" aria-label={S.atcMonTerminalsTitle}>
      <div className="atc-card-head">
        <h3>{S.atcMonTerminalsTitle}</h3>
        <button
          type="button"
          className={`atc-pill ${lan.status === 'connected' ? 'ok' : lan.status === 'rejected' ? 'bad' : ''}`}
          onClick={() => setLanBarOpen((v) => !v)}
          title={S.atcLanBarTitle}
        >
          {lan.status === 'connected'
            ? S.atcLanStatusConnected(lan.rttMs !== null ? `${lan.rttMs.toFixed(0)}ms` : '--')
            : lan.status === 'connecting'
              ? S.atcLanStatusConnecting
              : lan.status === 'rejected'
                ? S.atcLanStatusRejected
                : S.atcLanSwitch(snapshot.terminals.filter((t) => t.connected).length)}
        </button>
      </div>
      <ul className="atc-terminal-list">
        {snapshot.terminals.map((t) => (
          <li key={t.terminalId}>
            <span className="connection-dot" data-connected={t.connected} />
            <span className="atc-term-name">{t.displayName}</span>
            <span className="atc-term-role">
              {t.role === 'master'
                ? S.atcRoleMaster
                : t.role === 'director'
                  ? S.atcRoleDirector
                  : S.atcRoleBackstage}
            </span>
            <span className="atc-mono atc-term-rtt">{t.rttMs !== null ? `${t.rttMs.toFixed(1)}ms` : '--'}</span>
          </li>
        ))}
      </ul>
    </section>
  );

  const perimeterSummary = snapshot.perimeterSummary;
  const estopAudit = snapshot.estop.lastTriggeredBy;
  const selectedBot = snapshot.robots.find((r) => r.robot === dispatch.selectedRobot) ?? snapshot.robots[0] ?? null;
  const lanPillText =
    lan.status === 'connected'
      ? S.atcLanStatusConnected(lan.rttMs !== null ? `${lan.rttMs.toFixed(0)}ms` : '--')
      : lan.status === 'connecting'
        ? S.atcLanStatusConnecting
        : lan.status === 'rejected'
          ? S.atcLanStatusRejected
          : S.atcLanSwitch(snapshot.terminals.filter((t) => t.connected).length);

  return (
    <section
      ref={shellRef}
      className={`atc-dispatch-shell ${zoomed ? 'zoomed' : ''} ${fillContainer ? 'fill-container' : ''}`}
      data-role={dispatch.role}
      data-source={dispatch.dataSource}
      style={!zoomed && !fillContainer && fitHeightPx !== null ? { height: `${fitHeightPx}px` } : undefined}
    >
      {/* 单行 44px 紧凑空管命令栏（含 5900 协同胶囊浮层 + Phase B 视图/芯片插槽） */}
      <div className="atc-topbar">
        {commandBarLeadingSlot && (
          <div className="atc-topbar-slot atc-topbar-leading">{commandBarLeadingSlot}</div>
        )}

        <div className="atc-topbar-group">
          <span className="atc-topbar-label">{S.atcRoleLabel}</span>
          <span className="seg" role="group" aria-label={S.atcRoleLabel}>
            {(['master', 'director', 'backstage'] as DispatchViewRole[]).map((r) => (
              <button
                key={r}
                type="button"
                className={dispatch.role === r ? 'on' : ''}
                aria-pressed={dispatch.role === r}
                onClick={() => {
                  dispatch.setRole(r);
                  if (r !== 'master') {
                    onZoneEditOpenChange(false);
                    setClearConfirmPending(false);
                  }
                }}
              >
                {r === 'master'
                  ? S.atcRoleMaster
                  : r === 'director'
                    ? S.atcRoleDirector
                    : S.atcRoleBackstage}
              </button>
            ))}
          </span>
        </div>

        {/* 5900 局域网多机位协同：紧凑状态胶囊 + 点击展开浮层，绝不白占整行高度 */}
        <div
          ref={lanAnchorRef}
          className={`atc-lan-bar atc-lan-anchor ${lanBarOpen ? 'open' : ''}`}
          role="region"
          aria-label={S.atcLanBarTitle}
        >
          <button
            type="button"
            className={`atc-pill atc-lan-trigger ${lan.status === 'connected' ? 'ok' : lan.status === 'rejected' ? 'bad' : ''}`}
            aria-expanded={lanBarOpen}
            onClick={() => setLanBarOpen((v) => !v)}
            title={S.atcLanBarTitle}
          >
            <span className="connection-dot" data-connected={lan.status === 'connected'} />
            <span>{lanPillText}</span>
          </button>

          {lanBarOpen && (
            <div className="atc-lan-popover" role="dialog" aria-label={S.atcLanBarTitle}>
              <div className="atc-lan-popover-head">
                <span className="atc-topbar-label">{S.atcLanBarTitle}</span>
                <span
                  className={`atc-pill ${lan.status === 'connected' ? 'ok' : lan.status === 'rejected' ? 'bad' : 'warn'}`}
                >
                  {lan.status === 'connected'
                    ? S.atcLanStatusConnected(lan.rttMs !== null ? `${lan.rttMs.toFixed(0)}ms` : '--')
                    : lan.status === 'connecting'
                      ? S.atcLanStatusConnecting
                      : lan.status === 'rejected'
                        ? S.atcLanStatusRejected
                        : S.atcLanStatusOffline}
                </span>
              </div>
              <div className="atc-lan-popover-fields">
                <input
                  type="text"
                  className="atc-lan-input url"
                  aria-label={S.atcLanUrlPh}
                  placeholder={S.atcLanUrlPh}
                  value={lan.url}
                  disabled={lan.enabled}
                  onChange={(e) => lan.setUrl(e.target.value)}
                />
                <input
                  type="password"
                  className="atc-lan-input token"
                  aria-label={S.atcLanTokenPh}
                  placeholder={S.atcLanTokenPh}
                  value={lan.token}
                  disabled={lan.enabled}
                  onChange={(e) => lan.setToken(e.target.value)}
                />
                {lan.enabled ? (
                  <button type="button" className="atc-lan-btn" onClick={lan.disconnect}>
                    {S.atcLanDisconnect}
                  </button>
                ) : (
                  <button type="button" className="atc-lan-btn show-start" onClick={lan.connect}>
                    {S.atcLanConnect}
                  </button>
                )}
              </div>
              {lan.error && (
                <span className="atc-lan-err" role="alert">
                  {lan.error}
                </span>
              )}
            </div>
          )}
        </div>

        <span className={`atc-pill ${snapshot.activeConflicts.length > 0 ? 'bad' : 'ok'}`}>
          {snapshot.activeConflicts.length > 0
            ? S.atcConflictBanner(snapshot.activeConflicts.length)
            : S.atcNoConflict}
        </span>

        {commandBarStatusSlot && (
          <div className="atc-topbar-slot atc-topbar-status">{commandBarStatusSlot}</div>
        )}

        <div className="spacer" />

        {!dispatch.readonlyMode && (
          <div className="atc-topbar-group">
            <span className="seg" role="group" aria-label={S.atcSourceMock}>
              <button
                type="button"
                className={dispatch.dataSource === 'mock' ? 'on' : ''}
                onClick={() => dispatch.setDataSource('mock')}
              >
                {S.atcSourceMock}
              </button>
              <button
                type="button"
                className={dispatch.dataSource === 'live' ? 'on' : ''}
                onClick={() => dispatch.setDataSource('live')}
              >
                {S.atcSourceLive}
              </button>
            </span>

            <button
              type="button"
              className={showPerimeter ? 'active' : ''}
              onClick={() => setShowPerimeter((v) => !v)}
            >
              {S.atcPerimeterPreview}
            </button>

            <button
              type="button"
              className={zoneEditOpen ? 'show-start' : ''}
              onClick={() => {
                const next = !zoneEditOpen;
                onZoneEditOpenChange(next);
                if (!next) {
                  setRectDraft(null);
                  setPolyDraft([]);
                  setActiveTool('select');
                }
              }}
            >
              {zoneEditOpen ? S.atcZoneEditDone : S.atcZoneEditBtn}
            </button>
          </div>
        )}

        {commandBarTrailingSlot && (
          <div className="atc-topbar-slot atc-topbar-trailing">{commandBarTrailingSlot}</div>
        )}
      </div>

      {/* 巡边安全校验报错条（fail-closed：field-model generatePerimeterPaths 拒绝非法四区） */}
      {perimeterError && (
        <div className="atc-readonly-banner atc-perim-error" role="alert">
          <strong>{S.atcPerimErrTitle}</strong>
          <span>{perimeterError}</span>
        </div>
      )}

      {/* 只读终端紧凑提示条 */}
      {dispatch.readonlyMode && (
        <div className="atc-readonly-banner" role="status">
          <strong>
            {dispatch.role === 'director' ? S.atcRoleDirector : S.atcRoleBackstage}
          </strong>
          <span>{S.atcReadonlyBanner}</span>
        </div>
      )}

      {/* 主体左右一屏布局：左经典暗绿磷光雷达作用域 + 右优先级重排控制/监看栏 + 永固独立全场急停坞 */}
      <div className="atc-workspace">
        <div className="atc-scope-column">
          <div className="atc-scope-frame">
            <div className="atc-scope-hud">
              <span className="atc-hud-title">{S.atcScopeTitle}</span>
              {dispatch.dataSource === 'mock' && !dispatch.readonlyMode && (
                <span className="atc-hud-sandbox" data-testid="atc-sandbox-badge">
                  {localText.sandbox}
                </span>
              )}
              <span className="atc-mono atc-hud-clock">
                {formatClockS(snapshot.progress.tShowUs)} / {formatClockS(snapshot.progress.durationShowUs)}
              </span>
              <span className="atc-mono atc-hud-dims">{w.toFixed(1)}×{d.toFixed(1)}m</span>

              <div className="atc-hud-actions">
                <button
                  type="button"
                  className={`atc-hud-btn ${showAllLabels ? 'active' : ''}`}
                  data-testid="atc-toggle-all-labels"
                  aria-pressed={showAllLabels}
                  onClick={() => setShowAllLabels((v) => !v)}
                >
                  {localText.fullTags}
                </button>

                <span
                  className={`atc-hud-kp ${keypadSnap.webHidStatus === 'connected' ? 'hid' : ''}`}
                  title={
                    keypadSnap.webHidStatus === 'connected'
                      ? S.kpHidConnected(keypadSnap.webHidDeviceName ?? 'HID')
                      : `${localText.keypadReady} · ${formatKeyCodeLabel(keypadSnap.bindings.global_estop[0] ?? 'F12')}`
                  }
                >
                  {keypadSnap.webHidStatus === 'connected'
                    ? 'HID'
                    : formatKeyCodeLabel(keypadSnap.bindings.global_estop[0] ?? 'F12')}
                </span>

                <span className={`atc-hud-state ${snapshot.estop.latched ? 'bad' : 'ok'}`}>
                  {snapshot.estop.latched ? 'ESTOP LATCHED' : snapshot.progress.phase.toUpperCase()}
                </span>

                <button
                  type="button"
                  className="atc-zoom-btn"
                  title={zoomed ? S.zbShrink : S.zbExpand}
                  onClick={onToggleZoom}
                >
                  {zoomed ? '⤡' : '⛶'}
                </button>
              </div>
            </div>

            <svg
              ref={svgRef}
              viewBox={`${-w / 2 - 1.05} ${-d / 2 - 1.05} ${w + 2.1} ${d + 2.1}`}
              className={`stage radar-stage ${canEditZones ? `zone-tool-${activeTool}` : ''}`}
              role="img"
              aria-label={S.atcScopeTitle}
              onPointerDown={handleSvgPointerDown}
              onPointerMove={handleSvgPointerMove}
              onPointerUp={handleSvgPointerUp}
            >
              <defs>
                {/* 安全区红斜线禁入填充（纯语义 CSS 变量驱动） */}
                <pattern
                  id="atc-safety-hatch"
                  width="0.36"
                  height="0.36"
                  patternUnits="userSpaceOnUse"
                  patternTransform="rotate(45)"
                >
                  <rect width="0.36" height="0.36" fill="var(--atc-safety-hatch-bg)" />
                  <line
                    x1="0"
                    y1="0"
                    x2="0"
                    y2="0.36"
                    stroke="var(--atc-safety-hatch-line)"
                    strokeWidth="0.07"
                  />
                </pattern>
                <radialGradient id="atc-scope-grad" cx="50%" cy="50%" r="58%">
                  <stop offset="0%" stopColor="var(--atc-ppi-bg-center)" />
                  <stop offset="100%" stopColor="var(--atc-ppi-bg)" />
                </radialGradient>
                <linearGradient id="atc-sweep-grad" x1="0%" y1="0%" x2="100%" y2="0%">
                  <stop offset="0%" stopColor="var(--atc-sweep-start)" />
                  <stop offset="100%" stopColor="var(--atc-sweep-end)" />
                </linearGradient>
              </defs>

              {/* 经典雷达暗绿磷光底盘 */}
              <rect
                x={-w / 2 - 1.05}
                y={-d / 2 - 1.05}
                width={w + 2.1}
                height={d + 2.1}
                fill="url(#atc-scope-grad)"
              />

              {/* 若用户上传了舞台底图，以低不透明度叠加于雷达底图之下 */}
              <g opacity="0.32">
                <FieldBackdrop map={map} />
              </g>

              {/* 经典雷达同心距离环与 30° 方位射线 */}
              <g className="atc-graticule" pointerEvents="none">
                {azimuthAngles.map((deg) => {
                  const rad = (deg * Math.PI) / 180;
                  const x2 = Math.cos(rad) * maxAzimuthR;
                  const y2 = Math.sin(rad) * maxAzimuthR;
                  return (
                    <line
                      key={deg}
                      x1={0}
                      y1={0}
                      x2={x2}
                      y2={y2}
                      className={deg % 90 === 0 ? 'atc-axis-major' : 'atc-axis-minor'}
                    />
                  );
                })}
                {rangeRings.map((r) => (
                  <g key={r}>
                    <circle cx={0} cy={0} r={r} className="atc-range-ring" />
                    <text x={r + 0.08} y={-0.08} className="atc-ring-label">
                      {r}m
                    </text>
                  </g>
                ))}
                {/* 雷达扫描扇束（急停或 prefers-reduced-motion 时静止） */}
                {!snapshot.estop.latched && dispatch.mockRunning && (
                  <g className="atc-sweep-beam">
                    <path
                      d={`M 0 0 L ${maxAzimuthR} 0 A ${maxAzimuthR} ${maxAzimuthR} 0 0 0 ${(
                        Math.cos(-0.42) * maxAzimuthR
                      ).toFixed(3)} ${(Math.sin(-0.42) * maxAzimuthR).toFixed(3)} Z`}
                      fill="url(#atc-sweep-grad)"
                    />
                    <line x1={0} y1={0} x2={maxAzimuthR} y2={0} className="atc-sweep-line" />
                  </g>
                )}
              </g>

              {/* 舞台四区多边形（含环形安全区 fillRule="evenodd" + 全语种本地化四区名） */}
              <g className="atc-zones-layer">
                {stageZones.zones.map((z) => {
                  const lp = resolveZoneLabelPoint(z);
                  const isSelected = canEditZones && selectedZoneId === z.id;
                  const labelText = resolveZoneDisplayLabel(z);
                  return (
                    <g key={z.id}>
                      <path
                        d={zoneToSvgPath(z)}
                        fillRule="evenodd"
                        className={`atc-zone-poly kind-${z.kind} ${isSelected ? 'selected' : ''}`}
                        onClick={(e) => {
                          if (!canEditZones || activeTool !== 'select') return;
                          e.stopPropagation();
                          setSelectedZoneId(selectedZoneId === z.id ? null : z.id);
                        }}
                      />
                      <text
                        x={lp.xM}
                        y={-lp.yM}
                        textAnchor="middle"
                        className={`atc-zone-label kind-${z.kind}`}
                        pointerEvents="none"
                      >
                        {labelText}
                        {z.kind === 'interaction'
                          ? ` (≤${stageZones.speedPolicy.interactionMaxSpeedMps.toFixed(1)}m/s)`
                          : z.kind === 'safety'
                            ? ` · ${S.atcZoneSafetyRule}`
                            : ''}
                      </text>
                    </g>
                  );
                })}
              </g>

              {/* 舞台物理外框与观众/后台方向标识 */}
              <rect x={-w / 2} y={-d / 2} width={w} height={d} className="atc-stage-frame" pointerEvents="none" />
              <text x={0} y={-d / 2 - 0.34} textAnchor="middle" className="atc-edge-label" pointerEvents="none">
                {S.atcAudienceSide} · {formatDim(w)}
              </text>
              <text x={0} y={d / 2 + 0.48} textAnchor="middle" className="atc-edge-label" pointerEvents="none">
                {S.atcBackstageSide}
              </text>
              <text
                x={-w / 2 - 0.46}
                y={0}
                textAnchor="middle"
                transform={`rotate(-90 ${-w / 2 - 0.46} 0)`}
                className="atc-edge-label"
                pointerEvents="none"
              >
                {formatDim(d)}
              </text>

              {/* 开演前低速巡边路线预览（沿安全区内边界可通行侧） */}
              {showPerimeter && perimeterLoop.length >= 2 && (
                <polyline
                  points={perimeterLoop.map((p) => `${p.xM.toFixed(3)},${(-p.yM).toFixed(3)}`).join(' ')}
                  className="atc-perimeter-preview"
                  pointerEvents="none"
                />
              )}

              {/* 四区绘制草稿与顶点拖拽句柄（仅 master 四区编辑态） */}
              {canEditZones && rectDraft && (
                <path
                  d={zoneToSvgPath({
                    id: 'draft-rect',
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
              {canEditZones && activeTool === 'select' && selectedZoneId && (() => {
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

              {/* 机器人编排路线与 YOLO 视觉改线预测轨迹 */}
              <g className="atc-routes-layer" pointerEvents="none">
                {routes.map((rt, idx) => {
                  if (rt.points.length < 2) return null;
                  const color = ROBOT_COLOR_VARS[idx % ROBOT_COLOR_VARS.length]!;
                  const isVision = rt.source === 'vision_reroute';
                  const pts = rt.points.map((p) => `${p.xM.toFixed(3)},${(-p.yM).toFixed(3)}`).join(' ');
                  return (
                    <g key={rt.robot}>
                      <polyline
                        points={pts}
                        className={isVision ? 'atc-route-vision' : 'atc-route-planned'}
                        stroke={isVision ? 'var(--atc-vision)' : color}
                      />
                      {rt.visionRoute?.target && (
                        <g transform={`translate(${rt.visionRoute.target.xM} ${-rt.visionRoute.target.yM})`}>
                          <polygon points="0,-0.22 0.22,0 0,0.22 -0.22,0" className="atc-yolo-diamond" />
                          <text x={0.30} y={0.08} className="atc-yolo-tag">
                            {S.atcYoloTarget(rt.visionRoute.target.confidence)}
                          </text>
                        </g>
                      )}
                    </g>
                  );
                })}
              </g>

              {/* 冲突预警高亮层：紧凑脉冲 `⚠ 1.4s` 标牌 + 指向连线（完整详情在右侧置顶放行卡） */}
              <g className="atc-conflicts-layer" pointerEvents="none">
                {snapshot.activeConflicts.map((c: ConflictPrediction) => {
                  const rA = snapshot.robots.find((r) => r.robot === c.robots[0]);
                  const rB = snapshot.robots.find((r) => r.robot === c.robots[1]);
                  const cx = c.conflictPoint.xM;
                  const cy = -c.conflictPoint.yM;
                  const meta = radarLabelSpecs.conflictMeta.get(c.conflictId);
                  const placed = radarLabelSpecs.placements.get(`conflict:${c.conflictId}`);
                  return (
                    <g key={c.conflictId} className={`atc-conflict-marker sev-${c.severity}`}>
                      {rA?.pose && (
                        <line
                          x1={rA.pose.xM}
                          y1={-rA.pose.yM}
                          x2={cx}
                          y2={cy}
                          className="atc-conflict-link"
                        />
                      )}
                      {rB?.pose && (
                        <line
                          x1={rB.pose.xM}
                          y1={-rB.pose.yM}
                          x2={cx}
                          y2={cy}
                          className="atc-conflict-link"
                        />
                      )}
                      {c.participants.map(
                        (p) =>
                          p.holdPoint && (
                            <circle
                              key={p.robot}
                              cx={p.holdPoint.xM}
                              cy={-p.holdPoint.yM}
                              r={0.13}
                              className="atc-hold-marker"
                            />
                          ),
                      )}
                      <circle cx={cx} cy={cy} r={c.conflictRadiusM} className="atc-conflict-halo" />
                      <circle cx={cx} cy={cy} r={0.30} className="atc-conflict-core" />
                      <line x1={cx - 0.44} y1={cy} x2={cx + 0.44} y2={cy} className="atc-conflict-cross" />
                      <line x1={cx} y1={cy - 0.44} x2={cx} y2={cy + 0.44} className="atc-conflict-cross" />

                      {meta && placed && (
                        <>
                          <line
                            x1={cx}
                            y1={cy}
                            x2={placed.lx}
                            y2={placed.ly}
                            className={`atc-eta-leader ${meta.granted ? 'granted' : ''}`}
                          />
                          <g transform={`translate(${placed.x} ${placed.y})`}>
                            <rect
                              x={0}
                              y={0}
                              width={placed.w}
                              height={placed.h}
                              rx={0.12}
                              className={`atc-eta-pill ${meta.granted ? 'granted' : ''}`}
                            />
                            <text
                              x={placed.w / 2}
                              y={0.27}
                              textAnchor="middle"
                              className={`atc-eta-pill-text ${meta.granted ? 'granted' : ''}`}
                            >
                              {meta.text}
                            </text>
                          </g>
                        </>
                      )}
                    </g>
                  );
                })}
              </g>

              {/* 机器人本体层（底层）+ 智能降噪防碰撞 ATC 数据标牌层（顶层） */}
              <g className="atc-robots-layer">
                {snapshot.robots.map((r, idx) => {
                  if (!r.pose) return null;
                  const color = ROBOT_COLOR_VARS[idx % ROBOT_COLOR_VARS.length]!;
                  const x = r.pose.xM;
                  const y = -r.pose.yM;
                  const deg = (-r.pose.headingRad * 180) / Math.PI;
                  const isSel = dispatch.selectedRobot === r.robot;
                  const yMode = r.yieldState?.mode ?? 'normal';
                  return (
                    <g
                      key={r.robot}
                      transform={`translate(${x} ${y})`}
                      className={`atc-robot-blip ${isSel ? 'selected' : ''} mode-${yMode}`}
                      onClick={(e) => {
                        if (canEditZones && activeTool !== 'select') return;
                        e.stopPropagation();
                        dispatch.selectRobot(r.robot);
                      }}
                    >
                      {isSel && <circle cx={0} cy={0} r={0.66} className="atc-blip-sel-ring" />}
                      <g transform={`rotate(${deg})`}>
                        <rect
                          x={-0.42}
                          y={-0.36}
                          width={0.84}
                          height={0.72}
                          rx={0.08}
                          stroke={r.dsState === 'estopped' ? 'var(--atc-safety)' : color}
                          className="atc-blip-body"
                        />
                        <line
                          x1={0}
                          y1={0}
                          x2={0.62}
                          y2={0}
                          stroke={r.dsState === 'estopped' ? 'var(--atc-safety)' : color}
                          className="atc-blip-vector"
                        />
                      </g>
                    </g>
                  );
                })}
              </g>

              <g className="atc-datablocks-layer">
                {snapshot.robots.map((r, idx) => {
                  if (!r.pose) return null;
                  const meta = radarLabelSpecs.robotMeta.get(r.robot);
                  const placed = radarLabelSpecs.placements.get(`robot:${r.robot}`);
                  if (!meta || !placed) return null;
                  const color = ROBOT_COLOR_VARS[idx % ROBOT_COLOR_VARS.length]!;
                  const isSel = dispatch.selectedRobot === r.robot;
                  const yMode = r.yieldState?.mode ?? 'normal';
                  const isFault = Boolean(r.activeFault);
                  const isConflict = conflictRobotIds.has(r.robot);
                  return (
                    <g
                      key={r.robot}
                      className={`atc-robot-datablock ${meta.expanded ? 'expanded' : 'compact'} ${isSel ? 'selected' : ''} ${isFault ? 'fault' : ''} ${isConflict ? 'conflict' : ''} mode-${yMode}`}
                      onClick={(e) => {
                        if (canEditZones && activeTool !== 'select') return;
                        e.stopPropagation();
                        dispatch.selectRobot(r.robot);
                      }}
                    >
                      <line
                        x1={r.pose.xM}
                        y1={-r.pose.yM}
                        x2={placed.lx}
                        y2={placed.ly}
                        className="atc-leader"
                      />
                      <g transform={`translate(${placed.x} ${placed.y})`}>
                        <rect
                          x={0}
                          y={0}
                          width={placed.w}
                          height={placed.h}
                          rx={0.08}
                          className="atc-datablock-bg"
                        />
                        {meta.expanded ? (
                          <>
                            <text x={0.11} y={0.27} className="atc-datablock-line1" fill={color}>
                              {meta.line1}
                            </text>
                            <text
                              x={0.11}
                              y={0.54}
                              className={`atc-datablock-line2 ${isFault ? 'fault' : ''}`}
                            >
                              {meta.line2}
                            </text>
                          </>
                        ) : (
                          <text x={0.11} y={0.26} className="atc-datablock-line1" fill={color}>
                            {meta.line1}
                          </text>
                        )}
                      </g>
                    </g>
                  );
                })}
              </g>
            </svg>
          </div>

          {/* 紧凑单行雷达图例条 */}
          <div className="atc-legend" aria-label={S.atcScopeTitle}>
            <span>
              <i className="atc-swatch kind-performance" />
              {S.atcZonePerf} ({S.atcZonePerfRule})
            </span>
            <span>
              <i className="atc-swatch kind-interaction" />
              {S.atcZoneInter} ({S.atcZoneInterRule(stageZones.speedPolicy.interactionMaxSpeedMps)})
            </span>
            <span>
              <i className="atc-swatch kind-safety" />
              {S.atcZoneSafety} ({S.atcZoneSafetyRule})
            </span>
            <span>
              <i className="atc-swatch kind-entry-exit" />
              {S.atcZoneEntryExit} ({S.atcZoneEntryRule})
            </span>
          </div>
        </div>

        {/* 右侧控制/只读监看栏（独立内滚）+ 底部物理永固独立全场急停坞 */}
        <aside className="atc-side-column">
          <div className="atc-side-scroll" ref={sideScrollRef}>
            {/* 主控：按安全与现场抢险优先级排序 */}
            {dispatch.role === 'master' && (
              <>
                {zoneEditOpen && (
                  <StageZoneEditor
                    config={stageZones}
                    stageSize={map.sizeM}
                    errors={zoneErrors}
                    activeTool={activeTool}
                    drawKind={drawKind}
                    selectedZoneId={selectedZoneId}
                    draftVertexCount={polyDraft.length}
                    onToolChange={(tool) => {
                      setActiveTool(tool);
                      setRectDraft(null);
                      setPolyDraft([]);
                    }}
                    onDrawKindChange={setDrawKind}
                    onSelectZone={setSelectedZoneId}
                    onFinishPolygon={handleFinishPolygon}
                    onCancelDraw={() => {
                      setPolyDraft([]);
                      setRectDraft(null);
                    }}
                    onRenameZone={(id, label) =>
                      dispatch.updateStageZones((prev) => ({
                        ...prev,
                        zones: prev.zones.map((z) => (z.id === id ? { ...z, label } : z)),
                      }))
                    }
                    onDeleteZone={(id) => {
                      dispatch.updateStageZones((prev) => ({
                        ...prev,
                        zones: prev.zones.filter((z) => z.id !== id),
                      }));
                      if (selectedZoneId === id) setSelectedZoneId(null);
                    }}
                    onUpdateSpeedPolicy={dispatch.updateSpeedPolicy}
                    onUpdatePerimeterClearance={dispatch.updatePerimeterClearance}
                    onResetDefault={dispatch.resetDefaultZones}
                    onReplaceConfig={dispatch.replaceStageZones}
                  />
                )}

                {/* ① 活跃冲突优先放行卡（置顶） + ② OperatorDeck 核心演控板 */}
                <OperatorDeck
                  robots={snapshot.robots}
                  selectedRobot={dispatch.selectedRobot}
                  conflicts={snapshot.activeConflicts}
                  dispatches={snapshot.activeDispatches}
                  estopLatched={snapshot.estop.latched}
                  isMockMode={dispatch.dataSource === 'mock'}
                  lastAck={dispatch.lastAck}
                  targetTaskKind={targetTaskKind}
                  onTargetTaskKindChange={setTargetTaskKind}
                  physicalKeypad={physicalKeypad}
                  onSelectRobot={dispatch.selectRobot}
                  onAssignPriority={(cid, pri) => dispatch.assignPriority(cid, pri)}
                  onCancelIntakeSwitch={(robot, nextKind) =>
                    dispatch.cancelIntakeAndSwitchTask(robot, nextKind)
                  }
                  onStopSingleRobot={(robot) => dispatch.stopSingleRobot(robot)}
                  onClearSingleStop={(robot) => dispatch.clearSingleStop(robot)}
                  onTriggerYoloConflict={dispatch.triggerYoloConflictScenario}
                  onTriggerIntakeFailure={dispatch.triggerIntakeFailureScenario}
                  onTriggerPerimeterCheck={
                    perimeter ? () => perimeter.start() : dispatch.triggerPerimeterCheckScenario
                  }
                  renderScenarios={false}
                />

                {/* ③ 单行折叠式巡边状态胶囊（默认 1 行就绪/阻断与覆盖率，点击展开 6 机明细） */}
                {perimeter && (
                  <PerimeterCheckPanel
                    perimeter={perimeter}
                    compact
                    collapsible
                    readonlyMode={dispatch.readonlyMode}
                  />
                )}

                {/* ④ 折叠式本地模拟演练抽屉（仅在模拟源时可见，紧凑三键横排 + 启停/重置 + 可折叠） */}
                {dispatch.dataSource === 'mock' && (
                  <section
                    className={`atc-card atc-sim-scenarios ${scenariosExpanded ? 'is-open' : 'is-collapsed'}`}
                    aria-label={S.atcDeckScenarioTitle}
                  >
                    <div className="atc-drawer-head">
                      <button
                        type="button"
                        className="atc-drawer-toggle"
                        aria-expanded={scenariosExpanded}
                        onClick={() => setScenariosExpanded((v) => !v)}
                      >
                        <svg
                          className={`perim-chevron ${scenariosExpanded ? 'open' : ''}`}
                          width="12"
                          height="12"
                          viewBox="0 0 12 12"
                          aria-hidden="true"
                        >
                          <path
                            d="M4 2.5L8 6L4 9.5"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="1.6"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                        </svg>
                        <span className="atc-subhead">{S.atcDeckScenarioTitle}</span>
                        <span className="atc-sandbox-chip">{localText.sandbox}</span>
                      </button>
                      <div className="atc-drawer-mini-actions">
                        <button
                          type="button"
                          className="atc-mini-ctl"
                          disabled={snapshot.estop.latched}
                          onClick={dispatch.toggleMockRunning}
                        >
                          {dispatch.mockRunning ? S.atcSimPause : S.atcSimPlay}
                        </button>
                        <button
                          type="button"
                          className="atc-mini-ctl"
                          disabled={snapshot.estop.latched}
                          onClick={dispatch.resetMockDemo}
                        >
                          {S.atcSimReset}
                        </button>
                      </div>
                    </div>
                    {scenariosExpanded && (
                      <div className="atc-scenario-keys">
                        <button
                          type="button"
                          className="atc-deck-key"
                          disabled={snapshot.estop.latched}
                          onClick={() => {
                            dispatch.triggerYoloConflictScenario();
                            if (sideScrollRef.current) sideScrollRef.current.scrollTop = 0;
                          }}
                        >
                          {S.atcDeckSimConflict}
                        </button>
                        <button
                          type="button"
                          className="atc-deck-key"
                          disabled={snapshot.estop.latched}
                          onClick={() => dispatch.triggerIntakeFailureScenario(selectedBot?.robot)}
                        >
                          {S.atcDeckSimIntakeFail}
                        </button>
                        <button
                          type="button"
                          className="atc-deck-key"
                          disabled={snapshot.estop.latched}
                          onClick={
                            perimeter ? () => perimeter.start() : dispatch.triggerPerimeterCheckScenario
                          }
                        >
                          {S.atcDeckSimPerimeter}
                        </button>
                      </div>
                    )}
                  </section>
                )}
              </>
            )}

            {/* 导演组只读监看视图 */}
            {dispatch.role === 'director' && (
              <>
                <section className="atc-card atc-monitor-card" aria-label={S.atcMonShowProgress}>
                  <div className="atc-card-head">
                    <h3>{S.atcMonShowProgress}</h3>
                    <span className="atc-mono">
                      {Math.round(snapshot.progress.progressRatio * 100)}%
                    </span>
                  </div>
                  <p className="atc-mon-segment">
                    {S.atcMonSegment(
                      snapshot.progress.segmentIndex + 1,
                      snapshot.progress.segmentCount,
                      snapshot.progress.segmentName ?? '--',
                    )}
                  </p>
                  <div className="atc-progress-track large">
                    <div
                      className="atc-progress-fill"
                      style={{ width: `${Math.round(snapshot.progress.progressRatio * 100)}%` }}
                    />
                  </div>
                  <div className="atc-mon-kv">
                    <span>{S.ladTitle}: {snapshot.progress.ladderLevel}</span>
                    <span className="atc-mono">
                      {formatClockS(snapshot.progress.tShowUs)} / {formatClockS(snapshot.progress.durationShowUs)}
                    </span>
                  </div>
                </section>

                <section className="atc-card atc-monitor-card" aria-label={S.atcMonAlertsTitle}>
                  <div className="atc-card-head">
                    <h3>{S.atcMonAlertsTitle}</h3>
                    <span className={`atc-pill ${snapshot.alerts.length > 0 ? 'warn' : 'ok'}`}>
                      {snapshot.alerts.length}
                    </span>
                  </div>
                  {snapshot.alerts.length === 0 ? (
                    <p className="atc-hint">{S.atcMonNoAlerts}</p>
                  ) : (
                    <ul className="atc-alert-list">
                      {snapshot.alerts.slice(0, 6).map((a) => (
                        <li key={a.alertId} className={`sev-${a.severity}`}>
                          <span>{a.message}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>

                <section
                  className="atc-card atc-monitor-card"
                  aria-label={S.atcMonPerimeterTitle}
                  data-testid="lan-perimeter-summary-card"
                  data-perimeter-phase={perimeterSummary?.phase ?? 'idle'}
                >
                  <div className="atc-card-head">
                    <h3>{S.atcMonPerimeterTitle}</h3>
                    <span
                      className={`atc-pill ${
                        perimeterSummary?.phase === 'passed'
                          ? 'ok'
                          : perimeterSummary?.phase === 'failed' || perimeterSummary?.phase === 'aborted'
                            ? 'bad'
                            : perimeterSummary?.phase === 'static_check' ||
                                perimeterSummary?.phase === 'running_loop' ||
                                perimeterSummary?.phase === 'returning'
                              ? 'warn'
                              : ''
                      }`}
                    >
                      {perimeterSummary?.phase ?? 'idle'}
                    </span>
                  </div>
                  <p className="atc-hint">
                    {perimeterSummary?.phase === 'passed'
                      ? S.atcMonPerimeterPassed
                      : perimeterSummary?.phase === 'failed'
                        ? S.atcMonPerimeterFailed
                        : perimeterSummary?.phase === 'aborted'
                          ? S.atcMonPerimeterAborted
                          : perimeterSummary?.phase === 'static_check' ||
                              perimeterSummary?.phase === 'running_loop' ||
                              perimeterSummary?.phase === 'returning'
                            ? S.atcMonPerimeterRunning
                            : S.atcMonPerimeterIdle}
                  </p>
                </section>

                {renderRobotListCard(false)}
                {renderTerminalsCard()}
              </>
            )}

            {/* 后台只读监看视图 */}
            {dispatch.role === 'backstage' && (
              <>
                <section
                  className="atc-card atc-monitor-card"
                  aria-label={S.atcMonPerimeterTitle}
                  data-testid="lan-perimeter-summary-card"
                  data-perimeter-phase={perimeterSummary?.phase ?? 'idle'}
                >
                  <div className="atc-card-head">
                    <h3>{S.atcMonPerimeterTitle}</h3>
                    <span
                      className={`atc-pill ${
                        perimeterSummary?.phase === 'passed'
                          ? 'ok'
                          : perimeterSummary?.phase === 'failed' || perimeterSummary?.phase === 'aborted'
                            ? 'bad'
                            : perimeterSummary?.phase === 'static_check' ||
                                perimeterSummary?.phase === 'running_loop' ||
                                perimeterSummary?.phase === 'returning'
                              ? 'warn'
                              : ''
                      }`}
                    >
                      {perimeterSummary?.phase ?? 'idle'}
                    </span>
                  </div>
                  <p className="atc-hint">
                    {perimeterSummary?.phase === 'passed'
                      ? S.atcMonPerimeterPassed
                      : perimeterSummary?.phase === 'failed'
                        ? S.atcMonPerimeterFailed
                        : perimeterSummary?.phase === 'aborted'
                          ? S.atcMonPerimeterAborted
                          : perimeterSummary?.phase === 'static_check' ||
                              perimeterSummary?.phase === 'running_loop' ||
                              perimeterSummary?.phase === 'returning'
                            ? S.atcMonPerimeterRunning
                            : S.atcMonPerimeterIdle}
                  </p>
                  {perimeterSummary &&
                    (perimeterSummary.phase === 'failed' || perimeterSummary.phase === 'aborted') && (
                      <ul className="atc-alert-list">
                        {perimeterSummary.reports
                          .flatMap((r) => r.failureReasons)
                          .slice(0, 3)
                          .map((reason, idx) => (
                            <li key={idx} className="sev-critical">
                              <span>{reason}</span>
                            </li>
                          ))}
                      </ul>
                    )}
                </section>

                {renderRobotListCard(true)}
                {renderTerminalsCard()}
              </>
            )}
          </div>

          {/* ⑤ 底部永固物理隔离独立全场急停坞：主控/导演组/后台所有机位始终完整可见、零裁切 */}
          <section
            className={`atc-global-estop-dock ${snapshot.estop.latched ? 'latched' : ''}`}
            aria-label={S.atcEstopDockTitle}
          >
            <div className="atc-estop-dock-head">
              <strong>{S.atcEstopDockTitle}</strong>
              <span className="kp-estop-keys">
                <kbd>Space</kbd>
                <kbd>{formatKeyCodeLabel(physicalKeypad.bindings.global_estop[0] ?? 'F12')}</kbd>
              </span>
            </div>
            <button
              type="button"
              className="atc-global-estop-btn"
              data-latched={snapshot.estop.latched}
              onClick={() => {
                setClearConfirmPending(false);
                dispatch.triggerGlobalEstop('standalone_global_estop_button');
              }}
            >
              <span className="atc-estop-square" aria-hidden="true" />
              <span>{S.atcEstopDockBtn}</span>
            </button>
            <p className="atc-estop-dock-note">{S.atcEstopDockNote}</p>

            {snapshot.estop.latched && (
              <div className="atc-estop-latch-panel" role="alert">
                <p className="atc-estop-audit">
                  {S.atcEstopLatchedBy(
                    estopAudit?.sourceDisplayName ?? estopAudit?.sourceRole ?? 'terminal',
                    snapshot.estop.triggerCount,
                  )}
                </p>
                {dispatch.readonlyMode ? (
                  <p className="atc-hint">{S.atcEstopReadonlyClear}</p>
                ) : clearConfirmPending ? (
                  <div className="atc-inline-actions">
                    <button
                      type="button"
                      className="show-start"
                      onClick={() => {
                        dispatch.clearGlobalEstopConfirmed();
                        setClearConfirmPending(false);
                      }}
                    >
                      {S.atcEstopClearStep2}
                    </button>
                    <button type="button" onClick={() => setClearConfirmPending(false)}>
                      {S.atcEstopClearCancel}
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="atc-estop-clear-req"
                    onClick={() => setClearConfirmPending(true)}
                  >
                    {S.atcEstopClearStep1}
                  </button>
                )}
              </div>
            )}
          </section>
        </aside>
      </div>
    </section>
  );
}
