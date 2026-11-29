import { z } from 'zod';

import { requireAdminSalonFromRequest } from '@/libs/adminAuth';
import { resolveBookingConfigFromSettings } from '@/libs/bookingConfig';
import { resolveBookingHoursCeiling } from '@/libs/bookingPolicy';
import type { CalendarOpening } from '@/libs/calendarOpenings';
import { getCalendarDayOpenings } from '@/libs/calendarOpenings.server';
import { getGoogleCalendarBusyWindowsReadOnly } from '@/libs/googleCalendar';
import { technicianSupportsPublicLocation } from '@/libs/publicTechnicianCompatibility';
import { getPrimaryLocation, getTechniciansBySalonId } from '@/libs/queries';
import { guardSalonApiRoute } from '@/libs/salonStatus';
import { getDateKeyInTimeZone, getZonedDayBounds } from '@/libs/timeZone';
import type { SalonSettings } from '@/types/salonPolicy';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const { salon, error } = await requireAdminSalonFromRequest(request);
  if (error || !salon) {
    return error!;
  }

  const query = new URL(request.url).searchParams;
  const parsedDate = z.string().date().safeParse(query.get('date'));
  if (!parsedDate.success) {
    return Response.json({ error: { message: 'Choose a date.' } }, { status: 400 });
  }

  const date = parsedDate.data;
  const technicianId = query.get('technicianId');
  const config = resolveBookingConfigFromSettings(salon.settings as SalonSettings);
  const timeZone = config.timezone;
  const now = new Date();
  const { startOfDay, endOfDay } = getZonedDayBounds(date, timeZone);
  const response = (openings: CalendarOpening[]) => Response.json({ data: { openings, timeZone } }, {
    headers: { 'Cache-Control': 'private, no-store' },
  });

  try {
    const blocked = await guardSalonApiRoute(salon.id);
    if (blocked) {
      return blocked;
    }
    if (date < getDateKeyInTimeZone(now, timeZone)) {
      return response([]);
    }

    const [location, team] = await Promise.all([
      getPrimaryLocation(salon.id),
      getTechniciansBySalonId(salon.id),
    ]);
    const hours = resolveBookingHoursCeiling({ location, salonBusinessHours: salon.businessHours ?? null });
    const technicians = team.filter(technician =>
      (!technicianId || technician.id === technicianId)
      && technicianSupportsPublicLocation({ technician, locationId: hours.locationId }),
    );
    if (technicians.length === 0) {
      return response([]);
    }

    const openings = await getCalendarDayOpenings({
      salonId: salon.id,
      date,
      now,
      config,
      hours,
      technicians,
      googleBusyWindows: getGoogleCalendarBusyWindowsReadOnly({ salonId: salon.id, startTime: startOfDay, endTime: endOfDay, timeZone, signal: request.signal }),
    });
    return response(openings);
  } catch {
    return Response.json({ error: { message: 'Could not check the calendar for openings. Try again.' } }, { status: 503 });
  }
}
