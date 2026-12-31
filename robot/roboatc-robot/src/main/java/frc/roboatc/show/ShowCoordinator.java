package frc.roboatc.show;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import edu.wpi.first.networktables.NetworkTableInstance;
import edu.wpi.first.wpilibj.DriverStation;
import frc.roboatc.Constants;
import frc.roboatc.Robot;
import frc.roboatc.show.ShowCommandReceiver.PathWaypoint;
import frc.roboatc.show.ShowCommandReceiver.RobotPath;
import frc.roboatc.show.ShowCommandReceiver.ShowState;
import java.util.List;
import java.util.function.DoubleSupplier;

/**
 * ShowCoordinator —— 机器人侧演出总协调（每 20ms 由 Robot.robotPeriodic 调用）。
 *
 * 运动许可链（与 sim/fake-robot 完全一致,八关探针验证过的语义）：
 *   moving = DS 使能 ∧ NT 未冻结 ∧ 演出进行中 ∧ 无故障 ∧ 未被四区/让行/急停/单停阻断
 *   （演出进行中 = 已开演 ∧ 到 tStart 时刻 ∧ 时钟新鲜且在走）
 * 任何一环断即停,兜底方向单调（全部往"停"收敛）;断链时对驱动层显式下发停。
 *
 * §10.26 补齐：
 *  - 舞台四区守卫（`StageZoneGuard`）：全车身 OBB 判定、安全区禁入硬停、互动区限速、未收配置退回 12×8m 围栏；
 *  - 让行与锁存指令（`DispatchDirectiveReceiver`）：独立 `pathTimeS` 按有效 `speedScale` 推进（让行结束平滑续行不跳变）、
 *    `yield_hold` 停等、`single_stop_locked` / `estop_locked` 严格锁存隔离；
 *  - `/roboatc/<N>/yieldState` 上报：同时满足 `RobotYieldState` 与 `RobotDispatchReport` 校验契约。
 */
public final class ShowCoordinator {
    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final double MAX_DT_CLOCK_S = 0.2;

    private final ShowClock clock;
    private final ShowCommandReceiver cmd;
    private final TelemetrySink telemetry;
    private final DriveInterface drive;
    /** §10.21 首使能安全阶梯（未收到演控样本默认 P1 5%——失效取最保守） */
    private final SafetyLadder ladder;
    /** §10.26 舞台四区 OBB 守卫（未收有效四区配置时退回 12×8m 矩形围栏） */
    private final StageZoneGuard zoneGuard;
    /** §10.26 让行/停等/单停/急停指令接收器 */
    private final DispatchDirectiveReceiver dispatch;
    private final DriverStationState ds;
    private final DoubleSupplier localTimeSupplier;

    /** 当前轨迹（arm 装载;null = 未装载） */
    private ShowTrajectory trajectory;
    private int trajectoryRevision = 0;
    private long trajectoryUpdatedAtUs = 0L;
    private boolean wasStopped = true;
    private boolean wasArmed = false;
    private boolean wasRunning = false;

    /** pose 上报用的演出时钟（仅实际运动时推进;sim 的 lastTShowUs 同语义） */
    private double lastMovingTShowS = 0.0;
    /** 独立沿轨进度时刻（秒）：按让行/互动区有效倍率推进，避免停等恢复后瞬间追赶跳变 */
    private double pathTimeS = 0.0;
    private double lastClockSampledS = Double.NaN;
    private String activeZoneFault = "";
    private double lastEffectiveSpeedLimitMps = 0.0;

    public ShowCoordinator(TelemetryPublisher telemetry) {
        this(NetworkTableInstance.getDefault(), telemetry);
    }

    private ShowCoordinator(NetworkTableInstance nt, TelemetryPublisher telemetry) {
        this(
            new ShowClock(nt),
            new ShowCommandReceiver(nt),
            new SafetyLadder(nt),
            new StageZoneGuard(nt),
            new DispatchDirectiveReceiver(nt),
            // Phase 0/台架：保持纯数学桩 KinematicDrive，零真实电机输出
            new KinematicDrive(0, 0, 0),
            telemetry,
            DriverStationState.LIVE,
            Robot::localTime);
    }

