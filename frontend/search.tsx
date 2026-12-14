import { useId, useState, type FormEvent } from 'react';
import { mintAddress } from '../supabase/functions/_shared/mint.ts';

export function TokenSearch({ open, placement }: { open: (mint: string) => void; placement: 'nav' | 'home' }) {
  const errorId = useId();
  const [error, setError] = useState('');

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const input = form.elements.namedItem('mint') as HTMLInputElement;
    const mint = input.value.trim();
    if (!mintAddress(mint)) {
      setError('Enter a valid Solana token address.');
      input.focus();
      return;
    }
    setError('');
    form.reset();
    open(mint);
  }

  return <div className={'search-block ' + placement + '-search'}>
    <form className="search" role="search" aria-label="Token search" onSubmit={submit}>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" aria-hidden="true">
        <circle cx="10.8" cy="10.8" r="6.5" /><path d="m16 16 5 5" />
      </svg>
      <input name="mint" placeholder="Paste a Solana token address" aria-label="Solana token address"
        aria-invalid={!!error} aria-describedby={errorId} autoComplete="off" spellCheck={false}
        onChange={() => setError('')} />
      <button className="primary" type="submit">Scan
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
          <path d="M3.5 8h9m-3.5-3.5L12.5 8 9 11.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
    </form>
    <div className="search-error" id={errorId} role="status">{error}</div>
  </div>;
}
