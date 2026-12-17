/** The public base URL. The reverse proxy removes this prefix before forwarding requests. */
export function createPublicUrls(value: string) {
  const url = new URL(value);
  const prefix = url.pathname.replace(/\/+$/, '');
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || /[?#]/.test(url.href) ||
      prefix.includes('//') || prefix.includes(';')) {
    throw new Error('PUBLIC_URL must be an HTTP(S) base URL with an optional deployment path.');
  }

  const path = (internalPath: string) => prefix + internalPath;
  const absolute = (internalPath: string) => url.origin + path(internalPath);
  const loginPath = (internalReturnTo: string) =>
    path(`/auth/login?returnTo=${encodeURIComponent(path(internalReturnTo))}`);

  // Accept both generated public paths and older, internal returnTo values.
  const returnPath = (value: unknown): string => {
    const home = path('/');
    if (typeof value !== 'string' || !value.startsWith('/') || /[\x00-\x1f\x7f\\]/.test(value)) return home;
    const pathname = value.split(/[?#]/, 1)[0];
    let decoded: string;
    try { decoded = decodeURIComponent(pathname); } catch { return home; }
    if (decoded.startsWith('//') || /[\x00-\x1f\x7f\\]/.test(decoded) ||
        decoded.split('/').some((segment) => segment === '.' || segment === '..')) return home;
    return prefix && (pathname === prefix || pathname.startsWith(prefix + '/')) ? value : path(value);
  };

  return { base: url.origin + prefix, prefix, path, absolute, loginPath, returnPath };
}

export type PublicUrls = ReturnType<typeof createPublicUrls>;
export type PublicPath = PublicUrls['path'];
