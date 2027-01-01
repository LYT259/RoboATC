/**
 * appSections —— `App.tsx` 视图切片与辅助 Hook 统一导出入口（路线 4 · Wave 1 + 第二轮深度瘦身）。
 *
 * `App.tsx` 从本入口导入各高内聚视图切片，并通过清晰预留的 slot props
 * （`hotReloadSlot` / `rioLogPullSlot` / `afterOverviewSlot` / `oscOutputSlot` / `mediaSyncSlot` 等）
 * 供各并行路线零冲突懒挂载。
 */
export {
  ProjectSetupSection,
  type ProjectSetupSectionProps,
} from './ProjectSetupSection';
export {
  EditorInspectorSection,
  type EditorInspectorSectionProps,
  type PathExportFormat,
} from './EditorInspectorSection';
export {
  EditorWorkspaceSection,
  type EditorWorkspaceSectionProps,
  type PreviewGhost,
  type PreviewState,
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
} from './PerformStageSection';
export {
  RobotsFleetSection,
  dsStateText,
  type RobotsFleetSectionProps,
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
