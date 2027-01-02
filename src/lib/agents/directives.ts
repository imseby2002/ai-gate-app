// 總經理 Agent：董事會／董事長給一句空泛指示＋總預算＋期限，
// 總經理依公司資料與既有角色拆成最多 5 個子目標（每個指派一個角色），產出「董事會計畫書」（plan_ready）；
// 真人核准後才建立子任務（agent_missions.directive_id），之後由 processDirectives（cron）：
//   1. 逐一產出子任務計畫書（generateMissionPlan）
//   2. 依 AI Agent 方案的同時執行上限啟動子任務（startMissionExecution）
//   3. 子任務失敗或暫停時通知真人（不自動加碼或改派）
//   4. 定期彙整報告、全部子任務結束時結案
// 計畫書可用 new_role 定義新的自訂角色（只能挑既有工具），董事長核准計畫書時才建立；成效檢討（directive-review.ts）也可再建。
import { chainText } from '@/lib/ai/proxy-fallback'
import { createAdminClient } from '@/lib/supabase/admin'
import { getCompanyContextMd } from '@/lib/company/profile'
import { deductCredits, getBalance } from '@/lib/skills/billing'
import { getModuleEntitlements } from '@/lib/module-plans/entitlements'
import { notifyHuman } from './notify'
import { buildMarketingInventory, extractJson, generateMissionPlan, startMissionExecution, type MissionKpi, type MissionRow } from './missions'
import { CUSTOM_ROLE_TOOL_REGISTRY } from './roles'
import { createCustomRole } from './directive-review'

type Admin = ReturnType<typeof createAdminClient>

export const DIRECTIVE_MAX_OBJECTIVES = 5
// 會改動程式碼的角色不由總經理派工
const EXCLUDED_ROLES = new Set(['code-agent'])
const DEFAULT_REPORT_DAYS = 7
// 子任務計畫書產出中（_claimed_at）超過此時間仍未完成，視為中斷、可重新認領
const PLAN_CLAIM_STALE_MS = 6 * 60_000
const ACTIVE_RUN_STATUSES = ['queued', 'running', 'waiting_approval', 'waiting_input', 'paused']
const TERMINAL_MISSION_STATUSES = ['completed', 'cancelled', 'failed']

export interface DirectiveObjective {
  key: string
  role_id: string
  /** 現有角色都不適合時，總經理定義的新自訂角色；核准計畫書時建立並寫回 role_id */
  new_role?: { name: string; description: string; tool_ids: string[] }
  objective: string
  why: string
  budget_amount: number
  deadline: string | null
  kpis: { name: string; target: number; unit: string }[]
}

export interface DirectiveReport {
  at: string
  summary: string
  missions: { id: string; role_id: string; status: string; budget_amount: number; budget_spent: number; kpis: MissionKpi[] }[]
}

export interface DirectiveRow {
  id: string
  user_id: string
  owner_id: string
  directive: string
  budget_amount: number
  budget_currency: string
  deadline: string | null
  status: string
  plan: Record<string, unknown> & { objectives?: DirectiveObjective[]; report_cadence_days?: number }
  plan_feedback: string | null
  reports: DirectiveReport[]
  alerts: { at: string; mission_id: string; status: string; message: string }[]
  next_report_at: string | null
  approved_at: string | null
  completed_at: string | null
  last_error: string | null
  created_at: string
  autonomy: 'auto' | 'propose'
  reviews: DirectiveReview[]
  pending_review: { at: string; assessment: string; actions: ReviewAction[] } | null
  retries: Record<string, number>
}

export type ReviewAction =
  | { type: 'reallocate'; from_mission_id: string; to_mission_id: string; amount: number; reason: string }
  | { type: 'replan'; mission_id: string; feedback: string; reason: string }
  | { type: 'cancel'; mission_id: string; reason: string }
  | {
      type: 'new_objective'; role_id?: string; new_role?: { name: string; description: string; tool_ids: string[] }
      objective: string; budget_amount: number; deadline?: string | null; kpis?: { name: string; target: number; unit: string }[]; reason: string
    }

