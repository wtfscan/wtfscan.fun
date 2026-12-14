import { describe, expect, it } from 'vitest';
import { fixtureJob, mint } from '../tests/fixtures.ts';
import { analysisProgress } from './display.ts';
import { tokenInitial } from './ui.tsx';

describe('analysis progress', () => {
  const complete = fixtureJob(mint, '15M');
  const initial = fixtureJob(mint, '15M', 'initial-ready');
  const base = { busy: false, refreshing: false };

  it('follows the actual lifecycle without stages or estimates', () => {
    expect(analysisProgress({ ...base, busy: true })).toEqual({ tone: 'running', label: 'Digging through the wallets…' });
    expect(analysisProgress({ ...base, busy: true, job: initial, attempt: initial })).toEqual({ tone: 'running',
      label: "Finding out who's behind the trades…", detail: 'Initial results are ready. Wallet classification is still in progress.' });
    expect(analysisProgress({ ...base, job: complete, attempt: complete })).toEqual({ tone: 'complete', label: 'Scan complete' });
    for (const state of ['running', 'initial-ready', 'complete', 'partial', 'failed'] as const) {
      const { label, detail = '' } = analysisProgress({ ...base, busy: state === 'running' || state === 'initial-ready',
        job: state === 'running' ? undefined : { ...complete, state }, attempt: { ...complete, state } });
      expect(label + detail).not.toMatch(/\d+\s*%|step|stage|remaining|estimat/i);
    }
  });
  it('labels partial, interrupted, failed and refreshing states accurately', () => {
    expect(analysisProgress({ ...base, job: { ...complete, state: 'partial', issue: 'partial_trade_coverage' } }).label)
      .toBe('Scan complete · Partial coverage');
    expect(analysisProgress({ ...base, job: { ...complete, state: 'partial', issue: 'worker_interrupted' } }))
      .toMatchObject({ tone: 'partial', label: 'Analysis interrupted · Partial result' });
    expect(analysisProgress({ ...base, error: 'The scan could not finish. Try again.' }))
      .toEqual({ tone: 'failed', label: 'Analysis failed' });
    expect(analysisProgress({ ...base, job: complete, error: 'x' })).toMatchObject({ tone: 'failed', label: 'Analysis interrupted' });
    expect(analysisProgress({ ...base, job: initial })).toMatchObject({ tone: 'failed', label: 'Analysis interrupted' });
    expect(analysisProgress({ busy: true, refreshing: true, job: complete, attempt: { ...complete, state: 'running' } }))
      .toEqual({ tone: 'running', label: 'Refreshing analysis…', detail: 'Showing the previous snapshot from ' + complete.cutoff.slice(11, 19) + ' UTC.' });
  });
  it('flags delayed Early Buyers verification on a finished snapshot', () => {
    const job = { ...complete, enrichment: { ...complete.enrichment!, earlyBuyers: { status: 'pending' as const } } };
    expect(analysisProgress({ ...base, job }).label).toBe('Scan complete · Early Buyers pending');
  });
});

describe('token avatar initials', () => {
  it('never renders an empty placeholder', () => {
    expect(tokenInitial('Pistacio')).toBe('P');
    expect(tokenInitial('$wif')).toBe('W');
    expect(tokenInitial('')).toBe('?');
    expect(tokenInitial(null)).toBe('?');
    expect(tokenInitial('  🐸 frog')).toBe('F');
  });
});
