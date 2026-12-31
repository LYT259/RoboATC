package frc.roboatc.show;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import edu.wpi.first.networktables.NetworkTableInstance;
import edu.wpi.first.networktables.PubSubOption;
import edu.wpi.first.networktables.StringSubscriber;
import frc.roboatc.Constants;
import java.util.ArrayList;
import java.util.List;

/**
 * 演出命令接收端（show-protocol ShowCommand 的机器人侧实现）。
 *
 * 语义（与 sim/fake-robot 一致,经八关探针验证）：
 *  - arm：装载轨迹（支持带空格的标准 JSON 与紧凑 JSON，坏路径整体拒绝）;
 *  - start(tStart)：须已 arm 且未 stop（迟到的 start 不得自动装载——防闲置机器人被唤醒入场）;
 *    hold 后重复 start 视同 resume（frozen 解除,与 sim 一致）;
 *  - stop：演出结束,就地待命;hold/resume 冻结/恢复 NT 层;
 *  - 未 arm 的 start / STOPPED 下的 start 一律拒绝。
 */
public final class ShowCommandReceiver {
    private static final ObjectMapper MAPPER = new ObjectMapper();

    public enum ShowState { IDLE, ARMED, RUNNING, HELD, STOPPED }

    /** arm 命令携带的本机路径（极简映射;Phase 2 接 PathPlannerLib 后换正式类型） */
    public static final class PathWaypoint {
        public final double xM, yM, headingRad;
        public final long tShowUs;
        PathWaypoint(double xM, double yM, double headingRad, long tShowUs) {
            this.xM = xM; this.yM = yM; this.headingRad = headingRad; this.tShowUs = tShowUs;
        }
    }
    public static final class RobotPath {
        public final int robot;
        public final List<PathWaypoint> waypoints;
        RobotPath(int robot, List<PathWaypoint> waypoints) {
            this.robot = robot; this.waypoints = waypoints;
        }
    }

    /** arm 命令装载的路径（null = 未装载/用内置;ShowCoordinator 消费） */
    private RobotPath armedPath;

    private ShowState state = ShowState.IDLE;
    /** 已 arm 且未 stop（start 的可接受域;比 state==ARMED 宽——覆盖 hold 后重复 start） */
    private boolean armed;
    private double tStartShowS;
    private boolean ntFrozen;
    private String fault = "";
    private String lastJson = "";

    private final StringSubscriber sub;

    public ShowCommandReceiver(NetworkTableInstance nt) {
        sub = nt.getStringTopic(Constants.commandTopic())
            .subscribe("{}", PubSubOption.periodic(0.02));
    }

    /** 无 NT 构造器（供单测直接注入命令） */
    ShowCommandReceiver() {
        sub = null;
    }

    public void tick() {
        if (sub == null) return;
        for (var msg : sub.readQueue()) {
            String json = msg.value;
            if (json.equals(lastJson)) continue; // 幂等去重
            lastJson = json;
            handle(json);
        }
    }

    /** 供单测直接注入 ShowCommand JSON */
    void acceptCommand(String json) {
        if (json == null || json.isBlank()) return;
        lastJson = json;
        handle(json);
    }

    private void handle(String json) {
        final JsonNode root;
        try {
            root = MAPPER.readTree(json);
        } catch (Exception e) {
            return;
        }
        if (root == null || !root.isObject()) return;
        JsonNode kindNode = root.get("kind");
        if (kindNode == null || !kindNode.isTextual()) return;
        String kind = kindNode.asText();
        switch (kind) {
            case "arm" -> {
                armedPath = parsePath(root);
                state = ShowState.ARMED;
                armed = true;
                fault = "";
            }
            case "start" -> {
                if (!armed) {
                    fault = "start 被拒绝:未先 arm";
                    return;
                }
                JsonNode tStartNode = root.get("tStartShowUs");
                double tStart = (tStartNode != null && tStartNode.isNumber() && Double.isFinite(tStartNode.asDouble()))
                    ? tStartNode.asDouble() : 0.0;
                tStartShowS = tStart / 1e6;
                // 就位检查由 ShowCoordinator 在此回调后做（需要位姿与路径起点）
                state = ShowState.RUNNING;
                ntFrozen = false;
                fault = "";
            }
            case "hold", "stop" -> {
                ntFrozen = true;
                if (kind.equals("stop")) {
                    state = ShowState.STOPPED;
                    armed = false;
                    tStartShowS = 0;
                    fault = "";
                }
            }
            case "resume" -> ntFrozen = false;
            default -> { }
        }
    }

    public ShowState state() { return state; }
    public RobotPath armedPath() { return armedPath; }
    public boolean ntFrozen() { return ntFrozen; }
    public double tStartShowS() { return tStartShowS; }
    public String fault() { return fault; }
    /** 就位检查失败时由 ShowCoordinator 设置 */
    public void setFault(String f) { fault = f; }

    /** 解析 arm.path.waypoints（兼容顶层或 path 嵌套） */
    private static RobotPath parsePath(JsonNode root) {
        JsonNode pathNode = root.get("path");
        JsonNode wpsNode = (pathNode != null && pathNode.isObject())
            ? pathNode.get("waypoints") : root.get("waypoints");
        if (wpsNode == null || !wpsNode.isArray() || wpsNode.size() < 2) return null;

        List<PathWaypoint> wps = new ArrayList<>(wpsNode.size());
        for (JsonNode wp : wpsNode) {
            if (wp == null || !wp.isObject()) return null;
            Double x = finiteNumber(wp.get("xM"));
            Double y = finiteNumber(wp.get("yM"));
            Double h = finiteNumber(wp.get("headingRad"));
            Double t = finiteNumber(wp.get("tShowUs"));
            if (x == null || y == null || h == null || t == null) {
                return null; // 坏数据整体拒绝
            }
            wps.add(new PathWaypoint(x, y, h, Math.round(t)));
        }
        return new RobotPath(Constants.teamNumber(), wps);
    }

    private static Double finiteNumber(JsonNode n) {
        if (n == null || !n.isNumber()) return null;
        double v = n.asDouble();
        return Double.isFinite(v) ? v : null;
    }
}
