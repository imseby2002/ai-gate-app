'use client'

// 已綁定人事資料的 ERP 帳號：一鍵進「目前公司」的員工專區（班表、工作、請假、薪資條、考試、個人資料）；
// 同時是多家公司員工時，可從下拉選單進其他公司的員工專區
import { useEffect, useState } from 'react'
import { useLocale } from 'next-intl'
import { IdCard, Clock, ChevronDown } from 'lucide-react'

interface Portal { company_id: string; name: string; url: string; current: boolean }

export function MyPortalButton() {
  const locale = useLocale()
  const [d, setD] = useState<{ url: string | null; portals: Portal[] } | null>(null)
  const [open, setOpen] = useState(false)
  useEffect(() => {
    let alive = true
    fetch('/api/me/employee-portal').then(r => (r.ok ? r.json() : null)).then(x => { if (alive && x) setD(x) }).catch(() => {})
    return () => { alive = false }
  }, [])
  if (!d || (!d.url && !d.portals?.length)) return null
  const label = locale === 'vi' ? 'Trang nhân viên của tôi' : locale === 'en' ? 'My employee page' : '我的員工專區'
  const punch = locale === 'vi' ? 'Chấm công' : locale === 'en' ? 'Clock in/out' : '打卡'
  const others = d.portals.filter(p => p.url !== d.url)
  const cur = d.portals.find(p => p.url === d.url)
  const pill = 'inline-flex items-center gap-1.5 h-7 px-2.5 rounded-full border border-indigo-300 bg-indigo-50 text-indigo-700 text-xs font-medium hover:bg-indigo-100'
  return (
    <span className="relative inline-flex items-center gap-1.5">
      {d.url && (
        <a href="/punch" className="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-full border border-emerald-300 bg-emerald-600 text-white text-xs font-semibold hover:bg-emerald-700">
          <Clock className="h-3.5 w-3.5" />{punch}
        </a>
      )}
      {d.url
        ? <a href={d.url} className={pill}><IdCard className="h-3.5 w-3.5" />{label}{d.portals.length > 1 && cur ? `（${cur.name}）` : ''}</a>
        : <button onClick={() => setOpen(v => !v)} className={pill}><IdCard className="h-3.5 w-3.5" />{label}<ChevronDown className="h-3 w-3" /></button>}
      {d.url && others.length > 0 && (
        <button onClick={() => setOpen(v => !v)} className="h-7 w-7 inline-flex items-center justify-center rounded-full border border-indigo-300 bg-indigo-50 text-indigo-700 hover:bg-indigo-100" aria-label="other companies">
          <ChevronDown className="h-3.5 w-3.5" />
        </button>
      )}
      {open && (d.url ? others : d.portals).length > 0 && (
        <span className="absolute left-0 top-8 z-20 min-w-48 rounded-md border bg-white dark:bg-gray-900 shadow-lg py-1">
          {(d.url ? others : d.portals).map(p => (
            <a key={p.company_id} href={p.url} className="block px-3 py-1.5 text-xs text-indigo-700 hover:bg-indigo-50">{p.name}</a>
          ))}
        </span>
      )}
    </span>
  )
}
