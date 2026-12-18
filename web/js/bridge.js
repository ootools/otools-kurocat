/**
 * OTools 宿主桥（纯前端插件，不依赖 npm SDK）。
 * - call(): 调本插件 native 方法，自动拆 {ok,data} 信封；
 * - hostInvoke(): 调宿主命令（窗口、剪贴板等）；
 * - openPet()/closePet(): panel 插件创建额外透明窗口。
 */
const UUID = 'otools-kurocat';
const RAW = window.__TAURI_INTERNALS__?.invoke?.bind(window.__TAURI_INTERNALS__);

/**
 * 宿主命令的失败值是 **Rust 的 String**，IPC 回来是裸字符串而不是 Error，
 * 直接取 `error.message` 会得到 undefined，UI 上就变成「失败：undefined」，
 * 把真正的原因（例如「插件 native 配置未启用」「找不到 macOS.dylib」）吞掉了。
 * 这里统一收敛成 Error，让调用方拿到可读文案。
 */
export function toError(error) {
  // 宿主 invoke 失败时可能 reject 一个裸 undefined/null，或 Error 的 message
  // 本身是 undefined（跨 realm 的错误对象）。直接取 .message 会得到字面量
  // "undefined"，UI 就显示「配置失败：undefined」吞掉真正原因。
  if (error === undefined || error === null) {
    return new Error('原生调用未返回错误详情（宿主拒绝且无 err 信息），请重试或重启 OTools');
  }
  if (error instanceof Error && typeof error.message === 'string' && error.message) return error;
  if (typeof error === 'string' && error) return new Error(error);
  const record = error && typeof error === 'object' ? error : null;
  const text = record && (record.message || record.error || record.detail || record.code);
  if (text && typeof text === 'string' && text !== 'undefined') return new Error(text);
  try {
    const json = JSON.stringify(error);
    if (json && json !== '{}' && json !== '"undefined"') return new Error(json);
  } catch (_) { /* 落到下面的兜底文案 */ }
  return new Error('原生调用失败（未返回可读取的错误详情），请重试或重启 OTools');
}

function unwrap(result) {
  if (result && typeof result === 'object' && Object.prototype.hasOwnProperty.call(result, 'ok')) {
    if (result.ok === false) throw new Error(result.error || '原生调用失败');
    return Object.prototype.hasOwnProperty.call(result, 'data') ? result.data : result;
  }
  return result;
}

/**
 * 宿主正在更新/重载原生插件期间的瞬时拒绝码（见 otools-core native_plugins）：
 * 这类错误几秒内会自动恢复，不该当作「原生后端挂了」用永久气泡糊在屏幕上。
 * 面板/宠物窗用它决定提示是短暂自动消失还是持续显示。
 */
export function isTransientBackendError(error) {
  const msg = toError(error).message || '';
  return /nativePluginUpdating|nativePluginPendingRestart|nativePluginLifecycleLocked|nativeRegistryLocked/i.test(msg);
}

export async function call(method, args = {}) {
  if (typeof window.otools?.invoke === 'function') {
    try {
      return unwrap(await window.otools.invoke(method, args));
    } catch (error) {
      // 老宿主没有通用桥时才回落到原始 IPC；真错误原样抛出。
      if (!RAW) throw toError(error);
      if (!/unknown method|not found|不支持|no such/i.test(toError(error).message)) throw toError(error);
    }
  }
  if (!RAW) throw new Error('当前环境不是 OTools 宿主，原生能力不可用');
  try {
    return unwrap(await RAW('native_plugin_invoke', { uuid: UUID, method, payload: args }));
  } catch (error) {
    throw toError(error);
  }
}

export async function hostInvoke(command, args = {}) {
  try {
    if (RAW) return await RAW(command, args);
    if (typeof window.otools?.invoke === 'function') return await window.otools.invoke(command, args);
    return undefined;
  } catch (error) {
    throw toError(error);
  }
}

/**
 * 串行轮询：上一次没返回就绝不发下一次，并保证两次之间至少间隔 intervalMs。
 *
 * setInterval 不管上一次有没有回来都会继续触发。宿主一慢（锁竞争、磁盘 I/O），
 * 调用就无限堆积——多猫窗口叠加实测能打出 115 次/秒 kuro_cursor，把宿主的
 * blocking 线程池整个吃光（崩溃现场 512 个线程全堵在插件调用上）。
 *
 * 返回停止函数；调用方原来用 clearInterval 的地方改成直接调用它。
 */
export function startPoller(fn, intervalMs) {
  let stopped = false;
  const loop = async () => {
    while (!stopped) {
      const startedAt = Date.now();
      try {
        await fn();
      } catch (_) { /* 轮询失败静默重试，与原 setInterval 行为一致 */ }
      if (stopped) return;
      const wait = intervalMs - (Date.now() - startedAt);
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, wait)));
    }
  };
  void loop();
  return () => { stopped = true; };
}

export function copyText(text) {
  if (typeof window.otools?.copyText === 'function') {
    window.otools.copyText(text);
    return Promise.resolve(true);
  }
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text).then(() => true, () => false);
  return Promise.resolve(false);
}

const WINDOW_OPTIONS = {
  width: 420,
  height: 460,
  alwaysOnTop: true,
  decorations: false,
  skipTaskbar: true,
  transparent: true,
  resizable: true,
  windowType: 'overlay',
};

// 大肥鱼在上游 wants3DNow() 中被排除，必须走完整 2D 引擎 catEngine.ts；
// 用单独窗口跑上游原版渲染（尾巴/鼠标/键盘/气泡）；逻辑画布 420×440 与上游一致。
const WINDOW_OPTIONS_SPRITE = {
  ...WINDOW_OPTIONS,
  width: 420,
  height: 440,
};

/**
 * 多猫窗口命名契约（Panel 与宠物窗口必须完全一致）：
 * - `3d`:      windowId=`pet3d-<catId>`，title=`KuroCat · 桌宠 3D · <catId>`
 * - `sprite`:  windowId=`pet-<catId>`，title=`KuroCat · 桌宠 · <catId>`（大肥鱼专用）
 * 前缀与 native/window.rs 的 PET_TITLE_PREFIX 对齐，EnumWindows 才能枚举到一键排列。
 * 不再有我们自绘的 2D Canvas 降级窗口（大肥鱼例外走上游完整 2D 引擎）。
 */
export const PET_TITLE_PREFIX = 'KuroCat · 桌宠';

function isSprite(engine) {
  return engine === 'sprite';
}

/** 猫的窗口 id（与 openPet 的 windowId 一致），面板用它对照「窗口还在不在」。 */
export function petWindowId(catId, engine) {
  const base = isSprite(engine) ? 'pet' : 'pet3d';
  return catId ? `${base}-${catId}` : base;
}

export function petTitle(catId, engine) {
  const base = isSprite(engine) ? PET_TITLE_PREFIX : `${PET_TITLE_PREFIX} 3D`;
  return catId ? `${base} · ${catId}` : base;
}

/** 当前宠物窗口的标识；Panel 页面调用时 catId 为空。 */
export function currentPet() {
  const catId = new URLSearchParams(location.search).get('cat') || '';
  const sprite = /(^|\/)dafeiyu\.html$/.test(location.pathname);
  const engine = sprite ? 'sprite' : '3d';
  return {
    catId,
    engine,
    title: petTitle(catId, engine),
    windowId: petWindowId(catId, engine),
  };
}

/** apiVersion >= 13 的宿主提供 `otools.window`；老宿主返回 null，走下面的兼容实现。 */
export function hostWindow() {
  const api = window.otools;
  if (!api || (Number(api.apiVersion) || 0) < 13) return null;
  return api.window || null;
}

/** 打开一只猫的桌宠窗口：默认 3D，大肥鱼传 'sprite' 走上游完整 2D 引擎独立窗口。 */
export async function openPet(engine = '3d', catId = '') {
  const sprite = isSprite(engine);
  const safeId = String(catId || '').slice(0, 200);
  const file = sprite ? 'dafeiyu.html' : 'pet3d.html';
  const payload = {
    windowId: petWindowId(safeId, engine),
    title: petTitle(safeId, engine),
    url: safeId ? `${file}?cat=${encodeURIComponent(safeId)}` : file,
    options: sprite ? WINDOW_OPTIONS_SPRITE : WINDOW_OPTIONS,
  };
  const api = hostWindow();
  return api ? api.open(payload) : hostInvoke('open_custom_plugin_window', payload);
}

/** 收起全部猫咪窗口（宿主命令不支持按 windowId 关闭）。 */
export async function closePet() {
  return hostInvoke('close_custom_plugin_windows', {});
}

export async function listWindows() {
  const api = hostWindow();
  if (api) return api.list();
  return hostInvoke('list_custom_plugin_windows') || [];
}

/** 原始窗口命令：只在 `otools.window` 不可用（老宿主）时使用。 */
export async function windowControl(command, args = {}) {
  const label = window.__TAURI_INTERNALS__?.metadata?.currentWindow?.label || '';
  return hostInvoke(`plugin:window|${command}`, { label, ...args });
}

/** 点击穿透：新宿主走 `otools.window.clickThrough`，老宿主直接发窗口命令。 */
export function setClickThrough(value) {
  const api = hostWindow();
  if (api) return api.clickThrough(!!value).catch(() => {});
  return windowControl('set_ignore_cursor_events', { value: !!value }).catch(() => {});
}

/** 置顶：同上。 */
export function setAlwaysOnTop(value) {
  const api = hostWindow();
  if (api) return api.alwaysOnTop(!!value).catch(() => {});
  return windowControl('set_always_on_top', { value: !!value }).catch(() => {});
}

