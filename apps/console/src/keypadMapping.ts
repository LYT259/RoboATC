/**
 * keypadMapping —— 物理按键板 / 外接数字小键盘 / 宏键盘快捷键 + WebHID 扩展到
 * `@roboatc/show-protocol` `KeypadDispatchCommand` 的纯函数映射层（§10.26）。
 *
 * 架构与安全不变量：
 *  1. 零 DOM 强依赖：Node 单测与浏览器 UI 共用 100% 同一映射与校验逻辑；
 *  2. 输入框不劫持常规键：在 `<input>` / `<textarea>` / `<select>` / `[contenteditable]`
 *     内屏蔽所有字符、数字小键盘与字母快捷键，但保留专用硬件宏急停键（`F12`）与物理 WebHID 急停报告；
 *  3. 全场急停绝不受单机选中限制：`global_estop` 恒产出 `scope: 'all'`，即使当前选中单机或处于
 *     导演组/后台只读机位也立即触发全队急停，且绝不自动复位；
 *  4. 所有产出的 `KeypadDispatchCommand` 均实时经 `validateKeypadDispatchCommand()` 校验。
 */
import {
  validateKeypadDispatchCommand,
  type ConflictPrediction,
  type DispatchConflictState,
  type KeypadDispatchCommand,
  type KeypadInputSource,
  type LanRobotSummary,
  type RobotId,
  type SwitchTaskKind,
} from '@roboatc/show-protocol';

export const KEYPAD_BINDINGS_STORAGE_KEY = 'roboatc.keypad.bindings.v1';

export const PHYSICAL_KEYPAD_ACTIONS = [
  'select_robot_1',
  'select_robot_2',
  'select_robot_3',
  'select_robot_4',
  'select_robot_5',
  'select_robot_6',
  'priority_a',
  'priority_b',
  'cancel_intake_switch',
  'stop_single_robot',
  'clear_single_stop',
  'global_estop',
] as const;

export type PhysicalKeypadAction = (typeof PHYSICAL_KEYPAD_ACTIONS)[number];

/** 每个动作绑定最多 2 个物理键码（主键：数字小键盘/专用键；副键：标准/宏键盘键） */
export type PhysicalKeypadBindings = Record<PhysicalKeypadAction, string[]>;

/** 默认物理键位映射：兼顾外接 USB 数字小键盘（Numpad*）与宏键盘/标准快捷键 */
export const DEFAULT_KEYPAD_BINDINGS: PhysicalKeypadBindings = {
  select_robot_1: ['Numpad1', 'Digit1'],
  select_robot_2: ['Numpad2', 'Digit2'],
  select_robot_3: ['Numpad3', 'Digit3'],
  select_robot_4: ['Numpad4', 'Digit4'],
  select_robot_5: ['Numpad5', 'Digit5'],
  select_robot_6: ['Numpad6', 'Digit6'],
  priority_a: ['NumpadAdd', 'KeyQ'],
  priority_b: ['NumpadSubtract', 'KeyE'],
  cancel_intake_switch: ['NumpadMultiply', 'KeyX'],
  stop_single_robot: ['NumpadDecimal', 'KeyS'],
  clear_single_stop: ['NumpadDivide', 'KeyR'],
  global_estop: ['F12', 'Numpad0'],
};

/** 不可改绑给非急停动作的系统/安全保留键 */
const RESERVED_NON_ESTOP_CODES = new Set([
  'Space',
  'Escape',
  'Enter',
  'NumpadEnter',
  'Tab',
  'Backspace',
  'Delete',
]);

/** 不产生文本输入、即使焦点在输入框内仍可直接触发全场急停的专用功能键 */
const NON_TEXT_ESTOP_CODES = new Set([
  'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12',
  'F13', 'F14', 'F15', 'F16', 'F17', 'F18', 'F19', 'F20', 'Pause',
]);

export function cloneDefaultBindings(): PhysicalKeypadBindings {
  const out = {} as PhysicalKeypadBindings;
  for (const act of PHYSICAL_KEYPAD_ACTIONS) {
    out[act] = [...DEFAULT_KEYPAD_BINDINGS[act]];
  }
  return out;
}

export function isValidKeyCode(code: unknown): code is string {
  return typeof code === 'string' && /^[A-Za-z][A-Za-z0-9]{0,23}$/.test(code);
}

