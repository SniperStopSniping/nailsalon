import { and, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import { z } from 'zod';

import {
  ACTIVE_APPOINTMENT_STATUSES,
  getActiveAppointmentsForCanonicalClientWithHandle,
} from '@/libs/activeAppointments';
import { validateAppointmentTaxSnapshotChain } from '@/libs/appointmentTaxSnapshot';
import {
  lockTechnicianAndAssertSlotFree,
  SlotConflictError,
} from '@/libs/bookingConflictGuard';
import { sendBookingNotificationsForAppointmentCancelled } from '@/libs/bookingNotifications';
import { recordClientCancellation } from '@/libs/cancellationPolicy.server';
import {
  ClientLifecycleStabilizationError,
  lockOperationalSalonClientContactWithHandle,
  resolveCanonicalSalonClientIdentityWithHandle,
  resolveOperationalSalonClientByPhoneWithHandle,
  resolveTerminalSalonClientWithHandle,
  withClientLifecycleTransactionRetry,
} from '@/libs/clientLifecycleStabilization';
import { assertCustomerPaymentLifecycleMutable, CustomerPaymentLifecycleBlockedError, customerPaymentLifecycleBlockedResponse } from '@/libs/customerPayments/server/lifecycleGuard';
import { customerPaymentReservationBlockedResponse, isCustomerPaymentReservationBlocked } from '@/libs/customerPayments/server/reservationGuard';
import { db } from '@/libs/DB';
import { resolveDepositCredit } from '@/libs/depositCredit';
import { loadAppointmentDepositCreditRows } from '@/libs/depositCredit.server';
import {
  DepositForfeitureBlockedError,
  forfeitAppointmentDepositInTx,
} from '@/libs/deposits/depositForfeiture';
import {
  enqueueGoogleCalendarAppointmentMutation,
  enqueueGoogleCalendarDeleteInTx,
} from '@/libs/integrationOutbox';
import { recordNetworkNoShowInTx } from '@/libs/networkNoShow.server';
import { setNetworkNoShowAuditActorInTx } from '@/libs/networkNoShowAudit.server';
import { nextVisitMutationFailure } from '@/libs/nextVisitOffer';
import { NoShowReportingError, noShowReportSchema, validateNoShowReport } from '@/libs/noShowReporting';
import { auditNoShowReportInTx } from '@/libs/noShowReporting.server';
import {
  getAppointmentServiceNames,
  getSalonById,
  getTechnicianById,
  type updateAppointmentStatus,
} from '@/libs/queries';
import { requireAppointmentAccess } from '@/libs/routeAccessGuards';
import { sendSalonNotificationEmail } from '@/libs/salonNotificationEmail';
import {
  APPOINTMENT_CANCELLATION_REASONS,
  APPOINTMENT_STATUSES,
  appointmentSchema,
  rewardSchema,
  salonClientSchema,
} from '@/models/Schema';
import type { SalonFeatures, SalonSettings } from '@/types/salonPolicy';

// =============================================================================
// REQUEST VALIDATION
// =============================================================================

const updateAppointmentSchema = z.object({
  status: z.enum(APPOINTMENT_STATUSES).optional(),
  noShowReport: noShowReportSchema.optional(),
  // L1 PR5 — widened from CANCEL_REASONS to also accept the dark
  // request-lifecycle reasons. `request_expired` is finalizer-only (rejected
  // below regardless of caller) and `declined_by_salon` is only valid for a
  // pending row with a non-null request_expires_at (also enforced below) —
  // this schema only bounds the VOCABULARY, not eligibility.
  cancelReason: z.enum(APPOINTMENT_CANCELLATION_REASONS).optional(),
});

const CANCELLABLE_STATUSES: Array<(typeof APPOINTMENT_STATUSES)[number]> = [
  'pending',
  'confirmed',
  'in_progress',
];

const TERMINAL_APPOINTMENT_STATUSES = [
  'cancelled',
  'completed',
  'no_show',
] as const;

// =============================================================================
// RESPONSE TYPES
// =============================================================================

type ErrorResponse = {
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
};

type AppointmentRecord = NonNullable<
  Awaited<ReturnType<typeof updateAppointmentStatus>>
>;

type CancellationTransition = {
  applied: boolean;
  appointment: AppointmentRecord;
  conflictStatus: string | null;
  operationalClientPhone: string;
};

type ReactivationTransition = {
  applied: boolean;
  appointment: AppointmentRecord;
  conflictStatus: string | null;
};

type ActiveAppointmentConflictDetail = {
  appointmentId: string;
  startTime: string;
  status: string;
};

class ActiveAppointmentConflictError extends Error {
  /**
   * The other active appointment that blocks this reactivation, when the
   * conflict was detected by the lineage-active selector. Null for the
   * identity failures (unresolvable / relinked canonical client) that reuse
   * this error, because no single row is to blame there.
   */
  readonly conflict: ActiveAppointmentConflictDetail | null;

  constructor(conflict: ActiveAppointmentConflictDetail | null = null) {
    super('CLIENT_ALREADY_HAS_ACTIVE_APPOINTMENT');
    this.name = 'ActiveAppointmentConflictError';
    this.conflict = conflict;
  }
}

function cancellationConflictResponse(status: string): Response {
  return Response.json(
    {
      error: {
        code: 'INVALID_STATE',
        message: `Appointment is already in "${status}" status.`,
      },
    } satisfies ErrorResponse,
    { status: 409 },
  );
}

function depositForfeitureBlockedResponse(error: DepositForfeitureBlockedError): Response {
  return Response.json(
    {
      error: {
        code: error.code,
        message: 'Deposit state must be reconciled before this appointment can be marked no-show.',
        details: {
          depositIds: error.depositIds,
          reason: error.detail,
        },
      },
    } satisfies ErrorResponse,
    { status: 409 },
  );
}

/**
 * A reactivation refused because the client already holds another active
 * booking must SAY SO. Routing it through `reactivationConflictResponse()`
 * with no status collapsed it into the generic "cannot be reactivated safely"
 * fallback, which named an operation the owner never attempted and identified
 * nothing to act on. The blocking row is returned in `details` so the caller
 * can name it and link to it.
 */
function activeAppointmentConflictResponse(
  error: ActiveAppointmentConflictError,
): Response {
  const conflict = error.conflict;
  return Response.json(
    {
      error: {
        code: 'CLIENT_ALREADY_HAS_ACTIVE_APPOINTMENT',
        message: conflict
          ? 'This client already has another active appointment. Cancel or complete that booking before reactivating this one.'
          : 'This client record could not be resolved to a single active booking. Refresh the client and try again.',
        ...(conflict
          ? {
              details: {
                conflictingAppointmentId: conflict.appointmentId,
                conflictingStartTime: conflict.startTime,
                conflictingStatus: conflict.status,
              },
            }
          : {}),
      },
    } satisfies ErrorResponse,
    { status: 409 },
  );
}

function slotConflictResponse(): Response {
  return Response.json(
    {
      error: {
        code: 'APPOINTMENT_CONFLICT',
        message: 'That time is no longer free for the selected technician. Pick another time.',
      },
    } satisfies ErrorResponse,
    { status: 409 },
  );
}

function reactivationConflictResponse(status?: string | null): Response {
  if (status === 'completed_requires_admin_reopen') {
    return Response.json(
      {
        error: {
          code: 'ADMIN_REOPEN_REQUIRED',
          message: 'Completed appointments can only be reopened through the dedicated admin reopen flow.',
        },
      } satisfies ErrorResponse,
      { status: 409 },
    );
  }
  if (status === 'final_invoice_revision_required') {
    return Response.json(
      {
        error: {
          code: 'INVOICE_REVISION_UNSUPPORTED',
          message: 'This finalized invoice cannot be reactivated without immutable invoice revision history.',
        },
      } satisfies ErrorResponse,
      { status: 409 },
    );
  }
  if (status === 'financial_reconciliation_required') {
    return Response.json(
      {
        error: {
          code: 'APPOINTMENT_FINANCIAL_RECONCILIATION_REQUIRED',
          message: 'The appointment financial history must be reconciled before it can be reactivated.',
        },
      } satisfies ErrorResponse,
      { status: 409 },
    );
  }
  if (status === 'deposit_forfeited') {
    return Response.json(
      {
        error: {
          code: 'DEPOSIT_FORFEITURE_REACTIVATION_BLOCKED',
          message: 'This no-show retained a deposit. Refund and reconcile it before reactivating the appointment.',
        },
      } satisfies ErrorResponse,
      { status: 409 },
    );
  }
  if (status === 'request_expired') {
    return Response.json(
      {
        error: {
          code: 'REQUEST_EXPIRED',
          message: 'This request has passed its review deadline and can no longer be confirmed.',
        },
      } satisfies ErrorResponse,
      { status: 409 },
    );
  }
  return Response.json(
    {
      error: {
        code: 'INVALID_STATE',
        message: status
          ? `Appointment cannot be reactivated from "${status}" status.`
          : 'Appointment cannot be reactivated safely.',
      },
    } satisfies ErrorResponse,
    { status: 409 },
  );
}

function pointsRedeemedFromNotes(notes: string | null): number {
  const match = (notes ?? '').match(
    /\[Points redeemed:.*?(\d{1,3}(?:,\d{3})*)\s*pts/,
  );
  return match ? Number.parseInt(match[1]!.replace(/,/g, ''), 10) : 0;
}

// =============================================================================
// PATCH /api/appointments/[id] - Update appointment status
// =============================================================================

export async function PATCH(request: Request, props: { params: Promise<{ id: string }> }): Promise<Response> {
  const params = await props.params;
  try {
    const appointmentId = params.id;
    const access = await requireAppointmentAccess(appointmentId, {
      assignedOnly: true,
      wrongRoleMessage: 'Only salon staff or admins can update this appointment',
      assignmentForbiddenMessage: 'You can only manage your own appointments',
      clientForbiddenMessage: 'You can only update your own appointments',
      tenantForbiddenMessage: 'Appointment does not belong to your salon',
      salonSlugHint: new URL(request.url).searchParams.get('salonSlug'),
    });
    if (!access.ok) {
      return access.response;
    }

    // 1. Parse and validate request body
    const body = await request.json();
    const parsed = updateAppointmentSchema.safeParse(body);

    if (!parsed.success) {
      return Response.json(
        {
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid request data',
            details: parsed.error.flatten(),
          },
        } satisfies ErrorResponse,
        { status: 400 },
      );
    }

    const data = parsed.data;

    // 1b. 'awaiting_payment' is not a status this route may WRITE. It is
    // reachable only by the booking transaction that creates the hold; letting
    // it in here would manufacture a hold on an already-committed appointment,
    // with no deposit row behind it and nothing to reap it.
    if (data.status === 'awaiting_payment') {
      return Response.json(
        {
          error: {
            code: 'VALIDATION_ERROR',
            message: 'awaiting_payment cannot be set through this endpoint',
          },
        } satisfies ErrorResponse,
        { status: 400 },
      );
    }

    // 2. Verify appointment exists
    const existingAppointment = access.appointment;

    // 2b. ...and a hold is not a status this route may write FROM, for any
    // target. Evaluated against `access.appointment` deliberately: that is the
    // same snapshot the blind `updateAppointmentStatus` writer below would act
    // on, so checking it here forecloses the stale-read stomp rather than
    // merely narrowing the window.
    if (existingAppointment.status === 'awaiting_payment') {
      return Response.json(
        {
          error: {
            code: 'HOLD_LOCKED',
            message: 'This appointment is awaiting a deposit payment and cannot be changed.',
          },
        } satisfies ErrorResponse,
        { status: 409 },
      );
    }

    // Completion is a financial write, not a generic status toggle. The
    // canonical checkout endpoint locks tax configuration, deposit history,
    // and payment ledger before issuing the final invoice. Keeping this path
    // status-only would bypass every D6.1 invariant (and legacy reward hooks).
    // The source hold guard remains first so an unpaid hold always reports its
    // stronger immutable-state error regardless of the requested target.
    if (data.status === 'completed') {
      return Response.json(
        {
          error: {
            code: 'CHECKOUT_COMPLETION_REQUIRED',
            message: 'Use the appointment checkout to finalize the invoice and complete this appointment.',
          },
        } satisfies ErrorResponse,
        { status: 409 },
      );
    }

    if (
      existingAppointment.status === 'completed'
      && data.status
      && ACTIVE_APPOINTMENT_STATUSES.includes(
        data.status as (typeof ACTIVE_APPOINTMENT_STATUSES)[number],
      )
    ) {
      return reactivationConflictResponse('completed_requires_admin_reopen');
    }

    // 3. Validate the update makes sense
    if (!data.status && !data.cancelReason) {
      return Response.json(
        {
          error: {
            code: 'NO_UPDATE_PROVIDED',
            message: 'At least one of status or cancelReason must be provided',
          },
        } satisfies ErrorResponse,
        { status: 400 },
      );
    }

    if (access.actorRole === 'client') {
      const isClientCancellation = data.status === 'cancelled'
        && data.cancelReason === 'client_request';

      if (!isClientCancellation) {
        return Response.json(
          {
            error: {
              code: 'FORBIDDEN',
              message: 'Clients can only cancel their own appointments',
            },
          } satisfies ErrorResponse,
          { status: 403 },
        );
      }
    }

    // 4. If cancelReason is provided, status should be 'cancelled'
    if (data.cancelReason && data.status && data.status !== 'cancelled') {
      return Response.json(
        {
          error: {
            code: 'INVALID_STATUS_FOR_CANCEL_REASON',
            message: 'cancelReason can only be set when status is "cancelled"',
          },
        } satisfies ErrorResponse,
        { status: 400 },
      );
    }

    // 4a. `declined_by_salon` must always go through the cancellation
    // transition below — never through the reason-only rewrite at the
    // bottom of this handler (reachable when `cancelReason` is provided
    // WITHOUT `status`, which rule 4 above does not itself forbid), which
    // does not change status and would leave a non-pending row carrying a
    // "declined" reason it never actually transitioned into.
    if (data.cancelReason === 'declined_by_salon' && data.status !== 'cancelled') {
      return Response.json(
        {
          error: {
            code: 'VALIDATION_ERROR',
            message: 'declined_by_salon requires status: "cancelled"',
          },
        } satisfies ErrorResponse,
        { status: 400 },
      );
    }

    // 4b. `request_expired` is the finalizer's exclusive vocabulary
    // (expireApprovalRequest.ts) — no HTTP caller, staff or client, may set
    // it directly.
    if (data.cancelReason === 'request_expired') {
      return Response.json(
        {
          error: {
            code: 'VALIDATION_ERROR',
            message: 'request_expired cannot be set directly; it is applied automatically when a request lapses.',
          },
        } satisfies ErrorResponse,
        { status: 400 },
      );
    }

    // 5. Cancellation is a compare-and-set transaction. Two requests may both
    // authorize against the same snapshot, but only one may transition the
    // appointment and perform dependent economic mutations.
    let cancellationApplied = false;
    let updatedAppointment: AppointmentRecord;
    if (data.status === 'cancelled') {
      const requestedReason
        = data.cancelReason ?? existingAppointment.cancelReason ?? null;

      if (existingAppointment.status === 'cancelled') {
        if (existingAppointment.cancelReason !== requestedReason) {
          return cancellationConflictResponse(existingAppointment.status);
        }
        updatedAppointment = existingAppointment;
      } else if (
        !CANCELLABLE_STATUSES.includes(
          existingAppointment.status as (typeof APPOINTMENT_STATUSES)[number],
        )
      ) {
        return cancellationConflictResponse(existingAppointment.status);
      } else if (
        data.cancelReason === 'declined_by_salon'
        && !(existingAppointment.status === 'pending' && existingAppointment.requestExpiresAt !== null)
      ) {
        // L1 PR5 — declining is only meaningful for a pending explicit
        // request-approval booking. A legacy pending row (NULL expiry) or
        // any confirmed/in_progress appointment is not a "request" to
        // decline — the ordinary cancellation reasons cover those.
        return Response.json(
          {
            error: {
              code: 'VALIDATION_ERROR',
              message: 'declined_by_salon can only be used to decline a pending request-approval booking.',
            },
          } satisfies ErrorResponse,
          { status: 400 },
        );
      } else {
        const transition = await withClientLifecycleTransactionRetry(() =>
          db.transaction(async (tx): Promise<CancellationTransition> => {
            await setNetworkNoShowAuditActorInTx(tx, access.actorRole === 'admin' ? access.admin?.id : access.actorRole === 'staff' ? access.session?.technicianId : null, access.actorRole);
            // Global order: terminal client before the appointment and every
            // other dependent row. Legacy appointments without a stable client
            // retain the existing salon-scoped phone fallback.
            let operationalClient = existingAppointment.salonClientId
              ? await lockOperationalSalonClientContactWithHandle(tx, {
                salonId: existingAppointment.salonId,
                clientId: existingAppointment.salonClientId,
                allowArchived: true,
              })
              : null;
            if (!operationalClient) {
              const terminalClient
                = await resolveOperationalSalonClientByPhoneWithHandle(tx, {
                  salonId: existingAppointment.salonId,
                  phone: existingAppointment.clientPhone,
                  allowArchived: true,
                });
              operationalClient = terminalClient
                ? await lockOperationalSalonClientContactWithHandle(tx, {
                  salonId: existingAppointment.salonId,
                  clientId: terminalClient.id,
                  allowArchived: true,
                })
                : null;
            }
            const currentPhone
              = operationalClient?.phone ?? existingAppointment.clientPhone;
            const [lockedAppointment] = await tx
              .select()
              .from(appointmentSchema)
              .where(
                and(
                  eq(appointmentSchema.id, appointmentId),
                  eq(appointmentSchema.salonId, existingAppointment.salonId),
                ),
              )
              .for('update')
              .limit(1);

            if (!lockedAppointment) {
              return {
                applied: false,
                appointment: existingAppointment,
                conflictStatus: 'missing',
                operationalClientPhone: currentPhone,
              };
            }

            await assertCustomerPaymentLifecycleMutable(tx, existingAppointment.salonId, appointmentId);

            if (lockedAppointment.status === 'cancelled') {
              if (lockedAppointment.cancelReason === requestedReason) {
                return {
                  applied: false,
                  appointment: lockedAppointment,
                  conflictStatus: null,
                  operationalClientPhone: currentPhone,
                };
              }
              return {
                applied: false,
                appointment: lockedAppointment,
                conflictStatus: lockedAppointment.status,
                operationalClientPhone: currentPhone,
              };
            }

            if (!CANCELLABLE_STATUSES.includes(
              lockedAppointment.status as (typeof APPOINTMENT_STATUSES)[number],
            )) {
              return {
                applied: false,
                appointment: lockedAppointment,
                conflictStatus: lockedAppointment.status,
                operationalClientPhone: currentPhone,
              };
            }

            // L1 PR5 — re-validate decline eligibility against the LOCKED row.
            // The pre-transaction check above ran against an unlocked snapshot,
            // and `CANCELLABLE_STATUSES` admits 'confirmed' and 'in_progress',
            // so on its own it would let a decline that was eligible when the
            // request was authorized still apply after another staff member
            // confirmed the appointment in between — silently cancelling a
            // genuinely accepted booking, freeing the slot, deleting the
            // calendar event, and telling the client it was declined.
            if (
              requestedReason === 'declined_by_salon'
              && !(
                lockedAppointment.status === 'pending'
                && lockedAppointment.requestExpiresAt !== null
              )
            ) {
              return {
                applied: false,
                appointment: lockedAppointment,
                conflictStatus: lockedAppointment.status,
                operationalClientPhone: currentPhone,
              };
            }

            const pointsToRefund = pointsRedeemedFromNotes(
              lockedAppointment.notes,
            );
            const cancelledAt = new Date();
            const now = new Date(Math.max(
              cancelledAt.getTime(),
              lockedAppointment.updatedAt.getTime() + 1,
            ));
            const [cancelledAppointment] = await tx
              .update(appointmentSchema)
              .set({
                status: 'cancelled',
                cancelReason: requestedReason,
                canvasState: 'cancelled',
                canvasStateUpdatedAt: now,
                updatedAt: now,
              })
              .where(
                and(
                  eq(appointmentSchema.id, appointmentId),
                  eq(appointmentSchema.salonId, existingAppointment.salonId),
                  eq(appointmentSchema.status, lockedAppointment.status),
                  inArray(appointmentSchema.status, CANCELLABLE_STATUSES),
                ),
              )
              .returning();

            if (!cancelledAppointment) {
              const [currentAppointment] = await tx
                .select({
                  status: appointmentSchema.status,
                  cancelReason: appointmentSchema.cancelReason,
                  updatedAt: appointmentSchema.updatedAt,
                })
                .from(appointmentSchema)
                .where(
                  and(
                    eq(appointmentSchema.id, appointmentId),
                    eq(appointmentSchema.salonId, existingAppointment.salonId),
                  ),
                )
                .limit(1);

              if (
                currentAppointment?.status === 'cancelled'
                && currentAppointment.cancelReason === requestedReason
              ) {
                return {
                  applied: false,
                  appointment: {
                    ...existingAppointment,
                    ...currentAppointment,
                  },
                  conflictStatus: null,
                  operationalClientPhone: currentPhone,
                };
              }

              return {
                applied: false,
                appointment: existingAppointment,
                conflictStatus: currentAppointment?.status ?? 'missing',
                operationalClientPhone: currentPhone,
              };
            }

            // Staff can select "client request" too. Only authenticated
            // customer actions affect attendance or non-refundable terms.
            if (access.actorRole === 'client') {
              await recordClientCancellation(tx, cancelledAppointment, cancelledAt);
            }

            const [linkedReward] = await tx
              .select()
              .from(rewardSchema)
              .where(
                and(
                  eq(rewardSchema.usedInAppointmentId, appointmentId),
                  eq(rewardSchema.salonId, existingAppointment.salonId),
                ),
              )
              .limit(1);

            if (linkedReward && linkedReward.status !== 'used') {
              await tx
                .update(rewardSchema)
                .set({
                  usedInAppointmentId: null,
                  status: 'active',
                })
                .where(
                  and(
                    eq(rewardSchema.id, linkedReward.id),
                    eq(rewardSchema.salonId, existingAppointment.salonId),
                    eq(rewardSchema.usedInAppointmentId, appointmentId),
                    ne(rewardSchema.status, 'used'),
                  ),
                );
            }

            const { materializeAppointmentLifecycle } = await import('@/libs/communicationMaterialization');
            await materializeAppointmentLifecycle({
              tx,
              appointment: cancelledAppointment,
              eventType: cancelledAppointment.cancelReason === 'declined_by_salon'
                ? 'booking_request_declined'
                : 'appointment_cancelled',
              notifyClient: cancelledAppointment.status === 'cancelled' && cancelledAppointment.cancelReason !== 'rescheduled',
              supersede: true,
            });

            await enqueueGoogleCalendarDeleteInTx(tx, {
              appointmentId: cancelledAppointment.id,
              salonId: cancelledAppointment.salonId,
              mutationVersion: cancelledAppointment.updatedAt,
              googleCalendarEventId: cancelledAppointment.googleCalendarEventId,
            });

            if (pointsToRefund > 0 && operationalClient) {
              await tx
                .update(salonClientSchema)
                .set({
                  loyaltyPoints: sql`COALESCE(${salonClientSchema.loyaltyPoints}, 0) + ${pointsToRefund}`,
                })
                .where(
                  and(
                    eq(salonClientSchema.salonId, existingAppointment.salonId),
                    eq(salonClientSchema.id, operationalClient.id),
                  ),
                );
            }

            return {
              applied: true,
              appointment: cancelledAppointment,
              conflictStatus: null,
              operationalClientPhone: currentPhone,
            };
          }),
        );

        if (transition.conflictStatus) {
          return cancellationConflictResponse(transition.conflictStatus);
        }

        cancellationApplied = transition.applied;
        updatedAppointment = transition.appointment;
      }
    } else if (data.status === 'no_show') {
      const transition = await withClientLifecycleTransactionRetry(() =>
        db.transaction(async (tx): Promise<ReactivationTransition> => {
          await setNetworkNoShowAuditActorInTx(tx, access.actorRole === 'admin' ? access.admin?.id : access.actorRole === 'staff' ? access.session?.technicianId : null, access.actorRole);
          const [lockedAppointment] = await tx
            .select()
            .from(appointmentSchema)
            .where(and(
              eq(appointmentSchema.id, appointmentId),
              eq(appointmentSchema.salonId, existingAppointment.salonId),
            ))
            .for('update')
            .limit(1);

          if (!lockedAppointment) {
            return {
              applied: false,
              appointment: existingAppointment,
              conflictStatus: 'missing',
            };
          }
          await assertCustomerPaymentLifecycleMutable(tx, existingAppointment.salonId, appointmentId);
          if (lockedAppointment.deletedAt) {
            throw new NoShowReportingError('NO_SHOW_INVALID_STATE', 'A deleted appointment cannot be marked no-show.');
          }
          if (lockedAppointment.status === 'no_show') {
            await forfeitAppointmentDepositInTx({
              tx,
              salonId: existingAppointment.salonId,
              appointmentId,
              invoiceCurrency: lockedAppointment.invoiceCurrency,
              forfeitedAt: new Date(),
              appointmentLockHeld: true,
            });
            return {
              applied: false,
              appointment: lockedAppointment,
              conflictStatus: null,
            };
          }
          if (!CANCELLABLE_STATUSES.includes(
            lockedAppointment.status as (typeof APPOINTMENT_STATUSES)[number],
          )) {
            return {
              applied: false,
              appointment: lockedAppointment,
              conflictStatus: lockedAppointment.status,
            };
          }

          const reportNow = new Date();
          const noShowReport = validateNoShowReport(lockedAppointment.startTime, data.noShowReport, reportNow);
          const [noShowAppointment] = await tx
            .update(appointmentSchema)
            .set({
              status: 'no_show',
              cancelReason: 'no_show',
              canvasState: 'no_show',
              canvasStateUpdatedAt: reportNow,
              updatedAt: new Date(Math.max(
                Date.now(),
                lockedAppointment.updatedAt.getTime() + 1,
              )),
            })
            .where(and(
              eq(appointmentSchema.id, appointmentId),
              eq(appointmentSchema.salonId, existingAppointment.salonId),
              eq(appointmentSchema.status, lockedAppointment.status),
              inArray(appointmentSchema.status, CANCELLABLE_STATUSES),
            ))
            .returning();

          if (!noShowAppointment) {
            return {
              applied: false,
              appointment: lockedAppointment,
              conflictStatus: 'stale',
            };
          }

          const networkActorId = access.actorRole === 'admin' ? access.admin?.id : access.actorRole === 'staff' ? access.session?.technicianId : null;
          if (!networkActorId || (access.actorRole !== 'admin' && access.actorRole !== 'staff')) {
            throw new NoShowReportingError('NO_SHOW_ACTOR_REQUIRED', 'A signed-in salon manager must record the no-show.');
          }
          await auditNoShowReportInTx(tx, { salonId: existingAppointment.salonId, appointmentId, previousStatus: lockedAppointment.status, actorId: networkActorId, actorRole: access.actorRole, report: noShowReport, now: reportNow });
          await recordNetworkNoShowInTx(tx, {
            salonId: existingAppointment.salonId,
            appointmentId,
            actorId: networkActorId,
            actorRole: access.actorRole,
            now: reportNow,
          });
          await forfeitAppointmentDepositInTx({
            tx,
            salonId: existingAppointment.salonId,
            appointmentId,
            invoiceCurrency: noShowAppointment.invoiceCurrency,
            forfeitedAt: noShowAppointment.updatedAt,
            appointmentLockHeld: true,
          });

          const [linkedReward] = await tx
            .select()
            .from(rewardSchema)
            .where(
              and(
                eq(rewardSchema.usedInAppointmentId, appointmentId),
                eq(rewardSchema.salonId, existingAppointment.salonId),
              ),
            )
            .limit(1);

          if (linkedReward && linkedReward.status !== 'used') {
            await tx
              .update(rewardSchema)
              .set({
                usedInAppointmentId: null,
                status: 'active',
              })
              .where(
                and(
                  eq(rewardSchema.id, linkedReward.id),
                  eq(rewardSchema.salonId, existingAppointment.salonId),
                  eq(rewardSchema.usedInAppointmentId, appointmentId),
                  ne(rewardSchema.status, 'used'),
                ),
              );
          }

          await enqueueGoogleCalendarDeleteInTx(tx, {
            appointmentId: noShowAppointment.id,
            salonId: noShowAppointment.salonId,
            mutationVersion: noShowAppointment.updatedAt,
            googleCalendarEventId: noShowAppointment.googleCalendarEventId,
          });

          return {
            applied: true,
            appointment: noShowAppointment,
            conflictStatus: null,
          };
        }),
      );
      if (transition.conflictStatus) {
        return cancellationConflictResponse(transition.conflictStatus);
      }
      updatedAppointment = transition.appointment;
    } else if (
      data.status
      && ACTIVE_APPOINTMENT_STATUSES.includes(
        data.status as (typeof ACTIVE_APPOINTMENT_STATUSES)[number],
      )
    ) {
      const transition = await withClientLifecycleTransactionRetry(() =>
        db.transaction(async (tx): Promise<ReactivationTransition> => {
          await setNetworkNoShowAuditActorInTx(tx, access.actorRole === 'admin' ? access.admin?.id : access.actorRole === 'staff' ? access.session?.technicianId : null, access.actorRole);
          // ONE transaction-stable instant for every time-sensitive decision
          // in this write. Re-reading the clock mid-transaction is exactly
          // what the L1 timestamp contract forbids: the request-expiry check
          // below and any later write must agree on "now", and a test that
          // pins the clock must see a single consistent value.
          const transactionNow = new Date();
          // Global order for active-state writes:
          // terminal client -> technician advisory lock -> appointment row ->
          // lineage-wide active check -> compare-and-set.
          let terminalClient = existingAppointment.salonClientId
            ? await lockOperationalSalonClientContactWithHandle(tx, {
              salonId: existingAppointment.salonId,
              clientId: existingAppointment.salonClientId,
              allowArchived: true,
            })
            : null;

          if (!terminalClient) {
            let identity;
            try {
              identity = await resolveCanonicalSalonClientIdentityWithHandle(
                tx,
                {
                  salonId: existingAppointment.salonId,
                  phone: existingAppointment.clientPhone,
                  email: existingAppointment.clientEmail,
                  allowArchived: true,
                },
              );
            } catch (error) {
              if (error instanceof TypeError) {
                throw new ActiveAppointmentConflictError();
              }
              throw error;
            }
            if (!identity) {
              throw new ActiveAppointmentConflictError();
            }
            terminalClient = await lockOperationalSalonClientContactWithHandle(
              tx,
              {
                salonId: existingAppointment.salonId,
                clientId: identity.terminal.id,
                allowArchived: true,
              },
            );
          }

          if (existingAppointment.technicianId) {
            await tx.execute(sql`
              select pg_advisory_xact_lock(
                hashtext(${existingAppointment.salonId}),
                hashtext(${existingAppointment.technicianId})
              )
            `);
          }

          const [lockedAppointment] = await tx
            .select()
            .from(appointmentSchema)
            .where(
              and(
                eq(appointmentSchema.id, appointmentId),
                eq(appointmentSchema.salonId, existingAppointment.salonId),
              ),
            )
            .for('update')
            .limit(1);

          if (!lockedAppointment) {
            return {
              applied: false,
              appointment: existingAppointment,
              conflictStatus: 'missing',
            };
          }
          await assertCustomerPaymentLifecycleMutable(tx, existingAppointment.salonId, appointmentId);
          if (lockedAppointment.status !== existingAppointment.status) {
            return {
              applied: false,
              appointment: lockedAppointment,
              conflictStatus: lockedAppointment.status,
            };
          }
          // L1 PR5 — strict REQUEST_EXPIRED on confirm. A `pending` request
          // whose deadline has passed must never be confirmable merely
          // because the slot happens to be free (appointmentBlocking.ts
          // already stopped it from blocking) — availability freeing up and
          // the salon's right to still accept it are different questions.
          // Legacy NULL `requestExpiresAt` and an unexpired explicit
          // deadline both fall through and confirm exactly as today.
          if (
            data.status === 'confirmed'
            && lockedAppointment.status === 'pending'
            && lockedAppointment.requestExpiresAt !== null
            && lockedAppointment.requestExpiresAt.getTime() <= transactionNow.getTime()
          ) {
            return {
              applied: false,
              appointment: lockedAppointment,
              conflictStatus: 'request_expired',
            };
          }
          if (lockedAppointment.status === 'completed') {
            return {
              applied: false,
              appointment: lockedAppointment,
              conflictStatus: 'completed_requires_admin_reopen',
            };
          }
          if (lockedAppointment.finalTaxSnapshot) {
            return {
              applied: false,
              appointment: lockedAppointment,
              conflictStatus: 'final_invoice_revision_required',
            };
          }

          let lockedTerminalClientId: string | null = null;
          if (lockedAppointment.salonClientId) {
            lockedTerminalClientId = (
              await resolveTerminalSalonClientWithHandle(tx, {
                salonId: lockedAppointment.salonId,
                clientId: lockedAppointment.salonClientId,
                allowArchived: true,
              })
            ).id;
          } else {
            try {
              lockedTerminalClientId = (
                await resolveCanonicalSalonClientIdentityWithHandle(tx, {
                  salonId: lockedAppointment.salonId,
                  phone: lockedAppointment.clientPhone,
                  email: lockedAppointment.clientEmail,
                  allowArchived: true,
                })
              )?.terminal.id ?? null;
            } catch (error) {
              if (error instanceof TypeError) {
                throw new ActiveAppointmentConflictError();
              }
              throw error;
            }
          }
          if (lockedTerminalClientId !== terminalClient.id) {
            throw new ActiveAppointmentConflictError();
          }

          const lockedStatusCanBecomeActive
            = TERMINAL_APPOINTMENT_STATUSES.includes(
              lockedAppointment.status as (typeof TERMINAL_APPOINTMENT_STATUSES)[number],
            )
            || ACTIVE_APPOINTMENT_STATUSES.includes(
              lockedAppointment.status as (typeof ACTIVE_APPOINTMENT_STATUSES)[number],
            );
          if (!lockedStatusCanBecomeActive) {
            return {
              applied: false,
              appointment: lockedAppointment,
              conflictStatus: lockedAppointment.status,
            };
          }

          // A source status/reason can be corrected later, but immutable
          // forfeiture evidence stays with the deposit. Check that evidence
          // for every terminal reactivation instead of trusting mutable text.
          const terminalSource = TERMINAL_APPOINTMENT_STATUSES.includes(
            lockedAppointment.status as (typeof TERMINAL_APPOINTMENT_STATUSES)[number],
          );
          const depositRows = terminalSource
            ? await loadAppointmentDepositCreditRows({
              salonId: lockedAppointment.salonId,
              appointmentId,
              database: tx,
              forUpdate: true,
              appointmentLockHeld: true,
            })
            : [];
          const hasForfeitureEvidence = depositRows.some(row => row.forfeitedAt || row.forfeitureTaxSnapshot);
          if (lockedAppointment.status === 'no_show' || hasForfeitureEvidence) {
            const taxChain = validateAppointmentTaxSnapshotChain(lockedAppointment);
            const invoiceCurrency = taxChain.ok ? taxChain.invoiceCurrency : null;
            const depositResolution = depositRows.length === 0
              ? taxChain.ok
                ? resolveDepositCredit({ deposits: depositRows, invoiceCurrency: 'CAD' })
                : null
              : invoiceCurrency
                ? resolveDepositCredit({ deposits: depositRows, invoiceCurrency })
                : null;
            // Immutable forfeiture evidence remains after a later refund. A
            // coherent full refund therefore permits reactivation; retained
            // money and every unresolved history remain fail-closed.
            if (
              depositResolution === null
              || !depositResolution.ok
            ) {
              return {
                applied: false,
                appointment: lockedAppointment,
                conflictStatus: 'financial_reconciliation_required',
              };
            }
            if (depositResolution.state === 'forfeited') {
              return {
                applied: false,
                appointment: lockedAppointment,
                conflictStatus: 'deposit_forfeited',
              };
            }
          }

          if (
            lockedAppointment.technicianId
            !== existingAppointment.technicianId
          ) {
            return {
              applied: false,
              appointment: lockedAppointment,
              conflictStatus: lockedAppointment.status,
            };
          }

          // ONE ACTIVE APPOINTMENT PER CLIENT LINEAGE — asserted only where
          // this write could actually break it.
          //
          // The invariant counts rows in SLOT_OCCUPYING_CLIENT_STATUSES. A
          // terminal source row (cancelled / no_show / completed) is NOT one
          // of them, so reactivating it ADDS an occupying row and must be
          // refused while another one exists — that is the genuine
          // reactivation this branch was written for.
          //
          // A source row that is already active (pending / confirmed /
          // in_progress) is ALREADY counted. Confirming a pending request, or
          // starting a confirmed one, moves a row inside the occupying set
          // and leaves the count unchanged; it cannot create the double-active
          // state the booking gate refuses. Asserting the invariant here only
          // trapped the owner: the second row already existed, refusing the
          // confirm did not remove it, and the request could never be accepted.
          const reactivatingFromTerminalStatus = TERMINAL_APPOINTMENT_STATUSES
            .includes(
              lockedAppointment.status as (typeof TERMINAL_APPOINTMENT_STATUSES)[number],
            );
          if (reactivatingFromTerminalStatus) {
            const activeAppointments
              = await getActiveAppointmentsForCanonicalClientWithHandle(tx, {
                salonId: existingAppointment.salonId,
                terminalClientId: terminalClient.id,
                horizon: 'lineage-active',
                excludeAppointmentId: appointmentId,
                allowArchived: true,
              });
            const blockingAppointment = activeAppointments.find(active =>
              active.status === 'in_progress' || active.status === 'awaiting_payment');
            if (blockingAppointment) {
              throw new ActiveAppointmentConflictError({
                appointmentId: blockingAppointment.id,
                startTime: blockingAppointment.startTime.toISOString(),
                status: blockingAppointment.status,
              });
            }
          }

          if (lockedAppointment.technicianId) {
            const blockedDurationMinutes
              = lockedAppointment.blockedDurationMinutes
              ?? (
                lockedAppointment.totalDurationMinutes
                + (lockedAppointment.bufferMinutes ?? 0)
              );
            const blockedEndTime = new Date(Math.max(
              lockedAppointment.endTime.getTime(),
              lockedAppointment.startTime.getTime()
              + blockedDurationMinutes * 60_000,
            ));
            await lockTechnicianAndAssertSlotFree(tx, {
              salonId: lockedAppointment.salonId,
              technicianId: lockedAppointment.technicianId,
              startTime: lockedAppointment.startTime,
              blockedEndTime,
              excludedAppointmentId: appointmentId,
            });
          }

          const reactivatedAt = new Date(Math.max(
            Date.now(),
            lockedAppointment.updatedAt.getTime() + 1,
          ));
          const [reactivatedAppointment] = await tx
            .update(appointmentSchema)
            .set({
              status: data.status,
              cancelReason: null,
              canvasState: data.status === 'in_progress' ? 'working' : 'waiting',
              canvasStateUpdatedAt: reactivatedAt,
              completedAt: null,
              updatedAt: reactivatedAt,
            })
            .where(
              and(
                eq(appointmentSchema.id, appointmentId),
                eq(appointmentSchema.salonId, existingAppointment.salonId),
                eq(appointmentSchema.status, lockedAppointment.status),
                inArray(
                  appointmentSchema.status,
                  [
                    ...ACTIVE_APPOINTMENT_STATUSES,
                    ...TERMINAL_APPOINTMENT_STATUSES,
                  ],
                ),
                isNull(appointmentSchema.deletedAt),
              ),
            )
            .returning();

          if (!reactivatedAppointment) {
            const [currentAppointment] = await tx
              .select()
              .from(appointmentSchema)
              .where(
                and(
                  eq(appointmentSchema.id, appointmentId),
                  eq(appointmentSchema.salonId, existingAppointment.salonId),
                ),
              )
              .limit(1);
            return {
              applied: false,
              appointment: currentAppointment ?? existingAppointment,
              conflictStatus: currentAppointment?.status ?? 'missing',
            };
          }

          const { materializeAppointmentLifecycle } = await import('@/libs/communicationMaterialization');
          await materializeAppointmentLifecycle({
            tx,
            appointment: reactivatedAppointment,
            eventType: lockedAppointment.status === 'pending'
              && (lockedAppointment.requestExpiresAt || lockedAppointment.confirmationModeSnapshot === 'request_approval')
              ? 'booking_request_approved'
              : 'booking_confirmation',
            supersede: true,
            notifyClient: reactivatedAppointment.status === 'confirmed' && lockedAppointment.status !== 'confirmed',
          });

          await enqueueGoogleCalendarAppointmentMutation(tx, {
            appointmentId: reactivatedAppointment.id,
            salonId: reactivatedAppointment.salonId,
            mutationVersion: reactivatedAppointment.updatedAt,
          });

          return {
            applied: true,
            appointment: reactivatedAppointment,
            conflictStatus: null,
          };
        }),
      );

      if (!transition.applied) {
        return reactivationConflictResponse(transition.conflictStatus);
      }
      updatedAppointment = transition.appointment;
    } else if (!data.status) {
      const result = await db.transaction(async (tx) => {
        const [lockedAppointment] = await tx.select().from(appointmentSchema).where(and(
          eq(appointmentSchema.id, appointmentId),
          eq(appointmentSchema.salonId, existingAppointment.salonId),
        )).for('update').limit(1);
        if (!lockedAppointment) {
          return null;
        }
        await assertCustomerPaymentLifecycleMutable(tx, existingAppointment.salonId, appointmentId);
        const [changed] = await tx.update(appointmentSchema).set({
          cancelReason: data.cancelReason,
          updatedAt: new Date(Math.max(Date.now(), lockedAppointment.updatedAt.getTime() + 1)),
        }).where(and(
          eq(appointmentSchema.id, appointmentId),
          eq(appointmentSchema.salonId, existingAppointment.salonId),
          eq(appointmentSchema.status, existingAppointment.status),
          eq(appointmentSchema.updatedAt, existingAppointment.updatedAt),
        )).returning();
        return changed;
      });
      if (!result) {
        return Response.json({ error: { code: 'APPOINTMENT_CHANGED', message: 'This appointment changed while you were editing. Refresh it and try again.' } }, { status: 409 });
      }
      updatedAppointment = result;
    } else {
      // All supported statuses are handled by the locked branches above.
      // Never fall through to the legacy unguarded status writer.
      return Response.json({ error: { code: 'VALIDATION_ERROR', message: 'Unsupported appointment transition.' } }, { status: 400 });
    }

    // 6. Only the request that committed the cancellation transition may
    // trigger customer or salon notifications.
    if (
      cancellationApplied
      && data.cancelReason !== 'rescheduled'
    ) {
      try {
        const [salon, technician, serviceNames] = await Promise.all([
          getSalonById(existingAppointment.salonId),
          existingAppointment.technicianId
            ? getTechnicianById(existingAppointment.technicianId, existingAppointment.salonId)
            : Promise.resolve(null),
          getAppointmentServiceNames(appointmentId),
        ]);
        const notificationResults = await Promise.allSettled([
          salon
            ? sendBookingNotificationsForAppointmentCancelled({
              salon: {
                id: salon.id,
                name: salon.name,
                ownerName: salon.ownerName,
                ownerPhone: salon.ownerPhone,
                ownerEmail: salon.ownerEmail,
                features: (salon.features as SalonFeatures | null | undefined) ?? null,
                settings: (salon.settings as SalonSettings | null | undefined) ?? null,
              },
              technician: technician
                ? {
                    id: technician.id,
                    name: technician.name,
                    phone: technician.phone,
                    email: technician.email,
                  }
                : null,
              appointmentId,
              clientName: existingAppointment.clientName || 'Guest',
              clientPhone: existingAppointment.clientPhone,
              services: serviceNames,
              startTime: existingAppointment.startTime.toISOString(),
              cancelReason: data.cancelReason ?? 'cancelled',
            })
            : Promise.resolve(null),
          sendSalonNotificationEmail({
            salonId: existingAppointment.salonId,
            appointmentId,
            event: 'cancelled',
            source: 'dashboard',
            cancellation: {
              reason: data.cancelReason ?? null,
              cancelledAt: new Date().toISOString(),
            },
          }),
        ]);
        for (const notificationResult of notificationResults) {
          if (notificationResult.status === 'rejected') {
            console.error('Cancellation notification failed after commit:', {
              salonId: existingAppointment.salonId,
              appointmentId,
              error: notificationResult.reason,
            });
          }
        }
      } catch (notificationPreparationError) {
        console.error('Failed to prepare cancellation notifications after commit:', {
          salonId: existingAppointment.salonId,
          appointmentId,
          error: notificationPreparationError,
        });
      }
    }

    return Response.json({
      data: { appointment: updatedAppointment },
      meta: { timestamp: new Date().toISOString() },
    });
  } catch (error) {
    if (isCustomerPaymentReservationBlocked(error)) {
      return customerPaymentReservationBlockedResponse();
    }
    if (error instanceof CustomerPaymentLifecycleBlockedError) {
      return customerPaymentLifecycleBlockedResponse(error);
    }
    if (error instanceof NoShowReportingError) {
      return Response.json({ error: { code: error.code, message: error.message } }, { status: 400 });
    }
    const nextVisitFailure = nextVisitMutationFailure(error);
    if (nextVisitFailure) {
      return Response.json({ error: nextVisitFailure }, { status: 409 });
    }
    if (error instanceof DepositForfeitureBlockedError) {
      return depositForfeitureBlockedResponse(error);
    }
    // Three unrelated causes used to funnel into the same "cannot be
    // reactivated safely" copy. Each one now answers with its own code and
    // its own remedy.
    if (error instanceof ActiveAppointmentConflictError) {
      return activeAppointmentConflictResponse(error);
    }
    if (error instanceof SlotConflictError) {
      return slotConflictResponse();
    }
    if (error instanceof ClientLifecycleStabilizationError) {
      return reactivationConflictResponse();
    }
    console.error('Error updating appointment:', error);

    return Response.json(
      {
        error: {
          code: 'INTERNAL_ERROR',
          message: 'An unexpected error occurred while updating the appointment',
        },
      } satisfies ErrorResponse,
      { status: 500 },
    );
  }
}

// =============================================================================
// GET /api/appointments/[id] - Get appointment by ID
// =============================================================================

export async function GET(_request: Request, props: { params: Promise<{ id: string }> }): Promise<Response> {
  const params = await props.params;
  try {
    const appointmentId = params.id;
    const access = await requireAppointmentAccess(appointmentId, {
      assignedOnly: true,
      wrongRoleMessage: 'Only salon staff or admins can view this appointment',
      assignmentForbiddenMessage: 'You can only view your own appointments',
      clientForbiddenMessage: 'You can only view your own appointments',
      tenantForbiddenMessage: 'Appointment does not belong to your salon',
    });
    if (!access.ok) {
      return access.response;
    }

    return Response.json({
      data: { appointment: access.appointment },
      meta: { timestamp: new Date().toISOString() },
    });
  } catch (error) {
    console.error('Error fetching appointment:', error);

    return Response.json(
      {
        error: {
          code: 'INTERNAL_ERROR',
          message: 'An unexpected error occurred while fetching the appointment',
        },
      } satisfies ErrorResponse,
      { status: 500 },
    );
  }
}
