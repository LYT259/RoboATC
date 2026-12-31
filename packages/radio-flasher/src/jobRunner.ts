/**
 * jobRunner — 单台 Radio 一键刷写任务编排器。
 *
 * 职责：
 *  1. 严格单任务互斥（一次物理只连一台 Radio，杜绝并发抢网卡/刷坏设备）；
 *  2. 统一管理有线口临时 IP 别名挂载与 `finally` 自动清理；
 *  3. 自动脱敏所有日志消息中的管理员/Wi-Fi 密码；
 *  4. 驱动 5 类 Radio（OM5P / VH-109 / WCP V2 全球版 / WCP V2 中国区版 / Cudy TR1200）的分步进度、取消信号与实时 SSE 推送。
 */
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { runCudyFlashJob } from './drivers/cudyTr1200.ts';
import { runOm5pFlashJob } from './drivers/openMeshOm5p.ts';
import { runVividFlashJob, type DriverContext } from './drivers/vividHosting.ts';
import { ensureTemporaryAliases, type AliasCommandRunner } from './netAlias.ts';
import { redactSecrets, teamToSubnet } from './networkMath.ts';
import type {
  JobStep,
  RadioFlashJob,
  RadioFlashRequest,
  RadioModelId,
  RadioOperation,
} from './types.ts';

function buildInitialSteps(model: RadioModelId, op: RadioOperation): JobStep[] {
  const steps: JobStep[] = [
    { id: 'net', label: '准备有线网卡与同网段路由', status: 'pending' },
    { id: 'probe', label: '探测已连接 Radio', status: 'pending' },
  ];
  if (op === 'firmware') {
    steps.push({ id: 'validate-fw', label: '校验固件文件与 SHA-256 / 型号防呆', status: 'pending' });
    steps.push({ id: 'apply', label: '上传并刷写底层固件', status: 'pending' });
    steps.push({ id: 'verify', label: '等待重启并核验新固件上线', status: 'pending' });
  } else if (model === 'cudy-tr1200') {
    steps.push({ id: 'apply', label: '写入管理员密码 / 路由模式 / 5G SSID', status: 'pending' });
    steps.push({ id: 'lan-ip', label: '修改 LAN IP 为 10.TE.AM.1', status: 'pending' });
    steps.push({ id: 'mac-bind', label: '识别 roboRIO (00:80:2F) 并绑定 10.TE.AM.2', status: 'pending' });
    steps.push({ id: 'verify', label: '核验连通性（不通自动重开 DHCP）', status: 'pending' });
  } else {
    steps.push({ id: 'apply', label: '写入队号、无线模式与安全密码', status: 'pending' });
    steps.push({ id: 'verify', label: '轮询核验配置生效与连通性', status: 'pending' });
  }
  steps.push({ id: 'cleanup', label: '清理临时网卡 IP 别名', status: 'pending' });
  return steps;
}

function collectSecrets(req: RadioFlashRequest): Array<string | undefined> {
  if (req.model === 'vh109' || req.model === 'wcp-v2' || req.model === 'wcp-v2-cn') {
    return [req.wpaKey6, req.wpaKey24];
  }
  if (req.model === 'cudy-tr1200') {
    return [req.adminPassword, req.currentAdminPassword, req.wifiPassword];
  }
  if (req.model === 'om5p') {
    return [req.wpaKey, req.sshPassword];
  }
  return [];
}

function desiredAliasIpsFor(req: RadioFlashRequest): string[] {
  // 本地 mock 或显式 127.0.0.1 测试不挂系统网卡别名
  if (req.targetHost && /127\.0\.0\.1|localhost/i.test(req.targetHost)) {
    return [];
  }
  const subnet = teamToSubnet(req.teamNumber);
  if (req.model === 'vh109' || req.model === 'wcp-v2' || req.model === 'wcp-v2-cn') {
    return ['192.168.69.2', subnet.hostAliasIp];
  }
  if (req.model === 'cudy-tr1200') {
    return ['192.168.10.2', subnet.hostAliasIp];
  }
  return ['192.168.1.2', subnet.hostAliasIp];
}

