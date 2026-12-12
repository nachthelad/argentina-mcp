import { z } from 'zod'
import { boundedText, publicSourceUrl, sanitizedSourceUrl } from './sanitize.js'

export const date = z.iso.date().describe('Civil date in YYYY-MM-DD format.')
export const jurisdiction = z.enum(['AR', 'AR-C', 'AR-B']).describe('Nation, Buenos Aires City, or Buenos Aires Province.')
export const calendar = z.enum(['general', 'banking', 'judicial'])
const originCalendar = z.enum(['general', 'bancario', 'judicial'])

export function toOriginCalendar(value: z.infer<typeof calendar>) {
  return value === 'banking' ? 'bancario' : value
}

const holidayType = z.enum(['inamovible', 'trasladable', 'puente', 'no_laborable', 'asueto'])
const originName = boundedText(200, { min: 1 })
const publicName = z.string().min(1).max(200)
const originLegalReference = boundedText(300, { min: 1 })
const publicLegalReference = z.string().min(1).max(300)
const originNullableLegalReference = z.union([originLegalReference, z.null()])
const publicNullableLegalReference = publicLegalReference.nullable()

const publicCitation = {
  source_url: publicSourceUrl,
  legal_reference: publicNullableLegalReference,
}
const originCitation = {
  source_url: sanitizedSourceUrl,
  legal_reference: originNullableLegalReference,
}

const sourceRole = z.enum(['calendar', 'holiday', 'court_recess', 'deadline_rule', 'grace_rule'])

export const provenance = {
  ...publicCitation,
  sources: z.array(z.object({
    role: sourceRole,
    ...publicCitation,
  })).min(1).max(100),
}
const originProvenance = {
  ...originCitation,
  sources: z.array(z.object({
    role: sourceRole,
    ...originCitation,
  })).min(1).max(100),
}

const weekend = z.object({
  kind: z.literal('weekend'),
  weekday: z.enum(['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']),
})
const closedHoliday = z.object({
  kind: z.literal('holiday'),
  date,
  name: publicName,
  type: holidayType,
  source_url: publicSourceUrl,
  legal_reference: publicLegalReference,
})
const originClosedHoliday = z.object({
  kind: z.literal('holiday'),
  date,
  name: originName,
  type: holidayType,
  source_url: sanitizedSourceUrl,
  legal_reference: originLegalReference,
})
const courtRecess = z.object({
  kind: z.literal('court_recess'),
  date,
  name: publicName,
  start: date,
  end: date,
  source_url: publicSourceUrl,
  legal_reference: publicLegalReference,
})
const originCourtRecess = z.object({
  kind: z.literal('feria'),
  date,
  name: originName,
  start: date,
  end: date,
  source_url: sanitizedSourceUrl,
  legal_reference: originLegalReference,
})
const originReason = z.discriminatedUnion('kind', [weekend, originClosedHoliday, originCourtRecess])
const reason = z.discriminatedUnion('kind', [weekend, closedHoliday, courtRecess])

export function toPublicReason(value: z.infer<typeof originReason>): z.infer<typeof reason> {
  return value.kind === 'feria' ? { ...value, kind: 'court_recess' } : value
}

const holiday = z.object({
  date,
  name: publicName,
  type: holidayType,
  jurisdictions: z.array(z.string().min(1).max(16)).max(50),
  calendars: z.array(calendar).max(10),
  source_url: publicSourceUrl,
  legal_reference: publicLegalReference,
})
const originHoliday = z.object({
  date,
  name: originName,
  type: holidayType,
  jurisdictions: z.array(boundedText(16, { min: 1 })).max(50),
  calendars: z.array(originCalendar).max(10),
  source_url: sanitizedSourceUrl,
  legal_reference: originLegalReference,
})

export const businessDayInput = z.strictObject({ date, jurisdiction, calendar })
const businessDayData = z.object({
  date,
  jurisdiction,
  calendar,
  is_business_day: z.boolean(),
  reasons: z.array(reason).max(50),
})
export const businessDayOutput = z.object({ data: businessDayData, ...provenance })
export const originBusinessDay = z.object({
  date,
  jurisdiction,
  calendar: originCalendar,
  is_business_day: z.boolean(),
  reasons: z.array(originReason).max(50),
  ...originProvenance,
})

const year = z.number().int().min(1000).max(9999)
export const holidaysInput = z.strictObject({ year, jurisdiction })
const holidaysData = z.object({
  year,
  jurisdiction,
  count: z.number().int().nonnegative(),
  holidays: z.array(holiday).max(1000),
})
export const holidaysOutput = z.object({ data: holidaysData, ...provenance })
export const originHolidays = z.object({
  year,
  jurisdiction,
  count: z.number().int().nonnegative(),
  holidays: z.array(originHoliday).max(1000),
  ...originProvenance,
})

const days = z.number().int().min(-3660).max(3660)
export const addDaysInput = businessDayInput.extend({ days })
const nextDayData = businessDayInput.extend({ next_date: date })
const addedDaysData = addDaysInput.extend({ result_date: date })
export const nextDayOutput = z.object({ data: nextDayData, ...provenance })
export const addedDaysOutput = z.object({ data: addedDaysData, ...provenance })

const originMove = z.object({ date, jurisdiction, calendar: originCalendar, ...originProvenance })
export const originNextDay = originMove.extend({ next_business_day: date })
export const originAddedDays = originMove.extend({ days, result: date })

const courtScope = z.enum(['national_calendar', 'national_federal_caba', 'buenos_aires_provincial'])
export const deadlineInput = z.strictObject({
  notification_date: date,
  days: days.min(1),
  jurisdiction,
  court_scope: z.enum([...courtScope.options, 'tsj_caba']).optional(),
})
const skipped = z.object({ date, reasons: z.array(reason).max(50) })
const originSkipped = z.object({ date, reasons: z.array(originReason).max(50) })
export function toPublicSkipped(value: z.infer<typeof originSkipped>) {
  return { date: value.date, reasons: value.reasons.map(toPublicReason) }
}

const grace = z.object({
  date,
  hours: z.number().int().positive(),
  skipped: z.array(skipped).max(100),
  source_url: publicSourceUrl,
  legal_reference: publicLegalReference,
})
const originGrace = z.object({
  date,
  hours: z.number().int().positive(),
  skipped: z.array(originSkipped).max(100),
  source_url: sanitizedSourceUrl,
  legal_reference: originLegalReference,
})
const deadlineData = z.object({
  notification_date: date,
  days: days.min(1),
  jurisdiction,
  court_scope: courtScope,
  deadline: date,
  skipped: z.array(skipped).max(5000),
  grace,
})
export const deadlineOutput = z.object({ data: deadlineData, ...provenance })
export const originDeadline = z.object({
  notification_date: date,
  days: days.min(1),
  jurisdiction,
  court_scope: courtScope,
  deadline: date,
  skipped: z.array(originSkipped).max(5000),
  grace: originGrace,
  ...originProvenance,
})