    /** 包内可注入依赖构造器（供 JUnit 确定性测试注入虚拟时钟、模拟 DS、驱动、四区与让行输入） */
    ShowCoordinator(ShowClock clock,
                    ShowCommandReceiver cmd,
                    SafetyLadder ladder,
                    StageZoneGuard zoneGuard,
                    DispatchDirectiveReceiver dispatch,
                    DriveInterface drive,
                    TelemetrySink telemetry,
                    DriverStationState ds,
                    DoubleSupplier localTimeSupplier) {
        this.clock = clock;
        this.cmd = cmd;
        this.ladder = ladder;
        this.zoneGuard = zoneGuard;
        this.dispatch = dispatch;
        this.drive = drive;
        this.telemetry = telemetry;
        this.ds = ds;
        this.localTimeSupplier = localTimeSupplier;
        this.wasStopped = true;
    }

    public void tick() {
        // 先消费命令再消费时钟：若主控同拍发 stop + 时钟归零，先清锚点避免误报时钟跳变
        cmd.tick();

        // ---- 状态转换与锁存复位周期同步 ----
        boolean isStopped = cmd.state() == ShowState.STOPPED;
        boolean transitionedToStopped = isStopped && !wasStopped;
        boolean isArmed = cmd.state() == ShowState.ARMED;
        boolean transitionedToArmed = isArmed && !wasArmed;

        if (transitionedToStopped) {
            clock.onShowStop();
            lastMovingTShowS = 0.0;
            pathTimeS = 0.0;
            lastClockSampledS = Double.NaN;
            trajectory = null;
            activeZoneFault = "";
        }
        wasStopped = isStopped;

        clock.tick();
        zoneGuard.tick();
        dispatch.tick();

        dispatch.syncSafetyState(ds.isEStopped(), cmd.state(), transitionedToStopped, transitionedToArmed);

        if (isArmed && clock.isFaulted()) {
            clock.resetFault();
        }
        if (isArmed && cmd.armedPath() != null && trajectory == null) {
            armTrajectory(cmd.armedPath());
        }
        wasArmed = isArmed;

        // ---- 安全阶梯基线限幅 ----
        double ladderScale = ladder.scale();
        double baseMaxSpeed = Constants.MAX_SPEED_MPS * ladderScale;
        double baseMaxAccel = Constants.MAX_ACCEL_MPSS * ladderScale;

        // ---- 运动许可链 ----
        boolean dsPermits = dsEnabled();
        boolean showStarted = cmd.state() == ShowState.RUNNING
            || cmd.state() == ShowState.HELD;
        boolean clockPermits = clock.isFresh() && clock.isRunning()
            && clock.tShowS() >= cmd.tStartShowS();
        boolean noFault = !clock.isFaulted() && cmd.fault().isEmpty();
        boolean moving = dsPermits && !cmd.ntFrozen() && showStarted && clockPermits && noFault;

        // ---- 就位检查（RUNNING 起步沿:距路径起点 >0.15m 拒绝——与 sim 一致） ----
        if (cmd.state() == ShowState.RUNNING && !wasRunning && trajectory != null) {
            double d = trajectory.distanceToStart(drive.poseXM(), drive.poseYM());
            if (d > Constants.START_TOLERANCE_M) {
                cmd.setFault(String.format("不在路径起点(差 %.2fm),需重新就位", d));
                moving = false;
            }
        }
        wasRunning = cmd.state() == ShowState.RUNNING;

        // ---- 当前位姿舞台四区 / 传统矩形围栏评估 ----
        StageZoneGuard.Evaluation curZoneEval = zoneGuard.evaluate(
            drive.poseXM(), drive.poseYM(), drive.poseHeadingRad(), ladderScale, false);
        double yieldFactor = dispatch.yieldSpeedFactor();
        boolean dispatchHolding = dispatch.holdsMotion();

        double effectiveSpeedLimit = curZoneEval.allowed
            ? Math.min(baseMaxSpeed, curZoneEval.effectiveSpeedLimitMps * yieldFactor)
            : 0.0;

        boolean actuallyMoving = false;

        if (dispatchHolding) {
            // 急停锁存 / 单停锁存 / 清锁静止 / yield_hold：就地稳停且冻结 pathTimeS
            effectiveSpeedLimit = 0.0;
            drive.applySpeedLimit(0.0, baseMaxAccel);
            drive.stop();
            activeZoneFault = curZoneEval.allowed ? "" : curZoneEval.faultMessage;
            syncClockAnchorWhileHolding();
        } else if (!curZoneEval.allowed) {
            // 当前位姿触及安全区或越界：立即硬停（速度上限 0）并上报明确 fault
            effectiveSpeedLimit = 0.0;
            drive.applySpeedLimit(0.0, baseMaxAccel);
            drive.stop();
            activeZoneFault = curZoneEval.faultMessage;
            syncClockAnchorWhileHolding();
        } else if (moving && trajectory != null) {
            double nowShowS = clock.tShowS();
            double dtClockS = computeClockDeltaS(nowShowS);
            ShowTrajectory.State curSample = trajectory.sampleAt(pathTimeS);
            double candidateTimeS = advancePathTime(pathTimeS, dtClockS, curSample.velocityMps,
                yieldFactor, effectiveSpeedLimit);
            ShowTrajectory.State target = trajectory.sampleAt(candidateTimeS);

            // 目标点四区 / 围栏安全复核（禁止向安全区迈出一步）
            double moveHeading = Math.hypot(target.xM - drive.poseXM(), target.yM - drive.poseYM()) > 0.02
                ? Math.atan2(target.yM - drive.poseYM(), target.xM - drive.poseXM())
                : target.headingRad;
            StageZoneGuard.Evaluation targetEval = zoneGuard.evaluate(
                target.xM, target.yM, moveHeading, ladderScale, true);
            if (!targetEval.allowed) {
                effectiveSpeedLimit = 0.0;
                drive.applySpeedLimit(0.0, baseMaxAccel);
                drive.stop();
                activeZoneFault = targetEval.faultMessage;
            } else {
                double combinedZoneLimit = Math.min(
                    curZoneEval.effectiveSpeedLimitMps, targetEval.effectiveSpeedLimitMps);
                effectiveSpeedLimit = Math.min(baseMaxSpeed, combinedZoneLimit * yieldFactor);
                double nextPathTimeS = advancePathTime(pathTimeS, dtClockS, curSample.velocityMps,
                    yieldFactor, effectiveSpeedLimit);
                ShowTrajectory.State finalTarget = trajectory.sampleAt(nextPathTimeS);
                double finalHeading = Math.hypot(finalTarget.xM - drive.poseXM(), finalTarget.yM - drive.poseYM()) > 0.02
                    ? Math.atan2(finalTarget.yM - drive.poseYM(), finalTarget.xM - drive.poseXM())
                    : finalTarget.headingRad;
                // 最终目标二次确认（防收紧后落点或朝向擦入安全区）
                StageZoneGuard.Evaluation finalEval = zoneGuard.evaluate(
                    finalTarget.xM, finalTarget.yM, finalHeading, ladderScale, true);
                if (!finalEval.allowed) {
                    effectiveSpeedLimit = 0.0;
                    drive.applySpeedLimit(0.0, baseMaxAccel);
                    drive.stop();
                    activeZoneFault = finalEval.faultMessage;
                } else {
                    pathTimeS = nextPathTimeS;
                    lastMovingTShowS = nowShowS;
                    activeZoneFault = "";
                    drive.applySpeedLimit(effectiveSpeedLimit, baseMaxAccel);
                    drive.follow(finalTarget.xM, finalTarget.yM, finalTarget.headingRad);

                    // 执行后位姿兜底检查（如旋转后 OBB 拐角擦入安全区立即停）
                    StageZoneGuard.Evaluation postEval = zoneGuard.evaluate(
                        drive.poseXM(), drive.poseYM(), drive.poseHeadingRad(), ladderScale, false);
                    if (!postEval.allowed) {
                        effectiveSpeedLimit = 0.0;
                        drive.applySpeedLimit(0.0, baseMaxAccel);
                        drive.stop();
                        activeZoneFault = postEval.faultMessage;
                    } else {
                        actuallyMoving = true;
                    }
                }
            }
        } else {
            drive.applySpeedLimit(effectiveSpeedLimit, baseMaxAccel);
            drive.stop();
            activeZoneFault = "";
            syncClockAnchorWhileHolding();
        }

        lastEffectiveSpeedLimitMps = effectiveSpeedLimit;

        // ---- 20ms 上报（pose + health + yieldState）----
        double xM = drive.poseXM(), yM = drive.poseYM(), headingRad = drive.poseHeadingRad();
        String showState = deriveShowState(showStarted, actuallyMoving);
        String fault = !clock.fault().isEmpty() ? clock.fault()
            : (!cmd.fault().isEmpty() ? cmd.fault() : activeZoneFault);

        telemetry.publish(xM, yM, headingRad, lastMovingTShowS,
            ds.isDSAttached(), ds.isEnabled(), ds.isEStopped(),
            showState, clock.isFresh(), fault);

        publishYieldState(xM, yM, headingRad, showState);
    }

