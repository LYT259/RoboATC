/**
 * diagnostics —— 诊断包一键导出与演后复盘报告生成（§10.22 v1.24 / ADR-0023 / §10.24 / §10.26）。
 *
 * 排练/演出故障后 30 秒内产出完整排障上下文（zip + manifest + 演后复盘报告），交给维护会话直接开工。
 * 内容白名单制（§10.22 红线:默认脱敏——绝不包含 AI 密钥、本地绝对路径等任何敏感凭据,
 * §10.18 密钥隔离的延伸）:清单外的任何 localStorage/内存数据不进包。
 * zip 为零依赖 store-only 实现（CRC32 + local file headers,无压缩——诊断包小,够了）。
 */
import type {
  LanTerminalRole,
  PerimeterCheckStatus,
  PerimeterVerificationPhase,
  PerimeterVerificationSummary,
  RobotId,
} from '@roboatc/show-protocol';
import type { PerimeterCheckSnapshot } from '@roboatc/field-model';
import { saveBytes } from './exportSave';

export interface DiagRobotLink {
  robot: number;
  live: boolean;
  linked: boolean;
  rttMs: number;
  batteryVolts: number | null;
  dsState: string;
  hardware: { rioModel: string; rioImage: string } | null;
}

/** 巡边自检单机实测明细（向后兼容可选段落） */
export interface DiagPerimeterRobotItem {
  robot: RobotId;
  status: PerimeterCheckStatus | string;
  staticPosePassed?: boolean;
  dynamicLoopPassed?: boolean;
  returnedToStart?: boolean;
  startPoseErrorM?: number | null;
  maxOdometryDriftM?: number | null;
  minSafetyClearanceM?: number | null;
  minRobotClearanceM?: number | null;
  zoneViolations?: number;
  failureReasons?: string[];
  warnings?: string[];
}

/** 巡边自检最终态、各机偏差/最小间距与失败原因（§10.24） */
export interface DiagPerimeterVerification {
  showId?: string;
  finalState: PerimeterVerificationPhase | 'running' | string;
  allPassed: boolean;
  readyToStart?: boolean;
  updatedAtMs?: number | null;
  elapsedMs?: number | null;
  maxPoseDeviationM?: number | null;
  minSafetyClearanceM?: number | null;
  minRobotClearanceM?: number | null;
  robots: DiagPerimeterRobotItem[];
  failureReasons?: string[];
}

export type DiagFootprintSource =
  | 'settings.json'
  | 'embedded-config'
  | 'robot-profile'
  | 'default';

/** 外部 settings.json 伴读或机器人档案的实测保险杠尺寸清单与来源（§10.9） */
export interface DiagRobotFootprintEntry {
  robot: RobotId;
  lengthM: number;
  widthM: number;
  bumperOffsetM?: { xM: number; yM: number } | null;
  source: DiagFootprintSource | string;
  /** 来源格式说明或文件名（自动脱敏去除本地绝对路径） */
  sourceDetail?: string | null;
  holonomic?: boolean | null;
  massKg?: number | null;
  maxDriveSpeedMps?: number | null;
}

/** 调度与让行事件摘要条目 */
export interface DiagDispatchEventSummary {
  atMs?: number | null;
  kind:
    | 'conflict_predicted'
    | 'priority_assigned'
    | 'yield_hold'
    | 'yield_resumed'
    | 'task_switched'
    | 'single_stop'
    | string;
  robots: RobotId[];
  conflictId?: string | null;
  detail?: string | null;
}

/** 视觉改线冲突预测 / 让行等待 / 改任务统计（§10.26） */
export interface DiagDispatchSummary {
  visionRerouteCount: number;
  conflictPredictionCount: number;
  activeConflictCount?: number;
  yieldHoldCount: number;
  totalYieldWaitMs?: number | null;
  priorityAssignedCount?: number;
  autoResumedCount?: number;
  taskSwitchCount: number;
  singleStopCount?: number;
  recentEvents?: DiagDispatchEventSummary[];
}

/** 5900 多终端全场急停审计记录（含触发角色/时间/原因，兼容 LanGlobalEstopAudit） */
export interface DiagEstopAuditRecord {
  seq?: number;
  requestId?: string | null;
  triggeredAtMs: number;
  masterReceivedAtMs?: number | null;
  sourceTerminalId: string;
  sourceRole: LanTerminalRole | string;
  sourceDisplayName?: string | null;
  reason: string | null;
  affectedTeams?: RobotId[];
  /** 安全不变量：全场急停绝不允许自动续行 */
  autoResumeAllowed?: false;
}

/** 演后复盘扩展段落集合（所有字段可选，旧调用方零修改即可向后兼容） */
export interface DiagPostShowExtensions {
  /** 巡边自检最终态、各机偏差/最小间距与失败原因 */
  perimeterVerification?: DiagPerimeterVerification | null;
  /** 外部 settings.json 伴读的实测保险杠尺寸清单与来源 */
  robotFootprints?: readonly DiagRobotFootprintEntry[] | null;
  /** 视觉改线冲突预测 / 让行等待 / 改任务统计 */
  dispatchSummary?: DiagDispatchSummary | null;
  /** 5900 多终端全场急停审计记录（含触发角色/时间/原因） */
  estopAudit?: readonly DiagEstopAuditRecord[] | null;
}

/** 附入诊断包的脱敏机器人端 WPILOG 附件（结构兼容 rioLogPull.ts，零运行期交叉导入） */
export interface DiagWpilogAttachment {
  fileName: string;
  bytes: Uint8Array;
  sizeBytes: number;
  sha256: string;
  team: number | null;
  source: 'bridge' | 'local-file' | string;
  pulledAtIso: string;
  summaryMarkdown: string;
  replayJsonl?: string | null;
}

/** 可选 Tauri 侧车日志条目（结构兼容 tauriBridge.SidecarLogEntry，零运行期交叉导入） */
export interface DiagSidecarLogEntry {
  which: string;
  content: string;
  totalBytes: number;
  returnedBytes: number;
  truncated: boolean;
}

export interface DiagSidecarLogsPayload {
  maxBytes: number;
  totalReturnedBytes: number;
  logs: readonly DiagSidecarLogEntry[];
}

export interface DiagContext extends DiagPostShowExtensions {
  /** 演出日志 JSONL（当前内存录制;null=无录制） */
  showLogJsonl: string | null;
  /** 演出工程文件快照（编辑器 exportJson） */
  showBundleJson: string;
  /** 机队链路/硬件快照 */
  links: DiagRobotLink[];
  /** 最近告警（人读一行一条） */
  alarms: string[];
  /** 现象速记（导出弹窗里用户填） */
  userNote: string;
  /** 应用版本（tauri/conf 同源） */
  appVersion: string;
  /** 可选附入的机器人端 `.wpilog` 脱敏附件（§10.6） */
  wpilogAttachments?: readonly DiagWpilogAttachment[] | null;
  /** 可选 Tauri 壳内按需读取的有界侧车日志（脱敏后附入，不破坏无附件 7 文件契约） */
  sidecarLogs?: DiagSidecarLogsPayload | null;
}

