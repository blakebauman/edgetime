import { exports } from 'cloudflare:workers';
import { connectingIp } from '@edgetime/cloudflare';
import { durableRateLimiter } from '@edgetime/cloudflare/durable';
import { flag, required } from '@edgetime/config';
import { perEnv } from '@edgetime/router';
import { type AppEnv, app } from './app.ts';

// The class behind the `StrictLimiter` export in cloudflare.config.ts.
export { RateLimiterObject as StrictLimiter } from '@edgetime/cloudflare/durable';

/**
 * The composition root for Workers: it turns Cloudflare bindings and deployment flags into the
 * dependencies the routes ask for. Built once per isolate, since `env` is the same object for
 * every request an isolate serves.
 */
const dependencies = perEnv((env: Env): AppEnv => {
  const replica = flag(env.REPLICA_ENABLED)
    ? (env as { FILES_REPLICA?: R2Bucket }).FILES_REPLICA
    : undefined;
  return {
    JWT_ISSUER: required(env, 'JWT_ISSUER'),
    JWT_AUDIENCE: required(env, 'JWT_AUDIENCE'),
    JWT_SECRET: required(env, 'JWT_SECRET'),
    clientAddress: connectingIp,
    apiLimit: env.API_LIMIT,
    files: env.FILES,
    ...(replica ? { filesReplica: replica } : {}),
    ...(flag(env.STRICT_LIMIT_ENABLED)
      ? { reportLimit: durableRateLimiter(exports.StrictLimiter, { limit: 5, period: 60 }) }
      : {}),
  };
});

export default {
  fetch: (request, env, ctx) => app.fetch(request, dependencies(env), ctx),
} satisfies ExportedHandler<Env>;
