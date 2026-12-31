**简体中文** | [English](./README.md)

# RoboATC

面向机器人舞台表演的 FRC 多机器人空管（ATC）式演控与调度控制台。一台主机统一监控、编排并调度最多 9 台 roboRIO 机器人，以单一演出时钟驱动全队，整合实时位姿叠加、舞台四区保护、视觉冲突预测、音视频同步与多机位全场急停。

> **当前状态（`beta`，v0.2.x）**：全链路仿真、multi-DS 进程、有线局域网多机位监看、机器人端 Java 编译与单测，以及 30 套自动化 GUI 冒烟已在离线环境跑通。真机侧已实测到 NT4 只读遥测一级；真机电机使能、安全阶梯逐档推进、真实舞台动态巡边与多机有线联调处于**真机台架待实测**阶段。macOS（Apple Silicon 与 Intel 通用包）为主力平台，Ubuntu Linux 开发与打包说明见 [docs/linux/setup.md](./docs/linux/setup.md)。

## 核心能力

- **航空雷达调度与 2D/3D 舞台视图**：现场演控默认打开航空雷达视图，同屏展示舞台四区、机器人朝向与 ATC 数据标牌、编排路线、视觉改线预测、冲突 ETA 预警光环以及常驻全场急停坞。可随时在雷达、2D 场地与 3D 舞台视图间切换，网格支持米/英尺/英寸即时换算。
- **舞台四区与动态低速巡边 Preflight 硬门禁**：划分 `performance`（表演区）、`interaction`（近观众限速互动区）、`safety`（最外圈工作人员安全区，按全车身 OBB 严格禁入）与 `entry-exit`（后台进退场区）。开演前全队沿安全区内边界执行低速动态巡边自检（`static_check → running_loop → returning`），全部通过且零违规后 Preflight 硬门禁才会放行开演。
- **视觉改线冲突预测与让行状态机**：机器人执行视觉任务（如 YOLO 捡球）时持续上报预测轨迹，交汇前由雷达提前高亮冲突点与 ETA 倒计时。若操作员未指定先行车，两车在进入冲突点前自动平稳减速并停稳等待，系统绝不擅自抢定先后；指定先行车后，后行车让行并在前车驶离、冲突解除后自动沿原路线继续。自动续行规则绝不适用于急停或单机停止，同时支持取消异常动作（如吸球失败）并切换任务。
- **5900 有线多机位监看与全终端一键急停**：主控保持本机 `127.0.0.1:5899` 单主控权限，可选在有线交换机上开启 `5900` 端口（配对令牌 + 局域网网段校验），供 `director`（导演组）、`backstage`（后台）、`observer`（监看）与 `standby`（备机）只读接入实时进度与告警。任意已接入终端均可一键触发全场急停（`scope: "all"`），无需选车、无需二次确认；可选单机停止（`--enable-single-stop`）与全场急停严格隔离。
- **实体按键板、小键盘与 WebHID 映射**：支持将 12 项现场调度动作（选车 1–6、指定先行 A/B、取消吸球并换任务、单机停止/解除、全场急停）绑定到外接 USB 数字小键盘、宏键盘、标准键盘或 WebHID 按键板。焦点在输入框内时自动屏蔽常规键，专用硬件急停键（`F12`、WebHID 急停）与全局空格键依然立即急停全队。
- **真实音频与视频同步 + 独立 LED 舞台大屏窗**：以演出主时钟为唯一时间基准，本地音频（MP3/WAV/AAC/M4A/FLAC/AIFF/ALAC，支持波形解码与 `marker`/`hold`/`mech`/`segment` 卡点）和本地视频（一等支持 MP4/M4V/MOV，尽力支持 WebM/MKV，支持 `marker`/`blackout`/`overlay`/`chapter` 卡点）自动跟随排练倍率并做漂移重同步。打开 `?stageVideo=1` 可投出无边框纯黑舞台 LED 大屏窗，经同源 `BroadcastChannel` 同步，在急停或主控断联时自动切换黑屏保护。
- **路径编排、外部路径导入与保险杠裕度 OBB 干涉预检**：内置波/线/圆/雁/扇五类安全队形模板、航点/朝向/时间编辑与 Catmull-Rom 平滑；支持拖放导入 PathPlanner `.path`（双代 2024 与 2025/2026 `settings.json` 伴读，自动绑定真实保险杠尺寸）、Choreo `.traj` 与 PathBlender `.ghostauto`，经显式 SE(2) 刚体变换对齐舞台并执行多机保险杠安全裕度膨胀 OBB-SAT 干涉预检（默认裕度 `0.15 m`）。同时支持导出 Choreo / PathPlanner / GhostAuto。
- **跨校借车半天接入包**：来访 FRC 队伍可按 [docs/guest-robot-onboarding.zh-CN.md](./docs/guest-robot-onboarding.zh-CN.md) 与 [DriveInterfaceTemplate.java](./robot/guest-template/DriveInterfaceTemplate.java) 在约 4 小时内完成安全接入与标定。
- **录制、回放与诊断**：正式演出与机器人排练自动录制，支持逐帧回放、双场对比、`N` 键打点笔记，以及导出 JSONL、CSV、WPILOG（AdvantageScope 直接打开）、Markdown 演出报告与诊断包。
- **10 语 759 键界面与外观**：支持 10 种语言（`zh-CN`、`zh-HK`、`zh-TW`、`en-US`、`fr-CA`、`he-IL` RTL、`ja-JP`、`pt-BR`、`es-MX`、`tr-TR`），8 份手写包各 759 键（经 `i18n-check` 校验）加运行时派生的港台两制繁体；支持浅色/深色主题与应用内更新（Stable/Beta 通道）。内置 AI 助手界面当前处于暗发布状态（`AI_UI_ENABLED = false`，ADR-0027），底层工具与安全隔离保持测试覆盖。

