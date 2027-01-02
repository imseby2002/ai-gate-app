// 可續跑的 Agent tick 引擎。
// Vercel serverless 沒有長駐 process，因此一次「思考」被拆成有步數上限的一個 tick，
// 由 cron（/api/cron/agent-tick）或核准回覆（resumeRunAfterApproval）觸發續跑。
import { tool, jsonSchema } from 'ai'
import { generateTextByChain, costForUsedModel, FreeChannelUnavailableError } from '@/lib/ai/proxy-fallback'
import { createAdminClient } from '@/lib/supabase/admin'
import { createAgentContext } from './runtime'
import { CORE_AGENT_TOOLS } from './tools'
import { getToolsForRole } from './roles'
import { getBalance } from '@/lib/skills/billing'
import { MISSION_CORE_TOOLS } from './tools/mission'
import {
  compactPlan, currentTask, loadTaskProgress, nextDueDate, pendingTasks, planTasks, recordTaskAction, taipeiToday, type PlanTask,
} from './mission-tasks'
import { MISSION_MAX_TICKS, buildMissionPrompt, loadMission, syncMissionExpenses, type MissionRow } from './missions'
import type { AgentToolDef } from './types'

const MAX_STEPS_PER_TICK = 4
export const TICK_MODEL_TIMEOUT_MS = 230_000
const FREE_CHANNEL_RETRY_MINUTES = 10
// 省錢：CLIProxy 不可用時可改用便宜付費模型，但每個任務 24 小時內付費模型最多花這麼多（USD），超過就暫停
const AGENT_DAILY_PAID_LIMIT_USD = 0.5
// 省錢：輪與輪之間的間隔與每日輪數上限（模型沒自己排 schedule_next_check 時套用）
const DEFAULT_TICK_GAP_MINUTES = 60
const MEDIA_WAIT_TICK_GAP_MINUTES = 5
const IDLE_TICK_GAP_HOURS = 6
const DAILY_TICK_LIMIT = 12
const TASK_DONE_TICK_GAP_MINUTES = 2
const DEFAULT_KPI_CHECK_DAYS = 3
// 工作項目紀錄不記這些（標記、回報、排程本身不是項目的實際動作）
const TASK_META_TOOL_IDS = new Set(['complete_task', 'skip_task', 'report_mission_progress', 'schedule_next_check', 'write_memory', 'finish_run'])
// 只讀資料、不產生實際進展的工具：一輪只呼叫這些就視為空轉
const READ_ONLY_TOOL_IDS = new Set([
  'get_company_context', 'read_role_memory', 'list_marketing_resources', 'get_marketing_snapshot',
  'get_ga4_metrics', 'get_member_counts', 'meta_ads_insights', 'find_platform_features', 'list_custom_tools',
])
// 省錢：唯讀工具短時間內不重讀、工具結果過長時截斷後再給模型
const CACHEABLE_READ_TOOLS = new Set(['get_company_context', 'read_role_memory', 'list_marketing_resources'])
const READ_CACHE_HOURS = 6
const READ_CACHE_SUMMARY_CHARS = 1500
const TOOL_OUTPUT_MAX_CHARS = 8000
const MAX_ATTEMPTS = 3
// 連續錯誤有 MAX_ATTEMPTS 擋著，但一個不出錯、只是一直不呼叫 finish_run／不觸發
// 核准的 run 不會被那個機制擋下，會被 cron 每分鐘一直撿起來無限期執行，唯一煞車
// 是點數歸零。這裡加一個總 tick 次數上限，不論成功或失敗都算，超過就暫停通知真人。
const MAX_TOTAL_TICKS = 50
// 模型走免費優先鏈（CLIProxy → FreeLLM → Claude Haiku 5.5 → Sonnet 5.5），見 proxy-fallback.ts 的 tools 鏈
// 執行紀錄只帶最近的部分進 prompt，避免每輪輸入 token 隨任務越跑越長
const PRIOR_LOG_MAX_CHARS = 12000
const PRIOR_LOG_MAX_ENTRIES = 15
// 這兩個工具本身就是「請求核准/結束」的機制，不需要再被硬性核准關卡包一層
const SELF_SUSPENDING_TOOL_IDS = new Set(['request_human_approval', 'finish_run', 'request_external_purchase', 'schedule_next_check'])

