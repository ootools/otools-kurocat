/**
 * 2D 猫咪绘制器。端口自 KuroCat 的「皮肤 + 斑点 + 表情」思路，
 * 用紧凑的 Canvas 2D 重画（不引 three.js / wasm，宠物窗口常驻内存很低）。
 *
 * 坐标：逻辑画布 300x340，猫中心 (150,200)。斑点坐标按头部包围盒归一化。
 */

const TAU = Math.PI * 2;

// 大肥鱼用上游 KuroCat 的真实 webp 精灵帧（assets/dafeiyu/*.webp），
// 其余 6 款猫是 Canvas 代码绘制。这里只做懒加载和按情绪选帧，不改原字节。
const DAFEIYU_FRAMES = ['notail_idle', 'notail_blink', 'notail_shy', 'notail_happy2'];
const dafeiyuSprites = new Map();
let dafeiyuRequested = false;

function ensureDafeiyuSprites() {
  if (dafeiyuRequested) return;
  dafeiyuRequested = true;
  for (const name of DAFEIYU_FRAMES) {
    const img = new Image();
    img.decoding = 'async';
    img.src = new URL(`../assets/dafeiyu/${name}.webp`, import.meta.url).href;
    dafeiyuSprites.set(name, img);
  }
}

/** 等大肥鱼精灵解码完成；Panel 头像是一次性绘制，加载完要重画一次。 */
export function preloadDafeiyu() {
  ensureDafeiyuSprites();
  return Promise.all(
    [...dafeiyuSprites.values()].map((img) => img.complete
      ? Promise.resolve()
      : new Promise((resolve) => {
        img.addEventListener('load', resolve, { once: true });
        img.addEventListener('error', resolve, { once: true });
      }))
  );
}

function dafeiyuFrame(mood, blink) {
  if (mood === 'pat' || mood === 'happy') return 'notail_happy2';
  if (mood === 'angry') return 'notail_shy';
  if (blink > 0.82) return 'notail_blink';
  return 'notail_idle';
}

function drawDafeiyu(ctx, t, typing, mood, blink, scale) {
  ensureDafeiyuSprites();
  const frame = dafeiyuSprites.get(dafeiyuFrame(mood, blink));
  if (!frame || !frame.complete || !frame.naturalWidth) {
    // 素材还没解码出来时退回旧画法，避免闪空白。
    return false;
  }
  const breathe = Math.sin(t / 720) * 2.5;
  const sway = Math.sin(t / 430) * (typing ? 3 : 1.5);
  ctx.save();
  ctx.translate(150, 185);
  ctx.scale(scale, scale);
  ctx.translate(-150 + sway, -185 + breathe);
  // 上游精灵是 224x278；画布 300x340，底部对齐到键盘区上方。
  const w = 224;
  const h = 278;
  ctx.drawImage(frame, 150 - w / 2, 330 - h, w, h);
  ctx.restore();
  return true;
}

function withAlpha(hex, alpha) {
  const value = String(hex || '').trim();
  if (/^#[0-9a-f]{6}$/i.test(value)) {
    const r = parseInt(value.slice(1, 3), 16);
    const g = parseInt(value.slice(3, 5), 16);
    const b = parseInt(value.slice(5, 7), 16);
    return `rgba(${r},${g},${b},${alpha})`;
  }
  return hex || '#2f2f3a';
}

function ellipse(ctx, x, y, rx, ry, fill, rotation = 0) {
  ctx.beginPath();
  ctx.ellipse(x, y, Math.max(rx, 0.1), Math.max(ry, 0.1), rotation, 0, TAU);
  ctx.fillStyle = fill;
  ctx.fill();
}

function roundRect(ctx, x, y, w, h, r, fill) {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
  ctx.fillStyle = fill;
  ctx.fill();
}

function triangle(ctx, points, fill) {
  ctx.beginPath();
  ctx.moveTo(points[0][0], points[0][1]);
  for (let i = 1; i < points.length; i += 1) ctx.lineTo(points[i][0], points[i][1]);
  ctx.closePath();
  ctx.fillStyle = fill;
  ctx.fill();
}

