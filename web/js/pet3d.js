/**
 * 3D 宠物窗口：用上游真实的 catEngine3d 渲染，OTools native 提供输入状态。
 */
import {
  applyTheme, arrangePeekWindows, call, catIdFromWindowId, catsTopToBottom, closeSelfPet,
  createHostRightClick, createPetDrag, createSmartClick, currentPet,
  effectivePeekMode, hideSelfPet, hostInvoke, onThemeChange, openPet, petWindowGeometry,
  raiseWindow, resetPetPositions, roamWindowStep, setAlwaysOnTop, setCatPeekMode, setClickThrough,
  setPlatformOs, showPetMenuAt, showSelfPet, toError, isTransientBackendError, startPoller,
  windowBounds, resetPetMenu, goPetMenuPage, playMeow,
} from './bridge.js?v=52';
import { installPet3D } from './pet3d-engine.js?v=52';
import { installAgentBubble } from './agent-bubble-engine.js?v=52';

// 多猫模式：URL ?cat=<id> 决定本窗口渲染谁；不带 cat 的历史窗口跟随全局 activeCat。
const PET = currentPet();

const canvas = document.getElementById('cat3d');
const menu = document.getElementById('pet-menu');
const tip = document.getElementById('tip');
const bubbleEl = document.getElementById('agent-bubble');

let driver = null;
let bubbles = null;
let smartClick = null;
let hostRightClick = null;
// 探头离开滞回起点：贴边猫头盒边界的 inside 判定会高频抖动，不能一次
// cursor-outside 就清 peekHoveredNow，否则探头刚起来就被抹掉（"不灵"）。
let peekLeaveAt = 0;
const PEEK_LEAVE_GRACE_MS = 300;
let state = { cat: null, settings: {}, privacy: false };
let inputSeq = 0;
let actionSeq = 0;
// 只播种一次：新窗口的轮询起点必须是「当前队尾」，否则会把历史动作重放一遍
// （「召唤全部」时每只猫都会把之前那条 feed 再演一次，全部张嘴要猫条）。
let seqSeeded = false;
let pressed = new Set();
// 多猫踢球场景需要把本窗口的屏幕位置映射到共同球场；native 不可用时返回 null。
window.__kurocatScreen = () => windowBounds(PET.title);

// 贴边时把猫拖出来即视为退出贴边：只切回常态姿态，窗口留在用户拖到的位置。
// 这次拖动若是从贴边状态开始的，放手时不要再吸附回去（否则拖不出来）。
let dragStartedPeeking = false;
const drag = createPetDrag({
  title: PET.title,
  onTap: () => driver?.tap('head'),
  onDragStart: () => {
    // 拖动真正生效时点亮边缘发光，给用户一个明确反馈。
    document.body.classList.add('kuro-dragging');
    if (!peekMode) return;
    dragStartedPeeking = true;
    applyPeekMode(false);
    showTip('已退出贴边 · 猫咪恢复常态', 1800);
  },
  onDragEnd: () => {
    document.body.classList.remove('kuro-dragging');
    const skip = dragStartedPeeking;
    dragStartedPeeking = false;
    if (!skip) void autoPeekAtEdge();
    else void arrangePeekWindows('right', {}, {
      renderScale: state.settings?.scale,
      excludeCats: [PET.catId],
    });
  },
});
let hookEnsured = false;
// 输入来源：'host'（otools.input，宿主装一份钩子）| 'native'（插件自己的钩子）| 'none'
let inputSource = 'none';
let inputSub = null;
let ready = false;
let handingOffToSprite = false;
let treatSqueezing = false;
// 贴边收缩状态由 Panel 与所有宠物窗共享；猫的侧趴动作由上游引擎负责。
let peekMode = false;

// ── 联动报数：每只猫报一个数，按屏幕从上往下依次 1,2,3… ────────────────
// 报数期间禁止智能穿透自动清 hover，否则探头刚触发就被 tick 的 onLeave 抹掉。
let counting = false;
let countTimer = null;
let countPeekHeld = false;

/** 贴边时报一个数字：模拟鼠标移过，触发一次探头；报完数字后复位。 */
function countPeekOnce() {
  if (!peekMode || !driver) return;
  countPeekHeld = true;
  const rect = canvas.getBoundingClientRect();
  const relX = 0.76; // 3D 贴边猫头中心在窗口约 76% 处
  const relY = 0.54;
  driver.pointerMove?.(rect.left + relX * rect.width, rect.top + relY * rect.height, true, true);
  driver.windowCursor?.(relX, relY, true);
  // 600ms 后松手，让探头弹簧回落；期间 onLeave 被 countPeekHeld 拦住不清。
  setTimeout(() => {
    countPeekHeld = false;
    if (peekMode && !counting) driver?.windowCursor?.(0.5, 0.5, false);
  }, 600);
}

function stopCounting() {
  counting = false;
  countPeekHeld = false;
  if (countTimer) { clearTimeout(countTimer); countTimer = null; }
  bubbles?.say?.('');
  if (peekMode) driver?.windowCursor?.(0.5, 0.5, false);
}

/** 本猫报一个数字（气泡 + 贴边探头），短暂停留后收起。 */
function sayCountNumber(n) {
  if (!bubbles) return;
  stopCounting();
  counting = true;
  const number = Math.max(1, Math.min(99, Number(n) || 1));
  bubbles?.say?.(String(number), 1000);
  // 报数喵叫：尊重用户的静音设置。数字微微抬高音调，形成上行报数感。
  playMeow(number, state.settings?.sound === false || !!state.settings?.muted);
  // 复用编程助手气泡的置顶机制：报数窗口提到最前，否则贴边多猫窗口互相盖，
  // 气泡虽在 DOM 里却被上方猫窗口挡住（和状态气泡 onBubbleAppear 同理）。
  void raiseWindow();
  if (peekMode) countPeekOnce();
  countTimer = setTimeout(() => { if (counting) stopCounting(); }, 1100);
}

