/**
 * cudyTr1200 — Cudy AC1200（型号 TR1200）便携式双频路由器一键配网与固件驱动。
 *
 * 100% 对齐用户提供的《Cudy路由配置》文档与全部评论细节：
 *  - 硬件接线：12V→5V2A 降压模块（黄+黑-→2Pin-TypeC；红+黑-→12V分线盒），网线接 roboRIO ↔ 路由器 LAN 口（非 WAN）。
 *  - 配网流程：
 *      1. 连接 192.168.10.1（或已改 IP 的 10.TE.AM.1）LuCI 后台，登录/首启设置管理员密码（默认队号重复两遍，如 10231023）；
 *      2. 写入：Wireless Router 模式、关闭自动更新、WAN mode DHCP、5G SSID（组别-队号如 GL2C-1023）与 Wi-Fi 密码；
 *      3. System Status / LAN 下设置 LAN IP = 10.TE.AM.1（5 位队号按前三位+后两位，如 12288 → 10.122.88.1）、子网掩码 255.255.255.0；
 *      4. 重连 10.TE.AM.1，查询 DHCP 租约 / ARP 表，按 NI roboRIO MAC 前缀 00:80:2F 自动识别 roboRIO；
 *      5. 高级设置 IP/MAC Binding 静态绑定 roboRIO → 10.TE.AM.2；
 *      6. 探测 10.TE.AM.2 连通性，若未生效自动执行「关闭 DHCP 服务器 → 再重新开启」（PDF 评论 #2）并复检！
 *
 * 兼容兜底机制：
 *  - 不同批次 Cudy TR1200 固件的 LuCI 表单字段/路径可能略有差异；每步均内置多路径探测，
 *    若某步遇到未知固件响应，绝不卡死或写坏配置，自动输出脱敏诊断与完整一键复制参数包供人工 30 秒补完并复检。
 */
import { CookieJar, httpRequest, tcpProbe, uploadMultipartFile } from '../httpClient.ts';
import { readHostArpTable } from '../netAlias.ts';
import {
  cudyDefaultCredentials,
  inspectFirmwareFile,
  isRoboRioDevice,
  normalizeBaseUrl,
  normalizeMac,
  teamToSubnet,
  validateWpaKey,
} from '../networkMath.ts';
import type {
  AssistedFallbackInfo,
  CudyFlashRequest,
  DetectedRadioInfo,
} from '../types.ts';
import type { DriverContext } from './vividHosting.ts';

export interface CudyClientLease {
  ip: string;
  mac: string;
  hostname?: string;
}

