/**
 * Host half of the automation dashboard bundle.
 *
 * The page reads official tasks through the mounted `schedule` Remote. This
 * half adds owner-only page routes for target-Session metrics, CLI task CRUD,
 * run history, the in-Host CLI scheduler, and read-only current-user crontab
 * schedules. Nothing in the official schedule service or task definitions is
 * written.
 */
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { RRule } from '@deepseek-ai/dsh-util-time'

export const name = 'automation-dashboard'
export const inject = ['tools']

/** Same-origin endpoint used by the dashboard client. */
export const METRICS_PATH = '/api/automation-dashboard/metrics'
export const CLI_PATH = '/api/automation-dashboard/cli'
export const CRONTAB_PATH = '/api/automation-dashboard/crontab'

const MAX_BODY_BYTES = 512 * 1024
const MAX_DELIVERIES = 300
const MAX_SESSIONS = 32
const SESSION_CACHE_MS = 15000
const SESSION_CACHE_MAX = 64
const STATE_FILE = join(
  process.env.DSH_PROFILE_DIR || join(homedir(), '.dsh', 'profiles', process.env.DSH_PROFILE || 'web'),
  'automation-dashboard',
  'state.json',
)
const MAX_RUNS = 80
const MAX_RUN_OUTPUT = 16 * 1024
const MAX_PROMPT_OUTPUT = 8 * 1024
const MAX_TIMEOUT_MS = 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000
const TTL_DAYS = [1, 7, 30, 60, 90, 180]
const CRON_FIELDS = [
  { min: 0, max: 59 },
  { min: 0, max: 23 },
  { min: 1, max: 31 },
  { min: 1, max: 12, names: ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'] },
  { min: 0, max: 7, names: ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'] },
]

/** Sum token counters reported by an assistant/message event. */
function addUsage(target, usage) {
  if (usage === null || typeof usage !== 'object') return
  const fields = [
    ['inputTokens', 'input'],
    ['outputTokens', 'output'],
    ['totalTokens', 'total'],
    ['cacheReadTokens', 'cacheRead'],
    ['cacheWriteTokens', 'cacheWrite'],
    ['reasoningTokens', 'reasoning'],
  ]
  let reported = false
  for (const [source, key] of fields) {
    if (typeof usage[source] === 'number' && Number.isFinite(usage[source])) {
      target[key] += usage[source]
      reported = true
    }
  }
  if (reported) target.reported = true
}

function cronValue(raw, spec) {
  if (spec.names !== undefined) {
    const index = spec.names.indexOf(raw.toUpperCase())
    if (index !== -1) return spec.min + index
  }
  if (!/^\d+$/.test(raw)) throw new Error('invalid cron value: ' + raw)
  const value = Number(raw)
  if (value < spec.min || value > spec.max) throw new Error('cron value out of range: ' + raw)
  return value
}

function parseCronField(part, spec) {
  const values = new Set()
  for (const item of part.split(',')) {
    if (item === '') throw new Error('empty cron field')
    const pieces = item.split('/')
    if (pieces.length > 2) throw new Error('invalid cron step: ' + item)
    const step = pieces.length === 2 ? Number(pieces[1]) : 1
    if (!Number.isInteger(step) || step <= 0) throw new Error('invalid cron step: ' + item)
    let start
    let end
    if (pieces[0] === '*') {
      start = spec.min
      end = spec.max
    } else if (pieces[0].includes('-')) {
      const range = pieces[0].split('-')
      if (range.length !== 2) throw new Error('invalid cron range: ' + item)
      start = cronValue(range[0], spec)
      end = cronValue(range[1], spec)
      if (end < start) throw new Error('invalid cron range: ' + item)
    } else {
      start = cronValue(pieces[0], spec)
      end = pieces.length === 2 ? spec.max : start
      if (pieces.length === 2 && pieces[0] !== '*') end = spec.max
    }
    for (let value = start; value <= end; value += step) {
      values.add(spec.max === 7 && value === 7 ? 0 : value)
    }
  }
  return { values, any: part === '*' }
}

function parseCron(expression) {
  const parts = String(expression || '').trim().split(/\s+/)
  if (parts.length !== 5) throw new Error('cron must contain five fields')
  return {
    expression: parts.join(' '),
    fields: parts.map((part, index) => parseCronField(part, CRON_FIELDS[index])),
  }
}

function cronMatches(parsed, date) {
  const [minute, hour, dom, month, dow] = parsed.fields
  if (!minute.values.has(date.getMinutes())) return false
  if (!hour.values.has(date.getHours())) return false
  if (!month.values.has(date.getMonth() + 1)) return false
  const domMatch = dom.values.has(date.getDate())
  const dowMatch = dow.values.has(date.getDay())
  if (dom.any && dow.any) return true
  if (dom.any) return dowMatch
  if (dow.any) return domMatch
  return domMatch || dowMatch
}

export function nextCronOccurrence(expression, fromMs) {
  const parsed = parseCron(expression)
  const date = new Date(fromMs)
  date.setSeconds(0, 0)
  date.setMinutes(date.getMinutes() + 1)
  const limit = 366 * 24 * 60
  for (let index = 0; index < limit; index += 1) {
    if (cronMatches(parsed, date)) return date.getTime()
    date.setMinutes(date.getMinutes() + 1)
  }
  return null
}

const CRON_SPECIALS = {
  '@hourly': '0 * * * *',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@weekly': '0 0 * * 0',
  '@monthly': '0 0 1 * *',
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
}

function crontabId(schedule, command) {
  return createHash('sha1').update(schedule + '\u0000' + command).digest('hex').slice(0, 16)
}

export function parseCrontab(text) {
  const jobs = []
  const now = Date.now()
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) continue
    if (/^[A-Za-z_][A-Za-z0-9_]*\s*=/.test(line)) continue
    let schedule
    let command
    if (line.startsWith('@')) {
      const match = line.match(/^(@\S+)\s+(.+)$/)
      if (match === null) continue
      schedule = CRON_SPECIALS[match[1].toLowerCase()] || null
      command = match[2]
      if (match[1].toLowerCase() === '@reboot') {
        schedule = null
        command = match[2]
      }
    } else {
      const parts = line.split(/\s+/)
      if (parts.length < 6) continue
      schedule = parts.slice(0, 5).join(' ')
      command = parts.slice(5).join(' ')
    }
    let nextAt = null
    if (schedule !== null) {
      try { nextAt = nextCronOccurrence(schedule, now) } catch { nextAt = null }
    }
    jobs.push({ id: crontabId(schedule || '@reboot', command), schedule: schedule || '@reboot', command, nextAt })
  }
  return jobs
}

