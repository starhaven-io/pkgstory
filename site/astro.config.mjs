// @ts-check
import cloudflare from '@astrojs/cloudflare';
import { defineConfig } from 'astro/config';

// https://astro.build/config
export default defineConfig({
  site: 'https://pkgstory.dev',
  // No sessions: without this the adapter adds a SESSION KV binding that a
  // --no-provision deploy cannot create.
  session: false,
  // Never inline bundled scripts into the HTML: script-src carries no
  // 'unsafe-inline', so an inlined script (anything under the default 4 KB
  // limit) would be CSP-blocked. External /_astro/*.js is also cached immutable.
  vite: { build: { assetsInlineLimit: 0 } },
  adapter: cloudflare({
    prerenderEnvironment: 'node',
    imageService: 'passthrough',
  }),
});
