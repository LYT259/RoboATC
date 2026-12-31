/**
 * ExternalImportPanel —— §10.9 外部自动路径与 PathPlanner settings.json 伴读导入面板。
 *
 * 功能：
 *  - 支持拖放或选文件一次导入 PathPlanner `.path` / Choreo `.traj` / `.ghostauto` / RoboATC `.json`
 *    与可选伴读 `settings.json`（自动结构探测并分流，绝不依赖扩展名猜测）；
 *  - 选择目标队号（含现有活动机队或自定义跨校借车队号）与显式 SE(2) 坐标对齐方式；
 *  - 实时展示识别格式、绑定的真实保险杠外廓尺寸（及来源标记）、动力学摘要与事件卡点列表；
 *  - 一键运行「多机保险杠安全裕度干涉预检」（全车身 OBB-SAT + 舞台四区安全区复核），
 *    展示每对车最小实际净距、最早冲突时刻与侵入深度；
 *  - 全部文案通过 `ExternalImportStrings` 接口注入，便于第二波一键接入控制台 10 语词典。
 */
import { useMemo, useRef, useState, type CSSProperties, type DragEvent } from 'react';
import {
  DEFAULT_BUMPER_MARGIN_M,
  DEFAULT_FOOTPRINT,
  DEFAULT_STAGE,
  FRC_FIELD_PRESETS,
  buildInterferenceInputsFromShow,
  checkMultiRobotInterference,
  detectExternalFormat,
  importExternalPath,
  parsePathPlannerSettings,
  type CompanionRobotSettings,
  type CoordinateTransform2D,
  type FrcFieldPresetKey,
  type ImportedExternalPath,
  type MultiRobotInterferenceReport,
  type RobotFootprint,
  type Show,
  type StageConfig,
  type StageZoneConfig,
} from '@roboatc/field-model';
import type { Strings } from './ui-strings';

export type CoordinateAlignMode = 'field-center' | 'identity' | 'custom';

export interface ExternalImportStrings {
  title: string;
  subtitle: string;
  dropHint: string;
  pickPathBtn: string;
  pickSettingsBtn: string;
  clearSettingsBtn: string;
  targetTeamLabel: string;
  customTeamPlaceholder: string;
  alignModeLabel: string;
  alignFieldCenter: string;
  alignIdentity: string;
  alignCustom: string;
  fieldPresetLabel: string;
  fieldLengthLabel: string;
  fieldWidthLabel: string;
  offsetXLabel: string;
  offsetYLabel: string;
  rotationDegLabel: string;
  formatLabel: string;
  bumperLabel: string;
  bumperSourceSettings: string;
  bumperSourceEmbedded: string;
  bumperSourceDefault: string;
  eventsLabel: string;
  durationLabel: string;
  waypointsLabel: string;
  marginLabel: string;
  runCheckBtn: string;
  applyImportBtn: string;
  checkPass: string;
  checkFail: string;
  pairHeader: string;
  statusHeader: string;
  minClearanceHeader: string;
  conflictTimeHeader: string;
  penetrationHeader: string;
  statusSafe: string;
  statusMargin: string;
  statusCollision: string;
  zoneAuditTitle: string;
  zoneSafe: string;
  zoneViolation: string;
  settingsAttached: (lenM: number, widM: number) => string;
  settingsMissing: string;
  noEvents: string;
  noPairs: string;
  lockedNotice: string;
  physicsMassLabel: string;
  physicsMoiLabel: string;
  physicsMaxDriveLabel: string;
  physicsWheelRadiusLabel: string;
  physicsDriveLabel: string;
  driveHolonomic: string;
  driveDifferential: string;
  reportSummary: (marginM: number, frames: number) => string;
  reportMinGap: (minGapM: number) => string;
  zoneGapLabel: (gapM: number) => string;
}

