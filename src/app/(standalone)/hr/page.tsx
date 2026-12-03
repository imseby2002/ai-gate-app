'use client'

import { ChannelAccountPicker } from '@/components/channels/ChannelAccountPicker'
import { useState, useEffect, useCallback, useRef, useContext, createContext, ReactNode, type ChangeEvent } from 'react'
import Link from 'next/link'
import { useTranslations, useLocale } from 'next-intl'
import { Users, DollarSign, Calendar, Plus, Pencil, Trash2, Check, X, ChevronDown, ChevronUp, Loader2, AlertCircle, Building2, Phone, Mail, Briefcase, CreditCard, Zap, Wallet, Upload, Shield, Clock, Download, UserPlus, ArrowRight, ClipboardCheck, Store, Video, FileSpreadsheet, HeartHandshake, Send, FileText, KeyRound, Copy, Link2, UserCheck, BookOpen, Wand2, MapPinned, ListChecks } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card, CardHeader, CardTitle, CardContent } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Input } from '@/components/ui/input'
import { ExcelImportModal } from '@/components/common/ExcelImportModal'
import { parseVnPayrollFile } from '@/lib/hr/payroll-vn'
import type { ImportColumn } from '@/lib/excel/universal-import'
import { ContractsTab } from '@/components/hr/ContractsTab'
import { PersonDetail } from '@/components/hr/PersonDetail'
import { UnionTab } from '@/components/hr/UnionTab'
import { EvaluationTab } from '@/components/hr/EvaluationTab'
import { WorkTasksAdmin } from '@/components/shift/WorkTasksAdmin'
import { getLocalizedUnitAreas } from '@/lib/org-units'
import { portalMessage, portalUrl, zaloUrl } from '@/lib/hr/portal-link'

// ─── Types ───────────────────────────────────────────────────────
type Tab = 'recruitment' | 'attendance' | 'workTasks' | 'payroll' | 'evaluation' | 'contracts' | 'insurance' | 'union' | 'employees' | 'leave'

interface Employee {
  id: string
  name: string
  email: string
  phone: string
  department: string
  position: string
  employment_type: string
  hire_date: string | null
  base_salary: number
  bank_account: string
  id_number: string
  notes: string
  status: string
  staff_category: string
  insurance_required: boolean
  insurance_status: string
  insurance_number: string
  insurance_salary: number
  hourly_rate: number
  attendance_no: string
  payroll_code: string
  store: string
  bank_name: string
  birthday: string | null
  units: string[]
  store_locked: boolean
  managed_stores?: string[]
  profile_id: string | null
  company_email?: string | null
  company_email_pending?: string | null
  created_at: string
  profile_edit?: { open: boolean; until: string | null; updated_at: string | null }
  resume_text?: string
  candidate_id?: string | null
}

interface SysAccount { id: string; full_name: string | null; email: string | null; employee: { id: string; name: string } | null }

interface InsSettings { insurance_mode: string; insurance_threshold: number; insurance_currency: string; timezone?: string }
const DEFAULT_INS_SETTINGS: InsSettings = { insurance_mode: 'threshold', insurance_threshold: 5000000, insurance_currency: 'VND' }

// 建議是否需投保：正職即刻投保；工讀依公司政策（全員 or 月薪超過門檻）
function suggestInsurance(staffCategory: string, monthlySalary: number, s: InsSettings): boolean {
  if (staffCategory === 'fulltime') return true
  if (s.insurance_mode === 'all') return true
  return monthlySalary > s.insurance_threshold
}

const STAFF_CATEGORIES = ['fulltime', 'hourly']
const INS_STATUSES = ['none', 'pending', 'enrolled']
const getStaffLabel = (t: (key: string) => string): Record<string, string> => ({ fulltime: t('staffFulltime'), hourly: t('staffHourly') })
const getInsStatusLabel = (t: (key: string) => string): Record<string, string> => ({ none: t('insNone'), pending: t('insPending'), enrolled: t('insEnrolled') })

interface EvalSummary { bonus: number; reward: number; penalty: number }

interface Payroll {
  id: string
  employee_id: string
  year: number
  month: number
  base_salary: number
  allowances: number
  deductions: number
  bonus: number
  net_pay: number
  status: string
  paid_at: string | null
  notes: string
  hr_employees: { name: string; department: string; position: string } | null
  // 會計薪資表明細（匯入時填入）
  payroll_code?: string
  store?: string
  position?: string
  rank?: string
  source?: string
  [detail: string]: unknown
}

// 薪資明細欄位（對應越南會計薪資表 bảng lương）
const PAYROLL_DETAIL_FIELDS = [
  'ot_hours', 'insurance_salary', 'responsibility_pay', 'overtime_pay', 'meal_travel_allowance',
  'monthly_bonus', 'responsibility_bonus', 'kpi_bonus', 'revenue_bonus', 'holiday_bonus', 'commission',
  'gross_total', 'non_taxable_income', 'taxable_income',
  'penalty', 'employee_insurance', 'union_fee', 'uniform_fee',
  'personal_deduction', 'dependent_deduction', 'assessable_contract', 'assessable_casual', 'pit_contract', 'pit_casual',
  'employer_insurance', 'employer_union',
] as const

interface Leave {
  id: string
  employee_id: string
  leave_type: string
  start_date: string
  end_date: string
  days: number
  reason: string
  status: string
  notes: string
  created_at: string
  hr_employees: { name: string; department: string; position: string } | null
}

// ─── Constants ───────────────────────────────────────────────────
const EMPLOYMENT_TYPES = ['full-time', 'part-time', 'contract', 'intern']
const EMP_STATUS = ['active', 'inactive', 'resigned']
const LEAVE_TYPES = ['annual', 'sick', 'personal', 'maternity', 'paternity', 'unpaid', 'other']
const LEAVE_STATUS = ['approved', 'pending', 'rejected']
const PAYROLL_STATUS = ['pending', 'paid']

const EMPTY_EMP: Omit<Employee, 'id' | 'created_at'> = {
  name: '', email: '', phone: '', department: '', position: '',
  employment_type: 'full-time', hire_date: null, base_salary: 0,
  bank_account: '', id_number: '', notes: '', status: 'active',
  staff_category: 'fulltime', insurance_required: false, insurance_status: 'none',
  insurance_number: '', insurance_salary: 0,
  hourly_rate: 0, attendance_no: '', payroll_code: '', store: '', bank_name: '',
  birthday: null, units: [], store_locked: true, managed_stores: [], profile_id: null, company_email: '',
}

const getLabels = (t: (key: string) => string): Record<string, string> => ({
  'full-time': t('empFullTime'), 'part-time': t('empPartTime'), 'contract': t('empContract'), 'intern': t('empIntern'),
  'active': t('empActive'), 'inactive': t('empInactive'), 'resigned': t('empResigned'),
  'annual': t('leaveAnnual'), 'sick': t('leaveSick'), 'personal': t('leavePersonal'), 'maternity': t('leaveMaternity'),
  'paternity': t('leavePaternity'), 'unpaid': t('leaveUnpaid'), 'other': t('leaveOther'),
  'pending': t('statusPending'), 'approved': t('statusApproved'), 'rejected': t('statusRejected'),
  'paid': t('statusPaid'),
})

const fmt = (n: number, locale: string) => Math.round(n).toLocaleString(locale === 'vi' ? 'vi-VN' : locale === 'en' ? 'en-US' : 'zh-TW')
// 公司薪資幣別（人事設定，預設 VND）
const CurrencyCtx = createContext('VND')
const CURRENCIES = ['VND', 'TWD', 'USD', 'CNY', 'JPY', 'THB']
const TIMEZONES = ['Asia/Ho_Chi_Minh', 'Asia/Taipei', 'Asia/Shanghai', 'Asia/Tokyo', 'Asia/Bangkok', 'Asia/Singapore']
const fmtDate = (s: string | null | undefined, locale: string) => s ? new Date(s).toLocaleDateString(locale === 'vi' ? 'vi-VN' : locale === 'en' ? 'en-US' : 'zh-TW') : '—'

// ─── 批次匯入欄位設定 ─────────────────────────────────────────
const EMPLOYEE_IMPORT_COLUMNS: ImportColumn[] = [
  { key: 'name', label: '姓名', required: true, example: '王小明', aliases: ['name', '全名'] },
  { key: 'email', label: 'Email', example: 'ming@example.com', aliases: ['email', '信箱'] },
  { key: 'phone', label: '電話', example: '0912345678', aliases: ['phone', '手機'] },
  { key: 'department', label: '部門', example: '門市', aliases: ['department', '單位'] },
  { key: 'position', label: '職稱', example: '店員', aliases: ['position', '職稱', '職務'] },
  { key: 'staff_category', label: '正兼職', example: '正職', aliases: ['staff_category', '正兼職', '類別'] },
  { key: 'employment_type', label: '聘用類型', example: '全職', aliases: ['employment_type', '聘用類型'] },
  { key: 'hire_date', label: '到職日', example: '2025-01-15', aliases: ['hire_date', '到職日', '到職日期'] },
  { key: 'base_salary', label: '底薪', example: 36000, aliases: ['base_salary', '底薪', '月薪'] },
  { key: 'hourly_rate', label: '時薪', example: 0, aliases: ['hourly_rate', '時薪'] },
  { key: 'store', label: '門市', example: 'YL', aliases: ['store', '門市'] },
  { key: 'attendance_no', label: '考勤工號', example: '001', aliases: ['attendance_no', '考勤工號', '出勤編號'] },
  { key: 'bank_account', label: '銀行帳號', example: '1234567890', aliases: ['bank_account', '銀行帳號'] },
  { key: 'bank_name', label: '收款銀行', example: '國泰世華', aliases: ['bank_name', '收款銀行', '銀行名稱'] },
  { key: 'id_number', label: '身分證字號', example: 'A123456789', aliases: ['id_number', '身分證字號', '身分證'] },
  { key: 'status', label: '狀態', example: '在職', aliases: ['status', '狀態'] },
  { key: 'notes', label: '備註', example: '', aliases: ['notes', '備註'] },
]

const PAYROLL_IMPORT_COLUMNS: ImportColumn[] = [
  { key: 'name', label: '員工姓名', required: true, example: '王小明', aliases: ['name', '姓名', '員工姓名'] },
  { key: 'year', label: '年', required: true, example: new Date().getFullYear(), aliases: ['year', '年度', '年'] },
  { key: 'month', label: '月', required: true, example: new Date().getMonth() + 1, aliases: ['month', '月份', '月'] },
  { key: 'base_salary', label: '底薪', example: 36000, aliases: ['base_salary', '底薪'] },
  { key: 'allowances', label: '加給', example: 2000, aliases: ['allowances', '加給', '津貼'] },
  { key: 'deductions', label: '扣除', example: 1000, aliases: ['deductions', '扣除', '扣款'] },
  { key: 'bonus', label: '獎金', example: 5000, aliases: ['bonus', '獎金'] },
  { key: 'notes', label: '備註', example: '', aliases: ['notes', '備註'] },
]

const CANDIDATE_IMPORT_COLUMNS: ImportColumn[] = [
  { key: 'name', label: '姓名', required: true, example: '李大同', aliases: ['name', '姓名', '應徵者'] },
  { key: 'phone', label: '電話', example: '0987654321', aliases: ['phone', '電話', '手機'] },
  { key: 'email', label: 'Email', example: 'candidate@example.com', aliases: ['email', '信箱'] },
  { key: 'position', label: '應徵職務', example: '調飲師', aliases: ['position', '應徵職務', '應徵職稱'] },
  { key: 'store', label: '應徵門市', example: 'YL', aliases: ['store', '應徵門市', '門市'] },
  { key: 'staff_category', label: '正兼職', example: '正職', aliases: ['staff_category', '正兼職'] },
  { key: 'stage', label: '應徵階段', example: 'applied', aliases: ['stage', '階段', '應徵階段'] },
  { key: 'birthday', label: '生日', example: '2000-01-01', aliases: ['birthday', '生日'] },
  { key: 'id_number', label: '身分證號', example: 'B123456789', aliases: ['id_number', '身分證號'] },
]

const INSURANCE_IMPORT_COLUMNS: ImportColumn[] = [
  { key: 'name', label: '員工姓名', required: true, example: '王小明', aliases: ['name', '姓名', '員工姓名'] },
  { key: 'id_number', label: '身分證號', example: 'A123456789', aliases: ['id_number', '身分證號', '身分證'] },
  { key: 'attendance_no', label: '考勤工號', example: '001', aliases: ['attendance_no', '考勤工號'] },
  { key: 'insurance_required', label: '是否需投保', example: '是', aliases: ['insurance_required', '需投保', '是否投保'] },
  { key: 'insurance_status', label: '投保狀態', example: '已投保', aliases: ['insurance_status', '投保狀態', '狀態'] },
  { key: 'insurance_number', label: '保險證號', example: 'INS12345', aliases: ['insurance_number', '保險證號', '保號'] },
  { key: 'insurance_salary', label: '投保薪資', example: 36000, aliases: ['insurance_salary', '投保薪資', '投保級距'] },
]

const LEAVE_IMPORT_COLUMNS: ImportColumn[] = [
  { key: 'name', label: '員工姓名', required: true, example: '王小明', aliases: ['name', '姓名', '員工姓名'] },
  { key: 'attendance_no', label: '考勤工號', example: '001', aliases: ['attendance_no', '考勤工號'] },
  { key: 'leave_type', label: '假別', required: true, example: '特休', aliases: ['leave_type', '假別', '請假類別'] },
  { key: 'start_date', label: '開始日期', required: true, example: '2026-03-01', aliases: ['start_date', '開始日期', '起始日'] },
  { key: 'end_date', label: '結束日期', example: '2026-03-01', aliases: ['end_date', '結束日期', '到期日'] },
  { key: 'days', label: '天數', example: 1, aliases: ['days', '天數', '請假天數'] },
  { key: 'reason', label: '事由', example: '家庭事宜', aliases: ['reason', '事由', '請假原因'] },
  { key: 'status', label: '審核狀態', example: '已核准', aliases: ['status', '審核狀態', '狀態'] },
  { key: 'notes', label: '備註', example: '', aliases: ['notes', '備註'] },
]

// ─── Helpers ─────────────────────────────────────────────────────
function StatusBadge({ value, kind }: { value: string; kind: 'emp' | 'leave' | 'payroll' }) {
  const t = useTranslations('HrPage')
  const label = getLabels(t)[value] ?? value
  const green = kind === 'emp' ? 'active' : kind === 'leave' ? 'approved' : 'paid'
  const red = kind === 'emp' ? 'resigned' : kind === 'leave' ? 'rejected' : ''
  const variant = value === green ? 'success' : value === red ? 'destructive' : 'secondary'
  return <Badge variant={variant as 'success' | 'destructive' | 'secondary'}>{label}</Badge>
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="space-y-1">
      <label className="text-xs font-medium text-gray-500">{label}</label>
      {children}
    </div>
  )
}

function InputEl({ value, onChange, placeholder, type = 'text', disabled, noAutofill }: {
  value: string | number; onChange: (v: string) => void; placeholder?: string; type?: string; disabled?: boolean
  noAutofill?: boolean // 身分證、銀行帳號等：不讓瀏覽器跳出「儲存身分證／自動填入」
}) {
  return (
    <Input type={type} value={value} onChange={e => onChange(e.target.value)}
      placeholder={placeholder} disabled={disabled} className="h-8 text-sm"
      {...(noAutofill ? { autoComplete: 'off', name: 'hr-no-autofill', 'data-lpignore': 'true', 'data-form-type': 'other' } : {})} />
  )
}

