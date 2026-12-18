import { beforeEach, describe, expect, it, vi } from 'vitest';

import { GET, POST } from './route';

const mocks = vi.hoisted(() => ({ requireAdminSalon: vi.fn(), requireAdminOwner: vi.fn(), getClientCancellationHistory: vi.fn(), changeClientCancellationPolicy: vi.fn(), db: { transaction: vi.fn() } }));
vi.mock('@/libs/adminAuth', () => ({ requireAdminSalon: mocks.requireAdminSalon, requireAdminOwner: mocks.requireAdminOwner }));
vi.mock('@/libs/DB', () => ({ db: mocks.db }));
vi.mock('@/libs/cancellationPolicy.server', () => ({ CancellationPolicyError: class extends Error {}, getClientCancellationHistory: mocks.getClientCancellationHistory, changeClientCancellationPolicy: mocks.changeClientCancellationPolicy }));

describe('client cancellation policy actions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireAdminSalon.mockResolvedValue({ salon: { id: 'salon-a' } });
    mocks.requireAdminOwner.mockResolvedValue({ ok: true, admin: { id: 'owner-a' } });
    mocks.getClientCancellationHistory.mockResolvedValue({ sameDayCount: 1 });
    mocks.changeClientCancellationPolicy.mockResolvedValue({ sameDayCount: 0 });
    mocks.db.transaction.mockImplementation((callback: (tx: unknown) => unknown) => callback({}));
  });

  it('does not disclose a different tenant client', async () => {
    mocks.requireAdminSalon.mockResolvedValueOnce({ error: Response.json({ error: { code: 'FORBIDDEN' } }, { status: 403 }) });
    const response = await GET(new Request('http://localhost/api/admin/clients/client-b/cancellation-policy?salonSlug=other'), { params: Promise.resolve({ id: 'client-b' }) });

    expect(response.status).toBe(403);
    expect(mocks.getClientCancellationHistory).not.toHaveBeenCalled();
  });

  it('prevents a collaborator from changing deposit requirements', async () => {
    mocks.requireAdminOwner.mockResolvedValueOnce({ ok: false, response: new Response(null, { status: 403 }) });
    const response = await POST(new Request('http://localhost/api/admin/clients/client-a/cancellation-policy', { method: 'POST', body: JSON.stringify({ salonSlug: 'salon-a', action: 'require' }) }), { params: Promise.resolve({ id: 'client-a' }) });

    expect(response.status).toBe(403);
    expect(mocks.db.transaction).not.toHaveBeenCalled();
  });

  it('passes the authenticated owner and action to the service', async () => {
    const response = await POST(new Request('http://localhost/api/admin/clients/client-a/cancellation-policy', { method: 'POST', body: JSON.stringify({ salonSlug: 'salon-a', action: 'forgive', appointmentId: 'appt-a' }) }), { params: Promise.resolve({ id: 'client-a' }) });

    expect(response.status).toBe(200);
    expect(mocks.changeClientCancellationPolicy).toHaveBeenCalledWith(expect.anything(), { salonId: 'salon-a', clientId: 'client-a', actorId: 'owner-a', action: 'forgive', appointmentId: 'appt-a' });
  });
});
