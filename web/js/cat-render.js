/**
 * 2D 猫咪绘制器。端口自 KuroCat 的「皮肤 + 斑点 + 表情」思路，
 * 用紧凑的 Canvas 2D 重画（不引 three.js / wasm，宠物窗口常驻内存很低）。
 *
 * 坐标：逻辑画布 300x340，猫中心 (150,200)。斑点坐标按头部包围盒归一化。
 */

import { DAFEIYU_SPRITES } from './dafeiyu-assets.js';

const TAU = Math.PI * 2;

// 大肥鱼用上游 KuroCat 的真实 webp 精灵帧（内联 data URL，跨协议稳定），
// 其余 6 款猫是 Canvas 代码绘制。这里只做懒解码和按情绪选帧，不改原字节。
const dafeiyuSprites = new Map();
let dafeiyuRequested = false;

function ensureDafeiyuSprites() {
  if (dafeiyuRequested) return;
  dafeiyuRequested = true;
  for (const [name, src] of Object.entries(DAFEIYU_SPRITES)) {
    const img = new Image();
    img.decoding = 'async';
    img.src = src;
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

function drawDafeiyu(ctx, t, typing, mood, blink) {
  ensureDafeiyuSprites();
  const frame = dafeiyuSprites.get(dafeiyuFrame(mood, blink));
  if (!frame || !frame.complete || !frame.naturalWidth) {
    // 素材还没解码出来时退回 Canvas 画法，避免闪空白。
    return false;
  }
  const breathe = Math.sin(t / 720) * 2.5;
  const sway = Math.sin(t / 430) * (typing ? 3 : 1.5);
  ctx.save();
  ctx.translate(sway, breathe);
  // 上游精灵是 224x278；底部落在 y=320，经过 drawCat 的舞台缩放后
  // 正好停在键盘上沿，既不挡键帽也不留大空隙。
  const w = 224;
  const h = 278;
  ctx.drawImage(frame, 150 - w / 2, 320 - h, w, h);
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
    // 上游 3D 手办的头身比很大：耳朵外扩、耳尖更高。
    const baseX = 150 + side * 58;
    if (folded) {
      ellipse(ctx, baseX, 132, 28, 19, palette.body, side * 0.35);
      ellipse(ctx, baseX + side * 3, 135, 15, 10, palette.ear_inner, side * 0.35);
    } else {
      triangle(ctx, [
        [baseX - 26, 143],
        [baseX + side * 9, 84],
        [baseX + 26, 145],
      ], palette.body);
      triangle(ctx, [
        [baseX - 13, 140],
        [baseX + side * 6, 103],
        [baseX + 14, 141],
      ], palette.ear_inner);
    }
  }
}

/**
 * 上游 3D 手办的眼睛是「斜吊杏眼 + 竖瞳」，不是圆眼。
 * 这里用两条二次曲线围出吊梢轮廓，瞳孔按视线微移，愤怒时眉压得更低。
 */
function slantedEye(ctx, cx, cy, halfW, halfH, tilt, fill) {
  ctx.beginPath();
  ctx.moveTo(cx - halfW, cy - tilt * halfW);
  ctx.quadraticCurveTo(cx, cy - halfH * 1.5, cx + halfW, cy + tilt * halfW);
  ctx.quadraticCurveTo(cx, cy + halfH * 1.15, cx - halfW, cy - tilt * halfW);
  ctx.closePath();
  ctx.fillStyle = fill;
  ctx.fill();
}

function drawEyes(ctx, cat, palette, opts) {
  const { mood, blink, mouse, t } = opts;
  const gaze = opts.eyeGaze === 'screen' ? 120 : 70;
  const treatPhase = opts.treat?.phase;
  // 舔舐/满足时眯眼享受；不耐烦时半眯并压眉。
  const bliss = treatPhase === 'licking' || treatPhase === 'afterglow';
  const impatient = treatPhase === 'impatient';
  const sleepy = mood === 'sleep' || cat.face?.eye === 'sleepy';
  const closed = sleepy || bliss || blink > 0.82;
  const almond = cat.face?.eye === 'almond';
  const eyeY = 179;
  const angry = mood === 'angry';
  for (const side of [-1, 1]) {
    const eyeX = 150 + side * 31;
    const halfW = almond ? 15 : 17;
    const halfH = almond ? 8 : 9.5;
    // 吊梢方向：外侧高、内侧低，愤怒时更斜。
    const tilt = (angry ? 0.42 : 0.26) * side;
    if (closed) {
      // 享受时是上弯的眯眼，睡觉才是下弯的闭眼。
      if (bliss) {
        line(ctx, [[eyeX - 13, eyeY + 4], [eyeX, eyeY - 5], [eyeX + 13, eyeY + 4]], palette.stripe, 2.6);
      } else {
        line(ctx, [[eyeX - 13, eyeY + 2], [eyeX, eyeY + 6], [eyeX + 13, eyeY + 1]], palette.stripe, 2.6);
      }
      continue;
    }
    if (mood === 'happy' || mood === 'pat') {
      line(ctx, [[eyeX - 13, eyeY + 4], [eyeX, eyeY - 6], [eyeX + 13, eyeY + 4]], palette.stripe, 2.8);
      continue;
    }
    slantedEye(ctx, eyeX, eyeY, halfW, halfH, tilt, palette.eye);
    // 竖瞳：上游猫瞳是细长竖线，跟随指针小幅移动。
    const dx = Math.max(-3, Math.min(3, (mouse.x - eyeX) / gaze));
    const dy = Math.max(-2.2, Math.min(2.2, (mouse.y - eyeY) / (gaze + 10)));
    ctx.save();
    ctx.translate(eyeX + dx, eyeY + dy);
    ctx.rotate(tilt * 0.6);
    ellipse(ctx, 0, 0, 2.6, halfH * 0.82, '#1b1b12');
    ellipse(ctx, -0.8, -3, 1, 1.5, 'rgba(255,255,255,.85)');
    ctx.restore();
    // 眉：默认微压，愤怒时压成八字。
    const browY = eyeY - halfH - 5;
    if (angry) {
      line(ctx, [
        [eyeX - 15, browY + side * 4],
        [eyeX + side * 4, browY - 2],
        [eyeX + 15, browY + side * 9],
      ], palette.stripe, 3.2);
    } else {
      line(ctx, [
        [eyeX - 13, browY + 2],
        [eyeX, browY - 1],
        [eyeX + 13, browY + 2],
      ], withAlpha(palette.stripe, 0.5), 1.8);
    }
  }
  if (sleepy) {
    ctx.font = '600 16px system-ui, sans-serif';
    ctx.fillStyle = withAlpha(palette.stripe, 0.6 + 0.25 * Math.sin(t / 500));
    const drift = (t / 70) % 42;
    ctx.fillText('z', 218 + drift * 0.2, 122 - drift);
  }
}

function drawFace(ctx, cat, palette, opts) {
  drawEyes(ctx, cat, palette, opts);
  // 鼻子 & 嘴
  triangle(ctx, [[145, 201], [155, 201], [150, 207]], palette.nose);
  const mood = opts.mood;
  const treatPhase = opts.treat?.phase;
  // 舔舐时舌头随 lickPhase 一伸一收；满足阶段舌头慢慢收回并舔嘴。
  if (treatPhase === 'licking' || treatPhase === 'afterglow') {
    const lick = treatPhase === 'licking'
      ? 0.5 + 0.5 * Math.sin(opts.treat?.lickPhase || 0)
      : Math.max(0, Math.sin((opts.treat?.lickPhase || 0) * 0.5)) * 0.72;
    ctx.save();
    ellipse(ctx, 150, 213 + lick * 7, 5.2, 2.6 + lick * 5.4, '#ee8e9e');
    ellipse(ctx, 150, 212 + lick * 9, 2.4, 1.4 + lick * 2, '#f7b6c0');
    ctx.restore();
  }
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
  // 不耐烦：猫爪朝猫条方向拍一下，配上「= =」眼和汗珠。
  if (treatPhase === 'impatient') {
    const side = opts.treat?.swatSide || 1;
    const wave = Math.sin((opts.t || 0) / 90);
    ctx.save();
    ellipse(ctx, 150 + side * 30 + wave * 6, 224, 12, 9, palette.paw);
    ellipse(ctx, 150 + side * 30 + wave * 6, 221, 5, 2, withAlpha(palette.ear_inner, 0.8));
    ctx.fillStyle = '#8fd3ff';
    ctx.font = '11px system-ui, sans-serif';
    ctx.fillText('💦', 196 - side * 8, 152);
    ctx.restore();
  }
  if (opts.mood === 'boop') {
    ctx.save();
    ctx.fillStyle = '#ffd166';
    ctx.font = '13px system-ui, sans-serif';
    ctx.fillText('✦', 164, 194);
    ctx.fillText('✦', 136, 190);
    ctx.restore();
  } else if (opts.mood === 'chin') {
    drawHearts(ctx, opts.t || 0, palette.ear_inner || '#e290b2');
  } else if (opts.mood === 'dizzy') {
    ctx.save();
    ctx.fillStyle = '#f5c451';
    ctx.font = '13px system-ui, sans-serif';
    for (let i = 0; i < 3; i += 1) {
      const angle = (opts.t || 0) / 260 + i * (TAU / 3);
      ctx.fillText('★', 150 + Math.cos(angle) * 47, 166 + Math.sin(angle) * 15);
    }
    ctx.restore();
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

const COLLAR_COLORS = {
  none: null, red: '#e05a6d', blue: '#4a8fe7', pink: '#ef9cc0', green: '#5bb98c',
};
const TAG_MATERIALS = {
  silver: '#cfd4d8', gold: '#e5c36a', rose: '#e3a79b', cobalt: '#4a76d8',
  obsidian: '#3a3a44', cream: '#f5e6cf', crimson: '#c3454e',
};

function drawAccessory(ctx, cat, palette, opts) {
  const { t, typing, settings } = opts;
  const accessory = cat.accessory || 'none';
  const collar = COLLAR_COLORS[settings?.collarColor] ?? COLLAR_COLORS.red;
  if (accessory === 'collar' || (collar && settings?.collarColor !== 'none')) {
    ctx.beginPath();
    ctx.moveTo(120, 233);
    ctx.quadraticCurveTo(150, 245, 180, 233);
    ctx.lineWidth = 7;
    ctx.strokeStyle = collar;
    ctx.stroke();
    ellipse(ctx, 150, 243, 6, 6, '#f7c948');
    ellipse(ctx, 148, 241, 1.8, 1.8, '#fff3c4');
  }
  const headphone = settings?.headphone || 'off';
  if (accessory === 'headphone' || headphone === 'on' || (headphone === 'auto' && typing)) {
    ctx.beginPath();
    ctx.arc(150, 168, 68, Math.PI * 1.08, Math.PI * 1.92);
    ctx.lineWidth = 9;
    ctx.strokeStyle = '#3c3c4a';
    ctx.stroke();
    roundRect(ctx, 74, 162, 22, 40, 9, '#3c3c4a');
    roundRect(ctx, 204, 162, 22, 40, 9, '#3c3c4a');
    ellipse(ctx, 85, 182, 6, 12, '#6c6c80');
    ellipse(ctx, 215, 182, 6, 12, '#6c6c80');
  }
  if (settings?.nameTag) {
    const name = String(settings.nameTagText || cat.name || '').slice(0, 8);
    const metal = TAG_MATERIALS[settings.nameTagMaterial] || TAG_MATERIALS.silver;
    const y = 246 + Math.sin(t / 420) * 1.5;
    ellipse(ctx, 150, y, 11, 8, metal);
    triangle(ctx, [[141, y - 1], [136, y - 5], [136, y + 4]], metal);
    ellipse(ctx, 146, y - 2, 1.4, 1.4, 'rgba(255,255,255,.85)');
    if (name) {
      ctx.save();
      ctx.font = '600 8px system-ui, sans-serif';
      ctx.fillStyle = '#33333c';
      ctx.textAlign = 'center';
      ctx.fillText(name, 150, y + 3);
      ctx.restore();
    }
  }
  if (accessory === 'fish' && !settings?.nameTag) {
    const y = 292 + Math.sin(t / 380) * 3;
    ellipse(ctx, 118, y, 13, 7, '#8fd3ff');
    triangle(ctx, [[130, y], [145, y - 8], [145, y + 8]], '#8fd3ff');
    ellipse(ctx, 113, y - 1.5, 1.6, 1.6, '#233');
  }
}

/** 猫条随阶段变化：剩余量决定管身长度，舔舐时肉泥被一口口吞进，满足阶段缩回消失。 */
function drawTreat(ctx, palette, treat, t) {
  if (!treat || !treat.active) return;
  const spec = TREAT_FLAVORS[treat.flavor] || TREAT_FLAVORS.tuna;
  const pop = treat.popScale ?? 1;
  if (pop <= 0.01) return;
  const amount = Math.max(0, Math.min(1, treat.amount ?? 1));
  const phase = treat.phase || 'tracking';
  const x = treat.tipX ?? (150 + (treat.x || 0));
  const y = treat.tipY ?? (214 + (treat.y || 0) + Math.sin(t / 220) * 2);
  const mouthX = 150;
  const onLeft = x < mouthX - 20;
  const angle = onLeft ? Math.PI - 0.56 : 0.56;
  const bodyLen = 20 + amount * 62;
  const isLicking = phase === 'licking';
  const lickBite = isLicking ? 0.5 + 0.5 * Math.sin(treat.lickPhase || 0) : 0;
  // 跟踪/靠近阶段轻轻嗅探抖动；不耐烦时猫爪把猫条拍偏（抖动在 tipX 里已带）。
  const sniff = phase === 'tracking' || phase === 'approach' ? Math.sin(t / 90) * 1.2 : 0;

  ctx.save();
  ctx.translate(x + sniff, y);
  ctx.scale(pop, pop);
  ctx.rotate(angle);

  // 1) 肉泥：随剩余量缩小；舔舐时一口一口被吞进（lickBite），挤压时鼓起。
  if (amount > 0.01) {
    const ps = isLicking ? 1.02 + 0.2 * (1 - lickBite)
      : treat.squeezing ? 1.14 : 0.86 + amount * 0.14;
    ctx.save();
    ctx.scale(ps, ps);
    ellipse(ctx, -1.5, 0.4, 7.8, 5.4, spec.pureeColor, -0.06);
    ctx.save();
    ctx.globalAlpha = 0.42;
    ellipse(ctx, -3.5, 1.6, 1.1, 1.1, spec.pureeSpeck);
    ellipse(ctx, 0.8, -1.2, 0.9, 0.9, spec.pureeSpeck);
    ctx.restore();
    ctx.save();
    ctx.globalAlpha = 0.85;
    ellipse(ctx, -3.6, -1.8, 2.8, 1.4, spec.pureeHighlight, -0.25);
    ctx.restore();
    ctx.restore();
  }

  // 2) 撕开的哑光锡纸领
  const foil = ctx.createLinearGradient(4, -9, 4, 9);
  foil.addColorStop(0, '#eef2f6');
  foil.addColorStop(0.5, '#cfd6df');
  foil.addColorStop(1, '#adb6c2');
  triangle(ctx, [[4, -4.8], [13, -9.2], [13, 9.2], [4, 4.8]], foil);
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(4, -4.8); ctx.lineTo(13, -9.2); ctx.lineTo(13, 9.2); ctx.lineTo(4, 4.8);
  ctx.closePath();
  ctx.strokeStyle = '#5b6472'; ctx.lineWidth = 1.2; ctx.stroke();
  ctx.restore();

  // 3) 包装：象牙白带 + 口味色下半 + 金线，长度随肉泥剩余缩短。
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(13, -10.2);
  ctx.lineTo(13 + bodyLen, -12);
  ctx.lineTo(13 + bodyLen, 12);
  ctx.lineTo(13, 10.2);
  ctx.closePath();
  ctx.clip();
  ctx.fillStyle = spec.pouchBase;
  ctx.fillRect(12, -14, bodyLen + 4, 28);
  ctx.fillStyle = spec.tubePrimary;
  ctx.fillRect(12, -13, 8, 26);
  const splitX = 13 + bodyLen * 0.46;
  const grad = ctx.createLinearGradient(splitX, -12, splitX, 12);
  grad.addColorStop(0, spec.tubeLight);
  grad.addColorStop(0.36, spec.tubePrimary);
  grad.addColorStop(1, spec.tubeDark);
  ctx.fillStyle = grad;
  ctx.fillRect(splitX, -14, bodyLen, 28);
  ctx.fillStyle = spec.stripeColor;
  ctx.fillRect(splitX - 2.2, -14, 2.6, 28);
  ctx.fillRect(19.5, -14, 1.8, 28);
  if (bodyLen > 42) {
    const pillCx = (21 + splitX - 2) * 0.5;
    roundRect(ctx, pillCx - 11, -5.2, 22, 10.4, 5, spec.tubePrimary);
    ctx.fillStyle = '#fffaf2';
    ctx.font = '700 6.4px "PingFang SC", "Microsoft YaHei", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(spec.labelEn, pillCx, 0);
  }
  ctx.restore();
  ctx.restore();
}

/** 舔舐 / 满足阶段的心心：由 phase 起始时间做确定性种子，无需额外状态同步。 */
function drawTreatHearts(ctx, palette, treat, t) {
  if (!treat || !treat.active) return;
  const phase = treat.phase;
  if (phase !== 'licking' && phase !== 'afterglow') return;
  const seed = treat.since || 0;
  const color = palette.ear_inner || '#e290b2';
  const count = phase === 'afterglow' ? 5 : 2;
  for (let i = 0; i < count; i += 1) {
    const period = 1250;
    const birth = seed + i * (phase === 'afterglow' ? 130 : 460);
    const age = (t - birth) % period;
    if (age < 0 || age > period) continue;
    const progress = age / period;
    const side = i % 2 ? 1 : -1;
    const x = 150 + side * (34 + (i % 3) * 9) + Math.sin(t / 280 + i) * 5;
    const y = 148 - progress * 58;
    ctx.save();
    ctx.globalAlpha = Math.max(0, 1 - progress) * 0.9;
    ctx.font = `${12 + (i % 3) * 2}px system-ui, sans-serif`;
    ctx.fillStyle = color;
    ctx.fillText('♥', x, y);
    ctx.restore();
  }
}

function drawPaws(ctx, palette, opts) {
  const { t, typing, mood } = opts;
  const kneading = !!opts.settings?.idlePurr && !typing && (mood === 'idle' || mood === 'sleep');
  const bob = typing ? Math.abs(Math.sin(t / 105)) * 11 : Math.sin(t / 600) * 2;
  for (const side of [-1, 1]) {
    const phase = side > 0 ? 0 : Math.PI;
    const lift = typing ? Math.abs(Math.sin(t / 105 + phase)) * 11
      : kneading ? Math.abs(Math.sin(t / 320 + phase)) * 9 : bob;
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

// ── 键盘：65% / 98 / 108 / MacBook ────────────────────────────────────────
// 按上游的 15U 思路简化为 4 种配列；浅色键帽，按下按皮肤色高亮。
const KB_65 = [
  [['ESC', 1], ['1', 1], ['2', 1], ['3', 1], ['4', 1], ['5', 1], ['6', 1], ['7', 1], ['8', 1], ['9', 1], ['0', 1], ['-', 1], ['=', 1], ['⌫', 2]],
  [['TAB', 1.5], ['Q', 1], ['W', 1], ['E', 1], ['R', 1], ['T', 1], ['Y', 1], ['U', 1], ['I', 1], ['O', 1], ['P', 1], ['[', 1], [']', 1], ['\\', 1.5]],
  [['CAPS', 1.75], ['A', 1], ['S', 1], ['D', 1], ['F', 1], ['G', 1], ['H', 1], ['J', 1], ['K', 1], ['L', 1], [';', 1], ["'", 1], ['ENTER', 2.25]],
  [['SHIFT', 2.25], ['Z', 1], ['X', 1], ['C', 1], ['V', 1], ['B', 1], ['N', 1], ['M', 1], [',', 1], ['.', 1], ['/', 1], ['SHIFT', 2.75]],
  [['CTRL', 1.25], ['WIN', 1.25], ['ALT', 1.25], ['SPACE', 6.25], ['ALT', 1.25], ['FN', 1.25], ['CTRL', 1.25]],
];
const KB_98 = [
  [...KB_65[0], ['INS', 1], ['HOME', 1], ['PGUP', 1]],
  [...KB_65[1], ['DEL', 1], ['END', 1], ['PGDN', 1]],
  [...KB_65[2], ['NUM', 1], ['/', 1], ['*', 1]],
  [...KB_65[3], ['7', 1], ['8', 1], ['9', 1]],
  [...KB_65[4], ['4', 1], ['5', 1], ['6', 1]],
];
const KB_108 = [
  [...KB_65[0], ['PRT', 1], ['SCR', 1], ['PAU', 1], ['NUM', 1], ['/', 1], ['*', 1], ['-', 1]],
  [...KB_65[1], ['INS', 1], ['HOME', 1], ['PGUP', 1], ['7', 1], ['8', 1], ['9', 1], ['+', 1]],
  [...KB_65[2], ['DEL', 1], ['END', 1], ['PGDN', 1], ['4', 1], ['5', 1], ['6', 1], ['+', 1]],
  [...KB_65[3], ['↑', 1], ['1', 1], ['2', 1], ['3', 1], ['ENTER', 1]],
  [...KB_65[4], ['←', 1], ['↓', 1], ['→', 1], ['0', 2], ['.', 1]],
];
const KB_MAC = [
  [['ESC', 1], ['F1', 1], ['F2', 1], ['F3', 1], ['F4', 1], ['F5', 1], ['F6', 1], ['F7', 1], ['F8', 1], ['F9', 1], ['F10', 1], ['F11', 1], ['F12', 1], ['⌫', 2]],
  [['TAB', 1.5], ['Q', 1], ['W', 1], ['E', 1], ['R', 1], ['T', 1], ['Y', 1], ['U', 1], ['I', 1], ['O', 1], ['P', 1], ['[', 1], [']', 1], ['\\', 1.5]],
  [['CAPS', 1.75], ['A', 1], ['S', 1], ['D', 1], ['F', 1], ['G', 1], ['H', 1], ['J', 1], ['K', 1], ['L', 1], [';', 1], ["'", 1], ['ENTER', 2.25]],
  [['SHIFT', 2.25], ['Z', 1], ['X', 1], ['C', 1], ['V', 1], ['B', 1], ['N', 1], ['M', 1], [',', 1], ['.', 1], ['/', 1], ['SHIFT', 2.75]],
  [['FN', 1], ['CTRL', 1], ['OPT', 1], ['CMD', 1.25], ['SPACE', 5.5], ['CMD', 1.25], ['OPT', 1], ['←', 1], ['↑', 1], ['↓', 1], ['→', 1]],
];
const KEYBOARD_LAYOUTS = {
  '65': { rows: KB_65, units: 15, cap: '#fafaf7' },
  '98': { rows: KB_98, units: 18, cap: '#fafaf7' },
  '108': { rows: KB_108, units: 22, cap: '#fafaf7' },
  macbook: { rows: KB_MAC, units: 15, cap: '#e9e9e6' },
};
const KB_X = 16;
const KB_Y = 282;
const KB_W = 268;
const KB_H = 54;

function keyLabelToId(lastKey) {
  const text = String(lastKey || '').trim().toUpperCase();
  if (!text || text.startsWith('VK ')) return null;
  const alias = { SPACE: 'SPACE', ENTER: 'ENTER', BACKSPACE: '⌫', TAB: 'TAB', ESC: 'ESC', CAPS: 'CAPS' };
  return alias[text] || text;
}

const LEFT_KEYS = new Set(['Q', 'W', 'E', 'R', 'T', 'A', 'S', 'D', 'F', 'G', 'Z', 'X', 'C', 'V', 'B', 'CAPS', 'SHIFT', 'TAB', 'CTRL', 'WIN', 'ALT']);
const RIGHT_KEYS = new Set(['Y', 'U', 'I', 'O', 'P', 'H', 'J', 'K', 'L', 'N', 'M', 'ENTER', '[', ']', ';', "'", ',', '.', '/']);

function drawKeyboard(ctx, palette, settings, lastKey, t) {
  const spec = KEYBOARD_LAYOUTS[settings?.keyboardLayout] || KEYBOARD_LAYOUTS['65'];
  const active = keyLabelToId(lastKey);
  // 上游的左手 / 右手 / 拇指分色：默认眼色给左手，鼻色给右手，耳内色给空格。
  const accents = {
    left: palette.eye || '#d2f244',
    right: palette.nose || '#f19ab0',
    thumb: palette.ear_inner || '#e290b2',
  };
  const accentFor = (label) => (label === 'SPACE' ? accents.thumb
    : RIGHT_KEYS.has(label) ? accents.right
      : LEFT_KEYS.has(label) ? accents.left : accents.eye || accents.left);
  const unit = KB_W / spec.units;
  const rowH = (KB_H - 4) / spec.rows.length;
  ctx.save();
  if (settings?.keyboardOrientation === 'cat') {
    // 面向猫咪：整块键盘转 180°，从猫的视角看字母。
    ctx.translate(KB_X + KB_W / 2, KB_Y + KB_H / 2);
    ctx.rotate(Math.PI);
    ctx.translate(-(KB_X + KB_W / 2), -(KB_Y + KB_H / 2));
  }
  roundRect(ctx, KB_X - 3, KB_Y - 2, KB_W + 6, KB_H + 5, 6, '#c9ccc6');
  roundRect(ctx, KB_X - 2, KB_Y - 3, KB_W + 4, KB_H + 3, 5, '#f2f2ee');
  spec.rows.forEach((row, r) => {
    let u = 0;
    for (const [label, width] of row) {
      const x = KB_X + u * unit + 0.6;
      const y = KB_Y + 1 + r * rowH + 0.5;
      const w = width * unit - 1.2;
      const h = rowH - 1.1;
      const pressed = active === label;
      const bob = pressed ? Math.sin(t / 45) * 0.6 : 0;
      roundRect(ctx, x, y + 1.2 + bob, w, h, 1.6, '#c6c9c2');
      roundRect(ctx, x, y + bob, w, h - 1.2, 1.6, pressed ? accentFor(label) : spec.cap);
      if (label.length <= 3 || label === 'SPACE') {
        ctx.save();
        ctx.fillStyle = pressed ? '#20202a' : '#55565f';
        const size = Math.min(5.4, Math.max(3.1, unit * 0.36));
        ctx.font = `${size}px system-ui, sans-serif`;
        ctx.textAlign = 'center';
        ctx.fillText(label === 'SPACE' ? '' : label, x + w / 2, y + h / 2 + 1.5 + bob);
        ctx.restore();
      }
      u += width;
    }
  });
  ctx.restore();
}

/**
 * 投喂口味配色：直接取自上游 KuroCat `treatTypes.ts::TREAT_FLAVORS`，
 * 5 种口味各自有包装主色 / 深 / 浅、金线、肉泥色与高光，不只是换个颜色。
 * 列表顺序也与上游 TREAT_FLAVOR_LIST 一致。
 */
export const TREAT_FLAVORS = {
  chicken: {
    id: 'chicken', name: '鲜鸡肉猫条', shortName: '鲜鸡肉', labelEn: 'SASAMI', icon: '🍗',
    pouchBase: '#f7f2e7', tubePrimary: '#cc853b', tubeDark: '#91571e', tubeLight: '#e9c08e',
    stripeColor: '#d8b97c', pureeColor: '#e6cca6', pureeSpeck: '#c8aa7f', pureeHighlight: '#faf0db',
  },
  salmon: {
    id: 'salmon', name: '三文鱼猫条', shortName: '三文鱼', labelEn: 'SALMON', icon: '🍣',
    pouchBase: '#f6efe9', tubePrimary: '#cf776e', tubeDark: '#974a42', tubeLight: '#ebbcb6',
    stripeColor: '#dbb884', pureeColor: '#e4b79a', pureeSpeck: '#c79374', pureeHighlight: '#f9e4d4',
  },
  lobster: {
    id: 'lobster', name: '鲜龙虾猫条', shortName: '鲜龙虾', labelEn: 'LOBSTER', icon: '🦞',
    pouchBase: '#fff5ec', tubePrimary: '#d93829', tubeDark: '#8f1d14', tubeLight: '#f68d76',
    stripeColor: '#f2c14e', pureeColor: '#f2b895', pureeSpeck: '#d9855b', pureeHighlight: '#ffe8d6',
  },
  tuna: {
    id: 'tuna', name: '金枪鱼猫条', shortName: '金枪鱼', labelEn: 'MAGURO', icon: '🐟',
    pouchBase: '#f5efe4', tubePrimary: '#bf4c54', tubeDark: '#872f37', tubeLight: '#e39ca0',
    stripeColor: '#d4b072', pureeColor: '#dbb592', pureeSpeck: '#be916c', pureeHighlight: '#f4dfc9',
  },
  bonito: {
    id: 'bonito', name: '海盐鲣鱼猫条', shortName: '海盐鲣鱼', labelEn: 'KATSUO', icon: '🌊',
    pouchBase: '#f1f2ee', tubePrimary: '#4d7c9e', tubeDark: '#2f5370', tubeLight: '#97bad4',
    stripeColor: '#c9b385', pureeColor: '#d8bc9a', pureeSpeck: '#b89874', pureeHighlight: '#f2e4d1',
  },
};
export const TREAT_FLAVOR_LIST = Object.values(TREAT_FLAVORS);
/** 兼容旧引用：旧版只有 4 种口味的单色映射。 */
export const TREAT_COLORS = Object.fromEntries(
  Object.entries(TREAT_FLAVORS).map(([id, spec]) => [id, spec.tubePrimary]),
);

function drawTailTap(ctx, palette, opts, t) {
  const from = { x: 196, y: 250 };
  const target = { x: 150 + ((t / 90) % 7 - 3) * 30, y: 294 };
  ctx.save();
  ctx.globalAlpha = 0.85;
  ctx.beginPath();
  ctx.moveTo(from.x, from.y);
  ctx.quadraticCurveTo(232, 276, target.x, target.y);
  ctx.strokeStyle = palette.body;
  ctx.lineWidth = 8;
  ctx.lineCap = 'round';
  ctx.stroke();
  ellipse(ctx, target.x, target.y, 5, 4, palette.paw);
  ctx.restore();
}

function drawPrivacyCover(ctx, palette, t) {
  ctx.save();
  ellipse(ctx, 150, 176, 12, 6, withAlpha(palette.paw, 0.92));
  ctx.translate(0, Math.sin(t / 300) * 1.5);
  ctx.font = '12px system-ui, sans-serif';
  ctx.fillStyle = '#dc4c5b';
  ctx.fillText('🔒 密码输入中', 104, 118);
  ctx.restore();
}

const STATE_STYLE = {
  thinking: { emoji: '🧠', label: '思考中', color: '#8b7cf6' },
  working: { emoji: '💻', label: '写代码', color: '#3b82f6' },
  waiting: { emoji: '⏳', label: '等确认', color: '#e8a33d' },
  done: { emoji: '✅', label: '完工', color: '#31a86f' },
  error: { emoji: '❌', label: '出错', color: '#dc4c5b' },
};

function drawStatuses(ctx, statuses, t) {
  const visible = (statuses || []).slice(0, 4);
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
    lastKey: view.lastKey,
    settings: view.settings || {},
    eyeGaze: view.settings?.eyeGaze,
    privacy: !!view.privacy,
    treat: view.treat,
  };
  const userScale = Number(view.settings?.scale || 1) * Number(cat.scale || 1);
  // 画布底部 y≈280..336 固定给 65% 键盘。角色整体缩到上半区，
  // 爪子和尾巴才不会盖住键帽；上限 0.86 保证 scale 拉满也不越界。
  const switchPulse = view.switchProgress > 0
    ? 1 + Math.sin(view.switchProgress * Math.PI) * 0.14 : 1;
  const stageScale = Math.min(0.78 * userScale, 0.86) * switchPulse;
  const showKeyboard = view.settings?.showKeyboard !== false;

  ctx.clearRect(0, 0, 300, 340);
  ctx.save();
  ctx.translate(150, 167);
  ctx.scale(stageScale, stageScale);
  ctx.translate(-150, -185);

  // 大肥鱼使用上游真实精灵帧；素材未就绪时回退到 Canvas 画法。
  const dafeiyuReady = cat.id === 'builtin-dafeiyu'
    && drawDafeiyu(ctx, t, opts.typing, opts.mood, opts.blink);
  if (!dafeiyuReady) {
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
    drawAccessory(ctx, cat, palette, opts);
    drawPaws(ctx, palette, opts);
    drawTreat(ctx, palette, opts.treat, t);
    drawTreatHearts(ctx, palette, opts.treat, t);
    if (opts.privacy) drawPrivacyCover(ctx, palette, t);
    if (opts.mood === 'happy' || opts.mood === 'pat' || opts.mood === 'chin') drawHearts(ctx, t, palette.ear_inner || '#e290b2');
    if (opts.mood === 'angry') {
      ctx.font = '16px system-ui, sans-serif';
      ctx.fillStyle = '#dc4c5b';
      ctx.fillText('💢', 202, 128);
    }
  }
  ctx.restore();

  if (showKeyboard) drawKeyboard(ctx, palette, view.settings, opts.typing ? opts.lastKey : null, t);

  if (opts.typing && !opts.privacy && view.settings?.tailMode !== 'off') drawTailTap(ctx, palette, opts, t);

  if (view.settings?.showStatusBubble !== false) drawStatuses(ctx, view.statuses, t);

  if (opts.typing && !opts.privacy && view.settings?.showKeyBubble !== false && opts.lastKey) {
    ctx.save();
    ctx.font = '600 12px system-ui, sans-serif';
    const text = String(view.lastKey).slice(0, 8);
    const w = ctx.measureText(text).width + 18;
    // 气泡移到键盘上沿之上，避免盖住键帽。
    roundRect(ctx, 214, 250, w, 24, 12, 'rgba(255,255,255,.9)');
    ctx.fillStyle = '#33333c';
    ctx.fillText(text, 223, 266);
    ctx.restore();
  }
}

/**
 * Panel 卡片头像：复用同一个 drawCat，裁出头部区域。
 * 不另画一套简化脸，列表里看到的就是真正上桌的那只猫。
 */
export function drawCatAvatar(ctx, cat, size = 96) {
  if (!cat || !ctx) return;
  // 大肥鱼用真实精灵直接裁脸部（精灵 224x278，取 x=24,y=60 的 176x176
  // 才能把双眼和刘海一起框进来）；不从合成画布裁，否则只会截到女仆帽。
  if (cat.id === 'builtin-dafeiyu') {
    const sprite = dafeiyuSprites.get('notail_idle');
    if (sprite && sprite.complete && sprite.naturalWidth) {
      ctx.clearRect(0, 0, size, size);
      ctx.save();
      ctx.beginPath();
      ctx.arc(size / 2, size / 2, size / 2 - 0.5, 0, TAU);
      ctx.clip();
      ctx.drawImage(sprite, 24, 60, 176, 176, 0, 0, size, size);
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
    settings: { scale: 1, showStatusBubble: false, showKeyBubble: false, showKeyboard: false },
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
