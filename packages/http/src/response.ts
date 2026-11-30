function respond(body: string, type: string, init?: number | ResponseInit): Response {
  if (init === undefined || typeof init === 'number') {
    return new Response(body, { status: init ?? 200, headers: { 'content-type': type } });
  }
  const headers = new Headers(init.headers);
  if (!headers.has('content-type')) headers.set('content-type', type);
  return new Response(body, { ...init, headers });
}

export function json(data: unknown, init?: number | ResponseInit): Response {
  return respond(JSON.stringify(data), 'application/json; charset=utf-8', init);
}

export function text(body: string, init?: number | ResponseInit): Response {
  return respond(body, 'text/plain; charset=utf-8', init);
}

export function html(body: string, init?: number | ResponseInit): Response {
  return respond(body, 'text/html; charset=utf-8', init);
}

export function noContent(headers?: ConstructorParameters<typeof Headers>[0]): Response {
  return new Response(null, headers ? { status: 204, headers } : { status: 204 });
}

export function redirect(
  location: string | URL,
  status: 301 | 302 | 303 | 307 | 308 = 302,
): Response {
  return new Response(null, { status, headers: { location: String(location) } });
}

/**
 * Applies header changes to a response. Responses returned by `fetch()` or `Response.redirect()`
 * have immutable headers, so those are copied first; the body is passed through, not buffered.
 * Protocol-upgrade responses are returned untouched.
 */
export function withHeaders(response: Response, change: (headers: Headers) => void): Response {
  if (response.status === 101) return response;
  let target = response;
  try {
    // Deleting an absent header is a no-op that still throws on an immutable header list.
    response.headers.delete('x-edgetime-probe');
  } catch {
    target = new Response(response.body, response);
    // A copy forgets where the response came from. Server adapters use `url` to tell a fetched
    // response, whose body the runtime may already have decoded, from one built by the handler.
    if (response.url !== '') Object.defineProperty(target, 'url', { value: response.url });
  }
  change(target.headers);
  return target;
}

/** Adds a token to `Vary` without duplicating it or disturbing `*`. */
export function appendVary(headers: Headers, name: string): void {
  const current = headers.get('vary');
  if (!current) {
    headers.set('vary', name);
    return;
  }
  const tokens = current.split(',').map((token) => token.trim().toLowerCase());
  if (tokens.includes('*') || tokens.includes(name.toLowerCase())) return;
  headers.set('vary', `${current}, ${name}`);
}
