# Working on edgetime

edgetime is a set of small runtime packages for Fetch-API services. Read the [README](README.md)
for what each package does and how they fit together.

## Rules for package code

- No runtime dependencies. The only exception is `jose`, and only in `@edgetime/auth/jwt` and
  `@edgetime/auth/session`. Anything else is written on web-standard APIs.
- Code under `packages/*/src` must run unchanged on Workers and on Node. Do not import
  `cloudflare:*` or `node:*` there. The exceptions are `packages/cloudflare/src/durable.ts`,
  which is Workers-only and has its own entry point, and `packages/node`, which is Node-only.
- Only `packages/cloudflare` may name a platform in code: its headers, endpoints, bindings or
  types. Every other package stays platform-neutral and takes such details as options.
- Describe bindings by the methods used (`{ limit(...) }`, `{ match, put }`), not by Cloudflare's
  full types, so tests and other runtimes can supply their own.
- Keep no request state at module level. Module-level caches may hold only values derived from
  configuration, such as imported keys, and must be bounded.
- Every entry point is tree-shakeable: named exports only, no side effects on import.
- Relative imports use the `.ts` extension. Only erasable TypeScript syntax is allowed (no enums,
  namespaces or constructor parameter properties), so Node runs the sources directly.
- Never name an HTTP route with a trailing `z`; use `/health`, not `/healthz`.

## What belongs where

- `@edgetime/router` is the core. Add to it only what a package or an application cannot build
  on its public methods.
- Every other package is built on public exports alone. Do not import another package's
  internals or give a package access to the router that an application lacks.
- A feature is added through an existing extension point: middleware, a provider, a port passed
  as an option, an `Extension`, an error mapping or a log sink. Do not add a second mechanism for
  something one of these covers.
- Anything that takes settings validates them when it is created and throws there. Anything that
  takes a callback guards it, so a callback that throws cannot change the outcome. A callback that
  decides access (authentication, rate limiting, CORS) fails closed: when it throws, the request
  is refused, or the permission is withheld, as if it had said no.
- Anything that reads or holds data has a bound: bytes, items, keys or time.

## Layout

- `packages/<name>/src/index.ts` is the public surface. Add a subpath export only when an entry
  point pulls in a dependency or a runtime the main one avoids.
- `packages/<name>/test/*.test.ts` run on `node --test` with `node:assert/strict`.
- `examples/node` runs the routes from `examples/api/src/app.ts` on Node. Keep that file free of
  platform imports; anything platform-specific belongs in an entry file.
- `examples/api` is a Worker that uses the packages. Its tests run inside workerd through
  `@cloudflare/vitest-plugin`. It is configured by `cloudflare.config.ts` and run with the `cf`
  CLI; there is no Wrangler file.
- Shared dependency versions live in the strict catalog in `pnpm-workspace.yaml`.

## Checks

Run all of these before handing work back:

```sh
pnpm format
pnpm check-types
pnpm test
pnpm test:workers
```

Run one test file with `node --test packages/router/test/router.test.ts`, or filter by name with
`--test-name-pattern`. When a change touches routing or dispatch, run `pnpm bench` before and
after; when it touches `packages/node`, run `pnpm bench:node`. When it adds code to an entry
point, check `pnpm size`. Parsers have seeded property tests (`test/properties.test.ts`); extend
them when a parser changes.

CI runs `pnpm coverage` instead of `pnpm test`: it fails below 95% of lines or 90% of branches
or functions. New dependencies must have been published for three days (`minimumReleaseAge`).

When you change a package's exports, update the README in the same change.
