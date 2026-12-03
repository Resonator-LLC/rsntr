// The real application with one more projection, "Probe", registered
// after the production ones. This page is how the switcher and the tab
// bar are tested with a place of no content of its own, in real browsers
// (e2e/shell/*.spec.ts). Served by
// the Vite dev server, which proxies the API to the test server.

// First, as in the build: the cascade order of the style sheets.
import "../../../src/app/styles";

import { startApp } from "../../../src/app/start";
import { testProjection } from "../../../src/app/testing";
import { PROJECTIONS } from "../../../src/projections";

const root = document.querySelector<HTMLDivElement>("#app");
if (root !== null) {
  startApp(root, [...PROJECTIONS, testProjection("probe", "Probe")]);
}
