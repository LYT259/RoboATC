/**
 * FakeRobot —— 单台模拟机器人：NT4 服务端（Nt4ServerCore）+ 位姿/机构遥测生成器 + §10.26 调度仿真。
 *
 * NT4 协议实现抽至 ./nt4-server.ts（聚合转发器复用,报告 §8.5）;本类只保留
 * 机器人语义:位姿（演出时钟驱动/椭圆漫游）、health、机构遥测（§8.2）、
 * ShowCommand 处理（就位检查/迟到 start 拒绝）、时钟跳变防护、
 * 以及 §10.26 视觉改线/吸球失败仿真与让行指令执行。
 */
import {
  buildLinearTrajectory,
  dispatchTopics,
  MECH_CHANNELS,
  ntTopics,
  parseRobotDispatchCommand,
  sampleTrajectoryAt,
  SHOW_CLOCK_TIMEOUT_MS,
  simTopology,
  trajectorySpeedAtMps,
  type DispatchTrajectory,
  type RobotDispatchCommand,
  type RobotDispatchReport,
  type RobotId,
  type RobotMotionDirective,
  type RobotTaskState,
} from '@roboatc/show-protocol';
import { createDemoShow, poseOnPathAt, standbyFormation, type RobotShowPath } from '@roboatc/field-model';
import { Nt4ServerCore } from './nt4-server.ts';
import { DsEndpoint } from './ds-endpoint.ts';
import {
  showPathToTrajectory,
  trajectoryToShowPath,
  type RobotScenarioScript,
} from './scenarios.ts';
import {
  EXTRA_MECH_CHANNELS,
  MechCueEngine,
  extractMechCuesFromShowPath,
  sanitizeMechCueEvent,
  type MechCueEvent,
  type MechTelemetrySnapshot,
} from './mechCues.ts';

export interface FakeRobotOptions {
  team: RobotId;
  port: number;
  host: string;
  freeRun: boolean;
  /** 可选自定义 DS 端点端口（默认 simTopology.robotDsControlPort(team)，隔离测试可显式传端口防碰撞） */
  dsPort?: number;
  /** 可选 §10.26 可复现场景脚本（YOLO 捡球改线 / 吸球失败） */
  scenario?: RobotScenarioScript;
  /** 可选 §10.12 初始机构卡点序列 */
  mechCues?: readonly MechCueEvent[];
  /** 可选自定义初始位姿 [xM, yM, headingRad] */
  initialPose?: [number, number, number];
  /** 是否启动 50ms 内部定时器（默认 true；确定性步进测试可设 false 改为手动 stepSimulation） */
  autoTick?: boolean;
}

export class FakeRobot {
  private readonly core: Nt4ServerCore;
  private tickTimer: NodeJS.Timeout | null = null;
  private frozen = false;
  private simSeconds = 0;
  private lastTickNs = process.hrtime.bigint();
  private readonly startNs = this.lastTickNs;
  /** DS 端点（free-run=false 时创建）：运动许可的权威来源 */
  private ds: DsEndpoint | null = null;
  /** 演出驱动状态（show-time 语义见 show-protocol） */
  private showPath: RobotShowPath | null = null;
  private showStarted = false;
  private showStopped = false;
  private tStartShowUs = 0;
  private fault: string | null = null;
  private clock: { tShowUs: number; running: boolean; arrivalMs: number } | null = null;
  private lastTShowUs = 0;
  /** §10.21 安全阶梯限幅系数（未收到演控样本默认 5%——失效取最保守;演出运动按此缩放时间） */
  private ladderScale = 0.05;
  private curPose: [number, number, number];
  private mechTick = 0;
  private hwSent = false;
  /** §10.12 卡点/事件驱动机构姿态与遥测引擎 */
  private readonly mechEngine: MechCueEngine;
  /** 托管/软件急停锁存与急停后防自动复活保持（fail-closed） */
  private manualEstopLatched = false;
  private postEstopHold = false;
  private lastShowState: 'idle' | 'armed' | 'running' | 'held' | 'stopped' = 'idle';

  // ---- §10.26 运行时调度、让行与视觉/吸球场景状态 ----
  private dispatchEngaged = false;
  private dispatchSpeedScale = 1.0;
  private dispatchDirective: RobotMotionDirective = 'proceed';
  private lastDispatchSeq = -1;
  private activeTrajectory: DispatchTrajectory;
  private pathTimeUs = 0;
  private currentSpeedMps = 0;
  private taskState: RobotTaskState;
  private yoloTriggered = false;
  private intakeStartedAtShowUs: number | null = null;
  private lastDispatchReportJson = '';

  private poseEntry!: ReturnType<Nt4ServerCore['addIntrinsicTopic']>;
  private healthEntry!: ReturnType<Nt4ServerCore['addIntrinsicTopic']>;
  private dispatchStateEntry!: ReturnType<Nt4ServerCore['addIntrinsicTopic']>;
  private mechEntries: Array<ReturnType<Nt4ServerCore['addIntrinsicTopic']>> = [];
  private extraMechEntries: Array<ReturnType<Nt4ServerCore['addIntrinsicTopic']>> = [];
  private compsEntry: ReturnType<Nt4ServerCore['addIntrinsicTopic']> | null = null;
  private hwEntry: ReturnType<Nt4ServerCore['addIntrinsicTopic']> | null = null;
  private lastHealthJson = '';

