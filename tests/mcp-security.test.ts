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

describe('/mcp transport security', () => {
  it('rejects JSON-RPC batch arrays on /mcp before invoking tools', async () => {
    const upstream = calendarFixture()
    const app = createApp({
      calendarClient: createCalendarClient({
        baseUrl: 'https://origin.example/',
        secret: 'fixture-secret',
        fetch: upstream,
      }),
      retryAfter: async () => undefined,
    })

    const response = await app.request('/mcp', {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify([toolCallPayload(1), toolCallPayload(2)]),
    })

    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({
      jsonrpc: '2.0',
      error: { code: -32600 },
      id: null,
    })
    expect(upstream).not.toHaveBeenCalled()
  })

  it('rejects empty JSON-RPC batch arrays on /mcp', async () => {
    const upstream = calendarFixture()
    const app = createApp({
      calendarClient: createCalendarClient({
        baseUrl: 'https://origin.example/',
        secret: 'fixture-secret',
        fetch: upstream,
      }),
      retryAfter: async () => undefined,
    })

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

  it.each(['GET', 'DELETE', 'PUT'])('returns 405 for %s /mcp without calling rate limiter', async (method) => {
    const retryAfter = vi.fn(async () => undefined)
    const app = createApp({ retryAfter })

    const response = await app.request('/mcp', { method })

    expect(response.status).toBe(405)
    expect(response.headers.get('allow')).toBe('POST')
    expect(retryAfter).not.toHaveBeenCalled()
  })

  it('still serves single JSON-RPC tool calls on POST /mcp', async () => {
    const upstream = calendarFixture()
    const app = createApp({
      calendarClient: createCalendarClient({
        baseUrl: 'https://origin.example/',
        secret: 'fixture-secret',
        fetch: upstream,
      }),
      retryAfter: async () => undefined,
    })

    const response = await app.request('/mcp', {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify(toolCallPayload(1)),
    })

    expect(response.status).toBe(200)
    expect(upstream).toHaveBeenCalledOnce()
  })

  it('rejects oversized /mcp POST payloads with 413 when Content-Length exceeds limit', async () => {
    const upstream = calendarFixture()
    const app = createApp({
      calendarClient: createCalendarClient({
        baseUrl: 'https://origin.example/',
        secret: 'fixture-secret',
        fetch: upstream,
      }),
      retryAfter: async () => undefined,
    })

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
    expect(upstream).not.toHaveBeenCalled()
  })

  it('rejects oversized streamed /mcp POST payloads with 413 without Content-Length and stops reading', async () => {
    const upstream = calendarFixture()
    const app = createApp({
      calendarClient: createCalendarClient({
        baseUrl: 'https://origin.example/',
        secret: 'fixture-secret',
        fetch: upstream,
      }),
      retryAfter: async () => undefined,
    })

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
    expect(upstream).not.toHaveBeenCalled()
  })
})
