/**
 * Host CLI/crontab smoke test: persist a task, run its script, deliver the
 * rendered prompt, and verify schedule parsing.
 */
import { chmod, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = await mkdtemp(join(tmpdir(), 'dsh-center-'))
process.env.DSH_PROFILE_DIR = root
const { createStateStore, createCliRouteHandler, createCrontabRouteHandler, createCliTools, parseCrontab, nextCronOccurrence } = await import('../index.js')
const { RRule } = await import('@deepseek-ai/dsh-util-time')

const script = join(root, 'hello.sh')
await writeFile(script, '#!/bin/sh\necho hello-from-cli\nexit 0\n')
await chmod(script, 0o755)

function request(method, body) {
  return {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(JSON.stringify(body))
    },
  }
}
function response() {
  return {
    statusCode: 0,
    body: null,
    setHeader() {},
    end(text) { this.body = JSON.parse(text) },
  }
}
function waitFor(check, label) {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const timer = setInterval(() => {
      if (check()) { clearInterval(timer); resolve() }
      else if (Date.now() - started > 5000) { clearInterval(timer); reject(new Error('timeout waiting for ' + label)) }
    }, 25)
  })
}

const delivered = []
const created = []
const archived = []
const workspace = { id: 'w1', title: 'Test workspace', path: root, async attachSession() {} }
const agent = {
  session: { id: 's1' },
  followup(message) { delivered.push(message) },
}
const ctx = {
  logger: { warn() {} },
  get(key) {
    if (key === 'sessionController') return {
      async create(input) { created.push(input.sessionId) },
      async resolveAgent() { return { agent } },
    }
    if (key === 'sessions') return { async flush() { return true } }
    if (key === 'sessionQuery') return {
      async readSession(id) {
        if (id === 's1') return { session: { id: 's1', cwd: root } }
        throw new Error('session not found')
      },
    }
    if (key === 'sessionTitle') return { rename() {} }
    if (key === 'workspaceRegistry') return {
      list() { return [workspace] },
      get(id) { return id === 'w1' ? workspace : undefined },
      async resolveByPath(path) { return path === root ? workspace : undefined },
      async archiveSession(id) { archived.push(id) },
    }
    return undefined
  },
}
const store = createStateStore()
await store.ready
const route = createCliRouteHandler(ctx, store)
const getRes = response()
await route(request('GET'), getRes, {})
if (getRes.statusCode !== 200 || !Array.isArray(getRes.body.workspaces) || getRes.body.workspaces[0].id !== 'w1') throw new Error('workspace list missing from CLI route')

const createRes = response()
await route(request('POST', {
  action: 'create',
  task: {
    name: 'hello task', scriptPath: script, args: ['one', 'two'], cwdWorkspaceId: 'w1',
    schedule: { kind: 'cron', expression: '*/5 * * * *' }, timeoutMs: 5000,
    condition: 'always', target: { kind: 'new_once', workspaceId: 'w1' },
    promptTemplate: 'job={{jobName}}\nexit={{exitCode}}\nout={{stdout}}',
  },
}), createRes, {})
if (createRes.statusCode !== 200 || !createRes.body.ok) throw new Error('create failed: ' + JSON.stringify(createRes.body))
const id = createRes.body.task.id
const reservedSessionId = createRes.body.task.target.sessionId
if (typeof reservedSessionId !== 'string' || !reservedSessionId.startsWith('session-')) throw new Error('new_once target did not reserve a Session id at creation')

const fixedRes = response()
await route(request('POST', {
  action: 'create',
  task: {
    name: 'fixed workspace task', scriptPath: script, args: [], cwdWorkspaceId: 'w1',
    schedule: { kind: 'cron', expression: '0 9 * * *' }, timeoutMs: 5000,
    condition: 'always', target: { kind: 'session', sessionId: 's1', workspaceId: 'w1' },
    promptTemplate: 'hello',
  },
}), fixedRes, {})
if (fixedRes.statusCode !== 200 || fixedRes.body.task.target.workspaceId !== 'w1') throw new Error('fixed-session workspace validation failed')
const wrongWs = response()
await route(request('POST', {
  action: 'create',
  task: {
    name: 'wrong workspace task', scriptPath: script, args: [], cwdWorkspaceId: 'w1',
    schedule: { kind: 'cron', expression: '0 9 * * *' }, timeoutMs: 5000,
    condition: 'always', target: { kind: 'session', sessionId: 's1', workspaceId: 'w2' },
    promptTemplate: 'hello',
  },
}), wrongWs, {})
if (wrongWs.statusCode === 200) throw new Error('a session outside its workspace was accepted')

