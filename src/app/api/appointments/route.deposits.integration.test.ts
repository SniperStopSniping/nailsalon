/**
 * §14 test 28 (and 27, and 4) — THE DEPOSIT-BRANCH SCOPE PREDICATE.
 *
 * Real SQL on a dedicated PGlite through the ACTUAL route handler, so "no
 * appointment row at all" and "no appointment_deposit row" are assertions about
 * committed state rather than about a mock.
 *
 * WHY D3's PURE RESOLVER IS STUBBED HERE. `DEPOSIT_COLLECTION_LIVE` is `false`
 * at this head — it is D5's to flip (§9), not D4's — so the real
 * `resolveDepositPolicy` returns `collection_not_live` for every salon and the
 * deposit WRITE path is unreachable by construction. Stubbing the pure resolver
 * is the only way to exercise it without flipping a constant this PR does not
 * own. Everything else is real: the reason partition, the fingerprint parser and
 * its magnitude rule, the transaction, and both INSERTs.
 *
 * THE ENTER/SKIP DISCRIMINATOR IS THE `refreshAccountReadiness` SPY, NEVER an
 * `accounts.retrieve` count: D2 resolves not_connected / revoked / mode_mismatch
 * LOCALLY with no provider call, so a retrieve count cannot tell ENTER from SKIP
 * at 'account_not_connected'.
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';

import { PGlite } from '@electric-sql/pglite';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { zonedTimeToUtc } from '@/libs/timeZone';
import * as schema from '@/models/Schema';

vi.mock('server-only', () => ({}));

const holder = vi.hoisted(() => ({
  db: null as unknown,
  clientSession: null as null | {
    normalizedPhone: string;
    phoneVariants: string[];
  },
  /** Set for the one leg that books as STAFF from the public confirm page. */
  staffSalonId: null as string | null,
}));

const { sendTransactionalEmailDetailed } = vi.hoisted(() => ({
  sendTransactionalEmailDetailed: vi.fn(),
}));

vi.mock('@/libs/DB', () => ({
  get db() {
    return holder.db;
  },
}));

vi.mock('@/libs/email', () => ({
  sendTransactionalEmailDetailed,
  sendTransactionalEmail: vi.fn(async () => true),
}));

vi.mock('@/core/redis/redisClient', () => ({
  isRedisAvailable: vi.fn(async () => false),
  redis: null,
}));

vi.mock('@/libs/staffAuth', () => ({
  requireStaffSession: vi.fn(async () => (holder.staffSalonId
    ? {
        ok: true as const,
        session: {
          salonId: holder.staffSalonId,
          technicianId: 'tech_deposits_post',
          technicianName: 'Daniela',
        },
      }
    : { ok: false as const, response: new Response(null, { status: 401 }) })),
}));

vi.mock('@/libs/adminAuth', () => ({
  requireAdmin: vi.fn(async () => ({
    ok: false,
    response: new Response(null, { status: 401 }),
  })),
  requireAdminSalon: vi.fn(async () => ({
    ok: false,
    response: new Response(null, { status: 401 }),
  })),
}));

vi.mock('@/libs/clientApiGuards', () => ({
  requireClientApiSession: vi.fn(async () => {
    if (!holder.clientSession) {
      return { ok: false, response: new Response(null, { status: 401 }) };
    }
    return {
      ok: true,
      normalizedPhone: holder.clientSession.normalizedPhone,
      phoneVariants: holder.clientSession.phoneVariants,
      session: {
        phone: `+1${holder.clientSession.normalizedPhone}`,
        clientName: 'Session Client',
        sessionId: 'client_session_notify',
      },
    };
  }),
}));

vi.mock('@/libs/salonStatus', () => ({
  guardSalonApiRoute: vi.fn(async () => null),
  guardFeatureEntitlement: vi.fn(async () => null),
}));

vi.mock('@/libs/googleCalendar', () => ({
  getGoogleCalendarBusyWindows: vi.fn(async () => []),
  hasGoogleCalendarConflict: vi.fn(async () => false),
  isBusyWindowConflict: () => false,
  GoogleCalendarAvailabilityError: class GoogleCalendarAvailabilityError extends Error {
    constructor(public readonly reconnectRequired: boolean) {
      super('google_unavailable');
    }
  },
}));

vi.mock('@/libs/integrationOutbox', () => ({
  enqueueGoogleCalendarUpsert: vi.fn(async () => {}),
  enqueueGoogleCalendarDelete: vi.fn(async () => {}),
  enqueueGoogleCalendarAppointmentMutation: vi.fn(async () => ({ inserted: true })),
  enqueueGoogleCalendarDeleteInTx: vi.fn(async () => ({ inserted: true })),
}));

vi.mock('@/libs/googleEventReview', () => ({
  recordGoogleEventReviewDecision: vi.fn(async () => {}),
}));

vi.mock('@/libs/bookingNotifications', () => ({
  sendBookingNotificationsForNewBooking: vi.fn(async () => {}),
}));

vi.mock('@/libs/customerBookingEmail', () => ({
  sendCustomerBookingConfirmationEmail: vi.fn(async () => ({ delivered: false })),
}));

vi.mock('@/libs/SMS', () => ({
  sendBookingConfirmationToClient: vi.fn(async () => ({ success: true })),
  sendRescheduleConfirmation: vi.fn(async () => ({ success: true })),
  sendCancellationNotificationToTech: vi.fn(async () => ({ success: true })),
}));

vi.mock('@/libs/publicUrl', () => ({
  buildSalonTenantPublicUrl: vi.fn(() => 'http://localhost:3101/manage/token'),
  getCanonicalAppOrigin: vi.fn(() => 'https://app.luster.test'),
}));

// ---------------------------------------------------------------------------
// Deposit-specific doubles
// ---------------------------------------------------------------------------

const deposits = vi.hoisted(() => ({
  /** What the PRE-TRANSACTION scope read resolves to for this leg. */
  scopeRead: null as unknown,
  /** What the IN-TRANSACTION pure resolver resolves to for this leg. */
  inTxPolicy: null as unknown,
  getDepositPolicyForSalon: vi.fn(),
  resolveDepositPolicy: vi.fn(),
  refreshAccountReadiness: vi.fn(),
  createDepositCheckoutSession: vi.fn(),
  /** Per-leg override for the charge resolver; null = use D3's real one. */
  chargeOverride: null as null | ((...args: unknown[]) => unknown),
}));

vi.mock('@/libs/depositPolicy.server', () => ({
  EXPECTED_LIVEMODE: false,
  getDepositPolicyForSalon: deposits.getDepositPolicyForSalon,
}));

vi.mock('@/libs/stripeConnect/readiness', () => ({
  refreshAccountReadiness: deposits.refreshAccountReadiness,
  StripeConnectUnavailableError: class StripeConnectUnavailableError extends Error {},
}));

vi.mock('@/libs/depositPolicy', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/libs/depositPolicy')>();
  return {
    ...actual,
    // The fingerprint parser/builder, DEPOSIT_CURRENCY and MIN_DEPOSIT_CENTS all
    // stay REAL, so the magnitude rule and the currency literal are genuinely
    // exercised. resolveDepositChargeForTotal is real too UNLESS a leg installs
    // an override — two legs need a charge shape D3's resolver will never
    // produce on its own (a thrown TypeError, and a required amount below the
    // floor), and both are refusals that must be reachable.
    resolveDepositPolicy: deposits.resolveDepositPolicy.mockImplementation(() => deposits.inTxPolicy),
    resolveDepositChargeForTotal: vi.fn((...args: unknown[]) =>
      (deposits.chargeOverride
        ? deposits.chargeOverride(...args)
        : (actual.resolveDepositChargeForTotal as (...a: unknown[]) => unknown)(...args))),
  };
});

const networkRisk = vi.hoisted(() => ({
  preflight: false,
  inTransaction: false,
  resolveNetworkNoShowDepositRequirement: vi.fn((args: { handle?: unknown }) =>
    Promise.resolve(args.handle ? networkRisk.inTransaction : networkRisk.preflight)),
}));

const cancellationPolicy = vi.hoisted(() => ({
  required: null as number | null,
  resolve: vi.fn(() => Promise.resolve(cancellationPolicy.required)),
}));

vi.mock('@/libs/cancellationPolicy.server', async importOriginal => ({
  ...(await importOriginal<typeof import('@/libs/cancellationPolicy.server')>()),
  resolveCancellationDepositRequirement: cancellationPolicy.resolve,
}));

vi.mock('@/libs/networkNoShowDeposit.server', () => ({
  resolveNetworkNoShowDepositRequirement: networkRisk.resolveNetworkNoShowDepositRequirement,
}));

const guards = vi.hoisted(() => ({ lockTechnicianAndAssertSlotFree: vi.fn() }));

vi.mock('@/libs/bookingConflictGuard', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/libs/bookingConflictGuard')>();
  return {
    ...actual,
    // Spied, not replaced: the real guard still runs. Test 12 asserts the hold
    // re-entry refuses BEFORE the technician advisory lock is taken.
    lockTechnicianAndAssertSlotFree: guards.lockTechnicianAndAssertSlotFree
      .mockImplementation(actual.lockTechnicianAndAssertSlotFree),
  };
});

vi.mock('@/libs/depositCheckout', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/libs/depositCheckout')>();
  return { ...actual, createDepositCheckoutSession: deposits.createDepositCheckoutSession };
});

/* eslint-disable import/first */
import { POST } from './route';
/* eslint-enable import/first */

const SALON_ID = 'salon_deposits_post';
const SALON_SLUG = 'deposits-post-salon';
const TECH_ID = 'tech_deposits_post';
const SERVICE_ID = 'srv_deposits_post';
const TIME_ZONE = 'America/Toronto';

