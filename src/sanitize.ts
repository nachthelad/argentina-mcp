import { z } from 'zod'

const MAX_URL_LENGTH = 2048

const ALLOWED_OFFICIAL_HOSTS = [
  'argentina.gob.ar',
  'boletinoficial.gob.ar',
  'boletinoficial.gov.ar',
  'infoleg.gob.ar',
  'infoleg.gov.ar',
  'infoleg.mecon.gov.ar',
  'bcra.gob.ar',
  'csjn.gov.ar',
  'normas.gba.gob.ar',
  'boletinoficial.gba.gob.ar',
  'tsjbaires.gob.ar',
  'buenosaires.gob.ar',
  'datos.gob.ar',
  'indec.gob.ar',
] as const

function isControlCode(code: number): boolean {
  return (
    code <= 0x1f
    || (code >= 0x7f && code <= 0x9f)
    || code === 0x200e
    || code === 0x200f
    || (code >= 0x202a && code <= 0x202e)
    || (code >= 0x2066 && code <= 0x2069)
    || code === 0xfeff
  )
}

function hasControlChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if (isControlCode(value.charCodeAt(index))) return true
  }
  return false
}

export function sanitizeText(value: string): string {
  let result = ''
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      result += ' '
    } else if (!isControlCode(code)) {
      result += value[index]
    }
  }
  return result.trim()
}

export function boundedText(maxLength: number, options: { min?: number } = {}) {
  const min = options.min ?? 0
  return z.string()
    .max(maxLength * 2)
    .transform(sanitizeText)
    .pipe(z.string().min(min).max(maxLength))
}

function matchesHost(hostname: string, allowed: string): boolean {
  return hostname === allowed || hostname.endsWith(`.${allowed}`)
}

export function sanitizeSourceUrl(
  value: string | null | undefined,
  options: { allowLicenseHost?: boolean } = {},
): string | null {
  if (typeof value !== 'string') return null
  if (value.length === 0 || value.length > MAX_URL_LENGTH || hasControlChars(value)) return null
  const parsed = URL.parse(value)
  if (!parsed) return null
  if (parsed.protocol !== 'https:') return null
  if (parsed.username !== '' || parsed.password !== '' || parsed.port !== '') return null
  const hostname = parsed.hostname.toLowerCase()
  if (ALLOWED_OFFICIAL_HOSTS.some((allowed) => matchesHost(hostname, allowed))) {
    return parsed.href
  }
  if (
    options.allowLicenseHost
    && hostname === 'creativecommons.org'
    && parsed.pathname.startsWith('/licenses/')
  ) {
    return parsed.href
  }
  return null
}

export const publicSourceUrl = z.url({ protocol: /^https$/ }).max(MAX_URL_LENGTH).nullable()

export const sanitizedSourceUrl = z.string().nullable().transform((value) => sanitizeSourceUrl(value))

export const sanitizedLicenseUrl = z.string().nullable().transform((value) => (
  sanitizeSourceUrl(value, { allowLicenseHost: true })
))
