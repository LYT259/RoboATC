/**
 * keypad-check —— 实体按键板 / 外接数字小键盘 / 宏键盘 + WebHID 映射层单元测试。
 * 经 esbuild 打包后在 Node 运行，接入 `scripts/regression.mjs` 单元门禁。
 */
import { validateKeypadDispatchCommand } from '@roboatc/show-protocol';
import {
  DEFAULT_KEYPAD_BINDINGS,
  DEFAULT_WEBHID_PROFILE,
  PHYSICAL_KEYPAD_ACTIONS,
  formatKeyCodeLabel,
  isEditableInputTarget,
  isWebHidSupported,
  lookupActionForKeyCode,
  normalizeKeypadBindings,
  parseWebHidKeypadReport,
  rebindKeypadAction,
  resolveKeypadActionToCommand,
  shouldHandlePhysicalKeyEvent,
  shouldTriggerEstopDuringRebind,
} from '../src/keypadMapping.ts';
import { isLanHeartbeatTimedOut } from '../src/useLanMonitor.ts';

let pass = 0;
let fail = 0;
const ok = (name, cond, detail = '') => {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`);
  }
};

// 1. 默认键位表零重复、覆盖全部 12 项动作
const seen = new Set();
let dup = false;
for (const act of PHYSICAL_KEYPAD_ACTIONS) {
  for (const code of DEFAULT_KEYPAD_BINDINGS[act]) {
    if (seen.has(code)) dup = true;
    seen.add(code);
  }
}
ok('默认物理键位覆盖全部 12 项动作且零键码冲突', !dup && seen.size === 24, `keys=${seen.size}`);
ok('NumpadAdd 映射到 priority_a，F12/Numpad0 映射到 global_estop',
  lookupActionForKeyCode(DEFAULT_KEYPAD_BINDINGS, 'NumpadAdd') === 'priority_a' &&
  lookupActionForKeyCode(DEFAULT_KEYPAD_BINDINGS, 'F12') === 'global_estop' &&
  lookupActionForKeyCode(DEFAULT_KEYPAD_BINDINGS, 'Numpad0') === 'global_estop');

// 2. 输入框防劫持守卫
const inputEl = { tagName: 'INPUT' };
const textAreaEl = { tagName: 'TEXTAREA' };
const selectEl = { tagName: 'SELECT' };
const contentEditableEl = { tagName: 'DIV', isContentEditable: true };
const divEl = { tagName: 'DIV', isContentEditable: false };
ok('isEditableInputTarget 精确识别 INPUT/TEXTAREA/SELECT/contentEditable',
  isEditableInputTarget(inputEl) &&
  isEditableInputTarget(textAreaEl) &&
  isEditableInputTarget(selectEl) &&
  isEditableInputTarget(contentEditableEl) &&
  !isEditableInputTarget(divEl));

ok('输入框内禁止劫持常规数字/字母快捷键（含 Numpad0/Digit1/KeyS）',
  !shouldHandlePhysicalKeyEvent({ code: 'Digit1', action: 'select_robot_1', target: inputEl }) &&
  !shouldHandlePhysicalKeyEvent({ code: 'KeyS', action: 'stop_single_robot', target: textAreaEl }) &&
  !shouldHandlePhysicalKeyEvent({ code: 'Numpad0', action: 'global_estop', target: inputEl }));

ok('输入框内仍放行专用非文本硬件急停键 F12，普通区域放行全部映射键',
  shouldHandlePhysicalKeyEvent({ code: 'F12', action: 'global_estop', target: inputEl }) &&
  shouldHandlePhysicalKeyEvent({ code: 'NumpadAdd', action: 'priority_a', target: divEl }) &&
  !shouldHandlePhysicalKeyEvent({ code: 'KeyS', action: 'stop_single_robot', target: divEl, ctrlKey: true }) &&
  !shouldHandlePhysicalKeyEvent({ code: 'KeyS', action: 'stop_single_robot', target: divEl, repeat: true }));

// 3. 统一转换为通过协议校验的 KeypadDispatchCommand
const baseCtx = {
  robots: [
    { robot: 9001, name: 'R01' },
    { robot: 9002, name: 'R02' },
    { robot: 9003, name: 'R03' },
  ],
  selectedRobot: 9002,
  conflicts: [
    {
      conflictId: 'c-9001-9002',
      robots: [9001, 9002],
      etaS: 1.5,
      severity: 'critical',
      conflictPoint: { xM: 0, yM: 0 },
      distanceM: 0.4,
      detectedAtMs: 1000,
    },
  ],
  dispatches: [
    {
      conflictId: 'c-9001-9002',
      robots: [9001, 9002],
      phase: 'waiting_both_stopped',
      priorityRobot: null,
      yieldingRobot: null,
      conflictCleared: false,
      decidedByCommandId: null,
      abortedByEstop: false,
      updatedAtMs: 1000,
    },
  ],
  targetTaskKind: 'alternate_show',
  readonlyMode: false,
  terminalId: 'master-1',
  nowMs: 12345,
};

const priA = resolveKeypadActionToCommand('priority_a', 'macro_pad', baseCtx);
ok('priority_a 产出合法 assign_priority 协议报文（9001 先行，9002 让行）',
  priA.kind === 'dispatch' &&
  priA.command.kind === 'assign_priority' &&
  priA.command.priorityRobot === 9001 &&
  priA.command.yieldingRobot === 9002 &&
  validateKeypadDispatchCommand(priA.command).length === 0);

const sw = resolveKeypadActionToCommand('cancel_intake_switch', 'macro_pad', baseCtx);
ok('cancel_intake_switch 产出合法 switch_task（stopIntake=true，目标 R02）',
  sw.kind === 'dispatch' &&
  sw.command.kind === 'switch_task' &&
  sw.command.robot === 9002 &&
  sw.command.stopIntake === true &&
  sw.command.nextTaskKind === 'alternate_show' &&
  validateKeypadDispatchCommand(sw.command).length === 0);

const singleStop = resolveKeypadActionToCommand('stop_single_robot', 'macro_pad', baseCtx);
ok('stop_single_robot 产出 scope=single 合法报文',
  singleStop.kind === 'dispatch' &&
  singleStop.command.kind === 'stop_single_robot' &&
  singleStop.command.scope === 'single' &&
  singleStop.command.robot === 9002 &&
  validateKeypadDispatchCommand(singleStop.command).length === 0);

const clearSingle = resolveKeypadActionToCommand('clear_single_stop', 'macro_pad', baseCtx);
ok('clear_single_stop 产出 scope=single 且 confirmed=true 合法报文',
  clearSingle.kind === 'dispatch' &&
  clearSingle.command.kind === 'clear_single_stop' &&
  clearSingle.command.scope === 'single' &&
  clearSingle.command.confirmed === true &&
  validateKeypadDispatchCommand(clearSingle.command).length === 0);

// 4. 全场急停绝不受单机选中或只读机位限制
const estopReadonly = resolveKeypadActionToCommand('global_estop', 'usb_hid', {
  ...baseCtx,
  selectedRobot: 9002,
  readonlyMode: true,
  terminalId: 'director-1',
});
ok('global_estop 在选中 R02 且只读角色下仍产出 scope=all 合法急停报文',
  estopReadonly.kind === 'dispatch' &&
  estopReadonly.command.kind === 'global_estop' &&
  estopReadonly.command.scope === 'all' &&
  estopReadonly.command.selectedRobotIgnored === 9002 &&
  validateKeypadDispatchCommand(estopReadonly.command).length === 0);

const readonlyBlocked = resolveKeypadActionToCommand('priority_a', 'macro_pad', {
  ...baseCtx,
  readonlyMode: true,
});
const readonlyStopBlocked = resolveKeypadActionToCommand('stop_single_robot', 'macro_pad', {
  ...baseCtx,
  readonlyMode: true,
});
ok('只读机位拦截非急停物理按键（priority_a / stop_single_robot）',
  readonlyBlocked.kind === 'ignored' && readonlyBlocked.reason === 'readonly_role' &&
  readonlyStopBlocked.kind === 'ignored' && readonlyStopBlocked.reason === 'readonly_role');

// 5. 自定义改键校验与损坏 JSON 恢复
const rebOk = rebindKeypadAction(DEFAULT_KEYPAD_BINDINGS, 'stop_single_robot', 'KeyK');
ok('自定义改键支持自由键 KeyK 并置为主键', rebOk.ok && rebOk.bindings.stop_single_robot[0] === 'KeyK');

const rebDup = rebindKeypadAction(DEFAULT_KEYPAD_BINDINGS, 'stop_single_robot', 'KeyQ');
ok('自定义改键拦截与其他动作重复的键码', !rebDup.ok && rebDup.error === 'duplicate_key' && rebDup.conflictAction === 'priority_a');

const rebRes = rebindKeypadAction(DEFAULT_KEYPAD_BINDINGS, 'priority_a', 'Space');
ok('非急停动作拒绝绑定系统安全保留键 Space', !rebRes.ok && rebRes.error === 'reserved_key');

const recovered = normalizeKeypadBindings({ stop_single_robot: ['Space', 123], priority_a: 'broken' });
ok('损坏持久化数据安全回退默认有效键位',
  recovered.stop_single_robot[0] === 'NumpadDecimal' && recovered.priority_a[0] === 'NumpadAdd');

// 6. WebHID 报告解析与能力探测
ok('WebHID 报告正确解析 0x02/0x11/0x21/0x31/0xFF 并忽略释放帧 0x00',
  parseWebHidKeypadReport(new Uint8Array([0x02]), DEFAULT_WEBHID_PROFILE) === 'select_robot_2' &&
  parseWebHidKeypadReport(new Uint8Array([0x11]), DEFAULT_WEBHID_PROFILE) === 'priority_a' &&
  parseWebHidKeypadReport(new Uint8Array([0x21]), DEFAULT_WEBHID_PROFILE) === 'cancel_intake_switch' &&
  parseWebHidKeypadReport(new Uint8Array([0x31]), DEFAULT_WEBHID_PROFILE) === 'stop_single_robot' &&
  parseWebHidKeypadReport(new Uint8Array([0xff]), DEFAULT_WEBHID_PROFILE) === 'global_estop' &&
  parseWebHidKeypadReport(new Uint8Array([0x00]), DEFAULT_WEBHID_PROFILE) === null &&
  parseWebHidKeypadReport(new Uint8Array([]), DEFAULT_WEBHID_PROFILE) === null);

ok('WebHID 环境探测与键帽格式化输出清晰可读',
  !isWebHidSupported({}) &&
  isWebHidSupported({ hid: { requestDevice: () => Promise.resolve([]) } }) &&
  formatKeyCodeLabel('NumpadAdd') === 'Num +' &&
  formatKeyCodeLabel('KeyK') === 'K');

// 7. Issue #21 & #22 安全守卫回归
ok('改键捕获态按下当前全场急停键（F12/Numpad0）或 Space 立即放行急停绝不吞键（Issue #21）',
  shouldTriggerEstopDuringRebind('stop_single_robot', 'F12', DEFAULT_KEYPAD_BINDINGS) &&
  shouldTriggerEstopDuringRebind('stop_single_robot', 'Numpad0', DEFAULT_KEYPAD_BINDINGS) &&
  shouldTriggerEstopDuringRebind('priority_a', 'Space', DEFAULT_KEYPAD_BINDINGS) &&
  shouldTriggerEstopDuringRebind('global_estop', 'Space', DEFAULT_KEYPAD_BINDINGS) &&
  !shouldTriggerEstopDuringRebind('stop_single_robot', 'KeyK', DEFAULT_KEYPAD_BINDINGS) &&
  !shouldTriggerEstopDuringRebind('global_estop', 'F11', DEFAULT_KEYPAD_BINDINGS));

ok('5900 局域网客户端心跳超时守卫精确判定静默断联（Issue #22）',
  !isLanHeartbeatTimedOut(1000, 2400, 1500) &&
  !isLanHeartbeatTimedOut(1000, 2500, 1500) &&
  isLanHeartbeatTimedOut(1000, 2501, 1500) &&
  !isLanHeartbeatTimedOut(Number.NaN, 5000, 1500));

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
