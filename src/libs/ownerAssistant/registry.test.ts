/**
 * The registry is the ONLY way the model can point an owner anywhere, so a
 * stale target is not a cosmetic bug — it is the assistant confidently sending
 * someone to a screen that does not open.
 *
 * Every id the registry emits is pinned here against the admin shell's own
 * allowlists, duplicated as constants (the shell files are client components
 * full of JSX and cannot be imported into a node-environment test). A drift in
 * either direction fails: the duplicated constant is also asserted to still
 * match the source file's text, so this test cannot rot into a tautology.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { BOOKING_PAGE_EDITORS, BOOKING_PAGE_GROUPS, getBookingPageEditor, isBookingPagePanel } from '@/components/admin/bookingPageEditorSections';

import {
  buildRegistryHref,
  getRegistryEntry,
  isRegistryKey,
  OWNER_ASSISTANT_REGISTRY,
  searchRegistry,
} from './registry';

/** Source: `URL_APP_IDS` in src/app/[locale]/admin/page.tsx. */
const URL_APP_IDS = [
  'hours',
  'booking-rules',
  'plan-usage',
  'help',
  'bookings',
  'schedule',
  'settings',
  'analytics',
  'clients',
  'staff',
  'services',
  'marketing',
  'reviews',
  'rewards',
  'rewards-reviews',
  'staff-ops',
  'team',
  'payments',
  'integrations',
  'portfolio',
  'no-show-records',
] as const;

/** Source: `SETTINGS_VIEW_IDS` in src/components/admin/SettingsModal.tsx. */
const SETTINGS_VIEW_IDS = [
  'index',
  'business',
  'business-profile',
  'booking-availability',
  'messages',
  'advanced',
  'account',
  'plan-billing',
  'location',
  'branding',
  'booking-experience',
  'legacy-themes',
  'booking',
  'booking-policy',
  'cancellation-policy',
  'booking-flow',
  'smart-fit',
  'payments',
  'currency',
  'notifications',
  'communications',
  'review-requests',
  'features',
  'visibility',
] as const;

/** Source: the `panel` allowlist in src/app/[locale]/admin/booking-page/page.tsx. */
const BOOKING_PAGE_PANEL_IDS = [
  'business',
  'layouts',
  'appearance',
  'information',
  'text',
  'gallery',
  'policies',
  'experience',
  'flow',
  'publish',
] as const;

function sourceText(relative: string): string {
  return readFileSync(path.join(process.cwd(), relative), 'utf8');
}

describe('the duplicated allowlists still match their source files', () => {
  it('pins URL_APP_IDS to the admin page', () => {
    const source = sourceText('src/app/[locale]/admin/page.tsx');
    const declared = /const URL_APP_IDS = \[([\s\S]*?)\] as const;/.exec(source)?.[1] ?? '';
    const ids = [...declared.matchAll(/'([a-z-]+)'/g)].map(match => match[1]);

    expect(ids).toEqual([...URL_APP_IDS]);
  });

  it('pins SETTINGS_VIEW_IDS to the settings modal', () => {
    const source = sourceText('src/components/admin/SettingsModal.tsx');
    const declared = /const SETTINGS_VIEW_IDS: readonly SettingsView\[\] = \[([\s\S]*?)\];/.exec(source)?.[1] ?? '';
    const ids = [...declared.matchAll(/'([a-z-]+)'/g)].map(match => match[1]);

    expect(ids).toEqual([...SETTINGS_VIEW_IDS]);
  });

  it('pins the booking-page panel allowlist to the booking-page route', () => {
    const source = sourceText('src/app/[locale]/admin/booking-page/page.tsx');

    expect(Object.keys(BOOKING_PAGE_EDITORS).sort()).toEqual([...BOOKING_PAGE_PANEL_IDS].sort());
    expect(BOOKING_PAGE_GROUPS.flatMap(group => group.panels).sort()).toEqual([...BOOKING_PAGE_PANEL_IDS].sort());

    for (const panel of BOOKING_PAGE_PANEL_IDS) {
      expect(isBookingPagePanel(panel), panel).toBe(true);
    }

    expect(isBookingPagePanel('constructor')).toBe(false);
    expect(isBookingPagePanel('retired-panel')).toBe(false);
    expect(source).toContain('from \'@/components/admin/bookingPageEditorSections\'');
    expect(source).toContain('isBookingPagePanel(requestedPanel)');
  });
});