  private readonly opts: FakeRobotOptions;

  constructor(opts: FakeRobotOptions) {
    this.opts = opts;
    this.mechEngine = new MechCueEngine(opts.team, opts.mechCues);
    if (opts.scenario) {
      const startPt = opts.scenario.plannedTrajectory.points[0]!;
      this.curPose = opts.initialPose ? [...opts.initialPose] : [startPt.xM, startPt.yM, startPt.headingRad];
      this.activeTrajectory = opts.scenario.plannedTrajectory;
      this.dispatchEngaged = true;
    } else if (opts.initialPose) {
      this.curPose = [...opts.initialPose];
      this.activeTrajectory = this.staticHoldTrajectory(0);
    } else {
      // 待命位 = 全队待命纵列中本机位（standbyFormation 单一来源;9 台自适应间距）
      const home =
        standbyFormation(simTopology.teams()).find((s) => s.robot === opts.team) ??
        standbyFormation([opts.team])[0]!;
      this.curPose = [home.xM, home.yM, home.headingRad];
      this.activeTrajectory = this.staticHoldTrajectory(0);
    }
    this.taskState = {
      taskId: opts.scenario?.plannedTrajectory.taskId ?? `idle-${opts.team}`,
      taskKind: 'show_path',
      phase: 'idle',
      intakeActive: false,
      targetBall: null,
      intakeFault: null,
      lastCancelledTaskId: null,
      updatedAtUs: 0,
    };

    this.core = new Nt4ServerCore({
      port: opts.port,
      host: opts.host,
      onClientJson: (name, value) => this.onClientJson(name, value),
      onClientValue: (name, value) => {
        // §10.21 安全阶梯:double 系数（clamp 0.05~1,坏数据不放大性能）
        if (name === ntTopics.ladder && typeof value === 'number') {
          this.ladderScale = Math.max(0.05, Math.min(1, Number.isFinite(value) ? value : 0.05));
        }
      },
    });
  }

  async start(): Promise<void> {
    this.poseEntry = this.core.addIntrinsicTopic(ntTopics.pose(this.opts.team), 'double[]', [0, 0, 0, 0]);
    this.healthEntry = this.core.addIntrinsicTopic(ntTopics.health(this.opts.team), 'json', '');
    this.dispatchStateEntry = this.core.addIntrinsicTopic(
      dispatchTopics.robotDispatchState(this.opts.team),
      'json',
      JSON.stringify(this.getDispatchReport()),
    );
    // 机构遥测（报告 §8.2 / §10.12）：炮塔速度目标/实测 + 电压 + 发射/吸球/机械臂扩展通道 + 5 节点组件姿态
    this.mechEntries = MECH_CHANNELS.map((ch) => this.core.addIntrinsicTopic(ntTopics.mech(this.opts.team, ch), 'double', 0));
    this.extraMechEntries = EXTRA_MECH_CHANNELS.map((ch) =>
      this.core.addIntrinsicTopic(ntTopics.mech(this.opts.team, ch), 'double', 0),
    );
    this.compsEntry = this.core.addIntrinsicTopic(
      ntTopics.componentPoses(this.opts.team),
      'json',
      JSON.stringify(this.mechEngine.getSnapshot().componentPoses),
    );
    // 硬件画像（§10.15:sim 模拟 roboRIO 2.0;真机端读 device-tree 上报）
    this.hwEntry = this.core.addIntrinsicTopic(ntTopics.hardware(this.opts.team), 'json', '{}');

    await this.core.start();

    if (!this.opts.freeRun) {
      const ds = new DsEndpoint({
        host: this.opts.host,
        port: this.opts.dsPort ?? simTopology.robotDsControlPort(this.opts.team),
      });
      try {
        await ds.start();
        this.ds = ds;
      } catch (err) {
        await ds.stop().catch(() => {});
        await this.core.closeAsync().catch(() => {});
        throw err;
      }
    }

    if (this.opts.autoTick !== false) {
      this.tickTimer = setInterval(() => this.tick(), 50);
    }
  }

  /** 优雅停机并释放定时器、DS UDP 与 NT4 TCP 端口（隔离闭环测试必用） */
  async stop(): Promise<void> {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    if (this.ds) {
      await this.ds.stop();
      this.ds = null;
    }
    await this.core.closeAsync();
  }

  /** 获取当前机器人调度上报快照（位姿、路径进度、动态轨迹、任务与吸球状态） */
  getDispatchReport(tShowUs = Math.round(this.lastTShowUs)): RobotDispatchReport {
    const estopped = this.isEstopped();
    const enabled = !estopped && !this.postEstopHold && (this.opts.freeRun ? true : (this.ds?.enabled ?? false));
    return {
      robot: this.opts.team,
      tShowUs,
      pose: {
        tShowUs,
        xM: this.curPose[0],
        yM: this.curPose[1],
        headingRad: this.curPose[2],
      },
      pathTimeUs: Math.round(this.pathTimeUs),
      speedMps: this.currentSpeedMps,
      enabled,
      estopped,
      trajectory: {
        ...this.activeTrajectory,
        points: this.activeTrajectory.points.map((p) => ({ ...p })),
      },
      task: {
        ...this.taskState,
        targetBall: this.taskState.targetBall ? { ...this.taskState.targetBall } : null,
      },
    };
  }

