import { streamText } from 'ai'
import type { ChatParams } from './deepseek'
import { subscriptionFirstModel, type Attempt } from '../proxy-fallback'

const MODEL_MAP: Record<string, string> = {
  'gemini-2.0-flash':          'gemini-2.5-flash',
  'gemini-2.0-flash-thinking': 'gemini-2.5-flash',
  'gemini-2.0-flash-vision':   'gemini-2.5-flash',
  'gemini-2.5-flash':          'gemini-2.5-flash',
}

// 先用 CLIProxy 月租額度，再 FreeLLM，最後才直連 Gemini API Key（含圖片；與 FALLBACK_CHAINS.vision 同樣先走 CLIProxy）
export async function streamGemini(params: ChatParams & { imageBase64?: string; imageMimeType?: string }, onUsed?: (attempt: Attempt) => void) {
  const geminiModel = MODEL_MAP[params.modelId] ?? 'gemini-2.5-flash'
  const maxOut = params.maxTokens ?? 4096

  const baseMessages = params.systemPrompt
    ? [{ role: 'system' as const, content: params.systemPrompt }, ...params.messages]
    : params.messages

  if (params.imageBase64) {
    const lastMsg = baseMessages[baseMessages.length - 1]
    if (lastMsg.role === 'user') {
      const prior = baseMessages.slice(0, -1)
      const imageData = params.imageBase64.replace(/^data:image\/\w+;base64,/, '')
      const mimeType = params.imageMimeType
        ?? params.imageBase64.match(/^data:(image\/\w+);base64,/)?.[1]
        ?? 'image/jpeg'

      const multiMessages = [
        ...prior,
        {
          role: 'user' as const,
          content: [
            { type: 'text' as const, text: lastMsg.content as string },
            { type: 'image' as const, image: imageData, mimeType },
          ],
        },
      ]

      return streamText({
        model: subscriptionFirstModel('google', geminiModel, onUsed),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        messages: multiMessages as any,
        maxOutputTokens: maxOut,
      })
    }
  }

  return streamText({
    model: subscriptionFirstModel('google', geminiModel, onUsed),
    messages: baseMessages,
    maxOutputTokens: maxOut,
  })
}