describe('every registry target resolves against the shell allowlists', () => {
  it('has unique keys', () => {
    const keys = OWNER_ASSISTANT_REGISTRY.map(entry => entry.key);

    expect(new Set(keys).size).toBe(keys.length);
  });

  it.each(OWNER_ASSISTANT_REGISTRY.map(entry => [entry.key, entry] as const))(
    '%s uses only addressable ids',
    (_key, entry) => {
      if (entry.target.type === 'admin') {
        if (entry.target.app !== undefined) {
          expect(URL_APP_IDS as readonly string[]).toContain(entry.target.app);
        }
        if (entry.target.view !== undefined) {
          // Settings tracks `view=` live; Team reads it once at open and only
          // for `permissions`, which is not a Settings view id.
          const allowed = entry.target.app === 'settings'
            ? (SETTINGS_VIEW_IDS as readonly string[])
            : entry.target.app === 'booking-rules'
              ? ['rules', 'policies', 'cancellation-policy']
              : entry.target.app === 'hours'
                ? ['working-hours', 'time-off', 'requests']
                : entry.target.app === 'schedule'
                  ? ['block-time']
                  : entry.target.app === 'marketing'
                    ? ['reviews', 'messages', 'smart-fit']
                    : entry.target.app === 'plan-usage' ? ['billing', 'usage', 'plans'] : ['permissions'];

          expect(allowed).toContain(entry.target.view);
        }
      }

      if (entry.target.type === 'bookingPage') {
        expect(BOOKING_PAGE_PANEL_IDS as readonly string[]).toContain(entry.target.panel);
      }

      if (entry.target.type === 'path') {
        expect(entry.target.path.startsWith('/admin/')).toBe(true);
      }
    },
  );

  it.each(OWNER_ASSISTANT_REGISTRY.map(entry => [entry.key, entry] as const))(
    '%s builds a well-formed href',
    (key, entry) => {
      const href = buildRegistryHref(entry, { locale: 'en', salonSlug: 'isla-nail-studio' });

      expect(href).not.toBeNull();

      const url = new URL(href as string, 'https://app.test');

      expect(url.pathname.startsWith('/en/admin')).toBe(true);
      expect(url.searchParams.get('salon')).toBe('isla-nail-studio');
      expect(isRegistryKey(key)).toBe(true);
    },
  );

  it('encodes the salon slug rather than interpolating it', () => {
    const href = buildRegistryHref('services', { locale: 'en', salonSlug: 'a b&c' });

    expect(href).toBe('/en/admin?salon=a+b%26c&app=services');
  });

  it('honours the fr locale and falls back to en for anything else', () => {
    expect(buildRegistryHref('services', { locale: 'fr', salonSlug: 'isla' })).toContain('/fr/admin');
    expect(buildRegistryHref('services', { locale: 'de', salonSlug: 'isla' })).toContain('/en/admin');
  });

  it('returns null for a key that is not in the registry', () => {
    expect(buildRegistryHref('not_a_key', { locale: 'en', salonSlug: 'isla' })).toBeNull();
    expect(getRegistryEntry('not_a_key')).toBeNull();
    expect(isRegistryKey('not_a_key')).toBe(false);
  });

  it('carries path query parameters through', () => {
    expect(buildRegistryHref('policies_photos', { locale: 'en', salonSlug: 'isla' }))
      .toBe('/en/admin/policies?salon=isla&section=photos');
  });
});

