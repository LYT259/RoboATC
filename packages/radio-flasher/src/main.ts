/**
 * main — `@roboatc/radio-flasher` 独立进程 / Tauri sidecar 入口。
 *
 * 用法：
 *   node src/main.ts [--port 5898] [--mock] [--mock-model vh109|wcp-v2|wcp-v2-cn|om5p|cudy-tr1200]
 * 环境变量：
 *   ROBOATC_RADIO_PORT=5898
 *   ROBOATC_RADIO_MOCK=1
 */
import { startRadioFlasherServer } from './server.ts';
import type { RadioModelId } from './types.ts';

function parseArgs(argv: string[]): {
  port: number;
  mockMode: boolean;
  initialMockModel: RadioModelId;
} {
  let port = Number(process.env.ROBOATC_RADIO_PORT ?? '5898');
  if (!Number.isInteger(port) || port < 0 || port > 65535) port = 5898;
  let mockMode = process.env.ROBOATC_RADIO_MOCK === '1' || process.env.ROBOATC_RADIO_MOCK === 'true';
  let initialMockModel: RadioModelId = 'vh109';

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port' && argv[i + 1]) {
      const p = Number(argv[++i]);
      if (Number.isInteger(p) && p >= 0 && p <= 65535) port = p;
    } else if (a === '--mock') {
      mockMode = true;
    } else if (a === '--mock-model' && argv[i + 1]) {
      const m = argv[++i] as RadioModelId;
      if (['om5p', 'vh109', 'wcp-v2', 'wcp-v2-cn', 'cudy-tr1200'].includes(m)) {
        initialMockModel = m;
      }
    }
  }
  return { port, mockMode, initialMockModel };
}

async function main(): Promise<void> {
  const cfg = parseArgs(process.argv.slice(2));
  const handle = await startRadioFlasherServer({
    port: cfg.port,
    mockMode: cfg.mockMode,
    initialMockModel: cfg.initialMockModel,
  });

  console.log(
    `[radio-flasher] listening on ${handle.url}${cfg.mockMode ? ` (mock=${cfg.initialMockModel} @ ${handle.mockRadio?.url})` : ''}`,
  );

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    const activeId = handle.runner.getActiveJobId();
    if (activeId) handle.runner.cancelJob(activeId);
    await handle.close().catch(() => {});
    process.exit(0);
  };

  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
}

void main().catch((err) => {
  console.error('[radio-flasher] fatal:', err);
  process.exit(1);
});