export interface AgentRunRow {
  id: string
  user_id: string
  role_id: string
  goal: string
  input: Record<string, unknown>
  state: { log?: string[]; pendingToolCalls?: { toolId: string; input: unknown; approvalId: string }[]; waitingMedia?: boolean }
  attempt_count: number
  tick_count: number
  trigger_type: string
  mission_id?: string | null
}

async function loadRole(admin: ReturnType<typeof createAdminClient>, roleId: string) {
  const { data } = await admin.from('agent_roles').select('label, description, default_model_intent, tool_ids').eq('id', roleId).maybeSingle()
  return data ?? { label: roleId, description: '', default_model_intent: 'analysis', tool_ids: [] as string[] }
}

async function unlock(admin: ReturnType<typeof createAdminClient>, runId: string, patch: Record<string, unknown>) {
  await admin.from('agent_runs').update({ ...patch, locked_at: null, locked_by: null }).eq('id', runId)
}

/** 本任務 24 小時內模型回合的紀錄：付費金額與輪數（依步驟紀錄的 plan） */
async function recentTickStats(admin: ReturnType<typeof createAdminClient>, runId: string): Promise<{ paidUsd: number; ticks: number; oldest: number | null }> {
  const { data } = await admin.from('agent_run_steps')
    .select('credits_spent, created_at')
    .eq('run_id', runId).eq('phase', 'plan')
    .gte('created_at', new Date(Date.now() - 24 * 3600_000).toISOString())
    .order('created_at', { ascending: true })
  const rows = data ?? []
  return {
    paidUsd: rows.reduce((s, r) => s + (Number(r.credits_spent) || 0), 0),
    ticks: rows.length,
    oldest: rows.length ? Date.parse(String(rows[0].created_at)) : null,
  }
}

/** 下一輪時間：等影片 5 分鐘、空轉 6 小時、其餘 1 小時；每日輪數達上限則延到最早一輪滿 24 小時後 */
async function nextTickAt(
  admin: ReturnType<typeof createAdminClient>, runId: string, toolNames: string[], taskFinished = false,
): Promise<string> {
  const waitingMedia = toolNames.some(t => t === 'generate_marketing_video' || t === 'check_marketing_video')
  const idle = !toolNames.some(t => !READ_ONLY_TOOL_IDS.has(t))
  // 工作項目剛完成 → 很快接著做下一項；等影片 5 分鐘；空轉 6 小時；其餘 1 小時
  let at = Date.now() + (taskFinished
    ? TASK_DONE_TICK_GAP_MINUTES * 60_000
    : waitingMedia
      ? MEDIA_WAIT_TICK_GAP_MINUTES * 60_000
      : idle ? IDLE_TICK_GAP_HOURS * 3600_000 : DEFAULT_TICK_GAP_MINUTES * 60_000)
  const { ticks, oldest } = await recentTickStats(admin, runId)
  if (ticks >= DAILY_TICK_LIMIT && oldest) at = Math.max(at, oldest + 24 * 3600_000)
  return new Date(at).toISOString()
}

// 改為 waiting_approval 之後再確認一次：真人可能在本輪 tick 結束前就已按下核准（例如 Telegram 秒回），
// 當時 resumeRunAfterApproval 只會喚醒 waiting_approval 狀態的 run 而撲空；此時已無待回覆事項就直接續跑
async function waitForApproval(admin: ReturnType<typeof createAdminClient>, runId: string, patch: Record<string, unknown>) {
  await unlock(admin, runId, { ...patch, status: 'waiting_approval' })
  const { count } = await admin
    .from('agent_approvals')
    .select('id', { count: 'exact', head: true })
    .eq('run_id', runId)
    .in('status', ['pending', 'awaiting_feedback'])
  if (count === 0) {
    await admin
      .from('agent_runs')
      .update({ status: 'running', trigger_type: 'followup_approval', next_tick_at: new Date().toISOString() })
      .eq('id', runId)
      .eq('status', 'waiting_approval')
  }
}

