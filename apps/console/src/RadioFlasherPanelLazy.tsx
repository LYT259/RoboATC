/**
 * RadioFlasherPanelLazy —— 单台 Radio 一键刷写工作台按需懒加载包装层（Wave 2 · Phase A）。
 *
 * 设计目标：
 *  - 使用 `React.lazy(() => import('./RadioFlasherPanel')...)` + `Suspense` 与本地错误重试边界，
 *    将 `RadioFlasherPanel` / `useRadioFlasher` / `radioFlasher.css` 完整剥离首屏主包；
 *  - 透明透传全部 `RadioFlasherPanelProps` 并仅以 `export type` 导出类型（零静态运行时依赖）；
 *  - 骨架占位与异常回退严格复用 ADR-0022 中性灰语义 CSS token，兼容浅/深色主题与 RTL。
 */
import {
  Component,
  Suspense,
  lazy,
  useState,
  type ComponentType,
  type CSSProperties,
  type ErrorInfo,
  type ReactNode,
} from 'react';
import type { RadioFlasherPanelProps } from './RadioFlasherPanel';

export type { RadioFlasherPanelProps } from './RadioFlasherPanel';

export interface RadioFlasherPanelLazyProps extends RadioFlasherPanelProps {
  /** 可选：加载中标题文案 */
  loadingLabel?: string;
  /** 可选：加载中次级说明文案 */
  loadingHint?: string;
  /** 可选：加载失败标题文案 */
  errorLabel?: string;
  /** 可选：重试按钮文案 */
  retryLabel?: string;
  /** 可选：自定义 Suspense 加载占位 */
  fallback?: ReactNode;
}

const DEFAULT_LOADING_LABEL = '正在加载 Radio 刷写工作台…';
const DEFAULT_LOADING_HINT = '首次打开按需载入配网与固件升级模块';
const DEFAULT_ERROR_LABEL = 'Radio 刷写工作台加载失败';
const DEFAULT_RETRY_LABEL = '重试加载';

function importRadioFlasherPanel(): Promise<{ default: ComponentType<RadioFlasherPanelProps> }> {
  return import('./RadioFlasherPanel').then((mod) => ({ default: mod.RadioFlasherPanel }));
}

const DefaultLazyRadioFlasherPanel = lazy(importRadioFlasherPanel);

/** 可选预加载：悬停或即将切入刷 Radio 页前调用，幂等且失败静默返回 false */
export function preloadRadioFlasherPanel(): Promise<boolean> {
  return import('./RadioFlasherPanel').then(
    () => true,
    () => false,
  );
}

const SHELL_STYLE: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 14,
  width: '100%',
  maxWidth: 1120,
  marginInline: 'auto',
  padding: 20,
  boxSizing: 'border-box',
  borderRadius: 12,
  border: '1px solid var(--border)',
  background: 'var(--bg-panel)',
  color: 'var(--text)',
};

const HEADER_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 12,
  paddingBottom: 12,
  borderBottom: '1px solid var(--border)',
};

const TITLE_COL_STYLE: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 4,
};

const TITLE_STYLE: CSSProperties = {
  fontSize: 14,
  fontWeight: 600,
  color: 'var(--text)',
};

const HINT_STYLE: CSSProperties = {
  fontSize: 12,
  lineHeight: 1.5,
  color: 'var(--text-dim)',
};

const BADGE_STYLE: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  minWidth: 56,
  height: 26,
  paddingInline: 10,
  borderRadius: 999,
  border: '1px solid var(--border)',
  background: 'var(--bg-elev)',
  color: 'var(--text-dim)',
  fontSize: 11,
  fontWeight: 600,
  letterSpacing: '0.03em',
};

const GRID_STYLE: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
  gap: 10,
};

const SKELETON_CARD_STYLE: CSSProperties = {
  height: 68,
  borderRadius: 8,
  border: '1px solid var(--border)',
  background: 'var(--bg-elev)',
};

const SKELETON_BODY_STYLE: CSSProperties = {
  height: 180,
  borderRadius: 8,
  border: '1px solid var(--border)',
  background: 'var(--bg)',
};

const ERROR_WRAP_STYLE: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 8,
  minHeight: 240,
  padding: 24,
  borderRadius: 12,
  border: '1px solid var(--bad-border)',
  background: 'var(--bg-panel)',
  color: 'var(--text)',
  textAlign: 'center',
};