function line(ctx, points, color, width = 2, cap = 'round') {
  ctx.beginPath();
  ctx.moveTo(points[0][0], points[0][1]);
  for (let i = 1; i < points.length; i += 1) ctx.lineTo(points[i][0], points[i][1]);
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.lineCap = cap;
  ctx.lineJoin = 'round';
  ctx.stroke();
}

function drawTail(ctx, palette, t, typing) {
  const sway = Math.sin(t / 420) * 12 + (typing ? Math.sin(t / 90) * 4 : 0);
  ctx.beginPath();
  ctx.moveTo(185, 283);
  ctx.bezierCurveTo(232, 274, 246 + sway, 226, 224 + sway, 196);
  ctx.bezierCurveTo(214 + sway, 181, 202 + sway, 190, 205 + sway, 204);
  ctx.lineWidth = 17;
  ctx.lineCap = 'round';
  ctx.strokeStyle = palette.body;
  ctx.stroke();
  ctx.lineWidth = 11;
  ctx.strokeStyle = withAlpha(palette.belly, 0.55);
  ctx.stroke();
}

function drawEars(ctx, cat, palette) {
  const folded = cat.face?.ear === 'folded';
  for (const side of [-1, 1]) {
    const baseX = 150 + side * 42;
    if (folded) {
      ellipse(ctx, baseX, 138, 25, 17, palette.body, side * 0.35);
      ellipse(ctx, baseX + side * 3, 141, 13, 9, palette.ear_inner, side * 0.35);
    } else {
      triangle(ctx, [
        [baseX - 22, 149],
        [baseX + side * 7, 96],
        [baseX + 23, 151],
      ], palette.body);
      triangle(ctx, [
        [baseX - 11, 146],
        [baseX + side * 5, 112],
        [baseX + 12, 146],
      ], palette.ear_inner);
    }
  }
}

function drawEyes(ctx, cat, palette, opts) {
  const { mood, blink, mouse, t } = opts;
  const sleepy = mood === 'sleep' || cat.face?.eye === 'sleepy';
  const closed = sleepy || blink > 0.82;
  const almond = cat.face?.eye === 'almond';
  const eyeY = 183;
  for (const side of [-1, 1]) {
    const eyeX = 150 + side * 25;
    const ry = almond ? 10 : 12.5;
    if (closed) {
      line(ctx, [[eyeX - 9, eyeY + 2], [eyeX, eyeY + 5], [eyeX + 9, eyeY + 2]], palette.stripe, 2.4);
      continue;
    }
    if (mood === 'happy' || mood === 'pat') {
      line(ctx, [[eyeX - 9, eyeY + 3], [eyeX, eyeY - 6], [eyeX + 9, eyeY + 3]], palette.stripe, 2.6);
      continue;
    }
    ellipse(ctx, eyeX, eyeY, 9, ry, palette.eye);
    // 瞳孔跟随指针，范围限制在眼球内。
    const dx = Math.max(-3.2, Math.min(3.2, (mouse.x - eyeX) / 70));
    const dy = Math.max(-2.8, Math.min(2.8, (mouse.y - eyeY) / 80));
    const squint = mood === 'angry' ? 0.58 : 1;
    ellipse(ctx, eyeX + dx, eyeY + dy, 3.6, 8 * squint, '#20202a');
    ellipse(ctx, eyeX + dx - 1.2, eyeY + dy - 3, 1.4, 2, 'rgba(255,255,255,.9)');
    if (mood === 'angry') {
      line(ctx, [[eyeX - 10, eyeY - 15], [eyeX + 8, eyeY - 10]], palette.stripe, 2.5);
    }
  }
  if (sleepy) {
    ctx.font = '600 16px system-ui, sans-serif';
    ctx.fillStyle = withAlpha(palette.stripe, 0.6 + 0.25 * Math.sin(t / 500));
    const drift = (t / 70) % 42;
    ctx.fillText('z', 212 + drift * 0.2, 128 - drift);
  }
}