// run 被暫停/失敗時，同步把綁定的目標任務標為暫停，前台才看得到原因
async function pauseMission(admin: ReturnType<typeof createAdminClient>, missionId: string | null | undefined, reason: string) {
  if (!missionId) return
  await admin.from('agent_missions').update({ status: 'paused', last_error: reason }).eq('id', missionId).eq('status', 'executing')
}

// 硬性核准關卡：查此角色每個工具是否需要核准（agent_role_tools 覆蓋值優先，否則用 agent_tools 的全站預設）。
// 目前 Phase 1 種子的工具（web_search / collect_market_data / draft_marketing_copy 等）皆為草稿/唯讀動作，
// default_requires_approval 全為 false；Phase 2 起若新增「真的會送出」的工具（寄信、下單），
// 只要在 agent_tools 種入 default_requires_approval = true，這裡就會自動幫它掛上核准關卡，
// 不必依賴模型自己記得呼叫 request_human_approval。
async function loadApprovalRequirements(
  admin: ReturnType<typeof createAdminClient>,
  roleId: string,
  toolIds: string[],
): Promise<Map<string, boolean>> {
  const [{ data: toolDefaults }, { data: overrides }] = await Promise.all([
    admin.from('agent_tools').select('id, default_requires_approval').in('id', toolIds),
    admin.from('agent_role_tools').select('tool_id, requires_approval_override').eq('role_id', roleId).in('tool_id', toolIds),
  ])
  const map = new Map<string, boolean>()
  for (const t of toolDefaults ?? []) map.set(t.id, !!t.default_requires_approval)
  for (const o of overrides ?? []) {
    if (o.requires_approval_override !== null) map.set(o.tool_id, !!o.requires_approval_override)
  }
  return map
}

