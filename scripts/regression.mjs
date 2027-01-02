/**
 * regression —— 本地一键回归（stable/beta 升级门槛全套自动化检查）。
 *
 * 覆盖：全仓 typecheck → console build → 全量包单测（show-protocol/multi-ds/field-model/
 *      nt-link/fake-robot/radio-flasher + scripts/prepare-sidecars.test.mjs）与 console 静态/单元检查
 *      → robot gradle test+compile（可用 --no-robot 跳过,需 JAVA_HOME/gradle 环境）
 *      → 全套 GUI 冒烟（自动起停隔离进程组 dev+sim+ds,跑完精确清理;--no-gui 跳过）。
 * 用法：npm run regression [-- --no-gui|--no-robot|--quick|--gui-filter=name1,name2]
 * 退出码非零 = 有失败;输出逐项 ✓/✗ 与尾部摘要。
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(ROOT, '..');
const CONSOLE = join(REPO_ROOT, 'apps', 'console');
const args = process.argv.slice(2);
const quick = args.includes('--quick');
const skipGui = quick || args.includes('--no-gui');
const skipRobot = quick || args.includes('--no-robot');
const guiFilterArg = args.find((a) => a.startsWith('--gui-filter='));
const guiFilter = guiFilterArg
  ? new Set(guiFilterArg.slice('--gui-filter='.length).split(',').map((s) => s.trim()).filter(Boolean))
  : null;

const ALL_GUI_SMOKES = [
  'i18n-gui-smoke', 'fieldmap-smoke', 'editor-undo-smoke', 'formation-smoke',
  'editor-preview-smoke', 'rehearse-smoke', 'heading-smoke', 'time-drag-smoke',
  'preflight-smoke', 'perimeter-check-smoke', 'firstrun-smoke', 'sim-realism-smoke',
  'showbundle-smoke', 'batch1-smoke', 'batch2-smoke', 'batch3-smoke',
  'v14-smoke', 'v16-smoke', 'v17-smoke', 'export-replay-roundtrip',
  'drytest-smoke', 'ladder-smoke', 'diag-smoke', 'fourelements-smoke',
  'audio-sync-smoke', 'video-sync-smoke', 'external-import-smoke',
  'keypad-mapping-smoke', 'robots-custom-smoke', 'e2e-four-modules-smoke',
  'stage3d-smoke', 'stage3d-overlays-smoke', 'showcase-load-smoke',
  'radio-flasher-smoke', 'link-topic-smoke', 'replay-osc-smoke',
  'managed-sim-smoke', 'mech-smoke', 'hot-reload-smoke', 'rio-log-pull-smoke',
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isConnectionRefusedError(err) {
  const code = err?.cause?.code ?? err?.code ?? '';
  if (code === 'ECONNREFUSED' || code === 'EHOSTUNREACH' || code === 'ENOTFOUND') return true;
  const msg = String(err?.cause?.message ?? err?.message ?? err ?? '');
  return /ECONNREFUSED|fetch failed/i.test(msg);
}

async function fetchJsonWithTimeout(url, timeoutMs = 500) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} (${url})`);
  }
  return await res.json();
}

async function waitForHealthMasterFree(port, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const health = await fetchJsonWithTimeout(`http://127.0.0.1:${port}/health`, 400);
      if (health && health.ok === true && health.masterConnected === false) {
        return health;
      }
      lastErr = null;
    } catch (err) {
      lastErr = err;
    }
    await sleep(60);
  }
  if (lastErr) throw lastErr;
  return null;
}

async function closeWsAndWait(ws, timeoutMs = 800) {
  if (!ws || ws.readyState === WebSocket.CLOSED) return;
  await new Promise((resolveClose) => {
    const timer = setTimeout(resolveClose, timeoutMs);
    ws.addEventListener('close', () => {
      clearTimeout(timer);
      resolveClose();
    }, { once: true });
    try {
      ws.close();
    } catch {
      clearTimeout(timer);
      resolveClose();
    }
  });
}

/**
 * 复位本机 5899 控制口上的遗留急停状态（Fixes #53）：
 *  - 连接 127.0.0.1:<controlPort>（等待上一套冒烟释放 master 句柄）；
 *  - 对所有处于 estopped 的队号发送既有 clearEstop，并在存在全局急停锁存时发送主控确认 clearEstopAll；
 *  - 等待快照全部回落非急停状态并额外留出 UDP 50Hz 心跳窗口使仿真机器人侧回声清零；
 *  - 断开并确认 /health masterConnected === false 后返回，不吞真实协议或超时异常。
 */
