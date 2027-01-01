**简体中文** | [English](./README.md)

# RoboATC

面向机器人舞台表演的 FRC 多机器人空管（ATC）式演控与调度控制台。一台主机统一监控、编排并调度最多 9 台 roboRIO 机器人，以单一演出时钟驱动全队，整合实时位姿叠加、舞台四区保护、视觉冲突预测、音视频与 OSC 同步、Radio 一键刷写和多机位全场急停。

> **当前状态（`beta`，v0.2.x）**：离线仿真、multi-DS 进程、有线局域网监看、五类 Radio 模拟刷写、本机回环 OSC 1.0 UDP 桥接、托管模拟演出、机器人端 Java 编译与单测、6 机整场彩排压测，以及 **37 套无头静音 GUI 冒烟（480 项检查点）**均已验证通过。真机侧已实测到 roboRIO NT4 只读遥测一级；真机电机使能、安全阶梯逐档推进、真实舞台动态巡边、多机有线联调、实机 Radio 刷写（含 Cudy TR1200 与老款 OM5P 固件版本差异）以及现场 QLab/灯光台 UDP 联调处于**真机与场馆待实测**阶段。macOS（Apple Silicon 与 Intel 通用包）为主力平台，Ubuntu Linux 搭建与打包见 [docs/linux/setup.md](./docs/linux/setup.md)。

## 核心能力

