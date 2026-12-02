// LINE Messaging API 推播額度用完（HTTP 429）時的錯誤訊息與 LINE 官方帳號後台聊天網址。
// 後台「聊天」的一對一回覆不計入每月訊息額度，額度用完時請專員改用後台回覆。
// 前後端共用（客服工作台、手機收件夾依這段文字顯示「開啟 LINE 後台聊天」按鈕），不可 import 伺服器端模組。
export const LINE_QUOTA_ERROR = 'LINE 本月訊息額度已用完（429），超過 1 分鐘的回覆無法從這裡送出，請改用 LINE 官方帳號聊天回覆'
export const LINE_OA_CHAT_URL = 'https://chat.line.biz/'
export const isLineQuotaError = (err: string | null | undefined) => !!err && err.includes('LINE 本月訊息額度已用完')
