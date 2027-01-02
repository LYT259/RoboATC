/**
 * PreferencesLazy —— 偏好设置分类窗口按需懒加载包装层（Wave 2 · Phase A）。
 *
 * 设计目标：
 *  - 使用 `React.lazy(() => import('./Preferences')...)` + `Suspense` 与本地错误重试边界，
 *    在受控关闭态（`open === false`）且尚未打开过前完全不挂载真实组件，避免首屏加载
 *    `Preferences`、`preferences-strings`、`AiProviderSettings`、`FieldMapDialog` 与 `preferences.css`；
 *  - 首次打开加载完成后保持轻量常驻（关闭时仅切 `open={false}`），确保后续 `⌘,` 与侧栏按钮秒开
 *    并完整保留原有焦点恢复与键盘无障碍行为；
 *  - 骨架占位与异常回退严格复用 ADR-0022 中性灰语义 CSS token，兼容浅/深色主题与 RTL，
 *    且不冒用 `.settings-window` 类名，确保测试与键盘焦点仅绑定真实弹窗。
 */
import {
  Component,
  Suspense,
  lazy,
  useEffect,
  useState,
  type ComponentProps,
  type ComponentType,
  type CSSProperties,
  type ErrorInfo,
  type ReactNode,
} from 'react';
import type { Preferences as PreferencesComponent } from './Preferences';

export type PreferencesProps = ComponentProps<typeof PreferencesComponent>;

export interface PreferencesLazyProps extends PreferencesProps {
  /** 可选：加载中标题文案 */
  loadingLabel?: string;
  /** 可选：加载失败标题文案 */
  errorLabel?: string;
  /** 可选：重试按钮文案 */
  retryLabel?: string;
  /** 可选：自定义 Suspense 加载占位 */
  fallback?: ReactNode;
}

const DEFAULT_LOADING_LABEL = '正在加载偏好设置…';
const DEFAULT_ERROR_LABEL = '偏好设置加载失败';
const DEFAULT_RETRY_LABEL = '重试加载';

function importPreferencesComponent(): Promise<{ default: ComponentType<PreferencesProps> }> {
  return import('./Preferences').then((mod) => ({ default: mod.Preferences }));
}

const DefaultLazyPreferences = lazy(importPreferencesComponent);

/** 可选预加载：悬停或即将打开偏好设置前调用，幂等且失败静默返回 false */
export function preloadPreferences(): Promise<boolean> {
  return import('./Preferences').then(
    () => true,
    () => false,
  );
}

const OVERLAY_STYLE: CSSProperties = {
  position: 'fixed',
  inset: 0,
  zIndex: 1000,
  display: 'grid',
  placeItems: 'center',
  padding: 24,
  background: 'var(--overlay)',
};

const WINDOW_STYLE: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  width: 'min(780px, 100%)',
  height: 'min(570px, 90dvh)',
  minHeight: 280,
  overflow: 'hidden',
  color: 'var(--text)',
  background: 'var(--bg)',
  border: '1px solid var(--border-strong)',
  borderRadius: 14,
  boxShadow: '0 20px 64px var(--shadow)',
  fontSize: 13,
};

const TITLEBAR_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  minHeight: 58,
  paddingBlock: 12,
  paddingInline: 22,
  borderBottom: '1px solid var(--border)',
  background: 'var(--bg-panel)',
  fontSize: 15,
  fontWeight: 600,
  color: 'var(--text)',
};

const BODY_STYLE: CSSProperties = {
  display: 'flex',
  flex: 1,
  minHeight: 0,
};

const SIDEBAR_STYLE: CSSProperties = {
  flex: '0 0 178px',
  display: 'flex',
  flexDirection: 'column',
  gap: 8,
  padding: '16px 10px',
  background: 'var(--bg-panel)',
  borderInlineEnd: '1px solid var(--border)',
};

const NAV_BAR_STYLE: CSSProperties = {
  height: 36,
  borderRadius: 7,
  background: 'var(--bg-elev)',
  border: '1px solid var(--border)',
};

const CONTENT_STYLE: CSSProperties = {
  flex: 1,
  minWidth: 0,
  display: 'flex',
  flexDirection: 'column',
  gap: 14,
  padding: 28,
};

const GROUP_STYLE: CSSProperties = {
  height: 88,
  borderRadius: 10,
  border: '1px solid var(--border)',
  background: 'var(--bg-panel)',
};

const ERROR_CARD_STYLE: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  gap: 10,
  width: 'min(420px, 100%)',
  padding: '22px 24px',
  borderRadius: 12,
  border: '1px solid var(--bad-border)',
  background: 'var(--bg-panel)',
  color: 'var(--text)',
  boxShadow: '0 20px 64px var(--shadow)',
  textAlign: 'center',
};

const HINT_STYLE: CSSProperties = {
  fontSize: 12,
  lineHeight: 1.5,
  color: 'var(--text-dim)',
};