/**
 * 把本猫窗提到同层级最前面（不抢焦点、不改 level）。
 * 用途：编程伴侣气泡只归一只猫显示，但所有猫窗都浮在同一层且彼此重叠，
 * 后创建的猫窗会盖住气泡所在窗口 → 气泡被猫头挡住。气泡出现时调一次 raise。
 * 老宿主没有该命令时静默降级（顶多气泡仍被挡，不影响其它功能）。
 */
export function raiseWindow() {
  const api = hostWindow();
  if (!api?.raise) return Promise.resolve(false);
  return api.raise().then(() => true).catch(() => false);
}

// ── 窗口控制兼容层（apiVersion < 13）─────────────────────────────────────
//
// 老宿主没有 `otools.window`，这里保留原来的两套实现：native 的 window.rs 只有
// Windows 实现（FindWindow + SetWindowPos），其余平台用宿主窗口命令兜底。
// 新宿主直接走 otools.window，下面这些分支不再执行。

/** 平台标记（native 的 `kuro_state.platform` 是权威值：windows / macos / linux）。 */
let platformOs = 'windows';
export function setPlatformOs(value) {
  const next = String(value || '').trim().toLowerCase();
  if (next) platformOs = next;
}
/** Windows 用 Win32，macOS 用 AppKit（见 native/src/macos_window.rs）。 */
export function usesNativeWindowOps() {
  return platformOs === 'windows' || platformOs === 'macos';
}

/** 按 windowId 找自定义窗口的 label（宿主 list 返回 { label, windowId }）。 */
export async function customWindowLabel(windowId) {
  const list = await listWindows().catch(() => []);
  const found = (Array.isArray(list) ? list : []).find((item) => item?.windowId === windowId);
  return found?.label || '';
}

/** 只收起一只猫。 */
export async function closePetWindow(engine, catId) {
  const title = petTitle(catId, engine);
  const api = hostWindow();
  if (api) return api.close({ windowId: petWindowId(catId, engine) });
  if (usesNativeWindowOps()) {
    try {
      return await call('kuro_window_close', { title });
    } catch (_) { /* 落到宿主窗口命令 */ }
  }
  const label = await customWindowLabel(petWindowId(catId, engine));
  if (!label) throw new Error(`找不到宠物窗口：${title}`);
  return windowControl('close', { label });
}

/** 收起当前宠物窗口（宠物页面内调用）。 */
export async function closeSelfPet() {
  const api = hostWindow();
  if (api) return api.close();
  if (usesNativeWindowOps()) {
    try {
      return await call('kuro_window_close', { title: currentPet().title });
    } catch (_) { /* 落到宿主窗口命令 */ }
  }
  return windowControl('close');
}

/** 重新显示当前宠物窗口（互动结束后把成员猫放回来）。 */
export async function showSelfPet() {
  const api = hostWindow();
  if (api) return api.show();
  if (usesNativeWindowOps()) {
    try {
      return await call('kuro_window_show', { title: currentPet().title });
    } catch (_) { /* 落到宿主窗口命令 */ }
  }
  return windowControl('show');
}

/** 隐藏当前宠物窗口（不销毁，可从面板再唤回）。 */
export async function hideSelfPet() {
  const api = hostWindow();
  if (api) return api.hide();
  if (usesNativeWindowOps()) {
    try {
      return await call('kuro_window_hide', { title: currentPet().title });
    } catch (_) { /* 落到宿主窗口命令 */ }
  }
  return windowControl('hide');
}

/**
 * 窗口物理尺寸。拿不到就返回 0，让调用方用「插件自己建窗时用的尺寸」兜底 ——
 * 别再默默返回 300×340：那样算出来的 x 会把窗口推到屏幕外，猫直接消失。
 */
async function windowSize(label) {
  const api = hostWindow();
  if (api) {
    const info = await api.info(label).catch(() => null);
    return {
      width: Number(info?.size?.width) || 0,
      height: Number(info?.size?.height) || 0,
    };
  }
  const size = await windowControl('outer_size', { label }).catch(() => null);
  return { width: Number(size?.width) || 0, height: Number(size?.height) || 0 };
}

/**
 * 把上屏猫咪从右下角起紧凑叠放成一簇：猫窗部分重叠、像阶梯一样聚在右下角，
 * 不铺满全屏、也不把猫挤到屏幕顶。
 *
 * ⚠️ 不再用宿主 `api.arrange()`：它按屏幕宽度铺满整行（3 列），而猫窗物理尺寸
 * 很大（840×922），7 只猫第 3 行放不下被 clamp 到 y=8（屏幕顶），看起来"离很远"。
 * 新宿主由插件自己拿窗口信息、算紧凑坐标、逐窗 move；老宿主 Windows 走 native，
 * 其余平台用同样的紧凑算法走窗口命令。
 */
const ARRANGE_MARGIN = 8;
// 纵向错位 = 窗口高 × 该比例（露约 1/3，能看清每只猫）；横向错位 = 窗口宽 × 该比例。
const ARRANGE_STEP_Y_RATIO = 0.30;
const ARRANGE_STEP_X_RATIO = 0.60;

/** 纯几何：从右下角起，先填满最右列（自下而上），再往左一列。返回紧凑叠放坐标。 */
function computeCompactPlacements(windows, screenW, screenH) {
  const margin = ARRANGE_MARGIN;
  const n = windows.length;
  if (!n) return { placed: [], cols: 1, rows: 0, stepY: 0, stepX: 0 };
  const maxW = Math.max(...windows.map((it) => it.w));
  const maxH = Math.max(...windows.map((it) => it.h));
  // 每列最多 4 只、最多 3 列：超过就往左扩一列，始终聚在右下角一小簇。
  const cols = Math.max(1, Math.min(3, Math.ceil(n / 4)));
  const perCol = Math.ceil(n / cols);
  // 纵向 step 既要部分重叠，又要保证最上面那只不贴屏幕顶。
  const stepY = Math.max(60, Math.min(
    Math.round(maxH * ARRANGE_STEP_Y_RATIO),
    Math.floor((screenH - margin * 2 - maxH) / Math.max(1, perCol - 1)),
  ));
  const stepX = Math.max(120, Math.round(maxW * ARRANGE_STEP_X_RATIO));
  const placed = windows.map((it, i) => {
    const col = Math.floor(i / perCol);
    const row = i % perCol;
    return {
      ...it,
      x: Math.max(margin, screenW - margin - col * stepX - it.w),
      y: Math.max(margin, screenH - margin - row * stepY - it.h),
    };
  });
  return { placed, cols, rows: perCol, stepY, stepX };
}

export async function arrangePetWindows() {
  const api = hostWindow();
  if (api) {
    const list = await api.list().catch(() => []);
    const windows = [];
    for (const item of list) {
      const info = await api.info(item.label).catch(() => null);
      windows.push({
        label: item.label,
        w: Number(info?.size?.width) || 840,
        h: Number(info?.size?.height) || 922,
      });
    }
    if (!windows.length) return { arranged: 0, windows: [], cols: 1, rows: 0 };
    const screen = await api.screenInfo().catch(() => null);
    const screenW = Number(screen?.width) || 2940;
    const screenH = Number(screen?.height) || 1912;
    const { placed, cols, rows, stepY, stepX } = computeCompactPlacements(windows, screenW, screenH);
    for (const p of placed) {
      await api.move({ x: p.x, y: p.y, physical: true }, p.label).catch(() => {});
    }
    return {
      arranged: placed.length, cols, rows,
      screen: { w: screenW, h: screenH },
      step: { x: stepX, y: stepY },
      windows: placed,
    };
  }

  if (usesNativeWindowOps()) {
    try {
      const result = await call('kuro_window_arrange');
      if (result?.arranged) return result;
    } catch (_) { /* 落到宿主侧排列 */ }
  }
  const list = (await listWindows().catch(() => []))
    .filter((item) => String(item?.label || '').startsWith('tools-tab-custom-'));
  if (!list.length) return { arranged: 0, windows: [], cols: 1, rows: 0 };

  const monitor = await windowControl('primary_monitor').catch(() => null);
  const screenW = Number(monitor?.size?.width) || 1920;
  const screenH = Number(monitor?.size?.height) || 1080;
  const windows = [];
  for (const item of list) windows.push({ label: item.label, ...(await windowSize(item.label)) });
  const { placed, cols, rows } = computeCompactPlacements(windows, screenW, screenH);
  for (const p of placed) {
    await windowControl('set_position', { label: p.label, value: { Physical: { x: p.x, y: p.y } } })
      .catch(() => {});
  }
  return {
    arranged: placed.length, cols, rows,
    screen: { w: screenW, h: screenH },
    windows: placed,
  };
}

/** 面板全局贴边开关：语义是「全部贴边 / 全部退出」，会清掉逐猫覆盖。 */
export async function setPeekMode(on) {
  savePeekMode(on);
  // 同 webview 内的按钮/提示立刻刷新；跨 webview 由 storage 事件兜底。
  try {
    window.dispatchEvent(new CustomEvent('kurocat.peek.changed', { detail: { on: !!on } }));
  } catch (_) { /* 忽略 */ }
  return call('kuro_set_settings', { patch: { peekMode: !!on } }).catch(() => {});
}

/**
 * 某只猫当前是否贴边：settings.peekByCat[catId] 优先，没设过跟随全局 peekMode。
 * 逐猫贴边由每只猫自己的右键菜单控制，面板仍是「一键全部」。
 */
