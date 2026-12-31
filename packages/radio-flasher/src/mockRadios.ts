/**
 * mockRadios — 五类 Radio 进程内真实 HTTP 协议模拟器（ADR-0005 硬件无关开发闭环）。
 *
 * 用于无真机单元测试、开发调试与 Playwright GUI 冒烟：
 *  - vh109:       模拟 Vivid-Hosting VH-109 V1.5（/status、/configuration、/firmware + SHA-256 校验）
 *  - wcp-v2:      模拟 WCP Robot Radio V2 全球版 WCP-2212（2.4/5/6 GHz）
 *  - wcp-v2-cn:   模拟 WCP Robot Radio V2 中国区版 WCP-2806（5 GHz + 2.4 GHz，默认禁用 6 GHz）
 *  - cudy-tr1200: 模拟 Cudy TR1200 LuCI（登录 sysauth + token、quicksetup、LAN IP、ARP 表含 00:80:2F:17:AC:C7、
 *                 IP/MAC Binding，并支持模拟“首次绑定未生效 → 自动重开 DHCP 恢复”场景！）
 *  - om5p:        模拟 OpenMesh OM5P-AN / OM5P-AC / OM5P-AC-v2 OpenWrt HTTP 配置与 sysupgrade 接口
 */
import { createHash } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Om5pSubModel, RadioModelId, VividPrimaryBand } from './types.ts';

export interface MockRadioState {
  activeModel: RadioModelId;
  // Vivid (VH-109 / WCP V2 Global / WCP V2 CN)
  vividTeam: number;
  vividMode: string;
  vividBand: VividPrimaryBand;
  vividFirmware: string;
  vividWpa6: string;
  vividWpa24: string;
  vividChannel: number;
  // Cudy TR1200
  cudyAdminPassword: string;
  cudySsid5g: string;
  cudyWifiPassword: string;
  cudyLanIp: string;
  cudyAutoUpdate: boolean;
  cudyBoundMac: string | null;
  cudyBoundIp: string | null;
  cudyRioCurrentIp: string;
  cudyRioMac: string;
  cudyRequireDhcpBounce: boolean;
  cudyDhcpEnabled: boolean;
  cudyDhcpBounceCount: number;
  cudyToken: string;
  cudyFirmwareVersion: string;
  // OM5P
  om5pSubModel: Om5pSubModel;
  om5pTeam: number;
  om5pMode: string;
  om5pSsid: string;
  om5pBandwidthLimit: boolean;
  om5pFirmwareVersion: string;
  om5pLastUciCount: number;
}

export interface MockRadioServerHandle {
  url: string;
  port: number;
  state: MockRadioState;
  setActiveModel(model: RadioModelId): void;
  close(): Promise<void>;
}

function readBodyBuffer(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** 从 multipart/form-data 中提取简单字段与文件内容（仅用于本地 mock 服务器校验上传载荷） */
function parseSimpleMultipart(
  contentType: string,
  buf: Buffer,
): { fields: Record<string, string>; fileBytes: Buffer | null; fileName: string | null } {
  const m = /boundary=([^\s;]+)/i.exec(contentType);
  if (!m) return { fields: {}, fileBytes: null, fileName: null };
  const boundary = `--${m[1]!.replace(/^"|"$/g, '')}`;
  const raw = buf.toString('latin1');
  const parts = raw.split(boundary).slice(1, -1);
  const fields: Record<string, string> = {};
  let fileBytes: Buffer | null = null;
  let fileName: string | null = null;

  for (const part of parts) {
    const sep = part.indexOf('\r\n\r\n');
    if (sep < 0) continue;
    const headerStr = part.slice(0, sep);
    const bodyStr = part.slice(sep + 4).replace(/\r\n$/, '');
    const nameMatch = /name="([^"]+)"/i.exec(headerStr);
    const fileMatch = /filename="([^"]+)"/i.exec(headerStr);
    if (!nameMatch) continue;
    if (fileMatch) {
      fileName = fileMatch[1]!;
      fileBytes = Buffer.from(bodyStr, 'latin1');
    } else {
      fields[nameMatch[1]!] = Buffer.from(bodyStr, 'latin1').toString('utf8');
    }
  }
  return { fields, fileBytes, fileName };
}

