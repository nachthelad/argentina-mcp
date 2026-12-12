import { describe, expect, it, vi } from 'vitest'
import { createCalendarClient } from '../src/calendar-client.js'
import { createApp } from '../src/index.js'

const law = 'https://www.argentina.gob.ar/normativa/nacional/ley-27399-281835/texto'
const mcpHeaders = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
}

function calendarFixture() {
  return vi.fn<typeof fetch>(async () => Response.json({
    date: '2026-03-23',
    jurisdiction: 'AR',
    calendar: 'general',
    is_business_day: true,
    reasons: [],
    source_url: law,
    legal_reference: 'Ley 27.399',
    sources: [{ role: 'calendar', source_url: law, legal_reference: 'Ley 27.399' }],
  }))
}

function toolCallPayload(id: number) {
  return {
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: {
      name: 'is_business_day',
      arguments: { date: '2026-03-23', jurisdiction: 'AR', calendar: 'general' },
    },
  }
}

function createTestApp(options: {
  upstream?: ReturnType<typeof calendarFixture>
  retryAfter?: (request: Request) => Promise<number | undefined>
  bodyReadTimeoutMs?: number
} = {}) {
  const upstream = options.upstream ?? calendarFixture()
  const retryAfter = options.retryAfter ?? vi.fn(async () => undefined)
  const app = createApp({
    calendarClient: createCalendarClient({
      baseUrl: 'https://origin.example/',
      secret: 'fixture-secret',
      fetch: upstream,
    }),
    retryAfter,
    bodyReadTimeoutMs: options.bodyReadTimeoutMs,
  })
  return { app, upstream, retryAfter }
}

