// The entry point of the browser client.

// First: the cascade order of the style sheets (see styles.ts).
import "./styles";

import { PROJECTIONS } from "../projections";
import { startApp } from "./start";

const root = document.querySelector<HTMLDivElement>("#app");
if (root !== null) {
  startApp(root, PROJECTIONS);
}
