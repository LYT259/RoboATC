package frc.roboatc.show;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import frc.roboatc.Constants;
import frc.roboatc.show.ShowCommandReceiver.ShowState;
import org.junit.After;
import org.junit.Test;

/**
 * DispatchDirectiveReceiver 单测（§10.26）：
 *  - 队号校验、单调 seq 防重放、非法输入拒绝；
 *  - decelerating / yield_hold / resuming 正常让行语义；
 *  - single_stop_locked 阻断 resuming 及显式确认清锁后保持静止不暴冲；
 *  - estop_locked 与 DS 急停绝对锁存（仅 DS 退出急停 + stop + arm 可复位）。
 */
public final class DispatchDirectiveReceiverTest {

    @After
    public void cleanup() {
        System.clearProperty(Constants.TEAM_NUMBER_PROPERTY);
    }

    private static String cmd(int robot, long seq, String directive, double speedScale,
                              String conflictId, String yieldRole, String extraFields) {
        String cid = conflictId == null ? "null" : "\"" + conflictId + "\"";
        String extra = (extraFields == null || extraFields.isEmpty()) ? "" : "," + extraFields;
        return String.format(
            "{\"robot\":%d,\"seq\":%d,\"issuedAtUs\":1000000,\"directive\":\"%s\","
                + "\"speedScale\":%s,\"conflictId\":%s,\"yieldRole\":\"%s\"%s}",
            robot, seq, directive, speedScale, cid, yieldRole, extra);
    }

    @Test
    public void rejectsWrongTeamOutOfOrderSeqAndInvalidPayloads() {
        DispatchDirectiveReceiver rx = new DispatchDirectiveReceiver();

        // 错队号拒绝
        assertFalse(rx.acceptJson(cmd(9002, 1, "yield_hold", 0.0, "conflict:8810-9002", "yielding", null)));
        assertEquals(-1L, rx.lastSeq());
        assertEquals("normal", rx.yieldMode());

        // 合法指令建立 seq=5
        assertTrue(rx.acceptJson(cmd(8810, 5, "decelerating", 0.45, "conflict:8810-9002", "yielding", null)));
        assertEquals(5L, rx.lastSeq());
        assertEquals("yielding_decelerate", rx.yieldMode());
        assertEquals(0.45, rx.yieldSpeedFactor(), 1e-9);
        assertEquals(Integer.valueOf(9002), rx.waitingForRobot());
        assertTrue(rx.autoResumeEligible());

        // 乱序旧 seq=4 拒绝且保留原态
        assertFalse(rx.acceptJson(cmd(8810, 4, "proceed", 1.0, null, "none", null)));
        assertEquals(5L, rx.lastSeq());
        assertEquals("yielding_decelerate", rx.yieldMode());

        // 幂等重放 seq=5 允许
        assertTrue(rx.acceptJson(cmd(8810, 5, "decelerating", 0.45, "conflict:8810-9002", "yielding", null)));

        // 非法 JSON / speedScale 越界 / 未知 directive 拒绝
        assertFalse(rx.acceptJson("{bad"));
        assertFalse(rx.acceptJson(cmd(8810, 6, "proceed", 1.5, null, "none", null)));
        assertFalse(rx.acceptJson(cmd(8810, 6, "proceed", -0.1, null, "none", null)));
        assertFalse(rx.acceptJson(cmd(8810, 6, "teleport", 0.5, null, "none", null)));
        assertEquals(5L, rx.lastSeq());
    }

    @Test
    public void yieldHoldAllowsAutoResumeOnResumingOrProceed() {
        DispatchDirectiveReceiver rx = new DispatchDirectiveReceiver();

        assertTrue(rx.acceptJson(cmd(8810, 1, "yield_hold", 0.0, "conflict:8810-9002", "yielding", null)));
        assertEquals("yielding_stopped", rx.yieldMode());
        assertTrue(rx.holdsMotion());
        assertEquals(0.0, rx.yieldSpeedFactor(), 1e-9);
        assertTrue(rx.autoResumeEligible());
        assertFalse(rx.blockedByEstop());
        assertEquals(Integer.valueOf(9002), rx.waitingForRobot());

        assertTrue(rx.acceptJson(cmd(8810, 2, "resuming", 0.6, "conflict:8810-9002", "yielding", null)));
        assertEquals("auto_resuming", rx.yieldMode());
        assertFalse(rx.holdsMotion());
        assertEquals(0.6, rx.yieldSpeedFactor(), 1e-9);
        assertTrue(rx.autoResumeEligible());

        assertTrue(rx.acceptJson(cmd(8810, 3, "proceed", 1.0, null, "none", null)));
        assertEquals("normal", rx.yieldMode());
        assertFalse(rx.holdsMotion());
        assertEquals(1.0, rx.yieldSpeedFactor(), 1e-9);
        assertFalse(rx.autoResumeEligible());
        assertNull(rx.conflictId());
        assertNull(rx.waitingForRobot());
    }