export interface DirectiveReview {
  at: string
  assessment: string
  actions: ReviewAction[]
  status: 'applied' | 'proposed' | 'dismissed' | 'error'
  results?: { type: string; ok: boolean; message: string }[]
  error?: string
}

export async function loadDirective(admin: Admin, id: string): Promise<DirectiveRow | null> {
  const { data } = await admin.from('agent_directives').select('*').eq('id', id).maybeSingle()
  return (data as DirectiveRow | null) ?? null
}

/** 可派工的角色：內建角色（排除 code-agent）＋該公司的自訂角色 */
export async function activeRoles(admin: Admin, ownerId: string): Promise<{ id: string; label: string; description: string }[]> {
  const { data } = await admin.from('agent_roles').select('id, label, description')
    .eq('status', 'active').or(`owner_id.is.null,owner_id.eq.${ownerId}`).order('sort')
  return ((data ?? []) as { id: string; label: string; description: string }[]).filter(r => !EXCLUDED_ROLES.has(r.id))
}

/** 總經理方案門檻：需可使用全部角色（PRO 以上） */
export async function assertDirectiveEntitled(userId: string): Promise<void> {
  const { features } = await getModuleEntitlements(userId, 'agent')
  if (!features.enabled || features.roleLimit !== Infinity) throw new Error('總經理 Agent 需 AI Agent PRO 以上方案')
}

function customToolList(): string {
  return Object.values(CUSTOM_ROLE_TOOL_REGISTRY).map(t => `- ${t.id}：${t.description.slice(0, 100)}`).join('\n')
}

function parseNewRole(raw: unknown): DirectiveObjective['new_role'] | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const name = String(r.name ?? '').trim().slice(0, 40)
  const toolIds = (Array.isArray(r.tool_ids) ? r.tool_ids : []).map(String).filter(id => CUSTOM_ROLE_TOOL_REGISTRY[id])
  if (!name || !toolIds.length) return null
  return { name, description: String(r.description ?? '').trim().slice(0, 1500), tool_ids: [...new Set(toolIds)] }
}

