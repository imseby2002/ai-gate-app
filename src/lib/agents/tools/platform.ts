// 平台全功能工具：Agent 以建立任務的使用者身分（切到任務所屬公司）呼叫 im-tourist.com 各模組 API。
// 功能目錄由 scripts/gen-agent-api-catalog.mjs 於 build 前產生（platform-catalog.json）。
// 核准：只讀（GET）直接執行；刪除、對外發送、金流、發文、大量操作等高風險動作一律先經使用者核准。
import catalogJson from '../platform-catalog.json'
import { callPlatformAsUser } from '../platform-session'
import { ownerForRun } from './mission'
import type { AgentToolDef } from '../types'

interface CatalogEntry { p: string; m: string[]; d?: string; q?: string[]; b?: string[] }
const CATALOG = catalogJson as CatalogEntry[]

const AREA_LABELS: Record<string, string> = {
  affairs: '總務', assistants: 'AI 助理', audit: '稽核巡檢', book: '線上預約頁', booking: '訂房／民宿', chat: 'AI 對話',
  collab: '協作', company: '公司資料', conversations: '對話紀錄', crm: '客戶管理（CRM）', cs: '客服', docs: '文件',
  esim: 'eSIM 銷售', exams: '員工考試', experts: '專家', feedback: '意見回饋', files: '檔案', fin: '財務（收支／對帳）',
  finance: '財務報表', gm: '總經理儀表板', hr: '人資（員工、招募、薪資、請假）', image: '生圖', inv: '進銷存',
  ivr: '語音總機', knowledge: '知識庫', legal: '法務', marketing: '行銷中心（蒐集、分析、文案、發文、名單、廣告）',
  me: '個人', meeting: '會議記錄', mkt: '行銷內容與成效', 'module-plans': '方案', office: '辦公室', org: '組織權限',
  pos: 'POS 營收', programing: '程式', quiz: '測驗', rd: '研發', repair: '報修', reserve: '餐廳訂位', resume: '履歷',
  roundtable: '多模型圓桌', 'sales-daily': '業務日報', shift: '排班', skills: 'AI 技能', social: '社群', store: '商店',
  tools: '工具', 'trading-agents': '交易分析', usage: '用量', video: '影片', work: '工作項目', 'work-tasks': '工作任務',
}

// 路徑中的字詞（以 / - _ 切開）以這些字根開頭即視為高風險
const HIGH_RISK_STEMS = [
  'delete', 'remove', 'purge', 'destroy', 'cancel', 'refund', 'payout', 'pay', 'checkout', 'charge', 'transfer',
  'payroll', 'payslip', 'salar', 'wage', 'trading', 'order', 'purchase', 'send', 'broadcast', 'blast', 'publish',
  'post', 'notify', 'email', 'sms', 'zalo', 'whatsapp', 'push', 'invite', 'bulk', 'batch', 'import', 'approve',
  'sign', 'submit', 'reset', 'password', 'token', 'secret', 'apikey', 'keys', 'credential', 'merge', 'archive',
]
// API 說明裡出現這些字（寄信、推播、刪除、金流…）也視為高風險
const HIGH_RISK_DESC = /(寄|發送|傳送|推播|群發|發文|刪除|退款|付款|扣款|匯款|薪資|投放|下單|結帳|send|email|publish|delete|refund|payment)/i

/** 取該方法自己的說明段落（目錄格式「GET: …｜POST: …」），沒有就用檔頭說明 */
function descFor(entry: CatalogEntry, method: string): string {
  const parts = (entry.d ?? '').split(' | ')
  return parts.find(x => x.startsWith(`${method}:`)) ?? parts.find(x => !/^(GET|POST|PUT|PATCH|DELETE):/.test(x)) ?? ''
}

function hasHighRiskWord(path: string): boolean {
  return path.toLowerCase().split(/[/\-_{}.]+/).some(w => w && HIGH_RISK_STEMS.some(s => w.startsWith(s)))
}

function areaOf(p: string) { return p.split('/')[2] ?? '' }

function matcher(p: string): RegExp {
  const src = p.replace(/[.*+?^$()|[\]\\]/g, '\\$&')
    .replace(/\\?\{(\w+)\.\.\.\\?\}/g, '.+')
    .replace(/\\?\{(\w+)\\?\}/g, '[^/]+')
  return new RegExp(`^${src}$`)
}
const MATCHERS = CATALOG.map(e => ({ e, re: matcher(e.p) }))

function findEntry(path: string): CatalogEntry | null {
  const clean = path.split('?')[0].replace(/\/$/, '')
  return MATCHERS.find(x => x.e.p === clean)?.e ?? MATCHERS.find(x => x.re.test(clean))?.e ?? null
}

export function platformRisk(method: string, path: string): 'low' | 'medium' | 'high' {
  const m = method.toUpperCase()
  if (m === 'GET') return 'low'
  if (m === 'DELETE') return 'high'
  const entry = findEntry(path)
  return hasHighRiskWord(path) || (!!entry && (hasHighRiskWord(entry.p) || HIGH_RISK_DESC.test(descFor(entry, m)))) ? 'high' : 'medium'
}

const brief = (e: CatalogEntry, len = 180) => ({
  path: e.p, methods: e.m.join(','),
  ...(e.d ? { desc: e.d.slice(0, len) } : {}),
  ...(e.q ? { query: e.q.join(',') } : {}),
  ...(e.b ? { body: e.b.join(',') } : {}),
})