function SelectEl({ value, onChange, options, disabled }: {
  value: string; onChange: (v: string) => void; options: { value: string; label: string }[]; disabled?: boolean
}) {
  return (
    <select value={value} onChange={e => onChange(e.target.value)} disabled={disabled}
      className="h-8 w-full rounded-md border bg-background px-2 text-sm outline-none disabled:opacity-50">
      {options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>
  )
}

// ─── Employee Form ────────────────────────────────────────────────
function EmployeeForm({ initial, onSave, onCancel, saving, settings, accounts, storeOptions, employeeId }: {
  initial: Omit<Employee, 'id' | 'created_at'>
  onSave: (d: Omit<Employee, 'id' | 'created_at'>) => void
  onCancel: () => void
  saving: boolean
  settings: InsSettings
  accounts: SysAccount[]
  storeOptions?: { code: string; name: string }[]
  employeeId?: string
}) {
  const t = useTranslations('HrPage')
  const locale = useLocale()
  const LABELS = getLabels(t)
  const STAFF_LABEL = getStaffLabel(t)
  const INS_STATUS_LABEL = getInsStatusLabel(t)
  // 單一營業點公司：不顯示門市（員工自動歸屬唯一營業點）
  const singleSite = (storeOptions ?? []).length <= 1
  const [d, setD] = useState(initial)
  const set = (k: keyof typeof d, v: string | number | boolean | null) => setD(prev => ({ ...prev, [k]: v }))
  const unitAreas = getLocalizedUnitAreas(locale)
  const units = d.units ?? []
  const hasUnit = (key: string) => key === 'marketing' || key === 'mkt' ? units.includes('marketing') || units.includes('mkt') : units.includes(key)
  const toggleUnit = (key: string) => setD(prev => {
    const cur = prev.units ?? []
    const isMkt = key === 'marketing' || key === 'mkt'
    const on = isMkt ? cur.includes('marketing') || cur.includes('mkt') : cur.includes(key)
    const next = on
      ? cur.filter(x => isMkt ? x !== 'marketing' && x !== 'mkt' : x !== key)
      : [...cur, ...(isMkt ? ['marketing', 'mkt'] : [key])]
    return { ...prev, units: next }
  })
  const suggested = suggestInsurance(d.staff_category, Number(d.base_salary) || 0, settings)

  return (
    <div className="space-y-3 p-4 rounded-xl border bg-gray-50">
      <div className="grid grid-cols-2 gap-3">
        <Field label={t('nameLabel')}><InputEl value={d.name} onChange={v => set('name', v)} placeholder={t('namePlaceholder')} disabled={saving} /></Field>
        <Field label={t('departmentLabel')}><InputEl value={d.department} onChange={v => set('department', v)} placeholder={t('departmentPlaceholder')} disabled={saving} /></Field>
        <Field label={t('positionLabel')}><InputEl value={d.position} onChange={v => set('position', v)} placeholder={t('positionPlaceholder')} disabled={saving} /></Field>
        <Field label={t('categoryRequiredLabel')}>
          <SelectEl value={d.staff_category} onChange={v => set('staff_category', v)}
            options={STAFF_CATEGORIES.map(c => ({ value: c, label: STAFF_LABEL[c] }))} disabled={saving} />
        </Field>
        <Field label={t('employmentTypeLabel')}>
          <SelectEl value={d.employment_type} onChange={v => set('employment_type', v)}
            options={EMPLOYMENT_TYPES.map(et => ({ value: et, label: LABELS[et] ?? et }))} disabled={saving} />
        </Field>
        <Field label={t('emailLabel')}><InputEl value={d.email} onChange={v => set('email', v)} type="email" placeholder="email@company.com" disabled={saving} /></Field>
        <Field label={t('phoneLabel')}><InputEl value={d.phone} onChange={v => set('phone', v)} placeholder="0912345678" disabled={saving} /></Field>
        <Field label={t('hireDateLabel')}><InputEl value={d.hire_date ?? ''} onChange={v => set('hire_date', v || null)} type="date" disabled={saving} /></Field>
        <Field label={t('baseSalaryMonthlyLabel')}><InputEl value={d.base_salary} onChange={v => set('base_salary', Number(v) || 0)} type="number" placeholder="45000" disabled={saving} /></Field>
        <Field label={d.staff_category === 'hourly' ? t('hourlyRateStarLabel') : t('hourlyRateLabel')}><InputEl value={d.hourly_rate} onChange={v => set('hourly_rate', Number(v) || 0)} type="number" placeholder={t('hourlyRatePlaceholder')} disabled={saving} /></Field>
        {!singleSite && <Field label={t('storeLabel')}>
          <select value={d.store ?? ''} onChange={e => set('store', e.target.value)} disabled={saving} className="h-9 w-full rounded-md border px-2 text-sm bg-white dark:bg-gray-900">
            <option value="">{t('storeNone')}</option>
            {d.store && !(storeOptions ?? []).some(o => o.code === d.store) && <option value={d.store}>{d.store}</option>}
            {(storeOptions ?? []).map(o => <option key={o.code} value={o.code}>{o.name && o.name !== o.code ? `${o.code}・${o.name}` : o.code}</option>)}
          </select>
        </Field>}
        <Field label={t('attendanceNoLabel')}><InputEl value={d.attendance_no} onChange={v => set('attendance_no', v)} placeholder={t('attendanceNoPlaceholder')} disabled={saving} /></Field>
        <Field label={t('payrollCodeLabel')}><InputEl value={d.payroll_code ?? ''} onChange={v => set('payroll_code', v)} placeholder={t('payrollCodePlaceholder')} disabled={saving} /></Field>
        <Field label={t('bankAccountLabel')}><InputEl value={d.bank_account} onChange={v => set('bank_account', v)} placeholder={t('bankAccountPlaceholder')} disabled={saving} noAutofill /></Field>
        <Field label={t('bankNameLabel')}><InputEl value={d.bank_name} onChange={v => set('bank_name', v)} placeholder={t('bankNamePlaceholder')} disabled={saving} /></Field>
        <Field label={t('idNumberLabel')}><InputEl value={d.id_number} onChange={v => set('id_number', v)} placeholder="A123456789" disabled={saving} noAutofill /></Field>
        <Field label={t('birthdayLabel')}><InputEl value={d.birthday ?? ''} onChange={v => set('birthday', v || null)} type="date" disabled={saving} /></Field>
        <Field label={t('empStatusLabel')}>
          <SelectEl value={d.status} onChange={v => set('status', v)}
            options={EMP_STATUS.map(s => ({ value: s, label: LABELS[s] ?? s }))} disabled={saving} />
        </Field>
      </div>

      {/* 所屬單位與系統帳號 */}
      <div className="space-y-2 rounded-lg border bg-white p-3 dark:bg-gray-900/40">
        <div className="text-sm font-medium">{t('unitsLabel')}</div>
        <div className="flex flex-wrap gap-1.5">
          {unitAreas.filter(a => a.key !== 'mkt').map(a => (
            <button key={a.key} type="button" disabled={saving} onClick={() => toggleUnit(a.key)}
              className={`px-2.5 py-1 rounded-full text-xs border ${hasUnit(a.key) ? 'bg-primary text-primary-foreground border-primary' : 'bg-white text-gray-600'}`}>
              {a.label}
            </button>
          ))}
        </div>
        {units.includes('store') && (
          <label className="flex items-center gap-1.5 text-xs text-gray-600">
            <input type="checkbox" checked={d.store_locked !== false} onChange={e => set('store_locked', e.target.checked)} disabled={saving} className="h-4 w-4" />
            {t('storeLockedLabel')}
          </label>
        )}
        {!singleSite && (units.includes('store_leader') || (units.includes('store') && d.store_locked !== false)) && (
          <div className="space-y-1">
            <div className="text-xs font-medium text-gray-600">{t('managedStoresLabel')}</div>
            <div className="flex flex-wrap gap-1.5">
              {[...new Set([...(storeOptions ?? []).map(o => o.code), ...(d.managed_stores ?? [])])].map(code => {
                const on = (d.managed_stores ?? []).includes(code)
                const name = storeOptions?.find(o => o.code === code)?.name
                return (
                  <button key={code} type="button" disabled={saving}
                    onClick={() => setD(prev => {
                      const cur = prev.managed_stores ?? []
                      return { ...prev, managed_stores: on ? cur.filter(x => x !== code) : [...cur, code] }
                    })}
                    className={`px-2.5 py-1 rounded-full text-xs border ${on ? 'bg-amber-500 text-white border-amber-500' : 'bg-white text-gray-600'}`}>
                    {name && name !== code ? `${code}・${name}` : code}
                  </button>
                )
              })}
            </div>
            <p className="text-[11px] text-gray-400">{t('managedStoresHint', { store: d.store || '—' })}</p>
          </div>
        )}
        <Field label={t('companyEmailLabel')}>
          <InputEl value={d.company_email ?? ''} type="email" placeholder="name@company.com" disabled={saving}
            onChange={v => setD(prev => {
              // 填公司 Email 時，若有同 Email 的系統帳號且尚未選帳號，直接帶入
              const hit = !prev.profile_id ? accounts.find(a => (a.email ?? '').toLowerCase() === v.trim().toLowerCase() && !(a.employee && a.employee.id !== employeeId)) : undefined
              return { ...prev, company_email: v, ...(hit ? { profile_id: hit.id } : {}) }
            })} />
        </Field>
        {(() => {
          const ce = (d.company_email ?? '').trim().toLowerCase()
          if (!ce) return <p className="text-xs text-gray-500">{t('companyEmailHint')}</p>
          const acc = accounts.find(a => (a.email ?? '').toLowerCase() === ce)
          if (d.profile_id && acc?.id === d.profile_id) return <p className="text-xs text-emerald-700">{t('companyEmailLinked')}</p>
          if (acc) return <p className="text-xs text-amber-700">{acc.employee && acc.employee.id !== employeeId ? t('linkedToOther', { name: acc.employee.name }) : t('companyEmailWillLink')}</p>
          return (
            <div className="flex flex-wrap items-center gap-2 text-xs text-gray-600">
              <span>{t('companyEmailNoAccount')}</span>
              {employeeId && (
                <button type="button" disabled={saving} className="rounded-md border border-indigo-300 bg-white px-2 py-1 text-indigo-700 hover:bg-indigo-50"
                  onClick={async () => {
                    if (!confirm(t('companyEmailCreateConfirm', { email: ce }))) return
                    // 先存公司 Email，再建立帳號
                    const r1 = await fetch('/api/hr/employees', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: employeeId, company_email: ce }) })
                    if (!r1.ok) { alert((await r1.json().catch(() => ({}))).error ?? 'error'); return }
                    const r = await fetch('/api/hr/employees/company-account', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: employeeId }) })
                    const j = await r.json().catch(() => ({}))
                    if (!r.ok) { alert(j.error === 'no_initial_password' ? t('companyEmailNeedInitPw') : j.error ?? 'error'); return }
                    alert(t('companyEmailCreated'))
                    location.reload()
                  }}>{t('companyEmailCreate')}</button>
              )}
            </div>
          )
        })()}
        <Field label={t('systemAccountLabel')}>
          <select value={d.profile_id ?? ''} onChange={e => set('profile_id', e.target.value || null)} disabled={saving}
            className="h-9 w-full rounded-md border px-2 text-sm bg-white">
            <option value="">{t('noSystemAccount')}</option>
            {accounts.map(a => {
              const other = a.employee && a.employee.id !== employeeId ? a.employee : null
              return (
                <option key={a.id} value={a.id} disabled={!!other}>
                  {a.full_name || a.email || a.id.slice(0, 8)}{a.email && a.full_name ? ` (${a.email})` : ''}{other ? ` — ${t('linkedToOther', { name: other.name })}` : ''}
                </option>
              )
            })}
          </select>
        </Field>
        <p className="text-xs text-gray-500">{t('systemAccountHint')}</p>
      </div>

      {/* 保險 */}
      <div className="space-y-2 rounded-lg border bg-white p-3 dark:bg-gray-900/40">
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-1.5 text-sm font-medium">
            <input type="checkbox" checked={d.insurance_required} onChange={e => set('insurance_required', e.target.checked)} disabled={saving} className="h-4 w-4" />
            {t('needInsurance')}
          </label>
          <span className="text-xs text-gray-500">
            {t('insuranceSuggestion', { need: suggested ? t('needed') : t('notNeeded'), extra: d.staff_category === 'hourly' && settings.insurance_mode === 'threshold' ? t('hourlyInsuranceHint', { threshold: fmt(settings.insurance_threshold, locale), currency: settings.insurance_currency }) : d.staff_category === 'fulltime' ? t('fulltimeInsuranceHint') : '' })}
          </span>
          {d.insurance_required !== suggested && (
            <Button variant="outline" size="sm" className="h-6 px-2 text-xs" disabled={saving}
              onClick={() => set('insurance_required', suggested)}>{t('applySuggestion')}</Button>
          )}
        </div>
        {d.insurance_required && (
          <div className="grid grid-cols-3 gap-3">
            <Field label={t('insuranceStatusLabel')}>
              <SelectEl value={d.insurance_status} onChange={v => set('insurance_status', v)}
                options={INS_STATUSES.map(s => ({ value: s, label: INS_STATUS_LABEL[s] }))} disabled={saving} />
            </Field>
            <Field label={t('insuranceNumberLabel')}><InputEl value={d.insurance_number} onChange={v => set('insurance_number', v)} placeholder={t('insuranceNumberPlaceholder')} disabled={saving} /></Field>
            <Field label={t('insuranceSalaryLabel')}><InputEl value={d.insurance_salary} onChange={v => set('insurance_salary', Number(v) || 0)} type="number" placeholder="0" disabled={saving} /></Field>
          </div>
        )}
      </div>

      <Field label={t('notesLabel')}>
        <textarea value={d.notes} onChange={e => set('notes', e.target.value)} disabled={saving} rows={2}
          placeholder={t('otherNotesPlaceholder')} className="w-full rounded-md border px-3 py-2 text-sm resize-none outline-none disabled:opacity-50" />
      </Field>
      <div className="flex justify-end gap-2 pt-1">
        <Button variant="ghost" size="sm" onClick={onCancel} disabled={saving}>{t('cancel')}</Button>
        <Button size="sm" onClick={() => onSave(d)} disabled={!d.name.trim() || saving}>
          {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
          {t('save')}
        </Button>
      </div>
    </div>
  )
}

// ─── Payroll Form ─────────────────────────────────────────────────
function PayrollForm({ employees, initial, onSave, onCancel, saving, attHours, evals }: {
  employees: Employee[]
  initial: { employee_id: string; year: number; month: number; base_salary: number; allowances: number; deductions: number; bonus: number; notes: string }
  onSave: (d: typeof initial) => void
  onCancel: () => void
  saving: boolean
  attHours: Record<string, number>
  evals: Record<string, EvalSummary>
}) {
  const currency = useContext(CurrencyCtx)
  const t = useTranslations('HrPage')
  const locale = useLocale()
  const [d, setD] = useState(initial)
  const set = (k: keyof typeof d, v: string | number) => setD(prev => ({ ...prev, [k]: v }))
  const net = d.base_salary + d.allowances + d.bonus - d.deductions
  const emp = employees.find(e => e.id === d.employee_id)
  const hours = Math.round((attHours[d.employee_id] ?? 0) * 100) / 100
  const rate = emp?.hourly_rate ?? 0
  const byHours = Math.round(hours * rate)
  const ev = evals[d.employee_id]
  const evNet = ev ? ev.bonus + ev.reward - ev.penalty : 0

  return (
    <div className="space-y-3 p-4 rounded-xl border bg-gray-50">
      <div className="grid grid-cols-2 gap-3">
        <Field label={t('employeeRequiredLabel')}>
          <SelectEl value={d.employee_id} onChange={v => {
            const emp = employees.find(e => e.id === v)
            setD(prev => ({ ...prev, employee_id: v, base_salary: emp?.base_salary ?? prev.base_salary }))
          }}
            options={[{ value: '', label: t('selectEmployee') }, ...employees.filter(e => e.status === 'active').map(e => ({ value: e.id, label: t('empDeptOption', { name: e.name, dept: e.store || e.department || t('noDepartment') }) }))]}
            disabled={saving} />
        </Field>
        <Field label={t('yearMonthLabel')}>
          <div className="flex gap-1">
            <InputEl value={d.year} onChange={v => set('year', Number(v) || 0)} type="number" placeholder="2026" disabled={saving} />
            <SelectEl value={String(d.month)} onChange={v => set('month', Number(v))}
              options={Array.from({ length: 12 }, (_, i) => ({ value: String(i + 1), label: t('monthOption', { m: i + 1 }) }))}
              disabled={saving} />
          </div>
        </Field>
        <Field label={t('baseSalaryYuanLabel')}><InputEl value={d.base_salary} onChange={v => set('base_salary', Number(v) || 0)} type="number" disabled={saving} /></Field>
        <Field label={t('allowancesYuanLabel')}><InputEl value={d.allowances} onChange={v => set('allowances', Number(v) || 0)} type="number" disabled={saving} /></Field>
      </div>

      {d.employee_id && (hours > 0 || rate > 0) && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-dashed bg-white px-3 py-2 text-sm dark:bg-gray-900/40">
          <Clock className="h-4 w-4 text-gray-400" />
          <span className="text-gray-600">{t('monthlyAttendanceHours')} <b className="tabular-nums">{hours}</b>{rate > 0 && <> {t.rich('hourlyRateCalc', { rate: fmt(rate, locale), total: fmt(byHours, locale), b: (chunks) => <b className="tabular-nums text-green-600">{chunks}</b> })}</>}</span>
          {rate > 0
            ? <Button variant="outline" size="sm" className="h-7 gap-1 px-2 text-xs" disabled={saving} onClick={() => set('base_salary', byHours)}>{t('applyToBaseSalary')}</Button>
            : <span className="text-xs text-amber-600">{t('noHourlyRateSet')}</span>}
        </div>
      )}

      {d.employee_id && ev && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-dashed bg-white px-3 py-2 text-sm dark:bg-gray-900/40">
          <ClipboardCheck className="h-4 w-4 text-gray-400" />
          <span className="text-gray-600">
            {t('evalSummary', { bonus: fmt(ev.bonus, locale), reward: fmt(ev.reward, locale), penalty: fmt(ev.penalty, locale), net: fmt(evNet, locale) })}
          </span>
          <Button variant="outline" size="sm" className="h-7 gap-1 px-2 text-xs" disabled={saving} onClick={() => set('bonus', evNet)}>{t('applyEvalBonus')}</Button>
        </div>
      )}

      <div className="grid grid-cols-2 gap-3">
        <Field label={t('deductionsInclInsLabel')}><InputEl value={d.deductions} onChange={v => set('deductions', Number(v) || 0)} type="number" disabled={saving} /></Field>
        <Field label={t('bonusInclEvalLabel')}><InputEl value={d.bonus} onChange={v => set('bonus', Number(v) || 0)} type="number" disabled={saving} /></Field>
      </div>
      <div className="flex items-center justify-between rounded-lg bg-white border px-4 py-2.5">
        <span className="text-sm font-medium text-gray-600">{t('netPayAmountLabel')}</span>
        <span className={`text-lg font-bold ${net < 0 ? 'text-red-600' : 'text-green-600'}`}>{fmt(net, locale)} {currency}</span>
      </div>
      <Field label={t('notesLabel')}>
        <textarea value={d.notes} onChange={e => set('notes', e.target.value)} disabled={saving} rows={2}
          placeholder={t('notesPlaceholder')} className="w-full rounded-md border px-3 py-2 text-sm resize-none outline-none disabled:opacity-50" />
      </Field>
      <div className="flex justify-end gap-2 pt-1">
        <Button variant="ghost" size="sm" onClick={onCancel} disabled={saving}>{t('cancel')}</Button>
        <Button size="sm" onClick={() => onSave(d)} disabled={!d.employee_id || !d.year || !d.month || saving}>
          {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
          {t('save')}
        </Button>
      </div>
    </div>
  )
}

