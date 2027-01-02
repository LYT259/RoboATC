/**
 * ExternalImportPanelLazy —— §10.9 外部路径与 settings.json 伴读导入面板按需懒加载包装层（Wave 2 · Phase B）。
 *
 * 将 `ExternalImportPanel.tsx`（及 `externalImport.ts` 解析器）完整剥离首屏主包，
 * 在懒块内部从 `Strings` 派生多语词表，严格复用 ADR-0022 中性灰语义 token，零 `#hex/rgb/hsl`。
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
import type {
  ImportedExternalPath,
  RobotFootprint,
  Show,
  StageConfig,
  StageZoneConfig,
} from '@roboatc/field-model';
import type { Strings } from './ui-strings';

export interface ExternalImportPanelLazyProps {
  S: Strings;
  show: Show;
  availableTeams: number[];
  footprintsByRobot?: ReadonlyMap<number, RobotFootprint>;
  stage?: StageConfig;
  stageZones?: StageZoneConfig;
  locked?: boolean;
  onApplyImport: (imported: ImportedExternalPath) => void;
}

const LazyInner = lazy(() =>
  import('./ExternalImportPanel').then((mod) => {
    const Inner: ComponentType<ExternalImportPanelLazyProps> = ({
      S,
      ...rest
    }) => {
      const strings = mod.externalImportStringsFromI18n(S);
      return <mod.ExternalImportPanel {...rest} strings={strings} />;
    };
    return { default: Inner };
  }),
);

export function preloadExternalImportPanel(): Promise<boolean> {
  return import('./ExternalImportPanel').then(
    () => true,
    () => false,
  );
}

const FALLBACK_STYLE: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 8,
  padding: 14,
  borderRadius: 10,
  border: '1px solid var(--border)',
  background: 'var(--bg-elev)',
  color: 'var(--text-dim)',
  fontSize: 12,
};

const BAR_STYLE: CSSProperties = {
  height: 28,
  borderRadius: 6,
  border: '1px solid var(--border)',
  background: 'var(--bg)',
};

const RETRY_BTN_STYLE: CSSProperties = {
  alignSelf: 'flex-start',
  minHeight: 28,
  paddingBlock: 4,
  paddingInline: 10,
  borderRadius: 6,
  border: '1px solid var(--border-strong)',
  background: 'var(--bg-elev)',
  color: 'var(--text)',
  fontSize: 12,
  cursor: 'pointer',
};

interface BoundaryProps {
  errorLabel: string;
  retryLabel: string;
  onRetry: () => void;
  children: ReactNode;
}

interface BoundaryState {
  errorMessage: string | null;
}

class ExternalImportBoundary extends Component<BoundaryProps, BoundaryState> {
  state: BoundaryState = { errorMessage: null };

  static getDerivedStateFromError(error: unknown): BoundaryState {
    const msg = error instanceof Error ? error.message : String(error);
    return { errorMessage: msg || 'Load failed' };
  }

  componentDidCatch(_error: unknown, _info: ErrorInfo): void {
    // 局部降级并支持重试，不扩散影响编排画布
  }

  private readonly handleRetry = (): void => {
    this.setState({ errorMessage: null });
    this.props.onRetry();
  };

  render(): ReactNode {
    if (this.state.errorMessage !== null) {
      return (
        <section
          className="ex-lazy-error"
          role="alert"
          style={{ ...FALLBACK_STYLE, borderColor: 'var(--bad-border)' }}
        >
          <span style={{ color: 'var(--bad)', fontWeight: 600 }}>{this.props.errorLabel}</span>
          <span>{this.state.errorMessage}</span>
          <button type="button" style={RETRY_BTN_STYLE} onClick={this.handleRetry}>
            {this.props.retryLabel}
          </button>
        </section>
      );
    }
    return this.props.children;
  }
}

export function ExternalImportPanelLazy(props: ExternalImportPanelLazyProps): JSX.Element {
  const [attempt, setAttempt] = useState(0);
  const { S } = props;
  return (
    <ExternalImportBoundary
      key={attempt}
      errorLabel={S.exTitle}
      retryLabel={S.ebRecover}
      onRetry={() => setAttempt((a) => a + 1)}
    >
      <Suspense
        fallback={(
          <section
            className="ex-lazy-fallback"
            role="status"
            aria-busy="true"
            style={FALLBACK_STYLE}
          >
            <span>{S.exTitle}…</span>
            <div aria-hidden="true" style={BAR_STYLE} />
          </section>
        )}
      >
        <LazyInner {...props} />
      </Suspense>
    </ExternalImportBoundary>
  );
}
