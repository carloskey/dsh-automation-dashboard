/**
 * Headless smoke test for the dashboard client half.
 * Loads the browser module with stubs, registers it into a fake ctx, then
 * renders the page and every child component with real data shapes.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const DIR = path.dirname(fileURLToPath(new URL('../client.js', import.meta.url)))

// ---------------------------------------------------------------- stubs ---

let loaded = null
globalThis.window = { __ModuleLoader__: { load: spec => { loaded = spec } } }

const styles = []
globalThis.document = {
  querySelector: () => null,
  createElement: () => ({ setAttribute() {}, textContent: '' }),
  head: { appendChild: node => styles.push(node) },
}

let hookSlots = []
let hookIndex = 0

const React = {
  createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat() }),
  useState(init) {
    const index = hookIndex++
    if (!(index in hookSlots)) hookSlots[index] = typeof init === 'function' ? init() : init
    return [hookSlots[index], next => { hookSlots[index] = next }]
  },
  useMemo(fn) { return fn() },
  useCallback(fn) { return fn },
  useRef(init) {
    const index = hookIndex++
    if (!(index in hookSlots)) hookSlots[index] = { current: init }
    return hookSlots[index]
  },
  useEffect() {},
  useLayoutEffect() {},
}

const requireStub = id => {
  if (id === 'react') return React
  throw new Error('unexpected require: ' + id)
}

const source = fs.readFileSync(path.join(DIR, 'client.js'), 'utf8')
new Function('window', 'require', source)(globalThis.window, requireStub)
if (loaded === null) throw new Error('module loader was not called')
if (loaded.id !== '@carloskey/dsh-automation-dashboard') throw new Error('bad module id: ' + loaded.id)

// ------------------------------------------------------------ fake data ---

const now = Date.parse('2026-11-24T17:10:00+08:00')
const iso = ms => new Date(ms).toISOString()

const tasks = [
  {
    id: 'deploy-check', kind: 'cron', title: '部署巡检',
    expression: '*/15 9-17 * * 1-5', timeZone: 'Asia/Shanghai',
    scheduledAt: iso(now + 4 * 60 * 1000),
    status: 'active', executionActive: true,
    lastDelivery: { scheduledAt: iso(now - 60 * 60 * 1000), deliveredAt: iso(now - 60 * 60 * 1000 + 420), messageId: 'm1', targetSessionId: 's1' },
  },
  {
    id: 'weekly-report', kind: 'weekly', title: '周报汇总',
    time: '09:00', timeZone: 'Asia/Shanghai', weekdays: [1],
    scheduledAt: iso(now + 3 * 3600 * 1000),
    status: 'active',
  },
  {
    id: 'paused-one', kind: 'every', title: '每 30 分钟的日志快照与归档任务，名字很长用来测试截断',
    everySeconds: 1800,
    scheduledAt: iso(now - 5000),
    status: 'paused',
  },
  {
    id: 'imsva', kind: 'rrule', title: '工单自动巡检',
    rrule: 'DTSTART;TZID=Asia/Shanghai:20261123T170000\nRRULE:FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=8,13,17;BYMINUTE=0,30;BYSETPOS=1,4,6',
    scheduledAt: iso(now + 2 * 3600 * 1000), status: 'active',
  },
  {
    id: 'ended-one', kind: 'at', title: '一次性提醒',
    scheduledAt: iso(now - 86400000),
    status: 'ended',
    lastDelivery: { scheduledAt: iso(now - 86400000), deliveredAt: iso(now - 86400000 + 130000), messageId: 'm4', targetSessionId: 's4' },
  },
]

const histories = {
  'deploy-check': [
    { scheduledAt: iso(now - 60 * 60 * 1000), deliveredAt: iso(now - 60 * 60 * 1000 + 420), messageId: 'm1', targetSessionId: 's1' },
    { scheduledAt: iso(now - 90 * 60 * 1000), deliveredAt: iso(now - 90 * 60 * 1000 + 1200), messageId: 'm2', targetSessionId: 's1' },
  ],
  'ended-one': [
    { scheduledAt: iso(now - 86400000), deliveredAt: iso(now - 86400000 + 130000), messageId: 'm4', targetSessionId: 's4' },
  ],
}

