import 'server-only';

import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';

import { resolveBookingConfigFromSettings } from '@/libs/bookingConfig.shared';
import {
  type CancellationPolicy,
  type CancellationView,
  type ClientCancellationHistory,
  isSameDayCancellation,
  requiresCancellationDeposit,
  resolveCancellationPolicy,
} from '@/libs/cancellationPolicy';
import type { DatabaseSessionHandle } from '@/libs/DB';
import type { DepositsTransactionHandle } from '@/libs/deposits/depositsTransaction';
import {
  appointmentAuditLogSchema as log,
  appointmentSchema as visit,
  auditLogSchema,
  salonClientSchema as client,
  salonSchema,
} from '@/models/Schema';
import type { SalonSettings } from '@/types/salonPolicy';

type ReadHandle = Pick<DatabaseSessionHandle, 'select' | 'execute'>;
type Identity = { salonId: string; clientId: string };
type Event = ClientCancellationHistory['events'][number];
type Visit = Pick<typeof visit.$inferSelect, 'id' | 'salonId' | 'salonClientId' | 'startTime' | 'invoiceCurrency' | 'canvasStateUpdatedAt'>;

export class CancellationPolicyError extends Error {
  constructor(readonly code: 'CLIENT_NOT_FOUND' | 'EVENT_NOT_FOUND' | 'POLICY_DISABLED') {
    super(code);
    this.name = 'CancellationPolicyError';
  }
}

async function terminal(handle: ReadHandle, input: Identity, lock: boolean) {
  const lifecycle = await import('@/libs/clientLifecycleStabilization');
  try {
    const resolve = lock ? lifecycle.lockTerminalSalonClientWithHandle : lifecycle.resolveTerminalSalonClientWithHandle;
    return await resolve(handle, { ...input, allowArchived: true });
  } catch (error) {
    if (error instanceof lifecycle.ClientLifecycleStabilizationError && error.code === 'CLIENT_NOT_FOUND') {
      throw new CancellationPolicyError('CLIENT_NOT_FOUND');
    }
    throw error;
  }
}

async function currentSettings(handle: ReadHandle, salonId: string) {
  const [salon] = await handle.select({ settings: salonSchema.settings }).from(salonSchema)
    .where(eq(salonSchema.id, salonId)).limit(1);
  if (!salon) {
    throw new CancellationPolicyError('CLIENT_NOT_FOUND');
  }
  return salon.settings;
}

// The transition version is stamped on the appointment and in its immutable
// audit entry together. Reopening the booking invalidates that occurrence,
// even if a staff member subsequently cancels it with the same reason.
function occurrenceId(appointmentId: string, version: Date) {
  return `client-cancellation:${appointmentId}:${version.getTime()}`;
}

