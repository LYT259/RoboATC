package frc.roboatc.show;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

import frc.roboatc.Constants;
import frc.roboatc.show.StageZoneGuard.ZoneKind;
import org.junit.Test;

/**
 * StageZoneGuard 单测（§10.26）：
 *  - StageZoneConfig JSON 解析、`staging` 归一化与损坏输入容错（保留原安全状态）；
 *  - 安全区外框与内洞压边 fail-closed、旋转 OBB 拐角探入硬停、障碍顶点侵入腰部；
 *  - 互动区限速（兼顾单区上限、全局 speedPolicy 与安全阶梯硬上限）；
 *  - 未收到四区配置时安全退回 12×8m 矩形地理围栏。
 */
public final class StageZoneGuardTest {

    /** 标准 12×8m 环形安全区（带内洞 [-5.2,5.2]×[-3.2,3.2]）+ 互动区 + staging(归一化为 entry-exit) */
    static String standardRingStageJson(double policyInterMax, String zoneInterMaxField) {
        String interExtra = zoneInterMaxField == null ? "" : ",\"maxSpeedMps\":" + zoneInterMaxField;
        return """
            {
              "schemaVersion": 1,
              "fieldMapId": "stage-12x8-ring",
              "perimeterClearanceM": 0.15,
              "speedPolicy": {
                "perimeterMaxSpeedMps": 0.5,
                "interactionMaxSpeedMps": %s,
                "entryExitMaxSpeedMps": 0.6
              },
              "zones": [
                {
                  "id": "safety-ring",
                  "kind": "safety",
                  "polygon": [
                    {"xM": -6.0, "yM": -4.0},
                    {"xM": 6.0, "yM": -4.0},
                    {"xM": 6.0, "yM": 4.0},
                    {"xM": -6.0, "yM": 4.0}
                  ],
                  "holes": [[
                    {"xM": -5.2, "yM": -3.2},
                    {"xM": 5.2, "yM": -3.2},
                    {"xM": 5.2, "yM": 3.2},
                    {"xM": -5.2, "yM": 3.2}
                  ]],
                  "maxSpeedMps": 0
                },
                {
                  "id": "interaction-front",
                  "kind": "interaction",
                  "polygon": [
                    {"xM": -5.2, "yM": 1.6},
                    {"xM": 5.2, "yM": 1.6},
                    {"xM": 5.2, "yM": 3.2},
                    {"xM": -5.2, "yM": 3.2}
                  ]%s
                },
                {
                  "id": "backstage-door",
                  "kind": "staging",
                  "polygon": [
                    {"xM": -2.0, "yM": -3.2},
                    {"xM": 2.0, "yM": -3.2},
                    {"xM": 2.0, "yM": -2.0},
                    {"xM": -2.0, "yM": -2.0}
                  ]
                },
                {
                  "id": "performance-main",
                  "kind": "performance",
                  "polygon": [
                    {"xM": -5.2, "yM": -2.0},
                    {"xM": 5.2, "yM": -2.0},
                    {"xM": 5.2, "yM": 1.6},
                    {"xM": -5.2, "yM": 1.6}
                  ]
                }
              ]
            }
            """.formatted(policyInterMax, interExtra);
    }

    @Test
    public void parsesValidConfigAndNormalizesStagingKind() {
        StageZoneGuard guard = new StageZoneGuard();
        assertTrue(guard.updateFromJson(standardRingStageJson(0.8, "0.6")));
        assertTrue(guard.hasActiveConfig());
        assertEquals("", guard.lastError());
        assertEquals(4, guard.activeConfig().zones.size());
        boolean foundNormalizedEntryExit = guard.activeConfig().zones.stream()
            .anyMatch(z -> z.id.equals("backstage-door") && z.kind == ZoneKind.ENTRY_EXIT);
        assertTrue("staging 应归一化为 entry-exit", foundNormalizedEntryExit);
    }

