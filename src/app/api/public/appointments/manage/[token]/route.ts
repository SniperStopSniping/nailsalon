import { and, eq, inArray, isNull, ne, sql } from 'drizzle-orm';

import { verifyAppointmentAccessToken } from '@/libs/appointmentAccess';
import {
  AppointmentManageError,
  runAppointmentManageMutation,
} from '@/libs/appointmentManage';
import { buildAppointmentManageUrl } from '@/libs/appointmentManageUrl';
import { resolveBookingConfigFromSettings } from '@/libs/bookingConfig';
import { loadBookingEmailFinancialSummary } from '@/libs/bookingEmailFinancialSummary.server';
import { loadBookingPolicy } from '@/libs/bookingPolicy';
import { recordClientCancellation } from '@/libs/cancellationPolicy.server';
import { lockTerminalSalonClientWithHandle, sendAppointmentOperationalEmailOnce } from '@/libs/clientLifecycleStabilization';
import { assertCustomerPaymentLifecycleMutable, CustomerPaymentLifecycleBlockedError, customerPaymentLifecycleBlockedResponse } from '@/libs/customerPayments/server/lifecycleGuard';
import { customerPaymentReservationBlockedResponse, isCustomerPaymentReservationBlocked } from '@/libs/customerPayments/server/reservationGuard';
import { db } from '@/libs/DB';
import { DepositForfeitureBlockedError } from '@/libs/deposits/depositForfeiture';
import type { GoogleCalendarBusyWindow } from '@/libs/googleCalendar';
import {
  enqueueGoogleCalendarAppointmentMutation,
  enqueueGoogleCalendarDeleteInTx,
} from '@/libs/integrationOutbox';
import { resolveManageDepositCheckout } from '@/libs/manageDepositCheckout';
import { getLocationById, getTechnicianById } from '@/libs/queries';
import { sendSalonNotificationEmail } from '@/libs/salonNotificationEmail';
import { evaluateSmartFitSlot, type SmartFitEvaluation } from '@/libs/smartFit';
import { buildSmartFitClientKeys, buildSmartFitDayContext, smartFitServiceScopeAllows } from '@/libs/smartFitBooking';
import { resolveSmartFitConfig } from '@/libs/smartFitConfig';
import {
  hasCommittedSmartFitDiscount,
  type ReschedulePricingInputs,
  resolveSmartFitRescheduleDiscount,
  type SmartFitRescheduleOutcome,
} from '@/libs/smartFitReschedulePolicy';
import {
  buildRescheduleTaxSnapshot,
  validateInvoiceTaxSnapshot,
} from '@/libs/taxConfig';
import {
  formatDateInTimeZone,
  formatTimeInTimeZone,
  getDateKeyInTimeZone,
  getZonedDayBounds,
} from '@/libs/timeZone';
import {
  appointmentAccessTokenSchema,
  appointmentAddOnSchema,
  appointmentDepositSchema,
  appointmentSchema,
  appointmentServicesSchema,
  salonSchema,
  serviceSchema,
  technicianSchema,
  type WeeklySchedule,
} from '@/models/Schema';
import type { SalonSettings } from '@/types/salonPolicy';

export const dynamic = 'force-dynamic';

function escapeHtml(value: string): string {
  return value.replace(/[&<>'"]/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '\'': '&#39;', '"': '&quot;' })[character]!);
}

/**
 * Evaluate the destination slot with the normal Smart Fit evaluator, so this
 * in-place path can grant a discount on exactly the terms the booking endpoint
 * would. Returns null whenever Smart Fit could not be evaluated (disabled, no
 * assigned technician, technician not working that day) — the policy then
 * grants nothing, which is the safe direction.
 */
