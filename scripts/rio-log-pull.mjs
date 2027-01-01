#!/usr/bin/env node
/**
 * rio-log-pull —— RoboATC §10.6 机器人端 `.wpilog` 日志拉取工具与本地回环 HTTP 控制服务。
 *
 * 零新增外部依赖：仅使用 Node 内置模块 + 系统 `ssh` / `scp`（全参数走 `execFile` argv 数组，严禁 shell 拼接）。
 *
 * 能力：
 *  1. 真实 roboRIO SSH/SCP 传输（`lvuser@<host>`，枚举 `/U/logs`、`/home/lvuser/logs`、`/media/sda1/logs`；
 *     支持队号 → LAN `10.TE.AM.2` 与 USB `172.22.11.2`）；
 *  2. 离线模拟目录模式（`--mock-dir <dir>`）供无硬件本地全链路测试与 `--self-test`；
 *  3. 严格安全防线：主机名/队号校验、路径穿越与命令注入拒收、符号链接越界拦截、
 *     `WPILOG` 6 字节二进制魔数 + 版本 `0x0100` 校验（损坏文件拒收并立即删除半成品）、
 *     单文件大小上限防护、基于文件大小 + SHA-256 的增量跳过；
 *  4. 仅绑定 `127.0.0.1` 的轻量 HTTP 服务（`/health`、`/list`、`/pull`、`/file/:name`），
 *     监听 `error` 与 `SIGINT`/`SIGTERM`，退出时 100% 释放端口。
 *
 * 用法：
 *  node scripts/rio-log-pull.mjs --port 18710 --out-dir ./rio-logs [--mock-dir ./mock-logs]
 *  node scripts/rio-log-pull.mjs list --team 8810 [--usb] [--host 10.88.10.2] [--mock-dir ./mock-logs]
 *  node scripts/rio-log-pull.mjs pull --team 8810 --out-dir ./rio-logs [--usb] [--mock-dir ./mock-logs] [--file name.wpilog]
 *  node scripts/rio-log-pull.mjs --self-test [--port 18716]
 */
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';

export const DEFAULT_HTTP_HOST = '127.0.0.1';
export const DEFAULT_HTTP_PORT = 18710;
export const DEFAULT_SELF_TEST_PORT = 18716;
export const RIO_USB_HOST = '172.22.11.2';
export const RIO_SSH_USER = 'lvuser';
export const ALLOWED_REMOTE_DIRS = Object.freeze([
  '/U/logs',
  '/home/lvuser/logs',
  '/media/sda1/logs',
]);
export const DEFAULT_MAX_FILE_SIZE_BYTES = 64 * 1024 * 1024; // 64 MiB
export const MAX_EXTRA_HEADER_BYTES = 1024 * 1024; // 1 MiB
export const WPILOG_MAGIC_BYTES = Buffer.from('WPILOG', 'ascii');
export const WPILOG_VERSION_1_0 = 0x0100;

const MAX_HTTP_BODY_BYTES = 256 * 1024;
const INDEX_FILE_NAME = '.rio-log-index.json';
const MAX_FILENAME_LENGTH = 180;
const DEFAULT_SSH_TIMEOUT_SEC = 8;
const DEFAULT_SCP_TIMEOUT_MS = 60_000;

/**
 * 常量远端枚举脚本（零用户输入拼接）：
 * 仅遍历 roboRIO 三个白名单目录，跳过符号链接，输出 `size<TAB>mtimeSec<TAB>fullPath`。
 */
const REMOTE_LIST_COMMAND =
  'for d in /U/logs /home/lvuser/logs /media/sda1/logs; do ' +
  'if [ -d "$d" ]; then ' +
  'for f in "$d"/*.wpilog; do ' +
  'if [ -f "$f" ] && [ ! -L "$f" ]; then ' +
  'stat -c "%s\t%Y\t%n" "$f" 2>/dev/null || ' +
  '{ sz=$(wc -c < "$f" 2>/dev/null | tr -d " \t\r\n"); printf "%s\t0\t%s\n" "${sz:-0}" "$f"; }; ' +
  'fi; done; fi; done';

