/**
 * Stage3DLazy —— 3D 全场监控视图按需懒加载包装层（路线 4 · Wave 1）。
 *
 * 设计目标：
 *  - 使用 `React.lazy(() => import('./Stage3D')...)` + `Suspense` 与本地错误重试边界包装 `Stage3D`，
 *    不修改 `Stage3D.tsx` 本身，也不引入任何顶层静态运行时依赖，确保 Three.js / R3F / `Stage3D`
 *    在主控切换到本包装后能完整拆离首屏主 chunk；
 *  - 透明透传全部 `Stage3DProps` 并原样导出类型（纯 `export type`，编译期擦除、零运行时开销）；
 *  - 加载占位与异常回退严格复用项目浅/深中性灰 CSS token（ADR-0022），绝不写死刺眼深蓝底色值。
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
import type { Stage3DProps } from './Stage3D';

export type {
  CameraPreset,
  Robot3DData,
  Robot3DStatusHaloKind,
  Robot3DStatusLike,
  Stage3DConflictInput,
  Stage3DPerimeterOverlayInput,
  Stage3DProps,
} from './Stage3D';

export interface Stage3DLazyProps extends Stage3DProps {
  /** 可选：加载中提示文案（默认中文，Wave 2 可直接接入 i18n 文案键） */
  loadingLabel?: string;
  /** 可选：加载中次级提示文案 */
  loadingHint?: string;
  /** 可选：3D 视图加载失败提示文案 */
  errorLabel?: string;
  /** 可选：加载失败重试按钮文案 */
  retryLabel?: string;
  /** 可选：自定义 Suspense 加载占位（覆盖默认中性灰占位） */
  fallback?: ReactNode;
}

const DEFAULT_LOADING_LABEL = '正在加载 3D 舞台视图…';
const DEFAULT_LOADING_HINT = '首次打开按需载入 3D 渲染引擎，2D / 雷达视图不受影响';
const DEFAULT_ERROR_LABEL = '3D 舞台视图加载失败';
const DEFAULT_RETRY_LABEL = '重试加载';

function importStage3DComponent(): Promise<{ default: ComponentType<Stage3DProps> }> {
  return import('./Stage3D').then((mod) => ({ default: mod.Stage3D }));
}

const DefaultLazyStage3D = lazy(importStage3DComponent);

/** 可选预加载：悬停或即将切入 3D 视图前调用，幂等且失败静默返回 false（绝不抛未捕获拒绝） */
export function preloadStage3D(): Promise<boolean> {
  return import('./Stage3D').then(
    () => true,
    () => false,
  );
}

const WRAP_STYLE: CSSProperties = {
  flex: '1 1 auto',
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  justifyContent: 'center',
  position: 'relative',
  width: '100%',
  minHeight: 'max(260px, calc(100vh - 240px))',
  height: 'max(260px, calc(100vh - 240px))',
  padding: 24,
  boxSizing: 'border-box',
  background: 'var(--bg)',
  color: 'var(--text-dim)',
  overflow: 'hidden',
};

const CARD_STYLE: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  gap: 8,
  maxWidth: 360,
  padding: '18px 22px',
  borderRadius: 10,
  border: '1px solid var(--border)',
  background: 'var(--bg-panel)',
  color: 'var(--text)',
  textAlign: 'center',
};

const BADGE_STYLE: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  width: 34,
  height: 34,
  borderRadius: 8,
  border: '1px solid var(--border)',
  background: 'var(--bg-elev)',
  color: 'var(--text-dim)',
  fontSize: 12,
  fontWeight: 600,
  letterSpacing: '0.04em',
};

const TITLE_STYLE: CSSProperties = {
  fontSize: 13,
  fontWeight: 600,
  color: 'var(--text)',
};

const HINT_STYLE: CSSProperties = {
  fontSize: 12,
  lineHeight: 1.5,
  color: 'var(--text-dim)',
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

export function Stage3DLoadingFallback({
  dark = true,
  label = DEFAULT_LOADING_LABEL,
  hint = DEFAULT_LOADING_HINT,
}: {
  dark?: boolean;
  label?: string;
  hint?: string;
}): JSX.Element {
  return (
    <div
      className="stage3d-lazy-fallback"
      data-testid="stage3d-lazy-fallback"
      data-theme-mode={dark ? 'dark' : 'light'}
      role="status"
      aria-live="polite"
      aria-busy="true"
      style={WRAP_STYLE}
    >
      <div style={CARD_STYLE}>
        <span aria-hidden="true" style={BADGE_STYLE}>3D</span>
        <span style={TITLE_STYLE}>{label}</span>
        {hint && <span style={HINT_STYLE}>{hint}</span>}
      </div>
    </div>
  );
}

interface BoundaryProps {
  dark: boolean;
  errorLabel: string;
  retryLabel: string;
  onRetry: () => void;
  children: ReactNode;
}

interface BoundaryState {
  errorMessage: string | null;
}

class Stage3DLazyBoundary extends Component<BoundaryProps, BoundaryState> {
  state: BoundaryState = { errorMessage: null };

  static getDerivedStateFromError(error: unknown): BoundaryState {
    const msg = error instanceof Error ? error.message : String(error);
    return { errorMessage: msg || DEFAULT_ERROR_LABEL };
  }

  componentDidCatch(_error: unknown, _info: ErrorInfo): void {
    // 错误已由降级卡片显式呈现给用户并提供重试，不吞掉也不触发全局崩溃
  }

  private handleRetry = (): void => {
    this.setState({ errorMessage: null });
    this.props.onRetry();
  };

  render(): ReactNode {
    if (this.state.errorMessage !== null) {
      return (
        <div
          className="stage3d-lazy-error"
          data-testid="stage3d-lazy-error"
          data-theme-mode={this.props.dark ? 'dark' : 'light'}
          role="alert"
          style={WRAP_STYLE}
        >
          <div style={{ ...CARD_STYLE, borderColor: 'var(--bad-border)' }}>
            <span style={{ ...TITLE_STYLE, color: 'var(--bad)' }}>{this.props.errorLabel}</span>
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

export function Stage3DLazy({
  loadingLabel = DEFAULT_LOADING_LABEL,
  loadingHint = DEFAULT_LOADING_HINT,
  errorLabel = DEFAULT_ERROR_LABEL,
  retryLabel = DEFAULT_RETRY_LABEL,
  fallback,
  ...stage3dProps
}: Stage3DLazyProps): JSX.Element {
  const [lazyState, setLazyState] = useState<{
    attempt: number;
    Comp: ComponentType<Stage3DProps>;
  }>(() => ({
    attempt: 0,
    Comp: DefaultLazyStage3D,
  }));

  const handleRetry = (): void => {
    setLazyState((prev) => ({
      attempt: prev.attempt + 1,
      Comp: lazy(importStage3DComponent),
    }));
  };

  const ActiveStage3D = lazyState.Comp;
  const resolvedFallback = fallback ?? (
    <Stage3DLoadingFallback
      dark={stage3dProps.dark}
      label={loadingLabel}
      hint={loadingHint}
    />
  );

  return (
    <Stage3DLazyBoundary
      key={lazyState.attempt}
      dark={stage3dProps.dark ?? true}
      errorLabel={errorLabel}
      retryLabel={retryLabel}
      onRetry={handleRetry}
    >
      <Suspense fallback={resolvedFallback}>
        <ActiveStage3D {...stage3dProps} />
      </Suspense>
    </Stage3DLazyBoundary>
  );
}
