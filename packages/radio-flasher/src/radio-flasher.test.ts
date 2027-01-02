import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { detectConnectedRadio } from './detect.ts';
import { generateOm5pUciScript } from './drivers/openMeshOm5p.ts';
import { httpRequest } from './httpClient.ts';
import { RadioJobRunner } from './jobRunner.ts';
import { startMockRadioServer, type MockRadioServerHandle } from './mockRadios.ts';
import {
  assertAliasAllowed,
  classifyInterfaceKind,
  ensureTemporaryAliases,
  parseMacHardwarePorts,
  type AliasCommandRunner,
} from './netAlias.ts';
import {
  cudyDefaultCredentials,
  inspectFirmwareFile,
  isRoboRioDevice,
  isSafeInterfaceName,
  isSafePrivateIpv4,
  redactSecrets,
  teamToSubnet,
} from './networkMath.ts';
import { cleanupStagedFirmwareDir, startRadioFlasherServer } from './server.ts';
import type { RadioFlashJob } from './types.ts';

async function waitJobDone(runner: RadioJobRunner, jobId: string): Promise<RadioFlashJob> {
  return new Promise((resolve, reject) => {
    const cur = runner.getJob(jobId);
    if (cur && cur.state !== 'running') {
      resolve(cur);
      return;
    }
    const timer = setTimeout(() => reject(new Error(`job ${jobId} timed out`)), 10_000);
    const onUpdate = (snap: RadioFlashJob) => {
      if (snap.state !== 'running') {
        clearTimeout(timer);
        runner.off(`job:${jobId}`, onUpdate);
        resolve(snap);
      }
    };
    runner.on(`job:${jobId}`, onUpdate);
  });
}

