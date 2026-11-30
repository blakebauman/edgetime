import type { Context } from './context.ts';
import { assertHandlers } from './router.ts';
import type { AppTypes, Middleware, VarsOf } from './types.ts';

/**
 * Joins several middleware into one that runs them in order, so a reusable stack can be built
 * once and applied to a router, a prefix or a single route.
 */
export function compose<T extends AppTypes = AppTypes>(
  ...middleware: Middleware<T>[]
): Middleware<T> {
  assertHandlers('Middleware', middleware);
  return (c, next) => {
    const run = async (index: number): Promise<Response> => {
      const fn = middleware[index];
      if (!fn) return next();
      let advanced = false;
      return fn(c, () => {
        if (advanced) throw new Error('next() was called more than once');
        advanced = true;
        return run(index + 1);
      });
    };
    return run(0);
  };
}

/** A factory for each per-request value an application wants built on demand. */
export type Providers<T extends AppTypes> = {
  [K in keyof VarsOf<T>]?: (c: Context<T>) => VarsOf<T>[K];
};

/**
 * Registers factories for per-request values. Each runs the first time a handler reads its key
 * with `c.get()`, and at most once per request, so a request that never needs a dependency never
 * pays to build it. Handlers depend on the value's type, not on how it is made, and a test swaps
 * the factory instead of the handler.
 */
export function provide<T extends AppTypes = AppTypes>(providers: Providers<T>): Middleware<T> {
  const entries = Object.entries(providers) as [keyof VarsOf<T>, (c: Context<T>) => never][];
  assertHandlers('A provider', Object.values(providers));
  return (c, next) => {
    for (const [key, build] of entries) c.lazy(key, () => build(c));
    return next();
  };
}