/**
 * 菜单点「报数」：按屏幕从上往下给每只猫派一个数字（第1只报1、第2只报2…），
 * 依次 push 带 target 的动作，让气泡一只接一只冒出来，而不是同时报。
 */
async function startCountBroadcast() {
  try {
    const ordered = await catsTopToBottom();
    if (!ordered.length) { showTip('还没有猫咪可以报数', 2200); return; }
    for (let i = 0; i < ordered.length; i++) {
      await call('kuro_trigger_action', {
        action: `count:say|${i + 1}`,
        target: ordered[i],
      });
      // 隔一小段时间再派下一个，形成「从上往下依次报数」的节奏。
      if (i < ordered.length - 1) {
        await new Promise((resolve) => setTimeout(resolve, 700));
      }
    }
    showTip(`从上往下 ${ordered.length} 只猫依次报数`, 2200);
  } catch (_) { /* 忽略 */ }
}

// 贴边时猫头左耳/脸颊有一部分不在引擎 raycast 的 petMeshes 里，但像素确实可见。
// 只看 raycast 会出现"明明点在猫脸上却穿过去、拖不动"。这个包围盒只覆盖露在
// 屏幕里的头部，不把隐藏身体整片变成可点区。
function inPeekHeadBox(clientX, clientY) {
  if (!peekMode) return false;
  const rect = canvas.getBoundingClientRect();
  if (rect.width < 4 || rect.height < 4) return false;
  const relX = (clientX - rect.left) / rect.width;
  const relY = (clientY - rect.top) / rect.height;
  // 上限必须小于「相邻猫窗口错位量」(78/460≈0.17)：宽到 0.70 时上排那只
  // 猫也会命中同一屏幕点，结果拖到的是上排猫。0.63 只留黑猫/当前猫的头部。
  // 垂直放宽到 0.40~0.70：实测右键点 relY≈0.45 正好卡在旧下边界，raycast 抖动
  // 一下就判 outside → 窗口切穿透 → 右键穿到桌面（"菜单经常失灵"）。垂直放宽
  // 不会抢上排猫——它们是纵向错位、横向同一列，靠上面的 relX 上限区分。
  return relX >= 0.62 && relX <= 0.90 && relY >= 0.40 && relY <= 0.70;
}
// 比 inPeekHeadBox 更紧的「可见头核心盒」：只用于窗口刚脱离穿透时主动喂指针的
// overCat 判定。点击/拖动仍用宽松的 inPeekHeadBox（左耳/脸颊有 raycast 漏掉的
// 可见像素），但探头/摸头必须更严格，否则光标停在头盒边缘透明区就触发探头。
function inPeekHeadCore(clientX, clientY) {
  if (!peekMode) return false;
  const rect = canvas.getBoundingClientRect();
  if (rect.width < 4 || rect.height < 4) return false;
  const relX = (clientX - rect.left) / rect.width;
  const relY = (clientY - rect.top) / rect.height;
  return relX >= 0.68 && relX <= 0.87 && relY >= 0.44 && relY <= 0.66;
}
// 单点 raycast 在猫头边缘（左耳/脸颊、贴边侧趴的网格边界）会漏判，光标其实
// 压在可见像素上却返回 false。对光标周围做小幅邻域采样，任一命中就算碰到猫：
// 比固定头盒贴合真实猫身，不会像 v48 那样把盒内透明区也误触发探头。
function hitTestCatNear(clientX, clientY) {
  if (driver?.hitTest?.(clientX, clientY)) return true;
  const rect = canvas.getBoundingClientRect();
  if (rect.width < 4 || rect.height < 4) return false;
  const dx = Math.max(8, Math.round(rect.width * 0.02));
  const dy = Math.max(8, Math.round(rect.height * 0.02));
  for (const [ox, oy] of [[-dx, 0], [dx, 0], [0, -dy], [0, dy], [-dx, -dy], [dx, -dy], [-dx, dy], [dx, dy]]) {
    if (driver?.hitTest?.(clientX + ox, clientY + oy)) return true;
  }
  return false;
}
/**
 * 普通模式猫身宽松命中盒。上游逐点 raycast 在呼吸/睡眠/尾巴摆动时会抖动，
 * 只靠它会让窗口在「移到猫身上→按下」之间切回穿透，表现就是必须停一下才能拖。
 * 这里给一个保守的躯干盒（不是整窗），覆盖可见猫身的大部分区域；
 * 多猫重叠时仍由贴边头盒 + raiseWindow 保证点到的就是指向的那只。
 */
function inNormalBodyBox(clientX, clientY) {
  if (peekMode) return false;
  const rect = canvas.getBoundingClientRect();
  if (rect.width < 4 || rect.height < 4) return false;
  const relX = (clientX - rect.left) / rect.width;
  const relY = (clientY - rect.top) / rect.height;
  return relX >= 0.28 && relX <= 0.92 && relY >= 0.24 && relY <= 0.90;
}

function kuroHitTest(clientX, clientY) {
  return inPeekHeadBox(clientX, clientY)
    || inNormalBodyBox(clientX, clientY)
    || !!driver?.hitTest?.(clientX, clientY);
}

