// 在「頁面環境」攔截後台自己打的 fetch / XMLHttpRequest（只讀 JSON），透過 window.postMessage
// 轉給 content script。純讀取，不改動原請求、不送表單。
// 另：攔下「請求參數＋表頭」供 content 端做『下一頁』重打（翻頁擷取）；重打時用頁面原本的
// 登入狀態(cookie)重新呼叫同一支列表 API，回應一樣經由下方 hook 被攔到。
(function () {
  const TAG = 'aigate-capture';
  function post(url, body) {
    try { window.postMessage({ __aigate: TAG, url: String(url || ''), body }, '*'); } catch (e) {}
  }
  function postReq(url, method, body, headers) {
    try { window.postMessage({ __aigate_req: TAG, url: String(url || ''), method: String(method || 'GET'), body, headers: headers || null }, '*'); } catch (e) {}
  }
  const isJsonCt = ct => !!ct && /json/i.test(ct);
  const parseMaybe = s => { try { return JSON.parse(s); } catch (e) { return s; } };
  // 攔請求 body：字串直接記；Blob/二進位/URLSearchParams 先轉成文字再記（GraphQL 送出常非字串）
  function captureReqBody(url, method, body, headers) {
    try {
      if (body == null || !/post|put|patch/i.test(method || '')) return;
      if (typeof body === 'string') { postReq(url, method, parseMaybe(body), headers); return; }
      if (typeof body.text === 'function') { body.text().then(t => postReq(url, method, parseMaybe(t), headers)).catch(() => {}); return; } // Blob/File
      if (body instanceof URLSearchParams) { postReq(url, method, body.toString(), headers); return; }
      if (body instanceof ArrayBuffer) { postReq(url, method, parseMaybe(new TextDecoder().decode(body)), headers); return; }
      if (ArrayBuffer.isView(body)) { postReq(url, method, parseMaybe(new TextDecoder().decode(body.buffer)), headers); return; }
    } catch (e) {}
  }
  function headersToObj(h) {
    const o = {};
    try {
      if (!h) return o;
      if (typeof h.forEach === 'function') h.forEach((v, k) => { o[k] = v; });
      else if (Array.isArray(h)) h.forEach(([k, v]) => { o[k] = v; });
      else Object.assign(o, h);
    } catch (e) {}
    return o;
  }

  // fetch
  const origFetch = window.fetch;
  if (origFetch) {
    window.fetch = function (...args) {
      try {
        const req = args[0], init = args[1] || {};
        const url = (typeof req === 'string') ? req : (req && req.url) || '';
        const method = (init.method || (req && req.method) || 'GET');
        if (init.body != null) {
          captureReqBody(url, method, init.body, headersToObj(init.headers || (req && req.headers)));
        } else if (req && typeof req === 'object' && typeof req.clone === 'function' && typeof req.text === 'function') {
          // fetch(Request) 形式：body 在 Request 物件裡，讀 clone 的文字
          req.clone().text().then(t => { if (t) postReq(url, method, parseMaybe(t), headersToObj(req.headers)); }).catch(() => {});
        }
      } catch (e) {}
      return origFetch.apply(this, args).then(res => {
        try {
          const ct = res.headers && res.headers.get && res.headers.get('content-type');
          if (isJsonCt(ct)) {
            const url = (res && res.url) || (args[0] && args[0].url) || args[0];
            res.clone().json().then(b => post(url, b)).catch(() => {});
          }
        } catch (e) {}
        return res;
      });
    };
  }

  // XMLHttpRequest
  const origOpen = XMLHttpRequest.prototype.open;
  const origSetH = XMLHttpRequest.prototype.setRequestHeader;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url) {
    this.__aigate_url = url; this.__aigate_method = method; this.__aigate_headers = {};
    return origOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.setRequestHeader = function (k, v) {
    try { (this.__aigate_headers || (this.__aigate_headers = {}))[k] = v; } catch (e) {}
    return origSetH.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function (body) {
    try {
      captureReqBody(this.__aigate_url, this.__aigate_method, body, this.__aigate_headers);
    } catch (e) {}
    this.addEventListener('load', function () {
      try {
        const ct = this.getResponseHeader && this.getResponseHeader('content-type');
        if (isJsonCt(ct) && typeof this.responseText === 'string' && this.responseText.length < 2_000_000)
          post(this.__aigate_url, JSON.parse(this.responseText));
      } catch (e) {}
    });
    return origSend.apply(this, arguments);
  };

  // 重打指定請求（下一頁）：用頁面原本的登入狀態呼叫，回應自動經由上面的 hook 被攔截。
  window.addEventListener('message', ev => {
    const d = ev.data;
    if (!d || d.__aigate_cmd !== TAG || d.action !== 'refetch' || !d.url) return;
    try {
      const method = d.method || 'POST';
      const opt = { method, credentials: 'include', headers: Object.assign({}, d.headers || {}) };
      // GET/HEAD 不可帶 body；有 body 才設 content-type 與 body
      if (!/^(get|head)$/i.test(method) && d.body != null) {
        opt.headers['content-type'] = opt.headers['content-type'] || 'application/json';
        opt.body = typeof d.body === 'string' ? d.body : JSON.stringify(d.body);
      }
      window.fetch(d.url, opt).catch(() => {});
    } catch (e) {}
  });
})();
