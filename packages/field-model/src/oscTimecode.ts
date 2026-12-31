/**
 * oscTimecode —— §10.2 标准 OSC 1.0 时间码与舞台卡点输出协议 + QLab 兼容映射 + 调度状态机。
 *
 * 架构与安全不变量：
 *  1. **零新增外部依赖，纯标准 OSC 1.0 二进制编解码**：
 *     - 4 字节对齐 UTF-8 字符串（末尾至少 1 个 0x00 并补零到 4 字节边界）；
 *     - 类型标签 `,s / ,i / ,f / ,T / ,F`、大端 int32 / float32；
 *     - `#bundle` 帧（8 字节 `#bundle\0` + 8 字节 NTP timetag + `[int32 size][element]`），支持嵌套深度与报文上限保护；
 *  2. **外部输入不可信（Fail-Closed）**：
 *     - 编解码对非 4 字节对齐、越界、非有限 float32、超长包（>65507B）、嵌套过深或非法地址直接报错，绝不静默截断或崩溃；
 *  3. **急停绝对优先且 Fail-Closed（绝不自动恢复）**：
 *     - 触发急停立即输出 `/roboatc/estop` 与 QLab `/panic`（及 `/roboatc/state` estopped）；
 *     - `OscTimecodeScheduler` 锁存急停态：即使上游 `estopActive` 回落为 false，也绝不自动恢复发送播放或卡点，
 *       必须由操作员显式调用 `clearEstopLatch(true)` 复位到 `stopped`（且复位不发 `/start` 或 `/resume`）。
 */
import type { AudioCue } from './showFile.ts';
import type { VideoCue } from './videoTrack.ts';

/** UDP 单包最大净荷（IPv4 65535 - 20 IP - 8 UDP） */
export const OSC_MAX_PACKET_BYTES = 65507;
/** OSC 地址字符串最大 UTF-8 字节数 */
export const OSC_MAX_ADDRESS_BYTES = 512;
/** 嵌套 `#bundle` 最大层数（防恶意深层嵌套栈溢出） */
export const OSC_MAX_BUNDLE_DEPTH = 8;
/** 单个 `#bundle` 允许的最大子元素数（防内存放大） */
export const OSC_MAX_BUNDLE_ELEMENTS = 256;
/** NTP 纪元（1900-01-01）相对 Unix 纪元（1970-01-01）的秒偏移 */
export const NTP_EPOCH_OFFSET_S = 2208988800;
/** QLab 官方默认 OSC UDP 端口 */
export const QLAB_DEFAULT_OSC_PORT = 53000;
/** 常见舞台灯光台默认 OSC UDP 端口 */
export const LIGHTING_DEFAULT_OSC_PORT = 8000;
/** 调度器卡点去重集合容量上限（防长时演练无界增长） */
export const OSC_MAX_DEDUP_ENTRIES = 4096;

const INT32_MIN = -2147483648;
const INT32_MAX = 2147483647;
const UINT32_MAX = 0xffffffff;
const NTP_FRAC_SCALE = 0x100000000; // 2^32

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });

/* ============================================================
 * OSC 1.0 数据类型与辅助构造
 * ============================================================ */

export type OscArg =
  | { type: 'i'; value: number }
  | { type: 'f'; value: number }
  | { type: 's'; value: string }
  | { type: 'T' }
  | { type: 'F' };

export interface OscMessage {
  address: string;
  args: OscArg[];
}

export interface OscNtpTimetag {
  /** 自 1900-01-01 00:00:00 UTC 起的整秒（uint32） */
  seconds: number;
  /** 秒的小数部分，单位 2^-32 秒（uint32） */
  fraction: number;
}

/** OSC 1.0 规范定义的"立即执行"特殊时间戳（seconds=0, fraction=1） */
export const OSC_TIMETAG_IMMEDIATE: Readonly<OscNtpTimetag> = Object.freeze({
  seconds: 0,
  fraction: 1,
});

export interface OscBundle {
  timetag: OscNtpTimetag;
  elements: OscPacket[];
}

export type OscPacket =
  | { kind: 'message'; message: OscMessage }
  | { kind: 'bundle'; bundle: OscBundle };

export function oscInt(value: number): OscArg {
  return { type: 'i', value };
}

export function oscFloat(value: number): OscArg {
  return { type: 'f', value };
}

export function oscString(value: string): OscArg {
  return { type: 's', value };
}

export function oscBool(value: boolean): OscArg {
  return value ? { type: 'T' } : { type: 'F' };
}

/* ============================================================
 * NTP Timetag 换算
 * ============================================================ */

export function isImmediateTimetag(tag: OscNtpTimetag): boolean {
  return tag.seconds === 0 && tag.fraction === 1;
}

/** Unix 毫秒时间戳 → OSC NTP timetag（seconds + 2^-32 fraction） */
export function unixMsToNtpTimetag(unixMs: number): OscNtpTimetag {
  if (typeof unixMs !== 'number' || !Number.isFinite(unixMs)) {
    throw new Error(`非法 Unix 毫秒时间戳：${String(unixMs)}`);
  }
  const totalSec = unixMs / 1000 + NTP_EPOCH_OFFSET_S;
  if (totalSec < 0 || totalSec >= UINT32_MAX + 1) {
    throw new Error(`时间戳超出 NTP uint32 表示范围：${unixMs}`);
  }
  let seconds = Math.floor(totalSec);
  let fraction = Math.round((totalSec - seconds) * NTP_FRAC_SCALE);
  if (fraction >= NTP_FRAC_SCALE) {
    seconds += 1;
    fraction = 0;
  }
  if (seconds > UINT32_MAX) {
    throw new Error(`时间戳进位后超出 NTP uint32 上限：${unixMs}`);
  }
  return { seconds: seconds >>> 0, fraction: fraction >>> 0 };
}

