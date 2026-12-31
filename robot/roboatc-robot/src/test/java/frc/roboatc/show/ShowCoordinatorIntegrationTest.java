package frc.roboatc.show;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import frc.roboatc.Constants;
import java.util.ArrayList;
import java.util.List;
import org.junit.After;
import org.junit.Test;

/**
 * ShowCoordinator 闭环单测（§10.26）：
 *  注入虚拟时钟、模拟 DS、KinematicDrive、StageZoneGuard、DispatchDirectiveReceiver 与内存遥测捕获，
 *  验证四区禁入硬停、互动区限速、传统围栏回退、让行减速/停等/平滑续行（无跳变）、
 *  单机停止/急停安全隔离，以及 `/roboatc/<N>/yieldState` 双协议字段完备性。
 */
public final class ShowCoordinatorIntegrationTest {
    private static final ObjectMapper MAPPER = new ObjectMapper();

    @After
    public void cleanup() {
        System.clearProperty(Constants.TEAM_NUMBER_PROPERTY);
    }

    /** 确定性虚拟测试台（零网络、零真机硬件、20ms 步进） */
    private static final class Harness {
        double nowLocalS = 10.0;
        double ladderScale = 1.0;
        boolean dsAttached = true;
        boolean dsEnabled = true;
        boolean dsAutonomous = true;
        boolean dsEstopped = false;

        final ShowClock clock = new ShowClock(() -> nowLocalS);
        final ShowCommandReceiver cmd = new ShowCommandReceiver();
        final SafetyLadder ladder = new SafetyLadder(() -> ladderScale);
        final StageZoneGuard zones = new StageZoneGuard();
        final DispatchDirectiveReceiver dispatch = new DispatchDirectiveReceiver();
        final KinematicDrive drive = new KinematicDrive(0, 0, 0);
        final RecordingTelemetry telemetry = new RecordingTelemetry();
        final ShowCoordinator coordinator = new ShowCoordinator(
            clock, cmd, ladder, zones, dispatch, drive, telemetry,
            new ShowCoordinator.DriverStationState() {
                @Override public boolean isDSAttached() { return dsAttached; }
                @Override public boolean isEnabled() { return dsEnabled; }
                @Override public boolean isAutonomous() { return dsAutonomous; }
                @Override public boolean isEStopped() { return dsEstopped; }
            },
            () -> nowLocalS);

        void armStraightLine(double x0, double y0, double x1, double y1, double durationS) {
            double h = Math.atan2(y1 - y0, x1 - x0);
            String armJson = String.format(
                "{\"kind\":\"arm\",\"showId\":\"s1\",\"segmentId\":0,\"path\":{\"robot\":%d,\"waypoints\":["
                    + "{\"xM\":%.4f,\"yM\":%.4f,\"headingRad\":%.6f,\"tShowUs\":0},"
                    + "{\"xM\":%.4f,\"yM\":%.4f,\"headingRad\":%.6f,\"tShowUs\":%d}]}}",
                Constants.teamNumber(), x0, y0, h, x1, y1, h, Math.round(durationS * 1e6));
            cmd.acceptCommand(armJson);
            coordinator.tick();
        }

        void startAtZero() {
            cmd.acceptCommand("{\"kind\":\"start\",\"showId\":\"s1\",\"tStartShowUs\":0}");
        }

        void stopShow() {
            cmd.acceptCommand("{\"kind\":\"stop\"}");
        }

        void stepClockAndTick(double tShowS, double dtLocalS) {
            nowLocalS += dtLocalS;
            clock.acceptSample(
                String.format("{\"tMonotonicUs\":%d,\"tShowUs\":%d,\"running\":true}",
                    Math.round(nowLocalS * 1e6), Math.round(tShowS * 1e6)),
                nowLocalS);
            coordinator.tick();
        }
    }

