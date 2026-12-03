/**
 * 大肥鱼桌宠窗口：跑上游 KuroCat 完整 2D 引擎（dafeiyu-engine.js），
 * catBreed='dafeiyu' 时引擎内部启用 DaFeiYuRenderer：原版 webp 精灵 +
 * 程序化鲸鱼尾巴 / chibi 手 / Live2D 眼神 / 鼠标 / 键盘 / 按键气泡。
 * 这跟上游截图是同一套渲染代码，只是音效被 stub 掉。
 */
import { applyTheme, call, currentPet, hostInvoke, onThemeChange } from './bridge.js';
import { installDafeiyu } from './dafeiyu-engine.js';

const PET = currentPet();
const canvas = document.getElementById('cat');
const menu = document.getElementById('pet-menu');
const tip = document.getElementById('tip');

let driver = null;
let state = { cat: null, settings: {} };
let inputSeq = 0;
let actionSeq = 0;
let hookEnsured = false;
let ready = false;
let treatSqueezing = false;
let drag = null;

function showTip(text, duration = 4000) {
  tip.textContent = text;
  tip.style.opacity = '1';
  if (duration > 0) setTimeout(() => { tip.style.opacity = '0'; }, duration);
}

function resize() {
  const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
  canvas.width = 420 * dpr;
  canvas.height = 440 * dpr;
  canvas.style.width = '420px';
  canvas.style.height = '440px';
  driver?.resize();
}

async function togglePauseGuard() {
  try {
    const current = await call('kuro_hook_status');
    await call('kuro_hook_pause', { paused: !current.paused });
    showTip(current.paused ? '已恢复监听' : '已暂停监听', 1800);
  } catch (_) { /* 忽略 */ }
}

async function refreshState() {
  try {
    const next = await call('kuro_state');
    const chosen = PET.catId
      ? (next.cats?.cats || []).find((cat) => cat.id === PET.catId) || next.activeCat
      : next.activeCat;
    const settings = next.cats?.settings || {};
    state = { cat: chosen, settings };
    canvas.style.opacity = String(settings.opacity ?? 1);
    if (driver) {
      driver.applySettings(settings);
      driver.setPrivacy(!!next.hook?.privacy);
    }
    if (!hookEnsured) {
      hookEnsured = true;
      call('kuro_hook_install')
        .then(() => call('kuro_hook_pause', { paused: settings.captureInput === false }))
        .catch(() => { hookEnsured = false; });
    }
    if (!ready) {
      ready = true;
      showTip('上游原版渲染 · 拖动移动 · 右键菜单', 4200);
    }
  } catch (error) {
    showTip(`原生后端未就绪：${error.message}`, 0);
  }
}

async function pollInput() {
  try {
    const result = await call('kuro_poll_input', { after: inputSeq, limit: 160 });
    inputSeq = result.seq || inputSeq;
    for (const event of result.events || []) {
      if (event.kind === 'key') {
        if (event.down) driver?.onKey(event.code);
        else driver?.onKeyUp(event.code);
      } else if (event.kind === 'mouse' && event.down) {
        driver?.onMouseClick(true);
        setTimeout(() => driver?.onMouseClick(false), 90);
      }
    }
  } catch (_) { /* 宿主未就绪时静默重试 */ }
}

async function pollActions() {
  try {
    const result = await call('kuro_poll_actions', { after: actionSeq });
    actionSeq = result.seq || actionSeq;
    for (const action of result.actions || []) {
      if (action.action.startsWith('feed:')) {
        driver?.startTreat(action.action.slice(5));
        showTip('把猫条移到嘴边，按住左键挤', 4200);
      } else if (action.action.startsWith('mood:')) {
        driver?.mood(action.action.slice(5));
      } else {
        driver?.mood(action.action);
      }
    }
  } catch (_) { /* 忽略 */ }
}

// 上游桌面版靠 onWindowCursor 驱动 Live2D 眼神；窗口内由 pointermove 喂，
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

// ── 交互 ──────────────────────────────────────────────────────────────────
canvas.addEventListener('pointermove', (event) => {
  const rect = canvas.getBoundingClientRect();
  const nx = (event.clientX - rect.left) / rect.width;
  const ny = (event.clientY - rect.top) / rect.height;
  driver?.onMouseMove(nx, ny);
  driver?.windowCursor(nx, ny, !!driver?.hitTest(event.clientX, event.clientY));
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
    else if (action === 'pause') await togglePauseGuard();
    else if (action === 'reset-pos') await call('kuro_window_reset_position', { title: PET.title });
    else if (action === 'hide') await call('kuro_window_hide', { title: PET.title });
    else if (action === 'close') await call('kuro_window_close', { title: PET.title });
    else if (action === 'panel') {
      await hostInvoke('request_panel_open_plugin', {
        pluginRef: 'otools-kurocat', silent: false, files: null,
      });
    }
  } catch (_) { /* 交互错误不打断动画 */ }
  refreshState();
});

// ── 启动 ──────────────────────────────────────────────────────────────────
try {
  driver = installDafeiyu(canvas);
  resize();
  await refreshState();
} catch (error) {
  showTip(`上游 2D 引擎加载失败：${error.message}`, 0);
}
onThemeChange(() => applyTheme());
setInterval(pollInput, 40);
setInterval(pollActions, 200);
setInterval(pollCursor, 50);
setInterval(refreshState, 1500);
applyTheme();
