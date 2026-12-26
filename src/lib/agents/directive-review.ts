// 總經理 Agent 第二階段：依成效自動調整。
//   1. 子任務失敗／因錯誤暫停 → 自動帶著失敗原因重新規劃一次（autonomy=auto）
//   2. 每到報告週期（或董事長按「立即檢討」）→ AI 檢討各子任務 KPI 與花費，提出調整：
//      預算重分配、重新規劃、取消、新增子目標（必要時用既有工具組成公司專屬的自訂角色）
//   autonomy=auto 時在下列護欄內直接執行並通知；autonomy=propose 時存成待核准，由董事長決定。
// 護欄（程式強制，不靠 AI 自律）：總預算永不增加、只能移動未動用的預算、每次檢討移動不超過總預算 30%、
// 每次最多 4 項調整、子任務總數上限、每個子任務自動重試／重新規劃上限、自訂角色只能用既有工具。
import { randomBytes } from 'crypto'
import { chainText } from '@/lib/ai/proxy-fallback'
import { createAdminClient } from '@/lib/supabase/admin'
import { deductCredits } from '@/lib/skills/billing'
import { notifyHuman } from './notify'
import { extractJson } from './missions'
import { CUSTOM_ROLE_TOOL_REGISTRY } from './roles'
import {
  activeRoles, childMissions, loadDirective,
  type ChildMission, type DirectiveReview, type DirectiveRow, type ReviewAction,
} from './directives'

type Admin = ReturnType<typeof createAdminClient>

const MAX_ACTIONS_PER_REVIEW = 4
const MAX_REALLOCATION_RATIO = 0.3
const MAX_CHILD_MISSIONS = 8
const MAX_RETRIES_PER_MISSION = 2
const MAX_AUTO_RETRIES = 1 // 失敗後不經 AI 檢討、直接自動重試的次數
const MAX_CUSTOM_ROLE_TOOLS = 12
const TERMINAL = ['completed', 'cancelled', 'failed']

const now = () => new Date().toISOString()

/** 尚未分配到子任務的預算：總預算 − 未取消子任務的預算 − 已取消子任務實際動用 */
function unallocated(directive: DirectiveRow, missions: ChildMission[]): number {
  const allocated = missions.reduce((s, m) =>
    s + (m.status === 'cancelled' ? Number(m.budget_spent) || 0 : Number(m.budget_amount) || 0), 0)
  return Math.max(0, Number(directive.budget_amount) - allocated)
}

async function appendProgress(admin: Admin, m: ChildMission, note: string) {
  await admin.from('agent_missions')
    .update({ progress_log: [...(m.progress_log ?? []), { at: now(), note }].slice(-50) })
    .eq('id', m.id)
}

async function replanMission(admin: Admin, m: ChildMission, feedback: string) {
  if (m.run_id) await admin.from('agent_runs').update({ status: 'cancelled' }).eq('id', m.run_id)
  // 回到「規劃中、尚無計畫書」：由 processDirectives 依 plan_feedback 重新產出計畫書並啟動
  await admin.from('agent_missions')
    .update({ status: 'planning', plan: {}, plan_feedback: feedback.slice(0, 2000), run_id: null, last_error: null })
    .eq('id', m.id)
}

async function cancelMission(admin: Admin, m: ChildMission) {
  await admin.from('agent_missions').update({ status: 'cancelled' }).eq('id', m.id)
  await admin.from('agent_mission_expenses').update({ status: 'cancelled' }).eq('mission_id', m.id).eq('status', 'proposed')
  if (m.run_id) await admin.from('agent_runs').update({ status: 'cancelled' }).eq('id', m.run_id)
}

async function createCustomRole(
  admin: Admin, directive: DirectiveRow, spec: { name: string; description: string; tool_ids: string[] },
): Promise<string> {
  const toolIds = [...new Set(spec.tool_ids ?? [])].filter(id => CUSTOM_ROLE_TOOL_REGISTRY[id]).slice(0, MAX_CUSTOM_ROLE_TOOLS)
  if (!toolIds.length) throw new Error('自訂角色至少要選一個既有工具')
  const name = String(spec.name ?? '').trim().slice(0, 40)
  if (!name) throw new Error('自訂角色缺少名稱')
  const id = `custom-${randomBytes(4).toString('hex')}`
  const { error } = await admin.from('agent_roles').insert({
    id,
    label: name,
    description: `${String(spec.description ?? '').trim().slice(0, 1500)}（由總經理建立的自訂角色）`,
    category: 'custom',
    default_model_intent: 'analysis',
    status: 'active',
    sort: 900,
    owner_id: directive.owner_id,
    tool_ids: toolIds,
    created_by_directive: directive.id,
  })
  if (error) throw new Error(`建立自訂角色失敗：${error.message}`)
  return id
}

