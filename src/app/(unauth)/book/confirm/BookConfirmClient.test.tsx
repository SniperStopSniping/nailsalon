import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import messages from '@/locales/en.json';

import { BookConfirmClient } from './BookConfirmClient';

const smsConsentLabel = messages.BookingConfirmation.review_sms_updates;
const smsPromotionsLabel = messages.BookingConfirmation.review_sms_promotions;
const scrollToMock = vi.fn();

const { routerBack, routerPush, routerReplace, syncFromUrl, clearBookingState, fetchMock, windowOpen, navigationMock, bookingExperienceMock } = vi.hoisted(() => ({
  bookingExperienceMock: {
    confirmationMessage: null as string | null,
    policy: {
      enabled: false,
      title: null as string | null,
      text: null as string | null,
      showOnServicePage: true,
      showBeforeConfirmation: true,
      showAfterConfirmation: true,
      showInConfirmationEmail: true,
      acknowledgment: {
        required: false,
        text: null as string | null,
      },
      version: null as string | null,
    },
    quickFacts: {
      appointmentOnly: {
        enabled: false,
        label: null as string | null,
      },
      depositNotice: {
        enabled: false,
        label: null as string | null,
      },
      cancellationNotice: {
        enabled: false,
        label: null as string | null,
      },
    },
  },
  routerBack: vi.fn(),
  routerPush: vi.fn(),
  routerReplace: vi.fn(),
  syncFromUrl: vi.fn(),
  clearBookingState: vi.fn(),
  fetchMock: vi.fn(),
  windowOpen: vi.fn(),
  navigationMock: {
    searchParams: new URLSearchParams('techId=tech_1'),
  },
}));

const { confettiMock } = vi.hoisted(() => ({ confettiMock: vi.fn() }));
const publicRecoveryMock = vi.hoisted(() => ({
  begin: vi.fn(),
  clear: vi.fn(),
  isReceipt: vi.fn(),
  markSafeToRetry: vi.fn(),
  read: vi.fn(),
  recover: vi.fn(),
  resolve: vi.fn(),
}));
const normalBookingMock = vi.hoisted(() => {
  class MockNormalBookingRecoveryError extends Error {
    constructor(readonly reason: string, readonly depositUpdate?: unknown) {
      super(reason);
    }
  }
  return {
    confirm: vi.fn(),
    recover: vi.fn(),
    NormalBookingRecoveryError: MockNormalBookingRecoveryError,
  };
});
const BOOKING_CONFIRM_FALLBACK_MESSAGE_FOR_TEST
  = 'We couldn\'t confirm this appointment just now. Please try again.';
const SMART_FIT_STALE_FALLBACK_MESSAGE_FOR_TEST
  = 'This discounted time is no longer available. Please choose from the latest times.';
const HOSTILE_SERVER_MESSAGE_FOR_TEST
  = 'SQLSTATE 23505 /api/appointments internal conflict';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: keyof typeof messages.BookingConfirmation, values?: Record<string, string>) =>
    Object.entries(values ?? {}).reduce((text, [name, value]) => text.replace(`{${name}}`, value), messages.BookingConfirmation[key]),
}));

vi.mock('canvas-confetti', () => ({
  default: confettiMock,
}));

vi.mock('@/libs/customerAssistant/normalBooking.client', () => ({
  confirmNormalHandoffBooking: normalBookingMock.confirm,
  recoverNormalBooking: normalBookingMock.recover,
  NormalBookingRecoveryError: normalBookingMock.NormalBookingRecoveryError,
  normalBookingErrorMessage: (reason: string) => `normal booking: ${reason}`,
}));

vi.mock('@/libs/publicBookingRecovery.client', () => ({
  beginPublicBookingAttempt: publicRecoveryMock.begin,
  clearPublicBookingAttempt: publicRecoveryMock.clear,
  isPublicBookingReceipt: publicRecoveryMock.isReceipt,
  markPublicBookingAttemptSafeToRetry: publicRecoveryMock.markSafeToRetry,
  readPublicBookingAttempt: publicRecoveryMock.read,
  recoverPublicBookingAttempt: publicRecoveryMock.recover,
  resolvePublicBookingAttempt: publicRecoveryMock.resolve,
}));

vi.mock('next/navigation', () => {
  const router = { back: routerBack, push: routerPush, replace: routerReplace };
  return {
    useRouter: () => router,
    useParams: () => ({ locale: 'en' }),
    useSearchParams: () => navigationMock.searchParams,
  };
});

vi.mock('@/hooks/useBookingState', () => ({
  useBookingState: () => ({
    syncFromUrl,
    clearBookingState,
  }),
}));

vi.mock('@/providers/SalonProvider', () => ({
  useSalon: () => ({
    salonName: 'Salon A',
    salonSlug: 'salon-a',
    bookingExperience: bookingExperienceMock,
  }),
}));

vi.mock('framer-motion', () => {
  const makeMotionTag = (tag: string) =>
    React.forwardRef<HTMLElement, React.HTMLAttributes<HTMLElement>>(({ children, ...props }, ref) =>
      React.createElement(tag, { ...props, ref }, children),
    );

  // Cache per tag so the component type is referentially stable across
  // renders — like the real motion.div — otherwise every re-render remounts
  // the whole subtree and DOM state (focus) is artificially lost.
  const motionTagCache = new Map<string, ReturnType<typeof makeMotionTag>>();
  const getMotionTag = (tag: string) => {
    let cached = motionTagCache.get(tag);
    if (!cached) {
      cached = makeMotionTag(tag);
      motionTagCache.set(tag, cached);
    }
    return cached;
  };

  return {
    AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    motion: new Proxy({}, {
      get: (_, tag: string) => getMotionTag(tag),
    }),
    useMotionValue: () => ({ set: vi.fn() }),
    useReducedMotion: () => true,
    useTransform: () => 0,
  };
});

