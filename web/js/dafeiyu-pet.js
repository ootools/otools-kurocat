/**
 * 大肥鱼桌宠窗口：跑上游 KuroCat 完整 2D 引擎（dafeiyu-engine.js），
 * catBreed='dafeiyu' 时引擎内部启用 DaFeiYuRenderer：原版 webp 精灵 +
 * 程序化鲸鱼尾巴 / chibi 手 / Live2D 眼神 / 鼠标 / 键盘 / 按键气泡。
 * 这跟上游截图是同一套渲染代码；音效改走本地 WebAudio 合成（不再依赖 mp3）。
 */
import {
  applyTheme, arrangePeekWindows, arrangeSelfPeek, call, closeSelfPet, createPetDrag, createSmartClick, currentPet,
  effectivePeekMode, hideSelfPet, hostInvoke, onThemeChange, petWindowGeometry, raiseWindow, resetPetPositions,
  setCatPeekMode, setClickThrough, setPlatformOs, showPetMenuAt, showSelfPet, toError, windowBounds,
  resetPetMenu, goPetMenuPage,
} from './bridge.js?v=8';
import { installDafeiyu } from './dafeiyu-engine.js?v=8';
import { installAgentBubble } from './agent-bubble-engine.js?v=8';

const PET = currentPet();
const canvas = document.getElementById('cat');
const menu = document.getElementById('pet-menu');
const tip = document.getElementById('tip');
const bubbleEl = document.getElementById('agent-bubble');

let driver = null;
let bubbles = null;
let smartClick = null;
let state = { cat: null, settings: {} };
let inputSeq = 0;
let actionSeq = 0;
// 只播种一次：新窗口的轮询起点必须是「当前队尾」，否则会把历史动作重放一遍
// （「召唤全部」时每只猫都会把之前那条 feed 再演一次，全部张嘴要猫条）。
let seqSeeded = false;
let hookEnsured = false;
// 输入来源：'host'（otools.input，宿主装一份钩子）| 'native'（插件自己的钩子）| 'none'
let inputSource = 'none';
let ready = false;
let treatSqueezing = false;
let peekMode = false;
let peekSynced = false;
// 贴边时把猫拖出来即视为退出贴边：只切回常态姿态，窗口留在用户拖到的位置。
// 从贴边状态开始的拖动，放手时不再吸附回去。
let dragStartedPeeking = false;
const drag = createPetDrag({
  title: PET.title,
  onTap: () => driver?.tap('head'),
  onDragStart: () => {
    if (!peekMode) return;
    dragStartedPeeking = true;
    applyPeekMode(false);
    showTip('已退出贴边 · 猫咪恢复常态', 1800);
  },
  onDragEnd: () => {
    const skip = dragStartedPeeking;
    dragStartedPeeking = false;
    if (!skip) void autoPeekAtEdge();
    else void arrangePeekWindows('right', {}, {
      renderScale: Number(state.settings?.scale) || 1,
      excludeCats: [PET.catId],
    });
  },
});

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
    if (inputSource === 'host') {
      const current = await window.otools.input.status();
      await window.otools.input.pause(!current.paused);
      showTip(current.paused ? '已恢复监听' : '已暂停监听', 1800);
      return;
    }
    const current = await call('kuro_hook_status');
    await call('kuro_hook_pause', { paused: !current.paused });
    showTip(current.paused ? '已恢复监听' : '已暂停监听', 1800);
  } catch (_) { /* 忽略 */ }
}

/**
 * 统一决定鼠标穿透策略：整窗穿透设置 / 贴边时走宿主开关，其余走智能穿透
 * （透明区穿、猫身可点）。两者互斥，避免和 native 动态样式打架。
 */
function syncClickThrough() {
  const wholeWindow = !!state.settings?.clickThrough;
  if (!smartClick) {
    setClickThrough(wholeWindow);
    return;
  }
  if (wholeWindow) {
    setClickThrough(true);
    smartClick.stop();
  } else {
    // 智能穿透：先显式整窗穿透，保证透明大窗口启动瞬间不挡别的软件；
    // tick 检测光标落在猫身里才短暂切回可交互。
    setClickThrough(true);
    smartClick.start();
  }
}

