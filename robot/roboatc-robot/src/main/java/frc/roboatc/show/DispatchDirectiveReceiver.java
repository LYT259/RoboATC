package frc.roboatc.show;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import edu.wpi.first.networktables.NetworkTableInstance;
import edu.wpi.first.networktables.PubSubOption;
import edu.wpi.first.networktables.StringSubscriber;
import frc.roboatc.Constants;
import frc.roboatc.show.ShowCommandReceiver.ShowState;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 让行/停等/单机停止/急停锁存指令接收器（§10.26）。
 *
 * 订阅 `/roboatc/<team>/dispatchDirective`（`RobotDispatchCommand` JSON）：
 *  - 严格校验 `robot == Constants.teamNumber()`、`seq >= lastSeq`（单调防重放）、`speedScale ∈ [0, 1]` 有限数；
 *    错队号、乱序旧 seq 或非法 JSON 一律拒绝且不改变现有状态；
 *  - 纵向执行不改道：`proceed` / `decelerating` / `resuming` 按 `speedScale` 控速，`yield_hold` 就地稳停且
 *    `autoResumeEligible = true`（仅当未急停且未单停）；
 *  - `single_stop_locked` 锁存后绝不允许被 `resuming` 自动恢复，仅允许收到带显式 `clearSingleStop: true` /
 *    `confirmed: true` 的 `proceed`（清锁后回静止态不自动暴冲）或整场 `stop` + 重新 `arm` 复位；
 *  - `estop_locked` 或 `DriverStation.isEStopped()` 急停锁存后绝不允许任何 `proceed` / `resuming` 自动续行，
 *    仅在 DS 退出急停且完成整场 `stop` + 重新 `arm` 周期后才解除锁存。
 */
public final class DispatchDirectiveReceiver {
    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final Pattern CONFLICT_PAIR_PATTERN = Pattern.compile("^conflict:(\\d+)-(\\d+)$");
    private static final Set<String> SWITCHABLE_TASK_KINDS = Set.of(
        "show_path", "alternate_show", "return_standby", "hold_station");

    public enum Directive {
        PROCEED,
        DECELERATING,
        YIELD_HOLD,
        RESUMING,
        SINGLE_STOP_LOCKED,
        ESTOP_LOCKED;

        public static Directive parse(String raw) {
            if (raw == null) return null;
            return switch (raw) {
                case "proceed" -> PROCEED;
                case "decelerating" -> DECELERATING;
                case "yield_hold" -> YIELD_HOLD;
                case "resuming" -> RESUMING;
                case "single_stop_locked" -> SINGLE_STOP_LOCKED;
                case "estop_locked" -> ESTOP_LOCKED;
                default -> null;
            };
        }
    }

    public enum YieldRole {
        NONE,
        PRIORITY,
        YIELDING,
        MUTUAL_WAIT;

        public static YieldRole parse(String raw) {
            if (raw == null) return null;
            return switch (raw) {
                case "none" -> NONE;
                case "priority" -> PRIORITY;
                case "yielding" -> YIELDING;
                case "mutual_wait" -> MUTUAL_WAIT;
                default -> null;
            };
        }
    }

    private final StringSubscriber sub;
    private String lastRawJson = "";

    private long lastSeq = -1L;
    private long singleStopClearedSeq = -1L;
    private Directive directive = Directive.PROCEED;
    private double requestedSpeedScale = 1.0;
    private String conflictId = null;
    private YieldRole yieldRole = YieldRole.NONE;
    private Integer waitingForRobot = null;

    // 锁存安全态
    private boolean estopLatched = false;
    private boolean sawStopAfterEstopClear = false;
    private boolean singleStopLatched = false;
    private boolean sawStopDuringSingleStop = false;
    private boolean postSingleStopHold = false;

    // 任务切换追踪（供 yieldState 兼容 RobotDispatchReport.task）
    private String activeTaskId = null;
    private String activeTaskKind = "show_path";
    private String switchedTaskPhase = null;
    private String lastCancelledTaskId = null;
    private long taskUpdatedAtUs = 0L;