/** 独立演后复盘报告输入（兼容旧 JSONL-only 调用与完整 DiagContext） */
export interface PostShowReportContext extends DiagPostShowExtensions {
  showLogJsonl?: string | null;
  lineCount?: number;
  links?: readonly DiagRobotLink[];
  alarms?: readonly string[];
  userNote?: string;
  appVersion?: string;
  generatedAt?: string | Date;
}

export const POST_SHOW_SUMMARY_SCHEMA_VERSION = 2 as const;

export interface PostShowDiagnosticSummary {
  schemaVersion: typeof POST_SHOW_SUMMARY_SCHEMA_VERSION;
  generatedAt: string;
  appVersion: string | null;
  perimeterVerification: DiagPerimeterVerification | null;
  robotFootprints: DiagRobotFootprintEntry[] | null;
  dispatchSummary: DiagDispatchSummary | null;
  estopAudit: DiagEstopAuditRecord[] | null;
}

/* ============================================================
 * 隐私脱敏与数据规范化帮助函数
 * ============================================================ */

/**
 * 去除来源标签中可能夹带的本地绝对路径（如 `/path/to/settings.json` 或 `C:\...\settings.json`），
 * 仅保留文件名或描述性标签，防止个人路径进入诊断包与复盘报告。
 */
export function sanitizeSourceLabel(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // 匹配绝对路径（Unix /... 或 Windows X:\...）或嵌入路径片段时只保留末尾 basename
  if (/^(\/|[A-Za-z]:[\\/])/.test(trimmed) || /(?:^|[\s(])(\/[A-Za-z0-9_.-]+\/[^\s)]+)/.test(trimmed)) {
    const normalized = trimmed.replace(/\\/g, '/');
    const parts = normalized.split('/').filter(Boolean);
    return parts[parts.length - 1] ?? 'file';
  }
  return trimmed;
}

function finiteOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function nonNegInt(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;
}

function fmtMeters(v: number | null | undefined, digits = 3): string {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '--';
  return `${v.toFixed(digits)}m`;
}

function fmtDurationMs(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '--';
  return `${(ms / 1000).toFixed(2)}s`;
}

function fmtTimestampIso(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '--';
  try {
    return new Date(ms).toISOString();
  } catch {
    return String(ms);
  }
}

function mdCell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function resolveGeneratedAt(input?: string | Date): string {
  if (input instanceof Date && !Number.isNaN(input.getTime())) return input.toISOString();
  if (typeof input === 'string' && input.trim()) return input.trim();
  return new Date().toISOString();
}

function isPerimeterCheckSnapshot(
  input: PerimeterCheckSnapshot | PerimeterVerificationSummary,
): input is PerimeterCheckSnapshot {
  return 'state' in input && 'overallProgressRatio' in input;
}

/**
 * 将 `@roboatc/field-model` `PerimeterCheckSnapshot` 或 `@roboatc/show-protocol`
 * `PerimeterVerificationSummary` 转换为诊断/复盘专用的 `DiagPerimeterVerification`。
 */
export function perimeterSnapshotToDiag(
  input: PerimeterCheckSnapshot | PerimeterVerificationSummary,
): DiagPerimeterVerification {
  if (isPerimeterCheckSnapshot(input)) {
    const robots: DiagPerimeterRobotItem[] = input.robots.map((r) => ({
      robot: r.robot,
      status: r.status,
      staticPosePassed: r.staticPosePassed,
      dynamicLoopPassed: r.dynamicLoopPassed,
      returnedToStart: r.returnedToStart,
      startPoseErrorM: finiteOrNull(r.metrics.startPoseErrorM),
      maxOdometryDriftM: finiteOrNull(r.metrics.maxOdometryDriftM),
      minSafetyClearanceM: finiteOrNull(r.minSafetyClearanceM),
      minRobotClearanceM: finiteOrNull(r.minRobotClearanceM),
      zoneViolations: nonNegInt(r.zoneViolations),
      failureReasons: [...r.failureReasons],
      warnings: [...r.warnings],
    }));
    const failureReasons = input.blockingIssues
      .filter((issue) => issue.severity === 'critical')
      .map((issue) => issue.message);
    return {
      showId: input.showId,
      finalState: input.state,
      allPassed: input.summary.allPassed,
      readyToStart: input.readyToStart,
      updatedAtMs: finiteOrNull(input.updatedAtMs),
      elapsedMs: finiteOrNull(input.elapsedMs),
      maxPoseDeviationM: finiteOrNull(input.maxPoseDeviationM),
      minSafetyClearanceM: finiteOrNull(input.minSafetyClearanceM),
      minRobotClearanceM: finiteOrNull(input.minRobotClearanceM),
      robots,
      failureReasons,
    };
  }

  let maxPoseDev: number | null = null;
  let minSafety: number | null = null;
  let minRobot: number | null = null;
  const globalFailures: string[] = [];

  const robots: DiagPerimeterRobotItem[] = input.reports.map((r) => {
    const dev = Math.max(
      Number.isFinite(r.metrics.startPoseErrorM) ? r.metrics.startPoseErrorM : 0,
      Number.isFinite(r.metrics.maxOdometryDriftM) ? r.metrics.maxOdometryDriftM : 0,
    );
    maxPoseDev = maxPoseDev === null ? dev : Math.max(maxPoseDev, dev);
    if (Number.isFinite(r.metrics.minSafetyClearanceM)) {
      minSafety = minSafety === null ? r.metrics.minSafetyClearanceM : Math.min(minSafety, r.metrics.minSafetyClearanceM);
    }
    if (r.metrics.minRobotClearanceM !== null && Number.isFinite(r.metrics.minRobotClearanceM)) {
      minRobot = minRobot === null ? r.metrics.minRobotClearanceM : Math.min(minRobot, r.metrics.minRobotClearanceM);
    }
    for (const reason of r.failureReasons) {
      if (!globalFailures.includes(reason)) globalFailures.push(reason);
    }
    return {
      robot: r.robot,
      status: r.status,
      staticPosePassed: r.staticPosePassed,
      dynamicLoopPassed: r.dynamicLoopPassed,
      returnedToStart: r.returnedToStart,
      startPoseErrorM: finiteOrNull(r.metrics.startPoseErrorM),
      maxOdometryDriftM: finiteOrNull(r.metrics.maxOdometryDriftM),
      minSafetyClearanceM: finiteOrNull(r.metrics.minSafetyClearanceM),
      minRobotClearanceM: finiteOrNull(r.metrics.minRobotClearanceM),
      zoneViolations: nonNegInt(r.metrics.zoneViolations),
      failureReasons: [...r.failureReasons],
      warnings: [...r.warnings],
    };
  });

  return {
    showId: input.showId,
    finalState: input.phase,
    allPassed: input.allPassed,
    readyToStart: input.phase === 'passed' && input.allPassed,
    updatedAtMs: finiteOrNull(input.updatedAtMs),
    elapsedMs: null,
    maxPoseDeviationM: maxPoseDev,
    minSafetyClearanceM: minSafety,
    minRobotClearanceM: minRobot,
    robots,
    failureReasons: globalFailures,
  };
}

