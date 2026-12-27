'use client'
import { useEffect, useState, useCallback, useRef } from 'react'
import { useTranslations, useLocale } from 'next-intl'
import { ChevronLeft, ChevronRight, X, Trash2 } from 'lucide-react'
import { createPortal } from 'react-dom'
import Link from 'next/link'

interface Booking {
  id: string; guest_name: string; guest_phone: string; check_in: string; check_out: string
  status: string; platform: string; num_guests: number; total_price: number | null; currency: string
  properties?: { name: string }; property_id: string | null; ical_missing_since?: string | null
  is_paid?: boolean | null; deposit_amount?: number | null
}
interface Property {
  id: string; name: string; room_count: number; base_price: number | null; currency: string
  max_guests: number; extra_guest_fee: number | null; base_guests: number; extra_fee_mode: string
  max_extra_beds: number; extra_bed_fee: number | null; extra_bed_type: string
}


const PLATFORM_COLORS: Record<string, string> = {
  booking_com: 'bg-blue-600', agoda: 'bg-purple-600', airbnb: 'bg-rose-500',
  trip_com: 'bg-sky-500', asiayo: 'bg-orange-500', easytravel: 'bg-cyan-500',
  manual: 'bg-gray-500', direct: 'bg-indigo-600', other: 'bg-gray-400',
}
const PROP_PALETTE = [
  'bg-indigo-600','bg-emerald-600','bg-amber-600','bg-rose-600',
  'bg-violet-600','bg-teal-600','bg-orange-600','bg-pink-600',
]
const STATUS_COLORS: Record<string, string> = {
  confirmed: 'bg-green-100 text-green-700',
  pending:   'bg-amber-100 text-amber-700',
  cancelled: 'bg-red-100 text-red-600',
  completed: 'bg-gray-100 text-gray-600',
  no_show:   'bg-orange-100 text-orange-700',
}

// 注意：不可用 d.toISOString()——這裡的 Date 都是用「本地午夜」建構（如 new Date(ds+'T00:00:00')），
// toISOString() 會轉成 UTC，在 UTC+8（台北）時區下午夜會被轉成前一天，導致訂單全部往前一天顯示。
function toDateStr(d: Date) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
function getDaysInMonth(y: number, m: number) { return new Date(y, m + 1, 0).getDate() }
function getFirstDayOfWeek(y: number, m: number) { return new Date(y, m, 1).getDay() }
function addDays(ds: string, n: number) {
  const d = new Date(ds + 'T00:00:00'); d.setDate(d.getDate() + n); return toDateStr(d)
}

// 房名縮短：把「加大/雙人/大床…房」收斂成「房」，例如 202蘭博大床房 → 202蘭博房
function shortRoom(name?: string | null): string {
  const n = (name ?? '').trim()
  if (!n) return '—'
  return n.replace(/(?:加大|特大|標準|精緻|豪華|經典)?(?:單人|雙人|三人|四人|家庭|和式)?(?:大|小)?床?房$/, '房')
}
// 平台簡寫：Booking.com → Booking、Trip.com → Trip
const SHORT_PLATFORM: Record<string, string> = {
  booking_com: 'Booking', agoda: 'Agoda', airbnb: 'Airbnb', trip_com: 'Trip',
  asiayo: 'AsiaYo', easytravel: 'EasyTravel', direct: '直訂', manual: '手動', other: '其他',
}
function shortPlatform(p: string): string {
  return SHORT_PLATFORM[p] ?? p.replace(/\.com$/i, '')
}
// 付款狀態小標：已付款 / 已付訂金
function payTag(bk: { is_paid?: boolean | null; deposit_amount?: number | null }): { label: string; cls: string } | null {
  if (bk.is_paid) return { label: '已付款', cls: 'bg-emerald-100 text-emerald-700' }
  if (bk.deposit_amount != null && Number(bk.deposit_amount) > 0) return { label: '已付訂金', cls: 'bg-sky-100 text-sky-700' }
  return null
}

// 從網址還原日曆目前檢視的年／月／選取日，讓從「訂單詳情」返回時能停在原本看的月份，
// 不會每次都跳回今天。只讀合法值，其餘交給預設（今天）。
function readCalendarView(): { year?: number; month?: number; selected?: string } {
  if (typeof window === 'undefined') return {}
  const sp = new URLSearchParams(window.location.search)
  const y = parseInt(sp.get('y') ?? ''), m = parseInt(sp.get('m') ?? ''), d = sp.get('d') ?? ''
  return {
    year: Number.isInteger(y) && y >= 2000 && y <= 2100 ? y : undefined,
    month: Number.isInteger(m) && m >= 1 && m <= 12 ? m - 1 : undefined,
    selected: /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : undefined,
  }
}

interface RoomLine { property_id: string; property_name: string; total_price: string; num_guests: number; extra_beds: number }
interface QuickForm {
  guest_name: string; guest_phone: string; guest_email: string
  platform_booking_id: string
  check_in: string; check_out: string; platform: string
  deposit_amount: string; is_paid: boolean; notes: string
  rooms: RoomLine[]
}