const FULL_WEEK = {
  sunday: { start: '9:00', end: '19:00' },
  monday: { start: '9:00', end: '19:00' },
  tuesday: { start: '9:00', end: '19:00' },
  wednesday: { start: '9:00', end: '19:00' },
  thursday: { start: '9:00', end: '19:00' },
  friday: { start: '9:00', end: '19:00' },
  saturday: { start: '9:00', end: '19:00' },
};

let db: ReturnType<typeof drizzle<typeof schema>>;
let client: PGlite;
let counter = 0;

const at = (date: string, time: string) =>
  zonedTimeToUtc({ date, time, timeZone: TIME_ZONE });

function futureDate(offsetDays: number): string {
  return new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);
}

function freshPhone(): string {
  counter += 1;
  return `416888${String(1000 + counter).padStart(4, '0')}`;
}

function setClientSession(phone: string) {
  holder.clientSession = { normalizedPhone: phone, phoneVariants: [phone, `+1${phone}`] };
}

/** Seed the PRE-TRANSACTION read; the in-tx resolver mirrors it unless overridden. */
function seedPolicy(scope: Record<string, unknown>, inTx?: Record<string, unknown>) {
  deposits.scopeRead = { ...scope, readinessStale: false, readinessAgeMs: null };
  deposits.getDepositPolicyForSalon.mockResolvedValue(deposits.scopeRead);
  deposits.inTxPolicy = inTx ?? scope;
}

const ACTIVE_POLICY = { active: true, amountCents: 2500, currency: 'cad' } as const;

function seedChargeReady(ready: boolean) {
  deposits.refreshAccountReadiness.mockResolvedValue(
    ready
      ? {
          chargeReady: true,
          status: 'charge_ready',
          payoutsPending: false,
          binding: {
            stripeAccountId: 'acct_live',
            chargesEnabled: true,
            revokedAt: null,
            lastSyncedAt: new Date('2099-01-01T00:00:00Z'),
            livemode: false,
          },
        }
      : {
          chargeReady: false,
          status: 'not_charge_ready',
          binding: {
            stripeAccountId: 'acct_live',
            chargesEnabled: false,
            revokedAt: null,
            lastSyncedAt: new Date('2099-01-01T00:00:00Z'),
            livemode: false,
          },
        },
  );
}

async function postBooking(body: Record<string, unknown>): Promise<Response> {
  return POST(new Request('http://localhost/api/appointments', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      salonSlug: SALON_SLUG,
      baseServiceId: SERVICE_ID,
      technicianId: TECH_ID,
      ...body,
    }),
  }));
}

async function appointmentRows() {
  return db.select().from(schema.appointmentSchema);
}

async function depositRows() {
  return db.select().from(schema.appointmentDepositSchema);
}

beforeAll(async () => {
  client = new PGlite();
  await client.waitReady;
  db = drizzle(client, { schema });
  await migrate(db, { migrationsFolder: path.join(process.cwd(), 'migrations') });
  holder.db = db;

  await db.insert(schema.salonSchema).values({
    id: SALON_ID,
    name: 'Deposits Salon',
    slug: SALON_SLUG,
    ownerEmail: 'owner@example.com',
  });
  await db.insert(schema.technicianSchema).values({
    id: TECH_ID,
    salonId: SALON_ID,
    name: 'Daniela',
    weeklySchedule: FULL_WEEK,
  });
  await db.insert(schema.serviceSchema).values({
    id: SERVICE_ID,
    salonId: SALON_ID,
    name: 'Gel Manicure',
    category: 'manicure',
    price: 4500,
    durationMinutes: 60,
  });
  await db.insert(schema.technicianServicesSchema).values({
    technicianId: TECH_ID,
    serviceId: SERVICE_ID,
    enabled: true,
  });
}, 60_000);

beforeEach(async () => {
  // Isolated PGlite fixture reset; production deletes remain immutable.
  await client.exec('TRUNCATE appointment_payment CASCADE');
  holder.clientSession = null;
  holder.staffSalonId = null;
  vi.clearAllMocks();
  sendTransactionalEmailDetailed.mockResolvedValue({
    ok: true,
    errorCode: null,
    providerMessageId: 'msg_deposits',
  });
  await db.delete(schema.appointmentDepositSchema);
  await db.delete(schema.rewardSchema);
  await db.delete(schema.appointmentSchema);
  await db
    .update(schema.salonSchema)
    .set({ settings: { bookingExperience: { policy: { enabled: false } } } })
    .where(eq(schema.salonSchema.id, SALON_ID));
  seedChargeReady(false);
  deposits.chargeOverride = null;
  networkRisk.preflight = false;
  networkRisk.inTransaction = false;
  cancellationPolicy.required = null;
  deposits.createDepositCheckoutSession.mockResolvedValue({
    ok: true,
    session: {
      id: 'cs_test_dep',
      url: 'https://checkout.stripe.com/c/pay/cs_test_dep',
      expires_at: 0,
      payment_intent: 'pi_dep',
    },
  });
});

afterAll(async () => {
  await client.close();
});

/**
 * 28(f) — PRE-TRANSACTION 'undetermined' -> R0. MANDATORY; no other leg covers it.
 *
 * Mutation: restore a composite-verdict predicate (enter only when the pre-read
 * verdict is `active`) -> RED, because the booking then commits: an appointment
 * row exists with no deposit row and no 503.
 */
describe('28(f) — the pre-transaction undetermined refusal', () => {
  it('503s with NO appointment row and never calls refreshAccountReadiness', async () => {
    seedPolicy({ active: false, reason: 'undetermined', amountCents: 2500 });
    setClientSession(freshPhone());

    const response = await postBooking({
      startTime: at(futureDate(20), '10:00').toISOString(),
      expectedDepositFingerprint: 'deposit-v1:cad:2500',
    });
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body.error.code).toBe('DEPOSITS_TEMPORARILY_UNAVAILABLE');
    // The whole point: a composite-verdict gate books FREE here.
    expect(await appointmentRows()).toHaveLength(0);
    expect(await depositRows()).toHaveLength(0);
    expect(deposits.refreshAccountReadiness).not.toHaveBeenCalled();
  });
});

describe('network no-show deposit requirement at the appointment boundary', () => {
  it('passes a preflight and locked risk requirement into the existing deposit policy path', async () => {
    networkRisk.preflight = true;
    networkRisk.inTransaction = true;
    seedPolicy(ACTIVE_POLICY);
    seedChargeReady(true);
    setClientSession(freshPhone());

    const response = await postBooking({
      startTime: at(futureDate(20), '11:00').toISOString(),
      expectedDepositFingerprint: 'deposit-v1:cad:2500',
    });

    expect(response.status).toBe(201);
    expect(deposits.getDepositPolicyForSalon).toHaveBeenCalledWith(expect.objectContaining({
      networkRiskRequired: true,
    }));
    expect(deposits.resolveDepositPolicy).toHaveBeenCalledWith(expect.objectContaining({
      networkRiskRequired: true,
    }));
    expect((await depositRows())).toHaveLength(1);
  });

  it('does not collect when risk disappears before the locked booking decision', async () => {
    networkRisk.preflight = true;
    networkRisk.inTransaction = false;
    seedPolicy(ACTIVE_POLICY, { active: false, reason: 'disabled', amountCents: 2500 });
    seedChargeReady(true);
    setClientSession(freshPhone());

    const response = await postBooking({
      startTime: at(futureDate(21), '11:00').toISOString(),
      expectedDepositFingerprint: 'deposit-v1:cad:2500',
    });
    const body = await response.json();

    expect(response.status).toBe(201);
    expect(body.data.deposit?.required).not.toBe(true);
    expect(await depositRows()).toHaveLength(0);
  });

  it('fails closed before writing when risk appears after a no-risk preflight', async () => {
    networkRisk.preflight = false;
    networkRisk.inTransaction = true;
    seedPolicy({ active: false, reason: 'disabled', amountCents: 2500 }, ACTIVE_POLICY);
    setClientSession(freshPhone());

    const response = await postBooking({
      startTime: at(futureDate(22), '11:00').toISOString(),
      expectedDepositFingerprint: 'deposit-v1:none',
    });
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body.error.code).toBe('DEPOSITS_TEMPORARILY_UNAVAILABLE');
    expect(await appointmentRows()).toHaveLength(0);
    expect(await depositRows()).toHaveLength(0);
  });

  it('keeps the existing no-risk public path unchanged when identity is unavailable', async () => {
    seedPolicy({ active: false, reason: 'disabled', amountCents: 2500 });
    setClientSession(freshPhone());

    const response = await postBooking({
      startTime: at(futureDate(23), '11:00').toISOString(),
      expectedDepositFingerprint: 'deposit-v1:none',
    });

    expect(response.status).toBe(201);
    expect(await depositRows()).toHaveLength(0);
    expect(networkRisk.resolveNetworkNoShowDepositRequirement).toHaveBeenCalledTimes(2);
  });

  it('never evaluates network no-show risk for an owner or staff-created booking', async () => {
    networkRisk.preflight = true;
    networkRisk.inTransaction = true;
    seedPolicy(ACTIVE_POLICY);
    seedChargeReady(true);
    holder.staffSalonId = SALON_ID;

    const response = await postBooking({
      startTime: at(futureDate(24), '11:00').toISOString(),
      clientPhone: freshPhone(),
      clientName: 'Phone Booking',
      expectedDepositFingerprint: 'deposit-v1:cad:2500',
    });

    expect(response.status).toBe(201);
    expect(await depositRows()).toHaveLength(0);
    expect(networkRisk.resolveNetworkNoShowDepositRequirement).not.toHaveBeenCalled();
  });
});

