import { beforeEach, expect, it, vi } from 'vitest';

import type { DanielaConfig } from './config';
import { dispatchOwnerAlerts, dispatchPending, processDaniela } from './service';

vi.mock('server-only', () => ({}));
const mocks = vi.hoisted(() => ({
  claim: vi.fn(),
  finish: vi.fn(),
  context: vi.fn(),
  telegram: vi.fn(),
  sheets: vi.fn(),
  claimSend: vi.fn(),
  finalizeCall: vi.fn(),
  sendSms: vi.fn(),
  openings: vi.fn(),
  formatBody: vi.fn(),
  scrub: vi.fn(),
}));
vi.mock('./callerContext.server', () => ({ getCallerContext: mocks.context }));
vi.mock('./providers', () => ({ sendTelegram: mocks.telegram, sendSms: mocks.sendSms }));
vi.mock('./callOpenings.server', () => ({ getDanielaCallOpenings: mocks.openings }));
vi.mock('./callBookingMessage', () => ({ formatCallBookingMessage: mocks.formatBody }));
vi.mock('./sheets', () => ({ readSheets: mocks.sheets, parseSheets: vi.fn(), syncContact: vi.fn() }));
vi.mock('./store', () => ({
  claimAlert: mocks.claim,
  finishAlert: mocks.finish,
  claimSend: mocks.claimSend,
  finalizeCallBookingSend: mocks.finalizeCall,
  finishSend: vi.fn(),
  dirtyContacts: vi.fn(),
  importContacts: vi.fn(),
  markContactSynced: vi.fn(),
  queueCampaign: vi.fn(),
  scrubOldBodies: mocks.scrub,
}));

const config: DanielaConfig = {
  mode: 'live',
  salonId: 'synthetic-isla',
  accountSid: `AC${'a'.repeat(32)}`,
  authToken: 'synthetic',
  fromNumber: '+14165550101',
  publicOrigin: 'https://example.test',
  greeting: 'Test',
  bookingMessage: 'Test',
  promoMessage: 'Test',
  blockedPhones: [],
  preferredPhones: [],
  sheets: [{ spreadsheetId: 'main', tab: 'Sheet1', role: 'primary' }, { spreadsheetId: 'inbound', tab: 'CRM', role: 'inbound' }],
  telegramChatId: '1',
  campaignEnabled: false,
};
const event = { id: 'synthetic-event', kind: 'call', phone: '+14165550100', body: null, receivedAt: new Date('2026-11-02T20:05:26Z') };
const target = { kind: 'call' as const, providerSid: `CA${'b'.repeat(32)}` };

beforeEach(() => {
  vi.resetAllMocks();
  mocks.claim.mockResolvedValue(null);
  mocks.claimSend.mockResolvedValue(null);
  mocks.context.mockResolvedValue({ match: 'matched', name: 'Synthetic Client', nextAppointment: null });
  mocks.telegram.mockResolvedValue(true);
  mocks.sendSms.mockResolvedValue({ sid: `SM${'c'.repeat(32)}` });
  mocks.finalizeCall.mockImplementation(async (_config: DanielaConfig, item: { id: string }, body: string) => ({ ...item, body }));
  mocks.openings.mockResolvedValue({ timeZone: 'America/Toronto', openings: [] });
  mocks.formatBody.mockImplementation((template: string) => `${template}\nOpenings: none`);
});

it('renders and persists a call booking body before immediate provider dispatch', async () => {
  const item = { id: `ds_di_${config.accountSid}_call_CA${'1'.repeat(32)}`, purpose: 'booking', body: 'Original', phone: '+14165550100' };
  mocks.claimSend.mockResolvedValueOnce(item);

  await dispatchPending(config);

  expect(mocks.openings).toHaveBeenCalledWith(config.salonId);
  expect(mocks.formatBody).toHaveBeenCalledWith('Original', expect.anything());
  expect(mocks.finalizeCall).toHaveBeenCalledWith(config, item, 'Original\nOpenings: none');
  expect(mocks.sendSms).toHaveBeenCalledWith(config, expect.objectContaining({ body: 'Original\nOpenings: none' }));
});