function readUserCrontab() {
  return new Promise((resolve, reject) => {
    const child = spawn('crontab', ['-l'], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('close', code => {
      if (code === 0) resolve(stdout)
      else if (/no crontab/i.test(stderr)) resolve('')
      else reject(new Error(stderr.trim() || 'crontab -l failed'))
    })
  })
}

function blankState() {
  return {
    version: 1,
    crontab: { enabled: false, watched: [] },
    cliTasks: [],
    cliRuns: [],
  }
}

function normalizeState(raw) {
  const state = blankState()
  if (raw === null || typeof raw !== 'object') return { state, migrated: false }
  if (raw.crontab !== null && typeof raw.crontab === 'object') {
    state.crontab.enabled = raw.crontab.enabled === true
    state.crontab.watched = Array.isArray(raw.crontab.watched)
      ? raw.crontab.watched.filter(value => typeof value === 'string')
      : []
  }
  let migrated = false
  state.cliTasks = Array.isArray(raw.cliTasks) ? raw.cliTasks.filter(task => task && typeof task.id === 'string').map(task => {
    if (task.kind !== 'prompt' && task.kind !== 'cli') {
      task.kind = 'cli'
      migrated = true
    }
    const target = task.target !== null && typeof task.target === 'object' ? task.target : {}
    if ((target.kind === 'new_once' || target.kind === 'new_once_ttl') && typeof task.currentSessionId === 'string' && task.currentSessionId !== '') {
      const createdAt = Number(task.currentSessionCreatedAt)
      if (target.kind === 'new_once') {
        task.reusePolicy = { kind: 'permanent' }
      } else {
        const days = TTL_DAYS.includes(Number(target.ttlDays)) ? Number(target.ttlDays) : 7
        task.reusePolicy = {
          kind: 'ttl',
          days,
          expiresAt: Number.isFinite(createdAt) ? createdAt + days * DAY_MS : Date.now() + days * DAY_MS,
        }
      }
      task.target = { kind: 'session', sessionId: task.currentSessionId, workspaceId: target.workspaceId }
      task.currentSessionId = null
      task.currentSessionCreatedAt = null
      migrated = true
    } else if (target.kind === 'session') {
      if (task.reusePolicy && task.reusePolicy.kind === 'permanent') {
        task.reusePolicy = { kind: 'permanent' }
      } else if (task.reusePolicy && task.reusePolicy.kind === 'ttl') {
        const days = TTL_DAYS.includes(Number(task.reusePolicy.days)) ? Number(task.reusePolicy.days) : 7
        const expiresAt = Number(task.reusePolicy.expiresAt)
        task.reusePolicy = { kind: 'ttl', days, expiresAt: Number.isFinite(expiresAt) ? expiresAt : Date.now() + days * DAY_MS }
      } else {
        task.reusePolicy = null
      }
    } else {
      task.reusePolicy = null
    }
    return task
  }) : []
  state.cliRuns = Array.isArray(raw.cliRuns) ? raw.cliRuns.filter(run => run && typeof run.id === 'string') : []
  return { state, migrated }
}

function nextRunForTask(task, fromMs = Date.now()) {
  return nextRunForSchedule(task.schedule, fromMs, task.createdAt)
}

function resetCliTaskSession(task) {
  if (task.target !== null && typeof task.target === 'object' && task.target.kind === 'session' && task.reusePolicy) {
    const workspaceId = task.target.workspaceId
    task.target = task.reusePolicy.kind === 'ttl'
      ? { kind: 'new_once_ttl', ttlDays: task.reusePolicy.days, workspaceId }
      : { kind: 'new_once', sessionId: 'session-' + randomUUID(), workspaceId }
    task.reusePolicy = null
  }
  task.currentSessionId = null
  task.currentSessionCreatedAt = null
}

async function archiveCliSession(ctx, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return null
  const registry = typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : undefined
  if (registry === undefined || registry === null || typeof registry.archiveSession !== 'function') {
    return { status: 'skipped', sessionId, error: 'Session archive is unavailable' }
  }
  try {
    await registry.archiveSession(sessionId)
    return { status: 'archived', sessionId, error: null }
  } catch (error) {
    const message = errorText(error)
    return {
      status: /active/i.test(message) ? 'skipped' : 'failed',
      sessionId,
      error: message,
    }
  }
}

async function resetCliTaskSessionWithArchive(ctx, store, taskId) {
  const before = store.get().cliTasks.find(task => task.id === taskId)
  if (before === undefined) return { found: false, archive: null }
  const oldSessionId = before.archiveOldSession === true
    && before.target !== null && typeof before.target === 'object'
    && before.target.kind === 'session'
    && before.reusePolicy !== null && before.reusePolicy !== undefined
    ? before.target.sessionId
    : null
  await store.mutate(state => {
    const task = state.cliTasks.find(candidate => candidate.id === taskId)
    if (task !== undefined) resetCliTaskSession(task)
  })
  if (oldSessionId === null) return { found: true, archive: null }
  const archive = await archiveCliSession(ctx, oldSessionId)
  if (archive !== null) {
    await store.mutate(state => {
      const task = state.cliTasks.find(candidate => candidate.id === taskId)
      if (task !== undefined) task.lastArchive = { at: Date.now(), ...archive }
    })
  }
  return { found: true, archive }
}

export function createStateStore() {
  let state = blankState()
  let writeChain = Promise.resolve()
  let mutationChain = Promise.resolve()

  async function persist() {
    writeChain = writeChain.then(async () => {
      await mkdir(dirname(STATE_FILE), { recursive: true })
      const temporary = STATE_FILE + '.' + process.pid + '.tmp'
      await writeFile(temporary, JSON.stringify(state, null, 2), 'utf8')
      await rename(temporary, STATE_FILE)
    })
    return writeChain
  }

  async function load() {
    let raw
    try {
      raw = JSON.parse(await readFile(STATE_FILE, 'utf8'))
    } catch (error) {
      if (error && (error.code === 'ENOENT' || error.name === 'SyntaxError')) raw = null
      else throw error
    }
    const normalized = normalizeState(raw)
    state = normalized.state
    let changed = normalized.migrated === true
    const now = Date.now()
    for (const task of state.cliTasks) {
      if (task.running === true) {
        task.running = false
        task.runStartedAt = null
        changed = true
      }
      if (task.paused === true) continue
      if (!Number.isFinite(task.nextRunAt)) {
        const next = task.kind === 'prompt' && task.schedule && task.schedule.kind === 'at'
          ? null
          : nextRunForTask(task, now)
        if (task.nextRunAt !== next) {
          task.nextRunAt = next
          changed = true
        }
      } else if (task.nextRunAt <= now) {
        const missed = task.kind === 'prompt' ? latestMissedOccurrence(task, now) : null
        const next = missed !== null ? missed : nextRunForTask(task, now)
        if (task.nextRunAt !== next) {
          task.nextRunAt = next
          changed = true
        }
      }
    }
    if (changed) await persist()
  }

  function mutate(work) {
    const next = mutationChain.then(async () => {
      const result = await work(state)
      await persist()
      return result
    })
    mutationChain = next.catch(() => {})
    return next
  }

  const ready = load()
  return { ready, get: () => state, mutate, persist }
}

function errorText(error) {
  if (error && typeof error === 'object' && typeof error.message === 'string') return error.message
  return String(error)
}

function truncateText(text, limit) {
  const value = String(text || '')
  return value.length <= limit ? value : value.slice(0, limit) + '\n…[truncated]'
}

function appendLimited(target, chunk, limit) {
  const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
  const remaining = limit - target.text.length
  if (remaining > 0) target.text += text.slice(0, remaining)
  if (text.length > remaining) target.truncated = true
}

function listCliWorkspaces(ctx) {
  const registry = typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : undefined
  if (registry === undefined || registry === null || typeof registry.list !== 'function') return []
  return registry.list().map(workspace => ({
    id: workspace.id,
    title: workspace.title || workspace.path,
    path: workspace.path,
  }))
}

function parseClockTime(value) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(value || '').trim())
  if (match === null) throw new Error('time must be HH:MM')
  const hour = Number(match[1])
  const minute = Number(match[2])
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) throw new Error('time must be HH:MM')
  return { hour, minute, text: String(hour).padStart(2, '0') + ':' + String(minute).padStart(2, '0') }
}

function nextDailyOccurrence(time, fromMs) {
  const clock = parseClockTime(time)
  const date = new Date(fromMs)
  date.setHours(clock.hour, clock.minute, 0, 0)
  if (date.getTime() <= fromMs) date.setDate(date.getDate() + 1)
  return date.getTime()
}

function nextWeeklyOccurrence(time, weekdays, fromMs) {
  const clock = parseClockTime(time)
  const selected = new Set(weekdays)
  const date = new Date(fromMs)
  date.setHours(clock.hour, clock.minute, 0, 0)
  for (let offset = 0; offset < 8; offset += 1) {
    const candidate = new Date(date)
    candidate.setDate(date.getDate() + offset)
    if (selected.has(candidate.getDay()) && candidate.getTime() > fromMs) return candidate.getTime()
  }
  return null
}

function nextEveryOccurrence(seconds, anchor, fromMs) {
  const step = Number(seconds) * 1000
  const start = Number.isFinite(anchor) ? anchor : fromMs
  if (fromMs < start) return start
  return start + (Math.floor((fromMs - start) / step) + 1) * step
}

function nextRunForSchedule(schedule, fromMs, createdAt) {
  if (schedule === null || typeof schedule !== 'object') return null
  if (schedule.kind === 'at') return Number.isFinite(schedule.at) && schedule.at > fromMs ? schedule.at : null
  if (schedule.kind === 'cron') {
    try { return nextCronOccurrence(schedule.expression, fromMs) } catch { return null }
  }
  if (schedule.kind === 'daily') {
    try { return nextDailyOccurrence(schedule.time, fromMs) } catch { return null }
  }
  if (schedule.kind === 'weekly') {
    try { return nextWeeklyOccurrence(schedule.time, schedule.weekdays, fromMs) } catch { return null }
  }
  if (schedule.kind === 'every') return nextEveryOccurrence(schedule.everySeconds, createdAt, fromMs)
  if (schedule.kind === 'rrule') {
    try {
      const parsed = parseRRule(schedule.rrule)
      const next = parsed.next(fromMs)
      return next === undefined ? null : Date.parse(next)
    } catch {
      return null
    }
  }
  return null
}

function parseRRule(expression) {
  const result = RRule.parse(typeof expression === 'string' ? expression : '')
  if (result.kind !== 'accepted') {
    throw new Error('invalid rrule: ' + result.reason + ': ' + result.detail)
  }
  return result.rule
}

function latestMissedOccurrence(task, now) {
  if (task.schedule === null || typeof task.schedule !== 'object') return null
  if (task.schedule.kind === 'at') return Number.isFinite(task.schedule.at) && task.schedule.at <= now ? task.schedule.at : null
  if (!Number.isFinite(task.nextRunAt) || task.nextRunAt > now) return null
  let latest = task.nextRunAt
  let cursor = latest
  for (let index = 0; index < 10000; index += 1) {
    const next = nextRunForSchedule(task.schedule, cursor, task.createdAt)
    if (!Number.isFinite(next) || next > now) break
    latest = next
    cursor = next
  }
  return latest
}