describe('cancellation-policy deposit disclosure at the appointment boundary', () => {
  it('rejects a same-amount ordinary fingerprint, then creates one non-refundable hold with :nr', async () => {
    cancellationPolicy.required = 2500;
    seedPolicy(ACTIVE_POLICY);
    seedChargeReady(true);
    deposits.getDepositPolicyForSalon.mockImplementation(async (args: { cancellationDepositCents?: number | null }) => ({
      ...(deposits.scopeRead as Record<string, unknown>),
      ...(args.cancellationDepositCents ? { nonRefundable: true } : {}),
    }));
    deposits.resolveDepositPolicy.mockImplementation((args: { cancellationDepositCents?: number | null }) => ({
      ...(deposits.inTxPolicy as Record<string, unknown>),
      ...(args.cancellationDepositCents ? { nonRefundable: true } : {}),
    }));
    setClientSession(freshPhone());
    const startTime = at(futureDate(30), '11:00').toISOString();

    const stale = await postBooking({
      startTime,
      expectedDepositFingerprint: 'deposit-v1:cad:2500',
    });

    expect(stale.status).toBe(409);
    expect((await stale.json()).error.code).toBe('DEPOSIT_CHANGED');
    expect(await appointmentRows()).toHaveLength(0);
    expect(await depositRows()).toHaveLength(0);

    const current = await postBooking({
      startTime,
      expectedDepositFingerprint: 'deposit-v1:cad:2500:nr',
    });

    expect(current.status).toBe(201);
    expect((await current.json()).data.deposit).toMatchObject({ required: true, amountCents: 2500 });
    expect(await appointmentRows()).toHaveLength(1);

    const policyAudit = await db.select().from(schema.appointmentAuditLogSchema)
      .where(eq(schema.appointmentAuditLogSchema.action, 'cancellation_deposit_disclosed'));

    expect(policyAudit).toHaveLength(1);
    expect(policyAudit[0]!.newValue?.depositId).toBe((await depositRows())[0]!.id);
    expect(await depositRows()).toHaveLength(1);
  });

  it('fails closed when a cancellation deposit is required but Connect cannot charge', async () => {
    cancellationPolicy.required = 2500;
    seedPolicy(ACTIVE_POLICY);
    seedChargeReady(false);
    setClientSession(freshPhone());

    const response = await postBooking({
      startTime: at(futureDate(31), '11:00').toISOString(),
      expectedDepositFingerprint: 'deposit-v1:cad:2500:nr',
    });

    expect(response.status).toBe(503);
    expect((await response.json()).error.code).toBe('DEPOSITS_TEMPORARILY_UNAVAILABLE');
    expect(await appointmentRows()).toHaveLength(0);
    expect(await depositRows()).toHaveLength(0);
  });
});

describe('default appointment agreement on a public booking', () => {
  it('requires acceptance and stores the exact default wording in the salon-scoped booking', async () => {
    await db.update(schema.salonSchema).set({ settings: null })
      .where(eq(schema.salonSchema.id, SALON_ID));
    seedPolicy({ active: false, reason: 'account_not_connected', amountCents: 2500 });
    setClientSession(freshPhone());
    const booking = { startTime: at(futureDate(19), '12:00').toISOString() };

    const rejected = await postBooking(booking);
    const rejection = await rejected.json();

    expect(rejected.status).toBe(400);
    expect(rejection.error).toBe('BOOKING_POLICY_ACKNOWLEDGMENT_REQUIRED');
    expect(await appointmentRows()).toHaveLength(0);
    expect(rejection.bookingPolicy.text).toBe('Please arrive on time. If you need to cancel, use your booking link or contact the salon as soon as possible.');

    const accepted = await postBooking({
      ...booking,
      bookingPolicyAcknowledgment: {
        accepted: true,
        version: rejection.bookingPolicy.version,
        attemptId: randomUUID(),
      },
    });
    const result = await accepted.json();

    expect(accepted.status, JSON.stringify(result)).toBe(201);

    const evidence = await db.select().from(schema.appointmentBookingPolicyAcknowledgmentSchema)
      .where(eq(schema.appointmentBookingPolicyAcknowledgmentSchema.appointmentId, result.data.appointmentId));

    expect(evidence).toHaveLength(1);
    expect(evidence[0]).toMatchObject({
      salonId: SALON_ID,
      policyVersion: rejection.bookingPolicy.version,
      policyTextSnapshot: rejection.bookingPolicy.text,
      acknowledgmentTextSnapshot: rejection.bookingPolicy.acknowledgment.text,
      source: 'public_booking',
    });
  });
});

/**
 * 28(g) — THE ACCOUNT-SIDE ARM, PER LITERAL, both fingerprint directions.
 *
 * Three seeds, each with both sub-legs, deliberately NOT parameterised into a
 * single assertion: a suite that seeds only 'account_not_charge_ready' leaves
 * M-g1 green, and that implementation silently commits FREE BOOKINGS for every
 * client shown a deposit at a deauthorized or never-synced salon.
 */
const ACCOUNT_SIDE_LITERALS = [
  ['g-A', 'account_not_charge_ready'],
  ['g-B', 'account_not_connected'],
  ['g-C', 'readiness_never_synced'],
] as const;

describe.each(ACCOUNT_SIDE_LITERALS)('28(%s) — %s', (_label, reason) => {
  it('(i) a DISCLOSED deposit ENTERS, the live proof fails closed -> 503, no rows', async () => {
    seedPolicy({ active: false, reason, amountCents: 2500 });
    seedChargeReady(false);
    setClientSession(freshPhone());

    // Assert the seed really resolves the literal it claims, before asserting
    // anything about the response — a seed that lands elsewhere is vacuous.
    expect((deposits.scopeRead as { reason: string }).reason).toBe(reason);

    const response = await postBooking({
      startTime: at(futureDate(21), '11:00').toISOString(),
      expectedDepositFingerprint: 'deposit-v1:cad:2500',
    });
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body.error.code).toBe('DEPOSITS_TEMPORARILY_UNAVAILABLE');
    expect(await appointmentRows()).toHaveLength(0);
    expect(await depositRows()).toHaveLength(0);
    // ENTER is proven on the readiness spy, not on a retrieve count.
    expect(deposits.refreshAccountReadiness).toHaveBeenCalledTimes(1);
  });

  it('(ii) the deposit-v1:none SENTINEL SKIPS -> 201 free, no deposit object', async () => {
    seedPolicy({ active: false, reason, amountCents: 2500 });
    setClientSession(freshPhone());

    const response = await postBooking({
      startTime: at(futureDate(22), '12:00').toISOString(),
      expectedDepositFingerprint: 'deposit-v1:none',
    });
    const body = await response.json();

    expect(response.status).toBe(201);
    // Policy is NOT active, so the object is absent entirely — contrast with the
    // outside-the-branch case, where `{ required:false }` is never omitted.
    expect(body.data.deposit).toBeUndefined();
    expect(await depositRows()).toHaveLength(0);
    expect(deposits.refreshAccountReadiness).not.toHaveBeenCalled();
  });
});

/**
 * The SKIP set has THREE members, not one. (g-ii) exercises only the sentinel,
 * so the two null-parse members are legs of their own. Carried on seed (g-A)
 * only: the null-arm computation is a single shared site by construction, and
 * M-g1 already pins the per-literal condition from the sentinel side.
 */
describe('28(g-A) — the two NULL-PARSE members of the skip set', () => {
  it('(g-A-ii-b) an ABSENT field skips -> 201 free (the pre-D3 client bundle)', async () => {
    seedPolicy({ active: false, reason: 'account_not_charge_ready', amountCents: 2500 });
    setClientSession(freshPhone());

    const response = await postBooking({
      startTime: at(futureDate(23), '13:00').toISOString(),
    });
    const body = await response.json();

    expect(response.status).toBe(201);
    expect(body.data.deposit).toBeUndefined();
    expect(await depositRows()).toHaveLength(0);
    expect(deposits.refreshAccountReadiness).not.toHaveBeenCalled();
  });

  it.each([
    ['wrong version', 'deposit-v2:cad:2500'],
    ['truncated', 'deposit-v1:cad:'],
  ])('(g-A-ii-c) a malformed token (%s) skips -> 201 free', async (_label, token) => {
    seedPolicy({ active: false, reason: 'account_not_charge_ready', amountCents: 2500 });
    setClientSession(freshPhone());

    const response = await postBooking({
      startTime: at(futureDate(24), '14:00').toISOString(),
      expectedDepositFingerprint: token,
    });
    const body = await response.json();

    expect(response.status).toBe(201);
    expect(body.data.deposit).toBeUndefined();
    expect(await depositRows()).toHaveLength(0);
    expect(deposits.refreshAccountReadiness).not.toHaveBeenCalled();
  });
});

/**
 * 28(g-iii) — STALE STORED ROW, LIVE-READY -> the honest path COLLECTS.
 *
 * Proves the stored row is a routing hint only and that server-authoritative
 * recomputation is decisive. It is also the executable statement of the
 * accepted residual's ONE exception: the same request with a forged
 * 'deposit-v1:none' takes (g-A-ii) and commits free, forfeiting a deposit that
 * really was collectable.
 */
