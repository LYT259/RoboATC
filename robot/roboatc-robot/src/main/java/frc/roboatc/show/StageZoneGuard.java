package frc.roboatc.show;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import edu.wpi.first.networktables.NetworkTableInstance;
import edu.wpi.first.networktables.PubSubOption;
import edu.wpi.first.networktables.StringSubscriber;
import frc.roboatc.Constants;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

/**
 * 舞台四区接收、容错解析与全车身 OBB 安全守卫（§10.26）。
 *
 * 契约对齐 `@roboatc/show-protocol`（`StageZoneConfig`）与 `@roboatc/field-model`（`stageZones.ts`）：
 *  - 订阅 `/roboatc/stage/zones`；
 *  - 损坏 JSON、非有限数值、顶点数 < 3、零面积多边形、缺 `safety` 区或非法 `speedPolicy` 一律安全拒绝，
 *    保留原有效安全状态并记录错误，绝不崩溃；
 *  - 全车身 OBB（`ROBOT_LENGTH_M × ROBOT_WIDTH_M`）判定，含中心、四角与边；内洞采用严格内部排除，
 *    压在内洞边界上按安全区 fail-closed 判违例；
 *  - 触及或进入 `safety` 安全区：立即硬停（限速 0）并上报明确 fault；
 *  - 进入 `interaction` 互动区：驱动速度上限收紧至 `min(MAX_SPEED_MPS * ladderScale, effectiveInteractionLimitMps)`；
 *  - 未收到有效四区配置时，安全退回 12×8m 矩形地理围栏（`GEOFENCE_RADIUS_M + GEOFENCE_MARGIN_M`）。
 */
public final class StageZoneGuard {
    public static final int SUPPORTED_SCHEMA_VERSION = 1;

    private static final double EPS = 1e-9;
    private static final double DIST_EPS = 1e-7;
    private static final double AREA_EPS = 1e-9;

    private static final ObjectMapper MAPPER = new ObjectMapper();

    public enum ZoneKind {
        PERFORMANCE,
        INTERACTION,
        SAFETY,
        ENTRY_EXIT;

        /** 兼容将 `staging` 归一化为 `entry-exit`；非法值返回 null。 */
        public static ZoneKind parse(String raw) {
            if (raw == null) return null;
            return switch (raw) {
                case "performance" -> PERFORMANCE;
                case "interaction" -> INTERACTION;
                case "safety" -> SAFETY;
                case "entry-exit", "staging" -> ENTRY_EXIT;
                default -> null;
            };
        }
    }

    public static final class Point2D {
        public final double xM;
        public final double yM;

        public Point2D(double xM, double yM) {
            this.xM = xM;
            this.yM = yM;
        }
    }

    public static final class SpeedPolicy {
        public final double perimeterMaxSpeedMps;
        public final double interactionMaxSpeedMps;
        public final Double entryExitMaxSpeedMps;

        public SpeedPolicy(double perimeterMaxSpeedMps, double interactionMaxSpeedMps,
                           Double entryExitMaxSpeedMps) {
            this.perimeterMaxSpeedMps = perimeterMaxSpeedMps;
            this.interactionMaxSpeedMps = interactionMaxSpeedMps;
            this.entryExitMaxSpeedMps = entryExitMaxSpeedMps;
        }
    }

    public static final class ZonePolygon {
        public final String id;
        public final ZoneKind kind;
        public final List<Point2D> polygon;
        public final List<List<Point2D>> holes;
        public final Double maxSpeedMps;

        public ZonePolygon(String id, ZoneKind kind, List<Point2D> polygon,
                           List<List<Point2D>> holes, Double maxSpeedMps) {
            this.id = id;
            this.kind = kind;
            this.polygon = Collections.unmodifiableList(polygon);
            this.holes = Collections.unmodifiableList(holes);
            this.maxSpeedMps = maxSpeedMps;
        }
    }