async function validateCliTask(ctx, body, existing) {
  const input = body !== null && typeof body === 'object' ? body : {}
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  if (name === '' || name.length > 160) throw new Error('name must be 1-160 characters')

  const kind = input.kind === 'prompt' ? 'prompt'
    : input.kind === 'cli' || input.kind === undefined
      ? (existing && existing.kind === 'prompt' ? 'prompt' : 'cli')
      : null
  if (kind === null) throw new Error('kind must be "cli" or "prompt"')
  const workspaces = listCliWorkspaces(ctx)
  if (workspaces.length === 0) throw new Error('no DSH workspaces are available')
  let scriptPath = null
  let args = []
  let cwd = null
  let cwdWorkspaceId = null
  let prompt = null
  if (kind === 'cli') {
    scriptPath = typeof input.scriptPath === 'string' ? input.scriptPath.trim() : ''
    if (!isAbsolute(scriptPath)) throw new Error('scriptPath must be an absolute path')
    const scriptStat = await stat(scriptPath)
    if (!scriptStat.isFile()) throw new Error('scriptPath must point to a file')
    args = input.args === undefined
      ? (Array.isArray(existing && existing.args) ? existing.args : [])
      : input.args
    if (!Array.isArray(args) || args.length > 64 || args.some(value => typeof value !== 'string' || value.length > 2048)) {
      throw new Error('args must be an array of at most 64 strings')
    }
    cwdWorkspaceId = typeof input.cwdWorkspaceId === 'string'
      ? input.cwdWorkspaceId.trim()
      : (existing && typeof existing.cwdWorkspaceId === 'string'
        ? existing.cwdWorkspaceId
        : (existing && workspaces.find(workspace => workspace.path === existing.cwd)?.id) || '')
    const cwdWorkspace = workspaces.find(workspace => workspace.id === cwdWorkspaceId)
    if (cwdWorkspace === undefined) throw new Error('cwdWorkspaceId must select a DSH workspace')
    cwd = cwdWorkspace.path
  } else {
    prompt = typeof input.prompt === 'string' ? input.prompt : ''
    if (prompt.trim() === '') throw new Error('prompt is required')
    if (prompt.length > 128 * 1024) throw new Error('prompt is too large')
  }

  const scheduleInput = input.schedule !== null && typeof input.schedule === 'object' ? input.schedule : null
  if (scheduleInput === null) throw new Error('schedule is required')
  let schedule
  if (scheduleInput.kind === 'cron') {
    schedule = { kind: 'cron', expression: parseCron(scheduleInput.expression).expression }
  } else if (scheduleInput.kind === 'at') {
    const at = Number(scheduleInput.at)
    if (!Number.isFinite(at) || at <= Date.now()) throw new Error('one-shot time must be in the future')
    schedule = { kind: 'at', at }
  } else if (scheduleInput.kind === 'daily') {
    schedule = { kind: 'daily', time: parseClockTime(scheduleInput.time).text }
  } else if (scheduleInput.kind === 'weekly') {
    const time = parseClockTime(scheduleInput.time).text
    if (!Array.isArray(scheduleInput.weekdays) || scheduleInput.weekdays.length === 0) {
      throw new Error('weekly.weekdays must be a non-empty array')
    }
    const weekdays = [...new Set(scheduleInput.weekdays.map(Number))]
    if (weekdays.some(day => !Number.isInteger(day) || day < 0 || day > 6)) {
      throw new Error('weekly.weekdays must be 0 (Sunday) through 6 (Saturday)')
    }
    weekdays.sort((a, b) => a - b)
    schedule = { kind: 'weekly', time, weekdays }
  } else if (scheduleInput.kind === 'every') {
    const everySeconds = Number(scheduleInput.everySeconds)
    if (!Number.isInteger(everySeconds) || everySeconds < 60 || everySeconds > 366 * 24 * 3600) {
      throw new Error('everySeconds must be between 60 and 31622400')
    }
    schedule = { kind: 'every', everySeconds }
  } else if (scheduleInput.kind === 'rrule') {
    let parsed
    try {
      parsed = parseRRule(scheduleInput.rrule)
    } catch (error) {
      throw new Error(errorText(error))
    }
    if (parsed.next(Date.now()) === undefined) {
      throw new Error('rrule must contain an occurrence strictly in the future')
    }
    schedule = { kind: 'rrule', rrule: parsed.expression }
  } else {
    throw new Error('schedule.kind must be "cron", "at", "daily", "weekly", "every", or "rrule"')
  }

  let timeoutMs = 60000
  let condition = 'always'
  let conditionRegex = ''
  if (kind === 'cli') {
    timeoutMs = input.timeoutMs === undefined
      ? (Number.isFinite(existing && existing.timeoutMs) ? existing.timeoutMs : 60000)
      : Number(input.timeoutMs)
    if (!Number.isFinite(timeoutMs) || timeoutMs < 1000 || timeoutMs > MAX_TIMEOUT_MS) {
      throw new Error('timeoutMs must be between 1000 and 3600000')
    }
    condition = typeof input.condition === 'string' ? input.condition : 'always'
    if (!['always', 'failure', 'success', 'regex'].includes(condition)) throw new Error('invalid delivery condition')
    conditionRegex = typeof input.conditionRegex === 'string' ? input.conditionRegex : ''
    if (condition === 'regex') {
      if (conditionRegex === '') throw new Error('conditionRegex is required for regex condition')
      try { new RegExp(conditionRegex) } catch { throw new Error('conditionRegex is invalid') }
    }
  }

  const targetInput = input.target !== null && typeof input.target === 'object' ? input.target : null
  if (targetInput === null) throw new Error('target is required')
  const targetWorkspaceId = typeof targetInput.workspaceId === 'string'
    ? targetInput.workspaceId.trim()
    : (existing && existing.target && typeof existing.target.workspaceId === 'string'
      ? existing.target.workspaceId
      : '')
  const targetWorkspace = workspaces.find(workspace => workspace.id === targetWorkspaceId)
  if (targetWorkspace === undefined) throw new Error('target.workspaceId must select a DSH workspace')
  let target
  let reusePolicy = null
  if (targetInput.kind === 'session') {
    const sessionId = typeof targetInput.sessionId === 'string' ? targetInput.sessionId.trim() : ''
    if (sessionId === '') throw new Error('sessionId is required')
    const query = typeof ctx.get === 'function' ? ctx.get('sessionQuery') : undefined
    if (query === undefined || query === null || typeof query.readSession !== 'function') {
      throw new Error('Session query is unavailable')
    }
    let snapshot
    try {
      snapshot = await query.readSession(sessionId)
    } catch {
      throw new Error('Target Session does not exist')
    }
    if (snapshot.session === null || snapshot.session === undefined || snapshot.session.cwd !== targetWorkspace.path) {
      throw new Error('Target Session does not belong to the selected workspace')
    }
    target = { kind: 'session', sessionId, workspaceId: targetWorkspace.id }
    const policyInput = input.reusePolicy === undefined
      ? (existing && existing.reusePolicy) || null
      : input.reusePolicy
    if (policyInput !== null) {
      if (policyInput === null || typeof policyInput !== 'object') throw new Error('invalid reusePolicy')
      if (policyInput.kind === 'permanent') {
        reusePolicy = { kind: 'permanent' }
      } else if (policyInput.kind === 'ttl') {
        const days = Number(policyInput.days)
        if (!TTL_DAYS.includes(days)) throw new Error('reusePolicy.days must be 1, 7, 30, 60, 90, or 180')
        const expiresAt = Number(policyInput.expiresAt)
        reusePolicy = {
          kind: 'ttl',
          days,
          expiresAt: Number.isFinite(expiresAt) ? expiresAt : Date.now() + days * DAY_MS,
        }
      } else {
        throw new Error('invalid reusePolicy kind')
      }
    }
  } else if (targetInput.kind === 'new_once' || targetInput.kind === 'new') {
    if (input.reusePolicy !== undefined && input.reusePolicy !== null) {
      throw new Error('reusePolicy is only valid for a session target')
    }
    if (targetInput.kind === 'new_once') {
      const reservedInput = typeof targetInput.sessionId === 'string' ? targetInput.sessionId.trim() : ''
      const reservedExisting = existing !== undefined
        && existing.target !== null && typeof existing.target === 'object'
        && existing.target.kind === 'new_once' && typeof existing.target.sessionId === 'string'
        ? existing.target.sessionId.trim()
        : ''
      target = {
        kind: 'new_once',
        sessionId: reservedInput !== '' ? reservedInput : (reservedExisting !== '' ? reservedExisting : 'session-' + randomUUID()),
        workspaceId: targetWorkspace.id,
      }
    } else {
      target = { kind: 'new', workspaceId: targetWorkspace.id }
    }
  } else if (targetInput.kind === 'new_once_ttl') {
    if (input.reusePolicy !== undefined && input.reusePolicy !== null) {
      throw new Error('reusePolicy is only valid for a session target')
    }
    const ttlDays = Number(targetInput.ttlDays)
    if (!TTL_DAYS.includes(ttlDays)) throw new Error('ttlDays must be 1, 7, 30, 60, 90, or 180')
    target = { kind: 'new_once_ttl', ttlDays, workspaceId: targetWorkspace.id }
  } else {
    throw new Error('invalid target kind')
  }
  const archiveEligible = target.kind === 'new'
    || target.kind === 'new_once_ttl'
    || (target.kind === 'session' && reusePolicy !== null && reusePolicy.kind === 'ttl')
  const archiveOldSession = archiveEligible
    && (input.archiveOldSession === undefined
      ? existing !== undefined && existing.archiveOldSession === true
      : input.archiveOldSession === true)

  const promptTemplate = typeof input.promptTemplate === 'string' ? input.promptTemplate : ''
  if (promptTemplate.length > 128 * 1024) throw new Error('promptTemplate is too large')

  const targetChanged = existing === undefined
    || JSON.stringify(existing.target) !== JSON.stringify(target)
    || JSON.stringify(existing.reusePolicy || null) !== JSON.stringify(reusePolicy)
  const createdAt = existing === undefined ? Date.now() : existing.createdAt || Date.now()
  const task = {
    id: existing === undefined ? (kind === 'prompt' ? 'prompt-' : 'cli-') + randomUUID() : existing.id,
    kind,
    name,
    scriptPath,
    args: args.slice(),
    cwd,
    cwdWorkspaceId,
    prompt,
    schedule,
    timeoutMs,
    condition,
    conditionRegex,
    target,
    reusePolicy,
    archiveOldSession,
    promptTemplate: kind === 'cli' ? promptTemplate : null,
    paused: existing === undefined ? false : existing.paused === true,
    running: existing === undefined ? false : existing.running === true,
    runStartedAt: existing === undefined ? null : existing.runStartedAt || null,
    nextRunAt: nextRunForTask({ schedule, createdAt }),
    lastRunAt: existing === undefined ? null : existing.lastRunAt || null,
    lastRunId: existing === undefined ? null : existing.lastRunId || null,
    currentSessionId: target.kind === 'session' || targetChanged ? null : (existing && existing.currentSessionId) || null,
    currentSessionCreatedAt: target.kind === 'session' || targetChanged ? null : (existing && existing.currentSessionCreatedAt) || null,
    createdAt,
    updatedAt: Date.now(),
  }
  return task
}

