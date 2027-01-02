// 產生 Agent 可用的平台功能目錄（src/lib/agents/platform-catalog.json）。
// 掃描 src/app/api/**/route.ts：路徑、HTTP 方法、檔頭／函式上方註解、body 與 query 欄位。
// build 前自動執行（package.json prebuild），新增功能後 Agent 就能查到。
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

const ROOT = join(process.cwd(), 'src/app/api')
const OUT = join(process.cwd(), 'src/lib/agents/platform-catalog.json')

// Agent 不可呼叫：登入／後台／排程／外部連接器／員工入口 PIN 登入／金流／webhook／Agent 自身
const DENY = [
  '/api/admin', '/api/auth', '/api/cron', '/api/connector', '/api/worker', '/api/phone-relay',
  '/api/test-keys', '/api/cli-proxy', '/api/agent', '/api/billing', '/api/e/', '/api/v/', '/api/public',
  '/api/join', '/api/mobile', '/api/locale', '/api/health', '/api/logs', '/api/integrations', '/api/me/punch',
]
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) walk(p, out)
    else if (name === 'route.ts') out.push(p)
  }
  return out
}

function cleanComment(text) {
  return text
    .split('\n')
    .map(l => l.replace(/^\s*(\/\/+|\/\*+|\*\/|\*)\s?/, '').replace(/\*\/\s*$/, '').trim())
    .filter(Boolean)
    .join(' ')
}

function headComment(src) {
  const m = src.match(/^\s*((?:\/\/[^\n]*\n|\/\*[\s\S]*?\*\/\s*\n)+)/)
  return m ? cleanComment(m[1]) : ''
}

function methodComment(src, method) {
  const re = new RegExp(`((?:\\/\\/[^\\n]*\\n|\\/\\*[\\s\\S]*?\\*\\/\\s*\\n)+)\\s*export\\s+(?:async\\s+)?(?:function\\s+${method}\\b|const\\s+${method}\\b)`)
  const m = src.match(re)
  return m ? cleanComment(m[1]).slice(-200) : ''
}

const uniq = a => [...new Set(a)]
const entries = []
for (const file of walk(ROOT)) {
  const rel = relative(ROOT, file).split(sep).slice(0, -1).join('/')
  const path = ('/api/' + rel).replace(/\/$/, '').replace(/\[\.\.\.(\w+)\]/g, '{$1...}').replace(/\[(\w+)\]/g, '{$1}')
  if (DENY.some(d => (path + '/').startsWith(d.endsWith('/') ? d : d + '/'))) continue
  if (/webhook|callback|oauth/i.test(path)) continue
  const src = readFileSync(file, 'utf8')
  const methods = METHODS.filter(m => new RegExp(`export\\s+(?:async\\s+)?(?:function\\s+${m}\\b|const\\s+${m}\\b|\\{[^}]*\\b${m}\\b[^}]*\\})`).test(src))
  if (!methods.length) continue
  const body = []
  for (const m of src.matchAll(/const\s*\{([^}]{1,600})\}\s*=\s*(?:\(?await\s+(?:req|request)\.json\(\)|body|payload|json)/g)) {
    for (const part of m[1].split(',')) {
      const k = part.trim().split(/[:=\s]/)[0].replace(/^\.\.\./, '')
      if (/^\w+$/.test(k)) body.push(k)
    }
  }
  for (const m of src.matchAll(/\b(?:body|payload|json)\??\.(\w+)/g)) body.push(m[1])
  const query = [...src.matchAll(/searchParams\.get\(\s*['"]([\w-]+)['"]/g)].map(m => m[1])
  const desc = [headComment(src), ...methods.map(m => {
    const c = methodComment(src, m)
    return c ? `${m}: ${c}` : ''
  })].filter(Boolean).join(' | ').slice(0, 400)
  entries.push({
    p: path,
    m: methods,
    ...(desc ? { d: desc } : {}),
    ...(query.length ? { q: uniq(query).slice(0, 20) } : {}),
    ...(body.length ? { b: uniq(body).filter(k => !['json', 'then', 'catch'].includes(k)).slice(0, 30) } : {}),
  })
}
entries.sort((a, b) => a.p.localeCompare(b.p))
writeFileSync(OUT, JSON.stringify(entries) + '\n')
console.log(`[agent-api-catalog] ${entries.length} routes → ${relative(process.cwd(), OUT)}`)
