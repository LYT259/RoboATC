/**
 * usePathHotReload —— §9.2 排练期外部路径热重载 Hook 与纯状态机控制器（Wave 1 独立模块）。
 *
 * 能力与安全红线：
 *  1. 支持三种文件源：
 *     - File System Access API（`FileSystemFileHandle` 周期轮询检测，含可选伴读 `settings.json`）；
 *     - 手动/重选文件检测（降级 `<input type="file">` 兼容 Safari/Firefox/Tauri WebView）；
 *     - 确定性模拟测试钩子（`registerMockWatch` / `updateMockFile` / `flushDebounce` / `pollNow`）；
 *  2. 去抖变更检测（默认 250ms，可配可强制 flush）与稳定 SHA-256 指纹去重；
 *  3. 自动 / 手动应用模式：**自动模式同样受 `evaluateHotReloadGate` 硬拦截**，在非空闲、急停、
 *     演出模式锁或巡边自检中绝不静默覆写轨迹，一律挂入 `pending` 队列并提示「有新版待应用，请先停演进入空闲态」；
 *  4. 损坏/非法/超限文件严格 fail-closed 拒收，完整保留上一版已知良好路径与有效回滚快照；
 *  5. 一键应用附完整回滚快照（可一键回滚上一版路径与真实保险杠尺寸，同样受安全门保护），以及一键忽略。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_BUMPER_MARGIN_M,
  DEFAULT_STAGE,
  HOT_RELOAD_DEFAULT_DEBOUNCE_MS,
  HOT_RELOAD_DEFAULT_POLL_INTERVAL_MS,
  HOT_RELOAD_MAX_FILE_BYTES,
  HOT_RELOAD_MAX_SETTINGS_BYTES,
  applyHotReloadToShow,
  computePathContentFingerprint,
  evaluateHotReloadDiff,
  evaluateHotReloadGate,
  parseHotReloadCandidate,
  rollbackHotReloadOnShow,
  type CoordinateTransform2D,
  type HotReloadGateDecision,
  type HotReloadPathDiff,
  type HotReloadRollbackSnapshot,
  type HotReloadSafetyContext,
  type HotReloadValidationError,
  type ImportedExternalPath,
  type MarginInflationMode,
  type RobotFootprint,
  type RobotShowPath,
  type Show,
  type StageConfig,
  type StageZoneConfig,
} from '@roboatc/field-model';

/* ============================================================
 * 外部文件句柄与选项类型定义
 * ============================================================ */

export type HotReloadApplyMode = 'manual' | 'auto';
export type HotReloadSourceKind = 'fs-handle' | 'manual' | 'mock';

export interface ReadableFileLike {
  readonly name: string;
  readonly size: number;
  readonly lastModified: number;
  text(): Promise<string>;
}

export interface FileSystemFileHandleLike {
  readonly name: string;
  readonly kind?: 'file';
  getFile(): Promise<ReadableFileLike>;
}

export interface OpenFilePickerAcceptType {
  description?: string;
  accept: Record<string, string[]>;
}

export type ShowOpenFilePickerFn = (options?: {
  multiple?: boolean;
  excludeAcceptAllOption?: boolean;
  types?: OpenFilePickerAcceptType[];
}) => Promise<FileSystemFileHandleLike[]>;

export interface WatchedPathEntry {
  id: string;
  filename: string;
  robot: number;
  sourceKind: HotReloadSourceKind;
  hasCompanionSettings: boolean;
  settingsFilename: string | null;
  lastGoodFingerprint: string | null;
  lastAppliedFingerprint: string | null;
  lastSeenFingerprint: string | null;
  dismissedFingerprint: string | null;
  lastCheckedAtMs: number | null;
  lastChangedAtMs: number | null;
  lastFormat: ImportedExternalPath['format'] | null;
  lastError: HotReloadValidationError | null;
  status: 'watching' | 'pending' | 'applied' | 'error';
}

export interface HotReloadPendingItem {
  id: string;
  watchId: string;
  filename: string;
  robot: number;
  detectedAtMs: number;
  fingerprint: string;
  imported: ImportedExternalPath;
  diff: HotReloadPathDiff;
  blockedByGate: boolean;
  gateDecision: HotReloadGateDecision;
  deferredFromAuto: boolean;
}

export interface HotReloadErrorRecord {
  id: string;
  watchId: string;
  filename: string;
  robot: number;
  atMs: number;
  error: HotReloadValidationError;
  preservedLastGood: boolean;
}

export type HotReloadAuditKind =
  | 'watch-added'
  | 'watch-removed'
  | 'pending'
  | 'applied'
  | 'auto-applied'
  | 'gate-blocked'
  | 'dismissed'
  | 'rolled-back'
  | 'rejected-corrupt';

export interface HotReloadAuditEntry {
  id: string;
  atMs: number;
  kind: HotReloadAuditKind;
  watchId?: string;
  robot?: number;
  filename?: string;
  message: string;
}

export interface HotReloadActionResult {
  ok: boolean;
  gate: HotReloadGateDecision;
  reason?: string;
  snapshot?: HotReloadRollbackSnapshot;
  nextShow?: Show;
}

export interface PathHotReloadSnapshot {
  applyMode: HotReloadApplyMode;
  pollingEnabled: boolean;
  pollIntervalMs: number;
  debounceMs: number;
  fsAccessSupported: boolean;
  safety: HotReloadSafetyContext;
  gate: HotReloadGateDecision;
  watches: WatchedPathEntry[];
  pending: HotReloadPendingItem[];
  rollbackStack: HotReloadRollbackSnapshot[];
  errors: HotReloadErrorRecord[];
  auditLog: HotReloadAuditEntry[];
  lastApplied: HotReloadRollbackSnapshot | null;
  lastPollAtMs: number | null;
  hasRiskyPending: boolean;
}

export interface WatchRegistrationOptions {
  robot: number;
  filename?: string;
  settingsFilename?: string | null;
  companionSettingsText?: string | null;
  transform?: CoordinateTransform2D;
  fieldCenterToStage?: {
    fieldLengthM: number;
    fieldWidthM: number;
    rotationRad?: number;
    stageOffsetX?: number;
    stageOffsetY?: number;
  };
  /** true = 首次读取仅作为已知基线指纹，不生成待应用项；false（默认）= 首次即参与 diff/应用 */
  seedBaseline?: boolean;
}

export interface HotReloadApplyPayload {
  watchId: string;
  filename: string;
  imported: ImportedExternalPath;
  diff: HotReloadPathDiff;
  nextShow: Show;
  nextFootprint: RobotFootprint;
  nextBumperOffsetM: { xM: number; yM: number };
  rollbackSnapshot: HotReloadRollbackSnapshot;
  autoApplied: boolean;
}

export interface HotReloadRollbackPayload {
  snapshot: HotReloadRollbackSnapshot;
  nextShow: Show;
  restoredPath: RobotShowPath | null;
  restoredFootprint: RobotFootprint;
  restoredBumperOffsetM: { xM: number; yM: number };
}

export interface PathHotReloadEngineOptions {
  show: Show;
  safety: HotReloadSafetyContext;
  footprintsByRobot?: ReadonlyMap<number, RobotFootprint>;
  bumperOffsetsByRobot?: ReadonlyMap<number, { xM: number; yM: number }>;
  stage?: StageConfig;
  stageZones?: StageZoneConfig;
  marginM?: number;
  marginMode?: MarginInflationMode;
  applyMode?: HotReloadApplyMode;
  debounceMs?: number;
  pollIntervalMs?: number;
  maxFileBytes?: number;
  maxSettingsBytes?: number;
  fsAccessSupported?: boolean;
  nowMs?: () => number;
  onApplyPath?: (payload: HotReloadApplyPayload) => void;
  onRollbackPath?: (payload: HotReloadRollbackPayload) => void;
  onShowChange?: (nextShow: Show) => void;
}

