import { NextRequest, NextResponse } from 'next/server'
import { getUnitContextAny, storeAllowed } from '@/lib/auth/unit-access'
import { getSystemDriveToken, fetchDriveMedia } from '@/lib/backup/drive-fs'
import { generateTextByChain, looksLikeJson } from '@/lib/ai/proxy-fallback'

export const maxDuration = 60

const BUCKET = 'audit-recordings'

async function ctx() {
  return getUnitContextAny(['audit', 'store', 'rd'])
}

// AI 分析一筆已上傳的巡檢照片／影片（影片取封面縮圖分析）。
export async function POST(req: NextRequest) {
  const c = await ctx()
  if (!c.ok) return NextResponse.json({ error: c.status === 401 ? 'Unauthorized' : 'Forbidden' }, { status: c.status })
  if (!process.env.ANTHROPIC_API_KEY) return NextResponse.json({ error: 'ANTHROPIC_API_KEY 未設定' }, { status: 400 })

  const b = await req.json().catch(() => ({}))
  const path = String(b.path ?? '').trim()
  const notes = String(b.notes ?? '').trim()
  if (!path || path.includes('..')) return NextResponse.json({ error: '缺少或不合法的 path' }, { status: 400 })
  if (!path.startsWith(`${c.ownerId}/`)) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  const store = path.split('/')[1] ?? ''
  if (!storeAllowed(c, store)) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })

  const { data: off } = await c.admin.from('storage_offload')
    .select('drive_file_id, thumb_path, kind, mimetype')
    .eq('bucket', BUCKET).eq('owner_id', c.ownerId).eq('path', path).maybeSingle()

  const kind = (off?.kind as string) ?? (/\.(mp4|mov|webm|m4v|avi|mkv)$/i.test(path) ? 'video' : 'photo')

  // 取得要分析的影像 bytes：
  // 影片 → 封面縮圖；照片 → 若已卸載取 Drive，否則取 Supabase 原檔。
  let buf: Buffer | null = null
  let mime = 'image/jpeg'
  try {
    if (kind === 'video') {
      const thumb = off?.thumb_path as string | null
      if (!thumb) return NextResponse.json({ error: '此影片無封面可供 AI 分析' }, { status: 400 })
      const { data: blob } = await c.admin.storage.from(BUCKET).download(thumb)
      if (blob) { buf = Buffer.from(await blob.arrayBuffer()); mime = 'image/jpeg' }
    } else if (off?.drive_file_id) {
      const token = await getSystemDriveToken()
      const res = await fetchDriveMedia(token, off.drive_file_id as string)
      if (res.ok) { buf = Buffer.from(await res.arrayBuffer()); mime = (off?.mimetype as string) || res.headers.get('content-type') || 'image/jpeg' }
    } else {
      const { data: blob } = await c.admin.storage.from(BUCKET).download(path)
      if (blob) { buf = Buffer.from(await blob.arrayBuffer()); mime = (off?.mimetype as string) || blob.type || 'image/jpeg' }
    }
  } catch (e) {
    console.error('[audit/recordings/analyze] 取影像失敗', path, e)
  }

  if (!buf) return NextResponse.json({ error: '無法取得影像供分析' }, { status: 404 })
  if (!mime.startsWith('image/')) mime = 'image/jpeg'
  const dataUrl = `data:${mime};base64,${buf.toString('base64')}`

  const system = `你是連鎖餐飲總部的【資深首席稽核長】。
你正在分析一張現場巡檢${kind === 'video' ? '影片的封面影格' : '照片'}。
請從衛生環境、擺設動線、服務態度、食品品質與安全等面向，指出現場問題與改善建議。
請輸出格式化 JSON（以 markdown 代碼塊 json 包含）：
{
  "findings": ["觀察到的現場問題點1", "問題點2"],
  "analysis": "整體專業評語",
  "suggested_score": 8.5,
  "penalty_flag": false,
  "penalty_reason": "",
  "recommendations": ["具體改善行動1", "行動2"]
}`

  const textPrompt = `門市：${store || '未指定'}。${kind === 'video' ? '（此為影片封面影格）' : ''}${notes ? `\n稽核備註：${notes}` : ''}`

  try {
    const { result: res } = await generateTextByChain('vision', {
      system,
      maxOutputTokens: 2000,
      messages: [{ role: 'user', content: [
        { type: 'text', text: textPrompt },
        { type: 'image', image: dataUrl },
      ] }],
    }, { feature: 'audit', validate: looksLikeJson, timeoutMs: 90000 })

    const raw = res.text
    let parsed: any = null
    const m = raw.match(/```(?:json)?\s*([\s\S]*?)```/)
    if (m) { try { parsed = JSON.parse(m[1].trim()) } catch {} }
    if (!parsed) { try { parsed = JSON.parse(raw.trim()) } catch {} }
    if (!parsed) parsed = { findings: [], analysis: raw, suggested_score: 8, penalty_flag: false, penalty_reason: '', recommendations: [] }

    return NextResponse.json({ ok: true, result: parsed })
  } catch (err: any) {
    return NextResponse.json({ error: `AI 分析失敗：${err.message}` }, { status: 500 })
  }
}
