// 員工手機 App（ciaohome）Android 安裝檔下載連結，客服系統與訂房管理側欄共用。
// 檔案放在 Supabase Storage 公開 bucket app-releases，重新打包後覆蓋同一路徑即可，連結不變也不會過期。
// 上架 Google Play 後改成 Play 商店網址即可，各處連結會一起更新。
export const MOBILE_APP_ANDROID_URL =
  'https://ufmfapozswsczzlulurh.supabase.co/storage/v1/object/public/app-releases/android/ai-gate.apk'

// 目前固定連結上 APK 的版本（app 版本 + EAS build 號），重新打包上傳後一起更新。
export const MOBILE_APP_ANDROID_VERSION = '1.0.0 (10)'
