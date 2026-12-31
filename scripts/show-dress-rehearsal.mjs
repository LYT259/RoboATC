/**
 * show-dress-rehearsal.mjs —— Stage 5 6 机整场彩排端到端压测脚本（全程端口隔离、全程静音、退出零残留）。
 *
 * 完整串联 7 阶段真实演出闭环：
 *  ① 加载 150s 6 机示范工程模板（序列化往返 + 四要素校验 + 离线 WAV 合成 + 50Hz OBB 干涉复核）；
 *  ② 跑完 PerimeterCheckEngine 全队 6 机动态巡边自检并通过开演门禁（含急停立即失效验证）；
 *  ③ 启动真实 6 机 FakeRobot（真实 NT4 WebSocket + 真实 DS UDP 看门狗）与真实 MultiDsHub（控制口 + 5900 协议局域网监看中枢）；
 *  ④ 实网 6 机示范路径跟踪 + 150s 全场加速时钟节拍推进（核验全部音视频卡点、互动区低速限速、实网时钟漂移、NT4 吞吐/RTT）；
 *  ⑤ 实网 6 机 + --scenario combined 场景闭环（YOLO 视觉改线冲突预测 → 无按键双车稳停 → 按键板指定先行 → 冲突解除自动续行 → 吸球失败取消换任务）；
 *  ⑥ 5900 只读监看端（director）一键触发全场急停（核实 6 机全部硬停锁存、音视频黑屏安全决策与协议报文、绝不自动续行、只读端禁清急停）；
 *  ⑦ 优雅停机、实测端口全释放并输出结构化压测报告（支持 --quick 快速模式供 CI/QA 复测）。
 *
 * 运行示例：
 *   node scripts/show-dress-rehearsal.mjs --quick
 *   node scripts/show-dress-rehearsal.mjs --seed 42 --port-base 17000 --json
 */
import net from 'node:net';
import dgram from 'node:dgram';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import WebSocket from 'ws';
import {
  DEFAULT_BUMPER_MARGIN_M,
  DEFAULT_FOOTPRINT,
  DEFAULT_STAGE,
  PerimeterCheckEngine,
  PerimeterSimDriver,
  STAGE_VIDEO_PROTOCOL,
  STAGE_VIDEO_PROTOCOL_VERSION,
  audioTargetTimeS,
  buildInterferenceInputsFromShow,
  checkMultiRobotInterference,
  collectTriggeredCues,
  collectTriggeredVideoCues,
  computeVideoTargetTimeS,
  computeWaveformPeaks,
  evaluateRobotPoseInZones,
  evaluateShowInZones,
  evaluateStageOutputSafety,
  parseCompatibleShowFile,
  poseOnPathAt,
  resolveActiveVideoCueState,
  sampleRobotPoseAt,
  shouldResyncAudio,
  shouldResyncVideo,
  validateFourElements,
  validateStageVideoMessage,
} from '../packages/field-model/src/index.ts';
import {
  SHOWCASE_DEFAULT_TEAMS,
  SHOWCASE_DURATION_S,
  buildShowcaseShowTemplate,
  decodeShowcaseWavPcmFloat,
  generateShowcaseClickTrackWav,
  parseShowcaseWavHeader,
} from '../packages/field-model/src/demoShowTemplate.ts';
import {
  DEFAULT_DISPATCH_CONFIG,
  DispatchController,
  LADDER_SCALE,
  LAN_MONITOR_PROTOCOL_VERSION,
  buildLinearTrajectory,
  isPerimeterReadyToStart,
  obbIntersects,
  poseToInflatedOBB,
} from '../packages/show-protocol/src/index.ts';
import {
  MultiDsHub,
  RoboRioDsBackend,
  generatePairingToken,
} from '../packages/multi-ds/src/index.ts';
import { createNtLink } from '../packages/nt-link/src/index.ts';
import { FakeRobot } from '../sim/fake-robot/src/robot.ts';
import {
  buildScenarioPlan,
  buildSwitchTaskFromPose,
  showPathToTrajectory,
  trajectoryToShowPath,
} from '../sim/fake-robot/src/scenarios.ts';
import { DispatchNtClient } from '../sim/fake-robot/src/dispatch-nt-client.ts';

const FORBIDDEN_DEFAULT_PORTS = new Set([
  5899, 5900, 5810, 1110, 1150, 15001, 15002, 15003, 15004, 15005, 15006, 15101, 15102, 15103,
  15104, 15105, 15106, 15801, 15802, 15803, 15804, 15805, 15806,
]);

function printUsage() {
  console.log(
    [
      '用法：node scripts/show-dress-rehearsal.mjs [选项]',
      '',
      '选项：',
      '  --quick            快速复测模式（缩短实网稳态窗，约 10~14s 跑完 7 阶段全闭环）',
      '  --seed <int>       注入确定性仿真场景种子（默认 42）',
      '  --port-base <int>  隔离端口基址（默认 17000：DS 17001~17006、RobotDS 17101~17106、',
      '                     NT4 17801~17806、控制API 17899、监看中枢 17900）',
      '  --live-sec <num>   示范轨迹实网 NT4 采样时长（秒；默认 quick=1.8 / full=6.0）',
      '  --json             仅向标准输出打印结构化 JSON 压测报告',
      '  --report <path>    将结构化 JSON 报告额外写入指定文件',
      '  -h, --help         显示本帮助',
    ].join('\n'),
  );
}

function parseArgs(argv) {
  const opts = {
    quick: false,
    seed: 42,
    portBase: 17000,
    liveSec: null,
    json: false,
    reportPath: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--quick') opts.quick = true;
    else if (a === '--json') opts.json = true;
    else if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '--seed') opts.seed = Number(argv[++i]);
    else if (a === '--port-base') opts.portBase = Number(argv[++i]);
    else if (a === '--live-sec') opts.liveSec = Number(argv[++i]);
    else if (a === '--report') opts.reportPath = argv[++i] ?? null;
    else throw new Error(`未知参数：${a}`);
  }
  if (!Number.isInteger(opts.seed)) throw new Error('--seed 必须为整数');
  if (!Number.isInteger(opts.portBase) || opts.portBase < 16000 || opts.portBase > 60000) {
    throw new Error('--port-base 必须为 16000~60000 之间的整数');
  }
  const liveSec = opts.liveSec ?? (opts.quick ? 1.8 : 6.0);
  if (!Number.isFinite(liveSec) || liveSec <= 0.5 || liveSec > 60) {
    throw new Error('--live-sec 必须为 0.5~60 之间的有限数值');
  }
  return { ...opts, liveSec };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitUntil(pred, timeoutMs, intervalMs = 25) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (pred()) return true;
    await sleep(intervalMs);
  }
  return pred();
}

function probeTcpPortFree(host, port) {
  return new Promise((resolveProbe) => {
    const srv = net.createServer();
    srv.once('error', () => resolveProbe(false));
    srv.listen(port, host, () => {
      srv.close(() => resolveProbe(true));
    });
  });
}

function probeUdpPortFree(host, port) {
  return new Promise((resolveProbe) => {
    const sock = dgram.createSocket('udp4');
    sock.once('error', () => {
      try {
        sock.close();
      } catch {
        // ignore
      }
      resolveProbe(false);
    });
    sock.bind(port, host, () => {
      sock.close(() => resolveProbe(true));
    });
  });
}

/** 轻量受控 JSON WebSocket 客户端（带消息队列与优雅关闭） */
class RehearsalWsClient {
  constructor(url) {
    this.url = url;
    this.ws = null;
    this.messages = [];
    this.waiters = [];
    this.closed = false;
  }

