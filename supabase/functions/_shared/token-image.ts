export function tokenImageUrl(source: unknown) {
  if (typeof source !== 'string' || source.length > 500 || !source.startsWith('https://')) return null;
  try {
    const url = new URL(source);
    return !url.username && !url.password && !url.port && url.pathname !== '/' ? url.href : null;
  } catch {
    return null;
  }
}

export function geckoTerminalImage(source: unknown) {
  const url = tokenImageUrl(source);
  return url && /^https:\/\/assets\.geckoterminal\.com\/[a-z0-9]{10,128}$/i.test(url) ? url : null;
}
