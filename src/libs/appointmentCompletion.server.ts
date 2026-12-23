import 'server-only';

import crypto from 'node:crypto';

import { and, eq, inArray, isNull, sql } from 'drizzle-orm';

import { getSalonPolicy, getSuperAdminPolicy } from '@/core/appointments/policyRepo';
import { buildAppointmentAuditRow } from '@/libs/appointmentAudit';
import {
  listPayments,
  resolveCheckoutActor,
} from '@/libs/appointmentCheckoutServer';
import { completeAppointmentSchema, completionValidationIssues } from '@/libs/appointmentCompletionContract';
import {
  APPOINTMENT_FINANCIAL_OVERPAYMENT_RECONCILIATION_REQUIRED,
  appointmentFinancialOverpayment,
  resolveAppointmentDepositFinancials,
} from '@/libs/appointmentDepositFinancials';
import { CompletionCatalogReferenceError, defaultTaxableFor, resolveFinalItems } from '@/libs/appointmentFinalItems.server';
import { resolveAppointmentPaymentLedger } from '@/libs/appointmentPaymentLedger';
import { validateAppointmentTaxSnapshotChain } from '@/libs/appointmentTaxSnapshot';
import { resolveBookingConfigFromSettings } from '@/libs/bookingConfig';
import {
  CheckoutMoneyRangeError,
  computeCheckoutTotals,
  derivePaymentStatus,
} from '@/libs/checkoutTotals';
import { customerPaymentCompletionTip, isCustomerPaymentTender, liveCustomerPaymentRefundablePrincipal } from '@/libs/customerPayments/provenance';
import { assertCustomerPaymentReservationMutable, customerPaymentReservationBlockedResponse, isCustomerPaymentReservationBlocked } from '@/libs/customerPayments/server/reservationGuard';
import { resolveWorkspaceActor } from '@/libs/customerPayments/server/workspaceAccess';
import { PaymentWorkspaceError, workspaceFailure } from '@/libs/customerPayments/server/workspaceContract';
import { workspaceError } from '@/libs/customerPayments/server/workspaceHttp';
import { beginCanonicalWorkspaceChange } from '@/libs/customerPayments/server/workspaceRepository';
import { isPaymentWorkspaceEnabled } from '@/libs/customerPayments/workspacePolicy';
import { db } from '@/libs/DB';
import { loadAppointmentDepositCreditRows } from '@/libs/depositCredit.server';
import { evaluateAndFlagIfNeeded } from '@/libs/fraudDetection';
import { issueNextVisitOfferOnCompletion, NextVisitOfferError, resolveReservedNextVisitDiscount } from '@/libs/nextVisitOffer.server';
import { nightlyCheckoutPayload } from '@/libs/nightlyCheckout.server';
import { canCompleteNightly } from '@/libs/nightlyCompletionPolicy';
import { computeEarnedPointsFromCents } from '@/libs/pointsCalculation';
import {
  getAppointmentById,
  getOrCreateSalonClient,
  updateSalonClientStats,
} from '@/libs/queries';
import { resolveReviewAutomationPolicy } from '@/libs/reviewAutomationPolicy';
import type { requireAppointmentManagerAccess } from '@/libs/routeAccessGuards';
import {
  buildFinalTaxSnapshot,
  buildTaxConfigurationSnapshot,
  resolveTaxConfig,
} from '@/libs/taxConfig';
import {
  appointmentAuditLogSchema,
  appointmentFinalItemSchema,
  appointmentPaymentSchema,
  appointmentPhotoSchema,
  appointmentSchema,
  salonClientSchema,
  salonRetentionSettingsSchema,
  salonSchema,
} from '@/models/Schema';
import type { SalonSettings } from '@/types/salonPolicy';

// =============================================================================
// REQUEST VALIDATION
// =============================================================================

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

function postgresErrorCode(error: unknown): string | null {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current && typeof current === 'object'; depth += 1) {
    const candidate = current as { code?: unknown; cause?: unknown };
    if (typeof candidate.code === 'string') {
      return candidate.code;
    }
    current = candidate.cause;
  }
  return null;
}

type CompletionTotals = {
  finalSubtotalCents: number;
  finalDiscountCents: number;
  taxableSubtotalCents: number;
  taxAmountCents: number;
  taxApplied: boolean;
  finalPriceCents: number;
  tipCents: number;
  totalDueCents: number;
  amountPaidCents: number | null;
  appointmentPaymentsCents: number;
  depositCreditAppliedCents: number;
  amountAlreadyPaidCents: number;
  excessDepositCents: number;
  balanceCents: number;
};

type SuccessResponse = {
  data: {
    appointment: {
      id: string;
      status: string;
      paymentStatus: string;
      completedAt: Date;
      finalPriceCents?: number | null;
      tipCents?: number | null;
      paymentMethod?: string | null;
    };
    totals?: CompletionTotals;
    depositCredit?: {
      state: 'resolved' | 'blocked';
      blockedCode: string | null;
      blockedDetail: string | null;
      collectedCents: number;
      refundedCents: number;
      forfeitedCents: number;
      eligibleCents: number;
    };
    // Whether the post-appointment review prompt should be shown to the tech.
    // Manual salons can show the follow-up prompt after completion.
    showReviewPrompt?: boolean;
  };
};

/**
 * Reconstruct the canonical response for every completed replay, including a
 * request that lost the completion CAS after another identical request won.
 * Keeping both paths here prevents concurrency-only response truncation while
 * ensuring no completion side effects run twice.
 */