async function resetLocalControlEstop({ controlPort = 5899, timeoutMs = 4000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  const terminalId = `regression-reset-${process.pid}`;

  // 等前一套冒烟关闭浏览器后释放 5899 主控槽位（不吞服务离线异常）
  let initialHealth = null;
  while (Date.now() < deadline) {
    try {
      initialHealth = await fetchJsonWithTimeout(`http://127.0.0.1:${controlPort}/health`, 400);
      if (initialHealth?.masterConnected === false) break;
    } catch (err) {
      if (Date.now() + 100 >= deadline) {
        throw new Error(`共享 multi-ds 控制口 :${controlPort} 健康检查失败: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    await sleep(60);
  }
  if (!initialHealth || initialHealth.ok !== true) {
    throw new Error(`共享 multi-ds 控制口 :${controlPort} 未返回合法健康状态`);
  }

  let lastAttemptErr = null;
  while (Date.now() < deadline) {
    const remaining = Math.max(300, deadline - Date.now());
    const result = await new Promise((resolveAttempt, rejectAttempt) => {
      let settled = false;
      let clearedSent = false;
      let clearedTeams = [];
      let globalCleared = false;
      let lastSnapshot = null;
      const wsUrl = `ws://127.0.0.1:${controlPort}?role=master&terminalId=${encodeURIComponent(terminalId)}&label=RegressionReset`;
      const ws = new WebSocket(wsUrl);

      const finish = (err, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) rejectAttempt({ ws, err });
        else resolveAttempt({ ws, val });
      };

      const timer = setTimeout(() => {
        const latched = lastSnapshot?.safety?.estopLatchedTeams ?? [];
        finish(new Error(`:${controlPort} 急停复位超时（剩余急停队号=${JSON.stringify(latched)}）`));
      }, remaining);

      ws.addEventListener('error', () => {
        finish(new Error(`:${controlPort} WebSocket 连接错误`));
      });

      ws.addEventListener('close', (ev) => {
        if (settled) return;
        if (ev.code === 4409) {
          finish(Object.assign(new Error('master_busy'), { retryable: true }));
          return;
        }
        finish(new Error(`:${controlPort} 连接意外关闭 (code=${ev.code}${ev.reason ? `, reason=${ev.reason}` : ''})`));
      });

      ws.addEventListener('message', (ev) => {
        let msg;
        try {
          msg = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        if (msg.type === 'commandResult' && msg.ok === false) {
          if (msg.code === 'DUPLICATE_MASTER_REJECTED' || msg.code === 'MASTER_ALREADY_CONNECTED') {
            finish(Object.assign(new Error(msg.message || msg.code), { retryable: true }));
            return;
          }
          finish(new Error(`:${controlPort} 指令 ${msg.command ?? 'unknown'} 被拒绝 (${msg.code ?? 'ERR'}): ${msg.message ?? ''}`));
          return;
        }
        if (msg.type !== 'hubSnapshot' || !msg.snapshot) return;
        lastSnapshot = msg.snapshot;
        const robots = Array.isArray(msg.snapshot.robots) ? msg.snapshot.robots : [];
        const safety = msg.snapshot.safety ?? {};
        const estoppedSet = new Set();
        for (const r of robots) {
          if (r && r.state === 'estopped' && Number.isInteger(r.team)) estoppedSet.add(r.team);
        }
        if (Array.isArray(safety.estopLatchedTeams)) {
          for (const t of safety.estopLatchedTeams) {
            if (Number.isInteger(t)) estoppedSet.add(t);
          }
        }
        const globalActive = safety.globalEstopActive === true;

        if (estoppedSet.size === 0 && !globalActive) {
          finish(null, { clearedTeams, globalCleared, didClear: clearedSent });
          return;
        }

        if (!clearedSent) {
          clearedSent = true;
          clearedTeams = [...estoppedSet].sort((a, b) => a - b);
          for (const team of clearedTeams) {
            ws.send(JSON.stringify({ type: 'clearEstop', team }));
          }
          if (globalActive) {
            globalCleared = true;
            ws.send(JSON.stringify({ type: 'clearEstopAll', confirmed: true }));
          }
        }
      });
    }).catch((failure) => ({ failed: true, ...failure }));

    await closeWsAndWait(result.ws);

    if (result.failed) {
      if (result.err?.retryable && Date.now() + 100 < deadline) {
        lastAttemptErr = result.err;
        await sleep(80);
        continue;
      }
      throw result.err;
    }

    // 若实际执行了清急停，留出 ≥2 帧 20ms UDP 心跳窗口让仿真机器人 DsEndpoint 收到 restartCode 并回声 estop=false
    if (result.val.didClear) {
      await sleep(100);
    }
    // 确认 multi-ds 已释放本临时主控连接，避免下套冒烟页面首连遇 4409
    await waitForHealthMasterFree(controlPort, 800).catch(() => null);
    return result.val;
  }

  throw lastAttemptErr ?? new Error(`:${controlPort} 急停复位超时`);
}

/**
 * 检查并复位可选 5900（lan-monitor）通道上的急停锁存：
 *  - 未监听（ECONNREFUSED）时直接跳过；
 *  - 若处于监听且 globalEstopActive === true，按 lan.hello + lan.estop.clear(confirmed:true) 主控协议清除并等待快照确认。
 */
async function resetLanMonitorEstop({
  lanPort = 5900,
  lanToken = process.env.ROBOATC_LAN_TOKEN ?? process.env.MULTI_DS_LAN_TOKEN ?? '',
  timeoutMs = 2500,
} = {}) {
  let health;
  try {
    health = await fetchJsonWithTimeout(`http://127.0.0.1:${lanPort}/health`, 400);
  } catch (err) {
    if (isConnectionRefusedError(err)) {
      return { listening: false, cleared: false };
    }
    throw new Error(`lan-monitor :${lanPort} 健康检查异常: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (health?.globalEstopActive !== true) {
    return { listening: true, cleared: false };
  }

  await waitForHealthMasterFree(lanPort, Math.min(1000, timeoutMs)).catch(() => null);
  const terminalId = `regression-reset-lan-${process.pid}`;
  const attempt = await new Promise((resolveLan, rejectLan) => {
    let settled = false;
    let clearSent = false;
    const ws = new WebSocket(`ws://127.0.0.1:${lanPort}`);

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) rejectLan({ ws, err });
      else resolveLan({ ws, val });
    };

    const timer = setTimeout(() => {
      finish(new Error(`lan-monitor :${lanPort} 急停清除超时`));
    }, timeoutMs);

    ws.addEventListener('error', () => {
      finish(new Error(`lan-monitor :${lanPort} WebSocket 连接失败`));
    });

    ws.addEventListener('close', (ev) => {
      if (!settled) {
        finish(new Error(`lan-monitor :${lanPort} 连接提前关闭 (code=${ev.code}${ev.reason ? `, reason=${ev.reason}` : ''})`));
      }
    });

    ws.addEventListener('open', () => {
      const hello = {
        type: 'lan.hello',
        protocolVersion: 1,
        terminal: {
          terminalId,
          displayName: 'Regression Reset',
          role: 'master',
        },
        ...(lanToken ? { pairingToken: lanToken } : {}),
      };
      ws.send(JSON.stringify(hello));
    });

    ws.addEventListener('message', (ev) => {
      let msg;
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (msg.type === 'lan.welcome') {
        if (msg.authState !== 'authorized') {
          finish(new Error(`lan-monitor :${lanPort} 主控鉴权被拒 (${msg.authState}: ${msg.rejectReason ?? ''})`));
        }
        return;
      }
      if (msg.type === 'lan.error') {
        finish(new Error(`lan-monitor :${lanPort} 返回错误 (${msg.code ?? 'ERR'}): ${msg.message ?? ''}`));
        return;
      }
      if (msg.type === 'lan.snapshot' && msg.snapshot) {
        const latched = msg.snapshot.estop?.latched === true;
        if (!latched) {
          finish(null, { listening: true, cleared: clearSent });
          return;
        }
        if (!clearSent) {
          clearSent = true;
          ws.send(JSON.stringify({
            type: 'lan.estop.clear',
            requestId: `regression-lan-clear-${Date.now()}`,
            sourceTerminalId: terminalId,
            sourceRole: 'master',
            confirmed: true,
            issuedAtMs: Date.now(),
          }));
        }
      }
    });
  }).catch((failure) => ({ failed: true, ...failure }));

  await closeWsAndWait(attempt.ws);
  if (attempt.failed) throw attempt.err;
  await waitForHealthMasterFree(lanPort, 800).catch(() => null);
  return attempt.val;
}

