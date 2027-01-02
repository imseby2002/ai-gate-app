// CLIProxy 生圖（OpenAI 相容 /images/generations）：有可用的生圖模型就先用免費額度，失敗回 null 由呼叫端改走付費。
import { loadRoutePrefs } from './route-prefs'

const IMAGE_MODELS = ['gpt-image-2.6', 'gpt-image-2.5', 'gpt-image-2', 'gpt-image-1.5']
const SIZES: Record<string, string> = {
  '1:1': '1024x1024', '4:5': '1024x1536', '9:16': '1024x1536', '16:9': '1536x1024',
}
const TIMEOUT_MS = 120_000

export interface CliProxyImage { bytes: Uint8Array; contentType: string; model: string }

export async function generateImageViaCliProxy(prompt: string, aspectRatio = '1:1'): Promise<CliProxyImage | null> {
  const baseURL = process.env.CLI_PROXY_API_URL ?? process.env.NEXT_PUBLIC_CLI_PROXY_API_URL
  if (!baseURL) return null
  const listed = (await loadRoutePrefs())?.cliProxyModels ?? []
  const model = IMAGE_MODELS.find(m => listed.includes(m))
  if (!model) return null
  try {
    const res = await fetch(`${baseURL.replace(/\/$/, '')}/images/generations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.CLI_PROXY_API_KEY ?? 'no-key'}` },
      body: JSON.stringify({ model, prompt, n: 1, size: SIZES[aspectRatio] ?? SIZES['1:1'] }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (!res.ok) { console.warn('[cli-proxy-image]', model, res.status); return null }
    const data = await res.json() as { data?: { b64_json?: string; url?: string }[] }
    const item = data.data?.[0]
    if (item?.b64_json) return { bytes: Buffer.from(item.b64_json, 'base64'), contentType: 'image/png', model }
    if (item?.url) {
      const img = await fetch(item.url, { signal: AbortSignal.timeout(30_000) })
      if (!img.ok) return null
      return { bytes: new Uint8Array(await img.arrayBuffer()), contentType: img.headers.get('content-type') ?? 'image/png', model }
    }
    return null
  } catch (e) {
    console.warn('[cli-proxy-image] 失敗，改走付費：', e)
    return null
  }
}
