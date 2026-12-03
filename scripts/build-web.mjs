/**
 * web/ → dist/ 纯拷贝（原生 HTML/CSS/ES Modules，无 bundler）。
 * 用法：node scripts/build-web.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const from = path.join(root, 'web');
const to = path.join(root, 'dist');

fs.rmSync(to, { recursive: true, force: true });
fs.mkdirSync(to, { recursive: true });
for (const name of fs.readdirSync(from, { recursive: true })) {
  const src = path.join(from, name);
  const dst = path.join(to, name);
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true });
  } else {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
}
console.log(`built dist/ from web/ (${fs.readdirSync(to).join(', ')})`);
