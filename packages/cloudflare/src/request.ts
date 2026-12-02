/** The header Cloudflare sets to the visitor's address on every request it proxies. */
export const CONNECTING_IP_HEADER = 'cf-connecting-ip';

/**
 * The visitor's address as Cloudflare reports it, or `undefined` for requests that did not come
 * through Cloudflare's edge, such as service-binding calls and local runs.
 */
export function connectingIp(request: Request): string | undefined {
  return request.headers.get(CONNECTING_IP_HEADER) || undefined;
}
