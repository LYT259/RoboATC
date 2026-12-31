package frc.roboatc.guest;

import edu.wpi.first.math.MathUtil;
import edu.wpi.first.math.geometry.Pose2d;
import edu.wpi.first.math.kinematics.ChassisSpeeds;
import frc.roboatc.Constants;
import frc.roboatc.show.ShowCoordinator;

/**
 * DriveInterfaceTemplate —— 跨校借车「半天接入包」标准化驱动接入骨架（WPILib 2026）。
 *
 * <p>使用说明（详见 docs/guest-robot-onboarding.md / .zh-CN.md）：
 * <ol>
 *   <li>将本模板复制到你们队伍的 RoboATC 机器人工程（或直接接入现有 DriveSubsystem）；</li>
 *   <li>把 {@code DriveHardwareAdapter} 的三个方法接到真车底盘里程计与速度闭环；</li>
 *   <li>确认 {@code DRY_TEST_LOCK = true} 下完成通电、NT4 链路、时钟失联 750ms 停机与急停锁存验证；</li>
 *   <li>架空轮子（或清理舞台）后改为 {@code DRY_TEST_LOCK = false}，严格按 P1 (5%) → P2 (25%) → P3 (100%) 逐档验证。</li>
 * </ol>
 *
 * <p>安全红线：
 * <ul>
 *   <li>{@link #applySpeedLimit(double, double)} 承载安全阶梯、互动区限速与多机让行倍率，必须实时钳制输出；</li>
 *   <li>当 {@code maxSpeedMps <= 0}（进入舞台安全区、超围栏、单停/急停锁存或停等让行）或收到非有限数值时，
 *       必须立即执行 {@link #stop()} 将底盘输出归零（fail-closed）；</li>
 *   <li>严禁在驱动层缓存并自动重放急停前的速度指令。</li>
 * </ul>
 */
public final class DriveInterfaceTemplate implements ShowCoordinator.DriveInterface {
    /**
     * 零电机干测试安全锁（默认 true）。
     *
     * <p>保持 {@code true} 时，{@link #follow(double, double, double)} 绝不下发任何电机速度，
     * 始终调用硬件 {@link DriveHardwareAdapter#stopMotors()}，仅回传里程计位姿用于演控链路与预检联调。
     * 仅在台架通电/NT4/急停验证全部通过且现场安全员确认后，再显式置为 {@code false}。
     */
    public static final boolean DRY_TEST_LOCK = true;

    /** 20ms 主循环周期（与 TimedRobot / ShowCoordinator 一致） */
    private static final double DT_S = 0.02;

    /** 位置环与航向环保守比例增益（表演优先平稳与不超调，实车在 P1/P2 档微调） */
    private static final double KP_XY = 1.5;
    private static final double KP_THETA = 3.0;
    private static final double MAX_OMEGA_RAD_PER_S = Math.toRadians(180.0);
    private static final double POSITION_DEADBAND_M = 0.01;
    private static final double HEADING_DEADBAND_RAD = Math.toRadians(1.0);

    /**
     * 借车队伍需实现的最小底盘硬件适配接口（3 个方法即可完成接入）。
     * Swerve 与 Differential 底盘均适用；差速底盘可忽略 vyMetersPerSecond 或转为角速度闭环。
     */
    public interface DriveHardwareAdapter {
        /**
         * 获取当前机器人位姿，坐标系必须已转换到 RoboATC 舞台中心系：
         * 原点在舞台中心，+x 向右，+y 向观众方向，单位米，朝向弧度（0 = +x，逆时针为正）。
         * 可使用 {@link #frcFieldPoseToStage(Pose2d, double, double, double)} 完成显式转换。
         */
        Pose2d getStagePose();

        /**
         * 以舞台世界系速度（或转入车体系 ChassisSpeeds.fromFieldRelativeSpeeds）驱动底盘速度闭环。
         * 实现方不得放大超过入参限幅的速度。
         */
        void driveFieldRelative(ChassisSpeeds fieldRelativeSpeeds);

        /**
         * 立即撤销全部驱动/转向电机输出并切制动/中性安全态。
         * 在急停、安全区硬停、时钟失联、单停锁存或干测试锁开启时由本模板强制调用。
         */
        void stopMotors();
    }