/** 规范化自定义键位表：损坏 JSON / 缺键 / 重复键时安全回落默认映射 */
export function normalizeKeypadBindings(raw: unknown): PhysicalKeypadBindings {
  const fallback = cloneDefaultBindings();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fallback;
  const obj = raw as Record<string, unknown>;
  const used = new Set<string>();
  const out = {} as PhysicalKeypadBindings;

  for (const act of PHYSICAL_KEYPAD_ACTIONS) {
    const candidate = obj[act];
    const clean: string[] = [];
    if (Array.isArray(candidate)) {
      for (const item of candidate) {
        if (!isValidKeyCode(item)) continue;
        if (act !== 'global_estop' && RESERVED_NON_ESTOP_CODES.has(item)) continue;
        if (used.has(item)) continue;
        clean.push(item);
        used.add(item);
        if (clean.length >= 2) break;
      }
    }
    if (clean.length === 0) {
      for (const def of fallback[act]) {
        if (!used.has(def)) {
          clean.push(def);
          used.add(def);
        }
      }
    }
    out[act] = clean;
  }
  return out;
}

export interface RebindResult {
  ok: boolean;
  bindings: PhysicalKeypadBindings;
  error?: 'invalid_key' | 'reserved_key' | 'duplicate_key';
  conflictAction?: PhysicalKeypadAction;
}

/** 重绑指定动作的主键（保留不冲突的副键，严禁重复键与非法保留键） */
export function rebindKeypadAction(
  current: PhysicalKeypadBindings,
  action: PhysicalKeypadAction,
  newCode: string,
): RebindResult {
  if (!isValidKeyCode(newCode)) {
    return { ok: false, bindings: current, error: 'invalid_key' };
  }
  if (action !== 'global_estop' && RESERVED_NON_ESTOP_CODES.has(newCode)) {
    return { ok: false, bindings: current, error: 'reserved_key' };
  }
  for (const act of PHYSICAL_KEYPAD_ACTIONS) {
    if (act === action) continue;
    if (current[act].includes(newCode)) {
      return {
        ok: false,
        bindings: current,
        error: 'duplicate_key',
        conflictAction: act,
      };
    }
  }
  const next = {} as PhysicalKeypadBindings;
  for (const act of PHYSICAL_KEYPAD_ACTIONS) {
    if (act === action) {
      const rest = current[act].filter((c) => c !== newCode).slice(0, 1);
      next[act] = [newCode, ...rest];
    } else {
      next[act] = [...current[act]];
    }
  }
  return { ok: true, bindings: next };
}

/** 根据 KeyboardEvent.code 查找对应动作 */
export function lookupActionForKeyCode(
  bindings: PhysicalKeypadBindings,
  code: string,
): PhysicalKeypadAction | null {
  for (const act of PHYSICAL_KEYPAD_ACTIONS) {
    if (bindings[act].includes(code)) return act;
  }
  return null;
}

/** 判断键码来源分类：外接数字小键盘/功能宏键归 `macro_pad`，常规主键盘归 `macro_pad` 兼容来源 */
export function inferKeyboardInputSource(code: string): KeypadInputSource {
  if (code.startsWith('Numpad') || code.startsWith('F')) return 'macro_pad';
  return 'macro_pad';
}

export interface EditableTargetLike {
  tagName?: string;
  isContentEditable?: boolean;
  getAttribute?: (name: string) => string | null;
}