function runCliScript(task) {
  return new Promise(resolve => {
    const startedAt = Date.now()
    const stdout = { text: '', truncated: false }
    const stderr = { text: '', truncated: false }
    let timedOut = false
    let settled = false
    let timer = null
    let killTimer = null
    let child

    const finish = (status, exitCode, signal, error) => {
      if (settled) return
      settled = true
      if (timer !== null) clearTimeout(timer)
      if (killTimer !== null) clearTimeout(killTimer)
      const endedAt = Date.now()
      resolve({
        status,
        exitCode: Number.isInteger(exitCode) ? exitCode : null,
        signal: signal || null,
        timedOut,
        startedAt,
        endedAt,
        durationMs: Math.max(0, endedAt - startedAt),
        stdout: stdout.text,
        stderr: stderr.text,
        stdoutTruncated: stdout.truncated,
        stderrTruncated: stderr.truncated,
        error: error === undefined ? null : error,
      })
    }

    try {
      child = spawn(task.scriptPath, task.args || [], {
        cwd: task.cwd || dirname(task.scriptPath),
        env: process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      finish('failed', null, null, errorText(error))
      return
    }
    child.stdout.on('data', chunk => appendLimited(stdout, chunk, MAX_RUN_OUTPUT))
    child.stderr.on('data', chunk => appendLimited(stderr, chunk, MAX_RUN_OUTPUT))
    child.on('error', error => finish('failed', null, null, errorText(error)))
    child.on('close', (code, signal) => {
      if (timedOut) finish('timeout', code, signal, 'timeout')
      else finish(code === 0 ? 'success' : 'failed', code, signal, null)
    })
    timer = setTimeout(() => {
      timedOut = true
      try { child.kill('SIGTERM') } catch { /* process already gone */ }
      killTimer = setTimeout(() => {
        try { child.kill('SIGKILL') } catch { /* process already gone */ }
      }, 2000)
    }, task.timeoutMs)
  })
}

function conditionMatches(task, run) {
  if (task.condition === 'always') return true
  if (task.condition === 'failure') return run.status !== 'success'
  if (task.condition === 'success') return run.status === 'success'
  if (task.condition === 'regex') {
    try { return new RegExp(task.conditionRegex).test(run.stdout + '\n' + run.stderr) } catch { return false }
  }
  return false
}

function renderCliPrompt(task, run) {
  const template = typeof task.promptTemplate === 'string' ? task.promptTemplate : ''
  if (template.trim() === '') return ''
  const command = [task.scriptPath, ...(task.args || [])].join(' ')
  const values = {
    jobName: task.name,
    command,
    exitCode: run.exitCode === null ? '' : String(run.exitCode),
    stdout: truncateText(run.stdout, MAX_PROMPT_OUTPUT),
    stderr: truncateText(run.stderr, MAX_PROMPT_OUTPUT),
    output: truncateText([run.stdout, run.stderr].filter(Boolean).join('\n'), MAX_PROMPT_OUTPUT),
    durationMs: String(run.durationMs),
    startedAt: new Date(run.startedAt).toISOString(),
    endedAt: new Date(run.endedAt).toISOString(),
    result: run.status,
  }
  return template.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (match, key) => (
    Object.prototype.hasOwnProperty.call(values, key) ? values[key] : match
  ))
}

async function resolveCliAgent(ctx, sessionId) {
  const controller = typeof ctx.get === 'function' ? ctx.get('sessionController') : undefined
  if (controller === undefined || controller === null || typeof controller.resolveAgent !== 'function') {
    throw new Error('Session controller is unavailable')
  }
  const result = await controller.resolveAgent(sessionId)
  if (result !== null && typeof result === 'object' && 'error' in result) throw result.error
  if (result === null || typeof result !== 'object' || result.agent === undefined || result.agent === null) {
    throw new Error('Target Session could not be activated')
  }
  return { agent: result.agent, controller }
}

async function createCliSession(ctx, sessionId, workspacePath) {
  const controller = typeof ctx.get === 'function' ? ctx.get('sessionController') : undefined
  if (controller === undefined || controller === null || typeof controller.create !== 'function') {
    throw new Error('Session controller cannot create Sessions')
  }
  await controller.create({
    sessionId,
    cwd: workspacePath,
  })
  const registry = typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : undefined
  if (registry && typeof registry.resolveByPath === 'function') {
    try {
      const workspace = await registry.resolveByPath(workspacePath)
      if (workspace && typeof workspace.attachSession === 'function') await workspace.attachSession(sessionId)
    } catch { /* workspace attachment is best effort */ }
  }
}

/**
 * Deliver one CLI result with the same Session semantics as official scheduled
 * tasks: followup into the target inbox, then require a Session persistence ack.
 */
async function deliverCliPrompt(ctx, task, text) {
  const target = task.target
  let sessionId
  let reusable = null
  const registry = typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : undefined
  const targetWorkspace = registry && typeof registry.get === 'function'
    ? registry.get(target.workspaceId)
    : undefined
  const targetWorkspacePath = targetWorkspace && targetWorkspace.path ? targetWorkspace.path : null
  if (target.kind === 'session') {
    const policy = task.reusePolicy
    if (policy && policy.kind === 'ttl' && (!Number.isFinite(policy.expiresAt) || Date.now() >= policy.expiresAt)) {
      if (targetWorkspacePath === null) return { ok: false, error: 'Target workspace is unavailable', sessionId: null, reusable: null, messageId: null }
      const now = Date.now()
      sessionId = 'session-' + randomUUID()
      reusable = {
        sessionId,
        createdAt: now,
        policy: { kind: 'ttl', days: policy.days, expiresAt: now + policy.days * DAY_MS },
      }
    } else {
      sessionId = target.sessionId
    }
  } else if (target.kind === 'new') {
    if (targetWorkspacePath === null) return { ok: false, error: 'Target workspace is unavailable', sessionId: null, reusable: null, messageId: null }
    sessionId = 'session-' + randomUUID()
  } else {
    if (targetWorkspacePath === null) return { ok: false, error: 'Target workspace is unavailable', sessionId: null, reusable: null, messageId: null }
    const now = Date.now()
    if (target.kind === 'new_once') {
      if (typeof target.sessionId !== 'string' || target.sessionId.trim() === '') {
        return { ok: false, error: 'Target Session is not reserved', sessionId: null, reusable: null, messageId: null }
      }
      sessionId = target.sessionId
    } else {
      sessionId = 'session-' + randomUUID()
    }
    reusable = {
      sessionId,
      createdAt: now,
      policy: target.kind === 'new_once_ttl'
        ? { kind: 'ttl', days: target.ttlDays, expiresAt: now + target.ttlDays * DAY_MS }
        : { kind: 'permanent' },
    }
  }

  if (reusable !== null) {
    try {
      await createCliSession(ctx, reusable.sessionId, targetWorkspacePath)
    } catch (error) {
      return { ok: false, error: errorText(error), sessionId: reusable.sessionId, reusable: null, messageId: null }
    }
  }

  let agent
  try {
    agent = (await resolveCliAgent(ctx, sessionId)).agent
  } catch (error) {
    return { ok: false, error: errorText(error), sessionId, reusable, messageId: null }
  }

  if (reusable !== null) {
    const titles = typeof ctx.get === 'function' ? ctx.get('sessionTitle') : undefined
    if (titles && typeof titles.rename === 'function') {
      try { titles.rename(agent.session, task.name) } catch { /* naming is best effort */ }
    }
  }

  const message = {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'schedule' },
  }
  try {
    agent.followup(message)
    const sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : undefined
    if (!sessions || typeof sessions.flush !== 'function') throw new Error('Session persistence is unavailable')
    const flushed = await sessions.flush(agent.session)
    if (!flushed) throw new Error('Session persistence did not acknowledge the delivery')
    return { ok: true, error: null, sessionId, reusable, messageId: message.id }
  } catch (error) {
    return { ok: false, error: errorText(error), sessionId, reusable, messageId: null }
  }
}

async function executeCliTask(ctx, store, snapshot, manual) {
  const promptTask = snapshot.kind === 'prompt'
  let script
  if (promptTask) {
    const now = Date.now()
    script = {
      status: 'success', exitCode: null, signal: null, timedOut: false,
      startedAt: now, endedAt: now, durationMs: 0,
      stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false, error: null,
    }
  } else {
    script = await runCliScript(snapshot)
  }
  const conditionMatched = promptTask ? true : conditionMatches(snapshot, script)
  let delivery = { status: 'skipped', reason: 'condition' }
  if (promptTask) {
    const prompt = typeof snapshot.prompt === 'string' ? snapshot.prompt : ''
    if (prompt.trim() === '') {
      delivery = { status: 'skipped', reason: 'empty-prompt' }
    } else {
      const result = await deliverCliPrompt(ctx, snapshot, prompt)
      delivery = result.ok
        ? { status: 'delivered', sessionId: result.sessionId, messageId: result.messageId, createdAt: result.reusable ? result.reusable.createdAt : null }
        : { status: 'failed', error: result.error, sessionId: result.sessionId || null }
      delivery.reusable = result.reusable || null
    }
  } else if (conditionMatched) {
    const prompt = renderCliPrompt(snapshot, script)
    if (prompt.trim() === '') {
      delivery = { status: 'skipped', reason: 'empty-prompt' }
    } else {
      const result = await deliverCliPrompt(ctx, snapshot, prompt)
      delivery = result.ok
        ? { status: 'delivered', sessionId: result.sessionId, messageId: result.messageId, createdAt: result.reusable ? result.reusable.createdAt : null }
        : { status: 'failed', error: result.error, sessionId: result.sessionId || null }
      delivery.reusable = result.reusable || null
    }
  }
  const run = {
    id: 'run-' + randomUUID(),
    taskId: snapshot.id,
    taskName: snapshot.name,
    kind: promptTask ? 'prompt' : 'cli',
    manual: manual === true,
    scheduledAt: snapshot.scheduledAt,
    startedAt: script.startedAt,
    endedAt: promptTask ? Date.now() : script.endedAt,
    durationMs: promptTask ? Math.max(0, Date.now() - script.startedAt) : script.durationMs,
    status: promptTask ? (delivery.status === 'delivered' ? 'success' : 'failed') : script.status,
    exitCode: promptTask ? null : script.exitCode,
    signal: script.signal,
    timedOut: script.timedOut,
    stdout: script.stdout,
    stderr: script.stderr,
    stdoutTruncated: script.stdoutTruncated,
    stderrTruncated: script.stderrTruncated,
    error: script.error,
    conditionMatched,
    delivery,
  }
  const reusable = delivery.reusable || null
  delete delivery.reusable
  const currentBefore = store.get().cliTasks.find(task => task.id === snapshot.id)
  const sameTarget = currentBefore !== undefined
    && JSON.stringify(currentBefore.target || null) === JSON.stringify(snapshot.target || null)
    && JSON.stringify(currentBefore.reusePolicy || null) === JSON.stringify(snapshot.reusePolicy || null)
  const ttlExpired = snapshot.target.kind === 'session'
    && snapshot.reusePolicy !== null
    && snapshot.reusePolicy !== undefined
    && snapshot.reusePolicy.kind === 'ttl'
    && (!Number.isFinite(snapshot.reusePolicy.expiresAt) || Date.now() >= snapshot.reusePolicy.expiresAt)
  let archive = null
  if (snapshot.archiveOldSession === true && sameTarget) {
    if (snapshot.target.kind === 'new') {
      const oldSessionId = typeof snapshot.currentSessionId === 'string' ? snapshot.currentSessionId : null
      const rotated = delivery.status !== 'skipped' && typeof delivery.sessionId === 'string' && delivery.sessionId !== ''
      if (oldSessionId !== null && rotated) archive = await archiveCliSession(ctx, oldSessionId)
    } else if (ttlExpired && reusable !== null) {
      archive = await archiveCliSession(ctx, snapshot.target.sessionId)
    }
  }
  if (archive !== null) run.archive = archive
  await store.mutate(state => {
    const current = state.cliTasks.find(task => task.id === snapshot.id)
    if (current !== undefined) {
      current.running = false
      current.runStartedAt = null
      current.lastRunAt = promptTask ? run.endedAt : script.endedAt
      current.lastRunId = run.id
      if (reusable && sameTarget
        && (snapshot.target.kind === 'new_once'
          || snapshot.target.kind === 'new_once_ttl'
          || (snapshot.target.kind === 'session' && snapshot.reusePolicy && snapshot.reusePolicy.kind === 'ttl'))) {
        current.target = {
          kind: 'session',
          sessionId: reusable.sessionId,
          workspaceId: snapshot.target.workspaceId,
        }
        current.reusePolicy = reusable.policy || null
        current.currentSessionId = null
        current.currentSessionCreatedAt = null
      }
      if (sameTarget && snapshot.target.kind === 'new'
        && delivery.status !== 'skipped'
        && typeof delivery.sessionId === 'string' && delivery.sessionId !== '') {
        current.currentSessionId = delivery.sessionId
        current.currentSessionCreatedAt = null
      }
      if (archive !== null) current.lastArchive = { at: Date.now(), ...archive }
    }
    state.cliRuns.push(run)
    if (state.cliRuns.length > MAX_RUNS) state.cliRuns = state.cliRuns.slice(-MAX_RUNS)
  })
  return run
}

