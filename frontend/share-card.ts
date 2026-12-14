import { coinGeckoCredit, holderSolanaCredit } from './attribution.tsx';
import { localFixtures } from './api.ts';
import type { FeedEvent, Job, JobChart, Metadata } from './api.ts';
import { groupLabels, type TimelineGroup } from './cohort.tsx';
import { bucketUnknown, groupFlows, materiallySampled, measured, money, poolVolume, share, swapScope, utc, valuationLabel, whaleAfterCutoff } from './display.ts';
import { closingCandles, flowLimit, groupSeries, type ViewGroup } from './plot-data.ts';
import { allocationColors, holderDisplay, holderPercent, type ReadyHolder } from './holder-display.ts';
import lightWordmark from './assets/wordmark-light.png';

export type ShareIdentity = {
  name: string; symbol?: string | null; valuation?: Metadata['valuation'] | FeedEvent['token']['valuation'];
  token: HTMLCanvasElement | null; pendingToken?: { image: HTMLImageElement; src: string };
};

export type ShareSnapshot = ShareIdentity & {
  job: Job; chart: JobChart | null; group: TimelineGroup; groups: readonly ViewGroup[];
  headline: string; detail?: string; limitation: string | null; stale: boolean; saved?: boolean;
};

export type HolderShareSnapshot = ShareIdentity & {
  holder: ReadyHolder; assetIcons: ReadonlyMap<string, HTMLCanvasElement>;
};

export function safeImage(image: HTMLImageElement | null) {
  if (!image?.complete || !image.naturalWidth) return null;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 144;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  try {
    const size = Math.min(image.naturalWidth, image.naturalHeight);
    ctx.drawImage(image, (image.naturalWidth - size) / 2, (image.naturalHeight - size) / 2, size, size, 0, 0, 144, 144);
    ctx.getImageData(0, 0, 1, 1);
    return canvas;
  } catch {
    return null;
  }
}