interface InternalWatch {
  entry: WatchedPathEntry;
  handle?: FileSystemFileHandleLike;
  settingsHandle?: FileSystemFileHandleLike | null;
  mockContent?: string;
  mockSettingsText?: string | null;
  lastRawPathText: string | null;
  mockVersion: number;
  lastPolledMockVersion: number;
  companionSettingsText: string | null;
  transform?: CoordinateTransform2D;
  fieldCenterToStage?: WatchRegistrationOptions['fieldCenterToStage'];
  seedNextAsBaseline: boolean;
}

interface BufferedChange {
  watchId: string;
  rawText: string;
  settingsText: string | null;
  timer: ReturnType<typeof setTimeout> | null;
}

const MAX_ERRORS = 20;
const MAX_AUDIT = 60;
const MAX_ROLLBACK_STACK = 24;
const MAX_PENDING_QUEUE = 32;

export const DEFAULT_HOT_RELOAD_SAFETY: HotReloadSafetyContext = {
  showPhase: 'idle',
  estopLatched: false,
  showModeLocked: false,
  perimeterRunning: false,
};

/** 探测运行环境是否支持 File System Access API（window.showOpenFilePicker） */
export function isFileSystemAccessSupported(): boolean {
  if (typeof window === 'undefined') return false;
  const candidate = (window as unknown as { showOpenFilePicker?: unknown }).showOpenFilePicker;
  return typeof candidate === 'function';
}

/* ============================================================
 * 纯 TS 热重载状态机控制器（零 React/DOM 强依赖，Node 可直接单测）
 * ============================================================ */

export class PathHotReloadEngine {
  private currentShow: Show;
  private safety: HotReloadSafetyContext;
  private footprintsByRobot: Map<number, RobotFootprint>;
  private bumperOffsetsByRobot: Map<number, { xM: number; yM: number }>;
  private stage: StageConfig;
  private stageZones: StageZoneConfig | undefined;
  private marginM: number;
  private marginMode: MarginInflationMode;
  private applyMode: HotReloadApplyMode;
  private pollingEnabled: boolean;
  private pollIntervalMs: number;
  private debounceMs: number;
  private maxFileBytes: number;
  private maxSettingsBytes: number;
  private fsAccessSupported: boolean;
  private nowMs: () => number;
  private onApplyPath?: (payload: HotReloadApplyPayload) => void;
  private onRollbackPath?: (payload: HotReloadRollbackPayload) => void;
  private onShowChange?: (nextShow: Show) => void;

  private watches: Map<string, InternalWatch>;
  private pending: HotReloadPendingItem[];
  private rollbackStack: HotReloadRollbackSnapshot[];
  private errors: HotReloadErrorRecord[];
  private auditLog: HotReloadAuditEntry[];
  private lastPollAtMs: number | null;
  private buffered: Map<string, BufferedChange>;
  private listeners: Set<(snap: PathHotReloadSnapshot) => void>;
  private seqCounter: number;
  private pollingInFlight: boolean;
  private snapshotCache: PathHotReloadSnapshot;

  constructor(options: PathHotReloadEngineOptions) {
    this.currentShow = options.show;
    this.safety = { ...options.safety };
    this.footprintsByRobot = new Map<number, RobotFootprint>(options.footprintsByRobot ?? []);
    this.bumperOffsetsByRobot = new Map<number, { xM: number; yM: number }>(
      options.bumperOffsetsByRobot ?? [],
    );
    this.stage = options.stage ?? DEFAULT_STAGE;
    this.stageZones = options.stageZones ?? options.show.stageZones;
    this.marginM =
      typeof options.marginM === 'number' && Number.isFinite(options.marginM) && options.marginM >= 0
        ? options.marginM
        : DEFAULT_BUMPER_MARGIN_M;
    this.marginMode = options.marginMode ?? 'shared-clearance';
    this.applyMode = options.applyMode ?? 'manual';
    this.pollingEnabled = true;
    this.pollIntervalMs =
      typeof options.pollIntervalMs === 'number' && options.pollIntervalMs >= 100
        ? Math.floor(options.pollIntervalMs)
        : HOT_RELOAD_DEFAULT_POLL_INTERVAL_MS;
    this.debounceMs =
      typeof options.debounceMs === 'number' && options.debounceMs >= 0
        ? Math.floor(options.debounceMs)
        : HOT_RELOAD_DEFAULT_DEBOUNCE_MS;
    this.maxFileBytes =
      typeof options.maxFileBytes === 'number' && options.maxFileBytes > 0
        ? Math.floor(options.maxFileBytes)
        : HOT_RELOAD_MAX_FILE_BYTES;
    this.maxSettingsBytes =
      typeof options.maxSettingsBytes === 'number' && options.maxSettingsBytes > 0
        ? Math.floor(options.maxSettingsBytes)
        : HOT_RELOAD_MAX_SETTINGS_BYTES;
    this.fsAccessSupported = options.fsAccessSupported ?? isFileSystemAccessSupported();
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.onApplyPath = options.onApplyPath;
    this.onRollbackPath = options.onRollbackPath;
    this.onShowChange = options.onShowChange;

    this.watches = new Map<string, InternalWatch>();
    this.pending = [];
    this.rollbackStack = [];
    this.errors = [];
    this.auditLog = [];
    this.lastPollAtMs = null;
    this.buffered = new Map<string, BufferedChange>();
    this.listeners = new Set();
    this.seqCounter = 0;
    this.pollingInFlight = false;
    this.snapshotCache = this.buildSnapshot();
  }

  private nextId(prefix: string): string {
    this.seqCounter += 1;
    return `${prefix}-${this.seqCounter}`;
  }

  private buildSnapshot(): PathHotReloadSnapshot {
    const gate = evaluateHotReloadGate(this.safety);
    const watches = [...this.watches.values()].map((w) => ({ ...w.entry }));
    const pending = this.pending.map((item) => ({
      ...item,
      blockedByGate: !gate.allowed,
      gateDecision: gate,
    }));
    const rollbackStack = [...this.rollbackStack];
    const lastApplied =
      rollbackStack.length > 0 ? rollbackStack[rollbackStack.length - 1]! : null;
    const hasRiskyPending = pending.some((p) => p.diff.hasNewRisk);

    return {
      applyMode: this.applyMode,
      pollingEnabled: this.pollingEnabled,
      pollIntervalMs: this.pollIntervalMs,
      debounceMs: this.debounceMs,
      fsAccessSupported: this.fsAccessSupported,
      safety: { ...this.safety },
      gate,
      watches,
      pending,
      rollbackStack,
      errors: [...this.errors],
      auditLog: [...this.auditLog],
      lastApplied,
      lastPollAtMs: this.lastPollAtMs,
      hasRiskyPending,
    };
  }

  private emit(): void {
    this.snapshotCache = this.buildSnapshot();
    for (const listener of this.listeners) {
      listener(this.snapshotCache);
    }
  }

  private appendAudit(
    kind: HotReloadAuditKind,
    message: string,
    extra?: { watchId?: string; robot?: number; filename?: string },
  ): void {
    this.auditLog.push({
      id: this.nextId('audit'),
      atMs: this.nowMs(),
      kind,
      ...(extra?.watchId ? { watchId: extra.watchId } : {}),
      ...(extra?.robot !== undefined ? { robot: extra.robot } : {}),
      ...(extra?.filename ? { filename: extra.filename } : {}),
      message,
    });
    if (this.auditLog.length > MAX_AUDIT) {
      this.auditLog.splice(0, this.auditLog.length - MAX_AUDIT);
    }
  }