  /** 是否处于急停锁存态（DS 硬件急停 ∨ 托管软件急停） */
  isEstopped(): boolean {
    return this.manualEstopLatched || (this.ds?.estopped ?? false);
  }

  /** 是否处于急停清除后的防自动复活保持态 */
  isPostEstopHold(): boolean {
    return this.postEstopHold;
  }

  /** 当前演出状态只读查询 */
  getShowState(): 'idle' | 'armed' | 'running' | 'held' | 'stopped' {
    return this.lastShowState;
  }

  /** 获取当前机构姿态与遥测快照（§10.12） */
  getMechanismSnapshot(): MechTelemetrySnapshot {
    return this.mechEngine.getSnapshot();
  }

  /** 触发软件/托管急停（fail-closed：立即冻结底盘与全部机构、归零速度/电压，重复调用绝不解除） */
  triggerEstop(reason?: string): void {
    this.manualEstopLatched = true;
    this.postEstopHold = true;
    this.frozen = true;
    this.currentSpeedMps = 0;
    this.fault = reason && reason.trim().length > 0 ? `急停锁存：${reason.trim()}` : '托管急停锁存';
    this.lastShowState = this.showPath === null ? (this.showStopped ? 'stopped' : 'idle') : 'held';
    const snap = this.mechEngine.evaluate({
      tShowUs: this.lastTShowUs,
      nowS: Number(process.hrtime.bigint() - this.startNs) / 1e9,
      nowMs: performance.now(),
      estopped: true,
      enabled: false,
      showActive: false,
      taskPhase: this.taskState.phase,
    });
    if (this.compsEntry && this.healthEntry) {
      const ts = this.core.serverUs();
      this.publishMechanismSnapshot(ts, snap);
      this.publishHealthIfChanged(ts, false, true, this.lastShowState);
      const reportJson = JSON.stringify(this.getDispatchReport(Math.round(this.lastTShowUs)));
      if (reportJson !== this.lastDispatchReportJson && this.dispatchStateEntry) {
        this.lastDispatchReportJson = reportJson;
        this.core.broadcastIntrinsic(this.dispatchStateEntry, ts, reportJson);
      }
    }
  }

  /** 人工确认复位托管软件急停（未传 confirmed:true 一律拒绝；复位后保持 postEstopHold 绝不自动恢复行驶） */
  clearEstop(opts: { confirmed: boolean }): { ok: boolean; reason?: string } {
    if (opts?.confirmed !== true) {
      return { ok: false, reason: 'confirmation_required' };
    }
    if (this.ds?.estopped) {
      return { ok: false, reason: 'ds_estop_active' };
    }
    this.manualEstopLatched = false;
    this.postEstopHold = true;
    this.frozen = true;
    if (this.fault?.startsWith('急停锁存') || this.fault === '托管急停锁存') {
      this.fault = null;
    }
    if (this.healthEntry) {
      const ts = this.core.serverUs();
      const clockFresh =
        this.clock !== null && performance.now() - this.clock.arrivalMs < SHOW_CLOCK_TIMEOUT_MS;
      this.publishHealthIfChanged(ts, clockFresh, false, this.lastShowState);
    }
    return { ok: true };
  }

  /** 显式解除急停后的保持锁定（仅在未急停且人工确认时允许） */
  releasePostEstopHold(opts: { confirmed: boolean }): { ok: boolean; reason?: string } {
    if (opts?.confirmed !== true) {
      return { ok: false, reason: 'confirmation_required' };
    }
    if (this.isEstopped()) {
      return { ok: false, reason: 'estop_latched' };
    }
    this.postEstopHold = false;
    return { ok: true };
  }

  /** 设置演出卡点机构事件时间轴（§10.12） */
  setMechCues(cues: readonly MechCueEvent[]): void {
    this.mechEngine.setExplicitCues(cues);
  }

  /** 触发单次机构卡点预览（急停锁存或急停后保持锁期间 fail-closed 拒绝，成功时立即发布 NT4 帧） */
  triggerMechCuePreview(
    cue: MechCueEvent,
    nowMs = performance.now(),
  ): { ok: boolean; reason?: string; snapshot?: MechTelemetrySnapshot } {
    if (this.isEstopped()) {
      return { ok: false, reason: 'estop_latched' };
    }
    if (this.postEstopHold) {
      return { ok: false, reason: 'post_estop_hold' };
    }
    this.mechEngine.triggerPreview(cue, nowMs);
    const snap = this.mechEngine.evaluate({
      tShowUs: this.lastTShowUs,
      nowS: Number(process.hrtime.bigint() - this.startNs) / 1e9,
      nowMs,
      estopped: false,
      holdFrozen: false,
      enabled: this.opts.freeRun ? !this.postEstopHold : (this.ds?.enabled ?? false),
      showActive: this.showStarted,
      taskPhase: this.taskState.phase,
    });
    if (this.compsEntry) {
      this.publishMechanismSnapshot(this.core.serverUs(), snap);
    }
    return { ok: true, snapshot: snap };
  }

