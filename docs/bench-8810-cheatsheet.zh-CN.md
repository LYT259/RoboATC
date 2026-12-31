# Team 8810 单 Mac 现场速查卡（2027-01-06）

> 面向**仅带一台 Mac**的现场实操，按顺序复制执行。详细背景与排障见 `docs/bench-8810-runbook.zh-CN.md`。
> 铁律：**全程四轮架空、急停在手；先测失能与安全链路，获现场负责人授权后再刷零电机程序，绝不驱动真实电机。**

## 0. 连车前一键预检（只读，不改系统）

```bash
# 自动 DHCP 预检（免 sudo 别名；静态别名改 lan，USB 兜底改 usb；未连车加 --offline）
./scripts/bench-8810-preflight.sh auto
```

开测前逐项确认：
- 车体四轮架空、机械活动半径清空、观察员可随时断主断路器。
- **彻底退出 Clash-Neo**（菜单栏 Quit，`pgrep -fl neo-proxy` 必须为空）。
- **保持 Mac Wi-Fi 开启**（不要关 Wi-Fi；机器人流量走有线网卡或 USB）。
- **严禁与另一款 Driver Station 同时运行**：切换前先彻底退出前一个 DS，并确认 `lsof -nP -iUDP:1150` 为空（macOS 上双进程抢绑 UDP 1150 会导致单播静默 0 收包）。

## 1. 建通物理链路（LAN 优先，USB 兜底）

### 方案 A：USB-C 有线网卡 → OM5P / 交换机 / roboRIO

```bash
# 1) 查有线网卡接口名（例如 en7）
networksetup -listallhardwareports

# 2) 追加 10.88.10.5/24 别名（同时绕开 OM5P 拔插后 DHCP 卡 169.254）
sudo ./scripts/setup-aliases.sh add <iface> 8810
./scripts/setup-aliases.sh status <iface> 8810

# 3) 核对路由走物理网卡（不能是 utun* 或 Wi-Fi）且可 ping 通
route -n get 10.88.10.2
ping -c 3 10.88.10.2
```

### 方案 B：USB Device 直连兜底

- 线插 roboRIO **USB Device（USB-B）** 口（严禁插 4 个 USB-A Host 口），Mac 端经 Type-C 转接头直插机身口（不经过拓展坞 Hub）。

```bash
route -n get 172.22.11.2
ping -c 3 172.22.11.2
```

### 可选：同步开启单机抓包留证

```bash
sudo tcpdump -i <iface> -s 0 -w "bench-8810-$(date +%Y%m%d-%H%M%S).pcap" \
  'udp port 1110 or udp port 1150 or tcp port 1740'
```

## 2. 前半段：原车程序下的 `multi-ds` 安全闭环（架空）

```bash
# 启动 multi-ds（开启本机 5900 中枢，单 Mac 双窗复用）
# DHCP 已拿到 10.88.10.x 时直接用 bench-8810-auto.json（0.0.0.0，免 sudo 别名）；
# 已手动加 10.88.10.5 别名用 bench-8810-lan.json；USB 模式用 bench-8810-usb.json
npm run ds -- \
  --config scripts/bench-8810-auto.json \
  --lan-host 127.0.0.1 \
  --lan-port 5900 \
  --lan-token bench8810 \
  --lan-cidr 127.0.0.1/32
```

按顺序核对（记录观察结果）：
1. **失能建链**：收到 UDP 1150 状态回包，电池电压与 `robotCode` 正常（注：roboRIO 2.0 首包常见 `37.375V` 哨兵值，无代码/代码启动期应答约 `9–10Hz`，运行期 `50Hz`）。
2. **确认原车 Autonomous 无高风险动作后再使能**（否则跳过原车使能，只测失能与急停，直接进第 3 步）：
   - 核验 **无 TCP 1740、无 `0x0F`/`0x10` 日期 tag 的 6 字节裸 UDP 1110（`mode=2` Autonomous）** 能否在 2026 镜像下正常使能；
   - 核验失能指令立即回到失能态。
3. **急停闩锁与解锁**：触发急停确认立即锁存、重复点击不复位；实测 `clearEstop`（发 `restartCode 0x04`）在 2026 镜像能否解除急停。若 `restartCode` 无法解除，可直接经本机 `5899` 主控触发已内建的受控 `rebootRio`（`Request 0x08`，只回 `disabled` 绝不自启）并记录结论：
   ```bash
   node -e 'const ws=new WebSocket("ws://127.0.0.1:5899");ws.onopen=()=>{ws.send(JSON.stringify({type:"rebootRio",team:8810,confirmed:true}));setTimeout(()=>ws.close(),500)};ws.onmessage=e=>console.log(e.data);'
   ```
4. **`kill -9` 看门狗**：短暂使能后执行 `kill -9 <multi-ds-pid>`，核实 NI NetComm 看门狗约 **1 秒内**自动切断输出。

## 3. 后半段：零电机 `robot/roboatc-robot`（8810）单 Mac 全闭环

> 仅在获得现场负责人明确授权并确认原车程序可恢复后执行；`robot/roboatc-robot` 底层为纯数学桩 `KinematicDrive`，零真实电机输出。

```bash
# 1) 本机单测 + 部署（默认 teamNumber=8810）
cd robot/roboatc-robot
JAVA_HOME="$HOME/wpilib/2026/jdk" ./gradlew test deploy -PteamNumber=8810
cd ../..

# 2) NT4 只读探针首验（USB 模式改 172.22.11.2）
node --experimental-strip-types scripts/hw-nt-probe.mts 8810 10.88.10.2
```

3. **单 Mac 双窗口闭环验收**：
   - 重新启动第 2 步的 `multi-ds`（带 `--lan-host 127.0.0.1 --lan-port 5900 --lan-token bench8810 --lan-cidr 127.0.0.1/32`）；
   - **窗口 1（主控）**：打开 `/Applications/RoboATC.app`（或 `npm run dev` 打开主窗口），连本机 `5899` + NT4 `10.88.10.2:5810`（USB 改 `172.22.11.2:5810`）；
   - **窗口 2（只读监看）**：同机新开浏览器窗口连 `ws://127.0.0.1:5900`（令牌 `bench8810`，切「导演组/后台只读」）；
   - 依次验收：
     - 演出时钟 `arm → start → hold → stop`，观察 `/roboatc/8810/pose` 与 `/roboatc/8810/health` 连续回传；
     - 下发 `/roboatc/stage/zones`，核实互动区限速收紧与安全区边界硬停；
     - 下发 `/roboatc/8810/dispatchDirective`，核实限速/`yield_hold`/解除续行，以及 `single_stop_locked` / `estop_locked` 绝不自动续行；
     - 在**窗口 2（未选中任何车）**一键点全场急停，核实 8810 急停闩锁、两窗同步告警、二次点击不解除、主控两步确认后仅回 `disabled`。

## 4. 现场收尾与恢复

```bash
# 1) 确认机器人未使能后退出 RoboATC、multi-ds 与 tcpdump
# 2) 按车队流程刷回 8810 原车程序并确认正常上电
# 3) 清理临时 IP 别名
sudo ./scripts/setup-aliases.sh remove <iface> 8810

# 4) 核实本机端口全释放
lsof -nP -iUDP:1110 -iUDP:1150 -iTCP:5899 -iTCP:5900 || echo "OK: all ports free"
```