    private final DriveHardwareAdapter hardware;
    private final boolean dryTestLock;

    /** 当前有效速度/加速度上限（由 ShowCoordinator 每拍经 applySpeedLimit 注入） */
    private double activeMaxSpeedMps = 0.0;
    private double activeMaxAccelMps2 = 0.0;

    /** 上一拍下发的世界系线速度分量（用于加速度斜率限制与遥测速度上报） */
    private double lastCmdVxMps = 0.0;
    private double lastCmdVyMps = 0.0;

    /** 默认构造：强制启用 DRY_TEST_LOCK */
    public DriveInterfaceTemplate(DriveHardwareAdapter hardware) {
        this(hardware, DRY_TEST_LOCK);
    }

    /** 可显式注入干测试锁状态（供单测或在完成安全签核后显式解锁） */
    public DriveInterfaceTemplate(DriveHardwareAdapter hardware, boolean dryTestLock) {
        if (hardware == null) {
            throw new IllegalArgumentException("DriveHardwareAdapter must not be null");
        }
        this.hardware = hardware;
        this.dryTestLock = dryTestLock;
    }

    /**
     * 更新实时有效速度/加速度上限：
     * ShowCoordinator 已将「安全阶梯 P1/P2/P3 × 舞台互动区限速 × 多机让行因子」合成后传入。
     *
     * <p>失效关闭规则：任何 NaN/Infinity 或 <= 0 上限（含进入安全区硬停、急停/单停锁存）
     * 立即把上限归零并切断电机输出。
     */
    @Override
    public void applySpeedLimit(double maxSpeedMps, double maxAccelMps2) {
        double clampedV = Double.isFinite(maxSpeedMps)
            ? MathUtil.clamp(maxSpeedMps, 0.0, Constants.MAX_SPEED_MPS)
            : 0.0;
        double clampedA = Double.isFinite(maxAccelMps2)
            ? MathUtil.clamp(maxAccelMps2, 0.0, Constants.MAX_ACCEL_MPSS)
            : 0.0;

        this.activeMaxSpeedMps = clampedV;
        this.activeMaxAccelMps2 = clampedA;

        if (clampedV <= 0.0 || clampedA <= 0.0) {
            this.activeMaxSpeedMps = 0.0;
            this.activeMaxAccelMps2 = 0.0;
            stop();
        }
    }

    /**
     * 跟随演控下发的目标位姿（舞台世界系，20ms 一拍）。
     */
    @Override
    public void follow(double targetXM, double targetYM, double targetHeadingRad) {
        // 1. 零电机干测试锁或安全区/急停硬停（速度或加速度上限 <= 0）或目标非法 → 立即停机
        if (dryTestLock
                || activeMaxSpeedMps <= 0.0
                || activeMaxAccelMps2 <= 0.0
                || !Double.isFinite(targetXM)
                || !Double.isFinite(targetYM)
                || !Double.isFinite(targetHeadingRad)) {
            stop();
            return;
        }

        Pose2d current = hardware.getStagePose();
        if (current == null
                || !Double.isFinite(current.getX())
                || !Double.isFinite(current.getY())
                || !Double.isFinite(current.getRotation().getRadians())) {
            // 里程计异常：fail-closed 停机
            stop();
            return;
        }

        double dx = targetXM - current.getX();
        double dy = targetYM - current.getY();
        double dist = Math.hypot(dx, dy);

        double desiredVx = 0.0;
        double desiredVy = 0.0;
        if (dist > POSITION_DEADBAND_M) {
            double speed = Math.min(activeMaxSpeedMps, KP_XY * dist);
            desiredVx = (dx / dist) * speed;
            desiredVy = (dy / dist) * speed;
        }

        // 加速度斜率限幅（防止进入互动区限速或启停时冲击）
        double dvx = desiredVx - lastCmdVxMps;
        double dvy = desiredVy - lastCmdVyMps;
        double dvMag = Math.hypot(dvx, dvy);
        double maxDv = Math.max(0.0, activeMaxAccelMps2) * DT_S;
        double cmdVx = desiredVx;
        double cmdVy = desiredVy;
        if (dvMag > maxDv && dvMag > 1e-9) {
            double scale = maxDv / dvMag;
            cmdVx = lastCmdVxMps + dvx * scale;
            cmdVy = lastCmdVyMps + dvy * scale;
        }

        // 最终双重钳制线速度不超过 activeMaxSpeedMps 与 Constants.MAX_SPEED_MPS
        double hardMaxV = Math.min(activeMaxSpeedMps, Constants.MAX_SPEED_MPS);
        double cmdSpeed = Math.hypot(cmdVx, cmdVy);
        if (cmdSpeed > hardMaxV && cmdSpeed > 1e-9) {
            double ratio = hardMaxV / cmdSpeed;
            cmdVx *= ratio;
            cmdVy *= ratio;
        }

        // 航向闭环（按当前有效速度占全局上限比例同步缩放最大角速度，保证 P1/互动区低速平稳）
        double headingErr = MathUtil.angleModulus(targetHeadingRad - current.getRotation().getRadians());
        double omegaCap = MAX_OMEGA_RAD_PER_S * (hardMaxV / Math.max(1e-6, Constants.MAX_SPEED_MPS));
        double cmdOmega = Math.abs(headingErr) > HEADING_DEADBAND_RAD
            ? MathUtil.clamp(KP_THETA * headingErr, -omegaCap, omegaCap)
            : 0.0;

        lastCmdVxMps = cmdVx;
        lastCmdVyMps = cmdVy;
        hardware.driveFieldRelative(new ChassisSpeeds(cmdVx, cmdVy, cmdOmega));
    }