function drawFace(ctx, cat, palette, opts) {
  drawEyes(ctx, cat, palette, opts);
  // 鼻子 & 嘴
  triangle(ctx, [[145, 201], [155, 201], [150, 207]], palette.nose);
  const mood = opts.mood;
  if (mood === 'happy' || mood === 'pat') {
    line(ctx, [[150, 208], [144, 214], [138, 209]], palette.stripe, 1.6);
    line(ctx, [[150, 208], [156, 214], [162, 209]], palette.stripe, 1.6);
  } else if (mood === 'angry') {
    line(ctx, [[150, 208], [145, 204], [140, 208]], palette.stripe, 1.6);
    line(ctx, [[150, 208], [155, 204], [160, 208]], palette.stripe, 1.6);
  } else {
    line(ctx, [[150, 208], [145, 213], [140, 208]], palette.stripe, 1.6);
    line(ctx, [[150, 208], [155, 213], [160, 208]], palette.stripe, 1.6);
  }
  // 胡须
  const whisker = withAlpha(palette.stripe, 0.55);
  for (const side of [-1, 1]) {
    for (let i = -1; i <= 1; i += 1) {
      line(ctx, [
        [150 + side * 17, 203 + i * 5],
        [150 + side * 49, 198 + i * 10],
      ], whisker, 1.3);
    }
  }
}

function drawPattern(ctx, cat, palette) {
  const kind = cat.pattern?.kind || 'none';
  const color = cat.pattern?.color || '#ffffff';
  if (kind === 'tuxedo') {
    ellipse(ctx, 150, 206, 37, 30, color);
    ellipse(ctx, 150, 262, 27, 42, color);
  } else if (kind === 'tabby') {
    for (let i = -1; i <= 1; i += 1) {
      line(ctx, [[150 + i * 13, 139], [150 + i * 9, 157]], palette.stripe, 3.4);
    }
    for (let i = 0; i < 3; i += 1) {
      line(ctx, [[112, 248 + i * 18], [127, 246 + i * 18]], withAlpha(palette.stripe, 0.45), 2.6);
      line(ctx, [[173, 248 + i * 18], [188, 246 + i * 18]], withAlpha(palette.stripe, 0.45), 2.6);
    }
  } else if (kind === 'spots') {
    for (const spot of cat.pattern?.spots || []) {
      const x = 103 + spot.x * 94;
      const y = 137 + spot.y * 88;
      ellipse(ctx, x, y, Math.max(2, spot.r * 94), Math.max(2, spot.r * 88), color);
    }
  }
}

function drawAccessory(ctx, cat, palette, t) {
  const accessory = cat.accessory || 'none';
  if (accessory === 'collar') {
    ctx.beginPath();
    ctx.moveTo(120, 233);
    ctx.quadraticCurveTo(150, 245, 180, 233);
    ctx.lineWidth = 7;
    ctx.strokeStyle = '#e05a6d';
    ctx.stroke();
    ellipse(ctx, 150, 243, 6, 6, '#f7c948');
    ellipse(ctx, 148, 241, 1.8, 1.8, '#fff3c4');
  } else if (accessory === 'headphone') {
    ctx.beginPath();
    ctx.arc(150, 168, 68, Math.PI * 1.08, Math.PI * 1.92);
    ctx.lineWidth = 9;
    ctx.strokeStyle = '#3c3c4a';
    ctx.stroke();
    roundRect(ctx, 74, 162, 22, 40, 9, '#3c3c4a');
    roundRect(ctx, 204, 162, 22, 40, 9, '#3c3c4a');
    ellipse(ctx, 85, 182, 6, 12, '#6c6c80');
    ellipse(ctx, 215, 182, 6, 12, '#6c6c80');
  } else if (accessory === 'fish') {
    const y = 292 + Math.sin(t / 380) * 3;
    ellipse(ctx, 118, y, 13, 7, '#8fd3ff');
    triangle(ctx, [[130, y], [145, y - 8], [145, y + 8]], '#8fd3ff');
    ellipse(ctx, 113, y - 1.5, 1.6, 1.6, '#233');
  }
}