const RETRY_BTN_STYLE: CSSProperties = {
  marginTop: 4,
  minHeight: 30,
  padding: '4px 12px',
  borderRadius: 6,
  border: '1px solid var(--border-strong)',
  background: 'var(--bg-elev)',
  color: 'var(--text)',
  fontSize: 12,
  cursor: 'pointer',
};

export function RadioFlasherLoadingFallback({
  label = DEFAULT_LOADING_LABEL,
  hint = DEFAULT_LOADING_HINT,
}: {
  label?: string;
  hint?: string;
}): JSX.Element {
  return (
    <section
      className="rf-lazy-fallback"
      data-testid="rf-lazy-fallback"
      role="status"
      aria-live="polite"
      aria-busy="true"
      style={SHELL_STYLE}
    >
      <div style={HEADER_STYLE}>
        <div style={TITLE_COL_STYLE}>
          <span style={TITLE_STYLE}>{label}</span>
          {hint && <span style={HINT_STYLE}>{hint}</span>}
        </div>
        <span aria-hidden="true" style={BADGE_STYLE}>RADIO</span>
      </div>
      <div aria-hidden="true" style={GRID_STYLE}>
        <div style={SKELETON_CARD_STYLE} />
        <div style={SKELETON_CARD_STYLE} />
        <div style={SKELETON_CARD_STYLE} />
      </div>
      <div aria-hidden="true" style={SKELETON_BODY_STYLE} />
    </section>
  );
}

interface BoundaryProps {
  errorLabel: string;
  retryLabel: string;
  onRetry: () => void;
  children: ReactNode;
}

interface BoundaryState {
  errorMessage: string | null;
}

class RadioFlasherLazyBoundary extends Component<BoundaryProps, BoundaryState> {
  state: BoundaryState = { errorMessage: null };

  static getDerivedStateFromError(error: unknown): BoundaryState {
    const msg = error instanceof Error ? error.message : String(error);
    return { errorMessage: msg || DEFAULT_ERROR_LABEL };
  }

  componentDidCatch(_error: unknown, _info: ErrorInfo): void {
    // 降级卡片已呈现并支持重试，避免影响主控其他视图
  }

  private handleRetry = (): void => {
    this.setState({ errorMessage: null });
    this.props.onRetry();
  };

  render(): ReactNode {
    if (this.state.errorMessage !== null) {
      return (
        <section
          className="rf-lazy-error"
          data-testid="rf-lazy-error"
          role="alert"
          style={ERROR_WRAP_STYLE}
        >
          <span style={{ ...TITLE_STYLE, color: 'var(--bad)' }}>{this.props.errorLabel}</span>
          <span style={HINT_STYLE}>{this.state.errorMessage}</span>
          <button type="button" style={RETRY_BTN_STYLE} onClick={this.handleRetry}>
            {this.props.retryLabel}
          </button>
        </section>
      );
    }
    return this.props.children;
  }
}

export function RadioFlasherPanelLazy({
  loadingLabel = DEFAULT_LOADING_LABEL,
  loadingHint = DEFAULT_LOADING_HINT,
  errorLabel = DEFAULT_ERROR_LABEL,
  retryLabel = DEFAULT_RETRY_LABEL,
  fallback,
  ...panelProps
}: RadioFlasherPanelLazyProps): JSX.Element {
  const [lazyState, setLazyState] = useState<{
    attempt: number;
    Comp: ComponentType<RadioFlasherPanelProps>;
  }>(() => ({
    attempt: 0,
    Comp: DefaultLazyRadioFlasherPanel,
  }));

  const handleRetry = (): void => {
    setLazyState((prev) => ({
      attempt: prev.attempt + 1,
      Comp: lazy(importRadioFlasherPanel),
    }));
  };

  const ActiveRadioFlasherPanel = lazyState.Comp;
  const resolvedFallback = fallback ?? (
    <RadioFlasherLoadingFallback label={loadingLabel} hint={loadingHint} />
  );

  return (
    <RadioFlasherLazyBoundary
      key={lazyState.attempt}
      errorLabel={errorLabel}
      retryLabel={retryLabel}
      onRetry={handleRetry}
    >
      <Suspense fallback={resolvedFallback}>
        <ActiveRadioFlasherPanel {...panelProps} />
      </Suspense>
    </RadioFlasherLazyBoundary>
  );
}
