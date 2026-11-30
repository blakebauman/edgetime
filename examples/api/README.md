# Example API

A Worker that uses the edgetime packages. `src/app.ts` holds the routes and declares what they
depend on as the `AppEnv` interface; it imports nothing from Cloudflare. `src/worker.ts` is the
Worker entry: it builds those dependencies from bindings and deployment flags, and exports the
Durable Object class. [`examples/node`](../node) runs the same routes on Node.

## Routes

| Route | Behaviour |
| --- | --- |
| `GET /health` | Liveness check. No authentication. |
| `GET /v1/me` | Returns the caller's subject and scopes. Requires a bearer JWT. |
| `POST /v1/reports` | Validates `{ "title": string }` and returns `201`. Requires the `reports:write` scope. |
| `PUT /v1/files/:name` | Stores the request body, up to 256 KiB. Requires the `files:write` scope. |
| `GET /v1/files/:name` | Returns a stored file, `404` when there is none, or `503` when storage could not be read. Requires a bearer JWT. |

Every response carries `x-request-id` and security headers. Errors are RFC 9457 problem details.

## Bindings and variables

| Name | Type | Purpose |
| --- | --- | --- |
| `API_LIMIT` | Rate limit | 300 requests per minute per client address, counted per location. Applies under `/v1`, not to `/health`. |
| `JWT_ISSUER`, `JWT_AUDIENCE` | Text | Expected `iss` and `aud` of bearer tokens. |
| `JWT_SECRET` | Secret | HS256 verification key, at least 32 characters. |
| `STRICT_LIMIT_ENABLED` | Text | `true` or `false`. See the flags below. |
| `StrictLimiter` | Durable Object export | Exact per-key counter, used when the flag is on. |
| `FILES` | R2 bucket | Stored files. |
| `FILES_REPLICA` | R2 bucket | Second copy of every file. Bound only when the replica flag is on. |
| `REPLICA_ENABLED` | Text | `true` or `false`. See the flags below. |

## Flags

Both are read when `cloudflare.config.ts` is evaluated, so set them in the environment of the
deploy command.

Set `EDGETIME_STRICT_LIMIT=on` when deploying to limit `POST /v1/reports` to exactly 5 requests
per minute per caller, counted in a Durable Object. It is off by default, in which case only
`API_LIMIT` applies.

Set `EDGETIME_REPLICA=on` to bind a second bucket, `edgetime-example-files-replica`. Every upload
is then written to both buckets, and a read that the first bucket cannot serve, because the file
is missing or the read failed, falls back to the second. The replica write happens after the
response; a failure is logged and the upload still succeeds. Files uploaded while the flag was
off are not copied. It is off by default.

## Run

```sh
cp .dev.vars.example .dev.vars
pnpm dev            # cf dev
pnpm test:workers   # tests inside workerd
pnpm check-types    # regenerates .cloudflare/types from cloudflare.config.ts first
```

`pnpm deploy` runs `cf deploy`. Set the secret first with the `cf` CLI.