export interface JobRunnerOptions {
  aliasRunner?: AliasCommandRunner;
  pollIntervalMs?: number;
  rebootTimeoutMs?: number;
}

export class RadioJobRunner extends EventEmitter {
  private readonly jobs = new Map<string, RadioFlashJob>();
  private activeJobId: string | null = null;
  private activeAbort: AbortController | null = null;
  private readonly opts: JobRunnerOptions;

  constructor(opts: JobRunnerOptions = {}) {
    super();
    this.opts = opts;
  }

  getActiveJobId(): string | null {
    return this.activeJobId;
  }

  getJob(id: string): RadioFlashJob | undefined {
    const j = this.jobs.get(id);
    return j ? structuredClone(j) : undefined;
  }

  listJobs(): RadioFlashJob[] {
    return [...this.jobs.values()]
      .sort((a, b) => b.startedAtMs - a.startedAtMs)
      .slice(0, 20)
      .map((j) => structuredClone(j));
  }

  cancelJob(id: string): boolean {
    if (this.activeJobId !== id || !this.activeAbort) return false;
    this.activeAbort.abort();
    return true;
  }

  startJob(req: RadioFlashRequest): RadioFlashJob {
    if (this.activeJobId) {
      throw new Error(`已有刷写任务进行中（${this.activeJobId}），一次仅允许刷写一台 Radio`);
    }
    const subnet = teamToSubnet(req.teamNumber);
    const id = `rf-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
    const job: RadioFlashJob = {
      id,
      model: req.model,
      operation: req.operation,
      teamNumber: req.teamNumber,
      state: 'running',
      startedAtMs: Date.now(),
      progressPct: 5,
      steps: buildInitialSteps(req.model, req.operation),
      logs: [],
      computedSubnet: subnet,
    };

    this.jobs.set(id, job);
    this.activeJobId = id;
    const ac = new AbortController();
    this.activeAbort = ac;

    void this.execute(job, req, ac.signal);
    return structuredClone(job);
  }

  private emitUpdate(job: RadioFlashJob): void {
    const snap = structuredClone(job);
    this.emit('update', snap);
    this.emit(`job:${job.id}`, snap);
  }

  private async execute(
    job: RadioFlashJob,
    req: RadioFlashRequest,
    signal: AbortSignal,
  ): Promise<void> {
    const secrets = collectSecrets(req);
    const safeMsg = (m: string) => redactSecrets(m, secrets);

    const log = (level: 'info' | 'warn' | 'error' | 'success', msg: string) => {
      job.logs.push({ ts: Date.now(), level, message: safeMsg(msg) });
      if (job.logs.length > 300) job.logs.shift();
      this.emitUpdate(job);
    };

    const setStep = (
      id: string,
      status: JobStep['status'],
      detail?: string,
    ) => {
      const s = job.steps.find((st) => st.id === id);
      if (!s) return;
      s.status = status;
      if (detail !== undefined) s.detail = safeMsg(detail);
      if (status === 'running' && !s.startedAtMs) s.startedAtMs = Date.now();
      if (status === 'done' || status === 'warn' || status === 'error' || status === 'skipped') {
        s.finishedAtMs = Date.now();
      }
      this.emitUpdate(job);
    };

    let cleanupAlias: (() => Promise<void>) | null = null;
    let finalState: RadioFlashJob['state'] = 'failed';
    let finalError: string | undefined;
    try {
      // ---- Step 0: 自动临时网卡 IP 别名 ----
      setStep('net', 'running', '检查本机网卡与目标网段路由…');
      const desired = desiredAliasIpsFor(req);
      const aliasMgr = await ensureTemporaryAliases({
        interfaceName: req.interfaceName,
        desiredIps: desired,
        autoManageAlias: req.autoManageAlias ?? true,
        runner: this.opts.aliasRunner,
        onLog: (m) => log('info', m),
      });
      cleanupAlias = aliasMgr.cleanup;
      setStep(
        'net',
        'done',
        aliasMgr.aliases.length > 0
          ? `已挂载临时别名 ${aliasMgr.aliases.map((a) => a.ip).join(', ')} (${req.interfaceName})`
          : desired.length === 0
            ? '本地回环/模拟通道，无需网卡别名'
            : '已复用现有网卡路由（免提权）',
      );
      job.progressPct = 15;
      this.emitUpdate(job);

      const ctx: DriverContext = {
        signal,
        localIpFor: aliasMgr.localIpFor,
        stepStart: (id, detail) => setStep(id, 'running', detail),
        stepDone: (id, detail) => setStep(id, 'done', detail),
        stepWarn: (id, detail) => setStep(id, 'warn', detail),
        stepError: (id, detail) => setStep(id, 'error', detail),
        setProgress: (pct) => {
          job.progressPct = Math.max(0, Math.min(100, pct));
          this.emitUpdate(job);
        },
        log,
        setDetected: (info) => {
          job.detected = info;
          this.emitUpdate(job);
        },
        pollIntervalMs: this.opts.pollIntervalMs,
        rebootTimeoutMs: this.opts.rebootTimeoutMs,
      };

      if (req.model === 'vh109' || req.model === 'wcp-v2' || req.model === 'wcp-v2-cn') {
        const res = await runVividFlashJob(req, ctx);
        job.verifiedReachable = res.verifiedReachable;
        job.appliedRadioModelLabel = res.appliedRadioModelLabel;
      } else if (req.model === 'cudy-tr1200') {
        const res = await runCudyFlashJob(req, ctx);
        job.verifiedReachable = res.verifiedReachable;
        job.verifiedRioIp = res.verifiedRioIp;
        job.verifiedRioMac = res.verifiedRioMac;
        job.appliedRadioModelLabel = res.appliedRadioModelLabel;
        job.fallback = res.fallback;
      } else if (req.model === 'om5p') {
        const res = await runOm5pFlashJob(req, ctx);
        job.verifiedReachable = res.verifiedReachable;
        job.appliedRadioModelLabel = res.appliedRadioModelLabel;
        job.fallback = res.fallback;
      }

      if (signal.aborted) {
        finalState = 'cancelled';
        finalError = '任务已被用户取消';
      } else if (job.fallback && !job.verifiedReachable) {
        finalState = 'failed';
        finalError = safeMsg(job.fallback.reason);
      } else {
        finalState = 'succeeded';
      }
    } catch (e) {
      const msg = safeMsg(e instanceof Error ? e.message : String(e));
      if (signal.aborted) {
        finalState = 'cancelled';
        finalError = '任务已被用户取消';
        log('warn', '刷写任务已取消');
      } else {
        finalState = 'failed';
        finalError = msg;
        log('error', msg);
      }
    } finally {
      // 先完成临时网卡别名清理，再发出终态快照（确保 SSE 订阅方先收到 cleanup 完成再收终态）
      setStep('cleanup', 'running', '检查并清理临时网卡别名…');
      if (cleanupAlias) {
        try {
          await cleanupAlias();
          setStep('cleanup', 'done', '网络状态已恢复');
        } catch (e) {
          setStep('cleanup', 'warn', e instanceof Error ? e.message : String(e));
        }
      } else {
        setStep('cleanup', 'skipped', '本次未挂载临时别名');
      }
      job.state = finalState;
      job.error = finalError;
      if (finalState === 'succeeded') job.progressPct = 100;
      job.finishedAtMs = Date.now();
      this.activeJobId = null;
      this.activeAbort = null;
      this.emitUpdate(job);
    }
  }
}