async function completedReplayResponse(
  appointmentId: string,
  completedAppointment: typeof appointmentSchema.$inferSelect,
): Promise<Response> {
  const replayTaxChain = validateAppointmentTaxSnapshotChain(completedAppointment);
  if (!replayTaxChain.ok) {
    return Response.json(
      {
        error: {
          code: 'TAX_SNAPSHOT_INVALID',
          message: replayTaxChain.detail,
          details: { reason: replayTaxChain.code },
        },
      } satisfies ErrorResponse,
      { status: 409 },
    );
  }
  const [depositRows, replayPayments] = await Promise.all([
    loadAppointmentDepositCreditRows({
      salonId: completedAppointment.salonId,
      appointmentId,
    }),
    listPayments(db, appointmentId),
  ]);
  const replayPaymentLedger = resolveAppointmentPaymentLedger({
    cachedAmountPaidCents: completedAppointment.amountPaidCents,
    paymentRows: replayPayments,
    expectedSalonId: completedAppointment.salonId,
    appointmentStatus: 'completed',
    paymentStatus: completedAppointment.paymentStatus,
  });
  if (!replayPaymentLedger.ok) {
    return Response.json(
      {
        error: {
          code: replayPaymentLedger.code,
          message: replayPaymentLedger.detail,
        },
      } satisfies ErrorResponse,
      { status: 409 },
    );
  }
  const replayCurrency = replayTaxChain.invoiceCurrency
    // No deposit exists to compare in this branch; the sentinel is never
    // displayed or used to reinterpret historical money.
    ?? (depositRows.length === 0 ? 'CAD' : null);
  const replayFinancials = resolveAppointmentDepositFinancials({
    deposits: depositRows,
    invoiceCurrency: replayCurrency,
    finalPriceCents: completedAppointment.finalPriceCents
      ?? completedAppointment.totalPrice,
    taxAmountCents: completedAppointment.taxAmountCents,
    tipCents: completedAppointment.tipCents,
    appointmentPaymentsCents: replayPaymentLedger.appointmentPaymentsCents,
    appointmentStatus: 'completed',
    paymentStatus: completedAppointment.paymentStatus,
  });
  if (!replayFinancials.depositResolution.ok) {
    return Response.json(
      {
        error: {
          code: replayFinancials.depositResolution.code,
          message: replayFinancials.depositResolution.detail,
        },
      } satisfies ErrorResponse,
      { status: 409 },
    );
  }
  if (!replayFinancials.financials.ok) {
    return Response.json(
      {
        error: {
          code: replayFinancials.financials.code,
          message: 'The completed invoice money requires reconciliation.',
        },
      } satisfies ErrorResponse,
      { status: 409 },
    );
  }
  if (replayFinancials.financials.excessDepositCents > 0) {
    return Response.json(
      {
        error: {
          code: 'DEPOSIT_EXCESS_REQUIRES_REFUND',
          message: 'Refund the excess deposit before relying on this completed invoice.',
        },
      } satisfies ErrorResponse,
      { status: 409 },
    );
  }
  const replayOverpayment = appointmentFinancialOverpayment(replayFinancials);
  if (replayOverpayment && (!isPaymentWorkspaceEnabled() || replayFinancials.financials.tenderExcessCents > liveCustomerPaymentRefundablePrincipal(replayPayments))) {
    return Response.json(
      {
        error: {
          code: APPOINTMENT_FINANCIAL_OVERPAYMENT_RECONCILIATION_REQUIRED,
          message: 'Collected money exceeds this completed invoice and requires reconciliation.',
        },
      } satisfies ErrorResponse,
      { status: 409 },
    );
  }
  const replayPaymentStatus
    = completedAppointment.paymentStatus === 'comp'
      ? 'comp'
      : replayFinancials.depositResolution.ok && replayFinancials.financials.ok
        ? derivePaymentStatus(
          replayFinancials.financials.totalDueCents,
          replayFinancials.financials.amountAlreadyPaidCents,
        )
        : completedAppointment.paymentStatus ?? 'pending';
  return Response.json({
    data: {
      appointment: {
        id: appointmentId,
        status: 'completed',
        paymentStatus: replayPaymentStatus,
        completedAt: completedAppointment.completedAt ?? new Date(),
      },
      depositCredit: replayFinancials.depositCredit,
      ...(replayFinancials.financials.ok
        ? {
            totals: {
              finalSubtotalCents: completedAppointment.finalSubtotalCents
                ?? completedAppointment.totalPrice,
              finalDiscountCents: completedAppointment.finalDiscountCents ?? 0,
              taxableSubtotalCents: completedAppointment.taxableSubtotalCents ?? 0,
              taxAmountCents: completedAppointment.taxAmountCents ?? 0,
              taxApplied: completedAppointment.finalTaxSnapshot
                ? completedAppointment.finalTaxSnapshot.configuration.enabled
                && completedAppointment.finalTaxSnapshot.configuration.rateBps > 0
                && !completedAppointment.finalTaxSnapshot.taxExempt
                : (completedAppointment.taxAmountCents ?? 0) > 0,
              finalPriceCents: completedAppointment.finalPriceCents
                ?? completedAppointment.totalPrice,
              tipCents: completedAppointment.tipCents ?? 0,
              totalDueCents: replayFinancials.financials.totalDueCents,
              amountPaidCents: completedAppointment.amountPaidCents,
              appointmentPaymentsCents: replayFinancials.financials.tenderedCents,
              depositCreditAppliedCents:
                replayFinancials.financials.depositCreditAppliedCents,
              amountAlreadyPaidCents: replayFinancials.financials.amountAlreadyPaidCents,
              excessDepositCents: replayFinancials.financials.excessDepositCents,
              balanceCents: replayFinancials.financials.remainingBalanceCents,
            },
          }
        : {}),
    },
  } satisfies SuccessResponse);
}

// =============================================================================
// CHECKOUT COMPUTATION
// =============================================================================

class CompletionStagedWriteConflictError extends Error {}

type ManagerAccess = Extract<Awaited<ReturnType<typeof requireAppointmentManagerAccess>>, { ok: true }>;
type CompletionAccess = (ManagerAccess & { request: Request })
  | { actorRole: 'nightly'; appointment: typeof appointmentSchema.$inferSelect };

/**
 * A single checkout transaction for the manager route and the nightly job.
 * Only trusted server code chooses the actor. Automatic completion never
 * accepts request fields or takes the legacy implicit-paid path.
 */
