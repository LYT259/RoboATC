/**
 * networkMath — 队号网段换算、Cudy 参数推导、roboRIO MAC 识别、固件 SHA-256 与型号防呆、日志脱敏。
 *
 * 所有承重数值（IPv4 八位组、WPA 密码长度、SHA-256、V1/V2 型号核对）均由显式数学与确定性规则计算。
 */
import { createHash } from 'node:crypto';
import { createReadStream, statSync } from 'node:fs';
import { basename } from 'node:path';
import type {
  FirmwareInspection,
  Om5pSubModel,
  RadioModelId,
  TeamSubnet,
} from './types.ts';

/** National Instruments (roboRIO 1.0 / 2.0) IEEE OUI 前缀（实机验证：00:80:2F:17:AC:C7） */
export const NI_ROBORIO_OUIS: readonly string[] = ['00:80:2F'];

/**
 * FRC 队号 → 10.TE.AM.x 子网换算。
 * - 支持 1–5 位队号，上限 25499（因 IPv4 第二八位组 hi = floor(team/100) 不得超过 254）。
 * - 4 位例：1023  → 10.10.23.1（Radio）/ 10.10.23.2（roboRIO）
 * - 5 位例：12288 → 10.122.88.1（Radio）/ 10.122.88.2（roboRIO）（对应 Cudy 教程评论规则）
 * - 3 位例：254   → 10.2.54.1 / 10.2.54.2
 */
export function teamToSubnet(team: number): TeamSubnet {
  if (!Number.isInteger(team) || team < 1 || team > 25499) {
    throw new Error(
      `无效队号 ${String(team)}：FRC 10.TE.AM.x 网段要求队号为 1–25499 的整数（5 位队号前三位不超过 254）`,
    );
  }
  const hi = Math.floor(team / 100);
  const lo = team % 100;
  return {
    team,
    hi,
    lo,
    radioIp: `10.${hi}.${lo}.1`,
    rioIp: `10.${hi}.${lo}.2`,
    hostAliasIp: `10.${hi}.${lo}.5`,
    netmask: '255.255.255.0',
    cidr: `10.${hi}.${lo}.0/24`,
  };
}

/**
 * 按《Cudy路由配置》教程推导默认管理员/Wi-Fi 密码：
 * 队号重复两遍（如 1023 → 10231023，12288 → 1228812288）。
 * 若队号 ≤3 位导致重复两遍不足 8 位（WPA2 最低要求），提供补零建议（如 254 → 02540254）。
 */
export function cudyDefaultCredentials(team: number, groupPrefix = 'GL2C'): {
  adminPassword: string;
  wifiPassword: string;
  ssid5g: string;
  wpaShortWarning: boolean;
} {
  const s = String(team);
  const repeated = `${s}${s}`;
  const padded = s.length < 4 ? s.padStart(4, '0').repeat(2) : repeated;
  const cleanGroup = groupPrefix.trim().replace(/[^a-zA-Z0-9_-]/g, '');
  const ssid5g = cleanGroup ? `${cleanGroup}-${s}` : `FRC-${s}`;
  return {
    adminPassword: repeated,
    wifiPassword: repeated.length >= 8 ? repeated : padded,
    ssid5g,
    wpaShortWarning: repeated.length < 8,
  };
}

/** 规范化 MAC 地址为大写冒号格式 AA:BB:CC:DD:EE:FF；非法返回 null */
export function normalizeMac(raw: string): string | null {
  const cleaned = raw.trim().replace(/-/g, ':').toUpperCase();
  if (!/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(cleaned)) return null;
  return cleaned;
}

/** 判断 MAC 地址是否属于 National Instruments roboRIO（00:80:2F）或主机名含 roboRIO */
export function isRoboRioDevice(mac: string, hostname?: string): boolean {
  const norm = normalizeMac(mac);
  if (norm && NI_ROBORIO_OUIS.some((oui) => norm.startsWith(`${oui}:`))) {
    return true;
  }
  if (hostname && /roborio/i.test(hostname)) {
    return true;
  }
  return false;
}

/** 校验合法 WPA2/WPA3-SAE 密钥长度 */
export function validateWpaKey(
  key: string,
  opts: { minLen?: number; maxLen?: number; label?: string } = {},
): string | null {
  const minLen = opts.minLen ?? 8;
  const maxLen = opts.maxLen ?? 63;
  const label = opts.label ?? 'Wi-Fi 密码';
  if (key.length < minLen || key.length > maxLen) {
    return `${label}长度需在 ${minLen}–${maxLen} 字符之间（当前 ${key.length} 位）`;
  }
  if (/[\r\n\0]/.test(key)) {
    return `${label}不得包含换行或控制字符`;
  }
  return null;
}

/** 校验安全私网 IPv4（允许 10.x.y.z / 192.168.x.y / 172.16-31.x.y，拒绝非法输入防注入） */
export function isSafePrivateIpv4(ip: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip.trim());
  if (!m) return false;
  const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return false;
  const [a, b] = octets as [number, number, number, number];
  if (a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  return false;
}