// 自由模式：猫在画布里自己走；空闲够久时窗口也带着猫在屏幕上慢慢换位置。
// 用户一有真实键鼠输入就停下，避免猫窗乱跑干扰工作。
const ROAM_IDLE_MS = 12000;
let roamLastInputAt = Date.now();
let roamNextAt = Infinity;
let roamTimer = null;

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

/**
 * 原生后端不可用的提示。宿主重载原生库（发版/热更新）期间的瞬时拒绝码几秒就恢复，
 * 用短提示自动消失即可；只有真正的后端故障才用永久气泡，且恢复后由 refreshState 清除。
 */
let backendErrorSticky = false;
function showBackendError(error) {
  if (isTransientBackendError(error)) {
    showTip('猫咪重新加载中，稍候…', 1500);
    return;
  }
  backendErrorSticky = true;
  showTip(`原生后端未就绪：${toError(error).message}`, 0);
}
function clearBackendError() {
  if (!backendErrorSticky) return;
  backendErrorSticky = false;
  tip.style.opacity = '0';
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
    syncClickThrough();
    setAlwaysOnTop(settings.alwaysOnTop !== false);
    applyMacosDisplayMode(settings.macosDisplayMode);
    // 大肥鱼在上游没有 3D 版本，由 Panel 直接开独立 2D 引擎窗；
    // 这里只做兜底：万一被误开进 3D 窗，转去上游完整 2D 引擎窗口。
    if (state.cat?.id === 'builtin-dafeiyu') {
      if (!handingOffToSprite) {
        handingOffToSprite = true;
        await closeSelfPet();
        await openPet('sprite', PET.catId);
      }
      return;
    }
    // 逐猫贴边：覆盖优先，没设过才跟随全局。状态写回 native 后，其它猫窗下次
    // 轮询就能看到；因为本地切换时已经把覆盖写进 native，不会再出现「拖出来又被
    // 贴回去」的闪动（旧版只读全局才会打架）。
    const wanted = effectivePeekMode(PET.catId, settings);
    if (!peekSynced) {
      peekSynced = true;
      if (wanted !== peekMode) applyPeekMode(wanted, { persist: false });
      // 启动时若持久化状态是贴边，重新摆一次位：重启恢复的窗口坐标可能是旧版本
      // 算出来的（屏幕外/留一段缝），必须按当前落位逻辑重排，猫头才正好贴边。
      // persist:false 避免又把同样的状态写回去。
      if (wanted) setTimeout(() => applyPeekMode(true, { moveWindow: true, persist: false }), 260);
    } else if (wanted !== peekMode) {
      applyPeekMode(wanted, { moveWindow: true, persist: false });
    }
    if (driver) {
      driver.applySettings(settings);
      driver.setCat(state.cat, false);
      driver.privacy(state.privacy);
    }
    // AI 编程伴侣气泡：上游原版 AgentCompanionController，状态来自 native 状态服务。
    if (bubbles && settings.showStatusBubble !== false) {
      // kuro_state.statuses 是 status::snapshot() 的快照对象 {statuses, lastEvent}；
      // 直接把对象传给上游气泡的 for...of 会抛「{} is not iterable」。
      const snapshots = Array.isArray(next.statuses)
        ? next.statuses
        : (next.statuses?.statuses || []);
      // 多猫上屏时同一条 Agent 状态只归一只猫：native 侧随机派了 owner，
      // 这里过滤掉不属于本窗口的，避免几只猫同时弹同一个气泡。
      bubbles.sync(snapshots.filter((item) => !item?.owner || item.owner === PET.catId));
    }
    if (!hookEnsured) {
      hookEnsured = true;
      void setupInput(next.hook, settings);
    }
    // 后端已从重载/故障中恢复：清掉之前挂着的永久错误气泡。
    clearBackendError();
    if (!ready) {
      ready = true;
      showTip('拖动移动 · 点头摸摸 · 右键菜单');
    }
  } catch (error) {
    showBackendError(error);
  }
}

/**
 * 输入来源：优先用宿主的 `otools.input`（apiVersion >= 13）——宿主只装一份系统钩子，
 * macOS 的「输入监控」权限也只需要授权一次。老宿主回落到插件自己的 native 钩子。
 */