export async function startMockRadioServer(
  initialModel: RadioModelId = 'vh109',
  port = 0,
): Promise<MockRadioServerHandle> {
  const state: MockRadioState = {
    activeModel: initialModel,
    vividTeam: 8810,
    vividMode: 'TEAM_ROBOT_RADIO',
    vividBand: initialModel === 'wcp-v2-cn' ? '5GHz' : '6GHz',
    vividFirmware: '2.0.1',
    vividWpa6: '',
    vividWpa24: '',
    vividChannel: initialModel === 'wcp-v2-cn' ? 149 : 5,
    cudyAdminPassword: 'admin',
    cudySsid5g: 'Cudy-5G-Default',
    cudyWifiPassword: '',
    cudyLanIp: '192.168.10.1',
    cudyAutoUpdate: true,
    cudyBoundMac: null,
    cudyBoundIp: null,
    cudyRioCurrentIp: '10.10.23.47',
    cudyRioMac: '00:80:2F:17:AC:C7',
    cudyRequireDhcpBounce: false,
    cudyDhcpEnabled: true,
    cudyDhcpBounceCount: 0,
    cudyToken: 'mock_cudy_csrf_token_2026',
    cudyFirmwareVersion: '2.3.1-tr1200',
    om5pSubModel: 'OM5P-AN',
    om5pTeam: 8810,
    om5pMode: 'ap24',
    om5pSsid: '8810',
    om5pBandwidthLimit: true,
    om5pFirmwareVersion: 'FRC-OpenWrt-2024',
    om5pLastUciCount: 0,
  };

  const server = http.createServer(async (req, res) => {
    const method = req.method ?? 'GET';
    const urlPath = (req.url ?? '/').split('?')[0] ?? '/';
    const sendJson = (status: number, obj: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };

    try {
      // ---- 1) VH-109 & WCP V2 Global (WCP-2212) & WCP V2 China (WCP-2806) ----
      if (state.activeModel === 'vh109' || state.activeModel === 'wcp-v2' || state.activeModel === 'wcp-v2-cn') {
        if (method === 'GET' && urlPath === '/status') {
          const isCn = state.activeModel === 'wcp-v2-cn';
          const isV2 = state.activeModel === 'wcp-v2' || isCn;
          sendJson(200, {
            hardware: isCn
              ? 'WCP-2806 Radio V2 (CN)'
              : isV2
                ? 'WCP-2212 Radio V2'
                : 'VH-109 v1.5',
            region: isCn ? 'CN' : 'GLOBAL',
            sixGhzEnabled: !isCn,
            band: state.vividBand,
            version: state.vividFirmware,
            status: state.vividMode,
            teamNumber: state.vividTeam,
            channel: state.vividChannel,
            networkStatus: 'ACTIVE',
            dataAgeMs: 12,
          });
          return;
        }
        if (method === 'POST' && urlPath === '/configuration') {
          const buf = await readBodyBuffer(req);
          const body = JSON.parse(buf.toString('utf8')) as Record<string, unknown>;
          if (typeof body.teamNumber === 'number') state.vividTeam = body.teamNumber;
          if (typeof body.mode === 'string') state.vividMode = body.mode;
          if (body.band === '5GHz' || body.band === '6GHz') state.vividBand = body.band;
          if (typeof body.wpaKey6 === 'string') state.vividWpa6 = body.wpaKey6;
          if (typeof body.wpaKey24 === 'string') state.vividWpa24 = body.wpaKey24;
          if (typeof body.channel === 'number') state.vividChannel = body.channel;
          sendJson(200, {
            ok: true,
            applied: state.vividMode,
            band: state.vividBand,
            teamNumber: state.vividTeam,
          });
          return;
        }
        if (method === 'POST' && urlPath === '/firmware') {
          const buf = await readBodyBuffer(req);
          const ct = String(req.headers['content-type'] ?? '');
          const { fields, fileBytes, fileName } = parseSimpleMultipart(ct, buf);
          if (!fileBytes || fileBytes.length === 0) {
            sendJson(400, { error: 'missing firmware file' });
            return;
          }
          const actualSha = createHash('sha256').update(fileBytes).digest('hex');
          const expected = fields.checksum || fields.sha256;
          if (expected && expected.toLowerCase() !== actualSha) {
            sendJson(400, { error: 'SHA-256 mismatch' });
            return;
          }
          state.vividFirmware = `2.2.0-flashed(${fileName ?? 'img'})`;
          sendJson(200, { ok: true, sha256: actualSha, version: state.vividFirmware });
          return;
        }
        res.writeHead(404);
        res.end('not found');
        return;
      }

      // ---- 2) Cudy TR1200 (LuCI) ----
      if (state.activeModel === 'cudy-tr1200') {
        const cookie = String(req.headers.cookie ?? '');
        const authed = cookie.includes('sysauth=mock_cudy_session');

        if ((urlPath === '/' || urlPath === '/cgi-bin/luci' || urlPath === '/cgi-bin/luci/') && method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(
            `<!doctype html><html><title>Cudy AC1200 TR1200</title><body><h1>Cudy TR1200 Firmware ${state.cudyFirmwareVersion}</h1><form method="post"><input name="luci_username" value="admin"/><input name="luci_password"/><input type="hidden" name="token" value="${state.cudyToken}"/></form></body></html>`,
          );
          return;
        }
        if ((urlPath === '/cgi-bin/luci' || urlPath === '/cgi-bin/luci/') && method === 'POST') {
          const buf = await readBodyBuffer(req);
          const params = new URLSearchParams(buf.toString('utf8'));
          const pw = params.get('luci_password') ?? '';
          if (pw === state.cudyAdminPassword || (state.cudyAdminPassword === 'admin' && pw === '')) {
            res.writeHead(302, {
              'Set-Cookie': 'sysauth=mock_cudy_session; Path=/cgi-bin/luci',
              Location: '/cgi-bin/luci/admin/status/overview',
            });
            res.end();
            return;
          }
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end('Invalid password <input name="luci_password"/>');
          return;
        }
        if (!authed) {
          res.writeHead(403, { 'Content-Type': 'text/plain' });
          res.end('Forbidden');
          return;
        }
        if (method === 'GET' && urlPath === '/cgi-bin/luci/admin/status/overview') {
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end(`<script>var token = "${state.cudyToken}";</script><div>Cudy TR1200 LAN ${state.cudyLanIp}</div>`);
          return;
        }
        if (method === 'POST' && urlPath === '/cgi-bin/luci/admin/quicksetup') {
          const buf = await readBodyBuffer(req);
          const params = new URLSearchParams(buf.toString('utf8'));
          if (params.get('admin_password')) state.cudyAdminPassword = params.get('admin_password')!;
          if (params.get('ssid_5g')) state.cudySsid5g = params.get('ssid_5g')!;
          if (params.get('key_5g')) state.cudyWifiPassword = params.get('key_5g')!;
          state.cudyAutoUpdate = params.get('auto_update') !== '0';
          sendJson(200, { ok: true, ssid_5g: state.cudySsid5g });
          return;
        }
        if (method === 'POST' && urlPath === '/cgi-bin/luci/admin/network/lan') {
          const buf = await readBodyBuffer(req);
          const params = new URLSearchParams(buf.toString('utf8'));
          if (params.get('ipaddr')) state.cudyLanIp = params.get('ipaddr')!;
          sendJson(200, { ok: true, ipaddr: state.cudyLanIp });
          return;
        }
        if (method === 'GET' && urlPath === '/cgi-bin/luci/admin/network/arp') {
          // 模拟 Cudy 截图：绑定后若处于 requireDhcpBounce 状态，须等 DHCP 关→开才把 IP 切到绑定地址
          const effectiveRioIp =
            state.cudyBoundIp && (!state.cudyRequireDhcpBounce || state.cudyDhcpBounceCount > 0)
              ? state.cudyBoundIp
              : state.cudyRioCurrentIp;
          sendJson(200, {
            leases: [
              { ip: effectiveRioIp, mac: state.cudyRioMac, hostname: 'roboRIO-1023-FRC' },
              { ip: '10.10.23.99', mac: 'AA:BB:CC:11:22:33', hostname: 'laptop' },
            ],
          });
          return;
        }
        if (method === 'POST' && urlPath === '/cgi-bin/luci/admin/network/arp') {
          const buf = await readBodyBuffer(req);
          const params = new URLSearchParams(buf.toString('utf8'));
          state.cudyBoundIp = params.get('ipaddr');
          state.cudyBoundMac = params.get('macaddr');
          sendJson(200, { ok: true, ipaddr: state.cudyBoundIp, macaddr: state.cudyBoundMac });
          return;
        }
        if (method === 'POST' && urlPath === '/cgi-bin/luci/admin/network/dhcp') {
          const buf = await readBodyBuffer(req);
          const params = new URLSearchParams(buf.toString('utf8'));
          const next = params.get('dhcp_enable') !== '0';
          if (!state.cudyDhcpEnabled && next) {
            state.cudyDhcpBounceCount += 1;
          }
          state.cudyDhcpEnabled = next;
          sendJson(200, { ok: true, dhcp_enable: state.cudyDhcpEnabled });
          return;
        }
        if (method === 'POST' && urlPath === '/cgi-bin/luci/admin/system/flashops') {
          const buf = await readBodyBuffer(req);
          const ct = String(req.headers['content-type'] ?? '');
          const { fileBytes, fileName } = parseSimpleMultipart(ct, buf);
          if (!fileBytes || fileBytes.length === 0) {
            sendJson(400, { error: 'empty image' });
            return;
          }
          state.cudyFirmwareVersion = `2.4.0-flashed(${fileName ?? 'bin'})`;
          sendJson(200, { ok: true, version: state.cudyFirmwareVersion });
          return;
        }
        res.writeHead(404);
        res.end('not found');
        return;
      }

      // ---- 3) OpenMesh OM5P ----
      if (state.activeModel === 'om5p') {
        if (method === 'GET' && urlPath === '/om5p/status') {
          sendJson(200, {
            model: 'OpenMesh OM5P',
            subModel: state.om5pSubModel,
            teamNumber: state.om5pTeam,
            mode: state.om5pMode,
            ssid: state.om5pSsid,
            bandwidthLimit4Mbps: state.om5pBandwidthLimit,
            firmwareVersion: state.om5pFirmwareVersion,
          });
          return;
        }
        if (method === 'POST' && urlPath === '/om5p/configure') {
          const buf = await readBodyBuffer(req);
          const body = JSON.parse(buf.toString('utf8')) as Record<string, unknown>;
          if (
            body.subModel === 'OM5P-AN' ||
            body.subModel === 'OM5P-AC' ||
            body.subModel === 'OM5P-AC-v2'
          ) {
            state.om5pSubModel = body.subModel;
          }
          if (typeof body.teamNumber === 'number') state.om5pTeam = body.teamNumber;
          if (typeof body.mode === 'string') state.om5pMode = body.mode;
          if (typeof body.ssid === 'string') state.om5pSsid = body.ssid;
          if (typeof body.bandwidthLimit4Mbps === 'boolean') {
            state.om5pBandwidthLimit = body.bandwidthLimit4Mbps;
          }
          if (Array.isArray(body.uciCommands)) {
            state.om5pLastUciCount = body.uciCommands.length;
          }
          sendJson(200, { ok: true, teamNumber: state.om5pTeam, ssid: state.om5pSsid });
          return;
        }
        if (method === 'POST' && urlPath === '/om5p/sysupgrade') {
          const buf = await readBodyBuffer(req);
          const ct = String(req.headers['content-type'] ?? '');
          const { fileBytes, fileName } = parseSimpleMultipart(ct, buf);
          if (!fileBytes || fileBytes.length === 0) {
            sendJson(400, { error: 'empty firmware' });
            return;
          }
          state.om5pFirmwareVersion = `FRC-OpenWrt-flashed(${fileName ?? 'bin'})`;
          sendJson(200, { ok: true, version: state.om5pFirmwareVersion });
          return;
        }
      }

      res.writeHead(404);
      res.end('not found');
    } catch (e) {
      sendJson(500, { error: e instanceof Error ? e.message : String(e) });
    }
  });

  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  const actualPort = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${actualPort}`,
    port: actualPort,
    state,
    setActiveModel(model: RadioModelId) {
      state.activeModel = model;
      if (model === 'wcp-v2-cn') {
        state.vividBand = '5GHz';
        state.vividChannel = 149;
      } else if (model === 'vh109' || model === 'wcp-v2') {
        state.vividBand = '6GHz';
        state.vividChannel = 5;
      }
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
