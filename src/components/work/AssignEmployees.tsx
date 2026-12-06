'use client'

// 工作項目指派給公司員工（員工會在員工專區「我的工作」看到，並納入提醒、逾期通知主管與主管每日報表）
// 只有人事／管理者／門市主管看得到（API 無權限時不顯示）
import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'

interface Emp { id: string; name: string; store: string }

export function AssignEmployees({ itemId }: { itemId: string }) {
  const t = useTranslations('Work')
  const [data, setData] = useState<{ employees: Emp[]; employee_ids: string[] } | null>(null)
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  const [msg, setMsg] = useState('')

  useEffect(() => {
    let alive = true
    fetch(`/api/work/assign?item=${encodeURIComponent(itemId)}`).then(r => r.ok ? r.json() : null).then(d => { if (alive) setData(d) }).catch(() => {})
    return () => { alive = false }
  }, [itemId])
  if (!data) return null

  const selected = new Set(data.employee_ids)
  async function toggle(id: string) {
    if (!data) return
    const next = selected.has(id) ? data.employee_ids.filter(x => x !== id) : [...data.employee_ids, id]
    setData({ ...data, employee_ids: next }); setMsg('')
    const r = await fetch('/api/work/assign', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ item_id: itemId, employee_ids: next }) })
    const d = await r.json().catch(() => ({}))
    if (r.ok) setData(s => s && { ...s, employee_ids: d.employee_ids })
    else setMsg(d.error ?? t('assignFailed'))
  }
  const names = data.employees.filter(e => selected.has(e.id)).map(e => e.name)
  const list = data.employees.filter(e => !q || e.name.toLowerCase().includes(q.toLowerCase()) || e.store.toLowerCase().includes(q.toLowerCase()))

  return (
    <div className="w-full">
      <button onClick={() => setOpen(v => !v)} className="text-xs text-muted-foreground hover:text-foreground">
        👷 {t('assignEmployees', { count: selected.size })}{names.length ? `：${names.slice(0, 3).join('、')}${names.length > 3 ? '…' : ''}` : ''}
      </button>
      {open && (
        <div className="mt-2 space-y-2 rounded-md border p-2">
          <p className="text-[11px] text-muted-foreground">{t('assignHint')}</p>
          <input value={q} onChange={e => setQ(e.target.value)} placeholder={t('assignSearch')} className="h-8 w-full rounded-md border bg-transparent px-2 text-xs" />
          <div className="max-h-56 overflow-y-auto grid grid-cols-1 sm:grid-cols-2 gap-1">
            {list.map(e => (
              <label key={e.id} className="flex items-center gap-2 rounded px-1 py-0.5 text-xs hover:bg-muted cursor-pointer">
                <input type="checkbox" checked={selected.has(e.id)} onChange={() => toggle(e.id)} />
                <span className="truncate">{e.name}</span>
                {e.store && <span className="truncate text-muted-foreground">{e.store}</span>}
              </label>
            ))}
          </div>
          {msg && <p className="text-xs text-red-500">{msg}</p>}
        </div>
      )}
    </div>
  )
}
