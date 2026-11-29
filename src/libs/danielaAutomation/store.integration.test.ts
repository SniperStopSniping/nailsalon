import path from 'node:path';

import { PGlite } from '@electric-sql/pglite';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import * as schema from '@/models/Schema';

import type { DanielaConfig } from './config';
import { BOOKING_COOLDOWN_MS } from './policy';
import { acquireWorker, claimAlert, claimSend, finalizeCallBookingSend, finishAlert, finishSend, importContacts, queueCampaign, recordInbound, recordStatus, releaseWorker, scrubOldBodies } from './store';

vi.mock('server-only', () => ({}));
const holder = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('@/libs/DB', () => ({ get db() {
  return holder.db;
} }));

const config: DanielaConfig = {
  mode: 'live',
  salonId: 'isla-private-test',
  accountSid: `AC${'a'.repeat(32)}`,
  authToken: 'synthetic-auth',
  fromNumber: '+14165550101',
  publicOrigin: 'https://example.test',
  greeting: 'Synthetic greeting',
  bookingMessage: 'Synthetic booking link',
  promoMessage: 'Synthetic promotion',
  blockedPhones: [],
  preferredPhones: [],
  sheets: [{ spreadsheetId: 'main', tab: 'Sheet1', role: 'primary' }, { spreadsheetId: 'copy', tab: 'CRM', role: 'inbound' }],
  telegramChatId: '1',
  campaignEnabled: true,
};
const now = new Date('2026-10-26T15:00:00Z');
const phone = '+14165550100';
let client: PGlite;
let db: ReturnType<typeof drizzle<typeof schema>>;
let seq = 0;
const inbound = (body = 'Hello', from = phone) => ({ kind: 'sms' as const, providerSid: `SM${String(++seq).padStart(32, '0')}`, from, body });
const caller = (from = phone) => ({ kind: 'call' as const, providerSid: `CA${String(++seq).padStart(32, '0')}`, from, body: '' });
const row = (p = phone, extra = {}) => ({ phone: p, blocked: false, optedOut: false, campaignEligible: true, rowOrder: 2, lastBookingAt: null, promoAttemptedAt: null, promoAcceptedAt: null, lastInboundAt: null, lastMessage: null, lastInboundSid: null, ...extra });

beforeAll(async () => {
  client = new PGlite();
  db = drizzle(client, { schema });
  await migrate(db, { migrationsFolder: path.join(process.cwd(), 'migrations') });
  holder.db = db;
  await db.insert(schema.salonSchema).values([
    { id: config.salonId, slug: 'isla-nail-studio', name: 'Synthetic Isla' },
    { id: 'other-private-test', slug: 'other-private-test', name: 'Other salon' },
  ]);
}, 60_000);

beforeEach(async () => {
  await db.delete(schema.danielaSendSchema);
  await db.delete(schema.danielaInboundSchema);
  await db.delete(schema.danielaContactSchema);
  await db.delete(schema.danielaAutomationStateSchema);
  await importContacts(config, [], now);
});

afterAll(async () => client?.close());

it('deduplicates a repeated provider event and holds distinct repeats behind the pending booking reply', async () => {
  const event = inbound();

  expect(await recordInbound(config, event, now)).toBe('queued');
  expect(await recordInbound(config, event, now)).toBe('duplicate');
  expect(await recordInbound(config, inbound(), now)).toBe('cooldown');
  expect(await db.select().from(schema.danielaSendSchema)).toHaveLength(1);
});

it('uses exactly seven days from accepted send, including the boundary', async () => {
  await recordInbound(config, inbound(), now);
  const send = (await claimSend(config, now))!;
  await finishSend(config, send, { sid: `SM${'f'.repeat(32)}` }, now);

  expect(await recordInbound(config, inbound(), new Date(now.getTime() + BOOKING_COOLDOWN_MS - 1))).toBe('cooldown');
  expect(await recordInbound(config, inbound(), new Date(now.getTime() + BOOKING_COOLDOWN_MS))).toBe('queued');
});

it('handles anonymous calls without attempting SMS', async () => {
  expect(await recordInbound(config, { ...inbound('', 'anonymous'), kind: 'call' }, now)).toBe('invalid_number');
  expect(await db.select().from(schema.danielaSendSchema)).toHaveLength(0);
});