    private static final class RecordingTelemetry implements ShowCoordinator.TelemetrySink {
        String lastShowState = "";
        String lastFault = "";
        boolean lastEstopped = false;
        double lastX, lastY, lastHeading, lastPoseTShowS;
        final List<String> yieldStates = new ArrayList<>();
        String lastYieldFingerprint = "";
        double lastYieldPublishS = -1.0;

        @Override
        public void publish(double xM, double yM, double headingRad, double poseTShowS,
                            boolean dsLinked, boolean enabled, boolean estopped, String showState,
                            boolean clockLinked, String fault) {
            this.lastX = xM;
            this.lastY = yM;
            this.lastHeading = headingRad;
            this.lastPoseTShowS = poseTShowS;
            this.lastEstopped = estopped;
            this.lastShowState = showState;
            this.lastFault = fault == null ? "" : fault;
        }

        @Override
        public void publishYieldState(String yieldStateJson, String stateFingerprint) {
            yieldStates.add(yieldStateJson);
            lastYieldFingerprint = stateFingerprint;
        }

        String latestYieldState() {
            return yieldStates.isEmpty() ? null : yieldStates.get(yieldStates.size() - 1);
        }
    }

    private static String dispatchCmd(long seq, String directive, double speedScale,
                                      String conflictId, String yieldRole, String extra) {
        String cid = conflictId == null ? "null" : "\"" + conflictId + "\"";
        String ex = (extra == null || extra.isEmpty()) ? "" : "," + extra;
        return String.format(
            "{\"robot\":%d,\"seq\":%d,\"issuedAtUs\":500000,\"directive\":\"%s\","
                + "\"speedScale\":%s,\"conflictId\":%s,\"yieldRole\":\"%s\"%s}",
            Constants.teamNumber(), seq, directive, speedScale, cid, yieldRole, ex);
    }

    @Test
    public void interactionZoneCapsDriveSpeedDuringShow() {
        Harness h = new Harness();
        assertTrue(h.zones.updateFromJson(StageZoneGuardTest.standardRingStageJson(0.8, "0.5")));

        // 路径完全位于互动区 y=2.4（x: -3 -> +3, 5s，标称需 1.2+ m/s，但互动区限速 0.5 m/s）
        h.armStraightLine(-3.0, 2.4, 3.0, 2.4, 5.0);
        h.startAtZero();

        double maxVelocityObserved = 0.0;
        for (int i = 0; i < 150; i++) {
            h.stepClockAndTick(i * 0.02, 0.02);
            maxVelocityObserved = Math.max(maxVelocityObserved, h.drive.velocityMps());
            assertTrue("互动区内驱动速度不得超 0.5m/s，实测 " + h.drive.velocityMps(),
                h.drive.velocityMps() <= 0.5 + 1e-6);
            assertEquals("互动区应无安全区 fault", "", h.telemetry.lastFault);
        }
        assertTrue("机器人应在互动区低速行驶而非停死", maxVelocityObserved > 0.35);
        assertEquals(0.5, h.coordinator.lastEffectiveSpeedLimitMps(), 1e-6);
    }

    @Test
    public void safetyZoneTargetIntrusionTriggersImmediateHardStopAndFault() {
        Harness h = new Harness();
        assertTrue(h.zones.updateFromJson(StageZoneGuardTest.standardRingStageJson(0.8, null)));

        // 路径从 x=4.0 直线冲向 x=5.5（越过安全区内洞边界 x=5.20，前缘在中心 x=4.75 即触碰）
        h.armStraightLine(4.0, 0.0, 5.5, 0.0, 3.0);
        h.startAtZero();

        boolean hitSafetyStop = false;
        for (int i = 0; i < 150; i++) {
            h.stepClockAndTick(i * 0.02, 0.02);
            if (!h.telemetry.lastFault.isEmpty()) {
                hitSafetyStop = true;
                assertEquals("触发安全区违例必须立即硬停（速度 0）", 0.0, h.drive.velocityMps(), 1e-9);
                assertEquals("速度上限必须收为 0", 0.0, h.coordinator.lastEffectiveSpeedLimitMps(), 1e-9);
                assertTrue("fault 应明确指出安全区: " + h.telemetry.lastFault,
                    h.telemetry.lastFault.contains("safety-ring"));
                assertTrue("车身前缘不得冲过安全区内洞边界太多", h.drive.poseXM() + Constants.ROBOT_LENGTH_M / 2.0 <= 5.22);
                break;
            }
        }
        assertTrue("路径闯入安全区必须触发硬停与 fault", hitSafetyStop);
    }

