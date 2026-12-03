import { defineConfig, devices } from "@playwright/test";

// End-to-end tests in real browsers. `e2e/editor` drives the editor alone
// on a harness page; `e2e/app` starts the real server and the built client;
// `e2e/shell` adds a harness page with a second projection.
// Each suite starts what it needs itself, on ephemeral ports of 127.0.0.1.
//
// Three projects. `desktop` runs every `*.spec.ts` in Chromium at desktop
// size (some of them open phone-sized or WebKit pages themselves). The
// two phone projects run the `*.phone.spec.ts` files, each once in
// Chromium and once in WebKit, with a phone's viewport and touch. A spec
// for a projection at phone width is named `<name>.phone.spec.ts`.
const PHONE_SPECS = "**/*.phone.spec.ts";

export default defineConfig({
  testDir: "e2e",
  testMatch: "**/*.spec.ts",
  // Screenshots run against the pinned browsers of the Playwright image:
  // `npm run test:visual` (playwright.visual.config.ts).
  testIgnore: "visual/**",
  fullyParallel: false,
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [["list"]],
  outputDir: "e2e/.results",
  use: {
    trace: "retain-on-failure",
  },
  projects: [
    {
      name: "desktop",
      testIgnore: ["visual/**", PHONE_SPECS],
      use: { ...devices["Desktop Chrome"] },
    },
    {
      name: "phone-chromium",
      testMatch: PHONE_SPECS,
      use: { ...devices["Pixel 7"] },
    },
    {
      name: "phone-webkit",
      testMatch: PHONE_SPECS,
      use: { ...devices["iPhone 15"] },
    },
  ],
});