async function evaluateSmartFitForNewSlot(args: {
  salonId: string;
  salonSettings: unknown;
  appointment: { id: string; technicianId: string | null; locationId: string | null; totalDurationMinutes: number; bufferMinutes: number | null; salonClientId: string | null; clientPhone: string };
  serviceIds: string[];
  startTime: Date;
  timeZone: string;
  slotIntervalMinutes: number;
  minLeadTimeMinutes: number;
  googleBusyWindows: GoogleCalendarBusyWindow[];
}): Promise<SmartFitEvaluation | null> {
  const config = resolveSmartFitConfig((args.salonSettings as SalonSettings | null | undefined) ?? null);
  const serviceId = args.serviceIds[0];
  if (!config.enabled || !args.appointment.technicianId || !serviceId) {
    return null;
  }
  if (!smartFitServiceScopeAllows(config, args.serviceIds)) {
    return null;
  }

  const technician = await getTechnicianById(args.appointment.technicianId, args.salonId);
  if (!technician) {
    return null;
  }
  const date = getDateKeyInTimeZone(args.startTime, args.timeZone);
  const { startOfDay, endOfDay } = getZonedDayBounds(date, args.timeZone);
  const policy = await loadBookingPolicy({
    salonId: args.salonId,
    technicianIds: [technician.id],
    date,
    selectedDate: startOfDay,
    startOfDay,
    endOfDay,
    // The appointment being moved must not count as its own neighbour.
    excludedAppointmentId: args.appointment.id,
  });
  const location = args.appointment.locationId
    ? await getLocationById(args.appointment.locationId, args.salonId)
    : null;

  const day = buildSmartFitDayContext({
    technicianId: technician.id,
    weeklySchedule: technician.weeklySchedule as WeeklySchedule | null,
    override: policy.overridesByTechnician.get(technician.id) ?? null,
    isOnTimeOff: policy.timeOffTechnicianIds.has(technician.id),
    appointments: policy.appointmentsByTechnician.get(technician.id) ?? [],
    blockedSlots: policy.blockedSlotsByTechnician.get(technician.id) ?? [],
    googleBusyWindows: args.googleBusyWindows,
    locationId: location?.id ?? null,
    locationBusinessHours: location?.businessHours ?? undefined,
    date,
    timeZone: args.timeZone,
    slotIntervalMinutes: args.slotIntervalMinutes,
    gridAnchorMs: startOfDay.getTime(),
    minLeadTimeMinutes: args.minLeadTimeMinutes,
    nowMs: Date.now(),
  });
  if (!day) {
    return null;
  }

  return evaluateSmartFitSlot({
    config,
    candidate: {
      startMs: args.startTime.getTime(),
      visibleDurationMinutes: args.appointment.totalDurationMinutes,
      bufferMinutes: args.appointment.bufferMinutes ?? 0,
      serviceId,
      technicianId: technician.id,
      locationId: location?.id ?? null,
      clientKeys: buildSmartFitClientKeys({
        salonClientId: args.appointment.salonClientId,
        clientPhone: args.appointment.clientPhone,
      }),
    },
    day,
  });
}

async function loadManagedAppointment(token: string) {
  const capability = await verifyAppointmentAccessToken(token);
  if (!capability) {
    return null;
  }
  const serviceRows = await db
    .select({
      nameSnapshot: appointmentServicesSchema.nameSnapshot,
      name: serviceSchema.name,
      serviceId: appointmentServicesSchema.serviceId,
    })
    .from(appointmentServicesSchema)
    .innerJoin(appointmentSchema, and(
      eq(appointmentSchema.id, appointmentServicesSchema.appointmentId),
      eq(appointmentSchema.salonId, capability.salonId),
    ))
    .leftJoin(serviceSchema, eq(serviceSchema.id, appointmentServicesSchema.serviceId))
    .where(eq(appointmentServicesSchema.appointmentId, capability.appointmentId));
  const [details] = await db
    .select({
      salonName: salonSchema.name,
      salonSlug: salonSchema.slug,
      salonCustomDomain: salonSchema.customDomain,
      // S7 (Stage 1): `salonEmail` was selected here but never serialized — the
      // response's `salon` object is `{ name, slug }`. Removed so the query
      // stops pulling contact PII this route has no use for.
      technicianName: technicianSchema.name,
    })
    .from(appointmentSchema)
    .innerJoin(salonSchema, eq(salonSchema.id, appointmentSchema.salonId))
    .leftJoin(technicianSchema, and(eq(technicianSchema.id, appointmentSchema.technicianId), eq(technicianSchema.salonId, appointmentSchema.salonId)))
    .where(and(eq(appointmentSchema.id, capability.appointmentId), eq(appointmentSchema.salonId, capability.salonId)))
    .limit(1);
  if (!details) {
    return null;
  }
  const addOnRows = await db
    .select({
      addOnId: appointmentAddOnSchema.addOnId,
      quantity: appointmentAddOnSchema.quantitySnapshot,
    })
    .from(appointmentAddOnSchema)
    .where(eq(appointmentAddOnSchema.appointmentId, capability.appointmentId));
  return {
    capability,
    details,
    serviceNames: serviceRows.map(row => row.nameSnapshot || row.name || 'Appointment'),
    serviceIds: serviceRows.map(row => row.serviceId).filter((id): id is string => Boolean(id)),
    addOns: addOnRows.map(row => ({ addOnId: row.addOnId, quantity: row.quantity })),
  };
}

