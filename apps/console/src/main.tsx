import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { ErrorBoundary } from './ErrorBoundary';
import { I18nProvider, useI18n } from './i18n';
import { hydrateTauriStore } from './appStorage';
import { isTauriShell } from './useBackends';
import { initTheme } from './themePref';
import { initIconPref } from './iconPref';
import {
  StageVideoWindow,
  isStageVideoWindowMode,
  stageVideoStringsFromI18n,
} from './StageVideoWindow';
import './styles.css';
import './workspace.css';

function StageVideoEntry(): JSX.Element {
  const { S } = useI18n();
  return <StageVideoWindow strings={stageVideoStringsFromI18n(S)} />;
}

// ?stageVideo=1 独立舞台 LED 大屏输出窗：纯净纯黑全屏渲染，绝不挂载 App / 绝不拉起 sidecar
const stageVideoMode = isStageVideoWindowMode();

// Tauri 壳内先水合偏好（plugin-store → localStorage）再挂 React——
// 语言/场地首帧即正确,消费方保持同步读零改动;浏览器环境为 no-op 直挂
// tauri-shell 类：overlay 标题栏模式下 header 为红绿灯让位并充当拖拽区
// 主题：渲染前先应用(§10.4-9 三态,免闪变),并持续跟随系统深浅
if (!stageVideoMode) {
  document.documentElement.classList.toggle('tauri-shell', isTauriShell());
  initTheme();
  // 应用图标 Dock 磁贴:三态偏好(跟随系统/固定浅/深),渲染前先推一次,
  // 之后持续跟随——与主题同一时机初始化
  initIconPref();
}
void hydrateTauriStore().finally(() => {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <ErrorBoundary>
        <I18nProvider>
          {stageVideoMode ? <StageVideoEntry /> : <App />}
        </I18nProvider>
      </ErrorBoundary>
    </StrictMode>,
  );
});
