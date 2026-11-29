import { addDaysToDateKey, formatDateInTimeZone, formatTimeInTimeZone, getDateKeyInTimeZone } from '@/libs/timeZone';

import type { DanielaCallOpenings } from './callOpenings.server';

const bookingInstruction = 'All appointments must be booked online through the link below:';
const serviceInstruction = 'To book, choose your service and see which times fit using the link below.';

function formatRange(startTime: string, endTime: string, timeZone: string): string {
  const clock = (instant: string) => formatTimeInTimeZone(instant, {}, timeZone).replace(':00 ', ' ');
  const start = clock(startTime);
  const end = clock(endTime);
  if (end === '12 PM') {
    return `${start}–noon`;
  }
  return start.slice(-2) === end.slice(-2)
    ? `${start.slice(0, -3)}–${end}`
    : `${start}–${end}`;
}

export function formatCallBookingMessage(template: string, availability: DanielaCallOpenings, now = new Date()): string {
  const { openings, timeZone } = availability;
  if (!openings.length) {
    return template;
  }
  const today = getDateKeyInTimeZone(now, timeZone);
  const tomorrow = addDaysToDateKey(today, 1);
  const dates = new Map<string, string[]>();
  for (const { date, startTime, endTime } of openings.slice(0, 3)) {
    const label = date === today
      ? 'Today'
      : date === tomorrow
        ? 'Tomorrow'
        : formatDateInTimeZone(startTime, { weekday: 'short', month: 'short', day: 'numeric' }, timeZone);
    const ranges = dates.get(label) ?? [];
    ranges.push(formatRange(startTime, endTime, timeZone));
    dates.set(label, ranges);
  }
  const lines = Array.from(dates, ([day, ranges]) => `${day} · ${ranges.join(' and ')}`);
  const block = ['My next openings are', ...lines].join('\n');
  const message = template.includes(bookingInstruction)
    ? template.replace(bookingInstruction, `\n\n${block}\n\n${serviceInstruction}`).replace(/[ \t]+\n/gu, '\n')
    : `${template.trimEnd()}\n\n${block}`;
  return message.length <= 1600 ? message : template;
}
