**简体中文** | [English](./README.md)

# @roboatc/multi-ds

自研 multi-DS：一个进程内跑 N 个逻辑 Driver Station，分别向 N 台 roboRIO 发送使能心跳（FRC DS 协议），并内置面向同一以太网交换机的局域网多机位中枢（§10.10 / §10.26）。默认按 sim 拓扑起 9001~9009 号段（`-- --count N --base-team 9001` 可调）；演控需求是 4~6 台机队。

## 进程契约（ADR-0002）

- 独立 Node 进程：`npm run ds`（入口 `src/main.ts`；真机编址加 `-- --config <file>`，见下）；
- 对主控 UI 暴露 localhost WebSocket 控制 API（端口 **5899**，向后兼容 `@roboatc/show-protocol` 的 `MultiDsControl` / `MultiDsStatusMsg`）；
- 不依赖主控 UI 存活：主控崩溃/断连/静默超过宽限期（默认 2s，`--grace-ms ≥250` 可调不可关）后自动 disable 全部机器人（监看端心跳绝不刷新主控宽限期）；
- 协议实现只引用 `docs/protocol/ds-protocol-2026.md` 的事实与 FRCture / ds-rs（MIT/Apache-2.0）；
  **禁止复制 OpenDS 代码**——许可证红线，见 CLAUDE.md。

## 局域网多机位中枢（§10.10 / §10.26 / ADR-0014）

传入 `--lan-host` 启用同一以太网交换机下的多终端中枢：

```bash
npm run ds -- \
  --lan-host 0.0.0.0 \
  --lan-port 5900 \
  --lan-token <配对令牌> \
  --lan-cidr 192.168.10.0/24 \
  --enable-single-stop
```

- **保留单主控分工**：至多 1 台活跃 `master` 持有使能/失能/解除急停/进度发布权；默认禁止局域网终端抢占主控（`--allow-lan-master` 默认关闭），重复主控接入一律拒绝并告警。
- **导演组与后台多终端只读订阅**：`director`、`backstage`、`observer`、`standby` 终端经常量时间配对令牌校验与局域网 CIDR 门禁接入 5900 端口，严格使用 `@roboatc/show-protocol` `lan-monitor.ts` 线协议（`lan.hello` / `lan.welcome` / `lan.heartbeat` / `lan.heartbeat.ack` / `lan.snapshot` / `lan.snapshot.request` / `lan.alert` / `lan.error`）实时只读订阅全场机器人状态、舞台四区（`entry-exit` 等）、任务与演出进度、终端名录与告警；本机 5899 通道继续 100% 兼容旧 `MultiDsControl` / `MultiDsStatusMsg`。
- **任意已接入终端一键触发全场急停**：无论主控、导演组、后台、监看还是备机，在 5900 局域网通道发送权威 `lan.estop.trigger`（`scope: "all"`，回执 `lan.estop.ack`）或在本机 5899 发送 `{ "type": "estopAll" }` 即可直通 `DsBackend.estop` 硬停全队，无需选车、无需切换主控、无需二次确认（即使携带 `selectedRobotIgnored`/`selectedTeam`/`team` 亦忽略并全队硬停）。并发或重复急停均幂等锁存并审计留痕，绝不因二次点击复位；即使主控已断联，监看端仍可立即触发全场急停。
- **可选单机停止接口严格隔离**：默认关闭，需显式开启 `--enable-single-stop`；独立命令 `{ "type": "stopRobot", "team": <队号> }` / `clearSingleStop`，必须指定明确且存在的队号，仅失能该机并阻断其被 `enableAll` 误拉起，不影响其余车辆，绝不降级已锁存急停，且默认不对只读监看端开放。
- **急停绝不触发自动续行**：让行自动续行门控（`resumeAfterYield`）在急停期间与清急停后均保持硬阻断，直至主控显式清急停并由人工重新使能成功；`lan.estop.clear` / `clearEstopAll` 必须由主控显式传 `confirmed: true`，且只回 `disabled` 绝不自动使能。

## 协议后端抽象（§10.14 / ADR-0016，2026-09-18 接线）

`src/backend.ts` 定义 `DsBackend` 接口与注册表；`src/main.ts` 只经 `requireBackend(ROBORIO_BACKEND_ID)` 取后端，
不再接触 `LogicalDs`、socket 或包格式。将来 Systemcore 后端以自己的 id 注册，控制 API、宽限期看门狗、局域网中枢与状态广播一律不动。

roboRIO 后端（`RoboRioDsBackend`）不变量：实例在构造期由端点清单一次性建好；
指向不属于本后端的队号的指令，告警并拒绝——绝不懒创建未 `start()` 的实例
（没有 socket 的实例会把每一个包静默丢掉，包括急停）。

## 真机编址（--config，2026-08-29 落地）

默认仍是 sim 拓扑（127.0.0.1 + 端口区分，回归口径不变）。真机部署用 JSON 配置：

```json
{ "robots": [{
    "team": 9999,
    "localAddress": "10.TE.AM.5",
    "robotAddress": "roboRIO-TEAMNO-FRC.local",
    "controlPort": 1110, "robotPort": 1110, "statusPort": 1150
}] }
```

`npm run ds -- --config ds-endpoints.json`。端口省略即取 FRC 默认（控制 1110/状态 1150，见 ds-protocol-2026.md）。`localAddress` 用本机在机器人网的地址（DHCP 所得、`scripts/setup-aliases.sh` 的 `10.TE.AM.5` 别名，或单机台架自动适配的 `0.0.0.0`——多机共用 1110/1150 端口时必须使用不同 `localAddress`，构造期硬校验冲突）。本机 `5899` 主控通道另提供带显式确认的兜底命令 `{ "type": "rebootRio", "team": <队号>, "confirmed": true }`（发送有界 1.5s `Request 0x08` 脉冲且链路断开即清零，严禁局域网/只读调用，绝不自动使能或放开自动续行），供 `restartCode` 无法解除急停闩锁的镜像使用。

## 安全检查单（改动本包必须逐条过，并写入提交说明）

1. 进程被 `kill -9`，机器人在 ~1s 内全部失效？（DS 看门狗路径，不得有任何"优雅保持使能"逻辑）
   —— 2026-08-18 sim 实测：✓（512ms，`npm run probe:ds` 第 3 关）
2. 主控 UI 断连/静默宽限期到，全部 disable？宽限期可调（`≥250ms`）但不可关闭，且监看端心跳绝不刷新主控宽限期？
3. estop 无法被任何自动逻辑或重复按急停复位，只允许主控显式 `clearEstop` / `clearEstopAll({ confirmed: true })` / `lan.estop.clear({ confirmed: true })`，解除后只回 `disabled` 且绝不触发自动续行？
4. 任何重连/热切换优化都不会跳过或延迟心跳周期；传输层对未连机器人与网络抖动超时严格 fail-closed（链路恢复后绝不自动恢复使能）？
5. 任何控制指令会不会懒创建"幽灵" LogicalDs（端点清单外的队号、从未 `start()` → 无 socket → 含急停在内的包被静默丢掉）？
   不得如此：后端按队号路由，未知队号告警并拒绝，实例集合在构造期固定。
6. 局域网中枢强制执行常量时间配对令牌、同网段 CIDR 限制与只读/主控权限分级，同时保证任意已接入终端随时可一键触发全场急停（含主控已断联工况）？
7. 可选单机停止接口（`stopRobot`）与全场急停（`estopAll`）是否严格隔离——默认关闭、必须传合法队号、只影响目标单机且绝不解除或削弱急停闩锁？
