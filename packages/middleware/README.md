# @edgetime/middleware

Middleware for `@edgetime/router`: request IDs, access logs, CORS, security headers, cross-origin
write protection and rate limiting. No dependencies outside edgetime.

```ts
import { createLogger } from '@edgetime/log';
import {
  accessLog,
  clientAddress,
  rateLimit,
  requestId,
  secureHeaders,
} from '@edgetime/middleware';

router.use(
  requestId(),
  accessLog({ logger: createLogger() }),
  secureHeaders(),
  rateLimit<App>({
    limiter: (c) => c.env.API_LIMIT,
    key: (c) => clientAddress(c.req, 'x-real-ip'),
  }),
);
```

Order matters: put `requestId()` first so the access log can include the ID.

## `requestId(options?)`

Sets the `requestId` var and echoes it in a response header.

| Option | Default | Purpose |
| --- | --- | --- |
| `header` | `x-request-id` | The header read and written. |
| `trustInbound` | `false` | Reuse a well-formed ID sent by the caller. Turn on only behind a proxy you trust to set it. |
| `generate` | `crypto.randomUUID()` | Produces a new ID. If it throws, or returns something a header cannot carry, a UUID is used. |

## `accessLog({ logger, fields? })`

Writes one record per request with `method`, `path`, `status`, `durationMs` and `requestId`. The
query string is left out. A 5xx is logged at `error` with the thrown error attached, a 4xx at
`warn`, and everything else at `info`. `fields(request)` adds members to each record. A logger or `fields` function that fails, or returns a promise that rejects, does not affect the response.

## `secureHeaders(overrides?)`

Adds the headers in `SECURE_HEADER_DEFAULTS` to every response: `X-Content-Type-Options`,
`X-Frame-Options: DENY`, `Referrer-Policy`, `Strict-Transport-Security`,
`Cross-Origin-Opener-Policy`, `Cross-Origin-Resource-Policy` and `Permissions-Policy`. Pass a
value to add or replace a header, or `false` to drop one. A header the handler already set is
kept. No `Content-Security-Policy` is set by default; add one for responses that serve HTML.

## `cors(options)`

Answers preflight requests and adds CORS headers for allowed origins.

| Option | Default | Purpose |
| --- | --- | --- |
| `origin` | required | `'*'`, one origin, a list, or a predicate that returns `true`. Origins are written as a browser sends them, with no trailing slash; any other spelling throws. With `'*'` the header is sent on every response, so a cached copy works for any caller. |
| `methods` | `GET, HEAD, POST, PUT, PATCH, DELETE` | Methods allowed in preflight. |
| `allowHeaders` | echoes the request | Request headers allowed in preflight. |
| `exposeHeaders` | none | Response headers scripts may read. |
| `credentials` | `false` | Allow cookies and HTTP authentication. Throws when combined with `origin: '*'`. |
| `maxAge` | `600` | Seconds a browser may cache the preflight. |

## `sameOrigin({ allow? })`

Refuses cross-site requests that change state (any method except `GET`, `HEAD` and `OPTIONS`) with
`403`, using `Sec-Fetch-Site` and `Origin`. `allow` lists other origins that may send them, each written as a browser sends it (`https://app.example.com`, no trailing slash). A
request with neither header did not come from a browser and passes, so this complements
authentication and does not replace it.

## `bodyLimit(maxBytes)`

Refuses a request whose `Content-Length` exceeds the limit with `413`, before any handler runs.
Bodies without a declared length are bounded when read by the readers in `@edgetime/http`.

## `rateLimit(options)`

Answers `429` with `Retry-After` once the limiter refuses a key.

| Option | Default | Purpose |
| --- | --- | --- |
| `limiter` | required | Returns the limiter for a request: anything with `limit({ key })`. |
| `key` | required | What to count by, such as the caller's identity or the client address. It must return a non-empty string; anything else, including a promise, fails the request. |
| `retryAfter` | `60` | Seconds sent in `Retry-After`. |
| `detail` | `Rate limit exceeded` | Message sent with the `429`. |
| `required` | `false` | Answer `503` when `limiter` returns `undefined`. |

When `limiter` returns `undefined` and `required` is off, the request is not limited. That lets
local runs work without the binding. Set `required: true`, or a function of the context, wherever
a missing binding must not leave a route unlimited.

`clientAddress(request, header)` reads the client's address from the header your platform sets,
and returns `unknown` when it is absent. Name only a header the platform overwrites on every
request; one the client controls lets callers choose their own key.

`enforceRateLimit(limiter, key, { retryAfter?, detail? })` does the same check inside a handler,
for a key that depends on input the handler has parsed. It throws the `429`.

`memoryRateLimiter({ limit, period, maxKeys? })` is a fixed-window limiter held in process memory,
for single-process servers and tests. It tracks at most `maxKeys` keys (10 000 by default); past
that, expired windows are dropped and then the oldest ones, so a flood of distinct keys can
reset a count; use a shared limiter where that matters. Keys longer than 256 characters are cut.