    /** 显式停机：立即清零缓存速度并撤销所有电机输出 */
    @Override
    public void stop() {
        lastCmdVxMps = 0.0;
        lastCmdVyMps = 0.0;
        hardware.stopMotors();
    }

    @Override
    public double poseXM() {
        Pose2d p = hardware.getStagePose();
        return (p != null && Double.isFinite(p.getX())) ? p.getX() : 0.0;
    }

    @Override
    public double poseYM() {
        Pose2d p = hardware.getStagePose();
        return (p != null && Double.isFinite(p.getY())) ? p.getY() : 0.0;
    }

    @Override
    public double poseHeadingRad() {
        Pose2d p = hardware.getStagePose();
        return (p != null && Double.isFinite(p.getRotation().getRadians()))
            ? p.getRotation().getRadians()
            : 0.0;
    }

    @Override
    public double velocityMps() {
        return Math.hypot(lastCmdVxMps, lastCmdVyMps);
    }

    public boolean isDryTestLocked() {
        return dryTestLock;
    }

    /**
     * 显式数学工具：将标准 FRC 场地左下角原点 Pose2d 转换为 RoboATC 舞台中心系 Pose2d。
     * 公式与演控端 externalImport.ts 的 createFieldCenterToStageTransform 逐项一致：
     *   p_stage = R(rotationRad) * (p_frc - [fieldLengthM/2, fieldWidthM/2])
     *
     * @param fieldPose    FRC 场地系位姿（米/弧度）
     * @param fieldLengthM 场地长度（米，如 12.0 或 17.548）
     * @param fieldWidthM  场地宽度（米，如 8.0 或 8.052）
     * @param rotationRad  场地相对舞台的逆时针旋转角（弧度，常规对齐为 0.0）
     * @return RoboATC 舞台中心系位姿
     */
    public static Pose2d frcFieldPoseToStage(
            Pose2d fieldPose, double fieldLengthM, double fieldWidthM, double rotationRad) {
        double dx = fieldPose.getX() - fieldLengthM / 2.0;
        double dy = fieldPose.getY() - fieldWidthM / 2.0;
        double c = Math.cos(rotationRad);
        double s = Math.sin(rotationRad);
        double stageX = c * dx - s * dy;
        double stageY = s * dx + c * dy;
        double stageHeading = MathUtil.angleModulus(fieldPose.getRotation().getRadians() + rotationRad);
        return new Pose2d(stageX, stageY, new edu.wpi.first.math.geometry.Rotation2d(stageHeading));
    }
}
