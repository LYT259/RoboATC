**简体中文** | [English](./setup.en.md)

# Linux（Ubuntu）环境搭建与平台差异

RoboATC 在同一代码库下支持 Ubuntu Linux。macOS 仍是主力演控机，Ubuntu 面向队内 Linux 开发机、无头回归与备用演控台。Linux 分发格式与构建策略见 [ADR-0025](../decisions/0025-linux-distribution.md)。

> **真机边界说明**：Ubuntu 26.04 LTS（`x86_64`）已完成无头仿真、单测、演控台构建、Xvfb 无头 GUI、原生 Wayland 桌面启动以及 `.deb` / `AppImage` 打包验证；Linux 下连接真机 roboRIO 执行电机使能属于**真机台架待实测**范围。

## 已验证矩阵（Ubuntu 26.04 LTS · x86_64）

| 项目 | 状态 | 说明 |
| --- | --- | --- |
| `npm install` / `typecheck` / `build` / 单元测试 | 已验证 | 需 Node `>= 23.6` |
| 无头 `sim` + `ds` + `probe` / `probe:ds` 回路 | 已验证 | 走 `127.0.0.1` 端口区分，无需显示器或 IP 别名 |
| `tauri:dev` GUI（Xvfb 无头 / SSH 配方） | 已验证 | 需按第 3.2 节设置 X11 与 WebKit 环境变量 |
| Wayland 原生桌面会话（GNOME） | 已验证 | 真实桌面开箱即用，无需额外 `WEBKIT_*` 标志 |
| `.deb` 打包 → `apt install` → 启动 | 已验证 | 打包参数见第 6 节 |
| `AppImage` 打包（在线或离线链路）→ 启动 | 已验证 | 运行需 `libfuse2` 或 `APPIMAGE_EXTRACT_AND_RUN=1` |
| mDNS（`avahi-daemon` + `libnss-mdns`） | 已验证 | Ubuntu 桌面版开箱可解析 `.local`（演出日仍建议直连数字 IP） |
| Linux 真机使能联调 | 真机台架待实测 | 网络与多 IP 别名已通，电机使能待实机验证 |

## 1. Node.js（必须 `>= 23.6`）

仓库 `engines` 要求 Node `>= 23.6`，因为 `npm run sim`、`npm run ds` 与测试脚本直接运行 `.ts`（依赖原生 type stripping）。

Ubuntu apt 源自带的 `nodejs` 可能仍是 22.x，不满足要求。推荐直接用官方 tarball 安装 Node 24 LTS 到 `~/.local`（免 `sudo`、不动系统环境），或使用 `nvm`：

```bash
V=v24.11.1
curl -fsSLO "https://nodejs.org/dist/$V/node-$V-linux-x64.tar.xz"
mkdir -p ~/.local && tar -xJf "node-$V-linux-x64.tar.xz" -C ~/.local
mv ~/.local/node-$V-linux-x64 ~/.local/node24 && rm "node-$V-linux-x64.tar.xz"
export PATH="$HOME/.local/node24/bin:$PATH"   # 写入 ~/.profile 持久化
```

若官方源访问较慢，可按所在网络环境自行配置 npm 镜像（`npm config set registry ...`）、Node 镜像或本地 apt 镜像源。

## 2. 无 GUI 开发与回归（仿真回路）

非 GUI 工作流与 macOS 完全一致：

```bash
npm install
npm run typecheck
npm run build
npm run regression -- --no-robot --no-gui
npm test -w @roboatc/multi-ds
npm test -w @roboatc/fake-robot
```

交互式仿真或 SSH 远程调试可直接运行 `npm run sim`、`npm run ds` 与 `npm run probe` / `npm run probe:ds`。仿真端点统一绑定在 `127.0.0.1` 并按端口区分（NT4 `15801–15809`、机器人 DS `15101–15109`、逻辑 DS `15001–15009`），无需二级 IP 别名，也无需显示器。

## 3. Tauri 桌面壳（GUI 开发与打包）

### 3.1 工具链与系统依赖

1. **Rust**：通过 `rustup` 安装 stable 工具链（如网络受限可在 `~/.cargo/config.toml` 配置国内稀疏索引镜像）。
2. **Tauri v2 构建依赖**（Ubuntu 24.04 / 26.04 同名）：

```bash
sudo apt install -y libwebkit2gtk-4.1-dev build-essential curl wget file \
  libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev
```

3. **可选辅助工具**：`xvfb x11-apps imagemagick`（无头 GUI 校验与截图）、`avahi-utils`（mDNS 排障）。
4. **仅安装运行 `.deb`（不编译）**：只需运行时库：

```bash
sudo apt install -y libwebkit2gtk-4.1-0 libayatana-appindicator3-1 librsvg2-common
```

### 3.2 无头 / SSH 环境运行 GUI 的配方

在真实 GNOME Wayland 桌面上，RoboATC 无需额外环境变量即可直接启动。若需在无头或 SSH 环境中用虚拟显示（`Xvfb`）跑 GUI 验证，使用以下配置：

```bash
export DISPLAY=:99 GDK_BACKEND=x11
export WEBKIT_DISABLE_DMABUF_RENDERER=1 WEBKIT_DISABLE_COMPOSITING_MODE=1 LIBGL_ALWAYS_SOFTWARE=1
export LANG=C.UTF-8 LC_ALL=C.UTF-8
Xvfb :99 -screen 0 1440x900x24 &
dbus-run-session -- npm run tauri:dev
```

