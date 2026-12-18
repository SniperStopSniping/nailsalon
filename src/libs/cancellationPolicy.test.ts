import { describe, expect, it } from 'vitest';

import { cancellationPolicySchema, isSameDayCancellation, requiresCancellationDeposit, resolveCancellationPolicy } from './cancellationPolicy';

describe('salon cancellation policy', () => {
  it('only starts enabled at Isla and respects a saved opt-out', () => {
    const isla = 'd9c94cb9-3962-4918-9ee2-9730696296d4';

    expect(resolveCancellationPolicy(null, isla)).toEqual({ enabled: true, threshold: 2, amountCents: 2500 });
    expect(resolveCancellationPolicy({ cancellationPolicy: { enabled: false, threshold: 3, amountCents: 500 } }, isla).enabled).toBe(false);
    expect(resolveCancellationPolicy({}, 'isla-nail-studio').enabled).toBe(false);
    expect(resolveCancellationPolicy({ cancellationPolicy: { enabled: true, threshold: -1, amountCents: 500 } }, isla).enabled).toBe(false);
  });

  it.each([
    ['2026-12-19T05:01:00Z', '2026-12-19T04:59:00Z', 'America/Toronto', false],
    ['2026-12-19T05:01:00Z', '2026-12-19T04:59:00Z', 'America/Vancouver', true],
    ['2026-12-19T02:00:00Z', '2026-12-18T11:00:00Z', 'America/Toronto', true],
    ['2026-11-02T04:50:00Z', '2026-11-01T04:05:00Z', 'America/Toronto', true],
    ['2026-03-08T07:15:00Z', '2026-03-08T06:45:00Z', 'America/Toronto', true],
    ['2026-03-08T07:15:00Z', '2026-03-08T04:59:00Z', 'America/Toronto', false],
  ] as const)('compares calendar dates in %s, %s, %s', (start, cancelled, zone, expected) => {
    expect(isSameDayCancellation(new Date(start), new Date(cancelled), zone)).toBe(expected);
  });

  it('supports owner rules at, before and after a custom threshold', () => {
    const policy = cancellationPolicySchema.parse({ enabled: true, threshold: 3, amountCents: 1450 });

    expect(requiresCancellationDeposit(policy, 0, true)).toBe(true);
    expect(requiresCancellationDeposit(policy, 2, false)).toBe(false);
    expect(requiresCancellationDeposit(policy, 3, false)).toBe(true);
    expect(requiresCancellationDeposit(policy, 4, false)).toBe(true);
    expect(requiresCancellationDeposit({ ...policy, enabled: false }, 4, true)).toBe(false);

    for (const invalid of [{ amountCents: -1 }, { threshold: 0 }, { threshold: 1.2 }, { amountCents: 100001 }, { amountCents: 50.1 }]) {
      expect(cancellationPolicySchema.safeParse({ ...policy, ...invalid }).success).toBe(false);
    }
  });
});
