/**
 * 透明宠物窗口：轮询 native 输入/动作/状态，绘制猫咪并处理交互。
 * 这条窗口与 Panel 是同一个插件实例，共享 native 存储与设置。
 */
import { applyTheme, call, currentPet, hostInvoke, onThemeChange, openPet, windowControl } from './bridge.js';
import { drawCat, keyLabel } from './cat-render.js';

// 多猫模式：每只猫一个窗口，URL ?cat=<id> 决定本窗口渲染谁。
// 不带 cat 的历史窗口继续跟随全局 activeCat。
const PET = currentPet();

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
let privacy = false;
// 投喂状态机（对齐上游 KuroCat 的 6 阶段）：
// tracking → approach → licking → afterglow，久不挤进入 impatient 拍爪。
let treat = {
  active: false, flavor: 'tuna', amount: 1, phase: 'tracking',
  tipX: 232, tipY: 198, goalX: 232, goalY: 198,
  since: 0, nearTime: 0, swatUntil: 0, swatSide: 1,
  lickPhase: 0, popScale: 0, squeezing: false,
};
let treatHeld = false;
let lastAudioAt = 0;
let lastFrameAt = 0;
let switchUntil = 0;
let audioCtx = null;
const pressed = new Set();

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

function sound(freq, duration, type = 'sine', level = 0.04) {
  const settings = state.settings || {};
  if (settings.muted || settings.volume === 0) return;
  const now = performance.now();
  if (now - lastAudioAt < 24) return;
  lastAudioAt = now;
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    audioCtx = audioCtx || new AudioCtx();
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    const peak = level * Number(settings.volume ?? 1);
    osc.type = type;
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.0001, audioCtx.currentTime);
    gain.gain.exponentialRampToValueAtTime(Math.max(peak, 0.0002), audioCtx.currentTime + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + duration);
    osc.connect(gain).connect(audioCtx.destination);
    osc.start();
    osc.stop(audioCtx.currentTime + duration + 0.02);
  } catch (_) { /* 没有音频设备时静默 */ }
}

async function togglePauseGuard() {
  try {
    const current = await call('kuro_hook_status');
    await call('kuro_hook_pause', { paused: !current.paused });
    tip.textContent = current.paused ? '已恢复监听' : '已暂停监听';
    tip.style.opacity = '1';
    setTimeout(() => { tip.style.opacity = '0'; }, 1800);
  } catch (_) { /* 忽略 */ }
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
    // 指定猫窗口只跟着自己的 catId 走；找不到（被删掉）时回落到全局 activeCat。
    const chosen = PET.catId
      ? (next.cats?.cats || []).find((cat) => cat.id === PET.catId) || next.activeCat
      : next.activeCat;
    state = {
      cat: chosen,
      settings: next.cats?.settings || {},
      statuses: next.statuses?.statuses || [],
      privacy: !!next.hook?.privacy,
    };
    privacy = state.privacy;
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
      if (event.kind === 'key') {
        if (event.down) {
          pressed.add(event.code);
          // Ctrl + Shift + P：全局暂停 / 恢复（与上游「暂停监听并隐藏」对应）
          if (pressed.has(17) && pressed.has(16) && event.code === 80) {
            pressed.clear();
            togglePauseGuard();
            continue;
          }
          if (!privacy && state.settings?.typingSound) {
            sound(880 + Math.random() * 420, 0.028, 'square', 0.018);
          }
          lastKey = keyLabel(event.code);
          typing = true;
          typingUntil = performance.now() + 260;
        } else {
          pressed.delete(event.code);
        }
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
        case 'switch':
          if (state.settings?.switchAnimation !== false) switchUntil = performance.now() + 620;
          break;
        case 'boop': case 'chin': case 'dizzy': setMood(action.action, 2200); break;
        default:
          if (action.action.startsWith('feed:')) {
            const flavor = action.action.slice(5);
            treat = {
              active: true, flavor, amount: 1, phase: 'tracking',
              tipX: 232, tipY: 198, goalX: 232, goalY: 198,
              since: performance.now(), nearTime: 0, swatUntil: 0, swatSide: 1,
              lickPhase: 0, popScale: 0, squeezing: false,
            };
            treatHeld = false;
            setMood('happy', 900);
          }
          break;
      }
    }
  } catch (_) { /* 忽略 */ }
}

