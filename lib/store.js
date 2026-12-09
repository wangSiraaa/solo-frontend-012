// 本地文件持久化 + 车间领域逻辑。
// 关键不变量：
//  1) 对照单在签发时锁定“该次接单确认的 orderId/partId + 每个槽位的确切 assetId”；
//  2) 图像按 sha256 内容寻址、只增不改，旧单永远能读回原图像；
//  3) 晚到图 lifecycle=late，绝不自动成为 current；采用新版本只能由显式动作完成；
//  4) 缺槽位时签发一律 422，不产生“看似齐全”的对照单。
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { producePhoto, SLOTS } from './imagery.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = process.env.WC_DATA_DIR || join(REPO_ROOT, 'data');

export class ApiError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

const slotCode = (s) => (s === 'front' ? 'F' : s === 'detail' ? 'D' : 'R');

export class Store {
  constructor() {
    this.dataDir = DATA_DIR;
    this.catalogPath = join(DATA_DIR, 'catalog.json');
    this.dbPath = join(DATA_DIR, 'db.json');
    this.blobDir = join(DATA_DIR, 'media', 'blob');
    this.thumbDir = join(DATA_DIR, 'media', 'thumb');
    mkdirSync(this.blobDir, { recursive: true });
    mkdirSync(this.thumbDir, { recursive: true });
    if (!existsSync(this.catalogPath)) {
      throw new Error(`缺少 ${this.catalogPath}，请先运行 npm run generate`);
    }
    this.catalog = JSON.parse(readFileSync(this.catalogPath, 'utf8'));
    this.db = this.loadOrSeed();
  }

  loadOrSeed() {
    if (existsSync(this.dbPath)) {
      try { return JSON.parse(readFileSync(this.dbPath, 'utf8')); }
      catch (e) { console.error('db.json 损坏，重新播种：', e.message); }
    }
    const db = this.seedDb();
    writeFileSync(this.dbPath + '.tmp', JSON.stringify(db, null, 2));
    renameSync(this.dbPath + '.tmp', this.dbPath);
    return db;
  }

  seedDb() {
    const now = new Date().toISOString();
    const orders = this.catalog.parts.map((p) => {
      const got = (slot) => this.catalog.assets.find((a) => a.orderId === p.orderId && a.slot === slot);
      return {
        orderId: p.orderId,
        partId: p.partId,
        seq: p.seq,
        status: 'pending', // pending | accepted | signed
        acceptanceId: null,
        current: {
          front: got('front')?.assetId ?? null,
          detail: got('detail')?.assetId ?? null,
          recheck: got('recheck')?.assetId ?? null,
        },
        missingSlots: this.catalog.missingByOrder?.[p.orderId] || [],
        sheetIds: [],
        latestSheetId: null,
        gapReportIds: [],
        events: [],
      };
    });
    const assets = {};
    for (const a of this.catalog.assets) assets[a.assetId] = { ...a, lifecycle: 'current' };
    return {
      schema: 1,
      seededAt: now,
      orders,
      assets,
      acceptances: [],
      sheets: [],
      gaps: [],
      events: [],
      seq: { acceptance: 0, sheet: 0, gap: 0 },
    };
  }

  save() {
    const tmp = this.dbPath + '.tmp';
    writeFileSync(tmp, JSON.stringify(this.db, null, 2));
    renameSync(tmp, this.dbPath);
  }

  reset() {
    this.db = this.seedDb();
    this.save();
    return this.publicState();
  }

  // ---------- 查询 ----------
  bootstrap() {
    return {
      app: 'workshop-photo-compare',
      schema: 1,
      serverTime: new Date().toISOString(),
      batchDate: this.catalog.batchDate,
      stations: this.catalog.stations,
      special: this.catalog.special,
      counts: {
        orders: this.db.orders.length,
        assets: Object.keys(this.db.assets).length,
        sheets: this.db.sheets.length,
        gaps: this.db.gaps.length,
      },
    };
  }

  partByPartId(partId) {
    return this.catalog.parts.find((p) => p.partId === partId);
  }

  order(orderId) {
    const o = this.db.orders.find((x) => x.orderId === orderId);
    if (!o) throw new ApiError(404, 'ORDER_NOT_FOUND', `工单不存在：${orderId}`);
    return o;
  }

