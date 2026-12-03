/**
 * OTools 宿主桥（纯前端插件，不依赖 npm SDK）。
 * - call(): 调本插件 native 方法，自动拆 {ok,data} 信封；
 * - hostInvoke(): 调宿主命令（窗口、剪贴板等）；
 * - openPet()/closePet(): panel 插件创建额外透明窗口。
 */
const UUID = 'otools-kurocat';
const RAW = window.__TAURI_INTERNALS__?.invoke?.bind(window.__TAURI_INTERNALS__);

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
      if (!RAW) throw error;
      if (!/unknown method|not found|不支持|no such/i.test(String(error?.message || error))) throw error;
    }
  }
  if (!RAW) throw new Error('当前环境不是 OTools 宿主，原生能力不可用');
  return unwrap(await RAW('native_plugin_invoke', { uuid: UUID, method, payload: args }));
}

export async function hostInvoke(command, args = {}) {
  if (RAW) return RAW(command, args);
  if (typeof window.otools?.invoke === 'function') return window.otools.invoke(command, args);
  return undefined;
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
  width: 300,
  height: 340,
  alwaysOnTop: true,
  decorations: false,
  skipTaskbar: true,
  transparent: true,
  resizable: true,
  windowType: 'overlay',
};

const WINDOW_OPTIONS_3D = {
  ...WINDOW_OPTIONS,
  width: 420,
  height: 460,
};

/**
 * 多猫窗口命名契约（Panel 与宠物窗口必须完全一致）：
 * - windowId: `pet-<catId>` / `pet3d-<catId>`，宿主只要求 1~256 字节无控制字符；
 * - title:    `KuroCat · 桌宠 · <catId>`，前缀与 native/window.rs 的
 *             PET_TITLE_PREFIX 对齐，EnumWindows 才能枚举到并一键排列；
 * - url:      `pet.html?cat=<catId>`，宠物窗口据此渲染指定猫而非全局 activeCat。
 * 不传 catId 时保留旧的单窗口命名，兼容已有用户与 pet3d.js 的 2D 降级。
 */
export const PET_TITLE_PREFIX = 'KuroCat · 桌宠';

function petWindowId(catId, use3d) {
  const base = use3d ? 'pet3d' : 'pet';
  return catId ? `${base}-${catId}` : base;
}

export function petTitle(catId, use3d) {
  const base = use3d ? `${PET_TITLE_PREFIX} 3D` : PET_TITLE_PREFIX;
  return catId ? `${base} · ${catId}` : base;
}

/** 当前宠物窗口的标识；Panel 页面调用时 catId 为空。 */
export function currentPet() {
  const catId = new URLSearchParams(location.search).get('cat') || '';
  const use3d = /(^|\/)pet3d\.html$/.test(location.pathname);
  return {
    catId,
    engine: use3d ? '3d' : '2d',
    title: petTitle(catId, use3d),
    windowId: petWindowId(catId, use3d),
  };
}

export async function openPet(engine = '2d', catId = '') {
  const use3d = engine === '3d';
  const safeId = String(catId || '').slice(0, 200);
  return hostInvoke('open_custom_plugin_window', {
    windowId: petWindowId(safeId, use3d),
    title: petTitle(safeId, use3d),
    url: use3d
      ? (safeId ? `pet3d.html?cat=${encodeURIComponent(safeId)}` : 'pet3d.html')
      : (safeId ? `pet.html?cat=${encodeURIComponent(safeId)}` : 'pet.html'),
    options: use3d ? WINDOW_OPTIONS_3D : WINDOW_OPTIONS,
  });
}

/** 收起全部猫咪窗口（宿主命令不支持按 windowId 关闭）。 */
export async function closePet() {
  return hostInvoke('close_custom_plugin_windows', {});
}

/** 只收起一只猫：native 按精确 window title 找到 HWND 后发 WM_CLOSE。 */
export async function closePetWindow(engine, catId) {
  return call('kuro_window_close', { title: petTitle(catId, engine === '3d') });
}

export async function listWindows() {
  return hostInvoke('list_custom_plugin_windows') || [];
}

export async function windowControl(command, args = {}) {
  const label = window.__TAURI_INTERNALS__?.metadata?.currentWindow?.label || '';
  return hostInvoke(`plugin:window|${command}`, { label, ...args });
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