/** 產出（或依回饋重新產出）董事會計畫書，設為 plan_ready */
export async function generateDirectivePlan(directiveId: string): Promise<DirectiveRow> {
  const admin = createAdminClient()
  const directive = await loadDirective(admin, directiveId)
  if (!directive) throw new Error('找不到指示')
  await admin.from('agent_directives').update({ status: 'planning', last_error: null }).eq('id', directiveId)

  try {
    const [roles, companyMd, inventory] = await Promise.all([
      activeRoles(admin, directive.owner_id),
      getCompanyContextMd(admin, directive.owner_id),
      buildMarketingInventory(admin, directive.owner_id),
    ])
    const today = new Date().toISOString().slice(0, 10)

    const system =
      '你是這家公司的總經理（AI）。董事會／董事長給你一句方向性的指示，你要把它變成可執行、可量測的計畫，並派給下面列出的 AI 專員角色執行。\n' +
      '規則：\n' +
      '1. 先把指示解讀成可量測的總目標；指示不切實際時要明說，並提出可達成的修正目標，不可虛報。\n' +
      `2. 拆成最多 ${DIRECTIVE_MAX_OBJECTIVES} 個子目標，每個只能指派給一個列出的角色（role_id 必須與清單完全相同），且該角色要能用它的工具獨立推進。不必每個角色都用，只用真正需要的。\n` +
      '（所有角色除了自己的專屬工具，也都能用 find_platform_features／call_platform_api 以董事長身分操作平台全部功能（訂房、CRM、人資、財務、進銷存、行銷等），工具不夠時能用 create_custom_tool 自建工具。）\n' +
      '3. 每個子目標的 objective 要寫成交給該角色的完整任務說明（目標、對象、範圍、限制），讓它不看其他子目標也能做。\n' +
      '4. 子目標預算總和加上預備金不可超過總預算；總預算為 0 時只能用內部資源與免費管道，各子目標預算都填 0。子目標期限不可晚於總期限。\n' +
      '5. 只能依公司資料與資源盤點規劃，不可編造數字、客戶、合作對象或不存在的資源；KPI 要可量測並寫出資料來源，估算要寫依據。\n' +
      '6. 一定要真人親自做的事（開帳號、簽約、付款、拍攝、提供未串接的數據）列在 human_actions。\n' +
      '7. 現有角色都做不了的工作，不要硬塞給不適合的角色：該子目標不填 role_id，改填 new_role（name、description、tool_ids），用下方「可用工具」組成新的自訂角色，董事長核准後自動建立。tool_ids 只能從清單挑，至少一個。真的沒有工具能做的才列在 new_role_suggestions。\n' +
      '8. 只輸出 JSON，不要 markdown 圍欄或其他文字；字串內不可出現未跳脫的雙引號（改用「」）。文字精簡。'

    const shape = `{
  "title": "計畫名稱",
  "interpretation": "你如何把指示解讀成可量測的總目標（一到兩句）",
  "summary": "三到五句的計畫摘要",
  "feasibility": { "verdict": "realistic|stretch|unrealistic", "reason": "判斷依據", "adjusted_target": "不切實際時的修正目標，否則空字串" },
  "objectives": [
    { "key": "O1", "role_id": "清單中的角色 id（用 new_role 時填空字串）", "new_role": null, "objective": "交給該角色的完整任務說明", "why": "為什麼派給這個角色",
      "budget_amount": 0, "deadline": "YYYY-MM-DD", "kpis": [ { "name": "KPI 名稱", "target": 0, "unit": "單位" } ] }
  ],
  "budget": { "currency": "${directive.budget_currency}", "total": ${Number(directive.budget_amount) || 0}, "reserve": 0 },
  "human_actions": ["需要老闆或員工親自完成的事項"],
  "new_role_suggestions": [ { "name": "建議的新角色", "why": "現有工具為何都做不到" } ],
  "risks": [ { "risk": "風險", "mitigation": "因應" } ],
  "report_cadence_days": ${DEFAULT_REPORT_DAYS}
}`

    const user =
      `今天日期：${today}\n` +
      `董事會指示：${directive.directive}\n` +
      `總預算：${directive.budget_amount} ${directive.budget_currency}\n` +
      `總期限：${directive.deadline ?? '（未指定，請依指示自行建議並寫在各子目標）'}\n` +
      (directive.plan_feedback ? `\n董事長對上一版計畫的修改意見（務必採納）：${directive.plan_feedback}\n` : '') +
      `\n可指派的 AI 專員角色：\n${roles.map(r => `- ${r.id}｜${r.label}｜${r.description}`).join('\n')}\n` +
      `\n可用工具（new_role.tool_ids 只能從這裡挑；new_role 格式：{ "name": "角色名稱", "description": "職責", "tool_ids": ["工具 id"] }）：\n${customToolList()}\n` +
      `\n公司知識庫：\n${companyMd.slice(0, 6000) || '（尚未建立）'}\n` +
      `\n行銷資源盤點：\n${JSON.stringify(inventory).slice(0, 6000)}\n` +
      `\n請依下列 JSON 結構輸出董事會計畫書：\n${shape}`

    const res = await chainText('premium', {
      system,
      maxOutputTokens: 8000,
      messages: [{ role: 'user', content: user }],
    }, { feature: 'missions', timeoutMs: 180000 })
    if (res.costUsd > 0) await deductCredits(directive.user_id, res.costUsd, `agent-directive-plan:${directive.id}`)

    const plan = extractJson(res.text)
    const roleIds = new Set(roles.map(r => r.id))
    const objectives: DirectiveObjective[] = (Array.isArray(plan.objectives) ? plan.objectives as Record<string, unknown>[] : [])
      .map(o => ({ ...o, new_role: roleIds.has(String(o.role_id ?? '')) ? null : parseNewRole(o.new_role) }) as Record<string, unknown> & { new_role: DirectiveObjective['new_role'] | null })
      .filter(o => (roleIds.has(String(o.role_id ?? '')) || o.new_role) && String(o.objective ?? '').trim())
      .slice(0, DIRECTIVE_MAX_OBJECTIVES)
      .map((o, i) => ({
        key: String(o.key ?? `O${i + 1}`),
        role_id: o.new_role ? '' : String(o.role_id),
        ...(o.new_role ? { new_role: o.new_role } : {}),
        objective: String(o.objective).trim(),
        why: String(o.why ?? ''),
        budget_amount: Math.max(0, Number(o.budget_amount) || 0),
        deadline: /^\d{4}-\d{2}-\d{2}$/.test(String(o.deadline ?? '')) ? String(o.deadline) : directive.deadline,
        kpis: (Array.isArray(o.kpis) ? o.kpis as Record<string, unknown>[] : []).map(k => ({
          name: String(k.name ?? ''), target: Number(k.target) || 0, unit: String(k.unit ?? ''),
        })),
      }))
    if (!objectives.length) throw new Error('計畫書沒有可派給現有角色的子目標，請把指示寫得更具體後重新規劃')
    plan.objectives = objectives
    plan.report_cadence_days = Math.min(30, Math.max(1, Number(plan.report_cadence_days) || DEFAULT_REPORT_DAYS))

    const { data, error } = await admin
      .from('agent_directives')
      .update({ plan, status: 'plan_ready', last_error: null })
      .eq('id', directiveId)
      .select('*')
      .single()
    if (error) throw new Error(error.message)
    return data as DirectiveRow
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    await admin.from('agent_directives').update({ status: 'failed', last_error: `計畫書產出失敗：${message}` }).eq('id', directiveId)
    throw e
  }
}

