**简体中文** | [English](./architecture.md)

# RoboATC 总体架构

本文件是仓库内面向 `beta` 的权威工程契约，涵盖模块边界、端口、NT4 主题、运行数据流、安全链、CI 门禁与关键 ADR。

> **真机边界说明**：离线仿真、multi-DS、有线局域网中枢、外部路径导入、音视频同步、五类 Radio 模拟刷写、本机回环 OSC 1.0 UDP 桥接、托管模拟演出、6 机整场彩排压测、机器人端 Java 单测与 **37 套无头静音 GUI 冒烟（480 项检查点）**均已离线验证通过。真机侧已实测到 roboRIO NT4 只读遥测一级；真机电机使能、安全阶梯逐档推进、真实舞台巡边、多机有线联调、实机 Radio 固件抓包（Cudy TR1200 / 老款 OM5P 固件版本差异）以及现场 QLab/灯光台 UDP 联调处于**真机台架与场馆待实测**阶段。

## 组件图

```
                        ┌────────────────────────────────────────────────────┐
                        │           演控主控主机（macOS / Linux）              │
                        │  ┌──────────────────────────────────────────────┐  │
                        │  │  apps/console（React + Tauri 桌面壳）          │  │
                        │  │  · 航空雷达 + 2D + 懒加载 3D 四区/光环         │  │
                        │  │  · 舞台四区编辑 + 动态低速巡边自检             │  │
                        │  │  · Preflight 硬门禁 + 安全阶梯                 │  │
                        │  │  · 视觉冲突预测/让行 + 按键板/WebHID 映射      │  │
                        │  │  · 音视频同步 + ?stageVideo=1 LED 大屏窗       │  │
                        │  │  · Radio 刷写 + 链路质量 + NT4 Topic 浏览器    │  │
                        │  │  · 回放音视频锁相 + OSC 输出 + 托管模拟        │  │
                        │  └────┬────────────┬────────────┬──────────┬────┘  │
                        │   nt-link    127.0.0.1:5899  :5898     :18320      │
                        │  (唯一 NT4)   multi-ds     radio-    osc-udp-      │
                        │               (独立进程)   flasher     bridge       │
                        └───────┼────────────┴───┬───────┼────────┼──────────┘
                                │ NT4 (5810)     │ DS    │ 局域网 │ UDP 53000/8000
                                │                │ 1110/ │ 5900   ▼
                        ┌───────┴────────────────┴───┐   ▼     QLab / 灯光台
                        │   有线交换机 / 路由器 / AP   │ 导演组 / 后台 /
                        └───┬─────┬─────┬─────┬──────┘ 监看端 / 备机
                            R-01 ………………… R-06（最多 9 台 roboRIO）
```

无硬件开发期由 `sim/fake-robot` 在 `127.0.0.1` 模拟 NT4 服务端、roboRIO DS 端点、机构遥测、硬件画像、可复现种子的冲突/吸球失败场景，以及可选的托管机队 HTTP 控制口（`:15890`，ADR-0005）。`sim/aggregator` 可选将全部 `/roboatc/` 主题聚合转发到 `:15810` 供 AdvantageScope 查看。

## 架构不变量

- **单一 NT4 通道**：所有 NT4 访问只经过 `packages/nt-link`（ADR-0003），演控 UI 不直接依赖任何 NT 客户端库。
- **multi-DS 独立进程**：`packages/multi-ds` 作为独立 Node 进程运行于 `127.0.0.1:5899`（ADR-0002）。UI 失联超过宽限期即全队失能；multi-DS 退出则 20 ms DS 心跳中断，触发 roboRIO NetComm 看门狗切断输出。
- **唯一演出时钟**：演出时钟（show-time）语义只定义在 `packages/show-protocol`。机器人轨迹、音频、视频与 OSC 时间码统一跟随 `tShowUs`，不各自按本地时间漂移。
- **世界坐标系**：原点 `(0, 0)` 在舞台中心，`+x` 向舞台右侧，`+y` 朝向观众方向，单位米与弧度（`0 rad` 朝向 `+x`，逆时针为正），以 `packages/field-model` 为准。
- **运行时零 Chrome（ADR-0021）**：`apps/console/src/` 与 `apps/console/package.json` 生产 `dependencies` 绝不引入 Playwright、Puppeteer 或 Chromium；Tauri 桌面壳仅使用系统 WebView。
- **命名即契约**：NT4 主题名、演出工程文件字段、本地控制 API 与持久化存储键均属对外契约，改动须同步文档与全部消费者。

