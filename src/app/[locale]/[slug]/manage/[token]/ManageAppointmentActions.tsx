'use client';

import { ArrowRight, CalendarDays, Check, Heart, Phone, X } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { type ReactNode, useEffect, useRef, useState } from 'react';

import { NoShowReviewRequest } from '@/components/appointments/NoShowReviewRequest';
import styles from '@/components/customer-booking/customer-booking.module.css';
import type { CancellationView } from '@/libs/cancellationPolicy';
import { formatMoney } from '@/libs/formatMoney';

type ManageAppointmentActionsProps = {
  token: string;
  rescheduleUrl: string;
  bookAgainUrl?: string;
  appointmentStatus?: string;
  isActive: boolean;
  // Only contact information projected through resolvePublicSalonPhone.
  salonPhone?: string | null;
  salonName?: string;
  clientName?: string | null;
  technicianName?: string | null;
  serviceName?: string;
  when?: string;
  cancellationView?: CancellationView;
  children?: ReactNode;
  calendar?: ReactNode;
  paymentSummary?: ReactNode;
};

function depositAmount(view: CancellationView) {
  return formatMoney(view.policy.amountCents, 'CAD').replace(/\.00$/u, '');
}

function CancellationTerms({ view }: { view: CancellationView }) {
  const { policy, sameDay, sameDayCount, depositRequired } = view;
  const threshold = policy.threshold === 1 ? '1 same-day cancellation' : `${policy.threshold} same-day cancellations`;
  const appliesNext = sameDay && !depositRequired && sameDayCount + 1 >= policy.threshold;
  return (
    <div className={styles.policyNotice}>
      <h3 className={styles.policyTitle}>
        <Heart aria-hidden="true" />
        {' '}
        A note about your booking
      </h3>
      {view.nonRefundableDeposit && <p><strong>The deposit you paid for this appointment is non-refundable.</strong></p>}
      {policy.enabled && (
        <>
          <p>
            {appliesNext || depositRequired
              ? `${appliesNext ? `Cancelling today will bring you to ${threshold}. ` : ''}A ${depositAmount(view)} non-refundable deposit will be required for each future booking.`
              : `After ${threshold}, a ${depositAmount(view)} non-refundable deposit is required for each future booking.`}
            {' '}
            It goes toward your service total.
          </p>
          <p>Same-day means the appointment date in the salon’s time zone. After one no-show, the owner may require a deposit or restrict future bookings.</p>
        </>
      )}
    </div>
  );
}

function CancellationReceipt({ view, clientName, salonName, technicianName, serviceName, when, bookAgainUrl, paymentSummary }: ManageAppointmentActionsProps & { view?: CancellationView }) {
  const firstName = clientName?.trim().split(/\s+/u)[0];
  const artist = technicianName?.trim() || 'Your nail technician';
  const fromClient = view?.clientCancelled ?? true;
  const showPolicy = fromClient && view?.policy.enabled && view.sameDay;
  return (
    <section className={styles.receipt}>
      <div className={styles.cancellationIcon} aria-hidden="true"><Check /></div>
      <p className={styles.eyebrow} data-testid="appointment-status">Appointment cancelled</p>
      <h1 className={styles.title}>{fromClient ? `Thank you${firstName ? `, ${firstName}` : ''}.` : 'Your booking was cancelled'}</h1>
      <p className={styles.receiptCopy} role="status">
        {fromClient
          ? `Your appointment has been cancelled. ${artist} appreciates you letting us know${view?.sameDay ? ', even at short notice' : ''}.`
          : 'You’re welcome to choose another time that works for you.'}
      </p>
      {when && (
        <div className={styles.visitSummary}>
          <CalendarDays aria-hidden="true" />
          <div>
            <strong>{serviceName}</strong>
            <p>{when}</p>
            <p>{salonName}</p>
          </div>
        </div>
      )}
      {view?.nonRefundableDeposit && fromClient && <p className={styles.receiptCopy}>The non-refundable deposit for this appointment has been retained.</p>}
      {showPolicy && (
        <div className={styles.policyNotice}>
          <h2 className={styles.policyTitle}>
            {view.depositRequired ? 'Deposit required for future bookings' : 'For your next visit'}
          </h2>
          <p>
            {view.depositRequired
              ? `A ${depositAmount(view)} non-refundable deposit is now required each time you book. It goes toward your service total.`
              : `${view.sameDayCount === 1 ? 'This is your first same-day cancellation.' : `You’ve had ${view.sameDayCount} same-day cancellations.`} After ${view.policy.threshold} same-day cancellations, each booking requires a ${depositAmount(view)} non-refundable deposit, credited toward your service.`}
          </p>
        </div>
      )}
      {paymentSummary}
      {bookAgainUrl && (
        <a href={bookAgainUrl} className={styles.button}>
          Book another appointment
          <ArrowRight aria-hidden="true" />
        </a>
      )}
    </section>
  );
}

