/**
 * useShow —— 演出时钟与演出命令（show-time 语义的唯一 UI 侧实现，见 show-protocol）。
 *
 * 时钟：10Hz 向全部机器人广播 ShowClockSample；running=false 时 tShow 冻结（hold 语义
 * 靠时钟本身实现，机器人不需要 hold/resume 命令）。
 * 命令：start → arm（带编辑器路径,无则用机器人内置）+ 各机 start(tStart)；stop → 各机 stop。
 * UI 断连/卸载时停止广播 → 机器人 750ms 内断时钟自动停（安全链一环）。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { RobotId, ShowClockSample } from '@roboatc/show-protocol';
import type { RobotShowPath } from '@roboatc/field-model';
import { subscribeTicks } from './tick-source';

export type ShowPhase = 'idle' | 'running' | 'held';

export type RehearsalSpeed = 0.25 | 0.5 | 0.75 | 1.0;

export interface CustomShowRunOptions {
  showId: string;
  durationShowUs: number;
  paths: Map<number, RobotShowPath>;
}

export interface ShowControl {
  phase: ShowPhase;
  /** 当前演出时钟（秒，供显示） */
  tShowSeconds: number;
  /** 演出已到时长自动收尾（held 且不可 resume；操作员点「结束演出」撤使能） */
  ended: boolean;
  /** 排练速度缩放（§10.1-1）:时钟按倍率推进——机器人端零改动,show-time 架构红利 */
  speed: RehearsalSpeed;
  setSpeed: (s: RehearsalSpeed) => void;
  start: () => void;
  /** 以临时自定义路径（如低速安全回位轨迹）启动一次受控运行，结束或停止后自动恢复原编排 */
  startCustom: (override: CustomShowRunOptions) => void;
  hold: () => void;
  resume: () => void;
  stop: () => void;
}

export function useShow(
  publishClock: (sample: ShowClockSample) => void,
  sendCommand: (robot: RobotId, cmd: { kind: 'start'; showId: string; tStartShowUs: number } | { kind: 'stop' } | { kind: 'arm'; showId: string; segmentId: number; path?: unknown }) => void,
  teams: RobotId[],
  durationShowUs: number,
  showId: string,
  onEvent?: (event: 'start' | 'hold' | 'resume' | 'stop' | 'ended') => void,
  paths?: Map<number, RobotShowPath>,
): ShowControl {
  const [phase, setPhase] = useState<ShowPhase>('idle');
  const [tShowSeconds, setTShowSeconds] = useState(0);
  const [ended, setEnded] = useState(false);
  const [speed, setSpeed] = useState<RehearsalSpeed>(1.0);
  const speedRef = useRef<RehearsalSpeed>(1.0);
  speedRef.current = speed;
  /** 时基：running 起点的本地时刻与当时的 tShow 偏移 */
  const baseRef = useRef({ startMs: 0, baseUs: 0 });
  const phaseRef = useRef<ShowPhase>('idle');
  phaseRef.current = phase;
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;
  const activeDurationUsRef = useRef<number>(durationShowUs);
  const customRunActiveRef = useRef<boolean>(false);
  if (!customRunActiveRef.current) {
    activeDurationUsRef.current = durationShowUs;
  }

  const currentTShowUs = useCallback((): number => {
    const durUs = activeDurationUsRef.current;
    const { startMs, baseUs } = baseRef.current;
    if (phaseRef.current === 'running') {
      // 到演出时长自动收尾：时钟冻结在时长处（机器人保持），操作员再点「结束演出」撤使能
      // 排练倍率：墙钟流逝 × speed → 演出时钟走得慢（§10.1 彩排标准做法）
      return Math.min(baseUs + (performance.now() - startMs) * 1000 * speedRef.current, durUs);
    }
    return Math.min(baseUs, durUs);
  }, []);

  // 节拍源用 Worker（tick-source）：后台标签的 setInterval 被节流到 ~1 次/分钟，
  // 曾实测导致演出时钟断流全场自动停；Worker 节拍不受钳制
  useEffect(() => {
    const unsub = subscribeTicks(1, () => {
      const durUs = activeDurationUsRef.current;
      const tShowUs = currentTShowUs();
      if (phaseRef.current === 'running' && tShowUs >= durUs) {
        // 到点自动 hold（安全：不再无限期保持使能行驶完毕的机器人）
        baseRef.current = { startMs: performance.now(), baseUs: durUs };
        setPhase('held');
        setEnded(true);
        onEventRef.current?.('ended');
      }
      publishClock({
        tMonotonicUs: performance.now() * 1000,
        tShowUs,
        running: phaseRef.current === 'running',
      });
      setTShowSeconds(tShowUs / 1e6);
    });
    return unsub;
  }, [currentTShowUs, publishClock]);

  const start = useCallback((): void => {
    customRunActiveRef.current = false;
    activeDurationUsRef.current = durationShowUs;
    baseRef.current = { startMs: performance.now(), baseUs: 0 };
    setEnded(false);
    setPhase('running');
    onEventRef.current?.('start');
    for (const team of teams) {
      sendCommand(team, { kind: 'arm', showId, segmentId: 0, path: paths?.get(team) });
      sendCommand(team, { kind: 'start', showId, tStartShowUs: 0 });
    }
  }, [sendCommand, teams, showId, paths, durationShowUs]);

  const startCustom = useCallback(
    (override: CustomShowRunOptions): void => {
      customRunActiveRef.current = true;
      activeDurationUsRef.current = Math.max(500_000, override.durationShowUs);
      baseRef.current = { startMs: performance.now(), baseUs: 0 };
      setEnded(false);
      setPhase('running');
      onEventRef.current?.('start');
      for (const team of teams) {
        const p = override.paths.get(team);
        if (!p) continue;
        sendCommand(team, { kind: 'arm', showId: override.showId, segmentId: 0, path: p });
        sendCommand(team, { kind: 'start', showId: override.showId, tStartShowUs: 0 });
      }
    },
    [sendCommand, teams],
  );

  const hold = useCallback((): void => {
    if (phaseRef.current !== 'running') return;
    baseRef.current = { startMs: performance.now(), baseUs: currentTShowUs() };
    setPhase('held');
    onEventRef.current?.('hold');
  }, [currentTShowUs]);

  const resume = useCallback((): void => {
    if (phaseRef.current !== 'held' || ended) return; // 已到时长不再续跑
    baseRef.current = { startMs: performance.now(), baseUs: currentTShowUs() };
    setPhase('running');
    onEventRef.current?.('resume');
  }, [currentTShowUs, ended]);

  const stop = useCallback((): void => {
    customRunActiveRef.current = false;
    activeDurationUsRef.current = durationShowUs;
    setPhase('idle');
    setEnded(false);
    baseRef.current = { startMs: performance.now(), baseUs: 0 };
    setTShowSeconds(0);
    onEventRef.current?.('stop');
    for (const team of teams) sendCommand(team, { kind: 'stop' });
  }, [sendCommand, teams, durationShowUs]);

  return { phase, tShowSeconds, ended, speed, setSpeed, start, startCustom, hold, resume, stop };
}
