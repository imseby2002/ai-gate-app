// HeyGen v3 主播模型（POST /v3/videos 的 engine.type；看 GET /v3/avatars/looks 的 supported_api_engines 決定可用哪些）
// 參數依官方文件 https://developers.heygen.com/docs/reference/create-video、/docs/models。
// 單價（美元／分鐘）：HeyGen 公開文件未列，取自使用者提供的 HeyGen API 價目表；Avatar V 未列價，暫以最高價計。
// 前後端共用，不含伺服器相依。

export type HeyGenEngine = 'avatar_iii' | 'avatar_iv' | 'heygen-avatar-6-turbo' | 'heygen-avatar-6' | 'avatar_v'

export const HEYGEN_ENGINES: { id: HeyGenEngine; label: string; usdPerMin: number }[] = [
  { id: 'avatar_iii', label: 'Avatar III', usdPerMin: 0.99 },
  { id: 'avatar_iv', label: 'Avatar IV', usdPerMin: 2.31 },
  { id: 'heygen-avatar-6-turbo', label: 'Avatar 6 Turbo', usdPerMin: 3.0 },
  { id: 'heygen-avatar-6', label: 'Avatar 6', usdPerMin: 6.0 },
  { id: 'avatar_v', label: 'Avatar V', usdPerMin: 6.0 },
]

/** Avatar III 的數位分身（digital_twin）較便宜 */
export const HEYGEN_DIGITAL_TWIN_III_USD_PER_MIN = 0.6

export function isHeyGenEngine(v: unknown): v is HeyGenEngine {
  return HEYGEN_ENGINES.some(e => e.id === v)
}

export function heygenUsdPerMin(engine: HeyGenEngine, avatarType?: string): number {
  if (engine === 'avatar_iii' && avatarType === 'digital_twin') return HEYGEN_DIGITAL_TWIN_III_USD_PER_MIN
  return HEYGEN_ENGINES.find(e => e.id === engine)?.usdPerMin ?? 6.0
}

/** 某個主播可用的模型；沒有回傳 supported_api_engines 時視為 Avatar III／IV 都可用 */
export function enginesForAvatar(supported?: string[] | null): HeyGenEngine[] {
  const list = (supported ?? []).filter(isHeyGenEngine)
  return list.length ? HEYGEN_ENGINES.map(e => e.id).filter(id => list.includes(id)) : ['avatar_iii', 'avatar_iv']
}
