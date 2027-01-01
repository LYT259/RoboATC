/**
 * rioLogPull —— §10.6 机器人端 `.wpilog` 日志拉取纯 TS 客户端、二进制魔数/记录解析器与状态机工具。
 *
 * 设计要点：
 *  - 零外部依赖，浏览器 / WKWebView / Node strip-only 均可直接运行；
 *  - 队号 → 默认地址换算（LAN `10.TE.AM.2` / USB `172.22.11.2`）与严格输入校验（拒绝命令注入与路径穿越）；
 *  - 内置 WPILOG v1.0（allwpilib `DataLog` / `wpilog.ts` 同源线格式）二进制头校验与记录解析器：
 *    可直接将拉取或本地直选的 `.wpilog` 字节流解析为 `useReplay().loadText(...)` 兼容 JSONL
 *    与 `diagnostics.ts` 白名单脱敏附件对象（绝不携带本地绝对路径）；
 *  - 状态机（`idle → listing → pulling → ready → error`）与严格有界历史列表（`MAX_PULL_HISTORY = 50`）。
 */
import type { RobotId } from '@roboatc/show-protocol';

export const DEFAULT_RIO_LOG_BRIDGE_URL = 'http://127.0.0.1:18710';
export const RIO_USB_HOST = '172.22.11.2';
export const ALLOWED_RIO_LOG_DIRS = ['/U/logs', '/home/lvuser/logs', '/media/sda1/logs'] as const;
export const MAX_PULL_HISTORY = 50;
export const MAX_WPILOG_BROWSER_BYTES = 64 * 1024 * 1024;
export const MAX_WPILOG_EXTRA_HEADER_BYTES = 1024 * 1024;
export const WPILOG_MAGIC = 'WPILOG';
export const WPILOG_VERSION_1_0 = 0x0100;

export type RioTargetMode = 'lan' | 'usb' | 'custom';
export type RioLogPullPhase = 'idle' | 'listing' | 'pulling' | 'ready' | 'error';
export type RioLogItemStatus = 'remote' | 'pulled' | 'skipped' | 'invalid' | 'failed' | 'local';
export type RioLogSource = 'bridge' | 'local-file';

export interface RioTargetConfig {
  mode: RioTargetMode;
  team: number;
  customHost: string;
}

export interface ResolvedRioTarget {
  mode: RioTargetMode;
  host: string;
  team: number | null;
}

export interface WpilogHeaderInfo {
  version: number;
  versionLabel: string;
  extraHeaderSize: number;
  extraHeader: string;
}

export type WpilogHeaderValidationResult =
  | { ok: true; header: WpilogHeaderInfo }
  | { ok: false; code: string; error: string };

export interface WpilogParsedEntry {
  id: number;
  name: string;
  type: string;
  metadata: string;
  sampleCount: number;
}

export interface WpilogSummary {
  header: WpilogHeaderInfo;
  entryCount: number;
  recordCount: number;
  dataRecordCount: number;
  controlRecordCount: number;
  minTimestampUs: number | null;
  maxTimestampUs: number | null;
  durationMs: number;
  teams: RobotId[];
  poseSampleCount: number;
  mechSampleCount: number;
  eventCount: number;
  batteryMinVolts: number | null;
  truncated: boolean;
  entries: WpilogParsedEntry[];
}

export type WpilogParseResult =
  | { ok: true; summary: WpilogSummary; replayJsonl: string }
  | { ok: false; code: string; error: string };

export interface WpilogReplayPayload {
  fileName: string;
  bytes: Uint8Array;
  sha256: string | null;
  team: number | null;
  source: RioLogSource;
  summary: WpilogSummary;
  /** 可直接喂给 `useReplay().loadText(replayJsonl)` 的 ShowLogRecord v1 JSONL */
  replayJsonl: string;
}

export interface WpilogDiagnosticAttachment {
  /** 仅纯文件名（不含任何本地绝对路径，满足 §10.22 脱敏白名单） */
  fileName: string;
  bytes: Uint8Array;
  sizeBytes: number;
  sha256: string;
  team: number | null;
  source: RioLogSource;
  pulledAtIso: string;
  summary: WpilogSummary;
  /** 供诊断包 manifest / post-show-report 摘录的脱敏 Markdown 摘要 */
  summaryMarkdown: string;
  /** 若包含可回放位姿样本，同时附带兼容 JSONL */
  replayJsonl: string | null;
}

export interface RioLogItem {
  name: string;
  remoteDir: string;
  size: number;
  mtimeMs: number;
  mtimeIso: string;
  source: RioLogSource;
  status: RioLogItemStatus;
  alreadyPulled: boolean;
  sha256: string | null;
  header: WpilogHeaderInfo | null;
  summary: WpilogSummary | null;
  error: string | null;
  /** 本地直选或刚下载的文件字节（供一键载入回放 / 附入诊断包复用） */
  localBytes?: Uint8Array;
  /** 缓存的回放 JSONL（与 localBytes 同步失效，避免重复解析） */
  replayJsonl?: string | null;
}

