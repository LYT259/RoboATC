/**
 * PreflightChecksSection —— ④「开演预检」一屏 Go/No-Go 发射台（Wave 2 · Phase B）。
 *
 * 布局与职责收口：
 *  - 左栏（~58%）：2 列清爽 `PreflightPanel`（接 `onJumpTo` 失败项一键直跳）+ `PerimeterCheckPanel`；
 *  - 右栏（~42%）：一等「安全阶梯 P1/P2/P3」专属卡片（三段视觉刻度 + 干测试锁状态 + 部署排练/真实一键回位）
 *    + 折叠式 `OscOutputPanelLazy`（`collapsible`，已接常驻 `runtime/oscService`）。
 *  - 链路质量与 Topic 浏览器已归口「机队与联调 → 链路与诊断」（失败项可通过直跳按钮 1 键到达）。
 */
import { useRef, type ReactNode } from 'react';
import {
  PreflightPanel,
  type PfCheck,
  type PreflightJumpTarget,
} from '../PreflightPanel';
import { PerimeterCheckPanel } from '../PerimeterCheckPanel';
import type { PerimeterVerificationApi } from '../usePerimeterVerification';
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
  goHomeNotice?: string | null;
  onJumpTo?: (target: PreflightJumpTarget, check: PfCheck) => void;
  onOpenSafetyPrefs?: () => void;
  onRequestLadderUp: (next: LadderLevel) => void;
  onLadderDown: () => void;
  onStartRehearse: () => void;
  onGoHome: () => void;
  /** 折叠式 OSC 1.0 / QLab 同步输出卡片槽位 */
  oscOutputSlot?: ReactNode;
}

const LADDER_TIERS: readonly LadderLevel[] = ['P1', 'P2', 'P3'];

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
  goHomeNotice = null,
  onJumpTo,
  onOpenSafetyPrefs,
  onRequestLadderUp,
  onLadderDown,
  onStartRehearse,
  onGoHome,
  oscOutputSlot,
}: PreflightChecksSectionProps): JSX.Element {
  const perimeterRef = useRef<HTMLDivElement | null>(null);

  const handleJump = (target: PreflightJumpTarget, check: PfCheck): void => {
    if (target === 'perimeter') {
      perimeterRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      return;
    }
    onJumpTo?.(target, check);
  };

  return (
    <div className="preflight-launchpad">
      <div className="preflight-col-main">
        <PreflightPanel
          perimeterReady={perimeterReady}
          checks={checks}
          columns={2}
          onJumpTo={handleJump}
        />
        <div ref={perimeterRef}>
          <PerimeterCheckPanel perimeter={perimeter} readonlyMode={readonlyMode} />
        </div>
      </div>

      <div className="preflight-col-side">
        <section className="ladder-card" aria-label={S.ladTitle}>
          <div className="ladder-card-head">
            <div className="ladder-bar">
              <span className={`ladder-badge ladder-${ladder}`}>
                {S.ladTitle} {ladder} · {Math.round(LADDER_SCALE[ladder] * 100)}%
              </span>
              <div className="ladder-card-btns">
                {ladder !== 'P3' && (
                  <button
                    type="button"
                    disabled={showRunning}
                    title={showRunning ? S.ladLockedRunning : undefined}
                    onClick={() => onRequestLadderUp(ladder === 'P1' ? 'P2' : 'P3')}
                  >
                    {ladder === 'P1' ? S.ladUpP2 : S.ladUpP3}
                  </button>
                )}
                {ladder !== 'P1' && (
                  <button
                    type="button"
                    disabled={showRunning}
                    title={showRunning ? S.ladLockedRunning : undefined}
                    onClick={onLadderDown}
                  >
                    {S.ladDown}
                  </button>
                )}
              </div>
            </div>
          </div>

          <div className="ladder-scale" role="group" aria-label={S.ladTitle}>
            {LADDER_TIERS.map((tier) => {
              const active = ladder === tier;
              const pct = Math.round(LADDER_SCALE[tier] * 100);
              return (
                <div
                  key={tier}
                  className={`ladder-tier ladder-tier-${tier} ${active ? 'is-active' : ''}`}
                  data-tier={tier}
                  data-active={active ? 'true' : 'false'}
                >
                  <strong>{tier}</strong>
                  <span>{pct}%</span>
                </div>
              );
            })}
          </div>

          <div className={`ladder-dry-row ${dryTest ? 'is-locked' : 'is-unlocked'}`}>
            <span className="ladder-dry-label">
              {S.drySection}: <strong>{dryTest ? S.dryOn : S.dryOff}</strong>
            </span>
            {onOpenSafetyPrefs && (
              <button type="button" onClick={onOpenSafetyPrefs}>
                {S.prefs}
              </button>
            )}
          </div>

          <section className="rehearsal-panel">
            <div>
              <h2>{S.wsRehearse}</h2>
              <p className="section-note">{S.wsRehearseHint}</p>
            </div>
            <div className="rehearsal-actions">
              <button
                type="button"
                disabled={showRunning || dryTest || globalEstopLatched || readonlyMode}
                title={readonlyMode ? S.atcReadonlyBanner : dryTest ? S.dryReason : S.rhDeployTip}
                onClick={onStartRehearse}
              >
                {S.rhDeploy}
              </button>
              <button
                type="button"
                title={readonlyMode ? S.atcReadonlyBanner : S.goHomeTip}
                disabled={showRunning || liveCount === 0 || dryTest || globalEstopLatched || readonlyMode}
                onClick={onGoHome}
              >
                {S.goHome}
              </button>
            </div>
          </section>
          {goHomeNotice && (
            <p className="section-note ladder-notice" role="status" data-testid="go-home-notice">
              {goHomeNotice}
            </p>
          )}
        </section>

        {oscOutputSlot}
      </div>
    </div>
  );
}