const SHELL_META_RE = /[\x00-\x1f\x7f;&|`$()<>'"\\!{}*?[\]~#\s]/;
const VALID_IPV4_OCTET_RE = /^(?:0|[1-9][0-9]{0,2})$/;
const VALID_HOSTNAME_RE =
  /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?))*$/;
const VALID_LOG_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,172}\.wpilog$/;

// ============================================================
// 安全校验器（全部导出，供 HTTP 层、CLI 层与自动化单测共用）
// ============================================================

export function validateTeamNumber(raw) {
  const n = typeof raw === 'string' && raw.trim() !== '' ? Number(raw.trim()) : raw;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > 25599) {
    return { ok: false, code: 'INVALID_TEAM', error: '队号必须为 1–25599 的整数' };
  }
  return { ok: true, team: n };
}

export function teamToRioLanHost(team) {
  const checked = validateTeamNumber(team);
  if (!checked.ok) throw new Error(checked.error);
  const hi = Math.floor(checked.team / 100);
  const lo = checked.team % 100;
  return `10.${hi}.${lo}.2`;
}

export function isValidIpv4(host) {
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  for (const part of parts) {
    if (!VALID_IPV4_OCTET_RE.test(part)) return false;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return false;
  }
  return true;
}

export function validateRioHost(rawHost) {
  if (typeof rawHost !== 'string') {
    return { ok: false, code: 'INVALID_HOST', error: '主机地址必须为非空字符串' };
  }
  if (rawHost.length === 0 || rawHost.length > 253) {
    return { ok: false, code: 'INVALID_HOST', error: '主机地址长度无效（1–253）' };
  }
  if (SHELL_META_RE.test(rawHost)) {
    return { ok: false, code: 'INVALID_HOST', error: '主机地址含非法控制字符、空白或 shell 元字符' };
  }
  if (rawHost.startsWith('-') || rawHost.startsWith('.') || rawHost.endsWith('.')) {
    return { ok: false, code: 'INVALID_HOST', error: '主机地址禁止以 - 或 . 开头/结尾' };
  }
  // 若全由数字与点组成，必须严格满足四段无前导零 IPv4（阻断 999.1.1.1 与八进制 IP 绕过）
  if (/^[0-9.]+$/.test(rawHost)) {
    if (!isValidIpv4(rawHost)) {
      return { ok: false, code: 'INVALID_HOST', error: `非法 IPv4 地址：${rawHost}` };
    }
    return { ok: true, host: rawHost, kind: 'ipv4' };
  }
  if (!VALID_HOSTNAME_RE.test(rawHost)) {
    return { ok: false, code: 'INVALID_HOST', error: `非法主机名：${rawHost}` };
  }
  return { ok: true, host: rawHost, kind: 'hostname' };
}

export function resolveTarget({ host, team, transport } = {}) {
  const mode = transport === 'usb' ? 'usb' : transport === 'custom' ? 'custom' : 'lan';
  if (host !== undefined && host !== null && String(host).length > 0) {
    const checked = validateRioHost(String(host));
    if (!checked.ok) return checked;
    let parsedTeam = null;
    if (team !== undefined && team !== null && String(team) !== '') {
      const tc = validateTeamNumber(team);
      if (!tc.ok) return tc;
      parsedTeam = tc.team;
    }
    return { ok: true, host: checked.host, team: parsedTeam, transport: mode };
  }
  if (mode === 'usb') {
    let parsedTeam = null;
    if (team !== undefined && team !== null && String(team) !== '') {
      const tc = validateTeamNumber(team);
      if (!tc.ok) return tc;
      parsedTeam = tc.team;
    }
    return { ok: true, host: RIO_USB_HOST, team: parsedTeam, transport: 'usb' };
  }
  if (team !== undefined && team !== null && String(team) !== '') {
    const tc = validateTeamNumber(team);
    if (!tc.ok) return tc;
    return { ok: true, host: teamToRioLanHost(tc.team), team: tc.team, transport: 'lan' };
  }
  return { ok: false, code: 'MISSING_TARGET', error: '请提供合法队号、USB 模式或主机地址' };
}

export function validateRemoteDir(dir) {
  if (typeof dir !== 'string' || !ALLOWED_REMOTE_DIRS.includes(dir)) {
    return {
      ok: false,
      code: 'INVALID_REMOTE_DIR',
      error: `远端目录不在白名单中（仅允许 ${ALLOWED_REMOTE_DIRS.join(', ')}）`,
    };
  }
  return { ok: true, remoteDir: dir };
}

export function validateLogFileName(name) {
  if (typeof name !== 'string' || name.length === 0 || name.length > MAX_FILENAME_LENGTH) {
    return { ok: false, code: 'INVALID_FILENAME', error: '日志文件名长度无效' };
  }
  if (name.includes('/') || name.includes('\\') || name.includes('..') || name.includes(':')) {
    return { ok: false, code: 'PATH_TRAVERSAL', error: '文件名禁止包含路径分隔符或 .. 穿越序列' };
  }
  if (SHELL_META_RE.test(name)) {
    return { ok: false, code: 'INVALID_FILENAME', error: '文件名含非法控制字符或 shell 元字符' };
  }
  if (name.startsWith('-') || name.startsWith('.')) {
    return { ok: false, code: 'INVALID_FILENAME', error: '文件名禁止以 - 或 . 开头' };
  }
  if (!name.endsWith('.wpilog')) {
    return { ok: false, code: 'INVALID_EXTENSION', error: '仅允许 .wpilog 扩展名文件' };
  }
  if (!VALID_LOG_FILENAME_RE.test(name)) {
    return { ok: false, code: 'INVALID_FILENAME', error: '文件名仅允许 ASCII 字母、数字、点、下划线与连字符' };
  }
  return { ok: true, name };
}

export function isSubPath(rootReal, candidateReal) {
  const rel = path.relative(rootReal, candidateReal);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * 严格检查候选路径是否位于基准目录之内，且不是指向外部的符号链接。
 * `rejectAnySymlink=true` 时即使符号链接指向目录内也拒绝（防 TOCTOU 与循环链接）。
 */
export async function assertSafeContainment(baseDir, candidatePath, { rejectAnySymlink = false } = {}) {
  const baseReal = await realpath(baseDir);
  const resolved = path.resolve(baseReal, candidatePath);
  if (!isSubPath(baseReal, resolved)) {
    return { ok: false, code: 'PATH_TRAVERSAL', error: '目标路径越出允许目录范围' };
  }

  let lst;
  try {
    lst = await lstat(resolved);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { ok: false, code: 'NOT_FOUND', error: '文件不存在' };
    }
    return { ok: false, code: 'STAT_ERROR', error: err instanceof Error ? err.message : String(err) };
  }

  if (lst.isSymbolicLink()) {
    let targetReal;
    try {
      targetReal = await realpath(resolved);
    } catch {
      return { ok: false, code: 'SYMLINK_ESCAPE', error: '符号链接目标不可解析，已拒收' };
    }
    if (!isSubPath(baseReal, targetReal)) {
      return { ok: false, code: 'SYMLINK_ESCAPE', error: '符号链接越界指向允许目录之外，已拒收' };
    }
    if (rejectAnySymlink) {
      return { ok: false, code: 'SYMLINK_REJECTED', error: '安全策略禁止读取符号链接文件' };
    }
  }

  let finalStat;
  try {
    finalStat = await stat(resolved);
  } catch (err) {
    return { ok: false, code: 'STAT_ERROR', error: err instanceof Error ? err.message : String(err) };
  }
  if (!finalStat.isFile()) {
    return { ok: false, code: 'NOT_A_FILE', error: '目标不是普通文件' };
  }

  const finalReal = await realpath(resolved);
  if (!isSubPath(baseReal, finalReal)) {
    return { ok: false, code: 'SYMLINK_ESCAPE', error: '真实路径越界，已拒收' };
  }

  return { ok: true, realPath: finalReal, stat: finalStat };
}

/**
 * 校验 WPILOG 二进制文件头：
 *  - 至少 12 字节；
 *  - 前 6 字节为 ASCII `WPILOG`；
 *  - 字节 6..7 为 u16LE 版本号 `0x0100`（v1.0）；
 *  - 字节 8..11 为 u32LE `extraHeaderSize`，且 `12 + extraHeaderSize <= totalSize`。
 */
export function validateWpilogHeaderBytes(buf, totalFileSize = buf?.length ?? 0) {
  if (!buf || !(buf instanceof Uint8Array)) {
    return { ok: false, code: 'INVALID_WPILOG', error: 'WPILOG 缓冲为空' };
  }
  const actualTotal = Number.isFinite(totalFileSize) && totalFileSize >= buf.length ? totalFileSize : buf.length;
  if (buf.length < 12 || actualTotal < 12) {
    return {
      ok: false,
      code: 'WPILOG_TRUNCATED',
      error: `文件过短（${actualTotal} B < 12 B），不是合法 WPILOG 文件`,
    };
  }
  for (let i = 0; i < 6; i++) {
    if (buf[i] !== WPILOG_MAGIC_BYTES[i]) {
      return {
        ok: false,
        code: 'INVALID_WPILOG_MAGIC',
        error: 'WPILOG 6 字节魔数校验失败（期望 ASCII "WPILOG"）',
      };
    }
  }
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const version = dv.getUint16(6, true);
  const major = (version >>> 8) & 0xff;
  const minor = version & 0xff;
  if (version !== WPILOG_VERSION_1_0) {
    return {
      ok: false,
      code: 'UNSUPPORTED_WPILOG_VERSION',
      error: `不支持的 WPILOG 版本 0x${version.toString(16).padStart(4, '0')}（期望 0x0100 / v1.0）`,
    };
  }
  const extraHeaderSize = dv.getUint32(8, true);
  if (extraHeaderSize > MAX_EXTRA_HEADER_BYTES || 12 + extraHeaderSize > actualTotal) {
    return {
      ok: false,
      code: 'INVALID_WPILOG_EXTRA_HEADER',
      error: `WPILOG extraHeaderSize=${extraHeaderSize} 越界（文件总长 ${actualTotal} B）`,
    };
  }
  const extraEnd = Math.min(buf.length, 12 + extraHeaderSize);
  const extraHeader = new TextDecoder('utf-8', { fatal: false }).decode(buf.subarray(12, extraEnd));
  return {
    ok: true,
    version,
    versionLabel: `${major}.${minor}`,
    extraHeaderSize,
    extraHeader,
  };
}

/** 流式读取文件头校验 + 计算完整文件 SHA-256，避免将超大文件整块载入内存 */
export async function inspectWpilogFile(filePath, maxFileSizeBytes = DEFAULT_MAX_FILE_SIZE_BYTES) {
  const st = await stat(filePath);
  if (!st.isFile()) {
    return { ok: false, code: 'NOT_A_FILE', error: '目标不是普通文件' };
  }
  if (st.size > maxFileSizeBytes) {
    return {
      ok: false,
      code: 'FILE_TOO_LARGE',
      size: st.size,
      error: `文件超过单文件大小上限（${st.size} B > ${maxFileSizeBytes} B）`,
    };
  }
  const headCap = Math.min(st.size, 12 + 4096);
  const headBuf = Buffer.alloc(headCap);
  if (headCap > 0) {
    const fh = await open(filePath, 'r');
    try {
      await fh.read(headBuf, 0, headCap, 0);
    } finally {
      await fh.close();
    }
  }
  const header = validateWpilogHeaderBytes(headBuf, st.size);
  if (!header.ok) {
    return { ok: false, code: header.code, error: header.error, size: st.size };
  }
  // 若 extraHeader 超过前 4 KiB，按实长再读一次确保完整解码
  let extraHeader = header.extraHeader;
  if (12 + header.extraHeaderSize > headCap) {
    const fullExtra = Buffer.alloc(header.extraHeaderSize);
    const fh = await open(filePath, 'r');
    try {
      await fh.read(fullExtra, 0, header.extraHeaderSize, 12);
    } finally {
      await fh.close();
    }
    extraHeader = fullExtra.toString('utf8');
  }
  const sha256 = await sha256File(filePath);
  return {
    ok: true,
    size: st.size,
    mtimeMs: Math.round(st.mtimeMs),
    sha256,
    header: {
      version: header.version,
      versionLabel: header.versionLabel,
      extraHeaderSize: header.extraHeaderSize,
      extraHeader,
    },
  };
}

export async function sha256File(filePath) {
  const hash = createHash('sha256');
  await new Promise((resolve, reject) => {
    const rs = createReadStream(filePath);
    rs.on('error', reject);
    rs.on('data', (chunk) => hash.update(chunk));
    rs.on('end', resolve);
  });
  return hash.digest('hex');
}

// ============================================================
// 本地索引缓存（记录已拉取文件的 size + sha256，支持增量跳过）
// ============================================================

async function loadIndex(outDir) {
  const idxPath = path.join(outDir, INDEX_FILE_NAME);
  try {
    const text = await readFile(idxPath, 'utf8');
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && parsed.files && typeof parsed.files === 'object') {
      return parsed;
    }
  } catch {
    /* 首次运行或索引损坏时从空重建 */
  }
  return { version: 1, files: {} };
}

async function saveIndex(outDir, indexData) {
  const idxPath = path.join(outDir, INDEX_FILE_NAME);
  const tmpPath = path.join(outDir, `.index-tmp-${randomBytes(6).toString('hex')}.json`);
  try {
    await writeFile(tmpPath, JSON.stringify(indexData, null, 2) + '\n', 'utf8');
    await rename(tmpPath, idxPath);
  } catch {
    await unlink(tmpPath).catch(() => {});
  }
}

async function getLocalFileState(outDir, fileName, indexData) {
  const check = validateLogFileName(fileName);
  if (!check.ok) return null;
  const full = path.join(outDir, check.name);
  const safe = await assertSafeContainment(outDir, full, { rejectAnySymlink: true });
  if (!safe.ok) return null;
  const cached = indexData.files[check.name];
  if (
    cached &&
    typeof cached.size === 'number' &&
    cached.size === safe.stat.size &&
    typeof cached.sha256 === 'string' &&
    cached.sha256.length === 64 &&
    Math.round(safe.stat.mtimeMs) === cached.localMtimeMs
  ) {
    return {
      size: safe.stat.size,
      mtimeMs: Math.round(safe.stat.mtimeMs),
      sha256: cached.sha256,
      remoteMtimeMs: typeof cached.remoteMtimeMs === 'number' ? cached.remoteMtimeMs : null,
      remoteHost: typeof cached.remoteHost === 'string' ? cached.remoteHost : null,
      remoteDir: typeof cached.remoteDir === 'string' ? cached.remoteDir : null,
    };
  }
  // 索引不存在或本地文件被改动时重新计算真实 SHA-256
  const sha256 = await sha256File(safe.realPath);
  return {
    size: safe.stat.size,
    mtimeMs: Math.round(safe.stat.mtimeMs),
    sha256,
    remoteMtimeMs: null,
    remoteHost: null,
    remoteDir: null,
  };
}

// ============================================================
// SSH / SCP 后端（严禁 shell 拼接：全参数经 execFile argv 数组）
// ============================================================

function execFileAsync(bin, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      args,
      {
        shell: false,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
        ...options,
      },
      (err, stdout, stderr) => {
        if (err) {
          const detail = stderr ? String(stderr).trim() : err.message;
          const wrapped = new Error(`${bin} 执行失败：${detail}`);
          wrapped.code = err.code ?? 'EXEC_ERROR';
          wrapped.stderr = stderr;
          reject(wrapped);
          return;
        }
        resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      },
    );
  });
}

function buildSshCommonArgs(timeoutSec = DEFAULT_SSH_TIMEOUT_SEC) {
  const sec = Math.max(1, Math.min(30, Math.round(timeoutSec)));
  return [
    '-o',
    'BatchMode=yes',
    '-o',
    `ConnectTimeout=${sec}`,
    '-o',
    'StrictHostKeyChecking=accept-new',
    '-o',
    'NumberOfPasswordPrompts=0',
  ];
}

export function parseRemoteListOutput(stdout) {
  const entries = [];
  let rejectedCount = 0;
  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const size = Number(parts[0]);
    const mtimeSec = Number(parts[1]);
    const fullPath = parts.slice(2).join('\t').trim();
    if (!Number.isFinite(size) || size < 0) continue;

    const remoteDir = path.posix.dirname(fullPath);
    const name = path.posix.basename(fullPath);
    if (!validateRemoteDir(remoteDir).ok || !validateLogFileName(name).ok) {
      rejectedCount++;
      continue;
    }
    const mtimeMs = Number.isFinite(mtimeSec) && mtimeSec > 0 ? Math.round(mtimeSec * 1000) : 0;
    entries.push({
      name,
      remoteDir,
      size: Math.round(size),
      mtimeMs,
      mtimeIso: mtimeMs > 0 ? new Date(mtimeMs).toISOString() : '',
    });
  }
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
  return { entries, rejectedCount };
}

async function listSshLogs(host, timeoutSec = DEFAULT_SSH_TIMEOUT_SEC) {
  const checked = validateRioHost(host);
  if (!checked.ok) throw new Error(checked.error);
  const args = [
    ...buildSshCommonArgs(timeoutSec),
    '--',
    `${RIO_SSH_USER}@${checked.host}`,
    REMOTE_LIST_COMMAND,
  ];
  const { stdout } = await execFileAsync('ssh', args, { timeout: (timeoutSec + 5) * 1000 });
  return parseRemoteListOutput(stdout);
}

async function queryRemoteSha256Ssh(host, remoteDir, fileName, timeoutSec = DEFAULT_SSH_TIMEOUT_SEC) {
  const hc = validateRioHost(host);
  const dc = validateRemoteDir(remoteDir);
  const fc = validateLogFileName(fileName);
  if (!hc.ok || !dc.ok || !fc.ok) return null;
  const remotePath = `${dc.remoteDir}/${fc.name}`;
  // remotePath 仅含白名单目录与 `[A-Za-z0-9._-]+\.wpilog`，不含任何 shell 元字符
  const args = [
    ...buildSshCommonArgs(timeoutSec),
    '--',
    `${RIO_SSH_USER}@${hc.host}`,
    `sha256sum -- ${remotePath}`,
  ];
  try {
    const { stdout } = await execFileAsync('ssh', args, { timeout: (timeoutSec + 10) * 1000 });
    const match = /^([0-9a-fA-F]{64})\s+/.exec(stdout.trim());
    return match ? match[1].toLowerCase() : null;
  } catch {
    return null;
  }
}

async function pullViaScp(host, remoteDir, fileName, tmpDestPath, timeoutSec = DEFAULT_SSH_TIMEOUT_SEC) {
  const hc = validateRioHost(host);
  if (!hc.ok) throw new Error(hc.error);
  const dc = validateRemoteDir(remoteDir);
  if (!dc.ok) throw new Error(dc.error);
  const fc = validateLogFileName(fileName);
  if (!fc.ok) throw new Error(fc.error);
  const remoteSpec = `${RIO_SSH_USER}@${hc.host}:${dc.remoteDir}/${fc.name}`;
  const args = [
    '-B',
    '-q',
    ...buildSshCommonArgs(timeoutSec),
    '--',
    remoteSpec,
    tmpDestPath,
  ];
  await execFileAsync('scp', args, { timeout: DEFAULT_SCP_TIMEOUT_MS });
}

// ============================================================
// Mock 目录后端（无硬件本地全链路测试与自检）
// ============================================================

async function scanMockDir(mockDir) {
  const mockReal = await realpath(mockDir);
  const found = [];
  let rejectedCount = 0;

  // 支持扁平目录或模拟 roboRIO 子目录（U/logs、home/lvuser/logs、media/sda1/logs）
  const scanTargets = [
    { dir: mockReal, remoteDir: '/U/logs' },
    { dir: path.join(mockReal, 'U', 'logs'), remoteDir: '/U/logs' },
    { dir: path.join(mockReal, 'home', 'lvuser', 'logs'), remoteDir: '/home/lvuser/logs' },
    { dir: path.join(mockReal, 'media', 'sda1', 'logs'), remoteDir: '/media/sda1/logs' },
  ];

  const seenNames = new Set();
  for (const target of scanTargets) {
    let dirReal;
    try {
      dirReal = await realpath(target.dir);
    } catch {
      continue;
    }
    if (dirReal !== mockReal && !isSubPath(mockReal, dirReal)) {
      rejectedCount++;
      continue;
    }
    let items;
    try {
      items = await readdir(dirReal, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const dirent of items) {
      if (dirent.isDirectory()) continue;
      const nameCheck = validateLogFileName(dirent.name);
      if (!nameCheck.ok) {
        if (dirent.name.endsWith('.wpilog') || dirent.isSymbolicLink()) rejectedCount++;
        continue;
      }
      const candidatePath = path.join(target.dir, nameCheck.name);
      const safe = await assertSafeContainment(mockReal, candidatePath, { rejectAnySymlink: true });
      if (!safe.ok) {
        rejectedCount++;
        continue;
      }
      const key = `${target.remoteDir}/${nameCheck.name}`;
      if (seenNames.has(key)) continue;
      seenNames.add(key);
      const mtimeMs = Math.round(safe.stat.mtimeMs);
      found.push({
        name: nameCheck.name,
        remoteDir: target.remoteDir,
        size: safe.stat.size,
        mtimeMs,
        mtimeIso: new Date(mtimeMs).toISOString(),
        _mockPath: safe.realPath,
      });
    }
  }

  found.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
  return { entries: found, rejectedCount };
}

async function resolveMockFileCandidate(mockDir, fileName, preferredRemoteDir) {
  const fc = validateLogFileName(fileName);
  if (!fc.ok) return fc;
  const mockReal = await realpath(mockDir);
  const candidates = [];
  if (preferredRemoteDir === '/home/lvuser/logs') {
    candidates.push({ dir: path.join(mockReal, 'home', 'lvuser', 'logs'), remoteDir: '/home/lvuser/logs' });
  } else if (preferredRemoteDir === '/media/sda1/logs') {
    candidates.push({ dir: path.join(mockReal, 'media', 'sda1', 'logs'), remoteDir: '/media/sda1/logs' });
  }
  candidates.push(
    { dir: mockReal, remoteDir: '/U/logs' },
    { dir: path.join(mockReal, 'U', 'logs'), remoteDir: '/U/logs' },
    { dir: path.join(mockReal, 'home', 'lvuser', 'logs'), remoteDir: '/home/lvuser/logs' },
    { dir: path.join(mockReal, 'media', 'sda1', 'logs'), remoteDir: '/media/sda1/logs' },
  );

  for (const cand of candidates) {
    const p = path.join(cand.dir, fc.name);
    let lst;
    try {
      lst = await lstat(p);
    } catch {
      continue;
    }
    if (lst) {
      const safe = await assertSafeContainment(mockReal, p, { rejectAnySymlink: true });
      if (!safe.ok) {
        return { ok: false, code: safe.code, error: safe.error };
      }
      return {
        ok: true,
        realPath: safe.realPath,
        stat: safe.stat,
        remoteDir: cand.remoteDir,
      };
    }
  }
  return { ok: false, code: 'NOT_FOUND', error: `模拟目录中未找到文件：${fc.name}` };
}

async function copyFileCapped(srcPath, destPath, maxBytes) {
  const st = await stat(srcPath);
  if (st.size > maxBytes) {
    const err = new Error(`文件超过单文件大小上限（${st.size} B > ${maxBytes} B）`);
    err.code = 'FILE_TOO_LARGE';
    throw err;
  }
  await pipeline(createReadStream(srcPath), createWriteStream(destPath, { flags: 'wx' }));
}

// ============================================================
// 核心业务：列举 + 增量拉取（带魔数校验、半成品清理与 SHA-256 去重）
// ============================================================

export async function listLogs({
  mockDir = null,
  outDir = null,
  host,
  team,
  transport,
  timeoutSec = DEFAULT_SSH_TIMEOUT_SEC,
} = {}) {
  let target = { host: 'mock-local', team: null, transport: 'mock' };
  const hasTargetParam =
    (host !== undefined && host !== null && String(host) !== '') ||
    (team !== undefined && team !== null && String(team) !== '') ||
    transport === 'usb';

  if (hasTargetParam || !mockDir) {
    const resolved = resolveTarget({ host, team, transport });
    if (!resolved.ok) {
      return { ok: false, statusCode: 400, code: resolved.code, error: resolved.error };
    }
    target = resolved;
  }

  let rawEntries = [];
  let rejectedCount = 0;

  if (mockDir) {
    const scanned = await scanMockDir(mockDir);
    rawEntries = scanned.entries;
    rejectedCount = scanned.rejectedCount;
  } else {
    const listed = await listSshLogs(target.host, timeoutSec);
    rawEntries = listed.entries;
    rejectedCount = listed.rejectedCount;
  }

  const indexData = outDir ? await loadIndex(outDir) : { version: 1, files: {} };
  const files = [];
  for (const item of rawEntries) {
    const local = outDir ? await getLocalFileState(outDir, item.name, indexData) : null;
    const sizeMatches = local !== null && local.size === item.size;
    files.push({
      name: item.name,
      remoteDir: item.remoteDir,
      size: item.size,
      mtimeMs: item.mtimeMs,
      mtimeIso: item.mtimeIso,
      alreadyPulled: sizeMatches,
      localSize: local?.size ?? null,
      localSha256: local?.sha256 ?? null,
    });
  }

  return {
    ok: true,
    mode: mockDir ? 'mock' : 'ssh',
    target,
    files,
    rejectedCount,
  };
}

export async function pullLogs({
  mockDir = null,
  outDir,
  host,
  team,
  transport,
  files = null,
  force = false,
  maxFileSizeBytes = DEFAULT_MAX_FILE_SIZE_BYTES,
  timeoutSec = DEFAULT_SSH_TIMEOUT_SEC,
} = {}) {
  if (!outDir) {
    return { ok: false, statusCode: 400, code: 'MISSING_OUT_DIR', error: '缺少输出目录 outDir' };
  }
  await mkdir(outDir, { recursive: true });
  const outReal = await realpath(outDir);

  let target = { host: 'mock-local', team: null, transport: 'mock' };
  const hasTargetParam =
    (host !== undefined && host !== null && String(host) !== '') ||
    (team !== undefined && team !== null && String(team) !== '') ||
    transport === 'usb';

  if (hasTargetParam || !mockDir) {
    const resolved = resolveTarget({ host, team, transport });
    if (!resolved.ok) {
      return { ok: false, statusCode: 400, code: resolved.code, error: resolved.error };
    }
    target = resolved;
  }

  // 校验显式请求的文件列表
  let requested = null;
  if (files !== null && files !== undefined) {
    if (!Array.isArray(files)) {
      return { ok: false, statusCode: 400, code: 'INVALID_FILES_PARAM', error: 'files 必须是文件名数组' };
    }
    requested = [];
    for (const entry of files) {
      const rawName = typeof entry === 'string' ? entry : entry?.name;
      const rawDir = typeof entry === 'object' && entry !== null ? entry.remoteDir : undefined;
      const fc = validateLogFileName(rawName);
      if (!fc.ok) {
        return { ok: false, statusCode: 400, code: fc.code, error: `${fc.error}（${String(rawName ?? '')}）` };
      }
      let remoteDir = null;
      if (rawDir !== undefined && rawDir !== null && rawDir !== '') {
        const dc = validateRemoteDir(rawDir);
        if (!dc.ok) {
          return { ok: false, statusCode: 400, code: dc.code, error: dc.error };
        }
        remoteDir = dc.remoteDir;
      }
      requested.push({ name: fc.name, remoteDir });
    }
  }

  // 列出候选文件以获取大小与远端目录
  const listed = await listLogs({ mockDir, outDir: outReal, host, team, transport, timeoutSec });
  if (!listed.ok) return listed;

  const catalogByName = new Map();
  for (const f of listed.files) {
    if (!catalogByName.has(f.name)) catalogByName.set(f.name, f);
  }

  const queue =
    requested && requested.length > 0
      ? requested
      : listed.files.map((f) => ({ name: f.name, remoteDir: f.remoteDir }));

  const indexData = await loadIndex(outReal);
  const items = [];
  const summary = { total: queue.length, pulled: 0, skipped: 0, invalid: 0, failed: 0 };

  for (const reqItem of queue) {
    const meta = catalogByName.get(reqItem.name) ?? null;
    const remoteDir = reqItem.remoteDir ?? meta?.remoteDir ?? '/U/logs';
    const destPath = path.join(outReal, reqItem.name);

    // 确认最终目标路径严格位于 outReal 之内
    if (!isSubPath(outReal, destPath)) {
      summary.failed++;
      items.push({
        name: reqItem.name,
        remoteDir,
        status: 'failed',
        size: 0,
        sha256: null,
        code: 'PATH_TRAVERSAL',
        error: '目标路径越出输出目录',
      });
      continue;
    }

    const localState = await getLocalFileState(outReal, reqItem.name, indexData);

    // ---- 1) 模拟目录后端 ----
    if (mockDir) {
      const mockCand = await resolveMockFileCandidate(mockDir, reqItem.name, remoteDir);
      if (!mockCand.ok) {
        summary.failed++;
        items.push({
          name: reqItem.name,
          remoteDir,
          status: 'failed',
          size: 0,
          sha256: null,
          code: mockCand.code,
          error: mockCand.error,
        });
        continue;
      }

      if (mockCand.stat.size > maxFileSizeBytes) {
        summary.failed++;
        items.push({
          name: reqItem.name,
          remoteDir: mockCand.remoteDir,
          status: 'failed',
          size: mockCand.stat.size,
          sha256: null,
          code: 'FILE_TOO_LARGE',
          error: `文件超过大小上限（${mockCand.stat.size} B > ${maxFileSizeBytes} B）`,
        });
        continue;
      }

      // 增量跳过：大小 + SHA-256 双重比对（不跳过校验失败的损坏源文件）
      if (!force && localState && localState.size === mockCand.stat.size) {
        const srcSha = await sha256File(mockCand.realPath);
        if (srcSha === localState.sha256) {
          const localCheck = await inspectWpilogFile(destPath, maxFileSizeBytes);
          if (localCheck.ok) {
            summary.skipped++;
            items.push({
              name: reqItem.name,
              remoteDir: mockCand.remoteDir,
              status: 'skipped',
              reason: 'unchanged_size_sha256',
              size: localCheck.size,
              mtimeMs: Math.round(mockCand.stat.mtimeMs),
              sha256: localCheck.sha256,
              header: localCheck.header,
            });
            continue;
          }
        }
      }

      // 原子拷贝到临时文件，校验 WPILOG 魔数与版本号；不合法立即删除半成品
      const tmpPath = path.join(outReal, `.pull-tmp-${randomBytes(8).toString('hex')}.part`);
      try {
        await copyFileCapped(mockCand.realPath, tmpPath, maxFileSizeBytes);
        const inspected = await inspectWpilogFile(tmpPath, maxFileSizeBytes);
        if (!inspected.ok) {
          await unlink(tmpPath).catch(() => {});
          const isHeaderErr = inspected.code?.includes('WPILOG');
          if (isHeaderErr) summary.invalid++;
          else summary.failed++;
          items.push({
            name: reqItem.name,
            remoteDir: mockCand.remoteDir,
            status: isHeaderErr ? 'invalid' : 'failed',
            size: inspected.size ?? mockCand.stat.size,
            sha256: null,
            code: inspected.code,
            error: inspected.error,
          });
          continue;
        }

        await rename(tmpPath, destPath);
        const finalStat = await stat(destPath);
        indexData.files[reqItem.name] = {
          size: inspected.size,
          sha256: inspected.sha256,
          localMtimeMs: Math.round(finalStat.mtimeMs),
          remoteMtimeMs: Math.round(mockCand.stat.mtimeMs),
          remoteDir: mockCand.remoteDir,
          remoteHost: target.host,
          pulledAt: new Date().toISOString(),
        };
        summary.pulled++;
        items.push({
          name: reqItem.name,
          remoteDir: mockCand.remoteDir,
          status: 'pulled',
          size: inspected.size,
          mtimeMs: Math.round(mockCand.stat.mtimeMs),
          sha256: inspected.sha256,
          header: inspected.header,
        });
      } catch (err) {
        await unlink(tmpPath).catch(() => {});
        summary.failed++;
        items.push({
          name: reqItem.name,
          remoteDir: mockCand.remoteDir,
          status: 'failed',
          size: mockCand.stat.size,
          sha256: null,
          code: err?.code ?? 'PULL_ERROR',
          error: err instanceof Error ? err.message : String(err),
        });
      }
      continue;
    }

    // ---- 2) 真实 roboRIO SSH/SCP 后端 ----
    if (meta && meta.size > maxFileSizeBytes) {
      summary.failed++;
      items.push({
        name: reqItem.name,
        remoteDir,
        status: 'failed',
        size: meta.size,
        sha256: null,
        code: 'FILE_TOO_LARGE',
        error: `远端文件超过大小上限（${meta.size} B > ${maxFileSizeBytes} B）`,
      });
      continue;
    }

    // SSH 增量跳过：大小相等时优先比对远端 sha256sum（或当远端无 sha256sum 时核对大小 + 远端 mtime + 本地 SHA-256 完整性）
    if (!force && meta && localState && localState.size === meta.size) {
      const remoteSha = await queryRemoteSha256Ssh(target.host, remoteDir, reqItem.name, timeoutSec);
      const matchedBySha = remoteSha !== null && remoteSha === localState.sha256;
      const matchedByIndex =
        remoteSha === null &&
        localState.remoteHost === target.host &&
        localState.remoteDir === remoteDir &&
        localState.remoteMtimeMs !== null &&
        meta.mtimeMs > 0 &&
        localState.remoteMtimeMs === meta.mtimeMs;

      if (matchedBySha || matchedByIndex) {
        const localCheck = await inspectWpilogFile(destPath, maxFileSizeBytes);
        if (localCheck.ok && localCheck.sha256 === localState.sha256) {
          summary.skipped++;
          items.push({
            name: reqItem.name,
            remoteDir,
            status: 'skipped',
            reason: matchedBySha ? 'unchanged_size_sha256' : 'unchanged_size_mtime_sha256',
            size: localCheck.size,
            mtimeMs: meta.mtimeMs,
            sha256: localCheck.sha256,
            header: localCheck.header,
          });
          continue;
        }
      }
    }

    const tmpPath = path.join(outReal, `.pull-tmp-${randomBytes(8).toString('hex')}.part`);
    try {
      await pullViaScp(target.host, remoteDir, reqItem.name, tmpPath, timeoutSec);
      const inspected = await inspectWpilogFile(tmpPath, maxFileSizeBytes);
      if (!inspected.ok) {
        await unlink(tmpPath).catch(() => {});
        const isHeaderErr = inspected.code?.includes('WPILOG');
        if (isHeaderErr) summary.invalid++;
        else summary.failed++;
        items.push({
          name: reqItem.name,
          remoteDir,
          status: isHeaderErr ? 'invalid' : 'failed',
          size: inspected.size ?? meta?.size ?? 0,
          sha256: null,
          code: inspected.code,
          error: inspected.error,
        });
        continue;
      }

      if (!force && localState && localState.size === inspected.size && localState.sha256 === inspected.sha256) {
        await unlink(tmpPath).catch(() => {});
        summary.skipped++;
        items.push({
          name: reqItem.name,
          remoteDir,
          status: 'skipped',
          reason: 'unchanged_size_sha256',
          size: inspected.size,
          mtimeMs: meta?.mtimeMs ?? inspected.mtimeMs,
          sha256: inspected.sha256,
          header: inspected.header,
        });
        continue;
      }

      await rename(tmpPath, destPath);
      const finalStat = await stat(destPath);
      indexData.files[reqItem.name] = {
        size: inspected.size,
        sha256: inspected.sha256,
        localMtimeMs: Math.round(finalStat.mtimeMs),
        remoteMtimeMs: meta?.mtimeMs ?? 0,
        remoteDir,
        remoteHost: target.host,
        pulledAt: new Date().toISOString(),
      };
      summary.pulled++;
      items.push({
        name: reqItem.name,
        remoteDir,
        status: 'pulled',
        size: inspected.size,
        mtimeMs: meta?.mtimeMs ?? inspected.mtimeMs,
        sha256: inspected.sha256,
        header: inspected.header,
      });
    } catch (err) {
      await unlink(tmpPath).catch(() => {});
      summary.failed++;
      items.push({
        name: reqItem.name,
        remoteDir,
        status: 'failed',
        size: meta?.size ?? 0,
        sha256: null,
        code: err?.code ?? 'SCP_ERROR',
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  await saveIndex(outReal, indexData);
  return {
    ok: true,
    mode: mockDir ? 'mock' : 'ssh',
    target,
    summary,
    items,
  };
}

// ============================================================
// 仅绑定 127.0.0.1 的轻量本地 HTTP 控制服务
// ============================================================

function resolveAllowedCorsOrigin(originHeader) {
  if (typeof originHeader !== 'string' || originHeader === '') return null;
  if (
    /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::[0-9]{1,5})?$/.test(originHeader) ||
    originHeader === 'tauri://localhost' ||
    originHeader === 'https://tauri.localhost'
  ) {
    return originHeader;
  }
  return null;
}

function writeJson(res, statusCode, payload, corsOrigin) {
  const body = JSON.stringify(payload);
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  };
  if (corsOrigin) {
    headers['access-control-allow-origin'] = corsOrigin;
    headers['vary'] = 'Origin';
  }
  res.writeHead(statusCode, headers);
  res.end(body);
}

async function readJsonBody(req, maxBytes = MAX_HTTP_BODY_BYTES) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      const err = new Error(`请求体超过上限（${maxBytes} B）`);
      err.statusCode = 413;
      err.code = 'BODY_TOO_LARGE';
      throw err;
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      const err = new Error('请求体必须为 JSON 对象');
      err.statusCode = 400;
      err.code = 'INVALID_JSON';
      throw err;
    }
    return parsed;
  } catch (err) {
    if (err?.statusCode) throw err;
    const parseErr = new Error('JSON 解析失败');
    parseErr.statusCode = 400;
    parseErr.code = 'INVALID_JSON';
    throw parseErr;
  }
}

export async function startRioLogPullServer(options = {}) {
  const host = options.host ?? DEFAULT_HTTP_HOST;
  if (host !== '127.0.0.1') {
    throw new Error(`安全策略要求仅允许绑定 127.0.0.1（收到：${String(host)}）`);
  }
  const port = options.port ?? DEFAULT_HTTP_PORT;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`无效监听端口：${String(port)}`);
  }
  const outDir = path.resolve(options.outDir ?? path.join(os.tmpdir(), 'roboatc-rio-logs'));
  await mkdir(outDir, { recursive: true });
  const outReal = await realpath(outDir);

  const mockDir = options.mockDir ? await realpath(path.resolve(options.mockDir)) : null;
  const maxFileSizeBytes =
    Number.isInteger(options.maxFileSizeBytes) && options.maxFileSizeBytes > 0
      ? options.maxFileSizeBytes
      : DEFAULT_MAX_FILE_SIZE_BYTES;
  const timeoutSec = options.timeoutSec ?? DEFAULT_SSH_TIMEOUT_SEC;

  const startedAt = Date.now();
  let closed = false;
  const sockets = new Set();

  const server = http.createServer(async (req, res) => {
    const corsOrigin = resolveAllowedCorsOrigin(req.headers.origin);
    if (req.method === 'OPTIONS') {
      const headers = {
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers': 'content-type',
        'access-control-max-age': '600',
      };
      if (corsOrigin) {
        headers['access-control-allow-origin'] = corsOrigin;
        headers['vary'] = 'Origin';
      }
      res.writeHead(204, headers);
      res.end();
      return;
    }

    try {
      const rawUrl = req.url ?? '/';
      const qIdx = rawUrl.indexOf('?');
      const rawPath = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
      const parsedUrl = new URL(rawUrl, `http://${host}:${port || 1}`);

      // GET /health
      if (req.method === 'GET' && rawPath === '/health') {
        const idx = await loadIndex(outReal);
        writeJson(
          res,
          200,
          {
            ok: true,
            service: 'rio-log-pull',
            mode: mockDir ? 'mock' : 'ssh',
            host: DEFAULT_HTTP_HOST,
            port: server.address()?.port ?? port,
            outDirName: path.basename(outReal),
            maxFileSizeBytes,
            indexedCount: Object.keys(idx.files).length,
            uptimeMs: Date.now() - startedAt,
          },
          corsOrigin,
        );
        return;
      }

      // GET /list
      if (req.method === 'GET' && rawPath === '/list') {
        const hostParam = parsedUrl.searchParams.get('host') ?? undefined;
        const teamParam = parsedUrl.searchParams.get('team') ?? undefined;
        const transportParam = parsedUrl.searchParams.get('transport') ?? undefined;
        const result = await listLogs({
          mockDir,
          outDir: outReal,
          host: hostParam,
          team: teamParam,
          transport: transportParam,
          timeoutSec,
        });
        writeJson(res, result.ok ? 200 : result.statusCode ?? 400, result, corsOrigin);
        return;
      }

      // POST /pull
      if (req.method === 'POST' && rawPath === '/pull') {
        const body = await readJsonBody(req);
        const result = await pullLogs({
          mockDir,
          outDir: outReal,
          host: body.host,
          team: body.team,
          transport: body.transport,
          files: body.files ?? null,
          force: body.force === true,
          maxFileSizeBytes,
          timeoutSec,
        });
        writeJson(res, result.ok ? 200 : result.statusCode ?? 400, result, corsOrigin);
        return;
      }

      // GET /file/:name（先查原始路径防 URL 规范化掩盖 `..` 或 `%2f` 穿越）
      if (req.method === 'GET' && rawPath.startsWith('/file/')) {
        const rawSegment = rawPath.slice('/file/'.length);
        if (
          rawSegment.includes('/') ||
          rawSegment.includes('\\') ||
          /(?:%2f|%5c|%2e%2e|\.\.)/i.test(rawSegment)
        ) {
          writeJson(
            res,
            400,
            { ok: false, code: 'PATH_TRAVERSAL', error: '非法路径穿越请求' },
            corsOrigin,
          );
          return;
        }
        let decodedName;
        try {
          decodedName = decodeURIComponent(rawSegment);
        } catch {
          writeJson(
            res,
            400,
            { ok: false, code: 'INVALID_FILENAME', error: '文件名 URI 编码无效' },
            corsOrigin,
          );
          return;
        }
        const fc = validateLogFileName(decodedName);
        if (!fc.ok) {
          writeJson(res, 400, { ok: false, code: fc.code, error: fc.error }, corsOrigin);
          return;
        }
        const targetPath = path.join(outReal, fc.name);
        const safe = await assertSafeContainment(outReal, targetPath, { rejectAnySymlink: true });
        if (!safe.ok) {
          const status =
            safe.code === 'NOT_FOUND'
              ? 404
              : safe.code === 'SYMLINK_ESCAPE' || safe.code === 'SYMLINK_REJECTED'
                ? 403
                : 400;
          writeJson(res, status, { ok: false, code: safe.code, error: safe.error }, corsOrigin);
          return;
        }
        const inspected = await inspectWpilogFile(safe.realPath, maxFileSizeBytes);
        if (!inspected.ok) {
          writeJson(
            res,
            422,
            { ok: false, code: inspected.code, error: inspected.error },
            corsOrigin,
          );
          return;
        }
        const headers = {
          'content-type': 'application/octet-stream',
          'content-length': inspected.size,
          'content-disposition': `attachment; filename="${fc.name}"`,
          'x-wpilog-sha256': inspected.sha256,
          'x-wpilog-version': inspected.header.versionLabel,
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        };
        if (corsOrigin) {
          headers['access-control-allow-origin'] = corsOrigin;
          headers['access-control-expose-headers'] = 'x-wpilog-sha256, x-wpilog-version, content-disposition';
          headers['vary'] = 'Origin';
        }
        res.writeHead(200, headers);
        const rs = createReadStream(safe.realPath);
        rs.on('error', () => {
          if (!res.headersSent) {
            writeJson(res, 500, { ok: false, code: 'READ_ERROR', error: '读取文件失败' }, corsOrigin);
          } else {
            res.destroy();
          }
        });
        res.on('close', () => {
          if (!res.writableEnded) rs.destroy();
        });
        rs.pipe(res);
        return;
      }

      writeJson(res, 404, { ok: false, code: 'NOT_FOUND', error: 'Not Found' }, corsOrigin);
    } catch (err) {
      const status = err?.statusCode ?? 500;
      writeJson(
        res,
        status,
        {
          ok: false,
          code: err?.code ?? 'INTERNAL_ERROR',
          error: err instanceof Error ? err.message : String(err),
        },
        corsOrigin,
      );
    }
  });

  server.on('connection', (sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
  });

  try {
    await new Promise((resolve, reject) => {
      const onErr = (err) => {
        server.off('listening', onListen);
        reject(err);
      };
      const onListen = () => {
        server.off('error', onErr);
        resolve();
      };
      server.once('error', onErr);
      server.once('listening', onListen);
      server.listen(port, DEFAULT_HTTP_HOST);
    });
  } catch (err) {
    closed = true;
    for (const sock of sockets) {
      try {
        sock.destroy();
      } catch {
        /* ignore */
      }
    }
    throw err;
  }

  server.on('error', () => {
    /* 保持非崩溃监听，错误已由请求/启动路径处理 */
  });

  const boundPort = server.address().port;

  async function close() {
    if (closed) return;
    closed = true;
    for (const sock of sockets) {
      try {
        sock.destroy();
      } catch {
        /* ignore */
      }
    }
    sockets.clear();
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
    await new Promise((resolve) => server.close(() => resolve()));
  }

  return {
    host: DEFAULT_HTTP_HOST,
    port: boundPort,
    outDir: outReal,
    mockDir,
    close,
  };
}

