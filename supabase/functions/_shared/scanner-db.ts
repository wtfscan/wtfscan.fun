export function databaseConfig(env: (key: string) => string | undefined) {
  const secrets = env('SUPABASE_SECRET_KEYS');
  const secret = secrets ? (JSON.parse(secrets) as Record<string, string>).default : undefined;
  return { url: env('SUPABASE_URL') ?? '', secret: secret ?? env('SUPABASE_SERVICE_ROLE_KEY') ?? '' };
}

export function scannerDatabase(config: ReturnType<typeof databaseConfig>, request = fetch) {
  async function call<T>(path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { apikey: config.secret };
    if (config.secret.startsWith('eyJ')) headers.authorization = 'Bearer ' + config.secret;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const reply = await request(config.url + '/rest/v1/' + path, {
      method: body === undefined ? 'GET' : 'POST', headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error', signal: AbortSignal.timeout(5_000),
    });
    if (!reply.ok) {
      const failure = await reply.json().catch(() => null) as { code?: unknown } | null;
      const code = typeof failure?.code === 'string' && /^[A-Z0-9]{5,10}$/.test(failure.code) ? failure.code : null;
      console.error('m3_database_error', { operation: path.split('?')[0], status: reply.status, code });
      throw new Error('database_unavailable');
    }
    return await reply.json() as T;
  }
  return {
    read<T>(table: string, query: URLSearchParams) { return call<T>(table + '?' + query); },
    rpc<T>(name: string, args: Record<string, unknown> = {}) { return call<T>('rpc/' + name, args); },
  };
}