function normalizePerimeter(
  raw: DiagPerimeterVerification | null | undefined,
): DiagPerimeterVerification | null {
  if (!raw || typeof raw !== 'object') return null;
  const robots: DiagPerimeterRobotItem[] = Array.isArray(raw.robots)
    ? raw.robots
        .filter((r) => r && typeof r === 'object' && typeof r.robot === 'number' && Number.isFinite(r.robot))
        .map((r) => ({
          robot: r.robot,
          status: typeof r.status === 'string' ? r.status : 'unknown',
          ...(r.staticPosePassed !== undefined ? { staticPosePassed: Boolean(r.staticPosePassed) } : {}),
          ...(r.dynamicLoopPassed !== undefined ? { dynamicLoopPassed: Boolean(r.dynamicLoopPassed) } : {}),
          ...(r.returnedToStart !== undefined ? { returnedToStart: Boolean(r.returnedToStart) } : {}),
          startPoseErrorM: finiteOrNull(r.startPoseErrorM),
          maxOdometryDriftM: finiteOrNull(r.maxOdometryDriftM),
          minSafetyClearanceM: finiteOrNull(r.minSafetyClearanceM),
          minRobotClearanceM: finiteOrNull(r.minRobotClearanceM),
          zoneViolations: nonNegInt(r.zoneViolations),
          failureReasons: Array.isArray(r.failureReasons) ? r.failureReasons.map(String) : [],
          warnings: Array.isArray(r.warnings) ? r.warnings.map(String) : [],
        }))
    : [];
  return {
    ...(raw.showId ? { showId: String(raw.showId) } : {}),
    finalState: typeof raw.finalState === 'string' && raw.finalState.trim() ? raw.finalState : 'unknown',
    allPassed: Boolean(raw.allPassed),
    ...(raw.readyToStart !== undefined ? { readyToStart: Boolean(raw.readyToStart) } : {}),
    updatedAtMs: finiteOrNull(raw.updatedAtMs),
    elapsedMs: finiteOrNull(raw.elapsedMs),
    maxPoseDeviationM: finiteOrNull(raw.maxPoseDeviationM),
    minSafetyClearanceM: finiteOrNull(raw.minSafetyClearanceM),
    minRobotClearanceM: finiteOrNull(raw.minRobotClearanceM),
    robots,
    failureReasons: Array.isArray(raw.failureReasons) ? raw.failureReasons.map(String) : [],
  };
}

function normalizeFootprints(
  raw: readonly DiagRobotFootprintEntry[] | null | undefined,
): DiagRobotFootprintEntry[] | null {
  if (!Array.isArray(raw)) return null;
  const out: DiagRobotFootprintEntry[] = [];
  for (const item of raw) {
    if (
      !item ||
      typeof item !== 'object' ||
      typeof item.robot !== 'number' ||
      !Number.isFinite(item.robot) ||
      typeof item.lengthM !== 'number' ||
      !Number.isFinite(item.lengthM) ||
      typeof item.widthM !== 'number' ||
      !Number.isFinite(item.widthM)
    ) {
      continue;
    }
    const offset =
      item.bumperOffsetM &&
      typeof item.bumperOffsetM === 'object' &&
      Number.isFinite(item.bumperOffsetM.xM) &&
      Number.isFinite(item.bumperOffsetM.yM)
        ? { xM: item.bumperOffsetM.xM, yM: item.bumperOffsetM.yM }
        : null;
    out.push({
      robot: item.robot,
      lengthM: item.lengthM,
      widthM: item.widthM,
      bumperOffsetM: offset,
      source: typeof item.source === 'string' && item.source.trim() ? item.source.trim() : 'default',
      sourceDetail: sanitizeSourceLabel(item.sourceDetail),
      holonomic: typeof item.holonomic === 'boolean' ? item.holonomic : null,
      massKg: finiteOrNull(item.massKg),
      maxDriveSpeedMps: finiteOrNull(item.maxDriveSpeedMps),
    });
  }
  return out;
}

function normalizeDispatchSummary(
  raw: DiagDispatchSummary | null | undefined,
): DiagDispatchSummary | null {
  if (!raw || typeof raw !== 'object') return null;
  const recentEvents: DiagDispatchEventSummary[] | undefined = Array.isArray(raw.recentEvents)
    ? raw.recentEvents
        .filter((e) => e && typeof e === 'object')
        .map((e) => ({
          atMs: finiteOrNull(e.atMs),
          kind: typeof e.kind === 'string' ? e.kind : 'event',
          robots: Array.isArray(e.robots)
            ? e.robots.filter((n) => typeof n === 'number' && Number.isFinite(n))
            : [],
          conflictId: typeof e.conflictId === 'string' ? e.conflictId : null,
          detail: typeof e.detail === 'string' ? e.detail : null,
        }))
    : undefined;
  return {
    visionRerouteCount: nonNegInt(raw.visionRerouteCount),
    conflictPredictionCount: nonNegInt(raw.conflictPredictionCount),
    ...(raw.activeConflictCount !== undefined ? { activeConflictCount: nonNegInt(raw.activeConflictCount) } : {}),
    yieldHoldCount: nonNegInt(raw.yieldHoldCount),
    totalYieldWaitMs: finiteOrNull(raw.totalYieldWaitMs),
    ...(raw.priorityAssignedCount !== undefined ? { priorityAssignedCount: nonNegInt(raw.priorityAssignedCount) } : {}),
    ...(raw.autoResumedCount !== undefined ? { autoResumedCount: nonNegInt(raw.autoResumedCount) } : {}),
    taskSwitchCount: nonNegInt(raw.taskSwitchCount),
    ...(raw.singleStopCount !== undefined ? { singleStopCount: nonNegInt(raw.singleStopCount) } : {}),
    ...(recentEvents ? { recentEvents } : {}),
  };
}

