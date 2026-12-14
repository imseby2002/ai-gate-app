import { streamText } from 'ai'
import { subscriptionFirstModel, type Attempt } from '../proxy-fallback'

export interface ChatParams {
  modelId: string
  messages: Array<{ role: 'user' | 'assistant' | 'system'; content: string }>
  systemPrompt?: string
  maxTokens?: number
}

// 先用 CLIProxy 月租額度，再 FreeLLM，最後才直連 DeepSeek API Key
export async function streamDeepSeek(params: ChatParams, onUsed?: (attempt: Attempt) => void) {
  const modelName = params.modelId === 'deepseek-reasoner'
    ? 'deepseek-reasoner'
    : 'deepseek-chat'

  const messages = params.systemPrompt
    ? [{ role: 'system' as const, content: params.systemPrompt }, ...params.messages]
    : params.messages

  return streamText({
    model: subscriptionFirstModel('deepseek', modelName, onUsed),
    messages,
    maxOutputTokens: params.maxTokens ?? 4096,
  })
}
