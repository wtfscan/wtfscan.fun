import { DataAttribution } from './attribution.tsx';
import { useId, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type PointerEvent } from 'react';
import type { Job, JobChart } from './api.ts';
import { bucketUnknown, direction, exact, precisePrice, priceTick, signed } from './display.ts';
import { CohortSelector, groupLabels, type GroupStatusOf, type TimelineGroup } from './cohort.tsx';
import { closingCandles, flowLimit, groupSeries, type ViewGroup } from './plot-data.ts';
import { InfoTip, Skeleton } from './ui.tsx';

const priceTicks = [8, 36, 64, 92];
const flowTicks = [8, 50, 92];
const timeTicks = [0, .25, .5, .75, 1];
const clock = (seconds: number, withSeconds = false) =>
  new Date(seconds * 1000).toISOString().slice(11, withSeconds ? 19 : 16);
const interval = (seconds: number) => seconds >= 3600 ? seconds / 3600 + 'h' : seconds >= 60 ? seconds / 60 + 'm' : seconds + 's';
const epoch = (value: string | undefined | null) => Date.parse(value ?? '') / 1000;

function Grid({ flow = false }: { flow?: boolean }) {
  return <g aria-hidden="true">
    {timeTicks.slice(1, -1).map((value) => <line key={value} x1={value * 1000} x2={value * 1000}
      y1="0" y2="100" className="plot-gridline vertical-gridline" vectorEffect="non-scaling-stroke" />)}
    {(flow ? flowTicks : priceTicks).map((y) => <line key={y} x1="0" x2="1000" y1={y} y2={y}
      className={flow && y === 50 ? 'zero-line' : 'plot-gridline'} vectorEffect="non-scaling-stroke" />)}
  </g>;
}

function Cursor({ start, width }: { start: number; width: number }) {
  const center = start + width / 2;
  return <g aria-hidden="true">
    <rect className="linked-bin" x={start} width={width} y="0" height="100" />
    <line className="linked-cursor" x1={center} x2={center} y1="0" y2="100" vectorEffect="non-scaling-stroke" />
  </g>;
}

