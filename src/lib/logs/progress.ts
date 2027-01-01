// 研發／行銷日誌：員工工作進度分析
//   依期間彙整每位員工送出的日誌，計算與其先前日誌的文字相似度（找出重複內容），
//   再請 AI 整理每人「完成了什麼、進行中、重複內容、新進展、進步判斷、建議」。
import { chainText } from '@/lib/ai/proxy-fallback'
import type { createAdminClient } from '@/lib/supabase/admin'

type Admin = ReturnType<typeof createAdminClient>
export type LogScope = 'rd' | 'marketing'
export type ProgressLang = 'zh-TW' | 'vi' | 'en'

const TZ = '+07:00'
const LOOKBACK_DAYS = 90          // 比對重複時往前看的天數
const REPEAT_SIM = 0.6            // 相似度達此值視為重複
const CLIP_CUR = 2000             // 本期每則日誌送給 AI 的字數上限
const CLIP_PREV = 300             // 先前日誌每則送給 AI 的字數上限
const MAX_PROMPT = 60000

export interface ProgressLogRef { id: string; date: string; title: string; sim: number; similar_to: { date: string; title: string } | null }
export interface ProgressEmployee {
  key: string
  name: string
  stats: { logs: number; days: number; avg_chars: number; repeats: number; prev_logs: number }
  logs: ProgressLogRef[]
  completed: string[]
  in_progress: string[]
  repeated: string[]
  new_work: string[]
  progress: 'improving' | 'steady' | 'stagnant' | 'insufficient'
  progress_note: string
  suggestions: string[]
}
export interface ProgressResult {
  scope: LogScope
  from: string
  to: string
  lang: ProgressLang
  team_summary: string
  employees: ProgressEmployee[]
  model?: string
}

/** 總管理員、公司 owner／admin／manager 才能看員工分析 */
export async function isLogManager(admin: Admin, userId: string): Promise<boolean> {
  const { data: p } = await admin.from('profiles').select('user_type').eq('id', userId).maybeSingle()
  if (p?.user_type === 'admin') return true
  const { data: m } = await admin.from('company_members').select('role')
    .eq('member_id', userId).eq('status', 'active').in('role', ['owner', 'admin', 'manager']).limit(1)
  return (m ?? []).length > 0
}

interface RawLog { id: string; user_id: string | null; user_name: string | null; title: string | null; summary: string | null; created_at: string }

async function loadLogs(admin: Admin, ownerId: string, scope: LogScope, fromIso: string, toIso: string): Promise<RawLog[]> {
  const out: RawLog[] = []
  for (let a = 0; ; a += 1000) {
    const q = scope === 'rd'
      ? admin.from('rd_logs').select('id, user_id, user_name, title, summary, created_at').eq('owner_id', ownerId).is('chat_id', null)
      : admin.from('mkt_logs').select('id, user_id, user_name, title, summary, created_at').eq('owner_id', ownerId).eq('type', 'manual')
    const { data, error } = await q.gte('created_at', fromIso).lt('created_at', toIso).order('created_at').range(a, a + 999)
    if (error) throw new Error(error.message)
    out.push(...((data ?? []) as RawLog[]))
    if (!data || data.length < 1000) break
  }
  return out
}

const normText = (s: string) => s.toLowerCase().normalize('NFC').replace(/\s+/g, '')
function bigrams(s: string): Set<string> {
  const t = normText(s), out = new Set<string>()
  for (let i = 0; i < t.length - 1; i++) out.add(t.slice(i, i + 2))
  return out
}
function jaccard(a: Set<string>, b: Set<string>) {
  if (!a.size || !b.size) return 0
  let inter = 0
  for (const x of a) if (b.has(x)) inter++
  return inter / (a.size + b.size - inter)
}
const dayOf = (iso: string) => new Date(new Date(iso).getTime() + 7 * 3600_000).toISOString().slice(0, 10)
const addDays = (d: string, n: number) => new Date(new Date(`${d}T00:00:00Z`).getTime() + n * 86400_000).toISOString().slice(0, 10)

const LANG_NAME: Record<ProgressLang, string> = { 'zh-TW': '繁體中文', vi: 'tiếng Việt', en: 'English' }

