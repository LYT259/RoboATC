# Team 8810 真机首测手册（Stage 1 台架验证）

本手册用于 2027-01-06 的 Team `8810`（roboRIO 2.0 + OpenMesh OM5P 无线电）首次真机链路与安全闭环测试。

> 单台 Mac 现场快跑请直接对照一页速查卡 `docs/bench-8810-cheatsheet.zh-CN.md`，并先运行只读预检脚本 `./scripts/bench-8810-preflight.sh auto`（静态别名用 `lan`，USB 兜底用 `usb`，未连车可加 `--offline`）。

核心原则只有一条：**全程架空测试，先验安全链路，未经明确许可不刷机、不下地、不驱动真实电机。**

## 1. 两段式测试策略

1. **前半段（保留车上原程序）**：架空核查有线/USB 链路、OM5P 工作模式、官方 Driver Station 抓包对照 `docs/protocol/ds-protocol-2026.md` 的 4 项待实测条目，并验证 `multi-ds` 三态（使能 / 停包失效 / estop）与 `kill -9` 看门狗约 1 秒断动力。
2. **后半段（经现场负责人明确授权后刷入零电机输出测试程序）**：刷入 `robot/roboatc-robot`（队号配置为 `8810`，底层保持纯数学桩 `KinematicDrive`，零真实电机输出），完整验证 NT4 遥测与演出时钟、舞台四区禁入与互动区限速、冲突让行指令回环，以及 `5900` 局域网多机位一键全场急停闭环。

## 2. 演控机与硬件连接检查单

上电连车前逐项核对，任一项未确认不继续推进：

- [ ] **车体架空与实体急停**：四轮完全离地、支撑稳固，机械机构活动半径清空，专职观察员手边可直接断开主断路器。
- [ ] **Clash-Neo（VPN）AI 在线共存模式（三档方案，无需一刀切退出）**：实测确认 Clash-Neo TUN（`utun*`）注入 `8/5` 与 `128.0/1` 路由；物理口尚无 `/24` 路由时，访问 `10.88.10.2` 或 `172.22.11.2` 会命中 `utun*` 并立刻触发 TCP 假通（FAKE-CONNECTED）。只要目标路由走物理口 `/24`（最长前缀匹配天然优先于 `utun`）且系统代理已豁免私网，即可在保持 AI 在线的同时安全连车：
  1. **档位 1（默认推荐，AI 全程在线）**：保留 Clash-Neo 运行；确认 `scutil --proxy` 的 `ExceptionsList` 包含 `10.0.0.0/8` 与 `172.16.0.0/12`，且终端未导出 `HTTP_PROXY`/`HTTPS_PROXY`；插线拿到 `10.88.10.0/24`（或 USB `172.22.11.0/24`）后，跑预检脚本确认目标路由走物理有线/USB 接口并提示在线共存安全。
  2. **档位 2（低干扰在线，AI 仍在线）**：若暂未拿到 `/24` 路由或希望彻底避免未插线备用网段命中 `utun` 假通，在 Clash-Neo 中**仅关闭 TUN 模式、保留系统代理开启**，AI 保持联网而机器人直连流量不再进入 `utun`。
  3. **档位 3（仅离线深度排障使用）**：排查异常路由或抓包干扰时，再从菜单栏完整 Quit Clash-Neo，并确认无残留进程：
     ```bash
     pgrep -fl neo-proxy || echo "OK: no neo-proxy"
     ```
  只读核查命令（未连车可加 `--offline`）：
  ```bash
  ./scripts/bench-8810-preflight.sh auto --offline
  ```
