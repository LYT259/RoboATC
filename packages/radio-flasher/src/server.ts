/**
 * server — RoboATC Radio Flasher 本地控制服务（仅监听 127.0.0.1:5898，默认端口可配）。
 *
 * 与 multi-ds (127.0.0.1:5899) 同架构：独立 Node 进程 / Tauri sidecar，
 * 向控制台 UI 提供 JSON + SSE 接口，绝不暴露到局域网。
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { lstatSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { detectConnectedRadio } from './detect.ts';
import { findExternalAp51Flash } from './drivers/openMeshOm5p.ts';
import { tcpProbe } from './httpClient.ts';
import { RadioJobRunner, type JobRunnerOptions } from './jobRunner.ts';
import { startMockRadioServer, type MockRadioServerHandle } from './mockRadios.ts';
import { listNetworkInterfaces } from './netAlias.ts';
import {
  cudyDefaultCredentials,
  inspectFirmwareFile,
  NI_ROBORIO_OUIS,
  teamToSubnet,
} from './networkMath.ts';
import type {
  Om5pSubModel,
  RadioFlashJob,
  RadioFlashRequest,
  RadioModelId,
} from './types.ts';
import { RADIO_CATALOG, VIVID_5GHZ_CHANNELS, VIVID_6GHZ_CHANNELS } from './types.ts';

/** 暂存固件默认过期时间（1 小时；服务启动、上传检查、任务结束与关闭时自动清理过期文件） */
export const DEFAULT_STAGING_MAX_AGE_MS = 60 * 60 * 1000;

export interface RadioServerOptions {
  port?: number;
  mockMode?: boolean;
  initialMockModel?: RadioModelId;
  runnerOptions?: JobRunnerOptions;
  /** 可选覆盖固件暂存目录（默认 `<tmpdir>/roboatc-radio-firmware`） */
  stagingDir?: string;
  /** 暂存固件过期阈值（毫秒，默认 1 小时） */
  stagingMaxAgeMs?: number;
}

export interface CleanupStagedFirmwareOptions {
  maxAgeMs?: number;
  nowMs?: number;
  /** 正在运行中的任务所引用的暂存文件绝对路径集合，清理时跳过 */
  keepPaths?: ReadonlySet<string>;
}

/**
 * 清理暂存固件目录中已过期的常规文件（安全防路径穿越，不跟随符号链接，永不抛异常中断主流程）。
 * 返回本次清理删除的文件数量。
 */
export function cleanupStagedFirmwareDir(
  dir: string,
  opts: CleanupStagedFirmwareOptions = {},
): number {
  const maxAgeMs =
    typeof opts.maxAgeMs === 'number' && Number.isFinite(opts.maxAgeMs) && opts.maxAgeMs >= 0
      ? opts.maxAgeMs
      : DEFAULT_STAGING_MAX_AGE_MS;
  const nowMs =
    typeof opts.nowMs === 'number' && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const root = resolve(dir);
  const rootPrefix = root.endsWith(sep) ? root : `${root}${sep}`;

  let entries: string[];
  try {
    if (lstatSync(root).isSymbolicLink()) return 0;
    entries = readdirSync(root);
  } catch {
    return 0;
  }

  let removed = 0;
  for (const name of entries) {
    const full = resolve(root, name);
    if (!full.startsWith(rootPrefix)) continue;
    if (opts.keepPaths?.has(full)) continue;
    try {
      const st = lstatSync(full);
      if (!st.isFile()) continue;
      if (maxAgeMs === 0 || nowMs - st.mtimeMs >= maxAgeMs) {
        rmSync(full, { force: true });
        removed += 1;
      }
    } catch {
      // 并发删除或瞬时不可读直接跳过
    }
  }
  return removed;
}

export interface RadioServerHandle {
  url: string;
  port: number;
  runner: RadioJobRunner;
  mockRadio: MockRadioServerHandle | null;
  close(): Promise<void>;
}

const VALID_MODELS: readonly RadioModelId[] = ['om5p', 'vh109', 'wcp-v2', 'wcp-v2-cn', 'cudy-tr1200'];

function isLocalOrigin(origin: string | undefined): boolean {
  if (!origin) return true;
  return /^https?:\/\/(localhost|127\.0\.0\.1|tauri\.localhost)(:\d+)?$/i.test(origin) ||
    origin === 'tauri://localhost';
}

