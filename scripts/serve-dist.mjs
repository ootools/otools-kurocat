/**
 * 把 dist/ 当静态站点跑起来（本地试 dist/ 用；不进插件分发）。
 *
 * 用法：
 *   node scripts/serve-dist.mjs [端口]                 普通静态预览
 *   node scripts/serve-dist.mjs [端口] --mock-host     额外模拟 OTools 宿主文件桥
 *
 * --mock-host 会：
 *   - 往 index.html 注入 /__mock/host.js，定义 window.otools（dialog / readHostFile / writeHostFile /
 *     invokeNativePlugin / listenNative）
 *   - 提供 /__mock/write|read|pick|invoke 四个接口，真实读写 <repo>/_shots/mock-host/
 * 这样就能在没有 OTools 的情况下端到端验证「导出/保存」到底有没有真的写文件。
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(repoRoot, 'dist');
const args = process.argv.slice(2);
const mockHost = args.includes('--mock-host');
const port = Number(args.find((item) => /^\d+$/.test(item)) || 6483);
const mockDir = path.join(repoRoot, '_shots', 'mock-host');

if (!fs.existsSync(path.join(dist, 'index.html'))) {
  console.error('dist/index.html 不存在，先跑 node scripts/build-web.mjs');
  process.exit(1);
}

if (mockHost) fs.mkdirSync(mockDir, { recursive: true });

const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

/* ── 模拟宿主：注入的 JS ─────────────────────────────────────────── */
const HOST_JS = `(function () {
  function post(url, body) {
    return fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) })
      .then(function (r) { return r.json(); });
  }
  function norm(p) { return p && typeof p === 'object' ? (p.path || '') : String(p || ''); }

  window.__MOCK_HOST__ = true;
  window.otools = {
    dialog: {
      open: function (opts) {
        var mode = opts && opts.directory ? 'folder' : 'open';
        return post('/__mock/pick', { mode: mode, filters: opts && opts.filters }).then(function (r) { return r.path; });
      },
      save: function (opts) {
        return post('/__mock/pick', { mode: 'save', defaultPath: opts && opts.defaultPath }).then(function (r) { return r.path; });
      }
    },
    readHostFile: function (p) { return post('/__mock/read', { path: norm(p) }); },
    writeHostFile: function (arg) { return post('/__mock/write', { path: norm(arg), dataBase64: arg && arg.dataBase64 }); },
    invokeNativePlugin: function (uuid, method, payload) {
      return post('/__mock/invoke', { method: method, payload: payload }).then(function (r) {
        if (r && r.ok === false) throw new Error(r.error || 'mock 原生调用失败');
        return r;
      });
    },
    invokeNative: function (method, payload) { return window.otools.invokeNativePlugin('mock', method, payload); },
    listenNative: function () { return Promise.resolve(function () {}); }
  };
})();`;

/* ── 假设备：让导出/备份流程能端到端跑通 ─────────────────────────── */
const MOCK_UDID = '00008120-MOCK0000000001';
const MOCK_DEVICE = {
  udid: MOCK_UDID,
  name: 'iPhone 15 Pro (mock)',
  model: 'iPhone16,1',
  productType: 'iPhone16,1',
  iosVersion: '18.2',
  buildVersion: '22C152',
  serialNumber: 'MOCK00000001',
  uniqueDeviceId: MOCK_UDID,
  deviceClass: 'iPhone',
  hardwareModel: 'D84AP',
  cpuArchitecture: 'arm64e',
  activationState: 'Activated',
  regionInfo: 'CH/A',
  modelNumber: 'MU2Q3CH/A',
  batteryLevel: 76,
  batteryCharging: false,
  jailbroken: false,
  connection: { type: 'usb' },
  paired: true,
  mock: true,
};

