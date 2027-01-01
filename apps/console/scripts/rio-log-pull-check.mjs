/**
 * rio-log-pull-check —— §10.6 机器人端 WPILOG 日志拉取工具层与复盘挂载自查测试。
 *
 * 覆盖清单：
 *  1. 主机名/队号校验、命令注入、路径穿越、扩展名越界、符号链接越界拒收；
 *  2. WPILOG 6 字节魔数与版本号校验（合法 vs 损坏/截断/错误版本/extraHeader 越界 + 半成品删除 + 单文件上限）；
 *  3. `--mock-dir` 真实本地回环 HTTP（隔离端口 `:18715`）：
 *     列举 → 首次拉取 → 二次增量跳过 → 同长改内容 SHA-256 触发重拉 →
 *     `/file/:name` 读取并经 `wpilog.ts` 同源数据与 `rioLogPull.ts` / `wpilog-parser` 解析往返；
 *  4. 诊断包附件脱敏终检（调用 `diagnostics.ts` `diagSanityCheck` 零泄露）；
 *  5. 客户端本地直选兜底（无桥接时直接校验导入）、有界历史列表（`MAX_PULL_HISTORY = 50`）；
 *  6. 真实子进程 `SIGTERM` 退场端口全释放（`:18717`）+ `EADDRINUSE` 异常保护（`:18718`）；
 *  7. 静态守卫：`rioLogPull.css` 0 硬编码色值 & RTL 逻辑属性、`rio-log-pull.mjs` 严禁 shell 拼接。
 *
 * 端口隔离：仅使用分配给路线 2 的隔离端口 `:18710..18719`，绝不碰 `5173`/`5899`/`5900`。
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_RIO_LOG_BRIDGE_URL,
  MAX_PULL_HISTORY,
  RIO_USB_HOST,
  appendPullHistory,
  buildWpilogDiagnosticAttachment,
  computeSha256Hex,
  computeSha256HexSync,
  fetchBridgeHealth,
  fetchPulledLogBytes,
  fetchRemoteLogList,
  importLocalWpilogBytes,
  parseWpilogBytes,
  requestRemoteLogPull,
  resolveRioTarget,
  teamToRioLanHost,
  validateBridgeUrl,
  validateLogFileName,
  validateRioHost,
  validateTeamNumber,
  validateWpilogHeader,
} from '../src/rioLogPull.ts';
import {
  POSE2D_SCHEMA,
  ROTATION2D_SCHEMA,
  TRANSLATION2D_SCHEMA,
  WpilogWriter,
} from '../src/wpilog.ts';
import { jsonlToWpilog } from '../src/wpilog-export.ts';

const BRIDGE_SCRIPT_PATH = fileURLToPath(new URL('../../../scripts/rio-log-pull.mjs', import.meta.url));
const bridgeMod = await import(new URL('../../../scripts/rio-log-pull.mjs', import.meta.url).href);

const HTTP_TEST_PORT = Number(process.env.RIO_LOG_PULL_TEST_PORT ?? 18715);
const SIGTERM_TEST_PORT = Number(process.env.RIO_LOG_PULL_SIGTERM_PORT ?? 18717);
const EADDRINUSE_TEST_PORT = Number(process.env.RIO_LOG_PULL_CONFLICT_PORT ?? 18718);

let pass = 0;
let fail = 0;
const ok = (name, cond, detail = '') => {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`);
  }
};

function assertTcpPortFree(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.once('listening', () => probe.close(() => resolve(true)));
    probe.listen(port, host);
  });
}

async function waitForHealth(url, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/health`);
      if (res.ok) return await res.json();
    } catch {
      /* retry until ready */
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  return null;
}

// ============================================================
// 1. 队号 / LAN / USB 地址换算与主机名、路径穿越、命令注入安全校验
// ============================================================
ok(
  '队号 → LAN(10.TE.AM.2) 与 USB(172.22.11.2) 精确换算',
  teamToRioLanHost(8810) === '10.88.10.2' &&
    teamToRioLanHost(254) === '10.2.54.2' &&
    teamToRioLanHost(5) === '10.0.5.2' &&
    teamToRioLanHost(10234) === '10.102.34.2' &&
    RIO_USB_HOST === '172.22.11.2' &&
    DEFAULT_RIO_LOG_BRIDGE_URL === 'http://127.0.0.1:18710',
);

ok(
  '非法队号拒收（0 / 负数 / 浮点 / >25599 / NaN）',
  !validateTeamNumber(0).ok &&
    !validateTeamNumber(-8810).ok &&
    !validateTeamNumber(88.1).ok &&
    !validateTeamNumber(25600).ok &&
    !validateTeamNumber(Number.NaN).ok &&
    !bridgeMod.validateTeamNumber('8810;id').ok,
);

