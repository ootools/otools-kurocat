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
const common = {
  bundle: true,
  format: 'esm',
  target: 'es2022',
  loader: { '.json': 'json' },
  plugins: [audioAssetsPlugin()],
  logLevel: 'warning',
};
await build({
  ...common,
  entryPoints: [path.join(root, 'upstream3d', 'driver.ts')],
  outfile: path.join(root, 'web', 'js', 'pet3d-engine.js'),
});
// 上游原版 AgentCompanionController（状态气泡）：DOM/分组/TTL/动作全是上游代码。
await build({
  ...common,
  entryPoints: [path.join(root, 'upstream3d', 'agent-bubble-driver.ts')],
  outfile: path.join(root, 'web', 'js', 'agent-bubble-engine.js'),
});
console.log('built web/js/pet3d-engine.js + agent-bubble-engine.js (upstream KuroCat)');
