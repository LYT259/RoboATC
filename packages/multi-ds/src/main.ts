/**
 * multi-DS 独立进程入口（ADR-0002 / §10.10 / §10.26）：
 * N 个逻辑 DS + 本机主控控制 API（默认 127.0.0.1:5899）+ 可选局域网多机位中枢（默认关闭，
 * 传入 --lan-host 时启用，端口默认 5900，强制配对令牌与局域网网段约束）。
 *
 * 运行（根目录）：
 *   npm run ds [-- --count 6 --base-team 9001 --grace-ms 2000]
 *   npm run ds -- --lan-host 0.0.0.0 --lan-port 5900 --lan-token <secret> [--lan-cidr 192.168.10.0/24] [--enable-single-stop]
 *
 * 安全语义：
 *  - 本进程被杀 → 心跳停止 → 机器人看门狗失效（预期行为，验收标准之一）；
 *  - 主控端断连/静默超过宽限期 → 全部 disable（estop 闩锁不解除；监看端心跳绝不刷新宽限期）；
 *  - 任意已接入终端（主控/导演组/后台/监看）均可一键触发全场急停（estopAll），无需选车或二次确认。
 */
import { readFileSync } from 'node:fs';
import { createRoboRioBackend, ROBORIO_BACKEND_ID, type LogicalDsConfig } from './logical-ds.ts';
import { requireBackend } from './backend.ts';
import { MultiDsHub, generatePairingToken } from './lan-hub.ts';
import { MULTI_DS_LAN_PORT } from './hub-types.ts';
import { MULTI_DS_CONTROL_PORT, simTopology } from '@roboatc/show-protocol';

interface Options {
  count: number;
  baseTeam: number;
  graceMs: number;
  observerTimeoutMs: number;
  controlHost: string;
  controlPort: number;
  /** 编址配置文件（真机部署:每台机器的本地/机器人地址与端口;缺省 = sim 拓扑） */
  config?: string;
  /** 局域网多机位中枢绑定地址（传入即启用同一以太网交换机下的多终端监看与全终端急停） */
  lanHost?: string;
  lanPort: number;
  lanToken?: string;
  lanCidrs?: string[];
  allowLanMaster: boolean;
  enableSingleRobotStop: boolean;
}

/** 真机编址条目（--config JSON）。端口按 ds-protocol-2026:控制 UDP 1110,状态 UDP 1150 */
interface RobotEndpoint {
  team: number;
  /** 本地绑定地址:真机建议本机在机器人网的 IP（如 10.TE.AM.5 alias 或 DHCP 所得） */
  localAddress: string;
  /** 机器人地址:mDNS 名（roboRIO-11019-FRC.local）或 IP */
  robotAddress: string;
  /** 本地控制源端口（真 DS 用 1110） */
  controlPort?: number;
  /** 机器人控制端口（1110） */
  robotPort?: number;
  /** 本地状态监听端口（1150;null=不监听） */
  statusPort?: number | null;
}

function loadEndpoints(path: string): RobotEndpoint[] {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (e) {
    console.error(`--config 读不到文件: ${e instanceof Error ? e.message : e}`);
    process.exit(1);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    console.error(`--config JSON 解析失败: ${e instanceof Error ? e.message : e}`);
    process.exit(1);
  }
  const list = Array.isArray(parsed) ? parsed : (parsed as { robots?: unknown[] })?.robots;
  if (!Array.isArray(list) || list.length === 0) {
    console.error('--config 需要 {robots:[...]} 或顶层数组,且至少一条');
    process.exit(1);
  }
  const out: RobotEndpoint[] = [];
  for (const item of list) {
    const r = item as Partial<RobotEndpoint>;
    if (!Number.isInteger(r.team) || (r.team ?? 0) < 1) {
      console.error(`--config 条目 team 非法: ${JSON.stringify(item)}`);
      process.exit(1);
    }
    if (typeof r.localAddress !== 'string' || typeof r.robotAddress !== 'string') {
      console.error(`--config 条目缺 localAddress/robotAddress: ${JSON.stringify(item)}`);
      process.exit(1);
    }
    out.push({
      team: r.team as number,
      localAddress: r.localAddress,
      robotAddress: r.robotAddress,
      controlPort: r.controlPort ?? 1110,
      robotPort: r.robotPort ?? 1110,
      statusPort: r.statusPort === undefined ? 1150 : r.statusPort,
    });
  }
  return out;
}

