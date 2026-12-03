/**
 * 把上游 KuroCat 的 4 张 webp 精灵帧内联成 ES Module。
 *
 * 为什么内联：插件页面在宿主里走 `otools-plugin://` 自定义协议，本地预览走
 * `file://`，两者对相对路径 + 图片解码的行为不同；内联 data URL 后无论哪种
 * 协议都能稳定显示，也不依赖宿主的 MIME 映射。
 *
 * 原字节不变：只是 base64 编码，web/assets/dafeiyu/*.webp 仍原样入库。
 * 用法：node scripts/gen-dafeiyu-assets.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = path.join(root, 'web', 'assets', 'dafeiyu');
const names = ['notail_idle', 'notail_blink', 'notail_shy', 'notail_happy2'];

const lines = [
  '// 由 scripts/gen-dafeiyu-assets.mjs 生成，请勿手工编辑。',
  '// 上游 KuroCat 原版精灵帧（webp 原字节的 base64 编码）。',
  'export const DAFEIYU_SPRITES = {',
];
for (const name of names) {
  const file = path.join(dir, `${name}.webp`);
  const bytes = fs.readFileSync(file);
  lines.push(`  ${name}: 'data:image/webp;base64,${bytes.toString('base64')}',`);
}
lines.push('};', '');

const out = path.join(root, 'web', 'js', 'dafeiyu-assets.js');
fs.writeFileSync(out, lines.join('\n'));
console.log(`generated ${path.relative(root, out)} (${names.length} sprites)`);
