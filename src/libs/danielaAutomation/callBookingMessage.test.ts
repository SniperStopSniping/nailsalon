import { describe, expect, it } from 'vitest';

import { formatCallBookingMessage } from './callBookingMessage';

const template = `Hi! Thanks for calling Isla Nail Studio 💅

This is an automatic reply from Daniela. I’m an independent nail tech and work by appointment only. All appointments must be booked online through the link below:

https://www.lustergel.app/isla-nail-studio

📍 880 Ellesmere Rd, Unit 2
Scarborough, ON

Looking forward to seeing you!`;

describe('formatCallBookingMessage', () => {
  it('adds grouped live openings before the booking link', () => {
    const result = formatCallBookingMessage(template, { timeZone: 'America/Toronto', openings: [
      { date: '2026-11-28', startTime: '2026-11-28T18:00:00.000Z', endTime: '2026-11-28T20:00:00.000Z' },
      { date: '2026-11-28', startTime: '2026-11-28T21:00:00.000Z', endTime: '2026-11-28T22:00:00.000Z' },
      { date: '2026-11-29', startTime: '2026-11-29T15:00:00.000Z', endTime: '2026-11-29T17:00:00.000Z' },
    ] }, new Date('2026-11-28T15:00:00Z'));

    expect(result).toBe(`Hi! Thanks for calling Isla Nail Studio 💅

This is an automatic reply from Daniela. I’m an independent nail tech and work by appointment only.

My next openings are
Today · 1–3 PM and 4–5 PM
Tomorrow · 10 AM–noon

To book, choose your service and see which times fit using the link below.

https://www.lustergel.app/isla-nail-studio

📍 880 Ellesmere Rd, Unit 2
Scarborough, ON

Looking forward to seeing you!`);
    expect(result.indexOf('My next openings')).toBeLessThan(result.indexOf('https://www.lustergel.app/isla-nail-studio'));
    expect(result).toContain('📍 880 Ellesmere Rd, Unit 2');
  });

  it('uses a weekday label for dates beyond tomorrow and never invents openings', () => {
    const result = formatCallBookingMessage('Book here: https://example.com', { timeZone: 'America/Toronto', openings: [
      { date: '2026-12-04', startTime: '2026-12-04T14:30:00.000Z', endTime: '2026-12-04T16:00:00.000Z' },
    ] }, new Date('2026-11-28T15:00:00Z'));

    expect(result).toContain('Fri, Dec 4 · 9:30–11 AM');
    expect(result).not.toContain('Today');
  });

  it('leaves the original message unchanged when availability is empty', () => {
    expect(formatCallBookingMessage(template, { timeZone: 'America/Toronto', openings: [] })).toBe(template);
  });

  it('labels a date across the Toronto daylight-saving transition by local calendar date', () => {
    const result = formatCallBookingMessage('Book here: https://example.com', { timeZone: 'America/Toronto', openings: [
      { date: '2026-11-01', startTime: '2026-11-01T17:00:00.000Z', endTime: '2026-11-01T18:00:00.000Z' },
    ] }, new Date('2026-10-31T23:30:00Z'));

    expect(result).toContain('Tomorrow · 12–1 PM');
  });

  it('does not append availability when the enriched message would exceed the SMS limit', () => {
    const longTemplate = `${'x'.repeat(1500)}\n\nAll appointments must be booked online through the link below:`;
    const result = formatCallBookingMessage(longTemplate, { timeZone: 'America/Toronto', openings: [
      { date: '2026-11-28', startTime: '2026-11-28T18:00:00.000Z', endTime: '2026-11-28T20:00:00.000Z' },
    ] }, new Date('2026-11-28T15:00:00Z'));

    expect(result).toBe(longTemplate);
  });
});