    @Test
    public void fallbackLegacyGeofenceHardStopsWhenNoStageZonesConfigured() {
        Harness h = new Harness();
        assertFalse(h.zones.hasActiveConfig());

        // 12×8m 围栏 x 上限 ≈ 6.0 - 0.602 - 0.05 = 5.348m
        h.armStraightLine(4.5, 0.0, 5.8, 0.0, 3.0);
        h.startAtZero();

        boolean stoppedAtFence = false;
        for (int i = 0; i < 150; i++) {
            h.stepClockAndTick(i * 0.02, 0.02);
            if (h.telemetry.lastFault.contains("围栏")) {
                stoppedAtFence = true;
                assertEquals(0.0, h.drive.velocityMps(), 1e-9);
                break;
            }
        }
        assertTrue("未收四区配置时应退回 12×8m 矩形围栏并硬停", stoppedAtFence);
    }

    @Test
    public void yieldDecelHoldAndSmoothResumeWithoutCatchUpJump() throws Exception {
        Harness h = new Harness();
        assertTrue(h.zones.updateFromJson(StageZoneGuardTest.standardRingStageJson(0.8, null)));
        h.armStraightLine(-4.0, 0.0, 4.0, 0.0, 10.0);
        h.startAtZero();

        double tShow = 0.0;
        // 1. 正常加速运行 1.6s（给伺服充分爬坡）
        for (int i = 0; i < 80; i++) {
            tShow += 0.02;
            h.stepClockAndTick(tShow, 0.02);
        }
        assertTrue("正常行驶阶段应显著前进，当前 x=" + h.drive.poseXM(), h.drive.poseXM() > -3.5);

        // 2. 收到 decelerating(speedScale=0.3) 持续 0.6s → 车速受限
        assertTrue(h.dispatch.acceptJson(
            dispatchCmd(1, "decelerating", 0.3, "conflict:8810-9002", "yielding", null)));
        for (int i = 0; i < 30; i++) {
            tShow += 0.02;
            h.stepClockAndTick(tShow, 0.02);
            assertTrue("decelerating 速度应 ≤ MAX_SPEED * 0.3",
                h.drive.velocityMps() <= Constants.MAX_SPEED_MPS * 0.3 + 1e-6);
        }

        // 3. 收到 yield_hold → 立即稳停，演出时钟继续推进 3.0s，但 pathTimeS 与位姿完全冻结
        assertTrue(h.dispatch.acceptJson(
            dispatchCmd(2, "yield_hold", 0.0, "conflict:8810-9002", "yielding", null)));
        tShow += 0.02;
        h.stepClockAndTick(tShow, 0.02);
        double frozenPathTime = h.coordinator.pathTimeS();
        double frozenX = h.drive.poseXM();
        assertEquals(0.0, h.drive.velocityMps(), 1e-9);

        JsonNode holdState = MAPPER.readTree(h.telemetry.latestYieldState());
        assertEquals("yielding_stopped", holdState.get("mode").asText());
        assertTrue(holdState.get("autoResumeEligible").asBoolean());
        assertFalse(holdState.get("blockedByEstop").asBoolean());
        assertEquals(0.0, holdState.get("yieldSpeedFactor").asDouble(), 1e-9);

        for (int i = 0; i < 150; i++) {
            tShow += 0.02; // 演出时钟走过 3.0s
            h.stepClockAndTick(tShow, 0.02);
            assertEquals("yield_hold 期间 pathTimeS 必须冻结", frozenPathTime, h.coordinator.pathTimeS(), 1e-9);
            assertEquals("yield_hold 期间位姿必须冻结", frozenX, h.drive.poseXM(), 1e-9);
            assertEquals(0.0, h.drive.velocityMps(), 1e-9);
        }

        // 4. 收到 resuming(0.5) → 沿原轨迹从 frozenPathTime 平滑续行，绝不瞬间跳到 tShow
        assertTrue(h.dispatch.acceptJson(
            dispatchCmd(3, "resuming", 0.5, "conflict:8810-9002", "yielding", null)));
        tShow += 0.02;
        h.stepClockAndTick(tShow, 0.02);
        assertTrue("恢复首拍 pathTimeS 增量应 ≤ 0.02s（无追赶跳变）",
            h.coordinator.pathTimeS() - frozenPathTime <= 0.02 + 1e-6);
        assertTrue("恢复首拍位置增量应微小平滑", Math.abs(h.drive.poseXM() - frozenX) < 0.05);

        for (int i = 0; i < 40; i++) {
            tShow += 0.02;
            h.stepClockAndTick(tShow, 0.02);
        }
        assertTrue("续行后应持续前进", h.drive.poseXM() > frozenX + 0.1);
        assertTrue("续行速度受 speedScale=0.5 约束", h.drive.velocityMps() <= Constants.MAX_SPEED_MPS * 0.5 + 1e-6);
    }