    @Test
    public void rejectsMalformedInvalidInputsAndPreservesPriorSafeConfig() {
        StageZoneGuard guard = new StageZoneGuard();
        assertTrue(guard.updateFromJson(standardRingStageJson(0.8, null)));
        StageZoneGuard.StageZoneConfig original = guard.activeConfig();
        assertNotNull(original);

        // 1. 损坏 JSON
        assertFalse(guard.updateFromJson("{not-json"));
        assertFalse(guard.lastError().isEmpty());
        assertEquals(original, guard.activeConfig());

        // 2. 非有限数值 / 裸 NaN / 合法 JSON 字符串 "NaN" / 零面积共线多边形
        assertFalse(guard.updateFromJson(standardRingStageJson(0.8, null).replace("1.6", "NaN")));
        assertFalse(guard.updateFromJson(standardRingStageJson(0.8, null).replace("1.6", "Infinity")));
        assertFalse(guard.updateFromJson(standardRingStageJson(0.8, null).replace("1.6", "\"NaN\"")));
        String collinear = """
            {
              "schemaVersion": 1,
              "speedPolicy": {"perimeterMaxSpeedMps": 0.5, "interactionMaxSpeedMps": 0.8, "entryExitMaxSpeedMps": null},
              "zones": [{
                "id": "safety-line",
                "kind": "safety",
                "polygon": [{"xM": 0, "yM": 0}, {"xM": 1, "yM": 0}, {"xM": 2, "yM": 0}]
              }]
            }
            """;
        assertFalse(guard.updateFromJson(collinear));
        assertEquals(original, guard.activeConfig());

        // 3. 顶点数 < 3
        String twoVertices = """
            {
              "schemaVersion": 1,
              "speedPolicy": {"perimeterMaxSpeedMps": 0.5, "interactionMaxSpeedMps": 0.8, "entryExitMaxSpeedMps": null},
              "zones": [{
                "id": "safety-bad",
                "kind": "safety",
                "polygon": [{"xM": 0, "yM": 0}, {"xM": 1, "yM": 0}]
              }]
            }
            """;
        assertFalse(guard.updateFromJson(twoVertices));
        assertEquals(original, guard.activeConfig());

        // 4. 缺少 safety 区
        String missingSafety = """
            {
              "schemaVersion": 1,
              "speedPolicy": {"perimeterMaxSpeedMps": 0.5, "interactionMaxSpeedMps": 0.8, "entryExitMaxSpeedMps": null},
              "zones": [{
                "id": "perf-only",
                "kind": "performance",
                "polygon": [{"xM": -2, "yM": -2}, {"xM": 2, "yM": -2}, {"xM": 2, "yM": 2}, {"xM": -2, "yM": 2}]
              }]
            }
            """;
        assertFalse(guard.updateFromJson(missingSafety));
        assertTrue(guard.lastError().contains("safety"));
        assertEquals(original, guard.activeConfig());

        // 5. 非法 speedPolicy（interactionMaxSpeedMps <= 0）
        assertFalse(guard.updateFromJson(standardRingStageJson(0.0, null)));
        assertFalse(guard.updateFromJson(standardRingStageJson(-0.5, null)));
        assertEquals(original, guard.activeConfig());

        // 6. 试图通过 ruleOverride 放宽 safety 区禁入
        String bypassSafety = """
            {
              "schemaVersion": 1,
              "speedPolicy": {"perimeterMaxSpeedMps": 0.5, "interactionMaxSpeedMps": 0.8, "entryExitMaxSpeedMps": null},
              "zones": [{
                "id": "safety-bypass",
                "kind": "safety",
                "polygon": [{"xM": -6, "yM": -4}, {"xM": 6, "yM": -4}, {"xM": 6, "yM": 4}, {"xM": -6, "yM": 4}],
                "ruleOverride": {"entry": "allow", "maxSpeedMps": 1.0}
              }]
            }
            """;
        assertFalse(guard.updateFromJson(bypassSafety));
        assertEquals(original, guard.activeConfig());
    }

    @Test
    public void safetyHoleBoundaryFailClosedAndRotatedObbCornerIntrusionHardStops() {
        StageZoneGuard guard = new StageZoneGuard();
        assertTrue(guard.updateFromJson(standardRingStageJson(0.8, null)));

        // 舞台中心（严格在内洞内部）：允许且不限速（P3 下为 MAX_SPEED_MPS）
        StageZoneGuard.Evaluation centerEval = guard.evaluate(0.0, 0.0, 0.0, 1.0);
        assertTrue(centerEval.allowed);
        assertFalse(centerEval.safetyViolation);
        assertFalse(centerEval.interactionLimited);
        assertEquals(Constants.MAX_SPEED_MPS, centerEval.effectiveSpeedLimitMps, 1e-9);

        // 车长 0.9m（半长 0.45m），heading=0 时中心 x=4.75 的前缘正好压在内洞边界 x=5.20 上 → fail-closed 判违例
        StageZoneGuard.Evaluation onHoleEdge = guard.evaluate(4.75, 0.0, 0.0, 1.0);
        assertFalse("压在内洞边界必须 fail-closed 判违例", onHoleEdge.allowed);
        assertTrue(onHoleEdge.safetyViolation);
        assertEquals(0.0, onHoleEdge.effectiveSpeedLimitMps, 1e-9);
        assertEquals("safety-ring", onHoleEdge.violatedZoneId);
        assertFalse(onHoleEdge.faultMessage.isEmpty());

        // 中心 x=4.65：heading=0 时前缘 5.10 < 5.20 安全；旋转 45° 后拐角 x ≈ 5.251 > 5.20 探入安全区 → 硬停
        StageZoneGuard.Evaluation straightSafe = guard.evaluate(4.65, 0.0, 0.0, 1.0);
        assertTrue("未旋转前距内洞边仍有 0.10m 净距，应合法", straightSafe.allowed);

        StageZoneGuard.Evaluation rotatedIntrusion = guard.evaluate(4.65, 0.0, Math.PI / 4.0, 1.0);
        assertFalse("旋转后 OBB 拐角探入安全区必须硬停", rotatedIntrusion.allowed);
        assertTrue(rotatedIntrusion.safetyViolation);
        assertEquals(0.0, rotatedIntrusion.effectiveSpeedLimitMps, 1e-9);
        assertEquals("safety-ring", rotatedIntrusion.violatedZoneId);

        // 越出舞台外框同样硬停
        StageZoneGuard.Evaluation outsideOuter = guard.evaluate(6.5, 0.0, 0.0, 1.0);
        assertFalse(outsideOuter.allowed);
        assertEquals(0.0, outsideOuter.effectiveSpeedLimitMps, 1e-9);
    }