describe('BookConfirmClient', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockReset();
    normalBookingMock.confirm.mockReset();
    normalBookingMock.recover.mockReset();
    normalBookingMock.recover.mockResolvedValue(null);
    publicRecoveryMock.begin.mockReset();
    publicRecoveryMock.clear.mockReset();
    publicRecoveryMock.isReceipt.mockReset();
    publicRecoveryMock.markSafeToRetry.mockReset();
    publicRecoveryMock.read.mockReset();
    publicRecoveryMock.recover.mockReset();
    publicRecoveryMock.resolve.mockReset();
    publicRecoveryMock.read.mockReturnValue(null);
    publicRecoveryMock.recover.mockResolvedValue(null);
    publicRecoveryMock.isReceipt.mockImplementation(value => value !== null && value !== undefined);
    publicRecoveryMock.begin.mockImplementation(({ salonId, attemptId, confirmationPath }) => {
      const existing = publicRecoveryMock.read();
      if (existing?.state === 'pending' && existing.version === 2 && existing.safeToRetry === true && existing.attemptId === attemptId) {
        return existing;
      }
      const attempt = {
        version: 1,
        salonId,
        attemptId,
        confirmationPath,
        recoveryKey: '11111111-1111-4111-8111-111111111111',
        state: 'pending',
      };
      publicRecoveryMock.read.mockReturnValue(attempt);
      return attempt;
    });
    publicRecoveryMock.markSafeToRetry.mockImplementation((_salonId, attemptId, recoveryKey) => {
      const attempt = publicRecoveryMock.read();
      if (attempt?.version !== 2 || attempt.state !== 'pending' || attempt.attemptId !== attemptId || attempt.recoveryKey !== recoveryKey) {
        return false;
      }
      attempt.safeToRetry = true;
      return true;
    });
    publicRecoveryMock.clear.mockImplementation(() => publicRecoveryMock.read.mockReturnValue(null));
    clearBookingState.mockReset();
    navigationMock.searchParams = new URLSearchParams('techId=tech_1');
    vi.stubGlobal('fetch', fetchMock);
    Object.defineProperty(window, 'scrollTo', {
      configurable: true,
      value: scrollToMock,
      writable: true,
    });
    scrollToMock.mockReset();
    window.open = windowOpen;
    sessionStorage.clear();
    sessionStorage.setItem('luster_booking_contact', JSON.stringify({
      name: 'Ava',
      email: 'ava@example.com',
      phone: '4165550101',
    }));
    bookingExperienceMock.confirmationMessage = null;
    Object.assign(bookingExperienceMock.policy, {
      enabled: false,
      title: null,
      text: null,
      showOnServicePage: true,
      showBeforeConfirmation: true,
      showAfterConfirmation: true,
      showInConfirmationEmail: true,
      acknowledgment: {
        required: false,
        text: null,
      },
      version: null,
    });
    Object.assign(bookingExperienceMock.quickFacts.appointmentOnly, {
      enabled: false,
      label: null,
    });
    Object.assign(bookingExperienceMock.quickFacts.depositNotice, {
      enabled: false,
      label: null,
    });
    Object.assign(bookingExperienceMock.quickFacts.cancellationNotice, {
      enabled: false,
      label: null,
    });
  });

  afterEach(() => {
    cleanup();
  });

  const renderBasicConfirm = (
    overrides: Partial<React.ComponentProps<typeof BookConfirmClient>> = {},
  ) => render(
    <BookConfirmClient
      services={[{ id: 'srv_1', name: 'Gel Manicure', price: 65, duration: 75 }]}
      subtotalBeforeDiscount={65}
      discountAmount={0}
      totalPrice={65}
      totalDuration={75}
      technician={{ id: 'tech_1', name: 'Taylor', imageUrl: '/tech.jpg' }}
      salonSlug="salon-a"
      dateStr="2026-03-20"
      timeStr="10:00"
      bookingFlow={[]}
      location={null}
      {...overrides}
    />,
  );

  it('shows the committed artist from a fresh receipt instead of the requested artist', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      data: {
        appointment: { id: 'appt_assigned_artist', status: 'confirmed' },
        technician: { id: 'tech_2', name: 'Morgan Test Artist', avatarUrl: null },
      },
    }), { status: 201 }));
    renderBasicConfirm();

    fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));

    const summary = await screen.findByTestId('booking-confirmed-summary');

    expect(summary).toHaveTextContent('Morgan Test Artist');
    expect(summary).not.toHaveTextContent('Taylor');
    expect(screen.getByText('You’re booked with Morgan.')).toBeInTheDocument();
  });

  it.each([null, undefined])('does not claim the requested artist when a fresh receipt has no assigned artist: %s', async (technician) => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      data: { appointment: { id: 'appt_unknown_artist', status: 'confirmed' }, technician },
    }), { status: 201 }));
    renderBasicConfirm();

    fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));

    const summary = await screen.findByTestId('booking-confirmed-summary');

    expect(summary).not.toHaveTextContent('Taylor');
    expect(screen.queryByText('You’re booked with Taylor.')).not.toBeInTheDocument();
  });

  it('submits a versioned basket without falling back to the legacy selection fields', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      data: { appointment: { id: 'appt_basket', status: 'confirmed' } },
    }), { status: 201 }));

    renderBasicConfirm({
      baseServiceId: 'srv_1',
      selectedAddOns: [{ addOnId: 'legacy-addon', quantity: 1 }],
      basketReviewFingerprint: 'a'.repeat(64),
      bookingBasket: {
        version: 2,
        items: [
          { serviceId: 'srv_1', selectedAddOns: [{ addOnId: 'french', quantity: 1 }] },
          { serviceId: 'srv_2', selectedAddOns: [{ addOnId: 'chrome', quantity: 1 }] },
        ],
      },
    });

    fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));

    expect(body.bookingBasket).toEqual({
      version: 2,
      items: [
        { serviceId: 'srv_1', selectedAddOns: [{ addOnId: 'french', quantity: 1 }] },
        { serviceId: 'srv_2', selectedAddOns: [{ addOnId: 'chrome', quantity: 1 }] },
      ],
    });
    expect(body.baseServiceId).toBeUndefined();
    expect(body.selectedAddOns).toBeUndefined();
    expect(body.expectedBasketReviewFingerprint).toBe('a'.repeat(64));
  });

  it('returns a stale basket to service review with its exact selections intact', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      error: { code: 'BASKET_REVIEW_CHANGED' },
      bookingAttemptOutcome: 'resolved_failure',
    }), { status: 409 }));
    const basket = {
      version: 2 as const,
      items: [
        { serviceId: 'srv_1', selectedAddOns: [{ addOnId: 'french', quantity: 1 }] },
        { serviceId: 'srv_2', selectedAddOns: [{ addOnId: 'chrome', quantity: 1 }] },
      ],
    };
    renderBasicConfirm({ bookingBasket: basket, basketReviewFingerprint: 'a'.repeat(64) });

    fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));

    await waitFor(() => expect(routerPush).toHaveBeenCalledTimes(1));
    const url = new URL(String(routerPush.mock.calls[0]?.[0]), 'https://example.test');

    expect(url.pathname).toContain('/book/service');
    expect(url.searchParams.get('catalogChanged')).toBe('1');
    expect(JSON.parse(url.searchParams.get('bookingBasket') ?? 'null')).toEqual(basket);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalledWith('Booking API error:', expect.objectContaining({ status: 409 }));

    consoleError.mockRestore();
  });

  it('returns Edit to time selection and restores entered contact details on return', async () => {
    const props = { baseServiceId: 'srv_1', selectedAddOns: [{ addOnId: 'art', quantity: 1 }] };
    const view = renderBasicConfirm(props);
    fireEvent.change(screen.getByLabelText('Customer name'), { target: { value: 'Sarah Morgan' } });
    fireEvent.change(screen.getByLabelText('Customer email'), { target: { value: 'sarah@example.invalid' } });
    fireEvent.change(screen.getByLabelText('Customer phone'), { target: { value: '4165550100' } });
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    const destination = new URL(String(routerPush.mock.calls.at(-1)?.[0]), 'https://example.invalid');

    expect(destination.pathname).toBe('/en/salon-a/book/time');
    expect(destination.searchParams.get('baseServiceId')).toBe('srv_1');
    expect(JSON.parse(destination.searchParams.get('selectedAddOns') ?? '[]')).toEqual(props.selectedAddOns);
    expect(destination.searchParams.get('techId')).toBe('tech_1');
    expect(fetchMock).not.toHaveBeenCalled();

    view.unmount();
    renderBasicConfirm(props);
    await waitFor(() => expect(screen.getByLabelText('Customer name')).toHaveValue('Sarah Morgan'));

    expect(screen.getByLabelText('Customer email')).toHaveValue('sarah@example.invalid');
    expect(screen.getByLabelText('Customer phone')).toHaveValue('4165550100');
  });

  it('keeps appointment texts separate from optional salon promotions', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ data: { appointment: { id: 'consent-test' } } }), { status: 201 }));
    renderBasicConfirm();
    const area = screen.getByTestId('booking-sms-consent-area');
    const consent = within(area).getByRole('checkbox', { name: smsConsentLabel });
    const promotions = within(area).getByRole('checkbox', { name: smsPromotionsLabel });

    expect(within(area).getAllByRole('checkbox')).toHaveLength(2);
    expect(consent).toBeChecked();
    expect(promotions).not.toBeChecked();
    expect(consent).toHaveAccessibleDescription('Optional. Reply STOP anytime.');
    expect(promotions).toHaveAccessibleDescription('Optional. Reply STOP anytime.');
    expect(within(area).getByRole('link', { name: 'Terms' })).toHaveAttribute('href', '/en/terms');
    expect(within(area).getByRole('link', { name: 'Privacy' })).toHaveAttribute('href', '/en/privacy');

    fireEvent.click(consent);
    fireEvent.click(promotions);
    fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));

    expect(body.smsConsent).toEqual({ granted: false, selection: 'explicit_off', wordingVersion: 'booking-sms-separated-v3', promotionsGranted: true });
  });

  it('separates add-ons from services while preserving configured labels, prices, and quantities', () => {
    renderBasicConfirm({
      services: [
        { id: 'srv_manicure', name: 'Gel Manicure', price: 45, duration: 45 },
      ],
      addOns: [
        {
          serviceId: 'srv_manicure',
          serviceName: 'Gel Manicure',
          id: 'french',
          name: 'French Tips',
          quantity: 2,
          price: 20,
          duration: 20,
          priceDisplayText: '$10',
        },
        {
          serviceId: 'srv_unmatched',
          serviceName: 'Gel Manicure',
          id: 'removal',
          name: 'Removal from another salon',
          quantity: 1,
          price: 15,
          duration: 15,
          priceDisplayText: '$15+',
        },
        {
          serviceId: 'srv_unmatched',
          serviceName: 'Gel Manicure',
          id: 'repair',
          name: 'Nail repair',
          quantity: 1,
          price: 0,
          duration: 10,
          priceMode: 'manual_confirmation',
        },
        {
          serviceId: 'srv_custom',
          serviceName: 'Gel Manicure Deluxe',
          id: 'custom-chrome',
          name: 'Custom Chrome Finish',
          quantity: 3,
          price: 27,
          duration: 15,
          priceDisplayText: 'from $9',
        },
      ],
      totalPrice: 135,
      totalDuration: 145,
    });

    const servicesSection = screen.getByTestId('booking-receipt-services');
    const addOnsSection = screen.getByTestId('booking-review-summary');

    expect(servicesSection).toHaveTextContent('Gel Manicure');
    expect(addOnsSection).toHaveTextContent('French Tips ×2');
    expect(addOnsSection).toHaveTextContent('Removal from another salon');
    expect(addOnsSection).toHaveTextContent('Nail repair');
    // Only exact parent matches are de-duplicated. A similar configured parent
    // label and all of its custom text remain intact.
    expect(addOnsSection).toHaveTextContent('Custom Chrome Finish ×3');
  });

  it('keeps service associations when a combined booking reuses an add-on ID', () => {
    renderBasicConfirm({
      services: [
        { id: 'srv_manicure', name: 'Gel Manicure', price: 45, duration: 45 },
        { id: 'srv_pedicure', name: 'Gel Pedicure', price: 55, duration: 55 },
      ],
      addOns: [
        {
          serviceId: 'srv_manicure',
          serviceName: 'Gel Manicure',
          id: 'french',
          name: 'French Tips',
          quantity: 1,
          price: 10,
          duration: 15,
          priceDisplayText: '$10',
        },
        {
          serviceId: 'srv_pedicure',
          serviceName: 'Gel Pedicure',
          id: 'french',
          name: 'French Tips',
          quantity: 1,
          price: 15,
          duration: 15,
          priceDisplayText: '$15+',
        },
      ],
      totalPrice: 125,
      totalDuration: 130,
    });

    const addOnsSection = screen.getByTestId('booking-review-summary');

    expect(addOnsSection).toHaveTextContent('French Tips');
    expect(addOnsSection).toHaveTextContent('$10');
    expect(addOnsSection).toHaveTextContent('$15+');
  });

  it('keeps multi-service add-ons attached to their service and discloses manual pricing in the compact confirmed receipt', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      data: {
        appointment: { id: 'appt_compact_multi', status: 'confirmed' },
        manageUrl: 'https://salon-a.test/en/salon-a/manage/compact-multi',
      },
    }), { status: 201 }));

    renderBasicConfirm({
      services: [
        { id: 'srv_manicure', name: 'Gel Manicure', price: 45, duration: 45 },
        { id: 'srv_pedicure', name: 'Gel Pedicure', price: 55, duration: 55 },
      ],
      addOns: [
        { serviceId: 'srv_manicure', serviceName: 'Gel Manicure', id: 'french', name: 'French Tips', quantity: 1, price: 10, duration: 15, priceDisplayText: '$10' },
        { serviceId: 'srv_pedicure', serviceName: 'Gel Pedicure', id: 'french', name: 'French Tips', quantity: 2, price: 20, duration: 20 },
        { serviceId: 'srv_pedicure', serviceName: 'Gel Pedicure', id: 'repair', name: 'Nail repair', quantity: 1, price: 0, duration: 10, priceMode: 'manual_confirmation' },
      ],
      totalPrice: 130,
      totalDuration: 145,
    });

    fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));

    const receipt = await screen.findByTestId('booking-confirmed-summary');

    expect(within(receipt).getByTestId('booking-receipt-services')).toHaveTextContent('Gel Manicure + French Tips ($10)');
    expect(within(receipt).getByTestId('booking-receipt-services')).toHaveTextContent('Gel Pedicure + French Tips x2 + Nail repair (price to be confirmed)');
    expect(within(receipt).getByTestId('booking-manual-price-note')).toHaveTextContent('not included in this subtotal');
    expect(within(receipt).getByTestId('booking-receipt-total')).toHaveTextContent('$130');
  });

  it('shows the shared salon message only after unchanged confirmed appointment details', async () => {
    bookingExperienceMock.confirmationMessage = 'Please arrive 10 minutes early.\nWe look forward to seeing you.';
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      data: {
        appointment: {
          id: 'appt_123',
        },
        manageUrl: 'https://salon-a.test/en/salon-a/manage/private-token',
      },
    }), { status: 200 }));

    render(
      <BookConfirmClient
        services={[{ id: 'srv_1', name: 'Gel Manicure', price: 65, duration: 75 }]}
        subtotalBeforeDiscount={65}
        discountAmount={0}
        totalPrice={65}
        totalDuration={75}
        technician={{ id: 'tech_1', name: 'Taylor', imageUrl: '/tech.jpg' }}
        salonSlug="salon-a"
        dateStr="2026-03-20"
        timeStr="10:00"
        bookingFlow={[]}
        location={null}
      />,
    );

    expect(screen.queryByTestId('booking-confirmation-message')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));

    const message = await screen.findByTestId('booking-confirmation-message');
    const details = screen.getByTestId('booking-confirmed-summary');

    expect(message).toHaveTextContent('Please arrive 10 minutes early. We look forward to seeing you.');
    expect(message).toHaveClass('break-words', 'whitespace-pre-line');
    expect(details.compareDocumentPosition(message) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByRole('link', { name: /manage appointment/i })).toHaveAttribute(
      'href',
      'https://salon-a.test/en/salon-a/manage/private-token',
    );
  });

  it('does not create a booking on initial page load', () => {
    render(
      <BookConfirmClient
        services={[{ id: 'srv_1', name: 'Gel Manicure', price: 65, duration: 75 }]}
        subtotalBeforeDiscount={65}
        discountAmount={0}
        totalPrice={65}
        totalDuration={75}
        technician={{ id: 'tech_1', name: 'Taylor', imageUrl: '/tech.jpg' }}
        salonSlug="salon-a"
        dateStr="2026-03-20"
        timeStr="10:00"
        bookingFlow={[]}
        location={null}
      />,
    );

    expect(screen.getByText('Review & confirm')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /confirm appointment/i })).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(syncFromUrl).toHaveBeenCalledWith(expect.objectContaining({ techId: 'tech_1' }));
  });

  it('persists a manual recovery identity before POST and preserves the original 201 success path', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      data: { appointmentId: 'appt_recovered', appointment: { id: 'appt_recovered' } },
    }), { status: 201 }));

    renderBasicConfirm({ salonId: 'salon_internal_a' });
    fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));

    await screen.findByTestId('booking-confirmed-summary');

    expect(publicRecoveryMock.begin).toHaveBeenCalledWith(expect.objectContaining({
      salonId: 'salon_internal_a',
      confirmationPath: `${window.location.pathname}${window.location.search}`,
      attemptId: expect.stringMatching(/^[0-9a-f-]{36}$/iu),
    }));
    expect(fetchMock.mock.calls[0]?.[1]).toEqual(expect.objectContaining({
      headers: expect.objectContaining({
        'X-Booking-Recovery-Key': '11111111-1111-4111-8111-111111111111',
      }),
    }));
    expect(publicRecoveryMock.resolve).toHaveBeenCalledWith('salon_internal_a', expect.objectContaining({
      data: expect.objectContaining({ appointmentId: 'appt_recovered' }),
    }));
  });

  it('reconciles a retryable response before retrying with the same v2 attempt and idempotency key', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    publicRecoveryMock.recover.mockResolvedValue({ kind: 'pending' });
    publicRecoveryMock.begin.mockImplementation(({ salonId, attemptId, confirmationPath }) => {
      const existing = publicRecoveryMock.read();
      if (existing?.state === 'pending' && existing.version === 2 && existing.safeToRetry === true && existing.attemptId === attemptId) {
        return existing;
      }
      const attempt = {
        version: 2,
        salonId,
        attemptId,
        confirmationPath,
        recoveryKey: '11111111-1111-4111-8111-111111111111',
        startedAt: '2026-01-01T00:00:00.000Z',
        state: 'pending',
      };
      publicRecoveryMock.read.mockReturnValue(attempt);
      return attempt;
    });
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 'BOOKING_TEMPORARILY_UNAVAILABLE' } }), { status: 503, headers: { 'Retry-After': '1' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        data: { appointmentId: 'appt_retry', appointment: { id: 'appt_retry', status: 'confirmed' } },
      }), { status: 201 }));

    renderBasicConfirm({ salonId: 'salon_internal_a' });
    fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));

    await screen.findByText(/Your booking isn’t confirmed yet. Please wait a moment and try again/);
    const firstAttempt = publicRecoveryMock.read();

    expect(firstAttempt).toEqual(expect.objectContaining({ version: 2, safeToRetry: true, state: 'pending' }));
    expect(publicRecoveryMock.markSafeToRetry).toHaveBeenCalledWith(
      'salon_internal_a',
      firstAttempt.attemptId,
      firstAttempt.recoveryKey,
    );

    fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));
    await screen.findByTestId('booking-confirmed-summary');

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]?.[1]?.headers).toEqual(expect.objectContaining({
      'Idempotency-Key': fetchMock.mock.calls[0]?.[1]?.headers['Idempotency-Key'],
      'X-Booking-Recovery-Key': fetchMock.mock.calls[0]?.[1]?.headers['X-Booking-Recovery-Key'],
      'X-Booking-Attempt-Version': '2',
    }));
    expect(publicRecoveryMock.begin).toHaveBeenLastCalledWith(expect.objectContaining({
      attemptId: firstAttempt.attemptId,
      salonId: 'salon_internal_a',
    }));

    errorLog.mockRestore();
  });

  it('recovers an already-linked appointment after temporary contention instead of permitting another create', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const receipt = {
      data: { appointmentId: 'appt_already_linked', appointment: { id: 'appt_already_linked', status: 'confirmed', startTime: '2030-01-02T15:00:00Z', totalDurationMinutes: 75, bookingTaxSnapshot: { invoiceTotalCents: 7345, currency: 'CAD' } } },
    };
    publicRecoveryMock.recover.mockResolvedValue(receipt);
    publicRecoveryMock.begin.mockImplementation(({ salonId, attemptId, confirmationPath }) => {
      const attempt = {
        version: 2,
        salonId,
        attemptId,
        confirmationPath,
        recoveryKey: '11111111-1111-4111-8111-111111111111',
        startedAt: '2026-01-01T00:00:00.000Z',
        state: 'pending',
      };
      publicRecoveryMock.read.mockReturnValue(attempt);
      return attempt;
    });
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 'BOOKING_TEMPORARILY_UNAVAILABLE' } }), { status: 503 }));

    renderBasicConfirm({ salonId: 'salon_internal_a' });
    fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));

    await screen.findByText('Booking received');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(publicRecoveryMock.markSafeToRetry).not.toHaveBeenCalled();
    expect(publicRecoveryMock.begin).toHaveBeenCalledTimes(1);

    errorLog.mockRestore();
  });

  it('releases a definitively rejected request for deliberate correction without automatic replay', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 'INVALID_PHONE' } }), { status: 400 }));
    renderBasicConfirm({ salonId: 'salon_internal_a' });
    fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));

    await screen.findByText(/Check your phone number before confirming again/);

    expect(publicRecoveryMock.clear).toHaveBeenCalledWith('salon_internal_a');
    expect(publicRecoveryMock.recover).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: /confirm appointment/i })).toBeEnabled();

    errorLog.mockRestore();
  });

  it('does not invent uncertainty after a definitive policy rejection already released the attempt', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'BOOKING_POLICY_CHANGED' }), { status: 409 }));
    renderBasicConfirm({ salonId: 'salon_internal_a' });
    fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));

    await screen.findByText(/salon updated its booking policy/);

    expect(publicRecoveryMock.clear).toHaveBeenCalledWith('salon_internal_a');
    expect(publicRecoveryMock.recover).not.toHaveBeenCalled();
    expect(screen.queryByTestId('booking-recovery-notice')).not.toBeInTheDocument();

    errorLog.mockRestore();
  });

  it('restores a resolved manual receipt without creating another appointment', async () => {
    publicRecoveryMock.read.mockReturnValue({
      version: 1,
      salonId: 'salon_internal_a',
      attemptId: '11111111-1111-4111-8111-111111111111',
      recoveryKey: '22222222-2222-4222-8222-222222222222',
      confirmationPath: `${window.location.pathname}${window.location.search}`,
      state: 'resolved',
      response: {
        data: {
          appointmentId: 'appt_receipt',
          appointment: { id: 'appt_receipt', status: 'pending', startTime: '2030-01-02T15:00:00Z', totalDurationMinutes: 75, bookingTaxSnapshot: { invoiceTotalCents: 7345, currency: 'CAD' } },
          services: [{ service: { id: 'booked-service', name: 'Original booked service' }, priceAtBooking: 6500, durationAtBooking: 75 }],
          addOns: [],
          manageUrl: 'https://example.test/manage/receipt',
        },
      },
    });

    renderBasicConfirm({ salonId: 'salon_internal_a' });

    await screen.findByText('Appointment summary');

    expect(screen.getByText(/awaiting salon approval/i)).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Book another appointment' }));

    expect(publicRecoveryMock.clear).toHaveBeenCalledWith('salon_internal_a');
    expect(clearBookingState).toHaveBeenCalledTimes(1);
    expect(routerPush).toHaveBeenCalledWith(expect.stringContaining('/book/service'));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not let a resolved receipt hijack a deliberate new selection', () => {
    publicRecoveryMock.read.mockReturnValue({
      version: 1,
      salonId: 'salon_internal_a',
      attemptId: '11111111-1111-4111-8111-111111111111',
      recoveryKey: '22222222-2222-4222-8222-222222222222',
      confirmationPath: '/en/book/confirm?serviceIds=old-service&date=2026-03-20',
      state: 'resolved',
      response: {
        data: { appointmentId: 'appt_old', appointment: { id: 'appt_old', status: 'confirmed' } },
      },
    });

    renderBasicConfirm({ salonId: 'salon_internal_a' });

    expect(routerReplace).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('treats a malformed 201 receipt as uncertain instead of showing success', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    publicRecoveryMock.isReceipt.mockReturnValue(false);
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ data: { appointment: { id: 'missing-fields' } } }), { status: 201 }));

    renderBasicConfirm({ salonId: 'salon_internal_a' });
    fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));

    await screen.findByTestId('booking-recovery-notice');

    expect(screen.queryByText('Appointment confirmed')).not.toBeInTheDocument();

    consoleError.mockRestore();
  });

  it('keeps an ambiguous manual attempt read-only until its receipt resolves', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockRejectedValueOnce(new TypeError('network unavailable'));

    renderBasicConfirm({ salonId: 'salon_internal_a' });
    fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));

    await screen.findByTestId('booking-recovery-notice');

    expect(publicRecoveryMock.recover).toHaveBeenCalledWith('salon_internal_a');
    expect(screen.getByRole('button', { name: /waiting for booking result/i })).toBeDisabled();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    consoleError.mockRestore();
  });

  it('shows one coherent pending state during and after a status check', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    let finish!: (value: unknown) => void;
    publicRecoveryMock.recover.mockReturnValue(new Promise((resolve) => {
      finish = resolve;
    }));
    fetchMock.mockRejectedValueOnce(new TypeError('network unavailable'));
    renderBasicConfirm({ salonId: 'salon_internal_a', salonPhone: '+14165550100' });
    fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));

    await screen.findByTestId('booking-recovery-notice');

    expect(screen.queryByText(/Not booked yet|Nothing is booked yet/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Checking…' })).toBeDisabled();
    expect(screen.getByRole('link', { name: 'Contact the salon' })).toHaveAttribute('href', 'tel:+14165550100');

    await act(async () => finish(null));

    expect(screen.getByRole('button', { name: 'Check again' })).toBeEnabled();
    expect(screen.queryByText(/Not booked yet|Nothing is booked yet/)).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    consoleError.mockRestore();
  });

  it('restores confirmation after authoritative failure without automatically submitting', async () => {
    publicRecoveryMock.read.mockReturnValue({
      version: 2,
      salonId: 'salon_internal_a',
      attemptId: crypto.randomUUID(),
      recoveryKey: crypto.randomUUID(),
      startedAt: new Date().toISOString(),
      confirmationPath: `${window.location.pathname}${window.location.search}`,
      state: 'pending',
    });
    publicRecoveryMock.recover.mockResolvedValue({ kind: 'resolved_failure' });
    renderBasicConfirm({ salonId: 'salon_internal_a' });

    await screen.findByText(/That booking attempt did not complete/);

    expect(screen.queryByTestId('booking-recovery-notice')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /confirm appointment/i })).toBeEnabled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not release v2 on a generic validation error without durable failure proof', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    publicRecoveryMock.begin.mockImplementation(({ salonId, attemptId, confirmationPath }) => {
      const attempt = { version: 2, salonId, attemptId, confirmationPath, recoveryKey: crypto.randomUUID(), startedAt: new Date().toISOString(), state: 'pending' };
      publicRecoveryMock.read.mockReturnValue(attempt);
      return attempt;
    });
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 'INVALID_PHONE' } }), { status: 400 }));
    renderBasicConfirm({ salonId: 'salon_internal_a' });
    fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));
    await screen.findByTestId('booking-recovery-notice');

    expect(publicRecoveryMock.clear).not.toHaveBeenCalled();
    expect(publicRecoveryMock.recover).toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    consoleError.mockRestore();
  });

  it.each(['cancelled', 'completed', 'expired', 'in_progress', 'unavailable'])('does not present a recovered %s appointment as confirmed', async (status) => {
    publicRecoveryMock.read.mockReturnValue({
      version: 2,
      salonId: 'salon_internal_a',
      attemptId: crypto.randomUUID(),
      recoveryKey: crypto.randomUUID(),
      startedAt: new Date().toISOString(),
      confirmationPath: `${window.location.pathname}${window.location.search}`,
      state: 'resolved',
      response: { data: { appointmentId: 'old', appointment: { id: 'old', status } } },
    });
    renderBasicConfirm({ salonId: 'salon_internal_a' });

    expect(screen.queryByText('Appointment confirmed')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start a new booking' })).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('recovers awaiting payment without falsely confirming an unpaid hold', async () => {
    publicRecoveryMock.read.mockReturnValue({
      version: 2,
      salonId: 'salon_internal_a',
      attemptId: crypto.randomUUID(),
      recoveryKey: crypto.randomUUID(),
      startedAt: new Date().toISOString(),
      confirmationPath: `${window.location.pathname}${window.location.search}`,
      state: 'resolved',
      response: { data: { appointmentId: 'hold', appointment: { id: 'hold', status: 'awaiting_payment' } } },
    });
    renderBasicConfirm({ salonId: 'salon_internal_a' });

    expect(screen.queryByText('Appointment confirmed')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /view my appointments/i })).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([0, 2500])('labels review-mode bookings as requests with a %i-cent deposit', (amountCents) => {
    renderBasicConfirm({
      salonConfirmsManually: true,
      depositDisclosure: amountCents ? { label: 'A deposit is required', amountCents } : null,
    });

    expect(screen.getByRole('button', { name: /request this time/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /confirm appointment/i })).not.toBeInTheDocument();
    expect(screen.getByText(amountCents
      ? 'Pay the required deposit to send your request. The salon will review it before the appointment is confirmed.'
      : 'Nothing is booked yet. Send your request below for the salon to review.')).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('retains known review facts and locks material edits while submission is unresolved', async () => {
    let resolveBooking!: (response: Response) => void;
    const unresolvedBooking = new Promise<Response>((resolve) => {
      resolveBooking = resolve;
    });
    fetchMock.mockReturnValueOnce(unresolvedBooking);

    renderBasicConfirm({
      depositDisclosure: {
        label: '$25.00 deposit required to book — applied to your service total.',
        amountCents: 2500,
      },
    });

    const confirm = screen.getByRole('button', { name: /confirm appointment/i });
    fireEvent.click(confirm);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    expect(screen.getByTestId('booking-submit-pending')).toHaveTextContent(
      'Confirming your appointment. Your booking details remain below',
    );
    expect(screen.getByTestId('booking-review-summary')).toBeInTheDocument();
    expect(screen.getByText('Gel Manicure')).toBeInTheDocument();
    expect(screen.getAllByText('1h 15m')).not.toHaveLength(0);
    expect(screen.getByTestId('booking-estimated-total')).toHaveTextContent('$65');
    expect(screen.getByTestId('booking-deposit-disclosure')).toHaveTextContent('$25.00');
    expect(screen.getByLabelText('Customer name')).toHaveValue('Ava');
    expect(screen.getByLabelText('Customer name')).toBeDisabled();
    expect(screen.getByLabelText('Customer email')).toBeDisabled();
    expect(screen.getByLabelText('Customer phone')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Back' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Edit' })).toBeDisabled();
    expect(confirm).toBeDisabled();

    fireEvent.click(confirm);

    expect(fetchMock).toHaveBeenCalledTimes(1);

    resolveBooking(new Response(JSON.stringify({
      data: {
        appointment: { id: 'appt_pending_request', status: 'pending' },
        manageUrl: 'https://salon-a.test/en/salon-a/manage/request-token',
      },
    }), { status: 201 }));

    expect(await screen.findByRole('heading', { name: 'Request received' })).toBeInTheDocument();
  });

  it('keeps guest details available after a generic booking failure', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      error: {
        code: 'BOOKING_FAILED',
        message: 'We could not confirm this appointment yet.',
      },
    }), { status: 500 }));

    render(
      <BookConfirmClient
        services={[{ id: 'srv_1', name: 'Gel Manicure', price: 65, duration: 75 }]}
        subtotalBeforeDiscount={65}
        discountAmount={0}
        totalPrice={65}
        totalDuration={75}
        technician={{ id: 'tech_1', name: 'Taylor', imageUrl: '/tech.jpg' }}
        salonSlug="salon-a"
        dateStr="2026-03-20"
        timeStr="10:00"
        bookingFlow={[]}
        location={null}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));

    const alert = await screen.findByRole('alert');

    expect(alert).toHaveTextContent(BOOKING_CONFIRM_FALLBACK_MESSAGE_FOR_TEST);
    expect(alert).not.toHaveTextContent('BOOKING_FAILED');
    expect(screen.getByLabelText('Customer name')).toHaveValue('Ava');
    expect(screen.getByLabelText('Customer email')).toHaveValue('ava@example.com');
    expect(screen.getByLabelText('Customer phone')).toHaveValue('4165550101');
    expect(screen.getByRole('button', { name: /confirm appointment/i })).toBeEnabled();
    expect(screen.queryByText('Appointment confirmed')).not.toBeInTheDocument();
  });

  describe('test payment preview handoff', () => {
    const previewLabel = 'Review test payment quote';
    const managePath = '/en/salon-a/manage/confirmed-token';
    const receipt = (extra: Record<string, unknown> = {}) => ({ data: {
      appointment: { id: 'appt_confirmed', status: 'confirmed' },
      manageUrl: `${window.location.origin}${managePath}`,
      ...extra,
    } });

    it('offers optional online payment only after a confirmed booking and never sends a payment request from confirmation', async () => {
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(receipt()), { status: 201 }));
      renderBasicConfirm({ customerPaymentsEnabled: true });

      expect(screen.queryByRole('link', { name: 'View online payment options' })).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));
      const link = await screen.findByRole('link', { name: 'View online payment options' });

      expect(link).toHaveAttribute('href', `${managePath}#appointment-payment`);
      expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(screen.queryByRole('link', { name: previewLabel })).not.toBeInTheDocument();
    });

    it('offers an explicit same-origin handoff only after one confirmed booking, without preparing a quote', async () => {
      let finish!: (response: Response) => void;
      fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => {
        finish = resolve;
      }));
      renderBasicConfirm({ customerPaymentPreviewEnabled: true });

      expect(screen.queryByRole('link', { name: previewLabel })).not.toBeInTheDocument();

      const confirm = screen.getByRole('button', { name: /confirm appointment/i });
      fireEvent.click(confirm);
      fireEvent.click(confirm);

      expect(fetchMock).toHaveBeenCalledOnce();
      expect(screen.queryByRole('link', { name: previewLabel })).not.toBeInTheDocument();

      await act(async () => finish(new Response(JSON.stringify(receipt()), { status: 201 })));
      const link = await screen.findByRole('link', { name: previewLabel });

      expect(link).toHaveAttribute('href', `${managePath}#customer-payment-preview`);
      expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
      expect(screen.getByText(/No payment can be made here/)).toBeVisible();
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(routerPush).not.toHaveBeenCalled();
      expect(screen.queryByRole('button', { name: /pay now|secure payment/i })).not.toBeInTheDocument();
      expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toMatchObject({ expectedDepositFingerprint: 'deposit-v1:none' });
      expect(Object.keys(JSON.parse(fetchMock.mock.calls[0]![1].body)).filter(key => /payment|quote|tip/i.test(key))).toEqual([]);
    });

    it.each([undefined, false])('preserves the existing result when the preview flag is %s', async (enabled) => {
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(receipt()), { status: 201 }));
      renderBasicConfirm({ customerPaymentPreviewEnabled: enabled });
      fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));
      await screen.findByRole('heading', { name: 'Appointment confirmed' });

      expect(screen.queryByRole('link', { name: previewLabel })).not.toBeInTheDocument();
      expect(screen.queryByText('Test payment quote preview')).not.toBeInTheDocument();
      expect(fetchMock).toHaveBeenCalledOnce();
    });

    it.each(['before', 'after'])('never carries the preview capability to a newer booking view navigated %s the response', async (navigationTiming) => {
      let finish!: (response: Response) => void;
      fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => {
        finish = resolve;
      }));
      const { rerender } = renderBasicConfirm({ customerPaymentPreviewEnabled: true });
      fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));
      if (navigationTiming === 'after') {
        await act(async () => finish(new Response(JSON.stringify(receipt()), { status: 201 })));
        await screen.findByRole('link', { name: previewLabel });
      }
      rerender(
        <BookConfirmClient
          services={[{ id: 'srv_1', name: 'Gel Manicure', price: 65, duration: 75 }]}
          subtotalBeforeDiscount={65}
          discountAmount={0}
          totalPrice={65}
          totalDuration={75}
          technician={{ id: 'tech_1', name: 'Taylor', imageUrl: '/tech.jpg' }}
          salonSlug="salon-a"
          dateStr="2026-03-20"
          timeStr="12:00"
          bookingFlow={[]}
          location={null}
          customerPaymentPreviewEnabled
        />,
      );
      if (navigationTiming === 'before') {
        await act(async () => finish(new Response(JSON.stringify(receipt()), { status: 201 })));
      }

      expect(screen.queryByRole('link', { name: previewLabel })).not.toBeInTheDocument();
      expect(fetchMock).toHaveBeenCalledOnce();
    });

    it.each([
      { manageUrl: null },
      { manageUrl: 'https://production.luster.test/manage/token' },
      { appointment: { id: 'appt_request', status: 'pending' } },
      { appointment: { id: 'appt_unknown' } },
      { appointment: { id: 'appt_hold', status: 'confirmed', depositHoldExpiresAt: '2030-03-20T15:35:00Z' } },
      { deposit: { required: true } },
      { deposit: { required: false, amountCents: 2500 } },
    ])('does not offer a handoff for missing capability, external origin, unconfirmed or deposit receipts: %j', async (extra) => {
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(receipt(extra)), { status: 201 }));
      renderBasicConfirm({ customerPaymentPreviewEnabled: true });
      fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));
      await screen.findByRole('heading', { name: extra.appointment?.status === 'pending' ? 'Request received' : 'Appointment confirmed' });

      expect(screen.queryByRole('link', { name: previewLabel })).not.toBeInTheDocument();
      expect(fetchMock).toHaveBeenCalledOnce();
    });

    it('accepts an authoritative no-deposit result without bypassing the displayed fingerprint', async () => {
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(receipt({ deposit: { required: false } })), { status: 201 }));
      renderBasicConfirm({ customerPaymentPreviewEnabled: true });
      fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));

      expect(await screen.findByRole('link', { name: previewLabel })).toHaveAttribute('href', `${managePath}#customer-payment-preview`);
    });

    it('keeps the preview hidden when a required deposit was displayed', async () => {
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(receipt()), { status: 201 }));
      renderBasicConfirm({ customerPaymentPreviewEnabled: true, depositFingerprint: 'deposit-v1:cad:2500', depositDisclosure: { label: '$25 deposit required', amountCents: 2500 } });
      fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));
      await screen.findByRole('heading', { name: 'Appointment confirmed' });

      expect(screen.queryByRole('link', { name: previewLabel })).not.toBeInTheDocument();
      expect(JSON.parse(fetchMock.mock.calls[0]![1].body).expectedDepositFingerprint).toBe('deposit-v1:cad:2500');
    });

    it('preserves required-deposit checkout and never offers a competing preview', async () => {
      const navigateToCheckout = vi.fn();
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(receipt({
        appointment: { id: 'appt_hold', status: 'awaiting_payment' },
        deposit: { required: true, checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_1', holdExpiresAt: '2030-03-20T15:35:00Z' },
      })), { status: 201 }));
      renderBasicConfirm({ customerPaymentPreviewEnabled: true, navigateToCheckout });
      fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));
      await waitFor(() => expect(navigateToCheckout).toHaveBeenCalledOnce());

      expect(navigateToCheckout).toHaveBeenCalledWith('https://checkout.stripe.com/c/pay/cs_1');
      expect(screen.queryByRole('link', { name: previewLabel })).not.toBeInTheDocument();
      expect(screen.queryByRole('heading', { name: 'Appointment confirmed' })).not.toBeInTheDocument();
    });

    it('does not infer payment eligibility from a recovered receipt', async () => {
      publicRecoveryMock.read.mockReturnValue({
        version: 1,
        salonId: 'salon_internal_a',
        attemptId: '11111111-1111-4111-8111-111111111111',
        recoveryKey: '22222222-2222-4222-8222-222222222222',
        confirmationPath: `${window.location.pathname}${window.location.search}`,
        state: 'resolved',
        response: receipt({
          appointmentId: 'appt_confirmed',
          appointment: { id: 'appt_confirmed', status: 'confirmed', startTime: '2030-01-02T15:00:00Z', totalDurationMinutes: 75, bookingTaxSnapshot: { invoiceTotalCents: 7345, currency: 'CAD' } },
          services: [{ service: { id: 'booked-service', name: 'Original service' }, priceAtBooking: 6500, durationAtBooking: 75 }],
          addOns: [],
        }),
      });
      renderBasicConfirm({ salonId: 'salon_internal_a', customerPaymentPreviewEnabled: true });
      await screen.findByRole('heading', { name: 'Appointment confirmed' });

      expect(screen.queryByRole('link', { name: previewLabel })).not.toBeInTheDocument();
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  it('puts the confirmed arrival before the receipt and focuses it once', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      data: {
        appointment: { id: 'appt_confirmed', status: 'confirmed' },
        manageUrl: 'https://salon-a.test/en/salon-a/manage/confirmed-token',
      },
    }), { status: 201 }));

    renderBasicConfirm();
    fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));

    const statusHeading = await screen.findByRole('heading', { name: 'Appointment confirmed' });
    const summary = screen.getByTestId('booking-confirmed-summary');

    expect(statusHeading.compareDocumentPosition(summary) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(statusHeading).toHaveFocus();
    expect(scrollToMock).toHaveBeenCalledWith({ top: 0, behavior: 'auto' });
    expect(screen.getByTestId('booking-success-celebration')).toHaveAttribute('aria-hidden', 'true');
    expect(screen.queryByText('Your time is reserved.')).not.toBeInTheDocument();
    expect(screen.queryByText('Appointment summary')).not.toBeInTheDocument();
    expect(screen.getByText('You can cancel or choose a new time online anytime. Please let us know as soon as your plans change.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /manage appointment/i })).toBeInTheDocument();
  });

  it('shows configurable encouragement after confirmation and opens a server-validated next booking', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ data: {
      appointment: { id: 'appt_confirmed', status: 'confirmed' },
      manageUrl: 'https://salon-a.test/en/salon-a/manage/confirmed-token',
    } }), { status: 201 }));
    renderBasicConfirm({ salonId: 'salon_internal_a', rebookingSettings: { enabled: true, intervalWeeks: 4, message: 'Choose your next spot.' } });

    expect(screen.queryByText('Why not book your next visit now?')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));
    const heading = await screen.findByText('Why not book your next visit now?');

    expect(screen.getByTestId('booking-confirmed-summary').compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText('We recommend visiting every 4 weeks.')).toBeVisible();
    expect(screen.getByText('Choose your next spot.')).toBeVisible();

    publicRecoveryMock.read.mockReturnValue({ state: 'resolved', attemptId: 'finished-attempt' });
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ data: { bookingUrl: '/en/salon-a/book/time?date=2026-04-17' } }), { status: 200 }));
    fireEvent.click(screen.getByRole('button', { name: 'Book my next appointment' }));
    await waitFor(() => expect(routerPush).toHaveBeenCalledWith('/en/salon-a/book/time?date=2026-04-17'));

    expect(fetchMock).toHaveBeenLastCalledWith('/api/public/appointments/manage/confirmed-token/next-booking?locale=en', { cache: 'no-store' });
    expect(clearBookingState).toHaveBeenCalled();
  });

  it.each(['pending', 'awaiting_payment'])('does not encourage a second booking for %s', async (status) => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ data: {
      appointment: { id: 'appt_request', status },
      manageUrl: 'https://salon-a.test/en/salon-a/manage/request-token',
    } }), { status: 201 }));
    renderBasicConfirm({ salonId: 'salon_internal_a', rebookingSettings: { enabled: true, intervalWeeks: 3, message: 'Secure your next spot now.' } });
    fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());

    expect(screen.queryByRole('button', { name: 'Book my next appointment' })).not.toBeInTheDocument();
  });

  it('keeps the confirmed receipt and attempt when next booking is unavailable', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ data: {
      appointment: { id: 'appt_confirmed', status: 'confirmed' },
      manageUrl: 'https://salon-a.test/en/salon-a/manage/confirmed-token',
    } }), { status: 201 }));
    renderBasicConfirm({ salonId: 'salon_internal_a', rebookingSettings: { enabled: true, intervalWeeks: 3, message: 'Secure your next spot now.' } });
    fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));
    await screen.findByText('Why not book your next visit now?');
    publicRecoveryMock.read.mockReturnValue({ state: 'resolved', attemptId: 'finished-attempt' });
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 404 }));
    fireEvent.click(screen.getByRole('button', { name: 'Book my next appointment' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Your confirmed appointment is unchanged');
    expect(publicRecoveryMock.clear).not.toHaveBeenCalled();
    expect(routerPush).not.toHaveBeenCalled();
    expect(screen.getByRole('heading', { name: 'Appointment confirmed' })).toBeVisible();
  });

  it('shows encouragement on a recovered confirmed receipt without submitting again', async () => {
    publicRecoveryMock.read.mockReturnValue({
      version: 1,
      salonId: 'salon_internal_a',
      attemptId: '11111111-1111-4111-8111-111111111111',
      recoveryKey: '22222222-2222-4222-8222-222222222222',
      confirmationPath: `${window.location.pathname}${window.location.search}`,
      state: 'resolved',
      response: { data: {
        appointmentId: 'appt_receipt',
        appointment: { id: 'appt_receipt', status: 'confirmed', startTime: '2030-01-02T15:00:00Z', totalDurationMinutes: 75, bookingTaxSnapshot: { invoiceTotalCents: 7345, currency: 'CAD' } },
        services: [{ service: { id: 'booked-service', name: 'Original booked service' }, priceAtBooking: 6500, durationAtBooking: 75 }],
        addOns: [],
        manageUrl: 'https://example.test/manage/receipt',
      } },
    });
    renderBasicConfirm({ salonId: 'salon_internal_a', rebookingSettings: { enabled: true, intervalWeeks: 3, message: 'Secure your next spot now.' } });

    expect(await screen.findByRole('button', { name: 'Book my next appointment' })).toBeVisible();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not clear an intervening pending attempt when the handoff returns', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ data: {
      appointment: { id: 'appt_confirmed', status: 'confirmed' },
      manageUrl: 'https://salon-a.test/en/salon-a/manage/confirmed-token',
    } }), { status: 201 }));
    renderBasicConfirm({ salonId: 'salon_internal_a', rebookingSettings: { enabled: true, intervalWeeks: 3, message: 'Secure your next spot now.' } });
    fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));
    await screen.findByText('Why not book your next visit now?');
    publicRecoveryMock.read.mockReturnValue({ state: 'resolved', attemptId: 'finished-attempt' });
    let finish!: (response: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => {
      finish = resolve;
    }));
    fireEvent.click(screen.getByRole('button', { name: 'Book my next appointment' }));
    publicRecoveryMock.read.mockReturnValue({ state: 'pending', attemptId: 'new-attempt' });
    await act(async () => finish(new Response(JSON.stringify({ data: { bookingUrl: '/en/salon-a/book/time?date=2026-04-10' } }), { status: 200 })));

    expect(await screen.findByRole('alert')).toHaveTextContent('Your confirmed appointment is unchanged');
    expect(publicRecoveryMock.clear).not.toHaveBeenCalled();
    expect(routerPush).not.toHaveBeenCalled();
  });

  it.each(['default_on', 'default_off'] as const)('preserves the %s appointment-text default without opting into promotions', async (smsBookingDefault) => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      data: { appointment: { id: 'appt_confirmed', status: 'confirmed' } },
    }), { status: 201 }));
    renderBasicConfirm({ smsBookingDefault });

    expect(screen.getByRole('checkbox', { name: smsConsentLabel }).matches(':checked')).toBe(smsBookingDefault === 'default_on');
    expect(screen.getByRole('checkbox', { name: smsPromotionsLabel })).not.toBeChecked();
    expect(screen.getByText(smsConsentLabel)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));

    expect(await screen.findByRole('heading', { name: 'Appointment confirmed' })).toBeInTheDocument();
    expect(JSON.parse(fetchMock.mock.calls[0]?.[1]?.body)).toMatchObject({
      smsConsent: {
        granted: smsBookingDefault === 'default_on',
        wordingVersion: 'booking-sms-separated-v3',
        selection: smsBookingDefault,
        promotionsGranted: false,
      },
    });
  });

  it('records checking then unchecking appointment texts as an explicit opt-out without changing promotions', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      data: { appointment: { id: 'appt_confirmed', status: 'confirmed' } },
    }), { status: 201 }));
    renderBasicConfirm();
    fireEvent.click(screen.getByRole('checkbox', { name: smsConsentLabel }));
    fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));

    await screen.findByRole('heading', { name: 'Appointment confirmed' });

    expect(JSON.parse(fetchMock.mock.calls[0]?.[1]?.body)).toMatchObject({
      smsConsent: {
        granted: false,
        wordingVersion: 'booking-sms-separated-v3',
        selection: 'explicit_off',
        promotionsGranted: false,
      },
    });
  });

  it('starts unchecked for a default-off salon and captures an explicit enable', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      data: { appointment: { id: 'appt_confirmed', status: 'confirmed' } },
    }), { status: 201 }));
    renderBasicConfirm({ smsBookingDefault: 'default_off' });
    const reminders = screen.getByRole('checkbox', { name: smsConsentLabel });

    expect(reminders).not.toBeChecked();

    fireEvent.click(reminders);
    fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));

    await screen.findByRole('heading', { name: 'Appointment confirmed' });

    expect(JSON.parse(fetchMock.mock.calls[0]?.[1]?.body)).toMatchObject({
      smsConsent: { granted: true, selection: 'explicit_on', promotionsGranted: false },
    });
  });

  it('does not render or submit the SMS control when online booking reminders are disabled', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      data: { appointment: { id: 'appt_confirmed', status: 'confirmed' } },
    }), { status: 201 }));
    renderBasicConfirm({ smsBookingDefault: 'disabled' });

    expect(screen.queryByRole('checkbox', { name: smsConsentLabel })).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: smsPromotionsLabel })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));

    await screen.findByRole('heading', { name: 'Appointment confirmed' });

    expect(JSON.parse(fetchMock.mock.calls[0]?.[1]?.body).smsConsent).toBeUndefined();
  });

  describe('assistant handoff confirmation', () => {
    const confirmedHandoff = {
      kind: 'booking_status',
      operation: { capability: 'capability', revision: 1, fingerprint: 'a'.repeat(64), expiresAt: '2030-01-01T00:00:00.000Z' },
      status: 'confirmed',
      review: {},
      appointment: null,
      payment: null,
      lastFailure: null,
    };

    beforeEach(() => {
      navigationMock.searchParams = new URLSearchParams('techId=tech_1&bookingFlow=assistant');
      normalBookingMock.confirm.mockResolvedValue(confirmedHandoff);
    });

    it.each(['prepare', 'confirm'])('keeps unavailable-time recovery accurate after a %s rejection', async (stage) => {
      if (stage === 'prepare') {
        normalBookingMock.confirm.mockRejectedValueOnce(new normalBookingMock.NormalBookingRecoveryError('slot_unavailable'));
      } else {
        normalBookingMock.confirm.mockResolvedValueOnce({ ...confirmedHandoff, status: 'not_created', lastFailure: 'slot_unavailable' });
      }
      renderBasicConfirm({ salonId: 'salon-id', baseServiceId: 'srv_1', selectedAddOns: [] });
      await waitFor(() => expect(screen.getByRole('button', { name: /confirm appointment/i })).toBeEnabled());
      fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));

      expect(await screen.findByText('That time is no longer available')).toBeInTheDocument();
      expect(screen.getByText('Your service selection is saved. Choose another time to finish booking.')).toBeInTheDocument();
      expect(screen.queryByText(/someone else reserved/i)).not.toBeInTheDocument();
      expect(screen.queryByText('Appointment confirmed')).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Choose another time' }));

      expect(routerBack).toHaveBeenCalledTimes(1);
      expect(clearBookingState).not.toHaveBeenCalled();
    });

    it('uses the existing contact and default-on reminder form through the durable assistant coordinator exactly once', async () => {
      let finishRecovery!: (value: null) => void;
      normalBookingMock.recover.mockReturnValue(new Promise<null>((resolve) => {
        finishRecovery = resolve;
      }));
      renderBasicConfirm({ salonId: 'salon-id', baseServiceId: 'srv_1', selectedAddOns: [], timeStr: '9:00' });
      await waitFor(() => expect(normalBookingMock.recover).toHaveBeenCalledWith('salon-id'));

      const confirm = screen.getByRole('button', { name: /confirm appointment/i });

      expect(confirm).toBeDisabled();
      expect(screen.getByRole('status')).toHaveTextContent('Checking your booking status');

      fireEvent.click(confirm);

      expect(normalBookingMock.confirm).not.toHaveBeenCalled();

      await act(async () => finishRecovery(null));
      await waitFor(() => expect(confirm).toBeEnabled());
      fireEvent.click(confirm);
      fireEvent.click(confirm);

      await waitFor(() => expect(normalBookingMock.confirm).toHaveBeenCalledTimes(1));

      expect(normalBookingMock.confirm).toHaveBeenCalledWith(expect.objectContaining({
        salonId: 'salon-id',
        booking: expect.objectContaining({
          appointmentTime: '09:00',
          clientName: 'Ava',
          clientEmail: 'ava@example.com',
          clientPhone: '4165550101',
          smsConsent: {
            granted: true,
            wordingVersion: 'booking-sms-separated-v3',
            selection: 'default_on',
            promotionsGranted: false,
          },
        }),
      }));
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('passes an explicit combined opt-out through the same durable coordinator', async () => {
      renderBasicConfirm({ salonId: 'salon-id', baseServiceId: 'srv_1', selectedAddOns: [] });
      await waitFor(() => expect(normalBookingMock.recover).toHaveBeenCalledWith('salon-id'));
      await waitFor(() => expect(screen.getByRole('button', { name: /confirm appointment/i })).toBeEnabled());

      fireEvent.click(screen.getByRole('checkbox', { name: smsConsentLabel }));
      fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));

      await waitFor(() => expect(normalBookingMock.confirm).toHaveBeenCalledTimes(1));

      expect(normalBookingMock.confirm.mock.calls[0]?.[0]).toMatchObject({
        booking: {
          smsConsent: { granted: false, selection: 'explicit_off', promotionsGranted: false },
        },
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('never falls through to the legacy appointment POST when the durable handoff is missing', async () => {
      normalBookingMock.confirm.mockRejectedValue(new normalBookingMock.NormalBookingRecoveryError('handoff_missing'));
      renderBasicConfirm({ salonId: 'salon-id', baseServiceId: 'srv_1', selectedAddOns: [] });
      await waitFor(() => expect(normalBookingMock.recover).toHaveBeenCalledWith('salon-id'));
      await waitFor(() => expect(screen.getByRole('button', { name: /confirm appointment/i })).toBeEnabled());

      fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));

      expect(await screen.findByRole('alert')).toHaveTextContent('normal booking: handoff_missing');
      expect(normalBookingMock.confirm).toHaveBeenCalledTimes(1);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('adopts a changed required deposit, then waits for a second explicit confirmation', async () => {
      normalBookingMock.confirm
        .mockRejectedValueOnce(new normalBookingMock.NormalBookingRecoveryError('deposit_changed', {
          deposit: {
            required: true,
            amountCents: 2500,
            currency: 'CAD',
            fingerprint: 'deposit-v1:cad:2500',
          },
          confirmationMode: 'request_approval',
        }))
        .mockResolvedValueOnce(confirmedHandoff);

      renderBasicConfirm({ salonId: 'salon-id', baseServiceId: 'srv_1', selectedAddOns: [] });
      await waitFor(() => expect(screen.getByRole('button', { name: /confirm appointment/i })).toBeEnabled());

      fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));

      expect(await screen.findByRole('alert')).toHaveTextContent('The deposit required for this booking changed. Please review it and confirm again.');
      expect(screen.getByTestId('booking-deposit-disclosure')).toHaveTextContent('$25.00');
      expect(screen.getByRole('button', { name: /request this time/i })).toBeEnabled();
      expect(normalBookingMock.confirm).toHaveBeenCalledTimes(1);

      fireEvent.click(screen.getByRole('button', { name: /request this time/i }));

      await waitFor(() => expect(normalBookingMock.confirm).toHaveBeenCalledTimes(2));

      expect(normalBookingMock.confirm.mock.calls[1]?.[0]).toMatchObject({
        booking: {
          expectedDepositFingerprint: 'deposit-v1:cad:2500',
        },
        displayed: { confirmationMode: 'request_approval' },
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('adopts a changed no-deposit result and still requires a second explicit confirmation', async () => {
      normalBookingMock.confirm
        .mockRejectedValueOnce(new normalBookingMock.NormalBookingRecoveryError('deposit_changed', {
          deposit: {
            required: false,
            fingerprint: 'deposit-v1:none',
          },
          confirmationMode: 'instant',
        }))
        .mockResolvedValueOnce(confirmedHandoff);

      renderBasicConfirm({
        salonId: 'salon-id',
        baseServiceId: 'srv_1',
        selectedAddOns: [],
        depositDisclosure: {
          label: '$25.00 deposit required to book — applied to your service total.',
          amountCents: 2500,
        },
        depositFingerprint: 'deposit-v1:cad:2500',
      });
      await waitFor(() => expect(screen.getByRole('button', { name: /confirm appointment/i })).toBeEnabled());

      fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));

      expect(await screen.findByRole('alert')).toHaveTextContent('The deposit required for this booking changed. Please review it and confirm again.');
      expect(screen.queryByTestId('booking-deposit-disclosure')).not.toBeInTheDocument();
      expect(normalBookingMock.confirm).toHaveBeenCalledTimes(1);

      fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));

      await waitFor(() => expect(normalBookingMock.confirm).toHaveBeenCalledTimes(2));

      expect(normalBookingMock.confirm.mock.calls[1]?.[0]).toMatchObject({
        booking: {
          expectedDepositFingerprint: 'deposit-v1:none',
        },
        displayed: { confirmationMode: 'instant' },
      });
    });

    it('refreshes the confirmation mode when the upstream salon setting changes', async () => {
      const view = renderBasicConfirm({
        salonId: 'salon-id',
        baseServiceId: 'srv_1',
        selectedAddOns: [],
        salonConfirmsManually: false,
      });
      await waitFor(() => expect(screen.getByRole('button', { name: /confirm appointment/i })).toBeEnabled());

      view.rerender(
        <BookConfirmClient
          services={[{ id: 'srv_1', name: 'Gel Manicure', price: 65, duration: 75 }]}
          subtotalBeforeDiscount={65}
          discountAmount={0}
          totalPrice={65}
          totalDuration={75}
          technician={{ id: 'tech_1', name: 'Taylor', imageUrl: '/tech.jpg' }}
          salonSlug="salon-a"
          salonId="salon-id"
          dateStr="2026-03-20"
          timeStr="10:00"
          bookingFlow={[]}
          location={null}
          baseServiceId="srv_1"
          selectedAddOns={[]}
          salonConfirmsManually
        />,
      );

      const requestButton = await screen.findByRole('button', { name: /request this time/i });
      fireEvent.click(requestButton);

      await waitFor(() => expect(normalBookingMock.confirm).toHaveBeenCalledTimes(1));

      expect(normalBookingMock.confirm.mock.calls[0]?.[0]).toMatchObject({
        displayed: { confirmationMode: 'request_approval' },
      });
    });

    it('starts another booking only after confirmed recovery and clears this tenant flow', async () => {
      normalBookingMock.recover.mockResolvedValue(confirmedHandoff);
      sessionStorage.setItem('luster.normal-confirm-handoff.v1.salon-id', JSON.stringify({ flowToken: 'v1.123e4567-e89b-12d3-a456-426614174000.1.signed', expiresAt: '2030-01-01T00:00:00.000Z' }));
      sessionStorage.setItem('luster.customer-assistant.conversation.salon-a', 'conversation');
      localStorage.setItem('luster.customer-booking.operation.salon-id', 'legacy');
      renderBasicConfirm({ salonId: 'salon-id', baseServiceId: 'srv_1', selectedAddOns: [] });

      const start = await screen.findByRole('button', { name: 'Start another booking' });
      fireEvent.click(start);

      expect(clearBookingState).toHaveBeenCalledTimes(1);
      expect(sessionStorage.getItem('luster.normal-confirm-handoff.v1.salon-id')).toBeNull();
      expect(sessionStorage.getItem('luster.customer-assistant.conversation.salon-a')).toBeNull();
      expect(localStorage.getItem('luster.customer-booking.operation.salon-id')).toBeNull();
      expect(routerPush).toHaveBeenCalledWith(expect.stringContaining('/book/service'));
    });

    it('does not offer another booking while payment is required', async () => {
      normalBookingMock.recover.mockResolvedValue({ ...confirmedHandoff, status: 'payment_required' });
      renderBasicConfirm({ salonId: 'salon-id', baseServiceId: 'srv_1', selectedAddOns: [] });

      await screen.findByText('Payment is required to complete this booking.');

      expect(screen.queryByRole('button', { name: 'Start another booking' })).not.toBeInTheDocument();
    });
  });

  it('shows a post-submit STOP state without exposing it before the booking is created', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      data: {
        appointment: { id: 'appt_confirmed', status: 'confirmed' },
        smsReminderStatus: 'opted_out',
      },
    }), { status: 201 }));
    renderBasicConfirm();

    expect(screen.queryByText(/has opted out of texts/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));

    expect(await screen.findByText(/has opted out of texts/i)).toBeInTheDocument();
    expect(screen.queryByText(/will be sent by text/i)).not.toBeInTheDocument();
  });

  it('renders an approval request as pending without confirmed/checkmark celebration semantics', async () => {
    bookingExperienceMock.confirmationMessage
      = 'Your appointment is confirmed. We look forward to seeing you.';
    Object.assign(bookingExperienceMock.policy, {
      enabled: true,
      title: 'Confirmed appointment policy',
      text: 'This policy applies after confirmation.',
      showBeforeConfirmation: false,
      showAfterConfirmation: true,
    });
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      data: {
        appointment: { id: 'appt_pending', status: 'pending' },
        manageUrl: 'https://salon-a.test/en/salon-a/manage/pending-token',
      },
    }), { status: 201 }));

    const { container } = renderBasicConfirm();
    fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));

    expect(await screen.findByRole('heading', { name: 'Request received' })).toBeInTheDocument();
    expect(screen.getByText(/awaiting salon approval/i)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /manage this request/i })).toBeInTheDocument();
    expect(screen.queryByTestId('booking-success-celebration')).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Appointment confirmed' })).not.toBeInTheDocument();
    expect(screen.queryByText('Your time is reserved.')).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /google calendar/i })).not.toBeInTheDocument();
    expect(screen.queryByTestId('booking-confirmation-message')).not.toBeInTheDocument();
    expect(screen.queryByTestId('booking-policy-after-confirmation')).not.toBeInTheDocument();
    expect(screen.queryByText(/Your appointment is confirmed/)).not.toBeInTheDocument();
    expect(screen.queryByText(/This policy applies after confirmation/)).not.toBeInTheDocument();
    expect(screen.queryByText(/We’ll text you before your visit|We'll text you before your visit/)).not.toBeInTheDocument();
    expect(screen.getByText(/You can cancel or choose a new time online anytime/)).toBeInTheDocument();
    expect(container.querySelector('.lucide-sparkles')).not.toBeInTheDocument();
  });

  it.each([400, 409, 422, 500, 503])(
    'keeps HTTP %s in diagnostics but never exposes it or a technical code in public fallback copy',
    async (status) => {
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
        error: {
          code: `HTTP_${status}`,
          message: `Request failed with status ${status}`,
        },
      }), { status }));

      renderBasicConfirm();
      fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));

      const alert = await screen.findByRole('alert');

      expect(alert).toHaveTextContent(BOOKING_CONFIRM_FALLBACK_MESSAGE_FOR_TEST);
      expect(alert).not.toHaveTextContent(String(status));
      expect(alert).not.toHaveTextContent(`HTTP_${status}`);
      expect(screen.getByRole('button', { name: /confirm appointment/i })).toBeEnabled();
      expect(consoleError).toHaveBeenCalledWith(
        'Booking API error:',
        expect.objectContaining({ status }),
      );

      consoleError.mockRestore();
    },
  );

  it.each([
    {
      code: 'BOOKING_POLICY_ACKNOWLEDGMENT_REQUIRED',
      status: 400,
      body: {
        error: {
          code: 'BOOKING_POLICY_ACKNOWLEDGMENT_REQUIRED',
          message: HOSTILE_SERVER_MESSAGE_FOR_TEST,
        },
        bookingPolicy: {
          enabled: true,
          title: 'Current booking policy',
          text: 'Review the current cancellation policy.',
          showAfterConfirmation: true,
          acknowledgment: {
            required: true,
            text: 'I understand the current booking policy.',
          },
          version: `policy-v1:${'a'.repeat(64)}`,
        },
      },
      expected: 'Review and acknowledge the booking policy before confirming.',
    },
    {
      code: 'ACKNOWLEDGMENT_ATTEMPT_REUSED',
      status: 409,
      body: {
        error: {
          code: 'ACKNOWLEDGMENT_ATTEMPT_REUSED',
          message: HOSTILE_SERVER_MESSAGE_FOR_TEST,
        },
      },
      expected: 'This booking attempt changed. Please confirm the appointment again.',
    },
    {
      code: 'CONTACT_IDENTITY_CONFLICT',
      status: 409,
      body: {
        error: {
          code: 'CONTACT_IDENTITY_CONFLICT',
          message: HOSTILE_SERVER_MESSAGE_FOR_TEST,
        },
        bookingAttemptOutcome: 'resolved_failure',
      },
      expected: 'Check that the phone number and email belong together for this booking.',
    },
    {
      code: 'CLIENT_BOOKING_BLOCKED',
      status: 403,
      body: {
        error: {
          code: 'CLIENT_BOOKING_BLOCKED',
          message: HOSTILE_SERVER_MESSAGE_FOR_TEST,
        },
        bookingAttemptOutcome: 'resolved_failure',
      },
      expected: 'We couldn\'t complete your booking. Please contact the salon and quote code 060.',
    },
    {
      code: 'EXISTING_APPOINTMENT',
      status: 409,
      body: {
        error: {
          code: 'EXISTING_APPOINTMENT',
          message: HOSTILE_SERVER_MESSAGE_FOR_TEST,
        },
        bookingAttemptOutcome: 'resolved_failure',
      },
      expected: 'We could not verify these contact details.',
    },
    {
      code: 'DEPOSIT_HOLD_ACTIVE',
      status: 409,
      body: {
        error: {
          code: 'DEPOSIT_HOLD_ACTIVE',
          message: HOSTILE_SERVER_MESSAGE_FOR_TEST,
          details: { holdExpiresAt: '2030-03-20T15:35:00.000Z' },
        },
      },
      expected: 'You have a booking waiting for its deposit',
    },
    {
      code: 'SMART_FIT_CHANGED',
      status: 409,
      body: {
        error: {
          code: 'SMART_FIT_CHANGED',
          message: HOSTILE_SERVER_MESSAGE_FOR_TEST,
          details: {
            refreshAvailability: true,
            breakdown: {
              subtotalBeforeDiscountCents: 6500,
              discountAmountCents: 0,
              discountType: null,
              discountLabel: null,
              finalTotalCents: 6500,
            },
          },
        },
      },
      expected: SMART_FIT_STALE_FALLBACK_MESSAGE_FOR_TEST,
    },
  ])('maps recognized $code failures to client-owned copy', async ({ code, status, body, expected }) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }));

    renderBasicConfirm();
    fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));

    expect(await screen.findByText(expected, { exact: false })).toBeInTheDocument();

    if (code === 'CLIENT_BOOKING_BLOCKED') {
      expect(screen.getByRole('alert')).toHaveTextContent(expected);
      expect(screen.getByRole('alert')).not.toHaveTextContent(/blocked|contact details|try again/i);
    }

    expect(document.body).not.toHaveTextContent(HOSTILE_SERVER_MESSAGE_FOR_TEST);
    expect(document.body).not.toHaveTextContent('SQLSTATE 23505');
    expect(document.body).not.toHaveTextContent('/api/appointments');
  });

  it('keeps legacy existing-appointment errors inline instead of replacing Confirm with a dead end', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      error: {
        code: 'EXISTING_APPOINTMENT',
        message: 'You already have an upcoming appointment.',
      },
      bookingAttemptOutcome: 'resolved_failure',
    }), { status: 409 }));

    render(
      <BookConfirmClient
        services={[{ id: 'srv_1', name: 'Gel Manicure', price: 65, duration: 75 }]}
        subtotalBeforeDiscount={65}
        discountAmount={0}
        totalPrice={65}
        totalDuration={75}
        technician={{ id: 'tech_1', name: 'Taylor', imageUrl: '/tech.jpg' }}
        salonSlug="salon-a"
        dateStr="2026-03-20"
        timeStr="10:00"
        bookingFlow={[]}
        location={null}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent('We could not verify these contact details.');
    expect(screen.queryByTestId('existing-appointment-send-link')).not.toBeInTheDocument();
    expect(screen.queryByRole('complementary', { name: 'Existing appointment options' })).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Review & confirm' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /confirm appointment/i })).toBeEnabled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not show an upcoming-appointment prompt during normal confirmation', () => {
    renderBasicConfirm();

    expect(screen.queryByRole('link', { name: 'View my appointments' })).not.toBeInTheDocument();
    expect(screen.queryByRole('complementary', { name: 'Existing appointment options' })).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /confirm appointment/i })).toBeEnabled();
  });

  describe('booking policy presentation', () => {
    const initialPolicyVersion = `policy-v1:${'a'.repeat(64)}`;
    const updatedPolicyVersion = `policy-v1:${'b'.repeat(64)}`;
    const acknowledgmentText
      = 'I understand this appointment reserves the technician’s time. If I cannot attend, I will contact the salon as soon as possible.';
    const renderReview = () => render(
      <BookConfirmClient
        services={[{ id: 'srv_1', name: 'Gel Manicure', price: 65, duration: 75 }]}
        subtotalBeforeDiscount={65}
        discountAmount={0}
        totalPrice={65}
        totalDuration={75}
        technician={{ id: 'tech_1', name: 'Taylor', imageUrl: '/tech.jpg' }}
        salonSlug="salon-a"
        dateStr="2026-03-20"
        timeStr="10:00"
        bookingFlow={[]}
        location={null}
      />,
    );

    const enablePolicy = (overrides: Partial<typeof bookingExperienceMock.policy> = {}) => {
      Object.assign(bookingExperienceMock.policy, {
        enabled: true,
        title: 'Deposit and cancellation policy',
        text: 'Please provide at least 24 hours’ notice for cancellations.',
        showBeforeConfirmation: true,
        showAfterConfirmation: true,
        ...overrides,
      });
    };

    it('groups the total, meaningful cancellation copy, and policy before the final action', () => {
      enablePolicy();
      Object.assign(bookingExperienceMock.quickFacts.appointmentOnly, { enabled: true, label: 'Appointment only' });
      Object.assign(bookingExperienceMock.quickFacts.cancellationNotice, { enabled: true, label: '24-hour cancellation policy' });
      renderReview();
      const summary = screen.getByTestId('booking-review-summary');
      const contact = screen.getByText('Your details');
      const closing = screen.getByTestId('booking-review-closing');
      const confirm = screen.getByRole('button', { name: /confirm appointment/i });

      expect(summary.compareDocumentPosition(contact) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(contact.compareDocumentPosition(closing) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(closing.nextElementSibling).toBe(confirm);
      expect(within(closing).getByText('24-hour cancellation policy')).toBeInTheDocument();
      expect(within(closing).getByRole('button', { name: 'View policy' })).toBeInTheDocument();
      expect(screen.queryByText('Appointment only')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /change time or services/i })).not.toBeInTheDocument();
    });

    it('keeps long cancellation labels readable and the full policy title available in its dialog', () => {
      const longLabel = 'A'.repeat(40);
      const longPolicyTitle = 'P'.repeat(60);
      enablePolicy({ title: longPolicyTitle });
      Object.assign(bookingExperienceMock.quickFacts.cancellationNotice, { enabled: true, label: longLabel });
      renderReview();

      expect(screen.getByText(longLabel)).not.toHaveClass('whitespace-nowrap');
      expect(screen.queryByText(longPolicyTitle)).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'View policy' }));

      expect(screen.getByRole('dialog')).toHaveAccessibleName(longPolicyTitle);
      expect(screen.getByRole('heading', { level: 2, name: longPolicyTitle })).not.toHaveClass('whitespace-nowrap');
    });

    it('honors the before-confirmation placement flag', () => {
      enablePolicy({ showBeforeConfirmation: false });

      renderReview();

      expect(screen.queryByTestId('booking-policy-before-confirmation')).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: /confirm appointment/i })).toBeInTheDocument();
    });

    it('requires an unchecked acknowledgment inside the forced policy card for a new public booking', async () => {
      enablePolicy({
        showBeforeConfirmation: false,
        acknowledgment: {
          required: true,
          text: acknowledgmentText,
        },
        version: initialPolicyVersion,
      });
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
        data: {
          appointment: {
            id: 'appt_acknowledged',
          },
        },
      }), { status: 201 }));

      renderReview();

      const policy = screen.getByTestId('booking-review-closing');
      const acknowledgment = screen.getByTestId('booking-policy-acknowledgment');
      const checkbox = within(acknowledgment).getByRole('checkbox', {
        name: /I understand this appointment reserves the technician’s time[\s\S]*Required/iu,
      });
      const confirm = screen.getByRole('button', {
        name: /confirm appointment/i,
      });

      expect(policy).toContainElement(acknowledgment);
      expect(policy.nextElementSibling).toBe(confirm);
      expect(checkbox).not.toBeChecked();
      expect(checkbox).toBeRequired();
      expect(confirm).toBeDisabled();
      expect(acknowledgment).toHaveTextContent(acknowledgmentText);
      expect(within(acknowledgment).getByText('Required', { exact: true })).toBeVisible();
      expect(checkbox).toHaveAccessibleName(`${acknowledgmentText} Required`);
      expect(
        within(acknowledgment).getByText(acknowledgmentText),
      ).toHaveClass('whitespace-pre-line');
      expect(acknowledgment).toHaveTextContent(
        'Check the box to confirm your appointment.',
      );
      expect(acknowledgment).not.toHaveTextContent(/payment authorization|store a card|charge a fee/i);

      fireEvent.click(checkbox);

      await waitFor(() => expect(confirm).toBeEnabled());
      fireEvent.click(confirm);

      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      const requestBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));

      expect(requestBody.bookingPolicyAcknowledgment).toEqual({
        accepted: true,
        version: initialPolicyVersion,
        attemptId: expect.stringMatching(
          /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu,
        ),
      });
    });

    it('does not render or submit acknowledgment for an optional policy', async () => {
      enablePolicy();
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
        data: {
          appointment: {
            id: 'appt_optional_policy',
          },
        },
      }), { status: 201 }));

      renderReview();

      expect(
        screen.queryByTestId('booking-policy-acknowledgment'),
      ).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', {
        name: /confirm appointment/i,
      }));

      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      const requestBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));

      expect(requestBody).not.toHaveProperty('bookingPolicyAcknowledgment');
    });

    it('adopts a newly required policy without losing the stale page booking state or auto-submitting', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      navigationMock.searchParams = new URLSearchParams(
        'techId=tech_1&serviceIds=srv_1&smartFitDiscountCents=650&smartFitTotalCents=5850',
      );
      enablePolicy({
        acknowledgment: {
          required: false,
          text: null,
        },
        version: null,
      });
      const newlyRequiredAcknowledgment
        = 'I understand this appointment reserves the technician’s time.\nI will contact the salon if I cannot attend.';
      fetchMock
        .mockResolvedValueOnce(new Response(JSON.stringify({
          error: 'BOOKING_POLICY_ACKNOWLEDGMENT_REQUIRED',
          message: 'Review and acknowledge the booking policy before confirming.',
          bookingPolicy: {
            enabled: true,
            title: 'Current booking policy',
            text: 'The salon now requires acknowledgment before booking.',
            showOnServicePage: true,
            showBeforeConfirmation: true,
            showAfterConfirmation: true,
            showInConfirmationEmail: true,
            acknowledgment: {
              required: true,
              text: newlyRequiredAcknowledgment,
            },
            version: updatedPolicyVersion,
          },
        }), { status: 400 }))
        .mockResolvedValueOnce(new Response(JSON.stringify({
          data: {
            appointment: {
              id: 'appt_after_acknowledgment_required',
            },
          },
        }), { status: 201 }));

      renderReview();

      await waitFor(() => {
        expect(screen.getByLabelText('Customer name')).toHaveValue('Ava');
      });

      expect(
        screen.queryByTestId('booking-policy-acknowledgment'),
      ).not.toBeInTheDocument();
      expect(screen.getByTestId('smart-fit-review')).toBeInTheDocument();

      fireEvent.change(screen.getByLabelText('Customer name'), {
        target: { value: 'Ava Chen' },
      });
      const initialConfirm = screen.getByRole('button', {
        name: /confirm appointment/i,
      });

      expect(initialConfirm).toBeEnabled();

      fireEvent.click(initialConfirm);

      expect(await screen.findByRole('alert')).toHaveTextContent(
        'Review and acknowledge the booking policy before confirming.',
      );

      fireEvent.click(screen.getByRole('button', { name: 'View policy' }));

      expect(screen.getByText('Current booking policy')).toBeInTheDocument();
      expect(screen.getByText(
        'The salon now requires acknowledgment before booking.',
      )).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Close policy' }));

      expect(screen.getByLabelText('Customer name')).toHaveValue('Ava Chen');
      expect(screen.getByLabelText('Customer email')).toHaveValue(
        'ava@example.com',
      );
      expect(screen.getByLabelText('Customer phone')).toHaveValue(
        '4165550101',
      );
      expect(screen.getByTestId('smart-fit-review')).toHaveTextContent(
        'Total $58.50',
      );

      const acknowledgment = screen.getByTestId(
        'booking-policy-acknowledgment',
      );
      const checkbox = within(acknowledgment).getByRole('checkbox', {
        name: /I understand this appointment reserves the technician’s time[\s\S]*I will contact the salon if I cannot attend\.[\s\S]*Required/iu,
      });
      const acknowledgmentLabel = checkbox.closest('label')?.querySelector(
        'span',
      );
      const requiredConfirm = screen.getByRole('button', {
        name: /confirm appointment/i,
      });

      expect(checkbox).not.toBeChecked();
      expect(requiredConfirm).toBeDisabled();
      expect(acknowledgmentLabel).toHaveClass('whitespace-pre-line');
      expect(acknowledgmentLabel?.textContent).toBe(
        newlyRequiredAcknowledgment,
      );
      expect(within(acknowledgment).getByText('Required', { exact: true })).toBeVisible();
      expect(fetchMock).toHaveBeenCalledTimes(1);

      const firstRequest = JSON.parse(
        String(fetchMock.mock.calls[0]?.[1]?.body),
      );
      const firstIdempotencyKey = (
        fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string>
      )['Idempotency-Key'];

      expect(firstRequest).not.toHaveProperty(
        'bookingPolicyAcknowledgment',
      );
      expect(firstRequest.expectedDiscountType).toBe('smart_fit');
      expect(firstRequest.expectedTotalCents).toBe(5850);

      fireEvent.click(checkbox);
      await waitFor(() => expect(requiredConfirm).toBeEnabled());
      fireEvent.click(requiredConfirm);

      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      const secondRequest = JSON.parse(
        String(fetchMock.mock.calls[1]?.[1]?.body),
      );
      const secondIdempotencyKey = (
        fetchMock.mock.calls[1]?.[1]?.headers as Record<string, string>
      )['Idempotency-Key'];

      expect(secondRequest.bookingPolicyAcknowledgment).toEqual({
        accepted: true,
        version: updatedPolicyVersion,
        attemptId: expect.stringMatching(
          /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu,
        ),
      });
      expect(secondIdempotencyKey).not.toBe(firstIdempotencyKey);
      expect(secondRequest.clientName).toBe(firstRequest.clientName);
      expect(secondRequest.clientEmail).toBe(firstRequest.clientEmail);
      expect(secondRequest.clientPhone).toBe(firstRequest.clientPhone);
      expect(secondRequest.startTime).toBe(firstRequest.startTime);
      expect(secondRequest.appointmentDate).toBe(
        firstRequest.appointmentDate,
      );
      expect(secondRequest.appointmentTime).toBe(
        firstRequest.appointmentTime,
      );
      expect(secondRequest.technicianId).toBe(firstRequest.technicianId);
      expect(secondRequest.serviceIds).toEqual(firstRequest.serviceIds);
      expect(secondRequest.expectedDiscountType).toBe(
        firstRequest.expectedDiscountType,
      );
      expect(secondRequest.expectedTotalCents).toBe(
        firstRequest.expectedTotalCents,
      );
    });

    it('keeps public rescheduling outside acknowledgment scope', async () => {
      navigationMock.searchParams = new URLSearchParams(
        'techId=tech_1&originalAppointmentId=appt_original&manageToken=manage_safe',
      );
      enablePolicy({
        acknowledgment: {
          required: true,
          text: acknowledgmentText,
        },
        version: initialPolicyVersion,
      });
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
        data: {
          appointment: {
            id: 'appt_rescheduled',
          },
        },
      }), { status: 201 }));

      renderReview();

      expect(
        screen.queryByTestId('booking-policy-acknowledgment'),
      ).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', {
        name: /confirm appointment/i,
      }));

      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      const requestBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));

      expect(requestBody.originalAppointmentId).toBe('appt_original');
      expect(requestBody).not.toHaveProperty('bookingPolicyAcknowledgment');
    });

    it('refreshes a stale policy without losing booking details or automatically resubmitting', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      enablePolicy({
        text: 'The original policy wording.',
        acknowledgment: {
          required: true,
          text: acknowledgmentText,
        },
        version: initialPolicyVersion,
      });
      fetchMock
        .mockResolvedValueOnce(new Response(JSON.stringify({
          error: 'BOOKING_POLICY_CHANGED',
          message:
            'The salon updated its booking policy. Please review it and confirm again.',
          bookingPolicy: {
            enabled: true,
            title: 'Updated booking policy',
            text: 'The latest policy wording.',
            showBeforeConfirmation: true,
            showAfterConfirmation: true,
            acknowledgment: {
              required: true,
              text: 'I reviewed the latest booking policy.',
            },
            version: updatedPolicyVersion,
          },
        }), { status: 409 }))
        .mockResolvedValueOnce(new Response(JSON.stringify({
          data: {
            appointment: {
              id: 'appt_after_policy_refresh',
            },
          },
        }), { status: 201 }));

      renderReview();

      await waitFor(() => {
        expect(screen.getByLabelText('Customer name')).toHaveValue('Ava');
      });
      fireEvent.change(screen.getByLabelText('Customer name'), {
        target: { value: 'Ava Chen' },
      });
      fireEvent.click(screen.getByRole('checkbox', {
        name: /I understand this appointment reserves the technician’s time[\s\S]*Required/iu,
      }));
      fireEvent.click(screen.getByRole('button', {
        name: /confirm appointment/i,
      }));

      expect(await screen.findByRole('alert')).toHaveTextContent(
        'The salon updated its booking policy. Please review it and confirm again.',
      );

      fireEvent.click(screen.getByRole('button', { name: 'View policy' }));

      expect(screen.getByText('Updated booking policy')).toBeInTheDocument();
      expect(screen.getByText('The latest policy wording.')).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Close policy' }));

      expect(screen.getByLabelText('Customer name')).toHaveValue('Ava Chen');
      expect(screen.getByLabelText('Customer email')).toHaveValue('ava@example.com');
      expect(screen.getByLabelText('Customer phone')).toHaveValue('4165550101');
      expect(screen.getByRole('checkbox', {
        name: 'I reviewed the latest booking policy. Required',
      })).not.toBeChecked();
      expect(screen.getByRole('button', {
        name: /confirm appointment/i,
      })).toBeDisabled();
      expect(fetchMock).toHaveBeenCalledTimes(1);

      const firstRequest = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
      fireEvent.click(screen.getByRole('checkbox', {
        name: 'I reviewed the latest booking policy. Required',
      }));
      await waitFor(() => expect(screen.getByRole('button', {
        name: /confirm appointment/i,
      })).toBeEnabled());
      fireEvent.click(screen.getByRole('button', {
        name: /confirm appointment/i,
      }));

      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      const secondRequest = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body));

      expect(secondRequest.bookingPolicyAcknowledgment.version)
        .toBe(updatedPolicyVersion);
      expect(secondRequest.bookingPolicyAcknowledgment.attemptId)
        .not.toBe(firstRequest.bookingPolicyAcknowledgment.attemptId);
      expect(secondRequest.clientName).toBe(firstRequest.clientName);
      expect(secondRequest.clientEmail).toBe(firstRequest.clientEmail);
      expect(secondRequest.clientPhone).toBe(firstRequest.clientPhone);
      expect(secondRequest.startTime).toBe(firstRequest.startTime);
      expect(secondRequest.serviceIds).toEqual(firstRequest.serviceIds);
    });

    it('keeps the acknowledgment attempt stable for an exact network retry and rotates it after a material edit', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      enablePolicy({
        acknowledgment: {
          required: true,
          text: acknowledgmentText,
        },
        version: initialPolicyVersion,
      });
      fetchMock
        .mockRejectedValueOnce(new TypeError('network unavailable'))
        .mockRejectedValueOnce(new TypeError('network unavailable'))
        .mockResolvedValueOnce(new Response(JSON.stringify({
          data: {
            appointment: {
              id: 'appt_retry',
            },
          },
        }), { status: 201 }));

      renderReview();
      fireEvent.click(screen.getByRole('checkbox', {
        name: /I understand this appointment reserves the technician’s time[\s\S]*Required/iu,
      }));
      await waitFor(() => expect(screen.getByRole('button', {
        name: /confirm appointment/i,
      })).toBeEnabled());
      fireEvent.click(screen.getByRole('button', {
        name: /confirm appointment/i,
      }));

      await screen.findByText(new RegExp(BOOKING_CONFIRM_FALLBACK_MESSAGE_FOR_TEST, 'i'));
      fireEvent.click(screen.getByRole('button', {
        name: /confirm appointment/i,
      }));
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

      const firstRequest = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
      const exactRetry = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body));

      expect(exactRetry.bookingPolicyAcknowledgment.attemptId)
        .toBe(firstRequest.bookingPolicyAcknowledgment.attemptId);

      await screen.findByText(new RegExp(BOOKING_CONFIRM_FALLBACK_MESSAGE_FOR_TEST, 'i'));
      fireEvent.change(screen.getByLabelText('Customer name'), {
        target: { value: 'Ava Changed' },
      });
      fireEvent.click(screen.getByRole('button', {
        name: /confirm appointment/i,
      }));
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));

      const editedRetry = JSON.parse(String(fetchMock.mock.calls[2]?.[1]?.body));

      expect(editedRetry.bookingPolicyAcknowledgment.attemptId)
        .not.toBe(firstRequest.bookingPolicyAcknowledgment.attemptId);
    });

    it('does not infer or render badges when every explicit quick fact is disabled', () => {
      enablePolicy();

      renderReview();

      expect(screen.queryByTestId('booking-quick-facts')).not.toBeInTheDocument();
      expect(screen.queryByText('Appointment only')).not.toBeInTheDocument();
    });

    it('opens full long policy text in an accessible dialog and restores focus', async () => {
      const longPolicy = `${'Please contact the salon before cancelling your reserved appointment. '.repeat(5)}No-shows may lose their deposit.`;
      enablePolicy({ text: longPolicy });
      renderReview();
      const opener = screen.getByRole('button', { name: 'View policy' });

      expect(screen.queryByText(longPolicy)).not.toBeInTheDocument();

      fireEvent.click(opener);
      const dialog = screen.getByRole('dialog');

      expect(dialog).toHaveAccessibleName('Deposit and cancellation policy');
      expect(within(dialog).getByText(longPolicy)).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Close policy' }));

      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

      await waitFor(() => expect(opener).toHaveFocus());
    });

    it('shows a more compact collapsible reminder after the summary and before management', async () => {
      const mediumPolicy = `${'Please contact the salon as soon as possible if you cannot attend. '.repeat(3)}Thank you.`;
      enablePolicy({ text: mediumPolicy });
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
        data: {
          appointment: {
            id: 'appt_policy',
          },
          manageUrl: 'https://salon-a.test/en/salon-a/manage/policy-token',
        },
      }), { status: 200 }));

      renderReview();

      expect(screen.getByRole('button', { name: 'View policy' })).toBeInTheDocument();
      expect(screen.queryByText(mediumPolicy)).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));

      const reminder = await screen.findByTestId('booking-policy-after-confirmation');
      const summary = screen.getByTestId('booking-confirmed-summary');
      const manage = screen.getByRole('link', { name: /manage appointment/i });
      const expand = within(reminder).getByRole('button', { name: 'View full policy' });

      expect(summary.compareDocumentPosition(reminder) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(manage.compareDocumentPosition(reminder) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(reminder).toHaveTextContent('Please remember');
      expect(expand).toHaveAttribute('aria-expanded', 'false');
      expect(expand).toHaveClass(
        'text-[var(--n5-ink-main)]',
        'underline',
        'decoration-current',
      );
      expect(expand).not.toHaveClass('decoration-transparent');

      fireEvent.click(expand);

      expect(within(reminder).getByText(mediumPolicy)).toBeInTheDocument();
      expect(within(reminder).getByRole('button', { name: 'Show less' })).toHaveAttribute('aria-expanded', 'true');
    });

    it('honors the after-confirmation placement flag', async () => {
      enablePolicy({ showAfterConfirmation: false });
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
        data: {
          appointment: {
            id: 'appt_no_reminder',
          },
        },
      }), { status: 200 }));

      renderReview();
      fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));

      expect(await screen.findByText('Appointment confirmed')).toBeInTheDocument();
      expect(screen.queryByTestId('booking-policy-after-confirmation')).not.toBeInTheDocument();
    });
  });

  it('renders the canonical manage URL exactly and removes account actions', async () => {
    const manageUrl = 'https://salon-a.test/en/salon-a/manage/private-token?source=confirmation';
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      data: {
        appointment: {
          id: 'appt_123',
        },
        manageUrl,
      },
    }), { status: 200 }));

    render(
      <BookConfirmClient
        services={[{ id: 'srv_1', name: 'Gel Manicure', price: 65, duration: 75 }]}
        subtotalBeforeDiscount={65}
        discountAmount={0}
        totalPrice={65}
        totalDuration={75}
        technician={{ id: 'tech_1', name: 'Taylor', imageUrl: '/tech.jpg' }}
        salonSlug="salon-a"
        dateStr="2026-03-20"
        timeStr="10:00"
        bookingFlow={[]}
        location={null}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));

    const manageAction = await screen.findByRole('link', { name: /manage appointment/i });

    expect(manageAction).toHaveAttribute('href', manageUrl);
    expect(screen.queryByRole('button', { name: /how to pay/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /view rewards/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^profile$/i })).not.toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain('/change-appointment');
  });

  it('keeps confirmation visible and offers tenant-scoped secure recovery when manageUrl is absent', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      data: {
        appointmentId: 'appt_private_123',
        appointment: {
          id: 'appt_private_123',
        },
      },
    }), { status: 200 }));

    render(
      <BookConfirmClient
        services={[{ id: 'srv_1', name: 'Gel Manicure', price: 65, duration: 75 }]}
        subtotalBeforeDiscount={65}
        discountAmount={0}
        totalPrice={65}
        totalDuration={75}
        technician={{ id: 'tech_1', name: 'Taylor', imageUrl: '/tech.jpg' }}
        salonSlug="salon-a"
        dateStr="2026-03-20"
        timeStr="10:00"
        bookingFlow={[]}
        location={null}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));

    expect(await screen.findByText('Appointment confirmed')).toBeInTheDocument();
    expect(screen.getByText(/private management link is not available on this screen/i))
      .toBeInTheDocument();
    expect(screen.getByRole('link', { name: /find my booking to receive a secure management link/i }))
      .toHaveAttribute('href', '/en/salon-a/find-booking');
    expect(screen.queryByRole('link', { name: /manage appointment/i })).not.toBeInTheDocument();
    expect(screen.queryByText('appt_private_123')).not.toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain('/change-appointment');
  });

  it('preserves Google and Apple calendar actions on successful confirmation', async () => {
    const manageUrl = 'https://salon-a.test/en/salon-a/manage/calendar-token';
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      data: {
        appointment: {
          id: 'appt_calendar',
        },
        manageUrl,
      },
    }), { status: 200 }));

    render(
      <BookConfirmClient
        services={[{ id: 'srv_1', name: 'Gel Manicure', price: 65, duration: 75 }]}
        subtotalBeforeDiscount={65}
        discountAmount={0}
        totalPrice={65}
        totalDuration={75}
        technician={{ id: 'tech_1', name: 'Taylor', imageUrl: '/tech.jpg' }}
        salonSlug="salon-a"
        dateStr="2026-03-20"
        timeStr="10:00"
        canonicalStartTime="2026-03-20T14:00:00.000Z"
        bookingFlow={[]}
        location={null}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));

    const calendar = await screen.findByRole('button', { name: 'Add to calendar' });

    calendar.focus();
    fireEvent.keyDown(calendar, { key: 'Enter' });

    const googleCalendar = await screen.findByRole('menuitem', { name: /google calendar/i });
    const appleCalendar = screen.getByRole('menuitem', { name: /apple calendar/i });

    expect(googleCalendar).toHaveAttribute(
      'href',
      expect.stringContaining('https://calendar.google.com/calendar/render?'),
    );
    expect(googleCalendar).toHaveAttribute('target', '_blank');
    expect(appleCalendar).toHaveAttribute('href', `${manageUrl}/calendar.ics`);

    fireEvent.keyDown(document, { key: 'Escape' });

    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());

    expect(calendar).toHaveFocus();
  });

  it('does not promise unfinished loyalty points or expose retired account actions', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      data: {
        appointment: {
          id: 'appt_123',
        },
      },
    }), { status: 200 }));

    render(
      <BookConfirmClient
        services={[{ id: 'srv_1', name: 'Gel Manicure', price: 65, duration: 75 }]}
        subtotalBeforeDiscount={65}
        discountAmount={0}
        totalPrice={65}
        totalDuration={75}
        technician={{ id: 'tech_1', name: 'Taylor', imageUrl: '/tech.jpg' }}
        salonSlug="salon-a"
        dateStr="2026-03-20"
        timeStr="10:00"
        bookingFlow={[]}
        location={null}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));

    expect(await screen.findByText('Appointment confirmed')).toBeInTheDocument();
    expect(screen.queryByText(/estimated reward after completion:|estimated.*points/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /view rewards/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /view rewards/i })).not.toBeInTheDocument();
  });

  it('opens Google Maps directions from the confirmed screen when location details exist', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      data: {
        appointment: {
          id: 'appt_123',
        },
      },
    }), { status: 200 }));

    render(
      <BookConfirmClient
        services={[{ id: 'srv_1', name: 'Gel Manicure', price: 65, duration: 75 }]}
        subtotalBeforeDiscount={65}
        discountAmount={0}
        totalPrice={65}
        totalDuration={75}
        technician={{ id: 'tech_1', name: 'Taylor', imageUrl: '/tech.jpg' }}
        salonSlug="salon-a"
        dateStr="2026-03-20"
        timeStr="10:00"
        bookingFlow={[]}
        location={{
          id: 'loc_1',
          name: 'Queen West',
          address: '123 Queen St W',
          city: 'Toronto',
          state: 'ON',
          zipCode: 'M5H 2M9',
        }}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /^directions$/i })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /^directions$/i }));

    expect(windowOpen).toHaveBeenCalledWith(
      'https://www.google.com/maps/dir/?api=1&destination=123%20Queen%20St%20W%2C%20Toronto%2C%20ON%2C%20M5H%202M9',
      '_blank',
      'noopener,noreferrer',
    );
  });

  it('shows a retention offer and submits its opaque token for server-side redemption', async () => {
    const token = 'campaign_token_123456789012345678901234';
    navigationMock.searchParams = new URLSearchParams(`techId=tech_1&campaign=${token}`);
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      data: {
        appointmentId: 'appt_campaign',
        manageUrl: 'https://salon-a.test/manage/safe',
        appointment: { id: 'appt_campaign' },
      },
    }), { status: 201 }));

    render(
      <BookConfirmClient
        services={[{ id: 'srv_1', name: 'Gel Manicure', price: 65, duration: 75 }]}
        subtotalBeforeDiscount={65}
        discountAmount={13}
        campaignPromotionPreview={{
          name: 'Welcome back',
          displayOffer: '20% off',
          code: 'BACK20',
          expiresAt: '2099-04-01T00:00:00.000Z',
          discountAmountCents: 1300,
        }}
        totalPrice={52}
        totalDuration={75}
        technician={{ id: 'tech_1', name: 'Taylor', imageUrl: '/tech.jpg' }}
        salonSlug="salon-a"
        dateStr="2026-03-20"
        timeStr="10:00"
        bookingFlow={[]}
        location={null}
      />,
    );

    expect(screen.getByText(/Welcome back · 20% off/i)).toBeInTheDocument();
    expect(screen.getByText(/Savings \$13\.00 · Code BACK20/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /confirm appointment · \$52/i }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const requestBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));

    expect(requestBody.campaignToken).toBe(token);
  });

  it('does not submit an invalid campaign token when regular pricing is shown', async () => {
    navigationMock.searchParams = new URLSearchParams('techId=tech_1&campaign=expired_campaign_token_123456789012345');
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      data: { appointmentId: 'appt_regular', appointment: { id: 'appt_regular' } },
    }), { status: 201 }));

    render(
      <BookConfirmClient
        services={[{ id: 'srv_1', name: 'Gel Manicure', price: 65, duration: 75 }]}
        subtotalBeforeDiscount={65}
        discountAmount={0}
        campaignMessage="This promotion has expired."
        totalPrice={65}
        totalDuration={75}
        technician={{ id: 'tech_1', name: 'Taylor', imageUrl: '/tech.jpg' }}
        salonSlug="salon-a"
        dateStr="2026-03-20"
        timeStr="10:00"
        bookingFlow={[]}
        location={null}
      />,
    );

    expect(screen.getByRole('status')).toHaveTextContent('This promotion has expired. Regular booking prices apply.');

    fireEvent.click(screen.getByRole('button', { name: /confirm appointment · \$65/i }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const requestBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));

    expect(requestBody).not.toHaveProperty('campaignToken');
  });

  describe('Smart Fit review and submission (P7.3)', () => {
    const renderConfirm = (overrides: Partial<React.ComponentProps<typeof BookConfirmClient>> = {}) => render(
      <BookConfirmClient
        services={[{ id: 'srv_1', name: 'Gel Manicure', price: 65, duration: 75 }]}
        subtotalBeforeDiscount={65}
        discountAmount={0}
        totalPrice={65}
        totalDuration={75}
        technician={{ id: 'tech_1', name: 'Taylor', imageUrl: '/tech.jpg' }}
        salonSlug="salon-a"
        dateStr="2026-03-20"
        timeStr="11:00"
        bookingFlow={[]}
        location={null}
        {...overrides}
      />,
    );

    const successResponse = () => new Response(JSON.stringify({
      data: { appointmentId: 'appt_sf', appointment: { id: 'appt_sf' } },
    }), { status: 201 });

    it('shows the Smart Fit pricing in review and submits only the approved expectation fields', async () => {
      navigationMock.searchParams = new URLSearchParams(
        'techId=tech_1&serviceIds=srv_1&smartFitDiscountCents=650&smartFitTotalCents=5850',
      );
      fetchMock.mockResolvedValueOnce(successResponse());

      renderConfirm();

      // Review presentation: labeled discount line, subtotal, and total.
      const review = screen.getByTestId('smart-fit-review');

      expect(review).toHaveTextContent('Smart Fit Discount applied');
      expect(review).toHaveTextContent('Subtotal $65.00 · Smart Fit Discount −$6.50 · Total $58.50');
      // The discounted total is the clearest price everywhere.
      expect(screen.getByText('$58.50')).toBeInTheDocument();
      // The discount is display-only — nothing editable inside the review.
      expect(within(review).queryByRole('textbox')).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: /confirm appointment · \$58\.50/i }));

      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      const requestBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));

      expect(requestBody.expectedDiscountType).toBe('smart_fit');
      expect(requestBody.expectedTotalCents).toBe(5850);
      // Nothing beyond the two approved expectation fields is submitted.
      expect(requestBody).not.toHaveProperty('discountAmountCents');
      expect(requestBody).not.toHaveProperty('discountLabel');

      // Success screen keeps the honest discounted total.
      expect(await screen.findByText('Appointment confirmed')).toBeInTheDocument();
      expect(screen.getByText('$58.50')).toBeInTheDocument();
    });

    it('submits no Smart Fit expectations for a regular slot', async () => {
      fetchMock.mockResolvedValueOnce(successResponse());

      renderConfirm();

      fireEvent.click(screen.getByRole('button', { name: /confirm appointment · \$65/i }));

      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      const requestBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));

      expect(requestBody).not.toHaveProperty('expectedDiscountType');
      expect(requestBody).not.toHaveProperty('expectedTotalCents');
      expect(screen.queryByTestId('smart-fit-review')).not.toBeInTheDocument();
    });

    it('keeps a higher-priority discount presentation and drops Smart Fit entirely', async () => {
      navigationMock.searchParams = new URLSearchParams(
        'techId=tech_1&smartFitDiscountCents=650&smartFitTotalCents=5850',
      );
      fetchMock.mockResolvedValueOnce(successResponse());

      renderConfirm({
        discountAmount: 16.25,
        totalPrice: 48.75,
        firstVisitDiscountPreview: { label: 'First visit discount', percent: 25, amountCents: 1625 },
      });

      expect(screen.getByText(/first visit discount applied/i)).toBeInTheDocument();
      expect(screen.queryByTestId('smart-fit-review')).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: /confirm appointment · \$48\.75/i }));

      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      const requestBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));

      expect(requestBody).not.toHaveProperty('expectedDiscountType');
      expect(requestBody).not.toHaveProperty('expectedTotalCents');
    });

    it('ignores expectation params that do not reconcile with the server subtotal', () => {
      navigationMock.searchParams = new URLSearchParams(
        'techId=tech_1&smartFitDiscountCents=650&smartFitTotalCents=100',
      );

      renderConfirm();

      expect(screen.queryByTestId('smart-fit-review')).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: /confirm appointment · \$65/i })).toBeInTheDocument();
    });

    it('offers exactly one nearby suggestion and switches the slot on acceptance', () => {
      navigationMock.searchParams = new URLSearchParams(
        'techId=tech_1&serviceIds=srv_1&smartFitSuggestTime=10:30&smartFitSuggestStartTime=2026-03-20T14:30:00.000Z&smartFitSuggestDiscountCents=650&smartFitSuggestTotalCents=5850',
      );

      renderConfirm();

      const suggestion = screen.getByTestId('smart-fit-suggestion');

      expect(suggestion).toHaveTextContent('Save $6.50 by booking 30 minutes earlier');
      expect(suggestion).toHaveTextContent('10:30 AM · $58.50 instead of $65.00');
      expect(screen.getAllByTestId('smart-fit-suggestion')).toHaveLength(1);

      const accept = screen.getByRole('button', { name: 'Choose this time' });
      const dismiss = screen.getByRole('button', { name: 'Keep my time' });

      expect(accept).toHaveClass(
        'motion-reduce:transition-none',
        'motion-reduce:active:transform-none',
      );
      expect(dismiss).toHaveClass(
        'motion-reduce:transition-none',
        'motion-reduce:active:transform-none',
      );

      fireEvent.click(accept);

      expect(routerReplace).toHaveBeenCalledTimes(1);

      const url = String(routerReplace.mock.calls[0]?.[0]);

      expect(url).toContain('/en/salon-a/book/confirm');
      expect(url).toContain('time=10%3A30');
      expect(url).toContain('smartFitDiscountCents=650');
      expect(url).toContain('smartFitTotalCents=5850');
      expect(url).toContain('serviceIds=srv_1');
      expect(url).not.toContain('smartFitSuggest');
    });

    it('keeps the selected time on dismissal and does not re-offer within the same context', () => {
      navigationMock.searchParams = new URLSearchParams(
        'techId=tech_1&serviceIds=srv_1&smartFitSuggestTime=10:30&smartFitSuggestDiscountCents=650&smartFitSuggestTotalCents=5850',
      );

      const first = renderConfirm();

      fireEvent.click(screen.getByRole('button', { name: 'Keep my time' }));

      expect(screen.queryByTestId('smart-fit-suggestion')).not.toBeInTheDocument();
      expect(routerReplace).not.toHaveBeenCalled();
      expect(routerPush).not.toHaveBeenCalled();
      // The client's chosen time is unchanged in the review.
      expect(screen.getByText(/11:00 AM/)).toBeInTheDocument();

      // A fresh mount with the same booking context stays dismissed.
      first.unmount();
      renderConfirm();

      expect(screen.queryByTestId('smart-fit-suggestion')).not.toBeInTheDocument();
    });

    it('does not surface a suggestion when a higher-priority discount applies', () => {
      navigationMock.searchParams = new URLSearchParams(
        'techId=tech_1&smartFitSuggestTime=10:30&smartFitSuggestDiscountCents=650&smartFitSuggestTotalCents=5850',
      );

      renderConfirm({
        discountAmount: 16.25,
        totalPrice: 48.75,
        firstVisitDiscountPreview: { label: 'First visit discount', percent: 25, amountCents: 1625 },
      });

      expect(screen.queryByTestId('smart-fit-suggestion')).not.toBeInTheDocument();
    });

    it('handles SMART_FIT_CHANGED with fixed customer-safe copy, a refresh path, and no silent booking', async () => {
      // The client logs non-OK booking responses for debugging.
      vi.spyOn(console, 'error').mockImplementation(() => {});
      navigationMock.searchParams = new URLSearchParams(
        'techId=tech_1&serviceIds=srv_1&smartFitDiscountCents=650&smartFitTotalCents=5850',
      );
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
        error: {
          code: 'SMART_FIT_CHANGED',
          message: HOSTILE_SERVER_MESSAGE_FOR_TEST,
          details: {
            refreshAvailability: true,
            breakdown: {
              subtotalBeforeDiscountCents: 6500,
              discountAmountCents: 0,
              discountType: null,
              discountLabel: null,
              finalTotalCents: 6500,
            },
          },
        },
      }), { status: 409 }));

      renderConfirm();

      fireEvent.click(screen.getByRole('button', { name: /confirm appointment · \$58\.50/i }));

      // Client-owned approved copy renders instead of response detail.
      const alert = await screen.findByRole('alert');

      expect(alert).toHaveTextContent(SMART_FIT_STALE_FALLBACK_MESSAGE_FOR_TEST);
      expect(alert).not.toHaveTextContent('SQLSTATE');
      expect(alert).not.toHaveTextContent('/api/appointments');

      const priceChange = screen.getByTestId('smart-fit-price-change');

      expect(priceChange).toHaveTextContent('Previously shown');
      expect(priceChange).toHaveTextContent('$58.50');
      expect(priceChange).toHaveTextContent('Current service price');
      expect(priceChange).toHaveTextContent('$65.00');
      expect(document.body).not.toHaveTextContent(/SMART_FIT_CHANGED/);
      // No booking was created or presented as successful.
      expect(screen.queryByText('Appointment confirmed')).not.toBeInTheDocument();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      // Contact details survive for the retry.
      expect(sessionStorage.getItem('luster_booking_contact')).not.toBeNull();

      // Focus lands on the one action so keyboard users are not stranded.
      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'Choose another time' })).toHaveFocus();
      });

      // Returning to the time step flags the availability refresh for THIS
      // salon; the URL still carries every selection, so nothing else is lost.
      fireEvent.click(screen.getByRole('button', { name: 'Choose another time' }));

      expect(routerBack).toHaveBeenCalledTimes(1);
      expect(sessionStorage.getItem('luster_smart_fit_refresh')).toBe('salon-a');
    });

    it('stops promising Smart Fit after the server reports a higher-priority discount', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      navigationMock.searchParams = new URLSearchParams(
        'techId=tech_1&serviceIds=srv_1&smartFitDiscountCents=650&smartFitTotalCents=5850',
      );
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
        error: {
          code: 'SMART_FIT_CHANGED',
          message: 'This discounted time is no longer available. Please choose from the latest times.',
          details: {
            refreshAvailability: true,
            breakdown: {
              subtotalBeforeDiscountCents: 6500,
              discountAmountCents: 1625,
              discountType: 'first_visit_25',
              discountLabel: 'First visit discount',
              finalTotalCents: 4875,
            },
          },
        },
      }), { status: 409 }));

      const first = renderConfirm();

      fireEvent.click(screen.getByRole('button', { name: /confirm appointment · \$58\.50/i }));

      // The returned final pricing is displayed honestly alongside the
      // approved message.
      const alert = await screen.findByRole('alert');

      expect(alert).toHaveTextContent('This discounted time is no longer available. Please choose from the latest times.');

      const priceChange = screen.getByTestId('smart-fit-price-change');

      expect(priceChange).toHaveTextContent('Previously shown');
      expect(priceChange).toHaveTextContent('$58.50');
      expect(priceChange).toHaveTextContent('Current service price');
      expect(priceChange).toHaveTextContent('$48.75 (First visit discount)');
      // The session now suppresses Smart Fit promises for this salon, so the
      // same 409 cannot loop.
      expect(sessionStorage.getItem('luster_smart_fit_outranked')).toBe('salon-a');

      // A later confirm render with lingering Smart Fit params shows regular
      // pricing and submits no expectation fields.
      first.unmount();
      fetchMock.mockResolvedValueOnce(successResponse());
      renderConfirm();

      await waitFor(() => {
        expect(screen.getByRole('button', { name: /confirm appointment · \$65/i })).toBeInTheDocument();
      });

      expect(screen.queryByTestId('smart-fit-review')).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: /confirm appointment · \$65/i }));

      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      const retryBody = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body));

      expect(retryBody).not.toHaveProperty('expectedDiscountType');
      expect(retryBody).not.toHaveProperty('expectedTotalCents');
    });

    it('does not present an unchanged Smart Fit price as an old-to-current change', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      navigationMock.searchParams = new URLSearchParams(
        'techId=tech_1&serviceIds=srv_1&smartFitDiscountCents=650&smartFitTotalCents=5850',
      );
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
        error: {
          code: 'SMART_FIT_CHANGED',
          message: 'This discounted time is no longer available. Please choose from the latest times.',
          details: {
            refreshAvailability: true,
            breakdown: {
              subtotalBeforeDiscountCents: 6500,
              discountAmountCents: 650,
              discountType: 'smart_fit',
              discountLabel: 'Smart Fit Discount',
              finalTotalCents: 5850,
            },
          },
        },
      }), { status: 409 }));

      renderConfirm();
      fireEvent.click(screen.getByRole('button', { name: /confirm appointment · \$58\.50/i }));

      expect(await screen.findByRole('alert')).toHaveTextContent(
        'This discounted time is no longer available.',
      );
      expect(screen.queryByTestId('smart-fit-price-change')).not.toBeInTheDocument();
      expect(screen.queryByText('Previously shown')).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Choose another time' })).toBeEnabled();
    });

    it('does not fabricate an old price when no Smart Fit price was shown to the client', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
        error: {
          code: 'SMART_FIT_CHANGED',
          message: 'This discounted time is no longer available. Please choose from the latest times.',
          details: {
            refreshAvailability: true,
            breakdown: {
              subtotalBeforeDiscountCents: 6500,
              discountAmountCents: 0,
              discountType: null,
              discountLabel: null,
              finalTotalCents: 6500,
            },
          },
        },
      }), { status: 409 }));

      renderConfirm();
      fireEvent.click(screen.getByRole('button', { name: /confirm appointment · \$65/i }));

      expect(await screen.findByRole('alert')).toHaveTextContent(
        'This discounted time is no longer available.',
      );
      expect(screen.queryByTestId('smart-fit-price-change')).not.toBeInTheDocument();
      expect(screen.queryByText('Previously shown')).not.toBeInTheDocument();
    });

    it('leaves another flow\'s dismissal untouched on a legacy confirm mount', () => {
      sessionStorage.setItem('luster_smart_fit_dismissal', 'salon-z|2026-04-01|tech_9||srv_9||');

      renderConfirm();

      expect(sessionStorage.getItem('luster_smart_fit_dismissal'))
        .toBe('salon-z|2026-04-01|tech_9||srv_9||');
    });

    it('moves focus to the confirm button when the suggestion is kept', () => {
      navigationMock.searchParams = new URLSearchParams(
        'techId=tech_1&serviceIds=srv_1&smartFitSuggestTime=10:30&smartFitSuggestDiscountCents=650&smartFitSuggestTotalCents=5850',
      );

      renderConfirm();

      fireEvent.click(screen.getByRole('button', { name: 'Keep my time' }));

      expect(screen.getByRole('button', { name: /confirm appointment/i })).toHaveFocus();
      // The outcome is announced through the polite live region.
      expect(screen.getByText('Keeping your selected time.')).toBeInTheDocument();
    });

    it('books normally after re-selecting a new Smart Fit slot following a stale response', async () => {
      navigationMock.searchParams = new URLSearchParams(
        'techId=tech_1&serviceIds=srv_1&smartFitDiscountCents=650&smartFitTotalCents=5850',
      );
      fetchMock.mockResolvedValueOnce(successResponse());

      renderConfirm();

      fireEvent.click(screen.getByRole('button', { name: /confirm appointment · \$58\.50/i }));

      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      const requestBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));

      expect(requestBody.expectedDiscountType).toBe('smart_fit');
      expect(await screen.findByText('Appointment confirmed')).toBeInTheDocument();
    });
  });

  describe('contact details', () => {
    const renderReview = () => render(
      <BookConfirmClient
        services={[{ id: 'srv_1', name: 'Gel Manicure', price: 65, duration: 75 }]}
        subtotalBeforeDiscount={65}
        discountAmount={0}
        totalPrice={65}
        totalDuration={75}
        technician={{ id: 'tech_1', name: 'Taylor', imageUrl: '/tech.jpg' }}
        salonSlug="salon-a"
        dateStr="2026-03-20"
        timeStr="11:00"
        bookingFlow={[]}
        location={null}
      />,
    );

    /**
     * The confirm button is disabled until all three contact fields are valid.
     * Before this, nothing said the fields were required and nothing said which
     * one was missing, so a customer who skipped one just saw a dead button.
     */
    it('marks every contact field as required, visibly and for assistive tech', () => {
      sessionStorage.clear();
      renderReview();

      expect(screen.getAllByText('Required')).toHaveLength(3);

      for (const label of ['Customer name', 'Customer email', 'Customer phone']) {
        expect(screen.getByLabelText(label)).toBeRequired();
      }
    });

    it('names the one thing still missing while the button stays disabled', () => {
      sessionStorage.clear();
      renderReview();

      const confirm = screen.getByRole('button', { name: /confirm appointment/i });

      expect(confirm).toBeDisabled();
      expect(screen.getByTestId('contact-blocker-hint')).toHaveTextContent('Add your name to continue.');

      fireEvent.change(screen.getByLabelText('Customer name'), { target: { value: 'Ava Chen' } });

      expect(screen.getByTestId('contact-blocker-hint')).toHaveTextContent('Enter a valid email address to continue.');

      fireEvent.change(screen.getByLabelText('Customer email'), { target: { value: 'ava@example.com' } });

      expect(screen.getByTestId('contact-blocker-hint')).toHaveTextContent('Enter a 10-digit mobile number to continue.');
    });

    it('clears the hint and enables the button once the details are complete', () => {
      sessionStorage.clear();
      renderReview();

      fireEvent.change(screen.getByLabelText('Customer name'), { target: { value: 'Ava Chen' } });
      fireEvent.change(screen.getByLabelText('Customer email'), { target: { value: 'ava@example.com' } });
      fireEvent.change(screen.getByLabelText('Customer phone'), { target: { value: '416-555-0101' } });

      expect(screen.queryByTestId('contact-blocker-hint')).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: /confirm appointment/i })).toBeEnabled();
    });

    it('keeps all guest contact fields editable', async () => {
      renderReview();

      await waitFor(() => expect(screen.getByLabelText('Customer name')).toHaveValue('Ava'));
      for (const label of ['Customer name', 'Customer email', 'Customer phone']) {
        expect(screen.getByLabelText(label)).not.toHaveAttribute('readonly');
      }
    });
  });

  describe('guest-only identity', () => {
    const renderReview = () => render(
      <BookConfirmClient
        services={[{ id: 'srv_1', name: 'Gel Manicure', price: 65, duration: 75 }]}
        subtotalBeforeDiscount={65}
        discountAmount={0}
        totalPrice={65}
        totalDuration={75}
        technician={{ id: 'tech_1', name: 'Taylor', imageUrl: '/tech.jpg' }}
        salonSlug="salon-a"
        dateStr="2026-03-20"
        timeStr="11:00"
        bookingFlow={[]}
        location={null}
      />,
    );

    it('does not render retired account, login, or identity-switching controls', () => {
      renderReview();

      expect(screen.queryByTestId('signed-in-notice')).not.toBeInTheDocument();
      expect(screen.queryByTestId('guest-mode-notice')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /book for someone else/i })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /book for myself/i })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /sign out/i })).not.toBeInTheDocument();
      expect(screen.queryByText(/same account/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/change it in your profile/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/same contact details/i)).not.toBeInTheDocument();
      expect(screen.queryByText('Before you confirm')).not.toBeInTheDocument();
    });

    it('submits explicit guest identity using editable contact details despite an inert legacy cookie', async () => {
      document.cookie = 'client_session=inert-legacy-value; path=/';
      fetchMock.mockResolvedValue(new Response(JSON.stringify({
        data: {
          appointmentId: 'appt_1',
          manageUrl: 'https://salon-a.test/en/salon-a/manage/private-token',
          appointment: { id: 'appt_1' },
        },
      }), { status: 201 }));

      renderReview();
      await waitFor(() => expect(screen.getByLabelText('Customer name')).toHaveValue('Ava'));
      fireEvent.change(screen.getByLabelText('Customer name'), { target: { value: 'Sam Guest' } });
      fireEvent.change(screen.getByLabelText('Customer email'), { target: { value: 'SAM@example.com' } });
      fireEvent.change(screen.getByLabelText('Customer phone'), { target: { value: '416-555-9999' } });
      fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));

      await waitFor(() => expect(fetchMock).toHaveBeenCalled());
      const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));

      expect(body.bookingSubject).toBe('guest');
      expect(body.clientName).toBe('Sam Guest');
      expect(body.clientPhone).toBe('4165559999');
      expect(body.clientEmail).toBe('sam@example.com');
      expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual(['/api/appointments']);

      document.cookie = 'client_session=; Max-Age=0; path=/';
    });

    it('makes no legacy auth or customer-profile request during ordinary interaction', async () => {
      renderReview();
      await waitFor(() => expect(screen.getByLabelText('Customer name')).toHaveValue('Ava'));
      fireEvent.change(screen.getByLabelText('Customer name'), { target: { value: 'Ava Chen' } });
      fireEvent.change(screen.getByLabelText('Customer email'), { target: { value: 'ava.chen@example.com' } });
      fireEvent.change(screen.getByLabelText('Customer phone'), { target: { value: '647-555-0102' } });

      expect(fetchMock).not.toHaveBeenCalled();
      expect(document.body.innerHTML).not.toMatch(/\/api\/(?:auth|client)\//);
    });
  });
});

