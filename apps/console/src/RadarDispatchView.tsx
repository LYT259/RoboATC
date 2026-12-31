/**
 * RadarDispatchView —— 经典航空雷达风格实时调度界面（§10.24 / §10.26）。
 *
 * 同图展示：
 *  1. 舞台四区（表演区全速 / 互动区限速 / 最外圈安全区工作人员站立与机器人禁入 / 后台进退场区）及可编辑边界；
 *  2. 机器人实时位置、朝向矢量、编排路线与 YOLO 视觉改线预测轨迹、ATC 数据标牌；
 *  3. 冲突 ETA 预警高亮（交汇区光环、冲突连线、停让点与实时倒计时）；
 *  4. 导演组与后台只读监看视图、主控屏幕按键板，以及所有角色均独立可见的全场急停坞。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import {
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
import { useI18n } from './i18n';
import type { UnitPref } from './unitPref';
import { FT_M, IN_M } from './unitPref';
import type { DispatchViewRole, RadarDispatchApi } from './useRadarDispatch';
import type { PerimeterVerificationApi } from './usePerimeterVerification';
import { polygonLabelPoint, rectPolygon, zoneToSvgPath } from './stageZoneGeometry';
import { usePhysicalKeypad } from './usePhysicalKeypad';
import { formatKeyCodeLabel } from './keypadMapping';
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
}

const ROBOT_COLORS = ['#3ee89e', '#56b4ff', '#f5c451', '#d2a8ff', '#ff8b6b', '#4de2e2'];

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function formatClockS(us: number): string {
  const s = Math.max(0, us / 1e6);
  const mm = Math.floor(s / 60);
  const ss = (s % 60).toFixed(1).padStart(4, '0');
  return `${String(mm).padStart(2, '0')}:${ss}`;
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
}: RadarDispatchViewProps): JSX.Element {
  const { S } = useI18n();
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [showPerimeter, setShowPerimeter] = useState<boolean>(true);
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
  const physicalKeypad = usePhysicalKeypad({
    enabled: true,
    dispatch,
    targetTaskKind,
  });

  const { snapshot, routes, stageZones, zoneErrors, perimeterLoop, perimeterError, lan } = dispatch;
  const [lanBarOpen, setLanBarOpen] = useState<boolean>(() => dispatch.readonlyMode || lan.enabled);

  // 急停再次触发（含 Space / 顶栏全局急停 / 外部 live 急停）或锁存解除时，自动撤销待确认步，防误放行
  useEffect(() => {
    setClearConfirmPending(false);
  }, [snapshot.estop.triggerCount, snapshot.estop.latched]);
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

  const robotName = (id: RobotId): string =>
    snapshot.robots.find((r) => r.robot === id)?.name ?? `R${String(id % 100).padStart(2, '0')}`;

  const dispatchMap = useMemo(
    () => new Map<string, DispatchConflictState>(snapshot.activeDispatches.map((st) => [st.conflictId, st])),
    [snapshot.activeDispatches],
  );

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
                <strong className="atc-mono">{r.name}</strong>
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

  return (
    <section className={`atc-dispatch-shell ${zoomed ? 'zoomed' : ''}`} data-role={dispatch.role}>
      {/* 顶部角色与空管控制栏 */}
      <div className="atc-topbar">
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

        <span className={`atc-pill ${snapshot.activeConflicts.length > 0 ? 'bad' : 'ok'}`}>
          {snapshot.activeConflicts.length > 0
            ? S.atcConflictBanner(snapshot.activeConflicts.length)
            : S.atcNoConflict}
        </span>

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

            {dispatch.dataSource === 'mock' && (
              <>
                <button
                  type="button"
                  disabled={snapshot.estop.latched}
                  onClick={dispatch.toggleMockRunning}
                >
                  {dispatch.mockRunning ? S.atcSimPause : S.atcSimPlay}
                </button>
                <button
                  type="button"
                  disabled={snapshot.estop.latched}
                  onClick={dispatch.resetMockDemo}
                >
                  {S.atcSimReset}
                </button>
              </>
            )}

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
      </div>

      {/* 5900 局域网多机位连接条（导演组/后台默认展开，主控可按需展开） */}
      {(lanBarOpen || dispatch.readonlyMode) && (
        <div className="atc-lan-bar" role="region" aria-label={S.atcLanBarTitle}>
          <span className="atc-topbar-label">{S.atcLanBarTitle}</span>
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
          <span className={`atc-pill ${lan.status === 'connected' ? 'ok' : lan.status === 'rejected' ? 'bad' : 'warn'}`}>
            {lan.status === 'connected'
              ? S.atcLanStatusConnected(lan.rttMs !== null ? `${lan.rttMs.toFixed(0)}ms` : '--')
              : lan.status === 'connecting'
                ? S.atcLanStatusConnecting
                : lan.status === 'rejected'
                  ? S.atcLanStatusRejected
                  : S.atcLanStatusOffline}
          </span>
          {lan.error && <span className="atc-lan-err" role="alert">{lan.error}</span>}
        </div>
      )}

      {/* 巡边安全校验报错条（fail-closed：field-model generatePerimeterPaths 拒绝非法四区） */}
      {perimeterError && (
        <div className="atc-readonly-banner atc-perim-error" role="alert">
          <strong>{S.atcPerimErrTitle}</strong>
          <span>{perimeterError}</span>
        </div>
      )}

      {/* 只读终端明确提示条 */}
      {dispatch.readonlyMode && (
        <div className="atc-readonly-banner" role="status">
          <strong>
            {dispatch.role === 'director' ? S.atcRoleDirector : S.atcRoleBackstage}
          </strong>
          <span>{S.atcReadonlyBanner}</span>
        </div>
      )}

      {/* 主体左右布局：左经典雷达作用域 + 右角色自适应控制/监看栏 */}
      <div className="atc-workspace">
        <div className="atc-scope-column">
          <div className="atc-scope-frame">
            <div className="atc-scope-hud">
              <span className="atc-hud-title">{S.atcScopeTitle}</span>
              <span className="atc-mono">
                {formatClockS(snapshot.progress.tShowUs)} / {formatClockS(snapshot.progress.durationShowUs)}
              </span>
              <span className="atc-mono">{w.toFixed(1)}×{d.toFixed(1)}m</span>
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
                {/* 安全区红斜线禁入填充 */}
                <pattern
                  id="atc-safety-hatch"
                  width="0.36"
                  height="0.36"
                  patternUnits="userSpaceOnUse"
                  patternTransform="rotate(45)"
                >
                  <rect width="0.36" height="0.36" fill="rgba(255, 76, 76, 0.14)" />
                  <line x1="0" y1="0" x2="0" y2="0.36" stroke="rgba(255, 92, 82, 0.55)" strokeWidth="0.07" />
                </pattern>
                <radialGradient id="atc-scope-grad" cx="50%" cy="50%" r="58%">
                  <stop offset="0%" stopColor="#0d211b" />
                  <stop offset="100%" stopColor="#06100d" />
                </radialGradient>
                <linearGradient id="atc-sweep-grad" x1="0%" y1="0%" x2="100%" y2="0%">
                  <stop offset="0%" stopColor="rgba(56, 232, 158, 0)" />
                  <stop offset="100%" stopColor="rgba(56, 232, 158, 0.22)" />
                </linearGradient>
              </defs>

              {/* 经典雷达磷光底盘 */}
              <rect
                x={-w / 2 - 1.05}
                y={-d / 2 - 1.05}
                width={w + 2.1}
                height={d + 2.1}
                fill="url(#atc-scope-grad)"
              />

              {/* 若用户上传了舞台底图，以低不透明度叠加于雷达底图之下 */}
              <g opacity="0.35">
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

              {/* 舞台四区多边形（含环形安全区 fillRule="evenodd"） */}
              <g className="atc-zones-layer">
                {stageZones.zones.map((z) => {
                  const lp = polygonLabelPoint(z);
                  const isSelected = canEditZones && selectedZoneId === z.id;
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
                        {z.label || zoneKindName(z.kind)}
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
              <text x={0} y={-d / 2 - 0.32} textAnchor="middle" className="atc-edge-label" pointerEvents="none">
                {S.atcAudienceSide} · {formatDim(w)}
              </text>
              <text x={0} y={d / 2 + 0.48} textAnchor="middle" className="atc-edge-label" pointerEvents="none">
                {S.atcBackstageSide}
              </text>
              <text
                x={-w / 2 - 0.45}
                y={0}
                textAnchor="middle"
                transform={`rotate(-90 ${-w / 2 - 0.45} 0)`}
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
                  const color = ROBOT_COLORS[idx % ROBOT_COLORS.length]!;
                  const isVision = rt.source === 'vision_reroute';
                  const pts = rt.points.map((p) => `${p.xM.toFixed(3)},${(-p.yM).toFixed(3)}`).join(' ');
                  return (
                    <g key={rt.robot}>
                      <polyline
                        points={pts}
                        className={isVision ? 'atc-route-vision' : 'atc-route-planned'}
                        stroke={isVision ? '#ff72d2' : color}
                      />
                      {rt.visionRoute?.target && (
                        <g transform={`translate(${rt.visionRoute.target.xM} ${-rt.visionRoute.target.yM})`}>
                          <polygon points="0,-0.24 0.24,0 0,0.24 -0.24,0" className="atc-yolo-diamond" />
                          <text x={0.32} y={0.08} className="atc-yolo-tag">
                            {S.atcYoloTarget(rt.visionRoute.target.confidence)}
                          </text>
                        </g>
                      )}
                    </g>
                  );
                })}
              </g>

              {/* 冲突 ETA 预警高亮层 */}
              <g className="atc-conflicts-layer" pointerEvents="none">
                {snapshot.activeConflicts.map((c) => {
                  const st = dispatchMap.get(c.conflictId);
                  const rA = snapshot.robots.find((r) => r.robot === c.robots[0]);
                  const rB = snapshot.robots.find((r) => r.robot === c.robots[1]);
                  const cx = c.conflictPoint.xM;
                  const cy = -c.conflictPoint.yM;
                  const nameA = robotName(c.robots[0]);
                  const nameB = robotName(c.robots[1]);
                  const etaW = 3.7;
                  const etaX = Math.max(-w / 2 + 0.1, Math.min(w / 2 - 0.1 - etaW, cx - etaW / 2));
                  const etaY = cy > -d / 2 + 1.85 ? cy - 1.56 : cy + 1.05;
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
                              r={0.14}
                              className="atc-hold-marker"
                            />
                          ),
                      )}
                      <circle cx={cx} cy={cy} r={c.conflictRadiusM} className="atc-conflict-halo" />
                      <circle cx={cx} cy={cy} r={0.34} className="atc-conflict-core" />
                      <line x1={cx - 0.5} y1={cy} x2={cx + 0.5} y2={cy} className="atc-conflict-cross" />
                      <line x1={cx} y1={cy - 0.5} x2={cx} y2={cy + 0.5} className="atc-conflict-cross" />
                      {/* ETA 悬浮标牌（置于冲突环正上方并钳位在舞台内，避开目标球与机器人标牌） */}
                      <g transform={`translate(${etaX} ${etaY})`}>
                        <rect x={0} y={0} width={etaW} height={0.78} rx={0.12} className="atc-eta-box" />
                        <text x={0.14} y={0.31} className="atc-eta-text-main">
                          ⚠ {S.atcEtaTag(nameA, nameB, c.etaS)}
                        </text>
                        <text x={0.14} y={0.63} className="atc-eta-text-sub">
                          {st?.priorityRobot
                            ? S.atcPhasePriority(
                                robotName(st.priorityRobot),
                                robotName(st.yieldingRobot ?? c.robots[1]),
                              )
                            : st?.phase === 'waiting_both_stopped'
                              ? S.atcPhaseWaitBoth
                              : S.atcPhaseDecelBoth}
                        </text>
                      </g>
                    </g>
                  );
                })}
              </g>

              {/* 机器人实时位置与经典航空雷达数据标牌 */}
              <g className="atc-robots-layer">
                {snapshot.robots.map((r, idx) => {
                  if (!r.pose) return null;
                  const color = ROBOT_COLORS[idx % ROBOT_COLORS.length]!;
                  const x = r.pose.xM;
                  const y = -r.pose.yM;
                  const deg = (-r.pose.headingRad * 180) / Math.PI;
                  const isSel = dispatch.selectedRobot === r.robot;
                  const yMode = r.yieldState?.mode ?? 'normal';
                  const tagW = 2.85;
                  const tagH = 0.76;
                  const rawTagX = x >= 0 ? 0.58 : -(tagW + 0.58);
                  const tagX = Math.max(-w / 2 + 0.1 - x, Math.min(w / 2 - 0.1 - tagW - x, rawTagX));
                  const rawTagY = y < 0 ? -(tagH + 0.36) : 0.42;
                  const tagY = Math.max(-d / 2 + 0.12 - y, Math.min(d / 2 - 0.12 - tagH - y, rawTagY));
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
                      {isSel && <circle cx={0} cy={0} r={0.68} className="atc-blip-sel-ring" />}
                      <g transform={`rotate(${deg})`}>
                        <rect
                          x={-0.42}
                          y={-0.36}
                          width={0.84}
                          height={0.72}
                          rx={0.08}
                          stroke={r.dsState === 'estopped' ? '#ff5c52' : color}
                          className="atc-blip-body"
                        />
                        <line
                          x1={0}
                          y1={0}
                          x2={0.62}
                          y2={0}
                          stroke={r.dsState === 'estopped' ? '#ff5c52' : color}
                          className="atc-blip-vector"
                        />
                      </g>
                      {/* ATC 标牌引线与信息块 */}
                      <line x1={0} y1={0} x2={tagX > 0 ? tagX : tagX + tagW} y2={tagY + 0.28} className="atc-leader" />
                      <g transform={`translate(${tagX} ${tagY})`}>
                        <rect x={0} y={0} width={tagW} height={0.76} rx={0.08} className="atc-datablock-bg" />
                        <text x={0.1} y={0.29} className="atc-datablock-line1" fill={color}>
                          {r.name} · {zoneShortCode(r.currentZoneKind)} · {yieldBadgeText(yMode)}
                        </text>
                        <text x={0.1} y={0.61} className="atc-datablock-line2">
                          {r.activeFault ? `! ${S.atcMonIntakeFault}` : (r.currentTaskLabel ?? '--').slice(0, 18)}
                        </text>
                      </g>
                    </g>
                  );
                })}
              </g>
            </svg>
          </div>

          {/* 雷达图例条 */}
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

        {/* 右侧控制/只读监看栏 + 底部物理独立全场急停坞 */}
        <aside className="atc-side-column">
          <div className="atc-side-scroll">
            {/* 主控：四区编辑器（按需展开）+ 屏幕按键板 */}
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
                {perimeter && (
                  <PerimeterCheckPanel perimeter={perimeter} compact readonlyMode={dispatch.readonlyMode} />
                )}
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
                />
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

          {/* 物理隔离的独立全场急停坞：主控/导演组/后台所有机位始终可见可按，绝不受单机选中影响 */}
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