describe('searchRegistry answers the questions this slice must handle', () => {
  it.each([
    ['logo', 'page_gallery'],
    ['upload my logo', 'page_gallery'],
    ['hours', 'business_hours'],
    ['minimum notice', 'booking_rules'],
    ['cancellation deposit', 'cancellation_protection'],
    ['address privacy', 'page_information'],
    ['hide address', 'page_information'],
    ['publish', 'page_publish'],
    ['photo policy', 'policies_photos'],
    ['policies display', 'page_policies'],
    ['google reviews', 'settings_review_requests'],
    ['recorded feedback', 'rewards_reviews'],
    ['blocked time', 'calendar_block_time'],
    ['where do I block 2 to 4 PM tomorrow', 'calendar_block_time'],
    ['block time 2 to 4 PM tomorrow', 'calendar_block_time'],
    ['block time 10 to 11 Friday', 'calendar_block_time'],
    ['take a day off', 'team_time_off'],
    ['working days', 'working_hours'],
    ['schedules', 'working_hours'],
  ])('%s → %s', (query, expectedKey) => {
    expect(searchRegistry(query)[0]?.key).toBe(expectedKey);
  });

  it('returns at most the requested number of matches', () => {
    expect(searchRegistry('booking', 5).length).toBeLessThanOrEqual(5);
    expect(searchRegistry('booking', 2).length).toBeLessThanOrEqual(2);
  });

  it('returns nothing for an empty or punctuation-only query', () => {
    expect(searchRegistry('')).toEqual([]);
    expect(searchRegistry('   ')).toEqual([]);
    expect(searchRegistry('!!!')).toEqual([]);
  });

  it('returns nothing rather than a bad guess for an unrelated query', () => {
    expect(searchRegistry('zzzzqqq')).toEqual([]);
  });

  it('is deterministic for the same query', () => {
    expect(searchRegistry('hours').map(entry => entry.key))
      .toEqual(searchRegistry('hours').map(entry => entry.key));
  });
});

describe('owner IA stable destination keys', () => {
  it.each([
    ['page_gallery', 'gallery'],
    ['page_text', 'text'],
    ['page_layouts', 'layouts'],
    ['page_appearance', 'appearance'],
    ['page_information', 'information'],
  ] as const)('matches the custom editor label for %s without changing its route', (key, panel) => {
    const custom = getRegistryEntry(key, 'isla-nail-studio');
    const ordinary = getRegistryEntry(key, 'another-salon');
    const editor = getBookingPageEditor(panel, true);

    expect(custom?.label).toBe(editor.title);
    expect(custom?.description).toBe(editor.description);
    expect(custom?.target).toEqual(ordinary?.target);
    expect(buildRegistryHref(custom!, { locale: 'en', salonSlug: 'isla-nail-studio' }))
      .toBe(`/en/admin/booking-page?salon=isla-nail-studio&panel=${panel}`);
    expect(getRegistryEntry(key)?.label).toBe(ordinary?.label);
  });

  it('returns custom labels to the model and preserves ordinary search results', () => {
    expect(searchRegistry('upload my logo', 5, 'isla-nail-studio')[0])
      .toMatchObject({ key: 'page_gallery', label: 'Profile & Portfolio' });
    expect(searchRegistry('upload my logo', 5, 'another-salon')[0])
      .toMatchObject({ key: 'page_gallery', label: 'Photos & Gallery' });
    expect(getRegistryEntry('page_gallery', 'isla-nail-studio-other')?.label).toBe('Photos & Gallery');
  });

  it.each([
    ['business_hours', 'hours', null],
    ['working_hours', 'hours', 'working-hours'],
    ['calendar_block_time', 'schedule', 'block-time'],
    ['booking_rules', 'booking-rules', 'rules'],
    ['settings_booking_policy', 'booking-rules', 'policies'],
    ['cancellation_protection', 'booking-rules', 'cancellation-policy'],
    ['settings_review_requests', 'marketing', 'reviews'],
    ['settings_smart_fit', 'marketing', 'smart-fit'],
    ['settings_communications', 'marketing', 'messages'],
  ])('resolves %s to its canonical screen without changing the key', (key, app, view) => {
    const href = buildRegistryHref(key!, { locale: 'fr', salonSlug: 'studio & nails' });
    const url = new URL(href!, 'https://luster.test');

    expect(url.pathname).toBe('/fr/admin');
    expect(url.searchParams.get('salon')).toBe('studio & nails');
    expect(url.searchParams.get('app')).toBe(app);
    expect(url.searchParams.get('view')).toBe(view);
  });
});