/**
 * 2D 大肥鱼贴边：主排布 arrangePeekWindows 会跳过 dafeiyu 窗口（它的内缩随
 * scale 变、别的 webview 拿不到），所以这里两步走——先让 bridge 把其余 3D 猫
 * 摆好，再用本窗口引擎实测的 peek 内缩把自己贴到屏幕右缘。
 */
async function arrangePeekFor2D(forceCats = []) {
  // 用设置里的缩放算整列间距，猫调大时 3D 猫之间仍只重叠一点点。
  const renderScale = Number(state.settings?.scale) || 1;
  const result = await arrangePeekWindows('right', {}, {
    renderScale,
    includeCats: forceCats,
  });
  try {
    driver?.setPeekEdge('right');
    // 缩小后 peekInsetCss() 会返回变小的新内缩，这里读到的就是缩小后的值，
    // 补偿同步收敛，猫头露出更完整。
    const inset = Number(driver?.peekInsetCss?.());
    if (Number.isFinite(inset) && inset > 0) {
      // 基准 0.09×窗高只错开上方 3D 猫的脸一点点；猫头随 renderScale 放大时
      // 这个下移量也要同比放大，否则大肥鱼又会盖住黑猫。
      const bounds = await petWindowGeometry().catch(() => null);
      const extraDown = bounds?.h ? Math.round(bounds.h * 0.09 * renderScale) : 0;
      await arrangeSelfPeek(inset, extraDown);
    }
  } catch (_) { /* 引擎没这个方法就保留主排布位置 */ }
  return result;
}

/** 贴边收缩：上游 2D 引擎同样有 setPeekEdge，这里只切姿态，窗口摆位交给调用方。 */
function applyPeekMode(on, { moveWindow = false, persist = true } = {}) {
  const next = Boolean(on);
  if (peekMode === next && !moveWindow) return;
  peekMode = next;
  // 只写本猫的贴边覆盖；面板的全局开关由 Panel 写，两者互不打架。
  if (persist) void setCatPeekMode(PET.catId, next);
  driver?.setPeekEdge(next ? 'right' : 'none');
  syncClickThrough();
  bubbles?.relayout();
  if (moveWindow) {
    if (next) void arrangePeekFor2D([PET.catId]);
    else {
      void resetPetPositions(PET.title);
      void arrangePeekWindows('right', {}, {
        renderScale: Number(state.settings?.scale) || 1,
        excludeCats: [PET.catId],
      });
    }
    showTip(next ? '已贴到屏幕右边缘 · 鼠标移过来看看' : '已从屏幕边缘恢复', 2400);
  }
}

// ── macOS 显示策略（与 3D 页一致）────────────────────────────────────────
// all 任何屏幕显示；desktop 全屏程序下隐藏；peek 全屏时临时贴边。
let displayMode = 'all';
let fullscreenTimer = null;
let fullscreenActive = false;
let hiddenByFullscreen = false;

function displayLog(message) {
  try {
    hostInvoke('tools_webview_log', { message: `[kurocat-display-2d] ${message}` }).catch(() => {});
  } catch (_) { /* 忽略 */ }
}

async function tickFullscreen() {
  const api = window.otools?.window;
  if (!api?.fullscreenActive) return;
  const active = await api.fullscreenActive().catch(() => null);
  if (active === null || active === fullscreenActive) return;
  fullscreenActive = active;
  displayLog(`mode=${displayMode} fullscreen=${active} hidden=${hiddenByFullscreen}`);
  if (displayMode === 'peek') {
    applyPeekMode(active, { moveWindow: true });
    return;
  }
  if (displayMode === 'desktop') {
    if (active === hiddenByFullscreen) return;
    hiddenByFullscreen = active;
    if (active) await hideSelfPet().catch(() => {});
    else await showSelfPet().catch(() => {});
  }
}

