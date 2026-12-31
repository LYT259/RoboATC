/**
 * appSections —— `App.tsx` 视图切片统一导出入口（路线 4 · Wave 1）。
 *
 * Wave 2 瘦身 `App.tsx` 时直接从本入口导入，并经预留的 slot props 零冲突挂载路线 1/2/3 面板。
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
  PreflightChecksSection,
  type PreflightChecksSectionProps,
} from './PreflightChecksSection';
export {
  RecordingsOverviewSection,
  ReplayBarSection,
  ReplayTransportControls,
  type RecordingsOverviewSectionProps,
  type ReplayBarSectionProps,
  type ReplayTransportControlsProps,
} from './ReplayViewSection';