export function Timeline({ job, chart, loadingPrice, loadingFlow, group, groups, select, status }: {
  job?: Job; chart: JobChart | null; loadingPrice: boolean; loadingFlow: boolean; status: GroupStatusOf;
  group: TimelineGroup; groups: readonly ViewGroup[]; select: (group: TimelineGroup) => void;
}) {
  const timeline = job?.timeline;
  const series = groupSeries(timeline, group);
  const cutoff = epoch(job?.cutoff);
  const from = epoch(job?.from);
  const span = cutoff - from;
  const x = (time: number) => (time - from) * 1000 / span;
  const complete = job?.result?.coverage.trades === 'complete_indexed';
  const seconds = timeline?.bucketSeconds ?? 0;
  const cadence = chart?.intervalSeconds ?? 0;
  const candles = useMemo(() => closingCandles(chart?.candles, cadence, from, cutoff), [chart?.candles, cadence, from, cutoff]);
  const closes = candles.map((candle) => candle[4]);
  const ceiling = Math.max(...closes);
  const floor = Math.min(...closes);
  const ordinate = (price: number) => ceiling === floor ? 50 : 8 + 84 * (ceiling - price) / (ceiling - floor);
  const segments: { at: number; points: [number, number][] }[] = [];
  for (const [time, , , , close] of candles) {
    const at = time + cadence;
    const segment = segments.at(-1);
    const point: [number, number] = [x(at), ordinate(close)];
    if (segment && at - segment.at === cadence) {
      segment.points.push(point);
      segment.at = at;
    } else segments.push({ at, points: [point] });
  }
  const priceGaps: [number, number][] = [];
  const candleEnd = Math.min(cutoff, epoch(chart?.to));
  if (candles.length && Number.isFinite(candleEnd)) {
    let coveredUntil = from;
    for (const [time] of candles) {
      if (time > coveredUntil) priceGaps.push([coveredUntil, time]);
      coveredUntil = time + cadence;
    }
    if (coveredUntil < candleEnd) priceGaps.push([coveredUntil, candleEnd]);
  }
  const priceDirection = chart?.coverage === 'complete' ? direction(chart.changePercent) : 'neutral';
  // Use the widest net bucket across all available series for this snapshot.
  const netLimit = useMemo(() => flowLimit(timeline, groups), [groups, timeline]);
  const fillId = useId();
  const missingId = useId();
  const priceGapId = useId();
  const [selected, setSelected] = useState<number | null>(null);
  const [hovered, setHovered] = useState<number | null>(null);
  const targets = useRef<HTMLDivElement>(null);
  const active = hovered ?? selected;
  const amounts = active == null ? null : series?.[active];
  const bucketStart = active == null ? from : from + active * seconds;
  const bucketEnd = bucketStart + seconds;
  const anchor = active === null ? .5 : (active + .5) / (series?.length || 1);
  const highlight = active !== null && <Cursor start={x(bucketStart)} width={1000 * seconds / span} />;
  const candle = active == null ? null : candles.findLast(([time]) =>
    time + cadence > bucketStart && time + cadence <= bucketEnd);
  const timeRange = (index: number) =>
    clock(from + index * seconds, seconds < 60 || from % 60 !== 0) + '–'
    + clock(from + (index + 1) * seconds, seconds < 60 || from % 60 !== 0) + ' UTC';

  function chooseBucket(index: number) {
    const next = Math.max(0, Math.min((series?.length ?? 1) - 1, index));
    setHovered(null);
    setSelected(next);
    return next;
  }

  function priceBucket(event: MouseEvent<HTMLDivElement> | PointerEvent<HTMLDivElement>) {
    const bounds = event.currentTarget.getBoundingClientRect();
    const length = series?.length ?? 0;
    if (!length || !bounds.width) return null;
    return Math.min(length - 1, Math.max(0, Math.floor(length * (event.clientX - bounds.left) / bounds.width)));
  }

  function onBucketKey(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const target = event.key === 'ArrowRight' ? index + 1 : event.key === 'ArrowLeft' ? index - 1
      : event.key === 'Home' ? 0 : event.key === 'End' ? (series?.length ?? 1) - 1 : null;
    if (target === null || !series) return;
    event.preventDefault();
    targets.current?.querySelectorAll('button')[chooseBucket(target)]?.focus();
  }

  const missing = (index: number) => bucketUnknown(job, index);
  const bucketShare = (index: number) => timeline?.coverage?.[index];
  const coverageLabel = chart?.coverage === 'partial' && chart.from && chart.to
    ? `Partial price coverage · ${chart.candles.length}/${(epoch(chart.to) - epoch(chart.from)) / chart.intervalSeconds} candles`
    : null;

  const axisDigits = ceiling > floor && floor > 0
    ? Math.min(6, Math.max(4, Math.ceil(Math.log10(ceiling / (ceiling - floor))) + 1)) : 4;
  const axisPrice = (value: number) => {
    const label = priceTick(Number(value.toPrecision(axisDigits)));
    const tiny = /^\$0\.(0{5,})([1-9][0-9]*)$/.exec(label);
    return tiny && label.length > 11
      ? <span aria-label={label} title={label}>$0.0<sub>{tiny[1].length}</sub>{tiny[2].slice(0, 4)}</span> : label;
  };

  const hasPrice = candles.length > 0;
  const hasFlow = Boolean(series?.length);
  const hasPlot = hasPrice || hasFlow;
  const flowUnavailable = complete && job?.result?.coverage.rawRows === 0
    ? 'No indexed swaps in this window.' : 'Wallet flow timeline unavailable.';
  const activeCohort = group === 'all' ? 'Net flow' : groupLabels[group] + ' flow';

  if (!hasPlot && !loadingPrice && !loadingFlow) {
    return <section className="panel chart-panel" aria-labelledby="chart-title">
      <div className="panel-header"><h2 id="chart-title">Price &amp; flow</h2></div>
      <div className="timeline-fallback"><span>Price candles unavailable.</span><span>{flowUnavailable}</span></div>
    </section>;
  }

  return <section className="panel chart-panel" aria-labelledby="chart-title">
    <div className="panel-header"><h2 id="chart-title">Price &amp; flow</h2></div>
    <CohortSelector group={group} groups={groups} allReady={hasFlow} status={status} select={(value) => {
      setHovered(null);
      select(value);
    }} />
    <div className="timeline-chart"
      style={{ '--tooltip-anchor': (anchor * 100).toFixed(2) + '%' } as CSSProperties}>
      <div className="timeline-lane-label"><span>Price <small>USD</small></span>
        {hasPrice && <span>Selected pool{coverageLabel && <InfoTip text={coverageLabel + '. Missing candles are left blank.'} />}</span>}</div>
      <div className={'timeline-plotline price-plotline' + (!hasPrice && !loadingPrice ? ' plot-unavailable' : '')}
        aria-busy={loadingPrice}>
        <div className="timeline-price" onPointerMove={(event) => {
          if (event.pointerType !== 'touch') setHovered(priceBucket(event));
        }} onPointerLeave={() => setHovered(null)} onClick={(event) => {
          const index = priceBucket(event);
          if (index !== null) chooseBucket(index);
        }}>
          {candles.length ? <svg className="timeline-plot" viewBox="0 0 1000 100" preserveAspectRatio="none"
              role="img" aria-label="Selected-pool price">
              <Grid />
              <defs><pattern id={priceGapId} width="17" height="6" patternUnits="userSpaceOnUse">
                <rect width="17" height="6" className="missing-price-fill" />
                <path className="missing-price-stripe" d="M0 6 17 0" vectorEffect="non-scaling-stroke" />
              </pattern></defs>
              {priceGaps.map(([left, right]) => <rect className="missing-price" key={left} x={x(left)}
                width={x(right) - x(left)} y="0" height="100" fill={'url(#' + priceGapId + ')'} />)}
              {highlight}
              <g className={'price-series ' + priceDirection}>
                <defs><linearGradient id={fillId} x2="0" y2="1">
                  <stop stopColor="currentColor" stopOpacity=".17" />
                  <stop offset="1" stopColor="currentColor" stopOpacity="0" />
                </linearGradient></defs>
                {segments.map(({ at, points }) => {
                  const [firstX, firstY] = points[0];
                  if (points.length === 1) return <ellipse key={at} className="price-point" cx={firstX} cy={firstY}
                    rx="3" ry="1.4" fill="currentColor" />;
                  const line = points.map(([px, py], index) => (index ? 'L' : 'M') + px.toFixed(2) + ',' + py.toFixed(2)).join(' ');
                  return <g key={at}>
                    <path className="price-area" d={line + ` L${points.at(-1)![0]},100 L${firstX},100 Z`} fill={'url(#' + fillId + ')'} />
                    <path className="price-line" d={line} fill="none" stroke="currentColor" strokeWidth="2.1"
                      strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
                  </g>;
                })}
                {candle && <ellipse className="selected-price-point" cx={x(candle[0] + cadence)} cy={ordinate(candle[4])}
                  rx="4.5" ry="1.7" fill="currentColor" />}
              </g>
            </svg>
            : loadingPrice ? <Skeleton className="skeleton-chart" /> : <span className="timeline-message">Price candles unavailable.</span>}
        </div>
        <div className="timeline-scale" aria-hidden="true">
          {!!candles.length && (ceiling === floor ? <span className="scale-tick" style={{ top: '50%' }}>{axisPrice(ceiling)}</span>
            : priceTicks.map((tick, index) => <span className="scale-tick" key={tick}
              style={{ top: tick + '%' }}>{axisPrice(ceiling - (ceiling - floor) * index / (priceTicks.length - 1))}</span>))}
        </div>
      </div>
      <div className="timeline-lane-label flow-lane-label"><span>{activeCohort} · USD</span>
        {hasFlow && <span className="flow-legend"><span className="up">Buying</span><span className="down">Selling</span></span>}</div>
      <div className={'timeline-plotline flow-plotline' + (!hasFlow && !loadingFlow ? ' plot-unavailable' : '')}
        aria-busy={loadingFlow}>
        <div className="timeline-flow">
          {series?.length ? <>
            <svg className="timeline-plot" viewBox="0 0 1000 100" preserveAspectRatio="none"
              role="img" aria-label="Observed net flow by time bucket">
              <defs><pattern id={missingId} width="8" height="6" patternUnits="userSpaceOnUse">
                <path className="missing-stripe" d="M-2,2 2,-2 M0,6 6,0 M4,8 10,2" vectorEffect="non-scaling-stroke" />
              </pattern></defs>
              <Grid flow />
              {highlight}
              {series.map(([buy, sell], index) => {
                const net = buy - sell;
                const bin = 1000 / series.length;
                const height = netLimit ? Math.abs(net) * 42 / netLimit : 0;
                const left = bin * (index + 0.21);
                const width = bin * .58;
                if (missing(index)) return <rect className="missing-bin" key={index} x={left} y="8" width={width} height="84" fill={'url(#' + missingId + ')'} />;
                if (!net) return <line key={index} className="zero-bin" x1={left} x2={left + width} y1="50" y2="50"
                  vectorEffect="non-scaling-stroke" />;
                return <rect key={index} className={direction(net)} x={left} y={net > 0 ? 50 - height : 50}
                  width={width} height={height} rx="2" opacity=".9" fill="currentColor" />;
              })}
            </svg>
            <div ref={targets} className="timeline-targets" role="group" aria-label="Inspect wallet flow buckets"
              onPointerLeave={() => setHovered(null)} onBlur={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget)) setHovered(null);
              }}>
              {series.map(([buy, sell], index) => <button type="button" key={index}
                className={index === active ? 'active' : ''}
                aria-pressed={index === selected} tabIndex={index === (selected ?? 0) ? 0 : -1}
                aria-label={timeRange(index) + (missing(index) ? ', coverage unavailable' : ', net ' + signed(buy - sell))}
                onPointerEnter={() => setHovered(index)} onFocus={() => setHovered(index)} onClick={() => setSelected(index)}
                onKeyDown={(event) => onBucketKey(event, index)} />)}
            </div>
          </> : loadingFlow ? <Skeleton className="skeleton-chart" /> : <span className="timeline-message">{flowUnavailable}</span>}
        </div>
        <div className="timeline-scale" aria-hidden="true">
          {!!series?.length && (netLimit ? [netLimit, 0, -netLimit].map((value, index) =>
            <span key={value} className="scale-tick" style={{ top: flowTicks[index] + '%' }}>{signed(value)}</span>)
            : <span className="scale-tick" style={{ top: '50%' }}>$0</span>)}
        </div>
      </div>
      {span > 0 && hasPlot && <div className="timeline-axis" aria-label="Shared UTC time axis">
        {timeTicks.map((fraction) => <span key={fraction}>{clock(from + span * fraction, span <= 300)}</span>)}
      </div>}
      <div className="timeline-inspector">
        <div className="chart-tooltip" role="status">
          {active !== null && amounts ? <>
            <time dateTime={new Date(bucketStart * 1000).toISOString()}>{timeRange(active)}</time>
            {missing(active) ? <span>Coverage unavailable</span> : <div className="tooltip-metrics">
              <span>Buy <strong className="up">{exact(amounts[0])}</strong></span>
              <span>Sell <strong className="down">{exact(amounts[1])}</strong></span>
              <span>Net <strong className={direction(amounts[0] - amounts[1])}>{signed(amounts[0] - amounts[1])}</strong></span>
            </div>}
            <div className="tooltip-context">
              {candle ? <span title={`Open ${precisePrice(candle[1])} · High ${precisePrice(candle[2])} · Low ${precisePrice(candle[3])}`}>
                Close <strong>{priceTick(candle[4])}</strong></span> : <span>No completed close</span>}
              {!complete && !missing(active) && <span>{bucketShare(active) != null && bucketShare(active)! < 1
                ? 'Swaps cover ' + Math.round(bucketShare(active)! * 100) + '% of bucket' : bucketShare(active) === 1 ? 'Bucket fully covered' : 'Partial swap sample'}</span>}
            </div>
          </> : null}
        </div>
        {!!series?.length && <div className="bucket-steppers" role="group" aria-label="Move between buckets">
          <button type="button" aria-label="Previous bucket" disabled={active === 0}
            onClick={() => chooseBucket((active ?? 1) - 1)}>‹</button>
          <button type="button" aria-label="Next bucket" disabled={active === series.length - 1}
            onClick={() => chooseBucket((active ?? -1) + 1)}>›</button>
        </div>}
      </div>
    </div>
    <div className="chartnote">
      <span>{hasPrice && interval(cadence) + ' candles'}
        {!!series?.length && <>{chart && !!candles.length && ' · '}{interval(seconds)} buckets</>}</span>
      {!!series?.length && !complete && <InfoTip text="Shaded buckets have no measurable swap coverage. They are unknown, not zero." />}
      <span className="chart-zone"><DataAttribution /> · UTC</span>
    </div>
  </section>;
}