// Light export tokens from the Unslop site theme.
const ink = '#171717';
const muted = '#54545a';
const mark = '#e6f56b';
const up = '#0a7a4c';
const down = '#c42b3d';
const line = '#e6e6e8';
const soft = '#f4f4f5';
const surface = '#fff';
const canvasWidth = 1200;
const canvasHeight = 675;
const margin = 32;
const pad = 24;
const gap = 16;
const right = canvasWidth - margin;
const width = right - margin;

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const compactUsd = new Intl.NumberFormat('en-US', {
  style: 'currency', currency: 'USD', notation: 'compact', minimumFractionDigits: 2, maximumFractionDigits: 2,
});
const decimal = new Intl.NumberFormat('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const valid = (value: number | null | undefined): value is number => value != null && Number.isFinite(value);
const polarity = (value?: number | null) => !value ? ink : value > 0 ? up : down;

function amount(value: number | null | undefined, signed = false) {
  if (!valid(value)) return 'Unavailable';
  if (!value) return '$0.00';
  const number = Math.abs(value);
  const prefix = value < 0 ? '−' : signed ? '+' : '';
  if (number >= 1e15 || number < .005) return prefix + '$' + number.toExponential(2);
  return prefix + (number >= 1000 ? compactUsd : usd).format(number);
}

function priceAxis(value: number, spread: number) {
  const significantDigits = spread > 0
    ? Math.min(15, Math.max(5, Math.ceil(Math.log10(value) - Math.log10(spread)) + 2)) : 6;
  if (value < .000001 || value >= 1e8) return '$' + value.toExponential(significantDigits - 1);
  return '$' + new Intl.NumberFormat('en-US', { maximumSignificantDigits: significantDigits }).format(value);
}

// Organic keeps the former Frequent purple; Volume Makers orange; Others neutral grey.
const tones: Record<ViewGroup, string> = {
  organic: '#6a4bb0', volume_makers: '#a9490c', whales: '#24608f', early_buyers: '#8a5a17', fresh: '#5c6a12', others: '#5d6066',
};

export async function renderShareCard(snapshot: ShareSnapshot | HolderShareSnapshot): Promise<Blob> {
  const logo = new Image();
  logo.src = lightWordmark;
  const pending = snapshot.pendingToken;
  const tokenImage = pending ? Promise.race([
    pending.image.decode().then(() => pending.image.src === pending.src ? safeImage(pending.image) : null).catch(() => null),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 1800)),
  ]) : Promise.resolve(null);
  const [token] = await Promise.all([
    tokenImage, logo.decode().catch(() => {}),
    ...[400, 500, 600].map((weight) => document.fonts.load(weight + ' 24px Inter')),
  ]);
  const tokenArt = snapshot.token ?? token;
  await document.fonts.ready;

  const canvas = document.createElement('canvas');
  canvas.width = 2 * canvasWidth;
  canvas.height = 2 * canvasHeight;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Canvas is unavailable');
  const ctx = context;
  ctx.scale(2, 2);
  ctx.textBaseline = 'middle';
  const font = (size: number, weight: number) => { ctx.font = weight + ' ' + size + 'px Inter, sans-serif'; };
  const measure = (text: string) => ctx.measureText(text).width;
  const clampText = (text: string, available: number) => {
    if (measure(text) <= available) return text;
    const letters = Array.from(text);
    while (letters.length && measure(letters.join('') + '…') > available) letters.pop();
    return letters.join('') + '…';
  };

  function text(value: string, x: number, y: number, size = 18, color = ink, weight = 500,
    align: CanvasTextAlign = 'left') {
    font(size, weight);
    ctx.fillStyle = color;
    ctx.textAlign = align;
    ctx.fillText(value, x, y);
    ctx.textAlign = 'left';
  }

  function fitted(value: string, x: number, y: number, available: number, size: number, minimum: number,
    color = ink, weight = 600, align: CanvasTextAlign = 'left') {
    font(size, weight);
    while (size > minimum && measure(value) > available) font(--size, weight);
    text(clampText(value, available), x, y, size, color, weight, align);
  }

  function wrap(value: string, available: number, rows: number) {
    const lines: string[] = [];
    const words = value.trim().split(/\s+/);
    while (words.length && lines.length < rows) {
      if (lines.length === rows - 1) {
        lines.push(clampText(words.join(' '), available));
        break;
      }
      let line = words.shift()!;
      while (words.length && measure(line + ' ' + words[0]) <= available) line += ' ' + words.shift();
      lines.push(clampText(line, available));
    }
    return lines;
  }

  // Give all digits a fixed advance so right-aligned values use tabular spacing.
  function numeric(value: string, edge: number, y: number, size: number, color: string, weight = 600) {
    font(size, weight);
    const digit = Math.max(...Array.from('0123456789', measure));
    const cells = Array.from(value, (character) => {
      const natural = measure(character);
      return { character, natural, width: /[0-9]/.test(character) ? digit : natural };
    });
    let x = edge - cells.reduce((sum, cell) => sum + cell.width, 0);
    ctx.fillStyle = color;
    for (const { character, width, natural } of cells) {
      ctx.fillText(character, x + (width - natural) / 2, y);
      x += width;
    }
  }

  function box(x: number, y: number, w: number, h: number, fill: string, radius = 14, border?: string) {
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, radius);
    ctx.fillStyle = fill;
    ctx.fill();
    if (border) { ctx.strokeStyle = border; ctx.stroke(); }
  }
  function rule(x: number, y: number, end: number, color = line) {
    ctx.strokeStyle = color; ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(end, y); ctx.stroke();
  }
  function hatch(x: number, y: number, w: number, h: number) {
    if (w <= 0) return;
    ctx.save();
    ctx.beginPath(); ctx.rect(x, y, w, h); ctx.clip();
    ctx.fillStyle = soft; ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = '#d4d4d8'; ctx.beginPath();
    for (let offset = -h; offset < w; offset += 8) {
      ctx.moveTo(x + offset, y + h); ctx.lineTo(x + offset + h, y);
    }
    ctx.stroke();
    ctx.restore();
  }

  ctx.fillStyle = '#fafafa';
  ctx.fillRect(0, 0, canvasWidth, canvasHeight);

  if (logo.naturalWidth) ctx.drawImage(logo, margin, margin, 143, 143 * logo.naturalHeight / logo.naturalWidth);
  else text('WTFscan', margin, margin + 22, 26, ink, 600);
  if ('holder' in snapshot) {
    text('Holder Intelligence (Top ' + snapshot.holder.count + ')', right, 46, 23, ink, 600, 'right');
    text('Holder snapshot · ' + utc(snapshot.holder.capturedAt), right, 70, 17, muted, 500, 'right');
  } else {
    text('Flow Intelligence · ' + snapshot.job.window, right, 46, 23, ink, 600, 'right');
    text('Analysis cutoff · ' + utc(snapshot.job.cutoff), right, 70, 17, muted, 500, 'right');
  }

  const identityTop = 84;
  const iconSize = 56;
  const identityText = margin + iconSize + 16;
  box(margin, identityTop, iconSize, iconSize, soft, 12);
  if (tokenArt) {
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(margin, identityTop, iconSize, iconSize, 12);
    ctx.clip();
    ctx.drawImage(tokenArt, margin, identityTop, iconSize, iconSize);
    ctx.restore();
  } else text((snapshot.symbol || snapshot.name).slice(0, 2).toUpperCase(), margin + iconSize / 2,
    identityTop + iconSize / 2, 21, muted, 600, 'center');
  fitted(snapshot.name, identityText, identityTop + 19, width * .59, 34, 22);
  if (snapshot.symbol) fitted('$' + snapshot.symbol.replace(/^\$+/, ''), identityText, identityTop + 46, width * .5, 16, 14, muted, 500);
  text('holder' in snapshot && snapshot.valuation?.kind === 'fdv' ? 'FDV' : valuationLabel(snapshot.valuation), right, identityTop + 13, 16, muted, 500, 'right');
  numeric(amount(snapshot.valuation?.usd), right, identityTop + 40, 31, ink);

  function footer(y: number, notes: string[], secondaryCredit?: string) {
    rule(margin, y, right);
    notes.forEach((note, index) => fitted(note, margin, y + 21 + index * 19, width - 232, 17, 14, muted, 500));
    text('wtfscan.fun', right, y + 17, 21, ink, 600, 'right');
    text(localFixtures ? 'Local test fixtures' : coinGeckoCredit, right, y + 36, 16, muted, 400, 'right');
    if (secondaryCredit && !localFixtures) text(secondaryCredit, right, y + 53, 14, muted, 400, 'right');
  }

  function drawHolder(snapshot: HolderShareSnapshot) {
    const { holder, assetIcons } = snapshot;
    const { sample, metrics, evaluated, behavior, allocation, pnl } = holderDisplay(holder);
    const metricWidth = (width - 2 * gap) / 3;
    const metricHeight = 92;
    Object.values(metrics).forEach((metric, i) => {
      const x = margin + (i % 3) * (metricWidth + gap);
      const y = 152 + Math.floor(i / 3) * (metricHeight + 12);
      box(x, y, metricWidth, metricHeight, surface, 12, line);
      const labelX = x + 16;
      if (i === 0) {
        font(18, 600);
        box(labelX - 2, y + 23, measure(metric.label) + 4, 9, mark, 1);
      }
      text(metric.label, labelX, y + 22, 18, ink, 600);
      fitted(metric.value ?? 'Unavailable', labelX, y + 53, metricWidth - 32, 32, 20,
        metric.value ? (i === 5 ? polarity(pnl?.usd) : ink) : muted);
      if ('detail' in metric && metric.detail) fitted(metric.detail, labelX, y + 78, metricWidth - 32, 16, 14, muted, 500);
    });

    const y = 360;
    const start = margin + 20;
    const end = right - 20;
    const panelWidth = end - start;
    box(margin, y, width, 248, surface, 12, line);
    text('Portfolio Allocation', start, y + 23, 23, ink, 600);
    if (!allocation?.assets.length) {
      text(allocation?.evaluated ? 'No qualifying positions in the evaluated balances.' : 'Portfolio allocation is unavailable.',
        start, y + 64, 20, muted);
    } else {
      fitted(money(allocation.usd), end, y + 23, panelWidth * .48, 24, 16, ink, 600, 'right');
      const barY = y + 42;
      box(start, barY, panelWidth, 10, soft, 5);
      ctx.save();
      ctx.clip();
      let left = start;
      allocation.assets.forEach((asset, index) => {
        const slice = Math.min(end - left, Math.max(0, panelWidth * asset.share));
        ctx.fillStyle = allocationColors[index];
        ctx.fillRect(left, barY, slice, 10);
        left += slice;
      });
      ctx.restore();

      const pctX = start + panelWidth * .56;
      const usdX = start + panelWidth * .79;
      text('Asset', start, y + 69, 16, muted, 500);
      text('Allocation', pctX, y + 69, 16, muted, 500, 'right');
      text('USD value', usdX, y + 69, 16, muted, 500, 'right');
      text('Holders', end, y + 69, 16, muted, 500, 'right');
      allocation.assets.forEach((asset, i) => {
        const row = y + 91 + i * 27;
        rule(start, row - 13, end);
        box(start, row - 4, 8, 8, allocationColors[i], 4);
        if (asset.mint !== 'others') {
          const icon = assetIcons.get(asset.mint);
          box(start + 18, row - 10, 20, 20, soft, 5);
          if (icon) {
            ctx.save();
            ctx.clip();
            ctx.drawImage(icon, start + 18, row - 10, 20, 20);
            ctx.restore();
          } else text(Array.from(asset.symbol).slice(0, 2).join('').toUpperCase(), start + 28, row, 10, muted, 600, 'center');
        }
        fitted(asset.symbol, start + 48, row, panelWidth * .36, 19, 15);
        numeric(holderPercent(asset.share), pctX, row, 18, ink);
        const value = money(asset.usd);
        font(18, 600);
        if (measure(value) > usdX - pctX - 12) fitted(value, usdX, row, usdX - pctX - 12, 18, 12, ink, 600, 'right');
        else numeric(value, usdX, row, 18, ink);
        numeric(String(asset.holders), end, row, 18, ink);
      });
    }

    const evidence = [
      holder.stale ? 'Stale retained snapshot' : holder.working && 'Preliminary Holder snapshot',
      behavior?.insufficient && evaluated + '/' + sample + ' conclusively assessed',
      pnl && pnl.count < sample && 'Partial PnL · ' + pnl.count + '/' + sample + ' holders',
    ].filter(Boolean).join('  ·  ');
    const portfolioNote = [
      allocation && (allocation.evaluated < sample || allocation.partial || allocation.omitted)
        && 'Partial allocation · ' + allocation.evaluated + '/' + sample + ' evaluated',
      allocation?.partial && allocation.partial + ' incomplete portfolios',
      allocation?.omitted && allocation.omitted + ' unpriced positions omitted',
    ].filter(Boolean).join('  ·  ');
    footer(612, [evidence, portfolioNote].filter(Boolean), holderSolanaCredit);
  }

  function drawFlow(snapshot: ShareSnapshot) {
    const { job, chart, group } = snapshot;
    const totals = measured(job);
    const from = Date.parse(job.from) / 1000;
    const cutoff = Date.parse(job.cutoff) / 1000;
    const timeline = job.timeline;
    const series = groupSeries(timeline, group);
    const cadence = chart?.intervalSeconds ?? 0;
    const candles = closingCandles(chart?.candles, cadence, from, cutoff);
    const measuredChange = job.price?.coverage === 'complete' ? job.price.changePercent : null;
    const change = measuredChange ?? job.reportedMovement?.changePercent;
    const partial = job.result?.coverage.trades === 'partial';
    const scope = swapScope(job);
    const marketVolume = job.price?.coverage === 'complete' ? poolVolume(chart) : null;
    const whale = job.enrichment?.whales;
    const cohorts = groupFlows(job);
    const rows = ([
      ['organic', cohorts.legacy ? 'Organic (Frequent)' : 'Organic', cohorts.organic], ['volume_makers', 'Volume Makers', cohorts.volumeMakers],
      ['whales', 'Whales', cohorts.whales], ['early_buyers', 'Early Buyers', cohorts.earlyBuyers], ['fresh', 'Fresh Wallets', cohorts.fresh],
      ['others', 'Others', cohorts.others],
    ] as const).flatMap(([id, name, value]) => value ? [{ id, name, net: value.buyUsd - value.sellUsd }] : []);

    const summaryY = 156;
    const summaryHeight = 122;
    const summaryLeft = margin + pad;
    const summaryRight = right - pad;
    const financialStart = margin + Math.round(width * .52);
    const financialWidth = summaryRight - financialStart;
    const middle = Math.round(financialStart + financialWidth * .49);
    box(margin, summaryY, width, summaryHeight, surface, 12, line);
    text('What happened?', summaryLeft, summaryY + pad, 17, muted, 600);
    const copyWidth = financialStart - summaryLeft - pad;
    font(23, 600);
    const headline = wrap(snapshot.headline, copyWidth, snapshot.detail ? 2 : 3);
    headline.forEach((value, index) => {
      const y = summaryY + 50 + 25 * index;
      font(23, 600);
      box(summaryLeft - 2, y + 1, measure(value) + 4, 11, mark, 1);
      text(value, summaryLeft, y, 23, ink, 600);
    });
    if (snapshot.detail) {
      font(14, 500);
      wrap(snapshot.detail, copyWidth, 2).forEach((value, index) =>
        text(value, summaryLeft, summaryY + 48 + 25 * headline.length + 16 * index, 14, muted, 500));
    }
    text(measuredChange == null && valid(change) ? 'Price move · rolling' : 'Price move',
      middle - gap, summaryY + pad, 16, muted, 500, 'right');
    const move = valid(change) ? (change < 0 ? '−' : change > 0 ? '+' : '') +
      (Math.abs(change) > 1e8 ? Math.abs(change).toExponential(2) : decimal.format(Math.abs(change))) + '%' : 'Unavailable';
    numeric(move, middle - gap, summaryY + 52, 25, polarity(change));
    text('Net observed flow', summaryRight, summaryY + pad, 16, muted, 500, 'right');
    numeric(amount(totals?.netUsd, true), summaryRight, summaryY + 52, 25, polarity(totals?.netUsd));
    text('Buys', financialStart, summaryY + 85, 16, up);
    numeric(amount(totals?.buyUsd), middle - gap, summaryY + 85, 17, up);
    text('Sells', middle + 10, summaryY + 85, 16, down);
    numeric(amount(totals?.sellUsd), summaryRight, summaryY + 85, 17, down);
    const gross = (totals?.buyUsd ?? 0) + (totals?.sellUsd ?? 0);
    box(financialStart, summaryY + 101, financialWidth, 6, '#e6e6e8', 3);
    if (totals && gross > 0) {
      ctx.save();
      ctx.clip();
      const buyWidth = financialWidth * totals.buyUsd / gross;
      ctx.fillStyle = up; ctx.fillRect(financialStart, summaryY + 101, buyWidth, 6);
      ctx.fillStyle = down; ctx.fillRect(financialStart + buyWidth, summaryY + 101, financialWidth - buyWidth, 6);
      ctx.restore();
    }

    const chartsY = summaryY + summaryHeight + gap;
    const chartsHeight = 284;
    const priceWidth = Math.round((width - gap) * .65);
    const walletX = margin + priceWidth + gap;
    const walletWidth = right - walletX;
    const startX = margin + pad;
    const axisX = margin + priceWidth - pad;
    box(margin, chartsY, priceWidth, chartsHeight, surface, 14, line);
    box(walletX, chartsY, walletWidth, chartsHeight, surface, 14, line);
    text('Price & flow', startX, chartsY + 28, 23, ink, 600);
    text(groupLabels[group] + '  ·  Net USD', axisX, chartsY + 28, 16, group === 'all' ? muted : tones[group], 600, 'right');
    text('Wallet flow', walletX + pad, chartsY + 28, 23, ink, 600);
    text('Selected-pool closes · USD', startX, chartsY + 56, 16, muted, 500);
    text('Observed wallet flow · USD', startX, chartsY + 163, 16, muted, 500);

    const closes = candles.map((candle) => candle[4]);
    const high = Math.max(...closes), low = Math.min(...closes);
    const prices = closes.length ? [...new Set([high, low])].map((value) => priceAxis(value, high - low)) : [];
    const limit = flowLimit(timeline, snapshot.groups);
    const flows = series?.length ? (limit ? [amount(limit, true), amount(0), amount(-limit, true)] : [amount(0)]) : [];
    font(15, 500);
    const axisWidth = Math.max(52, ...[...prices, ...flows].map(measure)) + 12;
    const plotWidth = axisX - axisWidth - startX;
    const plotEnd = startX + plotWidth;
    const x = (time: number) => startX + Math.min(1, Math.max(0, (time - from) / (cutoff - from))) * plotWidth;
    const priceTop = chartsY + 75, priceBottom = chartsY + 145;
    const zero = chartsY + 214, flowHeight = 32;
    if (candles.length) {
      const y = (value: number) => high === low ? (priceTop + priceBottom) / 2
        : priceBottom - ((value - low) / (high - low)) * (priceBottom - priceTop);
      rule(startX, priceTop, plotEnd); rule(startX, priceBottom, plotEnd);
      let covered = from;
      const end = Math.min(cutoff, Date.parse(chart?.to ?? '') / 1000);
      for (const [open] of candles) {
        if (open > covered) hatch(x(covered), priceTop, x(open) - x(covered), priceBottom - priceTop);
        covered = open + cadence;
      }
      if (end > covered) hatch(x(covered), priceTop, x(end) - x(covered), priceBottom - priceTop);
      const stroke = chart?.coverage !== 'complete' || !chart.changePercent ? ink : polarity(chart.changePercent);
      let previous: number | undefined;
      ctx.strokeStyle = stroke; ctx.fillStyle = stroke; ctx.lineWidth = 2.5;
      ctx.beginPath();
      for (const [start, , , , close] of candles) {
        const closeAt = start + cadence;
        if (previous !== start) ctx.moveTo(x(closeAt), y(close));
        else ctx.lineTo(x(closeAt), y(close));
        previous = closeAt;
      }
      ctx.stroke(); ctx.lineWidth = 1;
      for (const [start, , , , close] of candles) {
        ctx.beginPath(); ctx.arc(x(start + cadence), y(close), 1.8, 0, Math.PI * 2); ctx.fill();
      }
      for (const [index, value] of prices.entries()) numeric(value, axisX, y(index === 0 ? high : low), 15, muted, 500);
    } else text('Completed price candles unavailable', startX, (priceTop + priceBottom) / 2, 17, muted);

    if (series?.length) {
      const bin = plotWidth / series.length;
      rule(startX, zero, plotEnd, '#99999e');
      for (const [i, [buy, sell]] of series.entries()) {
        const net = buy - sell;
        const height = limit ? Math.abs(net) / limit * flowHeight : 0;
        const left = startX + (i + .22) * bin;
        if (bucketUnknown(job, i)) hatch(left, zero - flowHeight, bin * .56, flowHeight * 2);
        else if (net) { ctx.fillStyle = polarity(net); ctx.fillRect(left, net > 0 ? zero - height : zero, bin * .56, height); }
      }
      flows.forEach((value, i) => numeric(value, axisX, flows.length === 1 ? zero : zero + (i - 1) * flowHeight, 15, muted, 500));
    } else text('Wallet flow timeline unavailable', startX, zero, 17, muted);

    const tick = (seconds: number) => new Date(seconds * 1000).toISOString().slice(11, 19);
    text(tick(from), startX, chartsY + 263, 15, muted);
    text(tick((from + cutoff) / 2), startX + plotWidth / 2, chartsY + 263, 15, muted, 500, 'center');
    text(tick(cutoff), plotEnd, chartsY + 263, 15, muted, 500, 'right');
    text('UTC', axisX, chartsY + 263, 15, muted, 500, 'right');

    const walletLeft = walletX + pad;
    const walletRight = right - pad;
    const walletBar = walletWidth - 2 * pad;
    const max = Math.max(0, ...rows.map(({ net }) => Math.abs(net)));
    if (!rows.length) text('Group totals unavailable', walletLeft, chartsY + 77, 17, muted);
    const rowStep = Math.min(51, 153 / Math.max(1, rows.length - 1));
    // Up to six rows: a compact row keeps the label, amount and bar without overlap.
    const compact = rows.length > 4;
    const [labelSize, barOffset, barHeight] = compact ? [15, 10, 5] : [17, 15, 7];
    rows.forEach(({ id, name, net }, index) => {
      const y = chartsY + 62 + index * rowStep;
      const center = walletLeft + walletBar / 2;
      box(walletLeft, y - 4, 7, 7, tones[id], 3.5);
      text(name, walletLeft + 14, y, labelSize, ink, 600);
      numeric(amount(net, true), walletRight, y, labelSize + 1, polarity(net));
      box(walletLeft, y + barOffset, walletBar, barHeight, soft, barHeight / 2);
      const bar = max ? walletBar / 2 * Math.abs(net) / max : 0;
      if (bar) box(net < 0 ? center - bar : center, y + barOffset, bar, barHeight, polarity(net), 2);
      ctx.fillStyle = '#99999e'; ctx.fillRect(center, y + barOffset - 2, 1, barHeight + 4);
    });
    if (cohorts.classified) text('Classified ' + share(cohorts.classified.buyShare) + ' buys / '
      + share(cohorts.classified.sellShare) + ' sells', walletLeft, chartsY + 261, 15, muted);

    const footerY = chartsY + chartsHeight + gap;
    const coverage = [
      partial && (materiallySampled(job) ? 'Sample only' : 'Partial swaps')
        + (job.result?.coverage.coveredShare != null ? ' · ' + Math.round(scope!.share * 100) + '% of ' + job.window + ' time' : ''),
      // Measured only (same pool, currency and candle bounds); otherwise the two volumes stay separate.
      scope?.poolShare != null && Math.round(scope.poolShare * 100) + '% of pool vol. observed',
      job.result?.coverage.minUsd ? 'Swaps ≥ $' + job.result.coverage.minUsd : null,
      marketVolume != null && 'Pool vol. ' + money(marketVolume),
      chart?.coverage === 'partial' && ('Partial price coverage ' + candles.length + '/' +
        Math.round((Date.parse(chart.to ?? '') - Date.parse(chart.from ?? '')) / 1000 / cadence) + ' candles'),
      whale?.status === 'partial' && 'Partial holder coverage',
      snapshot.saved ? 'Saved snapshot' : snapshot.stale && 'Stale snapshot',
      snapshot.valuation?.kind === 'fdv' && 'Mcap* = FDV, not verified market cap',
    ].filter(Boolean).join('  ·  ');
    const holder = whale?.status === 'partial' ? 'Holder sample ' + utc(whale.capturedAt) +
      (whaleAfterCutoff(job) ? ' · After swap cutoff' : '') : '';
    footer(footerY, [coverage, [snapshot.limitation, holder].filter(Boolean).join('  ·  ')].filter(Boolean));
  }

  if ('holder' in snapshot) drawHolder(snapshot);
  else drawFlow(snapshot);

  return await new Promise<Blob>((resolve, reject) => canvas.toBlob(
    (blob) => blob ? resolve(blob) : reject(new Error('PNG encoding failed')), 'image/png'));
}
