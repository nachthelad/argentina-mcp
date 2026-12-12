import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { createCalendarClient } from '../src/calendar-client.js'
import { createIndexClient } from '../src/index-client.js'
import { createApp, SERVER_INFO } from '../src/index.js'
import { sanitizeSourceUrl, sanitizeText } from '../src/sanitize.js'
import { readTool } from '../src/tools.js'

const mcpHeaders = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
}

describe('error shaping', () => {
  it('shapes unexpected errors in readTool with a request id and never leaks stack, URL, or headers', async () => {
    const logError = vi.fn()
    const secret = 'secret-header-value-98765'
    const upstreamUrl = 'https://private-upstream.internal/v1/secret?key=abc'

    const result = await readTool(async () => {
      const error = new TypeError(`Failed fetching ${upstreamUrl} with X-Internal-API-Key: ${secret}`)
      error.stack = `TypeError: boom\n    at secretFrame (/app/src/internal.ts:42:9)\n    ${upstreamUrl}`
      throw error
    }, { requestId: 'req-tool-123', logError })

    expect('isError' in result && result.isError).toBe(true)
    const rawText = result.content[0]?.text ?? ''
    expect(rawText).not.toContain(secret)
    expect(rawText).not.toContain(upstreamUrl)
    expect(rawText).not.toContain('secretFrame')
    expect(rawText).not.toContain('/app/src/')
    const parsed = JSON.parse(rawText)
    expect(parsed.error).toEqual({
      code: 'internal_error',
      message: 'An unexpected error occurred while processing the request. Reference: req-tool-123',
      request_id: 'req-tool-123',
    })
    expect(logError).toHaveBeenCalledExactlyOnceWith({
      event: 'tool_error',
      request_id: 'req-tool-123',
      error_type: 'TypeError',
    })
  })

  it('shapes unexpected HTTP-layer errors via Hono onError without leaking stack or URLs', async () => {
    const logError = vi.fn()
    const secret = 'top-secret-token'
    const upstreamUrl = 'https://internal.secret.local/kv'
    const app = createApp({
      logError,
      retryAfter: async () => {
        throw new RangeError(`Boom talking to ${upstreamUrl} Authorization: Bearer ${secret}`)
      },
    })

    const response = await app.request('/mcp', {
      method: 'POST',
      headers: { ...mcpHeaders, 'x-vercel-id': 'vercel-err-456' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })

    expect(response.status).toBe(500)
    expect(response.headers.get('cache-control')).toBe('no-store')
    const text = await response.text()
    expect(text).not.toContain(secret)
    expect(text).not.toContain(upstreamUrl)
    expect(text).not.toContain('RangeError')
    expect(text).not.toContain('at ')
    expect(JSON.parse(text)).toEqual({
      jsonrpc: '2.0',
      error: { code: -32603, message: 'Internal error. Reference: vercel-err-456' },
      id: null,
    })
    expect(logError).toHaveBeenCalledExactlyOnceWith({
      event: 'request_error',
      request_id: 'vercel-err-456',
      error_type: 'RangeError',
    })
  })
})

describe('upstream sanitization', () => {
  it('strips C0/C1 control characters and bidi overrides from text', () => {
    expect(sanitizeText('Día\u0000 de\u001b[31m Mayo\r\n\t\u202eLey 27.399\u007f\ufeff')).toBe('Día de[31m Mayo   Ley 27.399')
  })

  it.each([
    ['https://www.argentina.gob.ar/normativa/nacional/ley-27399-281835/texto', false, true],
    ['https://www.boletinoficial.gob.ar/detalleAviso/primera/1/20260101', false, true],
    ['https://nuevaweb.boletinoficial.gob.ar/aviso', false, true],
    ['https://servicios.infoleg.gob.ar/infolegInternet/verNorma.do?id=1', false, true],
    ['https://www.bcra.gob.ar/consulta-feriados-bancarios-2026/', false, true],
    ['https://www.csjn.gov.ar/documentos/descargar?ID=159534', false, true],
    ['https://normas.gba.gob.ar/documentos/xkd1DiAB.html', false, true],
    ['https://boletinoficial.gba.gob.ar/secciones/14471/ver', false, true],
    ['https://www.tsjbaires.gob.ar/repositorio/decisiones/2025/AC_2025_064.pdf', false, true],
    ['https://datos.gob.ar/dataset/sspm-cer-uva-uvi', false, true],
    ['https://www.indec.gob.ar/indec/web/Nivel4-Tema-3-5-31', false, true],
    ['https://creativecommons.org/licenses/by/4.0/', true, true],
    ['https://creativecommons.org/licenses/by/4.0/', false, false],
    ['https://creativecommons.org/about/', true, false],
    ['http://www.argentina.gob.ar/feriados', false, false],
    ['javascript:alert(1)', false, false],
    ['https://argentina.gob.ar.evil.example/phish', false, false],
    ['https://notargentina.gob.ar/phish', false, false],
    ['https://argentina.gob.ar@evil.example/phish', false, false],
    ['https://www.argentina.gob.ar:8443/feriados', false, false],
    ['https://evil.example/payload', false, false],
    ['https://www.argentina.gob.ar/feriados\nInjected', false, false],
  ])('validates source_url %s (allowLicense=%s) -> allowed=%s', (url, allowLicenseHost, expectedAllowed) => {
    const result = sanitizeSourceUrl(url, { allowLicenseHost })
    if (expectedAllowed) {
      expect(result).toBe(url)
    } else {
      expect(result).toBeNull()
    }
  })

  it('sanitizes control chars and untrusted URLs in calendar and index tool responses, and rejects over-length upstream strings', async () => {
    const calendarFetch = vi.fn<typeof fetch>(async () => Response.json({
      year: 2026,
      jurisdiction: 'AR',
      count: 1,
      holidays: [{
        date: '2026-05-25',
        name: 'Día de la\u0000 Revolución\r\n\u202e de Mayo',
        type: 'inamovible',
        jurisdictions: ['AR'],
        calendars: ['general'],
        source_url: 'https://evil.example/phish',
        legal_reference: 'Ley\u0007 27.399',
      }],
      source_url: 'https://evil.example/root',
      legal_reference: 'Ley\t27.399\u001b',
      sources: [{ role: 'calendar', source_url: 'https://www.argentina.gob.ar/feriados', legal_reference: 'Ley 27.399' }],
    }))
    const indexFetch = vi.fn<typeof fetch>(async () => Response.json({
      code: 'UVA',
      frequency: 'daily',
      date: '2016-04-01',
      value: '14.05',
      importedAt: '2026-11-17T18:00:00.000Z',
      source: {
        organization: 'BCRA\u0000\u202e',
        publisher: 'SSPM',
        datasetUrl: 'https://evil.example/fake-dataset',
        license: 'CC BY 4.0',
        licenseUrl: 'https://evil.example/fake-license',
      },
    }))

    const app = createApp({
      calendarClient: createCalendarClient({ baseUrl: 'https://cal.example', secret: 's', fetch: calendarFetch }),
      indexClient: createIndexClient({ baseUrl: 'https://idx.example', secret: 's', fetch: indexFetch }),
    })

    const calRes = await app.request('/mcp', {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'list_holidays', arguments: { year: 2026, jurisdiction: 'AR' } },
      }),
    })
    expect(calRes.status).toBe(200)
    const calBody = await calRes.text()
    expect(calBody).not.toContain('evil.example')
    expect(calBody).not.toContain('\u202e')
    expect(calBody).toContain('Día de la Revolución   de Mayo')
    expect(calBody).toContain('"source_url":null')

    const idxRes = await app.request('/mcp', {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0', id: 2, method: 'tools/call',
        params: { name: 'get_index', arguments: { index: 'UVA', date: '2016-04-01' } },
      }),
    })
    expect(idxRes.status).toBe(200)
    const idxBody = await idxRes.text()
    expect(idxBody).not.toContain('evil.example')
    expect(idxBody).not.toContain('\u202e')
    expect(idxBody).toContain('"legal_reference":"BCRA"')
    expect(idxBody).toContain('"source_url":null')

    // Over-length upstream string fails schema validation into calendar_origin_invalid.
    const bloatedApp = createApp({
      calendarClient: createCalendarClient({
        baseUrl: 'https://cal.example',
        secret: 's',
        fetch: async () => Response.json({
          year: 2026, jurisdiction: 'AR', count: 1,
          holidays: [{
            date: '2026-05-25', name: 'A'.repeat(250), type: 'inamovible',
            jurisdictions: ['AR'], calendars: ['general'],
            source_url: 'https://www.argentina.gob.ar/feriados', legal_reference: 'Ley 27.399',
          }],
          source_url: 'https://www.argentina.gob.ar/feriados', legal_reference: 'Ley 27.399',
          sources: [{ role: 'calendar', source_url: 'https://www.argentina.gob.ar/feriados', legal_reference: 'Ley 27.399' }],
        }),
      }),
    })
    const bloatedRes = await bloatedApp.request('/mcp', {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0', id: 3, method: 'tools/call',
        params: { name: 'list_holidays', arguments: { year: 2026, jurisdiction: 'AR' } },
      }),
    })
    expect(await bloatedRes.text()).toContain('calendar_origin_invalid')
  })
})

describe('version consistency', () => {
  it('matches package.json, server.json, SERVER_INFO, and live MCP initialize serverInfo.version', async () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
    const serverJson = JSON.parse(readFileSync(new URL('../server.json', import.meta.url), 'utf8')) as { version: string }

    expect(pkg.version).toBe(serverJson.version)
    expect(SERVER_INFO.version).toBe(pkg.version)

    const app = createApp()
    const response = await app.request('/mcp', {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'version-check', version: '1.0.0' },
        },
      }),
    })
    expect(response.status).toBe(200)
    const body = await response.text()
    expect(body).toContain(`"version":"${pkg.version}"`)
  })
})
