/**
 * netAlias — 本机网卡探测与临时有线口 IP 别名自动托管。
 *
 * 安全铁律：
 *  1. 绝不触碰 Wi-Fi（macOS Wi-Fi / AirPort、Linux wlan* / wlp*），绝不关闭无线网卡（AGENTS.md）；
 *  2. 绝不触碰 loopback（lo*）与 VPN/TUN（utun* / tun* / tap* / wg*）；
 *  3. 网卡名与私网 IPv4 严格白名单校验后才经数组参数调用系统工具，严防命令注入；
 *  4. 所有已挂别名登记到内存表，任务结束/失败/取消及进程 SIGTERM/SIGINT 时尽力自动清理；
 *  5. 若本机网卡已有目标 /24 网段 IP，直接复用，**零管理员弹窗**。
 */
import { execFile, execFileSync } from 'node:child_process';
import os from 'node:os';
import { promisify } from 'node:util';
import { isSafeInterfaceName, isSafePrivateIpv4, sameSlash24 } from './networkMath.ts';
import type { NetworkInterfaceInfo } from './types.ts';

const execFileAsync = promisify(execFile);

export interface ActiveAlias {
  interfaceName: string;
  ip: string;
  netmask: string;
  addedByUs: boolean;
}

/** 进程级登记：意外退出时统一尽力清理 */
const processAliases = new Map<string, ActiveAlias>();

function aliasKey(iface: string, ip: string): string {
  return `${iface}@${ip}`;
}

/** 解析 macOS `networksetup -listallhardwareports` 输出：device -> Hardware Port 名称 */
export function parseMacHardwarePorts(stdout: string): Map<string, string> {
  const map = new Map<string, string>();
  let currentPort = '';
  for (const raw of stdout.split('\n')) {
    const line = raw.trim();
    const portMatch = /^Hardware Port:\s*(.+)$/.exec(line);
    if (portMatch) {
      currentPort = portMatch[1]!.trim();
      continue;
    }
    const devMatch = /^Device:\s*(\S+)$/.exec(line);
    if (devMatch && currentPort) {
      map.set(devMatch[1]!.trim(), currentPort);
      currentPort = '';
    }
  }
  return map;
}

export function classifyInterfaceKind(
  name: string,
  hardwarePort: string,
  isInternal: boolean,
): NetworkInterfaceInfo['kind'] {
  if (isInternal || /^lo\d*$/i.test(name)) return 'loopback';
  const lowPort = hardwarePort.toLowerCase();
  const lowName = name.toLowerCase();
  if (
    /wi-?fi|airport|wireless|wlan/i.test(lowPort) ||
    /^(wl|wlan|wlp|ath|ra)/i.test(lowName)
  ) {
    return 'wifi';
  }
  if (
    /^(utun|tun|tap|wg|bridge|awdl|llw|anpi|ap|p2p|gif|stf|veth|docker|br-|virbr|tailscale)/i.test(
      lowName,
    ) ||
    /vpn|tailscale|thunderbolt bridge/i.test(lowPort)
  ) {
    return 'virtual';
  }
  if (
    /ethernet|lan|usb.*10\/100|usb.*gigabit|belkin|ugreen|realtek|asix|ax88|thunderbolt/i.test(
      lowPort,
    ) ||
    /^(eth|enp|eno|ens|usb)/i.test(lowName)
  ) {
    return 'wired';
  }
  // macOS 非 Wi-Fi 的 en*（且硬件口名称非空）通常为 USB/雷电有线网卡
  if (process.platform === 'darwin' && /^en\d+$/.test(lowName) && hardwarePort) {
    return 'wired';
  }
  return 'other';
}

