/**
 * useRioLogPull —— §10.6 机器人端 `.wpilog` 日志拉取 React Hook。
 *
 * 状态机：`idle → listing → pulling → ready → error`。
 *  - 维护队号 / LAN(`10.TE.AM.2`) / USB(`172.22.11.2`) / 自定义地址与本机回环桥接配置；
 *  - 维护有界拉取历史（最多 `MAX_PULL_HISTORY = 50` 条）与单文件状态徽章；
 *  - 当本机桥接未启动时，支持直接导入本地 `.wpilog` 文件并校验魔数/解析后送入回放与诊断包；
 *  - 卸载或并发刷新时通过 `AbortController` 自动中止在途请求，防止陈旧响应回写。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_RIO_LOG_BRIDGE_URL,
  MAX_PULL_HISTORY,
  appendPullHistory,
  buildWpilogDiagnosticAttachment,
  fetchBridgeHealth,
  fetchPulledLogBytes,
  fetchRemoteLogList,
  importLocalWpilogBytes,
  parseWpilogBytes,
  requestRemoteLogPull,
  resolveRioTarget,
  validateBridgeUrl,
  type BridgeHealthInfo,
  type PullHistoryEntry,
  type ResolvedRioTarget,
  type RioLogItem,
  type RioLogPullPhase,
  type RioTargetMode,
  type WpilogDiagnosticAttachment,
  type WpilogReplayPayload,
} from './rioLogPull';

export interface UseRioLogPullOptions {
  initialTeam?: number;
  initialMode?: RioTargetMode;
  initialCustomHost?: string;
  initialBridgeUrl?: string;
  fetchImpl?: typeof fetch;
  /** 启动时是否自动探测一次本地桥接健康态（默认 false，按需触发避免控制台无谓报错） */
  autoProbeHealth?: boolean;
  /** 跨视图切换（例如切入回放再返回）时在内存中保留当前拉取清单与历史（默认 false） */
  rememberSession?: boolean;
  /** 外部已附入诊断包的文件名列表（用于与宿主状态同步徽章） */
  attachedNamesOverride?: readonly string[];
  onOpenInReplay?: (payload: WpilogReplayPayload) => void;
  onAttachToDiagnostics?: (attachment: WpilogDiagnosticAttachment) => void;
}

export interface PullRunSummary {
  total: number;
  pulled: number;
  skipped: number;
  invalid: number;
  failed: number;
}

export interface UseRioLogPullResult {
  phase: RioLogPullPhase;
  mode: RioTargetMode;
  teamText: string;
  customHost: string;
  bridgeUrl: string;
  resolvedTarget: ResolvedRioTarget | null;
  targetError: string | null;
  bridgeUrlError: string | null;
  bridgeOnline: boolean;
  bridgeHealth: BridgeHealthInfo | null;
  bridgeProbeError: string | null;
  entries: RioLogItem[];
  selectedNames: string[];
  history: PullHistoryEntry[];
  attachedNames: string[];
  busyFile: string | null;
  rejectedCount: number;
  lastPullSummary: PullRunSummary | null;
  error: string | null;
  setMode: (mode: RioTargetMode) => void;
  setTeamText: (value: string) => void;
  setTeam: (team: number) => void;
  setCustomHost: (host: string) => void;
  setBridgeUrl: (url: string) => void;
  checkHealth: () => Promise<boolean>;
  listLogs: () => Promise<boolean>;
  pullLogs: (files?: string[], opts?: { force?: boolean }) => Promise<boolean>;
  importLocalFile: (file: File) => Promise<boolean>;
  importLocalBytes: (fileName: string, bytes: Uint8Array, mtimeMs?: number) => Promise<boolean>;
  openInReplay: (fileName: string) => Promise<{ ok: true; payload: WpilogReplayPayload } | { ok: false; error: string }>;
  attachToDiagnostics: (
    fileName: string,
  ) => Promise<{ ok: true; attachment: WpilogDiagnosticAttachment } | { ok: false; error: string }>;
  toggleSelect: (fileName: string) => void;
  selectAll: () => void;
  clearSelection: () => void;
  clearHistory: () => void;
  clearError: () => void;
}

let historySeq = 1;