- [ ] **全程一律使用数字 IP（禁用 `.local`）**：LAN 固定使用 `10.88.10.2`，USB 固定使用 `172.22.11.2`。不要填写 `roboRIO-8810-FRC.local`（跨网卡或开启代理时 mDNS 易返回 `ENOTFOUND` 或超时）；Gradle 部署时必须加 `-PdeployHost=<数字IP>` 锁定单一目标，防止未插线的备用通路命中 `utun` 假通。
- [ ] **保持演控机 Wi-Fi 开启**：不要关闭 Mac 的 Wi-Fi（留作文档与外部协助通道），机器人网段只走独立有线网卡或 USB 通道。
- [ ] **有线网卡就绪（不依赖固定桌面拓展坞）**：使用随身 USB-C 有线网卡（如绿联 USB-C 千兆网卡）接交换机或直连网口，确认系统已识别接口名：
  ```bash
  networksetup -listallhardwareports
  ```
- [ ] **USB 直连口位核对（兜底通路）**：若使用 USB 直连 roboRIO，线缆必须插在 roboRIO 标有 **USB Device** 的 USB-B 口，严禁插在 4 个 USB-A Host 口；电脑端经 Type-C 转接头直插机身接口，不经过拓展坞 USB-A 集线器。
- [ ] **macOS 本地网络授权**：系统设置 → 隐私与安全性 → 本地网络中允许 RoboATC 访问局域网（终端 CLI 进程默认豁免，但桌面端 GUI 需要授权）。
- [ ] **单机 UDP 1150 独占检查（同机切换其他 DS 时必查）**：若本机同时装有其他 FRC Driver Station，切换至 RoboATC `multi-ds` 前必须先彻底退出前一个 DS 并确认 UDP 1110/1150 无残留占用：
  ```bash
  lsof -nP -iUDP:1110 -iUDP:1150 || echo "OK: UDP 1110/1150 free"
  ```
  macOS/BSD 上双进程抢绑 UDP 1150 会导致单播应答静默分流（抓包可见回包但当前 DS 收包为 0）。
- [ ] **路由出口复核**：连线后核实目标路由走真实物理有线/USB 网卡而非 `utun*` 或 Wi-Fi（若仍命中 `utun*`，说明物理口尚未建立 `/24` 路由，先补齐网段地址/别名或切至档位 2 仅关 TUN）：
  ```bash
  route -n get 10.88.10.2
  # USB 模式改为：
  route -n get 172.22.11.2
  ```
- [ ] **基础硬件台账记录**：记下 roboRIO 2.0 镜像版本（目标 2026）、OM5P 固件与当前配置模式、电池空载电压（建议 ≥ 12.0 V）。

## 3. OM5P 无线电模式核查

OpenMesh OM5P 的重刷工具仅支持旧版 Windows FRC Radio Configuration Utility，现场不要为了测试贸然重刷而破坏车队原有配置。

1. **确认当前模式**：核实 OM5P 是作为独立机载 AP（发射队号热点）还是已刷为 Bridge/Client 接入场边路由器/交换机。
2. **确认网段与地址**：
   - 标准 LAN 网段：roboRIO `10.88.10.2`，演控机 `10.88.10.5`（掩码 `255.0.0.0` 或 `255.255.255.0`）。
   - 若演控机通过 DHCP 拿到同网段其他地址（或 OM5P 拔插后 DHCP 卡在 `169.254.x.x`），可用脚本直接追加 `10.88.10.5/24` 静态别名（把 `<iface>` 换成实测有线接口名，如 `en7`），同时满足 `bench-8810-lan.json` 绑定要求、绕开 OM5P DHCP 假死，并以物理口 `/24` 路由覆盖 Clash-Neo TUN 的 `8/5`：
     ```bash
     sudo ./scripts/setup-aliases.sh add <iface> 8810
     ./scripts/setup-aliases.sh status <iface> 8810
     ```
   - 若 OM5P 当前模式不便直连或无交换机，直接切到 roboRIO **USB Device** 口（本机 `172.22.11.1` → roboRIO `172.22.11.2`，同样形成 `/24` 覆盖 `utun` 的 `128.0/1`）或网线直连 roboRIO 以太网口继续测试。
