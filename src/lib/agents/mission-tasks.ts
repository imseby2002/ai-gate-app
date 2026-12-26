// 目標任務「依計畫書逐項執行」：每一輪只做下一個「未完成、已到開始日期」的工作項目，
// 做完由 Agent 呼叫 complete_task 標記；做過的動作（工具＋結果摘要）即時記在 agent_missions.task_progress，
// 逾時重試時看得到已完成的部分，不重做；沒有到期項目時不跑模型，直接排到下一個項目的開始日期。
import { createAdminClient } from '@/lib/supabase/admin'

type Admin = ReturnType<typeof createAdminClient>

export interface PlanTask {
  id: string
  title: string
  channel?: string
  tool?: string
  executor?: string
  resource?: string
  phase: string
  start_date: string | null
  end_date: string | null
}

export interface TaskAction { tool: string; at: string; summary: string }
export interface TaskState { status?: 'done' | 'skipped'; result?: string; at?: string; actions?: TaskAction[] }
export type TaskProgress = Record<string, TaskState>

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const MAX_ACTIONS_PER_TASK = 20

/** 台北日期 YYYY-MM-DD */
export function taipeiToday(): string {
  return new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)
}

/** 把計畫書的 phases[].tasks[] 攤平成依序的工作項目（缺 id 時補 P{階段}-T{序號}） */
export function planTasks(plan: Record<string, unknown> | null | undefined): PlanTask[] {
  const phases = Array.isArray(plan?.phases) ? plan.phases as Record<string, unknown>[] : []
  return phases.flatMap((p, i) => {
    const tasks = Array.isArray(p.tasks) ? p.tasks as Record<string, unknown>[] : []
    const start = DATE_RE.test(String(p.start_date ?? '')) ? String(p.start_date) : null
    const end = DATE_RE.test(String(p.end_date ?? '')) ? String(p.end_date) : null
    return tasks.map((t, j) => ({
      id: String(t.id ?? `P${i + 1}-T${j + 1}`),
      title: String(t.title ?? ''),
      channel: t.channel ? String(t.channel) : undefined,
      tool: t.tool ? String(t.tool) : undefined,
      executor: t.executor ? String(t.executor) : undefined,
      resource: t.resource ? String(t.resource) : undefined,
      phase: String(p.name ?? `階段 ${i + 1}`),
      start_date: start,
      end_date: end,
    }))
  })
}

const finished = (s?: TaskState) => s?.status === 'done' || s?.status === 'skipped'

/** 本輪要做的項目：依序第一個未完成、且階段開始日已到（或沒寫日期）的項目 */
export function currentTask(tasks: PlanTask[], progress: TaskProgress, today: string): PlanTask | null {
  return tasks.find(t => !finished(progress[t.id]) && (!t.start_date || t.start_date <= today)) ?? null
}

export function pendingTasks(tasks: PlanTask[], progress: TaskProgress): PlanTask[] {
  return tasks.filter(t => !finished(progress[t.id]))
}

/** 下一個尚未到期項目的開始日期 */
export function nextDueDate(tasks: PlanTask[], progress: TaskProgress, today: string): string | null {
  const dates = pendingTasks(tasks, progress).map(t => t.start_date).filter((d): d is string => !!d && d > today).sort()
  return dates[0] ?? null
}

/** 給模型看的精簡計畫：每個項目一行，標示狀態（取代整份計畫書 JSON） */
export function compactPlan(plan: Record<string, unknown>, tasks: PlanTask[], progress: TaskProgress): string {
  const head = [plan.title && `計畫：${String(plan.title)}`, plan.summary && `摘要：${String(plan.summary).slice(0, 400)}`]
    .filter(Boolean).join('\n')
  const lines = tasks.map(t => {
    const s = progress[t.id]
    const mark = s?.status === 'done' ? '✅完成' : s?.status === 'skipped' ? '⏭略過' : (s?.actions?.length ? '🔄進行中' : '⬜未開始')
    return `${t.id} [${mark}] ${t.title}（${t.phase}${t.start_date ? ` ${t.start_date}~${t.end_date ?? ''}` : ''}${t.executor ? `，${t.executor}` : ''}${t.tool ? `，建議工具 ${t.tool}` : ''}）` +
      (s?.result ? `\n   結果：${s.result.slice(0, 200)}` : '')
  })
  return `${head}\n工作項目：\n${lines.join('\n')}`
}

// ─── task_progress 讀寫：同一程序內共用一份，避免同一輪平行的工具呼叫互相覆蓋 ─────────────
const cache = new Map<string, TaskProgress>()

export async function loadTaskProgress(admin: Admin, missionId: string): Promise<TaskProgress> {
  const { data } = await admin.from('agent_missions').select('task_progress').eq('id', missionId).maybeSingle()
  const progress = ((data?.task_progress ?? {}) as TaskProgress)
  cache.set(missionId, progress)
  return progress
}

export async function updateTaskProgress(admin: Admin, missionId: string, mutate: (p: TaskProgress) => void): Promise<TaskProgress> {
  const progress = cache.get(missionId) ?? await loadTaskProgress(admin, missionId)
  mutate(progress)
  await admin.from('agent_missions').update({ task_progress: progress }).eq('id', missionId)
  return progress
}

export async function recordTaskAction(admin: Admin, missionId: string, taskId: string, tool: string, output: unknown): Promise<void> {
  await updateTaskProgress(admin, missionId, p => {
    const s = (p[taskId] ??= {})
    s.actions = [...(s.actions ?? []), { tool, at: new Date().toISOString(), summary: (JSON.stringify(output) ?? '').slice(0, 300) }]
      .slice(-MAX_ACTIONS_PER_TASK)
  })
}
