/**
 * 3D 宠物窗口：用上游真实的 catEngine3d 渲染，OTools native 提供输入状态。
 */
import {
  applyTheme, call, closePetWindow, currentPet, hostInvoke, onThemeChange, openPet, windowControl,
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
let handingOffTo2d = false;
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
    // 大肥鱼是上游的 webp 精灵角色，强制走 2D（上游 wants3DNow() 同样排除
    // dafeiyu）。3D 引擎对它直接 return，不套材质，会退化成默认黑猫。
    if (state.cat?.id === 'builtin-dafeiyu') {
      if (!handingOffTo2d) {
        handingOffTo2d = true;
        await call('kuro_window_close', { title: PET.title });
        await openPet('2d', PET.catId);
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
      } else if (action.action.startsWith('mood:')) {
        driver.mood(action.action.slice(5));
      } else {
        driver.mood(action.action);
      }
    }
  } catch (_) { /* 忽略 */ }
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
  const nx = ((event.clientX - rect.left) / rect.width) * 2 - 1;
  const ny = ((event.clientY - rect.top) / rect.height) * 2 - 1;
  driver?.mouseMove(nx, -ny);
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
    if (action.startsWith('mood:')) driver?.mood(action.slice(5));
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
        await call('kuro_window_close', { title: PET.title });
        await openPet('3d', next.id);
      } else {
        await call('kuro_switch_cat', { id: next.id });
      }
    } else if (action === 'pause') await togglePause();
    else if (action === 'reset-pos') await call('kuro_window_reset_position', { title: PET.title });
    else if (action === 'panel') {
      await hostInvoke('request_panel_open_plugin', { pluginRef: 'otools-kurocat', silent: false, files: null });
    } else if (action === 'switch-2d') {
      await call('kuro_set_settings', { patch: { renderEngine: '2d' } });
      await closePetWindow('3d', PET.catId);
      await openPet('2d', PET.catId);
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
  showTip('3D 引擎已就绪（上游 KuroCat 渲染引擎）', 3600);
} catch (error) {
  showTip(`3D 引擎加载失败：${error.message}`, 0);
}

onThemeChange(() => applyTheme());
setInterval(pollInput, 30);
setInterval(pollActions, 200);
setInterval(refreshState, 1500);
