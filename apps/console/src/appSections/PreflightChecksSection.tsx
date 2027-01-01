/**
 * PreflightChecksSection —— 「开演检查」页零行为变更抽离视图切片（路线 4 · Wave 1）。
 *
 * 100% 保持原 `App.tsx` 开演检查页（PreflightPanel / PerimeterCheckPanel / 安全阶梯 /
 * 排练与回位 / 诊断折叠区）的 DOM 结构、安全禁用门槛与无障碍属性，
 * 并预留清晰 slot props 供路线 1（托管模拟）、路线 2（链路质量 + NT4 Topic 浏览器）
 * 与路线 3（OSC 输出）在 Wave 2 零冲突挂载。
 */
import type { ReactNode } from 'react';
import type { MultiDsRobotStatus } from '@roboatc/show-protocol';
import {
  PreflightPanel,
  TelemetryTable,
  TopicBrowser,
  type PfCheck,
} from '../PreflightPanel';
import { PerimeterCheckPanel } from '../PerimeterCheckPanel';
import type { PerimeterVerificationApi } from '../usePerimeterVerification';
import type { RobotState } from '../useRobots';
import { LADDER_SCALE, type LadderLevel } from '../useLadder';
import type { Strings } from '../ui-strings';

export interface PreflightChecksSectionProps {
  S: Strings;
  perimeterReady: boolean;
  checks: PfCheck[];
  perimeter: PerimeterVerificationApi;
  readonlyMode: boolean;
  ladder: LadderLevel;
  showRunning: boolean;
  dryTest: boolean;
  globalEstopLatched: boolean;
  liveCount: number;
  robots: RobotState[];
  dsMap: Map<number, MultiDsRobotStatus>;
  onRequestLadderUp: (next: LadderLevel) => void;
  onLadderDown: () => void;
  onStartRehearse: () => void;
  onGoHome: () => void;
  /** Wave 2 扩展槽位：紧随排练面板之后（供路线 1 托管模拟面板挂载） */
  managedSimSlot?: ReactNode;
  /** Wave 2 扩展槽位：供路线 3 OSC 时间码输出面板挂载 */
  oscOutputSlot?: ReactNode;
  /** Wave 2 扩展槽位：roboRIO `.wpilog` 日志一键拉取面板（供路线 2 零冲突懒挂载） */
  rioLogPullSlot?: ReactNode;
  /** Wave 2 扩展槽位：诊断折叠区内，位于 TelemetryTable 之后（供路线 2 LinkQualityPanel 挂载） */
  linkQualitySlot?: ReactNode;
  /** Wave 2 扩展槽位：诊断折叠区内替换或增强默认 TopicBrowser（未传时原样渲染旧 TopicBrowser） */
  topicBrowserSlot?: ReactNode;
}

export function PreflightChecksSection({
  S,
  perimeterReady,
  checks,
  perimeter,
  readonlyMode,
  ladder,
  showRunning,
  dryTest,
  globalEstopLatched,
  liveCount,
  robots,
  dsMap,
  onRequestLadderUp,
  onLadderDown,
  onStartRehearse,
  onGoHome,
  managedSimSlot,
  oscOutputSlot,
  rioLogPullSlot,
  linkQualitySlot,
  topicBrowserSlot,
}: PreflightChecksSectionProps): JSX.Element {
  return (
    <>
      <PreflightPanel perimeterReady={perimeterReady} checks={checks} />
      <PerimeterCheckPanel perimeter={perimeter} readonlyMode={readonlyMode} />
      <div className="ladder-bar">
        <span className={`ladder-badge ladder-${ladder}`}>
          {S.ladTitle} {ladder} · {Math.round(LADDER_SCALE[ladder] * 100)}%
        </span>
        {ladder !== 'P3' && (
          <button
            disabled={showRunning}
            title={showRunning ? S.ladLockedRunning : undefined}
            onClick={() => onRequestLadderUp(ladder === 'P1' ? 'P2' : 'P3')}
          >
            {ladder === 'P1' ? S.ladUpP2 : S.ladUpP3}
          </button>
        )}
        {ladder !== 'P1' && (
          <button
            disabled={showRunning}
            title={showRunning ? S.ladLockedRunning : undefined}
            onClick={onLadderDown}
          >
            {S.ladDown}
          </button>
        )}
      </div>
      <section className="rehearsal-panel">
        <div>
          <h2>{S.wsRehearse}</h2>
          <p className="section-note">{S.wsRehearseHint}</p>
        </div>
        <button
          disabled={showRunning || dryTest || globalEstopLatched}
          title={dryTest ? S.dryReason : S.rhDeployTip}
          onClick={onStartRehearse}
        >
          {S.rhDeploy}
        </button>
        {/* 一键回位（§10.6-1）:低速自动走回路径起点；受干测试/急停锁严格拦截 */}
        <button
          title={S.goHomeTip}
          disabled={showRunning || liveCount === 0 || dryTest || globalEstopLatched}
          onClick={onGoHome}
        >
          {S.goHome}
        </button>
      </section>
      {managedSimSlot}
      {oscOutputSlot}
      {rioLogPullSlot}
      <details className="diagnostic-details">
        <summary>{S.wsDiagnostics}</summary>
        <TelemetryTable robots={robots} dsMap={dsMap} />
        {linkQualitySlot}
        {topicBrowserSlot ?? <TopicBrowser robots={robots} />}
      </details>
    </>
  );
}