/** 董事長核准計畫書：啟用所需角色、建立子任務（計畫書由 cron 逐一產出後自動開始執行） */
export async function approveDirective(directive: DirectiveRow): Promise<number> {
  if (directive.status !== 'plan_ready') throw new Error('計畫書尚未就緒或已核准')
  const objectives = directive.plan.objectives ?? []
  if (!objectives.length) throw new Error('計畫書沒有子目標')
  const total = objectives.reduce((s, o) => s + (Number(o.budget_amount) || 0), 0)
  if (total > Number(directive.budget_amount)) {
    throw new Error(`子目標預算合計 ${total} 超過總預算 ${directive.budget_amount}，請重新規劃`)
  }
  await assertDirectiveEntitled(directive.user_id)

  const admin = createAdminClient()
  // 計畫書定義的新自訂角色：核准時建立，寫回 role_id
  for (const o of objectives) {
    if (o.new_role && !o.role_id) o.role_id = await createCustomRole(admin, directive, o.new_role)
  }
  if (objectives.some(o => o.new_role)) {
    await admin.from('agent_directives').update({ plan: { ...directive.plan, objectives } }).eq('id', directive.id)
  }
  const roleIds = [...new Set(objectives.map(o => o.role_id))]
  const { error: roleErr } = await admin.from('user_agent_roles').upsert(
    roleIds.map(role_id => ({ user_id: directive.user_id, role_id, enabled: true, enabled_by: directive.user_id })),
    { onConflict: 'user_id,role_id' },
  )
  if (roleErr) throw new Error(`啟用角色失敗：${roleErr.message}`)

  const { error } = await admin.from('agent_missions').insert(objectives.map(o => ({
    user_id: directive.user_id,
    owner_id: directive.owner_id,
    role_id: o.role_id,
    directive_id: directive.id,
    objective:
      `${o.objective}\n\n（總經理指派：董事會指示「${directive.directive}」的子目標 ${o.key}` +
      (o.kpis.length ? `；KPI：${o.kpis.map(k => `${k.name} ${k.target}${k.unit}`).join('、')}` : '') + '）',
    budget_amount: o.budget_amount,
    budget_currency: directive.budget_currency,
    deadline: o.deadline,
    status: 'planning',
  })))
  if (error) throw new Error(`建立子任務失敗：${error.message}`)

  const cadence = Number(directive.plan.report_cadence_days) || DEFAULT_REPORT_DAYS
  await admin.from('agent_directives').update({
    status: 'executing',
    approved_at: new Date().toISOString(),
    next_report_at: new Date(Date.now() + cadence * 86400_000).toISOString(),
    last_error: null,
  }).eq('id', directive.id)
  return objectives.length
}