export function effectivePeekMode(catId, settings) {
  const map = settings?.peekByCat || {};
  const key = String(catId || '');
  if (key && Object.prototype.hasOwnProperty.call(map, key)) return Boolean(map[key]);
  return Boolean(settings?.peekMode);
}

/** 只切一只猫的贴边：原子写 native，避免多窗口并发整表覆盖。 */
export async function setCatPeekMode(catId, on) {
  try {
    window.dispatchEvent(new CustomEvent('kurocat.peek.cat.changed', {
      detail: { catId: String(catId || ''), on: !!on },
    }));
  } catch (_) { /* 忽略 */ }
  return call('kuro_set_peek_cat', { catId: String(catId || ''), on: !!on }).catch(() => {});
}

/** 从宠物窗口 id 还原 catId：pet3d-<id> / pet-<id>。 */
export function catIdFromWindowId(windowId) {
  return String(windowId || '').replace(/^pet3d-|^pet-/, '');
}

/**
 * 按窗口当前屏幕位置从上到下返回 catId（Y 越小越靠上，物理像素）。
 * 贴边列是 index 越大越靠上、且 2D 大肥鱼自摆位，靠 windowId 字母序猜不准；
 * 直接读每只猫窗的真实 position.y 排序，才是用户看到的「从上往下」。
 * 读不到坐标的猫排在最后，保证不漏猫。
 */
export async function catsTopToBottom() {
  const state = await call('kuro_state').catch(() => null);
  const ids = (state?.cats?.cats || []).filter((c) => c && c.id).map((c) => String(c.id));
  if (!ids.length) return [];
  const api = hostWindow();
  const windows = (await listWindows().catch(() => []))
    .filter((item) => String(item?.windowId || '').startsWith('pet'));
  const yById = new Map();
  for (const item of windows) {
    const catId = catIdFromWindowId(item.windowId);
    if (!ids.includes(catId)) continue;
    const info = api?.info ? await api.info(item.label).catch(() => null) : null;
    const y = Number(info?.position?.y);
    if (Number.isFinite(y)) yById.set(catId, y);
  }
  return [...ids].sort((a, b) => {
    const ya = yById.has(a) ? yById.get(a) : Infinity;
    const yb = yById.has(b) ? yById.get(b) : Infinity;
    return ya - yb;
  });
}

/** 贴边收缩开关：Panel 与宠物窗同 origin，localStorage 即为共享状态。 */
export const PEEK_KEY = 'kurocat.peek.v1';
export function loadPeekMode() {
  try { return localStorage.getItem(PEEK_KEY) === '1'; } catch (_) { return false; }
}
export function savePeekMode(on) {
  try { localStorage.setItem(PEEK_KEY, on ? '1' : '0'); } catch (_) { /* 隐私模式忽略 */ }
}

/**
 * 一键把上屏猫窗贴到屏幕右边缘并自下而上叠放。窗口本身仍是 420×460 透明画布，
 * 真正的「只露眼睛和爪子」由上游引擎的 setPeekEdge('right') 完成。
 */
/** 宠物窗口的建窗尺寸（CSS 像素），拿不到真实尺寸时用它兜底。 */
const PET_WINDOW_SIZE = { width: 420, height: 460 };
/**
 * 上游 3D 引擎 setPeekEdge('right') 会把猫头画在画布右缘**内侧**约 71 CSS 点
 * （peek 逻辑里 wantHeadX = headBorderX - 0.34 世界单位，实测猫身最右距画布右缘 ~71 点）。
 * 所以窗口贴到屏幕右缘还不够，得再往外推这个内缩量，猫头才真正落在屏幕边上。
 * 用 CSS 点记录、落位时乘 scale，Retina / 非 Retina 屏都一致。
 */
const PEEK_HEAD_INSET_CSS = 71;

/**
 * 贴边一列猫的基准垂直间距（CSS 点，设置 scale=1 时）。
 * peek 姿态下猫头可见高度约 130~145 CSS 点（截图实测），120 ≈ 只重叠 15%
 * （用户要的"一点点"）。
 * 真正的 step = 基准 × 用户渲染缩放 × 屏幕物理/逻辑比，再受"整列装进屏幕"约束：
 * 用户把猫调大(scale↑)时列间距同比放大，重叠比例保持不变；调小则更紧凑。
 * 旧实现是固定 76~132 物理点的钳制，与 scale 无关 → 放大后半个身子叠在一起。
 */
const PEEK_STEP_BASE_CSS = 120;

/** 贴边诊断日志：写到 ~/.otools/log/core/webview.log，出问题时能直接看数值。 */
function peekLog(message) {
  try {
    hostInvoke('tools_webview_log', { message: `[kurocat-peek] ${message}` }).catch(() => {});
  } catch (_) { /* 忽略 */ }
}

/**
 * 缩放因子取「窗口物理宽度 ÷ 窗口 CSS 宽度」这个地面真值。
 * 只信 `screenInfo().scaleFactor` 不够：宿主回报的屏幕尺寸/缩放与实际窗口
 * 单位不一致时（macOS 上就是这么翻车的），窗口会被摆到屏幕外，猫直接消失。
 */
async function localScale(api, fallback) {
  const info = await api.info?.().catch(() => null);
  const css = Number(window.innerWidth) || 0;
  const physical = Number(info?.size?.width) || 0;
  if (css > 0 && physical > 0) {
    const value = physical / css;
    if (value > 0.5 && value < 4) return value;
  }
  return fallback || 1;
}

/**
 * @param {'right'|'left'} edge
 * @param {Record<string, number>} [insets] 每个窗口的「猫头内缩 CSS 点」覆盖值；
 *   2D 大肥鱼的内缩随设置 scale 变化，由它自己的引擎实时算出来传进来。
 * @param {{ renderScale?: number, includeCats?: string[], excludeCats?: string[] }} [options]
 *   renderScale 决定整列垂直间距；include/exclude 用于状态刚切换、native 快照还没
 *   落盘时强制把本猫算进/算出贴边列，避免重排漏掉刚贴的猫或留下刚退出的空档。
 */
