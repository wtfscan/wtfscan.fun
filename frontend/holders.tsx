import { DataAttribution, holderSolanaCredit } from './attribution.tsx';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { HolderResponse } from '../supabase/functions/holder-intelligence/metrics.ts';
import { request } from './api.ts';
import { exact, money, price, share, signed, utc } from './display.ts';
import { InfoTip, Skeleton, TokenImage } from './ui.tsx';
import { ShareIcon } from './share.tsx';
import { allocationColors, formatHolding, holderDisplay, holderPercent } from './holder-display.ts';

const unavailable = { status: 'unavailable' } as const;
export function useHolders(mint: string) {
  const [data, setData] = useState<HolderResponse>({ status: 'loading' });
  const completed = useRef<Extract<HolderResponse, { status: 'ready' }> | null>(null);
  const [busy, setBusy] = useState(true);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const path = '/holder-intelligence?mint=' + encodeURIComponent(mint);
    const deadline = Date.now() + 64_000;
    let timer: ReturnType<typeof setTimeout>;
    function finish(result: HolderResponse) {
      setData(result.status === 'ready' && !result.working ? result
        : completed.current ? { ...completed.current, working: false } : result.status === 'unavailable' ? result : unavailable);
      setBusy(false);
    }
    async function load(method: 'POST' | 'GET', initial = false) {
      try {
        const response = await request<HolderResponse>(path, controller.signal, method);
        if (controller.signal.aborted) return;
        const result = response.data.status === 'ready' && (response.data.mint !== mint || !Number.isInteger(response.data.count) || response.data.count <= 0) ? unavailable : response.data;
        if (result.status === 'ready') {
          if (!result.working || result.stale) completed.current = result;
          setData(result);
        }
        if ((result.status === 'loading' || (result.status === 'ready' && result.working)) && Date.now() < deadline) {
          timer = setTimeout(() => void load('GET'), 1800);
        } else if (initial && result.status === 'unavailable' && !('retryAfter' in result && result.retryAfter)) {
          void load('POST');
        } else finish(result);
      } catch {
        if (controller.signal.aborted) return;
        if (method === 'GET' && !initial && Date.now() < deadline) timer = setTimeout(() => void load('GET'), 2000);
        else finish(unavailable);
      }
    }
    setBusy(true);
    // Give the parent first opportunity to start Wallet Flow on live routes.
    timer = setTimeout(() => void load(revision ? 'POST' : 'GET', !revision), 0);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [mint, revision]);
  return { data, busy, refresh: () => { setBusy(true); setRevision((value) => value + 1); } };
}

function Metric({ label, tip, value, children, loading }: {
  label: string; tip: string; value?: string | null; children?: ReactNode; loading: boolean;
}) {
  return <article className="holder-metric">
    <h3>{label}<InfoTip text={tip} /></h3>
    <div className={value ? 'num holder-value' : 'muted holder-no-value'}>
      {value ?? (loading ? <Skeleton className="holder-skeleton" /> : 'Unavailable')}
    </div>
    {children && <div className="holder-detail">{children}</div>}
  </article>;
}