/** 在護欄內執行調整；每一項回報成功與否與原因 */
export async function applyReviewActions(
  directive: DirectiveRow, actions: ReviewAction[],
): Promise<{ type: string; ok: boolean; message: string }[]> {
  const admin = createAdminClient()
  const missions = await childMissions(admin, directive.id)
  const byId = new Map(missions.map(m => [m.id, m]))
  const roles = await activeRoles(admin, directive.owner_id)
  const roleIds = new Set(roles.map(r => r.id))
  const label = (id: string) => roles.find(r => r.id === id)?.label ?? id
  const results: { type: string; ok: boolean; message: string }[] = []
  const retries = { ...(directive.retries ?? {}) }
  let free = unallocated(directive, missions)
  let moved = 0
  let missionCount = missions.filter(m => m.status !== 'cancelled').length
  const fail = (type: string, message: string) => results.push({ type, ok: false, message })

  for (const a of actions.slice(0, MAX_ACTIONS_PER_REVIEW)) {
    try {
      if (a.type === 'reallocate') {
        const from = byId.get(a.from_mission_id)
        const to = byId.get(a.to_mission_id)
        const amount = Math.round((Number(a.amount) || 0) * 100) / 100
        if (!from || !to || from.id === to.id) { fail(a.type, '預算重分配：子任務不存在'); continue }
        if (TERMINAL.includes(from.status) && from.status !== 'failed') { fail(a.type, `預算重分配：${label(from.role_id)}已結束`); continue }
        if (TERMINAL.includes(to.status)) { fail(a.type, `預算重分配：${label(to.role_id)}已結束，不能再加預算`); continue }
        const spare = Number(from.budget_amount) - Number(from.budget_spent)
        if (!(amount > 0) || amount > spare) { fail(a.type, `預算重分配：${label(from.role_id)}未動用預算只剩 ${spare}`); continue }
        if (moved + amount > Number(directive.budget_amount) * MAX_REALLOCATION_RATIO) {
          fail(a.type, `預算重分配：單次檢討最多移動總預算的 ${MAX_REALLOCATION_RATIO * 100}%`); continue
        }
        from.budget_amount = Number(from.budget_amount) - amount
        to.budget_amount = Number(to.budget_amount) + amount
        await admin.from('agent_missions').update({ budget_amount: from.budget_amount }).eq('id', from.id)
        await admin.from('agent_missions').update({ budget_amount: to.budget_amount }).eq('id', to.id)
        await appendProgress(admin, from, `總經理調整：預算減少 ${amount}（移給${label(to.role_id)}）。原因：${a.reason}`)
        await appendProgress(admin, to, `總經理調整：預算增加 ${amount}（來自${label(from.role_id)}）。原因：${a.reason}`)
        moved += amount
        results.push({ type: a.type, ok: true, message: `預算 ${amount} ${directive.budget_currency}：${label(from.role_id)} → ${label(to.role_id)}` })
      } else if (a.type === 'replan') {
        const m = byId.get(a.mission_id)
        if (!m || ['completed', 'cancelled'].includes(m.status)) { fail(a.type, '重新規劃：子任務不存在或已結束'); continue }
        if ((retries[m.id] ?? 0) >= MAX_RETRIES_PER_MISSION) { fail(a.type, `重新規劃：${label(m.role_id)}已重新規劃 ${MAX_RETRIES_PER_MISSION} 次，請董事長決定`); continue }
        await replanMission(admin, m, `總經理檢討後要求調整做法：${a.feedback}`)
        retries[m.id] = (retries[m.id] ?? 0) + 1
        results.push({ type: a.type, ok: true, message: `${label(m.role_id)}重新規劃：${a.feedback.slice(0, 120)}` })
      } else if (a.type === 'cancel') {
        const m = byId.get(a.mission_id)
        if (!m || ['completed', 'cancelled'].includes(m.status)) { fail(a.type, '取消：子任務不存在或已結束'); continue }
        await cancelMission(admin, m)
        free += Math.max(0, Number(m.budget_amount) - Number(m.budget_spent))
        missionCount--
        m.status = 'cancelled'
        results.push({ type: a.type, ok: true, message: `取消${label(m.role_id)}：${a.reason.slice(0, 120)}` })
      } else if (a.type === 'new_objective') {
        const budget = Math.max(0, Math.round((Number(a.budget_amount) || 0) * 100) / 100)
        if (missionCount >= MAX_CHILD_MISSIONS) { fail(a.type, `新增子目標：子任務已達上限 ${MAX_CHILD_MISSIONS} 個`); continue }
        if (budget > free) { fail(a.type, `新增子目標：未分配預算只剩 ${free}`); continue }
        const objective = String(a.objective ?? '').trim()
        if (!objective) { fail(a.type, '新增子目標：缺少任務說明'); continue }
        let roleId = String(a.role_id ?? '')
        if (!roleIds.has(roleId)) {
          if (!a.new_role) { fail(a.type, `新增子目標：角色 ${roleId || '（未指定）'} 不存在`); continue }
          roleId = await createCustomRole(admin, directive, a.new_role)
          roleIds.add(roleId)
          roles.push({ id: roleId, label: a.new_role.name, description: a.new_role.description })
        }
        await admin.from('user_agent_roles').upsert(
          { user_id: directive.user_id, role_id: roleId, enabled: true, enabled_by: directive.user_id },
          { onConflict: 'user_id,role_id' },
        )
        const deadline = /^\d{4}-\d{2}-\d{2}$/.test(String(a.deadline ?? '')) ? String(a.deadline) : directive.deadline
        const kpis = (a.kpis ?? []).map(k => `${k.name} ${k.target}${k.unit}`).join('、')
        const { error } = await admin.from('agent_missions').insert({
          user_id: directive.user_id,
          owner_id: directive.owner_id,
          role_id: roleId,
          directive_id: directive.id,
          objective: `${objective}\n\n（總經理檢討後新增：董事會指示「${directive.directive}」的子目標${kpis ? `；KPI：${kpis}` : ''}）`,
          budget_amount: budget,
          budget_currency: directive.budget_currency,
          deadline,
          status: 'planning',
        })
        if (error) { fail(a.type, `新增子目標失敗：${error.message}`); continue }
        free -= budget
        missionCount++
        results.push({
          type: a.type, ok: true,
          message: `新增子目標給${label(roleId)}${a.new_role ? '（新建自訂角色）' : ''}，預算 ${budget} ${directive.budget_currency}：${objective.slice(0, 100)}`,
        })
      } else {
        fail(String((a as { type?: string }).type ?? 'unknown'), '不支援的調整類型')
      }
    } catch (e) {
      fail(a.type, e instanceof Error ? e.message : String(e))
    }
  }
  await admin.from('agent_directives').update({ retries }).eq('id', directive.id)
  return results
}

