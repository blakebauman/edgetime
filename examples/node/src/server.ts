import { serve } from '@edgetime/node';
import { app } from '../../api/src/app.ts';
import { dependencies } from './adapters.ts';

const port = Number(process.env.PORT ?? 3000);
await serve(app.fetch, {
  port,
  env: dependencies(process.env),
  onError: (error) => console.error(error),
});
console.log(`Listening on http://localhost:${port}`);
