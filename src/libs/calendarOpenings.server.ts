import 'server-only';

import { getAllSlots } from '@/libs/availability/engine.server';
import type { BookingConfig } from '@/libs/bookingConfig.shared';
import { type BookingHoursCeiling, loadBookingPolicy } from '@/libs/bookingPolicy';
import { type CalendarOpening, findCalendarGaps } from '@/libs/calendarOpenings';
import type { GoogleCalendarBusyWindow } from '@/libs/googleCalendar';
import { buildSmartFitDayContext } from '@/libs/smartFitBooking';
import { getTimeKeyInTimeZone, getZonedDayBounds, isZonedTimeMatch, zonedTimeToUtc } from '@/libs/timeZone';
import type { Technician } from '@/models/Schema';

/** Free windows inside the intersection of staff and location hours, on the booking grid. */
export async function getCalendarDayOpenings(args: {
  salonId: string;
  date: string;
  now: Date;
  config: BookingConfig;
  hours: BookingHoursCeiling;
  technicians: Pick<Technician, 'id' | 'name' | 'weeklySchedule'>[];
  googleBusyWindows: Promise<GoogleCalendarBusyWindow[]> | GoogleCalendarBusyWindow[];
}): Promise<CalendarOpening[]> {
  const { salonId, date, now, config, hours, technicians } = args;
  const timeZone = config.timezone;
  const { startOfDay, endOfDay } = getZonedDayBounds(date, timeZone);
  const [policy, busy] = await Promise.all([
    loadBookingPolicy({ salonId, technicianIds: technicians.map(tech => tech.id), date, selectedDate: startOfDay, startOfDay, endOfDay, now }),
    args.googleBusyWindows,
  ]);
  const googleBusyWindows = busy.filter(window => window.endTime > startOfDay && window.startTime <= endOfDay);
  const starts = getAllSlots(config.slotIntervalMinutes).flatMap((time) => {
    const instant = zonedTimeToUtc({ date, time, timeZone });
    return instant.getTime() >= now.getTime() + config.minimumNoticeMinutes * 60_000
      && isZonedTimeMatch(instant, { date, time, timeZone })
      ? [instant.getTime()]
      : [];
  }).sort((a, b) => a - b);

  const openings = technicians.flatMap((tech) => {
    const context = buildSmartFitDayContext({
      technicianId: tech.id,
      weeklySchedule: tech.weeklySchedule,
      override: policy.overridesByTechnician.get(tech.id),
      isOnTimeOff: policy.timeOffTechnicianIds.has(tech.id),
      appointments: policy.appointmentsByTechnician.get(tech.id) ?? [],
      blockedSlots: policy.blockedSlotsByTechnician.get(tech.id),
      googleBusyWindows,
      locationId: hours.locationId,
      locationBusinessHours: hours.businessHours,
      date,
      timeZone,
      slotIntervalMinutes: config.slotIntervalMinutes,
      gridAnchorMs: startOfDay.getTime(),
      minLeadTimeMinutes: config.minimumNoticeMinutes,
      nowMs: now.getTime(),
    });

    if (!context) {
      return [];
    }
    return findCalendarGaps(
      { startMs: context.workStartMs, endMs: context.workEndMs },
      context.blocks,
      starts,
      config.bufferMinutes + 1,
    ).map(({ startMs, endMs }): CalendarOpening => ({
      technicianId: tech.id,
      technicianName: tech.name,
      date,
      time: getTimeKeyInTimeZone(new Date(startMs), timeZone),
      startTime: new Date(startMs).toISOString(),
      endTime: new Date(endMs).toISOString(),
    }));
  });

  return openings.sort((a, b) => a.startTime.localeCompare(b.startTime) || a.technicianName.localeCompare(b.technicianName));
}