    @Test
    public void singleStopAndEstopBlockResumingInFullCoordinatorLoop() throws Exception {
        Harness h = new Harness();
        assertTrue(h.zones.updateFromJson(StageZoneGuardTest.standardRingStageJson(0.8, null)));
        h.armStraightLine(-4.0, 0.0, 4.0, 0.0, 10.0);
        h.startAtZero();

        double tShow = 0.0;
        for (int i = 0; i < 40; i++) {
            tShow += 0.02;
            h.stepClockAndTick(tShow, 0.02);
        }

        // ---- 阶段 A：single_stop_locked 阻断 resuming ----
        assertTrue(h.dispatch.acceptJson(dispatchCmd(1, "single_stop_locked", 0.0, null, "none", null)));
        tShow += 0.02;
        h.stepClockAndTick(tShow, 0.02);
        double stoppedX = h.drive.poseXM();
        assertEquals(0.0, h.drive.velocityMps(), 1e-9);

        assertFalse(h.dispatch.acceptJson(dispatchCmd(2, "resuming", 1.0, null, "none", null)));
        for (int i = 0; i < 20; i++) {
            tShow += 0.02;
            h.stepClockAndTick(tShow, 0.02);
            assertEquals("单停锁存期间绝不允许 resuming 移动车辆", stoppedX, h.drive.poseXM(), 1e-9);
            assertEquals(0.0, h.drive.velocityMps(), 1e-9);
        }
        JsonNode ssNode = MAPPER.readTree(h.telemetry.latestYieldState());
        assertEquals("single_stopped", ssNode.get("mode").asText());
        assertFalse(ssNode.get("autoResumeEligible").asBoolean());
        assertEquals(0.0, ssNode.get("yieldSpeedFactor").asDouble(), 1e-9);

        // 显式 clearSingleStop: true 清锁后保持静止不暴冲
        assertTrue(h.dispatch.acceptJson(
            dispatchCmd(3, "proceed", 1.0, null, "none", "\"clearSingleStop\":true")));
        tShow += 0.02;
        h.stepClockAndTick(tShow, 0.02);
        assertEquals("清锁后应保持静止不暴冲", stoppedX, h.drive.poseXM(), 1e-9);
        assertEquals(0.0, h.drive.velocityMps(), 1e-9);

        // ---- 阶段 B：DS 急停锁存阻断 proceed / resuming，需 DS 退出 + stop + arm 复位 ----
        h.dsEstopped = true;
        tShow += 0.02;
        h.stepClockAndTick(tShow, 0.02);
        JsonNode estopNode = MAPPER.readTree(h.telemetry.latestYieldState());
        assertEquals("estop_latched", estopNode.get("mode").asText());
        assertTrue(estopNode.get("blockedByEstop").asBoolean());
        assertTrue(estopNode.get("estopped").asBoolean());
        assertFalse(estopNode.get("autoResumeEligible").asBoolean());
        assertEquals(0.0, estopNode.get("yieldSpeedFactor").asDouble(), 1e-9);

        // DS 退出急停，但未走 stop + arm，收到 proceed/resuming 仍死锁不动
        h.dsEstopped = false;
        assertFalse(h.dispatch.acceptJson(dispatchCmd(4, "proceed", 1.0, null, "none", null)));
        assertFalse(h.dispatch.acceptJson(dispatchCmd(5, "resuming", 1.0, null, "none", null)));
        for (int i = 0; i < 20; i++) {
            tShow += 0.02;
            h.stepClockAndTick(tShow, 0.02);
            assertEquals("未走 stop+arm 复位前急停锁存绝不自动续行", stoppedX, h.drive.poseXM(), 1e-9);
            assertEquals(0.0, h.drive.velocityMps(), 1e-9);
        }
        JsonNode stillLatched = MAPPER.readTree(h.telemetry.latestYieldState());
        assertEquals("estop_latched", stillLatched.get("mode").asText());
        assertTrue(stillLatched.get("blockedByEstop").asBoolean());
        assertFalse(stillLatched.get("autoResumeEligible").asBoolean());

        // 完成显式 stop → arm 复位周期，解除急停锁存并停在 armed 静止态
        h.stopShow();
        h.coordinator.tick(); // 先落 STOPPED 清时钟锚点
        h.stepClockAndTick(0.0, 0.02);
        h.armStraightLine(-2.0, 0.0, 2.0, 0.0, 6.0);
        JsonNode clearedNode = MAPPER.readTree(h.telemetry.latestYieldState());
        assertEquals("normal", clearedNode.get("mode").asText());
        assertFalse(clearedNode.get("blockedByEstop").asBoolean());
        assertFalse(clearedNode.get("estopped").asBoolean());
        assertEquals("armed", h.telemetry.lastShowState);
        assertEquals(0.0, h.drive.velocityMps(), 1e-9);
    }