export interface PullHistoryEntry {
  id: string;
  atIso: string;
  fileName: string;
  team: number | null;
  host: string;
  source: RioLogSource;
  status: Exclude<RioLogItemStatus, 'remote'>;
  size: number;
  sha256: string | null;
  error: string | null;
}

export interface BridgeHealthInfo {
  ok: true;
  mode: 'ssh' | 'mock';
  host: string;
  port: number;
  outDirName: string;
  maxFileSizeBytes: number;
  indexedCount: number;
  uptimeMs: number;
}

export interface BridgeListResponse {
  ok: boolean;
  mode?: 'ssh' | 'mock';
  target?: { host: string; team: number | null; transport: string };
  files?: Array<{
    name: string;
    remoteDir: string;
    size: number;
    mtimeMs: number;
    mtimeIso: string;
    alreadyPulled: boolean;
    localSize?: number | null;
    localSha256?: string | null;
  }>;
  rejectedCount?: number;
  code?: string;
  error?: string;
}

export interface BridgePullItemResult {
  name: string;
  remoteDir: string;
  status: 'pulled' | 'skipped' | 'invalid' | 'failed';
  reason?: string;
  size: number;
  mtimeMs?: number;
  sha256: string | null;
  header?: WpilogHeaderInfo;
  code?: string;
  error?: string;
}

export interface BridgePullResponse {
  ok: boolean;
  mode?: 'ssh' | 'mock';
  target?: { host: string; team: number | null; transport: string };
  summary?: {
    total: number;
    pulled: number;
    skipped: number;
    invalid: number;
    failed: number;
  };
  items?: BridgePullItemResult[];
  code?: string;
  error?: string;
}

// ============================================================
// 输入校验与队号地址换算
// ============================================================

const SHELL_META_RE = /[\x00-\x1f\x7f;&|`$()<>'"\\!{}*?[\]~#\s]/;
const VALID_IPV4_OCTET_RE = /^(?:0|[1-9][0-9]{0,2})$/;
const VALID_HOSTNAME_RE =
  /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?))*$/;
const VALID_LOG_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,172}\.wpilog$/;

export function validateTeamNumber(
  raw: number | string,
): { ok: true; team: number } | { ok: false; error: string } {
  const n = typeof raw === 'string' && raw.trim() !== '' ? Number(raw.trim()) : Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 25599) {
    return { ok: false, error: '队号必须为 1–25599 的整数' };
  }
  return { ok: true, team: n };
}

export function teamToRioLanHost(team: number): string {
  const checked = validateTeamNumber(team);
  if (!checked.ok) throw new Error(checked.error);
  const hi = Math.floor(checked.team / 100);
  const lo = checked.team % 100;
  return `10.${hi}.${lo}.2`;
}

export function isValidIpv4(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  for (const part of parts) {
    if (!VALID_IPV4_OCTET_RE.test(part)) return false;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return false;
  }
  return true;
}

export function validateRioHost(
  rawHost: string,
): { ok: true; host: string } | { ok: false; error: string } {
  if (typeof rawHost !== 'string' || rawHost.length === 0 || rawHost.length > 253) {
    return { ok: false, error: '主机地址不能为空且长度须 ≤253' };
  }
  if (SHELL_META_RE.test(rawHost)) {
    return { ok: false, error: '主机地址含非法空白、控制字符或 shell 元字符' };
  }
  if (rawHost.startsWith('-') || rawHost.startsWith('.') || rawHost.endsWith('.')) {
    return { ok: false, error: '主机地址禁止以 - 或 . 开头/结尾' };
  }
  if (/^[0-9.]+$/.test(rawHost)) {
    if (!isValidIpv4(rawHost)) {
      return { ok: false, error: `非法 IPv4 地址：${rawHost}` };
    }
    return { ok: true, host: rawHost };
  }
  if (!VALID_HOSTNAME_RE.test(rawHost)) {
    return { ok: false, error: `非法主机名：${rawHost}` };
  }
  return { ok: true, host: rawHost };
}

export function resolveRioTarget(
  cfg: RioTargetConfig,
): { ok: true; target: ResolvedRioTarget } | { ok: false; error: string } {
  if (cfg.mode === 'usb') {
    const tc = validateTeamNumber(cfg.team);
    return {
      ok: true,
      target: {
        mode: 'usb',
        host: RIO_USB_HOST,
        team: tc.ok ? tc.team : null,
      },
    };
  }
  if (cfg.mode === 'lan') {
    const tc = validateTeamNumber(cfg.team);
    if (!tc.ok) return tc;
    return {
      ok: true,
      target: {
        mode: 'lan',
        host: teamToRioLanHost(tc.team),
        team: tc.team,
      },
    };
  }
  const hc = validateRioHost(cfg.customHost.trim());
  if (!hc.ok) return hc;
  const tc = validateTeamNumber(cfg.team);
  return {
    ok: true,
    target: {
      mode: 'custom',
      host: hc.host,
      team: tc.ok ? tc.team : null,
    },
  };
}

export function validateLogFileName(
  rawName: string,
): { ok: true; name: string } | { ok: false; error: string } {
  if (typeof rawName !== 'string' || rawName.length === 0 || rawName.length > 180) {
    return { ok: false, error: '日志文件名长度无效' };
  }
  if (rawName.includes('/') || rawName.includes('\\') || rawName.includes('..') || rawName.includes(':')) {
    return { ok: false, error: '文件名禁止包含路径分隔符或 .. 穿越序列' };
  }
  if (SHELL_META_RE.test(rawName)) {
    return { ok: false, error: '文件名含非法控制字符或 shell 元字符' };
  }
  if (rawName.startsWith('-') || rawName.startsWith('.')) {
    return { ok: false, error: '文件名禁止以 - 或 . 开头' };
  }
  if (!rawName.endsWith('.wpilog') || !VALID_LOG_FILENAME_RE.test(rawName)) {
    return { ok: false, error: '仅允许 ASCII 命名的 .wpilog 文件' };
  }
  return { ok: true, name: rawName };
}

/** 仅允许本机回环 HTTP 服务地址（防止 SSRF 或意外连向公网/非本机地址） */
export function validateBridgeUrl(
  rawUrl: string,
): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!trimmed) {
    return { ok: false, error: '本地拉取服务地址不能为空' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: '本地拉取服务 URL 格式无效' };
  }
  if (parsed.protocol !== 'http:') {
    return { ok: false, error: '本地拉取服务仅支持 http:// 回环协议' };
  }
  if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
    return { ok: false, error: '本地拉取服务仅允许连接 127.0.0.1 或 localhost' };
  }
  if (parsed.username || parsed.password || parsed.pathname !== '/' && parsed.pathname !== '') {
    return { ok: false, error: '本地拉取服务 URL 不得包含凭据或子路径' };
  }
  const portNum = parsed.port ? Number(parsed.port) : 80;
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    return { ok: false, error: '本地拉取服务端口无效' };
  }
  return { ok: true, url: `http://${parsed.hostname}:${portNum}` };
}

