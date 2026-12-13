import { ArrowRight, Check, Clock3, Crown, Heart, MessageCircle, ShieldCheck, Sparkles, UsersRound } from 'lucide-react';
import type { ReactNode } from 'react';

import { formatFoundingLifetimeClaimDate } from '../../libs/billing/foundingLifetime';
import { LusterEntryShell, LusterWordmark } from './LusterEntryShell';

const CORE_FEATURES = [
  'Online booking',
  'Website builder',
  'Service menu',
  'Client management',
  'Reviews & rebooking',
  'Premium layouts & customization',
];

/** Presentation only. The caller owns eligibility, claim persistence and navigation. */
export function FoundingSalonOffer({
  children,
  onClaim,
  pending = false,
  message,
  closed = false,
  onContinue,
  claimLabel = 'Claim my free lifetime plan',
  pendingLabel = 'Saving your claim…',
  claimNote,
}: {
  children?: ReactNode;
  onClaim: () => void;
  pending?: boolean;
  message?: string | null;
  closed?: boolean;
  onContinue?: () => void;
  claimLabel?: string;
  pendingLabel?: string;
  claimNote?: string;
}) {
  const claimDate = formatFoundingLifetimeClaimDate();
  if (closed) {
    return (
      <LusterEntryShell variant="offer">
        <main>
          <LusterWordmark />
          <header className="luster-entry-header luster-offer-header">
            <p className="luster-offer-eyebrow">Your site is saved</p>
            <h1>
              Your next chapter
              <br />
              <em>starts here.</em>
            </h1>
          </header>
          <section className="luster-entry-card luster-offer-card">
            <h2>The founding offer has ended</h2>
            <p>{`New claims closed after ${claimDate}. Your saved site is ready to open, and any lifetime access you already claimed stays active.`}</p>
          </section>
          <footer className="luster-offer-claim">
            <button className="luster-entry-button luster-entry-button--primary" type="button" disabled={!onContinue} onClick={onContinue}>
              Go to my dashboard
              <ArrowRight aria-hidden="true" />
            </button>
          </footer>
          {children}
        </main>
      </LusterEntryShell>
    );
  }
  return (
    <LusterEntryShell variant="offer">
      <main>
        <LusterWordmark />
        <header className="luster-entry-header luster-offer-header">
          <p className="luster-offer-eyebrow">
            <Sparkles aria-hidden="true" />
            Your site is ready
          </p>
          <h1>
            Lock in Luster
            <br />
            <em>free for life</em>
          </h1>
          <p>{`Claim by ${claimDate} and keep the core Luster app free for life. Perfect for nail techs and salons ready to grow.`}</p>
        </header>
        <section className="luster-entry-card luster-offer-card" aria-labelledby="founding-offer-title">
          <div className="luster-offer-card-top">
            <h2 id="founding-offer-title">
              <Crown aria-hidden="true" />
              Founding salon offer
            </h2>
            <span className="luster-offer-deadline">
              <Clock3 aria-hidden="true" />
              {`Ends ${formatFoundingLifetimeClaimDate('en-CA', 'short')}`}
            </span>
          </div>
          <p className="luster-offer-comparison">
            <span>Possible future price: </span>
            <s>$49.99/month</s>
          </p>
          <p className="luster-entry-price">
            <span>$0</span>
            <span>
              /month
              <em>for life</em>
            </span>
          </p>
          <p className="luster-offer-description">Claim during our founding period and never pay a monthly software fee for the core app.</p>
          <ul className="luster-offer-features">
            {CORE_FEATURES.map(feature => (
              <li key={feature}>
                <Check aria-hidden="true" />
                <span>{feature}</span>
              </li>
            ))}
          </ul>
          <ul className="luster-offer-included">
            <li>
              <Check aria-hidden="true" />
              <strong>100 free texts included</strong>
            </li>
            <li>
              <Check aria-hidden="true" />
              <strong>Unlimited emails</strong>
            </li>
          </ul>
          <p className="luster-offer-description">Texts are a one-time allowance per verified business. Add more whenever you need them.</p>
        </section>
        <aside className="luster-entry-card luster-offer-usage" aria-labelledby="usage-heading">
          <span className="luster-offer-usage-icon"><MessageCircle aria-hidden="true" /></span>
          <div>
            <h2 id="usage-heading">Usage-based features are separate</h2>
            <p>Additional texts are available as optional one-time purchases. Purchased texts never expire. No subscription required.</p>
          </div>
        </aside>
        <ul className="luster-offer-reassurance" aria-label="Offer details">
          <li>
            <ShieldCheck aria-hidden="true" />
            <span>
              No monthly
              <br />
              software fee
            </span>
          </li>
          <li>
            <Heart aria-hidden="true" />
            <span>
              No charge
              <br />
              today
            </span>
          </li>
          <li>
            <UsersRound aria-hidden="true" />
            <span>
              Built for nail techs
              <br />
              &amp; salons
            </span>
          </li>
        </ul>
        <footer className="luster-offer-claim">
          {message && <p id="founding-offer-message" role="status" className="luster-entry-error">{message}</p>}
          <button className="luster-entry-button luster-entry-button--primary" type="button" disabled={pending} aria-describedby={message ? 'founding-offer-message' : undefined} onClick={onClaim}>
            <span>{pending ? pendingLabel : claimLabel}</span>
            <ArrowRight aria-hidden="true" />
          </button>
          <p>{`Claim through ${claimDate} (Toronto time).`}</p>
          {claimNote && <p>{claimNote}</p>}
        </footer>
        {children}
      </main>
    </LusterEntryShell>
  );
}