export function HolderIntelligence({ data: response, busy: loading, refresh, shareHolder }: ReturnType<typeof useHolders> & {
  shareHolder?: () => void;
}) {
  const data = response.status === 'ready' ? response : null;
  const missing = response.status === 'unavailable' ? response.reason : null;
  const noIndex = missing === 'empty_ranked_response' || missing === 'holders_not_indexed_yet';
  const { sample, behavior, evaluated, entry, verifiedDuration, minimumDuration, portfolio, pnl, allocation, metrics } = holderDisplay(data);
  const entryMethod = entry?.basis === 'estimated_mcap' ? 'Lifetime average buy price multiplied by current verified Solana circulating supply. This estimates entry market cap at today’s supply.'
    : entry?.basis === 'mcap' ? 'Lifetime average buy price valued at verified historical circulating supply.'
    : entry?.basis === 'fdv' ? 'Lifetime average buy price valued at verified fixed historical total supply.'
    : entry?.basis === 'estimated_fdv' ? 'Lifetime average buy price multiplied by finalized current total supply.'
    : 'An entry valuation needs reliable supply evidence.';
  return <section id="holder-intelligence" className="holders intelligence-section" tabIndex={-1} aria-labelledby="holders-title">
    <div className="holder-heading">
      <h2 id="holders-title">Holder Intelligence{data && ' (Top ' + sample + ')'}</h2>
      <span role="status" className="caption">
        {data ? <>Holder snapshot · <time dateTime={data.capturedAt}>{utc(data.capturedAt)}</time>
          {data.stale && ' · Stale'}{loading && ' · Refreshing…'}</>
          : loading ? 'Collecting holder data…'
          : noIndex ? 'Holder data isn’t indexed yet.' : missing ? 'Holder data is temporarily unavailable.' : null}
      </span>
      {(!data || data.stale) && !loading && <button type="button" className="outline" onClick={refresh}>
        {data ? 'Refresh Holder Intelligence' : missing ? 'Retry Holder Intelligence' : 'Load Holder Intelligence'}
      </button>}
      {shareHolder && <button type="button" className="outline share-trigger" onClick={shareHolder}>
        <ShareIcon />Share Holder Intelligence
      </button>}
    </div>
    <div className="data-credit holder-credit">
      <DataAttribution />{data && <> · {holderSolanaCredit}</>}
    </div>
    <div className="panel holder-grid">
      <Metric label={metrics.organic.label} loading={loading}
        tip={'Positive trading or acquisition evidence can identify Organic holders. Unresolved holders may also be Organic.'
          + (behavior ? ' ' + evaluated + '/' + sample + ' conclusively assessed. ' + behavior.insufficient + ' unresolved. '
            + behavior.volumeMakers + ' Volume Makers. ' + behavior.others + ' Others.' : '')
          + (data?.investigated == null ? '' : ' ' + data.investigated + '/' + sample + ' investigated.')}
        value={metrics.organic.value} />
      <Metric label={metrics.concentration.label} loading={loading}
        tip={'Combined balances of the ' + (data ? sample + ' eligible holders' : 'eligible sample')
          + ' divided by finalized on-chain total token supply.'}
        value={metrics.concentration.value} />
      <Metric label={metrics.entry.label} loading={loading}
        tip={entryMethod + (entry ? ' ' + entry.count + '/' + sample + ' holders with entry pricing.' : '')
          + (data?.entry?.basis === 'price' ? ' Mean buy price ' + price(data.entry.mean) + ', median ' + price(data.entry.median) + '.' : '')
          + ' Lifetime buy prices can differ from the cost basis of remaining holdings.'}
        value={metrics.entry.value}>
        {metrics.entry.detail && <span>{metrics.entry.detail}</span>}
      </Metric>
      <Metric label={metrics.conviction.label} loading={loading}
        tip={'Verified duration reconciles transfers from verified trading start. The ≥ indicator uses an observed minimum holding period.'
          + (data ? ' Verified for ' + (verifiedDuration?.count ?? 0) + '/' + sample + '.' : '')
          + (minimumDuration ? ' Lower bounds for ' + minimumDuration.count + '/' + sample + ', median ≥ '
            + formatHolding(minimumDuration.median) + '.' : '')
          + (verifiedDuration?.ageShare != null ? ' Mean duration is ' + share(verifiedDuration.ageShare) + ' of verified trading age.' : '')}
        value={metrics.conviction.value}>
        {metrics.conviction.detail && <span>{metrics.conviction.detail}</span>}
      </Metric>
      <Metric label={metrics.portfolio.label} loading={loading}
        tip={'Observed, reliably priced Solana balances excluding this token. Partial balances and unpriced positions can understate portfolio value.'
          + (portfolio ? ' ' + portfolio.count + '/' + sample + ' portfolios observed.' : '')
          + (allocation?.partial ? ' ' + allocation.partial + ' partial.' : '')}
        value={metrics.portfolio.value}>
        {metrics.portfolio.detail && <span>{metrics.portfolio.detail}</span>}
      </Metric>
      <Metric label={metrics.pnl.label} loading={loading}
        tip={'Combined PnL for the evaluated subset. Verified figures use reconciled purchases and observed costs.'
          + (pnl ? ' ' + pnl.count + '/' + sample + ' evaluated, ' + pnl.profitable + ' profitable.' : '')
          + (pnl?.verified?.count ? ' Verified: ' + signed(pnl.verified.usd) + ' across ' + pnl.verified.count + '.' : '')
          + (pnl?.estimated?.count ? ' Estimated: ' + signed(pnl.estimated.usd) + ' across ' + pnl.estimated.count + '.' : '')}
        value={metrics.pnl.value}>
        {metrics.pnl.detail && <span>{metrics.pnl.detail}</span>}
      </Metric>
    </div>
    <section className="panel holder-allocation" aria-labelledby="allocation-title">
      <div className="holder-heading">
        <h3 id="allocation-title">Portfolio Allocation
          <InfoTip text={'Reliably priced Solana positions worth at least $1,000 per holder, excluding this token. Others combines assets outside the top five.'
            + (allocation ? ' ' + allocation.priced + ' priced, ' + allocation.evaluated + '/' + sample
              + ' evaluated, ' + allocation.complete + ' complete.' : '')
            + (allocation?.omitted ? ' ' + allocation.omitted + ' unpriced positions omitted.' : '')
            + (allocation?.oldestAt ? ' Balance lookups since ' + utc(allocation.oldestAt) + '.' : '')} />
        </h3>
      </div>
      {allocation && allocation.assets.length > 0 ? <>
        <div className="holder-allocation-total"><strong className="num" title={exact(allocation.usd)}>{money(allocation.usd)}</strong></div>
        <div className="holder-bar" aria-hidden="true">{allocation.assets.map((asset, index) =>
          <i key={asset.mint} style={{ width: 100 * asset.share + '%', backgroundColor: allocationColors[index] }} />)}</div>
        <table className="holder-assets">
          <thead><tr><th scope="col">Asset</th><th scope="col">Allocation</th><th scope="col">USD value</th><th scope="col">Holders</th></tr></thead>
          <tbody>{allocation.assets.map((asset, index) => <tr key={asset.mint} data-holder-asset={asset.mint}>
            <th scope="row"><span className="holder-asset-name" title={asset.mint}>
              <i aria-hidden="true" style={{ backgroundColor: allocationColors[index] }} />
              {asset.mint !== 'others' && <TokenImage name={asset.symbol} url={asset.image} lazy />}
              <span>{asset.symbol}</span>
            </span></th>
            <td>{holderPercent(asset.share)}</td><td title={exact(asset.usd)}>{money(asset.usd)}</td><td>{asset.holders}</td>
          </tr>)}</tbody>
        </table>
      </> : <p className="caption">{loading ? 'Collecting allocation data…' : allocation?.evaluated
        ? 'No qualifying positions in the evaluated balances.' : 'Portfolio allocation is unavailable.'}</p>}
    </section>
  </section>;
}