/** OSC NTP timetag → Unix 毫秒时间戳（`{0, 1}` 立即标记返回 null） */
export function ntpTimetagToUnixMs(tag: OscNtpTimetag): number | null {
  if (
    !tag ||
    !Number.isInteger(tag.seconds) ||
    !Number.isInteger(tag.fraction) ||
    tag.seconds < 0 ||
    tag.seconds > UINT32_MAX ||
    tag.fraction < 0 ||
    tag.fraction > UINT32_MAX
  ) {
    throw new Error(`非法 NTP timetag：${JSON.stringify(tag)}`);
  }
  if (isImmediateTimetag(tag)) return null;
  const ntpSec = tag.seconds + tag.fraction / NTP_FRAC_SCALE;
  return (ntpSec - NTP_EPOCH_OFFSET_S) * 1000;
}

/* ============================================================
 * OSC 1.0 二进制编解码（严格 4 字节对齐、大端序）
 * ============================================================ */

function paddedStringLength(rawByteLength: number): number {
  return rawByteLength + (4 - (rawByteLength % 4));
}

/** 校验 OSC 地址模式：必须以 `/` 开头，不得含 NUL、空白或控制字符 */
export function validateOscAddress(address: string): void {
  if (typeof address !== 'string' || address.length === 0) {
    throw new Error('OSC 地址不能为空');
  }
  if (!address.startsWith('/')) {
    throw new Error(`OSC 地址必须以 '/' 开头：${address}`);
  }
  for (let i = 0; i < address.length; i++) {
    const code = address.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) {
      throw new Error(`OSC 地址含非法空白或控制字符：${JSON.stringify(address)}`);
    }
  }
  const byteLen = textEncoder.encode(address).length;
  if (byteLen > OSC_MAX_ADDRESS_BYTES) {
    throw new Error(`OSC 地址字节长度超限（${byteLen} > ${OSC_MAX_ADDRESS_BYTES}）`);
  }
}

/** 编码 OSC 4 字节对齐字符串（含 1~4 个结尾 0x00） */
export function encodeOscString(value: string): Uint8Array {
  if (typeof value !== 'string') {
    throw new Error('OSC 字符串参数必须为 string');
  }
  if (value.includes('\0')) {
    throw new Error('OSC 字符串不得包含 NUL (0x00) 字节');
  }
  const raw = textEncoder.encode(value);
  const padded = new Uint8Array(paddedStringLength(raw.length));
  padded.set(raw, 0);
  return padded;
}

/** 解码 OSC 4 字节对齐字符串，并校验补零字节严格为 0x00 */
export function decodeOscString(
  bytes: Uint8Array,
  offset: number,
): { value: string; nextOffset: number } {
  if (offset < 0 || offset >= bytes.length || offset % 4 !== 0) {
    throw new Error(`OSC 字符串偏移非法：${offset}（总长 ${bytes.length}）`);
  }
  let nulIdx = -1;
  for (let i = offset; i < bytes.length; i++) {
    if (bytes[i] === 0) {
      nulIdx = i;
      break;
    }
  }
  if (nulIdx < 0) {
    throw new Error(`OSC 字符串缺少结尾 NUL（offset=${offset}）`);
  }
  const rawLen = nulIdx - offset;
  const nextOffset = offset + paddedStringLength(rawLen);
  if (nextOffset > bytes.length) {
    throw new Error(`OSC 字符串 4 字节对齐填充越界（need=${nextOffset}, len=${bytes.length}）`);
  }
  for (let i = nulIdx; i < nextOffset; i++) {
    if (bytes[i] !== 0) {
      throw new Error(`OSC 字符串对齐填充字节非零（offset=${i}, byte=0x${bytes[i]!.toString(16)}）`);
    }
  }
  const value = textDecoder.decode(bytes.subarray(offset, nulIdx));
  return { value, nextOffset };
}

/** 编码单条 OSC 1.0 消息（支持 `,s / ,i / ,f / ,T / ,F`） */
export function encodeOscMessage(message: OscMessage): Uint8Array {
  if (!message || typeof message !== 'object') {
    throw new Error('OSC 消息对象缺失');
  }
  validateOscAddress(message.address);
  if (!Array.isArray(message.args)) {
    throw new Error('OSC 消息 args 必须为数组');
  }

  const addrBytes = encodeOscString(message.address);
  let typeTags = ',';
  const argChunks: Uint8Array[] = [];
  let argsTotalLen = 0;

  for (let idx = 0; idx < message.args.length; idx++) {
    const arg = message.args[idx];
    if (!arg || typeof arg !== 'object') {
      throw new Error(`OSC 参数 #${idx} 非法`);
    }
    switch (arg.type) {
      case 'i': {
        if (
          typeof arg.value !== 'number' ||
          !Number.isInteger(arg.value) ||
          arg.value < INT32_MIN ||
          arg.value > INT32_MAX
        ) {
          throw new Error(`OSC int32 参数 #${idx} 越界或非整数：${String(arg.value)}`);
        }
        typeTags += 'i';
        const chunk = new Uint8Array(4);
        new DataView(chunk.buffer).setInt32(0, arg.value, false);
        argChunks.push(chunk);
        argsTotalLen += 4;
        break;
      }
      case 'f': {
        if (typeof arg.value !== 'number' || !Number.isFinite(arg.value)) {
          throw new Error(`OSC float32 参数 #${idx} 非有限数值：${String(arg.value)}`);
        }
        typeTags += 'f';
        const chunk = new Uint8Array(4);
        const dv = new DataView(chunk.buffer);
        dv.setFloat32(0, arg.value, false);
        if (!Number.isFinite(dv.getFloat32(0, false))) {
          throw new Error(`OSC float32 参数 #${idx} 溢出单精度范围：${arg.value}`);
        }
        argChunks.push(chunk);
        argsTotalLen += 4;
        break;
      }
      case 's': {
        typeTags += 's';
        const chunk = encodeOscString(arg.value);
        argChunks.push(chunk);
        argsTotalLen += chunk.length;
        break;
      }
      case 'T': {
        typeTags += 'T';
        break;
      }
      case 'F': {
        typeTags += 'F';
        break;
      }
      default: {
        throw new Error(`不支持的 OSC 参数类型：${String((arg as { type?: unknown }).type)}`);
      }
    }
  }

  const tagBytes = encodeOscString(typeTags);
  const totalLen = addrBytes.length + tagBytes.length + argsTotalLen;
  if (totalLen > OSC_MAX_PACKET_BYTES) {
    throw new Error(`OSC 消息超出单包上限（${totalLen} > ${OSC_MAX_PACKET_BYTES} 字节）`);
  }

  const out = new Uint8Array(totalLen);
  let off = 0;
  out.set(addrBytes, off);
  off += addrBytes.length;
  out.set(tagBytes, off);
  off += tagBytes.length;
  for (const chunk of argChunks) {
    out.set(chunk, off);
    off += chunk.length;
  }
  return out;
}

