// 修造车间 · 照片对照工位 —— 本地零依赖 HTTP 服务
// 启动：node server.js  （默认端口 8080，可用 PORT 覆盖；数据目录可用 WC_DATA_DIR 覆盖）
import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { existsSync, createReadStream } from 'node:fs';
import { join, normalize, resolve, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store, ApiError } from './lib/store.js';

const ROOT = join(fileURLToPath(import.meta.url), '..');
const PUBLIC_DIR = join(ROOT, 'public');
const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
const LOG_REQUESTS = process.env.LOG_REQUESTS === '1';

const store = new Store();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'Content-Security-Policy': [
    "default-src 'self'",
    "img-src 'self' blob: data:",
    // 本地工位工具：应用本身无 eval/内联脚本；'unsafe-eval' 仅为兼容无缓存 Chrome 自动化驱动
    // （Playwright/Puppeteer 的 evaluate/waitForFunction 以函数源码注入方式执行）。
    "script-src 'self' 'unsafe-eval'",
    "style-src 'self' 'unsafe-inline'",
    "connect-src 'self'",
    "worker-src 'none'",
    "frame-ancestors 'none'",
  ].join('; '),
};

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    ...SECURITY_HEADERS,
    ...extraHeaders,
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolvePromise, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 4 * 1024 * 1024) {
        reject(new ApiError(413, 'BODY_TOO_LARGE', '请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolvePromise({});
      try { resolvePromise(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new ApiError(400, 'BAD_JSON', '请求体不是合法 JSON')); }
    });
    req.on('error', reject);
  });
}

async function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/') rel = '/index.html';
  // 防路径穿越：归一化后必须仍在 PUBLIC_DIR 内
  const filePath = normalize(join(PUBLIC_DIR, rel));
  if (!filePath.startsWith(PUBLIC_DIR + '/') && filePath !== PUBLIC_DIR) {
    return sendJson(res, 403, { error: 'FORBIDDEN', message: '非法路径' });
  }
  if (!existsSync(filePath) || !(await stat(filePath)).isFile()) {
    return sendJson(res, 404, { error: 'NOT_FOUND', message: `资源不存在：${pathname}` });
  }
  const ext = extname(filePath).toLowerCase();
  const headers = {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    ...SECURITY_HEADERS,
    'Cache-Control': ext === '.html' ? 'no-cache' : 'no-cache',
  };
  res.writeHead(200, headers);
  createReadStream(filePath).pipe(res);
}

const MEDIA_NAME_RE = /^[a-f0-9]{64}\.(jpg|png)$/;
const THUMB_NAME_RE = /^[a-f0-9]{64}\.jpg$/;

async function serveMedia(req, res, pathname) {
  const m = pathname.match(/^\/media\/(blob|thumb)\/([^/]+)$/);
  if (!m) return sendJson(res, 404, { error: 'NOT_FOUND' });
  const [, kind, name] = m;
  const ok = kind === 'blob' ? MEDIA_NAME_RE.test(name) : THUMB_NAME_RE.test(name);
  if (!ok) return sendJson(res, 400, { error: 'BAD_MEDIA_NAME', message: '图像文件名非法' });
  const dir = kind === 'blob' ? store.blobDir : store.thumbDir;
  const filePath = join(dir, name);
  if (!existsSync(filePath)) return sendJson(res, 404, { error: 'ASSET_FILE_MISSING', message: name });
  const ext = extname(name).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'image/jpeg',
    'Content-Length': (await stat(filePath)).size,
    'Cache-Control': 'public, max-age=31536000, immutable',
    ...SECURITY_HEADERS,
  });
  createReadStream(filePath).pipe(res);
}

