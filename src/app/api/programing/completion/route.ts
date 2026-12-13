import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { streamText } from 'ai'
import { calculateModelCosts, cleanModelId, estimateTextTokens, type SourceChannel } from '@/lib/ai/token-cost-tracker'
import { attemptModelId, costForUsedModel, createChainModel, FALLBACK_CHAINS, type Attempt } from '@/lib/ai/proxy-fallback'

// 使用者選的模型若有同款付費版，額度用完先直連同款
const SAME_MODEL_DIRECT: Record<string, Attempt> = {
  'gemini-2.5-pro':    { via: 'direct', provider: 'google',    model: 'gemini-2.5-pro' },
  'claude-sonnet-4-6': { via: 'direct', provider: 'anthropic', model: 'claude-sonnet-5-5' },
  'deepseek-chat':     { via: 'direct', provider: 'deepseek',  model: 'deepseek-chat' },
}

/** 選的免費通道先用；額度用完或失敗 → 另一個免費通道 → 同款付費 → 程式碼鏈的付費模型 */
function programmingChain(provider: 'free-llm' | 'cli-proxy', model: string): Attempt[] {
  const cli: Attempt = { via: 'cli-proxy', model }
  const free: Attempt = { via: 'free-llm', model }
  const own = provider === 'free-llm' ? [free, ...(model === 'auto' ? [] : [cli])] : [cli, free]
  const paidTail = FALLBACK_CHAINS.coding.filter(a => a.via === 'direct' || a.via === 'openrouter')
  return [...own, ...(SAME_MODEL_DIRECT[model] ? [SAME_MODEL_DIRECT[model]] : []), ...paidTail]
}

function channelOf(a: Attempt): SourceChannel {
  if (a.via === 'cli-proxy') return 'cliproxy'
  if (a.via === 'free-llm') return 'freellm'
  if (a.via === 'direct') return a.provider
  return 'openrouter'
}

export const dynamic = 'force-dynamic'

