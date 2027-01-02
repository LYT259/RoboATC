/**
 * aggregator —— NT4 聚合转发器（报告 §8.5 备胎路径 1,ADR-0006）。
 *
 * 一个 AS（AdvantageScope）实例同时看全部参演机器人：本进程作为 NT4 客户端订阅
 * 各机 /roboatc/ 前缀，把位姿/健康/机构遥测（含扩展通道）/组件姿态/硬件画像/
 * 调度与巡边状态转发到自己服务端的**同名 topic**（Nt4ServerCore）。
 * AS 的 Robot Address 填本机 IP（默认端口 5810 对应这里 15810，可通过 AGG_PORT 覆盖）。
 *
 * 启动：npm run aggregate（根目录；需 sim 或真机在线——转发器不生成数据）。
 * 真机地址：可通过环境变量 `AGG_ROBOTS="8810=10.88.10.2:5810,9001=127.0.0.1:15801"` 覆盖。
 */
import { createNtLink, type ExtendedMechChannel } from '@roboatc/nt-link';
import { Nt4ServerCore } from '@roboatc/fake-robot/src/nt4-server.ts';
import {
  dispatchTopics,
  ntTopics,
  simTopology,
  type MechComponentPose,
  type PerimeterRobotCheckReport,
  type PoseSample,
  type RobotDispatchReport,
  type RobotHardware,
  type RobotHealth,
  type RobotId,
  type VisionRerouteTrajectory,
} from '@roboatc/show-protocol';

const SERVER_PORT = Number(process.env.AGG_PORT ?? 15810);
const HOST = process.env.AGG_HOST?.trim() || '127.0.0.1';

interface RobotEndpoint {
  team: RobotId;
  address: string;
}

function resolveRobotEndpoints(rawSpec: string | undefined): RobotEndpoint[] {
  const trimmed = rawSpec?.trim();
  if (!trimmed) {
    return simTopology.teams().map((team) => ({
      team,
      address: simTopology.wsUrl(team).replace(/^ws:\/\//, ''),
    }));
  }
  const out: RobotEndpoint[] = [];
  for (const part of trimmed.split(',')) {
    const item = part.trim();
    if (!item) continue;
    const eq = item.indexOf('=');
    if (eq <= 0) continue;
    const team = Number(item.slice(0, eq).trim());
    const address = item.slice(eq + 1).trim().replace(/^ws:\/\//, '');
    if (Number.isInteger(team) && team > 0 && address.length > 0) {
      out.push({ team, address });
    }
  }
  return out;
}

const endpoints = resolveRobotEndpoints(process.env.AGG_ROBOTS);
const core = new Nt4ServerCore({ port: SERVER_PORT, host: HOST });
const topics = new Map<string, ReturnType<Nt4ServerCore['addIntrinsicTopic']>>();

function pub(name: string, type: 'double[]' | 'json' | 'double', value: number[] | string | number): void {
  let entry = topics.get(name);
  if (!entry) {
    entry = core.addIntrinsicTopic(name, type, value);
    topics.set(name, entry);
  }
  core.broadcastIntrinsic(entry, core.serverUs(), value);
}

const link = createNtLink();
console.log(`[aggregator] 服务端 ws://${HOST}:${SERVER_PORT}/nt/<name>（AS 填本机地址即可连）`);

for (const { team, address } of endpoints) {
  const conn = link.openRobot(team, address);
  conn.onPose((p: PoseSample) => {
    pub(ntTopics.pose(team), 'double[]', [p.tShowUs, p.xM, p.yM, p.headingRad]);
  });
  conn.onHealth((h: RobotHealth) => {
    pub(ntTopics.health(team), 'json', JSON.stringify(h));
  });
  conn.onMech(
    (m: { channel: ExtendedMechChannel; value: number }) => {
      pub(ntTopics.mech(team, m.channel), 'double', m.value);
    },
    { includeExtended: true },
  );
  conn.onComponentPoses((poses: MechComponentPose[]) => {
    pub(ntTopics.componentPoses(team), 'json', JSON.stringify(poses));
  });
  conn.onHardware((hw: RobotHardware) => {
    pub(ntTopics.hardware(team), 'json', JSON.stringify(hw));
  });
  conn.onDispatchReport((report: RobotDispatchReport) => {
    pub(dispatchTopics.robotDispatchState(team), 'json', JSON.stringify(report));
  });
  conn.onVisionRoute((route: VisionRerouteTrajectory) => {
    pub(ntTopics.visionRoute(team), 'json', JSON.stringify(route));
  });
  conn.onPerimeterCheck((report: PerimeterRobotCheckReport) => {
    pub(ntTopics.perimeterCheck(team), 'json', JSON.stringify(report));
  });
  void conn.connect().catch(() => { /* 内部持续重连 */ });
  console.log(`[aggregator] 订阅 ${team} ← ws://${address}`);
}

await core.start();
console.log('[aggregator] 转发中（Ctrl+C 优雅退出）');

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[aggregator] 收到 ${signal}，正在断开上游并关闭聚合服务端…`);
  link.closeAll();
  await core.closeAsync();
  process.exit(0);
}

process.on('SIGINT', () => {
  void shutdown('SIGINT');
});
process.on('SIGTERM', () => {
  void shutdown('SIGTERM');
});