    public static final class StageZoneConfig {
        public final int schemaVersion;
        public final String fieldMapId;
        public final SpeedPolicy speedPolicy;
        public final List<ZonePolygon> zones;
        public final double perimeterClearanceM;
        final double stageHalfWidthM;
        final double stageHalfDepthM;

        StageZoneConfig(int schemaVersion, String fieldMapId, SpeedPolicy speedPolicy,
                        List<ZonePolygon> zones, double perimeterClearanceM,
                        double stageHalfWidthM, double stageHalfDepthM) {
            this.schemaVersion = schemaVersion;
            this.fieldMapId = fieldMapId;
            this.speedPolicy = speedPolicy;
            this.zones = Collections.unmodifiableList(zones);
            this.perimeterClearanceM = perimeterClearanceM;
            this.stageHalfWidthM = stageHalfWidthM;
            this.stageHalfDepthM = stageHalfDepthM;
        }
    }

    public static final class Evaluation {
        public final boolean allowed;
        public final boolean safetyViolation;
        public final boolean interactionLimited;
        public final boolean usedLegacyFallback;
        public final double effectiveSpeedLimitMps;
        public final String violatedZoneId;
        public final String faultMessage;

        Evaluation(boolean allowed, boolean safetyViolation, boolean interactionLimited,
                   boolean usedLegacyFallback, double effectiveSpeedLimitMps,
                   String violatedZoneId, String faultMessage) {
            this.allowed = allowed;
            this.safetyViolation = safetyViolation;
            this.interactionLimited = interactionLimited;
            this.usedLegacyFallback = usedLegacyFallback;
            this.effectiveSpeedLimitMps = effectiveSpeedLimitMps;
            this.violatedZoneId = violatedZoneId;
            this.faultMessage = faultMessage == null ? "" : faultMessage;
        }
    }

    private final StringSubscriber sub;
    private StageZoneConfig activeConfig;
    private String lastRawJson = "";
    private String lastError = "";

    public StageZoneGuard(NetworkTableInstance nt) {
        this.sub = nt.getStringTopic(Constants.stageZonesTopic())
            .subscribe("", PubSubOption.periodic(0.05));
    }

    /** 无 NT 构造器（供单测直接喂 JSON 验证） */
    StageZoneGuard() {
        this.sub = null;
    }

    public void tick() {
        if (sub == null) return;
        for (var msg : sub.readQueue()) {
            String json = msg.value;
            if (json == null || json.isBlank() || json.equals(lastRawJson)) continue;
            lastRawJson = json;
            updateFromJson(json);
        }
    }

    /**
     * 解析并应用 `StageZoneConfig` JSON。
     * 非法或损坏输入返回 false、记录 `lastError`，且保留原有 `activeConfig` 不被破坏。
     */
    public boolean updateFromJson(String json) {
        ParseOutcome outcome = parseConfig(json);
        if (outcome.config != null) {
            activeConfig = outcome.config;
            lastError = "";
            return true;
        }
        lastError = outcome.error;
        System.out.println("[roboatc] 拒绝非法舞台四区配置（保留原安全状态）: " + lastError);
        return false;
    }

    public boolean hasActiveConfig() {
        return activeConfig != null;
    }

    public StageZoneConfig activeConfig() {
        return activeConfig;
    }

    public String lastError() {
        return lastError;
    }

    /**
     * 评估单个机器人位姿（全车身 OBB）。
     * 未收到有效四区配置时安全退回 12×8m 矩形围栏。
     */
    public Evaluation evaluate(double xM, double yM, double headingRad, double ladderScale) {
        return evaluate(xM, yM, headingRad, ladderScale, false);
    }