    /** arm 装载:构建限幅轨迹;台架语义把驱动位姿放到路径起点
     *  （真机由操作员推到起点,就位检查把关——arm 不 teleport 真机）。 */
    private void armTrajectory(RobotPath path) {
        // §10.21:规划限幅 × 阶梯系数（P1=5% 只验链路与极低速动向）
        trajectory = ShowTrajectory.from(path, ladder.scale());
        trajectoryRevision++;
        trajectoryUpdatedAtUs = Math.max(0L, Math.round(localTimeSupplier.getAsDouble() * 1e6));
        pathTimeS = trajectory.startTimeS();
        lastClockSampledS = Double.NaN;
        activeZoneFault = "";
        for (String w : trajectory.warnings()) {
            System.out.println("[roboatc] 轨迹告警: " + w);
        }
        var start = trajectory.startPoint();
        if (drive instanceof KinematicDrive k) {
            k.resetTo(start.xM, start.yM, start.headingRad);
        }
    }

    private double computeClockDeltaS(double nowShowS) {
        double dt;
        if (Double.isNaN(lastClockSampledS)) {
            double anchor = Math.max(cmd.tStartShowS(), pathTimeS);
            dt = Math.max(0.0, Math.min(KinematicDrive.DT_S, nowShowS - anchor));
        } else {
            dt = Math.max(0.0, Math.min(MAX_DT_CLOCK_S, nowShowS - lastClockSampledS));
        }
        lastClockSampledS = nowShowS;
        return dt;
    }

