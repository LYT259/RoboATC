/**
 * demoShowTemplate.test.ts —— Stage 5 首版 2.5 分钟 6 机示范演出剧本模板单元测试。
 *
 * 覆盖：
 *  1. 6 机（9001–9006）轨迹完整性、航点单调时间戳、150s 总时长与 4 段编排；
 *  2. 全车身保险杠安全裕度（0.15m）OBB-SAT 干涉校验：0 物理碰撞、0 裕度侵入、0 安全区入侵；
 *  3. 舞台四区限速合规（表演区高速穿梭 + 互动区严格低速 ≤ 0.8 m/s + 巡边路径安全）；
 *  4. `parseCompatibleShowFile` JSON 序列化往返无损与四要素零告警；
 *  5. 音频轨（marker/hold/mech/segment）与视频轨（chapter/overlay/blackout）卡点合法性及区间触发；
 *  6. 离线示范 WAV 节拍音轨纯函数（确定性、RIFF/WAVE 头部、静音模式、波形峰值解算）。
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_BUMPER_MARGIN_M,
  DEFAULT_FOOTPRINT,
  DEFAULT_STAGE,
  PerimeterCheckEngine,
  PerimeterSimDriver,
  buildInterferenceInputsFromShow,
  checkMultiRobotInterference,
  collectTriggeredCues,
  collectTriggeredVideoCues,
  computeWaveformPeaks,
  evaluateRobotPoseInZones,
  evaluateShowInZones,
  evaluateStageOutputSafety,
  isSupportedAudioFilename,
  isSupportedVideoFilename,
  parseCompatibleShowFile,
  resolveActiveVideoCueState,
  sampleRobotPoseAt,
  validateFourElements,
  verifyPerimeterPaths,
} from '../src/index.ts';
import {
  SHOWCASE_DEFAULT_TEAMS,
  SHOWCASE_DURATION_S,
  SHOWCASE_DURATION_US,
  SHOWCASE_SEGMENTS,
  SHOWCASE_SHOW_ID,
  buildShowcaseShowTemplate,
  decodeShowcaseWavPcmFloat,
  generateShowcaseClickTrackWav,
  parseShowcaseWavHeader,
} from '../src/demoShowTemplate.ts';
import { isPerimeterReadyToStart } from '@roboatc/show-protocol';

describe('demoShowTemplate —— Stage 5 首版 2.5 分钟 6 机示范演出工程模板', () => {
  const tpl = buildShowcaseShowTemplate();

  it('1. 6 机（9001–9006）轨迹长度、严格单调时间、150s 总时长与 4 段编排完备', () => {
    assert.equal(tpl.showId, SHOWCASE_SHOW_ID);
    assert.deepEqual(tpl.teams, [...SHOWCASE_DEFAULT_TEAMS]);
    assert.equal(tpl.elements.show.durationShowUs, SHOWCASE_DURATION_US);
    assert.equal(tpl.elements.show.paths.length, 6);
    assert.equal(tpl.segments.length, 4);
    assert.equal(tpl.segments[0]!.startS, 0);
    assert.equal(tpl.segments[3]!.endS, SHOWCASE_DURATION_S);

    for (let s = 1; s < tpl.segments.length; s++) {
      assert.equal(
        tpl.segments[s]!.startS,
        tpl.segments[s - 1]!.endS,
        `第 ${s} 幕应紧接前一幕无时间空洞`,
      );
    }

    for (const path of tpl.elements.show.paths) {
      assert.ok(path.waypoints.length >= 16, `R${path.robot} 航点数应 ≥ 16，实得 ${path.waypoints.length}`);
      assert.equal(path.waypoints[0]!.tShowUs, 0, `R${path.robot} 必须自 0s 起步`);
      assert.equal(
        path.waypoints[path.waypoints.length - 1]!.tShowUs,
        SHOWCASE_DURATION_US,
        `R${path.robot} 必须收尾于 150s`,
      );

      let pathLengthM = 0;
      for (let i = 1; i < path.waypoints.length; i++) {
        const prev = path.waypoints[i - 1]!;
        const curr = path.waypoints[i]!;
        assert.ok(
          curr.tShowUs > prev.tShowUs,
          `R${path.robot} 航点 #${i} 时间必须严格递增（${prev.tShowUs} < ${curr.tShowUs}）`,
        );
        pathLengthM += Math.hypot(curr.xM - prev.xM, curr.yM - prev.yM);
      }
      assert.ok(pathLengthM > 14, `R${path.robot} 150s 有效编排里程应 > 14m，实得 ${pathLengthM.toFixed(2)}m`);

      // 首尾归位一致，方便连续循环彩排
      const first = path.waypoints[0]!;
      const last = path.waypoints[path.waypoints.length - 1]!;
      assert.ok(
        Math.hypot(last.xM - first.xM, last.yM - first.yM) < 1e-3,
        `R${path.robot} 终场返场应归位至初始待命位`,
      );
    }
  });

  it('2. 全车身保险杠安全裕度（0.15m）OBB-SAT 干涉校验：50Hz 零物理碰撞、零裕度侵入、零安全区入侵', () => {
    const footprints = new Map(tpl.teams.map((t) => [t, DEFAULT_FOOTPRINT]));
    const inputs = buildInterferenceInputsFromShow(tpl.elements.show, footprints);
    const report = checkMultiRobotInterference(inputs, {
      marginM: DEFAULT_BUMPER_MARGIN_M,
      marginMode: 'shared-clearance',
      sampleIntervalS: 0.02, // 50Hz 全时段高密采样（7501 帧 × 15 车对）
      stage: DEFAULT_STAGE,
      stageZones: tpl.stageZones,
      zoneMode: 'show',
      allowEntryExitTransit: false,
    });

    assert.equal(report.ok, true, `期望零冲突零越界，实得冲突 ${report.conflicts.length} / 分区违例 ${report.zoneViolations.length}`);
    assert.equal(report.durationS, SHOWCASE_DURATION_S);
    assert.equal(report.pairs.length, 15);
    assert.equal(report.conflicts.length, 0);
    assert.equal(report.zoneViolations.length, 0);
    assert.equal(report.maxPenetrationDepthM, 0);
    assert.ok(
      report.minActualClearanceM >= DEFAULT_BUMPER_MARGIN_M + 0.1,
      `全队最小物理保险杠净距应有充裕安全余量（≥ 0.25m），实得 ${report.minActualClearanceM.toFixed(3)}m`,
    );

    for (const pair of report.pairs) {
      assert.equal(pair.status, 'safe');
      assert.equal(pair.earliestPhysicalCollisionTimeS, null);
      assert.equal(pair.earliestConflictTimeS, null);
    }
    for (const za of report.zoneAudits) {
      assert.equal(za.ok, true);
      assert.equal(za.violationCount, 0);
      assert.ok(
        za.minSafetyClearanceM >= DEFAULT_BUMPER_MARGIN_M + 0.1,
        `R${za.robot} 距安全区最小净距应 ≥ 0.25m，实得 ${za.minSafetyClearanceM.toFixed(3)}m`,
      );
    }
  });

  it('3. 舞台四区限速与巡边路径校验：二幕高速表演区 + 三幕全队低速互动区（≤ 0.8 m/s）+ 动态巡边门禁通过', () => {
    const zoneEval = evaluateShowInZones(tpl.elements.show, tpl.stageZones, {
      stage: DEFAULT_STAGE,
      footprint: DEFAULT_FOOTPRINT,
      mode: 'show',
      sampleStepM: 0.05,
      checkCornerRotation: true,
    });
    assert.equal(zoneEval.ok, true, `四区评估应零违例，实得 ${zoneEval.violations.length}`);

    // 验证全部 6 台机器人均进入互动区，且互动区内观测速度远低于 0.8 m/s 上限
    const interactionCap = tpl.stageZones.speedPolicy.interactionMaxSpeedMps;
    let maxInteractionSpeed = 0;
    let maxPerformanceSpeed = 0;

    for (const path of tpl.elements.show.paths) {
      let enteredInteraction = false;
      for (let i = 1; i < path.waypoints.length; i++) {
        const a = path.waypoints[i - 1]!;
        const b = path.waypoints[i]!;
        const dtS = (b.tShowUs - a.tShowUs) / 1e6;
        const speed = dtS > 0 ? Math.hypot(b.xM - a.xM, b.yM - a.yM) / dtS : 0;
        const midPose = sampleRobotPoseAt(path, Math.round((a.tShowUs + b.tShowUs) / 2))!;
        const ev = evaluateRobotPoseInZones(midPose, tpl.stageZones, {
          stage: DEFAULT_STAGE,
          footprint: DEFAULT_FOOTPRINT,
          mode: 'show',
        });
        assert.equal(ev.allowed, true);
        if (ev.occupiedKinds.includes('interaction')) {
          enteredInteraction = true;
          maxInteractionSpeed = Math.max(maxInteractionSpeed, speed);
          assert.ok(
            speed <= interactionCap,
            `R${path.robot} 互动区段速度 ${speed.toFixed(3)}m/s 超过限速 ${interactionCap}m/s`,
          );
        } else if (ev.occupiedKinds.includes('performance')) {
          maxPerformanceSpeed = Math.max(maxPerformanceSpeed, speed);
        }
      }
      assert.equal(enteredInteraction, true, `R${path.robot} 三幕必须进入观众互动区完成低速致意`);
    }

    assert.ok(maxInteractionSpeed > 0.05 && maxInteractionSpeed <= 0.3, `互动区速度应平滑低速，实得 ${maxInteractionSpeed.toFixed(3)}m/s`);
    assert.ok(maxPerformanceSpeed > interactionCap, `二幕表演区应体现高于互动区限速的演出速度，实得 ${maxPerformanceSpeed.toFixed(3)}m/s`);

    // 巡边静态几何校验 + PerimeterCheckEngine 动态巡边闭环门禁通过
    const perimReport = verifyPerimeterPaths(tpl.elements.perimeterPaths, tpl.stageZones, {
      stage: DEFAULT_STAGE,
      footprint: DEFAULT_FOOTPRINT,
    });
    assert.equal(perimReport.ok, true, `巡边校验失败：${perimReport.errors.join('；')}`);

    const engine = new PerimeterCheckEngine({
      showId: tpl.showId,
      teams: tpl.teams,
      stageOrMap: tpl.field,
      stageZones: tpl.stageZones,
      initialNowMs: 1000,
    });
    const driver = new PerimeterSimDriver(engine);
    let nowMs = 1000;
    let snap = driver.start(nowMs);
    for (let k = 0; k < 300 && snap.state === 'running'; k++) {
      nowMs += 400;
      snap = driver.step({ dtS: 0.4, nowMs });
    }
    assert.equal(snap.state, 'passed');
    assert.equal(snap.readyToStart, true);
    assert.equal(isPerimeterReadyToStart(snap.summary, tpl.teams), true);
  });

  it('4. parseCompatibleShowFile 序列化往返无损 & 四要素零告警', () => {
    const json = JSON.stringify(tpl.bundle);
    const parsed = parseCompatibleShowFile(json);

    assert.equal(parsed.sourceFormat, 'roboatc-bundle');
    assert.equal(parsed.hasExplicitStageZones, true);
    assert.equal(parsed.elements.show.id, tpl.showId);
    assert.equal(parsed.elements.show.durationShowUs, SHOWCASE_DURATION_US);
    assert.equal(parsed.elements.show.paths.length, 6);
    assert.deepEqual(parsed.elements.show.paths, tpl.elements.show.paths);
    assert.deepEqual(parsed.elements.audio, tpl.elements.audio);
    assert.deepEqual(parsed.elements.video, tpl.elements.video);
    assert.deepEqual(parsed.elements.perimeterPaths, tpl.elements.perimeterPaths);
    assert.deepEqual(parsed.elements.stageZones, tpl.stageZones);
    assert.ok(parsed.field !== undefined);
    assert.deepEqual(parsed.stage, DEFAULT_STAGE);

    const issues = validateFourElements(parsed.elements, tpl.teams, {
      stage: parsed.stage,
      footprint: DEFAULT_FOOTPRINT,
      verifyPerimeterSafety: true,
    });
    assert.deepEqual(issues, []);
  });

  it('5. 同步音频轨（marker/hold/mech/segment）与视频轨（chapter/overlay/blackout）卡点合法性及触发', () => {
    const { audio, video } = tpl.elements;

    // 音频轨扩展名、时长与全部 4 类动作齐全
    assert.ok(audio.ref !== null && isSupportedAudioFilename(audio.ref));
    assert.equal(audio.offsetS, 0);
    assert.equal(audio.durationS, SHOWCASE_DURATION_S);
    const audioActions = new Set(audio.cues.map((c) => c.action));
    assert.equal(audioActions.has('marker'), true);
    assert.equal(audioActions.has('hold'), true);
    assert.equal(audioActions.has('mech'), true);
    assert.equal(audioActions.has('segment'), true);

    for (let i = 0; i < audio.cues.length; i++) {
      const c = audio.cues[i]!;
      assert.ok(c.atS >= 0 && c.atS <= SHOWCASE_DURATION_S, `音频卡点 ${c.id} 时刻越界`);
      if (i > 0) assert.ok(c.atS >= audio.cues[i - 1]!.atS, '音频卡点应按时间升序');
    }

    // 全程扫描应精确触发全部音频卡点且不重复不遗漏
    const firedAudio = collectTriggeredCues(audio.cues, -0.001, SHOWCASE_DURATION_S, audio.offsetS);
    assert.equal(firedAudio.length, audio.cues.length);

    // 视频轨扩展名、安全黑屏策略、分辨率与 chapter/overlay/blackout 齐全
    assert.ok(video.ref !== null && isSupportedVideoFilename(video.ref));
    assert.equal(video.fps, 30);
    assert.equal(video.offsetS, 0);
    assert.equal(video.durationS, SHOWCASE_DURATION_S);
    assert.equal(video.blackoutOnEstop, true);
    assert.equal(video.blackoutWhenStopped, true);
    const vCues = video.cues ?? [];
    const videoKinds = new Set(vCues.map((c) => c.kind));
    assert.equal(videoKinds.has('chapter'), true);
    assert.equal(videoKinds.has('overlay'), true);
    assert.equal(videoKinds.has('blackout'), true);

    for (const c of vCues) {
      assert.ok(c.atS >= 0 && c.atS <= SHOWCASE_DURATION_S, `视频卡点 ${c.id} 起点越界`);
      if (c.endS !== undefined) {
        assert.ok(c.endS > c.atS && c.endS <= SHOWCASE_DURATION_S, `视频卡点 ${c.id} 区间非法`);
      }
    }

    const firedVideo = collectTriggeredVideoCues(vCues, -0.001, SHOWCASE_DURATION_S, video.offsetS ?? 0);
    assert.equal(firedVideo.length, vCues.length);

    // 抽样核验各幕章节、字幕与暗场黑屏状态
    const atAct1Overlay = resolveActiveVideoCueState(vCues, 5.0, 0);
    assert.equal(atAct1Overlay.activeChapter?.id, 'vcue-ch-1');
    assert.equal(atAct1Overlay.activeOverlays.length, 1);
    assert.equal(atAct1Overlay.blackoutActive, false);

    const atTransitionBlackout = resolveActiveVideoCueState(vCues, 23.0, 0);
    assert.equal(atTransitionBlackout.blackoutActive, true);
    assert.equal(atTransitionBlackout.blackoutCue?.id, 'vcue-bo-1');

    const atAct3 = resolveActiveVideoCueState(vCues, 85.0, 0);
    assert.equal(atAct3.activeChapter?.id, 'vcue-ch-3');
    assert.equal(atAct3.activeOverlays.length, 1);

    const atOutroBlackout = resolveActiveVideoCueState(vCues, 148.5, 0);
    assert.equal(atOutroBlackout.blackoutActive, true);

    // 急停时无论当前是否在非黑屏区段都强制黑屏并暂停
    const estopDecision = evaluateStageOutputSafety({
      estopActive: true,
      blackoutOnEstop: video.blackoutOnEstop ?? true,
      showActive: true,
      playing: true,
      hasMedia: true,
      inRange: true,
      cueBlackout: false,
    });
    assert.equal(estopDecision.shouldBlackout, true);
    assert.equal(estopDecision.shouldPause, true);
    assert.equal(estopDecision.reason, 'estop');
  });

  it('6. 离线示范 WAV 节拍音轨纯函数：确定性输出、合法 PCM 头部、波形峰值与纯静音模式', () => {
    const cueTimes = tpl.elements.audio.cues.map((c) => c.atS);
    const wavA = generateShowcaseClickTrackWav({
      durationS: 8,
      sampleRateHz: 8000,
      bpm: 120,
      cueTimesS: cueTimes,
    });
    const wavB = generateShowcaseClickTrackWav({
      durationS: 8,
      sampleRateHz: 8000,
      bpm: 120,
      cueTimesS: cueTimes,
    });
    assert.deepEqual(wavA, wavB, '相同参数必须产出逐字节一致的确定性 WAV 缓冲区');

    const hdr = parseShowcaseWavHeader(wavA);
    assert.equal(hdr.riffId, 'RIFF');
    assert.equal(hdr.waveId, 'WAVE');
    assert.equal(hdr.audioFormat, 1);
    assert.equal(hdr.numChannels, 1);
    assert.equal(hdr.sampleRateHz, 8000);
    assert.equal(hdr.bitsPerSample, 16);
    assert.equal(hdr.durationS, 8);
    assert.equal(hdr.dataByteLength, 8 * 8000 * 2);

    const pcm = decodeShowcaseWavPcmFloat(wavA);
    const peaks = computeWaveformPeaks(pcm, 32);
    assert.equal(peaks.length, 32);
    assert.ok(peaks.some((p) => p > 0.5), '节拍音轨应具备清晰波形峰值');
    assert.ok(peaks.every((p) => p >= 0 && p <= 1));

    // 纯静音合法 WAV 模式
    const silentWav = generateShowcaseClickTrackWav({
      durationS: 2,
      sampleRateHz: 8000,
      silent: true,
    });
    const silentPcm = decodeShowcaseWavPcmFloat(silentWav);
    assert.ok(silentPcm.every((s) => s === 0));

    // 全长 150s WAV 快速合成校验
    const fullWav = generateShowcaseClickTrackWav({ durationS: SHOWCASE_DURATION_S, sampleRateHz: 8000 });
    const fullHdr = parseShowcaseWavHeader(fullWav);
    assert.equal(fullHdr.durationS, SHOWCASE_DURATION_S);
  });

  it('7. 子机队数量（2~6 机）与非法输入容错（fail-closed）', () => {
    const quad = buildShowcaseShowTemplate({ teams: [9001, 9002, 9003, 9004] });
    assert.equal(quad.elements.show.paths.length, 4);
    assert.equal(quad.interference?.ok, true);

    assert.throws(() => buildShowcaseShowTemplate({ teams: [] }), /1~6/);
    assert.throws(() => buildShowcaseShowTemplate({ teams: [9001, 9001] }), /重复/);
    assert.throws(
      () => buildShowcaseShowTemplate({ teams: [9001, 9002, 9003, 9004, 9005, 9006, 9007] }),
      /1~6/,
    );
    assert.throws(() => generateShowcaseClickTrackWav({ durationS: 0 }), /时长非法/);
    assert.throws(() => generateShowcaseClickTrackWav({ sampleRateHz: 100 }), /采样率非法/);
  });
});
