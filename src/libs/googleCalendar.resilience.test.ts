/* eslint-disable import/first */
/**
 * Connection resilience for the Google Calendar integration.
 *
 * Production context: a salon silently lost online booking for hours. The
 * refresh token was rejected, the connection latched to `reconnect_required`,
 * the precise Google error was overwritten by a generic string, and nobody was
 * told. These cover the behaviours that prevent a repeat.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  db,
  fetchMock,
  updateSet,
  updateReturning,
  selectRows,
  sendGoogleCalendarDisconnectedEmail,
  encryptIntegrationSecret,
  decryptIntegrationSecret,
  resetConnectionRevision,
  txStatus,
} = vi.hoisted(() => {
  const updateReturning = vi.fn(async () => [{ salonId: 'salon_1' }]);
  const updateWhere = vi.fn(() => {
    const promise = Promise.resolve(undefined) as unknown as Promise<undefined> & { returning: unknown };
    promise.returning = updateReturning;
    return promise;
  });
  const updateSet = vi.fn((_values: Record<string, unknown>) => ({ where: updateWhere }));
  const selectRows: unknown[][] = [];
  const query = {
    from: () => query,
    where: () => query,
    limit: async () => selectRows.shift() ?? [],
  };
  let connectionRevision = 1;
  const txStatus = { value: 'active' };
  const resetConnectionRevision = () => {
    connectionRevision = 1;
    txStatus.value = 'active';
  };
  const transaction = vi.fn(async (work: (tx: unknown) => unknown) => {
    let revisionRead = 0;
    const txQuery = {
      from: () => txQuery,
      where: () => txQuery,
      for: () => txQuery,
      limit: async () => [{
        revision: `rev_${revisionRead++ === 0 ? connectionRevision : connectionRevision + 1}`,
        status: txStatus.value,
      }],
    };
    const txUpdate = {
      set: updateSet,
    };
    const result = await work({ select: () => txQuery, update: () => txUpdate });
    connectionRevision += 1;
    return result;
  });
  return {
    db: { select: () => query, transaction, update: () => ({ set: updateSet }) },
    fetchMock: vi.fn(),
    updateSet,
    updateReturning,
    selectRows,
    sendGoogleCalendarDisconnectedEmail: vi.fn(async () => true),
    encryptIntegrationSecret: vi.fn((plain: string) => ({ ciphertext: `enc(${plain})`, keyVersion: 7 })),
    decryptIntegrationSecret: vi.fn(() => 'stored-refresh-token'),
    resetConnectionRevision,
    txStatus,
  };
});

vi.mock('server-only', () => ({}));
vi.mock('@/libs/DB', () => ({ db }));
vi.mock('@/libs/lusterSecurity', () => ({ encryptIntegrationSecret, decryptIntegrationSecret }));
vi.mock('@/libs/googleCalendarAlerts', () => ({ sendGoogleCalendarDisconnectedEmail }));
vi.mock('@/libs/Env', () => ({
  Env: {
    GOOGLE_OAUTH_CLIENT_ID: 'client-id',
    GOOGLE_OAUTH_CLIENT_SECRET: 'client-secret',
    GOOGLE_CALENDAR_ENABLED: 'false',
  },
}));

import {
  getGoogleCalendarBusyWindows,
  getGoogleCalendarBusyWindowsReadOnly,
} from './googleCalendar';

const SALON_ID = 'salon_1';

function connectionRow(status = 'active') {
  return {
    salonId: SALON_ID,
    status,
    encryptedRefreshToken: 'enc(stored-refresh-token)',
    encryptionKeyVersion: 1,
    destinationCalendarId: 'primary',
    busyCalendarIds: ['primary'],
    revision: 'rev_1',
  };
}

function tokenResponse(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), { status });
}

/** Drive the OAuth path by asking for busy windows. */
async function runBusyWindows() {
  return getGoogleCalendarBusyWindows({
    salonId: SALON_ID,
    startTime: new Date('2026-06-10T04:00:00.000Z'),
    endTime: new Date('2026-06-11T04:00:00.000Z'),
    timeZone: 'America/Toronto',
  });
}

