export type Fields = Record<string, unknown>;
export type Query = Record<string, string | number | boolean | undefined>;
export type Get = (label: string, path: string, query?: Query) => Promise<Fields | undefined>;

export const fields = (value: unknown): Fields =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {};
export const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
export const text = (value: unknown) => typeof value === 'string' && value.trim() ? value : null;
export function number(value: unknown) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}
export const attrs = (row: unknown) => fields(fields(row).attributes);

const base = 'https://pro-api.coingecko.com/api/v3';
const authCodes = [10002, 10010, 10011];

function retryDelay(header: string | null) {
  if (header === null) return 1_000;
  const seconds = number(header);
  const delay = seconds === null ? Date.parse(header) - Date.now() : seconds * 1_000;
  return Number.isFinite(delay) ? Math.max(1_000, delay) : 1_000;
}

export function client(
  key: string,
  spent: number,
  recordAttempt: (endpoint: string, path: string) => Promise<boolean | void>,
  request = fetch,
  { maxAttempts = 150, spacingMs = 500, maxRetryDelayMs = 30_000, stopOnReservationDenied = true } = {},
) {
  const attempts: { endpoint: string; status: number | null; ms: number; error?: string }[] = [];
  let stop: string | null = null;
  let spacing = spacingMs;
  let nextRequest = 0;
  let creditsRemaining = Infinity;
  let attemptsStarted = 0;
  let attemptLimit = maxAttempts;
  let startQueue = Promise.resolve();

  // Serialize request starts so concurrent workers share pacing and attempt reservations.
  function reserveAttempt(endpoint: string, path: string) {
    const reservation = startQueue.then(async () => {
      while (!stop && nextRequest > Date.now()) {
        await new Promise<void>((resolve) => setTimeout(resolve, nextRequest - Date.now()));
      }
      if (stop) return false;
      if (creditsRemaining <= 0) { stop = 'reported_quota_exhausted'; return false; }
      if (spent + attemptsStarted >= attemptLimit) { stop = 'attempt_budget_exhausted'; return false; }
      if (creditsRemaining <= attemptsStarted - attempts.length) return false;
      if (await recordAttempt(endpoint, path) === false) {
        if (stopOnReservationDenied) stop = 'shared_attempt_budget_exhausted';
        return false;
      }
      attemptsStarted++;
      nextRequest = Math.max(nextRequest, Date.now() + spacing);
      return true;
    });
    startQueue = reservation.then(() => {}, () => {});
    return reservation;
  }

  const get: Get = async (endpoint, path, query = {}) => {
    const url = new URL(base + path);
    for (const [name, value] of Object.entries(query)) {
      if (value !== undefined) url.searchParams.set(name, String(value));
    }

    for (let retry = 0; retry <= 1; retry++) {
      if (!await reserveAttempt(endpoint, path)) return;
      const start = performance.now();
      let status: number | null = null;
      let body: unknown;
      let retryAfter: string | null = null;
      let error: string | undefined;
      const signal = AbortSignal.timeout(10_000);
      try {
        const response = await request(url, {
          headers: { 'x-cg-pro-api-key': key, accept: 'application/json' },
          redirect: 'error',
          signal,
        });
        status = response.status;
        retryAfter = response.headers.get('retry-after');
        try {
          body = await response.json();
        } catch {
          if (status === 200) error = signal.aborted ? 'response_body_timeout' : 'invalid_json';
        }
      } catch {
        error = 'network_or_timeout';
      }

      const providerStatus = fields(fields(body).status);
      const code = number(providerStatus.error_code ?? fields(body).error_code);
      if (code === 10005) error = 'plan_restricted';
      else if (status === 401 || (code !== null && authCodes.includes(code))) {
        error = stop = 'authentication';
      } else if (status === 403 && path === '/key') {
        error = stop = 'account_access_forbidden';
      } else if (status === 402) {
        error = stop = 'payment_or_quota';
      } else if (status !== 200) {
        error ??= 'http_error';
      } else if (body === null || typeof body !== 'object') {
        error ??= 'unexpected_response';
      }

      attempts.push({ endpoint, status, ms: Math.round(performance.now() - start), error });
      if (status === 200) creditsRemaining--;
      if (!error) return Array.isArray(body) ? { data: body } : fields(body);
      if (stop || error === 'plan_restricted') return;

      const transient = error === 'response_body_timeout' || status === null || status === 408 || status === 429 || status >= 500;
      if (!transient || retry === 1) {
        if (status === 429 || status === null) stop = status === 429 ? 'persistent_rate_or_quota' : 'persistent_network';
        return;
      }
      const delay = retryDelay(retryAfter);
      if (delay > maxRetryDelayMs) {
        stop = 'retry_after_exceeds_probe_wait';
        return;
      }
      nextRequest = Math.max(nextRequest, Date.now() + delay);
    }
  };

  return {
    get,
    remainingAttempts: () => stop ? 0 : Math.max(0, attemptLimit - spent - attemptsStarted),
    limitAttempts: (limit: number) => { attemptLimit = Math.min(limit, attemptLimit); },
    setRateLimit(requestsPerMinute: number) {
      if (requestsPerMinute > 0) {
        spacing = Math.max(spacing, Math.ceil(60_000 / requestsPerMinute));
        nextRequest = Math.max(nextRequest, Date.now() + spacing);
      }
    },
    setRemainingCredits(credits: number) {
      creditsRemaining = credits;
    },
    report() {
      const latencies = attempts.map(({ ms }) => ms).sort((a, b) => a - b);
      return {
        attempted: attempts.length,
        totalM0Attempts: spent + attempts.length,
        maxM0Attempts: maxAttempts,
        estimatedCredits: attempts.filter(({ status }) => status === 200).length,
        latencyMs: {
          p50: latencies[Math.ceil(latencies.length * 0.5) - 1] ?? null,
          p95: latencies[Math.ceil(latencies.length * 0.95) - 1] ?? null,
        },
        stop,
        attempts,
      };
    },
  };
}

export const pageSize = 300;
export type PageResult = { rows: unknown[]; pages: number; nextCursor?: string;
  termination: 'last_page' | 'page_cap' | 'request_failed' | 'missing_data' | 'missing_cursor' | 'repeated_cursor' | 'row_limit' };
export async function paginate(get: Get, label: string, path: string, query: Query, maxPages: number,
  continuation?: { cursor?: string; rowLimit?: number }): Promise<PageResult> {
  const rows: unknown[] = [];
  let cursor = continuation?.cursor;
  const seen = new Set<string>(cursor ? [cursor] : []);
  let pages = 0;
  let termination: PageResult['termination'] = 'page_cap';
  while (pages < maxPages) {
    const body = await get(label, path, { ...query, per_page: pageSize, cursor });
    if (!body) { termination = 'request_failed'; break; }
    if (!Array.isArray(body.data)) { termination = 'missing_data'; break; }
    if (continuation?.rowLimit !== undefined && rows.length + body.data.length > continuation.rowLimit) {
      termination = 'row_limit';
      break;
    }
    rows.push(...body.data);
    pages++;
    const next = fields(body.meta).next_cursor;
    if (next === null) { termination = 'last_page'; break; }
    if (typeof next !== 'string' || !next) { termination = 'missing_cursor'; break; }
    if (seen.has(next)) { termination = 'repeated_cursor'; break; }
    seen.add(next);
    cursor = next;
  }
  return { rows, pages, termination, ...(continuation && termination === 'page_cap' && { nextCursor: cursor }) };
}
