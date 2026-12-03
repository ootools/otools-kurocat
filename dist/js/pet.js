/**
 * 透明宠物窗口：轮询 native 输入/动作/状态，绘制猫咪并处理交互。
 * 这条窗口与 Panel 是同一个插件实例，共享 native 存储与设置。
 */
import { applyTheme, call, hostInvoke, onThemeChange, windowControl } from './bridge.js';
import { drawCat, keyLabel } from './cat-render.js';

const canvas = document.getElementById('cat');
const ctx = canvas.getContext('2d');
const menu = document.getElementById('pet-menu');
const tip = document.getElementById('tip');

let state = { cat: null, settings: {}, statuses: [] };
let inputSeq = 0;
let actionSeq = 0;
let typing = false;
let typingUntil = 0;
let lastKey = '';
let mood = 'idle';
let moodUntil = 0;
let blink = 0;
let nextBlink = performance.now() + 1800;
let mouse = { x: 150, y: 180 };
let lastPointerAt = 0;
let ready = false;
let hookEnsured = false;

function resize() {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = 300 * dpr;
  canvas.height = 340 * dpr;
  canvas.style.width = '300px';
  canvas.style.height = '340px';
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}
resize();

function setMood(next, duration = 1600) {
  mood = next;
  moodUntil = performance.now() + duration;
}

function purr() {
  if (!state.settings?.sound) return;
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const audio = new AudioCtx();
    const osc = audio.createOscillator();
    const lfo = audio.createOscillator();
    const gain = audio.createGain();
    const lfoGain = audio.createGain();
    osc.type = 'sine';
    osc.frequency.value = 58;
    lfo.frequency.value = 24.5; // 上游 KuroCat 的呼噜频率
    gain.gain.value = 0.0001;
    lfoGain.gain.value = 0.055;
    lfo.connect(lfoGain).connect(gain.gain);
    osc.connect(gain).connect(audio.destination);
    osc.start();
    lfo.start();
    setTimeout(() => {
      gain.gain.setTargetAtTime(0.0001, audio.currentTime, 0.08);
      setTimeout(() => audio.close().catch(() => {}), 400);
    }, 720);
  } catch (_) { /* 音频不可用不影响桌宠 */ }
}

async function refreshState() {
  try {
    const next = await call('kuro_state');
    state = {
      cat: next.activeCat,
      settings: next.cats?.settings || {},
      statuses: next.statuses?.statuses || [],
    };
    applyWindowSettings();
    // 输入捕获由插件自己的 native 全局钩子提供（WH_KEYBOARD_LL / WH_MOUSE_LL），
    // 不依赖宿主转发。宠物窗口打开时才安装，避免 Panel 常驻时无谓挂钩。
    if (!hookEnsured) {
      hookEnsured = true;
      call('kuro_hook_install')
        .then(() => call('kuro_hook_pause', { paused: state.settings?.captureInput === false }))
        .catch(() => { hookEnsured = false; });
    }
    if (!ready) {
      ready = true;
      tip.textContent = '拖动身体移动 · 点脑袋摸摸 · 右键菜单';
      setTimeout(() => { tip.style.opacity = '0'; }, 4200);
    }
  } catch (error) {
    tip.textContent = `原生后端未就绪：${error.message}`;
  }
}

function applyWindowSettings() {
  const settings = state.settings || {};
  canvas.style.opacity = String(settings.opacity ?? 0.92);
  const clickThrough = !!settings.clickThrough;
  windowControl('set_ignore_cursor_events', { value: clickThrough }).catch(() => {});
  windowControl('set_always_on_top', { value: settings.alwaysOnTop !== false }).catch(() => {});
}

async function pollInput() {
  try {
    const result = await call('kuro_poll_input', { after: inputSeq, limit: 160 });
    inputSeq = result.seq || inputSeq;
    for (const event of result.events || []) {
      if (event.kind === 'key' && event.down) {
        lastKey = keyLabel(event.code);
        typing = true;
        typingUntil = performance.now() + 260;
      } else if (event.kind === 'mouse' && event.down) {
        setMood('happy', 700);
      }
    }
  } catch (_) { /* 宿主未就绪时静默重试 */ }
}