/** 解码单条 OSC 1.0 消息 */
export function decodeOscMessage(bytes: Uint8Array): OscMessage {
  if (!(bytes instanceof Uint8Array)) {
    throw new Error('OSC 解码输入必须为 Uint8Array');
  }
  if (bytes.length < 8 || bytes.length % 4 !== 0) {
    throw new Error(`OSC 消息长度非法（需 ≥8 且为 4 的倍数，实得 ${bytes.length}）`);
  }
  if (bytes.length > OSC_MAX_PACKET_BYTES) {
    throw new Error(`OSC 消息超出单包上限（${bytes.length} > ${OSC_MAX_PACKET_BYTES}）`);
  }

  const addrRes = decodeOscString(bytes, 0);
  validateOscAddress(addrRes.value);
  if (addrRes.nextOffset >= bytes.length) {
    throw new Error('OSC 消息缺少类型标签字符串');
  }

  const tagRes = decodeOscString(bytes, addrRes.nextOffset);
  if (!tagRes.value.startsWith(',')) {
    throw new Error(`OSC 类型标签必须以 ',' 开头：${JSON.stringify(tagRes.value)}`);
  }

  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let off = tagRes.nextOffset;
  const args: OscArg[] = [];

  for (let i = 1; i < tagRes.value.length; i++) {
    const tag = tagRes.value[i];
    switch (tag) {
      case 'i': {
        if (off + 4 > bytes.length) {
          throw new Error(`OSC int32 参数截断（offset=${off}, len=${bytes.length}）`);
        }
        args.push({ type: 'i', value: dv.getInt32(off, false) });
        off += 4;
        break;
      }
      case 'f': {
        if (off + 4 > bytes.length) {
          throw new Error(`OSC float32 参数截断（offset=${off}, len=${bytes.length}）`);
        }
        const val = dv.getFloat32(off, false);
        if (!Number.isFinite(val)) {
          throw new Error(`OSC float32 参数含非有限值（NaN/Infinity，offset=${off}）`);
        }
        args.push({ type: 'f', value: val });
        off += 4;
        break;
      }
      case 's': {
        const strRes = decodeOscString(bytes, off);
        args.push({ type: 's', value: strRes.value });
        off = strRes.nextOffset;
        break;
      }
      case 'T': {
        args.push({ type: 'T' });
        break;
      }
      case 'F': {
        args.push({ type: 'F' });
        break;
      }
      default: {
        throw new Error(`不支持的 OSC 类型标签 '${tag}'`);
      }
    }
  }

  if (off !== bytes.length) {
    throw new Error(`OSC 消息尾部存在未消费冗余字节（consumed=${off}, total=${bytes.length}）`);
  }

  return { address: addrRes.value, args };
}

const BUNDLE_HEADER_BYTES = new Uint8Array([0x23, 0x62, 0x75, 0x6e, 0x64, 0x6c, 0x65, 0x00]); // "#bundle\0"

function hasBundleHeader(bytes: Uint8Array): boolean {
  if (bytes.length < 8) return false;
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== BUNDLE_HEADER_BYTES[i]) return false;
  }
  return true;
}

/** 编码 OSC 1.0 `#bundle`（含 NTP timetag 与长度前缀子包） */
export function encodeOscBundle(bundle: OscBundle, depth = 0): Uint8Array {
  if (depth > OSC_MAX_BUNDLE_DEPTH) {
    throw new Error(`OSC #bundle 嵌套深度超限（>${OSC_MAX_BUNDLE_DEPTH}）`);
  }
  if (!bundle || typeof bundle !== 'object') {
    throw new Error('OSC #bundle 对象缺失');
  }
  const tag = bundle.timetag;
  if (
    !tag ||
    !Number.isInteger(tag.seconds) ||
    !Number.isInteger(tag.fraction) ||
    tag.seconds < 0 ||
    tag.seconds > UINT32_MAX ||
    tag.fraction < 0 ||
    tag.fraction > UINT32_MAX
  ) {
    throw new Error(`OSC #bundle timetag 非法：${JSON.stringify(tag)}`);
  }
  if (!Array.isArray(bundle.elements)) {
    throw new Error('OSC #bundle elements 必须为数组');
  }
  if (bundle.elements.length > OSC_MAX_BUNDLE_ELEMENTS) {
    throw new Error(`OSC #bundle 子元素数量超限（${bundle.elements.length} > ${OSC_MAX_BUNDLE_ELEMENTS}）`);
  }

  const encodedElems: Uint8Array[] = [];
  let totalLen = 16; // 8B "#bundle\0" + 8B timetag
  for (const elem of bundle.elements) {
    const elemBytes =
      elem.kind === 'bundle'
        ? encodeOscBundle(elem.bundle, depth + 1)
        : encodeOscMessage(elem.message);
    encodedElems.push(elemBytes);
    totalLen += 4 + elemBytes.length;
    if (totalLen > OSC_MAX_PACKET_BYTES) {
      throw new Error(`OSC #bundle 超出单包上限（${totalLen} > ${OSC_MAX_PACKET_BYTES} 字节）`);
    }
  }

  const out = new Uint8Array(totalLen);
  out.set(BUNDLE_HEADER_BYTES, 0);
  const dv = new DataView(out.buffer);
  dv.setUint32(8, tag.seconds >>> 0, false);
  dv.setUint32(12, tag.fraction >>> 0, false);

  let off = 16;
  for (const elemBytes of encodedElems) {
    dv.setInt32(off, elemBytes.length, false);
    off += 4;
    out.set(elemBytes, off);
    off += elemBytes.length;
  }
  return out;
}

