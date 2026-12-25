// 會議 AI 用的模型（與逐字稿校正相同的備援鏈）
import { generateText } from 'ai'
import { createOpenAI } from '@ai-sdk/openai'
import { createChainModel, subscriptionFirstChain, type Attempt } from '@/lib/ai/proxy-fallback'

export type MeetingModel = { model: Parameters<typeof generateText>[0]['model']; modelId: string; channel: string }

export function getMeetingModel(): MeetingModel | null {
  if (process.env.CLI_PROXY_API_URL || process.env.NEXT_PUBLIC_CLI_PROXY_API_URL
    || (process.env.FREE_LLM_API_KEY && (process.env.FREE_LLM_URL || process.env.NEXT_PUBLIC_FREE_LLM_URL))
    || process.env.DEEPSEEK_API_KEY?.trim() || process.env.OPENROUTER_API_KEY
    || process.env.GOOGLE_AI_API_KEY || process.env.GOOGLE_GENERATIVE_AI_API_KEY || process.env.GEMINI_API_KEY) {
    const inst: MeetingModel = { model: null as unknown as MeetingModel['model'], modelId: 'deepseek-chat', channel: 'deepseek' }
    inst.model = createChainModel([
      ...subscriptionFirstChain('deepseek', 'deepseek-chat'),
      { via: 'openrouter', model: 'deepseek/deepseek-chat' },
      { via: 'direct', provider: 'google', model: 'gemini-2.5-flash' },
    ], (a: Attempt) => {
      if (a.via === 'cli-proxy') { inst.modelId = `cliproxy:${a.model}`; inst.channel = 'cliproxy' }
      else if (a.via === 'free-llm') { inst.modelId = `freellm:${a.model}`; inst.channel = 'freellm' }
      else if (a.via === 'openrouter') { inst.modelId = a.model; inst.channel = 'openrouter' }
      else if (a.via === 'direct') { inst.modelId = a.model; inst.channel = a.provider === 'google' ? 'google' : 'deepseek' }
    })
    return inst
  }
  if (process.env.OPENAI_API_KEY) {
    return { model: createOpenAI({ apiKey: process.env.OPENAI_API_KEY })('gpt-4o-mini'), modelId: 'gpt-4o-mini', channel: 'openai' }
  }
  return null
}
