import 'server-only';

import { and, asc, eq, gte, isNull, lte, sql } from 'drizzle-orm';

import { completeAppointment } from '@/libs/appointmentCompletion.server';
import { db } from '@/libs/DB';
import { nightlyCompletionWindow } from '@/libs/nightlyCompletionPolicy';
import { appointmentSchema, salonSchema } from '@/models/Schema';

/**
 * The authenticated reminders job ticks at :00, :15, :30 and :45 UTC.
 * Use the salon's calendar to select today's visits and repeat the checks
 * under the checkout locks. A retry sees only still-confirmed appointments.
 */
export async function runNightlyAppointmentCompletion() {
  const now = new Date();
  const summary = { scanned: 0, completed: 0, skipped: 0, failed: 0 };
  // Leave headroom in the shared 300s function. Shift the first salon on
  // each tick so a large queue cannot monopolize all four attempts.
  const deadline = now.getTime() + 210_000;
  const salons = await db.select({
    id: salonSchema.id,
    timezone: sql<string | null>`${salonSchema.settings} #>> '{booking,timezone}'`,
  })
    .from(salonSchema)
    .where(and(
      eq(salonSchema.isActive, true),
      isNull(salonSchema.deletedAt),
      sql`${salonSchema.settings} -> 'nightlyAppointmentCompletion' = 'true'::jsonb`,
    )).orderBy(asc(salonSchema.id));

  const due = salons.flatMap((salon) => {
    const window = nightlyCompletionWindow({
      nightlyAppointmentCompletion: true,
      booking: { timezone: salon.timezone ?? undefined },
    }, now);
    return window ? [{ id: salon.id, window }] : [];
  });
  const offset = Math.floor(now.getTime() / 900_000) % Math.max(1, due.length);
  for (const { id, window } of [...due.slice(offset), ...due.slice(0, offset)]) {
    if (Date.now() >= deadline) {
      break;
    }
    const candidates = await db.select().from(appointmentSchema).where(and(
      eq(appointmentSchema.salonId, id),
      eq(appointmentSchema.status, 'confirmed'),
      isNull(appointmentSchema.deletedAt),
      isNull(appointmentSchema.completedAt),
      gte(appointmentSchema.startTime, window.start),
      lte(appointmentSchema.endTime, window.cutoff),
    )).orderBy(asc(appointmentSchema.endTime), asc(appointmentSchema.id)).limit(150);

    for (const appointment of candidates) {
      if (Date.now() >= deadline) {
        break;
      }
      summary.scanned += 1;
      try {
        const result = await completeAppointment({ actorRole: 'nightly', appointment });
        if (result.ok) {
          summary.completed += 1;
        } else if (result.status >= 500) {
          summary.failed += 1;
        } else {
          summary.skipped += 1;
        }
      } catch {
        summary.failed += 1;
      }
    }
  }
  if (summary.failed || summary.skipped) {
    console.warn('[nightly-completion] Some visits remain for review', summary);
  }
  return summary;
}
