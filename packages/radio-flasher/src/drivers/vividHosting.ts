/**
 * vividHosting — Vivid-Hosting VH-109 与 WCP Robot Radio V2 (WCP-2212) 驱动。
 *
 * 官方 REST 接口（frc-radio.vivid-hosting.net）：
 *  - 管理地址：http://192.168.69.1（DS 有线直连故障安全口）、http://radio.local、http://10.TE.AM.1
 *  - GET  /status        — 实时遥测、固件版本、硬件型号、当前队号/模式
 *  - POST /configuration — JSON 写入配置：
 *      { mode: "TEAM_ROBOT_RADIO" | "TEAM_ACCESS_POINT" | "NO_BRIDGE",
 *        teamNumber, wpaKey6, wpaKey24?, channel?, enable24Ghz? }
 *  - 固件上传：multipart/form-data（.img.enc + SHA-256 校验），上传后轮询重启恢复。
 *
 * 关键安全防呆：
 *  - 刷写固件前同时核对「文件名识别」与「在线 /status 硬件指纹」，严禁把 VH-109 V1 镜像
 *    刷入 WCP Robot Radio V2（或反之），防止变砖！
 */
import { httpRequest, uploadMultipartFile } from '../httpClient.ts';
import {
  inspectFirmwareFile,
  normalizeBaseUrl,
  teamToSubnet,
  validateWpaKey,
} from '../networkMath.ts';
import type {
  DetectedRadioInfo,
  VividFlashRequest,
} from '../types.ts';
import { VIVID_5GHZ_CHANNELS, VIVID_6GHZ_CHANNELS } from '../types.ts';

export interface DriverContext {
  signal: AbortSignal;
  localIpFor: (targetIp: string) => string | undefined;
  stepStart: (id: string, detail?: string) => void;
  stepDone: (id: string, detail?: string) => void;
  stepWarn: (id: string, detail?: string) => void;
  stepError: (id: string, detail?: string) => void;
  setProgress: (pct: number) => void;
  log: (level: 'info' | 'warn' | 'error' | 'success', msg: string) => void;
  setDetected: (info: DetectedRadioInfo) => void;
  /** 可注入轮询间隔（单元测试加速用，默认 1500ms） */
  pollIntervalMs?: number;
  rebootTimeoutMs?: number;
}

/** 从 Vivid-Hosting /status JSON 判断是 VH-109 V1/V1.5、WCP V2 全球版 (WCP-2212) 还是中国区版 (WCP-2806) */
export function classifyVividHardware(raw: Record<string, unknown>): {
  model: 'vh109' | 'wcp-v2' | 'wcp-v2-cn';
  region: 'CN' | 'GLOBAL';
  hardwareLabel: string;
  firmwareVersion?: string;
  currentTeam?: number;
  currentMode?: string;
  ssid?: string;
} {
  const hwStr = [
    raw.hardware,
    raw.hardwareVersion,
    raw.hardwareRevision,
    raw.model,
    raw.radioModel,
    raw.variant,
    raw.product,
    raw.board,
    raw.device,
    raw.sku,
  ]
    .filter((v): v is string => typeof v === 'string' && v.length > 0)
    .join(' ');

  const regionStr = [raw.region, raw.regulatoryDomain, raw.country, raw.countryCode]
    .filter((v): v is string => typeof v === 'string' && v.length > 0)
    .join(' ');

  const fwStr = [raw.version, raw.firmwareVersion, raw.firmware, raw.swVersion]
    .find((v): v is string => typeof v === 'string' && v.length > 0);

  const isCnExplicit =
    /wcp[-_ ]?2806|\bcn\b|china/i.test(`${hwStr} ${regionStr}`) ||
    raw.sixGhzEnabled === false ||
    raw.sixGhzDisabled === true;

  const isV2 =
    isCnExplicit ||
    /wcp[-_ ]?2212|radio[-_ ]?v2|vh[-_ ]?109[-_ ]?v2|vivid[-_ ]?v2|\bv2(\.\d+)?\b/i.test(hwStr);

  const teamRaw = raw.teamNumber ?? raw.team;
  const currentTeam =
    typeof teamRaw === 'number' && Number.isInteger(teamRaw) && teamRaw > 0
      ? teamRaw
      : typeof teamRaw === 'string' && /^\d+$/.test(teamRaw)
        ? Number(teamRaw)
        : undefined;

  const currentMode =
    typeof raw.status === 'string'
      ? raw.status
      : typeof raw.mode === 'string'
        ? raw.mode
        : undefined;

  const ssid = typeof raw.ssid === 'string' ? raw.ssid : undefined;

  if (isV2 && isCnExplicit) {
    return {
      model: 'wcp-v2-cn',
      region: 'CN',
      hardwareLabel: `WCP Robot Radio V2 China (${hwStr || 'WCP-2806'})`,
      firmwareVersion: fwStr,
      currentTeam,
      currentMode,
      ssid,
    };
  }
  if (isV2) {
    return {
      model: 'wcp-v2',
      region: 'GLOBAL',
      hardwareLabel: `WCP Robot Radio V2 Global (${hwStr || 'WCP-2212'})`,
      firmwareVersion: fwStr,
      currentTeam,
      currentMode,
      ssid,
    };
  }
  return {
    model: 'vh109',
    region: 'GLOBAL',
    hardwareLabel: `Vivid-Hosting VH-109 (${hwStr || 'V1/V1.5'})`,
    firmwareVersion: fwStr,
    currentTeam,
    currentMode,
    ssid,
  };
}