## 模块与契约

| 模块 | 位置 | 职责 | 对外契约 |
|---|---|---|---|
| 演控台 UI | `apps/console` | 工作区流程（项目准备 → 机器人 → 路径编排 → 开演检查 → 现场演控 → 录制与回放 + `Radio 刷写`）、模块化 `appSections/`、航空雷达调度（`RadarDispatchView`）、2D 视图、懒加载 3D 舞台（`Stage3DLazy.tsx` + `stage3dOverlays.ts`：四区高度分层、巡边进度、冲突/状态光环；入口主包 `733.49 kB`、首屏剔除约 910 kB 3D 载荷、0 分包告警）、舞台四区编辑器、动态巡边面板、Preflight 硬门禁、安全阶梯（`P1`/`P2`/`P3`）与干测试锁、实体按键板/小键盘/WebHID 映射（12 项动作）、音视频同步与独立 LED 大屏窗（`?stageVideo=1`）、一键载入 2.5 分钟 6 机示范演出、外部路径导入（`ExternalImportPanel`）与保险杠裕度 OBB 预检、`RadioFlasherPanel`、`LinkQualityPanel`（有界环形缓冲 RTT/抖动/丢包/吞吐/断连事件）、`TopicBrowserPanel`（NT4 分层树、筛选、置顶观测、一键加图、防公式注入 CSV/JSON 导出）、`ReplayMediaBar`（JSONL/WPILOG 回放音视频锁相，默认应用内静音）、`OscOutputPanel`、`ManagedSimPanel`（隔离端口托管模拟 + 7 组机构卡点预设 + 确定性浏览器回退）、结构化演后复盘报告（诊断 zip 内含 `post-show-report.md` 与摘要 JSON）、**10 语 1,142 键**（`zh-CN`/`zh-HK`/`zh-TW`/`en-US`/`fr-CA`/`he-IL` RTL/`ja-JP`/`pt-BR`/`es-MX`/`tr-TR`；8 份手写包 + 运行时派生 `zh-TW`/`zh-HK`，`zh-MO` 并入 `zh-HK`，按英文名 A→Z 排并显示各语言自称——ADR-0008 + ADR-0028）、浅/深主题、应用内更新。内置 AI 助手界面保持暗发布（`AI_UI_ENABLED = false`，ADR-0027），底层工具链持续受测 | — |
| NT4 接入层 | `packages/nt-link` | 连接活动机队（常规 4–6 台，仿真拓扑预留 9001–9009），收位姿/健康/机构/组件姿态/硬件画像/视觉改线/让行状态/巡边上报/RTT，发命令/时钟/阶梯/四区/调度指令 | `NtLink` 接口 |
| 演出协议 | `packages/show-protocol` | 规范 NT4 主题（`ntTopics`、`dispatchTopics`）、演出时钟语义、舞台四区、视觉改线与冲突预测器（`DispatchController`）、按键板调度与让行状态机（`canAutoResumeAfterYield`）、局域网多机位监看协议（`lan-monitor.ts`）、日志格式 | 纯 TS 类型、校验器与状态机 |
| 场地模型 | `packages/field-model` | 世界坐标系、`FieldMap`（WPILib AprilTag JSON 双向转换）、舞台四区几何与全车身 OBB 分区判定（`stageZones.ts`）、安全区内边界巡边路径生成（`perimeter.ts`）与动态巡边自检状态机（`perimeterCheck.ts`）、150 秒四幕 6 机示范演出模板与离线 WAV 合成（`demoShowTemplate.ts`）、演出工程四要素（`showFile.ts`）、音视频轨校验与大屏协议（`videoTrack.ts`）、零依赖 OSC 1.0 二进制编解码 / `#bundle` / QLab 映射 / 急停失效关闭调度器（`oscTimecode.ts`）、PathPlanner `.path` + 双代 `settings.json` / Choreo `.traj` / PathBlender `.ghostauto` 导入 + SE(2) 变换 + 保险杠裕度 OBB-SAT 预检（`externalImport.ts`）、队形模板、Catmull-Rom 平滑、静态障碍 | 纯类型与纯函数 |
| multi-DS | `packages/multi-ds` | FRC DS 20 ms UDP 心跳、使能/失能/急停、`DsBackend` 后端抽象（ADR-0016）、本机 `5899` 主控 API、可选有线局域网 `5900` 多机位监看与全终端急停中枢（`lan-hub.ts`）、独立可选单机停止、`0.0.0.0` 单机绑定校验、确认门控 `rebootRio`（Request `0x08`，1.5 s 有界脉冲） | 独立进程 + WS `:5899`（本机）/ `:5900`（可选局域网） |
| Radio 刷写服务 | `packages/radio-flasher` | 单台机器人 Radio 一键刷写与固件升级（OpenMesh `OM5P-AN`/`AC`/`AC v2`、Vivid-Hosting `VH-109`、WCP V2 全球版 `WCP-2212` 与中国区版 `WCP-2806` 5 GHz 默认/海外解锁、Cudy AC1200 `TR1200`，含 1–5 位队号 `10.TE.AM.1/2` 换算、NI `00:80:2F` 自动识别与 DHCP 重开恢复）、有线口临时 IP 别名自动托管、三向与 SHA-256 固件防呆、内置五类 `--mock` 模拟器（ADR-0032） | 独立进程 + HTTP/SSE `:5898`（仅本机） |
| OSC UDP 桥接 | `scripts/osc-udp-bridge.mjs` | 本机 WebSocket（`127.0.0.1:18320`）→ UDP OSC 1.0 转发服务，对接 QLab（`53000`）/ 灯光台（`8000`），内置急停失效关闭锁存与 `--self-test` | CLI（`npm run osc-bridge`） |
| Tauri 桌面壳 | `apps/console/src-tauri` | 原生窗口、内置 Node 与 `roboatc-sim.cjs` / `roboatc-multids.cjs` / `roboatc-radio.cjs` 侧车管理、系统级空格急停、macOS Dock 图标切换（`objc2`）、dialog/fs/shell/updater/store 插件（`Cargo.lock` 锁定 `rustls 0.23.45`） | `RoboATC.app` + DMG + 应用内更新（ADR-0007） |
| 模拟机器人 | `sim/fake-robot` | 无硬件 NT4 服务端 + DS 端点 + 5 节点 `componentPoses` 与机构卡点引擎（`mechCues.ts`）+ 电池消耗 + 硬件画像 + 可注入种子 `--scenario yolo-conflict\|intake-fail\|combined` + 本机回环托管机队 HTTP 控制口（`managedFleet.ts`，`:15890`） | CLI（`npm run sim`、`npm run sim:managed`） |
| AS 聚合转发 | `sim/aggregator` | 将全队 `/roboatc/` 主题汇总到单一 NT4 服务端（`:15810`）供 AdvantageScope 接入 | CLI（`npm run aggregate`） |
| 机器人代码 | `robot/roboatc-robot` | WPILib 2026（冻结栈，ADR-0004）：`ShowClock`、`ShowCommandReceiver`、`ShowCoordinator`、`ShowTrajectory`（锚点精确限幅梯形，ADR-0026）、`StageZoneGuard`、`DispatchDirectiveReceiver`、`SafetyLadder`、`KinematicDrive`、`HardwareReporter`、`TelemetryPublisher` | `show-protocol` NT4 主题 |
| 借车接入模板 | `robot/guest-template` | `DriveInterfaceTemplate.java`：3 方法 `DriveHardwareAdapter` + `DRY_TEST_LOCK` + `frcFieldPoseToStage` 转换辅助 | [跨校借车接入指南](./guest-robot-onboarding.zh-CN.md) |