  asset(assetId) {
    const a = this.db.assets[assetId];
    if (!a) throw new ApiError(404, 'ASSET_NOT_FOUND', `图像身份不存在：${assetId}`);
    return a;
  }

  assetBrief(a) {
    if (!a) return null;
    return {
      assetId: a.assetId, sha256: a.sha256, url: a.url, thumbUrl: a.thumbUrl,
      slot: a.slot, version: a.version, source: a.source, lifecycle: a.lifecycle,
      width: a.width, height: a.height, readerWidth: a.readerWidth, readerHeight: a.readerHeight,
      exifOrientation: a.exifOrientation, readerRotationDeg: a.readerRotationDeg,
      serial: a.serial, capturedAt: a.capturedAt, stationId: a.stationId,
    };
  }

  listOrders({ q = '', chip = 'all' } = {}) {
    const query = q.trim().toLowerCase();
    return this.db.orders.map((o) => {
      const p = this.partByPartId(o.partId);
      const acc = o.acceptanceId ? this.db.acceptances.find((a) => a.acceptanceId === o.acceptanceId) : null;
      const briefs = {};
      let oriented = 0;
      for (const s of SLOTS) {
        const a = o.current[s] ? this.db.assets[o.current[s]] : null;
        briefs[s] = this.assetBrief(a);
        if (a && a.exifOrientation !== 1) oriented++;
      }
      return {
        orderId: o.orderId, partId: o.partId, seq: o.seq,
        name: p.name, code: p.code, location: p.location,
        category: p.category, categoryName: p.categoryName, narrow: !!p.narrow,
        pairId: p.pairId, pairRole: p.pairRole, accent: p.accent,
        status: o.status,
        acceptedAt: acc?.at || null, acceptedStationId: acc?.stationId || null,
        acceptanceId: o.acceptanceId,
        latestSheetId: o.latestSheetId, sheetCount: o.sheetIds.length,
        missingSlots: o.missingSlots, gapCount: o.gapReportIds.length,
        orientationCount: oriented,
        slots: {
          front: briefs.front ? { assetId: briefs.front.assetId, exifOrientation: briefs.front.exifOrientation } : null,
          detail: briefs.detail ? { assetId: briefs.detail.assetId, exifOrientation: briefs.detail.exifOrientation } : null,
          recheck: briefs.recheck ? { assetId: briefs.recheck.assetId, exifOrientation: briefs.recheck.exifOrientation } : null,
        },
      };
    }).filter((r) => {
      if (query) {
        const hay = `${r.orderId} ${r.partId} ${r.name} ${r.code} ${r.location} ${r.categoryName} ${r.pairId || ''}`.toLowerCase();
        if (!hay.includes(query)) return false;
      }
      switch (chip) {
        case 'pending': return r.status === 'pending';
        case 'accepted': return r.status === 'accepted';
        case 'signed': return r.status === 'signed';
        case 'missing': return r.missingSlots.length > 0;
        case 'orientation': return r.orientationCount > 0;
        case 'pair': return !!r.pairId;
        default: return true;
      }
    });
  }

  orderDetail(orderId) {
    const o = this.order(orderId);
    const p = this.partByPartId(o.partId);
    const acceptance = o.acceptanceId ? this.db.acceptances.find((a) => a.acceptanceId === o.acceptanceId) : null;
    const slots = {};
    for (const s of SLOTS) {
      const versions = Object.values(this.db.assets)
        .filter((a) => a.orderId === o.orderId && a.slot === s)
        .sort((a, b) => b.version - a.version || (b.ingestedAt || '').localeCompare(a.ingestedAt || ''));
      slots[s] = {
        currentAssetId: o.current[s],
        current: this.assetBrief(o.current[s] ? this.db.assets[o.current[s]] : null),
        versions: versions.map((a) => this.assetBrief(a)),
      };
    }
    return {
      order: {
        orderId: o.orderId, partId: o.partId, seq: o.seq, status: o.status,
        acceptanceId: o.acceptanceId, latestSheetId: o.latestSheetId,
        sheetIds: o.sheetIds, missingSlots: o.missingSlots, gapReportIds: o.gapReportIds,
      },
      part: p,
      acceptance: acceptance || null,
      slots,
      gaps: this.db.gaps.filter((g) => g.orderId === o.orderId),
      sheets: this.db.sheets.filter((s) => s.orderId === o.orderId).map((s) => this.sheetSummary(s)),
      stations: this.catalog.stations,
    };
  }

