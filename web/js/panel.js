/**
 * Panel 面板：猫咪管理、外观/输入设置、宿主 AI 定制、YoYoCode 一键接入、MCP 说明。
 */
import {
  aiAvailable, applyTheme, arrangePeekWindows, arrangePetWindows, call, closePet, closePetWindow,
  copyText, listWindows, loadPeekMode, onThemeChange, openPet, PEEK_KEY, pageMode, petWindowId,
  resetPetPositions, setPeekMode, setPlatformOs, toError,
} from './bridge.js?v=52';
import { drawCatAvatar, preloadDafeiyu } from './cat-render.js';

const $ = (id) => document.getElementById(id);
const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[char]));

let state = { cats: { cats: [], active: '', settings: {} }, statuses: {}, endpoint: {} };
let schemaText = '';

// 上屏猫咪名单存在 Panel 本地：每只猫一个独立窗口，刷新面板不丢状态。
const ON_SCREEN_KEY = 'kurocat.onscreen.v1';
/** 「全部收起」前记住上屏名单，下次「召唤上次」按原样恢复（含引擎类型）。 */
const LAST_CATS_KEY = 'kurocat.last-cats.v1';
/** 当前场景存在 Panel 本地，刷新面板后按钮状态不丢。 */
const SCENE_KEY = 'kurocat.scene.v1';
const AUTO_SCENE_KEY = 'kurocat.autoScene.v1';
/**
 * 自启动开关：宿主会恢复「上次打开的自定义窗口」，所以这里控制的是
 * 当前上屏的猫是否留在宿主恢复列表里。关闭时收起全部猫并记住名单，
 * 再打开时按原名单恢复；默认开启，与宿主既有行为一致。
 */
const AUTOSTART_KEY = 'kurocat.autostart.v1';
const AUTOSTART_CATS_KEY = 'kurocat.autostart.cats.v1';
function loadAutostart() {
  try { return localStorage.getItem(AUTOSTART_KEY) !== '0'; } catch (_) { return true; }
}
function saveAutostart(on) {
  try { localStorage.setItem(AUTOSTART_KEY, on ? '1' : '0'); } catch (_) { /* 隐私模式忽略 */ }
}
function rememberAutostartCats(list) {
  try { localStorage.setItem(AUTOSTART_CATS_KEY, JSON.stringify(list || [])); } catch (_) { /* 忽略 */ }
}
function loadAutostartCats() {
  try {
    const list = JSON.parse(localStorage.getItem(AUTOSTART_CATS_KEY) || '[]');
    return Array.isArray(list) ? list.filter((item) => item && item.id) : [];
  } catch (_) { return []; }
}
function paintAutostart() {
  const input = $('set-autostart');
  if (input) input.checked = loadAutostart();
}
/**
 * 面板按钮只表示「全局贴边」；单只猫的独立贴边存在 native 的 peekByCat 里，
 * 不影响这个按钮。native 设置是唯一真源，localStorage 只做旧版本兜底。
 */