function drawPaws(ctx, palette, opts) {
  const { t, typing, mood } = opts;
  const bob = typing ? Math.abs(Math.sin(t / 105)) * 11 : Math.sin(t / 600) * 2;
  for (const side of [-1, 1]) {
    const phase = side > 0 ? 0 : Math.PI;
    const lift = typing ? Math.abs(Math.sin(t / 105 + phase)) * 11 : bob;
    const y = 300 - lift;
    ellipse(ctx, 150 + side * 32, y, 17, 13, palette.paw);
    if (mood === 'pat') ellipse(ctx, 150 + side * 32, y - 2, 4, 2, withAlpha(palette.ear_inner, 0.8));
  }
}

function drawHearts(ctx, t, color) {
  for (let i = 0; i < 3; i += 1) {
    const progress = ((t / 420 + i * 0.34) % 1);
    const x = 190 + Math.sin(t / 300 + i * 2) * 12;
    const y = 150 - progress * 70;
    ctx.save();
    ctx.globalAlpha = Math.max(0, 1 - progress);
    ctx.font = '18px system-ui, sans-serif';
    ctx.fillStyle = color;
    ctx.fillText('♥', x, y);
    ctx.restore();
  }
}

const STATE_STYLE = {
  thinking: { emoji: '🧠', label: '思考中', color: '#8b7cf6' },
  working: { emoji: '💻', label: '写代码', color: '#3b82f6' },
  waiting: { emoji: '⏳', label: '等确认', color: '#e8a33d' },
  done: { emoji: '✅', label: '完工', color: '#31a86f' },
  error: { emoji: '❌', label: '出错', color: '#dc4c5b' },
};

function drawStatuses(ctx, statuses, t) {
  const visible = (statuses || []).slice(0, 3);
  visible.forEach((status, index) => {
    const style = STATE_STYLE[status.state] || STATE_STYLE.working;
    const label = String(status.title || status.agent || style.label).slice(0, 18);
    ctx.font = '12px system-ui, sans-serif';
    const width = Math.max(96, ctx.measureText(label).width + 46);
    const x = (300 - width) / 2;
    const y = 22 + index * 30;
    const bob = Math.sin(t / 480 + index) * 2;
    ctx.save();
    ctx.globalAlpha = 0.96;
    roundRect(ctx, x, y + bob, width, 25, 12, 'rgba(255,255,255,.92)');
    ctx.strokeStyle = style.color;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.roundRect(x, y + bob, width, 25, 12);
    ctx.stroke();
    ctx.font = '12px system-ui, sans-serif';
    ctx.fillStyle = '#33333c';
    ctx.fillText(`${style.emoji} ${label}`, x + 10, y + 17 + bob);
    ctx.restore();
  });
}