function readJsonBody(req: http.IncomingMessage, maxBytes = 64 * 1024 * 1024): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (c: Buffer) => {
      total += c.length;
      if (total > maxBytes) {
        req.destroy(new Error('请求体过大'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new Error('请求体必须是 JSON 对象'));
          return;
        }
        resolve(parsed as Record<string, unknown>);
      } catch {
        reject(new Error('JSON 格式无效'));
      }
    });
    req.on('error', reject);
  });
}

export async function startRadioFlasherServer(
  opts: RadioServerOptions = {},
): Promise<RadioServerHandle> {
  const port = opts.port ?? 5898;
  const mockMode = opts.mockMode ?? false;
  const mockRadio = mockMode
    ? await startMockRadioServer(opts.initialMockModel ?? 'vh109', 0)
    : null;

  const runner = new RadioJobRunner({
    ...opts.runnerOptions,
    ...(mockMode
      ? {
          pollIntervalMs: opts.runnerOptions?.pollIntervalMs ?? 50,
          rebootTimeoutMs: opts.runnerOptions?.rebootTimeoutMs ?? 5000,
        }
      : {}),
  });

  const stagingDir = resolve(opts.stagingDir ?? join(os.tmpdir(), 'roboatc-radio-firmware'));
  const stagingRootPrefix = stagingDir.endsWith(sep) ? stagingDir : `${stagingDir}${sep}`;
  const stagingMaxAgeMs =
    typeof opts.stagingMaxAgeMs === 'number' && Number.isFinite(opts.stagingMaxAgeMs) && opts.stagingMaxAgeMs >= 0
      ? opts.stagingMaxAgeMs
      : DEFAULT_STAGING_MAX_AGE_MS;
  mkdirSync(stagingDir, { recursive: true });
  cleanupStagedFirmwareDir(stagingDir, { maxAgeMs: stagingMaxAgeMs });

  /** 记录由本服务启动的刷写任务关联的暂存固件路径（仅限 stagingDir 内文件，绝不误删用户自有文件） */
  const stagedByJob = new Map<string, string>();
  const resolveIfStaged = (filePath: string | undefined): string | null => {
    if (!filePath) return null;
    const abs = resolve(filePath);
    return abs.startsWith(stagingRootPrefix) ? abs : null;
  };
  const sweepExpiredStaged = (): void => {
    cleanupStagedFirmwareDir(stagingDir, {
      maxAgeMs: stagingMaxAgeMs,
      keepPaths: new Set(stagedByJob.values()),
    });
  };
  const onJobUpdate = (snap: RadioFlashJob): void => {
    if (snap.state === 'running') return;
    const stagedPath = stagedByJob.get(snap.id);
    stagedByJob.delete(snap.id);
    const keepPaths = new Set(stagedByJob.values());
    if (
      stagedPath &&
      !keepPaths.has(stagedPath) &&
      (snap.state === 'succeeded' || snap.state === 'cancelled')
    ) {
      try {
        const st = lstatSync(stagedPath);
        if (st.isFile()) rmSync(stagedPath, { force: true });
      } catch {
        // 已被清理则忽略
      }
    }
    cleanupStagedFirmwareDir(stagingDir, { maxAgeMs: stagingMaxAgeMs, keepPaths });
  };
  runner.on('update', onJobUpdate);

  const server = http.createServer(async (req, res) => {
    const origin = req.headers.origin;
    if (origin && !isLocalOrigin(origin)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: '仅允许本机控制台访问' }));
      return;
    }

    const corsHeaders: Record<string, string> = {
      'Access-Control-Allow-Origin': origin ?? '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Cache-Control': 'no-store',
    };

    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeaders);
      res.end();
      return;
    }

    const sendJson = (status: number, data: unknown) => {
      res.writeHead(status, { ...corsHeaders, 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(data));
    };

    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;
    const method = req.method ?? 'GET';

    try {
      // ---- Health ----
      if (method === 'GET' && pathname === '/api/health') {
        sendJson(200, {
          ok: true,
          service: 'roboatc-radio-flasher',
          version: '0.0.1',
          mockMode,
          activeMockModel: mockRadio?.state.activeModel ?? null,
          mockTargetUrl: mockRadio?.url ?? null,
          activeJobId: runner.getActiveJobId(),
          platform: process.platform,
        });
        return;
      }

      // ---- Catalog ----
      if (method === 'GET' && pathname === '/api/catalog') {
        sendJson(200, {
          models: RADIO_CATALOG,
          vividChannels: VIVID_6GHZ_CHANNELS,
          vivid5GhzChannels: VIVID_5GHZ_CHANNELS,
          niRoboRioOuis: NI_ROBORIO_OUIS,
        });
        return;
      }

      // ---- Interfaces ----
      if (method === 'GET' && pathname === '/api/interfaces') {
        const ap51Path = await findExternalAp51Flash();
        sendJson(200, {
          interfaces: listNetworkInterfaces(),
          ap51FlashPath: ap51Path,
        });
        return;
      }

      // ---- Compute team preview ----
      if (method === 'GET' && pathname === '/api/preview') {
        const team = Number(parsedUrl.searchParams.get('team') ?? '0');
        const group = parsedUrl.searchParams.get('group') ?? 'GL2C';
        const subnet = teamToSubnet(team);
        const cudy = cudyDefaultCredentials(team, group);
        sendJson(200, { subnet, cudy });
        return;
      }

      // ---- Auto Detect ----
      if (method === 'POST' && pathname === '/api/detect') {
        const body = await readJsonBody(req);
        const teamNumber = typeof body.teamNumber === 'number' ? body.teamNumber : undefined;
        const interfaceName = typeof body.interfaceName === 'string' ? body.interfaceName : undefined;
        let targetHost = typeof body.targetHost === 'string' ? body.targetHost : undefined;
        if (!targetHost && mockRadio) {
          targetHost = mockRadio.url;
        }
        const detected = await detectConnectedRadio({
          teamNumber,
          targetHost,
          interfaceName,
          timeoutMs: mockRadio ? 1500 : 2200,
        });
        sendJson(200, { detected });
        return;
      }

      // ---- Firmware Inspect (支持本地路径或浏览器端 base64 暂存上传) ----
      if (method === 'POST' && pathname === '/api/firmware/inspect') {
        const body = await readJsonBody(req);
        const targetModel = body.targetModel as RadioModelId;
        if (!VALID_MODELS.includes(targetModel)) {
          sendJson(400, { error: `不支持的 Radio 型号：${String(targetModel)}` });
          return;
        }
        let filePath = typeof body.filePath === 'string' ? body.filePath.trim() : '';
        if (!filePath && typeof body.fileBase64 === 'string' && typeof body.fileName === 'string') {
          sweepExpiredStaged();
          const safeName = basename(body.fileName).replace(/[^a-zA-Z0-9._-]/g, '_');
          filePath = join(stagingDir, `${Date.now()}-${safeName}`);
          writeFileSync(filePath, Buffer.from(body.fileBase64, 'base64'));
        }
        if (!filePath) {
          sendJson(400, { error: '请提供 filePath 或 fileName + fileBase64' });
          return;
        }
        const inspection = await inspectFirmwareFile({
          filePath,
          targetModel,
          targetOm5pSubModel:
            body.targetOm5pSubModel === 'OM5P-AN' ||
            body.targetOm5pSubModel === 'OM5P-AC' ||
            body.targetOm5pSubModel === 'OM5P-AC-v2'
              ? (body.targetOm5pSubModel as Om5pSubModel)
              : undefined,
          expectedSha256: typeof body.expectedSha256 === 'string' ? body.expectedSha256 : undefined,
        });
        sendJson(200, { inspection });
        return;
      }

      // ---- Start Job ----
      if (method === 'POST' && pathname === '/api/jobs') {
        const body = await readJsonBody(req);
        const model = body.model as RadioModelId;
        if (!VALID_MODELS.includes(model)) {
          sendJson(400, { error: `不支持的 Radio 型号：${String(model)}` });
          return;
        }
        const operation = body.operation === 'firmware' ? 'firmware' : 'configure';
        const teamNumber = Number(body.teamNumber);
        teamToSubnet(teamNumber); // 立即参数校验

        const reqPayload: RadioFlashRequest = {
          ...(body as unknown as RadioFlashRequest),
          model,
          operation,
          teamNumber,
        };
        if (mockRadio && !reqPayload.targetHost) {
          reqPayload.targetHost = mockRadio.url;
          if (reqPayload.model === 'cudy-tr1200' && !reqPayload.postLanTargetHost) {
            reqPayload.postLanTargetHost = mockRadio.url;
          }
        }

        const job = runner.startJob(reqPayload);
        const stagedPath = resolveIfStaged(reqPayload.firmwarePath);
        if (stagedPath) {
          stagedByJob.set(job.id, stagedPath);
        }
        sendJson(202, { job });
        return;
      }

      // ---- List Jobs ----
      if (method === 'GET' && pathname === '/api/jobs') {
        sendJson(200, { jobs: runner.listJobs(), activeJobId: runner.getActiveJobId() });
        return;
      }

      // ---- Job Detail / SSE / Cancel ----
      const jobMatch = /^\/api\/jobs\/([a-zA-Z0-9_-]+)(\/events|\/cancel)?$/.exec(pathname);
      if (jobMatch) {
        const jobId = jobMatch[1]!;
        const sub = jobMatch[2] ?? '';
        const job = runner.getJob(jobId);
        if (!job) {
          sendJson(404, { error: `任务不存在：${jobId}` });
          return;
        }
        if (method === 'GET' && sub === '') {
          sendJson(200, { job });
          return;
        }
        if (method === 'POST' && sub === '/cancel') {
          const cancelled = runner.cancelJob(jobId);
          sendJson(200, { cancelled, job: runner.getJob(jobId) });
          return;
        }
        if (method === 'GET' && sub === '/events') {
          res.writeHead(200, {
            ...corsHeaders,
            'Content-Type': 'text/event-stream; charset=utf-8',
            Connection: 'keep-alive',
          });
          let closed = false;
          const listener = (snap: RadioFlashJob) => sendEvent(snap);
          const sendEvent = (snap: RadioFlashJob) => {
            if (closed || res.writableEnded || res.destroyed) return;
            res.write(`data: ${JSON.stringify(snap)}\n\n`);
            if (snap.state !== 'running') {
              closed = true;
              runner.off(`job:${jobId}`, listener);
              res.end();
            }
          };
          runner.on(`job:${jobId}`, listener);
          sendEvent(job);
          req.on('close', () => {
            closed = true;
            runner.off(`job:${jobId}`, listener);
          });
          return;
        }
      }

      // ---- Connectivity Quick Verify ----
      if (method === 'POST' && pathname === '/api/verify') {
        const body = await readJsonBody(req);
        const teamNumber = Number(body.teamNumber);
        const subnet = teamToSubnet(teamNumber);
        if (mockRadio) {
          const detected = await detectConnectedRadio({ targetHost: mockRadio.url, timeoutMs: 1500 });
          sendJson(200, {
            subnet,
            radioReachable: Boolean(detected),
            rioNtReachable: true,
            detected,
          });
          return;
        }
        const [radioDetected, rioNt] = await Promise.all([
          detectConnectedRadio({ teamNumber, timeoutMs: 2000 }),
          tcpProbe(subnet.rioIp, 5810, 1500),
        ]);
        sendJson(200, {
          subnet,
          radioReachable: Boolean(radioDetected),
          rioNtReachable: rioNt,
          detected: radioDetected,
        });
        return;
      }

      // ---- Mock Radio Switcher（仅 --mock 模式开放）----
      if (method === 'POST' && pathname === '/api/mock/select') {
        if (!mockRadio) {
          sendJson(404, { error: '当前未启用模拟 Radio 模式' });
          return;
        }
        const body = await readJsonBody(req);
        const model = body.model as RadioModelId;
        if (!VALID_MODELS.includes(model)) {
          sendJson(400, { error: `未知模拟型号：${String(model)}` });
          return;
        }
        mockRadio.setActiveModel(model);
        if (
          body.om5pSubModel === 'OM5P-AN' ||
          body.om5pSubModel === 'OM5P-AC' ||
          body.om5pSubModel === 'OM5P-AC-v2'
        ) {
          mockRadio.state.om5pSubModel = body.om5pSubModel;
        }
        if (typeof body.cudyRequireDhcpBounce === 'boolean') {
          mockRadio.state.cudyRequireDhcpBounce = body.cudyRequireDhcpBounce;
          mockRadio.state.cudyDhcpBounceCount = 0;
        }
        sendJson(200, {
          ok: true,
          activeMockModel: mockRadio.state.activeModel,
          om5pSubModel: mockRadio.state.om5pSubModel,
          mockTargetUrl: mockRadio.url,
        });
        return;
      }

      sendJson(404, { error: `未知路由：${method} ${pathname}` });
    } catch (e) {
      sendJson(400, { error: e instanceof Error ? e.message : String(e) });
    }
  });

  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  const actualPort = (server.address() as AddressInfo).port;

  return {
    url: `http://127.0.0.1:${actualPort}`,
    port: actualPort,
    runner,
    mockRadio,
    close: async () => {
      runner.off('update', onJobUpdate);
      stagedByJob.clear();
      cleanupStagedFirmwareDir(stagingDir, { maxAgeMs: stagingMaxAgeMs });
      if (mockRadio) await mockRadio.close();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