/** 去除本地文件路径仅保留安全 basename（用于脱敏日志/本地文件直选展示） */
export function sanitizeLogBaseName(raw: string): string {
  const normalized = raw.replace(/\\/g, '/');
  const parts = normalized.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? 'robot.wpilog';
}

// ============================================================
// WPILOG v1.0 魔数校验与二进制解析（兼容 `wpilog.ts` 与 roboRIO DataLog）
// ============================================================

const WPILOG_MAGIC_CODES = [0x57, 0x50, 0x49, 0x4c, 0x4f, 0x47] as const;

export function validateWpilogHeader(bytes: Uint8Array): WpilogHeaderValidationResult {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 12) {
    return {
      ok: false,
      code: 'WPILOG_TRUNCATED',
      error: `文件过短（${bytes?.byteLength ?? 0} B < 12 B），不是合法 WPILOG 文件`,
    };
  }
  for (let i = 0; i < 6; i++) {
    if (bytes[i] !== WPILOG_MAGIC_CODES[i]) {
      return {
        ok: false,
        code: 'INVALID_WPILOG_MAGIC',
        error: 'WPILOG 6 字节魔数校验失败（文件头不是 "WPILOG"）',
      };
    }
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = dv.getUint16(6, true);
  if (version !== WPILOG_VERSION_1_0) {
    return {
      ok: false,
      code: 'UNSUPPORTED_WPILOG_VERSION',
      error: `不支持的 WPILOG 版本 0x${version.toString(16).padStart(4, '0')}（仅支持 0x0100 / v1.0）`,
    };
  }
  const extraHeaderSize = dv.getUint32(8, true);
  if (extraHeaderSize > MAX_WPILOG_EXTRA_HEADER_BYTES || 12 + extraHeaderSize > bytes.byteLength) {
    return {
      ok: false,
      code: 'INVALID_WPILOG_EXTRA_HEADER',
      error: `WPILOG extraHeaderSize=${extraHeaderSize} 超出文件边界（${bytes.byteLength} B）`,
    };
  }
  const extraHeader = new TextDecoder('utf-8', { fatal: false }).decode(
    bytes.subarray(12, 12 + extraHeaderSize),
  );
  const major = (version >>> 8) & 0xff;
  const minor = version & 0xff;
  return {
    ok: true,
    header: {
      version,
      versionLabel: `${major}.${minor}`,
      extraHeaderSize,
      extraHeader,
    },
  };
}

function readUnsignedLe(bytes: Uint8Array, offset: number, len: number): number {
  let val = 0;
  let mult = 1;
  for (let i = 0; i < len; i++) {
    val += (bytes[offset + i] ?? 0) * mult;
    mult *= 256;
  }
  return val;
}

function readLenPrefixedString(
  bytes: Uint8Array,
  offset: number,
  end: number,
  decoder: TextDecoder,
): { value: string; nextOffset: number } | null {
  if (offset + 4 > end) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const byteLen = dv.getUint32(offset, true);
  const strStart = offset + 4;
  const strEnd = strStart + byteLen;
  if (strEnd > end) return null;
  return {
    value: decoder.decode(bytes.subarray(strStart, strEnd)),
    nextOffset: strEnd,
  };
}