/** 探测单个 Vivid-Hosting 候选主机，返回规范化的 DetectedRadioInfo */
export async function probeVividHost(
  hostOrUrl: string,
  opts: { timeoutMs?: number; localAddress?: string; signal?: AbortSignal } = {},
): Promise<DetectedRadioInfo | null> {
  const base = normalizeBaseUrl(hostOrUrl);
  try {
    const res = await httpRequest(`${base}/status`, {
      method: 'GET',
      timeoutMs: opts.timeoutMs ?? 2500,
      localAddress: opts.localAddress,
      signal: opts.signal,
    });
    if (res.status < 200 || res.status >= 300) return null;
    const parsed = JSON.parse(res.body) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    // Vivid-Hosting /status 至少带 version/status/mode/channel/networkStatus/dataAgeMs 之一
    const looksVivid =
      'status' in obj ||
      'version' in obj ||
      'firmwareVersion' in obj ||
      'channel' in obj ||
      'networkStatus' in obj ||
      'teamNumber' in obj ||
      'dataAgeMs' in obj;
    if (!looksVivid) return null;
    const info = classifyVividHardware(obj);
    return {
      model: info.model,
      region: info.region,
      host: base,
      confidence: 'verified',
      hardwareLabel: info.hardwareLabel,
      firmwareVersion: info.firmwareVersion,
      currentTeam: info.currentTeam,
      currentMode: info.currentMode,
      ssid: info.ssid,
      radioIp: typeof obj.ip === 'string' ? obj.ip : undefined,
      rawStatus: obj,
    };
  } catch {
    return null;
  }
}

