/** The header Cloudflare sets to the visitor's address on every request it proxies. */
export const CONNECTING_IP_HEADER = 'cf-connecting-ip';

/** The visitor's address as Cloudflare reports it, or `unknown` for local and internal requests. */
export function connectingIp(request: Request): string {
  return request.headers.get(CONNECTING_IP_HEADER) ?? 'unknown';
}