/**
 * 在两套串行 GUI 冒烟之间复位共享 multi-ds（:5899 + 可选 :5900）的遗留急停锁存态。
 * 不改动 packages/multi-ds 生产安全语义，也不影响单套冒烟内部的急停验证。
 */
export async function resetSharedMultiDsEstop({
  controlPort = 5899,
  lanPort = 5900,
  lanToken = process.env.ROBOATC_LAN_TOKEN ?? process.env.MULTI_DS_LAN_TOKEN ?? '',
  timeoutMs = 4000,
} = {}) {
  const local = await resetLocalControlEstop({ controlPort, timeoutMs });
  const lan = await resetLanMonitorEstop({ lanPort, lanToken, timeoutMs: Math.min(2500, timeoutMs) });
  return { local, lan };
}

const results = [];
let failed = false;

async function run(name, fn) {
  process.stdout.write(`\n== ${name} ==\n`);
  const t0 = Date.now();
  try {
    const ok = await fn();
    results.push([ok ? '✓' : '✗', name, ((Date.now() - t0) / 1000).toFixed(1) + 's']);
    if (!ok) failed = true;
  } catch (e) {
    console.log(String(e).slice(0, 400));
    results.push(['✗', name, ((Date.now() - t0) / 1000).toFixed(1) + 's']);
    failed = true;
  }
}