async function pollActions() {
  try {
    const result = await call('kuro_poll_actions', { after: actionSeq });
    actionSeq = result.seq || actionSeq;
    for (const action of result.actions || []) {
      switch (action.action) {
        case 'happy': setMood('happy', 2200); break;
        case 'pat': setMood('pat', 2200); purr(); break;
        case 'purr': purr(); break;
        case 'angry': setMood('angry', 2200); break;
        case 'sleep': setMood('sleep', 30000); break;
        case 'wake': setMood('idle', 10); break;
        case 'jump': setMood('happy', 900); break;
        default: break;
      }
    }
  } catch (_) { /* 忽略 */ }
}

function frame(t) {
  requestAnimationFrame(frame);
  if (t > typingUntil) typing = false;
  if (t > moodUntil && mood !== 'idle') mood = 'idle';
  if (t > nextBlink) {
    blink = 1;
    nextBlink = t + 2000 + Math.random() * 3200;
  }
  blink = Math.max(0, blink - 0.06);
  const idle = t - lastPointerAt > (state.settings?.idleSleepSecs || 90) * 1000;
  const viewMood = idle && mood === 'idle' ? 'sleep' : mood;
  drawCat(ctx, {
    cat: state.cat,
    settings: state.settings,
    t,
    typing,
    lastKey,
    mood: viewMood,
    blink,
    mouse,
    statuses: state.statuses,
  });
}
requestAnimationFrame(frame);

setInterval(pollInput, 40);
setInterval(pollActions, 200);
setInterval(refreshState, 1500);
refreshState();
applyTheme();

const PET_TITLE = 'KuroCat · 桌宠';
let drag = null;

canvas.addEventListener('pointermove', (event) => {
  const rect = canvas.getBoundingClientRect();
  mouse = {
    x: ((event.clientX - rect.left) / rect.width) * 300,
    y: ((event.clientY - rect.top) / rect.height) * 340,
  };
  lastPointerAt = performance.now();
  if (!drag) return;
  if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) > 5) drag.moved = true;
  if (drag.moved) call('kuro_window_drag_move').catch(() => {});
});

canvas.addEventListener('pointerdown', (event) => {
  if (event.button === 2) return;
  const rect = canvas.getBoundingClientRect();
  lastPointerAt = performance.now();
  drag = {
    x: event.clientX,
    y: event.clientY,
    ratioY: ((event.clientY - rect.top) / rect.height) * 340,
    moved: false,
    pointerId: event.pointerId,
  };
  try { canvas.setPointerCapture?.(event.pointerId); } catch (_) { /* 窗口拖动不依赖捕获 */ }
  // OTools 宿主没注册 tauri-plugin-window，plugin:window|start_dragging 不可用；
  // 用插件 native 后端直接移动自定义窗口。
  call('kuro_window_drag_begin', { title: PET_TITLE }).catch(() => { drag = null; });
});

function finishDrag() {
  if (!drag) return;
  const done = drag;
  drag = null;
  call('kuro_window_drag_end').catch(() => {});
  try { canvas.releasePointerCapture?.(done.pointerId); } catch (_) { /* 已释放 */ }
  if (done.moved) return;
  // 没真正移动才算触摸：点脑袋摸头，点身体给个快乐反馈。
  if (done.ratioY < 250) {
    setMood('pat', 1800);
    purr();
  } else {
    setMood('happy', 700);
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
    if (action === 'next') {
      const cats = await call('kuro_state');
      const list = cats.cats?.cats || [];
      const index = list.findIndex((cat) => cat.id === cats.activeCat?.id);
      const next = list[(index + 1) % list.length];
      if (next) await call('kuro_switch_cat', { id: next.id });
    } else if (action === 'hide') {
      await call('kuro_window_hide', { title: PET_TITLE });
    } else if (action === 'close') {
      await call('kuro_window_close', { title: PET_TITLE });
    } else if (action === 'panel') {
      // 不是把宠物窗口置前，而是请求宿主显示 Panel 并打开本插件页。
      await hostInvoke('request_panel_open_plugin', {
        pluginRef: 'otools-kurocat',
        silent: false,
        files: null,
      });
    }
  } catch (_) { /* 交互错误不打断动画 */ }
  refreshState();
});

onThemeChange(() => applyTheme());