    private String lastRejectReason = "";

    public DispatchDirectiveReceiver(NetworkTableInstance nt) {
        this.sub = nt.getStringTopic(Constants.dispatchDirectiveTopic())
            .subscribe("", PubSubOption.periodic(0.02));
    }

    /** 无 NT 构造器（供单测直接注入 JSON） */
    DispatchDirectiveReceiver() {
        this.sub = null;
    }

    public void tick() {
        if (sub == null) return;
        for (var msg : sub.readQueue()) {
            String json = msg.value;
            if (json == null || json.isBlank() || json.equals(lastRawJson)) continue;
            lastRawJson = json;
            acceptJson(json);
        }
    }

    /**
     * 解析并应用单条 `RobotDispatchCommand` JSON。
     * 返回 true 表示指令已受理并生效；返回 false 表示校验失败或被锁存安全态阻断。
     */
    public boolean acceptJson(String json) {
        if (json == null || json.isBlank()) {
            lastRejectReason = "空调度指令";
            return false;
        }
        final JsonNode root;
        try {
            root = MAPPER.readTree(json);
        } catch (Exception e) {
            lastRejectReason = "调度指令 JSON 解析失败";
            return false;
        }
        if (root == null || !root.isObject()) {
            lastRejectReason = "RobotDispatchCommand 必须是对象";
            return false;
        }

        // 1. 队号必须精确匹配本机
        int expectedTeam = Constants.teamNumber();
        JsonNode robotNode = root.get("robot");
        if (robotNode == null || !robotNode.isIntegralNumber() || robotNode.intValue() != expectedTeam) {
            lastRejectReason = "队号不匹配（期望 " + expectedTeam + "）";
            return false;
        }

        // 2. seq 非负整数且单调不减（防乱序重放）
        JsonNode seqNode = root.get("seq");
        if (seqNode == null || !seqNode.isIntegralNumber()) {
            lastRejectReason = "seq 必须为整数";
            return false;
        }
        long seq = seqNode.longValue();
        if (seq < 0 || seq < lastSeq) {
            lastRejectReason = "seq 乱序或非法（seq=" + seq + ", lastSeq=" + lastSeq + "）";
            return false;
        }

        // 3. issuedAtUs 非负有限数
        JsonNode issuedNode = root.get("issuedAtUs");
        if (issuedNode == null || !issuedNode.isNumber()) {
            lastRejectReason = "issuedAtUs 缺失或非数字";
            return false;
        }
        double issuedAtUsD = issuedNode.asDouble();
        if (!Double.isFinite(issuedAtUsD) || issuedAtUsD < 0.0) {
            lastRejectReason = "issuedAtUs 必须为非负有限数";
            return false;
        }
        long issuedAtUs = Math.round(issuedAtUsD);

        // 4. directive 合法枚举
        JsonNode dirNode = root.get("directive");
        Directive parsedDir = (dirNode != null && dirNode.isTextual())
            ? Directive.parse(dirNode.asText()) : null;
        if (parsedDir == null) {
            lastRejectReason = "未知或缺失 directive";
            return false;
        }

        // 5. speedScale ∈ [0, 1] 有限数
        JsonNode scaleNode = root.get("speedScale");
        if (scaleNode == null || !scaleNode.isNumber()) {
            lastRejectReason = "speedScale 缺失或非数字";
            return false;
        }
        double parsedScale = scaleNode.asDouble();
        if (!Double.isFinite(parsedScale) || parsedScale < 0.0 || parsedScale > 1.0) {
            lastRejectReason = "speedScale 超出 [0, 1]";
            return false;
        }

        // 6. conflictId（null 或字符串，空白字符串归一化为 null）
        String parsedConflictId = null;
        JsonNode cidNode = root.get("conflictId");
        if (cidNode != null && !cidNode.isNull()) {
            if (!cidNode.isTextual()) {
                lastRejectReason = "conflictId 必须为字符串或 null";
                return false;
            }
            String trimmed = cidNode.asText().trim();
            parsedConflictId = trimmed.isEmpty() ? null : trimmed;
        }

        // 7. yieldRole 合法枚举
        JsonNode roleNode = root.get("yieldRole");
        YieldRole parsedRole = (roleNode != null && roleNode.isTextual())
            ? YieldRole.parse(roleNode.asText()) : null;
        if (parsedRole == null) {
            lastRejectReason = "未知或缺失 yieldRole";
            return false;
        }

        // 8. 可选 waitingForRobot（若未提供且 conflictId 形如 conflict:A-B 则自动推断）
        Integer parsedWaiting = null;
        JsonNode waitNode = root.get("waitingForRobot");
        if (waitNode != null && !waitNode.isNull()) {
            if (!waitNode.isIntegralNumber() || waitNode.intValue() <= 0) {
                lastRejectReason = "waitingForRobot 必须为正整数或 null";
                return false;
            }
            parsedWaiting = waitNode.intValue();
        } else if (parsedConflictId != null
            && (parsedRole == YieldRole.YIELDING || parsedRole == YieldRole.MUTUAL_WAIT)) {
            parsedWaiting = inferOtherRobotFromConflictId(parsedConflictId, expectedTeam);
        }

        // 9. 显式单停解除标志（仅接受严格布尔 true）
        boolean clearSingleStop = isStrictTrue(root.get("clearSingleStop"));
        boolean confirmed = isStrictTrue(root.get("confirmed"));

        // 10. 可选 taskSwitch 校验
        String swCancelId = null;
        String swTargetId = null;
        String swTargetKind = null;
        JsonNode swNode = root.get("taskSwitch");
        if (swNode != null && !swNode.isNull()) {
            if (!swNode.isObject()) {
                lastRejectReason = "taskSwitch 必须是对象";
                return false;
            }
            JsonNode cId = swNode.get("cancelTaskId");
            JsonNode tId = swNode.get("targetTaskId");
            JsonNode tKind = swNode.get("targetTaskKind");
            if (cId == null || !cId.isTextual() || cId.asText().isBlank()
                || tId == null || !tId.isTextual() || tId.asText().isBlank()
                || tKind == null || !tKind.isTextual()
                || !SWITCHABLE_TASK_KINDS.contains(tKind.asText())
                || !isStrictTrue(swNode.get("stopIntake"))) {
                lastRejectReason = "taskSwitch 字段非法";
                return false;
            }
            swCancelId = cId.asText().trim();
            swTargetId = tId.asText().trim();
            swTargetKind = tKind.asText();
        }

        // ---- 通过语法与协议校验，推进单调 seq 并执行安全锁存状态机 ----
        long prevSeq = lastSeq;
        lastSeq = seq;

        // 最高优先级：急停锁存
        if (parsedDir == Directive.ESTOP_LOCKED) {
            latchEstop();
            lastRejectReason = "";
            return true;
        }
        if (estopLatched) {
            // 急停锁存期间绝不允许任何 proceed / resuming / clearSingleStop 自动恢复
            lastRejectReason = "急停锁存中，拒绝指令 " + parsedDir;
            return false;
        }

        // 次高优先级：单机停止锁存
        if (parsedDir == Directive.SINGLE_STOP_LOCKED) {
            latchSingleStop();
            lastRejectReason = "";
            return true;
        }
        if (singleStopLatched) {
            if (parsedDir == Directive.PROCEED && (clearSingleStop || confirmed)) {
                // 显式确认清锁：清锁后回静止态不自动暴冲
                singleStopLatched = false;
                sawStopDuringSingleStop = false;
                postSingleStopHold = true;
                singleStopClearedSeq = seq;
                directive = Directive.PROCEED;
                requestedSpeedScale = 0.0;
                conflictId = null;
                waitingForRobot = null;
                yieldRole = YieldRole.NONE;
                lastRejectReason = "";
                return true;
            }
            lastRejectReason = "单机停止锁存中，禁止自动恢复（需显式 clearSingleStop/confirmed 或 stop+arm）";
            return false;
        }

        // 单停刚清锁后的静止保持态：同一 seq 重放仍静止；仅在后续新 seq 的显式非零 proceed 才恢复起步
        if (postSingleStopHold) {
            if (parsedDir == Directive.PROCEED && seq > singleStopClearedSeq && seq > prevSeq && parsedScale > 0.0) {
                postSingleStopHold = false;
            } else {
                // 仍停留在清锁后静止态（若收到 yield_hold / decelerating 也继续保持停稳）
                requestedSpeedScale = 0.0;
                if (parsedDir == Directive.YIELD_HOLD) {
                    postSingleStopHold = false;
                    directive = Directive.YIELD_HOLD;
                    conflictId = parsedConflictId;
                    yieldRole = parsedRole;
                    waitingForRobot = parsedWaiting;
                }
                lastRejectReason = "";
                return true;
            }
        }

        // 常规纵向让行/限速/停等/续行指令
        directive = parsedDir;
        requestedSpeedScale = (parsedDir == Directive.YIELD_HOLD) ? 0.0 : parsedScale;
        conflictId = parsedConflictId;
        yieldRole = parsedRole;
        waitingForRobot = parsedWaiting;

        if (swTargetId != null) {
            activeTaskId = swTargetId;
            activeTaskKind = swTargetKind;
            switchedTaskPhase = "switched_task";
            lastCancelledTaskId = swCancelId;
            taskUpdatedAtUs = issuedAtUs;
        }

        lastRejectReason = "";
        return true;
    }

