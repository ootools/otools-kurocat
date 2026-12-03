/**
 * 3D 宠物窗口：用上游真实的 catEngine3d 渲染，OTools native 提供输入状态。
 */
import {
  applyTheme, call, currentPet, hostInvoke, onThemeChange, openPet, windowControl,
} from './bridge.js';
import { installPet3D } from './pet3d-engine.js';

// 多猫模式：URL ?cat=<id> 决定本窗口渲染谁；不带 cat 的历史窗口跟随全局 activeCat。
const PET = currentPet();

const canvas = document.getElementById('cat3d');
const menu = document.getElementById('pet-menu');
const tip = document.getElementById('tip');

let driver = null;
let state = { cat: null, settings: {}, privacy: false };
let inputSeq = 0;
let actionSeq = 0;
let pressed = new Set();
let drag = null;
let hookEnsured = false;
let ready = false;
let handingOffToSprite = false;
let treatSqueezing = false;

function resize() {
  const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
  canvas.width = 420 * dpr;
  canvas.height = 460 * dpr;
  canvas.style.width = '420px';
  canvas.style.height = '460px';
  if (driver) driver.resize();
}

function showTip(text, duration = 4000) {
  tip.textContent = text;
  tip.style.opacity = '1';
  if (duration > 0) setTimeout(() => { tip.style.opacity = '0'; }, duration);
}

async function refreshState() {
  try {
    const next = await call('kuro_state');
    const settings = next.cats?.settings || {};
    const chosen = PET.catId
      ? (next.cats?.cats || []).find((cat) => cat.id === PET.catId) || next.activeCat
      : next.activeCat;
    state = {
      cat: chosen,
      settings,
      privacy: !!next.hook?.privacy,
    };
    canvas.style.opacity = String(settings.opacity ?? 1);
    windowControl('set_ignore_cursor_events', { value: !!settings.clickThrough }).catch(() => {});
    windowControl('set_always_on_top', { value: settings.alwaysOnTop !== false }).catch(() => {});
    // 大肥鱼在上游没有 3D 版本，由 Panel 直接开独立 2D 引擎窗；
    // 这里只做兜底：万一被误开进 3D 窗，转去上游完整 2D 引擎窗口。
    if (state.cat?.id === 'builtin-dafeiyu') {
      if (!handingOffToSprite) {
        handingOffToSprite = true;
        await call('kuro_window_close', { title: PET.title });
        await openPet('sprite', PET.catId);
      }
      return;
    }
    if (driver) {
      driver.applySettings(settings);
      driver.setCat(state.cat, false);
      driver.privacy(state.privacy);
    }
    if (!hookEnsured) {
      hookEnsured = true;
      call('kuro_hook_install')
        .then(() => call('kuro_hook_pause', { paused: settings.captureInput === false }))
        .catch(() => { hookEnsured = false; });
    }
    if (!ready) {
      ready = true;
      showTip('拖动移动 · 点头摸摸 · 右键菜单');
    }
  } catch (error) {
    showTip(`原生后端未就绪：${error.message}`, 0);
  }
}

async function pollInput() {
  if (!driver || state.settings?.captureInput === false) return;
  try {
    const result = await call('kuro_poll_input', { after: inputSeq, limit: 200 });
    inputSeq = result.seq || inputSeq;
    for (const event of result.events || []) {
      if (event.kind === 'key') {
        if (event.down) {
          pressed.add(event.code);
          if (pressed.has(17) && pressed.has(16) && event.code === 80) {
            pressed.clear();
            togglePause();
            continue;
          }
          driver.keyDown(event.code);
        } else {
          pressed.delete(event.code);
          driver.keyUp(event.code);
        }
      } else if (event.kind === 'mouse' && event.down) {
        driver.mouseDown('left');
        setTimeout(() => driver.mouseUp('left'), 90);
      }
    }
  } catch (_) { /* 重试 */ }
}

function applyScene(name) {
  if (!driver) return;
  const scene = driver.switchScene(name);
  showTip(
    scene === 'cupPush'
      ? '场景：偷推杯子 · 你一动它就装无辜'
      : '场景：键盘陪伴',
    2600,
  );
}

async function pollActions() {
  if (!driver) return;
  try {
    const result = await call('kuro_poll_actions', { after: actionSeq });
    actionSeq = result.seq || actionSeq;
    for (const action of result.actions || []) {
      if (action.action === 'switch') {
        driver.setCat(state.cat, true);
      } else if (action.action.startsWith('feed:')) {
        // 上游 3D 引擎自带完整 Churu 猫条系统，直接交给它渲染。
        driver.startTreat(action.action.slice(5));
        showTip('把猫条移到嘴边，按住左键挤 · 久不挤猫会拍爪', 4200);
      } else if (action.action.startsWith('scene:')) {
        applyScene(action.action.slice('scene:'.length));
      } else if (action.action === 'cup') {
        // 兼容旧按钮：再次点击同一个场景即切回键盘。
        applyScene(driver.currentScene() === 'cupPush' ? 'keyboard' : 'cupPush');
      } else if (action.action.startsWith('mood:')) {
        driver.mood(action.action.slice(5));
      } else {
        driver.mood(action.action);
      }
    }
  } catch (_) { /* 忽略 */ }
}

