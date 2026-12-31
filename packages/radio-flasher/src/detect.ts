/**
 * detect — 单台直连 Radio 自动探测（按四款真实协议特征并发探测）。
 *
 * 探测顺序与覆盖范围：
 *  - Vivid-Hosting VH-109 / WCP Robot Radio V2: 192.168.69.1, radio.local, 10.0.1.1, 10.TE.AM.1
 *  - Cudy AC1200 (TR1200):                      192.168.10.1, 10.TE.AM.1
 *  - OpenMesh OM5P (OM5P-AN / OM5P-AC):         192.168.1.1, 10.TE.AM.1
 */
import { probeCudyHost } from './drivers/cudyTr1200.ts';
import { probeOm5pHost } from './drivers/openMeshOm5p.ts';
import { probeVividHost } from './drivers/vividHosting.ts';
import { findExistingLocalIpInSubnet } from './netAlias.ts';
import { normalizeBaseUrl, teamToSubnet } from './networkMath.ts';
import type { DetectedRadioInfo } from './types.ts';

export async function detectConnectedRadio(opts: {
  teamNumber?: number;
  targetHost?: string;
  interfaceName?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
} = {}): Promise<DetectedRadioInfo | null> {
  const timeoutMs = opts.timeoutMs ?? 2000;
  const localFor = (hostOrUrl: string): string | undefined => {
    try {
      const h = new URL(normalizeBaseUrl(hostOrUrl)).hostname;
      if (h === '127.0.0.1' || h === 'localhost') return undefined;
      return findExistingLocalIpInSubnet(h, opts.interfaceName)?.ip;
    } catch {
      return undefined;
    }
  };

  // 若指定了特定目标主机（如本地 mock 或自定义 IP），先按三类特征依次精准识别
  if (opts.targetHost?.trim()) {
    const base = normalizeBaseUrl(opts.targetHost);
    const localAddress = localFor(base);
    const vivid = await probeVividHost(base, { timeoutMs, localAddress, signal: opts.signal });
    if (vivid) return vivid;
    const cudy = await probeCudyHost(base, { timeoutMs, localAddress, signal: opts.signal });
    if (cudy) return cudy;
    const om5p = await probeOm5pHost(base, { timeoutMs, localAddress, signal: opts.signal });
    if (om5p) return om5p;
    return null;
  }

  let teamRadioIp: string | undefined;
  if (opts.teamNumber && Number.isInteger(opts.teamNumber) && opts.teamNumber >= 1 && opts.teamNumber <= 25499) {
    teamRadioIp = teamToSubnet(opts.teamNumber).radioIp;
  }

  const tasks: Array<Promise<DetectedRadioInfo | null>> = [
    probeVividHost('http://192.168.69.1', { timeoutMs, localAddress: localFor('192.168.69.1'), signal: opts.signal }),
    probeVividHost('http://radio.local', { timeoutMs, signal: opts.signal }),
    probeVividHost('http://10.0.1.1', { timeoutMs, localAddress: localFor('10.0.1.1'), signal: opts.signal }),
    probeCudyHost('http://192.168.10.1', { timeoutMs, localAddress: localFor('192.168.10.1'), signal: opts.signal }),
    probeOm5pHost('http://192.168.1.1', { timeoutMs, localAddress: localFor('192.168.1.1'), signal: opts.signal }),
  ];

  if (teamRadioIp) {
    const la = localFor(teamRadioIp);
    tasks.push(
      probeVividHost(`http://${teamRadioIp}`, { timeoutMs, localAddress: la, signal: opts.signal }),
      probeCudyHost(`http://${teamRadioIp}`, { timeoutMs, localAddress: la, signal: opts.signal }),
      probeOm5pHost(`http://${teamRadioIp}`, { timeoutMs, localAddress: la, signal: opts.signal }),
    );
  }

  const settled = await Promise.all(tasks);
  // 优先返回 verified 级别识别结果
  const verified = settled.find((r): r is DetectedRadioInfo => r !== null && r.confidence === 'verified');
  if (verified) return verified;
  return settled.find((r): r is DetectedRadioInfo => r !== null) ?? null;
}
