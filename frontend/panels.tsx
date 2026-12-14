import { useState } from 'react';
import type { Job } from './api.ts';
import { direction, earlyBuyersUnavailable, exact, groupFlows, measured, money, share, signed, short, solscan, utc, whaleAfterCutoff } from './display.ts';
import { groupSeries, type ViewGroup } from './plot-data.ts';
import { CohortIcon, type GroupStatusOf, type TimelineGroup } from './cohort.tsx';
import { Options, Skeleton, StatusMark } from './ui.tsx';
import { mintAddress } from '../supabase/functions/_shared/mint.ts';

const walletOptions = [['net', 'Net'], ['buy', 'Buyers'], ['sell', 'Sellers']] as const;
const groups = [
  ['organic', 'organic', 'Organic'], ['volumeMakers', 'volume_makers', 'Volume Makers'], ['whales', 'whales', 'Whales'],
  ['earlyBuyers', 'early_buyers', 'Early Buyers'], ['fresh', 'fresh', 'Fresh'], ['others', 'others', 'Others'],
] as const;

const close = (a: number, b: number) => Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(a), Math.abs(b));

export function availableGroups(job?: Job): ViewGroup[] {
  const flows = groupFlows(job);
  const timeline = job?.timeline;
  if (!timeline?.all.length) return [];
  return groups.filter(([key, id]) => {
    const flow = flows[key];
    const series = groupSeries(timeline, id);
    if (!flow || series?.length !== timeline.all.length) return false;
    // A series is drawn only when its buckets reconcile exactly with its flow (for example, the Others residual when a
    // group's volume is held back).
    const sum = series.reduce((total, [buy, sell]) => [total[0] + buy, total[1] + sell], [0, 0]);
    return close(sum[0], flow.buyUsd) && close(sum[1], flow.sellUsd);
  }).map(([, id]) => id);
}

export function CapitalFlow({ job, loading, group, selectable, select, unavailable, status }: {
  job?: Job; loading: boolean; group: TimelineGroup; selectable: readonly ViewGroup[]; select: (group: TimelineGroup) => void;
  status: GroupStatusOf;
  /** Shown instead of group rows when this snapshot never classified wallets. */
  unavailable?: string;
}) {
  const flows = unavailable ? groupFlows(undefined) : groupFlows(job);
  const rows = groups.flatMap(([key, id, name]) => {
    const flow = flows[key];
    return flow ? [{ key, id, name, ...flow, net: flow.buyUsd - flow.sellUsd }] : [];
  }).sort((a, b) => b.net - a.net);
  // Groups without a usable flow keep a row with their lifecycle state, after the measured rows, in canonical order.
  const waiting = unavailable || !job ? [] : groups.filter(([key]) => !flows[key]);
  const max = Math.max(1e-9, ...rows.map(({ net }) => Math.abs(net)));
  // Gross observed share: net flow alone does not describe Volume Makers.
  const makerShare = flows.volumeMakers ? job?.enrichment?.volumeMakers?.grossShare ?? null : null;

  const scanning = waiting.some(([, id]) => status(id).state === 'pending');
  return <section className="panel flow-panel" aria-labelledby="flow-title" aria-busy={loading || scanning}>
    <div className="panel-header">
      <h2 id="flow-title">Wallet flow</h2><span className="small muted">Net · USD</span>
    </div>
    <div className="flow-content">
      {loading ? groups.filter(([key]) => key !== 'fresh').map(([key]) => <div className="flow-row flow-skeleton" key={key} aria-hidden="true">
        <Skeleton className="skeleton-group" /><Skeleton />
        <Skeleton className="skeleton-flow-bar" />
      </div>) : rows.map(({ key, id, name, buyUsd, sellUsd, net }) => {
        const value = 50 * Math.abs(net) / max;
        const descriptionId = 'gross-' + id;
        const contents = <>
          <span className="flow-row-label">
            <CohortIcon group={id} />
            <span>{name}</span>
          </span>
          <span className={'flow-net num ' + direction(net)} title={exact(net)}>{signed(net)}</span>
          <span className="flow-track" aria-hidden="true">
            {!!net && <i className={direction(net)} style={{ width: value + '%', left: (net < 0 ? 50 - value : 50) + '%' }} />}
          </span>
        </>;
        return <div className="flow-row" key={key} data-cohort={id}>
          {selectable.includes(id)
            ? <button className="flow-group" type="button" aria-pressed={group === id} aria-describedby={descriptionId}
                onClick={() => select(id)}>{contents}</button>
            : <div className="flow-group" role="group" aria-label={name} aria-describedby={descriptionId} tabIndex={0}>
                {contents}</div>}
          <span className="flow-gross" id={descriptionId}><span>Buy {exact(buyUsd)}</span><span>Sell {exact(sellUsd)}</span>
            {id === 'volume_makers' && makerShare != null && <span>{share(makerShare)} of observed volume</span>}</span>
        </div>;
      })}
      {!loading && waiting.map(([key, id, name]) => {
        const { state, note } = status(id);
        return <div className="flow-row flow-row-waiting" key={key} data-cohort={id} data-state={state}>
          <div className="flow-group" role="group" aria-label={name + ' · ' + note} tabIndex={0}>
            <span className="flow-row-label"><CohortIcon group={id} /><span>{name}</span></span>
            <span className="flow-net num"><StatusMark state={state} note={note} label /></span>
            <span className="flow-track" aria-hidden="true">{state === 'pending' && <Skeleton className="skeleton-flow-bar" />}</span>
          </div>
        </div>;
      })}
      {!loading && !rows.length && !waiting.length && <p className="panel-message">
        {unavailable ?? (measured(job) ? 'Wallet group totals unavailable for this snapshot.' : 'Wallet group flow unavailable.')}
      </p>}
    </div>
  </section>;
}