## 回归门禁与 CI

- **本地一键回归（`npm run regression`）**：执行 7 个 workspace `typecheck`、演控台生产 `build`（入口主包 `733.49 kB`、0 分包告警）、**14 组单元检查**（`show-protocol`、`field-model`、`radio-flasher`、`console-slim-check`、`link-topic-check`、`replay-osc-check`、`managed-sim-check`、`i18n-check`、`fieldmap-check`、`glb-check`、`formation-check`、`updatechannel-check`、`keypad-check`、`stage3d-zones-check`）、可选 `robot/roboatc-robot` Gradle 编译与测试，以及 **37 套无头静音 GUI 冒烟（480 项检查点）**，并在串行冒烟之间自动复位共享 multi-DS 急停闩锁。支持 `-- --no-gui`、`-- --no-robot`、`-- --quick`。
- **五包单元测试**：`show-protocol`（16）、`multi-ds`（10）、`field-model`（88）、`fake-robot`（26）、`radio-flasher`（11）。
- **整场彩排压测（`npm run rehearsal -- --quick`）**：在隔离端口基址 `17000` 上跑完 7 阶段 6 机全闭环，覆盖 150 秒示范模板、动态巡边门禁、实网 NT4/DS/5900 通信、组合视觉冲突与吸球失败、5900 导演端急停锁存与端口零残留退出。
- **GitHub Actions CI（[.github/workflows/ci.yml](../.github/workflows/ci.yml)）**：在向 `beta` / `stable` 推送或发起 PR 时触发，并按分支自动取消旧运行：
  - `node-and-checks`（`ubuntu-latest`，Node 22）：`npm ci`、`npm run typecheck`、五包单测、`npm run build`、`npm run regression -- --no-gui --no-robot`、`osc-udp-bridge.mjs --self-test`（隔离端口 `18788`/`18798`）、ADR-0021 运行时零 Chrome 静态检查与公开仓库隐私卫生门禁。
  - `rust-check`（`macos-latest`）：核验 `Cargo.lock` 锁定 `rustls >= 0.23.45`，准备干净 checkout 所需的 `dist/` 与 `externalBin` 侧车占位后执行 `RUSTFLAGS="-D warnings" cargo test --locked` 与 `cargo check --locked`。

