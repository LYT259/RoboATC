/**
 * RadioFlasherPanel — 单台 Radio 一键刷写与固件升级工作台（ADR-0032）。
 *
 * 支持五类机器人 Radio（含全部区域与硬件子型号）：
 *  1. OpenMesh OM5P（OM5P-AN / OM5P-AC v1 / OM5P-AC v2，白色老款）
 *  2. Vivid-Hosting VH-109（黑色新款 Wi-Fi 6E V1 / V1.5）
 *  3. WCP Robot Radio V2 全球版（WCP-2212，2.4/5/6 GHz，宽压/全千兆/PoE）
 *  4. WCP Robot Radio V2 中国区版（WCP-2806，5 GHz + 2.4 GHz，默认禁用 6 GHz，支持海外赛事临时解锁）
 *  5. Cudy AC1200（TR1200，橙红色便携路由——完整内置接线与配网流程及自动 00:80:2F 绑定）
 *
 * 安全联锁：演出运行中或任意机器人处于使能态时，所有刷写操作一律硬锁禁点。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from './i18n';
import {
  previewCudyDefaults,
  previewTeamSubnet,
  type RadioModelId,
  type SavedRadioRecord,
} from './radioProfile';
import {
  useRadioFlasher,
  type FirmwareInspectResult,
  type Om5pSubModel,
  type VividPrimaryBand,
} from './useRadioFlasher';
import './radioFlasher.css';

const VIVID_CHANNELS = [5, 21, 37, 53, 69, 85, 101, 117, 133, 149, 165, 181, 197, 213] as const;
const VIVID_5GHZ_CHANNELS = [36, 40, 44, 48, 149, 153, 157, 161, 165] as const;

type PanelTab = 'configure' | 'firmware' | 'guide';

export interface RadioFlasherPanelProps {
  /** 是否处于当前激活页（控制后端健康轮询） */
  active: boolean;
  /** 安全联锁：演出非 idle 或任意机器人 enabled 时必须锁死 */
  locked: boolean;
  /** 当前机队队号列表，便于一键快速带入队号 */
  fleetTeams: number[];
  /** 从某台车卡片点击“刷 Radio”跳转进来时的预填队号 */
  initialTeam?: number | null;
  /** 刷写成功后的回调（回写对应机器人的 radioModel 硬件画像） */
  onRadioProgrammed?: (team: number, rec: SavedRadioRecord) => void;
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = String(reader.result ?? '');
      const idx = res.indexOf(',');
      resolve(idx >= 0 ? res.slice(idx + 1) : res);
    };
    reader.onerror = () => reject(reader.error ?? new Error('文件读取失败'));
    reader.readAsDataURL(file);
  });
}