- **航空雷达调度与懒加载 2D/3D 舞台视图**：现场演控默认打开航空雷达视图，同屏展示舞台四区、机器人朝向与 ATC 数据标牌、编排路线、视觉改线预测、冲突 ETA 光环和常驻全场急停坞。可随时切换雷达、2D 场地与 3D 舞台视图（支持米/英尺/英寸网格）。3D 视图以严格递增贴地高度层渲染舞台四区、动态巡边进度、冲突预警与单机状态光环，并通过 `React.lazy` 按需加载，把约 910 kB 3D 载荷剥离出首屏。
- **舞台四区与动态低速巡边 Preflight 硬门禁**：划分 `performance`（表演区）、`interaction`（近观众限速互动区）、`safety`（最外圈工作人员安全区，按全车身 OBB 严格禁入）与 `entry-exit`（后台进退场区）。开演前全队沿安全区内边界完成低速动态巡边自检（`static_check → running_loop → returning`），全部通过且零违规后 Preflight 才放行开演。
- **视觉改线冲突预测与让行状态机**：机器人执行视觉任务（如 YOLO 捡球）时持续上报预测轨迹，交汇前由雷达提前高亮冲突点与 ETA 倒计时。未指定先行车时双车在进入冲突点前平稳减速停稳，系统绝不擅自抢定先后；指定先行后，后行车让行并在冲突解除后自动续行。自动续行绝不适用于急停或单机停止，同时支持取消吸球失败并切换任务。
- **5900 有线多机位监看与全终端一键急停**：主控保持本机 `127.0.0.1:5899` 单主控权限，可选在有线交换机上开启 `5900` 端口（配对令牌 + 局域网网段校验），供 `director`（导演组）、`backstage`（后台）、`observer`（监看）与 `standby`（备机）只读接入。任意终端均可一键触发全场急停（`scope: "all"`），无需选车和二次确认；可选单机停止（`--enable-single-stop`）与全场急停严格隔离。
- **实体按键板、小键盘与 WebHID 映射**：支持将 12 项现场调度动作（选车 1–6、指定先行 A/B、取消吸球并换任务、单机停止/解除、全场急停）绑定到 USB 数字小键盘、宏键盘、标准键盘或 WebHID 按键板。焦点在输入框内自动屏蔽常规键，专用硬件急停键（`F12`、WebHID 急停）与全局空格仍可立刻停住全队。
- **音视频同步、独立 LED 大屏窗与 OSC 1.0 时间码**：演出主时钟为唯一时间基准，本地音频（MP3/WAV/AAC/M4A/FLAC/AIFF/ALAC，含波形解码与卡点）和本地视频（一等支持 MP4/M4V/MOV，尽力支持 WebM/MKV）自动跟随排练倍率并做漂移重同步。打开 `?stageVideo=1` 可投出无边框纯黑 LED 舞台大屏窗，急停或主控断联即刻黑屏保护。需要对接外设时，启动 `npm run osc-bridge` 可经 UDP 向 QLab 或灯光台输出 OSC 1.0 时间码、卡点触发、`/cue/<id>/start` 与急停失效关闭报文（`/roboatc/estop` + `/panic`）。
- **Radio 一键刷写与固件升级工作台**：从左侧工具栏或机器人卡片直接调用本地服务 `@roboatc/radio-flasher`（`127.0.0.1:5898`），支持 OpenMesh `OM5P-AN` / `OM5P-AC` v1 / `OM5P-AC v2`、Vivid-Hosting `VH-109`、WCP Robot Radio V2 全球版（`WCP-2212`）与中国区版（`WCP-2806`，默认 5 GHz 合规并支持海外临时解锁 6 GHz），以及 Cudy AC1200（`TR1200`）。内置仅限物理有线口的临时 IP 别名保护（硬拦 Wi-Fi 与 VPN/TUN）、SHA-256 型号防呆、开演安全联锁和五类机型模拟服务，详见 [docs/radio-flashing.zh-CN.md](./docs/radio-flashing.zh-CN.md)。
- **路径编排、2.5 分钟 6 机示范演出与外部导入**：控制台内置可一键载入的 150 秒四幕 6 机示范演出模板，支持五类安全队形模板、Catmull-Rom 平滑，以及导入 PathPlanner `.path`（双代 2024 与 2025/2026 `settings.json` 保险杠伴读）、Choreo `.traj` 与 PathBlender `.ghostauto` 文件，执行显式 SE(2) 变换与保险杠裕度 OBB-SAT 干涉预检（默认裕度 `0.15 m`）。来访队伍可按 [docs/guest-robot-onboarding.zh-CN.md](./docs/guest-robot-onboarding.zh-CN.md) 与 [DriveInterfaceTemplate.java](./robot/guest-template/DriveInterfaceTemplate.java) 在约 4 小时内完成接入。
- **应用内一键托管模拟与机构卡点联动**：通过 `npm run sim:managed` 或演控台面板一键拉起隔离端口的 1–9 台模拟机队（支持确定性场景种子与 7 组机构卡点预设，实时发布 5 节点 `componentPoses` 与炮塔遥测）；本机服务未启动时支持确定性浏览器预览回退。干测试锁、真机在线、演出进行中或急停状态下均硬拦启停。
- **链路质量诊断、通用 NT4 Topic 浏览器与回放音视频复盘**：链路质量面板基于有界环形缓冲统计每机 RTT（`min`/`avg`/`p95`/`max`）、抖动、丢包率、NT4 吞吐和断连时间线；通用 NT4 Topic 浏览器提供分层目录树、多维筛选、置顶观测、一键加图以及防公式注入 CSV/JSON 导出。录制页支持 JSONL 与 WPILOG 回放锁相本地音视频（默认应用内静音，不改系统音量）、双场对比、`N` 键打点，以及导出 WPILOG、CSV、结构化演后复盘报告与诊断 zip 包。
- **10 语 1,142 键界面与外观**：支持 10 种语言（`zh-CN`、`zh-HK`、`zh-TW`、`en-US`、`fr-CA`、`he-IL` RTL、`ja-JP`、`pt-BR`、`es-MX`、`tr-TR`），8 份手写包各 **1,142 键**（经 `i18n-check` 校验）加运行时派生的港台两制繁体；支持浅/深主题与应用内更新（Stable/Beta 通道）。AI 助手界面当前暗发布（`AI_UI_ENABLED = false`，ADR-0027），底层工具链保持测试覆盖。

## 安装（macOS）

