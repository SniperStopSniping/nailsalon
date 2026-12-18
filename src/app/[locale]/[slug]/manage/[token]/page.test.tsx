/* eslint-disable import/first */
/**
 * Private appointment-management routing.
 *
 * The behaviours under test are security properties as much as UX ones: a bad
 * token must produce a truthful error page, never a redirect into the ordinary
 * public booking flow, and never a hint about which appointments exist.
 */
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  verifyAppointmentAccessToken,
  preparationEnabled,
  describeAppointmentAccessFailure,
  loadBookingEmailFinancialSummary,
  getLocationById,
  getPrimaryLocation,
  selectResults,
  getCancellationView,
} = vi.hoisted(() => {
  const selectResults: unknown[][] = [];
  return {
    preparationEnabled: vi.fn(() => false),
    verifyAppointmentAccessToken: vi.fn(),
    describeAppointmentAccessFailure: vi.fn(),
    loadBookingEmailFinancialSummary: vi.fn(),
    getLocationById: vi.fn(),
    getPrimaryLocation: vi.fn(),
    selectResults,
    getCancellationView: vi.fn(async () => ({
      policy: { enabled: true, threshold: 2, amountCents: 2500 },
      sameDay: false,
      sameDayCount: 0,
      depositRequired: false,
      clientCancelled: false,
      nonRefundableDeposit: false,
    })),
  };
});

vi.mock('@/libs/customerPayments/preparationGate', () => ({ isCustomerPaymentPreparationEnabled: preparationEnabled }));
vi.mock('@/components/customerPayments/CustomerPaymentQuotePreview', () => ({ CustomerPaymentQuotePreview: ({ token }: { token: string }) => <div data-testid="test-quote-preview" data-token={token} /> }));

