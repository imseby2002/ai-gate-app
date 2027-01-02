'use client'

import { useState, useEffect, useRef } from 'react'
import { useTranslations, useLocale } from 'next-intl'
import EmailTracking from '@/components/marketing/EmailTracking'
import { usePlatformOwner } from '@/lib/auth/usePlatformOwner'
import {
  Search, Building2, MapPin, Phone, Play, Loader2,
  CheckCircle2, AlertCircle, XCircle, Plus, Trash2, ChevronDown, ChevronUp,
  Filter, Users, Map, Globe, Mic, Settings2, PhoneCall, GripVertical, Mail,
  Clock, Save, CalendarClock, MessageSquare, Sparkles, Wand2,
} from 'lucide-react'

// ─── Types ─────────────────────────────────────────────────────────────────────

type CollectSource = 'map' | 'facebook' | 'instagram' | 'tiktok' | 'youtube' | 'threads' | 'amazon' | 'shopee' | 'ios_android' | 'web'

interface ProspectSchedule {
  enabled: boolean
  mode: 'phone' | 'email' | 'both'   // 執行模式
  frequency: 'daily' | 'weekly' | 'monthly'
  hour: number
  minute: number
  weekday: number      // 0=日 1=一…6=六 (weekly用)
  monthDay: number     // 1-31 (monthly用)
  nextRunAt?: string
  lastRunAt?: string
}

const DEFAULT_SCHEDULE: ProspectSchedule = {
  enabled: false,
  mode: 'both',
  frequency: 'daily',
  hour: 8,
  minute: 0,
  weekday: 1,
  monthDay: 1,
}
type StepStatus = 'idle' | 'running' | 'done' | 'error'
type PhoneType = 'any' | 'mobile' | 'landline'

interface Branch {
  id: string; name: string; address: string; phone?: string; lat?: number; lng?: number
}

interface VoiceScript {
  id: string; name: string; text: string; voiceId: string
}

// 撥號後按鍵加入社群：digit → 通路加入連結
type JoinChannel = 'line' | 'whatsapp' | 'zalo'
type JoinTarget = 'personal' | 'group' | 'official'
interface KeyMapping {
  digit: string
  channel: JoinChannel
  target_type: JoinTarget
  join_url: string
  label?: string
}

interface RuleCondition {
  phoneType: PhoneType        // any / mobile(行動) / landline(座機)
  aiCategory: string          // '' = 任何
  minEmployees: number        // 0 = 不限
  maxEmployees: number        // 0 = 不限
  maxDistanceKm: number       // 0 = 不限
  customTag: string           // '' = 不限；關鍵字出現在名稱或原始分類即符合
}

interface RoutingRule {
  id: string
  name: string
  condition: RuleCondition
  scriptId: string            // '' = 不撥打
}

interface ProspectOrg {
  id: string; name: string; phone?: string; phoneNormalized?: string
  address?: string; lat?: number; lng?: number
  rawCategory?: string; aiCategory: string; employeeHint?: string
  rating?: number; website?: string; email?: string
  nearestBranch?: string; nearestBranchDistance?: number
  selected: boolean; filterReason?: string
  callStatus?: string        // 'called' | 'joined'（已撥/已加入標記，來自主檔）
  searchCount?: number       // 累計被搜尋到的次數
}

// 主檔(DB)列 → 前端 ProspectOrg
function dbRowToOrg(r: Record<string, any>): ProspectOrg {
  const raw = (r.raw ?? {}) as Partial<ProspectOrg>
  return {
    ...raw,
    id: r.id,
    name: r.name,
    phoneNormalized: r.phone_normalized ?? raw.phoneNormalized,
    address: r.address ?? raw.address,
    aiCategory: r.ai_category ?? raw.aiCategory ?? '',
    selected: r.selected ?? true,
    callStatus: r.call_status ?? undefined,
    searchCount: r.search_count ?? 1,
  } as ProspectOrg
}

interface EmailTemplate {
  id: string
  name: string
  subject: string
  body: string
}

interface EmailRule {
  id: string
  name: string         // 自訂分類名稱
  desc: string         // AI 分類依據描述
  templateId: string   // 套用哪個模板
  followupTemplateId?: string  // 追蹤信模板：寄給已寄過（未退信）的地址，每人只寄一次
  customTag: string    // 關鍵字篩選（名稱或原始分類含此字）
  minEmployees: number
  maxEmployees: number
}

// 簡訊模板／規則（結構比照 Email，但簡訊只有內容、沒有主旨）
interface SmsTemplate {
  id: string
  name: string
  body: string
}

interface SmsRule {
  id: string
  name: string
  desc: string
  templateId: string
  customTag: string
  minEmployees: number
  maxEmployees: number
}

// Zalo ZNS 範本變數對照：範本欄位名稱 → 內容樣板（支援 {name}、{phone}）
interface ZnsField {
  id: string
  key: string
  value: string
}

interface Config {
  keywords: string
  location: string
  sources: CollectSource[]
  collectLimit: number        // 蒐集筆數上限
  filterCriteria: string
  minEmployees: number
  distanceEnabled: boolean    // 距離篩選開關
  maxDistanceKm: number
  birdCallerId: string
  voiceScripts: VoiceScript[]
  routingRules: RoutingRule[]
  keyMappings: KeyMapping[]   // 撥號後按鍵加入社群
  emailTemplates: EmailTemplate[]
  emailRules: EmailRule[]
  smsTemplates: SmsTemplate[]
  smsRules: SmsRule[]
  zaloZnsFields: ZnsField[]
  zaloZnsFallbackText: string
  fromName: string
  fromEmail: string
}

// ─── Constants ─────────────────────────────────────────────────────────────────

type Translate = ReturnType<typeof useTranslations>

const CATEGORIES = [
  { id: 'factory',    emoji: '🏭' },
  { id: 'hotel',      emoji: '🏨' },
  { id: 'restaurant', emoji: '🍽️' },
  { id: 'financial',  emoji: '🏦' },
  { id: 'retail',     emoji: '🛍️' },
  { id: 'healthcare', emoji: '🏥' },
  { id: 'education',  emoji: '🎓' },
  { id: 'realestate', emoji: '🏠' },
  { id: 'logistics',  emoji: '🚚' },
  { id: 'other',      emoji: '📋' },
]
const catLabel = (t: Translate, id: string) => t.has(`cats.${id}`) ? t(`cats.${id}`) : id

const ELEVEN_VOICES = [
  { id: 'EXAVITQu4vr4xnSDxMaL', name: 'Sarah',     descKey: 'voice.mlFemale' },
  { id: 'TX3LPaxmHKxFdv7VOQHJ', name: 'Liam',      descKey: 'voice.mlMale' },
  { id: 'XB0fDUnXU5powFXDhCwa', name: 'Charlotte', descKey: 'voice.mlFemale' },
  { id: 'onwK4e9ZLuTAKqWW03F9', name: 'Daniel',    descKey: 'voice.brMale' },
  { id: 'pFZP5JQG7iQjIQuC4Bku', name: 'Lily',      descKey: 'voice.mlFemale' },
  { id: 'cgSgspJ2msm6clMCkdW9', name: 'Jessica',   descKey: 'voice.usFemale' },
]

const EMPTY_CONDITION: RuleCondition = {
  phoneType: 'any',
  aiCategory: '',
  minEmployees: 0,
  maxEmployees: 0,
  maxDistanceKm: 0,
  customTag: '',
}

function makeDefaultConfig(t: Translate): Config {
  return {
    keywords: '',
    location: '',
    sources: ['map'],
    collectLimit: 50,
    filterCriteria: '',
    minEmployees: 0,
    distanceEnabled: false,
    maxDistanceKm: 5,
    birdCallerId: '',
    voiceScripts: [
      { id: 'script-1', name: t('def.script'), text: t('def.scriptText'), voiceId: 'EXAVITQu4vr4xnSDxMaL' },
    ],
    routingRules: [],
    keyMappings: [],
    emailTemplates: [
      { id: 'email-1', name: t('def.template'), subject: '', body: '' },
    ],
    emailRules: [
      { id: 'erule-1', name: t('def.generalCustomer'), desc: t('def.generalCustomerDesc'), templateId: 'email-1', customTag: '', minEmployees: 0, maxEmployees: 0 },
    ],
    smsTemplates: [
      { id: 'sms-1', name: t('def.template'), body: '' },
    ],
    smsRules: [
      { id: 'srule-1', name: t('def.generalCustomer'), desc: t('def.generalCustomerDesc'), templateId: 'sms-1', customTag: '', minEmployees: 0, maxEmployees: 0 },
    ],
    zaloZnsFields: [],
    zaloZnsFallbackText: '',
    fromName: t('def.marketingTeam'),
    fromEmail: '',
  }
}

// ─── Helpers ───────────────────────────────────────────────────────────────────

/** Parse max employee count from hint like "50-100人" → 100 */
function parseMaxEmployees(hint?: string): number | null {
  if (!hint) return null
  const nums = hint.match(/\d+/g)
  if (!nums) return null
  return Math.max(...nums.map(Number))
}

/** Taiwan mobile: +8869xxxxxxxx */
function isMobile(phone?: string): boolean {
  return !!phone?.match(/^\+8869/)
}

// 這些詞視為 catch-all，不做關鍵字篩選（讓規則成為預設/兜底規則）
const CATCHALL_TAGS = ['其他', '其它', 'other', 'all', '全部', '預設', 'default', '其余', '剩余', '剩餘']
function isCatchAll(tag: string): boolean {
  return CATCHALL_TAGS.includes(tag.trim().toLowerCase())
}

function matchRule(org: ProspectOrg, rule: RoutingRule): boolean {
  const c = rule.condition
  // phone type
  if (c.phoneType === 'mobile' && !isMobile(org.phoneNormalized)) return false
  if (c.phoneType === 'landline' && (isMobile(org.phoneNormalized) || !org.phoneNormalized)) return false
  // ai category
  if (c.aiCategory && org.aiCategory !== c.aiCategory) return false
  // employees
  if (c.minEmployees > 0 || c.maxEmployees > 0) {
    const emp = parseMaxEmployees(org.employeeHint)
    if (emp !== null) {
      if (c.minEmployees > 0 && emp < c.minEmployees) return false
      if (c.maxEmployees > 0 && emp > c.maxEmployees) return false
    }
  }
  // distance
  if (c.maxDistanceKm > 0 && org.nearestBranchDistance != null && org.nearestBranchDistance > c.maxDistanceKm) return false
  // custom keyword (search in org name + rawCategory)
  // 若填「其他/other/all/全部/預設」視為 catch-all，不做關鍵字篩選
  if (c.customTag.trim() && !isCatchAll(c.customTag)) {
    const tag = c.customTag.trim().toLowerCase()
    const hay = `${org.name} ${org.rawCategory ?? ''}`.toLowerCase()
    if (!hay.includes(tag)) return false
  }
  return true
}

function conditionSummary(c: RuleCondition, t: Translate): string {
  const parts: string[] = []
  if (c.phoneType === 'mobile') parts.push(t('cond.mobile'))
  if (c.phoneType === 'landline') parts.push(t('cond.landline'))
  if (c.aiCategory) parts.push(catLabel(t, c.aiCategory))
  if (c.minEmployees > 0 && c.maxEmployees > 0) parts.push(t('cond.empRange', { min: c.minEmployees, max: c.maxEmployees }))
  else if (c.minEmployees > 0) parts.push(t('cond.empMin', { min: c.minEmployees }))
  else if (c.maxEmployees > 0) parts.push(t('cond.empMax', { max: c.maxEmployees }))
  if (c.maxDistanceKm > 0) parts.push(`≤${c.maxDistanceKm}km`)
  if (c.customTag.trim()) {
    parts.push(isCatchAll(c.customTag) ? t('cond.catchAll') : t('cond.keyword', { tag: c.customTag.trim() }))
  }
  return parts.length ? parts.join(' · ') : t('cond.all')
}

// ─── Section wrapper ────────────────────────────────────────────────────────────

function Section({ title, icon: Icon, open, onToggle, children }: {
  title: string; icon: React.ElementType; open: boolean
  onToggle: () => void; children: React.ReactNode
}) {
  return (
    <div className="border rounded-xl overflow-hidden">
      <button type="button" onClick={onToggle}
        className="w-full flex items-center justify-between px-4 py-3 bg-gray-50 hover:bg-gray-100 transition-colors">
        <div className="flex items-center gap-2 text-sm font-semibold text-gray-700">
          <Icon className="h-4 w-4 text-gray-500" />{title}
        </div>
        {open ? <ChevronUp className="h-4 w-4 text-gray-400" /> : <ChevronDown className="h-4 w-4 text-gray-400" />}
      </button>
      {open && <div className="p-4 space-y-4">{children}</div>}
    </div>
  )
}

// ─── Step indicator ─────────────────────────────────────────────────────────────

function StepBadge({ status, label }: { status: StepStatus; label: string }) {
  const styles: Record<StepStatus, string> = {
    idle: 'bg-gray-100 text-gray-500',
    running: 'bg-blue-50 text-blue-700',
    done: 'bg-green-50 text-green-700',
    error: 'bg-red-50 text-red-700',
  }
  const icons: Record<StepStatus, React.ReactNode> = {
    idle: <div className="h-3 w-3 rounded-full bg-gray-300" />,
    running: <Loader2 className="h-3 w-3 animate-spin" />,
    done: <CheckCircle2 className="h-3 w-3" />,
    error: <XCircle className="h-3 w-3" />,
  }
  return (
    <div className={`flex items-center gap-2 px-3 py-2 rounded-lg text-xs font-medium ${styles[status]}`}>
      {icons[status]}{label}
    </div>
  )
}

// ─── RoutingRuleEditor ──────────────────────────────────────────────────────────

