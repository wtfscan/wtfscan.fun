import { useEffect, useLayoutEffect, useRef, useState, type SyntheticEvent } from 'react';
import { createPortal } from 'react-dom';
import { geckoTerminalImage, tokenImageUrl } from '../supabase/functions/_shared/token-image.ts';
import { apiBase } from './api.ts';

export function Skeleton({ className = '' }: { className?: string }) {
  return <span className={'skeleton ' + className} aria-hidden="true" />;
}

export function tokenInitial(name: string | null | undefined) {
  return (name ?? '').replace(/^\$+/, '').match(/[\p{L}\p{N}]/u)?.[0]?.toUpperCase() ?? '?';
}

/** True when a readable image is fully transparent. Unreadable (non-CORS) images are assumed visible. */
export function transparentImage(image: HTMLImageElement) {
  try {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 8;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return false;
    ctx.drawImage(image, 0, 0, 8, 8);
    const pixels = ctx.getImageData(0, 0, 8, 8).data;
    for (let i = 3; i < pixels.length; i += 4) if (pixels[i]) return false;
    return true;
  } catch {
    return false;
  }
}

export function TokenImage({ name, url, fallbackUrl, exportMint, lazy }: {
  name: string | null | undefined; url?: string | null; fallbackUrl?: string | null; exportMint?: string; lazy?: boolean;
}) {
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set());
  const [loaded, setLoaded] = useState<string | null>(null);
  const sources = [url, fallbackUrl].flatMap((value) => {
    const source = tokenImageUrl(value);
    if (!source) return [];
    return exportMint && geckoTerminalImage(source)
      ? [apiBase + '/feed/image?mint=' + encodeURIComponent(exportMint), source] : [source];
  });
  const src = sources.find((source) => !failed.has(source));
  const cors = Boolean(exportMint && src && !geckoTerminalImage(src) && !failed.has('cors:' + src));
  const key = src && src + (cors ? ':cors' : '');
  const shown = Boolean(key && loaded === key);
  const fail = () => setFailed((previous) => new Set([...previous, cors ? 'cors:' + src : src!]));
  const load = ({ currentTarget }: SyntheticEvent<HTMLImageElement>) => {
    if (!currentTarget.naturalWidth || !currentTarget.naturalHeight || transparentImage(currentTarget)) {
      setFailed((previous) => new Set([...previous, src!]));
    } else setLoaded(key!);
  };
  return <span className={'coin coin-frame' + (shown ? '' : ' coin-fallback')}>
    <span className="coin-initial" aria-hidden="true">{tokenInitial(name)}</span>
    {src && <img key={key} className="coin" data-loaded={shown || undefined}
      crossOrigin={cors ? 'anonymous' : undefined} src={src} alt="" width={36} height={36}
      loading={lazy ? 'lazy' : undefined} decoding="async" referrerPolicy="no-referrer"
      onLoad={load} onError={fail} />}
  </span>;
}

export function Options<T extends string>({
  label, value, options, select, periods = false,
}: {
  label: string; value: T | null; options: ReadonlyArray<readonly [T, string]>;
  select: (value: T) => void; periods?: boolean;
}) {
  return <div className={periods ? 'periods' : 'filters'} role="group" aria-label={label}>
    {options.map(([id, text]) => <button key={id} type="button" aria-pressed={id === value}
      className={(periods ? 'period' : 'tab') + (id === value ? ' active' : '')}
      onClick={() => select(id)}>{text}</button>)}
  </div>;
}

/** Compact lifecycle mark: spinner (Scanning), check (ready), "0" (verified zero), neutral dash (unavailable or failed). */
/** With `id`, the status text describes its control (aria-describedby) instead of joining the control's name. */
export function StatusMark({ state, note, label, id }: { state: import('./display.ts').GroupState; note: string; label?: boolean; id?: string }) {
  const text = state === 'pending' ? 'Scanning' : state === 'ready' ? 'Ready' : state === 'zero' ? 'No activity'
    : state === 'failed' ? 'Unavailable' : 'Unavailable';
  return <span className="status-mark" data-state={state} data-tip={note}>
    {id ? <span id={id} hidden>{text}: {note}</span> : <span className="sr-only">{text}: {note}</span>}
    {state === 'pending' ? <i aria-hidden="true" /> : state === 'ready'
      ? <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
        <path d="m3.5 8.5 3 3 6-7" strokeLinecap="round" strokeLinejoin="round" /></svg>
      : <b aria-hidden="true">{state === 'zero' ? '0' : '–'}</b>}
    {label && (state === 'pending' || state === 'zero') && <span aria-hidden="true">{state === 'pending' ? 'Scanning' : 'None'}</span>}
  </span>;
}

/** Small accessible info icon: the qualification is in its accessible name and a hover/focus tooltip. */
export function InfoTip({ text }: { text: string }) {
  return <button type="button" className="info-tip" aria-label={text} data-tip={text}>
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
      <circle cx="8" cy="8" r="6.2" /><path d="M8 7.3v3.6M8 5.1v.1" strokeLinecap="round" /></svg>
  </button>;
}