  /** 受理演控侧下发的调度指令（经 NT4 robotDispatchCmd 或测试直调） */
  applyDispatchCommand(cmd: RobotDispatchCommand): void {
    if (cmd.robot !== this.opts.team) return;
    if (cmd.seq < this.lastDispatchSeq) return;
    this.lastDispatchSeq = cmd.seq;
    this.dispatchEngaged = true;
    this.dispatchDirective = cmd.directive;
    this.dispatchSpeedScale = Math.max(0, Math.min(1, cmd.speedScale));

    // 若携带按键板取消吸球并切换任务指令，立即停吸球并切至目标任务轨迹（不瞬移）
    if (cmd.taskSwitch) {
      const sw = cmd.taskSwitch;
      const nextTraj =
        sw.trajectory ??
        buildLinearTrajectory({
          robot: this.opts.team,
          source: 'task_switch',
          revision: this.activeTrajectory.revision + 1,
          startAtUs: Math.round(this.pathTimeUs),
          from: { xM: this.curPose[0], yM: this.curPose[1] },
          to: this.opts.scenario?.fallbackTargetPoint ?? this.defaultStandbyPoint(),
          speedMps: this.opts.scenario?.fallbackSpeedMps ?? 1.0,
          taskId: sw.targetTaskId,
        });
      this.activeTrajectory = {
        ...nextTraj,
        source: 'task_switch',
        revision: Math.max(nextTraj.revision, this.activeTrajectory.revision + 1),
        taskId: sw.targetTaskId,
      };
      this.showPath = trajectoryToShowPath(this.activeTrajectory);
      this.pathTimeUs = this.activeTrajectory.points[0]!.tShowUs;
      this.intakeStartedAtShowUs = null;
      this.taskState = {
        taskId: sw.targetTaskId,
        taskKind: sw.targetTaskKind,
        phase: 'switched_task',
        intakeActive: false,
        targetBall: null,
        intakeFault: null,
        lastCancelledTaskId: sw.cancelTaskId,
        updatedAtUs: cmd.issuedAtUs,
      };
    }
  }

  /**
   * 确定性手动步进入口（用于零抖动确定性仿真测试，与 tick() 共用同一套运动与场景触发逻辑）。
   */
  stepDeterministic(params: {
    tShowUs: number;
    dtS: number;
    enabled: boolean;
    estopped?: boolean;
    ladderScale?: number;
  }): RobotDispatchReport {
    if (params.ladderScale !== undefined) {
      this.ladderScale = Math.max(0.05, Math.min(1, params.ladderScale));
    }
    if (!this.showPath && this.opts.scenario) {
      this.armScenarioPath();
      this.showStarted = true;
      this.frozen = false;
    }
    const estopped = params.estopped === true || this.manualEstopLatched;
    const moving =
      params.enabled &&
      !estopped &&
      !this.postEstopHold &&
      !this.frozen &&
      this.showPath !== null &&
      this.showStarted &&
      this.fault === null &&
      params.tShowUs >= this.tStartShowUs;

    this.lastTShowUs = params.tShowUs;
    this.advanceMotion(params.tShowUs, params.dtS, moving, estopped);

    this.mechEngine.evaluate({
      tShowUs: params.tShowUs,
      nowS: params.tShowUs / 1e6,
      nowMs: params.tShowUs / 1000,
      estopped,
      holdFrozen: this.postEstopHold,
      enabled: params.enabled && !estopped && !this.postEstopHold,
      showActive: this.showStarted,
      taskPhase: this.taskState.phase,
    });

    const report = this.getDispatchReport(params.tShowUs);
    report.enabled = params.enabled && !estopped && !this.postEstopHold;
    report.estopped = estopped;
    return report;
  }

  /** 客户端 JSON 值（时钟/命令/调度指令）——服务端核心回调 */
  private onClientJson(name: string, value: string): void {
    if (name === ntTopics.clock) {
      try {
        const sample = JSON.parse(value) as { tShowUs?: unknown; running?: unknown };
        if (typeof sample.tShowUs !== 'number') return;
        // 时钟跳变防护（安全约束 5）：running 期间样本只允许按真实到样间隔推进，不得回跳
        if (this.showStarted && this.clock !== null) {
          const gapMs = performance.now() - this.clock.arrivalMs;
          const deltaUs = sample.tShowUs - this.lastTShowUs;
          const allowUs = gapMs * 1000 + 150_000; // 50ms 采样节拍 + 100ms 余量
          // 向后容差 150ms:lastTShowUs 是 tick 的外推值,样本晚到一个周期时外推已过冲
          // （实测负载抖动下 -90ms 误闩,2026-08-23）;真跳变（stop 归零/重置）是秒级,不受影响
          if (deltaUs < -150_000 || deltaUs > allowUs) {
            this.fault = `时钟跳变 ${(deltaUs / 1e6).toFixed(2)}s（拒绝跟踪，就地保持）`;
            return;
          }
        }
        this.clock = { tShowUs: sample.tShowUs, running: sample.running === true, arrivalMs: performance.now() };
      } catch {
        // 坏时钟样本直接忽略
      }
    } else if (name === ntTopics.command(this.opts.team)) {
      this.handleCommand(value);
    } else if (name === dispatchTopics.robotDispatchCmd(this.opts.team)) {
      const parsed = parseRobotDispatchCommand(value);
      if (parsed.ok) {
        this.applyDispatchCommand(parsed.value);
      }
    } else if (name === `/roboatc/${this.opts.team}/mechCueCmd`) {
      try {
        const raw = JSON.parse(value) as unknown;
        const sanitized = sanitizeMechCueEvent(raw, `nt-cue-${this.opts.team}`);
        if (sanitized) {
          this.triggerMechCuePreview(sanitized);
        }
      } catch {
        // 坏卡点 JSON 直接忽略
      }
    }
  }

