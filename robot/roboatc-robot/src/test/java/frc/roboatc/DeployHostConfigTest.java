package frc.roboatc;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

import java.util.Arrays;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;
import org.junit.Test;

/**
 * 验证 build.gradle 的 -PdeployHost 单一目标锁定与默认行为保持不变。
 *
 * <p>由 Gradle test 任务把实际解析出的 deploy.targets.roborio.locations 经系统属性注入，
 * 离线运行、不连接任何真机或驱动站端口。
 */
public final class DeployHostConfigTest {

    @Test
    public void resolvedDeployLocationsMatchTeamAndDeployHostOverride() {
        String teamStr = System.getProperty("roboatc.test.teamNumber");
        String roborioTeamStr = System.getProperty("roboatc.test.roborioTeam");
        String deployHost = System.getProperty("roboatc.test.deployHost");
        String rawLocations = System.getProperty("roboatc.test.deployLocations");

        assertNotNull("必须经 Gradle test 任务注入 roboatc.test.teamNumber", teamStr);
        assertNotNull("必须经 Gradle test 任务注入 roboatc.test.roborioTeam", roborioTeamStr);
        assertNotNull("必须经 Gradle test 任务注入 roboatc.test.deployHost", deployHost);
        assertNotNull("必须经 Gradle test 任务注入 roboatc.test.deployLocations", rawLocations);
        assertFalse("deployLocations 不能为空", rawLocations.isEmpty());

        int team = Integer.parseInt(teamStr);
        int roborioTeam = Integer.parseInt(roborioTeamStr);
        assertEquals("BuildConfig.TEAM_NUMBER 应与配置队号一致", team, BuildConfig.TEAM_NUMBER);
        assertEquals("roborio.team 在锁定 deployHost 时亦须保持不变", team, roborioTeam);

        List<String> entries = Arrays.asList(rawLocations.split(","));
        Set<String> entrySet = new LinkedHashSet<>(entries);
        assertEquals("部署位置列表中不应出现重复项", entries.size(), entrySet.size());

        String teamIp = String.format("10.%d.%d.2", team / 100, team % 100);
        if (deployHost.isEmpty()) {
            // 未传 -PdeployHost：100% 保持 GradleRIO 2026.1.1 默认 7 项探测目标
            Set<String> expectedDefaults = new LinkedHashSet<>(Arrays.asList(
                    "SshDeployLocation|roborio-" + team + "-FRC.local|roborio-" + team + "-FRC.local|admin|false",
                    "SshDeployLocation|" + teamIp + "|" + teamIp + "|admin|false",
                    "SshDeployLocation|172.22.11.2|172.22.11.2|admin|false",
                    "SshDeployLocation|roborio-" + team + "-FRC|roborio-" + team + "-FRC|admin|false",
                    "SshDeployLocation|roborio-" + team + "-FRC.lan|roborio-" + team + "-FRC.lan|admin|false",
                    "SshDeployLocation|roborio-" + team + "-FRC.frc-field.local|roborio-" + team + "-FRC.frc-field.local|admin|false",
                    "DSDeployLocation|ds|<dynamic-ds-1742>|admin|false"
            ));
            assertEquals("未传 -PdeployHost 时应完整保留 GradleRIO 默认 7 项部署目标", expectedDefaults, entrySet);
        } else {
            // 传入 -PdeployHost：锁定为唯一 SshDeployLocation，不含其他 IP / mDNS / ds
            assertEquals("传入 -PdeployHost 时只应保留 1 个部署目标", 1, entries.size());
            String expected = "SshDeployLocation|" + deployHost + "|" + deployHost + "|admin|false";
            assertEquals(expected, entries.get(0));
            assertFalse("锁定单地址时不应保留 DSDeployLocation", rawLocations.contains("DSDeployLocation"));
            if (!"172.22.11.2".equals(deployHost)) {
                assertFalse("未锁定 USB 地址时不应残留 172.22.11.2", rawLocations.contains("172.22.11.2"));
            }
            if (!teamIp.equals(deployHost)) {
                assertFalse("未锁定队网地址时不应残留 " + teamIp, rawLocations.contains(teamIp));
            }
            if (!deployHost.endsWith(".local")) {
                assertFalse("锁定数字 IP 时不应残留 .local mDNS 目标", rawLocations.contains(".local"));
            }
        }
        assertTrue("至少存在一个有效部署目标", !entries.isEmpty());
    }
}