    /**
     * 评估当前位姿或目标位姿（`isTarget=true` 时 fault 文案标明目标点落入安全区）。
     */
    public Evaluation evaluate(double xM, double yM, double headingRad, double ladderScale, boolean isTarget) {
        double clampedLadder = SafetyLadder.clamp(ladderScale);
        double baseMaxSpeed = Constants.MAX_SPEED_MPS * clampedLadder;

        if (!Double.isFinite(xM) || !Double.isFinite(yM) || !Double.isFinite(headingRad)) {
            return new Evaluation(false, true, false, activeConfig == null, 0.0, null,
                (isTarget ? "目标位姿" : "当前位姿") + "含非有限数值");
        }

        StageZoneConfig cfg = activeConfig;
        if (cfg == null) {
            return evaluateLegacyGeofence(xM, yM, baseMaxSpeed, isTarget);
        }

        Point2D center = new Point2D(xM, yM);
        Point2D[] corners = obbCorners(xM, yM, headingRad, Constants.ROBOT_LENGTH_M, Constants.ROBOT_WIDTH_M);

        // 1. 最高优先级：安全区绝对禁入（含外框与内洞压边 fail-closed）
        for (ZonePolygon z : cfg.zones) {
            if (z.kind == ZoneKind.SAFETY && obbTouchesZone(center, corners, z)) {
                String prefix = isTarget ? "目标点触及禁入安全区 " : "触及禁入安全区 ";
                return new Evaluation(false, true, false, false, 0.0, z.id,
                    String.format("%s%s (%.2f, %.2f)", prefix, z.id, xM, yM));
            }
        }

        // 2. 兜底：车身任一角点越出舞台物理外框
        for (Point2D c : corners) {
            if (Math.abs(c.xM) > cfg.stageHalfWidthM + DIST_EPS
                || Math.abs(c.yM) > cfg.stageHalfDepthM + DIST_EPS) {
                String prefix = isTarget ? "目标点越出舞台边界 " : "越出舞台边界 ";
                return new Evaluation(false, true, false, false, 0.0, null,
                    String.format("%s(%.2f, %.2f) ±%.2f×±%.2f",
                        prefix, xM, yM, cfg.stageHalfWidthM, cfg.stageHalfDepthM));
            }
        }

        // 3. 互动区 / 进退场区限速（取全部命中区与安全阶梯上限的最严值）
        double limit = baseMaxSpeed;
        boolean interactionLimited = false;
        for (ZonePolygon z : cfg.zones) {
            if (z.kind == ZoneKind.INTERACTION && obbTouchesZone(center, corners, z)) {
                double effInter = effectiveInteractionLimit(z, cfg.speedPolicy);
                limit = Math.min(limit, effInter);
                interactionLimited = true;
            } else if (z.kind == ZoneKind.ENTRY_EXIT && obbTouchesZone(center, corners, z)) {
                Double effEntry = effectiveEntryExitLimit(z, cfg.speedPolicy);
                if (effEntry != null) {
                    limit = Math.min(limit, effEntry);
                }
            }
        }

        return new Evaluation(true, false, interactionLimited, false, limit, null, "");
    }

    /** 联合评估当前位姿与目标位姿：任一违例即硬停，均合法时取两者最严速度上限。 */
    public Evaluation evaluatePoseAndTarget(double curX, double curY, double curHeading,
                                            double targetX, double targetY, double targetHeading,
                                            double ladderScale) {
        Evaluation cur = evaluate(curX, curY, curHeading, ladderScale, false);
        if (!cur.allowed) return cur;
        Evaluation tgt = evaluate(targetX, targetY, targetHeading, ladderScale, true);
        if (!tgt.allowed) return tgt;
        return new Evaluation(
            true,
            false,
            cur.interactionLimited || tgt.interactionLimited,
            cur.usedLegacyFallback && tgt.usedLegacyFallback,
            Math.min(cur.effectiveSpeedLimitMps, tgt.effectiveSpeedLimitMps),
            null,
            "");
    }