interface FindInput { keyword?: string; area?: string; path?: string }

export const findPlatformFeaturesTool: AgentToolDef = {
  id: 'find_platform_features',
  description:
    '查詢 im-tourist.com 平台可用的功能（API 目錄）。不帶參數＝列出所有功能區；area＝列出該區所有 API；keyword＝用關鍵字（中英文皆可，例如「訂房」「customers」「排班」）搜尋；path＝查單一 API 的完整說明與欄位。' +
    '找到後用 call_platform_api 呼叫。',
  inputSchema: {
    type: 'object',
    properties: {
      keyword: { type: 'string', description: '關鍵字，空白分隔多個字詞' },
      area: { type: 'string', description: '功能區代碼，如 crm、booking、hr、marketing' },
      path: { type: 'string', description: '單一 API 路徑，如 /api/crm/contacts' },
    },
  },
  async execute(rawInput) {
    const input = rawInput as FindInput
    if (input.path) {
      const e = findEntry(input.path)
      return e ? { ...brief(e, 400), risk: Object.fromEntries(e.m.map(m => [m, platformRisk(m, e.p)])) } : { error: `找不到 ${input.path}，請先用 keyword 搜尋` }
    }
    if (input.area) {
      const list = CATALOG.filter(e => areaOf(e.p) === input.area)
      if (!list.length) return { error: `沒有 ${input.area} 這個功能區`, areas: Object.keys(AREA_LABELS) }
      return { area: input.area, label: AREA_LABELS[input.area] ?? input.area, count: list.length, apis: list.slice(0, 80).map(e => brief(e, 120)) }
    }
    if (input.keyword?.trim()) {
      const words = input.keyword.toLowerCase().split(/\s+/).filter(Boolean)
      const scored = CATALOG.map(e => {
        const hay = `${e.p} ${AREA_LABELS[areaOf(e.p)] ?? ''} ${e.d ?? ''} ${(e.b ?? []).join(' ')}`.toLowerCase()
        return { e, score: words.reduce((s, w) => s + (hay.includes(w) ? (e.p.toLowerCase().includes(w) ? 3 : 1) : 0), 0) }
      }).filter(x => x.score > 0).sort((a, b) => b.score - a.score).slice(0, 25)
      return { keyword: input.keyword, results: scored.map(x => brief(x.e)) }
    }
    const counts: Record<string, number> = {}
    for (const e of CATALOG) counts[areaOf(e.p)] = (counts[areaOf(e.p)] ?? 0) + 1
    return {
      total: CATALOG.length,
      areas: Object.entries(counts).map(([id, count]) => ({ id, label: AREA_LABELS[id] ?? id, count })),
    }
  },
}

interface CallInput { method: string; path: string; query?: Record<string, unknown>; body?: unknown }

function normalize(rawInput: Record<string, unknown>): CallInput {
  const input = rawInput as unknown as CallInput
  return { ...input, method: String(input.method ?? 'GET').toUpperCase(), path: String(input.path ?? '') }
}

export const callPlatformApiTool: AgentToolDef = {
  id: 'call_platform_api',
  description:
    '以使用者本人身分（任務所屬公司）呼叫 im-tourist.com 平台任一功能 API（先用 find_platform_features 查路徑與欄位）。' +
    'path 要填實際路徑（{id} 換成真的 id）。讀取（GET）直接執行；刪除、對外發送訊息／Email、發文、金流、訂單、薪資、大量匯入等高風險動作會先請使用者核准。' +
    '平台本身會收費的功能照平台價格扣點。',
  inputSchema: {
    type: 'object',
    properties: {
      method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] },
      path: { type: 'string', description: '如 /api/crm/contacts 或 /api/crm/contacts/123' },
      query: { type: 'object', description: '網址查詢參數' },
      body: { type: 'object', description: 'JSON 內容（GET 不用）' },
    },
    required: ['method', 'path'],
  },
  async requiresApproval(rawInput) {
    const { method, path } = normalize(rawInput)
    return platformRisk(method, path) === 'high'
  },
  approvalSummary(rawInput) {
    const { method, path, body } = normalize(rawInput)
    const e = findEntry(path)
    return `Agent 想執行平台高風險動作：${method} ${path}${e?.d ? `（${e.d.slice(0, 120)}）` : ''}` +
      (body ? `\n內容：${JSON.stringify(body).slice(0, 600)}` : '')
  },
  async execute(rawInput, ctx) {
    const { method, path, query, body } = normalize(rawInput)
    if (!path.startsWith('/api/')) return { error: 'path 必須是 /api/ 開頭的平台 API' }
    const entry = findEntry(path)
    if (!entry) return { error: `${path} 不在可用功能目錄（或不開放給 Agent），請用 find_platform_features 查詢` }
    if (!entry.m.includes(method)) return { error: `${entry.p} 只支援 ${entry.m.join(', ')}` }
    const res = await callPlatformAsUser(ctx.userId, await ownerForRun(ctx).catch(() => null), method, path, { query, body })
    return { status: res.status, ok: res.ok, data: res.data }
  },
}

export const PLATFORM_TOOLS: Record<string, AgentToolDef> = {
  [findPlatformFeaturesTool.id]: findPlatformFeaturesTool,
  [callPlatformApiTool.id]: callPlatformApiTool,
}
