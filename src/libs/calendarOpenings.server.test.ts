import { expect, it, vi } from 'vitest';

import { DEFAULT_BOOKING_CONFIG } from './bookingConfig.shared';
import { getCalendarDayOpenings } from './calendarOpenings.server';

vi.mock('server-only', () => ({}));
const { loadPolicy } = vi.hoisted(() => ({ loadPolicy: vi.fn() }));
vi.mock('@/libs/bookingPolicy', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/libs/bookingPolicy')>();
  return { ...actual, loadBookingPolicy: loadPolicy };
});

const args: Parameters<typeof getCalendarDayOpenings>[0] = {
  salonId: 'isla',
  date: '2026-03-09',
  now: new Date('2026-03-09T12:00:00Z'), // 8 AM in Toronto.
  config: { ...DEFAULT_BOOKING_CONFIG, slotIntervalMinutes: 30, minimumNoticeMinutes: 120 },
  hours: { source: 'location', locationId: 'salon-location', businessHours: { monday: { open: '09:00', close: '17:00' } } },
  technicians: [{ id: 'daniela', name: 'Daniela', weeklySchedule: { monday: { start: '08:00', end: '18:00' } } }],
  googleBusyWindows: [],
};

const policy = {
  appointmentsByTechnician: new Map([['daniela', [{
    id: 'existing-appointment',
    startTime: new Date('2026-03-09T15:00:00Z'),
    endTime: new Date('2026-03-09T16:00:00Z'),
    blockedDurationMinutes: 75,
  }]]]),
  overridesByTechnician: new Map(),
  timeOffTechnicianIds: new Set(),
  blockedSlotsByTechnician: new Map(),
};

it('intersects salon and staff hours, honors notice, and subtracts Google busy time and buffered appointments', async () => {
  loadPolicy.mockResolvedValue(policy);
  const result = await getCalendarDayOpenings({
    ...args,
    googleBusyWindows: [
      { startTime: new Date('2026-03-09T15:30:00Z'), endTime: new Date('2026-03-09T16:10:00Z') },
      { startTime: new Date('2026-03-09T19:00:00Z'), endTime: new Date('2026-03-09T20:00:00Z') },
    ],
  });

  expect(result.map(({ startTime, endTime }) => [startTime, endTime])).toEqual([
    ['2026-03-09T14:00:00.000Z', '2026-03-09T15:00:00.000Z'],
    ['2026-03-09T16:30:00.000Z', '2026-03-09T19:00:00.000Z'],
    ['2026-03-09T20:00:00.000Z', '2026-03-09T21:00:00.000Z'],
  ]);
});

it('excludes a day Daniela has taken off', async () => {
  loadPolicy.mockResolvedValue({ ...policy, timeOffTechnicianIds: new Set(['daniela']) });

  await expect(getCalendarDayOpenings(args)).resolves.toEqual([]);
});