/** 解码 OSC 1.0 `#bundle` */
export function decodeOscBundle(bytes: Uint8Array, depth = 0): OscBundle {
  if (depth > OSC_MAX_BUNDLE_DEPTH) {
    throw new Error(`OSC #bundle 嵌套深度超限（>${OSC_MAX_BUNDLE_DEPTH}）`);
  }
  if (!(bytes instanceof Uint8Array)) {
    throw new Error('OSC 解码输入必须为 Uint8Array');
  }
  if (bytes.length < 16 || bytes.length % 4 !== 0) {
    throw new Error(`OSC #bundle 长度非法（需 ≥16 且为 4 的倍数，实得 ${bytes.length}）`);
  }
  if (bytes.length > OSC_MAX_PACKET_BYTES) {
    throw new Error(`OSC #bundle 超出单包上限（${bytes.length} > ${OSC_MAX_PACKET_BYTES}）`);
  }
  if (!hasBundleHeader(bytes)) {
    throw new Error('OSC #bundle 头部魔数不匹配（预期 "#bundle\\0"）');
  }

  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const timetag: OscNtpTimetag = {
    seconds: dv.getUint32(8, false),
    fraction: dv.getUint32(12, false),
  };

  const elements: OscPacket[] = [];
  let off = 16;
  while (off < bytes.length) {
    if (elements.length >= OSC_MAX_BUNDLE_ELEMENTS) {
      throw new Error(`OSC #bundle 子元素数量超限（>${OSC_MAX_BUNDLE_ELEMENTS}）`);
    }
    if (off + 4 > bytes.length) {
      throw new Error(`OSC #bundle 子元素长度字段截断（offset=${off}）`);
    }
    const elemSize = dv.getInt32(off, false);
    off += 4;
    if (elemSize <= 0 || elemSize % 4 !== 0 || off + elemSize > bytes.length) {
      throw new Error(
        `OSC #bundle 子元素长度非法（size=${elemSize}, offset=${off}, total=${bytes.length}）`,
      );
    }
    const slice = bytes.subarray(off, off + elemSize);
    off += elemSize;
    if (hasBundleHeader(slice)) {
      elements.push({ kind: 'bundle', bundle: decodeOscBundle(slice, depth + 1) });
    } else {
      elements.push({ kind: 'message', message: decodeOscMessage(slice) });
    }
  }

  return { timetag, elements };
}

/** 编码任意 OSC 1.0 数据包（单消息或 `#bundle`） */
export function encodeOscPacket(packet: OscPacket): Uint8Array {
  if (packet.kind === 'bundle') return encodeOscBundle(packet.bundle);
  return encodeOscMessage(packet.message);
}

/** 自动识别并解码任意 OSC 1.0 数据包（`#bundle` 或单消息） */
export function decodeOscPacket(bytes: Uint8Array): OscPacket {
  if (!(bytes instanceof Uint8Array)) {
    throw new Error('OSC 解码输入必须为 Uint8Array');
  }
  if (hasBundleHeader(bytes)) {
    return { kind: 'bundle', bundle: decodeOscBundle(bytes) };
  }
  return { kind: 'message', message: decodeOscMessage(bytes) };
}

/* ============================================================
 * 舞台演出 OSC 消息构建与 QLab 兼容映射
 * ============================================================ */

export type OscShowState = 'idle' | 'armed' | 'running' | 'held' | 'stopped' | 'estopped';
export type OscCueSource = 'audio' | 'video' | 'show';
export type OscTargetPreset = 'dual' | 'qlab' | 'roboatc';

export interface OscCueDescriptor {
  id: string;
  /** 映射到演出主时钟的触发时刻（秒） */
  showTimeS: number;
  /** 卡点类别（如 marker / hold / mech / segment / blackout / overlay / chapter） */
  kind: string;
  label: string;
  source: OscCueSource;
  payload?: string;
  /** 可选自定义 QLab 编号（缺省回退清洗后的 id） */
  qlabCueId?: string;
}

export interface OscTargetConfig {
  host: string;
  port: number;
  preset: OscTargetPreset;
  fps: number;
  timecodeHz: number;
  useBundles: boolean;
  qlabWorkspaceId?: string;
}

export const OSC_TARGET_PRESETS: Record<
  OscTargetPreset,
  { defaultPort: number; sendRoboatcCues: boolean; sendQlabCues: boolean }
> = {
  dual: { defaultPort: QLAB_DEFAULT_OSC_PORT, sendRoboatcCues: true, sendQlabCues: true },
  qlab: { defaultPort: QLAB_DEFAULT_OSC_PORT, sendRoboatcCues: false, sendQlabCues: true },
  roboatc: { defaultPort: LIGHTING_DEFAULT_OSC_PORT, sendRoboatcCues: true, sendQlabCues: false },
};