export default function CalendarPage() {
  const t = useTranslations('Booking')
  const locale = useLocale()
  const PLATFORM_NAMES: Record<string, string> = {
    booking_com: 'Booking.com', agoda: 'Agoda', airbnb: 'Airbnb',
    trip_com: 'Trip.com', asiayo: 'AsiaYo', easytravel: 'EasyTravel',
    manual: t('platform.manual'), direct: t('platform.direct'),
  }
  const STATUS_MAP: Record<string, { label: string; color: string }> = {
    confirmed: { label: t('status.confirmed'), color: STATUS_COLORS.confirmed },
    pending:   { label: t('status.pending'),   color: STATUS_COLORS.pending },
    cancelled: { label: t('status.cancelled'), color: STATUS_COLORS.cancelled },
    completed: { label: t('status.completed'), color: STATUS_COLORS.completed },
    no_show:   { label: t('status.no_show'),   color: STATUS_COLORS.no_show },
  }
  const now = new Date()
  const [year, setYear]   = useState(() => readCalendarView().year ?? now.getFullYear())
  const [month, setMonth] = useState(() => readCalendarView().month ?? now.getMonth())
  const [bookings, setBookings]     = useState<Booking[]>([])
  const [properties, setProperties] = useState<Property[]>([])
  const [filterProp, setFilterProp] = useState('')
  const [loading, setLoading]       = useState(true)
  const [selected, setSelected]     = useState<string>(() => readCalendarView().selected ?? toDateStr(now))
  const [quickOpen, setQuickOpen]   = useState(false)
  const [quickForm, setQuickForm]   = useState<QuickForm>({
    guest_name: '', guest_phone: '', guest_email: '',
    platform_booking_id: '',
    check_in: '', check_out: '', platform: 'direct',
    deposit_amount: '', is_paid: false, notes: '', rooms: [],
  })
  const [saving, setSaving] = useState(false)
  const [orderTotal, setOrderTotal] = useState('')
  // 快速加入訂單：依定價規則（週末／假日加價、每日覆蓋價、加人／加床）試算的實際金額
  const [quotes, setQuotes] = useState<Record<string, number>>({})
  const quoteKeyRef = useRef<Record<string, string>>({})
  // Mobile: toggle between calendar view and detail view
  const [mobileView, setMobileView] = useState<'calendar' | 'detail'>('calendar')
  // 房東手動關房（blocked_dates, reason=owner_block），key = `${property_id}|${date}`
  const [blocked, setBlocked] = useState<Set<string>>(new Set())
  const [togglingBlock, setTogglingBlock] = useState<string | null>(null)
  // 協作成員為「檢視者」時不可新增訂單／關房，按鈕顯示灰色
  const [canWrite, setCanWrite] = useState(true)
  useEffect(() => {
    fetch('/api/booking/active-bnb').then(r => r.json()).then(d => { if (d.canWrite === false) setCanWrite(false) }).catch(() => {})
  }, [])

  // 選定日期各房型的「當日牌價」（含週末/假日規則），供右側房價欄顯示，
  // 不再永遠顯示基礎房價。換日期才重抓。
  const [dayPrices, setDayPrices] = useState<Record<string, number>>({})
  useEffect(() => {
    if (!selected) { setDayPrices({}); return }
    fetch(`/api/booking/pricing/day?date=${selected}`)
      .then(r => r.json()).then(d => setDayPrices(d.prices ?? {})).catch(() => setDayPrices({}))
  }, [selected])

  // 房源清單不會隨月份改變，只在進頁時抓一次，換月時不重複抓（換月才會快）
  useEffect(() => {
    fetch('/api/booking/properties').then(r => r.json())
      .then(pr => setProperties((pr.properties ?? []).filter((p: Property) => p.room_count > 0)))
      .catch(() => {})
  }, [])

  // 月份資料快取（stale-while-revalidate）：換月時若已抓過，立即顯示舊資料不閃空白，
  // 同時背景重抓更新。相鄰月份預抓，讓連續翻月幾乎即時。key = 年-月-房源篩選
  const cacheRef = useRef<Map<string, { bookings: Booking[]; blocked: string[] }>>(new Map())
  const monthKey = (y: number, m: number, fp: string) => `${y}-${m}-${fp}`
  const activeKeyRef = useRef('')

  const loadMonth = useCallback(async (y: number, m: number, fp: string) => {
    const from = `${y}-${String(m + 1).padStart(2, '0')}-01`
    const lastDay = getDaysInMonth(y, m)
    const to = `${y}-${String(m + 1).padStart(2, '0')}-${lastDay}`
    const params = new URLSearchParams({ from, to, limit: '500', slim: '1' })
    if (fp) params.set('property_id', fp)
    const [bk, bl] = await Promise.all([
      fetch(`/api/booking/bookings?${params}`).then(r => r.json()),
      fetch(`/api/booking/blocked?from=${from}&to=${to}`).then(r => r.json()),
    ])
    const data = {
      bookings: (bk.bookings ?? []) as Booking[],
      blocked: ((bl.blocked ?? []) as { property_id: string; date: string }[]).map(b => `${b.property_id}|${b.date}`),
    }
    cacheRef.current.set(monthKey(y, m, fp), data)
    return data
  }, [])

  const fetchData = useCallback(async () => {
    const key = monthKey(year, month, filterProp)
    activeKeyRef.current = key
    const cached = cacheRef.current.get(key)
    if (cached) {
      // 先用快取秒顯示，背景再更新（不閃 loading）
      setBookings(cached.bookings)
      setBlocked(new Set(cached.blocked))
      setLoading(false)
    } else {
      setLoading(true)
    }
    const fresh = await loadMonth(year, month, filterProp)
    // 背景更新回來時，確認使用者還停在同一個月才套用（避免快速翻月時舊請求蓋新畫面）
    if (activeKeyRef.current !== key) return
    setBookings(fresh.bookings)
    setBlocked(new Set(fresh.blocked))
    setLoading(false)
  }, [year, month, filterProp, loadMonth])

  useEffect(() => { fetchData() }, [fetchData])

  // 預抓前後一個月，連續翻月幾乎即時（已在快取則略過）
  useEffect(() => {
    const prev = month === 0 ? { y: year - 1, m: 11 } : { y: year, m: month - 1 }
    const next = month === 11 ? { y: year + 1, m: 0 } : { y: year, m: month + 1 }
    for (const { y, m } of [prev, next]) {
      if (!cacheRef.current.has(monthKey(y, m, filterProp))) loadMonth(y, m, filterProp).catch(() => {})
    }
  }, [year, month, filterProp, loadMonth])

  // 把目前檢視的年／月／選取日寫回網址（不重新載入），這樣點進訂單詳情再返回時能停在原本月份
  useEffect(() => {
    if (typeof window === 'undefined') return
    const sp = new URLSearchParams(window.location.search)
    sp.set('y', String(year)); sp.set('m', String(month + 1)); sp.set('d', selected)
    window.history.replaceState(window.history.state, '', `${window.location.pathname}?${sp.toString()}`)
  }, [year, month, selected])

  function prevMonth() { if (month === 0) { setYear(y => y - 1); setMonth(11) } else setMonth(m => m - 1) }
  function nextMonth() { if (month === 11) { setYear(y => y + 1); setMonth(0) } else setMonth(m => m + 1) }

  const propColorMap: Record<string, string> = {}
  properties.forEach((p, i) => { propColorMap[p.id] = PROP_PALETTE[i % PROP_PALETTE.length] })

  const visibleProps = filterProp ? properties.filter(p => p.id === filterProp) : properties
  const totalRooms = visibleProps.reduce((s, p) => s + p.room_count, 0)

  const dateBookings: Record<string, Booking[]> = {}
  for (const bk of bookings) {
    if (bk.status === 'cancelled') continue
    const cur = new Date(bk.check_in + 'T00:00:00')
    const end = new Date(bk.check_out + 'T00:00:00')
    while (cur < end) {
      const ds = toDateStr(cur)
      if (!dateBookings[ds]) dateBookings[ds] = []
      dateBookings[ds].push(bk)
      cur.setDate(cur.getDate() + 1)
    }
  }

  function isClosed(propertyId: string, ds: string) {
    return blocked.has(`${propertyId}|${ds}`)
  }

  function availableCount(ds: string) {
    const bks = dateBookings[ds] ?? []
    return visibleProps.reduce((s, p) =>
      isClosed(p.id, ds) ? s : s + Math.max(0, p.room_count - bks.filter(b => b.property_id === p.id).length), 0)
  }

  async function toggleClosed(propertyId: string, ds: string) {
    const key = `${propertyId}|${ds}`
    const closing = !blocked.has(key)
    setTogglingBlock(key)
    try {
      const res = await fetch('/api/booking/blocked', {
        method: closing ? 'POST' : 'DELETE', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ property_id: propertyId, dates: [ds] }),
      })
      if (!res.ok) { const d = await res.json().catch(() => ({})); alert(d.error ?? '儲存失敗'); return }
      setBlocked(prev => {
        const next = new Set(prev)
        if (closing) next.add(key); else next.delete(key)
        return next
      })
    } finally { setTogglingBlock(null) }
  }

  function selectDate(ds: string) {
    setSelected(ds)
    setMobileView('detail')
  }

  const daysInMonth   = getDaysInMonth(year, month)
  const firstDay      = getFirstDayOfWeek(year, month)
  const todayStr      = toDateStr(now)
  const monthName     = new Date(year, month, 1).toLocaleDateString(locale, { year: 'numeric', month: 'long' })
  const showAllProps  = !filterProp && properties.length > 1
  const selectedBookings = dateBookings[selected] ?? []

  function chipColor(bk: Booking) {
    return showAllProps ? (propColorMap[bk.property_id ?? ''] ?? 'bg-gray-500') : (PLATFORM_COLORS[bk.platform] ?? 'bg-gray-500')
  }
  function chipLabel(bk: Booking) {
    const g = bk.guest_name || PLATFORM_NAMES[bk.platform] || bk.platform
    if (showAllProps && bk.properties?.name) return `[${bk.properties.name.slice(0, 4)}] ${g}`
    return g
  }

  // 佔位訂單（guest_name = '(待補充)' 或 '(iCal 訂單)' 等），在日曆旁直接顯示刪除按鈕
  const isPlaceholder = (bk: Booking) => {
    const name = (bk.guest_name ?? '').trim()
    return name === '(待補充)' || name === '(iCal 訂單)' || name === '(Trip.com 訂單)' || /^RoomStatus/i.test(name) || /^Fully booked$/i.test(name)
  }
  async function removeBooking(id: string) {
    if (!window.confirm(t('bookings.toast.deleteConfirm'))) return
    try {
      const res = await fetch('/api/booking/bookings', {
        method: 'DELETE', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id }),
      })
      if (!res.ok) { const d = await res.json().catch(() => ({})); alert(d.error ?? t('bookings.toast.deleteFailed')); return }
      setBookings(prev => prev.filter(b => b.id !== id))
    } catch { alert(t('bookings.toast.networkError')) }
  }

  // 有人工資料、但事件已從平台 feed 消失（疑似客人取消）。不自動刪，由民宿主確認後一鍵釋出。
  // 需「持續消失 ≥ 60 分」才顯示，避免平台偶發回傳殘缺 feed 造成短暫誤標。
  const suspectedCancelled = (bk: Booking) =>
    !!bk.ical_missing_since && bk.status !== 'cancelled' &&
    (Date.now() - new Date(bk.ical_missing_since).getTime()) >= 60 * 60 * 1000
  // 衝突（同房型同一晚有超過房數的有效訂單）。排除佔位單與疑似已取消，避免誤報。
  function conflictProps(ds: string): Property[] {
    const bks = (dateBookings[ds] ?? []).filter(b => !isPlaceholder(b) && !suspectedCancelled(b))
    return visibleProps.filter(p =>
      bks.filter(b => b.property_id === p.id).length > p.room_count)
  }

  async function releaseBooking(id: string) {
    if (!window.confirm(t('calendar.releaseConfirm'))) return
    try {
      const res = await fetch('/api/booking/bookings', {
        method: 'DELETE', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id }),
      })
      if (!res.ok) { const d = await res.json().catch(() => ({})); alert(d.error ?? t('bookings.toast.deleteFailed')); return }
      setBookings(prev => prev.filter(b => b.id !== id))
    } catch { alert(t('bookings.toast.networkError')) }
  }

  function openQuick(p: Property, ds: string) {
    setQuickOpen(true)
    setOrderTotal('')
    quoteKeyRef.current = {}
    const defaultGuests = p.base_guests ?? 2
    setQuickForm({
      guest_name: '', guest_phone: '', guest_email: '',
      platform_booking_id: '',
      check_in: ds, check_out: addDays(ds, 1), platform: 'direct',
      deposit_amount: '', is_paid: false, notes: '',
      rooms: [{ property_id: p.id, property_name: p.name, total_price: p.base_price ? String(p.base_price) : '', num_guests: defaultGuests, extra_beds: 0 }],
    })
  }

  // 同一位旅客一次訂多間房型時，不用分開跑一次流程——加進同一筆表單，
  // 送出時每個房型各自建一筆訂單，共用旅客姓名/電話/日期/通路。
  function addRoomLine(propertyId: string) {
    if (!propertyId) return
    const p = properties.find(x => x.id === propertyId)
    if (!p || quickForm.rooms.some(r => r.property_id === propertyId)) return
    const defaultGuests = p.base_guests ?? 2
    setQuickForm(f => ({
      ...f,
      rooms: [...f.rooms, { property_id: p.id, property_name: p.name, total_price: p.base_price ? String(p.base_price) : '', num_guests: defaultGuests, extra_beds: 0 }],
    }))
  }
  function removeRoomLine(propertyId: string) {
    setQuickForm(f => f.rooms.length <= 1 ? f : { ...f, rooms: f.rooms.filter(r => r.property_id !== propertyId) })
  }
  function updateRoomLine(propertyId: string, patch: Partial<RoomLine>) {
    setQuickForm(f => ({ ...f, rooms: f.rooms.map(r => r.property_id === propertyId ? { ...r, ...patch } : r) }))
  }

  // 房型／日期／人數／加床變動時，向後端取「含定價規則」的實際總價，自動帶入金額欄位。
  // 以 composite key 比對，避免重複請求或蓋掉使用者手動改過又沒變動參數的金額。
  const roomsSig = quickForm.rooms.map(r => `${r.property_id}:${r.num_guests}:${r.extra_beds}`).join(',')
  useEffect(() => {
    if (!quickOpen) return
    const ci = quickForm.check_in, co = quickForm.check_out
    if (!ci || !co) return
    for (const r of quickForm.rooms) {
      const key = `${r.property_id}|${ci}|${co}|${r.num_guests}|${r.extra_beds}`
      if (quoteKeyRef.current[r.property_id] === key) continue
      quoteKeyRef.current[r.property_id] = key
      const pid = r.property_id
      fetch(`/api/booking/quote?property_id=${pid}&check_in=${ci}&check_out=${co}&num_guests=${r.num_guests}&extra_beds=${r.extra_beds}`)
        .then(res => res.json())
        .then(d => {
          const total = d?.quote?.total
          if (typeof total !== 'number') return
          setQuotes(q => ({ ...q, [key]: total }))
          setQuickForm(f => ({ ...f, rooms: f.rooms.map(x => x.property_id === pid ? { ...x, total_price: String(total) } : x) }))
        })
        .catch(() => {})
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quickOpen, quickForm.check_in, quickForm.check_out, roomsSig])

  // 多間房型合訂常常整單有折扣，房東自己去算每間該分多少很麻煩——
  // 直接輸入折扣後的訂單總額，平均分配到目前選的每個房型（除不盡的差額算到最後一間），
  // 分配完仍可個別微調。
  function applyOrderTotal() {
    const total = parseFloat(orderTotal)
    const n = quickForm.rooms.length
    if (!total || n === 0) return
    const base = Math.floor(total / n)
    setQuickForm(f => ({
      ...f,
      rooms: f.rooms.map((r, i) => ({ ...r, total_price: String(i === n - 1 ? total - base * (n - 1) : base) })),
    }))
  }

  async function saveQuick() {
    setSaving(true)
    try {
      // 同一次送出的房型（不管有沒有填單號）一律算同一張訂單——改叫
      // /api/booking/orders 一次建立，不再對每個房型各自呼叫一次 /api/booking/bookings
      // （那樣建出來的多筆房型只靠使用者自己填的單號軟性關聯，沒填單號就完全連不起來）。
      const res = await fetch('/api/booking/orders', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          guest_name: quickForm.guest_name, guest_phone: quickForm.guest_phone, guest_email: quickForm.guest_email,
          platform_booking_id: quickForm.platform_booking_id || null,
          check_in: quickForm.check_in, check_out: quickForm.check_out,
          platform: quickForm.platform,
          deposit_amount: quickForm.deposit_amount ? parseFloat(quickForm.deposit_amount) : null,
          is_paid: quickForm.is_paid,
          notes: quickForm.notes.trim() || null,
          source: 'manual',
          rooms: quickForm.rooms.map(r => ({
            property_id: r.property_id,
            num_guests: r.num_guests,
            extra_beds: r.extra_beds,
            total_price: r.total_price ? parseFloat(r.total_price) : null,
          })),
        }),
      })
      const d = await res.json()
      if (!res.ok) { alert(d.error ?? '儲存失敗'); return }
      setQuickOpen(false); fetchData()
    } finally { setSaving(false) }
  }

  const selLabel = selected
    ? new Date(selected + 'T00:00:00').toLocaleDateString(locale, { month: 'long', day: 'numeric', weekday: 'short' })
    : ''

  // ── Shared sub-panels ───────────────────────────────────

  const CalendarPanel = (
    <div className="flex flex-col h-full bg-white overflow-hidden">
      {/* Header */}
      <div className="p-3 border-b space-y-2 shrink-0">
        <div className="flex items-center gap-2">
          {properties.length > 0 && (
            <select value={filterProp} onChange={e => { setFilterProp(e.target.value); setSelected(todayStr) }}
              className="border rounded-lg px-2 py-1.5 bg-white text-sm focus:outline-none flex-1 min-w-0">
              <option value="">{t('calendar.allProperties')}</option>
              {properties.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          )}
          <div className="flex items-center gap-1 shrink-0">
            <button onClick={prevMonth} className="p-1.5 rounded-lg hover:bg-gray-100"><ChevronLeft className="h-4 w-4" /></button>
            <span className="text-sm font-semibold text-gray-900 w-24 text-center">{monthName}</span>
            <button onClick={nextMonth} className="p-1.5 rounded-lg hover:bg-gray-100"><ChevronRight className="h-4 w-4" /></button>
          </div>
        </div>
        {showAllProps && (
          <div className="flex flex-wrap gap-2">
            {properties.map((p, i) => (
              <div key={p.id} className="flex items-center gap-1 text-xs text-gray-600 cursor-pointer hover:underline" onClick={() => setFilterProp(p.id)}>
                <span className={`w-2 h-2 rounded-sm ${PROP_PALETTE[i % PROP_PALETTE.length]}`} />
                {p.name}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Grid */}
      {loading ? (
        <div className="flex-1 flex items-center justify-center text-gray-400 text-sm">{t('common.loading')}</div>
      ) : (
        <div className="flex-1 overflow-y-auto">
          <div className="grid grid-cols-7 border-b bg-gray-50">
            {[0,1,2,3,4,5,6].map(i => (
              <div key={i} className="text-center text-xs font-medium text-gray-500 py-2">{t(`roomgrid.day.${i}`)}</div>
            ))}
          </div>
          <div className="grid grid-cols-7">
            {Array.from({ length: firstDay }).map((_, i) => (
              <div key={`e${i}`} className="h-14 sm:h-16 border-b border-r bg-gray-50/60" />
            ))}
            {Array.from({ length: daysInMonth }).map((_, i) => {
              const day  = i + 1
              const ds   = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`
              const daybks = dateBookings[ds] ?? []
              const avail  = totalRooms > 0 ? availableCount(ds) : null
              const isFull = avail !== null && avail === 0
              const conflicts = conflictProps(ds)
              const hasConflict = conflicts.length > 0
              const isToday = ds === todayStr
              const isSel   = ds === selected
              const col = (firstDay + i) % 7
              return (
                <div key={ds} onClick={() => selectDate(ds)}
                  title={hasConflict ? `房型重複：${conflicts.map(p => p.name).join('、')}` : undefined}
                  className={`h-14 sm:h-16 border-b border-r p-1 cursor-pointer transition-colors
                    ${hasConflict ? 'bg-red-100 ring-2 ring-inset ring-red-400 hover:bg-red-100'
                      : isSel ? 'bg-sky-50 ring-2 ring-inset ring-sky-400' : isFull ? 'bg-red-50/50 hover:bg-red-50' : 'hover:bg-gray-50'}
                    ${col === 0 ? 'text-red-500' : col === 6 ? 'text-blue-500' : ''}`}>
                  <div className="flex items-start justify-between">
                    <span className={`text-xs font-semibold w-5 h-5 flex items-center justify-center rounded-full
                      ${isToday ? 'bg-sky-500 text-white' : ''}`}>{day}</span>
                    {hasConflict ? (
                      <span className="text-[9px] font-bold leading-none px-1 py-0.5 rounded bg-red-600 text-white">重複</span>
                    ) : avail !== null && totalRooms > 0 && (
                      <span className={`text-[9px] font-bold leading-none px-1 py-0.5 rounded ${isFull ? 'text-red-600' : 'text-gray-400'}`}>
                        {isFull ? t('calendar.full') : `${avail}/${totalRooms}`}
                      </span>
                    )}
                  </div>
                  <div className="space-y-0.5 mt-0.5 hidden sm:block">
                    {daybks.slice(0, 2).map((bk, bi) => (
                      <div key={`${bk.id}-${bi}`}
                        className={`text-[9px] text-white px-1 py-px rounded truncate ${chipColor(bk)}`}>
                        {chipLabel(bk)}
                      </div>
                    ))}
                    {daybks.length > 2 && (
                      <div className="text-[9px] text-gray-400 px-0.5">+{daybks.length - 2}</div>
                    )}
                  </div>
                  {/* Mobile: just a dot if has bookings */}
                  {daybks.length > 0 && (
                    <div className="sm:hidden flex gap-0.5 mt-0.5">
                      {daybks.slice(0, 3).map((bk, bi) => (
                        <span key={bi} className={`w-1.5 h-1.5 rounded-full ${chipColor(bk)}`} />
                      ))}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )

  const DetailPanel = (
    <div className="flex flex-col flex-1 overflow-y-auto bg-gray-50">
      {/* Available rooms panel */}
      <div className="bg-white border-b">
        <div className="bg-sky-500 text-white px-4 py-3 text-sm font-semibold flex items-center gap-3">
          <span>{selLabel}</span>
          <span className="ml-auto">{t('calendar.emptyLabel')} <span className="text-xl font-bold">{availableCount(selected)}</span> {t('calendar.roomUnit')}</span>
        </div>
        {loading ? (
          <div className="py-8 text-center text-sm text-gray-400">{t('common.loading')}</div>
        ) : visibleProps.length === 0 ? (
          <div className="py-8 text-center text-sm text-gray-400">{t('calendar.noRoomTypes')}</div>
        ) : (
          <table className="w-full text-sm">
            <thead className="bg-gray-50 border-b text-xs text-gray-500">
              <tr>
                <th className="text-left px-4 py-2.5">{t('calendar.col.room')}</th>
                <th className="px-3 py-2.5 text-center">{t('calendar.col.price')}</th>
                <th className="px-3 py-2.5 text-center">{t('calendar.col.avail')}</th>
                <th className="px-3 py-2.5 text-center hidden sm:table-cell">{t('calendar.col.booked')}</th>
                <th className="px-3 py-2.5 text-center">{t('calendar.col.order')}</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {visibleProps.map(p => {
                const bksThis = selectedBookings.filter(b => b.property_id === p.id)
                const closed = isClosed(p.id, selected)
                const av = closed ? 0 : Math.max(0, p.room_count - bksThis.length)
                const toggling = togglingBlock === `${p.id}|${selected}`
                return (
                  <tr key={p.id} className={closed ? 'bg-gray-50' : av === 0 ? 'opacity-40' : 'hover:bg-gray-50'}>
                    <td className="px-4 py-3 font-medium text-gray-900">
                      {p.name}
                      {closed && <span className="ml-2 text-[10px] font-semibold px-1.5 py-0.5 rounded bg-gray-200 text-gray-600">{t('calendar.closed')}</span>}
                    </td>
                    <td className="px-3 py-3 text-center text-gray-700 text-xs">
                      {(() => { const pr = dayPrices[p.id] ?? p.base_price; return pr ? Number(pr).toLocaleString() : '—' })()}
                    </td>
                    <td className={`px-3 py-3 text-center font-bold text-base ${closed ? 'text-gray-400' : 'text-emerald-600'}`}>{av}</td>
                    <td className="px-3 py-3 text-center text-gray-500 hidden sm:table-cell">{bksThis.length}</td>
                    <td className="px-3 py-3 text-center">
                      <div className="flex items-center justify-center gap-1.5">
                        <button disabled={av === 0 || !canWrite} onClick={() => openQuick(p, selected)}
                          title={!canWrite ? '檢視者無法修改' : undefined}
                          className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-sky-500 text-white hover:bg-sky-600 disabled:opacity-30 disabled:cursor-not-allowed transition-colors">
                          {t('calendar.add')}
                        </button>
                        {(closed || bksThis.length < p.room_count) && (
                          <button disabled={toggling || !canWrite} onClick={() => toggleClosed(p.id, selected)}
                            title={!canWrite ? '檢視者無法修改' : undefined}
                            className={`px-2.5 py-1.5 rounded-lg text-xs font-semibold border transition-colors disabled:opacity-40 disabled:cursor-not-allowed
                              ${closed ? 'border-emerald-300 text-emerald-600 hover:bg-emerald-50' : 'border-gray-300 text-gray-500 hover:bg-gray-100'}`}>
                            {closed ? t('calendar.openRoom') : t('calendar.closeRoom')}
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
      </div>

      {/* Booked rooms panel */}
      <div className="bg-white flex-1">
        <div className="bg-rose-500 text-white px-4 py-3 text-sm font-semibold flex items-center gap-3">
          <span>{selLabel}</span>
          <span className="ml-auto">{t('calendar.soldLabel')} <span className="text-xl font-bold">{selectedBookings.length}</span> {t('calendar.roomUnit')}</span>
        </div>
        {loading ? (
          <div className="py-8 text-center text-sm text-gray-400">{t('common.loading')}</div>
        ) : selectedBookings.length === 0 ? (
          <div className="py-8 text-center text-sm text-gray-400">{t('calendar.noBookings')}</div>
        ) : (
          <>
            {/* Mobile booking cards */}
            <div className="sm:hidden divide-y">
              {selectedBookings.map(bk => {
                const st = STATUS_MAP[bk.status]
                return (
                  <div key={bk.id} className="p-4 space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <Link href={`/booking/bookings/${bk.id}`} className="font-medium text-indigo-600 truncate">
                        {bk.guest_name || '—'}
                      </Link>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <span className={`text-[10px] px-2 py-0.5 rounded-full font-medium ${st?.color ?? 'bg-gray-100 text-gray-600'}`}>
                          {st?.label ?? bk.status}
                        </span>
                        {suspectedCancelled(bk) && (
                          <button onClick={() => releaseBooking(bk.id)} title={t('calendar.releaseSuspect')}
                            className="text-[10px] px-2 py-0.5 rounded-full font-medium bg-amber-100 text-amber-700 hover:bg-amber-200">
                            {t('calendar.suspectBadge')}
                          </button>
                        )}
                        {isPlaceholder(bk) && (
                          <button onClick={() => removeBooking(bk.id)} title={t('bookings.delete')}
                            className="p-1 rounded text-gray-400 hover:text-red-600 hover:bg-red-50">
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center gap-2 text-xs text-gray-500">
                      <span className={bk.property_id ? '' : 'text-amber-600 font-medium'}>{bk.property_id ? shortRoom(bk.properties?.name) : '房型未定'}</span>
                      {payTag(bk) && (
                        <span className={`text-[10px] px-2 py-0.5 rounded-full font-medium ${payTag(bk)!.cls}`}>{payTag(bk)!.label}</span>
                      )}
                    </div>
                    <div className="flex items-center justify-between text-xs text-gray-400">
                      <span>{shortPlatform(bk.platform)}</span>
                      <span>{bk.total_price ? `NT$ ${Number(bk.total_price).toLocaleString()}` : '—'}</span>
                    </div>
                  </div>
                )
              })}
            </div>
            {/* Desktop table */}
            <table className="hidden sm:table w-full text-sm">
              <thead className="bg-gray-50 border-b text-xs text-gray-500">
                <tr>
                  <th className="text-left px-5 py-2.5">{t('calendar.bcol.room')}</th>
                  <th className="text-left px-3 py-2.5">{t('calendar.bcol.price')}</th>
                  <th className="text-left px-3 py-2.5">{t('calendar.bcol.booker')}</th>
                  <th className="text-left px-3 py-2.5">{t('calendar.bcol.source')}</th>
                  <th className="text-left px-3 py-2.5">{t('calendar.bcol.status')}</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {selectedBookings.map(bk => {
                  const st = STATUS_MAP[bk.status]
                  return (
                    <tr key={bk.id} className="hover:bg-gray-50">
                      <td className="px-5 py-3 whitespace-nowrap">{bk.property_id
                        ? <span className="text-gray-700">{shortRoom(bk.properties?.name)}</span>
                        : <span className="text-amber-600 font-medium">房型未定</span>}</td>
                      <td className="px-3 py-3 text-gray-600 whitespace-nowrap">
                        {bk.total_price ? `NT$ ${Number(bk.total_price).toLocaleString()}` : '—'}
                      </td>
                      <td className="px-3 py-3">
                        <Link href={`/booking/bookings/${bk.id}`} className="font-medium text-indigo-600 hover:underline">
                          {bk.guest_name || '—'}
                        </Link>
                      </td>
                      <td className="px-3 py-3 text-gray-500 text-xs">{shortPlatform(bk.platform)}</td>
                      <td className="px-3 py-3">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className={`text-[10px] px-2 py-0.5 rounded-full font-medium ${st?.color ?? 'bg-gray-100 text-gray-600'}`}>
                            {st?.label ?? bk.status}
                          </span>
                          {payTag(bk) && (
                            <span className={`text-[10px] px-2 py-0.5 rounded-full font-medium ${payTag(bk)!.cls}`}>{payTag(bk)!.label}</span>
                          )}
                          {suspectedCancelled(bk) && (
                            <button onClick={() => releaseBooking(bk.id)} title={t('calendar.releaseSuspect')}
                              className="text-[10px] px-2 py-0.5 rounded-full font-medium bg-amber-100 text-amber-700 hover:bg-amber-200">
                              {t('calendar.suspectBadge')}
                            </button>
                          )}
                          {isPlaceholder(bk) && (
                            <button onClick={() => removeBooking(bk.id)} title={t('bookings.delete')}
                              className="p-1 rounded text-gray-400 hover:text-red-600 hover:bg-red-50">
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </>
        )}
      </div>
    </div>
  )

  return (
    <div className="flex flex-col h-full overflow-hidden">
      {/* Mobile tab toggle */}
      <div className="sm:hidden flex border-b bg-white shrink-0">
        <button onClick={() => setMobileView('calendar')}
          className={`flex-1 py-3 text-sm font-semibold transition-colors border-b-2
            ${mobileView === 'calendar' ? 'text-sky-600 border-sky-500' : 'text-gray-500 border-transparent'}`}>
          {t('nav.calendar')}
        </button>
        <button onClick={() => setMobileView('detail')}
          className={`flex-1 py-3 text-sm font-semibold transition-colors border-b-2
            ${mobileView === 'detail' ? 'text-sky-600 border-sky-500' : 'text-gray-500 border-transparent'}`}>
          {selLabel || t('detail.title')}
        </button>
      </div>

      {/* Desktop: side-by-side | Mobile: single view */}
      <div className="flex flex-1 overflow-hidden">
        <div className={`${mobileView === 'calendar' ? 'flex' : 'hidden'} sm:flex w-full sm:w-[420px] sm:shrink-0 sm:border-r flex-col overflow-hidden`}>
          {CalendarPanel}
        </div>
        <div className={`${mobileView === 'detail' ? 'flex flex-col' : 'hidden'} sm:flex sm:flex-col flex-1 overflow-hidden`}>
          {DetailPanel}
        </div>
      </div>

      {/* Quick booking modal */}
      {quickOpen && createPortal(
        <div className="fixed inset-0 bg-black/40 z-[9999] flex items-end sm:items-center justify-center sm:p-4"
          onClick={e => { if (e.target === e.currentTarget) setQuickOpen(false) }}>
          <div className="bg-white rounded-t-2xl sm:rounded-2xl shadow-xl w-full sm:max-w-md p-5 space-y-4 max-h-[92dvh] overflow-y-auto">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="font-bold text-gray-900">{t('calendar.quickTitle')}</h3>
                <div className="text-xs text-gray-400 mt-0.5">{t('calendar.roomsSelectedTitle', { count: quickForm.rooms.length })}　{quickForm.check_in}</div>
              </div>
              <button onClick={() => setQuickOpen(false)} className="p-1.5 rounded-lg hover:bg-gray-100">
                <X className="h-4 w-4 text-gray-500" />
              </button>
            </div>

            {/* 已選房型（可加多間，共用下方旅客資訊一次送出） */}
            <div className="space-y-3">
              {quickForm.rooms.map(r => {
                const prop = properties.find(p => p.id === r.property_id)
                // 計算試算費用
                const nights = (() => {
                  const ci = new Date(r.property_id && quickForm.check_in ? quickForm.check_in + 'T00:00:00' : '')
                  const co = new Date(quickForm.check_out + 'T00:00:00')
                  const diff = Math.round((co.getTime() - ci.getTime()) / 86400000)
                  return diff > 0 ? diff : 1
                })()
                const calcNights = (() => {
                  const ci = new Date(quickForm.check_in + 'T00:00:00')
                  const co = new Date(quickForm.check_out + 'T00:00:00')
                  const diff = Math.round((co.getTime() - ci.getTime()) / 86400000)
                  return diff > 0 ? diff : 1
                })()
                const basePrice = prop?.base_price ?? 0
                const extraGuestFee = prop?.extra_guest_fee ?? 0
                const extraBedFee = prop?.extra_bed_fee ?? 0
                const baseGuests = prop?.base_guests ?? 2
                const feeMode = prop?.extra_fee_mode ?? 'by_guest'
                const extraPersonCharge = feeMode === 'by_guest'
                  ? Math.max(0, r.num_guests - baseGuests) * extraGuestFee * calcNights
                  : 0
                const extraBedCharge = r.extra_beds * extraBedFee * calcNights
                const quotedTotal = quotes[`${r.property_id}|${quickForm.check_in}|${quickForm.check_out}|${r.num_guests}|${r.extra_beds}`]
                const hasQuote = typeof quotedTotal === 'number'
                const calcTotal = hasQuote ? quotedTotal : basePrice * calcNights + extraPersonCharge + extraBedCharge
                const hasExtraBeds = (prop?.max_extra_beds ?? 0) > 0
                void nights // suppress unused warning

                return (
                  <div key={r.property_id} className="bg-gray-50 border rounded-lg p-3 space-y-2">
                    <div className="flex items-center justify-between">
                      <div className="text-sm font-medium text-gray-800 truncate">{r.property_name}</div>
                      {quickForm.rooms.length > 1 && (
                        <button onClick={() => removeRoomLine(r.property_id)} className="p-1 text-gray-400 hover:text-red-500 shrink-0 ml-2">
                          <X className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>

                    {/* 人數 + 加床 */}
                    <div className="flex gap-2 flex-wrap">
                      <div className="space-y-0.5 flex-1 min-w-[80px]">
                        <label className="text-[11px] text-gray-500">
                          {t('bookings.form.guests')}
                          {prop && <span className="ml-1 text-gray-400">(max {prop.max_guests})</span>}
                        </label>
                        <input type="number" min={1} max={prop?.max_guests ?? 99} value={r.num_guests}
                          onChange={e => updateRoomLine(r.property_id, { num_guests: Math.min(parseInt(e.target.value) || 1, prop?.max_guests ?? 99) })}
                          className="w-full text-xs border rounded px-2 py-1.5 focus:outline-none focus:ring-2 focus:ring-sky-300" />
                        {prop && feeMode === 'by_guest' && extraGuestFee > 0 && (
                          <p className="text-[10px] text-gray-400">第{baseGuests + 1}人起 +{extraGuestFee.toLocaleString()}/人/晚</p>
                        )}
                      </div>
                      {hasExtraBeds && (
                        <div className="space-y-0.5 flex-1 min-w-[80px]">
                          <label className="text-[11px] text-gray-500">
                            {t('calendar.extraBeds')}
                            <span className="ml-1 text-gray-400">
                              ({prop?.extra_bed_type === 'double' ? t('calendar.bedTypeDouble') : t('calendar.bedTypeSingle')})
                            </span>
                          </label>
                          <select value={r.extra_beds}
                            onChange={e => updateRoomLine(r.property_id, { extra_beds: parseInt(e.target.value) })}
                            className="w-full text-xs border rounded px-2 py-1.5 focus:outline-none focus:ring-2 focus:ring-sky-300">
                            {Array.from({ length: (prop?.max_extra_beds ?? 0) + 1 }, (_, i) => (
                              <option key={i} value={i}>{i === 0 ? t('calendar.noBed') : `${i} ${t('calendar.bedUnit')}`}</option>
                            ))}
                          </select>
                          {extraBedFee > 0 && (
                            <p className="text-[10px] text-gray-400">+{extraBedFee.toLocaleString()}/床/晚</p>
                          )}
                        </div>
                      )}
                      <div className="space-y-0.5 flex-1 min-w-[100px]">
                        <label className="text-[11px] text-gray-500">{t('bookings.form.amount')}</label>
                        <input type="number" value={r.total_price}
                          onChange={e => updateRoomLine(r.property_id, { total_price: e.target.value })}
                          placeholder={t('bookings.form.amount')}
                          className="w-full text-xs border rounded px-2 py-1.5 focus:outline-none focus:ring-2 focus:ring-sky-300" />
                      </div>
                    </div>

                    {/* 費用試算提示 */}
                    {prop && calcTotal > 0 && (
                      <div className="flex items-center justify-between text-[11px] text-gray-400 bg-white rounded px-2 py-1 border">
                        <span>
                          {hasQuote ? (
                            `依定價規則${calcNights > 1 ? ` · ${calcNights}晚` : ''}`
                          ) : (
                            <>
                              底 {basePrice.toLocaleString()} × {calcNights}晚
                              {extraPersonCharge > 0 && ` + 加人 ${extraPersonCharge.toLocaleString()}`}
                              {extraBedCharge > 0 && ` + 加床 ${extraBedCharge.toLocaleString()}`}
                            </>
                          )}
                        </span>
                        <button type="button"
                          onClick={() => updateRoomLine(r.property_id, { total_price: String(calcTotal) })}
                          className="ml-2 text-sky-600 font-semibold hover:underline shrink-0">
                          = {calcTotal.toLocaleString()} ↑
                        </button>
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
            {quickForm.rooms.length > 1 && (
              <div className="flex items-center gap-2">
                <input type="number" value={orderTotal} onChange={e => setOrderTotal(e.target.value)}
                  placeholder={t('bookings.form.orderTotalPlaceholder')}
                  className="flex-1 text-xs border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-sky-300" />
                <button onClick={applyOrderTotal} disabled={!orderTotal}
                  className="shrink-0 text-xs font-medium px-3 py-2 rounded-lg border text-sky-600 border-sky-300 hover:bg-sky-50 disabled:opacity-40">
                  {t('bookings.form.orderTotalApply')}
                </button>
              </div>
            )}
            {properties.some(p => !quickForm.rooms.some(r => r.property_id === p.id)) && (
              <select value="" onChange={e => addRoomLine(e.target.value)}
                className="w-full text-xs border rounded-lg px-3 py-2 text-gray-500 focus:outline-none focus:ring-2 focus:ring-sky-300">
                <option value="">{t('calendar.addAnotherRoom')}</option>
                {properties.filter(p => !quickForm.rooms.some(r => r.property_id === p.id)).map(p => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
            )}

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <label className="text-xs font-medium text-gray-600">{t('bookings.form.guestName')}</label>
                <input value={quickForm.guest_name} onChange={e => setQuickForm(f => ({ ...f, guest_name: e.target.value }))}
                  placeholder={t('bookings.form.guestNamePlaceholder')}
                  className="w-full text-sm border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-sky-300" />
              </div>
              <div className="space-y-1">
                <label className="text-xs font-medium text-gray-600">{t('bookings.form.phone')}</label>
                <input value={quickForm.guest_phone} onChange={e => setQuickForm(f => ({ ...f, guest_phone: e.target.value }))}
                  placeholder="0912-345-678"
                  className="w-full text-sm border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-sky-300" />
              </div>
            </div>
            <div className="space-y-1">
              <label className="text-xs font-medium text-gray-600">{t('bookings.form.orderNumber')}</label>
              <input value={quickForm.platform_booking_id} onChange={e => setQuickForm(f => ({ ...f, platform_booking_id: e.target.value }))}
                placeholder={t('bookings.form.orderNumberPlaceholder')}
                className="w-full text-sm border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-sky-300" />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <label className="text-xs font-medium text-gray-600">{t('detail.checkIn')}</label>
                <input type="date" value={quickForm.check_in} onChange={e => setQuickForm(f => ({ ...f, check_in: e.target.value }))}
                  className="w-full text-sm border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-sky-300" />
              </div>
              <div className="space-y-1">
                <label className="text-xs font-medium text-gray-600">{t('detail.checkOut')}</label>
                <input type="date" value={quickForm.check_out} onChange={e => setQuickForm(f => ({ ...f, check_out: e.target.value }))}
                  className="w-full text-sm border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-sky-300" />
              </div>
            </div>
            <div className="space-y-1">
              <label className="text-xs font-medium text-gray-600">{t('bookings.form.platform')}</label>
              <select value={quickForm.platform} onChange={e => setQuickForm(f => ({ ...f, platform: e.target.value }))}
                className="w-full text-sm border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-sky-300">
                {Object.entries(PLATFORM_NAMES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <label className="text-xs font-medium text-gray-600">{t('detail.deposit')}</label>
                <input type="number" value={quickForm.deposit_amount} onChange={e => setQuickForm(f => ({ ...f, deposit_amount: e.target.value }))}
                  className="w-full text-sm border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-sky-300" />
              </div>
              <div className="space-y-1">
                <label className="text-xs font-medium text-gray-600">{t('detail.isPaid')}</label>
                <label className="flex items-center gap-2 text-sm text-gray-700 h-[38px]">
                  <input type="checkbox" checked={quickForm.is_paid} onChange={e => setQuickForm(f => ({ ...f, is_paid: e.target.checked }))}
                    className="h-4 w-4 rounded border-gray-300 text-sky-600 focus:ring-sky-300" />
                  {t('detail.isPaid')}
                </label>
              </div>
            </div>
            <div className="space-y-1">
              <label className="text-xs font-medium text-gray-600">{t('detail.internalNotes')}</label>
              <textarea value={quickForm.notes} rows={2} onChange={e => setQuickForm(f => ({ ...f, notes: e.target.value }))}
                className="w-full text-sm border rounded-lg px-3 py-2 resize-none focus:outline-none focus:ring-2 focus:ring-sky-300" />
            </div>
            <div className="flex gap-2 pt-1">
              <button onClick={() => setQuickOpen(false)}
                className="flex-1 py-2.5 rounded-xl text-sm border text-gray-600 hover:bg-gray-50">{t('bookings.form.cancel')}</button>
              <button onClick={saveQuick} disabled={!quickForm.guest_name || quickForm.rooms.length === 0 || saving}
                className="flex-1 py-2.5 rounded-xl text-sm font-bold text-white bg-sky-500 hover:bg-sky-600 disabled:opacity-50">
                {saving ? t('bookings.form.saving') : t('calendar.confirmAdd')}
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}
    </div>
  )
}
