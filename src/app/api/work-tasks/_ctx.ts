// 工作回報管理權限：人事（hr／hr:staff）與公司管理者可管全部；門市單位／領班只能管自己門市的「指定門市」工作
import { getUnitContextAny, storeAllowed, type UnitContext } from '@/lib/auth/unit-access'
import { empStore, type TaskEmployee, type WorkTask } from '@/lib/shift/work-tasks'

export type WorkCtx = UnitContext & { full: boolean }

export async function getWorkTaskContext(): Promise<WorkCtx> {
  const ctx = await getUnitContextAny(['hr', 'hr:staff', 'store', 'store_leader'])
  const units = ctx.units ?? []
  const full = ctx.isAdmin || units.includes('hr') || units.includes('hr:staff')
  if (ctx.ok && !full && !units.includes('store') && !ctx.storeCodes) return { ...ctx, ok: false, status: 403, full }
  return { ...ctx, full }
}

/** 是否可管理這項工作 */
export function canManage(ctx: WorkCtx, t: Pick<WorkTask, 'scope' | 'store'>): boolean {
  if (ctx.full) return true
  return t.scope === 'store' && !!t.store && storeAllowed(ctx, t.store)
}

/** 在職員工（門市主管只看得到自己門市） */
export async function activeEmployees(ctx: WorkCtx): Promise<TaskEmployee[]> {
  const { data } = await ctx.admin.from('hr_employees').select('id, name, store, managed_stores')
    .eq('owner_id', ctx.ownerId).eq('status', 'active').order('name')
  return (data ?? []).map(e => ({ id: e.id as string, name: String(e.name ?? ''), store: empStore(e) }))
    .filter(e => ctx.full || storeAllowed(ctx, e.store))
}