export async function tickRun(run: AgentRunRow, opts: { timeoutMs?: number } = {}): Promise<void> {
  const admin = createAdminClient()

  // 總 tick 次數上限：在花任何 LLM 成本之前就先擋，避免一直不收斂的 run 無限期跑下去
  const tickCount = (run.tick_count ?? 0) + 1
  // 目標任務（1–3 個月的長期執行）可帶較高的 tick 上限，但仍有硬上限
  const maxTicks = Math.min(Number((run.input as { maxTicks?: number })?.maxTicks) || MAX_TOTAL_TICKS, MISSION_MAX_TICKS)
  if (tickCount > maxTicks) {
    const ctx = createAgentContext(run.user_id, run.role_id, run.id)
    await ctx.notifyHuman({
      title: '⚠️ Agent 執行已達上限',
      body: `角色「${run.role_id}」已執行 ${maxTicks} 輪仍未完成，為避免無限消耗點數已自動暫停，請至 agent.im-tourist.com 檢查執行紀錄後手動繼續或結束。`,
      severity: 'warning',
    })
    await unlock(admin, run.id, { status: 'paused', last_error: 'MAX_TICKS_EXCEEDED', tick_count: tickCount })
    await pauseMission(admin, run.mission_id, 'MAX_TICKS_EXCEEDED')
    return
  }
  await admin.from('agent_runs').update({ tick_count: tickCount }).eq('id', run.id)

  // 餘額預檢：不足直接暫停，避免執行到一半才發現扣不了款
  const balance = await getBalance(run.user_id)
  if (balance <= 0) {
    const ctx = createAgentContext(run.user_id, run.role_id, run.id)
    await ctx.notifyHuman({
      title: '⚠️ Agent 執行暫停',
      body: `角色「${run.role_id}」因點數餘額不足而暫停，請儲值後至 agent.im-tourist.com 重新啟動。`,
      severity: 'warning',
    })
    await unlock(admin, run.id, { status: 'failed', last_error: 'INSUFFICIENT_CREDITS' })
    await pauseMission(admin, run.mission_id, 'INSUFFICIENT_CREDITS')
    return
  }

  // 目標任務：真人已暫停/取消 mission 時，不再花任何 LLM 成本
  let mission: MissionRow | null = null
  if (run.mission_id) {
    await syncMissionExpenses(admin, run.mission_id)
    mission = await loadMission(admin, run.mission_id)
    if (!mission || mission.status !== 'executing') {
      const stopped = mission?.status === 'cancelled' || !mission ? 'cancelled' : 'paused'
      await unlock(admin, run.id, { status: stopped })
      return
    }
  }

  const ctx = createAgentContext(run.user_id, run.role_id, run.id)
  const role = await loadRole(admin, run.role_id)
  const roleTools: Record<string, AgentToolDef> = {
    ...CORE_AGENT_TOOLS,
    ...getToolsForRole(run.role_id, (role.tool_ids as string[] | null) ?? []),
    ...(mission ? MISSION_CORE_TOOLS : {}),
  }
  const approvalRequirements = await loadApprovalRequirements(admin, run.role_id, Object.keys(roleTools))

  let log = run.state?.log ?? []
  let pendingToolCalls = run.state?.pendingToolCalls ?? []

  let paidCapReached = false
  try {
    // ── 若上一輪是等待核准，本輪先把真人的回覆結果寫進紀錄，再繼續規劃 ──
    // 涵蓋兩種情況：(1) 模型自己呼叫 request_human_approval 純徵詢意見、
    // (2) 某個受硬性核准關卡管制的工具被擋下，核准後這裡才真正執行它。
    // 同一輪若有多個工具同時被擋下，各自用 approvalId 精準比對自己的核准結果，
    // 而不是抓「最新一筆已回覆」——否則先核准的那筆會被後核准的蓋掉、永遠不會真的執行。
    if (run.trigger_type === 'followup_approval') {
      if (pendingToolCalls.length) {
        const { data: approvals } = await admin
          .from('agent_approvals')
          .select('id, status, feedback')
          .in('id', pendingToolCalls.map(p => p.approvalId))
        const approvalById = new Map((approvals ?? []).map(a => [a.id, a]))

        const stillPending: typeof pendingToolCalls = []
        for (const call of pendingToolCalls) {
          const approval = approvalById.get(call.approvalId)
          if (!approval || approval.status === 'pending' || approval.status === 'awaiting_feedback') {
            stillPending.push(call) // 這筆還沒回覆，留到下一輪繼續等
            continue
          }
          const gatedDef = roleTools[call.toolId]
          if (approval.status === 'approved' && gatedDef) {
            let output: unknown
            try {
              output = await gatedDef.execute(call.input as Record<string, unknown>, ctx)
            } catch (e) {
              output = { error: e instanceof Error ? e.message : String(e) }
            }
            await ctx.logStep({ phase: 'tool_result', toolId: call.toolId, toolInput: call.input, toolOutput: output })
            log = [...log, `✅ 真人已核准並執行：${call.toolId}（輸入：${JSON.stringify(call.input)}）\n結果：${JSON.stringify(output)}`]
          } else if (approval.status === 'rejected') {
            log = [...log, `❌ 真人拒絕執行：${call.toolId}${approval.feedback ? `（意見：${approval.feedback}）` : ''}`]
          } else {
            log = [...log, `✏️ 真人回覆意見：${approval.feedback ?? '（無文字意見）'}，請依此調整後續做法（原欲執行：${call.toolId}）`]
          }
        }

        // 還有工具的核准尚未回覆：先把已處理的部分寫回紀錄，繼續等，不急著花錢規劃下一步
        if (stillPending.length) {
          await waitForApproval(admin, run.id, {
            state: { log, pendingToolCalls: stillPending },
          })
          return
        }
        pendingToolCalls = []
      } else {
        // 模型自己呼叫 request_human_approval 徵詢意見的情況：把結果原樣寫進紀錄供模型參考
        const { data: approval } = await admin
          .from('agent_approvals')
          .select('status, feedback')
          .eq('run_id', run.id)
          .not('responded_at', 'is', null)
          .order('responded_at', { ascending: false, nullsFirst: false })
          .limit(1)
          .maybeSingle()
        if (approval) {
          const outcomeLabel = approval.status === 'approved' ? '✅ 已核准' : approval.status === 'rejected' ? '❌ 已拒絕' : '✏️ 已回覆意見'
          log = [...log, `真人回覆：${outcomeLabel}${approval.feedback ? `：${approval.feedback}` : ''}`]
        }
      }
    }

    // ── 目標任務：依計畫書逐項執行（每輪只做下一個到期項目；沒有到期項目時不跑模型）──
    let taskGoal = ''
    let planText: string | undefined
    let tickTask: PlanTask | null = null
    let lightTick = !!run.state?.waitingMedia
    if (mission) {
      const tasks = planTasks(mission.plan)
      if (tasks.length) {
        const progress = await loadTaskProgress(admin, mission.id)
        const today = taipeiToday()
        tickTask = currentTask(tasks, progress, today)
        planText = compactPlan(mission.plan, tasks, progress)
        if (tickTask) {
          const done = progress[tickTask.id]?.actions ?? []
          taskGoal =
            `【本輪目標】工作項目 ${tickTask.id}：${tickTask.title}（${tickTask.phase}` +
            `${tickTask.channel ? `，管道 ${tickTask.channel}` : ''}${tickTask.tool ? `，建議工具 ${tickTask.tool}` : ''}` +
            `${tickTask.executor === 'human' ? '，需真人執行' : ''}）。只做這一項，做完呼叫 complete_task。` +
            (done.length ? `\n本項已做過的動作（不要重做，接著做）：\n${done.map(a => `- ${a.at.slice(0, 16)} ${a.tool}：${a.summary}`).join('\n')}` : '')
        } else if (!pendingTasks(tasks, progress).length) {
          taskGoal = '【本輪目標】所有工作項目都已完成：用 report_mission_progress 更新 KPI 實際值、write_memory 記下經驗，再呼叫 finish_run 附成果報告。'
        } else {
          // 沒有到期項目：只在 KPI 回報週期到時跑一次輕量回報，其餘時間直接排到下一個項目的開始日（台北 09:00）
          const cadenceMs = Math.max(1, Number((mission.plan as { check_cadence_days?: number }).check_cadence_days) || DEFAULT_KPI_CHECK_DAYS) * 86400_000
          const lastReport = Date.parse(String((mission.progress_log ?? []).slice(-1)[0]?.at ?? '')) || 0
          if (Date.now() < lastReport + cadenceMs) {
            const due = nextDueDate(tasks, progress, today)
            const dueAt = due ? Date.parse(`${due}T01:00:00Z`) : Infinity
            await unlock(admin, run.id, {
              status: 'running',
              state: { log, pendingToolCalls: [] },
              attempt_count: 0,
              next_tick_at: new Date(Math.min(dueAt, lastReport + cadenceMs)).toISOString(),
            })
            return
          }
          taskGoal = '【本輪目標】目前沒有到期的工作項目，只做 KPI 回報：取得需要的數據後呼叫 report_mission_progress，不要做其他事。'
          lightTick = true
        }
      }
    }

    // 本輪呼叫到的、被核准關卡擋下的工具（可能不只一個：模型可能在同一輪同時呼叫多個受管制工具）
    const gatedCallsThisTick: { toolId: string; input: unknown; approvalId: string }[] = []
    let toolsExecutedThisTick = 0

    // 每個 tool() 呼叫的輸入/輸出型別都不同（來自各自的 JSON Schema），
    // 這裡刻意用 any 收斂成單一 map 傳給 generateText({ tools }) —
    // 個別工具的型別安全已由 AgentToolDef.execute 的簽章把關。
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const aiTools: Record<string, any> = {}
    const gatedToolIds = new Set<string>()
    for (const [id, def] of Object.entries(roleTools)) {
      const needsApproval = !SELF_SUSPENDING_TOOL_IDS.has(id) && (approvalRequirements.get(id) ?? false)
      if (needsApproval) gatedToolIds.add(id)

      aiTools[id] = tool({
        description: def.description,
        inputSchema: jsonSchema(def.inputSchema),
        execute: async (input: unknown) => {
          const gated = needsApproval || !!(await def.requiresApproval?.(input as Record<string, unknown>, ctx))
          if (gated) {
            const { approvalId } = await ctx.requestApproval({
              actionType: id,
              summary: def.approvalSummary?.(input as Record<string, unknown>) ?? `Agent 想執行「${def.description}」，需要您核准後才會真正執行。`,
              details: input as Record<string, unknown>,
              riskLevel: 'high',
            })
            gatedCallsThisTick.push({ toolId: id, input, approvalId })
            await ctx.logStep({ phase: 'approval_requested', toolId: id, toolInput: input, toolOutput: { approvalId } })
            return { status: 'awaiting_human_approval', approvalId }
          }
          // 省錢：公司資料、記憶、資源盤點這類唯讀工具，同一任務短時間內已讀過就回精簡版，不重讀整份
          if (CACHEABLE_READ_TOOLS.has(id)) {
            const { data: prev } = await admin.from('agent_run_steps')
              .select('tool_output, created_at')
              .eq('run_id', run.id).eq('tool_id', id).eq('phase', 'tool_call')
              .gte('created_at', new Date(Date.now() - READ_CACHE_HOURS * 3600_000).toISOString())
              .order('created_at', { ascending: false }).limit(1).maybeSingle()
            if (prev?.tool_output && !(prev.tool_output as { error?: unknown }).error && !(prev.tool_output as { cached?: unknown }).cached) {
              return {
                cached: true,
                note: `本任務 ${READ_CACHE_HOURS} 小時內已讀過（${String(prev.created_at).slice(0, 16)}），內容未變，以下為精簡版；不需要再呼叫此工具。`,
                summary: JSON.stringify(prev.tool_output).slice(0, READ_CACHE_SUMMARY_CHARS),
              }
            }
          }
          let output: unknown
          try {
            toolsExecutedThisTick++
            output = await def.execute(input as Record<string, unknown>, ctx)
          } catch (e) {
            output = { error: e instanceof Error ? e.message : String(e) }
          }
          await ctx.logStep({ phase: 'tool_call', toolId: id, toolInput: input, toolOutput: output })
          // 即時記下本項做過的動作：之後逾時重試也看得到，不會重做
          if (mission && tickTask && !READ_ONLY_TOOL_IDS.has(id) && !TASK_META_TOOL_IDS.has(id)) {
            await recordTaskAction(admin, mission.id, tickTask.id, id, output).catch(() => {})
          }
          // 省錢：同一輪後續每一步都會重送工具結果，過長的結果只給模型前段（完整內容仍存在步驟紀錄）
          const text = JSON.stringify(output) ?? ''
          if (text.length > TOOL_OUTPUT_MAX_CHARS) {
            return { truncated: true, note: `結果過長，只顯示前 ${TOOL_OUTPUT_MAX_CHARS} 字`, preview: text.slice(0, TOOL_OUTPUT_MAX_CHARS) }
          }
          return output
        },
      })
    }

    const suspendingIds = new Set([...SELF_SUSPENDING_TOOL_IDS, ...gatedToolIds])
    const recentLog = log.slice(-PRIOR_LOG_MAX_ENTRIES)
    let priorLog = recentLog.join('\n\n')
    if (priorLog.length > PRIOR_LOG_MAX_CHARS) priorLog = '…' + priorLog.slice(-PRIOR_LOG_MAX_CHARS)
    if (log.length > recentLog.length) priorLog = `（較早的 ${log.length - recentLog.length} 筆紀錄已省略）\n\n${priorLog}`
    if (!log.length) priorLog = '（尚未開始）'

    const systemPrompt =
      `你是公司聘用的「${role.label}」AI Agent，職責：${role.description}\n\n` +
      '規則：\n' +
      '1. 需要花錢、簽約、對外發送訊息（email/簡訊/通訊軟體/電話）等有實際影響的動作前，必須先呼叫 request_human_approval 取得真人核准，不可自行執行。\n' +
      '2. 部分工具本身即受系統管制，呼叫後會自動轉為向真人請求核准，不會立即執行；請視回覆結果決定下一步。\n' +
      '3. 一般查詢、分析、撰寫草稿等低風險動作可自主執行，不需事先核准。\n' +
      '4. 規劃前建議先用 get_company_context / read_role_memory 了解公司狀況與過去經驗。\n' +
      '5. 你沒有操作瀏覽器/滑鼠鍵盤的能力，也不能代替真人通過身分驗證。' +
      '遇到只有真人能做的事（例如申請開設 Facebook 粉專、LINE 官方帳號、銀行/政府網站相關操作——' +
      '這類平台本身就要求手機驗證、身分審核，設計上就是要擋自動化），不要假裝自己能做或編造已完成，' +
      '改用 request_human_approval，把 summary 寫成清楚的編號步驟清單（真人照著做的操作指南），' +
      'actionType 設為 human_action_required；真人實際完成後回來核准，你才會收到「已核准」的結果繼續下一步。' +
      '若真人一直沒回應，系統會每 24 小時自動提醒一次，不需要你自己重複呼叫。\n' +
      '6. 完成任務、或已無法再推進時，務必呼叫 finish_run 並附上總結報告。\n' +
      '7. 回覆使用繁體中文。' +
      (mission ? buildMissionPrompt(mission, planText) : '')

    const prompt =
      `任務目標：${run.goal}\n\n` +
      `任務輸入：${JSON.stringify(run.input ?? {})}\n\n` +
      `目前為止的執行紀錄：\n${priorLog}\n\n` +
      (taskGoal ? `${taskGoal}\n\n` : '') +
      '請規劃並執行下一步（可視需要呼叫工具），或在任務完成時呼叫 finish_run。'

    // 已執行過工具（可能有對外副作用）就不能再換模型重跑，避免重複發文/發訊息
    // timeoutMs 涵蓋本輪所有模型回合＋工具執行（整套內容產出約 80 秒、AI 生圖數十秒），
    // 須小於 agent-tick 的 maxDuration（280 秒）並留時間寫回結果
    // CLIProxy 優先；全部不可用時才用便宜付費模型，且受每日付費上限限制
    const { paidUsd } = await recentTickStats(admin, run.id)
    paidCapReached = paidUsd >= AGENT_DAILY_PAID_LIMIT_USD
    // 簡單輪次（等影片、只做 KPI 回報）用輕量鏈：Groq／FreeLLM 優先
    const { result, usedModel, usedVia } = await generateTextByChain(lightTick ? 'daily' : 'agent', {
      system: systemPrompt,
      messages: [{ role: 'user', content: prompt }],
      tools: aiTools,
      stopWhen: ({ steps }) =>
        steps.length >= MAX_STEPS_PER_TICK ||
        gatedCallsThisTick.length > 0 ||
        steps.some(s => s.toolCalls?.some(tc => suspendingIds.has(tc.toolName))),
    }, { canFallback: () => toolsExecutedThisTick === 0 && gatedCallsThisTick.length === 0, timeoutMs: opts.timeoutMs ?? TICK_MODEL_TIMEOUT_MS, feature: 'agent', freeOnly: paidCapReached })

    const usage = (result.usage ?? {}) as unknown as Record<string, number | undefined>
    const inputTokens = usage.inputTokens ?? usage.promptTokens ?? 0
    const outputTokens = usage.outputTokens ?? usage.completionTokens ?? 0
    const cost = usedVia === 'cli-proxy' || usedVia === 'free-llm' ? 0 : costForUsedModel(usedModel, inputTokens, outputTokens)
    if (cost > 0) await ctx.deductCredits(cost, `agent:${run.role_id}:${run.id}`)

    await ctx.logStep({
      phase: 'plan',
      thought: result.text || '(此輪僅呼叫工具，無額外文字說明)',
      modelId: usedModel,
      inputTokens,
      outputTokens,
      creditsSpent: cost,
    })

    const newLogEntry = [
      result.text ? `思考：${result.text}` : '',
      ...(result.steps ?? []).flatMap(s =>
        (s.toolCalls ?? []).map(tc => `工具：${tc.toolName}（輸入：${JSON.stringify(tc.input)}）`),
      ),
    ].filter(Boolean).join('\n')

    const allToolNames = (result.steps ?? []).flatMap(s => (s.toolCalls ?? []).map(tc => tc.toolName))
    const taskFinishedThisTick = allToolNames.includes('complete_task') || allToolNames.includes('skip_task')
    // 外部採購申請只有在「真的送出核准」時才暫停；超出預算被工具直接拒絕的不算
    const externalPurchaseAwaiting = (result.steps ?? []).some(s =>
      (s.toolResults ?? []).some(tr =>
        tr.toolName === 'request_external_purchase' &&
        (tr.output as { status?: string } | undefined)?.status === 'awaiting_human_approval'))
    const calledExplicitApproval = allToolNames.includes('request_human_approval') || externalPurchaseAwaiting
    const calledFinish = allToolNames.includes('finish_run')
    const finalLog = [...log, newLogEntry]

    if (calledFinish) {
      await admin.from('agent_runs').update({ state: { log: finalLog } }).eq('id', run.id)
      await unlock(admin, run.id, { status: 'completed', completed_at: new Date().toISOString() })
      if (mission) {
        await admin.from('agent_missions')
          .update({ status: 'completed', completed_at: new Date().toISOString() })
          .eq('id', mission.id)
      }
      return
    }

    if (calledExplicitApproval || gatedCallsThisTick.length) {
      await waitForApproval(admin, run.id, {
        state: { log: finalLog, pendingToolCalls: gatedCallsThisTick },
      })
      return
    }

    // Agent 主動排定下次檢查（長期任務等曝光累積/下一階段）：延後到指定時間再由 cron 撿起
    const nextCheck = (result.steps ?? [])
      .flatMap(s => s.toolCalls ?? [])
      .filter(tc => tc.toolName === 'schedule_next_check')
      .pop()
    if (nextCheck) {
      const hours = Math.min(336, Math.max(1, Number((nextCheck.input as { hours?: number })?.hours) || 24))
      await unlock(admin, run.id, {
        status: 'running',
        state: { log: finalLog, pendingToolCalls: [] },
        attempt_count: 0,
        next_tick_at: new Date(Date.now() + hours * 3600_000).toISOString(),
      })
      return
    }

    // 未結束也未暫停：省錢起見不立刻接著跑，依本輪做了什麼排下一輪（等影片 5 分鐘、空轉 6 小時、其餘 1 小時）
    await unlock(admin, run.id, {
      status: 'running',
      state: {
        log: finalLog,
        pendingToolCalls: [],
        waitingMedia: allToolNames.some(t => t === 'generate_marketing_video' || t === 'check_marketing_video') && !taskFinishedThisTick,
      },
      attempt_count: 0,
      next_tick_at: await nextTickAt(admin, run.id, allToolNames, taskFinishedThisTick),
    })
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    // 省錢：CLIProxy 不可用且今日付費模型已達上限 → 暫停並通知；其他免費通道錯誤則稍後重試、不算失敗次數
    if (e instanceof FreeChannelUnavailableError) {
      if (paidCapReached) {
        const reason = `CLIProxy 目前無法使用，且本任務 24 小時內付費模型已用到上限 ${AGENT_DAILY_PAID_LIMIT_USD} 美元，已暫停；可稍後在任務頁恢復。`
        await ctx.notifyHuman({ title: '⏸️ Agent 已暫停（費用上限）', body: `角色「${run.role_id}」：${reason}`, severity: 'warning' })
        await unlock(admin, run.id, { status: 'paused', last_error: reason })
        await pauseMission(admin, run.mission_id, reason)
        return
      }
      await unlock(admin, run.id, {
        status: 'queued',
        last_error: message,
        next_tick_at: new Date(Date.now() + FREE_CHANNEL_RETRY_MINUTES * 60_000).toISOString(),
      })
      return
    }
    const attempts = (run.attempt_count ?? 0) + 1
    await ctx.logStep({ phase: 'error', thought: message })

    if (attempts >= MAX_ATTEMPTS) {
      await ctx.notifyHuman({
        title: '❌ Agent 執行失敗',
        body: `角色「${run.role_id}」執行任務時多次失敗，已暫停：\n${message}`,
        severity: 'critical',
      })
      await unlock(admin, run.id, { status: 'paused', last_error: message, attempt_count: attempts })
      await pauseMission(admin, run.mission_id, message)
    } else {
      const backoffMinutes = attempts * 2
      await unlock(admin, run.id, {
        status: 'queued',
        last_error: message,
        attempt_count: attempts,
        next_tick_at: new Date(Date.now() + backoffMinutes * 60_000).toISOString(),
      })
    }
  }
}