describe('28(g-iii) — stale stored row, live account healthy', () => {
  it('rejects a blocked client before creating a deposit hold or checkout', async () => {
    seedPolicy(ACTIVE_POLICY);
    seedChargeReady(true);
    const phone = freshPhone();
    setClientSession(phone);
    await db.insert(schema.salonClientSchema).values({
      id: `blocked_deposit_${phone}`,
      salonId: SALON_ID,
      phone,
      isBlocked: true,
    });

    const response = await postBooking({
      startTime: at(futureDate(25), '15:00').toISOString(),
      expectedDepositFingerprint: 'deposit-v1:cad:2500',
    });
    const body = await response.json();

    expect(response.status).toBe(403);
    expect(body.error.code).toBe('CLIENT_BOOKING_BLOCKED');
    expect(await appointmentRows()).toHaveLength(0);
    expect(await depositRows()).toHaveLength(0);
    expect(deposits.createDepositCheckoutSession).not.toHaveBeenCalled();
  });

  it('201 WITH a deposit: hold created, both amounts persisted', async () => {
    seedPolicy({ active: false, reason: 'account_not_charge_ready', amountCents: 2500 }, ACTIVE_POLICY);
    seedChargeReady(true);
    setClientSession(freshPhone());

    const response = await postBooking({
      startTime: at(futureDate(25), '15:00').toISOString(),
      expectedDepositFingerprint: 'deposit-v1:cad:2500',
    });
    const body = await response.json();

    expect(response.status).toBe(201);
    expect(body.data.deposit.required).toBe(true);
    expect(body.data.deposit.checkoutUrl).toBe('https://checkout.stripe.com/c/pay/cs_test_dep');
    expect(body.data.deposit.currency).toBe('cad');

    const [appointment] = await appointmentRows();

    expect(appointment!.status).toBe('awaiting_payment');
    expect(appointment!.depositHoldExpiresAt).not.toBeNull();
    expect(appointment!.invoiceCurrency).toBe('CAD');
    expect(appointment!.bookingTaxSnapshot).toMatchObject({
      schemaVersion: 1,
      kind: 'booking_estimate',
      classification: 'estimate',
      currency: 'CAD',
      taxApplied: false,
      taxAmountCents: 0,
      invoiceTotalCents: appointment!.totalPrice,
    });

    // 35 minutes after created_at, give or take clock granularity.
    const heldMinutes = (appointment!.depositHoldExpiresAt!.getTime()
      - appointment!.createdAt.getTime()) / 60_000;

    expect(Math.round(heldMinutes)).toBe(35);

    const [deposit] = await depositRows();

    expect(deposit!.status).toBe('checkout_created');
    expect(deposit!.amountCents).toBe(2500);
    expect(deposit!.disclosedAmountCents).toBe(2500);
    // The lowercase literal really reached the real 0065 CHECK (§14 test 2b).
    expect(deposit!.currency).toBe('cad');
    expect(deposit!.stripeCheckoutSessionId).toBe('cs_test_dep');
    expect(deposit!.checkoutSuccessUrl).toBeTruthy();
    expect(deposit!.checkoutCancelUrl).toBeTruthy();
  });

  it('refuses a CAD deposit hold when the frozen booking invoice is USD', async () => {
    await db
      .update(schema.salonSchema)
      .set({ settings: { bookingExperience: { policy: { enabled: false } }, booking: { currency: 'USD' } } })
      .where(eq(schema.salonSchema.id, SALON_ID));
    // Bypass the primary raw-settings policy guard to prove the route-level
    // invariant independently. No mismatched appointment or hold may commit.
    seedPolicy(ACTIVE_POLICY);
    seedChargeReady(true);
    setClientSession(freshPhone());

    const response = await postBooking({
      startTime: at(futureDate(25), '16:30').toISOString(),
      expectedDepositFingerprint: 'deposit-v1:cad:2500',
    });
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body.error.code).toBe('DEPOSITS_TEMPORARILY_UNAVAILABLE');
    expect(await appointmentRows()).toHaveLength(0);
    expect(await depositRows()).toHaveLength(0);
    expect(deposits.createDepositCheckoutSession).not.toHaveBeenCalled();
  });
});

/**
 * 28(g-iv) — CONFIGURATION-SIDE MEMBERSHIP, pinned from the other side.
 * The fingerprint is deliberately INERT on this arm: no disclosure can drag a
 * decided-off salon into the branch.
 */
describe('28(g-iv) — a configuration-side reason ignores the disclosure', () => {
  it('\'disabled\' + a disclosed deposit -> 201 free, readiness never called', async () => {
    seedPolicy({ active: false, reason: 'disabled', amountCents: 2500 });
    setClientSession(freshPhone());

    const response = await postBooking({
      startTime: at(futureDate(26), '16:00').toISOString(),
      expectedDepositFingerprint: 'deposit-v1:cad:2500',
    });
    const body = await response.json();

    expect(response.status).toBe(201);
    expect(body.data.deposit).toBeUndefined();
    expect(await depositRows()).toHaveLength(0);
    expect(deposits.refreshAccountReadiness).not.toHaveBeenCalled();
  });
});

/**
 * §14 test 27 — THE DISCLOSURE FINGERPRINT IS BINDING, BOTH DIRECTIONS.
 *
 * A plain equality implementation passes (a) and FAILS (b), and (b) is a hard
 * rejection of a client who now owes LESS.
 */
describe('27 — the fingerprint magnitude rule at an ACTIVE salon', () => {
  beforeEach(() => {
    seedPolicy(ACTIVE_POLICY);
    seedChargeReady(true);
  });

  it('(a) UPWARD blocks: disclosed 2500, authoritative 4000 -> 409, no rows', async () => {
    // Both figures sit UNDER the 4500 booking total, so this leg tests the
    // magnitude rule rather than the resolver's cap.
    deposits.inTxPolicy = { active: true, amountCents: 4000, currency: 'cad' };
    setClientSession(freshPhone());

    const response = await postBooking({
      startTime: at(futureDate(27), '10:00').toISOString(),
      expectedDepositFingerprint: 'deposit-v1:cad:2500',
    });
    const body = await response.json();

    expect(response.status).toBe(409);
    expect(body.error.code).toBe('DEPOSIT_CHANGED');
    expect(body.error.details.deposit).toEqual({
      required: true,
      amountCents: 4000,
      fingerprint: 'deposit-v1:cad:4000',
    });
    expect(await appointmentRows()).toHaveLength(0);
    expect(await depositRows()).toHaveLength(0);
    expect(deposits.createDepositCheckoutSession).not.toHaveBeenCalled();
  });

  it('(b) DOWNWARD PASSES: disclosed 2500, authoritative 1800 -> 201, both persisted', async () => {
    deposits.inTxPolicy = { active: true, amountCents: 1800, currency: 'cad' };
    setClientSession(freshPhone());

    const response = await postBooking({
      startTime: at(futureDate(28), '10:00').toISOString(),
      expectedDepositFingerprint: 'deposit-v1:cad:2500',
    });

    expect(response.status).toBe(201);

    const [deposit] = await depositRows();

    // amount_cents <= disclosed_amount_cents is the invariant; equality is NOT.
    expect(deposit!.amountCents).toBe(1800);
    expect(deposit!.disclosedAmountCents).toBe(2500);
  });

  it('(c) an ABSENT field with required:true -> 409 DEPOSIT_CHANGED', async () => {
    setClientSession(freshPhone());

    const response = await postBooking({
      startTime: at(futureDate(29), '10:00').toISOString(),
    });
    const body = await response.json();

    expect(response.status).toBe(409);
    expect(body.error.code).toBe('DEPOSIT_CHANGED');
    expect(await appointmentRows()).toHaveLength(0);
  });

  it('(e) the SENTINEL at an ACTIVE salon -> 409, never a silent charge', async () => {
    setClientSession(freshPhone());

    const response = await postBooking({
      startTime: at(futureDate(30), '10:00').toISOString(),
      expectedDepositFingerprint: 'deposit-v1:none',
    });
    const body = await response.json();

    // parse('deposit-v1:none') is 0 and 2500 > 0, so the magnitude rule blocks.
    // A `disclosed === 0` special case here would charge CA$25 to a client who
    // was disclosed nothing.
    expect(response.status).toBe(409);
    expect(body.error.code).toBe('DEPOSIT_CHANGED');
    expect(body.error.details.deposit.amountCents).toBe(2500);
    expect(await appointmentRows()).toHaveLength(0);
    expect(await depositRows()).toHaveLength(0);
  });
});

/**
 * §14 test 20 — PROVIDER-CALL PLACEMENT. Three legs, and all three are required.
 *
 * The readiness proof is hoisted ABOVE `runSerializedBookingTransaction`, not
 * merely "before the transaction". That runner is a retry loop nested inside a
 * 2-iteration identity loop, so a call placed within it re-issues per attempt —
 * and a test written WITHOUT the ordering leg would then FLAKE instead of
 * failing, which is the worst possible shape for a money-path test.
 */
