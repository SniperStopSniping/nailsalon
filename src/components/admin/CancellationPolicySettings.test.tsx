import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { CancellationPolicySettings } from './CancellationPolicySettings';

describe('CancellationPolicySettings', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: { policy: { enabled: true, threshold: 2, amountCents: 2500 } } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: { policy: { enabled: true, threshold: 3, amountCents: 3000 } } }), { status: 200 })));
  });

  it('loads and saves tenant-scoped settings', async () => {
    render(<CancellationPolicySettings salonSlug="isla-nail-studio" />);

    expect(await screen.findByTestId('cancellation-policy-settings')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Cancellation threshold'), { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save policy' }));
    await waitFor(() => expect(fetch).toHaveBeenLastCalledWith('/api/admin/cancellation-policy', expect.objectContaining({ method: 'PATCH' })));

    expect(JSON.parse((fetch as ReturnType<typeof vi.fn>).mock.calls[1]![1].body)).toMatchObject({ salonSlug: 'isla-nail-studio', cancellationPolicy: { threshold: 3 } });
  });

  it('keeps a raw mobile amount editable and offers thresholds through ten', async () => {
    render(<CancellationPolicySettings salonSlug="isla-nail-studio" />);

    expect(await screen.findByTestId('cancellation-policy-settings')).toBeInTheDocument();

    const amount = screen.getByLabelText('Cancellation deposit amount');
    fireEvent.change(amount, { target: { value: '' } });

    expect((amount as HTMLInputElement).value).toBe('');

    fireEvent.change(amount, { target: { value: '12.5' } });

    expect(amount).toHaveValue(12.5);
    expect(screen.getByRole('option', { name: '10 cancellations' })).toBeInTheDocument();
  });
});