function startFullscreenWatch() {
  if (fullscreenTimer) return;
  void tickFullscreen();
  fullscreenTimer = setInterval(() => void tickFullscreen(), 1500);
}

function applyMacosDisplayMode(value) {
  const next = ['all', 'desktop', 'peek'].includes(value) ? value : 'all';
  if (displayMode === next) return;
  const previous = displayMode;
  displayMode = next;
  const api = window.otools?.window;
  if (api?.spaceBehavior) {
    api.spaceBehavior(next === 'desktop' ? 'desktop' : 'all').catch(() => {});
  }
  if (next === 'all') {
    if (fullscreenTimer) { clearInterval(fullscreenTimer); fullscreenTimer = null; }
    if (previous === 'peek' && fullscreenActive) applyPeekMode(false, { moveWindow: true });
    if (previous === 'desktop' && hiddenByFullscreen) {
      hiddenByFullscreen = false;
      void showSelfPet().catch(() => {});
    }
    fullscreenActive = false;
    return;
  }
  startFullscreenWatch();
}

/** 拖到屏幕右边缘附近就自动贴边；与 Panel 共用一份全局状态。 */
async function autoPeekAtEdge() {
  if (peekMode) return;
  let bounds = await petWindowGeometry();
  if (!bounds) bounds = await windowBounds(PET.title).catch(() => null);
  if (!bounds?.available) return;
  const gap = Number(bounds.screen?.w) - (Number(bounds.x) + Number(bounds.w));
  // 只在拖动结束时调用一次；窗口右缘被拖出屏幕时 gap 为大负数，正是贴边意图。
  if (!Number.isFinite(gap) || gap > 96) return;
  applyPeekMode(true, { moveWindow: true });
  showTip('已贴到屏幕右边缘 · 拖动猫咪可退出', 2400);
}

function feed(kind) {
  driver?.startTreat(kind);
  const tips = {
    driedfish: '小鱼干：叼住慢慢嚼，尾巴一摆一摆',
    kibble: '猫粮：低头对着碗一粒粒啃',
  };
  showTip(tips[kind] || '把猫条移到嘴边，按住左键挤', 4200);
}

async function refreshState() {
  try {
    const next = await call('kuro_state');
    setPlatformOs(next.platform);
    if (!seqSeeded) {
      seqSeeded = true;
      inputSeq = Number(next.hook?.seq) || 0;
      actionSeq = Number(next.actionSeq) || 0;
    }
    const chosen = PET.catId
      ? (next.cats?.cats || []).find((cat) => cat.id === PET.catId) || next.activeCat
      : next.activeCat;
    const settings = next.cats?.settings || {};
    state = { cat: chosen, settings };
    canvas.style.opacity = String(settings.opacity ?? 1);
    syncClickThrough();
    applyMacosDisplayMode(settings.macosDisplayMode);
    // 逐猫贴边：覆盖优先，没设过才跟随全局；本地切换已写 native，不会来回闪。
    const wanted = effectivePeekMode(PET.catId, settings);
    if (!peekSynced) {
      peekSynced = true;
      if (wanted !== peekMode) applyPeekMode(wanted, { persist: false });
      if (wanted) setTimeout(() => void arrangePeekFor2D([PET.catId]), 180);
    } else if (wanted !== peekMode) {
      applyPeekMode(wanted, { moveWindow: true, persist: false });
    }
    if (driver) {
      driver.applySettings(settings);
      driver.setPrivacy(!!next.hook?.privacy);
    }
    // AI 编程伴侣气泡：上游原版 AgentCompanionController。
    if (bubbles && settings.showStatusBubble !== false) {
      // status::snapshot() 返回 {statuses, lastEvent}，要取里面的数组。
      const snapshots = Array.isArray(next.statuses)
        ? next.statuses
        : (next.statuses?.statuses || []);
      bubbles.sync(snapshots);
    }
    if (!hookEnsured) {
      hookEnsured = true;
      void setupInput(next.hook, settings);
    }
    if (!ready) {
      ready = true;
      showTip('上游原版渲染 · 拖动移动 · 右键菜单', 4200);
    }
  } catch (error) {
    showTip(`原生后端未就绪：${error.message}`, 0);
  }
}