    /**
     * 每拍与 DriverStation 急停状态及演出 stop→arm 周期同步。
     *  - DS 急停立即触发急停锁存；
     *  - 仅在 DS 退出急停且完成显式 stop + 重新 arm 复位周期后才解除急停锁存；
     *  - 整场 stop + 重新 arm 同样可安全复位单机停止锁存并回到静止待发态。
     */
    public void syncSafetyState(boolean dsEstopped, ShowState showState,
                                boolean transitionedToStopped, boolean transitionedToArmed) {
        if (dsEstopped) {
            latchEstop();
            return;
        }

        if (showState == ShowState.STOPPED) {
            if (estopLatched) {
                sawStopAfterEstopClear = true;
            }
            if (singleStopLatched) {
                sawStopDuringSingleStop = true;
            }
            postSingleStopHold = false;
            if (transitionedToStopped) {
                switchedTaskPhase = null;
            }
            return;
        }

        if (transitionedToArmed) {
            if (estopLatched) {
                if (sawStopAfterEstopClear) {
                    resetToNormalArmed();
                }
                return;
            }
            if (singleStopLatched) {
                if (sawStopDuringSingleStop) {
                    resetToNormalArmed();
                }
                return;
            }
            // 普通新场 stop -> arm：清空上场让行残留与 seq 锚点
            if (postSingleStopHold || directive != Directive.PROCEED) {
                resetToNormalArmed();
            } else {
                lastSeq = -1L;
                switchedTaskPhase = null;
            }
        }
    }

