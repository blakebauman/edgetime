import { cloudflare } from '@cloudflare/vite-plugin';
import { defineConfig } from 'vite';

// The dev server and build behind `cf dev` and `cf deploy`. It reads cloudflare.config.ts.
export default defineConfig({
  plugins: [cloudflare()],
});