vi.mock('next/font/google', () => ({
  Inter: () => ({ variable: 'font-sans' }),
  Newsreader: () => ({ variable: 'font-serif' }),
}));
vi.mock('server-only', () => ({}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/components/appointments/NextVisitOfferRebook', () => ({ NextVisitOfferRebook: () => <div data-testid="next-visit-offer" /> }));

vi.mock('@/libs/appointmentAccess', () => ({
  verifyAppointmentAccessToken,
  describeAppointmentAccessFailure,
}));

vi.mock('@/libs/bookingEmailFinancialSummary.server', () => ({
  loadBookingEmailFinancialSummary,
}));

vi.mock('@/libs/cancellationPolicy.server', () => ({ getCancellationView }));

vi.mock('@/libs/queries', () => ({
  getLocationById,
  getPrimaryLocation,
}));

vi.mock('@/libs/retentionSettings.server', () => ({
  getRetentionSettingsForSalon: vi.fn(async () => ({ parkingInstructions: 'Use the rear lot' })),
}));

vi.mock('@/libs/DB', () => {
  const chain = () => {
    const target: Record<string, unknown> = {};
    target.from = () => target;
    target.where = () => {
      const rows = selectResults.shift() ?? [];
      return Object.assign(Promise.resolve(rows), {
        limit: async () => rows,
      });
    };
    return target;
  };
  return { db: { select: chain } };
});

import { ManageAppointmentView } from './ManageAppointmentView';

const TOKEN = 'TEST_TOKEN_NOT_A_REAL_CAPABILITY';
const FUTURE = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

function capability(overrides: Record<string, unknown> = {}) {
  const startTime = new Date('2026-08-31T18:00:00.000Z');
  const appointmentOverrides = overrides.appointment as Record<string, unknown> | undefined;
  const { appointment: _appointment, ...capabilityOverrides } = overrides;
  return {
    tokenId: 'token_1',
    appointmentId: 'appt_1',
    salonId: 'salon_1',
    expiresAt: FUTURE,
    salonSlug: 'isla-nail-studio1',
    salonName: 'Isla Nail Studio1',
    salonEmail: 'salon@example.com',
    salonPhone: '4165551234',
    salonSettings: { booking: { clientChangeCutoffHours: 0, timezone: 'America/Toronto' } },
    appointment: {
      id: 'appt_1',
      salonId: 'salon_1',
      technicianId: 'tech_1',
      locationId: null,
      clientName: 'Daniel',
      clientEmail: 'daniel@example.com',
      status: 'confirmed',
      invoiceCurrency: 'CAD',
      startTime,
      endTime: new Date(startTime.getTime() + 60 * 60 * 1000),
      totalPrice: 4500,
      totalDurationMinutes: 60,
      subtotalBeforeDiscountCents: 5000,
      discountAmountCents: 500,
      discountLabel: 'Smart Fit saving',
      ...appointmentOverrides,
    },
    ...capabilityOverrides,
  };
}

async function renderPage(params: { locale: string; slug: string; token: string }) {
  render(await ManageAppointmentView(params));
}

describe('appointment management page', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    preparationEnabled.mockReturnValue(false);
    selectResults.length = 0;
    describeAppointmentAccessFailure.mockResolvedValue('invalid');
    getLocationById.mockResolvedValue(null);
    getPrimaryLocation.mockResolvedValue(null);
    loadBookingEmailFinancialSummary.mockResolvedValue({
      currency: 'CAD',
      serviceInvoiceTotalCents: 4500,
      totalDueCents: 4500,
      collectedDepositCents: 0,
      refundedDepositCents: 0,
      forfeitedDepositCents: 0,
      depositCreditAppliedCents: 0,
      appointmentPaymentsCents: 0,
      amountAlreadyPaidCents: 0,
      balanceCents: 4500,
      depositBlockedCode: null,
      depositPresentationState: 'none',
    });
  });

  it.each([false, true])('mounts token-bound preview only with server flag %s', async (enabled) => {
    preparationEnabled.mockReturnValue(enabled);
    verifyAppointmentAccessToken.mockResolvedValue(capability({ appointment: { startTime: FUTURE } }));
    await renderPage({ locale: 'en', slug: 'isla-nail-studio1', token: TOKEN });
    if (enabled) {
      expect(screen.getByTestId('test-quote-preview')).toHaveAttribute('data-token', TOKEN);
    } else {
      expect(screen.queryByTestId('test-quote-preview')).not.toBeInTheDocument();
    }
  });

  it.each(['pending', 'awaiting_payment', 'completed'])('does not offer quote preview for %s state', async (status) => {
    preparationEnabled.mockReturnValue(true);
    verifyAppointmentAccessToken.mockResolvedValue(capability({ appointment: { status, startTime: FUTURE } }));
    await renderPage({ locale: 'en', slug: 'isla-nail-studio1', token: TOKEN });

    expect(screen.queryByTestId('test-quote-preview')).not.toBeInTheDocument();
  });

  it('does not expose preview when token salon and URL salon differ', async () => {
    preparationEnabled.mockReturnValue(true);
    verifyAppointmentAccessToken.mockResolvedValue(capability({ appointment: { startTime: FUTURE } }));
    await renderPage({ locale: 'en', slug: 'different-salon', token: TOKEN });

    expect(screen.queryByTestId('test-quote-preview')).not.toBeInTheDocument();
  });

  it('loads the appointment behind a valid token', async () => {
    verifyAppointmentAccessToken.mockResolvedValue(capability());
    selectResults.push(
      [{ name: 'Russian Manicure' }],
      [{ name: 'Chrome finish', quantity: 1, lineTotalCents: 1000 }],
      [{ name: 'Daniela' }],
    );

    await renderPage({ locale: 'en', slug: 'isla-nail-studio1', token: TOKEN });

    expect(screen.getByText(/Russian Manicure/)).toBeInTheDocument();
    expect(screen.getByText(/Chrome finish/)).toBeInTheDocument();
    expect(screen.getByText('Daniela')).toBeInTheDocument();
    expect(screen.getByTestId('appointment-status')).toHaveTextContent('Confirmed');
    expect(screen.getByText(/Smart Fit saving/)).toBeInTheDocument();
    expect(screen.getAllByText('$45.00 CAD')).toHaveLength(2);
  });

  it('keeps the token on the reschedule and calendar links', async () => {
    verifyAppointmentAccessToken.mockResolvedValue(capability());
    selectResults.push([{ name: 'Russian Manicure' }], [], [{ name: 'Daniela' }]);

    await renderPage({ locale: 'en', slug: 'isla-nail-studio1', token: TOKEN });

    expect(screen.getByRole('link', { name: /Choose a new time/i }))
      .toHaveAttribute('href', `/en/isla-nail-studio1/manage/${TOKEN}/reschedule`);
    expect(screen.getByRole('link', { name: /Apple Calendar/i }))
      .toHaveAttribute('href', `/en/isla-nail-studio1/manage/${TOKEN}/calendar.ics`);
  });

  it('reopens a client cancellation receipt without calendar links or stale actions', async () => {
    verifyAppointmentAccessToken.mockResolvedValue(capability({ appointment: { status: 'cancelled' } }));
    selectResults.push([{ name: 'Russian Manicure' }], [], [{ name: 'Daniela' }]);
    getCancellationView.mockResolvedValueOnce({
      policy: { enabled: true, threshold: 3, amountCents: 4000 },
      sameDay: true,
      sameDayCount: 1,
      depositRequired: false,
      clientCancelled: true,
      nonRefundableDeposit: false,
    });

    await renderPage({ locale: 'en', slug: 'isla-nail-studio1', token: TOKEN });

    expect(screen.getByText('Thank you, Daniel.')).toBeInTheDocument();
    expect(screen.getByText(/first same-day cancellation/)).toHaveTextContent('$40 non-refundable deposit');
    expect(screen.getByRole('link', { name: /Book another appointment/ })).toHaveAttribute('href', '/en/isla-nail-studio1/book/service');
    expect(screen.queryByRole('link', { name: /Calendar|Choose a new time/ })).not.toBeInTheDocument();
  });

  it('shows the canonical deposit credit and remaining balance', async () => {
    verifyAppointmentAccessToken.mockResolvedValue(capability());
    loadBookingEmailFinancialSummary.mockResolvedValue({
      currency: 'CAD',
      serviceInvoiceTotalCents: 5085,
      totalDueCents: 5085,
      collectedDepositCents: 2500,
      refundedDepositCents: 0,
      forfeitedDepositCents: 0,
      depositCreditAppliedCents: 2500,
      appointmentPaymentsCents: 0,
      amountAlreadyPaidCents: 2500,
      balanceCents: 2585,
      depositBlockedCode: null,
      depositPresentationState: 'creditable',
    });
    selectResults.push([{ name: 'Russian Manicure' }], [], [{ name: 'Daniela' }]);

    await renderPage({ locale: 'en', slug: 'isla-nail-studio1', token: TOKEN });

    expect(screen.getByText('$50.85 CAD')).toBeInTheDocument();
    expect(screen.getByTestId('manage-deposit-paid')).toHaveTextContent('$25.00');
    expect(screen.getByTestId('manage-deposit-credit')).toHaveTextContent('−$25.00');
    expect(screen.getByTestId('manage-already-paid')).toHaveTextContent('$25.00');
    expect(screen.getByTestId('manage-balance')).toHaveTextContent('$25.85');
  });

  it('shows an added-tax deposit hold as a full estimate with zero credit and a separate amount due', async () => {
    verifyAppointmentAccessToken.mockResolvedValue(capability({
      appointment: {
        status: 'awaiting_payment',
        totalPrice: 10000,
        subtotalBeforeDiscountCents: 10000,
        discountAmountCents: 0,
        discountLabel: null,
      },
    }));
    loadBookingEmailFinancialSummary.mockResolvedValue({
      currency: 'CAD',
      serviceInvoiceTotalCents: 11300,
      totalDueCents: 11300,
      taxAmountCents: 1300,
      taxLabel: 'HST',
      taxMode: 'added',
      taxClassification: 'estimate',
      taxApplied: true,
      collectedDepositCents: 0,
      refundedDepositCents: 0,
      forfeitedDepositCents: 0,
      depositCreditAppliedCents: 0,
      appointmentPaymentsCents: 0,
      amountAlreadyPaidCents: 0,
      balanceCents: 11300,
      depositBlockedCode: null,
      depositPresentationState: 'none',
    });
    selectResults.push(
      [{ name: 'Russian Manicure' }],
      [],
      [{ name: 'Daniela' }],
      [{ amountCents: 2500, currency: 'cad', checkoutUrl: 'https://checkout.example/hold' }],
    );

    await renderPage({ locale: 'en', slug: 'isla-nail-studio1', token: TOKEN });

    expect(loadBookingEmailFinancialSummary).toHaveBeenCalledWith({
      salonId: 'salon_1',
      appointmentId: 'appt_1',
    });
    expect(screen.getByTestId('appointment-status')).toHaveTextContent('Awaiting deposit');
    expect(screen.getByText('Estimated total').nextSibling).toHaveTextContent('$113.00 CAD');
    expect(screen.queryByText('$100.00 CAD')).not.toBeInTheDocument();
    expect(screen.getByTestId('manage-deposit-credit')).toHaveTextContent('$0.00 CAD');
    expect(screen.getByTestId('manage-deposit-due')).toHaveTextContent('$25.00 CAD');
    expect(screen.getByTestId('manage-already-paid')).toHaveTextContent('$0.00 CAD');
    expect(screen.getByTestId('manage-balance')).toHaveTextContent('$113.00 CAD');
    expect(screen.getByRole('link', { name: 'Resume payment' })).toHaveAttribute(
      'href',
      'https://checkout.example/hold',
    );
  });

  it.each([
    {
      name: 'the hold currency differs from the frozen invoice',
      amountCents: 2500,
      currency: 'cad',
      invoiceCurrency: 'USD',
    },
    {
      name: 'the hold amount exceeds the canonical balance',
      amountCents: 11_301,
      currency: 'cad',
      invoiceCurrency: 'CAD',
    },
  ])('hides the stored checkout URL when $name', async ({
    amountCents,
    currency,
    invoiceCurrency,
  }) => {
    verifyAppointmentAccessToken.mockResolvedValue(capability({
      appointment: {
        status: 'awaiting_payment',
        invoiceCurrency,
        totalPrice: 10000,
        subtotalBeforeDiscountCents: 10000,
        discountAmountCents: 0,
        discountLabel: null,
      },
    }));
    loadBookingEmailFinancialSummary.mockResolvedValue({
      currency: invoiceCurrency,
      serviceInvoiceTotalCents: 11300,
      totalDueCents: 11300,
      taxAmountCents: 1300,
      taxLabel: 'HST',
      taxMode: 'added',
      taxClassification: 'estimate',
      taxApplied: true,
      collectedDepositCents: 0,
      refundedDepositCents: 0,
      forfeitedDepositCents: 0,
      depositCreditAppliedCents: 0,
      appointmentPaymentsCents: 0,
      amountAlreadyPaidCents: 0,
      balanceCents: 11300,
      depositBlockedCode: null,
      depositPresentationState: 'none',
    });
    selectResults.push(
      [{ name: 'Russian Manicure' }],
      [],
      [{ name: 'Daniela' }],
      [{ amountCents, currency, checkoutUrl: 'https://checkout.example/unsafe-hold' }],
    );

    const { container } = render(await ManageAppointmentView({
      locale: 'en',
      slug: 'isla-nail-studio1',
      token: TOKEN,
    }));

    expect(screen.queryByRole('link', { name: 'Resume payment' })).not.toBeInTheDocument();
    expect(container.innerHTML).not.toContain('https://checkout.example/unsafe-hold');
    expect(screen.getByText(/Financial details are under review/i)).toBeInTheDocument();
  });

  it('shows no-show forfeiture without treating it as appointment credit', async () => {
    verifyAppointmentAccessToken.mockResolvedValue(capability({
      appointment: { status: 'no_show' },
    }));
    loadBookingEmailFinancialSummary.mockResolvedValue({
      currency: 'CAD',
      serviceInvoiceTotalCents: 0,
      totalDueCents: 0,
      collectedDepositCents: 2500,
      refundedDepositCents: 0,
      forfeitedDepositCents: 2500,
      depositCreditAppliedCents: 0,
      appointmentPaymentsCents: 0,
      amountAlreadyPaidCents: 0,
      balanceCents: 0,
      depositBlockedCode: null,
      depositPresentationState: 'forfeited',
    });
    selectResults.push([{ name: 'Russian Manicure' }], [], [{ name: 'Daniela' }]);

    await renderPage({ locale: 'en', slug: 'isla-nail-studio1', token: TOKEN });

    expect(screen.getByTestId('appointment-status')).toHaveTextContent('No-show');
    expect(screen.getByText('Deposit retained after no-show.')).toBeInTheDocument();
    expect(screen.queryByText('Deposit payment credit')).not.toBeInTheDocument();
    expect(screen.queryByTestId('manage-balance')).not.toBeInTheDocument();
  });

  it('fails closed when a historical appointment has no frozen currency', async () => {
    verifyAppointmentAccessToken.mockResolvedValue(capability({
      appointment: { invoiceCurrency: null },
    }));
    loadBookingEmailFinancialSummary.mockResolvedValue(null);
    selectResults.push([{ name: 'Russian Manicure' }], [], [{ name: 'Daniela' }]);

    await renderPage({ locale: 'en', slug: 'isla-nail-studio1', token: TOKEN });

    expect(screen.getAllByText('Unavailable').length).toBeGreaterThan(0);
    expect(screen.queryByText(/\$45\.00/)).not.toBeInTheDocument();
  });

  describe('address privacy behind a confirmed booking', () => {
    const privateLocation = {
      id: 'loc_1',
      name: 'Primary location',
      address: '123 Private Street',
      city: 'Toronto',
      state: 'ON',
      zipCode: 'M5V 1A1',
    };

    it('reveals the exact address and directions for "show my full address after they book"', async () => {
      verifyAppointmentAccessToken.mockResolvedValue(capability({
        salonSettings: {
          booking: { clientChangeCutoffHours: 0, timezone: 'America/Toronto' },
          bookingPageContent: { version: 1, draft: { locationDisplayMode: 'city_only' }, live: { locationDisplayMode: 'after_booking' } },
          sharedProfile: { entranceInstructions: 'Buzz 4B at the side door' },
        },
      }));
      getPrimaryLocation.mockResolvedValue(privateLocation);
      selectResults.push([{ name: 'Russian Manicure' }], [], [{ name: 'Daniela' }]);

      await renderPage({ locale: 'en', slug: 'isla-nail-studio1', token: TOKEN });

      const visit = screen.getByTestId('manage-visit-location');

      expect(visit).toHaveTextContent('123 Private Street, Toronto, ON, M5V 1A1');
      expect(visit).toHaveTextContent('Buzz 4B at the side door');
      expect(visit).toHaveTextContent('Parking: Use the rear lot');
      expect(visit).not.toHaveTextContent('Primary location');
      expect(screen.getByRole('link', { name: /Get directions/ }))
        .toHaveAttribute('href', expect.stringContaining(encodeURIComponent('123 Private Street')));
      expect(getPrimaryLocation).toHaveBeenCalledWith('salon_1');
    });

    it('uses the appointment\'s own location when one was booked', async () => {
      verifyAppointmentAccessToken.mockResolvedValue(capability({
        appointment: { locationId: 'loc_2' },
        salonSettings: {
          booking: { clientChangeCutoffHours: 0, timezone: 'America/Toronto' },
          bookingPageContent: { version: 1, draft: {}, live: { locationDisplayMode: 'after_booking' } },
        },
      }));
      getLocationById.mockResolvedValue({ ...privateLocation, id: 'loc_2', name: 'Uptown studio', address: '9 Uptown Ave' });
      selectResults.push([{ name: 'Russian Manicure' }], [], [{ name: 'Daniela' }]);

      await renderPage({ locale: 'en', slug: 'isla-nail-studio1', token: TOKEN });

      expect(getLocationById).toHaveBeenCalledWith('loc_2', 'salon_1');
      expect(getPrimaryLocation).not.toHaveBeenCalled();
      expect(screen.getByTestId('manage-visit-location')).toHaveTextContent('Uptown studio');
      expect(screen.getByTestId('manage-visit-location')).toHaveTextContent('9 Uptown Ave, Toronto, ON, M5V 1A1');
    });

    it('never reveals a city-only address or arrival instructions, even with a confirmed booking', async () => {
      verifyAppointmentAccessToken.mockResolvedValue(capability({
        salonSettings: {
          booking: { clientChangeCutoffHours: 0, timezone: 'America/Toronto' },
          bookingPageContent: { version: 1, draft: { locationDisplayMode: 'full_address' }, live: { locationDisplayMode: 'city_only' } },
          sharedProfile: { entranceInstructions: 'Buzz 4B at the side door' },
        },
      }));
      getPrimaryLocation.mockResolvedValue(privateLocation);
      selectResults.push([{ name: 'Russian Manicure' }], [], [{ name: 'Daniela' }]);

      const { container } = render(await ManageAppointmentView({ locale: 'en', slug: 'isla-nail-studio1', token: TOKEN }));

      expect(screen.getByTestId('manage-visit-location')).toHaveTextContent('Toronto, ON');
      expect(container.innerHTML).not.toContain('123 Private Street');
      expect(container.innerHTML).not.toContain('M5V');
      expect(container.innerHTML).not.toContain('Buzz 4B');
      expect(container.innerHTML).not.toContain('rear lot');
      expect(screen.queryByRole('link', { name: /Get directions/ })).not.toBeInTheDocument();
    });

    it.each(['awaiting_payment', 'pending', 'cancelled', 'no_show'])('keeps the address private under after_booking while the appointment is %s', async (status) => {
      verifyAppointmentAccessToken.mockResolvedValue(capability({
        appointment: { status },
        salonSettings: {
          booking: { clientChangeCutoffHours: 0, timezone: 'America/Toronto' },
          bookingPageContent: { version: 1, draft: {}, live: { locationDisplayMode: 'after_booking' } },
          sharedProfile: { entranceInstructions: 'Buzz 4B at the side door' },
        },
      }));
      getPrimaryLocation.mockResolvedValue(privateLocation);
      selectResults.push([{ name: 'Russian Manicure' }], [], [{ name: 'Daniela' }], [], []);

      const { container } = render(await ManageAppointmentView({ locale: 'en', slug: 'isla-nail-studio1', token: TOKEN }));

      expect(container.innerHTML).not.toContain('123 Private Street');
      expect(container.innerHTML).not.toContain('Buzz 4B');
      expect(screen.queryByRole('link', { name: /Get directions/ })).not.toBeInTheDocument();
    });

    it('tells a still-pending request when the withheld address will appear', async () => {
      verifyAppointmentAccessToken.mockResolvedValue(capability({
        appointment: { status: 'pending' },
        salonSettings: {
          booking: { clientChangeCutoffHours: 0, timezone: 'America/Toronto' },
          bookingPageContent: { version: 1, draft: {}, live: { locationDisplayMode: 'after_booking' } },
          sharedProfile: { entranceInstructions: 'Buzz 4B at the side door' },
        },
      }));
      getPrimaryLocation.mockResolvedValue(privateLocation);
      selectResults.push([{ name: 'Russian Manicure' }], [], [{ name: 'Daniela' }], [], []);

      await renderPage({ locale: 'en', slug: 'isla-nail-studio1', token: TOKEN });

      const visit = screen.getByTestId('manage-visit-location');

      expect(visit).toHaveTextContent('Toronto, ON');
      expect(screen.getByTestId('manage-address-notice'))
        .toHaveTextContent('Exact address is shared once your request is confirmed.');
    });

    it('drops the "shared once confirmed" promise the moment the address is shown, and never makes it under city_only', async () => {
      for (const [mode, status] of [['after_booking', 'confirmed'], ['city_only', 'pending'], ['full_address', 'pending']] as const) {
        vi.clearAllMocks();
        selectResults.length = 0;
        verifyAppointmentAccessToken.mockResolvedValue(capability({
          appointment: { status },
          salonSettings: {
            booking: { clientChangeCutoffHours: 0, timezone: 'America/Toronto' },
            bookingPageContent: { version: 1, draft: {}, live: { locationDisplayMode: mode } },
          },
        }));
        getPrimaryLocation.mockResolvedValue(privateLocation);
        loadBookingEmailFinancialSummary.mockResolvedValue(null);
        selectResults.push([{ name: 'Russian Manicure' }], [], [{ name: 'Daniela' }], [], []);

        const { container, unmount } = render(await ManageAppointmentView({ locale: 'en', slug: 'isla-nail-studio1', token: TOKEN }));

        expect(container.innerHTML).not.toContain('Exact address is shared once');

        unmount();
      }
    });

    it('hands Google Calendar the same destination the .ics writes into LOCATION', async () => {
      verifyAppointmentAccessToken.mockResolvedValue(capability({
        salonSettings: {
          booking: { clientChangeCutoffHours: 0, timezone: 'America/Toronto' },
          bookingPageContent: { version: 1, draft: {}, live: { locationDisplayMode: 'after_booking' } },
        },
      }));
      getPrimaryLocation.mockResolvedValue(privateLocation);
      selectResults.push([{ name: 'Russian Manicure' }], [], [{ name: 'Daniela' }], [], []);

      await renderPage({ locale: 'en', slug: 'isla-nail-studio1', token: TOKEN });

      const href = screen.getByRole('link', { name: /Add to Google Calendar/ }).getAttribute('href') ?? '';
      const location = new URL(href).searchParams.get('location');

      // Same string `buildDirectionsDestination` gives the .ics LOCATION line.
      expect(location).toBe('123 Private Street, Toronto, ON, M5V 1A1');
    });

    it('never widens the Google Calendar location beyond the city for an unconfirmed request', async () => {
      verifyAppointmentAccessToken.mockResolvedValue(capability({
        appointment: { status: 'pending' },
        salonSettings: {
          booking: { clientChangeCutoffHours: 0, timezone: 'America/Toronto' },
          bookingPageContent: { version: 1, draft: {}, live: { locationDisplayMode: 'after_booking' } },
        },
      }));
      getPrimaryLocation.mockResolvedValue(privateLocation);
      selectResults.push([{ name: 'Russian Manicure' }], [], [{ name: 'Daniela' }], [], []);

      await renderPage({ locale: 'en', slug: 'isla-nail-studio1', token: TOKEN });

      const href = screen.getByRole('link', { name: /Add to Google Calendar/ }).getAttribute('href') ?? '';

      expect(new URL(href).searchParams.get('location')).toBe('Toronto, ON');
      expect(href).not.toContain('Private');
    });

    it('does not let an unpublished draft choice widen what a booked customer sees', async () => {
      verifyAppointmentAccessToken.mockResolvedValue(capability({
        salonSettings: {
          booking: { clientChangeCutoffHours: 0, timezone: 'America/Toronto' },
          bookingPageContent: { version: 1, draft: { locationDisplayMode: 'after_booking' }, live: { locationDisplayMode: 'city_only' } },
        },
      }));
      getPrimaryLocation.mockResolvedValue(privateLocation);
      selectResults.push([{ name: 'Russian Manicure' }], [], [{ name: 'Daniela' }]);

      const { container } = render(await ManageAppointmentView({ locale: 'en', slug: 'isla-nail-studio1', token: TOKEN }));

      expect(container.innerHTML).not.toContain('123 Private Street');
    });
  });

  it('shows a truthful error for an invalid token and never opens booking', async () => {
    verifyAppointmentAccessToken.mockResolvedValue(null);

    await renderPage({ locale: 'en', slug: 'isla-nail-studio1', token: 'bogus' });

    expect(screen.getByText('This link is not valid')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Choose a new time/i })).not.toBeInTheDocument();

    const hrefs = screen.getAllByRole('link').map(link => link.getAttribute('href') ?? '');

    expect(hrefs.some(href => /\/book(?:\/|$)/.test(href))).toBe(false);
  });

  /**
   * Regression (browser QA): verifyAppointmentAccessToken filters expiry in
   * SQL, so an expired link resolves to null exactly like a bogus one. Without
   * the dedicated lookup the customer is told their link is invalid and goes
   * hunting for a typo that does not exist.
   */
  it('shows a distinct expired-link error rather than the generic one', async () => {
    verifyAppointmentAccessToken.mockResolvedValue(null);
    describeAppointmentAccessFailure.mockResolvedValue('expired');

    await renderPage({ locale: 'en', slug: 'isla-nail-studio1', token: TOKEN });

    expect(screen.getByText('This link has expired')).toBeInTheDocument();
    expect(screen.queryByText('This link is not valid')).not.toBeInTheDocument();
  });

  it('keeps a revoked or unknown token on the generic invalid message', async () => {
    verifyAppointmentAccessToken.mockResolvedValue(null);
    describeAppointmentAccessFailure.mockResolvedValue('invalid');

    await renderPage({ locale: 'en', slug: 'isla-nail-studio1', token: TOKEN });

    expect(screen.getByText('This link is not valid')).toBeInTheDocument();
  });

  it('rejects a token whose salon does not match the slug in the URL', async () => {
    verifyAppointmentAccessToken.mockResolvedValue(capability({ salonSlug: 'another-salon' }));

    await renderPage({ locale: 'en', slug: 'isla-nail-studio1', token: TOKEN });

    expect(screen.getByText('This link is not valid')).toBeInTheDocument();
    // Nothing about the real salon or appointment leaks.
    expect(screen.queryByText(/Isla Nail Studio1/)).not.toBeInTheDocument();
    expect(screen.queryByText(/appt_1/)).not.toBeInTheDocument();
  });

  it('rejects a token whose appointment belongs to a different salon', async () => {
    verifyAppointmentAccessToken.mockResolvedValue(
      capability({ appointment: { salonId: 'salon_other' } }),
    );

    await renderPage({ locale: 'en', slug: 'isla-nail-studio1', token: TOKEN });

    expect(screen.getByText('This link is not valid')).toBeInTheDocument();
  });

  it('never prints the raw token in the page body', async () => {
    verifyAppointmentAccessToken.mockResolvedValue(capability());
    selectResults.push([{ name: 'Russian Manicure' }], [], [{ name: 'Daniela' }]);

    const { container } = render(await ManageAppointmentView({
      locale: 'en',
      slug: 'isla-nail-studio1',
      token: TOKEN,
    }));

    // The token belongs in the URL only — never rendered as page copy.
    // eslint-disable-next-line jest-dom/prefer-to-have-text-content
    expect(container.textContent).not.toContain(TOKEN);
  });

  it('is marked noindex', async () => {
    const { metadata } = await import('./page');

    expect(metadata.robots).toMatchObject({ index: false, follow: false });
  });
});

