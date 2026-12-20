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
  const DELETE_ORDERS_URL = `${BUTLER}/order/order_list_template/ajax/delete_orders.php`;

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
    const channel_id = (t.match(/通路訂單編號\s*([0-9]{5,})/) || [])[1] || '';
    const pax = t.match(/入住旅客[：:]\s*(\d+)\s*位/);
    const num_guests = pax ? Number(pax[1]) : null;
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
        if (prev) prev.dates.add(date);
        else byOrder.set(r.order, { ...r, dates: new Set([date]) });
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
          const order = room?.room_reservation?.order || {};
          map.set(`${no}|${date}`, {
            room_id: room.id, room_name: room.name, open, sold, full, status,
            order_id: order?.id || '', order_source: order?.source || '', person_name: order?.person?.name || '',
          });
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

  // 雙向同步：直客/客服訂房 → 鎖房；直客訂房取消（系統已無） → 把我方關過的房開回
  async function runSync(onProgress) {
    const accommodation = detectAccommodation();
    if (!accommodation) throw new Error('找不到民宿代碼，請先開啟「訂房 → 房間管理」頁一次再按');

    onProgress('向 AI-GATE 取得同步清單…');
    const [closeResp, openResp] = await Promise.all([
      chrome.runtime.sendMessage({ type: 'traiwan_close_plan' }),
      chrome.runtime.sendMessage({ type: 'traiwan_open_plan' }),
    ]);
    if (!closeResp?.ok) throw new Error(closeResp?.error || '取得鎖房清單失敗');
    if (!openResp?.ok) throw new Error(openResp?.error || '取得開房清單失敗');
    const closePlan = closeResp.data?.plan || [];
    const openPlan = openResp.data?.plan || [];
    if (!closePlan.length && !openPlan.length) return { empty: true };

    // 計算需載入的日期範圍（涵蓋鎖房＋開房兩清單）
    const allDates = [...closePlan.flatMap(p => p.dates), ...openPlan.flatMap(p => p.dates)].sort();
    const from = closeResp.data?.from || allDates[0];
    const to = allDates[allDates.length - 1];
    const days = Math.max(1, Math.round((new Date(to + 'T00:00:00') - new Date(from + 'T00:00:00')) / 86400000) + 2);

    onProgress('讀取 TRAIWAN 房態…');
    const { map, error } = await fetchRoomsInfo(accommodation, from, days);
    if (error) throw new Error(error);

    // 佔位：我方佔用 且 尚未是「滿」 → ROOM_FULL（含把舊的鎖房轉成滿）
    const toClose = [];
    let skippedSold = 0, skippedClosed = 0, missing = 0;
    for (const p of closePlan) {
      for (const date of p.dates) {
        const cell = map.get(`${p.room_no}|${date}`);
        if (!cell) { missing++; continue; }
        if (cell.sold) { skippedSold++; continue; }   // 已有訂單 → 不動
        if (cell.full) { skippedClosed++; continue; } // 已是滿 → 免動
        toClose.push({ room: cell.room_id, room_name: cell.room_name, date, room_no: p.room_no });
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

    if (!toClose.length && !toOpen.length && !openedResolved.length) {
      return { closed: 0, opened: 0, skippedSold, skippedClosed, missing };
    }

    // 確認
    const lines = [];
    if (toClose.length) lines.push(`設為「滿」 ${toClose.length} 晚：\n  ` + toClose.slice(0, 6).map(r => `${r.room_name} ${r.date}`).join('\n  ') + (toClose.length > 6 ? `\n  …共 ${toClose.length}` : ''));
    if (toOpen.length) lines.push(`開回 ${toOpen.length} 晚（訂房已取消）：\n  ` + toOpen.slice(0, 6).map(r => `${r.room_name} ${r.date}`).join('\n  ') + (toOpen.length > 6 ? `\n  …共 ${toOpen.length}` : ''));
    if (lines.length) {
      const ok = window.confirm(`TRAIWAN 同步：\n${lines.join('\n')}\n\n確定執行？`);
      if (!ok) return { cancelled: true };
    }

    // 執行佔位（設滿）
    if (toClose.length) {
      onProgress(`設為滿（${toClose.length} 晚）…`);
      const r = await roomAction('ROOM_FULL', toClose.map(({ room, room_name, date }) => ({ room, room_name, date })));
      if ((r?.result || '').toUpperCase() !== 'SUCCESS') throw new Error(r?.error_message || '設滿失敗');
    }
    // 執行開房
    if (toOpen.length) {
      onProgress(`開回房間中（${toOpen.length} 晚）…`);
      const r = await roomAction('OPEN_ROOM', toOpen.map(({ room, room_name, date }) => ({ room, room_name, date })));
      if ((r?.result || '').toUpperCase() !== 'SUCCESS') throw new Error(r?.error_message || '開房失敗');
    }

    // 回報 AI-GATE 記錄：新關的寫入、已開回/已解除的清除
    const closed = toClose.map(({ room_no, date }) => ({ room_no, date }));
    if (closed.length || openedResolved.length) {
      try { await chrome.runtime.sendMessage({ type: 'traiwan_record_locks', closed, opened: openedResolved }); } catch { /* 記錄失敗不影響平台狀態 */ }
    }

    return { closed: toClose.length, opened: toOpen.length, skippedSold, skippedClosed, missing };
  }

  // 臨時：以系統為準全面校正（遷移期用）。系統有的→滿；系統沒有且非售出→開回；已售一律不動。
  async function runReconcile(onProgress, horizonDays) {
    const accommodation = detectAccommodation();
    if (!accommodation) throw new Error('找不到民宿代碼，請先開啟「訂房 → 房間管理」頁一次再按');

    onProgress('向 AI-GATE 取得系統直客/客服訂房…');
    const closeResp = await chrome.runtime.sendMessage({ type: 'traiwan_close_plan' });
    if (!closeResp?.ok) throw new Error(closeResp?.error || '取得訂房清單失敗');
    const occupied = new Set();
    for (const p of (closeResp.data?.plan || [])) for (const d of p.dates) occupied.add(`${p.room_no}|${d}`);

    const from = closeResp.data?.from;
    const days = Math.max(1, Math.min(500, horizonDays || 400));

    onProgress(`讀取 TRAIWAN 房態（${days} 天）…`);
    const { map, error } = await fetchRoomsInfo(accommodation, from, days);
    if (error) throw new Error(error);

    const toFull = [], toOpen = [], lockClosed = [], lockOpened = [], soldGap = [];
    let skippedSold = 0;
    for (const [key, cell] of map) {
      const [room_no] = key.split('|'); const date = key.slice(room_no.length + 1);
      if (cell.sold) {                                        // TRAIWAN 已有訂單 → 絕不動
        skippedSold++;
        if (!occupied.has(key)) soldGap.push(`${cell.room_name} ${date}`); // TRAIWAN 佔著但系統沒有
        continue;
      }
      if (occupied.has(key)) {
        lockClosed.push({ room_no, date });
        if (!cell.full) toFull.push({ room: cell.room_id, room_name: cell.room_name, date });  // 非滿 → 設滿
      } else {
        lockOpened.push({ room_no, date });
        if (!cell.open) toOpen.push({ room: cell.room_id, room_name: cell.room_name, date });  // 非開放 → 開回
      }
    }
    if (soldGap.length) console.log('[AI-GATE] TRAIWAN有訂單但系統沒有：', soldGap);

    if (!toFull.length && !toOpen.length) return { full: 0, opened: 0, skippedSold, soldGap, noop: true };

    const ok = window.confirm(
      `【一次性校正・以系統為準】未來 ${days} 天：\n` +
      `• 設為「滿」：${toFull.length} 晚（系統有直客/客服訂房）\n` +
      `• 開回釋出：${toOpen.length} 晚（系統無訂房的鎖/滿）\n` +
      `• 已售出不動：${skippedSold} 晚\n\n` +
      `注意：會把 TRAIWAN 上「系統沒有、且未售出」的鎖房/滿全部開回。確定執行？`
    );
    if (!ok) return { cancelled: true };

    // 分批送出（每批 200 晚，避免單次 payload 過大）
    const chunk = (arr, n) => { const o = []; for (let i = 0; i < arr.length; i += n) o.push(arr.slice(i, i + n)); return o; };
    if (toFull.length) {
      let done = 0;
      for (const part of chunk(toFull, 200)) {
        onProgress(`設為滿 ${done}/${toFull.length}…`);
        const r = await roomAction('ROOM_FULL', part);
        if ((r?.result || '').toUpperCase() !== 'SUCCESS') throw new Error(r?.error_message || '設滿失敗');
        done += part.length;
      }
    }
    if (toOpen.length) {
      let done = 0;
      for (const part of chunk(toOpen, 200)) {
        onProgress(`開回 ${done}/${toOpen.length}…`);
        const r = await roomAction('OPEN_ROOM', part);
        if ((r?.result || '').toUpperCase() !== 'SUCCESS') throw new Error(r?.error_message || '開房失敗');
        done += part.length;
      }
    }

    try { await chrome.runtime.sendMessage({ type: 'traiwan_record_locks', closed: lockClosed, opened: lockOpened }); } catch { /* 記錄失敗不影響平台 */ }
    return { full: toFull.length, opened: toOpen.length, skippedSold, soldGap };
  }

  async function deleteOrder(orderId) {
    const body = 'orders_xml=' + encodeURIComponent(`<orders><order>${orderId}</order></orders>`);
    const res = await fetch(DELETE_ORDERS_URL, {
      method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest' },
      body,
    });
    const text = await res.text();
    const ok = /<result>\s*SUCCESS\s*<\/result>/i.test(text) || /"result"\s*:\s*"SUCCESS"/i.test(text);
    return { ok, text };
  }

  // 批次取消「TRAIWAN 有訂單、系統沒有」的舊單（斷線期間客人已取消卻殘留者）。破壞性，執行前強提醒。
  async function runCancelStale(onProgress, horizonDays) {
    const accommodation = detectAccommodation();
    if (!accommodation) throw new Error('找不到民宿代碼，請先開啟「訂房 → 房間管理」頁一次再按');

    onProgress('向 AI-GATE 取得系統訂房…');
    const closeResp = await chrome.runtime.sendMessage({ type: 'traiwan_close_plan' });
    if (!closeResp?.ok) throw new Error(closeResp?.error || '取得訂房清單失敗');
    const occupied = new Set();
    for (const p of (closeResp.data?.plan || [])) for (const d of p.dates) occupied.add(`${p.room_no}|${d}`);

    const from = closeResp.data?.from;
    const days = Math.max(1, Math.min(500, horizonDays || 400));
    onProgress(`讀取 TRAIWAN 房態（${days} 天）…`);
    const { map, error } = await fetchRoomsInfo(accommodation, from, days);
    if (error) throw new Error(error);

    // 收集「TRAIWAN 已售、系統沒有」的訂單（以 order_id 去重，記錄房號/日期/來源/姓名）
    const orders = new Map();  // order_id → { source, name, cells:[{room_no,date}] }
    for (const [key, cell] of map) {
      if (!cell.sold || !cell.order_id) continue;
      if (occupied.has(key)) continue;                 // 系統也有 → 真訂單，略過
      const [room_no] = key.split('|'); const date = key.slice(room_no.length + 1);
      const o = orders.get(cell.order_id) || { source: cell.order_source, name: cell.person_name, cells: [] };
      o.cells.push({ room_no, date }); orders.set(cell.order_id, o);
    }
    const list = [...orders.entries()];
    if (!list.length) return { cancelled_orders: 0, empty: true };

    // 強提醒確認
    const preview = list.slice(0, 10).map(([id, o]) => {
      const ds = o.cells.map(c => `${c.room_no} ${c.date}`).join('、');
      return `${o.name || '-'}（${o.source || '?'}）${ds}`;
    }).join('\n');
    const ok = window.confirm(
      `將在 TRAIWAN「取消訂單」${list.length} 筆（未來 ${days} 天內、TRAIWAN 有、系統沒有者）：\n${preview}${list.length > 10 ? `\n…共 ${list.length} 筆` : ''}\n\n` +
      `⚠ 這是破壞性動作，會刪除 TRAIWAN 上的訂單。\n請先確認這些都是「客人已取消、斷線期間殘留」的舊單；\n若其中有真實有效訂單，取消將造成 no-show。\n\n確定全部取消？`
    );
    if (!ok) return { cancelled: true };

    let done = 0, okCount = 0; const fails = [];
    for (const [id, o] of list) {
      done++;
      onProgress(`取消訂單 ${done}/${list.length}…`);
      try {
        const r = await deleteOrder(id);
        if (r.ok) okCount++;
        else fails.push(`${o.name || id}（${o.source || '?'}）`);
      } catch (e) { fails.push(`${o.name || id}：${String(e.message || e)}`); }
    }
    return { cancelled_orders: okCount, failed: fails };
  }

  // ── 浮動按鈕 UI ───────────────────────────────────────────────────────────
  function ui() {
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647;font-family:"微軟正黑體",sans-serif;';
    const btn = document.createElement('button');
    btn.textContent = '抓 TRAIWAN → AI-GATE';
    btn.style.cssText = 'background:#49bbe0;color:#fff;border:none;border-radius:8px;padding:10px 14px;font-size:14px;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.25);';
    const btnClose = document.createElement('button');
    btnClose.textContent = '同步 TRAIWAN（滿／開回）';
    btnClose.style.cssText = 'display:block;margin-top:8px;background:#e4485d;color:#fff;border:none;border-radius:8px;padding:10px 14px;font-size:14px;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.25);';
    const btnReco = document.createElement('button');
    btnReco.textContent = '一次性校正（系統為準）';
    btnReco.style.cssText = 'display:block;margin-top:8px;background:#b8860b;color:#fff;border:none;border-radius:8px;padding:8px 14px;font-size:13px;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.25);';
    const btnCancel = document.createElement('button');
    btnCancel.textContent = '批次取消舊單（TRAIWAN有·系統無）';
    btnCancel.style.cssText = 'display:block;margin-top:8px;background:#7a1020;color:#fff;border:none;border-radius:8px;padding:8px 14px;font-size:12px;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.25);';
    const status = document.createElement('div');
    status.style.cssText = 'margin-top:8px;max-width:260px;background:#fff;color:#333;border:1px solid #c9caca;border-radius:8px;padding:8px;font-size:12px;line-height:1.5;display:none;white-space:pre-wrap;';
    const setStatus = (m) => { status.style.display = 'block'; status.textContent = m; };
    box.append(btn, btnClose, btnReco, btnCancel, status);
    document.body.appendChild(box);

    btnCancel.onclick = async () => {
      if (!extAlive()) { setStatus(`⚠ ${EXT_DEAD_MSG}`); return; }
      btnCancel.disabled = true; btnCancel.style.opacity = '0.6';
      try {
        setStatus('比對舊單中…');
        const r = await runCancelStale(setStatus, 400);
        if (r.cancelled) { setStatus('已取消操作'); return; }
        if (r.empty) { setStatus('沒有「TRAIWAN有、系統沒有」的訂單'); return; }
        const fails = r.failed || [];
        setStatus(
          `✅ 已取消 ${r.cancelled_orders} 筆` +
          (fails.length ? `\n⚠ ${fails.length} 筆取消失敗（可能受通路限制，需人工處理）：\n  ` + fails.slice(0, 6).join('\n  ') + (fails.length > 6 ? `\n  …共 ${fails.length}` : '') : '')
        );
      } catch (e) {
        const s = String(e?.message || e);
        setStatus(!extAlive() || /context invalidated|Extension context/i.test(s) ? `⚠ ${EXT_DEAD_MSG}` : `❌ 取消失敗：${s}`);
      } finally {
        btnCancel.disabled = false; btnCancel.style.opacity = '1';
      }
    };

    btnReco.onclick = async () => {
      if (!extAlive()) { setStatus(`⚠ ${EXT_DEAD_MSG}`); return; }
      btnReco.disabled = true; btnReco.style.opacity = '0.6';
      try {
        setStatus('全面校正比對中…');
        const r = await runReconcile(setStatus, 400);
        if (r.cancelled) { setStatus('已取消'); return; }
        const gap = r.soldGap || [];
        const gapLine = gap.length
          ? `\n⚠ TRAIWAN有訂單、系統沒有：${gap.length} 晚（可能是斷線期間客人已取消的舊單，請人工到 TRAIWAN 確認後取消）\n  ` + gap.slice(0, 10).join('\n  ') + (gap.length > 10 ? `\n  …共 ${gap.length}` : '')
          : '\nTRAIWAN有訂單、系統沒有：0';
        if (r.noop) { setStatus(`無需變更（已售不動 ${r.skippedSold}）${gapLine}`); return; }
        setStatus(`✅ 校正完成：設滿 ${r.full} 晚、開回 ${r.opened} 晚、已售不動 ${r.skippedSold}${gapLine}`);
      } catch (e) {
        const s = String(e?.message || e);
        setStatus(!extAlive() || /context invalidated|Extension context/i.test(s) ? `⚠ ${EXT_DEAD_MSG}` : `❌ 校正失敗：${s}`);
      } finally {
        btnReco.disabled = false; btnReco.style.opacity = '1';
      }
    };

    btnClose.onclick = async () => {
      if (!extAlive()) { setStatus(`⚠ ${EXT_DEAD_MSG}`); return; }
      btnClose.disabled = true; btnClose.style.opacity = '0.6';
      try {
        setStatus('開始比對…');
        const r = await runSync(setStatus);
        if (r.cancelled) { setStatus('已取消'); return; }
        if (r.empty) { setStatus('沒有需要同步的直客/客服訂房'); return; }
        setStatus(
          `✅ 完成：設滿 ${r.closed} 晚、開回 ${r.opened} 晚` +
          `\n略過：已售 ${r.skippedSold}、已滿 ${r.skippedClosed}` +
          (r.missing ? `、房態未涵蓋 ${r.missing}` : '')
        );
      } catch (e) {
        const s = String(e?.message || e);
        setStatus(!extAlive() || /context invalidated|Extension context/i.test(s) ? `⚠ ${EXT_DEAD_MSG}` : `❌ 同步失敗：${s}`);
      } finally {
        btnClose.disabled = false; btnClose.style.opacity = '1';
      }
    };

    btn.onclick = async () => {
      if (!extAlive()) { setStatus(`⚠ ${EXT_DEAD_MSG}`); return; }
      btn.disabled = true; btn.style.opacity = '0.6';
      try {
        const s = await chrome.storage.local.get(['traiwanDays']);
        const days = Math.min(400, Math.max(1, parseInt(s.traiwanDays, 10) || 150));
        setStatus('開始擷取…');
        const records = await run(days, setStatus);
        if (!records.length) { setStatus('沒有讀到訂單（可能尚未登入或無資料）'); return; }
        setStatus(`整理完成 ${records.length} 筆，推送中…`);
        const resp = await chrome.runtime.sendMessage({ type: 'traiwan_ingest', records });
        if (resp?.ok) {
          const d = resp.data || {};
          const errs = Array.isArray(d.errors) ? d.errors : [];
          let msg = `✅ 完成：新增 ${d.created ?? 0}、補齊 ${d.updated ?? 0}、略過 ${d.skipped ?? 0}`;
          if (errs.length) msg += `\n⚠ ${errs.length} 筆寫入失敗：\n${errs.slice(0, 3).join('\n')}`;
          setStatus(msg);
        } else {
          setStatus(`❌ 推送失敗：${resp?.error || '未知錯誤'}`);
        }
      } catch (e) {
        const s = String(e?.message || e);
        setStatus(!extAlive() || /context invalidated|Extension context/i.test(s) ? `⚠ ${EXT_DEAD_MSG}` : `❌ 發生錯誤：${s}`);
      } finally {
        btn.disabled = false; btn.style.opacity = '1';
      }
    };
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ui);
  else ui();
})();
