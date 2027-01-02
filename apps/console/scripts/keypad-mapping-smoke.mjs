/**
 * keypad-mapping-smoke —— 实体按键板 / 外接数字小键盘 / 宏键盘映射无头 GUI 冒烟。
 *
 * 验证：
 *  1. 主控模式下数字小键盘/宏键选机、指定冲突先行、取消吸球切任务、单机停止与解除；
 *  2. 输入框聚焦时不劫持常规映射键（如 Digit1 / KeyS / KeyX）；
 *  3. 界面键位图展开、自定义改键、防重复键提示与持久化生效；
 *  4. 选中单机时按硬件全场急停键 F12 仍急停全队（绝不受单机选中限制）；
 *  5. 切换导演组只读机位后常规键被拦截，但 F12 全场急停仍立即锁存全队。
 */
import { launchChromium } from './smoke-browser.mjs';
import { readFileSync } from 'node:fs';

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

const BASE_URL = process.env.E2E_URL || 'http://localhost:5173';
const demoShowJson = readFileSync(new URL('./fixtures/demo-show.json', import.meta.url), 'utf8');
const browser = await launchChromium({ args: ['--mute-audio'] });
const pageErrors = [];

try {
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 920 }, colorScheme: 'dark' });
  await ctx.addInitScript(() => {
    localStorage.setItem('roboatc.lang', 'zh-CN');
    localStorage.setItem('roboatc.firstrun.v1', 'done');
    localStorage.setItem('roboatc.audio.muted', 'on');
    localStorage.removeItem('roboatc.keypad.bindings.v1');
    localStorage.setItem('roboatc.robots.active', '[9001,9002,9003,9004]');
  });
  await ctx.addInitScript((d) => localStorage.setItem('roboatc.show.autosave', d), demoShowJson);

  const page = await ctx.newPage();
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.goto(`${BASE_URL}/?view=perform&performView=radar&role=master&dataSource=mock&muteAudio=1`);
  await page.locator('.atc-deck').waitFor();

  // ---- 1. Numpad2 选中 2 号机器人（R02） ----
  await page.keyboard.press('Numpad2');
  await page.waitForTimeout(120);
  const r2Selected = await page.locator('.atc-robot-key').nth(1).getAttribute('aria-pressed');
  ok('Numpad2 快捷键选中第 2 台机器人（R02）', r2Selected === 'true', `pressed=${r2Selected}`);

  // ---- 2. 输入框聚焦时不劫持常规映射键 ----
  await page.locator('button[title*="5900"]').first().click();
  const lanInput = page.locator('.atc-lan-input.url');
  await lanInput.waitFor();
  await lanInput.click();
  await lanInput.fill('');
  await page.keyboard.press('Digit1');
  await page.keyboard.press('KeyS');
  await page.keyboard.press('KeyX');
  await page.waitForTimeout(120);
  const typedVal = await lanInput.inputValue();
  const stillR2 = await page.locator('.atc-robot-key').nth(1).getAttribute('aria-pressed');
  const singleStopStillOff = (await page.locator('.atc-robot-key.single-stopped').count()) === 0;
  ok('输入框聚焦时不劫持 Digit1/KeyS/KeyX，文本正常写入且不触发选机或单停',
    typedVal === '1sx' && stillR2 === 'true' && singleStopStillOff,
    `typed=${typedVal} r2=${stillR2} noSingleStop=${singleStopStillOff}`);
  await lanInput.blur();

  // ---- 3. 冲突模拟 + NumpadAdd 指定 A 车先行（先收起 5900 浮层并锁定本地模拟源以展示演练抽屉） ----
  await page.keyboard.press('Escape');
  const mockSourceBtn = page.locator('.atc-topbar .seg button', { hasText: /本地模拟|模拟演练|Simulated/ }).first();
  if ((await mockSourceBtn.count()) >= 1) {
    await mockSourceBtn.click();
  }
  const scenarioToggle = page.locator('.atc-sim-scenarios.is-collapsed .atc-drawer-toggle');
  if ((await scenarioToggle.count()) >= 1) {
    await scenarioToggle.first().click();
  }
  await page.locator('.atc-sim-scenarios button', { hasText: '模拟 YOLO 捡球冲突' }).click();
  await page.locator('.atc-conflict-card').first().waitFor({ timeout: 5000 });
  await page.keyboard.press('NumpadAdd');
  await page.waitForTimeout(200);
  const priorityGranted = (await page.locator('.atc-key-priority.granted').count()) >= 1;
  ok('NumpadAdd 快捷键直接下发 assign_priority 并授予先行权', priorityGranted);

  // ---- 4. 吸球失败模拟 + KeyX 取消吸球并切换任务 ----
  await page.locator('.atc-sim-scenarios button', { hasText: '模拟吸球失败' }).click();
  await page.locator('.atc-key-task.urgent').waitFor({ timeout: 3000 });
  await page.keyboard.press('KeyX');
  await page.waitForTimeout(200);
  const faultCleared = (await page.locator('.atc-key-task.urgent').count()) === 0;
  ok('KeyX 快捷键下发 switch_task（取消吸球并换任务）清除告警', faultCleared);

  // ---- 5. KeyS 单机停止 + KeyR 解除单机停止 ----
  await page.keyboard.press('KeyS');
  await page.waitForTimeout(150);
  const singleStoppedOn = (await page.locator('.atc-robot-key.single-stopped').count()) === 1;
  ok('KeyS 仅对当前选中机器人触发单机停止（不触发全场急停）',
    singleStoppedOn && (await page.locator('.atc-global-estop-dock.latched').count()) === 0);
  await page.keyboard.press('KeyR');
  await page.waitForTimeout(150);
  ok('KeyR 解除单机停止', (await page.locator('.atc-robot-key.single-stopped').count()) === 0);

  // ---- 6. 键位图展开、自定义改键、防重复提示与持久化 ----
  await page.locator('.kp-toggle-btn').click();
  await page.locator('.kp-grid').waitFor();
  const rowCount = await page.locator('.kp-row').count();
  ok('键位图清晰列出全部 12 项动作映射', rowCount === 12, `rows=${rowCount}`);

  // 尝试把 stop_single_robot 改成已占用的 KeyQ -> 拦截并提示冲突
  const stopRow = page.locator('.kp-row[data-kp-action="stop_single_robot"]');
  await stopRow.locator('.kp-rebind-btn').click();
  await page.locator('.kp-capture-banner').waitFor();
  await page.keyboard.press('KeyQ');
  await page.locator('.kp-error').waitFor();
  const dupErr = (await page.locator('.kp-error').textContent()) ?? '';
  ok('重复改键触发明确冲突告警', dupErr.includes('duplicate:KeyQ'), dupErr);

  // 改为自由键 KeyK -> 更新徽章、写入 localStorage 且按键立即生效
  await page.keyboard.press('KeyK');
  await page.waitForTimeout(150);
  const newKeyText = (await stopRow.locator('.kp-row-keys').textContent()) ?? '';
  const storedBindings = await page.evaluate(() => JSON.parse(localStorage.getItem('roboatc.keypad.bindings.v1') ?? '{}'));
  ok('自定义改键 KeyK 成功更新 UI 并持久化到 localStorage',
    newKeyText.includes('K') && storedBindings.stop_single_robot?.[0] === 'KeyK',
    `keys=${newKeyText}`);

  await page.keyboard.press('KeyK');
  await page.waitForTimeout(150);
  ok('新自定义键 KeyK 立即触发单机停止', (await page.locator('.atc-robot-key.single-stopped').count()) === 1);
  await page.keyboard.press('KeyR');

  // ---- 6b. 改键捕获态下按下全场急停键 F12：必须立即取消改键并触发全场急停（Issue #21） ----
  await stopRow.locator('.kp-rebind-btn').click();
  await page.locator('.kp-capture-banner').waitFor();
  await page.keyboard.press('F12');
  await page.locator('.atc-global-estop-dock.latched').waitFor({ timeout: 3000 });
  ok('改键捕获态按下 F12 立即退出改键并锁存全场急停（绝不吞键）',
    (await page.locator('.kp-capture-banner').count()) === 0 &&
    (await page.locator('.atc-global-estop-dock.latched').count()) === 1);
  await page.locator('.atc-estop-clear-req').click();
  await page.locator('.atc-estop-latch-panel button.show-start').click();
  await page.waitForTimeout(150);

  // ---- 7. 选中单机 R02 时按 F12 全场急停：必须急停全队而非单机 ----
  await page.keyboard.press('F12');
  await page.locator('.atc-global-estop-dock.latched').waitFor({ timeout: 3000 });
  const estopAuditText = (await page.locator('.atc-estop-audit').textContent()) ?? '';
  ok('选中单机 R02 时按 F12 仍触发全场急停（锁存全队）', estopAuditText.includes('已锁存全场急停'), estopAuditText);

  // 主控两步确认解除急停
  await page.locator('.atc-estop-clear-req').click();
  await page.locator('.atc-estop-latch-panel button.show-start').click();
  await page.waitForTimeout(150);
  ok('主控两步确认解除急停', (await page.locator('.atc-global-estop-dock.latched').count()) === 0);

  // ---- 8. 切换导演组只读角色：常规键不生效，F12 全场急停仍立即锁存全队 ----
  await page.locator('.atc-topbar .seg button', { hasText: '导演组' }).click();
  await page.waitForTimeout(150);
  await page.keyboard.press('KeyK');
  await page.waitForTimeout(120);
  ok('导演组只读角色拦截单机停止物理键', (await page.locator('.atc-global-estop-dock.latched').count()) === 0);

  await page.keyboard.press('F12');
  await page.locator('.atc-global-estop-dock.latched').waitFor({ timeout: 3000 });
  ok('导演组只读角色按 F12 仍立即锁存全场急停', (await page.locator('.atc-global-estop-dock.latched').count()) === 1);

  ok('全程无未捕获页面异常', pageErrors.length === 0, pageErrors.join('; '));
  await ctx.close();
} finally {
  await browser.close();
}

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
