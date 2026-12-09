// 生成 120 件样例 / 359 张合成照片与 data/catalog.json。
// 用法：node tools/generate-sample.mjs [--force]
import { mkdirSync, writeFileSync, existsSync, rmSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import {
  producePhoto, parseExifOrientation, SLOTS, SLOT_LABEL_EN, mulberry32,
} from '../lib/imagery.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DATA = join(ROOT, 'data');
const BLOB_DIR = join(DATA, 'media', 'blob');
const THUMB_DIR = join(DATA, 'media', 'thumb');
const CATALOG_PATH = join(DATA, 'catalog.json');

const BATCH_DATE = '2026-12-09';
const pad3 = (n) => String(n).padStart(3, '0');
const pad2 = (n) => String(n).padStart(2, '0');

const STATIONS = [
  { stationId: 'ST-WS-01', name: '收件接单台 · 平板 A', role: 'intake', kind: 'tablet' },
  { stationId: 'ST-WS-02', name: '复验对照台 · 平板 B', role: 'recheck', kind: 'tablet' },
  { stationId: 'ST-WS-03', name: '新工位 · 替补平板 C', role: 'new-station', kind: 'tablet' },
  { stationId: 'ST-WS-OLD', name: '旧工位 · 平板 D（已停用）', role: 'old', kind: 'tablet' },
];

// category key 与 lib/imagery.js 的 drawPart 对应
const TYPES = [
  { key: 'bolt', code: 'LS', name: '六角螺栓', specs: ['M10×35', 'M12×40', 'M16×55', 'M8×25'] },
  { key: 'flange', code: 'FL', name: '法兰盘', specs: ['DN50 PN16', 'DN80 PN10', 'DN100 PN16', 'DN65 PN25'] },
  { key: 'gear', code: 'GR', name: '传动齿轮', specs: ['Z24 m2', 'Z36 m2.5', 'Z20 m3', 'Z48 m2'] },
  { key: 'shaft', code: 'CZ', name: '长传动轴', specs: ['Φ30×1200', 'Φ40×1500', 'Φ25×900', 'Φ50×1800'] },
  { key: 'plate', code: 'DP', name: '安装底板', specs: ['300×200×12', '400×250×16', '240×180×10'] },
  { key: 'bearing', code: 'ZC', name: '深沟球轴承', specs: ['6204-2RS', '6208-2RS', '6305-2RS', '6006-ZZ'] },
  { key: 'valve', code: 'JF', name: '截止阀', specs: ['J41H-16 DN40', 'J41H-25 DN50', 'J11W-16 DN25'] },
  { key: 'bracket', code: 'ZJ', name: '直角支架', specs: ['L120×80×8', 'L160×100×10', 'L90×60×6'] },
  { key: 'gasket', code: 'MP', name: '密封垫片', specs: ['耐油橡胶', '石墨复合', '四氟乙烯'] },
  { key: 'pin', code: 'DX', name: '定位销', specs: ['Φ12×60', 'Φ16×80', 'Φ8×40'] },
  { key: 'coupling', code: 'LZ', name: '弹性联轴器', specs: ['XL3', 'XL5', 'XL2'] },
  { key: 'bushing', code: 'ZT', name: '滑动轴套', specs: ['Φ40×50', 'Φ50×60', 'Φ30×40'] },
];
const ACCENTS = [
  [37, 99, 235], [220, 38, 38], [22, 163, 74], [217, 119, 6],
  [124, 58, 237], [8, 145, 178], [219, 39, 119], [101, 163, 13],
];

// 定向照片计划：`seq:slot` -> EXIF Orientation（3=180, 6=90CW, 8=90CCW）
const ORI_PLAN = {
  '3:f': 6, '5:d': 8, '9:r': 3,
  '12:f': 8, '18:d': 6, '21:r': 6,
  '27:f': 3, '33:d': 8, '39:r': 6,
  '44:f': 6, '52:d': 3, '58:r': 8,
  '61:f': 8, '66:d': 6, '71:r': 3,
  '77:f': 6, '79:d': 8, '84:r': 6,
  '91:f': 3, '97:d': 6, '102:r': 8,
  '108:f': 6, '113:d': 3, '119:r': 8,
  '2:d': 3, '16:r': 8, '25:d': 6, '36:f': 8, '48:r': 3, '55:f': 6,
  '63:d': 8, '74:r': 6, '82:f': 3, '90:d': 8, '100:r': 6, '110:d': 3,
  '116:f': 8, '120:r': 6,
};
const NARROW_SEQS = new Set([7, 23, 41, 44, 61, 66, 88, 102, 103, 117]);
const MISSING_DETAIL_SEQ = 77;
// 两件同名相邻零件：第 14、15 件，同名“耐油密封垫片”，同图不同身份色
const PAIR_SEQS = [14, 15];

function buildParts() {
  const parts = [];
  for (let seq = 1; seq <= 120; seq++) {
    const rnd = mulberry32(seq * 7919 + 13);
    let type = TYPES[(seq - 1) % TYPES.length];
    let name = `${type.name} ${type.specs[Math.floor(rnd() * type.specs.length)]}`;
    let code = `${type.code}-${pad3(seq)}`;
    let category = type.key;
    let narrow = NARROW_SEQS.has(seq) || category === 'shaft';
    let accent = ACCENTS[seq % ACCENTS.length];
    let pairId = null, pairRole = null;

    if (PAIR_SEQS.includes(seq)) {
      type = TYPES[8]; // gasket
      category = 'gasket';
      name = '耐油密封垫片'; // 两件完全同名
      code = seq === 14 ? 'MP-1140-A' : 'MP-1140-B';
      accent = seq === 14 ? [37, 99, 235] : [234, 88, 12];
      pairId = 'PAIR-DUP-NAME-01';
      pairRole = seq === 14 ? 'A' : 'B';
      narrow = false;
    }
    if (NARROW_SEQS.has(seq)) category = 'shaft';
    const shelf = pad2(Math.ceil(seq / 20));
    const location = `A-${shelf}-${pad3(seq)}`;
    const capturedAt = new Date(Date.UTC(2026, 11, 9, 0, 0, 0) + seq * 7 * 60000).toISOString();
    parts.push({
      partId: `P-${pad3(seq)}`,
      orderId: `WO-${BATCH_DATE.replaceAll('-', '')}-${pad3(seq)}`,
      seq, name, code, category,
      categoryName: TYPES.find((t) => t.key === category)?.name || type.name,
      narrow, location, pairId, pairRole, accent, capturedAt,
    });
  }
  return parts;
}

function sampleBandRatio(rgba, w, h, y0, y1, target, tol = 80) {
  let hit = 0, total = 0;
  for (let y = y0; y < y1; y += 2) {
    for (let x = 10; x < w - 10; x += 3) {
      const i = (y * w + x) * 4;
      total++;
      if (Math.abs(rgba[i] - target[0]) < tol && Math.abs(rgba[i + 1] - target[1]) < tol &&
        Math.abs(rgba[i + 2] - target[2]) < tol) hit++;
    }
  }
  return hit / total;
}

function decodeAutoOrient(jpegBuf) {
  return execFileSync('convert', ['jpg:-', '-auto-orient', 'rgba:-'], {
    input: jpegBuf, maxBuffer: 128 * 1024 * 1024,
  });
}

function main() {
  const force = process.argv.includes('--force');
  if (existsSync(CATALOG_PATH) && !force) {
    console.log('catalog 已存在，如需重建请加 --force');
    return;
  }
  mkdirSync(BLOB_DIR, { recursive: true });
  mkdirSync(THUMB_DIR, { recursive: true });
  if (force) {
    rmSync(BLOB_DIR, { recursive: true, force: true });
    rmSync(THUMB_DIR, { recursive: true, force: true });
    mkdirSync(BLOB_DIR, { recursive: true });
    mkdirSync(THUMB_DIR, { recursive: true });
  }

  const parts = buildParts();
  const assets = [];
  const missingByOrder = {};
  let orientedCount = 0;
  let checked = 0;

  for (const p of parts) {
    const slots = SLOTS.filter((s) => !(p.seq === MISSING_DETAIL_SEQ && s === 'detail'));
    if (p.seq === MISSING_DETAIL_SEQ) missingByOrder[p.orderId] = ['detail'];
    slots.forEach((slot, si) => {
      const orientation = ORI_PLAN[`${p.seq}:${slot === 'front' ? 'f' : slot === 'detail' ? 'd' : 'r'}`] || 1;
      if (orientation !== 1) orientedCount++;
      const serial = `SN${pad3(p.seq)}${slot === 'front' ? 'F' : slot === 'detail' ? 'D' : 'R'}01`;
      const photo = producePhoto({
        narrow: p.narrow,
        slot,
        code: p.code,
        orderNo: p.orderId.replace('WO-20261209-', ''),
        location: p.location,
        category: p.category,
        accent: p.accent,
        serial,
        orientation,
        seed: p.seq * 100 + si * 17 + orientation * 7 + 1,
      });
      const ext = photo.ext;
      const blobName = `${photo.sha256}.${ext}`;
      writeFileSync(join(BLOB_DIR, blobName), photo.image);
      writeFileSync(join(THUMB_DIR, `${photo.sha256}.jpg`), photo.thumb);

      // EXIF 回读 + 方向解码自检（仅定向照片做像素核验；无 EXIF 即默认方向 1）
      const exifBack = parseExifOrientation(photo.image) ?? 1;
      if (exifBack !== orientation) {
        throw new Error(`EXIF 回读失败 ${p.orderId} ${slot}: want ${orientation}, got ${exifBack}`);
      }
      if (orientation !== 1) {
        const rgba = decodeAutoOrient(photo.image);
        const rw = photo.readerWidth, rh = photo.readerHeight;
        if (rgba.length < rw * rh * 4) throw new Error('auto-orient 解码尺寸异常');
        const topBand = Math.round(rh * 0.075);
        const topRatio = sampleBandRatio(rgba, rw, rh, 10, 8 + topBand - 6, [255, 46, 166]);
        const botRatio = sampleBandRatio(rgba, rw, rh, rh - 8 - topBand + 4, rh - 12, [18, 183, 106]);
        if (topRatio < 0.45 || botRatio < 0.45) {
          throw new Error(`方向色带核验失败 ${p.orderId} ${slot} o=${orientation} top=${topRatio.toFixed(2)} bot=${botRatio.toFixed(2)}`);
        }
        checked++;
      }
      assets.push({
        assetId: `img_${photo.sha256.slice(0, 16)}`,
        sha256: photo.sha256,
        ext,
        url: `/media/blob/${blobName}`,
        thumbUrl: `/media/thumb/${photo.sha256}.jpg`,
        slot,
        orderId: p.orderId,
        partId: p.partId,
        version: 1,
        seq: 1,
        width: photo.width,
        height: photo.height,
        readerWidth: photo.readerWidth,
        readerHeight: photo.readerHeight,
        exifOrientation: orientation,
        readerRotationDeg: photo.readerRotationDeg,
        source: 'sample',
        stationId: 'ST-WS-01',
        batchId: 'BATCH-20261209-AM',
        capturedAt: new Date(new Date(p.capturedAt).getTime() + si * 3 * 60000).toISOString(),
        serial,
      });
    });
    if (p.seq % 10 === 0) console.log(`  已生成 ${p.seq}/120 件，资产 ${assets.length} 张`);
  }

  const catalog = {
    schema: 1,
    batchDate: BATCH_DATE,
    generatedAt: new Date().toISOString(),
    generator: 'tools/generate-sample.mjs',
    stations: STATIONS,
    parts,
    assets,
    missingByOrder,
    special: {
      sameNamePair: { orderIds: [parts[PAIR_SEQS[0] - 1].orderId, parts[PAIR_SEQS[1] - 1].orderId], pairId: 'PAIR-DUP-NAME-01' },
      missingDetailOrder: Object.keys(missingByOrder)[0],
      narrowSeqs: [...NARROW_SEQS],
      orientedAssetCount: orientedCount,
      orientationDecodeChecked: checked,
    },
  };
  writeFileSync(CATALOG_PATH, JSON.stringify(catalog, null, 2));
  const bytes = assets.reduce((s, a) => s + (existsSync(join(BLOB_DIR, `${a.sha256}.${a.ext}`)) ? 1 : 0), 0);
  console.log(`\n样例生成完成：${parts.length} 件，${assets.length} 张照片（期望 359）`);
  console.log(`带 EXIF 方向照片 ${orientedCount} 张，解码色带自检通过 ${checked} 张`);
  console.log(`目录：${DATA}`);
  console.log(`catalog 字节：${readFileSync(CATALOG_PATH).length}`);
}

main();