    private static Evaluation evaluateLegacyGeofence(double xM, double yM, double baseMaxSpeed, boolean isTarget) {
        double fenceX = Constants.STAGE_WIDTH_M / 2.0 - Constants.GEOFENCE_RADIUS_M - Constants.GEOFENCE_MARGIN_M;
        double fenceY = Constants.STAGE_DEPTH_M / 2.0 - Constants.GEOFENCE_RADIUS_M - Constants.GEOFENCE_MARGIN_M;
        boolean inside = Math.abs(xM) <= fenceX && Math.abs(yM) <= fenceY;
        if (!inside) {
            String prefix = isTarget ? "目标越界 " : "越界 ";
            return new Evaluation(false, false, false, true, 0.0, null,
                String.format("%s(%.2f, %.2f) 围栏 ±%.2f×±%.2f", prefix, xM, yM, fenceX, fenceY));
        }
        return new Evaluation(true, false, false, true, baseMaxSpeed, null, "");
    }

    private static double effectiveInteractionLimit(ZonePolygon zone, SpeedPolicy policy) {
        double cap = policy.interactionMaxSpeedMps;
        if (zone.maxSpeedMps != null) {
            cap = Math.min(cap, zone.maxSpeedMps);
        }
        return cap;
    }

    private static Double effectiveEntryExitLimit(ZonePolygon zone, SpeedPolicy policy) {
        Double cap = policy.entryExitMaxSpeedMps;
        if (zone.maxSpeedMps != null) {
            cap = cap == null ? zone.maxSpeedMps : Math.min(cap, zone.maxSpeedMps);
        }
        return cap;
    }

    // =========================================================================
    // JSON 解析与容错校验
    // =========================================================================

    private static final class ParseOutcome {
        final StageZoneConfig config;
        final String error;

        ParseOutcome(StageZoneConfig config, String error) {
            this.config = config;
            this.error = error;
        }

        static ParseOutcome ok(StageZoneConfig cfg) { return new ParseOutcome(cfg, ""); }
        static ParseOutcome fail(String err) { return new ParseOutcome(null, err); }
    }