describe('20 — provider-call placement', () => {
  /**
   * (a) NEGATIVE. Nothing may touch Stripe — or check out a SECOND pooled DB
   * connection — while `db.transaction` is open. The advisory lock
   * pg_advisory_xact_lock(salonId, technicianId) is held for the whole
   * transaction, so a second pool checkout there deadlocks under load and reads
   * outside the transaction snapshot.
   */
  it('(a) issues no provider call and no second pool checkout inside the transaction', async () => {
    seedPolicy(ACTIVE_POLICY);
    seedChargeReady(true);
    setClientSession(freshPhone());

    let insideTransaction = false;
    const violations: string[] = [];

    // Wrap the REAL transaction so the body still runs against PGlite; the flag
    // just records the window during which nothing may reach out.
    const originalTransaction = db.transaction.bind(db);
    const transactionSpy = vi
      .spyOn(db, 'transaction')
      .mockImplementation((async (...args: Parameters<typeof originalTransaction>) => {
        insideTransaction = true;
        try {
          return await originalTransaction(...args);
        } finally {
          insideTransaction = false;
        }
      }) as typeof db.transaction);

    deposits.refreshAccountReadiness.mockImplementation(async () => {
      if (insideTransaction) {
        violations.push('refreshAccountReadiness called inside db.transaction');
      }
      return {
        chargeReady: true,
        status: 'charge_ready',
        payoutsPending: false,
        binding: {
          stripeAccountId: 'acct_live',
          chargesEnabled: true,
          revokedAt: null,
          lastSyncedAt: new Date('2099-01-01T00:00:00Z'),
          livemode: false,
        },
      };
    });
    deposits.createDepositCheckoutSession.mockImplementation(async () => {
      if (insideTransaction) {
        violations.push('Stripe Checkout create called inside db.transaction');
      }
      return {
        ok: true,
        session: {
          id: 'cs_place',
          url: 'https://checkout.stripe.com/c/pay/cs_place',
          expires_at: 0,
          payment_intent: null,
        },
      };
    });
    // A second pooled checkout is exactly what calling getDepositPolicyForSalon
    // inside the transaction would do — it holds no `tx` handle.
    deposits.getDepositPolicyForSalon.mockImplementation(async () => {
      if (insideTransaction) {
        violations.push('getDepositPolicyForSalon called inside db.transaction');
      }
      return deposits.scopeRead;
    });

    const response = await postBooking({
      startTime: at(futureDate(40), '10:00').toISOString(),
      expectedDepositFingerprint: 'deposit-v1:cad:2500',
    });

    transactionSpy.mockRestore();

    expect(response.status).toBe(201);
    expect(violations).toEqual([]);
  });

  /**
   * (b) POSITIVE — call COUNT *and* invocation ORDER. The count alone is what
   * flakes when the call migrates into the retry loop.
   */
  it('(b) calls readiness exactly once, BEFORE the first db.transaction', async () => {
    seedPolicy(ACTIVE_POLICY);
    seedChargeReady(true);
    setClientSession(freshPhone());

    const transactionSpy = vi.spyOn(db, 'transaction');

    const response = await postBooking({
      startTime: at(futureDate(41), '10:00').toISOString(),
      expectedDepositFingerprint: 'deposit-v1:cad:2500',
    });

    expect(response.status).toBe(201);
    expect(deposits.refreshAccountReadiness).toHaveBeenCalledTimes(1);
    expect(transactionSpy).toHaveBeenCalled();

    const readinessOrder = deposits.refreshAccountReadiness.mock.invocationCallOrder[0]!;
    const firstTransactionOrder = transactionSpy.mock.invocationCallOrder[0]!;

    expect(readinessOrder).toBeLessThan(firstTransactionOrder);

    transactionSpy.mockRestore();
  });

  /**
   * (c) SCOPE. The ~100% traffic path must never acquire a Stripe round trip.
   * Asserted on the readiness SPY, not on a retrieve count: D2 resolves
   * not_connected / revoked / mode_mismatch LOCALLY with no provider call, so a
   * retrieve count cannot distinguish SKIP from ENTER at 'account_not_connected'.
   */
  describe('(c) every outcome that does not reach the readiness proof', () => {
    it.each([
      ['collection_not_live'],
      ['not_entitled'],
      ['owner_confirmation_required'],
      ['not_configured'],
      ['disabled'],
      ['currency_unsupported'],
    ])('configuration-side %s issues zero readiness calls', async (reason) => {
      seedPolicy({ active: false, reason, amountCents: 2500 });
      setClientSession(freshPhone());

      const response = await postBooking({
        startTime: at(futureDate(42), '10:00').toISOString(),
        expectedDepositFingerprint: 'deposit-v1:cad:2500',
      });

      expect(response.status).toBe(201);
      expect(deposits.refreshAccountReadiness).not.toHaveBeenCalled();
    });

    it.each([
      ['account_not_charge_ready'],
      ['account_not_connected'],
      ['readiness_never_synced'],
    ])('account-side %s with the none sentinel issues zero readiness calls', async (reason) => {
      seedPolicy({ active: false, reason, amountCents: 2500 });
      setClientSession(freshPhone());

      const response = await postBooking({
        startTime: at(futureDate(43), '10:00').toISOString(),
        expectedDepositFingerprint: 'deposit-v1:none',
      });

      expect(response.status).toBe(201);
      expect(deposits.refreshAccountReadiness).not.toHaveBeenCalled();
    });

    it('an undetermined pre-read refuses BEFORE the readiness call', async () => {
      seedPolicy({ active: false, reason: 'undetermined', amountCents: 2500 });
      setClientSession(freshPhone());

      const response = await postBooking({
        startTime: at(futureDate(44), '10:00').toISOString(),
        expectedDepositFingerprint: 'deposit-v1:cad:2500',
      });

      expect(response.status).toBe(503);
      expect(deposits.refreshAccountReadiness).not.toHaveBeenCalled();
    });

    // The remaining member of this leg set — `isNewPublicBooking === false` on a
    // request that actually COMMITS — is covered by test 5(a) below, against a
    // real reschedule. Asserting it here with an unauthenticated request would
    // pass vacuously: that request 400s before the deposit branch is reached,
    // so it proves nothing about the scope predicate.
  });
});

/**
 * §14 test 28, legs (a)–(e) — the remaining money-path refusals.
 *
 * Every leg asserts NO appointment row, NO appointment_deposit row and no Stripe
 * call after the refusal. "An appointment row exists with no deposit" is exactly
 * the free booking these refusals exist to prevent, so asserting the absence of
 * the DEPOSIT row alone would not be enough.
 */
describe('28(a)–(e) — the remaining refusals', () => {
  it('(a) readiness THROWS -> 503, and db.transaction was never called', async () => {
    seedPolicy(ACTIVE_POLICY);
    deposits.refreshAccountReadiness.mockRejectedValue(new Error('Stripe Connect unavailable'));
    setClientSession(freshPhone());

    const transactionSpy = vi.spyOn(db, 'transaction');
    const response = await postBooking({
      startTime: at(futureDate(50), '10:00').toISOString(),
      expectedDepositFingerprint: 'deposit-v1:cad:2500',
    });
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body.error.code).toBe('DEPOSITS_TEMPORARILY_UNAVAILABLE');
    // Proves the proof really is pre-transaction.
    expect(transactionSpy).not.toHaveBeenCalled();
    expect(await appointmentRows()).toHaveLength(0);
    expect(await depositRows()).toHaveLength(0);

    transactionSpy.mockRestore();
  });

  it('(b) the STALE-STORED-ROW race: pre-read active, live retrieve not ready -> 503', async () => {
    // Distinct from (g-*): this leg is entered from a verdict-`active` pre-read
    // and proves nothing about the stored-unready steady state.
    seedPolicy(ACTIVE_POLICY);
    seedChargeReady(false);
    setClientSession(freshPhone());

    const response = await postBooking({
      startTime: at(futureDate(51), '10:00').toISOString(),
      expectedDepositFingerprint: 'deposit-v1:cad:2500',
    });

    expect(response.status).toBe(503);
    expect(await appointmentRows()).toHaveLength(0);
    expect(await depositRows()).toHaveLength(0);
    expect(deposits.refreshAccountReadiness).toHaveBeenCalledTimes(1);
  });

  it('(c) the IN-TRANSACTION resolution yields undetermined -> 503, no appointment row', async () => {
    // The pre-transaction read stays `active` — that is leg (f), not this one.
    // Reachable causes here are different: EXPECTED_LIVEMODE === null, or a
    // resolver-internal throw.
    seedPolicy(ACTIVE_POLICY, { active: false, reason: 'undetermined', amountCents: 2500 });
    seedChargeReady(true);
    setClientSession(freshPhone());

    const response = await postBooking({
      startTime: at(futureDate(52), '10:00').toISOString(),
      expectedDepositFingerprint: 'deposit-v1:cad:2500',
    });
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body.error.code).toBe('DEPOSITS_TEMPORARILY_UNAVAILABLE');
    // Mapping 'undetermined' to required:false would leave an appointment row
    // with no deposit — so the assertion must be "no appointment row at all".
    expect(await appointmentRows()).toHaveLength(0);
    expect(await depositRows()).toHaveLength(0);
  });

  it('(d) a TypeError from the charge resolver -> 503, NOT an unhandled 500', async () => {
    seedPolicy(ACTIVE_POLICY);
    seedChargeReady(true);
    deposits.chargeOverride = () => {
      throw new TypeError('postDiscountTotalCents must be a non-negative integer');
    };
    setClientSession(freshPhone());

    const response = await postBooking({
      startTime: at(futureDate(53), '10:00').toISOString(),
      expectedDepositFingerprint: 'deposit-v1:cad:2500',
    });
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body.error.code).toBe('DEPOSITS_TEMPORARILY_UNAVAILABLE');
    expect(await appointmentRows()).toHaveLength(0);
  });

  it('(e) livemode mismatch -> 503, no Checkout on a mismatched-mode account', async () => {
    seedPolicy(ACTIVE_POLICY);
    // chargeReady TRUE but the binding is live-mode while EXPECTED_LIVEMODE is
    // false under Vitest: R4 is a comparison of two values already in scope.
    deposits.refreshAccountReadiness.mockResolvedValue({
      chargeReady: true,
      status: 'charge_ready',
      payoutsPending: false,
      binding: {
        stripeAccountId: 'acct_live',
        chargesEnabled: true,
        revokedAt: null,
        lastSyncedAt: new Date('2099-01-01T00:00:00Z'),
        livemode: true,
      },
    });
    setClientSession(freshPhone());

    const response = await postBooking({
      startTime: at(futureDate(54), '10:00').toISOString(),
      expectedDepositFingerprint: 'deposit-v1:cad:2500',
    });
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body.error.code).toBe('DEPOSITS_TEMPORARILY_UNAVAILABLE');
    expect(await appointmentRows()).toHaveLength(0);
    expect(deposits.createDepositCheckoutSession).not.toHaveBeenCalled();
  });
});