export async function arrangePeekWindows(edge = 'right', insets = {}, options = {}) {
  // 只摆「当前确实贴边」的猫：逐猫覆盖优先，没设过的跟随全局开关。
  const state = await call('kuro_state').catch(() => null);
  // kuro_state 的 settings 嵌在 cats 快照里（store::snapshot() 返回
  // {cats, active, settings}），顶层没有 settings。旧代码读 state.settings
  // 永远拿到空对象 → 逐猫覆盖全部失效、finalCats 为空 → 从不落位。
  const settings = state?.cats?.settings || state?.settings || {};
  const allWindows = (await listWindows().catch(() => []))
    .filter((item) => String(item?.windowId || '').startsWith('pet'));
  const forcedIn = Array.isArray(options?.includeCats) ? options.includeCats : [];
  const forcedOut = Array.isArray(options?.excludeCats) ? options.excludeCats : [];
  const allowedCats = allWindows
    .map((item) => catIdFromWindowId(item.windowId))
    .filter((catId) => effectivePeekMode(catId, settings));
  for (const id of forcedIn) {
    if (id && allWindows.some((item) => catIdFromWindowId(item.windowId) === id)
      && !allowedCats.includes(id)) allowedCats.push(id);
  }
  const finalCats = allowedCats.filter((id) => !forcedOut.includes(id));
  if (!finalCats.length) return { arranged: 0, windows: [], cats: [] };

  // 优先走插件 native（Windows 用 Win32 直接摆位，最可靠）。
  try {
    const result = await call('kuro_window_peek_arrange', { edge, allowedCats: finalCats });
    if (result?.arranged) return { ...result, cats: finalCats };
  } catch (_) { /* 落到宿主窗口命令 */ }

  const api = hostWindow();
  if (!api) return { arranged: 0, windows: [], cats: finalCats };
  const list = allWindows.filter((item) =>
    finalCats.includes(catIdFromWindowId(item.windowId)));
  if (!list.length) return { arranged: 0, windows: [], cats: finalCats };

  // 屏幕/窗口尺寸用宿主回报的**物理像素**（otools_host_screen_info / window_info
  // 都是物理像素，本机 2940x1912、窗口 840x922）。但 otools.window.move 传统上
  // 只吃**逻辑坐标**：本机宿主 1.0.0 的 move 实现是 {label,x,y}（没有 physical），
  // 直接把 2102 物理像素当逻辑点用 → 窗口落在 X=2102 点、屏幕却只有 1470 点宽，
  // 猫直接消失。所以统一：算的时候用物理像素，调用 move 时除以 scale 换逻辑坐标。
  // 新宿主的 move({physical:true}) 虽然支持，但为了兼容老宿主一律走逻辑坐标。
  // 问猫窗所在显示器的尺寸（Panel 可能开在另一块屏上）。
  const hostScreen = await api.screenInfo?.(list[0].label).catch(() => null);
  const hostW = Number(hostScreen?.width) || 0;
  const hostH = Number(hostScreen?.height) || 0;
  const dpr = Number(window.devicePixelRatio) || 1;
  // 缩放以宿主 screenInfo 为准：物理屏宽 / webview 逻辑屏宽，比 dpr 更可靠。
  const cssW = Number(window.screen?.availWidth || window.screen?.width) || 0;
  const measured = hostW > 0 && cssW > 0 ? hostW / cssW : dpr;
  const scale = measured > 0.5 && measured < 4 ? measured : dpr;
  let screenW = hostW;
  let screenH = hostH;
  let screenSource = 'host';
  if (!(screenW > 300) || !(screenH > 300)) {
    screenW = Math.round((Number(window.screen?.availWidth || window.screen?.width) || 0) * dpr);
    screenH = Math.round((Number(window.screen?.availHeight || window.screen?.height) || 0) * dpr);
    screenSource = 'webview-fallback';
  }

  const items = [];
  for (const item of list) {
    const info = await api.info(item.label).catch(() => null);
    items.push({
      ...item,
      width: Number(info?.size?.width) || 0,
      height: Number(info?.size?.height) || 0,
    });
  }
  items.sort((a, b) => String(a.windowId).localeCompare(String(b.windowId)));
  // 尺寸兜底：拿不到就用插件建窗时的固定尺寸（420×460 CSS × dpr）。
  const fallbackW = Math.round(PET_WINDOW_SIZE.width * dpr);
  const fallbackH = Math.round(PET_WINDOW_SIZE.height * dpr);
  for (const item of items) {
    if (!(item.width > 100)) item.width = fallbackW;
    if (!(item.height > 100)) item.height = fallbackH;
  }
  // 宿主 screenInfo 已是物理像素，不能再乘 scale；只有 webview 兜底时才做单位自检。
  if (screenSource === 'webview-fallback') {
    const fallbackScale = await localScale(api, dpr);
    const widest = Math.max(...items.map((item) => item.width), 0);
    if (widest > 0 && widest > screenW * 0.8) {
      screenW = Math.round(screenW * fallbackScale);
      screenH = Math.round(screenH * fallbackScale);
    }
  }
  peekLog(`screen=${screenW}x${screenH} source=${screenSource} host=${hostW}x${hostH} `
    + `scale=${scale} dpr=${dpr} inner=${window.innerWidth}x${window.innerHeight} `
    + `items=${JSON.stringify(items.map((i) => [i.windowId, i.width, i.height]))}`);
  const margin = 8;
  const maxH = Math.max(...items.map((item) => item.height), 460);
  // 重叠度跟随设置里的渲染缩放：猫调大时列间距同比放大，"只是一点点"重叠
  // 不会被放大成半张脸叠在一起；调小则更紧凑。screenH/maxH 都是物理像素，
  // 基准 CSS 值必须乘坐标 scale（物理/逻辑比）才是物理 step。
  // 多猫装不下时让位于屏幕高度约束 fitStep，保证最上面那只还在屏幕里。
  const renderScaleRaw = Number(options?.renderScale);
  const renderScale = Number.isFinite(renderScaleRaw) && renderScaleRaw > 0.2 && renderScaleRaw < 3
    ? renderScaleRaw
    : 1;
  const desiredStep = Math.round(PEEK_STEP_BASE_CSS * renderScale * scale);
  const fitStep = items.length > 1
    ? Math.floor((screenH - margin * 2 - maxH) / (items.length - 1))
    : desiredStep;
  const step = Math.max(24, Math.min(desiredStep, fitStep));
  peekLog(`peek step=${step} renderScale=${renderScale} base=${PEEK_STEP_BASE_CSS} `
    + `coordScale=${scale} desired=${desiredStep} fit=${fitStep} count=${items.length}`);
  const placed = [];
  const failures = [];
  for (const [index, item] of items.entries()) {
    // 2D 大肥鱼的 peek 内缩与 3D 不同、且随设置 scale 变化；各 webview 上下文独立，
    // 主排布拿不到它引擎的实测值。它由自己页面用 arrangeSelfPeek() 按实测内缩贴边，
    // 这里跳过，避免默认 71 点补偿把它推出屏幕、或被其它猫的 arrange 反复覆盖。
    if (String(item.windowId || '').includes('dafeiyu')) {
      placed.push({ label: item.label, x: -1, y: -1, w: item.width, h: item.height, skipped: 'self-peek' });
      continue;
    }
    // 窗口右缘要越过屏幕「引擎内缩量」，猫头才真正贴到屏幕右缘。
    // 每个窗口可带自己的内缩值（2D 大肥鱼随 scale 变），默认用 3D 的 71 点。
    const insetKey = Object.keys(insets || {}).find(
      (key) => key === item.label || key === item.windowId || String(item.label).endsWith(key),
    );
    const insetCss = insetKey && Number.isFinite(insets[insetKey])
      ? insets[insetKey]
      : PEEK_HEAD_INSET_CSS;
    const overshoot = Math.round(insetCss * scale) + 2;
    const px = Math.max(0, screenW - item.width + overshoot);
    const py = Math.max(margin, screenH - margin - item.height - index * step);
    // ⚠️ move 一律传逻辑坐标：宿主老版本不认 physical，传物理像素会把窗口
    // 放到屏幕外（X=2102 点 > 屏宽 1470 点），猫直接消失。
    const x = px / scale;
    const y = py / scale;
    try {
      await api.move({ x, y }, item.label);
      // 回读校正：目标是「窗口右缘 = 屏幕右缘 + overshoot」（overshoot 是引擎内缩补偿，
      // 不能当成漂移抵消掉）。info 返回物理像素，drift 按物理算，再换算回逻辑坐标。
      const targetRight = screenW + overshoot;
      const info = await api.info(item.label).catch(() => null);
      if (info?.position && info?.size) {
        const drift = info.position.x + info.size.width - targetRight;
        if (Math.abs(drift) > 8 && Math.abs(drift) < screenW / 2) {
          const corrected = (info.position.x - drift) / scale;
          await api.move({ x: corrected, y: info.position.y / scale }, item.label)
            .catch(() => {});
          peekLog(`corrected ${item.windowId} drift=${drift} -> ${corrected} logical`);
        }
      }
    } catch (error) {
      failures.push(`${item.windowId || item.label}: ${toError(error).message}`);
    }
    placed.push({ label: item.label, x: px, y: py, w: item.width, h: item.height });
  }
  peekLog(`placed=${JSON.stringify(placed.map((p) => [p.label, p.x, p.y]))} `
    + `logical=${JSON.stringify(placed.map((p) => [p.label, Math.round(p.x / scale), Math.round(p.y / scale)]))} `
    + `failures=${failures.length ? failures.join('|') : 'none'}`);
  return {
    arranged: placed.length,
    edge,
    step,
    scale,
    renderScale,
    screen: { w: screenW, h: screenH },
    windows: placed,
    cats: finalCats,
    failures,
  };
}

/**
 * 让「当前窗口」按自己的引擎实测内缩贴到屏幕右缘。
 * 2D 大肥鱼的 peek 内缩随设置 scale 变化，且各 webview 上下文独立，主摆位
 * arrangePeekWindows 无法知道它，所以由大肥鱼页用自己引擎的 peekInsetCss()
 * 调本函数贴边。坐标约定与 arrangePeekWindows 一致：算用物理、move 传逻辑。
 */
export async function arrangeSelfPeek(insetCss = PEEK_HEAD_INSET_CSS, extraDownPx = 0, headInsetCss = 0) {
  const api = hostWindow();
  if (!api?.info || !api?.move) return false;
  const info = await api.info().catch(() => null);
  if (!info?.position || !info?.size) return false;
  const dpr = Number(window.devicePixelRatio) || 1;
  const cssW = Number(window.screen?.availWidth || window.screen?.width) || 0;
  const cssH = Number(window.screen?.availHeight || window.screen?.height) || 0;
  const screen = api.screenInfo ? await api.screenInfo().catch(() => null) : null;
  let screenW = Number(screen?.width) || 0;
  let screenH = Number(screen?.height) || 0;
  let scale = cssW > 0 && screenW > 0 ? screenW / cssW : dpr;
  if (!(scale > 0.5 && scale < 4)) scale = dpr;
  if (!(screenW > 300)) screenW = Math.round(cssW * dpr);
  if (!(screenH > 300)) screenH = Math.round(cssH * dpr);
  const overshoot = Math.round(insetCss * scale) + 2;
  // overshoot 让"猫头中心"贴到屏幕右缘；2D 侧脸的眼睛在中心右侧，
  // 必须再往左让出 headInsetCss，否则实际桌面只看到后脑勺、看不到眼睛。
  const px = Math.max(0, screenW - info.size.width + overshoot - Math.round(headInsetCss * scale));
  // 基准 Y 固定为「屏幕底部对齐」（本窗口在贴边排布里是最底下那只），每次调用
  // 都从同一基准算，避免 self-peek 被反复触发时 Y 越叠越低。
  // extraDownPx（物理像素）：2D 猫头在窗口内比 3D 高约半个身位，底部对齐时会
  // 盖住上方那只 3D 猫的脸，所以整体再下移一点把头错开；窗口下半透明，超出
  // 屏幕底也看不见。
  const baseTop = screenH - 8 - info.size.height;
  const py = Math.max(0, baseTop + Math.max(0, extraDownPx));
  peekLog(`self-peek insetCss=${insetCss} scale=${scale} screen=${screenW}x${screenH} `
    + `win=${info.size.width}x${info.size.height} extraDown=${extraDownPx} headInset=${headInsetCss} `
    + `-> logicalX=${px / scale} logicalY=${py / scale}`);
  await api.move({ x: px / scale, y: py / scale });
  return true;
}

/**
 * 当前窗口 + 屏幕的真实几何（物理像素）。
 * 屏幕尺寸必须问宿主 screenInfo()：webview 的 window.screen * devicePixelRatio
 * 在 macOS 上报的是另一套逻辑分辨率（本机 2940 而真实物理屏 2560），
 * 会让「拖到屏幕边缘」永远差 380px 检测不到。
 */