export type ChildMission = MissionRow & { last_error: string | null; updated_at: string }

export async function childMissions(admin: Admin, directiveId: string): Promise<ChildMission[]> {
  const { data } = await admin.from('agent_missions').select('*').eq('directive_id', directiveId).order('created_at')
  return (data ?? []) as ChildMission[]
}

export async function pauseDirective(directive: DirectiveRow): Promise<void> {
  if (directive.status !== 'executing') throw new Error('總經理任務未在執行中')
  const admin = createAdminClient()
  const missions = await childMissions(admin, directive.id)
  const runIds = missions.filter(m => m.status === 'executing' && m.run_id).map(m => m.run_id as string)
  await admin.from('agent_missions').update({ status: 'paused' }).eq('directive_id', directive.id).eq('status', 'executing')
  if (runIds.length) await admin.from('agent_runs').update({ status: 'paused' }).in('id', runIds).in('status', ['queued', 'running'])
  await admin.from('agent_directives').update({ status: 'paused' }).eq('id', directive.id)
}

export async function resumeDirective(directive: DirectiveRow): Promise<void> {
  if (directive.status !== 'paused') throw new Error('總經理任務未暫停')
  const admin = createAdminClient()
  const missions = await childMissions(admin, directive.id)
  for (const m of missions.filter(x => x.status === 'paused')) {
    if (!m.run_id) {
      // 還沒開始執行的子任務回到「計畫書就緒」，由 cron 依同時執行上限啟動
      await admin.from('agent_missions').update({ status: 'plan_ready' }).eq('id', m.id)
      continue
    }
    await admin.from('agent_missions').update({ status: 'executing', last_error: null }).eq('id', m.id)
    await admin.from('agent_runs')
      .update({ status: 'queued', attempt_count: 0, last_error: null, next_tick_at: new Date().toISOString() })
      .eq('id', m.run_id)
      .in('status', ['paused', 'failed', 'cancelled'])
  }
  await admin.from('agent_directives').update({ status: 'executing', last_error: null }).eq('id', directive.id)
}

export async function cancelDirective(directive: DirectiveRow): Promise<void> {
  if (['completed', 'cancelled'].includes(directive.status)) throw new Error('總經理任務已結束')
  const admin = createAdminClient()
  const missions = (await childMissions(admin, directive.id)).filter(m => !['completed', 'cancelled'].includes(m.status))
  const ids = missions.map(m => m.id)
  const runIds = missions.filter(m => m.run_id).map(m => m.run_id as string)
  if (ids.length) {
    await admin.from('agent_missions').update({ status: 'cancelled' }).in('id', ids)
    await admin.from('agent_mission_expenses').update({ status: 'cancelled' }).in('mission_id', ids).eq('status', 'proposed')
  }
  if (runIds.length) await admin.from('agent_runs').update({ status: 'cancelled' }).in('id', runIds)
  await admin.from('agent_directives').update({ status: 'cancelled' }).eq('id', directive.id)
}

