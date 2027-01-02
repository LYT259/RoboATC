/**
 * appSections —— `App.tsx` 六板块视图切片与辅助 Hook 统一导出入口（Wave 2 · Phase B）。
 * 注意：`EditorWorkspaceSection` 与 `EditorInspectorSection` 仅导出类型，组件本体由 `App.tsx`
 * 通过 `React.lazy` 按需加载，避免首屏入口包吞入路径编辑器与音视频面板代码。
 */
export {
  ProjectSetupSection,
  type ProjectSetupSectionProps,
} from './ProjectSetupSection';
export type {
  EditorInspectorSectionProps,
  InspectorTab,
  PathExportFormat,
} from './EditorInspectorSection';
export type {
  EditorWorkspaceSectionProps,
  PreviewGhost,
  PreviewState,
} from './EditorWorkspaceSection';
export {
  PreflightChecksSection,
  type PreflightChecksSectionProps,
} from './PreflightChecksSection';
export {
  LinkQualityDiagSlot,
  TopicBrowserDiagSlot,
  type LinkQualityDiagSlotProps,
  type TopicBrowserDiagSlotProps,
} from './DiagnosticsSlotsSection';
export {
  PerformStageSection,
  type PerformStageSectionProps,
  type PerformViewMode,
  type PerformRuntimeStatus,
} from './PerformStageSection';
export {
  RobotsFleetSection,
  dsStateText,
  type RobotsFleetSectionProps,
  type RobotsSubTab,
} from './RobotsFleetSection';
export {
  SessionTransportBar,
  type SessionTransportBarProps,
  type UpdateSessionBadge,
} from './SessionTransportBar';
export {
  WorkspaceModalsSection,
  AppOverlaysSection,
  type WorkspaceModalsSectionProps,
  type AppOverlaysSectionProps,
  type AppAiContext,
} from './AppModalsSection';
export {
  RecordingsOverviewSection,
  ReplayBarSection,
  ReplayTransportControls,
  type RecordingsOverviewSectionProps,
  type ReplayBarSectionProps,
  type ReplayTransportControlsProps,
} from './ReplayViewSection';
export {
  downloadBlob,
  timestampForFilename,
  downloadJsonl,
  downloadCsv,
  downloadShowReport,
  downloadWpilog,
} from './exportHelpers';
export {
  useRobotFootprints,
  type RobotFootprintsApi,
} from './useRobotFootprints';
export {
  useDispatchEstopAudit,
  type UseDispatchEstopAuditOptions,
} from './useDispatchEstopAudit';
export {
  useDiagnosticsFeed,
  type DiagnosticsFeedApi,
  type DiagnosticsSnapshot,
} from './useDiagnosticsFeed';
export {
  useStage3DViewData,
  type UseStage3DViewDataOptions,
  type Stage3DViewData,
} from './useStage3DViewData';
export {
  usePreflightGate,
  type UsePreflightGateOptions,
  type PreflightGateState,
} from './usePreflightGate';
export {
  useAppTauriBindings,
  type UseAppTauriBindingsOptions,
  type AppTauriBindingsState,
} from './useAppTauriBindings';
export {
  buildAppAiContext,
  type BuildAppAiContextParams,
} from './buildAppAiContext';