  sheetSummary(s) {
    return {
      sheetId: s.sheetId, orderId: s.orderId, partId: s.partId,
      partName: s.partName, partCode: s.partCode, location: s.location,
      status: s.status, revision: s.revision, rootId: s.rootId, revisionOf: s.revisionOf,
      stationId: s.stationId, channel: s.channel, signedAt: s.signedAt,
      choiceHash: s.choiceHash, imageCount: s.images.length,
      orientedCount: s.images.filter((i) => i.exifOrientation !== 1).length,
      confirmationCount: s.confirmations.length,
    };
  }

  listSheets() {
    return this.db.sheets.slice().sort((a, b) => b.signedAt.localeCompare(a.signedAt))
      .map((s) => this.sheetSummary(s));
  }

  sheetDetail(sheetId) {
    const s = this.db.sheets.find((x) => x.sheetId === sheetId);
    if (!s) throw new ApiError(404, 'SHEET_NOT_FOUND', `对照单不存在：${sheetId}`);
    return s;
  }

  publicState() {
    return { counts: this.bootstrap().counts, orders: this.listOrders({}), sheets: this.listSheets() };
  }

  // ---------- 写操作 ----------
  accept(orderId, stationId, channel = 'pointer') {
    const o = this.order(orderId);
    if (o.acceptanceId) {
      const acc = this.db.acceptances.find((a) => a.acceptanceId === o.acceptanceId);
      return { acceptance: acc, duplicated: true };
    }
    this.db.seq.acceptance++;
    const acc = {
      acceptanceId: `ACC-${String(this.db.seq.acceptance).padStart(4, '0')}`,
      orderId: o.orderId, partId: o.partId,
      stationId: stationId || 'ST-WS-01',
      channel, at: new Date().toISOString(),
    };
    this.db.acceptances.push(acc);
    o.acceptanceId = acc.acceptanceId;
    if (o.status === 'pending') o.status = 'accepted';
    this.addEvent('accept', { orderId: o.orderId, acceptanceId: acc.acceptanceId, stationId: acc.stationId });
    this.save();
    return { acceptance: acc, duplicated: false };
  }

  _writePhotoFiles(photo, sha) {
    const ext = photo.ext;
    const blobName = `${sha}.${ext}`;
    writeFileSync(join(this.blobDir, blobName), photo.image);
    writeFileSync(join(this.thumbDir, `${sha}.jpg`), photo.thumb);
    return `/media/blob/${blobName}`;
  }

  _makeRuntimeAsset({ orderId, slot, source, stationId, lifecycle, orientation, note }) {
    const o = this.order(orderId);
    const p = this.partByPartId(o.partId);
    const existing = Object.values(this.db.assets).filter((a) => a.orderId === orderId && a.slot === slot);
    const version = existing.reduce((m, a) => Math.max(m, a.version || 1), 0) + 1;
    const seq = o.seq;
    const seed = (Date.now() ^ crypto.randomBytes(4).readUInt32BE(0)) >>> 0;
    const useOri = orientation ?? ([1, 1, 6, 8][(version + seq) % 4]);
    const serial = `SN${String(seq).padStart(3, '0')}${slotCode(slot)}V${String(version).padStart(2, '0')}`;
    const photo = producePhoto({
      narrow: !!p.narrow, slot, code: p.code, orderNo: String(seq).padStart(3, '0'),
      location: p.location, category: p.category, accent: p.accent, serial,
      orientation: useOri, seed,
    });
    const url = this._writePhotoFiles(photo, photo.sha256);
    const asset = {
      assetId: `img_${photo.sha256.slice(0, 16)}`,
      sha256: photo.sha256, ext: photo.ext, url,
      thumbUrl: `/media/thumb/${photo.sha256}.jpg`,
      slot, orderId, partId: o.partId,
      version, seq: version,
      width: photo.width, height: photo.height,
      readerWidth: photo.readerWidth, readerHeight: photo.readerHeight,
      exifOrientation: photo.exifOrientation, readerRotationDeg: photo.readerRotationDeg,
      source, stationId, lifecycle,
      batchId: source === 'late-arrival' ? `LATE-${Date.now()}` : `RECAP-${Date.now()}`,
      capturedAt: new Date().toISOString(), ingestedAt: new Date().toISOString(),
      serial, note: note || null,
    };
    if (this.db.assets[asset.assetId]) {
      // 极小概率哈希碰撞（内容相同）——复用并提示
      return this.db.assets[asset.assetId];
    }
    this.db.assets[asset.assetId] = asset;
    return asset;
  }

