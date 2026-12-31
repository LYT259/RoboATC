package frc.roboatc;

import edu.wpi.first.wpilibj.RobotBase;

/** RoboATC 机器人入口（WPILib 标准模板）。 */
public final class Main {
    private Main() {}

    public static void main(String... args) {
        RobotBase.startRobot(Robot::new);
    }
}
