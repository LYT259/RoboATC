**简体中文** | [English](./RELEASE.md)

# RoboATC 发布与安装（ADR-0007 v2）

面向演出装机与临时借机场景。每次 GitHub Release 均包含通用 `.dmg` 安装包、签名更新包、`latest.json`、`SHA256SUMS.txt` 与本安装教程。

自 `0.2.0` 起 macOS 产物均为 **universal**（Apple Silicon + Intel 通用单包），`latest.json` 平台键为 `darwin-universal`。Ubuntu Linux 的 `.deb` 与 `AppImage` 打包流程见 [linux/setup.md](./linux/setup.md)。

## 渠道一：浏览器下载（主渠道，约 1 分钟）

1. 打开 [Releases](https://github.com/LYT259/RoboATC/releases/latest)，下载 `RoboATC_<版本>_universal.dmg`。
2. 双击 `.dmg`，将 **RoboATC** 拖入「应用程序」。
3. 首次启动：macOS 会提示「无法验证开发者」（未付费公证免签包的预期行为），进入**系统设置 → 隐私与安全性 → 仍要打开**（仅需一次）。
4. 首次连接时允许弹窗中的「本地网络」权限。

可选校验：执行 `shasum -a 256 RoboATC_*.dmg`，与 Release 页的 `SHA256SUMS.txt` 比对。

## 渠道二：终端一行安装（零弹窗）

```bash
curl -L https://github.com/LYT259/RoboATC/releases/latest/download/RoboATC_universal.dmg -o /tmp/roboatc.dmg \
  && hdiutil attach /tmp/roboatc.dmg -nobrowse -quiet \
  && cp -R "/Volumes/RoboATC/RoboATC.app" /Applications/ \
  && hdiutil detach "/Volumes/RoboATC" -quiet \
  && xattr -dr com.apple.quarantine /Applications/RoboATC.app
```

最后一行移除隔离属性以跳过 Gatekeeper 弹窗，请仅对信任的官方下载使用。

## 渠道三：Homebrew（tap 仓库公开后可用）

```bash
brew tap lyt259/roboatc https://github.com/LYT259/homebrew-roboatc
brew install --cask roboatc
brew upgrade --cask roboatc
```

Cask 模板位于 [packaging/homebrew/roboatc.rb](../packaging/homebrew/roboatc.rb)，正式发版时由脚本自动回填版本与校验和。

## 应用内更新

应用启动时自动静默检查更新，也可在**偏好设置（`⌘,`）→ 应用更新 → 检查更新**手动触发。发现新版本后自动下载、做 minisign 签名校验并安装重启；离线环境检查失败不会影响正常使用。

偏好设置提供两个更新通道：
- **Stable**（默认）：正式版本 Release（`/releases/latest/download/latest.json`）。
- **Beta**：`beta` 分支的滚动预发布包（`/releases/download/beta/latest.json`）。

演出处于 `armed` 或 `running` 态时禁止自动重启；更新包仍会安全落盘，下次启动生效。

## 发版操作（维护者）

```bash
npm run release -- <版本号>          # stable：构建 + 签名 + latest.json + SHA256SUMS → dist/release/
npm run release -- <版本号> beta     # beta：常青资产名，latest.json 指向 /releases/download/beta/
```

- **Stable**：打 `v<版本>` 标签，创建 Release，上传 `dist/release/` 下全部文件（`latest.json` 保持固定文件名供 `latest` 端点解析），正文附上本安装说明。
- **Beta**：将常青标签 `beta` 指向 `beta` 分支顶、勾选**预发布**，每次滚动构建用 `--clobber` 覆盖四份资产。版本号须大于当前 stable 与上一版 beta（semver 规则中 pre-release 后缀排在正式版之前，例如 `0.2.3-pre.2 > 0.2.3-pre.1 > 0.2.2`）。
- **签名**：更新包使用 `.tauri/roboatc-updater.key` 签名（私钥仅留本机，严禁入库；公钥配置在 `apps/console/src-tauri/tauri.conf.json`）。
- **内置侧车**：`scripts/prepare-sidecars.mjs` 打包 `roboatc-sim.cjs`、`roboatc-multids.cjs`、`roboatc-radio.cjs` 并校验独立版 universal Node 二进制（阻断动态链接 Homebrew stub），随后以 `codesign --deep --strict` 完成密封签名。

## 发版前检查门槛

打标签发版前需逐项确认：

1. 目标提交在 [.github/workflows/ci.yml](../.github/workflows/ci.yml) 全绿（`node-and-checks` + `rust-check`，`Cargo.lock` 锁定 `rustls >= 0.23.45`、Rust 零警告、ADR-0021 运行时零 Chrome 检查及仓库隐私卫生门禁）。
2. 本地全量 `npm run regression` 通过（7 个 workspace `typecheck`、`build` 零分包告警、14 组单元检查、机器人 Gradle 编译测试、37 套无头静音 GUI 冒烟 / 480 检查点）。
3. `npm run rehearsal -- --quick` 通过全部 7 阶段 6 机彩排压测且端口零残留。
4. 在未安装 Google Chrome 的干净 macOS 上验证 `.dmg` 安装、首次启动与模拟演出闭环（ADR-0021），并通过 `codesign --verify --deep --strict /Applications/RoboATC.app`。
5. 公开发版前复查当赛季场地素材条款（ADR-0008），并在 Release 正文中如实区分已离线验证项与待真机台架验证边界。