function peekButtonOn() {
  if (state.settings && Object.prototype.hasOwnProperty.call(state.settings, 'peekMode')) {
    return Boolean(state.settings.peekMode);
  }
  try {
    const raw = localStorage.getItem(PEEK_KEY);
    if (raw !== null) return raw === '1';
  } catch (_) { /* 隐私模式忽略 */ }
  return false;
}
function paintPeekButton() {
  const button = $('btn-peek');
  if (!button) return;
  const on = peekButtonOn();
  button.textContent = on ? '↩️ 恢复猫咪' : '🐾 贴边收缩';
  button.classList.toggle('active', on);
  button.dataset.on = on ? '1' : '0';
  button.title = on ? '点击让猫咪从屏幕边缘回到桌面' : '点击把猫咪收缩到屏幕右边缘';
}
function loadScene() {
  try {
    const value = localStorage.getItem(SCENE_KEY);
    return value === 'cupPush' || value === 'yarn' || value === 'mouse' ? value : 'keyboard';
  } catch (_) { return 'keyboard'; }
}
function loadAutoScene() {
  try { return localStorage.getItem(AUTO_SCENE_KEY) !== '0'; } catch (_) { return true; }
}
function saveScene(scene) {
  try { localStorage.setItem(SCENE_KEY, scene); } catch (_) { /* 隐私模式忽略 */ }
}
function paintSceneButtons() {
  const current = loadScene();
  const auto = loadAutoScene();
  document.querySelectorAll('#scene-buttons [data-scene]').forEach((button) => {
    button.classList.toggle('active', button.dataset.scene === current);
  });
  const autoBtn = document.getElementById('btn-auto-scene');
  if (autoBtn) {
    autoBtn.classList.toggle('active', auto);
    autoBtn.textContent = auto ? '🔄 空闲自动轮换：开' : '🔄 空闲自动轮换：关';
  }
}
function loadOnScreen() {
  try {
    const list = JSON.parse(localStorage.getItem(ON_SCREEN_KEY) || '[]');
    return Array.isArray(list) ? list.filter((item) => item && item.id) : [];
  } catch (_) { return []; }
}
function saveOnScreen(list) {
  try { localStorage.setItem(ON_SCREEN_KEY, JSON.stringify(list)); } catch (_) { /* 隐私模式忽略 */ }
}
function loadLastCats() {
  try {
    const list = JSON.parse(localStorage.getItem(LAST_CATS_KEY) || '[]');
    return Array.isArray(list) ? list.filter((item) => item && item.id) : [];
  } catch (_) { return []; }
}
function rememberLastCats(list) {
  const kept = (list || []).filter((item) => item && item.id);
  try {
    if (kept.length) localStorage.setItem(LAST_CATS_KEY, JSON.stringify(kept));
    else localStorage.removeItem(LAST_CATS_KEY);
  } catch (_) { /* 隐私模式忽略 */ }
}
function paintTogglePetButton() {
  const button = $('btn-toggle-pet');
  if (!button) return;
  const canRecall = loadOnScreen().length === 0 && loadLastCats().length > 0;
  button.textContent = canRecall ? '召唤上次' : '召唤主猫';
  button.dataset.mode = canRecall ? 'recall' : 'active';
}
function isOnScreen(catId) {
  return loadOnScreen().some((item) => item.id === catId);
}
/** 6 款猫走上游真实 3D 引擎；大肥鱼走上游完整 2D 引擎，用独立窗口显示。 */
function engineFor(cat) {
  return cat?.id === 'builtin-dafeiyu' ? 'sprite' : '3d';
}

const SETTING_FIELDS = [
  ['set-scale', 'scale', 'number'],
  ['set-opacity', 'opacity', 'number'],
  ['set-always-on-top', 'alwaysOnTop', 'checkbox'],
  ['set-click-through', 'clickThrough', 'checkbox'],
  ['set-sound', 'sound', 'checkbox'],
  ['set-key-bubble', 'showKeyBubble', 'checkbox'],
  ['set-status-bubble', 'showStatusBubble', 'checkbox'],
  ['set-capture-input', 'captureInput', 'checkbox'],
  ['set-idle', 'idleSleepSecs', 'number'],
  ['set-status-enabled', 'statusEnabled', 'checkbox'],
  ['set-status-port', 'statusPort', 'number'],
  ['set-switch-animation', 'switchAnimation', 'checkbox'],
  ['set-keyboard-layout', 'keyboardLayout', 'select'],
  ['set-keyboard-orientation', 'keyboardOrientation', 'select'],
  ['set-macos-display', 'macosDisplayMode', 'select'],
  ['set-collar-color', 'collarColor', 'select'],
  ['set-headphone', 'headphone', 'select'],
  ['set-tail-mode', 'tailMode', 'select'],
  ['set-eye-gaze', 'eyeGaze', 'select'],
  ['set-name-tag', 'nameTag', 'checkbox'],
  ['set-name-tag-text', 'nameTagText', 'text'],
  ['set-name-tag-material', 'nameTagMaterial', 'select'],
  ['set-privacy-guard', 'privacyGuard', 'checkbox'],
  ['set-idle-purr', 'idlePurr', 'checkbox'],
  ['set-typing-sound', 'typingSound', 'checkbox'],
  ['set-key-sound-plays', 'keySoundPlays', 'number'],
  ['set-muted', 'muted', 'checkbox'],
  ['set-volume', 'volume', 'number'],
  ['set-fps-cap', 'fpsCap', 'number'],
  ['set-debug-hints', 'debugHints', 'checkbox'],
];

function setText(id, text) {
  const node = $(id);
  if (node) node.textContent = text;
}

/**
 * 用宿主的窗口列表校正本地上屏名单。
 * 右键菜单「关闭当前猫」只销毁窗口，面板的 localStorage 不会跟着变；
 * 不校正的话面板还显示「下屏」、「召唤全部」也会把它跳过。
 * 宿主拿不到列表（老版本 / 纯 web）时保持原样，避免误删。
 */
async function reconcileOnScreen() {
  const list = loadOnScreen();
  if (!list.length) return list;
  const windows = await listWindows().catch(() => null);
  if (!Array.isArray(windows)) return list;
  const alive = new Set(windows.map((item) => item?.windowId));
  const kept = list.filter((item) => alive.has(petWindowId(item.id, item.engine)));
  if (kept.length !== list.length) saveOnScreen(kept);
  return kept;
}