// ─── 彙整報告 ───────────────────────────────────────────────────────────────
// 依子任務實際資料組成（不經 AI，避免編造），每份子任務列狀態、預算、KPI 現況與最近進度
async function buildReport(admin: Admin, directive: DirectiveRow, missions: ChildMission[], final: boolean): Promise<DirectiveReport> {
  const { data: roles } = await admin.from('agent_roles').select('id, label').in('id', [...new Set(missions.map(m => m.role_id))])
  const label = (id: string) => (roles ?? []).find(r => r.id === id)?.label ?? id
  const STATUS: Record<string, string> = {
    planning: '規劃中', plan_ready: '待啟動', executing: '執行中', paused: '已暫停', completed: '已完成', cancelled: '已取消', failed: '失敗',
  }
  const spent = missions.reduce((s, m) => s + (Number(m.budget_spent) || 0), 0)
  const lines = missions.map((m, i) => {
    const kpi = (m.kpis ?? []).map(k => `${k.name} ${k.current ?? '—'}／${k.target}${k.unit}`).join('、') || '尚無 KPI'
    const last = (m.progress_log ?? []).slice(-1)[0]
    return `${i + 1}. ${label(m.role_id)}｜${STATUS[m.status] ?? m.status}｜預算 ${m.budget_spent}／${m.budget_amount}\n   KPI：${kpi}` +
      (last ? `\n   最近進度（${last.at.slice(0, 10)}）：${last.note.slice(0, 200)}` : '') +
      (m.last_error ? `\n   錯誤：${m.last_error.slice(0, 200)}` : '')
  })
  const lastReview = (directive.reviews ?? []).slice(-1)[0]
  const reviewText = lastReview && lastReview.status !== 'error'
    ? `\n\n總經理檢討（${lastReview.at.slice(0, 10)}，${lastReview.status === 'applied' ? '已自動執行' : lastReview.status === 'proposed' ? '待董事長核准' : '已駁回'}）：${lastReview.assessment.slice(0, 400)}` +
      (lastReview.results?.length ? '\n' + lastReview.results.map(r => `・${r.ok ? '✅' : '⚠️'} ${r.message}`).join('\n') : '')
    : ''
  const summary =
    `${final ? '【結案報告】' : '【定期報告】'}${String(directive.plan.title ?? directive.directive).slice(0, 80)}\n` +
    `總預算已動用 ${spent}／${directive.budget_amount} ${directive.budget_currency}\n\n${lines.join('\n')}${reviewText}`
  return {
    at: new Date().toISOString(),
    summary,
    missions: missions.map(m => ({
      id: m.id, role_id: m.role_id, status: m.status,
      budget_amount: Number(m.budget_amount) || 0, budget_spent: Number(m.budget_spent) || 0, kpis: m.kpis ?? [],
    })),
  }
}

async function sendReport(admin: Admin, directive: DirectiveRow, missions: ChildMission[], final: boolean): Promise<void> {
  const report = await buildReport(admin, directive, missions, final)
  const cadence = Number(directive.plan.report_cadence_days) || DEFAULT_REPORT_DAYS
  await admin.from('agent_directives').update({
    reports: [...(directive.reports ?? []), report].slice(-30),
    next_report_at: final ? null : new Date(Date.now() + cadence * 86400_000).toISOString(),
    ...(final ? { status: 'completed', completed_at: new Date().toISOString() } : {}),
  }).eq('id', directive.id)
  await notifyHuman({ userId: directive.user_id, title: final ? '總經理結案報告' : '總經理定期報告', body: report.summary, severity: 'info' })
    .catch(() => { /* 通知失敗不影響報告寫入，頁面上仍看得到 */ })
}