function systemPrompt(scope: LogScope, lang: ProgressLang) {
  const role = scope === 'rd' ? '連鎖茶飲品牌的研發主管' : '連鎖茶飲品牌的行銷總監'
  return `你是${role}，要檢視部門員工一段期間內送出的工作日誌，判斷每個人實際完成了什麼、是否只是重複同樣的內容而沒有進展。
規則：
- 只能依據提供的日誌內容判斷，不可編造沒寫到的工作、數據或成果。
- 「completed」只列日誌中明確寫到已完成、已交付、已上線、已有結果的事項；只是計畫或進行中的放 「in_progress」。
- 「repeated」列出本期與先前日誌內容相同或幾乎相同、沒有新進展的事項（系統已附上文字相似度供參考，相似度高不一定是壞事，例如例行工作，請說明）。
- 「new_work」列本期新出現的工作或新進展。
- 「progress」只能是 improving（有明顯新進展或成果）、steady（例行工作穩定）、stagnant（多為重複、看不到進展）、insufficient（日誌太少或內容太簡略無法判斷）。
- 「suggestions」給主管的具體追蹤建議（1～3 點）。
- 提到員工時一律用員工代號（例如 E1），系統會換成姓名。
- 全部文字使用${LANG_NAME[lang]}，每點一句話、簡潔。
只輸出 JSON，不要其他文字，格式：
{"team_summary":"整體 2～4 句","employees":[{"key":"員工代號","completed":[],"in_progress":[],"repeated":[],"new_work":[],"progress":"steady","progress_note":"一句話說明判斷理由","suggestions":[]}]}`
}

function parseJson(text: string): { team_summary?: string; employees?: Partial<ProgressEmployee>[] } | null {
  const t = text.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim()
  const a = t.indexOf('{'), b = t.lastIndexOf('}')
  if (a < 0 || b <= a) return null
  try { return JSON.parse(t.slice(a, b + 1)) } catch { return null }
}
const strs = (v: unknown) => (Array.isArray(v) ? v.map(x => String(x ?? '').trim()).filter(Boolean).slice(0, 12) : [])
const PROGRESS = ['improving', 'steady', 'stagnant', 'insufficient'] as const