## 安装（macOS）

1. 到 [Releases](https://github.com/LYT259/RoboATC/releases/latest) 下载通用 `.dmg`，将 **RoboATC** 拖入「应用程序」。
2. 首次启动：右键 → 打开 → 再点「打开」（或在「系统设置 → 隐私与安全性」点「仍要打开」，免签构建仅需一次）。
3. 首次连接模拟器或机器人时，允许 macOS 弹出的「本地网络」权限。

系统要求：macOS 13+（Apple Silicon 与 Intel 通用包）。终端一行安装与 Homebrew 渠道见 [docs/RELEASE.zh-CN.md](./docs/RELEASE.zh-CN.md)，Ubuntu Linux 环境搭建见 [docs/linux/setup.md](./docs/linux/setup.md)。

卸载只需把 RoboATC 拖入废纸篓，不留系统扩展或后台守护进程；偏好设置位于 `~/Library/Application Support/org.roboatc.console/`，可一并删除。

## 快速上手（内置模拟器，零硬件）

```bash
npm install          # Node >= 23.6（原生 TypeScript type stripping）
npm run sim          # 模拟机器人（默认 9001-9009；可加 -- --count 6 --scenario combined）
npm run ds           # multi-DS 进程，监听 127.0.0.1:5899（加 -- --lan-host 0.0.0.0 --lan-port 5900 开启局域网监看）
npm run dev          # 演控台 UI（浏览器访问 http://localhost:5173）
```

在界面侧栏依次走完工作流：**项目准备 → 机器人 → 路径编排 → 开演检查 → 现场演控 → 录制与回放**。真机台架使用 `npm run ds -- --config <文件>` 时，单机自动编址支持 `"localAddress": "0.0.0.0"`，本机 `5899` 主控还提供显式确认门控的 `rebootRio` 兜底重启指令（详见 [packages/multi-ds/README.zh-CN.md](./packages/multi-ds/README.zh-CN.md)）。

## 安全设计

- **硬件级使能门控**：机器人端每 20 ms 循环以 `DriverStation.isEnabled()` 为门控，NT4 通道永远不会直接使能电机。
- **全终端一键急停**：桌面端系统级空格键、`F12` / WebHID 急停键以及 `5900` 有线局域网任意终端均无需确认即可锁存全队急停。解除急停仅允许主控显式确认（`confirmed: true`），解除后仅回到 `disabled`。
- **干测试锁与首使能安全阶梯**：台架期干测试锁阻断一切使能路径，急停始终不受限；首使能安全阶梯按 `P1`（5%）→ `P2`（25%）→ `P3`（100%，上限 `1.5 m/s`）逐级开放，未收到阶梯样本时默认失效关闭到 `P1`。
- **多层失效关闭看门狗**：杀死 multi-DS 立即断掉 20 ms DS 心跳，由 roboRIO NetComm 看门狗切断输出；主控 UI 失联超过宽限期（默认 `2 s`，不可关闭）自动全队失能；演出时钟断流超过 `750 ms` 机器人自动停机。
- **物理急停永远最高优先**：任何时候现场人员都可以直接按下机器人物理急停按钮。

## 仓库结构

| 路径 | 内容 |
|---|---|
| `apps/console` | 演控台（React + Tauri 桌面壳：航空雷达调度、2D/3D、编排、音视频同步、预检、回放） |
| `packages/show-protocol` | 单一协议事实来源：NT4 主题、演出时钟语义、舞台四区、冲突让行与局域网监看协议 |
| `packages/field-model` | 世界坐标系、舞台四区、巡边生成与状态机、队形模板、OBB-SAT 干涉、外部导入、音视频轨 |
| `packages/nt-link` | NT4 WebSocket 客户端（UI 唯一允许使用的 NT 通道） |
| `packages/multi-ds` | 独立 multi-DS 进程、本机 `5899` 控制 API、有线 `5900` 多机位中枢、`0.0.0.0` 单机绑定与受控 `rebootRio` |
| `sim/fake-robot` | 无硬件模拟机器人（NT4 服务端 + DS 端点 + YOLO 冲突 / 吸球失败仿真场景） |
| `sim/aggregator` | 本地 NT4 聚合转发器（`:15810`），供 AdvantageScope 单实例看全场 |
| `robot/roboatc-robot` | roboRIO WPILib 2026 机器人代码（`ShowTrajectory`、`StageZoneGuard`、`DispatchDirectiveReceiver`、`SafetyLadder`、`HardwareReporter`） |
| `robot/guest-template` | 跨校借车接入模板 `DriveInterfaceTemplate.java` |
| `docs/` | [总体架构](./docs/architecture.zh-CN.md)、[演出手册](./docs/RUNBOOK.zh-CN.md)、[借车接入指南](./docs/guest-robot-onboarding.zh-CN.md)、[发版与安装](./docs/RELEASE.zh-CN.md)、[Linux 环境搭建](./docs/linux/setup.md)、[DS 协议笔记](./docs/protocol/ds-protocol-2026.zh-CN.md)、ADR |

## 常用开发命令

- `npm run typecheck`：全仓 TypeScript 类型检查
- `npm run build`：演控台生产构建
- `npm run regression`：全量回归门禁（`typecheck`、`build`、8 组单元测试、可选机器人 Gradle 编译测试、30 套 GUI 冒烟；支持 `-- --no-gui`、`-- --no-robot`、`-- --quick`）
- `npm run probe` / `npm run probe:ds`：无头仿真与 multi-DS 协议回路探针
- `npm test -w @roboatc/multi-ds` / `npm test -w @roboatc/fake-robot`：multi-DS 安全测试集与调度仿真测试
- `npm run release -- <版本> [beta]`：发版构建、签名、`latest.json` 与 `SHA256SUMS`

## 许可

自有代码采用 [Apache-2.0](./LICENSE) 许可，第三方声明见 [NOTICE.md](./NOTICE.md)。机器人端依赖 WPILib（BSD-3）。

如果 RoboATC 对你们的机器人演出有帮助，欢迎给仓库点个 Star，并关注作者 [LYT259](https://github.com/LYT259)。