function decodeWpilogStringPayload(payload: Uint8Array, decoder: TextDecoder): string {
  // 兼容 apps/console/src/wpilog.ts（u32LE 长度前缀）与 WPILib DataLog（裸 UTF-8）
  if (payload.byteLength >= 4) {
    const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    const len = dv.getUint32(0, true);
    if (len === payload.byteLength - 4) {
      return decoder.decode(payload.subarray(4));
    }
  }
  return decoder.decode(payload);
}

function extractTeamFromEntryName(name: string, fallbackTeam: number): RobotId {
  const clean = name.replace(/^\/+/, '');
  const m = /^(?:NT:\/?)?(?:robots?\/)?([1-9][0-9]{0,4})\//.exec(clean);
  if (m) {
    const parsed = Number(m[1]);
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 25599) return parsed;
  }
  return fallbackTeam;
}

function isBatteryEntry(name: string): boolean {
  return /(?:^|\/)(?:batteryVolts|batteryVoltage|BatteryVoltage)$/i.test(name);
}

function isShowClockEntry(name: string): boolean {
  return /(?:^|\/)showClock\/s$/i.test(name);
}

function isShowEventEntry(name: string): boolean {
  return /(?:^|\/)show\/events$/i.test(name);
}

function isPoseEntryName(name: string): boolean {
  return /(?:^|\/)(?:Pose2d|pose|RobotPose|Odometry\/Robot|Field\/Robot)$/i.test(name);
}

/**
 * 解析 WPILOG v1.0 字节流并生成兼容 `useReplay().loadText(...)` 的 JSONL。
 * 与 `apps/console/src/wpilog.ts` 及 `wpilog-export.ts` 线格式逐字节对齐，同时兼容 roboRIO 原生 DataLog。
 */
