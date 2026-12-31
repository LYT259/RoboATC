/**
 * StageZoneEditor —— 舞台四区（表演区/互动区/安全区/进退场区）绘制、编辑与协议校验面板（§10.24 / §10.26）。
 *
 * 仅在主控（master）模式可编辑；所有外部导入 JSON 均经 validateStageZoneConfig 容错校验。
 * 安全区（safety）在协议与 UI 双层硬锁为绝对禁入（0 m/s · 硬停），不可通过界面放宽。
 */
import { useRef, useState } from 'react';
import {
  STAGE_ZONE_KINDS,
  type StageZoneConfig,
  type StageZoneKind,
  type StageZoneSpeedPolicy,
} from '@roboatc/show-protocol';
import { useI18n } from './i18n';
import { parseStageZoneConfigJson } from './stageZoneGeometry';

export type ZoneDrawTool = 'select' | 'rect' | 'polygon';

export interface StageZoneEditorProps {
  config: StageZoneConfig;
  stageSize: { widthM: number; depthM: number };
  errors: string[];
  activeTool: ZoneDrawTool;
  drawKind: StageZoneKind;
  selectedZoneId: string | null;
  draftVertexCount: number;
  onToolChange: (tool: ZoneDrawTool) => void;
  onDrawKindChange: (kind: StageZoneKind) => void;
  onSelectZone: (id: string | null) => void;
  onFinishPolygon: () => void;
  onCancelDraw: () => void;
  onRenameZone: (id: string, label: string) => void;
  onDeleteZone: (id: string) => void;
  onUpdateSpeedPolicy: (patch: Partial<StageZoneSpeedPolicy>) => void;
  onUpdatePerimeterClearance: (clearanceM: number) => void;
  onResetDefault: () => void;
  onReplaceConfig: (next: StageZoneConfig) => void;
}

