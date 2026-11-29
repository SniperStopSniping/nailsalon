import 'server-only';

import { resolveBookingConfigFromSettings } from '@/libs/bookingConfig.shared';
import { resolveBookingHoursCeiling } from '@/libs/bookingHoursCeiling';
import { getCalendarDayOpenings } from '@/libs/calendarOpenings.server';
import { getGoogleCalendarBusyWindowsReadOnly } from '@/libs/googleCalendar';
import { technicianSupportsPublicLocation } from '@/libs/publicTechnicianCompatibility';
import { getPrimaryLocation, getSalonById, getTechniciansBySalonId } from '@/libs/queries';
import { guardSalonApiRoute } from '@/libs/salonStatus';
import { addDaysToDateKey, getDateKeyInTimeZone, getZonedDayBounds } from '@/libs/timeZone';

import { DANIELA_SALON_SLUG } from './policy';

const MAX_DAYS = 60;
const GOOGLE_BATCH_DAYS = 7;
const LOOKUP_TIMEOUT_MS = 10_000;
const MAX_OPENINGS = 3;

type Opening = { date: string; startTime: string; endTime: string };
export type DanielaCallOpenings = { timeZone: string; openings: Opening[] };

async function readOpenings(salonId: string, signal: AbortSignal): Promise<DanielaCallOpenings> {
  const salon = await getSalonById(salonId);
  if (salon?.slug !== DANIELA_SALON_SLUG || !salon.isActive || await guardSalonApiRoute(salonId)) {
    throw new Error('DANIELA_SALON_NOT_CONFIGURED');
  }
  const config = resolveBookingConfigFromSettings(salon.settings);
  const timeZone = config.timezone;
  const [team, location] = await Promise.all([getTechniciansBySalonId(salonId), getPrimaryLocation(salonId)]);
  const hours = resolveBookingHoursCeiling({ location, salonBusinessHours: salon.businessHours });
  const matches = team.filter(tech => tech.name === 'Daniela');
  const [technician] = matches;
  if (!technician || matches.length !== 1 || !technicianSupportsPublicLocation({ technician, locationId: hours.locationId })) {
    throw new Error('DANIELA_TECHNICIAN_UNAVAILABLE');
  }

  const now = new Date();
  const firstDate = getDateKeyInTimeZone(new Date(now.getTime() + config.minimumNoticeMinutes * 60_000), timeZone);
  const openings: Opening[] = [];
  for (let offset = 0; offset < MAX_DAYS; offset += GOOGLE_BATCH_DAYS) {
    signal.throwIfAborted();
    const batchSize = Math.min(GOOGLE_BATCH_DAYS, MAX_DAYS - offset);
    const first = addDaysToDateKey(firstDate, offset);
    const last = addDaysToDateKey(first, batchSize - 1);
    const googleBusyWindows = await getGoogleCalendarBusyWindowsReadOnly({
      salonId,
      startTime: getZonedDayBounds(first, timeZone).startOfDay,
      endTime: getZonedDayBounds(last, timeZone).endOfDay,
      timeZone,
      signal,
      timeoutMs: LOOKUP_TIMEOUT_MS,
      requireCalendar: true,
    });
    for (let i = 0; i < batchSize; i += 1) {
      signal.throwIfAborted();
      const date = addDaysToDateKey(first, i);
      const day = await getCalendarDayOpenings({
        salonId,
        config,
        date,
        hours,
        technicians: [technician],
        now,
        googleBusyWindows,
      });
      for (const { startTime, endTime } of day) {
        // A usable SMS opening has room for at least one booking-grid interval plus cleanup.
        if (Date.parse(endTime) - Date.parse(startTime) >= (config.slotIntervalMinutes + config.bufferMinutes) * 60_000) {
          openings.push({ date, startTime, endTime });
          if (openings.length === MAX_OPENINGS) {
            return { timeZone, openings };
          }
        }
      }
    }
  }
  return { timeZone, openings };
}

export async function getDanielaCallOpenings(salonId: string): Promise<DanielaCallOpenings> {
  // Google honors the abort signal. The timer also bounds non-cancellable DB
  // reads for the caller, and the loop checks the signal before each new day.
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('Daniela availability timed out'));
    }, LOOKUP_TIMEOUT_MS);
  });
  try {
    return await Promise.race([readOpenings(salonId, controller.signal), deadline]);
  } finally {
    clearTimeout(timer);
  }
}
