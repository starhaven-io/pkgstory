import { bindings, defineConfig } from 'cf/config';

export default defineConfig({
  worker: {
    name: 'pkgstory',
    // Explicit nodejs_compat keeps the pre-migration runtime; dates from
    // 2026-08-04 enable it by default and are a separate behavior review.
    compatibilityDate: '2026-04-01',
    compatibilityFlags: ['nodejs_compat'],
    // The pkgstory.dev custom domain is attached out-of-band: the deploy token
    // lacks zone permissions, so don't declare `domains` here. Without domains,
    // workers.dev would default to on.
    workersDev: false,
    previewUrls: false,
    // Workers Cache honours each route's Cache-Control s-maxage, so hits skip the Worker
    // and D1. The key includes the query string and Worker version: a deploy starts cold.
    cache: { enabled: true },
    env: {
      ASSETS: bindings.assets(),
      // Keep both IDs in step with wrangler.jsonc, which the crawler's Wrangler calls read.
      DB: bindings.d1({ id: '73a05a40-c264-4bb9-b150-a3fcc302e5a1' }),
      CACHE: bindings.kv({ id: '5ea8c55158b44633b4233ce73299bf0c' }),
    },
  },
});