    private void syncClockAnchorWhileHolding() {
        if (clock.isFresh()) {
            lastClockSampledS = clock.tShowS();
        }
    }

    private double advancePathTime(double currentPathTimeS, double dtClockS, double trajSpeedMps,
                                   double yieldFactor, double effectiveSpeedLimitMps) {
        if (dtClockS <= 0.0 || effectiveSpeedLimitMps <= 0.0 || yieldFactor <= 0.0) {
            return currentPathTimeS;
        }
        double zoneRatio = (trajSpeedMps > 1e-6 && effectiveSpeedLimitMps < trajSpeedMps)
            ? (effectiveSpeedLimitMps / trajSpeedMps)
            : 1.0;
        double progressScale = Math.max(0.0, Math.min(yieldFactor, zoneRatio));
        double maxT = trajectory != null ? trajectory.durationS() : currentPathTimeS;
        return Math.min(maxT, currentPathTimeS + dtClockS * progressScale);
    }

    /**
     * 构造并发布 `/roboatc/<N>/yieldState` JSON：
     * 同时携带权威 `RobotYieldState` 字段与 `RobotDispatchReport` 兼容字段。
     */
    private void publishYieldState(double xM, double yM, double headingRad, String showState) {
        int team = Constants.teamNumber();
        long updatedAtMs = Math.max(0L, Math.round(localTimeSupplier.getAsDouble() * 1000.0));
        double tShowS = clock.isFresh() ? Math.max(0.0, clock.tShowS()) : Math.max(0.0, lastMovingTShowS);
        long tShowUs = Math.max(0L, Math.round(tShowS * 1e6));
        long pathTimeUs = Math.max(0L, Math.round(Math.max(0.0, pathTimeS) * 1e6));
        double speedMps = Math.max(0.0, Double.isFinite(drive.velocityMps()) ? drive.velocityMps() : 0.0);
        boolean estopped = ds.isEStopped() || dispatch.blockedByEstop();
        boolean enabled = ds.isEnabled() && !estopped;

        String mode = dispatch.yieldMode();
        String cid = dispatch.conflictId();
        Integer waitingFor = dispatch.waitingForRobot();
        boolean autoResume = dispatch.autoResumeEligible();
        boolean blockedByEstop = dispatch.blockedByEstop();
        double yieldSpeedFactor = dispatch.yieldSpeedFactor();

        String activeTaskId = dispatch.activeTaskId();
        if (activeTaskId == null || activeTaskId.isBlank()) {
            activeTaskId = (trajectory != null ? "show-" : "idle-") + team;
        }
        String taskKind = dispatch.activeTaskKind();
        String taskPhase = deriveTaskPhase(showState);

        ObjectNode root = MAPPER.createObjectNode();
        // ---- 权威 RobotYieldState 字段 ----
        root.put("robot", team);
        root.put("mode", mode);
        if (cid == null) root.putNull("conflictId"); else root.put("conflictId", cid);
        if (waitingFor == null) root.putNull("waitingForRobot"); else root.put("waitingForRobot", waitingFor);
        root.put("autoResumeEligible", autoResume);
        root.put("blockedByEstop", blockedByEstop);
        root.put("yieldSpeedFactor", yieldSpeedFactor);
        root.put("activeTaskId", activeTaskId);
        root.put("updatedAtMs", updatedAtMs);

        // ---- RobotDispatchReport 兼容字段 ----
        root.put("tShowUs", tShowUs);
        ObjectNode poseNode = root.putObject("pose");
        poseNode.put("tShowUs", tShowUs);
        poseNode.put("xM", Double.isFinite(xM) ? xM : 0.0);
        poseNode.put("yM", Double.isFinite(yM) ? yM : 0.0);
        poseNode.put("headingRad", Double.isFinite(headingRad) ? headingRad : 0.0);
        root.put("pathTimeUs", pathTimeUs);
        root.put("speedMps", speedMps);
        root.put("enabled", enabled);
        root.put("estopped", estopped);

        ObjectNode trajNode = root.putObject("trajectory");
        trajNode.put("robot", team);
        trajNode.put("source", dispatch.switchedTaskPhase() != null ? "task_switch" : "planned");
        trajNode.put("revision", trajectoryRevision);
        trajNode.put("updatedAtUs", trajectoryUpdatedAtUs);
        trajNode.put("taskId", activeTaskId);
        ArrayNode pointsNode = trajNode.putArray("points");
        if (trajectory != null) {
            List<PathWaypoint> wps = trajectory.waypoints();
            long prevT = 0L;
            for (PathWaypoint wp : wps) {
                long ptT = Math.max(prevT, Math.max(0L, wp.tShowUs));
                ObjectNode pt = pointsNode.addObject();
                pt.put("xM", wp.xM);
                pt.put("yM", wp.yM);
                pt.put("headingRad", wp.headingRad);
                pt.put("tShowUs", ptT);
                prevT = ptT;
            }
        }
        if (pointsNode.isEmpty()) {
            ObjectNode holdPt = pointsNode.addObject();
            holdPt.put("xM", Double.isFinite(xM) ? xM : 0.0);
            holdPt.put("yM", Double.isFinite(yM) ? yM : 0.0);
            holdPt.put("headingRad", Double.isFinite(headingRad) ? headingRad : 0.0);
            holdPt.put("tShowUs", tShowUs);
        }
        ObjectNode fpNode = trajNode.putObject("footprint");
        fpNode.put("lengthM", Constants.ROBOT_LENGTH_M);
        fpNode.put("widthM", Constants.ROBOT_WIDTH_M);
        trajNode.put("maxSpeedMps", Constants.MAX_SPEED_MPS);

        ObjectNode taskNode = root.putObject("task");
        taskNode.put("taskId", activeTaskId);
        taskNode.put("taskKind", taskKind);
        taskNode.put("phase", taskPhase);
        taskNode.put("intakeActive", false);
        taskNode.putNull("targetBall");
        taskNode.putNull("intakeFault");
        if (dispatch.lastCancelledTaskId() == null) {
            taskNode.putNull("lastCancelledTaskId");
        } else {
            taskNode.put("lastCancelledTaskId", dispatch.lastCancelledTaskId());
        }
        taskNode.put("updatedAtUs", Math.max(dispatch.taskUpdatedAtUs(), tShowUs));

        String json = root.toString();
        String fingerprint = team + "|" + mode + "|" + cid + "|" + waitingFor
            + "|" + autoResume + "|" + blockedByEstop
            + "|" + Math.round(yieldSpeedFactor * 1000.0)
            + "|" + activeTaskId + "|" + taskPhase
            + "|" + enabled + "|" + estopped
            + "|" + trajectoryRevision
            + "|" + (pathTimeUs / 20_000L)
            + "|" + Math.round(xM * 100.0) + "," + Math.round(yM * 100.0)
            + "|" + Math.round(speedMps * 100.0);
        telemetry.publishYieldState(json, fingerprint);
    }

