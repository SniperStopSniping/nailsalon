import { fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { OwnerManagementModal } from './OwnerManagementModal';

const {
  bookingPageInformationEditorMock,
  ownerScheduleEditorMock,
  pushMock,
  replaceMock,
  backMock,
  usageBillingModalMock,
  state,
} = vi.hoisted(() => ({
  bookingPageInformationEditorMock: vi.fn(),
  ownerScheduleEditorMock: vi.fn(),
  pushMock: vi.fn(),
  replaceMock: vi.fn(),
  backMock: vi.fn(),
  usageBillingModalMock: vi.fn(),
  state: { query: '' },
}));

vi.mock('next/navigation', () => ({
  useParams: () => ({ locale: 'en' }),
  useRouter: () => ({ push: pushMock, replace: replaceMock, back: backMock }),
  useSearchParams: () => new URLSearchParams(state.query),
}));

vi.mock('./AppModal', () => ({
  BackButton: ({ label, onClick }: { label: string; onClick: () => void }) => <button onClick={onClick} type="button">{label}</button>,
  ModalHeader: ({ title, subtitle, leftAction }: { title: string; subtitle?: string; leftAction?: React.ReactNode }) => (
    <header>
      <h1>{title}</h1>
      <p>{subtitle}</p>
      {leftAction}
    </header>
  ),
}));

vi.mock('./BookingPageInformationEditor', () => ({
  BookingPageInformationEditor: (props: unknown) => {
    bookingPageInformationEditorMock(props);
    return <div data-testid="booking-page-information-editor" />;
  },
}));

vi.mock('./SettingsModal', () => ({
  SettingsModal: ({ initialView, leafOnly, onClose }: { initialView: string; leafOnly: boolean; onClose: () => void }) => (
    <div data-testid="settings-modal">
      <span>{initialView}</span>
      <span>{String(leafOnly)}</span>
      <button onClick={onClose} type="button">Settings back</button>
    </div>
  ),
}));

vi.mock('./OwnerScheduleEditor', () => ({
  OwnerScheduleEditor: (props: unknown) => {
    ownerScheduleEditorMock(props);
    return <div data-testid="working-schedule-editor" />;
  },
}));

vi.mock('./UsageBillingModal', () => ({
  UsageBillingModal: (props: unknown) => {
    usageBillingModalMock(props);
    return <button onClick={(props as { onClose: () => void }).onClose} type="button">Usage back</button>;
  },
}));

function renderModal(overrides: Partial<React.ComponentProps<typeof OwnerManagementModal>> = {}) {
  return render(
    <OwnerManagementModal
      app="hours"
      salonSlug="isla"
      salonId="salon_1"
      isFreeSolo={false}
      teamAvailable={false}
      onClose={vi.fn()}
      {...overrides}
    />,
  );
}

function queryOf(href: string) {
  return new URL(href, 'https://luster.test').searchParams;
}

describe('OwnerManagementModal', () => {
  beforeEach(() => {
    state.query = '';
    bookingPageInformationEditorMock.mockReset();
    ownerScheduleEditorMock.mockReset();
    pushMock.mockReset();
    replaceMock.mockReset();
    backMock.mockReset();
    usageBillingModalMock.mockReset();
  });

  it('uses the hours-only editor and does not expose a team shortcut to a solo salon', () => {
    const onOpenApp = vi.fn();
    renderModal({ onOpenApp });

    expect(bookingPageInformationEditorMock).toHaveBeenCalledWith(expect.objectContaining({
      mode: 'hours',
      salonSlug: 'isla',
      disabled: false,
    }));
    expect(screen.queryByRole('button', { name: /working schedules/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'View calendar' }));
    fireEvent.click(screen.getByRole('button', { name: 'Booking rules' }));

    expect(onOpenApp).toHaveBeenNthCalledWith(1, 'schedule');
    expect(onOpenApp).toHaveBeenNthCalledWith(2, 'booking-rules');
  });

  it.each(['working-hours', 'time-off'])('opens %s directly for a solo salon without a Team workflow', (view) => {
    state.query = `salon=isla&app=hours&view=${view}&technician=tech_1`;
    renderModal();

    expect(ownerScheduleEditorMock).toHaveBeenCalledWith(expect.objectContaining({
      salonSlug: 'isla',
      technicianId: 'tech_1',
      section: view === 'working-hours' ? 'hours' : 'time-off',
    }));
    expect(bookingPageInformationEditorMock).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /team time-off requests/i })).not.toBeInTheDocument();
  });

  it('opens cancellation protection from Booking Rules & Policies for the active salon', () => {
    const modal = renderModal({ app: 'booking-rules' });
    fireEvent.click(screen.getByRole('button', { name: /Cancellation protection/i }));
    const query = queryOf(pushMock.mock.calls[0]![0]);

    expect(query.get('salon')).toBe('isla');
    expect(query.get('app')).toBe('booking-rules');
    expect(query.get('view')).toBe('cancellation-policy');

    state.query = query.toString();
    modal.rerender(
      <OwnerManagementModal app="booking-rules" salonSlug="isla" salonId="salon_1" isFreeSolo={false} teamAvailable={false} onClose={vi.fn()} />,
    );

    expect(screen.getByTestId('settings-modal')).toHaveTextContent('cancellation-policy');
  });

  it('opens URL-backed Booking Rules leaves and returns a direct link to its contextual home', () => {
    state.query = 'salon=isla&client=client_9&returnTo=calendar&app=booking-rules&view=policies';
    renderModal({ app: 'booking-rules' });

    expect(screen.getByTestId('settings-modal')).toHaveTextContent('booking-policy');
    expect(screen.getByTestId('settings-modal')).toHaveTextContent('true');

    fireEvent.click(screen.getByRole('button', { name: 'Settings back' }));

    expect(replaceMock).toHaveBeenCalledTimes(1);

    const query = queryOf(replaceMock.mock.calls[0]![0]);

    expect(query.get('salon')).toBe('isla');
    expect(query.get('client')).toBe('client_9');
    expect(query.get('returnTo')).toBe('calendar');
    expect(query.get('app')).toBe('booking-rules');
    expect(query.has('view')).toBe(false);
  });

  it('opens a plan leaf through the URL while retaining salon and contextual query values', () => {
    state.query = 'client=client_9&returnTo=calendar';
    const rendered = renderModal({ app: 'plan-usage' });

    fireEvent.click(screen.getByRole('button', { name: /SMS credits & top-ups/i }));

    expect(pushMock).toHaveBeenCalledTimes(1);

    const query = queryOf(pushMock.mock.calls[0]![0]);

    expect(query.get('salon')).toBe('isla');
    expect(query.get('client')).toBe('client_9');
    expect(query.get('returnTo')).toBe('calendar');
    expect(query.get('app')).toBe('plan-usage');
    expect(query.get('view')).toBe('usage');

    state.query = query.toString();
    rendered.rerender(
      <OwnerManagementModal app="plan-usage" salonSlug="isla" salonId="salon_1" isFreeSolo={false} teamAvailable={false} onClose={vi.fn()} />,
    );

    expect(usageBillingModalMock).toHaveBeenCalledWith(expect.objectContaining({ salonSlug: 'isla' }));
  });

  it.each(['topup', 'history'])('closes a direct %s shortcut to its workspace without inserting the plan hub', (view) => {
    const onClose = vi.fn();
    state.query = `salon=isla&app=plan-usage&view=${view}`;
    renderModal({ app: 'plan-usage', onClose });

    expect(usageBillingModalMock).toHaveBeenCalledWith(expect.objectContaining({ salonSlug: 'isla', initialView: view }));

    fireEvent.click(screen.getByRole('button', { name: 'Usage back' }));

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(backMock).not.toHaveBeenCalled();
    expect(replaceMock).not.toHaveBeenCalled();
    expect(pushMock).not.toHaveBeenCalled();
  });

  it('retains the hub when closing the existing directly linked usage overview', () => {
    const onClose = vi.fn();
    state.query = 'salon=isla&app=plan-usage&view=usage&client=client_9';
    renderModal({ app: 'plan-usage', onClose });

    fireEvent.click(screen.getByRole('button', { name: 'Usage back' }));

    expect(onClose).not.toHaveBeenCalled();
    expect(replaceMock).toHaveBeenCalledTimes(1);
    expect(queryOf(replaceMock.mock.calls[0]![0]).get('app')).toBe('plan-usage');
    expect(queryOf(replaceMock.mock.calls[0]![0]).get('salon')).toBe('isla');
    expect(queryOf(replaceMock.mock.calls[0]![0]).get('client')).toBe('client_9');
    expect(queryOf(replaceMock.mock.calls[0]![0]).has('view')).toBe(false);
  });

  it('retains browser Back for a credit view reached from the plan hub', () => {
    const onClose = vi.fn();
    state.query = 'salon=isla&app=plan-usage';
    const rendered = renderModal({ app: 'plan-usage', onClose });
    fireEvent.click(screen.getByRole('button', { name: /SMS credits & top-ups/i }));
    state.query = queryOf(pushMock.mock.calls[0]![0]).toString();
    rendered.rerender(<OwnerManagementModal app="plan-usage" salonSlug="isla" salonId="salon_1" isFreeSolo={false} teamAvailable={false} onClose={onClose} />);

    fireEvent.click(screen.getByRole('button', { name: 'Usage back' }));

    expect(onClose).not.toHaveBeenCalled();
    expect(backMock).toHaveBeenCalledTimes(1);
    expect(replaceMock).not.toHaveBeenCalled();
  });

  it('hosts the existing plan and billing presentation as a URL-backed leaf', () => {
    state.query = 'client=client_9&returnTo=calendar';
    const rendered = renderModal({ app: 'plan-usage' });

    fireEvent.click(screen.getByRole('button', { name: /Billing records/i }));

    const query = queryOf(pushMock.mock.calls[0]![0]);

    expect(query.get('app')).toBe('plan-usage');
    expect(query.get('view')).toBe('billing');
    expect(query.get('salon')).toBe('isla');
    expect(query.get('client')).toBe('client_9');

    state.query = query.toString();
    rendered.rerender(
      <OwnerManagementModal app="plan-usage" salonSlug="isla" salonId="salon_1" isFreeSolo={false} teamAvailable={false} onClose={vi.fn()} />,
    );

    expect(screen.getByTestId('settings-modal')).toHaveTextContent('plan-billing');
  });

  it('reuses the existing billing gate when no salon is selected', () => {
    renderModal({ app: 'plan-usage', salonSlug: null });

    expect(screen.getByRole('button', { name: /SMS credits & top-ups/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Billing records/i })).toBeDisabled();
    expect(screen.queryByRole('button', { name: /compare plans/i })).not.toBeInTheDocument();
    expect(usageBillingModalMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('opens saved plans links as the current credits overview (Free Solo: %s)', (isFreeSolo) => {
    state.query = 'salon=isla&app=plan-usage&view=plans&client=client_9';
    renderModal({ app: 'plan-usage', isFreeSolo });

    expect(screen.getByRole('button', { name: /SMS credits & top-ups/i })).toBeEnabled();
    expect(screen.queryByRole('button', { name: /compare plans/i })).not.toBeInTheDocument();
    expect(usageBillingModalMock).toHaveBeenCalledWith(expect.objectContaining({ salonSlug: 'isla', initialView: 'overview' }));

    fireEvent.click(screen.getByRole('button', { name: 'Usage back' }));

    const query = queryOf(replaceMock.mock.calls[0]![0]);

    expect(query.get('salon')).toBe('isla');
    expect(query.get('client')).toBe('client_9');
    expect(query.has('view')).toBe(false);
  });

  it('never opens a saved plans link without a selected salon', () => {
    state.query = 'app=plan-usage&view=plans';
    renderModal({ app: 'plan-usage', salonSlug: null });

    expect(usageBillingModalMock).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /SMS credits & top-ups/i })).toBeDisabled();
  });

  it('delegates Help resources to the existing app destinations', () => {
    const onOpenApp = vi.fn();
    renderModal({ app: 'help', onOpenApp });

    fireEvent.click(screen.getByRole('button', { name: /workspace tour/i }));
    fireEvent.click(screen.getByRole('button', { name: /luster resources/i }));

    expect(onOpenApp).toHaveBeenNthCalledWith(1, 'workspace-tour');
    expect(onOpenApp).toHaveBeenNthCalledWith(2, 'luster');
  });
});