async function refresh() {
  try {
    state = await call('kuro_state');
    setPlatformOs(state.platform);
    // 猫咪被删除 / 窗口被关掉时同步清掉本地上屏名单，避免后续「召唤全部」算错数量。
    const validIds = new Set((state.cats?.cats || []).map((cat) => cat.id));
    const onScreen = (await reconcileOnScreen()).filter((item) => validIds.has(item.id));
    if (onScreen.length !== loadOnScreen().length) saveOnScreen(onScreen);
    const settings = state.cats?.settings || {};
    for (const [id, key, type] of SETTING_FIELDS) {
      const input = $(id);
      if (!input) continue;
      if (type === 'checkbox') input.checked = !!settings[key];
      else input.value = settings[key] ?? (type === 'number' ? 0 : '');
    }
    setText('val-scale', Number(settings.scale || 1).toFixed(2));
    setText('val-opacity', Number(settings.opacity || 0.92).toFixed(2));
    setText('val-volume', Number(settings.volume ?? 1).toFixed(2));
    renderCats();
    paintSceneButtons();
    paintAutostart();
    paintPeekButton();
    paintTogglePetButton();
    renderEndpoint();
    setText('footer', `原生后端已就绪 · 页面模式 ${pageMode()} · ${state.cats?.cats?.length || 0} 只猫咪 · ${loadOnScreen().length} 只上屏`);
  } catch (error) {
    // 原生后端不可用时把真实原因显示出来（缺对应平台的 lib/ 最常见），
    // 否则「当前角色 加载中…」会一直挂着，看不出是插件没 native 还是别的问题。
    const reason = toError(error).message;
    setText('footer', `原生后端不可用：${reason}`);
    $('cat-grid').innerHTML = `<p class="muted">原生后端不可用：${escapeHtml(reason)}</p>`;
    $('active-cat').textContent = '原生后端不可用';
  }
}

function renderCats() {
  const cats = state.cats?.cats || [];
  const active = state.cats?.active || '';
  $('cat-grid').innerHTML = cats.map((cat) => {
    const on = isOnScreen(cat.id);
    return `
    <div class="cat-card ${cat.id === active ? 'active' : ''} ${on ? 'on-screen' : ''}" data-cat="${escapeHtml(cat.id)}">
      ${cat.builtin ? '<span class="badge">内置</span>' : ''}
      <button class="cat-screen" data-cat-action="screen" data-cat="${escapeHtml(cat.id)}"
        title="${on ? '从屏幕收起这只猫' : '让这只猫住进独立窗口'}">${on ? '下屏' : '上屏'}</button>
      <canvas class="cat-avatar" width="96" height="96"></canvas>
      <div class="cat-name">${escapeHtml(cat.name || cat.id)}</div>
      <div class="cat-id">${escapeHtml(cat.id)}</div>
    </div>`;
  }).join('') || '<p class="muted">还没有猫咪，点「新建猫咪」或到 AI 定制生成。</p>';
  $('cat-grid').querySelectorAll('.cat-card').forEach((card) => {
    const cat = cats.find((item) => item.id === card.dataset.cat);
    if (cat) drawCatAvatar(card.querySelector('canvas').getContext('2d'), cat, 96);
  });

  const current = cats.find((cat) => cat.id === active);
  $('active-cat').innerHTML = current
    ? `<canvas class="cat-avatar" width="72" height="72"></canvas>
       <div><strong>${escapeHtml(current.name)}</strong><br><code>${escapeHtml(current.id)}</code>
       <div class="muted">花纹 ${escapeHtml(current.pattern?.kind || 'none')} · 配饰 ${escapeHtml(current.accessory || 'none')}</div></div>`
    : '未选择角色';
  if (current) {
    const canvas = $('active-cat').querySelector('canvas');
    drawCatAvatar(canvas.getContext('2d'), current, 72);
  }
  paintTogglePetButton();
}

function renderEndpoint() {
  const endpoint = state.endpoint || {};
  setText('endpoint-url', endpoint.url || '状态服务未启动');
}

function activateTab(name) {
  const tab = [...document.querySelectorAll('.tab')].find((item) => item.dataset.view === name);
  if (!tab) return;
  document.querySelectorAll('.tab').forEach((item) => item.classList.toggle('active', item === tab));
  document.querySelectorAll('.view').forEach((view) => {
    view.classList.toggle('active', view.dataset.view === name);
  });
}
document.querySelectorAll('.tab').forEach((tab) => {
  tab.addEventListener('click', () => activateTab(tab.dataset.view));
});
activateTab(new URLSearchParams(location.search).get('tab') || 'pet');

$('btn-refresh').addEventListener('click', refresh);

