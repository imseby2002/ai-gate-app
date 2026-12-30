// TPBank Biz：在頁面環境記下網銀自己打的 /gateway/api/ 請求與回應（只讀），轉給 content script。
// 不改動原請求、不送表單、不發任何新請求。
(function () {
  const TAG = 'aigate-tpb'
  const MAX = 100_000
  const post = (d) => { try { window.postMessage({ __aigate_tpb: TAG, ...d }, '*') } catch (e) {} }
  const want = (u) => /\/gateway\/api\//.test(String(u || ''))
  const bodyText = (b) => (typeof b === 'string' ? b : '')
  post({ ready: true })

  const origFetch = window.fetch
  if (origFetch) {
    window.fetch = function (input, init) {
      const url = typeof input === 'string' ? input : (input && input.url) || ''
      const method = (init && init.method) || (input && input.method) || 'GET'
      const names = []
      try { new Headers((init && init.headers) || (input && input.headers)).forEach((v, k) => names.push(k)) } catch (e) {}
      const reqBody = bodyText(init && init.body)
      return origFetch.apply(this, arguments).then((res) => {
        if (want(url)) res.clone().text().then((t) => post({ kind: 'fetch', url, method, headerNames: names, reqBody, status: res.status, resBody: t.slice(0, MAX) })).catch(() => {})
        return res
      })
    }
  }

  const open = XMLHttpRequest.prototype.open
  const setH = XMLHttpRequest.prototype.setRequestHeader
  const send = XMLHttpRequest.prototype.send
  XMLHttpRequest.prototype.open = function (m, u) { this.__tpb = { method: m, url: String(u), names: [] }; return open.apply(this, arguments) }
  XMLHttpRequest.prototype.setRequestHeader = function (k, v) { try { this.__tpb && this.__tpb.names.push(k) } catch (e) {} return setH.apply(this, arguments) }
  XMLHttpRequest.prototype.send = function (body) {
    const info = this.__tpb
    if (info && want(info.url)) {
      this.addEventListener('load', () => {
        let t = ''
        try { t = typeof this.responseText === 'string' ? this.responseText : '' } catch (e) {}
        post({ kind: 'xhr', url: info.url, method: info.method, headerNames: info.names, reqBody: bodyText(body), status: this.status, resBody: t.slice(0, MAX) })
      })
    }
    return send.apply(this, arguments)
  }
})()
