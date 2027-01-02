// POS 每日營收（FABI）管理：連接器金鑰、門市對應、每日彙總
import { NextRequest, NextResponse } from 'next/server'
import { getUnitContextAny } from '@/lib/auth/unit-access'
import { generatePosKey, sha256, rollupMonth, vnDate } from '@/lib/pos-daily/fabi'
import { FABI_CONNECTOR_VERSION } from '@/lib/pos-daily/version'
import { sendConnectorAlert } from '@/lib/pos-daily/alert'

const ctx = () => getUnitContextAny(['finance', 'store'])
const deny = (status: number) => NextResponse.json({ error: status === 401 ? 'Unauthorized' : 'Forbidden' }, { status })

export async function GET(req: NextRequest) {
  const c = await ctx()
  if (!c.ok) return deny(c.status)
  const sp = new URL(req.url).searchParams
  if (sp.get('view') === 'trend') {
    const re = /^\d{4}-\d{2}-\d{2}$/
    const to = re.test(sp.get('to') ?? '') ? String(sp.get('to')) : vnDate()
    const from = re.test(sp.get('from') ?? '') ? String(sp.get('from')) : to
    const args = {
      p_owner: c.ownerId, p_from: from, p_to: to,
      p_item: (sp.get('item') ?? '').trim() || null, p_type: (sp.get('type') ?? '').trim() || null, p_hide_free: sp.get('hideFree') !== '0',
    }
    const all: unknown[] = []
    for (let off = 0; off < 50000; off += 1000) {
      const r = await c.admin.rpc('pos_store_daily_trend', args).order('sales_date').order('store_code').range(off, off + 999)
      if (r.error) return NextResponse.json({ error: r.error.message }, { status: 500 })
      all.push(...(r.data ?? []))
      if (!r.data || r.data.length < 1000) break
    }
    return NextResponse.json({ from, to, rows: all })
  }
  if (sp.get('view') === 'payments') {
    const re = /^\d{4}-\d{2}-\d{2}$/
    const to = re.test(sp.get('to') ?? '') ? String(sp.get('to')) : vnDate()
    const from = re.test(sp.get('from') ?? '') ? String(sp.get('from')) : to
    const rows: unknown[] = []
    for (let off = 0; off < 50000; off += 1000) {
      const r = await c.admin.from('pos_daily_payments')
        .select('sales_date, store_uid, store_code, payment_method_id, payment_method_name, total_bill, total_count, total_amount, payment_fee_amount')
        .eq('owner_id', c.ownerId).eq('source', 'fabi').gte('sales_date', from).lte('sales_date', to)
        .order('sales_date').order('store_uid').order('payment_method_id').range(off, off + 999)
      if (r.error) return NextResponse.json({ error: r.error.message }, { status: 500 })
      rows.push(...(r.data ?? []))
      if (!r.data || r.data.length < 1000) break
    }
    return NextResponse.json({ from, to, rows })
  }
  if (sp.get('view') === 'items') {
    const re = /^\d{4}-\d{2}-\d{2}$/
    const to = re.test(sp.get('to') ?? '') ? String(sp.get('to')) : vnDate()
    const from = re.test(sp.get('from') ?? '') ? String(sp.get('from')) : to
    const store = (sp.get('store') ?? '').trim() || null
    const [rank, matrix] = await Promise.all([
      c.admin.rpc('pos_item_ranking', { p_owner: c.ownerId, p_from: from, p_to: to, p_store: store }),
      sp.get('matrix') === '1' ? (async () => {
        // PostgREST 每次最多回 1000 列，分頁取完
        const all: unknown[] = []
        for (let off = 0; off < 50000; off += 1000) {
          const r = await c.admin.rpc('pos_item_store_matrix', { p_owner: c.ownerId, p_from: from, p_to: to })
            .order('item_id').order('store_code').range(off, off + 999)
          if (r.error) return { data: null, error: r.error }
          all.push(...(r.data ?? []))
          if (!r.data || r.data.length < 1000) break
        }
        return { data: all, error: null }
      })() : Promise.resolve({ data: null, error: null }),
    ])
    const error = rank.error || matrix.error
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
    return NextResponse.json({ from, to, store, items: rank.data ?? [], matrix: matrix.data ?? null })
  }
  const days = Math.min(120, Math.max(1, Number(new URL(req.url).searchParams.get('days')) || 31))
  const from = new Date(Date.parse(`${vnDate()}T00:00:00Z`) - days * 86400_000).toISOString().slice(0, 10)

  const [keys, maps, pnl, daily, alert, devices] = await Promise.all([
    c.isAdmin
      ? c.admin.from('pos_connector_keys').select('id, name, created_at, last_seen_at, last_status, revoked_at, connector_version').eq('owner_id', c.ownerId).order('created_at', { ascending: false })
      : Promise.resolve({ data: [] }),
    c.admin.from('pos_store_map').select('store_uid, store_name, store_code').eq('owner_id', c.ownerId).eq('source', 'fabi').order('store_name'),
    c.admin.from('pnl_stores').select('code, name').eq('owner_id', c.ownerId).eq('archived', false).eq('kind', 'store').order('sort'),
    c.admin.from('pos_daily_stores')
      .select('sales_date, store_uid, store_name, store_code, tran_count, revenue_gross, revenue_net, discount_amount, partner_marketing_amount, imported_at')
      .eq('owner_id', c.ownerId).eq('source', 'fabi').gte('sales_date', from).order('sales_date', { ascending: false }).limit(5000),
    c.isAdmin
      ? c.admin.from('pos_connector_settings').select('alert_enabled, alert_chat, alert_device_id, last_alerts').eq('owner_id', c.ownerId).maybeSingle()
      : Promise.resolve({ data: null }),
    c.isAdmin
      ? c.admin.from('phone_relay_devices').select('id, name, last_seen_at').eq('owner_id', c.ownerId).is('revoked_at', null).not('paired_at', 'is', null).order('created_at')
      : Promise.resolve({ data: [] }),
  ])
  return NextResponse.json({
    latestVersion: FABI_CONNECTOR_VERSION, isAdmin: c.isAdmin, keys: keys.data ?? [], maps: maps.data ?? [], stores: pnl.data ?? [], rows: daily.data ?? [], today: vnDate(),
    alert: alert.data ?? null, relayDevices: devices.data ?? [],
  })
}