async function history(handle: ReadHandle, input: Identity, policy: CancellationPolicy) {
  const { getSalonClientLineageIdsWithHandle } = await import('@/libs/clientLifecycleStabilization');
  const lineage = await getSalonClientLineageIdsWithHandle(handle, {
    salonId: input.salonId,
    terminalClientId: input.clientId,
  });
  const [profile] = await handle.select({ flags: client.adminFlags }).from(client)
    .where(and(eq(client.salonId, input.salonId), eq(client.id, input.clientId))).limit(1);
  if (!profile || !lineage.length) {
    throw new CancellationPolicyError('CLIENT_NOT_FOUND');
  }
  const rows = await handle.select({
    id: visit.id,
    status: visit.status,
    version: visit.canvasStateUpdatedAt,
    evidence: log.newValue,
    eventId: log.id,
  }).from(visit).leftJoin(log, and(
    eq(log.salonId, visit.salonId),
    eq(log.appointmentId, visit.id),
    inArray(log.action, ['client_cancellation', 'cancellation_forgiven']),
  )).where(and(
    eq(visit.salonId, input.salonId),
    inArray(visit.salonClientId, lineage),
    inArray(visit.status, ['cancelled', 'no_show']),
    isNull(visit.deletedAt),
  )).orderBy(desc(visit.canvasStateUpdatedAt));
  const forgiven = new Set(rows.map(row => row.evidence?.forgivenEventId).filter(Boolean));
  const noShows = new Set<string>();
  const events: Event[] = [];
  const occurrenceIds = new Map<string, string>();
  for (const row of rows) {
    if (row.status === 'no_show') {
      noShows.add(row.id);
      continue;
    }
    const data = row.evidence;
    if (!row.version || row.eventId !== occurrenceId(row.id, row.version) || data?.sameDay !== true
      || typeof data.startTime !== 'string' || typeof data.cancelledAt !== 'string' || typeof data.timeZone !== 'string') {
      continue;
    }
    occurrenceIds.set(row.id, row.eventId);
    events.push({
      appointmentId: row.id,
      startTime: data.startTime,
      cancelledAt: data.cancelledAt,
      timeZone: data.timeZone,
      forgiven: forgiven.has(row.eventId),
    });
  }
  const manuallyRequired = profile.flags?.cancellationDepositRequired === true;
  const sameDayCount = events.filter(event => !event.forgiven).length;
  const summary: ClientCancellationHistory = {
    policy,
    sameDayCount,
    noShowCount: noShows.size,
    manuallyRequired,
    depositRequired: requiresCancellationDeposit(policy, sameDayCount, manuallyRequired),
    events,
  };
  return { summary, occurrenceIds };
}

export async function getClientCancellationHistory(handle: ReadHandle, input: Identity) {
  const { id } = await terminal(handle, input, false);
  const policy = resolveCancellationPolicy(await currentSettings(handle, input.salonId), input.salonId);
  return (await history(handle, { ...input, clientId: id }, policy)).summary;
}

async function updateCount(tx: DepositsTransactionHandle, input: Identity, summary: ClientCancellationHistory) {
  const latest = summary.events.find(event => !event.forgiven);
  await tx.update(client).set({
    lateCancelCount: summary.sameDayCount,
    lastLateCancelAt: latest ? new Date(latest.cancelledAt) : null,
  }).where(and(eq(client.salonId, input.salonId), eq(client.id, input.clientId)));
}

export async function changeClientCancellationPolicy(tx: DepositsTransactionHandle, input: Identity & {
  actorId: string;
  action: 'require' | 'remove' | 'forgive';
  appointmentId?: string;
}) {
  const { id } = await terminal(tx, input, true);
  const identity = { clientId: id, salonId: input.salonId };
  const policy = resolveCancellationPolicy(await currentSettings(tx, input.salonId), input.salonId);
  const { summary, occurrenceIds } = await history(tx, identity, policy);
  if (input.action === 'require' && !policy.enabled) {
    throw new CancellationPolicyError('POLICY_DISABLED');
  }
  if (input.action === 'forgive' && !occurrenceIds.has(input.appointmentId ?? '')) {
    throw new CancellationPolicyError('EVENT_NOT_FOUND');
  }
  const forgiven = summary.events.filter(event => !event.forgiven && (
    input.action === 'remove' || (input.action === 'forgive' && event.appointmentId === input.appointmentId)
  ));
  if (forgiven.length) {
    await tx.insert(log).values(forgiven.map((event) => {
      const forgivenEventId = occurrenceIds.get(event.appointmentId)!;
      return {
        id: `forgive:${forgivenEventId}`,
        salonId: input.salonId,
        appointmentId: event.appointmentId,
        action: 'cancellation_forgiven',
        performedByRole: 'admin',
        performedBy: input.actorId,
        newValue: { forgivenEventId },
      };
    })).onConflictDoNothing({ target: log.id });
  }
  if (input.action !== 'forgive') {
    await tx.update(client).set({
      adminFlags: sql`jsonb_set(coalesce(${client.adminFlags}, '{}'::jsonb), '{cancellationDepositRequired}', to_jsonb(${input.action === 'require'}::boolean))`,
    }).where(and(eq(client.salonId, input.salonId), eq(client.id, id)));
  }
  const after = (await history(tx, identity, policy)).summary;
  await updateCount(tx, identity, after);
  await tx.insert(auditLogSchema).values({
    id: crypto.randomUUID(),
    salonId: input.salonId,
    actorType: 'admin',
    actorId: input.actorId,
    action: 'client_cancellation_policy_changed',
    entityType: 'salon_client',
    entityId: id,
    metadata: {
      action: input.action,
      affectedAppointments: forgiven.map(event => event.appointmentId),
      previouslyRequired: summary.depositRequired,
      depositRequired: after.depositRequired,
    },
  });
  return after;
}

