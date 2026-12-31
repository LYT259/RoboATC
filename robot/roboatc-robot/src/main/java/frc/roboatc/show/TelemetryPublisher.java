package frc.roboatc.show;

import edu.wpi.first.networktables.DoubleArrayPublisher;
import edu.wpi.first.networktables.NetworkTableInstance;
import edu.wpi.first.networktables.StringPublisher;
import frc.roboatc.Constants;
import frc.roboatc.Robot;
import java.util.function.Consumer;
import java.util.function.DoubleSupplier;

/**
 * 遥测发布器——show-protocol 的 NT4 topics 机器人侧实现。
 *
 *  - pose：double[] [tShowUs, x, y, heading]（20ms;格式与 sim/nt-link 对齐;
 *    tShowUs 为"最后实际运动时刻"的演出时钟,非运动期间冻结——sim 同语义,
 *    保证录制回放的碰撞取证时间轴不失真）
 *  - health：JSON 字符串（变化时+至少 1Hz;字段与 RobotHealth 一致;
 *    dsLinked=DS 链路在线（isDSAttached）,enabled=DS 使能位——均非运动许可合取）
 *  - yieldState：JSON 字符串（变化时+至少 1Hz;同时包含 RobotYieldState 与 RobotDispatchReport
 *    必要字段，供演控调度与雷达监看消费）
 *
 * 注:health / yieldState 用 StringTopic 而非 NT4 "json" 类型串——演控端（nt-link）按
 * topic 名匹配与内容解析,类型串差异不影响互通（类型码同为 4）。
 */
public final class TelemetryPublisher implements ShowCoordinator.TelemetrySink {
    private final Consumer<double[]> poseSink;
    private final Consumer<String> healthSink;
    private final Consumer<String> yieldStateSink;
    private final DoubleSupplier localTimeSupplier;

    private String lastHealth = "";
    private double lastHealthTime = -1;
    private String lastYieldFingerprint = "";
    private double lastYieldTime = -1;

    public TelemetryPublisher() {
        this(NetworkTableInstance.getDefault(), Robot::localTime);
    }

    TelemetryPublisher(NetworkTableInstance nt, DoubleSupplier localTimeSupplier) {
        DoubleArrayPublisher posePub = nt.getDoubleArrayTopic(Constants.poseTopic()).publish();
        StringPublisher healthPub = nt.getStringTopic(Constants.healthTopic()).publish();
        StringPublisher yieldStatePub = nt.getStringTopic(Constants.yieldStateTopic()).publish();
        this.poseSink = posePub::set;
        this.healthSink = healthPub::set;
        this.yieldStateSink = yieldStatePub::set;
        this.localTimeSupplier = localTimeSupplier;
    }

    /** 无 NT 构造器（供单测验证变化即发与 1Hz 定时刷新节流逻辑） */
    TelemetryPublisher(Consumer<double[]> poseSink,
                       Consumer<String> healthSink,
                       Consumer<String> yieldStateSink,
                       DoubleSupplier localTimeSupplier) {
        this.poseSink = poseSink;
        this.healthSink = healthSink;
        this.yieldStateSink = yieldStateSink;
        this.localTimeSupplier = localTimeSupplier;
    }

    public void tick() {
        // 空实现占位（保持与 Robot.robotPeriodic 的两段式调用对称）;实际发布在 publish()
    }

    /** 每 20ms 由 ShowCoordinator 调用。poseTShowUs：最后实际运动时刻（非运动期冻结）。 */
    @Override
    public void publish(double xM, double yM, double headingRad, double poseTShowUs,
                        boolean dsLinked, boolean enabled, boolean estopped, String showState,
                        boolean clockLinked, String fault) {
        poseSink.accept(new double[] {
            Math.round(poseTShowUs * 1e6),
            xM, yM, headingRad,
        });

        String faultJson = fault == null || fault.isEmpty() ? "null" : "\"" + escape(fault) + "\"";
        String health = String.format(
            "{\"dsLinked\":%b,\"enabled\":%b,\"estopped\":%b,"
            + "\"clockLinked\":%b,\"showState\":\"%s\","
            + "\"codeVersion\":\"robot-0.2\",\"fault\":%s}",
            dsLinked, enabled, estopped, clockLinked, showState, faultJson);

        double now = localTimeSupplier.getAsDouble();
        if (!health.equals(lastHealth) || lastHealthTime < 0 || now - lastHealthTime >= 1.0) {
            healthSink.accept(health);
            lastHealth = health;
            lastHealthTime = now;
        }
    }

    /** 发布 `/roboatc/<N>/yieldState`（状态变化时立即发布 + 至少 1Hz 刷新） */
    @Override
    public void publishYieldState(String yieldStateJson, String stateFingerprint) {
        double now = localTimeSupplier.getAsDouble();
        if (!stateFingerprint.equals(lastYieldFingerprint)
            || lastYieldTime < 0
            || now - lastYieldTime >= 1.0) {
            yieldStateSink.accept(yieldStateJson);
            lastYieldFingerprint = stateFingerprint;
            lastYieldTime = now;
        }
    }

    /** fault 字符串进 JSON 前的最小转义（引号/反斜杠） */
    private static String escape(String s) {
        return s.replace("\\", "\\\\").replace("\"", "\\\"");
    }
}
