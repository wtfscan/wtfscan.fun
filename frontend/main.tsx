import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { mintAddress } from '../supabase/functions/_shared/mint.ts';
import { publicWindows, type PublicWindow } from '../supabase/functions/_shared/public-windows.ts';
import { localFixtures, type FeedEvent } from './api.ts';
import { Home, tokenUrl, type OpenToken } from './home.tsx';
import { TokenSearch } from './search.tsx';
import { Coverage, Token } from './token.tsx';
import { MethodDialog, TipLayer } from './ui.tsx';
import { HistoricalNote, SavedToken, snapshotQuery, snapshotRef, type SnapshotRef } from './snapshot.tsx';
import darkWordmark from './assets/wordmark-dark.png';
import lightWordmark from './assets/wordmark-light.png';
import './styles.css';

function locationRoute() {
  const path = location.pathname.replace(/\/$/, '');
  const mint = path.match(/^\/token\/([^/]+)$/)?.[1];
  const query = new URLSearchParams(location.search).get('window');
  const window = publicWindows.find((period) => period === query) ?? null;
  const event = history.state?.event as FeedEvent | undefined;
  return { path, mint, window, event: event?.token.mint === mint ? event : undefined,
    snapshot: snapshotRef(new URLSearchParams(location.search)), from: snapshotRef(new URLSearchParams(location.search), 'from-') };
}


function App() {
  const [route, setRoute] = useState(locationRoute);
  const [theme, setTheme] = useState(document.documentElement.dataset.theme ?? 'light');
  const tokenMint = mintAddress(route.mint) ? route.mint : null;
  useEffect(() => {
    function restore() { setRoute(locationRoute()); }
    addEventListener('popstate', restore);
    return () => removeEventListener('popstate', restore);
  }, []);
  const dark = theme === 'dark';

  function navigate(path: string, replace = false, event?: FeedEvent) {
    if (replace) history.replaceState({ event }, '', path);
    else history.pushState({ event }, '', path);
    setRoute(locationRoute());
    if (!replace) window.scrollTo(0, 0);
  }
  const fromQuery = (ref: SnapshotRef | null) => ref ? '&' + snapshotQuery(ref).replace(/^/, 'from-') : '';
  function setWindow(period: PublicWindow) {
    if (route.mint && route.window !== period) navigate(tokenUrl(route.mint, period) + fromQuery(route.from), true, route.event);
  }
  function scanLive(period: PublicWindow) {
    if (route.mint) navigate(tokenUrl(route.mint, period) + fromQuery(route.snapshot));
  }
  function viewSnapshot() {
    if (route.mint && route.from) navigate(tokenUrl(route.mint, route.window ?? '15M') + '&' + snapshotQuery(route.from));
  }
  const open: OpenToken = (mint, period, event, snapshot) =>
    navigate(tokenUrl(mint, period, snapshot), false, event);
  function methodology() {
    const dialog = document.querySelector<HTMLDialogElement>('dialog#method');
    if (dialog && !dialog.open) dialog.showModal();
  }
  function toggleTheme() {
    const next = dark ? 'light' : 'dark';
    // A theme change is instant: hover transitions would otherwise fade every color through the switch.
    const root = document.documentElement;
    root.classList.add('theme-switching');
    root.dataset.theme = next;
    requestAnimationFrame(() => requestAnimationFrame(() => root.classList.remove('theme-switching')));
    try { localStorage.setItem('wtfscan-theme', next); } catch { /* Preference only lasts this session. */ }
    setTheme(next);
  }

  return <>
    <header className={'header' + (!tokenMint ? ' header-home' : '')}><div className="shell">
      <a href="/" className="brand" aria-label="WTFscan home" onClick={(event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        navigate('/');
      }}><img src={dark ? darkWordmark : lightWordmark} alt="" width={480} height={150} /></a>
      {tokenMint && <TokenSearch open={open} placement="nav" />}
      <nav className="nav" aria-label="Main navigation">
        <button type="button" className="navlink methodnav" onClick={methodology}>Methodology</button>
        <a className="theme social" href={xUrl} target="_blank" rel="noopener noreferrer" aria-label="WTFscan on X (opens in a new tab)" title="@wtfscan on X"><XIcon /></a>
        <button type="button" className="theme" onClick={toggleTheme} aria-label={dark ? 'Switch to light theme' : 'Switch to dark theme'}
          title={dark ? 'Switch to light theme' : 'Switch to dark theme'}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            {dark ? <><circle cx="12" cy="12" r="4" /><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M19 5l-1.5 1.5M6.5 17.5 5 19" /></>
              : <path d="M20.9 13.3A9 9 0 0 1 10.7 3.1 9 9 0 1 0 20.9 13.3Z" />}
          </svg>
        </button>
      </nav>
    </div></header>
    <main className="shell">
      {tokenMint && route.snapshot ? <SavedToken key={tokenMint + snapshotQuery(route.snapshot)} mint={tokenMint}
        window={route.window} snapshot={route.snapshot} scanLive={scanLive} />
        : tokenMint ? <>
          {route.from && <HistoricalNote mint={tokenMint} from={route.from} back={viewSnapshot} />}
          <Token key={tokenMint} mint={tokenMint} window={route.window} event={route.event} select={setWindow} resolve={setWindow} />
        </>
        : <>
          {route.path && <div className="feed-message" role="status">{route.mint ? 'Invalid Solana token address.' : 'Page not found.'}</div>}
          <Home open={open} />
          <MethodDialog><Coverage /></MethodDialog>
        </>}
      <footer className="footer"><span>© WTFscan{localFixtures && ' · Local test fixtures'}</span><span className="footer-links">
        <a href={xUrl} target="_blank" rel="noopener noreferrer" aria-label="@wtfscan on X (opens in a new tab)"><XIcon />@wtfscan</a>
        <span>wtfscan.fun</span></span></footer>
      <TipLayer />
    </main>
  </>;
}

const xUrl = 'https://x.com/wtfscan';
function XIcon() {
  return <svg className="x-icon" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
  </svg>;
}

createRoot(document.getElementById('root')!).render(<App />);