export async function POST(req: NextRequest) {
  const supabase = await createClient()

  // Authenticate user
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 })
  }

  // Get user profile to check if active
  const { data: profile } = await supabase
    .from('profiles')
    .select('is_active')
    .eq('id', user.id)
    .single()

  if (!profile?.is_active) {
    return new Response(JSON.stringify({ error: 'Account suspended' }), { status: 403 })
  }

  try {
    const body = await req.json()
    const {
      provider, // 'free-llm' | 'cli-proxy'
      modelId,
      messages,
      systemPrompt,
      maxTokens = 4096,
    } = body as {
      provider: 'free-llm' | 'cli-proxy'
      modelId: string
      messages: Array<{ role: 'user' | 'assistant' | 'system'; content: string }>
      systemPrompt?: string
      maxTokens?: number
    }

    if (!messages || !Array.isArray(messages)) {
      return new Response(JSON.stringify({ error: 'Messages required' }), { status: 400 })
    }

    const startTime = Date.now()
    const cleanId = cleanModelId(modelId)
    let channel: SourceChannel = provider === 'free-llm' ? 'freellm' : 'cliproxy'
    let normalizedModelId = `${channel}:${cleanId}`
    let usedAttempt: Attempt | null = null

    const streamResult = streamText({
      model: createChainModel(programmingChain(provider === 'free-llm' ? 'free-llm' : 'cli-proxy', cleanId), a => {
        usedAttempt = a
        channel = channelOf(a)
        normalizedModelId = a.via === 'cli-proxy' ? `cliproxy:${a.model}`
          : a.via === 'free-llm' ? `freellm:${a.model}`
          : attemptModelId(a)
      }),
      messages: systemPrompt ? [{ role: 'system' as const, content: systemPrompt }, ...messages] : messages,
      maxOutputTokens: maxTokens,
    })

    let fullContent = ''
    let inputTokens = 0
    let outputTokens = 0

    const stream = new ReadableStream({
      async start(controller) {
        const encoder = new TextEncoder()
        
        try {
          for await (const part of streamResult.fullStream) {
            if (part.type === 'text-delta') {
              fullContent += part.text
              controller.enqueue(
                encoder.encode(`data: ${JSON.stringify({ type: 'delta', content: part.text })}\n\n`)
              )
            } else if (part.type === 'error') {
              throw part.error
            } else if (part.type === 'finish') {
              inputTokens = part.totalUsage?.inputTokens ?? 0
              outputTokens = part.totalUsage?.outputTokens ?? 0
            }
          }

          // Fallback token estimation if provider did not return usage in stream
          if (inputTokens === 0) {
            const promptText = (systemPrompt ? systemPrompt + ' ' : '') + messages.map(m => m.content).join(' ')
            inputTokens = estimateTextTokens(promptText)
          }
          if (outputTokens === 0) {
            outputTokens = estimateTextTokens(fullContent)
          }

          const latencyMs = Date.now() - startTime
          const costs = calculateModelCosts(normalizedModelId, inputTokens, outputTokens, channel)
          // 免費通道額度用完改走付費時，記下實際成本
          const used = usedAttempt as Attempt | null
          const paidCostUsd = used && (used.via === 'direct' || used.via === 'openrouter')
            ? costForUsedModel(attemptModelId(used), inputTokens, outputTokens)
            : 0

          const finishReasonMeta = JSON.stringify({
            source: channel,
            model: normalizedModelId,
            savedUsd: paidCostUsd > 0 ? 0 : costs.savedCostUsd,
            isFree: paidCostUsd === 0,
            service: 'programming',
          })

          // Save usage to messages table (will also trigger aggregate_usage_on_message into usage_daily)
          const { error: insertErr } = await supabase.from('messages').insert({
            user_id: user.id,
            conversation_id: null,
            role: 'assistant',
            content: fullContent.slice(0, 1000), // compact excerpt
            model_id: normalizedModelId,
            input_tokens: inputTokens,
            output_tokens: outputTokens,
            cost_usd: paidCostUsd,
            latency_ms: latencyMs,
            finish_reason: finishReasonMeta,
          })

          if (insertErr && (insertErr.code === '23503' || insertErr.message?.includes('foreign key'))) {
            // Foreign key fallback: insert with model_id: null and directly upsert into usage_daily
            await supabase.from('messages').insert({
              user_id: user.id,
              conversation_id: null,
              role: 'assistant',
              content: fullContent.slice(0, 1000),
              model_id: null,
              input_tokens: inputTokens,
              output_tokens: outputTokens,
              cost_usd: paidCostUsd,
              latency_ms: latencyMs,
              finish_reason: finishReasonMeta,
            })
          }

          // Also directly ensure usage_daily is incremented
          try {
            const today = new Date().toISOString().split('T')[0]
            const { data: existingUd } = await supabase
              .from('usage_daily')
              .select('id, message_count, input_tokens, output_tokens, total_cost_usd')
              .eq('user_id', user.id)
              .eq('model_id', normalizedModelId)
              .eq('date', today)
              .maybeSingle()

            if (existingUd) {
              await supabase.from('usage_daily').update({
                message_count: (existingUd.message_count || 0) + 1,
                input_tokens: (existingUd.input_tokens || 0) + inputTokens,
                output_tokens: (existingUd.output_tokens || 0) + outputTokens,
                total_cost_usd: (existingUd.total_cost_usd || 0) + paidCostUsd,
              }).eq('id', existingUd.id)
            } else {
              await supabase.from('usage_daily').insert({
                user_id: user.id,
                model_id: normalizedModelId,
                date: today,
                message_count: 1,
                input_tokens: inputTokens,
                output_tokens: outputTokens,
                total_cost_usd: paidCostUsd,
              })
            }
          } catch (udErr) {
            console.error('[programing-completion] usage_daily upsert error:', udErr)
          }

          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'done', inputTokens, outputTokens })}\n\n`))
          controller.enqueue(encoder.encode('data: [DONE]\n\n'))
        } catch (err) {
          console.error('[programing-completion] stream error:', err)
          controller.enqueue(
            encoder.encode(`data: ${JSON.stringify({ type: 'error', error: String(err) })}\n\n`)
          )
        } finally {
          controller.close()
        }
      },
    })

    return new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
      },
    })
  } catch (error) {
    console.error('Programming completion API error:', error)
    return new Response(JSON.stringify({ error: 'AI service unavailable' }), { status: 503 })
  }
}
