/**
 * useRobotFootprints —— 机器人含保险杠外廓尺寸与伴读元数据持久化 Hook（§10.9，路线 4 · 第二轮抽离）。
 *
 * 100% 保持原 `App.tsx` 的 `localStorage` 键名、范围校验（0.15~3.0m / 1~99999）与损坏缓存容错语义。
 */
import { useCallback, useState } from 'react';
import type { ImportedExternalPath, RobotFootprint } from '@roboatc/field-model';
import { persistedSet } from '../appStorage';
import type { DiagRobotFootprintEntry } from '../diagnostics';

const FOOTPRINTS_STORAGE_KEY = 'roboatc.robots.footprints.v1';
const FOOTPRINT_META_STORAGE_KEY = 'roboatc.robots.footprintMeta.v1';

function loadStoredFootprints(): Map<number, RobotFootprint> {
  const out = new Map<number, RobotFootprint>();
  try {
    const raw = localStorage.getItem(FOOTPRINTS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object') {
        for (const [k, v] of Object.entries(parsed)) {
          const team = Number(k);
          const fp = v as Partial<RobotFootprint> | null;
          if (
            Number.isInteger(team) &&
            team >= 1 &&
            team <= 99999 &&
            fp &&
            typeof fp.lengthM === 'number' &&
            Number.isFinite(fp.lengthM) &&
            fp.lengthM >= 0.15 &&
            fp.lengthM <= 3.0 &&
            typeof fp.widthM === 'number' &&
            Number.isFinite(fp.widthM) &&
            fp.widthM >= 0.15 &&
            fp.widthM <= 3.0
          ) {
            out.set(team, { lengthM: fp.lengthM, widthM: fp.widthM });
          }
        }
      }
    }
  } catch {
    /* 损坏缓存静默退回默认足迹 */
  }
  return out;
}

function loadStoredFootprintMeta(): Map<number, DiagRobotFootprintEntry> {
  const out = new Map<number, DiagRobotFootprintEntry>();
  try {
    const raw = localStorage.getItem(FOOTPRINT_META_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, Partial<DiagRobotFootprintEntry>>;
      if (parsed && typeof parsed === 'object') {
        for (const [k, v] of Object.entries(parsed)) {
          const team = Number(k);
          if (
            Number.isInteger(team) &&
            team >= 1 &&
            team <= 99999 &&
            v &&
            typeof v.lengthM === 'number' &&
            Number.isFinite(v.lengthM) &&
            typeof v.widthM === 'number' &&
            Number.isFinite(v.widthM)
          ) {
            out.set(team, {
              robot: team,
              lengthM: v.lengthM,
              widthM: v.widthM,
              bumperOffsetM: v.bumperOffsetM ?? null,
              source: typeof v.source === 'string' ? v.source : 'default',
              sourceDetail: typeof v.sourceDetail === 'string' ? v.sourceDetail : null,
              holonomic: typeof v.holonomic === 'boolean' ? v.holonomic : null,
              massKg: typeof v.massKg === 'number' && Number.isFinite(v.massKg) ? v.massKg : null,
              maxDriveSpeedMps:
                typeof v.maxDriveSpeedMps === 'number' && Number.isFinite(v.maxDriveSpeedMps)
                  ? v.maxDriveSpeedMps
                  : null,
            });
          }
        }
      }
    }
  } catch {
    /* 损坏缓存静默忽略 */
  }
  return out;
}

export interface RobotFootprintsApi {
  footprintsByRobot: Map<number, RobotFootprint>;
  footprintMetaByRobot: Map<number, DiagRobotFootprintEntry>;
  recordImportedFootprint: (imported: ImportedExternalPath) => void;
  setRobotFootprint: (team: number, footprint: RobotFootprint) => void;
}

export function useRobotFootprints(): RobotFootprintsApi {
  const [footprintsByRobot, setFootprintsByRobot] = useState<Map<number, RobotFootprint>>(loadStoredFootprints);
  const [footprintMetaByRobot, setFootprintMetaByRobot] = useState<Map<number, DiagRobotFootprintEntry>>(
    loadStoredFootprintMeta,
  );

  const recordImportedFootprint = useCallback((imported: ImportedExternalPath): void => {
    const team = imported.path.robot;
    setFootprintsByRobot((prev) => {
      const next = new Map(prev);
      next.set(team, imported.footprint);
      const obj: Record<string, RobotFootprint> = {};
      for (const [k, v] of next.entries()) obj[String(k)] = v;
      persistedSet(FOOTPRINTS_STORAGE_KEY, JSON.stringify(obj));
      return next;
    });
    setFootprintMetaByRobot((prev) => {
      const next = new Map(prev);
      next.set(team, {
        robot: team,
        lengthM: imported.footprint.lengthM,
        widthM: imported.footprint.widthM,
        bumperOffsetM: imported.bumperOffsetM,
        source: imported.footprintSource,
        sourceDetail: imported.companionSettings
          ? imported.companionSettings.format
          : imported.format,
        holonomic: imported.holonomic,
        massKg: imported.companionSettings?.massKg ?? null,
        maxDriveSpeedMps: imported.companionSettings?.maxDriveSpeedMps ?? null,
      });
      const obj: Record<string, DiagRobotFootprintEntry> = {};
      for (const [k, v] of next.entries()) obj[String(k)] = v;
      persistedSet(FOOTPRINT_META_STORAGE_KEY, JSON.stringify(obj));
      return next;
    });
  }, []);

  const setRobotFootprint = useCallback((team: number, footprint: RobotFootprint): void => {
    if (!Number.isInteger(team) || team < 1 || team > 99999) return;
    if (!Number.isFinite(footprint.lengthM) || !Number.isFinite(footprint.widthM)) return;
    const clamped: RobotFootprint = {
      lengthM: Math.round(Math.min(3.0, Math.max(0.15, footprint.lengthM)) * 100) / 100,
      widthM: Math.round(Math.min(3.0, Math.max(0.15, footprint.widthM)) * 100) / 100,
    };
    setFootprintsByRobot((prev) => {
      const next = new Map(prev);
      next.set(team, clamped);
      const obj: Record<string, RobotFootprint> = {};
      for (const [k, v] of next.entries()) obj[String(k)] = v;
      persistedSet(FOOTPRINTS_STORAGE_KEY, JSON.stringify(obj));
      return next;
    });
    setFootprintMetaByRobot((prev) => {
      const next = new Map(prev);
      const existing = prev.get(team);
      next.set(team, {
        robot: team,
        lengthM: clamped.lengthM,
        widthM: clamped.widthM,
        bumperOffsetM: existing?.bumperOffsetM ?? null,
        source: 'robot-profile',
        sourceDetail: 'manual-override',
        holonomic: existing?.holonomic ?? null,
        massKg: existing?.massKg ?? null,
        maxDriveSpeedMps: existing?.maxDriveSpeedMps ?? null,
      });
      const obj: Record<string, DiagRobotFootprintEntry> = {};
      for (const [k, v] of next.entries()) obj[String(k)] = v;
      persistedSet(FOOTPRINT_META_STORAGE_KEY, JSON.stringify(obj));
      return next;
    });
  }, []);

  return { footprintsByRobot, footprintMetaByRobot, recordImportedFootprint, setRobotFootprint };
}