export function parseWpilogBytes(
  bytes: Uint8Array,
  options: { defaultTeam?: number; maxRecords?: number; fileName?: string } = {},
): WpilogParseResult {
  const hdr = validateWpilogHeader(bytes);
  if (!hdr.ok) return hdr;

  const fallbackTeam =
    typeof options.defaultTeam === 'number' &&
    Number.isInteger(options.defaultTeam) &&
    options.defaultTeam >= 1 &&
    options.defaultTeam <= 25599
      ? options.defaultTeam
      : 8810;
  const maxRecords = options.maxRecords ?? 500_000;
  const decoder = new TextDecoder('utf-8', { fatal: false });
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  const entriesMap = new Map<number, WpilogParsedEntry>();
  const teamsSet = new Set<RobotId>();
  const poseRecords: Array<{
    tRecMs: number;
    tShowUs: number;
    robot: RobotId;
    xM: number;
    yM: number;
    headingRad: number;
    priority: number; // 2 = 4元pose含showTime, 1 = struct:Pose2d
  }> = [];
  const dsRecords: Array<{ tRecMs: number; team: RobotId; batteryVolts: number }> = [];
  const showEvents: Array<{ tRecMs: number; event: string }> = [];
  const mechRecords: Array<{ tRecMs: number; robot: RobotId; channel: string; value: number }> = [];

  let latestShowClockUs = 0;
  let recordCount = 0;
  let dataRecordCount = 0;
  let controlRecordCount = 0;
  let minTimestampUs: number | null = null;
  let maxTimestampUs: number | null = null;
  let batteryMinVolts: number | null = null;
  let truncated = false;

  let pos = 12 + hdr.header.extraHeaderSize;
  const totalLen = bytes.byteLength;

  while (pos < totalLen && recordCount < maxRecords) {
    const headerFirst = bytes[pos]!;
    const entryLen = (headerFirst & 0x03) + 1;
    const sizeLen = ((headerFirst >> 2) & 0x03) + 1;
    const tsLen = ((headerFirst >> 4) & 0x07) + 1;
    const metaBytes = 1 + entryLen + sizeLen + tsLen;
    if (pos + metaBytes > totalLen) {
      truncated = true;
      break;
    }

    const entryId = readUnsignedLe(bytes, pos + 1, entryLen);
    const payloadSize = readUnsignedLe(bytes, pos + 1 + entryLen, sizeLen);
    const timestampUs = readUnsignedLe(bytes, pos + 1 + entryLen + sizeLen, tsLen);
    const payloadStart = pos + metaBytes;
    const payloadEnd = payloadStart + payloadSize;
    if (payloadEnd > totalLen) {
      truncated = true;
      break;
    }

    const payload = bytes.subarray(payloadStart, payloadEnd);
    pos = payloadEnd;
    recordCount++;

    if (entryId === 0) {
      controlRecordCount++;
      if (payloadSize < 5) continue;
      const ctrlType = payload[0]!;
      const ctrlDv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
      const targetEntryId = ctrlDv.getUint32(1, true);
      if (ctrlType === 0x00) {
        const sName = readLenPrefixedString(payload, 5, payloadSize, decoder);
        if (!sName) continue;
        const sType = readLenPrefixedString(payload, sName.nextOffset, payloadSize, decoder);
        if (!sType) continue;
        const sMeta = readLenPrefixedString(payload, sType.nextOffset, payloadSize, decoder);
        entriesMap.set(targetEntryId, {
          id: targetEntryId,
          name: sName.value,
          type: sType.value,
          metadata: sMeta?.value ?? '',
          sampleCount: 0,
        });
      } else if (ctrlType === 0x02) {
        const existing = entriesMap.get(targetEntryId);
        const sMeta = readLenPrefixedString(payload, 5, payloadSize, decoder);
        if (existing && sMeta) {
          existing.metadata = sMeta.value;
        }
      }
      continue;
    }

    dataRecordCount++;
    const entry = entriesMap.get(entryId);
    if (!entry) continue;
    entry.sampleCount++;

    if (entry.type === 'structschema' || entry.name.startsWith('/.schema/')) {
      continue;
    }

    if (minTimestampUs === null || timestampUs < minTimestampUs) minTimestampUs = timestampUs;
    if (maxTimestampUs === null || timestampUs > maxTimestampUs) maxTimestampUs = timestampUs;
    const tRecMs = timestampUs / 1000;

    if (entry.type === 'double' && payloadSize === 8) {
      const val = dv.getFloat64(payloadStart, true);
      if (!Number.isFinite(val)) continue;
      if (isShowClockEntry(entry.name)) {
        latestShowClockUs = Math.round(val * 1e6);
      } else if (isBatteryEntry(entry.name)) {
        const team = extractTeamFromEntryName(entry.name, fallbackTeam);
        teamsSet.add(team);
        dsRecords.push({ tRecMs, team, batteryVolts: val });
        batteryMinVolts = batteryMinVolts === null ? val : Math.min(batteryMinVolts, val);
      } else {
        const mechMatch = /\/mech\/([A-Za-z0-9._-]+)$/.exec(entry.name);
        if (mechMatch) {
          const team = extractTeamFromEntryName(entry.name, fallbackTeam);
          teamsSet.add(team);
          mechRecords.push({ tRecMs, robot: team, channel: mechMatch[1]!, value: val });
        }
      }
    } else if (entry.type === 'struct:Pose2d' && payloadSize === 24) {
      const xM = dv.getFloat64(payloadStart, true);
      const yM = dv.getFloat64(payloadStart + 8, true);
      const headingRad = dv.getFloat64(payloadStart + 16, true);
      if (Number.isFinite(xM) && Number.isFinite(yM) && Number.isFinite(headingRad)) {
        const robot = extractTeamFromEntryName(entry.name, fallbackTeam);
        teamsSet.add(robot);
        poseRecords.push({
          tRecMs,
          tShowUs: latestShowClockUs,
          robot,
          xM,
          yM,
          headingRad,
          priority: 1,
        });
      }
    } else if (entry.type === 'double[]' && isPoseEntryName(entry.name)) {
      if (payloadSize === 32) {
        // wpilog-export.ts 4 元数组：[tShowS, xM, yM, headingRad]
        const tShowS = dv.getFloat64(payloadStart, true);
        const xM = dv.getFloat64(payloadStart + 8, true);
        const yM = dv.getFloat64(payloadStart + 16, true);
        const headingRad = dv.getFloat64(payloadStart + 24, true);
        if (
          Number.isFinite(tShowS) &&
          Number.isFinite(xM) &&
          Number.isFinite(yM) &&
          Number.isFinite(headingRad)
        ) {
          const robot = extractTeamFromEntryName(entry.name, fallbackTeam);
          teamsSet.add(robot);
          poseRecords.push({
            tRecMs,
            tShowUs: Math.round(tShowS * 1e6),
            robot,
            xM,
            yM,
            headingRad,
            priority: 2,
          });
        }
      } else if (payloadSize === 24) {
        // 标准 WPILib 3 元 Pose 数组：[xM, yM, headingRad]
        const xM = dv.getFloat64(payloadStart, true);
        const yM = dv.getFloat64(payloadStart + 8, true);
        const headingRad = dv.getFloat64(payloadStart + 16, true);
        if (Number.isFinite(xM) && Number.isFinite(yM) && Number.isFinite(headingRad)) {
          const robot = extractTeamFromEntryName(entry.name, fallbackTeam);
          teamsSet.add(robot);
          poseRecords.push({
            tRecMs,
            tShowUs: latestShowClockUs,
            robot,
            xM,
            yM,
            headingRad,
            priority: 1,
          });
        }
      }
    } else if (entry.type === 'string' && isShowEventEntry(entry.name)) {
      const text = decodeWpilogStringPayload(payload, decoder).trim();
      if (text) {
        showEvents.push({ tRecMs, event: text });
      }
    }
  }

  // 若同机位同时存在 4 元 double[] 与 struct:Pose2d，优先使用含精确 tShowUs 的 4 元记录去重
  const robotsWithHighPriority = new Set(
    poseRecords.filter((p) => p.priority === 2).map((p) => p.robot),
  );
  const filteredPoses = poseRecords.filter(
    (p) => p.priority === 2 || !robotsWithHighPriority.has(p.robot),
  );

  const teams = [...teamsSet].sort((a, b) => a - b);
  const durationMs =
    minTimestampUs !== null && maxTimestampUs !== null && maxTimestampUs >= minTimestampUs
      ? (maxTimestampUs - minTimestampUs) / 1000
      : 0;

  // 构造 ShowLogRecord v1 JSONL（直接喂给 useReplay().loadText）
  const jsonlLines: string[] = [
    JSON.stringify({
      type: 'meta',
      v: 1,
      recordedAt: new Date().toISOString(),
      teams: teams.length > 0 ? teams : [fallbackTeam],
      showId: options.fileName ? sanitizeLogBaseName(options.fileName) : 'rio-wpilog',
    }),
  ];
  for (const ev of showEvents) {
    jsonlLines.push(JSON.stringify({ type: 'show', tRecMs: ev.tRecMs, event: ev.event }));
  }
  for (const p of filteredPoses) {
    jsonlLines.push(
      JSON.stringify({
        type: 'pose',
        tRecMs: p.tRecMs,
        tShowUs: p.tShowUs,
        robot: p.robot,
        xM: p.xM,
        yM: p.yM,
        headingRad: p.headingRad,
      }),
    );
  }
  for (const d of dsRecords) {
    jsonlLines.push(
      JSON.stringify({
        type: 'ds',
        tRecMs: d.tRecMs,
        team: d.team,
        state: 'unknown',
        linked: true,
        batteryVolts: d.batteryVolts,
      }),
    );
  }
  for (const m of mechRecords) {
    jsonlLines.push(
      JSON.stringify({
        type: 'mech',
        tRecMs: m.tRecMs,
        robot: m.robot,
        channel: m.channel,
        value: m.value,
      }),
    );
  }

  return {
    ok: true,
    summary: {
      header: hdr.header,
      entryCount: entriesMap.size,
      recordCount,
      dataRecordCount,
      controlRecordCount,
      minTimestampUs,
      maxTimestampUs,
      durationMs,
      teams,
      poseSampleCount: filteredPoses.length,
      mechSampleCount: mechRecords.length,
      eventCount: showEvents.length,
      batteryMinVolts,
      truncated,
      entries: [...entriesMap.values()],
    },
    replayJsonl: jsonlLines.join('\n') + '\n',
  };
}