/** 投喂状态机：跟踪鼠标 → 靠近嘴边 → 挤则舔舐 → 吃完满足；久不挤则拍爪。 */
function updateTreat(dt, t) {
  if (!treat.active) {
    treat.popScale += (0 - treat.popScale) * Math.min(1, dt * 14);
    return;
  }
  // 猫嘴在逻辑坐标 (150, 200)；猫条尖端跟随鼠标（pointermove 写入 goalX/Y）。
  const mouthX = 150;
  const mouthY = 200;
  const dist = Math.hypot(treat.goalX - mouthX, treat.goalY - mouthY);
  const near = dist < 82;
  const rate = (k) => 1 - Math.exp(-k * dt);

  if (treat.phase === 'afterglow') {
    treat.lickPhase += dt * 7.8;
    if (t - treat.since > 2550) {
      treat.active = false;
      treatHeld = false;
      treat.amount = 1;
      setMood('pat', 1800);
      call('kuro_trigger_action', { action: 'pat' }).catch(() => {});
    }
  } else if (near && treatHeld && treat.amount > 0.001) {
    if (treat.phase !== 'licking') {
      treat.phase = 'licking';
      treat.since = t;
      treat.nearTime = 0;
      setMood('happy', 900);
    }
    // 猫嘴把猫条尖吸住一点，视觉上贴到嘴边。
    treat.goalX = treat.goalX * 0.42 + (mouthX + 4) * 0.58;
    treat.goalY = treat.goalY * 0.42 + (mouthY + 6) * 0.58;
    treat.amount = Math.max(0, treat.amount - dt * 0.235);
    treat.lickPhase += dt * 15.8;
    treat.nearTime = 0;
    if (treat.amount <= 0.001) {
      treat.amount = 0;
      treat.phase = 'afterglow';
      treat.since = t;
      treatHeld = false;
      setMood('pat', 2200);
    }
  } else if (near) {
    treat.nearTime += dt;
    // 举到嘴边 3 秒还不挤 → 猫爪拍一下猫条。
    if (treat.nearTime > 3 && t > treat.swatUntil + 1400) {
      treat.swatUntil = t + 950;
      treat.swatSide = treat.goalX < mouthX ? -1 : 1;
      treat.nearTime = 1.2;
      setMood('angry', 950);
    }
    treat.phase = t < treat.swatUntil ? 'impatient' : 'approach';
  } else {
    treat.nearTime = Math.max(0, treat.nearTime - dt * 1.4);
    treat.phase = t < treat.swatUntil ? 'impatient' : 'tracking';
  }

  const wantPop = treat.phase === 'afterglow' ? 0 : 1;
  treat.popScale += (wantPop - treat.popScale) * rate(wantPop ? 18 : 14);
  treat.squeezing = treatHeld;
  const follow = rate(treat.phase === 'licking' ? 24 : 20);
  treat.tipX += (treat.goalX - treat.tipX) * follow;
  treat.tipY += (treat.goalY - treat.tipY) * follow;
  if (treat.phase === 'impatient') {
    const wave = Math.sin(Math.max(0, Math.min(1, (treat.swatUntil - t) / 950)) * Math.PI);
    treat.tipX += treat.swatSide * wave * 4.5;
  }
}

function frame(t) {
  requestAnimationFrame(frame);
  const cap = Number(state.settings?.fpsCap || 0);
  if (cap && t - lastFrameAt < 1000 / cap - 1) return;
  const dt = Math.min(0.05, Math.max(0, (t - lastFrameAt) / 1000));
  lastFrameAt = t;
  updateTreat(dt, t);
  if (state.settings?.idlePurr && !privacy && !typing && t - lastAudioAt > 2600) {
    sound(62, 0.5, 'sine', 0.03);
  }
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
    privacy,
    treat,
    switchProgress: switchUntil > t ? 1 - (switchUntil - t) / 620 : 0,
  });
}
requestAnimationFrame(frame);

setInterval(pollInput, 40);
setInterval(pollActions, 200);
setInterval(refreshState, 1500);
refreshState();
applyTheme();

let drag = null;

canvas.addEventListener('pointermove', (event) => {
  const rect = canvas.getBoundingClientRect();
  mouse = {
    x: ((event.clientX - rect.left) / rect.width) * 300,
    y: ((event.clientY - rect.top) / rect.height) * 340,
  };
  lastPointerAt = performance.now();
  // 投喂时猫条尖端跟随指针（上游 Churu 猫条的核心交互）。
  if (treat.active) {
    treat.goalX = Math.max(24, Math.min(276, mouse.x));
    treat.goalY = Math.max(24, Math.min(286, mouse.y));
  }
  if (!drag) return;
  if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) > 5) drag.moved = true;
  if (drag.moved) call('kuro_window_drag_move').catch(() => {});
});

canvas.addEventListener('pointerdown', (event) => {
  if (event.button === 2) return;
  const rect = canvas.getBoundingClientRect();
  const localY = ((event.clientY - rect.top) / rect.height) * 340;
  if (treat.active) {
    treatHeld = true;
    treat.goalX = mouse.x;
    treat.goalY = mouse.y;
    setMood('happy', 500);
    return;
  }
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
  call('kuro_window_drag_begin', { title: PET.title }).catch(() => { drag = null; });
});

function finishDrag() {
  treatHeld = false;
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
      const index = list.findIndex((cat) => cat.id === (PET.catId || cats.activeCat?.id));
      const next = list[(index + 1) % list.length];
      if (!next) return;
      if (PET.catId) {
        // 指定猫窗口：本窗口换成下一只，保持「每只猫一个窗口」不重复。
        await call('kuro_window_close', { title: PET.title });
        await openPet('2d', next.id);
      } else {
        await call('kuro_switch_cat', { id: next.id });
      }
    } else if (action.startsWith('mood:')) {
      setMood(action.slice(5), 2200);
    } else if (action.startsWith('feed:')) {
      const flavor = action.slice(5);
      treat = {
        active: true, flavor, amount: 1, phase: 'tracking',
        tipX: 232, tipY: 198, goalX: 232, goalY: 198,
        since: performance.now(), nearTime: 0, swatUntil: 0, swatSide: 1,
        lickPhase: 0, popScale: 0, squeezing: false,
      };
      treatHeld = false;
      tip.textContent = '把猫条移到嘴边，按住左键挤 · 久不挤猫会拍爪';
      tip.style.opacity = '1';
    } else if (action === 'pause') {
      await togglePauseGuard();
    } else if (action === 'reset-pos') {
      await call('kuro_window_reset_position', { title: PET.title });
    } else if (action === 'hide') {
      await call('kuro_window_hide', { title: PET.title });
    } else if (action === 'close') {
      await call('kuro_window_close', { title: PET.title });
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
