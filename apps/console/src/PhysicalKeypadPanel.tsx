/**
 * PhysicalKeypadPanel —— 实体按键板 / 外接数字小键盘 / 宏键盘键位图、自定义改键与 WebHID 扩展面板。
 *
 * 特点：
 *  - 清晰列出全部 12 项动作对应的主/副物理键帽；
 *  - 点击「改键」进入单键捕获，校验重复键与保留键，支持一键恢复默认；
 *  - 醒目标注「全场急停键绝不受单机选中限制」与「输入框内不劫持常规键」两条安全不变量；
 *  - 提供 WebHID 设备连接扩展口，无 WebHID 环境优雅提示。
 */
import { useState } from 'react';
import {
  PHYSICAL_KEYPAD_ACTIONS,
  formatKeyCodeLabel,
  type PhysicalKeypadAction,
} from './keypadMapping';
import type { PhysicalKeypadApi } from './usePhysicalKeypad';
import { useI18n } from './i18n';

export interface PhysicalKeypadPanelProps {
  keypad: PhysicalKeypadApi;
  readonlyMode: boolean;
}

export function PhysicalKeypadPanel({
  keypad,
  readonlyMode,
}: PhysicalKeypadPanelProps): JSX.Element {
  const { S } = useI18n();
  const [expanded, setExpanded] = useState(false);

  const actionLabel = (action: PhysicalKeypadAction): string => {
    switch (action) {
      case 'select_robot_1':
        return S.kpActSelect(1);
      case 'select_robot_2':
        return S.kpActSelect(2);
      case 'select_robot_3':
        return S.kpActSelect(3);
      case 'select_robot_4':
        return S.kpActSelect(4);
      case 'select_robot_5':
        return S.kpActSelect(5);
      case 'select_robot_6':
        return S.kpActSelect(6);
      case 'priority_a':
        return S.kpActPriorityA;
      case 'priority_b':
        return S.kpActPriorityB;
      case 'cancel_intake_switch':
        return S.kpActCancelIntake;
      case 'stop_single_robot':
        return S.kpActSingleStop;
      case 'clear_single_stop':
        return S.kpActClearSingleStop;
      case 'global_estop':
        return S.kpActGlobalEstop;
    }
  };

  return (
    <section className="atc-subblock kp-panel" aria-label={S.kpTitle}>
      <div className="kp-head">
        <div className="kp-head-left">
          <span className="atc-subhead">{S.kpTitle}</span>
          {keypad.lastFeedback && (
            <span
              className={`atc-pill ${keypad.lastFeedback.accepted ? 'ok' : 'warn'} kp-last-badge`}
              role="status"
            >
              {formatKeyCodeLabel(keypad.lastFeedback.codeLabel)} →{' '}
              {keypad.lastFeedback.commandKind ?? keypad.lastFeedback.action}
            </span>
          )}
        </div>
        <button
          type="button"
          className="kp-toggle-btn"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? S.kpHideMap : S.kpShowMap}
        </button>
      </div>

      {/* 紧凑速览：核心操作键位一目了然 */}
      <div className="kp-quick-row">
        <span className="kp-quick-chip">
          <kbd>{formatKeyCodeLabel(keypad.bindings.priority_a[0] ?? 'NumpadAdd')}</kbd>
          <span>{S.kpShortPriA}</span>
        </span>
        <span className="kp-quick-chip">
          <kbd>{formatKeyCodeLabel(keypad.bindings.priority_b[0] ?? 'NumpadSubtract')}</kbd>
          <span>{S.kpShortPriB}</span>
        </span>
        <span className="kp-quick-chip">
          <kbd>{formatKeyCodeLabel(keypad.bindings.cancel_intake_switch[0] ?? 'NumpadMultiply')}</kbd>
          <span>{S.kpShortSwitch}</span>
        </span>
        <span className="kp-quick-chip">
          <kbd>{formatKeyCodeLabel(keypad.bindings.stop_single_robot[0] ?? 'NumpadDecimal')}</kbd>
          <span>{S.kpShortSingleStop}</span>
        </span>
        <span className="kp-quick-chip estop">
          <kbd>{formatKeyCodeLabel(keypad.bindings.global_estop[0] ?? 'F12')}</kbd>
          <span>{S.kpShortGlobalEstop}</span>
        </span>
      </div>

      {expanded && (
        <div className="kp-drawer">
          <p className="atc-hint">{S.kpSafetyRule}</p>

          {keypad.rebindTarget && (
            <div className="kp-capture-banner" role="status">
              <span>{S.kpPressNewKey(actionLabel(keypad.rebindTarget))}</span>
              <button type="button" onClick={keypad.cancelRebind}>
                {S.kpCancelRebind}
              </button>
            </div>
          )}

          {keypad.rebindError && (
            <p className="kp-error" role="alert">
              ⚠ {S.kpRebindErr(keypad.rebindError)}
            </p>
          )}

          <div className="kp-grid" role="list" aria-label={S.kpTitle}>
            {PHYSICAL_KEYPAD_ACTIONS.map((action) => {
              const keys = keypad.bindings[action];
              const isEstop = action === 'global_estop';
              const isCapturing = keypad.rebindTarget === action;
              return (
                <div
                  key={action}
                  role="listitem"
                  data-kp-action={action}
                  className={`kp-row ${isEstop ? 'estop' : ''} ${isCapturing ? 'capturing' : ''}`}
                >
                  <span className="kp-row-name">{actionLabel(action)}</span>
                  <span className="kp-row-keys">
                    {keys.map((code) => (
                      <kbd key={code}>{formatKeyCodeLabel(code)}</kbd>
                    ))}
                  </span>
                  {!readonlyMode && (
                    <button
                      type="button"
                      className="kp-rebind-btn"
                      onClick={() => (isCapturing ? keypad.cancelRebind() : keypad.startRebind(action))}
                    >
                      {isCapturing ? S.kpListening : S.kpRebind}
                    </button>
                  )}
                </div>
              );
            })}
          </div>

          <div className="kp-footer">
            <div className="kp-hid-box">
              <span
                className={`atc-pill ${
                  keypad.webHidStatus === 'connected'
                    ? 'ok'
                    : keypad.webHidStatus === 'unsupported'
                      ? ''
                      : 'warn'
                }`}
              >
                {keypad.webHidStatus === 'connected'
                  ? S.kpHidConnected(keypad.webHidDeviceName ?? 'HID')
                  : keypad.webHidStatus === 'unsupported'
                    ? S.kpHidUnsupported
                    : S.kpHidReady}
              </span>
              {keypad.webHidSupported &&
                (keypad.webHidStatus === 'connected' ? (
                  <button type="button" onClick={() => void keypad.disconnectWebHid()}>
                    {S.kpHidDisconnect}
                  </button>
                ) : (
                  <button type="button" onClick={() => void keypad.connectWebHid()}>
                    {S.kpHidConnect}
                  </button>
                ))}
            </div>
            {!readonlyMode && (
              <button type="button" className="kp-reset-btn" onClick={keypad.resetBindings}>
                {S.kpResetDefaults}
              </button>
            )}
          </div>
          {keypad.webHidError && <p className="kp-error">{keypad.webHidError}</p>}
        </div>
      )}
    </section>
  );
}