    private void latchEstop() {
        estopLatched = true;
        sawStopAfterEstopClear = false;
        postSingleStopHold = false;
        directive = Directive.ESTOP_LOCKED;
        requestedSpeedScale = 0.0;
        conflictId = null;
        waitingForRobot = null;
        yieldRole = YieldRole.NONE;
    }

    private void latchSingleStop() {
        singleStopLatched = true;
        sawStopDuringSingleStop = false;
        postSingleStopHold = false;
        directive = Directive.SINGLE_STOP_LOCKED;
        requestedSpeedScale = 0.0;
        conflictId = null;
        waitingForRobot = null;
        yieldRole = YieldRole.NONE;
    }

    private void resetToNormalArmed() {
        estopLatched = false;
        sawStopAfterEstopClear = false;
        singleStopLatched = false;
        sawStopDuringSingleStop = false;
        postSingleStopHold = false;
        singleStopClearedSeq = -1L;
        lastSeq = -1L;
        directive = Directive.PROCEED;
        requestedSpeedScale = 1.0;
        conflictId = null;
        waitingForRobot = null;
        yieldRole = YieldRole.NONE;
        switchedTaskPhase = null;
        lastRejectReason = "";
    }

    /** 权威 `RobotYieldState.mode` 字符串 */
    public String yieldMode() {
        if (estopLatched) return "estop_latched";
        if (singleStopLatched) return "single_stopped";
        if (postSingleStopHold) return "normal";
        return switch (directive) {
            case ESTOP_LOCKED -> "estop_latched";
            case SINGLE_STOP_LOCKED -> "single_stopped";
            case YIELD_HOLD -> "yielding_stopped";
            case DECELERATING -> "yielding_decelerate";
            case RESUMING -> "auto_resuming";
            case PROCEED -> yieldRole == YieldRole.PRIORITY ? "priority_pass" : "normal";
        };
    }

