import { describe, expect, it } from 'vitest'
import { startOfDayIn } from './day-start'

// Regression, AI PR A review round 1. "Since [date]" is from the start of
// that day in the project's time zone (decision 17). In Santiago the clocks
// jump from 00:00 to 01:00 on 6 September 2026, so that day starts at
// 01:00 local time, 04:00 UTC.
describe('startOfDayIn on a day that starts with a clock change', () => {
  it('does not reach back into the day before', () => {
    const start = startOfDayIn('2026-09-06', 'America/Santiago')
    const local = new Date(start).toLocaleDateString('en-CA', {
      timeZone: 'America/Santiago',
    })

    expect(local).toBe('2026-09-06')
    expect(start).toBe('2026-09-06T04:00:00.000Z')
  })
})
