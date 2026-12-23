import 'server-only';

import { eq } from 'drizzle-orm';

import { completeAppointmentSchema } from '@/libs/appointmentCompletionContract';
import type { db } from '@/libs/DB';
import { type Appointment, appointmentAddOnSchema, appointmentServicesSchema } from '@/models/Schema';

/**
 * The caller holds the appointment lock. Finalize only the booked items,
 * prices and discount. Anything requiring an actual price decision stays
 * open for staff. Never look up today's catalog prices or infer a tender.
 */
export async function nightlyCheckoutPayload(tx: Pick<typeof db, 'select'>, appointment: Appointment) {
  const services = await tx.select().from(appointmentServicesSchema)
    .where(eq(appointmentServicesSchema.appointmentId, appointment.id));
  const addOns = await tx.select().from(appointmentAddOnSchema)
    .where(eq(appointmentAddOnSchema.appointmentId, appointment.id));
  if (addOns.some(item => item.priceModeSnapshot === 'manual_confirmation'
    || item.unitPriceCentsSnapshot * item.quantitySnapshot !== item.lineTotalCentsSnapshot)) {
    return null;
  }
  const finalItems = [
    ...services.map(row => ({
      kind: 'service' as const,
      catalogServiceId: row.serviceId,
      name: row.nameSnapshot ?? 'Service',
      quantity: 1,
      unitPriceCents: row.priceCentsSnapshot ?? row.priceAtBooking,
      durationMinutes: row.durationMinutesSnapshot ?? row.durationAtBooking,
    })),
    ...addOns.map(row => ({
      kind: 'addon' as const,
      catalogAddOnId: row.addOnId,
      name: row.nameSnapshot,
      quantity: row.quantitySnapshot,
      unitPriceCents: row.unitPriceCentsSnapshot,
      durationMinutes: row.lineDurationMinutesSnapshot,
    })),
  ];
  const discountCents = appointment.discountAmountCents ?? 0;
  const subtotal = finalItems.reduce((sum, item) => sum + item.quantity * item.unitPriceCents, 0);
  if (!finalItems.length || subtotal - discountCents !== appointment.totalPrice) {
    return null;
  }
  const result = completeAppointmentSchema.safeParse({
    finalItems,
    discountCents,
    discountReason: appointment.discountLabel ?? undefined,
    tipCents: appointment.tipCents,
    skipPhotoValidation: true,
    payments: [],
  });
  return result.success ? result.data : null;
}