async function runReadOnlyBusyWindows() {
  return getGoogleCalendarBusyWindowsReadOnly({
    salonId: SALON_ID,
    startTime: new Date('2026-06-10T04:00:00.000Z'),
    endTime: new Date('2026-06-11T04:00:00.000Z'),
    timeZone: 'America/Toronto',
  });
}

function lastSetPayload() {
  return updateSet.mock.calls.at(-1)?.[0];
}

function allSetPayloads() {
  return updateSet.mock.calls.map(call => call[0]);
}

describe('refresh token rotation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetConnectionRevision();
    selectRows.length = 0;
    updateReturning.mockResolvedValue([{ salonId: SALON_ID }]);
    vi.stubGlobal('fetch', fetchMock);
  });

  it('encrypts and saves a refresh token when Google rotates one', async () => {
    selectRows.push([connectionRow()]);
    fetchMock.mockImplementation(async (url: string) =>
      (String(url).includes('/token')
        ? tokenResponse({ access_token: 'at', expires_in: 3600, refresh_token: 'ROTATED-TOKEN' })
        : tokenResponse({ calendars: { primary: { busy: [] } } })));

    await runBusyWindows();

    expect(encryptIntegrationSecret).toHaveBeenCalledWith('ROTATED-TOKEN');
    expect(allSetPayloads()).toContainEqual(expect.objectContaining({
      status: 'active',
      encryptedRefreshToken: 'enc(ROTATED-TOKEN)',
      encryptionKeyVersion: 7,
    }));
  });

  it('preserves the stored token when Google returns none', async () => {
    selectRows.push([connectionRow()]);
    fetchMock.mockImplementation(async (url: string) =>
      (String(url).includes('/token')
        ? tokenResponse({ access_token: 'at', expires_in: 3600 })
        : tokenResponse({ calendars: { primary: { busy: [] } } })));

    await runBusyWindows();

    // Writing the field at all would blank the credential and break the salon.
    expect(encryptIntegrationSecret).not.toHaveBeenCalled();

    for (const payload of allSetPayloads()) {
      expect(payload).not.toHaveProperty('encryptedRefreshToken');
    }
  });
});

describe('failure classification and latching', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetConnectionRevision();
    selectRows.length = 0;
    updateReturning.mockResolvedValue([{ salonId: SALON_ID }]);
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('requires an actual connection when advertising Google-checked openings', async () => {
    const request = {
      salonId: 'salon_without_connection',
      startTime: new Date('2026-06-10T04:00:00Z'),
      endTime: new Date('2026-06-11T04:00:00Z'),
      timeZone: 'America/Toronto',
    };

    await expect(getGoogleCalendarBusyWindowsReadOnly(request)).resolves.toEqual([]);
    await expect(getGoogleCalendarBusyWindowsReadOnly({ ...request, requireCalendar: true })).rejects.toMatchObject({ name: 'GoogleCalendarAvailabilityError' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not permanently latch on a temporary failure', async () => {
    selectRows.push([connectionRow()]);
    fetchMock.mockImplementation(async (url: string) =>
      (String(url).includes('/token') ? tokenResponse({ error: 'backend_error' }, 503) : tokenResponse({})));

    await expect(runBusyWindows()).rejects.toThrow();

    expect(lastSetPayload()).toMatchObject({
      status: 'degraded',
      lastError: expect.stringContaining('[temporary]'),
    });
    expect(sendGoogleCalendarDisconnectedEmail).not.toHaveBeenCalled();
  });

  it('retries a temporary failure exactly once', async () => {
    selectRows.push([connectionRow()]);
    let tokenCalls = 0;
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).includes('/token')) {
        tokenCalls += 1;
        return tokenResponse({ error: 'backend_error' }, 503);
      }
      return tokenResponse({});
    });

    await expect(runBusyWindows()).rejects.toThrow();

    expect(tokenCalls).toBe(2);
  });

  it('never retries a confirmed invalid_grant', async () => {
    selectRows.push([connectionRow()]);
    let tokenCalls = 0;
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).includes('/token')) {
        tokenCalls += 1;
        return tokenResponse({ error: 'invalid_grant', error_description: 'Token has been expired' }, 400);
      }
      return tokenResponse({});
    });

    await expect(runBusyWindows()).rejects.toThrow();

    // A second identical request cannot change the answer.
    expect(tokenCalls).toBe(1);
  });

  it('latches to reconnect_required on a confirmed invalid_grant and keeps Google’s reason', async () => {
    selectRows.push([connectionRow()]);
    fetchMock.mockImplementation(async (url: string) =>
      (String(url).includes('/token')
        ? tokenResponse({ error: 'invalid_grant', error_description: 'Token has been expired' }, 400)
        : tokenResponse({})));

    await expect(runBusyWindows()).rejects.toThrow();

    const payload = lastSetPayload();

    expect(payload).toMatchObject({ status: 'reconnect_required' });
    expect(String(payload?.lastError)).toContain('[invalid_grant]');
    // The generic string used to destroy this evidence in production.
    expect(String(payload?.lastError)).toContain('Token has been expired');
  });

  it('reports an unreadable stored token as a key problem, not a reconnect', async () => {
    selectRows.push([connectionRow()]);
    decryptIntegrationSecret.mockImplementationOnce(() => {
      throw new Error('bad key');
    });

    await expect(runBusyWindows()).rejects.toThrow();

    expect(lastSetPayload()).toMatchObject({
      status: 'degraded',
      lastError: expect.stringContaining('[token_decrypt_failed]'),
    });
    // Reconnecting would mask a key-management problem.
    expect(sendGoogleCalendarDisconnectedEmail).not.toHaveBeenCalled();
  });
});