describe('current completed-visit offer boundary', () => {
  it.each(['confirmed', 'pending', 'cancelled', 'no_show', 'declined', 'awaiting_payment', 'in_progress'])('never treats %s as a completed visit', async (status) => {
    verifyAppointmentAccessToken.mockResolvedValue(capability({
      salonSettings: { rebookingPrompt: { enabled: true } },
      appointment: { status, completedAt: new Date('2026-08-31T20:00:00Z') },
    }));
    render(await ManageAppointmentView({ token: TOKEN, locale: 'en', slug: 'isla-nail-studio1' }));

    expect(screen.queryByRole('heading', { name: 'Ready to book your next visit?' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('next-visit-offer')).not.toBeInTheDocument();
  });

  it.each([
    { enabled: true, completedAt: new Date('2026-08-31T20:00:00Z'), deletedAt: null, expected: false },
    { enabled: true, completedAt: null, deletedAt: null, expected: false },
    { enabled: true, completedAt: new Date('2026-08-31T20:00:00Z'), deletedAt: new Date(), expected: false },
    { enabled: false, completedAt: new Date('2026-08-31T20:00:00Z'), deletedAt: null, expected: false },
  ])('keeps the retired prompt hidden after completion: $expected', async ({ enabled, completedAt, deletedAt, expected }) => {
    verifyAppointmentAccessToken.mockResolvedValue(capability({ salonSettings: { rebookingPrompt: { enabled } }, appointment: { status: 'completed', completedAt, deletedAt } }));
    render(await ManageAppointmentView({ token: TOKEN, locale: 'en', slug: 'isla-nail-studio1' }));

    expect(Boolean(screen.queryByRole('heading', { name: 'Ready to book your next visit?' }))).toBe(expected);
    expect(screen.getByTestId('next-visit-offer')).toBeInTheDocument();
  });

  it('preserves the existing offer surface when the new setting is missing', async () => {
    verifyAppointmentAccessToken.mockResolvedValue(capability({ appointment: { status: 'completed', completedAt: new Date() } }));
    render(await ManageAppointmentView({ token: TOKEN, locale: 'en', slug: 'isla-nail-studio1' }));

    expect(screen.queryByRole('heading', { name: 'Ready to book your next visit?' })).not.toBeInTheDocument();
    expect(screen.getByTestId('next-visit-offer')).toBeInTheDocument();
  });
});
