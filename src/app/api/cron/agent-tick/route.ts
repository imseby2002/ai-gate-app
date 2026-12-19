/**
 * GET /api/cron/agent-tick
 * Vercel Cron Job — 每分鐘執行，搶佔到期的 agent_runs 並各推進一個 tick。
 *
 * 認證比照 src/app/api/cron/pipeline/route.ts：Vercel 呼叫時帶
 * `Authorization: Bearer CRON_SECRET`。核准回覆流程（resumeRunAfterApproval）
 * 觸發立即續跑時，也是送這個 header，不是 X-Cron-Secret（那是給
 * route-to-route 內部呼叫用，見 src/lib/cron-auth.ts）。
 */
import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { tickRun, TICK_MODEL_TIMEOUT_MS, type AgentRunRow } from '@/lib/agents/engine'
import { sendPendingApprovalReminders } from '@/lib/agents/approvals'
import { verifyCronAuth } from '@/lib/cron/auth'

// 單一 tick 可能包含長時間的 LLM 生成（例如一次產出兩週內容），60 秒會被 Vercel 砍掉、run 永遠卡在同一步。
// 須小於 claim_due_agent_runs 的鎖逾時（5 分鐘），避免同一個 run 還在跑就被下一次 cron 重複搶走。
export const maxDuration = 280

const CLAIM_BATCH_SIZE = 5
// 模型逾時後仍需寫回 run 狀態與步驟紀錄的保留時間
const WRITE_BACK_MARGIN_MS = 30_000
// 剩餘時間不足以完成一個 tick 時，不再開始新的 run（留給下一次 cron）
const MIN_TICK_MS = 90_000

export async function GET(req: NextRequest) {
  const authError = verifyCronAuth(req)
  if (authError) return authError

  const admin = createAdminClient()
  const workerId = `tick-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const startedAt = Date.now()
  const budgetMs = 50_000

  // 待核准提醒查詢頻率不需要跟 tick 一樣每分鐘跑，整點才跑一次即可
  if (new Date().getMinutes() === 0) {
    await sendPendingApprovalReminders().catch(() => { /* 提醒失敗不影響本次 tick */ })
  }

  let totalTicked = 0

  while (Date.now() - startedAt < budgetMs) {
    const { data: dueRuns, error } = await admin.rpc('claim_due_agent_runs', {
      p_limit: CLAIM_BATCH_SIZE,
      p_worker: workerId,
    })
    if (error) {
      return NextResponse.json({ ok: false, error: error.message, ticked: totalTicked })
    }
    const runs = (dueRuns ?? []) as AgentRunRow[]
    if (runs.length === 0) break

    for (const run of runs) {
      // 同一次呼叫可能接連推進多個 run：每個 tick 的模型＋工具時間上限取「剩餘可用時間」，
      // 避免後面的 run 跑到一半被 Vercel 的 maxDuration 砍掉
      const remainingMs = maxDuration * 1000 - (Date.now() - startedAt) - WRITE_BACK_MARGIN_MS
      if (remainingMs < MIN_TICK_MS) break
      await tickRun(run, { timeoutMs: Math.min(TICK_MODEL_TIMEOUT_MS, remainingMs) })
      totalTicked++
      if (Date.now() - startedAt >= budgetMs) break
    }
  }

  // 已搶到但因時間不足沒推進的 run 立即釋放，讓下一次 cron 撿走，不必等 5 分鐘的鎖逾時
  await admin.from('agent_runs').update({ locked_at: null, locked_by: null }).eq('locked_by', workerId)

  return NextResponse.json({ ok: true, ticked: totalTicked, timestamp: new Date().toISOString() })
}