/**
 * 输入来源：优先用宿主的 `otools.input`（apiVersion >= 13），老宿主回落 native 钩子。
 */
async function setupInput(hook, settings) {
  const api = window.otools;
  if ((Number(api?.apiVersion) || 0) >= 13 && api?.input) {
    try {
      await api.input.subscribe(['key', 'mouse'], (events) => {
        if (state.settings?.captureInput === false) return;
        for (const event of events) applyInput(event);
      });
      inputSource = 'host';
      if (settings.captureInput === false) await api.input.pause(true).catch(() => {});
      return;
    } catch (_) { /* 落到 native 钩子 */ }
  }
  if (hook?.supported === false) return;
  try {
    await call('kuro_hook_install');
    await call('kuro_hook_pause', { paused: settings.captureInput === false });
    inputSource = 'native';
  } catch (error) {
    showTip(`键鼠监听未启用：${toError(error).message}`, 8000);
  }
}

function applyInput(event) {
  bubbles?.notifyRealUserInput();
  if (event.kind === 'key') {
    if (event.down) driver?.onKey(event.code);
    else driver?.onKeyUp(event.code);
  } else if (event.kind === 'mouse' && event.down) {
    driver?.onMouseClick(true);
    setTimeout(() => driver?.onMouseClick(false), 90);
  }
}

async function pollInput() {
  // 宿主输入是推送式的，不需要轮询
  if (inputSource === 'host') return;
  try {
    const result = await call('kuro_poll_input', { after: inputSeq, limit: 160 });
    inputSeq = result.seq || inputSeq;
    for (const event of result.events || []) {
      applyInput(event);
    }
  } catch (_) { /* 宿主未就绪时静默重试 */ }
}