/** 清洗 OSC 地址单段（仅保留 `[A-Za-z0-9._-]`，阻断 `/` 与 `..` 路径穿越） */
export function sanitizeOscSegment(raw: string, fallback: string): string {
  const cleaned = (typeof raw === 'string' ? raw : '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
  return cleaned.length > 0 ? cleaned : fallback;
}

/** 清洗 OSC 字符串负载（剥离 NUL 与不可见控制字符） */
export function sanitizeOscText(raw: string | undefined, maxLen = 256): string {
  if (typeof raw !== 'string') return '';
  let out = '';
  for (let i = 0; i < raw.length && out.length < maxLen; i++) {
    const code = raw.charCodeAt(i);
    if (code === 0 || (code < 0x20 && code !== 0x09) || code === 0x7f) continue;
    out += raw[i];
  }
  return out.trim();
}

/** 格式化 SMPTE 风格时间码 `HH:MM:SS:FF` */
export function formatOscTimecode(showTimeS: number, fps = 30): string {
  const safeS = Number.isFinite(showTimeS) && showTimeS > 0 ? showTimeS : 0;
  const safeFps = Number.isFinite(fps) && fps >= 1 && fps <= 120 ? fps : 30;
  const totalSec = Math.floor(safeS);
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const maxFrame = Math.max(0, Math.ceil(safeFps) - 1);
  const frames = Math.min(maxFrame, Math.floor((safeS - totalSec) * safeFps + 1e-9));
  return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}:${String(Math.max(0, frames)).padStart(2, '0')}`;
}

/** 构建 `/roboatc/timecode` 消息：`[f showTimeS, s HH:MM:SS:FF, i frame, f fps, T/F playing, f speedScale]` */
export function buildOscTimecodeMessage(params: {
  showTimeS: number;
  fps?: number;
  playing: boolean;
  speedScale?: number;
}): OscMessage {
  const safeTimeS = Number.isFinite(params.showTimeS) && params.showTimeS > 0 ? params.showTimeS : 0;
  const safeFps =
    params.fps !== undefined && Number.isFinite(params.fps) && params.fps >= 1 && params.fps <= 120
      ? params.fps
      : 30;
  const safeRate =
    params.speedScale !== undefined &&
    Number.isFinite(params.speedScale) &&
    params.speedScale > 0 &&
    params.speedScale <= 16
      ? params.speedScale
      : 1.0;
  const frame = Math.min(INT32_MAX, Math.max(0, Math.floor(safeTimeS * safeFps + 1e-9)));
  return {
    address: '/roboatc/timecode',
    args: [
      oscFloat(safeTimeS),
      oscString(formatOscTimecode(safeTimeS, safeFps)),
      oscInt(frame),
      oscFloat(safeFps),
      oscBool(Boolean(params.playing)),
      oscFloat(safeRate),
    ],
  };
}

/** 构建 `/roboatc/cue/<kind>` 消息：`[s id, s label, f showTimeS, s source, s payload]` */
export function buildOscCueMessage(cue: OscCueDescriptor): OscMessage {
  const kindSeg = sanitizeOscSegment(cue.kind.toLowerCase(), 'marker');
  const safeTimeS = Number.isFinite(cue.showTimeS) && cue.showTimeS >= 0 ? cue.showTimeS : 0;
  return {
    address: `/roboatc/cue/${kindSeg}`,
    args: [
      oscString(sanitizeOscText(cue.id, 128) || 'cue'),
      oscString(sanitizeOscText(cue.label, 200)),
      oscFloat(safeTimeS),
      oscString(cue.source),
      oscString(sanitizeOscText(cue.payload, 256)),
    ],
  };
}

/** 构建 QLab 兼容卡点触发消息：`/cue/<id>/start`（配置工作区时为 `/workspace/<ws>/cue/<id>/start`） */
export function buildQlabCueStartMessage(cueId: string, workspaceId?: string): OscMessage {
  const safeId = sanitizeOscSegment(cueId, '1');
  const ws = workspaceId?.trim() ? sanitizeOscSegment(workspaceId, '') : '';
  const address = ws ? `/workspace/${ws}/cue/${safeId}/start` : `/cue/${safeId}/start`;
  return { address, args: [] };
}

/** 构建 `/roboatc/state` 状态消息：`[s state, s showId, f showTimeS, T/F estopActive]` */
export function buildOscStateMessage(params: {
  state: OscShowState;
  showId?: string;
  showTimeS: number;
  estopActive: boolean;
}): OscMessage {
  const safeTimeS = Number.isFinite(params.showTimeS) && params.showTimeS >= 0 ? params.showTimeS : 0;
  return {
    address: '/roboatc/state',
    args: [
      oscString(params.state),
      oscString(sanitizeOscText(params.showId ?? '', 128)),
      oscFloat(safeTimeS),
      oscBool(Boolean(params.estopActive)),
    ],
  };
}

/**
 * 构建急停 Fail-Closed 应急消息序列：
 *  1. `/roboatc/estop` `[T, s reason, f showTimeS]`
 *  2. QLab `/panic`（若配置了 `qlabWorkspaceId`，同时发送 `/workspace/<ws>/panic` 与全局 `/panic`）
 *  3. `/roboatc/state` `[s 'estopped', s showId, f showTimeS, T]`
 */
export function buildOscEstopMessages(params: {
  reason?: string;
  showTimeS?: number;
  showId?: string;
  qlabWorkspaceId?: string;
  includeQlabPanic?: boolean;
}): OscMessage[] {
  const safeTimeS =
    params.showTimeS !== undefined && Number.isFinite(params.showTimeS) && params.showTimeS >= 0
      ? params.showTimeS
      : 0;
  const reason = sanitizeOscText(params.reason ?? 'estop', 200) || 'estop';
  const out: OscMessage[] = [
    {
      address: '/roboatc/estop',
      args: [oscBool(true), oscString(reason), oscFloat(safeTimeS)],
    },
  ];
  if (params.includeQlabPanic !== false) {
    const ws = params.qlabWorkspaceId?.trim() ? sanitizeOscSegment(params.qlabWorkspaceId, '') : '';
    if (ws) {
      out.push({ address: `/workspace/${ws}/panic`, args: [] });
    }
    out.push({ address: '/panic', args: [] });
  }
  out.push(
    buildOscStateMessage({
      state: 'estopped',
      showId: params.showId ?? '',
      showTimeS: safeTimeS,
      estopActive: true,
    }),
  );
  return out;
}

/** 将 `AudioTrack.cues` 映射为统一 OSC 卡点描述（复用 `atS + offsetS` 演出时刻公式） */
export function audioCuesToOscCues(
  cues: readonly AudioCue[],
  offsetS: number,
): OscCueDescriptor[] {
  if (!Number.isFinite(offsetS)) return [];
  const out: OscCueDescriptor[] = [];
  for (let idx = 0; idx < cues.length; idx++) {
    const cue = cues[idx]!;
    if (!Number.isFinite(cue.atS)) continue;
    const showTimeS = Number((cue.atS + offsetS).toFixed(6));
    if (showTimeS < 0) continue;
    const id = cue.id?.trim() || `acue-${idx + 1}`;
    out.push({
      id,
      showTimeS,
      kind: cue.action ?? 'marker',
      label: cue.label,
      source: 'audio',
      ...(cue.payload ? { payload: cue.payload } : {}),
    });
  }
  out.sort((a, b) => a.showTimeS - b.showTimeS);
  return out;
}

/** 将 `VideoTrackConfig.cues` 映射为统一 OSC 卡点描述（复用 `atS + offsetS` 演出时刻公式） */
export function videoCuesToOscCues(
  cues: readonly VideoCue[],
  offsetS: number,
): OscCueDescriptor[] {
  if (!Number.isFinite(offsetS)) return [];
  const out: OscCueDescriptor[] = [];
  for (let idx = 0; idx < cues.length; idx++) {
    const cue = cues[idx]!;
    if (!Number.isFinite(cue.atS)) continue;
    const showTimeS = Number((cue.atS + offsetS).toFixed(6));
    if (showTimeS < 0) continue;
    const id = cue.id?.trim() || `vcue-${idx + 1}`;
    out.push({
      id,
      showTimeS,
      kind: cue.kind,
      label: cue.label,
      source: 'video',
      ...(cue.text ? { payload: cue.text } : {}),
    });
  }
  out.sort((a, b) => a.showTimeS - b.showTimeS);
  return out;
}

/** 校验目标主机/端口/预设配置（拒绝空主机、0.0.0.0、协议前缀或越界端口） */
export function validateOscTargetConfig(
  raw: unknown,
): { ok: true; value: OscTargetConfig } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'OSC 目标配置必须为对象' };
  }
  const obj = raw as Record<string, unknown>;
  const host = typeof obj.host === 'string' ? obj.host.trim() : '';
  if (!host) return { ok: false, error: '目标主机地址不能为空' };
  if (host === '0.0.0.0' || host === '::') {
    return { ok: false, error: '目标主机不能为通配地址 0.0.0.0 / ::' };
  }
  if (/[\s/:@#?]/.test(host) || /[\u0000-\u001f\u007f]/.test(host)) {
    return { ok: false, error: `目标主机格式非法：${host}` };
  }
  const port = typeof obj.port === 'number' ? obj.port : Number(obj.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, error: `目标 UDP 端口必须在 1~65535 之间（当前 ${String(obj.port)}）` };
  }
  const presetRaw = obj.preset;
  const preset: OscTargetPreset =
    presetRaw === 'qlab' || presetRaw === 'roboatc' || presetRaw === 'dual' ? presetRaw : 'dual';
  const fpsRaw = obj.fps === undefined ? 30 : Number(obj.fps);
  if (!Number.isFinite(fpsRaw) || fpsRaw < 1 || fpsRaw > 120) {
    return { ok: false, error: `时间码帧率必须在 1~120 fps 之间（当前 ${String(obj.fps)}）` };
  }
  const hzRaw = obj.timecodeHz === undefined ? 10 : Number(obj.timecodeHz);
  if (!Number.isFinite(hzRaw) || hzRaw < 1 || hzRaw > 60) {
    return { ok: false, error: `时间码发送频率必须在 1~60 Hz 之间（当前 ${String(obj.timecodeHz)}）` };
  }
  const useBundles = Boolean(obj.useBundles);
  const wsRaw = typeof obj.qlabWorkspaceId === 'string' ? obj.qlabWorkspaceId.trim() : '';
  const qlabWorkspaceId = wsRaw ? sanitizeOscSegment(wsRaw, '') : undefined;

  return {
    ok: true,
    value: {
      host,
      port,
      preset,
      fps: Number(fpsRaw.toFixed(2)),
      timecodeHz: Number(hzRaw.toFixed(2)),
      useBundles,
      ...(qlabWorkspaceId ? { qlabWorkspaceId } : {}),
    },
  };
}

/** 将单条 OSC 消息格式化为监控面板可读摘要 */
export function formatOscMessageSummary(msg: OscMessage): string {
  const tags = ',' + msg.args.map((a) => a.type).join('');
  const vals = msg.args.map((a) => {
    switch (a.type) {
      case 'i':
        return String(a.value);
      case 'f':
        return Number(a.value.toFixed(3)).toString();
      case 's':
        return JSON.stringify(a.value);
      case 'T':
        return 'true';
      case 'F':
        return 'false';
    }
  });
  return `${msg.address} [${tags}]${vals.length > 0 ? ' ' + vals.join(' ') : ''}`;
}

/* ============================================================
 * OscTimecodeScheduler —— OSC 时间码与卡点调度状态机
 * ============================================================ */

export interface OscSchedulerConfig {
  preset?: OscTargetPreset;
  fps?: number;
  timecodeHz?: number;
  useBundles?: boolean;
  qlabWorkspaceId?: string;
  /** 急停时是否始终附带 QLab `/panic`（默认 true，安全优先） */
  alwaysQlabPanicOnEstop?: boolean;
}

export interface OscSchedulerTickInput {
  showId?: string;
  state: OscShowState;
  showTimeS: number;
  playing: boolean;
  speedScale?: number;
  wallNowMs: number;
  estopActive: boolean;
  estopReason?: string;
  cues?: readonly OscCueDescriptor[];
}

export interface OscScheduledOutput {
  messages: OscMessage[];
  /** 已编码的 OSC 1.0 二进制 UDP 负载（若 useBundles=true 且多条消息则合为单个 `#bundle`） */
  packets: Uint8Array[];
  /** 本次 tick 是否触发了急停应急帧 */
  estopEmitted: boolean;
  /** 本次 tick 是否因急停锁存而抑制了常规播放/卡点 */
  suppressedByEstop: boolean;
  /** 本次 tick 检测到时间回跳/重定位并清空了卡点去重集合 */
  seekDetected: boolean;
}