/** §14 test 25 — amount rules. */
describe('25 — amount rules', () => {
  it('the resolver\'s CAPPED amount is what lands in the row and the Stripe params', async () => {
    // Policy asks 5000 but the booking total is 4500, so D3 caps to 4500.
    seedPolicy({ active: true, amountCents: 5000, currency: 'cad' });
    seedChargeReady(true);
    setClientSession(freshPhone());

    const response = await postBooking({
      startTime: at(futureDate(55), '10:00').toISOString(),
      expectedDepositFingerprint: 'deposit-v1:cad:4500',
    });
    const body = await response.json();

    expect(response.status).toBe(201);
    expect(body.data.deposit.amountCents).toBe(4500);

    const [deposit] = await depositRows();

    expect(deposit!.amountCents).toBe(4500);

    // The same figure reaches the provider call.
    const passed = deposits.createDepositCheckoutSession.mock.calls[0]![0] as {
      deposit: { amountCents: number };
    };

    expect(passed.deposit.amountCents).toBe(4500);
  });

  it('a required amount BELOW the Stripe floor fails closed, with no rows', async () => {
    // D3 returns { required:false, reason:'below_minimum_charge' } for a CAPPED
    // amount under the floor — that means "proceed with no deposit". Reaching
    // the floor guard means a required amount that is illegal to dispatch.
    seedPolicy(ACTIVE_POLICY);
    seedChargeReady(true);
    deposits.chargeOverride = () => ({ required: true, amountCents: 25, currency: 'cad' });
    setClientSession(freshPhone());
    // The refusal deliberately logs; failOnConsole would otherwise turn the
    // intended diagnostic into a failure, so assert it instead of muting it.
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = await postBooking({
      startTime: at(futureDate(56), '10:00').toISOString(),
      expectedDepositFingerprint: 'deposit-v1:cad:2500',
    });

    expect(consoleError).toHaveBeenCalled();

    consoleError.mockRestore();

    expect(response.status).toBe(500);
    expect(await appointmentRows()).toHaveLength(0);
    expect(await depositRows()).toHaveLength(0);
    expect(deposits.createDepositCheckoutSession).not.toHaveBeenCalled();
  });
});

/**
 * §14 test 27(d) — an absent field on a request whose authoritative charge is
 * required:false PROCEEDS, and the 201 carries `data.deposit = { required:false }`.
 *
 * Without the object the client is told to adopt `details.deposit.amountCents`,
 * of which there is none — the loop the magnitude rule exists to prevent.
 */
describe('27(d) — absent field, required:false', () => {
  it('201 with data.deposit = { required:false } and NO deposit row', async () => {
    seedPolicy(ACTIVE_POLICY);
    seedChargeReady(true);
    // A 100%-value reward drops the authoritative total under 50c.
    deposits.chargeOverride = () => ({ required: false, reason: 'below_minimum_charge' });
    setClientSession(freshPhone());

    const response = await postBooking({
      startTime: at(futureDate(57), '10:00').toISOString(),
    });
    const body = await response.json();

    expect(response.status).toBe(201);
    expect(body.data.deposit).toEqual({ required: false });
    expect(await depositRows()).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Reschedule seeding, for §14 tests 5 and 6
// ---------------------------------------------------------------------------

/** Seed a committed appointment the client can later ask to reschedule. */
async function seedExistingAppointment(args: {
  phone: string;
  startTime: Date;
  endTime: Date;
  status?: string;
}): Promise<string> {
  counter += 1;
  const clientId = `sc_seed_${counter}`;
  const appointmentId = `appt_seed_${counter}`;

  await db.insert(schema.salonClientSchema).values({
    id: clientId,
    salonId: SALON_ID,
    phone: args.phone,
    fullName: 'Seeded Client',
  });
  await db.insert(schema.appointmentSchema).values({
    id: appointmentId,
    salonId: SALON_ID,
    technicianId: TECH_ID,
    salonClientId: clientId,
    clientPhone: args.phone,
    clientName: 'Seeded Client',
    startTime: args.startTime,
    endTime: args.endTime,
    status: args.status ?? 'confirmed',
    totalPrice: 4500,
    totalDurationMinutes: 60,
  });
  await db.insert(schema.appointmentServicesSchema).values({
    id: `apptSvc_seed_${counter}`,
    appointmentId,
    serviceId: SERVICE_ID,
    priceAtBooking: 4500,
    durationAtBooking: 60,
  });
  return appointmentId;
}

/** Attach a deposit row to a seeded appointment. */
async function seedDepositFor(
  appointmentId: string,
  status: string,
  refund: {
    stripePaymentIntentId?: string | null;
    refundStatus?: string | null;
    refundedAt?: Date | null;
    refundStatusChangedAt?: Date | null;
  } = {},
): Promise<string> {
  counter += 1;
  const depositId = `dep_seed_${counter}`;
  await db.insert(schema.appointmentDepositSchema).values({
    id: depositId,
    salonId: SALON_ID,
    appointmentId,
    status,
    amountCents: 2500,
    currency: 'cad',
    stripeAccountId: 'acct_live',
    ...refund,
  });
  return depositId;
}

/** §14 test 4 — the deposit booking happy path, asserted on committed rows. */
describe('4 — deposit booking happy path', () => {
  it('201 with a checkout URL; the row IS the hold and carries both URL snapshots', async () => {
    seedPolicy(ACTIVE_POLICY);
    seedChargeReady(true);
    setClientSession(freshPhone());

    const response = await postBooking({
      startTime: at(futureDate(60), '10:00').toISOString(),
      expectedDepositFingerprint: 'deposit-v1:cad:2500',
    });
    const body = await response.json();

    expect(response.status).toBe(201);
    expect(body.data.deposit).toEqual({
      required: true,
      checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_test_dep',
      amountCents: 2500,
      currency: 'cad',
      fingerprint: 'deposit-v1:cad:2500',
      holdExpiresAt: expect.any(String),
    });

    const [appointment] = await appointmentRows();

    expect(appointment!.status).toBe('awaiting_payment');

    const heldMinutes = (appointment!.depositHoldExpiresAt!.getTime()
      - appointment!.createdAt.getTime()) / 60_000;

    expect(Math.round(heldMinutes)).toBe(35);

    const [deposit] = await depositRows();

    expect(deposit!.status).toBe('checkout_created');
    expect(deposit!.amountCents).toBe(2500);
    expect(deposit!.currency).toBe('cad');
    expect(deposit!.stripeCheckoutSessionId).toBe('cs_test_dep');
    expect(deposit!.checkoutSuccessUrl).toBeTruthy();
    expect(deposit!.checkoutCancelUrl).toBeTruthy();
  });
});

describe('D6.1 — booking tax quote binding', () => {
  it('rolls back when the locked tax configuration differs from the displayed quote', async () => {
    await db.update(schema.salonSchema).set({
      settings: {
        bookingExperience: { policy: { enabled: false } },
        payments: {
          tax: {
            enabled: true,
            name: 'HST',
            rateBps: 1300,
            pricesIncludeTax: false,
            taxServicesByDefault: true,
            taxAddOnsByDefault: true,
            taxCustomByDefault: true,
          },
        },
      },
    }).where(eq(schema.salonSchema.id, SALON_ID));
    seedPolicy(ACTIVE_POLICY);
    seedChargeReady(true);
    setClientSession(freshPhone());

    const response = await postBooking({
      startTime: at(futureDate(60), '14:00').toISOString(),
      expectedDepositFingerprint: 'deposit-v1:cad:2500',
      expectedBookingFinancialQuote: {
        currency: 'CAD',
        totalDueCents: 4500,
        taxConfigurationIdentity: 'tax-config:v1:stale-displayed-configuration',
      },
    });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      error: {
        code: 'BOOKING_FINANCIAL_QUOTE_CHANGED',
        details: {
          refreshQuote: true,
          quote: {
            currency: 'CAD',
            totalDueCents: 5085,
          },
        },
      },
    });
    expect(await appointmentRows()).toHaveLength(0);
    expect(await depositRows()).toHaveLength(0);
    expect(deposits.createDepositCheckoutSession).not.toHaveBeenCalled();
  });
});

/**
 * §14 test 5 — NON-GOAL EXCLUSIONS. A reschedule owes no deposit under any
 * policy state, and this is also the honest `isNewPublicBooking === false` scope
 * leg for test 20(c): the request COMMITS, so zero readiness calls means the
 * predicate really excluded it rather than the request failing early.
 */
describe('5 — non-goal exclusions', () => {
  it('blocks cancel-and-replace when the original carries reserved customer-payment history', async () => {
    seedPolicy(ACTIVE_POLICY);
    seedChargeReady(true);
    const phone = freshPhone();
    const original = await seedExistingAppointment({
      phone,
      startTime: at(futureDate(61), '09:00'),
      endTime: at(futureDate(61), '10:00'),
    });
    await db.insert(schema.appointmentPaymentSchema).values({
      id: 'cpay_reschedule_review',
      salonId: SALON_ID,
      appointmentId: original,
      amountCents: 4500,
      method: 'online',
      recordedByType: 'system',
    });
    setClientSession(phone);
    const response = await postBooking({
      startTime: at(futureDate(61), '14:00').toISOString(),
      originalAppointmentId: original,
      expectedDepositFingerprint: 'deposit-v1:cad:2500',
    });

    expect(response.status).toBe(409);
    expect((await response.json()).error.code).toBe('CUSTOMER_PAYMENT_RECONCILIATION_REQUIRED');
    expect(await appointmentRows()).toHaveLength(1);
    expect((await appointmentRows())[0]?.status).toBe('confirmed');
    expect(await depositRows()).toHaveLength(0);
    expect(deposits.createDepositCheckoutSession).not.toHaveBeenCalled();
    expect(sendTransactionalEmailDetailed).not.toHaveBeenCalled();
  });

  it('(a) a reschedule at a deposits-ACTIVE salon takes no deposit and calls no provider', async () => {
    seedPolicy(ACTIVE_POLICY);
    seedChargeReady(true);
    const phone = freshPhone();
    const original = await seedExistingAppointment({
      phone,
      startTime: at(futureDate(61), '09:00'),
      endTime: at(futureDate(61), '10:00'),
    });
    setClientSession(phone);

    const response = await postBooking({
      startTime: at(futureDate(61), '14:00').toISOString(),
      originalAppointmentId: original,
      expectedDepositFingerprint: 'deposit-v1:cad:2500',
    });
    const body = await response.json();

    expect(response.status).toBe(201);
    expect(body.data.deposit).toBeUndefined();
    // The replacement carries the NORMAL ternary, not a hold.
    expect(body.data.appointment.status).toBe('confirmed');
    expect(await depositRows()).toHaveLength(0);
    expect(deposits.createDepositCheckoutSession).not.toHaveBeenCalled();
    // The scope leg proper: isNewPublicBooking is false on a committing request.
    expect(deposits.refreshAccountReadiness).not.toHaveBeenCalled();
  });
});

/**
 * §14 test 6 — THE RESCHEDULE FENCE.
 *
 * That branch inserts a NEW appointment id with request-derived services and
 * prices while the deposit stays bolted to the original by a composite FK, so
 * without the fence one paid deposit buys an unbounded chain of re-bookings at
 * arbitrary services and prices.
 */
describe('6 — the reschedule fence', () => {
  it.each([
    { label: 'paid', status: 'paid', refund: {} },
    {
      label: 'refunded after a failed refund',
      status: 'refunded',
      refund: {
        refundStatus: 'failed',
        refundStatusChangedAt: new Date(),
      },
    },
    {
      label: 'recently refunded inside the 30-day window',
      status: 'refunded',
      refund: {
        refundStatus: 'succeeded',
        refundedAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000),
        refundStatusChangedAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000),
      },
    },
    {
      label: 'waived after a payment landed and refund failed',
      status: 'waived',
      refund: {
        stripePaymentIntentId: 'pi_waived_failed',
        refundStatus: 'failed',
        refundStatusChangedAt: new Date(),
      },
    },
  ] as const)('$label on the original -> 409, nothing moves', async ({ status, refund }) => {
    seedPolicy(ACTIVE_POLICY);
    const phone = freshPhone();
    const original = await seedExistingAppointment({
      phone,
      startTime: at(futureDate(62), '09:00'),
      endTime: at(futureDate(62), '10:00'),
    });
    const depositId = await seedDepositFor(original, status, refund);
    setClientSession(phone);

    const response = await postBooking({
      startTime: at(futureDate(62), '15:00').toISOString(),
      originalAppointmentId: original,
    });
    const body = await response.json();

    expect(response.status).toBe(409);
    expect(body.error.code).toBe('DEPOSIT_LOCKED_RESCHEDULE');

    // The original is untouched, no replacement row exists, deposit untouched.
    const rows = await appointmentRows();

    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).toBe(original);
    expect(rows[0]!.status).toBe('confirmed');

    const [deposit] = await depositRows();

    expect(deposit!.id).toBe(depositId);
    expect(deposit!.status).toBe(status);
  });

  it.each([
    ['refund outside the 30-day window', 'refunded', {
      refundStatus: 'succeeded',
      refundedAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000),
      refundStatusChangedAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000),
    }],
    ['waiver refunded outside the 30-day window', 'waived', {
      stripePaymentIntentId: 'pi_waived_settled',
      refundStatus: 'succeeded',
      refundedAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000),
      refundStatusChangedAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000),
    }],
  ] as const)('allows a reschedule for a settled %s', async (_label, status, refund) => {
    seedPolicy(ACTIVE_POLICY);
    const phone = freshPhone();
    const original = await seedExistingAppointment({
      phone,
      startTime: at(futureDate(64), '09:00'),
      endTime: at(futureDate(64), '10:00'),
    });
    await seedDepositFor(original, status, refund);
    setClientSession(phone);

    const response = await postBooking({
      startTime: at(futureDate(64), '15:00').toISOString(),
      originalAppointmentId: original,
    });

    expect(response.status).toBe(201);

    const rows = await appointmentRows();

    expect(rows.find(row => row.id === original)?.status).toBe('cancelled');
    expect(rows).toHaveLength(2);
  });

  it('CONTROL: the same reschedule with no deposit row succeeds exactly as today', async () => {
    seedPolicy(ACTIVE_POLICY);
    const phone = freshPhone();
    const original = await seedExistingAppointment({
      phone,
      startTime: at(futureDate(63), '09:00'),
      endTime: at(futureDate(63), '10:00'),
    });
    await db.insert(schema.rewardSchema).values([
      {
        id: `reward_reschedule_decoy_${original}`,
        salonId: SALON_ID,
        clientPhone: phone,
        type: 'referral_referee',
        status: 'expired',
        discountType: 'fixed_amount',
        discountAmountCents: 1000,
      },
      {
        id: `reward_reschedule_exact_${original}`,
        salonId: SALON_ID,
        clientPhone: phone,
        type: 'referral_referee',
        discountType: 'fixed_amount',
        discountAmountCents: 1000,
        usedInAppointmentId: original,
      },
    ]);
    setClientSession(phone);

    const response = await postBooking({
      startTime: at(futureDate(63), '15:00').toISOString(),
      originalAppointmentId: original,
    });

    expect(response.status).toBe(201);

    const rows = await appointmentRows();
    const cancelled = rows.find(row => row.id === original);

    expect(cancelled!.status).toBe('cancelled');
    expect(cancelled!.cancelReason).toBe('rescheduled');
    expect(rows).toHaveLength(2);
    expect((await db.select().from(schema.rewardSchema)
      .where(eq(schema.rewardSchema.id, `reward_reschedule_exact_${original}`)))[0]?.usedInAppointmentId)
      .toBeNull();
    expect((await db.select().from(schema.rewardSchema)
      .where(eq(schema.rewardSchema.id, `reward_reschedule_decoy_${original}`)))[0]?.usedInAppointmentId)
      .toBeNull();
    expect((await db.select().from(schema.rewardSchema)
      .where(eq(schema.rewardSchema.id, `reward_reschedule_decoy_${original}`)))[0]?.status)
      .toBe('expired');
  });
});

