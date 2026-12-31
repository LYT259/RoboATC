/**
 * openMeshOm5p — OpenMesh OM5P-AN / OM5P-AC（白色老款 FRC Radio）干净自研驱动（Apache-2.0）。
 *
 * 许可证合规（AGENTS.md 红线 1）：
 *  - 严禁拷贝任何 GPL/AGPL 源码（如 ap51-flash）。
 *  - 本驱动通过干净自研的 OpenWrt UCI 配置生成器 + 标准 HTTP / SSH / Telnet 传输完成一键配网与
 *    running-OpenWrt `sysupgrade` 固件升级；
 *  - 若需要对裸机/变砖 OM5P 执行底层 Bootloader 刷写，仅以子进程形式调用用户本机另行安装的外部
 *    `ap51-flash` 可执行程序（不打包、不内嵌 GPL 代码）。
 */
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import net from 'node:net';
import { promisify } from 'node:util';
import { httpRequest, tcpProbe, uploadMultipartFile } from '../httpClient.ts';
import {
  inspectFirmwareFile,
  normalizeBaseUrl,
  teamToSubnet,
  validateWpaKey,
} from '../networkMath.ts';
import type {
  AssistedFallbackInfo,
  DetectedRadioInfo,
  Om5pFlashRequest,
} from '../types.ts';
import type { DriverContext } from './vividHosting.ts';

const execFileAsync = promisify(execFile);

/** 生成单引号转义后的安全 shell 字符串，严防命令注入 */
function shellQuote(val: string): string {
  return `'${val.replace(/'/g, "'\\''")}'`;
}

/**
 * 为已刷 FRC OpenWrt 固件的 OM5P（OM5P-AN / OM5P-AC v1 / OM5P-AC v2）生成确定性 UCI 配置命令序列。
 *  - OM5P-AN 为单射频芯片（仅 radio0，通过 hwmode 切换 11g/11a）
 *  - OM5P-AC / OM5P-AC v2 为双射频芯片（radio0=2.4GHz、radio1=5GHz）
 *  - 设置 LAN 网桥 IP 为 10.TE.AM.1 / 255.255.255.0，SSID、WPA2-PSK 与可选 FRC 4 Mbps 限速
 */
export function generateOm5pUciScript(req: Om5pFlashRequest): {
  ssid: string;
  radioIp: string;
  commands: string[];
} {
  const subnet = teamToSubnet(req.teamNumber);
  const subModel = req.subModel ?? 'OM5P-AN';
  const mode = req.om5pMode ?? 'ap24';
  const ssid =
    mode === 'bridge' && req.bridgeSsid?.trim()
      ? req.bridgeSsid.trim()
      : String(req.teamNumber);
  const wpaKey = (req.wpaKey ?? '').trim();
  // OM5P-AN 只有单射频 radio0；OM5P-AC / AC v2 为双射频（5 GHz 在 radio1）
  const radioDevice = subModel === 'OM5P-AN' ? 'radio0' : mode === 'ap5' ? 'radio1' : 'radio0';
  const hwMode = mode === 'ap5' ? '11a' : '11g';
  const wifiMode = mode === 'bridge' ? 'sta' : 'ap';
  const limitEnabled = req.bandwidthLimit4Mbps ?? true;

  const commands: string[] = [
    `uci set network.lan.ipaddr=${shellQuote(subnet.radioIp)}`,
    `uci set network.lan.netmask=${shellQuote(subnet.netmask)}`,
    `uci set wireless.${radioDevice}.disabled='0'`,
    ...(subModel === 'OM5P-AN' ? [`uci set wireless.radio0.hwmode=${shellQuote(hwMode)}`] : []),
    `uci set wireless.@wifi-iface[0].device=${shellQuote(radioDevice)}`,
    `uci set wireless.@wifi-iface[0].mode=${shellQuote(wifiMode)}`,
    `uci set wireless.@wifi-iface[0].ssid=${shellQuote(ssid)}`,
    ...(wpaKey
      ? [
          `uci set wireless.@wifi-iface[0].encryption='psk2'`,
          `uci set wireless.@wifi-iface[0].key=${shellQuote(wpaKey)}`,
        ]
      : [`uci set wireless.@wifi-iface[0].encryption='none'`]),
    `uci set qos.wan.enabled=${limitEnabled ? "'1'" : "'0'"} 2>/dev/null || true`,
    `uci set qos.wan.upload=${limitEnabled ? "'4096'" : "'0'"} 2>/dev/null || true`,
    `uci commit network`,
    `uci commit wireless`,
    `uci commit qos 2>/dev/null || true`,
    `/etc/init.d/network reload`,
  ];

  return { ssid, radioIp: subnet.radioIp, commands };
}