it('applies STOP before a pending send, never books or cancels an appointment, and START does not grant marketing eligibility', async () => {
  await recordInbound(config, inbound(), now);

  expect(await recordInbound(config, inbound('CANCEL'), now)).toBe('stop');
  expect(await claimSend(config, now)).toBeNull();
  expect(await recordInbound(config, inbound('START'), now)).toBe('start');

  const [contact] = await db.select().from(schema.danielaContactSchema);

  expect(contact).toMatchObject({ providerOptOut: false, campaignEligible: false });
  expect(await recordInbound(config, inbound(), now)).toBe('queued');
});

it('preserves a fresh STOP across repeated imports and lets an actual START restore the provider preference', async () => {
  await recordInbound(config, inbound('STOP'), now);
  await importContacts(config, [row()], now);

  expect(await recordInbound(config, inbound(), now)).toBe('blocked');

  await recordInbound(config, inbound('START'), now);
  await importContacts(config, [row(phone, { optedOut: true })], now);

  expect(await recordInbound(config, inbound(), now)).toBe('queued');
});

it('does not automatically resend unknown provider outcomes, even after seven days', async () => {
  await recordInbound(config, inbound(), now);
  const send = (await claimSend(config, now))!;
  await finishSend(config, send, { unknown: true }, now);

  expect(await claimSend(config, now)).toBeNull();
  expect(await recordInbound(config, inbound(), new Date(now.getTime() + 8 * 86400_000))).toBe('cooldown');
});

it('parks interrupted sending as unknown instead of making it pending', async () => {
  await recordInbound(config, inbound(), now);
  await claimSend(config, now);
  await claimSend(config, new Date(now.getTime() + 121_000));
  const [send] = await db.select().from(schema.danielaSendSchema);

  expect(send!.state).toBe('unknown');
});

it('accepts signed callback evidence before the sender finishes and never regresses a delivered status', async () => {
  await recordInbound(config, inbound(), now);
  const send = (await claimSend(config, now))!;
  const params = { To: phone, From: config.fromNumber, MessageSid: `SM${'d'.repeat(32)}`, MessageStatus: 'delivered' };

  expect(await recordStatus(config, send.id, params, now)).toBe(true);

  await finishSend(config, send, { unknown: true }, now);
  await recordStatus(config, send.id, { ...params, MessageStatus: 'queued' }, now);
  const [stored] = await db.select().from(schema.danielaSendSchema);

  expect(stored).toMatchObject({ state: 'delivered', providerSid: params.MessageSid });
});

it('rejects cross-recipient callbacks and unsent intent adoption', async () => {
  await recordInbound(config, inbound(), now);
  const [send] = await db.select().from(schema.danielaSendSchema);
  const params = { To: phone, From: config.fromNumber, MessageSid: `SM${'e'.repeat(32)}`, MessageStatus: 'delivered' };

  expect(await recordStatus(config, send!.id, params, now)).toBe(false);

  await claimSend(config, now);

  expect(await recordStatus(config, send!.id, { ...params, To: '+14165550199' }, now)).toBe(false);
});

it('preserves existing campaign attempt markers and admits only one recipient per Toronto slot', async () => {
  await importContacts(config, [row(phone, { promoAttemptedAt: new Date(0) }), row('+14165550102', { rowOrder: 3 }), row('+14165550103', { rowOrder: 4 })], now);

  expect(await queueCampaign(config, now)).toBe(true);
  expect(await queueCampaign(config, now)).toBe(false);

  const [send] = await db.select().from(schema.danielaSendSchema);

  expect(send).toMatchObject({ phone: '+14165550102', purpose: 'promo' });
});

it('preserves campaign attempts after rejection rather than restarting from the first row', async () => {
  await importContacts(config, [row()], now);
  await queueCampaign(config, now);
  const send = (await claimSend(config, now))!;
  await finishSend(config, send, { errorCode: '21211' }, now);
  const next = new Date(now.getTime() + 30 * 60_000);
  await importContacts(config, [row()], next);

  expect(await queueCampaign(config, next)).toBe(false);
});

it('honors preferred recipients but never bypasses blocked phones', async () => {
  await importContacts(config, [row(), row('+14165550102', { rowOrder: 20 })], now);
  const preferred = { ...config, preferredPhones: ['+14165550102'], blockedPhones: ['+14165550102'] };
  await queueCampaign(preferred, now);

  expect((await db.select().from(schema.danielaSendSchema))[0]!.phone).toBe(phone);
});

