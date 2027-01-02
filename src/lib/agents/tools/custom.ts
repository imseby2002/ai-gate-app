// Agent 自建工具：缺工具時 Agent 自己組一個，存進公司工具庫（agent_custom_tools），之後所有 Agent 都能用。
// 三種：prompt（固定提示詞的 AI 小工具）、http（呼叫外部公開網址）、workflow（依序呼叫多支平台 API）。
// 不改網站程式碼；外部網址一律經 SSRF 檢查；對外 POST 與含高風險平台動作的 workflow 執行前需核准。
import { chainText, type ChainName } from '@/lib/ai/proxy-fallback'
import { createAdminClient } from '@/lib/supabase/admin'
import { safeFetch, assertPublicUrl } from '@/lib/ssrf'
import { callPlatformAsUser } from '../platform-session'
import { ownerForRun } from './mission'
import { platformRisk } from './platform'
import type { AgentRunContext, AgentToolDef } from '../types'

type Kind = 'prompt' | 'http' | 'workflow'
interface Param { name: string; description?: string }
interface PromptConfig { template: string; chain?: 'daily' | 'content' | 'reasoning' | 'extraction' | 'translate' }
interface HttpConfig { method: 'GET' | 'POST'; url: string; headers?: Record<string, string>; body?: unknown }
interface WorkflowStep { method: string; path: string; query?: Record<string, unknown>; body?: unknown }
interface WorkflowConfig { steps: WorkflowStep[] }
interface CustomToolRow {
  id: string; owner_id: string; name: string; description: string; kind: Kind
  params: Param[]; config: PromptConfig | HttpConfig | WorkflowConfig; status: string; use_count: number
}

const MAX_TOOLS_PER_OWNER = 50
const MAX_WORKFLOW_STEPS = 8
const PROMPT_CHAINS = ['daily', 'content', 'reasoning', 'extraction', 'translate'] as const
// 會帶憑證的標頭不可寫進工具設定（設定存在資料庫明文）
const FORBIDDEN_HEADERS = /^(authorization|cookie|x-api-key|api-key|proxy-authorization)$/i

// ── 參數代入：字串裡的 {{name}} 換成參數值；整個字串就是 {{name}} 時保留原型別 ──
function fill(value: unknown, args: Record<string, unknown>, encode = false): unknown {
  if (typeof value === 'string') {
    const whole = value.match(/^\{\{\s*(\w+)\s*\}\}$/)
    if (whole && !encode) return args[whole[1]] ?? ''
    return value.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k: string) => {
      const v = args[k]
      const s = v === undefined || v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v)
      return encode ? encodeURIComponent(s) : s
    })
  }
  if (Array.isArray(value)) return value.map(v => fill(v, args, encode))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v, args, encode)]))
  }
  return value
}

async function ownerOf(ctx: AgentRunContext): Promise<string> {
  return ownerForRun(ctx).catch(() => ctx.userId)
}

async function loadTool(ctx: AgentRunContext, ref: string): Promise<CustomToolRow | null> {
  const admin = createAdminClient()
  const owner = await ownerOf(ctx)
  const isUuid = /^[0-9a-f-]{36}$/i.test(ref)
  const { data } = await admin.from('agent_custom_tools').select('*')
    .eq('owner_id', owner).eq('status', 'active').eq(isUuid ? 'id' : 'name', ref).maybeSingle()
  return (data as CustomToolRow | null) ?? null
}

function toolRisk(tool: CustomToolRow, args: Record<string, unknown>): 'low' | 'medium' | 'high' {
  if (tool.kind === 'http') return (tool.config as HttpConfig).method === 'GET' ? 'low' : 'high'
  if (tool.kind === 'workflow') {
    const risks = (tool.config as WorkflowConfig).steps.map(s => platformRisk(s.method, String(fill(s.path, args, true))))
    return risks.includes('high') ? 'high' : risks.includes('medium') ? 'medium' : 'low'
  }
  return 'low'
}