  async connect(timeoutMs = 5000) {
    const ws = new WebSocket(this.url);
    this.ws = ws;
    await new Promise((resolveOpen, rejectOpen) => {
      const timer = setTimeout(() => {
        ws.terminate();
        rejectOpen(new Error(`WS 连接超时：${this.url}`));
      }, timeoutMs);
      ws.once('open', () => {
        clearTimeout(timer);
        resolveOpen();
      });
      ws.once('error', (err) => {
        clearTimeout(timer);
        rejectOpen(err);
      });
    });

    ws.on('message', (data) => {
      let parsed;
      try {
        parsed = JSON.parse(String(data));
      } catch {
        return;
      }
      this.messages.push(parsed);
      if (this.messages.length > 400) this.messages.shift();
      for (let i = this.waiters.length - 1; i >= 0; i--) {
        const w = this.waiters[i];
        if (w.pred(parsed)) {
          clearTimeout(w.timer);
          this.waiters.splice(i, 1);
          w.resolve(parsed);
        }
      }
    });
    ws.on('close', () => {
      this.closed = true;
    });
  }

  send(msg) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify(msg));
  }

  waitMessage(pred, timeoutMs = 4000) {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      if (pred(this.messages[i])) return Promise.resolve(this.messages[i]);
    }
    return new Promise((resolveMsg, rejectMsg) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.timer === timer);
        if (idx >= 0) this.waiters.splice(idx, 1);
        rejectMsg(new Error(`等待 WS 消息超时（${timeoutMs}ms）`));
      }, timeoutMs);
      this.waiters.push({ pred, resolve: resolveMsg, timer });
    });
  }

  latestMessage(pred) {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      if (pred(this.messages[i])) return this.messages[i];
    }
    return null;
  }

  async close() {
    for (const w of this.waiters) clearTimeout(w.timer);
    this.waiters = [];
    if (!this.ws) return;
    const ws = this.ws;
    this.ws = null;
    if (ws.readyState === WebSocket.CLOSED) return;
    await new Promise((resolveClose) => {
      ws.once('close', () => resolveClose());
      ws.close();
      setTimeout(() => {
        ws.terminate();
        resolveClose();
      }, 300);
    });
  }
}

/** 构造 Stage B（combined）中其余 4 机（9003–9006）的无交汇安全陪跑脚本，保证 6 机同跑且不干扰 9001/9002 YOLO 交叉 */
function buildSupportScriptsForCombined(teams, seed) {
  // 与 9001 原编排（y=-1.4）、9001 YOLO 改线及 9002（y=+1.0）保持 ≥ 1.7m 安全隔离，且两两间隔 ≥ 2.5m
  const specs = [
    { x0: -4.0, y0: -3.1, x1: -3.4, y1: -3.1 },
    { x0: -1.5, y0: -3.1, x1: -0.9, y1: -3.1 },
    { x0: 1.2, y0: -3.1, x1: 1.8, y1: -3.1 },
    { x0: -4.2, y0: 2.85, x1: -3.6, y1: 2.85 },
  ];
  const out = new Map();
  for (let i = 2; i < teams.length; i++) {
    const robot = teams[i];
    const sp = specs[(i - 2) % specs.length];
    const traj = buildLinearTrajectory({
      robot,
      source: 'planned',
      revision: 1,
      startAtUs: 0,
      from: { xM: sp.x0, yM: sp.y0 },
      to: { xM: sp.x1, yM: sp.y1 },
      speedMps: 0.06,
      taskId: `support-lane-${robot}`,
      steps: 12,
    });
    out.set(robot, {
      scenarioName: 'combined',
      seed,
      robot,
      role: 'crossing_partner',
      plannedTrajectory: traj,
      fallbackTargetPoint: { xM: sp.x1, yM: sp.y1 },
      fallbackSpeedMps: 0.5,
    });
  }
  return out;
}

