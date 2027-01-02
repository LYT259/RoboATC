/**
 * ErrorBoundary —— React 错误边界：组件树崩溃时显示可恢复的错误页而非白屏。
 * 演控台的容错底线：UI 渲染 bug 不得让操作员失去对机器人的控制界面。
 *  - `ErrorBoundary`：顶层兜底错误边界；
 *  - `SectionErrorBoundary`：局部内容区错误边界——子视图崩溃仅降级局部内容区并提供重试按钮，
 *    绝不向上冒泡卸载外层急停底栏与 `Space` 全局急停监听。
 */
import { Component, type ReactNode } from 'react';
import { getCurrentStrings } from './i18n';

interface Props {
  children: ReactNode;
}

interface State {
  hasError: boolean;
  error: Error | null;
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false, error: null };

  static getDerivedStateFromError(error: Error): State {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error): void {
    console.error('[RoboATC] UI 组件崩溃:', error);
  }

  render(): ReactNode {
    if (this.state.hasError) {
      // 类组件无法用钩子——取当前语言包（语言切换后错误页不重渲,可接受;见 i18n.tsx 注释）
      const S = getCurrentStrings();
      return (
        <main className="app error-page">
          <h1>{S.ebTitle}</h1>
          <p className="error-detail">{this.state.error?.message ?? String(this.state.error)}</p>
          <p className="error-hint">
            {S.ebBody}
          </p>
          <button onClick={() => this.setState({ hasError: false, error: null })}>
            {S.ebRecover}
          </button>
        </main>
      );
    }
    return this.props.children;
  }
}

export interface SectionErrorBoundaryProps {
  children: ReactNode;
  /** 局部板块名（用于降级提示与日志定位） */
  sectionName?: string;
  /** 切页或数据重置键：变更时自动清除降级态恢复子视图 */
  resetKey?: string | number | null;
  /** 可选错误回调（便于外层诊断审计记录） */
  onError?: (error: Error, sectionName?: string) => void;
}

interface SectionErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
  prevResetKey: string | number | null | undefined;
}

/**
 * 局部板块错误边界：隔离单个工作区子视图崩溃，保持外层走带急停栏与 `Space` 监听常驻不断线。
 */
export class SectionErrorBoundary extends Component<
  SectionErrorBoundaryProps,
  SectionErrorBoundaryState
> {
  state: SectionErrorBoundaryState = {
    hasError: false,
    error: null,
    prevResetKey: this.props.resetKey,
  };

  static getDerivedStateFromError(error: Error): Partial<SectionErrorBoundaryState> {
    return { hasError: true, error };
  }

  static getDerivedStateFromProps(
    props: SectionErrorBoundaryProps,
    state: SectionErrorBoundaryState,
  ): Partial<SectionErrorBoundaryState> | null {
    if (props.resetKey !== state.prevResetKey) {
      return {
        hasError: false,
        error: null,
        prevResetKey: props.resetKey,
      };
    }
    return null;
  }

  componentDidCatch(error: Error): void {
    const label = this.props.sectionName ? ` (${this.props.sectionName})` : '';
    console.error(`[RoboATC] 子视图崩溃${label}:`, error);
    this.props.onError?.(error, this.props.sectionName);
  }

  private readonly handleRetry = (): void => {
    this.setState({ hasError: false, error: null });
  };

  render(): ReactNode {
    if (this.state.hasError) {
      const S = getCurrentStrings();
      const detail = this.state.error?.message ?? String(this.state.error);
      return (
        <section
          className="panel section-error-boundary"
          role="alert"
          data-testid="section-error-boundary"
          data-section={this.props.sectionName ?? ''}
        >
          <h2>
            {S.ebTitle}
            {this.props.sectionName ? ` · ${this.props.sectionName}` : ''}
          </h2>
          <p className="error-detail">{detail}</p>
          <p className="error-hint">{S.ebBody}</p>
          <button
            type="button"
            data-testid="section-error-retry"
            onClick={this.handleRetry}
          >
            {S.ebRecover}
          </button>
        </section>
      );
    }
    return this.props.children;
  }
}
