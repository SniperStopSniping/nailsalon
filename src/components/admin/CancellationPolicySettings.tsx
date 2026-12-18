'use client';

import { AlertCircle, Check, Loader2, ShieldCheck } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import type { CancellationPolicy as Policy } from '@/libs/cancellationPolicy';

const DEFAULT_POLICY: Policy = { enabled: true, threshold: 2, amountCents: 2500 };

export function CancellationPolicySettings({ salonSlug }: { salonSlug: string }) {
  const [policy, setPolicy] = useState<Policy>(DEFAULT_POLICY);
  const [amountInput, setAmountInput] = useState('25.00');
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestRef = useRef(0);
  async function load() {
    const requestId = ++requestRef.current;
    setLoaded(false);
    setLoading(true);
    setError(null);
    try {
      const response = await fetch(`/api/admin/cancellation-policy?salonSlug=${encodeURIComponent(salonSlug)}`);
      const body = await response.json();
      if (!response.ok || !body?.data?.policy) {
        throw new Error(body?.error?.message || 'Could not load cancellation policy.');
      }
      if (requestId === requestRef.current && body?.data?.policy) {
        setPolicy(body.data.policy);
        setAmountInput((body.data.policy.amountCents / 100).toFixed(2));
        setLoaded(true);
      }
    } catch (cause) {
      if (requestId === requestRef.current) {
        setError(cause instanceof Error ? cause.message : 'Could not load cancellation policy.');
      }
    } finally {
      if (requestId === requestRef.current) {
        setLoading(false);
      }
    }
  }
  useEffect(() => {
    void load();
    /* Loading is intentionally keyed only by tenant. */
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [salonSlug]);
  /*
   * Keep the raw amount separate from the validated cents value. Mobile number
   * inputs must allow clearing and replacing the value without snapping back.
   */
  const parsedAmount = Number(amountInput);
  const amountValid = /^\d+(?:\.\d{1,2})?$/u.test(amountInput) && Number.isFinite(parsedAmount) && parsedAmount >= 0.5 && parsedAmount <= 1000;

  async function save() {
    if (!amountValid) {
      setError('Enter a deposit between $0.50 and $1,000.00.');
      return;
    }
    const nextPolicy = { ...policy, amountCents: Math.round(parsedAmount * 100) };
    setSaving(true);
    setSaved(false);
    setError(null);
    try {
      const response = await fetch('/api/admin/cancellation-policy', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ salonSlug, cancellationPolicy: nextPolicy }) });
      const body = await response.json().catch(() => null);
      if (!response.ok || !body?.data?.policy) {
        throw new Error(body?.error?.message || 'Could not save cancellation policy.');
      }
      if (body?.data?.policy) {
        setPolicy(body.data.policy);
        setAmountInput((body.data.policy.amountCents / 100).toFixed(2));
      }
      setSaved(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not save cancellation policy.');
    } finally {
      setSaving(false);
    }
  }

  if (loading) {
    return (
      <div className="flex items-center gap-2 p-4 text-sm text-[var(--owner-muted)]">
        <Loader2 className="size-4 animate-spin" />
        {' '}
        Loading cancellation policy…
      </div>
    );
  }
  if (error && !loaded) {
    return (
      <div className="space-y-3 p-4" data-testid="cancellation-policy-settings">
        <p role="alert" className="flex items-center gap-2 text-sm text-red-700">
          <AlertCircle className="size-4" />
          {error}
        </p>
        <button type="button" onClick={() => void load()} className="min-h-11 rounded-full bg-[var(--owner-accent)] px-4 py-2 text-sm font-semibold text-white">Try again</button>
      </div>
    );
  }
  return (
    <div className="space-y-5 p-4" data-testid="cancellation-policy-settings">
      <div className="rounded-2xl border border-[var(--owner-line)] bg-[var(--owner-blush)] p-4">
        <div className="flex gap-3">
          <ShieldCheck className="mt-0.5 size-5 shrink-0 text-[var(--owner-accent)]" />
          <div>
            <p className="font-semibold text-[var(--owner-ink)]">How deposits work</p>
            <p className="mt-1 text-sm leading-6 text-[var(--owner-muted)]">Only client cancellations on the appointment date count, in your salon’s time zone. The non-refundable deposit goes toward the service total.</p>
            <p className="mt-2 text-sm leading-6 text-[var(--owner-muted)]">Online deposits require an active Stripe connection. If payments are unavailable, clients who need a deposit can’t confirm a booking online.</p>
          </div>
        </div>
      </div>
      <label className="flex items-center justify-between gap-4 rounded-2xl border border-[var(--owner-line)] bg-[var(--owner-surface)] p-4">
        <span>
          <span className="block font-semibold text-[var(--owner-ink)]">Require a deposit after repeated same-day cancellations</span>
          <span className="mt-1 block text-sm text-[var(--owner-muted)]">After a no-show, you decide whether to require a deposit or block future bookings in Clients.</span>
        </span>
        <input
          aria-label="Enable cancellation deposit policy"
          type="checkbox"
          disabled={saving}
          checked={policy.enabled}
          onChange={(event) => {
            setSaved(false);
            setPolicy({ ...policy, enabled: event.target.checked });
          }}
          className="size-5 accent-[var(--owner-accent)]"
        />
      </label>
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="flex flex-col gap-1.5">
          <span className="text-xs font-semibold uppercase tracking-wide text-[var(--owner-muted)]">Same-day cancellations before deposit</span>
          <select
            aria-label="Cancellation threshold"
            disabled={saving}
            value={policy.threshold}
            onChange={(event) => {
              setSaved(false);
              setPolicy({ ...policy, threshold: Number(event.target.value) });
            }}
            className="h-12 rounded-2xl border border-[var(--owner-line)] bg-[var(--owner-surface)] px-3 text-base text-[var(--owner-ink)]"
          >
            <option value={1}>1 cancellation</option>
            <option value={2}>2 cancellations</option>
            <option value={3}>3 cancellations</option>
            <option value={4}>4 cancellations</option>
            <option value={5}>5 cancellations</option>
            <option value={6}>6 cancellations</option>
            <option value={7}>7 cancellations</option>
            <option value={8}>8 cancellations</option>
            <option value={9}>9 cancellations</option>
            <option value={10}>10 cancellations</option>
          </select>
        </label>
        <label className="flex flex-col gap-1.5">
          <span className="text-xs font-semibold uppercase tracking-wide text-[var(--owner-muted)]">Deposit amount</span>
          <div className="relative">
            <span className="pointer-events-none absolute inset-y-0 left-3 flex items-center text-[var(--owner-muted)]">$</span>
            <input
              aria-label="Cancellation deposit amount"
              disabled={saving}
              type="number"
              min={0.5}
              max={1000}
              inputMode="decimal"
              step={0.01}
              value={amountInput}
              onChange={(event) => {
                setAmountInput(event.target.value);
                setSaved(false);
                setError(null);
              }}
              className="h-12 w-full rounded-2xl border border-[var(--owner-line)] bg-[var(--owner-surface)] pl-8 pr-3 text-base text-[var(--owner-ink)]"
            />
          </div>
        </label>
      </div>
      {!amountValid && <p role="alert" className="text-sm text-red-700">Enter a deposit between $0.50 and $1,000.00 with up to two decimal places.</p>}
      <div className="flex items-center justify-between gap-3 border-t border-[var(--owner-line)] pt-4">
        <p className="text-xs text-[var(--owner-muted)]">No extra texts are sent.</p>
        <button type="button" onClick={() => void save()} disabled={saving || !amountValid} className="inline-flex min-h-11 shrink-0 items-center gap-2 rounded-full bg-[var(--owner-accent)] px-4 py-2 text-sm font-semibold text-white disabled:opacity-60">
          {saving ? <Loader2 className="size-4 animate-spin" /> : saved ? <Check className="size-4" /> : null}
          {saving ? 'Saving…' : saved ? 'Saved' : 'Save policy'}
        </button>
      </div>
      {error && (
        <p role="alert" className="flex items-center gap-2 text-sm text-red-700">
          <AlertCircle className="size-4" />
          {error}
        </p>
      )}
    </div>
  );
}
