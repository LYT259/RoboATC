// fake-robot —— 无硬件开发回路与 §10.12 托管仿真入口（ADR-0005 / ADR-0014）。
//
// 每台模拟机器人 = NT4 服务端（位姿/健康 + 命令 + 机构卡点姿态/遥测 + §10.26 调度状态）+ DS 端点（UDP 1110/1150，roboRIO 看门狗语义）。
// 默认运动受 DS 使能门控（free-run=false）：先 npm run ds 再在 UI 里使能，机器人才动。
// --free-run 为调试旁路（无视 DS，启动即漫游）——排障用，勿当正常模式。
// --scenario none|showcase-cues|yolo-conflict|intake-fail|combined 可复现卡点机构与 §10.26 调度场景（配合 --seed）。
// --managed-port <port> 启用本地回环托管控制端口（供桌面端/脚本一键启停与卡点预览）。
//
// 运行：npm run sim [-- --count 6 --base-team 9001 --free-run --scenario yolo-conflict --seed 42]
import { FakeRobot } from './robot.ts';
import { simTopology } from '@roboatc/show-protocol';
import {
  buildScenarioPlan,
  isSimScenarioName,
} from './scenarios.ts';
import { buildShowcaseMechCues } from './mechCues.ts';
import {
  MANAGED_SIM_SCENARIOS,
  ManagedSimControlServer,
  isManagedSimScenarioName,
  type ManagedSimScenarioName,
} from './managedFleet.ts';

interface Options {
  count: number;
  baseTeam: number;
  freeRun: boolean;
  scenario: ManagedSimScenarioName;
  seed: number;
  managedPort: number | null;
  autoStart: boolean;
  ntPortStart: number | null;
  dsPortStart: number | null;
}