const validHosts = ['10.88.10.2', '172.22.11.2', 'roborio-8810-frc.local', 'localhost'];
const badHosts = [
  '',
  '10.88.10.2; rm -rf /',
  '10.88.10.2 && id',
  '$(whoami).local',
  '`id`.local',
  '-oProxyCommand=id',
  '999.88.10.2',
  '010.88.10.2',
  'lvuser@10.88.10.2',
  '10.88.10.2/logs',
  '10.88.10.2\nid',
  '10.88.10.2 | cat',
];
ok(
  '合法 IPv4 与受限主机名全部放行，命令注入 / SSH 参数注入 / 非法 IPv4 100% 拒收',
  validHosts.every((h) => validateRioHost(h).ok && bridgeMod.validateRioHost(h).ok) &&
    badHosts.every((h) => !validateRioHost(h).ok && !bridgeMod.validateRioHost(h).ok),
);

const badFileNames = [
  '',
  '../etc/passwd',
  '../secret.wpilog',
  '..\\secret.wpilog',
  '/U/logs/a.wpilog',
  'sub/a.wpilog',
  'notes.txt',
  'robot.wpilog.bak',
  '-flag.wpilog',
  '.hidden.wpilog',
  'a;id.wpilog',
  'a$(id).wpilog',
  'a\x00.wpilog',
  'a..b.wpilog',
  'space name.wpilog',
];
ok(
  '路径穿越 / 绝对路径 / 非 .wpilog 扩展名 / 控制字符 / shell 元字符文件名 100% 拒收',
  validateLogFileName('FRC_20270101_000100.wpilog').ok &&
    bridgeMod.validateLogFileName('roboatc-8810_run1.wpilog').ok &&
    badFileNames.every((f) => !validateLogFileName(f).ok && !bridgeMod.validateLogFileName(f).ok),
);

ok(
  '远端目录严格白名单（仅 /U/logs、/home/lvuser/logs、/media/sda1/logs）',
  bridgeMod.validateRemoteDir('/U/logs').ok &&
    bridgeMod.validateRemoteDir('/home/lvuser/logs').ok &&
    bridgeMod.validateRemoteDir('/media/sda1/logs').ok &&
    !bridgeMod.validateRemoteDir('/etc').ok &&
    !bridgeMod.validateRemoteDir('/U/logs/../etc').ok,
);

ok(
  '本地回环桥接 URL 校验拒绝非回环主机与非 HTTP 协议（防 SSRF）',
  validateBridgeUrl('http://127.0.0.1:18715').ok &&
    validateBridgeUrl('http://localhost:18715/').ok &&
    !validateBridgeUrl('http://198.51.100.10:18715').ok &&
    !validateBridgeUrl('https://example.com').ok &&
    !validateBridgeUrl('file:///etc/passwd').ok,
);

// ============================================================
// 2. WPILOG 魔数与版本号校验（合法 vs 损坏）+ wpilog.ts 同源生成
// ============================================================
const sampleJsonl = [
  JSON.stringify({
    type: 'meta',
    v: 1,
    recordedAt: '2027-01-01T00:00:00Z',
    teams: [8810],
    showId: 'bench-8810-demo',
  }),
  JSON.stringify({ type: 'show', tRecMs: 100, event: 'start' }),
  JSON.stringify({
    type: 'pose',
    tRecMs: 150,
    tShowUs: 50_000,
    robot: 8810,
    xM: 1.25,
    yM: -0.75,
    headingRad: 0.5,
  }),
  JSON.stringify({
    type: 'pose',
    tRecMs: 350,
    tShowUs: 250_000,
    robot: 8810,
    xM: 1.85,
    yM: -0.45,
    headingRad: 0.75,
  }),
  JSON.stringify({
    type: 'ds',
    tRecMs: 250,
    team: 8810,
    state: 'enabled',
    linked: true,
    batteryVolts: 12.35,
  }),
  JSON.stringify({ type: 'show', tRecMs: 450, event: 'stop' }),
].join('\n');

const exportedBlob = jsonlToWpilog(sampleJsonl);
if (!exportedBlob) throw new Error('jsonlToWpilog 返回 null');
const validShowWpilogBytes = new Uint8Array(await exportedBlob.arrayBuffer());

