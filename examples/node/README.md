# Example on Node

Runs the routes from [`examples/api`](../api) on Node. Nothing in `../api/src/app.ts` changes:
`src/adapters.ts` supplies the dependencies those routes ask for, using in-process
implementations where the Worker uses Cloudflare bindings.

| Dependency | On Workers | Here |
| --- | --- | --- |
| General rate limit | Rate Limiting binding | `memoryRateLimiter` |
| Report rate limit | Durable Object | `memoryRateLimiter` |
| File store and replica | R2 buckets | `Map` in memory |
| Client address | `CF-Connecting-IP` | the header named by `CLIENT_ADDRESS_HEADER`, if set |

The in-memory implementations lose their contents on restart and are not shared between
processes. They show the shape of an adapter; replace them for real use.

## Variables

| Name | Purpose |
| --- | --- |
| `JWT_ISSUER`, `JWT_AUDIENCE`, `JWT_SECRET` | Required. Bearer token verification, as in the Worker. |
| `PORT` | Defaults to `3000`. |
| `CLIENT_ADDRESS_HEADER` | The header your proxy overwrites with the client address. Unset by default, in which case all callers share one rate-limit key. |
| `REPLICA_ENABLED` | `true` adds the second file store. Defaults to `false`. |
| `STRICT_LIMIT_ENABLED` | `true` limits report creation to 5 per minute per caller. Defaults to `false`. |

## Run

```sh
JWT_ISSUER=https://issuer.example.com JWT_AUDIENCE=example-api \
  JWT_SECRET=replace-with-at-least-32-characters pnpm start
```

The tests in `test/` run with `pnpm test` from the repository root.