/** AI 檢討：依子任務實際資料提出調整（不執行） */
async function proposeAdjustments(directive: DirectiveRow): Promise<{ assessment: string; actions: ReviewAction[] }> {
  const admin = createAdminClient()
  const [missions, roles] = await Promise.all([childMissions(admin, directive.id), activeRoles(admin, directive.owner_id)])
  const label = (id: string) => roles.find(r => r.id === id)?.label ?? id
  const today = new Date().toISOString().slice(0, 10)
  const missionData = missions.map(m => ({
    mission_id: m.id,
    role: `${m.role_id}（${label(m.role_id)}）`,
    objective: m.objective.split('\n')[0].slice(0, 300),
    status: m.status,
    budget_amount: Number(m.budget_amount) || 0,
    budget_spent: Number(m.budget_spent) || 0,
    deadline: m.deadline,
    kpis: (m.kpis ?? []).map(k => ({ name: k.name, target: k.target, current: k.current ?? null, unit: k.unit, source: k.source ?? null })),
    recent_progress: (m.progress_log ?? []).slice(-3).map(p => `${p.at.slice(0, 10)} ${p.note.slice(0, 300)}`),
    last_error: m.last_error,
    auto_retries: directive.retries?.[m.id] ?? 0,
  }))
  const tools = Object.values(CUSTOM_ROLE_TOOL_REGISTRY).map(t => `- ${t.id}：${t.description.slice(0, 120)}`).join('\n')

  const system =
    '你是公司的總經理（AI），正在檢討董事會指示的執行成效，決定要不要調整。\n' +
    '原則：\n' +
    '1. 只依提供的資料判斷；KPI 沒有數據或執行時間太短時，不要為了調整而調整，actions 給空陣列。\n' +
    '2. 可用的調整：reallocate（把某子任務未動用的預算移給成效較好或更需要的子任務）、replan（指出做法問題，要求子任務改變做法重新規劃）、' +
    'cancel（明顯無效或已無必要的子任務）、new_objective（新增子目標；優先用既有角色，都不適合時才在 new_role 用下列既有工具組成新角色）。\n' +
    `3. 限制：總預算不能增加；只能移動未動用預算；單次移動合計不超過總預算 ${MAX_REALLOCATION_RATIO * 100}%；最多 ${MAX_ACTIONS_PER_REVIEW} 項；` +
    `子任務最多 ${MAX_CHILD_MISSIONS} 個；同一子任務重新規劃最多 ${MAX_RETRIES_PER_MISSION} 次（auto_retries 已用次數）。\n` +
    '4. 每項調整的 reason 要引用具體數據（KPI 現況、花費、錯誤訊息），不可編造。\n' +
    '5. 只輸出 JSON，不要 markdown 圍欄；字串內不可出現未跳脫的雙引號（改用「」）。'

  const shape = `{
  "assessment": "三到五句：整體進度、哪些有效、哪些沒效、為什麼",
  "actions": [
    { "type": "reallocate", "from_mission_id": "...", "to_mission_id": "...", "amount": 0, "reason": "..." },
    { "type": "replan", "mission_id": "...", "feedback": "要改成什麼做法", "reason": "..." },
    { "type": "cancel", "mission_id": "...", "reason": "..." },
    { "type": "new_objective", "role_id": "既有角色 id（或留空並填 new_role）", "new_role": { "name": "角色名稱", "description": "職責與工作方式", "tool_ids": ["既有工具 id"] },
      "objective": "交給該角色的完整任務說明", "budget_amount": 0, "deadline": "YYYY-MM-DD", "kpis": [ { "name": "", "target": 0, "unit": "" } ], "reason": "..." }
  ]
}`
  const user =
    `今天：${today}\n董事會指示：${directive.directive}\n總預算：${directive.budget_amount} ${directive.budget_currency}；` +
    `未分配：${unallocated(directive, missions)}\n總期限：${directive.deadline ?? '未指定'}\n` +
    `原計畫摘要：${String(directive.plan.summary ?? '').slice(0, 800)}\n\n` +
    `子任務現況：\n${JSON.stringify(missionData).slice(0, 12000)}\n\n` +
    `可派工的角色：\n${roles.map(r => `- ${r.id}｜${r.label}`).join('\n')}\n\n` +
    `組成新角色可用的既有工具：\n${tools}\n\n請依下列 JSON 結構輸出：\n${shape}`

  const res = await chainText('premium', {
    system, maxOutputTokens: 4000, messages: [{ role: 'user', content: user }],
  }, { feature: 'missions', timeoutMs: 150000, freeOnly: true })
  if (res.costUsd > 0) await deductCredits(directive.user_id, res.costUsd, `agent-directive-review:${directive.id}`)
  const out = extractJson(res.text)
  const actions = (Array.isArray(out.actions) ? out.actions : [])
    .filter((a: unknown): a is ReviewAction => !!a && typeof a === 'object' && ['reallocate', 'replan', 'cancel', 'new_objective'].includes(String((a as { type?: unknown }).type)))
    .slice(0, MAX_ACTIONS_PER_REVIEW)
  return { assessment: String(out.assessment ?? '').slice(0, 2000), actions }
}

