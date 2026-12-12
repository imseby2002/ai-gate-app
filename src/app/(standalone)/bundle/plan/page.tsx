import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { getBnbContext } from '@/lib/bnb/context'
import { BundlePlanPage } from './BundlePlanPage'

export const dynamic = 'force-dynamic'

export default async function BundlePlan() {
  const supabase = await createClient()
  const ctx = await getBnbContext(supabase, 'cs')
  if (!ctx) redirect('/booking')

  return <BundlePlanPage canSettings={ctx.canSettings} />
}