describe('@roboatc/radio-flasher — pure math, guards & netAlias safety', () => {
  it('teamToSubnet supports 1–5 digit teams (incl. Cudy PDF 1023 & 12288) and rejects out-of-range', () => {
    const t254 = teamToSubnet(254);
    assert.equal(t254.radioIp, '10.2.54.1');
    assert.equal(t254.rioIp, '10.2.54.2');

    const t1023 = teamToSubnet(1023);
    assert.equal(t1023.radioIp, '10.10.23.1');
    assert.equal(t1023.rioIp, '10.10.23.2');
    assert.equal(t1023.hostAliasIp, '10.10.23.5');
    assert.equal(t1023.netmask, '255.255.255.0');

    const t12288 = teamToSubnet(12288);
    assert.equal(t12288.radioIp, '10.122.88.1');
    assert.equal(t12288.rioIp, '10.122.88.2');

    const tMax = teamToSubnet(25499);
    assert.equal(tMax.radioIp, '10.254.99.1');

    for (const bad of [0, -5, 25500, 99999, 10.5, Number.NaN]) {
      assert.throws(() => teamToSubnet(bad), /无效队号/);
    }
  });

  it('cudyDefaultCredentials & NI roboRIO OUI (00:80:2F) recognition', () => {
    const c1023 = cudyDefaultCredentials(1023, 'GL2C');
    assert.equal(c1023.ssid5g, 'GL2C-1023');
    assert.equal(c1023.adminPassword, '10231023');
    assert.equal(c1023.wifiPassword, '10231023');
    assert.equal(c1023.wpaShortWarning, false);

    const c254 = cudyDefaultCredentials(254, 'GL2C');
    assert.equal(c254.adminPassword, '254254');
    assert.equal(c254.wifiPassword, '02540254');
    assert.equal(c254.wpaShortWarning, true);

    assert.equal(isRoboRioDevice('00:80:2F:17:AC:C7'), true);
    assert.equal(isRoboRioDevice('00-80-2f-aa-bb-cc'), true);
    assert.equal(isRoboRioDevice('AA:BB:CC:11:22:33'), false);
    assert.equal(isRoboRioDevice('AA:BB:CC:11:22:33', 'roboRIO-8810-FRC'), true);
  });

  it('firmware pre-check enforces SHA-256, extension, and strict V1/V2-Global/V2-CN & OM5P-AN/AC/AC-v2 mismatch rejection', async () => {
    const dir = mkdtempSync(join(os.tmpdir(), 'roboatc-rf-test-'));
    try {
      const vh109Path = join(dir, 'VH-109_2.0.1.img.enc');
      const wcpV2Path = join(dir, 'WCP-2212_Radio_V2_2.1.0.img.enc');
      const wcpV2CnPath = join(dir, 'WCP-2806_Radio_V2_CN_2.1.0.img.enc');
      const wcpV2UnifiedPath = join(dir, 'Radio_V2_2.3.0.img.enc');
      const om5pAcPath = join(dir, 'openwrt-om5p-ac-frc.bin');
      const om5pAcV2Path = join(dir, 'openwrt-om5p-ac-v2-frc.bin');
      const emptyPath = join(dir, 'VH-109_empty.img.enc');
      const payload = Buffer.from('mock-encrypted-firmware-image-2026');
      const sha = createHash('sha256').update(payload).digest('hex');

      writeFileSync(vh109Path, payload);
      writeFileSync(wcpV2Path, payload);
      writeFileSync(wcpV2CnPath, payload);
      writeFileSync(wcpV2UnifiedPath, payload);
      writeFileSync(om5pAcPath, payload);
      writeFileSync(om5pAcV2Path, payload);
      writeFileSync(emptyPath, Buffer.alloc(0));

      const okVh = await inspectFirmwareFile({
        filePath: vh109Path,
        targetModel: 'vh109',
        expectedSha256: sha,
      });
      assert.equal(okVh.modelCompatible, true);
      assert.equal(okVh.expectedSha256Match, true);
      assert.equal(okVh.errors.length, 0);

      // 硬拦：把 VH-109 V1 镜像选给 WCP V2 全球版或中国区版
      const v1OnV2 = await inspectFirmwareFile({
        filePath: vh109Path,
        targetModel: 'wcp-v2',
        expectedSha256: sha,
      });
      assert.equal(v1OnV2.modelCompatible, false);
      assert.ok(v1OnV2.errors.some((e) => e.includes('固件型号不匹配')));

      const v1OnV2Cn = await inspectFirmwareFile({
        filePath: vh109Path,
        targetModel: 'wcp-v2-cn',
      });
      assert.equal(v1OnV2Cn.modelCompatible, false);
      assert.ok(v1OnV2Cn.errors.some((e) => e.includes('固件型号不匹配')));

      // 硬拦：把 WCP V2 镜像选给 VH-109
      const v2OnV1 = await inspectFirmwareFile({
        filePath: wcpV2Path,
        targetModel: 'vh109',
      });
      assert.equal(v2OnV1.modelCompatible, false);
      assert.ok(v2OnV1.errors.some((e) => e.includes('固件型号不匹配')));

      // 硬拦：WCP-2212 全球版专属固件选给 WCP-2806 中国区版（以及反向）
      const globalOnCn = await inspectFirmwareFile({
        filePath: wcpV2Path,
        targetModel: 'wcp-v2-cn',
      });
      assert.equal(globalOnCn.modelCompatible, false);
      assert.ok(globalOnCn.errors.some((e) => e.includes('固件型号不匹配')));

      const cnOnGlobal = await inspectFirmwareFile({
        filePath: wcpV2CnPath,
        targetModel: 'wcp-v2',
      });
      assert.equal(cnOnGlobal.modelCompatible, false);
      assert.ok(cnOnGlobal.errors.some((e) => e.includes('固件型号不匹配')));

      // 允许：通用合并版 V2 固件兼容 WCP-2212 与 WCP-2806，但硬拦 VH-109
      const uniOnGlobal = await inspectFirmwareFile({ filePath: wcpV2UnifiedPath, targetModel: 'wcp-v2' });
      assert.equal(uniOnGlobal.modelCompatible, true);
      const uniOnCn = await inspectFirmwareFile({ filePath: wcpV2UnifiedPath, targetModel: 'wcp-v2-cn' });
      assert.equal(uniOnCn.modelCompatible, true);
      assert.ok(uniOnCn.warnings.some((w) => w.includes('WCP-2806')));
      const uniOnVh = await inspectFirmwareFile({ filePath: wcpV2UnifiedPath, targetModel: 'vh109' });
      assert.equal(uniOnVh.modelCompatible, false);

      // 硬拦：SHA-256 篡改
      const badSha = await inspectFirmwareFile({
        filePath: vh109Path,
        targetModel: 'vh109',
        expectedSha256: '0'.repeat(64),
      });
      assert.equal(badSha.expectedSha256Match, false);
      assert.ok(badSha.errors.some((e) => e.includes('SHA-256 校验不匹配')));

      // 硬拦：OM5P 三子型号互相防呆（OM5P-AN vs OM5P-AC v1 vs OM5P-AC v2）
      const acOnAn = await inspectFirmwareFile({
        filePath: om5pAcPath,
        targetModel: 'om5p',
        targetOm5pSubModel: 'OM5P-AN',
      });
      assert.equal(acOnAn.modelCompatible, false);
      assert.ok(acOnAn.errors.some((e) => e.includes('OM5P 子型号不匹配')));

      const acV1OnAcV2 = await inspectFirmwareFile({
        filePath: om5pAcPath,
        targetModel: 'om5p',
        targetOm5pSubModel: 'OM5P-AC-v2',
      });
      assert.equal(acV1OnAcV2.modelCompatible, false);
      assert.ok(acV1OnAcV2.errors.some((e) => e.includes('OM5P 子型号不匹配')));

      const acV2OnAcV1 = await inspectFirmwareFile({
        filePath: om5pAcV2Path,
        targetModel: 'om5p',
        targetOm5pSubModel: 'OM5P-AC',
      });
      assert.equal(acV2OnAcV1.modelCompatible, false);
      assert.ok(acV2OnAcV1.errors.some((e) => e.includes('OM5P 子型号不匹配')));

      const acV2Ok = await inspectFirmwareFile({
        filePath: om5pAcV2Path,
        targetModel: 'om5p',
        targetOm5pSubModel: 'OM5P-AC-v2',
      });
      assert.equal(acV2Ok.modelCompatible, true);
      assert.equal(acV2Ok.detectedSubModel, 'OM5P-AC-v2');

      // 硬拦：0 字节文件
      const empty = await inspectFirmwareFile({ filePath: emptyPath, targetModel: 'vh109' });
      assert.equal(empty.modelCompatible, false);
      assert.ok(empty.errors.some((e) => e.includes('0 字节')));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('netAlias guards reject unsafe interface names, public IPs, and Wi-Fi adapters; cleans up added aliases', async () => {
    assert.equal(isSafeInterfaceName('en7'), true);
    assert.equal(isSafeInterfaceName('en0; rm -rf /'), false);
    assert.equal(isSafeInterfaceName('-rf'), false);
    assert.equal(isSafePrivateIpv4('192.168.69.2'), true);
    assert.equal(isSafePrivateIpv4('10.122.88.5'), true);
    assert.equal(isSafePrivateIpv4('8.8.8.8'), false);
    assert.equal(isSafePrivateIpv4('192.168.1.999'), false);

    assert.throws(() => assertAliasAllowed('en0;whoami', '192.168.69.2'), /非法网卡名称/);
    assert.throws(() => assertAliasAllowed('en7', '1.1.1.1'), /非法私网别名/);

    const ports = parseMacHardwarePorts(
      'Hardware Port: Wi-Fi\nDevice: en0\nEthernet Address: aa:bb:cc:dd:ee:ff\n\nHardware Port: USB 10/100/1000 LAN\nDevice: en7\n',
    );
    assert.equal(ports.get('en0'), 'Wi-Fi');
    assert.equal(ports.get('en7'), 'USB 10/100/1000 LAN');
    assert.equal(classifyInterfaceKind('en0', 'Wi-Fi', false), 'wifi');
    assert.equal(classifyInterfaceKind('en7', 'USB 10/100/1000 LAN', false), 'wired');
    assert.equal(classifyInterfaceKind('utun4', 'utun4', false), 'virtual');

    const calls: string[] = [];
    const mockRunner: AliasCommandRunner = {
      async addAlias(iface, ip) { calls.push(`add:${iface}:${ip}`); },
      async removeAlias(iface, ip) { calls.push(`del:${iface}:${ip}`); },
    };
    const mgr = await ensureTemporaryAliases({
      interfaceName: 'eth99',
      desiredIps: ['192.168.244.2'],
      autoManageAlias: true,
      runner: mockRunner,
    });
    assert.deepEqual(calls, ['add:eth99:192.168.244.2']);
    assert.equal(mgr.localIpFor('192.168.244.1'), '192.168.244.2');
    await mgr.cleanup();
    assert.deepEqual(calls, ['add:eth99:192.168.244.2', 'del:eth99:192.168.244.2']);
    // 幂等清理不重复调用
    await mgr.cleanup();
    assert.equal(calls.length, 2);
  });

  it('redactSecrets strips passwords and generateOm5pUciScript builds deterministic UCI commands', () => {
    const clean = redactSecrets('key=SuperSecret99 admin=10231023', ['SuperSecret99', '10231023']);
    assert.equal(clean, 'key=*** admin=***');

    const uciAc = generateOm5pUciScript({
      model: 'om5p',
      operation: 'configure',
      teamNumber: 8810,
      subModel: 'OM5P-AC',
      om5pMode: 'ap5',
      wpaKey: 'Team8810Pass',
      bandwidthLimit4Mbps: true,
    });
    assert.equal(uciAc.radioIp, '10.88.10.1');
    assert.equal(uciAc.ssid, '8810');
    assert.ok(uciAc.commands.some((c) => c.includes("network.lan.ipaddr='10.88.10.1'")));
    assert.ok(uciAc.commands.some((c) => c.includes("device='radio1'")));
    assert.ok(uciAc.commands.some((c) => c.includes("qos.wan.upload='4096'")));

    // OM5P-AN 为单射频芯片（仅 radio0 + hwmode='11a'），不可生成 radio1
    const uciAn = generateOm5pUciScript({
      model: 'om5p',
      operation: 'configure',
      teamNumber: 8810,
      subModel: 'OM5P-AN',
      om5pMode: 'ap5',
      wpaKey: 'Team8810Pass',
      bandwidthLimit4Mbps: true,
    });
    assert.ok(uciAn.commands.some((c) => c.includes("device='radio0'")));
    assert.ok(uciAn.commands.some((c) => c.includes("wireless.radio0.hwmode='11a'")));
    assert.equal(uciAn.commands.some((c) => c.includes('radio1')), false);

    // OM5P-AC-v2 为双射频芯片，5 GHz 走 radio1
    const uciAcV2 = generateOm5pUciScript({
      model: 'om5p',
      operation: 'configure',
      teamNumber: 8810,
      subModel: 'OM5P-AC-v2',
      om5pMode: 'ap5',
      wpaKey: 'Team8810Pass',
      bandwidthLimit4Mbps: true,
    });
    assert.ok(uciAcV2.commands.some((c) => c.includes("device='radio1'")));
  });
});

describe('@roboatc/radio-flasher — end-to-end 5-variant mock pipeline & HTTP/SSE API', () => {
  let mockRadio: MockRadioServerHandle;
  let fwDir: string;

  before(async () => {
    mockRadio = await startMockRadioServer('vh109', 0);
    fwDir = mkdtempSync(join(os.tmpdir(), 'roboatc-rf-e2e-'));
  });

  after(async () => {
    await mockRadio.close();
    rmSync(fwDir, { recursive: true, force: true });
  });

  it('1) Vivid-Hosting VH-109: auto-detect, one-click configure (redacted logs), and .img.enc firmware upgrade', async () => {
    mockRadio.setActiveModel('vh109');
    const detected = await detectConnectedRadio({ targetHost: mockRadio.url });
    assert.ok(detected);
    assert.equal(detected.model, 'vh109');
    assert.equal(detected.confidence, 'verified');

    const runner = new RadioJobRunner({ pollIntervalMs: 20, rebootTimeoutMs: 3000 });
    const job = runner.startJob({
      model: 'vh109',
      operation: 'configure',
      teamNumber: 8810,
      targetHost: mockRadio.url,
      vividMode: 'TEAM_ROBOT_RADIO',
      wpaKey6: 'TopSecret6GHz',
      enable24Ghz: true,
      wpaKey24: 'Backup24Key99',
    });
    const done = await waitJobDone(runner, job.id);
    assert.equal(done.state, 'succeeded');
    assert.equal(done.verifiedReachable, true);
    assert.equal(mockRadio.state.vividTeam, 8810);
    assert.equal(mockRadio.state.vividMode, 'TEAM_ROBOT_RADIO');
    assert.equal(mockRadio.state.vividWpa6, 'TopSecret6GHz');
    assert.equal(mockRadio.state.vividWpa24, 'Backup24Key99');
    // 密码绝不泄漏到日志
    const allLogs = done.logs.map((l) => l.message).join('\n');
    assert.equal(allLogs.includes('TopSecret6GHz'), false);
    assert.equal(allLogs.includes('Backup24Key99'), false);

    // 固件升级
    const fwPath = join(fwDir, 'VH-109_2.2.0.img.enc');
    const fwBytes = Buffer.from('vh109-encrypted-image-v2.2.0');
    writeFileSync(fwPath, fwBytes);
    const sha = createHash('sha256').update(fwBytes).digest('hex');

    const fwJob = runner.startJob({
      model: 'vh109',
      operation: 'firmware',
      teamNumber: 8810,
      targetHost: mockRadio.url,
      firmwarePath: fwPath,
      expectedSha256: sha,
    });
    const fwDone = await waitJobDone(runner, fwJob.id);
    assert.equal(fwDone.state, 'succeeded');
    assert.ok(mockRadio.state.vividFirmware.includes('VH-109_2.2.0.img.enc'));
  });

  it('2) WCP Robot Radio V2 (WCP-2212): distinguishes from VH-109, hard-blocks V1 firmware, flashes V2 firmware & AP mode', async () => {
    mockRadio.setActiveModel('wcp-v2');
    const detected = await detectConnectedRadio({ targetHost: mockRadio.url });
    assert.ok(detected);
    assert.equal(detected.model, 'wcp-v2');

    const runner = new RadioJobRunner({ pollIntervalMs: 20, rebootTimeoutMs: 3000 });

    // 在线设备是 WCP V2，用户误选 VH-109 卡片刷固件 → 必须被在线硬件指纹硬拦！
    const v1Fw = join(fwDir, 'VH-109_2.0.1.img.enc');
    writeFileSync(v1Fw, Buffer.from('v1-fw'));
    const blockedJob = runner.startJob({
      model: 'vh109',
      operation: 'firmware',
      teamNumber: 8810,
      targetHost: mockRadio.url,
      firmwarePath: v1Fw,
    });
    const blockedDone = await waitJobDone(runner, blockedJob.id);
    assert.equal(blockedDone.state, 'failed');
    assert.ok(blockedDone.error?.includes('硬性防呆拦截'));

    // 正确刷写 WCP V2 固件
    const v2Fw = join(fwDir, 'WCP-2212_V2_2.3.0.img.enc');
    const v2Bytes = Buffer.from('wcp-v2-encrypted-image');
    writeFileSync(v2Fw, v2Bytes);
    const v2Job = runner.startJob({
      model: 'wcp-v2',
      operation: 'firmware',
      teamNumber: 8810,
      targetHost: mockRadio.url,
      firmwarePath: v2Fw,
      expectedSha256: createHash('sha256').update(v2Bytes).digest('hex'),
    });
    const v2Done = await waitJobDone(runner, v2Job.id);
    assert.equal(v2Done.state, 'succeeded');
    assert.ok(mockRadio.state.vividFirmware.includes('WCP-2212_V2_2.3.0.img.enc'));

    // WCP V2 AP 模式配置
    const apJob = runner.startJob({
      model: 'wcp-v2',
      operation: 'configure',
      teamNumber: 12288,
      targetHost: mockRadio.url,
      vividMode: 'TEAM_ACCESS_POINT',
      wpaKey6: 'WcpV2Key2026',
      channel: 21,
    });
    const apDone = await waitJobDone(runner, apJob.id);
    assert.equal(apDone.state, 'succeeded');
    assert.equal(mockRadio.state.vividTeam, 12288);
    assert.equal(mockRadio.state.vividChannel, 21);
    assert.equal(apDone.computedSubnet.radioIp, '10.122.88.1');
  });

  it('2b) WCP Robot Radio V2 China (WCP-2806): detects CN SKU, defaults to 5 GHz, blocks locked 6 GHz, supports overseas unlock & CN firmware guard', async () => {
    mockRadio.setActiveModel('wcp-v2-cn');
    const detected = await detectConnectedRadio({ targetHost: mockRadio.url });
    assert.ok(detected);
    assert.equal(detected.model, 'wcp-v2-cn');
    assert.equal(detected.region, 'CN');

    const runner = new RadioJobRunner({ pollIntervalMs: 20, rebootTimeoutMs: 3000 });

    // 1) 未勾选海外临时解锁时请求 6 GHz → 必须触发中国区法规硬拦
    const blocked6g = runner.startJob({
      model: 'wcp-v2-cn',
      operation: 'configure',
      teamNumber: 8810,
      targetHost: mockRadio.url,
      vividMode: 'TEAM_ROBOT_RADIO',
      vividBand: '6GHz',
      wpaKey6: 'ChinaKey2026',
    });
    const blocked6gDone = await waitJobDone(runner, blocked6g.id);
    assert.equal(blocked6gDone.state, 'failed');
    assert.ok(blocked6gDone.error?.includes('中国区法规拦截'));

    // 2) 合法中国区 5 GHz AP 模式（信道 149）→ 成功
    const cn5gAp = runner.startJob({
      model: 'wcp-v2-cn',
      operation: 'configure',
      teamNumber: 8810,
      targetHost: mockRadio.url,
      vividMode: 'TEAM_ACCESS_POINT',
      vividBand: '5GHz',
      wpaKey6: 'China5GKey26',
      channel: 149,
    });
    const cn5gApDone = await waitJobDone(runner, cn5gAp.id);
    assert.equal(cn5gApDone.state, 'succeeded');
    assert.equal(mockRadio.state.vividBand, '5GHz');
    assert.equal(mockRadio.state.vividChannel, 149);

    // 3) 赴海外赛区（如 FIRST Championship）显式勾选 cnTempUnlock6Ghz 后允许 6 GHz
    const overseasJob = runner.startJob({
      model: 'wcp-v2-cn',
      operation: 'configure',
      teamNumber: 8810,
      targetHost: mockRadio.url,
      vividMode: 'TEAM_ROBOT_RADIO',
      vividBand: '6GHz',
      cnTempUnlock6Ghz: true,
      wpaKey6: 'Worlds6G2026',
    });
    const overseasDone = await waitJobDone(runner, overseasJob.id);
    assert.equal(overseasDone.state, 'succeeded');
    assert.equal(mockRadio.state.vividBand, '6GHz');

    // 4) 把 WCP-2212 全球版固件刷给 WCP-2806 → 硬拦；刷 WCP-2806 专属或通用 V2 固件 → 成功
    const globalFw = join(fwDir, 'WCP-2212_Global_2.3.0.img.enc');
    writeFileSync(globalFw, Buffer.from('wcp-2212-global-only'));
    const badFwJob = runner.startJob({
      model: 'wcp-v2-cn',
      operation: 'firmware',
      teamNumber: 8810,
      targetHost: mockRadio.url,
      firmwarePath: globalFw,
    });
    const badFwDone = await waitJobDone(runner, badFwJob.id);
    assert.equal(badFwDone.state, 'failed');
    assert.ok(badFwDone.error?.includes('固件型号不匹配'));

    const cnFw = join(fwDir, 'WCP-2806_CN_2.3.1.img.enc');
    const cnBytes = Buffer.from('wcp-2806-cn-encrypted-image');
    writeFileSync(cnFw, cnBytes);
    const okFwJob = runner.startJob({
      model: 'wcp-v2-cn',
      operation: 'firmware',
      teamNumber: 8810,
      targetHost: mockRadio.url,
      firmwarePath: cnFw,
      expectedSha256: createHash('sha256').update(cnBytes).digest('hex'),
    });
    const okFwDone = await waitJobDone(runner, okFwJob.id);
    assert.equal(okFwDone.state, 'succeeded');
    assert.ok(mockRadio.state.vividFirmware.includes('WCP-2806_CN_2.3.1.img.enc'));
  });

  it('3) Cudy AC1200 (TR1200): 4-digit & 5-digit auto LuCI pipeline, NI 00:80:2F MAC binding, auto DHCP bounce recovery, and .bin flash', async () => {
    mockRadio.setActiveModel('cudy-tr1200');
    mockRadio.state.cudyAdminPassword = 'admin';
    mockRadio.state.cudyRequireDhcpBounce = false;
    mockRadio.state.cudyDhcpBounceCount = 0;

    const detected = await detectConnectedRadio({ targetHost: mockRadio.url });
    assert.ok(detected);
    assert.equal(detected.model, 'cudy-tr1200');

    const runner = new RadioJobRunner({ pollIntervalMs: 20, rebootTimeoutMs: 3000 });
    // 4 位队号 1023（完全对应 PDF 例子：GL2C-1023 / 10231023 / 10.10.23.1 / 10.10.23.2）
    const job1 = runner.startJob({
      model: 'cudy-tr1200',
      operation: 'configure',
      teamNumber: 1023,
      groupPrefix: 'GL2C',
      targetHost: mockRadio.url,
      postLanTargetHost: mockRadio.url,
    });
    const done1 = await waitJobDone(runner, job1.id);
    assert.equal(done1.state, 'succeeded');
    assert.equal(mockRadio.state.cudySsid5g, 'GL2C-1023');
    assert.equal(mockRadio.state.cudyAdminPassword, '10231023');
    assert.equal(mockRadio.state.cudyLanIp, '10.10.23.1');
    assert.equal(mockRadio.state.cudyAutoUpdate, false);
    assert.equal(mockRadio.state.cudyBoundMac, '00:80:2F:17:AC:C7');
    assert.equal(mockRadio.state.cudyBoundIp, '10.10.23.2');
    assert.equal(done1.verifiedRioMac, '00:80:2F:17:AC:C7');
    assert.equal(done1.verifiedRioIp, '10.10.23.2');

    // 5 位队号 12288（PDF 评论 #1：10.122.88.1）+ 模拟首次绑定未生效 → 自动重开 DHCP 恢复（PDF 评论 #2）
    mockRadio.state.cudyRequireDhcpBounce = true;
    mockRadio.state.cudyDhcpBounceCount = 0;
    const job2 = runner.startJob({
      model: 'cudy-tr1200',
      operation: 'configure',
      teamNumber: 12288,
      groupPrefix: 'GL2C',
      currentAdminPassword: '10231023',
      targetHost: mockRadio.url,
      postLanTargetHost: mockRadio.url,
      autoDhcpBounce: true,
    });
    const done2 = await waitJobDone(runner, job2.id);
    assert.equal(done2.state, 'succeeded');
    assert.equal(mockRadio.state.cudyLanIp, '10.122.88.1');
    assert.equal(mockRadio.state.cudyBoundIp, '10.122.88.2');
    assert.equal(mockRadio.state.cudyDhcpBounceCount, 1);

    // Cudy .bin 固件上传
    const cudyFw = join(fwDir, 'cudy-tr1200-v2.4.0.bin');
    writeFileSync(cudyFw, Buffer.from('cudy-tr1200-bin-image'));
    const fwJob = runner.startJob({
      model: 'cudy-tr1200',
      operation: 'firmware',
      teamNumber: 12288,
      currentAdminPassword: '1228812288',
      targetHost: mockRadio.url,
      firmwarePath: cudyFw,
    });
    const fwDone = await waitJobDone(runner, fwJob.id);
    assert.equal(fwDone.state, 'succeeded');
    assert.ok(mockRadio.state.cudyFirmwareVersion.includes('cudy-tr1200-v2.4.0.bin'));
  });

  it('4) OpenMesh OM5P: auto-detect, one-click UCI configure, and online .bin sysupgrade', async () => {
    mockRadio.setActiveModel('om5p');
    const detected = await detectConnectedRadio({ targetHost: mockRadio.url });
    assert.ok(detected);
    assert.equal(detected.model, 'om5p');

    const runner = new RadioJobRunner({ pollIntervalMs: 20, rebootTimeoutMs: 3000 });
    const job = runner.startJob({
      model: 'om5p',
      operation: 'configure',
      teamNumber: 8810,
      subModel: 'OM5P-AC',
      om5pMode: 'bridge',
      bridgeSsid: 'RoboATC-Stage',
      wpaKey: 'StageBridge2026',
      bandwidthLimit4Mbps: true,
      targetHost: mockRadio.url,
    });
    const done = await waitJobDone(runner, job.id);
    assert.equal(done.state, 'succeeded');
    assert.equal(mockRadio.state.om5pTeam, 8810);
    assert.equal(mockRadio.state.om5pMode, 'bridge');
    assert.equal(mockRadio.state.om5pSsid, 'RoboATC-Stage');
    assert.ok(mockRadio.state.om5pLastUciCount >= 10);

    const om5pFw = join(fwDir, 'openwrt-om5p-ac-2026.bin');
    writeFileSync(om5pFw, Buffer.from('om5p-ac-openwrt-image'));
    const fwJob = runner.startJob({
      model: 'om5p',
      operation: 'firmware',
      teamNumber: 8810,
      subModel: 'OM5P-AC',
      targetHost: mockRadio.url,
      firmwarePath: om5pFw,
    });
    const fwDone = await waitJobDone(runner, fwJob.id);
    assert.equal(fwDone.state, 'succeeded');
    assert.ok(mockRadio.state.om5pFirmwareVersion.includes('openwrt-om5p-ac-2026.bin'));

    // OM5P-AC v2（签名 U-Boot）在线子型号硬拦 + 正确配置与升级
    mockRadio.state.om5pSubModel = 'OM5P-AC-v2';
    const detV2 = await detectConnectedRadio({ targetHost: mockRadio.url });
    assert.equal(detV2?.om5pSubModel, 'OM5P-AC-v2');

    // 在线设备是 OM5P-AC-v2，用户误选 OM5P-AC v1 刷写 → 必须在线硬拦
    const badV1OnV2 = runner.startJob({
      model: 'om5p',
      operation: 'firmware',
      teamNumber: 8810,
      subModel: 'OM5P-AC',
      targetHost: mockRadio.url,
      firmwarePath: om5pFw,
    });
    const badV1OnV2Done = await waitJobDone(runner, badV1OnV2.id);
    assert.equal(badV1OnV2Done.state, 'failed');
    assert.ok(badV1OnV2Done.error?.includes('硬性防呆拦截'));

    const om5pAcV2Fw = join(fwDir, 'openwrt-om5p-ac-v2-2026.bin');
    writeFileSync(om5pAcV2Fw, Buffer.from('om5p-ac-v2-signed-image'));
    const okV2FwJob = runner.startJob({
      model: 'om5p',
      operation: 'firmware',
      teamNumber: 8810,
      subModel: 'OM5P-AC-v2',
      targetHost: mockRadio.url,
      firmwarePath: om5pAcV2Fw,
    });
    const okV2FwDone = await waitJobDone(runner, okV2FwJob.id);
    assert.equal(okV2FwDone.state, 'succeeded');
    assert.ok(mockRadio.state.om5pFirmwareVersion.includes('openwrt-om5p-ac-v2-2026.bin'));
  });

  it('5) HTTP/SSE control server enforces localhost-only CORS, inspects firmware, switches mock models & streams job SSE', async () => {
    const srv = await startRadioFlasherServer({
      port: 0,
      mockMode: true,
      initialMockModel: 'wcp-v2',
    });
    try {
      // 非本机 Origin 必须返回 403
      const badCors = await httpRequest(`${srv.url}/api/health`, {
        headers: { Origin: 'https://evil.example.com' },
      });
      assert.equal(badCors.status, 403);

      const health = await httpRequest(`${srv.url}/api/health`);
      assert.equal(health.status, 200);
      const hJson = JSON.parse(health.body) as Record<string, unknown>;
      assert.equal(hJson.ok, true);
      assert.equal(hJson.mockMode, true);
      assert.equal(hJson.activeMockModel, 'wcp-v2');

      const det = await httpRequest(`${srv.url}/api/detect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(det.status, 200);
      const dJson = JSON.parse(det.body) as { detected: { model: string } };
      assert.equal(dJson.detected.model, 'wcp-v2');

      // 切换 mock 到 cudy-tr1200 并通过 HTTP + SSE 跑完整任务
      const sw = await httpRequest(`${srv.url}/api/mock/select`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'cudy-tr1200', cudyRequireDhcpBounce: true }),
      });
      assert.equal(sw.status, 200);

      const start = await httpRequest(`${srv.url}/api/jobs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'cudy-tr1200',
          operation: 'configure',
          teamNumber: 1023,
          groupPrefix: 'GL2C',
        }),
      });
      assert.equal(start.status, 202);
      const { job } = JSON.parse(start.body) as { job: RadioFlashJob };

      // 读 SSE 直到流结束（任务终态自动关闭 SSE）
      const sse = await httpRequest(`${srv.url}/api/jobs/${job.id}/events`, { timeoutMs: 8000 });
      assert.equal(sse.status, 200);
      const frames = sse.body
        .split('\n\n')
        .map((chunk) => chunk.replace(/^data:\s*/, '').trim())
        .filter(Boolean)
        .map((raw) => JSON.parse(raw) as RadioFlashJob);
      assert.ok(frames.length >= 1);
      const last = frames[frames.length - 1]!;
      assert.equal(last.state, 'succeeded');
      assert.equal(last.verifiedRioIp, '10.10.23.2');
      assert.equal(last.verifiedRioMac, '00:80:2F:17:AC:C7');

      // 未知固件文件名拦截（未勾选 allowUnknownFirmwareName）
      const mysteryFw = join(fwDir, 'mystery_image.img.enc');
      writeFileSync(mysteryFw, Buffer.from('unknown-radio-image'));
      await httpRequest(`${srv.url}/api/mock/select`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'vh109' }),
      });
      const mystStart = await httpRequest(`${srv.url}/api/jobs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'vh109',
          operation: 'firmware',
          teamNumber: 8810,
          firmwarePath: mysteryFw,
        }),
      });
      assert.equal(mystStart.status, 202);
      const { job: mystJob } = JSON.parse(mystStart.body) as { job: RadioFlashJob };
      const mystSse = await httpRequest(`${srv.url}/api/jobs/${mystJob.id}/events`, { timeoutMs: 8000 });
      const mystFrames = mystSse.body
        .split('\n\n')
        .map((c) => c.replace(/^data:\s*/, '').trim())
        .filter(Boolean)
        .map((raw) => JSON.parse(raw) as RadioFlashJob);
      const mystLast = mystFrames[mystFrames.length - 1]!;
      assert.equal(mystLast.state, 'failed');
      assert.ok(mystLast.error?.includes('已人工核对固件型号'));

      // 验证 /api/verify 与 /api/preview
      const prev = await httpRequest(`${srv.url}/api/preview?team=12288&group=GL2C`);
      assert.equal(prev.status, 200);
      const prevJson = JSON.parse(prev.body) as { subnet: { radioIp: string; rioIp: string }; cudy: { ssid5g: string } };
      assert.equal(prevJson.subnet.radioIp, '10.122.88.1');
      assert.equal(prevJson.subnet.rioIp, '10.122.88.2');
      assert.equal(prevJson.cudy.ssid5g, 'GL2C-12288');

      const ver = await httpRequest(`${srv.url}/api/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ teamNumber: 8810 }),
      });
      assert.equal(ver.status, 200);
      const verJson = JSON.parse(ver.body) as { radioReachable: boolean; rioNtReachable: boolean };
      assert.equal(verJson.radioReachable, true);
      assert.equal(verJson.rioNtReachable, true);
    } finally {
      await srv.close();
    }
  });

  it('2) 暂存固件目录在启动与刷写任务结束时自动清理过期与已完结文件，且绝不误删外部本地文件', async () => {
    const customStage = mkdtempSync(join(os.tmpdir(), 'roboatc-rf-stage-test-'));
    const expiredStartup = join(customStage, '1000-old-expired.img.enc');
    const freshStartup = join(customStage, '2000-fresh-keep.img.enc');
    writeFileSync(expiredStartup, Buffer.from('stale-fw-data'));
    writeFileSync(freshStartup, Buffer.from('fresh-fw-data'));
    const oldTime = new Date(Date.now() - 10_000);
    utimesSync(expiredStartup, oldTime, oldTime);

    // 单元测试 cleanupStagedFirmwareDir 的 keepPaths 保护
    assert.equal(
      cleanupStagedFirmwareDir(customStage, {
        maxAgeMs: 5_000,
        keepPaths: new Set([expiredStartup]),
      }),
      0,
    );
    assert.equal(existsSync(expiredStartup), true);

    const srv = await startRadioFlasherServer({
      port: 0,
      mockMode: true,
      initialMockModel: 'vh109',
      stagingDir: customStage,
      stagingMaxAgeMs: 5_000,
    });
    try {
      // 启动清理：过期文件已删，新鲜文件保留
      assert.equal(existsSync(expiredStartup), false, '启动时应清理过期暂存固件');
      assert.equal(existsSync(freshStartup), true, '启动时应保留未过期暂存固件');

      // 浏览器端 base64 上传暂存固件 → 刷写完成后该暂存文件与顺带过期的其他暂存文件均被清理
      const fwBytes = Buffer.from('vh109-staged-firmware-bytes');
      const fwSha = createHash('sha256').update(fwBytes).digest('hex');
      const inspectRes = await httpRequest(`${srv.url}/api/firmware/inspect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetModel: 'vh109',
          fileName: 'VH-109_2.2.1.img.enc',
          fileBase64: fwBytes.toString('base64'),
          expectedSha256: fwSha,
        }),
      });
      assert.equal(inspectRes.status, 200);
      const { inspection } = JSON.parse(inspectRes.body) as {
        inspection: { filePath: string; modelCompatible: boolean; errors: string[] };
      };
      assert.equal(inspection.modelCompatible, true);
      assert.deepEqual(inspection.errors, []);
      assert.equal(existsSync(inspection.filePath), true);

      // 让 freshStartup 也变为过期，验证任务结束时一并扫除
      const expiredLater = new Date(Date.now() - 20_000);
      utimesSync(freshStartup, expiredLater, expiredLater);

      const jobStart = await httpRequest(`${srv.url}/api/jobs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'vh109',
          operation: 'firmware',
          teamNumber: 8810,
          firmwarePath: inspection.filePath,
          expectedSha256: fwSha,
        }),
      });
      assert.equal(jobStart.status, 202);
      const { job } = JSON.parse(jobStart.body) as { job: RadioFlashJob };
      const sse = await httpRequest(`${srv.url}/api/jobs/${job.id}/events`, { timeoutMs: 8000 });
      assert.equal(sse.status, 200);
      const frames = sse.body
        .split('\n\n')
        .map((c) => c.replace(/^data:\s*/, '').trim())
        .filter(Boolean)
        .map((raw) => JSON.parse(raw) as RadioFlashJob);
      assert.equal(frames[frames.length - 1]!.state, 'succeeded');

      assert.equal(existsSync(inspection.filePath), false, '任务成功后应删除对应暂存固件');
      assert.equal(existsSync(freshStartup), false, '任务结束时应顺带清理已过期暂存固件');

      // 外部用户本地文件刷写结束后绝不被误删
      const externalFw = join(fwDir, 'VH-109_2.2.2_local.img.enc');
      writeFileSync(externalFw, fwBytes);
      const extStart = await httpRequest(`${srv.url}/api/jobs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'vh109',
          operation: 'firmware',
          teamNumber: 8810,
          firmwarePath: externalFw,
          expectedSha256: fwSha,
        }),
      });
      assert.equal(extStart.status, 202);
      const { job: extJob } = JSON.parse(extStart.body) as { job: RadioFlashJob };
      await httpRequest(`${srv.url}/api/jobs/${extJob.id}/events`, { timeoutMs: 8000 });
      assert.equal(existsSync(externalFw), true, '非暂存目录的用户本地固件文件不得被删除');
    } finally {
      await srv.close();
      rmSync(customStage, { recursive: true, force: true });
    }
  });
});
