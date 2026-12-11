/**
 * Resolve gateway bearer token from URL query, meta tag, or sessionStorage,
 * and install a fetch wrapper that attaches the Authorization header to `/api/*` calls.
 */
export function resolveGatewayToken(): string {
  const params = new URLSearchParams(window.location.search);
  const urlToken = params.get('token');
  if (urlToken) {
    sessionStorage.setItem('om_gateway_token', urlToken);
    params.delete('token');
    const cleanSearch = params.toString();
    const cleanUrl = `${window.location.pathname}${cleanSearch ? `?${cleanSearch}` : ''}${window.location.hash}`;
    window.history.replaceState({}, '', cleanUrl);
    return urlToken;
  }
  const metaToken = document.querySelector<HTMLMetaElement>('meta[name="om-gateway-token"]')?.content?.trim();
  if (metaToken) {
    sessionStorage.setItem('om_gateway_token', metaToken);
    return metaToken;
  }
  return sessionStorage.getItem('om_gateway_token') || '';
}

export function installGatewayFetchInterceptor(): { getToken: () => string } {
  let gatewayToken = resolveGatewayToken();
  let authPrompted = false;
  const originalFetch = window.fetch.bind(window);

  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const isApi = urlStr.startsWith('/api/') || urlStr.startsWith(`${window.location.origin}/api/`);
    if (!isApi) return originalFetch(input, init);

    const buildHeaders = (tok: string) => {
      const headers = new Headers(init?.headers || (input instanceof Request ? input.headers : undefined));
      if (tok && !headers.has('Authorization')) {
        headers.set('Authorization', `Bearer ${tok}`);
      }
      return headers;
    };

    let res = await originalFetch(input, { ...init, headers: buildHeaders(gatewayToken) });
    if (res.status === 401 && !authPrompted) {
      authPrompted = true;
      const entered = window.prompt('Enter OMega Bearer token / API key:');
      if (entered && entered.trim()) {
        gatewayToken = entered.trim();
        sessionStorage.setItem('om_gateway_token', gatewayToken);
        res = await originalFetch(input, { ...init, headers: buildHeaders(gatewayToken) });
      }
    }
    return res;
  };

  return {
    getToken: () => gatewayToken
  };
}