describe('owner notification', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetConnectionRevision();
    selectRows.length = 0;
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockImplementation(async (url: string) =>
      (String(url).includes('/token')
        ? tokenResponse({ error: 'invalid_grant', error_description: 'Token has been expired' }, 400)
        : tokenResponse({})));
  });

  it('emails the owner once when the status first transitions', async () => {
    selectRows.push([connectionRow()]);
    updateReturning.mockResolvedValue([{ salonId: SALON_ID }]); // the update flipped it

    await expect(runBusyWindows()).rejects.toThrow();

    expect(sendGoogleCalendarDisconnectedEmail).toHaveBeenCalledTimes(1);
    expect(sendGoogleCalendarDisconnectedEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        salonId: SALON_ID,
        classification: expect.objectContaining({ kind: 'invalid_grant' }),
      }),
      expect.objectContaining({
        signal: undefined,
        timeoutMs: 5_000,
      }),
    );
  });

  it('does not email again on later requests while already disconnected', async () => {
    selectRows.push([connectionRow()]);
    txStatus.value = 'reconnect_required';

    await expect(runBusyWindows()).rejects.toThrow();

    expect(sendGoogleCalendarDisconnectedEmail).not.toHaveBeenCalled();
    // The diagnosis is still refreshed so operators see the latest attempt.
    expect(lastSetPayload()).toMatchObject({ lastError: expect.stringContaining('[invalid_grant]') });
  });

  it('still fails closed when the alert itself throws', async () => {
    selectRows.push([connectionRow()]);
    updateReturning.mockResolvedValue([{ salonId: SALON_ID }]);
    sendGoogleCalendarDisconnectedEmail.mockRejectedValueOnce(new Error('smtp down'));

    // Availability must still refuse rather than silently allow bookings.
    await expect(runBusyWindows()).rejects.toThrow();
  });
});

