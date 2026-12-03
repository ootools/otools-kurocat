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

function petWindowId(catId, engine) {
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

/** 只收起一只猫：native 按精确 window title 找到 HWND 后发 WM_CLOSE。 */
export async function closePetWindow(engine, catId) {
  return call('kuro_window_close', { title: petTitle(catId, engine) });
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