function freshEvidence(job?: Job) {
  const fresh = job?.enrichment?.freshWallets;
  const label = 'Fresh Wallets · Indexed age ≤ 7 days';
  switch (fresh?.status) {
    case 'identified': return `${fresh.count} ${label} · Earliest Helius-indexed activity, corroborated by direct history. Not proof of wallet creation.`;
    case 'zero': return label + ' · None among the checked wallets in this window.';
    case 'incomplete': return label + ' · Age evidence incomplete for this snapshot.';
    default: return 'Fresh Wallets · Age evidence unavailable for this snapshot.';
  }
}

function makerEvidence(job?: Job) {
  const enrichment = job?.enrichment;
  if (!enrichment) return null;
  if ((enrichment.walletModel ?? 0) < 2) return <li>Volume Makers · Not evaluated: saved before this methodology. Organic shows the
    Frequent Traders group of that time, without Volume Maker screening.</li>;
  const makers = enrichment.volumeMakers;
  const withheld = enrichment.experienced?.withheld;
  return <>
    {makers && <li>Volume Makers · {makers.status === 'insufficient' ? 'Coverage insufficient to evaluate; none assumed'
      : makers.status === 'none_identified' ? `None identified among ${makers.evaluated} evaluated wallets`
        : `${makers.count} primary · ${share(makers.grossShare)} of observed volume`}.
      {makers.labeled.count > makers.count && <> {makers.labeled.count} wallets show the pattern in all, including higher-ranked
        groups ({share(makers.labeled.grossShare)} of observed volume, overlapping other groups; not additive).</>}</li>}
    {!!withheld && (withheld.volumeMakers + withheld.uncertain > 0) && <li>Organic · {withheld.volumeMakers + withheld.uncertain} qualifying
      wallets withheld for volume-making or uncertain turnover evidence.</li>}
  </>;
}

export function GroupEvidence({ job }: { job?: Job }) {
  const flows = groupFlows(job);
  const whale = job?.enrichment?.whales;
  const sampled = whale?.status === 'partial' ? whale : null;
  const early = job?.enrichment?.earlyBuyers;
  const cachedOnly = job?.enrichment?.cacheOnly;
  return <ul>
            {!!job?.enrichment && <li>Classified volume · {flows.classified && (flows.classified.buyShare != null || flows.classified.sellShare != null)
              ? share(flows.classified.buyShare) + ' of buys / ' + share(flows.classified.sellShare) + ' of sells'
              : measured(job)?.measurableTrades === 0 ? 'No indexed flow to classify' : 'Unavailable'}. Group statements need at least 70% classified coverage on that side.</li>}
            {makerEvidence(job)}
            <li>{freshEvidence(job)}</li>
            {!flows.earlyBuyers && <li>Early Buyers · {earlyBuyersUnavailable(job)}.</li>}
            {!flows.whales && <li>Whales · {sampled ? 'Flow unconfirmed in sampled swaps' : 'Holder evidence unavailable'}.</li>}
            {sampled && <li>Partial holder coverage · {sampled.count} sampled wallets · <time dateTime={sampled.capturedAt}>{utc(sampled.capturedAt)}</time>
              {' · '}{whaleAfterCutoff(job) ? 'After swap cutoff, so Whales cannot lead the headline' : 'At or before swap cutoff'}.</li>}
            {early?.status === 'verified' && <li>{early.count} Early Buyers · {early.methodology === 2
              ? 'Identified buyers in the first 10 minutes of trading' : 'First 30 identified buyers in the first 5 minutes'}
              {' · '}Verified launch. Indexed swaps may omit some buyers.</li>}
            {cachedOnly && !!job?.enrichment?.cachedWallets && <li>Cached wallet evidence only. New checks skipped for this short sample.</li>}
          </ul>;
}

