/**
 * hotReload —— §9.2 排练期路径热重载核心引擎（Wave 1 独立模块，零新增外部依赖）。
 *
 * 设计红线与安全不变量：
 *  1. 100% 复用既有 externalImport（PathPlanner `.path` + `settings.json`、Choreo `.traj`、
 *     GhostAuto / RoboATC JSON）、膨胀 OBB-SAT 干涉预检与 stageZones 舞台四区安全区复核；
 *  2. 严格 fail-closed 安全门 `evaluateHotReloadGate`：
 *     仅限 `showPhase === 'idle' && !estopLatched && !showModeLocked && !perimeterRunning`
 *     才允许应用（或回滚）热重载；在 `armed`/`running`/`held`/`stopped`/急停/演出模式锁/巡边中
 *     或任何未知/非法安全上下文下，一律拦截并将新版本挂入 `pending` 队列，绝不静默覆写运行中轨迹；
 *  3. 损坏/非法/超限文件（JSON 语法错、非有限数、时间戳倒退、超过单文件体积上限等）严格 fail-closed
 *     拒收，完整保留上一版已知良好路径与有效回滚快照；
 *  4. 稳定内容指纹采用纯 TS 实现的标准 SHA-256（同步、确定性、浏览器与 Node 逐字节一致），零外部依赖。
 */
import type {
  RobotFootprint,
  RobotShowPath,
  Show,
  StageConfig,
  Waypoint,
} from './index.ts';
import { DEFAULT_FOOTPRINT, DEFAULT_STAGE } from './index.ts';
import {
  DEFAULT_BUMPER_MARGIN_M,
  buildInterferenceInputsFromShow,
  checkMultiRobotInterference,
  importExternalPath,
  parsePathPlannerSettings,
  shortestAngleDeltaRad,
  type BumperInterferenceOptions,
  type CompanionRobotSettings,
  type ExternalImportErrorCode,
  type ExternalImportOptions,
  type ImportedExternalPath,
  type InterferenceRobotInput,
  type MarginInflationMode,
  type MultiRobotInterferenceReport,
  type PairInterferenceSummary,
} from './externalImport.ts';
import type { StageOperationMode, StageZoneConfig } from './stageZones.ts';

/* ============================================================
 * 常量与默认上限
 * ============================================================ */

/** 单文件体积默认上限（2 MiB，防超大畸形文件阻塞主线程或耗尽内存） */
export const HOT_RELOAD_MAX_FILE_BYTES = 2 * 1024 * 1024;

/** 伴读 settings.json 体积上限（256 KiB） */
export const HOT_RELOAD_MAX_SETTINGS_BYTES = 256 * 1024;

/** 解析后单条路径允许的最大航点数上限 */
export const HOT_RELOAD_MAX_WAYPOINTS = 50_000;

/** 默认去抖窗口（毫秒） */
export const HOT_RELOAD_DEFAULT_DEBOUNCE_MS = 250;

/** 默认 FileSystemFileHandle 轮询周期（毫秒） */
export const HOT_RELOAD_DEFAULT_POLL_INTERVAL_MS = 800;

/** 安全门拦截时的统一核心提示前缀（验收契约） */
export const HOT_RELOAD_PENDING_NOTICE_ZH = '有新版待应用，请先停演进入空闲态';

/* ============================================================
 * 稳定内容指纹（纯 TS 标准 SHA-256，同步、确定性、零外部依赖）
 * ============================================================ */

const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
] as const;

let cachedTextEncoder: { encode(input?: string): Uint8Array } | null = null;
function getTextEncoder(): { encode(input?: string): Uint8Array } {
  if (!cachedTextEncoder) cachedTextEncoder = new TextEncoder();
  return cachedTextEncoder;
}