// 同时使用 WpilogWriter 原生构造一份含 Pose2d + mech + battery 的日志
const rawWriter = new WpilogWriter('RoboATC direct writer');
rawWriter.addSchema('Pose2d', POSE2D_SCHEMA);
rawWriter.addSchema('Translation2d', TRANSLATION2D_SCHEMA);
rawWriter.addSchema('Rotation2d', ROTATION2D_SCHEMA);
const wPoseId = rawWriter.addEntry('8810/Pose2d', 'struct:Pose2d');
const wClockId = rawWriter.addEntry('showClock/s', 'double');
const wMechId = rawWriter.addEntry('8810/mech/armDeg', 'double');
const wBattId = rawWriter.addEntry('8810/batteryVolts', 'double');
rawWriter.appendDouble(wClockId, 1_000_000, 1.0);
rawWriter.appendPose2d(wPoseId, 1_000_000, 2.0, 1.0, 1.57);
rawWriter.appendDouble(wMechId, 1_100_000, 45.0);
rawWriter.appendDouble(wBattId, 1_200_000, 12.1);
const directWriterBytes = new Uint8Array(await rawWriter.finish().arrayBuffer());

const badMagicBytes = new Uint8Array([0x4e, 0x4f, 0x54, 0x4c, 0x4f, 0x47, 0x00, 0x01, 0, 0, 0, 0]);
const badVersionBytes = new Uint8Array([0x57, 0x50, 0x49, 0x4c, 0x4f, 0x47, 0x00, 0x02, 0, 0, 0, 0]);
const truncatedBytes = new Uint8Array([0x57, 0x50, 0x49, 0x4c, 0x4f, 0x47, 0x00]);
const badExtraLenBytes = new Uint8Array([0x57, 0x50, 0x49, 0x4c, 0x4f, 0x47, 0x00, 0x01, 0xff, 0x00, 0x00, 0x00]);

ok(
  'WPILOG 头校验：合法文件通过，错魔数/错版本/截断/extraHeader 越界均双端拒收',
  validateWpilogHeader(validShowWpilogBytes).ok &&
    bridgeMod.validateWpilogHeaderBytes(validShowWpilogBytes).ok &&
    validateWpilogHeader(directWriterBytes).ok &&
    !validateWpilogHeader(badMagicBytes).ok &&
    !bridgeMod.validateWpilogHeaderBytes(badMagicBytes).ok &&
    !validateWpilogHeader(badVersionBytes).ok &&
    !bridgeMod.validateWpilogHeaderBytes(badVersionBytes).ok &&
    !validateWpilogHeader(truncatedBytes).ok &&
    !bridgeMod.validateWpilogHeaderBytes(truncatedBytes).ok &&
    !validateWpilogHeader(badExtraLenBytes).ok &&
    !bridgeMod.validateWpilogHeaderBytes(badExtraLenBytes).ok,
);

// ============================================================
// 3. --mock-dir 真实本地回环 HTTP（:18715）全链路测试
// ============================================================
const workRoot = await mkdtemp(path.join(os.tmpdir(), 'roboatc-rio-pull-check-'));
const mockDir = path.join(workRoot, 'mock');
const outDir = path.join(workRoot, 'out');
const outsideDir = path.join(workRoot, 'outside');
let srv = null;

