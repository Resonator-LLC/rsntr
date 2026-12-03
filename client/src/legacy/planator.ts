// Entry of the page at `/planator/` (`planator/index.html`): sends the
// browser on to the same item in the client. See `redirect.ts`.
//
// An external script of the build: the server's content security policy
// (`default-src 'self'`) allows no inline script.

import { legacyTarget } from "./redirect";

const target = legacyTarget(window.location.hash);
// For a browser that will not navigate by script: the link leads there too.
document.getElementById("go")?.setAttribute("href", target);
// `replace`: Back does not come here again.
window.location.replace(target);