function normalizeEstopAudit(
  raw: readonly DiagEstopAuditRecord[] | null | undefined,
): DiagEstopAuditRecord[] | null {
  if (!Array.isArray(raw)) return null;
  const out: DiagEstopAuditRecord[] = [];
  for (let i = 0; i < raw.length; i++) {
    const rec = raw[i];
    if (!rec || typeof rec !== 'object') continue;
    const triggeredAtMs = finiteOrNull(rec.triggeredAtMs);
    if (triggeredAtMs === null) continue;
    out.push({
      seq: typeof rec.seq === 'number' && Number.isFinite(rec.seq) ? rec.seq : i + 1,
      requestId: typeof rec.requestId === 'string' ? rec.requestId : null,
      triggeredAtMs,
      masterReceivedAtMs: finiteOrNull(rec.masterReceivedAtMs),
      sourceTerminalId:
        typeof rec.sourceTerminalId === 'string' && rec.sourceTerminalId.trim()
          ? rec.sourceTerminalId.trim()
          : 'unknown-terminal',
      sourceRole:
        typeof rec.sourceRole === 'string' && rec.sourceRole.trim()
          ? rec.sourceRole.trim()
          : 'unknown',
      sourceDisplayName:
        typeof rec.sourceDisplayName === 'string' && rec.sourceDisplayName.trim()
          ? rec.sourceDisplayName.trim()
          : null,
      reason: typeof rec.reason === 'string' && rec.reason.trim() ? rec.reason.trim() : null,
      ...(Array.isArray(rec.affectedTeams)
        ? { affectedTeams: rec.affectedTeams.filter((t: unknown): t is RobotId => typeof t === 'number' && Number.isFinite(t)) }
        : {}),
      autoResumeAllowed: false,
    });
  }
  return out;
}

/** 生成结构化演后复盘 JSON 摘要对象（向后兼容：未传字段显式为 null） */
export function buildPostShowSummaryJson(
  ctx: PostShowReportContext | DiagContext,
): PostShowDiagnosticSummary {
  const generatedAt = resolveGeneratedAt('generatedAt' in ctx ? ctx.generatedAt : undefined);
  return {
    schemaVersion: POST_SHOW_SUMMARY_SCHEMA_VERSION,
    generatedAt,
    appVersion: typeof ctx.appVersion === 'string' && ctx.appVersion.trim() ? ctx.appVersion.trim() : null,
    perimeterVerification: normalizePerimeter(ctx.perimeterVerification),
    robotFootprints: normalizeFootprints(ctx.robotFootprints),
    dispatchSummary: normalizeDispatchSummary(ctx.dispatchSummary),
    estopAudit: normalizeEstopAudit(ctx.estopAudit),
  };
}