async function pollActions() {
  try {
    const result = await call('kuro_poll_actions', { after: actionSeq });
    actionSeq = result.seq || actionSeq;
    for (const action of result.actions || []) {
      // 带 target 的动作只给那只猫处理（喂猫条 / 摸头），否则喂一只等于喂全部。
      if (action.target && PET.catId && action.target !== PET.catId) continue;
      // 场景是 3D 引擎独有的，大肥鱼跑的是上游 2D 引擎，别把 scene:* 当表情消费。
      if (action.action.startsWith('scene:') || action.action === 'cup') continue;
      if (action.action.startsWith('feed:')) {
        // 上游大肥鱼原版不吃 Churu，但插件新增的固体零食也能嚼。
        feed(action.action.slice(5));
      } else if (action.action === 'peek:on' || action.action === 'peek:off') {
        // 主排布会跳过 dafeiyu 窗口，收到贴边广播必须自己贴边/复位。
        applyPeekMode(action.action === 'peek:on', { moveWindow: true });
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

// 音效只从显示中的猫发出；native 查不到窗口时退回页面可见性。
async function pollVisibility() {
  if (!driver) return;
  try {
    const result = await call('kuro_window_visible', { title: PET.title });
    driver.setAudioVisible(result?.available ? !!result.visible : !document.hidden);
  } catch (_) {
    driver.setAudioVisible(!document.hidden);
  }
}

// ── 交互 ──────────────────────────────────────────────────────────────────
canvas.addEventListener('pointermove', (event) => {
  const rect = canvas.getBoundingClientRect();
  const nx = (event.clientX - rect.left) / rect.width;
  const ny = (event.clientY - rect.top) / rect.height;
  driver?.onMouseMove(nx, ny);
  driver?.windowCursor(nx, ny, !!driver?.hitTest(event.clientX, event.clientY));
  if (driver?.treatActive()) driver.treatPointer(event.clientX, event.clientY, treatSqueezing);
  drag.move(event);
});

canvas.addEventListener('pointerdown', (event) => {
  if (event.button === 2) return;
  if (driver?.treatActive()) {
    treatSqueezing = true;
    driver.treatPointer(event.clientX, event.clientY, true);
    return;
  }
  drag.down(event);
});

function finishDrag() {
  if (treatSqueezing) {
    treatSqueezing = false;
    driver?.treatPointer(0, 0, false);
    return;
  }
  drag.up();
}
canvas.addEventListener('pointerup', finishDrag);
canvas.addEventListener('pointercancel', finishDrag);

canvas.addEventListener('contextmenu', (event) => {
  event.preventDefault();
  if (!menu.hidden) {
    menu.hidden = true;
    return;
  }
  resetPetMenu(menu);
  showPetMenuAt(menu, event);
});
document.addEventListener('pointerdown', (event) => {
  if (!menu.hidden && !menu.contains(event.target) && event.target !== canvas) menu.hidden = true;
});
menu.addEventListener('click', async (event) => {
  // 二级菜单导航：只翻页、不关闭菜单，也不触发动作。
  const nav = event.target?.dataset?.nav;
  if (nav) {
    goPetMenuPage(menu, nav === 'back' ? 'root' : nav);
    return;
  }
  const action = event.target?.dataset?.action;
  if (!action) return;
  menu.hidden = true;
  try {
    if (action.startsWith('mood:')) driver?.mood(action.slice(5));
    else if (action.startsWith('feed:')) feed(action.slice(5));
    else if (action === 'peek:toggle') {
      // 右键菜单只影响本猫；applyPeekMode 已把覆盖写进 native。
      applyPeekMode(!peekMode, { moveWindow: true });
    }
    else if (action === 'pause') await togglePauseGuard();
    else if (action === 'reset-pos') await resetPetPositions(PET.title);
    else if (action === 'hide') {
      driver?.setAudioVisible(false);
      await hideSelfPet();
    }
    else if (action === 'close') await closeSelfPet();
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
  // 智能穿透：dafeiyu 的 hitTest 只在贴边时命中，常态用固定盒覆盖猫身。
  // 盒随 renderScale 左右/上下移动：scale≥1 时猫居中偏左，scale=0.5 时偏右下。
  // 旧盒 [0.18,0.20,0.82,0.82] 左边空拦一大片、底边又漏掉小 scale 时的猫脚；
  // [0.28,0.18,0.83,0.86] 覆盖全范围又不浪费透明区，减少可交互面积。
  smartClick = createSmartClick({
    title: PET.title,
    canvas,
    fixedBox: [0.28, 0.18, 0.83, 0.86],
  });
  // 上游原版状态气泡（大肥鱼 2D 引擎同样支持）。
  bubbles = installAgentBubble({
    bubbleEl,
    getTarget: () => driver,
    is3D: () => false,
    allowSound: () => state.settings?.sound !== false && !state.settings?.muted,
    stageHeight: () => 440,
    keyboardLayout: () => String(state.settings?.keyboardLayout || '65'),
    headphonesOn: () => Boolean(state.settings?.headphone),
    catBreed: () => 'dafeiyu',
    peekEdge: () => (peekMode ? 'right' : 'none'),
    onBubbleAppear: () => { void raiseWindow(); },
  });
  resize();
  // 贴边状态由 refreshState 从 native 读逐猫覆盖，不再用 localStorage 全局值。
  await refreshState();
  if (peekMode) setTimeout(() => void arrangePeekFor2D([PET.catId]), 180);
} catch (error) {
  showTip(`上游 2D 引擎加载失败：${error.message}`, 0);
}
onThemeChange(() => applyTheme());
// 贴边不再走 localStorage：逐猫覆盖在 native，refreshState 1.5s 内同步。
setInterval(pollInput, 40);
setInterval(pollActions, 200);
setInterval(pollCursor, 50);
setInterval(pollVisibility, 400);
setInterval(refreshState, 1500);
applyTheme();
