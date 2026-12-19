/**
 * 雲端即時語音辨識（Soniox Real-time WebSocket API，stt-rt-v6）
 * - 支援中／越／英等多語自動辨識、講者分離（diarization）
 * - 瀏覽器以後端發的臨時金鑰直連，正式金鑰不落到前端
 * 文件：https://docs.soniox.com/api-reference/stt/websocket-api
 */

export interface SpeechToken {
  configured: boolean
  token?: string
}

const WS_URL = 'wss://stt-rt.soniox.com/transcribe-websocket'
const MODEL = 'stt-rt-v6'

// 訪客（免登入）取 token 時要帶 x-meeting-guest；由訪客頁設定
let tokenHeaders: Record<string, string> = {}
export function setSpeechTokenHeaders(h: Record<string, string>) { tokenHeaders = h }

export async function fetchSpeechToken(): Promise<SpeechToken> {
  try {
    const res = await fetch('/api/meeting/speech-token', { cache: 'no-store', headers: tokenHeaders })
    if (!res.ok) return { configured: false }
    return await res.json()
  } catch (e) {
    console.warn('[CloudSpeech] Failed to fetch token:', e)
    return { configured: false }
  }
}

export interface SpeechController {
  stop: () => Promise<void>
  setMaxSpeakers?: (max: number) => void
}

type Token = { text: string; is_final?: boolean; speaker?: string; language?: string; start_ms?: number; end_ms?: number }
type Msg = { tokens?: Token[]; finished?: boolean; error_code?: number; error_message?: string }

const APP_TO_SONIOX: Record<string, string> = { 'zh-TW': 'zh', vi: 'vi', en: 'en' }
const VI_CHAR_REGEX = /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i
const ZH_CHAR_REGEX = /[一-龥]/
const SENTENCE_END = /[。！？!?.…]\s*$/
// 沒有新文字超過此時間就把累積的句子送出
const FLUSH_IDLE_MS = 1500
const MAX_LINE_CHARS = 240

