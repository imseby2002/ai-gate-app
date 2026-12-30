// TPBank Biz 交易明細／繳費紀錄：正規化與寫入（連接器送入）
import type { SupabaseClient } from '@supabase/supabase-js'
import { vnDate } from '@/lib/pos-daily/fabi'

type Admin = SupabaseClient
type Row = Record<string, unknown>

export const TPB_INITIAL_DAYS = 90   // 第一次同步往回抓幾天
export const TPB_OVERLAP_DAYS = 3    // 之後每次從上次同步到的日期往前重疊幾天（補晚入帳）

const addDays = (date: string, n: number) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86400_000).toISOString().slice(0, 10)
const s = (v: unknown) => (v === null || v === undefined || v === '' ? null : String(v))
const n = (v: unknown) => { const x = Number(String(v ?? '').replace(/,/g, '')); return Number.isFinite(x) ? x : 0 }

/** dd/MM/yyyy → yyyy-MM-dd */
function dmy(v: unknown): string | null {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})/.exec(String(v ?? ''))
  return m ? `${m[3]}-${m[2]}-${m[1]}` : null
}
/** dd/MM/yyyy HH:mm:ss（越南時間）→ ISO */
function dmyTime(v: unknown): string | null {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})(?:\s+(\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(String(v ?? ''))
  if (!m) return null
  return `${m[3]}-${m[2]}-${m[1]}T${m[4] ?? '00'}:${m[5] ?? '00'}:${m[6] ?? '00'}+07:00`
}
/** yyyy-MM-dd HH:mm:ss.SSS（越南時間）→ ISO */
function ymdTime(v: unknown): string | null {
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(\.\d+)?/.exec(String(v ?? ''))
  return m ? `${m[1]}T${m[2]}${m[3] ?? ''}+07:00` : null
}

const TXN_KEYS = new Set(['entryNo', 'transactionDate', 'valueDate', 'debit', 'credit', 'balance', 'description', 'transactionCode',
  'counterAccountNumber', 'counterAccountOwner', 'counterBankName', 'xref', 'historyType', 'debtorAccountNumber'])
function normTxn(ownerId: string, account: string, r: Row) {
  const extra: Row = {}
  for (const k in r) if (!TXN_KEYS.has(k)) extra[k] = r[k]
  return {
    owner_id: ownerId, account_no: account, entry_no: String(r.entryNo),
    txn_at: dmyTime(r.transactionDate), value_date: dmy(r.valueDate) ?? dmy(r.transactionDate),
    debit: n(r.debit), credit: n(r.credit), balance: r.balance == null ? null : n(r.balance),
    description: s(r.description), transaction_code: s(r.transactionCode),
    counter_account: s(r.counterAccountNumber), counter_owner: s(r.counterAccountOwner), counter_bank: s(r.counterBankName),
    xref: s(r.xref), history_type: s(r.historyType), extra: Object.keys(extra).length ? extra : null,
  }
}

const BILL_KEYS = new Set(['requestId', 'debtorAccountNumber', 'transactionCode', 'requestType', 'amount', 'currency', 'status', 'creditorName',
  'udf3', 'udf4', 'maker', 'checker', 'makeTime', 'lastApprovalTime'])
function normBill(ownerId: string, r: Row) {
  const extra: Row = {}
  for (const k in r) if (!BILL_KEYS.has(k)) extra[k] = r[k]
  return {
    owner_id: ownerId, request_id: String(r.requestId), account_no: s(r.debtorAccountNumber), transaction_code: s(r.transactionCode),
    request_type: s(r.requestType), amount: n(r.amount), currency: s(r.currency), status: s(r.status), creditor_name: s(r.creditorName),
    customer_code: s(r.udf3), category_id: s(r.udf4), maker: s(r.maker),
    checkers: Array.isArray(r.checker) ? r.checker.map(String) : null,
    make_time: ymdTime(r.makeTime), approval_time: ymdTime(r.lastApprovalTime), extra: Object.keys(extra).length ? extra : null,
  }
}

/** 這次要查的日期範圍（越南日期） */
export async function planTpb(admin: Admin, ownerId: string, account: string): Promise<{ from: string; to: string }> {
  const to = vnDate()
  const { data } = await admin.from('bank_tpb_sync').select('synced_to').eq('owner_id', ownerId).eq('account_no', account).maybeSingle()
  const from = data?.synced_to ? addDays(String(data.synced_to), -TPB_OVERLAP_DAYS) : addDays(to, -TPB_INITIAL_DAYS)
  return { from, to }
}

export async function ingestTpb(admin: Admin, ownerId: string, b: {
  account: string; from: string; to: string; final: boolean; transactions: Row[]; bills: Row[]; summary?: Row | null
}) {
  const txns = b.transactions.filter(r => r && r.entryNo != null).map(r => normTxn(ownerId, b.account, r))
  const bills = b.bills.filter(r => r && r.requestId != null).map(r => normBill(ownerId, r))
  for (let i = 0; i < txns.length; i += 1000) {
    const { error } = await admin.from('bank_tpb_txns').upsert(txns.slice(i, i + 1000), { onConflict: 'owner_id,account_no,entry_no' })
    if (error) throw new Error(`寫入交易明細失敗：${error.message}`)
  }
  for (let i = 0; i < bills.length; i += 1000) {
    const { error } = await admin.from('bank_tpb_bills').upsert(bills.slice(i, i + 1000), { onConflict: 'owner_id,request_id' })
    if (error) throw new Error(`寫入繳費紀錄失敗：${error.message}`)
  }
  if (b.final) {
    const { data: cur } = await admin.from('bank_tpb_sync').select('synced_from, synced_to').eq('owner_id', ownerId).eq('account_no', b.account).maybeSingle()
    const from = cur?.synced_from && String(cur.synced_from) < b.from ? String(cur.synced_from) : b.from
    const to = cur?.synced_to && String(cur.synced_to) > b.to ? String(cur.synced_to) : b.to
    const { error } = await admin.from('bank_tpb_sync').upsert({
      owner_id: ownerId, account_no: b.account, synced_from: from, synced_to: to, last_sync_at: new Date().toISOString(), last_summary: b.summary ?? null,
    }, { onConflict: 'owner_id,account_no' })
    if (error) throw new Error(`更新同步狀態失敗：${error.message}`)
  }
  return { transactions: txns.length, bills: bills.length }
}
