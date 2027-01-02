/**
 * runtime —— 会话级跨页常驻运行时服务层统一出口（P0-1）。
 *
 * 将原本绑定在局部页面组件中的 4 项会话级能力上提至全局外部存储（`useSyncExternalStore`）：
 *  - `oscService`       ：OSC 1.0 时间码/QLab 桥接与急停锁存（切出 checks 不断流）；
 *  - `keypadService`    ：物理按键板 / 宏键盘 + WebHID 急停监听（切出 radar / 切页不断连）；
 *  - `managedSimBridge` ：托管模拟 `pollOrStep` 与 5 节点 `componentPoses` 推送（切至 3D 不断帧）；
 *  - `hotReloadStore`   ：路径热重载 `FileSystemFileHandle` 句柄、待应用队列与回滚栈（切页不清空）。
 *
 * 所有重协议/状态机实现均在各服务内经动态 `import()` 懒加载，保证顶层接入不膨胀入口主包（`<750 kB`）。
 */
export {
  OscRuntimeService,
  createOscService,
  getOscService,
  resetOscServiceForTest,
  useOscServiceSnapshot,
  type OscBridgeStatus,
  type OscMonitorEntry,
  type OscServiceOptions,
  type OscServiceSnapshot,
  type OscServiceStats,
  type OscServiceTickInput,
  type OscWebSocketLike,
} from './oscService';

export {
  KeypadRuntimeService,
  createKeypadService,
  getKeypadService,
  resetKeypadServiceForTest,
  useKeypadServiceSnapshot,
  type KeypadDispatchSink,
  type KeypadFeedback,
  type KeypadServiceOptions,
  type KeypadServiceSnapshot,
  type WebHidApiLike,
  type WebHidDeviceLike,
} from './keypadService';

export {
  ManagedSimRuntimeBridge,
  createManagedSimBridge,
  getManagedSimBridge,
  resetManagedSimBridgeForTest,
  useManagedSimBridgeSnapshot,
  type ManagedSimBridgeGates,
  type ManagedSimBridgeOptions,
  type ManagedSimBridgeSinks,
  type ManagedSimBridgeSnapshot,
} from './managedSimBridge';

export {
  HotReloadRuntimeStore,
  createHotReloadStore,
  getHotReloadStore,
  resetHotReloadStoreForTest,
  useHotReloadStoreSnapshot,
  type HotReloadStoreContextPatch,
  type HotReloadStoreOptions,
  type HotReloadStoreSnapshot,
} from './hotReloadStore';

import { getOscService, resetOscServiceForTest } from './oscService';
import { getKeypadService, resetKeypadServiceForTest } from './keypadService';
import { getManagedSimBridge, resetManagedSimBridgeForTest } from './managedSimBridge';
import { getHotReloadStore, resetHotReloadStoreForTest } from './hotReloadStore';

export interface RuntimeBadgesSummary {
  oscBridgeStatus: 'offline' | 'connecting' | 'connected';
  oscEstopLatched: boolean;
  keypadWebHidStatus: 'unsupported' | 'disconnected' | 'connected';
  keypadDeviceName: string | null;
  managedSimRunning: boolean;
  managedSimEstopLatched: boolean;
  hotReloadWatchCount: number;
  hotReloadPendingCount: number;
}

/** 聚合全局运行时徽章摘要（供 Wave 2 演控顶栏/状态条展示，不触发任何懒加载） */
export function getRuntimeBadgesSummary(): RuntimeBadgesSummary {
  const osc = getOscService().getSnapshot();
  const kp = getKeypadService().getSnapshot();
  const sim = getManagedSimBridge().getSnapshot();
  const hr = getHotReloadStore().getSnapshot();
  return {
    oscBridgeStatus: osc.bridgeStatus,
    oscEstopLatched: osc.estopLatched,
    keypadWebHidStatus: kp.webHidStatus,
    keypadDeviceName: kp.webHidDeviceName,
    managedSimRunning: sim.running,
    managedSimEstopLatched: sim.estopLatched,
    hotReloadWatchCount: hr.watchCount,
    hotReloadPendingCount: hr.pendingCount,
  };
}

/** 测试收尾用：清空全部会话级单例并释放定时器/套接字/WebHID 句柄 */
export async function resetAllRuntimeServicesForTest(): Promise<void> {
  resetOscServiceForTest();
  await resetKeypadServiceForTest();
  await resetManagedSimBridgeForTest();
  resetHotReloadStoreForTest();
}