it('resends only the approved historical contacts in order, preserves legacy evidence, and stops after one attempt each', async () => {
  const second = '+14165550102';
  const originalAttempt = new Date('2026-09-26T20:00:00Z');
  const originalAccepted = new Date('2026-09-26T20:00:01Z');
  const rows = [
    row(phone, { promoAttemptedAt: originalAttempt, promoAcceptedAt: originalAccepted }),
    row(second, { rowOrder: 20, promoAttemptedAt: originalAttempt, promoAcceptedAt: originalAccepted }),
    row('+14165550103', { rowOrder: 1 }),
  ];
  const scoped = { ...config, campaignResendPhones: [second, phone], preferredPhones: [phone, second] };
  await importContacts(scoped, rows, now);

  expect(await queueCampaign(scoped, now)).toBe(true);
  expect(await queueCampaign(scoped, now)).toBe(false);

  const first = (await claimSend(scoped, now))!;

  expect(first.phone).toBe(second);

  const sid = `SM${'b'.repeat(32)}`;
  await finishSend(scoped, first, { sid }, now);
  await recordStatus(scoped, first.id, { To: second, From: config.fromNumber, MessageSid: sid, MessageStatus: 'delivered' }, now);
  const next = new Date(now.getTime() + 30 * 60_000);
  await importContacts(scoped, rows, next);

  expect(await queueCampaign(scoped, next)).toBe(true);

  const last = (await claimSend(scoped, next))!;

  expect(last.phone).toBe(phone);

  await finishSend(scoped, last, { unknown: true }, next);
  const laterSlot = new Date(now.getTime() + 60 * 60_000);
  await importContacts(scoped, rows, laterSlot);

  expect(await queueCampaign(scoped, laterSlot)).toBe(false);
  expect(await claimSend(scoped, laterSlot)).toBeNull();
  expect(await db.select().from(schema.danielaSendSchema)).toHaveLength(2);

  const contacts = await db.select().from(schema.danielaContactSchema);

  expect(contacts.filter(c => scoped.campaignResendPhones.includes(c.phone))).toEqual(expect.arrayContaining([
    expect.objectContaining({ phone, promoAttemptedAt: originalAttempt, promoAcceptedAt: originalAccepted }),
    expect.objectContaining({ phone: second, promoAttemptedAt: originalAttempt, promoAcceptedAt: originalAccepted }),
  ]));
  expect(contacts.find(c => c.phone === '+14165550103')).toMatchObject({ promoAttemptedAt: null, promoAcceptedAt: null });
});

it.each([{ blocked: true }, { optedOut: true }, { campaignEligible: false }])('keeps historical resends subject to contact suppression: %j', async (restriction) => {
  const scoped = { ...config, campaignResendPhones: [phone] };
  await importContacts(scoped, [row(phone, { promoAttemptedAt: new Date(0), ...restriction })], now);

  expect(await queueCampaign(scoped, now)).toBe(false);
  expect(await db.select().from(schema.danielaSendSchema)).toHaveLength(0);
});

it('rechecks the explicit recipient scope before claiming a pending promotion', async () => {
  await importContacts(config, [row()], now);
  await queueCampaign(config, now);

  expect(await claimSend({ ...config, campaignResendPhones: ['+14165550102'] }, now)).toBeNull();
  expect((await db.select().from(schema.danielaSendSchema))[0]!.state).toBe('suppressed');
});

it('does not consume the one-time resend allowance in shadow mode', async () => {
  const scoped = { ...config, campaignResendPhones: [phone] };
  const rows = [row(phone, { promoAttemptedAt: new Date(0) })];
  await importContacts(scoped, rows, now);

  expect(await queueCampaign({ ...scoped, mode: 'shadow' }, now)).toBe(true);
  expect(await claimSend({ ...scoped, mode: 'shadow' }, now)).toBeNull();

  const next = new Date(now.getTime() + 30 * 60_000);
  await importContacts(scoped, rows, next);

  expect(await queueCampaign(scoped, next)).toBe(true);
  expect((await claimSend(scoped, next))?.phone).toBe(phone);
});

it('requires fresh Sheets state before campaigning and removes eligibility when a row disappears', async () => {
  await importContacts(config, [row()], now);

  expect(await queueCampaign(config, new Date(now.getTime() + 30 * 60_000))).toBe(false);

  await importContacts(config, [], now);

  expect(await queueCampaign(config, now)).toBe(false);
});

it('does not dispatch a stale booking link', async () => {
  await recordInbound(config, inbound(), now);

  expect(await claimSend(config, new Date(now.getTime() + 16 * 60_000))).toBeNull();
  expect((await db.select().from(schema.danielaSendSchema))[0]!.state).toBe('suppressed');
});

