import { serve } from '@edgetime/node';
import { app } from '../../api/src/app.ts';
import { dependencies } from './adapters.ts';

const port = Number(process.env.PORT ?? 3000);
const server = await serve(app.fetch, {
  port,
  env: dependencies(process.env),
  onError: (error) => console.error(error),
  headersTimeout: 10_000,
  requestTimeout: 30_000,
});
console.log(`Listening on http://localhost:${port}`);

// A deploy sends SIGTERM: finish the requests in progress, then exit.
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    void server.shutdown({ timeout: 10_000 }).then((drained) => {
      process.exit(drained ? 0 : 1);
    });
  });
}
