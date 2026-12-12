import fc from 'fast-check'
import { describe, expect, it, vi } from 'vitest'
import { createCalendarClient } from '../src/calendar-client.js'
import { createApp } from '../src/index.js'
import { createRateLimiter, normalizeIpForRateLimit } from '../src/rate-limit.js'

const headers = { 'x-vercel-forwarded-for': '203.0.113.1', 'x-vercel-id': 'vercel-test-id' }
const redis = { url: 'https://redis.example/', token: 'super-secret-redis-token', environment: 'preview' }
const discovery = {
  method: 'POST',
  headers: { ...headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
  body: JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } },
  }),
}

function makeRequest(ip?: string, extraHeaders: Record<string, string> = {}) {
  const reqHeaders: Record<string, string> = { 'x-vercel-id': 'vercel-test-id', ...extraHeaders }
  if (ip !== undefined) reqHeaders['x-vercel-forwarded-for'] = ip
  return new Request('https://mcp.example/mcp', { headers: reqHeaders })
}

describe('rate limiter', () => {
  it('counts per IP, caches blockedUntil without calling Redis, and allows after Retry-After elapses', async () => {
    let clock = 1_000_000
    const calls = new Map<string, number>()
    const redisFetch = vi.fn<typeof fetch>(async (_, init) => {
      const [command, script, , key, window] = JSON.parse(String(init?.body))
      expect(command).toBe('EVAL')
      expect(script).toContain('ttl == -1')
      expect(window).toBe(60)
      const count = (calls.get(key) ?? 0) + 1
      calls.set(key, count)
      return Response.json({ result: [count, 30] })
    })
    const retryAfter = createRateLimiter({
      ...redis,
      fetch: redisFetch,
      now: () => clock,
    })
    const app = createApp({ retryAfter })
    for (let index = 0; index < 59; index++) {
      expect(await retryAfter(makeRequest('203.0.113.1'))).toBeUndefined()
    }
    expect((await app.request('/mcp', discovery)).status).toBe(200)
    const rejected = await app.request('/mcp', discovery)
    expect(rejected.status).toBe(429)
    expect(rejected.headers.get('retry-after')).toBe('30')
    expect(redisFetch).toHaveBeenCalledTimes(61)

    // While blocked, subsequent requests must return 429 with remaining Retry-After without calling Redis.
    clock += 10_000
    const stillBlocked = await app.request('/mcp', discovery)
    expect(stillBlocked.status).toBe(429)
    expect(stillBlocked.headers.get('retry-after')).toBe('20')
    expect(redisFetch).toHaveBeenCalledTimes(61)

    // Another IP is unaffected.
    const other = { ...discovery, headers: { ...discovery.headers, 'x-vercel-forwarded-for': '203.0.113.2' } }
    expect((await app.request('/mcp', other)).status).toBe(200)
    expect(redisFetch).toHaveBeenCalledTimes(62)

    // Once blockedUntil elapses and the Redis window resets, requests succeed again.
    clock += 20_000
    calls.clear()
    expect((await app.request('/mcp', discovery)).status).toBe(200)
    expect(redisFetch).toHaveBeenCalledTimes(63)
  })

  it.each(['outage', 'timeout', 'bad_reply', 'missing_config'] as const)(
    'falls back to in-memory limiter on Redis %s, still returns 429 after 60 requests, and emits degraded log once per 60 s',
    async (failure) => {
      let clock = 2_000_000
      const warn = vi.fn()
      const limiterOptions = failure === 'missing_config'
        ? { environment: 'production', warn, now: () => clock }
        : {
            ...redis,
            warn,
            now: () => clock,
            fetch: async (_input: string | URL | Request, init?: RequestInit) => {
              if (failure === 'outage') return Response.json({}, { status: 503 })
              if (failure === 'bad_reply') return Response.json({ result: 'not-a-tuple' })
              const signal = init?.signal
              return new Promise<Response>((_, reject) => (
                signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
              ))
            },
          }
      const retryAfter = createRateLimiter(limiterOptions)
      const source_url = 'https://www.argentina.gob.ar/feriados'
      const upstream = vi.fn<typeof fetch>(async () => Response.json({
        date: '2026-02-13', jurisdiction: 'AR', calendar: 'general', is_business_day: true,
        reasons: [], source_url, legal_reference: null,
        sources: [{ role: 'calendar', source_url, legal_reference: null }],
      }))
      const calendarClient = createCalendarClient({
        baseUrl: 'https://origin.example', secret: 'fixture-token', fetch: upstream,
      })
      const app = createApp({ retryAfter, calendarClient })

      // First request succeeds (never fails closed) and logs degraded once.
      const first = await app.request('/mcp', {
        ...discovery,
        body: JSON.stringify({
          jsonrpc: '2.0', id: 2, method: 'tools/call',
          params: { name: 'is_business_day', arguments: { date: '2026-02-13', jurisdiction: 'AR', calendar: 'general' } },
        }),
      })
      expect(first.status).toBe(200)
      expect(upstream).toHaveBeenCalledOnce()

      // Requests 2..60 are allowed by the in-memory fallback.
      for (let index = 1; index < 60; index++) {
        expect(await retryAfter(makeRequest('203.0.113.1'))).toBeUndefined()
      }
      // 61st request is rate-limited in memory!
      const blocked = await retryAfter(makeRequest('203.0.113.1'))
      expect(blocked).toBeGreaterThanOrEqual(1)
      expect(blocked).toBeLessThanOrEqual(60)

      // Degraded log emitted only once during the 60 s window and leaks no secrets, URLs, or IPs.
      expect(warn).toHaveBeenCalledTimes(1)
      const logged = warn.mock.calls[0]?.[0]
      expect(logged).toEqual({
        event: 'rate_limiter_degraded',
        request_id: 'vercel-test-id',
        error_type: failure === 'timeout'
          ? 'TimeoutError'
          : failure === 'outage'
            ? 'RedisHttpError'
            : failure === 'bad_reply'
              ? 'ZodError'
              : 'MissingRedisConfiguration',
        fallback: 'in_memory_fixed_window',
      })
      const serialized = JSON.stringify(logged)
      expect(serialized).not.toContain(redis.token)
      expect(serialized).not.toContain('redis.example')
      expect(serialized).not.toContain('203.0.113.1')

      // After 60 s, degraded log can emit again and window resets.
      clock += 60_000
      expect(await retryAfter(makeRequest('203.0.113.1'))).toBeUndefined()
      expect(warn).toHaveBeenCalledTimes(2)
    },
  )

  it('opens the circuit breaker after 3 consecutive Redis failures, skips Redis for 10 s, then probes and recovers', async () => {
    let clock = 5_000_000
    let redisHealthy = false
    const redisFetch = vi.fn<typeof fetch>(async () => {
      if (!redisHealthy) return Response.json({}, { status: 503 })
      return Response.json({ result: [1, 60] })
    })
    const warn = vi.fn()
    const retryAfter = createRateLimiter({ ...redis, fetch: redisFetch, warn, now: () => clock })

    // 3 consecutive failures trip the circuit breaker.
    for (let i = 0; i < 3; i++) {
      expect(await retryAfter(makeRequest('203.0.113.10'))).toBeUndefined()
    }
    expect(redisFetch).toHaveBeenCalledTimes(3)

    // During the next 10 s, Redis is skipped completely.
    clock += 5_000
    for (let i = 0; i < 10; i++) {
      expect(await retryAfter(makeRequest('203.0.113.10'))).toBeUndefined()
    }
    expect(redisFetch).toHaveBeenCalledTimes(3)

    // At 10 s, a single probe fails -> re-opens immediately for another 10 s.
    clock += 5_000
    expect(await retryAfter(makeRequest('203.0.113.10'))).toBeUndefined()
    expect(redisFetch).toHaveBeenCalledTimes(4)

    clock += 2_000
    expect(await retryAfter(makeRequest('203.0.113.10'))).toBeUndefined()
    expect(redisFetch).toHaveBeenCalledTimes(4)

    // At +10 s from last failed probe, Redis recovers and the circuit closes.
    redisHealthy = true
    clock += 8_000
    expect(await retryAfter(makeRequest('203.0.113.10'))).toBeUndefined()
    expect(redisFetch).toHaveBeenCalledTimes(5)

    // Subsequent calls hit Redis normally.
    expect(await retryAfter(makeRequest('203.0.113.10'))).toBeUndefined()
    expect(redisFetch).toHaveBeenCalledTimes(6)
  })

  it('enforces the 600 req/min per-instance global fallback cap and bounded map sweep', async () => {
    let clock = 9_000_000
    const retryAfter = createRateLimiter({
      environment: 'production',
      warn: vi.fn(),
      now: () => clock,
      maxFallbackEntries: 5,
    })

    // 10 distinct IPs × 60 requests = 600 allowed (also exercises bounded map eviction beyond 5 entries).
    for (let ip = 1; ip <= 10; ip++) {
      for (let req = 0; req < 60; req++) {
        expect(await retryAfter(makeRequest(`198.51.100.${ip}`))).toBeUndefined()
      }
    }
    // 601st request from a fresh IP hits the global 600/min cap.
    const globalBlocked = await retryAfter(makeRequest('198.51.100.99'))
    expect(globalBlocked).toBeGreaterThanOrEqual(1)
    expect(globalBlocked).toBeLessThanOrEqual(60)

    // After the 60 s window expires, expiry sweep clears old entries and traffic resumes.
    clock += 60_000
    expect(await retryAfter(makeRequest('198.51.100.99'))).toBeUndefined()
  })

  it.each([-1, -2, 0])('does not fail open when Redis returns TTL %i', async (ttl) => {
    const warn = vi.fn()
    let count = 60
    const retryAfter = createRateLimiter({
      ...redis,
      warn,
      fetch: async () => {
        count += 1
        return Response.json({ result: [count, ttl] })
      },
    })

    const blocked = await retryAfter(makeRequest('203.0.113.50'))
    expect(blocked).toBe(1)
    expect(warn).not.toHaveBeenCalled()
  })

  it('uses a shared unknown bucket limited to 20/min when IP is missing or invalid on Vercel', async () => {
    const counts = new Map<string, number>()
    const redisFetch = vi.fn<typeof fetch>(async (_, init) => {
      const [, , , key] = JSON.parse(String(init?.body))
      expect(key).toBe('argentina-mcp:production:request:unknown')
      const next = (counts.get(key) ?? 0) + 1
      counts.set(key, next)
      return Response.json({ result: [next, 45] })
    })
    const warn = vi.fn()
    const retryAfter = createRateLimiter({
      url: redis.url,
      token: redis.token,
      environment: 'production',
      fetch: redisFetch,
      warn,
    })

    // Missing header, invalid IP, and spoofed x-forwarded-for/x-real-ip all share the strict unknown bucket.
    for (let i = 0; i < 10; i++) {
      expect(await retryAfter(makeRequest(undefined, { 'x-forwarded-for': '1.2.3.4', 'x-real-ip': '5.6.7.8' }))).toBeUndefined()
    }
    for (let i = 0; i < 10; i++) {
      expect(await retryAfter(makeRequest('not-an-ip'))).toBeUndefined()
    }
    expect(await retryAfter(makeRequest(undefined))).toBe(45)
    expect(warn).not.toHaveBeenCalled()

    // Also enforces 20/min in degraded in-memory fallback when Redis is unavailable.
    const fallbackLimiter = createRateLimiter({ environment: 'production', warn: vi.fn() })
    for (let i = 0; i < 20; i++) {
      expect(await fallbackLimiter(makeRequest(undefined))).toBeUndefined()
    }
    expect(await fallbackLimiter(makeRequest('garbage'))).toBeGreaterThanOrEqual(1)
  })

  it('groups IPv6 addresses by /64 and maps IPv4-mapped IPv6 to IPv4 (property test)', async () => {
    const groupArb = fc.integer({ min: 0, max: 0xffff })
    const ipv4Octet = fc.integer({ min: 0, max: 255 })

    // Property 1: Any two IPv6 addresses with the same /64 prefix share the exact same bucket.
    fc.assert(fc.property(
      fc.tuple(groupArb, groupArb, groupArb, groupArb).filter(([g0, g1, g2, g3]) => !(g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0)),
      fc.tuple(groupArb, groupArb, groupArb, groupArb),
      fc.tuple(groupArb, groupArb, groupArb, groupArb),
      (prefix, hostA, hostB) => {
        const addrA = [...prefix, ...hostA].map((g) => g.toString(16)).join(':')
        const addrB = [...prefix, ...hostB].map((g) => g.toString(16).padStart(4, '0').toUpperCase()).join(':')
        expect(normalizeIpForRateLimit(addrA)).toBe(normalizeIpForRateLimit(addrB))
        expect(normalizeIpForRateLimit(addrA)).toMatch(/^[0-9a-f]{4}(?::[0-9a-f]{4}){3}\/64$/)
      },
    ), { numRuns: 100 })

    // Property 2: Different /64 prefixes produce distinct keys.
    fc.assert(fc.property(
      fc.tuple(groupArb, groupArb, groupArb, groupArb),
      fc.tuple(groupArb, groupArb, groupArb, groupArb),
      ([a0, a1, a2, a3], [b0, b1, b2, b3]) => {
        fc.pre(a0 !== b0 || a1 !== b1 || a2 !== b2 || a3 !== b3)
        const addrA = [a0, a1, a2, a3, 0, 0, 0, 1].map((g) => g.toString(16)).join(':')
        const addrB = [b0, b1, b2, b3, 0, 0, 0, 1].map((g) => g.toString(16)).join(':')
        expect(normalizeIpForRateLimit(addrA)).not.toBe(normalizeIpForRateLimit(addrB))
      },
    ), { numRuns: 100 })

    // Property 3: IPv4-mapped IPv6 (dotted, expanded, and hex forms) matches plain IPv4.
    fc.assert(fc.property(
      fc.tuple(ipv4Octet, ipv4Octet, ipv4Octet, ipv4Octet),
      ([a, b, c, d]) => {
        const ipv4 = `${a}.${b}.${c}.${d}`
        const dottedMapped = `::ffff:${ipv4}`
        const expandedMapped = `0:0:0:0:0:ffff:${ipv4}`
        const hexMapped = `::FFFF:${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`
        expect(normalizeIpForRateLimit(dottedMapped)).toBe(ipv4)
        expect(normalizeIpForRateLimit(expandedMapped)).toBe(ipv4)
        expect(normalizeIpForRateLimit(hexMapped)).toBe(ipv4)
      },
    ), { numRuns: 100 })

    // End-to-end check: rotating lower 64 bits hits the same 60/min bucket.
    const limiter = createRateLimiter({ environment: 'production', warn: vi.fn() })
    for (let i = 1; i <= 60; i++) {
      expect(await limiter(makeRequest(`2001:db8:abcd:0001::${i.toString(16)}`))).toBeUndefined()
    }
    expect(await limiter(makeRequest('2001:0db8:abcd:1:ffff:ffff:ffff:ffff'))).toBeGreaterThanOrEqual(1)
  })
})