export async function petWindowGeometry() {
  const api = hostWindow();
  if (api?.info) {
    const info = await api.info().catch(() => null);
    if (info?.position && info?.size) {
      const dpr = Number(window.devicePixelRatio) || 1;
      let screenW = 0;
      let screenH = 0;
      if (api.screenInfo) {
        const screen = await api.screenInfo().catch(() => null);
        screenW = Number(screen?.width) || 0;
        screenH = Number(screen?.height) || 0;
      }
      if (!(screenW > 300) || !(screenH > 300)) {
        screenW = Math.round((Number(window.screen?.availWidth || window.screen?.width) || 0) * dpr);
        screenH = Math.round((Number(window.screen?.availHeight || window.screen?.height) || 0) * dpr);
      }
      return {
        available: true,
        x: info.position.x,
        y: info.position.y,
        w: info.size.width,
        h: info.size.height,
        screen: { w: screenW, h: screenH },
      };
    }
  }
  return null;
}

/** 读猫窗当前位置与主屏尺寸；native 不可用时返回 null（拖动吸附就跳过）。 */
export async function windowBounds(title) {
  if (!usesNativeWindowOps()) return null;
  try {
    return await call('kuro_window_bounds', { title });
  } catch (_) {
    return null;
  }
}

/**
 * 自由模式：把指定猫窗挪一小步。native 会按标题找窗口并夹在主屏可见范围内，
 * 非 Windows 或老宿主没有这个能力时静默跳过（猫仍会在窗口内自己跑）。
 */
export async function roamWindowStep(title, dx, dy) {
  if (!usesNativeWindowOps()) return null;
  try {
    return await call('kuro_window_roam_step', { title, dx, dy });
  } catch (_) {
    return null;
  }
}

/** 把上屏的猫咪收回右下角。 */
export async function resetPetPositions(title = PET_TITLE_PREFIX) {
  const api = hostWindow();
  if (api) return api.arrange({ margin: 8, gap: 12 });
  if (usesNativeWindowOps()) {
    try {
      return await call('kuro_window_reset_position', { title });
    } catch (_) { /* 落到宿主侧排列 */ }
  }
  return arrangePetWindows();
}

/**
 * 宠物窗口拖动。
 *
 * - 新宿主：交给 `otools.window.drag`，平台差异（macOS 的 `NSApp.currentEvent`
 *   坑、`screenX/screenY` 推位置、`setPointerCapture`）都在宿主里。
 * - 老宿主：Windows 走 native 轮询光标，其余平台自己推 `set_position`。
 */
export function createPetDrag({
  title, threshold = 5, onTap, onDragStart, onDragEnd,
} = {}) {
  // 宿主通用接口优先（otools.window 现在走宿主自己的窗口命令，macOS 也是 AppKit，
  // 只是由宿主在主线程调）；老宿主没有这个接口时再落到插件自己的 native 实现。
  const api = hostWindow();
  if (api && typeof api.info === 'function' && typeof api.move === 'function') {
    // ⚠️ 不要直接用 api.drag()：它在 down() 里异步查窗口原点，查询没回来时
    // move() 直接 return，表现就是「鼠标要停一下才能拖」。这里自己管起点，
    // 异步期间先缓存最新的 move，原点一到就补上，首次拖动也能立即生效。
    // ⚠️ 用 moveUnconstrained 而非 move：macOS 上 tao 的 setFrameTopLeftPoint 会把
    // 窗口左上角 constrain 在菜单栏下沿（y≈66 物理），猫怎么拖都到不了屏幕顶；
    // moveUnconstrained 走 AppKit setFrameOrigin:，可把窗口顶拖出屏幕。老宿主没这个
    // 命令时 moveUnconstrained 内部会回退到普通 move。
    const moveWindow = (position, target) => {
      if (typeof api.moveUnconstrained === 'function') {
        return api.moveUnconstrained(position, target);
      }
      return api.move(position, target);
    };
    let state = null;
    const applyMove = (event) => {
      if (!state?.origin) return;
      void moveWindow({
        x: state.origin.x + (event.screenX - state.start.screenX),
        y: state.origin.y + (event.screenY - state.start.screenY),
      }, state.target).catch(() => {});
    };
    return {
      down(event) {
        if (event?.button === 2) return false;
        state = {
          x: event.clientX,
          y: event.clientY,
          moved: false,
          start: { screenX: event.screenX, screenY: event.screenY },
          origin: null,
          target: null,
          pending: null,
          token: {},
        };
        try {
          if (event?.pointerId !== undefined) {
            event.currentTarget?.setPointerCapture?.(event.pointerId);
          }
        } catch (_) { /* 指针捕获不可用时退化为窗口内拖动 */ }
        const token = state.token;
        void api.info().then((info) => {
          if (!state || state.token !== token) return;
          const scale = Number(info?.scaleFactor) || 1;
          state.origin = info?.position
            ? { x: info.position.x / scale, y: info.position.y / scale }
            : null;
          state.target = info?.label || null;
          const pending = state.pending;
          state.pending = null;
          if (pending) applyMove(pending);
        }).catch(() => {});
        return true;
      },
      move(event) {
        if (!state) return;
        if (!state.moved && Math.hypot(event.clientX - state.x, event.clientY - state.y) > threshold) {
          state.moved = true;
          onDragStart?.();
        }
        if (!state.moved) return;
        if (!state.origin) {
          state.pending = { screenX: event.screenX, screenY: event.screenY };
          return;
        }
        applyMove(event);
      },
      up() {
        if (!state) return;
        const done = state;
        state = null;
        if (!done.moved) onTap?.();
        else onDragEnd?.();
      },
      get active() {
        return !!state;
      },
    };
  }

  let drag = null;
  const host = () => !usesNativeWindowOps();
  return {
    down(event) {
      if (event?.button === 2) return false;
      drag = { x: event.clientX, y: event.clientY, moved: false, origin: null, scale: 1 };
      if (!host()) {
        call('kuro_window_drag_begin', { title: title || currentPet().title })
          .catch(() => { drag = null; });
        return true;
      }
      try {
        event.currentTarget?.setPointerCapture?.(event.pointerId);
      } catch (_) { /* 忽略 */ }
      drag.start = { screenX: event.screenX, screenY: event.screenY };
      Promise.all([
        windowControl('outer_position').catch(() => null),
        windowControl('scale_factor').catch(() => 1),
      ]).then(([position, factor]) => {
        if (!drag) return;
        const scale = Number(factor) || 1;
        drag.scale = scale;
        drag.origin = position
          ? { x: (Number(position.x) || 0) / scale, y: (Number(position.y) || 0) / scale }
          : null;
      });
      return true;
    },
    move(event) {
      if (!drag) return;
      if (!drag.moved && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) > threshold) {
        drag.moved = true;
        onDragStart?.();
      }
      if (!drag.moved) return;
      if (host()) {
        if (!drag.origin || !drag.start) return;
        windowControl('set_position', {
          value: {
            Logical: {
              x: drag.origin.x + (event.screenX - drag.start.screenX),
              y: drag.origin.y + (event.screenY - drag.start.screenY),
            },
          },
        }).catch(() => {});
        return;
      }
      call('kuro_window_drag_move').catch(() => {});
    },
    up() {
      if (!drag) return;
      const done = drag;
      drag = null;
      if (!host()) call('kuro_window_drag_end').catch(() => {});
      if (!done.moved) onTap?.();
      else onDragEnd?.();
    },
    get active() {
      return !!drag;
    },
  };
}


/**
 * 在光标处弹出宠物右键菜单，并保证菜单完整落在当前窗口内。
 *
 * 自定义窗口本身可以被拖到屏幕边缘，甚至只露出半个窗口；如果只按 clientX/Y
 * 放置菜单，靠近右/下边缘时菜单会被窗口裁掉。这里先显示再量实际尺寸，
 * 按可用空间向上/向左翻转，最后夹到 6px 安全边距内。
 */
function placePetMenu(menu, x, y, visible = null) {
  const margin = 6;
  const w = menu.offsetWidth || 160;
  const h = menu.offsetHeight || 300;
  // 贴边时窗口会伸出屏幕右缘：光标虽然落在猫身上，但光标右侧可能已经没有
  // 屏幕了。菜单必须向左展开，否则右半截在屏幕外，表现为"被截断且点不动"。
  const rawX = menu.__preferLeft ? x - w - 8 : x;
  const right = visible?.right ?? window.innerWidth;
  const bottom = visible?.bottom ?? window.innerHeight;
  const maxX = Math.max(margin, right - w - margin);
  const maxY = Math.max(margin, bottom - h - margin);
  menu.style.left = `${Math.min(Math.max(margin, rawX), maxX)}px`;
  menu.style.top = `${Math.min(Math.max(margin, y), maxY)}px`;
}

/** 用宿主几何算出窗口真正可见的 CSS 区域，再夹一次菜单位置。 */
async function refineMenuViewport(menu) {
  const api = hostWindow();
  if (!menu || !api?.info || !api?.screenInfo) return;
  try {
    const [info, screen] = await Promise.all([
      api.info().catch(() => null),
      api.screenInfo().catch(() => null),
    ]);
    if (!info?.position || !info?.size || !screen?.width) return;
    const factor = Number(info.scaleFactor) || 1;
    const winX = Number(info.position.x) / factor;
    const winY = Number(info.position.y) / factor;
    const winW = Number(info.size.width) / factor;
    const winH = Number(info.size.height) / factor;
    const screenW = Number(screen.width) / factor;
    const screenH = Number(screen.height) / factor;
    menu.__visibleRect = {
      right: Math.max(0, Math.min(window.innerWidth, winX + winW - Math.max(0, winX))),
      bottom: Math.max(0, Math.min(window.innerHeight, winY + winH - Math.max(0, winY))),
    };
    // 屏幕坐标也可能是负的（窗口跨到副屏左侧），这里只处理常见的右/下溢出。
    if (screenW > 0 && winX < screenW) {
      menu.__visibleRect.right = Math.max(0, Math.min(window.innerWidth, screenW - Math.max(0, winX)));
    }
    if (screenH > 0 && winY < screenH) {
      menu.__visibleRect.bottom = Math.max(0, Math.min(window.innerHeight, screenH - Math.max(0, winY)));
    }
    placePetMenu(menu, menu.__anchorX || 0, menu.__anchorY || 0, menu.__visibleRect);
  } catch (_) { /* 拿不到宿主几何时沿用窗口内夹取 */ }
}