it('suppresses a claimed call booking when STOP arrives during availability lookup', async () => {
  await recordInbound(config, caller(), now);
  const claimed = (await claimSend(config, now))!;

  expect(claimed.id).toContain(`ds_di_${config.accountSid}_call_`);

  expect(await recordInbound(config, inbound('STOP'), new Date(now.getTime() + 1_000))).toBe('stop');
  expect(await finalizeCallBookingSend(config, claimed, 'Rendered openings', new Date(now.getTime() + 2_000))).toBeNull();

  const [stored] = await db.select().from(schema.danielaSendSchema);

  expect(stored).toMatchObject({ state: 'suppressed', errorCode: 'SUPPRESSED', body: 'Synthetic booking link' });
});

it('persists rendered call copy while preserving the sending claim', async () => {
  await recordInbound(config, caller(), now);
  const claimed = (await claimSend(config, now))!;

  const finalized = await finalizeCallBookingSend(config, claimed, 'Rendered openings', new Date(now.getTime() + 2_000));

  expect(finalized).toMatchObject({ id: claimed.id, state: 'sending', body: 'Rendered openings' });

  const [stored] = await db.select().from(schema.danielaSendSchema);

  expect(stored).toMatchObject({ id: claimed.id, state: 'sending', body: 'Rendered openings' });
});

it('keeps shadow work from consuming campaign attempts or making provider calls', async () => {
  const shadow = { ...config, mode: 'shadow' as const };
  await importContacts(shadow, [row()], now);
  await queueCampaign(shadow, now);

  expect(await claimSend(shadow, now)).toBeNull();

  const [contact] = await db.select().from(schema.danielaContactSchema);

  expect(contact!.promoAttemptedAt).toBeNull();
  expect((await db.select().from(schema.danielaSendSchema))[0]!.state).toBe('shadow');
});

it('refuses another salon even if its id is put in the configuration', async () => {
  await expect(importContacts({ ...config, salonId: 'other-private-test' }, [row()], now)).rejects.toThrow('DANIELA_SALON_NOT_AVAILABLE');
});

it('requires an import before any live inbound event', async () => {
  await db.delete(schema.danielaAutomationStateSchema);

  await expect(recordInbound(config, inbound(), now)).rejects.toThrow('DANIELA_MIGRATION_REQUIRED');
});

it('leases scheduled work and prevents a stale worker from releasing the current lease', async () => {
  expect(await acquireWorker(config, 'first', now)).toBe(true);
  expect(await acquireWorker(config, 'second', now)).toBe(false);
  expect(await acquireWorker(config, 'second', new Date(now.getTime() + 151000))).toBe(true);

  await releaseWorker(config, 'first');

  expect(await acquireWorker(config, 'third', new Date(now.getTime() + 152000))).toBe(false);
});

it('scrubs old message bodies while keeping opt-outs and provider event dedupe', async () => {
  await recordInbound(config, inbound('STOP'), now);
  await scrubOldBodies(config, new Date(now.getTime() + 91 * 86400_000));
  const [event] = await db.select().from(schema.danielaInboundSchema);
  const [contact] = await db.select().from(schema.danielaContactSchema);

  expect(event!.body).toBeNull();
  expect(contact).toMatchObject({ lastMessage: null, providerOptOut: true });
});

it('cascades private customer data when its salon is deleted', async () => {
  await recordInbound(config, inbound(), now);
  await db.delete(schema.salonSchema).where(eq(schema.salonSchema.id, config.salonId));

  expect(await db.select().from(schema.danielaSendSchema)).toHaveLength(0);
  expect(await db.select().from(schema.danielaInboundSchema)).toHaveLength(0);

  await db.insert(schema.salonSchema).values({ id: config.salonId, slug: 'isla-nail-studio', name: 'Synthetic Isla' });
});

it('does not enroll an inbound-only lead in the promotion when Sheets mirrors that contact', async () => {
  await recordInbound(config, inbound(), now);
  await importContacts(config, [row()], now);

  expect(await queueCampaign(config, now)).toBe(false);
});