  recapture(orderId, slot, stationId, orientation) {
    if (!SLOTS.includes(slot)) throw new ApiError(400, 'BAD_SLOT', `未知槽位：${slot}`);
    const o = this.order(orderId);
    const asset = this._makeRuntimeAsset({
      orderId, slot, source: 'recapture', stationId: stationId || 'ST-WS-03',
      lifecycle: 'current', orientation,
    });
    const prevId = o.current[slot];
    if (prevId && prevId !== asset.assetId && this.db.assets[prevId]) {
      this.db.assets[prevId].lifecycle = 'superseded';
    }
    o.current[slot] = asset.assetId;
    this.addEvent('recapture', { orderId, slot, assetId: asset.assetId, prevAssetId: prevId, stationId });
    this.save();
    return { asset: this.assetBrief(asset), detail: this.orderDetail(orderId) };
  }

  lateArrival(orderId, slot, fromStationId) {
    if (!SLOTS.includes(slot)) throw new ApiError(400, 'BAD_SLOT', `未知槽位：${slot}`);
    this.order(orderId);
    const asset = this._makeRuntimeAsset({
      orderId, slot, source: 'late-arrival',
      stationId: fromStationId || 'ST-WS-OLD', lifecycle: 'late',
      note: '旧工位上传队列延迟到达，未被新工位采用',
    });
    this.addEvent('late-arrival', { orderId, slot, assetId: asset.assetId, fromStationId: asset.stationId });
    this.save();
    return { asset: this.assetBrief(asset), detail: this.orderDetail(orderId) };
  }

  adopt(orderId, assetId, stationId) {
    const o = this.order(orderId);
    const a = this.asset(assetId);
    if (a.orderId !== orderId) throw new ApiError(409, 'CROSS_ORDER', '不能采用其他工单的图像');
    const slot = a.slot;
    const curId = o.current[slot];
    if (curId && curId !== assetId && this.db.assets[curId]) {
      this.db.assets[curId].lifecycle = 'superseded';
    }
    a.lifecycle = 'current';
    o.current[slot] = assetId;
    this.addEvent('adopt', { orderId, slot, assetId, stationId });
    this.save();
    return { asset: this.assetBrief(a), detail: this.orderDetail(orderId) };
  }

  addGap(orderId, missingSlots, stationId, note) {
    const o = this.order(orderId);
    const slots = Array.isArray(missingSlots) ? missingSlots.filter((s) => SLOTS.includes(s)) : [];
    if (!slots.length) throw new ApiError(400, 'BAD_GAP', '缺少至少一个缺照槽位');
    this.db.seq.gap++;
    const g = {
      gapId: `GAP-${String(this.db.seq.gap).padStart(4, '0')}`,
      orderId: o.orderId, partId: o.partId, missingSlots: slots,
      stationId: stationId || 'ST-WS-01', note: note || '',
      status: 'open', at: new Date().toISOString(),
    };
    this.db.gaps.push(g);
    o.gapReportIds.push(g.gapId);
    this.addEvent('gap', { orderId, gapId: g.gapId, missingSlots: slots });
    this.save();
    return g;
  }