    private static ParseOutcome parseConfig(String json) {
        if (json == null || json.isBlank()) {
            return ParseOutcome.fail("四区 JSON 为空");
        }
        final JsonNode root;
        try {
            root = MAPPER.readTree(json);
        } catch (Exception e) {
            return ParseOutcome.fail("四区 JSON 解析失败: " + e.getMessage());
        }
        if (root == null || !root.isObject()) {
            return ParseOutcome.fail("StageZoneConfig 必须是 JSON 对象");
        }

        // schemaVersion
        JsonNode svNode = root.get("schemaVersion");
        if (svNode == null || !svNode.isIntegralNumber() || svNode.intValue() != SUPPORTED_SCHEMA_VERSION) {
            return ParseOutcome.fail("schemaVersion 必须为 " + SUPPORTED_SCHEMA_VERSION);
        }

        // fieldMapId（可选，但若提供则必须是非空字符串）
        String fieldMapId = "default-stage";
        JsonNode fmNode = root.get("fieldMapId");
        if (fmNode != null && !fmNode.isNull()) {
            if (!fmNode.isTextual() || fmNode.asText().isBlank()) {
                return ParseOutcome.fail("fieldMapId 不能为空");
            }
            fieldMapId = fmNode.asText().trim();
        }

        // perimeterClearanceM（可选，默认 0）
        double perimeterClearanceM = 0.0;
        JsonNode pcNode = root.get("perimeterClearanceM");
        if (pcNode != null && !pcNode.isNull()) {
            Double v = readFiniteNumber(pcNode);
            if (v == null || v < 0.0) {
                return ParseOutcome.fail("perimeterClearanceM 必须为非负有限数");
            }
            perimeterClearanceM = v;
        }

        // speedPolicy（必填）
        JsonNode spNode = root.get("speedPolicy");
        if (spNode == null || !spNode.isObject()) {
            return ParseOutcome.fail("缺少合法 speedPolicy 对象");
        }
        Double perimMax = readFiniteNumber(spNode.get("perimeterMaxSpeedMps"));
        if (perimMax == null || perimMax <= 0.0) {
            return ParseOutcome.fail("speedPolicy.perimeterMaxSpeedMps 必须为正有限数");
        }
        Double interMax = readFiniteNumber(spNode.get("interactionMaxSpeedMps"));
        if (interMax == null || interMax <= 0.0) {
            return ParseOutcome.fail("speedPolicy.interactionMaxSpeedMps 必须为正有限数");
        }
        Double entryExitMax = null;
        JsonNode eeNode = spNode.get("entryExitMaxSpeedMps");
        if (eeNode != null && !eeNode.isNull()) {
            entryExitMax = readFiniteNumber(eeNode);
            if (entryExitMax == null || entryExitMax <= 0.0) {
                return ParseOutcome.fail("speedPolicy.entryExitMaxSpeedMps 必须为正有限数或 null");
            }
        }
        SpeedPolicy speedPolicy = new SpeedPolicy(perimMax, interMax, entryExitMax);

        // rules（可选；若提供则校验不放宽 safety 安全不变量）
        JsonNode rulesNode = root.get("rules");
        if (rulesNode != null && !rulesNode.isNull()) {
            if (!rulesNode.isObject()) {
                return ParseOutcome.fail("rules 必须是对象");
            }
            JsonNode safetyRule = rulesNode.get("safety");
            if (safetyRule != null && !safetyRule.isNull()) {
                if (!safetyRule.isObject()) return ParseOutcome.fail("rules.safety 必须是对象");
                JsonNode entry = safetyRule.get("entry");
                if (entry != null && (!entry.isTextual() || !"forbid".equals(entry.asText()))) {
                    return ParseOutcome.fail("rules.safety.entry 必须为 forbid");
                }
                JsonNode maxSpd = safetyRule.get("maxSpeedMps");
                if (maxSpd != null) {
                    Double v = readFiniteNumber(maxSpd);
                    if (v == null || v != 0.0) {
                        return ParseOutcome.fail("rules.safety.maxSpeedMps 必须为 0");
                    }
                }
                if (isBooleanTrue(safetyRule.get("allowedDuringShow"))
                    || isBooleanTrue(safetyRule.get("allowedDuringEntryExit"))) {
                    return ParseOutcome.fail("rules.safety 不允许进入");
                }
            }
            JsonNode interRule = rulesNode.get("interaction");
            if (interRule != null && !interRule.isNull()) {
                if (!interRule.isObject()) return ParseOutcome.fail("rules.interaction 必须是对象");
                JsonNode maxSpd = interRule.get("maxSpeedMps");
                if (maxSpd != null && !maxSpd.isNull()) {
                    Double v = readFiniteNumber(maxSpd);
                    if (v == null || v <= 0.0) {
                        return ParseOutcome.fail("rules.interaction.maxSpeedMps 必须为正有限数");
                    }
                }
            }
        }

        // zones（必填非空数组，且必须含至少一个 safety 区）
        JsonNode zonesNode = root.get("zones");
        if (zonesNode == null || !zonesNode.isArray() || zonesNode.isEmpty()) {
            return ParseOutcome.fail("zones 必须为非空数组");
        }

        List<ZonePolygon> zones = new ArrayList<>();
        Set<String> seenIds = new HashSet<>();
        int safetyCount = 0;
        double maxAbsX = Constants.STAGE_WIDTH_M / 2.0;
        double maxAbsY = Constants.STAGE_DEPTH_M / 2.0;

        for (int i = 0; i < zonesNode.size(); i++) {
            JsonNode zn = zonesNode.get(i);
            if (zn == null || !zn.isObject()) {
                return ParseOutcome.fail("zones[" + i + "] 必须是对象");
            }
            JsonNode idNode = zn.get("id");
            if (idNode == null || !idNode.isTextual() || idNode.asText().isBlank()) {
                return ParseOutcome.fail("zones[" + i + "].id 不能为空");
            }
            String id = idNode.asText().trim();
            if (!seenIds.add(id)) {
                return ParseOutcome.fail("zones[" + i + "].id 重复: " + id);
            }
            JsonNode kindNode = zn.get("kind");
            ZoneKind kind = (kindNode != null && kindNode.isTextual())
                ? ZoneKind.parse(kindNode.asText()) : null;
            if (kind == null) {
                return ParseOutcome.fail("zones[" + i + "].kind 非法");
            }
            if (kind == ZoneKind.SAFETY) safetyCount++;

            List<Point2D> poly = parsePolygon(zn.get("polygon"));
            if (poly == null) {
                return ParseOutcome.fail("zones[" + i + "].polygon 非法（至少 3 个有限坐标点且非零面积）");
            }
            for (Point2D p : poly) {
                maxAbsX = Math.max(maxAbsX, Math.abs(p.xM));
                maxAbsY = Math.max(maxAbsY, Math.abs(p.yM));
            }

            List<List<Point2D>> holes = new ArrayList<>();
            JsonNode holesNode = zn.get("holes");
            if (holesNode != null && !holesNode.isNull()) {
                if (!holesNode.isArray()) {
                    return ParseOutcome.fail("zones[" + i + "].holes 必须是数组");
                }
                for (int h = 0; h < holesNode.size(); h++) {
                    List<Point2D> hole = parsePolygon(holesNode.get(h));
                    if (hole == null) {
                        return ParseOutcome.fail("zones[" + i + "].holes[" + h + "] 非法");
                    }
                    holes.add(hole);
                }
            }

            Double zoneMaxSpeed = null;
            JsonNode msNode = zn.get("maxSpeedMps");
            if (msNode != null && !msNode.isNull()) {
                Double v = readFiniteNumber(msNode);
                if (v == null) {
                    return ParseOutcome.fail("zones[" + i + "].maxSpeedMps 非有限数值");
                }
                if (kind == ZoneKind.SAFETY) {
                    if (v != 0.0) {
                        return ParseOutcome.fail("safety 区 " + id + " 的 maxSpeedMps 必须为 0 或省略");
                    }
                    zoneMaxSpeed = 0.0;
                } else {
                    if (v <= 0.0) {
                        return ParseOutcome.fail("zones[" + i + "].maxSpeedMps 必须为正有限数");
                    }
                    zoneMaxSpeed = v;
                }
            }

            // ruleOverride 校验与限速合并
            JsonNode ovNode = zn.get("ruleOverride");
            if (ovNode != null && !ovNode.isNull()) {
                if (!ovNode.isObject()) {
                    return ParseOutcome.fail("zones[" + i + "].ruleOverride 必须是对象");
                }
                if (kind == ZoneKind.SAFETY) {
                    JsonNode ovEntry = ovNode.get("entry");
                    if (ovEntry != null && (!ovEntry.isTextual() || !"forbid".equals(ovEntry.asText()))) {
                        return ParseOutcome.fail("禁止通过 ruleOverride 放宽 safety 区禁入");
                    }
                    JsonNode ovMax = ovNode.get("maxSpeedMps");
                    if (ovMax != null && !ovMax.isNull()) {
                        Double v = readFiniteNumber(ovMax);
                        if (v == null || v != 0.0) {
                            return ParseOutcome.fail("禁止通过 ruleOverride 为 safety 区设非零限速");
                        }
                    }
                    if (isBooleanTrue(ovNode.get("allowedDuringShow"))
                        || isBooleanTrue(ovNode.get("allowedDuringEntryExit"))) {
                        return ParseOutcome.fail("禁止通过 ruleOverride 允许进入 safety 区");
                    }
                } else {
                    JsonNode ovMax = ovNode.get("maxSpeedMps");
                    if (ovMax != null && !ovMax.isNull()) {
                        Double v = readFiniteNumber(ovMax);
                        if (v == null || v <= 0.0) {
                            return ParseOutcome.fail("zones[" + i + "].ruleOverride.maxSpeedMps 必须为正有限数");
                        }
                        zoneMaxSpeed = zoneMaxSpeed == null ? v : Math.min(zoneMaxSpeed, v);
                    }
                }
            }

            zones.add(new ZonePolygon(id, kind, poly, holes, zoneMaxSpeed));
        }

        if (safetyCount == 0) {
            return ParseOutcome.fail("舞台四区缺少 safety 安全区（fail-closed 拒绝）");
        }

        return ParseOutcome.ok(new StageZoneConfig(
            SUPPORTED_SCHEMA_VERSION, fieldMapId, speedPolicy, zones,
            perimeterClearanceM, maxAbsX, maxAbsY));
    }