    private String deriveTaskPhase(String showState) {
        if ("stopped".equals(showState) || dispatch.blockedByEstop() || dispatch.isSingleStopLatched()) {
            return "stopped";
        }
        if (dispatch.switchedTaskPhase() != null) {
            return dispatch.switchedTaskPhase();
        }
        if ("running".equals(showState) || "held".equals(showState)) {
            return "following_route";
        }
        return "idle";
    }

    private String deriveShowState(boolean showStarted, boolean moving) {
        if (cmd.state() == ShowState.STOPPED) return "stopped";
        if (cmd.state() == ShowState.IDLE) return "idle";
        if (cmd.state() == ShowState.ARMED) return "armed";
        return moving ? "running" : "held";
    }

    /** DS 使能状态（autonomous 模式;表演全自动驾驶——teleop 不动作） */
    private boolean dsEnabled() {
        return ds.isEnabled()
            && ds.isAutonomous()
            && !ds.isEStopped();
    }

    /** 当前沿轨进度时刻（秒，供单测验证停等冻结与平滑续行） */
    double pathTimeS() {
        return pathTimeS;
    }

    /** 最近一拍生效的速度上限（m/s，供单测验证互动区与让行限速） */
    double lastEffectiveSpeedLimitMps() {
        return lastEffectiveSpeedLimitMps;
    }