export async function resolveCancellationDepositRequirement(input: {
  salonId: string;
  settings: unknown;
  phone?: string | null;
  clientId?: string | null;
  handle?: ReadHandle;
}): Promise<number | null> {
  const policy = resolveCancellationPolicy(input.settings, input.salonId);
  if (!policy.enabled || (!input.clientId && !input.phone)) {
    return null;
  }
  const handle = input.handle ?? (await import('@/libs/DB')).db;
  const { resolveOperationalSalonClientByPhoneWithHandle } = await import('@/libs/clientLifecycleStabilization');
  const profile = input.clientId
    ? await terminal(handle, { salonId: input.salonId, clientId: input.clientId }, false)
    : await resolveOperationalSalonClientByPhoneWithHandle(handle, { salonId: input.salonId, phone: input.phone!, allowArchived: true });
  if (!profile) {
    return null;
  }
  const { summary } = await history(handle, { salonId: input.salonId, clientId: profile.id }, policy);
  return summary.depositRequired ? policy.amountCents : null;
}

// Bind the agreed terms to one hold at creation. Later settings changes,
// waivers or a replacement deposit cannot convert ordinary money to retained money.
export async function recordNonRefundableDeposit(tx: DepositsTransactionHandle, input: {
  salonId: string;
  appointmentId: string;
  depositId: string;
}) {
  await tx.insert(log).values({
    id: `policy-deposit:${input.depositId}`,
    salonId: input.salonId,
    appointmentId: input.appointmentId,
    action: 'cancellation_deposit_disclosed',
    performedBy: 'system',
    performedByRole: 'system',
    newValue: { depositId: input.depositId, nonRefundable: true },
  });
}

async function paidPolicyDeposit(handle: ReadHandle, salonId: string, appointmentId: string) {
  const terms = await handle.select({ id: log.id }).from(log).where(and(
    eq(log.salonId, salonId),
    eq(log.appointmentId, appointmentId),
    eq(log.action, 'cancellation_deposit_disclosed'),
  ));
  if (!terms.length) {
    return undefined;
  }
  // Consult the same tenant-scoped deposit reader as the service credit
  // and forfeiture paths. A replacement hold does not inherit these terms.
  const { loadAppointmentDepositCreditRows } = await import('@/libs/depositCredit.server');
  const deposits = await loadAppointmentDepositCreditRows({ salonId, appointmentId, database: handle });
  return deposits.find(row =>
    row.status === 'paid' && !row.refundedAt && terms.some(term => term.id === `policy-deposit:${row.id}`),
  )?.id;
}