const runRes = response()
await route(request('POST', { action: 'run', id }), runRes, {})
if (runRes.statusCode !== 200 || !runRes.body.accepted) throw new Error('run did not start: ' + JSON.stringify(runRes.body))
await waitFor(() => store.get().cliRuns.length > 0 && store.get().cliTasks[0].running === false, 'CLI run')
const run = store.get().cliRuns[0]
if (run.status !== 'success' || run.exitCode !== 0) throw new Error('script did not succeed: ' + JSON.stringify(run))
if (run.delivery.status !== 'delivered') throw new Error('prompt was not delivered: ' + JSON.stringify(run.delivery))
if (delivered.length !== 1 || !delivered[0].content[0].text.includes('hello-from-cli')) throw new Error('rendered prompt missing output')
if (!delivered[0].content[0].text.includes('exit=0')) throw new Error('rendered prompt missing exit code')
const boundTask = store.get().cliTasks[0]
if (created.length !== 1 || boundTask.target.kind !== 'session' || boundTask.target.sessionId !== reservedSessionId || created[0] !== reservedSessionId) throw new Error('new_once target did not use the reserved session')
if (!boundTask.reusePolicy || boundTask.reusePolicy.kind !== 'permanent') throw new Error('new_once target did not get permanent reuse policy')
const resetRes = response()
await route(request('POST', { action: 'reset_session', id }), resetRes, {})
if (resetRes.statusCode !== 200 || store.get().cliTasks[0].target.kind !== 'new_once' || store.get().cliTasks[0].reusePolicy !== null || typeof store.get().cliTasks[0].target.sessionId !== 'string' || store.get().cliTasks[0].target.sessionId === '') throw new Error('new-session action did not restore creation mode with a reserved session id')
const saved = JSON.parse(await readFile(join(root, 'automation-dashboard', 'state.json'), 'utf8'))
if (!Array.isArray(saved.cliRuns) || saved.cliRuns.length !== 1) throw new Error('state file not persisted')

const ttlCreate = response()
await route(request('POST', {
  action: 'create',
  task: {
    name: 'ttl task', scriptPath: script, args: [], cwdWorkspaceId: 'w1',
    schedule: { kind: 'cron', expression: '0 2 * * *' }, timeoutMs: 5000,
    condition: 'always', target: { kind: 'new_once_ttl', ttlDays: 60, workspaceId: 'w1' },
    archiveOldSession: true, promptTemplate: 'ttl {{stdout}}',
  },
}), ttlCreate, {})
if (ttlCreate.statusCode !== 200) throw new Error('ttl create failed')
const ttlId = ttlCreate.body.task.id
const ttlRun = response()
await route(request('POST', { action: 'run', id: ttlId }), ttlRun, {})
await waitFor(() => store.get().cliRuns.length >= 2 && store.get().cliTasks.find(task => task.id === ttlId).running === false, 'TTL run')
let ttlTask = store.get().cliTasks.find(task => task.id === ttlId)
if (created.length !== 2 || ttlTask.target.kind !== 'session' || !ttlTask.reusePolicy || ttlTask.reusePolicy.kind !== 'ttl') throw new Error('TTL target did not bind')
const firstTtlSession = ttlTask.target.sessionId
await store.mutate(state => {
  const task = state.cliTasks.find(candidate => candidate.id === ttlId)
  task.reusePolicy.expiresAt = Date.now() - 1
})
const ttlExpiredRun = response()
await route(request('POST', { action: 'run', id: ttlId }), ttlExpiredRun, {})
await waitFor(() => store.get().cliRuns.length >= 3 && store.get().cliTasks.find(task => task.id === ttlId).running === false, 'TTL expired run')
ttlTask = store.get().cliTasks.find(task => task.id === ttlId)
if (created.length !== 3 || ttlTask.target.sessionId === firstTtlSession || ttlTask.reusePolicy.expiresAt <= Date.now()) throw new Error('expired TTL did not rotate to a new session')
if (!archived.includes(firstTtlSession)) throw new Error('old TTL session was not archived on rotation')