export async function GET(_request: Request, context: { params: Promise<{ token: string }> }) {
  const managed = await loadManagedAppointment((await context.params).token);
  if (!managed) {
    return Response.json({ error: { code: 'MANAGE_LINK_INVALID', message: 'This appointment link is invalid or expired.' } }, { status: 404 });
  }
  const { appointment } = managed.capability;
  // READ-ONLY deposit-hold state. Every MUTATING manage-token handler keeps
  // rejecting holds; this only lets the client see that a deposit is owed and
  // reach the payment page again.
  const [financialSummary, depositForResumeRows] = appointment.status === 'awaiting_payment'
    ? await Promise.all([
      loadBookingEmailFinancialSummary({
        salonId: appointment.salonId,
        appointmentId: appointment.id,
      }),
      db
        .select({
          amountCents: appointmentDepositSchema.amountCents,
          currency: appointmentDepositSchema.currency,
          checkoutUrl: appointmentDepositSchema.stripeCheckoutUrl,
        })
        .from(appointmentDepositSchema)
        .where(and(
          eq(appointmentDepositSchema.salonId, appointment.salonId),
          eq(appointmentDepositSchema.appointmentId, appointment.id),
          eq(appointmentDepositSchema.status, 'checkout_created'),
        ))
        .limit(1),
    ])
    : [null, []];
  const depositCheckout = appointment.status === 'awaiting_payment'
    ? resolveManageDepositCheckout({
      invoiceCurrency: appointment.invoiceCurrency,
      financialSummary,
      deposit: depositForResumeRows[0] ?? null,
    })
    : null;
  return Response.json({ data: {
    appointment: {
      id: appointment.id,
      clientName: appointment.clientName,
      startTime: appointment.startTime,
      endTime: appointment.endTime,
      status: appointment.status,
      totalPrice: appointment.totalPrice,
      ...(appointment.status === 'awaiting_payment'
        ? {
            depositHoldExpiresAt: appointment.depositHoldExpiresAt,
            depositCheckoutUrl: depositCheckout?.checkoutUrl ?? null,
          }
        : {}),
    },
    salon: { name: managed.details.salonName, slug: managed.details.salonSlug },
    technicianName: managed.details.technicianName,
    serviceNames: managed.serviceNames,
    expiresAt: managed.capability.expiresAt,
  } });
}

/**
 * Customer-initiated reschedule.
 *
 * Authority comes ONLY from the capability token in the path: it resolves the
 * appointment and salon server-side, so no appointment id is accepted from the
 * client and a token can never reach another salon's rows. The move itself
 * delegates to the same engine staff use — it updates the existing row in
 * place (identity, client, services, add-ons and pricing preserved) and
 * re-validates availability inside the transaction with the appointment
 * excluded from its own conflict check, so a slot claimed between display and
 * submit fails atomically instead of double-booking.
 */