  private armScenarioPath(): void {
    if (!this.opts.scenario) return;
    this.activeTrajectory = {
      ...this.opts.scenario.plannedTrajectory,
      points: this.opts.scenario.plannedTrajectory.points.map((p) => ({ ...p })),
    };
    this.showPath = trajectoryToShowPath(this.activeTrajectory);
    this.pathTimeUs = this.activeTrajectory.points[0]!.tShowUs;
    this.yoloTriggered = false;
    this.intakeStartedAtShowUs = null;
    this.taskState = {
      taskId: this.opts.scenario.plannedTrajectory.taskId ?? `show-${this.opts.team}`,
      taskKind: 'show_path',
      phase: 'following_route',
      intakeActive: false,
      targetBall: null,
      intakeFault: null,
      lastCancelledTaskId: null,
      updatedAtUs: 0,
    };
  }

  private handleCommand(json: string): void {
    let cmd: { kind?: string; segmentId?: unknown; tStartShowUs?: unknown };
    try {
      cmd = JSON.parse(json);
    } catch {
      return;
    }
    switch (cmd.kind) {
      case 'stop':
      case 'hold':
        this.frozen = true;
        if (cmd.kind === 'stop') {
          this.showStarted = false;
          this.showStopped = true;
          this.showPath = null; // 演出结束：就地待命（不瞬移）
          this.lastTShowUs = 0;
          this.tStartShowUs = 0;
          this.fault = null;
          this.currentSpeedMps = 0;
          this.mechEngine.clearPreview();
          this.taskState = {
            ...this.taskState,
            phase: 'stopped',
            intakeActive: false,
            updatedAtUs: 0,
          };
        }
        break;
      case 'resume':
        if (this.isEstopped() || this.postEstopHold) break;
        this.frozen = false;
        break;
      case 'arm': {
        if (this.isEstopped()) {
          this.fault = 'arm 被拒绝：急停锁存中';
          break;
        }
        // arm 可携带编辑器路径（RobotShowPath JSON）;无 path 时若绑定场景则装场景路径，否则内置演示
        const cmdPath = (cmd as { path?: unknown }).path;
        if (isValidRobotPath(cmdPath)) {
          this.showPath = cmdPath;
          this.activeTrajectory = showPathToTrajectory(
            cmdPath,
            'planned',
            this.activeTrajectory.revision + 1,
            0,
            `show-${this.opts.team}`,
          );
          this.pathTimeUs = this.activeTrajectory.points[0]!.tShowUs;
          this.yoloTriggered = false;
          this.intakeStartedAtShowUs = null;
          this.taskState = {
            taskId: `show-${this.opts.team}`,
            taskKind: 'show_path',
            phase: 'following_route',
            intakeActive: false,
            targetBall: null,
            intakeFault: null,
            lastCancelledTaskId: null,
            updatedAtUs: 0,
          };
        } else if (this.opts.scenario) {
          this.armScenarioPath();
        } else {
          this.showPath = this.demoPath();
          this.activeTrajectory = showPathToTrajectory(
            this.showPath,
            'planned',
            this.activeTrajectory.revision + 1,
            0,
            `demo-${this.opts.team}`,
          );
          this.pathTimeUs = this.activeTrajectory.points[0]!.tShowUs;
        }
        this.mechEngine.clearPreview();
        this.mechEngine.setPathCues(this.showPath ? extractMechCuesFromShowPath(this.showPath) : []);
        const rawCues = (cmd as { mechCues?: unknown }).mechCues;
        if (Array.isArray(rawCues)) {
          const validCues: MechCueEvent[] = [];
          for (let i = 0; i < rawCues.length; i++) {
            const c = sanitizeMechCueEvent(rawCues[i], `arm-cue-${i}`);
            if (c) validCues.push(c);
          }
          this.mechEngine.setExplicitCues(validCues);
        }
        this.showStarted = false;
        this.showStopped = false;
        this.fault = null;
        break;
      }
      case 'start': {
        if (this.isEstopped() || this.postEstopHold) {
          this.fault = 'start 被拒绝：急停或急停保持锁定中';
          break;
        }
        // 开演前置检查：必须已 arm（迟到的 start 不得让闲置机器人入场）+ 就位检查（≤0.15m）
        if (!this.showPath) {
          this.fault = 'start 被拒绝：未先 arm';
          break;
        }
        this.tStartShowUs = typeof cmd.tStartShowUs === 'number' ? cmd.tStartShowUs : 0;
        const startPose = poseOnPathAt(this.showPath, this.tStartShowUs);
        if (!startPose) {
          this.fault = 'start 被拒绝：路径无效';
          break;
        }
        const off = Math.hypot(this.curPose[0] - startPose.x, this.curPose[1] - startPose.y);
        if (off > 0.15) {
          this.fault = `start 被拒绝：距路径起点 ${off.toFixed(2)}m > 0.15m（需重新就位）`;
          break;
        }
        this.fault = null;
        this.showStarted = true;
        this.frozen = false;
        if (this.taskState.phase === 'idle') {
          this.taskState = {
            ...this.taskState,
            phase: 'following_route',
            updatedAtUs: this.tStartShowUs,
          };
        }
        break;
      }
      default:
        break;
    }
  }

