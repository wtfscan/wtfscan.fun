import { defineConfig, mergeConfig, type Plugin } from 'vite';
import base from '../vite.config.ts';
import { demoHolder, demoScans } from './demo-fixtures.ts';
import { comparisonMint, events, fixtureJob, metadata, mint, timelineFixtureJob, timelineMint, truncatedMint } from './fixtures.ts';
import { publicWindows } from '../supabase/functions/_shared/public-windows.ts';

const reviewFixtures = (demo: boolean): Plugin => ({
  name: 'local-review-fixtures',
  apply: 'serve',
  configureServer(server) {
    server.middlewares.use((incoming, response, next) => {
      const url = new URL(incoming.url ?? '/', 'http://localhost');
      if (!url.pathname.startsWith('/fixtures/')) return next();
      const send = (data: unknown, status = 200, retry?: string) => {
        response.statusCode = status;
        response.setHeader('Content-Type', 'application/json');
        if (retry) response.setHeader('Retry-After', retry);
        response.end(JSON.stringify(data));
      };
      if (url.pathname === '/fixtures/holder-intelligence') return send(demo && url.searchParams.get('mint') === timelineMint ? demoHolder : { status: 'unavailable' });
      const search = url.searchParams;
      if (url.pathname === '/fixtures/feed/recent') return send({ analyses: demo ? demoScans : [] });
      if (url.pathname === '/fixtures/feed/snapshot') {
        const event = events.find(({ id }) => String(id) === search.get('event'));
        return event ? send({ kind: 'event', event, publishedAt: event.timestamp, drained: false }) : send({ error: 'snapshot_unavailable' }, 404);
      }
      if (url.pathname === '/fixtures/feed') {
        const filter = search.get('filter') ?? 'all';
        const limit = Number(search.get('limit') ?? 5);
        const page = filter === 'all' ? events : events.filter(({ direction }) => direction === filter);
        const offset = Number(search.get('cursor') ?? 0);
        return send({ events: page.slice(offset, offset + limit), nextCursor: offset + limit < page.length ? String(offset + limit) : null });
      }
      const poll = url.pathname.split('/jobs/')[1]?.match(/^fixture-(.+)-(5M|15M|1H|4H|24H)$/);
      const address = poll?.[1] ?? url.pathname.split('/tokens/')[1] ?? search.get('mint') ?? mint;
      const window = publicWindows.find((period) => period === (poll?.[2] ?? search.get('window'))) ?? '15M';
      if (address === timelineMint || address === truncatedMint || address === comparisonMint) {
        const job = timelineFixtureJob(address, window);
        if (url.pathname.endsWith('/context')) return send({ mint: address, window: '24H', metadata: job.metadata });
        if (url.pathname.includes('/tokens/')) return send({ mint: address, window, metadata: job.metadata, chart: job.chart });
        return send(job);
      }
      if (url.pathname.endsWith('/context')) return send({ mint: address, window: '1H', metadata: metadata(address) });
      if (url.pathname.includes('/tokens/')) return send({ mint: address, window, metadata: metadata(address), chart: fixtureJob(address, window).chart });
      if (poll) return send(fixtureJob(address, window));
      if (url.pathname === '/fixtures/analysis' && incoming.method === 'POST') {
        return window === '4H' ? send(fixtureJob(address, window, 'initial-ready'), 202, '5') : send(fixtureJob(address, window));
      }
      return send({ error: 'not_found' }, 404);
    });
  },
});

export default defineConfig(({ mode }) => mergeConfig(base, {
  define: { 'import.meta.env.VITE_WTFSCAN_API_BASE': JSON.stringify('/fixtures') },
  plugins: [reviewFixtures(mode === 'demo')],
  server: { host: '127.0.0.1', port: Number(process.env.WTFSCAN_REVIEW_PORT ?? 4182), strictPort: true },
}));