  signSheet(input) {
    const { orderId, stationId, channel = 'pointer', slots: chosenSlots, idempotencyKey, viewport, orientation } = input;
    const o = this.order(orderId);
    if (!o.acceptanceId) {
      throw new ApiError(409, 'NOT_ACCEPTED', '该工单尚未完成接单确认，不能开具对照单');
    }
    // 幂等键：同一确认意图重试（键盘/触摸/旋转后重复确认）返回同一笔单
    if (idempotencyKey) {
      const byKey = this.db.sheets.find((s) => s.idemKey === idempotencyKey);
      if (byKey) {
        this._appendConfirmation(byKey, { channel, stationId, viewport, orientation });
        this.save();
        return { sheet: byKey, duplicated: true };
      }
    }
    const chosen = {};
    const missing = [];
    for (const s of SLOTS) {
      const assetId = (chosenSlots && chosenSlots[s]) || o.current[s];
      if (!assetId) { missing.push(s); continue; }
      const a = this.db.assets[assetId];
      if (!a) throw new ApiError(400, 'ASSET_NOT_FOUND', `图像身份不存在：${assetId}`);
      if (a.orderId !== o.orderId || a.partId !== o.partId) {
        throw new ApiError(409, 'CROSS_PART_IMAGE',
          `对照单拒绝引用其他零件的图像：${a.assetId} 属于 ${a.partId}，本单确认零件为 ${o.partId}`);
      }
      chosen[s] = a;
    }
    if (missing.length) {
      throw new ApiError(422, 'MISSING_PHOTOS', `缺少必需照片槽位：${missing.map((s) => SLOT_ZH[s]).join('、')}，不能签发对照单`,
        { missingSlots: missing });
    }
    const choiceHash = crypto.createHash('sha256')
      .update([o.orderId, ...SLOTS.map((s) => chosen[s].assetId)].join('|')).digest('hex');
    const sameChoice = this.db.sheets.find((s) => s.orderId === o.orderId && s.choiceHash === choiceHash && s.status === 'signed');
    if (sameChoice) {
      this._appendConfirmation(sameChoice, { channel, stationId, viewport, orientation });
      this.save();
      return { sheet: sameChoice, duplicated: true };
    }
    const prev = this.db.sheets.filter((s) => s.orderId === o.orderId).sort((a, b) => b.revision - a.revision)[0] || null;
    this.db.seq.sheet++;
    const sheetId = `CMP-${this.catalog.batchDate.replaceAll('-', '')}-${String(this.db.seq.sheet).padStart(4, '0')}`;
    const p = this.partByPartId(o.partId);
    const now = new Date().toISOString();
    const sheet = {
      sheetId,
      schema: 1,
      status: 'signed',
      sheetKind: 'photo-compare',
      orderId: o.orderId,
      partId: o.partId,
      partName: p.name,
      partCode: p.code,
      location: p.location,
      pairId: p.pairId || null,
      acceptanceId: o.acceptanceId,
      stationId: stationId || (this.db.acceptances.find((a) => a.acceptanceId === o.acceptanceId)?.stationId) || 'ST-WS-01',
      channel,
      idemKey: idempotencyKey || null,
      choiceHash,
      revision: prev ? prev.revision + 1 : 1,
      rootId: prev ? prev.rootId : sheetId,
      revisionOf: prev ? prev.sheetId : null,
      createdAt: now,
      signedAt: now,
      images: SLOTS.map((s) => this.lockedRef(s, chosen[s])),
      confirmations: [{ at: now, channel, stationId: stationId || null, viewport: viewport || null, orientation: orientation || null }],
    };
    this.db.sheets.push(sheet);
    o.sheetIds.push(sheetId);
    o.latestSheetId = sheetId;
    o.status = 'signed';
    this.addEvent('sign', { orderId, sheetId, choiceHash, revision: sheet.revision, channel });
    this.save();
    return { sheet, duplicated: false };
  }

  _appendConfirmation(sheet, { channel, stationId, viewport, orientation }) {
    sheet.confirmations.push({
      at: new Date().toISOString(), channel: channel || 'pointer',
      stationId: stationId || null, viewport: viewport || null, orientation: orientation || null,
    });
  }

  lockedRef(slot, a) {
    return {
      slot,
      slotLabelZh: { front: '正面', detail: '细部', recheck: '复验' }[slot],
      assetId: a.assetId, sha256: a.sha256, url: a.url, thumbUrl: a.thumbUrl, ext: a.ext,
      width: a.width, height: a.height, readerWidth: a.readerWidth, readerHeight: a.readerHeight,
      exifOrientation: a.exifOrientation, readerRotationDeg: a.readerRotationDeg,
      source: a.source, serial: a.serial, capturedAt: a.capturedAt,
      stationId: a.stationId, partId: a.partId, orderId: a.orderId,
    };
  }

  addEvent(type, data) {
    this.db.events.push({ at: new Date().toISOString(), type, ...data });
    if (this.db.events.length > 2000) this.db.events.splice(0, this.db.events.length - 2000);
  }
}

const SLOT_ZH = { front: '正面', detail: '细部', recheck: '复验' };