export async function startCloudRecognition(options: {
  token: string
  mode: 'online' | 'in_person'
  maxSpeakers?: number
  /** 辨識語言（app 代碼 zh-TW / vi / en），第一個為主要語言 */
  languages: string[]
  /** 專有名詞（門市、產品、人名等），提高辨識正確率 */
  terms?: string[]
  /** 會議背景說明 */
  contextText?: string
  onRecognized: (text: string, speakerLabel?: string, detectedLang?: string) => void
  onInterim?: (text: string, speakerLabel?: string) => void
  onError?: (err: unknown) => void
}): Promise<SpeechController> {
  const diarize = options.mode === 'in_person'
  const langs = options.languages.filter(l => APP_TO_SONIOX[l])
  if (!langs.length) langs.push('zh-TW')
  const primaryLang = langs[0]
  const terms = Array.from(new Set((options.terms ?? []).map(t => t.trim()).filter(t => t && t.length <= 40))).slice(0, 300)

  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 },
  })

  const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
  const ctx = new AudioCtx()
  const source = ctx.createMediaStreamSource(stream)
  const processor = ctx.createScriptProcessor(4096, 1, 1)
  const mute = ctx.createGain()
  mute.gain.value = 0

  const ws = new WebSocket(WS_URL, ['soniox-api-key', options.token])
  ws.binaryType = 'arraybuffer'

  let stopped = false
  let finished = false
  let flushTimer: ReturnType<typeof setTimeout> | null = null
  let buf: { text: string; speaker?: string; lang?: string } | null = null

  const toAppLang = (code?: string, text?: string): string => {
    if (text && VI_CHAR_REGEX.test(text)) return 'vi'
    if (text && ZH_CHAR_REGEX.test(text)) return 'zh-TW'
    if (code?.startsWith('zh')) return 'zh-TW'
    if (code?.startsWith('vi')) return 'vi'
    if (code?.startsWith('en')) return 'en'
    return primaryLang
  }
  const label = (sp?: string) => (diarize && sp ? `講者 ${sp}` : undefined)

  const flush = () => {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null }
    if (!buf) return
    const text = buf.text.trim()
    const b = buf
    buf = null
    if (text) options.onRecognized(text, label(b.speaker), toAppLang(b.lang, text))
  }

  const releaseAudio = () => {
    try { processor.disconnect() } catch {}
    try { source.disconnect() } catch {}
    try { mute.disconnect() } catch {}
    stream.getTracks().forEach(t => t.stop())
    void ctx.close().catch(() => {})
  }

  const fail = (err: unknown) => {
    if (stopped) return
    stopped = true
    flush()
    releaseAudio()
    try { ws.close() } catch {}
    options.onError?.(err)
  }

  // Float32 → 16-bit PCM，連線開啟後才送
  processor.onaudioprocess = (e) => {
    if (stopped || ws.readyState !== WebSocket.OPEN) return
    const input = e.inputBuffer.getChannelData(0)
    const pcm = new Int16Array(input.length)
    for (let i = 0; i < input.length; i++) {
      const s = Math.max(-1, Math.min(1, input[i]))
      pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff
    }
    ws.send(pcm.buffer)
  }

  ws.onmessage = (ev) => {
    let msg: Msg
    try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : new TextDecoder().decode(ev.data)) } catch { return }
    if (msg.error_code) {
      console.warn('[CloudSpeech] error:', msg.error_code, msg.error_message)
      fail(msg.error_message || `error ${msg.error_code}`)
      return
    }
    let interim = ''
    let interimSpeaker: string | undefined
    for (const tk of msg.tokens ?? []) {
      if (!tk.text || /^<\w+>$/.test(tk.text)) continue
      if (!tk.is_final) {
        interim += tk.text
        interimSpeaker = tk.speaker ?? interimSpeaker
        continue
      }
      // 換講者或換語言就先把前一句送出
      if (buf && ((diarize && tk.speaker && buf.speaker && tk.speaker !== buf.speaker) ||
                  (tk.language && buf.lang && tk.language !== buf.lang))) flush()
      if (!buf) buf = { text: '', speaker: tk.speaker, lang: tk.language }
      buf.text += tk.text
      if (!buf.speaker && tk.speaker) buf.speaker = tk.speaker
      if (!buf.lang && tk.language) buf.lang = tk.language
      if (SENTENCE_END.test(buf.text) && buf.text.trim().length >= 8) flush()
      else if (buf && buf.text.length >= MAX_LINE_CHARS) flush()
    }
    if (buf) {
      if (flushTimer) clearTimeout(flushTimer)
      flushTimer = setTimeout(flush, FLUSH_IDLE_MS)
    }
    const pending = ((buf?.text ?? '') + interim).trim()
    options.onInterim?.(pending, label(interimSpeaker ?? buf?.speaker))
    if (msg.finished) {
      finished = true
      flush()
      if (!stopped) fail('session finished')
    }
  }

  ws.onclose = (ev) => { if (!stopped) fail(`closed ${ev.code} ${ev.reason}`) }
  ws.onerror = () => { if (!stopped) fail('websocket error') }

  await new Promise<void>((resolve, reject) => {
    const to = setTimeout(() => reject(new Error('Soniox 連線逾時')), 10000)
    ws.onopen = () => {
      clearTimeout(to)
      ws.send(JSON.stringify({
        model: MODEL,
        audio_format: 'pcm_s16le',
        sample_rate: ctx.sampleRate,
        num_channels: 1,
        language_hints: langs.map(l => APP_TO_SONIOX[l]),
        enable_language_identification: langs.length > 1,
        enable_speaker_diarization: diarize,
        context: {
          general: [{ key: 'domain', value: '茶飲餐飲連鎖企業內部會議' }],
          ...(options.contextText ? { text: options.contextText.slice(0, 4000) } : {}),
          ...(terms.length ? { terms } : {}),
        },
      }))
      resolve()
    }
  }).catch(e => { stopped = true; releaseAudio(); try { ws.close() } catch {}; throw e })

  source.connect(processor)
  processor.connect(mute)
  mute.connect(ctx.destination)
  if (ctx.state === 'suspended') void ctx.resume().catch(() => {})

  return {
    stop: async () => {
      if (stopped) return
      stopped = true
      try { processor.disconnect() } catch {}
      // 空字串表示音訊結束，等伺服器送完最後結果
      try { if (ws.readyState === WebSocket.OPEN) ws.send('') } catch {}
      await new Promise<void>(resolve => {
        const t0 = Date.now()
        const iv = setInterval(() => {
          if (finished || ws.readyState !== WebSocket.OPEN || Date.now() - t0 > 3000) { clearInterval(iv); resolve() }
        }, 100)
      })
      flush()
      releaseAudio()
      try { ws.close() } catch {}
    },
    setMaxSpeakers: () => {},
  }
}
