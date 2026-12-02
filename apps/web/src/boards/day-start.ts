// How far the wall clock in `timeZone` is ahead of UTC at the moment `at`
// (milliseconds since 1970), in milliseconds.
function offsetAt(at: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  }).formatToParts(new Date(at))
  const part = (type: string) =>
    Number(parts.find((p) => p.type === type)?.value)
  const wall = Date.UTC(
    part('year'),
    part('month') - 1,
    part('day'),
    part('hour'),
    part('minute'),
    part('second'),
  )
  return wall - Math.floor(at / 1000) * 1000
}

// The moment (ISO text) the day `day` ("2026-11-09") starts in `timeZone`.
// The offset can change near midnight (summer time), so both the offset
// before and the one after are tried. When the clocks skip midnight, the day
// starts at the moment of the change; when midnight happens twice, the first.
export function startOfDayIn(day: string, timeZone: string): string {
  const [year, month, date] = day.split('-').map(Number)
  const wall = Date.UTC(year!, month! - 1, date)
  const DAY = 24 * 60 * 60 * 1000
  const before = offsetAt(wall - DAY, timeZone)
  const after = offsetAt(wall + DAY, timeZone)
  const moments = [before, after]
    .map((offset) => wall - offset)
    .filter((moment) => offsetAt(moment, timeZone) === wall - moment)
  const moment = moments.length > 0 ? Math.min(...moments) : wall - before
  return new Date(moment).toISOString()
}