  private recordError(
    watch: InternalWatch,
    error: HotReloadValidationError,
    fingerprint: string,
  ): void {
    watch.entry.lastSeenFingerprint = fingerprint;
    watch.entry.lastCheckedAtMs = this.nowMs();
    watch.entry.lastError = error;
    watch.entry.status = 'error';
    // 清理该监听项的陈旧未应用队列条目，避免与 error 状态矛盾；已应用的 currentShow 与回滚快照绝不动
    this.pending = this.pending.filter((p) => p.watchId !== watch.entry.id);

    // 保留上一版已知良好路径（currentShow 与 watch.entry.lastGoodFingerprint / lastAppliedFingerprint 绝不动）
    this.errors.unshift({
      id: this.nextId('err'),
      watchId: watch.entry.id,
      filename: watch.entry.filename,
      robot: watch.entry.robot,
      atMs: this.nowMs(),
      error,
      preservedLastGood: true,
    });
    if (this.errors.length > MAX_ERRORS) {
      this.errors.length = MAX_ERRORS;
    }

    this.appendAudit(
      'rejected-corrupt',
      `已拒收损坏/非法文件 ${watch.entry.filename}（${error.code}），保留上一版已知良好路径`,
      {
        watchId: watch.entry.id,
        robot: watch.entry.robot,
        filename: watch.entry.filename,
      },
    );
  }

  public getSnapshot(): PathHotReloadSnapshot {
    return this.snapshotCache;
  }

  public getCurrentShow(): Show {
    return this.currentShow;
  }