// 上游桌面版靠 onWindowCursor 驱动 3D 眼神；窗口内由 pointermove 喂，
// 窗口外由 native 查全局光标算出相对本窗的扩展坐标（可超界），眼睛照样跟着走。
async function pollCursor() {
  if (!driver) return;
  try {
    const result = await call('kuro_cursor', { title: PET.title });
    if (result?.available && !result.inside) {
      driver.windowCursor(result.x, result.y, false);
    }
  } catch (_) { /* 原生后端未就绪时静默重试 */ }
}

async function togglePause() {
  try {
    const status = await call('kuro_hook_status');
    await call('kuro_hook_pause', { paused: !status.paused });
    showTip(status.paused ? '已恢复监听' : '已暂停监听', 1800);
  } catch (_) {}
}

// ── 交互 ──────────────────────────────────────────────────────────────────
canvas.addEventListener('pointermove', (event) => {
  const rect = canvas.getBoundingClientRect();
  const relX = (event.clientX - rect.left) / rect.width;
  const relY = (event.clientY - rect.top) / rect.height;
  driver?.mouseMove(relX * 2 - 1, -(relY * 2 - 1));
  driver?.windowCursor(relX, relY, !!driver?.hitTest(event.clientX, event.clientY));
  if (driver?.treatActive()) driver.treatPointer(event.clientX, event.clientY, treatSqueezing);
  if (!drag) return;
  if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) > 5) drag.moved = true;
  if (drag.moved) call('kuro_window_drag_move').catch(() => {});
});

canvas.addEventListener('pointerdown', (event) => {
  if (event.button === 2) return;
  if (driver?.treatActive()) {
    treatSqueezing = true;
    driver.treatPointer(event.clientX, event.clientY, true);
    return;
  }
  drag = { x: event.clientX, y: event.clientY, moved: false, pointerId: event.pointerId };
  call('kuro_window_drag_begin', { title: PET.title }).catch(() => { drag = null; });
});

function finishDrag() {
  if (treatSqueezing) {
    treatSqueezing = false;
    driver?.treatPointer(0, 0, false);
    return;
  }
  if (!drag) return;
  const done = drag;
  drag = null;
  call('kuro_window_drag_end').catch(() => {});
  if (!done.moved) driver?.tap('head');
}
canvas.addEventListener('pointerup', finishDrag);
canvas.addEventListener('pointercancel', finishDrag);

canvas.addEventListener('contextmenu', (event) => {
  event.preventDefault();
  menu.hidden = !menu.hidden;
});
document.addEventListener('pointerdown', (event) => {
  if (!menu.hidden && !menu.contains(event.target) && event.target !== canvas) menu.hidden = true;
});

menu.addEventListener('click', async (event) => {
  const action = event.target?.dataset?.action;
  if (!action) return;
  menu.hidden = true;
  try {
    if (action.startsWith('scene:')) {
      applyScene(action.slice('scene:'.length));
    } else if (action === 'cup') {
      applyScene(driver?.currentScene() === 'cupPush' ? 'keyboard' : 'cupPush');
    } else if (action.startsWith('mood:')) driver?.mood(action.slice(5));
    else if (action.startsWith('feed:')) {
      driver?.startTreat(action.slice(5));
      showTip('把猫条移到嘴边，按住左键挤 · 久不挤猫会拍爪', 4200);
    }
    else if (action === 'next') {
      const result = await call('kuro_state');
      const list = result.cats?.cats || [];
      const index = list.findIndex((cat) => cat.id === (PET.catId || result.activeCat?.id));
      const next = list[(index + 1) % list.length];
      if (!next) return;
      if (PET.catId) {
        // 大肥鱼没有 3D 版本，换到它时走上游完整 2D 引擎独立窗口。
        const engine = next.id === 'builtin-dafeiyu' ? 'sprite' : '3d';
        await call('kuro_window_close', { title: PET.title });
        await openPet(engine, next.id);
      } else {
        await call('kuro_switch_cat', { id: next.id });
      }
    } else if (action === 'pause') await togglePause();
    else if (action === 'reset-pos') await call('kuro_window_reset_position', { title: PET.title });
    else if (action === 'panel') {
      await hostInvoke('request_panel_open_plugin', { pluginRef: 'otools-kurocat', silent: false, files: null });
    } else if (action === 'hide') await call('kuro_window_hide', { title: PET.title });
    else if (action === 'close') await call('kuro_window_close', { title: PET.title });
  } catch (_) {}
  refreshState();
});

// ── 启动 ──────────────────────────────────────────────────────────────────
try {
  driver = installPet3D(canvas);
  resize();
  await refreshState();
  // 场景选择跟随 Panel（同 origin 的 localStorage 直接读，跨窗通过 storage 事件同步）。
  try {
    const saved = localStorage.getItem('kurocat.scene.v1');
    if (saved) applyScene(saved);
  } catch (_) { /* 隐私模式忽略 */ }
  showTip('3D 引擎已就绪（上游 KuroCat 渲染引擎）', 3600);
} catch (error) {
  showTip(`3D 引擎加载失败：${error.message}`, 0);
}

onThemeChange(() => applyTheme());
window.addEventListener('storage', (event) => {
  if (event.key === 'kurocat.scene.v1' && driver) applyScene(event.newValue || 'keyboard');
});
setInterval(pollInput, 30);
setInterval(pollActions, 200);
setInterval(pollCursor, 50);
setInterval(refreshState, 1500);