async function recordReview(admin: Admin, directive: DirectiveRow, review: DirectiveReview, pending: DirectiveRow['pending_review']) {
  await admin.from('agent_directives').update({
    reviews: [...(directive.reviews ?? []), review].slice(-30),
    pending_review: pending,
  }).eq('id', directive.id)
  directive.reviews = [...(directive.reviews ?? []), review]
  directive.pending_review = pending
}

function describeActions(actions: ReviewAction[]): string {
  return actions.map(a => `・${a.type === 'reallocate' ? `預算重分配 ${a.amount}` : a.type === 'replan' ? '重新規劃' : a.type === 'cancel' ? '取消子任務' : '新增子目標'}：${a.reason}`).join('\n')
}

/** 執行一次檢討：auto 直接執行，propose 存成待核准 */
export async function runDirectiveReview(directive: DirectiveRow): Promise<DirectiveReview> {
  const admin = createAdminClient()
  try {
    const { assessment, actions } = await proposeAdjustments(directive)
    if (!actions.length) {
      const review: DirectiveReview = { at: now(), assessment, actions, status: 'applied', results: [] }
      await recordReview(admin, directive, review, null)
      return review
    }
    if (directive.autonomy === 'propose') {
      const review: DirectiveReview = { at: now(), assessment, actions, status: 'proposed' }
      await recordReview(admin, directive, review, { at: review.at, assessment, actions })
      await notifyHuman({
        userId: directive.user_id, severity: 'info', title: '總經理：建議調整，待你核准',
        body: `${assessment}\n\n${describeActions(actions)}\n\n請到 Agent 頁「總經理」核准或駁回。`,
      }).catch(() => {})
      return review
    }
    const results = await applyReviewActions(directive, actions)
    const review: DirectiveReview = { at: now(), assessment, actions, status: 'applied', results }
    await recordReview(admin, directive, review, null)
    await notifyHuman({
      userId: directive.user_id, severity: 'info', title: '總經理：已依成效自動調整',
      body: `${assessment}\n\n${results.map(r => `・${r.ok ? '✅' : '⚠️'} ${r.message}`).join('\n')}\n\n不同意可到 Agent 頁「總經理」把自主調整改成「先問我」。`,
    }).catch(() => {})
    return review
  } catch (e) {
    const review: DirectiveReview = { at: now(), assessment: '', actions: [], status: 'error', error: e instanceof Error ? e.message : String(e) }
    await recordReview(admin, directive, review, directive.pending_review ?? null)
    return review
  }
}

