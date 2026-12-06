'use client'

// 員工專區／打卡頁的文字原本寫成「越文 / 中文」雙語。這裡依語系（locale cookie，與 ERP 右上角語言共用）
// 只顯示其中一種：zh-TW → 中文、vi → 越文、en → 維持雙語。並提供切換按鈕。
import { useEffect, useRef, type ReactNode } from 'react'
import { useLocale } from 'next-intl'
import { Languages } from 'lucide-react'

type Mode = 'zh' | 'vi' | 'both'

const CJK = /[㐀-鿿]/
const LATIN = /[A-Za-zÀ-ỹ]/
const ATTRS = ['placeholder', 'title', 'aria-label'] as const
// 明確標記的雙語片段：<span data-lang="vi">…</span><span data-lang="zh">…</span>（data-lang="both" 只在雙語時顯示）
const HIDE_CSS = '[data-bilang=zh] [data-lang=vi],[data-bilang=zh] [data-lang=both],[data-bilang=vi] [data-lang=zh],[data-bilang=vi] [data-lang=both]{display:none!important}'

export function modeOf(locale: string): Mode {
  return locale === 'vi' ? 'vi' : locale.startsWith('zh') ? 'zh' : 'both'
}

// 「越 / 中」或「越文句子。中文句子」→ 取一邊；不是雙語格式就原樣
export function pickLang(s: string, mode: Mode): string {
  if (mode === 'both' || !CJK.test(s) || !LATIN.test(s)) return s
  const parts = s.split(' / ')
  if (parts.length === 2 && !CJK.test(parts[0]) && LATIN.test(parts[0]) && CJK.test(parts[1])) {
    const lead = parts[0].match(/^\s*/)![0], trail = parts[1].match(/\s*$/)![0]
    const colon = /[：:]\s*$/.test(parts[1]) && !/[：:]\s*$/.test(parts[0]) ? ': ' : ''
    return mode === 'zh' ? lead + parts[1] : parts[0] + colon + trail
  }
  const i = s.search(CJK)
  const head = s.slice(0, i)
  if (i > 0 && LATIN.test(head) && /[.!?:)]\s+$/.test(head) && !CJK.test(head)) {
    const lead = s.match(/^\s*/)![0]
    return mode === 'zh' ? lead + s.slice(i) : head.trimEnd()
  }
  return s
}

function setCookie(locale: string) {
  try {
    const host = window.location.hostname
    if (host.endsWith('im-tourist.com')) {
      document.cookie = 'locale=; path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT'
      document.cookie = `locale=${locale}; path=/; domain=.im-tourist.com; max-age=31536000; SameSite=Lax`
    } else {
      document.cookie = `locale=${locale}; path=/; max-age=31536000; SameSite=Lax`
    }
  } catch { /* ignore */ }
}

export function BiLang({ children }: { children: ReactNode }) {
  const locale = useLocale()
  const mode = modeOf(locale)
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const root = ref.current
    if (!root) return
    const textOrig = new WeakMap<Text, { src: string; out: string }>()
    const attrOrig = new WeakMap<Element, Record<string, { src: string; out: string }>>()

    const doText = (n: Text) => {
      const v = n.nodeValue ?? ''
      const rec = textOrig.get(n)
      const src = rec && rec.out === v ? rec.src : v
      const out = pickLang(src, mode)
      textOrig.set(n, { src, out })
      if (out !== v) n.nodeValue = out
    }
    const doAttrs = (el: Element) => {
      for (const a of ATTRS) {
        const v = el.getAttribute(a)
        if (v == null) continue
        const recs = attrOrig.get(el) ?? {}
        const rec = recs[a]
        const src = rec && rec.out === v ? rec.src : v
        const out = pickLang(src, mode)
        recs[a] = { src, out }
        attrOrig.set(el, recs)
        if (out !== v) el.setAttribute(a, out)
      }
    }
    const walk = (node: Node) => {
      if (node.nodeType === Node.TEXT_NODE) { doText(node as Text); return }
      if (node.nodeType !== Node.ELEMENT_NODE) return
      const el = node as Element
      if (el.hasAttribute('data-bilang-skip')) return
      doAttrs(el)
      for (const c of Array.from(el.childNodes)) walk(c)
    }

    walk(root)
    const obs = new MutationObserver(list => {
      for (const m of list) {
        if (m.type === 'characterData') doText(m.target as Text)
        else if (m.type === 'attributes') doAttrs(m.target as Element)
        else m.addedNodes.forEach(walk)
      }
    })
    obs.observe(root, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: [...ATTRS] })
    return () => obs.disconnect()
  }, [mode])

  const opt = (m: Mode, label: string) => (
    <button
      type="button"
      onClick={() => { if (m !== mode) { setCookie(m === 'zh' ? 'zh-TW' : 'vi'); window.location.reload() } }}
      className={`h-7 px-2.5 rounded-full ${mode === m ? 'bg-indigo-600 text-white font-semibold' : 'text-slate-600'}`}
    >{label}</button>
  )
  return (
    <div ref={ref} className="contents" data-bilang={mode}>
      <style>{HIDE_CSS}</style>
      <div data-bilang-skip className="fixed bottom-3 left-3 z-50 inline-flex items-center gap-0.5 p-0.5 rounded-full border bg-white/95 text-xs shadow-sm">
        <Languages className="h-3.5 w-3.5 mx-1.5 text-slate-500" />
        {opt('zh', '中文')}{opt('vi', 'Tiếng Việt')}
      </div>
      {children}
    </div>
  )
}