/** 检测事件目标是否为可输入控件（输入框/文本域/下拉框/可编辑区） */
export function isEditableInputTarget(target: EditableTargetLike | null | undefined): boolean {
  if (!target) return false;
  const tag = (target.tagName ?? '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable === true) return true;
  const ce = target.getAttribute?.('contenteditable');
  if (ce === '' || ce === 'true' || ce === 'plaintext-only') return true;
  return false;
}

/**
 * 输入框防劫持守卫：
 *  - 目标在输入框内时，拦截一切常规按键（包括 Digit/Numpad/Key*），防止打字或填地址时误触调度；
 *  - 唯独绑定到 `global_estop` 的非文本硬件功能键（如 F12）仍放行，保障紧急急停不失灵。
 */
export function shouldHandlePhysicalKeyEvent(opts: {
  code: string;
  action: PhysicalKeypadAction | null;
  target: EditableTargetLike | null | undefined;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  repeat?: boolean;
}): boolean {
  if (!opts.action || opts.repeat) return false;
  if (opts.metaKey || opts.ctrlKey || opts.altKey) return false;
  if (isEditableInputTarget(opts.target)) {
    return opts.action === 'global_estop' && NON_TEXT_ESTOP_CODES.has(opts.code);
  }
  return true;
}

/**
 * 改键捕获态下的全场急停防吞键守卫（Issue #21）：
 *  - `Space` 永远保留为顶层全场急停，任何改键态下按下均立即退出改键并触发全场急停；
 *  - 正在为非急停动作改键时，按下当前绑定到 `global_estop` 的硬件键（如 F12 / Numpad0），
 *    必须立即退出改键并触发全场急停，绝不允许被改键捕获吞掉。
 */
export function shouldTriggerEstopDuringRebind(
  rebindTarget: PhysicalKeypadAction,
  code: string,
  bindings: PhysicalKeypadBindings,
): boolean {
  if (code === 'Space') return true;
  if (rebindTarget !== 'global_estop' && bindings.global_estop.includes(code)) {
    return true;
  }
  return false;
}

/** 将物理键码格式化为紧凑易读键帽文本 */
export function formatKeyCodeLabel(code: string): string {
  if (code.startsWith('Numpad')) {
    const rest = code.slice('Numpad'.length);
    const map: Record<string, string> = {
      Add: 'Num +',
      Subtract: 'Num -',
      Multiply: 'Num *',
      Divide: 'Num /',
      Decimal: 'Num .',
    };
    return map[rest] ?? `Num ${rest}`;
  }
  if (code.startsWith('Digit')) return code.slice('Digit'.length);
  if (code.startsWith('Key')) return code.slice('Key'.length);
  return code;
}

export interface PhysicalKeypadContext {
  robots: LanRobotSummary[];
  selectedRobot: RobotId;
  conflicts: ConflictPrediction[];
  dispatches: DispatchConflictState[];
  targetTaskKind: SwitchTaskKind;
  readonlyMode: boolean;
  terminalId: string;
  nowMs?: number;
  commandId?: string;
}

export type ResolvedKeypadIntent =
  | { kind: 'select_robot'; robot: RobotId; action: PhysicalKeypadAction; source: KeypadInputSource }
  | { kind: 'dispatch'; command: KeypadDispatchCommand; action: PhysicalKeypadAction }
  | { kind: 'ignored'; reason: string; action: PhysicalKeypadAction };

/** 将物理按键动作与当前雷达上下文翻译为协议校验通过的 `KeypadDispatchCommand` */
export function resolveKeypadActionToCommand(
  action: PhysicalKeypadAction,
  source: KeypadInputSource,
  ctx: PhysicalKeypadContext,
): ResolvedKeypadIntent {
  const issuedAtMs = ctx.nowMs ?? Date.now();
  const commandId = ctx.commandId ?? `phy-${action}-${issuedAtMs}`;

  // 1) 全场急停：最高优先级，无视 readonlyMode，无视当前选中的单机（scope 恒为 'all'）
  if (action === 'global_estop') {
    const cmd: KeypadDispatchCommand = {
      kind: 'global_estop',
      commandId,
      scope: 'all',
      selectedRobotIgnored: ctx.selectedRobot,
      reason: `physical_${source}_global_estop`,
      source,
      issuedAtMs,
      operatorTerminalId: ctx.terminalId,
    };
    const errs = validateKeypadDispatchCommand(cmd);
    if (errs.length > 0) {
      return { kind: 'ignored', reason: errs[0]!, action };
    }
    return { kind: 'dispatch', command: cmd, action };
  }

  // 2) 非急停动作一律受主控权限门控（导演组/后台只读机位不可发调度/单停）
  if (ctx.readonlyMode) {
    return { kind: 'ignored', reason: 'readonly_role', action };
  }

  // 3) 选机快捷键（select_robot_1 .. select_robot_6）
  if (action.startsWith('select_robot_')) {
    const slot = Number(action.slice('select_robot_'.length)) - 1;
    const target = ctx.robots[slot];
    if (!target) {
      return { kind: 'ignored', reason: 'robot_slot_empty', action };
    }
    return { kind: 'select_robot', robot: target.robot, action, source };
  }

  // 4) 冲突先行指定（选第一条待裁决冲突的 A 或 B 车）
  if (action === 'priority_a' || action === 'priority_b') {
    const dispById = new Map(ctx.dispatches.map((d) => [d.conflictId, d]));
    const pending = ctx.conflicts.find((c) => {
      const st = dispById.get(c.conflictId);
      if (!st) return true;
      return !st.abortedByEstop && st.phase !== 'estop_aborted' && st.priorityRobot === null;
    });
    if (!pending) {
      return { kind: 'ignored', reason: 'no_pending_conflict', action };
    }
    const priIdx = action === 'priority_a' ? 0 : 1;
    const yldIdx = priIdx === 0 ? 1 : 0;
    const cmd: KeypadDispatchCommand = {
      kind: 'assign_priority',
      commandId,
      conflictId: pending.conflictId,
      priorityRobot: pending.robots[priIdx],
      yieldingRobot: pending.robots[yldIdx],
      source,
      issuedAtMs,
      operatorTerminalId: ctx.terminalId,
    };
    const errs = validateKeypadDispatchCommand(cmd);
    if (errs.length > 0) return { kind: 'ignored', reason: errs[0]!, action };
    return { kind: 'dispatch', command: cmd, action };
  }

  // 以下动作作用于当前选中单机
  const selected = ctx.robots.find((r) => r.robot === ctx.selectedRobot) ?? ctx.robots[0];
  if (!selected) {
    return { kind: 'ignored', reason: 'no_selected_robot', action };
  }

  if (action === 'cancel_intake_switch') {
    const cmd: KeypadDispatchCommand = {
      kind: 'switch_task',
      commandId,
      robot: selected.robot,
      stopIntake: true,
      nextTaskId: `${ctx.targetTaskKind}-${issuedAtMs}`,
      nextTaskKind: ctx.targetTaskKind,
      reason: `physical_${source}_cancel_intake`,
      source,
      issuedAtMs,
      operatorTerminalId: ctx.terminalId,
    };
    const errs = validateKeypadDispatchCommand(cmd);
    if (errs.length > 0) return { kind: 'ignored', reason: errs[0]!, action };
    return { kind: 'dispatch', command: cmd, action };
  }

  if (action === 'stop_single_robot') {
    const cmd: KeypadDispatchCommand = {
      kind: 'stop_single_robot',
      commandId,
      robot: selected.robot,
      scope: 'single',
      reason: `physical_${source}_single_stop`,
      source,
      issuedAtMs,
      operatorTerminalId: ctx.terminalId,
    };
    const errs = validateKeypadDispatchCommand(cmd);
    if (errs.length > 0) return { kind: 'ignored', reason: errs[0]!, action };
    return { kind: 'dispatch', command: cmd, action };
  }

  if (action === 'clear_single_stop') {
    const cmd: KeypadDispatchCommand = {
      kind: 'clear_single_stop',
      commandId,
      robot: selected.robot,
      scope: 'single',
      confirmed: true,
      source,
      issuedAtMs,
      operatorTerminalId: ctx.terminalId,
    };
    const errs = validateKeypadDispatchCommand(cmd);
    if (errs.length > 0) return { kind: 'ignored', reason: errs[0]!, action };
    return { kind: 'dispatch', command: cmd, action };
  }

  return { kind: 'ignored', reason: 'unknown_action', action };
}

/* ============================================================
 * WebHID 兼容扩展口（支持自定义 USB HID 宏按键板 / QMK / Stream Deck HID 桥）
 * ============================================================ */

export interface WebHidKeypadProfile {
  name: string;
  /** 报告中承载按键编号的字节偏移（默认 0；某些 HID 键盘/宏板将键码放在 byte[1] 或 byte[2]） */
  keyCodeByteIndex: number;
  /** 原始按键字节 → RoboATC 物理按键动作映射 */
  keyCodeMap: Record<number, PhysicalKeypadAction>;
}

/** 默认 WebHID 按键报告协议表（0x00 = 释放无动作；0xFF / 0xEE = 硬件全场急停） */
export const DEFAULT_WEBHID_PROFILE: WebHidKeypadProfile = {
  name: 'RoboATC-HID-v1',
  keyCodeByteIndex: 0,
  keyCodeMap: {
    0x01: 'select_robot_1',
    0x02: 'select_robot_2',
    0x03: 'select_robot_3',
    0x04: 'select_robot_4',
    0x05: 'select_robot_5',
    0x06: 'select_robot_6',
    0x11: 'priority_a',
    0x12: 'priority_b',
    0x21: 'cancel_intake_switch',
    0x31: 'stop_single_robot',
    0x32: 'clear_single_stop',
    0xee: 'global_estop',
    0xff: 'global_estop',
  },
};

/** 解析原始 WebHID InputReport 数据为物理动作（0x00 或未知键码返回 null，绝不抛异常） */
export function parseWebHidKeypadReport(
  report: DataView | Uint8Array,
  profile: WebHidKeypadProfile = DEFAULT_WEBHID_PROFILE,
): PhysicalKeypadAction | null {
  const bytes =
    report instanceof Uint8Array
      ? report
      : new Uint8Array(report.buffer, report.byteOffset, report.byteLength);
  if (bytes.length === 0) return null;
  const idx = profile.keyCodeByteIndex;
  if (idx < 0 || idx >= bytes.length) return null;
  const code = bytes[idx]!;
  if (code === 0x00) return null;
  return profile.keyCodeMap[code] ?? null;
}

/** 探测运行环境是否支持浏览器 WebHID API（WKWebView / Firefox / 无头测试安全返回 false） */
export function isWebHidSupported(nav: unknown): boolean {
  if (!nav || typeof nav !== 'object') return false;
  const hid = (nav as { hid?: unknown }).hid;
  return (
    typeof hid === 'object' &&
    hid !== null &&
    typeof (hid as { requestDevice?: unknown }).requestDevice === 'function'
  );
}