## 端口一览

| 端口 | 协议 | 用途 |
|---|---|---|
| `5810`（`/5811` TLS） | NT4 WebSocket | 遥测、演出时钟、四区规则、演出命令与调度（真机） |
| `TCP 1740` | FRC DS | roboRIO → DS 连接管理（标签化数据，真机抓包待实测） |
| `UDP 1110` | FRC DS | DS → roboRIO 控制包（20 ms / 50 Hz 心跳） |
| `UDP 1150` | FRC DS | roboRIO → DS 状态包（20 ms） |
| `5898` | 本地 HTTP + SSE | `@roboatc/radio-flasher` 单台一键刷 Radio 本地控制 API（仅 `127.0.0.1`，ADR-0032） |
| `5899` | 本地 WebSocket | `multi-ds` 主控控制 API（仅 `127.0.0.1`，ADR-0002） |
| `5900` | 有线局域网 WebSocket | 可选 `multi-ds` 多机位监看与全终端急停中枢（`--lan-host`，令牌 + CIDR 保护） |
| `15810` | 本地 NT4 | AdvantageScope 聚合转发器（`npm run aggregate`） |
| `15890` | 本地 HTTP | 可选 `sim/fake-robot` 托管机队控制口（`npm run sim:managed`，仅 `127.0.0.1`） |
| `18320` → `53000`/`8000` | 本地 WS → UDP | 可选 `osc-udp-bridge.mjs`（`127.0.0.1:18320`）向 QLab（`53000`）或灯光台（`8000`）转发 OSC 1.0 UDP |

**仿真本地端口约定**（全部绑定 `127.0.0.1`；队号预留 `9001–9009`，按 `team % 100` 推导）：
- 机器人 NT4 服务端：`15801–15809`
- 机器人 DS 端点：`15101–15109`
- 逻辑 DS 本地端口：`15001–15009`（收发共用同一 socket；真机模式经 `LogicalDsConfig.statusPort` 独立监听 `1150`）。
- 整场彩排压测（`npm run rehearsal`）：隔离端口基址 `17000`（`17001–17006`、`17101–17106`、`17801–17806`、`17899`、`17900`）。

FMS 侧端口（`1160`/`1750`/`1121` 等）本项目不使用，仅记录在 [ds-protocol-2026.zh-CN.md](./protocol/ds-protocol-2026.zh-CN.md) 中备查。

## NT4 主题全集（`@roboatc/show-protocol`）

### 核心演出、安全与遥测主题（`ntTopics`）