export const DEFAULT_EXTERNAL_IMPORT_STRINGS: ExternalImportStrings = {
  title: '外部路径导入与干涉预检',
  subtitle: 'PathPlanner .path / Choreo .traj / GhostAuto + settings.json 伴读',
  dropHint: '拖放 .path / .traj / .ghostauto / .json 与可选 settings.json 到此处，或点击下方按钮选择文件',
  pickPathBtn: '选择路径文件',
  pickSettingsBtn: '伴读 settings.json',
  clearSettingsBtn: '移除伴读',
  targetTeamLabel: '目标队号',
  customTeamPlaceholder: '自定义队号（如 8810）',
  alignModeLabel: '坐标对齐',
  alignFieldCenter: 'FRC 场地中心 → 舞台原点',
  alignIdentity: '保持原坐标（舞台中心）',
  alignCustom: '自定义 SE(2) 平移旋转',
  fieldPresetLabel: '场地尺寸预设',
  fieldLengthLabel: '场地长 (m)',
  fieldWidthLabel: '场地宽 (m)',
  offsetXLabel: 'X 偏移 (m)',
  offsetYLabel: 'Y 偏移 (m)',
  rotationDegLabel: '旋转 (°)',
  formatLabel: '识别格式',
  bumperLabel: '绑定保险杠外廓',
  bumperSourceSettings: 'settings.json 实测',
  bumperSourceEmbedded: '文件内嵌配置',
  bumperSourceDefault: '默认估算（建议伴读 settings.json）',
  eventsLabel: '事件卡点',
  durationLabel: '时长 / 弧长',
  waypointsLabel: '采样点',
  marginLabel: '保险杠安全裕度 (m)',
  runCheckBtn: '多机保险杠裕度干涉预检',
  applyImportBtn: '导入到当前编排',
  checkPass: '预检通过：全队保险杠净距与舞台安全区达标',
  checkFail: '发现干涉或安全区风险：请调整路线或起步时序后再上台',
  pairHeader: '车对',
  statusHeader: '状态',
  minClearanceHeader: '最小实际净距',
  conflictTimeHeader: '最早冲突时刻',
  penetrationHeader: '最大侵入深度',
  statusSafe: '安全',
  statusMargin: '裕度侵入',
  statusCollision: '物理碰撞',
  zoneAuditTitle: '舞台四区安全区复核',
  zoneSafe: '安全',
  zoneViolation: '违例',
  settingsAttached: (l, w) => `已伴读 settings.json（${l.toFixed(2)} × ${w.toFixed(2)} m）`,
  settingsMissing: '未伴读 settings.json（可选）',
  noEvents: '无事件标记',
  noPairs: '当前不足 2 台机器人，仅完成单机舞台四区边界复核。',
  lockedNotice: '演出模式锁定中，不可导入新路径',
  physicsMassLabel: '质量',
  physicsMoiLabel: '转动惯量',
  physicsMaxDriveLabel: '最高车速',
  physicsWheelRadiusLabel: '轮半径',
  physicsDriveLabel: '底盘',
  driveHolonomic: '全向',
  driveDifferential: '差速',
  reportSummary: (m, frames) => `裕度=${m.toFixed(2)}m · 采样=${frames}`,
  reportMinGap: (g) => `最小净距=${g.toFixed(3)}m`,
  zoneGapLabel: (g) => `净距 ${g.toFixed(2)}m`,
};

export function externalImportStringsFromI18n(S: Strings): ExternalImportStrings {
  return {
    title: S.exTitle,
    subtitle: S.exSubtitle,
    dropHint: S.exDropHint,
    pickPathBtn: S.exPickPathBtn,
    pickSettingsBtn: S.exPickSettingsBtn,
    clearSettingsBtn: S.exClearSettingsBtn,
    targetTeamLabel: S.exTargetTeamLabel,
    customTeamPlaceholder: S.exCustomTeamPh,
    alignModeLabel: S.exAlignModeLabel,
    alignFieldCenter: S.exAlignFieldCenter,
    alignIdentity: S.exAlignIdentity,
    alignCustom: S.exAlignCustom,
    fieldPresetLabel: S.exFieldPresetLabel,
    fieldLengthLabel: S.exFieldLengthLabel,
    fieldWidthLabel: S.exFieldWidthLabel,
    offsetXLabel: S.exOffsetXLabel,
    offsetYLabel: S.exOffsetYLabel,
    rotationDegLabel: S.exRotationDegLabel,
    formatLabel: S.exFormatLabel,
    bumperLabel: S.exBumperLabel,
    bumperSourceSettings: S.exBumperSourceSettings,
    bumperSourceEmbedded: S.exBumperSourceEmbedded,
    bumperSourceDefault: S.exBumperSourceDefault,
    eventsLabel: S.exEventsLabel,
    durationLabel: S.exDurationLabel,
    waypointsLabel: S.exWaypointsLabel,
    marginLabel: S.exMarginLabel,
    runCheckBtn: S.exRunCheckBtn,
    applyImportBtn: S.exApplyImportBtn,
    checkPass: S.exCheckPass,
    checkFail: S.exCheckFail,
    pairHeader: S.exPairHeader,
    statusHeader: S.exStatusHeader,
    minClearanceHeader: S.exMinClearanceHeader,
    conflictTimeHeader: S.exConflictTimeHeader,
    penetrationHeader: S.exPenetrationHeader,
    statusSafe: S.exStatusSafe,
    statusMargin: S.exStatusMargin,
    statusCollision: S.exStatusCollision,
    zoneAuditTitle: S.exZoneAuditTitle,
    zoneSafe: S.exZoneSafe,
    zoneViolation: S.exZoneViolation,
    settingsAttached: S.exSettingsAttached,
    settingsMissing: S.exSettingsMissing,
    noEvents: S.exNoEvents,
    noPairs: S.exNoPairs,
    lockedNotice: S.exLockedNotice,
    physicsMassLabel: S.exPhysicsMass,
    physicsMoiLabel: S.exPhysicsMoi,
    physicsMaxDriveLabel: S.exPhysicsMaxDrive,
    physicsWheelRadiusLabel: S.exPhysicsWheelRadius,
    physicsDriveLabel: S.exPhysicsDrive,
    driveHolonomic: S.exDriveHolonomic,
    driveDifferential: S.exDriveDifferential,
    reportSummary: S.exReportSummary,
    reportMinGap: S.exReportMinGap,
    zoneGapLabel: S.exZoneGap,
  };
}

