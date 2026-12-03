/**
 * 让上游 `audio.ts` 在 esbuild 下**原样**打包（不改上游源码）。
 *
 * 上游是 Vite 工程，用了两处 esbuild 不认识的写法：
 * 1. `import purrUrl from './assets/audio/purr.mp3?url'` —— Vite 的 `?url` 后缀；
 * 2. `import.meta.glob('./assets/audio/typing/*.mp3', { eager: true, query: '?url' })`
 *    —— Vite 专属的构建期展开。
 *
 * 这里分别处理：`?url` 去后缀后按 dataurl 内联（默认导出就是字符串，语义一致）；
 * glob 在构建时扫目录，展开成静态 import + 字面量对象。这样 `upstream3d/audio.ts`
 * 与上游逐字一致，音频资源随包内联，不依赖运行时文件路径。
 */
import fs from 'node:fs';
import path from 'node:path';

const MIME = {
  '.mp3': 'audio/mpeg',
  '.webp': 'image/webp',
  '.json': 'application/json',
};

export function audioAssetsPlugin() {
  return {
    name: 'audio-assets',
    setup(build) {
      build.onResolve({ filter: /\?url$/ }, (args) => {
        // 用稳定的相对路径作为虚拟模块 id：esbuild 会把 namespace:path 写进产物注释，
        // 若这里放绝对路径，每台机器重建都会产生一堆本机路径噪声 diff。
        const relative = args.path.replace(/\?url$/, '').replace(/\\/g, '/');
        return {
          path: relative,
          namespace: 'audio-url-asset',
          pluginData: { fullPath: path.resolve(path.dirname(args.importer), relative) },
        };
      });

      build.onLoad({ filter: /.*/, namespace: 'audio-url-asset' }, (args) => {
        const fullPath = args.pluginData?.fullPath || path.resolve(args.path);
        const mime = MIME[path.extname(fullPath).toLowerCase()] || 'application/octet-stream';
        const base64 = fs.readFileSync(fullPath).toString('base64');
        return { contents: `data:${mime};base64,${base64}`, loader: 'text' };
      });

      build.onLoad({ filter: /[/\\]audio\.ts$/ }, (args) => {
        const source = fs.readFileSync(args.path, 'utf8');
        const glob = /const TYPING_SOUND_URLS = import\.meta\.glob[^;]*;\s*/s;
        if (!glob.test(source)) return null;
        const directory = path.join(path.dirname(args.path), 'assets', 'audio', 'typing');
        if (!fs.existsSync(directory)) {
          return { errors: [{ text: `缺少打字音效目录：${directory}` }] };
        }
        const files = fs.readdirSync(directory).filter((name) => name.endsWith('.mp3')).sort();
        const imports = files
          .map((name, index) => `import __typing${index} from './assets/audio/typing/${name}?url';`)
          .join('\n');
        const entries = files
          .map((name, index) => `  './assets/audio/typing/${name}': __typing${index},`)
          .join('\n');
        const expanded = source.replace(
          glob,
          `const TYPING_SOUND_URLS: Record<string, string> = {\n${entries}\n};\n`,
        );
        return {
          contents: `${imports}\n${expanded}`,
          loader: 'ts',
          resolveDir: path.dirname(args.path),
        };
      });
    },
  };
}