function nextHistoryId(): string {
  return `rlp-${Date.now()}-${historySeq++}`;
}

interface RioLogSessionSnapshot {
  phase: RioLogPullPhase;
  mode: RioTargetMode;
  teamText: string;
  customHost: string;
  bridgeUrl: string;
  bridgeOnline: boolean;
  bridgeHealth: BridgeHealthInfo | null;
  entries: RioLogItem[];
  history: PullHistoryEntry[];
  attachedNames: string[];
  rejectedCount: number;
  lastPullSummary: PullRunSummary | null;
}

let sessionSnapshot: RioLogSessionSnapshot | null = null;

export function useRioLogPull(options: UseRioLogPullOptions = {}): UseRioLogPullResult {
  const cached = options.rememberSession ? sessionSnapshot : null;
  const initBridgeUrl =
    options.initialBridgeUrl && options.initialBridgeUrl !== DEFAULT_RIO_LOG_BRIDGE_URL
      ? options.initialBridgeUrl
      : cached?.bridgeUrl ?? options.initialBridgeUrl ?? DEFAULT_RIO_LOG_BRIDGE_URL;

  const [phase, setPhase] = useState<RioLogPullPhase>(() => cached?.phase ?? 'idle');
  const [mode, setMode] = useState<RioTargetMode>(() => cached?.mode ?? options.initialMode ?? 'lan');
  const [teamText, setTeamText] = useState<string>(
    () => cached?.teamText ?? String(options.initialTeam ?? 8810),
  );
  const [customHost, setCustomHost] = useState<string>(
    () => cached?.customHost ?? options.initialCustomHost ?? '',
  );
  const [bridgeUrl, setBridgeUrl] = useState<string>(initBridgeUrl);

  const [bridgeOnline, setBridgeOnline] = useState<boolean>(() => cached?.bridgeOnline ?? false);
  const [bridgeHealth, setBridgeHealth] = useState<BridgeHealthInfo | null>(
    () => cached?.bridgeHealth ?? null,
  );
  const [bridgeProbeError, setBridgeProbeError] = useState<string | null>(null);

  const [entries, setEntries] = useState<RioLogItem[]>(() => cached?.entries ?? []);
  const [selectedNames, setSelectedNames] = useState<string[]>([]);
  const [history, setHistory] = useState<PullHistoryEntry[]>(() => cached?.history ?? []);
  const [attachedNames, setAttachedNames] = useState<string[]>(() => cached?.attachedNames ?? []);
  const [busyFile, setBusyFile] = useState<string | null>(null);
  const [rejectedCount, setRejectedCount] = useState<number>(() => cached?.rejectedCount ?? 0);
  const [lastPullSummary, setLastPullSummary] = useState<PullRunSummary | null>(
    () => cached?.lastPullSummary ?? null,
  );
  const [error, setError] = useState<string | null>(null);

  const rememberSession = options.rememberSession === true;
  useEffect(() => {
    if (!rememberSession) return;
    sessionSnapshot = {
      phase: phase === 'listing' || phase === 'pulling' ? 'ready' : phase,
      mode,
      teamText,
      customHost,
      bridgeUrl,
      bridgeOnline,
      bridgeHealth,
      entries,
      history,
      attachedNames,
      rejectedCount,
      lastPullSummary,
    };
  }, [
    rememberSession,
    phase,
    mode,
    teamText,
    customHost,
    bridgeUrl,
    bridgeOnline,
    bridgeHealth,
    entries,
    history,
    attachedNames,
    rejectedCount,
    lastPullSummary,
  ]);

  const mergedAttachedNames = useMemo(() => {
    if (!options.attachedNamesOverride || options.attachedNamesOverride.length === 0) {
      return attachedNames;
    }
    return [...new Set([...attachedNames, ...options.attachedNamesOverride])];
  }, [attachedNames, options.attachedNamesOverride]);

  const entriesRef = useRef<RioLogItem[]>(entries);
  entriesRef.current = entries;

  const abortRef = useRef<AbortController | null>(null);
  const callbacksRef = useRef({
    onOpenInReplay: options.onOpenInReplay,
    onAttachToDiagnostics: options.onAttachToDiagnostics,
    fetchImpl: options.fetchImpl,
  });
  callbacksRef.current = {
    onOpenInReplay: options.onOpenInReplay,
    onAttachToDiagnostics: options.onAttachToDiagnostics,
    fetchImpl: options.fetchImpl,
  };

  const resetAbortController = useCallback((): AbortController => {
    if (abortRef.current) {
      abortRef.current.abort();
    }
    const next = new AbortController();
    abortRef.current = next;
    return next;
  }, []);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  const targetCheck = useMemo(() => {
    const parsedTeam = Number(teamText.trim());
    return resolveRioTarget({
      mode,
      team: Number.isFinite(parsedTeam) ? parsedTeam : -1,
      customHost,
    });
  }, [mode, teamText, customHost]);

  const bridgeCheck = useMemo(() => validateBridgeUrl(bridgeUrl), [bridgeUrl]);

  const resolvedTarget = targetCheck.ok ? targetCheck.target : null;
  const targetError = targetCheck.ok ? null : targetCheck.error;
  const bridgeUrlError = bridgeCheck.ok ? null : bridgeCheck.error;

  const setTeam = useCallback((team: number): void => {
    if (!Number.isFinite(team)) return;
    setTeamText(String(Math.round(team)));
  }, []);

  const checkHealth = useCallback(async (): Promise<boolean> => {
    if (!bridgeCheck.ok) {
      setBridgeOnline(false);
      setBridgeHealth(null);
      setBridgeProbeError(bridgeCheck.error);
      return false;
    }
    const ac = resetAbortController();
    const res = await fetchBridgeHealth(bridgeCheck.url, {
      fetchImpl: callbacksRef.current.fetchImpl,
      signal: ac.signal,
    });
    if (ac.signal.aborted) return false;
    if (!res.ok) {
      setBridgeOnline(false);
      setBridgeHealth(null);
      setBridgeProbeError(res.error);
      return false;
    }
    setBridgeOnline(true);
    setBridgeHealth(res.health);
    setBridgeProbeError(null);
    return true;
  }, [bridgeCheck, resetAbortController]);

  useEffect(() => {
    if (options.autoProbeHealth) {
      void checkHealth();
    }
  }, [options.autoProbeHealth, checkHealth]);

  const listLogs = useCallback(async (): Promise<boolean> => {
    if (!bridgeCheck.ok) {
      setError(bridgeCheck.error);
      setPhase('error');
      return false;
    }
    if (!targetCheck.ok) {
      setError(targetCheck.error);
      setPhase('error');
      return false;
    }

    const ac = resetAbortController();
    setPhase('listing');
    setError(null);

    const res = await fetchRemoteLogList(bridgeCheck.url, targetCheck.target, {
      fetchImpl: callbacksRef.current.fetchImpl,
      signal: ac.signal,
    });
    if (ac.signal.aborted) return false;

    if (!res.ok) {
      setBridgeOnline(false);
      setError(res.error);
      setPhase('error');
      return false;
    }

    setBridgeOnline(true);
    setBridgeProbeError(null);
    setRejectedCount(res.response.rejectedCount ?? 0);

    const remoteFiles = res.response.files ?? [];
    setEntries((prev) => {
      const prevMap = new Map(prev.map((e) => [e.name, e]));
      const localOnly = prev.filter((e) => e.source === 'local-file');
      const nextRemote: RioLogItem[] = remoteFiles.map((rf) => {
        const existing = prevMap.get(rf.name);
        const keepStatus =
          existing &&
          existing.source === 'bridge' &&
          existing.size === rf.size &&
          (existing.status === 'pulled' || existing.status === 'skipped')
            ? existing.status
            : 'remote';
        return {
          name: rf.name,
          remoteDir: rf.remoteDir,
          size: rf.size,
          mtimeMs: rf.mtimeMs,
          mtimeIso: rf.mtimeIso,
          source: 'bridge',
          status: keepStatus,
          alreadyPulled: rf.alreadyPulled || keepStatus === 'pulled' || keepStatus === 'skipped',
          sha256: rf.localSha256 ?? existing?.sha256 ?? null,
          header: existing?.header ?? null,
          summary: existing?.summary ?? null,
          error: null,
          localBytes:
            existing && existing.size === rf.size && existing.sha256 === (rf.localSha256 ?? existing.sha256)
              ? existing.localBytes
              : undefined,
        };
      });
      const remoteNames = new Set(nextRemote.map((e) => e.name));
      return [...localOnly.filter((e) => !remoteNames.has(e.name)), ...nextRemote];
    });
    setSelectedNames((prev) => {
      const validSet = new Set(remoteFiles.map((f) => f.name));
      return prev.filter((n) => validSet.has(n));
    });
    setPhase('ready');
    return true;
  }, [bridgeCheck, targetCheck, resetAbortController]);

  const pullLogs = useCallback(
    async (files?: string[], opts?: { force?: boolean }): Promise<boolean> => {
      if (!bridgeCheck.ok) {
        setError(bridgeCheck.error);
        setPhase('error');
        return false;
      }
      if (!targetCheck.ok) {
        setError(targetCheck.error);
        setPhase('error');
        return false;
      }

      const ac = resetAbortController();
      setPhase('pulling');
      setError(null);

      const targetFiles = files && files.length > 0 ? files : selectedNames.length > 0 ? selectedNames : null;
      const res = await requestRemoteLogPull(bridgeCheck.url, targetCheck.target, targetFiles, {
        force: opts?.force,
        fetchImpl: callbacksRef.current.fetchImpl,
        signal: ac.signal,
      });
      if (ac.signal.aborted) return false;

      if (!res.ok) {
        setBridgeOnline(false);
        setError(res.error);
        setPhase('error');
        return false;
      }

      setBridgeOnline(true);
      setBridgeProbeError(null);
      const pulledItems = res.response.items ?? [];
      const sum: PullRunSummary = res.response.summary ?? {
        total: pulledItems.length,
        pulled: pulledItems.filter((i) => i.status === 'pulled').length,
        skipped: pulledItems.filter((i) => i.status === 'skipped').length,
        invalid: pulledItems.filter((i) => i.status === 'invalid').length,
        failed: pulledItems.filter((i) => i.status === 'failed').length,
      };
      setLastPullSummary(sum);

      const nowIso = new Date().toISOString();
      const targetHost = res.response.target?.host ?? targetCheck.target.host;
      const targetTeam = res.response.target?.team ?? targetCheck.target.team;

      setEntries((prev) => {
        const byName = new Map(prev.map((e) => [e.name, e]));
        for (const item of pulledItems) {
          const existing = byName.get(item.name);
          const ready = item.status === 'pulled' || item.status === 'skipped';
          const shaChanged = existing?.sha256 && item.sha256 && existing.sha256 !== item.sha256;
          byName.set(item.name, {
            name: item.name,
            remoteDir: item.remoteDir || existing?.remoteDir || '/U/logs',
            size: item.size || existing?.size || 0,
            mtimeMs: item.mtimeMs ?? existing?.mtimeMs ?? Date.now(),
            mtimeIso:
              item.mtimeMs && item.mtimeMs > 0
                ? new Date(item.mtimeMs).toISOString()
                : existing?.mtimeIso ?? nowIso,
            source: 'bridge',
            status: item.status,
            alreadyPulled: ready,
            sha256: item.sha256 ?? (ready ? existing?.sha256 ?? null : null),
            header: item.header ?? existing?.header ?? null,
            summary: item.status === 'pulled' || shaChanged ? null : existing?.summary ?? null,
            error: item.error ?? null,
            localBytes:
              item.status === 'pulled' || shaChanged || !ready ? undefined : existing?.localBytes,
            replayJsonl:
              item.status === 'pulled' || shaChanged || !ready ? undefined : existing?.replayJsonl,
          });
        }
        return [...byName.values()];
      });

      const histAdded: PullHistoryEntry[] = pulledItems.map((item) => ({
        id: nextHistoryId(),
        atIso: nowIso,
        fileName: item.name,
        team: targetTeam,
        host: targetHost,
        source: 'bridge',
        status: item.status,
        size: item.size,
        sha256: item.sha256,
        error: item.error ?? null,
      }));
      setHistory((prev) => appendPullHistory(prev, histAdded, MAX_PULL_HISTORY));

      if (sum.pulled === 0 && sum.skipped === 0 && (sum.invalid > 0 || sum.failed > 0)) {
        const firstErr = pulledItems.find((i) => i.error)?.error ?? '日志拉取或校验失败';
        setError(firstErr);
        setPhase('error');
        return false;
      }

      setPhase('ready');
      return true;
    },
    [bridgeCheck, targetCheck, selectedNames, resetAbortController],
  );

  const importLocalBytes = useCallback(
    async (fileName: string, bytes: Uint8Array, mtimeMs?: number): Promise<boolean> => {
      setError(null);
      const parsedTeam = Number(teamText.trim());
      const team = Number.isInteger(parsedTeam) && parsedTeam >= 1 && parsedTeam <= 25599 ? parsedTeam : null;
      const imported = await importLocalWpilogBytes({ fileName, bytes, team, mtimeMs });
      const nowIso = new Date().toISOString();

      if (!imported.ok) {
        setError(imported.error);
        setPhase('error');
        setHistory((prev) =>
          appendPullHistory(
            prev,
            [
              {
                id: nextHistoryId(),
                atIso: nowIso,
                fileName,
                team,
                host: 'local',
                source: 'local-file',
                status: imported.code.includes('WPILOG') ? 'invalid' : 'failed',
                size: bytes.byteLength,
                sha256: null,
                error: imported.error,
              },
            ],
            MAX_PULL_HISTORY,
          ),
        );
        return false;
      }

      setEntries((prev) => {
        const filtered = prev.filter((e) => e.name !== imported.item.name);
        return [imported.item, ...filtered];
      });
      setHistory((prev) =>
        appendPullHistory(
          prev,
          [
            {
              id: nextHistoryId(),
              atIso: nowIso,
              fileName: imported.item.name,
              team,
              host: 'local',
              source: 'local-file',
              status: 'local',
              size: imported.item.size,
              sha256: imported.item.sha256,
              error: null,
            },
          ],
          MAX_PULL_HISTORY,
        ),
      );
      setPhase('ready');
      return true;
    },
    [teamText],
  );

  const importLocalFile = useCallback(
    async (file: File): Promise<boolean> => {
      const buf = await file.arrayBuffer();
      return importLocalBytes(file.name, new Uint8Array(buf), file.lastModified);
    },
    [importLocalBytes],
  );

  const ensureBytesForEntry = useCallback(
    async (
      fileName: string,
    ): Promise<
      | { ok: true; entry: RioLogItem; bytes: Uint8Array; sha256: string | null }
      | { ok: false; error: string }
    > => {
      const entry = entriesRef.current.find((e) => e.name === fileName);
      if (!entry) {
        return { ok: false, error: `未找到日志条目：${fileName}` };
      }
      if (entry.localBytes && entry.localBytes.byteLength > 0) {
        return { ok: true, entry, bytes: entry.localBytes, sha256: entry.sha256 };
      }
      if (entry.source !== 'bridge' || !entry.alreadyPulled) {
        return { ok: false, error: '该日志尚未拉取到本地，请先执行拉取' };
      }
      if (!bridgeCheck.ok) {
        return { ok: false, error: bridgeCheck.error };
      }
      const fetched = await fetchPulledLogBytes(bridgeCheck.url, entry.name, {
        fetchImpl: callbacksRef.current.fetchImpl,
      });
      if (!fetched.ok) return fetched;
      return {
        ok: true,
        entry,
        bytes: fetched.bytes,
        sha256: fetched.sha256 ?? entry.sha256,
      };
    },
    [bridgeCheck],
  );

  const openInReplay = useCallback(
    async (
      fileName: string,
    ): Promise<{ ok: true; payload: WpilogReplayPayload } | { ok: false; error: string }> => {
      setBusyFile(fileName);
      setError(null);
      try {
        const loaded = await ensureBytesForEntry(fileName);
        if (!loaded.ok) {
          setError(loaded.error);
          return loaded;
        }
        const parsedTeam = Number(teamText.trim());
        const defaultTeam =
          Number.isInteger(parsedTeam) && parsedTeam >= 1 && parsedTeam <= 25599 ? parsedTeam : undefined;
        const parsed = parseWpilogBytes(loaded.bytes, {
          defaultTeam,
          fileName: loaded.entry.name,
        });
        if (!parsed.ok) {
          setError(parsed.error);
          return { ok: false, error: parsed.error };
        }

        setEntries((prev) =>
          prev.map((e) =>
            e.name === fileName
              ? {
                  ...e,
                  header: parsed.summary.header,
                  summary: parsed.summary,
                  sha256: loaded.sha256 ?? e.sha256,
                  localBytes: loaded.bytes,
                  replayJsonl: parsed.summary.poseSampleCount > 0 ? parsed.replayJsonl : null,
                }
              : e,
          ),
        );

        const payload: WpilogReplayPayload = {
          fileName: loaded.entry.name,
          bytes: loaded.bytes,
          sha256: loaded.sha256,
          team: defaultTeam ?? parsed.summary.teams[0] ?? null,
          source: loaded.entry.source,
          summary: parsed.summary,
          replayJsonl: parsed.replayJsonl,
        };
        callbacksRef.current.onOpenInReplay?.(payload);
        return { ok: true, payload };
      } finally {
        setBusyFile(null);
      }
    },
    [ensureBytesForEntry, teamText],
  );

  const attachToDiagnostics = useCallback(
    async (
      fileName: string,
    ): Promise<{ ok: true; attachment: WpilogDiagnosticAttachment } | { ok: false; error: string }> => {
      setBusyFile(fileName);
      setError(null);
      try {
        const loaded = await ensureBytesForEntry(fileName);
        if (!loaded.ok) {
          setError(loaded.error);
          return loaded;
        }
        const parsedTeam = Number(teamText.trim());
        const team =
          Number.isInteger(parsedTeam) && parsedTeam >= 1 && parsedTeam <= 25599 ? parsedTeam : null;
        const built = await buildWpilogDiagnosticAttachment({
          fileName: loaded.entry.name,
          bytes: loaded.bytes,
          sha256: loaded.sha256,
          team,
          source: loaded.entry.source,
          summary: loaded.entry.summary ?? undefined,
          replayJsonl: loaded.entry.replayJsonl,
        });
        if (!built.ok) {
          setError(built.error);
          return built;
        }

        setEntries((prev) =>
          prev.map((e) =>
            e.name === fileName
              ? {
                  ...e,
                  header: built.attachment.summary.header,
                  summary: built.attachment.summary,
                  sha256: built.attachment.sha256,
                  localBytes: loaded.bytes,
                  replayJsonl: built.attachment.replayJsonl,
                }
              : e,
          ),
        );
        setAttachedNames((prev) => (prev.includes(fileName) ? prev : [...prev, fileName]));
        callbacksRef.current.onAttachToDiagnostics?.(built.attachment);
        return { ok: true, attachment: built.attachment };
      } finally {
        setBusyFile(null);
      }
    },
    [ensureBytesForEntry, teamText],
  );

  const toggleSelect = useCallback((fileName: string): void => {
    setSelectedNames((prev) =>
      prev.includes(fileName) ? prev.filter((n) => n !== fileName) : [...prev, fileName],
    );
  }, []);

  const selectAll = useCallback((): void => {
    setSelectedNames(entriesRef.current.filter((e) => e.source === 'bridge').map((e) => e.name));
  }, []);

  const clearSelection = useCallback((): void => {
    setSelectedNames([]);
  }, []);

  const clearHistory = useCallback((): void => {
    setHistory([]);
  }, []);

  const clearError = useCallback((): void => {
    setError(null);
    setPhase((p) => (p === 'error' ? 'idle' : p));
  }, []);

  return {
    phase,
    mode,
    teamText,
    customHost,
    bridgeUrl,
    resolvedTarget,
    targetError,
    bridgeUrlError,
    bridgeOnline,
    bridgeHealth,
    bridgeProbeError,
    entries,
    selectedNames,
    history,
    attachedNames: mergedAttachedNames,
    busyFile,
    rejectedCount,
    lastPullSummary,
    error,
    setMode,
    setTeamText,
    setTeam,
    setCustomHost,
    setBridgeUrl,
    checkHealth,
    listLogs,
    pullLogs,
    importLocalFile,
    importLocalBytes,
    openInReplay,
    attachToDiagnostics,
    toggleSelect,
    selectAll,
    clearSelection,
    clearHistory,
    clearError,
  };
}