/** 从 Cudy LuCI HTML 中提取 anti-CSRF token（兼容隐藏表单域、JS 变量与 JSON 响应） */
export function extractLuciToken(html: string): string | undefined {
  const patterns = [
    /name=["']token["'][^>]*value=["']([0-9a-fA-F_-]{8,128})["']/i,
    /value=["']([0-9a-fA-F_-]{8,128})["'][^>]*name=["']token["']/i,
    /["']token["']\s*:\s*["']([0-9a-fA-F_-]{8,128})["']/i,
    /token\s*=\s*['"]([0-9a-fA-F_-]{8,128})['"]/i,
  ];
  for (const re of patterns) {
    const m = re.exec(html);
    if (m && m[1]) return m[1];
  }
  return undefined;
}

/** 从 Cudy ARP/DHCP 响应（JSON 或 HTML 表格/下拉框）解析客户端列表 */
export function parseCudyLeases(body: string): CudyClientLease[] {
  const out: CudyClientLease[] = [];
  const seen = new Set<string>();
  const push = (ip: string, macRaw: string, hostname?: string) => {
    const mac = normalizeMac(macRaw);
    if (!mac) return;
    const key = `${mac}|${ip}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ ip, mac, hostname: hostname?.trim() || undefined });
  };

  // 1) JSON 结构（常见于 Cudy LuCI API 或自定义 status/arp 接口）
  try {
    const parsed = JSON.parse(body) as unknown;
    const scan = (node: unknown): void => {
      if (Array.isArray(node)) {
        for (const item of node) scan(item);
        return;
      }
      if (!node || typeof node !== 'object') return;
      const obj = node as Record<string, unknown>;
      const mac =
        (typeof obj.mac === 'string' && obj.mac) ||
        (typeof obj.macaddr === 'string' && obj.macaddr) ||
        (typeof obj.mac_address === 'string' && obj.mac_address) ||
        (typeof obj.hwaddr === 'string' && obj.hwaddr);
      const ip =
        (typeof obj.ip === 'string' && obj.ip) ||
        (typeof obj.ipaddr === 'string' && obj.ipaddr) ||
        (typeof obj.ip_address === 'string' && obj.ip_address);
      const host =
        (typeof obj.hostname === 'string' && obj.hostname) ||
        (typeof obj.host === 'string' && obj.host) ||
        (typeof obj.name === 'string' && obj.name) ||
        undefined;
      if (mac && ip) {
        push(ip, mac, host);
      }
      for (const v of Object.values(obj)) {
        if (v && typeof v === 'object') scan(v);
      }
    };
    scan(parsed);
    if (out.length > 0) return out;
  } catch {
    /* 非 JSON，走 HTML 解析 */
  }

  // 2) HTML 下拉选项/表格（如截图中的 `00:80:2F:17:AC:C7 (10.10.23.47)`）
  const pairRe =
    /([0-9A-Fa-f]{2}(?:[:-][0-9A-Fa-f]{2}){5})[\s()<>td/"',=-]{1,40}(\d{1,3}(?:\.\d{1,3}){3})/g;
  let m: RegExpExecArray | null;
  while ((m = pairRe.exec(body)) !== null) {
    push(m[2]!, m[1]!);
  }
  const revPairRe =
    /(\d{1,3}(?:\.\d{1,3}){3})[\s()<>td/"',=-]{1,40}([0-9A-Fa-f]{2}(?:[:-][0-9A-Fa-f]{2}){5})/g;
  while ((m = revPairRe.exec(body)) !== null) {
    push(m[1]!, m[2]!);
  }
  return out;
}

/** 探测是否为 Cudy TR1200 LuCI 路由器 */
export async function probeCudyHost(
  hostOrUrl: string,
  opts: { timeoutMs?: number; localAddress?: string; signal?: AbortSignal } = {},
): Promise<DetectedRadioInfo | null> {
  const base = normalizeBaseUrl(hostOrUrl);
  const paths = ['/cgi-bin/luci', '/cgi-bin/luci/', '/'];
  for (const p of paths) {
    try {
      const res = await httpRequest(`${base}${p}`, {
        method: 'GET',
        timeoutMs: opts.timeoutMs ?? 2500,
        localAddress: opts.localAddress,
        signal: opts.signal,
        followRedirects: 2,
      });
      if (res.status < 200 || res.status >= 400) continue;
      const body = res.body;
      const looksCudy =
        /cudy/i.test(body) ||
        /tr1200/i.test(body) ||
        (/luci_password/i.test(body) && /192\.168\.10\.1|cudy/i.test(`${base} ${body}`));
      if (!looksCudy) continue;

      const fwMatch = /(?:firmware|version)[^0-9]{0,20}([0-9]+\.[0-9]+(?:\.[0-9]+)*)/i.exec(body);
      const modelMatch = /(TR1200|AC1200)/i.exec(body);
      return {
        model: 'cudy-tr1200',
        host: base,
        confidence: /cudy|tr1200/i.test(body) ? 'verified' : 'heuristic',
        hardwareLabel: `Cudy AC1200 (${modelMatch?.[1]?.toUpperCase() ?? 'TR1200'})`,
        firmwareVersion: fwMatch?.[1],
        radioIp: new URL(base).hostname,
      };
    } catch {
      /* 尝试下一路径 */
    }
  }
  return null;
}

async function loginCudyLuci(params: {
  base: string;
  passwordsToTry: string[];
  firstBootNewPassword?: string;
  localAddress?: string;
  signal: AbortSignal;
}): Promise<{ ok: boolean; cookies: CookieJar; token?: string; usedPassword?: string; diag: string }> {
  const { base, passwordsToTry, firstBootNewPassword, localAddress, signal } = params;
  // 检测首次出厂设密向导页（未设密码前可能出现 new_password / setpassword 表单）
  if (firstBootNewPassword) {
    try {
      const initCookies = new CookieJar();
      const firstGet = await httpRequest(`${base}/cgi-bin/luci`, {
        method: 'GET',
        cookies: initCookies,
        timeoutMs: 3500,
        localAddress,
        signal,
        followRedirects: 1,
      });
      if (/new_password|setpassword|first_login|create.*password/i.test(firstGet.body)) {
        const initForm = new URLSearchParams();
        initForm.set('new_password', firstBootNewPassword);
        initForm.set('confirm_password', firstBootNewPassword);
        initForm.set('luci_password', firstBootNewPassword);
        const preTok = extractLuciToken(firstGet.body);
        if (preTok) initForm.set('token', preTok);
        const initRes = await httpRequest(`${base}/cgi-bin/luci`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: initForm.toString(),
          cookies: initCookies,
          timeoutMs: 5000,
          localAddress,
          signal,
        });
        if (initCookies.has('sysauth') || (initRes.status >= 200 && initRes.status < 400 && initCookies.size() > 0)) {
          return {
            ok: true,
            cookies: initCookies,
            token: extractLuciToken(initRes.body) ?? preTok,
            usedPassword: firstBootNewPassword,
            diag: `first-boot init HTTP ${initRes.status}`,
          };
        }
      }
    } catch {
      /* 退回常规登录尝试 */
    }
  }
  for (const pw of passwordsToTry) {
    const cookies = new CookieJar();
    // 先 GET 登录页提取首屏 token/表单特征
    let loginHtml = '';
    try {
      const pre = await httpRequest(`${base}/cgi-bin/luci`, {
        method: 'GET',
        cookies,
        timeoutMs: 4000,
        localAddress,
        signal,
        followRedirects: 1,
      });
      loginHtml = pre.body;
    } catch (e) {
      return {
        ok: false,
        cookies,
        diag: `GET /cgi-bin/luci 失败: ${e instanceof Error ? e.message : String(e)}`,
      };
    }

    const form = new URLSearchParams();
    form.set('luci_username', 'admin');
    form.set('luci_password', pw);
    const preToken = extractLuciToken(loginHtml);
    if (preToken) form.set('token', preToken);

    try {
      const res = await httpRequest(`${base}/cgi-bin/luci`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
        cookies,
        timeoutMs: 5000,
        localAddress,
        signal,
        followRedirects: 0,
      });
      const redirectedToAdmin = Boolean(res.location && /\/admin/i.test(res.location));
      const hasAuthCookie = cookies.has('sysauth') || cookies.size() > 0;
      const bodyOk = res.status === 200 && !/invalid password|incorrect|wrong password|luci_password/i.test(res.body);
      if (hasAuthCookie || redirectedToAdmin || bodyOk) {
        let token = extractLuciToken(res.body) ?? preToken;
        if (!token) {
          const dash = await httpRequest(`${base}/cgi-bin/luci/admin/status/overview`, {
            method: 'GET',
            cookies,
            timeoutMs: 4000,
            localAddress,
            signal,
            followRedirects: 1,
          }).catch(() => null);
          if (dash) token = extractLuciToken(dash.body);
        }
        return {
          ok: true,
          cookies,
          token,
          usedPassword: pw,
          diag: `HTTP ${res.status} (cookie=${cookies.size()})`,
        };
      }
    } catch (e) {
      return {
        ok: false,
        cookies,
        diag: `POST /cgi-bin/luci 失败: ${e instanceof Error ? e.message : String(e)}`,
      };
    }
  }
  return {
    ok: false,
    cookies: new CookieJar(),
    diag: '所有候选管理员密码均未通过 LuCI 登录校验',
  };
}

async function postFirstAccepted(params: {
  base: string;
  paths: string[];
  form: Record<string, string>;
  token?: string;
  cookies: CookieJar;
  localAddress?: string;
  signal: AbortSignal;
}): Promise<{ ok: boolean; usedPath?: string; status?: number; body?: string; diag: string }> {
  const { base, paths, form, token, cookies, localAddress, signal } = params;
  const attempts: string[] = [];
  for (const p of paths) {
    const body = new URLSearchParams();
    if (token) body.set('token', token);
    for (const [k, v] of Object.entries(form)) {
      body.set(k, v);
    }
    try {
      const res = await httpRequest(`${base}${p}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
        cookies,
        timeoutMs: 8000,
        localAddress,
        signal,
      });
      attempts.push(`${p}→HTTP ${res.status}`);
      if (res.status >= 200 && res.status < 400) {
        return { ok: true, usedPath: p, status: res.status, body: res.body, diag: attempts.join(', ') };
      }
    } catch (e) {
      attempts.push(`${p}→ERR(${e instanceof Error ? e.message : String(e)})`);
    }
  }
  return { ok: false, diag: attempts.join(', ') };
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('操作已取消'));
      return;
    }
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new Error('操作已取消'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function buildCudyFallback(params: {
  reason: string;
  adminUrl: string;
  adminPassword: string;
  ssid5g: string;
  wifiPassword: string;
  radioIp: string;
  rioIp: string;
  rioMac?: string;
  diagnostics: string[];
}): AssistedFallbackInfo {
  return {
    reason: params.reason,
    adminUrl: params.adminUrl,
    parameters: [
      { label: '管理员密码', value: params.adminPassword, sensitive: true },
      { label: '工作模式', value: 'Wireless Router（关闭自动更新 · WAN DHCP）' },
      { label: '5G SSID', value: params.ssid5g },
      { label: 'Wi-Fi 密码', value: params.wifiPassword, sensitive: true },
      { label: 'LAN IP（System Status / LAN）', value: params.radioIp },
      { label: '子网掩码', value: '255.255.255.0' },
      { label: 'roboRIO 绑定 IP（IP/MAC Binding）', value: params.rioIp },
      ...(params.rioMac ? [{ label: '已识别 roboRIO MAC', value: params.rioMac }] : []),
    ],
    nextSteps: [
      '确认网线一头接 roboRIO、一头接路由器 LAN 口（切勿插 WAN 口），降压模块 12V→5V2A 极性正确。',
      `打开 ${params.adminUrl}，设管理员密码为「${params.adminPassword}」，选 Wireless Router / 关闭自动更新 / WAN DHCP，5G SSID 改为 ${params.ssid5g}。`,
      `在 System Status / LAN 中将 IP 改为 ${params.radioIp}（掩码 255.255.255.0）并 Save & Apply。`,
      `进入 http://${params.radioIp} → 高级设置 → IP/MAC Binding，选 NI 网卡（00:80:2F 开头）绑定为 ${params.rioIp}。`,
      '若绑定未立即生效：按教程经验，在高级设置中关闭 DHCP 服务器再重新开启，然后点击右侧「重新验证」。',
    ],
    diagnostics: params.diagnostics,
  };
}

export async function runCudyFlashJob(
  req: CudyFlashRequest,
  ctx: DriverContext,
): Promise<{
  verifiedReachable: boolean;
  verifiedRioIp?: string;
  verifiedRioMac?: string;
  appliedRadioModelLabel: string;
  fallback?: AssistedFallbackInfo;
}> {
  const subnet = teamToSubnet(req.teamNumber);
  const defaults = cudyDefaultCredentials(req.teamNumber, req.groupPrefix ?? 'GL2C');
  const adminPassword = (req.adminPassword ?? defaults.adminPassword).trim();
  const wifiPassword = (req.wifiPassword ?? defaults.wifiPassword).trim();
  const ssid5g = (req.ssid5g ?? defaults.ssid5g).trim();
  const disableAutoUpdate = req.disableAutoUpdate ?? true;
  const autoDhcpBounce = req.autoDhcpBounce ?? true;
  const diagnostics: string[] = [];

  if (req.operation === 'configure') {
    const pwErr = validateWpaKey(wifiPassword, { minLen: 8, maxLen: 63, label: 'Cudy Wi-Fi 密码' });
    if (pwErr) {
      ctx.stepError('apply', pwErr);
      throw new Error(pwErr);
    }
    if (adminPassword.length < 4) {
      ctx.stepError('apply', 'Cudy 管理员密码至少需要 4 位字符');
      throw new Error('Cudy 管理员密码至少需要 4 位字符');
    }
  }

  // ---- Step 1: 探测 Cudy 路由器（192.168.10.1 或已切到 10.TE.AM.1）----
  const initialCandidates = req.targetHost?.trim()
    ? [normalizeBaseUrl(req.targetHost)]
    : ['http://192.168.10.1', `http://${subnet.radioIp}`];

  ctx.stepStart('probe', '正在探测 Cudy TR1200 管理后台（192.168.10.1 / 10.TE.AM.1）…');
  ctx.setProgress(15);
  let detected: DetectedRadioInfo | null = null;
  for (const cand of initialCandidates) {
    const hIp = new URL(cand).hostname;
    const localAddr = ctx.localIpFor(hIp);
    ctx.log('info', `探测 Cudy 后台 ${cand}${localAddr ? `（源 IP ${localAddr}）` : ''}`);
    detected = await probeCudyHost(cand, {
      timeoutMs: 3000,
      localAddress: localAddr,
      signal: ctx.signal,
    });
    if (detected) break;
  }

  if (!detected) {
    ctx.stepError('probe', '未发现 Cudy TR1200（192.168.10.1 与 10.TE.AM.1 均无响应）');
    const fallback = buildCudyFallback({
      reason: '未能自动连上 Cudy 路由器后台。请先连接路由器背面 Wi-Fi 或用网线直连路由器 LAN 口（非 WAN 口）。',
      adminUrl: 'http://192.168.10.1/',
      adminPassword,
      ssid5g,
      wifiPassword,
      radioIp: subnet.radioIp,
      rioIp: subnet.rioIp,
      diagnostics: ['probe: 192.168.10.1 与 ' + subnet.radioIp + ' 均超时'],
    });
    return {
      verifiedReachable: false,
      appliedRadioModelLabel: 'Cudy AC1200 (TR1200)',
      fallback,
    };
  }

  ctx.setDetected(detected);
  ctx.stepDone('probe', `${detected.hardwareLabel} @ ${detected.host}`);
  ctx.log('success', `已连接 ${detected.hardwareLabel} @ ${detected.host}`);

  const initHostIp = new URL(detected.host).hostname;
  const initLocalAddr = ctx.localIpFor(initHostIp);

  // ---- 登录 LuCI ----
  const passwordsToTry = [
    ...(req.currentAdminPassword ? [req.currentAdminPassword] : []),
    adminPassword,
    'admin',
    '',
  ].filter((v, idx, arr) => arr.indexOf(v) === idx);

  const auth1 = await loginCudyLuci({
    base: detected.host,
    passwordsToTry,
    firstBootNewPassword: adminPassword,
    localAddress: initLocalAddr,
    signal: ctx.signal,
  });
  diagnostics.push(`login(${detected.host}): ${auth1.diag}`);

  if (!auth1.ok) {
    ctx.stepWarn('apply', 'LuCI 自动登录未通过，已切换为一键辅助配网模式');
    const fallback = buildCudyFallback({
      reason: `自动登录 Cudy 后台未通过（${auth1.diag}）。若路由器已改过其他管理员密码，请填写“当前管理员密码”后重试，或按下方预填参数在后台网页完成设置。`,
      adminUrl: detected.host,
      adminPassword,
      ssid5g,
      wifiPassword,
      radioIp: subnet.radioIp,
      rioIp: subnet.rioIp,
      diagnostics,
    });
    return {
      verifiedReachable: false,
      appliedRadioModelLabel: detected.hardwareLabel,
      fallback,
    };
  }

  // ---- Branch A: Cudy 固件升级（.bin）----
  if (req.operation === 'firmware') {
    if (!req.firmwarePath) {
      ctx.stepError('apply', '未选择 Cudy .bin 固件文件');
      throw new Error('固件升级模式必须提供本地 .bin 固件文件');
    }
    ctx.stepStart('validate-fw', '校验 Cudy 固件文件与 SHA-256…');
    ctx.setProgress(35);
    const inspect = await inspectFirmwareFile({
      filePath: req.firmwarePath,
      targetModel: 'cudy-tr1200',
      expectedSha256: req.expectedSha256,
    });
    if (inspect.errors.length > 0) {
      ctx.stepError('validate-fw', inspect.errors[0]);
      throw new Error(`固件校验未通过：${inspect.errors.join('；')}`);
    }
    if (!inspect.detectedModel && !req.allowUnknownFirmwareName) {
      ctx.stepError('validate-fw', '文件名未包含 TR1200 / Cudy 标识，需确认后方可刷写');
      throw new Error(
        `无法从文件名「${inspect.fileName}」确认属于 Cudy TR1200，请先勾选“已人工核对固件型号”再重试`,
      );
    }
    ctx.stepDone('validate-fw', `SHA-256 ${inspect.sha256.slice(0, 12)}…`);

    ctx.stepStart('apply', '正在向 Cudy LuCI 上传固件镜像（严禁断电！）…');
    ctx.setProgress(50);
    const fwEndpoints = [
      `${detected.host}/cgi-bin/luci/admin/system/flashops`,
      `${detected.host}/cgi-bin/luci/admin/system/firmware`,
    ];
    let uploaded = false;
    for (const url of fwEndpoints) {
      try {
        const res = await uploadMultipartFile({
          url,
          fileFieldName: 'image',
          filePath: inspect.filePath,
          fields: {
            ...(auth1.token ? { token: auth1.token } : {}),
            keep: '0',
            sha256: inspect.sha256,
          },
          timeoutMs: 120_000,
          localAddress: initLocalAddr,
          cookies: auth1.cookies,
          signal: ctx.signal,
          onProgress: (sent, total) => {
            if (total > 0) ctx.setProgress(50 + Math.round((sent / total) * 25));
          },
        });
        diagnostics.push(`fwUpload(${url}): HTTP ${res.status}`);
        if (res.status >= 200 && res.status < 400) {
          uploaded = true;
          break;
        }
      } catch (e) {
        diagnostics.push(`fwUpload(${url}): ERR(${e instanceof Error ? e.message : String(e)})`);
      }
    }
    if (!uploaded) {
      ctx.stepError('apply', 'Cudy 固件上传端点未接受该请求');
      throw new Error(`Cudy 固件上传失败（${diagnostics.slice(-2).join('；')}）`);
    }
    ctx.stepDone('apply', '固件已提交，等待路由器刷写重启');

    ctx.stepStart('verify', '等待 Cudy 路由器重启恢复…');
    ctx.setProgress(85);
    const pollMs = ctx.pollIntervalMs ?? 2000;
    const deadline = Date.now() + (ctx.rebootTimeoutMs ?? 120_000);
    let back: DetectedRadioInfo | null = null;
    await sleep(Math.min(pollMs, 400), ctx.signal);
    while (Date.now() < deadline) {
      back = await probeCudyHost(detected.host, {
        timeoutMs: 2500,
        localAddress: initLocalAddr,
        signal: ctx.signal,
      });
      if (back) break;
      await sleep(pollMs, ctx.signal);
    }
    if (!back) {
      ctx.stepWarn('verify', '等待重启超时，请检查路由器指示灯');
      return { verifiedReachable: false, appliedRadioModelLabel: detected.hardwareLabel };
    }
    ctx.setDetected(back);
    ctx.setProgress(95);
    ctx.stepDone('verify', `重启恢复 · ${back.host}`);
    return { verifiedReachable: true, appliedRadioModelLabel: back.hardwareLabel };
  }

  // ---- Branch B: 一键配网（完整对齐《Cudy路由配置》6 步 + 2 条评论）----
  ctx.stepStart('apply', `写入管理员密码、Wireless Router 模式、5G SSID (${ssid5g}) 与关闭自动更新…`);
  ctx.setProgress(35);

  const quickSetup = await postFirstAccepted({
    base: detected.host,
    paths: [
      '/cgi-bin/luci/admin/quicksetup',
      '/cgi-bin/luci/admin/network/wireless',
      '/cgi-bin/luci/admin/cudy/quicksetup',
    ],
    form: {
      admin_password: adminPassword,
      mode: 'wireless_router',
      workmode: 'router',
      wan_proto: 'dhcp',
      auto_update: disableAutoUpdate ? '0' : '1',
      ssid_5g: ssid5g,
      key_5g: wifiPassword,
      ssid_2g: `${ssid5g}-2G`,
      key_2g: wifiPassword,
    },
    token: auth1.token,
    cookies: auth1.cookies,
    localAddress: initLocalAddr,
    signal: ctx.signal,
  });
  diagnostics.push(`quicksetup: ${quickSetup.diag}`);
  if (!quickSetup.ok) {
    ctx.stepWarn('apply', '当前固件版本的快速配网接口路径不同，已切换为一键辅助向导');
    return {
      verifiedReachable: false,
      appliedRadioModelLabel: detected.hardwareLabel,
      fallback: buildCudyFallback({
        reason: `已连通 Cudy 后台，但该固件版本的快速配网表单端点与已知 LuCI 路径不一致（${quickSetup.diag}）。请按下方自动算好的参数完成设置后点「重新验证」。`,
        adminUrl: detected.host,
        adminPassword,
        ssid5g,
        wifiPassword,
        radioIp: subnet.radioIp,
        rioIp: subnet.rioIp,
        diagnostics,
      }),
    };
  }
  ctx.log('success', `已写入 Wireless Router / WAN DHCP / 5G SSID=${ssid5g}（${quickSetup.usedPath}）`);
  ctx.stepDone('apply', `Wireless Router · SSID ${ssid5g} · 自动更新${disableAutoUpdate ? '已关' : '保持'}`);

  // ---- Step 3: 设置 LAN IP = 10.TE.AM.1 / 255.255.255.0 ----
  ctx.stepStart('lan-ip', `设置 LAN IP 为 ${subnet.radioIp}（255.255.255.0）…`);
  ctx.setProgress(55);
  const lanApply = await postFirstAccepted({
    base: detected.host,
    paths: [
      '/cgi-bin/luci/admin/network/lan',
      '/cgi-bin/luci/admin/status/lan',
      '/cgi-bin/luci/admin/cudy/lan',
    ],
    form: {
      ipaddr: subnet.radioIp,
      netmask: subnet.netmask,
      ip_routed_subnet: '0',
    },
    token: auth1.token,
    cookies: auth1.cookies,
    localAddress: initLocalAddr,
    signal: ctx.signal,
  });
  diagnostics.push(`lan: ${lanApply.diag}`);
  if (!lanApply.ok) {
    ctx.stepWarn('lan-ip', 'LAN IP 表单路径未匹配，已生成辅助参数');
    return {
      verifiedReachable: false,
      appliedRadioModelLabel: detected.hardwareLabel,
      fallback: buildCudyFallback({
        reason: `无线参数已写入，但 LAN IP 接口未匹配（${lanApply.diag}）。请在 System Status / LAN 手动填入 ${subnet.radioIp} / 255.255.255.0。`,
        adminUrl: detected.host,
        adminPassword,
        ssid5g,
        wifiPassword,
        radioIp: subnet.radioIp,
        rioIp: subnet.rioIp,
        diagnostics,
      }),
    };
  }
  ctx.log('success', `已提交 LAN IP = ${subnet.radioIp} / ${subnet.netmask}，等待路由器切到新网段…`);
  ctx.stepDone('lan-ip', `LAN IP → ${subnet.radioIp}`);

  // ---- Step 4: 切到 10.TE.AM.1、自动识别 roboRIO MAC (00:80:2F) 并提交 IP/MAC Binding ----
  const postBase = req.postLanTargetHost?.trim()
    ? normalizeBaseUrl(req.postLanTargetHost)
    : req.targetHost?.trim()
      ? normalizeBaseUrl(req.targetHost)
      : `http://${subnet.radioIp}`;
  const postHostIp = new URL(postBase).hostname;
  const postLocalAddr = ctx.localIpFor(postHostIp);

  ctx.stepStart('mac-bind', `正在重连 ${postBase} 并扫描 roboRIO（NI OUI 00:80:2F）做静态 IP 绑定…`);
  ctx.setProgress(70);

  const pollMs = ctx.pollIntervalMs ?? 1500;
  const waitDeadline = Date.now() + (ctx.rebootTimeoutMs ?? 45_000);
  let postDetected: DetectedRadioInfo | null = null;
  await sleep(Math.min(pollMs, 350), ctx.signal);
  while (Date.now() < waitDeadline) {
    postDetected = await probeCudyHost(postBase, {
      timeoutMs: 2500,
      localAddress: postLocalAddr,
      signal: ctx.signal,
    });
    if (postDetected) break;
    await sleep(pollMs, ctx.signal);
  }
  if (!postDetected) {
    ctx.stepWarn('mac-bind', `LAN IP 已切为 ${subnet.radioIp}，但新地址暂不可达（如用 Wi-Fi 请重连 ${ssid5g}）`);
    return {
      verifiedReachable: false,
      appliedRadioModelLabel: detected.hardwareLabel,
      fallback: buildCudyFallback({
        reason: `路由器已改至 ${subnet.radioIp}（SSID：${ssid5g}），当前电脑尚未切换到新网段。若使用 Wi-Fi 请先连接新热点 ${ssid5g}，或插有线口后重试一键绑定。`,
        adminUrl: `http://${subnet.radioIp}/`,
        adminPassword,
        ssid5g,
        wifiPassword,
        radioIp: subnet.radioIp,
        rioIp: subnet.rioIp,
        diagnostics,
      }),
    };
  }

  const auth2 = await loginCudyLuci({
    base: postBase,
    passwordsToTry: [adminPassword, ...(req.currentAdminPassword ? [req.currentAdminPassword] : []), 'admin', ''],
    localAddress: postLocalAddr,
    signal: ctx.signal,
  });
  diagnostics.push(`login2(${postBase}): ${auth2.diag}`);
  if (!auth2.ok) {
    ctx.stepWarn('mac-bind', `重连 ${postBase} 登录未通过`);
    return {
      verifiedReachable: false,
      appliedRadioModelLabel: detected.hardwareLabel,
      fallback: buildCudyFallback({
        reason: `LAN IP 已成功切到 ${subnet.radioIp}，但二次登录失败（${auth2.diag}）。请打开 http://${subnet.radioIp} 完成 IP/MAC Binding（${subnet.rioIp}）。`,
        adminUrl: `http://${subnet.radioIp}/`,
        adminPassword,
        ssid5g,
        wifiPassword,
        radioIp: subnet.radioIp,
        rioIp: subnet.rioIp,
        diagnostics,
      }),
    };
  }

  // 获取 roboRIO MAC：优先用户手工指定 → 其次路由器 ARP/DHCP 列表识别 00:80:2F → 再次本机 ARP 表
  let rioMac: string | null =
    req.roboRioMac && req.roboRioMac.trim().toLowerCase() !== 'auto'
      ? normalizeMac(req.roboRioMac)
      : null;
  let rioOldIp = '';

  if (!rioMac) {
    const leasePaths = [
      '/cgi-bin/luci/admin/network/arp',
      '/cgi-bin/luci/admin/network/ipmac',
      '/cgi-bin/luci/admin/status/dhcp',
      '/cgi-bin/luci/admin/cudy/arp',
    ];
    const leases: CudyClientLease[] = [];
    for (const lp of leasePaths) {
      try {
        const res = await httpRequest(`${postBase}${lp}`, {
          method: 'GET',
          cookies: auth2.cookies,
          timeoutMs: 4000,
          localAddress: postLocalAddr,
          signal: ctx.signal,
        });
        if (res.status >= 200 && res.status < 300) {
          leases.push(...parseCudyLeases(res.body));
        }
      } catch {
        /* 尝试下一端点 */
      }
    }
    const found = leases.find((l) => isRoboRioDevice(l.mac, l.hostname));
    if (found) {
      rioMac = found.mac;
      rioOldIp = found.ip;
      ctx.log('success', `自动识别到 roboRIO：MAC=${rioMac}（当前 DHCP IP=${rioOldIp}，匹配 NI OUI 00:80:2F）`);
    } else {
      const hostArp = await readHostArpTable();
      const hostFound = hostArp.find((a) => isRoboRioDevice(a.mac));
      if (hostFound) {
        rioMac = hostFound.mac;
        rioOldIp = hostFound.ip;
        ctx.log('success', `从本机 ARP 表识别到 roboRIO：MAC=${rioMac}（IP=${rioOldIp}）`);
      }
    }
  }

  if (!rioMac) {
    ctx.stepWarn('mac-bind', '未发现 roboRIO MAC（若 Driver Station 也显示 None found，请先刷 roboRIO 固件并确认网线插在 LAN 口）');
    return {
      verifiedReachable: true,
      appliedRadioModelLabel: detected.hardwareLabel,
      fallback: buildCudyFallback({
        reason:
          '路由器无线与 LAN IP (10.TE.AM.1) 已配置完成，但未在 DHCP/ARP 列表中发现 roboRIO（NI OUI 00:80:2F）。请确认：① 网线插在路由器 LAN 口而非 WAN 口；② roboRIO 已通电且已刷 2026 固件（否则像教程里一样会 None found）。',
        adminUrl: `http://${subnet.radioIp}/`,
        adminPassword,
        ssid5g,
        wifiPassword,
        radioIp: subnet.radioIp,
        rioIp: subnet.rioIp,
        diagnostics,
      }),
    };
  }

  const bindRes = await postFirstAccepted({
    base: postBase,
    paths: [
      '/cgi-bin/luci/admin/network/arp',
      '/cgi-bin/luci/admin/network/ipmac',
      '/cgi-bin/luci/admin/cudy/ipmac',
    ],
    form: {
      ipaddr: subnet.rioIp,
      macaddr: rioMac,
      comment: `roboRIO-${req.teamNumber}`,
      action: 'add',
    },
    token: auth2.token,
    cookies: auth2.cookies,
    localAddress: postLocalAddr,
    signal: ctx.signal,
  });
  diagnostics.push(`ipmac: ${bindRes.diag}`);
  if (!bindRes.ok) {
    ctx.stepWarn('mac-bind', `已识别 roboRIO MAC (${rioMac})，但静态绑定提交接口不匹配`);
    return {
      verifiedReachable: true,
      verifiedRioMac: rioMac,
      appliedRadioModelLabel: detected.hardwareLabel,
      fallback: buildCudyFallback({
        reason: `已自动识别 roboRIO MAC（${rioMac}），但当前固件的 IP/MAC Binding 表单路径不同（${bindRes.diag}）。请在后台将此 MAC 绑定到 ${subnet.rioIp}。`,
        adminUrl: `http://${subnet.radioIp}/`,
        adminPassword,
        ssid5g,
        wifiPassword,
        radioIp: subnet.radioIp,
        rioIp: subnet.rioIp,
        rioMac,
        diagnostics,
      }),
    };
  }
  ctx.log('success', `已写入 IP/MAC Binding：${subnet.rioIp} ↔ ${rioMac}`);
  ctx.stepDone('mac-bind', `已绑定 ${subnet.rioIp} ↔ ${rioMac}`);

  // ---- Step 5: 验证 10.TE.AM.2 生效；如未生效按 PDF 评论 #2 自动关闭再重开 DHCP 服务器 ----
  ctx.stepStart('verify', `验证 roboRIO (${subnet.rioIp}) 绑定生效与连通性…`);
  ctx.setProgress(85);

  const postIsLoopback = postHostIp === '127.0.0.1' || postHostIp === 'localhost';
  const checkBoundActive = async (): Promise<boolean> => {
    // 1) 优先以路由器自身 ARP/DHCP 列表为准（同时避免本机 TUN/代理对 10.x.y.2 产生 TCP 假通）
    try {
      const arpCheck = await httpRequest(`${postBase}/cgi-bin/luci/admin/network/arp`, {
        method: 'GET',
        cookies: auth2.cookies,
        timeoutMs: 3000,
        localAddress: postLocalAddr,
        signal: ctx.signal,
      });
      if (arpCheck.status >= 200 && arpCheck.status < 300) {
        const leases = parseCudyLeases(arpCheck.body);
        const matchByMac = leases.find((l) => normalizeMac(l.mac) === rioMac);
        if (matchByMac) {
          return matchByMac.ip === subnet.rioIp;
        }
      }
    } catch {
      /* 路由器未返回 ARP 列表时，真机再退回真实端口探测 */
    }
    if (postIsLoopback) return false;
    // 2) 真机兜底：通过 HTTP 探针校验真实 roboRIO Web 应答（比纯 TCP SYN 抗 Clash TUN 假通）
    try {
      const probe = await httpRequest(`http://${subnet.rioIp}/`, {
        method: 'GET',
        timeoutMs: 1500,
        localAddress: postLocalAddr,
        signal: ctx.signal,
      });
      if (probe.status > 0) return true;
    } catch {
      /* 尝试 NT4 端口（仅在明确绑定了物理有线口源 IP 时，防止 TUN 假通） */
    }
    if (postLocalAddr) {
      return tcpProbe(subnet.rioIp, 5810, 1200, postLocalAddr);
    }
    return false;
  };

  let rioReachable = await checkBoundActive();
  if (!rioReachable && autoDhcpBounce) {
    ctx.log('warn', 'IP/MAC 绑定尚未立即生效，按教程排障经验自动执行：关闭 DHCP 服务器 → 等待 → 重新开启…');
    await postFirstAccepted({
      base: postBase,
      paths: ['/cgi-bin/luci/admin/network/dhcp', '/cgi-bin/luci/admin/cudy/dhcp'],
      form: { dhcp_enable: '0' },
      token: auth2.token,
      cookies: auth2.cookies,
      localAddress: postLocalAddr,
      signal: ctx.signal,
    });
    await sleep(Math.min(pollMs, 500), ctx.signal);
    await postFirstAccepted({
      base: postBase,
      paths: ['/cgi-bin/luci/admin/network/dhcp', '/cgi-bin/luci/admin/cudy/dhcp'],
      form: { dhcp_enable: '1' },
      token: auth2.token,
      cookies: auth2.cookies,
      localAddress: postLocalAddr,
      signal: ctx.signal,
    });
    await sleep(Math.min(pollMs, 500), ctx.signal);
    rioReachable = await checkBoundActive();
    diagnostics.push(`dhcpBounce: recovered=${String(rioReachable)}`);
  }

  ctx.setDetected({
    ...postDetected,
    ssid: ssid5g,
    currentTeam: req.teamNumber,
    currentMode: 'wireless_router',
    radioIp: subnet.radioIp,
    discoveredRio: { mac: rioMac, ip: subnet.rioIp },
  });
  ctx.setProgress(95);

  if (rioReachable) {
    ctx.stepDone('verify', `配置完成 · Router ${subnet.radioIp} · roboRIO ${subnet.rioIp} (${rioMac})`);
    ctx.log('success', `Cudy TR1200 一键配网全部完成！5G SSID=${ssid5g}，LAN=${subnet.radioIp}，roboRIO=${subnet.rioIp}`);
  } else {
    ctx.stepWarn(
      'verify',
      `路由器与静态绑定已写入，但 ${subnet.rioIp} 暂未应答（可重启 roboRIO 或重新插拔 LAN 网线刷新租约）`,
    );
  }

  return {
    verifiedReachable: true,
    verifiedRioIp: subnet.rioIp,
    verifiedRioMac: rioMac,
    appliedRadioModelLabel: detected.hardwareLabel,
  };
}
