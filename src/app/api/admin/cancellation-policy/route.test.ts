import { beforeEach, describe, expect, it, vi } from 'vitest';

import { GET, PATCH } from './route';

const mocks = vi.hoisted(() => ({
  requireAdminSalon: vi.fn(),
  requireAdminOwner: vi.fn(),
  resolveCancellationPolicy: vi.fn(),
  logAuditEvent: vi.fn(),
  db: { update: vi.fn() },
}));
vi.mock('@/libs/adminAuth', () => ({ requireAdminSalon: mocks.requireAdminSalon, requireAdminOwner: mocks.requireAdminOwner }));
vi.mock('@/libs/DB', () => ({ db: mocks.db }));
vi.mock('@/libs/cancellationPolicy', async importOriginal => ({ ...(await importOriginal<typeof import('@/libs/cancellationPolicy')>()), resolveCancellationPolicy: mocks.resolveCancellationPolicy }));
vi.mock('@/libs/auditLog', () => ({ logAuditEvent: mocks.logAuditEvent }));
vi.mock('@/models/Schema', () => ({ salonSchema: { settings: 'settings', id: 'id', updatedAt: 'updatedAt' } }));
vi.mock('drizzle-orm', () => ({ eq: vi.fn(), sql: vi.fn() }));

describe('/api/admin/cancellation-policy', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireAdminSalon.mockResolvedValue({ salon: { id: 'salon-a', settings: {} } });
    mocks.requireAdminOwner.mockResolvedValue({ ok: true, admin: { id: 'owner-a' } });
    mocks.resolveCancellationPolicy.mockReturnValue({ enabled: true, threshold: 2, amountCents: 2500 });
    mocks.db.update.mockReturnValue({ set: () => ({ where: () => ({ returning: async () => [{ settings: {} }] }) }) });
  });

  it('rejects a different tenant before reading policy', async () => {
    mocks.requireAdminSalon.mockResolvedValueOnce({ error: Response.json({ error: { code: 'FORBIDDEN' } }, { status: 403 }) });
    const response = await GET(new Request('http://localhost/api/admin/cancellation-policy?salonSlug=other'));

    expect(response.status).toBe(403);
    expect(mocks.resolveCancellationPolicy).not.toHaveBeenCalled();
  });

  it('saves validated terms for the authorized tenant', async () => {
    const cancellationPolicy = { enabled: true, threshold: 2, amountCents: 2500 };
    const response = await PATCH(new Request('http://localhost/api/admin/cancellation-policy', { method: 'PATCH', body: JSON.stringify({ salonSlug: 'salon-a', cancellationPolicy }) }));

    expect(response.status).toBe(200);
    expect(mocks.requireAdminOwner).toHaveBeenCalledWith('salon-a', expect.any(String));
    expect(mocks.logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ salonId: 'salon-a', actorId: 'owner-a' }));
  });

  it('requires owner authentication before saving', async () => {
    mocks.requireAdminOwner.mockResolvedValueOnce({ ok: false, response: new Response(null, { status: 403 }) });
    const response = await PATCH(new Request('http://localhost/api/admin/cancellation-policy', { method: 'PATCH', body: JSON.stringify({ salonSlug: 'salon-a', cancellationPolicy: { enabled: true, threshold: 2, amountCents: 2500 } }) }));

    expect(response.status).toBe(403);
    expect(mocks.db.update).not.toHaveBeenCalled();
  });
});
