import { z } from 'zod';

import { getDateKeyInTimeZone } from '@/libs/timeZone';

export const cancellationPolicySchema = z.object({
  enabled: z.boolean(),
  threshold: z.number().int().min(1).max(10),
  amountCents: z.number().int().min(50).max(100_000),
}).strict();

export type CancellationPolicy = z.infer<typeof cancellationPolicySchema>;

export type ClientCancellationHistory = {
  policy: CancellationPolicy;
  sameDayCount: number;
  noShowCount: number;
  manuallyRequired: boolean;
  depositRequired: boolean;
  events: Array<{
    appointmentId: string;
    startTime: string;
    cancelledAt: string;
    timeZone: string;
    forgiven: boolean;
  }>;
};

// The private booking page gets a bounded summary, never another visit's
// details, staff decisions, or the client's no-show history.
export type CancellationView = {
  policy: CancellationPolicy;
  sameDay: boolean;
  sameDayCount: number;
  depositRequired: boolean;
  clientCancelled: boolean;
  nonRefundableDeposit: boolean;
};

// Immutable tenant identity, not a name or transferable public slug. A saved
// owner choice (including an explicit opt-out) always takes precedence.
const ISLA_NAIL_STUDIO_ID = 'd9c94cb9-3962-4918-9ee2-9730696296d4';

export function resolveCancellationPolicy(settings: unknown, salonId: string): CancellationPolicy {
  const raw = (settings as { cancellationPolicy?: unknown } | null)?.cancellationPolicy;
  const parsed = cancellationPolicySchema.safeParse(raw);
  if (parsed.success) {
    return parsed.data;
  }
  return {
    enabled: raw === undefined && salonId === ISLA_NAIL_STUDIO_ID,
    threshold: 2,
    amountCents: 2500,
  };
}

export function isSameDayCancellation(startTime: Date, cancelledAt: Date, timeZone: string) {
  return getDateKeyInTimeZone(startTime, timeZone) === getDateKeyInTimeZone(cancelledAt, timeZone);
}

export function requiresCancellationDeposit(policy: CancellationPolicy, sameDayCount: number, manuallyRequired: boolean) {
  return policy.enabled && (manuallyRequired || sameDayCount >= policy.threshold);
}