$('cat-grid').addEventListener('click', async (event) => {
  // 「上屏 / 下屏」按钮优先，且不冒泡成切换主猫。
  const screenBtn = event.target.closest('[data-cat-action="screen"]');
  if (screenBtn) {
    event.stopPropagation();
    await toggleCatScreen(screenBtn.dataset.cat);
    return;
  }
  const card = event.target.closest('.cat-card[data-cat]');
  if (!card) return;
  try {
    await call('kuro_switch_cat', { id: card.dataset.cat });
    refresh();
  } catch (error) {
    setText('footer', `切换失败：${toError(error).message}`);
  }
});

async function toggleCatScreen(catId) {
  const list = loadOnScreen();
  const entry = list.find((item) => item.id === catId);
  try {
    if (entry) {
      await closePetWindow(entry.engine, catId);
      const kept = list.filter((item) => item.id !== catId);
      if (!kept.length) rememberLastCats(list);
      saveOnScreen(kept);
      setText('footer', '已收起一只猫。');
    } else {
      const cat = (state.cats?.cats || []).find((item) => item.id === catId);
      const engine = engineFor(cat);
      await openPet(engine, catId);
      saveOnScreen([...list, { id: catId, engine }]);
      markAutostartOn();
      setText('footer', `${cat?.name || catId} 已上屏（${engine === 'sprite' ? '原版 2D' : '3D'} 独立窗口）。`);
    }
  } catch (error) {
    setText('footer', `上屏操作失败：${toError(error).message}`);
  }
  renderCats();
}

for (const [id, key, type] of SETTING_FIELDS) {
  const input = $(id);
  if (!input) continue;
  input.addEventListener('change', async () => {
    const value = type === 'checkbox' ? input.checked
      : (type === 'select' || type === 'text') ? input.value
        : Number(input.value);
    try {
      await call('kuro_set_settings', { patch: { [key]: value } });
      refresh();
    } catch (error) {
      setText('footer', `设置失败：${toError(error).message}`);
      refresh();
    }
  });
  if (type === 'number' && ['set-scale', 'set-opacity', 'set-volume'].includes(id)) {
    input.addEventListener('input', () => {
      const label = id === 'set-scale' ? 'val-scale' : id === 'set-opacity' ? 'val-opacity' : 'val-volume';
      setText(label, Number(input.value).toFixed(2));
    });
  }
}

/** 用户再次手动上屏时，开关应自动回到「开」，否则界面和实际行为会不一致。 */
function markAutostartOn() {
  if (!loadAutostart()) {
    saveAutostart(true);
    paintAutostart();
  }
}

$('set-autostart').addEventListener('change', async (event) => {
  const on = !!event.target.checked;
  try {
    if (!on) {
      // 先记住名单，再收起窗口：宿主把显式关闭的自定义窗口从恢复列表移除。
      const onScreen = loadOnScreen();
      rememberAutostartCats(onScreen);
      rememberLastCats(onScreen);
      await closePet();
      saveOnScreen([]);
      saveAutostart(false);
      renderCats();
      setText('footer', '已关闭启动恢复：猫咪窗口已收起，下次启动 OTools 不会再自动显示。');
    } else {
      saveAutostart(true);
      const cats = state.cats?.cats || [];
      const saved = loadAutostartCats();
      const seeds = saved.length
        ? saved
        : [{ id: state.cats?.active || cats[0]?.id, engine: null }];
      const list = [];
      for (const seed of seeds) {
        const cat = cats.find((item) => item.id === seed?.id);
        if (!cat || list.some((item) => item.id === cat.id)) continue;
        await openPet(seed.engine || engineFor(cat), cat.id);
        list.push({ id: cat.id, engine: engineFor(cat) });
      }
      saveOnScreen(list);
      renderCats();
      setText('footer', list.length
        ? `已开启启动恢复：${list.length} 只猫会在 OTools 重启后自动恢复。`
        : '已开启启动恢复，但还没有猫咪可上屏。');
    }
  } catch (error) {
    paintAutostart();
    setText('footer', `自启动设置失败：${toError(error).message}`);
  }
});