export interface OscSchedulerStats {
  packetsBuilt: number;
  timecodesSent: number;
  cuesSent: number;
  statesSent: number;
  estopsSent: number;
  suppressedByEstop: number;
}

export interface OscSchedulerSnapshot {
  estopLatched: boolean;
  lastState: OscShowState | null;
  lastShowTimeS: number | null;
  firedCueCount: number;
  config: Required<Omit<OscSchedulerConfig, 'qlabWorkspaceId'>> & { qlabWorkspaceId?: string };
  stats: OscSchedulerStats;
}

export class OscTimecodeScheduler {
  private preset: OscTargetPreset;
  private fps: number;
  private timecodeHz: number;
  private useBundles: boolean;
  private qlabWorkspaceId: string | undefined;
  private alwaysQlabPanicOnEstop: boolean;

  private firedCueKeys: Set<string> = new Set();
  private lastTimecodeSentWallMs: number | null = null;
  private lastShowTimeS: number | null = null;
  private lastState: OscShowState | null = null;
  private estopLatched = false;
  private stats: OscSchedulerStats = {
    packetsBuilt: 0,
    timecodesSent: 0,
    cuesSent: 0,
    statesSent: 0,
    estopsSent: 0,
    suppressedByEstop: 0,
  };

  constructor(config?: OscSchedulerConfig) {
    this.preset = config?.preset ?? 'dual';
    this.fps = clampNumber(config?.fps ?? 30, 1, 120);
    this.timecodeHz = clampNumber(config?.timecodeHz ?? 10, 1, 60);
    this.useBundles = Boolean(config?.useBundles);
    this.qlabWorkspaceId = config?.qlabWorkspaceId?.trim()
      ? sanitizeOscSegment(config.qlabWorkspaceId, '')
      : undefined;
    this.alwaysQlabPanicOnEstop = config?.alwaysQlabPanicOnEstop !== false;
  }