// ============================================================
// 纯 JS + WebCrypto SHA-256（无外部依赖，非 HTTPS 场景亦可运行）
// ============================================================

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256PureJs(bytes: Uint8Array): string {
  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const bitLenHi = Math.floor(bytes.length / 0x20000000);
  const bitLenLo = (bytes.length << 3) >>> 0;
  const padLen = ((56 - ((bytes.length + 1) % 64)) + 64) % 64;
  const padded = new Uint8Array(bytes.length + 1 + padLen + 8);
  padded.set(bytes, 0);
  padded[bytes.length] = 0x80;
  const dv = new DataView(padded.buffer);
  dv.setUint32(padded.length - 8, bitLenHi >>> 0, false);
  dv.setUint32(padded.length - 4, bitLenLo >>> 0, false);

  const w = new Uint32Array(64);
  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = dv.getUint32(off + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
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
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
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
    .map((n) => n.toString(16).padStart(8, '0'))
    .join('');
}

export function computeSha256HexSync(bytes: Uint8Array): string {
  return sha256PureJs(bytes);
}

export async function computeSha256Hex(bytes: Uint8Array): Promise<string> {
  if (typeof globalThis.crypto?.subtle?.digest === 'function') {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const digest = await globalThis.crypto.subtle.digest('SHA-256', copy.buffer);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  return sha256PureJs(bytes);
}

// ============================================================
// 诊断包附件与本地文件兜底构建器
// ============================================================

export function buildWpilogDiagnosticSummaryMarkdown(att: {
  fileName: string;
  sizeBytes: number;
  sha256: string;
  team: number | null;
  source: RioLogSource;
  summary: WpilogSummary;
}): string {
  const safeName = sanitizeLogBaseName(att.fileName);
  const teamsStr = att.summary.teams.length > 0 ? att.summary.teams.join(', ') : att.team ? String(att.team) : '--';
  const battStr =
    att.summary.batteryMinVolts !== null && Number.isFinite(att.summary.batteryMinVolts)
      ? `${att.summary.batteryMinVolts.toFixed(2)}V`
      : '--';
  return [
    `### 机器人端 WPILOG 附件：${safeName}`,
    '',
    `- 来源: ${att.source === 'bridge' ? 'roboRIO 桥接拉取' : '本地 WPILOG 文件导入'}`,
    `- 大小 / SHA-256: ${formatByteSize(att.sizeBytes)} / \`${att.sha256.slice(0, 16)}\``,
    `- WPILOG 版本: v${att.summary.header.versionLabel}（通道 ${att.summary.entryCount} 条 / 记录 ${att.summary.recordCount} 条）`,
    `- 时长 / 机位: ${formatDurationMs(att.summary.durationMs)} / ${teamsStr}`,
    `- 位姿样本 / 最低电压: ${att.summary.poseSampleCount} 条 / ${battStr}`,
    att.summary.truncated ? '- 注意: 文件末尾存在未完整落盘记录（已容错截断解析）' : null,
  ]
    .filter((line): line is string => line !== null)
    .join('\n');
}

export async function buildWpilogDiagnosticAttachment(input: {
  fileName: string;
  bytes: Uint8Array;
  sha256?: string | null;
  team?: number | null;
  source: RioLogSource;
  summary?: WpilogSummary;
  replayJsonl?: string | null;
}): Promise<{ ok: true; attachment: WpilogDiagnosticAttachment } | { ok: false; error: string }> {
  if (typeof input.fileName !== 'string' || input.fileName.includes('..')) {
    return { ok: false, error: '文件名禁止包含 .. 路径穿越序列' };
  }
  const safeName = sanitizeLogBaseName(input.fileName);
  const nc = validateLogFileName(safeName);
  if (!nc.ok) return nc;

  let summary = input.summary;
  let replayJsonl = input.replayJsonl ?? null;
  if (!summary || (input.replayJsonl === undefined && summary.poseSampleCount > 0)) {
    const parsed = parseWpilogBytes(input.bytes, {
      defaultTeam: input.team ?? undefined,
      fileName: nc.name,
    });
    if (!parsed.ok) return { ok: false, error: parsed.error };
    if (!summary) summary = parsed.summary;
    if (input.replayJsonl === undefined) {
      replayJsonl = parsed.summary.poseSampleCount > 0 ? parsed.replayJsonl : null;
    }
  }

  const sha256 =
    typeof input.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(input.sha256)
      ? input.sha256.toLowerCase()
      : await computeSha256Hex(input.bytes);

  const summaryMarkdown = buildWpilogDiagnosticSummaryMarkdown({
    fileName: nc.name,
    sizeBytes: input.bytes.byteLength,
    sha256,
    team: input.team ?? null,
    source: input.source,
    summary,
  });

  return {
    ok: true,
    attachment: {
      fileName: nc.name,
      bytes: input.bytes,
      sizeBytes: input.bytes.byteLength,
      sha256,
      team: input.team ?? null,
      source: input.source,
      pulledAtIso: new Date().toISOString(),
      summary,
      summaryMarkdown,
      replayJsonl,
    },
  };
}

/**
 * 本地 `.wpilog` 直选兜底入口（本机回环桥接未启动时仍可导入并送入回放 / 诊断包）。
 */
export async function importLocalWpilogBytes(input: {
  fileName: string;
  bytes: Uint8Array;
  team?: number | null;
  mtimeMs?: number;
}): Promise<
  | { ok: true; item: RioLogItem; replayPayload: WpilogReplayPayload }
  | { ok: false; code: string; error: string }
> {
  if (typeof input.fileName !== 'string' || input.fileName.includes('..')) {
    return { ok: false, code: 'PATH_TRAVERSAL', error: '文件名禁止包含 .. 路径穿越序列' };
  }
  const safeName = sanitizeLogBaseName(input.fileName);
  const nc = validateLogFileName(safeName);
  if (!nc.ok) return { ok: false, code: 'INVALID_FILENAME', error: nc.error };

  if (input.bytes.byteLength > MAX_WPILOG_BROWSER_BYTES) {
    return {
      ok: false,
      code: 'FILE_TOO_LARGE',
      error: `文件超过单文件上限（${formatByteSize(input.bytes.byteLength)} > ${formatByteSize(MAX_WPILOG_BROWSER_BYTES)}）`,
    };
  }

  const parsed = parseWpilogBytes(input.bytes, {
    defaultTeam: input.team ?? undefined,
    fileName: nc.name,
  });
  if (!parsed.ok) return parsed;

  const sha256 = await computeSha256Hex(input.bytes);
  const mtimeMs = typeof input.mtimeMs === 'number' && Number.isFinite(input.mtimeMs) ? input.mtimeMs : Date.now();
  const item: RioLogItem = {
    name: nc.name,
    remoteDir: 'local',
    size: input.bytes.byteLength,
    mtimeMs,
    mtimeIso: new Date(mtimeMs).toISOString(),
    source: 'local-file',
    status: 'local',
    alreadyPulled: true,
    sha256,
    header: parsed.summary.header,
    summary: parsed.summary,
    error: null,
    localBytes: input.bytes,
    replayJsonl: parsed.summary.poseSampleCount > 0 ? parsed.replayJsonl : null,
  };
  const replayPayload: WpilogReplayPayload = {
    fileName: nc.name,
    bytes: input.bytes,
    sha256,
    team: input.team ?? (parsed.summary.teams[0] ?? null),
    source: 'local-file',
    summary: parsed.summary,
    replayJsonl: parsed.replayJsonl,
  };
  return { ok: true, item, replayPayload };
}

// ============================================================
// HTTP 桥接客户端（可注入 fetchImpl，便于单测）
// ============================================================

export async function fetchBridgeHealth(
  bridgeUrl: string,
  opts: { fetchImpl?: typeof fetch; signal?: AbortSignal } = {},
): Promise<{ ok: true; health: BridgeHealthInfo } | { ok: false; error: string }> {
  const checked = validateBridgeUrl(bridgeUrl);
  if (!checked.ok) return checked;
  const doFetch = opts.fetchImpl ?? globalThis.fetch;
  try {
    const res = await doFetch(`${checked.url}/health`, {
      method: 'GET',
      signal: opts.signal,
    });
    const data = (await res.json()) as Partial<BridgeHealthInfo> & { error?: string };
    if (!res.ok || !data.ok) {
      return { ok: false, error: data.error ?? `HTTP ${res.status}` };
    }
    return {
      ok: true,
      health: {
        ok: true,
        mode: data.mode === 'mock' ? 'mock' : 'ssh',
        host: data.host ?? '127.0.0.1',
        port: Number(data.port ?? 0),
        outDirName: String(data.outDirName ?? ''),
        maxFileSizeBytes: Number(data.maxFileSizeBytes ?? MAX_WPILOG_BROWSER_BYTES),
        indexedCount: Number(data.indexedCount ?? 0),
        uptimeMs: Number(data.uptimeMs ?? 0),
      },
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function fetchRemoteLogList(
  bridgeUrl: string,
  target: ResolvedRioTarget,
  opts: { fetchImpl?: typeof fetch; signal?: AbortSignal } = {},
): Promise<{ ok: true; response: BridgeListResponse } | { ok: false; error: string }> {
  const checked = validateBridgeUrl(bridgeUrl);
  if (!checked.ok) return checked;
  const hc = validateRioHost(target.host);
  if (!hc.ok) return hc;

  const params = new URLSearchParams();
  params.set('host', hc.host);
  params.set('transport', target.mode);
  if (target.team !== null) params.set('team', String(target.team));

  const doFetch = opts.fetchImpl ?? globalThis.fetch;
  try {
    const res = await doFetch(`${checked.url}/list?${params.toString()}`, {
      method: 'GET',
      signal: opts.signal,
    });
    const data = (await res.json()) as BridgeListResponse;
    if (!res.ok || !data.ok) {
      return { ok: false, error: data.error ?? `列举失败（HTTP ${res.status}）` };
    }
    return { ok: true, response: data };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function requestRemoteLogPull(
  bridgeUrl: string,
  target: ResolvedRioTarget,
  files?: string[] | null,
  opts: { force?: boolean; fetchImpl?: typeof fetch; signal?: AbortSignal } = {},
): Promise<{ ok: true; response: BridgePullResponse } | { ok: false; error: string }> {
  const checked = validateBridgeUrl(bridgeUrl);
  if (!checked.ok) return checked;
  const hc = validateRioHost(target.host);
  if (!hc.ok) return hc;

  if (files) {
    for (const f of files) {
      const fc = validateLogFileName(f);
      if (!fc.ok) return { ok: false, error: `${fc.error}（${f}）` };
    }
  }

  const doFetch = opts.fetchImpl ?? globalThis.fetch;
  try {
    const res = await doFetch(`${checked.url}/pull`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        host: hc.host,
        team: target.team ?? undefined,
        transport: target.mode,
        files: files && files.length > 0 ? files : undefined,
        force: opts.force === true,
      }),
      signal: opts.signal,
    });
    const data = (await res.json()) as BridgePullResponse;
    if (!res.ok || !data.ok) {
      return { ok: false, error: data.error ?? `拉取失败（HTTP ${res.status}）` };
    }
    return { ok: true, response: data };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function fetchPulledLogBytes(
  bridgeUrl: string,
  fileName: string,
  opts: { fetchImpl?: typeof fetch; signal?: AbortSignal } = {},
): Promise<{ ok: true; bytes: Uint8Array; sha256: string | null } | { ok: false; error: string }> {
  const checked = validateBridgeUrl(bridgeUrl);
  if (!checked.ok) return checked;
  const fc = validateLogFileName(fileName);
  if (!fc.ok) return fc;

  const doFetch = opts.fetchImpl ?? globalThis.fetch;
  try {
    const res = await doFetch(`${checked.url}/file/${encodeURIComponent(fc.name)}`, {
      method: 'GET',
      signal: opts.signal,
    });
    if (!res.ok) {
      let msg = `读取日志失败（HTTP ${res.status}）`;
      try {
        const j = (await res.json()) as { error?: string };
        if (j.error) msg = j.error;
      } catch {
        /* ignore */
      }
      return { ok: false, error: msg };
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    const hdrCheck = validateWpilogHeader(bytes);
    if (!hdrCheck.ok) {
      return { ok: false, error: hdrCheck.error };
    }
    const headerSha = res.headers.get('x-wpilog-sha256');
    const sha256 =
      headerSha && /^[0-9a-f]{64}$/i.test(headerSha) ? headerSha.toLowerCase() : null;
    return { ok: true, bytes, sha256 };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// ============================================================
// 状态机与格式化辅助
// ============================================================

export function appendPullHistory(
  prev: readonly PullHistoryEntry[],
  added: readonly PullHistoryEntry[],
  limit = MAX_PULL_HISTORY,
): PullHistoryEntry[] {
  const cap = Math.max(1, Math.min(200, Math.round(limit)));
  if (added.length === 0) return prev.slice(0, cap);
  return [...added, ...prev].slice(0, cap);
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '--';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '--';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

export function formatLogTimestamp(mtimeMs: number): string {
  if (!Number.isFinite(mtimeMs) || mtimeMs <= 0) return '--';
  const d = new Date(mtimeMs);
  if (Number.isNaN(d.getTime())) return '--';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