function RoutingRuleEditor({
  rule,
  voiceScripts,
  onChange,
  onRemove,
  index,
}: {
  rule: RoutingRule
  voiceScripts: VoiceScript[]
  onChange: (patch: Partial<RoutingRule>) => void
  onRemove: () => void
  index: number
}) {
  const t = useTranslations('Prospect')
  const setC = (patch: Partial<RuleCondition>) =>
    onChange({ condition: { ...rule.condition, ...patch } })

  return (
    <div className="rounded-xl border bg-gray-50 overflow-hidden">
      {/* Header */}
      <div className="flex items-center gap-2 px-3 py-2 bg-white border-b">
        <GripVertical className="h-4 w-4 text-gray-300 flex-shrink-0" />
        <span className="text-[10px] font-bold text-gray-400 w-5">{index + 1}</span>
        <input
          value={rule.name}
          onChange={e => onChange({ name: e.target.value })}
          placeholder={t('rule.namePlaceholder')}
          className="flex-1 h-7 px-2 rounded-md border text-xs outline-none focus:ring-2 bg-white"
        />
        <button type="button" onClick={onRemove}
          className="p-1.5 rounded-lg hover:bg-red-50 text-gray-400 hover:text-red-500 transition-colors">
          <Trash2 className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Conditions */}
      <div className="p-3 grid grid-cols-2 gap-2">
        {/* Phone type */}
        <div className="col-span-2">
          <label className="block text-[10px] font-medium text-gray-500 mb-1">{t('rule.phoneType')}</label>
          <div className="flex gap-1">
            {([
              { val: 'any', label: t('rule.any') },
              { val: 'mobile', label: `📱 ${t('cond.mobile')}` },
              { val: 'landline', label: `☎️ ${t('cond.landline')}` },
            ] as { val: PhoneType; label: string }[]).map(opt => (
              <button
                key={opt.val}
                type="button"
                onClick={() => setC({ phoneType: opt.val })}
                className={`flex-1 py-1 rounded-md text-[11px] border transition-all ${
                  rule.condition.phoneType === opt.val
                    ? 'border-blue-400 bg-blue-50 text-blue-700 font-medium'
                    : 'border-gray-200 text-gray-500 hover:bg-gray-100'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        {/* AI Category */}
        <div className="col-span-2">
          <label className="block text-[10px] font-medium text-gray-500 mb-1">{t('rule.aiCategory')}</label>
          <select
            value={rule.condition.aiCategory}
            onChange={e => setC({ aiCategory: e.target.value })}
            className="w-full h-7 px-2 rounded-md border text-xs outline-none focus:ring-2 bg-white"
          >
            <option value="">{t('rule.anyCategory')}</option>
            {CATEGORIES.map(c => <option key={c.id} value={c.id}>{c.emoji} {catLabel(t, c.id)}</option>)}
          </select>
        </div>

        {/* Employee range */}
        <div>
          <label className="block text-[10px] font-medium text-gray-500 mb-1">{t('rule.minEmp')}</label>
          <input
            type="number" min={0}
            value={rule.condition.minEmployees}
            onChange={e => setC({ minEmployees: Number(e.target.value) })}
            className="w-full h-7 px-2 rounded-md border text-xs outline-none focus:ring-2 bg-white"
          />
        </div>
        <div>
          <label className="block text-[10px] font-medium text-gray-500 mb-1">{t('rule.maxEmp')}</label>
          <input
            type="number" min={0}
            value={rule.condition.maxEmployees}
            onChange={e => setC({ maxEmployees: Number(e.target.value) })}
            className="w-full h-7 px-2 rounded-md border text-xs outline-none focus:ring-2 bg-white"
          />
        </div>

        {/* Max distance */}
        <div className="col-span-2">
          <label className="block text-[10px] font-medium text-gray-500 mb-1">{t('rule.maxDist')}</label>
          <input
            type="number" min={0} step={0.5}
            value={rule.condition.maxDistanceKm}
            onChange={e => setC({ maxDistanceKm: Number(e.target.value) })}
            className="w-full h-7 px-2 rounded-md border text-xs outline-none focus:ring-2 bg-white"
          />
        </div>

        {/* Custom tag */}
        <div className="col-span-2">
          <label className="block text-[10px] font-medium text-gray-500 mb-1">{t('rule.customTag')}</label>
          <input
            value={rule.condition.customTag}
            onChange={e => setC({ customTag: e.target.value })}
            placeholder={t('rule.customTagPlaceholder')}
            className="w-full h-7 px-2 rounded-md border text-xs outline-none focus:ring-2 bg-white"
          />
        </div>

        {/* Script */}
        <div className="col-span-2 pt-1 border-t">
          <label className="block text-[10px] font-medium text-gray-500 mb-1">{t('rule.useScript')}</label>
          <select
            value={rule.scriptId}
            onChange={e => onChange({ scriptId: e.target.value })}
            className="w-full h-7 px-2 rounded-md border text-xs outline-none focus:ring-2 bg-white"
          >
            <option value="">{t('rule.noCall')}</option>
            {voiceScripts.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </div>
      </div>

      {/* Summary */}
      <div className="px-3 pb-2">
        <div className="text-[10px] text-gray-400 bg-white rounded px-2 py-1 border">
          {t('rule.condPrefix')}{conditionSummary(rule.condition, t)}
        </div>
      </div>
    </div>
  )
}

// ─── Main Page ──────────────────────────────────────────────────────────────────

export default function ProspectCallPage() {
  const t = useTranslations('Prospect')
  const te = useTranslations('EmailTrack')
  const locale = useLocale()
  const [activeTab, setActiveTab] = useState<'phone' | 'email' | 'sms' | 'zalo' | 'schedule'>('phone')
  const [config, setConfig] = useState<Config>(() => makeDefaultConfig(t))
  const [branches, setBranches] = useState<Branch[]>([])
  const [openSections, setOpenSections] = useState({ collect: true, filter: true, distance: true, scripts: true, mapping: false, call: true, emailTemplates: true, emailRules: true, emailSettings: true, smsTemplates: true, smsRules: true, znsFields: true, znsFallback: true, schedule: false })
  const [schedule, setSchedule] = useState<ProspectSchedule>(DEFAULT_SCHEDULE)
  const [scheduleSaving, setScheduleSaving] = useState(false)
  const [scheduleSaved, setScheduleSaved] = useState(false)
  const [scheduleLastResult, setScheduleLastResult] = useState<{ total: number; selected: number; runAt: string } | null>(null)
  const [running, setRunning] = useState(false)
  const [stepStatus, setStepStatus] = useState<Record<string, StepStatus>>({})
  const [stepMsg, setStepMsg] = useState<Record<string, string>>({})
  const [orgs, setOrgs] = useState<ProspectOrg[]>([])
  const [callResults, setCallResults] = useState<Record<string, { ok: number; fail: number }>>({})
  const [callingRule, setCallingRule] = useState<string | null>(null)
  const [error, setError] = useState('')
  const abortRef = useRef(false)
  // Email-specific state
  const [orgEmails, setOrgEmails] = useState<Record<string, string>>({})  // orgId → email
  const [sendingEmail, setSendingEmail] = useState<string | null>(null)  // templateId being sent
  const [emailTrackKey, setEmailTrackKey] = useState(0)
  // 30 天內已寄成功的地址（小寫）→ 最佳狀態與寄過的組別；首次寄送自動略過、追蹤信只寄給這些人
  const [sentEmails, setSentEmails] = useState<globalThis.Map<string, { status: string; groups: Set<string> }>>(new globalThis.Map())
  const [emailListFilter, setEmailListFilter] = useState<'all' | 'sent' | 'unsent'>('all')
  useEffect(() => {
    if (activeTab !== 'email') return
    fetch('/api/marketing/email-sends?days=30').then(r => r.ok ? r.json() : null).then(d => {
      if (!d?.items) return
      const bad = new Set(['failed', 'bounced', 'complained', 'suppressed'])
      const rank: Record<string, number> = { sent: 0, delayed: 0, delivered: 1, opened: 2, clicked: 3 }
      const m = new globalThis.Map<string, { status: string; groups: Set<string> }>()
      for (const x of d.items as { email: string; status: string; grp: string | null }[]) {
        if (bad.has(x.status)) continue
        const k = x.email.trim().toLowerCase()
        const cur = m.get(k) ?? { status: x.status, groups: new Set<string>() }
        if ((rank[x.status] ?? 0) > (rank[cur.status] ?? 0)) cur.status = x.status
        if (x.grp) cur.groups.add(x.grp)
        m.set(k, cur)
      }
      setSentEmails(m)
    }).catch(() => {})
  }, [activeTab, emailTrackKey])
  const sentInfo = (addr: string) => sentEmails.get(addr.trim().toLowerCase())
  const isSentEmail = (addr: string) => sentEmails.has(addr.trim().toLowerCase())
  const followupGroup = (rule: EmailRule) => `${rule.name}·${t('email.followupTag')}`
  const [emailResults, setEmailResults] = useState<Record<string, { ok: number; fail: number; skipped?: number; errors?: string[] }>>({})
  // SMS-specific state
  const [sendingSms, setSendingSms] = useState<string | null>(null)  // ruleId being sent
  const [smsResults, setSmsResults] = useState<Record<string, { ok: number; fail: number }>>({})
  // Zalo ZNS-specific state
  const [znsStatus, setZnsStatus] = useState<{ configured: boolean; templateId: string | null } | null>(null)
  const [sendingZns, setSendingZns] = useState(false)
  const [znsResult, setZnsResult] = useState<{ ok: number; fail: number } | null>(null)

  useEffect(() => {
    fetch('/api/marketing/zalo-zns-status')
      .then(r => (r.ok ? r.json() : null))
      .then(d => { if (d) setZnsStatus(d) })
      .catch(() => {})
  }, [])

  // AI 腳本生成 Modal 狀態
  const [aiGenOpen, setAiGenOpen] = useState(false)
  const [aiGenChannel, setAiGenChannel] = useState<'phone' | 'email' | 'sms'>('phone')
  const [aiGenTargetId, setAiGenTargetId] = useState<string | null>(null) // target template/script id
  const [aiGenTopic, setAiGenTopic] = useState('')
  const [aiGenAudience, setAiGenAudience] = useState('')
  const [aiGenTone, setAiGenTone] = useState('')
  const [aiGenLoading, setAiGenLoading] = useState(false)
  const [aiGenError, setAiGenError] = useState('')

  const handleOpenAiGen = (channel: 'phone' | 'email' | 'sms', targetId?: string) => {
    setAiGenChannel(channel)
    setAiGenTargetId(targetId || null)
    setAiGenTopic('')
    setAiGenAudience('')
    setAiGenTone('')
    setAiGenError('')
    setAiGenOpen(true)
  }

  const handleRunAiGen = async () => {
    setAiGenLoading(true)
    setAiGenError('')
    try {
      // 取得既有內容供參考優化
      let existing = ''
      if (aiGenTargetId) {
        if (aiGenChannel === 'phone') {
          existing = config.voiceScripts.find(s => s.id === aiGenTargetId)?.text || ''
        } else if (aiGenChannel === 'email') {
          const tpl = config.emailTemplates.find(t => t.id === aiGenTargetId)
          existing = tpl ? `主旨: ${tpl.subject}\n內文: ${tpl.body}` : ''
        } else if (aiGenChannel === 'sms') {
          existing = (config.smsTemplates ?? []).find(s => s.id === aiGenTargetId)?.body || ''
        }
      }

      const res = await fetch('/api/marketing/prospect-script-generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          channel: aiGenChannel,
          topic: aiGenTopic,
          targetAudience: aiGenAudience,
          tone: aiGenTone,
          language: locale === 'vi' ? 'vi' : locale === 'en' ? 'en' : 'zh-TW',
          existingScript: existing,
        }),
      })

      const d = await res.json()
      if (!res.ok) throw new Error(d.error || 'AI 生成失敗')

      const generated = d.data
      if (aiGenChannel === 'phone') {
        if (aiGenTargetId) {
          updateScript(aiGenTargetId, {
            name: generated.name || undefined,
            text: generated.text || '',
          })
        } else {
          // 新增一個
          setC('voiceScripts', [...config.voiceScripts, {
            id: `script-${Date.now()}`,
            name: generated.name || t('def.scriptN', { n: config.voiceScripts.length + 1 }),
            text: generated.text || '',
            voiceId: 'EXAVITQu4vr4xnSDxMaL',
          }])
        }
      } else if (aiGenChannel === 'email') {
        if (aiGenTargetId) {
          updateEmailTemplate(aiGenTargetId, {
            name: generated.name || undefined,
            subject: generated.subject || '',
            body: generated.body || '',
          })
        } else {
          setC('emailTemplates', [...config.emailTemplates, {
            id: `email-${Date.now()}`,
            name: generated.name || t('def.templateN', { n: config.emailTemplates.length + 1 }),
            subject: generated.subject || '',
            body: generated.body || '',
          }])
        }
      } else if (aiGenChannel === 'sms') {
        if (aiGenTargetId) {
          updateSmsTemplate(aiGenTargetId, {
            name: generated.name || undefined,
            body: generated.body || '',
          })
        } else {
          setC('smsTemplates', [...(config.smsTemplates ?? []), {
            id: `sms-${Date.now()}`,
            name: generated.name || t('def.templateN', { n: (config.smsTemplates ?? []).length + 1 }),
            body: generated.body || '',
          }])
        }
      }

      setAiGenOpen(false)
    } catch (e: unknown) {
      setAiGenError(e instanceof Error ? e.message : String(e))
    } finally {
      setAiGenLoading(false)
    }
  }

  // 寄件設定測試：直接寄一封測試信到指定信箱，驗證 Resend 網域／金鑰是否正常（僅管理員可用）
  // 電話／Email 測試與來電顯示號碼只給平台擁有者（imseby@gmail.com）
  const isOwner = usePlatformOwner()
  const [testEmail, setTestEmail] = useState('')
  const [testingSend, setTestingSend] = useState(false)
  const [testResult, setTestResult] = useState<{ ok: boolean; msg: string } | null>(null)

  const sendTestEmail = async () => {
    const to = testEmail.trim()
    if (!to) return
    setTestingSend(true)
    setTestResult(null)
    try {
      const res = await fetch('/api/marketing/email-send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          recipients: [{ email: to, group: 'default', name: t('extra.testName') }],
          groups: {},
          defaultSubject: t('s6e.testSubject'),
          defaultBody: t('s6e.testBody'),
        }),
      })
      const data = await res.json()
      if (!res.ok) { setTestResult({ ok: false, msg: data.error ?? t('s6e.testFail') }); return }
      const firstErr = Array.isArray(data.results) ? data.results.find((r: { ok: boolean }) => !r.ok) : null
      if (data.success > 0) {
        setTestResult({ ok: true, msg: t('s6e.testOk', { email: to }) })
      } else {
        setTestResult({ ok: false, msg: firstErr?.error ?? t('s6e.testFail') })
      }
    } catch (e) {
      setTestResult({ ok: false, msg: String(e) })
    } finally {
      setTestingSend(false)
    }
  }

  const setC = <K extends keyof Config>(key: K, val: Config[K]) =>
    setConfig(prev => ({ ...prev, [key]: val }))

  // Load branches from company_data
  useEffect(() => {
    fetch('/api/marketing/company-data')
      .then(r => r.json())
      .then(d => { if (d.data?.branches) setBranches(d.data.branches) })
      .catch(() => { })
  }, [])

  // Load schedule + 工作狀態 from server
  useEffect(() => {
    fetch('/api/marketing/prospect-schedule')
      .then(r => r.json())
      .then(d => {
        if (d.data) {
          if (d.data.schedule && Object.keys(d.data.schedule).length > 0)
            setSchedule({ ...DEFAULT_SCHEDULE, ...d.data.schedule })
          if (d.data.config && Object.keys(d.data.config).length > 0)
            setConfig(prev => ({ ...prev, ...d.data.config }))
          if (d.data.last_result)
            setScheduleLastResult(d.data.last_result)
          // 還原各步驟狀態（續做）
          const ws = d.data.work_state
          if (ws) {
            if (ws.stepStatus) setStepStatus(ws.stepStatus)
            if (ws.stepMsg) setStepMsg(ws.stepMsg)
            if (ws.callResults) setCallResults(ws.callResults)
          }
        }
      })
      .catch(() => { })
  }, [])

  // 載入已存的客戶名單（搜尋結果持久化 → 直接抓回續做）
  useEffect(() => {
    fetch('/api/marketing/prospect-orgs')
      .then(r => r.json())
      .then(d => {
        if (Array.isArray(d.orgs) && d.orgs.length > 0) {
          setOrgs(d.orgs.map(dbRowToOrg))
        }
      })
      .catch(() => { })
  }, [])

  // 手動存檔：設定 + 排程 + 各步驟工作狀態
  const [progressSaved, setProgressSaved] = useState(false)
  const saveProgress = async () => {
    try {
      await fetch('/api/marketing/prospect-schedule', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          config, schedule,
          workState: { stepStatus, stepMsg, callResults },
        }),
      })
      setProgressSaved(true)
      setTimeout(() => setProgressSaved(false), 2000)
    } catch { /* skip */ }
  }

  // 撥打成功 → 標記主檔 call_status='called'（避免重撥）
  const markCalled = async (phones: string[], pool?: ProspectOrg[]) => {
    const set = new Set(phones.filter(Boolean))
    const src = pool ?? orgs
    const targets = src.filter(o => o.phoneNormalized && set.has(o.phoneNormalized) && o.callStatus !== 'called')
    if (targets.length === 0) return
    const ids = new Set(targets.map(o => o.id))
    setOrgs(prev => prev.map(o => ids.has(o.id) ? { ...o, callStatus: 'called' } : o))
    await Promise.all(targets.map(o =>
      fetch('/api/marketing/prospect-orgs', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: o.id, call_status: 'called' }),
      }).catch(() => { })
    ))
  }

  // 名單管理：勾選 / 刪除 / 匯出
  const toggleSelected = async (o: ProspectOrg) => {
    const next = !o.selected
    setOrgs(prev => prev.map(x => x.id === o.id ? { ...x, selected: next } : x))
    await fetch('/api/marketing/prospect-orgs', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: o.id, selected: next }),
    }).catch(() => { })
  }
  const deleteOrg = async (o: ProspectOrg) => {
    setOrgs(prev => prev.filter(x => x.id !== o.id))
    await fetch(`/api/marketing/prospect-orgs?id=${encodeURIComponent(o.id)}`, { method: 'DELETE' }).catch(() => { })
  }
  const exportCsv = () => {
    const header = [t('extra.colName'), t('extra.colCategory'), t('extra.colPhone'), t('extra.colAddress'), t('extra.colStatus'), t('extra.colSearchCount'), t('extra.colSelected')]
    const rows = orgs.map(o => [
      o.name, o.aiCategory ?? '', o.phoneNormalized ?? '', o.address ?? '',
      o.callStatus === 'called' ? t('extra.called') : o.callStatus === 'joined' ? t('extra.joined') : '',
      String(o.searchCount ?? 1), o.selected ? 'Y' : 'N',
    ])
    const esc = (c: string) => `"${String(c).replace(/"/g, '""')}"`
    const csv = [header, ...rows].map(r => r.map(esc).join(',')).join('\r\n')
    const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `prospects-${new Date().toISOString().slice(0, 10)}.csv`
    a.click()
    URL.revokeObjectURL(url)
  }

  const saveSchedule = async () => {
    setScheduleSaving(true)
    try {
      await fetch('/api/marketing/prospect-schedule', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ config, schedule }),
      })
      setScheduleSaved(true)
      setTimeout(() => setScheduleSaved(false), 2000)
    } catch { /* skip */ } finally {
      setScheduleSaving(false)
    }
  }

  const setSched = <K extends keyof ProspectSchedule>(key: K, val: ProspectSchedule[K]) =>
    setSchedule(prev => ({ ...prev, [key]: val }))

  const toggleSection = (k: keyof typeof openSections) =>
    setOpenSections(prev => ({ ...prev, [k]: !prev[k] }))

  const toggleSource = (s: CollectSource) =>
    setC('sources', config.sources.includes(s)
      ? config.sources.filter(x => x !== s)
      : [...config.sources, s])

  // ── Voice scripts CRUD ────────────────────────────────────────────────────

  const addScript = () => setC('voiceScripts', [...config.voiceScripts, {
    id: `script-${Date.now()}`, name: t('def.scriptN', { n: config.voiceScripts.length + 1 }),
    text: '', voiceId: 'EXAVITQu4vr4xnSDxMaL',
  }])

  const updateScript = (id: string, patch: Partial<VoiceScript>) =>
    setC('voiceScripts', config.voiceScripts.map(s => s.id === id ? { ...s, ...patch } : s))

  const removeScript = (id: string) =>
    setC('voiceScripts', config.voiceScripts.filter(s => s.id !== id))

  // ── 撥號後按鍵加入社群 ──────────────────────────────────────────────────────
  const km = config.keyMappings ?? []
  const addMapping = () => setC('keyMappings', [...km, {
    digit: '', channel: 'line' as JoinChannel, target_type: 'official' as JoinTarget, join_url: '', label: '',
  }])
  const updateMapping = (i: number, patch: Partial<KeyMapping>) =>
    setC('keyMappings', km.map((m, j) => j === i ? { ...m, ...patch } : m))
  const removeMapping = (i: number) =>
    setC('keyMappings', km.filter((_, j) => j !== i))

  // ── Routing rules CRUD ────────────────────────────────────────────────────

  const addRule = () => setC('routingRules', [...config.routingRules, {
    id: `rule-${Date.now()}`,
    name: t('def.ruleN', { n: config.routingRules.length + 1 }),
    condition: { ...EMPTY_CONDITION },
    scriptId: config.voiceScripts[0]?.id ?? '',
  }])

  const updateRule = (id: string, patch: Partial<RoutingRule>) =>
    setC('routingRules', config.routingRules.map(r => r.id === id ? { ...r, ...patch } : r))

  const removeRule = (id: string) =>
    setC('routingRules', config.routingRules.filter(r => r.id !== id))

  // ── Email templates CRUD ─────────────────────────────────────────────────

  const addEmailTemplate = () => setC('emailTemplates', [...config.emailTemplates, {
    id: `email-${Date.now()}`, name: t('def.templateN', { n: config.emailTemplates.length + 1 }),
    subject: '', body: '',
  }])

  const updateEmailTemplate = (id: string, patch: Partial<EmailTemplate>) =>
    setC('emailTemplates', config.emailTemplates.map(t => t.id === id ? { ...t, ...patch } : t))

  const removeEmailTemplate = (id: string) =>
    setC('emailTemplates', config.emailTemplates.filter(t => t.id !== id))

  // ── Email rules CRUD ─────────────────────────────────────────────────────

  const addEmailRule = () => setC('emailRules', [...(config.emailRules ?? []), {
    id: `erule-${Date.now()}`,
    name: t('def.categoryN', { n: (config.emailRules ?? []).length + 1 }),
    desc: '',
    templateId: config.emailTemplates[0]?.id ?? '',
    customTag: '',
    minEmployees: 0,
    maxEmployees: 0,
  }])

  const updateEmailRule = (id: string, patch: Partial<EmailRule>) =>
    setC('emailRules', (config.emailRules ?? []).map(r => r.id === id ? { ...r, ...patch } : r))

  const removeEmailRule = (id: string) =>
    setC('emailRules', (config.emailRules ?? []).filter(r => r.id !== id))

  // ── Batch email send ──────────────────────────────────────────────────────

  /** Match org against an EmailRule (first-match logic) */
  const matchEmailRule = (org: ProspectOrg, rule: EmailRule): boolean => {
    if (rule.customTag.trim()) {
      const tag = rule.customTag.trim().toLowerCase()
      const hay = `${org.name} ${org.rawCategory ?? ''}`.toLowerCase()
      if (!hay.includes(tag)) return false
    }
    if (rule.minEmployees > 0) {
      const emp = parseMaxEmployees(org.employeeHint)
      if (emp === null || emp < rule.minEmployees) return false
    }
    if (rule.maxEmployees > 0) {
      const emp = parseMaxEmployees(org.employeeHint)
      if (emp === null || emp > rule.maxEmployees) return false
    }
    return true
  }

  /** Returns the first matching email rule for an org */
  const assignEmailRule = (org: ProspectOrg): EmailRule | undefined => {
    for (const rule of (config.emailRules ?? [])) {
      if (matchEmailRule(org, rule)) return rule
    }
    return undefined
  }

  const batchEmail = async (rule: EmailRule, template: EmailTemplate, mode: 'new' | 'followup' = 'new') => {
    const fuGroup = followupGroup(rule)
    const targetOrgs = selectedOrgs.filter(o => {
      const emailAddr = orgEmails[o.id] || o.email
      if (!emailAddr) return false
      const info = sentInfo(emailAddr)
      if (mode === 'new' ? !!info : (!info || info.groups.has(fuGroup))) return false
      return matchEmailRule(o, rule)
    })
    if (targetOrgs.length === 0) { setError(t('err.noEmailOrgs')); return }
    const key = mode === 'new' ? rule.id : `${rule.id}:fu`
    setSendingEmail(key)
    try {
      const recipients = targetOrgs.map(o => ({
        email: orgEmails[o.id] || o.email!,
        group: mode === 'new' ? rule.name : fuGroup,
        name: o.name,
      }))
      const res = await fetch('/api/marketing/email-send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          recipients,
          groups: {},
          defaultSubject: template.subject,
          defaultBody: template.body,
          ...(mode === 'new' ? { skipSent: true } : { skipGroup: fuGroup }),
          fromName: config.fromName,
          fromEmail: config.fromEmail,
        }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error)
      const errs = Array.from(new Set(((data.results ?? []) as { ok: boolean; error?: string }[]).filter(r => !r.ok && r.error).map(r => r.error as string))).slice(0, 3)
      setEmailResults(prev => ({ ...prev, [key]: { ok: data.success, fail: data.total - data.success, skipped: data.skipped ?? 0, errors: errs } }))
      setEmailTrackKey(k => k + 1)
    } catch (e) {
      setError(String(e))
    } finally {
      setSendingEmail(null)
    }
  }

  // ── SMS templates CRUD ────────────────────────────────────────────────────

  const addSmsTemplate = () => setC('smsTemplates', [...(config.smsTemplates ?? []), {
    id: `sms-${Date.now()}`, name: t('def.templateN', { n: (config.smsTemplates ?? []).length + 1 }), body: '',
  }])
  const updateSmsTemplate = (id: string, patch: Partial<SmsTemplate>) =>
    setC('smsTemplates', (config.smsTemplates ?? []).map(s => s.id === id ? { ...s, ...patch } : s))
  const removeSmsTemplate = (id: string) =>
    setC('smsTemplates', (config.smsTemplates ?? []).filter(s => s.id !== id))

  // ── SMS rules CRUD ────────────────────────────────────────────────────────

  const addSmsRule = () => setC('smsRules', [...(config.smsRules ?? []), {
    id: `srule-${Date.now()}`,
    name: t('def.categoryN', { n: (config.smsRules ?? []).length + 1 }),
    desc: '',
    templateId: config.smsTemplates?.[0]?.id ?? '',
    customTag: '',
    minEmployees: 0,
    maxEmployees: 0,
  }])
  const updateSmsRule = (id: string, patch: Partial<SmsRule>) =>
    setC('smsRules', (config.smsRules ?? []).map(r => r.id === id ? { ...r, ...patch } : r))
  const removeSmsRule = (id: string) =>
    setC('smsRules', (config.smsRules ?? []).filter(r => r.id !== id))

  // ── Batch SMS send（比照 Email；收件對象取名單門號，backend 依國別自動分流） ──

  /** Match org against an SmsRule（分類標籤／員工數；邏輯同 Email 規則） */
  const matchSmsRule = (org: ProspectOrg, rule: SmsRule): boolean => {
    if (rule.customTag.trim()) {
      const tag = rule.customTag.trim().toLowerCase()
      const hay = `${org.name} ${org.rawCategory ?? ''}`.toLowerCase()
      if (!hay.includes(tag)) return false
    }
    if (rule.minEmployees > 0) {
      const emp = parseMaxEmployees(org.employeeHint)
      if (emp === null || emp < rule.minEmployees) return false
    }
    if (rule.maxEmployees > 0) {
      const emp = parseMaxEmployees(org.employeeHint)
      if (emp === null || emp > rule.maxEmployees) return false
    }
    return true
  }

  const batchSms = async (rule: SmsRule, template: SmsTemplate) => {
    const targetOrgs = selectedOrgs.filter(o => o.phoneNormalized && matchSmsRule(o, rule))
    if (targetOrgs.length === 0) { setError(t('sms.noPhoneTitle')); return }
    setSendingSms(rule.id)
    try {
      const recipients = targetOrgs.map(o => ({
        phone: o.phoneNormalized!,
        group: rule.name,
        name: o.name,
      }))
      const res = await fetch('/api/marketing/sms-send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          recipients,
          groups: {},
          defaultText: template.body,
        }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error)
      setSmsResults(prev => ({ ...prev, [rule.id]: { ok: data.success, fail: data.total - data.success } }))
    } catch (e) {
      setError(String(e))
    } finally {
      setSendingSms(null)
    }
  }

  // ── Zalo ZNS 範本變數 CRUD ──────────────────────────────────────────────────

  const addZnsField = () => setC('zaloZnsFields', [...(config.zaloZnsFields ?? []), { id: `zns-${Date.now()}`, key: '', value: '' }])
  const updateZnsField = (id: string, patch: Partial<ZnsField>) =>
    setC('zaloZnsFields', (config.zaloZnsFields ?? []).map(f => f.id === id ? { ...f, ...patch } : f))
  const removeZnsField = (id: string) =>
    setC('zaloZnsFields', (config.zaloZnsFields ?? []).filter(f => f.id !== id))

  // ── Batch Zalo ZNS send（僅越南門號 +84；無須對方先加 OA 好友） ──────────────

  // 只取已勾選的越南門號；直接由 orgs 計算（selectedOrgs 在後面才宣告，先用會讓整頁當掉）
  const vnOrgs = orgs.filter(o => o.selected && o.phoneNormalized?.startsWith('+84'))

  const batchZalo = async () => {
    if (vnOrgs.length === 0) { setError(t('zns.noVnTitle')); return }
    if (!config.zaloZnsFallbackText.trim()) { setError(t('zns.fallbackHint')); return }
    setSendingZns(true)
    try {
      const recipients = vnOrgs.map(o => ({ phone: o.phoneNormalized!, name: o.name }))
      const zaloTemplateDataFields = Object.fromEntries(
        (config.zaloZnsFields ?? []).filter(f => f.key.trim()).map(f => [f.key.trim(), f.value]),
      )
      const res = await fetch('/api/marketing/sms-send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          recipients,
          groups: {},
          defaultText: config.zaloZnsFallbackText,
          zaloTemplateDataFields,
        }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error)
      setZnsResult({ ok: data.success, fail: data.total - data.success })
    } catch (e) {
      setError(String(e))
    } finally {
      setSendingZns(false)
    }
  }

  // ── Org → rule assignment (first-match wins) ──────────────────────────────

  const assignRules = (orgList: ProspectOrg[]): Record<string, string> => {
    const map: Record<string, string> = {} // orgId → ruleId
    for (const org of orgList) {
      for (const rule of config.routingRules) {
        if (matchRule(org, rule)) {
          map[org.id] = rule.id
          break
        }
      }
    }
    return map
  }

  // ── Run pipeline ──────────────────────────────────────────────────────────

  const runPipeline = async () => {
    if (!config.keywords.trim()) { setError(t('err.noKeywords')); return }
    setError(''); setRunning(true); abortRef.current = false
    setOrgs([]); setCallResults({})
    setStepStatus({ collect: 'running', filter: 'idle', done: 'idle' })
    setStepMsg({})

    try {
      const sourceToTypes: Record<CollectSource, string> = {
        map: 'map', facebook: 'facebook', instagram: 'instagram',
        tiktok: 'tiktok', youtube: 'youtube', threads: 'threads',
        amazon: 'amazon', shopee: 'shopee', ios_android: 'ios_android', web: 'web',
      }
      const types = config.sources.map(s => sourceToTypes[s])
      const subOptions: Record<string, string[]> = {}
      if (config.sources.includes('map'))        subOptions.map        = ['info', 'coordinates']
      if (config.sources.includes('facebook'))   subOptions.facebook   = ['vendor_info', 'posts']
      if (config.sources.includes('instagram'))  subOptions.instagram  = ['vendor_info', 'posts']
      if (config.sources.includes('tiktok'))     subOptions.tiktok     = ['vendor_info', 'videos']
      if (config.sources.includes('youtube'))    subOptions.youtube    = ['vendor_info', 'videos']
      if (config.sources.includes('threads'))    subOptions.threads    = ['vendor_info', 'posts']
      if (config.sources.includes('amazon'))     subOptions.amazon     = ['vendor_info', 'products']
      if (config.sources.includes('shopee'))     subOptions.shopee     = ['vendor_info', 'products']
      if (config.sources.includes('ios_android')) subOptions.ios_android = ['vendor_info', 'reviews']

      const collectRes = await fetch('/api/marketing/collect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          types, subOptions,
          keywords: config.keywords,
          location: config.location,
          limit: config.collectLimit,
        }),
      })
      const collectData = await collectRes.json()
      if (!collectRes.ok) throw new Error(collectData.error || t('err.collectFailed'))
      const rawText: string = collectData.raw || collectData.result || collectData.summary || ''
      setStepStatus(p => ({ ...p, collect: 'done', filter: 'running' }))
      setStepMsg(p => ({ ...p, collect: t('msg.collected', { count: rawText.length }) }))

      if (abortRef.current) throw new Error(t('err.aborted'))

      const filterRes = await fetch('/api/marketing/prospect-filter', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          rawText,
          filterCriteria: config.filterCriteria,
          minEmployees: config.minEmployees,
          maxDistanceKm: config.distanceEnabled ? config.maxDistanceKm : 0,
          branches,
        }),
      })
      const filterData = await filterRes.json()
      if (!filterRes.ok) throw new Error(filterData.error || t('err.aiFailed'))
      const result: ProspectOrg[] = filterData.orgs || []
      const selected = result.filter(o => o.selected)

      // 合併去重寫入主檔，回傳含歷史的完整名單供顯示（重複者標記、累計次數）
      let dedupNote = ''
      let mergedOrgs: ProspectOrg[] = result
      try {
        const mergeRes = await fetch('/api/marketing/prospect-orgs', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ orgs: result }),
        })
        const mergeData = await mergeRes.json()
        if (mergeRes.ok && Array.isArray(mergeData.orgs)) {
          mergedOrgs = mergeData.orgs.map(dbRowToOrg)
          dedupNote = t('extra.dedup', { added: mergeData.added, dup: mergeData.duplicated })
        }
      } catch { /* 合併失敗則沿用本次結果 */ }
      setOrgs(mergedOrgs)

      // 已撥過的電話（避免重撥）
      const calledPhones = new Set(
        mergedOrgs.filter(o => o.callStatus === 'called' && o.phoneNormalized).map(o => o.phoneNormalized!)
      )

      setStepStatus(p => ({ ...p, filter: 'done', call: 'running' }))
      setStepMsg(p => ({ ...p, filter: t('msg.selected', { selected: selected.length, total: result.length }) + dedupNote }))

      // ── 自動依規則撥打 ──────────────────────────────────────────────────────
      // 計算每個 org 對應的規則（inline，不依賴 React state）
      const orgRuleMapLocal: Record<string, string> = {}
      for (const org of selected) {
        for (const rule of config.routingRules) {
          if (matchRule(org, rule)) { orgRuleMapLocal[org.id] = rule.id; break }
        }
      }

      let totalCalled = 0
      for (const rule of config.routingRules) {
        if (!rule.scriptId) continue
        const script = config.voiceScripts.find(s => s.id === rule.scriptId)
        if (!script) continue
        const phones = selected
          .filter(o => orgRuleMapLocal[o.id] === rule.id && o.phoneNormalized && !calledPhones.has(o.phoneNormalized))
          .map(o => o.phoneNormalized!)
        if (phones.length === 0) continue
        try {
          const res = await fetch('/api/marketing/phone-call', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              action: 'batch',
              script: script.text,
              phones,
              voiceId: script.voiceId,
              callerId: config.birdCallerId,
              birdCallerId: config.birdCallerId,
              keyMappings: config.keyMappings,
            }),
          })
          const data = await res.json()
          if (res.ok) {
            setCallResults(prev => ({
              ...prev,
              [rule.id]: { ok: data.success ?? 0, fail: (data.total ?? 0) - (data.success ?? 0) },
            }))
            totalCalled += phones.length
            await markCalled(phones, mergedOrgs)  // 標記已撥
          }
        } catch (e) {
          setError(String(e))  // 顯示錯誤（如 Bird Caller ID 未填、API Key 未設）
        }
      }

      setStepStatus(p => ({ ...p, call: 'done', done: 'done' }))
      setStepMsg(p => ({ ...p, call: t('msg.called', { count: totalCalled }) }))

    } catch (e) {
      const msg = String(e)
      setError(msg)
      setStepStatus(p => {
        const current = Object.entries(p).find(([, v]) => v === 'running')
        if (!current) return p
        return { ...p, [current[0]]: 'error' }
      })
    } finally {
      setRunning(false)
    }
  }

  // ── 測試撥號：撥給自己的號碼確認語音、按鍵與通話回報 ──────────────────────────
  const [testPhone, setTestPhone] = useState('')
  const [testCalling, setTestCalling] = useState(false)
  const [testCallMsg, setTestCallMsg] = useState('')

  const testCall = async () => {
    const script = config.voiceScripts[0]
    if (!script?.text.trim()) { setTestCallMsg(t('extra.testNeedScript')); return }
    setTestCalling(true); setTestCallMsg('')
    try {
      const res = await fetch('/api/marketing/phone-call', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'batch',
          script: script.text,
          phones: [testPhone.trim()],
          voiceId: script.voiceId,
          callerId: config.birdCallerId,
          birdCallerId: config.birdCallerId,
          keyMappings: config.keyMappings,
        }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error)
      const r = Array.isArray(data.results) ? data.results[0] : null
      setTestCallMsg(data.success ? t('extra.testOk', { provider: r?.provider ?? '' }) : t('extra.testFail', { error: r?.error ?? '' }))
    } catch (e) {
      setTestCallMsg(t('extra.testFail', { error: String(e) }))
    } finally {
      setTestCalling(false)
    }
  }

  // ── Batch call by rule ────────────────────────────────────────────────────

  const batchCall = async (ruleId: string, phones: string[], script: VoiceScript) => {
    setCallingRule(ruleId)
    try {
      const res = await fetch('/api/marketing/phone-call', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'batch',
          script: script.text,
          phones,
          voiceId: script.voiceId,
          callerId: config.birdCallerId,
          birdCallerId: config.birdCallerId,
          keyMappings: config.keyMappings,
        }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error)
      setCallResults(prev => ({
        ...prev,
        [ruleId]: { ok: data.success ?? 0, fail: (data.total ?? 0) - (data.success ?? 0) },
      }))
      await markCalled(phones)  // 標記已撥
    } catch (e) {
      setError(String(e))
    } finally {
      setCallingRule(null)
    }
  }

  // ── Derived ───────────────────────────────────────────────────────────────

  const selectedOrgs = orgs.filter(o => o.selected)
  const orgRuleMap = assignRules(selectedOrgs)

  const byRule = config.routingRules
    .map(rule => {
      const matched = selectedOrgs.filter(o => orgRuleMap[o.id] === rule.id)
      const script = config.voiceScripts.find(s => s.id === rule.scriptId)
      return { rule, matched, script }
    })
    .filter(x => x.matched.length > 0)

  const unmapped = selectedOrgs.filter(o => !orgRuleMap[o.id])

  const branchesWithCoords = branches.filter(b => b.lat && b.lng)

  // ─── Render ────────────────────────────────────────────────────────────────

  return (
    <div className="min-h-screen bg-background">
      <div className="max-w-5xl mx-auto px-6 py-6 space-y-5">

        {/* Header */}
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-primary/10 flex items-center justify-center shrink-0"><Users className="h-5 w-5 text-primary" /></div>
          <div>
            <h1 className="text-2xl font-bold">{t('title')}</h1>
            <p className="text-sm text-muted-foreground mt-1">
              {t('subtitle')}
            </p>
          </div>
        </div>

        {/* Tabs */}
        <div className="flex gap-1 border-b">
          {([['phone', `📞 ${t('tabPhone')}`], ['email', `📧 ${t('tabEmail')}`], ['sms', `💬 ${t('tabSms')}`], ['zalo', `📲 ${t('tabZalo')}`], ['schedule', `⏱ ${t('tabSchedule')}`]] as const).map(([tab, label]) => (
            <button key={tab} onClick={() => setActiveTab(tab)}
              className={`px-5 py-2.5 text-sm font-medium border-b-2 -mb-px transition-colors ${
                activeTab === tab
                  ? 'border-primary text-primary'
                  : 'border-transparent text-gray-500 hover:text-gray-700'
              }`}>
              {label}
            </button>
          ))}
          <a href="/marketing-auto/outreach"
            className="px-5 py-2.5 text-sm font-medium border-b-2 -mb-px border-transparent text-emerald-600 hover:text-emerald-700">
            🤝 {t('tabOutreach')}
          </a>
        </div>

        {/* ── Schedule Tab ── */}
        {activeTab === 'schedule' && (
          <div className="max-w-lg space-y-5">
            {/* Enable toggle */}
            <div className="border rounded-xl p-5 flex items-center justify-between">
              <div>
                <div className="text-sm font-semibold">{t('sched.enable')}</div>
                <div className="text-xs text-gray-400 mt-0.5">{t('sched.enableHint')}</div>
              </div>
              <button type="button" onClick={() => setSched('enabled', !schedule.enabled)}
                className="relative inline-flex h-6 w-11 items-center rounded-full transition-colors"
                style={{ background: schedule.enabled ? 'var(--primary)' : '#d1d5db' }}>
                <span className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform ${schedule.enabled ? 'translate-x-6' : 'translate-x-1'}`} />
              </button>
            </div>

            {schedule.enabled && (
              <div className="border rounded-xl p-5 space-y-4">
                {/* Mode */}
                <div>
                  <label className="block text-xs font-medium mb-2">{t('sched.mode')}</label>
                  <div className="flex gap-2">
                    {([
                      { val: 'phone', label: `📞 ${t('tabPhone')}` },
                      { val: 'email', label: `📧 ${t('tabEmail')}` },
                      { val: 'both',  label: `🔀 ${t('sched.modeBoth')}` },
                    ] as const).map(opt => (
                      <button key={opt.val} type="button" onClick={() => setSched('mode', opt.val)}
                        className="flex-1 py-2 rounded-lg text-sm border transition-all font-medium"
                        style={schedule.mode === opt.val
                          ? { borderColor: 'var(--primary)', color: 'var(--primary)', background: 'color-mix(in oklch, var(--primary) 10%, transparent)' }
                          : { borderColor: '#e5e7eb', color: '#6b7280' }}>
                        {opt.label}
                      </button>
                    ))}
                  </div>
                  <p className="text-xs text-gray-400 mt-1.5">
                    {schedule.mode === 'phone' && t('sched.modePhoneHint')}
                    {schedule.mode === 'email' && t('sched.modeEmailHint')}
                    {schedule.mode === 'both'  && t('sched.modeBothHint')}
                  </p>
                </div>

                {/* Frequency */}
                <div>
                  <label className="block text-xs font-medium mb-2">{t('sched.frequency')}</label>
                  <div className="flex gap-2">
                    {([{ val: 'daily', label: t('sched.daily') }, { val: 'weekly', label: t('sched.weekly') }, { val: 'monthly', label: t('sched.monthly') }] as const).map(opt => (
                      <button key={opt.val} type="button" onClick={() => setSched('frequency', opt.val)}
                        className="flex-1 py-2 rounded-lg text-sm border transition-all font-medium"
                        style={schedule.frequency === opt.val
                          ? { borderColor: 'var(--primary)', color: 'var(--primary)', background: 'color-mix(in oklch, var(--primary) 10%, transparent)' }
                          : { borderColor: '#e5e7eb', color: '#6b7280' }}>
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Weekday */}
                {schedule.frequency === 'weekly' && (
                  <div>
                    <label className="block text-xs font-medium mb-2">{t('sched.weekday')}</label>
                    <div className="flex gap-1">
                      {[0,1,2,3,4,5,6].map(i => (
                        <button key={i} type="button" onClick={() => setSched('weekday', i)}
                          className="flex-1 py-2 rounded-lg text-sm border transition-all"
                          style={schedule.weekday === i
                            ? { borderColor: 'var(--primary)', color: 'var(--primary)', background: 'color-mix(in oklch, var(--primary) 10%, transparent)', fontWeight: 600 }
                            : { borderColor: '#e5e7eb', color: '#6b7280' }}>
                          {t(`sched.dow.${i}`)}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {/* Month day */}
                {schedule.frequency === 'monthly' && (
                  <div>
                    <label className="block text-xs font-medium mb-2">{t('sched.monthDay')}</label>
                    <input type="number" min={1} max={28} value={schedule.monthDay}
                      onChange={e => setSched('monthDay', Number(e.target.value))}
                      className="w-full h-10 px-3 rounded-lg border text-sm outline-none focus:ring-2" />
                    <p className="text-[11px] text-gray-400 mt-1">{t('sched.monthDayHint')}</p>
                  </div>
                )}

                {/* Time */}
                <div>
                  <label className="block text-xs font-medium mb-2">{t('sched.time')}</label>
                  <div className="flex gap-3">
                    <select value={schedule.hour} onChange={e => setSched('hour', Number(e.target.value))}
                      className="flex-1 h-10 px-3 rounded-lg border text-sm outline-none focus:ring-2 bg-white">
                      {Array.from({ length: 24 }, (_, i) => (
                        <option key={i} value={i}>{t('sched.hourUnit', { h: String(i).padStart(2,'0') })}</option>
                      ))}
                    </select>
                    <select value={schedule.minute} onChange={e => setSched('minute', Number(e.target.value))}
                      className="flex-1 h-10 px-3 rounded-lg border text-sm outline-none focus:ring-2 bg-white">
                      {[0,15,30,45].map(m => (
                        <option key={m} value={m}>{t('sched.minUnit', { m: String(m).padStart(2,'0') })}</option>
                      ))}
                    </select>
                  </div>
                </div>
              </div>
            )}

            {/* Status */}
            {(schedule.nextRunAt || schedule.lastRunAt || scheduleLastResult) && (
              <div className="border rounded-xl p-4 space-y-2 bg-blue-50 border-blue-100">
                <div className="text-xs font-semibold text-blue-800 flex items-center gap-1.5">
                  <Clock className="h-3.5 w-3.5" />{t('sched.statusTitle')}
                </div>
                {schedule.lastRunAt && (
                  <div className="text-xs text-gray-600">{t('sched.lastRun')}<span className="font-medium">{new Date(schedule.lastRunAt).toLocaleString(locale)}</span></div>
                )}
                {schedule.nextRunAt && (
                  <div className="text-xs text-blue-700">{t('sched.nextRun')}<span className="font-semibold">{new Date(schedule.nextRunAt).toLocaleString(locale)}</span></div>
                )}
                {scheduleLastResult && (
                  <div className="text-xs text-gray-600 pt-1 border-t border-blue-200">
                    {t('sched.lastResult', { total: scheduleLastResult.total })}<span className="text-green-600 font-semibold">{scheduleLastResult.selected}</span>{t('sched.lastResultSuffix')}
                  </div>
                )}
              </div>
            )}

            {/* Save */}
            <button type="button" onClick={saveSchedule} disabled={scheduleSaving}
              className="w-full flex items-center justify-center gap-2 py-3 rounded-xl text-sm font-semibold text-white disabled:opacity-60"
              style={{ background: 'var(--primary)' }}>
              {scheduleSaving ? <><Loader2 className="h-4 w-4 animate-spin" />{t('sched.saving')}</>
                : scheduleSaved ? <><CheckCircle2 className="h-4 w-4" />{t('sched.saved')}</>
                : <><Save className="h-4 w-4" />{t('sched.save')}</>}
            </button>
            <p className="text-[11px] text-gray-400 text-center">
              {t('sched.saveHint')}
            </p>
          </div>
        )}

        {/* ── Phone / Email grid ── */}
        {activeTab !== 'schedule' && <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">

          {/* ── Left: Configuration ── */}
          <div className="space-y-3">

            {/* Step 1: Collect */}
            <Section title={t('s1.title')} icon={Search}
              open={openSections.collect} onToggle={() => toggleSection('collect')}>
              <div>
                <label className="block text-xs font-medium mb-1">{t('s1.keywords')}</label>
                <textarea value={config.keywords} onChange={e => setC('keywords', e.target.value)}
                  rows={3} placeholder={t('s1.keywordsPlaceholder')}
                  className="w-full px-3 py-2 rounded-lg border text-sm outline-none focus:ring-2 resize-none" />
                <p className="text-xs text-gray-400 mt-0.5">{t('s1.keywordsHint')}</p>
              </div>
              <div>
                <label className="block text-xs font-medium mb-1">{t('s1.location')}</label>
                <input value={config.location} onChange={e => setC('location', e.target.value)}
                  placeholder={t('s1.locationPlaceholder')}
                  className="w-full h-9 px-3 rounded-lg border text-sm outline-none focus:ring-2" />
              </div>
              <div className="flex gap-3">
                <div className="flex-1">
                  <label className="block text-xs font-medium mb-1">{t('s1.limit')}</label>
                  <input type="number" min={10} max={500} step={10} value={config.collectLimit}
                    onChange={e => setC('collectLimit', Number(e.target.value))}
                    className="w-full h-9 px-3 rounded-lg border text-sm outline-none focus:ring-2" />
                  <p className="text-xs text-gray-400 mt-0.5">{t('s1.limitHint')}</p>
                </div>
              </div>
              <div>
                <label className="block text-xs font-medium mb-2">{t('s1.channels')}</label>
                <div className="flex flex-wrap gap-2">
                  {([
                    { id: 'map'        as CollectSource, label: `🗺️ ${t('src.map')}` },
                    { id: 'facebook'   as CollectSource, label: '👥 Facebook' },
                    { id: 'instagram'  as CollectSource, label: '📸 Instagram' },
                    { id: 'tiktok'     as CollectSource, label: '📱 TikTok' },
                    { id: 'youtube'    as CollectSource, label: '🎬 YouTube' },
                    { id: 'threads'    as CollectSource, label: '🧵 Threads' },
                    { id: 'amazon'     as CollectSource, label: '📦 Amazon' },
                    { id: 'shopee'     as CollectSource, label: '🛒 Shopee' },
                    { id: 'ios_android' as CollectSource, label: '📲 iOS/Android' },
                    { id: 'web'        as CollectSource, label: `🌐 ${t('src.web')}` },
                  ]).map(s => (
                    <button key={s.id} type="button" onClick={() => toggleSource(s.id)}
                      className="px-3 py-1.5 rounded-lg text-xs border transition-all"
                      style={config.sources.includes(s.id)
                        ? { borderColor: 'var(--primary)', background: 'color-mix(in oklch, var(--primary) 10%, transparent)', color: 'var(--primary)' }
                        : {}}>
                      {s.label}
                    </button>
                  ))}
                </div>
              </div>
            </Section>

            {/* Step 2: Filter */}
            <Section title={t('s2.title')} icon={Filter}
              open={openSections.filter} onToggle={() => toggleSection('filter')}>
              <div>
                <label className="block text-xs font-medium mb-1">{t('s2.criteria')}</label>
                <textarea value={config.filterCriteria}
                  onChange={e => setC('filterCriteria', e.target.value)}
                  rows={2} placeholder={t('s2.criteriaPlaceholder')}
                  className="w-full px-3 py-2 rounded-lg border text-sm outline-none focus:ring-2 resize-none" />
              </div>
              <div>
                <label className="block text-xs font-medium mb-1">{t('s2.minEmp')}</label>
                <input type="number" min={0} value={config.minEmployees}
                  onChange={e => setC('minEmployees', Number(e.target.value))}
                  placeholder={t('s2.unlimited')}
                  className="w-full h-9 px-3 rounded-lg border text-sm outline-none focus:ring-2" />
              </div>
            </Section>

            {/* Step 3: Distance */}
            <Section title={t('s3.title')} icon={MapPin}
              open={openSections.distance} onToggle={() => toggleSection('distance')}>
              {/* Toggle */}
              <div className="flex items-center justify-between">
                <div>
                  <p className="text-xs font-medium">{t('s3.enable')}</p>
                  <p className="text-[10px] text-gray-400 mt-0.5">{t('s3.enableHint')}</p>
                </div>
                <button
                  type="button"
                  onClick={() => setC('distanceEnabled', !config.distanceEnabled)}
                  className={`relative w-11 h-6 rounded-full transition-colors duration-200 focus:outline-none ${
                    config.distanceEnabled ? 'bg-primary' : 'bg-gray-300'
                  }`}
                >
                  <span className={`absolute top-0.5 left-0.5 w-5 h-5 bg-white rounded-full shadow transition-transform duration-200 ${
                    config.distanceEnabled ? 'translate-x-5' : 'translate-x-0'
                  }`} />
                </button>
              </div>

              {/* 門市狀態 */}
              <div className="flex items-start gap-2 p-3 rounded-lg bg-blue-50 border border-blue-200 text-xs text-blue-700">
                <Building2 className="h-3.5 w-3.5 mt-0.5 flex-shrink-0" />
                {branches.length === 0
                  ? <span>{t('s3.noBranches')}</span>
                  : <span>{t.rich('s3.branchesLoaded', { total: branches.length, coords: branchesWithCoords.length, b: (c) => <strong>{c}</strong> })}</span>
                }
              </div>

              {/* 距離輸入（僅啟用時顯示） */}
              {config.distanceEnabled && (
                <div>
                  <label className="block text-xs font-medium mb-1">{t('s3.maxDist')}</label>
                  <input type="number" min={0.5} step={0.5} value={config.maxDistanceKm}
                    onChange={e => setC('maxDistanceKm', Number(e.target.value))}
                    placeholder={t('s3.maxDistPlaceholder')}
                    className="w-full h-9 px-3 rounded-lg border text-sm outline-none focus:ring-2" />
                  <p className="text-[10px] text-gray-400 mt-1">
                    {t('s3.maxDistHint')}
                  </p>
                </div>
              )}
            </Section>

            {/* ── Phone-only steps ── */}
            {activeTab === 'phone' && <>

            {/* Step 4: Voice scripts */}
            <Section title={t('s4p.title')} icon={Mic}
              open={openSections.scripts} onToggle={() => toggleSection('scripts')}>
              <div className="space-y-3">
                {config.voiceScripts.map(s => (
                  <div key={s.id} className="p-3 rounded-xl border space-y-2 bg-gray-50">
                    <div className="flex items-center gap-2">
                      <input value={s.name} onChange={e => updateScript(s.id, { name: e.target.value })}
                        className="flex-1 h-8 px-2 rounded-lg border text-xs outline-none focus:ring-2 bg-white"
                        placeholder={t('s4p.scriptName')} />
                      <button
                        type="button"
                        onClick={() => handleOpenAiGen('phone', s.id)}
                        className="px-2 py-1 rounded-lg bg-indigo-50 hover:bg-indigo-100 text-indigo-600 text-[11px] font-medium flex items-center gap-1 transition-colors"
                        title={t('s4p.aiGenerate')}
                      >
                        <Sparkles className="h-3 w-3 text-indigo-500" />
                        <span>AI 優化</span>
                      </button>
                      {config.voiceScripts.length > 1 && (
                        <button type="button" onClick={() => removeScript(s.id)}
                          className="p-1.5 rounded-lg hover:bg-red-50 text-gray-400 hover:text-red-500 transition-colors">
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                    <textarea value={s.text} onChange={e => updateScript(s.id, { text: e.target.value })}
                      rows={3} placeholder={t('s4p.scriptTextPlaceholder')}
                      className="w-full px-2 py-1.5 rounded-lg border text-xs outline-none focus:ring-2 resize-none bg-white" />
                    <select value={s.voiceId} onChange={e => updateScript(s.id, { voiceId: e.target.value })}
                      className="w-full h-8 px-2 rounded-lg border text-xs outline-none focus:ring-2 bg-white">
                      {ELEVEN_VOICES.map(v => <option key={v.id} value={v.id}>{v.name} — {t(v.descKey)}</option>)}
                    </select>
                  </div>
                ))}
                <div className="flex gap-2">
                  <button type="button" onClick={addScript}
                    className="flex-1 flex items-center gap-1.5 py-2 rounded-lg border-2 border-dashed text-xs text-gray-500 hover:bg-gray-50 transition-colors justify-center">
                    <Plus className="h-3.5 w-3.5" />{t('s4p.addScript')}
                  </button>
                  <button type="button" onClick={() => handleOpenAiGen('phone')}
                    className="flex-1 flex items-center gap-1.5 py-2 rounded-lg bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 text-xs text-indigo-700 font-medium transition-colors justify-center">
                    <Sparkles className="h-3.5 w-3.5 text-indigo-600" />{t('s4p.aiGenerate')}
                  </button>
                </div>
              </div>
            </Section>

            {/* Step 5: Routing rules */}
            <Section title={t('s5p.title')} icon={Settings2}
              open={openSections.mapping} onToggle={() => toggleSection('mapping')}>
              <div className="space-y-1">
                <p className="text-xs text-gray-500">
                  {t.rich('s5p.hint1', { b: (c) => <strong>{c}</strong> })}
                </p>
                <p className="text-[10px] text-gray-400">
                  {t('s5p.hint2')}
                </p>
              </div>

              <div className="space-y-3">
                {config.routingRules.length === 0 && (
                  <div className="text-xs text-gray-400 text-center py-4 border-2 border-dashed rounded-xl">
                    {t('s5p.empty')}
                  </div>
                )}
                {config.routingRules.map((rule, idx) => (
                  <RoutingRuleEditor
                    key={rule.id}
                    rule={rule}
                    voiceScripts={config.voiceScripts}
                    index={idx}
                    onChange={patch => updateRule(rule.id, patch)}
                    onRemove={() => removeRule(rule.id)}
                  />
                ))}
                <button type="button" onClick={addRule}
                  className="flex items-center gap-1.5 w-full py-2 rounded-lg border-2 border-dashed text-xs text-gray-500 hover:bg-gray-50 transition-colors justify-center">
                  <Plus className="h-3.5 w-3.5" />{t('s5p.addRule')}
                </button>
              </div>
            </Section>

            {/* Step 6: Call config */}
            <Section title={t('s6p.title')} icon={Phone}
              open={openSections.call} onToggle={() => toggleSection('call')}>
              <div className="space-y-4">
                {/* Caller ID 與測試撥號：平台設定，只給平台擁有者 */}
                {isOwner && (<>
                {/* Caller ID */}
                <div>
                  <label className="block text-xs font-medium mb-1">
                    {t('s6p.callerId')}
                    <span className="ml-1 text-[10px] text-gray-400 font-normal">{t('s6p.callerIdHint')}</span>
                  </label>
                  <input value={config.birdCallerId} onChange={e => setC('birdCallerId', e.target.value)}
                    placeholder={t('extra.callerIdPh')}
                    className="w-full h-9 px-3 rounded-lg border text-sm outline-none focus:ring-2" />
                  {!config.birdCallerId.trim() && (
                    <p className="text-[10px] text-amber-500 mt-1">{t('s6p.callerIdWarn')}</p>
                  )}
                </div>

                {/* 測試撥號 */}
                <div>
                  <label className="block text-xs font-medium mb-1">
                    {t('extra.testCallLabel')}
                    <span className="ml-1 text-[10px] text-gray-400 font-normal">{t('extra.testCallHint')}</span>
                  </label>
                  <div className="flex gap-2">
                    <input value={testPhone} onChange={e => setTestPhone(e.target.value)}
                      placeholder="+8869... / +84... / +1..."
                      className="flex-1 h-9 px-3 rounded-lg border text-sm outline-none focus:ring-2 font-mono" />
                    <button onClick={testCall} disabled={testCalling || testPhone.trim().length < 8}
                      className="h-9 px-3 rounded-lg bg-indigo-600 text-white text-xs font-semibold disabled:opacity-50 flex items-center gap-1">
                      {testCalling ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Phone className="h-3.5 w-3.5" />}
                      {t('extra.testCallBtn')}
                    </button>
                  </div>
                  {testCallMsg && <p className="text-[11px] text-gray-600 mt-1">{testCallMsg}</p>}
                </div>

                </>)}

                {/* 待撥清單預覽 */}
                {selectedOrgs.length > 0 && (
                  <div>
                    <p className="text-xs font-medium mb-2 text-gray-700">
                      {t('s6p.dialList', { count: selectedOrgs.filter(o => o.phoneNormalized).length })}
                      <span className="ml-1 text-[10px] text-gray-400 font-normal">{t('s6p.fromFilter')}</span>
                    </p>
                    {config.routingRules.length === 0 ? (
                      <p className="text-[10px] text-gray-400">{t('s6p.needRules')}</p>
                    ) : (
                      <div className="space-y-2 max-h-52 overflow-y-auto">
                        {config.routingRules.map(rule => {
                          const matched = selectedOrgs.filter(o => orgRuleMap[o.id] === rule.id)
                          const hasPhone = matched.filter(o => o.phoneNormalized)
                          const noPhone = matched.filter(o => !o.phoneNormalized)
                          if (matched.length === 0) return null
                          return (
                            <div key={rule.id} className="rounded-lg border bg-gray-50 p-2 text-[11px]">
                              <div className="font-medium text-gray-700 mb-1">
                                {rule.name}
                                <span className="ml-1 text-gray-400">· {t('s6p.dialable', { has: hasPhone.length, no: noPhone.length })}</span>
                              </div>
                              {hasPhone.slice(0, 5).map(o => (
                                <div key={o.id} className="flex items-center gap-1.5 py-0.5 border-t border-gray-100 first:border-0">
                                  <Phone className="h-2.5 w-2.5 text-green-500 flex-shrink-0" />
                                  <span className="text-green-700 font-mono">{o.phoneNormalized}</span>
                                  <span className="text-gray-400 truncate">{o.name}</span>
                                </div>
                              ))}
                              {hasPhone.length > 5 && (
                                <p className="text-gray-400 text-[10px] mt-0.5">{t('s6p.andMore', { count: hasPhone.length - 5 })}</p>
                              )}
                              {noPhone.length > 0 && (
                                <div className="mt-1 text-gray-400">
                                  {t('s6p.noPhonePrefix')}{noPhone.map(o => o.name).join('、').slice(0, 60)}{noPhone.length > 3 ? '…' : ''}
                                </div>
                              )}
                            </div>
                          )
                        })}
                        {unmapped.length > 0 && (
                          <div className="rounded-lg border bg-amber-50 p-2 text-[11px] text-amber-700">
                            {t('s6p.unmappedNoCall', { count: unmapped.length })}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}
                {selectedOrgs.length === 0 && orgs.length > 0 && (
                  <p className="text-[10px] text-gray-400">{t('s6p.noSelected')}</p>
                )}
                {orgs.length === 0 && (
                  <p className="text-[10px] text-gray-400">{t('s6p.runFirst')}</p>
                )}
              </div>
            </Section>

            {/* Step 7: 撥號後按鍵加入社群 */}
            <Section title={t('extra.keyJoinTitle')} icon={Phone}
              open={openSections.mapping} onToggle={() => toggleSection('mapping')}>
              <p className="text-xs text-gray-500 mb-3">
                {t('extra.keyJoinDesc')}
              </p>
              <div className="space-y-2">
                {km.map((m, i) => (
                  <div key={i} className="flex flex-wrap items-center gap-2 p-2 rounded-lg border bg-gray-50">
                    <input value={m.digit} maxLength={1}
                      onChange={e => updateMapping(i, { digit: e.target.value.replace(/\D/g, '').slice(0, 1) })}
                      placeholder={t('extra.keyPh')}
                      className="w-10 h-8 px-2 rounded-lg border text-sm text-center outline-none focus:ring-2 bg-white" />
                    <select value={m.channel} onChange={e => updateMapping(i, { channel: e.target.value as JoinChannel })}
                      className="h-8 px-2 rounded-lg border text-sm outline-none focus:ring-2 bg-white">
                      <option value="line">LINE</option>
                      <option value="whatsapp">WhatsApp</option>
                      <option value="zalo">ZALO</option>
                    </select>
                    <select value={m.target_type} onChange={e => updateMapping(i, { target_type: e.target.value as JoinTarget })}
                      className="h-8 px-2 rounded-lg border text-sm outline-none focus:ring-2 bg-white">
                      <option value="official">{t('extra.official')}</option>
                      <option value="group">{t('extra.group')}</option>
                      <option value="personal">{t('extra.personal')}</option>
                    </select>
                    <input value={m.join_url} onChange={e => updateMapping(i, { join_url: e.target.value })}
                      placeholder={t('extra.joinUrlPh')}
                      className="flex-1 min-w-[180px] h-8 px-2 rounded-lg border text-sm outline-none focus:ring-2 bg-white" />
                    <button type="button" onClick={() => removeMapping(i)}
                      className="p-1.5 rounded-lg hover:bg-red-50 text-gray-400 hover:text-red-500">
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
                <button type="button" onClick={addMapping}
                  className="flex items-center gap-1.5 w-full py-2 rounded-lg border-2 border-dashed text-xs text-gray-500 hover:bg-gray-50 transition-colors justify-center">
                  <Plus className="h-3.5 w-3.5" />{t('extra.addKey')}
                </button>
              </div>
            </Section>

            </>}

            {/* ── Email-only steps ── */}
            {activeTab === 'email' && <>

            {/* Step 4: Email templates */}
            <Section title={t('s4e.title')} icon={Mail}
              open={openSections.emailTemplates} onToggle={() => toggleSection('emailTemplates')}>
              <p className="text-xs text-gray-500">{t('s4e.hint')}</p>
              <div className="space-y-3">
                {config.emailTemplates.map(tpl => (
                  <div key={tpl.id} className="p-3 rounded-xl border space-y-2 bg-gray-50">
                    <div className="flex items-center gap-2">
                      <input value={tpl.name} onChange={e => updateEmailTemplate(tpl.id, { name: e.target.value })}
                        className="flex-1 h-8 px-2 rounded-lg border text-xs outline-none focus:ring-2 bg-white font-semibold"
                        placeholder={t('s4e.templateName')} />
                      <button
                        type="button"
                        onClick={() => handleOpenAiGen('email', tpl.id)}
                        className="px-2 py-1 rounded-lg bg-indigo-50 hover:bg-indigo-100 text-indigo-600 text-[11px] font-medium flex items-center gap-1 transition-colors"
                        title={t('s4e.aiGenerate')}
                      >
                        <Sparkles className="h-3 w-3 text-indigo-500" />
                        <span>AI 優化</span>
                      </button>
                      {config.emailTemplates.length > 1 && (
                        <button type="button" onClick={() => removeEmailTemplate(tpl.id)}
                          className="p-1.5 rounded-lg hover:bg-red-50 text-gray-400 hover:text-red-500">
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                    <input value={tpl.subject} onChange={e => updateEmailTemplate(tpl.id, { subject: e.target.value })}
                      className="w-full h-8 px-2 rounded-lg border text-xs outline-none focus:ring-2 bg-white"
                      placeholder={t('s4e.subject')} />
                    <textarea value={tpl.body} onChange={e => updateEmailTemplate(tpl.id, { body: e.target.value })}
                      rows={4} placeholder={t('s4e.body')}
                      className="w-full px-2 py-1.5 rounded-lg border text-xs outline-none focus:ring-2 resize-none bg-white" />
                  </div>
                ))}
                <div className="flex gap-2">
                  <button type="button" onClick={addEmailTemplate}
                    className="flex-1 flex items-center gap-1.5 py-2 rounded-lg border-2 border-dashed text-xs text-gray-500 hover:bg-gray-50 justify-center">
                    <Plus className="h-3.5 w-3.5" />{t('s4e.addTemplate')}
                  </button>
                  <button type="button" onClick={() => handleOpenAiGen('email')}
                    className="flex-1 flex items-center gap-1.5 py-2 rounded-lg bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 text-xs text-indigo-700 font-medium transition-colors justify-center">
                    <Sparkles className="h-3.5 w-3.5 text-indigo-600" />{t('s4e.aiGenerate')}
                  </button>
                </div>
              </div>
            </Section>

            {/* Step 5: Email sending rules */}
            <Section title={t('s5e.title')} icon={Settings2}
              open={openSections.emailRules} onToggle={() => toggleSection('emailRules')}>
              <p className="text-xs text-gray-500">{t('s5e.hint')}</p>
              <div className="space-y-3">
                {(config.emailRules ?? []).map((rule, idx) => (
                  <div key={rule.id} className="p-3 rounded-xl border space-y-2 bg-gray-50">
                    <div className="flex items-center gap-2">
                      <span className="text-[10px] font-bold text-gray-400 w-5">{idx + 1}</span>
                      <input value={rule.name} onChange={e => updateEmailRule(rule.id, { name: e.target.value })}
                        className="flex-1 h-8 px-2 rounded-lg border text-xs outline-none focus:ring-2 bg-white font-semibold"
                        placeholder={t('s5e.categoryName')} />
                      {(config.emailRules ?? []).length > 1 && (
                        <button type="button" onClick={() => removeEmailRule(rule.id)}
                          className="p-1.5 rounded-lg hover:bg-red-50 text-gray-400 hover:text-red-500">
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                    <div>
                      <label className="text-[10px] text-gray-500 block mb-0.5">{t('rule.customTag')}</label>
                      <input value={rule.customTag} onChange={e => updateEmailRule(rule.id, { customTag: e.target.value })}
                        className="w-full h-7 px-2 rounded-lg border text-xs outline-none focus:ring-2 bg-white"
                        placeholder={t('s5e.tagPlaceholder')} />
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <label className="text-[10px] text-gray-500 block mb-0.5">{t('rule.minEmp')}</label>
                        <input type="number" min={0} value={rule.minEmployees}
                          onChange={e => updateEmailRule(rule.id, { minEmployees: Number(e.target.value) })}
                          className="w-full h-7 px-2 rounded-lg border text-xs outline-none focus:ring-2 bg-white" />
                      </div>
                      <div>
                        <label className="text-[10px] text-gray-500 block mb-0.5">{t('rule.maxEmp')}</label>
                        <input type="number" min={0} value={rule.maxEmployees}
                          onChange={e => updateEmailRule(rule.id, { maxEmployees: Number(e.target.value) })}
                          className="w-full h-7 px-2 rounded-lg border text-xs outline-none focus:ring-2 bg-white" />
                      </div>
                    </div>
                    <div>
                      <label className="text-[10px] text-gray-500 block mb-0.5">{t('s5e.applyTemplate')}</label>
                      <select value={config.emailTemplates.some(x => x.id === rule.templateId) ? rule.templateId : (config.emailTemplates[0]?.id ?? '')} onChange={e => updateEmailRule(rule.id, { templateId: e.target.value })}
                        className="w-full h-7 px-2 rounded-lg border text-xs outline-none focus:ring-2 bg-white">
                        {config.emailTemplates.map((tpl, ti) => (
                          <option key={tpl.id} value={tpl.id}>{tpl.name || t('def.templateN', { n: ti + 1 })}</option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="text-[10px] text-gray-500 block mb-0.5">{t('email.followupTemplate')}</label>
                      <select value={config.emailTemplates.some(x => x.id === rule.followupTemplateId) ? rule.followupTemplateId : ''} onChange={e => updateEmailRule(rule.id, { followupTemplateId: e.target.value })}
                        className="w-full h-7 px-2 rounded-lg border text-xs outline-none focus:ring-2 bg-white">
                        <option value="">{t('email.followupNone')}</option>
                        {config.emailTemplates.map((tpl, ti) => (
                          <option key={tpl.id} value={tpl.id}>{tpl.name || t('def.templateN', { n: ti + 1 })}</option>
                        ))}
                      </select>
                    </div>
                  </div>
                ))}
                <button type="button" onClick={addEmailRule}
                  className="flex items-center gap-1.5 w-full py-2 rounded-lg border-2 border-dashed text-xs text-gray-500 hover:bg-gray-50 justify-center">
                  <Plus className="h-3.5 w-3.5" />{t('s5p.addRule')}
                </button>
              </div>
            </Section>

            {/* Step 6: Email sender settings */}
            <Section title={t('s6e.title')} icon={Mail}
              open={openSections.emailSettings} onToggle={() => toggleSection('emailSettings')}>
              <div className="space-y-3">
                {/* 寄件人統一由系統設定，客戶無需填寫 */}
                <div className="text-xs text-gray-500 bg-blue-50 border border-blue-100 rounded-lg px-3 py-2.5 leading-relaxed">
                  {t('s6e.systemManaged')}
                </div>

                {/* 寄件設定測試：僅平台擁有者可用，直接寄一封到指定信箱驗證 Resend 設定 */}
                {isOwner && (
                  <div className="pt-3 border-t space-y-2">
                    <label className="block text-xs font-medium">{t('s6e.testTitle')}</label>
                    <div className="flex gap-2">
                      <input value={testEmail} onChange={e => setTestEmail(e.target.value)} type="email"
                        placeholder="you@example.com"
                        className="flex-1 h-9 px-3 rounded-lg border text-sm outline-none focus:ring-2" />
                      <button onClick={sendTestEmail} disabled={testingSend || !testEmail.trim()}
                        className="h-9 px-3 rounded-lg bg-indigo-600 text-white text-sm font-medium disabled:opacity-40 whitespace-nowrap">
                        {testingSend ? t('s6e.testSending') : t('s6e.testSend')}
                      </button>
                    </div>
                    {testResult && (
                      <p className={`text-[11px] ${testResult.ok ? 'text-green-600' : 'text-red-600'}`}>
                        {testResult.ok ? '✓ ' : '✗ '}{testResult.msg}
                      </p>
                    )}
                  </div>
                )}
              </div>
            </Section>

            </>}

            {activeTab === 'sms' && <>

            {/* Step 4: SMS templates */}
            <Section title={t('sms.title')} icon={MessageSquare}
              open={openSections.smsTemplates} onToggle={() => toggleSection('smsTemplates')}>
              <p className="text-xs text-gray-500">{t('sms.hint')}</p>
              <div className="space-y-3">
                {(config.smsTemplates ?? []).map(tpl => (
                  <div key={tpl.id} className="p-3 rounded-xl border space-y-2 bg-gray-50">
                    <div className="flex items-center gap-2">
                      <input value={tpl.name} onChange={e => updateSmsTemplate(tpl.id, { name: e.target.value })}
                        className="flex-1 h-8 px-2 rounded-lg border text-xs outline-none focus:ring-2 bg-white font-semibold"
                        placeholder={t('sms.templateName')} />
                      <button
                        type="button"
                        onClick={() => handleOpenAiGen('sms', tpl.id)}
                        className="px-2 py-1 rounded-lg bg-indigo-50 hover:bg-indigo-100 text-indigo-600 text-[11px] font-medium flex items-center gap-1 transition-colors"
                        title={t('sms.aiGenerate')}
                      >
                        <Sparkles className="h-3 w-3 text-indigo-500" />
                        <span>AI 優化</span>
                      </button>
                      {(config.smsTemplates ?? []).length > 1 && (
                        <button type="button" onClick={() => removeSmsTemplate(tpl.id)}
                          className="p-1.5 rounded-lg hover:bg-red-50 text-gray-400 hover:text-red-500">
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                    <textarea value={tpl.body} onChange={e => updateSmsTemplate(tpl.id, { body: e.target.value })}
                      rows={3} placeholder={t('sms.body')}
                      className="w-full px-2 py-1.5 rounded-lg border text-xs outline-none focus:ring-2 resize-none bg-white" />
                    <div className="text-[10px] text-gray-400 text-right">{t('extra.chars', { n: tpl.body.length })}</div>
                  </div>
                ))}
                <div className="flex gap-2">
                  <button type="button" onClick={addSmsTemplate}
                    className="flex-1 flex items-center gap-1.5 py-2 rounded-lg border-2 border-dashed text-xs text-gray-500 hover:bg-gray-50 justify-center">
                    <Plus className="h-3.5 w-3.5" />{t('sms.addTemplate')}
                  </button>
                  <button type="button" onClick={() => handleOpenAiGen('sms')}
                    className="flex-1 flex items-center gap-1.5 py-2 rounded-lg bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 text-xs text-indigo-700 font-medium transition-colors justify-center">
                    <Sparkles className="h-3.5 w-3.5 text-indigo-600" />{t('sms.aiGenerate')}
                  </button>
                </div>
              </div>
            </Section>

            {/* Step 5: SMS sending rules */}
            <Section title={t('sms.rulesTitle')} icon={Settings2}
              open={openSections.smsRules} onToggle={() => toggleSection('smsRules')}>
              <p className="text-xs text-gray-500">{t('sms.rulesHint')}</p>
              <div className="space-y-3">
                {(config.smsRules ?? []).map((rule, idx) => (
                  <div key={rule.id} className="p-3 rounded-xl border space-y-2 bg-gray-50">
                    <div className="flex items-center gap-2">
                      <span className="text-[10px] font-bold text-gray-400 w-5">{idx + 1}</span>
                      <input value={rule.name} onChange={e => updateSmsRule(rule.id, { name: e.target.value })}
                        className="flex-1 h-8 px-2 rounded-lg border text-xs outline-none focus:ring-2 bg-white font-semibold"
                        placeholder={t('s5e.categoryName')} />
                      {(config.smsRules ?? []).length > 1 && (
                        <button type="button" onClick={() => removeSmsRule(rule.id)}
                          className="p-1.5 rounded-lg hover:bg-red-50 text-gray-400 hover:text-red-500">
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                    <div>
                      <label className="text-[10px] text-gray-500 block mb-0.5">{t('rule.customTag')}</label>
                      <input value={rule.customTag} onChange={e => updateSmsRule(rule.id, { customTag: e.target.value })}
                        className="w-full h-7 px-2 rounded-lg border text-xs outline-none focus:ring-2 bg-white"
                        placeholder={t('s5e.tagPlaceholder')} />
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <label className="text-[10px] text-gray-500 block mb-0.5">{t('rule.minEmp')}</label>
                        <input type="number" min={0} value={rule.minEmployees}
                          onChange={e => updateSmsRule(rule.id, { minEmployees: Number(e.target.value) })}
                          className="w-full h-7 px-2 rounded-lg border text-xs outline-none focus:ring-2 bg-white" />
                      </div>
                      <div>
                        <label className="text-[10px] text-gray-500 block mb-0.5">{t('rule.maxEmp')}</label>
                        <input type="number" min={0} value={rule.maxEmployees}
                          onChange={e => updateSmsRule(rule.id, { maxEmployees: Number(e.target.value) })}
                          className="w-full h-7 px-2 rounded-lg border text-xs outline-none focus:ring-2 bg-white" />
                      </div>
                    </div>
                    <div>
                      <label className="text-[10px] text-gray-500 block mb-0.5">{t('s5e.applyTemplate')}</label>
                      <select value={(config.smsTemplates ?? []).some(x => x.id === rule.templateId) ? rule.templateId : (config.smsTemplates?.[0]?.id ?? '')} onChange={e => updateSmsRule(rule.id, { templateId: e.target.value })}
                        className="w-full h-7 px-2 rounded-lg border text-xs outline-none focus:ring-2 bg-white">
                        {(config.smsTemplates ?? []).map((tpl, ti) => (
                          <option key={tpl.id} value={tpl.id}>{tpl.name || t('def.templateN', { n: ti + 1 })}</option>
                        ))}
                      </select>
                    </div>
                  </div>
                ))}
                <button type="button" onClick={addSmsRule}
                  className="flex items-center gap-1.5 w-full py-2 rounded-lg border-2 border-dashed text-xs text-gray-500 hover:bg-gray-50 justify-center">
                  <Plus className="h-3.5 w-3.5" />{t('s5p.addRule')}
                </button>
                <div className="text-[11px] text-gray-500 bg-blue-50 border border-blue-100 rounded-lg px-3 py-2 leading-relaxed">
                  {t('sms.countryNote')}
                </div>
              </div>
            </Section>

            </>}

            {activeTab === 'zalo' && <>

            {/* Step 4: Zalo ZNS 範本變數 */}
            <Section title={t('zns.title')} icon={MessageSquare}
              open={openSections.znsFields} onToggle={() => toggleSection('znsFields')}>
              <p className="text-xs text-gray-500">{t('zns.hint')}</p>

              {znsStatus && !znsStatus.configured && (
                <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-[11px] text-amber-700 space-y-1">
                  <p className="font-medium">{t('zns.notConfigured')}</p>
                  <a href="/marketing-auto/platforms" className="underline font-medium">{t('zns.goSetup')}</a>
                </div>
              )}
              {znsStatus?.configured && (
                <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-[11px] text-emerald-700">
                  {t('zns.configuredTemplate', { id: znsStatus.templateId ?? '' })}
                </div>
              )}

              <div className="space-y-2">
                {(config.zaloZnsFields ?? []).map(f => (
                  <div key={f.id} className="flex items-center gap-2">
                    <input value={f.key} onChange={e => updateZnsField(f.id, { key: e.target.value })}
                      className="w-36 h-8 px-2 rounded-lg border text-xs outline-none focus:ring-2 bg-white"
                      placeholder={t('zns.fieldKey')} />
                    <input value={f.value} onChange={e => updateZnsField(f.id, { value: e.target.value })}
                      className="flex-1 h-8 px-2 rounded-lg border text-xs outline-none focus:ring-2 bg-white"
                      placeholder={t('zns.fieldValue')} />
                    <button type="button" onClick={() => removeZnsField(f.id)}
                      className="p-1.5 rounded-lg hover:bg-red-50 text-gray-400 hover:text-red-500">
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
                <button type="button" onClick={addZnsField}
                  className="flex items-center gap-1.5 w-full py-2 rounded-lg border-2 border-dashed text-xs text-gray-500 hover:bg-gray-50 justify-center">
                  <Plus className="h-3.5 w-3.5" />{t('zns.addField')}
                </button>
                {(config.zaloZnsFields ?? []).length === 0 && (
                  <p className="text-[11px] text-gray-400">{t('zns.noFields')}</p>
                )}
              </div>
            </Section>

            {/* Step 5: 備援簡訊文字 */}
            <Section title={t('zns.fallbackTitle')} icon={Settings2}
              open={openSections.znsFallback} onToggle={() => toggleSection('znsFallback')}>
              <p className="text-xs text-gray-500">{t('zns.fallbackHint')}</p>
              <textarea value={config.zaloZnsFallbackText} onChange={e => setC('zaloZnsFallbackText', e.target.value)}
                rows={3} placeholder={t('zns.fallbackPlaceholder')}
                className="w-full px-2 py-1.5 rounded-lg border text-xs outline-none focus:ring-2 resize-none bg-white" />
            </Section>

            </>}

          </div>

          {/* ── Right: Run + Results ── */}
          <div className="space-y-4">

            {/* Run button + progress */}
            <div className="p-4 rounded-xl border bg-card space-y-4">
              <button type="button" onClick={runPipeline} disabled={running}
                className="w-full flex items-center justify-center gap-2 py-3 rounded-xl text-sm font-semibold text-white disabled:opacity-60 transition-opacity"
                style={{ background: 'var(--primary)' }}>
                {running ? <><Loader2 className="h-4 w-4 animate-spin" />{t('run.running')}</> : <><Play className="h-4 w-4" />{t('run.exec')}</>}
              </button>

              {/* 存檔進度：設定 + 步驟狀態存後端，客戶名單已自動持久化，可改天續做 */}
              <button type="button" onClick={saveProgress}
                className="w-full flex items-center justify-center gap-2 py-2 rounded-xl text-xs font-medium border hover:bg-gray-50 transition-colors">
                {progressSaved
                  ? <><CheckCircle2 className="h-4 w-4 text-green-500" />{t('extra.saved')}</>
                  : <>💾 {t('extra.saveProgress')}</>}
              </button>

              {(Object.keys(stepStatus).length > 0) && (
                <div className="grid grid-cols-3 gap-2">
                  <StepBadge status={stepStatus.collect ?? 'idle'}
                    label={`${t('run.collect')}${stepMsg.collect ? ` · ${stepMsg.collect}` : ''}`} />
                  <StepBadge status={stepStatus.filter ?? 'idle'}
                    label={`${t('run.analyze')}${stepMsg.filter ? ` · ${stepMsg.filter}` : ''}`} />
                  <StepBadge status={stepStatus.call ?? 'idle'}
                    label={`${t('run.call')}${stepMsg.call ? ` · ${stepMsg.call}` : ''}`} />
                </div>
              )}

              {error && (
                <div className="flex items-start gap-2 p-3 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700">
                  <AlertCircle className="h-3.5 w-3.5 mt-0.5 flex-shrink-0" />{error}
                </div>
              )}
            </div>

            {/* Summary stats */}
            {orgs.length > 0 && (
              <div className="grid grid-cols-3 gap-3">
                {[
                  { label: t('stat.total'), value: orgs.length, color: 'text-gray-700' },
                  { label: t('stat.selected'), value: selectedOrgs.length, color: 'text-green-600' },
                  { label: t('stat.rejected'), value: orgs.length - selectedOrgs.length, color: 'text-red-500' },
                ].map(s => (
                  <div key={s.label} className="p-3 rounded-xl border text-center">
                    <div className={`text-2xl font-bold ${s.color}`}>{s.value}</div>
                    <div className="text-[10px] text-gray-400 mt-0.5">{s.label}</div>
                  </div>
                ))}
              </div>
            )}

            {/* ── Email right panel ── */}
            {activeTab === 'email' && selectedOrgs.length > 0 && (
              <div className="space-y-4">
                <h3 className="text-sm font-semibold text-gray-700">{t('email.sendTitle')}</h3>

                {/* Email input table */}
                {selectedOrgs.filter(o => o.email || (orgEmails[o.id] ?? '')).length === 0 && (
                  <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-[11px] text-amber-700 space-y-1">
                    <p className="font-medium">{t('email.noEmailTitle')}</p>
                    <p>{t.rich('email.noEmailHint', { b: (c) => <strong>{c}</strong> })}</p>
                    <p>{t('email.manualHint')}</p>
                  </div>
                )}
                <div className="border rounded-xl overflow-hidden">
                  <div className="px-3 py-2 bg-gray-50 border-b text-xs text-gray-500 font-medium flex items-center justify-between">
                    <span className="flex items-center gap-1.5">{t('email.perOrgEmail')}
                      {(['all', 'unsent', 'sent'] as const).map(k => (
                        <button key={k} type="button" onClick={() => setEmailListFilter(k)}
                          className={`px-1.5 py-0.5 rounded-full text-[10px] border ${emailListFilter === k ? 'bg-blue-600 text-white border-blue-600' : 'bg-white text-gray-500'}`}>
                          {t(`email.list_${k}`)}
                        </button>
                      ))}
                    </span>
                    <span className="text-gray-400">
                      {t('email.filledCount', { filled: selectedOrgs.filter(o => o.email || orgEmails[o.id]).length, total: selectedOrgs.length })}
                    </span>
                  </div>
                  <div className="max-h-56 overflow-y-auto">
                    {selectedOrgs.filter(o => {
                      if (emailListFilter === 'all') return true
                      const a = orgEmails[o.id] || o.email
                      const sent = !!a && isSentEmail(a)
                      return emailListFilter === 'sent' ? sent : (!!a && !sent)
                    }).map(o => {
                      const info = sentInfo(orgEmails[o.id] || o.email || '')
                      return (
                      <div key={o.id} className="flex items-center gap-2 px-3 py-1.5 border-b last:border-0">
                        <div className="flex-1 min-w-0">
                          <div className="text-xs font-medium truncate flex items-center gap-1">
                            <span className="truncate">{o.name}</span>
                            {(orgEmails[o.id] || o.email) && (
                              <span className={`shrink-0 px-1.5 rounded-full text-[9px] ${!info ? 'bg-gray-100 text-gray-500' : info.status === 'clicked' ? 'bg-violet-50 text-violet-700' : info.status === 'opened' ? 'bg-emerald-50 text-emerald-700' : 'bg-blue-50 text-blue-700'}`}>
                                {info ? te(`st.${info.status}`) : t('email.notSent')}{info && info.groups.size > 1 ? ` ×${info.groups.size}` : ''}
                              </span>
                            )}
                          </div>
                          <div className="text-[10px] text-gray-400">
                            {CATEGORIES.find(c => c.id === o.aiCategory)?.emoji} {catLabel(t, o.aiCategory)}
                          </div>
                        </div>
                        <input
                          value={orgEmails[o.id] ?? o.email ?? ''}
                          onChange={e => setOrgEmails(prev => ({ ...prev, [o.id]: e.target.value }))}
                          placeholder="email@example.com"
                          className="w-44 h-7 px-2 rounded-lg border text-xs outline-none focus:ring-2"
                        />
                      </div>
                      )
                    })}
                  </div>
                </div>

                {/* Rule-based send panels */}
                {(config.emailRules ?? []).map(rule => {
                  // 規則指向的模板已刪除時，與下拉選單顯示一致，改用第一個模板
                  const tpl = config.emailTemplates.find(t => t.id === rule.templateId) ?? config.emailTemplates[0]
                  const withEmail = selectedOrgs.filter(o => {
                    const addr = orgEmails[o.id] || o.email
                    if (!addr) return false
                    return matchEmailRule(o, rule)
                  })
                  const targets = withEmail.filter(o => !isSentEmail(orgEmails[o.id] || o.email || ''))
                  const skippedSent = withEmail.length - targets.length
                  const result = emailResults[rule.id]
                  const isSending = sendingEmail === rule.id
                  const fuTpl = config.emailTemplates.find(x => x.id === rule.followupTemplateId)
                  const fuGroup = followupGroup(rule)
                  const fuTargets = withEmail.filter(o => { const i = sentInfo(orgEmails[o.id] || o.email || ''); return !!i && !i.groups.has(fuGroup) })
                  const fuResult = emailResults[`${rule.id}:fu`]
                  const fuSending = sendingEmail === `${rule.id}:fu`
                  return (
                    <div key={rule.id} className="p-4 rounded-xl border space-y-2">
                      <div className="flex items-center justify-between">
                        <div>
                          <div className="text-sm font-semibold">{rule.name}</div>
                          <div className="text-[10px] text-gray-400 mt-0.5">
                            {t('email.templateLabel', { name: tpl?.name ?? t('email.notSet') })}{' · '}{t('email.hasEmail', { count: withEmail.length })}
                            {skippedSent > 0 && <>{' · '}<span className="text-emerald-600">{t('email.skippedSent', { count: skippedSent })}</span></>}
                          </div>
                        </div>
                        <button type="button"
                          onClick={() => tpl && batchEmail(rule, tpl)}
                          disabled={isSending || targets.length === 0 || !tpl?.subject || !tpl?.body}
                          className="flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium text-white disabled:opacity-50"
                          style={{ background: 'var(--primary)' }}>
                          {isSending ? <><Loader2 className="h-3 w-3 animate-spin" />{t('email.sending')}</> : <><Mail className="h-3 w-3" />{t('email.sendN', { count: targets.length })}</>}
                        </button>
                      </div>
                      {tpl?.subject && (
                        <div className="text-[10px] text-gray-500 bg-gray-50 px-2 py-1.5 rounded-lg">
                          {t('email.subjectPrefix')}{tpl.subject.slice(0, 60)}{tpl.subject.length > 60 ? '…' : ''}
                        </div>
                      )}
                      {result && (
                        <div className="flex gap-3 text-xs">
                          <span className="text-green-600">{t('res.success', { n: result.ok })}</span>
                          {result.fail > 0 && <span className="text-red-500">{t('res.fail', { n: result.fail })}</span>}
                          {(result.skipped ?? 0) > 0 && <span className="text-gray-500">{t('email.skippedSent', { count: result.skipped ?? 0 })}</span>}
                        </div>
                      )}
                      {result?.errors?.map(m => <div key={m} className="text-[10px] text-red-500 break-all">{m}</div>)}
                      {fuTpl && (
                        <div className="pt-2 border-t space-y-1.5">
                          <div className="flex items-center justify-between gap-2">
                            <div className="text-[10px] text-gray-500">
                              {t('email.followupLabel', { name: fuTpl.name })}
                              {fuTpl.subject && <div className="text-gray-400">{t('email.subjectPrefix')}{fuTpl.subject.slice(0, 50)}</div>}
                            </div>
                            <button type="button"
                              onClick={() => batchEmail(rule, fuTpl, 'followup')}
                              disabled={fuSending || fuTargets.length === 0 || !fuTpl.subject || !fuTpl.body}
                              className="shrink-0 flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border border-blue-600 text-blue-700 disabled:opacity-50">
                              {fuSending ? <><Loader2 className="h-3 w-3 animate-spin" />{t('email.sending')}</> : <><Mail className="h-3 w-3" />{t('email.followupSendN', { count: fuTargets.length })}</>}
                            </button>
                          </div>
                          {fuResult && (
                            <div className="flex gap-3 text-xs">
                              <span className="text-green-600">{t('res.success', { n: fuResult.ok })}</span>
                              {fuResult.fail > 0 && <span className="text-red-500">{t('res.fail', { n: fuResult.fail })}</span>}
                            </div>
                          )}
                          {fuResult?.errors?.map(m => <div key={m} className="text-[10px] text-red-500 break-all">{m}</div>)}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )}

            {activeTab === 'email' && <EmailTracking refreshKey={emailTrackKey} />}

            {/* ── SMS right panel ── */}
            {activeTab === 'sms' && selectedOrgs.length > 0 && (
              <div className="space-y-4">
                <h3 className="text-sm font-semibold text-gray-700">{t('sms.sendTitle')}</h3>

                {selectedOrgs.filter(o => o.phoneNormalized).length === 0 && (
                  <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-[11px] text-amber-700 space-y-1">
                    <p className="font-medium">{t('sms.noPhoneTitle')}</p>
                    <p>{t('sms.noPhoneHint')}</p>
                  </div>
                )}

                {/* Rule-based send panels */}
                {(config.smsRules ?? []).map(rule => {
                  const tpl = (config.smsTemplates ?? []).find(s => s.id === rule.templateId) ?? config.smsTemplates?.[0]
                  const targets = selectedOrgs.filter(o => o.phoneNormalized && matchSmsRule(o, rule))
                  const result = smsResults[rule.id]
                  const isSending = sendingSms === rule.id
                  return (
                    <div key={rule.id} className="p-4 rounded-xl border space-y-2">
                      <div className="flex items-center justify-between">
                        <div>
                          <div className="text-sm font-semibold">{rule.name}</div>
                          <div className="text-[10px] text-gray-400 mt-0.5">
                            {t('sms.templateLabel', { name: tpl?.name ?? t('email.notSet') })}{' · '}{t('sms.hasPhone', { count: targets.length })}
                          </div>
                        </div>
                        <button type="button"
                          onClick={() => tpl && batchSms(rule, tpl)}
                          disabled={isSending || targets.length === 0 || !tpl?.body?.trim()}
                          className="flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium text-white disabled:opacity-50"
                          style={{ background: 'var(--primary)' }}>
                          {isSending ? <><Loader2 className="h-3 w-3 animate-spin" />{t('sms.sending')}</> : <><MessageSquare className="h-3 w-3" />{t('sms.sendN', { count: targets.length })}</>}
                        </button>
                      </div>
                      <div className="text-[10px] text-gray-500 bg-gray-50 px-2 py-1.5 rounded-lg">
                        {t('sms.bodyPrefix')}{tpl?.body ? `${tpl.body.slice(0, 60)}${tpl.body.length > 60 ? '…' : ''}` : t('sms.noBody')}
                      </div>
                      {result && (
                        <div className="flex gap-3 text-xs">
                          <span className="text-green-600">{t('res.success', { n: result.ok })}</span>
                          {result.fail > 0 && <span className="text-red-500">{t('res.fail', { n: result.fail })}</span>}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )}

            {/* ── Zalo ZNS right panel ── */}
            {activeTab === 'zalo' && selectedOrgs.length > 0 && (
              <div className="space-y-4">
                <h3 className="text-sm font-semibold text-gray-700">{t('zns.sendTitle')}</h3>

                {vnOrgs.length === 0 && (
                  <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-[11px] text-amber-700 space-y-1">
                    <p className="font-medium">{t('zns.noVnTitle')}</p>
                    <p>{t('zns.noVnHint')}</p>
                  </div>
                )}

                <div className="p-4 rounded-xl border space-y-2">
                  <div className="flex items-center justify-between">
                    <div className="text-[10px] text-gray-400">{t('zns.hasVnPhone', { count: vnOrgs.length })}</div>
                    <button type="button"
                      onClick={batchZalo}
                      disabled={sendingZns || vnOrgs.length === 0 || !znsStatus?.configured || !config.zaloZnsFallbackText.trim()}
                      className="flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium text-white disabled:opacity-50"
                      style={{ background: 'var(--primary)' }}>
                      {sendingZns ? <><Loader2 className="h-3 w-3 animate-spin" />{t('zns.sending')}</> : <><MessageSquare className="h-3 w-3" />{t('zns.sendN', { count: vnOrgs.length })}</>}
                    </button>
                  </div>
                  {znsResult && (
                    <div className="flex gap-3 text-xs">
                      <span className="text-green-600">{t('res.success', { n: znsResult.ok })}</span>
                      {znsResult.fail > 0 && <span className="text-red-500">{t('res.fail', { n: znsResult.fail })}</span>}
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* ── Phone right panel ── */}
            {/* By-rule call panels */}
            {activeTab === 'phone' && byRule.length > 0 && (
              <div className="space-y-3">
                <h3 className="text-sm font-semibold text-gray-700">{t('phone.groupTitle')}</h3>
                {byRule.map(({ rule, matched, script }) => {
                  const phones = matched.filter(o => o.phoneNormalized).map(o => o.phoneNormalized!)
                  const result = callResults[rule.id]
                  const isCalling = callingRule === rule.id
                  return (
                    <div key={rule.id} className="p-4 rounded-xl border space-y-3">
                      <div className="flex items-center justify-between">
                        <div>
                          <div className="text-sm font-semibold">{rule.name}</div>
                          <div className="text-[10px] text-gray-400 mt-0.5">
                            {conditionSummary(rule.condition, t)} · {t('phone.matchedPhones', { matched: matched.length, phones: phones.length })}
                          </div>
                        </div>
                        {script ? (
                          <button type="button"
                            onClick={() => batchCall(rule.id, phones, script)}
                            disabled={isCalling || phones.length === 0}
                            className="flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium text-white disabled:opacity-50"
                            style={{ background: 'var(--primary)' }}>
                            {isCalling ? <><Loader2 className="h-3 w-3 animate-spin" />{t('phone.calling')}</> : <><PhoneCall className="h-3 w-3" />{t('phone.callN', { count: phones.length })}</>}
                          </button>
                        ) : (
                          <span className="text-[10px] text-gray-400 px-2">{t('phone.noScript')}</span>
                        )}
                      </div>
                      {script && (
                        <div className="text-[10px] text-gray-500 bg-gray-50 px-2 py-1.5 rounded-lg">
                          {t('phone.scriptPrefix')}{script.name}
                        </div>
                      )}
                      {result && (
                        <div className="flex gap-3 text-xs">
                          <span className="text-green-600">{t('res.success', { n: result.ok })}</span>
                          {result.fail > 0 && <span className="text-red-500">{t('res.fail', { n: result.fail })}</span>}
                        </div>
                      )}
                      <div className="space-y-1 max-h-40 overflow-y-auto">
                        {matched.map(o => (
                          <div key={o.id} className="flex items-start gap-2 text-[11px] py-1 border-t first:border-0">
                            <div className="flex-1 min-w-0">
                              <div className="font-medium truncate">{o.name}</div>
                              {o.address && <div className="text-gray-400 truncate">{o.address}</div>}
                              {o.employeeHint && <div className="text-gray-400">{o.employeeHint}</div>}
                            </div>
                            <div className="flex-shrink-0 text-right space-y-0.5">
                              {o.phoneNormalized
                                ? <div className="text-green-600">{isMobile(o.phoneNormalized) ? '📱' : '☎️'} {o.phoneNormalized}</div>
                                : <div className="text-gray-300">{t('phone.noPhone')}</div>
                              }
                              {o.nearestBranch && (
                                <div className="text-gray-400">{o.nearestBranch} {o.nearestBranchDistance}km</div>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )
                })}
              </div>
            )}

            {/* Unmapped orgs */}
            {activeTab === 'phone' && unmapped.length > 0 && (
              <details className="border rounded-xl">
                <summary className="px-4 py-3 text-xs text-gray-500 cursor-pointer hover:bg-gray-50 select-none">
                  {t('phone.unmappedCount', { count: unmapped.length })}
                </summary>
                <div className="px-4 pb-3 space-y-1 max-h-48 overflow-y-auto">
                  {unmapped.map(o => (
                    <div key={o.id} className="flex items-start gap-2 py-1 border-t first:border-0 text-[11px]">
                      <Users className="h-3 w-3 text-gray-300 mt-0.5 flex-shrink-0" />
                      <div className="flex-1">
                        <div className="font-medium">{o.name}</div>
                        <div className="text-gray-400">
                          {CATEGORIES.find(c => c.id === o.aiCategory)?.emoji} {catLabel(t, o.aiCategory)}
                          {o.phoneNormalized && ` · ${isMobile(o.phoneNormalized) ? '📱' : '☎️'} ${o.phoneNormalized}`}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </details>
            )}

            {/* Filtered-out orgs */}
            {activeTab === 'phone' && orgs.filter(o => !o.selected).length > 0 && (
              <details className="border rounded-xl">
                <summary className="px-4 py-3 text-xs text-gray-500 cursor-pointer hover:bg-gray-50 select-none">
                  {t('phone.rejectedCount', { count: orgs.filter(o => !o.selected).length })}
                </summary>
                <div className="px-4 pb-3 space-y-1 max-h-48 overflow-y-auto">
                  {orgs.filter(o => !o.selected).map(o => (
                    <div key={o.id} className="flex items-start gap-2 py-1 border-t first:border-0 text-[11px]">
                      <XCircle className="h-3 w-3 text-red-400 mt-0.5 flex-shrink-0" />
                      <div>
                        <div className="font-medium">{o.name}</div>
                        <div className="text-gray-400">{o.filterReason}</div>
                      </div>
                    </div>
                  ))}
                </div>
              </details>
            )}

            {/* 客戶名單管理：勾選 / 刪除 / 匯出 */}
            {activeTab === 'phone' && orgs.length > 0 && (
              <div className="border rounded-xl">
                <div className="flex items-center justify-between px-4 py-3 border-b">
                  <span className="text-xs font-medium text-gray-700">{t('extra.listHeader', { n: orgs.length, sel: selectedOrgs.length })}</span>
                  <div className="flex items-center gap-2">
                    <button type="button" onClick={exportCsv}
                      className="px-2.5 py-1 rounded-lg border text-[11px] hover:bg-gray-50">⬇️ {t('extra.exportCsv')}</button>
                    <button type="button"
                      onClick={() => { if (confirm(t('extra.confirmClear'))) { setOrgs([]); fetch('/api/marketing/prospect-orgs', { method: 'DELETE' }).catch(() => {}) } }}
                      className="px-2.5 py-1 rounded-lg border text-[11px] text-red-500 hover:bg-red-50">{t('extra.clear')}</button>
                  </div>
                </div>
                <div className="max-h-72 overflow-y-auto divide-y">
                  {orgs.map(o => (
                    <div key={o.id} className="flex items-center gap-2 px-3 py-2 text-[11px] hover:bg-gray-50">
                      <input type="checkbox" checked={o.selected} onChange={() => toggleSelected(o)}
                        className="flex-shrink-0 h-3.5 w-3.5" />
                      <div className="flex-1 min-w-0">
                        <div className="font-medium truncate">
                          {o.name}
                          {o.callStatus === 'called' && <span className="ml-1.5 px-1 py-0.5 rounded bg-amber-100 text-amber-700">{t('extra.called')}</span>}
                          {o.callStatus === 'joined' && <span className="ml-1.5 px-1 py-0.5 rounded bg-green-100 text-green-700">{t('extra.joined')}</span>}
                          {(o.searchCount ?? 1) > 1 && <span className="ml-1.5 text-gray-400">×{o.searchCount}</span>}
                        </div>
                        {o.address && <div className="text-gray-400 truncate">{o.address}</div>}
                      </div>
                      <div className="flex-shrink-0 text-right text-gray-500 whitespace-nowrap">
                        {o.phoneNormalized
                          ? <span className="text-green-600">{isMobile(o.phoneNormalized) ? '📱' : '☎️'} {o.phoneNormalized}</span>
                          : <span className="text-gray-300">—</span>}
                      </div>
                      <button type="button" onClick={() => deleteOrg(o)}
                        className="flex-shrink-0 p-1 rounded hover:bg-red-50 text-gray-400 hover:text-red-500">
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* All selected orgs table */}
            {activeTab === 'phone' && selectedOrgs.length > 0 && (
              <details className="border rounded-xl">
                <summary className="px-4 py-3 text-xs text-gray-600 font-medium cursor-pointer hover:bg-gray-50 select-none">
                  {t('phone.selectedListCount', { count: selectedOrgs.length })}
                </summary>
                <div className="overflow-x-auto">
                  <table className="w-full text-[11px]">
                    <thead>
                      <tr className="border-b bg-gray-50 text-gray-500">
                        <th className="px-3 py-2 text-left font-medium">{t('phone.colOrg')}</th>
                        <th className="px-3 py-2 text-left font-medium">{t('phone.colCategory')}</th>
                        <th className="px-3 py-2 text-left font-medium">{t('phone.colPhone')}</th>
                        <th className="px-3 py-2 text-left font-medium">{t('phone.colRule')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {selectedOrgs.map(o => {
                        const ruleId = orgRuleMap[o.id]
                        const ruleName = ruleId ? config.routingRules.find(r => r.id === ruleId)?.name : undefined
                        return (
                          <tr key={o.id} className="border-b last:border-0 hover:bg-gray-50">
                            <td className="px-3 py-2">
                              <div className="font-medium">{o.name}</div>
                              {o.address && <div className="text-gray-400 truncate max-w-[150px]">{o.address}</div>}
                            </td>
                            <td className="px-3 py-2 whitespace-nowrap">
                              {CATEGORIES.find(c => c.id === o.aiCategory)?.emoji}{' '}
                              {catLabel(t, o.aiCategory)}
                            </td>
                            <td className="px-3 py-2 whitespace-nowrap">
                              {o.phoneNormalized
                                ? <span className="text-green-600">{isMobile(o.phoneNormalized) ? '📱' : '☎️'} {o.phoneNormalized}</span>
                                : <span className="text-gray-300">—</span>
                              }
                            </td>
                            <td className="px-3 py-2 whitespace-nowrap text-gray-500">
                              {ruleName ?? <span className="text-gray-300">{t('phone.unassigned')}</span>}
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              </details>
            )}
          </div>
        </div>}

        {/* ── AI 腳本生成 Modal ── */}
        {aiGenOpen && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm animate-in fade-in">
            <div className="bg-white rounded-2xl shadow-2xl border w-full max-w-md overflow-hidden animate-in zoom-in-95">
              <div className="px-5 py-4 border-b flex items-center justify-between bg-gradient-to-r from-indigo-50 to-purple-50">
                <div className="flex items-center gap-2">
                  <div className="w-8 h-8 rounded-lg bg-indigo-600 text-white flex items-center justify-center">
                    <Sparkles className="h-4 w-4" />
                  </div>
                  <div>
                    <h3 className="text-sm font-bold text-gray-900">
                      {aiGenChannel === 'phone' && 'AI 撰寫電話語音腳本'}
                      {aiGenChannel === 'email' && 'AI 撰寫 Email 開發信'}
                      {aiGenChannel === 'sms' && 'AI 撰寫行銷簡訊'}
                    </h3>
                    <p className="text-[11px] text-gray-500">
                      自動結合公司品牌資料與核心價值，打造高轉換腳本
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setAiGenOpen(false)}
                  className="p-1.5 rounded-lg text-gray-400 hover:text-gray-600 hover:bg-gray-100 transition-colors"
                >
                  <XCircle className="h-5 w-5" />
                </button>
              </div>

              <div className="p-5 space-y-3.5">
                {aiGenError && (
                  <div className="p-2.5 rounded-lg bg-red-50 border border-red-200 text-red-600 text-xs flex items-center gap-1.5">
                    <AlertCircle className="h-4 w-4 shrink-0" />
                    <span>{aiGenError}</span>
                  </div>
                )}

                <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1">
                    本次行銷主題 / 優惠訴求
                    <span className="text-[10px] text-gray-400 font-normal ml-1">（選填，留空將以品牌特色全自動發揮）</span>
                  </label>
                  <input
                    type="text"
                    value={aiGenTopic}
                    onChange={e => setAiGenTopic(e.target.value)}
                    placeholder="例如：秋季新品特惠、企業專屬特約折扣、預約體驗禮..."
                    className="w-full h-9 px-3 rounded-lg border text-xs outline-none focus:ring-2 focus:ring-indigo-500 bg-white"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1">
                    目標受眾 / 產業類別
                    <span className="text-[10px] text-gray-400 font-normal ml-1">（選填）</span>
                  </label>
                  <input
                    type="text"
                    value={aiGenAudience}
                    onChange={e => setAiGenAudience(e.target.value)}
                    placeholder="例如：周邊辦公大樓員工、餐飲同業、園區企業採購..."
                    className="w-full h-9 px-3 rounded-lg border text-xs outline-none focus:ring-2 focus:ring-indigo-500 bg-white"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1">
                    語調風格
                    <span className="text-[10px] text-gray-400 font-normal ml-1">（選填）</span>
                  </label>
                  <input
                    type="text"
                    value={aiGenTone}
                    onChange={e => setAiGenTone(e.target.value)}
                    placeholder="例如：熱情親切、商務專業、限時急迫..."
                    className="w-full h-9 px-3 rounded-lg border text-xs outline-none focus:ring-2 focus:ring-indigo-500 bg-white"
                  />
                </div>

                {aiGenTargetId && (
                  <p className="text-[11px] text-indigo-600 bg-indigo-50/60 rounded-lg p-2 border border-indigo-100">
                    💡 將基於目前選取的模板內容進行 AI 優化重寫，產出後直接替換。
                  </p>
                )}
              </div>

              <div className="px-5 py-3.5 bg-gray-50 border-t flex items-center justify-end gap-2">
                <button
                  type="button"
                  disabled={aiGenLoading}
                  onClick={() => setAiGenOpen(false)}
                  className="px-3.5 py-2 rounded-lg border bg-white hover:bg-gray-50 text-xs font-medium text-gray-700 transition-colors"
                >
                  取消
                </button>
                <button
                  type="button"
                  disabled={aiGenLoading}
                  onClick={handleRunAiGen}
                  className="px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold flex items-center gap-1.5 shadow-sm transition-colors disabled:opacity-50"
                >
                  {aiGenLoading ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      <span>AI 生成中...</span>
                    </>
                  ) : (
                    <>
                      <Sparkles className="h-3.5 w-3.5" />
                      <span>{aiGenTargetId ? '立即優化' : '立即生成'}</span>
                    </>
                  )}
                </button>
              </div>
            </div>
          </div>
        )}

      </div>
    </div>
  )
}
