import type { Context } from './context.ts';

/**
 * The part of a runtime's execution context the router relies on. A platform `ExecutionContext`
 * satisfies it; runtimes without one get a no-op.
 */
export interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

/**
 * The types an application threads through its router:
 * `env` (bindings/config), `vars` (per-request values set by middleware) and `ctx`.
 */
export interface AppTypes {
  env?: unknown;
  vars?: object;
  ctx?: ExecutionContextLike;
}

export type EnvOf<T extends AppTypes> = T extends { env: infer E } ? E : unknown;
// biome-ignore lint/complexity/noBannedTypes: an app without vars has no keys to get or set.
export type VarsOf<T extends AppTypes> = T extends { vars: infer V } ? V : {};
export type CtxOf<T extends AppTypes> = T extends { ctx: infer C } ? C : ExecutionContextLike;

type ParamNames<P extends string> = P extends `${string}:${infer Name}/${infer Rest}`
  ? Name | ParamNames<`/${Rest}`>
  : P extends `${string}:${infer Name}`
    ? Name
    : P extends `${string}*`
      ? '*'
      : never;

/** `'/users/:id/files/*'` becomes `{ id: string; '*': string }`. */
export type PathParams<P extends string> = string extends P
  ? Record<string, string>
  : { [K in ParamNames<P>]: string };

export type Next = () => Promise<Response>;

/** A route handler or middleware. Call `next()` to continue; return a Response to finish. */
export type Middleware<T extends AppTypes = AppTypes, P = Record<string, string>> = (
  c: Context<T, P>,
  next: Next,
) => Response | Promise<Response>;

export type ErrorHandler<T extends AppTypes = AppTypes> = (
  error: unknown,
  c: Context<T>,
) => Response | Promise<Response>;