  /** 内置演示演出的本机路径（arm 未带路径时的兜底） */
  private demoPath(): RobotShowPath {
    // 单机波浪（全队版最多 7 机，9 台拓扑下会抛错）。
    // 起点平移到本机待命位：start 守卫要求距路径起点 ≤0.15m，而 9 台纵列间距（0.85m）
    // 与任何固定车道 y 都不重合——兜底必须从机器人实际所站的位置起跑，否则 start 永远被拒。
    const base = createDemoShow([this.opts.team]).paths[0]!;
    const home =
      standbyFormation(simTopology.teams()).find((s) => s.robot === this.opts.team) ??
      standbyFormation([this.opts.team])[0]!;
    const dy = home.yM - base.waypoints[0]!.yM;
    if (Math.abs(dy) < 1e-9) return base;
    return { ...base, waypoints: base.waypoints.map((w) => ({ ...w, yM: w.yM + dy })) };
  }

  private defaultStandbyPoint(): { xM: number; yM: number } {
    const home =
      standbyFormation(simTopology.teams()).find((s) => s.robot === this.opts.team) ??
      standbyFormation([this.opts.team])[0]!;
    return { xM: home.xM, yM: home.yM };
  }

  private staticHoldTrajectory(tShowUs: number): DispatchTrajectory {
    return {
      robot: this.opts.team,
      source: 'planned',
      revision: 0,
      updatedAtUs: tShowUs,
      taskId: `idle-${this.opts.team}`,
      points: [
        {
          xM: this.curPose[0],
          yM: this.curPose[1],
          headingRad: this.curPose[2],
          tShowUs,
        },
      ],
    };
  }

  private advanceMotion(tShowUs: number, dtS: number, moving: boolean, estopped: boolean): void {
    if (estopped || this.dispatchDirective === 'estop_locked') {
      this.currentSpeedMps = 0;
      return;
    }
    if (!moving || this.showPath === null) {
      this.currentSpeedMps = 0;
      return;
    }

    // 兼容模式：未启用调度指令且未配置场景时，严格保留原有 probe 路径时间采样语义
    if (!this.dispatchEngaged && !this.opts.scenario) {
      const p = poseOnPathAt(this.showPath, tShowUs * this.ladderScale);
      if (p) {
        const prevX = this.curPose[0];
        const prevY = this.curPose[1];
        this.curPose = [p.x, p.y, p.heading];
        this.pathTimeUs = tShowUs * this.ladderScale;
        this.currentSpeedMps = dtS > 1e-6 ? Math.hypot(p.x - prevX, p.y - prevY) / dtS : 0;
      }
      return;
    }

    // 调度/场景模式：检查安全停与吸球态，按 speedScale 沿原轨推进 pathTimeUs
    const taskHoldsMotion =
      this.taskState.phase === 'intaking' ||
      this.taskState.phase === 'intake_stalled' ||
      this.taskState.phase === 'cancelling_intake' ||
      this.taskState.phase === 'stopped';
    const directiveHoldsMotion =
      this.dispatchDirective === 'single_stop_locked' ||
      this.dispatchDirective === 'yield_hold';
    const effectiveScale =
      taskHoldsMotion || directiveHoldsMotion ? 0 : this.dispatchSpeedScale;

    const pts = this.activeTrajectory.points;
    const minT = pts[0]?.tShowUs ?? 0;
    const maxT = pts[pts.length - 1]?.tShowUs ?? minT;

    if (effectiveScale > 0 && dtS > 0) {
      const dtPathUs = dtS * 1e6 * this.ladderScale * effectiveScale;
      this.pathTimeUs = Math.max(minT, Math.min(maxT, this.pathTimeUs + dtPathUs));
      const p = sampleTrajectoryAt(this.activeTrajectory, this.pathTimeUs);
      if (p) {
        this.curPose = [p.xM, p.yM, p.headingRad];
      }
      const baseV = trajectorySpeedAtMps(this.activeTrajectory, this.pathTimeUs);
      this.currentSpeedMps = this.pathTimeUs >= maxT ? 0 : baseV * this.ladderScale * effectiveScale;
    } else {
      this.currentSpeedMps = 0;
    }

    // ---- 场景事件 1：YOLO 视觉识球并实时改线 ----
    const yolo = this.opts.scenario?.yoloTrigger;
    if (
      yolo &&
      !this.yoloTriggered &&
      this.taskState.phase === 'following_route' &&
      this.pathTimeUs >= yolo.triggerAtShowUs
    ) {
      this.yoloTriggered = true;
      const rerouteTraj = buildLinearTrajectory({
        robot: this.opts.team,
        source: 'visual_reroute',
        revision: this.activeTrajectory.revision + 1,
        startAtUs: Math.round(this.pathTimeUs),
        from: { xM: this.curPose[0], yM: this.curPose[1] },
        to: { xM: yolo.targetBall.xM, yM: yolo.targetBall.yM },
        speedMps: yolo.rerouteSpeedMps,
        taskId: yolo.taskId,
      });
      this.activeTrajectory = rerouteTraj;
      this.showPath = trajectoryToShowPath(rerouteTraj);
      this.pathTimeUs = rerouteTraj.points[0]!.tShowUs;
      this.taskState = {
        taskId: yolo.taskId,
        taskKind: 'vision_pickup',
        phase: 'vision_rerouting',
        intakeActive: false,
        targetBall: { ...yolo.targetBall },
        intakeFault: null,
        lastCancelledTaskId: this.taskState.lastCancelledTaskId,
        updatedAtUs: Math.round(tShowUs),
      };
      return;
    }

    // ---- 场景事件 2：抵达球位进入吸球，随后确定性触发吸球失败 ----
    if (this.taskState.phase === 'vision_rerouting' && this.taskState.targetBall) {
      const distToBall = Math.hypot(
        this.curPose[0] - this.taskState.targetBall.xM,
        this.curPose[1] - this.taskState.targetBall.yM,
      );
      const trajEndUs = this.activeTrajectory.points[this.activeTrajectory.points.length - 1]!.tShowUs;
      if (distToBall <= 0.06 || this.pathTimeUs >= trajEndUs) {
        if (yolo?.intake) {
          this.intakeStartedAtShowUs = tShowUs;
          this.currentSpeedMps = 0;
          this.taskState = {
            ...this.taskState,
            phase: 'intaking',
            intakeActive: true,
            updatedAtUs: Math.round(tShowUs),
          };
        } else {
          this.currentSpeedMps = 0;
          this.taskState = {
            ...this.taskState,
            phase: 'completed',
            intakeActive: false,
            updatedAtUs: Math.round(tShowUs),
          };
        }
        return;
      }
    }

    if (
      this.taskState.phase === 'intaking' &&
      yolo?.intake &&
      this.intakeStartedAtShowUs !== null
    ) {
      const elapsedUs = tShowUs - this.intakeStartedAtShowUs;
      if (elapsedUs >= yolo.intake.failAfterMs * 1000) {
        this.currentSpeedMps = 0;
        this.taskState = {
          ...this.taskState,
          phase: 'intake_stalled',
          intakeActive: true,
          intakeFault: yolo.intake.faultReason,
          updatedAtUs: Math.round(tShowUs),
        };
        return;
      }
    }

    // ---- 切换任务完成后标记 completed ----
    if (this.taskState.phase === 'switched_task') {
      const trajEndUs = this.activeTrajectory.points[this.activeTrajectory.points.length - 1]!.tShowUs;
      if (this.pathTimeUs >= trajEndUs) {
        this.currentSpeedMps = 0;
        this.taskState = {
          ...this.taskState,
          phase: 'completed',
          intakeActive: false,
          updatedAtUs: Math.round(tShowUs),
        };
      }
    }
  }

