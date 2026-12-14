import { DataAttribution, holderSolanaCredit } from './attribution.tsx';
import { useEffect, useRef, useState } from 'react';
import { renderShareCard, type HolderShareSnapshot, type ShareSnapshot } from './share-card.ts';

export function ShareIcon() {
  return <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6"
    strokeLinecap="round" strokeLinejoin="round"><path d="M10 13V2m-3 3 3-3 3 3M6 7H3v10h14V7h-3" /></svg>;
}

export type IntelligenceModule = 'flow' | 'holder';
const modules = { flow: 'Flow Intelligence', holder: 'Holder Intelligence' } as const;
type Preview = { blob: Blob; url: string } | { failed: true };

function useShareImage(snapshot?: ShareSnapshot | HolderShareSnapshot) {
  const [result, setResult] = useState<Preview>();
  useEffect(() => {
    if (!snapshot) return;
    let active = true;
    let url: string | undefined;
    renderShareCard(snapshot).then((blob) => {
      if (!active) return;
      url = URL.createObjectURL(blob);
      setResult({ blob, url });
    }).catch(() => { if (active) setResult({ failed: true }); });
    return () => {
      active = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [snapshot]);
  return result;
}

export type ShareSelection = {
  flow?: ShareSnapshot; holder?: HolderShareSnapshot; name: string; symbol?: string | null;
  link: string; saved: boolean; initialModule: IntelligenceModule;
};

export function ShareDialog({ snapshot, holderLoading, close }: { snapshot: ShareSelection; holderLoading: boolean; close(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [selected, setSelected] = useState(snapshot.initialModule);
  const [notices, setNotices] = useState<Partial<Record<IntelligenceModule, string>>>({});
  // Each module is prepared once. Preview, clipboard and download share its Blob.
  const flowImage = useShareImage(snapshot.flow);
  const holderImage = useShareImage(snapshot.holder);
  const result = selected === 'flow' ? flowImage : holderImage;
  const image = result && 'blob' in result ? result : undefined;
  const failed = result && 'failed' in result;
  const ready = selected === 'flow' ? !!snapshot.flow : !!snapshot.holder;
  const loading = ready ? !result : selected === 'holder' && holderLoading;
  const clipboardImage = typeof ClipboardItem !== 'undefined' && !!navigator.clipboard?.write
    && (typeof ClipboardItem.supports !== 'function' || ClipboardItem.supports('image/png'));
  const link = snapshot.link + (selected === 'holder' ? '#holder-intelligence' : '');
  const fileToken = (snapshot.symbol || snapshot.name).replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || 'token';
  const suffix = selected === 'holder' ? 'holders-' + snapshot.holder?.holder.capturedAt.slice(0, 10)
    : snapshot.flow?.job.window + '-' + snapshot.flow?.job.cutoff.slice(0, 10);
  const filename = 'wtfscan-' + fileToken + '-' + suffix + '.png';
  const linkLabel = selected === 'holder' ? 'Holder Intelligence link' : snapshot.saved ? 'Saved snapshot link' : 'Live analysis link';

  useEffect(() => {
    const element = dialog.current!;
    const trigger = document.activeElement;
    element.showModal();
    return () => {
      element.close();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus();
    };
  }, []);

  function announce(message: string) {
    setNotices(previous => ({ ...previous, [selected]: message }));
  }
  async function copyImage() {
    if (!image) return;
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': image.blob })]);
      announce('Image copied.');
    } catch {
      announce('Image could not be copied. Use Download PNG.');
    }
  }
  async function copyLink() {
    try {
      await navigator.clipboard.writeText(link);
      announce('Link copied.');
    } catch {
      announce('Copy failed. Select the link to copy it manually.');
    }
  }

  return <dialog className="share-dialog" ref={dialog} onClose={close} aria-labelledby="share-title">
    <header>
      <h2 id="share-title">Share analysis</h2>
      <button autoFocus type="button" className="outline" onClick={close}>Close</button>
    </header>
    <div className="share-modules" role="group" aria-label="Intelligence to share">
      {(['flow', 'holder'] as const).map(module => <button key={module} type="button" className="outline"
        aria-pressed={selected === module} onClick={() => setSelected(module)}>{modules[module]}</button>)}
    </div>
    <div className="share-preview" aria-busy={loading}>
      {image ? <img src={image.url} alt={'WTFscan ' + modules[selected] + ' share card preview'} />
        : failed ? <p role="alert">Image generation failed. You can still copy the link.</p>
          : <p role="status">{loading ? ready ? 'Generating PNG…' : 'Collecting holder data…'
            : modules[selected] + ' is unavailable for sharing.'}</p>}
    </div>
    {image && <div className="data-credit share-credit">
      <DataAttribution />{selected === 'holder' && <> · {holderSolanaCredit}</>}
    </div>}
    <div className="share-buttons">
      <button type="button" className="primary" onClick={copyImage} disabled={!image || !clipboardImage}><ShareIcon /> Copy image</button>
      <button type="button" className="outline" onClick={copyLink}>Copy link</button>
      {image ? <a className="outline" href={image.url} download={filename} onClick={() => announce('PNG download started.')}>Download PNG</a>
        : <button type="button" className="outline" disabled>Download PNG</button>}
    </div>
    {!clipboardImage && <p className="small muted">Image copying is unavailable in this browser. Use Download PNG.</p>}
    <label className="share-link">{linkLabel}
      <input readOnly value={link} onFocus={(event) => event.currentTarget.select()} />
    </label>
    <p className="small muted">{selected === 'holder'
      ? (snapshot.saved ? 'Opens Holder Intelligence with its latest retained result and keeps the saved Flow snapshot.' : 'Opens Holder Intelligence with its latest retained result.')
      : snapshot.saved ? 'This link opens the saved snapshot without starting a scan.' : 'Opening this link may start a fresh scan.'}</p>
    <p className="share-feedback" role="status">{notices[selected]}</p>
  </dialog>;
}
