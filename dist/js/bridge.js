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

export async function openPet() {
  return hostInvoke('open_custom_plugin_window', {
    windowId: 'pet',
    title: 'KuroCat · 桌宠',
    url: 'pet.html',
    options: WINDOW_OPTIONS,
  });
}

export async function closePet() {
  return hostInvoke('close_custom_plugin_windows', { windowId: 'pet' });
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