async function setupInput(hook, settings) {
  const api = window.otools;
  if ((Number(api?.apiVersion) || 0) >= 13 && api?.input) {
    try {
      inputSub = await api.input.subscribe(['key', 'mouse'], (events) => {
        if (!events?.length) return;
        roamLastInputAt = Date.now();
        stopRoamWindow();
        if (state.settings?.captureInput === false) return;
        void handleBatch(events);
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

function applyInput(event, opts = {}) {
  if (!driver) return;
  const sound = opts.sound !== false;
  roamLastInputAt = Date.now();
  stopRoamWindow();
  // 上游气泡：真实输入时打断虚拟打字，避免和用户的按键撞在一起。
  bubbles?.notifyRealUserInput();
  if (event.kind === 'key') {
    if (event.down) {
      pressed.add(event.code);
      if (pressed.has(17) && pressed.has(16) && event.code === 80) {
        pressed.clear();
        togglePause();
        return;
      }
      driver.keyDown(event.code, false, sound);
    } else {
      pressed.delete(event.code);
      driver.keyUp(event.code, sound);
    }
  } else if (event.kind === 'mouse' && event.down) {
    driver.mouseDown('left');
    setTimeout(() => driver.mouseUp('left'), 90);
  }
}

/**
 * 多猫上屏时同一次按键只让前 N 只猫发声（N = 设置 keySoundPlays，默认 1）。
 * 每批输入问一次 native，拿到「这批里哪些按键归我发声」，再一次 IPC 不挡动画。
 */
async function claimSounds(events) {
  const downs = events.filter((event) => event.kind === 'key' && event.down).map((event) => event.code);
  if (!downs.length) return null;
  try {
    const flags = await call('kuro_sound_claim', { keys: downs, from: PET.catId });
    return Array.isArray(flags) ? flags : null;
  } catch (_) {
    return null;
  }
}

async function handleBatch(events) {
  if (!events?.length) return;
  const flags = await claimSounds(events);
  let index = 0;
  for (const event of events) {
    let sound = true;
    if (flags && event.kind === 'key' && event.down) sound = flags[index++] !== false;
    applyInput(event, { sound });
  }
}

async function pollInput() {
  // 宿主输入是推送式的，不需要轮询
  if (inputSource === 'host') return;
  if (!driver || state.settings?.captureInput === false) return;
  try {
    const result = await call('kuro_poll_input', { after: inputSeq, limit: 200 });
    inputSeq = result.seq || inputSeq;
    await handleBatch(result.events || []);
  } catch (_) { /* 重试 */ }
}

const SCENE_LABELS = {
  keyboard: '场景：键盘陪伴',
  cupPush: '场景：偷推杯子 · 你一动它就装无辜',
  yarn: '场景：玩毛线球 · 你一动它就装无辜',
  mouse: '场景：捉老鼠 · 扑中还是扑空看运气',
  free: '自由模式：小猫自己跑 · 空闲时连窗口一起慢慢逛，你一动就停',
  fishing: '场景：钓鱼 · 等 14~20 秒才有鱼咬钩，五种鱼轮流进鱼篓',
  ski: '场景：滑雪 · 六种障碍随机落下，小猫自己左右闪避',
  soccer: '场景：一起踢球 · 多猫共享同一颗球，球到脚边就伸爪踢',
  sleep: '场景：猫窝睡觉 · 钻进窝里轻轻呼吸，你一操作就惊醒抬头',
  laser: '场景：追激光笔 · 红点乱窜，靠近就伸爪扑，扑空就跳走',
  treeClimb: '场景：爬树 · 一节节扒上树蹲在树杈上，你一操作就慌张滑下来',
};

function stopRoamWindow() {
  if (!roamTimer) return;
  clearInterval(roamTimer);
  roamTimer = null;
}

async function startRoamWindow() {
  if (roamTimer) return;
  const dx = Math.round((Math.random() * 2 - 1) * 180);
  const dy = Math.round((Math.random() * 2 - 1) * 120);
  const steps = 18;
  let done = 0;
  let sending = false;
  roamTimer = setInterval(async () => {
    if (sending) return;
    done += 1;
    if (done > steps || !driver || peekMode || driver.currentScene() !== 'free' || drag.active) {
      stopRoamWindow();
      return;
    }
    sending = true;
    try {
      await roamWindowStep(PET.title, Math.round(dx / steps), Math.round(dy / steps));
    } finally {
      sending = false;
    }
  }, 70);
}

function updateFreeRoam() {
  if (!driver || peekMode || driver.currentScene() !== 'free' || drag.active || driver.treatActive?.()) {
    stopRoamWindow();
    return;
  }
  if (Date.now() - roamLastInputAt < ROAM_IDLE_MS) {
    stopRoamWindow();
    return;
  }
  if (roamTimer || Date.now() < roamNextAt) return;
  roamNextAt = Date.now() + 6000 + Math.random() * 5000;
  void startRoamWindow();
}

function applyScene(name) {
  if (!driver) return;
  const scene = driver.switchScene(name);
  if (scene === 'free') roamNextAt = Date.now() + 1200;
  else {
    stopRoamWindow();
    roamNextAt = Infinity;
  }
  showTip(SCENE_LABELS[scene] || '场景：键盘陪伴', 2600);
}
function applyAutoScene(on) {
  if (!driver) return;
  driver.setAutoScene(on);
  showTip(on ? '空闲自动轮换：开' : '空闲自动轮换：关', 1800);
}

/**
 * 统一决定鼠标穿透策略：
 * - 用户开了「整窗穿透」或处于贴边模式 → 走宿主整窗开关，停掉智能穿透；
 * - 否则 → 关掉整窗穿透，启用智能穿透（透明区穿、猫身可点）。
 * 两个开关必须互斥，否则宿主的整窗穿透会和 native 动态样式打架。
 */
function syncClickThrough() {
  const wholeWindow = !!state.settings?.clickThrough;
  if (!smartClick) {
    setClickThrough(wholeWindow);
    return;
  }
  // 菜单打开期间 smartClick 已 suspend 并把整窗设成可交互。刷新状态/贴边应用
  // 都会再调到这里，绝不能把窗口重新设回穿透，否则菜单看得见却点不动。
  if (smartClick.suspended) return;
  if (wholeWindow) {
    // 用户显式开了「整窗穿透」：整窗穿透 + 停掉智能轮询。
    setClickThrough(true);
    smartClick.stop();
  } else if (!smartClick.running) {
    // 智能穿透：只在「尚未运行」时设一次初始整窗穿透（保证 840×922 透明窗
    // 启动瞬间不挡软件）并启动 tick。之后窗口的可交互/穿透完全由 tick 管理。
    // ⚠️ 绝不能每次 refreshState（每 1.5s）都在这里 setClickThrough(true)：
    // tick 刚把光标下的猫设成可交互，这里又打回穿透，而 tick 的 lastThrough
    // 缓存还停在 false → 去重后不再纠正 → 猫身上一直穿透 → 点不到猫。
    setClickThrough(true);
    smartClick.start();
  }
  // smartClick.running 时什么都不做：窗口状态归 tick 全权管。
}

/** 贴边收缩：只切引擎姿态；窗口摆位由调用方（Panel 或右键菜单）负责。 */
function applyPeekMode(on, { moveWindow = false, persist = true } = {}) {
  const next = Boolean(on);
  peekLog(`applyPeekMode(${next}) peekMode=${peekMode} driver=${!!driver} moveWindow=${moveWindow}`);
  if (peekMode === next && !moveWindow) return;
  peekMode = next;
  // 唯一写入口：写「本猫」的贴边覆盖；面板的全局开关由 Panel 单独写。
  if (persist) void setCatPeekMode(PET.catId, next);
  if (next) stopRoamWindow();
  driver?.setPeekEdge(next ? 'right' : 'none');
  // 贴边时必须能收到 pointermove，否则鼠标移过去猫不会冒出来。
  syncClickThrough();
  bubbles?.relayout();
  if (moveWindow) {
    if (next) {
      void arrangePeekWindows('right', {}, { renderScale: state.settings?.scale }).then((result) => {
        const w = result?.windows?.[0];
        const s = result?.screen;
        // 调试信息默认不显示：只有打开「调试提示」开关才附带屏幕/落位/窗口尺寸。
        const debug = !!state.settings?.debugHints;
        const detail = debug && w && s
          ? ` · 屏幕 ${s.w}×${s.h} · 落位 ${w.x},${w.y} · 窗 ${w.w}×${w.h}`
          : '';
        showTip(`已贴到屏幕右边缘${detail}`, 4200);
      });
    } else {
      void resetPetPositions(PET.title);
      showTip('已从屏幕边缘恢复', 2400);
    }
  }
}

// ── macOS 显示策略 ────────────────────────────────────────────────────────
// all：任何屏幕都显示；desktop：只在桌面 Space 显示（全屏程序盖住）；
// peek：桌面原样，检测到全屏程序就临时贴边，退出全屏再恢复。
function peekLog(message) {
  try {
    hostInvoke('tools_webview_log', { message: `[kurocat-peek] ${message}` }).catch(() => {});
  } catch (_) { /* 忽略 */ }
}

let peekSynced = false;

let displayMode = 'all';
let fullscreenTimer = null;
let fullscreenActive = false;
let hiddenByFullscreen = false;

function stopFullscreenWatch() {
  if (fullscreenTimer) {
    fullscreenTimer();
    fullscreenTimer = null;
  }
}

/**
 * 三档显示策略的执行器。
 *
 * - all：什么都不做（宿主默认让浮层跟随所有 Space，含全屏程序之上）
 * - desktop：切到全屏程序就藏起来，回到桌面再放出来
 * - peek：切到全屏程序就临时贴边，退出全屏恢复
 *
 * `desktop` 不能只靠 NSWindowCollectionBehavior：浮层是 NSPanel + floating level，
 * 去掉 FullScreenAuxiliary 之后 macOS 仍然可能把它留在全屏 Space 上。所以
 * collectionBehavior 只是第一层，真正的开关是「检测到全屏就 hide」。
 */
async function tickFullscreen() {
  const api = window.otools?.window;
  if (!api?.fullscreenActive) return;
  const active = await api.fullscreenActive().catch(() => null);
  if (active === null || active === fullscreenActive) return;
  fullscreenActive = active;
  // 状态变化时记录：便于确认宿主全屏判定是否生效、隐藏/恢复是否执行。
  peekLog(`display mode=${displayMode} fullscreen=${active} hidden=${hiddenByFullscreen}`);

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
  fullscreenTimer = startPoller(tickFullscreen, 1500);
}

function applyMacosDisplayMode(value) {
  const next = ['all', 'desktop', 'peek'].includes(value) ? value : 'all';
  if (displayMode === next) return;
  const previous = displayMode;
  displayMode = next;

  // 第一层：跨 Space 行为（宿主改 NSWindowCollectionBehavior）
  const api = window.otools?.window;
  if (api?.spaceBehavior) {
    api.spaceBehavior(next === 'desktop' ? 'desktop' : 'all').catch(() => {});
  }

  // 第二层：按全屏状态实际藏/贴边
  if (next === 'all') {
    stopFullscreenWatch();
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

/** 拖到屏幕右边缘附近就自动贴边；用 Panel 同一份全局状态，其它猫会跟着排过去。 */
/** 当前窗口的几何（物理像素），统一走 bridge 的宿主测量，native 只做老宿主兜底。 */
async function windowGeometry() {
  const geometry = await petWindowGeometry();
  if (geometry) return geometry;
  const bounds = await windowBounds(PET.title).catch(() => null);
  return bounds?.available ? bounds : null;
}

async function autoPeekAtEdge() {
  if (peekMode) return;
  const bounds = await windowGeometry();
  if (!bounds?.available) return;
  const winGap = Number(bounds.screen?.w) - (Number(bounds.x) + Number(bounds.w));
  // ⚠️ 必须按「猫头」而不是「窗口右缘」判定。猫头在窗口约 76% 处，
  // 窗口右缘还差 96px 到屏幕边时，猫头其实离边缘还有 200px 左右，用户会觉得太早。
  const headFrac = 0.76;
  const headGap = Number(bounds.screen?.w)
    - (Number(bounds.x) + headFrac * Number(bounds.w));
  peekLog(`edge-check winGap=${winGap} headGap=${headGap} win=${bounds.x},${bounds.y} ${bounds.w}x${bounds.h} `
    + `screen=${bounds.screen?.w}x${bounds.screen?.h}`);
  // 猫头距离屏幕右缘 24px 内才贴边；负数表示猫头已经越过边缘。
  // 贴边状态由函数开头 peekMode 挡住，不会反复触发。
  if (!Number.isFinite(headGap) || headGap > 24) return;
  applyPeekMode(true, { moveWindow: true });
  showTip('已贴到屏幕右边缘 · 拖动猫咪可退出', 2400);
}

function feed(kind) {
  if (!driver) return;
  driver.startTreat(kind);
  const tips = {
    driedfish: '小鱼干：猫会叼住慢慢嚼，尾巴一摆一摆',
    kibble: '猫粮：低头对着碗一粒粒啃，碗里会逐渐变少',
  };
  showTip(tips[kind] || '把猫条移到嘴边，按住左键挤 · 久不挤猫会拍爪', 4200);
}

async function pollActions() {
  if (!driver) return;
  try {
    const result = await call('kuro_poll_actions', { after: actionSeq });
    actionSeq = result.seq || actionSeq;
    for (const action of result.actions || []) {
      // 带 target 的动作只给那只猫处理（喂猫条 / 摸头），否则喂一只等于喂全部。
      if (action.target && PET.catId && action.target !== PET.catId) continue;
      if (action.action.startsWith('count:say')) {
        // 联动报数：每只猫只报自己那一个数字（从上往下 1,2,3…），target 已定向。
        const number = Number(String(action.action).split('|')[1]) || 1;
        sayCountNumber(number);
      } else if (action.action.startsWith('count:go')) {
        // 兼容旧格式（随机一只猫连报）：临时自检/旧广播可能还在用。
        const total = Number(String(action.action).split('|')[1]) || 1;
        sayCountNumber(total);
      } else if (action.action === 'switch') {
        driver.setCat(state.cat, true);
      } else if (action.action.startsWith('feed:')) {
        // 猫条走上游原版 Churu；小鱼干/猫粮复用同一状态机但换成对应道具和动作。
        feed(action.action.slice(5));
      } else if (action.action === 'peek:on' || action.action === 'peek:off') {
        const on = action.action === 'peek:on';
        peekLog(`action ${action.action} cat=${PET.catId} (独立贴边)`);
        applyPeekMode(on);
        // 每只猫都能单独贴边/退出；重排时只摆仍在贴边的猫，退出后不留空档。
        void arrangePeekWindows('right', {}, {
          renderScale: state.settings?.scale,
          ...(on ? { includeCats: [PET.catId] } : { excludeCats: [PET.catId] }),
        });
      } else if (action.action.startsWith('interaction:start|')) {
        // 互动场景：主猫窗口跑场景并渲染幽灵猫，成员猫窗口收起自己
        const [, scene, host, members] = action.action.split('|');
        if (host === PET.catId) {
          const list = String(members || '').split(',').filter(Boolean)
            .map((id) => ({ id }));
          driver.setGhostCats(list);
          driver.switchScene(scene || 'soccer');
          showTip(`一起玩：${list.length + 1} 只猫在场上`, 3200);
        } else {
          void hideSelfPet();
        }
      } else if (action.action.startsWith('interaction:end|')) {
        const host = action.action.split('|')[1] || '';
        if (host === PET.catId) {
          driver.setGhostCats([]);
          showTip('互动结束', 2200);
        } else {
          void showSelfPet();
        }
      } else if (action.action.startsWith('scene:auto:')) {
        applyAutoScene(action.action.slice('scene:auto:'.length) === 'on');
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

// 音效只从「看得见的猫」发出：右键隐藏窗口后 native 查到 IsWindowVisible=false，
// 立刻静音；重新召唤回来再恢复。native 不可用时退回页面可见性判断。
async function pollVisibility() {
  if (!driver) return;
  try {
    const result = await call('kuro_window_visible', { title: PET.title });
    const visible = result?.available ? !!result.visible : !document.hidden;
    driver.setAudioVisible(visible);
  } catch (_) {
    driver.setAudioVisible(!document.hidden);
  }
}

async function togglePause() {
  try {
    if (inputSource === 'host') {
      const status = await window.otools.input.status();
      await window.otools.input.pause(!status.paused);
      showTip(status.paused ? '已恢复监听' : '已暂停监听', 1800);
      return;
    }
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
  // 引擎的贴边探头/摸头采样入口：必须把真实指针喂给 onPointerMove，
  // 它内部才会 raycast petMeshes 并置 peekHoveredNow。只喂 windowCursor 不够。
  driver?.pointerMove?.(event.clientX, event.clientY, true, true);
  driver?.windowCursor(relX, relY, kuroHitTest(event.clientX, event.clientY));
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
  // 鼠标已经捕获：先给一圈微光，超过阈值进入拖动后再加强。
  document.body.classList.add('kuro-pointer-down');
  // 按住即冻结智能穿透：拖动会实时移动窗口，不能再让 tick 用窗口位置判定
  // 把窗口切回穿透，否则 pointermove 到不了 webview，拖动一触即断。
  smartClick?.hold?.();
  drag.down(event);
});

function finishDrag() {
  document.body.classList.remove('kuro-pointer-down', 'kuro-dragging');
  if (treatSqueezing) {
    treatSqueezing = false;
    driver?.treatPointer(0, 0, false);
    smartClick?.release?.();
    return;
  }
  drag.up();
  smartClick?.release?.();
}
canvas.addEventListener('pointerup', finishDrag);
canvas.addEventListener('pointercancel', finishDrag);
// 指针在窗口外释放/窗口失焦时也要收掉发光与冻结，避免一直亮着、窗口一直可交互挡软件。
function clearDragGlow() {
  document.body.classList.remove('kuro-pointer-down', 'kuro-dragging');
  if (drag?.active) drag.up();
  smartClick?.release?.();
}
window.addEventListener('pointerup', clearDragGlow);
window.addEventListener('pointercancel', clearDragGlow);
window.addEventListener('blur', clearDragGlow);

/** 弹菜单的唯一入口：webview contextmenu 与宿主右键热区通知都走这里。 */
function openPetMenuAt(clientX, clientY) {
  peekLog(`CTXMENU recv hidden=${menu.hidden} peek=${peekMode} susp=${!!smartClick?.suspended} at=${Math.round(clientX)},${Math.round(clientY)}`);
  if (!menu.hidden) {
    // 同一次右键会同时触发 webview contextmenu 和多个重叠猫窗的宿主热区通知。
    // 菜单已经打开时一律忽略，不再 toggle-close；关闭只走菜单里的关闭项。
    peekLog('CTXMENU ignored already open');
    return;
  }
  // 窗口可能还是穿透态（尤其宿主通知路径）：先挂起智能穿透并强制可交互，
  // 否则菜单看得见却点不到。
  smartClick?.suspend?.();
  resetPetMenu(menu);
  showPetMenuAt(menu, { clientX, clientY }, { preferLeft: !!peekMode });
}

canvas.addEventListener('contextmenu', (event) => {
  event.preventDefault();
  // 宿主热区已授权时完全交给宿主通知，避免 webview 与宿主各弹一次。
  if (hostRightClick?.active) return;
  openPetMenuAt(event.clientX, event.clientY);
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
    if (action === 'menu:close') return;
    if (action === 'count:start') {
      await startCountBroadcast();
    } else if (action === 'scene:auto:toggle') {
      applyAutoScene(!driver?.autoScene());
    } else if (action.startsWith('scene:auto:')) {
      applyAutoScene(action.slice('scene:auto:'.length) === 'on');
    } else if (action.startsWith('scene:')) {
      applyScene(action.slice('scene:'.length));
    } else if (action === 'cup') {
      applyScene(driver?.currentScene() === 'cupPush' ? 'keyboard' : 'cupPush');
    } else if (action.startsWith('mood:')) driver?.mood(action.slice(5));
    else if (action.startsWith('feed:')) feed(action.slice(5));
    else if (action === 'peek:toggle') {
      // 右键菜单只影响本猫；applyPeekMode 已经把覆盖写进 native。
      const next = !peekMode;
      applyPeekMode(next, { moveWindow: true });
      void arrangePeekWindows('right', {}, {
        renderScale: state.settings?.scale,
        ...(next ? { includeCats: [PET.catId] } : { excludeCats: [PET.catId] }),
      });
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
        await closeSelfPet();
        await openPet(engine, next.id);
      } else {
        await call('kuro_switch_cat', { id: next.id });
      }
    } else if (action === 'pause') await togglePause();
    else if (action === 'reset-pos') await resetPetPositions(PET.title);
    else if (action === 'panel') {
      await hostInvoke('request_panel_open_plugin', { pluginRef: 'otools-kurocat', silent: false, files: null });
    } else if (action === 'hide') {
      // 先静音再隐藏，避免这 400ms 轮询间隔里还在响。
      driver?.setAudioVisible(false);
      await hideSelfPet();
    }
    else if (action === 'close') await closeSelfPet();
  } catch (_) {}
  refreshState();
});

// ── 启动 ──────────────────────────────────────────────────────────────────
try {
  driver = installPet3D(canvas);
  // 宿主全局右键热区：透明窗 clickThrough 下 webview 收不到 contextmenu，
  // 改由宿主全局钩子命中猫身后通知。热区取「常态中心 ∪ 贴边右侧」的并集，
  // 精确判定交给 kuroHitTest，避免多猫重叠抢菜单。老宿主自动降级到 contextmenu。
  hostRightClick = createHostRightClick({
    hitTest: (x, y) => kuroHitTest(x, y),
    claim: async (ts) => call('kuro_claim_right_click', { ts }),
    onHit: (hit) => {
      // 右键热区通知到达时窗口可能还是穿透态：立刻唤醒，避免这次右键同时
      // 落到桌面（Finder 原生菜单）和猫咪菜单。
      void smartClick?.wake?.();
      openPetMenuAt(hit.clientX, hit.clientY);
    },
  });
  // 热区与智能穿透的可交互盒对齐：只有在窗口已经会脱离 click-through 的区域
  // 才让宿主通知弹菜单，避免右键落在透明区时同时触发桌面菜单。贴边头盒单独列。
  void hostRightClick.install([
    [0.28, 0.24, 0.92, 0.90],
    [0.62, 0.40, 0.90, 0.70],
  ]);
  // 智能穿透：采样猫身命中盒交给 native 钩子动态切窗口穿透。
  // 非 Windows 平台 native 侧 enabled 恒为 false，start() 会静默降级不影响。
  smartClick = createSmartClick({
    title: PET.title,
    canvas,
    hitTest: (clientX, clientY) => !!driver?.hitTest?.(clientX, clientY),
    // 采样命中盒仍用引擎 raycast；逐点判断再补一层「贴边可见头」包围盒：
    // 右边缘侧趴时左耳/脸颊有一部分不在 petMeshes 射线里，点在可见像素上却
    // 被判为 outside，表现为"贴边猫拖不动"。包围盒只覆盖露在屏幕里的那一块，
    // 避免把整只隐藏的身体都变成可点区。
    preciseHitTest: kuroHitTest,
    // 多猫贴边时命中盒会重叠：用逐点 hitTest 确认光标真的落在本猫身上，
    // 并在进入时把本窗提到最前，点到的就是用户指向的那只猫。
    preciseHit: true,
    // 窗口刚从穿透切成可交互时主动喂一次指针，触发贴边探头（否则光标已停在
    // 猫身上、不会有新的 pointermove）。
    onEnter: (clientX, clientY, rect) => {
      const relX = rect.width > 0 ? (clientX - rect.left) / rect.width : 0.5;
      const relY = rect.height > 0 ? (clientY - rect.top) / rect.height : 0.5;
      // ⚠️ 窗口刚从穿透切成可交互时光标已经停在猫身上，macOS 不会再补发
      // pointermove，必须主动喂一次。但「可交互盒」比真实猫头宽，之前写死
      // overCat=true 会让光标停在头盒边缘的透明区就触发探头/摸头。
      // 点击仍走宽松盒保证点得到；探头改用真实 raycast + 更紧的可见头核心盒。
      // 非贴边模式保持原行为（常态没有贴边探头误触发问题）。
      const overCat = !peekMode
        || hitTestCatNear(clientX, clientY)
        || inPeekHeadCore(clientX, clientY);
      if (overCat) peekLeaveAt = 0; // 重新碰到猫：取消待执行的清探头
      driver?.pointerMove?.(clientX, clientY, true, overCat);
      driver?.windowCursor(relX, relY, overCat);
    },
    // 离开后窗口会立刻 click-through，浏览器不会再发 pointermove；不主动清
    // peekHoveredNow 的话猫会一直保持探头，看起来像"没人碰自己探头"。
    // ⚠️ 但不能一次 outside 就清：贴边头盒边界的 inside 会高频抖动，刚触发
    // 的探头下一帧就被抹掉，表现就是"探头不灵"。连续 outside 超过 300ms
    // 才清；期间任何一次进入猫身都会把计时重置。
    // 联动报数期间是「模拟鼠标移过」的主动探头，不能被 tick 的 onLeave 抹掉。
    onLeave: () => {
      if (countPeekHeld) return;
      const now = Date.now();
      if (!peekLeaveAt) {
        peekLeaveAt = now;
        return;
      }
      if (now - peekLeaveAt < PEEK_LEAVE_GRACE_MS) return;
      driver?.windowCursor(0.5, 0.5, false);
      peekLeaveAt = 0;
    },
  });
  // 菜单打开时挂起智能穿透：光标移到菜单上已经离开猫身命中盒，不挂起的话
  // 窗口会被设成穿透，一级菜单点不动、二级菜单也悬停不出来。
  new MutationObserver(() => {
    peekLog(`MENU observer hidden=${menu.hidden} susp=${!!smartClick?.suspended}`);
    if (menu.hidden) {
      smartClick?.resume?.();
      syncClickThrough();
    } else {
      smartClick?.suspend?.();
    }
  }).observe(menu, { attributes: true, attributeFilter: ['hidden'] });
  // 上游原版状态气泡：target 复用 driver 的动作与虚拟打字。
  bubbles = installAgentBubble({
    bubbleEl,
    getTarget: () => driver,
    is3D: () => true,
    allowSound: () => state.settings?.sound !== false && !state.settings?.muted,
    isTypingBlocked: () => Boolean(driver?.treatActive?.()),
    stageHeight: () => 460,
    keyboardLayout: () => String(state.settings?.keyboardLayout || '65'),
    headphonesOn: () => Boolean(state.settings?.headphone),
    catBreed: () => String(state.cat?.id || ''),
    peekEdge: () => (peekMode ? 'right' : 'none'),
    // 3D 贴边猫头中心实测在窗口约 76% 处，常态居中；箭头必须指这里而不是窗口右缘。
    arrowX: () => window.innerWidth * (peekMode ? 0.76 : 0.5),
    onBubbleAppear: () => { void raiseWindow(); },
  });
  resize();
  // 启动先不贴边：等第一次 refreshState 拿到 native 设置再决定（peekSynced）
  await refreshState();
  // 新开的猫在贴边模式下也要立刻归位（Panel 早先排过，但那时这个窗口还不存在）。
  if (peekMode) setTimeout(() => void arrangePeekWindows('right', {}, {
    renderScale: state.settings?.scale,
    includeCats: [PET.catId],
  }), 180);
  // 场景选择跟随 Panel（同 origin 的 localStorage 直接读，跨窗通过 storage 事件同步）。
  try {
    const savedAuto = localStorage.getItem('kurocat.autoScene.v1');
    applyAutoScene(savedAuto !== '0');
    const saved = localStorage.getItem('kurocat.scene.v1');
    if (saved) applyScene(saved);
  } catch (_) { /* 隐私模式忽略 */ }
  showTip('3D 引擎已就绪（上游 KuroCat 渲染引擎）', 3600);
} catch (error) {
  showTip(`3D 引擎加载失败：${error.message}`, 0);
}

onThemeChange(() => applyTheme());
window.addEventListener('storage', (event) => {
  if (!driver) return;
  if (event.key === 'kurocat.scene.v1') applyScene(event.newValue || 'keyboard');
  if (event.key === 'kurocat.autoScene.v1') applyAutoScene(event.newValue !== '0');
  // 贴边不再走 localStorage：逐猫覆盖在 native，refreshState 1.5s 内同步，
  // 避免面板全局事件把已单独退出的猫又贴回去。
});
// 轮询一律走 startPoller：上一次没返回就不发下一次，避免调用在宿主侧无限堆积。
// updateFreeRoam 是同步函数，没有堆积风险，保持 setInterval。
startPoller(pollInput, 30);
setInterval(updateFreeRoam, 80);
startPoller(pollActions, 200);
startPoller(pollCursor, 50);
startPoller(pollVisibility, 400);
startPoller(refreshState, 1500);
