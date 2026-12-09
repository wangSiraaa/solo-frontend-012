// 端到端验收：API 不变量 + 无缓存平板 Chrome（Playwright）实测性能/方向/内存/迟到数据。
// 用法：node tools/verify.mjs            （完整，含浏览器）
//       VERIFY_BROWSER=0 node tools/verify.mjs   （仅 Node API/资源检查）
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, cpSync, existsSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { parseExifOrientation } from '../lib/imagery.js';

const require = createRequire(import.meta.url);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.WC_VERIFY_PORT || 8091);
const BASE = `http://127.0.0.1:${PORT}`;
const DATA = '/tmp/wc-verify-data';
const SHOT_DIR = '/tmp/wc-shots';
const RUN_BROWSER = process.env.VERIFY_BROWSER !== '0';

const report = { startedAt: new Date().toISOString(), checks: [], metrics: {}, browser: null, ok: true };
function check(name, cond, detail) {
  report.checks.push({ name, pass: !!cond, detail: detail ?? null });
  if (cond) console.log(`  ✓ ${name}`);
  else { report.ok = false; console.error(`  ✗ ${name}`, detail ?? ''); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(p, opts = {}) {
  const res = await fetch(BASE + p, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  let d = null;
  try { d = await res.json(); } catch { /* */ }
  return { status: res.status, d, headers: res.headers };
}

function waitForServer(logs) {
  const deadline = Date.now() + 20000;
  return new Promise((resolve, reject) => {
    const tick = async () => {
      try {
        const r = await fetch(BASE + '/api/health');
        if (r.ok) return resolve();
      } catch { /* */ }
      if (Date.now() > deadline) return reject(new Error('server 启动超时\n' + logs.join('\n')));
      setTimeout(tick, 200);
    };
    tick();
  });
}

// ---------------- 启动隔离服务器 ----------------
rmSync(DATA, { recursive: true, force: true });
mkdirSync(DATA, { recursive: true });
cpSync(join(ROOT, 'data', 'catalog.json'), join(DATA, 'catalog.json'));
cpSync(join(ROOT, 'data', 'media'), join(DATA, 'media'), { recursive: true });
rmSync(SHOT_DIR, { recursive: true, force: true });
mkdirSync(SHOT_DIR, { recursive: true });

const serverLogs = [];
const server = spawn(process.execPath, [join(ROOT, 'server.js')], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT), WC_DATA_DIR: DATA, LOG_REQUESTS: '0' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
server.stdout.on('data', (b) => serverLogs.push(b.toString().trimEnd()));
server.stderr.on('data', (b) => serverLogs.push(b.toString().trimEnd()));
process.on('exit', () => server.kill('SIGKILL'));

try {
  await waitForServer(serverLogs);
  console.log('\n== A. 静态体积 / 样例资产 ==');
  const appJs = readFileSync(join(ROOT, 'public', 'app.js'));
  const css = readFileSync(join(ROOT, 'public', 'styles.css'));
  const html = readFileSync(join(ROOT, 'public', 'index.html'));
  const kib = (b) => (b.length / 1024).toFixed(1);
  const gzKib = (b) => (zlib.gzipSync(b).length / 1024).toFixed(1);
  report.metrics.shellBytes = { appJs: appJs.length, stylesCss: css.length, indexHtml: html.length };
  console.log(`  app.js ${kib(appJs)} KiB (gzip ${gzKib(appJs)}) · styles.css ${kib(css)} KiB · index.html ${kib(html)} KiB`);
  check('脚本响应 app.js ≤ 144 KiB（未压缩）', appJs.length <= 144 * 1024, { bytes: appJs.length });
  check('全部前端外壳(JS+CSS+HTML) ≤ 144 KiB', appJs.length + css.length + html.length <= 144 * 1024,
    { total: appJs.length + css.length + html.length });

  const catalog = JSON.parse(readFileSync(join(DATA, 'catalog.json'), 'utf8'));
  check('样例 120 件', catalog.parts.length === 120);
  check('样例照片 359 张（120×3−1）', catalog.assets.length === 359, { n: catalog.assets.length });
  const pair = catalog.special.sameNamePair;
  const p14 = catalog.parts.find((p) => p.orderId === pair.orderIds[0]);
  const p15 = catalog.parts.find((p) => p.orderId === pair.orderIds[1]);
  check('两件同名相邻零件存在且名称完全相同', p14.name === p15.name && p14.seq === 14 && p15.seq === 15 && p14.name === '耐油密封垫片',
    { a: p14.name, b: p15.name });
  check('同名对图号/库位/身份不同', p14.code !== p15.code && p14.location !== p15.location && p14.partId !== p15.partId);
  const missOrder = catalog.special.missingDetailOrder;
  const missAssets = catalog.assets.filter((a) => a.orderId === missOrder);
  check('恰有一件合法缺少细部照（仅 front/recheck）', missOrder.endsWith('-077') &&
    missAssets.length === 2 && !missAssets.some((a) => a.slot === 'detail'), { missOrder });
  const narrow = catalog.parts.filter((p) => p.narrow);
  check('含窄长件（极端宽高比读者场景）', narrow.length >= 7, { n: narrow.length, seqs: narrow.map((p) => p.seq) });

  // 全部 JPEG 的 EXIF 回读与目录元数据一致
  let exifMismatch = 0, orientedOnDisk = 0;
  for (const a of catalog.assets) {
    if (a.ext !== 'jpg') continue;
    const buf = readFileSync(join(DATA, 'media', 'blob', `${a.sha256}.jpg`));
    const back = parseExifOrientation(buf) ?? 1;
    if (back !== a.exifOrientation) exifMismatch++;
    if (a.exifOrientation !== 1) orientedOnDisk++;
  }
  check('359 张文件 EXIF Orientation 与目录一致', exifMismatch === 0, { exifMismatch });
  check('带拍摄方向信息(3/6/8)照片 ≥ 30 张', orientedOnDisk >= 30, { orientedOnDisk });
  const oriKinds = [...new Set(catalog.assets.filter((a) => a.exifOrientation !== 1).map((a) => a.exifOrientation))].sort();
  check('方向覆盖 3 / 6 / 8 三种', oriKinds.includes(3) && oriKinds.includes(6) && oriKinds.includes(8), { oriKinds });

  console.log('\n== B. API 领域不变量 ==');
  await api('/api/admin/reset', { method: 'POST' });
  const orders = (await api('/api/orders')).d.orders;
  const pairA = orders.find((o) => o.orderId.endsWith('-014'));
  const pairB = orders.find((o) => o.orderId.endsWith('-015'));
  const missing = orders.find((o) => o.missingSlots.includes('detail'));

  let r = await api(`/api/orders/${pairA.orderId}/accept`, { method: 'POST', body: { stationId: 'ST-WS-01', channel: 'keyboard' } });
  check('接单创建 ACC 记录', r.status === 201 && /^ACC-\d{4}$/.test(r.d.acceptance.acceptanceId));
  r = await api('/api/sheets', { method: 'POST', body: { orderId: pairA.orderId, stationId: 'ST-WS-02', channel: 'touch', idempotencyKey: 'verify-k1' } });
  check('完整件可签发对照单', r.status === 201, r.d?.message);
  const sheetA = r.d.sheet;
  check('对照单绑定接单确认的零件（#014 A，非相邻 B）', sheetA.partId === pairA.partId && sheetA.partCode === pairA.code,
    { sheetPart: sheetA.partId, expected: pairA.partId });
  const detA = (await api(`/api/orders/${pairA.orderId}`)).d;
  check('单上三张图像身份与该单 current 指针逐一一致',
    sheetA.images.every((im) => detA.slots[im.slot].current.assetId === im.assetId));
  r = await api('/api/sheets', { method: 'POST', body: { orderId: pairA.orderId, channel: 'keyboard', idempotencyKey: 'verify-k1' } });
  check('同键/同图像集重复确认返回同一笔单', r.d.duplicated === true && r.d.sheet.sheetId === sheetA.sheetId);
  const detB = (await api(`/api/orders/${pairB.orderId}`)).d;
  r = await api('/api/sheets', { method: 'POST', body: { orderId: pairA.orderId, slots: { front: detB.slots.front.current.assetId } } });
  check('服务端拒绝跨零件图像引用（409 CROSS_PART_IMAGE）', r.status === 409 && r.d.error === 'CROSS_PART_IMAGE', { status: r.status, code: r.d?.error });

  await api(`/api/orders/${missing.orderId}/accept`, { method: 'POST', body: { stationId: 'ST-WS-01' } });
  r = await api('/api/sheets', { method: 'POST', body: { orderId: missing.orderId } });
  check('缺细部照件签发被拦截 422 MISSING_PHOTOS', r.status === 422 && r.d.error === 'MISSING_PHOTOS' && r.d.missingSlots.includes('detail'));
  const missSheets = (await api('/api/sheets')).d.sheets.filter((s) => s.orderId === missing.orderId);
  check('缺照件不产生任何对照单', missSheets.length === 0);
  r = await api('/api/gaps', { method: 'POST', body: { orderId: missing.orderId, missingSlots: ['detail'], stationId: 'ST-WS-01' } });
  check('缺照可登记 GAP 且不阻塞别件', r.status === 201 && /^GAP-\d{4}$/.test(r.d.gap.gapId));

  const o3 = 'WO-20261209-003';
  const d3 = (await api(`/api/orders/${o3}`)).d;
  const cur03 = d3.slots.front.current.assetId;
  check('#003 正面为 EXIF 6 方向照片', d3.slots.front.current.exifOrientation === 6);
  r = await api(`/api/orders/${o3}/arrivals`, { method: 'POST', body: { slot: 'front', fromStationId: 'ST-WS-OLD' } });
  const lateId = r.d.asset.assetId;
  const d3b = (await api(`/api/orders/${o3}`)).d;
  check('旧工位晚到图标记 late 且不改变 current', r.d.asset.lifecycle === 'late' && d3b.slots.front.current.assetId === cur03);
  r = await api(`/api/orders/${o3}/adopt`, { method: 'POST', body: { assetId: lateId, stationId: 'ST-WS-03' } });
  check('新工位显式采用晚到图后才成为 current', r.d.detail.slots.front.current.assetId === lateId);

  const o5 = 'WO-20261209-005';
  await api(`/api/orders/${o5}/accept`, { method: 'POST', body: { stationId: 'ST-WS-01' } });
  const oldDetail = (await api(`/api/orders/${o5}`)).d.slots.detail.current.assetId;
  r = await api(`/api/orders/${o5}/recapture`, { method: 'POST', body: { slot: 'detail', stationId: 'ST-WS-03' } });
  const newDetail = r.d.asset.assetId;
  check('补拍产生新图像身份且旧版标记 superseded', newDetail !== oldDetail &&
    r.d.detail.slots.detail.versions.find((v) => v.assetId === oldDetail).lifecycle === 'superseded');
  r = await api('/api/sheets', { method: 'POST', body: { orderId: o5, channel: 'pointer' } });
  const s1 = r.d.sheet;
  r = await api(`/api/orders/${o5}/recapture`, { method: 'POST', body: { slot: 'front', stationId: 'ST-WS-03', orientation: 8 } });
  const newFront = r.d.asset.assetId;
  r = await api('/api/sheets', { method: 'POST', body: { orderId: o5, channel: 'touch' } });
  const s2 = r.d.sheet;
  check('补拍后新单可追踪（rev2 指向 rev1/root）', s2.revision === 2 && s2.revisionOf === s1.sheetId && s2.rootId === s1.sheetId);
  check('新单锁定补拍后的图像身份（含 ORI8）',
    s2.images.find((i) => i.slot === 'detail').assetId === newDetail &&
    s2.images.find((i) => i.slot === 'front').assetId === newFront &&
    s2.images.find((i) => i.slot === 'front').exifOrientation === 8);
  const oldImg = s1.images.find((i) => i.slot === 'detail');
  const oldBytes = Buffer.from(await (await fetch(BASE + oldImg.url)).arrayBuffer());
  check('已签旧单读回的原图像 SHA 与锁单一致（不可变）', crypto.createHash('sha256').update(oldBytes).digest('hex') === oldImg.sha256);
  const allSheets = (await api('/api/sheets')).d.sheets;
  check('接单/复验双方共用同一对照单查询接口', allSheets.some((s) => s.sheetId === sheetA.sheetId) && allSheets.some((s) => s.sheetId === s2.sheetId),
    { count: allSheets.length });

  report.metrics.apiChecksPassed = report.checks.filter((c) => c.pass).length;

  // ---------------- 浏览器阶段 ----------------
  if (RUN_BROWSER) {
    console.log('\n== C. 无缓存平板 Chrome 实测 ==');
    let pw = null;
    const localRequire = createRequire(import.meta.url);
    for (const mod of ['playwright', 'playwright-core']) {
      try { pw = localRequire(mod); if (pw?.chromium) break; } catch { /* 尝试下一个 */ }
    }
    if (!pw) {
      try { pw = require('/tmp/pwtool/node_modules/playwright'); }
      catch (e) { report.browser = { skipped: true, reason: 'playwright 模块不可用：' + e.message }; }
    }
    const libDir = '/tmp/chromelibs/usr/lib/aarch64-linux-gnu';
    if (existsSync(libDir)) {
      process.env.LD_LIBRARY_PATH = `${libDir}:/tmp/chromelibs/lib/aarch64-linux-gnu:${process.env.LD_LIBRARY_PATH || ''}`;
    }
    if (pw) {
      let browser;
      try {
        browser = await pw.chromium.launch({
          headless: true,
          executablePath: pw.chromium.executablePath(),
          args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage',
            '--expose-gc', '--enable-precise-memory-info', '--no-first-run', '--disable-gpu'],
        });
      } catch (e) {
        report.browser = { skipped: true, reason: 'Chrome 启动失败: ' + e.message };
        console.warn('  浏览器跳过：', e.message);
      }
      if (browser) {
        const browserResult = await runBrowserPhase(pw, browser, { check, sleep, api, BASE, SHOT_DIR, report });
        report.browser = browserResult;
        await browser.close();
      }
    }
  } else {
    report.browser = { skipped: true, reason: 'VERIFY_BROWSER=0' };
  }
} catch (e) {
  console.error('VERIFY FATAL', e);
  report.ok = false;
  report.fatal = String(e?.stack || e);
} finally {
  writeFileSync(join(ROOT, 'tools', 'verify-report.json'), JSON.stringify(report, null, 2));
  server.kill('SIGKILL');
  await sleep(300);
  const failed = report.checks.filter((c) => !c.pass).length;
  console.log(`\n== 验收汇总：${report.checks.length - failed}/${report.checks.length} 检查通过；报告 tools/verify-report.json ==`);
  if (report.browser?.benchmark) console.log('  基准:', JSON.stringify(report.browser.benchmark));
  process.exit(report.ok ? 0 : 1);
}

async function runBrowserPhase(pw, browser, ctx0) {
  const { check, sleep, api, BASE, SHOT_DIR, report } = ctx0;
  const result = { errors: [], consoleErrors: [], benchmark: null, leak: null, channels: {} };
  // 浏览器阶段使用全新播种的运行态，避免 API 阶段的晚到/补拍/签发改动污染方向展示用例
  await api('/api/admin/reset', { method: 'POST' });
  const context = await browser.newContext({
    viewport: { width: 820, height: 1180 }, hasTouch: true, deviceScaleFactor: 2, locale: 'zh-CN',
  });
  await context.addInitScript(() => { try { performance.setResourceTimingBufferSize(8000); } catch { /* */ } });
  const page = await context.newPage();
  page.on('pageerror', (e) => result.errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') result.consoleErrors.push(m.text()); });
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });

  const requests = [];
  page.on('request', (r) => requests.push({ url: r.url(), type: r.resourceType(), t: Date.now() }));

  // C1 加载 + 三秒窗口网络纪律 + 脚本体积
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForFunction(() => document.querySelectorAll('[data-testid=order-row]').length === 120, null, { timeout: 20000 });
  const tList = Date.now();
  await page.waitForTimeout(3000);
  const windowBad = requests.filter((r) => r.t >= tList - 100 &&
    (r.url.includes('/media/blob/') || r.url.includes('/api/sheets') || r.url.includes('/api/orders/')));
  check('列表出现后3秒内无原图/比对单/工单详情请求', windowBad.length === 0, windowBad.map((x) => x.url).slice(0, 6));
  const scriptRes = await page.evaluate(() => performance.getEntriesByType('resource')
    .filter((e) => e.initiatorType === 'script')
    .map((e) => ({ name: e.name.split('/').pop(), transfer: e.transferSize, encoded: e.encodedBodySize })));
  const scriptTransfer = scriptRes.reduce((s, e) => s + (e.transfer || e.encoded || 0), 0);
  check('Chrome 实测脚本传输 ≤ 144 KiB（无缓存）', scriptTransfer <= 144 * 1024, { scriptTransfer, scriptRes });
  const earlyBlob = requests.filter((r) => r.t < tList && r.url.includes('/media/blob/'));
  check('列表首屏不请求任何原尺寸图', earlyBlob.length === 0, { n: earlyBlob.length });

  // C2 8px 位置稳定
  const rectOf = () => page.evaluate(() => {
    const g = (s) => { const b = document.querySelector(s).getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width, h: b.height }; };
    return { filter: g('[data-testid=filter-search]'), accept: g('[data-testid=accept-btn]') };
  });
  const rectBefore = await rectOf();
  await page.click('[data-testid="order-row"]:first-child [data-testid=open-compare]');
  await page.waitForFunction(() => {
    const p = document.querySelector('[data-testid=orientation-proof]');
    return p && p.textContent.includes('通过');
  }, null, { timeout: 20000 });
  await page.screenshot({ path: join(SHOT_DIR, '01-order001-front.png') });
  await page.click('[data-testid=compare-close]');
  await page.waitForSelector('#compare-overlay', { state: 'hidden' });
  await page.click('[data-testid=tab-sheets]');
  await sleep(400);
  await page.click('[data-testid=tab-orders]');
  await sleep(300);
  const rectAfter = await rectOf();
  const maxShift = Math.max(
    Math.abs(rectBefore.filter.x - rectAfter.filter.x), Math.abs(rectBefore.filter.y - rectAfter.filter.y),
    Math.abs(rectBefore.accept.x - rectAfter.accept.x), Math.abs(rectBefore.accept.y - rectAfter.accept.y));
  check('初次核对往返后 筛选/接单 位移 ≤ 8 CSS px', maxShift <= 8, { maxShift, rectBefore, rectAfter });

  // C3 真实解码/显示方向核验（o=6 #003 front；o=8 #005 detail）
  await page.evaluate((id) => window.__wc.openOrder(id), 'WO-20261209-003');
  await page.waitForFunction(() => window.__wc.metrics.last && window.__wc.metrics.last.orderId.endsWith('-003') && window.__wc.metrics.last.proofPass, null, { timeout: 20000 });
  const o6 = await page.evaluate(() => {
    const m = window.__wc.metrics.last;
    const c = document.querySelector('[data-testid=viewer-canvas]');
    const ctx = c.getContext('2d');
    const band = Math.round(c.height * 0.075);
    const d = ctx.getImageData(0, 10, c.width, band - 16).data;
    let hit = 0, tot = 0;
    for (let y = 0; y < band - 26; y += 2) for (let x = 10; x < c.width - 10; x += 3) {
      const i = (y * c.width + x) * 4; tot++;
      if (Math.abs(d[i] - 255) < 80 && Math.abs(d[i + 1] - 46) < 80 && Math.abs(d[i + 2] - 166) < 80) hit++;
    }
    return { orientation: m.orientation, proofPass: m.proofPass, topMagentaRatio: hit / tot, canvas: [c.width, c.height],
      proofText: document.querySelector('[data-testid=orientation-proof]').textContent };
  });
  check('Chrome 画布实际解码 o=6 后品红上边缘在顶部（方向正确，且为样例原始 o=6 图）',
    o6.orientation === 6 && o6.proofPass && o6.topMagentaRatio > 0.45 && /EXIF 274=6/.test(o6.proofText), o6);
  await page.screenshot({ path: join(SHOT_DIR, '02-order003-ori6-front.png') });

  await page.evaluate(() => window.__wc.viewSlot('detail'));
  await page.waitForFunction(() => window.__wc.metrics.last && window.__wc.metrics.last.orderId.endsWith('-005') === false && window.__wc.state.detail.order.orderId.endsWith('-003') && window.__wc.metrics.last.slot === 'detail' && window.__wc.metrics.last.proofPass, null, { timeout: 20000 });
  // #003 detail 为 o=1；再开 #005 验 o=8 detail
  await page.evaluate((id) => window.__wc.openOrder(id), 'WO-20261209-005');
  await page.evaluate(() => window.__wc.viewSlot('detail'));
  await page.waitForFunction(() => window.__wc.metrics.last && window.__wc.metrics.last.orderId.endsWith('-005') && window.__wc.metrics.last.slot === 'detail' && window.__wc.metrics.last.proofPass, null, { timeout: 20000 });
  const o8 = await page.evaluate(() => {
    const m = window.__wc.metrics.last;
    return { orientation: m.orientation, proofPass: m.proofPass, proofText: document.querySelector('[data-testid=orientation-proof]').textContent,
      asset: m.assetId };
  });
  check('Chrome 中 o=8 细部照方向核验通过并可签发不同朝向单', o8.orientation === 8 && o8.proofPass, o8);
  await page.screenshot({ path: join(SHOT_DIR, '03-order005-ori8-detail.png') });
  await page.evaluate(() => window.__wc.closeCompare());

  // C3b 打开同名对 A（#014）时，只允许请求本件的媒体，不得预取相邻 #015 或任何其他零件原图
  {
    const scopeId = 'WO-20261209-014';
    const before = requests.length;
    await page.evaluate((id) => window.__wc.openOrder(id), scopeId);
    await page.waitForFunction(() => window.__wc.metrics.last && window.__wc.metrics.last.orderId.endsWith('-014') && window.__wc.metrics.last.proofPass, null, { timeout: 20000 });
    await sleep(600); // 等待本件缩略图请求落地
    const mediaReqs = requests.slice(before).filter((r) => r.url.includes('/media/'));
    const detail14 = (await api(`/api/orders/${scopeId}`)).d;
    const ownPaths = new Set();
    for (const sd of Object.values(detail14.slots)) {
      for (const v of sd.versions) { ownPaths.add(new URL(v.url, BASE).pathname); ownPaths.add(new URL(v.thumbUrl, BASE).pathname); }
    }
    const foreign = mediaReqs.filter((r) => !ownPaths.has(new URL(r.url).pathname));
    check('打开 #014 对照仅请求本件媒体（不预取相邻 #015/其他零件图）', mediaReqs.length >= 3 && foreign.length === 0,
      { mediaCount: mediaReqs.length, paths: mediaReqs.map((r) => new URL(r.url).pathname).slice(0, 10), foreign: foreign.map((r) => r.url).slice(0, 5) });
    await page.evaluate(() => window.__wc.closeCompare());
  }

  // C4 三通道签发一致性（键盘 #020 / 触摸 #021 / 旋转横屏 #022）
  const channelCases = [
    { id: 'WO-20261209-020', channel: 'keyboard', mode: 'keyboard' },
    { id: 'WO-20261209-021', channel: 'touch', mode: 'tap' },
    { id: 'WO-20261209-022', channel: 'pointer', mode: 'rotate-click' },
  ];
  for (const c of channelCases) {
    if (c.mode === 'rotate-click') { await page.setViewportSize({ width: 1180, height: 820 }); await sleep(200); }
    else { await page.setViewportSize({ width: 820, height: 1180 }); await sleep(150); }
    // 列表行内接单（真实点击）
    await page.click(`[data-testid=order-row][data-order-id="${c.id}"] [data-testid=accept-btn]`);
    await page.waitForTimeout(200);
    await page.click(`[data-testid=order-row][data-order-id="${c.id}"] [data-testid=open-compare]`);
    await page.waitForFunction(() => document.querySelector('[data-testid=orientation-proof]')?.textContent?.includes('通过'), null, { timeout: 20000 });
    await page.waitForSelector('[data-testid=sign-btn]:not([disabled])', { timeout: 10000 });
    await page.locator('[data-testid=sign-btn]').scrollIntoViewIfNeeded().catch(() => {});
    if (c.mode === 'keyboard') {
      await page.focus('[data-testid=sign-btn]');
      await page.keyboard.press('Enter');
    } else if (c.mode === 'tap') {
      await page.tap('[data-testid=sign-btn]');
    } else {
      await page.click('[data-testid=sign-btn]');
    }
    await page.waitForSelector('[data-testid=sign-result-id]', { timeout: 20000 });
    const sheetId = await page.$eval('[data-testid=sign-result-id]', (el) => (el.textContent.match(/CMP-\d{8}-\d{4}/) || [])[0]);
    const { d: sheetResp } = await api(`/api/sheets/${sheetId}`);
    const sh = sheetResp.sheet;
    const orderResp = await api(`/api/orders/${c.id}`);
    const cur = orderResp.d;
    const bindingOk = sh.partId === cur.order.partId && sh.orderId === c.id &&
      sh.images.every((im) => cur.slots[im.slot].current.assetId === im.assetId);
    const trace = sh.confirmations[0] || {};
    result.channels[c.id] = { sheetId, channel: trace.channel, orientation: trace.orientation, bindingOk };
    check(`通道 ${c.mode}（${c.id}）办出正确绑定的同一类复验单`, !!sheetId && bindingOk && trace.channel === c.channel,
      result.channels[c.id]);
    if (c.id.endsWith('-022')) {
      check('旋转横屏后确认记录 viewport 方向为 landscape', trace.orientation === 'landscape' && trace.viewport.w === 1180, trace);
    }
    if (c.id.endsWith('-020')) {
      // 键盘再次确认 → 同一笔单
      await page.focus('[data-testid=sign-btn]');
      await page.keyboard.press('Enter');
      await sleep(800);
      const list = (await api('/api/sheets')).d.sheets.filter((s) => s.orderId === c.id);
      const again = await api(`/api/sheets/${sheetId}`);
      check('键盘重复确认不产生第二笔单（同一笔复验）', list.length === 1 && again.d.sheet.confirmations.length === 2,
        { count: list.length, traces: again.d.sheet.confirmations.length });
    }
    await page.evaluate(() => window.__wc.closeCompare());
  }
  await page.setViewportSize({ width: 820, height: 1180 });

  // C5 120 件连续查看基准：首图可读时间 + 选择切换传输量 + 途中横竖切换
  const orderIds = (await api('/api/orders')).d.orders.map((o) => o.orderId);
  const opens = [], switches = [];
  const benchStart = Date.now();
  for (let i = 0; i < orderIds.length; i++) {
    const id = orderIds[i];
    const wall0 = Date.now();
    const last = await page.evaluate(async (oid) => { await window.__wc.openOrder(oid); return window.__wc.metrics.last; }, id);
    opens.push({ id, wallMs: Date.now() - wall0, decodeMs: last?.ms ?? null, proof: !!last?.proofPass, ori: last?.orientation ?? 1 });
    const slots = await page.evaluate(() => Object.keys(window.__wc.state.detail.slots).filter((s) => window.__wc.state.detail.slots[s].current));
    for (const s of slots) {
      const ev = await page.evaluate(async (slot) => { const m = await window.__wc.viewSlot(slot); return m; }, s);
      if (ev) switches.push({ id, slot: s, decodeMs: ev.ms, transfer: ev.transfer, proof: ev.proofPass });
    }
    await page.evaluate(() => window.__wc.closeCompare());
    if (i === 19 || i === 39 || i === 59 || i === 79 || i === 99) {
      await page.setViewportSize(i % 40 === 19 ? { width: 1180, height: 820 } : { width: 820, height: 1180 });
      await sleep(120);
    }
  }
  await page.setViewportSize({ width: 820, height: 1180 });
  const pct = (arr, p) => { const a = arr.slice().sort((x, y) => x - y); return a[Math.min(a.length - 1, Math.floor(a.length * p))]; };
  const firstMs = opens.map((o) => o.decodeMs).filter((x) => x != null);
  result.benchmark = {
    orders: opens.length,
    openWallMs: { p50: pct(opens.map((o) => o.wallMs), 0.5), p95: pct(opens.map((o) => o.wallMs), 0.95), max: Math.max(...opens.map((o) => o.wallMs)) },
    firstImageDecodeMs: { p50: pct(firstMs, 0.5), p95: pct(firstMs, 0.95), max: Math.max(...firstMs), avg: Math.round(firstMs.reduce((a, b) => a + b, 0) / firstMs.length) },
    allProofPass: opens.every((o) => o.proof),
    switchCount: switches.length,
    switchTransferBytes: switches.reduce((a, s) => a + (s.transfer || 0), 0),
    switchTransferKiB: Math.round(switches.reduce((a, s) => a + (s.transfer || 0), 0) / 1024),
    switchAvgTransferKiB: Math.round(switches.reduce((a, s) => a + (s.transfer || 0), 0) / switches.length / 1024 * 10) / 10,
    elapsedMs: Date.now() - benchStart,
  };
  report.metrics.benchmark = result.benchmark;
  check('120 件首图方向核验全部通过', result.benchmark.allProofPass, { bad: opens.filter((o) => !o.proof).slice(0, 5) });
  check('120 件连续查看完成且首图可读 p95 < 3000ms（本机）', result.benchmark.firstImageDecodeMs.p95 < 3000, result.benchmark.firstImageDecodeMs);
  console.log('  基准：', JSON.stringify(result.benchmark));

  // C6 对照开关 10 轮 + GC 堆留存增量
  const forceGc = async () => {
    await page.evaluate(() => { try { if (window.gc) { window.gc(); window.gc(); } } catch { /* */ } });
    await cdp.send('HeapProfiler.collectGarbage').catch(() => {});
    await sleep(200);
  };
  await forceGc();
  const heapBefore = await page.evaluate(() => performance.memory ? performance.memory.usedJSHeapSize : null);
  for (let rnd = 0; rnd < 10; rnd++) {
    await page.evaluate(async (id) => { await window.__wc.openOrder(id); }, 'WO-20261209-003');
    for (const s of ['front', 'detail', 'recheck']) {
      await page.evaluate(async (slot) => { try { await window.__wc.viewSlot(slot); } catch { /* */ } }, s);
    }
    await page.evaluate(() => window.__wc.closeCompare());
    await sleep(50);
  }
  await forceGc();
  await sleep(700);
  const heapAfter = await page.evaluate(() => performance.memory ? performance.memory.usedJSHeapSize : null);
  const heapDelta = heapBefore != null && heapAfter != null ? heapAfter - heapBefore : null;
  result.leak = { heapBefore, heapAfter, heapDelta, deltaMiB: heapDelta == null ? null : Math.round(heapDelta / 10485.76) / 100 };
  check('对照开关 10 轮并 GC 后堆留存增量 ≤ 20 MiB', heapDelta != null && heapDelta <= 20 * 1024 * 1024, result.leak);

  // C7 同一 UI 验迟到数据 / 切工位 / 补拍 / 新单谱系 / 旧单读回
  await page.evaluate(() => window.__wc.openOrder('WO-20261209-100'));
  const curS0 = await page.evaluate(() => window.__wc.state.detail.slots.front.current.assetId);
  await page.click('[data-testid=late-btn]');
  await page.waitForSelector('[data-testid=late-banner]', { timeout: 15000 });
  const lateUi = await page.evaluate(() => ({
    cur: window.__wc.state.detail.slots.front.current.assetId,
    shown: window.__wc.metrics.last.assetId,
    banner: !!document.querySelector('[data-testid=late-banner]'),
  }));
  check('UI：晚到图可见但 current 仍为原当前图', lateUi.cur === curS0 && lateUi.shown !== curS0 && lateUi.banner, lateUi);
  // 真实工位切换发生在列表顶栏（模态打开时顶栏被遮罩覆盖）：收起对照后切到新工位
  await page.evaluate(() => window.__wc.closeCompare());
  await page.selectOption('[data-testid=station-select]', 'ST-WS-03');
  await sleep(200);
  const reopened = await page.evaluate((id) => window.__wc.openOrder(id), 'WO-20261209-100');
  const switchUi = await page.evaluate(() => ({
    shown: window.__wc.metrics.last.assetId,
    cur: window.__wc.state.detail.slots.front.current.assetId,
    station: window.__wc.state.stationId,
    lateStillVersioned: window.__wc.state.detail.slots.front.versions.some((v) => v.lifecycle === 'late'),
  }));
  check('UI：切到新工位后重开，主视图回到当前图（不把旧/晚到图当当前），晚到图仍留档可查',
    reopened.assetId === curS0 && switchUi.shown === curS0 && switchUi.cur === curS0 &&
    switchUi.station === 'ST-WS-03' && switchUi.lateStillVersioned, switchUi);

  // 签发前置：在新工位对 #100 完成接单确认（验证接单门控与工位绑定）
  await page.click('[data-testid=accept-in-compare]');
  await page.waitForSelector('[data-testid=accept-in-compare][disabled]', { timeout: 15000 });
  const acc100Text = await page.$eval('[data-testid=identity-accept]', (el) => el.textContent);
  check('UI：新工位对 #100 完成接单确认并生成 ACC 记录', /ACC-\d{4}/.test(acc100Text), acc100Text.replace(/\s+/g, ' ').slice(0, 160));

  await page.locator('[data-testid=recapture-btn]').scrollIntoViewIfNeeded().catch(() => {});
  await page.click('[data-testid=recapture-btn]');
  await page.waitForFunction((old) => window.__wc.state.detail.slots.front.current.assetId !== old, curS0, { timeout: 15000 });
  const r1 = await page.evaluate(() => window.__wc.state.detail.slots.front.current.assetId);
  await page.locator('[data-testid=sign-btn]').scrollIntoViewIfNeeded().catch(() => {});
  await page.click('[data-testid=sign-btn]');
  await page.waitForSelector('[data-testid=sign-result-id]', { timeout: 20000 });
  const cmp1 = await page.$eval('[data-testid=sign-result-id]', (el) => el.textContent.match(/CMP-\d{8}-\d{4}/)[0]);
  await page.click('[data-testid=view-sheet-result]');
  await page.waitForSelector('[data-testid=sheet-doc]', { timeout: 20000 });
  await page.waitForFunction(() => [...document.querySelectorAll('[data-testid^=sheet-proof-]')].every((p) => p.textContent.includes('通过')), null, { timeout: 30000 });
  await page.screenshot({ path: join(SHOT_DIR, '04-sheet-v1-readback.png') });
  const sheetV1 = (await api(`/api/sheets/${cmp1}`)).d.sheet;
  check('UI：补拍后签发 v1 并可查回三张锁定图', sheetV1.revision === 1 && sheetV1.images.length === 3 &&
    sheetV1.images[0].assetId === r1, { cmp1, r1 });
  await page.click('[data-testid=sheet-close]');

  await page.evaluate(() => window.__wc.openOrder('WO-20261209-100'));
  await page.click('[data-testid=recapture-btn]');
  await page.waitForFunction((r) => window.__wc.state.detail.slots.front.current.assetId !== r, r1, { timeout: 15000 });
  const r2 = await page.evaluate(() => window.__wc.state.detail.slots.front.current.assetId);
  await page.click('[data-testid=sign-btn]');
  await page.waitForSelector('[data-testid=sign-result-id]', { timeout: 20000 });
  const cmp2 = await page.$eval('[data-testid=sign-result-id]', (el) => el.textContent.match(/CMP-\d{8}-\d{4}/)[0]);
  await page.click('[data-testid=view-sheet-result]');
  await page.waitForSelector('[data-testid=sheet-lineage]', { timeout: 20000 });
  await page.screenshot({ path: join(SHOT_DIR, '05-sheet-v2-lineage.png') });
  const sheetV2 = (await api(`/api/sheets/${cmp2}`)).d.sheet;
  check('UI：再次补拍产生可追踪新单 v2（rev2/revisionOf=v1）', sheetV2.revision === 2 && sheetV2.revisionOf === cmp1 &&
    sheetV2.images[0].assetId === r2 && r2 !== r1, { cmp1, cmp2 });
  await page.click('[data-testid=open-old-sheet]');
  await page.waitForSelector('[data-testid=sheet-id]', { timeout: 20000 });
  const oldIdShown = await page.$eval('[data-testid=sheet-id]', (el) => el.textContent.trim());
  const oldFront = sheetV1.images[0];
  const oldBytes = Buffer.from(await (await fetch(BASE + oldFront.url)).arrayBuffer());
  const oldHash = crypto.createHash('sha256').update(oldBytes).digest('hex');
  check('UI：从 v2 谱系打开已签旧单并读回原先图像（SHA 不变）', oldIdShown === cmp1 && oldHash === oldFront.sha256,
    { oldIdShown, cmp1, hashMatch: oldHash === oldFront.sha256 });
  await page.click('[data-testid=sheet-close]');

  // C8 缺照件 UI：禁用签发 + 登记缺照 + 可关闭继续
  await page.evaluate(() => window.__wc.openOrder('WO-20261209-077'));
  await page.waitForSelector('[data-testid=slot-tab-detail].is-missing', { timeout: 10000 });
  await page.click('[data-testid=slot-tab-detail]');
  await page.waitForSelector('[data-testid=stage-note].is-missing', { timeout: 10000 });
  const signDisabled = await page.$eval('[data-testid=sign-btn]', (b) => b.disabled);
  check('UI：合法缺细部照件签发按钮禁用且给出原因', signDisabled === true);
  await page.click('[data-testid=gap-btn]');
  await sleep(600);
  const g77 = await api('/api/gaps'); // list endpoint not provided; check sheets absence + order detail gaps
  const d77 = (await api('/api/orders/WO-20261209-077')).d;
  const sheets77 = (await api('/api/sheets')).d.sheets.filter((s) => s.orderId === 'WO-20261209-077');
  check('UI：缺照登记后仍无对照单，且可关闭继续处理别件', d77.gaps.length >= 1 && sheets77.length === 0);
  await page.evaluate(() => window.__wc.closeCompare());

  check('浏览器全程无未捕获页面错误', result.errors.length === 0, result.errors.slice(0, 5));
  const seriousConsole = result.consoleErrors.filter((t) => !t.includes('Failed to load resource') && !t.includes('favicon'));
  check('浏览器控制台无脚本错误', seriousConsole.length === 0, seriousConsole.slice(0, 5));

  result.checked = true;
  return result;
}
