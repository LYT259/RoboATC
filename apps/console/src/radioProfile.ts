/**
 * radioProfile — 机器人档案中的 Radio 型号持久化（ADR-0016 / ADR-0032）与前端零延迟网段预览。
 *
 * - 持久化到 localStorage['roboatc.robots.radios']（每台车保存最近刷写或手工登记的 Radio 型号标签）
 * - 纯数学队号网段/Cudy 默认参数预览与 @roboatc/radio-flasher 保持逐字节口径一致
 */

export type RadioModelId = 'om5p' | 'vh109' | 'wcp-v2' | 'wcp-v2-cn' | 'cudy-tr1200';

export interface SavedRadioRecord {
  model: RadioModelId;
  label: string;
  updatedAtMs: number;
  lastFirmware?: string;
  lastRioMac?: string;
}

const STORAGE_KEY = 'roboatc.robots.radios';

export function loadRadioProfiles(): Record<number, SavedRadioRecord> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return {};
    const out: Record<number, SavedRadioRecord> = {};
    for (const [k, v] of Object.entries(parsed)) {
      const team = Number(k);
      if (!Number.isInteger(team) || team < 1 || team > 99999) continue;
      if (!v || typeof v !== 'object') continue;
      const rec = v as Partial<SavedRadioRecord>;
      if (
        rec.model &&
        ['om5p', 'vh109', 'wcp-v2', 'wcp-v2-cn', 'cudy-tr1200'].includes(rec.model) &&
        typeof rec.label === 'string'
      ) {
        out[team] = {
          model: rec.model,
          label: rec.label,
          updatedAtMs: typeof rec.updatedAtMs === 'number' ? rec.updatedAtMs : Date.now(),
          lastFirmware: typeof rec.lastFirmware === 'string' ? rec.lastFirmware : undefined,
          lastRioMac: typeof rec.lastRioMac === 'string' ? rec.lastRioMac : undefined,
        };
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function saveRadioProfile(team: number, record: SavedRadioRecord): Record<number, SavedRadioRecord> {
  const map = loadRadioProfiles();
  map[team] = record;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch {
    /* 存储配额满静默 */
  }
  return map;
}

export interface PreviewSubnet {
  valid: boolean;
  radioIp: string;
  rioIp: string;
  hostAliasIp: string;
  netmask: string;
  error?: string;
}

/** 前端零延迟队号网段预览（支持 1–5 位队号，上限 25499；如 1023 → 10.10.23.1，12288 → 10.122.88.1） */
export function previewTeamSubnet(team: number): PreviewSubnet {
  if (!Number.isInteger(team) || team < 1 || team > 25499) {
    return {
      valid: false,
      radioIp: '—',
      rioIp: '—',
      hostAliasIp: '—',
      netmask: '255.255.255.0',
      error: '1–25499',
    };
  }
  const hi = Math.floor(team / 100);
  const lo = team % 100;
  return {
    valid: true,
    radioIp: `10.${hi}.${lo}.1`,
    rioIp: `10.${hi}.${lo}.2`,
    hostAliasIp: `10.${hi}.${lo}.5`,
    netmask: '255.255.255.0',
  };
}

/** Cudy 教程默认凭据推导（管理员密码=队号重复两遍，5G SSID=组别-队号） */
export function previewCudyDefaults(team: number, groupPrefix: string): {
  adminPassword: string;
  wifiPassword: string;
  ssid5g: string;
  wpaShortWarning: boolean;
} {
  const t = Number.isInteger(team) && team > 0 ? String(team) : '1023';
  const repeated = `${t}${t}`;
  const padded = t.length < 4 ? t.padStart(4, '0').repeat(2) : repeated;
  const clean = groupPrefix.trim().replace(/[^a-zA-Z0-9_-]/g, '');
  return {
    adminPassword: repeated,
    wifiPassword: repeated.length >= 8 ? repeated : padded,
    ssid5g: clean ? `${clean}-${t}` : `FRC-${t}`,
    wpaShortWarning: repeated.length < 8,
  };
}

export const RADIO_MODEL_SHORT: Record<RadioModelId, string> = {
  om5p: 'OM5P',
  vh109: 'VH-109',
  'wcp-v2': 'WCP V2 (2212)',
  'wcp-v2-cn': 'WCP V2 CN (2806)',
  'cudy-tr1200': 'Cudy TR1200',
};
