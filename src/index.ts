import { Hono } from 'hono'
import { createMcpHandler } from 'mcp-handler'
import { createCalendarClient } from './calendar-client.js'
import { createIndexClient } from './index-client.js'
import { registerIndexTools } from './index-tools.js'
import { createRateLimiter } from './rate-limit.js'
import { registerCalendarTools } from './tools.js'

function jsonRpcError(code: number, message: string) {
  return { jsonrpc: '2.0' as const, error: { code, message }, id: null }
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
} = {}) {
  const app = new Hono()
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
    registerCalendarTools(server, calendarClient)
    registerIndexTools(server, indexClient)
  }, {
    serverInfo: { name: 'argentina-mcp', version: '0.2.1' },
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
    const body = new Uint8Array(await request.arrayBuffer())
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
