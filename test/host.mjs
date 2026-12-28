/**
 * Host metrics route smoke test: fake a target Session log and prove the
 * turn/step/usage aggregation reports real durations, outcomes, and tokens.
 */
import { createMetricsRouteHandler } from '../index.js'

function request(body) {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(JSON.stringify(body))
    },
  }
}

function response() {
  return {
    statusCode: 0,
    headers: {},
    body: null,
    setHeader(name, value) { this.headers[name.toLowerCase()] = value },
    end(text) { this.body = JSON.parse(text) },
  }
}

function event(seq, type, time, data) {
  return { seq, type, time, data }
}

const events = [
  event(1, 'turn/start', 1000, { turn: 1 }),
  event(2, 'user/message', 1000, { id: 'm1', role: 'user', content: [], source: { kind: 'schedule' } }),
  event(3, 'step/start', 1100, { turn: 1, step: 1 }),
  event(4, 'assistant/attempt', 1200, { turn: 1, step: 1, stream: [] }),
  event(5, 'assistant/message', 3000, { turn: 1, step: 1, message: {}, stream: [], usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, cacheReadTokens: 2 } }),
  event(6, 'step/end', 4000, { turn: 1, step: 1 }),
  event(7, 'turn/end', 5000, { turn: 1, reason: { kind: 'error', error: { message: 'provider-failed' } } }),
]

const handler = createMetricsRouteHandler({
  get(key) {
    if (key !== 'sessionQuery') return undefined
    return { async readSession() { return { events } } }
  },
})

const res = response()
await handler(request({ deliveries: [{ key: 't1:m1', taskId: 't1', sessionId: 's1', messageId: 'm1', title: 'failing task' }] }), res, {})
if (res.statusCode !== 200 || !res.body.ok) throw new Error('metrics route failed: ' + JSON.stringify(res.body))
const metric = res.body.metrics[0]
if (!metric.found || metric.outcome !== 'error') throw new Error('failed turn not reported: ' + JSON.stringify(metric))
if (metric.durationMs !== 4000) throw new Error('turn duration is wrong: ' + metric.durationMs)
if (metric.steps !== 1 || metric.apiCalls !== 2) throw new Error('step/api counts are wrong: ' + JSON.stringify(metric))
if (!metric.tokens || metric.tokens.total !== 15 || metric.tokens.input !== 10 || metric.tokens.output !== 5) {
  throw new Error('token aggregation is wrong: ' + JSON.stringify(metric.tokens))
}

const running = createMetricsRouteHandler({
  get(key) {
    if (key !== 'sessionQuery') return undefined
    return {
      async readSession() {
        return { events: events.slice(0, 4) }
      },
    }
  },
})
const runningRes = response()
await recordingProxy(running, runningRes)
async function recordingProxy(fn, out) {
  await fn(request({ deliveries: [{ key: 't2:m2', taskId: 't2', sessionId: 's2', messageId: 'm1' }] }), out, {})
}
const runningMetric = runningRes.body.metrics[0]
if (!runningMetric.found || runningMetric.outcome !== 'running' || runningMetric.durationMs !== null) {
  throw new Error('running turn not reported: ' + JSON.stringify(runningMetric))
}
if (!runningMetric.startedAt || !Number.isFinite(runningMetric.elapsedMs)) throw new Error('running start/elapsed missing')

const missing = response()
await handler(request({ deliveries: [{ key: 't3:m3', taskId: 't3', sessionId: 's3', messageId: 'missing' }] }), missing, {})
if (missing.body.metrics[0].found !== false || missing.body.metrics[0].outcome !== 'not-found') {
  throw new Error('missing delivery should be marked not found')
}

console.log('OK: host target-session metrics route')
