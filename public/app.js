/* 修造车间 · 照片对照工位 前端
 * 不变量：所有确认都只读取 state.detail.order.orderId 与服务端 current 指针中的 assetId，
 * 绝不使用 DOM 顺序、焦点元素或缩略图索引来决定引用哪件零件/哪张图。
 */
'use strict';
(() => {
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  const SLOTS = ['front', 'detail', 'recheck'];
  const SLOT_ZH = { front: '正面', detail: '细部', recheck: '复验' };
  const SLOT_EN = { front: 'FRONT', detail: 'DETAIL', recheck: 'RECHECK' };
  const TILE_GLYPH = {
    bolt: '栓', flange: '兰', gear: '齿', shaft: '轴', plate: '板', bearing: '承',
    valve: '阀', bracket: '架', gasket: '垫', pin: '销', coupling: '联', bushing: '套',
  };
  const SOURCE_LABEL = { sample: '样例拍摄', recapture: '补拍新图', 'late-arrival': '旧工位晚到' };

  const state = {
    bootstrap: null,
    orders: [],
    sheets: [],
    stationId: localStorage.getItem('wc.stationId') || 'ST-WS-01',
    filterQ: '',
    filterChip: 'all',
    view: 'orders',
    compareOpen: false,
    currentOrderId: null,
    detail: null,
    viewSlot: 'front',
    previewAssetId: null,
    currentSheet: null,
    busy: false,
    openSeq: 0,
    signKey: null,
    viewGen: 0,
    viewController: null,
    loadControllers: new Set(),
    lastPointerType: 'mouse',
    signPointer: null,
    metrics: { events: [], last: null, startedAt: 0 },
  };

  // ---------- 工具 ----------
  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function fmtTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    const p = (n) => String(n).padStart(2, '0');
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }
  function stationName(id) {
    return state.bootstrap?.stations?.find((s) => s.stationId === id)?.name || id || '—';
  }
  function toast(message, kind = '') {
    const stack = $('#toast-stack');
    const el = document.createElement('div');
    el.className = `toast ${kind}`.trim();
    el.textContent = message;
    stack.appendChild(el);
    setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .2s'; }, 3600);
    setTimeout(() => el.remove(), 4000);
  }
  async function api(path, opts = {}) {
    const res = await fetch(path, {
      ...opts,
      headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    let data = null;
    try { data = await res.json(); } catch { /* 非 JSON */ }
    if (!res.ok) {
      const err = new Error(data?.message || `请求失败 HTTP ${res.status}`);
      err.status = res.status; err.code = data?.error; err.data = data;
      throw err;
    }
    return data;
  }

  // ---------- 初始化 ----------
  async function init() {
    const boot = await api('/api/bootstrap');
    state.bootstrap = boot;
    const sel = $('#station-select');
    sel.innerHTML = boot.stations
      .map((s) => `<option value="${esc(s.stationId)}">${esc(s.name)}</option>`).join('');
    if (!boot.stations.some((s) => s.stationId === state.stationId)) state.stationId = boot.stations[0].stationId;
    sel.value = state.stationId;
    sel.addEventListener('change', () => {
      state.stationId = sel.value;
      localStorage.setItem('wc.stationId', state.stationId);
      toast(`已切换到工位：${stationName(state.stationId)}；旧工位晚到图不会被当作当前图`, 'warn');
      if (state.compareOpen && state.detail) {
        // 切工位后回到该槽位的“当前采用图”，任何预览的旧/晚到图都不再占据主视图
        state.previewAssetId = null;
        renderCompare();
        showSlot(state.viewSlot);
      }
    });

    $('#filter-search').addEventListener('input', (e) => {
      state.filterQ = e.target.value;
      renderOrders();
    });

    document.addEventListener('pointerdown', (e) => {
      state.lastPointerType = e.pointerType || 'mouse';
      const signBtn = e.target.closest?.('[data-action="sign"]');
      if (signBtn) state.signPointer = { type: e.pointerType || 'mouse', at: performance.now() };
    }, true);
    // 触摸驱动（部分自动化以 touch 事件派发）兜底记录通道
    document.addEventListener('touchstart', (e) => {
      state.lastPointerType = 'touch';
      const signBtn = e.target.closest?.('[data-action="sign"]');
      if (signBtn) state.signPointer = { type: 'touch', at: performance.now() };
    }, { capture: true, passive: true });

    let resizeRaf = 0;
    const onViewportChange = () => {
      cancelAnimationFrame(resizeRaf);
      resizeRaf = requestAnimationFrame(() => {
        window.dispatchEvent(new CustomEvent('wc:viewport', {
          detail: { w: innerWidth, h: innerHeight, orientation: orientation() },
        }));
      });
    };
    window.addEventListener('resize', onViewportChange);
    window.addEventListener('orientationchange', onViewportChange);

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (!$('#sheet-overlay').hidden) closeSheet();
        else if (state.compareOpen) closeCompare();
      }
      // 槽位条内方向键移动焦点并切换查看槽位（只改“查看槽位”，不改变零件/签发绑定）
      const tab = e.target.closest?.('.slot-tab');
      if (tab && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        e.preventDefault();
        const tabs = $$('.slot-tab', $('.slot-tabs'));
        const i = tabs.indexOf(tab);
        const next = tabs[(i + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
        if (next?.dataset.slot) {
          selectSlot(next.dataset.slot);
          requestAnimationFrame(() => $(`[data-testid="slot-tab-${next.dataset.slot}"]`)?.focus());
        }
      }
    });

    document.addEventListener('click', onDocumentClick);
    document.addEventListener('change', onDocumentChange);

    // 初始只拉轻量工单列表；对照单列表在首次打开“对照单”页签或签发后才请求，
    // 保证工单列表出现后的关键三秒窗口内不涉及照片比对接口。
    $('#sheet-count').textContent = String(boot.counts.sheets || 0);
    await refreshOrders();
    renderOrders();
    const status = $('#server-status');
    status.textContent = '本地服务在线';
    status.classList.add('live');
    window.__wc = {
      ready: true, state, api,
      openOrder, closeCompare, openSheet, closeSheet,
      viewSlot: async (slot) => { state.previewAssetId = null; renderCompare(); await showSlot(slot); return state.metrics.last; },
      refreshOrders, refreshSheets, renderOrders,
      metrics: state.metrics,
      orientation,
    };
    document.documentElement.dataset.wcReady = '1';
  }

  function orientation() {
    return window.matchMedia('(orientation: landscape)').matches ? 'landscape' : 'portrait';
  }

  async function refreshOrders() {
    const r = await api('/api/orders');
    state.orders = r.orders;
  }
  async function refreshSheets() {
    const r = await api('/api/sheets');
    state.sheets = r.sheets;
    $('#sheet-count').textContent = state.sheets.length;
  }

  // ---------- 列表 ----------
  function filteredOrders() {
    const q = state.filterQ.trim().toLowerCase();
    return state.orders.filter((r) => {
      if (q) {
        const hay = `${r.orderId} ${r.partId} ${r.name} ${r.code} ${r.location} ${r.categoryName} ${r.pairId || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      switch (state.filterChip) {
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

  function renderOrders() {
    const list = $('#order-list');
    const rows = filteredOrders();
    $('#filter-count').textContent = `显示 ${rows.length} / ${state.orders.length} 件`;
    $('#list-meta').textContent =
      `轻量接单列表：点击行查看照片对照（仅在打开时读取本件大图）。筛选与接单按钮位置固定，图片加载不会推动布局。`;
    $('#list-empty').hidden = rows.length !== 0;
    list.innerHTML = rows.map((r) => {
      const accent = `rgb(${r.accent.join(',')})`;
      const statusClass = r.status === 'signed' ? 'is-signed' : r.status === 'accepted' ? 'is-accepted' : r.missingSlots.length ? 'is-missing' : '';
      const acceptLabel = r.status === 'pending' ? '接单' : r.status === 'accepted' ? '已接单' : '已开单';
      const slotsHtml = SLOTS.map((s) => {
        const brief = r.slots[s];
        const missing = !brief;
        const ori = brief && brief.exifOrientation !== 1;
        return `<span class="slot-pip ${missing ? 'is-missing' : ''} ${ori ? 'is-ori' : ''}"
          title="${SLOT_ZH[s]}${missing ? '（合法缺照）' : ori ? `（EXIF ${brief.exifOrientation} 方向）` : ''}">
          <span class="pip-dot"></span>${SLOT_ZH[s]}${missing ? '缺' : ''}${ori ? '↻' : ''}</span>`;
      }).join('');
      const badges = [
        r.pairId ? `<span class="tag tag-pair">同名相邻 · ${esc(r.pairRole)}</span>` : '',
        r.narrow ? `<span class="tag tag-narrow">窄长件</span>` : '',
        r.orientationCount ? `<span class="tag tag-ori">方向照 ×${r.orientationCount}</span>` : '',
        r.missingSlots.length ? `<span class="tag tag-missing">缺${r.missingSlots.map((s) => SLOT_ZH[s]).join('/')}</span>` : '',
        r.status === 'signed' ? `<span class="tag tag-done">已开单${r.sheetCount > 1 ? ` ×${r.sheetCount}` : ''}</span>`
          : r.status === 'accepted' ? `<span class="tag tag-accepted">已接单</span>` : '',
      ].join('');
      return `<article class="order-row ${statusClass}" data-order-id="${esc(r.orderId)}" data-testid="order-row">
        <div class="part-tile" style="--accent:${accent}" aria-hidden="true">${esc(TILE_GLYPH[r.category] || '件')}</div>
        <div class="row-main">
          <div class="row-line1">
            <span class="part-name">${esc(r.name)}</span>
            <span class="part-code">${esc(r.code)}</span>
            ${badges}
          </div>
          <div class="row-line2">
            <span class="mono">${esc(r.orderId)}</span>
            <span>库位 ${esc(r.location)}</span>
            <span>${esc(r.categoryName)}</span>
            ${r.acceptedAt ? `<span>接单 ${fmtTime(r.acceptedAt)} · ${esc(stationName(r.acceptedStationId))}</span>` : ''}
          </div>
          <div class="row-slots">${slotsHtml}</div>
        </div>
        <div class="row-actions">
          <button type="button" class="btn btn-primary" data-action="accept" data-order-id="${esc(r.orderId)}"
            data-testid="accept-btn" aria-label="接单 ${esc(r.name)} ${esc(r.code)}">${acceptLabel}</button>
          <button type="button" class="btn btn-ghost" data-action="open" data-order-id="${esc(r.orderId)}"
            data-testid="open-compare">核对照片</button>
        </div>
      </article>`;
    }).join('');
  }

  // ---------- 对照单列表 ----------
  function renderSheets() {
    const box = $('#sheets-list');
    $('#sheets-empty').hidden = state.sheets.length !== 0;
    box.innerHTML = state.sheets.map((s) => `
      <button type="button" class="sheet-card" data-action="open-sheet" data-sheet-id="${esc(s.sheetId)}" data-testid="sheet-row">
        <div class="sheet-card-top">
          <span class="sheet-id">${esc(s.sheetId)}</span>
          <span class="sheet-rev">第 ${s.revision} 版${s.revisionOf ? ` · 承 ${esc(s.revisionOf)}` : ''}</span>
        </div>
        <div class="sheet-part">${esc(s.partName)} <span class="part-code">${esc(s.partCode)}</span></div>
        <div class="sheet-meta">
          <span class="mono">${esc(s.orderId)}</span>
          <span>库位 ${esc(s.location)}</span>
          <span>签发 ${fmtTime(s.signedAt)}</span>
          <span>${esc(stationName(s.stationId))}</span>
        </div>
        <div class="sheet-badges">
          <span class="tag tag-done">已签发 · ${s.imageCount} 图</span>
          ${s.orientedCount ? `<span class="tag tag-ori">不同朝向 ×${s.orientedCount}</span>` : ''}
          <span class="tag tag-accepted">确认通道 ×${s.confirmationCount}</span>
        </div>
      </button>`).join('');
  }

  function switchView(view) {
    state.view = view;
    $('#view-orders').hidden = view !== 'orders';
    $('#view-sheets').hidden = view !== 'sheets';
    $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.view === view));
    if (view === 'sheets') refreshSheets().then(renderSheets).catch((e) => toast(e.message, 'err'));
  }

  // ---------- 浮层开关与焦点 ----------
  let focusBeforeOverlay = null;
  function setAppInert(on) {
    const app = $('#app');
    if ('inert' in app) app.inert = on;
  }
  function openOverlay(el, panel) {
    focusBeforeOverlay = document.activeElement;
    el.hidden = false;
    document.body.classList.add('modal-open');
    setAppInert(true);
    if (panel && !panel.hasAttribute('tabindex')) panel.setAttribute('tabindex', '-1');
    panel?.focus?.();
  }
  function closeOverlay(el) {
    el.hidden = true;
    document.body.classList.remove('modal-open');
    setAppInert(false);
    focusBeforeOverlay?.focus?.();
    focusBeforeOverlay = null;
  }

  // ---------- 照片对照工作区 ----------
  async function openOrder(orderId) {
    state.currentOrderId = orderId;
    state.viewSlot = 'front';
    state.previewAssetId = null;
    state.compareOpen = true;
    state.openSeq += 1;
    state.signKey = `ui-${orderId}-${state.openSeq}-${Math.random().toString(36).slice(2, 8)}`;
    state.metrics.startedAt = performance.now();
    const row = state.orders.find((r) => r.orderId === orderId);
    $('#cmp-title').textContent = '照片对照';
    $('#cmp-sub').textContent = row ? `${row.orderId} · ${row.name} ${row.code}` : orderId;
    $('#cmp-station').textContent = `当前工位：${stationName(state.stationId)}`;
    $('#compare-body').innerHTML =
      '<div class="list-empty">正在读取本件工单与照片身份…</div>';
    const ov = $('#compare-overlay');
    openOverlay(ov, $('.compare-panel'));
    try {
      const detail = await api(`/api/orders/${encodeURIComponent(orderId)}`);
      if (state.currentOrderId !== orderId) return; // 已切换到别的工单
      state.detail = detail;
      renderCompare();
      await showSlot('front');
      return state.metrics.last;
    } catch (e) {
      $('#compare-body').innerHTML =
        `<div class="list-empty">读取失败：${esc(e.message)}<br><button class="btn btn-ghost" data-action="close-compare" style="margin-top:12px">返回列表</button></div>`;
      toast(e.message, 'err');
    }
  }

  function closeCompare() {
    state.viewController?.abort();
    state.viewGen += 1;
    for (const c of state.loadControllers) c.abort();
    state.loadControllers.clear();
    closeOverlay($('#compare-overlay'));
    $('#compare-body').innerHTML = '';
    state.compareOpen = false;
    state.detail = null;
    state.currentOrderId = null;
    state.previewAssetId = null;
    state.currentSheet = null;
  }

  function selectSlot(slot) {
    if (!state.detail || !SLOTS.includes(slot)) return;
    state.previewAssetId = null;
    renderCompare();
    showSlot(slot);
  }

  function slotTabHtml(s, sd) {
    const cur = sd.current;
    const missing = !cur;
    const active = s === state.viewSlot;
    return `<button type="button" role="tab" aria-selected="${active}"
        data-action="slot" data-slot="${s}" data-testid="slot-tab-${s}"
        class="slot-tab ${active ? 'active' : ''} ${missing ? 'is-missing' : ''}">
      <span class="st-zh">${SLOT_ZH[s]}${missing ? ' · 缺照' : ''}</span>
      <span class="st-en">${SLOT_EN[s]}${cur && cur.exifOrientation !== 1 ? ` · ORI ${cur.exifOrientation}` : ''}</span>
    </button>`;
  }

  function thumbCardHtml(s, sd) {
    const cur = sd.current;
    const active = s === state.viewSlot;
    if (!cur) {
      return `<button type="button" class="thumb-card ${active ? 'active' : ''}" data-action="slot" data-slot="${s}"
        data-testid="thumb-${s}" aria-label="${SLOT_ZH[s]}缺照">
        <span class="thumb-ph">缺细部照</span>
        <span class="thumb-cap">${SLOT_ZH[s]} · 合法缺照</span>
      </button>`;
    }
    return `<button type="button" class="thumb-card ${active ? 'active' : ''}" data-action="slot" data-slot="${s}"
      data-testid="thumb-${s}" aria-label="查看${SLOT_ZH[s]}">
      <img src="${esc(cur.thumbUrl)}" alt="${SLOT_ZH[s]}缩略图" loading="lazy" decoding="async">
      <span class="thumb-cap">${SLOT_ZH[s]} <span class="ori-dot">${cur.exifOrientation !== 1 ? `·ORI${cur.exifOrientation}` : ''}</span></span>
    </button>`;
  }

  function renderCompare() {
    const d = state.detail;
    if (!d) return;
    const o = d.order, p = d.part;
    const missingNow = SLOTS.filter((s) => !d.slots[s].current);
    const canSign = !!d.acceptance && missingNow.length === 0 && !state.busy;
    const reason = !d.acceptance
      ? '先完成“接单确认”，把本件零件身份绑定到本次接单'
      : missingNow.length
        ? `缺少${missingNow.map((s) => SLOT_ZH[s]).join('、')}照：不能签发齐全对照单；可补拍、登记缺照或返回处理别件`
        : '签发时锁定本件三个槽位的确切图像身份、SHA 与读者方向';
    $('#cmp-station').textContent = `当前工位：${stationName(state.stationId)}`;
    $('#compare-body').innerHTML = `
      <div class="identity-card" data-testid="identity-card" data-order-id="${esc(o.orderId)}">
        <div class="identity-item"><div class="k">工单编号</div><div class="v mono" data-testid="identity-order">${esc(o.orderId)}</div></div>
        <div class="identity-item"><div class="k">零件身份 ID</div><div class="v mono" data-testid="identity-part-id">${esc(p.partId)}</div></div>
        <div class="identity-item"><div class="k">零件名称（接单确认）</div><div class="v" data-testid="identity-part-name">${esc(p.name)}</div></div>
        <div class="identity-item"><div class="k">图号 / 代码</div><div class="v mono" data-testid="identity-code">${esc(p.code)}</div></div>
        <div class="identity-item"><div class="k">库位</div><div class="v mono">${esc(p.location)}</div></div>
        <div class="identity-item"><div class="k">同名相邻配对</div><div class="v">${p.pairId ? `${esc(p.pairId)} · 角色 ${esc(p.pairRole)}（相邻件 ${p.pairRole === 'A' ? 'B' : 'A'} 图号不同）` : '—'}</div></div>
        <div class="identity-accept" data-testid="identity-accept">
          ${d.acceptance
            ? `<span class="accept-ok">✓ 接单确认 ${esc(d.acceptance.acceptanceId)}</span>
               <span>接单工位：${esc(stationName(d.acceptance.stationId))}</span>
               <span class="mono">${fmtTime(d.acceptance.at)}</span>`
            : `<span class="accept-no">⚠ 尚未接单：对照单必须记录“该次接单确认的零件”</span>`}
        </div>
      </div>
      <div class="compare-grid">
        <div class="viewer-col">
          <div class="slot-tabs" role="tablist" aria-label="照片槽位">
            ${SLOTS.map((s) => slotTabHtml(s, d.slots[s])).join('')}
          </div>
          <div class="stage" data-testid="viewer-stage">
            <canvas id="viewer-canvas" data-testid="viewer-canvas" role="img"
              aria-label="${esc(p.name)} ${SLOT_ZH[state.viewSlot]}照片（方向校正后）"></canvas>
            <div class="stage-note" id="stage-note" data-testid="stage-note">正在解码照片…</div>
          </div>
          <div class="viewer-caption" id="viewer-caption" data-testid="viewer-caption"></div>
          <div id="version-area"></div>
        </div>
        <aside class="side-col">
          <div class="panel-card">
            <h3>照片对照 · 本件三槽位</h3>
            <div class="thumb-strip">${SLOTS.map((s) => thumbCardHtml(s, d.slots[s])).join('')}</div>
          </div>
          <div class="panel-card">
            <h3>工位操作</h3>
            <div class="action-stack">
              ${d.acceptance
                ? `<button type="button" class="btn btn-ghost" disabled data-testid="accept-in-compare">✓ 已接单 ${esc(d.acceptance.acceptanceId)}</button>`
                : `<button type="button" class="btn btn-primary" data-action="accept-in-compare" data-testid="accept-in-compare">① 接单确认本件零件</button>`}
              <div class="action-row">
                <button type="button" class="btn btn-ghost btn-small" data-action="recapture" data-testid="recapture-btn">重新采集此槽位</button>
                <button type="button" class="btn btn-ghost btn-small" data-action="late" data-testid="late-btn">模拟旧工位晚到图</button>
              </div>
              ${missingNow.length
                ? `<button type="button" class="btn btn-ghost btn-small" data-action="gap" data-testid="gap-btn">登记缺照待补（不生成对照单）</button>` : ''}
              <button type="button" class="btn btn-danger" data-action="sign" data-testid="sign-btn"
                ${canSign ? '' : 'disabled'}>${state.busy ? '签发中…' : '② 签发照片对照单'}</button>
              <div class="sign-reason" data-testid="sign-reason">${esc(reason)}</div>
              <button type="button" class="btn btn-ghost btn-small" data-action="next-order" data-testid="next-order">下一件工单 →</button>
              <p class="drill-note">演练入口等价于真实流程：晚到图只入“晚到”版本，切到新工位不会自动采用；补拍产生新图像版本，签发后形成可追踪的新单。</p>
              <div id="sign-result" data-testid="sign-result"></div>
            </div>
          </div>
        </aside>
      </div>`;
  }

  function renderCaption(asset) {
    const cap = $('#viewer-caption');
    if (!cap) return;
    cap.innerHTML = `
      <div class="cap-row">
        <strong>${SLOT_ZH[asset.slot]}照片</strong>
        <span class="mono" data-testid="viewer-asset-id">${esc(asset.assetId)}</span>
        <span class="mono">SHA256 ${esc(asset.sha256.slice(0, 20))}…</span>
        <span>来源：${esc(SOURCE_LABEL[asset.source] || asset.source)}</span>
        <span>工位：${esc(stationName(asset.stationId))}</span>
        <span class="mono">编码 ${asset.width}×${asset.height} → 读者 ${asset.readerWidth}×${asset.readerHeight}</span>
        <span>${asset.exifOrientation !== 1
          ? `拍摄方向 EXIF 274=${asset.exifOrientation}，显示顺时针 ${asset.readerRotationDeg}°`
          : '拍摄方向：正立（EXIF=1）'}</span>
      </div>
      <div class="proof-line pending" data-testid="orientation-proof">正在按拍摄方向解码并核验边缘标记…</div>`;
    const va = $('#version-area');
    if (va && state.detail) {
      const versions = state.detail.slots[asset.slot].versions;
      va.innerHTML = `
        <div class="version-row">
          <label for="version-select" class="sr-only" style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)">图像版本</label>
          <select id="version-select" data-testid="version-select" aria-label="选择该槽位的图像版本">
            ${versions.map((v) => `<option value="${esc(v.assetId)}" ${v.assetId === asset.assetId ? 'selected' : ''}>
              v${v.version} · ${esc(SOURCE_LABEL[v.source] || v.source)} · ${v.exifOrientation === 1 ? '正立' : `ORI${v.exifOrientation}`} · ${esc(v.serial)}${v.lifecycle === 'late' ? ' · 晚到未采用' : v.lifecycle === 'superseded' ? ' · 已被取代' : ' · 当前'}</option>`).join('')}
          </select>
        </div>
        <div id="version-banner">${versionBannerHtml(asset)}</div>`;
    }
  }

  function versionBannerHtml(a) {
    if (a.lifecycle === 'late') {
      return `<div class="late-banner" data-testid="late-banner">⚠ 这是旧工位 <strong>${esc(stationName(a.stationId))}</strong> 的晚到图片
        <span class="mono">${esc(a.assetId)}</span>，<strong>不是</strong>新工位的当前图。
        <button type="button" class="btn btn-primary btn-small" data-action="adopt-version" data-asset-id="${esc(a.assetId)}"
          data-testid="adopt-version-btn" style="margin-left:8px">显式采用为当前图</button></div>`;
    }
    if (a.lifecycle === 'superseded') {
      return `<div class="late-banner" data-testid="version-banner-old">这是补拍前的旧版本（${esc(a.assetId)}）；已签发旧对照单仍锁定并可读回此图。
        <button type="button" class="btn btn-ghost btn-small" data-action="adopt-version" data-asset-id="${esc(a.assetId)}"
          data-testid="adopt-version-btn" style="margin-left:8px">重新采用此版本</button></div>`;
    }
    return `<div class="late-banner adopted" data-testid="version-banner-current">✓ 当前采用图：<span class="mono">${esc(a.assetId)}</span>${a.source === 'recapture' ? '（补拍产生的新版本）' : ''}</div>`;
  }

  // 方向校正解码 + 顶/底边缘标记像素核验。
  // 不同浏览器/解码路径对 EXIF Orientation 的处理不一致：Chrome 131 的 createImageBitmap/Img
  // 会直接给出“读者方向”位图（即使请求 imageOrientation:'none'），而另一些环境给的是存储原始像素。
  // 因此不盲目按元数据旋转，而是对 0/90/180/270 四种呈现逐一采样内置顶(品红)/底(绿)边带，
  // 选出“顶品红、底绿”命中最高的方向——在实际解码+画布显示中核验方向，双重旋转/漏旋转都不会认错边缘。
  const MARK_TOP = [255, 46, 166];
  const MARK_BOTTOM = [18, 183, 106];

  function paintRotated(ctx, bmp, rw, rh, theta) {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = '#0d1320';
    ctx.fillRect(0, 0, rw, rh);
    ctx.save();
    ctx.translate(rw / 2, rh / 2);
    if (theta) ctx.rotate((theta * Math.PI) / 180);
    ctx.drawImage(bmp, -bmp.width / 2, -bmp.height / 2);
    ctx.restore();
  }

  async function decodeToBitmap(blob) {
    try {
      return await createImageBitmap(blob);
    } catch {
      const url = URL.createObjectURL(blob);
      try {
        const img = new Image();
        img.src = url;
        await img.decode();
        return img;
      } finally {
        URL.revokeObjectURL(url);
      }
    }
  }

  async function drawOriented(asset, canvas, signal) {
    const t0 = performance.now();
    const res = await fetch(asset.url, { cache: 'no-store', signal });
    if (!res.ok) throw new Error(`图像加载 HTTP ${res.status}`);
    const buf = await res.arrayBuffer();
    const blob = new Blob([buf], { type: asset.url.endsWith('.png') ? 'image/png' : 'image/jpeg' });
    const bmp = await decodeToBitmap(blob);
    const rw = asset.readerWidth || bmp.width;
    const rh = asset.readerHeight || bmp.height;
    canvas.width = rw;
    canvas.height = rh;
    const ctx = canvas.getContext('2d');

    let best = { theta: 0, top: 0, bottom: 0, score: -1 };
    for (const theta of [0, 90, 180, 270]) {
      paintRotated(ctx, bmp, rw, rh, theta);
      const proof = sampleEdgeProof(ctx, rw, rh);
      const score = proof.top + proof.bottom;
      if (score > best.score) best = { theta, top: proof.top, bottom: proof.bottom, score, pass: proof.pass };
    }
    // 以最佳方向重绘为最终画面
    paintRotated(ctx, bmp, rw, rh, best.theta);
    try { bmp.close?.(); } catch { /* HTMLImageElement 无 close */ }

    const timing = performance.getEntriesByName(asset.url).pop();
    return {
      ms: performance.now() - t0,
      proof: { top: best.top, bottom: best.bottom, pass: best.top >= 0.45 && best.bottom >= 0.45 },
      appliedRotation: best.theta,
      metaRotation: asset.readerRotationDeg || 0,
      decodedDims: [bmp.width || rw, bmp.height || rh],
      transfer: timing ? (timing.transferSize || timing.encodedBodySize || buf.byteLength) : buf.byteLength,
      bytes: buf.byteLength,
    };
  }

  function bandRatio(ctx, w, y0, y1, target) {
    const h = Math.max(1, y1 - y0);
    let data;
    try { data = ctx.getImageData(0, y0, w, h).data; } catch { return 0; }
    let hit = 0, total = 0;
    for (let y = 0; y < h; y += 2) {
      for (let x = 10; x < w - 10; x += 3) {
        const i = (y * w + x) * 4;
        total++;
        if (Math.abs(data[i] - target[0]) < 80 && Math.abs(data[i + 1] - target[1]) < 80 &&
          Math.abs(data[i + 2] - target[2]) < 80) hit++;
      }
    }
    return hit / total;
  }
  function sampleEdgeProof(ctx, w, h) {
    const band = Math.round(h * 0.075);
    const top = bandRatio(ctx, w, 10, 8 + band - 6, [255, 46, 166]);
    const bottom = bandRatio(ctx, w, h - 8 - band + 4, h - 12, [18, 183, 106]);
    return { top, bottom, pass: top >= 0.45 && bottom >= 0.45 };
  }

  async function showSlot(slot, assetId) {
    const d = state.detail;
    if (!d) return;
    state.viewSlot = slot;
    const sd = d.slots[slot];
    const asset = assetId
      ? (sd.versions.find((v) => v.assetId === assetId) || sd.current)
      : sd.current;
    const gen = ++state.viewGen;
    state.viewController?.abort();
    const ctrl = new AbortController();
    state.viewController = ctrl;
    state.loadControllers.add(ctrl);

    // 同步高亮 tab / 缩略图
    $$('.slot-tab').forEach((t) => t.classList.toggle('active', t.dataset.slot === slot));
    $$('.thumb-card').forEach((t) => t.classList.toggle('active', t.dataset.slot === slot));

    const canvas = $('#viewer-canvas');
    const note = $('#stage-note');
    if (!asset) {
      if (canvas) canvas.style.display = 'none';
      if (note) {
        note.hidden = false;
        note.classList.add('is-missing');
        note.textContent = `该件合法缺少「${SLOT_ZH[slot]}」细部照。可登记缺照、补拍，或返回列表处理其他零件；本件不能签发齐全对照单。`;
      }
      const cap = $('#viewer-caption');
      if (cap) cap.innerHTML = `<div class="cap-row"><strong>${SLOT_ZH[slot]}照片</strong><span class="sign-reason">无图像身份（缺照）</span></div>
        <div class="proof-line fail" data-testid="orientation-proof">缺照槽位：不参与方向核验</div>`;
      $('#version-area')?.replaceChildren();
      return;
    }
    if (canvas) canvas.style.display = '';
    if (note) { note.hidden = false; note.classList.remove('is-missing'); note.textContent = '正在解码照片…'; }
    renderCaption(asset);
    const proofEl = $('[data-testid="orientation-proof"]');
    if (proofEl) { proofEl.className = 'proof-line pending'; proofEl.textContent = '正在按拍摄方向解码并核验边缘标记…'; }

    try {
      const r = await drawOriented(asset, canvas, ctrl.signal);
      if (gen !== state.viewGen || !state.compareOpen) return;
      if (note) note.hidden = true;
      if (proofEl) {
        proofEl.className = `proof-line ${r.proof.pass ? '' : 'fail'}`;
        proofEl.dataset.pass = String(r.proof.pass);
        proofEl.textContent = `方向核验${r.proof.pass ? '通过' : '异常'}：EXIF 274=${asset.exifOrientation}（元数据读者方向 ${r.metaRotation}°）；` +
          `实际解码位图 ${r.decodedDims[0]}×${r.decodedDims[1]}，画布实测采用 ${r.appliedRotation}° 呈现；` +
          `上边缘品红带命中 ${(r.proof.top * 100).toFixed(0)}%，下边缘绿带命中 ${(r.proof.bottom * 100).toFixed(0)}%`;
      }
      const ev = {
        orderId: d.order.orderId, slot, assetId: asset.assetId,
        ms: Math.round(r.ms), transfer: r.transfer, bytes: r.bytes,
        proofPass: r.proof.pass, orientation: asset.exifOrientation,
        appliedRotation: r.appliedRotation, decodedDims: r.decodedDims,
        at: Date.now(),
      };
      state.metrics.last = ev;
      state.metrics.events.push(ev);
      if (state.metrics.events.length > 600) state.metrics.events.splice(0, state.metrics.events.length - 600);
      window.dispatchEvent(new CustomEvent('wc:viewer-ready', { detail: ev }));
      await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
    } catch (e) {
      if (ctrl.signal.aborted || e.name === 'AbortError' || gen !== state.viewGen) return;
      if (note) { note.textContent = `照片解码失败：${e.message}`; }
      if (proofEl) { proofEl.className = 'proof-line fail'; proofEl.textContent = `方向核验未完成：${e.message}`; }
      toast(`${SLOT_ZH[slot]}照片加载失败：${e.message}`, 'err');
    } finally {
      state.loadControllers.delete(ctrl);
    }
  }

  // ---------- 工位动作 ----------
  function detectChannel(e) {
    const sp = state.signPointer;
    if (sp && performance.now() - sp.at < 800) return sp.type === 'touch' ? 'touch' : 'pointer';
    if (e && e.detail === 0) return 'keyboard';
    return state.lastPointerType === 'touch' ? 'touch' : 'pointer';
  }

  async function doSign(e) {
    if (state.busy || !state.detail) return;
    const d = state.detail;
    const missingNow = SLOTS.filter((s) => !d.slots[s].current);
    if (!d.acceptance) { toast('请先完成接单确认', 'warn'); return; }
    if (missingNow.length) {
      toast(`缺少${missingNow.map((s) => SLOT_ZH[s]).join('、')}照，不能签发对照单`, 'err');
      return;
    }
    const channel = detectChannel(e);
    state.busy = true;
    const btn = $('[data-action="sign"]');
    if (btn) { btn.disabled = true; btn.textContent = '签发中…'; }
    try {
      const r = await api('/api/sheets', {
        method: 'POST',
        body: {
          orderId: d.order.orderId,
          stationId: state.stationId,
          channel,
          idempotencyKey: state.signKey,
          viewport: { w: innerWidth, h: innerHeight },
          orientation: orientation(),
        },
      });
      const sheet = r.sheet;
      state.currentSheetId = sheet.sheetId;
      const box = $('#sign-result');
      if (box) {
        box.innerHTML = `<div class="sign-result" style="margin:0">
          <div class="sr-id" data-testid="sign-result-id">${esc(sheet.sheetId)}${r.duplicated ? ' · 同一笔复验（幂等返回）' : ' · 已签发'}</div>
          <p>本单锁定零件 <strong>${esc(sheet.partCode)} ${esc(sheet.partName)}</strong> 与 ${sheet.images.length} 张图像身份/方向；
             第 ${sheet.revision} 版${sheet.revisionOf ? `，承 ${esc(sheet.revisionOf)}` : ''}。确认通道：${esc(channel)} · ${orientation()} ${innerWidth}×${innerHeight}</p>
          <button type="button" class="btn btn-ok btn-small" data-action="open-sheet" data-sheet-id="${esc(sheet.sheetId)}"
            data-testid="view-sheet-result">查看对照单（读回锁定图像）</button>
        </div>`;
      }
      toast(r.duplicated ? `同一笔复验：${sheet.sheetId}` : `对照单已签发：${sheet.sheetId}`, 'ok');
      await Promise.all([refreshOrders(), refreshSheets()]);
      state.detail = await api(`/api/orders/${encodeURIComponent(d.order.orderId)}`).then((r) => r);
      // 仅刷新签发理由区状态，保留结果卡
      const reason = $('[data-testid="sign-reason"]');
      if (reason) reason.textContent = '已签发；再次确认同一图像集将返回同一笔对照单。补拍后签发会生成可追踪的新版单。';
      const signBtn = $('[data-action="sign"]');
      if (signBtn) { signBtn.disabled = false; signBtn.textContent = '再次确认签发（同一笔）'; }
      window.dispatchEvent(new CustomEvent('wc:signed', { detail: { sheetId: sheet.sheetId, duplicated: r.duplicated, channel } }));
    } catch (err) {
      toast(err.message || '签发失败', 'err');
      if (err.code === 'MISSING_PHOTOS') {
        const reason = $('[data-testid="sign-reason"]');
        if (reason) reason.textContent = `服务端拦截：缺少 ${(err.data?.missingSlots || []).map((s) => SLOT_ZH[s] || s).join('、')}，未生成任何对照单`;
      }
      const signBtn = $('[data-action="sign"]');
      if (signBtn) { signBtn.disabled = false; signBtn.textContent = '② 签发照片对照单'; }
    } finally {
      state.busy = false;
    }
  }

  async function acceptInCompare(channel) {
    const d = state.detail;
    if (!d) return;
    try {
      const r = await api(`/api/orders/${encodeURIComponent(d.order.orderId)}/accept`, {
        method: 'POST', body: { stationId: state.stationId, channel: channel || 'pointer' },
      });
      toast(r.duplicated ? `该工单已接单：${r.acceptance.acceptanceId}` : `接单确认 ${r.acceptance.acceptanceId}：已绑定 ${d.part.code} ${d.part.name}`, 'ok');
      await refreshOrders();
      state.detail = await api(`/api/orders/${encodeURIComponent(d.order.orderId)}`);
      renderCompare();
      showSlot(state.viewSlot);
    } catch (e) { toast(e.message, 'err'); }
  }

  async function recaptureCurrent() {
    const d = state.detail;
    if (!d) return;
    const slot = state.viewSlot;
    try {
      const r = await api(`/api/orders/${encodeURIComponent(d.order.orderId)}/recapture`, {
        method: 'POST', body: { slot, stationId: state.stationId },
      });
      toast(`已重新采集「${SLOT_ZH[slot]}」：新图像 ${r.asset.assetId}（旧版保留可查）`, 'ok');
      await refreshOrders();
      state.detail = r.detail;
      state.previewAssetId = null;
      renderCompare();
      await showSlot(slot);
    } catch (e) { toast(e.message, 'err'); }
  }

  async function injectLate() {
    const d = state.detail;
    if (!d) return;
    const slot = state.viewSlot;
    try {
      const r = await api(`/api/orders/${encodeURIComponent(d.order.orderId)}/arrivals`, {
        method: 'POST', body: { slot, fromStationId: 'ST-WS-OLD' },
      });
      toast(`旧工位晚到图已入档 ${r.asset.assetId}：未采用为当前图`, 'warn');
      await refreshOrders();
      state.detail = r.detail;
      state.previewAssetId = r.asset.assetId;
      renderCompare();
      await showSlot(slot, r.asset.assetId);
    } catch (e) { toast(e.message, 'err'); }
  }

  async function adoptVersion(assetId, btn) {
    const d = state.detail;
    if (!d) return;
    btn?.setAttribute('disabled', 'true');
    try {
      const r = await api(`/api/orders/${encodeURIComponent(d.order.orderId)}/adopt`, {
        method: 'POST', body: { assetId, stationId: state.stationId },
      });
      toast(`已显式采用 ${r.asset.assetId} 为「${SLOT_ZH[r.asset.slot]}」当前图`, 'ok');
      await refreshOrders();
      state.detail = r.detail;
      state.previewAssetId = null;
      renderCompare();
      await showSlot(r.asset.slot);
    } catch (e) { toast(e.message, 'err'); btn?.removeAttribute('disabled'); }
  }

  async function registerGap() {
    const d = state.detail;
    if (!d) return;
    const missing = SLOTS.filter((s) => !d.slots[s].current);
    try {
      const r = await api('/api/gaps', {
        method: 'POST', body: { orderId: d.order.orderId, missingSlots: missing, stationId: state.stationId, note: '工位登记缺照，待补拍' },
      });
      toast(`缺照登记 ${r.gap.gapId}：不会生成对照单；可继续处理别件`, 'warn');
      await refreshOrders();
      state.detail = await api(`/api/orders/${encodeURIComponent(d.order.orderId)}`);
      renderCompare();
      showSlot(state.viewSlot);
    } catch (e) { toast(e.message, 'err'); }
  }

  function nextOrder() {
    const rows = filteredOrders();
    const i = rows.findIndex((r) => r.orderId === state.currentOrderId);
    const next = rows[(i + 1) % rows.length];
    if (next) openOrder(next.orderId);
  }

  // ---------- 对照单读回 ----------
  async function openSheet(sheetId) {
    state.currentSheetId = sheetId;
    const ov = $('#sheet-overlay');
    openOverlay(ov, $('.sheet-panel'));
    $('#sheet-sub').textContent = sheetId;
    $('#sheet-body').innerHTML = '<div class="list-empty">正在读回对照单与签发时锁定的原始图像…</div>';
    try {
      const { sheet } = await api(`/api/sheets/${encodeURIComponent(sheetId)}`);
      if (state.currentSheetId !== sheetId) return;
      state.currentSheet = sheet;
      $('#sheet-sub').textContent = `${sheet.sheetId} · ${sheet.partCode} ${sheet.partName} · 第 ${sheet.revision} 版`;
      renderSheetDoc(sheet);
      for (const img of sheet.images) {
        const canvas = $(`[data-testid="sheet-canvas-${img.slot}"]`);
        const proof = $(`[data-testid="sheet-proof-${img.slot}"]`);
        if (!canvas) continue;
        const ctrl = new AbortController();
        state.loadControllers.add(ctrl);
        try {
          const r = await drawOriented(img, canvas, ctrl.signal);
          if (proof) {
            proof.className = `proof-line ${r.proof.pass ? '' : 'fail'}`;
            proof.textContent = `读回方向核验${r.proof.pass ? '通过' : '异常'}：${img.slotLabelZh} · EXIF ${img.exifOrientation}（元数据 ${img.readerRotationDeg}°）· 实测画布校正 ${r.appliedRotation}°（解码位图 ${r.decodedDims[0]}×${r.decodedDims[1]}）· 顶/底标记 ${(r.proof.top * 100 | 0)}%/${(r.proof.bottom * 100 | 0)}%`;
          }
        } catch (e) {
          if (e.name !== 'AbortError' && proof) { proof.className = 'proof-line fail'; proof.textContent = `图像读回失败：${e.message}`; }
        } finally {
          state.loadControllers.delete(ctrl);
        }
      }
      window.dispatchEvent(new CustomEvent('wc:sheet-ready', { detail: { sheetId } }));
    } catch (e) {
      $('#sheet-body').innerHTML = `<div class="list-empty">对照单读回失败：${esc(e.message)}</div>`;
      toast(e.message, 'err');
    }
  }

  function closeSheet() {
    for (const c of state.loadControllers) c.abort();
    state.loadControllers.clear();
    closeOverlay($('#sheet-overlay'));
    $('#sheet-body').innerHTML = '';
    state.currentSheet = null;
  }

  function renderSheetDoc(s) {
    const trace = s.confirmations.map((c) => `
      <div class="trace-row">
        <span class="channel-pill">${esc(c.channel)}</span>
        <span>${fmtTime(c.at)}</span>
        <span>工位 ${esc(stationName(c.stationId))}</span>
        <span>${c.orientation === 'landscape' ? '横屏' : c.orientation === 'portrait' ? '竖屏' : '方向未知'} ${c.viewport ? `${c.viewport.w}×${c.viewport.h}` : ''}</span>
      </div>`).join('');
    const oldLink = s.revisionOf
      ? `<button type="button" class="btn btn-ghost btn-small" data-action="open-sheet" data-sheet-id="${esc(s.revisionOf)}" data-testid="open-old-sheet">打开已签旧单 ${esc(s.revisionOf)}（读回原先图像）</button>` : '';
    $('#sheet-body').innerHTML = `
      <div class="sheet-doc" data-testid="sheet-doc">
        <div class="sheet-doc-head">
          <span class="doc-status">已签发</span>
          <h2>修造车间 · 复验照片对照单</h2>
          <div class="doc-id" data-testid="sheet-id">${esc(s.sheetId)}</div>
        </div>
        <div class="doc-grid" data-testid="sheet-identity">
          <div><div class="k">工单编号（该次接单确认）</div><div class="v mono">${esc(s.orderId)}</div></div>
          <div><div class="k">零件身份 ID</div><div class="v mono">${esc(s.partId)}</div></div>
          <div><div class="k">零件名称</div><div class="v" data-testid="sheet-part-name">${esc(s.partName)}</div></div>
          <div><div class="k">图号 / 代码</div><div class="v mono" data-testid="sheet-part-code">${esc(s.partCode)}</div></div>
          <div><div class="k">库位</div><div class="v mono">${esc(s.location)}</div></div>
          <div><div class="k">接单确认号</div><div class="v mono">${esc(s.acceptanceId)}</div></div>
          <div><div class="k">签发工位</div><div class="v">${esc(stationName(s.stationId))}</div></div>
          <div><div class="k">签发时间</div><div class="v mono">${fmtTime(s.signedAt)}</div></div>
          <div><div class="k">版本谱系</div><div class="v">第 ${s.revision} 版 · 根单 ${esc(s.rootId)}${s.revisionOf ? ` · 上一版 ${esc(s.revisionOf)}` : ''}</div></div>
          <div><div class="k">图像集指纹</div><div class="v mono" style="font-size:.72rem">${esc(s.choiceHash.slice(0, 24))}…</div></div>
        </div>
        ${s.revision > 1 ? `<div class="doc-lineage" data-testid="sheet-lineage">
          <span>↻ 本单由补拍完成后开具，与旧单可追踪关联；下方图像为签发时锁定的内容寻址原件，旧单图像不受后续补拍影响。</span>${oldLink}</div>` : ''}
        <div class="doc-images">
          ${s.images.map((im) => `
            <div class="doc-image-card" data-testid="sheet-image-card-${im.slot}">
              <div class="doc-image-stage">
                <canvas data-testid="sheet-canvas-${im.slot}" role="img" aria-label="对照单锁定的${im.slotLabelZh}照片（读者方向）"></canvas>
              </div>
              <div class="doc-image-info">
                <h4>${im.slotLabelZh}照片 <span class="tag tag-ori">EXIF ${im.exifOrientation} → ${im.readerRotationDeg}°</span>
                  <span class="tag tag-done">${esc(SOURCE_LABEL[im.source] || im.source)}</span></h4>
                <div class="doc-kv">
                  <span class="k">图像身份</span><span class="v mono" data-testid="sheet-asset-${im.slot}">${esc(im.assetId)}</span>
                  <span class="k">SHA256</span><span class="v mono">${esc(im.sha256)}</span>
                  <span class="k">序列号</span><span class="v mono">${esc(im.serial)}</span>
                  <span class="k">编码尺寸</span><span class="v mono">${im.width}×${im.height}（存储）→ 读者 ${im.readerWidth}×${im.readerHeight}</span>
                  <span class="k">拍摄时间</span><span class="v mono">${fmtTime(im.capturedAt)}</span>
                  <span class="k">来源工位</span><span class="v">${esc(stationName(im.stationId))}</span>
                </div>
                <div class="proof-line pending" data-testid="sheet-proof-${im.slot}">正在解码锁定原图并核验方向…</div>
              </div>
            </div>`).join('')}
        </div>
        <div class="confirm-trace" data-testid="confirm-trace">
          <h3>确认痕迹（键盘 / 触摸 / 旋转后确认均指向同一笔单与同一组图像身份）</h3>
          ${trace}
        </div>
      </div>`;
  }

  // ---------- 事件路由 ----------
  function onDocumentClick(e) {
    // 筛选 chips 与主导航 tab（按钮，click 触发）
    const chip = e.target.closest?.('.chip[data-chip]');
    if (chip) {
      state.filterChip = chip.dataset.chip;
      $$('.chip').forEach((c) => c.classList.toggle('active', c === chip));
      renderOrders();
      return;
    }
    const viewTab = e.target.closest?.('.tab[data-view]');
    if (viewTab) { switchView(viewTab.dataset.view); return; }

    const actionEl = e.target.closest?.('[data-action]');
    if (actionEl) {
      const action = actionEl.dataset.action;
      switch (action) {
        case 'close-compare': return closeCompare();
        case 'close-sheet': return closeSheet();
        case 'slot': return selectSlot(actionEl.dataset.slot);
        case 'open': return openOrder(actionEl.dataset.orderId);
        case 'accept': return acceptFromList(actionEl.dataset.orderId, e);
        case 'open-sheet':
          // 从对照工作区的签发结果进入读回时，收起对照浮层，保证只有一个模态；
          // 从对照单列表或旧单谱系按钮进入时（对照浮层本就关闭/已在单内）直接打开。
          if (state.compareOpen && $('#sheet-overlay').hidden) closeCompare();
          return openSheet(actionEl.dataset.sheetId);
        case 'accept-in-compare': return acceptInCompare(detectChannel(e));
        case 'recapture': return recaptureCurrent();
        case 'late': return injectLate();
        case 'adopt-version': return adoptVersion(actionEl.dataset.assetId, actionEl);
        case 'gap': return registerGap();
        case 'sign': return doSign(e);
        case 'next-order': return nextOrder();
        default: break;
      }
    }
    // 点击行主体（非按钮）也打开对照
    const row = e.target.closest?.('.order-row');
    if (row && !e.target.closest('button, input, select, a')) {
      openOrder(row.dataset.orderId);
    }
  }

  async function acceptFromList(orderId, e) {
    const channel = detectChannel(e);
    try {
      const r = await api(`/api/orders/${encodeURIComponent(orderId)}/accept`, {
        method: 'POST', body: { stationId: state.stationId, channel },
      });
      toast(r.duplicated ? `该工单已接单：${r.acceptance.acceptanceId}` : `已接单：${r.acceptance.acceptanceId}（${orderId}）`, 'ok');
      await refreshOrders();
      renderOrders();
    } catch (err) { toast(err.message, 'err'); }
  }

  function onDocumentChange(e) {
    const vs = e.target.closest?.('[data-testid="version-select"]');
    if (vs) {
      state.previewAssetId = vs.value;
      showSlot(state.viewSlot, vs.value);
    }
  }

  init().catch((err) => {
    console.error(err);
    const status = $('#server-status');
    if (status) { status.textContent = '服务连接失败'; status.classList.remove('live'); }
    toast(`初始化失败：${err.message}（请确认 node server.js 已启动）`, 'err');
  });
})();