export interface ExternalImportPanelProps {
  /** 当前演出 Show（用于多机干涉预检） */
  show: Show;
  /** 活动机队列表 */
  availableTeams: number[];
  /** 当前各机已知真实保险杠外廓（按队号索引） */
  footprintsByRobot?: ReadonlyMap<number, RobotFootprint>;
  /** 舞台物理尺寸（默认 12×8m） */
  stage?: StageConfig;
  /** 可选舞台四区配置（用于安全区边界复核） */
  stageZones?: StageZoneConfig;
  /** 演出锁定时禁用导入按钮 */
  locked?: boolean;
  /** 文案覆盖（第二波接 10 语词典） */
  strings?: Partial<ExternalImportStrings>;
  /** 用户确认将解析后的外部路径及绑定保险杠导入当前编排 */
  onApplyImport?: (imported: ImportedExternalPath) => void;
}

const panelStyle: CSSProperties = {
  background: 'var(--bg-panel)',
  border: '1px solid var(--border)',
  borderRadius: '8px',
  padding: '12px',
  color: 'var(--text)',
  display: 'flex',
  flexDirection: 'column',
  gap: '10px',
  fontSize: '12px',
};

const rowStyle: CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: '8px',
};

const monoStyle: CSSProperties = {
  fontFamily: 'var(--font-mono)',
};

const pillStyle: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: '4px',
  padding: '2px 7px',
  borderRadius: '999px',
  background: 'var(--bg-elev)',
  border: '1px solid var(--border)',
  fontSize: '11px',
};

const inputStyle: CSSProperties = {
  background: 'var(--bg-deep)',
  color: 'var(--text)',
  border: '1px solid var(--border)',
  borderRadius: '5px',
  padding: '3px 6px',
  fontSize: '12px',
};

const btnStyle: CSSProperties = {
  background: 'var(--bg-elev)',
  color: 'var(--text)',
  border: '1px solid var(--border-strong)',
  borderRadius: '6px',
  padding: '5px 10px',
  fontSize: '12px',
  cursor: 'pointer',
};

const primaryBtnStyle: CSSProperties = {
  ...btnStyle,
  background: 'var(--accent)',
  color: 'var(--accent-contrast)',
  border: '1px solid var(--accent-border)',
  fontWeight: 600,
};

