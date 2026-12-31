**简体中文** | [English](./0032-radio-flasher.md)

# ADR-0032：内置单台机器人 Radio 一键刷写与固件升级工具

- **状态**：已采纳
- **日期**：2026-12-31
- **背景**：RoboATC 面向的 FRC 自有车队与跨校借车混编机队同时存在四类无线电硬件：老款白色 **OpenMesh OM5P（OM5P-AN / OM5P-AC）**、新款黑色 **Vivid-Hosting VH-109（Wi-Fi 6E V1 / V1.5）**、**WestCoast Products Robot Radio V2（WCP-2212 / Vivid Technologies V2）** 以及便携式双频路由器 **Cudy AC1200（TR1200）**。以往配置 OM5P 依赖仅限 Windows 的官方工具，配置 Cudy 则需多步人工操作网页与查找 roboRIO MAC，在 macOS/Linux 演控主力机上摩擦很大。

## 决策

1. **独立本地 sidecar 包（`packages/radio-flasher`，`@roboatc/radio-flasher`）**：
   - 沿用 ADR-0002 / ADR-0007 v2 与 `packages/multi-ds` 一致的独立 Node sidecar 架构。
   - 零外部 npm 依赖（纯 Node 内置模块），严格 Apache-2.0。
   - 仅监听 `127.0.0.1:5898`（端口可配），实施本机 Origin 白名单与 SSE 实时进度流（`GET /api/jobs/:id/events`），日志自动脱敏所有密钥与管理员密码。
   - 强制**单任务互斥**（一次物理只接一台 Radio，杜绝并发误写）。
2. **四款 Radio 驱动**：
   - **Vivid-Hosting VH-109（`vh109`）与 WCP Robot Radio V2（`wcp-v2`）**：直连官方 HTTP REST API（`GET /status`、`POST /configuration`、multipart 上传 `.img.enc` + SHA-256 校验）。刷固件前同时核对文件名与在线 `/status` 硬件指纹，**硬性拦截 V1 与 V2 固件混刷**防止变砖。
   - **Cudy AC1200（`cudy-tr1200`）**：自动化 LuCI HTTP 流水线，完整落实现场接线与配网流程：登录并提取 CSRF `token` → 写管理员密码（默认队号重复两遍）、Wireless Router 模式、关闭自动更新、WAN DHCP、5G SSID（`组别-队号` 如 `GL2C-1023`）→ 设置 LAN IP 为 `10.TE.AM.1/24`（兼容 1–5 位队号，如 `12288 → 10.122.88.1`）→ 重连后按 NI 官方 OUI `00:80:2F` 自动识别 roboRIO MAC → 提交 `IP/MAC Binding` 绑定 `10.TE.AM.2` → 若未立即生效自动执行「关闭 DHCP 服务器 → 再重新开启」并复检。若遇到未抓包过的批次固件表单差异，自动输出脱敏诊断与一键复制参数兜底卡片。
   - **OpenMesh OM5P（`om5p`，`OM5P-AN` / `OM5P-AC`）**：干净自研 Apache-2.0 OpenWrt UCI 配置生成器 + HTTP/SSH/Telnet 下发与在线 `sysupgrade`（带 AN/AC 子型号校验）。严格遵守红线 1，**绝不内嵌或拷贝 GPL 的 `ap51-flash` 源码**；裸机 Bootloader 重刷仅在用户显式勾选时调用其本机已安装的外部 `ap51-flash` 可执行文件。
3. **有线口临时 IP 别名自动托管**：
   - 仅允许对用户选中的**物理有线/USB 网卡**自动挂载并清理临时同网段别名（`192.168.69.2`、`192.168.10.2`、`192.168.1.2`、`10.TE.AM.5`），macOS 合并单次授权弹窗，本机已有同网段 IP 时免弹窗直连，任务无论成败或取消均在 `finally` 自动清理。
   - 硬性禁止修改 Wi-Fi、loopback 与 VPN/TUN（`utun*`）接口，保障联网通道不被破坏。
4. **安全联锁与无真机闭环**：
   - 演出非空闲或任意机器人处于使能态时，前端刷写工作台全部写操作硬锁禁点。
   - 内置四款 Radio 模拟服务端（`--mock`，ADR-0005）支撑单测与 Playwright GUI 冒烟验证。
   - 刷写成功后自动回写对应队号的 `radioModel` 硬件画像（`roboatc.robots.radios`）。

## 影响与真机验证边界

- **已完成离线验证**：1–5 位队号网段数学换算、SHA-256 与 V1/V2/AN-AC 防呆、Wi-Fi 别名拦截、日志密码脱敏，以及四款模拟 Radio 的完整一键配网/固件升级/Cudy DHCP 重开恢复与 GUI 冒烟。
- **待真机实测与抓包校准**：不同固件版本的 Cudy TR1200 实机 LuCI 表单路径与老款锁口 OM5P 实机配置口仍需真机实测验证；内置一键复制辅助兜底确保现场不会卡死。