/** 探测 OM5P（OpenWrt HTTP 配置口、SSH 22 或 Telnet 23） */
export async function probeOm5pHost(
  hostOrUrl: string,
  opts: { timeoutMs?: number; localAddress?: string; signal?: AbortSignal } = {},
): Promise<DetectedRadioInfo | null> {
  const base = normalizeBaseUrl(hostOrUrl);
  const parsed = new URL(base);

  // 1) HTTP 状态探测（FRC 固件 / OpenWrt / 本地 mock）
  for (const p of ['/om5p/status', '/cgi-bin/status', '/']) {
    try {
      const res = await httpRequest(`${base}${p}`, {
        method: 'GET',
        timeoutMs: opts.timeoutMs ?? 2000,
        localAddress: opts.localAddress,
        signal: opts.signal,
      });
      if (res.status >= 200 && res.status < 300) {
        if (/om5p|openmesh|frc.*openwrt/i.test(res.body)) {
          let raw: Record<string, unknown> | undefined;
          let fw: string | undefined;
          let team: number | undefined;
          let mode: string | undefined;
          let sub: 'OM5P-AN' | 'OM5P-AC' | 'OM5P-AC-v2' | undefined;
          let subLabel = 'OM5P-AN/AC';
          try {
            const obj = JSON.parse(res.body) as Record<string, unknown>;
            raw = obj;
            if (typeof obj.firmwareVersion === 'string') fw = obj.firmwareVersion;
            if (typeof obj.teamNumber === 'number') team = obj.teamNumber;
            if (typeof obj.mode === 'string') mode = obj.mode;
            if (typeof obj.subModel === 'string') {
              subLabel = obj.subModel;
              if (obj.subModel === 'OM5P-AN' || obj.subModel === 'OM5P-AC' || obj.subModel === 'OM5P-AC-v2') {
                sub = obj.subModel;
              }
            }
          } catch {
            if (/om5p[-_ ]?ac[-_ ]?v2/i.test(res.body)) { sub = 'OM5P-AC-v2'; subLabel = 'OM5P-AC v2'; }
            else if (/om5p[-_ ]?ac/i.test(res.body)) { sub = 'OM5P-AC'; subLabel = 'OM5P-AC'; }
            else if (/om5p[-_ ]?an/i.test(res.body)) { sub = 'OM5P-AN'; subLabel = 'OM5P-AN'; }
          }
          return {
            model: 'om5p',
            om5pSubModel: sub,
            host: base,
            confidence: 'verified',
            hardwareLabel: `OpenMesh ${subLabel}`,
            firmwareVersion: fw,
            currentTeam: team,
            currentMode: mode,
            radioIp: parsed.hostname,
            rawStatus: raw,
          };
        }
      }
    } catch {
      /* 继续探测 SSH/Telnet */
    }
  }

  // 2) 若指向标准 OM5P 故障安全 IP (192.168.1.1) 或自定义非环回主机，检查 SSH (22) / Telnet (23)
  if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
    const sshUp = await tcpProbe(parsed.hostname, 22, 1200, opts.localAddress);
    const telnetUp = sshUp ? false : await tcpProbe(parsed.hostname, 23, 1200, opts.localAddress);
    if (sshUp || telnetUp) {
      return {
        model: 'om5p',
        host: base,
        confidence: 'heuristic',
        hardwareLabel: `OpenMesh OM5P (${sshUp ? 'SSH' : 'Telnet'})`,
        radioIp: parsed.hostname,
      };
    }
  }
  return null;
}

