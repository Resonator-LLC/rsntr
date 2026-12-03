import { describe, expect, test } from "vitest";

import { inResonatorApp, serversLink, wantsRegister } from "./appShell";

describe("appShell", () => {
  test("the apps name themselves in the user agent", () => {
    expect(inResonatorApp("Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 ResonatorApp/0.4.1")).toBe(true);
    expect(inResonatorApp("Mozilla/5.0 (Linux; Android 15) Chrome/131 Mobile ResonatorApp/0.4.1")).toBe(true);
    expect(inResonatorApp("Mozilla/5.0 (Macintosh) Safari/605.1.15")).toBe(false);
    expect(inResonatorApp("NotResonatorApp/1")).toBe(false);
    expect(inResonatorApp("")).toBe(false);
  });

  test("the servers link may name a server", () => {
    expect(serversLink()).toBe("resonator:app/servers");
    expect(serversLink("resonator.network")).toBe("resonator:app/servers?server=resonator.network");
  });

  test("?auth=register opens the registration", () => {
    expect(wantsRegister("https://rsntr.net/?auth=register")).toBe(true);
    expect(wantsRegister("https://rsntr.net/?auth=register#wave")).toBe(true);
    expect(wantsRegister("https://rsntr.net/")).toBe(false);
    expect(wantsRegister("https://rsntr.net/?auth=signin")).toBe(false);
    expect(wantsRegister("not a url")).toBe(false);
  });
});