describe('customer-facing availability while disconnected', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetConnectionRevision();
    selectRows.length = 0;
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('refuses to return busy windows while a reconnect is required', async () => {
    // An already-latched connection short-circuits before any token request.
    selectRows.push([connectionRow('reconnect_required')]);

    await expect(runBusyWindows()).rejects.toMatchObject({ reconnectRequired: true });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('clears the error state after a successful reconnection', async () => {
    selectRows.push([connectionRow('degraded')]);
    fetchMock.mockImplementation(async (url: string) =>
      (String(url).includes('/token')
        ? tokenResponse({ access_token: 'at', expires_in: 3600 })
        : tokenResponse({ calendars: { primary: { busy: [] } } })));

    await runBusyWindows();

    expect(allSetPayloads()).toContainEqual(expect.objectContaining({
      status: 'active',
      lastError: null,
    }));
    expect(sendGoogleCalendarDisconnectedEmail).not.toHaveBeenCalled();
  });
});

describe('read-only customer busy windows', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetConnectionRevision();
    selectRows.length = 0;
    vi.stubGlobal('fetch', fetchMock);
  });

  it('uses a tenant OAuth connection without persisting health or credentials', async () => {
    selectRows.push([connectionRow()], []);
    fetchMock.mockImplementation(async (url: string) =>
      (String(url).includes('/token')
        ? tokenResponse({ access_token: 'at', expires_in: 3600 })
        : tokenResponse({ calendars: { primary: { busy: [] } } })));

    await runReadOnlyBusyWindows();

    expect(encryptIntegrationSecret).not.toHaveBeenCalled();
    expect(updateSet).not.toHaveBeenCalled();
    expect(db.transaction).not.toHaveBeenCalled();
    expect(sendGoogleCalendarDisconnectedEmail).not.toHaveBeenCalled();
  });

  it('fails closed when OAuth supplies a rotated refresh token it cannot persist', async () => {
    selectRows.push([connectionRow()]);
    fetchMock.mockResolvedValue(tokenResponse({
      access_token: 'at',
      expires_in: 3600,
      refresh_token: 'ROTATED-TOKEN',
    }));

    await expect(runReadOnlyBusyWindows()).rejects.toMatchObject({
      name: 'GoogleCalendarAvailabilityError',
      reconnectRequired: false,
    });

    expect(encryptIntegrationSecret).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(updateSet).not.toHaveBeenCalled();
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it('fails closed without recording connection health or sending an alert', async () => {
    selectRows.push([connectionRow()]);
    fetchMock.mockResolvedValue(tokenResponse({ error: 'invalid_grant' }, 400));

    await expect(runReadOnlyBusyWindows()).rejects.toMatchObject({
      name: 'GoogleCalendarAvailabilityError',
      reconnectRequired: true,
    });

    expect(updateSet).not.toHaveBeenCalled();
    expect(db.transaction).not.toHaveBeenCalled();
    expect(sendGoogleCalendarDisconnectedEmail).not.toHaveBeenCalled();
  });

  it('rejects an already-aborted source signal before contacting Google', async () => {
    const controller = new AbortController();
    controller.abort(new Error('caller cancelled'));

    await expect(getGoogleCalendarBusyWindowsReadOnly({
      salonId: SALON_ID,
      startTime: new Date('2026-06-10T04:00:00.000Z'),
      endTime: new Date('2026-06-11T04:00:00.000Z'),
      timeZone: 'America/Toronto',
      signal: controller.signal,
    })).rejects.toThrow('Google provider request was aborted');

    expect(fetchMock).not.toHaveBeenCalled();
    expect(updateSet).not.toHaveBeenCalled();
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it('enforces the aggregate read-only deadline during token acquisition', async () => {
    vi.useFakeTimers();
    selectRows.push([connectionRow()]);
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => new Promise((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }));

    const pending = getGoogleCalendarBusyWindowsReadOnly({
      salonId: SALON_ID,
      startTime: new Date('2026-06-10T04:00:00.000Z'),
      endTime: new Date('2026-06-11T04:00:00.000Z'),
      timeZone: 'America/Toronto',
      timeoutMs: 10,
    });
    const outcome = pending.then(
      () => null,
      error => error,
    );

    await vi.advanceTimersByTimeAsync(10);

    expect(await outcome).toMatchObject({ message: 'Google provider request was aborted' });
    expect(updateSet).not.toHaveBeenCalled();
    expect(db.transaction).not.toHaveBeenCalled();

    vi.useRealTimers();
  });
});
