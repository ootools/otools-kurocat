/**
 * 把上游 qianyiai/KuroCat 的真实 3D 渲染引擎打包成插件离线 bundle。
 *
 * upstream3d/ 是从上游 main 分支裁剪出来的源码（只保留渲染链），
 * driver.ts 是 OTools 宿主与引擎之间的适配层，不含任何自写 3D 绘制。
 * 音频走 upstream3d/audio.ts 原版实现，mp3 资源在构建期内联（见 audio-assets-plugin）。
 *
 * 用法：node scripts/build-3d.mjs
 */
import { build } from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { audioAssetsPlugin } from './audio-assets-plugin.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
await build({
  entryPoints: [path.join(root, 'upstream3d', 'driver.ts')],
  bundle: true,
  format: 'esm',
  target: 'es2022',
  outfile: path.join(root, 'web', 'js', 'pet3d-engine.js'),
  loader: { '.json': 'json' },
  plugins: [audioAssetsPlugin()],
  logLevel: 'warning',
});
console.log('built web/js/pet3d-engine.js (upstream KuroCat 3D engine + three.js)');
