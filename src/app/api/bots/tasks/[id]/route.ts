// DELETE /api/bots/tasks/:id — 取消自己還在排隊中的任務
import { NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireBotsUser } from '@/lib/bots'

export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireBotsUser()
  if (auth.res) return auth.res
  const { id } = await params
  const { data, error } = await createAdminClient().from('agent_bot_tasks')
    .update({ status: 'cancelled', finished_at: new Date().toISOString() })
    .eq('id', id).eq('user_id', auth.user.userId).eq('status', 'queued')
    .select('id').maybeSingle()
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  if (!data) return NextResponse.json({ error: '只能取消排隊中的任務' }, { status: 409 })
  return NextResponse.json({ ok: true })
}