// ============================================================
// 内置自检（`--self-test`）：全链路隔离临时目录 + 真实回环 HTTP + 端口释放核验
// ============================================================

function buildMinimalValidWpilogBytes(extraHeader = 'RoboATC self-test') {
  const extra = Buffer.from(extraHeader, 'utf8');
  const header = Buffer.alloc(12 + extra.length);
  WPILOG_MAGIC_BYTES.copy(header, 0);
  header.writeUInt16LE(WPILOG_VERSION_1_0, 6);
  header.writeUInt32LE(extra.length, 8);
  extra.copy(header, 12);

  // 追加一条 Start 控制记录（entry 1: /showClock/s double）+ 一条 double 数据记录
  const encStr = (s) => {
    const b = Buffer.from(s, 'utf8');
    const out = Buffer.alloc(4 + b.length);
    out.writeUInt32LE(b.length, 0);
    b.copy(out, 4);
    return out;
  };
  const makeRec = (entry, tsUs, payload) => {
    const recHead = Buffer.from([0x00 | (0x00 << 2) | (0x03 << 4)]); // 1B entry, 1B size, 4B ts
    const bEntry = Buffer.from([entry & 0xff]);
    const bSize = Buffer.from([payload.length & 0xff]);
    const bTs = Buffer.alloc(4);
    bTs.writeUInt32LE(tsUs >>> 0, 0);
    return Buffer.concat([recHead, bEntry, bSize, bTs, payload]);
  };
  const startPayload = Buffer.concat([
    Buffer.from([0x00]),
    Buffer.from([1, 0, 0, 0]),
    encStr('showClock/s'),
    encStr('double'),
    encStr(''),
  ]);
  const valPayload = Buffer.alloc(8);
  valPayload.writeDoubleLE(1.25, 0);
  return Buffer.concat([header, makeRec(0, 0, startPayload), makeRec(1, 1_000_000, valPayload)]);
}