// ─── cron：推進所有總經理任務 ─────────────────────────────────────────────────
export async function processDirectives(deadlineMs: number): Promise<Record<string, number>> {
  const admin = createAdminClient()
  const stats = { planned: 0, started: 0, alerts: 0, reports: 0, completed: 0 }
  let canPlan = true // 每次呼叫最多產一份子任務計畫書

  const { data: rows } = await admin.from('agent_directives').select('*').eq('status', 'executing')
  const directives = (rows ?? []) as DirectiveRow[]
  if (!directives.length) return stats

  for (const directive of directives) {
    let missions = await childMissions(admin, directive.id)

    // 1. 子任務異常：失敗或暫停時通知一次（自動重試由 directive-review.ts 先處理，這裡只通知重試後仍失敗或需董事長決定的）
    const alerted = new Set((directive.alerts ?? []).map(a => `${a.mission_id}:${a.status}`))
    const newAlerts = missions
      .filter(m => (m.status === 'failed' || m.status === 'paused') && !alerted.has(`${m.id}:${m.status}`))
      .map(m => ({ at: new Date().toISOString(), mission_id: m.id, status: m.status, message: m.last_error ?? '' }))
    if (newAlerts.length) {
      await admin.from('agent_directives').update({ alerts: [...(directive.alerts ?? []), ...newAlerts] }).eq('id', directive.id)
      directive.alerts = [...(directive.alerts ?? []), ...newAlerts]
      await notifyHuman({
        userId: directive.user_id,
        title: '總經理：子任務需要處理',
        body: newAlerts.map(a => {
          const m = missions.find(x => x.id === a.mission_id)
          return `・${m?.objective.split('\n')[0].slice(0, 80) ?? a.mission_id}：${a.status === 'failed' ? '失敗' : '已暫停'}${a.message ? `（${a.message.slice(0, 200)}）` : ''}`
        }).join('\n') + '\n\n請到 Agent 頁「總經理」查看，決定要恢復、重新規劃或取消。',
        severity: 'warning',
      }).catch(() => {})
      stats.alerts += newAlerts.length
    }

    // 2. 全部子任務都結束 → 結案報告
    if (missions.length && missions.every(m => TERMINAL_MISSION_STATUSES.includes(m.status))) {
      await sendReport(admin, directive, missions, true)
      stats.completed++
      continue
    }

    // 3. 定期報告
    if (directive.next_report_at && Date.parse(directive.next_report_at) <= Date.now()) {
      await sendReport(admin, directive, missions, false)
      stats.reports++
    }

    // 4. 依方案同時執行上限啟動計畫書已就緒的子任務
    const ready = missions.filter(m => m.status === 'plan_ready')
    if (ready.length) {
      const [{ features }, { count }, balance] = await Promise.all([
        getModuleEntitlements(directive.user_id, 'agent'),
        admin.from('agent_runs').select('id', { count: 'exact', head: true })
          .eq('user_id', directive.user_id).in('status', ACTIVE_RUN_STATUSES),
        getBalance(directive.user_id),
      ])
      let slots = Math.max(0, features.concurrentRuns - (count ?? 0))
      if (balance > 0) {
        for (const m of ready) {
          if (slots <= 0) break
          try {
            await startMissionExecution(m)
            slots--
            stats.started++
          } catch (e) {
            await admin.from('agent_missions').update({ status: 'failed', last_error: e instanceof Error ? e.message : String(e) }).eq('id', m.id)
          }
        }
      }
    }

    // 5. 子任務計畫書：每次 cron 只產一份（單份可能要數分鐘），用 updated_at 樂觀鎖避免重複產出
    if (canPlan && Date.now() < deadlineMs) {
      missions = await childMissions(admin, directive.id)
      const pending = missions.find(m => {
        if (m.status !== 'planning') return false
        const claimed = Date.parse(String((m.plan as { _claimed_at?: string })?._claimed_at ?? ''))
        return Object.keys(m.plan ?? {}).length === 0 || (Number.isFinite(claimed) && Date.now() - claimed > PLAN_CLAIM_STALE_MS)
      })
      if (pending) {
        const { data: claimed } = await admin.from('agent_missions')
          .update({ plan: { _claimed_at: new Date().toISOString() } })
          .eq('id', pending.id)
          .eq('updated_at', pending.updated_at)
          .select('id')
        if (claimed?.length) {
          await generateMissionPlan(pending.id).catch(() => { /* 失敗時 generateMissionPlan 已把子任務標為 failed，下一輪會通知 */ })
          stats.planned++
          canPlan = false
        }
      }
    }
  }
  return stats
}