| Topic | 类型 | 方向 | 内容 |
|---|---|---|---|
| `/roboatc/clock` | JSON | 演控 → 全部 | `{tMonotonicUs, tShowUs, running}`（10 Hz，排练倍率在此生效） |
| `/roboatc/safety/ladder` | `double` | 演控 → 全部 | 全局速度/加速度限幅系数（`0.05` P1 / `0.25` P2 / `1.0` P3；未收到默认 `0.05`） |
| `/roboatc/stage/zones` | JSON | 演控 → 全部 | `StageZoneConfig` 四区多边形与限速/禁入规则 |
| `/roboatc/<N>/pose` | `double[4]` | 机器人 → 演控 | `[tShowUs, xM, yM, headingRad]`（20 Hz） |
| `/roboatc/<N>/health` | JSON | 机器人 → 演控 | `{dsLinked, enabled, estopped, clockLinked, showState, codeVersion, fault}` |
| `/roboatc/<N>/cmd` | JSON | 演控 → 机器人 | `arm`（可选带路径）/ `start` / `hold` / `resume` / `stop` |
| `/roboatc/<N>/componentPoses` | JSON | 机器人 → 演控 | `[{name, xM, yM, zM, qx, qy, qz, qw}]`（10 Hz，AdvantageScope Pose3d 约定） |
| `/roboatc/<N>/telemetry/<ch>` | `double` | 机器人 → 演控 | 机构遥测通道（`turretSpeedTarget`、`turretSpeedActual`、`turretVoltage`，10 Hz） |
| `/roboatc/<N>/hardware` | JSON | 机器人 → 演控 | `{rioModel, rioImage}`（上电上报一次） |
| `/roboatc/<N>/visionRoute` | JSON | 机器人 → 演控 | `VisionRerouteTrajectory` 视觉任务动态改线预测轨迹 |
| `/roboatc/<N>/dispatchDirective` | JSON | 演控 → 机器人 | `RobotDispatchDirective`（`yield_decelerate` / `yield_hold` / `priority_proceed` / `yield_auto_resume` / `switch_task` / `single_stop`） |
| `/roboatc/<N>/yieldState` | JSON | 机器人 → 演控 | `RobotYieldState` 与调度轨迹/任务执行回报 |
| `/roboatc/<N>/perimeterCheck` | JSON | 机器人 → 演控 | `PerimeterRobotCheckReport` 开演前动态巡边状态上报 |

### 调度子系统主题（`dispatchTopics`）

`dispatchTopics` 直接复用 `visionRoute`、`yieldState`（`robotDispatchState`）与 `dispatchDirective`（`robotDispatchCmd`），并新增两条演控侧主题：

| Topic | 类型 | 方向 | 内容 |
|---|---|---|---|
| `/roboatc/dispatch/snapshot` | JSON | 演控 → 雷达/监看 | 全场冲突预测与调度状态快照 |
| `/roboatc/dispatch/keypad` | JSON | 按键板 → 演控 | 实体/软按键板现场操作指令事件 |

## 舞台四区、3D 叠加层与动态巡边硬门禁

1. **四类舞台分区**（`StageZoneConfig`）：
   - `performance`（表演区）：舞台主体空间，正常表演上限 `1.5 m/s`，巡边阶段强制低速。
   - `interaction`（互动区）：近观众区域，显式限速（建议初值 `0.8 m/s`，可按场配置，须实车体感确认）。
   - `safety`（安全区）：最外圈工作人员站立区，`entry: 'forbid'`、`maxSpeedMps: 0`，禁止通过覆写放宽，按旋转后的全车身 OBB 判定越界。
   - `entry-exit`（进退场区）：后台上/下台口（建议初值 `0.6 m/s`），正常表演期禁入，进退场模式放行。
2. **3D 舞台叠加层（`stage3dOverlays.ts`）与懒加载（`Stage3DLazy.tsx`）**：
   - 地面、网格、四区填充与边框、轨迹、巡边路径与进度、冲突光环、机器人状态光环和电子围栏分别位于严格递增的 Y 高度层（`STAGE3D_LAYER_Y`，`depthWrite: false`），消除共面闪烁。
   - `Stage3D` 与 `three` / `@react-three/fiber` 分包仅在切入 3D 视图时按需加载，首屏入口主包由 `1,268.89 kB` 降至 `733.49 kB`（`-42.2%`）。
