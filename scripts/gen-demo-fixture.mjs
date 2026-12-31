/**
 * 生成演示编排 / Stage 5 示范演出工程 fixture。
 *
 * 向后兼容默认用法（供既有 20 套冒烟脚本使用）：
 *   node scripts/gen-demo-fixture.mjs
 *   → 写出 apps/console/scripts/fixtures/demo-show.json（6 机 60s 正弦波浪 Show）
 *
 * Stage 5 示范演出完整工程包（150s 6 机四幕编排 + 舞台四区 + 巡边 + 音视频卡点）：
 *   node scripts/gen-demo-fixture.mjs --showcase [--out <path>] [--stdout] [--pretty] [--wav <wavPath>] [--silent-wav]
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDemoShow } from '../packages/field-model/src/index.ts';
import {
  SHOWCASE_DEFAULT_TEAMS,
  buildShowcaseShowTemplate,
  generateShowcaseClickTrackWav,
  parseShowcaseWavHeader,
} from '../packages/field-model/src/demoShowTemplate.ts';
import { simTopology } from '../packages/show-protocol/src/index.ts';

function printUsage() {
  console.log(
    [
      '用法：node scripts/gen-demo-fixture.mjs [选项]',
      '',
      '选项：',
      '  --showcase        输出 Stage 5 完整 150s 6 机示范演出工程包（roboatc-show-bundle v2 JSON）',
      '  --out <path>      指定 JSON 输出路径（默认：demo 模式为 apps/console/scripts/fixtures/demo-show.json；',
      '                    --showcase 模式为 apps/console/scripts/fixtures/showcase-6bot-150s.bundle.json）',
      '  --stdout          直接将 JSON 输出至标准输出，不落盘',
      '  --pretty          美化缩进 JSON 输出',
      '  --wav <path>      仅在 --showcase 模式下同时写出离线示范 WAV 节拍音轨文件（全程静音合成）',
      '  --silent-wav      配合 --wav 使用时写出纯零静音合法 WAV',
      '  -h, --help        显示本帮助',
    ].join('\n'),
  );
}

function parseArgs(argv) {
  const opts = {
    showcase: false,
    out: null,
    stdout: false,
    pretty: false,
    wav: null,
    silentWav: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--showcase') opts.showcase = true;
    else if (a === '--stdout') opts.stdout = true;
    else if (a === '--pretty') opts.pretty = true;
    else if (a === '--silent-wav') opts.silentWav = true;
    else if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '--out') {
      const next = argv[++i];
      if (!next) throw new Error('--out 缺少文件路径参数');
      opts.out = next;
    } else if (a === '--wav') {
      const next = argv[++i];
      if (!next) throw new Error('--wav 缺少文件路径参数');
      opts.wav = next;
    } else {
      throw new Error(`未知参数：${a}（使用 --help 查看用法）`);
    }
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
if (opts.help) {
  printUsage();
  process.exit(0);
}

const defaultFixturesDir = fileURLToPath(
  new URL('../apps/console/scripts/fixtures/', import.meta.url),
);

if (opts.showcase) {
  const tpl = buildShowcaseShowTemplate({ teams: SHOWCASE_DEFAULT_TEAMS });
  const json = opts.pretty ? JSON.stringify(tpl.bundle, null, 2) : JSON.stringify(tpl.bundle);

  if (opts.stdout) {
    process.stdout.write(json + '\n');
  } else {
    const outPath = opts.out
      ? resolve(opts.out)
      : resolve(defaultFixturesDir, 'showcase-6bot-150s.bundle.json');
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, json, 'utf8');
    const audioCues = tpl.elements.audio.cues.length;
    const videoCues = tpl.elements.video.cues?.length ?? 0;
    const minClear = tpl.interference?.minActualClearanceM ?? Number.NaN;
    console.log(
      `✓ showcase bundle 已写出（${tpl.teams.length} 机 × ${tpl.elements.show.paths[0].waypoints.length} 航点, ` +
        `${tpl.elements.show.durationShowUs / 1e6}s, ${tpl.segments.length} 幕, ` +
        `音频卡点 ${audioCues} / 视频卡点 ${videoCues}, 最小保险杠净距 ${minClear.toFixed(3)}m）`,
    );
  }

  if (opts.wav) {
    const wavPath = resolve(opts.wav);
    mkdirSync(dirname(wavPath), { recursive: true });
    const wavBytes = generateShowcaseClickTrackWav({
      durationS: tpl.elements.show.durationShowUs / 1e6,
      sampleRateHz: 8000,
      bpm: 120,
      silent: opts.silentWav,
      cueTimesS: tpl.elements.audio.cues.map((c) => c.atS),
    });
    const hdr = parseShowcaseWavHeader(wavBytes);
    writeFileSync(wavPath, wavBytes);
    if (!opts.stdout) {
      console.log(
        `✓ showcase WAV 已写出（${hdr.durationS}s, ${hdr.sampleRateHz}Hz, ${hdr.bitsPerSample}-bit, ${wavBytes.length} bytes, silent=${opts.silentWav}）`,
      );
    }
  }
} else {
  // 向后兼容：createDemoShow 最多支持 7 机，默认取前 6 机（9001–9006）保持与既有 demo-show.json 一致
  const teams = simTopology.teams().slice(0, 6);
  const show = createDemoShow(teams);
  const json = opts.pretty ? JSON.stringify(show, null, 2) : JSON.stringify(show);

  if (opts.stdout) {
    process.stdout.write(json + '\n');
  } else {
    const outPath = opts.out ? resolve(opts.out) : resolve(defaultFixturesDir, 'demo-show.json');
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, json, 'utf8');
    console.log(
      `✓ demo fixture 已写出（${show.paths.length} 机 × ${show.paths[0].waypoints.length} 航点, ${show.durationShowUs / 1e6}s）`,
    );
  }
}