function parseArgs(argv: string[]): Options {
  const opts: Options = {
    count: simTopology.count,
    baseTeam: simTopology.teamBase,
    freeRun: false,
    scenario: 'none',
    seed: 42,
    managedPort: null,
    autoStart: false,
    ntPortStart: null,
    dsPortStart: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--count') opts.count = Number(argv[++i]);
    else if (a === '--base-team') opts.baseTeam = Number(argv[++i]);
    else if (a === '--free-run') opts.freeRun = true;
    else if (a === '--auto-start') opts.autoStart = true;
    else if (a === '--managed-port') opts.managedPort = Number(argv[++i]);
    else if (a === '--nt-port-start') opts.ntPortStart = Number(argv[++i]);
    else if (a === '--ds-port-start') opts.dsPortStart = Number(argv[++i]);
    else if (a === '--scenario') {
      const val = String(argv[++i] ?? '');
      if (!isManagedSimScenarioName(val)) {
        console.error(`--scenario 无效值 "${val}"，可选：${MANAGED_SIM_SCENARIOS.join(' | ')}`);
        process.exit(1);
      }
      opts.scenario = val;
    } else if (a === '--seed') {
      opts.seed = Number(argv[++i]);
    }
  }
  return opts;
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  if (!Number.isInteger(opts.count) || opts.count < 1 || opts.count > 99) {
    console.error('--count 需要 1~99 的整数（端口派生自 team%100，>99 会撞端口）');
    process.exit(1);
  }
  if (!Number.isInteger(opts.baseTeam) || opts.baseTeam < 1) {
    console.error('--base-team 需要正整数队号');
    process.exit(1);
  }
  if (!Number.isInteger(opts.seed)) {
    console.error('--seed 需要整数');
    process.exit(1);
  }

  // ---- §10.12 托管控制端口模式 ----
  if (opts.managedPort !== null) {
    if (!Number.isInteger(opts.managedPort) || opts.managedPort < 0 || opts.managedPort > 65535) {
      console.error('--managed-port 需要 0~65535 的整数');
      process.exit(1);
    }
    const ctrlServer = new ManagedSimControlServer({
      host: '127.0.0.1',
      port: opts.managedPort,
      registerProcessSignals: true,
    });
    await ctrlServer.start();
    console.log(`fake-robot(managed): 控制服务就绪 → ${ctrlServer.controlUrl}`);
    if (opts.autoStart) {
      const st = await ctrlServer.fleet.start({
        baseTeam: opts.baseTeam,
        count: Math.min(9, opts.count),
        freeRun: opts.freeRun,
        scenario: opts.scenario === 'none' ? 'showcase-cues' : opts.scenario,
        seed: opts.seed,
        ...(opts.ntPortStart !== null ? { ntPortStart: opts.ntPortStart } : {}),
        ...(opts.dsPortStart !== null ? { dsPortStart: opts.dsPortStart } : {}),
        registerProcessSignals: false,
      });
      console.log(`  已自动启动 ${st.robots.length} 台仿真机队（scenario=${st.scenario}）`);
    }
    console.log('就绪。Ctrl-C 优雅退出并释放全部端口。');
    return;
  }

  // ---- 传统直启模式（100% 向后兼容） ----
  const teams = Array.from({ length: opts.count }, (_, i) => opts.baseTeam + i);
  const scenarioPlan =
    opts.scenario !== 'none' && opts.scenario !== 'showcase-cues' && isSimScenarioName(opts.scenario)
      ? buildScenarioPlan(opts.scenario, teams, opts.seed)
      : null;
  const showcaseCues = opts.scenario === 'showcase-cues' ? buildShowcaseMechCues(teams) : [];

  console.log(
    `fake-robot: 启动 ${opts.count} 台模拟机器人（队号 ${opts.baseTeam} 起，free-run=${opts.freeRun}，scenario=${opts.scenario}${scenarioPlan ? `，seed=${opts.seed}` : ''}）`,
  );
  if (scenarioPlan?.expectedConflictPoint) {
    console.log(
      `  场景预设交汇点：(${scenarioPlan.expectedConflictPoint.xM.toFixed(2)}m, ${scenarioPlan.expectedConflictPoint.yM.toFixed(2)}m)，预计交汇时刻 t=${((scenarioPlan.expectedCrossingShowUs ?? 0) / 1e6).toFixed(2)}s`,
    );
  }
  const robots: FakeRobot[] = [];
  for (let idx = 0; idx < teams.length; idx++) {
    const team = teams[idx]!;
    const script = scenarioPlan?.scripts.get(team);
    const ntPort = opts.ntPortStart !== null ? opts.ntPortStart + idx : simTopology.wsPortBase + (team % 100);
    const dsPort = opts.dsPortStart !== null ? opts.dsPortStart + idx : simTopology.robotDsControlPort(team);
    const robotCues = showcaseCues.filter((c) => !c.robots || c.robots.includes(team));
    const robot = new FakeRobot({
      team,
      port: ntPort,
      host: '127.0.0.1',
      dsPort,
      freeRun: opts.freeRun,
      ...(script ? { scenario: script } : {}),
      ...(robotCues.length > 0 ? { mechCues: robotCues } : {}),
    });
    await robot.start();
    robots.push(robot);
    const dsInfo = opts.freeRun ? '（free-run：无 DS 端点）' : `，DS 端点 :${dsPort}`;
    const roleInfo = script ? `，场景角色=${script.role}` : '';
    console.log(`  team ${team} → NT4 ws://127.0.0.1:${ntPort}${dsInfo}${roleInfo}`);
  }

  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    void Promise.allSettled(robots.map((r) => r.stop())).finally(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  if (!opts.freeRun) {
    console.log('运动受 DS 使能门控：npm run ds 启动 multi-DS，再在演控台 UI 中使能。');
  }
  console.log('就绪。Ctrl-C 退出。');
}

main().catch((err: unknown) => {
  console.error('fake-robot 启动失败:', err);
  process.exit(1);
});