    @Test
    public void singleStopLockedBlocksResumingAndClearsToStationaryHold() {
        DispatchDirectiveReceiver rx = new DispatchDirectiveReceiver();

        assertTrue(rx.acceptJson(cmd(8810, 1, "single_stop_locked", 0.0, null, "none", null)));
        assertEquals("single_stopped", rx.yieldMode());
        assertTrue(rx.isSingleStopLatched());
        assertTrue(rx.holdsMotion());
        assertFalse(rx.autoResumeEligible());
        assertFalse(rx.blockedByEstop());
        assertEquals(0.0, rx.yieldSpeedFactor(), 1e-9);

        // 让行 resuming / decelerating / 普通 proceed 均绝不允许解除单机停止
        assertFalse(rx.acceptJson(cmd(8810, 2, "resuming", 0.8, null, "none", null)));
        assertEquals("single_stopped", rx.yieldMode());
        assertTrue(rx.isSingleStopLatched());
        assertFalse(rx.autoResumeEligible());

        assertFalse(rx.acceptJson(cmd(8810, 3, "proceed", 1.0, null, "none", null)));
        assertEquals("single_stopped", rx.yieldMode());
        assertTrue(rx.isSingleStopLatched());

        // 显式 clearSingleStop: true 清锁，但清锁后进入静止态不自动暴冲
        assertTrue(rx.acceptJson(cmd(8810, 4, "proceed", 1.0, null, "none", "\"clearSingleStop\":true")));
        assertFalse(rx.isSingleStopLatched());
        assertTrue(rx.isPostSingleStopHold());
        assertEquals("normal", rx.yieldMode());
        assertTrue("清锁当拍应回静止态不暴冲", rx.holdsMotion());
        assertEquals(0.0, rx.yieldSpeedFactor(), 1e-9);

        // 仅在后续收到新 seq 的常规 proceed 时才恢复运动
        assertTrue(rx.acceptJson(cmd(8810, 5, "proceed", 0.7, null, "none", null)));
        assertFalse(rx.isPostSingleStopHold());
        assertFalse(rx.holdsMotion());
        assertEquals(0.7, rx.yieldSpeedFactor(), 1e-9);
    }

    @Test
    public void singleStopCanAlsoClearWithConfirmedTrueOrStopArmCycle() {
        DispatchDirectiveReceiver rx = new DispatchDirectiveReceiver();
        assertTrue(rx.acceptJson(cmd(8810, 1, "single_stop_locked", 0.0, null, "none", null)));
        assertTrue(rx.acceptJson(cmd(8810, 2, "proceed", 0.5, null, "none", "\"confirmed\":true")));
        assertFalse(rx.isSingleStopLatched());
        assertTrue(rx.holdsMotion());

        // 再锁存一次，验证 stop + arm 复位周期
        assertTrue(rx.acceptJson(cmd(8810, 3, "single_stop_locked", 0.0, null, "none", null)));
        assertTrue(rx.isSingleStopLatched());
        rx.syncSafetyState(false, ShowState.STOPPED, true, false);
        assertTrue("仅 stop 未 arm 仍锁存", rx.isSingleStopLatched());
        rx.syncSafetyState(false, ShowState.ARMED, false, true);
        assertFalse("stop + arm 后清锁", rx.isSingleStopLatched());
        assertEquals("normal", rx.yieldMode());
    }

    @Test
    public void estopLockedAndDsEstopBlockAllAutoResumeUntilStopArmAfterClear() {
        DispatchDirectiveReceiver rx = new DispatchDirectiveReceiver();

        // 1. 下发 estop_locked
        assertTrue(rx.acceptJson(cmd(8810, 1, "estop_locked", 0.0, null, "none", null)));
        assertEquals("estop_latched", rx.yieldMode());
        assertTrue(rx.blockedByEstop());
        assertFalse(rx.autoResumeEligible());
        assertEquals(0.0, rx.yieldSpeedFactor(), 1e-9);

        // 任何 proceed / resuming / clearSingleStop / confirmed 均绝不能解除急停锁存
        assertFalse(rx.acceptJson(cmd(8810, 2, "resuming", 1.0, null, "none", null)));
        assertFalse(rx.acceptJson(cmd(8810, 3, "proceed", 1.0, null, "none", "\"clearSingleStop\":true,\"confirmed\":true")));
        assertEquals("estop_latched", rx.yieldMode());
        assertTrue(rx.blockedByEstop());
        assertFalse(rx.autoResumeEligible());

        // 未经过 stop 直接 arm 不能解闩
        rx.syncSafetyState(false, ShowState.ARMED, false, true);
        assertTrue(rx.blockedByEstop());

        // DS 仍在急停时执行 stop 不能计为有效复位
        rx.syncSafetyState(true, ShowState.STOPPED, true, false);
        rx.syncSafetyState(false, ShowState.ARMED, false, true);
        assertTrue("DS 急停期间的 stop 不得解除急停锁存", rx.blockedByEstop());

        // DS 退出急停后完整经历 stop → arm 才解除急停锁存
        rx.syncSafetyState(false, ShowState.STOPPED, true, false);
        assertTrue("仅 stop 尚未 arm 仍保持锁存", rx.blockedByEstop());
        rx.syncSafetyState(false, ShowState.ARMED, false, true);
        assertFalse("DS 退出急停 + stop + arm 后才解除锁存", rx.blockedByEstop());
        assertEquals("normal", rx.yieldMode());
    }
}
