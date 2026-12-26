// 裝置識別（存在 localStorage，同瀏覽器/同裝置重登入沿用同一個 id）
const DEVICE_ID_KEY = 'ai_gate_device_id'

export function getOrCreateDeviceId(): string {
  if (typeof window === 'undefined') return ''
  let id = localStorage.getItem(DEVICE_ID_KEY)
  if (!id) {
    id = crypto.randomUUID()
    localStorage.setItem(DEVICE_ID_KEY, id)
  }
  return id
}

export { deviceLabelFromUA } from './label'
