import { createHash, randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import { z } from 'zod'

const LIMIT = 60
const UNKNOWN_IP_LIMIT = 20
const GLOBAL_FALLBACK_LIMIT = 600
const WINDOW_SECONDS = 60
const WINDOW_MS = WINDOW_SECONDS * 1000
const REDIS_TIMEOUT_MS = 500
const CIRCUIT_FAILURE_THRESHOLD = 3
const CIRCUIT_OPEN_MS = 10_000
const DEGRADED_LOG_INTERVAL_MS = 60_000
const MAX_FALLBACK_ENTRIES = 10_000
const FALLBACK_NAME = 'in_memory_fixed_window'

const COUNT_REQUEST = `
local count = redis.call('INCR', KEYS[1])
local window = tonumber(ARGV[1])
local ttl = redis.call('TTL', KEYS[1])
if count == 1 or ttl == -1 then
  redis.call('EXPIRE', KEYS[1], window)
  ttl = window
elseif ttl <= 0 then
  ttl = 1
elseif ttl > window then
  ttl = window
end
return { count, ttl }
`

const counterResult = z.object({
  result: z.tuple([z.number().int().positive(), z.number().int()]),
})

export type RateLimitDegradedEvent = {
  event: 'rate_limiter_degraded'
  request_id: string
  error_type: string
  fallback: typeof FALLBACK_NAME
}

function expandIpv6(address: string): number[] | null {
  let normalized = address.toLowerCase()
  const lastColon = normalized.lastIndexOf(':')
  if (lastColon !== -1 && normalized.slice(lastColon + 1).includes('.')) {
    const ipv4Part = normalized.slice(lastColon + 1)
    if (isIP(ipv4Part) !== 4) return null
    const octets = ipv4Part.split('.').map(Number)
    if (octets.length !== 4 || octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
      return null
    }
    const [a, b, c, d] = octets as [number, number, number, number]
    const high = ((a << 8) | b).toString(16)
    const low = ((c << 8) | d).toString(16)
    normalized = `${normalized.slice(0, lastColon + 1)}${high}:${low}`
  }

  const halves = normalized.split('::')
  if (halves.length > 2) return null

  let rawGroups: string[]
  if (halves.length === 2) {
    const [leftRaw = '', rightRaw = ''] = halves
    const left = leftRaw ? leftRaw.split(':') : []
    const right = rightRaw ? rightRaw.split(':') : []
    const missing = 8 - left.length - right.length
    if (missing < 0) return null
    rawGroups = [...left, ...Array<string>(missing).fill('0'), ...right]
  } else {
    rawGroups = normalized.split(':')
  }

  if (rawGroups.length !== 8) return null
  const groups: number[] = []
  for (const part of rawGroups) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null
    groups.push(Number.parseInt(part, 16))
  }
  return groups
}

export function normalizeIpForRateLimit(address: string | undefined): string | null {
  if (!address) return null
  const trimmed = address.trim()
  const family = isIP(trimmed)
  if (family === 4) {
    return trimmed.split('.').map((octet) => String(Number(octet))).join('.')
  }
  if (family === 6) {
    const groups = expandIpv6(trimmed)
    if (!groups) return null
    const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [
      number, number, number, number, number, number, number, number,
    ]
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
      return `${g6 >> 8}.${g6 & 0xff}.${g7 >> 8}.${g7 & 0xff}`
    }
    const prefix = [g0, g1, g2, g3].map((group) => group.toString(16).padStart(4, '0')).join(':')
    return `${prefix}/64`
  }
  return null
}

function resolveClientBucket(request: Request, environment: string | undefined): { ipKey: string; limit: number } {
  if (!environment) {
    return {
      ipKey: createHash('sha256').update('127.0.0.1').digest('hex'),
      limit: LIMIT,
    }
  }
  const raw = request.headers.get('x-vercel-forwarded-for')?.split(',')[0]?.trim()
  const normalized = normalizeIpForRateLimit(raw)
  if (!normalized) {
    return { ipKey: 'unknown', limit: UNKNOWN_IP_LIMIT }
  }
  return {
    ipKey: createHash('sha256').update(normalized).digest('hex'),
    limit: LIMIT,
  }
}

function remainingSeconds(resetAt: number, now: number): number {
  return Math.max(1, Math.ceil((resetAt - now) / 1000))
}

function setBounded<T>(
  map: Map<string, T>,
  key: string,
  value: T,
  now: number,
  maxEntries: number,
  getExpiry: (entry: T) => number,
) {
  if (!map.has(key) && map.size >= maxEntries) {
    for (const [entryKey, entryValue] of map) {
      if (getExpiry(entryValue) <= now) map.delete(entryKey)
    }
    if (map.size >= maxEntries) {
      const oldestKey = map.keys().next().value
      if (oldestKey !== undefined) map.delete(oldestKey)
    }
  }
  map.set(key, value)
}

