import { describe, expect, it } from 'vitest';

import { nightlyCompletionWindow } from './nightlyCompletionPolicy';

describe('local 11 PM completion window', () => {
  it.each([
    ['America/Toronto', '2026-03-09T03:00:00Z', '2026-03-08T05:00:00Z'],
    ['America/Toronto', '2026-11-02T04:00:00Z', '2026-11-01T04:00:00Z'],
    ['America/Vancouver', '2026-12-24T07:00:00Z', '2026-12-23T08:00:00Z'],
    ['America/St_Johns', '2026-12-24T02:30:00Z', '2026-12-23T03:30:00Z'],
  ])('respects local midnight and cutoff in %s on %s', (timezone, instant, midnight) => {
    const settings = { nightlyAppointmentCompletion: true, booking: { timezone } };
    const cutoff = new Date(instant);

    expect(nightlyCompletionWindow(settings, new Date(cutoff.getTime() - 1))).toBeNull();
    expect(nightlyCompletionWindow(settings, cutoff)).toEqual({ start: new Date(midnight), cutoff });
    expect(nightlyCompletionWindow(settings, new Date(cutoff.getTime() + 3600000))).toBeNull();
  });

  it('requires explicit opt-in and rejects corrupt zones', () => {
    const now = new Date('2026-12-24T04:00:00Z');

    expect(nightlyCompletionWindow({}, now)).toBeNull();
    expect(nightlyCompletionWindow({ nightlyAppointmentCompletion: false }, now)).toBeNull();
    expect(nightlyCompletionWindow({ nightlyAppointmentCompletion: true, booking: { timezone: 'invalid' } }, now)).toBeNull();
  });
});
