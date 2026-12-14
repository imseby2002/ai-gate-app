import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { getBnbContext } from '@/lib/bnb/context'
import {
  getEcpayConfig,
  generateCheckMac,
  generateTradeNo,
  formatEcpayTradeDate,
  resolvePayReturn,
} from '@/lib/ecpay/client'
import { usdToTwdInteger } from '@/lib/fx'
import {
  REALTIME_ADDON_PACKAGES,
  REALTIME_ACTIVATION_FEE_USD,
  type RealtimeAddonPackageId,
} from '@/lib/ecpay/realtime-plans'

// POST /api/billing/create-realtime-addon-checkout
// 客戶自助加購「即時同步」add-on。v1 為一次性付款（到期前需自行再次購買延續）。
// 付費版（有效的客服或訂房付費訂閱）免一次性啟用費；免費版首購收 $25 且限年繳。
export async function POST(req: NextRequest) {
  const supabase = await createClient()
  // 即時同步屬訂房功能，用 booking 身分解析擁有者（單獨訂房用戶也能加購）
  const ctx = await getBnbContext(supabase, 'booking')
  if (!ctx) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (!ctx.canSettings) return NextResponse.json({ error: '沒有加購的權限' }, { status: 403 })
  const ownerId = ctx.ownerId
  const admin = createAdminClient()

  const { packageId, returnUrl } = await req.json() as { packageId: RealtimeAddonPackageId; returnUrl?: string }
  const pkg = REALTIME_ADDON_PACKAGES.find(p => p.id === packageId)
  if (!pkg) return NextResponse.json({ error: '無效的方案' }, { status: 400 })

  // 判斷是否為「付費版」：有效（active 且未到期）的客服或訂房付費訂閱（非 free）。
  const stillActive = (s: { plan?: string; status?: string; current_period_end?: string | null } | null) =>
    !!s && s.status === 'active' && s.plan !== 'free'
    && (!s.current_period_end || new Date(s.current_period_end).getTime() > Date.now())
  const [{ data: csSub }, { data: bkSub }] = await Promise.all([
    admin.from('cs_subscriptions').select('plan, status, current_period_end').eq('user_id', ownerId).maybeSingle(),
    admin.from('booking_subscriptions').select('plan, status, current_period_end').eq('user_id', ownerId).maybeSingle(),
  ])
  const isPaid = stillActive(csSub) || stillActive(bkSub)

  // 免費版加購限年繳
  if (!isPaid && pkg.cycle === 'monthly') {
    return NextResponse.json({ error: '免費版加購即時同步僅限年繳，請改選年繳方案。' }, { status: 400 })
  }

  const includesActivation = !isPaid
  const usdTotal = pkg.usdPrice + (includesActivation ? REALTIME_ACTIVATION_FEE_USD : 0)

  const config = getEcpayConfig()
  const tradeNo = generateTradeNo(ownerId)
  const tradeDate = formatEcpayTradeDate()

  const appUrl = process.env.NEXT_PUBLIC_APP_URL!
  const { origin, path } = resolvePayReturn(returnUrl)
  const nextEnc = encodeURIComponent(path)
  const { twd: totalAmountTwd } = await usdToTwdInteger(usdTotal)

  // 先建立待處理訂單，ecpay-return 回調時依 trade_no 找到這筆並開通即時同步
  const { error: insertErr } = await admin.from('realtime_addon_purchases').insert({
    user_id: ownerId,
    trade_no: tradeNo,
    billing_cycle: pkg.cycle,
    twd_amount: totalAmountTwd,
    includes_activation: includesActivation,
  })
  if (insertErr) return NextResponse.json({ error: insertErr.message }, { status: 500 })

  const itemName = includesActivation ? `AI GATE ${pkg.label}＋啟用費` : `AI GATE ${pkg.label}`
  const params: Record<string, string> = {
    MerchantID:        config.merchantId,
    MerchantTradeNo:   tradeNo,
    MerchantTradeDate: tradeDate,
    PaymentType:       'aio',
    TotalAmount:       String(totalAmountTwd),
    TradeDesc:         encodeURIComponent(itemName),
    ItemName:          itemName,
    ReturnURL:         `${appUrl}/api/billing/ecpay-return`,
    OrderResultURL:    `${origin}/pay/result?status=done&type=plan&next=${nextEnc}`,
    ChoosePayment:     'ALL',
    EncryptType:       '1',
    ClientBackURL:     `${origin}/pay/result?status=cancel&type=plan&next=${nextEnc}`,
  }

  params.CheckMacValue = await generateCheckMac(params, config.hashKey, config.hashIV)

  return NextResponse.json({
    paymentUrl: config.paymentUrl,
    params,
    packageInfo: { label: pkg.label, includesActivation, usdTotal },
  })
}
