/**
 * 把上游 KuroCat 的完整 2D 引擎（catEngine.ts + DaFeiYuRenderer）打包成插件离线 bundle。
 * 大肥鱼在上游不走 3D：它用 catBreed='dafeiyu' 触发 DaFeiYuRenderer，
 * 渲染上游原版 webp 精灵 + 程序化鲸鱼尾巴 / chibi 手 / Live2D 眼神 / 鼠标 / 键盘 / 按键气泡。
 *
 * 上游依赖已 vendor 到 upstream-dafeiyu/upstream/，CI checkout 后无需 _upstream/。
 * 2D 这份 vendored 源码里没有 audio.ts，所以 `./audio` 被重定向到 stubs/audio.ts，
 * 由它转发到 upstream3d/audio.ts 的上游原版实现（两边 API 是子集关系）。
 */
import { build } from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { audioAssetsPlugin } from './audio-assets-plugin.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const audioBridge = path.join(root, 'upstream-dafeiyu', 'stubs', 'audio.ts');

await build({
  entryPoints: [path.join(root, 'upstream-dafeiyu', 'driver.ts')],
  bundle: true,
  format: 'esm',
  target: 'es2022',
  outfile: path.join(root, 'web', 'js', 'dafeiyu-engine.js'),
  loader: { '.json': 'json', '.webp': 'dataurl' },
  plugins: [
    {
      name: 'redirect-audio',
      setup(builder) {
        builder.onResolve({ filter: /(^|\/)audio$/ }, (args) => {
          const importer = args.importer.replace(/\\/g, '/');
          if (importer.includes('upstream/src/catEngine')) return { path: audioBridge };
        });
      },
    },
    audioAssetsPlugin(),
  ],
  logLevel: 'warning',
});
console.log('built web/js/dafeiyu-engine.js (upstream KuroCat 2D engine + DaFeiYuRenderer)');