$('btn-toggle-pet').addEventListener('click', async () => {
  try {
    // 收起过猫咪时优先按原名单恢复（含大肥鱼的 2D 引擎），否则召唤当前主猫。
    const last = loadOnScreen().length ? [] : loadLastCats();
    if (last.length) {
      const snapshot = await call('kuro_state');
      const cats = snapshot?.cats?.cats || [];
      const restored = [];
      for (const seed of last) {
        const cat = cats.find((item) => item.id === seed.id);
        if (!cat || restored.some((item) => item.id === cat.id)) continue;
        await openPet(seed.engine || engineFor(cat), cat.id);
        restored.push({ id: cat.id, engine: engineFor(cat) });
      }
      if (restored.length) {
        saveOnScreen(restored);
        markAutostartOn();
        renderCats();
        setText('footer', `已召唤上次收起的 ${restored.length} 只猫。`);
        return;
      }
    }
    // 6 款猫走上游 3D 引擎；大肥鱼在上游走完整 2D 引擎，用独立窗口显示。
    const snapshot = await call('kuro_state');
    const engine = engineFor(snapshot?.activeCat);
    const windows = await listWindows();
    if (windows.length) {
      setText('footer', '宠物窗口已在运行，唤回原有实例。');
    }
    await openPet(engine);
    markAutostartOn();
  } catch (error) {
    setText('footer', `打开宠物窗口失败：${toError(error).message}`);
  }
});
$('btn-close-pet').addEventListener('click', async () => {
  try {
    // 收起前记住当前上屏猫咪，「召唤上次」据此原样恢复。
    rememberLastCats(loadOnScreen());
    await closePet();
    saveOnScreen([]);
    saveAutostart(false);
    paintAutostart();
    renderCats();
    setText('footer', '所有猫咪窗口已收起，重启 OTools 后不会再自动显示。');
  } catch (error) {
    setText('footer', `收起失败：${toError(error).message}`);
  }
});

$('btn-arrange').addEventListener('click', async () => {
  try {
    const result = await arrangePetWindows();
    setText('footer', `已从右下角紧凑叠放 ${result?.arranged || 0} 只猫咪（${result?.cols || 1} 列 ${result?.rows || 1} 行）。`);
  } catch (error) {
    setText('footer', `排列失败：${toError(error).message}`);
  }
});

$('btn-peek').addEventListener('click', async () => {
  const next = !peekButtonOn();
  // setPeekMode 是唯一写入口：同时落 localStorage 与 native 设置，
  // 别的猫窗和下次启动都会看到同一份状态。
  await setPeekMode(next);
  state.settings = state.settings || {};
  state.settings.peekMode = next;
  paintPeekButton();
  try {
    // 不再广播 peek:on/off：那会让每只猫把「全局」误写成自己的独立覆盖。
    // 全局状态写进 native 后，各猫窗在 1.5s 内自行同步姿态。
    let detail = '';
    if (next) {
      const result = await arrangePeekWindows('right');
      // 调试信息默认不显示：只有打开「调试提示」开关才附带数量/屏幕/落位/失败详情。
      if ($('set-debug-hints')?.checked) {
        const w = result?.windows?.[0];
        const sc = result?.screen;
        detail = `（${result?.arranged || 0} 只，屏幕 ${sc?.w || '?'}×${sc?.h || '?'}`
          + (w ? `，落位 ${w.x},${w.y}` : '') + '）';
        if (result?.failures?.length) detail += ` 失败：${result.failures.join('; ')}`;
      }
    } else {
      await resetPetPositions();
    }
    setText('footer', next
      ? `猫咪已贴到屏幕右边缘${detail}`
      : '猫咪已从屏幕边缘恢复。');
  } catch (error) {
    setText('footer', `贴边切换失败：${toError(error).message}`);
  }
});

$('btn-summon-all').addEventListener('click', async () => {
  const cats = state.cats?.cats || [];
  const list = loadOnScreen();
  let added = 0;
  try {
    for (const cat of cats) {
      if (list.some((item) => item.id === cat.id)) continue;
      const engine = engineFor(cat);
      await openPet(engine, cat.id);
      list.push({ id: cat.id, engine });
      added += 1;
    }
    saveOnScreen(list);
    markAutostartOn();
    renderCats();
    setText('footer', `已召唤 ${added} 只猫咪上屏，当前共 ${list.length} 只。`);
  } catch (error) {
    saveOnScreen(list);
    renderCats();
    setText('footer', `召唤失败：${toError(error).message}`);
  }
});

$('btn-new-cat').addEventListener('click', async () => {
  const cats = state.cats?.cats || [];
  const presets = cats.filter((cat) => cat.builtin && cat.id !== 'builtin-dafeiyu');
  const base = presets.length
    ? presets[Math.floor(Math.random() * presets.length)]
    : (cats[0] || {});
  const id = `cat-${Date.now().toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`;
  const cat = {
    ...base,
    id,
    name: `猫咪 ${cats.filter((item) => String(item.id).startsWith('cat-')).length + 1}`,
    builtin: false,
  };
  try {
    await call('kuro_upsert_cat', { cat, activate: false });
    await refresh();
    setText('footer', `已新建 ${cat.name} · 当前共 ${(state.cats?.cats || []).length} 只，数量不限制。`);
  } catch (error) {
    setText('footer', `新建失败：${toError(error).message}`);
  }
});

