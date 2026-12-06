#!/usr/bin/env node
// AI-GATE Agent Bot Runner：放在公司自己的電腦上，向 AI-GATE 領取員工送出的任務，
// 用這台電腦已登入的 claude（Claude Code）／gemini（Gemini CLI）執行，結果回報給網頁。
// 走的是這台電腦登入帳號的月租額度，不需要 API Key。沒有外部相依套件（Node 18+ 內建 fetch）。
//
// 配對（在網頁 /bots 由公司負責人／管理員產生配對碼）：
//   node worker/agent-bot-runner.mjs --pair ABCD-EFGH --server https://www.im-tourist.com [--name 辦公室Mac]
// 執行：
//   node worker/agent-bot-runner.mjs
//
// 任務內容只透過 stdin 交給 CLI，不組進指令列；CLI 在空的暫存資料夾執行，不碰這台電腦的其他檔案；
// 不加 --dangerously-skip-permissions，需要工具授權的動作在非互動模式下不會執行。
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs'
import { homedir, hostname, tmpdir } from 'node:os'
import { join } from 'node:path'

const CONFIG_PATH = join(homedir(), '.ai-gate-bot.json')
const IDLE_MS = 5_000
const TASK_TIMEOUT_MS = 20 * 60_000
const IS_WIN = process.platform === 'win32'

const ENGINES = {
  claude: { cmd: 'claude', args: ['-p', '--output-format', 'text'] },
  gemini: { cmd: 'gemini', args: [] },
}

function arg(name) {
  const i = process.argv.indexOf(`--${name}`)
  return i > -1 ? process.argv[i + 1] : undefined
}

function log(...a) { console.log(new Date().toLocaleString(), ...a) }

/** 執行 CLI；prompt 走 stdin。Windows 的 claude/gemini 是 .cmd，需要 shell，但參數都是固定字串 */
function run(cmd, args, input, timeoutMs, cwd) {
  return new Promise(resolve => {
    let out = '', err = ''
    const child = spawn(cmd, args, { cwd, shell: IS_WIN, windowsHide: true })
    const timer = setTimeout(() => { child.kill(); err += '\n執行逾時' }, timeoutMs)
    child.stdout.on('data', d => { out += d })
    child.stderr.on('data', d => { err += d })
    child.on('error', e => { clearTimeout(timer); resolve({ code: -1, out, err: String(e) }) })
    child.on('close', code => { clearTimeout(timer); resolve({ code, out, err }) })
    child.stdin.on('error', () => {})
    if (input != null) child.stdin.end(input)
    else child.stdin.end()
  })
}

async function detectEngines() {
  const found = []
  for (const [name, e] of Object.entries(ENGINES)) {
    const r = await run(e.cmd, ['--version'], null, 30_000)
    if (r.code === 0) found.push(name)
  }
  return found
}

async function api(server, path, token, body) {
  const res = await fetch(`${server}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body ?? {}),
  })
  const j = await res.json().catch(() => ({}))
  if (!res.ok) throw Object.assign(new Error(j.error ?? `HTTP ${res.status}`), { status: res.status })
  return j
}

async function pair(code, server) {
  const engines = await detectEngines()
  if (!engines.length) {
    console.error('找不到已安裝的 claude 或 gemini 指令，請先安裝並登入（claude 執行一次後 /login；gemini 執行一次選 Google 登入）。')
    process.exit(1)
  }
  const name = arg('name') || hostname()
  const j = await api(server, '/api/bots/runner/pair', null, { code, name, engines })
  writeFileSync(CONFIG_PATH, JSON.stringify({ server, token: j.token }, null, 2))
  try { chmodSync(CONFIG_PATH, 0o600) } catch {}
  log(`配對完成：${j.runner.name}（${engines.join('、')}），設定存於 ${CONFIG_PATH}`)
}

async function execute(task) {
  const e = ENGINES[task.engine]
  if (!e) return { ok: false, error: `不支援的引擎 ${task.engine}` }
  const cwd = mkdtempSync(join(tmpdir(), 'ai-gate-bot-'))
  try {
    const r = await run(e.cmd, e.args, task.prompt, TASK_TIMEOUT_MS, cwd)
    if (r.code === 0 && r.out.trim()) return { ok: true, result: r.out.trim() }
    return { ok: false, error: (r.err || r.out || `結束代碼 ${r.code}`).trim().slice(-2000) }
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

async function loop() {
  let cfg
  try { cfg = JSON.parse(readFileSync(CONFIG_PATH, 'utf8')) } catch {
    console.error(`尚未配對。請先執行：node worker/agent-bot-runner.mjs --pair <配對碼> --server <網址>`)
    process.exit(1)
  }
  let engines = await detectEngines()
  log(`Runner 啟動，可用引擎：${engines.join('、') || '無'}，伺服器 ${cfg.server}`)
  let lastDetect = Date.now()
  for (;;) {
    try {
      if (Date.now() - lastDetect > 10 * 60_000) { engines = await detectEngines(); lastDetect = Date.now() }
      const { task } = await api(cfg.server, '/api/bots/runner/claim', cfg.token, { engines })
      if (!task) { await new Promise(r => setTimeout(r, IDLE_MS)); continue }
      log(`執行任務 ${task.id}（${task.engine}）`)
      const result = await execute(task)
      await api(cfg.server, `/api/bots/runner/tasks/${task.id}`, cfg.token, result)
      log(`任務 ${task.id} ${result.ok ? '完成' : '失敗：' + result.error.slice(0, 200)}`)
    } catch (e) {
      if (e.status === 401 || e.status === 403) { console.error(`停止：${e.message}`); process.exit(1) }
      log('連線錯誤，30 秒後重試：', e.message)
      await new Promise(r => setTimeout(r, 30_000))
    }
  }
}

const pairCode = arg('pair')
if (pairCode) {
  const server = (arg('server') || '').replace(/\/+$/, '')
  if (!server) { console.error('請加上 --server <AI-GATE 網址>'); process.exit(1) }
  await pair(pairCode, server)
} else {
  await loop()
}