export async function POST(req: NextRequest) {
  const c = await ctx()
  if (!c.ok) return deny(c.status)
  const b = await req.json().catch(() => ({}))

  if (b.action === 'create_key' || b.action === 'revoke_key') {
    if (!c.isAdmin) return deny(403)
    if (b.action === 'create_key') {
      const key = generatePosKey()
      const { error } = await c.admin.from('pos_connector_keys').insert({
        owner_id: c.ownerId, name: String(b.name ?? '').trim().slice(0, 60) || 'FABI 連接器', key_hash: sha256(key), created_by: c.userId,
      })
      if (error) return NextResponse.json({ error: error.message }, { status: 500 })
      return NextResponse.json({ ok: true, key })
    }
    await c.admin.from('pos_connector_keys').update({ revoked_at: new Date().toISOString() }).eq('id', String(b.id ?? '')).eq('owner_id', c.ownerId)
    return NextResponse.json({ ok: true })
  }

  if (b.action === 'set_alert' || b.action === 'test_alert') {
    if (!c.isAdmin) return deny(403)
    if (b.action === 'set_alert') {
      const deviceId = String(b.alert_device_id ?? '').trim() || null
      if (deviceId) {
        const { data: d } = await c.admin.from('phone_relay_devices').select('id').eq('id', deviceId).eq('owner_id', c.ownerId).is('revoked_at', null).maybeSingle()
        if (!d) return NextResponse.json({ error: '手機不存在或已移除' }, { status: 400 })
      }
      const { error } = await c.admin.from('pos_connector_settings').upsert({
        owner_id: c.ownerId, alert_enabled: b.alert_enabled !== false, alert_chat: String(b.alert_chat ?? '').trim().slice(0, 100) || null,
        alert_device_id: deviceId, updated_at: new Date().toISOString(),
      }, { onConflict: 'owner_id' })
      if (error) return NextResponse.json({ error: error.message }, { status: 500 })
      return NextResponse.json({ ok: true })
    }
    const r = await sendConnectorAlert(c.admin, c.ownerId, 'test', '', { force: true })
    if (!r.ok) return NextResponse.json({ error: ('error' in r && r.error) || ('skipped' in r && r.skipped) || '發送失敗' }, { status: 400 })
    return NextResponse.json({ ok: true })
  }

  if (b.action === 'set_map') {
    if (!c.isAdmin) return deny(403)
    const uid = String(b.store_uid ?? '')
    const code = String(b.store_code ?? '').trim() || null
    if (code) {
      const { data: s } = await c.admin.from('pnl_stores').select('code').eq('owner_id', c.ownerId).eq('code', code).maybeSingle()
      if (!s) return NextResponse.json({ error: '門市不存在' }, { status: 400 })
    }
    const { data: prev } = await c.admin.from('pos_store_map').select('store_code').eq('owner_id', c.ownerId).eq('source', 'fabi').eq('store_uid', uid).maybeSingle()
    await c.admin.from('pos_store_map').update({ store_code: code, updated_at: new Date().toISOString() }).eq('owner_id', c.ownerId).eq('source', 'fabi').eq('store_uid', uid)
    await c.admin.from('pos_daily_stores').update({ store_code: code }).eq('owner_id', c.ownerId).eq('source', 'fabi').eq('store_uid', uid)
    await c.admin.from('pos_daily_items').update({ store_code: code }).eq('owner_id', c.ownerId).eq('source', 'fabi').eq('store_uid', uid)
    // 重算受影響月份的品項彙總（新舊門市都要）
    const { data: ds } = await c.admin.from('pos_daily_stores').select('sales_date').eq('owner_id', c.ownerId).eq('source', 'fabi').eq('store_uid', uid)
    const months = Array.from(new Set((ds ?? []).map(d => String(d.sales_date).slice(0, 7))))
    const codes = [code, prev?.store_code as string | null].filter((x): x is string => !!x)
    for (const ym of months) await rollupMonth(c.admin, c.ownerId, ym, codes)
    return NextResponse.json({ ok: true })
  }

  return NextResponse.json({ error: 'unknown action' }, { status: 400 })
}
