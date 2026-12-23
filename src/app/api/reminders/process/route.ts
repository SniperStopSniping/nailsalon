import { processAppointmentReminders } from '@/libs/appointmentReminders';
import { sweepExpiredApprovalRequests } from '@/libs/approvalRequestSweeper';
import { runNightlyAppointmentCompletion } from '@/libs/nightlyAppointmentCompletion.server';

export const maxDuration = 300;

type ErrorResponse = {
  error: {
    code: string;
    message: string;
  };
};

async function handleProcess(request: Request): Promise<Response> {
  try {
    const expectedSecret = process.env.CRON_SECRET;

    if (!expectedSecret) {
      return Response.json(
        {
          error: {
            code: 'MISCONFIGURED',
            message: 'Server misconfiguration',
          },
        } satisfies ErrorResponse,
        { status: 500 },
      );
    }

    const providedSecret = getCronSecret(request);
    if (!providedSecret || providedSecret !== expectedSecret) {
      return Response.json(
        {
          error: {
            code: 'UNAUTHORIZED',
            message: 'Invalid or missing cron secret',
          },
        } satisfies ErrorResponse,
        { status: 401 },
      );
    }

    // Let the reminder and expiry work finish independently of checkouts.
    // Await both branches even if one rejects so a retry can't interrupt
    // in-flight writes in the other.
    const [reminders, completion] = await Promise.allSettled([
      (async () => {
        const result = await processAppointmentReminders();
        const approvalRequests = await sweepExpiredApprovalRequests();
        return { ...result, approvalRequests };
      })(),
      runNightlyAppointmentCompletion(),
    ]);
    if (reminders.status === 'rejected') {
      throw reminders.reason;
    }
    if (completion.status === 'rejected') {
      throw completion.reason;
    }
    return Response.json({ data: { ...reminders.value, nightlyCompletion: completion.value } });
  } catch (error) {
    console.error('[REMINDERS] Failed to process appointment reminders:', error);
    return Response.json(
      {
        error: {
          code: 'INTERNAL_ERROR',
          message: 'Failed to process appointment reminders',
        },
      } satisfies ErrorResponse,
      { status: 500 },
    );
  }
}

export const GET = handleProcess;
export const POST = handleProcess;

function getCronSecret(request: Request): string | null {
  const headerSecret = request.headers.get('x-cron-secret');
  if (headerSecret) {
    return headerSecret;
  }

  const authHeader = request.headers.get('authorization');
  if (authHeader?.startsWith('Bearer ')) {
    return authHeader.slice('Bearer '.length).trim();
  }

  return null;
}