$('btn-reset-pos').addEventListener('click', async () => {
  try {
    await resetPetPositions();
    setText('footer', '宠物窗口已重置到右下角。');
  } catch (error) {
    setText('footer', `重置位置失败：${toError(error).message}`);
  }
});

$('interact-buttons')?.addEventListener('click', async (event) => {
  const scene = event.target?.dataset?.interact;
  if (!scene) return;
  const onScreen = loadOnScreen();
  const host = state.cats?.active || onScreen[0]?.id || '';
  if (scene === 'end') {
    try {
      await call('kuro_trigger_action', { action: `interaction:end|${host}` });
      setText('footer', '互动已结束，猫咪回到各自窗口。');
    } catch (_) { /* 窗口未打开时忽略 */ }
    return;
  }
  if (onScreen.length < 2) {
    setText('footer', '互动场景至少需要两只猫上屏：先「召唤全部」。');
    return;
  }
  const members = onScreen.filter((item) => item.id !== host).map((item) => item.id);
  if (!members.length) {
    setText('footer', '互动场景至少需要两只猫：当前只有主猫上屏。');
    return;
  }
  try {
    await call('kuro_trigger_action', {
      action: `interaction:start|${scene}|${host}|${members.join(',')}`,
    });
    setText('footer', `一起玩：${members.length + 1} 只猫进同一个球场，其它窗口已收起。`);
  } catch (_) { /* 窗口未打开时忽略 */ }
});
$('scene-buttons').addEventListener('click', async (event) => {
  if (event.target?.dataset?.auto) {
    const next = !loadAutoScene();
    try { localStorage.setItem(AUTO_SCENE_KEY, next ? '1' : '0'); } catch (_) { /* 忽略 */ }
    paintSceneButtons();
    try {
      await call('kuro_trigger_action', { action: `scene:auto:${next ? 'on' : 'off'}` });
      setText('footer', next ? '已开启空闲自动轮换：不操作时会随机换场景。' : '已关闭空闲自动轮换。');
    } catch (_) { /* 窗口未打开时忽略 */ }
    return;
  }
  const scene = event.target?.dataset?.scene;
  if (!['keyboard', 'cupPush', 'yarn', 'mouse', 'free', 'fishing', 'ski', 'soccer', 'sleep', 'laser', 'treeClimb'].includes(scene)) return;
  saveScene(scene);
  paintSceneButtons();
  const labels = {
    keyboard: '场景已切换：键盘陪伴。',
    cupPush: '场景已切换：空闲时小猫会偷偷推杯子，你一动它就装无辜。',
    yarn: '场景已切换：空闲时小猫会拨毛线球玩，你一动它就装无辜。',
    mouse: '场景已切换：空闲时小猫会捉老鼠，扑中或扑空全看运气。',
    free: '自由模式：小猫在窗口里自己走；你停下 12 秒后猫窗会带着它沿屏幕慢慢逛，一操作就停。',
    fishing: '钓鱼：小猫架竿等 14~20 秒，五种鱼轮流上钩并一条条放进鱼篓，钓满五条再换一批；你一操作就收竿。',
    ski: '滑雪：小猫踩双板下坡，六种障碍随机出现，它会左右闪避，撞上就翻滚溅雪，越滑越快；你一操作就停下。',
    soccer: '一起踢球：所有上屏的猫同时进场，共享同一颗球、能看到彼此，球到脚边就伸爪踢；单猫时也能自己颠球。',
    sleep: '猫窝睡觉：小猫钻进猫窝蜷起来轻轻呼吸、偶尔翻身，头上飘着 Zzz；你一操作就惊醒抬头，停手后又睡回去。',
    laser: '追激光笔：地毯上的红点忽快忽慢乱窜，小猫盯着追、靠近就伸爪扑（左右爪轮流），扑空红点就跳走；你一动它装作没事。',
    treeClimb: '爬树：小猫走到树边一节节往上扒，蹲在树杈上歇一会儿再溜下来，左右爪交替抓树干；你一操作就慌张滑下来装作没事。手动长场景，不进空闲轮换。',
  };
  try {
    await call('kuro_trigger_action', { action: `scene:${scene}` });
    setText('footer', labels[scene]);
  } catch (_) { /* 窗口未打开时忽略，下次开窗会读本地记录 */ }
});
// 摸头 / 喂猫条都针对「当前角色」：带 target 下发，只有那只猫的窗口会响应。
// 不区分的话多猫上屏时喂一只等于喂全部。
const activeCatId = () => state.cats?.active || '';
$('mood-buttons').addEventListener('click', async (event) => {
  const mood = event.target?.dataset?.mood;
  if (!mood) return;
  try {
    await call('kuro_trigger_action', { action: mood, target: activeCatId() });
  } catch (_) { /* 窗口未打开时忽略 */ }
});
$('feed-buttons').addEventListener('click', async (event) => {
  const flavor = event.target?.dataset?.feed;
  if (!flavor) return;
  try {
    await call('kuro_trigger_action', { action: `feed:${flavor}`, target: activeCatId() });
  } catch (_) { /* 同上 */ }
});

