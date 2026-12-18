import { z } from 'zod';

import { requireAdminOwner, requireAdminSalon } from '@/libs/adminAuth';
import {
  CancellationPolicyError,
  changeClientCancellationPolicy,
  getClientCancellationHistory,
} from '@/libs/cancellationPolicy.server';
import { db } from '@/libs/DB';

const actionSchema = z.object({
  salonSlug: z.string().min(1),
  action: z.enum(['require', 'remove', 'forgive']),
  appointmentId: z.string().optional(),
}).strict();

function errorResponse(error: unknown): Response {
  if (error instanceof CancellationPolicyError) {
    const status = error.code === 'CLIENT_NOT_FOUND' || error.code === 'EVENT_NOT_FOUND' ? 404 : 409;
    const message = error.code === 'POLICY_DISABLED'
      ? 'Enable cancellation protection in Booking Rules & Policies before requiring a deposit.'
      : 'This record has changed. Reopen the client profile to refresh it.';
    return Response.json({ error: { code: error.code, message } }, { status });
  }
  console.error('Client cancellation policy error:', error);
  return Response.json({ error: { code: 'CANCELLATION_POLICY_ERROR', message: 'The client policy could not be updated.' } }, { status: 500 });
}

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const salonSlug = new URL(request.url).searchParams.get('salonSlug');
  if (!salonSlug) {
    return Response.json({ error: { code: 'VALIDATION_ERROR', message: 'Salon is required.' } }, { status: 400 });
  }
  const { error, salon } = await requireAdminSalon(salonSlug);
  if (error || !salon) {
    return error!;
  }
  const { id } = await params;
  try {
    return Response.json({ data: { history: await getClientCancellationHistory(db, { salonId: salon.id, clientId: id }) } }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (cause) {
    return errorResponse(cause);
  }
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const parsed = actionSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return Response.json({ error: { code: 'VALIDATION_ERROR', message: 'Choose a valid client policy action.' } }, { status: 400 });
  }
  const { salonSlug, action, appointmentId } = parsed.data;
  const { error, salon } = await requireAdminSalon(salonSlug);
  if (error || !salon) {
    return error!;
  }
  const guard = await requireAdminOwner(salon.id, 'Only the salon owner can change deposit requirements.');
  if (!guard.ok) {
    return guard.response;
  }
  const { id } = await params;
  try {
    const history = await db.transaction(tx => changeClientCancellationPolicy(tx, { salonId: salon.id, clientId: id, actorId: guard.admin.id, action, appointmentId }));
    return Response.json({ data: { history } }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (cause) {
    return errorResponse(cause);
  }
}
