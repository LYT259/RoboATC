/**
 * videoTrack —— §10.11 视频时钟同步、排练倍率缩放、漂移阈值边界、格式/元数据安全校验、
 * 视频卡点/字幕区段、急停黑屏联动与 BroadcastChannel 协议严格校验单元测试。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  STAGE_VIDEO_CHANNEL,
  STAGE_VIDEO_PROTOCOL,
  STAGE_VIDEO_PROTOCOL_VERSION,
  VIDEO_DRIFT_RESYNC_THRESHOLD_S,
  VIDEO_MAX_DIMENSION_PX,
  VIDEO_MAX_DURATION_S,
  VIDEO_MAX_FILE_BYTES,
  VIDEO_MIN_RESYNC_THRESHOLD_S,
  clampVideoPlaybackRate,
  collectTriggeredVideoCues,
  computeVideoTargetTimeS,
  createDemoShow,
  detectVideoContainerFromBytes,
  emptyVideoTrackConfig,
  evaluateStageOutputSafety,
  formatVideoTimecode,
  isSameOriginBlobUrl,
  isSupportedVideoFilename,
  normalizeVideoTrack,
  normalizeVideoTrackConfig,
  parseCompatibleShowFile,
  probeVideoFormat,
  projectVideoTargetTimeS,
  removeVideoCue,
  resolveActiveVideoCueState,
  shouldResyncVideo,
  toLegacyVideoTrack,
  upsertVideoCue,
  validateStageVideoMessage,
  validateVideoMetadata,
  videoCueShowEndS,
  videoCueShowTimeS,
  videoFrameToTimeS,
  videoTimeToFrame,
  type StageVideoSyncMessage,
  type VideoCue,
} from '../src/index.ts';

function makeIsoHeader(boxType: string, brand = 'isom'): Uint8Array {
  const bytes = new Uint8Array(24);
  bytes[3] = 24;
  for (let i = 0; i < 4; i++) bytes[4 + i] = boxType.charCodeAt(i);
  for (let i = 0; i < 4; i++) bytes[8 + i] = brand.charCodeAt(i);
  return bytes;
}

function makeEbmlHeader(docType: 'webm' | 'matroska'): Uint8Array {
  const bytes = new Uint8Array(32);
  bytes[0] = 0x1a;
  bytes[1] = 0x45;
  bytes[2] = 0xdf;
  bytes[3] = 0xa3;
  for (let i = 0; i < docType.length; i++) {
    bytes[12 + i] = docType.charCodeAt(i);
  }
  return bytes;
}

test('computeVideoTargetTimeS：支持正/负/零 offsetS、边界钳制与非有限安全降级', () => {
  // 正 offsetS = +2.5s：开演后第 2.5 秒才起播
  assert.deepEqual(computeVideoTargetTimeS(1_000_000, 2.5, 10), {
    timeS: 0,
    inRange: false,
    phase: 'before',
  });
  assert.deepEqual(computeVideoTargetTimeS(2_500_000, 2.5, 10), {
    timeS: 0,
    inRange: true,
    phase: 'active',
  });
  assert.deepEqual(computeVideoTargetTimeS(6_250_000, 2.5, 10), {
    timeS: 3.75,
    inRange: true,
    phase: 'active',
  });
  // 恰好到达片尾 durationS
  assert.deepEqual(computeVideoTargetTimeS(12_500_000, 2.5, 10), {
    timeS: 10,
    inRange: false,
    phase: 'after',
  });

  // 负 offsetS = -1.5s：跳过视频前 1.5s 片头，tShow=0 即对应视频 1.5s
  assert.deepEqual(computeVideoTargetTimeS(0, -1.5, 10), {
    timeS: 1.5,
    inRange: true,
    phase: 'active',
  });
  assert.deepEqual(computeVideoTargetTimeS(8_400_000, -1.5, 10), {
    timeS: 9.9,
    inRange: true,
    phase: 'active',
  });
  assert.deepEqual(computeVideoTargetTimeS(8_500_000, -1.5, 10), {
    timeS: 10,
    inRange: false,
    phase: 'after',
  });

  // 未知时长（durationS = undefined）时不截断上界
  assert.deepEqual(computeVideoTargetTimeS(120_000_000, 0), {
    timeS: 120,
    inRange: true,
    phase: 'active',
  });

  // 零时长与非有限/负数输入安全 fail-closed
  assert.deepEqual(computeVideoTargetTimeS(1_000_000, 0, 0), {
    timeS: 0,
    inRange: false,
    phase: 'after',
  });
  assert.deepEqual(computeVideoTargetTimeS(Number.NaN, 0, 10), {
    timeS: 0,
    inRange: false,
    phase: 'invalid',
  });
  assert.deepEqual(computeVideoTargetTimeS(1_000_000, Number.POSITIVE_INFINITY, 10), {
    timeS: 0,
    inRange: false,
    phase: 'invalid',
  });
  assert.deepEqual(computeVideoTargetTimeS(1_000_000, 0, -5), {
    timeS: 0,
    inRange: false,
    phase: 'invalid',
  });
});

test('排练倍率缩放与跨窗延迟外推（clampVideoPlaybackRate / projectVideoTargetTimeS）', () => {
  assert.equal(clampVideoPlaybackRate(0.25), 0.25);
  assert.equal(clampVideoPlaybackRate(0.5), 0.5);
  assert.equal(clampVideoPlaybackRate(0.75), 0.75);
  assert.equal(clampVideoPlaybackRate(1.0), 1.0);
  assert.equal(clampVideoPlaybackRate(0.1), 0.25);
  assert.equal(clampVideoPlaybackRate(5.0), 2.0);
  assert.equal(clampVideoPlaybackRate(0), 1.0);
  assert.equal(clampVideoPlaybackRate(-1), 1.0);
  assert.equal(clampVideoPlaybackRate(Number.NaN), 1.0);

  // 0.5× 排练倍率，经过 400ms 墙钟延迟 → 视频推进 0.2s
  assert.deepEqual(projectVideoTargetTimeS(5.0, 400, 0.5, true, 30), {
    timeS: 5.2,
    inRange: true,
    phase: 'active',
  });
  // 1.5× 倍率，经过 400ms → 视频推进 0.6s
  assert.deepEqual(projectVideoTargetTimeS(5.0, 400, 1.5, true, 30), {
    timeS: 5.6,
    inRange: true,
    phase: 'active',
  });
  // 暂停态不外推
  assert.deepEqual(projectVideoTargetTimeS(5.0, 800, 1.0, false, 30), {
    timeS: 5.0,
    inRange: true,
    phase: 'active',
  });
  // 超长延迟被钳制在 2000ms，避免休眠后暴走
  assert.deepEqual(projectVideoTargetTimeS(10.0, 15_000, 1.0, true, 60), {
    timeS: 12.0,
    inRange: true,
    phase: 'active',
  });
  // 外推触及片尾时切 after
  assert.deepEqual(projectVideoTargetTimeS(29.8, 500, 1.0, true, 30), {
    timeS: 30,
    inRange: false,
    phase: 'after',
  });
});

test('shouldResyncVideo：漂移阈值精确边界、下限保护与非有限容错', () => {
  // 默认阈值 0.15s：正好落在边界不误触发（含 IEEE 754 4.15 - 4.0 情况）
  assert.equal(shouldResyncVideo(4.0, 4.0), false);
  assert.equal(shouldResyncVideo(4.15, 4.0), false);
  assert.equal(shouldResyncVideo(3.85, 4.0), false);
  assert.equal(shouldResyncVideo(4.0 + VIDEO_DRIFT_RESYNC_THRESHOLD_S + 0.001, 4.0), true);
  assert.equal(shouldResyncVideo(4.0 - VIDEO_DRIFT_RESYNC_THRESHOLD_S - 0.001, 4.0), true);

  // 自定义阈值与最小下限 0.02s 保护
  assert.equal(shouldResyncVideo(1.05, 1.0, 0.05), false);
  assert.equal(shouldResyncVideo(1.051, 1.0, 0.05), true);
  assert.equal(shouldResyncVideo(1.015, 1.0, 0.0), false);
  assert.equal(shouldResyncVideo(1.0 + VIDEO_MIN_RESYNC_THRESHOLD_S + 0.002, 1.0, 0.0), true);

  // 非有限数值强制触发重同步
  assert.equal(shouldResyncVideo(Number.NaN, 1.0), true);
  assert.equal(shouldResyncVideo(1.0, Number.POSITIVE_INFINITY), true);
  assert.equal(shouldResyncVideo(1.0, 1.0, Number.NaN), true);
});

test('帧号与时间码换算（30fps / 60fps）', () => {
  assert.equal(videoFrameToTimeS(90, 30), 3);
  assert.equal(videoTimeToFrame(3.0, 30), 90);
  assert.equal(videoTimeToFrame(1.5, 60), 90);
  assert.equal(formatVideoTimecode(65.5, 30), '01:05:15');
  assert.equal(formatVideoTimecode(-2, 30), '00:00:00');
});

test('视频格式、魔数头与元数据安全校验（接受 MP4/MOV/WebM/MKV，拒绝伪装/超大/损坏元数据）', () => {
  for (const okName of ['stage.mp4', 'INTRO.MOV', 'clip.m4v', 'backdrop.webm', 'backup.mkv']) {
    assert.equal(isSupportedVideoFilename(okName), true, `${okName} 应被接受`);
  }
  for (const badName of ['', '   ', 'audio.mp3', 'notes.txt', 'show.json', 'clip.avi', 'payload.html']) {
    assert.equal(isSupportedVideoFilename(badName), false, `${badName} 应被拒绝`);
  }

  // 容器魔数头探测
  assert.equal(detectVideoContainerFromBytes(makeIsoHeader('ftyp', 'isom')), 'mp4');
  assert.equal(detectVideoContainerFromBytes(makeIsoHeader('ftyp', 'qt  ')), 'mov');
  assert.equal(detectVideoContainerFromBytes(makeIsoHeader('moov')), 'mov');
  assert.equal(detectVideoContainerFromBytes(makeEbmlHeader('webm')), 'webm');
  assert.equal(detectVideoContainerFromBytes(makeEbmlHeader('matroska')), 'mkv');
  assert.equal(detectVideoContainerFromBytes(new TextEncoder().encode('<!DOCTYPE html><script>')), 'unknown');
  // 非法 ISO box size (< 8 且非 0/1) 拒绝
  const badBoxSize = makeIsoHeader('ftyp', 'isom');
  badBoxSize[3] = 4;
  assert.equal(detectVideoContainerFromBytes(badBoxSize), 'unknown');

  // MP4 一等支持无告警
  const mp4Res = validateVideoMetadata({
    filename: 'finale.mp4',
    mimeType: 'video/mp4',
    sizeBytes: 25 * 1024 * 1024,
    durationS: 120.5,
    widthPx: 1920,
    heightPx: 1080,
    fps: 30,
    headerBytes: makeIsoHeader('ftyp', 'mp42'),
  });
  assert.equal(mp4Res.ok, true);
  if (mp4Res.ok) {
    assert.equal(mp4Res.container, 'mp4');
    assert.equal(mp4Res.tier, 'first-class');
    assert.equal(mp4Res.warning, undefined);
  }

  // WebM / MKV 尽力支持并附转码提示
  const webmRes = probeVideoFormat('led.webm', 'video/webm', makeEbmlHeader('webm'));
  assert.equal(webmRes.ok, true);
  assert.equal(webmRes.tier, 'best-effort');
  assert.ok(webmRes.warning && webmRes.warning.includes('MP4'));

  const mkvRes = probeVideoFormat('led.mkv', 'video/x-matroska', makeEbmlHeader('matroska'));
  assert.equal(mkvRes.ok, true);
  assert.equal(mkvRes.container, 'mkv');
  assert.equal(mkvRes.tier, 'best-effort');

  // 伪装文件：文本冒充 .mp4 / 跨容器家族伪装
  const fakeMp4 = validateVideoMetadata({
    filename: 'fake.mp4',
    mimeType: 'video/mp4',
    sizeBytes: 128,
    headerBytes: new TextEncoder().encode('this is plain text pretending to be mp4'),
  });
  assert.equal(fakeMp4.ok, false);
  if (!fakeMp4.ok) assert.equal(fakeMp4.errorCode, 'corrupt_header');

  const mismatchedFamily = probeVideoFormat('spoof.mp4', 'video/mp4', makeEbmlHeader('webm'));
  assert.equal(mismatchedFamily.ok, false);
  assert.equal(mismatchedFamily.errorCode, 'corrupt_header');

  // 非法 MIME
  const badMime = probeVideoFormat('stage.mp4', 'text/html');
  assert.equal(badMime.ok, false);
  assert.equal(badMime.errorCode, 'unsupported_mime_type');

  // 过小/超大体积、非法时长、超大分辨率、非法帧率、非对象输入
  const tiny = validateVideoMetadata({ filename: 'a.mp4', sizeBytes: 4 });
  assert.equal(tiny.ok, false);
  if (!tiny.ok) assert.equal(tiny.errorCode, 'file_too_small');

  const huge = validateVideoMetadata({ filename: 'a.mp4', sizeBytes: VIDEO_MAX_FILE_BYTES + 1 });
  assert.equal(huge.ok, false);
  if (!huge.ok) assert.equal(huge.errorCode, 'file_too_large');

  const badDur = validateVideoMetadata({ filename: 'a.mp4', durationS: VIDEO_MAX_DURATION_S + 10 });
  assert.equal(badDur.ok, false);
  if (!badDur.ok) assert.equal(badDur.errorCode, 'invalid_duration');

  const nanDur = validateVideoMetadata({ filename: 'a.mp4', durationS: Number.NaN });
  assert.equal(nanDur.ok, false);
  if (!nanDur.ok) assert.equal(nanDur.errorCode, 'invalid_duration');

  const hugeDim = validateVideoMetadata({ filename: 'a.mp4', widthPx: VIDEO_MAX_DIMENSION_PX + 1, heightPx: 1080 });
  assert.equal(hugeDim.ok, false);
  if (!hugeDim.ok) assert.equal(hugeDim.errorCode, 'invalid_dimensions');

  const zeroDim = validateVideoMetadata({ filename: 'a.mp4', widthPx: 0, heightPx: 1080 });
  assert.equal(zeroDim.ok, false);
  if (!zeroDim.ok) assert.equal(zeroDim.errorCode, 'invalid_dimensions');

  const badFps = validateVideoMetadata({ filename: 'a.mp4', fps: 500 });
  assert.equal(badFps.ok, false);
  if (!badFps.ok) assert.equal(badFps.errorCode, 'invalid_fps');

  const nullMeta = validateVideoMetadata(null);
  assert.equal(nullMeta.ok, false);
});

test('VideoCue（marker / blackout / overlay / chapter）增删、触发区间与当前生效区段计算', () => {
  let track = emptyVideoTrackConfig();
  track = upsertVideoCue(track, { id: 'ch2', atS: 20, label: '第二幕', kind: 'chapter' });
  track = upsertVideoCue(track, { id: 'ch1', atS: 0, label: '序幕', kind: 'chapter' });
  track = upsertVideoCue(track, { id: 'mk1', atS: 2.0, label: '灯光亮起', kind: 'marker', frame: 60 });
  track = upsertVideoCue(track, { id: 'ov1', atS: 5.0, endS: 9.0, label: '开场字幕', kind: 'overlay', text: 'WELCOME ROBOATC' });
  track = upsertVideoCue(track, { id: 'ov2', atS: 12.0, label: '短字幕', kind: 'overlay' });
  track = upsertVideoCue(track, { id: 'bk1', atS: 15.0, endS: 18.0, label: '换场黑屏', kind: 'blackout' });
  track = upsertVideoCue(track, { id: 'bk2', atS: 50.0, label: '终幕落黑', kind: 'blackout' });

  // 按 atS 升序
  assert.deepEqual(
    track.cues.map((c) => c.id),
    ['ch1', 'mk1', 'ov1', 'ov2', 'bk1', 'ch2', 'bk2'],
  );

  // offsetS = +1.0s 时，触发时刻平移 +1.0s
  const ov1 = track.cues.find((c) => c.id === 'ov1')!;
  assert.equal(videoCueShowTimeS(ov1, 1.0), 6.0);
  assert.equal(videoCueShowEndS(ov1, 1.0), 10.0);

  // 触发区间：(0.9, 6.5] 在 offsetS=+1.0s 下依次命中 ch1(1.0s), mk1(3.0s), ov1(6.0s)
  const hits = collectTriggeredVideoCues(track.cues, 0.9, 6.5, 1.0);
  assert.deepEqual(
    hits.map((c) => c.id),
    ['ch1', 'mk1', 'ov1'],
  );
  // 时间倒退或静止不触发
  assert.deepEqual(collectTriggeredVideoCues(track.cues, 6.5, 6.5, 1.0), []);
  assert.deepEqual(collectTriggeredVideoCues(track.cues, 6.5, 2.0, 1.0), []);

  // 活跃区段解析（offsetS = +1.0s）：
  // showTimeS = 0.5s (< offsetS) → 尚未进入视频，全空
  const before = resolveActiveVideoCueState(track.cues, 0.5, 1.0);
  assert.equal(before.blackoutActive, false);
  assert.equal(before.activeChapter, null);
  assert.equal(before.activeOverlays.length, 0);

  // showTimeS = 7.0s → videoS = 6.0s：处于 ch1、ov1 生效，无黑屏
  const atOv1 = resolveActiveVideoCueState(track.cues, 7.0, 1.0);
  assert.equal(atOv1.blackoutActive, false);
  assert.equal(atOv1.activeChapter?.id, 'ch1');
  assert.deepEqual(atOv1.activeOverlays.map((c) => c.id), ['ov1']);

  // showTimeS = 14.5s → videoS = 13.5s：ov2 无 endS，默认持续 3.0s [12, 15) 内生效
  const atOv2 = resolveActiveVideoCueState(track.cues, 14.5, 1.0);
  assert.deepEqual(atOv2.activeOverlays.map((c) => c.id), ['ov2']);

  // showTimeS = 17.0s → videoS = 16.0s：命中区间黑屏 bk1 [15, 18)
  const atBk1 = resolveActiveVideoCueState(track.cues, 17.0, 1.0);
  assert.equal(atBk1.blackoutActive, true);
  assert.equal(atBk1.blackoutCue?.id, 'bk1');

  // showTimeS = 19.5s → videoS = 18.5s：bk1 结束恢复画面
  const afterBk1 = resolveActiveVideoCueState(track.cues, 19.5, 1.0);
  assert.equal(afterBk1.blackoutActive, false);

  // showTimeS = 25.0s → videoS = 24.0s：自动切换到第二幕 ch2
  const atCh2 = resolveActiveVideoCueState(track.cues, 25.0, 1.0);
  assert.equal(atCh2.activeChapter?.id, 'ch2');

  // showTimeS = 55.0s → videoS = 54.0s：命中无 endS 终幕落黑 bk2
  const atBk2 = resolveActiveVideoCueState(track.cues, 55.0, 1.0);
  assert.equal(atBk2.blackoutActive, true);
  assert.equal(atBk2.blackoutCue?.id, 'bk2');

  // 删除卡点不可变
  const afterDel = removeVideoCue(track, 'bk1');
  assert.equal(afterDel.cues.length, track.cues.length - 1);
  assert.equal(afterDel.cues.some((c) => c.id === 'bk1'), false);
});

test('急停/停演/断链强制黑屏决策（evaluateStageOutputSafety fail-closed 优先级）', () => {
  const normal = evaluateStageOutputSafety({
    estopActive: false,
    blackoutOnEstop: true,
    showActive: true,
    playing: true,
    blackoutWhenStopped: true,
    hasMedia: true,
    inRange: true,
    cueBlackout: false,
  });
  assert.deepEqual(normal, { shouldBlackout: false, shouldPause: false, reason: 'none' });

  // 急停 + blackoutOnEstop=true → 立即强制暂停并黑屏
  const estopBlackout = evaluateStageOutputSafety({
    estopActive: true,
    blackoutOnEstop: true,
    showActive: true,
    playing: true,
    hasMedia: true,
    inRange: true,
    cueBlackout: false,
  });
  assert.deepEqual(estopBlackout, { shouldBlackout: true, shouldPause: true, reason: 'estop' });

  // 急停 + blackoutOnEstop=false → 仍强制暂停，不黑屏
  const estopFreeze = evaluateStageOutputSafety({
    estopActive: true,
    blackoutOnEstop: false,
    showActive: true,
    playing: true,
    hasMedia: true,
    inRange: true,
    cueBlackout: false,
  });
  assert.deepEqual(estopFreeze, { shouldBlackout: false, shouldPause: true, reason: 'none' });

  // 回归：停演待机黑屏态下关闭 blackoutOnEstop 后触发急停，绝不可反解除黑屏闪出画面
  const estopWhileStopped = evaluateStageOutputSafety({
    estopActive: true,
    blackoutOnEstop: false,
    showActive: false,
    playing: false,
    blackoutWhenStopped: true,
    hasMedia: true,
    inRange: true,
    cueBlackout: false,
  });
  assert.deepEqual(estopWhileStopped, { shouldBlackout: true, shouldPause: true, reason: 'show-stopped' });

  // 回归：急停 + blackoutOnEstop=false 叠加卡点黑屏/手动黑屏时，保持黑屏且强制暂停
  const estopDuringCueBlackout = evaluateStageOutputSafety({
    estopActive: true,
    blackoutOnEstop: false,
    showActive: true,
    playing: true,
    hasMedia: true,
    inRange: true,
    cueBlackout: true,
  });
  assert.deepEqual(estopDuringCueBlackout, { shouldBlackout: true, shouldPause: true, reason: 'cue-blackout' });

  // 主控断链 → 强制暂停并安全黑屏
  const disc = evaluateStageOutputSafety({
    estopActive: false,
    blackoutOnEstop: true,
    showActive: true,
    playing: true,
    hasMedia: true,
    inRange: true,
    cueBlackout: false,
    disconnected: true,
  });
  assert.deepEqual(disc, { shouldBlackout: true, shouldPause: true, reason: 'disconnected' });

  // 停演态 blackoutWhenStopped=true → 强制黑屏
  const stopped = evaluateStageOutputSafety({
    estopActive: false,
    blackoutOnEstop: true,
    showActive: false,
    playing: false,
    blackoutWhenStopped: true,
    hasMedia: true,
    inRange: true,
    cueBlackout: false,
  });
  assert.deepEqual(stopped, { shouldBlackout: true, shouldPause: true, reason: 'show-stopped' });

  // 黑屏卡点期间保持播放同步推进（区段结束即无跳变恢复画面）
  const cueBk = evaluateStageOutputSafety({
    estopActive: false,
    blackoutOnEstop: true,
    showActive: true,
    playing: true,
    hasMedia: true,
    inRange: true,
    cueBlackout: true,
  });
  assert.deepEqual(cueBk, { shouldBlackout: true, shouldPause: false, reason: 'cue-blackout' });

  // 未到起播时刻 / 已播完 → 暂停并切黑屏
  const outRange = evaluateStageOutputSafety({
    estopActive: false,
    blackoutOnEstop: true,
    showActive: true,
    playing: true,
    hasMedia: true,
    inRange: false,
    cueBlackout: false,
  });
  assert.deepEqual(outRange, { shouldBlackout: true, shouldPause: true, reason: 'out-of-range' });
});

test('BroadcastChannel 同步协议严格运行时校验（同源、合法 blob URL、拒绝脏/恶意消息）', () => {
  assert.equal(STAGE_VIDEO_CHANNEL, 'roboatc-stage-video');
  const origin = 'http://localhost:5173';
  const validBlob = `blob:${origin}/550e8400-e29b-41d4-a716-446655440000`;

  assert.equal(isSameOriginBlobUrl(validBlob, origin), true);
  assert.equal(isSameOriginBlobUrl('blob:https://evil.example/uuid', origin), false);
  assert.equal(isSameOriginBlobUrl('javascript:alert(1)', origin), false);
  assert.equal(isSameOriginBlobUrl('data:video/mp4;base64,AAAA', origin), false);
  assert.equal(isSameOriginBlobUrl('http://localhost:5173/stage.mp4', origin), false);
  assert.equal(isSameOriginBlobUrl(`blob:${origin}/bad id\n`, origin), false);

  const validSync: StageVideoSyncMessage = {
    protocol: STAGE_VIDEO_PROTOCOL,
    v: STAGE_VIDEO_PROTOCOL_VERSION,
    type: 'stage-sync',
    senderId: 'master-1',
    origin,
    seq: 42,
    sentAtMs: 1_700_000_000_000,
    mediaUrl: validBlob,
    mediaRef: 'stage.mp4',
    tShowUs: 12_500_000,
    offsetS: 1.5,
    targetTimeS: 11.0,
    durationS: 60.0,
    fps: 30,
    inRange: true,
    showActive: true,
    playing: true,
    speedScale: 0.75,
    estopActive: false,
    blackoutOnEstop: true,
    blackoutWhenStopped: true,
    manualBlackout: false,
    fitMode: 'contain',
    muted: true,
    volume: 0.8,
    activeOverlayText: 'ACT I',
    activeChapterLabel: '序幕',
    cueBlackout: false,
  };

  const okSync = validateStageVideoMessage(validSync, { expectedOrigin: origin });
  assert.equal(okSync.ok, true);

  // 其他 4 类合法消息
  assert.equal(
    validateStageVideoMessage(
      {
        protocol: STAGE_VIDEO_PROTOCOL,
        v: 1,
        type: 'stage-blackout',
        senderId: 'master-1',
        origin,
        seq: 43,
        sentAtMs: 1_700_000_000_100,
        estopActive: true,
        reason: 'estop',
      },
      { expectedOrigin: origin },
    ).ok,
    true,
  );
  assert.equal(
    validateStageVideoMessage(
      {
        protocol: STAGE_VIDEO_PROTOCOL,
        v: 1,
        type: 'stage-hello',
        senderId: 'stage-1',
        origin,
        seq: 1,
        sentAtMs: 1_700_000_000_200,
      },
      { expectedOrigin: origin },
    ).ok,
    true,
  );
  assert.equal(
    validateStageVideoMessage(
      {
        protocol: STAGE_VIDEO_PROTOCOL,
        v: 1,
        type: 'stage-goodbye',
        role: 'master',
        senderId: 'master-1',
        origin,
        seq: 44,
        sentAtMs: 1_700_000_000_300,
      },
      { expectedOrigin: origin },
    ).ok,
    true,
  );
  assert.equal(
    validateStageVideoMessage(
      {
        protocol: STAGE_VIDEO_PROTOCOL,
        v: 1,
        type: 'stage-ack',
        senderId: 'stage-1',
        origin,
        seq: 2,
        sentAtMs: 1_700_000_000_400,
        actualTimeS: 11.02,
        driftMs: 20,
        blackoutActive: false,
        fullscreen: true,
        mediaReady: true,
        error: null,
      },
      { expectedOrigin: origin },
    ).ok,
    true,
  );

  // 拒绝非同源 origin
  const crossOrigin = validateStageVideoMessage(
    { ...validSync, origin: 'https://evil.example' },
    { expectedOrigin: origin },
  );
  assert.equal(crossOrigin.ok, false);
  if (!crossOrigin.ok) assert.equal(crossOrigin.errorCode, 'origin_mismatch');

  // 拒绝非法/跨源 mediaUrl
  const badUrl = validateStageVideoMessage(
    { ...validSync, mediaUrl: 'javascript:alert(1)' },
    { expectedOrigin: origin },
  );
  assert.equal(badUrl.ok, false);
  if (!badUrl.ok) assert.equal(badUrl.errorCode, 'unsafe_media_url');

  const crossBlob = validateStageVideoMessage(
    { ...validSync, mediaUrl: 'blob:https://other.example/abc' },
    { expectedOrigin: origin },
  );
  assert.equal(crossBlob.ok, false);
  if (!crossBlob.ok) assert.equal(crossBlob.errorCode, 'unsafe_media_url');

  // 拒绝损坏数值 / 协议版本错误 / 未知类型 / 非对象 / 超长叠加文本
  const nanMsg = validateStageVideoMessage({ ...validSync, targetTimeS: Number.NaN }, { expectedOrigin: origin });
  assert.equal(nanMsg.ok, false);
  if (!nanMsg.ok) assert.equal(nanMsg.errorCode, 'invalid_payload');

  const hugeShowClock = validateStageVideoMessage(
    { ...validSync, tShowUs: (VIDEO_MAX_DURATION_S + 100) * 1e6 },
    { expectedOrigin: origin },
  );
  assert.equal(hugeShowClock.ok, false);
  if (!hugeShowClock.ok) assert.equal(hugeShowClock.errorCode, 'invalid_payload');

  const badRate = validateStageVideoMessage({ ...validSync, speedScale: 99 }, { expectedOrigin: origin });
  assert.equal(badRate.ok, false);

  const badVol = validateStageVideoMessage({ ...validSync, volume: 1.5 }, { expectedOrigin: origin });
  assert.equal(badVol.ok, false);

  const badProto = validateStageVideoMessage({ ...validSync, protocol: 'other' }, { expectedOrigin: origin });
  assert.equal(badProto.ok, false);
  if (!badProto.ok) assert.equal(badProto.errorCode, 'invalid_protocol');

  const badVer = validateStageVideoMessage({ ...validSync, v: 99 }, { expectedOrigin: origin });
  assert.equal(badVer.ok, false);
  if (!badVer.ok) assert.equal(badVer.errorCode, 'unsupported_version');

  const badType = validateStageVideoMessage({ ...validSync, type: 'eval-script' }, { expectedOrigin: origin });
  assert.equal(badType.ok, false);
  if (!badType.ok) assert.equal(badType.errorCode, 'unknown_type');

  const hugeOverlay = validateStageVideoMessage(
    { ...validSync, activeOverlayText: 'X'.repeat(600) },
    { expectedOrigin: origin },
  );
  assert.equal(hugeOverlay.ok, false);

  assert.equal(validateStageVideoMessage(null).ok, false);
  assert.equal(validateStageVideoMessage([]).ok, false);
  assert.equal(validateStageVideoMessage('dirty').ok, false);
});

test('向后兼容旧版 showFile VideoTrack { ref, fps } 与损坏持久化字段容错', () => {
  // 旧工程只有 { ref, fps }
  const fromLegacy = normalizeVideoTrackConfig({ ref: 'show-ref.mp4', fps: 29.97 });
  assert.equal(fromLegacy.ref, 'show-ref.mp4');
  assert.equal(fromLegacy.fps, 29.97);
  assert.equal(fromLegacy.offsetS, 0);
  assert.equal(fromLegacy.blackoutOnEstop, true);
  assert.equal(fromLegacy.blackoutWhenStopped, true);
  assert.equal(fromLegacy.fitMode, 'contain');
  assert.deepEqual(fromLegacy.cues, []);

  // 降级回旧结构
  assert.deepEqual(toLegacyVideoTrack(fromLegacy), { ref: 'show-ref.mp4', fps: 29.97 });

  // 损坏字段容错
  const dirty = normalizeVideoTrackConfig({
    ref: '   ',
    fps: -10,
    offsetS: Number.NaN,
    durationS: 999_999,
    widthPx: 99_999,
    heightPx: -1,
    fitMode: 'stretch',
    cues: [
      null,
      { atS: -5, label: 'bad', kind: 'marker' },
      { atS: 3.2, endS: 1.0, label: 'inverted endS', kind: 'invalid' } as unknown as VideoCue,
    ],
  });
  assert.equal(dirty.ref, null);
  assert.equal(dirty.fps, 30);
  assert.equal(dirty.offsetS, 0);
  assert.equal(dirty.durationS, undefined);
  assert.equal(dirty.widthPx, undefined);
  assert.equal(dirty.heightPx, undefined);
  assert.equal(dirty.fitMode, 'contain');
  assert.equal(dirty.cues.length, 1);
  assert.equal(dirty.cues[0]!.kind, 'marker');
  assert.equal(dirty.cues[0]!.endS, undefined);

  // parseCompatibleShowFile 往返：旧版仅 { ref, fps } 无损兼容；新版扩展字段完整保留
  const show = createDemoShow([9001, 9002]);
  const legacyParsed = parseCompatibleShowFile(
    JSON.stringify({
      type: 'roboatc-show-bundle',
      v: 2,
      show,
      video: { ref: 'legacy.mp4', fps: 24 },
    }),
  );
  assert.deepEqual(legacyParsed.elements.video, { ref: 'legacy.mp4', fps: 24 });

  const extParsed = parseCompatibleShowFile(
    JSON.stringify({
      type: 'roboatc-show-bundle',
      v: 2,
      show,
      video: {
        ref: 'led-wall.mp4',
        fps: 30,
        offsetS: 1.5,
        durationS: 58.5,
        blackoutOnEstop: true,
        fitMode: 'cover',
        cues: [{ id: 'c1', atS: 10, endS: 14, label: '幕间黑屏', kind: 'blackout' }],
      },
    }),
  );
  assert.equal(extParsed.elements.video.ref, 'led-wall.mp4');
  assert.equal(extParsed.elements.video.offsetS, 1.5);
  assert.equal(extParsed.elements.video.durationS, 58.5);
  assert.equal(extParsed.elements.video.fitMode, 'cover');
  assert.equal(extParsed.elements.video.cues?.length, 1);
  assert.equal(normalizeVideoTrack(null).ref, null);
});