async function assertTcpPortFree(port, host = DEFAULT_HTTP_HOST) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.once('listening', () => {
      probe.close(() => resolve(true));
    });
    probe.listen(port, host);
  });
}

export async function runSelfTest({ port = DEFAULT_SELF_TEST_PORT } = {}) {
  const workRoot = await mkdtemp(path.join(os.tmpdir(), 'roboatc-rio-pull-selftest-'));
  const mockDir = path.join(workRoot, 'mock');
  const outDir = path.join(workRoot, 'out');
  const outsideFile = path.join(workRoot, 'outside-secret.wpilog');
  let srv = null;

  try {
    await mkdir(mockDir, { recursive: true });
    await mkdir(outDir, { recursive: true });

    const validBytes = buildMinimalValidWpilogBytes('RoboATC self-test');
    const corruptBytes = Buffer.from('NOT_A_WPILOG_FILE_0123456789', 'utf8');
    await writeFile(path.join(mockDir, 'FRC_20270101_000001.wpilog'), validBytes);
    await writeFile(path.join(mockDir, 'corrupt_sample.wpilog'), corruptBytes);
    await writeFile(outsideFile, validBytes);
    await symlink(outsideFile, path.join(mockDir, 'escape_link.wpilog'));

    srv = await startRioLogPullServer({
      host: DEFAULT_HTTP_HOST,
      port,
      outDir,
      mockDir,
    });
    const base = `http://${srv.host}:${srv.port}`;

    // 1. /health
    const healthRes = await fetch(`${base}/health`);
    const health = await healthRes.json();
    if (!healthRes.ok || !health.ok || health.mode !== 'mock') {
      throw new Error(`/health 校验失败：${JSON.stringify(health)}`);
    }

    // 2. /list（应发现 2 个普通 .wpilog，过滤掉符号链接越界）
    const listRes = await fetch(`${base}/list?team=8810`);
    const listJson = await listRes.json();
    if (!listRes.ok || !listJson.ok || listJson.files.length !== 2 || listJson.rejectedCount < 1) {
      throw new Error(`/list 校验失败：${JSON.stringify(listJson)}`);
    }

    // 3. 安全拒收：非法主机名 + 路径穿越 + 符号链接越界
    const badHostRes = await fetch(`${base}/list?host=${encodeURIComponent('10.88.10.2;id')}`);
    if (badHostRes.status !== 400) {
      throw new Error(`命令注入主机名未被 400 拒收（实际 ${badHostRes.status}）`);
    }
    const badTraversalRes = await fetch(`${base}/file/..%2Foutside-secret.wpilog`);
    if (badTraversalRes.status !== 400) {
      throw new Error(`路径穿越请求未被 400 拒收（实际 ${badTraversalRes.status}）`);
    }
    const symPullRes = await fetch(`${base}/pull`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ files: ['escape_link.wpilog'] }),
    });
    const symPull = await symPullRes.json();
    if (symPull.summary?.failed !== 1 || symPull.items?.[0]?.code !== 'SYMLINK_ESCAPE') {
      throw new Error(`符号链接越界未被拦截：${JSON.stringify(symPull)}`);
    }

    // 4. 首次拉取：合法文件 pulled、损坏文件 invalid 且无残留半成品
    const pull1Res = await fetch(`${base}/pull`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ team: 8810 }),
    });
    const pull1 = await pull1Res.json();
    if (!pull1.ok || pull1.summary.pulled !== 1 || pull1.summary.invalid !== 1) {
      throw new Error(`首次拉取统计不符：${JSON.stringify(pull1)}`);
    }
    const outFiles = await readdir(outDir);
    if (
      outFiles.includes('corrupt_sample.wpilog') ||
      outFiles.some((f) => f.endsWith('.part'))
    ) {
      throw new Error(`损坏文件或半成品未被清理：${JSON.stringify(outFiles)}`);
    }

    // 5. 二次增量拉取：合法文件按大小 + SHA-256 跳过
    const pull2Res = await fetch(`${base}/pull`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ team: 8810, files: ['FRC_20270101_000001.wpilog'] }),
    });
    const pull2 = await pull2Res.json();
    if (!pull2.ok || pull2.summary.skipped !== 1 || pull2.items?.[0]?.status !== 'skipped') {
      throw new Error(`二次增量跳过失败：${JSON.stringify(pull2)}`);
    }

    // 6. /file/:name 读取并核对魔数 + 字节一致性
    const fileRes = await fetch(`${base}/file/FRC_20270101_000001.wpilog`);
    const downloaded = new Uint8Array(await fileRes.arrayBuffer());
    const headerCheck = validateWpilogHeaderBytes(downloaded);
    if (!fileRes.ok || !headerCheck.ok || downloaded.length !== validBytes.length) {
      throw new Error(`/file/:name 读取校验失败（status=${fileRes.status}, len=${downloaded.length}）`);
    }

    await srv.close();
    srv = null;

    const portFree = await assertTcpPortFree(port, DEFAULT_HTTP_HOST);
    if (!portFree) {
      throw new Error(`自检结束后端口 ${port} 未释放`);
    }

    return {
      ok: true,
      port,
      pulled: pull1.summary.pulled,
      skipped: pull2.summary.skipped,
      invalidRejected: pull1.summary.invalid,
      downloadedBytes: downloaded.length,
    };
  } finally {
    if (srv) {
      await srv.close().catch(() => {});
    }
    await rm(workRoot, { recursive: true, force: true }).catch(() => {});
  }
}

