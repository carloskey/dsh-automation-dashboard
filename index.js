/**
 * Host half of the automation dashboard bundle.
 *
 * The page still reads official tasks through the mounted `schedule` Remote,
 * but it also needs the target Session's own turn/step facts to show real
 * execution durations, failure reasons, and reportable token usage. This half
 * exposes one authenticated, page-only read route backed by `sessionQuery`.
 * Nothing in the official schedule service or task definitions is written.
 */
export const name = 'automation-dashboard'

/** Same-origin endpoint used by the dashboard client. */
export const METRICS_PATH = '/api/automation-dashboard/metrics'

const MAX_BODY_BYTES = 512 * 1024
const MAX_DELIVERIES = 300
const MAX_SESSIONS = 32
const SESSION_CACHE_MS = 15000
const SESSION_CACHE_MAX = 64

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

/** Register only the read-only page route; official schedule services are untouched. */
export function apply(ctx) {
  const handleMetrics = createMetricsRouteHandler(ctx)
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer', 'connection'], (sctx) => {
      sctx.effect(() => sctx.webServer.register({
        kind: 'exact',
        path: METRICS_PATH,
        handler: (req, res, peer) => handleMetrics(req, res, peer),
      }), `automation-dashboard: POST ${METRICS_PATH}`)
    })
  }
}
