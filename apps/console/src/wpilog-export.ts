/**
 * JSONL → WPILOG 转换器（ADR-0006 决策 3:浏览器阶段做转换导出）。
 * 支持 pose / health / ds / show / mech / note / ladder，并锚定单一参考机去重 showClock/s。
 */
import { LADDER_SCALE, type RobotHealth, type RobotId, type ShowLogRecord } from '@roboatc/show-protocol';
import { WpilogWriter, POSE2D_SCHEMA, TRANSLATION2D_SCHEMA, ROTATION2D_SCHEMA } from './wpilog.ts';

interface HealthCache {
  dsLinked?: boolean;
  enabled?: boolean;
  estopped?: boolean;
  clockLinked?: boolean;
  showState?: string;
}

const SHOW_CLOCK_FAILOVER_MS = 500;

export function jsonlToWpilog(jsonl: string): Blob | null {
  const writer = new WpilogWriter('RoboATC show log');
  writer.addSchema('Pose2d', POSE2D_SCHEMA);
  writer.addSchema('Translation2d', TRANSLATION2D_SCHEMA);
  writer.addSchema('Rotation2d', ROTATION2D_SCHEMA);

  const entryIds = new Map<string, number>();
  const id = (name: string, type: string): number => {
    let v = entryIds.get(name);
    if (v === undefined) entryIds.set(name, (v = writer.addEntry(name, type)));
    return v;
  };

  const healthCache = new Map<RobotId, HealthCache>();
  let clockRobot: RobotId | null = null;
  let lastClockRecMs = -Infinity;
  let lastClockShowUs = -Infinity;

  for (const line of jsonl.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    let rec: ShowLogRecord;
    try {
      rec = JSON.parse(s) as ShowLogRecord;
    } catch {
      continue;
    }
    if (rec.type === 'meta') continue;
    const tRecMs = (rec as { tRecMs?: number }).tRecMs;
    if (typeof tRecMs !== 'number' || !Number.isFinite(tRecMs)) continue;
    const tsUs = Math.max(0, Math.round(tRecMs * 1000));

    if (rec.type === 'pose') {
      writer.appendPose2d(id(`${rec.robot}/Pose2d`, 'struct:Pose2d'), tsUs, rec.xM, rec.yM, rec.headingRad);
      writer.appendDoubleArray(id(`${rec.robot}/pose`, 'double[]'), tsUs, [rec.tShowUs / 1e6, rec.xM, rec.yM, rec.headingRad]);
      if (clockRobot === null || (rec.robot !== clockRobot && tRecMs - lastClockRecMs > SHOW_CLOCK_FAILOVER_MS)) {
        clockRobot = rec.robot;
      }
      if (rec.robot === clockRobot && rec.tShowUs !== lastClockShowUs) {
        writer.appendDouble(id('showClock/s', 'double'), tsUs, rec.tShowUs / 1e6);
        lastClockRecMs = tRecMs;
        lastClockShowUs = rec.tShowUs;
      }
    } else if (rec.type === 'health') {
      const h: RobotHealth = rec.health;
      const c = healthCache.get(rec.robot) ?? {};
      for (const k of ['dsLinked', 'enabled', 'estopped', 'clockLinked'] as const) {
        if (c[k] !== h[k]) {
          writer.appendBoolean(id(`${rec.robot}/${k}`, 'boolean'), tsUs, h[k]);
          c[k] = h[k];
        }
      }
      if (c.showState !== h.showState) {
        writer.appendString(id(`${rec.robot}/showState`, 'string'), tsUs, h.showState);
        c.showState = h.showState;
      }
      healthCache.set(rec.robot, c);
    } else if (rec.type === 'ds') {
      writer.appendDouble(id(`${rec.team}/batteryVolts`, 'double'), tsUs, rec.batteryVolts);
    } else if (rec.type === 'show') {
      writer.appendString(id('show/events', 'string'), tsUs, rec.event);
    } else if (rec.type === 'mech' && rec.channel && Number.isFinite(rec.value)) {
      writer.appendDouble(id(`${rec.robot}/mech/${rec.channel}`, 'double'), tsUs, rec.value);
    } else if (rec.type === 'note' && typeof rec.text === 'string') {
      writer.appendString(id('show/notes', 'string'), tsUs, rec.text);
    } else if (rec.type === 'ladder') {
      writer.appendString(id('safety/ladderLevel', 'string'), tsUs, rec.level);
      writer.appendString(id('safety/ladderEvent', 'string'), tsUs, rec.event);
      const scale = LADDER_SCALE[rec.level];
      if (Number.isFinite(scale)) writer.appendDouble(id('safety/ladderScale', 'double'), tsUs, scale);
    }
  }
  return writer.finish();
}
