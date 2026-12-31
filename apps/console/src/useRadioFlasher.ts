/**
 * useRadioFlasher — 连接本地 `@roboatc/radio-flasher` 服务（127.0.0.1:5898）的 React Hook。
 *
 * - 支持通过 `?radioUrl=http://127.0.0.1:xxxx` 或 `localStorage['roboatc.radio.url']` 覆盖端点（测试隔离）
 * - 自动轮询服务存活、拉取有线网卡列表、订阅任务 SSE 实时进度与日志
 * - 刷写成功后自动回写 `radioProfile` 到对应机器人档案
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { isTauriShell } from './useBackends';
import {
  RADIO_MODEL_SHORT,
  saveRadioProfile,
  type RadioModelId,
  type SavedRadioRecord,
} from './radioProfile';

export interface RadioServiceHealth {
  ok: boolean;
  version: string;
  mockMode: boolean;
  activeMockModel: RadioModelId | null;
  activeJobId: string | null;
  platform: string;
}

export interface NetworkInterfaceItem {
  name: string;
  hardwarePort: string;
  kind: 'wired' | 'wifi' | 'virtual' | 'loopback' | 'other';
  aliasAllowed: boolean;
  mac: string;
  ipv4: string[];
  up: boolean;
}

export type Om5pSubModel = 'OM5P-AN' | 'OM5P-AC' | 'OM5P-AC-v2';
export type VividPrimaryBand = '6GHz' | '5GHz';

export interface DetectedRadio {
  model: RadioModelId;
  host: string;
  confidence: 'verified' | 'heuristic';
  hardwareLabel: string;
  region?: 'CN' | 'GLOBAL';
  om5pSubModel?: Om5pSubModel;
  firmwareVersion?: string;
  currentTeam?: number;
  currentMode?: string;
  ssid?: string;
  radioIp?: string;
  discoveredRio?: { mac: string; ip: string; hostname?: string };
}

export interface FirmwareInspectResult {
  filePath: string;
  fileName: string;
  sizeBytes: number;
  sha256: string;
  expectedSha256Match: boolean | null;
  detectedModel: RadioModelId | null;
  detectedSubModel?: Om5pSubModel | null;
  modelCompatible: boolean;
  warnings: string[];
  errors: string[];
}

export interface FlashStep {
  id: string;
  label: string;
  status: 'pending' | 'running' | 'done' | 'warn' | 'error' | 'skipped';
  detail?: string;
}

export interface FlashLogEntry {
  ts: number;
  level: 'info' | 'warn' | 'error' | 'success';
  message: string;
}

export interface FlashFallbackInfo {
  reason: string;
  adminUrl: string;
  parameters: Array<{ label: string; value: string; sensitive?: boolean }>;
  nextSteps: string[];
  diagnostics: string[];
}

export interface RadioJobSnapshot {
  id: string;
  model: RadioModelId;
  operation: 'configure' | 'firmware';
  teamNumber: number;
  state: 'running' | 'succeeded' | 'failed' | 'cancelled';
  startedAtMs: number;
  finishedAtMs?: number;
  progressPct: number;
  steps: FlashStep[];
  logs: FlashLogEntry[];
  detected?: DetectedRadio;
  computedSubnet: {
    team: number;
    radioIp: string;
    rioIp: string;
    hostAliasIp: string;
    netmask: string;
  };
  verifiedReachable?: boolean;
  verifiedRioIp?: string;
  verifiedRioMac?: string;
  appliedRadioModelLabel?: string;
  fallback?: FlashFallbackInfo;
  error?: string;
}

export interface VerifyConnectivityResult {
  subnet: { radioIp: string; rioIp: string };
  radioReachable: boolean;
  rioNtReachable: boolean;
  detected: DetectedRadio | null;
}

function resolveServiceBaseUrl(): string {
  if (typeof window !== 'undefined') {
    const qs = new URLSearchParams(window.location.search).get('radioUrl');
    if (qs && /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(qs.trim())) {
      return qs.trim().replace(/\/+$/, '');
    }
    try {
      const stored = localStorage.getItem('roboatc.radio.url');
      if (stored && /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(stored.trim())) {
        return stored.trim().replace(/\/+$/, '');
      }
    } catch {
      /* ignore */
    }
  }
  return 'http://127.0.0.1:5898';
}

