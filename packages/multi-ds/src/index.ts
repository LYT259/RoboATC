/**
 * multi-ds —— 自研 FRC DS 协议多机使能控制模块与局域网多机位中枢（独立进程，ADR-0002 / §10.10 / §10.26）。
 *
 * 结构：
 *  - src/packet.ts     协议包编解码（FRCture 依据，Phase 0 实机验证；estop 置位强制 fail-closed）
 *  - src/backend.ts    DS 协议后端抽象 + 注册表（§10.14；multi-DS 主循环唯一的协议出口）
 *  - src/logical-ds.ts 单个逻辑 DS（心跳/看门狗/三态/抖动 fail-closed）+ RoboRIO-2026 后端适配器
 *  - src/hub-types.ts  局域网多机位中枢消息与状态类型（对齐 @roboatc/show-protocol lan-monitor.ts）
 *  - src/lan-hub.ts    同一以太网交换机下的多机位只读订阅、全终端一键全场急停与单机停止安全隔离
 *  - src/main.ts       进程入口 + localhost:5899 控制 API + 可选 5900 局域网中枢 + 主控宽限期
 *
 * 安全语义（改动必须过 README 安全检查单）：
 *  - 进程停止/崩溃 → 心跳停止 → 全部机器人自动失效（DS 看门狗天然兜底）；
 *  - 主控端断连超过宽限期 → 全部 disable（默认 2s，可调不可关；监看端心跳绝不刷新宽限期）；
 *  - 任意已接入终端一键触发全场急停并直通全队硬停，无需选车或二次确认；
 *  - 可选单机停止与全场急停严格隔离；estop 闩锁只能由主控显式确认解除且绝不触发自动续行。
 *
 * 协议事实唯一来源：docs/protocol/ds-protocol-2026.md（资料红线见 CLAUDE.md）。
 */
export {
  encodeControlPacket,
  decodeStatusPacket,
  CONTROL_ESTOP,
  CONTROL_ENABLED,
  CONTROL_MODE_MASK,
  REQUEST_REBOOT_RIO,
  REQUEST_RESTART_CODE,
  STATUS_ESTOP,
  STATUS_BROWNOUT,
  STATUS_CODE_START,
  STATUS_ENABLED,
  STATUS_MODE_MASK,
  TRACE_ROBOT_CODE,
  TRACE_IS_ROBORIO,
  TRACE_TEST_MODE,
  TRACE_AUTONOMOUS,
  TRACE_TELEOP,
  TRACE_DISABLED,
} from './packet.ts';
export type { ControlPacketInput, StatusPacket } from './packet.ts';
export { LogicalDs, RoboRioDsBackend, createRoboRioBackend, ROBORIO_BACKEND_ID } from './logical-ds.ts';
export type { LogicalDsConfig, DsControlState, DsStatusEvent } from './logical-ds.ts';
export { registerBackend, getBackend, requireBackend, listBackends } from './backend.ts';
export type { DsBackend, DsSnapshot, DsStatusSnapshot } from './backend.ts';
export {
  MultiDsHub,
  normalizeIp,
  parseIpv4,
  parseIpv4Cidr,
  isLanAddressAllowed,
  verifyPairingToken,
  generatePairingToken,
} from './lan-hub.ts';
export {
  LAN_ALERT_CODES,
  LAN_ALERT_SEVERITIES,
  LAN_AUTH_STATES,
  LAN_HEARTBEAT_INTERVAL_MS,
  LAN_HEARTBEAT_TIMEOUT_MS,
  LAN_MONITOR_DEFAULT_PORT,
  LAN_MONITOR_PROTOCOL_VERSION,
  LAN_SHOW_PHASES,
  LAN_TERMINAL_ROLES,
  MULTI_DS_LAN_PORT,
  STAGE_ZONE_KINDS,
  TERMINAL_ROLES,
  getDefaultLanPermissions,
  isLanGlobalEstopTrigger,
  isLanReadonlyRole,
  isLanTerminalRole,
  isReadonlyRole,
  isStageZoneKind,
  isTerminalRole,
  normalizeStageZoneKind,
  validateLanClientMessage,
  validateLanServerMessage,
} from './hub-types.ts';
export type {
  LanAlertCode,
  LanAlertSeverity,
  LanAuthState,
  LanClientMessage,
  LanGlobalEstopAudit,
  LanGlobalEstopState,
  LanGlobalEstopTriggerMessage,
  LanMonitorAlert,
  LanMonitorSnapshot,
  LanRobotSummary,
  LanServerMessage,
  LanShowPhase,
  LanShowProgress,
  LanTerminalIdentity,
  LanTerminalPermissions,
  LanTerminalPresence,
  LanTerminalRole,
  TerminalRole,
  ReadonlyStationRole,
  TerminalPermissions,
  RobotTaskStatus,
  StageZoneKind,
  ShowPhase,
  HubRobotState,
  ShowProgressState,
  ShowProgressUpdate,
  RobotTaskUpdate,
  AlertSeverity,
  HubAlertCode,
  HubAlert,
  PublishAlertInput,
  TerminalSummary,
  EstopAuditEntry,
  HubSafetyState,
  HubSnapshot,
  HubInboundMessage,
  HubCommandErrorCode,
  HubOutboundMessage,
  LanServerOptions,
  MultiDsHubOptions,
} from './hub-types.ts';