// ── AI 定制 ──────────────────────────────────────────────────────────────
async function loadModels() {
  const select = $('ai-model');
  const hint = $('ai-model-hint');
  if (!(await aiAvailable())) {
    select.innerHTML = '<option value="">当前宿主不支持 AI 接口</option>';
    return;
  }
  try {
    const catalog = await window.otools.ai.models();
    const caps = typeof window.otools.ai.capabilities === 'function'
      ? await window.otools.ai.capabilities().catch(() => null)
      : null;
    const models = Array.isArray(catalog?.models) ? catalog.models : [];
    // 列表来自宿主：宿主拿 AI Switch 配置的连接直连 /v1/models，插件不直连、不存密钥。
    // 默认项要取宿主当前配置：catalog.selection 是插件自己的历史选择，
    // catalog.defaultModel 目前恒为 null，只有 capabilities().model 是宿主默认值。
    const configured = caps?.model || catalog?.defaultModel || null;
    const preferred = configured || catalog?.selection?.model || null;
    const options = models.map((model) =>
      `<option value="${escapeHtml(model.id)}" ${model.id === preferred ? 'selected' : ''}>${escapeHtml(model.id)}${model.ownedBy ? ` · ${escapeHtml(model.ownedBy)}` : ''}</option>`
    );
    if (preferred && !models.some((model) => model.id === preferred)) {
      options.unshift(`<option value="${escapeHtml(preferred)}" selected>${escapeHtml(preferred)}（宿主配置）</option>`);
    }
    select.innerHTML = options.join('') || (preferred
      ? `<option value="${escapeHtml(preferred)}" selected>${escapeHtml(preferred)}（宿主配置）</option>`
      : '<option value="">宿主未配置模型</option>');
    if (hint) {
      hint.textContent = caps?.provider
        ? `模型列表来自宿主「${caps.provider}」配置，由宿主直连 /v1/models 获取；插件不直连、不保存密钥。`
        : '模型列表由宿主用 AI Switch 配置直连 /v1/models 获取；插件不直连、不保存密钥。';
    }
  } catch (error) {
    // 目录拉取失败不代表不能生成：宿主默认模型仍可用于 consume()。
    const caps = typeof window.otools.ai.capabilities === 'function'
      ? await window.otools.ai.capabilities().catch(() => null)
      : null;
    if (caps?.configured && caps?.model) {
      select.innerHTML = `<option value="${escapeHtml(caps.model)}" selected>${escapeHtml(caps.model)}（宿主默认）</option>`;
      if (hint) hint.textContent = '模型目录暂不可用，当前使用宿主默认模型。';
    } else {
      select.innerHTML = '<option value="">模型列表不可用</option>';
      setText('ai-status', error.message);
    }
  }
}

function parseJsonLoose(text) {
  const cleaned = String(text || '').replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('模型没有返回 JSON 对象');
  return JSON.parse(cleaned.slice(start, end + 1));
}

$('btn-ai-generate').addEventListener('click', async () => {
  const button = $('btn-ai-generate');
  const prompt = $('ai-prompt').value.trim();
  if (!prompt) {
    setText('ai-status', '先描述一下你想要的猫。');
    return;
  }
  button.disabled = true;
  setText('ai-status', '正在生成…');
  $('ai-output').textContent = '';
  try {
    if (!schemaText) schemaText = JSON.stringify(await call('kuro_cat_schema'));
    const model = $('ai-model').value;
    const system = '你是 OTools 桌宠 KuroCat 的皮肤设计师。只输出一个 JSON 对象，不要解释、不要 Markdown。'
      + '对象必须符合下面的字段规范；为猫起一个简短中文名，id 用小写英文短横线。'
      + '\n规范：' + schemaText;
    const request = {
      messages: [
        { role: 'system', content: [{ type: 'text', text: system }] },
        { role: 'user', content: [{ type: 'text', text: prompt }] },
      ],
      temperature: 0.8,
    };
    if (model) request.model = model;
    let streamed = '';
    const result = await window.otools.ai.consume(request, {
      onEvent(event) {
        if (event.type === 'delta') {
          streamed += event.text || '';
          if (streamed.length % 120 < 12) setText('ai-status', `正在生成… ${streamed.length} 字`);
        }
      },
    });
    const raw = result.text || streamed;
    const cat = parseJsonLoose(raw);
    if (!cat.id || !cat.name) throw new Error('生成结果缺少 id 或 name');
    $('ai-output').textContent = JSON.stringify(cat, null, 2);
    await call('kuro_upsert_cat', { cat, activate: true });
    setText('ai-status', `已生成并切换：${cat.name}`);
    refresh();
  } catch (error) {
    setText('ai-status', `失败：${toError(error).message}`);
  } finally {
    button.disabled = false;
  }
});