const MOCK_APPS = [
  ['com.apple.MobileSMS', '信息', '9.4', 188000000, 'System'],
  ['com.apple.mobilemail', '邮件', '9.4', 240000000, 'System'],
  ['com.apple.Maps', '地图', '9.4', 302000000, 'System'],
  ['com.apple.music', '音乐', '9.4', 356000000, 'System'],
  ['com.tencent.xinWeChat', 'WeChat', '8.0.58', 812000000, 'User'],
  ['com.tencent.mqq', 'QQ', '9.1.20', 640000000, 'User'],
  ['com.ss.iphone.ugc.Aweme', '抖音', '32.6.0', 980000000, 'User'],
  ['com.xingin.discover', '小红书', '8.7.0', 520000000, 'User'],
];

function mockGallery() {
  const albums = [{ name: '100APPLE', count: 6 }, { name: 'Screenshots', count: 3 }];
  const items = [];
  let index = 0;
  for (const album of albums) {
    for (let i = 0; i < album.count; i += 1) {
      items.push({
        name: `IMG_${1000 + index}.JPG`,
        path: `/DCIM/${album.name}/IMG_${1000 + index}.JPG`,
        album: album.name,
        size: 1800000 + index * 120000,
        modified: `2026-10-${String(20 - i).padStart(2, '0')} 12:0${i}:00`,
        isVideo: false,
        kind: 'image',
      });
      index += 1;
    }
  }
  return { albums, items, count: items.length };
}

/* 假截图：现场造一张 64x48 渐变 PNG（真图片，浏览器能渲染） */
function mockScreenshot() {
  const W = 64;
  const H = 48;
  const raw = Buffer.alloc((W * 3 + 1) * H);
  let o = 0;
  for (let y = 0; y < H; y += 1) {
    raw[o++] = 0;
    for (let x = 0; x < W; x += 1) {
      raw[o++] = (x * 255 / W) | 0;
      raw[o++] = (y * 255 / H) | 0;
      raw[o++] = 140;
    }
  }
  const crcTable = [];
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc = (buf) => {
    let c = 0xFFFFFFFF;
    for (const x of buf) c = crcTable[(c ^ x) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const t = Buffer.from(type, 'ascii');
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(Buffer.concat([t, data])));
    return Buffer.concat([len, t, data, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0);
  ihdr.writeUInt32BE(H, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function sendJson(res, code, body) {
  const data = JSON.stringify(body);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        resolve({});
      }
    });
  });
}