describe('/mcp transport security', () => {
  it('rejects JSON-RPC batch arrays on /mcp before invoking tools and counts one rate-limit unit', async () => {
    const { app, upstream, retryAfter } = createTestApp()

    const response = await app.request('/mcp', {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify([toolCallPayload(1), toolCallPayload(2)]),
    })

    expect(response.status).toBe(400)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toMatchObject({
      jsonrpc: '2.0',
      error: { code: -32600 },
      id: null,
    })
    expect(retryAfter).toHaveBeenCalledOnce()
    expect(upstream).not.toHaveBeenCalled()
  })

  it('rejects empty JSON-RPC batch arrays on /mcp', async () => {
    const { app, upstream } = createTestApp()

    const response = await app.request('/mcp', {
      method: 'POST',
      headers: mcpHeaders,
      body: '[]',
    })

    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({
      jsonrpc: '2.0',
      error: { code: -32600 },
      id: null,
    })
    expect(upstream).not.toHaveBeenCalled()
  })

  it('rejects whitespace-prefixed and UTF-8 BOM-prefixed JSON-RPC batches with 400', async () => {
    const { app, upstream } = createTestApp()
    const rawBatch = JSON.stringify([toolCallPayload(1)])

    const whitespaceResponse = await app.request('/mcp', {
      method: 'POST',
      headers: mcpHeaders,
      body: `  \n\t ${rawBatch}`,
    })
    expect(whitespaceResponse.status).toBe(400)
    expect(await whitespaceResponse.json()).toMatchObject({
      jsonrpc: '2.0',
      error: { code: -32600 },
      id: null,
    })

    const bom = new Uint8Array([0xef, 0xbb, 0xbf])
    const encoded = new TextEncoder().encode(rawBatch)
    const withBom = new Uint8Array(bom.length + encoded.length)
    withBom.set(bom, 0)
    withBom.set(encoded, bom.length)

    const bomResponse = await app.request('/mcp', {
      method: 'POST',
      headers: mcpHeaders,
      body: withBom,
    })
    expect(bomResponse.status).toBe(400)
    expect(await bomResponse.json()).toMatchObject({
      jsonrpc: '2.0',
      error: { code: -32600 },
      id: null,
    })
    expect(upstream).not.toHaveBeenCalled()
  })

  it.each([
    ['invalid JSON', '{not-json'],
    ['a bare JSON string', '"hello"'],
    ['a bare JSON object', '{}'],
  ])('forwards %s to the MCP handler instead of treating it as a batch', async (_label, body) => {
    const { app, upstream } = createTestApp()

    const response = await app.request('/mcp', {
      method: 'POST',
      headers: mcpHeaders,
      body,
    })

    expect(response.status).toBe(400)
    const payload = await response.json()
    expect(payload).toMatchObject({
      jsonrpc: '2.0',
      error: { code: expect.any(Number), message: expect.any(String) },
    })
    expect(payload.error.message).not.toContain('batch')
    expect(upstream).not.toHaveBeenCalled()
  })

  it.each(['GET', 'DELETE', 'PUT', 'OPTIONS', 'HEAD', 'PATCH'])(
    'returns 405 for %s /mcp without calling rate limiter',
    async (method) => {
      const retryAfter = vi.fn(async () => undefined)
      const app = createApp({ retryAfter })

      const response = await app.request('/mcp', { method })

      expect(response.status).toBe(405)
      expect(response.headers.get('allow')).toBe('POST')
      expect(retryAfter).not.toHaveBeenCalled()
    },
  )

  it('returns 405 before checking Origin on a cross-origin GET /mcp', async () => {
    const retryAfter = vi.fn(async () => undefined)
    const app = createApp({ retryAfter })

    const response = await app.request('/mcp', {
      method: 'GET',
      headers: { origin: 'https://evil.example' },
    })

    expect(response.status).toBe(405)
    expect(response.headers.get('allow')).toBe('POST')
    expect(retryAfter).not.toHaveBeenCalled()
  })

  it('rejects cross-origin POST /mcp with 403 before rate limiter and allows same-origin POST', async () => {
    const { app, upstream, retryAfter } = createTestApp()

    const rejected = await app.request('http://localhost/mcp', {
      method: 'POST',
      headers: { ...mcpHeaders, origin: 'https://evil.example' },
      body: JSON.stringify(toolCallPayload(1)),
    })

    expect(rejected.status).toBe(403)
    expect(await rejected.json()).toEqual({ error: 'invalid_origin' })
    expect(retryAfter).not.toHaveBeenCalled()
    expect(upstream).not.toHaveBeenCalled()

    const allowed = await app.request('http://localhost/mcp', {
      method: 'POST',
      headers: { ...mcpHeaders, origin: 'http://localhost' },
      body: JSON.stringify(toolCallPayload(2)),
    })

    expect(allowed.status).toBe(200)
    expect(retryAfter).toHaveBeenCalledOnce()
    expect(upstream).toHaveBeenCalledOnce()
  })

  it('serves a single JSON-RPC body of exactly 32768 bytes and rejects 32769 bytes with 413', async () => {
    const { app, upstream, retryAfter } = createTestApp()
    const base = JSON.stringify(toolCallPayload(1))
    const exact = base + ' '.repeat(32768 - Buffer.byteLength(base))
    expect(Buffer.byteLength(exact)).toBe(32768)

    const atLimit = await app.request('/mcp', {
      method: 'POST',
      headers: { ...mcpHeaders, 'content-length': '32768' },
      body: exact,
    })
    expect(atLimit.status).toBe(200)
    expect(upstream).toHaveBeenCalledOnce()

    const overLimit = exact + ' '
    expect(Buffer.byteLength(overLimit)).toBe(32769)
    const rejected = await app.request('/mcp', {
      method: 'POST',
      headers: { ...mcpHeaders, 'content-length': '32769' },
      body: overLimit,
    })
    expect(rejected.status).toBe(413)
    expect(rejected.headers.get('cache-control')).toBe('no-store')
    expect(await rejected.json()).toMatchObject({
      jsonrpc: '2.0',
      error: { code: -32000 },
      id: null,
    })
    expect(retryAfter).toHaveBeenCalledTimes(2)
    expect(upstream).toHaveBeenCalledOnce()
  })

  it('rejects oversized /mcp POST payloads with 413 when Content-Length exceeds limit and consumes one rate-limit unit', async () => {
    const { app, upstream, retryAfter } = createTestApp()

    const oversized = JSON.stringify({
      ...toolCallPayload(1),
      padding: 'a'.repeat(32 * 1024 + 1),
    })
    const response = await app.request('/mcp', {
      method: 'POST',
      headers: { ...mcpHeaders, 'content-length': String(Buffer.byteLength(oversized)) },
      body: oversized,
    })

    expect(response.status).toBe(413)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toMatchObject({
      jsonrpc: '2.0',
      error: { code: -32000 },
      id: null,
    })
    expect(retryAfter).toHaveBeenCalledOnce()
    expect(upstream).not.toHaveBeenCalled()
  })

  it('rejects oversized streamed /mcp POST payloads with 413 without Content-Length and stops reading', async () => {
    const { app, upstream, retryAfter } = createTestApp()

    let chunksSent = 0
    const chunk = new Uint8Array(8 * 1024).fill(0x20)
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksSent += 1
        if (chunksSent <= 20) {
          controller.enqueue(chunk)
        } else {
          controller.close()
        }
      },
    })

    const request = new Request('http://localhost/mcp', {
      method: 'POST',
      headers: mcpHeaders,
      body: stream,
      duplex: 'half',
    } as RequestInit)

    const response = await app.request(request)

    expect(response.status).toBe(413)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(chunksSent).toBeLessThan(20)
    expect(retryAfter).toHaveBeenCalledOnce()
    expect(upstream).not.toHaveBeenCalled()
  })

  it('returns 429 before 413 or 400 when the rate limiter rejects the request', async () => {
    const retryAfter = vi.fn(async () => 42)
    const { app, upstream } = createTestApp({ retryAfter })

    const oversized = JSON.stringify({
      ...toolCallPayload(1),
      padding: 'a'.repeat(32 * 1024 + 1),
    })
    const oversizeResponse = await app.request('/mcp', {
      method: 'POST',
      headers: { ...mcpHeaders, 'content-length': String(Buffer.byteLength(oversized)) },
      body: oversized,
    })
    expect(oversizeResponse.status).toBe(429)
    expect(oversizeResponse.headers.get('retry-after')).toBe('42')

    const batchResponse = await app.request('/mcp', {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify([toolCallPayload(1), toolCallPayload(2)]),
    })
    expect(batchResponse.status).toBe(429)
    expect(batchResponse.headers.get('retry-after')).toBe('42')

    expect(retryAfter).toHaveBeenCalledTimes(2)
    expect(upstream).not.toHaveBeenCalled()
  })

  it('returns 408 and cancels the stream when body reading exceeds the injected deadline', async () => {
    vi.useFakeTimers()
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const controller = new AbortController()
      setTimeout(() => {
        controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))
      }, ms)
      return controller.signal
    })
    try {
      const { app, upstream } = createTestApp({ bodyReadTimeoutMs: 1200 })
      let cancelled = false
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"jsonrpc":"2.0"'))
        },
        cancel() {
          cancelled = true
        },
      })

      const request = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: mcpHeaders,
        body: stream,
        duplex: 'half',
      } as RequestInit)

      const pending = app.request(request)
      await vi.advanceTimersByTimeAsync(1199)
      expect(cancelled).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      const response = await pending

      expect(timeoutSpy).toHaveBeenCalledWith(1200)
      expect(response.status).toBe(408)
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(await response.json()).toMatchObject({
        jsonrpc: '2.0',
        error: { code: -32000, message: expect.stringMatching(/^Request Timeout:/) },
        id: null,
      })
      expect(cancelled).toBe(true)
      expect(upstream).not.toHaveBeenCalled()
    } finally {
      timeoutSpy.mockRestore()
      vi.useRealTimers()
    }
  })

  it('keeps single-message initialize, notifications/initialized (202), and tools/list working', async () => {
    const { app } = createTestApp()

    const init = await app.request('/mcp', {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'compat-test', version: '1.0.0' },
        },
      }),
    })
    expect(init.status).toBe(200)
    expect(await init.text()).toContain('"argentina-mcp"')

    const initialized = await app.request('/mcp', {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/initialized',
      }),
    })
    expect(initialized.status).toBe(202)

    const listed = await app.request('/mcp', {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
        params: {},
      }),
    })
    expect(listed.status).toBe(200)
    const listedText = await listed.text()
    expect(listedText).toContain('"is_business_day"')
    expect(listedText).toContain('"adjust_amount_by_index"')
  })
})
