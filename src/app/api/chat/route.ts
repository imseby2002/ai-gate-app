import { NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { detectIntent, resolveModel, getProviderFromModel, calculateCost, isImageModel, isVideoModel, INTENT_CHAIN } from '@/lib/ai/router'
import { buildSystemPrompt, formatMessagesForContext } from '@/lib/ai/context-builder'
import { loadExpertContext } from '@/lib/experts/loader'
import { loadKnowledgeContext } from '@/lib/knowledge/context'
import { streamDeepSeek } from '@/lib/ai/providers/deepseek'
import { streamGemini } from '@/lib/ai/providers/gemini'
import { streamClaude } from '@/lib/ai/providers/claude'
import { streamPerplexity } from '@/lib/ai/providers/perplexity'
import { streamOpenRouter } from '@/lib/ai/providers/openrouter'
import { streamGroq } from '@/lib/ai/providers/groq'
import { streamCliProxy } from '@/lib/ai/providers/cli-proxy'
import { streamFreeLlm } from '@/lib/ai/providers/free-llm'
import { streamWithFallback, freeLlmFirst, FALLBACK_CHAINS, costForUsedModel, type Attempt } from '@/lib/ai/proxy-fallback'
import { calculateModelCosts, detectSourceChannel, cleanModelId, type SourceChannel } from '@/lib/ai/token-cost-tracker'
import { isChatModelAllowed, getChatDailyUsage } from '@/lib/ai/chat-policy'
import { getCompanyBillingContext } from '@/lib/company/billing-context'
import { getModuleEntitlements, planRequiredResponse } from '@/lib/module-plans/entitlements'
import { minPlanLabel } from '@/lib/module-plans/definitions'
import { checkEnterpriseCostAlert } from '@/lib/company/enterprise'
import { ENTERPRISE_TIER_DEFS } from '@/lib/company/enterprise-plans'
import { getBalance, deductCredits } from '@/lib/skills/billing'
import { priceFromCost } from '@/lib/marketing/billing'

export async function POST(req: NextRequest) {
  const supabase = await createClient()

  const { data: { user } } = await supabase.auth.getUser()
  if (!user) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 })
  }

  // Get user profile + subscription
  const { data: profile } = await supabase
    .from('profiles')
    .select('user_type, is_active, monthly_budget, company_id')
    .eq('id', user.id)
    .single()

  if (!profile?.is_active) {
    return new Response(JSON.stringify({ error: 'Account suspended' }), { status: 403 })
  }

  // CHAT 對付費客戶免費（不扣點、不檢查餘額），改以方案控制成本（lib/module-plans/definitions.ts）：
  // FREE 只開放免費／低價模型白名單（lib/ai/chat-policy.ts），各級有每日則數上限；
  // 專屬客製-企業版、公司開通 chat、內部帳號一律視同 MAX（不限則數、全部模型）。
  const isExternal = profile.user_type === 'external'
  const [companyCtx, chatEnt] = isExternal
    ? await Promise.all([getCompanyBillingContext(user.id), getModuleEntitlements(user.id, 'chat')])
    : [null, null]
  const chatRestricted = !!chatEnt && !chatEnt.features.allModels
  // 已指定等級的企業版：CHAT 依實際成本 × 該級倍率從點數池扣點；點數用完先擋下
  const enterpriseTier = companyCtx?.enterprise ? companyCtx.enterpriseTier : null
  if (companyCtx && enterpriseTier && (await getBalance(user.id, companyCtx.companyId)) <= 0) {
    return new Response(JSON.stringify({ error: 'insufficient_credits' }), { status: 402 })
  }
  if (chatEnt && chatEnt.features.dailyMessageLimit !== Infinity) {
    // FREE 的公司成員沿用既有的每日 100 則（CHAT_DAILY_LIMIT.company）
    const limitOverride = chatEnt.plan === 'free' ? undefined : chatEnt.features.dailyMessageLimit
    const { used, limit } = await getChatDailyUsage(supabase, user.id, !!profile.company_id, limitOverride)
    if (used >= limit) {
      return new Response(JSON.stringify({ error: 'daily_limit_reached', limit }), { status: 429 })
    }
  }

  const body = await req.json()
  const {
    conversationId,
    assistantId,
    modelOverride,
    message,
    imageBase64,
  } = body as {
    conversationId?: string
    assistantId?: string
    modelOverride?: string
    message: string
    imageBase64?: string
  }

  if (!message?.trim() && !imageBase64) {
    return new Response(JSON.stringify({ error: 'Message required' }), { status: 400 })
  }

  // Load assistant + files + expert knowledge if provided (must belong to current user)
  let assistant = null
  let assistantFiles: Array<{ extracted_text: string | null; file_name: string }> = []
  let expertContext = ''

  if (assistantId) {
    if (chatEnt && !chatEnt.features.ragAssistants) {
      return planRequiredResponse(`RAG 助理需 ${minPlanLabel('chat', f => f.ragAssistants)}方案`, chatEnt.plan)
    }
    const { data: asst } = await supabase
      .from('assistants')
      .select('*')
      .eq('id', assistantId)
      .eq('user_id', user.id)
      .single()
    if (!asst) {
      return new Response(JSON.stringify({ error: 'Assistant not found' }), { status: 404 })
    }
    assistant = asst

    const { data: files } = await supabase
      .from('assistant_files')
      .select('file_name, extracted_text, processing_status')
      .eq('assistant_id', assistantId)
      .eq('processing_status', 'done')
    assistantFiles = files ?? []

    if (asst.expert_ids?.length) {
      expertContext = await loadExpertContext(asst.expert_ids)
    }

    // 公司知識庫（knowledge_docs，全公司共用）
    if (asst.knowledge_doc_ids?.length) {
      const knowledgeContext = await loadKnowledgeContext(asst.knowledge_doc_ids, 150_000)
      if (knowledgeContext) expertContext = expertContext ? `${expertContext}\n\n${knowledgeContext}` : knowledgeContext
    }
  }

  // Detect intent + resolve model
  const intent = detectIntent(message, !!imageBase64, assistant?.routing_tags ?? undefined)
  // 付費客戶只能指定免費／低價模型；指定其他模型時改走自動路由
  const allowedModelOverride = chatRestricted && !isChatModelAllowed(modelOverride) ? undefined : modelOverride
  const assistantModel = assistant?.default_model
  const allowedAssistantModel = chatRestricted && !isChatModelAllowed(assistantModel) ? undefined : assistantModel
  const modelId = resolveModel(intent, allowedModelOverride ?? allowedAssistantModel)
  const provider = getProviderFromModel(modelId)

  // Reject image/video models in chat endpoint (before any writes)
  if (isImageModel(modelId) || isVideoModel(modelId)) {
    return new Response(
      JSON.stringify({ error: 'Use /api/image/generate or /api/video/generate for media generation' }),
      { status: 400 }
    )
  }

  // Load conversation history (must belong to current user)
  let conversationMessages: Array<{ role: string; content: string }> = []
  let activeConversationId = conversationId

  if (conversationId) {
    const { data: conv } = await supabase
      .from('conversations')
      .select('id')
      .eq('id', conversationId)
      .eq('user_id', user.id)
      .single()
    if (!conv) {
      return new Response(JSON.stringify({ error: 'Conversation not found' }), { status: 404 })
    }

    // Latest 20 messages in chronological order
    const { data: msgs } = await supabase
      .from('messages')
      .select('role, content')
      .eq('conversation_id', conversationId)
      .order('created_at', { ascending: false })
      .limit(20)
    conversationMessages = (msgs ?? []).reverse()
  } else {
    // Create new conversation
    const title = message.trim().slice(0, 60) || '圖片對話'
    const { data: newConv } = await supabase
      .from('conversations')
      .insert({
        user_id: user.id,
        assistant_id: assistantId ?? null,
        title,
      })
      .select('id')
      .single()
    if (!newConv?.id) {
      return new Response(JSON.stringify({ error: 'Failed to create conversation' }), { status: 500 })
    }
    activeConversationId = newConv.id
  }

  // Build system prompt (with optional expert knowledge)
  const systemPrompt = buildSystemPrompt(assistant, assistantFiles as Parameters<typeof buildSystemPrompt>[1], expertContext || undefined)
  const formattedMessages = formatMessagesForContext([
    ...conversationMessages,
    { role: 'user', content: message }
  ])

  // Save user message first
  const { data: userMsg } = await supabase
    .from('messages')
    .insert({
      conversation_id: activeConversationId,
      user_id: user.id,
      role: 'user',
      content: message,
    })
    .select('id')
    .single()

  // Update conversation updated_at
  if (activeConversationId) {
    await supabase
      .from('conversations')
      .update({ updated_at: new Date().toISOString(), model_id: modelId })
      .eq('id', activeConversationId)
  }

  const startTime = Date.now()

  try {
    // Stream from appropriate provider
    let streamResult
    // Actual model used for cost tracking (fallback chain may pick a different one)
    let effectiveModelId = modelId
    let effectiveChannel: SourceChannel = 'direct'
    // 手動指定 Claude／Gemini／DeepSeek 時先走月租（CLIProxy）與 FreeLLM，實際用到免費通道就改記成免費
    const onSubscriptionUsed = (a: Attempt) => {
      if (a.via === 'cli-proxy') { effectiveModelId = `cliproxy:${cleanModelId(a.model)}`; effectiveChannel = 'cliproxy' }
      else if (a.via === 'free-llm') { effectiveModelId = `freellm:${cleanModelId(a.model)}`; effectiveChannel = 'freellm' }
    }

    const chatParams = {
      modelId,
      messages: formattedMessages,
      systemPrompt: systemPrompt || undefined,
      maxTokens: 4096,
    }

    // ── Proxy fallback chain (free first, paid last) ─────────────────────────
    // analysis／legal 鏈的最後一步是付費的 Claude Sonnet，付費客戶改走 finance 鏈（最後一步為 DeepSeek）
    const baseChain = !allowedModelOverride ? INTENT_CHAIN[intent] : undefined
    const chainName = chatRestricted && (baseChain === 'analysis' || baseChain === 'legal') ? 'finance' : baseChain

    if (chainName && intent !== 'vision') {
      // Use fallback chain: FreeLLM → CLI Proxy → 其餘免費通道 → Direct paid API
      const imageMimeType = imageBase64?.match(/^data:(image\/\w+);base64,/)?.[1] ?? 'image/jpeg'
      const imageInput = imageBase64
        ? { base64: imageBase64.replace(/^data:image\/\w+;base64,/, ''), mimeType: imageMimeType }
        : undefined
      // 自動選模型：FreeLLM → CLIProxy（月租）→ 其餘免費通道 → 付費 API
      const fallback = await streamWithFallback(freeLlmFirst(FALLBACK_CHAINS[chainName], !!imageInput), chatParams, imageInput)
      streamResult = fallback.stream
      const cId = cleanModelId(fallback.usedModel)
      if (fallback.usedVia === 'cli-proxy') {
        effectiveModelId = `cliproxy:${cId}`
      } else if (fallback.usedVia === 'free-llm') {
        effectiveModelId = `freellm:${cId}`
      } else {
        effectiveModelId = fallback.usedModel
      }
      effectiveChannel = detectSourceChannel(effectiveModelId, fallback.usedVia)
    } else if (provider === 'cli-proxy') {
      const cId = cleanModelId(modelId)
      streamResult = await streamCliProxy({ ...chatParams, modelId: cId })
      effectiveModelId = `cliproxy:${cId}`
      effectiveChannel = 'cliproxy'
    } else if (provider === 'free-llm') {
      const cId = cleanModelId(modelId)
      streamResult = await streamFreeLlm({ ...chatParams, modelId: cId })
      effectiveModelId = `freellm:${cId}`
      effectiveChannel = 'freellm'
    } else if (provider === 'google' || intent === 'vision') {
      // Vision or Google → direct Gemini (multimodal needs native support)
      // 有圖片時優先於其他 provider，避免圖片被丟棄
      effectiveChannel = 'direct'
      streamResult = await streamGemini({ ...chatParams, imageBase64 }, onSubscriptionUsed)
    } else if (provider === 'perplexity') {
      // Legal/web search → always direct Perplexity (needs real web)
      streamResult = await streamPerplexity(chatParams)
      effectiveChannel = 'direct'
    } else if (provider === 'deepseek') {
      effectiveChannel = 'direct'
      streamResult = await streamDeepSeek(chatParams, onSubscriptionUsed)
    } else if (provider === 'anthropic') {
      effectiveChannel = 'direct'
      streamResult = await streamClaude(chatParams, onSubscriptionUsed)
    } else if (provider === 'openrouter') {
      streamResult = await streamOpenRouter(chatParams)
      effectiveChannel = 'direct'
    } else if (provider === 'groq') {
      streamResult = await streamGroq(chatParams)
      effectiveChannel = 'groq'
    } else {
      // Final fallback: DeepSeek direct
      effectiveChannel = 'direct'
      streamResult = await streamDeepSeek({ ...chatParams, modelId: 'deepseek-chat' }, onSubscriptionUsed)
    }

    // Build streaming response + track usage after completion
    let fullContent = ''
    let inputTokens = 0
    let outputTokens = 0

    const stream = new ReadableStream({
      async start(controller) {
        const encoder = new TextEncoder()

        // Send metadata first
        controller.enqueue(encoder.encode(
          `data: ${JSON.stringify({ type: 'meta', conversationId: activeConversationId, modelId: effectiveModelId })}\n\n`
        ))

        try {
          for await (const part of streamResult.fullStream) {
            if (part.type === 'text-delta') {
              fullContent += part.text
              controller.enqueue(encoder.encode(
                `data: ${JSON.stringify({ type: 'delta', content: part.text })}\n\n`
              ))
            } else if (part.type === 'error') {
              throw part.error
            } else if (part.type === 'finish') {
              inputTokens = part.totalUsage?.inputTokens ?? 0
              outputTokens = part.totalUsage?.outputTokens ?? 0
            }
          }

          const { actualCostUsd, savedCostUsd, isFree } = calculateModelCosts(
            effectiveModelId,
            inputTokens,
            outputTokens,
            effectiveChannel
          )
          // 經 OpenRouter 的模型依每日比價的實際價格（含儲值手續費）計算；免費模型為 0
          const costUsd = effectiveModelId.startsWith('openrouter:')
            ? costForUsedModel(effectiveModelId, inputTokens, outputTokens)
            : isFree ? 0 : (actualCostUsd > 0 ? actualCostUsd : calculateCost(effectiveModelId, inputTokens, outputTokens))
          const latencyMs = Date.now() - startTime

          const finishReasonMeta = JSON.stringify({
            source: effectiveChannel,
            model: effectiveModelId,
            savedUsd: savedCostUsd,
            isFree,
          })

          // Save assistant message with graceful fallback for foreign key constraints
          const { error: insertErr } = await supabase.from('messages').insert({
            conversation_id: activeConversationId,
            user_id: user.id,
            role: 'assistant',
            content: fullContent,
            model_id: effectiveModelId,
            input_tokens: inputTokens,
            output_tokens: outputTokens,
            cost_usd: costUsd,
            latency_ms: latencyMs,
            finish_reason: finishReasonMeta,
          })

          if (insertErr && (insertErr.code === '23503' || insertErr.message?.includes('foreign key'))) {
            // Foreign key fallback if effectiveModelId isn't yet registered in ai_models table
            await supabase.from('messages').insert({
              conversation_id: activeConversationId,
              user_id: user.id,
              role: 'assistant',
              content: fullContent,
              model_id: null,
              input_tokens: inputTokens,
              output_tokens: outputTokens,
              cost_usd: costUsd,
              latency_ms: latencyMs,
              finish_reason: finishReasonMeta,
            })
          }

          if (companyCtx && enterpriseTier) {
            // 點數池扣點；先前已確認有餘額，單次超出時扣款失敗只記錄
            const points = priceFromCost(costUsd, ENTERPRISE_TIER_DEFS[enterpriseTier].multiplier)
            if (points > 0) {
              const r = await deductCredits(user.id, points, `CHAT ${effectiveModelId ?? ''}`.trim(), companyCtx.companyId)
              if (!r.ok) console.error('[chat] 企業點數池扣點失敗', { userId: user.id, companyId: companyCtx.companyId, points, reason: r.reason })
            }
          } else if (companyCtx?.enterprise) {
            // 未指定等級的舊企業版不扣點，但計入成本警示
            void checkEnterpriseCostAlert(companyCtx.companyId)
          }

          controller.enqueue(encoder.encode(
            `data: ${JSON.stringify({
              type: 'done',
              conversationId: activeConversationId,
              modelId: effectiveModelId,
              inputTokens,
              outputTokens,
              costUsd,
              latencyMs,
            })}\n\n`
          ))
          controller.enqueue(encoder.encode('data: [DONE]\n\n'))
        } catch (err) {
          console.error(`[chat] stream error (model=${effectiveModelId}):`, err)
          controller.enqueue(encoder.encode(
            `data: ${JSON.stringify({ type: 'error', error: String(err) })}\n\n`
          ))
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
    console.error('Chat API error:', error)
    return new Response(JSON.stringify({ error: 'AI service unavailable' }), { status: 503 })
  }
}
