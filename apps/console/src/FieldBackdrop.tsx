/**
 * FieldBackdrop —— 场地地图 SVG 底层（ADR-0008 §8.8）：底图 + AprilTag 标记 + 方格纸网格。
 * App 画布与 EditorCanvas 共用;世界坐标 y 向上,SVG y 向下 → 渲染时翻转。
 * 只负责"场地长什么样",不承担路径/机器人层。
 */
import type { FieldMap } from '@roboatc/field-model';
import { imageWorldRect } from './useFieldMap';
import { gridStep, type UnitPref } from './unitPref';

/** 底图 + 标签层（无底图无标签 → 不渲染,舞台矢量边框兜底;walls 仅数据标记——围栏视觉即场界描边） */
export function FieldBackdrop({ map }: { map: FieldMap }): JSX.Element | null {
  const rect = imageWorldRect(map);
  if (!rect && map.tags.length === 0) return null;
  return (
    <g className="field-backdrop" aria-hidden="true">
      {rect && (
        <image
          href={map.image!.url}
          x={rect.xM}
          y={-(rect.yM + rect.heightM)}
          width={rect.widthM}
          height={rect.heightM}
          preserveAspectRatio="none"
          className="field-image"
        />
      )}
      {map.tags.map((t) => (
        <g key={t.id} transform={`translate(${t.xM} ${-t.yM})`} className="field-tag">
          {/* 标签面朝向短线（yaw;有四元数才有） */}
          {t.yawRad != null && (
            <line
              x1={0} y1={0}
              x2={Math.cos(-t.yawRad) * 0.45} y2={Math.sin(-t.yawRad) * 0.45}
              className="field-tag-facing"
            />
          )}
          <rect x={-0.15} y={-0.15} width={0.3} height={0.3} className="field-tag-box" />
          <text x={0} y={0.55} textAnchor="middle" className="field-tag-label">{t.id}</text>
        </g>
      ))}
    </g>
  );
}

export interface FieldGridProps {
  w: number;
  d: number;
  unit: UnitPref;
  /** 可选网格比例尺文案（默认中性格式如 `1 grid = 1 m`，供上层按语言传入 `S.*`） */
  gridScaleLabel?: string;
}

export interface FieldGridLayout {
  vLines: Array<{ x: number; major: boolean; n: number }>;
  hLines: Array<{ y: number; major: boolean; n: number }>;
  bottomTicks: Array<{ n: number; x: number; y: number; text: string }>;
  leftTicks: Array<{ n: number; x: number; y: number; text: string }>;
  scaleNote: { x: number; y: number; text: string };
}

function gridAxis(half: number, stepM: number, majorEvery: number): Array<{ v: number; major: boolean; n: number }> {
  const out: Array<{ v: number; major: boolean; n: number }> = [];
  for (let v = Math.ceil(-half / stepM) * stepM, n = Math.round(v / stepM); v <= half + 1e-9; v += stepM, n++) {
    out.push({ v, major: n % majorEvery === 0, n });
  }
  return out;
}

/** 计算网格线、边缘主刻度与比例尺角注的世界坐标布局（比例尺位于右上外缘，与底边主刻度零重叠） */
export function computeFieldGridLayout(
  w: number,
  d: number,
  unit: UnitPref,
  gridScaleLabel?: string,
): FieldGridLayout {
  const { stepM, label } = gridStep(unit);
  const majorEvery = unit === 'in' ? 12 : 5;
  const tick = (n: number): string => (unit === 'ft' ? `${n}′` : unit === 'in' ? `${n}″` : `${n}m`);
  const vLines = gridAxis(w / 2, stepM, majorEvery).map(({ v, major, n }) => ({ x: v, major, n }));
  const hLines = gridAxis(d / 2, stepM, majorEvery).map(({ v, major, n }) => ({ y: v, major, n }));
  return {
    vLines,
    hLines,
    bottomTicks: vLines.filter((l) => l.major && l.n !== 0).map((l) => ({ n: l.n, x: l.x, y: d / 2 + 0.38, text: tick(l.n) })),
    leftTicks: hLines.filter((l) => l.major && l.n !== 0).map((l) => ({ n: l.n, x: -w / 2 - 0.12, y: -l.y + 0.08, text: tick(l.n) })),
    scaleNote: { x: w / 2 - 0.1, y: -d / 2 - 0.22, text: gridScaleLabel ?? `1 grid = ${label}` },
  };
}

/** 方格纸网格（§3c 2026-08-27;2026-08-30 进 2D 演出视图+英寸单位）：格距 1m/1ft/1in,
 *  主线每 5 格(英寸 = 每 12 格即 1ft,避免刻度海) + 边缘刻度 + 右上外缘比例尺角注。
 *  纯展示层（pointer-events:none）不挡航点/拖柄。 */
export function FieldGrid({ w, d, unit, gridScaleLabel }: FieldGridProps): JSX.Element {
  const { vLines, hLines, bottomTicks, leftTicks, scaleNote } = computeFieldGridLayout(
    w,
    d,
    unit,
    gridScaleLabel,
  );
  return (
    <g className="field-grid" aria-hidden="true">
      {hLines.map((l) => (
        <line key={`h${l.n}`} x1={-w / 2} y1={-l.y} x2={w / 2} y2={-l.y} className={l.major ? 'grid-major' : 'grid-minor'} />
      ))}
      {vLines.map((l) => (
        <line key={`v${l.n}`} x1={l.x} y1={-d / 2} x2={l.x} y2={d / 2} className={l.major ? 'grid-major' : 'grid-minor'} />
      ))}
      {/* 底边刻度:每 majorEvery 格标一次 */}
      {bottomTicks.map((t) => (
        <text key={`vt${t.n}`} x={t.x} y={t.y} textAnchor="middle" className="grid-label">
          {t.text}
        </text>
      ))}
      {leftTicks.map((t) => (
        <text key={`ht${t.n}`} x={t.x} y={t.y} textAnchor="end" className="grid-label">
          {t.text}
        </text>
      ))}
      {/* 右上外缘比例尺角注：与底边 5m 等主刻度零撞字，且无硬编码中文 */}
      <text x={scaleNote.x} y={scaleNote.y} textAnchor="end" className="grid-note">
        {scaleNote.text}
      </text>
    </g>
  );
}