    private static List<Point2D> parsePolygon(JsonNode node) {
        if (node == null || !node.isArray() || node.size() < 3) return null;
        List<Point2D> pts = new ArrayList<>(node.size());
        for (int i = 0; i < node.size(); i++) {
            JsonNode pt = node.get(i);
            if (pt == null || !pt.isObject()) return null;
            Double x = readFiniteNumber(pt.get("xM"));
            Double y = readFiniteNumber(pt.get("yM"));
            if (x == null || y == null) return null;
            pts.add(new Point2D(x, y));
        }
        if (Math.abs(polygonSignedArea(pts)) <= AREA_EPS) return null;
        return pts;
    }

    private static Double readFiniteNumber(JsonNode node) {
        if (node == null || !node.isNumber()) return null;
        double v = node.asDouble();
        return Double.isFinite(v) ? v : null;
    }

    private static boolean isBooleanTrue(JsonNode node) {
        return node != null && node.isBoolean() && node.booleanValue();
    }

    // =========================================================================
    // 二维显式几何原语（与 packages/field-model/src/stageZones.ts 对齐）
    // =========================================================================

    static Point2D[] obbCorners(double xM, double yM, double headingRad,
                                double lengthM, double widthM) {
        double halfL = lengthM / 2.0;
        double halfW = widthM / 2.0;
        double c = Math.cos(headingRad);
        double s = Math.sin(headingRad);
        return new Point2D[] {
            new Point2D(xM + halfL * c + halfW * s, yM + halfL * s - halfW * c),
            new Point2D(xM + halfL * c - halfW * s, yM + halfL * s + halfW * c),
            new Point2D(xM - halfL * c - halfW * s, yM - halfL * s + halfW * c),
            new Point2D(xM - halfL * c + halfW * s, yM - halfL * s - halfW * c),
        };
    }