/** 极简干净自研 Telnet 执行器（TCP 23，自动应答 IAC 选项并发送 UCI 脚本） */
function runTelnetCommands(params: {
  host: string;
  port?: number;
  commands: string[];
  localAddress?: string;
  timeoutMs?: number;
}): Promise<{ ok: boolean; transcript: string }> {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let transcript = '';
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve({ ok, transcript: transcript.slice(-1000) });
    };
    sock.setTimeout(params.timeoutMs ?? 8000);
    sock.on('timeout', () => finish(false));
    sock.on('error', () => finish(false));
    sock.on('data', (chunk: Buffer) => {
      // 过滤 Telnet IAC (0xFF) 协商字节，礼貌回复 WONT/DONT
      const out: number[] = [];
      for (let i = 0; i < chunk.length; i++) {
        if (chunk[i] === 0xff && i + 2 < chunk.length) {
          const cmd = chunk[i + 1]!;
          const opt = chunk[i + 2]!;
          if (cmd === 0xfd) sock.write(Buffer.from([0xff, 0xfc, opt])); // DO -> WONT
          if (cmd === 0xfb) sock.write(Buffer.from([0xff, 0xfe, opt])); // WILL -> DONT
          i += 2;
          continue;
        }
        out.push(chunk[i]!);
      }
      transcript += Buffer.from(out).toString('utf8');
    });
    sock.connect(
      {
        host: params.host,
        port: params.port ?? 23,
        ...(params.localAddress ? { localAddress: params.localAddress } : {}),
      },
      () => {
        const script = `${params.commands.join(' && ')}\necho ROBOATC_UCI_OK\nexit\n`;
        sock.write(script);
        setTimeout(() => {
          finish(transcript.includes('ROBOATC_UCI_OK'));
        }, 2500);
      },
    );
  });
}

/** 查找本机是否安装了外部 ap51-flash（仅调用用户本机工具，零 GPL 入库） */
export async function findExternalAp51Flash(explicitPath?: string): Promise<string | null> {
  if (explicitPath?.trim()) {
    return existsSync(explicitPath.trim()) ? explicitPath.trim() : null;
  }
  try {
    const { stdout } = await execFileAsync('which', ['ap51-flash'], { timeout: 2000 });
    const p = stdout.trim();
    return p && existsSync(p) ? p : null;
  } catch {
    return null;
  }
}