    /** 安全不变量：急停或单停锁存时恒为 false；让行态（含停等/减速/续行）为 true */
    public boolean autoResumeEligible() {
        if (estopLatched || singleStopLatched || postSingleStopHold) return false;
        return directive == Directive.YIELD_HOLD
            || directive == Directive.DECELERATING
            || directive == Directive.RESUMING;
    }

    public boolean blockedByEstop() {
        return estopLatched;
    }

    public boolean isSingleStopLatched() {
        return singleStopLatched;
    }

    public boolean isPostSingleStopHold() {
        return postSingleStopHold;
    }

    /** 有效纵向速度因子 [0, 1]（锁存、清锁静止态或 yield_hold 时恒为 0） */
    public double yieldSpeedFactor() {
        if (estopLatched || singleStopLatched || postSingleStopHold || directive == Directive.YIELD_HOLD) {
            return 0.0;
        }
        return requestedSpeedScale;
    }

    /** 当前是否应阻断驱动运动（显式调用 `drive.stop()`） */
    public boolean holdsMotion() {
        return estopLatched || singleStopLatched || postSingleStopHold
            || directive == Directive.YIELD_HOLD || yieldSpeedFactor() <= 0.0;
    }

    public String conflictId() {
        if (estopLatched || singleStopLatched || postSingleStopHold) return null;
        return conflictId;
    }

    public Integer waitingForRobot() {
        if (estopLatched || singleStopLatched || postSingleStopHold) return null;
        return waitingForRobot;
    }

    public Directive directive() { return directive; }
    public YieldRole yieldRole() { return yieldRole; }
    public long lastSeq() { return lastSeq; }
    public String lastRejectReason() { return lastRejectReason; }

    public String activeTaskId() { return activeTaskId; }
    public String activeTaskKind() { return activeTaskKind; }
    public String switchedTaskPhase() { return switchedTaskPhase; }
    public String lastCancelledTaskId() { return lastCancelledTaskId; }
    public long taskUpdatedAtUs() { return taskUpdatedAtUs; }

    private static boolean isStrictTrue(JsonNode node) {
        return node != null && node.isBoolean() && node.booleanValue();
    }

    private static Integer inferOtherRobotFromConflictId(String cid, int selfTeam) {
        Matcher m = CONFLICT_PAIR_PATTERN.matcher(cid);
        if (!m.matches()) return null;
        try {
            int a = Integer.parseInt(m.group(1));
            int b = Integer.parseInt(m.group(2));
            if (a == selfTeam && b > 0 && b != selfTeam) return b;
            if (b == selfTeam && a > 0 && a != selfTeam) return a;
        } catch (NumberFormatException ignored) {
            return null;
        }
        return null;
    }
}