  public subscribe(listener: (snap: PathHotReloadSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** 同步最新外部 Show、安全门上下文与场地/四区/保险杠配置（绝不在恢复空闲时静默自动应用 pending） */
  public updateContext(patch: {
    show?: Show;
    safety?: HotReloadSafetyContext;
    footprintsByRobot?: ReadonlyMap<number, RobotFootprint>;
    bumperOffsetsByRobot?: ReadonlyMap<number, { xM: number; yM: number }>;
    stage?: StageConfig;
    stageZones?: StageZoneConfig;
    marginM?: number;
    marginMode?: MarginInflationMode;
    onApplyPath?: (payload: HotReloadApplyPayload) => void;
    onRollbackPath?: (payload: HotReloadRollbackPayload) => void;
    onShowChange?: (nextShow: Show) => void;
  }): void {
    let changed = false;
    let showChanged = false;
    if (patch.show && patch.show !== this.currentShow) {
      this.currentShow = patch.show;
      changed = true;
      showChanged = true;
    }
    if (patch.safety) {
      const prev = this.safety;
      const next = patch.safety;
      if (
        prev.showPhase !== next.showPhase ||
        prev.estopLatched !== next.estopLatched ||
        prev.showModeLocked !== next.showModeLocked ||
        prev.perimeterRunning !== next.perimeterRunning
      ) {
        this.safety = { ...next };
        changed = true;
      }
    }
    if (patch.footprintsByRobot) {
      this.footprintsByRobot = new Map<number, RobotFootprint>(patch.footprintsByRobot);
    }
    if (patch.bumperOffsetsByRobot) {
      this.bumperOffsetsByRobot = new Map<number, { xM: number; yM: number }>(
        patch.bumperOffsetsByRobot,
      );
    }
    if (patch.stage) this.stage = patch.stage;
    if ('stageZones' in patch) this.stageZones = patch.stageZones;
    if (typeof patch.marginM === 'number' && Number.isFinite(patch.marginM) && patch.marginM >= 0) {
      this.marginM = patch.marginM;
    }
    if (patch.marginMode) this.marginMode = patch.marginMode;
    if ('onApplyPath' in patch) this.onApplyPath = patch.onApplyPath;
    if ('onRollbackPath' in patch) this.onRollbackPath = patch.onRollbackPath;
    if ('onShowChange' in patch) this.onShowChange = patch.onShowChange;

    if (showChanged && this.pending.length > 0) {
      this.refreshPendingDiffs();
    }

    if (changed) {
      this.emit();
    }
  }

  public setApplyMode(mode: HotReloadApplyMode): void {
    if (this.applyMode === mode) return;
    this.applyMode = mode;
    this.emit();
  }

  public setPollingEnabled(enabled: boolean): void {
    if (this.pollingEnabled === enabled) return;
    this.pollingEnabled = enabled;
    this.emit();
  }

  /** 注册 File System Access API 句柄监听并立即探测一次 */
  public async addFileHandleWatch(
    handle: FileSystemFileHandleLike,
    options: WatchRegistrationOptions & { settingsHandle?: FileSystemFileHandleLike | null },
  ): Promise<string> {
    const id = this.nextId('watch');
    const filename = options.filename?.trim() || handle.name || 'external.path';
    const settingsFilename =
      options.settingsFilename ?? options.settingsHandle?.name ?? null;
    const entry: WatchedPathEntry = {
      id,
      filename,
      robot: options.robot,
      sourceKind: 'fs-handle',
      hasCompanionSettings: Boolean(options.settingsHandle || options.companionSettingsText),
      settingsFilename,
      lastGoodFingerprint: null,
      lastAppliedFingerprint: null,
      lastSeenFingerprint: null,
      dismissedFingerprint: null,
      lastCheckedAtMs: null,
      lastChangedAtMs: null,
      lastFormat: null,
      lastError: null,
      status: 'watching',
    };
    const internal: InternalWatch = {
      entry,
      handle,
      settingsHandle: options.settingsHandle ?? null,
      lastRawPathText: null,
      mockVersion: 0,
      lastPolledMockVersion: -1,
      companionSettingsText: options.companionSettingsText ?? null,
      transform: options.transform,
      fieldCenterToStage: options.fieldCenterToStage,
      seedNextAsBaseline: options.seedBaseline === true,
    };
    this.watches.set(id, internal);
    this.appendAudit('watch-added', `开始监听外部路径 ${filename} → #${options.robot}`, {
      watchId: id,
      robot: options.robot,
      filename,
    });
    this.emit();

    await this.pollWatch(id, true);
    return id;
  }

  /** 手动/重选文件检测（同 robot + filename 复用原 watch 项，方便跨浏览器手动热重载） */
  public ingestManualContent(
    rawText: string,
    options: WatchRegistrationOptions & { watchId?: string; immediate?: boolean },
  ): string {
    let targetWatch: InternalWatch | undefined;
    const filename = options.filename?.trim() || 'manual.path';
    if (options.watchId) {
      targetWatch = this.watches.get(options.watchId);
    }
    if (!targetWatch) {
      for (const w of this.watches.values()) {
        if (
          w.entry.sourceKind === 'manual' &&
          w.entry.robot === options.robot &&
          w.entry.filename === filename
        ) {
          targetWatch = w;
          break;
        }
      }
    }

    if (!targetWatch) {
      const id = this.nextId('watch');
      const entry: WatchedPathEntry = {
        id,
        filename,
        robot: options.robot,
        sourceKind: 'manual',
        hasCompanionSettings: Boolean(options.companionSettingsText),
        settingsFilename: options.settingsFilename ?? null,
        lastGoodFingerprint: null,
        lastAppliedFingerprint: null,
        lastSeenFingerprint: null,
        dismissedFingerprint: null,
        lastCheckedAtMs: null,
        lastChangedAtMs: null,
        lastFormat: null,
        lastError: null,
        status: 'watching',
      };
      targetWatch = {
        entry,
        lastRawPathText: null,
        mockVersion: 0,
        lastPolledMockVersion: -1,
        companionSettingsText: options.companionSettingsText ?? null,
        transform: options.transform,
        fieldCenterToStage: options.fieldCenterToStage,
        seedNextAsBaseline: options.seedBaseline === true,
      };
      this.watches.set(id, targetWatch);
      this.appendAudit('watch-added', `登记手动路径检测 ${filename} → #${options.robot}`, {
        watchId: id,
        robot: options.robot,
        filename,
      });
    } else if (options.companionSettingsText !== undefined) {
      targetWatch.companionSettingsText = options.companionSettingsText;
      targetWatch.entry.hasCompanionSettings = Boolean(options.companionSettingsText);
      if (options.settingsFilename !== undefined) {
        targetWatch.entry.settingsFilename = options.settingsFilename;
      }
    }

    const settingsText =
      options.companionSettingsText !== undefined
        ? options.companionSettingsText
        : targetWatch.companionSettingsText;

    if (options.immediate !== false) {
      this.processPayload(targetWatch, rawText, settingsText);
    } else {
      this.schedulePayload(targetWatch.entry.id, rawText, settingsText);
    }
    return targetWatch.entry.id;
  }

  /** 登记因单文件体积超限在读取前即被拦截的手动文件（不将大文件读入内存，完整保留旧版） */
  public reportOversizedManualFile(params: {
    filename: string;
    robot: number;
    byteSize: number;
    isSettings?: boolean;
  }): string {
    const filename = params.filename.trim() || 'oversize.path';
    let targetWatch: InternalWatch | undefined;
    for (const w of this.watches.values()) {
      if (
        w.entry.sourceKind === 'manual' &&
        w.entry.robot === params.robot &&
        w.entry.filename === filename
      ) {
        targetWatch = w;
        break;
      }
    }
    if (!targetWatch) {
      const id = this.nextId('watch');
      targetWatch = {
        entry: {
          id,
          filename,
          robot: params.robot,
          sourceKind: 'manual',
          hasCompanionSettings: false,
          settingsFilename: null,
          lastGoodFingerprint: null,
          lastAppliedFingerprint: null,
          lastSeenFingerprint: null,
          dismissedFingerprint: null,
          lastCheckedAtMs: null,
          lastChangedAtMs: null,
          lastFormat: null,
          lastError: null,
          status: 'watching',
        },
        lastRawPathText: null,
        mockVersion: 0,
        lastPolledMockVersion: -1,
        companionSettingsText: null,
        seedNextAsBaseline: false,
      };
      this.watches.set(id, targetWatch);
    }

    const limit = params.isSettings ? this.maxSettingsBytes : this.maxFileBytes;
    const code = params.isSettings ? 'SETTINGS_TOO_LARGE' : 'FILE_TOO_LARGE';
    const label = params.isSettings ? '伴读 settings.json' : '路径文件';
    this.recordError(
      targetWatch,
      {
        code,
        message: `${label}体积 ${params.byteSize} 字节超出上限 ${limit} 字节，已拒收并保留旧版路径`,
      },
      `oversize:${params.byteSize}:${filename}`,
    );
    this.emit();
    return targetWatch.entry.id;
  }

  /** 注册模拟测试监听项（供单测与无头冒烟确定性触发外部文件保存） */
  public registerMockWatch(
    initialContent: string,
    options: WatchRegistrationOptions,
  ): string {
    const id = this.nextId('watch');
    const filename = options.filename?.trim() || 'mock.path';
    const entry: WatchedPathEntry = {
      id,
      filename,
      robot: options.robot,
      sourceKind: 'mock',
      hasCompanionSettings: Boolean(options.companionSettingsText),
      settingsFilename: options.settingsFilename ?? null,
      lastGoodFingerprint: null,
      lastAppliedFingerprint: null,
      lastSeenFingerprint: null,
      dismissedFingerprint: null,
      lastCheckedAtMs: null,
      lastChangedAtMs: null,
      lastFormat: null,
      lastError: null,
      status: 'watching',
    };
    const internal: InternalWatch = {
      entry,
      mockContent: initialContent,
      mockSettingsText: options.companionSettingsText ?? null,
      lastRawPathText: null,
      mockVersion: 1,
      lastPolledMockVersion: 0,
      companionSettingsText: options.companionSettingsText ?? null,
      transform: options.transform,
      fieldCenterToStage: options.fieldCenterToStage,
      seedNextAsBaseline: options.seedBaseline === true,
    };
    this.watches.set(id, internal);
    this.appendAudit('watch-added', `注册模拟监听 ${filename} → #${options.robot}`, {
      watchId: id,
      robot: options.robot,
      filename,
    });
    // 立即处理初始内容（同步无去抖延迟，避免注册期出现竞态）
    internal.lastPolledMockVersion = internal.mockVersion;
    this.processPayload(internal, initialContent, internal.mockSettingsText ?? null);
    return id;
  }

  /** 模拟外部编辑器保存新版本文件（按 debounceMs 去抖，可通过 flushDebounce 立即触发） */
  public updateMockFile(
    watchId: string,
    nextContent: string,
    nextSettingsText?: string | null,
  ): boolean {
    const w = this.watches.get(watchId);
    if (!w || w.entry.sourceKind !== 'mock') return false;
    w.mockContent = nextContent;
    if (nextSettingsText !== undefined) {
      w.mockSettingsText = nextSettingsText;
      w.companionSettingsText = nextSettingsText;
      w.entry.hasCompanionSettings = Boolean(nextSettingsText);
    }
    w.mockVersion += 1;
    w.lastPolledMockVersion = w.mockVersion;
    this.schedulePayload(watchId, nextContent, w.mockSettingsText ?? null);
    return true;
  }

  /** 附加或更新某监听项的伴读 settings.json 文本（若已有上次合法路径缓存则立刻重算指纹与 diff） */
  public attachCompanionSettings(
    watchId: string,
    settingsText: string | null,
    settingsFilename?: string | null,
  ): boolean {
    const w = this.watches.get(watchId);
    if (!w) return false;
    w.companionSettingsText = settingsText;
    if (w.entry.sourceKind === 'mock') {
      w.mockSettingsText = settingsText;
    }
    w.entry.hasCompanionSettings = Boolean(settingsText || w.settingsHandle);
    w.entry.settingsFilename = settingsFilename ?? (settingsText ? 'settings.json' : null);
    if (w.lastRawPathText !== null) {
      this.processPayload(w, w.lastRawPathText, settingsText);
      return true;
    }
    this.emit();
    return true;
  }

  /** 移除监听项并清理其挂起的去抖定时器和待应用项 */
  public removeWatch(watchId: string): boolean {
    const w = this.watches.get(watchId);
    if (!w) return false;
    const buf = this.buffered.get(watchId);
    if (buf?.timer) clearTimeout(buf.timer);
    this.buffered.delete(watchId);
    this.watches.delete(watchId);
    this.pending = this.pending.filter((p) => p.watchId !== watchId);
    this.appendAudit('watch-removed', `已停止监听 ${w.entry.filename}`, {
      watchId,
      robot: w.entry.robot,
      filename: w.entry.filename,
    });
    this.emit();
    return true;
  }

  /** 轮询单个监听源 */
  public async pollWatch(watchId: string, immediate = false): Promise<void> {
    const w = this.watches.get(watchId);
    if (!w) return;

    if (w.entry.sourceKind === 'mock') {
      w.entry.lastCheckedAtMs = this.nowMs();
      if (w.mockVersion !== w.lastPolledMockVersion && typeof w.mockContent === 'string') {
        w.lastPolledMockVersion = w.mockVersion;
        if (immediate) {
          this.processPayload(w, w.mockContent, w.mockSettingsText ?? null);
        } else {
          this.schedulePayload(watchId, w.mockContent, w.mockSettingsText ?? null);
        }
      } else {
        this.emit();
      }
      return;
    }

    if (w.entry.sourceKind !== 'fs-handle' || !w.handle) return;

    try {
      const file = await w.handle.getFile();
      w.entry.lastCheckedAtMs = this.nowMs();

      // 超限前先基于 File.size 拦截，避免将超大畸形文件读入内存
      if (typeof file.size === 'number' && file.size > this.maxFileBytes) {
        const oversizeFp = `oversize:${file.size}:${file.lastModified}`;
        if (w.entry.lastSeenFingerprint !== oversizeFp) {
          this.recordError(
            w,
            {
              code: 'FILE_TOO_LARGE',
              message: `路径文件体积 ${file.size} 字节超出上限 ${this.maxFileBytes} 字节，已拒收并保留旧版路径`,
            },
            oversizeFp,
          );
          this.emit();
        }
        return;
      }

      let settingsText = w.companionSettingsText;
      if (w.settingsHandle) {
        const sf = await w.settingsHandle.getFile();
        if (typeof sf.size === 'number' && sf.size > this.maxSettingsBytes) {
          const oversizeSettingsFp = `settings-oversize:${sf.size}:${sf.lastModified}`;
          if (w.entry.lastSeenFingerprint !== oversizeSettingsFp) {
            this.recordError(
              w,
              {
                code: 'SETTINGS_TOO_LARGE',
                message: `伴读 settings.json 体积 ${sf.size} 字节超出上限 ${this.maxSettingsBytes} 字节`,
                field: 'companionSettingsInput',
              },
              oversizeSettingsFp,
            );
            this.emit();
          }
          return;
        }
        settingsText = await sf.text();
        w.companionSettingsText = settingsText;
      }

      const rawText = await file.text();
      const rawFp = computePathContentFingerprint(rawText, settingsText);
      if (rawFp === w.entry.lastSeenFingerprint) {
        return;
      }

      if (immediate) {
        this.processPayload(w, rawText, settingsText);
      } else {
        this.schedulePayload(watchId, rawText, settingsText);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const errFp = `read-error:${msg}`;
      if (w.entry.lastSeenFingerprint !== errFp) {
        this.recordError(
          w,
          {
            code: 'EMPTY_INPUT',
            message: `读取监听文件失败（权限失效或文件被移除）：${msg}`,
          },
          errFp,
        );
        this.emit();
      }
    }
  }

  /** 轮询全部监听源（防并发重入） */
  public async pollNow(immediate = false): Promise<void> {
    if (this.pollingInFlight) return;
    this.pollingInFlight = true;
    try {
      const ids = [...this.watches.keys()];
      for (const id of ids) {
        await this.pollWatch(id, immediate);
      }
      this.lastPollAtMs = this.nowMs();
      this.emit();
    } finally {
      this.pollingInFlight = false;
    }
  }

  private schedulePayload(watchId: string, rawText: string, settingsText: string | null): void {
    const existing = this.buffered.get(watchId);
    if (existing?.timer) {
      clearTimeout(existing.timer);
    }
    if (this.debounceMs <= 0) {
      this.buffered.delete(watchId);
      const w = this.watches.get(watchId);
      if (w) this.processPayload(w, rawText, settingsText);
      return;
    }
    const timer = setTimeout(() => {
      const entry = this.buffered.get(watchId);
      this.buffered.delete(watchId);
      const w = this.watches.get(watchId);
      if (w && entry) {
        this.processPayload(w, entry.rawText, entry.settingsText);
      }
    }, this.debounceMs);
    this.buffered.set(watchId, { watchId, rawText, settingsText, timer });
  }

  /** 立即冲刷去抖缓冲（同步处理，供测试与「立即检查」使用） */
  public flushDebounce(watchId?: string): number {
    const targetIds = watchId ? [watchId] : [...this.buffered.keys()];
    let flushed = 0;
    for (const id of targetIds) {
      const buf = this.buffered.get(id);
      if (!buf) continue;
      if (buf.timer) clearTimeout(buf.timer);
      this.buffered.delete(id);
      const w = this.watches.get(id);
      if (w) {
        this.processPayload(w, buf.rawText, buf.settingsText);
        flushed += 1;
      }
    }
    return flushed;
  }

  private processPayload(
    watch: InternalWatch,
    rawText: string,
    settingsText: string | null,
  ): void {
    const now = this.nowMs();
    watch.entry.lastCheckedAtMs = now;

    const parsed = parseHotReloadCandidate(rawText, {
      targetRobot: watch.entry.robot,
      filename: watch.entry.filename,
      companionSettingsInput: settingsText ?? undefined,
      transform: watch.transform,
      fieldCenterToStage: watch.fieldCenterToStage,
      maxFileBytes: this.maxFileBytes,
      maxSettingsBytes: this.maxSettingsBytes,
    });

    if (!parsed.ok) {
      this.recordError(watch, parsed.error, parsed.fingerprint);
      this.emit();
      return;
    }

    // 校验通过：清除该监听项的错误标记并缓存最近一次合法路径正文（受 maxFileBytes 有界约束）
    watch.lastRawPathText = rawText;
    watch.entry.lastSeenFingerprint = parsed.fingerprint;
    watch.entry.lastError = null;
    watch.entry.lastFormat = parsed.imported.format;

    // 若为初始基线登记，仅记录已知良好指纹，不触发变更事件
    if (watch.seedNextAsBaseline) {
      watch.seedNextAsBaseline = false;
      watch.entry.lastGoodFingerprint = parsed.fingerprint;
      watch.entry.lastAppliedFingerprint = parsed.fingerprint;
      watch.entry.status = 'watching';
      this.emit();
      return;
    }

    // 指纹未变动（与已应用或已显式忽略版本一致）→ 跳过
    if (
      parsed.fingerprint === watch.entry.lastAppliedFingerprint ||
      parsed.fingerprint === watch.entry.dismissedFingerprint
    ) {
      watch.entry.status = watch.entry.lastAppliedFingerprint ? 'applied' : 'watching';
      this.emit();
      return;
    }

    watch.entry.lastChangedAtMs = now;
    watch.entry.dismissedFingerprint = null;

    const diff = evaluateHotReloadDiff(this.currentShow, parsed.imported, {
      footprintsByRobot: this.footprintsByRobot,
      bumperOffsetsByRobot: this.bumperOffsetsByRobot,
      beforeFingerprint: watch.entry.lastAppliedFingerprint ?? watch.entry.lastGoodFingerprint,
      afterFingerprint: parsed.fingerprint,
      marginM: this.marginM,
      marginMode: this.marginMode,
      stage: this.stage,
      stageZones: this.stageZones ?? this.currentShow.stageZones,
    });

    const gate = evaluateHotReloadGate(this.safety);

    // 自动应用模式：同样严格受 evaluateHotReloadGate 硬拦截！
    // 仅限 showPhase === 'idle' && !estopLatched && !showModeLocked && !perimeterRunning 才自动应用
    if (this.applyMode === 'auto' && gate.allowed) {
      this.commitApply({
        watch,
        imported: parsed.imported,
        diff,
        fingerprint: parsed.fingerprint,
        autoApplied: true,
      });
      this.emit();
      return;
    }

    // 手动模式，或自动模式被安全门硬拦截 → 挂入 pending 队列
    const deferredFromAuto = this.applyMode === 'auto' && !gate.allowed;
    const item: HotReloadPendingItem = {
      id: this.nextId('pending'),
      watchId: watch.entry.id,
      filename: watch.entry.filename,
      robot: parsed.imported.path.robot,
      detectedAtMs: now,
      fingerprint: parsed.fingerprint,
      imported: parsed.imported,
      diff,
      blockedByGate: !gate.allowed,
      gateDecision: gate,
      deferredFromAuto,
    };

    // 同一监听源的旧未应用条目自动由新版替代
    this.pending = this.pending.filter((p) => p.watchId !== watch.entry.id);
    this.pending.unshift(item);
    if (this.pending.length > MAX_PENDING_QUEUE) {
      this.pending.length = MAX_PENDING_QUEUE;
    }

    watch.entry.lastGoodFingerprint = parsed.fingerprint;
    watch.entry.status = 'pending';

    if (deferredFromAuto) {
      this.appendAudit(
        'gate-blocked',
        `自动模式被安全门拦截：${watch.entry.filename} 已挂入待应用队列（${gate.message}）`,
        {
          watchId: watch.entry.id,
          robot: item.robot,
          filename: watch.entry.filename,
        },
      );
    } else {
      this.appendAudit(
        'pending',
        `检测到新版路径 ${watch.entry.filename}（${diff.summaryLine}）`,
        {
          watchId: watch.entry.id,
          robot: item.robot,
          filename: watch.entry.filename,
        },
      );
    }

    this.emit();
  }

  private commitApply(params: {
    watch: InternalWatch;
    imported: ImportedExternalPath;
    diff: HotReloadPathDiff;
    fingerprint: string;
    autoApplied: boolean;
  }): { snapshot: HotReloadRollbackSnapshot; nextShow: Show } {
    const { watch, imported, diff, fingerprint, autoApplied } = params;
    const now = this.nowMs();
    const applied = applyHotReloadToShow({
      show: this.currentShow,
      imported,
      watchId: watch.entry.id,
      filename: watch.entry.filename,
      appliedFingerprint: fingerprint,
      previousFingerprint: watch.entry.lastAppliedFingerprint,
      diffSummaryLine: diff.summaryLine,
      footprintsByRobot: this.footprintsByRobot,
      bumperOffsetsByRobot: this.bumperOffsetsByRobot,
      snapshotId: this.nextId('snap'),
      appliedAtMs: now,
    });

    this.currentShow = applied.nextShow;
    this.footprintsByRobot.set(imported.path.robot, applied.nextFootprint);
    this.bumperOffsetsByRobot.set(imported.path.robot, applied.nextBumperOffsetM);

    this.rollbackStack.push(applied.rollbackSnapshot);
    if (this.rollbackStack.length > MAX_ROLLBACK_STACK) {
      this.rollbackStack.splice(0, this.rollbackStack.length - MAX_ROLLBACK_STACK);
    }

    watch.entry.lastGoodFingerprint = fingerprint;
    watch.entry.lastAppliedFingerprint = fingerprint;
    watch.entry.lastError = null;
    watch.entry.status = 'applied';

    this.pending = this.pending.filter((p) => p.watchId !== watch.entry.id);
    this.refreshPendingDiffs();

    this.appendAudit(
      autoApplied ? 'auto-applied' : 'applied',
      `${autoApplied ? '空闲自动应用' : '已应用'} ${watch.entry.filename}（${diff.summaryLine}）`,
      {
        watchId: watch.entry.id,
        robot: imported.path.robot,
        filename: watch.entry.filename,
      },
    );

    this.onApplyPath?.({
      watchId: watch.entry.id,
      filename: watch.entry.filename,
      imported,
      diff,
      nextShow: applied.nextShow,
      nextFootprint: applied.nextFootprint,
      nextBumperOffsetM: applied.nextBumperOffsetM,
      rollbackSnapshot: applied.rollbackSnapshot,
      autoApplied,
    });
    this.onShowChange?.(applied.nextShow);

    return { snapshot: applied.rollbackSnapshot, nextShow: applied.nextShow };
  }

  private refreshPendingDiffs(): void {
    const gate = evaluateHotReloadGate(this.safety);
    this.pending = this.pending.map((item) => {
      const watch = this.watches.get(item.watchId);
      const diff = evaluateHotReloadDiff(this.currentShow, item.imported, {
        footprintsByRobot: this.footprintsByRobot,
        bumperOffsetsByRobot: this.bumperOffsetsByRobot,
        beforeFingerprint: watch?.entry.lastAppliedFingerprint ?? item.diff.beforeFingerprint,
        afterFingerprint: item.fingerprint,
        marginM: this.marginM,
        marginMode: this.marginMode,
        stage: this.stage,
        stageZones: this.stageZones ?? this.currentShow.stageZones,
      });
      return {
        ...item,
        diff,
        blockedByGate: !gate.allowed,
        gateDecision: gate,
      };
    });
  }

  /** 一键应用指定待应用项（严格受 evaluateHotReloadGate 硬门禁） */
  public applyPending(pendingId: string): HotReloadActionResult {
    const gate = evaluateHotReloadGate(this.safety);
    const item = this.pending.find((p) => p.id === pendingId);
    if (!item) {
      return { ok: false, gate, reason: 'pending_not_found' };
    }
    if (!gate.allowed) {
      item.blockedByGate = true;
      item.gateDecision = gate;
      this.appendAudit('gate-blocked', `拒绝应用 ${item.filename}：${gate.message}`, {
        watchId: item.watchId,
        robot: item.robot,
        filename: item.filename,
      });
      this.emit();
      return { ok: false, gate, reason: gate.reason ?? 'gate_blocked' };
    }

    const watch = this.watches.get(item.watchId);
    if (!watch) {
      return { ok: false, gate, reason: 'watch_not_found' };
    }

    // 应用前基于最新 Show 重算一次 diff 确保摘要精确
    const freshDiff = evaluateHotReloadDiff(this.currentShow, item.imported, {
      footprintsByRobot: this.footprintsByRobot,
      bumperOffsetsByRobot: this.bumperOffsetsByRobot,
      beforeFingerprint: watch.entry.lastAppliedFingerprint ?? item.diff.beforeFingerprint,
      afterFingerprint: item.fingerprint,
      marginM: this.marginM,
      marginMode: this.marginMode,
      stage: this.stage,
      stageZones: this.stageZones ?? this.currentShow.stageZones,
    });

    const { snapshot, nextShow } = this.commitApply({
      watch,
      imported: item.imported,
      diff: freshDiff,
      fingerprint: item.fingerprint,
      autoApplied: false,
    });
    this.emit();
    return { ok: true, gate, snapshot, nextShow };
  }

  /** 一键应用全部待应用项（严格受 evaluateHotReloadGate 硬门禁） */
  public applyAllPending(): HotReloadActionResult {
    const gate = evaluateHotReloadGate(this.safety);
    if (!gate.allowed) {
      this.appendAudit('gate-blocked', `拒绝批量应用：${gate.message}`);
      this.emit();
      return { ok: false, gate, reason: gate.reason ?? 'gate_blocked' };
    }
    const ids = this.pending.map((p) => p.id);
    if (ids.length === 0) {
      return { ok: false, gate, reason: 'empty_pending' };
    }
    let lastResult: HotReloadActionResult = { ok: false, gate, reason: 'empty_pending' };
    for (const id of ids) {
      lastResult = this.applyPending(id);
      if (!lastResult.ok) return lastResult;
    }
    return lastResult;
  }

  /** 一键忽略指定待应用项（不再重复弹出同一指纹） */
  public dismissPending(pendingId: string): boolean {
    const idx = this.pending.findIndex((p) => p.id === pendingId);
    if (idx < 0) return false;
    const item = this.pending[idx]!;
    this.pending.splice(idx, 1);

    const watch = this.watches.get(item.watchId);
    if (watch) {
      watch.entry.dismissedFingerprint = item.fingerprint;
      watch.entry.status = watch.entry.lastAppliedFingerprint ? 'applied' : 'watching';
    }

    this.appendAudit('dismissed', `已忽略 ${item.filename}（#${item.robot}）的本次变更`, {
      watchId: item.watchId,
      robot: item.robot,
      filename: item.filename,
    });
    this.emit();
    return true;
  }

  /** 一键回滚最近一次（或指定快照）热重载应用（同样严格受安全门保护） */
  public rollbackLast(snapshotId?: string): HotReloadActionResult {
    const gate = evaluateHotReloadGate(this.safety);
    if (!gate.allowed) {
      this.appendAudit('gate-blocked', `拒绝回滚：${gate.message}`);
      this.emit();
      return { ok: false, gate, reason: gate.reason ?? 'gate_blocked' };
    }
    if (this.rollbackStack.length === 0) {
      return { ok: false, gate, reason: 'empty_rollback_stack' };
    }

    let snapIndex = this.rollbackStack.length - 1;
    if (snapshotId) {
      snapIndex = this.rollbackStack.findIndex((s) => s.id === snapshotId);
      if (snapIndex < 0) {
        return { ok: false, gate, reason: 'snapshot_not_found' };
      }
    }

    const snapshot = this.rollbackStack[snapIndex]!;
    this.rollbackStack.splice(snapIndex, 1);

    const rolled = rollbackHotReloadOnShow(this.currentShow, snapshot);
    this.currentShow = rolled.nextShow;
    if (snapshot.previousFootprint) {
      this.footprintsByRobot.set(snapshot.robot, { ...snapshot.previousFootprint });
    } else {
      this.footprintsByRobot.delete(snapshot.robot);
    }
    if (snapshot.previousBumperOffsetM) {
      this.bumperOffsetsByRobot.set(snapshot.robot, { ...snapshot.previousBumperOffsetM });
    } else {
      this.bumperOffsetsByRobot.delete(snapshot.robot);
    }

    const watch = this.watches.get(snapshot.watchId);
    if (watch) {
      watch.entry.lastAppliedFingerprint = snapshot.previousFingerprint;
      watch.entry.status = snapshot.previousFingerprint ? 'applied' : 'watching';
    }

    this.refreshPendingDiffs();

    this.appendAudit(
      'rolled-back',
      `已回滚 #${snapshot.robot}（${snapshot.filename}）至上一版快照`,
      {
        watchId: snapshot.watchId,
        robot: snapshot.robot,
        filename: snapshot.filename,
      },
    );

    this.onRollbackPath?.({
      snapshot,
      nextShow: rolled.nextShow,
      restoredPath: rolled.restoredPath,
      restoredFootprint: rolled.restoredFootprint,
      restoredBumperOffsetM: rolled.restoredBumperOffsetM,
    });
    this.onShowChange?.(rolled.nextShow);

    this.emit();
    return { ok: true, gate, snapshot, nextShow: rolled.nextShow };
  }

  public clearErrors(): void {
    if (this.errors.length === 0) return;
    this.errors = [];
    for (const w of this.watches.values()) {
      if (w.entry.status === 'error') {
        w.entry.lastError = null;
        w.entry.status = w.entry.lastAppliedFingerprint ? 'applied' : 'watching';
      }
    }
    this.emit();
  }

  /** 清理全部定时器与订阅（防卸载泄漏） */
  public dispose(): void {
    for (const buf of this.buffered.values()) {
      if (buf.timer) clearTimeout(buf.timer);
    }
    this.buffered.clear();
    for (const w of this.watches.values()) {
      w.lastRawPathText = null;
    }
    this.listeners.clear();
  }
}

/* ============================================================
 * React Hook 封装（usePathHotReload）
 * ============================================================ */

export interface UsePathHotReloadOptions {
  show: Show;
  safety: HotReloadSafetyContext;
  footprintsByRobot?: ReadonlyMap<number, RobotFootprint>;
  bumperOffsetsByRobot?: ReadonlyMap<number, { xM: number; yM: number }>;
  stage?: StageConfig;
  stageZones?: StageZoneConfig;
  marginM?: number;
  marginMode?: MarginInflationMode;
  initialApplyMode?: HotReloadApplyMode;
  debounceMs?: number;
  pollIntervalMs?: number;
  maxFileBytes?: number;
  onApplyPath?: (payload: HotReloadApplyPayload) => void;
  onRollbackPath?: (payload: HotReloadRollbackPayload) => void;
  onShowChange?: (nextShow: Show) => void;
}

export interface PathHotReloadTestHooks {
  registerMockWatch: (initialContent: string, options: WatchRegistrationOptions) => string;
  updateMockFile: (
    watchId: string,
    nextContent: string,
    nextSettingsText?: string | null,
  ) => boolean;
  flushDebounce: (watchId?: string) => number;
  pollNow: (immediate?: boolean) => Promise<void>;
  getSnapshot: () => PathHotReloadSnapshot;
}

export interface PathHotReloadApi {
  snapshot: PathHotReloadSnapshot;
  /** 经 File System Access API 弹窗选择路径文件并启动持续轮询监听 */
  pickAndWatchFile: (
    robot: number,
    options?: Omit<WatchRegistrationOptions, 'robot'>,
  ) => Promise<string | null>;
  /** 直接接入已有 FileSystemFileHandle 启动监听 */
  watchFileHandle: (
    handle: FileSystemFileHandleLike,
    options: WatchRegistrationOptions & { settingsHandle?: FileSystemFileHandleLike | null },
  ) => Promise<string>;
  /** 手动/重选浏览器 File（兼容不支持 File System Access API 的环境） */
  checkManualFiles: (
    files: FileList | readonly ReadableFileLike[],
    robot: number,
    options?: Omit<WatchRegistrationOptions, 'robot' | 'filename'>,
  ) => Promise<string[]>;
  /** 直接注入文本内容执行一次热重载检测 */
  ingestManualText: (
    rawText: string,
    options: WatchRegistrationOptions & { watchId?: string; immediate?: boolean },
  ) => string;
  attachCompanionSettings: (
    watchId: string,
    settingsText: string | null,
    settingsFilename?: string | null,
  ) => boolean;
  removeWatch: (watchId: string) => boolean;
  setApplyMode: (mode: HotReloadApplyMode) => void;
  setPollingEnabled: (enabled: boolean) => void;
  pollNow: () => Promise<void>;
  applyPending: (pendingId: string) => HotReloadActionResult;
  applyAllPending: () => HotReloadActionResult;
  dismissPending: (pendingId: string) => boolean;
  rollbackLast: (snapshotId?: string) => HotReloadActionResult;
  clearErrors: () => void;
  testHooks: PathHotReloadTestHooks;
}

const DEFAULT_PICKER_TYPES: OpenFilePickerAcceptType[] = [
  {
    description: 'RoboATC / PathPlanner / Choreo / GhostAuto Paths',
    accept: {
      'application/json': ['.path', '.traj', '.ghostauto', '.json'],
    },
  },
];

export function usePathHotReload(options: UsePathHotReloadOptions): PathHotReloadApi {
  const engineRef = useRef<PathHotReloadEngine | null>(null);
  if (!engineRef.current) {
    engineRef.current = new PathHotReloadEngine({
      show: options.show,
      safety: options.safety,
      footprintsByRobot: options.footprintsByRobot,
      bumperOffsetsByRobot: options.bumperOffsetsByRobot,
      stage: options.stage,
      stageZones: options.stageZones,
      marginM: options.marginM,
      marginMode: options.marginMode,
      applyMode: options.initialApplyMode ?? 'manual',
      debounceMs: options.debounceMs,
      pollIntervalMs: options.pollIntervalMs,
      maxFileBytes: options.maxFileBytes,
      onApplyPath: options.onApplyPath,
      onRollbackPath: options.onRollbackPath,
      onShowChange: options.onShowChange,
    });
  }

  const [snapshot, setSnapshot] = useState<PathHotReloadSnapshot>(() =>
    engineRef.current!.getSnapshot(),
  );

  // 订阅状态机快照更新，卸载时清理全部定时器与订阅
  useEffect(() => {
    const engine = engineRef.current!;
    const unsub = engine.subscribe((next) => setSnapshot(next));
    return () => {
      unsub();
      engine.dispose();
    };
  }, []);

  // 同步外部 Show、安全门上下文与回调
  useEffect(() => {
    engineRef.current?.updateContext({
      show: options.show,
      safety: options.safety,
      footprintsByRobot: options.footprintsByRobot,
      bumperOffsetsByRobot: options.bumperOffsetsByRobot,
      stage: options.stage,
      stageZones: options.stageZones,
      marginM: options.marginM,
      marginMode: options.marginMode,
      onApplyPath: options.onApplyPath,
      onRollbackPath: options.onRollbackPath,
      onShowChange: options.onShowChange,
    });
  }, [
    options.show,
    options.safety.showPhase,
    options.safety.estopLatched,
    options.safety.showModeLocked,
    options.safety.perimeterRunning,
    options.footprintsByRobot,
    options.bumperOffsetsByRobot,
    options.stage,
    options.stageZones,
    options.marginM,
    options.marginMode,
    options.onApplyPath,
    options.onRollbackPath,
    options.onShowChange,
  ]);

  // 有 fs-handle 监听项且启用轮询时启动周期检测定时器
  const hasPollableWatch = snapshot.watches.some(
    (w) => w.sourceKind === 'fs-handle' || w.sourceKind === 'mock',
  );
  useEffect(() => {
    if (!snapshot.pollingEnabled || !hasPollableWatch) return;
    const engine = engineRef.current!;
    const timer = setInterval(() => {
      void engine.pollNow(false);
    }, snapshot.pollIntervalMs);
    return () => clearInterval(timer);
  }, [snapshot.pollingEnabled, snapshot.pollIntervalMs, hasPollableWatch]);

  const watchFileHandle = useCallback(
    (
      handle: FileSystemFileHandleLike,
      opts: WatchRegistrationOptions & { settingsHandle?: FileSystemFileHandleLike | null },
    ) => engineRef.current!.addFileHandleWatch(handle, opts),
    [],
  );

  const pickAndWatchFile = useCallback(
    async (
      robot: number,
      opts?: Omit<WatchRegistrationOptions, 'robot'>,
    ): Promise<string | null> => {
      if (typeof window === 'undefined') return null;
      const picker = (window as unknown as { showOpenFilePicker?: ShowOpenFilePickerFn })
        .showOpenFilePicker;
      if (typeof picker !== 'function') return null;
      try {
        const handles = await picker({
          multiple: false,
          excludeAcceptAllOption: false,
          types: DEFAULT_PICKER_TYPES,
        });
        const handle = handles[0];
        if (!handle) return null;
        return await engineRef.current!.addFileHandleWatch(handle, {
          ...opts,
          robot,
          filename: handle.name,
        });
      } catch {
        // 用户取消选择对话框时静默返回 null
        return null;
      }
    },
    [],
  );

  const checkManualFiles = useCallback(
    async (
      files: FileList | readonly ReadableFileLike[],
      robot: number,
      opts?: Omit<WatchRegistrationOptions, 'robot' | 'filename'>,
    ): Promise<string[]> => {
      const list = Array.from(files);
      if (list.length === 0) return [];
      const engine = engineRef.current!;

      // 若本次同时选中 settings.json 与路径文件，优先提取伴读 settings.json
      let settingsText: string | null = opts?.companionSettingsText ?? null;
      let settingsFilename: string | null = opts?.settingsFilename ?? null;
      const pathFiles: ReadableFileLike[] = [];

      for (const file of list) {
        if (file.name.toLowerCase() === 'settings.json') {
          if (file.size <= HOT_RELOAD_MAX_SETTINGS_BYTES) {
            settingsText = await file.text();
            settingsFilename = file.name;
          } else {
            // 留给引擎做超限报错处理
            pathFiles.push(file);
          }
        } else {
          pathFiles.push(file);
        }
      }

      const ids: string[] = [];
      // 若本次仅选中了 settings.json，则附加到目标队号已有的监听项并触发重算
      if (pathFiles.length === 0 && settingsText !== null) {
        const snap = engine.getSnapshot();
        for (const w of snap.watches) {
          if (w.robot === robot) {
            engine.attachCompanionSettings(w.id, settingsText, settingsFilename);
            ids.push(w.id);
          }
        }
        return ids;
      }

      const maxPathBytes = options.maxFileBytes ?? HOT_RELOAD_MAX_FILE_BYTES;
      for (const file of pathFiles) {
        const isSettingsOversize =
          file.name.toLowerCase() === 'settings.json' && file.size > HOT_RELOAD_MAX_SETTINGS_BYTES;
        if (isSettingsOversize || file.size > maxPathBytes) {
          ids.push(
            engine.reportOversizedManualFile({
              filename: file.name,
              robot,
              byteSize: file.size,
              isSettings: isSettingsOversize,
            }),
          );
          continue;
        }
        const text = await file.text();
        ids.push(
          engine.ingestManualContent(text, {
            ...opts,
            robot,
            filename: file.name,
            companionSettingsText: settingsText,
            settingsFilename,
            immediate: true,
          }),
        );
      }
      return ids;
    },
    [options.maxFileBytes],
  );

  const ingestManualText = useCallback(
    (
      rawText: string,
      opts: WatchRegistrationOptions & { watchId?: string; immediate?: boolean },
    ) => engineRef.current!.ingestManualContent(rawText, opts),
    [],
  );

  const attachCompanionSettings = useCallback(
    (watchId: string, settingsText: string | null, settingsFilename?: string | null) =>
      engineRef.current!.attachCompanionSettings(watchId, settingsText, settingsFilename),
    [],
  );

  const removeWatch = useCallback(
    (watchId: string) => engineRef.current!.removeWatch(watchId),
    [],
  );

  const setApplyMode = useCallback(
    (mode: HotReloadApplyMode) => engineRef.current!.setApplyMode(mode),
    [],
  );

  const setPollingEnabled = useCallback(
    (enabled: boolean) => engineRef.current!.setPollingEnabled(enabled),
    [],
  );

  const pollNow = useCallback(async () => {
    engineRef.current!.flushDebounce();
    await engineRef.current!.pollNow(true);
  }, []);

  const applyPending = useCallback(
    (pendingId: string) => engineRef.current!.applyPending(pendingId),
    [],
  );

  const applyAllPending = useCallback(
    () => engineRef.current!.applyAllPending(),
    [],
  );

  const dismissPending = useCallback(
    (pendingId: string) => engineRef.current!.dismissPending(pendingId),
    [],
  );

  const rollbackLast = useCallback(
    (snapshotId?: string) => engineRef.current!.rollbackLast(snapshotId),
    [],
  );

  const clearErrors = useCallback(() => engineRef.current!.clearErrors(), []);

  const testHooks: PathHotReloadTestHooks = useMemo(
    () => ({
      registerMockWatch: (initialContent, opts) =>
        engineRef.current!.registerMockWatch(initialContent, opts),
      updateMockFile: (watchId, nextContent, nextSettingsText) =>
        engineRef.current!.updateMockFile(watchId, nextContent, nextSettingsText),
      flushDebounce: (watchId) => engineRef.current!.flushDebounce(watchId),
      pollNow: (immediate) => engineRef.current!.pollNow(immediate),
      getSnapshot: () => engineRef.current!.getSnapshot(),
    }),
    [],
  );

  return {
    snapshot,
    pickAndWatchFile,
    watchFileHandle,
    checkManualFiles,
    ingestManualText,
    attachCompanionSettings,
    removeWatch,
    setApplyMode,
    setPollingEnabled,
    pollNow,
    applyPending,
    applyAllPending,
    dismissPending,
    rollbackLast,
    clearErrors,
    testHooks,
  };
}
