import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

// The tests cover the replica bucket, so the configuration is evaluated with it switched on.
process.env.EDGETIME_REPLICA = 'on';

export default defineConfig({
  plugins: [
    cloudflareTest({
      config: true,
      miniflare: {
        // Test-only value for the secret declared in cloudflare.config.ts.
        bindings: { JWT_SECRET: 'test-only-secret-test-only-secret-0123' },
      },
    }),
  ],
});