/** 同步跑 shell 命令;打印尾部;返回是否成功 */
function sh(name, cmd, { cwd = REPO_ROOT, tail = 6 } = {}) {
  process.stdout.write(`$ ${cmd}\n`);
  const r = spawnSync(cmd, { shell: true, cwd, encoding: 'utf8', env: process.env });
  const out = (r.stdout + r.stderr).trimEnd().split('\n');
  console.log(out.slice(-tail).join('\n'));
  return r.status === 0;
}

/** 仅向本次回归拉起的独立进程组发送终止信号，严禁使用全局 pkill 误杀其他工作树/并行进程 */
function terminateSpawnedProcessGroup(proc, signal = 'SIGTERM') {
  if (!proc || typeof proc.pid !== 'number' || proc.pid <= 0) return;
  try {
    process.kill(-proc.pid, signal);
  } catch {
    try {
      proc.kill(signal);
    } catch {
      /* 进程已退出 */
    }
  }
}

async function main() {
  // ---- 1. 全仓 typecheck ----
  await run('typecheck（全仓）', () => sh('typecheck', 'npm run typecheck', { tail: 2 }));

  // ---- 2. console 生产构建 ----
  await run('console build', () => sh('build', 'npm run build', { tail: 2 }));

  // ---- 3. 单元检查（全量包单测 + sidecar 单测 + console 单元/静态检查）----
  await run('单元 show-protocol', () => sh('show-protocol test', 'npm test -w @roboatc/show-protocol', { tail: 6 }));
  await run('单元 multi-ds', () => sh('multi-ds test', 'npm test -w @roboatc/multi-ds', { tail: 6 }));
  await run('单元 field-model', () => sh('field-model test', 'npm run fieldmap-check -w @roboatc/field-model', { tail: 6 }));
  await run('单元 nt-link', () => sh('nt-link test', 'npm test -w @roboatc/nt-link', { tail: 6 }));
  await run('单元 fake-robot', () => sh('fake-robot test', 'npm test -w @roboatc/fake-robot', { tail: 6 }));
  await run('单元 radio-flasher', () => sh('radio-flasher test', 'npm test -w @roboatc/radio-flasher', { tail: 6 }));
  await run('单元 prepare-sidecars', () => sh('prepare-sidecars test', 'node --test scripts/prepare-sidecars.test.mjs', { tail: 6 }));
  await run('单元 console-slim-check', () => sh('console-slim-check', 'node scripts/console-slim-check.mjs', { cwd: CONSOLE, tail: 6 }));
  await run('单元 link-topic-check', () => sh('link-topic-check', 'node scripts/link-topic-check.mjs', { cwd: CONSOLE, tail: 6 }));
  await run('单元 replay-osc-check', () => sh('replay-osc-check', 'node scripts/replay-osc-check.mjs', { cwd: CONSOLE, tail: 6 }));
  await run('单元 managed-sim-check', () => sh('managed-sim-check', 'node scripts/managed-sim-check.mjs', { cwd: CONSOLE, tail: 6 }));
  await run('单元 hot-reload-check', () => sh('hot-reload-check', 'node scripts/hot-reload-check.mjs', { cwd: CONSOLE, tail: 6 }));
  await run('单元 rio-log-pull-check', () => sh('rio-log-pull-check', 'node scripts/rio-log-pull-check.mjs', { cwd: CONSOLE, tail: 6 }));

  const unitChecks = ['i18n-check', 'fieldmap-check', 'glb-check', 'formation-check', 'updatechannel-check', 'keypad-check', 'stage3d-zones-check'];
  for (const c of unitChecks) {
    await run(`单元 ${c}`, () => {
      const bundleFile = join(CONSOLE, 'scripts', `.${c}.bundle.mjs`);
      try {
        if (!sh(`${c} bundle`, `npx esbuild scripts/${c}.mjs --bundle --format=esm --platform=node --outfile=scripts/.${c}.bundle.mjs --log-level=error`, { cwd: CONSOLE, tail: 1 })) return false;
        return sh(`${c} run`, `node scripts/.${c}.bundle.mjs`, { cwd: CONSOLE, tail: 2 });
      } finally {
        rmSync(bundleFile, { force: true });
      }
    });
  }

  // ---- 4. robot gradle（可选）----
  if (!skipRobot) {
    await run('robot gradle test+compile', () => {
      const env = { ...process.env };
      if (!env.JAVA_HOME && existsSync(`${env.HOME}/wpilib/2026/jdk`)) {
        env.JAVA_HOME = `${env.HOME}/wpilib/2026/jdk`;
      } else if (!env.JAVA_HOME && existsSync(`${env.HOME}/jdks/zulu17.68.203-ca-jdk17.0.20.1-macosx_aarch64/Contents/Home`)) {
        env.JAVA_HOME = `${env.HOME}/jdks/zulu17.68.203-ca-jdk17.0.20.1-macosx_aarch64/Contents/Home`;
      }
      if (!env.JAVA_HOME) {
        console.log('（跳过:无 JAVA_HOME）');
        return true; // 环境缺 JDK 视为跳过而非失败
      }
      const r = spawnSync('./gradlew test compileJava --no-daemon --console=plain', {
        shell: true, cwd: join(ROOT, '..', 'robot', 'roboatc-robot'), encoding: 'utf8', env,
      });
      console.log((r.stdout + r.stderr).trimEnd().split('\n').slice(-3).join('\n'));
      return r.status === 0;
    });
  }

  // ---- 5. GUI 冒烟（自动起停三进程）----
  if (!skipGui) {
    const procs = [];
    const waitHttp = (url, ms) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        try {
          const r = spawnSync(`curl -s -o /dev/null -w '%{http_code}' --max-time 2 ${url}`, { shell: true, encoding: 'utf8' });
          if (r.stdout.trim() === '200') return true;
        } catch { /* retry */ }
        spawnSync('sleep 1', { shell: true });
      }
      return false;
    };
    const smokesToRun = guiFilter ? ALL_GUI_SMOKES.filter((s) => guiFilter.has(s)) : ALL_GUI_SMOKES;
    const cleanupProcs = () => {
      for (const p of procs) {
        terminateSpawnedProcessGroup(p, 'SIGTERM');
      }
      if (procs.length > 0) {
        spawnSync('sleep 0.4', { shell: true });
        for (const p of procs) {
          if (p.exitCode === null && p.signalCode === null) {
            terminateSpawnedProcessGroup(p, 'SIGKILL');
          }
        }
      }
      procs.length = 0;
    };
    const onAbortSignal = () => {
      cleanupProcs();
      process.exit(130);
    };
    process.once('SIGINT', onAbortSignal);
    process.once('SIGTERM', onAbortSignal);
    try {
      await run('GUI 冒烟（dev+sim+ds）', async () => {
        if (smokesToRun.length === 0) {
          console.log('未匹配任何 GUI 冒烟（请检查 --gui-filter 参数）');
          return false;
        }
        for (const script of ['dev', 'sim', 'ds']) {
          procs.push(spawn('npm', ['run', script], { cwd: REPO_ROOT, shell: true, stdio: 'ignore', detached: true }));
        }
        if (!waitHttp('http://localhost:5173/', 30_000)) {
          console.log('dev 服务器 30s 未就绪');
          return false;
        }
        // 预热: vite 首次编译由首个请求触发——先打满 3 次 200 再跑首烟,消首烟冷启动超时(2026-08-28 欠账)
        waitHttp('http://localhost:5173/', 15_000);
        waitHttp('http://localhost:5173/', 15_000);
        spawnSync('sleep 6', { shell: true }); // sim/ds 端口就绪余量
        let allOk = true;
        for (const s of smokesToRun) {
          // 每套冒烟启动前复位共享 multi-ds（:5899 / 可选 :5900）的遗留急停锁存态，防止跨套件状态污染（Fixes #53）
          try {
            await resetSharedMultiDsEstop();
          } catch (err) {
            allOk = false;
            console.log(`  ✗ ${s}: 共享 multi-ds 急停复位失败: ${err instanceof Error ? err.message : String(err)}`);
            continue;
          }
          const r = spawnSync(`node scripts/${s}.mjs`, {
            shell: true,
            cwd: CONSOLE,
            encoding: 'utf8',
            env: { ...process.env, E2E_URL: 'http://localhost:5173' },
          });
          const out = (r.stdout + r.stderr).trimEnd().split('\n');
          const summary = out.find((l) => /结果:/.test(l)) ?? out.slice(-1)[0] ?? '(无输出)';
          console.log(`  ${r.status === 0 ? '✓' : '✗'} ${s}: ${summary}`);
          if (r.status !== 0) { allOk = false; console.log(out.slice(-8).join('\n')); }
        }
        return allOk;
      });
    } finally {
      process.off('SIGINT', onAbortSignal);
      process.off('SIGTERM', onAbortSignal);
      // 仅终止本次回归拉起的 dev/sim/ds 独立进程组，避免全局 pkill 误杀其他并行工作树进程
      cleanupProcs();
    }
  }

  // ---- 摘要 ----
  console.log('\n========== 回归摘要 ==========');
  for (const [mark, name, t] of results) console.log(`${mark} ${name}（${t}）`);
  console.log(failed ? `\n✗ 回归失败（${results.filter((r) => r[0] === '✗').length} 项）` : '\n✓ 全部通过');
  process.exit(failed ? 1 : 0);
}

const isDirectEntry =
  typeof process.argv[1] === 'string' &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectEntry) {
  await main();
}