export function RadioFlasherPanel({
  active,
  locked,
  fleetTeams,
  initialTeam,
  onRadioProgrammed,
}: RadioFlasherPanelProps): JSX.Element {
  const { S } = useI18n();
  const rf = useRadioFlasher({ active, onProfileSaved: onRadioProgrammed });

  const [model, setModel] = useState<RadioModelId>('vh109');
  const [tab, setTab] = useState<PanelTab>('configure');
  const [teamStr, setTeamStr] = useState<string>(
    String(initialTeam ?? fleetTeams[0] ?? 8810),
  );
  const [selectedIface, setSelectedIface] = useState<string>('');
  const [autoAlias, setAutoAlias] = useState<boolean>(true);
  const [customTargetHost, setCustomTargetHost] = useState<string>('');

  // VH-109 / WCP V2 Global / WCP V2 CN
  const [vividMode, setVividMode] = useState<'TEAM_ROBOT_RADIO' | 'TEAM_ACCESS_POINT' | 'NO_BRIDGE'>('TEAM_ROBOT_RADIO');
  const [vividBand, setVividBand] = useState<VividPrimaryBand>('6GHz');
  const [cnTempUnlock6Ghz, setCnTempUnlock6Ghz] = useState<boolean>(false);
  const [wpaKey6, setWpaKey6] = useState<string>('');
  const [enable24Ghz, setEnable24Ghz] = useState<boolean>(false);
  const [wpaKey24, setWpaKey24] = useState<string>('');
  const [vividChannel, setVividChannel] = useState<number>(5);

  // OM5P (OM5P-AN / OM5P-AC v1 / OM5P-AC v2)
  const [om5pSubModel, setOm5pSubModel] = useState<Om5pSubModel>('OM5P-AN');
  const [om5pMode, setOm5pMode] = useState<'ap24' | 'ap5' | 'bridge'>('ap24');
  const [om5pWpaKey, setOm5pWpaKey] = useState<string>('');
  const [om5pBridgeSsid, setOm5pBridgeSsid] = useState<string>('');
  const [om5pBwLimit, setOm5pBwLimit] = useState<boolean>(true);
  const [useExternalAp51, setUseExternalAp51] = useState<boolean>(false);
  const [ap51PathInput, setAp51PathInput] = useState<string>('');

  // Cudy TR1200
  const [cudyGroup, setCudyGroup] = useState<string>('GL2C');
  const [cudyAdminPwOverride, setCudyAdminPwOverride] = useState<string>('');
  const [cudyCurrentPw, setCudyCurrentPw] = useState<string>('');
  const [cudyWifiPwOverride, setCudyWifiPwOverride] = useState<string>('');
  const [cudyDisableAutoUpdate, setCudyDisableAutoUpdate] = useState<boolean>(true);
  const [cudyRioMac, setCudyRioMac] = useState<string>('auto');
  const [cudyAutoDhcpBounce, setCudyAutoDhcpBounce] = useState<boolean>(true);

  // Firmware upgrade
  const [fwInspect, setFwInspect] = useState<FirmwareInspectResult | null>(null);
  const [expectedSha256, setExpectedSha256] = useState<string>('');
  const [allowUnknownFwName, setAllowUnknownFwName] = useState<boolean>(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (initialTeam && Number.isInteger(initialTeam) && initialTeam > 0) {
      setTeamStr(String(initialTeam));
    }
  }, [initialTeam]);

  // 自动选中第一块允许挂别名的有线网卡
  useEffect(() => {
    if (!selectedIface && rf.interfaces.length > 0) {
      const wired = rf.interfaces.find((i) => i.aliasAllowed);
      if (wired) setSelectedIface(wired.name);
    }
  }, [rf.interfaces, selectedIface]);

  useEffect(() => {
    if (rf.ap51FlashPath && !ap51PathInput) {
      setAp51PathInput(rf.ap51FlashPath);
    }
  }, [rf.ap51FlashPath, ap51PathInput]);

  // 切换 Radio 型号时重置旧固件预检并同步默认频段（WCP-2806 默认 5 GHz，其余 6 GHz）
  useEffect(() => {
    setFwInspect(null);
    setAllowUnknownFwName(false);
  }, [model, om5pSubModel]);

  useEffect(() => {
    if (model === 'wcp-v2-cn') {
      setVividBand('5GHz');
      setCnTempUnlock6Ghz(false);
      setVividChannel(149);
    } else if (model === 'wcp-v2' || model === 'vh109') {
      setVividBand('6GHz');
      setCnTempUnlock6Ghz(false);
      setVividChannel(5);
    }
  }, [model]);

  const effectiveVividBand: VividPrimaryBand =
    model === 'vh109'
      ? '6GHz'
      : model === 'wcp-v2-cn'
        ? cnTempUnlock6Ghz
          ? vividBand
          : '5GHz'
        : vividBand;

  useEffect(() => {
    if (effectiveVividBand === '5GHz') {
      if (!(VIVID_5GHZ_CHANNELS as readonly number[]).includes(vividChannel)) {
        setVividChannel(149);
      }
    } else if (!(VIVID_CHANNELS as readonly number[]).includes(vividChannel)) {
      setVividChannel(5);
    }
  }, [effectiveVividBand, vividChannel]);

  const teamNumber = Number(teamStr);
  const subnet = useMemo(() => previewTeamSubnet(teamNumber), [teamNumber]);
  const cudyDefaults = useMemo(
    () => previewCudyDefaults(teamNumber, cudyGroup),
    [teamNumber, cudyGroup],
  );
  const effectiveCudyAdminPw = cudyAdminPwOverride.trim() || cudyDefaults.adminPassword;
  const effectiveCudyWifiPw = cudyWifiPwOverride.trim() || cudyDefaults.wifiPassword;

  const isRunning = rf.job?.state === 'running';
  const actionDisabled = locked || !rf.serviceOnline || isRunning || !subnet.valid;

  const handleAutoDetect = async () => {
    const found = await rf.detectRadio({
      teamNumber: subnet.valid ? teamNumber : undefined,
      interfaceName: selectedIface || undefined,
      targetHost: customTargetHost.trim() || undefined,
    });
    if (found) {
      setModel(found.model);
      if (found.om5pSubModel) {
        setOm5pSubModel(found.om5pSubModel);
      }
      if (found.currentTeam && found.currentTeam >= 1 && found.currentTeam <= 25499) {
        setTeamStr(String(found.currentTeam));
      }
    }
  };

  const handleFirmwareFileChange = async (file: File | undefined) => {
    if (!file) return;
    const base64 = await fileToBase64(file);
    const res = await rf.inspectFirmware({
      targetModel: model,
      targetOm5pSubModel: model === 'om5p' ? om5pSubModel : undefined,
      fileName: file.name,
      fileBase64: base64,
      expectedSha256: expectedSha256.trim() || undefined,
    });
    if (res) setFwInspect(res);
  };

  const handleReinspectSha = async () => {
    if (!fwInspect?.filePath) return;
    const res = await rf.inspectFirmware({
      targetModel: model,
      targetOm5pSubModel: model === 'om5p' ? om5pSubModel : undefined,
      filePath: fwInspect.filePath,
      expectedSha256: expectedSha256.trim() || undefined,
    });
    if (res) setFwInspect(res);
  };

  const handleStart = async () => {
    if (actionDisabled) return;
    const operation = tab === 'firmware' ? 'firmware' : 'configure';
    const base: Record<string, unknown> = {
      model,
      operation,
      teamNumber,
      interfaceName: selectedIface || undefined,
      autoManageAlias: autoAlias,
      targetHost: customTargetHost.trim() || undefined,
    };

    if (operation === 'firmware') {
      if (!fwInspect?.filePath) return;
      base.firmwarePath = fwInspect.filePath;
      base.expectedSha256 = expectedSha256.trim() || undefined;
      base.allowUnknownFirmwareName = allowUnknownFwName;
    }

    if (model === 'vh109' || model === 'wcp-v2' || model === 'wcp-v2-cn') {
      base.vividMode = vividMode;
      base.vividBand = effectiveVividBand;
      if (model === 'wcp-v2-cn') {
        base.cnTempUnlock6Ghz = cnTempUnlock6Ghz;
      }
      base.wpaKey6 = wpaKey6;
      base.enable24Ghz = enable24Ghz;
      base.wpaKey24 = wpaKey24;
      base.channel = vividChannel;
    } else if (model === 'om5p') {
      base.subModel = om5pSubModel;
      base.om5pMode = om5pMode;
      base.wpaKey = om5pWpaKey;
      base.bridgeSsid = om5pBridgeSsid;
      base.bandwidthLimit4Mbps = om5pBwLimit;
      base.useExternalAp51Flash = useExternalAp51;
      base.ap51FlashPath = ap51PathInput.trim() || undefined;
    } else if (model === 'cudy-tr1200') {
      base.cudyMode = 'wireless_router';
      base.groupPrefix = cudyGroup;
      base.ssid5g = cudyDefaults.ssid5g;
      base.adminPassword = effectiveCudyAdminPw;
      base.currentAdminPassword = cudyCurrentPw;
      base.wifiPassword = effectiveCudyWifiPw;
      base.disableAutoUpdate = cudyDisableAutoUpdate;
      base.roboRioMac = cudyRioMac.trim() || 'auto';
      base.autoDhcpBounce = cudyAutoDhcpBounce;
    }

    await rf.startJob(base);
  };

  const copyText = (key: string, text: string) => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1500);
    });
  };

  const fwBlocked =
    tab === 'firmware' &&
    (!fwInspect ||
      fwInspect.errors.length > 0 ||
      (!fwInspect.detectedModel && !allowUnknownFwName));

  const models: Array<{
    id: RadioModelId;
    title: string;
    subtitle: string;
    swatch: string;
    badge: string;
  }> = [
    { id: 'om5p', title: S.rfModelOm5p, subtitle: S.rfModelOm5pSub, swatch: 'white', badge: 'AN / AC / v2' },
    { id: 'vh109', title: S.rfModelVh109, subtitle: S.rfModelVh109Sub, swatch: 'black', badge: 'Wi-Fi 6E' },
    { id: 'wcp-v2', title: S.rfModelWcpV2, subtitle: S.rfModelWcpV2Sub, swatch: 'v2', badge: 'WCP-2212' },
    { id: 'wcp-v2-cn', title: S.rfModelWcpV2Cn, subtitle: S.rfModelWcpV2CnSub, swatch: 'v2-cn', badge: 'WCP-2806' },
    { id: 'cudy-tr1200', title: S.rfModelCudy, subtitle: S.rfModelCudySub, swatch: 'orange', badge: 'TR1200' },
  ];

  return (
    <section className="panel radio-flasher-panel" data-testid="radio-flasher-panel">
      {/* 顶栏：服务状态、模拟开关（若开启）、机队快选、一键识别 */}
      <header className="rf-header">
        <div className="rf-header-title">
          <h2>{S.rfTitle}</h2>
          <span className={`rf-pill ${rf.serviceOnline ? 'ok' : 'bad'}`} data-testid="rf-service-pill">
            <span className="dot" data-on={rf.serviceOnline} />
            {rf.serviceOnline ? S.rfServiceOnline : S.rfServiceOffline}
          </span>
          {rf.health?.mockMode && (
            <label className="rf-mock-switcher">
              <span>{S.rfMockBadge}</span>
              <select
                data-testid="rf-mock-select"
                value={rf.health.activeMockModel ?? 'vh109'}
                onChange={(e) => void rf.selectMockModel(e.target.value as RadioModelId)}
              >
                <option value="om5p">Mock: OM5P</option>
                <option value="vh109">Mock: VH-109</option>
                <option value="wcp-v2">Mock: WCP V2 Global (2212)</option>
                <option value="wcp-v2-cn">Mock: WCP V2 CN (2806)</option>
                <option value="cudy-tr1200">Mock: Cudy TR1200</option>
              </select>
            </label>
          )}
        </div>
        <div className="rf-header-actions">
          {fleetTeams.length > 0 && (
            <div className="rf-fleet-chips" aria-label={S.rfQuickFleet}>
              <span className="rf-chip-label">{S.rfQuickFleet}</span>
              {fleetTeams.map((t) => (
                <button
                  key={t}
                  type="button"
                  className={`rf-chip ${teamNumber === t ? 'on' : ''}`}
                  onClick={() => setTeamStr(String(t))}
                >
                  #{t}
                </button>
              ))}
            </div>
          )}
          <button
            type="button"
            className="rf-detect-btn"
            data-testid="rf-detect-btn"
            disabled={!rf.serviceOnline || rf.detecting || isRunning}
            onClick={() => void handleAutoDetect()}
          >
            {rf.detecting ? S.rfDetecting : S.rfDetectBtn}
          </button>
        </div>
      </header>

      {locked && (
        <div className="rf-banner bad" role="alert" data-testid="rf-locked-banner">
          {S.rfLockedNotice}
        </div>
      )}
      {!rf.serviceOnline && (
        <div className="rf-banner warn" role="status">
          {S.rfOfflineHint}
        </div>
      )}
      {rf.error && (
        <div className="rf-banner bad" role="alert">
          <span>{rf.error}</span>
          <button type="button" className="rf-inline-btn" onClick={rf.clearError}>✕</button>
        </div>
      )}

      {/* 四款 Radio 选择卡片 */}
      <div className="rf-model-grid" role="radiogroup" aria-label={S.rfSelectModel}>
        {models.map((m) => (
          <button
            key={m.id}
            type="button"
            role="radio"
            aria-checked={model === m.id}
            data-testid={`rf-model-${m.id}`}
            className={`rf-model-card ${model === m.id ? 'on' : ''}`}
            disabled={isRunning}
            onClick={() => setModel(m.id)}
          >
            <div className="rf-model-head">
              <span className={`rf-hw-swatch ${m.swatch}`} aria-hidden="true" />
              <span className="rf-model-badge">{m.badge}</span>
            </div>
            <strong>{m.title}</strong>
            <small>{m.subtitle}</small>
          </button>
        ))}
      </div>

      {/* 主工作区：左参数/操作 + 右实时进度/识别/兜底 */}
      <div className="rf-workspace">
        <div className="rf-card rf-form-card">
          <div className="rf-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'configure'}
              data-testid="rf-tab-configure"
              className={tab === 'configure' ? 'on' : ''}
              onClick={() => setTab('configure')}
            >
              {S.rfTabConfigure}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'firmware'}
              data-testid="rf-tab-firmware"
              className={tab === 'firmware' ? 'on' : ''}
              onClick={() => setTab('firmware')}
            >
              {S.rfTabFirmware}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'guide'}
              data-testid="rf-tab-guide"
              className={tab === 'guide' ? 'on' : ''}
              onClick={() => setTab('guide')}
            >
              {S.rfTabGuide}
            </button>
          </div>

          {tab !== 'guide' && (
            <>
              {/* 公共区块：队号 + 自动换算预览 + 有线网卡 */}
              <div className="rf-field-row">
                <label className="rf-field">
                  <span>{S.rfTeamLabel}</span>
                  <input
                    data-testid="rf-team-input"
                    type="number"
                    min={1}
                    max={25499}
                    value={teamStr}
                    disabled={isRunning}
                    onChange={(e) => setTeamStr(e.target.value)}
                  />
                </label>
                <div className="rf-subnet-preview" data-testid="rf-subnet-preview">
                  <div>
                    <small>{S.rfRadioIpLabel}</small>
                    <code>{subnet.radioIp}</code>
                  </div>
                  <div>
                    <small>{S.rfRioIpLabel}</small>
                    <code>{subnet.rioIp}</code>
                  </div>
                  <div>
                    <small>{S.rfNetmaskLabel}</small>
                    <code>{subnet.netmask}</code>
                  </div>
                </div>
              </div>
              {!subnet.valid && (
                <p className="rf-field-error">{S.rfTeamInvalid}</p>
              )}

              <div className="rf-field-row">
                <label className="rf-field">
                  <span>{S.rfInterfaceLabel}</span>
                  <div className="rf-iface-row">
                    <select
                      data-testid="rf-iface-select"
                      value={selectedIface}
                      disabled={isRunning}
                      onChange={(e) => setSelectedIface(e.target.value)}
                    >
                      <option value="">{S.rfInterfaceNone}</option>
                      {rf.interfaces.map((iface) => (
                        <option
                          key={iface.name}
                          value={iface.name}
                          disabled={!iface.aliasAllowed && autoAlias}
                        >
                          {iface.name} · {iface.hardwarePort}
                          {iface.ipv4[0] ? ` (${iface.ipv4[0]})` : ''}
                          {iface.aliasAllowed ? '' : ` [${S.rfWifiProtected}]`}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      className="rf-inline-btn"
                      onClick={() => void rf.refreshInterfaces()}
                      title={S.rfRefreshInterfaces}
                    >
                      ↻
                    </button>
                  </div>
                </label>
                <label className="rf-checkbox">
                  <input
                    type="checkbox"
                    checked={autoAlias}
                    disabled={isRunning}
                    onChange={(e) => setAutoAlias(e.target.checked)}
                  />
                  <span>{S.rfAutoAliasLabel}</span>
                </label>
              </div>
            </>
          )}

          {/* TAB 1: 一键配网表单 */}
          {tab === 'configure' && (
            <div className="rf-section">
              {(model === 'vh109' || model === 'wcp-v2' || model === 'wcp-v2-cn') && (
                <>
                  {model === 'wcp-v2-cn' && (
                    <div className="rf-banner warn" data-testid="rf-cn-notice">
                      {S.rfCnNotice}
                    </div>
                  )}
                  <div className="rf-field-row">
                    <label className="rf-field">
                      <span>{S.rfModeLabel}</span>
                      <select
                        data-testid="rf-vivid-mode"
                        value={vividMode}
                        disabled={isRunning}
                        onChange={(e) => setVividMode(e.target.value as typeof vividMode)}
                      >
                        <option value="TEAM_ROBOT_RADIO">{S.rfVividModeRobot}</option>
                        <option value="TEAM_ACCESS_POINT">{S.rfVividModeAp}</option>
                        <option value="NO_BRIDGE">{S.rfVividModeReset}</option>
                      </select>
                    </label>
                    {(model === 'wcp-v2' || model === 'wcp-v2-cn') && (
                      <label className="rf-field">
                        <span>{S.rfBandLabel}</span>
                        <select
                          data-testid="rf-vivid-band"
                          value={effectiveVividBand}
                          disabled={isRunning || (model === 'wcp-v2-cn' && !cnTempUnlock6Ghz)}
                          onChange={(e) => setVividBand(e.target.value as VividPrimaryBand)}
                        >
                          <option value="5GHz">5 GHz (Wi-Fi 5/6)</option>
                          <option
                            value="6GHz"
                            disabled={model === 'wcp-v2-cn' && !cnTempUnlock6Ghz}
                          >
                            6 GHz (Wi-Fi 6E)
                          </option>
                        </select>
                      </label>
                    )}
                    {vividMode === 'TEAM_ACCESS_POINT' && (
                      <label className="rf-field">
                        <span>{effectiveVividBand === '5GHz' ? S.rfChannel5Label : S.rfChannel6Label}</span>
                        <select
                          data-testid="rf-vivid-channel"
                          value={vividChannel}
                          disabled={isRunning}
                          onChange={(e) => setVividChannel(Number(e.target.value))}
                        >
                          {(effectiveVividBand === '5GHz' ? VIVID_5GHZ_CHANNELS : VIVID_CHANNELS).map((c) => (
                            <option key={c} value={c}>CH {c}</option>
                          ))}
                        </select>
                      </label>
                    )}
                  </div>
                  {model === 'wcp-v2-cn' && (
                    <label className="rf-checkbox">
                      <input
                        data-testid="rf-cn-unlock-6g"
                        type="checkbox"
                        checked={cnTempUnlock6Ghz}
                        disabled={isRunning}
                        onChange={(e) => {
                          const next = e.target.checked;
                          setCnTempUnlock6Ghz(next);
                          if (!next) setVividBand('5GHz');
                        }}
                      />
                      <span>{S.rfCnUnlock6Label}</span>
                    </label>
                  )}
                  {vividMode === 'TEAM_ACCESS_POINT' && (
                    <p className="rf-hint warn">{S.rfApIndoorWarning}</p>
                  )}
                  {vividMode !== 'NO_BRIDGE' && (
                    <label className="rf-field">
                      <span>{effectiveVividBand === '5GHz' ? S.rfWpa5Label : S.rfWpa6Label}</span>
                      <input
                        data-testid="rf-wpa6-input"
                        type="password"
                        autoComplete="off"
                        placeholder={S.rfWpa6Ph}
                        value={wpaKey6}
                        disabled={isRunning}
                        onChange={(e) => setWpaKey6(e.target.value)}
                      />
                    </label>
                  )}
                  {vividMode === 'TEAM_ROBOT_RADIO' && (
                    <>
                      <label className="rf-checkbox">
                        <input
                          type="checkbox"
                          checked={enable24Ghz}
                          disabled={isRunning}
                          onChange={(e) => setEnable24Ghz(e.target.checked)}
                        />
                        <span>{S.rfEnable24Label}</span>
                      </label>
                      {enable24Ghz && (
                        <label className="rf-field">
                          <span>{S.rfWpa24Label}</span>
                          <input
                            type="password"
                            autoComplete="off"
                            placeholder={S.rfWpa6Ph}
                            value={wpaKey24}
                            disabled={isRunning}
                            onChange={(e) => setWpaKey24(e.target.value)}
                          />
                        </label>
                      )}
                    </>
                  )}
                </>
              )}

              {model === 'om5p' && (
                <>
                  <div className="rf-field-row">
                    <label className="rf-field">
                      <span>{S.rfOm5pSubLabel}</span>
                      <select
                        data-testid="rf-om5p-sub"
                        value={om5pSubModel}
                        disabled={isRunning}
                        onChange={(e) => setOm5pSubModel(e.target.value as Om5pSubModel)}
                      >
                        <option value="OM5P-AN">OM5P-AN (Single-Radio 802.11n)</option>
                        <option value="OM5P-AC">OM5P-AC v1 (Dual-Radio 802.11ac)</option>
                        <option value="OM5P-AC-v2">OM5P-AC v2 (Signed U-Boot · 802.11ac)</option>
                      </select>
                    </label>
                    <label className="rf-field">
                      <span>{S.rfModeLabel}</span>
                      <select
                        data-testid="rf-om5p-mode"
                        value={om5pMode}
                        disabled={isRunning}
                        onChange={(e) => setOm5pMode(e.target.value as typeof om5pMode)}
                      >
                        <option value="ap24">{S.rfOm5pAp24}</option>
                        <option value="ap5">{S.rfOm5pAp5}</option>
                        <option value="bridge">{S.rfOm5pBridge}</option>
                      </select>
                    </label>
                  </div>
                  {om5pMode === 'bridge' && (
                    <label className="rf-field">
                      <span>{S.rfBridgeSsidLabel}</span>
                      <input
                        type="text"
                        placeholder={String(teamNumber || 8810)}
                        value={om5pBridgeSsid}
                        disabled={isRunning}
                        onChange={(e) => setOm5pBridgeSsid(e.target.value)}
                      />
                    </label>
                  )}
                  <label className="rf-field">
                    <span>{S.rfWpa2Label}</span>
                    <input
                      data-testid="rf-om5p-wpa"
                      type="password"
                      autoComplete="off"
                      placeholder={S.rfWpa2Ph}
                      value={om5pWpaKey}
                      disabled={isRunning}
                      onChange={(e) => setOm5pWpaKey(e.target.value)}
                    />
                  </label>
                  <label className="rf-checkbox">
                    <input
                      type="checkbox"
                      checked={om5pBwLimit}
                      disabled={isRunning}
                      onChange={(e) => setOm5pBwLimit(e.target.checked)}
                    />
                    <span>{S.rfOm5pBwLimit}</span>
                  </label>
                </>
              )}

              {model === 'cudy-tr1200' && (
                <>
                  <div className="rf-field-row">
                    <label className="rf-field">
                      <span>{S.rfCudyGroupLabel}</span>
                      <input
                        data-testid="rf-cudy-group"
                        type="text"
                        placeholder="GL2C"
                        value={cudyGroup}
                        disabled={isRunning}
                        onChange={(e) => setCudyGroup(e.target.value)}
                      />
                    </label>
                    <div className="rf-cudy-preview">
                      <small>{S.rfCudySsidPreview}</small>
                      <code data-testid="rf-cudy-ssid-code">{cudyDefaults.ssid5g}</code>
                    </div>
                  </div>
                  <div className="rf-field-row">
                    <label className="rf-field">
                      <span>{S.rfCudyAdminPwLabel}</span>
                      <input
                        type="text"
                        placeholder={cudyDefaults.adminPassword}
                        value={cudyAdminPwOverride}
                        disabled={isRunning}
                        onChange={(e) => setCudyAdminPwOverride(e.target.value)}
                      />
                    </label>
                    <label className="rf-field">
                      <span>{S.rfCudyWifiPwLabel}</span>
                      <input
                        type="text"
                        placeholder={cudyDefaults.wifiPassword}
                        value={cudyWifiPwOverride}
                        disabled={isRunning}
                        onChange={(e) => setCudyWifiPwOverride(e.target.value)}
                      />
                    </label>
                  </div>
                  {cudyDefaults.wpaShortWarning && !cudyWifiPwOverride.trim() && (
                    <p className="rf-hint warn">{S.rfCudyWpaShortHint(cudyDefaults.wifiPassword)}</p>
                  )}
                  <div className="rf-field-row">
                    <label className="rf-field">
                      <span>{S.rfCudyCurPwLabel}</span>
                      <input
                        type="password"
                        autoComplete="off"
                        placeholder={S.rfCudyCurPwPh}
                        value={cudyCurrentPw}
                        disabled={isRunning}
                        onChange={(e) => setCudyCurrentPw(e.target.value)}
                      />
                    </label>
                    <label className="rf-field">
                      <span>{S.rfCudyRioMacLabel}</span>
                      <input
                        data-testid="rf-cudy-mac"
                        type="text"
                        placeholder="auto (00:80:2F)"
                        value={cudyRioMac}
                        disabled={isRunning}
                        onChange={(e) => setCudyRioMac(e.target.value)}
                      />
                    </label>
                  </div>
                  <div className="rf-checks-col">
                    <label className="rf-checkbox">
                      <input
                        type="checkbox"
                        checked={cudyDisableAutoUpdate}
                        disabled={isRunning}
                        onChange={(e) => setCudyDisableAutoUpdate(e.target.checked)}
                      />
                      <span>{S.rfCudyNoAutoUpdate}</span>
                    </label>
                    <label className="rf-checkbox">
                      <input
                        type="checkbox"
                        checked={cudyAutoDhcpBounce}
                        disabled={isRunning}
                        onChange={(e) => setCudyAutoDhcpBounce(e.target.checked)}
                      />
                      <span>{S.rfCudyAutoDhcpBounce}</span>
                    </label>
                  </div>
                </>
              )}

              <details className="rf-advanced">
                <summary>{S.rfAdvancedSummary}</summary>
                <label className="rf-field">
                  <span>{S.rfCustomHostLabel}</span>
                  <input
                    type="text"
                    placeholder="192.168.69.1 / 192.168.10.1 / 10.88.10.1"
                    value={customTargetHost}
                    disabled={isRunning}
                    onChange={(e) => setCustomTargetHost(e.target.value)}
                  />
                </label>
              </details>

              <div className="rf-cta-row">
                <button
                  type="button"
                  className="show-start rf-primary-btn"
                  data-testid="rf-start-btn"
                  disabled={actionDisabled}
                  onClick={() => void handleStart()}
                >
                  {isRunning ? S.rfRunningBtn : S.rfOneClickBtn}
                </button>
                {isRunning && (
                  <button
                    type="button"
                    className="rf-cancel-btn"
                    onClick={() => void rf.cancelJob()}
                  >
                    {S.rfCancelBtn}
                  </button>
                )}
              </div>
            </div>
          )}

          {/* TAB 2: 固件升级 */}
          {tab === 'firmware' && (
            <div className="rf-section">
              <div className="rf-banner warn">{S.rfFwPowerWarning}</div>
              {model === 'om5p' && (
                <div className="rf-field-row">
                  <label className="rf-field">
                    <span>{S.rfOm5pSubLabel}</span>
                    <select
                      data-testid="rf-om5p-fw-sub"
                      value={om5pSubModel}
                      disabled={isRunning}
                      onChange={(e) => setOm5pSubModel(e.target.value as Om5pSubModel)}
                    >
                      <option value="OM5P-AN">OM5P-AN (Single-Radio 802.11n)</option>
                      <option value="OM5P-AC">OM5P-AC v1 (Dual-Radio 802.11ac)</option>
                      <option value="OM5P-AC-v2">OM5P-AC v2 (Signed U-Boot · 802.11ac)</option>
                    </select>
                  </label>
                  <label className="rf-checkbox">
                    <input
                      type="checkbox"
                      checked={useExternalAp51}
                      disabled={isRunning}
                      onChange={(e) => setUseExternalAp51(e.target.checked)}
                    />
                    <span>{S.rfOm5pExternalAp51}</span>
                  </label>
                </div>
              )}
              {model === 'om5p' && useExternalAp51 && (
                <label className="rf-field">
                  <span>{S.rfAp51PathLabel}</span>
                  <input
                    type="text"
                    placeholder="/opt/homebrew/bin/ap51-flash"
                    value={ap51PathInput}
                    disabled={isRunning}
                    onChange={(e) => setAp51PathInput(e.target.value)}
                  />
                </label>
              )}

              <div className="rf-fw-picker">
                <input
                  ref={fileInputRef}
                  data-testid="rf-fw-file-input"
                  type="file"
                  accept={model === 'vh109' || model === 'wcp-v2' || model === 'wcp-v2-cn' ? '.enc,.img.enc' : '.bin'}
                  disabled={isRunning || !rf.serviceOnline}
                  onChange={(e) => void handleFirmwareFileChange(e.target.files?.[0])}
                />
                <label className="rf-field">
                  <span>{S.rfExpectedShaLabel}</span>
                  <div className="rf-iface-row">
                    <input
                      data-testid="rf-sha-input"
                      type="text"
                      placeholder={S.rfExpectedShaPh}
                      value={expectedSha256}
                      disabled={isRunning}
                      onChange={(e) => setExpectedSha256(e.target.value)}
                    />
                    <button
                      type="button"
                      className="rf-inline-btn"
                      disabled={!fwInspect}
                      onClick={() => void handleReinspectSha()}
                    >
                      {S.rfVerifyShaBtn}
                    </button>
                  </div>
                </label>
              </div>

              {fwInspect && (
                <div
                  className={`rf-fw-card ${fwInspect.modelCompatible ? 'ok' : 'bad'}`}
                  data-testid="rf-fw-inspect"
                >
                  <div className="rf-fw-meta">
                    <strong>{fwInspect.fileName}</strong>
                    <span>{(fwInspect.sizeBytes / 1024).toFixed(1)} KB</span>
                  </div>
                  <div className="rf-fw-sha">
                    <span>SHA-256:</span>
                    <code>{fwInspect.sha256}</code>
                  </div>
                  {fwInspect.errors.map((err, i) => (
                    <p key={i} className="rf-field-error">{err}</p>
                  ))}
                  {fwInspect.warnings.map((w, i) => (
                    <p key={i} className="rf-hint warn">{w}</p>
                  ))}
                  {!fwInspect.detectedModel && fwInspect.errors.length === 0 && (
                    <label className="rf-checkbox">
                      <input
                        type="checkbox"
                        checked={allowUnknownFwName}
                        onChange={(e) => setAllowUnknownFwName(e.target.checked)}
                      />
                      <span>{S.rfConfirmUnknownFw}</span>
                    </label>
                  )}
                </div>
              )}

              <div className="rf-cta-row">
                <button
                  type="button"
                  className="show-start rf-primary-btn"
                  data-testid="rf-fw-start-btn"
                  disabled={actionDisabled || fwBlocked}
                  onClick={() => void handleStart()}
                >
                  {isRunning ? S.rfRunningBtn : S.rfFlashFwBtn}
                </button>
                {isRunning && (
                  <button
                    type="button"
                    className="rf-cancel-btn"
                    onClick={() => void rf.cancelJob()}
                  >
                    {S.rfCancelBtn}
                  </button>
                )}
              </div>
            </div>
          )}

          {/* TAB 3: 接线与现场排障手册（含完整 Cudy TR1200 教程要点） */}
          {tab === 'guide' && (
            <div className="rf-guide" data-testid="rf-guide-view">
              {model === 'cudy-tr1200' && (
                <>
                  <h3>{S.rfGuideCudyTitle}</h3>
                  <ol className="rf-guide-list">
                    <li>{S.rfGuideCudyMat}</li>
                    <li>{S.rfGuideCudyWireOut}</li>
                    <li>{S.rfGuideCudyWireIn}</li>
                    <li>{S.rfGuideCudyLan}</li>
                    <li>{S.rfGuideCudyTeam5(subnet.radioIp, subnet.rioIp)}</li>
                    <li>{S.rfGuideCudyDhcpTip}</li>
                  </ol>
                </>
              )}
              {(model === 'vh109' || model === 'wcp-v2' || model === 'wcp-v2-cn') && (
                <>
                  <h3>
                    {model === 'wcp-v2-cn'
                      ? S.rfModelWcpV2Cn
                      : model === 'wcp-v2'
                        ? S.rfModelWcpV2
                        : S.rfModelVh109}
                  </h3>
                  <ol className="rf-guide-list">
                    <li>
                      {model === 'wcp-v2-cn'
                        ? S.rfGuideWcpCnPower
                        : model === 'wcp-v2'
                          ? S.rfGuideWcpPower
                          : S.rfGuideVhPower}
                    </li>
                    <li>{S.rfGuideVividPort}</li>
                    <li>{S.rfGuideVividFwGuard}</li>
                    <li>{S.rfGuideVividLed}</li>
                  </ol>
                </>
              )}
              {model === 'om5p' && (
                <>
                  <h3>{S.rfModelOm5p}</h3>
                  <ol className="rf-guide-list">
                    <li>{S.rfGuideOm5pVariants}</li>
                    <li>{S.rfGuideOm5pPower}</li>
                    <li>{S.rfGuideOm5pPort}</li>
                    <li>{S.rfGuideOm5pLicense}</li>
                  </ol>
                </>
              )}
            </div>
          )}
        </div>

        {/* 右侧：已识别设备状态 + 分步进度 + 实时日志 + 辅助参数兜底 */}
        <div className="rf-card rf-status-card">
          <div className="rf-status-block">
            <div className="rf-status-head">
              <h3>{S.rfDetectedTitle}</h3>
              <button
                type="button"
                className="rf-inline-btn"
                data-testid="rf-verify-btn"
                disabled={!rf.serviceOnline || rf.verifying || !subnet.valid}
                onClick={() => void rf.verifyConnectivity(teamNumber)}
              >
                {rf.verifying ? S.rfVerifying : S.rfVerifyBtn}
              </button>
            </div>
            {rf.detected ? (
              <dl className="rf-kv-grid" data-testid="rf-detected-info">
                <div><dt>{S.rfKvHardware}</dt><dd>{rf.detected.hardwareLabel}</dd></div>
                <div><dt>{S.rfKvEndpoint}</dt><dd><code>{rf.detected.host}</code></dd></div>
                <div><dt>{S.rfKvFirmware}</dt><dd>{rf.detected.firmwareVersion ?? '—'}</dd></div>
                <div><dt>{S.rfKvTeamMode}</dt><dd>{rf.detected.currentTeam ?? '—'} · {rf.detected.currentMode ?? '—'}</dd></div>
                {rf.detected.discoveredRio && (
                  <div>
                    <dt>roboRIO</dt>
                    <dd><code>{rf.detected.discoveredRio.ip}</code> ({rf.detected.discoveredRio.mac})</dd>
                  </div>
                )}
              </dl>
            ) : (
              <p className="rf-muted">{S.rfNotDetectedYet}</p>
            )}
            {rf.verifyResult && (
              <div className="rf-verify-row" data-testid="rf-verify-result">
                <span className={`rf-pill ${rf.verifyResult.radioReachable ? 'ok' : 'warn'}`}>
                  Radio {rf.verifyResult.subnet.radioIp}: {rf.verifyResult.radioReachable ? S.rfReachable : S.rfUnreachable}
                </span>
                <span className={`rf-pill ${rf.verifyResult.rioNtReachable ? 'ok' : 'warn'}`}>
                  roboRIO {rf.verifyResult.subnet.rioIp}: {rf.verifyResult.rioNtReachable ? S.rfReachable : S.rfUnreachable}
                </span>
              </div>
            )}
          </div>

          <div className="rf-status-block">
            <div className="rf-status-head">
              <h3>{S.rfProgressTitle}</h3>
              {rf.job && (
                <span
                  className={`rf-pill ${rf.job.state === 'succeeded' ? 'ok' : rf.job.state === 'failed' ? 'bad' : 'warn'}`}
                  data-testid="rf-job-state"
                  data-job-id={rf.job.id}
                  data-job-model={rf.job.model}
                  data-job-op={rf.job.operation}
                  data-job-team={rf.job.teamNumber}
                >
                  {rf.job.state === 'running'
                    ? `${rf.job.progressPct}%`
                    : rf.job.state === 'succeeded'
                      ? S.rfStateDone
                      : rf.job.state === 'cancelled'
                        ? S.rfStateCancelled
                        : S.rfStateFailed}
                </span>
              )}
            </div>
            {rf.job ? (
              <>
                <div className="rf-progress-bar">
                  <div className={`rf-progress-fill ${rf.job.state}`} style={{ width: `${rf.job.progressPct}%` }} />
                </div>
                <ol className="rf-stepper" data-testid="rf-stepper">
                  {rf.job.steps.map((st) => (
                    <li key={st.id} className={`rf-step ${st.status}`}>
                      <span className="rf-step-dot" aria-hidden="true" />
                      <div>
                        <strong>{st.label}</strong>
                        {st.detail && <small>{st.detail}</small>}
                      </div>
                    </li>
                  ))}
                </ol>
              </>
            ) : (
              <p className="rf-muted">{S.rfIdleHint}</p>
            )}
          </div>

          {/* 固件差异自动降级辅助卡片（一键复制全部自动算好的参数） */}
          {rf.job?.fallback && (
            <div className="rf-fallback-card" data-testid="rf-fallback-card">
              <div className="rf-status-head">
                <h4>{S.rfFallbackTitle}</h4>
                <a
                  href={rf.job.fallback.adminUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="rf-inline-btn"
                >
                  {S.rfOpenAdminUrl}
                </a>
              </div>
              <p className="rf-hint warn">{rf.job.fallback.reason}</p>
              <div className="rf-copy-grid">
                {rf.job.fallback.parameters.map((p) => (
                  <div key={p.label} className="rf-copy-item">
                    <span>{p.label}</span>
                    <code>{p.value}</code>
                    <button
                      type="button"
                      className="rf-inline-btn"
                      onClick={() => copyText(p.label, p.value)}
                    >
                      {copiedKey === p.label ? S.rfCopied : S.rfCopy}
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* 实时脱敏日志流 */}
          {rf.job && rf.job.logs.length > 0 && (
            <div className="rf-status-block">
              <div className="rf-status-head">
                <h3>{S.rfLogsTitle}</h3>
                <button
                  type="button"
                  className="rf-inline-btn"
                  onClick={() =>
                    copyText(
                      'logs',
                      rf.job!.logs
                        .map((l) => `[${new Date(l.ts).toISOString()}] [${l.level}] ${l.message}`)
                        .join('\n'),
                    )
                  }
                >
                  {copiedKey === 'logs' ? S.rfCopied : S.rfCopyLogs}
                </button>
              </div>
              <div className="rf-log-box" data-testid="rf-log-box">
                {rf.job.logs.map((l, idx) => (
                  <div key={idx} className={`rf-log-line ${l.level}`}>
                    <span>{l.message}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