// ── 驗證建立內容 ──
async function validate(kind: Kind, config: Record<string, unknown>): Promise<string | null> {
  if (kind === 'prompt') {
    const c = config as unknown as PromptConfig
    if (!c.template || String(c.template).trim().length < 10) return 'prompt 工具需要 config.template（提示詞，可用 {{參數}}）'
    if (c.chain && !PROMPT_CHAINS.includes(c.chain)) return `config.chain 只能是 ${PROMPT_CHAINS.join('/')}`
    return null
  }
  if (kind === 'http') {
    const c = config as unknown as HttpConfig
    if (!['GET', 'POST'].includes(c.method)) return 'http 工具的 config.method 只能是 GET 或 POST'
    const sample = String(c.url ?? '').replace(/\{\{\s*\w+\s*\}\}/g, 'x')
    if (!/^https:\/\//i.test(sample)) return 'config.url 必須是 https:// 開頭的外部網址'
    try { await assertPublicUrl(sample) } catch (e) { return `網址不安全或無法解析：${e instanceof Error ? e.message : e}` }
    if (Object.keys(c.headers ?? {}).some(h => FORBIDDEN_HEADERS.test(h))) return '不可在工具設定裡放認證標頭（Authorization、Cookie、API Key）'
    return null
  }
  const steps = (config as unknown as WorkflowConfig).steps
  if (!Array.isArray(steps) || !steps.length) return 'workflow 工具需要 config.steps（平台 API 呼叫清單）'
  if (steps.length > MAX_WORKFLOW_STEPS) return `workflow 最多 ${MAX_WORKFLOW_STEPS} 步`
  for (const s of steps) {
    if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(String(s.method).toUpperCase())) return `步驟方法錯誤：${s.method}`
    if (!String(s.path ?? '').startsWith('/api/')) return `步驟路徑必須是平台 /api/ 路徑：${s.path}`
  }
  return null
}

// ── 執行 ──
async function runTool(tool: CustomToolRow, args: Record<string, unknown>, ctx: AgentRunContext): Promise<unknown> {
  if (tool.kind === 'prompt') {
    const c = tool.config as PromptConfig
    const res = await chainText(c.chain ?? 'daily' as ChainName, {
      maxOutputTokens: 4000,
      messages: [{ role: 'user', content: String(fill(c.template, args)) }],
    }, { feature: 'missions', timeoutMs: 120_000 })
    if (res.costUsd > 0) await ctx.deductCredits(res.costUsd, `agent-custom-tool:${tool.name}`)
    return { text: res.text, model: res.usedModel }
  }
  if (tool.kind === 'http') {
    const c = tool.config as HttpConfig
    const url = String(fill(c.url, args, true))
    const res = await safeFetch(url, {
      method: c.method,
      headers: { ...(c.headers ?? {}), ...(c.method === 'POST' ? { 'Content-Type': 'application/json' } : {}) },
      body: c.method === 'POST' && c.body !== undefined ? JSON.stringify(fill(c.body, args)) : undefined,
      signal: AbortSignal.timeout(60_000),
    })
    const text = await res.text()
    let data: unknown = text
    try { data = JSON.parse(text) } catch { /* 非 JSON */ }
    return { status: res.status, ok: res.ok, data }
  }
  const owner = await ownerOf(ctx)
  const results: unknown[] = []
  for (const [i, s] of (tool.config as WorkflowConfig).steps.entries()) {
    // 後面的步驟可用 {{step1}}、{{step2}}… 引用前面步驟的回應
    const scope = { ...args, ...Object.fromEntries(results.map((r, j) => [`step${j + 1}`, r])) }
    const method = s.method.toUpperCase()
    const res = await callPlatformAsUser(ctx.userId, owner, method, String(fill(s.path, scope, true)), {
      query: fill(s.query, scope) as Record<string, unknown> | undefined,
      body: fill(s.body, scope),
    })
    results.push(res.data)
    if (!res.ok) return { ok: false, failedStep: i + 1, status: res.status, results }
  }
  return { ok: true, results }
}

// ── 工具定義 ──
export const listCustomToolsTool: AgentToolDef = {
  id: 'list_custom_tools',
  description: '列出公司工具庫中 Agent 自建的工具（名稱、用途、參數）。建立新工具前先查，避免重複。',
  inputSchema: { type: 'object', properties: {} },
  async execute(_input, ctx) {
    const { data } = await createAdminClient().from('agent_custom_tools')
      .select('id, name, description, kind, params, use_count')
      .eq('owner_id', await ownerOf(ctx)).eq('status', 'active').order('use_count', { ascending: false }).limit(MAX_TOOLS_PER_OWNER)
    return { tools: data ?? [] }
  },
}

interface CreateInput { name: string; description: string; kind: Kind; params?: Param[]; config: Record<string, unknown> }

