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
import { BUNDLE_PLAN_PACKAGES, type BundlePlanPackageId } from '@/lib/ecpay/bundle-plans'

// POST /api/billing/create-bundle-plan-checkout
// 客戶自助購買「民宿組合方案」：一次付款同時開通客服與訂房。v1 為一次性付款（到期前需自行再次購買延續）。
export async function POST(req: NextRequest) {
  const supabase = await createClient()
  // 方案屬於「民宿擁有者」：負責人與管理員（IT）皆可代為升級，訂單一律記在 ownerId 名下
  const ctx = await getBnbContext(supabase, 'cs')
  if (!ctx) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (!ctx.canSettings) return NextResponse.json({ error: '沒有升級方案的權限' }, { status: 403 })
  const ownerId = ctx.ownerId
  const admin = createAdminClient()

  const { packageId, returnUrl } = await req.json() as { packageId: BundlePlanPackageId; returnUrl?: string }
  const pkg = BUNDLE_PLAN_PACKAGES.find(p => p.id === packageId)
  if (!pkg) return NextResponse.json({ error: '無效的方案' }, { status: 400 })

  // 防降級：現有客服或訂房方案尚未到期且層級高於組合將開通的層級時，禁止購買，
  // 否則付款回調會直接覆蓋訂閱、立即降級並喪失剩餘天數。同層或升級不受限。
  const CS_RANK: Record<string, number> = { free: 0, core: 1, pro: 2, max: 3 }
  const BOOKING_RANK: Record<string, number> = { free: 0, core: 1, pro: 2, enterprise: 3 }
  const [{ data: csSub }, { data: bkSub }] = await Promise.all([
    admin.from('cs_subscriptions').select('plan, status, current_period_end').eq('user_id', ownerId).maybeSingle(),
    admin.from('booking_subscriptions').select('plan, status, current_period_end').eq('user_id', ownerId).maybeSingle(),
  ])
  const stillActive = (s: { status?: string; current_period_end?: string | null } | null) =>
    s?.status === 'active' && (!s.current_period_end || new Date(s.current_period_end).getTime() > Date.now())
  if (stillActive(csSub) && (CS_RANK[pkg.csPlan] ?? 0) < (CS_RANK[csSub!.plan] ?? 0)) {
    return NextResponse.json({ error: `目前的客服 ${String(csSub!.plan).toUpperCase()} 方案尚未到期，購買此組合會立即降級客服並喪失剩餘天數。請於到期後再購買，或聯繫客服協助變更。` }, { status: 400 })
  }
  if (stillActive(bkSub) && (BOOKING_RANK[pkg.bookingPlan] ?? 0) < (BOOKING_RANK[bkSub!.plan] ?? 0)) {
    return NextResponse.json({ error: `目前的訂房 ${String(bkSub!.plan).toUpperCase()} 方案尚未到期，購買此組合會立即降級訂房並喪失剩餘天數。請於到期後再購買，或聯繫客服協助變更。` }, { status: 400 })
  }

  const config = getEcpayConfig()
  const tradeNo = generateTradeNo(ownerId)
  const tradeDate = formatEcpayTradeDate()

  const appUrl = process.env.NEXT_PUBLIC_APP_URL!
  const { origin, path } = resolvePayReturn(returnUrl)
  const nextEnc = encodeURIComponent(path)
  const { twd: totalAmountTwd } = await usdToTwdInteger(pkg.usdPrice)

  // 先建立待處理訂單，ecpay-return 回調時依 trade_no 找到這筆並同時開通兩邊
  const { error: insertErr } = await admin.from('bundle_plan_purchases').insert({
    user_id: ownerId,
    trade_no: tradeNo,
    bundle: pkg.bundle,
    cs_plan: pkg.csPlan,
    booking_plan: pkg.bookingPlan,
    billing_cycle: pkg.cycle,
    twd_amount: totalAmountTwd,
  })
  if (insertErr) return NextResponse.json({ error: insertErr.message }, { status: 500 })

  const params: Record<string, string> = {
    MerchantID:        config.merchantId,
    MerchantTradeNo:   tradeNo,
    MerchantTradeDate: tradeDate,
    PaymentType:       'aio',
    TotalAmount:       String(totalAmountTwd),
    TradeDesc:         encodeURIComponent(`AI GATE ${pkg.label}`),
    ItemName:          `AI GATE ${pkg.label}`,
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
    packageInfo: { label: pkg.label },
  })
}