try {
  await mkdir(path.join(mockDir, 'U', 'logs'), { recursive: true });
  await mkdir(path.join(mockDir, 'home', 'lvuser', 'logs'), { recursive: true });
  await mkdir(outDir, { recursive: true });
  await mkdir(outsideDir, { recursive: true });

  const showLogName = 'FRC_20270101_000100.wpilog';
  const directLogName = 'FRC_20270101_000200.wpilog';
  const corruptLogName = 'FRC_20270101_corrupt.wpilog';
  const oversizeLogName = 'FRC_20270101_oversize.wpilog';
  const symlinkEscapeName = 'FRC_20270101_escape.wpilog';

  await writeFile(path.join(mockDir, 'U', 'logs', showLogName), validShowWpilogBytes);
  await writeFile(path.join(mockDir, 'home', 'lvuser', 'logs', directLogName), directWriterBytes);
  await writeFile(path.join(mockDir, 'U', 'logs', corruptLogName), badMagicBytes);

  // 构造超出单文件大小上限（设为 64 KiB）的合法头超大测试文件
  const MAX_TEST_FILE_BYTES = 64 * 1024;
  const oversizeBuf = Buffer.alloc(MAX_TEST_FILE_BYTES + 2048, 0);
  Buffer.from(validShowWpilogBytes).copy(oversizeBuf, 0);
  await writeFile(path.join(mockDir, 'U', 'logs', oversizeLogName), oversizeBuf);

  // 构造指向 mockDir 之外的符号链接文件与符号链接目录（检验纯粹靠路径隔离拦截）
  const outsideTarget = path.join(outsideDir, 'secret_outside.wpilog');
  await writeFile(outsideTarget, validShowWpilogBytes);
  await symlink(outsideTarget, path.join(mockDir, 'U', 'logs', symlinkEscapeName));
  await mkdir(path.join(mockDir, 'media', 'sda1'), { recursive: true });
  await symlink(outsideDir, path.join(mockDir, 'media', 'sda1', 'logs'));

  // 非白名单绑定地址（0.0.0.0）必须被拒绝
  let rejectedNonLoopback = false;
  try {
    await bridgeMod.startRioLogPullServer({
      host: '0.0.0.0',
      port: HTTP_TEST_PORT,
      outDir,
      mockDir,
    });
  } catch {
    rejectedNonLoopback = true;
  }
  ok('HTTP 服务严格仅绑定 127.0.0.1（拒绝 0.0.0.0）', rejectedNonLoopback);

  srv = await bridgeMod.startRioLogPullServer({
    host: '127.0.0.1',
    port: HTTP_TEST_PORT,
    outDir,
    mockDir,
    maxFileSizeBytes: MAX_TEST_FILE_BYTES,
  });
  const baseUrl = `http://127.0.0.1:${srv.port}`;

  // 3a. /health
  const health = await fetchBridgeHealth(baseUrl);
  ok(
    `/health 在隔离端口 :${HTTP_TEST_PORT} 返回健康与 mock 模式`,
    health.ok && health.health.mode === 'mock' && health.health.port === HTTP_TEST_PORT,
  );

  // 3b. HTTP 入口安全防线（命令注入、路径穿越、符号链接越界、CORS 白名单）
  const injectRes = await fetch(`${baseUrl}/list?host=${encodeURIComponent('10.88.10.2;whoami')}`);
  const travPullRes = await fetch(`${baseUrl}/pull`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ team: 8810, files: ['../secret_outside.wpilog'] }),
  });
  const travFileRes1 = await fetch(`${baseUrl}/file/..%2Fsecret_outside.wpilog`);
  const travFileRes2 = await fetch(`${baseUrl}/file/not-a-wpilog.txt`);
  const missingFileRes = await fetch(`${baseUrl}/file/FRC_missing_file.wpilog`);
  const corsGoodRes = await fetch(`${baseUrl}/health`, { headers: { origin: 'http://127.0.0.1:5173' } });
  const corsBadRes = await fetch(`${baseUrl}/health`, { headers: { origin: 'https://evil.example.com' } });
  const symPullRes = await fetch(`${baseUrl}/pull`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ team: 8810, files: [symlinkEscapeName] }),
  });
  const symPullJson = await symPullRes.json();

  ok(
    'HTTP 层拒收命令注入主机名、路径穿越、非 .wpilog、符号链接越界，且 CORS 严格仅放行本机源',
    injectRes.status === 400 &&
      travPullRes.status === 400 &&
      travFileRes1.status === 400 &&
      travFileRes2.status === 400 &&
      missingFileRes.status === 404 &&
      corsGoodRes.headers.get('access-control-allow-origin') === 'http://127.0.0.1:5173' &&
      corsBadRes.headers.get('access-control-allow-origin') === null &&
      symPullJson.summary?.failed === 1 &&
      symPullJson.items?.[0]?.code === 'SYMLINK_ESCAPE',
    `statuses=${injectRes.status}/${travPullRes.status}/${travFileRes1.status}/${travFileRes2.status}/${missingFileRes.status}, sym=${JSON.stringify(symPullJson.items?.[0])}`,
  );

  // 3b2. SSH 远端列表解析器白名单安全校验
  const sshParsed = bridgeMod.parseRemoteListOutput(
    [
      '1024\t1735689600\t/U/logs/FRC_20270101_000100.wpilog',
      '2048\t1735689610\t/media/sda1/logs/FRC_20270101_000200.wpilog',
      '512\t1735689620\t/etc/shadow.wpilog',
      '512\t1735689625\t/U/logs/../evil.wpilog',
      '512\t1735689630\t/U/logs/notes.txt',
    ].join('\n'),
  );
  ok(
    'SSH 远端列表解析仅放行白名单目录内合法 .wpilog，拒收越界目录与非法后缀',
    sshParsed.entries.length === 2 &&
      sshParsed.rejectedCount === 3 &&
      sshParsed.entries[0].remoteDir === '/media/sda1/logs' &&
      sshParsed.entries[1].remoteDir === '/U/logs',
  );

  // 3c. /list 枚举（含 /U/logs 与 /home/lvuser/logs，跳过符号链接越界并上报 rejectedCount）
  const target8810 = resolveRioTarget({ mode: 'lan', team: 8810, customHost: '' });
  if (!target8810.ok) throw new Error(target8810.error);
  const listed = await fetchRemoteLogList(baseUrl, target8810.target);
  ok(
    '/list 发现 /U/logs 与 /home/lvuser/logs 下的合法文件并拦截符号链接越界',
    listed.ok &&
      listed.response.files?.length === 4 &&
      (listed.response.rejectedCount ?? 0) >= 1 &&
      listed.response.files.some((f) => f.name === showLogName && f.remoteDir === '/U/logs') &&
      listed.response.files.some((f) => f.name === directLogName && f.remoteDir === '/home/lvuser/logs') &&
      !listed.response.files.some((f) => f.name === symlinkEscapeName),
  );

  // 3d. 首次 /pull：2 个合法 pulled、1 个损坏 invalid、1 个超限 failed，且损坏/超限/半成品零残留
  const pull1 = await requestRemoteLogPull(baseUrl, target8810.target);
  const outFilesAfterPull1 = await readdir(outDir);
  ok(
    '首次拉取：合法文件 pulled、损坏魔数 invalid 拒收并删半成品、超上限 FILE_TOO_LARGE 拒收',
    pull1.ok &&
      pull1.response.summary?.pulled === 2 &&
      pull1.response.summary?.invalid === 1 &&
      pull1.response.summary?.failed === 1 &&
      outFilesAfterPull1.includes(showLogName) &&
      outFilesAfterPull1.includes(directLogName) &&
      !outFilesAfterPull1.includes(corruptLogName) &&
      !outFilesAfterPull1.includes(oversizeLogName) &&
      !outFilesAfterPull1.some((f) => f.endsWith('.part')),
    `summary=${JSON.stringify(pull1.ok ? pull1.response.summary : pull1.error)}`,
  );

  // 3e. 二次 /pull：大小 + SHA-256 一致，100% 增量跳过
  const pull2 = await requestRemoteLogPull(baseUrl, target8810.target, [showLogName, directLogName]);
  ok(
    '二次拉取基于文件大小 + SHA-256 自动增量跳过（skipped=2, pulled=0）',
    pull2.ok &&
      pull2.response.summary?.skipped === 2 &&
      pull2.response.summary?.pulled === 0 &&
      pull2.response.items?.every((i) => i.status === 'skipped' && i.reason === 'unchanged_size_sha256'),
  );

  // 3f. 修改同字节长度内容（末尾 double 改变 1 字节，总长不变）→ SHA-256 失配触发重新拉取
  const mutatedBytes = new Uint8Array(directWriterBytes);
  mutatedBytes[mutatedBytes.length - 2] = (mutatedBytes[mutatedBytes.length - 2] ?? 0) ^ 0x01;
  await writeFile(path.join(mockDir, 'home', 'lvuser', 'logs', directLogName), mutatedBytes);
  const pull3 = await requestRemoteLogPull(baseUrl, target8810.target, [directLogName]);
  const expectedMutatedSha = createHash('sha256').update(mutatedBytes).digest('hex');
  ok(
    '同大小不同内容时 SHA-256 检测命中变化并重新拉取更新',
    pull3.ok &&
      pull3.response.summary?.pulled === 1 &&
      pull3.response.items?.[0]?.sha256 === expectedMutatedSha,
  );

  // 3g. /file/:name 在 outDir 中若存在越界符号链接或被篡改的损坏文件，分别返回 403 / 422
  const outSymlinkName = 'FRC_out_escape.wpilog';
  await symlink(outsideTarget, path.join(outDir, outSymlinkName));
  const outSymRes = await fetch(`${baseUrl}/file/${outSymlinkName}`);
  const outCorruptName = 'FRC_out_tampered.wpilog';
  await writeFile(path.join(outDir, outCorruptName), badMagicBytes);
  const outCorruptRes = await fetch(`${baseUrl}/file/${outCorruptName}`);
  ok(
    '/file/:name 拦截输出目录越界符号链接（HTTP 403）与损坏文件（HTTP 422）',
    outSymRes.status === 403 && outCorruptRes.status === 422,
  );

  // 3g2. 模拟 roboRIO 断电末尾半条截断记录：前序合法记录完整保留且标记 truncated=true
  const powerCutBytes = new Uint8Array(validShowWpilogBytes.length + 5);
  powerCutBytes.set(validShowWpilogBytes, 0);
  powerCutBytes.set([0x30, 0x01, 0x7f, 0x10, 0x00], validShowWpilogBytes.length);
  const powerCutParsed = parseWpilogBytes(powerCutBytes, { defaultTeam: 8810, fileName: showLogName });
  ok(
    'roboRIO 断电尾部截断记录容错：保留已落盘完整位姿并标记 truncated=true',
    powerCutParsed.ok &&
      powerCutParsed.summary.truncated === true &&
      powerCutParsed.summary.poseSampleCount === 2,
  );

  // 3h. /file/:name 读取原始字节 → 校验 SHA-256 → 经 rioLogPull.ts 解析 & wpilog-parser 交叉读回
  const downloaded = await fetchPulledLogBytes(baseUrl, showLogName);
  if (!downloaded.ok) throw new Error(downloaded.error);
  const computedSha = await computeSha256Hex(downloaded.bytes);
  const parsed = parseWpilogBytes(downloaded.bytes, { defaultTeam: 8810, fileName: showLogName });

  // 用 wpilog-parser 独立校验从 /file/:name 读出的二进制文件（与 wpilog-roundtrip.ts 同源路径）
  const { readRecords, catalogEntries } = await import('wpilog-parser');
  const parserRecords = [...readRecords(downloaded.bytes.buffer.slice(downloaded.bytes.byteOffset, downloaded.bytes.byteOffset + downloaded.bytes.byteLength))];
  const parserCatalog = [...catalogEntries(parserRecords)];

  ok(
    '/file/:name 读取字节 SHA-256 一致，经 rioLogPull.ts 与 wpilog-parser 双向解析无损往返',
    downloaded.sha256 === computedSha &&
      parsed.ok &&
      parsed.summary.poseSampleCount === 2 &&
      parsed.summary.eventCount === 2 &&
      parsed.summary.teams.includes(8810) &&
      parsed.summary.batteryMinVolts !== null &&
      Math.abs(parsed.summary.batteryMinVolts - 12.35) < 1e-6 &&
      parsed.replayJsonl.includes('"type":"pose"') &&
      parsed.replayJsonl.includes('"xM":1.25') &&
      parserCatalog.some((e) => e.name.endsWith('8810/Pose2d')) &&
      parserCatalog.some((e) => e.name.endsWith('8810/batteryVolts')),
    parsed.ok ? `poses=${parsed.summary.poseSampleCount}, events=${parsed.summary.eventCount}` : parsed.error,
  );

  // 3i. 诊断包附件构建与 diagnostics.ts 同口径白名单脱敏终检 + useReplay JSONL 契约核验 + 纯 JS SHA-256 兜底校验
  const diagAtt = await buildWpilogDiagnosticAttachment({
    fileName: `/var/private-leak-test/${showLogName}`,
    bytes: downloaded.bytes,
    sha256: downloaded.sha256,
    team: 8810,
    source: 'bridge',
  });
  const diagTexts = diagAtt.ok
    ? [diagAtt.attachment.summaryMarkdown, diagAtt.attachment.replayJsonl ?? '']
    : [];
  const hasSecretOrPathLeak = diagTexts.some(
    (txt) =>
      /sk-[A-Za-z0-9]{16,}/.test(txt) ||
      /(?:roboatc|ghpaths)\.ai\.key/.test(txt) ||
      /private-leak-test|[A-Za-z]:\\/.test(txt),
  );
  // 校验纯 JS SHA-256 兜底与 NIST 标准向量及 Node crypto 完全一致
  const shaEmpty = computeSha256HexSync(new Uint8Array(0));
  const shaAbc = computeSha256HexSync(new TextEncoder().encode('abc'));
  const shaWpilogSync = computeSha256HexSync(downloaded.bytes);
  const shaWpilogNode = createHash('sha256').update(downloaded.bytes).digest('hex');
  ok(
    '纯 JS SHA-256 兜底与 NIST 向量（空串/abc）及 Node crypto 100% 逐字节一致',
    shaEmpty === 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' &&
      shaAbc === 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad' &&
      shaWpilogSync === shaWpilogNode,
  );
  // 校验 replayJsonl 每一行均为有效 ShowLogRecord，且可被 useReplay.ts parseLog 消费
  const replayLines = parsed.ok
    ? parsed.replayJsonl
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
    : [];
  const replayPoseLines = replayLines.filter((r) => r.type === 'pose');
  const replayLinesValid =
    replayLines.some((r) => r.type === 'meta' && r.v === 1) &&
    replayPoseLines.length === 2 &&
    replayPoseLines.every(
      (r) =>
        Number.isFinite(r.tRecMs) &&
        Number.isFinite(r.tShowUs) &&
        Number.isFinite(r.xM) &&
        Number.isFinite(r.yM) &&
        Number.isFinite(r.headingRad) &&
        Number.isInteger(r.robot),
    );
  ok(
    '诊断包附件去除本地绝对路径并通过脱敏检查，且 JSONL 100% 满足 useReplay.ts 契约',
    diagAtt.ok &&
      diagAtt.attachment.fileName === showLogName &&
      !hasSecretOrPathLeak &&
      replayLinesValid,
  );

  // 3i2. 回归验证 Issue #56：带已有 summary（未显式传 replayJsonl）调用 buildWpilogDiagnosticAttachment 仍须补齐 replayJsonl
  const diagAttWithSummary = parsed.ok
    ? await buildWpilogDiagnosticAttachment({
        fileName: showLogName,
        bytes: downloaded.bytes,
        sha256: downloaded.sha256,
        team: 8810,
        source: 'bridge',
        summary: parsed.summary,
      })
    : { ok: false, error: 'parse failed' };
  const diagAttExplicitNull = parsed.ok
    ? await buildWpilogDiagnosticAttachment({
        fileName: showLogName,
        bytes: downloaded.bytes,
        sha256: downloaded.sha256,
        team: 8810,
        source: 'local-file',
        summary: parsed.summary,
        replayJsonl: null,
      })
    : { ok: false, error: 'parse failed' };
  ok(
    'Fixes #56：传入已有 summary 但未传 replayJsonl 时自动补齐回放 JSONL，显式传 null 时保持尊重',
    diagAttWithSummary.ok &&
      typeof diagAttWithSummary.attachment.replayJsonl === 'string' &&
      diagAttWithSummary.attachment.replayJsonl.includes('"type":"pose"') &&
      diagAttWithSummary.attachment.replayJsonl.includes('"xM":1.25') &&
      diagAttExplicitNull.ok &&
      diagAttExplicitNull.attachment.replayJsonl === null,
  );

  // 3j. 本地直选兜底（桥接离线场景）+ 有界历史列表上限
  const localOk = await importLocalWpilogBytes({
    fileName: `/tmp/usb-stick/${directLogName}`,
    bytes: directWriterBytes,
    team: 8810,
  });
  const localBad = await importLocalWpilogBytes({
    fileName: 'broken.wpilog',
    bytes: badMagicBytes,
    team: 8810,
  });
  let hist = [];
  for (let i = 0; i < MAX_PULL_HISTORY + 15; i++) {
    hist = appendPullHistory(hist, [
      {
        id: `h-${i}`,
        atIso: '2027-01-01T00:00:00Z',
        fileName: `log_${i}.wpilog`,
        team: 8810,
        host: '10.88.10.2',
        source: 'bridge',
        status: 'pulled',
        size: 100,
        sha256: '0'.repeat(64),
        error: null,
      },
    ]);
  }
  ok(
    '本地直选兜底校验魔数与解析成功、损坏文件拒收，且历史列表严格有界（≤50）',
    localOk.ok &&
      localOk.item.name === directLogName &&
      localOk.replayPayload.summary.poseSampleCount === 1 &&
      localOk.replayPayload.summary.mechSampleCount === 1 &&
      !localBad.ok &&
      hist.length === MAX_PULL_HISTORY &&
      hist[0].id === `h-${MAX_PULL_HISTORY + 14}`,
  );

  await srv.close();
  srv = null;

  // ============================================================
  // 4. 真实子进程 SIGTERM 退场与端口 100% 释放 + EADDRINUSE 保护
  // ============================================================
  const childOutDir = path.join(workRoot, 'child-out');
  await mkdir(childOutDir, { recursive: true });
  const child = spawn(
    process.execPath,
    [BRIDGE_SCRIPT_PATH, '--port', String(SIGTERM_TEST_PORT), '--out-dir', childOutDir, '--mock-dir', mockDir],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let childExited = false;
  const childExitPromise = new Promise((resolve) => {
    child.once('exit', (code, signal) => {
      childExited = true;
      resolve({ code, signal });
    });
  });

  try {
    const childHealth = await waitForHealth(`http://127.0.0.1:${SIGTERM_TEST_PORT}`, 5000);
    if (!childHealth || !childHealth.ok) {
      throw new Error(`SIGTERM 测试子进程未在 :${SIGTERM_TEST_PORT} 就绪`);
    }
    child.kill('SIGTERM');
    const exitInfo = await Promise.race([
      childExitPromise,
      new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), 4000)),
    ]);
    const sigtermPortFree = await assertTcpPortFree(SIGTERM_TEST_PORT);
    ok(
      `子进程收到 SIGTERM 优雅退出并 100% 释放端口 :${SIGTERM_TEST_PORT}`,
      !exitInfo.timeout && exitInfo.code === 0 && sigtermPortFree,
      JSON.stringify({ exitInfo, sigtermPortFree }),
    );
  } finally {
    if (!childExited) {
      child.kill('SIGKILL');
      await childExitPromise;
    }
  }

  // EADDRINUSE 冲突安全拒收且不泄漏
  let holder = null;
  let secondFailed = false;
  try {
    holder = await bridgeMod.startRioLogPullServer({
      host: '127.0.0.1',
      port: EADDRINUSE_TEST_PORT,
      outDir,
      mockDir,
    });
    try {
      await bridgeMod.startRioLogPullServer({
        host: '127.0.0.1',
        port: EADDRINUSE_TEST_PORT,
        outDir,
        mockDir,
      });
    } catch {
      secondFailed = true;
    }
  } finally {
    if (holder) await holder.close();
  }
  const allPortsFree =
    (await assertTcpPortFree(HTTP_TEST_PORT)) &&
    (await assertTcpPortFree(SIGTERM_TEST_PORT)) &&
    (await assertTcpPortFree(EADDRINUSE_TEST_PORT));
  ok(
    `EADDRINUSE 冲突优雅失败且全部隔离端口（${HTTP_TEST_PORT}/${SIGTERM_TEST_PORT}/${EADDRINUSE_TEST_PORT}）100% 释放`,
    secondFailed && allPortsFree,
    `secondFailed=${secondFailed}, allPortsFree=${allPortsFree}`,
  );
} finally {
  if (srv) await srv.close().catch(() => {});
  await rm(workRoot, { recursive: true, force: true }).catch(() => {});
}