export function ManageAppointmentActions(props: ManageAppointmentActionsProps) {
  const { token, rescheduleUrl, appointmentStatus, isActive, salonPhone, cancellationView, children, calendar, technicianName, when, serviceName } = props;
  const router = useRouter();
  const [status, setStatus] = useState<'idle' | 'working' | 'cancelled' | 'error'>('idle');
  const [result, setResult] = useState<CancellationView>();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const receipt = useRef<HTMLDivElement>(null);
  const isCancelled = status === 'cancelled' || appointmentStatus === 'cancelled';
  useEffect(() => {
    if (status === 'cancelled') {
      receipt.current?.focus({ preventScroll: true });
      receipt.current?.scrollIntoView?.({ block: 'center' });
    }
  }, [status]);

  useEffect(() => {
    if (confirmOpen) {
      if (dialog.current?.showModal) {
        dialog.current.showModal();
        title.current?.focus({ preventScroll: true });
      } else {
        dialog.current?.setAttribute('open', '');
      }
    }
  }, [confirmOpen]);

  function close() {
    setConfirmOpen(false);
    trigger.current?.focus();
  }

  async function cancel() {
    close();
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
      if (!response.ok) {
        setStatus('error');
        return;
      }
      const payload = await response.json().catch(() => ({})) as { data?: { cancellation?: CancellationView } };
      setResult(payload.data?.cancellation);
      setStatus('cancelled');
      router.refresh();
    } catch {
      // Never assume a lost response means the transaction committed.
      setStatus('error');
    } finally {
      clearTimeout(timeout);
    }
  }

  if (isCancelled) {
    return (
      <div ref={receipt} tabIndex={-1} className={styles.receiptFocus}>
        <CancellationReceipt {...props} view={appointmentStatus === 'cancelled' ? cancellationView : result} />
      </div>
    );
  }
  if (!isActive) {
    const label = appointmentStatus === 'completed' ? 'This appointment is completed.' : appointmentStatus === 'in_progress' ? 'Your appointment is in progress.' : 'This appointment is awaiting payment.';
    return (
      <>
        {children}
        {calendar}
        <div className={styles.section}>
          {appointmentStatus === 'no_show' ? <NoShowReviewRequest token={token} /> : <p className={styles.notice}>{label}</p>}
        </div>
      </>
    );
  }
  return (
    <>
      {children}
      <div className={`${styles.section} ${styles.actionGrid}`}>
        <a href={rescheduleUrl} className={styles.button}>Choose a new time</a>
        <button
          ref={trigger}
          type="button"
          disabled={status === 'working'}
          aria-haspopup="dialog"
          onClick={() => setConfirmOpen(true)}
          className={styles.secondaryButton}
        >
          {status === 'working' ? 'Cancelling…' : 'Cancel appointment'}
        </button>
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
      {calendar}
      {confirmOpen && (
        <dialog ref={dialog} onCancel={close} className={styles.confirmationPanel} aria-labelledby="cancel-dialog-title" aria-describedby="cancel-explanation">
          <div className={styles.confirmationPanelHeader}>
            <p className={styles.eyebrow}>{props.salonName || 'Appointment change'}</p>
            <button type="button" className={styles.closeButton} onClick={close} aria-label="Close"><X aria-hidden="true" /></button>
          </div>
          <h2 ref={title} tabIndex={-1} id="cancel-dialog-title" className={styles.confirmationTitle}>Cancel this appointment?</h2>
          {when && (
            <p className={styles.confirmationTime}>
              {serviceName}
              <br />
              {when}
            </p>
          )}
          <p id="cancel-explanation" className={styles.confirmationCopy}>
            We understand that plans change. A little notice helps
            {' '}
            {technicianName || 'your technician'}
            {' '}
            offer this time to someone else.
          </p>
          {cancellationView && (cancellationView.policy.enabled || cancellationView.nonRefundableDeposit) && <CancellationTerms view={cancellationView} />}
          <div className={styles.confirmationActions}>
            <button type="button" className={styles.button} onClick={() => void cancel()} disabled={status === 'working'}>Yes, cancel appointment</button>
            <button type="button" className={styles.textLink} onClick={close}>Keep my appointment</button>
          </div>
        </dialog>
      )}
    </>
  );
}