export function createRateLimiter(options: {
  url?: string
  token?: string
  environment?: string
  fetch?: typeof fetch
  warn?: (event: RateLimitDegradedEvent) => void
  now?: () => number
  maxFallbackEntries?: number
}) {
  const send = options.fetch ?? fetch
  const warn = options.warn ?? ((event) => console.warn(JSON.stringify(event)))
  const now = options.now ?? Date.now
  const maxFallbackEntries = options.maxFallbackEntries ?? MAX_FALLBACK_ENTRIES

  const blockedUntil = new Map<string, number>()
  const fallbackBuckets = new Map<string, { count: number; resetAt: number }>()
  const globalWindow = { count: 0, resetAt: 0 }

  let consecutiveFailures = 0
  let circuitOpenUntil = 0
  let probeInFlight = false
  let lastErrorType = 'CircuitOpen'
  let lastDegradedLogAt: number | undefined

  function maybeWarnDegraded(requestId: string, errorType: string, timestamp: number) {
    if (lastDegradedLogAt === undefined || timestamp - lastDegradedLogAt >= DEGRADED_LOG_INTERVAL_MS) {
      lastDegradedLogAt = timestamp
      warn({
        event: 'rate_limiter_degraded',
        request_id: requestId,
        error_type: errorType,
        fallback: FALLBACK_NAME,
      })
    }
  }

  function consumeFallback(ipKey: string, limit: number, timestamp: number): number | undefined {
    const existing = fallbackBuckets.get(ipKey)
    if (existing && existing.resetAt > timestamp && existing.count >= limit) {
      return remainingSeconds(existing.resetAt, timestamp)
    }
    if (timestamp >= globalWindow.resetAt) {
      globalWindow.count = 0
      globalWindow.resetAt = timestamp + WINDOW_MS
    }
    if (globalWindow.count >= GLOBAL_FALLBACK_LIMIT) {
      return remainingSeconds(globalWindow.resetAt, timestamp)
    }
    globalWindow.count += 1
    if (existing && existing.resetAt > timestamp) {
      existing.count += 1
    } else {
      setBounded(
        fallbackBuckets,
        ipKey,
        { count: 1, resetAt: timestamp + WINDOW_MS },
        timestamp,
        maxFallbackEntries,
        (entry) => entry.resetAt,
      )
    }
    return undefined
  }

  function recordRedisFailure(requestId: string, errorType: string, timestamp: number) {
    consecutiveFailures += 1
    lastErrorType = errorType
    if (consecutiveFailures >= CIRCUIT_FAILURE_THRESHOLD) {
      circuitOpenUntil = timestamp + CIRCUIT_OPEN_MS
    }
    maybeWarnDegraded(requestId, errorType, timestamp)
  }

  return async function retryAfter(request: Request): Promise<number | undefined> {
    if (!options.url || !options.token) {
      if (!options.environment) return undefined
    }

    const requestId = request.headers.get('x-vercel-id') ?? randomUUID()
    const { ipKey, limit } = resolveClientBucket(request, options.environment)
    const startedAt = now()

    const cachedBlockUntil = blockedUntil.get(ipKey)
    if (cachedBlockUntil !== undefined) {
      if (cachedBlockUntil > startedAt) {
        return remainingSeconds(cachedBlockUntil, startedAt)
      }
      blockedUntil.delete(ipKey)
    }

    if (startedAt < circuitOpenUntil || probeInFlight) {
      maybeWarnDegraded(requestId, lastErrorType, startedAt)
      return consumeFallback(ipKey, limit, startedAt)
    }

    if (!options.url || !options.token) {
      recordRedisFailure(requestId, 'MissingRedisConfiguration', startedAt)
      return consumeFallback(ipKey, limit, startedAt)
    }

    const isProbe = consecutiveFailures >= CIRCUIT_FAILURE_THRESHOLD
    if (isProbe) probeInFlight = true
    try {
      const key = `argentina-mcp:${options.environment ?? 'local'}:request:${ipKey}`
      const response = await send(options.url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${options.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(['EVAL', COUNT_REQUEST, 1, key, WINDOW_SECONDS]),
        signal: AbortSignal.timeout(REDIS_TIMEOUT_MS),
        redirect: 'error',
        cache: 'no-store',
      })
      if (!response.ok) throw new Error('RedisHttpError')
      const { result: [count, ttl] } = counterResult.parse(await response.json())
      const completedAt = now()
      consecutiveFailures = 0
      circuitOpenUntil = 0
      lastErrorType = 'CircuitOpen'
      const retrySeconds = Math.max(1, Math.min(WINDOW_SECONDS, ttl))
      if (count > limit) {
        setBounded(
          blockedUntil,
          ipKey,
          completedAt + retrySeconds * 1000,
          completedAt,
          maxFallbackEntries,
          (until) => until,
        )
        return retrySeconds
      }
      return undefined
    } catch (error) {
      const completedAt = now()
      const errorType = error instanceof Error && error.message === 'RedisHttpError'
        ? 'RedisHttpError'
        : error instanceof Error
          ? error.name
          : 'UnknownError'
      recordRedisFailure(requestId, errorType, completedAt)
      return consumeFallback(ipKey, limit, completedAt)
    } finally {
      if (isProbe) probeInFlight = false
    }
  }
}