要点说明：
- `GDK_BACKEND=x11`：防止本机存在物理 GNOME Wayland 会话（`/run/user/$UID/wayland-0`）时 GTK 把窗口开到物理屏，导致 Xvfb 空屏。
- `WEBKIT_DISABLE_DMABUF_RENDERER=1` + `WEBKIT_DISABLE_COMPOSITING_MODE=1` + `LIBGL_ALWAYS_SOFTWARE=1`：解决无 GPU 虚拟显示下 WebKitGTK 白屏/不出画面；真实 GPU 桌面用户不需要这些标志。
- `dbus-run-session`：为裸 SSH 提供会话总线，满足 portal 与 WebKitGTK 初始化需求。
- `LANG=C.UTF-8`：消除中文窗口标题在 C locale 下的无害转换告警。
- 检查窗口可用 `xlsclients` / `xwininfo -root -tree`，截图可用 `import -window root out.png`。以 `APPIMAGE_EXTRACT_AND_RUN=1` 运行 AppImage 时，X 客户端名为 `AppRun` 而非 `roboatc`。

## 4. 真机部署的二级 IP 别名

多台真机联调时，每台逻辑 DS 按 FRC 惯例绑定各自队号的 `10.TE.AM.5`（例如队号 `9001` 对应 `10.90.1.5`）。单机台架测试时，`multi-ds --config` 支持 `"localAddress": "0.0.0.0"`，无需手动配别名。

在 Linux 有线网卡（`<iface>`，如 `eth0` 或 `enp0s31f6`）上添加临时别名：

```bash
# 添加临时二级 IP（重启或网卡重连后失效）
sudo ip addr add 10.90.1.5/24 dev <iface>

# 查看当前地址
ip -4 addr show dev <iface>

# 移除临时别名
sudo ip addr del 10.90.1.5/24 dev <iface>
```

如需经 NetworkManager 持久化保存，可使用 `nmcli con mod "<连接名>" +ipv4.addresses 10.90.1.5/24 && nmcli con up "<连接名>"`。注意 `nmcli con up` 会短暂重置连接（约 1–2 秒闪断）。

> macOS 侧由 `scripts/setup-aliases.sh` 封装 `ifconfig` 别名；Linux 侧配套脚本随 Linux 打包流程一并跟踪在 ADR-0025 中。

## 5. 平台差异速查（相对 macOS）

- **无「本地网络」权限弹窗**：Linux 没有 macOS 15+ 的 TCC 本地网络授权拦截。
- **防火墙（`ufw`）**：常规出站通信（UDP `1110`/`1150` DS、TCP `5810` NT4、TCP `1740` DS）默认放行。`multi-ds` 主控 API 固定仅监听 `127.0.0.1:5899`，无需放行。如果在本机启用有线局域网 `5900` 多机位监看中枢（`--lan-host`）或对外共享聚合端口（`15810`），仅在演出有线网卡上放行对应端口即可（例如 `sudo ufw allow in on <iface> to any port 5900 proto tcp`）。
- **mDNS**：Ubuntu 桌面版自带 `avahi-daemon` 与 `libnss-mdns`，`roboRIO-XXXX-FRC.local` 开箱可解析。演出与部署时仍建议全程使用明确数字 IP（`10.TE.AM.2` / `172.22.11.2`）以确保路由确定性。
- **CPU 架构**：队内 Linux 演控/开发机通常为 `x86_64`（`amd64`）；`aarch64` 主机可用同一套 Tauri 工具链构建。

## 6. 打包说明（`.deb` 与 `AppImage`）

当前 `beta` 的 `apps/console/src-tauri/tauri.conf.json` 默认 `bundle.targets` 为 macOS 的 `["dmg", "app"]`。在 Linux 上打包时显式传入 `--bundles`：

```bash
npm run tauri:build -- --bundles deb,appimage
# 产物目录：apps/console/src-tauri/target/release/bundle/{deb,appimage}/
```

- **`.deb` 安装**：`sudo apt install ./RoboATC_<版本号>_amd64.deb` 即装即用。
- **`AppImage` 运行**：Ubuntu 24.04+ 默认未装 FUSE 2，需执行 `sudo apt install libfuse2`；无 FUSE 环境（如容器）可用 `APPIMAGE_EXTRACT_AND_RUN=1 ./RoboATC_<版本号>_amd64.AppImage`。
- **`AppImage` 受限网络离线打包备选**：Tauri 打包 AppImage 时需从 GitHub 下载 `linuxdeploy`、`AppRun`、`linuxdeploy-plugin-gtk.sh`、`linuxdeploy-plugin-gstreamer.sh`、`linuxdeploy-plugin-appimage` 与 `type2-runtime`。若直连受阻：
  1. 在可访问 GitHub 的环境按构建日志 `Downloading` 行下载上述文件；
  2. 将工具与插件放入 `~/.cache/tauri/`（Tauri 按文件名命中缓存）；
  3. 或从 `.deb` 解出 AppDir 后直接运行 `appimagetool <AppDir> <out>.AppImage --runtime-file <runtime-x86_64>`。
- **AppStream 元数据要点（ADR-0025）**：打包注入 `usr/share/metainfo` 元数据时，组件 ID 须采用不含连字符的反向域名（与当前应用标识 `org.roboatc.console` 对齐），使用新版 `<developer id>` 与 `<launchable type="desktop-id">`，打包前先用 `appstreamcli validate` 校验通过再运行 `appimagetool`。
- 首次 release 构建在 4 核机器上约需 15–20 分钟（`Cargo.toml` 发布配置启用了 `codegen-units = 1`）。

另见：[总体架构](../architecture.zh-CN.md) · [DS 协议笔记](../protocol/ds-protocol-2026.zh-CN.md) · [ADR-0025](../decisions/0025-linux-distribution.md)。
