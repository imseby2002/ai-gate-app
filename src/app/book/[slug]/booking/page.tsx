'use client'
import { useEffect, useState } from 'react'
import { use } from 'react'
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { Users, Tag, CheckCircle, BedDouble, ChevronLeft, Loader2 } from 'lucide-react'
import { resolveDesign, headingCss } from '@/lib/booking/templates'
import { availablePaymentMethods, PAYMENT_METHOD_LABEL, type BankTransferInfo, type PaymentMethod } from '@/lib/booking/payment'
import BookingCalendar from '../BookingCalendar'

interface BnbProfile {
  name: string; theme_color?: string | null; template_id?: string | null
  check_in_time?: string | null; check_out_time?: string | null; min_nights?: number | null
  booking_instructions?: string | null; cancellation_policy?: string | null
  breakfast?: { type: string; price_per_person: number; description?: string } | null
  payment_methods?: string[] | null; bank_transfer?: BankTransferInfo | null
}
interface Property {
  id: string; name: string; description?: string | null
  base_price?: number | null; extra_guest_fee?: number | null; max_guests?: number | null
  max_extra_beds?: number | null; extra_bed_fee?: number | null
  images?: string[] | null
}

const EMPTY_FORM = {
  guest_name: '', guest_email: '', guest_phone: '',
  num_guests: 1, extra_beds: 0, check_in: '', check_out: '', notes: '', promo_code: '',
  payment_method: '' as PaymentMethod | '',
}

function nights(ci: string, co: string) {
  if (!ci || !co) return 0
  return Math.max(0, Math.round((new Date(co).getTime() - new Date(ci).getTime()) / 86400000))
}
function fmt(n: number) { return n.toLocaleString('zh-TW') }

type Step = 'select' | 'form' | 'done'