3. **路由与连通性核查**（先看 `route -n get` 走物理口再看 `ping`，避免把 `utun` TCP 假通误判为连通）：
   ```bash
   route -n get 10.88.10.2 && ping -c 3 10.88.10.2
   # 或 USB 模式：
   route -n get 172.22.11.2 && ping -c 3 172.22.11.2
   ```

## 4. 三套 `multi-ds --config` 配置模板

仓库已预置三套 Team `8810` 编址模板，均遵循 `docs/protocol/ds-protocol-2026.md`（控制端口 UDP `1110`，状态端口 UDP `1150`）：

| 模板文件 | 适用通路 | 本机绑定地址 | roboRIO 地址 | 启动命令示例 |
| --- | --- | --- | --- | --- |
| `scripts/bench-8810-auto.json` | 单机有线 / OM5P DHCP 自动适配（免 `sudo` 别名） | `0.0.0.0` | `10.88.10.2` | `npm run ds -- --config scripts/bench-8810-auto.json` |
| `scripts/bench-8810-lan.json` | 静态别名 / 绕开 OM5P DHCP 卡 `169.254` | `10.88.10.5` | `10.88.10.2` | `npm run ds -- --config scripts/bench-8810-lan.json` |
| `scripts/bench-8810-usb.json` | roboRIO USB Device 直连 | `172.22.11.1` | `172.22.11.2` | `npm run ds -- --config scripts/bench-8810-usb.json` |

需要连多机位局域网监看与 `5900` 急停中枢时，在启动命令后附加（`<secret>` 替换为当次现场随机口令，网段按实际交换机调整）：

```bash
npm run ds -- \
  --config scripts/bench-8810-lan.json \
  --lan-host 0.0.0.0 \
  --lan-port 5900 \
  --lan-token <secret> \
  --lan-cidr 10.88.10.0/24
```

## 5. 前半段：原车程序下的抓包与 multi-ds 安全验证

### 5.1 单机抓包与 `ds-protocol-2026.md` 4 项待实测核对

若现场有 Windows 机运行官方 Driver Station，可在失能态先抓一段官方 DS 对话作对照；**若现场仅有一台 Mac（无 Windows 机）**，无需等待官方 DS，直接在 Mac 有线/USB 接口开 `tcpdump`，同步记录 RoboATC `multi-ds` 与 8810 roboRIO 2.0 的实机交互即可：

```bash
sudo tcpdump -i <iface> -s 0 -w bench-8810-wire.pcap \
  'udp port 1110 or udp port 1150 or tcp port 1740'
```

按 `docs/protocol/ds-protocol-2026.md`（中文版 `docs/protocol/ds-protocol-2026.zh-CN.md`）的 4 项待实测条目逐条记录实测结论（其中单 Mac 场景下重点核对 **无 TCP 1740 / 无 `0x0F`/`0x10` 日期 tag 的 6 字节裸 UDP 1110 Autonomous 使能** 与 **`restartCode (0x04)` 能否解除急停闩锁**）：

| 序号 | 待实测条目 | 现场观察与核对方法 | 记录结论 |
| --- | --- | --- | --- |
| 1 | **2026 镜像实机报文对照** | 抽查 UDP 1110（6 字节头：seq / commVer `0x01` / control / request / alliance）与 UDP 1150（8 字节头：seq / commVer / status / trace / battery / requestDate）是否与 `packages/multi-ds/src/packet.ts` 逐字节一致 | 待现场填写 |
| 2 | **TCP 1740 标签清单与交互时序** | 记录 roboRIO 主动连接 TCP 1740 后首发标签、官方 DS 响应内容，并验证不建 TCP 1740（仅发 UDP 1110）时 roboRIO 是否允许进入使能态 | 待现场填写 |
| 3 | **roboRIO 对 DS 源地址的认定** | 观察 UDP 1150 状态包目标 IP，以及源 IP 非 `10.88.10.5`（例如 USB `172.22.11.1` 或同网段其他 IP）时 roboRIO 是否仍正常响应与使能 | 待现场填写 |
| 4 | **2026 镜像相对 FRCture 的差异点** | 核对 commVer、eStop 闩锁位、电池电压解码（`XX + YY/256`）及恢复流程是否存在任何差异 | 待现场填写 |