// ============================================================
// 5. 静态守卫：CSS 0 硬编码色值 / RTL 逻辑属性 + 脚本零 shell 拼接
// ============================================================
const cssText = readFileSync(new URL('../src/rioLogPull.css', import.meta.url), 'utf8');
const hasHardcodedColor = /#[0-9a-fA-F]{3,8}\b|rgba?\s*\(|hsla?\s*\(/.test(cssText);
const hasPhysicalDir =
  /(?:margin|padding|border)-(?:left|right)\s*:|text-align\s*:\s*(?:left|right)\b|(?:^|[\s{;])(?:left|right)\s*:/m.test(
    cssText,
  );
ok(
  'rioLogPull.css 严格复用中性灰 CSS token（0 硬编码色值）且全量使用 RTL 逻辑属性',
  !hasHardcodedColor && !hasPhysicalDir,
  `hardcodedColor=${hasHardcodedColor}, physicalDir=${hasPhysicalDir}`,
);

const scriptText = readFileSync(BRIDGE_SCRIPT_PATH, 'utf8');
const usesExecFile = scriptText.includes('execFile(') && scriptText.includes('shell: false');
const hasUnsafeExec =
  /(?<!\.)\bexec(?:Sync)?\s*\(|import\s*\{[^}]*\bexec(?:Sync)?\b[^}]*\}\s*from\s*['"]node:child_process['"]|shell\s*:\s*true/.test(
    scriptText,
  );
const cleansUpStreamOnClose =
  scriptText.includes("res.on('close'") && scriptText.includes('rs.destroy()');
ok(
  'scripts/rio-log-pull.mjs 仅使用 execFile(argv, { shell: false }) 且流式断连销毁 FD',
  usesExecFile && !hasUnsafeExec && cleansUpStreamOnClose,
);

const panelText = readFileSync(new URL('../src/RobotLogPullPanel.tsx', import.meta.url), 'utf8');
const hookText = readFileSync(new URL('../src/useRioLogPull.ts', import.meta.url), 'utf8');
ok(
  'RobotLogPullPanel.tsx 与 useRioLogPull.ts 暴露 Wave 2 懒挂载与回放/诊断回调契约',
  panelText.includes('export default RobotLogPullPanel') &&
    panelText.includes('onOpenInReplay') &&
    panelText.includes('onAttachToDiagnostics') &&
    panelText.includes('strings?:') &&
    panelText.includes('i18n?:') &&
    panelText.includes('type="file"') &&
    hookText.includes('AbortController') &&
    hookText.includes('MAX_PULL_HISTORY'),
);

console.log(`\nrio-log-pull-check 结果: ${pass} 通过, ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
