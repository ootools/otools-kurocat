/**
 * 把上游 KuroCat 的完整 2D 引擎（catEngine.ts + DaFeiYuRenderer）打包成插件离线 bundle。
 * 大肥鱼在上游不走 3D：它用 catBreed='dafeiyu' 触发 DaFeiYuRenderer，
 * 渲染上游原版 webp 精灵 + 程序化鲸鱼尾巴 / chibi 手 / Live2D 眼神 / 鼠标 / 键盘 / 按键气泡。
 *
 * 上游依赖已 vendor 到 upstream-dafeiyu/upstream/，CI checkout 后无需 _upstream/。
 * 只 stub 音效（mp3），渲染逻辑逐字保留。
 */
import { build } from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const audioStub = path.join(root, 'upstream-dafeiyu', 'stubs', 'audio.ts');

await build({
  entryPoints: [path.join(root, 'upstream-dafeiyu', 'driver.ts')],
  bundle: true,
  format: 'esm',
  target: 'es2022',
  outfile: path.join(root, 'web', 'js', 'dafeiyu-engine.js'),
  loader: { '.json': 'json', '.mp3': 'dataurl', '.webp': 'dataurl' },
  plugins: [{
    name: 'stub-audio',
    setup(builder) {
      builder.onResolve({ filter: /(^|\/)audio$/ }, (args) => {
        const importer = args.importer.replace(/\\/g, '/');
        if (importer.includes('upstream/src/catEngine')) return { path: audioStub };
      });
    },
  }],
  logLevel: 'warning',
});
console.log('built web/js/dafeiyu-engine.js (upstream KuroCat 2D engine + DaFeiYuRenderer)');