export function showPetMenuAt(menu, event, options = {}) {
  if (!menu) return;
  menu.hidden = false;
  // 贴边时多窗同层，菜单窗必须抬到最上层，否则会被旁边猫的透明窗压住点不到。
  void raiseWindow();
  // 记住光标锚点和展开方向：二级菜单翻页后要用同一锚点重新夹取定位。
  const x = Number(event?.clientX) || 0;
  const y = Number(event?.clientY) || 0;
  menu.__anchorX = x;
  menu.__anchorY = y;
  menu.__preferLeft = !!options.preferLeft;
  placePetMenu(menu, x, y, menu.__visibleRect || null);
  void refineMenuViewport(menu);
}

/** 每次打开菜单前回到根页，避免上次停留的子页残留。 */
export function resetPetMenu(menu) {
  if (!menu) return;
  for (const page of menu.querySelectorAll('.pet-menu-page')) {
    page.hidden = page.dataset.page !== 'root';
  }
}

/** 二级菜单翻页：显示目标页，保持弹出锚点并按新尺寸重新夹取。 */
export function goPetMenuPage(menu, pageName) {
  if (!menu) return;
  for (const page of menu.querySelectorAll('.pet-menu-page')) {
    page.hidden = page.dataset.page !== pageName;
  }
  placePetMenu(menu, menu.__anchorX || 0, menu.__anchorY || 0, menu.__visibleRect || null);
  void refineMenuViewport(menu);
}

/**
 * 智能穿透：让透明区不挡鼠标、只有猫身可点。
 *
 * 原理：整窗 clickThrough 是全有或全无，没法只穿透透明像素。这里前端定期用
 * 引擎 hitTest 在窗口内采样出猫身的归一化包围盒（0..1），上报给 native；
 * native 的全局鼠标钩子在光标进入/离开该盒时动态切窗口的 WS_EX_TRANSPARENT。
 * 窗口穿透后前端收不到 pointermove，所以判断必须由 native 钩子做。
 *
 * 当用户显式开启「整窗穿透」时应 stop()（注销注册），让宿主 clickThrough 接管。
 */