function rotr32(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

/** 计算字符串的精确 UTF-8 字节长度 */
export function utf8ByteLength(text: string): number {
  return getTextEncoder().encode(text).byteLength;
}

/** 纯 JS 同步标准 SHA-256（返回 64 位小写十六进制摘要） */
export function sha256Hex(input: string | Uint8Array): string {
  const bytes = typeof input === 'string' ? getTextEncoder().encode(input) : input;
  const bitLen = bytes.length * 8;
  // 填充至 64 字节（512 位）整数倍：0x80 + 零填充 + 64 位大端位长度
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes, 0);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  const hiBits = Math.floor(bitLen / 0x1_0000_0000);
  const loBits = bitLen >>> 0;
  view.setUint32(paddedLen - 8, hiBits, false);
  view.setUint32(paddedLen - 4, loBits, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = rotr32(w15, 7) ^ rotr32(w15, 18) ^ (w15 >>> 3);
      const s1 = rotr32(w2, 17) ^ rotr32(w2, 19) ^ (w2 >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const s1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const s0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((v) => v.toString(16).padStart(8, '0'))
    .join('');
}

/**
 * 计算路径文件（及可选伴读 `settings.json`）的稳定内容指纹。
 * 统一规范 CRLF/CR 换行符，防止仅因跨平台行尾差异触发误重载；
 * 伴读 `settings.json` 发生变动时同步生成新指纹以触发保险杠与干涉复核。
 */
export function computePathContentFingerprint(
  pathContent: string,
  companionSettingsText?: string | null,
): string {
  const normPath = pathContent.replace(/\r\n?/g, '\n');
  const normSettings =
    typeof companionSettingsText === 'string' && companionSettingsText.length > 0
      ? companionSettingsText.replace(/\r\n?/g, '\n')
      : '';
  const payload = `path:${normPath.length}:${normPath}\0settings:${normSettings.length}:${normSettings}`;
  return `sha256:${sha256Hex(payload)}`;
}

/** 截断展示短指纹（如 `a1b2c3d4`） */
export function shortFingerprint(fingerprint: string | null | undefined, len = 8): string {
  if (!fingerprint) return '—';
  const raw = fingerprint.startsWith('sha256:') ? fingerprint.slice(7) : fingerprint;
  return raw.slice(0, Math.max(4, len));
}

/* ============================================================
 * 严格 fail-closed 安全门（evaluateHotReloadGate）
 * ============================================================ */

/** 演出阶段枚举（覆盖 console useShow 与 show-protocol RobotHealth.showState 全部取值） */
export type HotReloadShowPhase = 'idle' | 'armed' | 'running' | 'held' | 'stopped';

export interface HotReloadSafetyContext {
  showPhase: HotReloadShowPhase;
  estopLatched: boolean;
  showModeLocked: boolean;
  perimeterRunning: boolean;
}

export type HotReloadGateBlockReason =
  | 'invalid_safety_context'
  | 'estop_latched'
  | 'show_mode_locked'
  | 'perimeter_running'
  | 'show_phase_armed'
  | 'show_phase_running'
  | 'show_phase_held'
  | 'show_phase_stopped'
  | 'unknown_show_phase';

export interface HotReloadGateDecision {
  /** 严格 fail-closed：仅当 idle && !estop && !showModeLocked && !perimeterRunning 为 true */
  allowed: boolean;
  /** 最高优先级阻断原因（allowed=true 时为 null） */
  reason: HotReloadGateBlockReason | null;
  /** 命中的全部阻断原因（按安全优先级排序） */
  reasons: HotReloadGateBlockReason[];
  /** 操作员可读说明（阻断时必含「有新版待应用，请先停演进入空闲态」） */
  message: string;
}

export const HOT_RELOAD_GATE_REASON_LABELS_ZH: Record<HotReloadGateBlockReason, string> = {
  invalid_safety_context: '安全上下文缺失或非法',
  estop_latched: '全场急停已锁存',
  show_mode_locked: '演出模式已锁定',
  perimeter_running: '正在执行低速巡边自检',
  show_phase_armed: '演出已装载待发（armed）',
  show_phase_running: '演出正在运行（running）',
  show_phase_held: '演出暂停保持中（held）',
  show_phase_stopped: '演出处于停演归位态（stopped）',
  unknown_show_phase: '未知演出阶段',
};

/**
 * 评估是否允许将外部路径热重载应用（或回滚）到当前演出编排。
 *
 * 严格 fail-closed：
 *  - **仅限** `showPhase === 'idle' && estopLatched === false && showModeLocked === false && perimeterRunning === false`
 *    返回 `allowed: true`；
 *  - 其余任意状态（`armed`/`running`/`held`/`stopped`/急停/演出模式锁/巡边中/缺失或未知值）
 *    一律返回 `allowed: false`，由调用方挂入 `pending` 队列并提示「有新版待应用，请先停演进入空闲态」。
 */
export function evaluateHotReloadGate(
  context: HotReloadSafetyContext | null | undefined,
): HotReloadGateDecision {
  if (!context || typeof context !== 'object') {
    return {
      allowed: false,
      reason: 'invalid_safety_context',
      reasons: ['invalid_safety_context'],
      message: `${HOT_RELOAD_PENDING_NOTICE_ZH}（${HOT_RELOAD_GATE_REASON_LABELS_ZH.invalid_safety_context}）`,
    };
  }

  const reasons: HotReloadGateBlockReason[] = [];

  if (context.estopLatched !== false) {
    reasons.push('estop_latched');
  }
  if (context.showModeLocked !== false) {
    reasons.push('show_mode_locked');
  }
  if (context.perimeterRunning !== false) {
    reasons.push('perimeter_running');
  }

  if (context.showPhase !== 'idle') {
    switch (context.showPhase) {
      case 'armed':
        reasons.push('show_phase_armed');
        break;
      case 'running':
        reasons.push('show_phase_running');
        break;
      case 'held':
        reasons.push('show_phase_held');
        break;
      case 'stopped':
        reasons.push('show_phase_stopped');
        break;
      default:
        reasons.push('unknown_show_phase');
        break;
    }
  }

  if (reasons.length === 0) {
    return {
      allowed: true,
      reason: null,
      reasons: [],
      message: '当前处于空闲未锁定状态，允许应用热重载',
    };
  }

  const detail = reasons.map((r) => HOT_RELOAD_GATE_REASON_LABELS_ZH[r]).join('、');
  return {
    allowed: false,
    reason: reasons[0]!,
    reasons,
    message: `${HOT_RELOAD_PENDING_NOTICE_ZH}（${detail}）`,
  };
}

/* ============================================================
 * 外部路径热重载 fail-closed 校验与解析
 * ============================================================ */

export type HotReloadValidationErrorCode =
  | ExternalImportErrorCode
  | 'FILE_TOO_LARGE'
  | 'SETTINGS_TOO_LARGE'
  | 'INVALID_SETTINGS'
  | 'TOO_MANY_WAYPOINTS'
  | 'INVALID_PATH_DATA'
  | 'NULL_BYTE_DETECTED';

export interface HotReloadValidationError {
  code: HotReloadValidationErrorCode;
  message: string;
  field?: string;
}

export type HotReloadParseResult =
  | {
      ok: true;
      fingerprint: string;
      byteLength: number;
      imported: ImportedExternalPath;
      companionSettings: CompanionRobotSettings | null;
    }
  | {
      ok: false;
      fingerprint: string;
      byteLength: number;
      error: HotReloadValidationError;
    };

export interface HotReloadParseOptions extends ExternalImportOptions {
  /** 单路径文件允许的最大字节数（默认 2 MiB） */
  maxFileBytes?: number;
  /** 伴读 settings.json 允许的最大字节数（默认 256 KiB） */
  maxSettingsBytes?: number;
  /** 单条路径允许的最大航点数（默认 50,000） */
  maxWaypoints?: number;
}

function validateWaypointsStrict(
  waypoints: readonly Waypoint[],
  maxWaypoints: number,
): HotReloadValidationError | null {
  if (!Array.isArray(waypoints) || waypoints.length < 2) {
    return {
      code: 'INSUFFICIENT_WAYPOINTS',
      message: '解析后的路径至少需要 2 个有效航点',
      field: 'waypoints',
    };
  }
  if (waypoints.length > maxWaypoints) {
    return {
      code: 'TOO_MANY_WAYPOINTS',
      message: `路径航点数 ${waypoints.length} 超出安全上限 ${maxWaypoints}`,
      field: 'waypoints',
    };
  }

  let prevT = -1;
  for (let i = 0; i < waypoints.length; i++) {
    const wp = waypoints[i]!;
    if (
      !wp ||
      typeof wp !== 'object' ||
      !Number.isFinite(wp.xM) ||
      !Number.isFinite(wp.yM) ||
      !Number.isFinite(wp.headingRad) ||
      !Number.isFinite(wp.tShowUs)
    ) {
      return {
        code: 'INVALID_NUMBER',
        message: `航点[${i}] 包含非有限数值（NaN/Infinity）`,
        field: `waypoints[${i}]`,
      };
    }
    if (wp.tShowUs < 0) {
      return {
        code: 'INVALID_TIMESTAMPS',
        message: `航点[${i}] 时刻 ${wp.tShowUs} 为负值`,
        field: `waypoints[${i}].tShowUs`,
      };
    }
    if (wp.tShowUs < prevT) {
      return {
        code: 'INVALID_TIMESTAMPS',
        message: `航点[${i}] 时刻倒退（${wp.tShowUs} < ${prevT}）`,
        field: `waypoints[${i}].tShowUs`,
      };
    }
    prevT = wp.tShowUs;
  }
  return null;
}

/**
 * 严格 fail-closed 解析并校验热重载候选路径文件（及可选伴读 `settings.json`）。
 * 任意超限、含 NUL 字节、JSON 损坏、非有限数、时间戳倒退或尺寸越界均明确拒收。
 */
export function parseHotReloadCandidate(
  rawPathText: string,
  options: HotReloadParseOptions = {},
): HotReloadParseResult {
  const maxFileBytes =
    typeof options.maxFileBytes === 'number' &&
    Number.isFinite(options.maxFileBytes) &&
    options.maxFileBytes > 0
      ? Math.floor(options.maxFileBytes)
      : HOT_RELOAD_MAX_FILE_BYTES;
  const maxSettingsBytes =
    typeof options.maxSettingsBytes === 'number' &&
    Number.isFinite(options.maxSettingsBytes) &&
    options.maxSettingsBytes > 0
      ? Math.floor(options.maxSettingsBytes)
      : HOT_RELOAD_MAX_SETTINGS_BYTES;
  const maxWaypoints =
    typeof options.maxWaypoints === 'number' &&
    Number.isFinite(options.maxWaypoints) &&
    options.maxWaypoints >= 2
      ? Math.floor(options.maxWaypoints)
      : HOT_RELOAD_MAX_WAYPOINTS;

  const settingsText =
    typeof options.companionSettingsInput === 'string' ? options.companionSettingsInput : null;

  if (typeof rawPathText !== 'string') {
    return {
      ok: false,
      fingerprint: 'sha256:invalid',
      byteLength: 0,
      error: {
        code: 'EMPTY_INPUT',
        message: '路径文件内容必须为字符串',
      },
    };
  }

  const byteLength = utf8ByteLength(rawPathText);
  if (byteLength === 0 || rawPathText.trim().length === 0) {
    return {
      ok: false,
      fingerprint: computePathContentFingerprint(rawPathText, settingsText),
      byteLength,
      error: {
        code: 'EMPTY_INPUT',
        message: '路径文件内容为空',
      },
    };
  }

  if (byteLength > maxFileBytes) {
    // 体积超限时只取截断头尾做诊断指纹，绝不完整编码/解析超大畸形输入
    const head = rawPathText.slice(0, 256);
    const tail = rawPathText.slice(-256);
    const oversizeFp = `sha256:${sha256Hex(`oversize:${byteLength}:${head}:${tail}`)}`;
    return {
      ok: false,
      fingerprint: oversizeFp,
      byteLength,
      error: {
        code: 'FILE_TOO_LARGE',
        message: `路径文件体积 ${byteLength} 字节超出上限 ${maxFileBytes} 字节，已拒收并保留旧版路径`,
      },
    };
  }

  const fingerprint = computePathContentFingerprint(rawPathText, settingsText);

  if (rawPathText.includes('\0')) {
    return {
      ok: false,
      fingerprint,
      byteLength,
      error: {
        code: 'NULL_BYTE_DETECTED',
        message: '路径文件包含非法 NUL 字节，疑似二进制损坏文件',
      },
    };
  }

  // 校验可选伴读 settings.json
  let resolvedSettings: CompanionRobotSettings | null = options.companionSettings ?? null;
  if (settingsText !== null && settingsText.trim().length > 0) {
    const settingsBytes = utf8ByteLength(settingsText);
    if (settingsBytes > maxSettingsBytes) {
      return {
        ok: false,
        fingerprint,
        byteLength,
        error: {
          code: 'SETTINGS_TOO_LARGE',
          message: `伴读 settings.json 体积 ${settingsBytes} 字节超出上限 ${maxSettingsBytes} 字节`,
          field: 'companionSettingsInput',
        },
      };
    }
    if (settingsText.includes('\0')) {
      return {
        ok: false,
        fingerprint,
        byteLength,
        error: {
          code: 'NULL_BYTE_DETECTED',
          message: '伴读 settings.json 包含非法 NUL 字节',
          field: 'companionSettingsInput',
        },
      };
    }
    const parsedSettings = parsePathPlannerSettings(settingsText);
    if (!parsedSettings.ok) {
      return {
        ok: false,
        fingerprint,
        byteLength,
        error: {
          code: 'INVALID_SETTINGS',
          message: `伴读 settings.json 无效（${parsedSettings.error.code}）：${parsedSettings.error.message}`,
          field: parsedSettings.error.field,
        },
      };
    }
    resolvedSettings = parsedSettings.value;
  }

  // 100% 复用既有外部路径导入解析器（PathPlanner / Choreo / GhostAuto / RoboATC JSON）
  const importRes = importExternalPath(rawPathText, {
    ...options,
    companionSettings: resolvedSettings,
    companionSettingsInput: undefined,
  });

  if (!importRes.ok) {
    return {
      ok: false,
      fingerprint,
      byteLength,
      error: {
        code: importRes.error.code,
        message: importRes.error.message,
        ...(importRes.error.field ? { field: importRes.error.field } : {}),
      },
    };
  }

  const imported = importRes.value;
  const wpErr = validateWaypointsStrict(imported.path.waypoints, maxWaypoints);
  if (wpErr) {
    return {
      ok: false,
      fingerprint,
      byteLength,
      error: wpErr,
    };
  }

  if (
    !Number.isFinite(imported.durationS) ||
    imported.durationS < 0 ||
    !Number.isFinite(imported.pathLengthM) ||
    imported.pathLengthM < 0 ||
    !Number.isFinite(imported.footprint.lengthM) ||
    imported.footprint.lengthM <= 0 ||
    !Number.isFinite(imported.footprint.widthM) ||
    imported.footprint.widthM <= 0 ||
    !Number.isFinite(imported.bumperOffsetM.xM) ||
    !Number.isFinite(imported.bumperOffsetM.yM)
  ) {
    return {
      ok: false,
      fingerprint,
      byteLength,
      error: {
        code: 'INVALID_PATH_DATA',
        message: '解析后的路径几何或保险杠参数包含非有限值',
      },
    };
  }

  return {
    ok: true,
    fingerprint,
    byteLength,
    imported,
    companionSettings: resolvedSettings,
  };
}

/* ============================================================
 * 路径统计与热重载 Diff 引擎（含膨胀 OBB-SAT 干涉与舞台四区复核）
 * ============================================================ */

export interface PathSummaryMetrics {
  waypointCount: number;
  durationS: number;
  pathLengthM: number;
  maxSpeedMps: number;
  eventCount: number;
  startPose: { xM: number; yM: number; headingRad: number } | null;
  endPose: { xM: number; yM: number; headingRad: number } | null;
}

/** 精确计算一条 RobotShowPath 的几何与速度统计 */
export function computePathSummaryMetrics(
  path: RobotShowPath | null | undefined,
): PathSummaryMetrics {
  const wps = path?.waypoints ?? [];
  if (wps.length === 0) {
    return {
      waypointCount: 0,
      durationS: 0,
      pathLengthM: 0,
      maxSpeedMps: 0,
      eventCount: 0,
      startPose: null,
      endPose: null,
    };
  }

  const first = wps[0]!;
  const last = wps[wps.length - 1]!;
  let pathLengthM = 0;
  let maxSpeedMps = 0;
  let eventCount = 0;

  for (let i = 0; i < wps.length; i++) {
    if (wps[i]!.event) eventCount++;
    if (i === 0) continue;
    const prev = wps[i - 1]!;
    const curr = wps[i]!;
    const segLen = Math.hypot(curr.xM - prev.xM, curr.yM - prev.yM);
    if (Number.isFinite(segLen)) {
      pathLengthM += segLen;
      const dtS = (curr.tShowUs - prev.tShowUs) / 1e6;
      if (dtS > 1e-6) {
        const speed = segLen / dtS;
        if (Number.isFinite(speed) && speed > maxSpeedMps) {
          maxSpeedMps = speed;
        }
      }
    }
  }

  const durationS = Math.max(0, (last.tShowUs - first.tShowUs) / 1e6);

  return {
    waypointCount: wps.length,
    durationS,
    pathLengthM,
    maxSpeedMps,
    eventCount,
    startPose: { xM: first.xM, yM: first.yM, headingRad: first.headingRad },
    endPose: { xM: last.xM, yM: last.yM, headingRad: last.headingRad },
  };
}

export interface HotReloadDiffOptions {
  /** 当前演出的各机真实保险杠外廓表 */
  footprintsByRobot?: ReadonlyMap<number, RobotFootprint>;
  /** 当前演出的各机保险杠偏置表（可选） */
  bumperOffsetsByRobot?: ReadonlyMap<number, { xM: number; yM: number }>;
  /** 上一版文件指纹（若有） */
  beforeFingerprint?: string | null;
  /** 新版文件指纹 */
  afterFingerprint?: string;
  /** 保险杠安全裕度（米，默认 DEFAULT_BUMPER_MARGIN_M = 0.15m） */
  marginM?: number;
  /** 裕度膨胀口径（默认 shared-clearance） */
  marginMode?: MarginInflationMode;
  /** OBB-SAT 时间轴采样步长（秒，默认 0.02s = 50Hz） */
  sampleIntervalS?: number;
  /** 舞台物理尺寸（默认 DEFAULT_STAGE） */
  stage?: StageConfig;
  /** 舞台四区配置（提供时逐帧复核安全区合规性） */
  stageZones?: StageZoneConfig;
  /** 四区复核模式（默认 'show'） */
  zoneMode?: StageOperationMode;
  /** 首尾是否允许途经进退场区（默认 false） */
  allowEntryExitTransit?: boolean;
}

export interface HotReloadPathDiff {
  robot: number;
  hasPreviousPath: boolean;
  beforeFingerprint: string | null;
  afterFingerprint: string;

  /** 航点与几何变化 */
  waypointsBefore: number;
  waypointsAfter: number;
  waypointsDelta: number;
  durationBeforeS: number;
  durationAfterS: number;
  durationDeltaS: number;
  pathLengthBeforeM: number;
  pathLengthAfterM: number;
  pathLengthDeltaM: number;

  /** 起终点漂移（米 / 弧度） */
  startDriftM: number;
  startHeadingDriftRad: number;
  endDriftM: number;
  endHeadingDriftRad: number;

  /** 最大线速度变化（m/s） */
  maxSpeedBeforeMps: number;
  maxSpeedAfterMps: number;
  maxSpeedDeltaMps: number;

  /** 事件标记数变化 */
  eventCountBefore: number;
  eventCountAfter: number;

  /** 膨胀 OBB-SAT 多机干涉对比（before → after） */
  interferenceBeforeCount: number;
  interferenceAfterCount: number;
  interferenceDelta: number;
  physicalCollisionsBefore: number;
  physicalCollisionsAfter: number;
  minClearanceBeforeM: number;
  minClearanceAfterM: number;
  newConflictPairs: PairInterferenceSummary[];
  resolvedConflictPairs: Array<{ robotA: number; robotB: number }>;
  afterConflicts: PairInterferenceSummary[];

  /** 舞台四区安全区合规性对比（before → after） */
  zoneCompliantBefore: boolean;
  zoneCompliantAfter: boolean;
  allZonesCompliantBefore: boolean;
  allZonesCompliantAfter: boolean;
  zoneViolationsBeforeCount: number;
  zoneViolationsAfterCount: number;
  targetMinSafetyClearanceBeforeM: number;
  targetMinSafetyClearanceAfterM: number;
  firstZoneViolationMessage: string | null;

  /** 风险综合标志 */
  hasNewInterference: boolean;
  hasNewZoneViolation: boolean;
  hasNewRisk: boolean;
  hasAnySafetyIssue: boolean;

  /** 紧凑可读摘要 */
  summaryLine: string;

  /** 完整前/后干涉与四区复核报告（复用 checkMultiRobotInterference） */
  beforeReport: MultiRobotInterferenceReport;
  afterReport: MultiRobotInterferenceReport;
}

function pairKey(a: number, b: number): string {
  return a < b ? `${a}-${b}` : `${b}-${a}`;
}

function conflictSeverity(status: PairInterferenceSummary['status']): number {
  if (status === 'collision') return 2;
  if (status === 'margin-intrusion') return 1;
  return 0;
}

function buildBeforeInputs(
  show: Show,
  footprintsByRobot: ReadonlyMap<number, RobotFootprint>,
  bumperOffsetsByRobot?: ReadonlyMap<number, { xM: number; yM: number }>,
): InterferenceRobotInput[] {
  const inputs = buildInterferenceInputsFromShow(show, footprintsByRobot);
  if (!bumperOffsetsByRobot || bumperOffsetsByRobot.size === 0) return inputs;
  return inputs.map((item) => {
    const offset = bumperOffsetsByRobot.get(item.robot);
    return offset ? { ...item, bumperOffsetM: offset } : item;
  });
}

function buildDiffSummaryLine(d: {
  robot: number;
  waypointsBefore: number;
  waypointsAfter: number;
  durationBeforeS: number;
  durationAfterS: number;
  startDriftM: number;
  endDriftM: number;
  maxSpeedAfterMps: number;
  interferenceBeforeCount: number;
  interferenceAfterCount: number;
  zoneCompliantAfter: boolean;
}): string {
  const parts = [
    `#${d.robot}`,
    `航点 ${d.waypointsBefore}→${d.waypointsAfter}`,
    `时长 ${d.durationBeforeS.toFixed(1)}s→${d.durationAfterS.toFixed(1)}s`,
    `起/终漂移 ${d.startDriftM.toFixed(2)}/${d.endDriftM.toFixed(2)}m`,
    `峰值速 ${d.maxSpeedAfterMps.toFixed(2)}m/s`,
    `干涉 ${d.interferenceBeforeCount}→${d.interferenceAfterCount}`,
    d.zoneCompliantAfter ? '四区合规' : '四区违例',
  ];
  return parts.join(' · ');
}

/**
 * 对比「当前演出 Show」与「候选热重载路径」的全部几何、速度、膨胀 OBB-SAT 干涉与舞台四区合规性。
 */
export function evaluateHotReloadDiff(
  currentShow: Show,
  candidate: ImportedExternalPath,
  options: HotReloadDiffOptions = {},
): HotReloadPathDiff {
  const robot = candidate.path.robot;
  const beforePath = currentShow.paths.find((p) => p.robot === robot) ?? null;
  const beforeMetrics = computePathSummaryMetrics(beforePath);
  const afterMetrics = computePathSummaryMetrics(candidate.path);

  const hasPreviousPath = beforePath !== null && beforePath.waypoints.length > 0;
  const startDriftM =
    hasPreviousPath && beforeMetrics.startPose && afterMetrics.startPose
      ? Math.hypot(
          afterMetrics.startPose.xM - beforeMetrics.startPose.xM,
          afterMetrics.startPose.yM - beforeMetrics.startPose.yM,
        )
      : 0;
  const startHeadingDriftRad =
    hasPreviousPath && beforeMetrics.startPose && afterMetrics.startPose
      ? Math.abs(
          shortestAngleDeltaRad(
            beforeMetrics.startPose.headingRad,
            afterMetrics.startPose.headingRad,
          ),
        )
      : 0;
  const endDriftM =
    hasPreviousPath && beforeMetrics.endPose && afterMetrics.endPose
      ? Math.hypot(
          afterMetrics.endPose.xM - beforeMetrics.endPose.xM,
          afterMetrics.endPose.yM - beforeMetrics.endPose.yM,
        )
      : 0;
  const endHeadingDriftRad =
    hasPreviousPath && beforeMetrics.endPose && afterMetrics.endPose
      ? Math.abs(
          shortestAngleDeltaRad(
            beforeMetrics.endPose.headingRad,
            afterMetrics.endPose.headingRad,
          ),
        )
      : 0;

  const fpMap = new Map<number, RobotFootprint>();
  if (options.footprintsByRobot) {
    for (const [team, fp] of options.footprintsByRobot.entries()) {
      fpMap.set(team, fp);
    }
  }

  const checkOpts: BumperInterferenceOptions = {
    marginM: options.marginM ?? DEFAULT_BUMPER_MARGIN_M,
    marginMode: options.marginMode ?? 'shared-clearance',
    sampleIntervalS: options.sampleIntervalS ?? 0.02,
    stage: options.stage ?? DEFAULT_STAGE,
    stageZones: options.stageZones ?? currentShow.stageZones,
    zoneMode: options.zoneMode ?? 'show',
    allowEntryExitTransit: options.allowEntryExitTransit ?? false,
  };

  const beforeInputs = buildBeforeInputs(currentShow, fpMap, options.bumperOffsetsByRobot);
  const overrideInput: InterferenceRobotInput = {
    robot,
    path: candidate.path,
    footprint: candidate.footprint,
    bumperOffsetM: candidate.bumperOffsetM,
  };
  const afterInputsBase = buildInterferenceInputsFromShow(currentShow, fpMap, [overrideInput]);
  const afterInputs = options.bumperOffsetsByRobot
    ? afterInputsBase.map((item) => {
        if (item.robot === robot) return item;
        const offset = options.bumperOffsetsByRobot!.get(item.robot);
        return offset ? { ...item, bumperOffsetM: offset } : item;
      })
    : afterInputsBase;

  const beforeReport = checkMultiRobotInterference(beforeInputs, checkOpts);
  const afterReport = checkMultiRobotInterference(afterInputs, checkOpts);

  const beforePairMap = new Map<string, PairInterferenceSummary>();
  for (const p of beforeReport.pairs) {
    beforePairMap.set(pairKey(p.robotA, p.robotB), p);
  }
  const afterPairMap = new Map<string, PairInterferenceSummary>();
  for (const p of afterReport.pairs) {
    afterPairMap.set(pairKey(p.robotA, p.robotB), p);
  }

  const newConflictPairs: PairInterferenceSummary[] = [];
  for (const p of afterReport.conflicts) {
    const prev = beforePairMap.get(pairKey(p.robotA, p.robotB));
    const prevSev = prev ? conflictSeverity(prev.status) : 0;
    const nextSev = conflictSeverity(p.status);
    if (nextSev > prevSev) {
      newConflictPairs.push(p);
    }
  }

  const resolvedConflictPairs: Array<{ robotA: number; robotB: number }> = [];
  for (const p of beforeReport.conflicts) {
    const next = afterPairMap.get(pairKey(p.robotA, p.robotB));
    if (!next || next.status === 'safe') {
      resolvedConflictPairs.push({ robotA: p.robotA, robotB: p.robotB });
    }
  }

  const physicalCollisionsBefore = beforeReport.conflicts.filter(
    (p) => p.status === 'collision',
  ).length;
  const physicalCollisionsAfter = afterReport.conflicts.filter(
    (p) => p.status === 'collision',
  ).length;

  const beforeTargetZone = beforeReport.zoneAudits.find((z) => z.robot === robot);
  const afterTargetZone = afterReport.zoneAudits.find((z) => z.robot === robot);

  const zoneCompliantBefore = beforeTargetZone ? beforeTargetZone.ok : true;
  const zoneCompliantAfter = afterTargetZone ? afterTargetZone.ok : true;
  const allZonesCompliantBefore = beforeReport.zoneAudits.every((z) => z.ok);
  const allZonesCompliantAfter = afterReport.zoneAudits.every((z) => z.ok);

  const zoneViolationsBeforeCount = beforeTargetZone ? beforeTargetZone.violationCount : 0;
  const zoneViolationsAfterCount = afterTargetZone ? afterTargetZone.violationCount : 0;
  const targetMinSafetyClearanceBeforeM = beforeTargetZone
    ? beforeTargetZone.minSafetyClearanceM
    : Number.POSITIVE_INFINITY;
  const targetMinSafetyClearanceAfterM = afterTargetZone
    ? afterTargetZone.minSafetyClearanceM
    : Number.POSITIVE_INFINITY;
  const firstZoneViolationMessage = afterTargetZone?.firstViolationMessage ?? null;

  const interferenceBeforeCount = beforeReport.conflicts.length;
  const interferenceAfterCount = afterReport.conflicts.length;
  const interferenceDelta = interferenceAfterCount - interferenceBeforeCount;

  const hasNewInterference =
    newConflictPairs.length > 0 ||
    interferenceAfterCount > interferenceBeforeCount ||
    physicalCollisionsAfter > physicalCollisionsBefore;
  const hasNewZoneViolation =
    !zoneCompliantAfter && (zoneCompliantBefore || zoneViolationsAfterCount > zoneViolationsBeforeCount);
  const hasNewRisk = hasNewInterference || hasNewZoneViolation || !zoneCompliantAfter;
  const hasAnySafetyIssue = interferenceAfterCount > 0 || !allZonesCompliantAfter;

  const afterMaxSpeed = Math.max(afterMetrics.maxSpeedMps, candidate.sampleStats.maxSpeedMps);
  const afterEventCount = Math.max(afterMetrics.eventCount, candidate.events.length);

  const summaryLine = buildDiffSummaryLine({
    robot,
    waypointsBefore: beforeMetrics.waypointCount,
    waypointsAfter: afterMetrics.waypointCount,
    durationBeforeS: beforeMetrics.durationS,
    durationAfterS: afterMetrics.durationS,
    startDriftM,
    endDriftM,
    maxSpeedAfterMps: afterMaxSpeed,
    interferenceBeforeCount,
    interferenceAfterCount,
    zoneCompliantAfter,
  });

  return {
    robot,
    hasPreviousPath,
    beforeFingerprint: options.beforeFingerprint ?? null,
    afterFingerprint: options.afterFingerprint ?? computePathContentFingerprint(JSON.stringify(candidate.path)),

    waypointsBefore: beforeMetrics.waypointCount,
    waypointsAfter: afterMetrics.waypointCount,
    waypointsDelta: afterMetrics.waypointCount - beforeMetrics.waypointCount,
    durationBeforeS: beforeMetrics.durationS,
    durationAfterS: afterMetrics.durationS,
    durationDeltaS: afterMetrics.durationS - beforeMetrics.durationS,
    pathLengthBeforeM: beforeMetrics.pathLengthM,
    pathLengthAfterM: afterMetrics.pathLengthM,
    pathLengthDeltaM: afterMetrics.pathLengthM - beforeMetrics.pathLengthM,

    startDriftM,
    startHeadingDriftRad,
    endDriftM,
    endHeadingDriftRad,

    maxSpeedBeforeMps: beforeMetrics.maxSpeedMps,
    maxSpeedAfterMps: afterMaxSpeed,
    maxSpeedDeltaMps: afterMaxSpeed - beforeMetrics.maxSpeedMps,

    eventCountBefore: beforeMetrics.eventCount,
    eventCountAfter: afterEventCount,

    interferenceBeforeCount,
    interferenceAfterCount,
    interferenceDelta,
    physicalCollisionsBefore,
    physicalCollisionsAfter,
    minClearanceBeforeM: beforeReport.minActualClearanceM,
    minClearanceAfterM: afterReport.minActualClearanceM,
    newConflictPairs,
    resolvedConflictPairs,
    afterConflicts: afterReport.conflicts,

    zoneCompliantBefore,
    zoneCompliantAfter,
    allZonesCompliantBefore,
    allZonesCompliantAfter,
    zoneViolationsBeforeCount,
    zoneViolationsAfterCount,
    targetMinSafetyClearanceBeforeM,
    targetMinSafetyClearanceAfterM,
    firstZoneViolationMessage,

    hasNewInterference,
    hasNewZoneViolation,
    hasNewRisk,
    hasAnySafetyIssue,

    summaryLine,
    beforeReport,
    afterReport,
  };
}

/* ============================================================
 * 纯不可变应用与回滚快照辅助（零副作用，安全门外层调用）
 * ============================================================ */

export interface HotReloadRollbackSnapshot {
  id: string;
  watchId: string;
  filename: string;
  robot: number;
  appliedAtMs: number;
  appliedFingerprint: string;
  previousFingerprint: string | null;
  /** 应用前的单机路径深拷贝（null 表示该机原本不在 Show 中） */
  previousPath: RobotShowPath | null;
  /** 应用前的整场演出总时长（微秒） */
  previousDurationShowUs: number;
  /** 应用前的单机保险杠尺寸（null 表示原本未显式记录） */
  previousFootprint: RobotFootprint | null;
  /** 应用前的单机保险杠偏置（null 表示原本未显式记录） */
  previousBumperOffsetM: { xM: number; yM: number } | null;
  /** 当次热重载的 diff 摘要 */
  diffSummaryLine: string;
}

function clonePath(path: RobotShowPath): RobotShowPath {
  return {
    robot: path.robot,
    waypoints: path.waypoints.map((wp) => ({
      xM: wp.xM,
      yM: wp.yM,
      headingRad: wp.headingRad,
      tShowUs: wp.tShowUs,
      ...(wp.event ? { event: { ...wp.event } } : {}),
    })),
  };
}

function computeShowDurationUs(paths: readonly RobotShowPath[], fallbackUs: number): number {
  let maxUs = 0;
  for (const p of paths) {
    const last = p.waypoints[p.waypoints.length - 1];
    if (last && Number.isFinite(last.tShowUs) && last.tShowUs > maxUs) {
      maxUs = last.tShowUs;
    }
  }
  return maxUs > 0 ? maxUs : fallbackUs;
}

/**
 * 不可变地将已通过校验的热重载路径合入 Show，并返回可供一键回滚的完整快照。
 * 注意：调用方必须先通过 `evaluateHotReloadGate(safety).allowed === true` 门禁！
 */
export function applyHotReloadToShow(params: {
  show: Show;
  imported: ImportedExternalPath;
  watchId: string;
  filename: string;
  appliedFingerprint: string;
  previousFingerprint: string | null;
  diffSummaryLine: string;
  footprintsByRobot?: ReadonlyMap<number, RobotFootprint>;
  bumperOffsetsByRobot?: ReadonlyMap<number, { xM: number; yM: number }>;
  snapshotId: string;
  appliedAtMs: number;
}): {
  nextShow: Show;
  nextFootprint: RobotFootprint;
  nextBumperOffsetM: { xM: number; yM: number };
  rollbackSnapshot: HotReloadRollbackSnapshot;
} {
  const { show, imported } = params;
  const robot = imported.path.robot;
  const existingIdx = show.paths.findIndex((p) => p.robot === robot);
  const existingPath = existingIdx >= 0 ? show.paths[existingIdx]! : null;
  const existingFp = params.footprintsByRobot?.get(robot) ?? null;
  const existingOffset = params.bumperOffsetsByRobot?.get(robot) ?? null;

  const clonedNew = clonePath(imported.path);
  const nextPaths =
    existingIdx >= 0
      ? show.paths.map((p, idx) => (idx === existingIdx ? clonedNew : p))
      : [...show.paths, clonedNew];

  const nextShow: Show = {
    ...show,
    paths: nextPaths,
    durationShowUs: computeShowDurationUs(nextPaths, show.durationShowUs),
  };

  const rollbackSnapshot: HotReloadRollbackSnapshot = {
    id: params.snapshotId,
    watchId: params.watchId,
    filename: params.filename,
    robot,
    appliedAtMs: params.appliedAtMs,
    appliedFingerprint: params.appliedFingerprint,
    previousFingerprint: params.previousFingerprint,
    previousPath: existingPath ? clonePath(existingPath) : null,
    previousDurationShowUs: show.durationShowUs,
    previousFootprint: existingFp ? { ...existingFp } : null,
    previousBumperOffsetM: existingOffset ? { ...existingOffset } : null,
    diffSummaryLine: params.diffSummaryLine,
  };

  return {
    nextShow,
    nextFootprint: { ...imported.footprint },
    nextBumperOffsetM: { ...imported.bumperOffsetM },
    rollbackSnapshot,
  };
}

/**
 * 不可变地根据 `HotReloadRollbackSnapshot` 精确回滚上一版路径与保险杠尺寸。
 * 注意：调用方必须先通过 `evaluateHotReloadGate(safety).allowed === true` 门禁！
 */
export function rollbackHotReloadOnShow(
  show: Show,
  snapshot: HotReloadRollbackSnapshot,
): {
  nextShow: Show;
  restoredPath: RobotShowPath | null;
  restoredFootprint: RobotFootprint;
  restoredBumperOffsetM: { xM: number; yM: number };
} {
  const robot = snapshot.robot;
  let nextPaths: RobotShowPath[];
  if (snapshot.previousPath) {
    const clonedPrev = clonePath(snapshot.previousPath);
    const idx = show.paths.findIndex((p) => p.robot === robot);
    nextPaths =
      idx >= 0
        ? show.paths.map((p, i) => (i === idx ? clonedPrev : p))
        : [...show.paths, clonedPrev];
  } else {
    nextPaths = show.paths.filter((p) => p.robot !== robot);
  }

  const nextShow: Show = {
    ...show,
    paths: nextPaths,
    durationShowUs:
      snapshot.previousDurationShowUs > 0
        ? snapshot.previousDurationShowUs
        : computeShowDurationUs(nextPaths, show.durationShowUs),
  };

  return {
    nextShow,
    restoredPath: snapshot.previousPath ? clonePath(snapshot.previousPath) : null,
    restoredFootprint: snapshot.previousFootprint
      ? { ...snapshot.previousFootprint }
      : { ...DEFAULT_FOOTPRINT },
    restoredBumperOffsetM: snapshot.previousBumperOffsetM
      ? { ...snapshot.previousBumperOffsetM }
      : { xM: 0, yM: 0 },
  };
}