    static double polygonSignedArea(List<Point2D> poly) {
        double sum = 0.0;
        int n = poly.size();
        for (int i = 0; i < n; i++) {
            Point2D a = poly.get(i);
            Point2D b = poly.get((i + 1) % n);
            sum += a.xM * b.yM - b.xM * a.yM;
        }
        return sum / 2.0;
    }

    private static double cross(Point2D o, Point2D a, Point2D b) {
        return (a.xM - o.xM) * (b.yM - o.yM) - (a.yM - o.yM) * (b.xM - o.xM);
    }

    private static double dist(Point2D a, Point2D b) {
        return Math.hypot(a.xM - b.xM, a.yM - b.yM);
    }

    private static double pointToSegmentDist(Point2D p, Point2D a, Point2D b) {
        double dx = b.xM - a.xM;
        double dy = b.yM - a.yM;
        double lenSq = dx * dx + dy * dy;
        if (lenSq <= EPS * EPS) return dist(p, a);
        double t = Math.max(0.0, Math.min(1.0, ((p.xM - a.xM) * dx + (p.yM - a.yM) * dy) / lenSq));
        return Math.hypot(p.xM - (a.xM + t * dx), p.yM - (a.yM + t * dy));
    }

    private static boolean pointOnSegment(Point2D p, Point2D a, Point2D b) {
        return pointToSegmentDist(p, a, b) <= DIST_EPS;
    }