    @Test
    public void safetyPolygonCornerProtrudingIntoObbSideIsCaught() {
        // 构造一个细小安全柱，其顶点刺入 OBB 侧面而 OBB 四角与中心均在柱外
        String pillarJson = """
            {
              "schemaVersion": 1,
              "speedPolicy": {"perimeterMaxSpeedMps": 0.5, "interactionMaxSpeedMps": 0.8, "entryExitMaxSpeedMps": null},
              "zones": [{
                "id": "safety-pillar",
                "kind": "safety",
                "polygon": [
                  {"xM": 0.0, "yM": 0.35},
                  {"xM": 0.1, "yM": 1.0},
                  {"xM": -0.1, "yM": 1.0}
                ]
              }]
            }
            """;
        StageZoneGuard guard = new StageZoneGuard();
        assertTrue(guard.updateFromJson(pillarJson));
        // 车体中心 (0, 0), heading=0 → OBB 为 [-0.45,0.45]×[-0.40,0.40]，安全柱尖点 (0, 0.35) 位于车体内
        StageZoneGuard.Evaluation ev = guard.evaluate(0.0, 0.0, 0.0, 1.0);
        assertFalse("障碍顶点刺入车体腰部必须拦截", ev.allowed);
        assertTrue(ev.safetyViolation);
        assertEquals("safety-pillar", ev.violatedZoneId);
    }

    @Test
    public void interactionZoneTightensSpeedCapAndNeverExceedsLadderLimit() {
        StageZoneGuard guard = new StageZoneGuard();
        // speedPolicy=0.8, 单区=0.55 → 有效互动区上限 0.55
        assertTrue(guard.updateFromJson(standardRingStageJson(0.8, "0.55")));

        // 车在互动区中心 (0, 2.4)，P3(1.0) 下限速收紧至 0.55
        StageZoneGuard.Evaluation p3 = guard.evaluate(0.0, 2.4, 0.0, 1.0);
        assertTrue(p3.allowed);
        assertTrue(p3.interactionLimited);
        assertEquals(0.55, p3.effectiveSpeedLimitMps, 1e-9);

        // P2(0.25) 下 baseMax = 1.5*0.25 = 0.375 < 0.55 → 不得突破阶梯上限 0.375
        StageZoneGuard.Evaluation p2 = guard.evaluate(0.0, 2.4, 0.0, 0.25);
        assertTrue(p2.allowed);
        assertTrue(p2.interactionLimited);
        assertEquals(Constants.MAX_SPEED_MPS * 0.25, p2.effectiveSpeedLimitMps, 1e-9);

        // P1(0.05) 下 baseMax = 0.075 → 严格保持 0.075
        StageZoneGuard.Evaluation p1 = guard.evaluate(0.0, 2.4, 0.0, 0.05);
        assertTrue(p1.allowed);
        assertEquals(Constants.MAX_SPEED_MPS * 0.05, p1.effectiveSpeedLimitMps, 1e-9);

        // 单区未设 maxSpeedMps 时使用 speedPolicy.interactionMaxSpeedMps=0.8
        assertTrue(guard.updateFromJson(standardRingStageJson(0.8, null)));
        StageZoneGuard.Evaluation policyOnly = guard.evaluate(0.0, 2.4, 0.0, 1.0);
        assertTrue(policyOnly.allowed);
        assertEquals(0.8, policyOnly.effectiveSpeedLimitMps, 1e-9);
    }

    @Test
    public void fallsBackToLegacyRectangularGeofenceWhenNoZonesReceived() {
        StageZoneGuard guard = new StageZoneGuard();
        assertFalse(guard.hasActiveConfig());

        double fenceX = Constants.STAGE_WIDTH_M / 2.0 - Constants.GEOFENCE_RADIUS_M - Constants.GEOFENCE_MARGIN_M;
        double fenceY = Constants.STAGE_DEPTH_M / 2.0 - Constants.GEOFENCE_RADIUS_M - Constants.GEOFENCE_MARGIN_M;

        StageZoneGuard.Evaluation inside = guard.evaluate(fenceX - 0.01, fenceY - 0.01, 0.0, 1.0);
        assertTrue(inside.allowed);
        assertTrue(inside.usedLegacyFallback);
        assertEquals(Constants.MAX_SPEED_MPS, inside.effectiveSpeedLimitMps, 1e-9);

        StageZoneGuard.Evaluation outside = guard.evaluate(fenceX + 0.05, 0.0, 0.0, 1.0);
        assertFalse(outside.allowed);
        assertTrue(outside.usedLegacyFallback);
        assertEquals(0.0, outside.effectiveSpeedLimitMps, 1e-9);
        assertTrue(outside.faultMessage.contains("围栏"));
    }
}