async function startCliTask(ctx, store, taskId, manual = false) {
  const started = await store.mutate(state => {
    const task = state.cliTasks.find(candidate => candidate.id === taskId)
    if (task === undefined || task.running === true) return null
    if (task.paused === true && !manual) return null
    const now = Date.now()
    const scheduledAt = manual ? now : task.nextRunAt
    task.running = true
    task.runStartedAt = now
    if (!manual) task.nextRunAt = nextRunForTask(task, now)
    const snapshot = JSON.parse(JSON.stringify(task))
    snapshot.scheduledAt = Number.isFinite(scheduledAt) ? scheduledAt : now
    return snapshot
  })
  if (started === null) return false
  void executeCliTask(ctx, store, started, manual).catch(async error => {
    try { ctx.logger.warn('automation-dashboard: CLI task failed: ' + errorText(error)) } catch { /* logger unavailable */ }
    try {
      await store.mutate(state => {
        const task = state.cliTasks.find(candidate => candidate.id === started.id)
        if (task !== undefined) {
          task.running = false
          task.runStartedAt = null
        }
      })
    } catch { /* state persistence is already failing */ }
  })
  return true
}

async function listCliSessions(ctx) {
  const query = typeof ctx.get === 'function' ? ctx.get('sessionQuery') : undefined
  if (query === undefined || query === null || typeof query.listSessions !== 'function') return []
  const records = await query.listSessions()
  const workspaces = listCliWorkspaces(ctx)
  const byPath = new Map(workspaces.map(workspace => [workspace.path, workspace]))
  const ids = records.slice(0, 200).map(record => record.header.id)
  const titles = new Map()
  if (ids.length > 0 && typeof query.readTitleSnapshots === 'function') {
    const observations = await query.readTitleSnapshots(ids)
    for (const observation of observations) {
      if (observation.status === 'fulfilled' && observation.value.title !== undefined) {
        titles.set(observation.sessionId, observation.value.title.title)
      }
    }
  }
  return records.slice(0, 200).map(record => ({
    id: record.header.id,
    title: titles.get(record.header.id) || record.header.id,
    cwd: record.header.cwd || null,
    createdAt: record.header.createdAt,
    live: record.live,
    workspaceId: record.header.cwd ? (byPath.get(record.header.cwd)?.id || null) : null,
    workspaceTitle: record.header.cwd ? (byPath.get(record.header.cwd)?.title || null) : null,
  }))
}

function allowOwnerPeer(peer) {
  return peer === undefined || peer === null || peer.principal === undefined || peer.principal.kind === 'owner'
}

async function readJsonRequest(req, res, limit = MAX_BODY_BYTES) {
  try {
    return await readJsonBody(req, limit)
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'BODY_TOO_LARGE') {
      sendJson(res, 413, { ok: false, code: 'body_too_large', message: 'Request body is too large.' })
    } else {
      sendJson(res, 400, { ok: false, code: 'invalid_json', message: 'Request body must be valid JSON.' })
    }
    return undefined
  }
}

function authRejection(ctx, req, peer) {
  if (!allowOwnerPeer(peer)) return { status: 403, code: 'forbidden', message: 'This request is not allowed.' }
  const rejection = peer !== undefined && peer !== null
    ? undefined
    : requestRejectionStatus(typeof ctx.get === 'function' ? ctx.get('connection') : undefined, req)
  if (rejection === undefined) return null
  const code = rejection === 401 ? 'unauthorized' : rejection === 503 ? 'unavailable' : 'forbidden'
  const message = rejection === 401
    ? 'Authentication is required.'
    : rejection === 503
      ? 'Authentication is temporarily unavailable.'
      : 'This request is not allowed.'
  return { status: rejection, code, message }
}

/** Build the owner-only CRUD/run handler for dashboard-managed CLI tasks. */
export function createCliRouteHandler(ctx, store) {
  return async function handleCli(req, res, peer) {
    try {
      const denial = authRejection(ctx, req, peer)
      if (denial !== null) {
        sendJson(res, denial.status, { ok: false, code: denial.code, message: denial.message })
        return
      }
      if (req.method !== 'GET' && req.method !== 'POST') {
        res.setHeader('Allow', 'GET, POST')
        sendJson(res, 405, { ok: false, code: 'method_not_allowed', message: 'Use GET or POST.' })
        return
      }
      await store.ready
      if (req.method === 'GET') {
        const state = store.get()
        sendJson(res, 200, {
          ok: true,
          tasks: state.cliTasks,
          runs: state.cliRuns.slice(-MAX_RUNS).reverse(),
          workspaces: listCliWorkspaces(ctx),
          serverNow: Date.now(),
        })
        return
      }
      const contentType = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'].toLowerCase() : ''
      if (!contentType.startsWith('application/json')) {
        sendJson(res, 415, { ok: false, code: 'unsupported_media_type', message: 'Use application/json.' })
        return
      }
      const body = await readJsonRequest(req, res)
      if (body === undefined) return
      const action = typeof body.action === 'string' ? body.action : ''
      if (action === 'sessions') {
        sendJson(res, 200, { ok: true, sessions: await listCliSessions(ctx) })
        return
      }
      if (action === 'create') {
        const task = await validateCliTask(ctx, body.task, undefined)
        await store.mutate(state => { state.cliTasks.push(task) })
        sendJson(res, 200, { ok: true, task })
        return
      }
      if (action === 'update') {
        const id = typeof body.id === 'string' ? body.id : ''
        const existing = store.get().cliTasks.find(task => task.id === id)
        if (existing === undefined) {
          sendJson(res, 404, { ok: false, code: 'not_found', message: 'Task not found.' })
          return
        }
        if (existing.running === true) {
          sendJson(res, 409, { ok: false, code: 'running', message: 'A running task cannot be edited.' })
          return
        }
        const task = await validateCliTask(ctx, body.task, existing)
        await store.mutate(state => {
          const index = state.cliTasks.findIndex(candidate => candidate.id === id)
          if (index !== -1) state.cliTasks[index] = task
        })
        sendJson(res, 200, { ok: true, task })
        return
      }
      const id = typeof body.id === 'string' ? body.id : ''
      if (action === 'run') {
        const started = await startCliTask(ctx, store, id, true)
        if (!started) {
          sendJson(res, 409, { ok: false, code: 'busy_or_missing', message: 'Task is running or does not exist.' })
          return
        }
        sendJson(res, 200, { ok: true, accepted: true })
        return
      }
      if (action === 'pause' || action === 'resume' || action === 'reset_session') {
        const found = store.get().cliTasks.some(task => task.id === id)
        if (!found) {
          sendJson(res, 404, { ok: false, code: 'not_found', message: 'Task not found.' })
          return
        }
        if (action === 'reset_session') {
          const result = await resetCliTaskSessionWithArchive(ctx, store, id)
          sendJson(res, 200, { ok: true, ...(result.archive === null ? {} : { archive: result.archive }) })
          return
        }
        await store.mutate(state => {
          const task = state.cliTasks.find(candidate => candidate.id === id)
          if (task === undefined) return
          if (action === 'pause') task.paused = true
          else if (action === 'resume') {
            task.paused = false
            task.nextRunAt = nextRunForTask(task, Date.now())
          }
        })
        sendJson(res, 200, { ok: true })
        return
      }
      if (action === 'delete') {
        await store.mutate(state => { state.cliTasks = state.cliTasks.filter(task => task.id !== id) })
        sendJson(res, 200, { ok: true })
        return
      }
      sendJson(res, 400, { ok: false, code: 'invalid_action', message: 'Unknown action.' })
    } catch (error) {
      sendJson(res, 400, { ok: false, code: 'invalid_request', message: errorText(error) })
    }
  }
}

async function crontabSnapshot(ctx, store) {
  const supported = process.platform === 'linux'
  const stored = store.get().crontab
  if (!supported) return { supported: false, enabled: false, watched: [], jobs: [] }
  if (stored.enabled !== true) return { supported: true, enabled: false, watched: stored.watched.slice(), jobs: [] }
  let jobs = []
  let error = null
  try {
    jobs = parseCrontab(await readUserCrontab())
  } catch (failure) {
    error = errorText(failure)
  }
  const watched = new Set(stored.watched)
  return {
    supported: true,
    enabled: true,
    watched: stored.watched.slice(),
    jobs: jobs.map(job => ({ ...job, watched: watched.has(job.id) })),
    ...(error === null ? {} : { error }),
  }
}

/** Build the owner-only crontab schedule monitor handler. */
export function createCrontabRouteHandler(ctx, store) {
  return async function handleCrontab(req, res, peer) {
    try {
      const denial = authRejection(ctx, req, peer)
      if (denial !== null) {
        sendJson(res, denial.status, { ok: false, code: denial.code, message: denial.message })
        return
      }
      if (req.method !== 'GET' && req.method !== 'POST') {
        res.setHeader('Allow', 'GET, POST')
        sendJson(res, 405, { ok: false, code: 'method_not_allowed', message: 'Use GET or POST.' })
        return
      }
      await store.ready
      if (req.method === 'GET') {
        sendJson(res, 200, { ok: true, ...(await crontabSnapshot(ctx, store)) })
        return
      }
      if (process.platform !== 'linux') {
        sendJson(res, 400, { ok: false, code: 'not_linux', message: 'Crontab monitoring is available only on Linux.' })
        return
      }
      const contentType = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'].toLowerCase() : ''
      if (!contentType.startsWith('application/json')) {
        sendJson(res, 415, { ok: false, code: 'unsupported_media_type', message: 'Use application/json.' })
        return
      }
      const body = await readJsonRequest(req, res)
      if (body === undefined) return
      await store.mutate(state => {
        if (typeof body.enabled === 'boolean') state.crontab.enabled = body.enabled
        if (Array.isArray(body.watched)) {
          state.crontab.watched = Array.from(new Set(body.watched.filter(value => typeof value === 'string')))
        }
      })
      sendJson(res, 200, { ok: true, ...(await crontabSnapshot(ctx, store)) })
    } catch (error) {
      sendJson(res, 400, { ok: false, code: 'invalid_request', message: errorText(error) })
    }
  }
}

