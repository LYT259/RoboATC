[English](./guest-robot-onboarding.md) | **简体中文**

# 跨校借车「半天接入包」指南与标定检查单

这份指南帮助来访或外借的 FRC 队伍在半天（约 4 小时）内把现有机器人安全接入 RoboATC 多机舞台演控。在全部链路和停机保护验证通过前，务必保持架空轮子或开启零电机干测试锁。

---

## 半天节奏总览

| 时段 | 目标 | 放行门槛 |
|---|---|---|
| 第 1 小时 | 队号、无线电、卷尺实测保险杠 | 数字 IP 连通；真实外廓录入完毕 |
| 第 2 小时 | 接线 `DriveInterfaceTemplate` 与干测试 | NT4 主题在线；断时钟 750ms 停机与急停锁存通过 |
| 第 3 小时 | 里程计方向校验与安全阶梯 `P1 → P2 → P3` | 轴向无误、互动区限速与安全区硬停均生效 |
| 第 4 小时 | 导入外部路径、OBB 裕度预检与低速巡边 | 全队零干涉、巡边通过、Preflight 全绿放行 |

---

## 1. 队号、无线电与网络配置

- 为同台演出的每台车分配唯一 FRC 队号（只要不与现有车撞号，直接沿用客队队号即可）。
- 无线电刷入演出场馆 SSID 与固定网段：有线/场馆 VLAN 下 roboRIO 固定为 `10.TE.AM.2`，USB 台架直连为 `172.22.11.2`。
- 在 macOS 演控主控机上为新加入的队号添加本机 IP alias，再启动 multi-DS：
  ```bash
  sudo ./scripts/setup-aliases.sh add <网卡名> <队号>
  ```
- 部署代码时显式锁定单一数字 IP，防止 GradleRIO 探测无关网卡或代理通道：
  ```bash
  JAVA_HOME="$HOME/wpilib/2026/jdk" ./gradlew printDeployLocations --offline -PteamNumber=<队号> -PdeployHost=10.<TE>.<AM>.2
  JAVA_HOME="$HOME/wpilib/2026/jdk" ./gradlew deploy -PteamNumber=<队号> -PdeployHost=10.<TE>.<AM>.2
  ```
- 全程使用数字 IP（`10.TE.AM.2` / `172.22.11.2`），不依赖 `.local` mDNS 域名解析。

---

## 2. 实测保险杠尺寸与 `settings.json` 伴读

绝不要拿 CAD 估算值或默认的 `0.9 × 0.8 m` 外廓直接跑跨校合演。

1. 用卷尺实测机器人含保险杠与外伸结构件的最外轮廓：车长（`+x` 前后方向）与车宽（`+y` 左右方向），单位米。
2. 若保险杠中心与里程计旋转中心不重合，记录 `bumperOffsetX` / `bumperOffsetY`。
3. 将实测值同步写入机器人端 `Constants`（`ROBOT_LENGTH_M`、`ROBOT_WIDTH_M`），确保机载 `StageZoneGuard` 按真实外廓防越界。
4. 若客队自带 PathPlanner `.path` 或 Choreo `.traj` 路线，在 RoboATC「外部路径导入」面板中把路径文件和对方的 `settings.json` 一起拖入：
   - 演控端同时兼容 PathPlanner 2025/2026 扁平格式与 2024 `robotConfig` 嵌套格式，自动绑定真实保险杠尺寸和驱动上限。
   - 选择显式坐标对齐（`FRC 场地中心 → 舞台原点` 或自定义 SE(2) 平移旋转），确认路线完整落在舞台表演区内。
   - 运行「多机保险杠安全裕度干涉预检」（默认安全裕度 `marginM = 0.15 m`），确认每对车实际净距与舞台四区安全区边界全部安全后再上台。

---

## 3. 舞台坐标系与 NT4 主题契约

演控端、仿真器和机器人端严格共用同一世界坐标系：
- 原点 `(0, 0)` 在舞台中心
- `+x` 向舞台右侧，`+y` 朝向观众方向
- 单位：米与弧度（`0 rad` 朝向 `+x`，逆时针为正）

### 核心 NT4 主题清单（`<N>` 为队号）

