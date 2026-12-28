'use client';

import { Phone, X } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useRef, useState } from 'react';
import { flushSync } from 'react-dom';

import { NoShowReviewRequest } from '@/components/appointments/NoShowReviewRequest';
import styles from '@/components/customer-booking/customer-booking.module.css';

const advanceCopy = 'Thanks for letting us know in advance. This gives us time to offer your spot to someone else. 🤍';
const shortNoticeCopy = 'We completely understand that life happens and plans can change. Giving us as much notice as possible helps your nail tech fill the appointment and avoid losing income. We really appreciate your consideration. 🤍';
const depositCopy = 'While occasional cancellations are completely understandable, repeated last-minute cancellations may require a deposit for future bookings.';

function cancellationMessage(startTimeMs: number) {
  const remainingMs = startTimeMs - Date.now();
  if (remainingMs <= 0) {
    return { copy: 'We understand that plans can change.', deposit: null };
  }
  if (remainingMs <= 24 * 60 * 60 * 1000) {
    return { copy: shortNoticeCopy, deposit: depositCopy };
  }
  return { copy: advanceCopy, deposit: null };
}

type ManageAppointmentActionsProps = {
  token: string;
  rescheduleUrl: string;
  appointmentStatus?: string;
  isActive: boolean;
  salonPhone?: string | null;
  cancellationNotice?: { salonName: string; startTimeMs: number; when: string };
};

/**
 * S7 (Stage 1) — contact projection.
 *
 * The salon email address was REMOVED from this component's props. A capability
 * token proves the holder booked an appointment; it does not carry any owner
 * decision to publish a salon email address, and no ratified appointment
 * contract requires one to manage a booking (cancel and reschedule both go
 * through the token API). No public-email preference exists to consult, and
 * Stage 1 does not invent one, so the address is simply not serialized.
 *
 * `salonPhone` is retained but is now redacted UPSTREAM through the shared
 * public-salon-phone resolver — the same global booking-only and location-mode
 * gates used by public booking and find-booking surfaces. The optional call
 * action is omitted when the salon has hidden its phone; cancellation and
 * rescheduling remain available directly through the appointment link.
 */
export function ManageAppointmentActions({ token, rescheduleUrl, appointmentStatus, cancellationNotice, isActive, salonPhone }: ManageAppointmentActionsProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const router = useRouter();
  const [message, setMessage] = useState<ReturnType<typeof cancellationMessage> | null>(null);
  const [status, setStatus] = useState<'idle' | 'working' | 'cancelled' | 'error'>(appointmentStatus ? appointmentStatus === 'cancelled' ? 'cancelled' : 'idle' : isActive ? 'idle' : 'cancelled');
  function requestCancellation() {
    const notice = cancellationNotice && cancellationMessage(cancellationNotice.startTimeMs);
    if (notice && dialog.current?.showModal) {
      // Make the current description available before the browser announces the dialog.
      flushSync(() => setMessage(notice));
      dialog.current.showModal();
      return;
    }
    const question = 'Cancel this appointment?';
    if (window.confirm(notice ? [question, notice.copy, notice.deposit].filter(Boolean).join('\n\n') : question)) {
      void cancel();
    }
  }

  async function cancel() {
    dialog.current?.close?.();
    setStatus('working');
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);
    try {
      const response = await fetch(`/api/public/appointments/manage/${encodeURIComponent(token)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'cancel', reason: 'client_request' }),
        signal: controller.signal,
      });
      setStatus(response.ok ? 'cancelled' : 'error');
      if (response.ok) {
        router.refresh();
      }
    } catch {
      // A lost response cannot tell us whether the server committed the change.
      // Keep recovery available without presenting an unverified cancellation.
      setStatus('error');
    } finally {
      clearTimeout(timeout);
    }
  }
  if (status === 'cancelled') {
    return <div role="status" className={styles.notice}>This appointment is cancelled.</div>;
  }
  if (appointmentStatus === 'no_show') {
    return <NoShowReviewRequest token={token} />;
  }
  if (!isActive && appointmentStatus) {
    const label = appointmentStatus === 'completed' ? 'This appointment is completed.' : appointmentStatus === 'in_progress' ? 'Your appointment is in progress.' : 'This appointment is awaiting payment.';
    return <p className={styles.notice}>{label}</p>;
  }
  return (
    <div className={styles.actionGrid}>
      <a href={rescheduleUrl} className={styles.button}>Choose a new time</a>
      <button type="button" disabled={status === 'working'} aria-haspopup={cancellationNotice ? 'dialog' : undefined} onClick={requestCancellation} className={styles.secondaryButton}>{status === 'working' ? 'Cancelling…' : 'Cancel appointment'}</button>
      {cancellationNotice && (
        <dialog ref={dialog} className={styles.confirmationPanel} aria-labelledby="cancel-title" aria-describedby={message?.deposit ? 'cancel-when cancel-notice cancel-deposit' : 'cancel-when cancel-notice'}>
          <div className={styles.confirmationPanelHeader}>
            <p className={styles.eyebrow}>{cancellationNotice.salonName}</p>
            <button type="button" className={styles.closeButton} onClick={() => dialog.current?.close()} aria-label="Close">
              <X aria-hidden="true" />
            </button>
          </div>
          <h2 id="cancel-title" className={styles.confirmationTitle}>Cancel this appointment?</h2>
          <p id="cancel-when" className={styles.confirmationTime}>{cancellationNotice.when}</p>
          <p id="cancel-notice" className={styles.confirmationCopy}>{message?.copy}</p>
          {message?.deposit && <p id="cancel-deposit" className={styles.policyNotice}>{message.deposit}</p>}
          <div className={styles.confirmationActions}>
            <button type="button" className={styles.button} onClick={() => dialog.current?.close()}>Keep my appointment</button>
            <button type="button" className={styles.textLink} onClick={() => void cancel()} disabled={status === 'working'}>Yes, cancel appointment</button>
          </div>
        </dialog>
      )}
      {salonPhone && (
        <a className={styles.textLink} href={`tel:${salonPhone}`}>
          <Phone aria-hidden="true" />
          Call salon
        </a>
      )}
      {status === 'error' && (
        <div role="alert" className={styles.error}>
          <p>We couldn’t confirm the cancellation. Refresh to check your appointment, then try again if needed.</p>
          <button type="button" onClick={() => window.location.reload()} className={styles.textLink}>Refresh appointment</button>
        </div>
      )}
    </div>
  );
}