const calls = []
const remote = {
  $on: (name, listener) => { calls.push(['$on', name]); return () => calls.push(['$off', name]) },
  schedule: {
    async catalog() { calls.push(['catalog']); return { ok: true, value: tasks } },
    async history(request) {
      calls.push(['history', request.id, request.limit])
      return { ok: true, value: { id: request.id, records: histories[request.id] || [], earlierRecordsUnavailable: false, earlierRecordsPruned: false, retention: { days: 30, records: 200 } } }
    },
  },
}

// ------------------------------------------------------------- fake ctx ---

const registered = []
const ctx = {
  effect(fn) { const dispose = fn(); return typeof dispose === 'function' ? dispose : () => {} },
  on: (name, listener) => { calls.push(['on', name]); return () => {} },
  locale: {
    register: (ns, dicts) => {
      registered.push(['locale', ns, Object.keys(dicts)])
      return () => {}
    },
    bind: ns => key => {
      const dict = ns === 'automation.dashboard' ? moduleDicts[0] : {}
      return dict[key] === undefined ? '<<' + key + '>>' : dict[key]
    },
  },
  slots: {
    inject: (owner, callback) => {
      registered.push(['inject', owner])
      const dispose = callback()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    register: (options, component) => {
      registered.push(['register', options.name, options.key || options.id, options.order])
      return () => {}
    },
  },
  remoteAccess: { whenAccess: (action, callback) => { registered.push(['whenAccess', action]); for (const dispose of callback()) { /* keep */ } } },
  remote,
}

let moduleDicts = []
const originalRegister = ctx.locale.register
ctx.locale.register = (ns, dicts) => {
  moduleDicts = [dicts.zh, dicts.en]
  return originalRegister(ns, dicts)
}

const plugin = loaded.factory(requireStub)
console.log('inject:', JSON.stringify(plugin.inject))
plugin.apply(ctx)

console.log('\nregistrations:')
for (const row of registered) console.log(' ', JSON.stringify(row))

const mainRegistration = registered.find(row => row[0] === 'register' && row[1] === 'main')
const panelRegistration = registered.find(row => row[0] === 'register' && row[1] === 'sidebar.panellist')
if (!mainRegistration) throw new Error('no main panel registered')
if (!panelRegistration) throw new Error('no sidebar entry registered')
if (mainRegistration[2] !== 'automation-dashboard') throw new Error('unexpected main key')
if (panelRegistration[2] !== 'automation-dashboard') throw new Error('unexpected panel id')
if (panelRegistration[3] !== 20) throw new Error('unexpected order')
console.log('\nOK: main key + sidebar entry registered, order', panelRegistration[3])

// ---------------------------------------------------------- data loading ---

const snapshot = await (async () => {
  const injected = registered
  void injected
  // Reach loadSnapshot through the injected object the page receives.
  let injectedObject = null
  ctx.slots.register = (options, component) => {
    if (options.name === 'main') injectedObject = options.inject()
    return () => {}
  }
  plugin.apply({ ...ctx, remoteAccess: null })
  return injectedObject
})()

if (!snapshot || typeof snapshot.load !== 'function') throw new Error('injected load missing')
const snap = await snapshot.load()
console.log('\nsnapshot:', JSON.stringify({
  tasks: snap.tasks.length,
  records: snap.records.length,
  loadedAt: typeof snap.loadedAt,
}))
if (snap.tasks.length !== 5) throw new Error('expected 5 tasks')
if (snap.records.length !== 3) throw new Error('expected 3 receipts, got ' + snap.records.length)
if (!(snap.records[0].deliveredAt >= snap.records[1].deliveredAt)) throw new Error('records not newest-first')
console.log('history requests:', calls.filter(call => call[0] === 'history').length, 'limit', calls.find(call => call[0] === 'history')[2])

if (typeof snapshot.loadMetrics !== 'function') throw new Error('injected loadMetrics missing')
globalThis.fetch = async (url, options) => {
  calls.push(['metrics', url, JSON.parse(options.body).deliveries.length])
  return { ok: true, json: async () => ({ ok: true, metrics: [], read: null }) }
}
const metricResponse = await snapshot.loadMetrics(snap)
if (!Array.isArray(metricResponse.metrics)) throw new Error('loadMetrics did not return a metrics array')
const metricCall = calls.find(call => call[0] === 'metrics')
if (!metricCall || metricCall[1] !== '/api/automation-dashboard/metrics') throw new Error('metrics route missing')
if (metricCall[2] !== 3) throw new Error('metrics request should include current deliveries and capped history')

// -------------------------------------------------------------- render ----

function flatten(node, out = []) {
  if (node === null || node === undefined || node === false) return out
  if (Array.isArray(node)) { for (const child of node) flatten(child, out); return out }
  if (typeof node === 'object' && node.type !== undefined) {
    if (typeof node.type === 'function') {
      const rendered = node.type(node.props)
      return flatten(rendered, out)
    }
    out.push(node)
    for (const child of node.children) flatten(child, out)
    return out
  }
  out.push(String(node))
  return out
}

function renderComponent(component, props, seed) {
  hookSlots = seed || []
  hookIndex = 0
  return flatten(component(props))
}

const pageSeed = (snapValue, errorValue, busyValue, metricsValue, nowValue, recordTab, cliValue = null, crontabValue = null, tabValue = 'board') => [
  snapValue, errorValue, busyValue, metricsValue, tabValue, cliValue, crontabValue, nowValue,
  { current: true }, { current: 0 }, { current: null }, { current: null },
  { current: null }, { current: null }, { current: null },
  ...(recordTab === undefined ? [] : [recordTab]),
]

// The page needs its state slots pre-seeded: snapshot, error, busy, metrics, tab, cli, crontab, now, refs.
const pageProps = { t: snapshot.t, load: snapshot.load, subscribe: snapshot.subscribe }
const pageTree = renderComponent(
  findPage(),
  pageProps,
  pageSeed(snap, null, false, null, now),
)

function findPage() {
  let page = null
  ctx.slots.register = (options, component) => {
    if (options.name === 'main') page = component
    return () => {}
  }
  plugin.apply({ ...ctx, remoteAccess: null })
  if (page === null) throw new Error('page component not captured')
  return page
}

const text = pageTree.map(node => (node.type === undefined ? node : '')).filter(Boolean).join(' ')
console.log('\nrendered text fragments:', text.replace(/\s+/g, ' ').slice(0, 400))
const nodes = pageTree.filter(node => node.type !== undefined)
const classNames = nodes.map(node => node.props.className).filter(Boolean)
console.log('nodes:', nodes.length)
console.log('has stats:', classNames.includes('ds-stats'))
console.log('has rows:', classNames.filter(c => c === 'ds-row').length, 'tracks:', classNames.filter(c => c === 'ds-rowTrack').length)
console.log('lanes:', classNames.filter(c => c === 'tl-lane').length,
  'scans:', classNames.filter(c => c === 'tl-scan').length,
  'groups:', classNames.filter(c => c === 'tl-group').length)

if (!classNames.includes('ds-stats')) throw new Error('stats bar missing')
if (!classNames.includes('ds-mainGrid')) throw new Error('two-column workspace missing')
if (!classNames.includes('ds-topRow')) throw new Error('running/alerts row missing')
if (!classNames.includes('ds-recordsBody')) throw new Error('scrollable records body missing')
if (!nodes.some(node => typeof node.props.className === 'string' && node.props.className.includes('ds-taskAside'))) throw new Error('all-tasks aside missing')
if (classNames.filter(c => c === 'ds-row').length !== 1) throw new Error('expected only the running task row')
if (classNames.filter(c => c === 'ds-rowTrack').length !== 1) throw new Error('expected one running-row track')
if (!classNames.includes('tl-lane')) throw new Error('timeline lanes missing')
if (classNames.filter(c => c === 'tl-lane').length !== 2) throw new Error('expected the selected group to show its 2 lanes')
if (classNames.filter(c => c === 'tl-group').length !== 1) throw new Error('expected one selected timeline group')
const runTabs = nodes.filter(node => node.props.className === 'ds-rtab')
if (runTabs.length !== 3) throw new Error('expected today, month and unscheduled run-log tabs')
if (runTabs[0].props['data-on'] !== '1') throw new Error('first run-log tab should be selected by default')

const idleTree = renderComponent(findPage(), pageProps, pageSeed(snap, null, false, null, now, 'idle'))
const idleNodes = idleTree.filter(node => node.type !== undefined)
const idleTabs = idleNodes.filter(node => node.props.className === 'ds-rtab')
const idleOn = idleTabs.find(node => node.props['data-on'] === '1')
if (!idleOn || idleOn.children[0].children[0] !== '无排期 · 已暂停 / 已结束') throw new Error('unscheduled run-log tab did not activate')
if (idleNodes.filter(node => node.props.className === 'tl-lane').length !== 2) throw new Error('unscheduled tab should show its own two lanes')
if (idleNodes.some(node => node.props.className === 'tl-pt' && node.props['data-s'] === 'future')) throw new Error('unscheduled lanes must not claim future runs')

const allText = pageTree.map(node => (node.type === undefined ? node : (typeof node.children?.[0] === 'string' ? node.children[0] : ''))).join('|')
if (/<<[a-zA-Z]+>>/.test(JSON.stringify(pageTree.map(n => n.children)))) throw new Error('missing locale key in render')

// Cards: the left side only holds what is executing; the right list holds all.
const outerNodes = nodes.filter(node => node.props.className === 'ds-cardOuter ds-rowCard')
const cardNodes = nodes.filter(node => node.props.className === 'ds-card')
const byRow = row => outerNodes.filter(node => node.props['data-row'] === String(row))
console.log('\ncards:', cardNodes.map(node => node.props['data-status']).join(', '))
console.log('row 0:', byRow(0).map(node => node.props['data-card-id']).join(', ') || '(empty)')
console.log('row 1:', byRow(1).map(node => node.props['data-card-id']).join(', ') || '(empty)')
if (cardNodes.length !== 1) throw new Error('expected only the running card on the left')
if (outerNodes.length !== 1) throw new Error('expected no repeated running cards')
if (byRow(0).length !== 1) throw new Error('row 0 should hold exactly the running task')
if (byRow(0)[0].props['data-card-id'] !== 'deploy-check') throw new Error('row 0 holds the wrong task')
if (byRow(0)[0].props['data-running'] !== '1') throw new Error('row 0 card is not marked running')
if (byRow(1).length !== 0) throw new Error('the removed other-tasks row should not render')
const listRows = nodes.filter(node => node.props.className === 'ds-thRow')
const listIds = listRows.map(node => node.props['data-task-id'])
const listTones = listRows.map(node => node.props['data-tone'])
if (listIds.join(',') !== 'deploy-check,imsva,weekly-report,paused-one,ended-one') {
  throw new Error('right task list order is wrong: ' + listIds.join(','))
}
if (listTones.join(',') !== 'running,waiting,waiting,paused,ended') {
  throw new Error('right task list tones are wrong: ' + listTones.join(','))
}
console.log('OK: right task list includes all tasks, running first, then by next run')

const soonTree = renderComponent(findPage(), pageProps, pageSeed(snap, null, false, null, now + 100 * 60 * 1000))
const soonRows = soonTree.filter(node => node.type !== undefined).filter(node => node.props.className === 'ds-thRow')
const soonTones = soonRows.map(node => node.props['data-tone'])
if (soonTones.join(',') !== 'running,soon,waiting,paused,ended') {
  throw new Error('tasks inside the soon window should use the soon tone: ' + soonTones.join(','))
}
if (!soonRows.some(row => flatten(row).some(node => node.type !== undefined
  && node.props.className === 'ds-thStatus'
  && String(node.children[0]).includes('即将执行')))) {
  throw new Error('soon task label missing')
}
console.log('OK: waiting tasks within 30 minutes switch to the soon tone')

// Session-backed metrics: running elapsed, failed turns, efficiency, resource.
const metricResult = {
  metrics: [
    {
      key: 'deploy-check:m1', taskId: 'deploy-check', messageId: 'm1', sessionId: 's1', found: true,
      running: true, startedAt: now - 5 * 60 * 1000, endedAt: null, durationMs: null,
      outcome: 'running', steps: 2, apiCalls: 2, toolCalls: 1,
      tokens: { input: 100, output: 50, total: 150, cacheRead: 20, cacheWrite: 0, reasoning: 5 },
    },
    {
      key: 'ended-one:m4', taskId: 'ended-one', messageId: 'm4', sessionId: 's4', found: true,
      running: false, startedAt: now - 86400000, endedAt: now - 86400000 + 4000, durationMs: 4000,
      outcome: 'completed', steps: 1, apiCalls: 1, toolCalls: 0,
      tokens: { input: 60, output: 40, total: 100, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
    },
  ],
  read: null,
}
const metricTree = renderComponent(findPage(), pageProps, pageSeed(snap, null, false, metricResult, now))
const metricNodes = metricTree.filter(node => node.type !== undefined)
const metricText = metricTree.filter(node => node.type === undefined).join(' ')
if (!metricText.includes('已运行 5 分钟')) throw new Error('running elapsed missing')
if (!metricText.includes('4.0s')) throw new Error('average execution duration missing')
if (!metricText.includes('今日资源消耗')) throw new Error('today resource label missing')
if (!metricText.includes('150')) throw new Error('today token total missing')
if (metricText.includes('250')) throw new Error('yesterday token usage should not enter today total')
if (!metricText.includes('今日 API 调用 2')) throw new Error('today API call total missing')
if (metricNodes.some(node => node.props.className === 'ds-alert')) throw new Error('healthy turns should not raise alerts')
console.log('OK: session metrics feed elapsed time, average duration, tokens and API calls')

const failedResult = {
  metrics: [{
    key: 'deploy-check:m1', taskId: 'deploy-check', messageId: 'm1', sessionId: 's1', found: true,
    running: false, startedAt: now - 6000, endedAt: now - 1000, durationMs: 5000,
    outcome: 'error', steps: 1, apiCalls: 1, toolCalls: 0, tokens: null,
  }],
  read: null,
}
const failedMetricTree = renderComponent(findPage(), pageProps, pageSeed(snap, null, false, failedResult, now))
const failedMetricText = flatten(failedMetricTree).filter(node => node.type === undefined).join(' ')
if (!failedMetricText.includes('执行失败')) throw new Error('failed turn alert missing')
if (!failedMetricText.includes('目标会话 turn 执行失败')) throw new Error('failed turn alert detail missing')
const failedTaskNode = flatten(failedMetricTree).find(node => node.type !== undefined && node.props.className === 'ds-alertTask')
if (!failedTaskNode || failedTaskNode.children[0] !== '部署巡检') throw new Error('alert does not name the task')
console.log('OK: a failed target-session turn raises an alert')
const trackNode = nodes.find(node => node.props.className === 'ds-rowTrack')
if (!trackNode || !/translate3d\(0px,0,0\)/.test(trackNode.props.style.transform)) throw new Error('row track should start at offset 0')
const rowNodes = nodes.filter(node => node.props.className === 'ds-row')
if (rowNodes.length !== 1) throw new Error('expected one running row')
if (rowNodes.some(node => node.props['data-transition'] !== '0')) throw new Error('a row should be still on the first render')
if (rowNodes.some(node => node.props.style['--ds-row-step'] !== '280px')) throw new Error('row step variable missing')
if (classNames.filter(c => c === 'ds-rowLayer').length !== 1) throw new Error('expected one strip for the running row')
const viewportNodes = nodes.filter(node => node.props.className === 'ds-rowViewport')
if (viewportNodes.length !== 1) throw new Error('expected one row viewport')
for (const viewport of viewportNodes) {
  for (const handler of ['onPointerDown', 'onPointerMove', 'onPointerUp', 'onPointerCancel', 'onClickCapture']) {
    if (typeof viewport.props[handler] !== 'function') throw new Error('row viewport missing ' + handler)
  }
}
console.log('OK: row viewports expose pointer drag handlers')

// Timeline points: every state must come from real or derived data.
const pointNodes = nodes.filter(node => node.props.className === 'tl-pt')
const states = pointNodes.map(node => node.props['data-s'])
const counts = states.reduce((acc, state) => { acc[state] = (acc[state] || 0) + 1; return acc }, {})
console.log('timeline points:', pointNodes.length, JSON.stringify(counts))
if (pointNodes.length < 20) throw new Error('too few timeline points')
if (!counts.delivered) throw new Error('no delivered point (receipts not matched)')
if (!counts.future) throw new Error('no future point (rule not expanded)')
const lefts = pointNodes.map(node => parseFloat(node.props.style.left))
if (lefts.some(v => !Number.isFinite(v) || v < 0 || v > 100)) throw new Error('point outside its window')
const scan = nodes.find(node => node.props.className === 'tl-scan')
if (!scan || !/calc\(176px/.test(scan.props.style.left)) throw new Error('scan line missing')
console.log('scan line:', scan.props.style.left)

// Stat readouts.
const nums = nodes.filter(node => node.props.className && node.props.className.startsWith('ds-num'))
console.log('stat values:', nums.map(node => node.children.join('')).join(' | '))

// ------------------------------------------------------- empty + error ----

const emptyTree = renderComponent(findPage(), {
  t: snapshot.t,
  load: async () => ({ tasks: [], records: [], loadedAt: Date.now() }),
  subscribe: () => () => {},
}, pageSeed({ tasks: [], records: [], loadedAt: Date.now() }, null, false, null, now))
const emptyText = flatten(emptyTree).filter(node => node.type === undefined).join(' ')
if (!emptyText.includes('官方任务目录为空')) throw new Error('empty task placeholder missing')
if (!emptyText.includes('暂无送达记录')) throw new Error('empty record placeholder missing')
console.log('\nOK: empty placeholders render')

// First load must not claim an empty catalog, and a failed first read must not either.
const loadingTree = renderComponent(findPage(), pageProps, pageSeed(null, null, true, null, now))
const loadingText = flatten(loadingTree).filter(node => node.type === undefined).join(' ')
if (!loadingText.includes('正在通过官方 schedule RPC 读取任务')) throw new Error('loading block missing')
if (loadingText.includes('官方任务目录为空')) throw new Error('loading state wrongly claims an empty catalog')
console.log('OK: first-load block renders without an empty-catalog claim')

const failedTree = renderComponent(findPage(), pageProps, pageSeed(null, 'schedule/denied', false, null, now))
const failedText = flatten(failedTree).filter(node => node.type === undefined).join(' ')
if (!failedText.includes('读取官方任务数据失败')) throw new Error('failure block missing')
if (!failedText.includes('schedule/denied')) throw new Error('failure reason missing')
if (failedText.includes('官方任务目录为空')) throw new Error('failure state wrongly claims an empty catalog')
console.log('OK: failed first read shows the failure block, not an empty catalog')

const staleTree = renderComponent(findPage(), pageProps, pageSeed(snap, 'schedule/denied', false, null, now))
const staleText = flatten(staleTree).filter(node => node.type === undefined).join(' ')
if (!staleText.includes('下面是上一次成功读取的数据')) throw new Error('stale notice missing')
if (!staleText.includes('部署巡检')) throw new Error('stale read should keep the last data')
console.log('OK: failed refresh keeps the last data with a stale notice')

// Icon component at both sidebar sizes.
for (const size of [16, 20, 24]) {
  const icon = flatten(findIcon()({ size, active: size === 24 }))
  const svg = icon.find(node => node.type === 'svg')
  if (!svg) throw new Error('icon did not render an svg')
  if (svg.props.width !== size || svg.props.height !== size) throw new Error('icon size not honored')
}
console.log('OK: sidebar icon honors size/active')

function findIcon() {
  let icon = null
  ctx.slots.register = (options, component) => {
    if (options.name === 'sidebar.panellist') icon = component
    return () => {}
  }
  plugin.apply({ ...ctx, remoteAccess: null })
  if (icon === null) throw new Error('icon component not captured')
  return icon
}

// --------------------------------------------------------------- locale ---

const zhDict = moduleDicts[0]
const enDict = moduleDicts[1]
const zhKeys = Object.keys(zhDict).sort()
const enKeys = Object.keys(enDict).sort()
if (zhKeys.join() !== enKeys.join()) throw new Error('zh/en key mismatch')
console.log('\nlocale keys:', zhKeys.length, 'balanced across zh/en')
console.log('style tags injected:', styles.length)
console.log('\nALL CHECKS PASSED')

// CLI task tab and crontab tab render with their own state.
const cliFixture = {
  tasks: [{
    id: 'cli-1', name: '日报采集', scriptPath: '/bin/echo', args: ['ok'], cwd: '/tmp', cwdWorkspaceId: 'w1',
    schedule: { kind: 'cron', expression: '*/5 * * * *' }, timeoutMs: 60000,
    condition: 'always', conditionRegex: '', target: { kind: 'session', sessionId: 's1', workspaceId: 'w1' }, reusePolicy: { kind: 'permanent' },
    promptTemplate: 'out {{stdout}}', paused: false, running: false,
    nextRunAt: now + 60000, lastRunAt: now - 1000, lastRunId: 'run-1',
    currentSessionId: null, currentSessionCreatedAt: null, createdAt: now,
  }, {
    id: 'cli-ttl', name: 'TTL 任务', scriptPath: '/bin/echo', args: [], cwd: '/tmp', cwdWorkspaceId: 'w1',
    schedule: { kind: 'cron', expression: '0 * * * *' }, timeoutMs: 60000,
    condition: 'always', conditionRegex: '', target: { kind: 'session', sessionId: 's-ttl', workspaceId: 'w1' },
    reusePolicy: { kind: 'ttl', days: 7, expiresAt: now - 86400000 },
    promptTemplate: 'out {{stdout}}', paused: false, running: false,
    nextRunAt: now + 3600000, lastRunAt: now - 2000, lastRunId: 'run-ttl',
    currentSessionId: null, currentSessionCreatedAt: null, createdAt: now - 8 * 86400000,
  }, {
    id: 'cli-new', name: '新建永久任务', scriptPath: '/bin/echo', args: [], cwd: '/tmp', cwdWorkspaceId: 'w1',
    schedule: { kind: 'cron', expression: '0 * * * *' }, timeoutMs: 60000,
    condition: 'always', conditionRegex: '', target: { kind: 'new_once', workspaceId: 'w1' }, reusePolicy: null,
    promptTemplate: 'out {{stdout}}', paused: false, running: false, nextRunAt: now + 3600000,
    currentSessionId: null, currentSessionCreatedAt: null, createdAt: now,
  }, {
    id: 'cli-new-ttl', name: '新建 TTL 任务', scriptPath: '/bin/echo', args: [], cwd: '/tmp', cwdWorkspaceId: 'w1',
    schedule: { kind: 'cron', expression: '0 * * * *' }, timeoutMs: 60000,
    condition: 'always', conditionRegex: '', target: { kind: 'new_once_ttl', ttlDays: 7, workspaceId: 'w1' }, reusePolicy: null,
    promptTemplate: 'out {{stdout}}', paused: false, running: false, nextRunAt: now + 3600000,
    currentSessionId: null, currentSessionCreatedAt: null, createdAt: now,
  }, {
    id: 'prompt-1', kind: 'prompt', name: '提示词任务', prompt: 'hello prompt',
    schedule: { kind: 'daily', time: '09:00' }, target: { kind: 'new_once', workspaceId: 'w1' },
    reusePolicy: null, paused: false, running: false, nextRunAt: now + 3600000,
    currentSessionId: null, currentSessionCreatedAt: null, createdAt: now,
  }],
  workspaces: [{ id: 'w1', title: '工作区 A', path: '/tmp' }],
  runs: [{
    id: 'run-1', taskId: 'cli-1', taskName: '日报采集', status: 'success', exitCode: 0,
    durationMs: 1000, startedAt: now - 2000, endedAt: now - 1000, stdout: 'ok', stderr: '',
    delivery: { status: 'delivered', messageId: 'm9', sessionId: 's1' },
  }],
  serverNow: now,
}
const cliTree = renderComponent(findPage(), pageProps, pageSeed(snap, null, false, null, now, undefined, cliFixture, null, 'cli'))
const cliText = flatten(cliTree).filter(node => node.type === undefined).join(' ')
if (!cliText.includes('日报采集') || !cliText.includes('新建任务')) throw new Error('CLI tab did not render')
if (!flatten(cliTree).some(node => node.type !== undefined && typeof node.props.className === 'string' && node.props.className.includes('ds-cliTask'))) throw new Error('CLI task row missing')
if (!cliText.includes('关联会话') || !cliText.includes('s1')) throw new Error('related session missing from CLI task')
if (!cliText.includes('新建并永久复用') || !cliText.includes('尚未创建')) throw new Error('creation modes are no longer visible')
if (!cliText.includes('新建并复用 7 天') || !cliText.includes('已到期，下次投递新建') || !cliText.includes('上次会话')) throw new Error('expired TTL task wording missing')
if (!cliText.includes('永久复用') || !cliText.includes('7 天轮换')) throw new Error('reuse policy labels missing')
if (!cliText.includes('新建会话')) throw new Error('new-session action missing from bound CLI task')
const cliFilters = cliTree.filter(node => node.type !== undefined && node.props.className === 'ds-cliFilter')
if (cliFilters.length !== 4 || cliFilters[0].props['data-on'] !== '1') throw new Error('CLI status filter tabs missing: ' + cliFilters.length + ' ' + cliFilters.map(node => node.props['data-on']).join(','))
console.log('OK: CLI task tab renders')

const promptTree = renderComponent(findPage(), pageProps, pageSeed(snap, null, false, null, now, undefined, cliFixture, null, 'prompt'))
const promptText = flatten(promptTree).filter(node => node.type === undefined).join(' ')
if (!promptText.includes('提示词任务')) throw new Error('Prompt task tab did not render')
if (!promptText.includes('每天')) throw new Error('Prompt task schedule did not render')
console.log('OK: prompt task tab renders')

const crontabFixture = {
  supported: true, enabled: true, watched: ['c1'],
  jobs: [{ id: 'c1', schedule: '*/5 * * * *', command: '/bin/echo hi', nextAt: now + 60000, watched: true }],
}
const crontabTree = renderComponent(findPage(), pageProps, pageSeed(snap, null, false, null, now, undefined, null, crontabFixture, 'crontab'))
const crontabText = flatten(crontabTree).filter(node => node.type === undefined).join(' ')
if (!crontabText.includes('Crontab 监控') || !crontabText.includes('/bin/echo hi')) throw new Error('Crontab tab did not render')
console.log('OK: Crontab tab renders selected schedule')

// Unified board includes a running CLI task in KPIs and both task lists.
const cliBoard = {
  tasks: [{ ...cliFixture.tasks[0], running: true, runStartedAt: now - 2 * 60 * 1000, nextRunAt: null, lastRunId: 'run-1' }],
  workspaces: cliFixture.workspaces,
  runs: cliFixture.runs,
  serverNow: now,
}
const unifiedTree = renderComponent(findPage(), pageProps, pageSeed(snap, null, false, null, now, undefined, cliBoard, null, 'board'))
const unifiedNodes = flatten(unifiedTree).filter(node => node.type !== undefined)
const unifiedText = flatten(unifiedTree).filter(node => node.type === undefined).join(' ')
if (!unifiedText.includes('日报采集')) throw new Error('CLI task missing from unified board')
if (!unifiedNodes.some(node => node.props.className === 'tl-src')) throw new Error('CLI task missing from timeline lanes')
if (!unifiedNodes.some(node => node.props.className === 'ds-thRow' && node.props['data-task-id'] === 'cli:cli-1')) {
  throw new Error('CLI task missing from all-task list')
}
if (!unifiedNodes.some(node => node.props.className === 'ds-cardOuter ds-rowCard' && node.props['data-card-id'] === 'cli:cli-1')) {
  throw new Error('running CLI task missing from running row')
}
const kpiValues = unifiedNodes.filter(node => node.props.className === 'ds-kpiValue').map(node => node.children[0])
if (kpiValues[0] !== '6' || kpiValues[1] !== '2') throw new Error('unified KPIs are wrong: ' + kpiValues.join(','))
console.log('OK: unified board includes CLI tasks in KPIs and lists')