it('continues through mirrored new callers once each without restarting historical contacts', async () => {
  const enrolled = { ...config, campaignIncludeNewContacts: true };
  const legacyPhone = '+14165550109';
  const legacyAttempt = new Date('2026-09-26T20:00:00Z');
  const legacyAccepted = new Date('2026-09-26T20:00:01Z');
  const legacyRow = row(legacyPhone, { promoAttemptedAt: legacyAttempt, promoAcceptedAt: legacyAccepted });
  await recordInbound(enrolled, caller(), now);
  await finishSend(enrolled, (await claimSend(enrolled, now))!, { sid: `SM${String(++seq).padStart(32, '0')}` }, now);

  expect(await queueCampaign(enrolled, now)).toBe(false);

  await importContacts(enrolled, [legacyRow, row(phone, { rowOrder: 3 })], now);

  expect(await queueCampaign(enrolled, now)).toBe(true);
  expect(await queueCampaign(enrolled, now)).toBe(false);

  const first = (await claimSend(enrolled, now))!;

  expect(first).toMatchObject({ phone, purpose: 'promo' });

  await finishSend(enrolled, first, { unknown: true }, now);
  const second = '+14165550102';
  const next = new Date(now.getTime() + 30 * 60_000);
  await recordInbound(enrolled, caller(second), next);
  await finishSend(enrolled, (await claimSend(enrolled, next))!, { sid: `SM${String(++seq).padStart(32, '0')}` }, next);
  await importContacts(enrolled, [legacyRow, row(phone, { rowOrder: 3 }), row(second, { rowOrder: 4 })], next);

  expect(await queueCampaign(enrolled, next)).toBe(true);
  expect((await claimSend(enrolled, next))?.phone).toBe(second);
  expect((await db.select().from(schema.danielaSendSchema)).filter(send => send.purpose === 'promo')).toHaveLength(2);

  const contacts = await db.select().from(schema.danielaContactSchema);

  expect(contacts.find(contact => contact.phone === legacyPhone)).toMatchObject({ promoAttemptedAt: legacyAttempt, promoAcceptedAt: legacyAccepted });
  expect(contacts.find(contact => contact.phone === phone)?.promoAttemptedAt).toEqual(now);
});

it.each([{ blocked: true }, { optedOut: true }, { campaignEligible: false }])('keeps newly enrolled contacts subject to primary-sheet eligibility and suppressions: %j', async (restriction) => {
  const enrolled = { ...config, campaignIncludeNewContacts: true };
  await recordInbound(enrolled, caller(), now);
  await importContacts(enrolled, [row(phone, restriction)], now);

  expect(await queueCampaign(enrolled, now)).toBe(false);
});

it('rechecks new-contact enrollment before admission and dispatch despite stale stored eligibility', async () => {
  const enrolled = { ...config, campaignIncludeNewContacts: true };
  await recordInbound(enrolled, caller(), now);
  await finishSend(enrolled, (await claimSend(enrolled, now))!, { sid: `SM${String(++seq).padStart(32, '0')}` }, now);
  await importContacts(enrolled, [row()], now);

  expect(await queueCampaign(config, now)).toBe(false);
  expect(await queueCampaign(enrolled, now)).toBe(true);
  expect(await claimSend(config, now)).toBeNull();
  expect((await db.select().from(schema.danielaSendSchema)).find(send => send.purpose === 'promo')?.state).toBe('suppressed');

  await importContacts(config, [row()], now);

  expect((await db.select().from(schema.danielaContactSchema))[0]?.campaignEligible).toBe(false);
});

it('does not let new-contact enrollment fall through an exhausted explicit resend scope', async () => {
  const enrolled = { ...config, campaignIncludeNewContacts: true, campaignResendPhones: ['+14165550102'] };
  await recordInbound(enrolled, caller(), now);
  await importContacts(enrolled, [row(), row('+14165550102', { promoAttemptedAt: new Date(0) })], now);
  await db.insert(schema.danielaSendSchema).values({ id: 'completed-resend', salonId: config.salonId, phone: '+14165550102', purpose: 'promo', body: 'Synthetic promotion', state: 'delivered', createdAt: now });

  expect(await queueCampaign(enrolled, now)).toBe(false);
});

it('claims a new call alert directly without waiting behind older pending events', async () => {
  const sms = inbound();
  await recordInbound(config, sms, now);
  const call = { kind: 'call' as const, providerSid: `CA${'a'.repeat(32)}`, from: phone, body: '' };
  await recordInbound(config, call, new Date(now.getTime() + 1000));

  expect((await claimAlert(config, now, { kind: call.kind, providerSid: call.providerSid }))?.providerSid).toBe(call.providerSid);
  expect(await claimAlert(config, now, { kind: 'call', providerSid: sms.providerSid })).toBeNull();
  expect((await claimAlert(config, now))?.providerSid).toBe(sms.providerSid);
});

it('fences immediate dispatch and the recovery worker from sending the same alert twice', async () => {
  const event = inbound();
  await recordInbound(config, event, now);
  const target = { kind: event.kind, providerSid: event.providerSid };
  const claimed = (await Promise.all([claimAlert(config, now, target), claimAlert(config, now)])).filter(event => !!event);

  expect(claimed).toHaveLength(1);

  await finishAlert(config, claimed[0]!.id, true);

  expect(await claimAlert(config, now, target)).toBeNull();
});