export function StageZoneEditor({
  config,
  stageSize,
  errors,
  activeTool,
  drawKind,
  selectedZoneId,
  draftVertexCount,
  onToolChange,
  onDrawKindChange,
  onSelectZone,
  onFinishPolygon,
  onCancelDraw,
  onRenameZone,
  onDeleteZone,
  onUpdateSpeedPolicy,
  onUpdatePerimeterClearance,
  onResetDefault,
  onReplaceConfig,
}: StageZoneEditorProps): JSX.Element {
  const { S } = useI18n();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [importMsg, setImportMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const kindLabel = (kind: StageZoneKind): string => {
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

  const selectedZone = config.zones.find((z) => z.id === selectedZoneId) ?? null;

  const handleExport = () => {
    const blob = new Blob([JSON.stringify(config, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `stage-zones-${config.fieldMapId}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <section className="atc-card atc-zone-editor" aria-label={S.atcZoneEditorTitle}>
      <div className="atc-card-head">
        <h3>{S.atcZoneEditorTitle}</h3>
        <span className={`atc-pill ${errors.length === 0 ? 'ok' : 'bad'}`}>
          {errors.length === 0 ? S.atcZoneValidOk : S.atcZoneValidErr(errors.length)}
        </span>
      </div>

      {/* 绘图工具选择 */}
      <div className="atc-seg-row">
        <span className="seg" role="group" aria-label={S.atcZoneEditorTitle}>
          <button
            type="button"
            className={activeTool === 'select' ? 'on' : ''}
            onClick={() => onToolChange('select')}
          >
            {S.atcZoneToolSelect}
          </button>
          <button
            type="button"
            className={activeTool === 'rect' ? 'on' : ''}
            onClick={() => onToolChange('rect')}
          >
            {S.atcZoneToolRect}
          </button>
          <button
            type="button"
            className={activeTool === 'polygon' ? 'on' : ''}
            onClick={() => onToolChange('polygon')}
          >
            {S.atcZoneToolPoly}
          </button>
        </span>
      </div>

      {/* 四区类别选择（用于新绘制区域） */}
      <div className="atc-zone-kind-grid" role="radiogroup" aria-label={S.atcZoneEditorTitle}>
        {STAGE_ZONE_KINDS.map((kind) => (
          <button
            key={kind}
            type="button"
            className={`atc-kind-chip kind-${kind} ${drawKind === kind ? 'active' : ''}`}
            aria-pressed={drawKind === kind}
            onClick={() => onDrawKindChange(kind)}
          >
            <span className={`atc-swatch kind-${kind}`} aria-hidden="true" />
            <span>{kindLabel(kind)}</span>
          </button>
        ))}
      </div>

      {/* 绘图指引与多边形收口按钮 */}
      <p className="atc-hint">
        {activeTool === 'rect'
          ? S.atcZoneDrawHintRect
          : activeTool === 'polygon'
            ? S.atcZoneDrawHintPoly
            : S.atcZoneEditHint}
      </p>

      {activeTool === 'polygon' && draftVertexCount > 0 && (
        <div className="atc-inline-actions">
          <button
            type="button"
            className="show-start"
            disabled={draftVertexCount < 3}
            onClick={onFinishPolygon}
          >
            {S.atcZoneFinishPoly} ({draftVertexCount})
          </button>
          <button type="button" onClick={onCancelDraw}>
            {S.atcZoneCancelDraw}
          </button>
        </div>
      )}

      {/* 已划定分区列表 */}
      <div className="atc-subblock">
        <div className="atc-subhead">{S.atcZoneListTitle} ({config.zones.length})</div>
        <div className="atc-zone-list">
          {config.zones.map((z) => (
            <button
              key={z.id}
              type="button"
              className={`atc-zone-row ${selectedZoneId === z.id ? 'selected' : ''}`}
              onClick={() => onSelectZone(selectedZoneId === z.id ? null : z.id)}
            >
              <span className={`atc-swatch kind-${z.kind}`} aria-hidden="true" />
              <span className="atc-zone-row-name">{z.label || kindLabel(z.kind)}</span>
              <span className="atc-zone-row-meta">{kindLabel(z.kind)} · {z.polygon.length}v</span>
            </button>
          ))}
        </div>
      </div>

      {/* 选中分区属性编辑 */}
      {selectedZone && (
        <div className="atc-selected-zone">
          <label className="atc-field">
            <span>{S.atcZoneLabelPh}</span>
            <input
              type="text"
              value={selectedZone.label ?? ''}
              placeholder={kindLabel(selectedZone.kind)}
              onChange={(e) => onRenameZone(selectedZone.id, e.target.value)}
            />
          </label>
          <div className="atc-inline-actions">
            <button
              type="button"
              className="estop-btn"
              disabled={config.zones.length <= 1}
              onClick={() => onDeleteZone(selectedZone.id)}
            >
              {S.atcZoneDelete}
            </button>
          </div>
        </div>
      )}

      {/* 现场速度策略草稿（显式标记待实车确认，安全区锁定不可改） */}
      <div className="atc-subblock">
        <div className="atc-subhead">{S.atcZoneSpeedTitle}</div>
        <div className="atc-speed-grid">
          <label className="atc-field">
            <span>{S.atcZoneInterSpeed}</span>
            <input
              type="number"
              min={0.1}
              max={4.0}
              step={0.1}
              value={config.speedPolicy.interactionMaxSpeedMps}
              onChange={(e) => {
                const v = Number(e.target.value);
                if (Number.isFinite(v) && v > 0) onUpdateSpeedPolicy({ interactionMaxSpeedMps: v });
              }}
            />
          </label>
          <label className="atc-field">
            <span>{S.atcZonePerimSpeed}</span>
            <input
              type="number"
              min={0.1}
              max={2.0}
              step={0.1}
              value={config.speedPolicy.perimeterMaxSpeedMps}
              onChange={(e) => {
                const v = Number(e.target.value);
                if (Number.isFinite(v) && v > 0) onUpdateSpeedPolicy({ perimeterMaxSpeedMps: v });
              }}
            />
          </label>
          <label className="atc-field">
            <span>{S.atcZoneEntrySpeed}</span>
            <input
              type="number"
              min={0.1}
              max={3.0}
              step={0.1}
              value={config.speedPolicy.entryExitMaxSpeedMps ?? 0.6}
              onChange={(e) => {
                const v = Number(e.target.value);
                if (Number.isFinite(v) && v > 0) onUpdateSpeedPolicy({ entryExitMaxSpeedMps: v });
              }}
            />
          </label>
          <label className="atc-field">
            <span>{S.atcZonePerimClear}</span>
            <input
              type="number"
              min={0}
              max={1.5}
              step={0.05}
              value={config.perimeterClearanceM}
              onChange={(e) => {
                const v = Number(e.target.value);
                if (Number.isFinite(v) && v >= 0) onUpdatePerimeterClearance(v);
              }}
            />
          </label>
        </div>
        <p className="atc-safety-lock-note">{S.atcZoneSafetyLocked}</p>
      </div>

      {/* 校验错误列表 */}
      {errors.length > 0 && (
        <ul className="atc-error-list" role="alert">
          {errors.slice(0, 4).map((err, idx) => (
            <li key={idx}>{err}</li>
          ))}
        </ul>
      )}

      {/* 导入/导出/恢复默认 */}
      <div className="atc-inline-actions">
        <button type="button" onClick={() => fileInputRef.current?.click()}>
          {S.atcZoneImport}
        </button>
        <button type="button" onClick={handleExport}>
          {S.atcZoneExport}
        </button>
        <button type="button" onClick={onResetDefault}>
          {S.atcZoneReset}
        </button>
        <input
          ref={fileInputRef}
          type="file"
          accept=".json,application/json"
          style={{ display: 'none' }}
          onChange={async (e) => {
            const f = e.target.files?.[0];
            if (!f) return;
            const res = parseStageZoneConfigJson(await f.text(), stageSize);
            if ('error' in res) {
              setImportMsg({ ok: false, text: S.fmBadJson(res.error) });
            } else {
              onReplaceConfig(res.config);
              setImportMsg({ ok: true, text: S.atcZoneImported });
            }
            e.target.value = '';
          }}
        />
      </div>
      {importMsg && (
        <p className={`atc-hint ${importMsg.ok ? 'stat-ok' : 'stat-bad'}`} role="status">
          {importMsg.text}
        </p>
      )}
    </section>
  );
}