> 抓包文件先保存在本地核对；回写仓库时仅把脱敏后的协议事实同步到 `docs/protocol/ds-protocol-2026.md` 与 `docs/protocol/ds-protocol-2026.zh-CN.md`，不把含现场主机私密信息的原始样本直接公开提交。

### 5.2 `multi-ds` 三态与 `kill -9` 看门狗验证

在断开官方 DS 后启动 `multi-ds`（选 LAN 或 USB 模板）：

1. **建链检查（失能态）**：确认收到 UDP 1150 状态回包，电池电压、机器人在线与代码存活标志（`robotCode`）读数与官方 DS 一致。
2. **确认原车安全边界后再试使能**：先与 8810 车队确认原程序在 Autonomous 模式下无高风险自动机构弹射或高速空转；若存在风险，仅测失能与急停，跳过原程序使能并直接进入后半段零输出测试程序。
3. **三态验收（架空）**：
   - **使能**：控制台或本地控制 API 发送使能，观察 roboRIO RSL 指示灯进入稳定闪烁使能态；
   - **停包失能**：发送失能指令，确认立即回到失能态；
   - **急停闩锁（estop）**：触发全场急停，确认 roboRIO 立即失能并进入急停闩锁；重复触发急停不复位；若 `clearEstop`（`restartCode 0x04`）在 2026 镜像无法解锁，可用本机 `5899` 主控受控兜底命令 `{ "type": "rebootRio", "team": 8810, "confirmed": true }`（发 `Request 0x08`，只回 `disabled` 绝不自启）验证重启解锁并记录实测结论；
   - **`kill -9` 看门狗**：再次短暂使能后直接执行 `kill -9 <multi-ds-pid>`，用秒表或日志时间戳确认 NI NetComm 看门狗在 **约 1 秒内**自动切断输出，绝无延后保持。

## 6. 后半段：零电机输出 `robot/roboatc-robot`（8810）完整闭环

### 6.1 刷入前核对与部署

1. 记录车上原有程序的仓库版本与备份方式，确保测试后可原样恢复。
2. 核对 `robot/roboatc-robot/`：
   - 底层驱动保持纯数学桩 `KinematicDrive`，**不接入任何真实电机控制器或气动输出**；
   - 队号默认在 `robot/roboatc-robot/gradle.properties` 中设为 `teamNumber=8810`，构建期由 `build.gradle` 注入 `BuildConfig.TEAM_NUMBER`（不再手工双写常量）；运行时按 `roboatc.teamNumber` 系统属性 → 真机 `RobotController.getTeamNumber()` → 构建注入值顺序解析；如需临时覆盖队号，直接在 Gradle 命令后附加 `-PteamNumber=8810`（或目标队号）。
3. 本机先跑离线单测、编译，并用只读任务核验最终部署地址列表（不接触真机）：
   ```bash
   cd robot/roboatc-robot
   JAVA_HOME="$HOME/wpilib/2026/jdk" ./gradlew test compileJava --offline -PteamNumber=8810
   # 核对目标地址锁定为单一数字 IP（USB 模式改 172.22.11.2）
   JAVA_HOME="$HOME/wpilib/2026/jdk" ./gradlew printDeployLocations --offline -PteamNumber=8810 -PdeployHost=10.88.10.2
   ```