1. 到 [Releases](https://github.com/LYT259/RoboATC/releases/latest) 下载通用 `.dmg`，将 **RoboATC** 拖入「应用程序」。
2. 首次启动：右键 → 打开 → 再点「打开」（或在「系统设置 → 隐私与安全性」点「仍要打开」，免签构建仅需一次）。
3. 首次连接模拟器或机器人时，允许 macOS 弹出的「本地网络」权限。

系统要求：macOS 13+（Apple Silicon 与 Intel 通用包）。终端一行安装与 Homebrew 渠道见 [docs/RELEASE.zh-CN.md](./docs/RELEASE.zh-CN.md)，Ubuntu Linux 环境搭建见 [docs/linux/setup.md](./docs/linux/setup.md)。

卸载只需把 RoboATC 拖入废纸篓，不留系统扩展或后台守护进程；偏好设置位于 `~/Library/Application Support/org.roboatc.console/`，可一并删除。

## 快速上手（内置模拟器，零硬件）

```bash
npm install          # Node >= 23.6（或 Node >= 22.18 LTS 原生 TypeScript type stripping）
npm run sim          # 模拟机器人（默认 9001-9009；可加 -- --count 6 --scenario combined）
npm run ds           # multi-DS 进程，监听 127.0.0.1:5899（加 -- --lan-host 0.0.0.0 --lan-port 5900 开启局域网监看）
npm run dev          # 演控台 UI（浏览器访问 http://localhost:5173）
```

离线排练可选辅助服务：

```bash
npm run sim:managed  # 托管模拟本地 HTTP 控制服务，监听 127.0.0.1:15890（--auto-start）
npm run radio:mock   # 五类 Radio 模拟刷写服务，监听 127.0.0.1:5898
npm run osc-bridge   # 本机 WebSocket（127.0.0.1:18320）→ UDP OSC 1.0 桥接（QLab 53000 / 灯光台 8000）
```

在界面侧栏依次走完工作流：**项目准备 → 机器人 → 路径编排 → 开演检查 → 现场演控 → 录制与回放**（底部工具区含 **Radio 刷写**）。真机台架使用 `npm run ds -- --config <文件>` 时，单机自动编址支持 `"localAddress": "0.0.0.0"`，本机 `5899` 主控还提供显式确认门控的 `rebootRio` 兜底重启指令（详见 [packages/multi-ds/README.zh-CN.md](./packages/multi-ds/README.zh-CN.md)）。

## 安全设计

- **硬件级使能门控**：机器人端每 20 ms 循环以 `DriverStation.isEnabled()` 为门控，NT4 通道永远不会直接使能电机。
- **全终端一键急停**：桌面端系统级空格键、`F12` / WebHID 急停键以及 `5900` 有线局域网任意终端均无需确认即可锁存全队急停。解除急停仅允许主控显式确认（`confirmed: true`），解除后仅回到 `disabled`。
- **干测试锁与首使能安全阶梯**：台架期干测试锁阻断一切使能路径，急停始终不受限；首使能安全阶梯按 `P1`（5%）→ `P2`（25%）→ `P3`（100%，上限 `1.5 m/s`）逐级开放，未收到阶梯样本时默认失效关闭到 `P1`。
- **多层失效关闭看门狗**：杀死 multi-DS 立即断掉 20 ms DS 心跳，由 roboRIO NetComm 看门狗切断输出；主控 UI 失联超过宽限期（默认 `2 s`，不可关闭）自动全队失能；演出时钟断流超过 `750 ms` 机器人自动停机。OSC 输出与舞台 LED 大屏窗同样在急停时失效关闭。
- **物理急停永远最高优先**：任何时候现场人员都可以直接按下机器人物理急停按钮。

## 仓库结构

| 路径 | 内容 |
|---|---|
| `apps/console` | 演控台（React + Tauri 桌面壳：航空雷达、懒加载 3D/2D、编排、音视频/OSC 同步、Radio 工作台、链路诊断、Topic 浏览器、托管模拟、预检与回放） |
| `packages/show-protocol` | 规范 NT4 主题、演出时钟语义、舞台四区、冲突让行状态机与局域网监看协议 |
| `packages/field-model` | 世界坐标系、舞台四区、巡边状态机、150 秒 6 机示范模板、队形、OBB-SAT 干涉、外部导入、音视频轨与 OSC 1.0 编解码 |
| `packages/nt-link` | NT4 WebSocket 客户端（UI 唯一允许使用的 NT 通道） |
| `packages/multi-ds` | 独立 multi-DS 进程、本机 `5899` 主控 API、有线 `5900` 中枢、`0.0.0.0` 单机绑定与受控 `rebootRio` |
| `packages/radio-flasher` | 单台 Radio 一键刷写与固件升级独立服务（`127.0.0.1:5898`），覆盖 OM5P / VH-109 / WCP V2 全球与中国区 / Cudy TR1200 |
| `sim/fake-robot` | 无硬件模拟机器人、YOLO/吸球失败场景、机构卡点引擎与托管机队 HTTP 控制口（`:15890`） |
| `sim/aggregator` | 本地 NT4 聚合转发器（`:15810`），供 AdvantageScope 单实例看全场 |
| `robot/roboatc-robot` | roboRIO WPILib 2026 机器人代码（`ShowTrajectory`、`StageZoneGuard`、`DispatchDirectiveReceiver`、`SafetyLadder`、`HardwareReporter`） |
| `robot/guest-template` | 跨校借车接入模板 `DriveInterfaceTemplate.java` |
| `.github/workflows/ci.yml` | GitHub Actions CI 门禁（Ubuntu Node 检查与静态卫生 + macOS Rust/Tauri 检查） |
| `docs/` | [总体架构](./docs/architecture.zh-CN.md)、[演出手册](./docs/RUNBOOK.zh-CN.md)、[一键刷 Radio](./docs/radio-flashing.zh-CN.md)、[借车接入指南](./docs/guest-robot-onboarding.zh-CN.md)、[发版与安装](./docs/RELEASE.zh-CN.md)、[Linux 搭建](./docs/linux/setup.md)、[DS 协议笔记](./docs/protocol/ds-protocol-2026.zh-CN.md)、ADR |

## 常用开发命令与 CI

- `npm run typecheck`：全仓 TypeScript 类型检查（7 个 workspace）
- `npm run build`：演控台生产构建（入口主包 `733.49 kB`、0 分包告警、3D 按需懒加载）
- `npm run regression`：全量回归门禁（`typecheck`、`build`、14 组单元检查、可选机器人 Gradle 编译测试、37 套无头静音 GUI 冒烟 / 480 检查点；支持 `-- --no-gui`、`-- --no-robot`、`-- --quick`）
- `npm run rehearsal -- --quick`：隔离端口 7 阶段 6 机整场彩排端到端压测
- `npm run osc-bridge -- --self-test`：本机回环 OSC 1.0 WebSocket → UDP 桥接自检
- `npm run probe` / `npm run probe:ds`：无头仿真与 multi-DS 协议回路探针
- `npm test -w @roboatc/show-protocol` / `@roboatc/multi-ds` / `@roboatc/field-model` / `@roboatc/fake-robot` / `@roboatc/radio-flasher`：五包单元测试
- `npm run release -- <版本> [beta]`：发版构建、签名、`latest.json` 与 `SHA256SUMS`

向 `beta` 或 `stable` 推送与发起 PR 时会自动触发 [.github/workflows/ci.yml](./.github/workflows/ci.yml)：`node-and-checks`（Ubuntu、Node 22：`npm ci`、`typecheck`、五包单测、`build`、无头 `regression`、OSC 桥接自检、ADR-0021 运行时零 Chrome 检查与仓库隐私卫生门禁）和 `rust-check`（macOS：核验 `Cargo.lock` 锁定 `rustls >= 0.23.45`，并执行零警告 `cargo test --locked` 与 `cargo check --locked`）。

## 许可

自有代码采用 [Apache-2.0](./LICENSE) 许可，第三方声明见 [NOTICE.md](./NOTICE.md)。机器人端依赖 WPILib（BSD-3）。

如果 RoboATC 对你们的机器人演出有帮助，欢迎给仓库点个 Star，并关注作者 [LYT259](https://github.com/LYT259)。