export async function completeAppointment(access: CompletionAccess): Promise<Response> {
  try {
    const { appointment: existingAppointment } = access;
    const appointmentId = existingAppointment.id;

    let body: unknown;
    if (access.actorRole === 'nightly') {
      body = { skipPhotoValidation: true, payments: [] };
    } else {
      try {
        body = await access.request.json();
      } catch {
        body = {};
      }
    }

    const validated = completeAppointmentSchema.safeParse(body);

    if (!validated.success) {
      return Response.json(
        {
          error: {
            code: 'VALIDATION_ERROR',
            message: completionValidationIssues(validated.error.issues)[0]?.message ?? 'Check the appointment details before completing.',
            details: { ...validated.error.flatten(), issues: completionValidationIssues(validated.error.issues) },
          },
        } satisfies ErrorResponse,
        { status: 400 },
      );
    }
    const payload = validated.data;

    // 2. Server-side permission gates (coarse role model): tax exemption and
    // complimentary status are admin-only.
    if (
      access.actorRole === 'staff'
      && (payload.taxExempt !== undefined || payload.paymentStatusIntent !== undefined)
    ) {
      return Response.json(
        {
          error: {
            code: 'FORBIDDEN',
            message: 'Only admins can mark an appointment tax-exempt or complimentary',
          },
        } satisfies ErrorResponse,
        { status: 403 },
      );
    }

    // Idempotency short-circuit: a replayed completion returns the current
    // state without re-validating money (its payment entries were already
    // recorded the first time and would otherwise read as over-payment).
    if (existingAppointment.status === 'completed' || existingAppointment.completedAt) {
      return completedReplayResponse(appointmentId, existingAppointment);
    }

    if (payload.paymentStatusIntent === 'comp' && payload.payments?.length) {
      return Response.json(
        {
          error: {
            code: 'COMP_WITH_PAYMENTS',
            message: 'A complimentary appointment cannot also record payments',
          },
        } satisfies ErrorResponse,
        { status: 422 },
      );
    }

    // 3. Actual-time validation (salon timezone is a display concern; values
    // arrive as instants).
    if (
      payload.actualStartAt
      && payload.actualEndAt
      && payload.actualEndAt.getTime() < payload.actualStartAt.getTime()
    ) {
      return Response.json(
        {
          error: {
            code: 'INVALID_ACTUAL_TIMES',
            message: 'Actual finish cannot be before actual start',
          },
        } satisfies ErrorResponse,
        { status: 400 },
      );
    }
    if (
      payload.actualStartAt
      && payload.actualEndAt
      && payload.actualEndAt.getTime() - payload.actualStartAt.getTime() > 24 * 60 * 60 * 1000
    ) {
      return Response.json(
        {
          error: {
            code: 'INVALID_ACTUAL_TIMES',
            message: 'Actual duration cannot exceed 24 hours',
          },
        } satisfies ErrorResponse,
        { status: 400 },
      );
    }

    // 4. Photo gate. Policy 'required' hard-blocks (skip flag ignored);
    // otherwise today's soft gate is preserved exactly.
    const [salonPolicy, superAdminPolicy] = await Promise.all([
      getSalonPolicy(db, existingAppointment.salonId),
      getSuperAdminPolicy(db),
    ]);
    // Super-admin override wins when set; otherwise the salon decides.
    const afterPhotoRequired
      = (superAdminPolicy.requireAfterPhotoToFinish
        ?? salonPolicy.requireAfterPhotoToFinish) === 'required';

    if (afterPhotoRequired || !payload.skipPhotoValidation) {
      const afterPhotos = await db
        .select({ id: appointmentPhotoSchema.id })
        .from(appointmentPhotoSchema)
        .where(
          and(
            eq(appointmentPhotoSchema.appointmentId, appointmentId),
            eq(appointmentPhotoSchema.salonId, existingAppointment.salonId),
            eq(appointmentPhotoSchema.photoType, 'after'),
          ),
        )
        .limit(1);

      if (afterPhotos.length === 0) {
        return Response.json(
          {
            error: {
              code: 'PHOTOS_REQUIRED',
              message: 'At least one "after" photo must be uploaded before completing the appointment. Upload photos via POST /api/appointments/[id]/photos',
              details: { policy: afterPhotoRequired ? 'required' : 'optional' },
            },
          } satisfies ErrorResponse,
          { status: 400 },
        );
      }
    }

    // 5. Final tax/pricing inputs are resolved only after the appointment and
    // deposit locks below. This prevents an invoice from freezing settings
    // that changed while completion waited to serialize.
    const taxExempt = payload.taxExempt ?? false;
    // Two independent capabilities: recording WHAT was performed (any item
    // shape, incl. legacy performed-ids) vs pricing FROM the items (only the
    // explicit `finalItems` checkout payload). The legacy staff sheet sends
    // performed ids + a hand-entered finalPriceCents — its money truth stays
    // the entered price, exactly as before this phase.
    const pricedFromItems = access.actorRole === 'nightly' || payload.finalItems !== undefined;

    // 6. Payments recorded at checkout: presence of `payments` (even empty)
    // opts into derived payment status; absence keeps legacy 'paid'.
    // Payments surviving a reopen also count toward the paid total. The
    // definitive sum and deposit state are resolved again inside the locked
    // transaction below, so a concurrent refund cannot race completion.
    const paymentsProvided = payload.payments !== undefined || payload.paymentStatusIntent !== undefined;
    const paymentEntries = payload.payments ?? [];
    if (paymentEntries.some(entry => isCustomerPaymentTender({ reference: entry.reference }))) {
      return Response.json({ error: { code: 'CUSTOMER_PAYMENT_RESERVED_REFERENCE', message: 'Provider capture references cannot be recorded manually.' } }, { status: 409 });
    }
    const paidSum = paymentEntries.reduce((sum, entry) => sum + entry.amountCents, 0);
    const paymentMethod = payload.paymentMethod
      ?? paymentEntries.find(entry => entry.method)?.method;

    const actor = access.actorRole === 'nightly'
      ? { performedBy: 'system:nightly-completion', performedByRole: 'system' as const, performedByName: 'Automatic completion at 11 PM' }
      : resolveCheckoutActor(access);

    // 7. ATOMIC COMPLETION. Every checkout write is gated on the CAS update:
    // an idempotent replay (0 rows) inserts nothing.
    const validStates = ['confirmed', 'in_progress'] as const;

    const result = await db.transaction(async (tx) => {
      const [lockedAppointment] = await tx
        .select()
        .from(appointmentSchema)
        .where(and(
          eq(appointmentSchema.id, appointmentId),
          eq(appointmentSchema.salonId, existingAppointment.salonId),
          ...(access.actorRole === 'staff'
            ? [eq(appointmentSchema.technicianId, access.session.technicianId)]
            : []),
        ))
        .for('update')
        .limit(1);
      if (
        !lockedAppointment
        || !validStates.includes(lockedAppointment.status as typeof validStates[number])
        || lockedAppointment.completedAt !== null
        || (access.actorRole === 'nightly' && (lockedAppointment.status !== 'confirmed'
          || lockedAppointment.deletedAt !== null
          || lockedAppointment.startTime.getTime() !== existingAppointment.startTime.getTime()
          || lockedAppointment.endTime.getTime() !== existingAppointment.endTime.getTime()))
      ) {
        return { success: false as const, updatedAppointment: null };
      }

      await assertCustomerPaymentReservationMutable(tx, lockedAppointment.salonId, appointmentId);
      const workspaceChange = isPaymentWorkspaceEnabled()
        ? await beginCanonicalWorkspaceChange(tx, lockedAppointment, () => access.actorRole === 'nightly'
          ? workspaceFailure('PAYMENT_WORKSPACE_ACCESS_REQUIRED')
          : resolveWorkspaceActor(access, appointmentId), 'Services finalized at checkout')
        : null;

      // D6 lock order is appointment first, then every terminal-history
      // deposit row. Keeping the credit decision inside this transaction
      // prevents a refund request/observation from racing the invoice write.
      const depositRows = await loadAppointmentDepositCreditRows({
        salonId: lockedAppointment.salonId,
        appointmentId,
        database: tx,
        forUpdate: true,
        appointmentLockHeld: true,
      });

      // Settings writers and booking hold the salon row before touching an
      // appointment. Completion must retain D6's appointment -> deposit lock
      // order, so it takes the salon lock with NOWAIT: either this transaction
      // gets one coherent issue-time configuration or the caller retries. It
      // can never wait in the inverse order and deadlock a booking/settings
      // transaction.
      await tx.execute(sql.raw('SAVEPOINT completion_salon_config_lock'));
      try {
        await tx.execute(sql`
          SELECT ${salonSchema.id}
          FROM ${salonSchema}
          WHERE ${salonSchema.id} = ${lockedAppointment.salonId}
          FOR SHARE NOWAIT
        `);
        await tx.execute(sql.raw('RELEASE SAVEPOINT completion_salon_config_lock'));
      } catch (error) {
        if (postgresErrorCode(error) === '55P03') {
          // PostgreSQL marks the transaction failed after NOWAIT. Recover the
          // savepoint before returning the typed retry response so the outer
          // transaction can finish cleanly instead of turning it into a 500.
          await tx.execute(sql.raw('ROLLBACK TO SAVEPOINT completion_salon_config_lock'));
          await tx.execute(sql.raw('RELEASE SAVEPOINT completion_salon_config_lock'));
          return {
            success: false as const,
            updatedAppointment: null,
            response: Response.json(
              {
                error: {
                  code: 'TAX_CONFIGURATION_BUSY',
                  message: 'The salon financial settings are being updated. Review the totals and try again.',
                },
              } satisfies ErrorResponse,
              { status: 409 },
            ),
          };
        }
        throw error;
      }
      const [lockedSalon] = await tx
        .select({ settings: salonSchema.settings, isActive: salonSchema.isActive, deletedAt: salonSchema.deletedAt })
        .from(salonSchema)
        .where(eq(salonSchema.id, lockedAppointment.salonId))
        .limit(1);
      if (!lockedSalon) {
        return {
          success: false as const,
          updatedAppointment: null,
          response: Response.json(
            {
              error: {
                code: 'SALON_NOT_FOUND',
                message: 'The salon financial settings could not be resolved.',
              },
            } satisfies ErrorResponse,
            { status: 409 },
          ),
        };
      }

      const now = new Date();
      const salonSettings
        = (lockedSalon.settings as SalonSettings | null | undefined) ?? null;
      if (access.actorRole === 'nightly' && (!lockedSalon.isActive || lockedSalon.deletedAt
        || !canCompleteNightly(lockedAppointment, salonSettings, now))) {
        return { success: false as const, updatedAppointment: null };
      }
      const checkout = access.actorRole === 'nightly'
        ? await nightlyCheckoutPayload(tx, lockedAppointment)
        : payload;
      if (!checkout) {
        return { success: false as const, updatedAppointment: null };
      }
      const fallbackInvoiceCurrency = resolveBookingConfigFromSettings(salonSettings)
        .currency
        .toUpperCase();
      const taxConfig = resolveTaxConfig(salonSettings, now);
      const finalItems = await resolveFinalItems(tx, lockedAppointment, checkout, taxConfig);
      const nextVisitPricing = await resolveReservedNextVisitDiscount(tx, {
        appointment: lockedAppointment,
        startTime: lockedAppointment.startTime,
        services: (finalItems ?? []).filter(item => item.kind === 'service' && item.catalogServiceId)
          .map(item => ({ id: item.catalogServiceId!, priceCents: item.lineTotalCents })),
      });
      if (nextVisitPricing && pricedFromItems && (checkout.discountCents ?? 0) !== nextVisitPricing.discountAmountCents && (!checkout.discountReason?.trim() || checkout.discountReason.trim() === lockedAppointment.discountLabel || checkout.discountReason.trim() === 'Next Visit Offer')) {
        return {
          success: false as const,
          updatedAppointment: null,
          response: Response.json({ error: {
            code: 'NEXT_VISIT_DISCOUNT_CHANGED',
            message: `The Next Visit Offer for these services is ${(nextVisitPricing.discountAmountCents / 100).toFixed(2)}. Use that discount, or enter a reason to replace it with a manual discount. Discounts are not added together.`,
            details: { discountCents: nextVisitPricing.discountAmountCents },
          } }, { status: 409 }),
        };
      }
      const existingPaymentRows = await listPayments(tx, appointmentId);
      const existingPaymentLedger = resolveAppointmentPaymentLedger({
        cachedAmountPaidCents: lockedAppointment.amountPaidCents,
        paymentRows: existingPaymentRows,
        expectedSalonId: lockedAppointment.salonId,
        appointmentStatus: lockedAppointment.status,
        paymentStatus: lockedAppointment.paymentStatus,
      });
      if (!existingPaymentLedger.ok) {
        return {
          success: false as const,
          updatedAppointment: null,
          response: Response.json(
            {
              error: {
                code: existingPaymentLedger.code,
                message: existingPaymentLedger.detail,
              },
            } satisfies ErrorResponse,
            { status: 409 },
          ),
        };
      }
      let tipCents: number;
      try {
        tipCents = customerPaymentCompletionTip(existingPaymentRows, checkout.tipCents, lockedAppointment.tipCents);
      } catch {
        return { success: false as const, updatedAppointment: null, response: Response.json({ error: {
          code: 'CUSTOMER_PAYMENT_PREPAID_TIP_REQUIRED',
          message: 'The recorded prepaid tip cannot be reduced through checkout. Reconcile the payment first.',
        } }, { status: 409 }) };
      }
      const legacyFinalPrice = payload.finalPriceCents ?? lockedAppointment.totalPrice;
      let totals: ReturnType<typeof computeCheckoutTotals>;
      try {
        totals = computeCheckoutTotals({
          items: pricedFromItems
            ? finalItems!.map(item => ({
              lineTotalCents: item.lineTotalCents,
              taxable: item.taxable,
            }))
            : [{
                lineTotalCents: legacyFinalPrice,
                taxable: defaultTaxableFor('service', taxConfig),
              }],
          discountCents: pricedFromItems ? checkout.discountCents ?? 0 : 0,
          taxConfig,
          taxExempt,
          tipCents,
        });
      } catch (error) {
        if (error instanceof CheckoutMoneyRangeError) {
          return {
            success: false as const,
            updatedAppointment: null,
            response: Response.json(
              {
                error: {
                  code: error.code,
                  message: error.message,
                },
              } satisfies ErrorResponse,
              { status: 422 },
            ),
          };
        }
        throw error;
      }
      if (
        payload.expectedTotalDueCents !== undefined
        && payload.expectedTotalDueCents !== totals.totalDueCents
      ) {
        return {
          success: false as const,
          updatedAppointment: null,
          response: Response.json(
            {
              error: {
                code: 'TOTALS_MISMATCH',
                message: 'The salon tax or pricing settings changed while checking out. Review the updated totals and try again.',
                details: { totals },
              },
            } satisfies ErrorResponse,
            { status: 409 },
          ),
        };
      }

      // The booking-time currency is immutable invoice identity. Only a truly
      // historical appointment with no deposit may adopt the issue-time salon
      // currency; historical deposit rows fail closed rather than being guessed.
      const existingTaxChain = validateAppointmentTaxSnapshotChain(lockedAppointment);
      if (!existingTaxChain.ok) {
        return {
          success: false as const,
          updatedAppointment: null,
          response: Response.json(
            {
              error: {
                code: 'TAX_SNAPSHOT_INVALID',
                message: existingTaxChain.detail,
                details: { reason: existingTaxChain.code },
              },
            } satisfies ErrorResponse,
            { status: 409 },
          ),
        };
      }
      if (existingPaymentRows.some(isCustomerPaymentTender)) {
        const frozen = existingTaxChain.active.snapshot;
        const proposedConfiguration = buildTaxConfigurationSnapshot(taxConfig);
        const canReviseLiveInvoice = workspaceChange !== null && existingPaymentRows.filter(isCustomerPaymentTender).every((row: { id: string }) => row.id.startsWith('lpay_'));
        // Only the verified live workspace can retain an invoice revision.
        // Historical synthetic captures keep their original stricter boundary.
        if (!frozen
          || (!canReviseLiveInvoice && (frozen.serviceSubtotalCents !== totals.finalPriceCents
            || frozen.taxAmountCents !== totals.taxAmountCents
            || frozen.taxableSubtotalCents !== totals.taxableSubtotalCents
            || frozen.taxApplied !== totals.taxApplied))
            || frozen.configuration.configurationIdentity !== proposedConfiguration.configurationIdentity
            || taxExempt
            || (payload.taxExemptReason?.trim() || null) !== null) {
          return {
            success: false as const,
            updatedAppointment: null,
            response: Response.json({ error: {
              code: 'CUSTOMER_PAYMENT_RECONCILIATION_REQUIRED',
              message: 'The proposed service amount or tax differs from the captured invoice. Reconcile the customer payment before completing this appointment.',
            } } satisfies ErrorResponse, { status: 409 }),
          };
        }
      }
      const invoiceCurrency = existingTaxChain.invoiceCurrency
        ?? (depositRows.length === 0 ? fallbackInvoiceCurrency : null);
      if (!invoiceCurrency) {
        return {
          success: false as const,
          updatedAppointment: null,
          response: Response.json(
            {
              error: {
                code: 'DEPOSIT_CURRENCY_MISMATCH',
                message: 'The historical appointment has no frozen invoice currency.',
              },
            } satisfies ErrorResponse,
            { status: 409 },
          ),
        };
      }
      const existingPaidCents = existingPaymentLedger.ledgerPaymentsCents;
      if (payload.paymentStatusIntent === 'comp' && existingPaidCents > 0) {
        return {
          success: false as const,
          updatedAppointment: null,
          response: Response.json(
            {
              error: {
                code: 'COMP_WITH_PAYMENTS',
                message: 'Void the recorded payments before marking this appointment complimentary',
              },
            } satisfies ErrorResponse,
            { status: 422 },
          ),
        };
      }

      const beforeFinancials = resolveAppointmentDepositFinancials({
        deposits: depositRows,
        invoiceCurrency,
        finalPriceCents: totals.finalPriceCents,
        taxAmountCents: totals.taxAmountCents,
        tipCents: totals.tipCents,
        appointmentPaymentsCents: existingPaymentLedger.appointmentPaymentsCents,
        appointmentStatus: lockedAppointment.status,
        paymentStatus: payload.paymentStatusIntent === 'comp' ? 'comp' : 'pending',
      });
      if (!beforeFinancials.depositResolution.ok) {
        return {
          success: false as const,
          updatedAppointment: null,
          response: Response.json(
            {
              error: {
                code: beforeFinancials.depositResolution.code,
                message: beforeFinancials.depositResolution.detail,
              },
            } satisfies ErrorResponse,
            { status: 409 },
          ),
        };
      }
      if (!beforeFinancials.financials.ok) {
        return {
          success: false as const,
          updatedAppointment: null,
          response: Response.json(
            { error: { code: beforeFinancials.financials.code, message: 'The appointment money is invalid.' } } satisfies ErrorResponse,
            { status: 422 },
          ),
        };
      }
      if (
        payload.expectedBalanceCents !== undefined
        && payload.expectedBalanceCents
        !== beforeFinancials.financials.remainingBalanceCents
      ) {
        return {
          success: false as const,
          updatedAppointment: null,
          response: Response.json(
            {
              error: {
                code: 'BALANCE_MISMATCH',
                message: 'The deposit, refund, or payment balance changed. Review the updated balance and try again.',
                details: {
                  balanceCents: beforeFinancials.financials.remainingBalanceCents,
                  depositCreditAppliedCents:
                    beforeFinancials.financials.depositCreditAppliedCents,
                },
              },
            } satisfies ErrorResponse,
            { status: 409 },
          ),
        };
      }

      const combinedPaidCents = existingPaidCents + paidSum;
      const legacyImplicitPaid = payload.paymentStatusIntent !== 'comp'
        && !paymentsProvided
        && beforeFinancials.depositResolution.state === 'none'
        && existingPaymentLedger.state === 'untracked_zero';
      const intendedPaymentStatus = payload.paymentStatusIntent === 'comp'
        ? 'comp'
        : paymentsProvided || !legacyImplicitPaid
          ? 'pending'
          : 'paid';
      const completionFinancials = resolveAppointmentDepositFinancials({
        deposits: depositRows,
        invoiceCurrency,
        finalPriceCents: totals.finalPriceCents,
        taxAmountCents: totals.taxAmountCents,
        tipCents: totals.tipCents,
        appointmentPaymentsCents: payload.paymentStatusIntent === 'comp'
          ? 0
          : paymentsProvided
            ? combinedPaidCents
            : legacyImplicitPaid
              ? null
              : existingPaymentLedger.appointmentPaymentsCents,
        appointmentStatus: 'completed',
        paymentStatus: intendedPaymentStatus,
      });
      if (!completionFinancials.financials.ok) {
        return {
          success: false as const,
          updatedAppointment: null,
          response: Response.json(
            { error: { code: completionFinancials.financials.code, message: 'The appointment money is invalid.' } } satisfies ErrorResponse,
            { status: 422 },
          ),
        };
      }
      if (completionFinancials.financials.excessDepositCents > 0) {
        return {
          success: false as const,
          updatedAppointment: null,
          response: Response.json(
            {
              error: {
                code: 'DEPOSIT_EXCESS_REQUIRES_REFUND',
                message: 'Refund the deposit in full and wait for reconciliation before completing this invoice.',
                details: {
                  excessDepositCents:
                    completionFinancials.financials.excessDepositCents,
                },
              },
            } satisfies ErrorResponse,
            { status: 409 },
          ),
        };
      }
      if (completionFinancials.financials.tenderExcessCents > (workspaceChange?.onlineRefundablePrincipalCents ?? 0) || (completionFinancials.financials.tenderExcessCents > 0 && paidSum > 0)) {
        return {
          success: false as const,
          updatedAppointment: null,
          response: Response.json(
            {
              error: {
                code: 'PAYMENTS_EXCEED_TOTAL',
                message: 'Recorded payments exceed the amount due',
                details: {
                  totals,
                  depositCreditAppliedCents:
                    completionFinancials.financials.depositCreditAppliedCents,
                },
              },
            } satisfies ErrorResponse,
            { status: 422 },
          ),
        };
      }

      const paymentStatus = payload.paymentStatusIntent === 'comp'
        ? 'comp'
        : !legacyImplicitPaid
            ? derivePaymentStatus(
              completionFinancials.financials.totalDueCents,
              completionFinancials.financials.amountAlreadyPaidCents,
            )
            : 'paid';
      const amountPaidCents = paymentsProvided
        ? (payload.paymentStatusIntent === 'comp' ? 0 : combinedPaidCents)
        : legacyImplicitPaid
          ? lockedAppointment.amountPaidCents
          : existingPaymentLedger.appointmentPaymentsCents;

      const expectedPaymentRows = [
        ...existingPaymentRows,
        ...paymentEntries.map(entry => ({
          salonId: lockedAppointment.salonId,
          amountCents: entry.amountCents,
          voidedAt: null,
        })),
      ];
      const completedPaymentLedger = resolveAppointmentPaymentLedger({
        cachedAmountPaidCents: amountPaidCents,
        paymentRows: expectedPaymentRows,
        expectedSalonId: lockedAppointment.salonId,
        appointmentStatus: 'completed',
        paymentStatus,
      });
      if (!completedPaymentLedger.ok) {
        return {
          success: false as const,
          updatedAppointment: null,
          response: Response.json(
            {
              error: {
                code: completedPaymentLedger.code,
                message: completedPaymentLedger.detail,
              },
            } satisfies ErrorResponse,
            { status: 409 },
          ),
        };
      }

      // One normalization, two writes: the scalar column and the frozen
      // snapshot must carry the byte-identical reason (or both null), or the
      // completed chain permanently fails its scalar-consistency validation.
      const normalizedTaxExemptReason = taxExempt
        ? (payload.taxExemptReason?.trim() || null)
        : null;
      const insertPaymentEntries = async () => {
        if (!('recordedByType' in actor)) {
          throw new Error('Automatic completion cannot record payments');
        }
        await tx.insert(appointmentPaymentSchema).values(
          paymentEntries.map(entry => ({
            id: `pay_${crypto.randomUUID()}`,
            appointmentId,
            salonId: existingAppointment.salonId,
            amountCents: entry.amountCents,
            method: entry.method ?? null,
            reference: entry.reference ?? null,
            note: entry.note ?? null,
            recordedByType: actor.recordedByType,
            recordedById: actor.recordedById,
            recordedByName: actor.recordedByName,
            recordedAt: now,
          })),
        );
      };
      // Captured appointments have an immediate SQL cache/tender invariant.
      // Stage only the validated tip (not the cache), then insert the new
      // tender before freezing the final invoice. All writes share this lock
      // and transaction; any later failure must roll them back.
      const stagedCapturePayments = paymentEntries.length > 0
        && existingPaymentRows.some(isCustomerPaymentTender);
      if (stagedCapturePayments) {
        const staged = await tx.update(appointmentSchema)
          .set({ tipCents: totals.tipCents })
          .where(and(eq(appointmentSchema.id, appointmentId), eq(appointmentSchema.salonId, existingAppointment.salonId)))
          .returning();
        if (staged.length !== 1) {
          throw new CompletionStagedWriteConflictError();
        }
        await insertPaymentEntries();
      }
      const updateResult = await tx
        .update(appointmentSchema)
        .set({
          status: 'completed',
          paymentStatus,
          canvasState: 'complete',
          canvasStateUpdatedAt: now,
          completedAt: now,
          updatedAt: now,
          // Money truth. finalPriceCents is ALWAYS net-of-tax, post-discount.
          finalPriceCents: totals.finalPriceCents,
          tipCents: totals.tipCents,
          invoiceCurrency,
          ...(paymentMethod !== undefined ? { paymentMethod } : {}),
          ...(payload.techNotes !== undefined ? { techNotes: payload.techNotes } : {}),
          // Checkout record (nullable = not recorded on legacy shapes)
          ...(pricedFromItems
            ? {
                finalSubtotalCents: totals.finalSubtotalCents,
                finalDiscountCents: totals.finalDiscountCents,
                finalDiscountReason: checkout.discountReason ?? null,
              }
            : {}),
          // Only explicit pre-ledger legacy-paid inference with canonically
          // settled no-money deposit history may preserve a NULL cache.
          // Collected, refunded, forfeited, blocked, or authoritative-ledger
          // history persists its exact sum (including zero) so every later
          // consumer can distinguish known-zero tender from unknown history.
          ...(!legacyImplicitPaid ? { amountPaidCents } : {}),
          ...(payload.actualStartAt ? { actualStartAt: payload.actualStartAt } : {}),
          ...(payload.actualEndAt ? { actualEndAt: payload.actualEndAt } : {}),
          // Tax snapshot — frozen forever; settings changes never recalculate.
          taxEnabledSnapshot: taxConfig.enabled,
          taxNameSnapshot: taxConfig.name,
          taxRateBps: taxConfig.rateBps,
          taxInclusive: taxConfig.pricesIncludeTax,
          taxAmountCents: totals.taxAmountCents,
          taxableSubtotalCents: totals.taxableSubtotalCents,
          taxExempt,
          taxExemptReason: normalizedTaxExemptReason,
          finalTaxSnapshot: buildFinalTaxSnapshot({
            taxConfig,
            totals,
            capturedAt: now,
            currency: invoiceCurrency,
            taxExempt,
            taxExemptReason: normalizedTaxExemptReason,
          }),
        })
        .where(
          and(
            eq(appointmentSchema.id, appointmentId),
            eq(appointmentSchema.salonId, existingAppointment.salonId),
            ...(access.actorRole === 'staff'
              ? [eq(appointmentSchema.technicianId, access.session.technicianId)]
              : []),
            inArray(appointmentSchema.status, [...validStates]),
            isNull(appointmentSchema.completedAt), // Extra safety: prevent re-completion
          ),
        )
        .returning();

      if (updateResult.length === 0) {
        if (stagedCapturePayments) {
          throw new CompletionStagedWriteConflictError();
        }
        return { success: false as const, updatedAppointment: null };
      }

      const completedAppointment = updateResult[0]!;
      // Only a real catalog service visit qualifies; custom/add-on-only invoices do not.
      if (finalItems?.some(item => item.kind === 'service' && item.catalogServiceId && item.lineTotalCents > 0)) {
        await issueNextVisitOfferOnCompletion(tx, completedAppointment);
      }

      // Final items: replace wholesale (re-completion after reopen). The
      // booked appointment_services/appointment_add_on rows are never touched.
      await tx
        .delete(appointmentFinalItemSchema)
        .where(eq(appointmentFinalItemSchema.appointmentId, appointmentId));
      if (finalItems && finalItems.length > 0) {
        await tx.insert(appointmentFinalItemSchema).values(
          finalItems.map((item, index) => ({
            id: `fitem_${crypto.randomUUID()}`,
            appointmentId,
            salonId: existingAppointment.salonId,
            kind: item.kind,
            catalogServiceId: item.catalogServiceId,
            catalogAddOnId: item.catalogAddOnId,
            name: item.name,
            quantity: item.quantity,
            unitPriceCents: item.unitPriceCents,
            lineTotalCents: item.lineTotalCents,
            durationMinutes: item.durationMinutes,
            taxable: item.taxable,
            sortOrder: index,
          })),
        );
      }

      if (paymentEntries.length > 0 && !stagedCapturePayments) {
        await insertPaymentEntries();
      }
      await workspaceChange?.finish();

      // Audit trail, atomic with the completion.
      const auditRows = [
        buildAppointmentAuditRow({
          appointmentId,
          salonId: existingAppointment.salonId,
          action: 'completed',
          reason: access.actorRole === 'nightly' ? 'Automatically completed at 11 PM local time' : undefined,
          performedBy: actor.performedBy,
          performedByRole: actor.performedByRole,
          performedByName: actor.performedByName ?? undefined,
          previousValue: {
            status: lockedAppointment.status,
            totalPrice: lockedAppointment.totalPrice,
          },
          newValue: {
            status: 'completed',
            paymentStatus,
            finalPriceCents: totals.finalPriceCents,
            taxAmountCents: totals.taxAmountCents,
            tipCents: totals.tipCents,
            totalDueCents: totals.totalDueCents,
            depositCreditAppliedCents:
              completionFinancials.financials.depositCreditAppliedCents,
            amountAlreadyPaidCents:
              completionFinancials.financials.amountAlreadyPaidCents,
            balanceCents: completionFinancials.financials.remainingBalanceCents,
            excessDepositCents: completionFinancials.financials.excessDepositCents,
          },
        }),
      ];
      if (finalItems) {
        auditRows.push(buildAppointmentAuditRow({
          appointmentId,
          salonId: existingAppointment.salonId,
          action: 'items_changed',
          performedBy: actor.performedBy,
          performedByRole: actor.performedByRole,
          performedByName: actor.performedByName ?? undefined,
          newValue: {
            items: finalItems.map(item => ({
              kind: item.kind,
              name: item.name,
              quantity: item.quantity,
              lineTotalCents: item.lineTotalCents,
            })),
          },
        }));
      }
      if (pricedFromItems && totals.finalDiscountCents > 0) {
        auditRows.push(buildAppointmentAuditRow({
          appointmentId,
          salonId: existingAppointment.salonId,
          action: 'discount_applied',
          performedBy: actor.performedBy,
          performedByRole: actor.performedByRole,
          performedByName: actor.performedByName ?? undefined,
          newValue: { discountCents: totals.finalDiscountCents },
          reason: checkout.discountReason,
        }));
      }
      if (taxExempt) {
        auditRows.push(buildAppointmentAuditRow({
          appointmentId,
          salonId: existingAppointment.salonId,
          action: 'tax_exempted',
          performedBy: actor.performedBy,
          performedByRole: actor.performedByRole,
          performedByName: actor.performedByName ?? undefined,
          reason: payload.taxExemptReason,
        }));
      }
      if (payload.actualStartAt || payload.actualEndAt) {
        auditRows.push(buildAppointmentAuditRow({
          appointmentId,
          salonId: existingAppointment.salonId,
          action: 'times_recorded',
          performedBy: actor.performedBy,
          performedByRole: actor.performedByRole,
          performedByName: actor.performedByName ?? undefined,
          newValue: {
            actualStartAt: payload.actualStartAt?.toISOString() ?? null,
            actualEndAt: payload.actualEndAt?.toISOString() ?? null,
          },
        }));
      }
      for (const entry of paymentEntries) {
        auditRows.push(buildAppointmentAuditRow({
          appointmentId,
          salonId: existingAppointment.salonId,
          action: 'payment_recorded',
          performedBy: actor.performedBy,
          performedByRole: actor.performedByRole,
          performedByName: actor.performedByName ?? undefined,
          newValue: {
            amountCents: entry.amountCents,
            method: entry.method ?? null,
            reference: entry.reference ?? null,
          },
        }));
      }
      await tx.insert(appointmentAuditLogSchema).values(auditRows);

      const { recordCompletedReviewTrigger } = await import('@/libs/reviewRequests.server');
      await recordCompletedReviewTrigger(tx, completedAppointment, now);

      // NOTE: client stats (visits/spend/points) are recomputed AFTER this
      // transaction commits — see handleSuccessfulCompletion. Doing it here
      // would read the not-yet-committed 'completed' row on a separate
      // connection and undercount the visit by one.
      return {
        success: true as const,
        updatedAppointment: completedAppointment,
        completedAt: now,
        totals,
        paymentStatus,
        amountPaidCents,
        financials: completionFinancials.financials,
        depositCredit: completionFinancials.depositCredit,
      };
    });

    // 9. Handle transaction result
    if (!result.success) {
      if ('response' in result && result.response) {
        return result.response;
      }
      if (access.actorRole === 'nightly') {
        return Response.json({ error: { code: 'NIGHTLY_COMPLETION_SKIPPED' } }, { status: 409 });
      }
      // Atomic update failed - re-fetch to determine why
      const currentAppointment = await getAppointmentById(
        appointmentId,
        existingAppointment.salonId,
      );

      if (currentAppointment?.status === 'completed') {
        // IDEMPOTENT: Already completed - return current state
        // DO NOT run fraud eval or points - already processed on first completion
        return completedReplayResponse(appointmentId, currentAppointment);
      }

      // Invalid state (cancelled, no_show, pending, etc.)
      return Response.json(
        {
          error: {
            code: 'INVALID_STATE',
            message: `Cannot complete appointment in "${currentAppointment?.status ?? 'unknown'}" status. Must be confirmed or in_progress.`,
          },
        } satisfies ErrorResponse,
        { status: 400 },
      );
    }

    return await handleSuccessfulCompletion(
      result.updatedAppointment,
      appointmentId,
      result.completedAt,
      {
        ...result.totals,
        amountPaidCents: result.amountPaidCents,
        appointmentPaymentsCents: result.financials.tenderedCents,
        depositCreditAppliedCents: result.financials.depositCreditAppliedCents,
        amountAlreadyPaidCents: result.financials.amountAlreadyPaidCents,
        excessDepositCents: result.financials.excessDepositCents,
        balanceCents: result.financials.remainingBalanceCents,
      },
      result.depositCredit,
    );
  } catch (error) {
    if (error instanceof PaymentWorkspaceError) {
      return workspaceError(error);
    }
    if (isCustomerPaymentReservationBlocked(error)) {
      return customerPaymentReservationBlockedResponse();
    }
    if (error instanceof CompletionStagedWriteConflictError || error instanceof NextVisitOfferError || postgresErrorCode(error) === '55P03') {
      return Response.json({ error: { code: 'APPOINTMENT_CHANGED', message: 'This appointment or client is being updated. Refresh the appointment and review the totals before trying again.' } }, { status: 409 });
    }
    if (error instanceof CompletionCatalogReferenceError) {
      return Response.json({ error: { code: 'VALIDATION_ERROR', message: error.message, details: { issues: error.issues } } }, { status: 400 });
    }
    console.error('Error completing appointment:', error);
    return Response.json(
      {
        error: {
          code: 'INTERNAL_ERROR',
          message: 'Failed to complete appointment',
          details: error instanceof Error ? error.message : 'Unknown error',
        },
      } satisfies ErrorResponse,
      { status: 500 },
    );
  }
}