function parseArgs(argv: string[]): Options {
  const opts: Options = {
    count: simTopology.count,
    baseTeam: simTopology.teamBase,
    graceMs: 2000,
    observerTimeoutMs: 5000,
    controlHost: '127.0.0.1',
    controlPort: MULTI_DS_CONTROL_PORT,
    lanPort: MULTI_DS_LAN_PORT,
    allowLanMaster: false,
    enableSingleRobotStop: false,
  };
  let explicitEmptyLanToken = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--count') opts.count = Number(argv[++i]);
    else if (a === '--base-team') opts.baseTeam = Number(argv[++i]);
    else if (a === '--grace-ms') opts.graceMs = Number(argv[++i]);
    else if (a === '--observer-timeout-ms') opts.observerTimeoutMs = Number(argv[++i]);
    else if (a === '--control-host') opts.controlHost = argv[++i] ?? '';
    else if (a === '--control-port') opts.controlPort = Number(argv[++i]);
    else if (a === '--config') opts.config = argv[++i];
    else if (a === '--lan-host') opts.lanHost = argv[++i];
    else if (a === '--lan-port') opts.lanPort = Number(argv[++i]);
    else if (a === '--lan-token') {
      const val = argv[++i];
      if (!val || val.trim().length === 0) explicitEmptyLanToken = true;
      else opts.lanToken = val.trim();
    } else if (a === '--lan-cidr') {
      const raw = argv[++i] ?? '';
      const parts = raw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      opts.lanCidrs = [...(opts.lanCidrs ?? []), ...parts];
    } else if (a === '--allow-lan-master') opts.allowLanMaster = true;
    else if (a === '--enable-single-stop') opts.enableSingleRobotStop = true;
  }

  if (!Number.isInteger(opts.count) || opts.count < 1 || opts.count > 99) {
    console.error('--count 需要 1~99 的整数');
    process.exit(1);
  }
  if (!Number.isInteger(opts.baseTeam) || opts.baseTeam < 1) {
    console.error('--base-team 需要正整数队号');
    process.exit(1);
  }
  // 宽限期是安全链（可调不可关）：NaN 会让比较恒 false 而静默失效，必须硬校验
  if (!Number.isInteger(opts.graceMs) || opts.graceMs < 250) {
    console.error('--grace-ms 需要 ≥250 的整数（毫秒）');
    process.exit(1);
  }
  if (!Number.isInteger(opts.observerTimeoutMs) || opts.observerTimeoutMs < 250) {
    console.error('--observer-timeout-ms 需要 ≥250 的整数（毫秒）');
    process.exit(1);
  }
  if (!Number.isInteger(opts.controlPort) || opts.controlPort < 1 || opts.controlPort > 65535) {
    console.error('--control-port 需要 1~65535 的整数');
    process.exit(1);
  }
  if (!Number.isInteger(opts.lanPort) || opts.lanPort < 1 || opts.lanPort > 65535) {
    console.error('--lan-port 需要 1~65535 的整数');
    process.exit(1);
  }
  if (explicitEmptyLanToken) {
    console.error('--lan-token 不可为空（局域网中枢禁止无令牌接入）');
    process.exit(1);
  }
  return opts;
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  // 端点来源:--config(真机编址,Phase 0 落地) 或 sim 拓扑(默认,回归口径不变)
  const endpoints: LogicalDsConfig[] = opts.config
    ? loadEndpoints(opts.config).map((r) => ({
        team: r.team,
        localAddress: r.localAddress,
        robotAddress: r.robotAddress,
        controlPort: r.controlPort ?? 1110,
        robotPort: r.robotPort ?? 1110,
        statusPort: r.statusPort === undefined ? 1150 : r.statusPort,
      }))
    : Array.from({ length: opts.count }, (_, i) => {
        const team = opts.baseTeam + i;
        // sim 地址模型：逻辑 DS 与机器人都在 127.0.0.1，用端口区分（macOS 127/8 其余地址默认不可 bind）。
        return {
          team,
          localAddress: '127.0.0.1',
          robotAddress: '127.0.0.1',
          controlPort: simTopology.dsControlPort(team),
          robotPort: simTopology.robotDsControlPort(team),
          statusPort: null as number | null,
        };
      });

  // §10.14 协议后端抽象：主循环只经注册表取后端——不认识 LogicalDs / socket / 包格式。
  // Systemcore 触发后换的是这里的 id,控制 API、宽限期、状态广播与局域网中枢一律不动。
  createRoboRioBackend(endpoints);
  const backend = requireBackend(ROBORIO_BACKEND_ID);
  const teams = backend.teams;
  await backend.start(); // 幂等:全部实例 bind 完成才开始发心跳
  backend.onStatus((snap) => {
    console.log(`[multi-ds] team ${snap.team}: 链路${snap.linked ? '在线' : '断开'} / ${snap.state}`);
  });
  for (const ep of endpoints) {
    console.log(`  team ${ep.team}: DS ${ep.localAddress}:${ep.controlPort} → robot ${ep.robotAddress}:${ep.robotPort}`);
  }

  let autoGeneratedToken = false;
  const lanToken = opts.lanHost
    ? (opts.lanToken ?? ((autoGeneratedToken = true), generatePairingToken()))
    : undefined;

  const hub = new MultiDsHub(backend, {
    controlHost: opts.controlHost,
    controlPort: opts.controlPort,
    graceMs: opts.graceMs,
    observerTimeoutMs: opts.observerTimeoutMs,
    enableSingleRobotStop: opts.enableSingleRobotStop,
    ...(opts.lanHost && lanToken
      ? {
          lan: {
            host: opts.lanHost,
            port: opts.lanPort,
            token: lanToken,
            allowedCidrs: opts.lanCidrs,
            allowLanMaster: opts.allowLanMaster,
          },
        }
      : {}),
  });

  try {
    await hub.start();
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`multi-DS 控制 API / 局域网中枢启动失败（端口被占？）: ${msg}`);
    await backend.stop();
    process.exit(1);
  }

  console.log(
    `multi-DS 就绪：${teams.length} 台（后端 ${backend.id}/${backend.platform}），控制API ws://${opts.controlHost}:${hub.boundControlPort}（宽限期 ${opts.graceMs}ms，单机停止=${opts.enableSingleRobotStop ? '开启' : '关闭'}）`,
  );
  if (opts.lanHost && lanToken) {
    console.log(
      `  局域网多机位中枢：ws://${opts.lanHost}:${hub.boundLanPort}（网段限制=${opts.lanCidrs?.join(',') ?? '私有局域网/回环'}，局域网主控=${opts.allowLanMaster ? '允许' : '禁止'}，配对令牌=${autoGeneratedToken ? lanToken : '<已通过 --lan-token 指定>'}）`,
    );
  }

  const shutdown = async (): Promise<void> => {
    console.log('multi-DS 关闭：全部 disable 后退出');
    await hub.stop();
    await backend.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((err: unknown) => {
  console.error('multi-DS 启动失败:', err);
  process.exit(1);
});
