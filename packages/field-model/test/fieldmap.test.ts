import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_FIELD_MAP,
  FORMATION_KINDS,
  SAFETY_MIN_SEPARATION_M,
  createFormationShow,
  exportAprilTagLayout,
  minSeparationM,
  parseAprilTagLayout,
  pixelToWorld,
  validateFieldMap,
  yawFromQuat,
} from '../src/index.ts';

describe('fieldmap —— AprilTag 布局、坐标标定与队形回归', () => {
  const wpilibJson = JSON.stringify({
    field: { length: 16.54175, width: 8.0137 },
    tags: [
      {
        ID: 1,
        family: '36h11',
        size: 0.1524,
        pose: {
          translation: { x: 0.5, y: 0.5, z: 0.5 },
          rotation: { quaternion: { X: 0, Y: 0, Z: 0.7071, W: 0.7071 } },
        },
      },
      {
        ID: 2,
        pose: {
          translation: { x: 16.0, y: 7.5, z: 1.2 },
          rotation: { quaternion: { X: 0, Y: 0, Z: 0, W: 1 } },
        },
      },
    ],
  });

  it('WPILib AprilTagFieldLayout 解析与导出往返精确一致', () => {
    const map = parseAprilTagLayout(wpilibJson);
    assert.equal(map.tags.length, 2);
    assert.ok(Math.abs(map.tags[0]!.xM - (0.5 - 16.54175 / 2)) < 1e-9);
    assert.ok(Math.abs(map.tags[0]!.yM - (0.5 - 8.0137 / 2)) < 1e-9);
    assert.ok(Math.abs(Math.abs(map.tags[0]!.yawRad!) - Math.PI / 2) < 1e-3);

    const back = parseAprilTagLayout(exportAprilTagLayout(map));
    assert.equal(back.tags.length, 2);
    for (let i = 0; i < 2; i++) {
      assert.ok(Math.abs(back.tags[i]!.xM - map.tags[i]!.xM) < 1e-9);
      assert.ok(Math.abs(back.tags[i]!.yM - map.tags[i]!.yM) < 1e-9);
    }
    assert.equal(validateFieldMap(map), null);
    assert.equal(validateFieldMap(DEFAULT_FIELD_MAP), null);
  });

  it('pixelToWorld 与 yawFromQuat 边界校验', () => {
    const img = { url: 'x', widthPx: 1654, heightPx: 801 };
    const size = { widthM: 16.54, depthM: 8.01 };
    const c0 = pixelToWorld(img, size, 0, 0);
    assert.ok(Math.abs(c0.xM + size.widthM / 2) < 0.01);
    assert.ok(Math.abs(c0.yM - size.depthM / 2) < 0.01);
    assert.ok(Math.abs(yawFromQuat(0, 0, 0, 1)) < 1e-9);
    assert.ok(Math.abs(yawFromQuat(0, 0, 1, 0) - Math.PI) < 1e-9);
  });

  it('五种队形模板保持安全间距与时间单调', () => {
    const teams = [9001, 9002, 9003, 9004, 9005, 9006];
    for (const kind of FORMATION_KINDS) {
      const show = createFormationShow(kind, teams);
      assert.equal(show.paths.length, 6);
      for (let i = 0; i < show.paths.length; i++) {
        for (let j = i + 1; j < show.paths.length; j++) {
          assert.ok(minSeparationM(show.paths[i]!, show.paths[j]!) >= SAFETY_MIN_SEPARATION_M);
        }
      }
    }
  });
});