3. **动态巡边自检（`perimeterCheck.ts`）与 Preflight 硬门禁（`PreflightPanel.tsx`）**：
   - 沿安全区内边界可通行侧生成低速巡边闭环（建议初值 `0.5 m/s`，额外净距余量 `0.15 m`）。
   - 状态机：`idle → running (static_check → running_loop → returning) → passed | failed | aborted`。安全区入侵、起位/朝向超差、轨迹漂移、车距违规、超速、低电、断链、超时或急停均立刻失效关闭。
   - Preflight 逐项核查 `multi-DS`、安全阶梯、演出四要素、动态巡边全队通过（`isPerimeterReadyToStart`）、在线机数、电池电压（`<11.5 V` 告警 / `<11.0 V` 失败）、场地、路径/四区违规、录制缓冲、磁盘剩余（`<5 GB` 告警 / `<1 GB` 失败）及就位误差（`<= 0.15 m`）。

## 运行时调度、媒体同步、OSC 与演后复盘

1. **开演与冲突让行调度**：通过 Preflight（可按需锁定**演出模式**），由 `multi-ds`（`127.0.0.1:5899`）使能，经 NT4 下发 `arm`，随后广播 `start(tStartShowUs)` 与 10 Hz `ShowClockSample`。`DispatchController` 预测到视觉改线冲突时，若未指定先行车，双车沿原路减速停稳在冲突点前；操作员经键盘、小键盘、宏键盘、WebHID 或屏幕按键指定先行 A/B 后，后行车停让并在冲突解除后经 `canAutoResumeAfterYield()` 自动续行。急停或单机停止期间绝不触发自动续行。
2. **现场音视频与 LED 大屏窗**：`useAudioSync` 与 `useVideoSync` 跟随 `tShowUs + offsetS` 与排练倍率（`0.25x`–`1.0x`），漂移超 `120 ms`（音频）或 `150 ms`（视频）自动重同步。`?stageVideo=1` 经同源 `BroadcastChannel('roboatc-stage-video')` 同步（`500 ms` 心跳、`2.5 s` 超时），急停、停演、黑屏卡点或主控断联时自动黑屏保护。
3. **OSC 1.0 时间码与卡点输出（`oscTimecode.ts` + `scripts/osc-udp-bridge.mjs`）**：编码 `/roboatc/timecode`、`/roboatc/cue/<kind>`、QLab `/cue/<id>/start`（或 `/workspace/<ws>/cue/<id>/start`）、`/roboatc/state` 及急停失效关闭报文（`/roboatc/estop` + `/panic` / `/workspace/<ws>/panic`）。调度器与 UDP 桥接均在急停时锁存并拒绝转发常规卡点，直至显式确认复位（`confirmed: true`），复位后仅回到 `stopped` 而不发 `/start`。
4. **链路诊断、Topic 浏览器、回放锁相与复盘报告**：
   - `linkQuality.ts` 以有界环形缓冲统计每机 RTT（`min`/`avg`/`p95`/`max`）、抖动、丢包率、NT4 吞吐与断连事件，输出 `healthy` / `degraded` / `critical` 评级。
   - `topicBrowserModel.ts` 构建可搜索的 NT4 分层目录树，支持置顶观测、迷你趋势线、一键加图以及防公式注入 CSV/JSON 导出。
   - `replayMediaSync.ts` 将本地音视频锁相到 JSONL 或 WPILOG 回放时间轴（支持 `recording` / `show` 时钟、`0.25x`–`4x` 倍速，默认应用内静音且绝不触碰系统音量）。
   - `diagnostics.ts` 导出零依赖 zip 诊断包，内置 `post-show-report.md` 与摘要 JSON（巡边实测、保险杠尺寸来源、冲突让行统计与脱敏日志）。

## 安全链（故障行为）