export async function buildProgressReport(admin: Admin, ownerId: string, scope: LogScope, from: string, to: string, lang: ProgressLang): Promise<ProgressResult> {
  const curFrom = `${from}T00:00:00${TZ}`
  const curTo = `${addDays(to, 1)}T00:00:00${TZ}`
  const prevFrom = `${addDays(from, -LOOKBACK_DAYS)}T00:00:00${TZ}`
  const [cur, prev] = await Promise.all([
    loadLogs(admin, ownerId, scope, curFrom, curTo),
    loadLogs(admin, ownerId, scope, prevFrom, curFrom),
  ])

  // 以 user_id 分人（無 user_id 時用名稱）
  const keyOf = (l: RawLog) => l.user_id || `name:${(l.user_name || '').trim() || '?'}`
  const people = new Map<string, { name: string; short?: string; cur: RawLog[]; prev: RawLog[] }>()
  for (const l of cur) {
    const k = keyOf(l)
    const p = people.get(k) ?? { name: '', cur: [], prev: [] }
    p.cur.push(l); p.name = (l.user_name || '').trim() || p.name
    people.set(k, p)
  }
  for (const l of prev) { const p = people.get(keyOf(l)); if (p) p.prev.push(l) }

  // 以員工資料表的姓名為準（日誌上的名字可能是舊帳號名）
  const ids = [...people.keys()].filter(k => !k.startsWith('name:'))
  if (ids.length) {
    const { data: profs } = await admin.from('profiles').select('id, full_name, email').in('id', ids)
    for (const pr of profs ?? []) {
      const p = people.get(pr.id)
      const n = String(pr.full_name || '').trim(), em = String(pr.email || '').trim()
      if (p && (n || em)) { p.name = n && em && n !== em ? `${n}（${em}）` : (n || em); p.short = n || em }
    }
  }

  const employees: ProgressEmployee[] = []
  const blocks: string[] = []
  let idx = 0
  const codeName = new Map<string, string>()
  for (const [key, p] of people) {
    idx++
    const code = `E${idx}`
    codeName.set(code, p.short || p.name || code)
    const all = [...p.prev, ...p.cur].sort((a, b) => a.created_at.localeCompare(b.created_at))
    const grams = new Map(all.map(l => [l.id, bigrams(`${l.title ?? ''}\n${l.summary ?? ''}`)]))
    const refs: ProgressLogRef[] = p.cur.map(l => {
      let best = 0, bestLog: RawLog | null = null
      for (const o of all) {
        if (o.id === l.id || o.created_at >= l.created_at) continue
        const s = jaccard(grams.get(l.id)!, grams.get(o.id)!)
        if (s > best) { best = s; bestLog = o }
      }
      return {
        id: l.id, date: dayOf(l.created_at), title: (l.title || '').trim(), sim: Math.round(best * 100) / 100,
        similar_to: bestLog && best >= REPEAT_SIM ? { date: dayOf(bestLog.created_at), title: (bestLog.title || '').trim() } : null,
      }
    })
    const chars = p.cur.map(l => (l.summary || '').length)
    employees.push({
      key, name: p.name || '—',
      stats: {
        logs: p.cur.length,
        days: new Set(p.cur.map(l => dayOf(l.created_at))).size,
        avg_chars: chars.length ? Math.round(chars.reduce((a, b) => a + b, 0) / chars.length) : 0,
        repeats: refs.filter(r => r.similar_to).length,
        prev_logs: p.prev.length,
      },
      logs: refs,
      completed: [], in_progress: [], repeated: [], new_work: [],
      progress: 'insufficient', progress_note: '', suggestions: [],
    })
    const curText = p.cur.map((l, i) => {
      const r = refs[i]
      const simNote = r.similar_to ? `（與 ${r.similar_to.date}「${r.similar_to.title}」文字相似度 ${Math.round(r.sim * 100)}%）` : `（與先前日誌最高相似度 ${Math.round(r.sim * 100)}%）`
      const body = (l.summary || '').trim()
      return `- ${dayOf(l.created_at)}「${(l.title || '').trim()}」${simNote}\n${body.slice(0, CLIP_CUR)}${body.length > CLIP_CUR ? '…（以下省略）' : ''}`
    }).join('\n')
    const prevText = p.prev.slice(-15).map(l => `- ${dayOf(l.created_at)}「${(l.title || '').trim()}」${(l.summary || '').trim().replace(/\s+/g, ' ').slice(0, CLIP_PREV)}`).join('\n')
    blocks.push(`## 員工代號 ${code}（${p.name || '—'}）\n### 本期日誌（${p.cur.length} 則）\n${curText}\n### 先前 ${LOOKBACK_DAYS} 天的日誌（${p.prev.length} 則，僅供判斷重複與進展）\n${prevText || '（無）'}`)
    ;(employees[employees.length - 1] as ProgressEmployee & { code?: string }).code = code
  }

  const result: ProgressResult = { scope, from, to, lang, team_summary: '', employees }
  if (!employees.length) return result

  let prompt = `期間：${from} ～ ${to}\n部門：${scope === 'rd' ? '研發' : '行銷'}\n\n${blocks.join('\n\n')}`
  if (prompt.length > MAX_PROMPT) prompt = prompt.slice(0, MAX_PROMPT) + '\n…（內容過長，以下省略）'

  const res = await chainText('analysis', {
    system: systemPrompt(scope, lang),
    maxOutputTokens: 6000,
    messages: [{ role: 'user', content: prompt }],
  })
  const j = parseJson(res.text)
  if (!j) throw new Error('AI 回覆格式無法解析')
  // AI 以員工代號（E1、E2…）指稱員工，顯示前換回姓名
  const named = (t: string) => t.replace(/(?<![A-Za-z0-9])E(\d+)(?!\d)/g, (m, n) => codeName.get(`E${n}`) ?? m)
  result.team_summary = named(String(j.team_summary ?? '').trim())
  result.model = res.usedModel
  const byCode = new Map((j.employees ?? []).map(e => [String(e.key ?? ''), e]))
  for (const e of employees as (ProgressEmployee & { code?: string })[]) {
    const a = byCode.get(e.code ?? '')
    if (a) {
      e.completed = strs(a.completed).map(named); e.in_progress = strs(a.in_progress).map(named); e.repeated = strs(a.repeated).map(named)
      e.new_work = strs(a.new_work).map(named); e.suggestions = strs(a.suggestions).map(named)
      e.progress = (PROGRESS as readonly string[]).includes(String(a.progress)) ? a.progress as ProgressEmployee['progress'] : 'insufficient'
      e.progress_note = named(String(a.progress_note ?? '').trim())
    }
    delete e.code
  }
  return result
}