// ── YoYoCode 一键接入 ────────────────────────────────────────────────────
$('btn-yoyo-detect').addEventListener('click', async () => {
  try {
    const result = await call('kuro_yoyocode_detect');
    const lines = [
      result.recommended ? `推荐数据库：${result.recommended}` : '未找到 YoYoCode 数据库',
      ...(result.found || []).map((db) => `· ${db.label} ${db.path}（${(db.bytes / 1048576).toFixed(1)} MB）`),
      `状态端点：${result.endpoint?.url || '未启动'}${result.endpoint?.running ? '（运行中）' : '（未运行）'}`,
    ];
    $('yoyo-result').textContent = lines.join('\n');
  } catch (error) {
    $('yoyo-result').textContent = `检测失败：${toError(error).message}`;
  }
});

$('btn-yoyo-configure').addEventListener('click', async () => {
  $('yoyo-result').textContent = '正在写入…';
  try {
    const result = await call('kuro_yoyocode_configure');
    $('yoyo-result').textContent = [
      `✅ ${result.notice}`,
      `数据库：${result.database}`,
      `Webhook：${result.url}`,
      `现有 webhook 数：${result.totalWebhooks}`,
      result.eventFilter,
    ].join('\n');
  } catch (error) {
    $('yoyo-result').textContent = `配置失败：${toError(error).message}`;
  }
});

$('btn-yoyo-remove').addEventListener('click', async () => {
  try {
    const result = await call('kuro_yoyocode_unconfigure');
    $('yoyo-result').textContent = `已移除 ${result.removed} 条 webhook（${result.database}）。`;
  } catch (error) {
    $('yoyo-result').textContent = `撤销失败：${toError(error).message}`;
  }
});

$('btn-copy-endpoint').addEventListener('click', async () => {
  await copyText(state.endpoint?.url || '');
  setText('footer', '状态服务地址已复制。');
});

$('btn-copy-hook').addEventListener('click', async () => {
  await copyText($('hook-command').textContent);
  setText('footer', 'hook 命令已复制。');
});

// ── MCP ──────────────────────────────────────────────────────────────────
async function loadMcp() {
  try {
    const table = await call('__otools_mcp_tools__');
    const tools = table.tools || [];
    $('mcp-tools').innerHTML = tools.map((tool) =>
      `<span class="tool-chip" title="${escapeHtml(tool.description)}">${escapeHtml(tool.name)}${tool.annotations?.readOnlyHint ? ' <b>RO</b>' : ''}${tool.annotations?.destructiveHint ? ' <b>危险</b>' : ''}</span>`
    ).join('');
    const lines = [
      '传输：OTools 宿主 MCP 网关（Streamable HTTP，统一 token）',
      '后端：native · 命名空间 otools_kurocat__*',
      `工具数：${tools.length}`,
      '用法：在 OTools 设置 → MCP 中启用本插件，并勾选要暴露的工具。',
    ];
    $('mcp-info').textContent = lines.join('\n');
  } catch (error) {
    $('mcp-info').textContent = `读取工具表失败：${toError(error).message}`;
  }
}

$('btn-copy-tools').addEventListener('click', async () => {
  const text = [...document.querySelectorAll('.tool-chip')].map((node) => node.textContent.trim().split(' ')[0]).join('\n');
  await copyText(text);
  setText('footer', '工具名已复制。');
});

// 猫咪窗口里把贴边的猫拖出来会直接退出贴边，Panel 按钮跟着同步。
window.addEventListener('storage', (event) => {
  if (event.key === PEEK_KEY) {
    state.settings = state.settings || {};
    state.settings.peekMode = event.newValue === '1';
    paintPeekButton();
  }
});
// 有些宿主webview 不触发跨窗口 storage 事件；动作广播也刷新一次。
window.addEventListener('kurocat.peek.changed', () => {
  state.settings = state.settings || {};
  state.settings.peekMode = loadPeekMode();
  paintPeekButton();
});

// ── 启动 ─────────────────────────────────────────────────────────────────
applyTheme();
onThemeChange(() => applyTheme());
refresh();
// 大肥鱼精灵异步解码，加载完重画一次卡片头像。
preloadDafeiyu().then(() => {
  if (state.cats?.cats?.length) renderCats();
});
loadModels();
loadMcp();
call('kuro_endpoint').then(() => refresh()).catch(() => {});
call('kuro_hook_command').then((result) => { $('hook-command').textContent = result.command; }).catch(() => {});