// =============================================================================
// HELPER: Process successful (non-idempotent) completion
// =============================================================================
// Structurally isolated so fraud eval ONLY runs on fresh completions.
// =============================================================================

async function handleSuccessfulCompletion(
  completedAppointment: NonNullable<typeof appointmentSchema.$inferSelect>,
  appointmentId: string,
  now: Date,
  totals: CompletionTotals,
  depositCredit: NonNullable<SuccessResponse['data']['depositCredit']>,
): Promise<Response> {
  // DEFENSIVE CHECK: completedAt must be set (set by atomic update above)
  if (!completedAppointment.completedAt) {
    console.error('[BUG] handleSuccessfulCompletion called with null completedAt', {
      appointmentId,
      status: completedAppointment.status,
    });
    return Response.json({
      data: {
        appointment: {
          id: appointmentId,
          status: 'completed',
          paymentStatus: completedAppointment.paymentStatus ?? 'paid',
          completedAt: now,
        },
      },
    } satisfies SuccessResponse);
  }

  // 6a. Get or repair salonClientId if missing (legacy data)
  let salonClientId: string | null = completedAppointment.salonClientId;

  if (!salonClientId) {
    // Self-healing: resolve and repair for legacy appointments
    try {
      const salonClient = await getOrCreateSalonClient(
        completedAppointment.salonId,
        completedAppointment.clientPhone,
        completedAppointment.clientName ?? undefined,
      );
      if (salonClient?.id) {
        const updateResult = await db
          .update(appointmentSchema)
          .set({ salonClientId: salonClient.id })
          .where(
            and(
              eq(appointmentSchema.id, appointmentId),
              eq(appointmentSchema.salonId, completedAppointment.salonId),
            ),
          )
          .returning();

        if (updateResult.length === 1) {
          salonClientId = salonClient.id;
        } else {
          console.error('[FraudDetection] Legacy repair: unexpected update count', {
            appointmentId,
            salonId: completedAppointment.salonId,
            expectedRows: 1,
            actualRows: updateResult.length,
          });
        }
      } else {
        const { normalizePhone } = await import('@/libs/phone');
        console.warn('[FraudDetection] Legacy repair skipped: invalid phone', {
          appointmentId,
          salonId: completedAppointment.salonId,
          rawPhone: completedAppointment.clientPhone,
          normalizedPhone: normalizePhone(completedAppointment.clientPhone),
        });
      }
    } catch (repairError) {
      const { normalizePhone } = await import('@/libs/phone');
      console.error('[FraudDetection] Legacy repair failed', {
        appointmentId,
        salonId: completedAppointment.salonId,
        rawPhone: completedAppointment.clientPhone,
        normalizedPhone: normalizePhone(completedAppointment.clientPhone),
        error: repairError instanceof Error ? repairError.message : String(repairError),
      });
    }
  }

  // 6b. Evaluate fraud signals (fire-and-forget).
  // ONLY when the completion is fully PAID: fraud queries filter
  // payment_status='paid', so unpaid/partial/comp completions must skip eval —
  // for those, the payments route runs it on the transition to fully-paid.
  if (
    salonClientId
    && completedAppointment.paymentStatus === 'paid'
    && totals.depositCreditAppliedCents === 0
  ) {
    // eslint-disable-next-line no-console -- intentional info-level observability log
    console.info('[FraudDetection] fraud_eval_triggered', {
      appointmentId,
      salonClientId,
      salonId: completedAppointment.salonId,
    });

    // Points/velocity basis = final (net-of-tax) revenue, falling back to the
    // booked total for legacy rows.
    const pointsEarnedThisAppt = computeEarnedPointsFromCents(
      completedAppointment.finalPriceCents ?? completedAppointment.totalPrice,
    );
    evaluateAndFlagIfNeeded(
      completedAppointment.salonId,
      salonClientId,
      appointmentId,
      pointsEarnedThisAppt,
    ).catch((err) => {
      console.error('[FraudDetection] Evaluation failed (non-blocking):', err);
    });
  }

  // 6c. Recompute client visit/spend caches POST-COMMIT. The stats resolver
  // itself freezes loyalty whenever collected-deposit history exists, keeping
  // D6.1 from attributing or releasing rewards that belong to D6.2.
  try {
    await updateSalonClientStats(
      completedAppointment.salonId,
      completedAppointment.clientPhone,
    );
  } catch (statsError) {
    console.error('Failed to update salon client stats (non-fatal):', statsError);
  }

  // 6d. Decide whether to show the post-appointment review prompt.
  let showReviewPrompt = false;
  try {
    const [reviewSettings] = await db.select().from(salonRetentionSettingsSchema)
      .where(eq(salonRetentionSettingsSchema.salonId, completedAppointment.salonId)).limit(1);
    if (resolveReviewAutomationPolicy(reviewSettings).mode !== 'manual') {
      showReviewPrompt = false;
    } else if (salonClientId) {
      const [client] = await db
        .select({ hasGoogleReview: salonClientSchema.hasGoogleReview })
        .from(salonClientSchema)
        .where(eq(salonClientSchema.id, salonClientId))
        .limit(1);
      showReviewPrompt = !client?.hasGoogleReview;
    } else {
      showReviewPrompt = true;
    }
  } catch (reviewLookupError) {
    console.error('Failed to resolve review prompt state (non-fatal):', reviewLookupError);
  }

  // 7. Return success response
  return Response.json({
    data: {
      appointment: {
        id: appointmentId,
        status: 'completed',
        paymentStatus: completedAppointment.paymentStatus ?? 'paid',
        completedAt: completedAppointment.completedAt,
        finalPriceCents: completedAppointment.finalPriceCents,
        tipCents: completedAppointment.tipCents,
        paymentMethod: completedAppointment.paymentMethod,
      },
      totals,
      depositCredit,
      showReviewPrompt,
    },
  } satisfies SuccessResponse);
}
