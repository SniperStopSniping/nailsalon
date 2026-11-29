import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { getDanielaCallOpenings } from './callOpenings.server';

const mocks = vi.hoisted(() => ({
  salon: vi.fn(),
  team: vi.fn(),
  services: vi.fn(),
  availability: vi.fn(),
}));

vi.mock('server-only', () => ({}));
vi.mock('@/libs/queries', () => ({
  getSalonById: mocks.salon,
  getTechniciansBySalonId: mocks.team,
  getServicesBySalonId: mocks.services,
}));
vi.mock('@/libs/publicBookingAvailability.server', () => ({ getAnonymousCustomerBookingAvailability: mocks.availability }));

const salon = { id: 'isla', slug: 'isla-nail-studio', isActive: true, settings: { booking: { timezone: 'America/Toronto', minimumNoticeMinutes: 0 } } };
const daniela = { id: 'tech', name: 'Daniela', enabledServiceIds: ['short', 'long'] };

function day(date: string, starts: string[], conflicts: string[] = [], duration = 35) {
  const slots = [...starts, ...conflicts].sort().map(time => ({
    time,
    startTime: `${date}T${time}:00.000Z`,
    availability: conflicts.includes(time) ? 'schedule_conflict' : 'available',
  }));
  return Response.json({ visibleDurationMinutes: duration, slots });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  // Sunday just after midnight in Toronto, on the 25-hour day in autumn.
  vi.setSystemTime(new Date('2026-11-01T04:15:00Z'));
  mocks.salon.mockResolvedValue(salon);
  mocks.team.mockResolvedValue([daniela]);
  mocks.services.mockResolvedValue([{ id: 'long', durationMinutes: 60 }, { id: 'short', durationMinutes: 35 }]);
});

afterEach(() => vi.useRealTimers());

it('returns three bookable windows across local dates, skipping conflicts and closed days', async () => {
  mocks.availability.mockImplementation(async ({ date }) => {
    if (date === '2026-11-01') {
      return day(date, ['15:00', '15:15', '15:30', '18:00'], ['16:00', '16:15', '16:30']);
    }
    return day(date, date === '2026-11-02' ? [] : ['16:00', '19:00']);
  });

  const { openings, timeZone } = await getDanielaCallOpenings('isla');

  expect(timeZone).toBe('America/Toronto');
  expect(openings).toEqual([
    { date: '2026-11-01', startTime: '2026-11-01T15:00:00.000Z', endTime: '2026-11-01T16:05:00.000Z' },
    { date: '2026-11-01', startTime: '2026-11-01T18:00:00.000Z', endTime: '2026-11-01T18:35:00.000Z' },
    { date: '2026-11-03', startTime: '2026-11-03T16:00:00.000Z', endTime: '2026-11-03T16:35:00.000Z' },
  ]);
  expect(mocks.availability.mock.calls.map(([query]) => query.date)).toEqual(['2026-11-01', '2026-11-02', '2026-11-03']);
  expect(mocks.availability).toHaveBeenCalledWith(expect.objectContaining({ technicianId: daniela.id, baseServiceId: 'short' }));
});

it('uses the next eligible service if a short service requires an option', async () => {
  mocks.availability.mockImplementation(async ({ date, baseServiceId }) => baseServiceId === 'short'
    ? Response.json({ error: { kind: 'missing_required_add_on' } }, { status: 400 })
    : day(date, ['13:00', '15:00', '17:00'], [], 60));

  const result = await getDanielaCallOpenings('isla');

  expect(result.openings[0]?.endTime).toBe('2026-11-01T14:00:00.000Z');
  expect(mocks.availability.mock.calls.map(([query]) => query.baseServiceId)).toEqual(['short', 'long']);
});

it('stops if the technician is ambiguous or the calendar is unavailable', async () => {
  mocks.team.mockResolvedValueOnce([daniela, { ...daniela, id: 'another' }]);

  await expect(getDanielaCallOpenings('isla')).rejects.toThrow('DANIELA_TECHNICIAN_AMBIGUOUS');
  expect(mocks.availability).not.toHaveBeenCalled();

  mocks.availability.mockResolvedValueOnce(Response.json({}, { status: 503 }));

  await expect(getDanielaCallOpenings('isla')).rejects.toThrow('availability lookup failed');
  expect(mocks.availability).toHaveBeenCalledOnce();
});

it('bounds a stalled lookup and signals the calendar request to stop', async () => {
  mocks.availability.mockImplementation(() => new Promise(() => {}));
  const rejection = expect(getDanielaCallOpenings('isla')).rejects.toThrow('timed out');
  await vi.advanceTimersByTimeAsync(10_000);

  await rejection;

  expect(mocks.availability.mock.calls[0]![0].signal.aborted).toBe(true);
});