// ─── Leave Form ───────────────────────────────────────────────────
function LeaveForm({ employees, initial, onSave, onCancel, saving }: {
  employees: Employee[]
  initial: { employee_id: string; leave_type: string; start_date: string; end_date: string; days: number; reason: string; status: string; notes: string }
  onSave: (d: typeof initial) => void
  onCancel: () => void
  saving: boolean
}) {
  const t = useTranslations('HrPage')
  const LABELS = getLabels(t)
  const [d, setD] = useState(initial)
  const set = (k: keyof typeof d, v: string | number) => setD(prev => ({ ...prev, [k]: v }))

  return (
    <div className="space-y-3 p-4 rounded-xl border bg-gray-50">
      <div className="grid grid-cols-2 gap-3">
        <Field label={t('employeeRequiredLabel')}>
          <SelectEl value={d.employee_id} onChange={v => set('employee_id', v)}
            options={[{ value: '', label: t('selectEmployee') }, ...employees.filter(e => e.status === 'active').map(e => ({ value: e.id, label: t('empDeptOption', { name: e.name, dept: e.store || e.department || t('noDepartment') }) }))]}
            disabled={saving} />
        </Field>
        <Field label={t('leaveTypeLabel')}>
          <SelectEl value={d.leave_type} onChange={v => set('leave_type', v)}
            options={LEAVE_TYPES.map(lt => ({ value: lt, label: LABELS[lt] ?? lt }))} disabled={saving} />
        </Field>
        <Field label={t('startDateLabel')}><InputEl value={d.start_date} onChange={v => set('start_date', v)} type="date" disabled={saving} /></Field>
        <Field label={t('endDateLabel')}><InputEl value={d.end_date} onChange={v => set('end_date', v)} type="date" disabled={saving} /></Field>
        <Field label={t('daysLabel')}><InputEl value={d.days} onChange={v => set('days', Number(v) || 0)} type="number" disabled={saving} /></Field>
        <Field label={t('statusLabel')}>
          <SelectEl value={d.status} onChange={v => set('status', v)}
            options={LEAVE_STATUS.map(s => ({ value: s, label: LABELS[s] ?? s }))} disabled={saving} />
        </Field>
      </div>
      <Field label={t('leaveReasonLabel')}>
        <textarea value={d.reason} onChange={e => set('reason', e.target.value)} disabled={saving} rows={2}
          placeholder={t('leaveReasonPlaceholder')} className="w-full rounded-md border px-3 py-2 text-sm resize-none outline-none disabled:opacity-50" />
      </Field>
      <div className="flex justify-end gap-2 pt-1">
        <Button variant="ghost" size="sm" onClick={onCancel} disabled={saving}>{t('cancel')}</Button>
        <Button size="sm" onClick={() => onSave(d)} disabled={!d.employee_id || !d.start_date || !d.end_date || saving}>
          {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
          {t('save')}
        </Button>
      </div>
    </div>
  )
}

// ─── 保險設定面板 ─────────────────────────────────────────────────
function InsuranceSettingsPanel({ settings, onSaved, onClose }: {
  settings: InsSettings
  onSaved: (s: InsSettings) => void
  onClose: () => void
}) {
  const t = useTranslations('HrPage')
  const [d, setD] = useState(settings)
  const [saving, setSaving] = useState(false)
  async function save() {
    setSaving(true)
    try {
      const res = await fetch('/api/hr/settings', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(d),
      })
      const j = await res.json()
      if (res.ok && j.settings) onSaved({
        insurance_mode: j.settings.insurance_mode,
        insurance_threshold: Number(j.settings.insurance_threshold) || 0,
        insurance_currency: j.settings.insurance_currency ?? 'VND',
      })
    } finally { setSaving(false) }
  }
  return (
    <div className="space-y-3 rounded-xl border bg-gray-50 p-4 dark:bg-gray-900/40">
      <div className="flex items-center justify-between">
        <p className="flex items-center gap-1.5 text-sm font-semibold"><Shield className="h-4 w-4" />{t('insurancePolicyTitle')}</p>
        <button onClick={onClose} className="text-gray-400 hover:text-gray-600"><X className="h-4 w-4" /></button>
      </div>
      <p className="text-xs text-gray-500">{t('insurancePolicyDesc')}</p>
      <div className="grid grid-cols-3 gap-3">
        <Field label={t('hourlyInsuranceConditionLabel')}>
          <SelectEl value={d.insurance_mode} onChange={v => setD(p => ({ ...p, insurance_mode: v }))}
            options={[{ value: 'threshold', label: t('overThresholdOnly') }, { value: 'all', label: t('allStaffInsured') }]} disabled={saving} />
        </Field>
        <Field label={t('thresholdAmountLabel')}>
          <InputEl value={d.insurance_threshold} onChange={v => setD(p => ({ ...p, insurance_threshold: Number(v) || 0 }))}
            type="number" disabled={saving || d.insurance_mode === 'all'} />
        </Field>
        <Field label={t('currencyLabel')}>
          <SelectEl value={d.insurance_currency} onChange={v => setD(p => ({ ...p, insurance_currency: v }))}
            options={[...new Set([...CURRENCIES, d.insurance_currency || 'VND'])].map(c => ({ value: c, label: c }))} disabled={saving} />
        </Field>
      </div>
      <div className="flex justify-end gap-2">
        <Button variant="ghost" size="sm" onClick={onClose} disabled={saving}>{t('cancel')}</Button>
        <Button size="sm" onClick={save} disabled={saving}>
          {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}{t('save')}
        </Button>
      </div>
    </div>
  )
}

// 履歷開放修改後幾天自動關閉（全公司設定；0＝不自動關閉）。文件上傳不受影響。
function ProfileEditDaysSetting() {
  const t = useTranslations('HrPage')
  const [days, setDays] = useState<number | null>(null)
  const [val, setVal] = useState('')
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    fetch('/api/hr/settings').then(r => r.ok ? r.json() : null).then(j => {
      const d = Number(j?.settings?.profile_edit_days ?? 0) || 0
      setDays(d); setVal(String(d))
    }).catch(() => {})
  }, [])
  if (days === null) return null
  async function save() {
    setSaving(true)
    const r = await fetch('/api/hr/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ profile_edit_days: Number(val) || 0 }) })
    const j = await r.json().catch(() => ({}))
    setSaving(false)
    if (r.ok) { const d = Number(j.settings?.profile_edit_days ?? 0) || 0; setDays(d); setVal(String(d)) }
  }
  return (
    <div className="flex items-center gap-2 flex-wrap rounded-lg border bg-gray-50 px-3 py-2 text-xs text-gray-600">
      <Pencil className="h-3.5 w-3.5" />
      <span>{t('profileEditDaysLabel')}</span>
      <input type="number" min={0} max={365} value={val} onChange={e => setVal(e.target.value)} className="w-16 h-7 rounded border px-2 text-xs bg-white" />
      <span>{t('profileEditDaysUnit')}</span>
      {String(days) !== val && <Button size="sm" className="h-7 text-xs" onClick={save} disabled={saving}>{saving ? <Loader2 className="h-3 w-3 animate-spin" /> : t('save')}</Button>}
      <span className="text-gray-400">{t('profileEditDaysHint')}</span>
    </div>
  )
}