function toolResult(value) {
  const text = JSON.stringify(value, null, 2)
  return [{ type: 'text', text }]
}

function requireRootToolCaller(exec) {
  const agent = exec && exec.agent
  if (agent === undefined || agent === null) throw new Error('CLI task tools require an Agent caller')
  const depth = Math.max(
    agent.session && agent.session.header && Number.isFinite(agent.session.header.delegationDepth)
      ? agent.session.header.delegationDepth
      : 0,
    agent.options && Number.isFinite(agent.options.subagentDepth) ? agent.options.subagentDepth : 0,
  )
  if (depth > 0) throw new Error('A delegated subagent cannot manage CLI tasks')
  return agent
}

function cliToolTaskStatus(task) {
  if (task.paused === true) return 'paused'
  if (task.schedule && task.schedule.kind === 'at' && task.running !== true && !Number.isFinite(task.nextRunAt)) return 'ended'
  return 'active'
}

function cliTool(name, description, properties, required, execute) {
  return {
    name,
    description,
    host: 'independent',
    parameters: {
      type: 'object',
      properties,
      ...(required.length === 0 ? {} : { required }),
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object' },
      render(_args, value) { return toolResult(value) },
    },
    async execute(args, exec) {
      requireRootToolCaller(exec)
      return execute(args === null || typeof args !== 'object' ? {} : args)
    },
  }
}

const CLI_TASK_CREATE_PROPERTIES = {
  name: { type: 'string', description: 'Task name.' },
  scriptPath: { type: 'string', description: 'Absolute path to the script. It is executed directly, without a shell.' },
  args: { type: 'array', items: { type: 'string' }, description: 'Argument strings in order.' },
  cwdWorkspaceId: { type: 'string', description: 'DSH workspace id whose directory is the script cwd. Use cli_workspace_list first.' },
  schedule: {
    type: 'object',
    description: 'Schedule: {kind:"cron", expression}, {kind:"at", at}, {kind:"daily", time}, {kind:"weekly", time, weekdays}, {kind:"every", everySeconds}, or {kind:"rrule", rrule}.',
    properties: {
      kind: { type: 'string', enum: ['cron', 'at', 'daily', 'weekly', 'every', 'rrule'] },
      expression: { type: 'string', description: 'Five-field cron expression in Host local time.' },
      at: { type: 'integer', description: 'One-shot epoch milliseconds; must be in the future.' },
      time: { type: 'string', description: 'HH:MM in Host local time for daily/weekly.' },
      weekdays: { type: 'array', items: { type: 'integer', enum: [0, 1, 2, 3, 4, 5, 6] }, description: 'Weekdays, 0=Sunday through 6=Saturday.' },
      everySeconds: { type: 'integer', description: 'Fixed interval seconds (minimum 60).' },
      rrule: { type: 'string', description: 'Official-style two-line DTSTART/RRULE expression for kind rrule.' },
    },
    required: ['kind'],
    additionalProperties: false,
  },
  timeoutMs: { type: 'integer', description: 'Execution timeout in milliseconds (1000-3600000).' },
  condition: { type: 'string', enum: ['always', 'failure', 'success', 'regex'], description: 'When to deliver the prompt.' },
  conditionRegex: { type: 'string', description: 'Required when condition is regex.' },
  target: {
    type: 'object',
    description: 'Delivery target. workspaceId selects the workspace; sessionId is required for kind session and reserved for kind new_once.',
    properties: {
      kind: { type: 'string', enum: ['session', 'new_once', 'new_once_ttl', 'new'] },
      workspaceId: { type: 'string', description: 'DSH workspace id for the target. Use cli_workspace_list first.' },
      sessionId: { type: 'string', description: 'Existing Session id for kind session, or the reserved Session id for kind new_once (generated when omitted).' },
      ttlDays: { type: 'integer', enum: [1, 7, 30, 60, 90, 180], description: 'Reuse window for kind new_once_ttl.' },
    },
    required: ['kind', 'workspaceId'],
    additionalProperties: false,
  },
  promptTemplate: { type: 'string', description: 'Prompt template. Supports {{jobName}}, {{command}}, {{exitCode}}, {{stdout}}, {{stderr}}, {{output}}, {{durationMs}}, {{startedAt}}, {{endedAt}}, {{result}}.' },
  archiveOldSession: { type: 'boolean', description: 'Archive the old Session when a TTL or every-run target rotates.' },
}

const CLI_TASK_EDIT_PROPERTIES = {
  id: { type: 'string', description: 'CLI task id.' },
  action: { type: 'string', enum: ['update', 'delete', 'pause', 'resume', 'reset_session'] },
  name: { type: 'string' },
  scriptPath: { type: 'string' },
  args: { type: 'array', items: { type: 'string' } },
  cwdWorkspaceId: { type: 'string' },
  schedule: CLI_TASK_CREATE_PROPERTIES.schedule,
  timeoutMs: { type: 'integer' },
  condition: { type: 'string', enum: ['always', 'failure', 'success', 'regex'] },
  conditionRegex: { type: 'string' },
  target: CLI_TASK_CREATE_PROPERTIES.target,
  promptTemplate: { type: 'string' },
  archiveOldSession: { type: 'boolean' },
}

const PROMPT_TASK_CREATE_PROPERTIES = {
  name: { type: 'string', description: 'Task name.' },
  prompt: { type: 'string', description: 'Prompt delivered to the target Session at each occurrence.' },
  schedule: CLI_TASK_CREATE_PROPERTIES.schedule,
  target: CLI_TASK_CREATE_PROPERTIES.target,
  archiveOldSession: { type: 'boolean', description: 'Archive the old Session when a TTL or every-run target rotates.' },
}

const PROMPT_TASK_EDIT_PROPERTIES = {
  id: { type: 'string', description: 'Prompt task id.' },
  action: { type: 'string', enum: ['update', 'delete', 'pause', 'resume', 'reset_session'] },
  name: { type: 'string' },
  prompt: { type: 'string' },
  schedule: CLI_TASK_CREATE_PROPERTIES.schedule,
  target: CLI_TASK_CREATE_PROPERTIES.target,
  archiveOldSession: { type: 'boolean' },
}

/**
 * Model-facing CLI task tools, scoped to root Agents. They mirror the official
 * schedule tools, with explicit warnings because these tools execute Host
 * scripts rather than only delivering a prompt.
 */
