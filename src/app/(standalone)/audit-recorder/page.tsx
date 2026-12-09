'use client'

import { useState, useRef, useEffect, useCallback } from 'react'
import Link from 'next/link'
import {
  Video, Camera, Square, Circle, Download, RefreshCw,
  ArrowLeft, SwitchCamera, Settings2, CheckCircle2, AlertCircle,
  Store, CloudUpload, Cloud
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'

type Res = { label: string; width: number; height: number; bitrate: number }

const RES_OPTIONS: Res[] = [
  { label: '480p 省空間', width: 854, height: 480, bitrate: 1_000_000 },
  { label: '720p 建議', width: 1280, height: 720, bitrate: 2_500_000 },
  { label: '1080p 高畫質', width: 1920, height: 1080, bitrate: 5_000_000 },
]

function pad(n: number) { return String(n).padStart(2, '0') }
function stamp() {
  const d = new Date()
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
}

export default function AuditRecorderPage() {
  const [resIdx, setResIdx] = useState(1) // 預設 720p
  const [facing, setFacing] = useState<'environment' | 'user'>('environment')
  const [ready, setReady] = useState(false)
  const [recording, setRecording] = useState(false)
  const [elapsed, setElapsed] = useState(0)
  const [error, setError] = useState('')
  const [saved, setSaved] = useState('')

  // 上傳到系統
  const [uploadOn, setUploadOn] = useState(true)
  const [store, setStore] = useState('')
  const [stores, setStores] = useState<string[]>([])
  const [uploading, setUploading] = useState(false)
  const [uploadMsg, setUploadMsg] = useState('')

  const videoRef = useRef<HTMLVideoElement>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const recorderRef = useRef<MediaRecorder | null>(null)
  const chunksRef = useRef<BlobPart[]>([])
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null)

  const res = RES_OPTIONS[resIdx]

  useEffect(() => {
    fetch('/api/inv/stores').then(r => r.ok ? r.json() : null).then(d => {
      if (d?.stores?.length) { setStores(d.stores); setStore(d.stores[0]) }
    }).catch(() => {})
  }, [])

  const uploadBlob = async (blob: Blob, filename: string, kind: 'video' | 'photo') => {
    if (!uploadOn) return
    setUploading(true)
    setUploadMsg('上傳到系統中…')
    try {
      const fd = new FormData()
      fd.append('file', blob, filename)
      fd.append('kind', kind)
      fd.append('store', store || 'unknown')
      const res = await fetch('/api/audit/recordings', { method: 'POST', body: fd })
      const data = await res.json().catch(() => ({}))
      if (res.ok && data.ok) {
        setUploadMsg(`已上傳系統：${filename}`)
      } else {
        setUploadMsg(`上傳失敗：${data.error ?? res.status}（已存手機）`)
      }
    } catch (e: any) {
      setUploadMsg(`上傳失敗：${e?.message ?? '網路錯誤'}（已存手機）`)
    } finally {
      setUploading(false)
      setTimeout(() => setUploadMsg(''), 5000)
    }
  }

  const stopStream = useCallback(() => {
    streamRef.current?.getTracks().forEach(t => t.stop())
    streamRef.current = null
  }, [])

  const startStream = useCallback(async () => {
    setError('')
    setReady(false)
    stopStream()
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: true,
        video: {
          facingMode: { ideal: facing },
          width: { ideal: res.width },
          height: { ideal: res.height },
        },
      })
      streamRef.current = stream
      if (videoRef.current) {
        videoRef.current.srcObject = stream
        await videoRef.current.play().catch(() => {})
      }
      setReady(true)
    } catch (e: any) {
      setError(e?.message || '無法開啟相機，請確認已授權相機與麥克風權限。')
    }
  }, [facing, res.width, res.height, stopStream])

  useEffect(() => {
    startStream()
    return () => {
      if (timerRef.current) clearInterval(timerRef.current)
      stopStream()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [facing, resIdx])

  const pickMime = () => {
    const cands = ['video/mp4;codecs=h264', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm']
    for (const m of cands) {
      if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(m)) return m
    }
    return ''
  }

  const saveBlob = (blob: Blob, filename: string) => {
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 2000)
    setSaved(filename)
    setTimeout(() => setSaved(''), 3500)
  }

  const startRecording = () => {
    if (!streamRef.current) return
    const mime = pickMime()
    const ext = mime.includes('mp4') ? 'mp4' : 'webm'
    chunksRef.current = []
    try {
      const rec = new MediaRecorder(streamRef.current, {
        mimeType: mime || undefined,
        videoBitsPerSecond: res.bitrate,
      })
      rec.ondataavailable = ev => { if (ev.data.size > 0) chunksRef.current.push(ev.data) }
      rec.onstop = () => {
        const blob = new Blob(chunksRef.current, { type: mime || 'video/webm' })
        const fn = `巡檢錄影_${store || 'NA'}_${res.height}p_${stamp()}.${ext}`
        saveBlob(blob, fn)
        uploadBlob(blob, fn, 'video')
      }
      rec.start(1000)
      recorderRef.current = rec
      setRecording(true)
      setElapsed(0)
      timerRef.current = setInterval(() => setElapsed(e => e + 1), 1000)
    } catch (e: any) {
      setError(e?.message || '錄影啟動失敗')
    }
  }

  const stopRecording = () => {
    recorderRef.current?.stop()
    recorderRef.current = null
    setRecording(false)
    if (timerRef.current) { clearInterval(timerRef.current); timerRef.current = null }
  }

  const takePhoto = () => {
    const v = videoRef.current
    if (!v || !v.videoWidth) return
    const canvas = document.createElement('canvas')
    canvas.width = v.videoWidth
    canvas.height = v.videoHeight
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.drawImage(v, 0, 0, canvas.width, canvas.height)
    canvas.toBlob(b => {
      if (!b) return
      const fn = `巡檢照片_${store || 'NA'}_${stamp()}.jpg`
      saveBlob(b, fn)
      uploadBlob(b, fn, 'photo')
    }, 'image/jpeg', 0.9)
  }

  const mmss = `${pad(Math.floor(elapsed / 60))}:${pad(elapsed % 60)}`

  return (
    <div className="max-w-2xl mx-auto px-4 py-5 space-y-4">
      {/* 標頭 */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Link href="/audit-inspection">
            <Button size="icon" variant="outline" className="h-8 w-8"><ArrowLeft className="h-4 w-4" /></Button>
          </Link>
          <div>
            <h1 className="text-lg font-bold flex items-center gap-1.5">
              <Video className="h-5 w-5 text-sky-600" /> 現場巡檢錄影
            </h1>
            <p className="text-[11px] text-muted-foreground">進店前開啟錄影・一鍵拍照・自動存檔</p>
          </div>
        </div>
      </div>

      {/* 門市 + 上傳系統 */}
      <Card className="p-3 space-y-2">
        <div className="flex items-center gap-2">
          <Store className="h-4 w-4 text-muted-foreground shrink-0" />
          <span className="text-xs text-muted-foreground shrink-0">門市</span>
          <input
            list="rec-stores"
            value={store}
            onChange={e => setStore(e.target.value)}
            placeholder="輸入或選擇門市"
            className="flex-1 min-w-0 font-bold text-sm bg-transparent outline-none border-b"
          />
          <datalist id="rec-stores">
            {stores.map(s => <option key={s} value={s} />)}
          </datalist>
        </div>
        <button
          onClick={() => setUploadOn(v => !v)}
          className={`w-full flex items-center justify-center gap-1.5 text-xs py-1.5 rounded-lg border transition-all ${
            uploadOn ? 'border-emerald-400 bg-emerald-50 text-emerald-700 dark:bg-emerald-950/30 dark:text-emerald-300' : 'border-border text-muted-foreground'
          }`}
        >
          {uploadOn ? <CloudUpload className="h-3.5 w-3.5" /> : <Cloud className="h-3.5 w-3.5" />}
          {uploadOn ? '錄完／拍完自動上傳系統（＋存手機）' : '僅存手機，不上傳系統'}
        </button>
      </Card>

      {/* 解析度 / 鏡頭設定 */}
      <Card className="p-3 space-y-2">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-muted-foreground">
          <Settings2 className="h-3.5 w-3.5" /> 影片解析度（控制存檔大小）
        </div>
        <div className="grid grid-cols-3 gap-2">
          {RES_OPTIONS.map((r, i) => (
            <button
              key={r.label}
              disabled={recording}
              onClick={() => setResIdx(i)}
              className={`p-2 rounded-lg border text-xs font-medium transition-all disabled:opacity-40 ${
                i === resIdx ? 'border-sky-500 bg-sky-500/10 text-sky-700 dark:text-sky-300' : 'border-border bg-card hover:bg-muted/50'
              }`}
            >
              {r.label}
              <div className="text-[10px] text-muted-foreground mt-0.5">{r.width}×{r.height}</div>
            </button>
          ))}
        </div>
        <button
          disabled={recording}
          onClick={() => setFacing(f => f === 'environment' ? 'user' : 'environment')}
          className="w-full flex items-center justify-center gap-1.5 text-xs py-1.5 rounded-lg border hover:bg-muted/50 disabled:opacity-40"
        >
          <SwitchCamera className="h-3.5 w-3.5" />
          {facing === 'environment' ? '後鏡頭（環境）' : '前鏡頭（自拍）'} ・ 點擊切換
        </button>
      </Card>

      {/* 預覽畫面 */}
      <Card className="relative overflow-hidden bg-black aspect-[3/4] sm:aspect-video flex items-center justify-center">
        <video ref={videoRef} playsInline muted className="w-full h-full object-cover" />
        {!ready && !error && (
          <div className="absolute inset-0 flex flex-col items-center justify-center text-white/80 gap-2">
            <RefreshCw className="h-6 w-6 animate-spin" />
            <span className="text-xs">開啟相機中…</span>
          </div>
        )}
        {error && (
          <div className="absolute inset-0 flex flex-col items-center justify-center text-center p-6 text-white gap-2 bg-black/70">
            <AlertCircle className="h-7 w-7 text-red-400" />
            <span className="text-xs leading-relaxed">{error}</span>
            <Button size="sm" variant="secondary" className="mt-2 h-8 text-xs" onClick={startStream}>重試</Button>
          </div>
        )}
        {recording && (
          <div className="absolute top-3 left-3 flex items-center gap-1.5 bg-red-600 text-white text-xs font-bold px-2.5 py-1 rounded-full shadow">
            <Circle className="h-2.5 w-2.5 fill-white animate-pulse" /> REC {mmss}
          </div>
        )}
        <div className="absolute top-3 right-3 bg-black/50 text-white text-[10px] px-2 py-0.5 rounded-full">
          {res.height}p
        </div>
      </Card>

      {/* 操作按鈕 */}
      <div className="grid grid-cols-3 gap-3 items-center">
        <Button
          variant="outline"
          disabled={!ready}
          onClick={takePhoto}
          className="h-14 flex-col gap-0.5 text-xs"
        >
          <Camera className="h-5 w-5" /> 一鍵拍照
        </Button>

        {recording ? (
          <Button onClick={stopRecording} className="h-16 flex-col gap-0.5 text-sm bg-red-600 hover:bg-red-700 text-white">
            <Square className="h-6 w-6 fill-white" /> 停止並存檔
          </Button>
        ) : (
          <Button onClick={startRecording} disabled={!ready} className="h-16 flex-col gap-0.5 text-sm bg-sky-600 hover:bg-sky-700 text-white">
            <Circle className="h-6 w-6 fill-white" /> 開始錄影
          </Button>
        )}

        <div className="h-14 flex items-center justify-center text-[11px] text-muted-foreground text-center px-1">
          {recording ? '停止後自動下載存檔' : '錄完自動存入手機'}
        </div>
      </div>

      {/* 存檔提示 */}
      {saved && (
        <div className="flex items-center gap-2 text-xs text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-300 rounded-lg px-3 py-2">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          <span className="truncate">已存手機：{saved}</span>
          <Download className="h-3.5 w-3.5 ml-auto shrink-0" />
        </div>
      )}

      {/* 上傳系統提示 */}
      {uploadMsg && (
        <div className="flex items-center gap-2 text-xs text-sky-700 dark:text-sky-300 bg-sky-50 dark:bg-sky-950/40 border border-sky-300 rounded-lg px-3 py-2">
          {uploading ? <RefreshCw className="h-4 w-4 shrink-0 animate-spin" /> : <CloudUpload className="h-4 w-4 shrink-0" />}
          <span className="truncate">{uploadMsg}</span>
        </div>
      )}

      <p className="text-[11px] text-muted-foreground leading-relaxed">
        手機用 Chrome／Safari 開啟本頁，選單選「加到主畫面」即可當 App 使用，桌面圖示一點直接進入錄影。影片／照片會存到手機下載資料夾。
      </p>
    </div>
  )
}