// ─── Employees Tab ────────────────────────────────────────────────
function EmployeesTab({ employees, loading, onRefresh, settings, onSettingsChange, portalBase }: {
  employees: Employee[]; loading: boolean; onRefresh: () => void; portalBase: string | null
  settings: InsSettings; onSettingsChange: (s: InsSettings) => void
}) {
  const t = useTranslations('HrPage')
  const locale = useLocale()
  const LABELS = getLabels(t)
  const STAFF_LABEL = getStaffLabel(t)
  const INS_STATUS_LABEL = getInsStatusLabel(t)
  const currency = useContext(CurrencyCtx)
  const [showForm, setShowForm] = useState(false)
  const [editing, setEditing] = useState<Employee | null>(null)
  const [saving, setSaving] = useState(false)
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [err, setErr] = useState('')
  // 開放／關閉員工在員工專區修改履歷
  async function toggleProfileEdit(emp: Employee) {
    const r = await fetch('/api/hr/employees/profile-edit', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ employee_id: emp.id, open: !emp.profile_edit?.open }) })
    if (!r.ok) { alert((await r.json().catch(() => ({}))).error ?? 'error'); return }
    onRefresh()
  }
  const [statusFilter, setStatusFilter] = useState<string>('active')
  const [showImport, setShowImport] = useState(false)
  const [showSettings, setShowSettings] = useState(false)
  const [exportingIns, setExportingIns] = useState(false)
  // 員工上傳文件（沿用其錄取前的應徵者資料）
  const [docsEmp, setDocsEmp] = useState<Employee | null>(null)
  const [empDocs, setEmpDocs] = useState<{ loading: boolean; linked: boolean; docs: CandDoc[]; checklist: CheckItem[] }>({ loading: false, linked: false, docs: [], checklist: [] })
  const DOC_CATALOG = getDocCatalog(t)
  const [accounts, setAccounts] = useState<SysAccount[]>([])
  const [storeOptions, setStoreOptions] = useState<{ code: string; name: string }[]>([])
  const loadAccounts = useCallback(() => {
    fetch('/api/hr/employees/accounts').then(r => r.ok ? r.json() : { accounts: [] }).then(d => { setAccounts(d.accounts ?? []); setStoreOptions(d.stores ?? []) })
  }, [])
  useEffect(() => { loadAccounts() }, [loadAccounts])

  async function openEmpDocs(emp: Employee) {
    setDocsEmp(emp); setEmpDocs({ loading: true, linked: false, docs: [], checklist: [] })
    const res = await fetch(`/api/hr/candidates/checklist?employee_id=${emp.id}`)
    const d = res.ok ? await res.json() : {}
    setEmpDocs({ loading: false, linked: !!d.candidate_id, docs: d.documents ?? [], checklist: d.checklist ?? [] })
  }

  async function exportInsurance() {
    setErr(''); setExportingIns(true)
    try {
      const res = await fetch('/api/hr/insurance-export')
      if (!res.ok) { setErr(t('exportFailed')); return }
      const blob = await res.blob()
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url; a.download = `insurance_application_${new Date().toISOString().slice(0, 10).replace(/-/g, '')}.xlsx`
      document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(url)
    } catch { setErr(t('exportFailed')) } finally { setExportingIns(false) }
  }

  const save = async (data: Omit<Employee, 'id' | 'created_at'>) => {
    setSaving(true); setErr('')
    try {
      const res = editing
        ? await fetch('/api/hr/employees', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: editing.id, ...data }) })
        : await fetch('/api/hr/employees', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) })
      const j = await res.json().catch(() => ({}))
      if (!res.ok) { setErr(j.error ?? t('saveFailed')); return }
      setShowForm(false); setEditing(null); onRefresh(); loadAccounts()
      // 打卡工號變更：員工專區連結也跟著變，提示重新傳送新連結
      if (j.attendance_changed && j.employee?.attendance_no) { setLinkEmp(j.employee); setLinkMsg(t('portalLinkChanged')) }
    } catch { setErr(t('saveFailed')) } finally { setSaving(false) }
  }

  const remove = async (id: string) => {
    if (!confirm(t('confirmDeleteEmployee'))) return
    await fetch('/api/hr/employees', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }) })
    onRefresh()
  }

  // 員工專區臨時密碼（沒有生日或忘記密碼時）
  const [tempPin, setTempPin] = useState<{ name: string; pin: string; url: string | null; attendance_no: string } | null>(null)
  const [copiedPin, setCopiedPin] = useState(false)
  const issueTempPin = async (emp: Employee) => {
    if (!emp.attendance_no) { alert(t('tempPinNeedAttendance')); return }
    if (!confirm(t('tempPinConfirm', { name: emp.name }))) return
    const res = await fetch('/api/hr/employees/portal-pin', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ employee_id: emp.id }) })
    const d = await res.json().catch(() => ({}))
    if (!res.ok) { alert(d.error ?? t('saveFailed')); return }
    setCopiedPin(false)
    setTempPin({ name: d.name, pin: d.pin, url: d.url ?? null, attendance_no: d.attendance_no })
  }

  // 員工專區連結：檢視、複製訊息、Zalo、Email
  const [linkEmp, setLinkEmp] = useState<Employee | null>(null)
  const [linkMsg, setLinkMsg] = useState('')
  const [sendingLinks, setSendingLinks] = useState(false)
  const sendLinks = async (ids: string[]) => {
    setSendingLinks(true)
    const res = await fetch('/api/hr/employees/portal-link', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ employee_ids: ids }) })
    const d = await res.json().catch(() => ({}))
    setSendingLinks(false)
    if (!res.ok) return d.error ?? t('saveFailed')
    return t('portalSent', { sent: d.sent ?? 0, noEmail: (d.no_email ?? []).length, noAttendance: (d.no_attendance ?? []).length, failed: (d.failed ?? []).length })
  }
  const sendAllLinks = async () => {
    const targets = employees.filter(e => e.status === 'active' && e.attendance_no && e.email)
    if (targets.length === 0) { alert(t('portalNoTargets')); return }
    if (!confirm(t('portalSendAllConfirm', { n: targets.length }))) return
    alert(await sendLinks(targets.map(e => e.id)))
  }

  // 門市／據點篩選：先依據點縮小範圍，狀態篩選與各項人數都以此為準
  const [storeFilter, setStoreFilter] = useState<string>('')
  const storeName = new Map(storeOptions.map(o => [o.code, o.name]))
  const storeCounts = new Map<string, number>()
  for (const e of employees) { const k = (e.store ?? '').trim(); storeCounts.set(k, (storeCounts.get(k) ?? 0) + 1) }
  const storeKeys = [...new Set([...storeOptions.map(o => o.code), ...storeCounts.keys()])]
    .filter(k => k !== '').sort((a, b) => a.localeCompare(b))
  const base = storeFilter === '' ? employees
    : storeFilter === '__none__' ? employees.filter(e => !(e.store ?? '').trim())
    : employees.filter(e => (e.store ?? '').trim() === storeFilter)

  const noBirthday = base.filter(e => e.status === 'active' && !e.birthday)
  // 有系統帳號（店長、辦公室人員等）與只用員工專區（一般工讀生、正職）
  const activeEmps = base.filter(e => e.status === 'active')
  const withAccount = activeEmps.filter(e => e.profile_id)
  const portalOnly = activeEmps.filter(e => !e.profile_id)
  const accountOf = (id: string | null) => id ? accounts.find(a => a.id === id) ?? null : null
  const filtered = statusFilter === 'all' ? base
    : statusFilter === 'nobirthday' ? noBirthday
    : statusFilter === 'account' ? withAccount
    : statusFilter === 'portalonly' ? portalOnly
    : base.filter(e => e.status === statusFilter)

  return (
    <div className="space-y-4">
      <ProfileEditDaysSetting />
      <div className="flex flex-wrap items-center gap-2">
        {storeKeys.length > 1 && <label className="flex items-center gap-1.5 text-sm text-gray-600">
          <Building2 className="h-4 w-4" />
          <select value={storeFilter} onChange={e => setStoreFilter(e.target.value)} className="h-9 rounded-md border px-2 text-sm bg-white dark:bg-gray-900" title={t('storeFilterHint')}>
            <option value="">{t('storeFilterAll', { n: employees.length })}</option>
            {storeKeys.map(k => {
              const nm = storeName.get(k)
              return <option key={k} value={k}>{nm && nm !== k ? `${k}｜${nm}` : k}（{storeCounts.get(k) ?? 0}）</option>
            })}
            {(storeCounts.get('') ?? 0) > 0 && <option value="__none__">{t('storeFilterNone', { n: storeCounts.get('') ?? 0 })}</option>}
          </select>
        </label>}
        {['all', 'active', 'inactive', 'resigned'].map(s => (
          <Button key={s} size="sm" variant={statusFilter === s ? 'default' : 'ghost'} onClick={() => setStatusFilter(s)}>
            {s === 'all' ? t('allWithCount', { n: base.length }) : t('labelWithCount', { label: LABELS[s] ?? s, n: base.filter(e => e.status === s).length })}
          </Button>
        ))}
        <Button size="sm" variant={statusFilter === 'account' ? 'default' : 'ghost'} className="text-blue-700" title={t('accountFilterHint')} onClick={() => setStatusFilter('account')}>
          {t('accountFilter', { n: withAccount.length })}
        </Button>
        <Button size="sm" variant={statusFilter === 'portalonly' ? 'default' : 'ghost'} title={t('portalOnlyFilterHint')} onClick={() => setStatusFilter('portalonly')}>
          {t('portalOnlyFilter', { n: portalOnly.length })}
        </Button>
        {noBirthday.length > 0 && (
          <Button size="sm" variant={statusFilter === 'nobirthday' ? 'default' : 'ghost'} className="text-amber-700" title={t('missingBirthdayHint')} onClick={() => setStatusFilter('nobirthday')}>
            {t('missingBirthdayFilter', { n: noBirthday.length })}
          </Button>
        )}
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <Button size="sm" variant="outline" className="gap-1" onClick={() => setShowSettings(v => !v)}>
            <Shield className="h-4 w-4" />{t('insuranceSettings')}
          </Button>
          <Button size="sm" variant="outline" className="gap-1" onClick={exportInsurance} disabled={exportingIns} title={t('exportInsuranceListTitle')}>
            {exportingIns ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}{t('insuranceApplicationForm')}
          </Button>
          <Button size="sm" variant="outline" className="gap-1" onClick={() => setShowImport(v => !v)}>
            <FileSpreadsheet className="h-4 w-4 text-emerald-600" />{t('batchImport')}
          </Button>
          <Button size="sm" variant="outline" className="gap-1" onClick={sendAllLinks} disabled={sendingLinks} title={t('portalSendAllHint')}>
            {sendingLinks ? <Loader2 className="h-4 w-4 animate-spin" /> : <Link2 className="h-4 w-4" />}{t('portalSendAll')}
          </Button>
          <Button size="sm" className="gap-1" onClick={() => { setShowForm(true); setEditing(null) }}>
            <Plus className="h-4 w-4" />{t('addEmployee')}
          </Button>
        </div>
      </div>

      {showSettings && (
        <InsuranceSettingsPanel settings={settings} onSaved={s => { onSettingsChange(s); setShowSettings(false) }} onClose={() => setShowSettings(false)} />
      )}

      {showImport && (
        <ExcelImportModal
          title="批次匯入 / 更新員工資料"
          description="支援 .xlsx, .xls 與 .csv 檔案。若姓名與身分證號已存在將自動更新，否則新增。"
          columns={EMPLOYEE_IMPORT_COLUMNS}
          columnsNs="HrImport.employee"
          templateFilename="員工名單範本"
          sheetName="員工資料"
          onClose={() => setShowImport(false)}
          onSuccess={onRefresh}
          onSubmit={async rows => {
            const res = await fetch('/api/hr/employees/bulk', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ rows }),
            })
            return await res.json()
          }}
        />
      )}

      {showForm && !editing && (
        <EmployeeForm initial={{ ...EMPTY_EMP }} onSave={save} onCancel={() => setShowForm(false)} saving={saving} settings={settings} accounts={accounts} storeOptions={storeOptions} />
      )}
      {err && <p className="text-sm text-red-500">{err}</p>}

      {loading ? (
        <div className="flex items-center justify-center py-12 text-gray-400"><Loader2 className="h-6 w-6 animate-spin" /></div>
      ) : filtered.length === 0 ? (
        <div className="text-center py-12 text-gray-400">
          <Users className="h-10 w-10 mx-auto mb-2 opacity-30" />
          <p className="text-sm">{t('noEmployeeData')}</p>
        </div>
      ) : (
        <div className="space-y-2">
          {filtered.map(emp => (
            <Card key={emp.id} className="overflow-hidden">
              <div className="flex items-center gap-3 px-4 py-3">
                <button onClick={() => setExpandedId(expandedId === emp.id ? null : emp.id)} className="text-gray-400 hover:text-gray-600">
                  {expandedId === emp.id ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
                </button>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-semibold text-sm">{emp.name}</span>
                    {emp.department && <span className="text-xs text-gray-400">{emp.department}</span>}
                    {emp.company_email && <span className="text-xs text-indigo-600" title={t('companyEmailLabel')}>{emp.company_email}</span>}
                    {emp.company_email_pending && (
                      <span className="inline-flex items-center gap-1 text-xs rounded border border-amber-300 bg-amber-50 px-1.5 py-0.5 text-amber-800">
                        {t('companyEmailPending', { email: emp.company_email_pending })}
                        <button type="button" className="text-emerald-700 hover:underline" onClick={async () => {
                          const r = await fetch('/api/hr/employees/company-email', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: emp.id, approve: true }) })
                          if (!r.ok) { alert((await r.json().catch(() => ({}))).error ?? 'error'); return }
                          onRefresh(); loadAccounts()
                        }}>{t('companyEmailApprove')}</button>
                        <button type="button" className="text-rose-700 hover:underline" onClick={async () => {
                          await fetch('/api/hr/employees/company-email', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: emp.id, approve: false }) })
                          onRefresh(); loadAccounts()
                        }}>{t('companyEmailReject')}</button>
                      </span>
                    )}
                    {emp.position && <span className="text-xs text-gray-400">· {emp.position}</span>}
                    {emp.store && storeOptions.length > 1 && <Badge variant="outline" className="gap-1 text-xs"><Store className="h-3 w-3" />{emp.store}</Badge>}
                    <StatusBadge value={emp.status} kind="emp" />
                    {emp.profile_id && (() => { const a = accountOf(emp.profile_id); return <Badge variant="outline" className="gap-1 text-blue-700 border-blue-300" title={t('accountBadgeHint', { account: a?.email || a?.full_name || '' })}><UserCheck className="h-3 w-3" />{t('accountBadge')}</Badge> })()}
                    {emp.status === 'active' && !emp.birthday && <Badge variant="outline" className="text-amber-700 border-amber-300" title={t('missingBirthdayHint')}>{t('missingBirthday')}</Badge>}
                    <Badge variant={emp.staff_category === 'hourly' ? 'secondary' : 'default'}>{STAFF_LABEL[emp.staff_category] ?? emp.staff_category}</Badge>
                    {emp.insurance_required
                      ? <Badge variant={emp.insurance_status === 'enrolled' ? 'success' : 'destructive'} className="gap-1"><Shield className="h-3 w-3" />{INS_STATUS_LABEL[emp.insurance_status] ?? t('insPending')}</Badge>
                      : <Badge variant="secondary" className="text-gray-400">{t('exempt')}</Badge>}
                  </div>
                  <div className="flex items-center gap-3 mt-0.5 text-xs text-gray-400">
                    {emp.email && <span className="flex items-center gap-1"><Mail className="h-3 w-3" />{emp.email}</span>}
                    {emp.hire_date && <span>{t('hireDatePrefix')}{fmtDate(emp.hire_date, locale)}</span>}
                    <span className="flex items-center gap-1"><DollarSign className="h-3 w-3" />{t('baseSalaryPrefix')} {fmt(emp.base_salary, locale)} {currency}</span>
                  </div>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <Button size="sm" variant="ghost" className="h-7 px-2 gap-1 text-xs text-gray-500" onClick={() => openEmpDocs(emp)}>
                    <FileText className="h-3.5 w-3.5" />{t('documents')}
                  </Button>
                  {emp.status === 'active' && (<>
                    <Button size="sm" variant="ghost" className="h-7 px-2 gap-1 text-xs text-gray-500" onClick={() => { setLinkEmp(emp); setLinkMsg('') }} title={t('portalLinkHint')}>
                      <Link2 className="h-3.5 w-3.5" />{t('portalLink')}
                    </Button>
                    <Button size="sm" variant="ghost" className={`h-7 px-2 gap-1 text-xs ${emp.birthday ? 'text-gray-500' : 'text-amber-700'}`} onClick={() => issueTempPin(emp)} title={t('tempPinHint')}>
                      <KeyRound className="h-3.5 w-3.5" />{t('tempPin')}
                    </Button>
                  </>)}
                  <Button size="sm" variant="ghost" className="h-7 w-7 p-0" onClick={() => { setEditing(emp); setShowForm(false) }}>
                    <Pencil className="h-3.5 w-3.5" />
                  </Button>
                  <Button size="sm" variant="ghost" className="h-7 w-7 p-0 text-gray-400 hover:text-red-500" onClick={() => remove(emp.id)}>
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>

              {editing?.id === emp.id && (
                <div className="px-4 pb-4 space-y-3">
                  <EmployeeForm initial={{ ...emp, units: emp.units ?? [], store_locked: emp.store_locked !== false, managed_stores: emp.managed_stores ?? [] }} onSave={save} onCancel={() => setEditing(null)} saving={saving} settings={settings} accounts={accounts} storeOptions={storeOptions} employeeId={emp.id} />
                  {emp.candidate_id
                    ? <PersonDetail id={emp.candidate_id} onBack={() => setEditing(null)} embedded />
                    : <p className="text-sm text-gray-500 py-2">{t('editTabNoProfile')}</p>}
                </div>
              )}

              {expandedId === emp.id && !editing && (
                <div className="border-t px-4 py-3 bg-gray-50 grid grid-cols-2 gap-x-6 gap-y-1.5 text-xs">
                  <span className="text-gray-400 flex items-center gap-1"><Phone className="h-3 w-3" />{t('phoneLabel')}</span>
                  <span>{emp.phone || '—'}</span>
                  <span className="text-gray-400 flex items-center gap-1"><CreditCard className="h-3 w-3" />{t('bankAccountLabel')}</span>
                  <span>{emp.bank_account || '—'}</span>
                  <span className="text-gray-400">{t('idNumberShortLabel')}</span>
                  <span>{emp.id_number || '—'}</span>
                  <span className="text-gray-400 flex items-center gap-1"><Shield className="h-3 w-3" />{t('insuranceLabel')}</span>
                  <span>{emp.insurance_required ? t('insuranceDetail', { status: INS_STATUS_LABEL[emp.insurance_status] ?? t('insPending'), number: emp.insurance_number ? t('insuranceNumberSuffix', { n: emp.insurance_number }) : '', salary: emp.insurance_salary ? t('insuranceSalarySuffix', { n: fmt(emp.insurance_salary, locale) }) : '' }) : t('insuranceExempt')}</span>
                  <span className="text-gray-400 flex items-center gap-1"><Link2 className="h-3 w-3" />{t('portalLink')}</span>
                  <span className="break-all">{(() => { const u = portalUrl(portalBase, emp.attendance_no); return u ? <a href={u} target="_blank" rel="noreferrer" className="text-primary hover:underline">{u}</a> : t('portalNoAttendance') })()}</span>
                  <span className="text-gray-400 flex items-center gap-1"><Pencil className="h-3 w-3" />{t('profileEditLabel')}</span>
                  <span className="flex items-center gap-2 flex-wrap">
                    <span className={emp.profile_edit?.open ? 'text-emerald-700' : 'text-amber-700'}>
                      {emp.profile_edit?.open ? (emp.profile_edit.until ? t('editableUntil', { date: emp.profile_edit.until.slice(0, 10) }) : t('editable')) : t('locked')}
                    </span>
                    <button onClick={() => toggleProfileEdit(emp)} className="px-1.5 py-0.5 rounded bg-white border hover:bg-gray-100 text-gray-600">
                      {emp.profile_edit?.open ? t('lockData') : t('unlockEdit')}
                    </button>
                    {emp.profile_edit?.updated_at && <span className="text-gray-400">{t('profileUpdatedAt', { date: emp.profile_edit.updated_at.slice(0, 10) })}</span>}
                  </span>
                  {emp.notes && <><span className="text-gray-400">{t('notesLabel')}</span><span className="whitespace-pre-wrap">{emp.notes}</span></>}
                </div>
              )}
            </Card>
          ))}
        </div>
      )}

      {linkEmp && (() => {
        const url = portalUrl(portalBase, linkEmp.attendance_no)
        const msg = url ? portalMessage(linkEmp.name, url) : ''
        const zalo = zaloUrl(linkEmp.phone)
        return (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={() => setLinkEmp(null)}>
            <div className="bg-white dark:bg-gray-950 rounded-xl w-full max-w-md p-5 space-y-3" onClick={e => e.stopPropagation()}>
              <div className="flex items-center justify-between">
                <h3 className="font-semibold flex items-center gap-2"><Link2 className="h-4 w-4 text-primary" />{t('portalTitle', { name: linkEmp.name })}</h3>
                <button onClick={() => setLinkEmp(null)}><X className="h-5 w-5 text-gray-400" /></button>
              </div>
              {!url ? <p className="text-sm text-amber-700">{t('portalNoAttendance')}</p> : (
                <>
                  <a href={url} target="_blank" rel="noreferrer" className="block text-sm text-primary break-all hover:underline">{url}</a>
                  <textarea readOnly value={msg} rows={6} className="w-full rounded-md border px-2 py-1.5 text-xs bg-gray-50 dark:bg-gray-900" />
                  <div className="flex flex-wrap gap-2">
                    <Button size="sm" variant="outline" className="gap-1.5" onClick={() => navigator.clipboard?.writeText(msg).then(() => setLinkMsg(t('tempPinCopied'))).catch(() => {})}>
                      <Copy className="h-4 w-4" />{t('portalCopy')}
                    </Button>
                    {zalo && <a href={zalo} target="_blank" rel="noreferrer"><Button size="sm" variant="outline">{t('portalZalo')}</Button></a>}
                    <Button size="sm" className="gap-1.5" disabled={!linkEmp.email || sendingLinks} title={linkEmp.email || t('portalNoEmail')}
                      onClick={async () => setLinkMsg(await sendLinks([linkEmp.id]))}>
                      {sendingLinks ? <Loader2 className="h-4 w-4 animate-spin" /> : <Mail className="h-4 w-4" />}{t('portalEmail')}
                    </Button>
                  </div>
                  <p className="text-xs text-gray-500">{linkEmp.email ? t('portalEmailTo', { email: linkEmp.email }) : t('portalNoEmail')}{zalo ? ` · ${t('portalZaloHint')}` : ''}</p>
                  {!linkEmp.birthday && <p className="text-xs text-amber-700">{t('portalNeedPin')}</p>}
                  {linkEmp.profile_id && <p className="text-xs text-blue-700">{t('portalHasAccount', { account: accountOf(linkEmp.profile_id)?.email || accountOf(linkEmp.profile_id)?.full_name || '' })}</p>}
                </>
              )}
              {linkMsg && <p className="text-sm text-emerald-700">{linkMsg}</p>}
            </div>
          </div>
        )
      })()}

      {tempPin && (() => {
        const text = t('tempPinMessage', { name: tempPin.name, url: tempPin.url ?? `/e/${tempPin.attendance_no}`, pin: tempPin.pin })
        return (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={() => setTempPin(null)}>
            <div className="bg-white rounded-xl w-full max-w-md p-5 space-y-3" onClick={e => e.stopPropagation()}>
              <div className="flex items-center justify-between">
                <h3 className="font-semibold flex items-center gap-2"><KeyRound className="h-4 w-4 text-amber-600" />{t('tempPinTitle', { name: tempPin.name })}</h3>
                <button onClick={() => setTempPin(null)}><X className="h-5 w-5 text-gray-400" /></button>
              </div>
              <div className="text-center text-3xl font-mono font-bold tracking-widest bg-amber-50 rounded-lg py-3">{tempPin.pin}</div>
              <p className="text-xs text-gray-500 break-all">{tempPin.url ?? `/e/${tempPin.attendance_no}`}</p>
              <p className="text-xs text-gray-500">{t('tempPinOnce')}</p>
              <div className="flex justify-end gap-2">
                <Button size="sm" variant="outline" className="gap-1.5" onClick={() => { navigator.clipboard?.writeText(text).then(() => setCopiedPin(true)).catch(() => {}) }}>
                  {copiedPin ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}{copiedPin ? t('tempPinCopied') : t('tempPinCopy')}
                </Button>
                <Button size="sm" onClick={() => setTempPin(null)}>{t('tempPinDone')}</Button>
              </div>
            </div>
          </div>
        )
      })()}

      {docsEmp && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={() => setDocsEmp(null)}>
          <div className="bg-white rounded-xl w-full max-w-lg max-h-[90vh] overflow-y-auto p-5 space-y-3" onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between">
              <h3 className="font-semibold">{t('candidateDocsTitle', { name: docsEmp.name })}</h3>
              <button onClick={() => setDocsEmp(null)}><X className="h-5 w-5 text-gray-400" /></button>
            </div>
            {empDocs.loading ? (
              <div className="flex justify-center py-8"><Loader2 className="h-5 w-5 animate-spin text-gray-400" /></div>
            ) : !empDocs.linked ? (
              <p className="text-sm text-gray-500 py-6 text-center">{t('empDocsNoApplication')}</p>
            ) : (
              <div className="space-y-2">
                {DOC_CATALOG.map(spec => {
                  const uploaded = empDocs.docs.filter(d => d.doc_type === spec.type)
                  const chk = empDocs.checklist.find(x => x.doc_key === spec.type)
                  return (
                    <div key={spec.type} className="border rounded-lg px-3 py-2 text-sm space-y-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium">{spec.label}</span>
                        {uploaded.length > 0
                          ? <span className="text-[11px] text-emerald-600 whitespace-nowrap flex items-center gap-0.5"><Check className="h-3 w-3" />{t('uploadedCount', { n: uploaded.length })}</span>
                          : <span className="text-[11px] text-gray-300 whitespace-nowrap">{t('notUploaded')}</span>}
                      </div>
                      {uploaded.map(d => (
                        <a key={d.id} href={d.url} target="_blank" rel="noreferrer" className="block text-xs text-primary hover:underline truncate">📎 {d.file_name}</a>
                      ))}
                      {(chk?.original_received || chk?.copy_received) && (
                        <div className="flex gap-3 text-[11px] text-gray-500">
                          {chk.original_received && <span>✓ {t('originalSubmitted')}</span>}
                          {chk.copy_received && <span>✓ {t('photocopySubmitted')}</span>}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

// ─── Payroll Tab ──────────────────────────────────────────────────
function PayrollTab({ employees, loading: empLoading, onRefresh }: { employees: Employee[]; loading: boolean; onRefresh: () => void }) {
  const t = useTranslations('HrPage')
  const locale = useLocale()
  const currency = useContext(CurrencyCtx)
  const now = new Date()
  const [year, setYear] = useState(now.getFullYear())
  const [month, setMonth] = useState(now.getMonth() + 1)
  const [payroll, setPayroll] = useState<Payroll[]>([])
  const [detailId, setDetailId] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [showForm, setShowForm] = useState(false)
  const [editing, setEditing] = useState<Payroll | null>(null)
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState('')
  const [showImport, setShowImport] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [attHours, setAttHours] = useState<Record<string, number>>({}) // employee.id → 當月考勤總時數
  const [evals, setEvals] = useState<Record<string, EvalSummary>>({}) // employee.id → 當月評估獎懲

  const load = useCallback(async () => {
    setLoading(true)
    const [pRes, aRes, eRes] = await Promise.all([
      fetch(`/api/hr/payroll?year=${year}&month=${month}`),
      fetch(`/api/hr/attendance?year=${year}&month=${month}`),
      fetch(`/api/hr/evaluations?year=${year}&month=${month}`),
    ])
    const pd = await pRes.json()
    setPayroll(pd.payroll ?? [])
    // 評估表獎懲 → 對應員工
    const ed = await eRes.json()
    const emap: Record<string, EvalSummary> = {}
    // 領班評分＋辦公室評分加總；評等獎金（tier_amount）併入獎金
    for (const ev of (ed.evaluations ?? []) as { employee_id: string; bonus: number; tier_amount?: number; reward_total: number; penalty_total: number }[]) {
      const cur = emap[ev.employee_id] ?? { bonus: 0, reward: 0, penalty: 0 }
      emap[ev.employee_id] = {
        bonus: cur.bonus + (Number(ev.bonus) || 0) + (Number(ev.tier_amount) || 0),
        reward: cur.reward + (Number(ev.reward_total) || 0),
        penalty: cur.penalty + (Number(ev.penalty_total) || 0),
      }
    }
    setEvals(emap)
    // 考勤時數 → 對應員工（優先 考勤工号＋門市，否則姓名）
    const ad = await aRes.json()
    const norm = (s: string) => (s ?? '').trim().toLowerCase()
    const map: Record<string, number> = {}
    for (const a of (ad.attendance ?? []) as { store: string; attendance_no: string; name: string; machine_hours: number; adjust_hours: number }[]) {
      const total = (Number(a.machine_hours) || 0) + (Number(a.adjust_hours) || 0)
      const emp = employees.find(e => e.attendance_no && e.attendance_no === a.attendance_no && (!e.store || norm(e.store) === norm(a.store)))
        ?? employees.find(e => norm(e.name) === norm(a.name))
      if (emp) map[emp.id] = (map[emp.id] ?? 0) + total
    }
    setAttHours(map)
    setLoading(false)
  }, [year, month, employees])

  useEffect(() => { load() }, [load])

  const PAYROLL_BLANK = { employee_id: '', year, month, base_salary: 0, allowances: 0, deductions: 0, bonus: 0, notes: '' }

  const save = async (data: typeof PAYROLL_BLANK) => {
    setSaving(true); setErr('')
    try {
      if (editing) {
        await fetch('/api/hr/payroll', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: editing.id, base_salary: data.base_salary, allowances: data.allowances, deductions: data.deductions, bonus: data.bonus, notes: data.notes }) })
      } else {
        await fetch('/api/hr/payroll', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) })
      }
      setShowForm(false); setEditing(null); load()
    } catch { setErr(t('saveFailed')) } finally { setSaving(false) }
  }

  const markPaid = async (id: string) => {
    await fetch('/api/hr/payroll', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, status: 'paid' }) })
    load()
  }

  const remove = async (id: string) => {
    if (!confirm(t('confirmDeletePayroll'))) return
    await fetch('/api/hr/payroll', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }) })
    load()
  }

  const [sendingPayslips, setSendingPayslips] = useState(false)
  const [generating, setGenerating] = useState(false)
  // 自動產生本月薪資草稿：上月為底稿＋人事資料＋領班／辦公室評分；已有薪資的人不動
  const generateDraft = async () => {
    const overwriteAuto = payroll.some(p => String((p as { source?: string }).source ?? '').startsWith('auto:'))
      ? confirm(t('payrollDraftOverwriteConfirm'))
      : false
    if (!confirm(t('payrollDraftConfirm', { year, month }))) return
    setGenerating(true)
    try {
      const res = await fetch('/api/hr/payroll/generate', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ year, month, overwriteAuto }),
      })
      const d = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(d.error || res.statusText)
      alert(t('payrollDraftDone', {
        base: d.baseMonth ? `${d.baseMonth.year}/${d.baseMonth.month}` : '—',
        created: d.created, overwritten: d.overwritten, existing: d.skippedExisting, nodata: d.skippedNoData, flagged: d.flagged,
      }))
      load()
    } catch (e) {
      alert(e instanceof Error ? e.message : String(e))
    } finally {
      setGenerating(false)
    }
  }

  async function exportBank() {
    setErr(''); setExporting(true)
    try {
      const res = await fetch(`/api/hr/payroll/tpbank-export?year=${year}&month=${month}`)
      if (!res.ok) { setErr(t('exportFailed')); return }
      const blob = await res.blob()
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url; a.download = `TPBank_Salary_T${month}_${year}.xlsx`
      document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(url)
    } catch { setErr(t('exportFailed')) } finally { setExporting(false) }
  }

  // 匯出完整薪資表（當月全部員工；明細欄只列有數值的欄位）
  async function exportPayrollXlsx() {
    if (payroll.length === 0) return
    const labels = getLabels(t)
    const details = PAYROLL_DETAIL_FIELDS.filter(f => payroll.some(p => Number(p[f]) !== 0))
    const header = [t('payrollExportNo'), t('payrollCodeLabel'), t('employeeLabel'), t('storeLabel'), t('positionLabel'),
      t('baseSalaryLabel'), t('allowancesLabel'), t('deductionsLabel'), t('bonusLabel'), t('netPayLabel'), t('statusLabel'),
      t('payrollExportPaidAt'), ...details.map(f => t(`payrollF_${f}`)), t('notesLabel')]
    const rows: (string | number | null)[][] = [header]
    const sum = { base: 0, allow: 0, ded: 0, bonus: 0, net: 0 }
    const detailSum: Record<string, number> = {}
    payroll.forEach((p, i) => {
      const emp = employees.find(e => e.id === p.employee_id)
      sum.base += Number(p.base_salary) || 0; sum.allow += Number(p.allowances) || 0; sum.ded += Number(p.deductions) || 0
      sum.bonus += Number(p.bonus) || 0; sum.net += Number(p.net_pay) || 0
      for (const f of details) detailSum[f] = (detailSum[f] ?? 0) + (Number(p[f]) || 0)
      rows.push([i + 1, p.payroll_code || emp?.payroll_code || '', p.hr_employees?.name ?? emp?.name ?? '',
        p.store || emp?.store || p.hr_employees?.department || '', p.position || p.hr_employees?.position || '',
        Number(p.base_salary) || 0, Number(p.allowances) || 0, Number(p.deductions) || 0, Number(p.bonus) || 0, Number(p.net_pay) || 0,
        labels[p.status] ?? p.status, p.paid_at ? p.paid_at.slice(0, 10) : '',
        ...details.map(f => Number(p[f]) || 0), p.notes ?? ''])
    })
    rows.push(['', '', t('payrollExportTotal'), '', '', sum.base, sum.allow, sum.ded, sum.bonus, sum.net, '', '', ...details.map(f => detailSum[f]), ''])
    const { downloadXlsx } = await import('@/lib/excel/export')
    await downloadXlsx(`${t('payrollExportFile')}_${year}-${String(month).padStart(2, '0')}`, [{
      name: `${year}-${String(month).padStart(2, '0')}`, rows,
      widths: header.map((h, i) => (i === 2 ? 26 : i === 0 ? 6 : Math.max(12, String(h).length * 2 + 2))),
    }])
  }

  async function sendPayslips() {
    if (payroll.length === 0) return
    if (!confirm(t('confirmSendPayslips', { n: payroll.length }))) return
    setSendingPayslips(true)
    try {
      const res = await fetch('/api/hr/payroll/send-payslip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ payroll_ids: payroll.map(p => p.id) }),
      })
      const d = await res.json()
      if (res.ok) alert(t('payslipsSentSuccess', { n: d.sentCount }))
      else alert(d.error ?? t('sendFailed'))
    } catch (e: any) {
      alert(e.message)
    }
    setSendingPayslips(false)
  }

  const totalNet = payroll.reduce((s, p) => s + (p.net_pay ?? 0), 0)
  const paidCount = payroll.filter(p => p.status === 'paid').length

  return (
    <div className="space-y-4">
      {/* Header controls */}
      <div className="flex items-center gap-2 flex-wrap">
        <div className="flex items-center gap-1.5 border rounded-lg px-3 py-1.5">
          <span className="text-sm text-gray-500">{t('yearSuffix', { y: year })}</span>
          <input type="number" value={year} onChange={e => setYear(Number(e.target.value))} className="w-16 text-sm text-center outline-none bg-transparent" />
        </div>
        <div className="flex gap-0.5">
          {Array.from({ length: 12 }, (_, i) => i + 1).map(m => (
            <button key={m} onClick={() => setMonth(m)}
              className={`w-8 h-8 rounded-lg text-xs font-medium transition-colors ${month === m ? 'bg-primary text-white' : 'text-gray-500 hover:bg-gray-100'}`}>
              {m}
            </button>
          ))}
        </div>
        <div className="ml-auto flex items-center gap-2">
          <Button size="sm" variant="outline" className="gap-1 bg-indigo-50/70 border-indigo-200 text-indigo-700 hover:bg-indigo-100" onClick={sendPayslips} disabled={sendingPayslips || payroll.length === 0} title={t('sendPayslipTitle')}>
            {sendingPayslips ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}{t('sendPayslipButton')}
          </Button>
          <Button size="sm" variant="outline" className="gap-1" onClick={exportPayrollXlsx} disabled={payroll.length === 0} title={t('payrollExportTitle')}>
            <Download className="h-4 w-4" />{t('payrollExportButton')}
          </Button>
          {currency === 'VND' && (
          <Button size="sm" variant="outline" className="gap-1 text-emerald-700 border-emerald-200 bg-emerald-50/50 hover:bg-emerald-100" onClick={exportBank} disabled={exporting || payroll.length === 0} title={t('downloadTpbankTitle')}>
              {exporting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}{t('downloadTpbankButton')}
            </Button>
          )}
          <Button size="sm" variant="outline" className="gap-1 border-violet-200 bg-violet-50/60 text-violet-700 hover:bg-violet-100" onClick={generateDraft} disabled={generating} title={t('payrollDraftTitle')}>
            {generating ? <Loader2 className="h-4 w-4 animate-spin" /> : <Wand2 className="h-4 w-4" />}{t('payrollDraftButton')}
          </Button>
          <Button size="sm" variant="outline" className="gap-1" onClick={() => setShowImport(v => !v)}>
            <FileSpreadsheet className="h-4 w-4 text-emerald-600" />{t('batchImport')}
          </Button>
          <Button size="sm" className="gap-1 bg-indigo-600 hover:bg-indigo-700 text-white" onClick={() => { setShowForm(true); setEditing(null) }}>
            <Plus className="h-4 w-4" />{t('addPayroll')}
          </Button>
        </div>
      </div>

      {showImport && (
        <ExcelImportModal
          title="批次匯入 / 更新月度薪資"
          description="支援 .xlsx, .xls 與 .csv 檔案。若名單中已有該員工當月薪資將自動覆蓋更新，未建立之員工將自動建立。"
          columns={PAYROLL_IMPORT_COLUMNS}
          columnsNs="HrImport.payroll"
          customParse={parseVnPayrollFile}
          extraHelp={[t('payrollVnHelp')]}
          templateFilename="薪資資料範本"
          sheetName="月薪資表"
          onClose={() => setShowImport(false)}
          onSuccess={() => { load(); onRefresh() }}
          onSubmit={async rows => {
            const res = await fetch('/api/hr/payroll/bulk', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ rows }),
            })
            return await res.json()
          }}
        />
      )}

      {/* Summary */}
      {payroll.length > 0 && (
        <div className="grid grid-cols-3 gap-3">
          <Card className="p-3">
            <p className="text-xs text-gray-500 mb-1">{t('payrollCountLabel')}</p>
            <p className="text-xl font-bold">{t('peopleCount', { n: payroll.length })}</p>
          </Card>
          <Card className="p-3">
            <p className="text-xs text-gray-500 mb-1">{t('totalPayrollLabel')}</p>
            <p className="text-xl font-bold">{fmt(totalNet, locale)} {currency}</p>
          </Card>
          <Card className="p-3">
            <p className="text-xs text-gray-500 mb-1">{t('paymentProgressLabel')}</p>
            <p className="text-xl font-bold text-green-600">{paidCount} / {payroll.length}</p>
          </Card>
        </div>
      )}

      {showForm && !editing && (
        <PayrollForm employees={employees} initial={{ ...PAYROLL_BLANK, year, month }} onSave={save} onCancel={() => setShowForm(false)} saving={saving} attHours={attHours} evals={evals} />
      )}
      {err && <p className="text-sm text-red-500">{err}</p>}

      {loading || empLoading ? (
        <div className="flex items-center justify-center py-12 text-gray-400"><Loader2 className="h-6 w-6 animate-spin" /></div>
      ) : payroll.length === 0 ? (
        <div className="text-center py-12 text-gray-400">
          <DollarSign className="h-10 w-10 mx-auto mb-2 opacity-30" />
          <p className="text-sm">{t('noPayrollDataForMonth', { year, month })}</p>
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b text-xs text-gray-400">
                <th className="text-left py-2 pr-4 font-medium">{t('employeeLabel')}</th>
                <th className="text-right py-2 px-3 font-medium">{t('baseSalaryLabel')}</th>
                <th className="text-right py-2 px-3 font-medium">{t('allowancesLabel')}</th>
                <th className="text-right py-2 px-3 font-medium">{t('deductionsLabel')}</th>
                <th className="text-right py-2 px-3 font-medium">{t('bonusLabel')}</th>
                <th className="text-right py-2 px-3 font-medium">{t('netPayLabel')}</th>
                <th className="text-center py-2 px-3 font-medium">{t('statusLabel')}</th>
                <th className="py-2" />
              </tr>
            </thead>
            <tbody>
              {payroll.map(p => (
                <>
                  <tr key={p.id} className="border-b hover:bg-gray-50">
                    <td className="py-2.5 pr-4">
                      <div className="font-medium flex items-center gap-1.5">
                        <span>{p.hr_employees?.name ?? '—'}</span>
                        {(() => {
                          const emp = employees.find(e => e.id === p.employee_id)
                          if (emp?.staff_category === 'hourly' && (p.net_pay ?? 0) >= 5000000) {
                            return <span className="text-[10px] px-1.5 py-0.5 rounded bg-red-100 text-red-700 font-bold" title={t('insuranceWarningTitle')}>{t('insuranceWarningBadge')}</span>
                          }
                          return null
                        })()}
                      </div>
                      <div className="text-xs text-gray-400">
                        {p.payroll_code ? <span className="font-mono text-gray-500 mr-1" title={t('payrollCodeLabel')}>{p.payroll_code}</span> : null}
                        {p.store || p.hr_employees?.department} {p.position || p.hr_employees?.position}
                      </div>
                      {p.notes?.startsWith('[自動草稿]') && p.notes.length > 6 && (
                        <div className="text-[11px] text-amber-700 mt-0.5">{p.notes.replace('[自動草稿]', '').trim()}</div>
                      )}
                    </td>
                    <td className="text-right py-2.5 px-3 tabular-nums">{fmt(p.base_salary, locale)}</td>
                    <td className="text-right py-2.5 px-3 tabular-nums text-blue-600">{p.allowances > 0 ? `+${fmt(p.allowances, locale)}` : '—'}</td>
                    <td className="text-right py-2.5 px-3 tabular-nums text-red-500">{p.deductions > 0 ? `-${fmt(p.deductions, locale)}` : '—'}</td>
                    <td className="text-right py-2.5 px-3 tabular-nums text-green-600">{p.bonus > 0 ? `+${fmt(p.bonus, locale)}` : '—'}</td>
                    <td className="text-right py-2.5 px-3 tabular-nums font-bold">{fmt(p.net_pay, locale)}</td>
                    <td className="text-center py-2.5 px-3">
                      <StatusBadge value={p.status} kind="payroll" />
                    </td>
                    <td className="py-2.5 pl-2">
                      <div className="flex items-center gap-1">
                        {p.status === 'pending' && (
                          <Button size="sm" variant="ghost" className="h-7 px-2 text-xs text-green-600 hover:text-green-700" onClick={() => markPaid(p.id)}>
                            <Check className="h-3 w-3 mr-1" />{t('markPaid')}
                          </Button>
                        )}
                        {PAYROLL_DETAIL_FIELDS.some(f => Number(p[f]) !== 0) && (
                          <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => setDetailId(detailId === p.id ? null : p.id)}>
                            {t('payrollDetailToggle')}
                          </Button>
                        )}
                        <Button size="sm" variant="ghost" className="h-7 w-7 p-0" onClick={() => { setEditing(p); setShowForm(false) }}>
                          <Pencil className="h-3.5 w-3.5" />
                        </Button>
                        <Button size="sm" variant="ghost" className="h-7 w-7 p-0 text-gray-400 hover:text-red-500" onClick={() => remove(p.id)}>
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    </td>
                  </tr>
                  {detailId === p.id && (
                    <tr key={`${p.id}-detail`}><td colSpan={8} className="pb-3 pt-1">
                      <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-x-4 gap-y-1.5 rounded-lg bg-gray-50 p-3 text-xs">
                        {p.rank ? <div><span className="text-gray-400">{t('payrollF_rank')}</span><div className="font-medium">{p.rank}</div></div> : null}
                        {PAYROLL_DETAIL_FIELDS.filter(f => Number(p[f]) !== 0).map(f => (
                          <div key={f}><span className="text-gray-400">{t(`payrollF_${f}`)}</span><div className="tabular-nums font-medium">{f === 'ot_hours' ? Number(p[f]) : fmt(Number(p[f]), locale)}</div></div>
                        ))}
                      </div>
                      {p.source ? <p className="mt-1 text-[11px] text-gray-400">{t('payrollSourceLabel')}: {p.source.replace(/^import:/, '')}</p> : null}
                    </td></tr>
                  )}
                  {editing?.id === p.id && (
                    <tr key={`${p.id}-edit`}><td colSpan={8} className="pb-3 pt-1">
                      <PayrollForm employees={employees}
                        initial={{ employee_id: p.employee_id, year: p.year, month: p.month, base_salary: p.base_salary, allowances: p.allowances, deductions: p.deductions, bonus: p.bonus, notes: p.notes }}
                        onSave={save} onCancel={() => setEditing(null)} saving={saving} attHours={attHours} evals={evals} />
                    </td></tr>
                  )}
                </>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

// ─── Leave Tab ────────────────────────────────────────────────────
function LeaveTab({ employees, loading: empLoading }: { employees: Employee[]; loading: boolean }) {
  const t = useTranslations('HrPage')
  const locale = useLocale()
  const LABELS = getLabels(t)
  const [leaves, setLeaves] = useState<Leave[]>([])
  const [loading, setLoading] = useState(false)
  const [showForm, setShowForm] = useState(false)
  const [showImport, setShowImport] = useState(false)
  const [editing, setEditing] = useState<Leave | null>(null)
  const [saving, setSaving] = useState(false)
  const [statusFilter, setStatusFilter] = useState<string>('all')
  const [err, setErr] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    const url = statusFilter === 'all' ? '/api/hr/leave' : `/api/hr/leave?status=${statusFilter}`
    const res = await fetch(url)
    const d = await res.json()
    setLeaves(d.leaves ?? [])
    setLoading(false)
  }, [statusFilter])

  useEffect(() => { load() }, [load])

  const LEAVE_BLANK = { employee_id: '', leave_type: 'annual', start_date: '', end_date: '', days: 1, reason: '', status: 'approved', notes: '' }

  const save = async (data: typeof LEAVE_BLANK) => {
    setSaving(true); setErr('')
    try {
      if (editing) {
        await fetch('/api/hr/leave', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: editing.id, ...data }) })
      } else {
        await fetch('/api/hr/leave', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) })
      }
      setShowForm(false); setEditing(null); load()
    } catch { setErr(t('saveFailed')) } finally { setSaving(false) }
  }

  const remove = async (id: string) => {
    if (!confirm(t('confirmDeleteLeave'))) return
    await fetch('/api/hr/leave', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }) })
    load()
  }

  const updateStatus = async (id: string, status: string) => {
    await fetch('/api/hr/leave', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, status }) })
    load()
  }

  const pendingCount = leaves.filter(l => l.status === 'pending').length

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2 flex-wrap">
        {['all', 'pending', 'approved', 'rejected'].map(s => (
          <Button key={s} size="sm" variant={statusFilter === s ? 'default' : 'ghost'} onClick={() => setStatusFilter(s)}>
            {s === 'all' ? t('all') : LABELS[s] ?? s}
            {s === 'pending' && pendingCount > 0 && <span className="ml-1 bg-amber-500 text-white text-[10px] rounded-full px-1.5">{pendingCount}</span>}
          </Button>
        ))}
        <div className="ml-auto flex items-center gap-2">
          <Button size="sm" variant="outline" className="gap-1" onClick={() => setShowImport(true)}>
            <FileSpreadsheet className="h-4 w-4 text-emerald-600" />{t('batchImport')}
          </Button>
          <Button size="sm" className="gap-1" onClick={() => { setShowForm(true); setEditing(null) }}>
            <Plus className="h-4 w-4" />{t('addLeave')}
          </Button>
        </div>
      </div>

      {showImport && (
        <ExcelImportModal
          title="批次匯入請假紀錄"
          description="支援 .xlsx, .xls 與 .csv 檔案。請填寫員工姓名或考勤工號。"
          columns={LEAVE_IMPORT_COLUMNS}
          columnsNs="HrImport.leave"
          templateFilename="請假紀錄範本"
          sheetName="請假清單"
          onClose={() => setShowImport(false)}
          onSuccess={load}
          onSubmit={async rows => {
            const res = await fetch('/api/hr/leave/bulk', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ rows }),
            })
            return await res.json()
          }}
        />
      )}

      {showForm && !editing && (
        <LeaveForm employees={employees} initial={{ ...LEAVE_BLANK }} onSave={save} onCancel={() => setShowForm(false)} saving={saving} />
      )}
      {err && <p className="text-sm text-red-500">{err}</p>}

      {loading || empLoading ? (
        <div className="flex items-center justify-center py-12 text-gray-400"><Loader2 className="h-6 w-6 animate-spin" /></div>
      ) : leaves.length === 0 ? (
        <div className="text-center py-12 text-gray-400">
          <Calendar className="h-10 w-10 mx-auto mb-2 opacity-30" />
          <p className="text-sm">{t('noLeaveRecords')}</p>
        </div>
      ) : (
        <div className="space-y-2">
          {leaves.map(l => (
            <Card key={l.id} className="p-3">
              <div className="flex items-start gap-3">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-semibold text-sm">{l.hr_employees?.name ?? '—'}</span>
                    <Badge variant="secondary">{LABELS[l.leave_type] ?? l.leave_type}</Badge>
                    <StatusBadge value={l.status} kind="leave" />
                    <span className="text-xs text-gray-400">{t('daysCount', { n: l.days })}</span>
                  </div>
                  <div className="text-xs text-gray-400 mt-0.5">
                    {fmtDate(l.start_date, locale)} ~ {fmtDate(l.end_date, locale)}
                    {l.reason && <span className="ml-2 text-gray-500">{l.reason}</span>}
                  </div>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  {l.status === 'pending' && (
                    <>
                      <Button size="sm" variant="ghost" className="h-7 w-7 p-0 text-green-600 hover:text-green-700" onClick={() => updateStatus(l.id, 'approved')} title={t('approve')}>
                        <Check className="h-3.5 w-3.5" />
                      </Button>
                      <Button size="sm" variant="ghost" className="h-7 w-7 p-0 text-red-500 hover:text-red-600" onClick={() => updateStatus(l.id, 'rejected')} title={t('reject')}>
                        <X className="h-3.5 w-3.5" />
                      </Button>
                    </>
                  )}
                  <Button size="sm" variant="ghost" className="h-7 w-7 p-0" onClick={() => { setEditing(l); setShowForm(false) }}>
                    <Pencil className="h-3.5 w-3.5" />
                  </Button>
                  <Button size="sm" variant="ghost" className="h-7 w-7 p-0 text-gray-400 hover:text-red-500" onClick={() => remove(l.id)}>
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>
              {editing?.id === l.id && (
                <div className="mt-3">
                  <LeaveForm employees={employees}
                    initial={{ employee_id: l.employee_id, leave_type: l.leave_type, start_date: l.start_date, end_date: l.end_date, days: l.days, reason: l.reason, status: l.status, notes: l.notes }}
                    onSave={save} onCancel={() => setEditing(null)} saving={saving} />
                </div>
              )}
            </Card>
          ))}
        </div>
      )}
    </div>
  )
}