/**
 * §14 test 27, the outside-the-branch leg.
 *
 * A STAFF member booking from the public confirm page at a deposits-ACTIVE
 * salon. The disclosure predicate is wider than the charge predicate, so they
 * were shown the deposit statement and will never be charged — this object is
 * the only correction that screen ever receives, and it must NEVER be omitted.
 */
describe('27 — outside the branch, policy active', () => {
  it('a staff booking carrying a fingerprint gets 201 with deposit { required:false }', async () => {
    seedPolicy(ACTIVE_POLICY);
    seedChargeReady(true);
    holder.staffSalonId = SALON_ID;

    const response = await postBooking({
      startTime: at(futureDate(64), '10:00').toISOString(),
      clientPhone: freshPhone(),
      clientName: 'Phone Booking',
      expectedDepositFingerprint: 'deposit-v1:cad:2500',
    });
    const body = await response.json();

    // No 409: the fingerprint is ignored entirely outside the branch, or every
    // owner-entered phone booking at a pilot salon would fail with a payments
    // error code.
    expect(response.status).toBe(201);
    expect(body.data.deposit).toEqual({ required: false });
    expect(await depositRows()).toHaveLength(0);
    expect(deposits.refreshAccountReadiness).not.toHaveBeenCalled();
  });
});

/**
 * §14 test 13 — CREATE-FAILURE TAXONOMY, through the route, on real rows.
 *
 * The asymmetry is the point. A DEFINITE rejection means Stripe decoded the
 * request and refused it, so the slot should come back immediately. A 429, a
 * concurrent idempotency_error or any 5xx must NEVER cancel: cancelling on a 429
 * destroys valid bookings during exactly the traffic spikes deposits exist for,
 * and a saved result — including a saved 500 — is replayed under the same key
 * for >= 24 h, so a payable session may exist that we cannot see.
 */
describe('13 — create-failure taxonomy', () => {
  beforeEach(() => {
    seedPolicy(ACTIVE_POLICY);
    seedChargeReady(true);
  });

  it('a DEFINITE rejection compensating-cancels and frees the slot immediately', async () => {
    deposits.createDepositCheckoutSession.mockResolvedValue({
      ok: false,
      failure: 'definite',
      error: new Error('expires_at is too soon'),
    });
    const slot = at(futureDate(65), '10:00').toISOString();
    setClientSession(freshPhone());

    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failed = await postBooking({
      startTime: slot,
      expectedDepositFingerprint: 'deposit-v1:cad:2500',
    });
    const failedBody = await failed.json();
    consoleError.mockRestore();

    expect(failed.status).toBe(502);
    expect(failedBody.error.code).toBe('DEPOSIT_CHECKOUT_FAILED');

    const [appointment] = await appointmentRows();

    expect(appointment!.status).toBe('cancelled');
    expect(appointment!.cancelReason).toBe('deposit_not_paid');
    expect(appointment!.canvasState).toBe('cancelled');

    const [deposit] = await depositRows();

    expect(deposit!.status).toBe('canceled');

    // ...and the slot really is re-bookable: the cancelled row no longer blocks.
    deposits.createDepositCheckoutSession.mockResolvedValue({
      ok: true,
      session: {
        id: 'cs_after_cancel',
        url: 'https://checkout.stripe.com/c/pay/cs_after_cancel',
        expires_at: 0,
        payment_intent: null,
      },
    });
    setClientSession(freshPhone());

    const rebooked = await postBooking({
      startTime: slot,
      expectedDepositFingerprint: 'deposit-v1:cad:2500',
    });

    expect(rebooked.status).toBe(201);
  });

  it.each([
    ['a 429 rate limit', 'ambiguous'],
    ['a concurrent idempotency_error', 'ambiguous'],
    ['a 500 from Stripe', 'ambiguous'],
  ])('%s leaves the hold STANDING and answers 503', async (_label, failure) => {
    deposits.createDepositCheckoutSession.mockResolvedValue({
      ok: false,
      failure,
      error: new Error(_label),
    });
    setClientSession(freshPhone());

    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const response = await postBooking({
      startTime: at(futureDate(66), '10:00').toISOString(),
      expectedDepositFingerprint: 'deposit-v1:cad:2500',
    });
    const body = await response.json();
    consoleError.mockRestore();

    expect(response.status).toBe(503);
    expect(body.error.code).toBe('DEPOSIT_CHECKOUT_UNAVAILABLE');

    // The hold SURVIVES. The reaper owns it from here.
    const [appointment] = await appointmentRows();

    expect(appointment!.status).toBe('awaiting_payment');

    const [deposit] = await depositRows();

    expect(deposit!.status).toBe('checkout_created');
  });
});

