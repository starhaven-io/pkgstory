import { bindings, defineConfig, triggers } from "cf/config";

// One source, two Workers: `--mode monitor` selects the dispatch monitor, and any
// other mode (including none) selects the crawl trigger.
const workers = {
  crawl: {
    name: "pkgstory-crawl-trigger",
    workflow: "crawl.yml",
    // Reliable where GitHub's `schedule:` isn't; crawl.yml keeps a coarse fallback.
    schedule: "*/30 * * * *",
  },
  monitor: {
    name: "pkgstory-monitor-trigger",
    workflow: "check-crawl-dispatch.yml",
    schedule: "11 * * * *",
  },
} as const;

export default defineConfig({
  worker: ({ mode }) => {
    const worker = mode === "monitor" ? workers.monitor : workers.crawl;
    return {
      name: worker.name,
      compatibilityDate: "2026-04-01",
      entrypoint: "src/index.ts",
      workersDev: false,
      previewUrls: false,
      observability: { enabled: true },
      triggers: [triggers.scheduled({ schedule: worker.schedule })],
      env: {
        // starhaven-bot's App ID: not a secret (the private key is).
        APP_ID: bindings.text("3331849"),
        APP_PRIVATE_KEY: bindings.secret(),
        WORKFLOW: bindings.text(worker.workflow),
      },
    };
  },
});