  updateConfig(config: OscSchedulerConfig): void {
    if (config.preset !== undefined) this.preset = config.preset;
    if (config.fps !== undefined) this.fps = clampNumber(config.fps, 1, 120);
    if (config.timecodeHz !== undefined) this.timecodeHz = clampNumber(config.timecodeHz, 1, 60);
    if (config.useBundles !== undefined) this.useBundles = Boolean(config.useBundles);
    if (config.qlabWorkspaceId !== undefined) {
      this.qlabWorkspaceId = config.qlabWorkspaceId.trim()
        ? sanitizeOscSegment(config.qlabWorkspaceId, '')
        : undefined;
    }
    if (config.alwaysQlabPanicOnEstop !== undefined) {
      this.alwaysQlabPanicOnEstop = Boolean(config.alwaysQlabPanicOnEstop);
    }
  }

  /** 显式通知 seek（拖拽/跳转）：清零卡点去重集合，下次 tick 立即刷新时间码且不补发历史卡点 */
  notifySeek(targetShowTimeS: number): void {
    const safeS = Number.isFinite(targetShowTimeS) && targetShowTimeS >= 0 ? targetShowTimeS : 0;
    this.firedCueKeys.clear();
    this.lastShowTimeS = safeS <= 0 ? -1e-6 : safeS;
    this.lastTimecodeSentWallMs = null;
  }

  /** 显式通知 stop：清零卡点去重集合与时间游标 */
  notifyStop(): void {
    this.firedCueKeys.clear();
    this.lastShowTimeS = null;
    this.lastTimecodeSentWallMs = null;
  }

  /**
   * 急停瞬发入口（不受节流限制、即使重复按下也立即重发 `/roboatc/estop` + `/panic`）。
   * 锁存 `estopLatched = true`，绝不自动恢复。
   */
  triggerEstop(params?: {
    reason?: string;
    showTimeS?: number;
    showId?: string;
    wallNowMs?: number;
  }): OscScheduledOutput {
    const showTimeS = params?.showTimeS ?? Math.max(0, this.lastShowTimeS ?? 0);
    this.estopLatched = true;
    this.lastState = 'estopped';
    this.firedCueKeys.clear();
    this.lastTimecodeSentWallMs = null;

    const presetInfo = OSC_TARGET_PRESETS[this.preset];
    const messages = buildOscEstopMessages({
      reason: params?.reason ?? 'estop',
      showTimeS,
      showId: params?.showId ?? '',
      qlabWorkspaceId: this.qlabWorkspaceId,
      includeQlabPanic: this.alwaysQlabPanicOnEstop || presetInfo.sendQlabCues,
    });
    const packets = this.encodeBatch(messages, params?.wallNowMs, true);
    this.stats.estopsSent += 1;
    this.stats.statesSent += 1;
    this.stats.packetsBuilt += packets.length;

    return {
      messages,
      packets,
      estopEmitted: true,
      suppressedByEstop: false,
      seekDetected: false,
    };
  }

  /**
   * 同步外部桥接/上游已处于急停锁存的 Fail-Closed 状态（不重发网络包，仅锁存本地调度器）。
   * 锁存后阻断一切常规卡点与时间码发送，须显式 `clearEstopLatch(true)` 才可解除。
   */
  latchExternalEstop(): void {
    this.estopLatched = true;
    this.lastState = 'estopped';
    this.firedCueKeys.clear();
    this.lastTimecodeSentWallMs = null;
  }

  /**
   * 显式解除急停锁存（必须 `confirmed === true`）。
   * 解除后仅落回 `stopped` 态并清空去重集合，绝不自动下发 `/start`、`/resume` 或任何卡点。
   */
  clearEstopLatch(confirmed: boolean): boolean {
    if (confirmed !== true) return false;
    this.estopLatched = false;
    this.lastState = 'stopped';
    this.firedCueKeys.clear();
    this.lastShowTimeS = null;
    this.lastTimecodeSentWallMs = null;
    return true;
  }

