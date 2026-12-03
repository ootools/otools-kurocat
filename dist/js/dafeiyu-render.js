/**
 * 大肥鱼专用精灵渲染器。
 *
 * 上游 KuroCat 里大肥鱼不是 3D 几何角色：它是 4 张 webp 精灵帧，
 * 上游 main.ts::wants3DNow() 明确用 `settings.catBreed !== 'dafeiyu'` 排除它，
 * 3D 引擎的 setCatSkin('dafeiyu') 也会直接 return 不套材质。
 *
 * 这里只用上游原版 webp 原字节（见 dafeiyu-assets.js，内联 data URL），
 * 不经过任何 2D 画猫代码，也不是我们重画的近似版。
 */
import { DAFEIYU_SPRITES } from './dafeiyu-assets.js';

const sprites = new Map();
let requested = false;

function ensure() {
  if (requested) return;
  requested = true;
  for (const [name, src] of Object.entries(DAFEIYU_SPRITES)) {
    const img = new Image();
    img.decoding = 'async';
    img.src = src;
    sprites.set(name, img);
  }
}

/** 等精灵解码完成，用于 Panel 头像在 load 后重画一次。 */
export function preloadDafeiyu() {
  ensure();
  return Promise.all([...sprites.values()].map((img) => img.complete
    ? Promise.resolve()
    : new Promise((resolve) => {
      img.addEventListener('load', resolve, { once: true });
      img.addEventListener('error', resolve, { once: true });
    })));
}

/** 取当前情绪对应的上游精灵帧。 */
export function dafeiyuFrame(mood, blink) {
  if (mood === 'pat' || mood === 'happy') return 'notail_happy2';
  if (mood === 'angry') return 'notail_shy';
  if (blink > 0.82) return 'notail_blink';
  return 'notail_idle';
}

/** 画一帧到 300×340 逻辑画布，返回素材是否可用。 */
export function drawDafeiyu(ctx, t, typing, mood, blink) {
  ensure();
  const frame = sprites.get(dafeiyuFrame(mood, blink));
  if (!frame || !frame.complete || !frame.naturalWidth) return false;
  const breathe = Math.sin(t / 720) * 2.5;
  const sway = Math.sin(t / 430) * (typing ? 3 : 1.5);
  ctx.save();
  ctx.translate(sway, breathe);
  // 上游精灵 224×278，底部落在 y=320。
  ctx.drawImage(frame, 150 - 112, 320 - 278, 224, 278);
  ctx.restore();
  return true;
}

/** Panel 卡片头像：裁上游精灵的头部区域（x=24,y=60 的 176×176）。 */
export function drawDafeiyuAvatar(ctx, size = 96) {
  ensure();
  const sprite = sprites.get('notail_idle');
  if (!sprite || !sprite.complete || !sprite.naturalWidth) return false;
  const TAU = Math.PI * 2;
  ctx.clearRect(0, 0, size, size);
  ctx.save();
  ctx.beginPath();
  ctx.arc(size / 2, size / 2, size / 2 - 0.5, 0, TAU);
  ctx.clip();
  ctx.drawImage(sprite, 24, 60, 176, 176, 0, 0, size, size);
  ctx.restore();
  return true;
}