/** 解析结构化演后复盘 JSON 摘要（支持新旧往返校验与外部损坏 JSON 容错） */
export function parsePostShowSummaryJson(
  raw: string,
): { ok: true; summary: PostShowDiagnosticSummary } | { ok: false; error: string } {
  if (typeof raw !== 'string' || !raw.trim()) {
    return { ok: false, error: '摘要 JSON 为空' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return { ok: false, error: `摘要 JSON 解析失败: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: '摘要 JSON 根节点必须是对象' };
  }
  const rec = parsed as Record<string, unknown>;
  if (rec.schemaVersion !== undefined && rec.schemaVersion !== 1 && rec.schemaVersion !== POST_SHOW_SUMMARY_SCHEMA_VERSION) {
    return { ok: false, error: `不支持的摘要 schemaVersion: ${String(rec.schemaVersion)}` };
  }
  const summary: PostShowDiagnosticSummary = {
    schemaVersion: POST_SHOW_SUMMARY_SCHEMA_VERSION,
    generatedAt: typeof rec.generatedAt === 'string' && rec.generatedAt.trim() ? rec.generatedAt : new Date(0).toISOString(),
    appVersion: typeof rec.appVersion === 'string' && rec.appVersion.trim() ? rec.appVersion : null,
    perimeterVerification: normalizePerimeter(rec.perimeterVerification as DiagPerimeterVerification | null | undefined),
    robotFootprints: normalizeFootprints(rec.robotFootprints as DiagRobotFootprintEntry[] | null | undefined),
    dispatchSummary: normalizeDispatchSummary(rec.dispatchSummary as DiagDispatchSummary | null | undefined),
    estopAudit: normalizeEstopAudit(rec.estopAudit as DiagEstopAuditRecord[] | null | undefined),
  };
  return { ok: true, summary };
}

/* ============================================================
 * 演后复盘报告生成（Markdown & 纯文本，完整覆盖四项扩展事实）
 * ============================================================ */

interface ParsedShowLogStats {
  lineCount: number;
  events: string[];
  notes: string[];
  batteries: Map<number, { min: number; last: number }>;
}

function parseShowLogStats(jsonl: string | null | undefined, explicitLineCount?: number): ParsedShowLogStats {
  const events: string[] = [];
  const notes: string[] = [];
  const batteries = new Map<number, { min: number; last: number }>();
  if (!jsonl) {
    return { lineCount: explicitLineCount ?? 0, events, notes, batteries };
  }
  let nonEmptyLines = 0;
  for (const line of jsonl.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    nonEmptyLines++;
    try {
      const r = JSON.parse(s) as Record<string, unknown>;
      if (r.type === 'show' && Number.isFinite(Number(r.tRecMs))) {
        events.push(`${(Number(r.tRecMs) / 1000).toFixed(1)}s ${String(r.event ?? '')}`);
      } else if (r.type === 'note' && Number.isFinite(Number(r.tShowUs))) {
        notes.push(`${(Number(r.tShowUs) / 1e6).toFixed(1)}s ${String(r.text ?? '')}`);
      } else if (r.type === 'ds' && r.linked === true && typeof r.batteryVolts === 'number' && Number.isFinite(r.batteryVolts)) {
        const tm = Number(r.team);
        if (Number.isFinite(tm)) {
          const b = batteries.get(tm) ?? { min: r.batteryVolts, last: r.batteryVolts };
          b.min = Math.min(b.min, r.batteryVolts);
          b.last = r.batteryVolts;
          batteries.set(tm, b);
        }
      }
    } catch {
      /* 损坏 JSONL 行容错跳过 */
    }
  }
  return {
    lineCount: explicitLineCount ?? nonEmptyLines,
    events,
    notes,
    batteries,
  };
}

/**
 * 生成 Markdown 格式演后复盘报告（§10.6-6 / §10.22 / §10.24 / §10.26）。
 * 完整包含：演出事件与电池链路 + 巡边自检 + 保险杠尺寸清单 + 调度让行统计 + 5900 多终端急停审计；
 * 对缺失的可选段落优雅降级输出明确提示，绝不输出 undefined / NaN。
 */
export function buildPostShowReportMarkdown(ctx: PostShowReportContext | DiagContext): string {
  const summary = buildPostShowSummaryJson(ctx);
  const logStats = parseShowLogStats(
    ctx.showLogJsonl,
    'lineCount' in ctx ? ctx.lineCount : undefined,
  );
  const links = ctx.links ?? [];
  const alarms = ctx.alarms ?? [];
  const userNote = typeof ctx.userNote === 'string' ? ctx.userNote.trim() : '';

  const lines: string[] = [
    '# RoboATC 演后复盘报告',
    '',
    `- 生成时间: ${summary.generatedAt}`,
    `- 应用版本: ${summary.appVersion ?? '（未标注）'}`,
    `- 日志规模: ${logStats.lineCount} 行（事件 ${logStats.events.length} 条 / 笔记 ${logStats.notes.length} 条）`,
    `- 机队链路: ${links.length ? links.map((l) => `${l.robot}${l.live ? '✓' : '✗'}`).join(' ') : '（无链路快照）'}`,
  ];

  if (userNote) {
    lines.push('', '## 现象速记', '', userNote);
  }

  lines.push('', '## 演出事件与排练笔记', '');
  if (logStats.events.length > 0) {
    for (const ev of logStats.events.slice(0, 30)) lines.push(`- ${ev}`);
  } else {
    lines.push('（无录制事件流）');
  }
  if (logStats.notes.length > 0) {
    lines.push('', `### 排练笔记（${logStats.notes.length} 条）`, '');
    for (const note of logStats.notes) lines.push(`- ${note}`);
  }

  lines.push('', '## 电池与链路概览', '');
  if (logStats.batteries.size > 0) {
    lines.push('| 机器人 | 最低电压 | 结束电压 |', '|---|---|---|');
    for (const [tm, b] of logStats.batteries.entries()) {
      lines.push(`| ${tm} | ${b.min.toFixed(1)}V | ${b.last.toFixed(1)}V |`);
    }
  } else if (links.length > 0) {
    lines.push('| 机器人 | 在线 | DS状态 | RTT(ms) | 电池 |', '|---|---|---|---|---|');
    for (const l of links) {
      const batt = l.batteryVolts !== null && Number.isFinite(l.batteryVolts) ? `${l.batteryVolts.toFixed(1)}V` : '--';
      lines.push(`| ${l.robot} | ${l.live ? '✓' : '✗'} | ${mdCell(l.dsState)} | ${Number.isFinite(l.rttMs) ? l.rttMs.toFixed(1) : '--'} | ${batt} |`);
    }
  } else {
    lines.push('（无电池或链路记录）');
  }

  // 1. 巡边自检结果
  lines.push('', '## 巡边自检结果（Perimeter Verification）', '');
  const perim = summary.perimeterVerification;
  if (!perim) {
    lines.push('（未提供巡边自检数据）');
  } else {
    lines.push(
      `- 最终状态: ${perim.finalState}（全队通过: ${perim.allPassed ? '是' : '否'}${perim.readyToStart !== undefined ? ` / 开演门禁放行: ${perim.readyToStart ? '允许' : '拦截'}` : ''}）`,
      `- 汇总指标: 最大位置偏差 ${fmtMeters(perim.maxPoseDeviationM)} · 最小安全区净距 ${fmtMeters(perim.minSafetyClearanceM)} · 最小双车间距 ${fmtMeters(perim.minRobotClearanceM)} · 耗时 ${fmtDurationMs(perim.elapsedMs)}`,
    );
    if (perim.failureReasons && perim.failureReasons.length > 0) {
      lines.push(`- 拦截/失败原因: ${perim.failureReasons.join('；')}`);
    }
    if (perim.robots.length > 0) {
      lines.push(
        '',
        '| 机器人 | 状态 | 静态/动态/归位 | 起始偏差 | 最大漂移 | 最小安全净距 | 最小车距 | 失败原因 |',
        '|---|---|---|---|---|---|---|---|',
      );
      for (const r of perim.robots) {
        const flags = [
          r.staticPosePassed === undefined ? '-' : r.staticPosePassed ? '✓' : '✗',
          r.dynamicLoopPassed === undefined ? '-' : r.dynamicLoopPassed ? '✓' : '✗',
          r.returnedToStart === undefined ? '-' : r.returnedToStart ? '✓' : '✗',
        ].join('/');
        const reasons = r.failureReasons && r.failureReasons.length > 0 ? r.failureReasons.join('; ') : '无';
        lines.push(
          `| ${r.robot} | ${mdCell(r.status)} | ${flags} | ${fmtMeters(r.startPoseErrorM)} | ${fmtMeters(r.maxOdometryDriftM)} | ${fmtMeters(r.minSafetyClearanceM)} | ${fmtMeters(r.minRobotClearanceM)} | ${mdCell(reasons)} |`,
        );
      }
    }
  }

  // 2. 机器人保险杠尺寸清单
  lines.push('', '## 机器人保险杠尺寸清单（Robot Footprints）', '');
  const fps = summary.robotFootprints;
  if (!fps || fps.length === 0) {
    lines.push('（未提供外部 settings.json 或实测保险杠尺寸清单）');
  } else {
    lines.push(
      '| 机器人 | 长度(m) | 宽度(m) | 保险杠偏置(x,y) | 尺寸来源 | 来源说明 | 驱动方式 |',
      '|---|---|---|---|---|---|---|',
    );
    for (const fp of fps) {
      const offsetStr = fp.bumperOffsetM
        ? `(${fp.bumperOffsetM.xM.toFixed(3)}, ${fp.bumperOffsetM.yM.toFixed(3)})`
        : '(0.000, 0.000)';
      const driveStr = fp.holonomic === true ? '全向(Swerve)' : fp.holonomic === false ? '差速(Diff)' : '--';
      lines.push(
        `| ${fp.robot} | ${fp.lengthM.toFixed(3)} | ${fp.widthM.toFixed(3)} | ${offsetStr} | ${mdCell(fp.source)} | ${mdCell(fp.sourceDetail ?? '--')} | ${driveStr} |`,
      );
    }
  }

  // 3. 实时调度与让行统计
  lines.push('', '## 实时调度与让行统计（Dispatch Summary）', '');
  const disp = summary.dispatchSummary;
  if (!disp) {
    lines.push('（未提供视觉改线与实时调度统计）');
  } else {
    lines.push(
      `- 视觉改线次数: ${disp.visionRerouteCount}`,
      `- 冲突预测次数: ${disp.conflictPredictionCount}${disp.activeConflictCount !== undefined ? `（当前活跃: ${disp.activeConflictCount}）` : ''}`,
      `- 让行/双停等待次数: ${disp.yieldHoldCount}（累计等待时长: ${fmtDurationMs(disp.totalYieldWaitMs)}）`,
      `- 人工指定先行次数: ${disp.priorityAssignedCount ?? '--'} · 冲突解除自动续行次数: ${disp.autoResumedCount ?? '--'}`,
      `- 按键板改任务次数: ${disp.taskSwitchCount}${disp.singleStopCount !== undefined ? ` · 单机停止次数: ${disp.singleStopCount}` : ''}`,
    );
    if (disp.recentEvents && disp.recentEvents.length > 0) {
      lines.push('', '### 关键调度事件', '');
      for (const ev of disp.recentEvents.slice(0, 20)) {
        const who = ev.robots.length > 0 ? `[${ev.robots.join(', ')}]` : '';
        const cid = ev.conflictId ? ` (${ev.conflictId})` : '';
        const detail = ev.detail ? ` — ${ev.detail}` : '';
        lines.push(`- ${fmtTimestampIso(ev.atMs)} ${ev.kind} ${who}${cid}${detail}`.trim());
      }
    }
  }

  // 4. 5900 多终端全场急停审计
  lines.push('', '## 5900 多终端全场急停审计（Global E-Stop Audit）', '');
  const estops = summary.estopAudit;
  if (!estops) {
    lines.push('（未提供 5900 多终端急停审计记录）');
  } else if (estops.length === 0) {
    lines.push('- 本场无 5900 多终端全场急停触发记录（0 次）。');
  } else {
    lines.push(
      `- 累计触发次数: ${estops.length} 次（安全不变量：急停绝不自动恢复 autoResumeAllowed=false）`,
      '',
      '| 序号 | 触发时间(UTC) | 触发角色 | 终端 ID | 机位名称 | 触发原因 | 自动续行 |',
      '|---|---|---|---|---|---|---|',
    );
    for (const rec of estops) {
      lines.push(
        `| ${rec.seq ?? '-'} | ${fmtTimestampIso(rec.triggeredAtMs)} | ${mdCell(rec.sourceRole)} | ${mdCell(rec.sourceTerminalId)} | ${mdCell(rec.sourceDisplayName ?? '--')} | ${mdCell(rec.reason ?? '未填写')} | 禁止 |`,
      );
    }
  }

  if (alarms.length > 0) {
    lines.push('', `## 最近告警（${alarms.length} 条）`, '');
    for (const a of alarms.slice(0, 30)) lines.push(`- ${a}`);
  }

  lines.push('', '> 脱敏声明: 本报告按 §10.22 白名单生成，不含任何 API 密钥、本地绝对路径或私有凭据。');
  return lines.join('\n') + '\n';
}

/**
 * 生成纯文本格式演后复盘报告（适用于剪贴板复制、终端输出与无 Markdown 环境）。
 */
export function buildPostShowReportText(ctx: PostShowReportContext | DiagContext): string {
  const summary = buildPostShowSummaryJson(ctx);
  const logStats = parseShowLogStats(
    ctx.showLogJsonl,
    'lineCount' in ctx ? ctx.lineCount : undefined,
  );
  const links = ctx.links ?? [];
  const alarms = ctx.alarms ?? [];
  const userNote = typeof ctx.userNote === 'string' ? ctx.userNote.trim() : '';

  const lines: string[] = [
    '=== RoboATC 演后复盘报告 ===',
    `生成时间: ${summary.generatedAt}`,
    `应用版本: ${summary.appVersion ?? '（未标注）'}`,
    `日志规模: ${logStats.lineCount} 行（事件 ${logStats.events.length} / 笔记 ${logStats.notes.length}）`,
    `机队链路: ${links.length ? links.map((l) => `${l.robot}${l.live ? '[在线]' : '[离线]'}`).join(' ') : '（无链路快照）'}`,
  ];

  if (userNote) {
    lines.push('', '[现象速记]', `  ${userNote}`);
  }

  lines.push('', '[巡边自检结果]');
  const perim = summary.perimeterVerification;
  if (!perim) {
    lines.push('  未提供巡边自检数据');
  } else {
    lines.push(
      `  最终状态: ${perim.finalState} | 全队通过: ${perim.allPassed ? '是' : '否'}${perim.readyToStart !== undefined ? ` | 开演门禁: ${perim.readyToStart ? '允许' : '拦截'}` : ''}`,
      `  最大偏差: ${fmtMeters(perim.maxPoseDeviationM)} | 最小安全净距: ${fmtMeters(perim.minSafetyClearanceM)} | 最小车距: ${fmtMeters(perim.minRobotClearanceM)} | 耗时: ${fmtDurationMs(perim.elapsedMs)}`,
    );
    if (perim.failureReasons && perim.failureReasons.length > 0) {
      lines.push(`  失败原因: ${perim.failureReasons.join('；')}`);
    }
    for (const r of perim.robots) {
      const reasons = r.failureReasons && r.failureReasons.length > 0 ? ` | 原因: ${r.failureReasons.join('; ')}` : '';
      lines.push(
        `  - #${r.robot} [${r.status}] 起始偏差=${fmtMeters(r.startPoseErrorM)} 漂移=${fmtMeters(r.maxOdometryDriftM)} 安全净距=${fmtMeters(r.minSafetyClearanceM)} 车距=${fmtMeters(r.minRobotClearanceM)}${reasons}`,
      );
    }
  }

  lines.push('', '[机器人保险杠尺寸清单]');
  const fps = summary.robotFootprints;
  if (!fps || fps.length === 0) {
    lines.push('  未提供外部 settings.json 或实测保险杠尺寸清单');
  } else {
    for (const fp of fps) {
      const off = fp.bumperOffsetM
        ? ` offset=(${fp.bumperOffsetM.xM.toFixed(3)},${fp.bumperOffsetM.yM.toFixed(3)})`
        : '';
      const detail = fp.sourceDetail ? ` (${fp.sourceDetail})` : '';
      lines.push(`  - #${fp.robot} ${fp.lengthM.toFixed(3)}m x ${fp.widthM.toFixed(3)}m${off} 来源=${fp.source}${detail}`);
    }
  }

  lines.push('', '[实时调度与让行统计]');
  const disp = summary.dispatchSummary;
  if (!disp) {
    lines.push('  未提供视觉改线与实时调度统计');
  } else {
    lines.push(
      `  视觉改线=${disp.visionRerouteCount} | 冲突预测=${disp.conflictPredictionCount} | 让行等待=${disp.yieldHoldCount} (累计 ${fmtDurationMs(disp.totalYieldWaitMs)}) | 改任务=${disp.taskSwitchCount}`,
    );
    if (disp.priorityAssignedCount !== undefined || disp.autoResumedCount !== undefined || disp.singleStopCount !== undefined) {
      lines.push(
        `  人工先行=${disp.priorityAssignedCount ?? '--'} | 自动续行=${disp.autoResumedCount ?? '--'} | 单机停止=${disp.singleStopCount ?? '--'}`,
      );
    }
  }

  lines.push('', '[5900 多终端全场急停审计]');
  const estops = summary.estopAudit;
  if (!estops) {
    lines.push('  未提供 5900 多终端急停审计记录');
  } else if (estops.length === 0) {
    lines.push('  本场无 5900 多终端全场急停触发记录（0 次）');
  } else {
    lines.push(`  累计触发: ${estops.length} 次（禁止自动恢复 autoResumeAllowed=false）`);
    for (const rec of estops) {
      const name = rec.sourceDisplayName ? `/${rec.sourceDisplayName}` : '';
      lines.push(
        `  - #${rec.seq ?? '-'} ${fmtTimestampIso(rec.triggeredAtMs)} role=${rec.sourceRole} terminal=${rec.sourceTerminalId}${name} 原因=${rec.reason ?? '未填写'}`,
      );
    }
  }

  if (alarms.length > 0) {
    lines.push('', `[最近告警 (${alarms.length} 条)]`);
    for (const a of alarms.slice(0, 30)) lines.push(`  - ${a}`);
  }

  lines.push('', '脱敏声明: 本报告按 §10.22 白名单生成，不含任何 API 密钥或本地凭据。');
  return lines.join('\n') + '\n';
}

const WPILOG_MAGIC_SIG = [0x57, 0x50, 0x49, 0x4c, 0x4f, 0x47] as const;

function sanitizeWpilogAttachmentName(raw: string): string | null {
  const base = sanitizeSourceLabel(raw);
  if (!base || base.includes('..') || base.includes('/') || base.includes('\\')) return null;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,172}\.wpilog$/.test(base)) return null;
  return base;
}

