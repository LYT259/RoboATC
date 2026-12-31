/**
 * audioTrack —— §10.11 音频同步数学、波形峰值提取、卡点触发与旧工程兼容单元测试。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AUDIO_DRIFT_RESYNC_THRESHOLD_S,
  audioTargetTimeS,
  collectTriggeredCues,
  computeWaveformPeaks,
  createDemoShow,
  cueShowTimeS,
  emptyAudioTrack,
  isSupportedAudioFilename,
  normalizeAudioTrack,
  parseCompatibleShowFile,
  removeAudioCue,
  shouldResyncAudio,
  upsertAudioCue,
} from '../src/index.ts';

test('音频扩展名白名单校验：支持 MP3/WAV/AAC/M4A/FLAC，拒绝非法扩展名', () => {
  for (const name of ['track.mp3', 'SHOW.WAV', 'bgm.aac', 'music.m4a', 'master.flac', 'clip.aiff']) {
    assert.equal(isSupportedAudioFilename(name), true, `${name} 应被接受`);
  }
  for (const bad of ['', '   ', 'notes.txt', 'video.mp4', 'script.js', 'show.json']) {
    assert.equal(isSupportedAudioFilename(bad), false, `${bad} 应被拒绝`);
  }
});

test('演出主时钟 → 音频目标位置换算（支持正/负/零 offsetS 与时长钳制）', () => {
  // offsetS = +2.0s：开演后第 2 秒起播
  assert.deepEqual(audioTargetTimeS(1_000_000, 2.0, 10), { timeS: 0, inRange: false });
  assert.deepEqual(audioTargetTimeS(2_000_000, 2.0, 10), { timeS: 0, inRange: true });
  assert.deepEqual(audioTargetTimeS(5_500_000, 2.0, 10), { timeS: 3.5, inRange: true });
  assert.deepEqual(audioTargetTimeS(12_000_000, 2.0, 10), { timeS: 10, inRange: false });

  // offsetS = -1.5s：跳过音轨前 1.5s 片头，tShow=0 对应音频 1.5s
  assert.deepEqual(audioTargetTimeS(0, -1.5, 10), { timeS: 1.5, inRange: true });
  assert.deepEqual(audioTargetTimeS(8_500_000, -1.5, 10), { timeS: 10, inRange: false });

  // 非有限数值安全降级
  assert.deepEqual(audioTargetTimeS(Number.NaN, 0, 10), { timeS: 0, inRange: false });
});

test('漂移重同步门限判定（演出时钟 master / 音频 follower）', () => {
  assert.equal(shouldResyncAudio(4.05, 4.0), false);
  assert.equal(shouldResyncAudio(4.0 + AUDIO_DRIFT_RESYNC_THRESHOLD_S + 0.01, 4.0), true);
  assert.equal(shouldResyncAudio(Number.NaN, 2.0), true);
});

test('波形峰值下采样：确定性归一化到 [0, 1] 并正确处理空/静音输入', () => {
  const silent = computeWaveformPeaks(new Float32Array(100), 10);
  assert.equal(silent.length, 10);
  assert.ok(silent.every((v) => v === 0));

  const empty = computeWaveformPeaks([], 8);
  assert.equal(empty.length, 8);
  assert.ok(empty.every((v) => v === 0));

  // 4 个桶：峰值分别为 0.25, 0.5, 1.0, 0.0 → 归一化后为 [0.25, 0.5, 1, 0]
  const samples = new Float32Array([0.1, -0.25, 0.5, 0.2, -1.0, 0.3, 0, 0]);
  const peaks = computeWaveformPeaks(samples, 4);
  assert.deepEqual(peaks, [0.25, 0.5, 1, 0]);
});

test('卡点增删与播放区间触发（含 offsetS 偏移、首帧 t=0 与时间倒退不误触）', () => {
  let track = emptyAudioTrack();
  track = upsertAudioCue(track, { id: 'c2', atS: 2.0, label: 'Drop', action: 'mech', payload: 'turret:90' });
  track = upsertAudioCue(track, { id: 'c1', atS: 0.0, label: 'Intro', action: 'marker' });
  track = upsertAudioCue(track, { id: 'c3', atS: 3.5, label: 'Freeze', action: 'hold' });

  // 按 atS 自动升序
  assert.deepEqual(
    track.cues.map((c) => c.id),
    ['c1', 'c2', 'c3'],
  );

  // offsetS = +1.0s 时，触发演出时刻分别为 1.0s、3.0s、4.5s
  assert.equal(cueShowTimeS(track.cues[0]!, 1.0), 1.0);
  assert.equal(cueShowTimeS(track.cues[1]!, 1.0), 3.0);

  // [0, 0.9] 无触发
  assert.deepEqual(collectTriggeredCues(track.cues, -0.01, 0.9, 1.0), []);
  // (0.9, 3.1] 依次触发 c1(1.0s) 和 c2(3.0s)
  const hits1 = collectTriggeredCues(track.cues, 0.9, 3.1, 1.0);
  assert.deepEqual(
    hits1.map((c) => c.id),
    ['c1', 'c2'],
  );
  // 同一区间重复停在 3.1 不重触；时间倒退（seek 往回）也不触发
  assert.deepEqual(collectTriggeredCues(track.cues, 3.1, 3.1, 1.0), []);
  assert.deepEqual(collectTriggeredCues(track.cues, 3.1, 0.5, 1.0), []);

  // offsetS = 0 且首帧 (-0.001, 0.0] 捕获 t=0 卡点
  const atZero = collectTriggeredCues(track.cues, -0.001, 0.0, 0);
  assert.deepEqual(
    atZero.map((c) => c.id),
    ['c1'],
  );

  // 删除卡点
  track = removeAudioCue(track, 'c2');
  assert.deepEqual(
    track.cues.map((c) => c.id),
    ['c1', 'c3'],
  );
});

test('AudioTrack 兼容旧工程与扩展字段往返解析（无损保留 offsetS/durationS/action/payload）', () => {
  const show = createDemoShow([9001, 9002]);
  const bundle = {
    type: 'roboatc-show-bundle',
    v: 2,
    show,
    audio: {
      ref: 'finale.flac',
      offsetS: 1.25,
      durationS: 64.5,
      cues: [
        { id: 'drop', atS: 8.5, label: 'Chorus Drop', action: 'segment', payload: 'seg-2' },
        { atS: 2.0, label: 'Legacy Cue' },
      ],
    },
  };
  const parsed = parseCompatibleShowFile(JSON.stringify(bundle));
  assert.equal(parsed.elements.audio.ref, 'finale.flac');
  assert.equal(parsed.elements.audio.offsetS, 1.25);
  assert.equal(parsed.elements.audio.durationS, 64.5);
  assert.equal(parsed.elements.audio.cues.length, 2);
  assert.equal(parsed.elements.audio.cues[0]!.label, 'Legacy Cue');
  assert.equal(parsed.elements.audio.cues[1]!.action, 'segment');
  assert.equal(parsed.elements.audio.cues[1]!.payload, 'seg-2');

  // 损坏字段容错
  const normalized = normalizeAudioTrack({
    ref: '   ',
    offsetS: Number.NaN,
    durationS: -3,
    cues: [{ atS: -1, label: 'bad' }, { atS: 1.5, label: 'good', action: 'invalid' }],
  });
  assert.equal(normalized.ref, null);
  assert.equal(normalized.offsetS, 0);
  assert.equal(normalized.durationS, undefined);
  assert.equal(normalized.cues.length, 1);
  assert.equal(normalized.cues[0]!.action, undefined);
});
