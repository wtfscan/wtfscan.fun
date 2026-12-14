/**
 * Deterministic brand-voice presentation for the structured insight engine.
 * Headlines never replace evidence: each one keeps its exact supporting line.
 */
export type Side = 'buy' | 'sell';
export type Voice = { headline: string; detail: string; partial: boolean; sampled?: boolean };

export const cohortHeadlines = {
  'Early Buyers': { buy: 'The OGs are back for seconds.', sell: 'The OGs are dumping.' },
  'Sampled Whale wallets': { buy: 'Whales are feasting.', sell: 'Whales hit the sell button.' },
  'Fresh Wallets': { buy: 'New wallets, who dis?', sell: 'Fresh wallets. Fresh dumps.' },
} as const;
export type DominantCohort = keyof typeof cohortHeadlines;

export const progressCopy = {
  initial: 'Digging through the wallets…',
  classifying: "Finding out who's behind the trades…",
  complete: 'Scan complete',
} as const;

const partialSuffix = / Trade coverage is partial\.$/;
const sampledSuffix = / Observed swaps are a sample of this window\.$/;

/**
 * Materially sampled long windows: flagged as sampled (cohort and full-window claims stay gated upstream). The scope is
 * shown on the affected metric rather than as a headline prefix; the detail stays a statement about observed swaps.
 */
export function scopeToSample(said: Voice): Voice {
  return said.sampled ? said : { ...said, partial: true, sampled: true, detail: said.detail || said.headline };
}
const usd = String.raw`\$[\d,]+(?:\.\d+)?`;

/** Maps the engine's exact sentences to the approved voice. Unknown text stays as accurate, neutral copy. */
export function voice(text: string): Voice {
  if (sampledSuffix.test(text)) return scopeToSample(voice(text.replace(sampledSuffix, '')));
  const partial = partialSuffix.test(text);
  const fact = text.replace(partialSuffix, '');
  let match: RegExpExecArray | null;
  const say = (headline: string, detail = fact) => ({ headline, detail, partial });

  if ((match = /^(One wallet|Three wallets) accounts? for (\d+%) of observed (buy|sell) volume\.$/.exec(fact))) {
    const [, who, value, side] = match;
    const headline = who === 'One wallet'
      ? side === 'buy' ? 'One wallet. Main character energy.' : 'One wallet went full dump mode.'
      : side === 'buy' ? 'Three wallets stole the show.' : 'Three wallets. A lot of selling.';
    return say(headline, `${who} accounted for ${value} of observed ${side} volume.`);
  }
  if ((match = /^(Buy|Sell) volume is (\d+(?:\.\d+)?)x observed (buy|sell) volume\.$/.exec(fact))) {
    const [, side, multiple, other] = match;
    return say(side === 'Buy' ? 'Buying as fuck.' : 'Dumping as fuck.', `${side} volume was ${multiple}x observed ${other} volume.`);
  }
  if ((match = /^Only (buy|sell) volume was observed among measurable swaps\.$/.exec(fact))) {
    return say(match[1] === 'buy' ? 'Buy button only.' : 'Sell button only.');
  }
  if ((match = /^Observed (buying|selling) is spread across (\d+) wallets\.$/.exec(fact))) {
    return say(match[1] === 'buying' ? 'The apes showed up.' : "It's a yard sale.",
      `Observed ${match[1]} was spread across ${match[2]} wallets.`);
  }
  if ((match = new RegExp(`^(Buy|Sell) volume totaled ${usd} across \\d+ observed swaps\\.$`).exec(fact))) {
    return say(match[1] === 'Buy' ? 'The buy button got some love.' : 'The sell button got a workout.');
  }
  // A price-directed fallback with zero activity on that side: the measurable volume was all on the other side.
  if ((match = /^No (buy|sell) volume was observed among measurable swaps\.$/.exec(fact))) {
    return say(match[1] === 'buy' ? 'Sell button only.' : 'Buy button only.');
  }
  if (fact === 'Observed trades show no clear concentration or buy/sell imbalance.') return say("Nobody's running the show.");
  if (fact === 'No measurable swap volume was observed in this window.') return say('Crickets.');
  if (fact === 'Too few measurable swaps were observed to describe a trading pattern.') return say('Not enough tea yet.');
  if (fact === 'Trade data is unavailable for this window.') return say('Data went AFK.');
  return { headline: fact, detail: '', partial };
}

/**
 * Volume Makers headline from measured gross share only (callers gate on coverage). Never a claim about intent,
 * manipulation or demand.
 */
export function volumeMakerVoice(grossShare: number, marketNetShare: number, makerNetShare: number): Voice {
  const headline = grossShare >= 0.5 ? 'Volume makers stole the show.'
    : marketNetShare <= 0.10 ? 'Lots of volume. Not much conviction.'
      : makerNetShare <= 0.03 ? 'Buy. Sell. Repeat.' : 'Big volume. Small net flow.';
  return { headline, detail: `Volume Makers accounted for ${Math.floor(grossShare * 100)}% of observed trading volume.`, partial: false };
}

export function cohortVoice(cohort: DominantCohort, side: Side, share: string): Voice {
  return {
    headline: cohortHeadlines[cohort][side],
    detail: `${cohort} accounted for ${share} of observed ${side} volume.`,
    partial: false,
  };
}