function hasValidWpilogMagic(bytes: Uint8Array | undefined): bytes is Uint8Array {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 12) return false;
  for (let i = 0; i < 6; i++) {
    if (bytes[i] !== WPILOG_MAGIC_SIG[i]) return false;
  }
  return true;
}

function normalizeWpilogAttachments(
  raw: readonly DiagWpilogAttachment[] | null | undefined,
): Array<DiagWpilogAttachment & { safeName: string }> {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const seen = new Set<string>();
  const out: Array<DiagWpilogAttachment & { safeName: string }> = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const safeName = sanitizeWpilogAttachmentName(item.fileName);
    if (!safeName || seen.has(safeName)) continue;
    if (!hasValidWpilogMagic(item.bytes)) continue;
    seen.add(safeName);
    out.push({ ...item, safeName });
  }
  return out;
}

const MAX_SIDECAR_LOG_CHARS = 65_536;

function sanitizeSidecarLogText(raw: string): string {
  return raw
    .replace(/sk-[A-Za-z0-9]{16,}/g, 'sk-[REDACTED]')
    .replace(/(?:roboatc|ghpaths)\.ai\.key/g, '[REDACTED_KEY_REF]')
    .replace(/\/(?:Users|home)\/(?!lvuser\/)[A-Za-z0-9._-]+\//g, '/<user>/')
    .replace(/[A-Za-z]:\\Users\\[A-Za-z0-9._-]+\\/g, '<user>\\')
    .slice(-MAX_SIDECAR_LOG_CHARS);
}

function normalizeSidecarLogs(
  raw: DiagSidecarLogsPayload | null | undefined,
): Array<{ safeWhich: string; text: string; truncated: boolean }> {
  if (!raw || !Array.isArray(raw.logs) || raw.logs.length === 0) return [];
  const seen = new Set<string>();
  const out: Array<{ safeWhich: string; text: string; truncated: boolean }> = [];
  for (const item of raw.logs) {
    if (!item || typeof item.which !== 'string' || typeof item.content !== 'string') continue;
    const safeWhich = item.which.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32);
    if (!safeWhich || seen.has(safeWhich)) continue;
    const cleaned = sanitizeSidecarLogText(item.content);
    if (!cleaned.trim()) continue;
    seen.add(safeWhich);
    out.push({ safeWhich, text: cleaned, truncated: Boolean(item.truncated) });
  }
  return out;
}

