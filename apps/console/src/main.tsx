import { lazy, StrictMode, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { ErrorBoundary } from './ErrorBoundary';
import { I18nProvider, useI18n } from './i18n';
import { hydrateTauriStore } from './appStorage';
import { isTauriShell } from './useBackends';
import { applyTheme, initTheme } from './themePref';
import { initIconPref } from './iconPref';
import { migrateLegacyUpdateChannel } from './updateChannel';
import './styles.css';
import './workspace.css';

// ?stageVideo=1 独立舞台 LED 大屏输出窗：仅在参数命中时动态加载 StageVideoWindow（瘦身主入口 ~25 kB）
const StageVideoEntryLazy = lazy(() =>
  import('./StageVideoWindow').then((m) => ({
    default: function StageVideoEntry(): JSX.Element {
      const { S } = useI18n();
      return <m.StageVideoWindow strings={m.stageVideoStringsFromI18n(S)} />;
    },
  })),
);

function detectStageVideoWindowMode(): boolean {
  if (typeof window === 'undefined') return false;
  const sp = new URLSearchParams(window.location.search);
  return sp.get('stageVideo') === '1' || sp.get('stageVideo') === 'true';
}

// ?stageVideo=1 独立舞台 LED 大屏输出窗：纯净纯黑全屏渲染，绝不挂载 App / 绝不拉起 sidecar
const stageVideoMode = detectStageVideoWindowMode();

// Tauri 壳内先水合偏好（plugin-store → localStorage）再同步主题/图标并挂 React——
// 消除水合竞态（水合前先预涂主题防闪变，水合后再以 plugin-store 真值初始化主题与 Dock 图标）
if (!stageVideoMode) {
  document.documentElement.classList.toggle('tauri-shell', isTauriShell());
  applyTheme();
}
void hydrateTauriStore().finally(() => {
  if (!stageVideoMode) {
    migrateLegacyUpdateChannel();
    initTheme();
    initIconPref();
  }
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <ErrorBoundary>
        <I18nProvider>
          {stageVideoMode ? (
            <Suspense fallback={<div style={{ position: 'fixed', inset: 0, background: 'black' }} />}>
              <StageVideoEntryLazy />
            </Suspense>
          ) : (
            <App />
          )}
        </I18nProvider>
      </ErrorBoundary>
    </StrictMode>,
  );
});