export async function POST(request: Request, context: { params: Promise<{ token: string }> }) {
  const body = await request.json().catch(() => null) as { action?: string; startTime?: unknown } | null;
  if (body?.action !== 'reschedule') {
    return Response.json({ error: { code: 'INVALID_ACTION', message: 'Only rescheduling is supported here.' } }, { status: 400 });
  }
  if (typeof body.startTime !== 'string' || !body.startTime.trim()) {
    return Response.json({ error: { code: 'START_TIME_REQUIRED', message: 'A new start time is required.' } }, { status: 400 });
  }
  const startTime = new Date(body.startTime);
  if (Number.isNaN(startTime.getTime())) {
    return Response.json({ error: { code: 'START_TIME_INVALID', message: 'That start time could not be read.' } }, { status: 400 });
  }

  const managed = await loadManagedAppointment((await context.params).token);
  if (!managed) {
    return Response.json({ error: { code: 'MANAGE_LINK_INVALID', message: 'This appointment link is invalid or expired.' } }, { status: 404 });
  }
  const { appointment } = managed.capability;
  if (!['pending', 'confirmed'].includes(appointment.status)) {
    return Response.json({ error: { code: 'APPOINTMENT_NOT_ACTIVE', message: 'This appointment is no longer active.' } }, { status: 409 });
  }

  const bookingConfig = resolveBookingConfigFromSettings(managed.capability.salonSettings);

  // Submitting the current time is not a reschedule. Return truthfully and
  // touch nothing: no write, no calendar sync, no notification.
  if (startTime.getTime() === appointment.startTime.getTime()) {
    return Response.json({ data: { status: 'unchanged', appointmentId: appointment.id } });
  }

  if (startTime.getTime() <= Date.now()) {
    return Response.json({ error: { code: 'START_TIME_IN_PAST', message: 'Choose a time in the future.' } }, { status: 400 });
  }

  if (startTime.getTime() < Date.now() + bookingConfig.minimumNoticeMinutes * 60_000) {
    return Response.json({ error: { code: 'TOO_SOON', message: 'That time is too soon for this salon’s booking notice. Please choose a later available time.' } }, { status: 400 });
  }

  // Only times on the salon's published slot grid are accepted — the grid the
  // availability endpoint anchors to the salon-local start of day.
  const { startOfDay } = getZonedDayBounds(
    getDateKeyInTimeZone(startTime, bookingConfig.timezone),
    bookingConfig.timezone,
  );
  const offsetMinutes = (startTime.getTime() - startOfDay.getTime()) / 60000;
  if (!Number.isInteger(offsetMinutes) || offsetMinutes % bookingConfig.slotIntervalMinutes !== 0) {
    return Response.json({ error: { code: 'START_TIME_OFF_GRID', message: 'Choose one of the offered times.' } }, { status: 400 });
  }

  // Captured before the move so the salon alert reports the real previous
  // schedule rather than the row's post-update state.
  const previousSchedule = {
    appointmentId: appointment.id,
    startTime: appointment.startTime.toISOString(),
    endTime: appointment.endTime.toISOString(),
    technicianName: managed.details.technicianName,
    serviceSummary: managed.serviceNames.join(', ') || 'Appointment',
    discountLabel: appointment.discountLabel,
    discountAmountCents: appointment.discountAmountCents ?? 0,
    totalPriceCents: appointment.totalPrice,
  };

  // Availability hides Google-busy times; the submit must re-assert that, with
  // this appointment's own mirrored event excluded (it is moving, not staying).
  // The engine below owns the CRM-side conflict check inside its transaction.
  let googleBusyWindows: GoogleCalendarBusyWindow[] = [];
  try {
    const { getGoogleCalendarBusyWindows, isBusyWindowConflict } = await import('@/libs/googleCalendar');
    const { startOfDay, endOfDay } = getZonedDayBounds(
      getDateKeyInTimeZone(startTime, bookingConfig.timezone),
      bookingConfig.timezone,
    );
    googleBusyWindows = await getGoogleCalendarBusyWindows({
      salonId: managed.capability.salonId,
      startTime: startOfDay,
      endTime: endOfDay,
      timeZone: bookingConfig.timezone,
      excludeAppointmentId: managed.capability.appointmentId,
    });
    const blockedEndTime = new Date(
      startTime.getTime()
      + (appointment.totalDurationMinutes + (appointment.bufferMinutes ?? 0)) * 60 * 1000,
    );
    if (isBusyWindowConflict(startTime, blockedEndTime, googleBusyWindows)) {
      return Response.json({ error: { code: 'APPOINTMENT_CONFLICT', message: 'That time was just taken. Please pick another.' } }, { status: 409 });
    }
  } catch (googleError) {
    // Fail closed, exactly like the booking endpoint: never move a customer
    // onto a slot we could not verify.
    console.error('[AppointmentManageLink] Google availability check failed during reschedule', {
      salonId: managed.capability.salonId,
      error: googleError,
    });
    return Response.json({ error: { code: 'AVAILABILITY_UNVERIFIED', message: 'We could not confirm that time. Please try again shortly.' } }, { status: 503 });
  }

  let result;
  try {
    result = await runAppointmentManageMutation({
      appointmentId: managed.capability.appointmentId,
      salonId: managed.capability.salonId,
      operation: 'move',
      startTime,
      // Customers move their own booking in time only. They never reassign
      // the technician, and the engine keeps the existing one.
      canReassignTechnician: false,
      includeMutationApplied: true,
    });
  } catch (error) {
    if (error instanceof AppointmentManageError) {
      return Response.json({ error: { code: error.code, message: error.message } }, { status: error.status });
    }
    console.error('[AppointmentManageLink] Reschedule failed', {
      salonId: managed.capability.salonId,
      appointmentId: managed.capability.appointmentId,
      error,
    });
    return Response.json({ error: { code: 'INTERNAL_ERROR', message: 'The appointment could not be moved. Please try again.' } }, { status: 500 });
  }

  // Smart Fit, through the SAME shared policy the booking endpoint uses.
  // Pricing inputs cannot change on this path (service, add-ons and quantities
  // are fixed), so a committed discount is always preserved — the row is never
  // touched. The only write here is the parity case: an appointment carrying no
  // discount moving into a slot that genuinely qualifies.
  let smartFitOutcome: SmartFitRescheduleOutcome = 'none';
  try {
    const pricingInputs: ReschedulePricingInputs = {
      subtotalBeforeDiscountCents: appointment.subtotalBeforeDiscountCents
        ?? appointment.totalPrice + (appointment.discountAmountCents ?? 0),
      serviceIds: managed.serviceIds,
      addOns: managed.addOns,
    };
    const newSlotEvaluation = hasCommittedSmartFitDiscount(appointment)
      ? null // Preserved discounts never depend on the new slot re-qualifying.
      : await evaluateSmartFitForNewSlot({
        salonId: managed.capability.salonId,
        salonSettings: managed.capability.salonSettings,
        appointment: {
          id: appointment.id,
          technicianId: appointment.technicianId,
          locationId: appointment.locationId,
          totalDurationMinutes: appointment.totalDurationMinutes,
          bufferMinutes: appointment.bufferMinutes,
          salonClientId: appointment.salonClientId,
          clientPhone: appointment.clientPhone,
        },
        serviceIds: managed.serviceIds,
        startTime,
        timeZone: bookingConfig.timezone,
        slotIntervalMinutes: bookingConfig.slotIntervalMinutes,
        minLeadTimeMinutes: bookingConfig.minimumNoticeMinutes,
        googleBusyWindows,
      });

    const decision = resolveSmartFitRescheduleDiscount({
      base: {
        kind: 'none',
        subtotalBeforeDiscountCents: pricingInputs.subtotalBeforeDiscountCents,
        discountAmountCents: 0,
        finalTotalCents: pricingInputs.subtotalBeforeDiscountCents,
        reward: null,
        firstVisit: null,
      },
      config: resolveSmartFitConfig((managed.capability.salonSettings as SalonSettings | null | undefined) ?? null),
      committed: appointment,
      // Identical by construction on this path — the move changes time only.
      originalPricing: pricingInputs,
      nextPricing: pricingInputs,
      newSlotEvaluation,
    });
    if (decision.outcome === 'granted') {
      // Guarded on the discount still being absent, so a retried request can
      // never stack a second discount onto the same appointment.
      const applied = await db.transaction(async (tx) => {
        const [locked] = await tx.select().from(appointmentSchema).where(and(
          eq(appointmentSchema.id, managed.capability.appointmentId),
          eq(appointmentSchema.salonId, managed.capability.salonId),
        )).for('update').limit(1);
        if (!locked || locked.discountType) {
          return false;
        }
        await assertCustomerPaymentLifecycleMutable(tx, managed.capability.salonId, managed.capability.appointmentId);
        const mutationVersion = new Date(Math.max(
          Date.now(),
          locked.updatedAt.getTime() + 1,
        ));
        await tx.execute(sql`
          SELECT ${salonSchema.id}
          FROM ${salonSchema}
          WHERE ${salonSchema.id} = ${managed.capability.salonId}
          FOR SHARE NOWAIT
        `);
        const [lockedSalonFinancials] = await tx
          .select({ settings: salonSchema.settings })
          .from(salonSchema)
          .where(eq(salonSchema.id, managed.capability.salonId))
          .limit(1);
        if (!lockedSalonFinancials) {
          throw new Error('SALON_NOT_FOUND_DURING_RESCHEDULE_PRICING');
        }
        const serviceLineTotalCents = locked.basePriceCents
          ?? Math.max(
            0,
            pricingInputs.subtotalBeforeDiscountCents
            - (locked.addOnsPriceCents ?? 0),
          );
        const addOnLineTotalCents = locked.addOnsPriceCents ?? 0;
        const rescheduleTaxSnapshot = locked.invoiceCurrency
          ? buildRescheduleTaxSnapshot({
            settings: (lockedSalonFinancials.settings as SalonSettings | null | undefined) ?? null,
            capturedAt: mutationVersion,
            currency: locked.invoiceCurrency,
            serviceLineTotalCents,
            addOnLineTotalCents,
            discountCents: decision.discountAmountCents,
          })
          : null;
        if (rescheduleTaxSnapshot) {
          const validation = validateInvoiceTaxSnapshot(rescheduleTaxSnapshot, {
            expectedKind: 'booking_estimate',
            expectedCurrency: locked.invoiceCurrency,
            expectedScalars: {
              bookingTotalPriceCents: decision.finalTotalCents,
            },
          });
          if (!validation.ok) {
            throw new Error(`RESCHEDULE_TAX_SNAPSHOT_INVALID:${validation.code}`);
          }
        }
        const [discounted] = await tx.update(appointmentSchema)
          .set({
            discountType: decision.discountType,
            discountLabel: decision.discountLabel,
            discountPercent: decision.discountPercent,
            discountAmountCents: decision.discountAmountCents,
            subtotalBeforeDiscountCents: pricingInputs.subtotalBeforeDiscountCents,
            totalPrice: decision.finalTotalCents,
            ...(rescheduleTaxSnapshot ? { rescheduleTaxSnapshot } : {}),
            discountAppliedAt: new Date(),
            updatedAt: mutationVersion,
          })
          .where(and(
            eq(appointmentSchema.id, managed.capability.appointmentId),
            eq(appointmentSchema.salonId, managed.capability.salonId),
            isNull(appointmentSchema.discountType),
          ))
          .returning();
        if (discounted) {
          await enqueueGoogleCalendarAppointmentMutation(tx, {
            appointmentId: discounted.id,
            salonId: discounted.salonId,
            mutationVersion: discounted.updatedAt,
          });
          return true;
        }
        return false;
      });
      smartFitOutcome = applied ? 'granted' : 'none';
    } else {
      smartFitOutcome = decision.outcome;
    }
  } catch (smartFitError) {
    if (smartFitError instanceof CustomerPaymentLifecycleBlockedError) {
      return customerPaymentLifecycleBlockedResponse(smartFitError);
    }
    smartFitOutcome = 'none';
    // Pricing is a bonus here; never fail a committed move over it.
    console.error('[AppointmentManageLink] Smart Fit evaluation failed after the move committed:', {
      salonId: managed.capability.salonId,
      appointmentId: managed.capability.appointmentId,
      error: smartFitError,
    });
  }

  // The calendar mutation was durably queued in the same transaction as the
  // move. Provider delivery remains asynchronous and outside this request.
  if (result.mutationApplied) {
    try {
      const timeZone = bookingConfig.timezone;
      const newStart = new Date(result.detail.appointment.startTime);
      const date = formatDateInTimeZone(newStart.toISOString(), { weekday: 'long', month: 'long', day: 'numeric' }, timeZone);
      const time = formatTimeInTimeZone(newStart.toISOString(), {}, timeZone);
      const manageUrl = buildAppointmentManageUrl(
        { slug: managed.details.salonSlug, customDomain: managed.details.salonCustomDomain },
        (await context.params).token,
      );
      const text = `Your ${managed.details.salonName} appointment has been moved to ${date} at ${time}.\n\nView, reschedule, or cancel: ${manageUrl}`;
      await sendAppointmentOperationalEmailOnce({
        salonId: managed.capability.salonId,
        appointmentId: managed.capability.appointmentId,
        purpose: 'client_appointment_rescheduled',
        eventVersion: [
          previousSchedule.startTime,
          previousSchedule.endTime,
          result.detail.appointment.startTime,
          result.detail.appointment.endTime,
        ].join(':'),
        prepare: () => ({
          subject: `${managed.details.salonName} appointment rescheduled`,
          text,
          html: `<p>Your <strong>${escapeHtml(managed.details.salonName)}</strong> appointment has been moved to <strong>${escapeHtml(date)} at ${escapeHtml(time)}</strong>.</p><p><a href="${escapeHtml(manageUrl)}">View, reschedule, or cancel</a></p>`,
        }),
      });
    } catch {
      console.error('[AppointmentManageLink] Reschedule confirmation email failed after the move committed:', {
        salonId: managed.capability.salonId,
        appointmentId: managed.capability.appointmentId,
      });
    }
  }

  // Salon side: deduped on (appointment, event, previous schedule), so a retry
  // of the same move never produces a second alert.
  try {
    await sendSalonNotificationEmail({
      salonId: managed.capability.salonId,
      appointmentId: managed.capability.appointmentId,
      event: 'rescheduled',
      source: 'client_manage_link',
      previous: previousSchedule,
    });
  } catch (notificationError) {
    console.error('[SALON NOTIFICATION] Reschedule alert failed after the move committed:', {
      salonId: managed.capability.salonId,
      appointmentId: managed.capability.appointmentId,
      error: notificationError,
    });
  }

  return Response.json({ data: {
    status: 'rescheduled',
    appointmentId: result.detail.appointment.id,
    startTime: result.detail.appointment.startTime,
    endTime: result.detail.appointment.endTime,
    smartFit: smartFitOutcome,
  } });
}