it('keeps the original body when availability lookup fails and does not enrich SMS or promo sends', async () => {
  const call = { id: `ds_di_${config.accountSid}_call_CA${'2'.repeat(32)}`, purpose: 'booking', body: 'Original', phone: '+14165550100' };
  const sms = { id: `ds_di_${config.accountSid}_sms_SM${'2'.repeat(32)}`, purpose: 'booking', body: 'SMS original', phone: '+14165550100' };
  const promo = { ...sms, purpose: 'promo', body: 'Promotion' };
  mocks.claimSend.mockResolvedValueOnce(call).mockResolvedValueOnce(sms).mockResolvedValueOnce(promo);
  mocks.openings.mockRejectedValueOnce(new Error('availability unavailable'));

  await dispatchPending(config);

  expect(mocks.sendSms).toHaveBeenNthCalledWith(1, config, expect.objectContaining({ body: 'Original' }));
  expect(mocks.sendSms).toHaveBeenNthCalledWith(2, config, expect.objectContaining({ body: 'SMS original' }));
  expect(mocks.sendSms).toHaveBeenNthCalledWith(3, config, promo);
  expect(mocks.openings).toHaveBeenCalledOnce();
  expect(mocks.formatBody).not.toHaveBeenCalled();
});

it('uses the same call preparation during cron recovery and skips provider when finalization is suppressed', async () => {
  const item = { id: `ds_di_${config.accountSid}_call_CA${'3'.repeat(32)}`, purpose: 'booking', body: 'Original', phone: '+14165550100' };
  mocks.claimSend.mockResolvedValueOnce(item).mockResolvedValueOnce(null);
  mocks.finalizeCall.mockResolvedValueOnce(null);

  await processDaniela(config);

  expect(mocks.finalizeCall).toHaveBeenCalledWith(config, item, 'Original\nOpenings: none');
  expect(mocks.sendSms).not.toHaveBeenCalled();
});

it('does not send a call when finalization throws', async () => {
  const item = { id: `ds_di_${config.accountSid}_call_CA${'4'.repeat(32)}`, purpose: 'booking', body: 'Original', phone: '+14165550100' };
  mocks.claimSend.mockResolvedValueOnce(item).mockResolvedValueOnce(null);
  mocks.finalizeCall.mockRejectedValueOnce(new Error('database unavailable'));

  await expect(dispatchPending(config)).rejects.toThrow('database unavailable');
  expect(mocks.sendSms).not.toHaveBeenCalled();
});

it('delivers the specific incoming-call alert without reading Sheets or running campaign admission', async () => {
  mocks.claim.mockResolvedValueOnce(event);

  expect(await dispatchOwnerAlerts(config, target)).toBe(1);
  expect(mocks.claim).toHaveBeenCalledWith(config, expect.any(Date), target);
  expect(mocks.context).toHaveBeenCalledWith(config, event.phone);
  expect(mocks.telegram).toHaveBeenCalledWith(config, expect.stringContaining('📞 Incoming call'));
  expect(mocks.telegram).toHaveBeenCalledWith(config, expect.stringContaining('Name:\nSynthetic Client'));
  expect(mocks.finish).toHaveBeenCalledWith(config, event.id, true);
  expect(mocks.sheets).not.toHaveBeenCalled();
  expect(mocks.claim).toHaveBeenCalledOnce();
});

it('still delivers the phone/date/message alert if optional client enrichment fails', async () => {
  mocks.claim.mockResolvedValueOnce({ ...event, kind: 'sms', body: 'Please call me' });
  mocks.context.mockRejectedValueOnce(new Error('Synthetic client lookup outage'));

  expect(await dispatchOwnerAlerts(config, { ...target, kind: 'sms' })).toBe(1);
  expect(mocks.telegram).toHaveBeenCalledWith(config, expect.stringContaining('Message:\nPlease call me'));
  expect(mocks.telegram).toHaveBeenCalledWith(config, expect.stringContaining('Name:\nTemporarily unavailable'));
});

it('does not claim or send owner alerts in shadow mode', async () => {
  expect(await dispatchOwnerAlerts({ ...config, mode: 'shadow' }, target)).toBe(0);
  expect(mocks.claim).not.toHaveBeenCalled();
  expect(mocks.telegram).not.toHaveBeenCalled();
});

it('retains uncertain provider outcomes without automatically sending the alert again', async () => {
  mocks.claim.mockResolvedValueOnce(event);
  mocks.telegram.mockResolvedValueOnce(false);

  expect(await dispatchOwnerAlerts(config, target)).toBe(0);
  expect(mocks.finish).toHaveBeenCalledWith(config, event.id, false);
  expect(mocks.telegram).toHaveBeenCalledOnce();
});

it('lets the recovery worker send pending alerts even if its Sheets refresh fails', async () => {
  mocks.sheets.mockRejectedValueOnce(new Error('Synthetic Sheets outage'));
  mocks.claim.mockResolvedValueOnce(event);

  expect(await processDaniela(config)).toMatchObject({ alerts: 1, sheetsFailed: true });
  expect(mocks.telegram).toHaveBeenCalledOnce();
});
