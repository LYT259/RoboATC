/**
 * @roboatc/radio-flasher — 四款 FRC / 演出机器人 Radio 统一类型契约（ADR-0032）
 *
 * 支持机型：
 *  1. om5p        — OpenMesh OM5P-AN / OM5P-AC（白色老款 FRC Radio）
 *  2. vh109       — Vivid-Hosting VH-109（黑色新款 Wi-Fi 6E Radio, V1 / V1.5）
 *  3. wcp-v2      — WestCoast Products Robot Radio V2（WCP-2212 / Vivid Technologies V2）
 *  4. cudy-tr1200 — Cudy AC1200 便携式双频路由器（型号 TR1200，橙红色机身）
 *
 * 许可证边界：全包仅使用 Node 原生模块，零 GPL/AGPL 代码，Apache-2.0。
 */

export type RadioModelId = 'om5p' | 'vh109' | 'wcp-v2' | 'cudy-tr1200';

export type RadioOperation = 'configure' | 'firmware';

export type VividMode = 'TEAM_ROBOT_RADIO' | 'TEAM_ACCESS_POINT' | 'NO_BRIDGE';
export type Om5pSubModel = 'OM5P-AN' | 'OM5P-AC';
export type Om5pMode = 'ap24' | 'ap5' | 'bridge';
export type CudyMode = 'wireless_router';

export interface TeamSubnet {
  team: number;
  hi: number;
  lo: number;
  /** 路由器 / Radio 管理 IP：10.TE.AM.1（5 位队号按前三位+后两位，如 12288 → 10.122.88.1） */
  radioIp: string;
  /** roboRIO 固定 IP：10.TE.AM.2 */
  rioIp: string;
  /** 本机临时有线别名 IP：10.TE.AM.5（避开 .1/.2/.3/.4 常用设备） */
  hostAliasIp: string;
  netmask: string;
  cidr: string;
}

export interface NetworkInterfaceInfo {
  name: string;
  hardwarePort: string;
  kind: 'wired' | 'wifi' | 'virtual' | 'loopback' | 'other';
  /** 是否允许自动挂载临时 IP 别名（Wi-Fi / loopback / utun 一律禁止） */
  aliasAllowed: boolean;
  mac: string;
  ipv4: string[];
  up: boolean;
}

export interface DetectedRadioInfo {
  model: RadioModelId;
  host: string;
  confidence: 'verified' | 'heuristic';
  hardwareLabel: string;
  firmwareVersion?: string;
  currentTeam?: number;
  currentMode?: string;
  ssid?: string;
  radioIp?: string;
  /** 发现的相连 roboRIO（如 Cudy DHCP/ARP 列表中 OUI 00:80:2F 设备） */
  discoveredRio?: {
    mac: string;
    ip: string;
    hostname?: string;
  };
  rawStatus?: Record<string, unknown>;
}

export interface FirmwareInspection {
  filePath: string;
  fileName: string;
  sizeBytes: number;
  sha256: string;
  expectedSha256Match: boolean | null;
  detectedModel: RadioModelId | null;
  detectedSubModel?: Om5pSubModel | null;
  modelCompatible: boolean;
  warnings: string[];
  errors: string[];
}

export interface BaseFlashRequest {
  model: RadioModelId;
  operation: RadioOperation;
  teamNumber: number;
  /** 目标有线网卡名（如 en7 / eth0）；为空时不自动改网卡 */
  interfaceName?: string;
  /** 是否自动临时挂载/清理有线口同网段 IP 别名（不动 Wi-Fi） */
  autoManageAlias?: boolean;
  /** 可选覆盖目标设备主机/URL（例如自定义 IP 或本地 mock 端口 `http://127.0.0.1:xxxxx`） */
  targetHost?: string;
  /** 固件升级参数（operation === 'firmware' 时必填） */
  firmwarePath?: string;
  expectedSha256?: string;
  /** 仅在明确确认跳过未知型号文件名检测时允许（绝不允许覆盖明确的 V1/V2 冲突） */
  allowUnknownFirmwareName?: boolean;
}

export interface VividFlashRequest extends BaseFlashRequest {
  model: 'vh109' | 'wcp-v2';
  vividMode?: VividMode;
  /** 6 GHz WPA3-SAE 密钥（8–16 字符；TEAM_ROBOT_RADIO / TEAM_ACCESS_POINT 必填） */
  wpaKey6?: string;
  /** 2.4 GHz 辅助热点 WPA 密钥（8–16 字符，可选） */
  wpaKey24?: string;
  enable24Ghz?: boolean;
  /** 6 GHz 信道（仅 TEAM_ACCESS_POINT 使用，如 5 / 21 / 37 / 53 / 69） */
  channel?: number;
}

export interface Om5pFlashRequest extends BaseFlashRequest {
  model: 'om5p';
  subModel?: Om5pSubModel;
  om5pMode?: Om5pMode;
  wpaKey?: string;
  /** Bridge 模式下连接的目标场边 AP SSID（可选） */
  bridgeSsid?: string;
  /** 是否启用 FRC 4 Mbps 无线限速（默认 true） */
  bandwidthLimit4Mbps?: boolean;
  /** OpenWrt SSH/Telnet 凭据（默认 root / 空密码） */
  sshUser?: string;
  sshPassword?: string;
  /** 裸机 Bootloader 刷写：可选指定用户本机已安装的外部 ap51-flash 路径（绝不内置 GPL 源码） */
  useExternalAp51Flash?: boolean;
  ap51FlashPath?: string;
}