const RETRY_BTN_STYLE: CSSProperties = {
  minHeight: 30,
  padding: '4px 12px',
  borderRadius: 6,
  border: '1px solid var(--border-strong)',
  background: 'var(--bg-elev)',
  color: 'var(--text)',
  fontSize: 12,
  cursor: 'pointer',
};

export function PreferencesLoadingFallback({
  label = DEFAULT_LOADING_LABEL,
  onClose,
}: {
  label?: string;
  onClose?: () => void;
}): JSX.Element {
  return (
    <div
      className="prefs-lazy-fallback"
      data-testid="prefs-lazy-fallback"
      role="status"
      aria-live="polite"
      aria-busy="true"
      style={OVERLAY_STYLE}
      onClick={onClose}
    >
      <div style={WINDOW_STYLE} onClick={(e) => e.stopPropagation()}>
        <div style={TITLEBAR_STYLE}>
          <span>{label}</span>
        </div>
        <div aria-hidden="true" style={BODY_STYLE}>
          <div style={SIDEBAR_STYLE}>
            <div style={NAV_BAR_STYLE} />
            <div style={NAV_BAR_STYLE} />
            <div style={NAV_BAR_STYLE} />
          </div>
          <div style={CONTENT_STYLE}>
            <div style={GROUP_STYLE} />
            <div style={GROUP_STYLE} />
          </div>
        </div>
      </div>
    </div>
  );
}

interface BoundaryProps {
  open: boolean | undefined;
  errorLabel: string;
  retryLabel: string;
  onClose?: () => void;
  onRetry: () => void;
  children: ReactNode;
}

interface BoundaryState {
  errorMessage: string | null;
}

class PreferencesLazyBoundary extends Component<BoundaryProps, BoundaryState> {
  state: BoundaryState = { errorMessage: null };

  static getDerivedStateFromError(error: unknown): BoundaryState {
    const msg = error instanceof Error ? error.message : String(error);
    return { errorMessage: msg || DEFAULT_ERROR_LABEL };
  }

  componentDidCatch(_error: unknown, _info: ErrorInfo): void {
    // 错误已呈现并允许重试或关闭，不触发全局崩溃
  }

  private handleRetry = (): void => {
    this.setState({ errorMessage: null });
    this.props.onRetry();
  };

  render(): ReactNode {
    if (this.state.errorMessage !== null) {
      if (this.props.open === false) return null;
      return (
        <div
          className="prefs-lazy-error"
          data-testid="prefs-lazy-error"
          role="alert"
          style={OVERLAY_STYLE}
          onClick={this.props.onClose}
        >
          <div style={ERROR_CARD_STYLE} onClick={(e) => e.stopPropagation()}>
            <span style={{ fontSize: 14, fontWeight: 600, color: 'var(--bad)' }}>{this.props.errorLabel}</span>
            <span style={HINT_STYLE}>{this.state.errorMessage}</span>
            <button type="button" style={RETRY_BTN_STYLE} onClick={this.handleRetry}>
              {this.props.retryLabel}
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

export function PreferencesLazy({
  loadingLabel = DEFAULT_LOADING_LABEL,
  errorLabel = DEFAULT_ERROR_LABEL,
  retryLabel = DEFAULT_RETRY_LABEL,
  fallback,
  ...prefsProps
}: PreferencesLazyProps): JSX.Element | null {
  const [activated, setActivated] = useState<boolean>(() => prefsProps.open !== false);
  const [lazyState, setLazyState] = useState<{
    attempt: number;
    Comp: ComponentType<PreferencesProps>;
  }>(() => ({
    attempt: 0,
    Comp: DefaultLazyPreferences,
  }));

  useEffect(() => {
    if (prefsProps.open !== false && !activated) {
      setActivated(true);
    }
  }, [prefsProps.open, activated]);

  // 尚未打开过且当前关闭：绝不触发动态 chunk 拉取
  if (!activated && prefsProps.open === false) {
    return null;
  }

  const handleRetry = (): void => {
    setLazyState((prev) => ({
      attempt: prev.attempt + 1,
      Comp: lazy(importPreferencesComponent),
    }));
  };

  const ActivePreferences = lazyState.Comp;
  const resolvedFallback =
    prefsProps.open === false
      ? null
      : (fallback ?? <PreferencesLoadingFallback label={loadingLabel} onClose={prefsProps.onClose} />);

  return (
    <PreferencesLazyBoundary
      key={lazyState.attempt}
      open={prefsProps.open}
      errorLabel={errorLabel}
      retryLabel={retryLabel}
      onClose={prefsProps.onClose}
      onRetry={handleRetry}
    >
      <Suspense fallback={resolvedFallback}>
        <ActivePreferences {...prefsProps} />
      </Suspense>
    </PreferencesLazyBoundary>
  );
}