export default function BookingPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = use(params)
  const searchParams = useSearchParams()
  const preselectedRoom = searchParams.get('room')

  const [profile, setProfile]       = useState<BnbProfile | null>(null)
  const [properties, setProperties] = useState<Property[]>([])
  const [loading, setLoading]       = useState(true)
  const [notFound, setNotFound]     = useState(false)

  const [step, setStep]                 = useState<Step>('select')
  const [selectedProp, setSelectedProp] = useState<Property | null>(null)
  const [form, setForm]                 = useState({ ...EMPTY_FORM })
  const [promoValid, setPromoValid]     = useState<{ discount: number; name: string } | null>(null)
  const [promoError, setPromoError]     = useState('')
  const [submitting, setSubmitting]     = useState(false)
  const [submitError, setSubmitError]   = useState('')
  const [unavailable, setUnavailable]   = useState<Set<string>>(new Set())
  const [serverQuote, setServerQuote]   = useState<{ total: number } | null>(null)
  const [confirmation, setConfirmation] = useState<{
    code: string; total: number | null; roomName: string; checkIn: string; checkOut: string; guests: number; beds: number
    status: string; paymentMethod: string
  } | null>(null)
  const [last5, setLast5]         = useState('')
  const [reportMsg, setReportMsg] = useState('')
  const [cardMsg, setCardMsg] = useState('')

  // 訂房模式：日曆（預設）/ 房型（飯店模式）/ 日期（訂房網站模式）
  const [mode, setMode] = useState<'calendar' | 'room' | 'date'>('calendar')
  const [calRange, setCalRange] = useState<{ ci: string; co: string }>({ ci: '', co: '' })
  const [dateRooms, setDateRooms] = useState<string[] | null>(null)
  const [searching, setSearching] = useState(false)

  const todayStr = new Date().toISOString().slice(0, 10)

  useEffect(() => {
    fetch(`/api/book/${slug}`)
      .then(r => { if (!r.ok) { setNotFound(true); return null } return r.json() })
      .then(d => {
        if (d) {
          setProfile(d.profile)
          setProperties(d.properties)
          if (preselectedRoom) {
            const found = d.properties.find((p: Property) => p.id === preselectedRoom)
            if (found) { setSelectedProp(found); setStep('form') }
          }
        }
      })
      .finally(() => setLoading(false))
  }, [slug, preselectedRoom])

  useEffect(() => {
    if (!selectedProp) { setUnavailable(new Set()); return }
    fetch(`/api/book/${slug}/availability?property_id=${selectedProp.id}`)
      .then(r => r.json())
      .then(d => setUnavailable(new Set<string>(d.unavailable ?? [])))
      .catch(() => setUnavailable(new Set()))
  }, [selectedProp, slug])

  useEffect(() => {
    const ci = form.check_in, co = form.check_out
    if (!selectedProp || !ci || !co || new Date(co) <= new Date(ci)) { setServerQuote(null); return }
    let cancelled = false
    fetch(`/api/book/${slug}/quote?property_id=${selectedProp.id}&check_in=${ci}&check_out=${co}&num_guests=${form.num_guests}&extra_beds=${form.extra_beds}`)
      .then(r => r.json())
      .then(d => { if (!cancelled) setServerQuote(d.quote ?? null) })
      .catch(() => { if (!cancelled) setServerQuote(null) })
    return () => { cancelled = true }
  }, [selectedProp, form.check_in, form.check_out, form.num_guests, form.extra_beds, slug])

  function rangeConflict(ci: string, co: string) {
    if (!ci || !co) return false
    const start = new Date(`${ci}T00:00:00Z`).getTime()
    const end   = new Date(`${co}T00:00:00Z`).getTime()
    if (end <= start) return false
    for (let t = start; t < end; t += 86400000) {
      if (unavailable.has(new Date(t).toISOString().slice(0, 10))) return true
    }
    return false
  }

  // 日期優先模式：以所選日期查可訂房型
  async function searchDateRooms(ci: string, co: string) {
    if (!ci || !co || co <= ci) { setDateRooms(null); return }
    setSearching(true)
    try {
      const r = await fetch(`/api/book/${slug}/available-rooms?check_in=${ci}&check_out=${co}`).then(r => r.json())
      setDateRooms(Array.isArray(r.available) ? r.available : [])
    } catch { setDateRooms([]) }
    finally { setSearching(false) }
  }

  // 帶著已選房型與日期進入填資料步驟
  function goForm(prop: Property | null, ci = '', co = '') {
    setSelectedProp(prop)
    setForm(f => ({ ...f, check_in: ci, check_out: co }))
    setPromoValid(null); setPromoError('')
    setStep('form')
  }

  async function checkPromo() {
    if (!form.promo_code) return
    setPromoError(''); setPromoValid(null)
    const n = nights(form.check_in, form.check_out)
    const res = await fetch(`/api/book/${slug}/validate-promo`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: form.promo_code, num_nights: n, total_price: basePrice ?? 0 }),
    })
    const d = await res.json()
    if (d.valid) setPromoValid({ discount: d.discount, name: d.name })
    else setPromoError(d.error ?? '無效優惠碼')
  }

  async function submit() {
    if (!form.guest_name || !form.guest_email || !form.check_in || !form.check_out) return
    if (dateBlocked) return
    setSubmitError(''); setSubmitting(true)
    try {
      const res = await fetch(`/api/book/${slug}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...form, payment_method: form.payment_method || payMethods[0], property_id: selectedProp?.id ?? null, promo_code: promoValid ? form.promo_code : null }),
      })
      const d = await res.json()
      if (!res.ok) {
        if (res.status === 409 && selectedProp) {
          fetch(`/api/book/${slug}/availability?property_id=${selectedProp.id}`)
            .then(r => r.json()).then(a => setUnavailable(new Set<string>(a.unavailable ?? []))).catch(() => {})
        }
        setSubmitError(d.error ?? '訂房失敗，請稍後再試'); return
      }
      setConfirmation({
        code: d.booking.confirmation_code, total: d.booking.total_price,
        roomName: selectedProp?.name ?? '不指定房型',
        checkIn: form.check_in, checkOut: form.check_out, guests: form.num_guests, beds,
        status: d.booking.status, paymentMethod: d.booking.payment_method ?? 'on_arrival',
      })
      setStep('done')
      if (d.booking.payment_method === 'card') await payByCard(d.booking.confirmation_code)
    } catch { setSubmitError('網路錯誤，請稍後再試') }
    finally { setSubmitting(false) }
  }

  const payMethods = availablePaymentMethods(profile?.payment_methods, profile?.bank_transfer)
  const bank = profile?.bank_transfer

  // 信用卡：向後端取得綠界刷卡參數後，以表單 POST 導向綠界付款頁
  async function payByCard(code: string) {
    setCardMsg('前往刷卡頁面中…')
    try {
      const res = await fetch(`/api/book/${slug}/card-checkout`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, email: form.guest_email, return_url: window.location.href }),
      })
      const d = await res.json().catch(() => ({}))
      if (!res.ok || !d.action) { setCardMsg(d.error ?? '無法前往刷卡，請稍後再試'); return }
      const f = document.createElement('form')
      f.method = 'POST'; f.action = d.action
      for (const [k, v] of Object.entries(d.params as Record<string, string>)) {
        const i = document.createElement('input'); i.type = 'hidden'; i.name = k; i.value = v; f.appendChild(i)
      }
      document.body.appendChild(f); f.submit()
    } catch { setCardMsg('網路錯誤，請稍後再試') }
  }

  async function reportTransfer() {
    if (!confirmation || !/^\d{5}$/.test(last5)) { setReportMsg('請輸入帳號末五碼（5 位數字）'); return }
    const res = await fetch(`/api/book/${slug}/transfer-report`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: confirmation.code, email: form.guest_email, last5 }),
    })
    const d = await res.json().catch(() => ({}))
    setReportMsg(res.ok ? '已收到您的匯款回報，業者核對後會通知您' : (d.error ?? '回報失敗，請稍後再試'))
  }

  const n = nights(form.check_in, form.check_out)
  const beds = Math.max(0, Math.min(form.extra_beds, selectedProp?.max_extra_beds ?? 0))
  const effectiveMaxGuests = (selectedProp?.max_guests ?? 2) + beds
  const basePrice = serverQuote?.total ?? (
    selectedProp?.base_price
      ? selectedProp.base_price * n
        + Math.max(0, form.num_guests - effectiveMaxGuests) * (selectedProp.extra_guest_fee ?? 0) * n
        + beds * (selectedProp.extra_bed_fee ?? 0) * n
      : null
  )
  const finalPrice   = basePrice !== null ? Math.max(0, basePrice - (promoValid?.discount ?? 0)) : null
  const datesInvalid = !!(form.check_in && form.check_out && new Date(form.check_out) <= new Date(form.check_in))
  const dateConflict = rangeConflict(form.check_in, form.check_out)
  const dateBlocked  = datesInvalid || dateConflict
  const overCapacity = !!(selectedProp?.max_guests && form.num_guests > effectiveMaxGuests && !selectedProp.extra_guest_fee)

  const design = resolveDesign(profile ?? {})
  const accent = design.accent
  const aStyle = { backgroundColor: accent }
  const aText  = { color: accent }
  const aBg    = { backgroundColor: `${accent}12`, border: `1px solid ${accent}30` }
  const btnStyle = { borderRadius: design.btnRadius }

  if (loading) return (
    <div className="flex items-center justify-center min-h-[50vh] text-gray-400">
      <Loader2 className="h-6 w-6 animate-spin mr-2" />載入中…
    </div>
  )
  if (notFound) return (
    <div className="flex items-center justify-center min-h-[50vh] text-gray-400">找不到此民宿</div>
  )
  if (!profile) return (
    <div className="flex items-center justify-center min-h-[50vh] text-gray-400">找不到此民宿</div>
  )

  return (
    <div className="max-w-2xl mx-auto px-4 py-10 space-y-6">
      {/* Header */}
      <div>
        <h1 className={design.headingUppercase ? 'text-xl' : 'text-2xl'} style={headingCss(design)}>
          線上訂房
        </h1>
        {profile?.booking_instructions && (
          <p className="mt-2 text-sm leading-relaxed" style={{ color: design.muted }}>{profile.booking_instructions}</p>
        )}
      </div>

      {/* ── Done ── */}
      {step === 'done' && confirmation && (
        <div className="bg-[var(--bnb-page)] rounded-2xl border p-8 text-center space-y-4">
          <CheckCircle className="h-14 w-14 mx-auto text-emerald-500" />
          <h3 className="text-xl font-bold text-gray-900">{confirmation.status === 'confirmed' ? '訂房已成立！' : '訂房申請已送出！'}</h3>
          <p className="text-sm text-gray-500">確認碼：<span className="font-mono font-bold text-gray-900 text-base">{confirmation.code}</span></p>
          <div className="text-left text-sm bg-gray-50 rounded-xl p-4 max-w-sm mx-auto space-y-1.5">
            {[
              ['房型', confirmation.roomName],
              ['入住', confirmation.checkIn],
              ['退房', confirmation.checkOut],
              ['人數', `${confirmation.guests} 人`],
              ...(confirmation.beds > 0 ? [['加床', `${confirmation.beds} 床`]] as [string, string][] : []),
            ].map(([k, v]) => (
              <div key={k} className="flex justify-between">
                <span className="text-gray-500">{k}</span>
                <span className="text-gray-900 font-medium">{v}</span>
              </div>
            ))}
            {confirmation.total != null && (
              <div className="flex justify-between border-t pt-1.5 mt-1">
                <span className="text-gray-500">應付金額</span>
                <span className="font-bold text-gray-900">NT$ {fmt(confirmation.total)}</span>
              </div>
            )}
          </div>
          {confirmation.paymentMethod === 'transfer' && bank ? (
            <div className="text-left text-sm bg-blue-50 border border-blue-200 rounded-xl p-4 max-w-sm mx-auto space-y-1.5">
              <div className="font-semibold text-blue-900">付款方式：銀行轉帳</div>
              {([
                ['銀行', `${bank.bank_name ?? ''}${bank.bank_code ? `（${bank.bank_code}）` : ''}`],
                ['帳號', bank.account_no ?? ''],
                ...(bank.account_name ? [['戶名', bank.account_name]] : []),
                ...(confirmation.total != null ? [['匯款金額', `NT$ ${fmt(confirmation.total)}`]] : []),
                ...(bank.deadline_hours ? [['匯款期限', `訂房後 ${bank.deadline_hours} 小時內`]] : []),
              ] as [string, string][]).map(([k, v]) => (
                <div key={k} className="flex justify-between gap-3">
                  <span className="text-gray-500 shrink-0">{k}</span>
                  <span className="text-gray-900 font-medium text-right break-all">{v}</span>
                </div>
              ))}
              {bank.note && <p className="text-xs text-gray-600 pt-1">{bank.note}</p>}
              <div className="pt-2 border-t border-blue-200 space-y-1.5">
                <div className="text-xs text-gray-600">匯款後請回報您的帳號末五碼：</div>
                <div className="flex gap-2">
                  <input value={last5} onChange={e => setLast5(e.target.value.replace(/\D/g, '').slice(0, 5))}
                    inputMode="numeric" placeholder="末五碼"
                    className="flex-1 text-sm border rounded-lg px-3 py-1.5 bg-white focus:outline-none focus:ring-2 focus:ring-blue-300" />
                  <button onClick={reportTransfer} className="px-3 py-1.5 rounded-lg text-sm font-medium text-white bg-blue-600 hover:bg-blue-700">回報</button>
                </div>
                {reportMsg && <p className="text-xs text-blue-800">{reportMsg}</p>}
              </div>
            </div>
          ) : confirmation.paymentMethod === 'card' ? (
            <div className="text-sm bg-blue-50 border border-blue-200 rounded-xl p-4 max-w-sm mx-auto space-y-2">
              <div className="font-semibold text-blue-900">付款方式：信用卡</div>
              <p className="text-xs text-gray-600">完成刷卡後訂房才會成立。若沒有自動跳轉，請按下方按鈕。</p>
              <button onClick={() => payByCard(confirmation.code)}
                className="px-4 py-2 rounded-lg text-sm font-medium text-white bg-blue-600 hover:bg-blue-700">前往刷卡付款</button>
              {cardMsg && <p className="text-xs text-blue-800">{cardMsg}</p>}
            </div>
          ) : (
            <p className="text-sm text-gray-600">付款方式：<strong>到店付款</strong>（入住時付款）</p>
          )}
          <p className="text-sm text-gray-500 max-w-sm mx-auto">
            {confirmation.status === 'confirmed'
              ? <>確認信已寄至 <strong>{form.guest_email}</strong></>
              : <>業者確認後會寄確認信至 <strong>{form.guest_email}</strong></>}
          </p>
          <button onClick={() => { setStep('select'); setForm({ ...EMPTY_FORM }); setSelectedProp(null); setPromoValid(null) }}
            className="px-6 py-2 text-[var(--bnb-on-accent)] text-sm font-medium hover:opacity-90"
            style={{ ...aStyle, ...btnStyle }}>再訂一間</button>
        </div>
      )}

      {/* ── Form ── */}
      {step === 'form' && (
        <div className="space-y-4">
          <button onClick={() => { setSelectedProp(null); setStep('select') }}
            className="flex items-center gap-1 text-sm hover:underline" style={aText}>
            <ChevronLeft className="h-4 w-4" />返回選擇房型
          </button>

          {selectedProp && (
            <div className="rounded-xl p-4 text-sm" style={aBg}>
              <div className="font-semibold" style={aText}>{selectedProp.name}</div>
              {n > 0 && finalPrice !== null && (
                <div className="mt-1" style={aText}>
                  {n} 晚 · NT$ {fmt(finalPrice)}
                  {promoValid && <span className="text-emerald-600 ml-2">（折 NT$ {fmt(promoValid.discount)}）</span>}
                </div>
              )}
            </div>
          )}

          <div className="bg-[var(--bnb-page)] rounded-2xl border p-5 space-y-4">
            <h3 className="font-semibold text-gray-900">入住資訊</h3>
            {selectedProp ? (
              <BookingCalendar
                unavailable={unavailable}
                checkIn={form.check_in}
                checkOut={form.check_out}
                onChange={(ci, co) => { setForm(f => ({ ...f, check_in: ci, check_out: co })); setPromoValid(null); setPromoError('') }}
                accent={accent}
                minNights={profile?.min_nights ?? 1}
              />
            ) : (
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label className="text-xs font-medium text-gray-600">入住日期 *</label>
                  <input type="date" value={form.check_in} min={todayStr}
                    onChange={e => { setForm(f => ({ ...f, check_in: e.target.value })); setPromoValid(null); setPromoError('') }}
                    className="w-full text-sm border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-indigo-300" />
                </div>
                <div className="space-y-1">
                  <label className="text-xs font-medium text-gray-600">退房日期 *</label>
                  <input type="date" value={form.check_out} min={form.check_in || todayStr}
                    onChange={e => { setForm(f => ({ ...f, check_out: e.target.value })); setPromoValid(null); setPromoError('') }}
                    className="w-full text-sm border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-indigo-300" />
                </div>
              </div>
            )}
            {datesInvalid && <p className="text-xs text-rose-500">退房日期必須晚於入住日期</p>}
            {!datesInvalid && dateConflict && <p className="text-xs text-rose-500">所選日期已被預訂，請改選其他日期</p>}

            <div className="space-y-1">
              <label className="text-xs font-medium text-gray-600">入住人數</label>
              <div className="flex items-center gap-2">
                <button onClick={() => setForm(f => ({ ...f, num_guests: Math.max(1, f.num_guests - 1) }))}
                  className="w-8 h-8 rounded-lg border flex items-center justify-center text-gray-600 hover:bg-gray-50">−</button>
                <span className="w-8 text-center font-medium">{form.num_guests}</span>
                <button onClick={() => setForm(f => ({ ...f, num_guests: f.num_guests + 1 }))}
                  className="w-8 h-8 rounded-lg border flex items-center justify-center text-gray-600 hover:bg-gray-50">+</button>
                {selectedProp?.max_guests && (
                  <span className="text-xs text-gray-400 ml-1">
                    上限 {selectedProp.max_guests} 人
                    {selectedProp.extra_guest_fee ? `，超額每人晚 NT$ ${fmt(selectedProp.extra_guest_fee)}` : ''}
                  </span>
                )}
              </div>
              {overCapacity && <p className="text-xs text-rose-500">人數超過此房型上限</p>}
            </div>

            {!!selectedProp?.max_extra_beds && (
              <div className="space-y-1">
                <label className="text-xs font-medium text-gray-600">加床</label>
                <div className="flex items-center gap-2">
                  <button onClick={() => setForm(f => ({ ...f, extra_beds: Math.max(0, f.extra_beds - 1) }))}
                    className="w-8 h-8 rounded-lg border flex items-center justify-center text-gray-600 hover:bg-gray-50">−</button>
                  <span className="w-8 text-center font-medium">{form.extra_beds}</span>
                  <button onClick={() => setForm(f => ({ ...f, extra_beds: Math.min(selectedProp.max_extra_beds ?? 0, f.extra_beds + 1) }))}
                    className="w-8 h-8 rounded-lg border flex items-center justify-center text-gray-600 hover:bg-gray-50">+</button>
                  <span className="text-xs text-gray-400 ml-1">
                    最多 {selectedProp.max_extra_beds} 床
                    {selectedProp.extra_bed_fee ? `，NT$ ${fmt(selectedProp.extra_bed_fee)}/床/晚` : ''}
                  </span>
                </div>
              </div>
            )}
          </div>

          <div className="bg-[var(--bnb-page)] rounded-2xl border p-5 space-y-4">
            <h3 className="font-semibold text-gray-900">聯絡資料</h3>
            {[
              { key: 'guest_name'  as const, label: '姓名 *', type: 'text' },
              { key: 'guest_email' as const, label: '電子郵件 *', type: 'email' },
              { key: 'guest_phone' as const, label: '電話', type: 'tel' },
            ].map(({ key, label, type }) => (
              <div key={key} className="space-y-1">
                <label className="text-xs font-medium text-gray-600">{label}</label>
                <input type={type} value={form[key]} onChange={e => setForm(f => ({ ...f, [key]: e.target.value }))}
                  className="w-full text-sm border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-indigo-300" />
              </div>
            ))}
            <div className="space-y-1">
              <label className="text-xs font-medium text-gray-600">備註</label>
              <textarea value={form.notes} rows={3} onChange={e => setForm(f => ({ ...f, notes: e.target.value }))}
                className="w-full text-sm border rounded-lg px-3 py-2 resize-none focus:outline-none focus:ring-2 focus:ring-indigo-300" />
            </div>
          </div>

          <div className="bg-[var(--bnb-page)] rounded-2xl border p-5 space-y-3">
            <h3 className="font-semibold text-gray-900 flex items-center gap-1.5"><Tag className="h-4 w-4" />優惠碼</h3>
            <div className="flex gap-2">
              <input value={form.promo_code}
                onChange={e => { setForm(f => ({ ...f, promo_code: e.target.value.toUpperCase() })); setPromoValid(null); setPromoError('') }}
                placeholder="輸入優惠碼"
                className="flex-1 text-sm border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-indigo-300" />
              <button onClick={checkPromo} className="px-4 py-2 border rounded-lg text-sm hover:bg-gray-50" style={aText}>套用</button>
            </div>
            {promoValid && <p className="text-xs text-emerald-600">✓ {promoValid.name}，折扣 NT$ {fmt(promoValid.discount)}</p>}
            {promoError && <p className="text-xs text-rose-500">{promoError}</p>}
          </div>

          {payMethods.length > 1 && (
            <div className="bg-[var(--bnb-page)] rounded-2xl border p-5 space-y-2">
              <h3 className="font-semibold text-gray-900">付款方式</h3>
              {payMethods.map(m => (
                <label key={m} className="flex items-center gap-2 text-sm text-gray-700 cursor-pointer">
                  <input type="radio" name="payment_method" checked={(form.payment_method || payMethods[0]) === m}
                    onChange={() => setForm(f => ({ ...f, payment_method: m }))} />
                  {PAYMENT_METHOD_LABEL[m]}
                  {m === 'transfer' && bank?.deadline_hours ? <span className="text-xs text-gray-400">（訂房後 {bank.deadline_hours} 小時內匯款）</span> : null}
                </label>
              ))}
            </div>
          )}

          {submitError && (
            <p className="text-sm text-rose-600 bg-rose-50 border border-rose-200 rounded-lg px-3 py-2 text-center">{submitError}</p>
          )}

          <button onClick={submit}
            disabled={submitting || dateBlocked || overCapacity || !form.guest_name || !form.guest_email || !form.check_in || !form.check_out}
            className="w-full py-3.5 font-bold text-[var(--bnb-on-accent)] text-sm disabled:opacity-50 hover:opacity-90 transition-opacity"
            style={{ ...aStyle, ...btnStyle }}>
            {submitting ? '送出中…' : '確認訂房申請'}
          </button>
          <p className="text-center text-xs text-gray-400">
            {({ transfer: '送出後會顯示匯款帳號', card: '送出後前往綠界刷卡付款' } as Record<string, string>)[form.payment_method || payMethods[0]] ?? '費用採到店付款'}
          </p>

          {profile?.cancellation_policy && (
            <div className="bg-gray-50 rounded-xl p-4 text-xs text-gray-600 space-y-1">
              <div className="font-semibold text-gray-700">取消政策</div>
              <p>{profile.cancellation_policy}</p>
            </div>
          )}
        </div>
      )}

      {/* ── Select ── */}
      {step === 'select' && (
        <div className="space-y-4">
          {/* 模式切換 */}
          <div className="grid grid-cols-3 gap-1 p-1 rounded-xl bg-gray-100 text-sm">
            {([
              ['calendar', '日曆訂房'],
              ['room', '房型訂房'],
              ['date', '日期訂房'],
            ] as const).map(([k, label]) => (
              <button key={k}
                onClick={() => { setMode(k); setSelectedProp(null); setCalRange({ ci: '', co: '' }); setDateRooms(null) }}
                className="py-2 rounded-lg font-medium transition-colors"
                style={mode === k ? { ...aStyle, color: 'var(--bnb-on-accent)' } : { color: '#6b7280' }}>
                {label}
              </button>
            ))}
          </div>

          {properties.length === 0 ? (
            <div className="text-center py-16 text-gray-400">
              <BedDouble className="h-10 w-10 mx-auto mb-3 text-gray-200" />
              <p className="text-sm">目前無可訂房型</p>
            </div>
          ) : mode === 'room' ? (
            /* 房型訂房（飯店模式）：先挑房型，再於下一步選日期 */
            <>
              <div className="space-y-3">
                {properties.map(prop => {
                  const img = (prop.images as string[] | null)?.[0]
                  return (
                    <div key={prop.id}
                      className="bg-[var(--bnb-page)] rounded-xl border p-4 flex items-center justify-between gap-4 hover:shadow-sm transition-shadow">
                      <div className="flex items-center gap-3 min-w-0">
                        {img && (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img src={img} alt={prop.name} className="w-14 h-14 rounded-lg object-cover shrink-0" />
                        )}
                        <div className="min-w-0">
                          <div className="font-medium text-gray-900 text-sm">{prop.name}</div>
                          <div className="text-xs text-gray-500">最多 {prop.max_guests ?? 2} 人</div>
                          {prop.base_price && (
                            <div className="text-xs font-semibold mt-0.5" style={aText}>NT$ {fmt(prop.base_price)} / 晚</div>
                          )}
                        </div>
                      </div>
                      <button onClick={() => goForm(prop)}
                        className="shrink-0 px-4 py-2 text-[var(--bnb-on-accent)] text-sm font-medium hover:opacity-90 transition-opacity"
                        style={{ ...aStyle, ...btnStyle }}>
                        選擇
                      </button>
                    </div>
                  )
                })}
              </div>
              <button onClick={() => goForm(null)}
                className="w-full py-2.5 rounded-xl border text-sm text-gray-600 hover:bg-gray-50">
                不指定房型
              </button>
            </>
          ) : mode === 'calendar' ? (
            /* 日曆訂房（預設）：先挑房型 → 月曆上直接點入住～退房 */
            <div className="space-y-4">
              <div className="flex flex-wrap gap-2">
                {properties.map(prop => (
                  <button key={prop.id}
                    onClick={() => { setSelectedProp(prop); setCalRange({ ci: '', co: '' }) }}
                    className="px-3 py-1.5 rounded-full text-sm border transition-colors"
                    style={selectedProp?.id === prop.id ? { ...aStyle, color: 'var(--bnb-on-accent)', borderColor: accent } : { color: '#374151' }}>
                    {prop.name}
                  </button>
                ))}
              </div>
              {selectedProp ? (
                <div className="bg-[var(--bnb-page)] rounded-2xl border p-5 space-y-4">
                  <BookingCalendar
                    unavailable={unavailable}
                    checkIn={calRange.ci}
                    checkOut={calRange.co}
                    onChange={(ci, co) => setCalRange({ ci, co })}
                    accent={accent}
                    minNights={profile?.min_nights ?? 1}
                  />
                  <button onClick={() => goForm(selectedProp, calRange.ci, calRange.co)}
                    disabled={!calRange.ci || !calRange.co}
                    className="w-full py-3 font-bold text-[var(--bnb-on-accent)] text-sm disabled:opacity-40 hover:opacity-90"
                    style={{ ...aStyle, ...btnStyle }}>
                    下一步：填聯絡資料
                  </button>
                </div>
              ) : (
                <p className="text-sm text-gray-400 text-center py-8">請先點選上方房型，即可在月曆上選擇日期</p>
              )}
            </div>
          ) : (
            /* 日期訂房（訂房網站模式）：先選日期 → 查詢可訂房型 */
            <div className="space-y-4">
              <div className="bg-[var(--bnb-page)] rounded-2xl border p-5 space-y-4">
                <BookingCalendar
                  unavailable={new Set<string>()}
                  checkIn={calRange.ci}
                  checkOut={calRange.co}
                  onChange={(ci, co) => { setCalRange({ ci, co }); setDateRooms(null) }}
                  accent={accent}
                  minNights={profile?.min_nights ?? 1}
                />
                <button onClick={() => searchDateRooms(calRange.ci, calRange.co)}
                  disabled={!calRange.ci || !calRange.co || searching}
                  className="w-full py-3 font-bold text-[var(--bnb-on-accent)] text-sm disabled:opacity-40 hover:opacity-90"
                  style={{ ...aStyle, ...btnStyle }}>
                  {searching ? '查詢中…' : '查詢可訂房型'}
                </button>
              </div>

              {dateRooms !== null && (
                <div className="space-y-3">
                  {properties.filter(p => dateRooms.includes(p.id)).length === 0 ? (
                    <p className="text-sm text-gray-400 text-center py-6">所選日期無可訂房型，請改選其他日期</p>
                  ) : (
                    properties.filter(p => dateRooms.includes(p.id)).map(prop => {
                      const img = (prop.images as string[] | null)?.[0]
                      return (
                        <div key={prop.id}
                          className="bg-[var(--bnb-page)] rounded-xl border p-4 flex items-center justify-between gap-4 hover:shadow-sm transition-shadow">
                          <div className="flex items-center gap-3 min-w-0">
                            {img && (
                              // eslint-disable-next-line @next/next/no-img-element
                              <img src={img} alt={prop.name} className="w-14 h-14 rounded-lg object-cover shrink-0" />
                            )}
                            <div className="min-w-0">
                              <div className="font-medium text-gray-900 text-sm">{prop.name}</div>
                              <div className="text-xs text-gray-500">最多 {prop.max_guests ?? 2} 人</div>
                              {prop.base_price && (
                                <div className="text-xs font-semibold mt-0.5" style={aText}>NT$ {fmt(prop.base_price)} / 晚</div>
                              )}
                            </div>
                          </div>
                          <button onClick={() => goForm(prop, calRange.ci, calRange.co)}
                            className="shrink-0 px-4 py-2 text-[var(--bnb-on-accent)] text-sm font-medium hover:opacity-90 transition-opacity"
                            style={{ ...aStyle, ...btnStyle }}>
                            選擇
                          </button>
                        </div>
                      )
                    })
                  )}
                </div>
              )}
            </div>
          )}

          {profile?.cancellation_policy && (
            <div className="bg-gray-50 rounded-xl p-4 text-xs text-gray-600 space-y-1">
              <div className="font-semibold text-gray-700">取消政策</div>
              <p>{profile.cancellation_policy}</p>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