// ---------- API 路由 ----------
async function handleApi(req, res, url) {
  const { pathname } = url;
  const method = req.method;

  if (pathname === '/api/health' && method === 'GET') {
    return sendJson(res, 200, { ok: true, time: new Date().toISOString() });
  }
  if (pathname === '/api/bootstrap' && method === 'GET') {
    return sendJson(res, 200, store.bootstrap());
  }
  if (pathname === '/api/orders' && method === 'GET') {
    const orders = store.listOrders({ q: url.searchParams.get('q') || '', chip: url.searchParams.get('chip') || 'all' });
    return sendJson(res, 200, { orders });
  }
  let mm = pathname.match(/^\/api\/orders\/([^/]+)$/);
  if (mm && method === 'GET') {
    return sendJson(res, 200, store.orderDetail(decodeURIComponent(mm[1])));
  }
  mm = pathname.match(/^\/api\/orders\/([^/]+)\/accept$/);
  if (mm && method === 'POST') {
    const body = await readBody(req);
    const r = store.accept(decodeURIComponent(mm[1]), body.stationId, body.channel || 'pointer');
    return sendJson(res, r.duplicated ? 200 : 201, r);
  }
  mm = pathname.match(/^\/api\/orders\/([^/]+)\/recapture$/);
  if (mm && method === 'POST') {
    const body = await readBody(req);
    const r = store.recapture(decodeURIComponent(mm[1]), body.slot, body.stationId, body.orientation);
    return sendJson(res, 201, r);
  }
  mm = pathname.match(/^\/api\/orders\/([^/]+)\/arrivals$/);
  if (mm && method === 'POST') {
    const body = await readBody(req);
    const r = store.lateArrival(decodeURIComponent(mm[1]), body.slot, body.fromStationId);
    return sendJson(res, 201, r);
  }
  mm = pathname.match(/^\/api\/orders\/([^/]+)\/adopt$/);
  if (mm && method === 'POST') {
    const body = await readBody(req);
    const r = store.adopt(decodeURIComponent(mm[1]), body.assetId, body.stationId);
    return sendJson(res, 200, r);
  }
  if (pathname === '/api/gaps' && method === 'POST') {
    const body = await readBody(req);
    const g = store.addGap(body.orderId, body.missingSlots, body.stationId, body.note);
    return sendJson(res, 201, { gap: g });
  }
  if (pathname === '/api/sheets' && method === 'GET') {
    return sendJson(res, 200, { sheets: store.listSheets() });
  }
  if (pathname === '/api/sheets' && method === 'POST') {
    const body = await readBody(req);
    const r = store.signSheet(body);
    return sendJson(res, r.duplicated ? 200 : 201, r);
  }
  mm = pathname.match(/^\/api\/sheets\/([^/]+)$/);
  if (mm && method === 'GET') {
    return sendJson(res, 200, { sheet: store.sheetDetail(decodeURIComponent(mm[1])) });
  }
  if (pathname === '/api/admin/reset' && method === 'POST') {
    const state = store.reset();
    return sendJson(res, 200, { ok: true, state });
  }
  return sendJson(res, 404, { error: 'API_NOT_FOUND', message: `${method} ${pathname}` });
}

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  const url = new URL(req.url, 'http://local');
  try {
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
    } else if (url.pathname.startsWith('/media/')) {
      await serveMedia(req, res, url.pathname);
    } else {
      await serveStatic(req, res, url.pathname);
    }
  } catch (e) {
    if (e instanceof ApiError) {
      if (!res.headersSent) sendJson(res, e.status, { error: e.code, message: e.message, ...e.extra });
    } else {
      console.error('[server error]', e);
      if (!res.headersSent) sendJson(res, 500, { error: 'INTERNAL', message: String(e?.message || e) });
    }
  } finally {
    if (LOG_REQUESTS) {
      console.log(`${req.method} ${url.pathname} -> ${res.statusCode} ${Date.now() - started}ms`);
    }
  }
});

server.listen(PORT, HOST, () => {
  console.log('');
  console.log('  修造车间 · 照片对照工位 已启动');
  console.log(`  本地地址:   http://localhost:${PORT}/`);
  console.log(`  局域网地址: http://${HOST === '0.0.0.0' ? '<本机IP>' : HOST}:${PORT}/`);
  console.log(`  数据目录:   ${store.dataDir}`);
  console.log(`  样例工单:   ${store.bootstrap().counts.orders} 件 / 图像 ${store.bootstrap().counts.assets} 张`);
  console.log('');
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error(`端口 ${PORT} 已被占用，请用 PORT=xxxx node server.js 指定其他端口`);
  } else {
    console.error(e);
  }
  process.exit(1);
});