export const createCustomToolTool: AgentToolDef = {
  id: 'create_custom_tool',
  description:
    '現有工具做不到時，自己建立一個新工具存進公司工具庫（之後所有 Agent 都能用 run_custom_tool 執行）。三種：' +
    'prompt＝固定提示詞的 AI 小工具，config { template: "含 {{參數}} 的提示詞", chain: daily|content|reasoning|extraction|translate }；' +
    'http＝呼叫外部公開 https 網址（不可放 API 金鑰），config { method: GET|POST, url: "可含 {{參數}}", headers?, body? }；' +
    'workflow＝依序呼叫多支平台 API（先用 find_platform_features 查），config { steps: [ { method, path, query?, body? } ] }，後面步驟可用 {{step1}} 引用前一步結果。' +
    'params 列出執行時要填的參數。',
  inputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: '工具名稱（英數底線，如 summarize_reviews）' },
      description: { type: 'string', description: '用途說明' },
      kind: { type: 'string', enum: ['prompt', 'http', 'workflow'] },
      params: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, description: { type: 'string' } }, required: ['name'] } },
      config: { type: 'object' },
    },
    required: ['name', 'description', 'kind', 'config'],
  },
  async execute(rawInput, ctx) {
    const input = rawInput as unknown as CreateInput
    const name = String(input.name ?? '').trim().toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60)
    if (!name) return { error: '工具名稱只能用英數與底線' }
    if (!['prompt', 'http', 'workflow'].includes(input.kind)) return { error: 'kind 只能是 prompt、http、workflow' }
    const config = (input.config && typeof input.config === 'object') ? input.config : {}
    const invalid = await validate(input.kind, config)
    if (invalid) return { error: invalid }
    const admin = createAdminClient()
    const owner = await ownerOf(ctx)
    const { count } = await admin.from('agent_custom_tools').select('id', { count: 'exact', head: true }).eq('owner_id', owner).eq('status', 'active')
    if ((count ?? 0) >= MAX_TOOLS_PER_OWNER) return { error: `工具庫已達上限 ${MAX_TOOLS_PER_OWNER} 個，請重用既有工具` }
    const params = (Array.isArray(input.params) ? input.params : [])
      .map(p => ({ name: String(p.name ?? '').replace(/\W+/g, '_'), description: String(p.description ?? '').slice(0, 200) }))
      .filter(p => p.name).slice(0, 20)
    const { data, error } = await admin.from('agent_custom_tools').upsert({
      owner_id: owner, created_by: ctx.userId, created_by_run: ctx.runId, name,
      description: String(input.description ?? '').slice(0, 1000), kind: input.kind, params, config,
      status: 'active', updated_at: new Date().toISOString(),
    }, { onConflict: 'owner_id,name' }).select('id, name').single()
    if (error) return { error: `建立失敗：${error.message}` }
    return { ok: true, id: data.id, name: data.name, note: '已存進工具庫，用 run_custom_tool 執行' }
  },
}

interface RunInput { tool: string; args?: Record<string, unknown> }

export const runCustomToolTool: AgentToolDef = {
  id: 'run_custom_tool',
  description: '執行公司工具庫中的自建工具（tool 填名稱或 id，args 填參數）。呼叫外部網址送出資料、或含刪除／對外發送／金流等平台動作的工具，執行前會先請使用者核准。',
  inputSchema: {
    type: 'object',
    properties: {
      tool: { type: 'string', description: '工具名稱或 id' },
      args: { type: 'object', description: '參數值' },
    },
    required: ['tool'],
  },
  async requiresApproval(rawInput, ctx) {
    const input = rawInput as unknown as RunInput
    const tool = await loadTool(ctx, String(input.tool ?? ''))
    return !!tool && toolRisk(tool, input.args ?? {}) === 'high'
  },
  approvalSummary(rawInput) {
    const input = rawInput as unknown as RunInput
    return `Agent 想執行自建工具「${input.tool}」（含對外送出或高風險平台動作）。參數：${JSON.stringify(input.args ?? {}).slice(0, 600)}`
  },
  async execute(rawInput, ctx) {
    const input = rawInput as unknown as RunInput
    const tool = await loadTool(ctx, String(input.tool ?? ''))
    if (!tool) return { error: `工具庫沒有「${input.tool}」，請用 list_custom_tools 查詢` }
    const args = input.args ?? {}
    const missing = (tool.params ?? []).map(p => p.name).filter(n => args[n] === undefined || args[n] === '')
    if (missing.length) return { error: `缺少參數：${missing.join('、')}` }
    const output = await runTool(tool, args, ctx)
    await createAdminClient().from('agent_custom_tools')
      .update({ use_count: (tool.use_count ?? 0) + 1, last_used_at: new Date().toISOString() }).eq('id', tool.id)
    return output
  },
}

export const CUSTOM_TOOL_TOOLS: Record<string, AgentToolDef> = {
  [listCustomToolsTool.id]: listCustomToolsTool,
  [createCustomToolTool.id]: createCustomToolTool,
  [runCustomToolTool.id]: runCustomToolTool,
}