/**
 * §14 test 12 — LINEAGE / HOLD RE-ENTRY.
 *
 * A client sitting on a live hold already occupies a slot. The second booking
 * must be refused with the hold's own code, and refused EARLY — before the
 * technician advisory lock is taken — because that lock is transaction-scoped
 * and serialises every other booking for that technician behind it.
 *
 * The response carries the expiry and NOTHING else: no checkout URL and no
 * manage URL. This API authenticates by phone possession alone, so returning
 * either would hand an in-flight payment session to anyone who types the
 * victim's phone number.
 */
describe('12 — hold re-entry', () => {
  it('a second booking during a live hold is 409 DEPOSIT_HOLD_ACTIVE, before any advisory lock', async () => {
    seedPolicy(ACTIVE_POLICY);
    seedChargeReady(true);
    const phone = freshPhone();
    setClientSession(phone);

    const first = await postBooking({
      startTime: at(futureDate(80), '10:00').toISOString(),
      expectedDepositFingerprint: 'deposit-v1:cad:2500',
    });

    expect(first.status).toBe(201);

    guards.lockTechnicianAndAssertSlotFree.mockClear();

    // Same client, a DIFFERENT slot: the refusal is about the client's own live
    // hold, not about the technician's availability.
    const second = await postBooking({
      startTime: at(futureDate(81), '14:00').toISOString(),
      expectedDepositFingerprint: 'deposit-v1:cad:2500',
    });
    const body = await second.json();

    expect(second.status).toBe(409);
    expect(body.error.code).toBe('DEPOSIT_HOLD_ACTIVE');
    expect(body.error.details.holdExpiresAt).toEqual(expect.any(String));

    // No payment session and no manage link are handed out on a phone-only gate.
    expect(JSON.stringify(body)).not.toContain('checkout.stripe.com');
    expect(JSON.stringify(body)).not.toContain('manage');

    // Refused before the transaction-scoped advisory lock was ever taken.
    expect(guards.lockTechnicianAndAssertSlotFree).not.toHaveBeenCalled();

    // Exactly one hold exists; the second attempt created nothing.
    const holds = (await appointmentRows()).filter(row => row.status === 'awaiting_payment');

    expect(holds).toHaveLength(1);
    expect(await depositRows()).toHaveLength(1);
  });
});

/**
 * §14 test 10, the [P] COMPANION.
 *
 * The true [PG] concurrency leg needs CONCURRENCY_TEST_DATABASE_URL and is not
 * runnable here. What IS runnable — and is the property that matters for every
 * other salon on the platform — is that a hold OCCUPIES the slot: a later
 * booking against it is refused exactly as it would be against a 'pending' row.
 */
describe('10 [P] — a hold occupies the slot', () => {
  it('a NON-deposit booking against a held slot is refused', async () => {
    seedPolicy(ACTIVE_POLICY);
    seedChargeReady(true);
    const slot = at(futureDate(85), '10:00').toISOString();
    setClientSession(freshPhone());

    const held = await postBooking({
      startTime: slot,
      expectedDepositFingerprint: 'deposit-v1:cad:2500',
    });

    expect(held.status).toBe(201);

    // A different client, deposits now configuration-side OFF, same slot.
    seedPolicy({ active: false, reason: 'disabled', amountCents: 2500 });
    setClientSession(freshPhone());

    const blocked = await postBooking({ startTime: slot });
    const body = await blocked.json();

    expect(blocked.status).toBe(409);
    // Whether the in-transaction recheck or 0066's unique index wins the race,
    // the answer the client sees is the same.
    expect(body.error.code).toBe('TIME_CONFLICT');

    const holds = (await appointmentRows()).filter(row => row.status === 'awaiting_payment');

    expect(holds).toHaveLength(1);
  });
});

/**
 * L1 PR4 §14 — "current main wins" for deposits, applied literally: a
 * salon whose service is explicitly `confirmation_mode = 'request_approval'`
 * (dark-gated, unreachable for any real salon today — see
 * `requestApprovalReconciliation.server.ts`) must NOT have that activation
 * override an active deposit charge decision. A dedicated salon/service, so
 * this never touches the 53 tests above sharing `SALON_ID`/`SERVICE_ID`.
 */
describe('L1 PR4 §14 — deposit priority over explicit request-approval activation', () => {
  const RA_SALON_ID = 'salon_deposits_request_approval';
  const RA_SALON_SLUG = 'deposits-request-approval-salon';
  const RA_TECH_ID = 'tech_deposits_request_approval';
  const RA_SERVICE_ID = 'srv_deposits_request_approval';
  const RA_LOCATION_ID = 'loc_deposits_request_approval';

  beforeAll(async () => {
    await db.insert(schema.salonSchema).values({
      id: RA_SALON_ID,
      name: 'Request Approval Deposits Salon',
      slug: RA_SALON_SLUG,
      ownerEmail: 'owner-ra@example.com',
      settings: { bookingExperience: { policy: { enabled: false } } },
      // The dark L1 feature key, set directly on a FIXTURE salon only.
      features: { catalog: { variantsV1: false, addOnGroupsV1: false, bookingModesV1: true } },
    });
    await db.insert(schema.technicianSchema).values({
      id: RA_TECH_ID,
      salonId: RA_SALON_ID,
      name: 'Priya',
      weeklySchedule: FULL_WEEK,
    });
    await db.insert(schema.salonLocationSchema).values({
      id: RA_LOCATION_ID,
      salonId: RA_SALON_ID,
      name: 'Main',
      isPrimary: true,
      businessHours: {
        sunday: { open: '09:00', close: '19:00' },
        monday: { open: '09:00', close: '19:00' },
        tuesday: { open: '09:00', close: '19:00' },
        wednesday: { open: '09:00', close: '19:00' },
        thursday: { open: '09:00', close: '19:00' },
        friday: { open: '09:00', close: '19:00' },
        saturday: { open: '09:00', close: '19:00' },
      },
    });
    // `confirmationMode` set directly against the row — exactly how this
    // dark column can be populated today, with no owner editor (PR6).
    await db.insert(schema.serviceSchema).values({
      id: RA_SERVICE_ID,
      salonId: RA_SALON_ID,
      name: 'Ombré Request Set',
      category: 'manicure',
      price: 4500,
      durationMinutes: 60,
      confirmationMode: 'request_approval',
    });
    await db.insert(schema.technicianServicesSchema).values({
      technicianId: RA_TECH_ID,
      serviceId: RA_SERVICE_ID,
      enabled: true,
    });
  }, 30_000);

  async function postRequestApprovalBooking(body: Record<string, unknown>): Promise<Response> {
    const { resolveL1BookingAuthority } = await import('@/libs/l1BookingAuthority.server');
    const selection = await resolveL1BookingAuthority({ salonId: RA_SALON_ID, selection: { serviceId: RA_SERVICE_ID, technicianId: RA_TECH_ID, selectedAddOns: [] } });
    return POST(new Request('http://localhost/api/appointments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        salonSlug: RA_SALON_SLUG,
        baseServiceId: RA_SERVICE_ID,
        catalogAcknowledgment: { serviceId: RA_SERVICE_ID, resolutionFingerprint: selection!.fingerprint },
        technicianId: RA_TECH_ID,
        locationId: RA_LOCATION_ID,
        ...body,
      }),
    }));
  }

  it('an ACTIVE deposit policy wins: status is awaiting_payment, and the automatic confirmation choice is captured without a request expiry', async () => {
    seedPolicy(ACTIVE_POLICY);
    seedChargeReady(true);
    setClientSession(freshPhone());

    const response = await postRequestApprovalBooking({
      startTime: at(futureDate(30), '10:00').toISOString(),
      expectedDepositFingerprint: 'deposit-v1:cad:2500',
    });
    const body = await response.json();

    expect(response.status).toBe(201);
    expect(body.data.deposit?.required).toBe(true);

    const [row] = (await appointmentRows()).filter(r => r.salonId === RA_SALON_ID);

    expect(row?.status).toBe('awaiting_payment');
    expect(row?.requestExpiresAt).toBeNull();
    expect(row?.confirmationModeSnapshot).toBe('instant');
  });

  it('with NO active deposit policy, the same service/slot activates explicit request-approval: status pending, requestExpiresAt and confirmationModeSnapshot set', async () => {
    seedPolicy({ active: false, reason: 'disabled', amountCents: 2500 });
    setClientSession(freshPhone());

    const response = await postRequestApprovalBooking({
      startTime: at(futureDate(31), '10:00').toISOString(),
    });
    const body = await response.json();

    expect(response.status).toBe(201);
    expect(body.data.deposit).toBeUndefined();

    const [row] = (await appointmentRows())
      .filter(r => r.salonId === RA_SALON_ID)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

    expect(row?.status).toBe('pending');
    expect(row?.requestExpiresAt).not.toBeNull();
    expect(row?.confirmationModeSnapshot).toBe('request_approval');
  });
});
