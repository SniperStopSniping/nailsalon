'use client';

import { BookOpen, CreditCard, HelpCircle, Shield, ShieldCheck, SlidersHorizontal, Users } from 'lucide-react';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';

import { DialogShell } from '@/components/ui/dialog-shell';
import { type OwnerManagementApp, ownerManagementView } from '@/libs/ownerNavigation';

import { BackButton, ModalHeader } from './AppModal';
import { BookingPageInformationEditor } from './BookingPageInformationEditor';
import { OwnerAppHub } from './OwnerAppHub';
import { OwnerScheduleEditor } from './OwnerScheduleEditor';
import { SettingsModal } from './SettingsModal';
import { StaffOpsModal } from './StaffOpsModal';
import { UsageBillingModal } from './UsageBillingModal';

const NO_CHANGE = () => undefined;
// Hours mode does not expose Quick Book presentation switches, but the shared
// editor still needs the complete read-only draft shape.
const HOURS_EDITOR_DRAFT = {
  layout: 'quick_book' as const,
  quickBookProfile: {
    version: 1 as const,
    showTechName: false,
    showTechPhoto: false,
    showLocation: false,
    showHours: false,
    showPhone: false,
    showEmail: false,
    showBookingPolicy: false,
    showCancellationPolicy: false,
    showReviews: false,
    showInstagram: false,
    showBio: false,
  },
};