- **演控 UI 崩溃或断联**：`multi-ds` 在宽限期（默认 `2 s`，可配 `>= 250 ms`，不可关闭；监看端心跳绝不刷新主控宽限期）后自动全队失能。
- **`multi-ds` 进程退出**：20 ms DS UDP 心跳停止，roboRIO NI NetComm 看门狗在数百毫秒内切断输出。
- **机器人代码崩溃**：DS 状态包中 `robotCode` 标志位掉落，演控台实时告警。
- **演出时钟断流（`>750 ms`）或跳变**：机器人自动停机或就地保持并报故障，需经 `stop → arm → start` 复位。
- **有线局域网急停（`5900`）**：任意已认证终端均可触发全队 `lan.estop.trigger`（`scope: "all"`），即便主控 UI 已断联依然有效。解除急停需主控显式确认（`confirmed: true`），解除后仅回到 `disabled`。
- **受控 `rebootRio` 兜底（仅本机 `5899` 主控）**：`{ "type": "rebootRio", "team": <N>, "confirmed": true }` 发送 FRC DS Request bit `0x08`（脉冲上限 `1.5 s`，断链或急停即清零，强制压低 `ENABLED` 与 `RESTART_CODE`）。
- **单机 `0.0.0.0` 绑定校验**：`--config` 仅允许单机台架自动编址使用 `"localAddress": "0.0.0.0"`；多机共用 `1110`/`1150` 冲突在启动期直接拒绝。
- **Radio 与托管模拟联锁**：演出准备/运行或任一机器人使能时锁定 Radio 刷写；托管模拟在干测试锁、真机在线、演出运行、5900 只读端或急停态均阻断启动，确认清除急停后进入 `postEstopHold` 绝不自动恢复运动。
- **物理急停**：始终独立且高于所有软件安全链。

## 发版与分发（ADR-0007 v2、ADR-0025）

```bash
npm run release -- <版本号>          # 正式版 → dist/release/
npm run release -- <版本号> beta     # beta 滚动包 → dist/release/
```

- macOS 支持三渠道安装（浏览器 `.dmg`、终端一行、Homebrew Cask 模板 [roboatc.rb](../packaging/homebrew/roboatc.rb)）与应用内静默更新（演出 `armed`/`running` 态禁止重启），详见 [RELEASE.zh-CN.md](./RELEASE.zh-CN.md)。
- Linux（Ubuntu `.deb` + `AppImage`）工具链、Xvfb 验证与离线打包说明见 [linux/setup.md](./linux/setup.md) 与 ADR-0025。

## 关键 ADR 索引

| ADR | 主题 |
|---|---|
| 0001 | Monorepo 与技术栈选型 |
| 0002 | `multi-ds` 独立进程与本机 `5899` 控制 API |
| 0003 | NT4 访问只经 `packages/nt-link` |
| 0004 | 2026 WPILib / roboRIO 冻结栈 |
| 0005 | 模拟器优先的无硬件回路（`sim/fake-robot`） |
| 0006 | 可视化与遥测子系统 |
| 0007 v2 | macOS 免费分发（三渠道与应用内更新） |
| 0008 | 多语言界面与场地地图 |
| 0009 | AdvantageScope / Choreo / PathPlanner 功能对标甄别 |
| 0010–0012 | 演出运营功能三批与准入规则 |
| 0013 | 外部自动路径导入与干涉检查（PathBlender core 整合） |
| 0014 | 多设备演出、音视频卡点与无硬件模拟 |
| 0015 | 应用内自动更新体验 |
| 0016 | Systemcore 触发式轨道与硬件画像上报 |
| 0017 | 自有代码 Apache-2.0 许可 |
| 0018 | 路径/机器标识、Choreo 与 PathPlanner 导出、应用内 AI 助手、多设备同步 |
| 0019 | AI harness 设计参照 |
| 0020 | 浅色/深色双主题与三态设置 |
| 0021 | 运行时零 Chrome 依赖 |
| 0022 | 深色中性灰调色板重做 |
| 0023 | 首使能安全阶梯、诊断包导出、片段重跑 |
| 0024 | 演出工程文件四要素与开演前巡边校验 |
| 0025 | Linux 分发（`.deb` + `AppImage` 与离线打包链路） |
| 0026 | 机器人轨迹层自写（锚点精确梯形；原 0009 撞号重编） |
| 0027 | AI 助手界面暗发布——单一开关（`aiFeature.ts`） |
| 0028 | 多语言注册表、英文名排序键与 RTL 边界 |
| 0029 | 本机多工具任务协调机制 |
| 0030 | 协作行为准则甄别 |
| 0031 | 项目由 GHPaths 正式更名为 RoboATC 与兼容边界 |
| 0032 | 内置单台机器人 Radio 一键刷写与固件升级工具（OM5P / VH-109 / WCP V2 / Cudy TR1200） |

下一个可用 ADR 编号：**0033**。
