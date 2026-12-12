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
})