    @Test
    public void dispatchEstopLockedDirectiveBlocksProceedAndResumingUntilStopArm() throws Exception {
        Harness h = new Harness();
        assertTrue(h.zones.updateFromJson(StageZoneGuardTest.standardRingStageJson(0.8, null)));
        h.armStraightLine(-3.0, 0.0, 3.0, 0.0, 10.0);
        h.startAtZero();

        double tShow = 0.0;
        for (int i = 0; i < 60; i++) {
            tShow += 0.02;
            h.stepClockAndTick(tShow, 0.02);
        }
        assertTrue(h.drive.poseXM() > -2.8);

        // 即使 DS 本身未报 estop，收到 estop_locked 指令也必须立即硬停锁存
        assertTrue(h.dispatch.acceptJson(dispatchCmd(1, "estop_locked", 0.0, null, "none", null)));
        tShow += 0.02;
        h.stepClockAndTick(tShow, 0.02);
        double latchedX = h.drive.poseXM();
        assertEquals(0.0, h.drive.velocityMps(), 1e-9);

        // 后续 proceed / resuming 全部拒绝，车辆纹丝不动
        assertFalse(h.dispatch.acceptJson(dispatchCmd(2, "proceed", 1.0, null, "none", null)));
        assertFalse(h.dispatch.acceptJson(dispatchCmd(3, "resuming", 1.0, null, "none", null)));
        for (int i = 0; i < 20; i++) {
            tShow += 0.02;
            h.stepClockAndTick(tShow, 0.02);
            assertEquals(latchedX, h.drive.poseXM(), 1e-9);
            assertEquals(0.0, h.drive.velocityMps(), 1e-9);
        }
        JsonNode latched = MAPPER.readTree(h.telemetry.latestYieldState());
        assertEquals("estop_latched", latched.get("mode").asText());
        assertTrue(latched.get("blockedByEstop").asBoolean());
        assertTrue(latched.get("estopped").asBoolean());
        assertFalse(latched.get("autoResumeEligible").asBoolean());
        assertEquals(0.0, latched.get("yieldSpeedFactor").asDouble(), 1e-9);
    }