export async function runOm5pFlashJob(
  req: Om5pFlashRequest,
  ctx: DriverContext,
): Promise<{
  verifiedReachable: boolean;
  appliedRadioModelLabel: string;
  fallback?: AssistedFallbackInfo;
}> {
  const subnet = teamToSubnet(req.teamNumber);
  const subModel = req.subModel ?? 'OM5P-AN';
  const mode = req.om5pMode ?? 'ap24';

  // ---- Branch A: 固件升级（running OpenWrt 或 外部 ap51-flash Bootloader）----
  if (req.operation === 'firmware') {
    if (!req.firmwarePath) {
      ctx.stepError('validate-fw', '未选择 OM5P .bin 固件文件');
      throw new Error('固件升级模式必须提供本地 .bin 固件文件');
    }
    ctx.stepStart('validate-fw', `校验 ${subModel} 固件文件与 SHA-256…`);
    ctx.setProgress(25);
    const inspect = await inspectFirmwareFile({
      filePath: req.firmwarePath,
      targetModel: 'om5p',
      targetOm5pSubModel: subModel,
      expectedSha256: req.expectedSha256,
    });
    if (inspect.errors.length > 0) {
      ctx.stepError('validate-fw', inspect.errors[0]);
      throw new Error(`固件校验未通过：${inspect.errors.join('；')}`);
    }
    if (!inspect.detectedModel && !req.allowUnknownFirmwareName) {
      ctx.stepError('validate-fw', '文件名未包含 OM5P 标识，请核对后勾选确认');
      throw new Error(
        `无法从文件名「${inspect.fileName}」确认属于 ${subModel}，请先勾选“已人工核对固件型号”再重试`,
      );
    }
    ctx.stepDone('validate-fw', `${inspect.fileName} · SHA-256 ${inspect.sha256.slice(0, 12)}…`);

    // A1: 用户显式选择外部 ap51-flash 裸机 Bootloader 刷写
    if (req.useExternalAp51Flash) {
      ctx.stepStart('apply', '查找本机外部 ap51-flash 工具并启动裸机 Bootloader 刷写…');
      ctx.setProgress(45);
      const bin = await findExternalAp51Flash(req.ap51FlashPath);
      if (!bin) {
        ctx.stepWarn('apply', '本机未找到外部 ap51-flash 工具');
        return {
          verifiedReachable: false,
          appliedRadioModelLabel: `OpenMesh ${subModel}`,
          fallback: {
            reason:
              '因开源许可证边界（本软件为 Apache-2.0，不内置 GPL 的 ap51-flash 源码），裸机 Bootloader 刷写需先在本机安装 ap51-flash 或指定其路径；若 OM5P 已运行 FRC OpenWrt，取消勾选“裸机 Bootloader 模式”可直接在线升级。',
            adminUrl: 'http://192.168.1.1/',
            parameters: [
              { label: '目标机型', value: subModel },
              { label: '固件文件', value: inspect.fileName },
              { label: 'SHA-256', value: inspect.sha256 },
              { label: '接线提示', value: '网线插靠近 12V 电源口的主网口，启动后再给 OM5P 通电' },
            ],
            nextSteps: [
              'macOS / Linux 安装外部 ap51-flash 后，在“外部工具路径”填入其路径（或在 PATH 中可用）。',
              '或者借用 Windows 运行官方 FRC Radio Configuration Utility 完成一次底层镜像刷写。',
            ],
            diagnostics: ['which ap51-flash: not found'],
          },
        };
      }
      if (!req.interfaceName) {
        ctx.stepError('apply', 'Bootloader 刷写必须指定有线网卡名（如 en7 / eth0）');
        throw new Error('Bootloader 刷写必须先选择一个有线网卡接口');
      }
      ctx.log('warn', `调用本机外部 ${bin}（网卡 ${req.interfaceName}）——请在提示后给 OM5P 断电重插！`);
      await new Promise<void>((resolve, reject) => {
        const child = spawn(bin, [req.interfaceName!, inspect.filePath], { stdio: ['ignore', 'pipe', 'pipe'] });
        const onAbort = () => {
          child.kill('SIGTERM');
          reject(new Error('操作已取消'));
        };
        ctx.signal.addEventListener('abort', onAbort, { once: true });
        child.stdout.on('data', (d: Buffer) => ctx.log('info', d.toString('utf8').trim()));
        child.stderr.on('data', (d: Buffer) => ctx.log('warn', d.toString('utf8').trim()));
        child.on('error', (err) => {
          ctx.signal.removeEventListener('abort', onAbort);
          reject(err);
        });
        child.on('close', (code) => {
          ctx.signal.removeEventListener('abort', onAbort);
          if (code === 0) resolve();
          else reject(new Error(`ap51-flash 退出码 ${String(code)}（macOS/Linux 可能需要 root 原始套接字权限）`));
        });
      });
      ctx.setProgress(90);
      ctx.stepDone('apply', '外部 ap51-flash 执行完成');
      ctx.stepDone('verify', '请等待约 60 秒待 OM5P 完成首次启动');
      return { verifiedReachable: true, appliedRadioModelLabel: `OpenMesh ${subModel}` };
    }

    // A2: 已运行 OpenWrt 的在线固件升级（HTTP sysupgrade 或 SSH/SCP）
    const candidates = req.targetHost?.trim()
      ? [normalizeBaseUrl(req.targetHost)]
      : ['http://192.168.1.1', `http://${subnet.radioIp}`];
    ctx.stepStart('probe', '探测 OM5P 在线升级接口…');
    let detected: DetectedRadioInfo | null = null;
    for (const cand of candidates) {
      detected = await probeOm5pHost(cand, {
        timeoutMs: 2500,
        localAddress: ctx.localIpFor(new URL(cand).hostname),
        signal: ctx.signal,
      });
      if (detected) break;
    }
    if (!detected) {
      ctx.stepError('probe', '未检测到在线 OM5P（192.168.1.1 / 10.TE.AM.1）；裸机/变砖请切到 Bootloader 刷写');
      throw new Error('未检测到在线 OM5P；若设备为出厂原厂固件或变砖状态，请勾选“裸机 Bootloader 刷写”');
    }
    ctx.setDetected(detected);
    if (detected.om5pSubModel && detected.om5pSubModel !== subModel) {
      ctx.stepError('probe', `在线设备为 ${detected.om5pSubModel}，与当前所选 ${subModel} 冲突！`);
      throw new Error(
        `硬性防呆拦截：检测到连接的实际设备为 OpenMesh ${detected.om5pSubModel}，与当前选择的 ${subModel} 不符，已中止固件刷写以防 Bootloader / 射频不兼容变砖！`,
      );
    }
    ctx.stepDone('probe', `${detected.hardwareLabel} @ ${detected.host}`);

    ctx.stepStart('apply', '上传固件镜像并触发 OpenWrt sysupgrade（严禁断电！）…');
    ctx.setProgress(55);
    const localAddr = ctx.localIpFor(new URL(detected.host).hostname);
    const up = await uploadMultipartFile({
      url: `${detected.host}/om5p/sysupgrade`,
      fileFieldName: 'firmware',
      filePath: inspect.filePath,
      fields: { subModel, sha256: inspect.sha256 },
      timeoutMs: 120_000,
      localAddress: localAddr,
      signal: ctx.signal,
      onProgress: (sent, total) => {
        if (total > 0) ctx.setProgress(55 + Math.round((sent / total) * 25));
      },
    });
    if (up.status < 200 || up.status >= 300) {
      ctx.stepError('apply', `在线 sysupgrade 被拒绝（HTTP ${up.status}）`);
      throw new Error(`OM5P 在线固件升级失败（HTTP ${up.status}）：${up.body.slice(0, 180)}`);
    }
    ctx.stepDone('apply', '固件已提交至 OM5P');
    ctx.stepStart('verify', '核验 OM5P 升级后上线…');
    ctx.setProgress(90);
    const after = await probeOm5pHost(detected.host, {
      timeoutMs: 3000,
      localAddress: localAddr,
      signal: ctx.signal,
    });
    if (after) ctx.setDetected(after);
    ctx.stepDone('verify', after ? `已重新上线 · FW ${after.firmwareVersion ?? '?'}` : '已提交，请观察指示灯');
    return {
      verifiedReachable: Boolean(after),
      appliedRadioModelLabel: `OpenMesh ${subModel}`,
    };
  }

  // ---- Branch B: 一键配网（OpenWrt UCI）----
  if (req.wpaKey && req.wpaKey.trim()) {
    const err = validateWpaKey(req.wpaKey.trim(), { minLen: 8, maxLen: 63, label: 'OM5P WPA2 密码' });
    if (err) {
      ctx.stepError('apply', err);
      throw new Error(err);
    }
  }

  const uci = generateOm5pUciScript(req);
  const candidates = req.targetHost?.trim()
    ? [normalizeBaseUrl(req.targetHost)]
    : ['http://192.168.1.1', `http://${subnet.radioIp}`];

  ctx.stepStart('probe', `探测 ${subModel} 管理接口（192.168.1.1 / ${subnet.radioIp}）…`);
  ctx.setProgress(20);
  let detected: DetectedRadioInfo | null = null;
  for (const cand of candidates) {
    const hIp = new URL(cand).hostname;
    detected = await probeOm5pHost(cand, {
      timeoutMs: 2500,
      localAddress: ctx.localIpFor(hIp),
      signal: ctx.signal,
    });
    if (detected) break;
  }

  if (!detected) {
    ctx.stepWarn('probe', '未检测到在线 OM5P，已生成 UCI 配置脚本与接线排障清单');
    return {
      verifiedReachable: false,
      appliedRadioModelLabel: `OpenMesh ${subModel}`,
      fallback: {
        reason:
          '未在 192.168.1.1 或 10.TE.AM.1 检测到 OM5P。请确认：① 12V/2A 供电正常；② 网线插在靠近电源口的主网口；③ 设备已刷 FRC OpenWrt 固件（未刷过 FRC 固件需先走固件升级页）。',
        adminUrl: `http://${subnet.radioIp}/`,
        parameters: [
          { label: '型号', value: subModel },
          { label: '模式', value: mode },
          { label: 'Radio IP', value: subnet.radioIp },
          { label: 'roboRIO 目标 IP', value: subnet.rioIp },
          { label: 'SSID', value: uci.ssid },
          { label: '4 Mbps 限速', value: (req.bandwidthLimit4Mbps ?? true) ? '开启（FRC 规则）' : '关闭' },
        ],
        nextSteps: [
          '插线并通电后点击「自动识别」，若仍无响应可检查本机有线口是否拿到 192.168.1.2。',
          '也可在已连上 OpenWrt SSH 时直接粘贴运行下方生成的 UCI 命令序列。',
        ],
        diagnostics: [`generated UCI (${uci.commands.length} cmds)`],
      },
    };
  }

  ctx.setDetected(detected);
  ctx.stepDone('probe', `${detected.hardwareLabel} @ ${detected.host}`);

  const parsedHost = new URL(detected.host);
  const localAddr = ctx.localIpFor(parsedHost.hostname);

  ctx.stepStart('apply', `正在下发 ${subModel} 配置（队号 ${req.teamNumber} · ${mode} · SSID=${uci.ssid}）…`);
  ctx.setProgress(55);

  let appliedBy = '';
  // 1) 优先 HTTP 配置接口（FRC 定制代理 / 本地 mock）
  try {
    const httpRes = await httpRequest(`${detected.host}/om5p/configure`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subModel,
        teamNumber: req.teamNumber,
        mode,
        ssid: uci.ssid,
        wpaKey: req.wpaKey ?? '',
        bandwidthLimit4Mbps: req.bandwidthLimit4Mbps ?? true,
        radioIp: subnet.radioIp,
        uciCommands: uci.commands,
      }),
      timeoutMs: 8000,
      localAddress: localAddr,
      signal: ctx.signal,
    });
    if (httpRes.status >= 200 && httpRes.status < 300) {
      appliedBy = 'HTTP API';
    }
  } catch {
    /* 降级走 SSH / Telnet */
  }

  // 2) 其次 clean-room SSH（OpenWrt root@host）
  if (!appliedBy && parsedHost.hostname !== '127.0.0.1' && parsedHost.hostname !== 'localhost') {
    const sshUser = (req.sshUser ?? 'root').trim() || 'root';
    if (await tcpProbe(parsedHost.hostname, 22, 1200, localAddr)) {
      try {
        const script = uci.commands.join(' && ');
        const sshArgs = [
          '-o', 'BatchMode=yes',
          '-o', 'StrictHostKeyChecking=no',
          '-o', 'UserKnownHostsFile=/dev/null',
          '-o', 'ConnectTimeout=5',
          ...(localAddr ? ['-b', localAddr] : []),
          `${sshUser}@${parsedHost.hostname}`,
          script,
        ];
        await execFileAsync('ssh', sshArgs, { timeout: 15_000 });
        appliedBy = 'OpenWrt SSH/UCI';
      } catch (e) {
        ctx.log('warn', `SSH 下发未通过：${e instanceof Error ? e.message : String(e)}，尝试 Telnet…`);
      }
    }
  }

  // 3) 再次 clean-room Telnet (TCP 23)
  if (!appliedBy && parsedHost.hostname !== '127.0.0.1' && parsedHost.hostname !== 'localhost') {
    if (await tcpProbe(parsedHost.hostname, 23, 1200, localAddr)) {
      const tel = await runTelnetCommands({
        host: parsedHost.hostname,
        commands: uci.commands,
        localAddress: localAddr,
      });
      if (tel.ok) {
        appliedBy = 'OpenWrt Telnet/UCI';
      }
    }
  }

  if (!appliedBy) {
    ctx.stepWarn('apply', '已连上 OM5P，但 HTTP/SSH/Telnet 均需认证或固件已锁配置口');
    return {
      verifiedReachable: false,
      appliedRadioModelLabel: `OpenMesh ${subModel}`,
      fallback: {
        reason:
          '该 OM5P 固件未开放免密 SSH/Telnet 配置口。若它是传统 FRC 加密闭源配置口固件，可切到「固件升级」页刷新镜像，或借 Windows 官方 FRC Radio Configuration Utility 完成单次配置。',
        adminUrl: `http://${subnet.radioIp}/`,
        parameters: [
          { label: '型号', value: subModel },
          { label: '模式', value: mode },
          { label: '目标 Radio IP', value: subnet.radioIp },
          { label: 'SSID', value: uci.ssid },
        ],
        nextSteps: [
          '如设备开启了 SSH 密码登录，在“高级选项”填入 SSH 用户名或配置公钥后重试。',
          '若仍无法写入，请在 Windows 虚拟机（UTM）直通 USB 网卡运行官方工具。',
        ],
        diagnostics: ['http /om5p/configure, ssh:22, telnet:23 均未写入成功'],
      },
    };
  }

  ctx.log('success', `已通过 ${appliedBy} 写入 ${subModel} 配置（IP=${subnet.radioIp}，SSID=${uci.ssid}）`);
  ctx.stepDone('apply', `已写入（${appliedBy}）`);

  ctx.stepStart('verify', `核验 ${subModel} 新配置生效…`);
  ctx.setProgress(85);
  const verifyUrl = req.targetHost?.trim() ? normalizeBaseUrl(req.targetHost) : `http://${subnet.radioIp}`;
  const verified = await probeOm5pHost(verifyUrl, {
    timeoutMs: 3000,
    localAddress: ctx.localIpFor(new URL(verifyUrl).hostname),
    signal: ctx.signal,
  });
  if (verified) ctx.setDetected(verified);
  ctx.setProgress(95);
  ctx.stepDone(
    'verify',
    verified
      ? `核验通过 · ${verified.host} · 队号 ${verified.currentTeam ?? req.teamNumber}`
      : `配置已写入 ${subnet.radioIp}，请确认网线连接并验证连通`,
  );

  return {
    verifiedReachable: Boolean(verified),
    appliedRadioModelLabel: `OpenMesh ${subModel}`,
  };
}
