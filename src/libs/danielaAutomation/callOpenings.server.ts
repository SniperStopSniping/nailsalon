import 'server-only';

import type { DaySlot } from '@/libs/availability/engine.server';
import { resolveBookingConfigFromSettings } from '@/libs/bookingConfig.shared';
import { getAnonymousCustomerBookingAvailability } from '@/libs/publicBookingAvailability.server';
import { getSalonById, getServicesBySalonId, getTechniciansBySalonId } from '@/libs/queries';
import { addDaysToDateKey, getDateKeyInTimeZone } from '@/libs/timeZone';

import { DANIELA_SALON_SLUG } from './policy';

const MAX_DAYS = 60;
const LOOKUP_TIMEOUT_MS = 10_000;
const MAX_OPENINGS = 3;

type Opening = { date: string; startTime: string; endTime: string };
export type DanielaCallOpenings = { timeZone: string; openings: Opening[] };

type Day = {
  slots?: DaySlot[];
  visibleDurationMinutes?: number;
  reason?: string;
};

/** Join overlapping or touching appointment intervals that a client can actually book. */
function dayWindows(day: Day, date: string): Opening[] {
  const windows: Opening[] = [];
  for (const slot of day.slots ?? []) {
    if (slot.availability !== 'available') {
      continue;
    }
    if (!day.visibleDurationMinutes || day.visibleDurationMinutes <= 0) {
      throw new Error('Missing booking duration');
    }
    const startTime = slot.startTime;
    const endTime = new Date(Date.parse(startTime) + day.visibleDurationMinutes * 60_000).toISOString();
    const last = windows.at(-1);
    if (last && startTime <= last.endTime) {
      last.endTime = endTime;
    } else {
      windows.push({ date, startTime, endTime });
    }
  }
  return windows;
}

async function readOpenings(salonId: string, signal: AbortSignal): Promise<DanielaCallOpenings> {
  const salon = await getSalonById(salonId);
  if (salon?.slug !== DANIELA_SALON_SLUG || !salon.isActive) {
    throw new Error('DANIELA_SALON_NOT_CONFIGURED');
  }
  const { timezone: timeZone, minimumNoticeMinutes } = resolveBookingConfigFromSettings(salon.settings);
  const [team, services] = await Promise.all([getTechniciansBySalonId(salonId), getServicesBySalonId(salonId)]);
  const matches = team.filter(tech => tech.name === 'Daniela');
  const [technician] = matches;
  if (!technician || matches.length !== 1) {
    throw new Error('DANIELA_TECHNICIAN_AMBIGUOUS');
  }
  const candidates = services.filter(service => technician.enabledServiceIds.includes(service.id) && service.durationMinutes > 0)
    .sort((a, b) => a.durationMinutes - b.durationMinutes);
  const firstDate = getDateKeyInTimeZone(new Date(Date.now() + minimumNoticeMinutes * 60_000), timeZone);
  const openings: Opening[] = [];
  let serviceIndex = 0;
  for (let offset = 0; offset < MAX_DAYS && openings.length < MAX_OPENINGS; offset += 1) {
    const date = addDaysToDateKey(firstDate, offset);
    // The public catalog may require options on a short service. Try the next
    // assigned service until the booking page accepts a standalone selection.
    while (serviceIndex < candidates.length) {
      signal.throwIfAborted();
      const response = await getAnonymousCustomerBookingAvailability({
        salon: { id: salonId, slug: salon.slug },
        technicianId: technician.id,
        date,
        baseServiceId: candidates[serviceIndex]!.id,
        signal,
        timeoutMs: LOOKUP_TIMEOUT_MS,
      });
      if (response.status === 400) {
        const { error } = await response.json();
        if (['invalid_service', 'missing_required_add_on', 'unsupported_technician'].includes(error?.kind)) {
          serviceIndex += 1;
          continue;
        }
      }
      if (!response.ok) {
        throw new Error('Daniela availability lookup failed');
      }
      const day: Day = await response.json();
      if (day.reason === 'no_compatible_technicians') {
        serviceIndex += 1;
        continue;
      }
      openings.push(...dayWindows(day, date).slice(0, MAX_OPENINGS - openings.length));
      break;
    }
    if (serviceIndex === candidates.length) {
      break;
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
