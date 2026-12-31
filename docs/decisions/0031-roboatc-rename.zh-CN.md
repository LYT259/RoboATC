**简体中文** | [English](./0031-roboatc-rename.md)

# ADR-0031：项目正式更名为 RoboATC 与兼容边界

日期：2026-12-31 · 状态：已接受

## 背景

本项目早期定名 `GHPaths`（仓库 `the-crazy-paths`），彼时定位偏多机路径可视化与回放。随着目标演进为面向 FRC 多机器人舞台表演的**经典航空雷达 / 空管（ATC）式实时演控调度系统**（舞台四区管控、开演前低速巡边、视觉改线冲突预测与让行、按键板干预、有线多机位监看与全终端急停），旧名已不能准确传达定位。

用户于 2026-12-31 定稿新名称 **`RoboATC`**，并明确要求：保留历史记录不回改，其余现行代码、包名、打包配置、文档、GitHub 仓库名与本机目录全部更名。

## 决策

全项目现行产物统一更名为 **`RoboATC`**：

| 对象 | 旧（历史） | 新（现行） | 兼容与说明 |
|---|---|---|---|
| 产品显示名 | `GHPaths` | **`RoboATC`** | 全部 10 语 UI、原生菜单、README 与现行开发文档 |
| GitHub 仓库 | `LYT259/the-crazy-paths`（更早 `ghpaths`） | **`LYT259/RoboATC`** | GitHub 自动重定向旧仓库链接 |
| npm 根包与 Workspaces | `ghpaths` / `@ghpaths/*` | **`roboatc`** / **`@roboatc/*`** | 同步更新 `package.json`、全部 import 与 `package-lock.json` |
| Tauri 应用 / Bundle ID / Crate | `GHPaths.app` / `org.gh-frc.ghpaths` / `ghpaths-console`（`ghpaths_console_lib`） | **`RoboATC.app`** / **`org.roboatc.console`** / **`roboatc-console`**（`roboatc_console_lib`） | 同步 `tauri.conf.json`、`Cargo.toml`、`Cargo.lock`、`Info.plist`（`_roboatc._tcp`） |
| Tauri Sidecar 与临时日志目录 | `ghpaths-sim.cjs` / `ghpaths-multids.cjs` / `/tmp/ghpaths` | **`roboatc-sim.cjs`** / **`roboatc-multids.cjs`** / `/tmp/roboatc` | 同步 `prepare-sidecars.mjs`、`make-release.mjs`、`lib.rs` |
| 发版产物与 Homebrew Cask | `GHPaths_*` / `packaging/homebrew/ghpaths.rb` | **`RoboATC_*`** / **`packaging/homebrew/roboatc.rb`** | 更新签名公钥改名 `.tauri/roboatc-updater.key.pub`（密钥内容不变；发版脚本兼容回退旧私钥名） |
| 前端存储键与事件 | `ghpaths.*` / `ghpaths:*` | **`roboatc.*`** / **`roboatc:*`** | `appStorage.ts` 启动时将旧 `ghpaths.*` 单向迁移到 `roboatc.*`（不覆盖已有新键） |
| 演出配置包类型标记 | `type: 'ghpaths-show-bundle'` | **`type: 'roboatc-show-bundle'`** | 导入同时兼容新旧两种标记，旧演出包不作废 |
| NT4 主题前缀 | `/ghpaths/...` | **`/roboatc/...`** | 演控、`nt-link`、`show-protocol`、`sim/` 与 `robot/` 同步切换 |
| 机器人端工程与 Java 包 | `robot/ghpaths-robot` / `frc.ghpaths` | **`robot/roboatc-robot`** / **`frc.roboatc`** | 通过 GradleRIO 编译与 JUnit 测试验证 |
| 更新端点测试覆盖变量 | `GH_UPDATER_ENDPOINT_OVERRIDE` | **`ROBOATC_UPDATER_ENDPOINT_OVERRIDE`** | `lib.rs` 保留对旧变量名的兼容回退 |

### 历史保留（不改）

- 旧 ADR（`docs/decisions/0001`–`0030`）正文一律不改；
- 历史计划文档（`docs/superpowers/plans/2026-11-13-local-agent-board.md`）、`CHANGELOG` 已发布历史版本节、历史本地工程日志与 `.private-history/` 封存保持原样；
- `.gitignore` 在新增 `RoboATC_红皮书*.md` 的同时保留全部旧私有文档忽略规则。

## 后果

- 桌面包 Bundle ID 由 `org.gh-frc.ghpaths` 变更为 `org.roboatc.console`，首次运行新版 `RoboATC.app` 需重新授一次 macOS「本地网络」权限；旧版偏好键与演出配置包可自动迁移/兼容读取。
- 实车机器人需同步部署更新后的 `robot/roboatc-robot`（`/roboatc/...` NT4 主题前缀），确保与新版演控台对齐。