  private tick(): void {
    const nowNs = process.hrtime.bigint();
    const dt = Number(nowNs - this.lastTickNs) / 1e9;
    this.lastTickNs = nowNs;

    const clockFresh =
      this.clock !== null && performance.now() - this.clock.arrivalMs < SHOW_CLOCK_TIMEOUT_MS;
    const estopped = this.isEstopped();
    // 运动许可链（多重与，任何一环断即停，兜底方向单调）：未急停 ∧ 未急停保持 ∧ DS 使能 ∧ NT 未冻结 ∧ 演出进行中
    const dsPermits = !estopped && !this.postEstopHold && (this.opts.freeRun || (this.ds?.enabled ?? false));
    const showPermits =
      this.showPath !== null &&
      this.showStarted &&
      this.fault === null &&
      clockFresh &&
      this.clock!.running &&
      this.clock!.tShowUs >= this.tStartShowUs;
    const moving = dsPermits && !this.frozen && showPermits;

    if (this.opts.freeRun) {
      // 调试旁路：无视演出与时钟，椭圆漫游（急停/保持时依然严格冻结）
      if (!this.frozen && dsPermits) {
        this.simSeconds += dt;
        this.curPose = [...this.poseAt(this.simSeconds)] as [number, number, number];
      }
    } else if (this.showPath !== null && moving) {
      // 演出时钟驱动：样本间隔内本地推进，保持 20Hz 平滑
      const nextTShowUs = this.clock!.tShowUs + (performance.now() - this.clock!.arrivalMs) * 1000;
      const dtShowS = this.lastTShowUs > 0 ? Math.max(0, (nextTShowUs - this.lastTShowUs) / 1e6) : dt;
      this.lastTShowUs = nextTShowUs;
      this.advanceMotion(this.lastTShowUs, dtShowS, true, estopped);
    } else {
      this.currentSpeedMps = 0;
    }
    // 其余情况：就地保持（idle/stopped/held/断时钟/跳变/未使能——安全方向一律不动）

    const ts = this.core.serverUs();
    // 位姿线格式 [tShowUs, x, y, heading]
    this.core.broadcastIntrinsic(
      this.poseEntry, ts,
      [Math.round(this.lastTShowUs), this.curPose[0], this.curPose[1], this.curPose[2]],
    );

    // 广播 §10.26 调度状态（上报有效轨迹、路径进度与吸球任务态；仅变更或运动时下发防空转）
    const reportJson = JSON.stringify(this.getDispatchReport(Math.round(this.lastTShowUs)));
    if (reportJson !== this.lastDispatchReportJson) {
      this.lastDispatchReportJson = reportJson;
      this.core.broadcastIntrinsic(this.dispatchStateEntry, ts, reportJson);
    }

    const showState: 'idle' | 'armed' | 'running' | 'held' | 'stopped' =
      this.showPath === null ? (this.showStopped ? 'stopped' : 'idle')
      : !this.showStarted ? 'armed'
      : moving ? 'running'
      : 'held';
    this.lastShowState = showState;
    this.publishHealthIfChanged(ts, clockFresh, estopped, showState);

    // ---- 机构遥测（10Hz = 每 2 个 50ms tick）----
    // 硬件画像:只发一次(静态;首 tick 发)
    if (this.hwEntry && !this.hwSent) {
      this.hwSent = true;
      this.core.broadcastIntrinsic(this.hwEntry, ts, JSON.stringify({
        rioModel: 'roboRIO 2.0',
        rioImage: '2026-frc-2.2.0',
      }));
    }
    this.mechTick = (this.mechTick + 1) % 2;
    if (this.mechTick === 0 && this.compsEntry) {
      const nowS = Number(nowNs - this.startNs) / 1e9;
      const mechSnap = this.mechEngine.evaluate({
        tShowUs: this.lastTShowUs,
        nowS,
        nowMs: performance.now(),
        estopped,
        holdFrozen: this.postEstopHold,
        enabled: dsPermits,
        showActive: this.showStarted,
        taskPhase: this.taskState.phase,
      });
      this.publishMechanismSnapshot(ts, mechSnap);
    }
  }