export function TopWallets({ job, loading, classifying }: { job?: Job; loading: boolean; classifying: boolean }) {
  const [mode, setMode] = useState<'net' | 'buy' | 'sell'>('net');
  const activity = job?.result?.activity;
  const wallets = (mode === 'net' ? activity?.byAbsoluteNet : activity?.[mode].ranked)
    ?.filter(({ wallet }) => mintAddress(wallet)).slice(0, 5);
  const enrichment = classifying ? null : job?.enrichment;
  const model = (enrichment?.walletModel ?? 0) >= 2;
  const organicWallets = new Set(enrichment?.experiencedWallets);
  const makerWallets = new Set(model ? enrichment?.volumeMakers?.wallets : []);
  const early = enrichment?.earlyBuyers;
  const earlyWallets = new Map(early?.status === 'verified' ? early.wallets.map(({ wallet, experienced }) => [wallet, experienced]) : []);
  const freshWallets = new Set(enrichment?.freshWallets?.status === 'identified' ? enrichment.freshWallets.wallets : []);
  const whaleEvidence = enrichment?.whales;
  const whaleWallets = new Map(whaleEvidence?.status === 'partial' ? whaleEvidence.wallets.map(({ wallet, experienced }) => [wallet, experienced]) : []);
  return <section className="panel wallet-panel" aria-labelledby="wallet-title" aria-busy={loading || classifying}>
    <div className="panel-header"><h2 id="wallet-title">Top wallets</h2>
      <Options label="Wallet ranking" value={mode} select={setMode} options={walletOptions} /></div>
    <div className="wallet-list">
      {loading ? Array.from({ length: 5 }, (_, index) => <div className="wallet-row" key={index} aria-hidden="true">
        <Skeleton className="skeleton-address" /><Skeleton className="skeleton-wallet-label" /><Skeleton />
      </div>) : wallets?.map((entry) => {
        const value = mode === 'net' ? entry.netUsd : mode === 'buy' ? entry.buyUsd : -entry.sellUsd;
        const labels = [
          earlyWallets.has(entry.wallet) ? 'Early Buyers' : null,
          whaleWallets.has(entry.wallet) ? 'Whale' : null,
          makerWallets.has(entry.wallet) ? 'Volume Maker' : null,
          organicWallets.has(entry.wallet) ? model ? 'Organic' : 'Frequent' : null,
          freshWallets.has(entry.wallet) ? 'Fresh' : null,
        ].filter(Boolean);
        if (!labels.length && model) labels.push('Others');

        return <div className="wallet-row" key={entry.wallet}>
          <div className="wallet-identity">
            <a href={solscan('account', entry.wallet)} target="_blank" rel="noreferrer"
              aria-label={entry.wallet + ' on Solscan'}>{short(entry.wallet)} ↗</a>
            {classifying ? <Skeleton className="skeleton-wallet-label" />
              : labels.length ? <small className="wallet-tag" title={whaleWallets.has(entry.wallet) ? 'Partial holder sample' : undefined}>
                {labels.join(' · ')}</small> : <span className="sr-only">Classification unavailable</span>}
          </div>
          <span className={'value num ' + direction(value)} title={exact(value)}>{signed(value)}</span>
        </div>;
      })}
      {!loading && !wallets?.length && <div className="panel-message">
        {measured(job) ? 'No attributed wallets for this ranking.' : 'Wallet rankings unavailable.'}
      </div>}
    </div>
  </section>;
}
