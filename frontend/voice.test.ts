import { describe, expect, it } from 'vitest';
import { cohortHeadlines, cohortVoice, voice } from './voice.ts';
import { explainActivity, activityDefaults, withCoverageWarning } from '../supabase/functions/_shared/activity.ts';
import { feedVoice, recentVoice } from './home.tsx';
import type { FeedEvent } from './api.ts';

const cases: [string, string, string][] = [
  ['Buy volume is 2.8x observed sell volume.', 'Buying as fuck.', 'Buy volume was 2.8x observed sell volume.'],
  ['Sell volume is 2.0x observed buy volume.', 'Dumping as fuck.', 'Sell volume was 2.0x observed buy volume.'],
  ['Buy volume totaled $1,234.5 across 12 observed swaps.', 'The buy button got some love.', 'Buy volume totaled $1,234.5 across 12 observed swaps.'],
  ['Sell volume totaled $99 across 4 observed swaps.', 'The sell button got a workout.', 'Sell volume totaled $99 across 4 observed swaps.'],
  ['Only buy volume was observed among measurable swaps.', 'Buy button only.', 'Only buy volume was observed among measurable swaps.'],
  ['Only sell volume was observed among measurable swaps.', 'Sell button only.', 'Only sell volume was observed among measurable swaps.'],
  ['Observed buying is spread across 40 wallets.', 'The apes showed up.', 'Observed buying was spread across 40 wallets.'],
  ['Observed selling is spread across 726 wallets.', "It's a yard sale.", 'Observed selling was spread across 726 wallets.'],
  ['Observed trades show no clear concentration or buy/sell imbalance.', "Nobody's running the show.", 'Observed trades show no clear concentration or buy/sell imbalance.'],
  ['One wallet accounts for 61% of observed buy volume.', 'One wallet. Main character energy.', 'One wallet accounted for 61% of observed buy volume.'],
  ['One wallet accounts for 55% of observed sell volume.', 'One wallet went full dump mode.', 'One wallet accounted for 55% of observed sell volume.'],
  ['Three wallets account for 70% of observed buy volume.', 'Three wallets stole the show.', 'Three wallets accounted for 70% of observed buy volume.'],
  ['Three wallets account for 66% of observed sell volume.', 'Three wallets. A lot of selling.', 'Three wallets accounted for 66% of observed sell volume.'],
  ['No measurable swap volume was observed in this window.', 'Crickets.', 'No measurable swap volume was observed in this window.'],
  ['Too few measurable swaps were observed to describe a trading pattern.', 'Not enough tea yet.', 'Too few measurable swaps were observed to describe a trading pattern.'],
  ['Trade data is unavailable for this window.', 'Data went AFK.', 'Trade data is unavailable for this window.'],
];

describe('brand voice mapping', () => {
  it.each(cases)('%s', (text, headline, detail) => {
    expect(voice(text)).toEqual({ headline, detail, partial: false });
    expect(voice(withCoverageWarning(text, 'partial'))).toEqual({ headline, detail, partial: true });
  });

  it('never implies activity on a price-directed side with zero swaps', () => {
    expect(voice('No buy volume was observed among measurable swaps.')).toMatchObject({ headline: 'Sell button only.' });
    expect(voice('No sell volume was observed among measurable swaps.')).toMatchObject({ headline: 'Buy button only.' });
    const side = (trades: number, volumeUsd: number) => ({ trades, volumeUsd, uniqueWallets: trades, unattributedUsd: 0,
      concentration: [{ size: 1, wallets: 1, share: 0.2 }, { size: 3, wallets: 3, share: 0.4 }, { size: 5, wallets: 5, share: 0.6 }] });
    const activity = { buy: side(0, 0), sell: side(6, 600), imbalance: { buyToSell: 0, sellToBuy: null } };
    const found = explainActivity(activity as never, activityDefaults, 'complete_indexed', 'buy');
    expect(found.kind).toBe('side_activity');
    expect(voice(found.text).headline).not.toMatch(/buy button got|apes/i);
  });

  it('keeps unknown historical text as neutral copy', () => {
    expect(voice('Some earlier engine sentence.')).toEqual({ headline: 'Some earlier engine sentence.', detail: '', partial: false });
    const event = { analysis: null } as unknown as FeedEvent;
    expect(feedVoice(event)).toMatchObject({ headline: 'Data went AFK.', detail: 'Wallet activity unavailable for this event.' });
    expect(recentVoice(null)).toEqual({ headline: 'Scan recorded.', detail: 'Insight details unavailable for this earlier scan.', partial: false });
  });

  it('maps every cohort and side with its exact evidence line', () => {
    expect(cohortVoice('Early Buyers', 'sell', '72%')).toEqual({ headline: 'The OGs are dumping.',
      detail: 'Early Buyers accounted for 72% of observed sell volume.', partial: false });
    expect(Object.values(cohortHeadlines).flatMap(({ buy, sell }) => [buy, sell])).toEqual([
      'The OGs are back for seconds.', 'The OGs are dumping.', 'Whales are feasting.', 'Whales hit the sell button.',
      'New wallets, who dis?', 'Fresh wallets. Fresh dumps.']);
  });
});
