import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';

import { requireAdminOwner, requireAdminSalon } from '@/libs/adminAuth';
import { logAuditEvent } from '@/libs/auditLog';
import { cancellationPolicySchema, resolveCancellationPolicy } from '@/libs/cancellationPolicy';
import { db } from '@/libs/DB';
import { salonSchema } from '@/models/Schema';

export const dynamic = 'force-dynamic';

const requestSchema = z.object({
  salonSlug: z.string().min(1),
  cancellationPolicy: cancellationPolicySchema,
}).strict();

export async function GET(request: Request): Promise<Response> {
  const salonSlug = new URL(request.url).searchParams.get('salonSlug');
  if (!salonSlug) {
    return Response.json({ error: { code: 'VALIDATION_ERROR', message: 'Salon is required.' } }, { status: 400 });
  }
  const { error, salon } = await requireAdminSalon(salonSlug);
  if (error || !salon) {
    return error!;
  }
  return Response.json({ data: { policy: resolveCancellationPolicy(salon.settings, salon.id) } }, { headers: { 'Cache-Control': 'no-store' } });
}

export async function PATCH(request: Request): Promise<Response> {
  const parsed = requestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return Response.json({ error: { code: 'VALIDATION_ERROR', message: 'Enter a valid cancellation policy.' } }, { status: 400 });
  }
  const { salonSlug, cancellationPolicy } = parsed.data;
  const { error, salon } = await requireAdminSalon(salonSlug);
  if (error || !salon) {
    return error!;
  }
  const guard = await requireAdminOwner(salon.id, 'Only the salon owner can change deposit requirements.');
  if (!guard.ok) {
    return guard.response;
  }

  const [updated] = await db.update(salonSchema).set({
    settings: sql`jsonb_set(coalesce(${salonSchema.settings}, '{}'::jsonb), '{cancellationPolicy}', ${JSON.stringify(cancellationPolicy)}::jsonb, true)`,
    updatedAt: new Date(),
  }).where(eq(salonSchema.id, salon.id)).returning();

  await logAuditEvent({
    salonId: salon.id,
    actorType: 'admin',
    actorId: guard.admin.id,
    action: 'settings_updated',
    entityType: 'salon',
    entityId: salon.id,
    metadata: { feature: 'cancellation_policy', cancellationPolicy },
  });
  return Response.json({ data: { policy: resolveCancellationPolicy(updated?.settings, salon.id) } }, { headers: { 'Cache-Control': 'no-store' } });
}
