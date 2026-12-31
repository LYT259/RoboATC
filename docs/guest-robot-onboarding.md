**English** | [简体中文](./guest-robot-onboarding.zh-CN.md)

# Guest Robot Half-Day Onboarding Guide

This guide walks a visiting FRC team through joining a multi-robot RoboATC stage show in half a day (roughly 4 hours). Keep the robot on blocks or dry-test locked until every link and safety stop is verified.

---

## Half-Day Schedule

| Window | Focus | Exit Gate |
|---|---|---|
| Hour 0–1 | Team number, radio, measured bumpers | Static IP pings; real bumper size entered |
| Hour 1–2 | Wire `DriveInterfaceTemplate`, dry-test | NT4 topics live; 750 ms clock-loss stop + E-stop pass |
| Hour 2–3 | Odometry sign check, Safety Ladder `P1 → P2 → P3` | Clean direction, interaction-zone cap, safety-zone hard stop |
| Hour 3–4 | Import external paths, OBB clearance check, perimeter pass | Zero conflicts; Preflight all-green for rehearsal |

---

## 1. Team Number, Radio & Network

- Assign each robot on the show VLAN a unique FRC team number (for example, keep the visiting team's official number as long as it does not collide with another robot on stage).
- Program the radio to the show SSID and static IP scheme: `10.TE.AM.2` for the roboRIO on wired/VLAN links, or `172.22.11.2` for direct USB bench setup.
- On the macOS show console, add IP aliases for every active team before starting multi-DS:
  ```bash
  sudo ./scripts/setup-aliases.sh add <iface> <teamNumber>
  ```
- Deploy robot code with explicit numeric IP locking so GradleRIO never stalls on unrelated interfaces:
  ```bash
  JAVA_HOME="$HOME/wpilib/2026/jdk" ./gradlew printDeployLocations --offline -PteamNumber=<TEAM> -PdeployHost=10.<TE>.<AM>.2
  JAVA_HOME="$HOME/wpilib/2026/jdk" ./gradlew deploy -PteamNumber=<TEAM> -PdeployHost=10.<TE>.<AM>.2
  ```
- Always use numeric IPs (`10.TE.AM.2` / `172.22.11.2`) rather than `.local` mDNS names.

---

## 2. Measure True Bumper Dimensions & Attach `settings.json`

Never rely on CAD guesses or default `0.9 × 0.8 m` footprints for a guest chassis.

1. Measure the robot's outer bumper length (`+x` front-to-back) and width (`+y` side-to-side) with a tape measure in meters, including protruding fasteners or intake guards.
2. Note any bumper center offset (`bumperOffsetX`, `bumperOffsetY`) relative to the odometry center.
3. Update the robot's constants (`ROBOT_LENGTH_M`, `ROBOT_WIDTH_M`) so the onboard `StageZoneGuard` protects the real outer perimeter.
4. If the visiting team brings PathPlanner `.path` or Choreo `.traj` routines, drop both the trajectory file and their PathPlanner `settings.json` into RoboATC's External Import panel:
   - RoboATC reads both 2025/2026 flat `settings.json` and 2024 nested `robotConfig` formats, binding the real bumper dimensions and drive limits automatically.
   - Choose the explicit coordinate transform (`FRC Field Center → Stage Origin` or custom SE(2) offset + rotation) so trajectories land cleanly inside the stage frame.
   - Run the **Multi-Robot Bumper Margin Interference Check** (default `marginM = 0.15 m`) to verify pairwise bumper clearance and stage safety-zone boundaries before running on stage.

---

## 3. Coordinate Frame & NT4 Topic Contract

RoboATC uses a single world frame across console, simulator, and robot:
- Origin `(0, 0)` at stage center
- `+x` stage right, `+y` toward the audience
- Units: meters and radians (`0 rad` faces `+x`, counter-clockwise positive)

### Required NT4 Topics (`<N>` = team number)

| Topic | Direction | Type / Payload | Purpose |
|---|---|---|---|
| `/roboatc/clock` | Console → Robot | JSON / array | Master show clock (10 Hz); >750 ms loss triggers immediate stop |
| `/roboatc/safety/ladder` | Console → Robot | `double` | Global scale (`0.05` P1, `0.25` P2, `1.0` P3); defaults to `0.05` if unseen |
| `/roboatc/stage/zones` | Console → Robot | JSON | Stage four-zone polygons and speed/exclusion rules |
| `/roboatc/<N>/cmd` | Console → Robot | JSON | `arm`, `start`, `hold`, `resume`, `stop` |
| `/roboatc/<N>/dispatchDirective` | Console → Robot | JSON | Multi-robot yield, hold, resume, single-stop, E-stop latch |
| `/roboatc/<N>/pose` | Robot → Console | `double[4]` | `[tShowUs, xM, yM, headingRad]` at 20 ms |
| `/roboatc/<N>/health` | Robot → Console | JSON | DS link, enabled, estopped, clock link, show state, fault |
| `/roboatc/<N>/hardware` | Robot → Console | JSON | One-shot roboRIO model and image version at boot |
| `/roboatc/<N>/yieldState` | Robot → Console | JSON | Live yield/hold state and trajectory report |
| `/roboatc/<N>/perimeterCheck` | Robot → Console | JSON | Pre-show perimeter verification telemetry |

---

## 4. Wiring `DriveInterfaceTemplate.java`

Start from [DriveInterfaceTemplate.java](../robot/guest-template/DriveInterfaceTemplate.java) instead of rewriting the show coordinator:

1. Implement the 3-method `DriveHardwareAdapter` around your existing swerve or differential drivetrain:
   - `getStagePose()` — convert your odometry/vision pose to stage-center coordinates (helper `frcFieldPoseToStage(...)` is included).
   - `driveFieldRelative(ChassisSpeeds)` — run your velocity closed loop without exceeding the commanded speeds.
   - `stopMotors()` — cut all drive/steer output immediately.
2. Leave `DRY_TEST_LOCK = true` during initial bench integration so no motor can move while verifying NT4 telemetry, clock-loss stop, and E-stop latching.
3. Never bypass `applySpeedLimit(maxSpeedMps, maxAccelMps2)`. When it receives `0` or non-finite values, the template cuts output immediately (fail-closed).

---

## 5. Safety Ladder (`P1 → P2 → P3`)

Never jump straight to full speed with a newly integrated robot.

1. **Bench Dry-Test (`DRY_TEST_LOCK = true`)**:
   - Confirm `/roboatc/<N>/pose`, `health`, and `hardware` update on the console.
   - Disconnect the console or pause clock broadcast → robot reports clock fault within 750 ms.
   - Press Console E-stop → verify `estopped = true` latches and does not auto-resume.
2. **P1 (5% speed limit, wheels on floor in clear area)**:
   - Unlock `DRY_TEST_LOCK = false`, keep RoboATC on **P1**.
   - Command a short test move: verify `+x` moves stage-right, `+y` moves toward the audience, and CCW rotation matches the console radar.
   - Nudge the robot pose across the safety-zone edge in simulation/test → verify immediate hard stop and fault message.
   - Trigger both software E-stop and physical E-stop; verify neither auto-resumes when cleared.
3. **P2 (25% speed limit)**:
   - Run the robot's solo show segment.
   - Verify speed drops smoothly inside the interaction zone and holds cleanly on `yield_hold`.
4. **P3 (100% show speed cap, still clamped to `Constants.MAX_SPEED_MPS = 1.5 m/s`)**:
   - Promote to P3 only after P1 and P2 finish without faults, drift, or safety-zone warnings.

Physical E-stop always overrides software E-stop. Any operator or safety spotter may stop the robot at any time.

---

## 6. Perimeter Check & Go-Live Sign-Off Checklist

Complete every box before allowing the guest robot into a multi-robot rehearsal or live performance:

- [ ] Unique team number set in `gradle.properties` and verified on roboRIO
- [ ] Radio linked on show VLAN; numeric IP ping and NT4 `5810` / DS `1110` healthy
- [ ] Outer bumpers tape-measured; values entered in robot constants and console `settings.json`
- [ ] Odometry origin and axis signs verified (`+x` right, `+y` audience, CCW positive)
- [ ] Dry-test lock passed: 750 ms clock-loss stop, single-stop latch, E-stop latch verified
- [ ] External paths checked with OBB-SAT margin (`>= 0.15 m`) against all stage robots and safety zones — zero conflicts
- [ ] Safety Ladder stepped cleanly through `P1 → P2 → P3`
- [ ] Low-speed perimeter check completed along the inner safety-zone boundary with zero intrusions
- [ ] Battery >= 12.2 V before start, robot placed within `0.15 m` of path start, Preflight panel all-green

---

If RoboATC helps your team put robots on stage, feel free to star the repository and follow [LYT259](https://github.com/LYT259) on GitHub.