  private publishHealthIfChanged(
    ts: number,
    clockFresh: boolean,
    estopped: boolean,
    showState: 'idle' | 'armed' | 'running' | 'held' | 'stopped',
  ): void {
    const hJson = JSON.stringify({
      dsLinked: this.ds?.dsLinked ?? false,
      enabled: !estopped && !this.postEstopHold && (this.opts.freeRun ? true : (this.ds?.enabled ?? false)),
      estopped,
      clockLinked: clockFresh,
      showState,
      codeVersion: 'sim-0.6',
      fault: this.fault,
    });
    if (hJson !== this.lastHealthJson) {
      this.lastHealthJson = hJson;
      this.core.broadcastIntrinsic(this.healthEntry, ts, hJson);
    }
  }

  private publishMechanismSnapshot(ts: number, snap: MechTelemetrySnapshot): void {
    if (this.mechEntries.length >= 3) {
      this.core.broadcastIntrinsic(this.mechEntries[0]!, ts, snap.turretSpeedTarget);
      this.core.broadcastIntrinsic(this.mechEntries[1]!, ts, snap.turretSpeedActual);
      this.core.broadcastIntrinsic(this.mechEntries[2]!, ts, snap.turretVoltage);
    }
    if (this.extraMechEntries.length >= 4) {
      this.core.broadcastIntrinsic(this.extraMechEntries[0]!, ts, snap.shooterPitchRad);
      this.core.broadcastIntrinsic(this.extraMechEntries[1]!, ts, snap.shooterRpm);
      this.core.broadcastIntrinsic(this.extraMechEntries[2]!, ts, snap.intakeCurrentA);
      this.core.broadcastIntrinsic(this.extraMechEntries[3]!, ts, snap.armAngleRad);
    }
    if (this.compsEntry) {
      this.core.broadcastIntrinsic(this.compsEntry, ts, JSON.stringify(snap.componentPoses));
    }
  }

  /** 椭圆漫游位姿（世界坐标：+x 右、+y 向观众、原点舞台中心、米/弧度） */
  private poseAt(t: number): [number, number, number] {
    const i = (this.opts.team % 100) - 1; // 0..5
    const cx = -3.5 + i * 1.4;
    const cy = i % 2 === 0 ? 1.2 : -1.2;
    const a = 1.1 + (i % 3) * 0.25;
    const b = 0.8;
    const w = 0.4 + 0.08 * i;
    const th = w * t + (i * 2 * Math.PI) / 6;
    const x = cx + a * Math.cos(th);
    const y = cy + b * Math.sin(th);
    const heading = Math.atan2(b * Math.cos(th), -a * Math.sin(th));
    return [x, y, heading];
  }
}

/** RobotShowPath 的结构校验（arm 命令的 path 字段;拒绝坏数据防幽灵机位） */
function isValidRobotPath(v: unknown): v is RobotShowPath {
  if (typeof v !== 'object' || v === null) return false;
  const p = v as { robot?: unknown; waypoints?: unknown };
  if (typeof p.robot !== 'number' || !Array.isArray(p.waypoints) || p.waypoints.length < 2) return false;
  for (const wp of p.waypoints) {
    if (typeof wp !== 'object' || wp === null) return false;
    const w = wp as { xM?: unknown; yM?: unknown; headingRad?: unknown; tShowUs?: unknown };
    if (typeof w.xM !== 'number' || typeof w.yM !== 'number' ||
        typeof w.headingRad !== 'number' || typeof w.tShowUs !== 'number') return false;
  }
  return true;
}