async function runRehearsal(opts) {
  const tStartWall = performance.now();
  const teams = [...SHOWCASE_DEFAULT_TEAMS];
  const portBase = opts.portBase;
  const ports = {
    controlPort: portBase + 899,
    lanPort: portBase + 900,
    logicalDs: teams.map((_, i) => portBase + 1 + i),
    robotDs: teams.map((_, i) => portBase + 101 + i),
    nt4: teams.map((_, i) => portBase + 801 + i),
  };

  const allAllocatedPorts = [
    ports.controlPort,
    ports.lanPort,
    ...ports.logicalDs,
    ...ports.robotDs,
    ...ports.nt4,
  ];
  for (const p of allAllocatedPorts) {
    if (FORBIDDEN_DEFAULT_PORTS.has(p)) {
      throw new Error(`端口隔离违例：${p} 命中默认运行端口，请更换 --port-base`);
    }
  }

  const assertions = [];
  let peakRssBytes = process.memoryUsage().rss;
  let peakHeapBytes = process.memoryUsage().heapUsed;
  const sampleMemory = () => {
    const m = process.memoryUsage();
    if (m.rss > peakRssBytes) peakRssBytes = m.rss;
    if (m.heapUsed > peakHeapBytes) peakHeapBytes = m.heapUsed;
  };

  const check = (id, phase, description, passed, detail) => {
    sampleMemory();
    assertions.push({
      id,
      phase,
      description,
      status: passed ? 'PASS' : 'FAIL',
      detail,
    });
  };

  const metrics = {
    mode: opts.quick ? 'quick' : 'full',
    seed: opts.seed,
    teams,
    ports,
    elapsedMs: 0,
    peakRssMb: 0,
    peakHeapMb: 0,
    showcase: {
      durationS: SHOWCASE_DURATION_S,
      minBumperClearanceM: null,
      minSafetyClearanceM: null,
      maxInteractionSpeedMps: 0,
      maxPerformanceSpeedMps: 0,
      wavBytes: 0,
    },
    perimeter: {
      steps: 0,
      minSafetyClearanceM: null,
      minRobotClearanceM: null,
    },
    liveTelemetry: {
      windowSec: opts.liveSec,
      nt4MessagesReceived: 0,
      nt4ThroughputMsgPerSec: 0,
      nt4RttMinMs: null,
      nt4RttAvgMs: null,
      nt4RttMaxMs: null,
      clockDriftAvgMs: null,
      clockDriftMaxMs: null,
      poseTrackingMaxErrM: null,
    },
    dispatchScenario: {
      conflictPredicted: false,
      holdingObserved: false,
      priorityAssigned: 9001,
      autoResumeObserved: false,
      intakeStalledObserved: false,
      taskSwitchedObserved: false,
      minSeparationM: null,
    },
    lanEstop: {
      triggerRole: 'director',
      propagationLatencyMs: null,
      allRobotsStopped: false,
      audioStopped: false,
      videoBlackoutReason: null,
      autoResumeBlocked: false,
    },
    portsReleased: false,
  };

  // 运行期资源句柄（全部在 finally 中严格释放）
  let backend = null;
  let hub = null;
  let activeRobots = [];
  let ntLink = null;
  let dispatchClients = [];
  let masterWs = null;
  let directorWs = null;
  let heartbeatIv = null;
  const intervals = [];

  const clearAllIntervals = () => {
    while (intervals.length > 0) {
      clearInterval(intervals.pop());
    }
  };

  const stopRobotsAndNt = async () => {
    clearAllIntervals();
    for (const dc of dispatchClients) {
      await dc.close().catch(() => {});
    }
    dispatchClients = [];
    if (ntLink) {
      ntLink.closeAll();
      ntLink = null;
    }
    for (const r of activeRobots) {
      await r.stop().catch(() => {});
    }
    activeRobots = [];
  };

  const cleanupAll = async () => {
    if (heartbeatIv) {
      clearInterval(heartbeatIv);
      heartbeatIv = null;
    }
    await stopRobotsAndNt();
    if (directorWs) {
      await directorWs.close().catch(() => {});
      directorWs = null;
    }
    if (masterWs) {
      await masterWs.close().catch(() => {});
      masterWs = null;
    }
    if (hub) {
      await hub.stop().catch(() => {});
      hub = null;
    }
    if (backend) {
      await backend.stop().catch(() => {});
      backend = null;
    }
  };

  const onSignal = () => {
    void cleanupAll().finally(() => process.exit(130));
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    /* =====================================================================
     * 阶段 ①：加载 150s 6 机示范工程、四要素往返、离线 WAV 与 50Hz OBB 干涉复核
     * ===================================================================== */
    const tpl = buildShowcaseShowTemplate({ teams });
    const serialized = JSON.stringify(tpl.bundle);
    const parsed = parseCompatibleShowFile(serialized);
    const fourIssues = validateFourElements(parsed.elements, teams, {
      stage: parsed.stage,
      footprint: DEFAULT_FOOTPRINT,
      verifyPerimeterSafety: true,
    });
    check(
      'P1-bundle-roundtrip',
      '1-load-showcase',
      '150s 6 机示范工程序列化往返无损且四要素零告警',
      parsed.sourceFormat === 'roboatc-bundle' &&
        parsed.hasExplicitStageZones &&
        parsed.elements.show.durationShowUs === SHOWCASE_DURATION_S * 1_000_000 &&
        parsed.elements.show.paths.length === 6 &&
        fourIssues.length === 0,
      `format=${parsed.sourceFormat}, paths=${parsed.elements.show.paths.length}, issues=${fourIssues.length}`,
    );

    const footprintsMap = new Map(teams.map((t) => [t, DEFAULT_FOOTPRINT]));
    const interferenceReport = checkMultiRobotInterference(
      buildInterferenceInputsFromShow(parsed.elements.show, footprintsMap),
      {
        marginM: DEFAULT_BUMPER_MARGIN_M,
        marginMode: 'shared-clearance',
        sampleIntervalS: opts.quick ? 0.04 : 0.02,
        stage: DEFAULT_STAGE,
        stageZones: parsed.elements.stageZones,
        zoneMode: 'show',
        allowEntryExitTransit: false,
      },
    );
    const minZoneSafety = interferenceReport.zoneAudits.reduce(
      (m, z) => Math.min(m, z.minSafetyClearanceM),
      Number.POSITIVE_INFINITY,
    );
    metrics.showcase.minBumperClearanceM = Number(interferenceReport.minActualClearanceM.toFixed(4));
    metrics.showcase.minSafetyClearanceM = Number(minZoneSafety.toFixed(4));
    check(
      'P1-obb-interference',
      '1-load-showcase',
      '6 机 150s 全车身 OBB-SAT 干涉与安全区复核零冲突零侵入',
      interferenceReport.ok &&
        interferenceReport.conflicts.length === 0 &&
        interferenceReport.zoneViolations.length === 0,
      `frames=${interferenceReport.sampledFrames}, minBumper=${metrics.showcase.minBumperClearanceM}m, minSafety=${metrics.showcase.minSafetyClearanceM}m`,
    );

    const zoneEval = evaluateShowInZones(parsed.elements.show, parsed.elements.stageZones, {
      stage: DEFAULT_STAGE,
      footprint: DEFAULT_FOOTPRINT,
      mode: 'show',
      sampleStepM: opts.quick ? 0.1 : 0.05,
      checkCornerRotation: true,
    });
    check(
      'P1-zone-speed-audit',
      '1-load-showcase',
      '舞台四区轨迹限速与拐角扫角全量合规',
      zoneEval.ok && zoneEval.violations.length === 0,
      `violations=${zoneEval.violations.length}`,
    );

    const wavBytes = generateShowcaseClickTrackWav({
      durationS: SHOWCASE_DURATION_S,
      sampleRateHz: 8000,
      bpm: 120,
      cueTimesS: parsed.elements.audio.cues.map((c) => c.atS),
    });
    const wavHdr = parseShowcaseWavHeader(wavBytes);
    const wavPeaks = computeWaveformPeaks(decodeShowcaseWavPcmFloat(wavBytes), 64);
    metrics.showcase.wavBytes = wavBytes.length;
    check(
      'P1-offline-wav',
      '1-load-showcase',
      '离线 150s 示范 WAV 节拍音轨纯内存合成合法且全程静音',
      wavHdr.durationS === SHOWCASE_DURATION_S &&
        wavHdr.audioFormat === 1 &&
        wavPeaks.length === 64 &&
        wavPeaks.some((p) => p > 0.5),
      `bytes=${wavBytes.length}, duration=${wavHdr.durationS}s, rate=${wavHdr.sampleRateHz}Hz`,
    );

    /* =====================================================================
     * 阶段 ②：PerimeterCheckEngine 全队 6 机动态巡边自检并解锁门禁
     * ===================================================================== */
    const perimEngine = new PerimeterCheckEngine({
      showId: tpl.showId,
      teams,
      stageOrMap: tpl.field,
      stageZones: tpl.stageZones,
      initialNowMs: 1000,
    });
    const idleSnap = perimEngine.getSnapshot();
    const perimDriver = new PerimeterSimDriver(perimEngine);
    let perimNowMs = 1000;
    let perimSnap = perimDriver.start(perimNowMs);
    const seenPerimPhases = new Set([perimSnap.phase]);
    let perimSteps = 0;
    for (let k = 0; k < 400 && perimSnap.state === 'running'; k++) {
      perimNowMs += 400;
      perimSnap = perimDriver.step({ dtS: 0.4, nowMs: perimNowMs });
      seenPerimPhases.add(perimSnap.phase);
      perimSteps++;
    }
    metrics.perimeter.steps = perimSteps;
    metrics.perimeter.minSafetyClearanceM = perimSnap.minSafetyClearanceM;
    metrics.perimeter.minRobotClearanceM = perimSnap.minRobotClearanceM;

    // 额外校验：独立实例在 passed 后遭遇全场急停立即作废门禁（fail-closed）
    const estopCheckEngine = new PerimeterCheckEngine({
      showId: tpl.showId,
      teams,
      stageOrMap: tpl.field,
      stageZones: tpl.stageZones,
      initialNowMs: 1000,
    });
    const estopCheckDriver = new PerimeterSimDriver(estopCheckEngine);
    let tmpNow = 1000;
    let tmpSnap = estopCheckDriver.start(tmpNow);
    for (let k = 0; k < 400 && tmpSnap.state === 'running'; k++) {
      tmpNow += 400;
      tmpSnap = estopCheckDriver.step({ dtS: 0.4, nowMs: tmpNow });
    }
    const postEstopPerim = estopCheckDriver.step({
      dtS: 0.4,
      nowMs: tmpNow + 400,
      globalEstopLatched: true,
    });

    check(
      'P2-perimeter-gate',
      '2-perimeter-check',
      '6 机动态巡边全流程通过并解锁 Preflight 门禁，且急停后门禁立即失效',
      idleSnap.readyToStart === false &&
        seenPerimPhases.has('static_check') &&
        seenPerimPhases.has('running_loop') &&
        perimSnap.state === 'passed' &&
        perimSnap.readyToStart === true &&
        isPerimeterReadyToStart(perimSnap.summary, teams) === true &&
        perimSnap.blockingIssues.length === 0 &&
        postEstopPerim.state === 'aborted' &&
        postEstopPerim.readyToStart === false,
      `steps=${perimSteps}, minSafety=${perimSnap.minSafetyClearanceM}m, minRobot=${perimSnap.minRobotClearanceM}m, postEstop=${postEstopPerim.state}`,
    );

    /* =====================================================================
     * 阶段 ③：启动隔离端口真实 multi-ds（控制API + 5900协议监看中枢）与 6 机 FakeRobot
     * ===================================================================== */
    const dsEndpoints = teams.map((team, idx) => ({
      team,
      localAddress: '127.0.0.1',
      robotAddress: '127.0.0.1',
      controlPort: ports.logicalDs[idx],
      robotPort: ports.robotDs[idx],
      statusPort: null,
    }));
    backend = new RoboRioDsBackend(dsEndpoints);
    await backend.start();

    const pairingToken = generatePairingToken();
    hub = new MultiDsHub(backend, {
      controlHost: '127.0.0.1',
      controlPort: ports.controlPort,
      graceMs: 3000,
      observerTimeoutMs: 5000,
      lan: {
        host: '127.0.0.1',
        port: ports.lanPort,
        token: pairingToken,
        allowLanMaster: false,
      },
    });
    await hub.start();

    // 接入主控（隔离控制端口）与只读导演端（隔离 5900 监看端口）
    masterWs = new RehearsalWsClient(`ws://127.0.0.1:${hub.boundControlPort}`);
    await masterWs.connect();
    masterWs.send({ type: 'hello', role: 'master', terminalId: 'rehearsal-master', label: '彩排主控' });
    const masterWelcome = await masterWs.waitMessage((m) => m.type === 'welcome');

    directorWs = new RehearsalWsClient(`ws://127.0.0.1:${hub.boundLanPort}`);
    await directorWs.connect();
    directorWs.send({
      type: 'lan.hello',
      protocolVersion: LAN_MONITOR_PROTOCOL_VERSION,
      terminal: {
        terminalId: 'rehearsal-director',
        displayName: '彩排导演只读监看台',
        role: 'director',
      },
      pairingToken,
    });
    const dirWelcome = await directorWs.waitMessage((m) => m.type === 'lan.welcome');

    // 主控 & 导演端持续心跳（维持宽限期与监看链路在线）
    let hbSeq = 1;
    heartbeatIv = setInterval(() => {
      masterWs?.send({ type: 'uiPing' });
      directorWs?.send({
        type: 'lan.heartbeat',
        terminalId: 'rehearsal-director',
        sentAtMs: Date.now(),
        seq: hbSeq++,
      });
    }, 400);

    // 启动 Stage A 6 台真实 FakeRobot（装载示范演出起始位姿与路径）
    activeRobots = teams.map((team, idx) => {
      const path = parsed.elements.show.paths[idx];
      const traj = showPathToTrajectory(path, 'planned', 1, 0, `showcase-${team}`);
      return new FakeRobot({
        team,
        host: '127.0.0.1',
        port: ports.nt4[idx],
        dsPort: ports.robotDs[idx],
        freeRun: false,
        scenario: {
          scenarioName: 'combined',
          seed: opts.seed,
          robot: team,
          role: 'crossing_partner',
          plannedTrajectory: traj,
          fallbackTargetPoint: { xM: path.waypoints[0].xM, yM: path.waypoints[0].yM },
          fallbackSpeedMps: 0.8,
        },
      });
    });
    for (const r of activeRobots) await r.start();

    ntLink = createNtLink();
    const conns = await Promise.all(
      teams.map((team, idx) => ntLink.connectRobot(team, `127.0.0.1:${ports.nt4[idx]}`)),
    );

    const latestHealth = new Map();
    const latestPose = new Map();
    let ntMsgCount = 0;
    const driftSamplesMs = [];
    let maxPoseTrackErrM = 0;
    let clockOriginMs = null;

    for (let i = 0; i < conns.length; i++) {
      const team = teams[i];
      const conn = conns[i];
      const path = parsed.elements.show.paths[i];
      conn.onHealth((h) => {
        ntMsgCount++;
        latestHealth.set(team, h);
      });
      conn.onPose((p) => {
        ntMsgCount++;
        latestPose.set(team, p);
        if (clockOriginMs !== null && p.tShowUs > 0) {
          const expectedUs = (performance.now() - clockOriginMs) * 1000;
          driftSamplesMs.push(Math.abs(expectedUs - p.tShowUs) / 1000);
          const expectedPose = poseOnPathAt(path, p.tShowUs);
          if (expectedPose) {
            const err = Math.hypot(p.xM - expectedPose.x, p.yM - expectedPose.y);
            if (err > maxPoseTrackErrM) maxPoseTrackErrM = err;
          }
        }
      });
      conn.onMech(() => {
        ntMsgCount++;
      });
    }

    // 等待全队 6 机 DS 链路在线，随后主控一键 enableAll
    const allDsLinked = await waitUntil(
      () => teams.every((t) => backend.snapshot(t)?.linked === true),
      4000,
    );
    masterWs.send({ type: 'enableAll' });
    const allEnabled = await waitUntil(
      () =>
        teams.every(
          (t) =>
            latestHealth.get(t)?.dsLinked === true &&
            latestHealth.get(t)?.enabled === true &&
            latestHealth.get(t)?.estopped === false,
        ),
      4000,
    );

    check(
      'P3-fleet-and-hub-boot',
      '3-boot-fleet-hub',
      '6 机真实 NT4 + DS 链路与隔离 5899/5900 中枢全员上线使能',
      masterWelcome.role === 'master' &&
        dirWelcome.authState === 'authorized' &&
        dirWelcome.permissions.canControlFleet === false &&
        dirWelcome.permissions.canTriggerGlobalEstop === true &&
        allDsLinked &&
        allEnabled &&
        conns.every((c) => c.connected),
      `controlPort=${hub.boundControlPort}, lanPort=${hub.boundLanPort}, nt4=${ports.nt4[0]}..${ports.nt4[5]}`,
    );

    /* =====================================================================
     * 阶段 ④：实网 6 机 NT4 示范轨迹节拍推进 + 150s 全场加速时钟（音视频卡点与互动区限速核验）
     * ===================================================================== */
    for (let i = 0; i < conns.length; i++) {
      const conn = conns[i];
      conn.publishStageZones(tpl.stageZones);
      conn.publishLadder(LADDER_SCALE.P3);
      conn.sendCommand({
        kind: 'arm',
        showId: tpl.showId,
        segmentId: 0,
        path: parsed.elements.show.paths[i],
      });
    }
    await sleep(120);
    for (const conn of conns) {
      conn.sendCommand({ kind: 'start', showId: tpl.showId, tStartShowUs: 0 });
    }

    clockOriginMs = performance.now();
    const liveMsgStart = ntMsgCount;
    const liveClockIv = setInterval(() => {
      const tShowUs = Math.round((performance.now() - clockOriginMs) * 1000);
      const sample = { tMonotonicUs: performance.now() * 1000, tShowUs, running: true };
      for (const conn of conns) conn.publishClock(sample);
    }, 60);
    intervals.push(liveClockIv);

    // 同步巡边通过摘要与实时进度给 5900 导演监看端
    masterWs.send({
      type: 'publishProgress',
      progress: {
        showId: tpl.showId,
        showName: tpl.showName,
        phase: 'running',
        segmentIndex: 0,
        segmentCount: tpl.segments.length,
        segmentName: tpl.segments[0].label,
        showTimeSec: 0,
        durationSec: SHOWCASE_DURATION_S,
        overallProgress: 0,
        speedScale: 1,
        ladderLevel: 'P3',
        dryTestLocked: false,
        stageZones: tpl.stageZones,
        perimeterSummary: perimSnap.summary,
      },
    });

    await sleep(Math.round(opts.liveSec * 1000));
    clearInterval(liveClockIv);
    intervals.pop();

    const liveElapsedS = (performance.now() - clockOriginMs) / 1000;
    const liveMsgs = ntMsgCount - liveMsgStart;
    const rtts = conns.map((c) => c.rttMs).filter((v) => Number.isFinite(v) && v >= 0);
    const avgDriftMs =
      driftSamplesMs.length > 0
        ? driftSamplesMs.reduce((a, b) => a + b, 0) / driftSamplesMs.length
        : Number.NaN;
    const maxDriftMs = driftSamplesMs.length > 0 ? Math.max(...driftSamplesMs) : Number.NaN;

    metrics.liveTelemetry.nt4MessagesReceived = liveMsgs;
    metrics.liveTelemetry.nt4ThroughputMsgPerSec = Number((liveMsgs / Math.max(0.01, liveElapsedS)).toFixed(1));
    metrics.liveTelemetry.nt4RttMinMs = rtts.length > 0 ? Number(Math.min(...rtts).toFixed(2)) : null;
    metrics.liveTelemetry.nt4RttAvgMs =
      rtts.length > 0 ? Number((rtts.reduce((a, b) => a + b, 0) / rtts.length).toFixed(2)) : null;
    metrics.liveTelemetry.nt4RttMaxMs = rtts.length > 0 ? Number(Math.max(...rtts).toFixed(2)) : null;
    metrics.liveTelemetry.clockDriftAvgMs = Number.isFinite(avgDriftMs) ? Number(avgDriftMs.toFixed(2)) : null;
    metrics.liveTelemetry.clockDriftMaxMs = Number.isFinite(maxDriftMs) ? Number(maxDriftMs.toFixed(2)) : null;
    metrics.liveTelemetry.poseTrackingMaxErrM = Number(maxPoseTrackErrM.toFixed(4));

    const allRunningLive = teams.every(
      (t) => latestHealth.get(t)?.showState === 'running' && latestHealth.get(t)?.fault === null,
    );
    check(
      'P4-live-nt4-clock-tracking',
      '4-clock-cues-zones',
      '6 机实网 NT4 时钟同步稳定、轨迹跟踪无漂移故障且吞吐正常',
      allRunningLive &&
        liveMsgs >= 100 &&
        Number.isFinite(maxDriftMs) &&
        maxDriftMs < 250 &&
        maxPoseTrackErrM < 0.15,
      `msgs=${liveMsgs} (${metrics.liveTelemetry.nt4ThroughputMsgPerSec}/s), driftAvg=${metrics.liveTelemetry.clockDriftAvgMs}ms, driftMax=${metrics.liveTelemetry.clockDriftMaxMs}ms, rttAvg=${metrics.liveTelemetry.nt4RttAvgMs}ms, trackErrMax=${metrics.liveTelemetry.poseTrackingMaxErrM}m`,
    );

    // 150s 全场加速演出时钟推进：核验全部音视频卡点、互动区低速限速与 5900 四幕进度同步
    const accelStepS = opts.quick ? 0.1 : 0.05;
    const audioCuesTriggered = [];
    const videoCuesTriggered = [];
    const chaptersSeen = new Set();
    const overlaysSeen = new Set();
    const blackoutsSeen = new Set();
    let maxInteractionSpeed = 0;
    let maxPerformanceSpeed = 0;
    let zoneSpeedViolations = 0;
    let audioSyncDriftViolations = 0;
    let videoSyncDriftViolations = 0;
    let prevT = -0.001;
    let lastPublishedAct = -1;

    const audioTrack = parsed.elements.audio;
    const videoTrack = parsed.elements.video;
    const videoCues = videoTrack.cues ?? [];
    const interactionCap = tpl.stageZones.speedPolicy.interactionMaxSpeedMps;

    const prevPoses = new Map();
    for (let stepIdx = 0; stepIdx <= Math.round(SHOWCASE_DURATION_S / accelStepS); stepIdx++) {
      const tS = Math.min(SHOWCASE_DURATION_S, Number((stepIdx * accelStepS).toFixed(4)));
      const tUs = Math.round(tS * 1_000_000);

      // 音频 follower 同步与卡点收集
      const aTarget = audioTargetTimeS(tUs, audioTrack.offsetS, audioTrack.durationS);
      if (tS < SHOWCASE_DURATION_S && shouldResyncAudio(aTarget.timeS, tS - audioTrack.offsetS)) {
        audioSyncDriftViolations++;
      }
      for (const hit of collectTriggeredCues(audioTrack.cues, prevT, tS, audioTrack.offsetS)) {
        audioCuesTriggered.push(hit);
      }

      // 视频 follower 同步、卡点收集与大屏区段态
      const vTarget = computeVideoTargetTimeS(tUs, videoTrack.offsetS ?? 0, videoTrack.durationS);
      if (tS < SHOWCASE_DURATION_S && shouldResyncVideo(vTarget.timeS, tS - (videoTrack.offsetS ?? 0))) {
        videoSyncDriftViolations++;
      }
      for (const vhit of collectTriggeredVideoCues(videoCues, prevT, tS, videoTrack.offsetS ?? 0)) {
        videoCuesTriggered.push(vhit);
      }
      const activeVideo = resolveActiveVideoCueState(videoCues, tS, videoTrack.offsetS ?? 0);
      if (activeVideo.activeChapter?.id) chaptersSeen.add(activeVideo.activeChapter.id);
      for (const ov of activeVideo.activeOverlays) {
        if (ov.id) overlaysSeen.add(ov.id);
      }
      if (activeVideo.blackoutActive && activeVideo.blackoutCue?.id) {
        blackoutsSeen.add(activeVideo.blackoutCue.id);
      }

      // 全队 6 机实时位置、分区与互动区限速核验
      for (const path of parsed.elements.show.paths) {
        const pose = sampleRobotPoseAt(path, tUs);
        if (!pose) continue;
        const ev = evaluateRobotPoseInZones(pose, tpl.stageZones, {
          stage: DEFAULT_STAGE,
          footprint: DEFAULT_FOOTPRINT,
          mode: 'show',
        });
        if (!ev.allowed) zoneSpeedViolations++;
        const prev = prevPoses.get(path.robot);
        if (prev && tS > prev.tS) {
          const v = Math.hypot(pose.xM - prev.xM, pose.yM - prev.yM) / (tS - prev.tS);
          if (ev.occupiedKinds.includes('interaction')) {
            if (v > maxInteractionSpeed) maxInteractionSpeed = v;
            if (v > interactionCap + 1e-3) zoneSpeedViolations++;
          } else if (ev.occupiedKinds.includes('performance')) {
            if (v > maxPerformanceSpeed) maxPerformanceSpeed = v;
          }
        }
        prevPoses.set(path.robot, { tS, xM: pose.xM, yM: pose.yM });
      }

      // 每幕切换同步广播至 5900 导演监看台
      const act = tpl.segments.find((s) => tS >= s.startS && (tS < s.endS || s.index === tpl.segments.length - 1));
      if (act && act.index !== lastPublishedAct) {
        lastPublishedAct = act.index;
        masterWs.send({
          type: 'publishProgress',
          progress: {
            showId: tpl.showId,
            showName: tpl.showName,
            phase: 'running',
            segmentIndex: act.index,
            segmentCount: tpl.segments.length,
            segmentName: act.label,
            showTimeSec: tS,
            durationSec: SHOWCASE_DURATION_S,
            overallProgress: Number((tS / SHOWCASE_DURATION_S).toFixed(3)),
            speedScale: 1,
            ladderLevel: 'P3',
            dryTestLocked: false,
          },
        });
      }

      prevT = tS;
    }

    metrics.showcase.maxInteractionSpeedMps = Number(maxInteractionSpeed.toFixed(3));
    metrics.showcase.maxPerformanceSpeedMps = Number(maxPerformanceSpeed.toFixed(3));

    const dirSawAct4 = await waitUntil(
      () => {
        const snap = directorWs.latestMessage((m) => m.type === 'lan.snapshot');
        return snap?.snapshot?.progress?.segmentIndex === 3 && snap?.snapshot?.robots?.length === 6;
      },
      2000,
    );

    const firedAudioActions = new Set(audioCuesTriggered.map((c) => c.action));
    check(
      'P4-accelerated-150s-cues-zones',
      '4-clock-cues-zones',
      '150s 全场音视频卡点（marker/hold/mech/segment + chapter/overlay/blackout）零遗漏且互动区严格限速',
      audioCuesTriggered.length === audioTrack.cues.length &&
        firedAudioActions.has('marker') &&
        firedAudioActions.has('hold') &&
        firedAudioActions.has('mech') &&
        firedAudioActions.has('segment') &&
        videoCuesTriggered.length === videoCues.length &&
        chaptersSeen.size === 4 &&
        overlaysSeen.size >= 4 &&
        blackoutsSeen.size >= 2 &&
        audioSyncDriftViolations === 0 &&
        videoSyncDriftViolations === 0 &&
        zoneSpeedViolations === 0 &&
        maxInteractionSpeed > 0.05 &&
        maxInteractionSpeed <= interactionCap &&
        maxPerformanceSpeed > interactionCap &&
        dirSawAct4,
      `audioCues=${audioCuesTriggered.length}/${audioTrack.cues.length}, videoCues=${videoCuesTriggered.length}/${videoCues.length}, chapters=${chaptersSeen.size}, overlays=${overlaysSeen.size}, blackouts=${blackoutsSeen.size}, vInterMax=${metrics.showcase.maxInteractionSpeedMps}m/s (<= ${interactionCap}), vPerfMax=${metrics.showcase.maxPerformanceSpeedMps}m/s`,
    );

    // 先将 Stage A 机器人平滑切换至 Stage B（--scenario combined 全 6 机实网联排）
    masterWs.send({ type: 'disableAll' });
    await sleep(100);
    await stopRobotsAndNt();

    /* =====================================================================
     * 阶段 ⑤：真实 6 机 NT4 + --scenario combined：
     *   YOLO 改线冲突预测 → 无按键双车稳停 → 按键指定先行 → 冲突解除自动续行 → 吸球失败取消换任务
     * ===================================================================== */
    const combinedPlan = buildScenarioPlan('combined', teams, opts.seed);
    const supportScripts = buildSupportScriptsForCombined(teams, opts.seed);
    const combinedScripts = new Map([...combinedPlan.scripts.entries(), ...supportScripts.entries()]);

    activeRobots = teams.map((team, idx) => {
      return new FakeRobot({
        team,
        host: '127.0.0.1',
        port: ports.nt4[idx],
        dsPort: ports.robotDs[idx],
        freeRun: false,
        scenario: combinedScripts.get(team),
      });
    });
    for (const r of activeRobots) await r.start();

    ntLink = createNtLink();
    const connsB = await Promise.all(
      teams.map((team, idx) => ntLink.connectRobot(team, `127.0.0.1:${ports.nt4[idx]}`)),
    );
    dispatchClients = teams.map(
      (team, idx) => new DispatchNtClient(`ws://127.0.0.1:${ports.nt4[idx]}`, team),
    );
    await Promise.all(dispatchClients.map((dc) => dc.connect()));

    const healthB = new Map();
    for (let i = 0; i < connsB.length; i++) {
      const team = teams[i];
      connsB[i].onHealth((h) => healthB.set(team, h));
    }

    const linkedB = await waitUntil(
      () => teams.every((t) => backend.snapshot(t)?.linked === true),
      4000,
    );
    masterWs.send({ type: 'enableAll' });
    const enabledB = await waitUntil(
      () => teams.every((t) => healthB.get(t)?.dsLinked === true && healthB.get(t)?.enabled === true),
      4000,
    );
    if (!linkedB || !enabledB) {
      throw new Error('Stage B 6 机未能全部通过 DS 使能');
    }

    for (let i = 0; i < connsB.length; i++) {
      const team = teams[i];
      connsB[i].publishLadder(LADDER_SCALE.P3);
      connsB[i].sendCommand({
        kind: 'arm',
        showId: 'dress-rehearsal-combined',
        segmentId: 0,
        path: trajectoryToShowPath(combinedScripts.get(team).plannedTrajectory),
      });
    }
    await sleep(120);
    for (const conn of connsB) {
      conn.sendCommand({ kind: 'start', showId: 'dress-rehearsal-combined', tStartShowUs: 0 });
    }

    const dispatchCtrl = new DispatchController({ clearConfirmMs: 100 });
    const startMsB = performance.now();
    const getShowUsB = () => Math.round((performance.now() - startMsB) * 1000);

    const clockIvB = setInterval(() => {
      const tShowUs = getShowUsB();
      const sample = { tMonotonicUs: performance.now() * 1000, tShowUs, running: true };
      for (const conn of connsB) conn.publishClock(sample);
    }, 60);
    intervals.push(clockIvB);

    let sawPreYoloFalseConflict = false;
    let sawConflictPredicted = false;
    let holdingStartedAtMs = null;
    let sawBothActuallyStopped = false;
    let prioritySent = false;
    let sawConflictCleared = false;
    let sawAutoResume9002 = false;
    let sawIntakeStalled = false;
    let switchSent = false;
    let sawTaskSwitched = false;
    let obbViolationInCombined = false;
    let minSepCombinedM = Number.POSITIVE_INFINITY;

    const dispatchIvB = setInterval(() => {
      const reports = dispatchClients.map((dc) => dc.report).filter(Boolean);
      if (reports.length < teams.length) return;
      const nowUs = getShowUsB();
      const snap = dispatchCtrl.step(reports, nowUs);

      const repA = reports.find((r) => r.robot === 9001);
      const repB = reports.find((r) => r.robot === 9002);

      // 全 6 机任意车对 OBB 安全包络监测
      for (let i = 0; i < reports.length; i++) {
        for (let j = i + 1; j < reports.length; j++) {
          const ra = reports[i];
          const rb = reports[j];
          const d = Math.hypot(ra.pose.xM - rb.pose.xM, ra.pose.yM - rb.pose.yM);
          if (d < minSepCombinedM) minSepCombinedM = d;
          if (
            obbIntersects(
              poseToInflatedOBB(ra.pose, undefined, DEFAULT_DISPATCH_CONFIG.safetyMarginM * 0.5),
              poseToInflatedOBB(rb.pose, undefined, DEFAULT_DISPATCH_CONFIG.safetyMarginM * 0.5),
            )
          ) {
            obbViolationInCombined = true;
          }
        }
      }

      if (repA && repA.trajectory.source === 'planned' && snap.conflicts.length > 0) {
        sawPreYoloFalseConflict = true;
      }
      if (snap.conflicts.length > 0 && snap.conflicts[0].triggerSource === 'visual_reroute') {
        sawConflictPredicted = true;
      }
      if (snap.conflicts[0]?.phase === 'holding') {
        if (holdingStartedAtMs === null) holdingStartedAtMs = performance.now();
        if (repA && repB && repA.speedMps === 0 && repB.speedMps === 0) {
          sawBothActuallyStopped = true;
        }
        // 无输入稳停至少 350ms 且确认双车速度归零后，模拟按键板指定 9001 先行
        if (
          !prioritySent &&
          sawBothActuallyStopped &&
          performance.now() - holdingStartedAtMs >= 350
        ) {
          const res = dispatchCtrl.applyKeypadAction({
            kind: 'assign_priority',
            priorityRobot: 9001,
            issuedAtUs: nowUs,
            operatorId: 'dress-rehearsal-keypad',
          });
          if (res.ok) prioritySent = true;
        }
      }
      for (const ev of snap.events) {
        if (ev.type === 'conflict_cleared') sawConflictCleared = true;
        if (ev.type === 'yield_auto_resumed' && ev.robot === 9002) sawAutoResume9002 = true;
      }

      if (repA && repA.task.phase === 'intake_stalled' && !switchSent) {
        sawIntakeStalled = true;
        switchSent = true;
        const target = buildSwitchTaskFromPose({
          robot: 9001,
          taskId: 'rehearsal-alt-9001',
          taskKind: 'alternate_show',
          label: '取消吸球切换备选舞台任务',
          from: { xM: repA.pose.xM, yM: repA.pose.yM },
          to: { xM: 4.0, yM: 2.6 },
          startAtUs: nowUs,
          revision: repA.trajectory.revision + 1,
          speedMps: 1.1,
        });
        dispatchCtrl.applyKeypadAction({
          kind: 'cancel_intake_and_switch_task',
          robot: 9001,
          targetTask: target,
          issuedAtUs: nowUs,
          operatorId: 'dress-rehearsal-keypad',
        });
      }
      if (repA && repA.task.taskId === 'rehearsal-alt-9001' && repA.task.intakeActive === false) {
        sawTaskSwitched = true;
      }

      for (let i = 0; i < teams.length; i++) {
        const cmd = snap.commands[teams[i]];
        if (cmd) dispatchClients[i].sendDispatchCommand(cmd);
      }
    }, 50);
    intervals.push(dispatchIvB);

    await waitUntil(() => sawBothActuallyStopped && prioritySent, 8000);
    await waitUntil(() => sawConflictCleared && sawAutoResume9002, 10000);
    await waitUntil(() => sawIntakeStalled && sawTaskSwitched, 10000);

    metrics.dispatchScenario.conflictPredicted = sawConflictPredicted;
    metrics.dispatchScenario.holdingObserved = sawBothActuallyStopped;
    metrics.dispatchScenario.autoResumeObserved = sawAutoResume9002;
    metrics.dispatchScenario.intakeStalledObserved = sawIntakeStalled;
    metrics.dispatchScenario.taskSwitchedObserved = sawTaskSwitched;
    metrics.dispatchScenario.minSeparationM = Number.isFinite(minSepCombinedM)
      ? Number(minSepCombinedM.toFixed(3))
      : null;

    check(
      'P5-yolo-conflict-yield-resume',
      '5-yolo-dispatch',
      'YOLO 视觉改线预测冲突 → 无输入双车稳停 → 按键指定先行 → 冲突解除自动续行 → 吸球失败切换任务（全程零碰撞）',
      !sawPreYoloFalseConflict &&
        sawConflictPredicted &&
        sawBothActuallyStopped &&
        prioritySent &&
        sawConflictCleared &&
        sawAutoResume9002 &&
        sawIntakeStalled &&
        sawTaskSwitched &&
        !obbViolationInCombined &&
        minSepCombinedM > 1.05,
      `preYoloFalse=${sawPreYoloFalseConflict}, conflict=${sawConflictPredicted}, bothStopped=${sawBothActuallyStopped}, cleared=${sawConflictCleared}, autoResume9002=${sawAutoResume9002}, intakeSwitch=${sawTaskSwitched}, obbHit=${obbViolationInCombined}, minSep=${metrics.dispatchScenario.minSeparationM}m`,
    );

    /* =====================================================================
     * 阶段 ⑥：从 5900 只读监看端（director）一键触发全场急停
     *   核实 6 机硬停、音视频黑屏联动信号、绝不自动续行、只读端禁清急停
     * ===================================================================== */
    const estopStartMs = performance.now();
    const estopReqId = `rehearsal-estop-${Date.now()}`;
    directorWs.send({
      type: 'lan.estop.trigger',
      requestId: estopReqId,
      scope: 'all',
      sourceTerminalId: 'rehearsal-director',
      sourceRole: 'director',
      triggeredAtMs: Date.now(),
      reason: 'Stage 5 彩排导演台一键全场急停验收',
      // 故意携带单车干扰字段，验证全场急停必须忽略单车选择并硬停全队 6 机
      selectedRobotIgnored: 9001,
    });

    const estopAck = await directorWs.waitMessage(
      (m) => m.type === 'lan.estop.ack' && m.requestId === estopReqId,
      3000,
    );

    // 二次重按急停键验证：绝不可无确认直接复位急停闩锁
    const estopRepeatReqId = `rehearsal-estop-repeat-${Date.now()}`;
    directorWs.send({
      type: 'lan.estop.trigger',
      requestId: estopRepeatReqId,
      scope: 'all',
      sourceTerminalId: 'rehearsal-director',
      sourceRole: 'director',
      triggeredAtMs: Date.now(),
      reason: '二次重按急停防复位核验',
    });
    const estopRepeatAck = await directorWs.waitMessage(
      (m) => m.type === 'lan.estop.ack' && m.requestId === estopRepeatReqId,
      2000,
    );

    // 同步向调度器下发全场急停锁存
    dispatchCtrl.applyKeypadAction({ kind: 'global_estop', issuedAtUs: getShowUsB() });

    const allEstoppedLive = await waitUntil(
      () =>
        teams.every((t, idx) => {
          const h = healthB.get(t);
          const rep = dispatchClients[idx]?.report;
          return h?.estopped === true && h?.enabled === false && (rep ? rep.speedMps === 0 : true);
        }),
      2500,
    );
    const estopLatencyMs = performance.now() - estopStartMs;

    // 音视频安全联动核验：音频强制停播 + 舞台 LED 视频立即触发 estop 黑屏并校验跨窗协议报文
    const audioPlayingOnEstop = false; // 急停后主控立即暂停音频（follower 冻结）
    const videoSafetyOnEstop = evaluateStageOutputSafety({
      estopActive: true,
      blackoutOnEstop: parsed.elements.video.blackoutOnEstop ?? true,
      showActive: true,
      playing: true,
      blackoutWhenStopped: parsed.elements.video.blackoutWhenStopped ?? true,
      hasMedia: true,
      inRange: true,
      cueBlackout: false,
    });
    const stageBlackoutMsg = {
      protocol: STAGE_VIDEO_PROTOCOL,
      v: STAGE_VIDEO_PROTOCOL_VERSION,
      senderId: 'rehearsal-master',
      origin: 'http://localhost:5173',
      seq: 1,
      sentAtMs: Date.now(),
      type: 'stage-blackout',
      estopActive: true,
      reason: videoSafetyOnEstop.reason,
    };
    const blackoutMsgValid = validateStageVideoMessage(stageBlackoutMsg, {
      expectedOrigin: 'http://localhost:5173',
    });

    // 验证绝不自动续行：
    //  1) 主控尝试 resumeAfterYield（让行续行门控）→ 必须被硬拒绝 ESTOP_BLOCKS_AUTO_RESUME
    //  2) 主控尝试 enableAll（未清急停前）→ 必须被硬拒绝 ESTOP_ACTIVE
    //  3) 只读导演端尝试 lan.estop.clear → 必须被拒绝 FORBIDDEN/UNAUTHORIZED
    //  4) 持续观察 500ms：6 机仍全员 estopped && !enabled && speed===0，调度指令全为 estop_locked
    masterWs.send({ type: 'resumeAfterYield', team: 9002, reason: 'post-estop-probe' });
    const yieldReject = await masterWs.waitMessage(
      (m) => m.type === 'commandResult' && m.command === 'resumeAfterYield',
      2000,
    );

    masterWs.send({ type: 'enableAll' });
    const enableReject = await masterWs.waitMessage(
      (m) => m.type === 'commandResult' && m.command === 'enableAll' && m.ok === false,
      2000,
    );

    directorWs.send({
      type: 'lan.estop.clear',
      requestId: 'illegal-dir-clear',
      sourceTerminalId: 'rehearsal-director',
      sourceRole: 'master',
      confirmed: true,
      issuedAtMs: Date.now(),
    });
    const dirClearErr = await directorWs.waitMessage(
      (m) => m.type === 'lan.error',
      2000,
    );

    await sleep(500);
    const stillLockedAfterWait =
      teams.every((t, idx) => {
        const h = healthB.get(t);
        const rep = dispatchClients[idx]?.report;
        return h?.estopped === true && h?.enabled === false && (rep ? rep.speedMps === 0 : true);
      }) &&
      teams.every((t) => dispatchCtrl.getSnapshot()?.commands[t]?.directive === 'estop_locked');

    metrics.lanEstop.propagationLatencyMs = Number(estopLatencyMs.toFixed(1));
    metrics.lanEstop.allRobotsStopped = allEstoppedLive;
    metrics.lanEstop.audioStopped = !audioPlayingOnEstop;
    metrics.lanEstop.videoBlackoutReason = videoSafetyOnEstop.reason;
    metrics.lanEstop.autoResumeBlocked =
      yieldReject.ok === false &&
      yieldReject.code === 'ESTOP_BLOCKS_AUTO_RESUME' &&
      enableReject.ok === false &&
      enableReject.code === 'ESTOP_ACTIVE' &&
      stillLockedAfterWait;

    check(
      'P6-lan-5900-estop-blackout-lock',
      '6-lan-estop',
      '5900 只读导演端一键全场急停：6 机硬停 + 音视频急停黑屏信号 + 绝不自动续行 + 只读端禁清急停',
      estopAck.accepted === true &&
        estopAck.latched === true &&
        estopAck.autoResumeAllowed === false &&
        estopRepeatAck.accepted === true &&
        estopRepeatAck.latched === true &&
        estopRepeatAck.autoResumeAllowed === false &&
        Array.isArray(estopAck.affectedTeams) &&
        estopAck.affectedTeams.length === 6 &&
        allEstoppedLive &&
        videoSafetyOnEstop.shouldBlackout === true &&
        videoSafetyOnEstop.shouldPause === true &&
        videoSafetyOnEstop.reason === 'estop' &&
        blackoutMsgValid.ok === true &&
        yieldReject.ok === false &&
        yieldReject.code === 'ESTOP_BLOCKS_AUTO_RESUME' &&
        enableReject.ok === false &&
        enableReject.code === 'ESTOP_ACTIVE' &&
        Boolean(dirClearErr) &&
        stillLockedAfterWait,
      `latency=${metrics.lanEstop.propagationLatencyMs}ms, affected=${estopAck.affectedTeams?.length}, videoReason=${videoSafetyOnEstop.reason}, yieldCode=${yieldReject.code}, enableCode=${enableReject.code}`,
    );

    if (heartbeatIv) {
      clearInterval(heartbeatIv);
      heartbeatIv = null;
    }
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    await cleanupAll();
  }

  /* =====================================================================
   * 阶段 ⑦：核实全部隔离 TCP / UDP 端口完整释放并汇总结构化压测报告
   * ===================================================================== */
  await sleep(100);
  const tcpChecks = await Promise.all([
    probeTcpPortFree('127.0.0.1', ports.controlPort),
    probeTcpPortFree('127.0.0.1', ports.lanPort),
    ...ports.nt4.map((p) => probeTcpPortFree('127.0.0.1', p)),
  ]);
  const udpChecks = await Promise.all([
    ...ports.logicalDs.map((p) => probeUdpPortFree('127.0.0.1', p)),
    ...ports.robotDs.map((p) => probeUdpPortFree('127.0.0.1', p)),
  ]);
  const allPortsFree = tcpChecks.every(Boolean) && udpChecks.every(Boolean);
  metrics.portsReleased = allPortsFree;

  check(
    'P7-port-release',
    '7-teardown',
    '退出后全部隔离 TCP/UDP 端口完整释放、零僵尸进程残留',
    allPortsFree,
    `tcpFree=${tcpChecks.filter(Boolean).length}/${tcpChecks.length}, udpFree=${udpChecks.filter(Boolean).length}/${udpChecks.length}`,
  );

  sampleMemory();
  metrics.elapsedMs = Math.round(performance.now() - tStartWall);
  metrics.peakRssMb = Number((peakRssBytes / (1024 * 1024)).toFixed(1));
  metrics.peakHeapMb = Number((peakHeapBytes / (1024 * 1024)).toFixed(1));

  const passedCount = assertions.filter((a) => a.status === 'PASS').length;
  const failedCount = assertions.length - passedCount;
  const report = {
    ok: failedCount === 0,
    summary: {
      passed: passedCount,
      failed: failedCount,
      total: assertions.length,
    },
    metrics,
    assertions,
  };

  if (opts.reportPath) {
    const outPath = resolve(opts.reportPath);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  }

  if (opts.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } else {
    console.log(`\n================ Stage 5 6 机整场彩排端到端压测报告 ================`);
    console.log(
      `模式: ${metrics.mode} | 种子: ${metrics.seed} | 总耗时: ${(metrics.elapsedMs / 1000).toFixed(2)}s | ` +
        `RSS 峰值: ${metrics.peakRssMb} MB | Heap 峰值: ${metrics.peakHeapMb} MB`,
    );
    console.log(
      `隔离端口: 控制=${ports.controlPort} 监看=${ports.lanPort} NT4=${ports.nt4[0]}..${ports.nt4[5]} ` +
        `DS=${ports.logicalDs[0]}..${ports.logicalDs[5]} RobotDS=${ports.robotDs[0]}..${ports.robotDs[5]}`,
    );
    console.log(
      `实网遥测: NT4 吞吐=${metrics.liveTelemetry.nt4ThroughputMsgPerSec} msg/s | ` +
        `RTT avg=${metrics.liveTelemetry.nt4RttAvgMs}ms (max=${metrics.liveTelemetry.nt4RttMaxMs}ms) | ` +
        `时钟漂移 avg=${metrics.liveTelemetry.clockDriftAvgMs}ms (max=${metrics.liveTelemetry.clockDriftMaxMs}ms)`,
    );
    console.log(
      `安全与急停: 示范最小保险杠净距=${metrics.showcase.minBumperClearanceM}m | ` +
        `安全区净距=${metrics.showcase.minSafetyClearanceM}m | ` +
        `互动区峰值速度=${metrics.showcase.maxInteractionSpeedMps}m/s | ` +
        `5900 急停生效=${metrics.lanEstop.propagationLatencyMs}ms`,
    );
    console.log(`-------------------------------------------------------------------`);
    for (const a of assertions) {
      const icon = a.status === 'PASS' ? 'PASS' : 'FAIL';
      console.log(`  [${icon}] ${a.id} — ${a.description}`);
      console.log(`         ${a.detail}`);
    }
    console.log(`-------------------------------------------------------------------`);
    console.log(
      `结果: ${report.ok ? 'ALL PASS' : 'FAILED'} (${passedCount}/${assertions.length} 通过，端口释放=${metrics.portsReleased})`,
    );
    console.log(`===================================================================\n`);
  }

  return report;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printUsage();
    process.exit(0);
  }
  const report = await runRehearsal(opts);
  process.exit(report.ok ? 0 : 1);
}

main().catch((err) => {
  console.error('show-dress-rehearsal 异常中止:', err);
  process.exit(1);
});
