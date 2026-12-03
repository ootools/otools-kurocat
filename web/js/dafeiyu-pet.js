/**
 * 大肥鱼专用宠物窗口：只画上游原版 webp 精灵，不使用任何 3D / 2D 画猫代码。
 *
 * 上游 KuroCat 的大肥鱼本来就是 2D 精灵角色（catEngine3d 对它 setCatSkin 直接 return），
 * 因此这是「上游原版路径」，不是我们保留的 2D 降级引擎。
 * 交互（拖动 / 右键菜单 / 全局键鼠钩子 / AI 状态气泡）与其它桌宠窗口一致。
 */
import { applyTheme, call, currentPet, hostInvoke, onThemeChange, windowControl } from './bridge.js';
import { drawDafeiyu, dafeiyuFrame } from './dafeiyu-render.js';

const PET = currentPet();
const canvas = document.getElementById('cat');
const ctx = canvas.getContext('2d');
const menu = document.getElementById('pet-menu');
const tip = document.getElementById('tip');

let state = { cat: null, settings: {}, statuses: [] };
let inputSeq = 0;
let actionSeq = 0;
let mood = 'idle';
let moodUntil = 0;
let blink = 0;
let nextBlink = performance.now() + 1800;
let hookEnsured = false;
let lastFrameAt = 0;
let privacy = false;
let ready = false;
let drag = null;

function setMood(next, duration = 1600) {
  mood = next;
  moodUntil = performance.now() + duration;
}

function resize() {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = 224 * dpr;
  canvas.height = 320 * dpr;
  canvas.style.width = '224px';
  canvas.style.height = '320px';
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}
resize();

async function togglePauseGuard() {
  try {
    const current = await call('kuro_hook_status');
    await call('kuro_hook_pause', { paused: !current.paused });
    tip.textContent = current.paused ? '已恢复监听' : '已暂停监听';
    tip.style.opacity = '1';
    setTimeout(() => { tip.style.opacity = '0'; }, 1800);
  } catch (_) { /* 忽略 */ }
}

async function refreshState() {
  try {
    const next = await call('kuro_state');
    const chosen = PET.catId
      ? (next.cats?.cats || []).find((cat) => cat.id === PET.catId) || next.activeCat
      : next.activeCat;
    state = {
      cat: chosen,
      settings: next.cats?.settings || {},
      statuses: next.statuses?.statuses || [],
    };
    privacy = !!next.hook?.privacy;
    canvas.style.opacity = String(state.settings.opacity ?? 0.92);
    windowControl('set_ignore_cursor_events', { value: !!state.settings.clickThrough }).catch(() => {});
    windowControl('set_always_on_top', { value: state.settings.alwaysOnTop !== false }).catch(() => {});
    if (!hookEnsured) {
      hookEnsured = true;
      call('kuro_hook_install')
        .then(() => call('kuro_hook_pause', { paused: state.settings.captureInput === false }))
        .catch(() => { hookEnsured = false; });
    }
    if (!ready) {
      ready = true;
      tip.textContent = '上游原版精灵 · 拖动移动 · 右键菜单';
      setTimeout(() => { tip.style.opacity = '0'; }, 4200);
    }
  } catch (error) {
    tip.textContent = `原生后端未就绪：${error.message}`;
  }
}

async function pollInput() {
  try {
    const result = await call('kuro_poll_input', { after: inputSeq, limit: 160 });
    inputSeq = result.seq || inputSeq;
    for (const event of result.events || []) {
      if (event.kind === 'key' && event.down) setMood('happy', 700);
      if (event.kind === 'mouse' && event.down) setMood('happy', 700);
    }
  } catch (_) { /* 宿主未就绪时静默重试 */ }
}

async function pollActions() {
  try {
    const result = await call('kuro_poll_actions', { after: actionSeq });
    actionSeq = result.seq || actionSeq;
    for (const action of result.actions || []) {
      if (action.action === 'happy') setMood('happy', 2200);
      else if (action.action === 'pat') setMood('pat', 2200);
      else if (action.action === 'angry') setMood('angry', 2200);
      else if (action.action === 'sleep') setMood('sleep', 30000);
      else if (action.action === 'wake') setMood('idle', 10);
      else if (action.action === 'jump') setMood('happy', 900);
    }
  } catch (_) { /* 忽略 */ }
}

function drawStatusBubbles(t) {
  const statuses = (state.statuses || []).slice(-3);
  statuses.forEach((item, index) => {
    const text = String(item.text || item.label || '').slice(0, 18);
    if (!text) return;
    const y = 18 + index * 26 + Math.sin(t / 420 + index) * 2;
    ctx.save();
    ctx.font = '600 11px system-ui, sans-serif';
    const w = ctx.measureText(text).width + 16;
    ctx.fillStyle = 'rgba(255,255,255,.92)';
    ctx.beginPath();
    ctx.roundRect(6, y, w, 22, 11);
    ctx.fill();
    ctx.fillStyle = '#33333c';
    ctx.fillText(text, 14, y + 15);
    ctx.restore();
  });
}

function frame(t) {
  requestAnimationFrame(frame);
  const cap = Number(state.settings?.fpsCap || 0);
  if (cap && t - lastFrameAt < 1000 / cap - 1) return;
  lastFrameAt = t;
  if (t > moodUntil && mood !== 'idle') mood = 'idle';
  if (t > nextBlink) {
    blink = 1;
    nextBlink = t + 2000 + Math.random() * 3200;
  }
  blink = Math.max(0, blink - 0.06);
  ctx.clearRect(0, 0, 224, 320);
  const viewMood = mood === 'idle' ? 'idle' : mood;
  if (!drawDafeiyu(ctx, t, false, viewMood, blink)) {
    tip.textContent = '原版精灵加载中…';
    tip.style.opacity = '1';
  }
  if (state.settings?.showStatusBubble !== false) drawStatusBubbles(t);
}
requestAnimationFrame(frame);

// ── 交互 ──────────────────────────────────────────────────────────────────
canvas.addEventListener('pointerdown', (event) => {
  if (event.button === 2) return;
  drag = { x: event.clientX, y: event.clientY, moved: false, pointerId: event.pointerId };
  try { canvas.setPointerCapture?.(event.pointerId); } catch (_) { /* 不依赖捕获 */ }
  call('kuro_window_drag_begin', { title: PET.title }).catch(() => { drag = null; });
});
canvas.addEventListener('pointermove', (event) => {
  if (!drag) return;
  if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) > 5) drag.moved = true;
  if (drag.moved) call('kuro_window_drag_move').catch(() => {});
});
function finishDrag() {
  if (!drag) return;
  const done = drag;
  drag = null;
  call('kuro_window_drag_end').catch(() => {});
  try { canvas.releasePointerCapture?.(done.pointerId); } catch (_) { /* 已释放 */ }
  if (!done.moved) {
    setMood('pat', 1800);
    tip.textContent = `当前帧：${dafeiyuFrame(mood, blink)}`;
    tip.style.opacity = '1';
    setTimeout(() => { tip.style.opacity = '0'; }, 1200);
  }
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
    if (action.startsWith('mood:')) setMood(action.slice(5), 2200);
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

onThemeChange(() => applyTheme());
setInterval(pollInput, 40);
setInterval(pollActions, 200);
setInterval(refreshState, 1500);
refreshState();
applyTheme();