4. 获现场负责人明确授权后，带 `-PdeployHost` 锁定单一数字 IP 执行部署（不传 `-PdeployHost` 时 GradleRIO 会并行探测 `10.88.10.2`、`172.22.11.2` 与 `.local`；在 Clash-Neo TUN 开启且仅插 LAN 时，`172.22.11.2:22` 会命中 `utun` 触发假通，锁定 `-PdeployHost` 可彻底规避；部署命令不默认加 `--offline`，除非已提前预热 `linuxathena` 依赖缓存）：
   ```bash
   # 有线 LAN 部署
   JAVA_HOME="$HOME/wpilib/2026/jdk" ./gradlew deploy -PteamNumber=8810 -PdeployHost=10.88.10.2
   # USB 直连部署
   JAVA_HOME="$HOME/wpilib/2026/jdk" ./gradlew deploy -PteamNumber=8810 -PdeployHost=172.22.11.2
   ```

### 6.2 NT4 只读探针首验

先运行只读探针确认 NT4 连通与硬件画像（该脚本不发送任何控制或使能指令；**一律填数字 IP，不用 `.local`**）：

```bash
# LAN 模式
node --experimental-strip-types scripts/hw-nt-probe.mts 8810 10.88.10.2
# USB 模式
node --experimental-strip-types scripts/hw-nt-probe.mts 8810 172.22.11.2
```

预期看到：RTT 正常、持续收到 `pose` 与 `health`，`hardware` 上报 roboRIO 2.0 及 2026 镜像信息。

### 6.3 完整 NT4 + 四区 + 让行 + 5900 急停闭环

按以下顺序逐项验收（全程保持软件零电机输出）：

1. **演出时钟与轨迹跟踪（虚拟里程计）**：控制台连入 8810 与 `multi-ds`，在架空安全状态下验证 `arm → start → hold → stop`，观察 `/roboatc/8810/pose` 与 `/roboatc/8810/health` 连续回传且时钟无异常跳变。
2. **舞台四区禁入与互动区限速**：控制台下发 `/roboatc/stage/zones`：
   - 目标轨迹进入互动区时，核实速度上限自动收紧；
   - 位姿或目标触及安全区边界时，核实机器人端立即硬停并上报故障/停机状态。
3. **让行指令闭环**：通过 `/roboatc/8810/dispatchDirective` 依次验证：
   - 限速降速与 `yield_hold` 停车等待；
   - 冲突解除后回到允许续行状态；
   - 下发单停锁存（`single_stop_locked`）或全场急停锁存（`estop_locked`）时，`/roboatc/8810/yieldState` 明确反映锁存状态，且恢复指令绝不能触发自动续行。
4. **`5900` 局域网多机位急停闭环（单 Mac 支持本机双窗口演练）**：
   - 主控机启动带 `--lan-host`、`--lan-port 5900`、`--lan-token` 的 `multi-ds` 与主控界面（单 Mac 无第二台电脑时可直接设 `--lan-host 127.0.0.1 --lan-cidr 127.0.0.1/32`）；
   - 在本机新开独立浏览器标签/窗口（或接入第二台终端），连入 `5900` 端口切只读监看角色验证实时进度同步；
   - 从只读监看端在不选中任何车辆的情况下一键点击全场急停；
   - 核实 `multi-ds` 立即下发 `eStop` 闩锁、8810 进入急停停机且所有终端同步告警；
   - 核实再次点击急停不会解除，只有主控完成两步确认解除后回到 `disabled`（绝不自动使能或续行）。

## 7. 测试收尾与现场恢复

- [ ] 控制台正常结束测试并确认机器人处于未使能状态，退出本轮测试实例与 `multi-ds`。
- [ ] 保存诊断包、NT4 探针记录、抓包核对结果与实测时间戳。
- [ ] 按 8810 车队要求刷回原有机器人程序，并由车队成员确认常规上电状态正常。
- [ ] 清理演控机临时 IP 别名：
  ```bash
  sudo ./scripts/setup-aliases.sh remove <iface> 8810
  ```
- [ ] 将实测结论回填至 `docs/protocol/ds-protocol-2026.md`、`docs/phase0-checklist.zh-CN.md` 及对应工程日志。