// ============================================================
// CLI 参数解析与入口
// ============================================================

function parseCliArgs(argv) {
  const out = {
    command: 'serve',
    selfTest: false,
    help: false,
    host: DEFAULT_HTTP_HOST,
    port: DEFAULT_HTTP_PORT,
    outDir: path.join(os.tmpdir(), 'roboatc-rio-logs'),
    mockDir: null,
    targetHost: undefined,
    team: undefined,
    usb: false,
    files: [],
    force: false,
    maxFileSizeBytes: DEFAULT_MAX_FILE_SIZE_BYTES,
    timeoutSec: DEFAULT_SSH_TIMEOUT_SEC,
  };

  let i = 0;
  if (argv[0] && !argv[0].startsWith('-')) {
    out.command = argv[0];
    i = 1;
  }

  for (; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--self-test') out.selfTest = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--usb') out.usb = true;
    else if (a === '--force') out.force = true;
    else if (a === '--port' && argv[i + 1]) out.port = Number(argv[++i]);
    else if (a === '--bind-host' && argv[i + 1]) out.host = argv[++i];
    else if (a === '--out-dir' && argv[i + 1]) out.outDir = argv[++i];
    else if (a === '--mock-dir' && argv[i + 1]) out.mockDir = argv[++i];
    else if (a === '--host' && argv[i + 1]) out.targetHost = argv[++i];
    else if (a === '--team' && argv[i + 1]) out.team = Number(argv[++i]);
    else if (a === '--file' && argv[i + 1]) out.files.push(argv[++i]);
    else if (a === '--max-file-bytes' && argv[i + 1]) out.maxFileSizeBytes = Number(argv[++i]);
    else if (a === '--timeout-sec' && argv[i + 1]) out.timeoutSec = Number(argv[++i]);
  }
  return out;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const cfg = parseCliArgs(process.argv.slice(2));
  if (cfg.help) {
    console.log(
      [
        'rio-log-pull —— RoboATC §10.6 机器人端 WPILOG 日志拉取工具与回环控制服务',
        '用法：',
        '  node scripts/rio-log-pull.mjs [--port 18710] [--out-dir <dir>] [--mock-dir <dir>]',
        '  node scripts/rio-log-pull.mjs list --team 8810 [--usb] [--host <ip>] [--mock-dir <dir>]',
        '  node scripts/rio-log-pull.mjs pull --team 8810 --out-dir <dir> [--usb] [--mock-dir <dir>] [--file <name>]',
        '  node scripts/rio-log-pull.mjs --self-test [--port 18716]',
      ].join('\n'),
    );
    process.exit(0);
  }

  if (cfg.selfTest) {
    const selfPort = cfg.port === DEFAULT_HTTP_PORT ? DEFAULT_SELF_TEST_PORT : cfg.port;
    try {
      const res = await runSelfTest({ port: selfPort });
      console.log(
        `✓ rio-log-pull --self-test 通过（127.0.0.1:${res.port}，新增 ${res.pulled} / 跳过 ${res.skipped} / 拒收损坏 ${res.invalidRejected} / 读取 ${res.downloadedBytes} B，端口已释放）`,
      );
      process.exit(0);
    } catch (err) {
      console.error(`✗ rio-log-pull --self-test 失败：${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  } else if (cfg.command === 'list') {
    const res = await listLogs({
      mockDir: cfg.mockDir,
      outDir: cfg.outDir,
      host: cfg.targetHost,
      team: cfg.team,
      transport: cfg.usb ? 'usb' : cfg.targetHost ? 'custom' : 'lan',
      timeoutSec: cfg.timeoutSec,
    });
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.ok ? 0 : 1);
  } else if (cfg.command === 'pull') {
    const res = await pullLogs({
      mockDir: cfg.mockDir,
      outDir: cfg.outDir,
      host: cfg.targetHost,
      team: cfg.team,
      transport: cfg.usb ? 'usb' : cfg.targetHost ? 'custom' : 'lan',
      files: cfg.files.length > 0 ? cfg.files : null,
      force: cfg.force,
      maxFileSizeBytes: cfg.maxFileSizeBytes,
      timeoutSec: cfg.timeoutSec,
    });
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.ok ? 0 : 1);
  } else {
    const srv = await startRioLogPullServer({
      host: cfg.host,
      port: cfg.port,
      outDir: cfg.outDir,
      mockDir: cfg.mockDir,
      maxFileSizeBytes: cfg.maxFileSizeBytes,
      timeoutSec: cfg.timeoutSec,
    });
    console.log(
      `[rio-log-pull] listening http://${srv.host}:${srv.port} (mode=${srv.mockDir ? 'mock' : 'ssh'})`,
    );
    let shuttingDown = false;
    const shutdown = async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      await srv.close();
      process.exit(0);
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  }
}