const secondTtlSession = ttlTask.target.sessionId
const ttlReset = response()
await route(request('POST', { action: 'reset_session', id: ttlId }), ttlReset, {})
const resetTtlTask = store.get().cliTasks.find(task => task.id === ttlId)
if (resetTtlTask.target.kind !== 'new_once_ttl' || !archived.includes(secondTtlSession)) throw new Error('manual new-session action did not archive the old session')

const promptCreate = response()
await route(request('POST', {
  action: 'create',
  task: {
    kind: 'prompt', name: 'prompt task', prompt: 'prompt-only hello',
    schedule: { kind: 'cron', expression: '*/5 * * * *' },
    target: { kind: 'new_once', workspaceId: 'w1' },
  },
}), promptCreate, {})
if (promptCreate.statusCode !== 200 || promptCreate.body.task.kind !== 'prompt') throw new Error('prompt create failed')
const promptId = promptCreate.body.task.id
const promptRun = response()
await route(request('POST', { action: 'run', id: promptId }), promptRun, {})
await waitFor(() => store.get().cliRuns.length >= 4 && store.get().cliTasks.find(task => task.id === promptId).running === false, 'prompt run')
const promptTask = store.get().cliTasks.find(task => task.id === promptId)
const promptRecord = store.get().cliRuns[store.get().cliRuns.length - 1]
if (created.length !== 4 || promptRecord.kind !== 'prompt' || promptRecord.status !== 'success') throw new Error('prompt task did not run')
if (promptTask.target.kind !== 'session' || !promptTask.reusePolicy || promptTask.reusePolicy.kind !== 'permanent') throw new Error('prompt target did not bind')
if (!delivered[delivered.length - 1].content[0].text.includes('prompt-only hello')) throw new Error('prompt task did not deliver its prompt')

await store.mutate(state => {
  const task = state.cliTasks.find(candidate => candidate.id === promptId)
  task.nextRunAt = Date.now() - 60 * 60 * 1000
})
const catchupStore = createStateStore()
await catchupStore.ready
const caught = catchupStore.get().cliTasks.find(task => task.id === promptId)
if (!Number.isFinite(caught.nextRunAt) || caught.nextRunAt > Date.now() || caught.nextRunAt < Date.now() - 6 * 60 * 1000) throw new Error('prompt catch-up did not keep only the latest missed occurrence')

const newEachCreate = response()
await route(request('POST', {
  action: 'create',
  task: {
    kind: 'prompt', name: 'new each archive', prompt: 'new each hello',
    schedule: { kind: 'cron', expression: '*/10 * * * *' },
    target: { kind: 'new', workspaceId: 'w1' }, archiveOldSession: true,
  },
}), newEachCreate, {})
if (newEachCreate.statusCode !== 200) throw new Error('new-each create failed')
const newEachId = newEachCreate.body.task.id
await route(request('POST', { action: 'run', id: newEachId }), response(), {})
await waitFor(() => store.get().cliRuns.length >= 5 && store.get().cliTasks.find(task => task.id === newEachId).running === false, 'new-each first run')
const firstNewEach = store.get().cliTasks.find(task => task.id === newEachId).currentSessionId
await route(request('POST', { action: 'run', id: newEachId }), response(), {})
await waitFor(() => store.get().cliRuns.length >= 6 && store.get().cliTasks.find(task => task.id === newEachId).running === false, 'new-each second run')
const newEachTask = store.get().cliTasks.find(task => task.id === newEachId)
if (newEachTask.target.kind !== 'new' || !firstNewEach || !archived.includes(firstNewEach) || newEachTask.currentSessionId === firstNewEach) throw new Error('every-run-new did not archive the previous session')

for (const schedule of [
  { kind: 'daily', time: '09:00' },
  { kind: 'weekly', time: '09:00', weekdays: [0, 6] },
  { kind: 'every', everySeconds: 300 },
]) {
  const scheduleRes = response()
  await route(request('POST', {
    action: 'create',
    task: {
      kind: 'prompt', name: 'schedule ' + schedule.kind, prompt: 'hello',
      schedule, target: { kind: 'session', sessionId: 's1', workspaceId: 'w1' },
    },
  }), scheduleRes, {})
  if (scheduleRes.statusCode !== 200 || !Number.isFinite(scheduleRes.body.task.nextRunAt)) throw new Error('prompt schedule ' + schedule.kind + ' failed')
}

