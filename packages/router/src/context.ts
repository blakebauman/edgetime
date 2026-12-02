import type { AppTypes, CtxOf, EnvOf, VarsOf } from './types.ts';

const JSON_TYPE = 'application/json; charset=utf-8';
const TEXT_TYPE = 'text/plain; charset=utf-8';
const HTML_TYPE = 'text/html; charset=utf-8';

function respond(body: string, type: string, init?: number | ResponseInit): Response {
  if (init === undefined || typeof init === 'number') {
    return new Response(body, { status: init ?? 200, headers: { 'content-type': type } });
  }
  const headers = new Headers(init.headers);
  if (!headers.has('content-type')) headers.set('content-type', type);
  return new Response(body, { ...init, headers });
}

/** Per-request state handed to every middleware and handler. Never shared between requests. */
export class Context<T extends AppTypes = AppTypes, P = Record<string, string>> {
  readonly env: EnvOf<T>;
  readonly ctx: CtxOf<T>;
  /**
   * The URL path without query string. It is still percent-encoded, except that escapes of
   * characters needing none are decoded, so `/%61dmin` reads `/admin`.
   */
  readonly path: string;
  /** Decoded route parameters. */
  params: P;
  /** The error that produced the current response, if a handler or middleware threw. */
  error: unknown;
  #req: Request;
  #url: URL | undefined;
  #vars: Map<PropertyKey, unknown> | undefined;
  #lazy: Map<PropertyKey, () => unknown> | undefined;

  constructor(req: Request, env: EnvOf<T>, ctx: CtxOf<T>, path: string) {
    this.#req = req;
    this.env = env;
    this.ctx = ctx;
    this.path = path;
    this.params = {} as P;
  }

  /** The request. Middleware that wraps its body swaps it with {@link Context.replaceRequest}. */
  get req(): Request {
    return this.#req;
  }

  /**
   * Hands later middleware and the handler a different request, such as one whose body is
   * wrapped to enforce a size limit. It must have the same method and URL, so the route that was
   * matched, `c.path` and `c.params` still describe it.
   */
  replaceRequest(request: Request): void {
    if (!(request instanceof Request)) throw new TypeError('replaceRequest() takes a Request');
    if (request.method !== this.#req.method || request.url !== this.#req.url) {
      throw new TypeError('A replacement request must have the same method and URL');
    }
    this.#req = request;
  }

  /** Parsed lazily: routing never needs it, so requests that skip it don't pay for it. */
  get url(): URL {
    this.#url ??= new URL(this.req.url);
    return this.#url;
  }

  query(name: string): string | null {
    return this.url.searchParams.get(name);
  }

  header(name: string): string | null {
    return this.req.headers.get(name);
  }

  /** Reads a value set by middleware earlier in the pipeline. */
  get<K extends keyof VarsOf<T>>(key: K): VarsOf<T>[K] {
    const value = this.#vars?.get(key);
    if (value !== undefined || !this.#lazy) return value as VarsOf<T>[K];
    const build = this.#lazy.get(key);
    if (!build) return undefined as VarsOf<T>[K];
    // Removed only once it has succeeded, so a failing factory fails every read the same way.
    const built = build() as VarsOf<T>[K];
    this.#lazy.delete(key);
    this.set(key, built);
    return built;
  }

  set<K extends keyof VarsOf<T>>(key: K, value: VarsOf<T>[K]): void {
    this.#vars ??= new Map();
    this.#vars.set(key, value);
  }

  /** Registers a factory that runs the first time `key` is read, unless a value is set first. */
  lazy<K extends keyof VarsOf<T>>(key: K, build: () => VarsOf<T>[K]): void {
    this.#lazy ??= new Map();
    this.#lazy.set(key, build);
  }

  json(data: unknown, init?: number | ResponseInit): Response {
    return respond(JSON.stringify(data), JSON_TYPE, init);
  }

  text(body: string, init?: number | ResponseInit): Response {
    return respond(body, TEXT_TYPE, init);
  }

  html(body: string, init?: number | ResponseInit): Response {
    return respond(body, HTML_TYPE, init);
  }

  redirect(location: string | URL, status: 301 | 302 | 303 | 307 | 308 = 302): Response {
    return new Response(null, { status, headers: { location: String(location) } });
  }
}
