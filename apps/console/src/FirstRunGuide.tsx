/**
 * FirstRunGuide —— 首启向导（§7.3 权限引导 + §8.7 覆盖范围"首启向导"）。
 * 首次启动展示一次（经 persistedSet 双写持久化标记）;语言/本地网络权限/后端/预检四条要点。
 */
import { useI18n } from './i18n';
import { persistedSet } from './appStorage';

const FLAG = 'roboatc.firstrun.v1';

export function shouldShowFirstRun(): boolean {
  try {
    return localStorage.getItem(FLAG) !== 'done';
  } catch {
    return false;
  }
}

const iconWrapStyle: React.CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  verticalAlign: '-2px',
  color: 'var(--text-dim)',
};

function GuideIcon({ kind }: { kind: 'lang' | 'network' | 'fleet' | 'preflight' }): JSX.Element {
  return (
    <b style={iconWrapStyle} aria-hidden="true">
      <svg
        width="15"
        height="15"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {kind === 'lang' && (
          <>
            <circle cx="8" cy="8" r="6" />
            <ellipse cx="8" cy="8" rx="2.8" ry="6" />
            <line x1="2.3" y1="8" x2="13.7" y2="8" />
          </>
        )}
        {kind === 'network' && (
          <>
            <path d="M8 2.2 13 4.3v3.5c0 3-2.1 5.1-5 6-2.9-.9-5-3-5-6V4.3L8 2.2Z" />
            <path d="M6.2 8.2 7.5 9.5 10 6.8" />
          </>
        )}
        {kind === 'fleet' && (
          <>
            <rect x="3" y="4.5" width="10" height="7" rx="1.6" />
            <line x1="8" y1="2.2" x2="8" y2="4.5" />
            <circle cx="6" cy="8" r="0.9" fill="currentColor" stroke="none" />
            <circle cx="10" cy="8" r="0.9" fill="currentColor" stroke="none" />
            <line x1="5.2" y1="13.5" x2="10.8" y2="13.5" />
          </>
        )}
        {kind === 'preflight' && (
          <>
            <circle cx="8" cy="8" r="6" />
            <path d="M5.4 8.2 7.2 10 10.8 6.2" />
          </>
        )}
      </svg>
    </b>
  );
}

export function FirstRunGuide({ onClose }: { onClose: () => void }): JSX.Element {
  const { S } = useI18n();
  const close = (): void => {
    persistedSet(FLAG, 'done');
    onClose();
  };
  return (
    <div className="prefs-overlay">
      <div className="prefs-card firstrun-card" role="dialog" aria-modal="true" aria-label={S.frTitle}>
        <h2>{S.frTitle}</h2>
        <ul className="firstrun-list">
          <li><GuideIcon kind="lang" /> {S.frLang}</li>
          <li><GuideIcon kind="network" /> {S.frNetwork}</li>
          <li><GuideIcon kind="fleet" /> {S.frBackends}</li>
          <li><GuideIcon kind="preflight" /> {S.frPreflight}</li>
        </ul>
        <div className="prefs-options">
          <button className="show-start" onClick={close}>{S.frStart}</button>
        </div>
      </div>
    </div>
  );
}
