import { z } from 'zod'
import { boundedText, publicSourceUrl, sanitizedLicenseUrl, sanitizedSourceUrl } from './sanitize.js'

export const MIN_YEAR = 1900
export const MAX_YEAR = 2100
export const MAX_INDEX_RANGE_DAYS = 3660

export function isRealCalendarDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (year < MIN_YEAR || year > MAX_YEAR || month < 1 || month > 12 || day < 1 || day > 31) {
    return false
  }
  const roundTrip = new Date(Date.UTC(year, month - 1, day))
  return (
    roundTrip.getUTCFullYear() === year
    && roundTrip.getUTCMonth() === month - 1
    && roundTrip.getUTCDate() === day
  )
}

export function isRealMonth(value: string): boolean {
  const match = /^(\d{4})-(\d{2})$/.exec(value)
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  return year >= MIN_YEAR && year <= MAX_YEAR && month >= 1 && month <= 12
}

export function isValidDayOrMonth(value: string): boolean {
  return isRealCalendarDate(value) || isRealMonth(value)
}

export function monthEnd(period: string): string {
  const last = new Date(Date.UTC(Number(period.slice(0, 4)), Number(period.slice(5, 7)), 0)).getUTCDate()
  return `${period}-${String(last).padStart(2, '0')}`
}

export function asDate(value: string, end: boolean): string {
  return value.length === 7 ? (end ? monthEnd(value) : `${value}-01`) : value
}

export function daysBetweenUtc(startDate: string, endDate: string): number {
  const start = Date.UTC(Number(startDate.slice(0, 4)), Number(startDate.slice(5, 7)) - 1, Number(startDate.slice(8, 10)))
  const end = Date.UTC(Number(endDate.slice(0, 4)), Number(endDate.slice(5, 7)) - 1, Number(endDate.slice(8, 10)))
  return Math.round((end - start) / 86_400_000)
}

const decimalText = z.string().max(64).regex(/^\d+(?:\.\d+)?$/)
const civilDate = z.iso.date()
  .refine(isRealCalendarDate, `Civil date must be a real calendar date between ${MIN_YEAR} and ${MAX_YEAR}.`)
const month = z.string()
  .refine(isRealMonth, `Month must be in YYYY-MM format between ${MIN_YEAR} and ${MAX_YEAR}.`)
  .describe('Month in YYYY-MM format.')
const dayOrMonth = z.string()
  .refine(isValidDayOrMonth, `Use a real calendar date (YYYY-MM-DD) or month (YYYY-MM) between ${MIN_YEAR} and ${MAX_YEAR}.`)
  .describe('Civil date YYYY-MM-DD or month YYYY-MM.')

const citation = { source_url: publicSourceUrl, legal_reference: z.string().min(1).max(300) }

export const indexCode = z.enum([
  'CER', 'UVA', 'UVI', 'ICL',
  'IPC', 'IPC-GBA', 'IPC-PAMPEANA', 'IPC-NEA', 'IPC-NOA', 'IPC-CUYO', 'IPC-PATAGONIA',
]).describe('CER, UVA, UVI, national IPC, or a regional IPC. ICL is not available.')

export const indexProvenance = {
  ...citation,
  sources: z.array(z.object({
    role: z.enum(['dataset', 'license']),
    ...citation,
  })).min(1).max(50),
}

export const originSource = z.object({
  organization: boundedText(200, { min: 1 }),
  publisher: boundedText(200, { min: 1 }),
  datasetUrl: sanitizedSourceUrl,
  license: boundedText(100, { min: 1 }),
  licenseUrl: sanitizedLicenseUrl,
})

export function toProvenance(source: z.infer<typeof originSource>) {
  return {
    source_url: source.datasetUrl,
    legal_reference: source.organization,
    sources: [
      { role: 'dataset' as const, source_url: source.datasetUrl, legal_reference: source.organization },
      { role: 'license' as const, source_url: source.licenseUrl, legal_reference: source.license },
    ],
  }
}

const frequency = z.enum(['daily', 'monthly'])
const observation = z.object({
  date: z.iso.date(),
  period: month.optional(),
  value: decimalText,
})

export const getIndexInput = z.strictObject({
  index: indexCode,
  date: civilDate.optional().describe('Single civil date. Monthly indexes use the month of this date.'),
  period: month.optional().describe('Single month. Daily indexes return every stored day in that month.'),
  from: dayOrMonth.optional().describe('Inclusive range start.'),
  to: dayOrMonth.optional().describe('Inclusive range end.'),
}).superRefine((value, ctx) => {
  const ranged = value.from !== undefined || value.to !== undefined
  const modes = Number(value.date !== undefined) + Number(value.period !== undefined) + Number(ranged)
  if (modes !== 1 || (value.from === undefined) !== (value.to === undefined)) {
    ctx.addIssue({ code: 'custom', message: 'Provide a date, a period, or both from and to.' })
  }
})

export const getIndexOutput = z.object({
  data: z.object({
    index: indexCode,
    frequency,
    date: civilDate.optional(),
    period: month.optional(),
    from: dayOrMonth.optional(),
    to: dayOrMonth.optional(),
    observations: z.array(observation).max(5000),
  }),
  ...indexProvenance,
})

export const originPoint = observation.extend({
  code: indexCode,
  frequency,
  importedAt: boundedText(64),
  source: originSource,
})

export const originSeries = z.object({
  code: indexCode,
  frequency,
  observations: z.array(observation.extend({ importedAt: boundedText(64) })).max(5000),
  source: originSource,
})

const level = z.union([
  z.object({ date: z.iso.date(), value: decimalText }),
  z.object({ period: month, value: decimalText }),
])
const adjustedAmount = z.string().max(64).regex(/^\d+\.\d{2}$/)

export const adjustInput = z.strictObject({
  index: indexCode,
  amount: z.string()
    .regex(/^\d{1,15}(?:\.\d{1,6})?$/, 'Amount must be a positive decimal with at most 15 integer digits and 6 decimal places.')
    .refine((value) => /[1-9]/.test(value), 'Amount must be greater than zero.')
    .describe('Positive decimal amount (up to 15 integer digits and 6 decimals). Use a period as the separator.'),
  from: dayOrMonth,
  to: dayOrMonth,
})

const adjustment = z.object({
  index: indexCode,
  amount: decimalText,
  from: level,
  to: level,
  factor: decimalText,
  adjusted_amount: adjustedAmount,
})

export const adjustOutput = z.object({ data: adjustment, ...indexProvenance })
export const originAdjustment = adjustment.omit({ adjusted_amount: true }).extend({
  adjustedAmount,
  source: originSource,
})