    /** 抽象 DriverStation 状态（单测注入用，真机默认读 WPILib DriverStation） */
    interface DriverStationState {
        boolean isDSAttached();
        boolean isEnabled();
        boolean isAutonomous();
        boolean isEStopped();

        DriverStationState LIVE = new DriverStationState() {
            @Override public boolean isDSAttached() { return DriverStation.isDSAttached(); }
            @Override public boolean isEnabled() { return DriverStation.isEnabled(); }
            @Override public boolean isAutonomous() { return DriverStation.isAutonomous(); }
            @Override public boolean isEStopped() { return DriverStation.isEStopped(); }
        };
    }

    /** 遥测输出槽位（TelemetryPublisher 默认实现，单测可注入内存捕获） */
    interface TelemetrySink {
        void publish(double xM, double yM, double headingRad, double poseTShowUs,
                     boolean dsLinked, boolean enabled, boolean estopped, String showState,
                     boolean clockLinked, String fault);

        void publishYieldState(String yieldStateJson, String stateFingerprint);
    }

    /** Phase 2+ 注入:真实驱动/里程计实现（替换 KinematicDrive;接口不变） */
    public interface DriveInterface {
        /** 跟随目标位姿;实现方必须执行速度/加速度硬上限（Constants.MAX_*） */
        void follow(double targetXM, double targetYM, double targetHeadingRad);
        /** 显式停（运动许可断开时由协调器调用;实现方必须立即撤销执行器输出） */
        void stop();
        /** 当前位姿（世界坐标,与 field-model 一致） */
        double poseXM();
        double poseYM();
        double poseHeadingRad();
        /** 更新实时有效速度/加速度上限（安全阶梯 × 互动区限速 × 让行因子） */
        default void applySpeedLimit(double maxSpeedMps, double maxAccelMps2) {}
        /** 当前线速度（m/s，用于 yieldState / RobotDispatchReport 上报） */
        default double velocityMps() { return 0.0; }
    }
}