export function createSmartClick({
  title, canvas, hitTest, preciseHitTest = null, fixedBox, getEnabled,
  preciseHit = false, onEnter = null, onLeave = null,
}) {
  let timer = null;
  let enabled = false;
  let lastPaint = '';
  let wasInside = false;

  /** 在窗口内按网格采样猫身命中区，返回归一化 [x0,y0,x1,y1]，没有命中返回 null。 */
  function sampleBox() {
    // 上游 2D 引擎的 dafeiyu hitTest 只在贴边时命中，常态用固定中心盒代替。
    if (fixedBox) return fixedBox;
    // ⚠️ 采样必须用宽松的 hitTest，不能用 preciseHitTest。preciseHitTest 带逐点
    // 过滤（贴边可见头盒 / raycast），在睡眠/姿态/引擎未命中时 11×13 网格可能
    // 全落空 → box=null → 窗口永久穿透 → 右键/点击都进不了 canvas（"菜单触发不了"）。
    // 采样只要"大致猫身盒"即可，精确判定留给 tickHost 里的 inside 那一步。
    if (!canvas || typeof hitTest !== 'function') return null;
    const sampleHit = hitTest;
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 4 || rect.height < 4) return null;
    let x0 = 1, y0 = 1, x1 = 0, y1 = 0, hits = 0;
    const cols = 11, rows = 13;
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        const fx = (col + 0.5) / cols;
        const fy = (row + 0.5) / rows;
        if (!sampleHit(rect.left + fx * rect.width, rect.top + fy * rect.height)) continue;
        hits++;
        if (fx < x0) x0 = fx;
        if (fy < y0) y0 = fy;
        if (fx > x1) x1 = fx;
        if (fy > y1) y1 = fy;
      }
    }
    // 兜底：这一帧 raycast 全落空（引擎刚加载/切场景/睡眠姿态）时不要返回 null，
    // 否则 tick 会判定 no-cat-box → 整窗永久穿透 → 右键/点击都进不了 canvas。
    // 给一个中心保守盒，宁可这段时间透明区多挡一点，也不能让猫彻底点不到。
    if (!hits) {
      peekLog('sampleBox fallback center box (no raycast hits)');
      return [0.36, 0.34, 0.64, 0.66];
    }
    // 外扩一点给点击留余量；尾部甩动/场景切换时也能点到。
    const padX = 1 / cols, padY = 1 / rows;
    return [
      Math.max(0, x0 - padX), Math.max(0, y0 - padY),
      Math.min(1, x1 + padX), Math.min(1, y1 + padY),
    ];
  }

  // 新宿主：智能穿透完全走宿主窗口命令（clickThrough + info + cursor），
  // 不碰 native —— native 的 AppKit 调用在 tokio 线程上会抛 ObjC 异常把主程序带崩。
  const api = hostWindow();
  const useHost = !!(api && typeof api.clickThrough === 'function' && typeof api.info === 'function');
  // 事件驱动光标（路线 A）：宿主主动把全局光标位置推过来，前端不再每 16ms
  // 跨进程查 cursor_position。老宿主没有该 API 时静默降级回轮询。
  const inputApi = window.otools?.input;
  const cursorDriven = !!(inputApi && typeof inputApi.onCursor === 'function'
    && typeof inputApi.cursorTrack === 'function');
  let unCursor = null;
  let cursorTrackOn = false;
  let evaluating = false;
  let lastCursor = null;
  let stickyTimer = null;
  let infoCache = null;
  let infoAt = 0;
  // 菜单打开期间必须让整个窗口可交互：光标在菜单上时已经离开猫身命中盒，
  // 智能穿透会把窗口设成穿透，菜单就点不动、二级菜单也悬停不出来。
  let suspended = false;
  // ⚠️ 交互粘性：光标命中猫身后，极短时间内即使 raycast 抖动判 outside 也保持
  // 可交互。猫一直在动（呼吸/尾巴/姿态），逐点 hitTest 某些帧会判 outside →
  // 窗口切穿透 → 右键恰好落在那一帧就穿到桌面（"右键菜单经常失灵"）。
  // 200ms 只用来覆盖 raycast 抖动 + 16ms tick 的响应窗口：新宿主有全局右键
  // 热区，右键落在猫身时 onHit 会先 wake() 立即唤醒窗口，不再需要 1 秒粘性。
  // 贴边时窗口 420×460 大部分是透明区，1 秒粘性会让摸过猫之后透明区继续
  // 挡住下面窗口的操作；压到 200ms 后离开猫身几乎立刻恢复穿透。
  const INTERACTIVE_STICK_MS = 200;
  let interactiveUntil = 0;
  // 拖动期间冻结智能穿透：拖动由 pointermove 驱动，窗口会跟着实时移动，
  // 此时任何 tick 拿缓存位置（哪怕 250ms）判 outside 都会把窗口切回穿透，
  // 掐断后续的 pointermove —— 表现就是「拖一下就断 / 要停一下才能拖」。
  // hold() 同时强制整窗可交互，保证 pointerdown 之后全程可达。
  let held = false;
  let ticking = false;

  async function forceInteractive() {
    // 菜单打开：整窗要可交互。同步缓存，否则后续 tick 会以为已经是 false 而跳过。
    lastThrough = false;
    if (useHost) {
      await api.clickThrough(false).catch(() => {});
      return;
    }
    await call('kuro_smart_click_enable', { enabled: false }).catch(() => {});
  }

  /** 立即把窗口从穿透态唤醒，不等下一次 tick。右键命中/按下时用。 */
  async function wake() {
    if (!useHost || suspended) return;
    await applyThrough(false, 'wake');
  }

  /**
   * 拖动开始：冻结智能穿透轮询并强制整窗可交互。
   * 拖动由 pointermove 实时移动窗口，不能再让 tick 用窗口位置缓存判 inside/outside
   * （那会在窗口移动后误判 outside 切回穿透，直接掐断拖动）。
   */
  function hold() {
    if (suspended) return;
    held = true;
    interactiveUntil = Infinity;
    lastThrough = false;
    if (useHost) void api.clickThrough(false).catch(() => {});
  }

  /** 拖动结束：解冻；下一次 tick 会按光标是否还在猫身重新决定穿透。 */
  function release() {
    held = false;
    interactiveUntil = Date.now() + INTERACTIVE_STICK_MS;
  }

  // ⚠️ 智能穿透的黄金法则：任何"拿不准"的情况都必须穿透（clickThrough=true），
  // 绝不整窗可交互。窗口 420×460（物理 840×922）远大于猫身，一旦误判成可交互，
  // 整片透明区就会挡住下面所有软件的操作。猫暂时点不到 < 挡住用户的正常工作。
  let lastThrough = null;
  async function applyThrough(through, reason) {
    // 菜单打开期间绝不设穿透：suspend() 只能 clearInterval，取消不了已经进入
    // tickHost、正卡在 await 光标/几何上的 tick。那种 tick 恢复后会带着
    // cursor-outside 走这里，把 forceInteractive() 刚设好的可交互又变回穿透，
    // 表现就是「右键菜单弹不出来 / 弹出后立刻点不到」。
    if (suspended && through) return;
    if (lastThrough === through) return;
    lastThrough = through;
    peekLog(`smart-click through=${through} (${reason})`);
    await api.clickThrough(through).catch(() => {});
  }

  // ⚠️ 窗口一旦切成 click-through，WKWebView 就再也收不到 pointermove。
  // 引擎的 peekHoveredNow 会停在 true，猫就一直"被 hover"、永远探头。
  // 离开命中区/失去采样时必须主动清一次，别等浏览器补事件。
  function notifyLeave(force = false) {
    if (!force && !wasInside) return;
    wasInside = false;
    if (onLeave) {
      try { onLeave(); } catch (_) { /* 引擎未就绪时忽略 */ }
    }
  }

  /**
   * 用一次光标位置（物理屏幕坐标 {x,y}）做完整命中判定。
   * tickHost（轮询降级）和宿主光标推送事件共用这一份逻辑，保证两条路径行为一致。
   */
  async function evaluate(cursor) {
    // 拖动中冻结：窗口正随 pointermove 移动，任何基于旧位置的判定都会掐断拖动。
    if (held || suspended) return;
    const want = typeof getEnabled === 'function' ? !!getEnabled() : true;
    enabled = want;
    if (!want) {
      interactiveUntil = 0;
      notifyLeave();
      await applyThrough(true, 'disabled');
      return;
    }
    const box = sampleBox();
    if (!box) {
      // 采样不到猫身（睡眠/隐私/场景切换/引擎未就绪）→ 穿透，不挡软件。
      interactiveUntil = 0;
      notifyLeave();
      await applyThrough(true, 'no-cat-box');
      return;
    }
    // 200ms：自由漫游/缩放时窗口会移动，1 秒缓存会让 inside 判定用旧位置，
    // 光标明明还在猫身上却被判 outside → 切穿透 → 点不到。拖动时另有 hold() 冻结。
    if (!infoCache || Date.now() - infoAt > 200) {
      infoCache = await api.info().catch(() => null);
      infoAt = Date.now();
    }
    const position = infoCache?.position;
    const size = infoCache?.size;
    if (!cursor || !position || !size) {
      // 拿不到光标/几何时保持旧状态会卡在可交互态 → 兜底穿透。
      interactiveUntil = 0;
      notifyLeave();
      await applyThrough(true, 'no-cursor-or-geometry');
      return;
    }
    const left = position.x + box[0] * size.width;
    const top = position.y + box[1] * size.height;
    const right = position.x + box[2] * size.width;
    const bottom = position.y + box[3] * size.height;
    let inside = cursor.x >= left && cursor.x <= right && cursor.y >= top && cursor.y <= bottom;
    const factor = Number(infoCache?.scaleFactor) || 1;
    const rect = canvas.getBoundingClientRect();
    const clientX = rect.left + (cursor.x - position.x) / factor;
    const clientY = rect.top + (cursor.y - position.y) / factor;
    // 多猫贴边时命中盒会重叠：逐点 hitTest 确认光标真的落在本猫身上，
    // 否则多个窗口同时可点，z 序高的透明窗会抢走本该给另一只猫的点击。
    // ⚠️ preciseHitTest 必须作为权威判定，不能先用 raycast 采样盒做门槛。
    // 贴边猫头在采样盒外但包含在 head box 里；旧写法 `inside && preciseHit`
    // 会让窗口永远判 cursor-outside，pointerdown 到不了 webview，拖动失效。
    if (preciseHit && typeof hitTest === 'function' && canvas) {
      inside = !!(preciseHitTest || hitTest)(clientX, clientY);
    }
    // 交互粘性：命中猫身就续期；之后短时间内的 raycast 抖动（猫在动/边缘点）
    // 不再把窗口切回穿透，确保「移到猫身上→按下右键」这段窗口可交互。
    const now = Date.now();
    if (inside) interactiveUntil = now + INTERACTIVE_STICK_MS;
    const keepInteractive = inside || now < interactiveUntil;
    // ⚠️ 事件驱动下宿主只在光标「移动」时推送：若最后一个 outside 事件落在 sticky
    // 窗口内（用户快速移开后停住），之后没有新事件来在粘性到期后恢复穿透。
    // 这里安排一次性定时器，到期后用最后光标位置重判；新事件到来会重置它。
    if (cursorDriven && !inside && keepInteractive) {
      if (stickyTimer) clearTimeout(stickyTimer);
      const delay = Math.max(0, interactiveUntil - Date.now()) + 10;
      stickyTimer = setTimeout(() => {
        stickyTimer = null;
        if (lastCursor && cursorTrackOn) void runEval(lastCursor);
      }, delay);
    } else if (stickyTimer) {
      clearTimeout(stickyTimer);
      stickyTimer = null;
    }
    // 光标进入本猫时把本窗提到同层最前：点击就落在用户正在指向的那只猫上。
    if (inside && !wasInside) {
      void raiseWindow();
      // 窗口刚从「穿透」切成「可交互」时，光标已经停在猫身上，macOS 不会再补发
      // pointermove → 引擎收不到指针、贴边猫不探头。主动喂一次当前光标位置。
      if (onEnter) {
        try { onEnter(clientX, clientY, rect); } catch (_) { /* 引擎未就绪时忽略 */ }
      }
    } else if (!inside) {
      // 不能只在 wasInside 为真时清一次：2D 引擎的 hover 状态会被自己的
      // isCursorNearPeekHead 重新猜回 true。窗口在穿透期间每次 tick 都兜底清。
      notifyLeave(true);
    }
    wasInside = inside;
    await applyThrough(!keepInteractive,
      inside ? 'cursor-on-cat' : keepInteractive ? 'interactive-stick' : 'cursor-outside');
  }

  async function tickHost() {
    // 事件驱动时宿主主动推光标，这里不再跨进程查询；判定全交给 onCursor 回调。
    // 仅当 getEnabled 关闭（需要立即切回整窗穿透）时才兜底走一次。
    if (cursorDriven) {
      const want = typeof getEnabled === 'function' ? !!getEnabled() : true;
      if (!want) await evaluate(null);
      return;
    }
    const cursor = await hostInvoke('otools_host_cursor_position').catch(() => null);
    await evaluate(cursor);
  }

  /** 宿主光标推送回调：屏幕坐标与 otools_host_cursor_position 同源同单位。 */
  function onHostCursor(move) {
    if (cursorTrackOn && move && Number.isFinite(move.screenX) && Number.isFinite(move.screenY)) {
      void runEval({ x: move.screenX, y: move.screenY });
    }
  }

  /** 串行化判定：宿主 60fps 推送可能比一次 evaluate 的 IPC 更快，避免交错。 */
  async function runEval(cursor) {
    if (cursor) lastCursor = cursor;
    if (evaluating) return;
    evaluating = true;
    try { await evaluate(cursor); } catch (_) { /* 判定失败静默降级 */ }
    finally { evaluating = false; }
  }

  async function tick() {
    // 防重入：tickHost 里有多次 IPC（info/cursor/clickThrough），16ms 间隔下
    // 上一次还没跑完就再进一次会拿到交错的旧光标状态，导致穿透状态抖动。
    if (ticking) return;
    ticking = true;
    try {
      if (useHost) {
        try { await tickHost(); } catch (_) { /* 宿主窗口命令不可用时静默降级 */ }
        return;
      }
      const want = typeof getEnabled === 'function' ? !!getEnabled() : true;
      if (want !== enabled) {
        enabled = want;
        await call('kuro_smart_click_enable', { enabled });
      }
      if (!enabled) return;
      const box = sampleBox();
      const key = box ? box.map((v) => v.toFixed(2)).join(',') : 'none';
      if (key !== lastPaint) {
        lastPaint = key;
        await call('kuro_smart_click', { title, box });
      }
    } catch (_) { /* 原生不可用时静默降级 */ }
    finally { ticking = false; }
  }

  /** 订阅宿主光标推送并开启推送；重复调用幂等。 */
  async function startCursor() {
    if (!cursorDriven || cursorTrackOn) return;
    try {
      if (!unCursor) unCursor = await inputApi.onCursor(onHostCursor);
      await inputApi.cursorTrack(true);
      cursorTrackOn = true;
      // 开启后立即用最近一次已知位置判定一帧（宿主首帧也会推当前位置，双保险）。
      const pos = await hostInvoke('otools_host_cursor_position').catch(() => null);
      if (pos) void runEval(pos);
    } catch (_) {
      // 订阅失败退回轮询：timer 仍在跑，行为与老宿主一致。
      cursorTrackOn = false;
    }
  }

  /** 停止宿主光标推送并退订；保留订阅句柄以便下次 start 复用。 */
  async function stopCursor() {
    if (!cursorDriven || !cursorTrackOn) return;
    cursorTrackOn = false;
    try { await inputApi.cursorTrack(false); } catch (_) { /* 宿主已停则忽略 */ }
  }

  return {
    start() {
      if (timer || suspended) return;
      lastPaint = '';
      enabled = false;
      lastThrough = null;
      wasInside = false;
      void tick();
      // 事件驱动时主判定走 onCursor，这里只保留 250ms 低频兜底：
      // 刷新 info 缓存、并在用户关闭智能穿透时切回整窗穿透。老宿主仍走 16ms 轮询。
      timer = setInterval(() => void tick(), useHost ? (cursorDriven ? 250 : 16) : 120);
      if (cursorDriven) void startCursor();
    },
    stop() {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      enabled = false;
      wasInside = false;
      // 清缓存：下次 start() 时第一次 tick 必定重新应用穿透状态。
      lastThrough = null;
      if (stickyTimer) { clearTimeout(stickyTimer); stickyTimer = null; }
      if (cursorDriven) void stopCursor();
      // ⚠️ 不要在这里碰 clickThrough！stop() 只在用户开启「整窗穿透」时被调用，
      // 调用方 syncClickThrough 已经 setClickThrough(true)。旧代码这里写死
      // clickThrough(false) 会把整窗穿透覆盖掉，窗口反而可交互、挡住别的软件。
      if (!useHost) void call('kuro_smart_click_enable', { enabled: false }).catch(() => {});
    },
    /** 右键命中/按下时立即唤醒窗口，不等下一次 tick。 */
    wake,
    /** 拖动开始/结束：冻结/恢复智能穿透，避免窗口移动时被旧位置误判掐断拖动。 */
    hold,
    release,
    /** 菜单/二级菜单打开期间挂起：停掉轮询与光标推送并强制窗口可交互。 */
    suspend() {
      if (suspended) return;
      suspended = true;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      enabled = false;
      wasInside = false;
      if (stickyTimer) { clearTimeout(stickyTimer); stickyTimer = null; }
      if (cursorDriven) void stopCursor();
      void forceInteractive();
    },
    resume() {
      // 只清挂起标记，是否重新开启由调用方按当前设置走 syncClickThrough 决定。
      suspended = false;
    },
    get suspended() {
      return suspended;
    },
    /**
     * 智能穿透轮询是否已在运行。调用方（syncClickThrough 每 1.5s 触发）必须
     * 用它判断：已运行时不要再碰窗口的 clickThrough 状态——否则会把 tick
     * 刚设成「可交互」的窗口打回穿透，而 lastThrough 缓存还停在 false，
     * tick 去重后不再纠正 → 光标在猫身上却一直穿透 → 点不到猫。
     */
    get running() {
      return !!timer && !suspended;
    },
  };
}

