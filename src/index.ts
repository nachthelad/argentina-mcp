import { randomUUID } from 'node:crypto'
import { Hono } from 'hono'
import { createMcpHandler } from 'mcp-handler'
import packageJson from '../package.json' with { type: 'json' }
import { createCalendarClient } from './calendar-client.js'
import { createIndexClient } from './index-client.js'
import { registerIndexTools } from './index-tools.js'
import { createRateLimiter } from './rate-limit.js'
import { defaultLogError, registerCalendarTools, type ErrorLogger } from './tools.js'

const MAX_MCP_BODY_BYTES = 32 * 1024
const DEFAULT_BODY_READ_TIMEOUT_MS = 5000

export const SERVER_INFO = {
  name: 'argentina-mcp',
  version: packageJson.version,
} as const

type BodyReadResult =
  | { ok: true; body: Uint8Array<ArrayBuffer> }
  | { ok: false; reason: 'too_large' | 'timeout' }

function jsonRpcError(code: number, message: string) {
  return { jsonrpc: '2.0' as const, error: { code, message }, id: null }
}

async function readBodyWithinLimit(
  request: Request,
  maxBytes: number,
  timeoutMs: number,
): Promise<BodyReadResult> {
  const declared = Number(request.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    await request.body?.cancel().catch(() => {})
    return { ok: false, reason: 'too_large' }
  }
  if (!request.body) return { ok: true, body: new Uint8Array(0) }

  const reader = request.body.getReader()
  const signal = AbortSignal.timeout(timeoutMs)
  let timedOut = false
  let cancelPromise: Promise<void> | undefined
  const onAbort = () => {
    timedOut = true
    cancelPromise = reader.cancel(signal.reason).catch(() => {})
  }
  signal.addEventListener('abort', onAbort, { once: true })

  const chunks: Uint8Array[] = []
  let received = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (timedOut || signal.aborted) {
        await (cancelPromise ?? reader.cancel(signal.reason).catch(() => {}))
        return { ok: false, reason: 'timeout' }
      }
      if (done) break
      received += value.byteLength
      if (received > maxBytes) {
        await reader.cancel().catch(() => {})
        return { ok: false, reason: 'too_large' }
      }
      chunks.push(value)
    }
  } catch (error) {
    if (timedOut || signal.aborted) {
      await (cancelPromise ?? reader.cancel(signal.reason).catch(() => {}))
      return { ok: false, reason: 'timeout' }
    }
    throw error
  } finally {
    signal.removeEventListener('abort', onAbort)
    reader.releaseLock()
  }
  const body = new Uint8Array(received)
  let offset = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { ok: true, body }
}

function isJsonArray(bytes: Uint8Array) {
  if (bytes.byteLength === 0) return false
  try {
    return Array.isArray(JSON.parse(new TextDecoder().decode(bytes)))
  } catch {
    return false
  }
}

export function createApp(options: {
  calendarClient?: ReturnType<typeof createCalendarClient>
  indexClient?: ReturnType<typeof createIndexClient>
  retryAfter?: ReturnType<typeof createRateLimiter>
  bodyReadTimeoutMs?: number
  logError?: ErrorLogger
} = {}) {
  const app = new Hono()
  const bodyReadTimeoutMs = options.bodyReadTimeoutMs ?? DEFAULT_BODY_READ_TIMEOUT_MS
  const logError = options.logError ?? defaultLogError
  const calendarClient = options.calendarClient ?? createCalendarClient({
    baseUrl: process.env.FERIADOS_API_BASE_URL,
    secret: process.env.FERIADOS_API_INTERNAL_SECRET,
  })
  const indexClient = options.indexClient ?? createIndexClient({
    baseUrl: process.env.INDICES_API_BASE_URL,
    secret: process.env.INDICES_API_INTERNAL_SECRET,
  })
  const retryAfter = options.retryAfter ?? createRateLimiter({
    url: process.env.KV_REST_API_URL,
    token: process.env.KV_REST_API_TOKEN,
    environment: process.env.VERCEL_ENV,
  })
  const handler = createMcpHandler((server) => {
    registerCalendarTools(server, calendarClient, { logError })
    registerIndexTools(server, indexClient, { logError })
  }, {
    serverInfo: SERVER_INFO,
  })

  app.onError((error, context) => {
    const requestId = context.req.header('x-vercel-id') ?? randomUUID()
    const errorType = error instanceof Error ? error.name : 'UnknownError'
    logError({ event: 'request_error', request_id: requestId, error_type: errorType })
    return context.json(
      jsonRpcError(-32603, `Internal error. Reference: ${requestId}`),
      500,
      { 'Cache-Control': 'no-store' },
    )
  })

  app.get('/health', (context) => context.json({ status: 'ok' }))
  app.all('/mcp', async (context) => {
    const request = context.req.raw
    if (request.method !== 'POST') {
      return context.json(jsonRpcError(-32000, 'Method not allowed.'), 405, {
        Allow: 'POST',
        'Cache-Control': 'no-store',
      })
    }
    const origin = request.headers.get('origin')
    if (origin && origin !== new URL(request.url).origin) {
      return context.json({ error: 'invalid_origin' }, 403)
    }
    const seconds = await retryAfter(request)
    if (seconds !== undefined) {
      return context.json({ error: 'rate_limit_exceeded' }, 429, {
        'Retry-After': String(seconds),
        'Cache-Control': 'no-store',
      })
    }
    const read = await readBodyWithinLimit(request, MAX_MCP_BODY_BYTES, bodyReadTimeoutMs)
    if (!read.ok) {
      if (read.reason === 'timeout') {
        return context.json(
          jsonRpcError(-32000, 'Request Timeout: Request body read timed out.'),
          408,
          { 'Cache-Control': 'no-store' },
        )
      }
      return context.json(
        jsonRpcError(-32000, `Payload Too Large: Request body must not exceed ${MAX_MCP_BODY_BYTES} bytes.`),
        413,
        { 'Cache-Control': 'no-store' },
      )
    }
    const { body } = read
    if (isJsonArray(body)) {
      return context.json(
        jsonRpcError(-32600, 'Invalid Request: JSON-RPC batch requests are not supported.'),
        400,
        { 'Cache-Control': 'no-store' },
      )
    }
    return handler(new Request(request.url, {
      method: request.method,
      headers: request.headers,
      body,
      signal: request.signal,
    }))
  })
  return app
}

export default createApp()