/** 判断两个 IPv4 是否同属一个 /24 网段 */
export function sameSlash24(ipA: string, ipB: string): boolean {
  const a = ipA.trim().split('.');
  const b = ipB.trim().split('.');
  if (a.length !== 4 || b.length !== 4) return false;
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

/** 校验系统网卡名安全白名单（仅允许常见内核网卡名字符，严防命令注入） */
export function isSafeInterfaceName(name: string): boolean {
  return /^[a-zA-Z0-9_.-]{2,24}$/.test(name) && !name.startsWith('-');
}

/** 识别固件文件名所属 Radio 型号（用于 VH-109/V2 全球与 CN 版、OM5P-AN/AC/AC-v2、Cudy 防误刷检查） */
export function detectFirmwareTargetFromFilename(fileName: string): {
  model: RadioModelId | null;
  subModel: Om5pSubModel | null;
  /** 若固件为通用 WCP V2 合并镜像（未限定 2212/Global 或 2806/CN），可兼容 wcp-v2 与 wcp-v2-cn */
  unifiedWcpV2?: boolean;
} {
  const lower = fileName.toLowerCase();
  // 1) 优先区分 WCP V2 中国区版 (WCP-2806 / CN / China)
  if (
    /wcp[-_]?2806|(radio[-_]?v2|vh[-_]?109[-_]?v2|vivid[-_]?v2|wcp[-_]?v2).*(?:^|[^a-z0-9])(cn|china)(?:[^a-z0-9]|$)|(?:^|[^a-z0-9])(cn|china)(?:[^a-z0-9]|$).*(radio[-_]?v2|wcp[-_]?v2)/.test(
      lower,
    )
  ) {
    return { model: 'wcp-v2-cn', subModel: null };
  }
  // 2) WCP V2 明确全球/国际版 (WCP-2212 / Global / INTL / ROW / US)
  if (
    /wcp[-_]?2212|(radio[-_]?v2|wcp[-_]?v2).*(?:^|[^a-z0-9])(global|intl|row|us)(?:[^a-z0-9]|$)/.test(
      lower,
    )
  ) {
    return { model: 'wcp-v2', subModel: null };
  }
  // 3) 通用 WCP V2 镜像（未区分 CN/Global，如 Radio_V2_2.3.0.img.enc）——兼容 wcp-v2 与 wcp-v2-cn，但硬拦 VH-109
  if (/radio[-_]?v2|wcp[-_]?v2|vh[-_]?109[-_]?v2|vivid[-_]?v2|\bv2\b.*(radio|vh109|vivid)/.test(lower)) {
    return { model: 'wcp-v2', subModel: null, unifiedWcpV2: true };
  }
  if (/vh[-_]?109|vh109|vivid/.test(lower)) {
    return { model: 'vh109', subModel: null };
  }
  // 4) OM5P-AC v2（签名 U-Boot，须早于普通 om5p-ac 匹配）
  if (/om5p[-_]?ac[-_]?v2|om5pacv2/.test(lower)) {
    return { model: 'om5p', subModel: 'OM5P-AC-v2' };
  }
  if (/om5p[-_]?ac/.test(lower)) {
    return { model: 'om5p', subModel: 'OM5P-AC' };
  }
  if (/om5p[-_]?an|om5p/.test(lower)) {
    return { model: 'om5p', subModel: /om5p[-_]?an/.test(lower) ? 'OM5P-AN' : null };
  }
  if (/tr1200|cudy[-_]?ac1200|cudy/.test(lower)) {
    return { model: 'cudy-tr1200', subModel: null };
  }
  return { model: null, subModel: null };
}

/** 流式计算本地固件文件 SHA-256 */
export function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/** 规范化并校验 64 位 hex SHA-256 字符串 */
export function normalizeSha256(raw: string | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().toLowerCase().replace(/^sha256[:\s]+/, '');
  if (!cleaned) return null;
  return /^[0-9a-f]{64}$/.test(cleaned) ? cleaned : null;
}

/**
 * 本地固件文件预检（刷写前硬门禁）：
 *  1. 检查文件存在性与体积（拒 0 字节或 >128 MB 异常大文件）；
 *  2. 校验扩展名与目标机型匹配（VH-109 / WCP V2 应为 .img.enc；OM5P / Cudy 应为 .bin）；
 *  3. 计算 SHA-256 并与期望校验和比对；
 *  4. 严格执行型号防呆：严禁把 VH-109 V1 固件刷进 WCP V2，或把 WCP V2 固件刷进 VH-109，或混刷 OM5P-AN/AC！
 */
export async function inspectFirmwareFile(params: {
  filePath: string;
  targetModel: RadioModelId;
  targetOm5pSubModel?: Om5pSubModel;
  expectedSha256?: string;
}): Promise<FirmwareInspection> {
  const { filePath, targetModel, targetOm5pSubModel, expectedSha256 } = params;
  const fileName = basename(filePath);
  const errors: string[] = [];
  const warnings: string[] = [];

  let sizeBytes = 0;
  try {
    const st = statSync(filePath);
    if (!st.isFile()) {
      errors.push(`路径不是常规文件：${fileName}`);
    } else {
      sizeBytes = st.size;
    }
  } catch {
    errors.push(`找不到固件文件：${filePath}`);
  }

  if (errors.length > 0) {
    return {
      filePath,
      fileName,
      sizeBytes: 0,
      sha256: '',
      expectedSha256Match: null,
      detectedModel: null,
      detectedSubModel: null,
      modelCompatible: false,
      warnings,
      errors,
    };
  }

  if (sizeBytes === 0) {
    errors.push('固件文件为 0 字节，禁止刷写');
  } else if (sizeBytes > 128 * 1024 * 1024) {
    errors.push(`固件体积过大（${(sizeBytes / (1024 * 1024)).toFixed(1)} MB > 128 MB），请确认未选错文件`);
  }

  const lower = fileName.toLowerCase();
  const isVividTarget =
    targetModel === 'vh109' || targetModel === 'wcp-v2' || targetModel === 'wcp-v2-cn';
  if (isVividTarget && !lower.endsWith('.img.enc')) {
    errors.push(`Vivid-Hosting / WCP V2 固件应为 .img.enc 加密镜像（当前文件：${fileName}）`);
  }
  if ((targetModel === 'om5p' || targetModel === 'cudy-tr1200') && !lower.endsWith('.bin')) {
    errors.push(`OM5P / Cudy 固件应为 .bin 镜像（当前文件：${fileName}）`);
  }

  const sha256 = await computeFileSha256(filePath);
  let expectedSha256Match: boolean | null = null;
  if (expectedSha256 && expectedSha256.trim().length > 0) {
    const normExpected = normalizeSha256(expectedSha256);
    if (!normExpected) {
      errors.push('期望 SHA-256 格式无效（应为 64 位十六进制字符串）');
      expectedSha256Match = false;
    } else {
      expectedSha256Match = normExpected === sha256;
      if (!expectedSha256Match) {
        errors.push(`SHA-256 校验不匹配！文件实算 ${sha256.slice(0, 16)}…，期望 ${normExpected.slice(0, 16)}…`);
      }
    }
  } else if (isVividTarget) {
    warnings.push('未填写官方页面 SHA-256，已自动计算文件哈希并将随表单提交校验');
  }

  const detected = detectFirmwareTargetFromFilename(fileName);
  let modelCompatible = true;
  const isUnifiedV2Match =
    Boolean(detected.unifiedWcpV2) && (targetModel === 'wcp-v2' || targetModel === 'wcp-v2-cn');
  if (detected.model && detected.model !== targetModel && !isUnifiedV2Match) {
    modelCompatible = false;
    errors.push(
      `固件型号不匹配！文件名识别为 ${detected.model}，但当前选中设备为 ${targetModel}——严禁混刷（会变砖或破坏区域法规锁）`,
    );
  } else if (!detected.model) {
    warnings.push(`无法从文件名「${fileName}」自动确认具体硬件型号，请人工复核后再刷写`);
  } else if (isUnifiedV2Match && targetModel === 'wcp-v2-cn') {
    warnings.push('检测到通用 V2 固件包：将沿用 WCP-2806 硬件内置的中国区法规限制（默认禁用 6 GHz）');
  }

  if (
    targetModel === 'om5p' &&
    targetOm5pSubModel &&
    detected.subModel &&
    detected.subModel !== targetOm5pSubModel
  ) {
    modelCompatible = false;
    errors.push(
      `OM5P 子型号不匹配！文件名识别为 ${detected.subModel}，但当前选择了 ${targetOm5pSubModel}`,
    );
  }

  return {
    filePath,
    fileName,
    sizeBytes,
    sha256,
    expectedSha256Match,
    detectedModel: detected.model,
    detectedSubModel: detected.subModel,
    modelCompatible: modelCompatible && errors.length === 0,
    warnings,
    errors,
  };
}

/** 脱敏日志与诊断文本中的所有密码/密钥（绝不把 Wi-Fi 密钥或管理员密码落进明文日志） */
export function redactSecrets(text: string, secrets: readonly (string | undefined)[]): string {
  let out = text;
  for (const s of secrets) {
    if (!s || s.length < 3) continue;
    out = out.split(s).join('***');
  }
  return out;
}

/** 规范化目标主机地址（支持 bare IP/hostname 或带端口的 http://127.0.0.1:xxxx） */
export function normalizeBaseUrl(hostOrUrl: string): string {
  const trimmed = hostOrUrl.trim().replace(/\/+$/, '');
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `http://${trimmed}`;
}