/** 绘制一帧。view: { cat, settings, t, typing, lastKey, mood, blink, mouse, statuses } */
export function drawCat(ctx, view) {
  const cat = view.cat;
  if (!cat) return;
  const palette = cat.palette || {};
  const t = view.t || 0;
  const opts = {
    t,
    typing: !!view.typing,
    mood: view.mood || 'idle',
    blink: view.blink || 0,
    mouse: view.mouse || { x: 150, y: 180 },
  };
  const scale = Number(view.settings?.scale || 1) * Number(cat.scale || 1);

  ctx.clearRect(0, 0, 300, 340);
  ctx.save();
  ctx.translate(150, 185);
  ctx.scale(scale, scale);
  ctx.translate(-150, -185);

  // 大肥鱼使用上游真实精灵帧；素材未就绪时回退到 Canvas 画法。
  if (cat.id === 'builtin-dafeiyu'
      && drawDafeiyu(ctx, t, opts.typing, opts.mood, opts.blink, scale)) {
    if (view.settings?.showStatusBubble !== false) drawStatuses(ctx, view.statuses, t);
    return;
  }

  const breathe = Math.sin(t / 720) * 1.8;
  drawTail(ctx, palette, t, opts.typing);
  // 身体
  ellipse(ctx, 150, 262 + breathe, 56, 61, palette.body);
  ellipse(ctx, 150, 274 + breathe, 34, 43, palette.belly);
  // 耳朵在头后
  drawEars(ctx, cat, palette);
  // 头
  const headRy = cat.face?.shape === 'wedge' ? 49 : 55;
  ellipse(ctx, 150, 174 + breathe * 0.5, 63, headRy, palette.body);
  drawPattern(ctx, cat, palette);
  drawFace(ctx, cat, palette, { ...opts, t });
  drawAccessory(ctx, cat, palette, t);
  drawPaws(ctx, palette, opts);
  if (opts.mood === 'happy' || opts.mood === 'pat') drawHearts(ctx, t, palette.ear_inner || '#e290b2');
  if (opts.mood === 'angry') {
    ctx.font = '16px system-ui, sans-serif';
    ctx.fillStyle = '#dc4c5b';
    ctx.fillText('💢', 202, 128);
  }
  ctx.restore();

  if (view.settings?.showStatusBubble !== false) drawStatuses(ctx, view.statuses, t);

  if (opts.typing && view.settings?.showKeyBubble !== false && view.lastKey) {
    ctx.save();
    ctx.font = '600 12px system-ui, sans-serif';
    const text = String(view.lastKey).slice(0, 8);
    const w = ctx.measureText(text).width + 18;
    roundRect(ctx, 214, 288, w, 24, 12, 'rgba(255,255,255,.9)');
    ctx.fillStyle = '#33333c';
    ctx.fillText(text, 223, 304);
    ctx.restore();
  }
}

/**
 * Panel 卡片头像：复用同一个 drawCat，裁出头部区域。
 * 不另画一套简化脸，列表里看到的就是真正上桌的那只猫。
 */
export function drawCatAvatar(ctx, cat, size = 96) {
  if (!cat || !ctx) return;
  // 大肥鱼用真实精灵直接裁头部（精灵 224x278，脸在 y≈55..150），
  // 不从合成画布裁，否则只会截到女仆帽。
  if (cat.id === 'builtin-dafeiyu') {
    const sprite = dafeiyuSprites.get('notail_idle');
    if (sprite && sprite.complete && sprite.naturalWidth) {
      ctx.clearRect(0, 0, size, size);
      ctx.save();
      ctx.beginPath();
      ctx.arc(size / 2, size / 2, size / 2 - 0.5, 0, TAU);
      ctx.clip();
      ctx.drawImage(sprite, 48, 2, 128, 128, 0, 0, size, size);
      ctx.restore();
      return;
    }
  }
  const off = document.createElement('canvas');
  off.width = 300;
  off.height = 340;
  drawCat(off.getContext('2d'), {
    cat,
    t: 0,
    mood: 'idle',
    typing: false,
    settings: { scale: 1, showStatusBubble: false, showKeyBubble: false },
  });
  ctx.clearRect(0, 0, size, size);
  ctx.save();
  ctx.beginPath();
  ctx.arc(size / 2, size / 2, size / 2 - 0.5, 0, TAU);
  ctx.clip();
  ctx.drawImage(off, 78, 100, 144, 144, 0, 0, size, size);
  ctx.restore();
}

export const KEY_LABELS = {
  8: 'Backspace', 9: 'Tab', 13: 'Enter', 16: 'Shift', 17: 'Ctrl', 18: 'Alt',
  20: 'Caps', 27: 'Esc', 32: 'Space', 37: '←', 38: '↑', 39: '→', 40: '↓',
  46: 'Del', 91: 'Win', 112: 'F1', 113: 'F2', 114: 'F3', 115: 'F4',
};

export function keyLabel(code) {
  if (KEY_LABELS[code]) return KEY_LABELS[code];
  if (code >= 65 && code <= 90) return String.fromCharCode(code);
  if (code >= 48 && code <= 57) return String(code - 48);
  if (code >= 186 && code <= 222) return String.fromCharCode(code);
  return `VK ${code}`;
}