export function useRadioFlasher(opts: {
  active: boolean;
  onProfileSaved?: (team: number, rec: SavedRadioRecord) => void;
}) {
  const baseUrl = useRef(resolveServiceBaseUrl());
  const [health, setHealth] = useState<RadioServiceHealth | null>(null);
  const [serviceOnline, setServiceOnline] = useState(false);
  const [interfaces, setInterfaces] = useState<NetworkInterfaceItem[]>([]);
  const [ap51FlashPath, setAp51FlashPath] = useState<string | null>(null);
  const [detecting, setDetecting] = useState(false);
  const [detected, setDetected] = useState<DetectedRadio | null>(null);
  const [job, setJob] = useState<RadioJobSnapshot | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [verifyResult, setVerifyResult] = useState<VerifyConnectivityResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const esRef = useRef<EventSource | null>(null);
  const savedJobIdsRef = useRef<Set<string>>(new Set());
  const onProfileSavedRef = useRef(opts.onProfileSaved);
  onProfileSavedRef.current = opts.onProfileSaved;

  const refreshInterfaces = useCallback(async () => {
    try {
      const r = await fetch(`${baseUrl.current}/api/interfaces`, { cache: 'no-store' });
      if (!r.ok) return;
      const data = (await r.json()) as {
        interfaces: NetworkInterfaceItem[];
        ap51FlashPath: string | null;
      };
      setInterfaces(data.interfaces ?? []);
      setAp51FlashPath(data.ap51FlashPath ?? null);
    } catch {
      /* 服务离线 */
    }
  }, []);

  const pollHealth = useCallback(async () => {
    try {
      const r = await fetch(`${baseUrl.current}/api/health`, { cache: 'no-store' });
      if (!r.ok) {
        setServiceOnline(false);
        return false;
      }
      const data = (await r.json()) as RadioServiceHealth;
      setHealth(data);
      setServiceOnline(Boolean(data.ok));
      return Boolean(data.ok);
    } catch {
      setServiceOnline(false);
      return false;
    }
  }, []);

  // 打开面板时：若在 Tauri 壳内且服务未起，尝试按需启动 radio sidecar
  useEffect(() => {
    if (!opts.active) return;
    let cancelled = false;
    void (async () => {
      const ok = await pollHealth();
      if (!ok && isTauriShell() && !cancelled) {
        try {
          const core = await import('@tauri-apps/api/core');
          await core.invoke('backend_start', { which: 'radio' });
          await new Promise((res) => setTimeout(res, 600));
          if (!cancelled) {
            const ok2 = await pollHealth();
            if (ok2) await refreshInterfaces();
          }
        } catch {
          /* 若开发模式未准备 sidecar，仍允许手动启动 npm run radio */
        }
      } else if (ok && !cancelled) {
        await refreshInterfaces();
      }
    })();

    const iv = setInterval(() => {
      void pollHealth();
    }, 3000);
    return () => {
      cancelled = true;
      clearInterval(iv);
    };
  }, [opts.active, pollHealth, refreshInterfaces]);

  // 订阅 SSE 事件流
  const subscribeJob = useCallback((jobId: string) => {
    esRef.current?.close();
    const es = new EventSource(`${baseUrl.current}/api/jobs/${jobId}/events`);
    esRef.current = es;
    es.onmessage = (ev) => {
      try {
        const snap = JSON.parse(ev.data) as RadioJobSnapshot;
        setJob(snap);
        if (snap.detected) setDetected(snap.detected);
        if (snap.state === 'succeeded' && !savedJobIdsRef.current.has(snap.id)) {
          savedJobIdsRef.current.add(snap.id);
          const rec: SavedRadioRecord = {
            model: snap.model,
            label: snap.appliedRadioModelLabel ?? RADIO_MODEL_SHORT[snap.model],
            updatedAtMs: Date.now(),
            lastFirmware: snap.detected?.firmwareVersion,
            lastRioMac: snap.verifiedRioMac,
          };
          saveRadioProfile(snap.teamNumber, rec);
          onProfileSavedRef.current?.(snap.teamNumber, rec);
        }
        if (snap.state !== 'running') {
          es.close();
          if (esRef.current === es) esRef.current = null;
        }
      } catch {
        /* 忽略畸形帧 */
      }
    };
    es.onerror = () => {
      es.close();
      if (esRef.current === es) esRef.current = null;
    };
  }, []);

  useEffect(() => () => { esRef.current?.close(); }, []);

  const detectRadio = useCallback(
    async (params: { teamNumber?: number; interfaceName?: string; targetHost?: string } = {}) => {
      setDetecting(true);
      setError(null);
      try {
        const r = await fetch(`${baseUrl.current}/api/detect`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(params),
        });
        const data = (await r.json()) as { detected?: DetectedRadio | null; error?: string };
        if (!r.ok) throw new Error(data.error ?? `HTTP ${r.status}`);
        setDetected(data.detected ?? null);
        return data.detected ?? null;
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return null;
      } finally {
        setDetecting(false);
      }
    },
    [],
  );

  const inspectFirmware = useCallback(
    async (params: {
      targetModel: RadioModelId;
      targetOm5pSubModel?: Om5pSubModel;
      filePath?: string;
      fileName?: string;
      fileBase64?: string;
      expectedSha256?: string;
    }): Promise<FirmwareInspectResult | null> => {
      setError(null);
      try {
        const r = await fetch(`${baseUrl.current}/api/firmware/inspect`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(params),
        });
        const data = (await r.json()) as { inspection?: FirmwareInspectResult; error?: string };
        if (!r.ok) throw new Error(data.error ?? `HTTP ${r.status}`);
        return data.inspection ?? null;
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return null;
      }
    },
    [],
  );

  const startJob = useCallback(
    async (payload: Record<string, unknown>): Promise<RadioJobSnapshot | null> => {
      setError(null);
      setVerifyResult(null);
      try {
        const r = await fetch(`${baseUrl.current}/api/jobs`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const data = (await r.json()) as { job?: RadioJobSnapshot; error?: string };
        if (!r.ok) throw new Error(data.error ?? `HTTP ${r.status}`);
        if (data.job) {
          setJob(data.job);
          subscribeJob(data.job.id);
          return data.job;
        }
        return null;
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return null;
      }
    },
    [subscribeJob],
  );

  const cancelJob = useCallback(async () => {
    if (!job || job.state !== 'running') return;
    try {
      await fetch(`${baseUrl.current}/api/jobs/${job.id}/cancel`, { method: 'POST' });
    } catch {
      /* ignore */
    }
  }, [job]);

  const verifyConnectivity = useCallback(async (teamNumber: number) => {
    setVerifying(true);
    setError(null);
    try {
      const r = await fetch(`${baseUrl.current}/api/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ teamNumber }),
      });
      const data = (await r.json()) as VerifyConnectivityResult & { error?: string };
      if (!r.ok) throw new Error(data.error ?? `HTTP ${r.status}`);
      setVerifyResult(data);
      if (data.detected) setDetected(data.detected);
      return data;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return null;
    } finally {
      setVerifying(false);
    }
  }, []);

  const selectMockModel = useCallback(
    async (model: RadioModelId, cudyRequireDhcpBounce = false, om5pSubModel?: Om5pSubModel) => {
      try {
        const r = await fetch(`${baseUrl.current}/api/mock/select`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model, cudyRequireDhcpBounce, om5pSubModel }),
        });
        if (r.ok) {
          await pollHealth();
          setDetected(null);
        }
      } catch {
        /* ignore */
      }
    },
    [pollHealth],
  );

  return {
    baseUrl: baseUrl.current,
    health,
    serviceOnline,
    interfaces,
    ap51FlashPath,
    detecting,
    detected,
    job,
    verifying,
    verifyResult,
    error,
    clearError: () => setError(null),
    refreshInterfaces,
    detectRadio,
    inspectFirmware,
    startJob,
    cancelJob,
    verifyConnectivity,
    selectMockModel,
  };
}
