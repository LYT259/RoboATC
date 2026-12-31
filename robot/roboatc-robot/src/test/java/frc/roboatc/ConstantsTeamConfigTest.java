package frc.roboatc;

import static org.junit.Assert.assertEquals;

import org.junit.After;
import org.junit.Test;

/**
 * Team 8810 默认配置、构建期注入、系统属性覆盖与 §10.26 NT4 主题名契约单测。
 */
public final class ConstantsTeamConfigTest {

    @After
    public void cleanupProperty() {
        System.clearProperty(Constants.TEAM_NUMBER_PROPERTY);
    }

    @Test
    public void defaultsToTeam8810AndMatchesProtocolTopics() {
        System.clearProperty(Constants.TEAM_NUMBER_PROPERTY);
        assertEquals(8810, BuildConfig.TEAM_NUMBER);
        assertEquals(8810, Constants.teamNumber());
        assertEquals("/roboatc/stage/zones", Constants.stageZonesTopic());
        assertEquals("/roboatc/8810/dispatchDirective", Constants.dispatchDirectiveTopic());
        assertEquals("/roboatc/8810/yieldState", Constants.yieldStateTopic());
        assertEquals("/roboatc/8810/pose", Constants.poseTopic());
        assertEquals("/roboatc/8810/health", Constants.healthTopic());
        assertEquals("/roboatc/8810/cmd", Constants.commandTopic());
        assertEquals("/roboatc/8810/hardware", Constants.hardwareTopic());
    }

    @Test
    public void systemPropertyOverridesTeamNumberAndTopics() {
        System.setProperty(Constants.TEAM_NUMBER_PROPERTY, "9001");
        assertEquals(9001, Constants.teamNumber());
        assertEquals("/roboatc/9001/dispatchDirective", Constants.dispatchDirectiveTopic());
        assertEquals("/roboatc/9001/yieldState", Constants.yieldStateTopic());
        assertEquals("/roboatc/stage/zones", Constants.stageZonesTopic());
    }

    @Test
    public void invalidSystemPropertyFallsBackSafely() {
        System.setProperty(Constants.TEAM_NUMBER_PROPERTY, "not-a-number");
        assertEquals(8810, Constants.teamNumber());

        System.setProperty(Constants.TEAM_NUMBER_PROPERTY, "0");
        assertEquals(8810, Constants.teamNumber());

        System.setProperty(Constants.TEAM_NUMBER_PROPERTY, "-42");
        assertEquals(8810, Constants.teamNumber());
    }

    @Test
    public void resolveTeamNumberPrecedenceCoversAllBranches() {
        // 1. 显式系统属性最高优先级（即使在真机上）
        assertEquals(9005, Constants.resolveTeamNumber("9005", true, () -> 8810, 1234));
        // 2. 无有效系统属性且真机返回正队号时使用真机队号
        assertEquals(7777, Constants.resolveTeamNumber(null, true, () -> 7777, 8810));
        assertEquals(7777, Constants.resolveTeamNumber("bad", true, () -> 7777, 8810));
        // 3. 真机返回 0 或非实机（仿真/单测）时回退构建注入值
        assertEquals(8810, Constants.resolveTeamNumber(null, true, () -> 0, 8810));
        assertEquals(8810, Constants.resolveTeamNumber(null, false, () -> 7777, 8810));
    }
}