export async function PATCH(request: Request, context: { params: Promise<{ token: string }> }) {
  const body = await request.json().catch(() => null) as { action?: string; reason?: string } | null;
  if (body?.action !== 'cancel') {
    return Response.json({ error: { code: 'INVALID_ACTION', message: 'Only cancellation is supported here.' } }, { status: 400 });
  }
  const managed = await loadManagedAppointment((await context.params).token);
  if (!managed) {
    return Response.json({ error: { code: 'MANAGE_LINK_INVALID', message: 'This appointment link is invalid or expired.' } }, { status: 404 });
  }
  // A valid customer capability can cancel any pending/confirmed appointment,
  // including last-minute changes. The locked status check below is authoritative.

  let result;
  try {
    result = await db.transaction(async (tx) => {
      // Match the booking and owner paths' client -> appointment -> deposit
      // lock order. Two cancellations for one client must observe one another.
      // An older capability may omit the optional client link entirely.
      // Treat that as an unlinked visit, never as a different client.
      const clientId = managed.capability.appointment.salonClientId ?? null;
      if (clientId) {
        await lockTerminalSalonClientWithHandle(tx, { salonId: managed.capability.salonId, clientId, allowArchived: true });
      }
      const [locked] = await tx.select().from(appointmentSchema).where(and(
        eq(appointmentSchema.id, managed.capability.appointmentId),
        eq(appointmentSchema.salonId, managed.capability.salonId),
      )).for('update').limit(1);
      if (!locked || locked.deletedAt || locked.salonClientId !== clientId || !['pending', 'confirmed'].includes(locked.status)) {
        return null;
      }
      await assertCustomerPaymentLifecycleMutable(tx, managed.capability.salonId, managed.capability.appointmentId);
      const cancelledAt = new Date();
      const mutationVersion = new Date(Math.max(
        cancelledAt.getTime(),
        locked.updatedAt.getTime() + 1,
      ));
      const [terminalAppointment] = await tx
        .update(appointmentSchema)
        .set({
          status: 'cancelled',
          cancelReason: 'client_request',
          canvasState: 'cancelled',
          canvasStateUpdatedAt: mutationVersion,
          updatedAt: mutationVersion,
        })
        .where(and(
          eq(appointmentSchema.id, managed.capability.appointmentId),
          eq(appointmentSchema.salonId, managed.capability.salonId),
          inArray(appointmentSchema.status, ['pending', 'confirmed']),
        ))
        .returning();
      if (!terminalAppointment) {
        return null;
      }

      const cancellation = await recordClientCancellation(tx, terminalAppointment, cancelledAt);
      const { materializeAppointmentLifecycle } = await import('@/libs/communicationMaterialization');
      await materializeAppointmentLifecycle({
        tx,
        appointment: terminalAppointment,
        eventType: 'appointment_cancelled',
        supersede: true,
        manageUrl: buildAppointmentManageUrl(
          { slug: managed.details.salonSlug, customDomain: managed.details.salonCustomDomain },
          (await context.params).token,
        ),
      });

      await enqueueGoogleCalendarDeleteInTx(tx, {
        appointmentId: terminalAppointment.id,
        salonId: terminalAppointment.salonId,
        mutationVersion: terminalAppointment.updatedAt,
        googleCalendarEventId: terminalAppointment.googleCalendarEventId,
      });
      return { cancelled: terminalAppointment, cancellation };
    });
  } catch (error) {
    if (isCustomerPaymentReservationBlocked(error)) {
      return customerPaymentReservationBlockedResponse();
    }
    if (error instanceof CustomerPaymentLifecycleBlockedError) {
      return customerPaymentLifecycleBlockedResponse(error);
    }
    if (error instanceof DepositForfeitureBlockedError) {
      return Response.json({ error: { code: error.code, message: 'Please contact the salon to review your deposit before cancelling.' } }, { status: 409 });
    }
    throw error;
  }
  if (!result) {
    return Response.json({ error: { code: 'APPOINTMENT_NOT_ACTIVE', message: 'This appointment is no longer active.' } }, { status: 409 });
  }

  const { cancelled, cancellation } = result;

  // The capability remains valid so the customer can see the cancellation.
  // Revoke any other stale capabilities for the same appointment.
  try {
    await db.update(appointmentAccessTokenSchema)
      .set({ revokedAt: new Date() })
      .where(and(
        eq(appointmentAccessTokenSchema.salonId, managed.capability.salonId),
        eq(appointmentAccessTokenSchema.appointmentId, managed.capability.appointmentId),
        ne(appointmentAccessTokenSchema.id, managed.capability.tokenId),
      ));
  } catch {
    console.error('[AppointmentManageLink] Stale capability cleanup failed after cancellation:', {
      salonId: cancelled.salonId,
      appointmentId: cancelled.id,
    });
  }

  // Finish calendar and capability bookkeeping before calling the external
  // provider. The cancellation is already committed and this event is
  // independently deduped.
  try {
    const text = `Your appointment with ${managed.details.salonName} has been cancelled.`;
    await sendAppointmentOperationalEmailOnce({
      salonId: cancelled.salonId,
      appointmentId: cancelled.id,
      purpose: 'client_appointment_cancelled',
      eventVersion: (cancelled.updatedAt ?? new Date()).toISOString(),
      prepare: () => ({
        subject: `${managed.details.salonName} appointment cancelled`,
        text,
        html: `<p>${escapeHtml(text)}</p>`,
      }),
    });
  } catch {
    console.error('[AppointmentManageLink] Cancellation confirmation email failed after the cancellation committed:', {
      salonId: cancelled.salonId,
      appointmentId: cancelled.id,
    });
  }

  // The status guard above means `cancelled` is only set on a real transition,
  // so an already-cancelled appointment returns 409 and never re-notifies.
  // Failures here must not undo a cancellation the client already saw succeed.
  try {
    await sendSalonNotificationEmail({
      salonId: cancelled.salonId,
      appointmentId: cancelled.id,
      event: 'cancelled',
      source: 'client_manage_link',
      cancellation: {
        reason: cancelled.cancelReason,
        cancelledAt: (cancelled.updatedAt ?? new Date()).toISOString(),
      },
    });
  } catch (notificationError) {
    console.error('[SALON NOTIFICATION] Cancellation alert failed after the cancellation committed:', {
      salonId: cancelled.salonId,
      appointmentId: cancelled.id,
      error: notificationError,
    });
  }

  return Response.json({ data: { status: 'cancelled', cancellation } });
}