export function ExternalImportPanel({
  show,
  availableTeams,
  footprintsByRobot,
  stage = DEFAULT_STAGE,
  stageZones,
  locked = false,
  strings,
  onApplyImport,
}: ExternalImportPanelProps): JSX.Element {
  const S: ExternalImportStrings = { ...DEFAULT_EXTERNAL_IMPORT_STRINGS, ...strings };
  const pathInputRef = useRef<HTMLInputElement | null>(null);
  const settingsInputRef = useRef<HTMLInputElement | null>(null);

  const [dragging, setDragging] = useState(false);
  const [rawPathText, setRawPathText] = useState<string | null>(null);
  const [pathFilename, setPathFilename] = useState<string>('');
  const [companionSettings, setCompanionSettings] = useState<CompanionRobotSettings | null>(null);
  const [settingsFilename, setSettingsFilename] = useState<string>('');
  const [settingsError, setSettingsError] = useState<string | null>(null);

  const [targetRobot, setTargetRobot] = useState<number>(availableTeams[0] ?? 9001);
  const [customTeamInput, setCustomTeamInput] = useState<string>('');

  const [alignMode, setAlignMode] = useState<CoordinateAlignMode>('field-center');
  const [fieldPreset, setFieldPreset] = useState<FrcFieldPresetKey>('frc2025');
  const [fieldLengthM, setFieldLengthM] = useState<number>(FRC_FIELD_PRESETS.frc2025.lengthM);
  const [fieldWidthM, setFieldWidthM] = useState<number>(FRC_FIELD_PRESETS.frc2025.widthM);
  const [offsetX, setOffsetX] = useState<number>(0);
  const [offsetY, setOffsetY] = useState<number>(0);
  const [rotationDeg, setRotationDeg] = useState<number>(0);

  const [marginM, setMarginM] = useState<number>(DEFAULT_BUMPER_MARGIN_M);
  const [interferenceReport, setInterferenceReport] = useState<MultiRobotInterferenceReport | null>(null);

  const selectedTeam = availableTeams.includes(targetRobot)
    ? targetRobot
    : (availableTeams[0] ?? targetRobot);

  const effectiveTargetRobot = useMemo(() => {
    const trimmed = customTeamInput.trim();
    if (trimmed) {
      const n = Number(trimmed);
      if (Number.isInteger(n) && n >= 1 && n <= 99999) return n;
    }
    return selectedTeam;
  }, [customTeamInput, selectedTeam]);

  const parsedResult = useMemo(() => {
    if (!rawPathText) return null;
    const rotRad = (rotationDeg * Math.PI) / 180;
    const customTransform: CoordinateTransform2D | undefined =
      alignMode === 'custom' ? { offsetX, offsetY, rotationRad: rotRad } : undefined;
    const fieldCenterToStage =
      alignMode === 'field-center'
        ? { fieldLengthM, fieldWidthM, rotationRad: rotRad }
        : undefined;

    return importExternalPath(rawPathText, {
      targetRobot: effectiveTargetRobot,
      filename: pathFilename,
      companionSettings,
      transform: customTransform,
      fieldCenterToStage,
    });
  }, [
    rawPathText,
    pathFilename,
    companionSettings,
    effectiveTargetRobot,
    alignMode,
    fieldLengthM,
    fieldWidthM,
    offsetX,
    offsetY,
    rotationDeg,
  ]);

  const importedPath = parsedResult?.ok ? parsedResult.value : null;
  const parseError = parsedResult && !parsedResult.ok ? parsedResult.error : null;

  const ingestFiles = async (files: FileList | File[]): Promise<void> => {
    const list = Array.from(files);
    if (list.length === 0) return;
    setInterferenceReport(null);

    for (const file of list) {
      let text: string;
      try {
        text = await file.text();
      } catch (e) {
        setSettingsError(e instanceof Error ? e.message : String(e));
        continue;
      }

      const detected = detectExternalFormat(text);
      if (detected.ok && detected.value.format === 'pathplanner-settings') {
        const parsed = parsePathPlannerSettings(text);
        if (parsed.ok) {
          setCompanionSettings(parsed.value);
          setSettingsFilename(file.name);
          setSettingsError(null);
        } else {
          setCompanionSettings(null);
          setSettingsFilename(file.name);
          setSettingsError(`${parsed.error.code}: ${parsed.error.message}`);
        }
      } else {
        setRawPathText(text);
        setPathFilename(file.name);
      }
    }
  };

  const handleSettingsFileOnly = async (file: File): Promise<void> => {
    setInterferenceReport(null);
    try {
      const text = await file.text();
      const parsed = parsePathPlannerSettings(text);
      if (parsed.ok) {
        setCompanionSettings(parsed.value);
        setSettingsFilename(file.name);
        setSettingsError(null);
      } else {
        setCompanionSettings(null);
        setSettingsFilename(file.name);
        setSettingsError(`${parsed.error.code}: ${parsed.error.message}`);
      }
    } catch (e) {
      setSettingsError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>): void => {
    e.preventDefault();
    setDragging(false);
    if (locked) return;
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      void ingestFiles(e.dataTransfer.files);
    }
  };

  const handleRunInterferenceCheck = (): void => {
    const fpMap = new Map<number, RobotFootprint>();
    if (footprintsByRobot) {
      for (const [team, fp] of footprintsByRobot.entries()) {
        fpMap.set(team, fp);
      }
    }
    const overrides = importedPath
      ? [
          {
            robot: importedPath.path.robot,
            path: importedPath.path,
            footprint: importedPath.footprint,
            bumperOffsetM: importedPath.bumperOffsetM,
          },
        ]
      : undefined;

    const inputs = buildInterferenceInputsFromShow(show, fpMap, overrides);
    if (inputs.length === 0 && importedPath) {
      inputs.push({
        robot: importedPath.path.robot,
        path: importedPath.path,
        footprint: importedPath.footprint,
        bumperOffsetM: importedPath.bumperOffsetM,
      });
    }
    const clampedMargin = Number.isFinite(marginM) && marginM >= 0 ? marginM : DEFAULT_BUMPER_MARGIN_M;
    const report = checkMultiRobotInterference(inputs, {
      marginM: clampedMargin,
      sampleIntervalS: 0.02,
      stage,
      stageZones,
    });
    setInterferenceReport(report);
  };

  const handlePresetChange = (key: FrcFieldPresetKey): void => {
    setFieldPreset(key);
    const p = FRC_FIELD_PRESETS[key];
    setFieldLengthM(p.lengthM);
    setFieldWidthM(p.widthM);
    setInterferenceReport(null);
  };

  const sourceLabel = (src: ImportedExternalPath['footprintSource']): string => {
    switch (src) {
      case 'settings.json':
        return S.bumperSourceSettings;
      case 'embedded-config':
        return S.bumperSourceEmbedded;
      case 'default':
      default:
        return S.bumperSourceDefault;
    }
  };

  const statusText = (st: 'safe' | 'margin-intrusion' | 'collision'): string => {
    switch (st) {
      case 'collision':
        return S.statusCollision;
      case 'margin-intrusion':
        return S.statusMargin;
      case 'safe':
      default:
        return S.statusSafe;
    }
  };

  const statusColor = (st: 'safe' | 'margin-intrusion' | 'collision'): string => {
    switch (st) {
      case 'collision':
        return 'var(--bad)';
      case 'margin-intrusion':
        return 'var(--warn)';
      case 'safe':
      default:
        return 'var(--ok)';
    }
  };

  return (
    <section
      className="external-import-panel"
      aria-label={S.title}
      style={panelStyle}
      data-testid="external-import-panel"
    >
      <div style={{ ...rowStyle, justifyContent: 'space-between' }}>
        <div>
          <strong style={{ fontSize: '13px' }}>{S.title}</strong>
          <div style={{ color: 'var(--text-dim)', fontSize: '11px' }}>{S.subtitle}</div>
        </div>
        {locked && (
          <span
            style={{
              ...pillStyle,
              background: 'var(--warn-soft)',
              borderColor: 'var(--warn-border)',
              color: 'var(--warn)',
            }}
          >
            {S.lockedNotice}
          </span>
        )}
      </div>

      {/* 拖放区与文件选择器 */}
      <div
        role="region"
        aria-label={S.dropHint}
        data-testid="external-import-dropzone"
        onDragOver={(e) => {
          e.preventDefault();
          if (!locked) setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={handleDrop}
        style={{
          border: `1.5px dashed ${dragging ? 'var(--accent)' : 'var(--border-strong)'}`,
          background: dragging ? 'var(--accent-bg)' : 'var(--bg-deep)',
          borderRadius: '8px',
          padding: '12px',
          display: 'flex',
          flexDirection: 'column',
          gap: '8px',
        }}
      >
        <div style={{ color: 'var(--text-dim)' }}>{S.dropHint}</div>
        <div style={rowStyle}>
          <button
            type="button"
            disabled={locked}
            style={btnStyle}
            data-testid="external-import-pick-path"
            onClick={() => pathInputRef.current?.click()}
          >
            {S.pickPathBtn}
          </button>
          <button
            type="button"
            disabled={locked}
            style={btnStyle}
            data-testid="external-import-pick-settings"
            onClick={() => settingsInputRef.current?.click()}
          >
            {S.pickSettingsBtn}
          </button>
          {companionSettings && (
            <button
              type="button"
              disabled={locked}
              style={btnStyle}
              onClick={() => {
                setCompanionSettings(null);
                setSettingsFilename('');
                setSettingsError(null);
                setInterferenceReport(null);
              }}
            >
              {S.clearSettingsBtn}
            </button>
          )}
          <span
            style={{
              ...pillStyle,
              ...(companionSettings
                ? {
                    background: 'var(--ok-soft)',
                    borderColor: 'var(--ok-border)',
                    color: 'var(--ok)',
                  }
                : {}),
            }}
            data-testid="external-import-settings-status"
          >
            {companionSettings
              ? `${S.settingsAttached(companionSettings.footprint.lengthM, companionSettings.footprint.widthM)}${settingsFilename ? ` · ${settingsFilename}` : ''}`
              : S.settingsMissing}
          </span>
        </div>

        <input
          ref={pathInputRef}
          type="file"
          multiple
          accept=".path,.traj,.ghostauto,.json,application/json"
          style={{ display: 'none' }}
          data-testid="external-import-path-input"
          onChange={(e) => {
            if (e.target.files) void ingestFiles(e.target.files);
            e.target.value = '';
          }}
        />
        <input
          ref={settingsInputRef}
          type="file"
          accept=".json,application/json"
          style={{ display: 'none' }}
          data-testid="external-import-settings-input"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void handleSettingsFileOnly(f);
            e.target.value = '';
          }}
        />
      </div>

      {/* 目标队号 + 显式坐标对齐选项 */}
      <div style={rowStyle}>
        <label style={rowStyle}>
          <span style={{ color: 'var(--text-dim)' }}>{S.targetTeamLabel}</span>
          <select
            style={inputStyle}
            disabled={locked}
            value={selectedTeam}
            data-testid="external-import-team-select"
            onChange={(e) => {
              setTargetRobot(Number(e.target.value));
              setCustomTeamInput('');
              setInterferenceReport(null);
            }}
          >
            {availableTeams.map((t) => (
              <option key={t} value={t}>
                #{t}
              </option>
            ))}
          </select>
        </label>
        <input
          type="number"
          min={1}
          max={99999}
          step={1}
          disabled={locked}
          placeholder={S.customTeamPlaceholder}
          value={customTeamInput}
          style={{ ...inputStyle, width: '130px', ...monoStyle }}
          data-testid="external-import-custom-team"
          onChange={(e) => {
            setCustomTeamInput(e.target.value);
            setInterferenceReport(null);
          }}
        />

        <label style={rowStyle}>
          <span style={{ color: 'var(--text-dim)' }}>{S.alignModeLabel}</span>
          <select
            style={inputStyle}
            disabled={locked}
            value={alignMode}
            data-testid="external-import-align-mode"
            onChange={(e) => {
              setAlignMode(e.target.value as CoordinateAlignMode);
              setInterferenceReport(null);
            }}
          >
            <option value="field-center">{S.alignFieldCenter}</option>
            <option value="identity">{S.alignIdentity}</option>
            <option value="custom">{S.alignCustom}</option>
          </select>
        </label>
      </div>

      {alignMode === 'field-center' && (
        <div style={rowStyle}>
          <label style={rowStyle}>
            <span style={{ color: 'var(--text-dim)' }}>{S.fieldPresetLabel}</span>
            <select
              style={inputStyle}
              disabled={locked}
              value={fieldPreset}
              onChange={(e) => handlePresetChange(e.target.value as FrcFieldPresetKey)}
            >
              <option value="frc2025">FRC 2025 (17.548 × 8.052 m)</option>
              <option value="frc2024">FRC 2024 (16.540 × 8.210 m)</option>
              <option value="defaultStage">Stage ({DEFAULT_STAGE.widthM} × {DEFAULT_STAGE.depthM} m)</option>
            </select>
          </label>
          <label style={rowStyle}>
            <span style={{ color: 'var(--text-dim)' }}>{S.fieldLengthLabel}</span>
            <input
              type="number"
              step={0.01}
              min={1}
              max={50}
              disabled={locked}
              value={fieldLengthM}
              style={{ ...inputStyle, width: '74px', ...monoStyle }}
              onChange={(e) => {
                const v = Number(e.target.value);
                if (Number.isFinite(v) && v > 0) {
                  setFieldLengthM(v);
                  setInterferenceReport(null);
                }
              }}
            />
          </label>
          <label style={rowStyle}>
            <span style={{ color: 'var(--text-dim)' }}>{S.fieldWidthLabel}</span>
            <input
              type="number"
              step={0.01}
              min={1}
              max={50}
              disabled={locked}
              value={fieldWidthM}
              style={{ ...inputStyle, width: '74px', ...monoStyle }}
              onChange={(e) => {
                const v = Number(e.target.value);
                if (Number.isFinite(v) && v > 0) {
                  setFieldWidthM(v);
                  setInterferenceReport(null);
                }
              }}
            />
          </label>
          <label style={rowStyle}>
            <span style={{ color: 'var(--text-dim)' }}>{S.rotationDegLabel}</span>
            <input
              type="number"
              step={15}
              min={-180}
              max={180}
              disabled={locked}
              value={rotationDeg}
              style={{ ...inputStyle, width: '64px', ...monoStyle }}
              onChange={(e) => {
                const v = Number(e.target.value);
                if (Number.isFinite(v)) {
                  setRotationDeg(v);
                  setInterferenceReport(null);
                }
              }}
            />
          </label>
        </div>
      )}

      {alignMode === 'custom' && (
        <div style={rowStyle}>
          <label style={rowStyle}>
            <span style={{ color: 'var(--text-dim)' }}>{S.offsetXLabel}</span>
            <input
              type="number"
              step={0.1}
              disabled={locked}
              value={offsetX}
              style={{ ...inputStyle, width: '74px', ...monoStyle }}
              onChange={(e) => {
                const v = Number(e.target.value);
                if (Number.isFinite(v)) {
                  setOffsetX(v);
                  setInterferenceReport(null);
                }
              }}
            />
          </label>
          <label style={rowStyle}>
            <span style={{ color: 'var(--text-dim)' }}>{S.offsetYLabel}</span>
            <input
              type="number"
              step={0.1}
              disabled={locked}
              value={offsetY}
              style={{ ...inputStyle, width: '74px', ...monoStyle }}
              onChange={(e) => {
                const v = Number(e.target.value);
                if (Number.isFinite(v)) {
                  setOffsetY(v);
                  setInterferenceReport(null);
                }
              }}
            />
          </label>
          <label style={rowStyle}>
            <span style={{ color: 'var(--text-dim)' }}>{S.rotationDegLabel}</span>
            <input
              type="number"
              step={5}
              min={-180}
              max={180}
              disabled={locked}
              value={rotationDeg}
              style={{ ...inputStyle, width: '64px', ...monoStyle }}
              onChange={(e) => {
                const v = Number(e.target.value);
                if (Number.isFinite(v)) {
                  setRotationDeg(v);
                  setInterferenceReport(null);
                }
              }}
            />
          </label>
        </div>
      )}

      {/* 结构化错误提示 */}
      {(settingsError || parseError) && (
        <div
          role="alert"
          data-testid="external-import-error"
          style={{
            background: 'var(--bad-soft)',
            border: '1px solid var(--bad-border)',
            color: 'var(--bad)',
            borderRadius: '6px',
            padding: '8px 10px',
          }}
        >
          {settingsError && <div>⚠ settings.json: {settingsError}</div>}
          {parseError && (
            <div>
              ⚠ [{parseError.code}] {parseError.message}
            </div>
          )}
        </div>
      )}

      {/* 实时识别摘要 */}
      {importedPath && (
        <div
          data-testid="external-import-summary"
          style={{
            background: 'var(--bg-elev)',
            border: '1px solid var(--border)',
            borderRadius: '6px',
            padding: '10px',
            display: 'flex',
            flexDirection: 'column',
            gap: '6px',
          }}
        >
          <div style={rowStyle}>
            <span style={pillStyle}>
              {S.formatLabel}: <strong style={monoStyle}>{importedPath.format}</strong>
              {importedPath.formatVersion ? ` (${importedPath.formatVersion})` : ''}
            </span>
            <span
              style={{
                ...pillStyle,
                borderColor:
                  importedPath.footprintSource === 'default'
                    ? 'var(--warn-border)'
                    : 'var(--ok-border)',
              }}
            >
              {S.bumperLabel}:{' '}
              <strong style={monoStyle}>
                {importedPath.footprint.lengthM.toFixed(2)}×{importedPath.footprint.widthM.toFixed(2)} m
              </strong>{' '}
              ({sourceLabel(importedPath.footprintSource)})
            </span>
            <span style={pillStyle}>
              {S.durationLabel}:{' '}
              <strong style={monoStyle}>
                {importedPath.durationS.toFixed(2)}s / {importedPath.pathLengthM.toFixed(2)}m
              </strong>
            </span>
            <span style={pillStyle}>
              {S.waypointsLabel}: <strong style={monoStyle}>{importedPath.sampleStats.outputCount}</strong>
            </span>
            <span style={pillStyle}>
              {S.eventsLabel}: <strong style={monoStyle}>{importedPath.events.length}</strong>
            </span>
          </div>

          {importedPath.companionSettings && (
            <div style={{ ...rowStyle, color: 'var(--text-dim)', fontSize: '11px' }}>
              {importedPath.companionSettings.massKg !== undefined && (
                <span>
                  {S.physicsMassLabel}: {importedPath.companionSettings.massKg.toFixed(1)} kg
                </span>
              )}
              {importedPath.companionSettings.moiKgM2 !== undefined && (
                <span>
                  {S.physicsMoiLabel}: {importedPath.companionSettings.moiKgM2.toFixed(2)} kg·m²
                </span>
              )}
              {importedPath.companionSettings.maxDriveSpeedMps !== undefined && (
                <span>
                  {S.physicsMaxDriveLabel}: {importedPath.companionSettings.maxDriveSpeedMps.toFixed(2)} m/s
                </span>
              )}
              {importedPath.companionSettings.driveWheelRadiusM !== undefined && (
                <span>
                  {S.physicsWheelRadiusLabel}: {(importedPath.companionSettings.driveWheelRadiusM * 1000).toFixed(1)} mm
                </span>
              )}
              <span>
                {S.physicsDriveLabel}: {importedPath.holonomic ? S.driveHolonomic : S.driveDifferential}
              </span>
            </div>
          )}

          {importedPath.events.length > 0 ? (
            <div style={rowStyle}>
              {importedPath.events.slice(0, 8).map((ev, idx) => (
                <span key={`${ev.name}-${idx}`} style={{ ...pillStyle, ...monoStyle }}>
                  ★ {ev.name} @ {(ev.tShowUs / 1e6).toFixed(2)}s
                </span>
              ))}
            </div>
          ) : (
            <div style={{ color: 'var(--text-faint)', fontSize: '11px' }}>{S.noEvents}</div>
          )}

          {importedPath.warnings.length > 0 && (
            <div
              style={{
                background: 'var(--warn-soft)',
                border: '1px solid var(--warn-border)',
                color: 'var(--warn)',
                borderRadius: '5px',
                padding: '6px 8px',
                fontSize: '11px',
              }}
            >
              {importedPath.warnings.map((w, i) => (
                <div key={i}>⚠ {w}</div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* 干涉预检控制栏 + 导入操作 */}
      <div style={{ ...rowStyle, justifyContent: 'space-between' }}>
        <div style={rowStyle}>
          <label style={rowStyle}>
            <span style={{ color: 'var(--text-dim)' }}>{S.marginLabel}</span>
            <input
              type="number"
              step={0.01}
              min={0}
              max={1}
              value={marginM}
              style={{ ...inputStyle, width: '68px', ...monoStyle }}
              data-testid="external-import-margin-input"
              onChange={(e) => {
                const v = Number(e.target.value);
                if (Number.isFinite(v) && v >= 0) setMarginM(v);
              }}
            />
          </label>
          <button
            type="button"
            style={btnStyle}
            data-testid="external-import-run-check"
            onClick={handleRunInterferenceCheck}
          >
            {S.runCheckBtn}
          </button>
        </div>

        <button
          type="button"
          disabled={locked || !importedPath || !onApplyImport}
          style={locked || !importedPath || !onApplyImport ? btnStyle : primaryBtnStyle}
          data-testid="external-import-apply"
          onClick={() => {
            if (importedPath && onApplyImport) onApplyImport(importedPath);
          }}
        >
          {S.applyImportBtn}
        </button>
      </div>

      {/* 多机保险杠安全裕度干涉预检报告 */}
      {interferenceReport && (
        <div
          data-testid="external-import-report"
          style={{
            background: interferenceReport.ok ? 'var(--ok-soft)' : 'var(--bad-soft)',
            border: `1px solid ${interferenceReport.ok ? 'var(--ok-border)' : 'var(--bad-border)'}`,
            borderRadius: '6px',
            padding: '10px',
            display: 'flex',
            flexDirection: 'column',
            gap: '8px',
          }}
        >
          <div style={{ ...rowStyle, justifyContent: 'space-between' }}>
            <strong style={{ color: interferenceReport.ok ? 'var(--ok)' : 'var(--bad)' }}>
              {interferenceReport.ok ? `✓ ${S.checkPass}` : `✗ ${S.checkFail}`}
            </strong>
            <span style={{ ...monoStyle, color: 'var(--text-dim)', fontSize: '11px' }}>
              {S.reportSummary(interferenceReport.marginM, interferenceReport.sampledFrames)}
              {Number.isFinite(interferenceReport.minActualClearanceM)
                ? ` · ${S.reportMinGap(interferenceReport.minActualClearanceM)}`
                : ''}
            </span>
          </div>

          {interferenceReport.pairs.length === 0 ? (
            <div style={{ color: 'var(--text-dim)' }}>{S.noPairs}</div>
          ) : (
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '11px' }}>
              <thead>
                <tr style={{ textAlign: 'start', color: 'var(--text-dim)', borderBottom: '1px solid var(--border)' }}>
                  <th style={{ padding: '4px 6px' }}>{S.pairHeader}</th>
                  <th style={{ padding: '4px 6px' }}>{S.statusHeader}</th>
                  <th style={{ padding: '4px 6px' }}>{S.minClearanceHeader}</th>
                  <th style={{ padding: '4px 6px' }}>{S.conflictTimeHeader}</th>
                  <th style={{ padding: '4px 6px' }}>{S.penetrationHeader}</th>
                </tr>
              </thead>
              <tbody>
                {interferenceReport.pairs.map((p) => (
                  <tr
                    key={`${p.robotA}-${p.robotB}`}
                    style={{ borderBottom: '1px solid var(--border)' }}
                  >
                    <td style={{ padding: '4px 6px', ...monoStyle }}>
                      #{p.robotA} ↔ #{p.robotB}
                    </td>
                    <td style={{ padding: '4px 6px', color: statusColor(p.status), fontWeight: 600 }}>
                      {statusText(p.status)}
                    </td>
                    <td style={{ padding: '4px 6px', ...monoStyle }}>
                      {p.minActualClearanceM.toFixed(3)} m @ {p.minClearanceTimeS.toFixed(2)}s
                    </td>
                    <td style={{ padding: '4px 6px', ...monoStyle }}>
                      {p.earliestConflictTimeS !== null ? `${p.earliestConflictTimeS.toFixed(2)}s` : '—'}
                    </td>
                    <td style={{ padding: '4px 6px', ...monoStyle }}>
                      {p.maxPenetrationDepthM > 0 ? `${p.maxPenetrationDepthM.toFixed(3)} m` : '0.000 m'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {interferenceReport.zoneAudits.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
              <strong style={{ fontSize: '11px', color: 'var(--text-dim)' }}>{S.zoneAuditTitle}</strong>
              <div style={rowStyle}>
                {interferenceReport.zoneAudits.map((z) => (
                  <span
                    key={z.robot}
                    style={{
                      ...pillStyle,
                      ...monoStyle,
                      borderColor: z.ok ? 'var(--ok-border)' : 'var(--bad-border)',
                      color: z.ok ? 'var(--ok)' : 'var(--bad)',
                    }}
                    title={z.firstViolationMessage ?? undefined}
                  >
                    #{z.robot}: {z.ok ? S.zoneSafe : `${S.zoneViolation} (${z.violationCount})`}
                    {Number.isFinite(z.minSafetyClearanceM)
                      ? ` · ${S.zoneGapLabel(z.minSafetyClearanceM)}`
                      : ''}
                    {z.earliestViolationTimeS !== null ? ` @ ${z.earliestViolationTimeS.toFixed(2)}s` : ''}
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

/** 供外部参考的默认保险杠外廓导出 */
export { DEFAULT_FOOTPRINT };
