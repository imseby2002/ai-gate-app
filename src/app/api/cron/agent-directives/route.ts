/**
 * GET /api/cron/agent-directives
 * Vercel Cron（每 5 分鐘）：推進總經理任務——產出子任務計畫書、依同時執行上限啟動子任務、
 * 子任務異常通知、定期彙整報告與結案。認證同 agent-tick（Authorization: Bearer CRON_SECRET）。
 */
import { NextRequest, NextResponse } from 'next/server'
import { processDirectives } from '@/lib/agents/directives'
import { verifyCronAuth } from '@/lib/cron/auth'

// 子任務計畫書產出最長約數分鐘；只在呼叫開始後 30 秒內才開始產出，確保在 maxDuration 內完成
export const maxDuration = 300
const PLAN_START_WINDOW_MS = 30_000

export async function GET(req: NextRequest) {
  const authError = verifyCronAuth(req)
  if (authError) return authError
  try {
    const stats = await processDirectives(Date.now() + PLAN_START_WINDOW_MS)
    return NextResponse.json({ ok: true, ...stats })
  } catch (e) {
    return NextResponse.json({ ok: false, error: e instanceof Error ? e.message : String(e) }, { status: 500 })
  }
}