/**
 * 宿主全局右键热区接入（需要宿主 input.rightClickHotspot / onRightClick）。
 *
 * 透明浮窗用 clickThrough 让透明区不挡鼠标，webview 因此收不到 contextmenu——逐帧
 * raycast 判定在多猫贴边时抖动，右键经常穿到桌面。这里改由宿主全局右键钩子命中
 * 窗口热区后主动通知（带窗口内 CSS 坐标），本 helper 再做一次精确命中判定，确认
 * 后回调 onHit 弹菜单。老宿主没有该 API 时静默降级，页面仍用 webview contextmenu。
 *
 * @returns {{ install: (rects:number[][]) => Promise<boolean> }} install 返回是否成功接入
 */
export function createHostRightClick({ hitTest, onHit, claim }) {
  const api = window.otools?.input;
  const supported = typeof api?.rightClickHotspot === 'function'
    && typeof api?.onRightClick === 'function';
  let installed = false;
  // 只有宿主已真正授权时页面才把右键完全交给宿主；否则继续用 webview contextmenu。
  let active = false;

  async function handle(hit) {
    if (!hit || !Number.isFinite(hit.clientX) || !Number.isFinite(hit.clientY)) {
      peekLog('host-right-click recv invalid hit');
      return;
    }
    peekLog(`host-right-click recv at=${Math.round(hit.clientX)},${Math.round(hit.clientY)}`);
    // 宿主热区是宽松矩形；这里用引擎精确命中再判一次，避免多猫重叠时抢错。
    const precise = typeof hitTest !== 'function' || !!hitTest(hit.clientX, hit.clientY);
    peekLog(`host-right-click precise=${precise}`);
    if (!precise) return;
    // 多猫贴边窗口热区重叠，宿主会把同一次右键通知给所有猫。所有猫窗口共享同一个
    // 原生实例，先经过这里的只有一只能 claim 成功，避免一次右键弹两个菜单。
    if (typeof claim === 'function') {
      let claimed = false;
      try {
        const result = await claim(hit.ts || Date.now());
        claimed = !!result?.claimed;
      } catch (_) { /* claim 失败时宁可不弹，也不能弹两个 */ }
      if (!claimed) {
        peekLog('host-right-click lost claim');
        return;
      }
    }
    peekLog(`host-right-click hit at=${Math.round(hit.clientX)},${Math.round(hit.clientY)}`);
    try { onHit?.(hit); } catch (_) { /* 页面回调异常不影响宿主 */ }
  }

  async function install(rects) {
    if (!supported) {
      peekLog('host-right-click unsupported (old host)');
      return false;
    }
    try {
      if (!installed) {
        await api.onRightClick((hit) => { void handle(hit); });
        installed = true;
      }
      const status = typeof api.status === 'function' ? await api.status().catch(() => null) : null;
      peekLog(`host-right-click status=${JSON.stringify(status || {})}`);
      active = !status || status.permission === 'granted';
      const result = await api.rightClickHotspot(rects || []);
      peekLog(`host-right-click installed registered=${result?.registered ?? '?'} event=${result?.event || '?'}`);
      return true;
    } catch (error) {
      peekLog(`host-right-click install failed: ${String(error && error.message ? error.message : error)}`);
      active = false;
      return false;
    }
  }

  return {
    install,
    supported,
    get active() { return active; },
  };
}

export function pageMode() {
  return window.otools?.pageMode?.() || 'window';
}

export function themeInfo() {
  const injected = window.__OTOOLS_THEME__ || {};
  const resolved = injected.resolvedTheme
    || (window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  return {
    mode: resolved,
    accent: injected.themeAccent || '#e290b2',
  };
}

export function applyTheme(root = document.documentElement) {
  const info = themeInfo();
  root.dataset.theme = info.mode;
  root.style.setProperty('--accent', info.accent);
  return info;
}

export function onThemeChange(handler) {
  const listener = (event) => {
    const detail = event.detail || window.__OTOOLS_THEME__ || {};
    handler(detail.resolvedTheme || 'light', detail.themeAccent);
  };
  window.addEventListener('otools-theme-changed', listener);
  return () => window.removeEventListener('otools-theme-changed', listener);
}

export async function aiAvailable() {
  return typeof window.otools?.ai?.consume === 'function';
}

// ── 报数喵叫音效 ──────────────────────────────────────────────────────────
// 纯 WebAudio 合成一声软萌「喵~」，不依赖 mp3 资源（自定义 scheme 下 fetch 不可靠）。
// 频率先上扬再滑落 + 轻微颤音，triangle 波；数字越大基频越高，报数 1,2,3 有形似音阶的上行感。
let meowCtx = null;
function ensureMeowCtx() {
  if (meowCtx && meowCtx.state !== 'closed') return meowCtx;
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return null;
  try {
    meowCtx = new AC();
  } catch (_) {
    meowCtx = null;
  }
  return meowCtx;
}

/**
 * 播一声喵叫。重复调用会各自发一声（报数时每只猫各叫一声）。
 * @param {number} n 报的数字，仅用于微微抬高音调（1~12 映射到小范围）
 * @param {boolean} muted 用户是否静音；true 时静默返回
 */
export function playMeow(n = 1, muted = false) {
  if (muted) return;
  const ctx = ensureMeowCtx();
  if (!ctx) return;
  if (ctx.state === 'suspended') { try { void ctx.resume(); } catch (_) {} }
  try {
    const t0 = ctx.currentTime + 0.005;
    // 数字映射到基频：1→~560Hz，逐只微升，最高约 +7 个半音，像"哆来咪"往上报。
    const step = Math.max(0, Math.min(12, (Number(n) || 1) - 1));
    const base = 520 * Math.pow(2, step / 24); // 每两级升一个半音，温和不刺耳
    const out = ctx.createGain();
    out.gain.value = 0.9;
    out.connect(ctx.destination);

    const voice = ctx.createOscillator();
    voice.type = 'triangle';
    // 喵的轮廓：起音略低 → 迅速上扬到峰值 → 慢慢滑落收尾。
    voice.frequency.setValueAtTime(base * 0.78, t0);
    voice.frequency.exponentialRampToValueAtTime(base * 1.12, t0 + 0.09);
    voice.frequency.exponentialRampToValueAtTime(base * 0.82, t0 + 0.30);
    voice.frequency.exponentialRampToValueAtTime(base * 0.62, t0 + 0.42);

    // 颤音让合成音更像真猫叫，而不是纯电子音。
    const vib = ctx.createOscillator();
    vib.type = 'sine';
    vib.frequency.value = 22;
    const vibGain = ctx.createGain();
    vibGain.gain.value = 14;
    vib.connect(vibGain);
    vibGain.connect(voice.frequency);

    // 低通柔化 triangle 的谐波，听起来更圆润。
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(2600, t0);
    lp.frequency.exponentialRampToValueAtTime(1100, t0 + 0.42);

    const vg = ctx.createGain();
    vg.gain.setValueAtTime(0.0001, t0);
    vg.gain.linearRampToValueAtTime(0.14, t0 + 0.04);
    vg.gain.setValueAtTime(0.14, t0 + 0.20);
    vg.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.44);

    voice.connect(lp);
    lp.connect(vg);
    vg.connect(out);
    voice.start(t0);
    vib.start(t0);
    voice.stop(t0 + 0.46);
    vib.stop(t0 + 0.46);
    voice.onended = () => {
      try {
        voice.disconnect(); vib.disconnect(); vibGain.disconnect();
        lp.disconnect(); vg.disconnect(); out.disconnect();
      } catch (_) {}
    };
  } catch (_) {
    // 自动播放被拦或无音频设备时静默失败，不影响报数气泡。
  }
}