    @Test
    public void rotatedObbCornerIntrusionInCoordinatorTriggersHardStopAndFault() {
        Harness h = new Harness();
        assertTrue(h.zones.updateFromJson(StageZoneGuardTest.standardRingStageJson(0.8, null)));
        // 车位姿在 (4.65, 0)，航向 45° 时拐角探入 x=5.20 安全区内洞边界
        h.drive.resetTo(4.65, 0.0, Math.PI / 4.0);
        h.stepClockAndTick(0.0, 0.02);

        assertEquals(0.0, h.drive.velocityMps(), 1e-9);
        assertEquals(0.0, h.coordinator.lastEffectiveSpeedLimitMps(), 1e-9);
        assertTrue("应上报安全区 fault: " + h.telemetry.lastFault,
            h.telemetry.lastFault.contains("safety-ring"));
    }

    @Test
    public void taskSwitchUpdatesActiveTaskAndYieldStateFields() throws Exception {
        Harness h = new Harness();
        assertTrue(h.zones.updateFromJson(StageZoneGuardTest.standardRingStageJson(0.8, null)));
        h.armStraightLine(-2.0, 0.0, 2.0, 0.0, 8.0);
        h.startAtZero();

        String taskSwitch = "\"taskSwitch\":{\"cancelTaskId\":\"pickup-1\",\"targetTaskId\":\"alt-show-2\","
            + "\"targetTaskKind\":\"alternate_show\",\"stopIntake\":true}";
        assertTrue(h.dispatch.acceptJson(
            dispatchCmd(1, "proceed", 0.8, null, "priority", taskSwitch)));
        h.stepClockAndTick(0.2, 0.02);

        JsonNode n = MAPPER.readTree(h.telemetry.latestYieldState());
        assertEquals("priority_pass", n.get("mode").asText());
        assertEquals("alt-show-2", n.get("activeTaskId").asText());
        assertEquals("task_switch", n.get("trajectory").get("source").asText());
        assertEquals("alt-show-2", n.get("task").get("taskId").asText());
        assertEquals("alternate_show", n.get("task").get("taskKind").asText());
        assertEquals("switched_task", n.get("task").get("phase").asText());
        assertEquals("pickup-1", n.get("task").get("lastCancelledTaskId").asText());
    }