export function createCliTools(ctx, store) {
  const create = cliTool(
    'cli_task_create',
    'Create a Host-scheduled command-line task. Only use this at the user\'s explicit request; the script runs on the Host with the user\'s permissions. Use cli_workspace_list to discover workspace ids.',
    CLI_TASK_CREATE_PROPERTIES,
    ['name', 'scriptPath', 'cwdWorkspaceId', 'schedule', 'target'],
    async args => {
      await store.ready
      const task = await validateCliTask(ctx, { ...args, kind: 'cli' }, undefined)
      await store.mutate(state => { state.cliTasks.push(task) })
      return task
    },
  )

  return [
    cliTool(
      'cli_workspace_list',
      'List DSH workspaces and their ids, titles, and directories. Read-only.',
      {},
      [],
      async () => ({ workspaces: listCliWorkspaces(ctx) }),
    ),
    cliTool(
      'cli_task_list',
      'List Host-scheduled command-line tasks. Read-only. Returns all tasks by default, with status, schedule, next/last run, target, and related session.',
      {
        status: { type: 'string', enum: ['active', 'paused', 'ended', 'all'], description: 'Filter by CLI task status.' },
        limit: { type: 'integer', description: 'Page size, default 20, maximum 100.' },
        offset: { type: 'integer', description: 'Page offset.' },
      },
      [],
      async args => {
        await store.ready
        const limit = Number.isFinite(args.limit) ? Math.max(1, Math.min(100, args.limit)) : 20
        const offset = Number.isFinite(args.offset) ? Math.max(0, args.offset) : 0
        const status = args.status === undefined ? 'all' : args.status
        const all = store.get().cliTasks.filter(task => (task.kind || 'cli') === 'cli'
          && (status === 'all' || cliToolTaskStatus(task) === status))
        return { total: all.length, tasks: all.slice(offset, offset + limit) }
      },
    ),
    cliTool(
      'cli_task_view',
      'View one Host-scheduled command-line task and its most recent run records. Read-only.',
      { id: { type: 'string' } },
      ['id'],
      async args => {
        await store.ready
        const task = store.get().cliTasks.find(candidate => candidate.id === args.id)
        if (task === undefined || (task.kind || 'cli') !== 'cli') throw new Error('CLI task not found')
        const runs = store.get().cliRuns.filter(run => run.taskId === task.id).reverse().slice(0, 3)
        return { task, recentRuns: runs }
      },
    ),
    create,
    cliTool(
      'cli_task_edit',
      'Update, pause, resume, reset a reusable session, or delete a CLI task. Only use at the user\'s explicit request. Script changes must be included in the same call.',
      CLI_TASK_EDIT_PROPERTIES,
      ['id', 'action'],
      async args => {
        await store.ready
        const existing = store.get().cliTasks.find(task => task.id === args.id)
        if (existing === undefined || (existing.kind || 'cli') !== 'cli') throw new Error('CLI task not found')
        if (args.action === 'delete') {
          await store.mutate(state => { state.cliTasks = state.cliTasks.filter(task => task.id !== args.id) })
          return { deleted: true, id: args.id }
        }
        if (args.action === 'pause' || args.action === 'resume' || args.action === 'reset_session') {
          if (args.action === 'reset_session') {
            const result = await resetCliTaskSessionWithArchive(ctx, store, args.id)
            return { updated: true, id: args.id, action: args.action, ...(result.archive === null ? {} : { archive: result.archive }) }
          }
          await store.mutate(state => {
            const task = state.cliTasks.find(candidate => candidate.id === args.id)
            if (task === undefined) return
            if (args.action === 'pause') task.paused = true
            else if (args.action === 'resume') {
              task.paused = false
              task.nextRunAt = nextRunForTask(task, Date.now())
            }
          })
          return { updated: true, id: args.id, action: args.action }
        }
        if (existing.running === true) throw new Error('A running CLI task cannot be edited')
        const input = {
          name: args.name === undefined ? existing.name : args.name,
          scriptPath: args.scriptPath === undefined ? existing.scriptPath : args.scriptPath,
          args: args.args === undefined ? existing.args : args.args,
          cwdWorkspaceId: args.cwdWorkspaceId === undefined ? existing.cwdWorkspaceId : args.cwdWorkspaceId,
          schedule: args.schedule === undefined ? existing.schedule : args.schedule,
          timeoutMs: args.timeoutMs === undefined ? existing.timeoutMs : args.timeoutMs,
          condition: args.condition === undefined ? existing.condition : args.condition,
          conditionRegex: args.conditionRegex === undefined ? existing.conditionRegex : args.conditionRegex,
          target: args.target === undefined ? existing.target : args.target,
          promptTemplate: args.promptTemplate === undefined ? existing.promptTemplate : args.promptTemplate,
          archiveOldSession: args.archiveOldSession === undefined ? existing.archiveOldSession === true : args.archiveOldSession === true,
        }
        const task = await validateCliTask(ctx, input, existing)
        await store.mutate(state => {
          const index = state.cliTasks.findIndex(candidate => candidate.id === args.id)
          if (index !== -1) state.cliTasks[index] = task
        })
        return task
      },
    ),
    cliTool(
      'cli_task_run',
      'Run one CLI task immediately. Only use at the user\'s explicit request; this executes the configured script on the Host. The run still follows the task\'s delivery condition and target.',
      { id: { type: 'string' } },
      ['id'],
      async args => {
        await store.ready
        const task = store.get().cliTasks.find(candidate => candidate.id === args.id)
        if (task === undefined || (task.kind || 'cli') !== 'cli') throw new Error('CLI task not found')
        const started = await startCliTask(ctx, store, args.id, true)
        if (!started) throw new Error('CLI task is running or does not exist')
        return { accepted: true, id: args.id }
      },
    ),
    cliTool(
      'cli_task_logs',
      'Read recent run records and bounded output tails for one CLI task. Read-only.',
      {
        id: { type: 'string' },
        limit: { type: 'integer', description: 'Number of runs, default 10, maximum 20.' },
      },
      ['id'],
      async args => {
        await store.ready
        const task = store.get().cliTasks.find(candidate => candidate.id === args.id)
        if (task === undefined || (task.kind || 'cli') !== 'cli') throw new Error('CLI task not found')
        const limit = Number.isFinite(args.limit) ? Math.max(1, Math.min(20, args.limit)) : 10
        return {
          taskId: task.id,
          runs: store.get().cliRuns.filter(run => run.taskId === task.id).reverse().slice(0, limit),
        }
      },
    ),
    cliTool(
      'prompt_task_list',
      'List Host-scheduled prompt tasks. Read-only. Prompt tasks deliver a prompt to a Session without running a script.',
      {
        status: { type: 'string', enum: ['active', 'paused', 'ended', 'all'], description: 'Filter by prompt task status.' },
        limit: { type: 'integer', description: 'Page size, default 20, maximum 100.' },
        offset: { type: 'integer', description: 'Page offset.' },
      },
      [],
      async args => {
        await store.ready
        const limit = Number.isFinite(args.limit) ? Math.max(1, Math.min(100, args.limit)) : 20
        const offset = Number.isFinite(args.offset) ? Math.max(0, args.offset) : 0
        const status = args.status === undefined ? 'all' : args.status
        const all = store.get().cliTasks.filter(task => task.kind === 'prompt'
          && (status === 'all' || cliToolTaskStatus(task) === status))
        return { total: all.length, tasks: all.slice(offset, offset + limit) }
      },
    ),
    cliTool(
      'prompt_task_view',
      'View one Host-scheduled prompt task and its most recent delivery records. Read-only.',
      { id: { type: 'string' } },
      ['id'],
      async args => {
        await store.ready
        const task = store.get().cliTasks.find(candidate => candidate.id === args.id)
        if (task === undefined || task.kind !== 'prompt') throw new Error('Prompt task not found')
        const runs = store.get().cliRuns.filter(run => run.taskId === task.id).reverse().slice(0, 3)
        return { task, recentRuns: runs }
      },
    ),
    cliTool(
      'prompt_task_create',
      'Create a Host-scheduled prompt task. Only use at the user\'s explicit request. It delivers a prompt to a Session at each occurrence; use cli_workspace_list to discover workspace ids.',
      PROMPT_TASK_CREATE_PROPERTIES,
      ['name', 'prompt', 'schedule', 'target'],
      async args => {
        await store.ready
        const task = await validateCliTask(ctx, { ...args, kind: 'prompt' }, undefined)
        await store.mutate(state => { state.cliTasks.push(task) })
        return task
      },
    ),
    cliTool(
      'prompt_task_edit',
      'Update, pause, resume, reset a reusable session, or delete a prompt task. Only use at the user\'s explicit request.',
      PROMPT_TASK_EDIT_PROPERTIES,
      ['id', 'action'],
      async args => {
        await store.ready
        const existing = store.get().cliTasks.find(task => task.id === args.id)
        if (existing === undefined || existing.kind !== 'prompt') throw new Error('Prompt task not found')
        if (args.action === 'delete') {
          await store.mutate(state => { state.cliTasks = state.cliTasks.filter(task => task.id !== args.id) })
          return { deleted: true, id: args.id }
        }
        if (args.action === 'pause' || args.action === 'resume' || args.action === 'reset_session') {
          if (args.action === 'reset_session') {
            const result = await resetCliTaskSessionWithArchive(ctx, store, args.id)
            return { updated: true, id: args.id, action: args.action, ...(result.archive === null ? {} : { archive: result.archive }) }
          }
          await store.mutate(state => {
            const task = state.cliTasks.find(candidate => candidate.id === args.id)
            if (task === undefined) return
            if (args.action === 'pause') task.paused = true
            else if (args.action === 'resume') {
              task.paused = false
              task.nextRunAt = nextRunForTask(task, Date.now())
            }
          })
          return { updated: true, id: args.id, action: args.action }
        }
        if (existing.running === true) throw new Error('A running prompt task cannot be edited')
        const target = args.target === undefined ? existing.target : args.target
        const input = {
          kind: 'prompt',
          name: args.name === undefined ? existing.name : args.name,
          prompt: args.prompt === undefined ? existing.prompt : args.prompt,
          schedule: args.schedule === undefined ? existing.schedule : args.schedule,
          target,
          reusePolicy: target.kind === 'session' ? existing.reusePolicy || null : null,
          archiveOldSession: args.archiveOldSession === undefined ? existing.archiveOldSession === true : args.archiveOldSession === true,
        }
        const task = await validateCliTask(ctx, input, existing)
        await store.mutate(state => {
          const index = state.cliTasks.findIndex(candidate => candidate.id === args.id)
          if (index !== -1) state.cliTasks[index] = task
        })
        return task
      },
    ),
    cliTool(
      'prompt_task_run',
      'Run one prompt task immediately. Only use at the user\'s explicit request.',
      { id: { type: 'string' } },
      ['id'],
      async args => {
        await store.ready
        const task = store.get().cliTasks.find(candidate => candidate.id === args.id)
        if (task === undefined || task.kind !== 'prompt') throw new Error('Prompt task not found')
        const started = await startCliTask(ctx, store, args.id, true)
        if (!started) throw new Error('Prompt task is running or does not exist')
        return { accepted: true, id: args.id }
      },
    ),
    cliTool(
      'prompt_task_logs',
      'Read recent prompt delivery records for one prompt task. Read-only.',
      {
        id: { type: 'string' },
        limit: { type: 'integer', description: 'Number of runs, default 10, maximum 20.' },
      },
      ['id'],
      async args => {
        await store.ready
        const task = store.get().cliTasks.find(candidate => candidate.id === args.id)
        if (task === undefined || task.kind !== 'prompt') throw new Error('Prompt task not found')
        const limit = Number.isFinite(args.limit) ? Math.max(1, Math.min(20, args.limit)) : 10
        return {
          taskId: task.id,
          runs: store.get().cliRuns.filter(run => run.taskId === task.id).reverse().slice(0, limit),
        }
      },
    ),
  ]
}

/**
 * Fold one Session's raw event log into turn records keyed by the schedule
 * delivery message id. Only metadata is retained; message bodies are ignored.
 */
function analyzeSession(events, now) {
  const turns = new Map()
  const messageToTurn = new Map()
  let currentTurn = null

  const ensureTurn = turn => {
    let info = turns.get(turn)
    if (info === undefined) {
      info = {
        turn,
        startAt: null,
        endAt: null,
        endSeq: null,
        reason: null,
        steps: new Set(),
        stepStarts: new Map(),
        stepMs: 0,
        messages: 0,
        attempts: 0,
        toolCalls: 0,
        tokens: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, reported: false },
      }
      turns.set(turn, info)
    }
    return info
  }

  for (const event of events) {
    if (event === null || typeof event !== 'object') continue
    const data = event.data !== null && typeof event.data === 'object' ? event.data : {}
    switch (event.type) {
      case 'turn/start': {
        currentTurn = data.turn
        const info = ensureTurn(data.turn)
        info.startAt = event.time
        break
      }
      case 'turn/end': {
        const info = ensureTurn(data.turn)
        info.endAt = event.time
        info.endSeq = event.seq
        info.reason = data.reason && typeof data.reason.kind === 'string' ? data.reason.kind : 'unknown'
        if (currentTurn === data.turn) currentTurn = null
        break
      }
      case 'user/message': {
        if (typeof data.id === 'string' && currentTurn !== null) messageToTurn.set(data.id, currentTurn)
        break
      }
      case 'step/start': {
        const info = ensureTurn(data.turn)
        const step = String(data.step)
        info.steps.add(step)
        info.stepStarts.set(step, event.time)
        break
      }
      case 'step/end': {
        const info = ensureTurn(data.turn)
        const step = String(data.step)
        const started = info.stepStarts.get(step)
        if (typeof started === 'number' && typeof event.time === 'number') info.stepMs += Math.max(0, event.time - started)
        break
      }
      case 'assistant/message': {
        const info = ensureTurn(data.turn)
        info.messages += 1
        addUsage(info.tokens, data.usage)
        break
      }
      case 'assistant/attempt': {
        const info = ensureTurn(data.turn)
        info.attempts += 1
        break
      }
      case 'tool/call': {
        const info = ensureTurn(data.turn)
        info.toolCalls += 1
        break
      }
      default:
        break
    }
  }

  return {
    turns,
    messageToTurn,
    metricFor(messageId, delivery) {
      const turnNumber = messageToTurn.get(messageId)
      if (turnNumber === undefined) {
        return { ...delivery, found: false, outcome: 'not-found' }
      }
      const info = turns.get(turnNumber)
      if (info === undefined) {
        return { ...delivery, found: false, outcome: 'not-found' }
      }
      const ended = info.endAt !== null
      const startedAt = info.startAt
      const running = !ended && typeof startedAt === 'number'
      const total = info.tokens.total !== 0
        ? info.tokens.total
        : info.tokens.input + info.tokens.output
      return {
        ...delivery,
        found: true,
        turn: turnNumber,
        running,
        startedAt: typeof startedAt === 'number' ? startedAt : null,
        endedAt: ended ? info.endAt : null,
        durationMs: ended && typeof startedAt === 'number' ? Math.max(0, info.endAt - startedAt) : null,
        elapsedMs: running ? Math.max(0, now - startedAt) : null,
        outcome: ended ? (info.reason || 'unknown') : 'running',
        steps: info.steps.size,
        stepMs: info.stepMs,
        apiCalls: info.messages + info.attempts,
        toolCalls: info.toolCalls,
        tokens: info.tokens.reported ? {
          input: info.tokens.input,
          output: info.tokens.output,
          total,
          cacheRead: info.tokens.cacheRead,
          cacheWrite: info.tokens.cacheWrite,
          reasoning: info.tokens.reasoning,
        } : null,
      }
    },
  }
}