// ─── Main Page ────────────────────────────────────────────────────
// ─── Attendance Tab（考勤時數）────────────────────────────────────
interface Attendance {
  id: string; store: string; year: number; month: number
  attendance_no: string; name: string; att_type: string
  machine_hours: number; work_days: number; adjust_hours: number; adjust_note: string
}
const hrs = (n: number) => Math.round((Number(n) || 0) * 100) / 100
const attTypeLabel = (type: string, t: (key: string) => string) => (type.includes('计时') || type.includes('計時') ? t('staffHourly') : type.includes('正常') ? t('staffFulltime') : (type || '—'))

function AttendanceTab({ portalBase }: { portalBase: string | null }) {
  const t = useTranslations('HrPage')
  const now = new Date()
  const [year, setYear] = useState(now.getFullYear())
  const [month, setMonth] = useState(now.getMonth() + 1)
  const [list, setList] = useState<Attendance[]>([])
  const [loading, setLoading] = useState(false)
  const [importing, setImporting] = useState(false)
  const [err, setErr] = useState('')
  const [msg, setMsg] = useState('')
  const [store, setStore] = useState('')
  const fileRef = useRef<HTMLInputElement | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    const res = await fetch(`/api/hr/attendance?year=${year}&month=${month}`)
    const d = await res.json()
    setList((d.attendance ?? []) as Attendance[])
    setLoading(false)
  }, [year, month])
  useEffect(() => { load() }, [load])

  async function onFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (fileRef.current) fileRef.current.value = ''
    if (!file) return
    setErr(''); setMsg(''); setImporting(true)
    try {
      const fd = new FormData(); fd.append('file', file)
      if (store.trim()) fd.append('store', store.trim())
      const res = await fetch('/api/hr/attendance/import', { method: 'POST', body: fd })
      const d = await res.json()
      if (!res.ok) { setErr(d.error ?? t('importFailed')); return }
      setYear(d.year); setMonth(d.month)
      setMsg(t('attendanceImportedMsg', { year: d.year, month: d.month, n: d.imported, stores: (d.stores ?? []).join('、') || '—' }))
      await load()
    } catch (e2) { setErr(t('importFailedWith', { msg: String(e2) })) } finally { setImporting(false) }
  }

  async function saveAdjust(row: Attendance, adjust_hours: number, adjust_note: string) {
    setList(prev => prev.map(x => x.id === row.id ? { ...x, adjust_hours, adjust_note } : x))
    await fetch('/api/hr/attendance', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: row.id, adjust_hours, adjust_note }),
    })
  }

  return (
    <div className="space-y-4">
      {/* 手機 GPS 打卡：員工入口網址＋管理入口 */}
      <div className="p-3 rounded-xl border border-emerald-200 bg-emerald-50 flex items-center gap-3 flex-wrap text-sm">
        <Clock className="h-4 w-4 text-emerald-700" />
        <span className="font-semibold text-emerald-800">{t('punchTitle')}</span>
        {(() => {
          const url = `${portalBase ?? 'https://office.im-tourist.com'}/punch`
          return (
            <span className="flex items-center gap-1.5 text-xs text-emerald-900 flex-wrap">
              {t('punchEmployeeUrl')}<code className="px-1.5 py-0.5 rounded bg-white border">{url}</code>
              <button type="button" onClick={() => navigator.clipboard?.writeText(url)} className="text-emerald-700 hover:underline inline-flex items-center gap-0.5"><Copy className="h-3 w-3" />{t('copy')}</button>
              <span className="text-emerald-700/80">{portalBase ? t('punchUrlHintPortal') : t('punchUrlHintLogin')}</span>
            </span>
          )
        })()}
        <Link href="/shift#punch" className="ml-auto"><Button size="sm" variant="outline" className="gap-1.5 bg-white"><MapPinned className="h-4 w-4" />{t('punchManage')}</Button></Link>
      </div>
      {/* 考勤機來源端與雙軌制說明卡片 */}
      <div className="p-3 bg-slate-50 border rounded-xl flex items-center justify-between text-xs flex-wrap gap-2">
        <div className="flex items-center gap-2">
          <span className="font-bold text-slate-700">{t('attendanceMachineSourceLabel')}</span>
          <a href="http://222.252.17.12/" target="_blank" rel="noreferrer" className="bg-white px-2 py-0.5 rounded border text-indigo-600 font-mono hover:underline">
            http://222.252.17.12/
          </a>
          <span className="text-slate-500">{t('attendanceMachineHint')}</span>
        </div>
        <span className="px-2 py-0.5 rounded bg-emerald-100 text-emerald-800 font-semibold">{t('dualSyncEnabled')}</span>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <InputEl value={year} onChange={v => setYear(parseInt(v) || year)} type="number" />
        <div className="flex gap-0.5">
          {Array.from({ length: 12 }, (_, i) => i + 1).map(m => (
            <button key={m} onClick={() => setMonth(m)}
              className={`h-8 w-8 rounded-lg text-xs font-medium transition-colors ${month === m ? 'bg-primary text-white' : 'text-gray-500 hover:bg-gray-100'}`}>{m}</button>
          ))}
        </div>
        <div className="ml-auto flex items-center gap-2">
          <InputEl value={store} onChange={setStore} placeholder={t('storeYlPlaceholder')} />
          <Button size="sm" className="gap-1" disabled={importing} onClick={() => fileRef.current?.click()}>
            {importing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />}{t('uploadAttendanceXls')}
          </Button>
        </div>
        <input ref={fileRef} type="file" accept=".xls" className="hidden" onChange={onFile} />
      </div>

      <p className="text-xs text-gray-500">
        {t('attendanceUploadHint')}
      </p>
      {msg && <p className="text-sm text-green-600">{msg}</p>}
      {err && <p className="text-sm text-red-500">{err}</p>}

      {loading ? (
        <div className="flex items-center justify-center py-12 text-gray-400"><Loader2 className="h-6 w-6 animate-spin" /></div>
      ) : list.length === 0 ? (
        <div className="py-12 text-center text-gray-400">
          <Clock className="mx-auto mb-2 h-10 w-10 opacity-30" />
          <p className="text-sm">{t('noAttendanceData', { year, month })}</p>
        </div>
      ) : (
        <div className="overflow-x-auto rounded-lg border">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b bg-gray-50 text-xs text-gray-500 dark:bg-gray-900/40">
                <th className="px-3 py-2 text-left">{t('storeLabel')}</th>
                <th className="px-3 py-2 text-left">{t('nameColLabel')}</th>
                <th className="px-3 py-2 text-left">{t('attendanceNoColLabel')}</th>
                <th className="px-3 py-2 text-left">{t('typeColLabel')}</th>
                <th className="px-3 py-2 text-right">{t('workDaysColLabel')}</th>
                <th className="px-3 py-2 text-right">{t('machineHoursColLabel')}</th>
                <th className="px-3 py-2 text-right">{t('adjustColLabel')}</th>
                <th className="px-3 py-2 text-right">{t('totalColLabel')}</th>
                <th className="px-3 py-2 text-left">{t('adjustNoteColLabel')}</th>
              </tr>
            </thead>
            <tbody>
              {list.map(a => (
                <tr key={a.id} className="border-b last:border-0">
                  <td className="px-3 py-2 text-gray-500">{a.store || '—'}</td>
                  <td className="px-3 py-2 font-medium">{a.name || '—'}</td>
                  <td className="px-3 py-2 text-gray-500">{a.attendance_no}</td>
                  <td className="px-3 py-2"><Badge variant="secondary">{attTypeLabel(a.att_type, t)}</Badge></td>
                  <td className="px-3 py-2 text-right tabular-nums">{a.work_days}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{hrs(a.machine_hours)}</td>
                  <td className="px-3 py-2 text-right">
                    <input type="number" step="0.25" defaultValue={a.adjust_hours}
                      onBlur={e => { const v = Number(e.target.value) || 0; if (v !== a.adjust_hours) saveAdjust(a, v, a.adjust_note) }}
                      className="h-7 w-20 rounded border px-2 text-right text-sm outline-none" />
                  </td>
                  <td className="px-3 py-2 text-right font-bold tabular-nums">{hrs(a.machine_hours + a.adjust_hours)}</td>
                  <td className="px-3 py-2">
                    <input type="text" defaultValue={a.adjust_note} placeholder={t('adjustNotePlaceholder')}
                      onBlur={e => { if (e.target.value !== a.adjust_note) saveAdjust(a, a.adjust_hours, e.target.value) }}
                      className="h-7 w-full min-w-[8rem] rounded border px-2 text-sm outline-none" />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

// ─── 應徵管理（招募看板）────────────────────────────────────────
interface Candidate {
  id: string
  name: string
  email: string
  phone: string
  position: string
  source: string
  notes: string
  score: number | null
  store: string
  staff_category: string
  id_number: string
  birthday: string | null
  address: string
  interview_at: string | null
  stage: string
  hired_employee_id: string | null
  apply_token: string | null
  identity_locked: boolean
  profile_edit_until?: string | null
  docs_submitted_complete: boolean
  notify_channel: string
  created_at: string
}
interface CandDoc { id: string; doc_type: string; label: string; file_name: string; uploaded_at: string; url: string }
interface CheckItem { doc_key: string; original_received: boolean; copy_received: boolean; note: string }
interface HRNotif { id: string; kind: string; title: string; body: string; candidate_id: string | null; is_read: boolean; created_at: string }

// 通知應徵者常用範本
const getNotifyTemplates = (t: (key: string) => string): { label: string; subject: string; message: string }[] => [
  { label: t('templateInviteInterview'), subject: t('templateInviteInterviewSubject'), message: t('templateInviteInterviewMsg') },
  { label: t('templateHired'), subject: t('templateHiredSubject'), message: t('templateHiredMsg') },
  { label: t('templateNeedDocs'), subject: t('templateNeedDocsSubject'), message: t('templateNeedDocsMsg') },
]

// 完整文件目錄（與後端 DOC_CATALOG 對齊）
const getDocCatalog = (t: (key: string) => string): { type: string; label: string; copy: string; needOriginal: boolean }[] => [
  { type: 'resume', label: t('docResume'), copy: t('copyOriginal'), needOriginal: true },
  { type: 'id_card', label: t('docIdCard'), copy: t('copyPhotocopy'), needOriginal: false },
  { type: 'application', label: t('docApplication'), copy: t('copyOriginal'), needOriginal: true },
  { type: 'cv', label: 'CV', copy: t('copyPhotocopy'), needOriginal: false },
  { type: 'diploma', label: t('docDiploma'), copy: t('copyPhotocopy'), needOriginal: false },
  { type: 'student_card', label: t('docStudentCard'), copy: t('copyPhotocopy'), needOriginal: false },
  { type: 'health', label: t('docHealth'), copy: t('copyOriginal'), needOriginal: true },
  { type: 'birth', label: t('docBirth'), copy: t('copyPhotocopy'), needOriginal: false },
  { type: 'vneid', label: t('docVneid'), copy: t('copyPhotocopy'), needOriginal: false },
  { type: 'residence', label: t('docResidence'), copy: t('copyPhotocopy'), needOriginal: false },
  { type: 'other', label: t('docOther'), copy: t('copyPhotocopy'), needOriginal: false },
]

const CAND_STAGES = ['new', 'screening', 'interview_scheduled', 'interviewed', 'offered', 'hired', 'rejected'] as const
const getCandStageLabel = (t: (key: string) => string): Record<string, string> => ({
  new: t('stageNew'), screening: t('stageScreening'), interview_scheduled: t('stageInterviewScheduled'),
  interviewed: t('stageInterviewed'), offered: t('stageOffered'), hired: t('stageHired'), rejected: t('stageRejected'),
})
const CAND_STAGE_COLOR: Record<string, string> = {
  new: '#3b82f6', screening: '#8b5cf6', interview_scheduled: '#f59e0b',
  interviewed: '#0ea5e9', offered: '#10b981', hired: '#059669', rejected: '#9ca3af',
}

const emptyCandidate = (): Partial<Candidate> => ({
  name: '', email: '', phone: '', position: '', source: '', notes: '',
  store: '', staff_category: '', id_number: '', birthday: '', address: '', interview_at: '', stage: 'new',
})

function RecruitmentTab({ onHired }: { onHired: () => void }) {
  const t = useTranslations('HrPage')
  const CAND_STAGE_LABEL = getCandStageLabel(t)
  const NOTIFY_TEMPLATES = getNotifyTemplates(t)
  const HR_DOC_CATALOG = getDocCatalog(t)
  const STAFF_LABEL = getStaffLabel(t)
  const [candidates, setCandidates] = useState<Candidate[]>([])
  const [loading, setLoading] = useState(true)
  const [editing, setEditing] = useState<Partial<Candidate> | null>(null)
  const [showImport, setShowImport] = useState(false)
  const [busy, setBusy] = useState(false)
  const [applyCode, setApplyCode] = useState('')
  const [applySlug, setApplySlug] = useState<string | null>(null)
  const [docsFor, setDocsFor] = useState<Candidate | null>(null)
  const [docs, setDocs] = useState<CandDoc[]>([])
  const [checklist, setChecklist] = useState<CheckItem[]>([])
  const [notifs, setNotifs] = useState<HRNotif[]>([])
  const [showNotifs, setShowNotifs] = useState(false)
  const [notifyPrefs, setNotifyPrefs] = useState({ telegram: false, email: false })
  const [notifyTarget, setNotifyTarget] = useState<Candidate | null>(null)
  const [notifyMsg, setNotifyMsg] = useState({ subject: '', message: '' })

  const load = useCallback(async () => {
    setLoading(true)
    const res = await fetch('/api/hr/candidates')
    const d = await res.json()
    setCandidates(d.candidates ?? [])
    setLoading(false)
  }, [])
  useEffect(() => { load() }, [load])

  const loadNotifs = useCallback(async () => {
    const res = await fetch('/api/hr/notifications')
    if (res.ok) setNotifs((await res.json()).notifications ?? [])
  }, [])
  useEffect(() => { loadNotifs() }, [loadNotifs])

  useEffect(() => {
    fetch('/api/hr/settings').then(r => r.ok ? r.json() : null).then(d => {
      if (d?.settings) setNotifyPrefs({ telegram: !!d.settings.notify_telegram, email: !!d.settings.notify_email })
    })
  }, [])

  const toggleNotifyPref = async (key: 'telegram' | 'email') => {
    const next = { ...notifyPrefs, [key]: !notifyPrefs[key] }
    setNotifyPrefs(next)
    await fetch('/api/hr/settings', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ notify_telegram: next.telegram, notify_email: next.email }),
    })
  }

  useEffect(() => {
    fetch('/api/hr/apply-config').then(r => r.ok ? r.json() : null).then(d => { if (d?.code) setApplyCode(d.code); setApplySlug(d?.slug ?? null) })
  }, [])

  const unreadCount = notifs.filter(n => !n.is_read).length
  const markNotifsRead = async () => {
    await fetch('/api/hr/notifications', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ all: true }),
    })
    loadNotifs()
  }

  const openNotify = (c: Candidate) => {
    setNotifyTarget(c)
    setNotifyMsg({ subject: '', message: '' })
  }
  const sendNotify = async () => {
    if (!notifyTarget || !notifyMsg.subject.trim() || !notifyMsg.message.trim()) return
    setBusy(true)
    const res = await fetch('/api/hr/candidates/notify', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: notifyTarget.id, ...notifyMsg }),
    })
    setBusy(false)
    const d = await res.json().catch(() => ({}))
    if (res.ok) { alert(t('sentViaChannel', { channel: d.channel === 'zalo' ? 'ZALO' : 'Email' })); setNotifyTarget(null) }
    else alert(d.error ?? t('sendFailed'))
  }

  const origin = typeof window !== 'undefined' ? window.location.origin : ''
  // 有公司子網域用好記的 <slug>.im-tourist.com/apply，否則沿用代碼連結
  const applyUrl = applySlug ? `https://${applySlug}.im-tourist.com/apply` : applyCode ? `${origin}/apply/${applyCode}` : ''
  const copy = (text: string, msg: string) => { navigator.clipboard?.writeText(text); alert(msg) }

  const toggleLock = async (c: Candidate) => {
    await fetch('/api/hr/candidates', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: c.id, identity_locked: !(c.identity_locked || (!!c.profile_edit_until && new Date(c.profile_edit_until).getTime() <= Date.now())) }),
    })
    load()
  }

  const openDocs = async (c: Candidate) => {
    setDocsFor(c); setDocs([]); setChecklist([])
    const res = await fetch(`/api/hr/candidates/checklist?candidate_id=${c.id}`)
    if (res.ok) {
      const d = await res.json()
      setDocs(d.documents ?? [])
      setChecklist(d.checklist ?? [])
    }
  }

  const checkOf = (docKey: string): CheckItem =>
    checklist.find(x => x.doc_key === docKey) ?? { doc_key: docKey, original_received: false, copy_received: false, note: '' }

  const setCheck = async (docKey: string, patch: Partial<CheckItem>) => {
    if (!docsFor) return
    const next = { ...checkOf(docKey), ...patch }
    setChecklist(prev => [...prev.filter(x => x.doc_key !== docKey), next])
    await fetch('/api/hr/candidates/checklist', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ candidate_id: docsFor.id, doc_key: docKey, ...patch }),
    })
  }

  const toggleSubmitComplete = async (c: Candidate) => {
    await fetch('/api/hr/candidates', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: c.id, docs_submitted_complete: !c.docs_submitted_complete }),
    })
    setDocsFor({ ...c, docs_submitted_complete: !c.docs_submitted_complete })
    load()
  }

  const save = async () => {
    if (!editing?.name?.trim()) return
    setBusy(true)
    const method = editing.id ? 'PATCH' : 'POST'
    const res = await fetch('/api/hr/candidates', {
      method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(editing),
    })
    setBusy(false)
    if (res.ok) { setEditing(null); load() }
    else alert((await res.json()).error ?? t('saveFailed'))
  }

  const setStage = async (c: Candidate, stage: string) => {
    await fetch('/api/hr/candidates', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: c.id, stage }),
    })
    load()
  }

  const remove = async (c: Candidate) => {
    if (!confirm(t('confirmDeleteCandidate', { name: c.name }))) return
    const res = await fetch('/api/hr/candidates', {
      method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: c.id }),
    })
    if (res.ok) {
      load()
    } else {
      const d = await res.json().catch(() => ({}))
      alert(d.error ?? t('deleteFailed'))
    }
  }

  const hire = async (c: Candidate) => {
    if (!confirm(t('confirmHire', { name: c.name, category: STAFF_LABEL[c.staff_category] || t('uncategorized') }))) return
    setBusy(true)
    const res = await fetch('/api/hr/candidates/hire', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: c.id }),
    })
    setBusy(false)
    if (res.ok) { load(); onHired() }
    else alert((await res.json()).error ?? t('hireFailed'))
  }

  const byStage = (s: string) => candidates.filter(c => c.stage === s)

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h3 className="font-semibold">{t('recruitmentTitle')}</h3>
          <p className="text-sm text-gray-500">{t('recruitmentFlow')}</p>
        </div>
        <div className="flex items-center gap-2">
          <button onClick={() => setShowNotifs(v => !v)}
            className="relative px-2.5 py-2 rounded-lg border hover:bg-gray-50 text-gray-600">
            🔔
            {unreadCount > 0 && (
              <span className="absolute -top-1 -right-1 bg-red-500 text-white text-[10px] rounded-full min-w-[16px] h-4 px-1 flex items-center justify-center">{unreadCount}</span>
            )}
          </button>
          <Button size="sm" variant="outline" className="gap-1.5" onClick={() => setShowImport(true)}>
            <FileSpreadsheet className="h-4 w-4 text-emerald-600" />{t('batchImport')}
          </Button>
          <Button size="sm" className="gap-1.5" onClick={() => setEditing(emptyCandidate())}>
            <Plus className="h-4 w-4" />{t('addCandidate')}
          </Button>
        </div>
      </div>

      {showImport && (
        <ExcelImportModal
          title="批次匯入 / 更新應徵者名單"
          description="支援 .xlsx, .xls 與 .csv 檔案。若電話、Email 或身分證號相符將自動更新，否則新增。"
          columns={CANDIDATE_IMPORT_COLUMNS}
          columnsNs="HrImport.candidate"
          templateFilename="應徵者名單範本"
          sheetName="應徵者清單"
          onClose={() => setShowImport(false)}
          onSuccess={load}
          onSubmit={async rows => {
            const res = await fetch('/api/hr/candidates/bulk', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ rows }),
            })
            return await res.json()
          }}
        />
      )}

      {showNotifs && (
        <div className="rounded-lg border bg-white p-3 space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-sm font-medium">{t('inAppNotifications')}</span>
            {unreadCount > 0 && <button onClick={markNotifsRead} className="text-xs text-primary hover:underline">{t('markAllRead')}</button>}
          </div>
          <div className="flex items-center gap-3 text-xs text-gray-600 bg-gray-50 rounded-md px-2.5 py-1.5">
            <span className="text-gray-400">{t('syncNotifyTo')}</span>
            <label className="flex items-center gap-1 cursor-pointer">
              <input type="checkbox" checked={notifyPrefs.telegram} onChange={() => toggleNotifyPref('telegram')} />Telegram
            </label>
            <label className="flex items-center gap-1 cursor-pointer">
              <input type="checkbox" checked={notifyPrefs.email} onChange={() => toggleNotifyPref('email')} />Email
            </label>
          </div>
          <ChannelAccountPicker module="hr" platforms={['telegram', 'zalo_oa']} />
          {notifs.length === 0 ? (
            <p className="text-xs text-gray-400 py-2 text-center">{t('noNotifications')}</p>
          ) : (
            <div className="space-y-1.5 max-h-64 overflow-y-auto">
              {notifs.map(n => (
                <div key={n.id} className={`text-sm rounded-md px-2.5 py-1.5 ${n.is_read ? 'bg-gray-50' : 'bg-blue-50'}`}>
                  <div className="font-medium">{n.title}</div>
                  <div className="text-xs text-gray-500">{n.body}</div>
                  <div className="text-[10px] text-gray-400 mt-0.5">{new Date(n.created_at).toLocaleString()}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {applyUrl && (
        <div className="flex items-center gap-2 rounded-lg bg-blue-50 border border-blue-100 px-3 py-2 text-sm">
          <span className="text-blue-700 font-medium whitespace-nowrap">{t('publicApplyLink')}</span>
          <code className="flex-1 truncate text-xs text-blue-900">{applyUrl}</code>
          <button onClick={() => copy(applyUrl, t('applyLinkCopied'))}
            className="text-xs px-2 py-1 rounded bg-blue-600 text-white hover:bg-blue-700 whitespace-nowrap">{t('copy')}</button>
        </div>
      )}
      <ProfileEditDaysSetting />

      {loading ? (
        <div className="flex justify-center py-10"><Loader2 className="h-6 w-6 animate-spin text-gray-400" /></div>
      ) : candidates.length === 0 ? (
        <div className="text-center py-10 text-gray-400 text-sm">{t('noCandidatesYet')}</div>
      ) : (
        <div className="flex gap-3 overflow-x-auto pb-2">
          {CAND_STAGES.map(stage => {
            const list = byStage(stage)
            return (
              <div key={stage} className="flex-shrink-0 w-56 space-y-2">
                <div className="flex items-center gap-2 px-1">
                  <span className="w-2 h-2 rounded-full" style={{ background: CAND_STAGE_COLOR[stage] }} />
                  <span className="text-sm font-medium">{CAND_STAGE_LABEL[stage]}</span>
                  <span className="text-xs text-gray-400">{list.length}</span>
                </div>
                <div className="space-y-2">
                  {list.map(c => (
                    <div key={c.id} className="rounded-lg border bg-white p-3 space-y-2 text-sm">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="font-medium truncate">{c.name}</div>
                          {c.position && <div className="text-xs text-gray-500 truncate">{c.position}</div>}
                        </div>
                        <div className="flex gap-1">
                          <button onClick={() => setEditing({ ...c, birthday: c.birthday ?? '', interview_at: c.interview_at ?? '' })}
                            className="text-gray-400 hover:text-gray-700"><Pencil className="h-3.5 w-3.5" /></button>
                          <button onClick={() => remove(c)} className="text-gray-400 hover:text-red-500"><Trash2 className="h-3.5 w-3.5" /></button>
                        </div>
                      </div>
                      {c.store && <div className="text-xs text-gray-500">{t('storeColonLabel')}{c.store}</div>}
                      <div className="flex items-center gap-1.5 flex-wrap">
                        {c.staff_category && <Badge variant="outline" className="text-[10px]">{STAFF_LABEL[c.staff_category]}</Badge>}
                        {(() => {
                          const closed = c.identity_locked || (!!c.profile_edit_until && new Date(c.profile_edit_until).getTime() <= Date.now())
                          return (
                            <Badge variant="outline" className={`text-[10px] ${closed ? 'text-amber-600 border-amber-300' : 'text-gray-400'}`}>
                              {closed ? t('locked') : c.profile_edit_until ? t('editableUntil', { date: c.profile_edit_until.slice(0, 10) }) : t('editable')}
                            </Badge>
                          )
                        })()}
                      </div>
                      {c.phone && <div className="text-xs text-gray-400 flex items-center gap-1"><Phone className="h-3 w-3" />{c.phone}</div>}

                      {c.docs_submitted_complete && (
                        <div className="text-[10px] text-emerald-600 flex items-center gap-1"><Check className="h-3 w-3" />{t('docsSubmittedComplete')}</div>
                      )}
                      <div className="flex flex-wrap gap-1 text-[10px]">
                        <button onClick={() => openDocs(c)} className="px-1.5 py-0.5 rounded bg-gray-100 hover:bg-gray-200 text-gray-600">{t('documents')}</button>
                        <button onClick={() => openNotify(c)} className="px-1.5 py-0.5 rounded bg-indigo-100 hover:bg-indigo-200 text-indigo-700">{t('notify')}</button>
                        <button onClick={() => toggleLock(c)} className="px-1.5 py-0.5 rounded bg-gray-100 hover:bg-gray-200 text-gray-600">
                          {c.identity_locked || (!!c.profile_edit_until && new Date(c.profile_edit_until).getTime() <= Date.now()) ? t('unlockEdit') : t('lockData')}
                        </button>
                        {c.apply_token && (
                          <button onClick={() => copy(`${origin}/apply/edit/${c.apply_token}`, t('candidateLinkCopied'))}
                            className="px-1.5 py-0.5 rounded bg-gray-100 hover:bg-gray-200 text-gray-600">{t('candidateLink')}</button>
                        )}
                      </div>

                      {c.stage !== 'hired' && (
                        <div className="flex flex-wrap gap-1 pt-1 border-t">
                          {CAND_STAGES.filter(s => s !== c.stage && s !== 'hired').map(s => (
                            <button key={s} onClick={() => setStage(c, s)}
                              className="text-[10px] px-1.5 py-0.5 rounded bg-gray-100 hover:bg-gray-200 text-gray-600">
                              {CAND_STAGE_LABEL[s]}
                            </button>
                          ))}
                          <button onClick={() => hire(c)} disabled={busy}
                            className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-600 text-white hover:bg-emerald-700 flex items-center gap-0.5">
                            <ArrowRight className="h-3 w-3" />{t('convertToEmployee')}
                          </button>
                        </div>
                      )}
                      {c.stage === 'hired' && <div className="text-[10px] text-emerald-600 flex items-center gap-1"><Check className="h-3 w-3" />{t('employeeRecordCreated')}</div>}
                    </div>
                  ))}
                </div>
              </div>
            )
          })}
        </div>
      )}

      {notifyTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={() => setNotifyTarget(null)}>
          <div className="bg-white rounded-xl w-full max-w-md p-5 space-y-3" onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between">
              <h3 className="font-semibold">{t('notifyPrefix')} {notifyTarget.name}</h3>
              <button onClick={() => setNotifyTarget(null)}><X className="h-5 w-5 text-gray-400" /></button>
            </div>
            <p className="text-xs text-gray-500">
              {t('sendViaCandidatePref')}
              <span className="font-medium text-gray-700">{notifyTarget.notify_channel === 'zalo' ? ' ZALO' : ' Email'}</span>
              {notifyTarget.notify_channel !== 'zalo' && notifyTarget.email ? `（${notifyTarget.email}）` : ''}
            </p>
            <div className="flex flex-wrap gap-1">
              {NOTIFY_TEMPLATES.map(tpl => (
                <button key={tpl.label} onClick={() => setNotifyMsg({ subject: tpl.subject, message: tpl.message })}
                  className="text-xs px-2 py-1 rounded bg-gray-100 hover:bg-gray-200 text-gray-600">{tpl.label}</button>
              ))}
            </div>
            <Field label={t('subjectLabel')}><Input value={notifyMsg.subject} onChange={e => setNotifyMsg({ ...notifyMsg, subject: e.target.value })} /></Field>
            <Field label={t('contentLabel')}>
              <textarea value={notifyMsg.message} onChange={e => setNotifyMsg({ ...notifyMsg, message: e.target.value })}
                className="w-full rounded-md border px-2 py-1.5 text-sm" rows={5} />
            </Field>
            <div className="flex justify-end gap-2">
              <Button variant="outline" size="sm" onClick={() => setNotifyTarget(null)}>{t('cancel')}</Button>
              <Button size="sm" onClick={sendNotify} disabled={busy || !notifyMsg.subject.trim() || !notifyMsg.message.trim()}>
                {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : t('send')}
              </Button>
            </div>
          </div>
        </div>
      )}

      {docsFor && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={() => setDocsFor(null)}>
          <div className="bg-white rounded-xl w-full max-w-lg max-h-[90vh] overflow-y-auto p-5 space-y-3" onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between">
              <h3 className="font-semibold">{t('candidateDocsTitle', { name: docsFor.name })}</h3>
              <button onClick={() => setDocsFor(null)}><X className="h-5 w-5 text-gray-400" /></button>
            </div>

            <label className="flex items-center gap-2 text-sm bg-emerald-50 border border-emerald-100 rounded-lg px-3 py-2 cursor-pointer">
              <input type="checkbox" checked={docsFor.docs_submitted_complete} onChange={() => toggleSubmitComplete(docsFor)} />
              <span className="font-medium text-emerald-700">{t('allDocsSubmitted')}</span>
            </label>

            <div className="text-xs text-gray-400 flex gap-3 px-1">
              <span>{t('uploadMeansScan')}</span><span>{t('origCopyMeansReceived')}</span>
            </div>

            <div className="space-y-2">
              {HR_DOC_CATALOG.map(spec => {
                const uploaded = docs.filter(d => d.doc_type === spec.type)
                const chk = checkOf(spec.type)
                return (
                  <div key={spec.type} className="border rounded-lg px-3 py-2 text-sm space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <span className="font-medium">{spec.label}</span>
                        <span className={`text-[11px] ml-1.5 ${spec.needOriginal ? 'text-amber-600' : 'text-gray-400'}`}>{t('paperCopyLabel')}{spec.copy}</span>
                      </div>
                      {uploaded.length > 0
                        ? <span className="text-[11px] text-emerald-600 whitespace-nowrap flex items-center gap-0.5"><Check className="h-3 w-3" />{t('uploadedCount', { n: uploaded.length })}</span>
                        : <span className="text-[11px] text-gray-300 whitespace-nowrap">{t('notUploaded')}</span>}
                    </div>
                    {uploaded.map(d => (
                      <a key={d.id} href={d.url} target="_blank" rel="noreferrer" className="block text-xs text-primary hover:underline truncate">📎 {d.file_name}</a>
                    ))}
                    <div className="flex items-center gap-3 pt-0.5">
                      {spec.needOriginal && (
                        <label className="flex items-center gap-1 text-xs cursor-pointer">
                          <input type="checkbox" checked={chk.original_received} onChange={e => setCheck(spec.type, { original_received: e.target.checked })} />{t('originalSubmitted')}
                        </label>
                      )}
                      <label className="flex items-center gap-1 text-xs cursor-pointer">
                        <input type="checkbox" checked={chk.copy_received} onChange={e => setCheck(spec.type, { copy_received: e.target.checked })} />{t('photocopySubmitted')}
                      </label>
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        </div>
      )}

      {editing && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={() => setEditing(null)}>
          <div className="bg-white rounded-xl w-full max-w-md max-h-[90vh] overflow-y-auto p-5 space-y-3" onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between">
              <h3 className="font-semibold">{editing.id ? t('editCandidate') : t('addCandidate')}</h3>
              <button onClick={() => setEditing(null)}><X className="h-5 w-5 text-gray-400" /></button>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <Field label={t('nameLabel')}><Input value={editing.name ?? ''} onChange={e => setEditing({ ...editing, name: e.target.value })} /></Field>
              <Field label={t('applyingPositionLabel')}><Input value={editing.position ?? ''} onChange={e => setEditing({ ...editing, position: e.target.value })} /></Field>
              <Field label={t('phoneLabel')}><Input value={editing.phone ?? ''} onChange={e => setEditing({ ...editing, phone: e.target.value })} /></Field>
              <Field label="Email"><Input value={editing.email ?? ''} onChange={e => setEditing({ ...editing, email: e.target.value })} /></Field>
              <Field label={t('storeLabel')}><Input value={editing.store ?? ''} onChange={e => setEditing({ ...editing, store: e.target.value })} /></Field>
              <Field label={t('hireCategoryLabel')}>
                <select value={editing.staff_category ?? ''} onChange={e => setEditing({ ...editing, staff_category: e.target.value })}
                  className="w-full h-9 rounded-md border px-2 text-sm">
                  <option value="">{t('undetermined')}</option>
                  <option value="fulltime">{t('staffFulltime')}</option>
                  <option value="hourly">{t('staffHourly')}</option>
                </select>
              </Field>
              <Field label={t('idNumberLabel')}><Input value={editing.id_number ?? ''} onChange={e => setEditing({ ...editing, id_number: e.target.value })} autoComplete="off" name="hr-no-autofill" data-form-type="other" /></Field>
              <Field label={t('birthdayLabel')}><Input type="date" value={editing.birthday ?? ''} onChange={e => setEditing({ ...editing, birthday: e.target.value })} /></Field>
              <Field label={t('interviewTimeLabel')}><Input type="datetime-local" value={editing.interview_at ?? ''} onChange={e => setEditing({ ...editing, interview_at: e.target.value })} /></Field>
              <Field label={t('sourceLabel')}><Input value={editing.source ?? ''} onChange={e => setEditing({ ...editing, source: e.target.value })} /></Field>
            </div>
            <Field label={t('addressLabel')}><Input value={editing.address ?? ''} onChange={e => setEditing({ ...editing, address: e.target.value })} /></Field>
            <Field label={t('notesLabel')}>
              <textarea value={editing.notes ?? ''} onChange={e => setEditing({ ...editing, notes: e.target.value })}
                className="w-full rounded-md border px-2 py-1.5 text-sm" rows={2} />
            </Field>
            <div className="flex items-center justify-between pt-1">
              {editing.id ? (
                <Button
                  variant="outline"
                  size="sm"
                  className="text-red-600 border-red-200 hover:bg-red-50 hover:text-red-700 gap-1.5"
                  onClick={() => {
                    remove(editing as Candidate)
                    setEditing(null)
                  }}
                >
                  <Trash2 className="h-3.5 w-3.5" />{t('deleteCandidate')}
                </Button>
              ) : <div />}
              <div className="flex gap-2">
                <Button variant="outline" size="sm" onClick={() => setEditing(null)}>{t('cancel')}</Button>
                <Button size="sm" onClick={save} disabled={busy || !editing.name?.trim()}>
                  {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : t('save')}
                </Button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

// ─── 保險彙整 ────────────────────────────────────────────────
interface InsRow {
  id: string; name: string; staff_category: string; store: string
  monthly: number; need: boolean; insurance_required: boolean; insurance_status: string
}

function InsuranceTab({ onRefresh }: { onRefresh: () => void }) {
  const t = useTranslations('HrPage')
  const locale = useLocale()
  const staffLabel = getStaffLabel(t)
  const insStatusLabel = getInsStatusLabel(t)
  const now = new Date()
  const [year, setYear] = useState(now.getFullYear())
  const [month, setMonth] = useState(now.getMonth() + 1)
  const [rows, setRows] = useState<InsRow[]>([])
  const [threshold, setThreshold] = useState(5000000)
  const [mode, setMode] = useState('threshold')
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [showImport, setShowImport] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    const res = await fetch(`/api/hr/insurance?year=${year}&month=${month}`)
    if (res.ok) {
      const d = await res.json()
      setRows(d.rows ?? []); setThreshold(d.threshold ?? 5000000); setMode(d.mode ?? 'threshold')
    }
    setLoading(false)
  }, [year, month])
  useEffect(() => { load() }, [load])

  const aggregate = async () => {
    setBusy(true)
    const res = await fetch('/api/hr/insurance', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ year, month }),
    })
    setBusy(false)
    if (res.ok) {
      const d = await res.json()
      alert(d.newly_count > 0 ? t('insNewlyRequired', { n: d.newly_count, names: d.newly.join('、') }) : t('insNoNewlyRequired'))
      load(); onRefresh()
    }
  }

  const setStatus = async (r: InsRow, status: string) => {
    await fetch('/api/hr/employees', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: r.id, insurance_status: status, insurance_required: status !== 'none' }),
    })
    load(); onRefresh()
  }

  const exportList = async (mode = 'd02lt') => {
    setExporting(true)
    try {
      const res = await fetch(`/api/hr/insurance-export?mode=${mode}`)
      if (!res.ok) { alert(t('exportFailed')); return }
      const blob = await res.blob()
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = mode === 'tk1ts' ? `Mau_TK1_TS_${year}${String(month).padStart(2, '0')}.xlsx` : `Mau_D02_LT_${year}${String(month).padStart(2, '0')}.xlsx`
      a.click()
      URL.revokeObjectURL(url)
    } finally { setExporting(false) }
  }

  const needCount = rows.filter(r => r.need).length
  const gapCount = rows.filter(r => r.need && r.insurance_status !== 'enrolled').length

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <div>
          <h3 className="font-semibold">{t('insTitle')}</h3>
          <p className="text-sm text-gray-500">
            {t('insDesc')}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <select value={year} onChange={e => setYear(Number(e.target.value))} className="h-9 rounded-md border px-2 text-sm">
            {[now.getFullYear(), now.getFullYear() - 1].map(y => <option key={y} value={y}>{t('yearUnit', { y })}</option>)}
          </select>
          <select value={month} onChange={e => setMonth(Number(e.target.value))} className="h-9 rounded-md border px-2 text-sm">
            {Array.from({ length: 12 }, (_, i) => i + 1).map(m => <option key={m} value={m}>{t('monthUnit', { m })}</option>)}
          </select>
        </div>
      </div>

      <div className="flex items-center gap-2 flex-wrap">
        <Button size="sm" className="gap-1.5 bg-indigo-600 hover:bg-indigo-700 text-white" onClick={aggregate} disabled={busy}>
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Shield className="h-4 w-4" />}{t('insRecheck')}
        </Button>
        <Button size="sm" variant="outline" className="gap-1.5" onClick={() => setShowImport(true)}>
          <FileSpreadsheet className="h-4 w-4 text-emerald-600" />{t('insBatchImport')}
        </Button>
        <Button size="sm" variant="outline" className="gap-1.5 border-emerald-300 text-emerald-700 bg-emerald-50/50 hover:bg-emerald-100" onClick={() => exportList('d02lt')} disabled={exporting}>
          {exporting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}{t('insExportD02lt')}
        </Button>
        <Button size="sm" variant="outline" className="gap-1.5 border-blue-300 text-blue-700 bg-blue-50/50 hover:bg-blue-100" onClick={() => exportList('tk1ts')} disabled={exporting}>
          {exporting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}{t('insExportTk1ts')}
        </Button>
        <span className="text-sm text-gray-500 ml-1">{t('insNeedLabel')} <b>{needCount}</b> {t('personUnit')}，{t('insPendingLabel')} <b className="text-amber-600">{gapCount}</b> {t('personUnit')}</span>
      </div>

      {showImport && (
        <ExcelImportModal
          title="批次匯入 / 更新勞健保資料"
          description="支援 .xlsx, .xls 與 .csv 檔案。可比對員工姓名、身分證號或考勤工號更新投保狀態、證號與投保薪資。"
          columns={INSURANCE_IMPORT_COLUMNS}
          columnsNs="HrImport.insurance"
          templateFilename="員工投保資料範本"
          sheetName="投保名單"
          onClose={() => setShowImport(false)}
          onSuccess={() => { load(); onRefresh() }}
          onSubmit={async rows => {
            const res = await fetch('/api/hr/insurance/bulk', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ rows }),
            })
            return await res.json()
          }}
        />
      )}

      {loading ? (
        <div className="flex justify-center py-10"><Loader2 className="h-6 w-6 animate-spin text-gray-400" /></div>
      ) : rows.length === 0 ? (
        <div className="text-center py-10 text-gray-400 text-sm">{t('insNoActiveEmployees')}</div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-gray-500 border-b">
                <th className="py-2 pr-2">{t('colName')}</th><th className="pr-2">{t('colCategory')}</th><th className="pr-2">{t('colStore')}</th>
                <th className="pr-2 text-right">{t('insColMonthlyPay')}</th><th className="pr-2 text-center">{t('insColJudgment')}</th>
                <th className="pr-2 text-center">{t('insColStatus')}</th><th></th>
              </tr>
            </thead>
            <tbody>
              {rows.map(r => (
                <tr key={r.id} className="border-b last:border-0">
                  <td className="py-2 pr-2 font-medium">{r.name}</td>
                  <td className="pr-2">{staffLabel[r.staff_category] ?? r.staff_category}</td>
                  <td className="pr-2 text-gray-500">{r.store || '—'}</td>
                  <td className="pr-2 text-right tabular-nums">{fmt(r.monthly, locale)}</td>
                  <td className="pr-2 text-center">
                    {r.need ? <Badge variant="outline" className="text-[10px] text-amber-600 border-amber-300">{t('insNeedBadge')}</Badge>
                      : <span className="text-gray-300 text-xs">—</span>}
                  </td>
                  <td className="pr-2 text-center">
                    <select value={r.insurance_status || 'none'} onChange={e => setStatus(r, e.target.value)}
                      className="h-8 rounded-md border px-1.5 text-xs">
                      {INS_STATUSES.map(s => <option key={s} value={s}>{insStatusLabel[s]}</option>)}
                    </select>
                  </td>
                  <td className="text-right">
                    {r.need && r.insurance_status !== 'enrolled' && (
                      <button onClick={() => setStatus(r, 'enrolled')} className="text-xs px-2 py-1 rounded bg-emerald-100 text-emerald-700 hover:bg-emerald-200">{t('insMarkEnrolled')}</button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

export default function HRPage() {
  const t = useTranslations('HrPage')
  const [tab, setTab] = useState<Tab>('recruitment')
  const [employees, setEmployees] = useState<Employee[]>([])
  const [portalBase, setPortalBase] = useState<string | null>(null)
  const [empLoading, setEmpLoading] = useState(true)
  const [isAdmin, setIsAdmin] = useState<boolean | null>(null)
  const [settings, setSettings] = useState<InsSettings>(DEFAULT_INS_SETTINGS)
  // 人事子權限：null＝全部可用；否則為可用的子權限（recruit / staff / payroll / union）
  const [hrAreas, setHrAreas] = useState<string[] | null>(null)
  useEffect(() => {
    fetch('/api/org/access').then(r => r.ok ? r.json() : null).then(d => {
      if (!d || d.canManage || d.isAdmin) return
      const units: string[] = d.units ?? []
      if (units.includes('hr')) return
      setHrAreas(units.filter(u => u.startsWith('hr:')).map(u => u.slice(3)))
    }).catch(() => {})
  }, [])

  const loadSettings = useCallback(async () => {
    const res = await fetch('/api/hr/settings')
    if (!res.ok) return
    const d = await res.json()
    if (d.settings) setSettings({
      insurance_mode: d.settings.insurance_mode ?? 'threshold',
      insurance_threshold: Number(d.settings.insurance_threshold) || 0,
      insurance_currency: d.settings.insurance_currency ?? 'VND',
      timezone: d.settings.timezone ?? 'Asia/Ho_Chi_Minh',
    })
  }, [])
  useEffect(() => { loadSettings() }, [loadSettings])

  const loadEmployees = useCallback(async () => {
    setEmpLoading(true)
    const res = await fetch('/api/hr/employees')
    if (res.status === 403) { setIsAdmin(false); setEmpLoading(false); return }
    setIsAdmin(true)
    const d = await res.json()
    setEmployees(d.employees ?? [])
    setPortalBase(d.portal_base ?? null)
    setEmpLoading(false)
  }, [])

  useEffect(() => { loadEmployees() }, [loadEmployees])

  const ALL_TABS: { id: Tab; label: string; icon: ReactNode }[] = [
    { id: 'recruitment', label: t('tabRecruitment'), icon: <UserPlus className="h-4 w-4" /> },
    { id: 'attendance',  label: t('tabAttendance'), icon: <Clock className="h-4 w-4" /> },
    { id: 'workTasks',   label: t('tabWorkTasks'), icon: <ListChecks className="h-4 w-4" /> },
    { id: 'payroll',     label: t('tabPayroll'), icon: <DollarSign className="h-4 w-4" /> },
    { id: 'evaluation',  label: t('tabEvaluation'), icon: <ClipboardCheck className="h-4 w-4" /> },
    { id: 'contracts',   label: t('tabContracts'), icon: <FileText className="h-4 w-4" /> },
    { id: 'insurance',   label: t('tabInsurance'), icon: <Shield className="h-4 w-4" /> },
    { id: 'union',       label: t('tabUnion'), icon: <HeartHandshake className="h-4 w-4 text-red-600" /> },
    { id: 'employees',   label: t('tabEmployees'), icon: <Users className="h-4 w-4" /> },
    { id: 'leave',       label: t('tabLeave'), icon: <Calendar className="h-4 w-4" /> },
  ]
  const TAB_AREA: Record<Tab, string> = {
    recruitment: 'recruit', attendance: 'staff', workTasks: 'staff', evaluation: 'staff', contracts: 'staff', employees: 'staff', leave: 'staff',
    payroll: 'payroll', insurance: 'payroll', union: 'union',
  }
  const TABS = hrAreas ? ALL_TABS.filter(tb => hrAreas.includes(TAB_AREA[tb.id])) : ALL_TABS
  const canStaff = !hrAreas || hrAreas.includes('staff')
  // 目前分頁沒有權限時，切到第一個可用的分頁
  const activeTab: Tab = TABS.some(tb => tb.id === tab) ? tab : (TABS[0]?.id ?? tab)

  if (isAdmin === false) {
    return (
      <div className="flex h-full items-center justify-center p-8">
        <div className="text-center space-y-2">
          <AlertCircle className="h-12 w-12 mx-auto text-amber-400" />
          <p className="font-semibold">{t('forbiddenTitle')}</p>
          <p className="text-sm text-gray-400">{t('forbiddenDesc')}</p>
        </div>
      </div>
    )
  }

  return (
    <div className="max-w-5xl mx-auto px-6 py-6 space-y-5">
      {/* Header */}
      <div className="flex items-center gap-3">
        <div className="w-10 h-10 rounded-xl bg-primary/10 flex items-center justify-center">
          <Building2 className="h-5 w-5 text-primary" />
        </div>
        <div>
          <h1 className="text-2xl font-bold">{t('pageTitle')}</h1>
        </div>
        <div className="ml-auto flex items-center gap-2">
          <span className="text-sm text-gray-400 mr-1">
            {t('activeEmployeesPrefix')} <span className="font-semibold text-gray-700">{employees.filter(e => e.status === 'active').length}</span> {t('activeEmployeesSuffix')}
          </span>
          <label className="flex items-center gap-1 text-sm text-gray-500" title={t('currencyHint')}>
            {t('currencyLabel')}
            <select value={settings.insurance_currency || 'VND'} disabled={!canStaff}
              onChange={async e => {
                const c = e.target.value
                const r = await fetch('/api/hr/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ insurance_currency: c }) })
                if (r.ok) setSettings(prev => ({ ...prev, insurance_currency: c }))
              }}
              className="h-8 rounded-md border bg-white px-1.5 text-sm text-gray-700">
              {[...new Set([...CURRENCIES, settings.insurance_currency || 'VND'])].map(c => <option key={c} value={c}>{c}</option>)}
            </select>
          </label>
          <label className="flex items-center gap-1 text-sm text-gray-500" title={t('timezoneHint')}>
            {t('timezoneLabel')}
            <select value={settings.timezone || 'Asia/Ho_Chi_Minh'} disabled={!canStaff}
              onChange={async e => {
                const z = e.target.value
                const r = await fetch('/api/hr/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ timezone: z }) })
                if (r.ok) setSettings(prev => ({ ...prev, timezone: z }))
              }}
              className="h-8 rounded-md border bg-white px-1.5 text-sm text-gray-700">
              {[...new Set([...TIMEZONES, settings.timezone || 'Asia/Ho_Chi_Minh'])].map(z => <option key={z} value={z}>{z.replace('Asia/', '')}</option>)}
            </select>
          </label>
          {canStaff && (
            <Link href="/personnel">
              <Button variant="outline" size="sm" className="gap-1.5">
                <Users className="h-4 w-4" />{t('personnelDataLink')}
              </Button>
            </Link>
          )}
          <a href="/api/docs/hr-manual" target="_blank" rel="noreferrer"><Button variant="outline" size="sm" className="gap-1.5"><BookOpen className="h-4 w-4" />{t('manualDoc')}</Button></a>
          <a href="/api/docs/hr-manual?download=1" title={t('manualDownload')}><Button variant="outline" size="sm" className="px-2"><Download className="h-4 w-4" /></Button></a>
        </div>
      </div>

      {/* Tabs */}
      <div className="flex gap-1 p-1 bg-gray-100 rounded-xl w-fit flex-wrap">
        {TABS.map(tb => (
          <button key={tb.id} onClick={() => setTab(tb.id)}
            className="flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-sm font-medium transition-all"
            style={activeTab === tb.id ? { background: 'white', color: 'var(--primary)', boxShadow: '0 1px 3px rgba(0,0,0,0.1)' } : { color: '#6b7280' }}>
            {tb.icon}{tb.label}
          </button>
        ))}
      </div>

      {/* Tab Content */}
      <CurrencyCtx.Provider value={settings.insurance_currency || 'VND'}>
      <Card className="p-5">
        {activeTab === 'recruitment' && <RecruitmentTab onHired={loadEmployees} />}
        {activeTab === 'attendance' && <AttendanceTab portalBase={portalBase} />}
        {activeTab === 'workTasks' && <WorkTasksAdmin />}
        {activeTab === 'payroll'   && <PayrollTab employees={employees} loading={empLoading} onRefresh={loadEmployees} />}
        {activeTab === 'evaluation' && <EvaluationTab employees={employees} loading={empLoading} canEditTiers />}
        {activeTab === 'contracts' && <ContractsTab employees={employees} />}
        {activeTab === 'insurance' && <InsuranceTab onRefresh={loadEmployees} />}
        {activeTab === 'union'     && <UnionTab />}
        {activeTab === 'employees' && <EmployeesTab employees={employees} loading={empLoading} onRefresh={loadEmployees} settings={settings} onSettingsChange={setSettings} portalBase={portalBase} />}
        {activeTab === 'leave'     && <LeaveTab employees={employees} loading={empLoading} />}
      </Card>
      </CurrencyCtx.Provider>
    </div>
  )
}