export async function getCancellationView(input: {
  salonId: string;
  settings: unknown;
  appointment: Pick<Visit, 'id' | 'startTime'> & Partial<Pick<Visit, 'salonClientId' | 'canvasStateUpdatedAt'>> & { status: string; cancelReason?: string | null };
  timeZone: string;
}, handle?: ReadHandle): Promise<CancellationView> {
  const database = handle ?? (await import('@/libs/DB')).db;
  const { appointment, salonId } = input;
  const policy = resolveCancellationPolicy(input.settings, salonId);
  const active = ['pending', 'confirmed'].includes(appointment.status);
  const view: CancellationView = {
    policy,
    sameDay: active && isSameDayCancellation(appointment.startTime, new Date(), input.timeZone),
    sameDayCount: 0,
    clientCancelled: false,
    depositRequired: false,
    nonRefundableDeposit: false,
  };
  if (!active && appointment.status !== 'cancelled') {
    return view;
  }
  view.nonRefundableDeposit = Boolean(await paidPolicyDeposit(database, salonId, appointment.id));
  if (!active && appointment.canvasStateUpdatedAt) {
    const [entry] = await database.select({ id: log.id }).from(log).where(and(
      eq(log.salonId, salonId),
      eq(log.appointmentId, appointment.id),
      eq(log.id, occurrenceId(appointment.id, appointment.canvasStateUpdatedAt)),
      eq(log.performedByRole, 'client'),
    )).limit(1);
    view.clientCancelled = Boolean(entry);
  }
  if (!policy.enabled || !appointment.salonClientId || (!active && !view.clientCancelled)) {
    return view;
  }
  const profile = await terminal(database, { salonId, clientId: appointment.salonClientId }, false);
  const { summary } = await history(database, { salonId, clientId: profile.id }, policy);
  const event = summary.events.find(item => item.appointmentId === appointment.id && !item.forgiven);
  if (!active && !event) {
    return view;
  }
  const count = event
    ? summary.events.filter(item => !item.forgiven && item.cancelledAt <= event.cancelledAt).length
    : summary.sameDayCount;
  view.sameDay = active ? view.sameDay : Boolean(event);
  view.sameDayCount = Math.min(count, policy.threshold);
  view.depositRequired = summary.depositRequired && (active || summary.manuallyRequired || count >= policy.threshold);
  return view;
}

// Called only after a successful, authenticated client transition. Neither a
// request's reason string nor a mutable updated_at can create a policy event.
export async function recordClientCancellation(tx: DepositsTransactionHandle, appointment: Visit, cancelledAt: Date) {
  const { salonId, id: appointmentId, salonClientId, canvasStateUpdatedAt } = appointment;
  if (!canvasStateUpdatedAt) {
    throw new Error('Missing client cancellation transition version');
  }
  const settings = await currentSettings(tx, salonId);
  const timeZone = resolveBookingConfigFromSettings(settings as SalonSettings | null).timezone;
  const policy = resolveCancellationPolicy(settings, salonId);
  const sameDay = policy.enabled && isSameDayCancellation(appointment.startTime, cancelledAt, timeZone);
  await tx.insert(log).values({
    id: occurrenceId(appointmentId, canvasStateUpdatedAt),
    salonId,
    appointmentId,
    action: 'client_cancellation',
    performedBy: 'client',
    performedByRole: 'client',
    newValue: { sameDay, timeZone, startTime: appointment.startTime.toISOString(), cancelledAt: cancelledAt.toISOString() },
  }).onConflictDoNothing({ target: log.id });

  const depositId = await paidPolicyDeposit(tx, salonId, appointmentId);
  if (depositId) {
    const { forfeitAppointmentDepositInTx } = await import('@/libs/deposits/depositForfeiture');
    await forfeitAppointmentDepositInTx({
      tx,
      salonId,
      appointmentId,
      appointmentLockHeld: true,
      invoiceCurrency: appointment.invoiceCurrency,
      forfeitedAt: cancelledAt,
      cancellationPolicyDepositId: depositId,
    });
  }
  let sameDayCount = 0;
  let depositRequired = false;
  if (sameDay && salonClientId) {
    const profile = await terminal(tx, { salonId, clientId: salonClientId }, false);
    const identity = { salonId, clientId: profile.id };
    const { summary } = await history(tx, identity, policy);
    await updateCount(tx, identity, summary);
    sameDayCount = Math.min(summary.sameDayCount, policy.threshold);
    depositRequired = summary.depositRequired;
  }
  return {
    policy,
    sameDay: sameDay && Boolean(salonClientId),
    nonRefundableDeposit: Boolean(depositId),
    sameDayCount,
    depositRequired,
    clientCancelled: true,
  } satisfies CancellationView;
}