/** 采集 → 文件集（白名单）;返回 [文件名, 内容][]（100% 兼容旧版 5 文件契约，并附演后复盘报告与结构化摘要） */
export function buildDiagFiles(ctx: DiagContext): Array<[string, string]> {
  const now = new Date();
  const summary = buildPostShowSummaryJson({ ...ctx, generatedAt: now });
  const files: Array<[string, string]> = [];
  const wpilogAtts = normalizeWpilogAttachments(ctx.wpilogAttachments);
  const sidecarLogs = normalizeSidecarLogs(ctx.sidecarLogs);

  const perimBrief = summary.perimeterVerification
    ? `${summary.perimeterVerification.finalState}（全队通过:${summary.perimeterVerification.allPassed ? '是' : '否'}，最小安全净距 ${fmtMeters(summary.perimeterVerification.minSafetyClearanceM)}）`
    : '未提供';
  const fpBrief =
    summary.robotFootprints && summary.robotFootprints.length > 0
      ? `${summary.robotFootprints.length} 台（settings.json 伴读 ${summary.robotFootprints.filter((f) => f.source === 'settings.json').length} 台）`
      : '未提供';
  const dispBrief = summary.dispatchSummary
    ? `改线 ${summary.dispatchSummary.visionRerouteCount} / 冲突 ${summary.dispatchSummary.conflictPredictionCount} / 让行 ${summary.dispatchSummary.yieldHoldCount} / 改任务 ${summary.dispatchSummary.taskSwitchCount}`
    : '未提供';
  const estopBrief = summary.estopAudit
    ? `${summary.estopAudit.length} 次${summary.estopAudit.length > 0 ? `（末次角色:${summary.estopAudit[summary.estopAudit.length - 1]!.sourceRole}）` : ''}`
    : '未提供';

  // manifest 一页速览（§10.22:时间/机型/现象速记 + 演后四项摘要）
  const macOs = macOsVersion();
  const manifestLines = [
    '# RoboATC 诊断包',
    '',
    `- 导出时间: ${now.toLocaleString()}`,
    `- 应用版本: ${ctx.appVersion}`,
    `- 系统环境: ${macOs}`,
    `- 机队: ${ctx.links.map((l) => `${l.robot}${l.live ? '✓' : '✗'}`).join(' ') || '（无）'}`,
    `- 最近告警: ${ctx.alarms.length ? `${ctx.alarms.length} 条（见 alarms.txt）` : '无'}`,
    `- 巡边自检: ${perimBrief}`,
    `- 保险杠尺寸清单: ${fpBrief}`,
    `- 调度与让行统计: ${dispBrief}`,
    `- 5900 多终端急停审计: ${estopBrief}`,
    ...(wpilogAtts.length > 0
      ? [`- 机器人 WPILOG 附件: ${wpilogAtts.length} 份（${wpilogAtts.map((a) => a.safeName).join(', ')}）`]
      : []),
    '',
    '## 现象速记',
    '',
    ctx.userNote.trim() || '（未填写）',
    '',
    '## 内容清单',
    '',
    '- show-log.jsonl —— 演出日志（录制中/上一场）',
    '- show-bundle.json —— 演出工程文件快照（路径/时间轴/事件）',
    '- links.json —— NT/DS 链路质量与硬件画像快照',
    '- alarms.txt —— 最近告警',
    '- post-show-report.md —— 演后复盘报告（含巡边/保险杠/调度让行/5900急停审计）',
    '- post-show-summary.json —— 演后复盘四项扩展结构化摘要',
    ...(wpilogAtts.length > 0
      ? [
          '- rio-logs/index.md —— 附入的机器人端 WPILOG 摘要与校验清单',
          ...wpilogAtts.map((a) => `- rio-logs/${a.safeName} —— 机器人端原始 WPILOG 二进制日志`),
        ]
      : []),
    ...(sidecarLogs.length > 0
      ? sidecarLogs.map((s) => `- sidecar-logs/${s.safeWhich}.log —— 脱敏有界侧车日志${s.truncated ? '（尾部截断）' : ''}`)
      : []),
    '',
    '> 脱敏声明:本包按 §10.22 白名单生成,不含任何密钥/凭据/本地偏好。',
  ];
  files.push(['manifest.md', manifestLines.join('\n')]);

  // 演出日志
  files.push(['show-log.jsonl', ctx.showLogJsonl ?? '（本次会话无录制）\n']);

  // 工程快照
  files.push(['show-bundle.json', ctx.showBundleJson]);

  // 链路/硬件快照
  files.push(['links.json', JSON.stringify({
    capturedAt: now.toISOString(),
    robots: ctx.links,
  }, null, 2)]);

  // 告警
  files.push(['alarms.txt', ctx.alarms.length ? ctx.alarms.join('\n') + '\n' : '（无）\n']);

  // 演后复盘 Markdown 报告与结构化摘要 JSON
  files.push(['post-show-report.md', buildPostShowReportMarkdown({ ...ctx, generatedAt: now })]);
  files.push(['post-show-summary.json', JSON.stringify(summary, null, 2) + '\n']);

  // 可选机器人端 WPILOG 脱敏摘要与可回放 JSONL
  if (wpilogAtts.length > 0) {
    files.push([
      'rio-logs/index.md',
      ['# 机器人端 WPILOG 附件清单', '', ...wpilogAtts.map((a) => a.summaryMarkdown)].join('\n\n') + '\n',
    ]);
    for (const att of wpilogAtts) {
      if (typeof att.replayJsonl === 'string' && att.replayJsonl.trim()) {
        files.push([`rio-logs/${att.safeName.replace(/\.wpilog$/i, '.jsonl')}`, att.replayJsonl]);
      }
    }
  }

  // 可选 Tauri 侧车日志（仅当存在非空日志时附入，严格保持无附件时 7 文件契约不变）
  for (const sc of sidecarLogs) {
    files.push([`sidecar-logs/${sc.safeWhich}.log`, sc.text.endsWith('\n') ? sc.text : `${sc.text}\n`]);
  }

  return files;
}