/** Validate and de-duplicate one metrics request without retaining unbounded input. */
function normalizeDeliveries(value) {
  if (!Array.isArray(value)) return { deliveries: [], truncated: false }
  const deliveries = []
  const seen = new Set()
  let truncated = value.length > MAX_DELIVERIES
  for (const raw of value.slice(0, MAX_DELIVERIES)) {
    if (raw === null || typeof raw !== 'object') continue
    const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId.trim() : ''
    const messageId = typeof raw.messageId === 'string' ? raw.messageId.trim() : ''
    const taskId = typeof raw.taskId === 'string' ? raw.taskId.trim() : ''
    if (sessionId === '' || messageId === '' || taskId === '') continue
    const key = typeof raw.key === 'string' && raw.key !== '' ? raw.key : taskId + ':' + messageId
    const dedupe = sessionId + '\u0000' + messageId
    if (seen.has(dedupe)) continue
    seen.add(dedupe)
    deliveries.push({ key, taskId, sessionId, messageId, title: typeof raw.title === 'string' ? raw.title : '' })
  }
  return { deliveries, truncated }
}

/** Read and parse a bounded JSON request body from the Node HTTP handler. */
async function readJsonBody(req, limit) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > limit) {
      const error = new Error('Request body is too large.')
      error.code = 'BODY_TOO_LARGE'
      throw error
    }
    chunks.push(buffer)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim() === '') return null
  try {
    return JSON.parse(text)
  } catch {
    const error = new Error('Request body must be valid JSON.')
    error.code = 'INVALID_JSON'
    throw error
  }
}

/** Write one JSON response without caching. */
function sendJson(res, status, body) {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.end(JSON.stringify(body))
}

/** Ask Connection to apply its Host/Origin fence and authenticated-Peer admission. */
function requestRejectionStatus(connection, req) {
  if (connection === undefined || connection === null) return 403
  try {
    if (typeof connection.admit === 'function') {
      const admission = connection.admit(req)
      if (admission !== null && typeof admission === 'object' && 'rejection' in admission) {
        return typeof admission.rejection === 'number' ? admission.rejection : 403
      }
      if (admission !== null && typeof admission === 'object' && 'peer' in admission) return undefined
      return 403
    }
    if (typeof connection.requestRejection === 'function') {
      const rejection = connection.requestRejection(req)
      return rejection === 401 || rejection === 403 ? rejection : rejection === undefined ? undefined : 403
    }
  } catch {
    return 403
  }
  return 403
}

/**
 * One cached event read per target Session. Reads are live-preferred through
 * sessionQuery, so a running turn does not need to be reopened.
 */
function createSessionReader(ctx, cache) {
  return async function readSessionEvents(sessionId) {
    const now = Date.now()
    const cached = cache.get(sessionId)
    if (cached !== undefined && now - cached.at < SESSION_CACHE_MS) return cached.events
    const query = typeof ctx.get === 'function' ? ctx.get('sessionQuery') : undefined
    if (query === undefined || query === null || typeof query.readSession !== 'function') {
      const error = new Error('sessionQuery is not mounted')
      error.code = 'SESSION_QUERY_UNAVAILABLE'
      throw error
    }
    const snapshot = await query.readSession(sessionId)
    const events = Array.isArray(snapshot && snapshot.events) ? snapshot.events.slice() : []
    events.sort((left, right) => (left.seq || 0) - (right.seq || 0))
    cache.set(sessionId, { at: now, events })
    if (cache.size > SESSION_CACHE_MAX) {
      const oldest = cache.keys().next().value
      if (oldest !== undefined) cache.delete(oldest)
    }
    return events
  }
}

/** Build the authenticated page handler that aggregates target Session metrics. */
export function createMetricsRouteHandler(ctx) {
  const cache = new Map()
  const readEvents = createSessionReader(ctx, cache)

  return async function handleMetrics(req, res, peer) {
    try {
      if (!allowOwnerPeer(peer)) {
        sendJson(res, 403, { ok: false, code: 'forbidden', message: 'This request is not allowed.' })
        return
      }
      const rejection = peer !== undefined && peer !== null
        ? undefined
        : requestRejectionStatus(typeof ctx.get === 'function' ? ctx.get('connection') : undefined, req)
      if (rejection !== undefined) {
        const code = rejection === 401 ? 'unauthorized' : rejection === 503 ? 'unavailable' : 'forbidden'
        const message = rejection === 401
          ? 'Authentication is required.'
          : rejection === 503
            ? 'Authentication is temporarily unavailable.'
            : 'This request is not allowed.'
        sendJson(res, rejection, { ok: false, code, message })
        return
      }
      if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST')
        sendJson(res, 405, { ok: false, code: 'method_not_allowed', message: 'Use POST.' })
        return
      }
      const contentType = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'].toLowerCase() : ''
      if (!contentType.startsWith('application/json')) {
        sendJson(res, 415, { ok: false, code: 'unsupported_media_type', message: 'Use application/json.' })
        return
      }
      let body
      try {
        body = await readJsonBody(req, MAX_BODY_BYTES)
      } catch (error) {
        if (error && typeof error === 'object' && error.code === 'BODY_TOO_LARGE') {
          sendJson(res, 413, { ok: false, code: 'body_too_large', message: 'Request body is too large.' })
          return
        }
        sendJson(res, 400, { ok: false, code: 'invalid_json', message: 'Request body must be valid JSON.' })
        return
      }
      const { deliveries, truncated } = normalizeDeliveries(body && body.deliveries)
      const bySession = new Map()
      for (const delivery of deliveries) {
        let list = bySession.get(delivery.sessionId)
        if (list === undefined) {
          list = []
          bySession.set(delivery.sessionId, list)
        }
        list.push(delivery)
      }
      const selectedSessions = Array.from(bySession.keys()).slice(0, MAX_SESSIONS)
      const skippedSessions = bySession.size - selectedSessions.length
      const now = Date.now()
      const results = []

      for (const sessionId of selectedSessions) {
        const group = bySession.get(sessionId)
        let analysis = null
        try {
          analysis = analyzeSession(await readEvents(sessionId), now)
        } catch (error) { /* report every delivery in this Session as unavailable */ }
        for (const delivery of group) {
          if (analysis === null) {
            results.push({ ...delivery, found: false, outcome: 'session-unavailable' })
          } else {
            results.push(analysis.metricFor(delivery.messageId, delivery))
          }
        }
      }

      sendJson(res, 200, {
        ok: true,
        metrics: results,
        read: { deliveries: deliveries.length, sessions: selectedSessions.length, truncated: truncated || skippedSessions > 0 },
      })
    } catch {
      sendJson(res, 500, { ok: false, code: 'internal_error', message: 'Automation metric read failed.' })
    }
  }
}

/** Register page-only routes and the in-Host CLI task scheduler. */
export function apply(ctx) {
  const store = createStateStore()
  const handleMetrics = createMetricsRouteHandler(ctx)
  const handleCli = createCliRouteHandler(ctx, store)
  const handleCrontab = createCrontabRouteHandler(ctx, store)
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer', 'connection'], (sctx) => {
      sctx.effect(() => sctx.webServer.register({
        kind: 'exact',
        path: METRICS_PATH,
        handler: (req, res, peer) => handleMetrics(req, res, peer),
      }), `automation-dashboard: POST ${METRICS_PATH}`)
      sctx.effect(() => sctx.webServer.register({
        kind: 'exact',
        path: CLI_PATH,
        handler: (req, res, peer) => handleCli(req, res, peer),
      }), `automation-dashboard: ${CLI_PATH}`)
      sctx.effect(() => sctx.webServer.register({
        kind: 'exact',
        path: CRONTAB_PATH,
        handler: (req, res, peer) => handleCrontab(req, res, peer),
      }), `automation-dashboard: ${CRONTAB_PATH}`)
    })
    ctx.inject(['tools'], (sctx) => {
      for (const tool of createCliTools(ctx, store)) {
        sctx.effect(() => sctx.tools.register(tool), `automation-dashboard: ${tool.name}`)
      }
    })
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => {
      let stopped = false
      let ticking = false
      let timer = null
      const tick = async () => {
        if (stopped || ticking) return
        ticking = true
        try {
          await store.ready
          const due = store.get().cliTasks.filter(task => task.paused !== true
            && task.running !== true
            && Number.isFinite(task.nextRunAt)
            && task.nextRunAt <= Date.now())
          for (const task of due) {
            if (stopped) break
            await startCliTask(ctx, store, task.id, false)
          }
        } catch (error) {
          try { ctx.logger.warn('automation-dashboard: CLI scheduler failed: ' + errorText(error)) } catch { /* logger unavailable */ }
        } finally {
          ticking = false
        }
      }
      store.ready.then(() => {
        if (stopped) return
        void tick()
        timer = setInterval(() => { void tick() }, 10000)
      }).catch(error => {
        try { ctx.logger.warn('automation-dashboard: CLI state failed to load: ' + errorText(error)) } catch { /* logger unavailable */ }
      })
      return () => {
        stopped = true
        if (timer !== null) clearInterval(timer)
      }
    }, 'automation-dashboard: CLI scheduler')
  }
}
