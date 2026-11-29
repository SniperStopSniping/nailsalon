import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { getDanielaCallOpenings } from './callOpenings.server';

const mocks = vi.hoisted(() => ({
  salon: vi.fn(),
  team: vi.fn(),
  location: vi.fn(),
  guard: vi.fn(),
  google: vi.fn(),
  day: vi.fn(),
}));
vi.mock('server-only', () => ({}));
vi.mock('@/libs/queries', () => ({
  getSalonById: mocks.salon,
  getTechniciansBySalonId: mocks.team,
  getPrimaryLocation: mocks.location,
}));
vi.mock('@/libs/salonStatus', () => ({ guardSalonApiRoute: mocks.guard }));
vi.mock('@/libs/googleCalendar', () => ({ getGoogleCalendarBusyWindowsReadOnly: mocks.google }));
vi.mock('@/libs/calendarOpenings.server', () => ({ getCalendarDayOpenings: mocks.day }));

const salon = {
  id: 'isla',
  slug: 'isla-nail-studio',
  isActive: true,
  businessHours: {},
  settings: { booking: { timezone: 'America/Toronto', minimumNoticeMinutes: 0, slotIntervalMinutes: 15, bufferMinutes: 5 } },
};
const technician = { id: 'tech', name: 'Daniela', primaryLocationId: 'primary' };

function opening(date: string, minutes = 60, hour = 15) {
  const startTime = `${date}T${hour}:00:00.000Z`;
  return { startTime, endTime: new Date(Date.parse(startTime) + minutes * 60_000).toISOString() };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-01T04:15:00Z')); // Toronto just before the autumn clock change.
  mocks.salon.mockResolvedValue(salon);
  mocks.team.mockResolvedValue([technician]);
  mocks.location.mockResolvedValue({ id: 'primary' });
  mocks.guard.mockResolvedValue(null);
  mocks.google.mockResolvedValue([]);
});

afterEach(() => vi.useRealTimers());

it('reads one week of Google free/busy and returns the next three gaps across local dates', async () => {
  mocks.day.mockImplementation(async ({ date }) => date === '2026-11-02' ? [] : [opening(date)]);
  const result = await getDanielaCallOpenings('isla');

  expect(result.openings.map(item => item.date)).toEqual(['2026-11-01', '2026-11-03', '2026-11-04']);
  expect(mocks.google).toHaveBeenCalledOnce();
  expect(mocks.google).toHaveBeenCalledWith(expect.objectContaining({
    salonId: 'isla',
    timeZone: 'America/Toronto',
    requireCalendar: true,
    startTime: new Date('2026-11-01T04:00:00Z'),
    endTime: new Date('2026-11-08T04:59:59.999Z'),
  }));
  expect(mocks.day).toHaveBeenCalledWith(expect.objectContaining({ technicians: [technician], hours: expect.objectContaining({ locationId: 'primary' }) }));
});

it('skips gaps under one hour and keeps looking across weeks for three qualifying openings', async () => {
  mocks.day.mockImplementation(async ({ date }) => {
    if (date === '2026-11-01') {
      return [opening(date, 30, 14), opening(date, 60, 16), opening(date, 45, 19)];
    }
    if (date === '2026-11-02') {
      return [opening(date, 59)];
    }
    return date >= '2026-11-08' ? [opening(date, 90)] : [];
  });
  const result = await getDanielaCallOpenings('isla');

  expect(result.openings).toEqual([
    { date: '2026-11-01', ...opening('2026-11-01', 60, 16) },
    { date: '2026-11-08', ...opening('2026-11-08', 90) },
    { date: '2026-11-09', ...opening('2026-11-09', 90) },
  ]);
  expect(mocks.google).toHaveBeenCalledTimes(2);
});

it('requires an active salon, an unambiguous technician at the location, and a successful busy lookup', async () => {
  mocks.guard.mockResolvedValueOnce(new Response(null, { status: 403 }));

  await expect(getDanielaCallOpenings('isla')).rejects.toThrow('DANIELA_SALON_NOT_CONFIGURED');

  mocks.team.mockResolvedValueOnce([technician, { ...technician, id: 'another' }]);

  await expect(getDanielaCallOpenings('isla')).rejects.toThrow('DANIELA_TECHNICIAN_UNAVAILABLE');

  mocks.location.mockResolvedValueOnce({ id: 'other-location' });

  await expect(getDanielaCallOpenings('isla')).rejects.toThrow('DANIELA_TECHNICIAN_UNAVAILABLE');

  mocks.google.mockRejectedValueOnce(new Error('calendar unavailable'));

  await expect(getDanielaCallOpenings('isla')).rejects.toThrow('calendar unavailable');
  expect(mocks.day).not.toHaveBeenCalled();
});

it('bounds Google reads and aborts a stalled request', async () => {
  mocks.google.mockImplementation(() => new Promise(() => {}));
  const rejection = expect(getDanielaCallOpenings('isla')).rejects.toThrow('timed out');
  await vi.advanceTimersByTimeAsync(10_000);

  await rejection;

  expect(mocks.google.mock.calls[0]![0].signal.aborted).toBe(true);
});
