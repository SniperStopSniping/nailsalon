'use client';

import { ShieldCheck } from 'lucide-react';
import { useEffect, useState } from 'react';

import type { ClientCancellationHistory } from '@/libs/cancellationPolicy';
import { formatMoney } from '@/libs/formatMoney';

type Change = { action: 'remove' | 'require' } | { action: 'forgive'; appointmentId: string };

export function ClientCancellationControls({ salonSlug, clientId }: { salonSlug: string; clientId: string }) {
  const [history, setHistory] = useState<ClientCancellationHistory | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [retry, setRetry] = useState(0);
  const endpoint = `/api/admin/clients/${encodeURIComponent(clientId)}/cancellation-policy`;

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      setHistory(null);
      setError(null);
      try {
        const response = await fetch(`${endpoint}?salonSlug=${encodeURIComponent(salonSlug)}`, { signal: controller.signal, cache: 'no-store' });
        const body = await response.json();
        if (!response.ok || !body?.data?.history) {
          throw new Error('No history available');
        }
        if (!controller.signal.aborted) {
          setHistory(body.data.history);
        }
      } catch {
        if (!controller.signal.aborted) {
          setError('We couldn’t load the cancellation history.');
        }
      }
    }
    void load();
    return () => controller.abort();
  }, [endpoint, salonSlug, retry]);

  async function change(input: Change) {
    setSaving(true);
    setError(null);
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ salonSlug, ...input }),
      });
      const body = await response.json();
      if (!response.ok || !body?.data?.history) {
        setError(body?.error?.message || 'We couldn’t update this client. Please try again.');
        return;
      }
      setHistory(body.data.history);
      setRemoving(false);
    } catch {
      setError('Reopen the client profile to check whether your change was saved.');
    } finally {
      setSaving(false);
    }
  }

  if (!history) {
    return error
      ? (
          <div className="mb-4 text-sm" role="alert">
            {error}
            <button type="button" className="ml-2 min-h-11 font-medium underline" onClick={() => setRetry(value => value + 1)}>Try again</button>
          </div>
        )
      : <p className="mb-4 text-sm" role="status">Loading cancellation history…</p>;
  }

  const { policy, sameDayCount, noShowCount, depositRequired, manuallyRequired, events } = history;
  const required = depositRequired || manuallyRequired;
  const amount = formatMoney(policy.amountCents, 'CAD').replace(/\.00$/u, '');
  const active = events.filter(event => !event.forgiven);
  const actionStyle = 'min-h-11 rounded-full border border-[var(--owner-line)] px-4 text-sm font-semibold disabled:opacity-60';
  return (
    <section className="mb-4 rounded-2xl border border-[var(--owner-line)] bg-[var(--owner-surface)] p-4 text-[var(--owner-ink)]" data-testid="client-cancellation-policy" aria-label="Cancellation protection" aria-busy={saving}>
      <h3 className="flex items-center gap-2 text-[15px] font-semibold">
        <ShieldCheck className="size-5 shrink-0 text-[var(--owner-accent)]" aria-hidden="true" />
        Cancellation protection
      </h3>
      <dl className="mt-3 grid grid-cols-2 gap-3 rounded-2xl bg-[var(--owner-blush)] p-3 text-[var(--owner-muted)]">
        <div className="flex flex-col justify-between">
          <dt className="text-xs leading-4">Same-day cancellations</dt>
          <dd className="mt-1 text-2xl font-medium text-[var(--owner-ink)]">{sameDayCount}</dd>
        </div>
        <div className="flex flex-col justify-between border-l border-[var(--owner-line)] pl-3">
          <dt className="text-xs leading-4">No-shows</dt>
          <dd className="mt-1 text-2xl font-medium text-[var(--owner-ink)]">{noShowCount}</dd>
        </div>
      </dl>
      <p role="status" className="mt-4 text-sm font-semibold text-[var(--owner-accent)]">
        {!policy.enabled ? 'Policy off' : depositRequired ? `${amount} deposit required` : 'No cancellation deposit required'}
      </p>
      <p className="mt-1 text-sm leading-5 text-[var(--owner-muted)]">
        {!policy.enabled
          ? 'Enable cancellation protection in Booking Rules & Policies to require a deposit.'
          : manuallyRequired
            ? 'Set by the owner. The non-refundable deposit goes toward each service.'
            : `A ${amount} non-refundable deposit applies after ${policy.threshold} same-day ${policy.threshold === 1 ? 'cancellation' : 'cancellations'}. No-shows are reviewed separately.`}
      </p>
      {(required || policy.enabled) && (
        <div className="mt-3">
          {removing
            ? (
                <div className="space-y-2 text-sm">
                  <p>{sameDayCount ? 'Remove this requirement and forgive all active cancellations? Booking blocks and other deposit rules stay in place.' : 'Remove the owner’s deposit requirement? Other booking rules stay in place.'}</p>
                  <div className="flex flex-wrap gap-2">
                    <button type="button" className={actionStyle} disabled={saving} onClick={() => void change({ action: 'remove' })}>Yes, remove</button>
                    <button type="button" className="min-h-11 px-3 font-medium" disabled={saving} onClick={() => setRemoving(false)}>Keep it</button>
                  </div>
                </div>
              )
            : required
              ? <button type="button" className={actionStyle} disabled={saving} onClick={() => setRemoving(true)}>Remove requirement</button>
              : <button type="button" className={`${actionStyle} bg-[var(--owner-accent)] text-white`} disabled={saving} onClick={() => void change({ action: 'require' })}>{`Require ${amount} deposit`}</button>}
        </div>
      )}
      {active.length > 0 && (
        <div className="mt-4">
          <h4 className="mb-1 text-xs font-semibold uppercase tracking-wide text-[var(--owner-muted)]">Same-day cancellations</h4>
          {active.map((event) => {
            const date = new Intl.DateTimeFormat('en-CA', { timeZone: event.timeZone, dateStyle: 'medium', timeStyle: 'short' }).format(new Date(event.startTime));
            return (
              <div key={event.appointmentId} className="flex items-center justify-between gap-2 border-t border-[var(--owner-line)] text-[13px]">
                <span>{date}</span>
                <button type="button" className="min-h-11 font-semibold text-[var(--owner-accent)] underline underline-offset-2" aria-label={`Forgive cancellation on ${date}`} disabled={saving || removing} onClick={() => void change({ action: 'forgive', appointmentId: event.appointmentId })}>Forgive</button>
              </div>
            );
          })}
        </div>
      )}
      {error && <p className="mt-2 text-sm text-red-700" role="alert">{error}</p>}
    </section>
  );
}