export interface CudyFlashRequest extends BaseFlashRequest {
  model: 'cudy-tr1200';
  cudyMode?: CudyMode;
  /** SSID 组别前缀（如 GL2C → 5G SSID 为 GL2C-1023；可留空） */
  groupPrefix?: string;
  /** 自定义 5G SSID（若留空则自动按 groupPrefix-team 生成） */
  ssid5g?: string;
  /** 管理员新密码（默认队号重复两遍，如 10231023） */
  adminPassword?: string;
  /** 当前路由器管理员密码（已初始化过的路由器需填；首次出厂留空） */
  currentAdminPassword?: string;
  /** 5G Wi-Fi 密码（默认与管理员密码相同；WPA2 要求 ≥8 位） */
  wifiPassword?: string;
  /** 是否关闭路由器自动更新（按教程建议默认 true） */
  disableAutoUpdate?: boolean;
  /** roboRIO MAC 地址（'auto' 或留空则自动按 NI OUI 00:80:2F 识别） */
  roboRioMac?: string;
  /** 绑定后若 10.TE.AM.2 未生效，是否自动关闭再重开 DHCP 服务器（教程评论 #2，默认 true） */
  autoDhcpBounce?: boolean;
  /** 重定向后的新网段主机覆盖（仅本地 mock 测试或自定义端口使用） */
  postLanTargetHost?: string;
}

export type RadioFlashRequest =
  | VividFlashRequest
  | Om5pFlashRequest
  | CudyFlashRequest;

export type StepStatus = 'pending' | 'running' | 'done' | 'warn' | 'error' | 'skipped';

export interface JobStep {
  id: string;
  label: string;
  status: StepStatus;
  detail?: string;
  startedAtMs?: number;
  finishedAtMs?: number;
}

export interface JobLogEntry {
  ts: number;
  level: 'info' | 'warn' | 'error' | 'success';
  message: string;
}

export interface AssistedFallbackInfo {
  reason: string;
  adminUrl: string;
  parameters: Array<{ label: string; value: string; sensitive?: boolean }>;
  nextSteps: string[];
  diagnostics: string[];
}

export type JobState = 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface RadioFlashJob {
  id: string;
  model: RadioModelId;
  operation: RadioOperation;
  teamNumber: number;
  state: JobState;
  startedAtMs: number;
  finishedAtMs?: number;
  progressPct: number;
  steps: JobStep[];
  logs: JobLogEntry[];
  detected?: DetectedRadioInfo;
  computedSubnet: TeamSubnet;
  verifiedReachable?: boolean;
  verifiedRioIp?: string;
  verifiedRioMac?: string;
  appliedRadioModelLabel?: string;
  fallback?: AssistedFallbackInfo;
  error?: string;
}

export interface RadioModelCatalogEntry {
  id: RadioModelId;
  name: string;
  shortName: string;
  colorTag: 'white' | 'black' | 'black-orange' | 'orange';
  defaultIps: string[];
  tempHostAliasIp: string;
  firmwareExtensions: string[];
  supportsAutoConfig: boolean;
  supportsFirmwareUpgrade: boolean;
  realHardwareStatus: 'protocol-verified' | 'pending-real-capture';
}

export const RADIO_CATALOG: readonly RadioModelCatalogEntry[] = [
  {
    id: 'om5p',
    name: 'OpenMesh OM5P (OM5P-AN / OM5P-AC)',
    shortName: 'OM5P',
    colorTag: 'white',
    defaultIps: ['192.168.1.1'],
    tempHostAliasIp: '192.168.1.2',
    firmwareExtensions: ['.bin'],
    supportsAutoConfig: true,
    supportsFirmwareUpgrade: true,
    realHardwareStatus: 'pending-real-capture',
  },
  {
    id: 'vh109',
    name: 'Vivid-Hosting VH-109',
    shortName: 'VH-109',
    colorTag: 'black',
    defaultIps: ['192.168.69.1', 'radio.local', '10.0.1.1'],
    tempHostAliasIp: '192.168.69.2',
    firmwareExtensions: ['.img.enc'],
    supportsAutoConfig: true,
    supportsFirmwareUpgrade: true,
    realHardwareStatus: 'protocol-verified',
  },
  {
    id: 'wcp-v2',
    name: 'WCP Robot Radio V2 (WCP-2212)',
    shortName: 'WCP V2',
    colorTag: 'black-orange',
    defaultIps: ['192.168.69.1', 'radio.local', '10.0.1.1'],
    tempHostAliasIp: '192.168.69.2',
    firmwareExtensions: ['.img.enc'],
    supportsAutoConfig: true,
    supportsFirmwareUpgrade: true,
    realHardwareStatus: 'protocol-verified',
  },
  {
    id: 'cudy-tr1200',
    name: 'Cudy AC1200 (TR1200)',
    shortName: 'Cudy TR1200',
    colorTag: 'orange',
    defaultIps: ['192.168.10.1'],
    tempHostAliasIp: '192.168.10.2',
    firmwareExtensions: ['.bin'],
    supportsAutoConfig: true,
    supportsFirmwareUpgrade: true,
    realHardwareStatus: 'pending-real-capture',
  },
] as const;

export const VIVID_6GHZ_CHANNELS: readonly number[] = [
  5, 21, 37, 53, 69, 85, 101, 117, 133, 149, 165, 181, 197, 213,
];