    @Test
    public void yieldStateJsonSatisfiesBothRobotYieldStateAndRobotDispatchReportContracts() throws Exception {
        Harness h = new Harness();
        assertTrue(h.zones.updateFromJson(StageZoneGuardTest.standardRingStageJson(0.8, null)));
        h.armStraightLine(-2.0, 0.0, 2.0, 0.0, 8.0);
        h.startAtZero();
        assertTrue(h.dispatch.acceptJson(
            dispatchCmd(1, "decelerating", 0.5, "conflict:8810-9002", "yielding", null)));
        h.stepClockAndTick(0.2, 0.02);

        String raw = h.telemetry.latestYieldState();
        assertNotNull(raw);
        JsonNode n = MAPPER.readTree(raw);

        // ---- 权威 RobotYieldState 全部必需字段 ----
        assertEquals(8810, n.get("robot").asInt());
        assertEquals("yielding_decelerate", n.get("mode").asText());
        assertEquals("conflict:8810-9002", n.get("conflictId").asText());
        assertEquals(9002, n.get("waitingForRobot").asInt());
        assertTrue(n.get("autoResumeEligible").asBoolean());
        assertFalse(n.get("blockedByEstop").asBoolean());
        assertEquals(0.5, n.get("yieldSpeedFactor").asDouble(), 1e-9);
        assertTrue(n.get("activeTaskId").isTextual() && !n.get("activeTaskId").asText().isBlank());
        assertTrue(n.get("updatedAtMs").isNumber() && n.get("updatedAtMs").asLong() >= 0);

        // ---- RobotDispatchReport 全部必需字段 ----
        assertTrue(n.get("tShowUs").isNumber() && n.get("tShowUs").asLong() >= 0);
        JsonNode pose = n.get("pose");
        assertNotNull(pose);
        assertTrue(pose.get("tShowUs").isNumber());
        assertTrue(pose.get("xM").isNumber());
        assertTrue(pose.get("yM").isNumber());
        assertTrue(pose.get("headingRad").isNumber());

        assertTrue(n.get("pathTimeUs").isNumber() && n.get("pathTimeUs").asLong() >= 0);
        assertTrue(n.get("speedMps").isNumber() && n.get("speedMps").asDouble() >= 0.0);
        assertTrue(n.get("enabled").isBoolean());
        assertTrue(n.get("estopped").isBoolean());

        JsonNode traj = n.get("trajectory");
        assertNotNull(traj);
        assertEquals(8810, traj.get("robot").asInt());
        assertEquals("planned", traj.get("source").asText());
        assertTrue(traj.get("revision").isIntegralNumber() && traj.get("revision").asInt() >= 1);
        assertTrue(traj.get("updatedAtUs").isNumber() && traj.get("updatedAtUs").asLong() >= 0);
        JsonNode pts = traj.get("points");
        assertTrue(pts.isArray() && pts.size() == 2);
        assertTrue(pts.get(0).get("tShowUs").asLong() <= pts.get(1).get("tShowUs").asLong());
        assertEquals(Constants.ROBOT_LENGTH_M, traj.get("footprint").get("lengthM").asDouble(), 1e-9);
        assertEquals(Constants.ROBOT_WIDTH_M, traj.get("footprint").get("widthM").asDouble(), 1e-9);
        assertEquals(Constants.MAX_SPEED_MPS, traj.get("maxSpeedMps").asDouble(), 1e-9);

        JsonNode task = n.get("task");
        assertNotNull(task);
        assertTrue(task.get("taskId").isTextual() && !task.get("taskId").asText().isBlank());
        assertEquals("show_path", task.get("taskKind").asText());
        assertEquals("following_route", task.get("phase").asText());
        assertFalse(task.get("intakeActive").asBoolean());
        assertTrue(task.get("targetBall").isNull());
        assertTrue(task.get("intakeFault").isNull());
        assertTrue(task.get("lastCancelledTaskId").isNull());
        assertTrue(task.get("updatedAtUs").isNumber() && task.get("updatedAtUs").asLong() >= 0);
    }

    @Test
    public void telemetryPublisherPublishesYieldStateOnChangeAndAtLeast1Hz() {
        double[] now = { 10.0 };
        List<String> published = new ArrayList<>();
        TelemetryPublisher pub = new TelemetryPublisher(
            pose -> {},
            health -> {},
            published::add,
            () -> now[0]);

        // 首帧立即发布
        pub.publishYieldState("{\"seq\":1}", "fp-a");
        assertEquals(1, published.size());

        // 0.5s 内同指纹不重复刷屏
        now[0] = 10.5;
        pub.publishYieldState("{\"seq\":1}", "fp-a");
        assertEquals(1, published.size());

        // 状态指纹变化时立即发布
        now[0] = 10.52;
        pub.publishYieldState("{\"seq\":2}", "fp-b");
        assertEquals(2, published.size());

        // 满 1.0s 后同指纹按 1Hz 心跳刷新
        now[0] = 11.53;
        pub.publishYieldState("{\"seq\":2}", "fp-b");
        assertEquals(3, published.size());
    }
}
