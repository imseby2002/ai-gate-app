// AI-GATE 連接器 — TRAIWAN PMS 讀後台（pms.traiwan.com）
// 在使用者已登入的 TRAIWAN 後台，讀「日曆已售清單(XML) + 訂單詳情頁」，整理每筆訂單
//（含第三方通路、入住人數、特殊需求）推送到 AI-GATE /api/connector/traiwan/ingest。
// 唯讀：只讀資料、不自動操作平台、不自動發文。由使用者按按鈕觸發。

(() => {
  'use strict';
  if (window.__aigate_traiwan_loaded) return;
  window.__aigate_traiwan_loaded = true;

  const BUTLER = 'https://pms.traiwan.com/place/accommodation/butler';
  const SOLD_LIST_URL = `${BUTLER}/reservation/calendar_reservation/butler_side/ajax/get_room_sold_list.php`;
  const SHOW_ORDER_URL = `${BUTLER}/order/show_order/index.php`;
  const ROOMS_INFO_URL = 'https://pms.traiwan.com/library/jquery/mobile/mobile_room_mgt_table/ajax/get_rooms_info.php';
  const ROOM_ACTION_URL = 'https://pms.traiwan.com/library/jquery/mobile/mobile_room_action_panel/ajax/room_action.php';

  // 擴充功能被重新載入後，舊分頁殘留的 content script 會失去 chrome 連線（reading 'local' 之類錯誤）
  const extAlive = () => { try { return !!(chrome && chrome.runtime && chrome.runtime.id); } catch { return false; } };
  const EXT_DEAD_MSG = '擴充功能已更新，請重新整理此 TRAIWAN 分頁後再操作。';

  const pad = n => String(n).padStart(2, '0');
  function todayTW() {
    // 以本機時間當作台灣日期（使用者就在台灣登入）
    const d = new Date();
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }
  function addDays(ymd, n) {
    const d = new Date(ymd + 'T00:00:00');
    d.setDate(d.getDate() + n);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }
  async function postForm(url, form) {
    const body = Object.entries(form).map(([k, v]) =>
      encodeURIComponent(k) + '=' + encodeURIComponent(v)).join('&');
    const res = await fetch(url, {
      method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest' },
      body,
    });
    return res.text();
  }
  const txt = (el, sel) => (el.querySelector(sel)?.textContent || '').trim();

  // 解析某日已售清單 XML → 該日每間房的訂單基本資料
  function parseSoldList(xmlStr) {
    const doc = new DOMParser().parseFromString(xmlStr, 'text/xml');
    if ((doc.querySelector('result')?.textContent || '').trim().toUpperCase() !== 'SUCCESS') return [];
    const out = [];
    doc.querySelectorAll('room_reservation').forEach(rr => {
      if (txt(rr, 'status') !== 'FINISH') return;
      const order = txt(rr, 'order');
      if (!order) return;
      out.push({
        order,
        room_name: txt(rr, 'room_type > name') || txt(rr, 'room_type name'),
        guest_name: txt(rr, 'person > name') || txt(rr, 'person name'),
        guest_phone: txt(rr, 'person > phone') || txt(rr, 'person phone'),
        source: txt(rr, 'source'),
        room_price: Number((txt(rr, 'room_price') || '').replace(/[^\d.]/g, '')) || null,
      });
    });
    return out;
  }

  // 解析訂單詳情頁 HTML → 通路訂單編號 / 入住人數 / 特殊需求(備註)
  function parseDetail(html) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const t = (doc.body?.textContent || '').replace(/\s+/g, ' ').trim();
    // 通路訂單編號在內嵌 XML 標籤 <channel_order_id>；退回純文字備援
    let channel_id = (html.match(/<channel_order_id>\s*(?:<!\[CDATA\[)?\s*([0-9]{4,})/i) || [])[1] || '';
    if (!channel_id) channel_id = (t.match(/通路訂單\s*編號[^0-9]*([0-9]{4,})/) || [])[1] || '';
    // 入住旅客：「3位成人」或「2位成人 1位兒童」→ 取成人數，有兒童一併加總。
    // 此資訊在詳情頁 <script>/XML 區塊，textContent 可能不含，故直接在原始 html 上比對。
    const pax = html.match(/入住旅客[：:]\s*(\d+)\s*位(?:成人)?(?:[^0-9<]*?(\d+)\s*位(?:兒童|孩童|小孩))?/);
    const num_guests = pax ? Number(pax[1]) + (pax[2] ? Number(pax[2]) : 0) : null;
    const note = t.match(/備註\s*(.{0,120}?)\s*(?:入住旅客|後台備註|若想以 ?Email|訂單資訊|房型|入住日期|$)/);
    let special = (note?.[1] || '').trim();
    if (special === '無') special = '';
    return { channel_id, num_guests, special };
  }

  async function run(days, onProgress) {
    const start = todayTW();
    const byOrder = new Map();
    for (let i = 0; i < days; i++) {
      const date = addDays(start, i);
      let xml = '';
      try { xml = await postForm(SOLD_LIST_URL, { date }); } catch { continue; }
      for (const r of parseSoldList(xml)) {
        const prev = byOrder.get(r.order);
        if (prev) {
          prev.dates.add(date);
          // room_price 為單晚價 → 累加每一晚得整筆住宿總額
          if (r.room_price != null) prev.room_price = (prev.room_price ?? 0) + r.room_price;
        } else byOrder.set(r.order, { ...r, dates: new Set([date]) });
      }
      if (i % 10 === 0) onProgress(`掃描日期 ${date}（已找到 ${byOrder.size} 筆）`);
    }

    const records = [];
    let idx = 0;
    for (const acc of byOrder.values()) {
      idx++;
      const dates = [...acc.dates].sort();
      const check_in = dates[0];
      const check_out = addDays(dates[dates.length - 1], 1);
      let detail = { channel_id: '', num_guests: null, special: '' };
      try { detail = parseDetail(await postForm(SHOW_ORDER_URL, { order: acc.order })); } catch { /* 保留基本資料 */ }
      records.push({
        traiwan_order: acc.order,
        channel_id: detail.channel_id,
        room_name: acc.room_name,
        guest_name: acc.guest_name,
        guest_phone: acc.guest_phone,
        source: acc.source,
        room_price: acc.room_price,
        num_guests: detail.num_guests,
        special: detail.special,
        check_in, check_out,
      });
      if (idx % 5 === 0) onProgress(`讀取訂單詳情 ${idx}/${byOrder.size}`);
    }
    return records;
  }

  // ── 外推關房（我方直客/客服訂房 → TRAIWAN 鎖房，擋 OTA 超賣）─────────────────
  function getCookie(name) {
    for (const part of document.cookie.split(';')) {
      const [k, ...v] = part.trim().split('=');
      if (k === name) return decodeURIComponent(v.join('='));
    }
    return '';
  }
  // 取得目前民宿 place-id（房間管理頁的 cookie；否則由頁面連結推出 butler_admin 再讀 cookie）
  function detectAccommodation() {
    const sel = document.querySelector('#accommodation_selector_accommodation_selector');
    if (sel && sel.value) return sel.value;
    const link = document.querySelector('a[href*="user=user-"]');
    const butler = (link?.href.match(/user=(user-[0-9a-f]+)/) || [])[1] || '';
    if (butler) {
      const c = getCookie('mobile_room_mgt_table_current_accommodation_' + butler);
      if (c) return c;
    }
    return '';
  }
  async function getJson(url, form) {
    const qs = new URLSearchParams(form).toString();
    const res = await fetch(`${url}?${qs}`, {
      method: 'GET', credentials: 'include',
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
    });
    return res.json();
  }
  // 讀 TRAIWAN 房態 → map: `${room_no}|${date}` → { room_id, open, sold }
  async function fetchRoomsInfo(accommodation, from, days) {
    const resp = await getJson(ROOMS_INFO_URL, { accommodation, beginning_date: from, days: String(days) });
    const map = new Map();
    if ((resp?.result || '').toUpperCase() !== 'SUCCESS') return { map, error: resp?.message || '讀取房態失敗' };
    // TRAIWAN 這些集合可能是陣列或以 id/index 為鍵的物件（後端用 $.each 走訪），統一轉成陣列
    const vals = (x) => Array.isArray(x) ? x : (x && typeof x === 'object' ? Object.values(x) : []);
    const roomTypes = vals(resp?.data?.room_types);
    for (const rt of roomTypes) {
      const dates = rt?.dates || {};
      for (const date of Object.keys(dates)) {
        for (const room of vals(dates[date]?.rooms)) {
          const no = String(room?.name || '').match(/\d{3}/)?.[0];
          if (!no) continue;
          const sold = !!(room?.room_reservation?.id);
          const status = room?.status || '';
          const open = status === 'OK_FOR_BOOKING';          // 開放給 OTA 訂
          const full = status === 'RESERVATION' || status === 'SYSTEM_RESERVATION'; // 已是「滿」
          const backend = status === 'LIMITED_BOOKING'; // 已是「僅供後台」
          map.set(`${no}|${date}`, { room_id: room.id, room_name: room.name, open, sold, full, backend, status });
        }
      }
    }
    return { map };
  }
  async function roomAction(action, roomDates) {
    const body = `action=${action}&room_dates=` + encodeURIComponent(JSON.stringify(roomDates));
    const res = await fetch(ROOM_ACTION_URL, {
      method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest' },
      body,
    });
    return res.json();
  }

  // 雙向同步：直客/客服訂房 → 設滿；直客訂房取消（系統已無） → 把我方關過的房開回
  // opts.silent：自動模式不跳確認框
  async function runSync(onProgress, opts = {}) {
    const accommodation = detectAccommodation();
    if (!accommodation) throw new Error('找不到民宿代碼，請先開啟「訂房 → 房間管理」頁一次再按');

    onProgress('向 AI-GATE 取得同步清單…');
    const [closeResp, openResp] = await Promise.all([
      chrome.runtime.sendMessage({ type: 'traiwan_close_plan' }),
      chrome.runtime.sendMessage({ type: 'traiwan_open_plan' }),
    ]);
    if (!closeResp?.ok) throw new Error(closeResp?.error || '取得鎖房清單失敗');
    if (!openResp?.ok) throw new Error(openResp?.error || '取得開房清單失敗');
    const fullPlan = closeResp.data?.full || closeResp.data?.plan || [];   // 訂單佔用 → 設滿
    const backendPlan = closeResp.data?.backend || [];                     // 關房 → 僅供後台
    const openPlan = openResp.data?.plan || [];
    if (!fullPlan.length && !backendPlan.length && !openPlan.length) return { empty: true };

    // 計算需載入的日期範圍（涵蓋設滿＋僅後台＋開房三清單）
    const allDates = [...fullPlan.flatMap(p => p.dates), ...backendPlan.flatMap(p => p.dates), ...openPlan.flatMap(p => p.dates)].sort();
    const from = closeResp.data?.from || allDates[0];
    const to = allDates[allDates.length - 1];
    const days = Math.max(1, Math.round((new Date(to + 'T00:00:00') - new Date(from + 'T00:00:00')) / 86400000) + 2);

    onProgress('讀取 TRAIWAN 房態…');
    const { map, error } = await fetchRoomsInfo(accommodation, from, days);
    if (error) throw new Error(error);

    // 佔位：訂單佔用 且 未售 且 尚未是「滿」 → ROOM_FULL
    const toClose = [], toBackend = [];
    let skippedSold = 0, skippedClosed = 0, missing = 0;
    for (const p of fullPlan) {
      for (const date of p.dates) {
        const cell = map.get(`${p.room_no}|${date}`);
        if (!cell) { missing++; continue; }
        if (cell.sold) { skippedSold++; continue; }   // 已有訂單 → 不動
        if (cell.full) { skippedClosed++; continue; } // 已是滿 → 免動
        toClose.push({ room: cell.room_id, room_name: cell.room_name, date, room_no: p.room_no });
      }
    }
    // 關房：owner_block 且 未售 且 尚非「僅供後台」 → BACKEND_ONLY
    for (const p of backendPlan) {
      for (const date of p.dates) {
        const cell = map.get(`${p.room_no}|${date}`);
        if (!cell) { missing++; continue; }
        if (cell.sold) { skippedSold++; continue; }
        if (cell.backend) { skippedClosed++; continue; }
        toBackend.push({ room: cell.room_id, room_name: cell.room_name, date, room_no: p.room_no });
      }
    }
    // 開房：我方曾關、系統已無訂房 → 若仍被我方鎖著(非開放、未售) 則 OPEN_ROOM；已開/已售則只清紀錄
    const toOpen = [];          // 需實際送 OPEN_ROOM
    const openedResolved = [];  // 要清掉的關房紀錄（含已開/已售）
    let openMissing = 0;
    for (const p of openPlan) {
      for (const date of p.dates) {
        const cell = map.get(`${p.room_no}|${date}`);
        if (!cell) { openMissing++; continue; }            // 超出範圍 → 保留紀錄待下次
        openedResolved.push({ room_no: p.room_no, date });
        if (cell.open || cell.sold) continue;              // 已是開放或已被售出 → 不送 OPEN，只清紀錄
        toOpen.push({ room: cell.room_id, room_name: cell.room_name, date, room_no: p.room_no });
      }
    }

    if (!toClose.length && !toBackend.length && !toOpen.length && !openedResolved.length) {
      return { closed: 0, backend: 0, opened: 0, skippedSold, skippedClosed, missing };
    }

    // 確認
    const lines = [];
    if (toClose.length) lines.push(`設為「滿」 ${toClose.length} 晚：\n  ` + toClose.slice(0, 6).map(r => `${r.room_name} ${r.date}`).join('\n  ') + (toClose.length > 6 ? `\n  …共 ${toClose.length}` : ''));
    if (toBackend.length) lines.push(`設為「僅供後台」 ${toBackend.length} 晚（關房）：\n  ` + toBackend.slice(0, 6).map(r => `${r.room_name} ${r.date}`).join('\n  ') + (toBackend.length > 6 ? `\n  …共 ${toBackend.length}` : ''));
    if (toOpen.length) lines.push(`開回 ${toOpen.length} 晚（訂房已取消/取消關房）：\n  ` + toOpen.slice(0, 6).map(r => `${r.room_name} ${r.date}`).join('\n  ') + (toOpen.length > 6 ? `\n  …共 ${toOpen.length}` : ''));
    if (lines.length && !opts.silent) {
      const ok = window.confirm(`TRAIWAN 同步：\n${lines.join('\n')}\n\n確定執行？`);
      if (!ok) return { cancelled: true };
    }

    // 執行佔位（設滿）
    if (toClose.length) {
      onProgress(`設為滿（${toClose.length} 晚）…`);
      const r = await roomAction('ROOM_FULL', toClose.map(({ room, room_name, date }) => ({ room, room_name, date })));
      if ((r?.result || '').toUpperCase() !== 'SUCCESS') throw new Error(r?.error_message || '設滿失敗');
    }
    // 執行關房（僅供後台）
    if (toBackend.length) {
      onProgress(`設為僅供後台（${toBackend.length} 晚）…`);
      const r = await roomAction('BACKEND_ONLY', toBackend.map(({ room, room_name, date }) => ({ room, room_name, date })));
      if ((r?.result || '').toUpperCase() !== 'SUCCESS') throw new Error(r?.error_message || '僅供後台設定失敗');
    }
    // 執行開房
    if (toOpen.length) {
      onProgress(`開回房間中（${toOpen.length} 晚）…`);
      const r = await roomAction('OPEN_ROOM', toOpen.map(({ room, room_name, date }) => ({ room, room_name, date })));
      if ((r?.result || '').toUpperCase() !== 'SUCCESS') throw new Error(r?.error_message || '開房失敗');
    }

    // 回報 AI-GATE 記錄：新關的(設滿＋僅後台)寫入、已開回/已解除的清除
    const closed = [...toClose, ...toBackend].map(({ room_no, date }) => ({ room_no, date }));
    if (closed.length || openedResolved.length) {
      try { await chrome.runtime.sendMessage({ type: 'traiwan_record_locks', closed, opened: openedResolved }); } catch { /* 記錄失敗不影響平台狀態 */ }
    }

    return { closed: toClose.length, backend: toBackend.length, opened: toOpen.length, skippedSold, skippedClosed, missing };
  }

  // 抓取 OTA 訂單並寫入系統（各大平台 → 系統，TRAIWAN 為主）
  async function runIngest(onProgress) {
    const s = await chrome.storage.local.get(['traiwanDays']);
    const days = Math.min(400, Math.max(1, parseInt(s.traiwanDays, 10) || 150));
    onProgress('擷取 TRAIWAN 訂單…');
    const records = await run(days, onProgress);
    if (!records.length) return { empty: true };
    onProgress(`整理完成 ${records.length} 筆，推送中…`);
    const resp = await chrome.runtime.sendMessage({ type: 'traiwan_ingest', records });
    if (!resp?.ok) throw new Error(resp?.error || '推送失敗');
    return resp.data || {};
  }

  // 合併：先抓取 OTA 訂單入系統，再把系統直客/客服訂房同步到 TRAIWAN（設滿／開回）
  async function runFull(onProgress, opts = {}) {
    const ing = await runIngest(onProgress);
    const syn = await runSync(onProgress, opts);
    return { ing, syn };
  }

  function summarize({ ing, syn }) {
    const lines = [];
    if (ing?.empty) lines.push('抓取：無訂單');
    else lines.push(`抓取：新增 ${ing?.created ?? 0}、補齊 ${ing?.updated ?? 0}、略過 ${ing?.skipped ?? 0}` + ((ing?.errors?.length) ? `、失敗 ${ing.errors.length}` : ''));
    if (syn?.cancelled) lines.push('同步：已取消');
    else if (syn?.empty) lines.push('同步：無直客/客服訂房');
    else lines.push(`同步：設滿 ${syn?.closed ?? 0}、開回 ${syn?.opened ?? 0}（略過已售 ${syn?.skippedSold ?? 0}、已滿 ${syn?.skippedClosed ?? 0}）`);
    return lines.join('\n');
  }

  // ── 浮動按鈕 UI ───────────────────────────────────────────────────────────
  let setStatusGlobal = () => {};
  function ui() {
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647;font-family:"微軟正黑體",sans-serif;';
    const btn = document.createElement('button');
    btn.textContent = 'TRAIWAN 立即同步（抓取＋滿/開回）';
    btn.style.cssText = 'background:#49bbe0;color:#fff;border:none;border-radius:8px;padding:10px 14px;font-size:14px;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.25);';
    const status = document.createElement('div');
    status.style.cssText = 'margin-top:8px;max-width:280px;background:#fff;color:#333;border:1px solid #c9caca;border-radius:8px;padding:8px;font-size:12px;line-height:1.5;display:none;white-space:pre-wrap;';
    const setStatus = (m) => { status.style.display = 'block'; status.textContent = m; };
    setStatusGlobal = setStatus;
    box.append(btn, status);
    document.body.appendChild(box);

    btn.onclick = async () => {
      if (!extAlive()) { setStatus(`⚠ ${EXT_DEAD_MSG}`); return; }
      btn.disabled = true; btn.style.opacity = '0.6';
      try {
        setStatus('開始同步…');
        const r = await runFull(setStatus);
        setStatus('✅ 完成\n' + summarize(r));
      } catch (e) {
        const s = String(e?.message || e);
        setStatus(!extAlive() || /context invalidated|Extension context/i.test(s) ? `⚠ ${EXT_DEAD_MSG}` : `❌ 同步失敗：${s}`);
      } finally {
        btn.disabled = false; btn.style.opacity = '1';
      }
    };
  }

  // 自動同步：由背景定時觸發（使用者在設定頁開啟後），不跳確認框
  let autoRunning = false;
  chrome.runtime.onMessage.addListener((msg, _s, send) => {
    if (msg?.type === 'traiwan_auto_run') {
      if (autoRunning) { send?.({ ok: true, busy: true }); return true; }
      autoRunning = true;
      (async () => {
        try {
          const r = await runFull((m) => setStatusGlobal(`（自動）${m}`), { silent: true });
          setStatusGlobal(`✅ 自動同步 ${new Date().toLocaleTimeString()}\n` + summarize(r));
          send?.({ ok: true });
        } catch (e) {
          setStatusGlobal(`⚠ 自動同步失敗：${String(e?.message || e)}`);
          send?.({ ok: false, error: String(e?.message || e) });
        } finally { autoRunning = false; }
      })();
      return true;
    }
  });

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ui);
  else ui();
})();