const cron = parseCrontab('*/5 * * * * /bin/echo hi\n# comment\nMAILTO=x\n')
if (cron.length !== 1 || !cron[0].nextAt) throw new Error('crontab parse failed')
const next = nextCronOccurrence('0 9 * * *', Date.parse('2026-01-01T08:00:00'))
if (!Number.isFinite(next)) throw new Error('cron next occurrence failed')

const crontabRoute = createCrontabRouteHandler(ctx, store)
const off = response()
await crontabRoute(request('GET'), off, {})
if (off.statusCode !== 200 || off.body.ok !== true || off.body.enabled !== false) throw new Error('crontab should start disabled')
const watchRes = response()
await crontabRoute(request('POST', { enabled: false, watched: ['c1'] }), watchRes, {})
if (watchRes.statusCode !== 200 || watchRes.body.watched[0] !== 'c1') throw new Error('crontab watch selection was not persisted')
const tools = createCliTools(ctx, store)
const toolNames = tools.map(tool => tool.name)
for (const name of ['cli_workspace_list', 'cli_task_list', 'cli_task_view', 'cli_task_create', 'cli_task_edit', 'cli_task_run', 'cli_task_logs', 'prompt_task_list', 'prompt_task_view', 'prompt_task_create', 'prompt_task_edit', 'prompt_task_run', 'prompt_task_logs']) {
  if (!toolNames.includes(name)) throw new Error('missing CLI tool: ' + name)
}
const toolAgent = { session: { id: 's1', header: { delegationDepth: 0 } }, options: { subagentDepth: 0 } }
const toolExec = { agent: toolAgent }
const workspaceTool = tools.find(tool => tool.name === 'cli_workspace_list')
const workspaceResult = await workspaceTool.execute({}, toolExec)
if (!workspaceResult.workspaces || workspaceResult.workspaces[0].id !== 'w1') throw new Error('cli_workspace_list failed')
const createTool = tools.find(tool => tool.name === 'cli_task_create')
const toolTask = await createTool.execute({
  name: 'tool task', scriptPath: script, args: ['x'], cwdWorkspaceId: 'w1',
  schedule: { kind: 'cron', expression: '15 * * * *' }, timeoutMs: 5000,
  condition: 'always', target: { kind: 'new_once', workspaceId: 'w1' },
  promptTemplate: 'tool={{stdout}}',
}, toolExec)
if (!toolTask.id || !toolTask.cwdWorkspaceId || !toolTask.target.workspaceId) throw new Error('cli_task_create failed')
const listTool = tools.find(tool => tool.name === 'cli_task_list')
const listed = await listTool.execute({ status: 'all' }, toolExec)
if (!listed.tasks || listed.tasks.length < 3) throw new Error('cli_task_list failed')
const viewTool = tools.find(tool => tool.name === 'cli_task_view')
const viewed = await viewTool.execute({ id }, toolExec)
if (!viewed.task || viewed.task.id !== id) throw new Error('cli_task_view failed')
let subagentRejected = false
try {
  await listTool.execute({}, { agent: { session: { header: { delegationDepth: 1 } }, options: { subagentDepth: 0 } } })
} catch {
  subagentRejected = true
}
if (!subagentRejected) throw new Error('a subagent was allowed to use CLI tools')

const officialRule = 'DTSTART;TZID=Asia/Shanghai:20261123T170000\nRRULE:FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=9,13,17;BYMINUTE=0,30;BYSETPOS=1,4,6'
const parsedOfficial = RRule.parse(officialRule)
if (parsedOfficial.kind !== 'accepted') throw new Error('official RRULE fixture was rejected')
const expectedNext = Date.parse(parsedOfficial.rule.next(Date.now()))
const rruleCreated = response()
await route(request('POST', {
  action: 'create',
  task: {
    kind: 'prompt', name: 'rrule prompt', prompt: 'rrule hello',
    schedule: { kind: 'rrule', rrule: officialRule },
    target: { kind: 'new_once', workspaceId: 'w1' },
  },
}), rruleCreated, {})
if (rruleCreated.statusCode !== 200) throw new Error('rrule create failed: ' + JSON.stringify(rruleCreated.body))
if (rruleCreated.body.task.schedule.kind !== 'rrule' || rruleCreated.body.task.nextRunAt !== expectedNext) throw new Error('rrule next occurrence was not computed with official semantics')
console.log('OK: host CLI execution, delivery, persistence, and crontab parsing')
console.log('OK: model-facing CLI tools')