function buildVividCandidates(req: VividFlashRequest, radioIp: string): string[] {
  if (req.targetHost && req.targetHost.trim()) {
    return [normalizeBaseUrl(req.targetHost)];
  }
  return [
    'http://192.168.69.1',
    `http://${radioIp}`,
    'http://radio.local',
    'http://10.0.1.1',
  ];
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

export async function runVividFlashJob(
  req: VividFlashRequest,
  ctx: DriverContext,
): Promise<{
  verifiedReachable: boolean;
  appliedRadioModelLabel: string;
}> {
  const subnet = teamToSubnet(req.teamNumber);
  const candidates = buildVividCandidates(req, subnet.radioIp);

  const modelTitle =
    req.model === 'wcp-v2-cn'
      ? 'WCP V2 中国区版 (WCP-2806)'
      : req.model === 'wcp-v2'
        ? 'WCP V2 全球版 (WCP-2212)'
        : 'VH-109';

  // ---- Step 1: 探测设备 ----
  ctx.stepStart('probe', `正在探测 ${modelTitle} 管理接口…`);
  ctx.setProgress(20);
  let detected: DetectedRadioInfo | null = null;
  for (const cand of candidates) {
    const hostIp = new URL(cand).hostname;
    const localAddr = ctx.localIpFor(hostIp);
    ctx.log('info', `尝试连接 ${cand}/status${localAddr ? `（源 IP ${localAddr}）` : ''}`);
    detected = await probeVividHost(cand, {
      timeoutMs: 3000,
      localAddress: localAddr,
      signal: ctx.signal,
    });
    if (detected) break;
  }

  if (!detected) {
    ctx.stepError('probe', '未检测到 VH-109 / WCP V2 管理口（192.168.69.1 / radio.local）');
    throw new Error(
      '无法连接到 VH-109 / WCP V2：请确认 Radio 已通电（12V 或 PoE）、网线插在 DS 网口、且所选有线网口已启用或挂好 192.168.69.2 别名。',
    );
  }

  ctx.setDetected(detected);
  ctx.log(
    'success',
    `已识别设备：${detected.hardwareLabel} @ ${detected.host}（固件 ${detected.firmwareVersion ?? '未知'}，当前模式 ${detected.currentMode ?? '未知'}）`,
  );
  if (detected.firmwareVersion) {
    const major = /^v?(\d+)\./i.exec(detected.firmwareVersion.trim());
    if (major && Number(major[1]) < 2) {
      ctx.log(
        'warn',
        `当前固件版本 ${detected.firmwareVersion} 低于 2.0.0，2026 赛季与完整 REST 配置能力建议在「固件升级」页升级至 v2.0.0+`,
      );
    }
  }

  // 硬件型号与所选卡片不一致提示（刷固件时升级为硬拦；WCP-2806 CN 与全球版也严格核对！）
  const hasExplicitHwField = Boolean(
    detected.rawStatus &&
      ['hardware', 'hardwareVersion', 'hardwareRevision', 'model', 'radioModel', 'variant', 'product', 'sku', 'region'].some(
        (k) => typeof detected.rawStatus![k] === 'string' && String(detected.rawStatus![k]).length > 0,
      ),
  );
  if (hasExplicitHwField && detected.model !== req.model) {
    if (req.operation === 'firmware') {
      ctx.stepError('probe', `在线硬件为 ${detected.model}，与当前所选 ${req.model} 冲突！`);
      throw new Error(
        `硬性防呆拦截：检测到连接的实际设备为 ${detected.hardwareLabel}（${detected.model}），与当前选择的 ${req.model} 不符，已中止固件刷写以防变砖或破坏区域合规锁！`,
      );
    }
    ctx.stepWarn(
      'probe',
      `检测到实际设备为 ${detected.hardwareLabel}（与所选卡片 ${req.model} 不同），将继续写入但请确认频段合规`,
    );
    ctx.log('warn', `实际设备识别为 ${detected.hardwareLabel}，继续按 Vivid-Hosting REST API 写入配置`);
  } else {
    ctx.stepDone('probe', `${detected.hardwareLabel} · FW ${detected.firmwareVersion ?? '?'}`);
  }

  const targetHostIp = new URL(detected.host).hostname;
  const localAddr = ctx.localIpFor(targetHostIp);

  // ---- Branch A: 固件升级 ----
  if (req.operation === 'firmware') {
    if (!req.firmwarePath) {
      ctx.stepError('apply', '未选择固件文件 (.img.enc)');
      throw new Error('固件升级模式必须提供本地 .img.enc 固件文件');
    }
    ctx.stepStart('validate-fw', '校验固件文件 SHA-256 与 V1/V2 硬件兼容性…');
    ctx.setProgress(35);
    const inspect = await inspectFirmwareFile({
      filePath: req.firmwarePath,
      targetModel: req.model,
      expectedSha256: req.expectedSha256,
    });
    if (inspect.errors.length > 0) {
      ctx.stepError('validate-fw', inspect.errors[0]);
      throw new Error(`固件校验未通过：${inspect.errors.join('；')}`);
    }
    if (!inspect.detectedModel && !req.allowUnknownFirmwareName) {
      ctx.stepError('validate-fw', '文件名未包含 VH-109 / WCP V2 标识，需确认后方可刷写');
      throw new Error(
        `无法从文件名「${inspect.fileName}」自动确认其属于 ${req.model}，请先在界面勾选“已人工核对固件型号”再重试`,
      );
    }
    ctx.log(
      'info',
      `固件预检通过：${inspect.fileName}（${(inspect.sizeBytes / 1024 / 1024).toFixed(2)} MB，SHA-256=${inspect.sha256}）`,
    );
    ctx.stepDone('validate-fw', `SHA-256 ${inspect.sha256.slice(0, 12)}… 核验通过`);

    ctx.stepStart('apply', '正在上传固件镜像（刷写期间严禁断电！）…');
    ctx.setProgress(45);
    ctx.log('warn', '固件上传中：请保持 12V/PoE 稳定供电与网线连接，严禁中途断电！');

    const uploadEndpoints = [`${detected.host}/firmware`, `${detected.host}/upgrade`];
    let uploadRes = null as Awaited<ReturnType<typeof uploadMultipartFile>> | null;
    let lastErr = '';
    for (const url of uploadEndpoints) {
      try {
        const res = await uploadMultipartFile({
          url,
          fileFieldName: 'firmware',
          filePath: inspect.filePath,
          fields: {
            checksum: inspect.sha256,
            sha256: inspect.sha256,
          },
          timeoutMs: 180_000,
          localAddress: localAddr,
          signal: ctx.signal,
          onProgress: (sent, total) => {
            const pct = total > 0 ? 45 + Math.round((sent / total) * 30) : 60;
            ctx.setProgress(Math.min(75, pct));
          },
        });
        if (res.status >= 200 && res.status < 300) {
          uploadRes = res;
          break;
        }
        if (res.status === 404) {
          lastErr = `${url} 返回 404`;
          continue;
        }
        lastErr = `${url} 返回 HTTP ${res.status}: ${res.body.slice(0, 180)}`;
        break;
      } catch (e) {
        lastErr = e instanceof Error ? e.message : String(e);
      }
    }
    if (!uploadRes) {
      ctx.stepError('apply', `固件上传失败：${lastErr}`);
      throw new Error(`固件上传失败：${lastErr}`);
    }
    ctx.log('success', `固件镜像已提交至设备（HTTP ${uploadRes.status}），等待设备写入闪存并重启…`);
    ctx.stepDone('apply', '固件已上传，设备正在刷写重启');

    // 等待重启恢复
    ctx.stepStart('verify', '等待 Radio 完成刷写并重新上线（最长约 3 分钟）…');
    ctx.setProgress(80);
    const pollMs = ctx.pollIntervalMs ?? 2000;
    const deadline = Date.now() + (ctx.rebootTimeoutMs ?? 180_000);
    let recovered: DetectedRadioInfo | null = null;
    // 先稍作等待避免读到重启前的旧响应
    await sleep(Math.min(pollMs, 500), ctx.signal);
    while (Date.now() < deadline) {
      recovered = await probeVividHost(detected.host, {
        timeoutMs: 2500,
        localAddress: localAddr,
        signal: ctx.signal,
      });
      if (recovered) break;
      await sleep(pollMs, ctx.signal);
    }
    if (!recovered) {
      ctx.stepWarn('verify', '等待重启超时，请观察 Radio 的 SYS 指示灯是否恢复 1 Hz 慢闪');
      return {
        verifiedReachable: false,
        appliedRadioModelLabel: detected.hardwareLabel,
      };
    }
    ctx.setDetected(recovered);
    ctx.setProgress(95);
    ctx.stepDone('verify', `已重新上线 · 当前固件 ${recovered.firmwareVersion ?? '未知'}`);
    ctx.log('success', `固件升级完成！设备重新上线，当前固件版本：${recovered.firmwareVersion ?? '未知'}`);
    return {
      verifiedReachable: true,
      appliedRadioModelLabel: recovered.hardwareLabel,
    };
  }

  // ---- Branch B: 一键配网（POST /configuration）----
  const mode = req.vividMode ?? 'TEAM_ROBOT_RADIO';
  const effectiveBand =
    req.model === 'vh109'
      ? '6GHz'
      : req.model === 'wcp-v2-cn'
        ? req.cnTempUnlock6Ghz && req.vividBand === '6GHz'
          ? '6GHz'
          : '5GHz'
        : (req.vividBand ?? '6GHz');

  if (req.model === 'wcp-v2-cn' && req.vividBand === '6GHz' && !req.cnTempUnlock6Ghz) {
    ctx.stepError('apply', 'WCP-2806 中国区版默认禁用 6 GHz，请使用 5 GHz 或在海外赛事临时解锁后勾选确认');
    throw new Error(
      '中国区法规拦截：WCP-2806 默认禁用 6 GHz 频段，请切换为 5 GHz；仅当赴海外 6 GHz 许可赛区（如 FIRST Championship）并完成官方临时解锁后方可勾选 6 GHz 选项。',
    );
  }

  const payload: Record<string, unknown> = {
    mode,
    teamNumber: req.teamNumber,
  };
  if (req.model === 'wcp-v2' || req.model === 'wcp-v2-cn') {
    payload.band = effectiveBand;
    if (req.model === 'wcp-v2-cn') {
      payload.region = 'CN';
    }
  }

  if (mode !== 'NO_BRIDGE') {
    const wpaMain = (req.wpaKey6 ?? '').trim();
    const keyLabel = effectiveBand === '5GHz' ? '5 GHz WPA3 密码' : '6 GHz WPA3 密码';
    const errMain = validateWpaKey(wpaMain, { minLen: 8, maxLen: 16, label: keyLabel });
    if (errMain) {
      ctx.stepError('apply', errMain);
      throw new Error(errMain);
    }
    payload.wpaKey6 = wpaMain;
  }

  if (mode === 'TEAM_ROBOT_RADIO' && req.enable24Ghz && req.wpaKey24?.trim()) {
    const wpa24 = req.wpaKey24.trim();
    const err24 = validateWpaKey(wpa24, { minLen: 8, maxLen: 16, label: '2.4 GHz WPA 密码' });
    if (err24) {
      ctx.stepError('apply', err24);
      throw new Error(err24);
    }
    payload.wpaKey24 = wpa24;
  }

  if (mode === 'TEAM_ACCESS_POINT') {
    const allowedChannels = effectiveBand === '5GHz' ? VIVID_5GHZ_CHANNELS : VIVID_6GHZ_CHANNELS;
    const defaultChannel = effectiveBand === '5GHz' ? 149 : 5;
    const ch = req.channel ?? defaultChannel;
    if (!allowedChannels.includes(ch)) {
      ctx.stepError('apply', `不支持的 ${effectiveBand} 信道：${ch}`);
      throw new Error(
        `${effectiveBand} AP 信道须为合规信道之一：${allowedChannels.join(', ')}`,
      );
    }
    payload.channel = ch;
    ctx.log('warn', '合规提示：TEAM_ACCESS_POINT 仅限室内供电使用，不得由比赛机器人电池供电运行 AP 模式');
  }

  ctx.stepStart('apply', `正在向 ${detected.host}/configuration 写入队号 ${req.teamNumber} (${mode} · ${effectiveBand})…`);
  ctx.setProgress(55);

  const postRes = await httpRequest(`${detected.host}/configuration`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    timeoutMs: 12_000,
    localAddress: localAddr,
    signal: ctx.signal,
  });

  if (postRes.status < 200 || postRes.status >= 300) {
    ctx.stepError('apply', `写入配置被拒绝（HTTP ${postRes.status}）`);
    throw new Error(`配置写入失败（HTTP ${postRes.status}）：${postRes.body.slice(0, 240)}`);
  }
  ctx.log('success', `配置下发成功（HTTP ${postRes.status}），等待 Radio 应用配置并生效…`);
  ctx.stepDone('apply', `已提交队号 ${req.teamNumber} · 模式 ${mode}`);

  // ---- Step 3: 核验新配置生效 ----
  ctx.stepStart('verify', `正在轮询核验队号 ${req.teamNumber} 与管理口连通性…`);
  ctx.setProgress(80);
  const pollMs = ctx.pollIntervalMs ?? 1500;
  const deadline = Date.now() + (ctx.rebootTimeoutMs ?? 45_000);
  const verifyHosts = req.targetHost
    ? [normalizeBaseUrl(req.targetHost)]
    : [detected.host, `http://${subnet.radioIp}`, 'http://radio.local'];

  let verified: DetectedRadioInfo | null = null;
  await sleep(Math.min(pollMs, 400), ctx.signal);
  while (Date.now() < deadline) {
    for (const vh of verifyHosts) {
      const hIp = new URL(vh).hostname;
      const probe = await probeVividHost(vh, {
        timeoutMs: 2500,
        localAddress: ctx.localIpFor(hIp),
        signal: ctx.signal,
      });
      if (probe) {
        if (
          probe.currentTeam === undefined ||
          probe.currentTeam === req.teamNumber ||
          mode === 'NO_BRIDGE'
        ) {
          verified = probe;
          break;
        }
      }
    }
    if (verified) break;
    await sleep(pollMs, ctx.signal);
  }

  if (!verified) {
    ctx.stepWarn('verify', `配置已提交，但在超时窗口内未回读到 ${subnet.radioIp}，请检查指示灯与网段`);
    return {
      verifiedReachable: false,
      appliedRadioModelLabel: detected.hardwareLabel,
    };
  }

  ctx.setDetected(verified);
  ctx.setProgress(95);
  ctx.stepDone(
    'verify',
    `核验通过 · ${verified.host} · 队号 ${verified.currentTeam ?? req.teamNumber} · 模式 ${verified.currentMode ?? mode}`,
  );
  ctx.log(
    'success',
    `一键配置完成并验证通过！Radio IP=${subnet.radioIp}，roboRIO 目标 IP=${subnet.rioIp}`,
  );
  return {
    verifiedReachable: true,
    appliedRadioModelLabel: verified.hardwareLabel,
  };
}