| Topic | 方向 | 数据格式 | 作用 |
|---|---|---|---|
| `/roboatc/clock` | 演控 → 机器人 | JSON / 数组 | 演出主时钟（10 Hz）；断联超 750 ms 必须立即停机 |
| `/roboatc/safety/ladder` | 演控 → 机器人 | `double` | 全局安全阶梯限幅（P1 `0.05` / P2 `0.25` / P3 `1.0`）；未收到默认 `0.05` |
| `/roboatc/stage/zones` | 演控 → 机器人 | JSON | 舞台四区多边形与限速/禁入规则 |
| `/roboatc/<N>/cmd` | 演控 → 机器人 | JSON | `arm` / `start` / `hold` / `resume` / `stop` |
| `/roboatc/<N>/dispatchDirective` | 演控 → 机器人 | JSON | 多机让行、停等、续行、单机停止与急停锁存 |
| `/roboatc/<N>/pose` | 机器人 → 演控 | `double[4]` | `[tShowUs, xM, yM, headingRad]`（20 ms 上报） |
| `/roboatc/<N>/health` | 机器人 → 演控 | JSON | DS 链路、使能、急停、时钟链路、演出状态与故障码 |
| `/roboatc/<N>/hardware` | 机器人 → 演控 | JSON | 上电一次上报 roboRIO 型号与镜像版本 |
| `/roboatc/<N>/yieldState` | 机器人 → 演控 | JSON | 实时让行/停等状态与预测轨迹回报 |
| `/roboatc/<N>/perimeterCheck` | 机器人 → 演控 | JSON | 开演前动态巡边自检进度与状态回报 |

---

## 4. 接入 `DriveInterfaceTemplate.java`

直接基于模板 [DriveInterfaceTemplate.java](../robot/guest-template/DriveInterfaceTemplate.java) 对接现有底盘，无需重写 `ShowCoordinator`：

1. 实现仅含 3 个方法的 `DriveHardwareAdapter`（舵轮 Swerve 与差速 Differential 均适用）：
   - `getStagePose()`：返回已换算到舞台中心系的当前位姿（模板内置 `frcFieldPoseToStage(...)` 显式转换方法）。
   - `driveFieldRelative(ChassisSpeeds)`：执行底盘速度闭环，严禁放大超过入参速度。
   - `stopMotors()`：立刻切断所有驱动/转向电机输出。
2. 首次通电联调时保持 `DRY_TEST_LOCK = true`，确保电机绝不转动，只验证 NT4 遥测、断时钟停机与急停锁存。
3. 严禁绕开 `applySpeedLimit(maxSpeedMps, maxAccelMps2)`：收到 `0` 或非有限值时模板会直接切停（失效关闭）。

---

## 5. 安全阶梯推进（`P1 → P2 → P3`）

新接入车辆严禁跳过低速档直接全速上场。

1. **台架零电机干测试（`DRY_TEST_LOCK = true`）**：
   - 确认演控端稳定收到 `/roboatc/<N>/pose`、`health` 与 `hardware`。
   - 断开演控或停发主时钟，确认机器人 750 ms 内报断时钟故障。
   - 触发演控急停，确认 `estopped = true` 锁存且解除后不会自动续行。
2. **P1 档（5% 限速，空旷区落地首动）**：
   - 将 `DRY_TEST_LOCK` 改为 `false`，演控锁定 **P1**。
   - 下发短距测试动作：核对 `+x` 向舞台右、`+y` 向观众、逆时针旋转与雷达画面完全一致。
   - 测试越近安全区边界时的硬停保护与故障回报。
   - 分别实测软件急停与物理急停，确认无自动复活使能。
3. **P2 档（25% 限速）**：
   - 单车跑通本机演出片段。
   - 确认进入互动区时自动平顺降速，收到 `yield_hold` 时就地稳停、释放后平滑续行。
4. **P3 档（100% 演出档，仍受 `Constants.MAX_SPEED_MPS = 1.5 m/s` 硬上限约束）**：
   - 仅在 P1 与 P2 全程零故障、无明显定位漂移且无安全区告警后升档。

任何时刻物理急停均高于软件急停；安全员或机械师可随时直接拍停。

---

## 6. 巡边与联排上台签核清单

借车机器人进入多机联排或正式登台前，须逐项打勾确认：

- [ ] `gradle.properties` 队号唯一，并与 roboRIO 实际队号一致
- [ ] 无线电连入演出网段，数字 IP、NT4 `5810` 与 DS `1110` 均稳定在线
- [ ] 卷尺实测外廓保险杠尺寸已写入机器人常量并伴读进演控端 `settings.json`
- [ ] 里程计原点与三轴方向（`+x` 右、`+y` 观众、逆时针为正）已实车核对
- [ ] 干测试锁下通过 750 ms 断时钟停机、单机停止锁存与全场急停锁存测试
- [ ] 外部导入路径已通过 OBB-SAT 保险杠裕度预检（`marginM >= 0.15 m`），全车对与安全区零冲突
- [ ] 已按顺序完成 `P1 → P2 → P3` 安全阶梯测试
- [ ] 已完成沿安全区内边界的低速验证巡边且全程零越界
- [ ] 电池电压 ≥ 12.2 V，车身就位在起点 `0.15 m` 容差内，Preflight 全绿放行

---

如果 RoboATC 帮到你们把机器人搬上舞台，欢迎给仓库点个 Star，并关注作者 [LYT259](https://github.com/LYT259)。
