import { COMMERCIAL_POLICY } from '@/libs/commercialPolicy';

/** Public terms for the core-software offer. Usage purchases are independent. */
export const FOUNDING_LIFETIME_OFFER_KEY = 'founding_lifetime_2026' as const;
export const FOUNDING_LIFETIME_TERMS_VERSION = 1 as const;

// The cutoff is exclusive: midnight entering February 1 in Toronto includes
// the whole advertised January 31 date, regardless of the server timezone.
export const FOUNDING_LIFETIME_CLAIM_DEADLINE = '2027-02-01T05:00:00.000Z';

export const FOUNDING_LIFETIME_TERMS = {
  coreSoftwareMonthlyPriceCents: 0,
  coreSoftwareAccess: 'lifetime',
  emails: 'unlimited',
  starterTextCredits: COMMERCIAL_POLICY.starterCredits,
  starterTextCreditsFrequency: 'once_per_verified_business',
  additionalTexts: 'paid_separately',
  aiReceptionist: 'paid_separately',
  phoneUsage: 'paid_separately',
  otherUsageServices: 'paid_separately',
  claimDeadline: FOUNDING_LIFETIME_CLAIM_DEADLINE,
  deadlineTimeZone: 'America/Toronto',
} as const;

/** Format the last eligible calendar day from the enforced cutoff. */
export function formatFoundingLifetimeClaimDate(locale = 'en-CA', month: 'long' | 'short' = 'long'): string {
  return new Intl.DateTimeFormat(locale, {
    timeZone: FOUNDING_LIFETIME_TERMS.deadlineTimeZone,
    month,
    day: 'numeric',
    year: 'numeric',
  }).format(new Date(Date.parse(FOUNDING_LIFETIME_CLAIM_DEADLINE) - 1));
}

export type FoundingLifetimeAccess = {
  status: 'active';
  offerKey: typeof FOUNDING_LIFETIME_OFFER_KEY;
  claimedAt: string;
  expiresAt: null;
  monthlySoftwarePriceCents: 0;
  usageBilledSeparately: true;
};

export function isFoundingLifetimeOfferOpen(now: Date = new Date()): boolean {
  return Number.isFinite(now.getTime())
    && now.getTime() < Date.parse(FOUNDING_LIFETIME_CLAIM_DEADLINE);
}