/** 列出本机网络接口，明确标注哪些允许自动挂载临时 IP 别名 */
export function listNetworkInterfaces(): NetworkInterfaceInfo[] {
  const portMap = new Map<string, string>();
  if (process.platform === 'darwin') {
    try {
      const out = execFileSync('networksetup', ['-listallhardwareports'], {
        encoding: 'utf8',
        timeout: 3000,
      });
      for (const [dev, port] of parseMacHardwarePorts(out)) {
        portMap.set(dev, port);
      }
    } catch {
      /* 降级仅用 os.networkInterfaces() */
    }
  }

  const raw = os.networkInterfaces();
  const seen = new Set<string>();
  const out: NetworkInterfaceInfo[] = [];

  for (const [name, addrs] of Object.entries(raw)) {
    if (!addrs || addrs.length === 0) continue;
    seen.add(name);
    const isInternal = addrs.every((a) => a.internal);
    const ipv4 = addrs
      .filter((a) => a.family === 'IPv4' && !a.internal)
      .map((a) => a.address);
    const mac = addrs.find((a) => a.mac && a.mac !== '00:00:00:00:00:00')?.mac.toUpperCase() ?? '';
    const hardwarePort = portMap.get(name) ?? name;
    const kind = classifyInterfaceKind(name, hardwarePort, isInternal);
    if (kind === 'loopback' || kind === 'virtual') continue;
    out.push({
      name,
      hardwarePort,
      kind,
      aliasAllowed: kind === 'wired',
      mac,
      ipv4,
      up: ipv4.length > 0 || mac.length > 0,
    });
  }

  // macOS 上插入但尚未拿 IP 的有线网口可能未出现在 os.networkInterfaces()，从 hardwareports 补齐
  for (const [dev, port] of portMap) {
    if (seen.has(dev)) continue;
    const kind = classifyInterfaceKind(dev, port, false);
    if (kind !== 'wired') continue;
    out.push({
      name: dev,
      hardwarePort: port,
      kind,
      aliasAllowed: true,
      mac: '',
      ipv4: [],
      up: false,
    });
  }

  // 有线网卡优先，其余按设备名排序
  return out.sort((a, b) => {
    if (a.aliasAllowed !== b.aliasAllowed) return a.aliasAllowed ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

/** 检查本机是否已有任意非 loopback 网卡处于目标 /24 网段（若有，返回该本机 IP，无需提权加别名） */
export function findExistingLocalIpInSubnet(
  targetIp: string,
  preferredInterface?: string,
): { interfaceName: string; ip: string } | null {
  const ifaces = listNetworkInterfaces();
  const ordered = preferredInterface
    ? [
        ...ifaces.filter((i) => i.name === preferredInterface),
        ...ifaces.filter((i) => i.name !== preferredInterface),
      ]
    : ifaces;
  for (const iface of ordered) {
    for (const ip of iface.ipv4) {
      if (sameSlash24(ip, targetIp)) {
        return { interfaceName: iface.name, ip };
      }
    }
  }
  return null;
}

/** 校验接口确实允许挂载临时别名（硬拦 Wi-Fi / loopback / utun / 非法名） */
export function assertAliasAllowed(interfaceName: string, aliasIp: string): void {
  if (!isSafeInterfaceName(interfaceName)) {
    throw new Error(`非法网卡名称：${interfaceName}`);
  }
  if (!isSafePrivateIpv4(aliasIp)) {
    throw new Error(`非法私网别名 IP：${aliasIp}`);
  }
  const ifaces = listNetworkInterfaces();
  const found = ifaces.find((i) => i.name === interfaceName);
  if (found && !found.aliasAllowed) {
    throw new Error(
      `拒绝修改非有线网卡 ${interfaceName}（${found.hardwarePort} / ${found.kind}）：为保护联网与系统安全，仅允许对有线/USB 网卡挂载临时 IP 别名`,
    );
  }
}

export interface AliasCommandRunner {
  addAlias(iface: string, ip: string, netmask: string): Promise<void>;
  removeAlias(iface: string, ip: string): Promise<void>;
}

/** 默认系统提权命令执行器（macOS osascript 单次弹窗 / Linux pkexec） */
export const systemAliasRunner: AliasCommandRunner = {
  async addAlias(iface: string, ip: string, netmask: string): Promise<void> {
    if (process.platform === 'darwin') {
      const shellCmd = `ifconfig ${iface} alias ${ip} ${netmask} up`;
      const script = `do shell script "${shellCmd}" with administrator privileges with prompt "RoboATC 需要临时为有线网卡 ${iface} 添加同网段 IP (${ip}) 以便一键刷写 Radio，完成后将自动清理。"`;
      await execFileAsync('osascript', ['-e', script], { timeout: 60_000 });
      return;
    }
    if (process.platform === 'linux') {
      await execFileAsync('pkexec', ['ip', 'addr', 'replace', `${ip}/24`, 'dev', iface], {
        timeout: 60_000,
      });
      return;
    }
    throw new Error(`当前平台 (${process.platform}) 暂不支持自动挂载临时网卡别名，请手动配置静态 IP ${ip}/24`);
  },

  async removeAlias(iface: string, ip: string): Promise<void> {
    if (process.platform === 'darwin') {
      const shellCmd = `ifconfig ${iface} -alias ${ip}`;
      const script = `do shell script "${shellCmd}" with administrator privileges with prompt "RoboATC 刷写完成，正在清理有线网卡 ${iface} 上的临时 IP (${ip})。"`;
      await execFileAsync('osascript', ['-e', script], { timeout: 45_000 });
      return;
    }
    if (process.platform === 'linux') {
      await execFileAsync('pkexec', ['ip', 'addr', 'del', `${ip}/24`, 'dev', iface], {
        timeout: 45_000,
      });
      return;
    }
  },
};

/**
 * 批量一次性为有线网口挂载一组临时别名（如 Cudy 需同时准备 192.168.10.2 与 10.TE.AM.5，
 * 在 macOS 上合并为**单次**管理员授权弹窗，极大减少打扰！）。
 */
export async function ensureTemporaryAliases(params: {
  interfaceName?: string;
  desiredIps: string[];
  autoManageAlias: boolean;
  runner?: AliasCommandRunner;
  onLog?: (msg: string) => void;
}): Promise<{
  aliases: ActiveAlias[];
  localIpFor: (targetIp: string) => string | undefined;
  cleanup: () => Promise<void>;
}> {
  const { interfaceName, desiredIps, autoManageAlias, onLog } = params;
  const runner = params.runner ?? systemAliasRunner;
  const resolved = new Map<string, string>();
  const toAdd: string[] = [];

  for (const desired of desiredIps) {
    const existing = findExistingLocalIpInSubnet(desired, interfaceName);
    if (existing) {
      resolved.set(desired, existing.ip);
      onLog?.(`检测到网卡 ${existing.interfaceName} 已有同网段 IP ${existing.ip}，免提权直连`);
      continue;
    }
    if (autoManageAlias && interfaceName) {
      assertAliasAllowed(interfaceName, desired);
      toAdd.push(desired);
    }
  }

  const added: ActiveAlias[] = [];
  if (toAdd.length > 0 && interfaceName) {
    if (process.platform === 'darwin' && runner === systemAliasRunner && toAdd.length > 1) {
      // macOS 合并单次 osascript 授权弹窗，只弹一次密码框
      const cmds = toAdd.map((ip) => `ifconfig ${interfaceName} alias ${ip} 255.255.255.0 up`).join(' && ');
      const script = `do shell script "${cmds}" with administrator privileges with prompt "RoboATC 需要临时为有线网卡 ${interfaceName} 挂载同网段 IP (${toAdd.join(', ')}) 以便一键刷写 Radio，完成后将自动清理。"`;
      await execFileAsync('osascript', ['-e', script], { timeout: 60_000 });
      for (const ip of toAdd) {
        const entry: ActiveAlias = { interfaceName, ip, netmask: '255.255.255.0', addedByUs: true };
        added.push(entry);
        processAliases.set(aliasKey(interfaceName, ip), entry);
        resolved.set(ip, ip);
      }
      onLog?.(`已为有线口 ${interfaceName} 挂载临时别名：${toAdd.join(', ')}`);
    } else {
      for (const ip of toAdd) {
        await runner.addAlias(interfaceName, ip, '255.255.255.0');
        const entry: ActiveAlias = { interfaceName, ip, netmask: '255.255.255.0', addedByUs: true };
        added.push(entry);
        processAliases.set(aliasKey(interfaceName, ip), entry);
        resolved.set(ip, ip);
        onLog?.(`已为有线口 ${interfaceName} 挂载临时别名 ${ip}/24`);
      }
    }
  }

  let cleaned = false;
  const cleanup = async (): Promise<void> => {
    if (cleaned || added.length === 0) return;
    cleaned = true;
    const byIface = new Map<string, string[]>();
    for (const a of added) {
      const list = byIface.get(a.interfaceName) ?? [];
      list.push(a.ip);
      byIface.set(a.interfaceName, list);
      processAliases.delete(aliasKey(a.interfaceName, a.ip));
    }
    for (const [iface, ips] of byIface) {
      try {
        if (process.platform === 'darwin' && runner === systemAliasRunner && ips.length > 1) {
          const cmds = ips.map((ip) => `ifconfig ${iface} -alias ${ip}`).join('; ');
          const script = `do shell script "${cmds}" with administrator privileges with prompt "RoboATC 正在清理有线网卡 ${iface} 上的临时 IP 别名 (${ips.join(', ')})。"`;
          await execFileAsync('osascript', ['-e', script], { timeout: 45_000 });
        } else {
          for (const ip of ips) {
            await runner.removeAlias(iface, ip);
          }
        }
        onLog?.(`已自动清理有线口 ${iface} 上的临时别名：${ips.join(', ')}`);
      } catch (e) {
        onLog?.(
          `清理临时别名未完成（${iface}: ${ips.join(', ')}）：${e instanceof Error ? e.message : String(e)}；可运行 sudo ifconfig ${iface} -alias <ip> 手动移除`,
        );
      }
    }
  };

  return {
    aliases: added,
    localIpFor: (targetIp: string) => {
      for (const ip of resolved.values()) {
        if (sameSlash24(ip, targetIp)) return ip;
      }
      return undefined;
    },
    cleanup,
  };
}

/** 从本机 ARP 表读出已知局域网设备（用于 Cudy 辅助发现 00:80:2F roboRIO） */
export async function readHostArpTable(): Promise<Array<{ ip: string; mac: string }>> {
  try {
    const { stdout } = await execFileAsync('arp', ['-an'], { timeout: 3000 });
    const entries: Array<{ ip: string; mac: string }> = [];
    for (const line of stdout.split('\n')) {
      const m = /\((\d+\.\d+\.\d+\.\d+)\)\s+at\s+([0-9a-fA-F:]{11,17})/.exec(line);
      if (!m) continue;
      const ip = m[1]!;
      // macOS arp 可能省略前导 0（如 0:80:2f:...），规范补零
      const mac = m[2]!
        .split(':')
        .map((oct) => oct.padStart(2, '0').toUpperCase())
        .join(':');
      if (mac !== 'FF:FF:FF:FF:FF:FF') {
        entries.push({ ip, mac });
      }
    }
    return entries;
  } catch {
    return [];
  }
}

/** 返回当前进程登记的未清理临时别名列表（诊断用） */
export function getActiveProcessAliases(): ActiveAlias[] {
  return [...processAliases.values()];
}
