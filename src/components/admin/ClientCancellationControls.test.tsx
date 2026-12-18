import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ClientCancellationControls } from './ClientCancellationControls';

const endpoint = '/api/admin/clients/client-1/cancellation-policy';
const history = {
  policy: { enabled: true, threshold: 2, amountCents: 2500 },
  manuallyRequired: false,
  sameDayCount: 1,
  noShowCount: 1,
  depositRequired: false,
  events: [{ appointmentId: 'visit-1', startTime: '2026-10-12T02:00:00.000Z', timeZone: 'America/Toronto', forgiven: false }],
};
const result = (overrides = {}) => Response.json({ data: { history: { ...history, ...overrides } } });

describe('ClientCancellationControls', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('requires a deposit by choice, then confirms removal of the active history', async () => {
    const send = vi.fn().mockResolvedValueOnce(result())
      .mockResolvedValueOnce(result({ manuallyRequired: true, depositRequired: true }))
      .mockResolvedValueOnce(result({ sameDayCount: 0, events: [] }));
    vi.stubGlobal('fetch', send);
    render(<ClientCancellationControls salonSlug="isla" clientId="client-1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Require $25 deposit' }));

    expect(await screen.findByText('$25 deposit required')).toBeInTheDocument();
    expect(send).toHaveBeenLastCalledWith(endpoint, expect.objectContaining({ method: 'POST', body: JSON.stringify({ salonSlug: 'isla', action: 'require' }) }));

    fireEvent.click(screen.getByRole('button', { name: 'Remove requirement' }));
    fireEvent.click(screen.getByRole('button', { name: 'Keep it' }));

    expect(send).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByRole('button', { name: 'Remove requirement' }));
    fireEvent.click(screen.getByRole('button', { name: 'Yes, remove' }));

    expect(await screen.findByText('No cancellation deposit required')).toBeInTheDocument();
    expect(send).toHaveBeenLastCalledWith(endpoint, expect.objectContaining({ method: 'POST', body: JSON.stringify({ salonSlug: 'isla', action: 'remove' }) }));
  });

  it('forgives only the selected appointment and keeps the separate no-show history', async () => {
    const send = vi.fn().mockResolvedValueOnce(result()).mockResolvedValueOnce(result({ sameDayCount: 0, events: [] }));
    vi.stubGlobal('fetch', send);
    render(<ClientCancellationControls salonSlug="isla" clientId="client-1" />);
    fireEvent.click(await screen.findByRole('button', { name: /Forgive cancellation on .*11/ }));

    expect(await screen.findByText('0')).toBeInTheDocument();
    expect(screen.getByText('1')).toBeInTheDocument();
    expect(send).toHaveBeenLastCalledWith(endpoint, expect.objectContaining({ method: 'POST', body: JSON.stringify({ salonSlug: 'isla', action: 'forgive', appointmentId: 'visit-1' }) }));
    expect(screen.queryByText('Forgive')).not.toBeInTheDocument();
  });
});