// =============================================================================
// D3 — deposit disclosure, chip suppression, and the money-path field
// =============================================================================

describe('BookConfirmClient deposit disclosure', () => {
  const DISCLOSURE = {
    label: '$25.00 deposit required to book — applied to your service total.',
    amountCents: 2500,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockReset();
    navigationMock.searchParams = new URLSearchParams('techId=tech_1');
    vi.stubGlobal('fetch', fetchMock);
    window.open = windowOpen;
    sessionStorage.clear();
    sessionStorage.setItem('luster_booking_contact', JSON.stringify({
      name: 'Ava',
      email: 'ava@example.com',
      phone: '4165550101',
    }));
    bookingExperienceMock.confirmationMessage = null;
    Object.assign(bookingExperienceMock.policy, {
      enabled: false,
      title: null,
      text: null,
      showOnServicePage: true,
      showBeforeConfirmation: true,
      showAfterConfirmation: true,
      showInConfirmationEmail: true,
      acknowledgment: { required: false, text: null },
      version: null,
    });
    Object.assign(bookingExperienceMock.quickFacts.appointmentOnly, {
      enabled: false,
      label: null,
    });
    Object.assign(bookingExperienceMock.quickFacts.depositNotice, {
      enabled: false,
      label: null,
    });
    Object.assign(bookingExperienceMock.quickFacts.cancellationNotice, {
      enabled: false,
      label: null,
    });
  });

  function renderClient(props: Record<string, unknown> = {}) {
    return render(
      <BookConfirmClient
        services={[{ id: 'srv_1', name: 'Gel Manicure', price: 65, duration: 75 }]}
        subtotalBeforeDiscount={65}
        discountAmount={0}
        totalPrice={65}
        totalDuration={75}
        technician={{ id: 'tech_1', name: 'Taylor', imageUrl: '/tech.jpg' }}
        salonSlug="salon-a"
        dateStr="2026-03-20"
        timeStr="10:00"
        bookingFlow={[]}
        location={null}
        {...props}
      />,
    );
  }

  function lastRequestBody() {
    const call = fetchMock.mock.calls.at(-1)!;
    return JSON.parse((call[1] as RequestInit).body as string);
  }

  it('keeps client-specific terms conditional until the private review', () => {
    renderClient({ hasClientPolicy: true });

    expect(screen.getByText(/A deposit may apply under the salon’s cancellation policy/)).toBeInTheDocument();
    expect(screen.queryByTestId('booking-no-deposit')).not.toBeInTheDocument();
  });

  it('test 34 — a non-entitled salon renders no disclosure', () => {
    // The disclosure has its OWN element and does NOT flow through
    // `quickFacts` / `bookingExperience`, which is plan-entitlement-gated and
    // returns null for free-plan salons.
    renderClient({ depositDisclosure: null });

    expect(screen.queryByTestId('booking-deposit-disclosure')).not.toBeInTheDocument();
  });

  it('test 35 — the disclosed deposit can never exceed the displayed total', () => {
    navigationMock.searchParams = new URLSearchParams(
      'techId=tech_1&smartFitDiscountCents=6000&smartFitTotalCents=500',
    );

    renderClient({ depositDisclosure: { label: '$5.00 deposit required to book — applied to your service total.', amountCents: 500 } });

    const disclosure = screen.getByTestId('booking-deposit-disclosure');

    // The server clamps to the disclosure total; the client renders what it was
    // given and performs no cents arithmetic of its own.
    expect(disclosure).toHaveTextContent('$5.00');
  });

  it('shows tax before applying the collected deposit as a payment credit', () => {
    renderClient({
      services: [{ id: 'srv_1', name: 'Gel Manicure', price: 100, duration: 75 }],
      subtotalBeforeDiscount: 100,
      totalPrice: 100,
      currency: 'CAD',
      taxConfig: {
        enabled: true,
        name: 'HST',
        rateBps: 1300,
        pricesIncludeTax: false,
        taxServicesByDefault: true,
        taxAddOnsByDefault: true,
        taxCustomByDefault: true,
        configurationSource: 'base',
        configurationEffectiveFrom: null,
        jurisdiction: 'Ontario',
        country: 'CA',
        region: 'ON',
      },
      depositDisclosure: {
        label: '$25.00 deposit required to book — applied to your appointment total.',
        amountCents: 2500,
      },
    });

    expect(screen.getByTestId('booking-financial-estimate')).toHaveTextContent('HST (13%)');
    expect(screen.getByTestId('booking-estimated-total')).toHaveTextContent('$113.00');
    expect(screen.getByTestId('booking-deposit-due')).toHaveTextContent('$25.00');
    expect(screen.getByTestId('booking-balance-after-deposit')).toHaveTextContent('$88.00');
    expect(screen.getByRole('button', { name: 'Confirm appointment · $113.00' })).toBeInTheDocument();
  });

  it('binds the displayed tax total and configuration identity into the booking request', async () => {
    fetchMock.mockResolvedValueOnce(okResponse());
    renderClient({
      services: [{ id: 'srv_1', name: 'Gel Manicure', price: 100, duration: 75 }],
      subtotalBeforeDiscount: 100,
      totalPrice: 100,
      currency: 'CAD',
      taxConfigurationIdentity: 'tax-config:v1:displayed-quote',
      taxConfig: {
        enabled: true,
        name: 'HST',
        rateBps: 1300,
        pricesIncludeTax: false,
        taxServicesByDefault: true,
        taxAddOnsByDefault: true,
        taxCustomByDefault: true,
        configurationSource: 'base',
        configurationEffectiveFrom: null,
        jurisdiction: 'Ontario',
        country: 'CA',
        region: 'ON',
      },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Confirm appointment · $113.00' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());

    expect(lastRequestBody().expectedBookingFinancialQuote).toEqual({
      currency: 'CAD',
      totalDueCents: 11300,
      taxConfigurationIdentity: 'tax-config:v1:displayed-quote',
    });
  });

  // A salon that has a tax configuration on file but switched OFF: the totals
  // block still renders (this is the audited state), with no tax line.
  const NO_TAX_CONFIG = {
    enabled: false,
    name: 'HST',
    rateBps: 0,
    pricesIncludeTax: false,
    taxServicesByDefault: true,
    taxAddOnsByDefault: true,
    taxCustomByDefault: true,
    configurationSource: 'base' as const,
    configurationEffectiveFrom: null,
    jurisdiction: 'Ontario',
    country: 'CA',
    region: 'ON',
  };

  it('promises a reservation only when the salon actually confirms instantly', () => {
    const instant = renderClient();

    expect(screen.getByRole('button', { name: 'Confirm appointment · $65.00' })).toBeInTheDocument();
    expect(screen.getByText('Almost done — confirm below to reserve your time.')).toBeInTheDocument();

    instant.unmount();

    // Manual-confirmation salon: the tap stores a REQUEST the owner still has
    // to accept; reserving the slot is separate from approving the appointment.
    renderClient({ salonConfirmsManually: true });

    expect(screen.getByRole('button', { name: 'Request this time · $65.00' })).toBeInTheDocument();
    expect(screen.getByText('Nothing is booked yet. Send your request below for the salon to review.')).toBeInTheDocument();
    expect(screen.getByText('The salon will review your request before confirming your appointment.')).toBeInTheDocument();
    expect(screen.queryByText(/Confirm below to reserve this time/)).not.toBeInTheDocument();
    expect(screen.queryByText(/This will reserve the time above/)).not.toBeInTheDocument();
  });

  it('keeps the request copy when payment precedes salon approval', () => {
    renderClient({
      salonConfirmsManually: true,
      depositDisclosure: { label: 'A $25.00 deposit is required', amountCents: 2500 },
    });

    expect(screen.getByRole('button', { name: /^Request this time/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Confirm appointment/ })).not.toBeInTheDocument();
  });

  it('explains nothing about deposits or tax on a booking that has neither', () => {
    renderClient({ currency: 'CAD', taxConfig: NO_TAX_CONFIG });

    const estimate = screen.getByTestId('booking-review-closing');

    expect(screen.queryByTestId('booking-financial-estimate')).not.toBeInTheDocument();
    expect(estimate).toHaveTextContent('Estimated appointment total');
    // The audited defect: a no-deposit, no-tax, no-discount booking was told
    // how deposit credit interacts with a taxable subtotal.
    expect(estimate).not.toHaveTextContent('after discount');
    expect(estimate).not.toHaveTextContent('The deposit is money already paid');
    expect(estimate).not.toHaveTextContent('taxable service subtotal');
  });

  it('labels the subtotal as discounted only when a discount was applied', () => {
    renderClient({ discountAmount: 20, subtotalBeforeDiscount: 85, totalPrice: 65, currency: 'CAD', taxConfig: NO_TAX_CONFIG });

    expect(screen.getByTestId('booking-financial-estimate')).toHaveTextContent('Services after discount');
  });

  it('brings back exactly the explanation the visible lines need', () => {
    const taxOnly = renderClient({
      services: [{ id: 'srv_1', name: 'Gel Manicure', price: 100, duration: 75 }],
      subtotalBeforeDiscount: 100,
      totalPrice: 100,
      currency: 'CAD',
      taxConfig: {
        enabled: true,
        name: 'HST',
        rateBps: 1300,
        pricesIncludeTax: false,
        taxServicesByDefault: true,
        taxAddOnsByDefault: true,
        taxCustomByDefault: true,
        configurationSource: 'base',
        configurationEffectiveFrom: null,
        jurisdiction: 'Ontario',
        country: 'CA',
        region: 'ON',
      },
    });

    expect(screen.getByTestId('booking-financial-estimate'))
      .toHaveTextContent('Tax is estimated on the full taxable service subtotal.');
    expect(screen.getByTestId('booking-financial-estimate'))
      .not.toHaveTextContent('The deposit is money already paid');

    taxOnly.unmount();

    renderClient({
      services: [{ id: 'srv_1', name: 'Gel Manicure', price: 100, duration: 75 }],
      subtotalBeforeDiscount: 100,
      totalPrice: 100,
      currency: 'CAD',
      taxConfig: {
        enabled: true,
        name: 'HST',
        rateBps: 1300,
        pricesIncludeTax: false,
        taxServicesByDefault: true,
        taxAddOnsByDefault: true,
        taxCustomByDefault: true,
        configurationSource: 'base',
        configurationEffectiveFrom: null,
        jurisdiction: 'Ontario',
        country: 'CA',
        region: 'ON',
      },
      depositDisclosure: { label: 'A $25.00 deposit is required', amountCents: 2500 },
    });

    expect(screen.getByTestId('booking-financial-estimate'))
      .toHaveTextContent('The deposit will be applied to your appointment total. Tax is estimated on the full taxable service subtotal before that payment credit.');
  });

  it('test 36 — chip suppression, BOTH directions, keyed on the system predicate', () => {
    Object.assign(bookingExperienceMock.quickFacts.depositNotice, {
      enabled: true,
      label: 'A deposit may be required',
    });

    const notSuppressed = renderClient({ depositNoticeSuppressed: false });

    expect(screen.getByText('A deposit may be required')).toBeInTheDocument();

    notSuppressed.unmount();

    renderClient({ depositNoticeSuppressed: true, depositDisclosure: DISCLOSURE });

    expect(screen.queryByText('A deposit may be required')).not.toBeInTheDocument();
    expect(screen.getByTestId('booking-deposit-disclosure')).toBeInTheDocument();
  });

  it('keeps the owner deposit instruction ahead of a no-deposit presentation hint', () => {
    Object.assign(bookingExperienceMock.quickFacts.depositNotice, { enabled: true, label: 'Please arrange the deposit with the salon.' });
    renderClient({ depositNotRequired: true, depositNoticeSuppressed: false });

    expect(screen.getByTestId('booking-deposit-notice')).toHaveTextContent('Please arrange the deposit with the salon.');
    expect(screen.queryByTestId('booking-no-deposit')).not.toBeInTheDocument();
  });

  it('omits the booking-facts frame when deposit suppression removes its only meaningful fact', () => {
    Object.assign(bookingExperienceMock.quickFacts.depositNotice, {
      enabled: true,
      label: 'A deposit may be required',
    });

    renderClient({ depositNoticeSuppressed: true, depositDisclosure: DISCLOSURE });

    expect(screen.queryByTestId('booking-quick-facts')).not.toBeInTheDocument();
  });

  it('omits redundant appointment-only and blank cancellation fragments', () => {
    Object.assign(bookingExperienceMock.quickFacts.appointmentOnly, { enabled: true, label: '  Appointment only  ' });
    Object.assign(bookingExperienceMock.quickFacts.cancellationNotice, { enabled: true, label: '   ' });
    renderClient();

    expect(screen.queryByTestId('booking-quick-facts')).not.toBeInTheDocument();
    expect(screen.queryByText('Appointment only')).not.toBeInTheDocument();
    expect(screen.getByTestId('booking-review-closing')).toHaveTextContent('Estimated appointment total');
  });

  function okResponse() {
    return new Response(JSON.stringify({
      data: { appointment: { id: 'appt_1' }, manageUrl: 'https://x.test/m' },
    }), { status: 200 });
  }

  // Tests 37 and 37b are the SAME requirement in its two states, split so each
  // gets a fresh component and a fresh Response body.
  //
  // The `null`-disclosure case is the one that fails against a conditional send,
  // and it is LOAD-BEARING ON MONEY: it is the only thing that pins the PRESENCE
  // of the field the booking PR's pre-transaction entry predicate reads. A
  // conditional send silently routes every account-side-inactive booking onto
  // the free-booking leg.
  it('test 37 — the POST body carries expectedDepositFingerprint when NOTHING was disclosed', async () => {
    fetchMock.mockResolvedValueOnce(okResponse());

    renderClient({ depositDisclosure: null, depositFingerprint: 'deposit-v1:none' });
    fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());

    expect(lastRequestBody().expectedDepositFingerprint).toBe('deposit-v1:none');
  });

  it('test 37b — and it carries the real token when a disclosure WAS rendered', async () => {
    fetchMock.mockResolvedValueOnce(okResponse());

    renderClient({ depositDisclosure: DISCLOSURE, depositFingerprint: 'deposit-v1:cad:2500' });
    fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());

    expect(lastRequestBody().expectedDepositFingerprint).toBe('deposit-v1:cad:2500');
  });

  it('test 37 (darkness companion) — the body gains that field and nothing else new', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      data: { appointment: { id: 'appt_1' }, manageUrl: 'https://x.test/m' },
    }), { status: 200 }));

    renderClient({ depositDisclosure: null, depositFingerprint: 'deposit-v1:none' });
    fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());

    const body = lastRequestBody();
    const depositKeys = Object.keys(body).filter(key => /deposit/i.test(key));

    expect(depositKeys).toEqual(['expectedDepositFingerprint']);
    expect(body.expectedDepositFingerprint).toBe('deposit-v1:none');
  });

  it('test 38 — a 409 DEPOSIT_CHANGED returns control to the user, with NO auto-resubmit', async () => {
    // The component logs every non-ok booking response; that is pre-existing
    // behaviour and not what this test is about.
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      error: 'DEPOSIT_CHANGED',
      details: {
        deposit: {
          required: true,
          amountCents: 4000,
          fingerprint: 'deposit-v1:cad:4000',
          label: '$40.00 deposit required to book — applied to your service total.',
        },
      },
    }), { status: 409 }));

    renderClient({ depositDisclosure: DISCLOSURE, depositFingerprint: 'deposit-v1:cad:2500' });
    fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));

    await screen.findByText(/the deposit required for this booking changed/i);

    // An automatic re-POST must fail this assertion.
    expect(fetchMock.mock.calls.length).toBe(1);
    expect(screen.getByTestId('booking-deposit-disclosure')).toHaveTextContent('$40.00');

    // The next attempt carries the ADOPTED fingerprint, and needs a further click.
    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      data: { appointment: { id: 'appt_1' }, manageUrl: 'https://x.test/m' },
    }), { status: 200 }));
    fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));
    await waitFor(() => expect(fetchMock.mock.calls.length).toBe(2));

    expect(lastRequestBody().expectedDepositFingerprint).toBe('deposit-v1:cad:4000');

    consoleError.mockRestore();
  });

  // The magnitude rule is directional: only an UPWARD surprise blocks. Both the
  // drop-to-zero case and the reduced-but-non-zero case must complete in exactly
  // one POST, with the stale deposit line gone from the success screen.
  it('test 38b — the DOWNWARD direction does not block: drop to zero', async () => {
    fetchMock.mockResolvedValueOnce(okResponse());

    renderClient({ depositDisclosure: null, depositFingerprint: 'deposit-v1:none' });
    fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));
    await screen.findByTestId('booking-confirmed-summary');

    expect(fetchMock.mock.calls.length).toBe(1);
    expect(screen.queryByTestId('booking-deposit-disclosure')).not.toBeInTheDocument();
  });

  it('test 38b — the DOWNWARD direction does not block: reduced but non-zero (2500 to 1800)', async () => {
    fetchMock.mockResolvedValueOnce(okResponse());

    renderClient({
      depositDisclosure: {
        label: '$18.00 deposit required to book — applied to your service total.',
        amountCents: 1800,
      },
      depositFingerprint: 'deposit-v1:cad:1800',
    });
    fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));
    await screen.findByTestId('booking-confirmed-summary');

    expect(fetchMock.mock.calls.length).toBe(1);
    expect(screen.queryByTestId('booking-deposit-disclosure')).not.toBeInTheDocument();
  });

  /**
   * §14 test 26 — the client money path.
   *
   * The navigation seam is INJECTED. `window.location.href = url` would make
   * these unwritable: jsdom does not implement navigation, failOnConsole turns
   * that output into a failure, and nothing here stubs window.location.
   */
  describe('deposits — redirect, hold re-entry and DEPOSIT_CHANGED (§14 test 26)', () => {
    const navigateToCheckout = vi.fn();

    const renderDeposit = (
      overrides: Partial<React.ComponentProps<typeof BookConfirmClient>> = {},
    ) => render(
      <BookConfirmClient
        services={[{ id: 'srv_1', name: 'Gel Manicure', price: 65, duration: 75 }]}
        subtotalBeforeDiscount={65}
        discountAmount={0}
        totalPrice={65}
        totalDuration={75}
        technician={{ id: 'tech_1', name: 'Taylor', imageUrl: '/tech.jpg' }}
        salonSlug="salon-a"
        dateStr="2026-03-20"
        timeStr="11:00"
        bookingFlow={[]}
        location={null}
        navigateToCheckout={navigateToCheckout}
        {...overrides}
      />,
    );

    const confirm = () =>
      fireEvent.click(screen.getByRole('button', { name: /confirm appointment/i }));

    let consoleError: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      navigateToCheckout.mockClear();
      // The component logs every non-ok booking response by design; two legs
      // here are 409s, so failOnConsole would fail them for the diagnostic.
      consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
      consoleError.mockRestore();
    });

    it('a 201 carrying a checkout URL redirects and NEVER shows the success view', async () => {
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
        data: {
          appointmentId: 'appt_hold',
          manageUrl: 'https://example.test/manage/tok',
          deposit: {
            required: true,
            checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_1',
            amountCents: 2500,
            currency: 'cad',
            fingerprint: 'deposit-v1:cad:2500',
            holdExpiresAt: '2026-03-20T15:35:00.000Z',
          },
        },
      }), { status: 201 }));

      renderDeposit();
      confirm();

      await waitFor(() => expect(navigateToCheckout).toHaveBeenCalledWith(
        'https://checkout.stripe.com/c/pay/cs_1',
      ));

      // A hold is NOT a completed booking: showing the success screen would be a
      // lie, and clearing guest storage would cost the client their details if
      // they came back from Checkout unpaid.
      expect(screen.queryByText('Appointment confirmed')).not.toBeInTheDocument();

      // Confetti is asserted as STABILITY rather than a zero count. The success
      // path schedules it 300 ms after `setBookingComplete`, and a previous
      // test's 1 200 ms requestAnimationFrame burst can still be decaying here —
      // a raw "not called" would be measuring that leak, not this test. Letting
      // it settle and then proving the count does not move across a window
      // longer than the success delay is what actually shows this render
      // scheduled nothing.
      await new Promise((resolve) => {
        setTimeout(resolve, 1600);
      });
      const settled = confettiMock.mock.calls.length;
      await new Promise((resolve) => {
        setTimeout(resolve, 500);
      });

      expect(confettiMock.mock.calls.length).toBe(settled);
    });

    it('a 409 DEPOSIT_HOLD_ACTIVE renders the existing-appointment options, not the generic banner', async () => {
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
        error: {
          code: 'DEPOSIT_HOLD_ACTIVE',
          message: 'You already have a booking waiting for its deposit.',
          details: { holdExpiresAt: '2026-03-20T15:35:00.000Z' },
        },
      }), { status: 409 }));

      renderDeposit();
      confirm();

      expect(await screen.findByTestId('existing-appointment-manage')).toBeInTheDocument();
      expect(navigateToCheckout).not.toHaveBeenCalled();
    });

    it('remembers this tab\'s own checkout for resume before redirecting', async () => {
      const holdExpiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
        data: {
          appointmentId: 'appt_hold',
          deposit: {
            required: true,
            checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_1',
            amountCents: 2500,
            currency: 'cad',
            fingerprint: 'deposit-v1:cad:2500',
            holdExpiresAt,
          },
        },
      }), { status: 201 }));

      renderDeposit();
      confirm();

      await waitFor(() => expect(navigateToCheckout).toHaveBeenCalled());

      expect(JSON.parse(sessionStorage.getItem('luster_deposit_resume') ?? 'null')).toEqual({
        checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_1',
        holdExpiresAt,
        salonSlug: 'salon-a',
      });
    });

    it('the OWNING tab gets a live countdown and Continue payment from its own stored record', async () => {
      const holdExpiresAt = '2030-03-20T15:35:00.000Z';
      sessionStorage.setItem('luster_deposit_resume', JSON.stringify({
        checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_1',
        holdExpiresAt,
        salonSlug: 'salon-a',
      }));
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
        error: {
          code: 'DEPOSIT_HOLD_ACTIVE',
          message: 'You already have a booking waiting for its deposit.',
          details: { holdExpiresAt },
        },
      }), { status: 409 }));

      renderDeposit({ salonTimeZone: 'America/Vancouver' });
      confirm();

      expect(await screen.findByTestId('hold-countdown')).toBeInTheDocument();
      expect(screen.getByTestId('hold-deadline')).toHaveAttribute('datetime', holdExpiresAt);
      expect(screen.getByTestId('hold-deadline')).toHaveTextContent(/8:35.*PDT/i);
      expect(screen.getByText(/salon local time/i)).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'Continue payment' })).toHaveAttribute(
        'href',
        'https://checkout.stripe.com/c/pay/cs_1',
      );
    });

    it('a DIFFERENT browser sees the countdown but never receives the checkout URL', async () => {
      // No stored record: this context did not perform the original redirect.
      const holdExpiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
        error: {
          code: 'DEPOSIT_HOLD_ACTIVE',
          message: 'You already have a booking waiting for its deposit.',
          details: { holdExpiresAt },
        },
      }), { status: 409 }));

      renderDeposit();
      confirm();

      expect(await screen.findByTestId('hold-countdown')).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: 'Continue payment' })).not.toBeInTheDocument();
      // The secret URL must not exist ANYWHERE in this context's render: the
      // 409 body carries none (server contract) and no storage supplied one.
      expect(document.body.innerHTML).not.toContain('checkout.stripe.com');
    });

    it.each([
      ['javascript: scheme', 'javascript:alert(document.cookie)'],
      ['data: scheme', 'data:text/html,<script>alert(1)</script>'],
      ['http downgrade', 'http://checkout.stripe.com/c/pay/cs_1'],
      ['attacker host', 'https://evil.example.com/c/pay/cs_1'],
      ['lookalike host', 'https://checkout.stripe.com.evil.example.com/c/pay/cs_1'],
      ['not a URL at all', 'not-a-url'],
    ])('a tampered stored checkout URL (%s) is never rendered as a link', async (_label, tamperedUrl) => {
      // sessionStorage is same-origin WRITABLE, so its contents are untrusted
      // input: an unvalidated value here would be a click-to-execute XSS sink
      // or an open redirect for a client mid-payment.
      const holdExpiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
      sessionStorage.setItem('luster_deposit_resume', JSON.stringify({
        checkoutUrl: tamperedUrl,
        holdExpiresAt,
        salonSlug: 'salon-a',
      }));
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
        error: {
          code: 'DEPOSIT_HOLD_ACTIVE',
          message: 'You already have a booking waiting for its deposit.',
          details: { holdExpiresAt },
        },
      }), { status: 409 }));

      renderDeposit();
      confirm();

      // The countdown still renders — only the resume capability is withheld.
      expect(await screen.findByTestId('hold-countdown')).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: 'Continue payment' })).not.toBeInTheDocument();
      expect(document.body.innerHTML).not.toContain('javascript:');
      expect(document.body.innerHTML).not.toContain('evil.example.com');
    });

    it('a stored record for an OLDER hold fails the identity check and earns no resume link', async () => {
      const holdExpiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
      sessionStorage.setItem('luster_deposit_resume', JSON.stringify({
        checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_stale',
        // A different server-issued expiry = a different hold.
        holdExpiresAt: new Date(Date.now() + 2 * 60_000).toISOString(),
        salonSlug: 'salon-a',
      }));
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
        error: {
          code: 'DEPOSIT_HOLD_ACTIVE',
          message: 'You already have a booking waiting for its deposit.',
          details: { holdExpiresAt },
        },
      }), { status: 409 }));

      renderDeposit();
      confirm();

      expect(await screen.findByTestId('hold-countdown')).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: 'Continue payment' })).not.toBeInTheDocument();
      expect(document.body.innerHTML).not.toContain('cs_stale');
    });

    it('requires a new review for non-refundable terms even when the amount is unchanged', async () => {
      fetchMock.mockResolvedValueOnce(Response.json({
        error: {
          code: 'DEPOSIT_CHANGED',
          details: { deposit: { required: true, amountCents: 2500, fingerprint: 'deposit-v1:cad:2500:nr' } },
        },
      }, { status: 409 }));
      renderDeposit({
        depositDisclosure: { label: 'A $25.00 deposit is required', amountCents: 2500 },
        depositFingerprint: 'deposit-v1:cad:2500',
      });
      confirm();
      await waitFor(() => expect(screen.getByTestId('booking-deposit-disclosure')).toHaveTextContent('This deposit is non-refundable.'));

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(navigateToCheckout).not.toHaveBeenCalled();
    });

    it('a 409 DEPOSIT_CHANGED adopts the new amount and issues NO further POST', async () => {
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
        error: {
          code: 'DEPOSIT_CHANGED',
          message: 'The deposit changed.',
          details: {
            deposit: {
              required: true,
              amountCents: 5000,
              fingerprint: 'deposit-v1:cad:5000',
            },
          },
        },
      }), { status: 409 }));

      renderDeposit({
        depositDisclosure: { label: 'A $25.00 deposit is required', amountCents: 2500 },
        depositFingerprint: 'deposit-v1:cad:2500',
      });
      confirm();

      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      // DO NOT AUTO-RESUBMIT. A second POST happens only after a further user
      // click, and it carries the adopted fingerprint — an auto-resubmit would
      // commit the client to a raised amount on ONE click, and the success path
      // redirects to Stripe before any success state exists to undo.
      await new Promise((resolve) => {
        setTimeout(resolve, 50);
      });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(navigateToCheckout).not.toHaveBeenCalled();

      // The adopted amount is what the client now sees.
      // The adopted amount is what the client now sees. Asserting the RENDERED
      // text, not component state: state alone corrects nothing the client can
      // read, and the disclosure is the only place this figure ever appears.
      expect(await screen.findByTestId('booking-deposit-disclosure')).toHaveTextContent('$50.00');
    });
  });

  it('keeps the compact review truthful for multiple services and requires agreement through the policy dialog', async () => {
    Object.assign(bookingExperienceMock.policy, {
      enabled: true,
      title: 'Appointment agreement',
      text: 'Changes or cancellations need at least 24 hours notice.',
      showBeforeConfirmation: true,
      acknowledgment: {
        required: true,
        text: 'I agree to the appointment policy.',
      },
      version: `policy-v1:${'a'.repeat(64)}`,
    });

    render(
      <BookConfirmClient
        services={[
          { id: 'srv_manicure', name: 'Detailed Russian Manicure', price: 35, duration: 35 },
          { id: 'srv_pedicure', name: 'Sheer Pink Pedicure', price: 45, duration: 45 },
        ]}
        addOns={[
          { id: 'art', serviceId: 'srv_manicure', name: 'Simple Nail Art', price: 10, duration: 15, quantity: 1 },
          { id: 'consultation', serviceId: 'srv_pedicure', name: 'Custom design consultation', price: 0, duration: 10, quantity: 1, priceMode: 'manual_confirmation' },
        ]}
        subtotalBeforeDiscount={90}
        discountAmount={0}
        totalPrice={90}
        totalDuration={105}
        technician={{ id: 'tech_1', name: 'Taylor', imageUrl: '/tech.jpg' }}
        salonSlug="salon-a"
        dateStr="2026-03-20"
        timeStr="10:00"
        bookingFlow={[]}
        location={null}
      />,
    );

    const summary = screen.getByTestId('booking-review-summary');
    const confirm = screen.getByRole('button', { name: /confirm appointment/i });
    const agreement = screen.getByTestId('booking-policy-acknowledgment');

    expect(summary).toHaveTextContent('Detailed Russian Manicure$35.00');
    expect(summary).toHaveTextContent('Sheer Pink Pedicure$45.00');
    expect(summary).toHaveTextContent('Simple Nail Art$10.00');
    expect(summary).toHaveTextContent('Custom design consultationPrice to be confirmed');
    expect(summary.querySelector('img')).toBeNull();
    expect(screen.queryByText('Appointment summary')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument();
    expect(confirm).toBeDisabled();
    expect(within(agreement).queryByText('Changes or cancellations need at least 24 hours notice.')).not.toBeInTheDocument();

    const viewPolicy = within(agreement).getByRole('button', { name: 'View policy' });
    fireEvent.click(viewPolicy);

    const dialog = await screen.findByTestId('booking-review-policy-dialog');

    expect(dialog).toHaveTextContent('Changes or cancellations need at least 24 hours notice.');

    const close = within(dialog).getByRole('button', { name: 'Close policy' });
    fireEvent.click(close);
    await waitFor(() => expect(screen.queryByTestId('booking-review-policy-dialog')).not.toBeInTheDocument());

    expect(viewPolicy).toHaveFocus();

    fireEvent.click(within(agreement).getByRole('checkbox', { name: /I agree to the appointment policy/i }));
    await waitFor(() => expect(confirm).toBeEnabled());
  });
});