export function OwnerManagementModal({ app, salonSlug, salonId, isFreeSolo, teamAvailable, onClose, onOpenApp, registerClose }: {
  app: OwnerManagementApp;
  salonSlug: string | null;
  salonId?: string | null;
  isFreeSolo: boolean;
  teamAvailable: boolean;
  onClose: () => void;
  onOpenApp?: (app: string) => void;
  registerClose?: (handler: (() => void) | null) => void;
}) {
  const router = useRouter();
  const params = useParams<{ locale?: string }>();
  const search = useSearchParams();
  const pushedDepth = useRef(0);
  const [hoursDirty, setHoursDirty] = useState(false);
  const [pendingLeave, setPendingLeave] = useState<(() => void) | null>(null);
  const leave = useCallback((action: () => void) => {
    if (hoursDirty) {
      setPendingLeave(() => action);
    } else {
      action();
    }
  }, [hoursDirty]);
  useEffect(() => {
    registerClose?.(() => leave(onClose));
    return () => registerClose?.(null);
  }, [leave, onClose, registerClose]);
  useEffect(() => {
    if (!hoursDirty) {
      return;
    }
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [hoursDirty]);
  const locale = params?.locale === 'fr' ? 'fr' : 'en';
  const view = ownerManagementView(app, search?.get('view') ?? null);
  const href = (next: string) => {
    const query = new URLSearchParams(search?.toString());
    if (salonSlug) {
      query.set('salon', salonSlug);
    }
    query.set('app', app);
    query.delete('view');
    if (next !== 'home') {
      query.set('view', next);
    }
    return `/${locale}/admin?${query.toString()}`;
  };
  const open = (next: string) => {
    pushedDepth.current += 1;
    router.push(href(next), { scroll: false });
  };
  const back = () => {
    if (pushedDepth.current > 0) {
      pushedDepth.current -= 1;
      router.back();
    } else {
      router.replace(href('home'), { scroll: false });
    }
  };
  const closeUsage = () => {
    // Balance shortcuts open the credit sheet directly from the workspace.
    // Only return to the plan hub if the owner actually navigated through it.
    if (pushedDepth.current === 0 && (view === 'topup' || view === 'history')) {
      onClose();
      return;
    }
    back();
  };

  if (app === 'booking-rules') {
    if (view === 'rules' || view === 'policies' || view === 'cancellation-policy') {
      const initialView = view === 'rules' ? 'booking' : view === 'policies' ? 'booking-policy' : 'cancellation-policy';
      return <SettingsModal key={view} initialView={initialView} leafOnly leafBackLabel="Booking Rules & Policies" onClose={back} salonSlug={salonSlug} salonId={salonId} isFreeSolo={isFreeSolo} onOpenApp={onOpenApp} />;
    }
    return (
      <OwnerAppHub
        title="Booking Rules & Policies"
        subtitle="Booking rules and client-facing terms"
        onBack={onClose}
        onOpen={open}
        items={[
          { id: 'rules', title: 'Booking rules', description: 'Minimum notice, buffers, time slots, confirmation and changes', icon: SlidersHorizontal },
          { id: 'policies', title: 'Client policies', description: 'Cancellation wording, acknowledgements and where policies appear', icon: Shield },
          { id: 'cancellation-policy', title: 'Cancellation protection', description: 'Set the same-day cancellation limit and deposit amount', icon: ShieldCheck },
        ]}
      />
    );
  }

  if (app === 'hours') {
    if (view === 'requests' && teamAvailable) {
      return <StaffOpsModal salonSlug={salonSlug} onClose={back} />;
    }
    const scheduleSection = view === 'working-hours' ? 'hours' : view === 'time-off' ? 'time-off' : null;
    return (
      <div className="min-h-full bg-[var(--owner-ground)] pb-10 text-[var(--owner-ink)]">
        <ModalHeader title={scheduleSection === 'hours' ? 'Working hours' : scheduleSection === 'time-off' ? 'Days Off' : 'Hours & Availability'} subtitle="Regular hours and exceptions to your schedule" leftAction={<BackButton onClick={() => leave(scheduleSection ? back : onClose)} label={scheduleSection ? 'Hours & Availability' : 'More'} />} />
        <div className="space-y-4 px-4">
          {salonSlug
            ? scheduleSection
              ? <OwnerScheduleEditor salonSlug={salonSlug} section={scheduleSection} technicianId={search?.get('technician')} onDirtyChange={setHoursDirty} />
              : <BookingPageInformationEditor locale={locale} salonSlug={salonSlug} mode="hours" onDirtyChange={setHoursDirty} onOpenWorkingHours={() => leave(() => open('working-hours'))} disabled={false} draft={HOURS_EDITOR_DRAFT} addressPrivacy="city_only" liveAddressPrivacy="city_only" onAddressPrivacyChange={NO_CHANGE} onConfigPatch={NO_CHANGE} />
            : <p>Select a salon to manage hours.</p>}
          {!scheduleSection && (
            <>
              <button type="button" className="min-h-11 w-full rounded-xl border border-[var(--owner-line)] p-3 text-left" onClick={() => leave(() => open('working-hours'))}>Working hours</button>
              <button type="button" className="min-h-11 w-full rounded-xl border border-[var(--owner-line)] p-3 text-left" onClick={() => leave(() => open('time-off'))}>Days Off</button>
            </>
          )}
          <p className="text-sm text-[var(--owner-muted)]">Bookable times also depend on working schedules, time off, existing appointments and booking rules.</p>
          <button type="button" className="min-h-11 w-full rounded-xl border border-[var(--owner-line)] p-3 text-left" onClick={() => leave(() => onOpenApp?.('schedule'))}>View calendar</button>
          <button type="button" className="min-h-11 w-full rounded-xl border border-[var(--owner-line)] p-3 text-left" onClick={() => leave(() => onOpenApp?.('booking-rules'))}>Booking rules</button>
        </div>
        <DialogShell isOpen={pendingLeave !== null} onClose={() => setPendingLeave(null)} maxWidthClassName="max-w-sm">
          <div className="rounded-2xl bg-white p-5" role="dialog" aria-label="Unsaved hours">
            <h2 className="font-semibold">Discard unsaved hours?</h2>
            <p className="mt-2 text-sm">Your changes have not been saved.</p>
            <div className="mt-4 flex gap-3">
              <button type="button" className="min-h-11 rounded-xl border px-3" onClick={() => setPendingLeave(null)}>Keep editing</button>
              <button
                type="button"
                className="min-h-11 rounded-xl border px-3"
                onClick={() => {
                  const action = pendingLeave;
                  setPendingLeave(null);
                  setHoursDirty(false);
                  action?.();
                }}
              >
                Discard changes
              </button>
            </div>
          </div>
        </DialogShell>
      </div>
    );
  }

  if (app === 'plan-usage') {
    if (view === 'billing') {
      return <SettingsModal key={`${salonSlug}:plan-billing`} initialView="plan-billing" leafOnly leafBackLabel="Usage & SMS" onClose={back} salonSlug={salonSlug} salonId={salonId} isFreeSolo={isFreeSolo} onOpenApp={onOpenApp} />;
    }
    return (
      <>
        <OwnerAppHub
          title="Usage & SMS"
          subtitle="Free booking, SMS credits and billing records"
          onBack={onClose}
          onOpen={open}
          items={[
            { id: 'usage', title: 'SMS credits & top-ups', description: 'Balance, optional purchases and message history', icon: CreditCard, disabled: !salonSlug },
            { id: 'billing', title: 'Billing records', description: 'Payment details, invoices and existing agreements', icon: CreditCard, disabled: !salonSlug },
          ]}
        />
        {/* Saved plans links open the current access and credits overview. */}
        {(view === 'usage' || view === 'plans' || view === 'topup' || view === 'history') && salonSlug && <UsageBillingModal salonSlug={salonSlug} initialView={view === 'usage' || view === 'plans' ? 'overview' : view} onClose={closeUsage} />}
      </>
    );
  }

  return (
    <OwnerAppHub
      title="Help & Resources"
      subtitle="Guidance for running your workspace"
      onBack={onClose}
      onOpen={(id) => {
        if (id === 'terms') {
          router.push(`/${locale}/terms`);
          return;
        }
        if (id === 'privacy') {
          router.push(`/${locale}/privacy`);
          return;
        }
        onOpenApp?.(id);
      }}
      items={[
        { id: 'workspace-tour', title: 'Workspace tour', description: 'Replay the guide to Today, Calendar, Clients and Services', icon: HelpCircle },
        { id: 'luster', title: 'Luster resources', description: 'Products, offers, education and email preferences', icon: BookOpen },
        { id: 'settings', title: 'Account & settings', description: 'Owner account, alerts and optional features', icon: Users },
        { id: 'terms', title: 'Terms of Service', description: 'The terms for using Luster', icon: Shield },
        { id: 'privacy', title: 'Privacy Policy', description: 'How Luster handles information', icon: Shield },
      ]}
    />
  );
}