/** macOS 版本（WKWebView userAgent 含 "Mac OS X 10_15_7" 样式;取不到给 ua 摘要） */
function macOsVersion(): string {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  const m = /Mac OS X ([0-9_]+)/.exec(ua);
  return m ? `macOS ${m[1]!.replace(/_/g, '.')}` : ua.slice(0, 80) || 'unknown';
}

// ---- 零依赖 store-only zip（CRC32 + local headers + central directory）----

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    const idx = (c ^ bytes[i]!) & 0xff;
    c = (CRC_TABLE[idx] ?? 0) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/** 多文件 → zip 字节（store/无压缩;文件名 ASCII 化,支持 UTF-8 文本与原始二进制附件） */
export function buildZip(files: Array<[string, string | Uint8Array]>): Uint8Array {
  const enc = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const [name, content] of files) {
    const nameBytes = enc.encode(name.replace(/[^\x20-\x7e]/g, '_'));
    const data = typeof content === 'string' ? enc.encode(content) : content;
    const crc = crc32(data);
    const lh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);        // version needed
    lv.setUint16(6, 0x0800, true);    // UTF-8 names
    lv.setUint16(8, 0, true);         // store
    lv.setUint16(10, 0, true); lv.setUint16(12, 0x2821, true); // time/date(任意固定)
    lv.setUint32(14, crc, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    lh.set(nameBytes, 30);
    chunks.push(lh, data);
    const cd = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true); cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true); cv.setUint16(10, 0, true);
    cv.setUint16(12, 0, true); cv.setUint16(14, 0x2821, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true); cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    cd.set(nameBytes, 46);
    central.push(cd);
    offset += lh.length + data.length;
  }
  const centralSize = central.reduce((s, c) => s + c.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  const total = offset + centralSize + 22;
  const out = new Uint8Array(total);
  let p = 0;
  for (const c of [...chunks, ...central, eocd]) {
    out.set(c, p);
    p += c.length;
  }
  return out;
}

/** 脱敏终检:包内任何文件不得含密钥特征（双保险——白名单之外的最后闸门） */
export function diagSanityCheck(files: Array<[string, string]>): string | null {
  for (const [name, text] of files) {
    if (/sk-[A-Za-z0-9]{16,}/.test(text)) return `${name} 疑似含 API 密钥`;
    if (/(?:roboatc|ghpaths)\.ai\.key/.test(text)) return `${name} 引用了密钥存储键`;
  }
  return null;
}

/** 组装完整 zip 条目（白名单文本 + 校验后的二进制 WPILOG 附件） */
export function buildDiagZipEntries(
  ctx: DiagContext,
  textFiles: Array<[string, string]> = buildDiagFiles(ctx),
): Array<[string, string | Uint8Array]> {
  const entries: Array<[string, string | Uint8Array]> = [...textFiles];
  for (const att of normalizeWpilogAttachments(ctx.wpilogAttachments)) {
    entries.push([`rio-logs/${att.safeName}`, att.bytes]);
  }
  return entries;
}

/** 导出诊断包（浏览器=下载;Tauri 壳=保存面板）;返回错误文案或 null */
export async function exportDiagnostics(ctx: DiagContext): Promise<string | null> {
  const files = buildDiagFiles(ctx);
  const bad = diagSanityCheck(files);
  if (bad) return `脱敏检查未通过:${bad}`;
  const zip = buildZip(buildDiagZipEntries(ctx, files));
  const name = `roboatc-diag-${ctx.appVersion}-${new Date().toISOString().slice(0, 10)}.zip`;
  const okSaved = await saveBytes(zip, name, 'application/zip');
  return okSaved ? null : '保存取消';
}
