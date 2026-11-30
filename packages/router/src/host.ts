import { authorityStart, defaultErrorResponse, RouteError } from './router.ts';

const SLASH = 47;
const QUERY = 63;
const HASH = 35;
const BACKSLASH = 92;

/** A fetch handler, or anything with one, such as a `Router`. */
export type FetchTarget<E = unknown, C = unknown> =
  | ((request: Request, env: E, ctx: C) => Response | Promise<Response>)
  | { fetch(request: Request, env: E, ctx: C): Response | Promise<Response> };

/**
 * Extracts the host name from an absolute URL, without port or credentials, or returns an empty
 * string when the URL has no scheme. It is meant for `request.url`, which the runtime has already
 * normalised. Parse anything a client controls, such as an `Origin` header or a redirect target,
 * with `new URL()` instead.
 */
export function hostOf(url: string): string {
  let start = authorityStart(url);
  if (start === -1) return '';
  let end = start;
  for (; end < url.length; end++) {
    const code = url.charCodeAt(end);
    // URL parsers treat a backslash as a slash in http(s) URLs.
    if (code === SLASH || code === QUERY || code === HASH || code === BACKSLASH) break;
  }
  const at = url.lastIndexOf('@', end - 1);
  if (at >= start) start = at + 1;
  // An IPv6 literal keeps its brackets; its colons are not a port separator.
  const bracket = url.charCodeAt(start) === 91 ? url.indexOf(']', start) : -1;
  const port = url.indexOf(':', bracket === -1 ? start : bracket);
  return url.slice(start, port !== -1 && port < end ? port : end).toLowerCase();
}

/**
 * Sends each request to the handler registered for its host name. Keys are exact names
 * (`api.example.com`) or a `*.` wildcard covering every subdomain (`*.example.com`); an exact
 * name wins, then the longest wildcard. A host with no match gets `fallback`, or 404 without one.
 */
function assertTarget(target: unknown): void {
  const ok =
    typeof target === 'function' ||
    (typeof target === 'object' &&
      target !== null &&
      typeof (target as { fetch?: unknown }).fetch === 'function');
  if (!ok) throw new TypeError('A host target must be a fetch handler or have a fetch method');
}

export function byHost<E = unknown, C = unknown>(
  hosts: Record<string, FetchTarget<E, C>>,
  fallback?: FetchTarget<E, C>,
): (request: Request, env: E, ctx: C) => Promise<Response> {
  const exact = new Map<string, FetchTarget<E, C>>();
  const suffixes: [suffix: string, target: FetchTarget<E, C>][] = [];
  for (const [pattern, target] of Object.entries(hosts)) {
    const name = pattern.toLowerCase();
    // Requests are matched by bare host name, so a key with a port, a scheme or a trailing dot
    // could never match.
    if (/[:/]/.test(name) || name.endsWith('.')) {
      throw new TypeError(
        `Host must be a bare host name, without scheme, port or trailing dot: ${pattern}`,
      );
    }
    assertTarget(target);
    if (name.startsWith('*.') && name.length > 2 && !name.includes('*', 1)) {
      suffixes.push([name.slice(1), target]);
    } else if (name === '' || name.includes('*')) {
      throw new TypeError(`Host must be a name or start with "*.": ${pattern}`);
    } else {
      exact.set(name, target);
    }
  }
  suffixes.sort((a, b) => b[0].length - a[0].length);
  if (fallback !== undefined) assertTarget(fallback);

  return async (request, env, ctx) => {
    let host = hostOf(request.url);
    // `example.com.` is the same host as `example.com`.
    if (host.endsWith('.')) host = host.slice(0, -1);
    let target = exact.get(host);
    if (!target) {
      for (const [suffix, candidate] of suffixes) {
        if (host.length > suffix.length && host.endsWith(suffix)) {
          target = candidate;
          break;
        }
      }
    }
    target ??= fallback;
    if (!target) return defaultErrorResponse(new RouteError(404));
    return typeof target === 'function'
      ? target(request, env, ctx)
      : target.fetch(request, env, ctx);
  };
}