async function handleMock(req, res, url) {
  const route = url.pathname;

  if (route === '/__mock/host.js') {
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
    res.end(HOST_JS);
    return true;
  }

  if (route === '/__mock/pick') {
    const body = await readBody(req);
    if (body.mode === 'folder') {
      sendJson(res, 200, { path: mockDir });
      return true;
    }
    if (body.mode === 'save') {
      const name = String(body.defaultPath || 'download.bin').replace(/[\\/:*?"<>|]/g, '_');
      sendJson(res, 200, { path: path.join(mockDir, name) });
      return true;
    }
    // 选文件：返回 mock 目录里第一个文件，没有就造一个
    let files = [];
    try { files = fs.readdirSync(mockDir).filter((n) => fs.statSync(path.join(mockDir, n)).isFile()); } catch {}
    if (!files.length) {
      fs.writeFileSync(path.join(mockDir, 'sample.txt'), 'mock file');
      files = ['sample.txt'];
    }
    sendJson(res, 200, { path: path.join(mockDir, files[0]) });
    return true;
  }

  if (route === '/__mock/write') {
    const body = await readBody(req);
    const target = String(body.path || '');
    if (!target) return sendJson(res, 400, { error: '缺少 path' }), true;
    const dir = path.dirname(target);
    fs.mkdirSync(dir, { recursive: true });
    const bytes = Buffer.from(String(body.dataBase64 || ''), 'base64');
    fs.writeFileSync(target, bytes);
    console.log(`[mock] write ${target} (${bytes.length} bytes)`);
    sendJson(res, 200, { ok: true, bytes: bytes.length });
    return true;
  }

  if (route === '/__mock/read') {
    const body = await readBody(req);
    const target = String(body.path || '');
    if (!fs.existsSync(target)) return sendJson(res, 404, { error: '文件不存在: ' + target }), true;
    const bytes = fs.readFileSync(target);
    sendJson(res, 200, {
      path: target,
      name: path.basename(target),
      size: bytes.length,
      dataBase64: bytes.toString('base64'),
    });
    return true;
  }

  if (route === '/__mock/invoke') {
    const body = await readBody(req);
    const method = body.method;
    if (method === 'list_devices') return sendJson(res, 200, { ok: true, data: { devices: [MOCK_DEVICE] } }), true;
    if (method === 'device_info') {
      return sendJson(res, 200, {
        ok: true,
        data: {
          raw: { DeviceName: MOCK_DEVICE.name, ProductType: MOCK_DEVICE.productType, ProductVersion: MOCK_DEVICE.iosVersion, BuildVersion: MOCK_DEVICE.buildVersion, SerialNumber: MOCK_DEVICE.serialNumber, UniqueDeviceID: MOCK_UDID, HardwareModel: MOCK_DEVICE.hardwareModel, CPUArchitecture: 'arm64e', RegionInfo: 'CH/A', ModelNumber: 'MU2Q3CH/A', ActivationState: 'Activated', HardwarePlatform: 't8101' },
          summary: MOCK_DEVICE,
          disk: { total: 137438953472, free: 24051816857, used: 113387136615, gallery: 6794772480, blockSize: 4096, model: 'iPhone16,1' },
          battery: { base: { level: 76, charging: false }, diagnostics: { CycleCount: 214, DesignCapacity: 3360, NominalChargeCapacity: 3130, Temperature: 2931, Voltage: 4012, BatteryHealth: 93 } },
        },
      }), true;
    }
    if (method === 'battery_info') {
      return sendJson(res, 200, { ok: true, data: { base: { level: 76, charging: false }, diagnostics: { CycleCount: 214, DesignCapacity: 3360, NominalChargeCapacity: 3130, BatteryHealth: 93, Temperature: 2931, Voltage: 4012 } } }), true;
    }
    if (method === 'list_apps') {
      return sendJson(res, 200, {
        ok: true,
        data: {
          apps: MOCK_APPS.map(([bundleId, name, version, size, type]) => ({ bundleId, name, version, size, type })),
          count: MOCK_APPS.length,
        },
      }), true;
    }
    if (method === 'gallery_list') return sendJson(res, 200, { ok: true, data: mockGallery() }), true;
    if (method === 'list_dir') {
      const dir = String(body.payload?.path || '/');
      const table = {
        '/': [
          { name: 'DCIM', isDir: true },
          { name: 'Downloads', isDir: true },
          { name: 'Books', isDir: true },
        ],
        '/Downloads': [
          { name: 'mock-notes.txt', isDir: false, size: 42, type: 'text' },
          { name: 'demo.ipa', isDir: false, size: 24680000, type: 'package' },
        ],
        '/DCIM': [
          { name: '100APPLE', isDir: true },
          { name: 'Screenshots', isDir: true },
        ],
      };
      const entries = (table[dir] || []).map((item) => ({
        path: dir === '/' ? '/' + item.name : dir + '/' + item.name,
        size: item.size || 0,
        modified: '2026-10-20 12:00:00',
        type: item.isDir ? 'dir' : item.type,
        ...item,
      }));
      return sendJson(res, 200, { ok: true, data: { path: dir, entries } }), true;
    }
    if (method === 'read_file') {
      const text = 'mock file content for ' + (body.payload?.path || '');
      const b64 = Buffer.from(text, 'utf8').toString('base64');
      return sendJson(res, 200, { ok: true, data: { path: body.payload?.path, size: text.length, truncated: false, dataBase64: b64 } }), true;
    }
    if (method === 'gallery_export') {
      // 真的往目标目录写文件：用来验证「导出」不是假成功
      const dest = String(body.payload?.destDir || '');
      if (!dest) return sendJson(res, 200, { ok: false, error: '缺少 destDir' }), true;
      const limit = Number(body.payload?.limit || 0);
      const album = body.payload?.album || 'all';
      const gallery = mockGallery();
      let exported = 0;
      let bytes = 0;
      for (const item of gallery.items) {
        if (limit > 0 && exported >= limit) break;
        if (album !== 'all' && item.album !== album) continue;
        const dir = path.join(dest, item.album);
        fs.mkdirSync(dir, { recursive: true });
        const payload = Buffer.alloc(Math.min(item.size, 64 * 1024), 7);
        fs.writeFileSync(path.join(dir, item.name), payload);
        exported += 1;
        bytes += payload.length;
      }
      console.log(`[mock] gallery_export → ${dest} (${exported} files)`);
      return sendJson(res, 200, { ok: true, data: { exported, failed: 0, bytes, dest } }), true;
    }
    if (method === 'export_file') {
      const dest = String(body.payload?.destPath || '');
      if (!dest) return sendJson(res, 200, { ok: false, error: '缺少 destPath' }), true;
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const payload = Buffer.from('mock export from ' + (body.payload?.path || 'device'), 'utf8');
      fs.writeFileSync(dest, payload);
      console.log(`[mock] export_file → ${dest} (${payload.length} bytes)`);
      return sendJson(res, 200, { ok: true, data: { dest, bytes: payload.length } }), true;
    }
    if (method === 'screenshot') {
      const png = mockScreenshot();
      return sendJson(res, 200, { ok: true, data: { dataBase64: png.toString('base64'), bytes: png.length } }), true;
    }
    if (method === 'restore_probe') {
      return sendJson(res, 200, {
        ok: true,
        data: { mode: 'normal', udid: MOCK_UDID, ecid: 429496729501, productType: 'iPhone16,1' },
      }), true;
    }
    if (method === 'restore_firmware_list') {
      return sendJson(res, 200, {
        ok: true,
        data: {
          productType: 'iPhone16,1',
          count: 2,
          firmwares: [
            { version: '26.1', buildId: '23B77', url: 'https://example.com/fw-signed.ipsw', size: 8800000000, signed: true, releaseDate: '2026-10-01' },
            { version: '18.2', buildId: '22C152', url: 'https://example.com/fw-old.ipsw', size: 8400000000, signed: false, releaseDate: '2025-01-01' },
          ],
        },
      }), true;
    }
    if (method === 'restore_ipsw_info') {
      return sendJson(res, 200, {
        ok: true,
        data: {
          path: body.payload?.ipswPath || 'mock.ipsw',
          fileSize: 8800000000,
          productVersion: '26.1',
          productBuildVersion: '23B77',
          supportedProductTypes: ['iPhone16,1'],
          identities: [{ index: 0, deviceClass: 'D84AP', variant: 'Customer Erase Install (IPSW)', restoreBehavior: 'Erase', boardId: '0x0c', chipId: '0x8145', systemImage: '058-12345-078.dmg' }],
        },
      }), true;
    }
    if (method === 'restore_start') {
      return sendJson(res, 200, { ok: true, data: { started: true } }), true;
    }
    if (method === 'restore_cancel') {
      return sendJson(res, 200, { ok: true, data: { cancelled: true } }), true;
    }
    if (method === 'backup_list') {
      return sendJson(res, 200, {
        ok: true,
        data: {
          backups: [
            {
              udid: MOCK_UDID,
              deviceName: 'iPhone 15 Pro (mock)',
              displayName: 'xito 的 iPhone',
              date: '2026-10-20T09:30:00Z',
              productVersion: '18.2',
              buildVersion: '22C152',
              isEncrypted: false,
              wasPasscodeSet: true,
              sizeBytes: 4400000000,
              path: path.join(mockDir, MOCK_UDID),
            },
          ],
        },
      }), true;
    }
    if (method === 'backup_start') {
      return sendJson(res, 200, { ok: true, data: { started: true, dest: body.payload?.destPath || body.payload?.destDir } }), true;
    }
    if (method === 'backup_stop') {
      return sendJson(res, 200, { ok: true, data: { stopped: true } }), true;
    }
    if (method === 'backup_restore') {
      return sendJson(res, 200, { ok: true, data: { started: true } }), true;
    }
    if (method === 'env_temp_dir') {
      return sendJson(res, 200, {
        ok: true,
        data: { dir: os.tmpdir(), separator: path.sep },
      }), true;
    }
    if (method === 'env_install_plan') {
      const kind = body.payload?.kind || 'apple';
      const mk = (id, source) => ({
        program: 'winget',
        args: ['install', '--id', id, '--source', source, '--accept-source-agreements', '--accept-package-agreements', '--disable-interactivity'],
      });
      const commands = kind === 'bonjour'
        ? [mk('Apple.Bonjour', 'winget')]
        : kind === 'itunes'
          ? [mk('Apple.iTunes', 'winget'), mk('9NP83LWLPZ9K', 'msstore')]
          : [mk('Apple.AppleMobileDeviceSupport', 'winget'), mk('Apple.AppleApplicationSupport.x64', 'winget'), mk('Apple.iTunes', 'winget'), mk('9NP83LWLPZ9K', 'msstore')];
      return sendJson(res, 200, { ok: true, data: { kind, winget: 'C:////...////winget.exe', commands } }), true;
    }
    if (method === 'env_fix') {
      const action = body.payload?.action || 'repair_all';
      if (String(action).indexOf('install') === 0) {
        return sendJson(res, 200, { ok: true, data: { action, started: true, streaming: false, message: 'mock：已开始安装（模拟）' } }), true;
      }
      return sendJson(res, 200, { ok: true, data: { action, started: true, elevated: false, usbmuxd: true, message: 'mock：修复完成' } }), true;
    }
    if (method === 'env_check') {
      return sendJson(res, 200, {
        ok: true,
        data: {
          platform: process.platform,
          admin: false,
          canInstall: true,
          summary: { ok: 5, warn: 1, fail: 0, total: 6 },
          checks: [
            { id: 'platform', status: 'ok', detail: 'mock host' },
            { id: 'usbmuxd', status: 'ok', detail: '127.0.0.1:27015 可连接（mock）' },
            { id: 'amds', status: 'ok', detail: 'Apple Mobile Device Service：Running（mock）' },
            { id: 'driver', status: 'ok', detail: 'Apple 移动设备 USB 驱动已安装（mock）' },
            { id: 'pairing', status: 'ok', detail: 'C:\\\\ProgramData\\\\Apple\\\\Lockdown 已存在（mock）' },
            { id: 'admin', status: 'warn', detail: '非管理员运行（mock）' },
          ],
        },
      }), true;
    }
    return sendJson(res, 200, { ok: false, error: `mock 未实现：${method}` }), true;
  }

  return false;
}

http
  .createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);

    if (mockHost && url.pathname.startsWith('/__mock/')) {
      const handled = await handleMock(req, res, url);
      if (handled) return;
    }

    const rel = decodeURIComponent(url.pathname).replace(/^\/+/, '') || 'index.html';
    const file = path.join(dist, rel);
    if (!file.startsWith(dist) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404).end('not found');
      return;
    }

    const ext = path.extname(file).toLowerCase();
    // 注入模拟宿主（必须在业务脚本之前）
    if (mockHost && ext === '.html') {
      const html = fs.readFileSync(file, 'utf8').replace('<head>', '<head>\n<script src="/__mock/host.js"></script>');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    res.writeHead(200, {
      'content-type': types[ext] || 'application/octet-stream',
      // 需要 SharedArrayBuffer 的实验性路径时可以用这个头（默认关掉）
      // 'cross-origin-opener-policy': 'same-origin',
      // 'cross-origin-embedder-policy': 'require-corp',
    });
    fs.createReadStream(file).pipe(res);
  })
  .listen(port, '127.0.0.1', () => {
    console.log(`http://127.0.0.1:${port}/  （Ctrl+C 结束）`);
    if (mockHost) console.log(`模拟宿主已启用：文件读写落在 ${mockDir}`);
    console.log('参数：?theme=dark|light · ?route= · ?tab= · ?tool= · ?lang= · ?native=1 · ?demo=0');
  });