    private static boolean segmentsProperlyIntersect(Point2D a, Point2D b, Point2D c, Point2D d) {
        double d1 = cross(a, b, c);
        double d2 = cross(a, b, d);
        double d3 = cross(c, d, a);
        double d4 = cross(c, d, b);
        double tolAB = EPS * Math.max(1.0, dist(a, b));
        double tolCD = EPS * Math.max(1.0, dist(c, d));
        return ((d1 > tolAB && d2 < -tolAB) || (d1 < -tolAB && d2 > tolAB))
            && ((d3 > tolCD && d4 < -tolCD) || (d3 < -tolCD && d4 > tolCD));
    }

    static boolean segmentsIntersect(Point2D a, Point2D b, Point2D c, Point2D d) {
        if (segmentsProperlyIntersect(a, b, c, d)) return true;
        return pointOnSegment(a, c, d)
            || pointOnSegment(b, c, d)
            || pointOnSegment(c, a, b)
            || pointOnSegment(d, a, b);
    }

    /** 点是否在简单多边形内（`includeBoundary=true` 含边界，`false` 仅严格内部） */
    static boolean pointInSimplePolygon(Point2D p, List<Point2D> poly, boolean includeBoundary) {
        int n = poly.size();
        if (n < 3) return false;
        for (int i = 0; i < n; i++) {
            if (pointOnSegment(p, poly.get(i), poly.get((i + 1) % n))) {
                return includeBoundary;
            }
        }
        boolean inside = false;
        for (int i = 0, j = n - 1; i < n; j = i++) {
            Point2D a = poly.get(i);
            Point2D b = poly.get(j);
            if ((a.yM > p.yM) != (b.yM > p.yM)) {
                double xIntersect = a.xM + ((p.yM - a.yM) * (b.xM - a.xM)) / (b.yM - a.yM);
                if (p.xM < xIntersect) inside = !inside;
            }
        }
        return inside;
    }

    /**
     * 点是否在带内洞分区内（含外环边界与内洞边界）。
     * 内洞采用严格内部排除（`includeBoundary = false`）：压在内洞边界上不排除，按 fail-closed 判在分区内。
     */
    static boolean pointInZoneInclusive(Point2D p, ZonePolygon zone) {
        if (!pointInSimplePolygon(p, zone.polygon, true)) return false;
        for (List<Point2D> hole : zone.holes) {
            if (pointInSimplePolygon(p, hole, false)) return false;
        }
        return true;
    }

    /** 判断全车身 OBB（含中心、四角、四边）是否触及或落入带洞分区 */
    static boolean obbTouchesZone(Point2D center, Point2D[] corners, ZonePolygon zone) {
        if (pointInZoneInclusive(center, zone)) return true;
        for (Point2D c : corners) {
            if (pointInZoneInclusive(c, zone)) return true;
        }

        List<Point2D> obbList = List.of(corners[0], corners[1], corners[2], corners[3]);
        // 分区外环或内洞任一顶点落入 OBB
        if (anyVertexInPolygon(zone.polygon, obbList)) return true;
        for (List<Point2D> hole : zone.holes) {
            if (anyVertexInPolygon(hole, obbList)) return true;
        }

        // OBB 任一边与分区外环或内洞任一边相交（含接触）
        if (edgesIntersect(corners, zone.polygon)) return true;
        for (List<Point2D> hole : zone.holes) {
            if (edgesIntersect(corners, hole)) return true;
        }
        return false;
    }

    private static boolean anyVertexInPolygon(List<Point2D> vertices, List<Point2D> polygon) {
        for (Point2D v : vertices) {
            if (pointInSimplePolygon(v, polygon, true)) return true;
        }
        return false;
    }

    private static boolean edgesIntersect(Point2D[] obb, List<Point2D> ring) {
        int rn = ring.size();
        for (int i = 0; i < obb.length; i++) {
            Point2D o1 = obb[i];
            Point2D o2 = obb[(i + 1) % obb.length];
            for (int j = 0; j < rn; j++) {
                Point2D r1 = ring.get(j);
                Point2D r2 = ring.get((j + 1) % rn);
                if (segmentsIntersect(o1, o2, r1, r2)) return true;
            }
        }
        return false;
    }
}