/** 董事長核准／駁回待核准的調整 */
export async function resolvePendingReview(directive: DirectiveRow, approve: boolean): Promise<DirectiveReview> {
  const pending = directive.pending_review
  if (!pending) throw new Error('沒有待核准的調整')
  const admin = createAdminClient()
  const results = approve ? await applyReviewActions(directive, pending.actions) : []
  const review: DirectiveReview = {
    at: now(), assessment: pending.assessment, actions: pending.actions, status: approve ? 'applied' : 'dismissed', results,
  }
  await recordReview(admin, directive, review, null)
  return review
}

// ─── cron：自動重試與定期檢討（在 processDirectives 之前執行，報告會帶到最新的檢討） ──────────────
export async function processDirectiveAutonomy(): Promise<{ retried: number; reviewed: number }> {
  const admin = createAdminClient()
  const stats = { retried: 0, reviewed: 0 }
  const { data } = await admin.from('agent_directives').select('id').eq('status', 'executing')
  let reviewedThisRun = false

  for (const { id } of data ?? []) {
    const directive = await loadDirective(admin, id as string)
    if (!directive) continue

    // 1. 子任務失敗或因錯誤暫停：帶著失敗原因自動重新規劃一次（之後再失敗才交給董事長）
    if (directive.autonomy === 'auto') {
      const missions = await childMissions(admin, directive.id)
      const retries = { ...(directive.retries ?? {}) }
      const retried: string[] = []
      for (const m of missions) {
        const broken = m.status === 'failed' || (m.status === 'paused' && !!m.last_error)
        if (!broken || (retries[m.id] ?? 0) >= MAX_AUTO_RETRIES) continue
        await replanMission(admin, m, `上一次執行失敗（${(m.last_error ?? '原因不明').slice(0, 500)}），請換一個可行的做法重新規劃，避開同樣的問題。`)
        retries[m.id] = (retries[m.id] ?? 0) + 1
        retried.push(`・${m.objective.split('\n')[0].slice(0, 60)}：${(m.last_error ?? '').slice(0, 120)}`)
      }
      if (retried.length) {
        await admin.from('agent_directives').update({ retries }).eq('id', directive.id)
        directive.retries = retries
        await notifyHuman({
          userId: directive.user_id, severity: 'info', title: '總經理：已自動重新規劃失敗的子任務',
          body: `${retried.join('\n')}\n\n若再次失敗會通知你處理。`,
        }).catch(() => {})
        stats.retried += retried.length
      }
    }

    // 2. 報告週期到了：先檢討（每次 cron 最多一份，AI 檢討需 1–2 分鐘），報告由 processDirectives 接著寄出
    const due = directive.next_report_at && Date.parse(directive.next_report_at) <= Date.now()
    const reviewedForThisCycle = (directive.reviews ?? []).some(r => directive.next_report_at && r.at >= directive.next_report_at)
    if (!reviewedThisRun && due && !reviewedForThisCycle && !directive.pending_review) {
      await runDirectiveReview(directive)
      reviewedThisRun = true
      stats.reviewed++
    }
  }
  return stats
}
