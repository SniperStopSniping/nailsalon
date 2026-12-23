import { DEFAULT_BOOKING_TIME_ZONE, getDateKeyInTimeZone, getTimeKeyInTimeZone, zonedTimeToUtc } from '@/libs/timeZone';
import type { Appointment } from '@/models/Schema';
import type { SalonSettings } from '@/types/salonPolicy';

/** Retry during the 11 PM hour only. A missed run must never close historical visits. */
export function nightlyCompletionWindow(settings: SalonSettings | null, now: Date) {
  if (settings?.nightlyAppointmentCompletion !== true) {
    return null;
  }
  const timeZone = settings.booking?.timezone ?? DEFAULT_BOOKING_TIME_ZONE;
  try {
    if (!getTimeKeyInTimeZone(now, timeZone).startsWith('23:')) {
      return null;
    }
    const date = getDateKeyInTimeZone(now, timeZone);
    return {
      start: zonedTimeToUtc({ date, time: '00:00', timeZone }),
      cutoff: zonedTimeToUtc({ date, time: '23:00', timeZone }),
    };
  } catch {
    // Do not substitute the platform timezone for a malformed salon timezone.
    return null;
  }
}

export function canCompleteNightly(appointment: Appointment, settings: SalonSettings | null, now: Date) {
  const window = nightlyCompletionWindow(settings, now);
  return window !== null
    && appointment.status === 'confirmed'
    && !appointment.deletedAt && !appointment.completedAt
    && !appointment.depositHoldExpiresAt
    && (!appointment.canvasState || appointment.canvasState === 'waiting')
    && appointment.startTime >= window.start
    && appointment.endTime > appointment.startTime
    && appointment.endTime <= window.cutoff;
}