/** The methodology and per-analysis coverage details live in one popover opened from the header's Methodology link. */
export function MethodDialog({ children }: { children: import('react').ReactNode }) {
  return <dialog className="method" id="method" aria-labelledby="method-title" onClick={(event) => {
    if (event.target === event.currentTarget) event.currentTarget.close();
  }}>
    <div className="method-head"><h2 id="method-title">Data coverage &amp; methodology</h2>
      <button type="button" className="method-close" aria-label="Close methodology" autoFocus
        onClick={(event) => event.currentTarget.closest('dialog')?.close()}>×</button></div>
    <div className="method-body">{children}</div>
  </dialog>;
}

const glyphs = {
  refresh: 'M13 8a5 5 0 1 1-1.46-3.54M13 2.5v3h-3',
  clock: 'M8 3a5 5 0 1 0 0 10A5 5 0 0 0 8 3Zm0 2.25V8l1.75 1.25',
  copy: 'M5.5 5.5V3.75c0-.41.34-.75.75-.75h6c.41 0 .75.34.75.75v6c0 .41-.34.75-.75.75H10.5M3.75 5.5h6c.41 0 .75.34.75.75v6c0 .41-.34.75-.75.75h-6A.75.75 0 0 1 3 12.25v-6c0-.41.34-.75.75-.75Z',
} as const;

/** One line icon set for inline controls: 16px box, 1.5 stroke, text color. */
export function Glyph({ name }: { name: keyof typeof glyphs }) {
  return <svg className="glyph" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={glyphs[name]} /></svg>;
}

/**
 * One tooltip for every [data-tip] trigger (info icons, scope chips, status marks), rendered in <body> at the trigger's
 * viewport position. Triggers sit inside scrolling tab strips and sticky headers, whose overflow and stacking would clip
 * an in-place tooltip. The trigger's accessible name or hidden status text already carries the same words.
 */
export function TipLayer() {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const tip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const triggerOf = (target: EventTarget | null) => {
      if (!(target instanceof Element)) return null;
      const own = target.closest<HTMLElement>('[data-tip]');
      if (own) return own;
      // A focused cohort tab shows its status mark's note.
      return target.matches('button') ? target.querySelector<HTMLElement>(':scope .status-mark[data-tip]') : null;
    };
    let touched: HTMLElement | null = null;
    const over = (event: PointerEvent) => { if (event.pointerType !== 'touch') setAnchor(triggerOf(event.target)); };
    const out = (event: PointerEvent) => {
      if (event.pointerType === 'touch' || triggerOf(event.relatedTarget)) return;
      setAnchor((current) => current && current === document.activeElement?.closest('[data-tip]') ? current : null);
    };
    // Touch: a tap shows the note and a tap elsewhere (or the same trigger again) hides it.
    const down = (event: PointerEvent) => {
      if (event.pointerType !== 'touch') return;
      const next = triggerOf(event.target);
      touched = next && next !== touched ? next : null;
      setAnchor(touched);
    };
    const focus = (event: FocusEvent) => { const next = triggerOf(event.target); if (next || !touched) setAnchor(next); };
    const blur = (event: FocusEvent) => { if (!triggerOf(event.relatedTarget) && !touched) setAnchor(null); };
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') { touched = null; setAnchor(null); } };
    addEventListener('pointerover', over);
    addEventListener('pointerout', out);
    addEventListener('pointerdown', down);
    addEventListener('focusin', focus);
    addEventListener('focusout', blur);
    addEventListener('keydown', key);
    return () => {
      removeEventListener('pointerover', over);
      removeEventListener('pointerout', out);
      removeEventListener('pointerdown', down);
      removeEventListener('focusin', focus);
      removeEventListener('focusout', blur);
      removeEventListener('keydown', key);
    };
  }, []);
  useLayoutEffect(() => {
    const node = tip.current;
    if (!anchor || !node) return;
    let frame = 0;
    const place = () => {
      frame = 0;
      if (!anchor.isConnected) { setAnchor(null); return; }
      const box = anchor.getBoundingClientRect();
      const width = node.offsetWidth, height = node.offsetHeight, gap = 8, edge = 8;
      const room = document.documentElement.clientWidth;
      const above = box.top - gap - height;
      const below = box.bottom + gap;
      const top = above >= edge || below + height > innerHeight - edge ? Math.max(edge, above) : below;
      const left = Math.min(Math.max(edge, box.left + box.width / 2 - width / 2), room - width - edge);
      node.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
      node.dataset.side = top === below ? 'below' : 'above';
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(place); };
    place();
    addEventListener('scroll', schedule, { capture: true, passive: true });
    addEventListener('resize', schedule);
    return () => {
      removeEventListener('scroll', schedule, { capture: true });
      removeEventListener('resize', schedule);
      cancelAnimationFrame(frame);
    };
  }, [anchor]);
  const text = anchor?.dataset.tip;
  return text ? createPortal(<div ref={tip} className="tip-layer" aria-hidden="true">{text}</div>, document.body) : null;
}
