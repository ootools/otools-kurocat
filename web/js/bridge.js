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
  if (error instanceof Error) return error;
  if (typeof error === 'string' && error) return new Error(error);
  const record = error && typeof error === 'object' ? error : null;
  const text = record?.message || record?.error || record?.detail || record?.code;
  if (text) return new Error(String(text));
  try {
    const json = JSON.stringify(error);
    return new Error(json && json !== '{}' ? json : String(error));
  } catch (_) {
    return new Error(String(error));
  }
}

function unwrap(result) {
  if (result && typeof result === 'object' && Object.prototype.hasOwnProperty.call(result, 'ok')) {
    if (result.ok === false) throw new Error(result.error || '原生调用失败');
    return Object.prototype.hasOwnProperty.call(result, 'data') ? result.data : result;
  }
  return result;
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

/** 打开一只猫的桌宠窗口：默认 3D，大肥鱼传 'sprite' 走上游完整 2D 引擎独立窗口。 */
export async function openPet(engine = '3d', catId = '') {
  const sprite = isSprite(engine);
  const safeId = String(catId || '').slice(0, 200);
  const file = sprite ? 'dafeiyu.html' : 'pet3d.html';
  return hostInvoke('open_custom_plugin_window', {
    windowId: petWindowId(safeId, engine),
    title: petTitle(safeId, engine),
    url: safeId ? `${file}?cat=${encodeURIComponent(safeId)}` : file,
    options: sprite ? WINDOW_OPTIONS_SPRITE : WINDOW_OPTIONS,
  });
}

/** 收起全部猫咪窗口（宿主命令不支持按 windowId 关闭）。 */
export async function closePet() {
  return hostInvoke('close_custom_plugin_windows', {});
}

export async function listWindows() {
  return hostInvoke('list_custom_plugin_windows') || [];
}

export async function windowControl(command, args = {}) {
  const label = window.__TAURI_INTERNALS__?.metadata?.currentWindow?.label || '';
  return hostInvoke(`plugin:window|${command}`, { label, ...args });
}

// ── 窗口控制：跨平台 ─────────────────────────────────────────────────────
//
// native 的 window.rs 只有 Windows 实现（FindWindow + SetWindowPos），
// macOS / Linux 分支全是 no-op，于是拖动、单只收起、重置位置、一键排列在
// macOS 上「点了没反应」。自定义窗口的 label 形如
// `tools-tab-custom-<hex>-<hex>-<hex>`，正好命中 capability 的 `tools-tab-*`，
// 本来就带 core:window 的 start-dragging / set-position / hide / close 权限，
// 所以非 Windows 平台直接改用宿主窗口命令，Windows 仍走原来的 Win32 实现。

/** 平台标记（native 的 `kuro_state.platform` 是权威值：windows / macos / linux）。 */
let platformOs = 'windows';
export function setPlatformOs(value) {
  const next = String(value || '').trim().toLowerCase();
  if (next) platformOs = next;
}
/** 只有 Windows 有 native 窗口实现。 */
export function usesNativeWindowOps() {
  return platformOs === 'windows';
}

/** 按 windowId 找自定义窗口的 label（宿主 list 返回 { label, windowId }）。 */
export async function customWindowLabel(windowId) {
  const list = await listWindows().catch(() => []);
  const found = (Array.isArray(list) ? list : []).find((item) => item?.windowId === windowId);
  return found?.label || '';
}

/** 只收起一只猫。Windows 按窗口标题发 WM_CLOSE；其他平台按 label 关窗口。 */
export async function closePetWindow(engine, catId) {
  const title = petTitle(catId, engine);
  if (usesNativeWindowOps()) {
    try {
      return await call('kuro_window_close', { title });
    } catch (_) { /* 落到宿主窗口命令 */ }
  }
  const label = await customWindowLabel(petWindowId(catId, engine));
  if (!label) throw new Error(`找不到宠物窗口：${title}`);
  return windowControl('close', { label });
}

/** 收起当前宠物窗口（宠物页面内调用，label 就是自己）。 */
export async function closeSelfPet() {
  if (usesNativeWindowOps()) {
    try {
      return await call('kuro_window_close', { title: currentPet().title });
    } catch (_) { /* 落到宿主窗口命令 */ }
  }
  return windowControl('close');
}

/** 隐藏当前宠物窗口（不销毁，可从面板再唤回）。 */
export async function hideSelfPet() {
  if (usesNativeWindowOps()) {
    try {
      return await call('kuro_window_hide', { title: currentPet().title });
    } catch (_) { /* 落到宿主窗口命令 */ }
  }
  return windowControl('hide');
}

/** 窗口物理尺寸（宿主返回 PhysicalSize，非 Windows 平台用来算排列）。 */
async function windowSize(label) {
  const size = await windowControl('outer_size', { label });
  return { width: Number(size?.width) || 300, height: Number(size?.height) || 340 };
}

/**
 * 把上屏的猫咪按屏幕右下角起、从右往左铺开。
 * Windows 交给 native（EnumWindows + SetWindowPos）；其他平台在宿主侧用
 * outer_size / primary_monitor / set_position 算同样的网格。
 */
export async function arrangePetWindows() {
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
  const margin = 8;
  const gap = 12;
  const windows = [];
  for (const item of list) {
    windows.push({ label: item.label, ...(await windowSize(item.label)) });
  }
  const maxW = Math.max(...windows.map((item) => item.width), 300);
  const maxH = Math.max(...windows.map((item) => item.height), 340);
  const cellW = maxW + gap;
  const cellH = maxH + gap;
  const cols = Math.max(1, Math.floor((screenW - margin * 2 + gap) / cellW));
  const placed = [];
  for (const [index, item] of windows.entries()) {
    const col = index % cols;
    const row = Math.floor(index / cols);
    const x = Math.max(margin, screenW - margin - col * cellW - item.width);
    const y = Math.max(margin, screenH - margin - row * cellH - item.height);
    await windowControl('set_position', { label: item.label, value: { Physical: { x, y } } })
      .catch(() => {});
    placed.push({ label: item.label, x, y, w: item.width, h: item.height });
  }
  return {
    arranged: placed.length,
    cols,
    rows: Math.ceil(placed.length / cols),
    screen: { w: screenW, h: screenH },
    windows: placed,
  };
}

/** 把上屏的猫咪收回右下角（「重置位置」在没有 native 的平台上的等价实现）。 */
export async function resetPetPositions(title = PET_TITLE_PREFIX) {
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
 * - Windows：pointerdown 记光标/窗口原点，pointermove 推位置（native 轮询光标）。
 * - 其他平台：用 `outer_position` 拿起点、`set_position` 跟着光标推窗口。
 *   这里**不用** `start_dragging`：tao 在 macOS 上依赖 `NSApp.currentEvent`，
 *   异步 IPC 落地时事件已经派发完，`currentEvent` 为 nil 会直接放弃拖动。
 *   用 screenX/screenY 算位移而不是 movementX，避免窗口跟手后反馈抖动；
 *   同时 setPointerCapture，快速拖动甩出窗口也不会断。
 */
export function createPetDrag({ title, threshold = 5, onTap } = {}) {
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
      // 宿主侧：先抓指针，再取窗口当前位置（物理像素）与缩放
      try {
        event.currentTarget?.setPointerCapture?.(event.pointerId);
      } catch (_) { /* 忽略 */ }
      const start = { screenX: event.screenX, screenY: event.screenY };
      drag.start = start;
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
      if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) > threshold) drag.moved = true;
      if (!drag.moved) return;
      if (host()) {
        if (!drag.origin || !drag.start) return; // 起点还没回来，等下一次 move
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
    },
    get active() {
      return !!drag;
    },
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
