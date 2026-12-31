package frc.roboatc;

import edu.wpi.first.wpilibj.RobotBase;
import edu.wpi.first.wpilibj.RobotController;
import java.io.File;
import java.util.Locale;
import java.util.function.IntSupplier;

/** 全局常量——与 packages/show-protocol、field-model 对齐（队号由 gradle.properties 构建期单一注入）。 */
public final class Constants {
    private Constants() {}

    /** 显式覆盖队号的系统属性键（单测与调试优先） */
    public static final String TEAM_NUMBER_PROPERTY = "roboatc.teamNumber";

    /**
     * 运行时队号解析（单一来源，无手工双写漂移）：
     *  1. 显式系统属性 `roboatc.teamNumber`（正整数；便于单测与调试覆盖）；
     *  2. 真机 `RobotController.getTeamNumber()`（仅实机 roboRIO 运行且返回 > 0 时）；
     *  3. 构建注入的 `BuildConfig.TEAM_NUMBER`（默认 `gradle.properties` 中的 `8810`，支持 `-PteamNumber=XXXX` 覆盖）。
     */
    public static int teamNumber() {
        return resolveTeamNumber(
            System.getProperty(TEAM_NUMBER_PROPERTY),
            isRealRobotSafe(),
            Constants::rioTeamNumberSafe,
            BuildConfig.TEAM_NUMBER);
    }

    /** 纯函数解析逻辑（供单测覆盖各优先级与非法输入回退） */
    static int resolveTeamNumber(String sysProp, boolean isRealRobot,
                                 IntSupplier rioTeamSupplier, int buildTeamNumber) {
        if (sysProp != null && !sysProp.isBlank()) {
            try {
                int parsed = Integer.parseInt(sysProp.trim());
                if (parsed > 0) return parsed;
            } catch (NumberFormatException ignored) {
                // 非法系统属性不崩溃，回退下一优先级
            }
        }
        if (isRealRobot && rioTeamSupplier != null) {
            int rioTeam = rioTeamSupplier.getAsInt();
            if (rioTeam > 0) return rioTeam;
        }
        return buildTeamNumber;
    }

    /**
     * 仅在真实 roboRIO（NI Linux RT）环境才调用 WPILib HAL `RobotBase.isReal()`：
     * 桌面纯 JVM 单测未打包本机 HAL JNI 时，直接触碰 `JNIWrapper` 会引发 WPILib `System.exit(1)`。
     */
    private static boolean isRealRobotSafe() {
        if (!isRoboRioEnvironment()) return false;
        try {
            return RobotBase.isReal();
        } catch (Throwable ignored) {
            return false;
        }
    }

    private static boolean isRoboRioEnvironment() {
        String os = System.getProperty("os.name", "").toLowerCase(Locale.ROOT);
        if (!os.contains("linux")) return false;
        return new File("/etc/natinst/share/scs_image_info.txt").exists()
            || new File("/etc/natinst/share/ni-rt.ini").exists()
            || new File("/usr/local/frc").exists();
    }

    private static int rioTeamNumberSafe() {
        try {
            return RobotController.getTeamNumber();
        } catch (Throwable ignored) {
            return 0;
        }
    }

    // ---- NT4 topics（与 show-protocol ntTopics 一致;前导斜杠为 NT4 惯例）----
    public static String poseTopic() {
        return "/roboatc/" + teamNumber() + "/pose";
    }
    public static String healthTopic() {
        return "/roboatc/" + teamNumber() + "/health";
    }
    public static String commandTopic() {
        return "/roboatc/" + teamNumber() + "/cmd";
    }
    public static String clockTopic() {
        return "/roboatc/clock";
    }
    /** 硬件画像（§10.15:rioModel/rioImage 自动上报;radioModel 档案录入） */
    public static String hardwareTopic() {
        return "/roboatc/" + teamNumber() + "/hardware";
    }
    /** 舞台四区多边形与限速/禁入规则下发（§10.26，StageZoneConfig JSON） */
    public static String stageZonesTopic() {
        return "/roboatc/stage/zones";
    }
    /** 让行/先行/续行/换任务/单机停止下发指令（§10.26，RobotDispatchCommand JSON） */
    public static String dispatchDirectiveTopic() {
        return "/roboatc/" + teamNumber() + "/dispatchDirective";
    }
    /** 机器人端实时让行/续行状态上报（§10.26，RobotYieldState + RobotDispatchReport 兼容 JSON） */
    public static String yieldStateTopic() {
        return "/roboatc/" + teamNumber() + "/yieldState";
    }

    // ---- 舞台/围栏（field-model DEFAULT_STAGE,外接圆内缩;Phase 0 用实测尺寸替换）----
    public static final double STAGE_WIDTH_M = 12.0;
    public static final double STAGE_DEPTH_M = 8.0;
    public static final double ROBOT_LENGTH_M = 0.9;
    public static final double ROBOT_WIDTH_M = 0.8;
    /** 地理围栏半径 = ½·√(长²+宽²)（外接圆,含旋转;stageGeofence 同式） */
    public static final double GEOFENCE_RADIUS_M =
        Math.sqrt(ROBOT_LENGTH_M * ROBOT_LENGTH_M + ROBOT_WIDTH_M * ROBOT_WIDTH_M) / 2.0;

    // ---- 演出时钟 ----
    /** 断时钟即停的时限（show-protocol SHOW_CLOCK_TIMEOUT_MS） */
    public static final double CLOCK_TIMEOUT_S = 0.75;
    /** 时钟跳变包络余量（到样间隔之外允许的额外前跳） */
    public static final double CLOCK_JUMP_TOLERANCE_S = 0.15;

    // ---- 表演安全硬上限（报告 §六.4;表演不需要比赛性能）----
    public static final double MAX_SPEED_MPS = 1.5;
    public static final double MAX_ACCEL_MPSS = 1.0;
    /** 位姿超出围栏 → 立即停并报 fault */
    public static final double GEOFENCE_MARGIN_M = 0.05;
    /** 就位检查容差:开演时距路径起点超过此值拒绝（sim 同语义） */
    public static final double START_TOLERANCE_M = 0.15;

    /** DS 使能检测周期 */
    public static final double DS_POLL_INTERVAL_S = 0.02;

    /** 诊断:电池电压 */
    public static double batteryVolts() {
        return RobotController.getBatteryVoltage();
    }
}