  /** 推进一帧时钟与状态，按节流/去重/安全门规则生成待发 OSC 消息与二进制包 */
  tick(input: OscSchedulerTickInput): OscScheduledOutput {
    const safeShowS = Number.isFinite(input.showTimeS) && input.showTimeS >= 0 ? input.showTimeS : 0;
    const safeWallMs = Number.isFinite(input.wallNowMs) ? input.wallNowMs : Date.now();
    const showId = input.showId ?? '';

    // 1. 急停绝对最高优先级（Fail-Closed）
    if (input.estopActive || input.state === 'estopped') {
      if (!this.estopLatched) {
        return this.triggerEstop({
          reason: input.estopReason ?? 'estop',
          showTimeS: safeShowS,
          showId,
          wallNowMs: safeWallMs,
        });
      }
      this.stats.suppressedByEstop += 1;
      return {
        messages: [],
        packets: [],
        estopEmitted: false,
        suppressedByEstop: true,
        seekDetected: false,
      };
    }

    // 急停锁存期间绝不因上游 estopActive=false 自动恢复
    if (this.estopLatched) {
      this.stats.suppressedByEstop += 1;
      return {
        messages: [],
        packets: [],
        estopEmitted: false,
        suppressedByEstop: true,
        seekDetected: false,
      };
    }

    const messages: OscMessage[] = [];
    let seekDetected = false;

    // 2. Stop / Idle 状态：清零去重集合与时间游标
    if (input.state === 'stopped' || input.state === 'idle') {
      this.firedCueKeys.clear();
      this.lastShowTimeS = null;
    }

    // 3. 检测回跳 seek（清零去重集合并立刻刷新时间码）
    if (this.lastShowTimeS !== null && safeShowS < this.lastShowTimeS - 1e-6) {
      this.firedCueKeys.clear();
      seekDetected = true;
      this.lastShowTimeS = safeShowS <= 0 ? -1e-6 : safeShowS;
      this.lastTimecodeSentWallMs = null;
    }

    // 4. 状态变化发送 `/roboatc/state`
    const stateChanged = input.state !== this.lastState;
    if (stateChanged) {
      this.lastState = input.state;
      messages.push(
        buildOscStateMessage({
          state: input.state,
          showId,
          showTimeS: safeShowS,
          estopActive: false,
        }),
      );
      this.stats.statesSent += 1;
    }

    // 5. 正常播放时的卡点触发与去重
    const presetInfo = OSC_TARGET_PRESETS[this.preset];
    if (input.playing && input.state === 'running') {
      const prevS = this.lastShowTimeS === null ? -1e-6 : this.lastShowTimeS;
      if (input.cues && input.cues.length > 0 && safeShowS >= prevS) {
        const hits: OscCueDescriptor[] = [];
        for (const cue of input.cues) {
          if (!Number.isFinite(cue.showTimeS)) continue;
          if (cue.showTimeS > prevS && cue.showTimeS <= safeShowS) {
            hits.push(cue);
          }
        }
        hits.sort((a, b) => a.showTimeS - b.showTimeS);
        for (const cue of hits) {
          const dedupKey = `${cue.source}:${cue.id}:${cue.showTimeS.toFixed(3)}`;
          if (this.firedCueKeys.has(dedupKey)) continue;
          if (this.firedCueKeys.size >= OSC_MAX_DEDUP_ENTRIES) {
            // 有界保护：淘汰最早的一条
            const oldest = this.firedCueKeys.values().next().value;
            if (oldest !== undefined) this.firedCueKeys.delete(oldest);
          }
          this.firedCueKeys.add(dedupKey);
          if (presetInfo.sendRoboatcCues) {
            messages.push(buildOscCueMessage(cue));
          }
          if (presetInfo.sendQlabCues) {
            messages.push(buildQlabCueStartMessage(cue.qlabCueId ?? cue.id, this.qlabWorkspaceId));
          }
          this.stats.cuesSent += 1;
        }
      }
      this.lastShowTimeS = safeShowS;
    } else if (input.state === 'held' || input.state === 'armed') {
      // 暂停/待发态更新游标但不触发历史卡点
      this.lastShowTimeS = safeShowS <= 0 ? -1e-6 : safeShowS;
    }

    // 6. 节流发送 `/roboatc/timecode`（状态切换或 seek 时绕过节流立刻同步）
    const minIntervalMs = 1000 / this.timecodeHz;
    const dueForTimecode =
      this.lastTimecodeSentWallMs === null ||
      safeWallMs < this.lastTimecodeSentWallMs ||
      safeWallMs - this.lastTimecodeSentWallMs >= minIntervalMs - 1e-6;
    if (dueForTimecode || stateChanged || seekDetected) {
      messages.push(
        buildOscTimecodeMessage({
          showTimeS: safeShowS,
          fps: this.fps,
          playing: input.playing && input.state === 'running',
          speedScale: input.speedScale ?? 1.0,
        }),
      );
      this.lastTimecodeSentWallMs = safeWallMs;
      this.stats.timecodesSent += 1;
    }

    const packets = this.encodeBatch(messages, safeWallMs, false);
    this.stats.packetsBuilt += packets.length;

    return {
      messages,
      packets,
      estopEmitted: false,
      suppressedByEstop: false,
      seekDetected,
    };
  }

  getSnapshot(): OscSchedulerSnapshot {
    return {
      estopLatched: this.estopLatched,
      lastState: this.lastState,
      lastShowTimeS: this.lastShowTimeS,
      firedCueCount: this.firedCueKeys.size,
      config: {
        preset: this.preset,
        fps: this.fps,
        timecodeHz: this.timecodeHz,
        useBundles: this.useBundles,
        alwaysQlabPanicOnEstop: this.alwaysQlabPanicOnEstop,
        ...(this.qlabWorkspaceId ? { qlabWorkspaceId: this.qlabWorkspaceId } : {}),
      },
      stats: { ...this.stats },
    };
  }

  private encodeBatch(
    messages: OscMessage[],
    wallNowMs: number | undefined,
    immediate: boolean,
  ): Uint8Array[] {
    if (messages.length === 0) return [];
    if (this.useBundles) {
      const timetag =
        immediate || wallNowMs === undefined || !Number.isFinite(wallNowMs)
          ? { ...OSC_TIMETAG_IMMEDIATE }
          : unixMsToNtpTimetag(wallNowMs);
      return [
        encodeOscBundle({
          timetag,
          elements: messages.map((message) => ({ kind: 'message', message })),
        }),
      ];
    }
    return messages.map((m) => encodeOscMessage(m));
  }
}

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}
